"""单条具身轨迹物理与控制动力学质检引擎（纯 NumPy，只读无副作用）。

覆盖 8 项核心具身物理检查与平滑度遥测：
  1. `signal_non_static`：整段状态/动作死锁静止检测（编码器卡死/空录）
  2. `signal_step_spike`：拓扑感知五点窗口单帧孤立毛刺检测（兼容四元数/欧拉角/二值夹爪）
  3. `head_tail_idle`：首尾静止发呆区间检测与安全裁剪建议 [suggestedTrimIn, suggestedTrimOut]
  4. `high_action_jerk` + SPARC / LDJ：高频反向抖动检测与时长无关运动平滑度遥测
  5. `gripper_chatter`：2 秒滑动窗夹爪迟滞高频反复抽搐检测
  6. `state_action_lag` + 同批次硬件伺服延迟标定：自动区分绝对位置与 Delta 动作空间，速度互相关 + 残差比检测持续控制滞后
  7. `action_tracking_stall`：指令显著偏离状态但机械臂持续卡停（碰撞/堵转/电机掉使能）
  8. `joint_limit_saturation`：零配置边界削波贴平 + 可选内置/自定义机型软限位与角速度包络核验
"""
from __future__ import annotations

from functools import lru_cache
import json
import math
from pathlib import Path
from typing import Any

import numpy as np

from channel_semantics import (
    classify_channels,
    compute_semantic_diffs_and_bridge,
    detect_gripper_dims,
    fast_percentile_single,
    fast_percentiles_pair,
)

BUILTIN_ROBOT_PROFILES: dict[str, dict[str, Any]] = {
    "auto": {
        "id": "auto",
        "name": "自动（零配置统计推断）",
        "dof": None,
        "units": "auto",
        "joint_limits": None,
        "max_vel": None,
    },
    "so101": {
        "id": "so101",
        "name": "SO-100 / SO-101（6 轴桌面机械臂）",
        "dof": 6,
        "units": "deg",
        "joint_limits": [
            [-130.0, 130.0], [-110.0, 110.0], [-110.0, 110.0],
            [-115.0, 115.0], [-175.0, 175.0], [-5.0, 105.0],
        ],
        "max_vel": [260.0, 260.0, 260.0, 320.0, 360.0, 400.0],
    },
    "aloha_vx300s": {
        "id": "aloha_vx300s",
        "name": "ALOHA ViperX-300S（14 轴双臂）",
        "dof": 14,
        "units": "rad",
        "joint_limits": [
            [-3.14, 3.14], [-1.85, 1.25], [-1.76, 1.60], [-3.14, 3.14], [-1.86, 2.23], [-3.14, 3.14], [0.0, 1.5],
            [-3.14, 3.14], [-1.85, 1.25], [-1.76, 1.60], [-3.14, 3.14], [-1.86, 2.23], [-3.14, 3.14], [0.0, 1.5],
        ],
        "max_vel": [3.8, 3.8, 3.8, 4.5, 4.5, 5.0, 6.0] * 2,
    },
    "piper": {
        "id": "piper",
        "name": "AgileX Piper（7 轴单臂）",
        "dof": 7,
        "units": "rad",
        "joint_limits": [
            [-2.62, 2.62], [0.0, 3.14], [-2.97, 0.0], [-1.83, 1.83], [-1.22, 1.22], [-3.14, 3.14], [0.0, 0.08],
        ],
        "max_vel": [3.5, 3.5, 3.5, 4.2, 4.2, 5.0, 2.0],
    },
    "franka_panda": {
        "id": "franka_panda",
        "name": "Franka Emika Panda（7+1 轴）",
        "dof": 8,
        "units": "rad",
        "joint_limits": [
            [-2.8973, 2.8973], [-1.7628, 1.7628], [-2.8973, 2.8973], [-3.0718, -0.0698],
            [-2.8973, 2.8973], [-0.0175, 3.7525], [-2.8973, 2.8973], [0.0, 0.08],
        ],
        "max_vel": [2.175, 2.175, 2.175, 2.175, 2.61, 2.61, 2.61, 1.0],
    },
}


def resolve_robot_profile(spec: str | dict[str, Any] | None) -> dict[str, Any]:
    """解析内置机型预设、自定义字典或本地 JSON 配置文件，无效时回退至 auto。"""
    if isinstance(spec, dict):
        if spec.get("joint_limits") or spec.get("max_vel"):
            return {
                "id": str(spec.get("id") or "custom"),
                "name": str(spec.get("name") or "自定义机型"),
                "units": str(spec.get("units") or "rad"),
                "joint_limits": spec.get("joint_limits"),
                "max_vel": spec.get("max_vel"),
            }
        spec = spec.get("id")
    key = str(spec or "auto").strip()
    if not key or key.lower() in BUILTIN_ROBOT_PROFILES:
        return dict(BUILTIN_ROBOT_PROFILES.get(key.lower(), BUILTIN_ROBOT_PROFILES["auto"]))
    try:
        path = Path(key)
        if path.is_file() and path.suffix.lower() == ".json":
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and (data.get("joint_limits") or data.get("max_vel")):
                return {
                    "id": str(data.get("id") or path.stem),
                    "name": str(data.get("name") or path.stem),
                    "units": str(data.get("units") or "rad"),
                    "joint_limits": data.get("joint_limits"),
                    "max_vel": data.get("max_vel"),
                }
    except Exception:
        pass
    return dict(BUILTIN_ROBOT_PROFILES["auto"])


def _issue(code: str, message: str, severity: str = "中", field: str | None = None,
           actual: Any = None, expected: Any = None, frame: int | None = None) -> dict[str, Any]:
    item: dict[str, Any] = {
        "code": code,
        "severity": severity,
        "message": message,
        "field": field,
        "actual": actual,
        "expected": expected,
    }
    if frame is not None:
        item["row"] = int(frame)
    return item


def _to_2d(matrix: np.ndarray | list | None) -> np.ndarray | None:
    if matrix is None:
        return None
    arr = np.asarray(matrix, dtype=np.float64)
    if arr.size == 0:
        return None
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.ndim != 2 or arr.shape[0] == 0 or arr.shape[1] == 0:
        return None
    return arr


def _extract_contiguous_runs(mask: np.ndarray, *, min_run: int) -> list[dict[str, int]]:
    runs: list[dict[str, int]] = []
    if mask.size < min_run or not bool(mask.any()):
        return runs
    start: int | None = None
    for index, flag in enumerate(mask.tolist()):
        if flag and start is None:
            start = index
        elif not flag and start is not None:
            if index - start >= min_run:
                runs.append({"startFrame": start, "endFrame": index - 1, "length": index - start})
            start = None
    if start is not None and mask.size - start >= min_run:
        runs.append({"startFrame": start, "endFrame": int(mask.size - 1), "length": int(mask.size - start)})
    return runs


def _select_continuous_dims(mat: np.ndarray, feature_names: list[str] | None = None) -> list[int]:
    if mat.ndim != 2 or mat.shape[0] < 4 or mat.shape[1] == 0:
        return []
    sem = classify_channels(mat, feature_names)
    skip = set(sem.get("discrete_dims") or ()) | set(sem.get("quat_dims") or ())
    if not bool(np.isfinite(mat).all()):
        return [
            d for d in range(mat.shape[1])
            if d not in skip and np.isfinite(mat[:, d]).all() and float(mat[:, d].max() - mat[:, d].min()) > 1e-4
        ]
    spans = mat.max(axis=0) - mat.min(axis=0)
    return [d for d in range(mat.shape[1]) if d not in skip and float(spans[d]) > 1e-4]


def _mean_channel_corr(a: np.ndarray, b: np.ndarray) -> float:
    length = a.shape[0]
    if length < 6 or a.shape != b.shape:
        return 0.0
    ac = a - a.mean(axis=0, keepdims=True)
    bc = b - b.mean(axis=0, keepdims=True)
    var_a = np.einsum("ij,ij->j", ac, ac)
    var_b = np.einsum("ij,ij->j", bc, bc)
    denom = np.sqrt(var_a * var_b)
    valid = denom > 1e-8
    if not bool(valid.any()):
        return 0.0
    cov = np.einsum("ij,ij->j", ac[:, valid], bc[:, valid])
    return float((cov / denom[valid]).mean())


def _classify_action_space(state: np.ndarray, action: np.ndarray, dims: list[int]) -> str:
    n = min(state.shape[0], action.shape[0])
    if n < 12 or not dims:
        return "position"
    s = state[:n, dims]
    a = action[:n, dims]
    ds = s[1:] - s[:-1]
    r_pos = max(_mean_channel_corr(a[:-1], s[:-1]), _mean_channel_corr(a[:-1], s[1:]))
    r_vel = _mean_channel_corr(a[:-1], ds)
    s_span = np.maximum(s.max(axis=0) - s.min(axis=0), 1e-4)
    a_mag = fast_percentile_single(np.abs(a), 90.0)
    scale_ratio = float(np.median(a_mag / s_span))
    if r_vel > r_pos + 0.15 or (scale_ratio < 0.15 and r_pos < 0.45):
        return "delta"
    return "position"


def _compute_lag_correlations(cmd: np.ndarray, meas: np.ndarray, lags: list[int]) -> dict[int, float]:
    cmd = cmd - cmd.mean(axis=0, keepdims=True)
    meas = meas - meas.mean(axis=0, keepdims=True)
    m, d = cmd.shape
    zeros = np.zeros((1, d), dtype=np.float64)
    cs_a = np.vstack((zeros, np.cumsum(cmd, axis=0)))
    cs_a2 = np.vstack((zeros, np.cumsum(cmd * cmd, axis=0)))
    cs_b = np.vstack((zeros, np.cumsum(meas, axis=0)))
    cs_b2 = np.vstack((zeros, np.cumsum(meas * meas, axis=0)))

    k_count = len(lags)
    sa0_arr = np.empty(k_count, dtype=np.intp)
    sa1_arr = np.empty(k_count, dtype=np.intp)
    sb0_arr = np.empty(k_count, dtype=np.intp)
    sb1_arr = np.empty(k_count, dtype=np.intp)
    len_arr = np.empty(k_count, dtype=np.intp)
    ab_dots = np.zeros((k_count, d), dtype=np.float64)

    for idx_k, lag in enumerate(lags):
        if lag >= 0:
            length = max(0, m - lag)
            sa0, sa1, sb0, sb1 = 0, length, min(m, lag), min(m, lag + length)
        else:
            shift = -lag
            length = max(0, m - shift)
            sa0, sa1, sb0, sb1 = min(m, shift), min(m, shift + length), 0, length
        sa0_arr[idx_k], sa1_arr[idx_k], sb0_arr[idx_k], sb1_arr[idx_k] = sa0, sa1, sb0, sb1
        min_req = 6 if lag == 0 else 8
        if length >= min_req:
            len_arr[idx_k] = length
            ab_dots[idx_k] = np.einsum("ij,ij->j", cmd[sa0:sa1], meas[sb0:sb1])
        else:
            len_arr[idx_k] = 0

    safe_len = np.maximum(len_arr, 1)[:, None]
    inv_l = 1.0 / safe_len
    sum_a = cs_a[sa1_arr] - cs_a[sa0_arr]
    sum_b = cs_b[sb1_arr] - cs_b[sb0_arr]
    var_a = np.maximum(0.0, (cs_a2[sa1_arr] - cs_a2[sa0_arr]) - (sum_a * sum_a) * inv_l)
    var_b = np.maximum(0.0, (cs_b2[sb1_arr] - cs_b2[sb0_arr]) - (sum_b * sum_b) * inv_l)
    denom = np.sqrt(var_a * var_b)
    cov = ab_dots - (sum_a * sum_b) * inv_l

    valid = (denom > 1e-8) & (len_arr[:, None] > 0)
    ratios = np.where(valid, cov / np.where(valid, denom, 1.0), 0.0)
    counts = valid.sum(axis=1)
    means = np.where(counts > 0, ratios.sum(axis=1) / np.maximum(counts, 1), 0.0)
    return {lag: float(means[idx_k]) for idx_k, lag in enumerate(lags)}


def detect_signal_non_static(
    state: np.ndarray | None,
    action: np.ndarray | None,
    *,
    static_min_frames: int = 8,
    static_epsilon: float = 1e-6,
) -> dict[str, Any]:
    """检测整条轨迹是否死锁静止（全维度最大极差 <= static_epsilon）。"""
    static_cols: list[str] = []
    for name, mat in (("observation.state", state), ("action", action)):
        if mat is None or mat.shape[0] < static_min_frames or not bool(np.isfinite(mat).all()):
            continue
        max_span = float(np.max(np.ptp(mat, axis=0)))
        if max_span <= static_epsilon:
            static_cols.append(name)
    return {"flagged": bool(static_cols), "columns": static_cols}


def detect_signal_spikes(
    state: np.ndarray | None,
    action: np.ndarray | None,
    *,
    feature_names: list[str] | None = None,
    spike_min_abs: float = 2.5,
    spike_ratio: float = 15.0,
    max_step_delta: float = 0.0,
) -> dict[str, Any]:
    """拓扑感知五点局部窗口单帧毛刺与突变检测。"""
    targets: list[dict[str, Any]] = []
    findings: list[dict[str, Any]] = []
    spike_frames: set[int] = set()

    for col_name, mat in (("observation.state", state), ("action", action)):
        if mat is None or mat.ndim != 2 or mat.shape[0] < 3 or mat.shape[1] == 0:
            continue
        if not bool(np.isfinite(mat).all()):
            continue
        semantics = classify_channels(mat, feature_names)
        diffs, bridge = compute_semantic_diffs_and_bridge(mat, semantics)
        row_dims: dict[int, set[int]] = {}
        row_deltas: dict[int, float] = {}

        if max_step_delta > 0:
            exceed_r, exceed_d = np.nonzero(diffs > max_step_delta)
            for r, d in zip(exceed_r.tolist(), exceed_d.tolist()):
                frame_idx = int(r + 1)
                row_dims.setdefault(frame_idx, set()).add(int(d))
                row_deltas[frame_idx] = max(row_deltas.get(frame_idx, 0.0), float(diffs[r, d]))

        if mat.shape[0] >= 5:
            in_jump = diffs[:-1]
            out_jump = diffs[1:]
            min_edge = np.minimum(in_jump, out_jump)
            bilateral = (min_edge >= spike_min_abs) & (min_edge > np.maximum(bridge * 5.0, 1e-4))
            if bool(bilateral.any()):
                edge_is_candidate = np.zeros_like(diffs, dtype=bool)
                edge_is_candidate[:-1] |= bilateral
                edge_is_candidate[1:] |= bilateral
                baseline = np.empty(mat.shape[1], dtype=np.float64)
                for d in range(mat.shape[1]):
                    clean_edges = diffs[~edge_is_candidate[:, d], d]
                    baseline[d] = float(np.median(clean_edges)) if clean_edges.size > 0 else float(np.median(diffs[:, d]))
                scale = np.maximum(baseline, 1e-3)
                chan_span = np.ptp(mat, axis=0)
                spike_mask = bilateral & (
                    min_edge > np.maximum.reduce([scale * spike_ratio, np.full_like(scale, spike_min_abs), chan_span * 0.08])
                )
                hit_r, hit_d = np.nonzero(spike_mask)
                for r, d in zip(hit_r.tolist(), hit_d.tolist()):
                    frame_idx = int(r + 1)
                    row_dims.setdefault(frame_idx, set()).add(int(d))
                    row_deltas[frame_idx] = max(row_deltas.get(frame_idx, 0.0), float(max(in_jump[r, d], out_jump[r, d])))

        for frame_idx, dims in sorted(row_dims.items()):
            sorted_dims = sorted(dims)
            spike_frames.add(frame_idx)
            targets.append({"column": col_name, "frame": frame_idx, "dims": sorted_dims, "delta": round(row_deltas.get(frame_idx, 0.0), 4)})
            if len(findings) < 24:
                findings.append({
                    "column": col_name,
                    "frame": frame_idx,
                    "dims": sorted_dims,
                    "delta": round(row_deltas.get(frame_idx, 0.0), 4),
                })

    return {
        "flagged": bool(targets),
        "spikeCount": len(targets),
        "spikeFrames": sorted(spike_frames)[:64],
        "spikeTargets": targets[:64],
        "findings": findings,
    }


def detect_head_tail_idle(
    state: np.ndarray | None,
    action: np.ndarray | None,
    fps: float,
    *,
    feature_names: list[str] | None = None,
    profile: str = "balanced",
    _precomputed_dims: list[int] | None = None,
) -> dict[str, Any]:
    """检测轨迹首尾静止发呆区间并给出推荐安全裁剪窗。"""
    mat = state if state is not None else action
    empty = {
        "idleHeadFrames": 0, "idleTailFrames": 0, "idleRatio": 0.0,
        "suggestedTrimIn": None, "suggestedTrimOut": None, "flagged": False,
    }
    if mat is None or mat.shape[0] < 24 or not bool(np.isfinite(mat).all()):
        return empty
    dims = _precomputed_dims if _precomputed_dims is not None else _select_continuous_dims(mat, feature_names)
    if not dims:
        return empty
    n = mat.shape[0]
    sub = mat[:, dims]
    p2, p98 = fast_percentiles_pair(sub, 2.0, 98.0)
    span = np.maximum(p98 - p2, 1e-4)
    step = np.max(np.abs(sub[1:] - sub[:-1]) / span, axis=1)
    if action is not None and action.shape == mat.shape and bool(np.isfinite(action).all()):
        asub = action[:, dims]
        ap2, ap98 = fast_percentiles_pair(asub, 2.0, 98.0)
        aspan = np.maximum(ap98 - ap2, 1e-4)
        astep = np.max(np.abs(asub[1:] - asub[:-1]) / aspan, axis=1)
        step = np.maximum(step, astep)

    prof = str(profile or "balanced").strip().lower()
    quiet_th = 0.004 if prof == "strict" else (0.002 if prof == "relaxed" else 0.003)
    ratio_th = 0.14 if prof == "strict" else (0.28 if prof == "relaxed" else 0.20)
    active = np.flatnonzero(step > quiet_th)
    if active.size == 0:
        return empty
    first_active = int(active[0])
    last_active = int(active[-1]) + 1
    head_idle = first_active
    tail_idle = max(0, (n - 1) - last_active)
    total_idle = head_idle + tail_idle
    idle_ratio = total_idle / float(n)
    safe_fps = max(1.0, float(fps or 30.0))
    min_idle_frames = max(10, int(round(safe_fps * 0.4)))
    pad = min(5, max(2, int(round(safe_fps * 0.1))))
    trim_in = max(0, head_idle - pad) if head_idle > pad else 0
    trim_out = min(n - 1, last_active + pad) if tail_idle > pad else (n - 1)
    flagged = total_idle >= min_idle_frames and idle_ratio >= ratio_th and trim_out > trim_in + 4
    return {
        "idleHeadFrames": head_idle,
        "idleTailFrames": tail_idle,
        "idleRatio": round(idle_ratio, 4),
        "suggestedTrimIn": trim_in if flagged else None,
        "suggestedTrimOut": trim_out if flagged else None,
        "flagged": flagged,
    }


@lru_cache(maxsize=32)
def _cached_rfft_band(n_fft: int, dt: float, safe_fps: float) -> tuple[np.ndarray, np.ndarray]:
    freqs = np.fft.rfftfreq(n_fft, d=dt)
    fc_limit = min(10.0, safe_fps * 0.49)
    in_band = freqs <= fc_limit
    return in_band, freqs[in_band]


def compute_sparc_and_ldj(
    mat: np.ndarray | None,
    fps: float,
    *,
    feature_names: list[str] | None = None,
    _precomputed_dims: list[int] | None = None,
) -> dict[str, float | None]:
    """计算时长无关的运动平滑度指标：SPARC（频谱弧长）与 LDJ（对数无量纲加加速度）。"""
    empty = {"sparcScore": None, "ldjScore": None}
    if mat is None or mat.ndim != 2 or mat.shape[0] < 12 or not bool(np.isfinite(mat).all()):
        return empty
    dims = _precomputed_dims if _precomputed_dims is not None else _select_continuous_dims(mat, feature_names)
    if not dims:
        return empty
    safe_fps = max(1.0, float(fps or 30.0))
    dt = 1.0 / safe_fps
    sub = mat[:, dims]
    p5, p95 = fast_percentiles_pair(sub, 5.0, 95.0)
    span = np.maximum(p95 - p5, 1e-4)
    norm_pos = sub / span

    vel_vec = (norm_pos[1:] - norm_pos[:-1]) / dt
    speed = np.linalg.norm(vel_vec, axis=1) / math.sqrt(len(dims))
    v_peak = float(np.max(speed))
    if not math.isfinite(v_peak) or v_peak <= 1e-6:
        return empty

    n_fft = 1 << max(8, int(math.ceil(math.log2(max(16, speed.size)))) + 2)
    spec = np.abs(np.fft.rfft(speed, n=n_fft))
    spec_max = float(np.max(spec))
    if spec_max <= 1e-12:
        return empty
    spec_norm = spec / spec_max
    in_band, f_band = _cached_rfft_band(n_fft, round(dt, 8), round(safe_fps, 4))
    s_band = spec_norm[in_band]
    above = np.flatnonzero(s_band >= 0.05)
    if above.size < 2:
        sparc_val = -1.0
    else:
        cut_idx = int(above[-1])
        f_sel = f_band[: cut_idx + 1]
        s_sel = s_band[: cut_idx + 1]
        f_span = max(float(f_sel[-1]), 1e-6)
        df = np.diff(f_sel) / f_span
        ds = np.diff(s_sel)
        sparc_val = -float(np.sum(np.sqrt(df * df + ds * ds)))

    ldj_val: float | None = None
    if vel_vec.shape[0] >= 4:
        acc = (vel_vec[1:] - vel_vec[:-1]) / dt
        jerk = (acc[1:] - acc[:-1]) / dt
        duration = float(speed.size) * dt
        jerk_sq_int = float(np.sum(np.sum(jerk * jerk, axis=1)) * dt)
        dimless = (duration ** 3 / max(v_peak * v_peak, 1e-12)) * jerk_sq_int
        if math.isfinite(dimless) and dimless > 1e-12:
            ldj_val = round(-math.log(dimless), 3)

    return {
        "sparcScore": round(sparc_val, 3) if math.isfinite(sparc_val) else None,
        "ldjScore": ldj_val,
    }


def detect_action_jerk(
    mat: np.ndarray | None,
    fps: float,
    *,
    feature_names: list[str] | None = None,
    profile: str = "balanced",
    _precomputed_dims: list[int] | None = None,
) -> dict[str, Any]:
    """检测遥操持续高频反向抖动（Jerk）。"""
    empty = {"jerkIndex": 0.0, "jerkReversalRate": 0.0, "jerkPeakFrames": [], "flagged": False}
    if mat is None or mat.ndim != 2 or mat.shape[0] < 20 or not bool(np.isfinite(mat).all()):
        return empty
    dims = _precomputed_dims if _precomputed_dims is not None else _select_continuous_dims(mat, feature_names)
    if not dims:
        return empty
    sub = mat[:, dims]
    p5, p95 = fast_percentiles_pair(sub, 5.0, 95.0)
    span = np.maximum(p95 - p5, 1e-4)
    norm_pos = sub / span
    vel = np.diff(norm_pos, axis=0)
    acc = np.diff(vel, axis=0)
    jerk = np.diff(acc, axis=0)
    if jerk.shape[0] < 6:
        return empty

    vel_mag = np.abs(vel)
    sig_move = vel_mag > 0.012
    reversals = (vel[:-1] * vel[1:] < 0.0) & sig_move[:-1] & sig_move[1:]
    active_steps = int(np.count_nonzero(sig_move[:-1] | sig_move[1:]))
    reversal_rate = float(np.count_nonzero(reversals) / max(1, active_steps)) if active_steps >= 10 else 0.0

    jerk_row = np.linalg.norm(jerk, axis=1) / math.sqrt(len(dims))
    p95_jerk = float(fast_percentile_single(jerk_row, 95.0))
    # 归一化位置跨度下的绝对高频 Jerk 指数（避免全程持续抖动抬高 median 导致漏检）
    jerk_index = float(p95_jerk / 0.015)

    prof = str(profile or "balanced").strip().lower()
    rev_th = 0.24 if prof == "strict" else (0.40 if prof == "relaxed" else 0.30)
    idx_th = 3.0 if prof == "strict" else (5.0 if prof == "relaxed" else 3.8)
    flagged = reversal_rate >= rev_th and jerk_index >= idx_th and p95_jerk >= 0.045
    peaks = np.flatnonzero(jerk_row >= max(p95_jerk, 0.045))
    return {
        "jerkIndex": round(jerk_index, 3),
        "jerkReversalRate": round(reversal_rate, 4),
        "jerkPeakFrames": [int(idx + 2) for idx in peaks[:16].tolist()] if flagged else [],
        "flagged": bool(flagged),
    }


def _count_hysteresis_reversals(series: np.ndarray, min_step: float) -> list[int]:
    """返回滞后反向翻转发生的帧索引列表。"""
    if series.size < 4 or min_step <= 1e-6:
        return []
    pivot = float(series[0])
    direction = 0
    reversal_frames: list[int] = []
    for index in range(1, series.size):
        value = float(series[index])
        diff = value - pivot
        if direction == 0:
            if abs(diff) >= min_step:
                direction = 1 if diff > 0 else -1
                pivot = value
        elif direction == 1:
            if value > pivot:
                pivot = value
            elif pivot - value >= min_step:
                direction = -1
                pivot = value
                reversal_frames.append(index)
        else:
            if value < pivot:
                pivot = value
            elif value - pivot >= min_step:
                direction = 1
                pivot = value
                reversal_frames.append(index)
    return reversal_frames


def detect_gripper_chatter(
    state: np.ndarray | None,
    action: np.ndarray | None,
    fps: float,
    *,
    feature_names: list[str] | None = None,
    gripper_series: list[np.ndarray] | None = None,
    profile: str = "balanced",
) -> dict[str, Any]:
    """基于迟滞阈值检测 2 秒滑动窗内的夹爪高频反复开合抽搐。"""
    candidates: list[np.ndarray] = []
    if gripper_series:
        candidates.extend(np.asarray(col, dtype=np.float64).reshape(-1) for col in gripper_series if len(col) >= 8)
    else:
        for mat in (action, state):
            if mat is None or mat.ndim != 2 or mat.shape[0] < 12 or not bool(np.isfinite(mat).all()):
                continue
            for dim in detect_gripper_dims(feature_names, mat.shape[1]):
                candidates.append(mat[:, dim])
            if candidates:
                break

    safe_fps = max(1.0, float(fps or 30.0))
    win_frames = max(6, int(round(safe_fps * 2.0)))
    prof = str(profile or "balanced").strip().lower()
    win_thresh = 4 if prof == "strict" else (7 if prof == "relaxed" else 5)

    max_total_rev = 0
    max_win_rev = 0
    first_frame: int | None = None
    for series in candidates:
        if series.size < 12 or not bool(np.isfinite(series).all()):
            continue
        p2, p98 = fast_percentiles_pair(series, 2.0, 98.0)
        span = float(p98 - p2)
        if span <= 1e-3:
            continue
        # 最小翻转幅值需同时满足 >= 22% 跨度且 >= 0.05（避免小幅噪声误报）
        min_step = max(span * 0.22, 0.05)
        revs = _count_hysteresis_reversals(series, min_step)
        max_total_rev = max(max_total_rev, len(revs))
        if not revs:
            continue
        left = 0
        for right in range(len(revs)):
            while revs[right] - revs[left] > win_frames:
                left += 1
            count = right - left + 1
            if count > max_win_rev:
                max_win_rev = count
                first_frame = revs[left]

    flagged = max_win_rev >= win_thresh
    return {
        "gripperReversals": max_total_rev,
        "gripperWindowReversals": max_win_rev,
        "firstChatterFrame": first_frame if flagged else None,
        "flagged": flagged,
    }


def detect_state_action_lag_and_stall(
    state: np.ndarray | None,
    action: np.ndarray | None,
    fps: float,
    *,
    feature_names: list[str] | None = None,
    profile: str = "balanced",
    _precomputed_dims: list[int] | None = None,
) -> dict[str, Any]:
    """检测 State-Action 控制滞后与发指令机械臂卡停（堵转/碰撞）。"""
    empty = {
        "actionSpace": "unknown", "lagFrames": 0, "rawBestLag": 0, "lagMs": 0.0,
        "lagCorrZero": 0.0, "lagCorrBest": 0.0, "lagFlagged": False, "suggestedLagShift": 0,
        "lagIsHardwareCharacteristic": False,
        "trackingNrmse": 0.0, "stallRuns": [], "stallFlagged": False,
    }
    if (
        state is None or action is None
        or state.ndim != 2 or action.ndim != 2
        or state.shape[0] < 20 or action.shape[0] < 20
        or state.shape[1] != action.shape[1]
        or not (bool(np.isfinite(state).all()) and bool(np.isfinite(action).all()))
    ):
        return empty

    n = min(state.shape[0], action.shape[0])
    dims = _precomputed_dims if _precomputed_dims is not None else _select_continuous_dims(state[:n], feature_names)
    if not dims:
        return empty

    space = _classify_action_space(state[:n], action[:n], dims)
    s64 = state[:n, dims]
    a64 = action[:n, dims]
    ds64 = s64[1:] - s64[:-1]
    cmd_raw, meas_raw = (a64[:-1], ds64) if space == "delta" else (a64[1:] - a64[:-1], ds64)
    # 仅在计算滞后互相关时对极端单帧飞点温和截断（p95*1.25 对平滑曲线无损且能免疫单帧大毛刺）
    def _clip_extreme(mat_in: np.ndarray) -> np.ndarray:
        p95_abs = fast_percentile_single(np.abs(mat_in), 95.0)
        cap = np.where(p95_abs > 1e-6, p95_abs * 1.25, np.inf)
        return np.clip(mat_in, -cap, cap)
    cmd, meas = _clip_extreme(cmd_raw), _clip_extreme(meas_raw)

    lags = list(range(-6, 9))
    corrs = _compute_lag_correlations(cmd, meas, lags)
    r0 = corrs[0]
    r1 = corrs[1]
    best_lag = max(lags, key=lambda k: (round(corrs[k], 6), -abs(k)))
    r_best = corrs[best_lag]

    prof = str(profile or "balanced").strip().lower()
    min_abs_lag = 2 if prof == "strict" else (4 if prof == "relaxed" else 3)
    min_best_r = 0.75 if prof == "strict" else (0.85 if prof == "relaxed" else 0.80)
    baseline_r = max(r0, r1) if best_lag > 0 else r0
    res_best = math.sqrt(max(0.0, 1.0 - min(1.0, r_best)))
    res_zero = math.sqrt(max(1e-6, 1.0 - min(1.0, r0)))
    res_base = math.sqrt(max(1e-6, 1.0 - min(1.0, baseline_r)))
    max_err_ratio = 0.65 if prof == "strict" else (0.45 if prof == "relaxed" else 0.55)
    lag_flagged = (
        abs(best_lag) >= min_abs_lag
        and r_best >= min_best_r
        and (r_best - r0) >= 0.015
        and (res_best / res_zero) <= max_err_ratio
        and (res_best / res_base) <= min(0.75, max_err_ratio + 0.15)
    )

    safe_fps = max(1.0, float(fps or 30.0))
    lag_ms = round((best_lag / safe_fps) * 1000.0, 1)

    tracking_nrmse = 0.0
    stall_runs: list[dict[str, int]] = []
    if space == "position":
        p2, p98 = fast_percentiles_pair(s64, 2.0, 98.0)
        span = np.maximum(p98 - p2, 1e-3)
        diff_norm = np.abs(a64 - s64) / span
        tracking_nrmse = round(float(np.sqrt(np.mean(diff_norm * diff_norm))), 4)

        step_norm = np.abs(s64[1:] - s64[:-1]) / span
        cmd_err_step = diff_norm[:-1].max(axis=1)
        vel_step = step_norm.max(axis=1)
        err_thresh = 0.18 if prof == "strict" else (0.30 if prof == "relaxed" else 0.24)
        min_run = max(10, int(round(safe_fps * 0.45)))
        stalled_mask = (cmd_err_step >= err_thresh) & (vel_step <= 0.008)
        stall_runs = _extract_contiguous_runs(stalled_mask, min_run=min_run)

    return {
        "actionSpace": space,
        "lagFrames": int(best_lag) if lag_flagged else 0,
        "rawBestLag": int(best_lag),
        "lagMs": lag_ms if lag_flagged else 0.0,
        "lagCorrZero": round(r0, 4),
        "lagCorrBest": round(r_best, 4),
        "lagFlagged": bool(lag_flagged),
        "suggestedLagShift": int(best_lag) if lag_flagged else 0,
        "lagIsHardwareCharacteristic": False,
        "trackingNrmse": tracking_nrmse,
        "stallRuns": stall_runs,
        "stallFlagged": bool(stall_runs),
    }


def detect_joint_limit_saturation(
    state: np.ndarray | None,
    action: np.ndarray | None,
    fps: float,
    *,
    feature_names: list[str] | None = None,
    robot_profile: str | dict[str, Any] = "auto",
    profile: str = "balanced",
    _precomputed_dims: list[int] | None = None,
    _precomputed_space: str | None = None,
) -> dict[str, Any]:
    """检测关节限位削波饱和（零配置统计推断 + 可选机型限位与速度包络）。"""
    empty = {"profileId": "auto", "saturationHits": [], "velocityHits": [], "flagged": False}
    if state is None or state.ndim != 2 or state.shape[0] < 16 or not bool(np.isfinite(state).all()):
        return empty
    dims = _precomputed_dims if _precomputed_dims is not None else _select_continuous_dims(state, feature_names)
    if not dims:
        return empty

    safe_fps = max(1.0, float(fps or 30.0))
    prof_mode = str(profile or "balanced").strip().lower()
    min_run = max(8, int(round(safe_fps * (0.35 if prof_mode == "strict" else 0.50))))
    robot_cfg = resolve_robot_profile(robot_profile)

    sat_hits: list[dict[str, Any]] = []
    vel_hits: list[dict[str, Any]] = []
    if robot_cfg.get("id") != "auto":
        limits = robot_cfg.get("joint_limits")
        max_vel = robot_cfg.get("max_vel")
        n_dims = state.shape[1]
        if isinstance(limits, list) and len(limits) >= n_dims:
            prof_span = float(np.median([hi - lo for lo, hi in limits[:n_dims]]))
            data_max = float(np.max(np.abs(state[:, dims]))) if dims else 0.0
            unit_ok = not (prof_span > 60.0 and data_max <= 6.6)
            if unit_ok:
                for d in dims:
                    lo, hi = float(limits[d][0]), float(limits[d][1])
                    margin = 0.02 * (hi - lo)
                    near_bound = (state[:, d] <= lo + margin) | (state[:, d] >= hi - margin)
                    runs = _extract_contiguous_runs(near_bound, min_run=min_run)
                    if runs:
                        sat_hits.append({"dim": d, "mode": "profile_limit", "frame": runs[0]["startFrame"], "length": runs[0]["length"]})
        if isinstance(max_vel, list) and len(max_vel) >= n_dims and state.shape[0] >= 3:
            vel_abs = np.abs(np.diff(state, axis=0)) * safe_fps
            for d in dims:
                lim_v = float(max_vel[d])
                exceed = np.flatnonzero(vel_abs[:, d] > lim_v * 1.15)
                if exceed.size >= 2:
                    vel_hits.append({"dim": d, "frame": int(exceed[0] + 1), "peakVel": round(float(vel_abs[exceed, d].max()), 3), "limitVel": round(lim_v, 3)})

    has_pos_action = (
        action is not None
        and action.shape == state.shape
        and bool(np.isfinite(action).all())
        and (
            _precomputed_space == "position"
            if _precomputed_space in {"position", "delta"}
            else (_classify_action_space(state, action, dims) == "position")
        )
    )
    seen_dims = {hit["dim"] for hit in sat_hits}
    rem_dims = [d for d in dims if d not in seen_dims]
    if has_pos_action and rem_dims:
        sub = state[:, rem_dims]
        lo_v = sub.min(axis=0)
        hi_v = sub.max(axis=0)
        span_v = hi_v - lo_v
        asub = action[:-1, rem_dims]
        push_hi = asub >= (hi_v + 0.10 * span_v)
        push_lo = asub <= (lo_v - 0.10 * span_v)
        cand_cols = np.flatnonzero((span_v > 1e-3) & ((push_hi.sum(axis=0) >= min_run) | (push_lo.sum(axis=0) >= min_run)))
        for idx_c in cand_cols.tolist():
            d = rem_dims[idx_c]
            col = sub[:, idx_c]
            lo, hi, span = float(lo_v[idx_c]), float(hi_v[idx_c]), float(span_v[idx_c])
            vel = np.abs(np.diff(col))
            pinned_hi = (col[:-1] >= hi - 0.012 * span) & (vel <= 1e-4 * span)
            pinned_lo = (col[:-1] <= lo + 0.012 * span) & (vel <= 1e-4 * span)
            clip_mask = (pinned_hi & push_hi[:, idx_c]) | (pinned_lo & push_lo[:, idx_c])
            runs = _extract_contiguous_runs(clip_mask, min_run=min_run)
            if runs:
                sat_hits.append({"dim": d, "mode": "empirical_clipping", "frame": runs[0]["startFrame"], "length": runs[0]["length"]})

    return {
        "profileId": str(robot_cfg.get("id") or "auto"),
        "saturationHits": sat_hits[:8],
        "velocityHits": vel_hits[:8],
        "flagged": bool(sat_hits or vel_hits),
    }


def analyze_episode_physics(
    state: np.ndarray | list | None,
    action: np.ndarray | list | None,
    fps: float | None,
    *,
    feature_names: list[str] | None = None,
    options: dict[str, Any] | None = None,
    gripper_series: list[np.ndarray] | None = None,
    check_lag_and_stall: bool = True,
) -> dict[str, Any]:
    """统一入口：对单条具身轨迹执行全部物理与控制动力学质检。"""
    opts = dict(options or {})
    profile = str(opts.get("profile") or "balanced").strip().lower()
    robot_profile = opts.get("robotProfile") or "auto"
    static_min_frames = int(opts.get("staticMinFrames", 8))
    static_epsilon = float(opts.get("staticEpsilon", 1e-6))
    spike_min_abs = float(opts.get("spikeMinAbs", 2.5))
    spike_ratio = float(opts.get("spikeRatio", 15.0))
    max_step_delta = float(opts.get("maxStepDelta", 0.0))

    s_mat = _to_2d(state)
    a_mat = _to_2d(action)
    safe_fps = float(fps) if isinstance(fps, (int, float)) and math.isfinite(fps) and fps > 0 else 30.0
    primary = s_mat if s_mat is not None else a_mat
    dims = _select_continuous_dims(primary, feature_names) if primary is not None else []

    issues: list[dict[str, Any]] = []

    non_static = detect_signal_non_static(s_mat, a_mat, static_min_frames=static_min_frames, static_epsilon=static_epsilon)
    if non_static["flagged"]:
        cols = ", ".join(non_static["columns"])
        issues.append(_issue("signal_non_static", f"轨迹通道 {cols} 全程静止死锁（疑似编码器卡死或空录）", "高", field=cols, actual=0.0, expected=f"> {static_epsilon}"))

    spikes = detect_signal_spikes(s_mat, a_mat, feature_names=feature_names, spike_min_abs=spike_min_abs, spike_ratio=spike_ratio, max_step_delta=max_step_delta)
    if spikes["flagged"]:
        first = spikes["spikeTargets"][0]
        issues.append(_issue(
            "signal_step_spike",
            f"检测到 {spikes['spikeCount']} 处单帧信号毛刺或超限跳变（首处 {first['column']} 第 {first['frame']} 帧，幅值 {first['delta']}）",
            "高",
            field=first["column"],
            actual=spikes["spikeFrames"][:16],
            expected=0,
            frame=first["frame"],
        ))

    idle = detect_head_tail_idle(s_mat, a_mat, safe_fps, feature_names=feature_names, profile=profile, _precomputed_dims=dims)
    if idle["flagged"]:
        issues.append(_issue(
            "head_tail_idle",
            f"首尾静止发呆占比 {round(idle['idleRatio'] * 100, 1)}%（头 {idle['idleHeadFrames']} 帧 / 尾 {idle['idleTailFrames']} 帧），建议裁剪至 [{idle['suggestedTrimIn']}, {idle['suggestedTrimOut']}]",
            "中",
            field="trajectory",
            actual=idle["idleRatio"],
            expected="首尾死区低于阈值",
            frame=0,
        ))

    smooth_target = a_mat if (a_mat is not None and (s_mat is None or a_mat.shape == s_mat.shape)) else s_mat
    smooth_dims = dims if (smooth_target is primary) else (_select_continuous_dims(smooth_target, feature_names) if smooth_target is not None else [])
    smoothness = compute_sparc_and_ldj(smooth_target, safe_fps, feature_names=feature_names, _precomputed_dims=smooth_dims)
    jerk = detect_action_jerk(smooth_target, safe_fps, feature_names=feature_names, profile=profile, _precomputed_dims=smooth_dims)
    if jerk["flagged"]:
        issues.append(_issue(
            "high_action_jerk",
            f"检测到动作高频反向抖动（反转率 {round(jerk['jerkReversalRate'] * 100, 1)}%，Jerk 指数 {jerk['jerkIndex']}）",
            "中",
            field="action",
            actual=jerk["jerkIndex"],
            expected="平滑连续动作",
            frame=jerk["jerkPeakFrames"][0] if jerk["jerkPeakFrames"] else None,
        ))

    chatter = detect_gripper_chatter(s_mat, a_mat, safe_fps, feature_names=feature_names, gripper_series=gripper_series, profile=profile)
    if chatter["flagged"]:
        issues.append(_issue(
            "gripper_chatter",
            f"夹爪 2 秒窗内高频反复抽搐 {chatter['gripperWindowReversals']} 次（总翻转 {chatter['gripperReversals']} 次）",
            "中",
            field="gripper",
            actual=chatter["gripperWindowReversals"],
            expected="稳定开合",
            frame=chatter["firstChatterFrame"],
        ))

    if check_lag_and_stall:
        lag_stall = detect_state_action_lag_and_stall(s_mat, a_mat, safe_fps, feature_names=feature_names, profile=profile, _precomputed_dims=dims)
    else:
        lag_stall = {
            "actionSpace": "unknown", "lagFrames": 0, "rawBestLag": 0, "lagMs": 0.0,
            "lagCorrZero": 0.0, "lagCorrBest": 0.0, "lagFlagged": False, "suggestedLagShift": 0,
            "lagIsHardwareCharacteristic": False, "trackingNrmse": 0.0, "stallRuns": [], "stallFlagged": False,
        }
    if lag_stall["lagFlagged"]:
        issues.append(_issue(
            "state_action_lag",
            f"检测到 State-Action 控制滞后 {lag_stall['lagFrames']} 帧（{lag_stall['lagMs']} ms，相关系数 {lag_stall['lagCorrZero']} → {lag_stall['lagCorrBest']}）",
            "中",
            field="action",
            actual=lag_stall["lagFrames"],
            expected="<= 2 帧",
        ))
    if lag_stall["stallFlagged"]:
        first_stall = lag_stall["stallRuns"][0]
        issues.append(_issue(
            "action_tracking_stall",
            f"指令显著偏离但机械臂持续卡停（第 {first_stall['startFrame']}–{first_stall['endFrame']} 帧，共 {len(lag_stall['stallRuns'])} 段）",
            "中",
            field="observation.state",
            actual=first_stall["length"],
            expected=0,
            frame=first_stall["startFrame"],
        ))

    saturation = detect_joint_limit_saturation(
        s_mat, a_mat, safe_fps,
        feature_names=feature_names,
        robot_profile=robot_profile,
        profile=profile,
        _precomputed_dims=dims,
        _precomputed_space=lag_stall["actionSpace"],
    )
    if saturation["flagged"]:
        first_hit = (saturation["saturationHits"] or saturation["velocityHits"])[0]
        issues.append(_issue(
            "joint_limit_saturation",
            f"检测到关节限位饱和或超速（限位命中 {len(saturation['saturationHits'])} 处，超速命中 {len(saturation['velocityHits'])} 处）",
            "中",
            field=f"dim_{first_hit['dim']}",
            actual=first_hit,
            expected=f"profile={saturation['profileId']}",
            frame=first_hit.get("frame"),
        ))

    has_high = any(item["severity"] == "高" for item in issues)
    has_med = any(item["severity"] == "中" for item in issues)
    status = "invalid" if has_high else "warning" if has_med else "verified"
    metrics = {
        "frameCount": int(primary.shape[0]) if primary is not None else 0,
        "fps": round(safe_fps, 3),
        "continuousDims": len(dims),
        "staticFlagged": non_static["flagged"],
        "spikeCount": spikes["spikeCount"],
        "spikeFrames": spikes["spikeFrames"],
        "spikeTargets": spikes["spikeTargets"],
        "idleHeadFrames": idle["idleHeadFrames"],
        "idleTailFrames": idle["idleTailFrames"],
        "idleRatio": idle["idleRatio"],
        "suggestedTrimIn": idle["suggestedTrimIn"],
        "suggestedTrimOut": idle["suggestedTrimOut"],
        "headTailIdleFlagged": idle["flagged"],
        "sparcScore": smoothness["sparcScore"],
        "ldjScore": smoothness["ldjScore"],
        "jerkIndex": jerk["jerkIndex"],
        "jerkReversalRate": jerk["jerkReversalRate"],
        "jerkPeakFrames": jerk["jerkPeakFrames"],
        "highActionJerkFlagged": jerk["flagged"],
        "gripperReversals": chatter["gripperReversals"],
        "gripperWindowReversals": chatter["gripperWindowReversals"],
        "gripperChatterFlagged": chatter["flagged"],
        **lag_stall,
        "robotProfileId": saturation["profileId"],
        "saturationHits": saturation["saturationHits"],
        "velocityHits": saturation["velocityHits"],
        "jointLimitFlagged": saturation["flagged"],
    }
    return {"status": status, "engine": "embodied-physics-v1", "metrics": metrics, "issues": issues}


def calibrate_cohort_servo_lag(physics_reports: list[dict[str, Any]]) -> int:
    """同批次硬件伺服延迟自动标定。

    当同一批次（>=3 条轨迹）中 >=60%（3 条时 100%、4 条时 75%）呈现一致的 2~4 帧伺服滞后
    （距批次中位数 <=1 帧）时，识别为机型固有硬件延迟，将对应告警降级为 `信息`（不扣分、不阻断），
    同时保留 lagFrames / suggestedLagShift 供训练前对齐使用。返回被标定降级的轨迹数。
    """
    valid = [
        item for item in physics_reports
        if isinstance(item, dict)
        and isinstance(item.get("metrics"), dict)
        and item["metrics"].get("actionSpace") in ("position", "delta")
    ]
    n = len(valid)
    if n < 3:
        return 0
    flagged = [item for item in valid if item["metrics"].get("lagFlagged") and 2 <= int(item["metrics"].get("lagFrames") or 0) <= 4]
    required = n if n == 3 else (3 if n == 4 else math.ceil(n * 0.6))
    if len(flagged) < required:
        return 0
    lags = [int(item["metrics"]["lagFrames"]) for item in flagged]
    median_lag = float(np.median(lags))
    if not (2.0 <= median_lag <= 4.0):
        return 0
    consistent = [item for item in flagged if abs(int(item["metrics"]["lagFrames"]) - median_lag) <= 1.0]
    if len(consistent) < required:
        return 0

    calibrated = 0
    for report in consistent:
        report["metrics"]["lagIsHardwareCharacteristic"] = True
        for issue in report.get("issues") or []:
            if issue.get("code") == "state_action_lag":
                issue["severity"] = "信息"
                issue["message"] = (
                    f"识别为同批次固有伺服延迟（{report['metrics']['lagFrames']} 帧 / {report['metrics']['lagMs']} ms，"
                    f"批次中位 {median_lag:.1f} 帧），已降级为信息提示不扣分"
                )
        has_high = any(item.get("severity") == "高" for item in report.get("issues") or [])
        has_med = any(item.get("severity") == "中" for item in report.get("issues") or [])
        report["status"] = "invalid" if has_high else "warning" if has_med else "verified"
        calibrated += 1
    return calibrated
