"""物理合法、可逆、非破坏的具身轨迹信号修片引擎（纯 NumPy，零 SciPy）。

严格按确定性顺序执行（绝不修改原始文件，仅以 Recipe 配方在预览与交付导出时生效）：
  1. 拓扑感知单帧毛刺修复：
     - SO(3) 四元数：半球对齐 + SLERP 球面线性中点（严格保持单位模长 1.0）
     - 欧拉角：跨 ±π 最短弧中点（防止角度卷绕拉歪）
     - 离散/二值夹爪：仅在两侧邻帧完全一致时修复孤立错包，绝不伪造 0.5 半开合态
  2. State-Action 控制滞后时间对齐（`lagShift`，限幅 [-8, 8] 帧）
  3. 几何保真 Savitzky-Golay 平滑（Vandermonde 伪逆精确 FIR 权重，窗口 5/7/9）：
     - 离散夹爪逐字节原样跳过
     - 欧拉角先解卷绕再平滑并折返 (-π, π]
     - 四元数先半球对齐再平滑并重新单位归一化
  4. 安全首尾静止死区裁剪（`trim: [startFrame, endFrame]`）
"""
from __future__ import annotations

import argparse
import csv
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
from typing import Any

import numpy as np

from channel_semantics import (
    align_quaternion_signs,
    classify_channels,
    slerp_midpoint,
    wrap_to_pi,
)
from physics_qc import analyze_episode_physics, detect_signal_spikes

VALID_SMOOTH_WINDOWS = (5, 7, 9)


def normalize_smooth_entry(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    try:
        win = int(raw.get("window", 5))
    except (TypeError, ValueError):
        win = 5
    if win not in VALID_SMOOTH_WINDOWS:
        win = min(VALID_SMOOTH_WINDOWS, key=lambda w: abs(w - win))
    try:
        poly = int(raw.get("polyorder", 2))
    except (TypeError, ValueError):
        poly = 2
    poly = max(1, min(min(2, win - 2), poly))
    raw_cols = raw.get("columns")
    if isinstance(raw_cols, list) and raw_cols:
        cols = sorted({str(c) for c in raw_cols if str(c) in {"action", "observation.state"}})
    else:
        cols = ["action"]
    if not cols:
        return None
    return {"window": win, "polyorder": poly, "columns": cols}


def normalize_episode_recipe(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    if raw.get("autoRepairSpikes") is True:
        out["autoRepairSpikes"] = True
    repairs = []
    if isinstance(raw.get("spikeRepairs"), list):
        for item in raw["spikeRepairs"]:
            if not isinstance(item, dict):
                continue
            col = str(item.get("column") or "observation.state")
            if col not in {"observation.state", "action"}:
                continue
            try:
                frame = int(item.get("frame", -1))
            except (TypeError, ValueError):
                continue
            if frame < 1 or not isinstance(item.get("dims"), list):
                continue
            dims = sorted({int(d) for d in item["dims"] if isinstance(d, (int, float)) and not isinstance(d, bool) and int(d) >= 0})
            if dims:
                repairs.append({"column": col, "frame": frame, "dims": dims})
    if repairs:
        out["spikeRepairs"] = repairs
    lag_raw = raw.get("lagShift")
    if lag_raw is not None and not isinstance(lag_raw, bool):
        try:
            lag = max(-8, min(8, int(lag_raw)))
            if lag != 0:
                out["lagShift"] = lag
        except (TypeError, ValueError):
            pass
    smooth = normalize_smooth_entry(raw.get("smooth"))
    if smooth is not None:
        out["smooth"] = smooth
    trim_raw = raw.get("trim")
    if isinstance(trim_raw, (list, tuple)) and len(trim_raw) == 2:
        try:
            t0, t1 = int(trim_raw[0]), int(trim_raw[1])
            if t0 >= 0 and t1 > t0:
                out["trim"] = [t0, t1]
        except (TypeError, ValueError):
            pass
    return out


def normalize_recipe(raw: Any) -> dict[str, Any]:
    """校验并规范化整份批次可逆修片 Recipe JSON。"""
    if not isinstance(raw, dict):
        return {"version": "refinery-recipe-v1", "episodes": {}}
    episodes_raw = raw.get("episodes") if isinstance(raw.get("episodes"), dict) else {}
    episodes: dict[str, dict[str, Any]] = {}
    for key, entry in episodes_raw.items():
        norm = normalize_episode_recipe(entry)
        if norm:
            episodes[str(key)] = norm
    default_entry = normalize_episode_recipe(raw.get("defaults"))
    result: dict[str, Any] = {"version": "refinery-recipe-v1", "episodes": episodes}
    if default_entry:
        result["defaults"] = default_entry
    return result


def recipe_sha256(recipe: dict[str, Any]) -> str:
    canonical = json.dumps(normalize_recipe(recipe), sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def resolve_episode_recipe(recipe: dict[str, Any] | None, *keys: Any) -> dict[str, Any]:
    """按候选标识（assetId / episodeIndex / relativePath）合并 defaults 与单条配置。"""
    norm = normalize_recipe(recipe)
    merged = dict(norm.get("defaults") or {})
    episodes = norm.get("episodes") or {}
    for key in keys:
        if key is None:
            continue
        k = str(key)
        if k in episodes:
            merged.update(episodes[k])
            break
    return normalize_episode_recipe(merged)


def interpolate_semantic_frame(
    orig: np.ndarray,
    frame: int,
    dims: list[int],
    semantics: dict[str, Any],
) -> dict[int, float]:
    """针对单帧异常点按通道几何语义计算安全修复值。"""
    out: dict[int, float] = {}
    dim_set = {d for d in dims if 0 <= d < orig.shape[1]}
    if not dim_set or frame <= 0 or frame >= orig.shape[0] - 1:
        return out

    handled: set[int] = set()
    for group in semantics.get("quat_groups") or ():
        if any(g in dim_set for g in group):
            idx = list(group)
            mid_q = slerp_midpoint(orig[frame - 1, idx], orig[frame + 1, idx])
            if mid_q is not None:
                for k, d in enumerate(group):
                    out[d] = float(mid_q[k])
            handled.update(group)

    euler_dims: set[int] = semantics.get("euler_dims") or set()
    discrete_dims: set[int] = semantics.get("discrete_dims") or set()
    for d in sorted(dim_set - handled):
        prev_v = float(orig[frame - 1, d])
        next_v = float(orig[frame + 1, d])
        if not (math.isfinite(prev_v) and math.isfinite(next_v)):
            continue
        if d in discrete_dims:
            if abs(prev_v - next_v) <= 1e-4:
                out[d] = prev_v
            continue
        if d in euler_dims:
            delta = float(wrap_to_pi(next_v - prev_v))
            out[d] = float(wrap_to_pi(prev_v + 0.5 * delta))
            continue
        out[d] = 0.5 * (prev_v + next_v)
    return out


def apply_spike_repairs_to_matrices(
    state_mat: np.ndarray | None,
    action_mat: np.ndarray | None,
    repairs: list[dict[str, Any]],
    *,
    feature_names: list[str] | None = None,
) -> tuple[np.ndarray | None, np.ndarray | None, int]:
    """对 state / action 矩阵执行非破坏性拓扑感知单帧毛刺修复。"""
    s_out = state_mat.copy() if isinstance(state_mat, np.ndarray) else None
    a_out = action_mat.copy() if isinstance(action_mat, np.ndarray) else None
    repaired_count = 0

    for col_name, orig, target in (
        ("observation.state", state_mat, s_out),
        ("action", action_mat, a_out),
    ):
        if orig is None or target is None or orig.ndim != 2 or orig.shape[0] < 3:
            continue
        col_repairs = [r for r in repairs if r.get("column") == col_name]
        if not col_repairs:
            continue
        sem = classify_channels(orig, feature_names)
        for item in col_repairs:
            frame = int(item["frame"])
            dims = [int(d) for d in item.get("dims") or []]
            vals = interpolate_semantic_frame(orig, frame, dims, sem)
            if vals:
                for d, v in vals.items():
                    target[frame, d] = v
                repaired_count += 1
    return s_out, a_out, repaired_count


@lru_cache(maxsize=16)
def _savgol_weights(window: int, polyorder: int) -> np.ndarray:
    half = window // 2
    x = np.arange(-half, half + 1, dtype=np.float64)
    vander = np.vander(x, N=polyorder + 1, increasing=True)
    return np.linalg.pinv(vander)[0].copy()


def _savgol_1d(col: np.ndarray, window: int, polyorder: int) -> np.ndarray:
    if col.size < window or not bool(np.isfinite(col).all()):
        return col.copy()
    weights = _savgol_weights(window, polyorder)
    half = window // 2
    padded = np.pad(col.astype(np.float64, copy=False), (half, half), mode="edge")
    return np.convolve(padded, weights[::-1], mode="valid")


def apply_lag_shift_to_action(action: np.ndarray | None, lag_frames: int) -> np.ndarray | None:
    """将动作序列按 `lag_frames` 帧平移对齐观测状态。"""
    if action is None or not isinstance(action, np.ndarray) or action.size == 0:
        return action
    k = max(-8, min(8, int(lag_frames or 0)))
    if k == 0 or action.shape[0] <= abs(k) + 1:
        return action.copy()
    out = action.copy()
    if k > 0:
        out[k:] = action[:-k]
        out[:k] = action[0]
    else:
        s = -k
        out[:-s] = action[s:]
        out[-s:] = action[-1]
    return out


def apply_geometry_safe_smooth(
    matrix: np.ndarray | None,
    *,
    window: int = 5,
    polyorder: int = 2,
    feature_names: list[str] | None = None,
) -> np.ndarray | None:
    """几何保真 Savitzky-Golay 平滑（保持单位四元数、欧拉角周期与离散夹爪）。"""
    if matrix is None or not isinstance(matrix, np.ndarray) or matrix.ndim != 2:
        return matrix
    n_rows, n_dims = int(matrix.shape[0]), int(matrix.shape[1])
    if n_rows < window or n_dims == 0 or not bool(np.isfinite(matrix).all()):
        return matrix.copy()

    orig_dtype = matrix.dtype
    out = matrix.astype(np.float64, copy=True)
    sem = classify_channels(out, feature_names)
    handled: set[int] = set()

    for grp in sem.get("quat_groups") or ():
        idx = list(grp)
        aligned = align_quaternion_signs(out[:, idx])
        sm = np.column_stack([_savgol_1d(aligned[:, k], window, polyorder) for k in range(4)])
        norms = np.linalg.norm(sm, axis=1, keepdims=True)
        valid = (norms[:, 0] > 1e-8) & np.isfinite(norms[:, 0])
        sm[valid] = sm[valid] / norms[valid]
        out[valid, idx[0] : idx[3] + 1] = sm[valid]
        handled.update(idx)

    euler_dims = set(sem.get("euler_dims") or ())
    discrete_dims = set(sem.get("discrete_dims") or ())
    for d in range(n_dims):
        if d in handled or d in discrete_dims:
            continue
        col = out[:, d]
        if d in euler_dims:
            out[:, d] = wrap_to_pi(_savgol_1d(np.unwrap(col), window, polyorder))
        else:
            out[:, d] = _savgol_1d(col, window, polyorder)

    return out.astype(orig_dtype, copy=False)


def apply_episode_remedies(
    state_mat: np.ndarray | None,
    action_mat: np.ndarray | None,
    recipe_entry: dict[str, Any] | None,
    *,
    feature_names: list[str] | None = None,
) -> tuple[np.ndarray | None, np.ndarray | None, dict[str, Any]]:
    """按确定性顺序应用单条轨迹的全部可逆修片操作，返回新矩阵与审计摘要。"""
    entry = normalize_episode_recipe(recipe_entry)
    s_cur = np.asarray(state_mat, dtype=np.float64).copy() if state_mat is not None else None
    a_cur = np.asarray(action_mat, dtype=np.float64).copy() if action_mat is not None else None
    frames_before = int(s_cur.shape[0]) if isinstance(s_cur, np.ndarray) else (int(a_cur.shape[0]) if isinstance(a_cur, np.ndarray) else 0)

    repairs = list(entry.get("spikeRepairs") or [])
    if entry.get("autoRepairSpikes") and (s_cur is not None or a_cur is not None):
        detected = detect_signal_spikes(s_cur, a_cur, feature_names=feature_names)
        existing_keys = {(r["column"], int(r["frame"])) for r in repairs}
        for tgt in detected.get("spikeTargets") or []:
            key = (tgt["column"], int(tgt["frame"]))
            if key not in existing_keys:
                repairs.append({"column": tgt["column"], "frame": int(tgt["frame"]), "dims": list(tgt["dims"])})
                existing_keys.add(key)

    repaired_spikes = 0
    if repairs:
        s_cur, a_cur, repaired_spikes = apply_spike_repairs_to_matrices(s_cur, a_cur, repairs, feature_names=feature_names)

    lag_shift = int(entry.get("lagShift") or 0)
    if lag_shift != 0 and isinstance(a_cur, np.ndarray):
        a_cur = apply_lag_shift_to_action(a_cur, lag_shift)

    smoothed_cols: list[str] = []
    smooth_cfg = entry.get("smooth")
    if smooth_cfg:
        win, poly, cols = smooth_cfg["window"], smooth_cfg["polyorder"], smooth_cfg["columns"]
        if "action" in cols and isinstance(a_cur, np.ndarray):
            a_cur = apply_geometry_safe_smooth(a_cur, window=win, polyorder=poly, feature_names=feature_names)
            smoothed_cols.append("action")
        if "observation.state" in cols and isinstance(s_cur, np.ndarray):
            s_cur = apply_geometry_safe_smooth(s_cur, window=win, polyorder=poly, feature_names=feature_names)
            smoothed_cols.append("observation.state")

    trim_applied = None
    trim_raw = entry.get("trim")
    if trim_raw and frames_before >= 2:
        t0 = max(0, min(frames_before - 2, int(trim_raw[0])))
        t1 = max(t0 + 1, min(frames_before - 1, int(trim_raw[1])))
        if isinstance(s_cur, np.ndarray):
            s_cur = s_cur[t0 : t1 + 1]
        if isinstance(a_cur, np.ndarray):
            a_cur = a_cur[t0 : t1 + 1]
        trim_applied = [t0, t1]

    frames_after = int(s_cur.shape[0]) if isinstance(s_cur, np.ndarray) else (int(a_cur.shape[0]) if isinstance(a_cur, np.ndarray) else 0)
    return s_cur, a_cur, {
        "repairedSpikes": repaired_spikes,
        "lagShift": lag_shift,
        "smoothedColumns": smoothed_cols,
        "trimApplied": trim_applied,
        "framesBefore": frames_before,
        "framesAfter": frames_after,
        "trimmedFrames": max(0, frames_before - frames_after),
    }


def _build_overlay(raw_mat: np.ndarray | None, eff_mat: np.ndarray | None, column: str, max_frames: int = 48) -> list[dict[str, Any]]:
    if raw_mat is None or eff_mat is None or raw_mat.shape != eff_mat.shape or raw_mat.ndim != 2 or raw_mat.shape[0] < 2:
        return []
    n_rows, n_dims = raw_mat.shape
    pick = np.unique(np.linspace(0, n_rows - 1, min(max_frames, n_rows)).round().astype(int))
    diff_rows = np.flatnonzero(np.max(np.abs(raw_mat - eff_mat), axis=1) > 1e-4)
    sample_frames = sorted(set(pick.tolist()) | set(diff_rows[:24].tolist()))[:64]
    overlay = []
    for f in sample_frames:
        for d in range(min(n_dims, 14)):
            bv, av = float(raw_mat[f, d]), float(eff_mat[f, d])
            if math.isfinite(bv) and math.isfinite(av) and abs(bv - av) > 1e-4:
                overlay.append({"column": column, "dim": d, "frame": int(f), "before": round(bv, 4), "after": round(av, 4)})
    return overlay[:200]


def preview_remedy_impact(
    state_mat: np.ndarray | None,
    action_mat: np.ndarray | None,
    fps: float,
    recipe_entry: dict[str, Any] | None,
    *,
    feature_names: list[str] | None = None,
) -> dict[str, Any]:
    """计算修片前后的物理指标对比与波形叠图差值点（纯只读）。"""
    s_raw = np.asarray(state_mat, dtype=np.float64) if state_mat is not None else None
    a_raw = np.asarray(action_mat, dtype=np.float64) if action_mat is not None else None
    before = analyze_episode_physics(s_raw, a_raw, fps, feature_names=feature_names)
    s_eff, a_eff, summary = apply_episode_remedies(s_raw, a_raw, recipe_entry, feature_names=feature_names)
    after = analyze_episode_physics(s_eff, a_eff, fps, feature_names=feature_names)

    # 裁剪对齐后比较同一帧区间的波形差异
    trim = summary.get("trimApplied")
    s_cmp = s_raw[trim[0] : trim[1] + 1] if (trim and s_raw is not None) else s_raw
    a_cmp = a_raw[trim[0] : trim[1] + 1] if (trim and a_raw is not None) else a_raw
    overlay = _build_overlay(s_cmp, s_eff, "observation.state") + _build_overlay(a_cmp, a_eff, "action")

    bm, am = before["metrics"], after["metrics"]
    sparc_gain = (
        round(am["sparcScore"] - bm["sparcScore"], 3)
        if bm.get("sparcScore") is not None and am.get("sparcScore") is not None
        else None
    )
    return {
        "ok": True,
        "summary": summary,
        "before": {
            "status": before["status"], "spikeCount": bm["spikeCount"], "lagFrames": bm["lagFrames"],
            "sparcScore": bm["sparcScore"], "ldjScore": bm["ldjScore"], "idleRatio": bm["idleRatio"],
            "issueCount": len([i for i in before["issues"] if i.get("severity") != "信息"]),
        },
        "after": {
            "status": after["status"], "spikeCount": am["spikeCount"], "lagFrames": am["lagFrames"],
            "sparcScore": am["sparcScore"], "ldjScore": am["ldjScore"], "idleRatio": am["idleRatio"],
            "issueCount": len([i for i in after["issues"] if i.get("severity") != "信息"]),
        },
        "sparcGain": sparc_gain,
        "overlay": overlay[:240],
    }


def _load_preview_manifest(manifest: dict[str, Any]) -> dict[str, Any]:
    kind = manifest.get("kind")
    fps = float(manifest.get("fps") or 30.0)
    feature_names = manifest.get("featureNames")
    state, action = None, None
    if kind == "parquet":
        import pyarrow.parquet as pq
        table = pq.read_table(manifest["path"])
        if "observation.state" in table.column_names:
            state = np.asarray(table["observation.state"].to_pylist(), dtype=np.float64)
        if "action" in table.column_names:
            action = np.asarray(table["action"].to_pylist(), dtype=np.float64)
        if not manifest.get("fps") and "timestamp" in table.column_names and table.num_rows >= 2:
            deltas = np.diff(np.asarray(table["timestamp"].to_pylist(), dtype=np.float64))
            pos = deltas[deltas > 0]
            if pos.size:
                fps = 1.0 / float(np.median(pos))
    elif kind == "hdf5_sequence":
        import h5py
        times, s_rows, a_rows = [], [], []
        for member in manifest.get("members") or []:
            with h5py.File(member["path"], "r") as handle:
                if "timestamps" in handle:
                    times.append(float(np.asarray(handle["timestamps"][()]).reshape(-1)[0]))
                if "puppet/joint_position" in handle:
                    s_rows.append(np.asarray(handle["puppet/joint_position"][()], dtype=np.float64).reshape(-1))
                if "master/joint_position" in handle:
                    a_rows.append(np.asarray(handle["master/joint_position"][()], dtype=np.float64).reshape(-1))
        state = np.vstack(s_rows) if s_rows else None
        action = np.vstack(a_rows) if (a_rows and len(a_rows) == len(s_rows)) else None
        if len(times) >= 2:
            deltas = [r - l for l, r in zip(times, times[1:]) if r > l]
            if deltas:
                med = float(np.median(deltas))
                fps = (1000.0 / med) if med > 2.0 else (1.0 / med)
    elif kind == "umi":
        req = manifest.get("required") or {}
        def read_csv(p: str) -> list[dict[str, str]]:
            with Path(p).open(encoding="utf-8-sig", newline="") as stream:
                return list(csv.DictReader(stream))
        rgb_rows, vive_rows, clamp_rows = read_csv(req["rgbTimestamps"]), read_csv(req["vive"]), read_csv(req["clamp"])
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
        feature_names = ["x", "y", "z", "qx", "qy", "qz", "qw", "gripper"]
        span = (rgb_t[-1] - rgb_t[0]) / 1e9 if rgb_t.size >= 2 else 0.0
        fps = (rgb_t.size - 1) / span if span > 0 else 40.0
    else:
        raise ValueError(f"不支持的修片预览数据类型：{kind}")
    return preview_remedy_impact(state, action, fps, manifest.get("recipe"), feature_names=feature_names)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--manifest", required=True)
    args = parser.parse_args()
    try:
        payload = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
        print(json.dumps(_load_preview_manifest(payload), ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=True))
        raise SystemExit(1)
