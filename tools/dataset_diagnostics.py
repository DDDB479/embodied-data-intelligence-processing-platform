"""数据集/批次级具身训练诊断引擎（纯 NumPy，只读无副作用）。

实现 Layer-3 运动学成败初筛与 Layer-4 数据集级训练毒性诊断：
  1. `compute_outcome_triage`（Layer-3 成败初筛，仅置顶待复核，绝不自动删除）：
     - `aborted_short`：同任务异常早停（< 38% 中位时长）
     - `missed_grasp`：需要抓取的任务全程未触发夹爪开合
     - `tail_frantic_retry`：尾段 25% 夹爪高频反复重抓（疑似滑落）
     - `terminal_pose_outlier`：局部 k-NN (k=3) 终点姿态离群（兼容多工位/多落点）
  2. `compute_action_conflicts`（Layer-4 多模态动作冲突）：
     - 检出同任务、同阶段、相近物理状态下方向相反的动作指令对（预防 BC/ACT 均值撞障）
  3. `compute_workspace_coverage`（Layer-4 8×8 工作空间覆盖热力图）：
     - 优先使用命名末端 XY，否则自动 SVD-PCA 2D 投影；输出覆盖率、空间香农熵、热点集中度
  4. `compute_diversity_selection`（Layer-4 多样性引导去重）：
     - 识别近似重复轨迹簇并按综合质量分推荐保留最优代表样本
"""
from __future__ import annotations

import argparse
import csv
import json
import math
from pathlib import Path
import re
from typing import Any

import numpy as np

from channel_semantics import align_quaternion_signs, classify_channels, detect_gripper_dims, fast_percentiles_pair

_EEF_X_RE = re.compile(r"(?:^|[._/\-])(?:ee|eef|tcp|pos|xyz)?[._\-]?x$", re.IGNORECASE)
_EEF_Y_RE = re.compile(r"(?:^|[._/\-])(?:ee|eef|tcp|pos|xyz)?[._\-]?y$", re.IGNORECASE)
_MAX_ANCHORS_PER_TASK = 1_200
_MAX_SAMPLES_PER_EP = 24
_GRID_SIZE = 8

_TRIAGE_LABELS: dict[str, str] = {
    "aborted_short": "时长异常短促（疑似中途放弃重录）",
    "missed_grasp": "全程未触发夹爪开合（疑似抓空/未交互）",
    "tail_frantic_retry": "尾段夹爪反复重抓（疑似物体滑落补救）",
    "terminal_pose_outlier": "终点姿态显著偏离同任务落点",
}


def _to_2d(mat: np.ndarray | list | None) -> np.ndarray | None:
    if mat is None:
        return None
    arr = np.asarray(mat, dtype=np.float64)
    if arr.size == 0:
        return None
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.ndim != 2 or arr.shape[0] == 0 or arr.shape[1] == 0:
        return None
    return arr


def _slice_mat(mat: np.ndarray | None, trim: list[int] | tuple[int, int] | None = None) -> np.ndarray | None:
    arr = _to_2d(mat)
    if arr is None:
        return None
    n = int(arr.shape[0])
    if trim and len(trim) == 2:
        start = max(0, min(n - 1, int(trim[0])))
        end = max(start, min(n - 1, int(trim[1])))
        arr = arr[start : end + 1]
    return arr if arr.shape[0] > 0 else None


def _active_continuous_dims(stacked: np.ndarray, feature_names: list[str] | None) -> list[int]:
    if stacked.ndim != 2 or stacked.shape[0] < 4 or stacked.shape[1] == 0:
        return []
    sem = classify_channels(stacked, feature_names)
    skip = set(sem.get("discrete_dims") or ()) | set(sem.get("quat_dims") or ())
    stds = np.std(stacked, axis=0)
    return [d for d in range(stacked.shape[1]) if d not in skip and float(stds[d]) > 1e-5]


def _count_significant_reversals(sig_1d: np.ndarray, min_step_amp: float) -> int:
    if sig_1d.size < 4 or min_step_amp <= 1e-6:
        return 0
    pivot = float(sig_1d[0])
    direction = 0
    reversals = 0
    for val_raw in sig_1d[1:]:
        val = float(val_raw)
        diff = val - pivot
        if direction == 0:
            if abs(diff) >= min_step_amp:
                direction = 1 if diff > 0 else -1
                pivot = val
        elif direction == 1:
            if val > pivot:
                pivot = val
            elif pivot - val >= min_step_amp:
                direction = -1
                reversals += 1
                pivot = val
        else:
            if val < pivot:
                pivot = val
            elif val - pivot >= min_step_amp:
                direction = 1
                reversals += 1
                pivot = val
    return reversals


def _compute_terminal_consensus(valid_group: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(valid_group)
    if n < 4 or len({r["sDim"] for r in valid_group}) != 1:
        return {"tight": False, "termDists": {}, "medDist": 0.0, "madDist": 0.0, "medPath": 0.0}
    term_mat = np.vstack([r["terminalPose"] for r in valid_group])
    if n <= 512:
        ref_mat = term_mat
        same_pool = True
    else:
        step = max(1, n // 512)
        ref_mat = term_mat[::step]
        same_pool = False
    k = min(3, ref_mat.shape[0] - (1 if same_pool else 0))
    mu = term_mat.mean(axis=0, keepdims=True)
    term_c = term_mat - mu
    ref_c = term_c if same_pool else (ref_mat - mu)
    sq_t = np.sum(term_c * term_c, axis=1, keepdims=True)
    sq_r = np.sum(ref_c * ref_c, axis=1, keepdims=True).T
    dist_mat = np.sqrt(np.maximum(0.0, sq_t + sq_r - 2.0 * (term_c @ ref_c.T)))
    if same_pool:
        np.fill_diagonal(dist_mat, np.inf)
    nearest_mat = np.partition(dist_mat, k - 1, axis=1)[:, :k]
    dists_arr = np.median(nearest_mat, axis=1)

    med_dist = float(np.median(dists_arr))
    mad_dist = float(np.median(np.abs(dists_arr - med_dist)))
    med_path = float(np.median([r["pathLen"] for r in valid_group]))
    tight = med_path > 0.15 and (med_dist / med_path) < 0.32
    term_dists = {r["assetId"]: float(d_val) for r, d_val in zip(valid_group, dists_arr.tolist())} if tight else {}
    return {"tight": tight, "termDists": term_dists, "medDist": med_dist, "madDist": mad_dist, "medPath": med_path}


def compute_outcome_triage(episodes: list[dict[str, Any]]) -> dict[str, Any]:
    """Layer-3 运动学成败初筛（按任务分组，只置顶待人工复核，不自动删除）。"""
    by_task: dict[str, list[dict[str, Any]]] = {}
    for ep in episodes:
        task = str(ep.get("task") or "default").strip() or "default"
        safe_fps = float(ep.get("fps") or 30.0)
        safe_fps = safe_fps if math.isfinite(safe_fps) and safe_fps > 0 else 30.0
        s_mat = _slice_mat(ep.get("state"), ep.get("trim"))
        a_mat = _slice_mat(ep.get("action"), ep.get("trim"))
        names = list(ep.get("featureNames") or [])
        if s_mat is None or not bool(np.isfinite(s_mat).all()) or s_mat.shape[0] < 2:
            n_f = int(ep.get("frameCount") or 0)
            by_task.setdefault(task, []).append({
                "assetId": ep["assetId"], "episodeIndex": ep.get("episodeIndex"),
                "task": task, "nFrames": n_f, "durationS": n_f / safe_fps, "validKinematics": False,
            })
            continue
        n_f, s_dim = int(s_mat.shape[0]), int(s_mat.shape[1])
        effective_frames = int(ep.get("frameCount") or n_f) if ep.get("strided") else n_f
        grip_ptp = 0.0
        grip_series: list[np.ndarray] = []
        a_valid = a_mat if (a_mat is not None and a_mat.shape == s_mat.shape and bool(np.isfinite(a_mat).all())) else None
        for gc in detect_gripper_dims(names, s_dim):
            col = s_mat[:, gc]
            p2, p98 = fast_percentiles_pair(col, 2.0, 98.0)
            ptp = float(p98 - p2)
            if ptp > grip_ptp:
                grip_ptp = ptp
            grip_series.append(col)
            if a_valid is not None:
                acol = a_valid[:, gc]
                ap2, ap98 = fast_percentiles_pair(acol, 2.0, 98.0)
                aptp = float(ap98 - ap2)
                if aptp > grip_ptp:
                    grip_ptp = aptp
                    grip_series[-1] = acol
        diffs = s_mat[1:] - s_mat[:-1]
        path_len = float(np.sum(np.linalg.norm(diffs, axis=1)))
        terminal_pose = s_mat[-min(3, n_f) :].mean(axis=0)
        by_task.setdefault(task, []).append({
            "assetId": ep["assetId"], "episodeIndex": ep.get("episodeIndex"),
            "task": task, "nFrames": effective_frames, "durationS": effective_frames / safe_fps,
            "validKinematics": True, "sDim": s_dim,
            "gripPtp": grip_ptp, "gripSeries": grip_series,
            "pathLen": path_len, "terminalPose": terminal_pose,
        })

    candidates: list[dict[str, Any]] = []
    reason_counts: dict[str, int] = {}
    for task, group in by_task.items():
        cohort_n = len(group)
        med_dur = float(np.median([r["durationS"] for r in group])) if group else 0.0
        valid_group = [r for r in group if r.get("validKinematics")]
        grip_ptps = [r["gripPtp"] for r in valid_group]
        active_grip = [v for v in grip_ptps if v > 0.08]
        prehensile = len(valid_group) >= 3 and len(active_grip) >= max(2, math.ceil(len(valid_group) * 0.65))
        med_grip_ptp = float(np.median(active_grip)) if active_grip else 0.0
        consensus = _compute_terminal_consensus(valid_group)

        for rec in group:
            reasons: list[str] = []
            conf = 0.0
            if cohort_n >= 3 and med_dur >= 2.2 and rec["durationS"] < min(2.8, med_dur * 0.38):
                reasons.append("aborted_short")
                conf = max(conf, 0.88)
            if rec.get("validKinematics"):
                if prehensile and med_grip_ptp > 0.08 and rec["gripPtp"] < med_grip_ptp * 0.20:
                    reasons.append("missed_grasp")
                    conf = max(conf, 0.84)
                tail_start = max(0, int(rec["nFrames"] * 0.75))
                if rec["nFrames"] - tail_start >= 8 and rec["gripSeries"]:
                    min_amp = max(0.08, max(rec["gripPtp"], med_grip_ptp) * 0.28)
                    tail_revs = max((_count_significant_reversals(col[tail_start:], min_amp) for col in rec["gripSeries"]), default=0)
                    if tail_revs >= 3:
                        reasons.append("tail_frantic_retry")
                        conf = max(conf, 0.82)
                if consensus["tight"] and rec["assetId"] in consensus["termDists"]:
                    dist = consensus["termDists"][rec["assetId"]]
                    scale = max(consensus["madDist"], 0.05 * consensus["medPath"], 1e-4)
                    if dist > consensus["medDist"] + 4.0 * scale:
                        reasons.append("terminal_pose_outlier")
                        conf = max(conf, 0.78)
            if reasons:
                for code in reasons:
                    reason_counts[code] = reason_counts.get(code, 0) + 1
                candidates.append({
                    "assetId": rec["assetId"],
                    "episodeIndex": rec.get("episodeIndex"),
                    "task": task,
                    "confidence": round(conf, 2),
                    "durationS": round(rec["durationS"], 2),
                    "reasons": reasons,
                    "reasonLabels": [_TRIAGE_LABELS[r] for r in reasons],
                })

    candidates.sort(key=lambda item: (-item["confidence"], -len(item["reasons"]), str(item["assetId"])))
    total = len(episodes)
    suspected = len(candidates)
    return {
        "evaluatedEpisodes": total,
        "confidentCompletionCount": max(0, total - suspected),
        "suspectedFailureCount": suspected,
        "completionRatePct": round(100.0 * max(0, total - suspected) / max(1, total), 1) if total else 0.0,
        "suspectedAssetIds": [item["assetId"] for item in candidates[:64]],
        "reasonCounts": reason_counts,
        "candidates": candidates[:64],
    }


def _episode_motion_vectors(s: np.ndarray, a: np.ndarray | None) -> tuple[np.ndarray, np.ndarray]:
    n = int(s.shape[0])
    h = min(3, max(1, n - 1))
    ds = s[h:] - s[:-h]
    if a is not None and a.shape == s.shape and bool(np.isfinite(a).all()):
        s_span = np.maximum(np.ptp(s, axis=0), 1e-4)
        is_pos = float(np.median(np.median(np.abs(a - s), axis=0) / s_span)) < 0.45
        if is_pos:
            da = a[h:] - a[:-h]
            step_vec = 0.5 * (da + ds)
        else:
            csum = np.vstack([np.zeros((1, a.shape[1]), dtype=np.float64), np.cumsum(a, axis=0)])
            step_vec = csum[h:n] - csum[: n - h]
    else:
        step_vec = ds
    return s[:-h], step_vec


def compute_action_conflicts(episodes: list[dict[str, Any]], *, has_cameras: bool = False) -> dict[str, Any]:
    """Layer-4 跨 Episode 状态–动作多模态冲突检测（同状态相反动作指令）。"""
    by_task: dict[str, list[dict[str, Any]]] = {}
    for ep in episodes:
        task = str(ep.get("task") or "default").strip() or "default"
        by_task.setdefault(task, []).append(ep)

    total_anchors = 0
    total_conflict_anchors = 0
    best_by_pair: dict[tuple[str, str], dict[str, Any]] = {}

    for task, group in by_task.items():
        if len(group) < 2:
            continue
        per_ep_pairs: list[tuple[str, Any, np.ndarray, np.ndarray]] = []
        feature_names = None
        for ep in group:
            s = _slice_mat(ep.get("state"), ep.get("trim"))
            if s is None or s.shape[0] < 6 or not bool(np.isfinite(s).all()):
                continue
            a = _slice_mat(ep.get("action"), ep.get("trim"))
            if feature_names is None and ep.get("featureNames"):
                feature_names = list(ep["featureNames"])
            s_base, step_vec = _episode_motion_vectors(s, a)
            if s_base.shape[0] >= 3:
                per_ep_pairs.append((str(ep["assetId"]), ep.get("episodeIndex"), s_base, step_vec))

        if len(per_ep_pairs) < 2:
            continue
        common_d = min(item[2].shape[1] for item in per_ep_pairs)
        if common_d <= 0:
            continue

        per_ep_cap = max(4, min(_MAX_SAMPLES_PER_EP, _MAX_ANCHORS_PER_TASK // len(per_ep_pairs)))
        states_list, steps_list, asset_ids, ep_indices, frame_ids, phases = [], [], [], [], [], []
        for aid, ep_idx, s_mat, st_mat in per_ep_pairs:
            n = s_mat.shape[0]
            pick = np.unique(np.linspace(0, n - 1, min(per_ep_cap, n)).round().astype(int))
            states_list.append(s_mat[pick, :common_d])
            steps_list.append(st_mat[pick, :common_d])
            asset_ids.extend([aid] * pick.size)
            ep_indices.extend([ep_idx] * pick.size)
            frame_ids.extend(pick.tolist())
            phases.extend((pick / max(1.0, float(n - 1))).tolist())

        all_s = np.vstack(states_list)
        all_v = np.vstack(steps_list)
        vel_dims = _active_continuous_dims(all_s, feature_names)
        if not vel_dims:
            continue
        state_dims = [d for d in range(all_s.shape[1]) if float(np.std(all_s[:, d])) > 1e-5] or vel_dims
        s_sel = all_s[:, state_dims]
        v_sel = all_v[:, vel_dims]
        s_norm = (s_sel - np.mean(s_sel, axis=0)) / np.maximum(np.std(s_sel, axis=0), 1e-4)
        v_norm = v_sel / np.maximum(np.sqrt(np.mean(v_sel * v_sel, axis=0)), 1e-4)
        v_mag = np.linalg.norm(v_norm, axis=1) / math.sqrt(len(vel_dims))
        phase_np = np.asarray(phases, dtype=np.float64)
        moving = (v_mag >= 0.38) & ((phase_np >= 0.12) if has_cameras else (phase_np >= 0.0))
        moving_idx = np.flatnonzero(moving)
        if moving_idx.size < 4:
            continue
        if moving_idx.size > _MAX_ANCHORS_PER_TASK:
            moving_idx = moving_idx[np.unique(np.linspace(0, moving_idx.size - 1, _MAX_ANCHORS_PER_TASK).round().astype(int))]

        s_sub = s_norm[moving_idx]
        v_sub = v_norm[moving_idx]
        v_unit = v_sub / np.maximum(np.linalg.norm(v_sub, axis=1, keepdims=True), 1e-8)
        aid_sub = [asset_ids[int(k)] for k in moving_idx]
        ep_sub = [ep_indices[int(k)] for k in moving_idx]
        frame_sub = [frame_ids[int(k)] for k in moving_idx]
        phase_sub = phase_np[moving_idx]

        m, d_state = s_sub.shape
        total_anchors += m
        state_eps = 0.16 * math.sqrt(max(1, d_state))
        sq = np.sum(s_sub * s_sub, axis=1, keepdims=True)
        dist_sq = np.maximum(0.0, sq + sq.T - 2.0 * (s_sub @ s_sub.T))
        cos_mat = v_unit @ v_unit.T
        aid_np = np.asarray(aid_sub)
        diff_ep = aid_np[:, None] != aid_np[None, :]
        same_phase = np.abs(phase_sub[:, None] - phase_sub[None, :]) <= 0.15
        pre_mask = diff_ep & same_phase & (dist_sq <= state_eps * state_eps) & (cos_mat <= -0.55)
        if not bool(pre_mask.any()):
            continue

        cand_i, cand_j = np.nonzero(np.triu(pre_mask, k=1))
        if cand_i.size == 0:
            continue
        joint_ok = np.max(np.abs(s_sub[cand_i] - s_sub[cand_j]), axis=1) <= 0.30
        if not bool(joint_ok.any()):
            continue
        rows_i = cand_i[joint_ok]
        cols_j = cand_j[joint_ok]
        total_conflict_anchors += int(np.unique(np.concatenate((rows_i, cols_j))).size)
        for i, j in zip(rows_i.tolist(), cols_j.tolist()):
            aa, ab = aid_sub[i], aid_sub[j]
            ea, eb = ep_sub[i], ep_sub[j]
            fa, fb = int(frame_sub[i]), int(frame_sub[j])
            if aa > ab:
                aa, ab, ea, eb, fa, fb = ab, aa, eb, ea, fb, fa
            cval = float(cos_mat[i, j])
            sdist = float(math.sqrt(dist_sq[i, j] / max(1, d_state)))
            prev = best_by_pair.get((aa, ab))
            if prev is None or cval < prev["cosineSim"]:
                best_by_pair[(aa, ab)] = {
                    "assetA": aa, "episodeA": ea, "frameA": fa,
                    "assetB": ab, "episodeB": eb, "frameB": fb,
                    "task": task, "cosineSim": round(cval, 3), "stateDist": round(sdist, 3),
                }

    ranked = sorted(best_by_pair.values(), key=lambda x: (x["cosineSim"], x["stateDist"]))
    conflict_assets = sorted({aid for item in ranked for aid in (item["assetA"], item["assetB"])})
    conflict_rate_pct = round(100.0 * total_conflict_anchors / max(1, total_anchors), 2) if total_anchors else 0.0
    return {
        "checkedAnchors": total_anchors,
        "conflictPairCount": len(ranked),
        "conflictEpisodeCount": len(conflict_assets),
        "conflictRatePct": conflict_rate_pct,
        "conflictAssetIds": conflict_assets[:32],
        "topConflicts": ranked[:16],
        "flagged": len(ranked) >= 1 and conflict_rate_pct >= 2.0,
    }


def _pick_2d_projection(points: np.ndarray, dims: list[int], feature_names: list[str] | None) -> tuple[np.ndarray, str, list[str]]:
    names = [str(x) for x in (feature_names or [])]
    x_idx = next((d for d in dims if d < len(names) and _EEF_X_RE.search(names[d])), None)
    y_idx = next((d for d in dims if d < len(names) and _EEF_Y_RE.search(names[d]) and d != x_idx), None)
    if x_idx is not None and y_idx is not None:
        return points[:, [x_idx, y_idx]], "eef_xy", [names[x_idx], names[y_idx]]
    sub = points[:, dims]
    if sub.shape[1] == 1:
        label = names[dims[0]] if dims[0] < len(names) else f"ch_{dims[0]}"
        return np.column_stack([sub[:, 0], np.zeros(sub.shape[0], dtype=np.float64)]), "pca_2d", [label, "PC2"]
    centered = sub - np.mean(sub, axis=0, keepdims=True)
    normed = centered / np.maximum(np.std(centered, axis=0, keepdims=True), 1e-4)
    _, _, vt = np.linalg.svd(normed, full_matrices=False)
    return normed @ vt[:2].T, "pca_2d", ["PC1", "PC2"]


def compute_workspace_coverage(episodes: list[dict[str, Any]]) -> dict[str, Any]:
    """Layer-4 8×8 工作空间 2D 覆盖热力图、空间香农熵与热点集中度分析。"""
    empty = {
        "projectionMode": "pca_2d", "axisLabels": ["PC1", "PC2"],
        "gridSize": _GRID_SIZE, "grid": [[0] * _GRID_SIZE for _ in range(_GRID_SIZE)],
        "gridMax": 0, "occupiedCells": 0, "gridCoveragePct": 0.0,
        "spatialEntropyScore": 0, "top2CellConcentrationPct": 0.0,
        "hotspotFlagged": False, "startPoints": [], "endPoints": [],
    }
    ep_mats: list[tuple[str, np.ndarray]] = []
    feature_names = None
    for ep in episodes:
        s = _slice_mat(ep.get("state"), ep.get("trim"))
        if s is None or s.shape[0] < 2 or not bool(np.isfinite(s).all()):
            s = _slice_mat(ep.get("action"), ep.get("trim"))
        if s is not None and s.shape[0] >= 2 and bool(np.isfinite(s).all()):
            ep_mats.append((str(ep["assetId"]), s))
            if feature_names is None and ep.get("featureNames"):
                feature_names = list(ep["featureNames"])

    if not ep_mats:
        return empty
    common_d = min(mat.shape[1] for _, mat in ep_mats)
    if common_d <= 0:
        return empty

    sampled_chunks, start_rows, end_rows = [], [], []
    per_ep_cap = max(6, min(32, 4_096 // len(ep_mats)))
    for _, mat in ep_mats:
        sub = mat[:, :common_d]
        pick = np.unique(np.linspace(0, sub.shape[0] - 1, min(per_ep_cap, sub.shape[0])).round().astype(int))
        sampled_chunks.append(sub[pick])
        start_rows.append(sub[0])
        end_rows.append(sub[-1])

    all_pts = np.vstack(sampled_chunks)
    dims = _active_continuous_dims(all_pts, feature_names)
    if not dims:
        dims = [d for d in range(common_d) if float(np.std(all_pts[:, d])) > 1e-6]
    if not dims:
        return empty

    combined = np.vstack([all_pts, np.vstack(start_rows), np.vstack(end_rows)])
    proj_all, mode, labels = _pick_2d_projection(combined, dims, feature_names)
    n_main = all_pts.shape[0]
    n_eps = len(ep_mats)
    pts_xy = proj_all[:n_main]
    starts_xy = proj_all[n_main : n_main + n_eps]
    ends_xy = proj_all[n_main + n_eps :]

    lo, hi = fast_percentiles_pair(pts_xy, 1.0, 99.0)
    span = np.maximum(hi - lo, 1e-4)
    norm_xy = np.clip((pts_xy - lo) / span, 0.0, 0.9999)
    gx = np.floor(norm_xy[:, 0] * _GRID_SIZE).astype(int)
    gy = np.floor(norm_xy[:, 1] * _GRID_SIZE).astype(int)
    grid = np.zeros((_GRID_SIZE, _GRID_SIZE), dtype=int)
    np.add.at(grid, (gy, gx), 1)

    flat = grid.reshape(-1)
    occupied = int(np.count_nonzero(flat))
    total_pts = int(flat.sum())
    probs = flat[flat > 0] / max(1, total_pts)
    entropy = float(-np.sum(probs * np.log(probs)))
    max_entropy = math.log(_GRID_SIZE * _GRID_SIZE)
    entropy_score = int(round(100.0 * entropy / max(max_entropy, 1e-6)))
    top2 = np.sort(flat)[-2:].sum()
    top2_pct = round(100.0 * float(top2) / max(1, total_pts), 1)
    hotspot_flagged = n_eps >= 4 and top2_pct >= 65.0

    norm_starts = np.clip((starts_xy - lo) / span, 0.0, 1.0)
    norm_ends = np.clip((ends_xy - lo) / span, 0.0, 1.0)
    return {
        "projectionMode": mode,
        "axisLabels": labels,
        "gridSize": _GRID_SIZE,
        "grid": grid.tolist(),
        "gridMax": int(flat.max()) if flat.size else 0,
        "occupiedCells": occupied,
        "gridCoveragePct": round(100.0 * occupied / float(_GRID_SIZE * _GRID_SIZE), 1),
        "spatialEntropyScore": max(0, min(100, entropy_score)),
        "top2CellConcentrationPct": top2_pct,
        "hotspotFlagged": hotspot_flagged,
        "startPoints": [[round(float(x), 3), round(float(y), 3)] for x, y in norm_starts[:128].tolist()],
        "endPoints": [[round(float(x), 3), round(float(y), 3)] for x, y in norm_ends[:128].tolist()],
    }


def compute_diversity_selection(episodes: list[dict[str, Any]]) -> dict[str, Any]:
    """Layer-4 近似重复轨迹识别与高质量代表样本推荐。"""
    by_task: dict[str, list[dict[str, Any]]] = {}
    for ep in episodes:
        s = _slice_mat(ep.get("state"), ep.get("trim"))
        if s is None or s.shape[0] < 4 or not bool(np.isfinite(s).all()):
            continue
        task = str(ep.get("task") or "default").strip() or "default"
        by_task.setdefault(task, []).append({**ep, "_mat": s})

    clusters: list[dict[str, Any]] = []
    redundant_ids: set[str] = set()
    evaluated = sum(len(group) for group in by_task.values())

    for task, group in by_task.items():
        if len(group) < 2:
            continue
        common_d = min(item["_mat"].shape[1] for item in group)
        if common_d <= 0:
            continue
        k_pts = 16
        fingerprints = []
        for item in group:
            mat = item["_mat"][:, :common_d]
            pick = np.linspace(0, mat.shape[0] - 1, k_pts)
            resampled = np.column_stack([np.interp(pick, np.arange(mat.shape[0]), mat[:, d]) for d in range(common_d)])
            fingerprints.append(resampled)
        stack = np.stack(fingerprints, axis=0)  # (N, 16, D)
        flat_all = stack.reshape(-1, common_d)
        stds = np.maximum(np.std(flat_all, axis=0), 1e-4)
        means = np.mean(flat_all, axis=0)
        normed = ((stack - means) / stds).reshape(len(group), -1)

        n = len(group)
        parent = list(range(n))

        def find(x: int) -> int:
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        # 向量化计算成对均方根距离，避免大数据集双层 Python 循环瓶颈
        dim_flat = max(1, normed.shape[1])
        sq = np.sum(normed * normed, axis=1, keepdims=True)
        rms_sq = np.maximum(0.0, sq + sq.T - 2.0 * (normed @ normed.T)) / float(dim_flat)
        pair_i, pair_j = np.nonzero(np.triu(rms_sq <= (0.12 * 0.12), k=1))
        for i, j in zip(pair_i.tolist(), pair_j.tolist()):
            ri, rj = find(i), find(j)
            if ri != rj:
                parent[rj] = ri

        groups_map: dict[int, list[int]] = {}
        for i in range(n):
            groups_map.setdefault(find(i), []).append(i)
        for members in groups_map.values():
            if len(members) < 2:
                continue
            ranked = sorted(members, key=lambda idx: (-(float(group[idx].get("score") or 0.0)), str(group[idx]["assetId"])))
            keep = group[ranked[0]]
            drops = [group[idx]["assetId"] for idx in ranked[1:]]
            redundant_ids.update(drops)
            clusters.append({
                "task": task,
                "size": len(members),
                "recommendedKeepAssetId": keep["assetId"],
                "recommendedKeepScore": keep.get("score"),
                "redundantAssetIds": drops,
            })

    unique_count = max(0, evaluated - len(redundant_ids))
    diversity_score = int(round(100.0 * unique_count / max(1, evaluated))) if evaluated else 100
    return {
        "evaluatedEpisodes": evaluated,
        "duplicateClusterCount": len(clusters),
        "redundantEpisodeCount": len(redundant_ids),
        "diversityScore": max(0, min(100, diversity_score)),
        "clusters": clusters[:32],
        "redundantAssetIds": sorted(redundant_ids)[:64],
    }


def analyze_dataset_diagnostics(episodes: list[dict[str, Any]], *, has_cameras: bool = False) -> dict[str, Any]:
    """统一入口：执行 Layer-3 成败初筛 + Layer-4 动作冲突 / 空间覆盖 / 多样性去重。"""
    triage = compute_outcome_triage(episodes)
    conflicts = compute_action_conflicts(episodes, has_cameras=has_cameras)
    coverage = compute_workspace_coverage(episodes)
    diversity = compute_diversity_selection(episodes)
    return {
        "ok": True,
        "engine": "embodied-dataset-diagnostics-v1",
        "episodeCount": len(episodes),
        "outcomeTriage": triage,
        "actionConflicts": conflicts,
        "workspaceCoverage": coverage,
        "diversitySelection": diversity,
    }


def _load_parquet_episodes(entry: dict[str, Any]) -> list[dict[str, Any]]:
    import pyarrow.parquet as pq
    table = pq.read_table(entry["path"])
    state_all = np.asarray(table["observation.state"].to_pylist(), dtype=np.float64) if "observation.state" in table.column_names else None
    action_all = np.asarray(table["action"].to_pylist(), dtype=np.float64) if "action" in table.column_names else None
    ts_all = np.asarray([float(v) for v in table["timestamp"].to_pylist()], dtype=np.float64) if "timestamp" in table.column_names else None
    ep_col = np.asarray([int(v) for v in table["episode_index"].to_pylist()], dtype=np.int64) if "episode_index" in table.column_names else None

    unique_eps = sorted(set(ep_col.tolist())) if ep_col is not None and ep_col.size else []
    if len(unique_eps) > 1:
        out = []
        for ep_idx in unique_eps:
            mask = ep_col == ep_idx
            fps = entry.get("fps")
            if not fps and ts_all is not None:
                ts_sub = ts_all[mask]
                deltas = np.diff(ts_sub)
                pos = deltas[deltas > 0]
                if pos.size:
                    fps = 1.0 / float(np.median(pos))
            out.append({
                "assetId": f"{entry['assetId']}#ep-{ep_idx}",
                "episodeIndex": int(ep_idx),
                "task": entry.get("task") or "default",
                "score": entry.get("score"),
                "fps": fps or 30.0,
                "frameCount": int(np.count_nonzero(mask)),
                "featureNames": entry.get("featureNames"),
                "trim": entry.get("trim"),
                "state": state_all[mask] if state_all is not None else None,
                "action": action_all[mask] if action_all is not None else None,
            })
        return out

    fps = entry.get("fps")
    if not fps and ts_all is not None and ts_all.size >= 2:
        deltas = np.diff(ts_all)
        pos = deltas[deltas > 0]
        if pos.size:
            fps = 1.0 / float(np.median(pos))
    return [{
        "assetId": entry["assetId"],
        "episodeIndex": unique_eps[0] if len(unique_eps) == 1 else entry.get("episodeIndex"),
        "task": entry.get("task") or "default", "score": entry.get("score"),
        "fps": fps or 30.0, "frameCount": int(table.num_rows),
        "featureNames": entry.get("featureNames"), "trim": entry.get("trim"),
        "state": state_all, "action": action_all,
    }]


def _select_strided_indices(total: int, max_frames: int) -> list[int]:
    if max_frames <= 0 or total <= max_frames:
        return list(range(total))
    edge = 8 if max_frames >= 24 else max(1, max_frames // 4)
    head = min(edge, total)
    tail = min(edge, max(0, total - head))
    picks: set[int] = set(range(head)) | set(range(total - tail, total))
    remaining = max(0, max_frames - len(picks))
    if remaining > 0 and total > head + tail:
        mid = np.linspace(head, total - tail - 1, remaining).round().astype(int).tolist()
        picks.update(int(i) for i in mid)
    return sorted(picks)


def _load_hdf5_sequence_episode(entry: dict[str, Any], max_frames_per_episode: int = 96) -> dict[str, Any]:
    import h5py
    members = list(entry.get("members") or [])
    trim = entry.get("trim")
    if isinstance(trim, dict) and members:
        n_all = len(members)
        start = max(0, min(n_all - 1, int(trim.get("startFrame") or 0)))
        end = int(trim["endFrame"]) if trim.get("endFrame") is not None else (n_all - 1)
        end = max(start, min(n_all - 1, end))
        if end > start:
            members = members[start : end + 1]
    total_frames = len(members)
    limit = int(entry.get("maxFramesPerEpisode") if entry.get("maxFramesPerEpisode") is not None else max_frames_per_episode)
    indices = _select_strided_indices(total_frames, limit)
    strided = len(indices) < total_frames
    times, s_rows, a_rows, sampled_indices = [], [], [], []
    for idx in indices:
        member = members[idx]
        with h5py.File(member["path"], "r") as handle:
            t_val = None
            if "timestamps" in handle:
                t_val = float(np.asarray(handle["timestamps"][()]).reshape(-1)[0])
            s_val = np.asarray(handle["puppet/joint_position"][()], dtype=np.float64).reshape(-1) if "puppet/joint_position" in handle else None
            a_val = np.asarray(handle["master/joint_position"][()], dtype=np.float64).reshape(-1) if "master/joint_position" in handle else None
            if t_val is not None:
                times.append((idx, t_val))
            if s_val is not None:
                s_rows.append(s_val)
                sampled_indices.append(idx)
            if a_val is not None:
                a_rows.append(a_val)
    fps = entry.get("fps")
    if not fps and len(times) >= 2:
        adjacent = [r_t - l_t for (l_i, l_t), (r_i, r_t) in zip(times, times[1:]) if r_i == l_i + 1 and r_t > l_t]
        deltas = adjacent if adjacent else [(r_t - l_t) / max(1, r_i - l_i) for (l_i, l_t), (r_i, r_t) in zip(times, times[1:]) if r_t > l_t and r_i > l_i]
        if deltas:
            med_dt = float(np.median(deltas))
            fps = (1000.0 / med_dt) if med_dt > 2.0 else (1.0 / med_dt)
    state = np.vstack(s_rows) if s_rows else None
    action = np.vstack(a_rows) if (a_rows and len(a_rows) == len(s_rows)) else None
    return {
        "assetId": entry["assetId"], "episodeIndex": entry.get("episodeIndex"),
        "task": entry.get("task") or "default", "score": entry.get("score"),
        "fps": fps or 20.0, "frameCount": total_frames if strided else len(s_rows),
        "sampledFrameCount": len(s_rows), "strided": strided,
        "featureNames": entry.get("featureNames"), "trim": None,
        "state": state, "action": action,
    }


def _load_umi_episode(entry: dict[str, Any]) -> dict[str, Any]:
    req = entry.get("required") or {}
    def read_csv(p: str) -> list[dict[str, str]]:
        with Path(p).open(encoding="utf-8-sig", newline="") as stream:
            return list(csv.DictReader(stream))
    rgb_rows = read_csv(req["rgbTimestamps"])
    vive_rows = read_csv(req["vive"])
    clamp_rows = read_csv(req["clamp"])
    rgb_t = np.asarray([float(r["timestamp_ns"]) for r in rgb_rows], dtype=np.float64)
    vive_t = np.asarray([float(r["timestamp_ns"]) for r in vive_rows], dtype=np.float64)
    clamp_t = np.asarray([float(r["timestamp_ns"]) for r in clamp_rows], dtype=np.float64)
    pose = np.asarray([[float(r[k]) for k in ("x_m", "y_m", "z_m", "qx", "qy", "qz", "qw")] for r in vive_rows], dtype=np.float64)
    pose[:, 3:7] = align_quaternion_signs(pose[:, 3:7])
    interp_pose = np.column_stack([np.interp(rgb_t, vive_t, pose[:, c]) for c in range(7)])
    q_norms = np.linalg.norm(interp_pose[:, 3:7], axis=1, keepdims=True)
    valid_q = q_norms[:, 0] > 1e-8
    interp_pose[valid_q, 3:7] /= q_norms[valid_q]
    interp_clamp = np.interp(rgb_t, clamp_t, np.asarray([float(r["value"]) for r in clamp_rows], dtype=np.float64))
    state = np.column_stack([interp_pose, interp_clamp])
    span = (rgb_t[-1] - rgb_t[0]) / 1e9 if rgb_t.size >= 2 else 0.0
    fps = (rgb_t.size - 1) / span if span > 0 else 40.0
    return {
        "assetId": entry["assetId"], "episodeIndex": entry.get("episodeIndex"),
        "task": entry.get("task") or "default", "score": entry.get("score"),
        "fps": fps, "frameCount": int(rgb_t.size),
        "featureNames": ["x", "y", "z", "qx", "qy", "qz", "qw", "gripper"],
        "trim": entry.get("trim"), "state": state, "action": None,
    }


def run_manifest(manifest: dict[str, Any]) -> dict[str, Any]:
    loaded = []
    skipped = []
    max_frames_per_ep = int(manifest.get("maxFramesPerEpisode") if manifest.get("maxFramesPerEpisode") is not None else 96)
    for entry in manifest.get("episodes") or []:
        try:
            kind = entry.get("kind")
            if kind == "parquet":
                loaded.extend(_load_parquet_episodes(entry))
            elif kind == "hdf5_sequence":
                loaded.append(_load_hdf5_sequence_episode(entry, max_frames_per_episode=max_frames_per_ep))
            elif kind == "umi":
                loaded.append(_load_umi_episode(entry))
            else:
                skipped.append({"assetId": entry.get("assetId"), "reason": f"unsupported kind: {kind}"})
        except Exception as error:
            skipped.append({"assetId": entry.get("assetId"), "reason": str(error)})
    result = analyze_dataset_diagnostics(loaded, has_cameras=bool(manifest.get("hasCameras")))
    result["skipped"] = skipped
    result["stridedEpisodeCount"] = sum(1 for item in loaded if item.get("strided"))
    return result


if __name__ == "__main__":
    import os
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", default="", help="Optional JSON output file path to bypass stdout buffer limits")
    args = parser.parse_args()
    try:
        payload = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
        result = run_manifest(payload)
        if args.output:
            out_path = Path(args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")
            tmp_path.write_text(json.dumps(result, ensure_ascii=True, allow_nan=False), encoding="utf-8")
            os.replace(tmp_path, out_path)
            print(json.dumps({"ok": True, "output": str(out_path), "episodeCount": result.get("episodeCount", 0)}, ensure_ascii=True))
        else:
            print(json.dumps(result, ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=True))
        raise SystemExit(1)
