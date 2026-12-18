"""Zero-GPU kinematic auto-segmentation pre-labeler for Embodied AI episodes.

Reads state/action/gripper trajectories from HDF5 frame sequences, LeRobot Parquet,
or UMI sessions (read-only) and proposes temporal segments labeled:
  - 'success'      : active manipulation phase with clear motion/gripper activity
  - 'intermediate' : low-activity transition / reposition phase
  - 'tail'         : trailing settle / hold phase
  - 'discard'      : prolonged leading/trailing dead standstill
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path
from typing import Any

import numpy as np

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from channel_semantics import detect_gripper_dims
from robot_profiles import resolve_robot_profile


def _load_trajectory(entry: dict[str, Any]) -> tuple[np.ndarray, float, list[str]]:
    kind = str(entry.get("kind") or "").strip().lower()
    feature_names = list(entry.get("featureNames") or [])
    if kind == "parquet":
        import pyarrow.parquet as pq
        table = pq.read_table(entry["path"])
        col = "observation.state" if "observation.state" in table.column_names else ("action" if "action" in table.column_names else None)
        if not col:
            raise ValueError("Parquet 缺少 observation.state 或 action 列")
        mat = np.asarray(table[col].to_pylist(), dtype=np.float64)
        fps = float(entry.get("fps") or 0)
        if fps <= 0 and "timestamp" in table.column_names:
            ts = np.asarray([float(v) for v in table["timestamp"].to_pylist()], dtype=np.float64)
            deltas = np.diff(ts)
            pos = deltas[deltas > 0]
            if pos.size:
                fps = 1.0 / float(np.median(pos))
        return mat, (fps if fps > 0 else 30.0), feature_names

    if kind == "hdf5_sequence":
        import h5py
        members = list(entry.get("members") or [])
        if not members:
            raise ValueError("HDF5 序列没有帧文件")
        times, rows = [], []
        for member in members:
            with h5py.File(member["path"], "r") as handle:
                if "timestamps" in handle:
                    times.append(float(np.asarray(handle["timestamps"][()]).reshape(-1)[0]))
                if "puppet/joint_position" in handle:
                    rows.append(np.asarray(handle["puppet/joint_position"][()], dtype=np.float64).reshape(-1))
                elif "master/joint_position" in handle:
                    rows.append(np.asarray(handle["master/joint_position"][()], dtype=np.float64).reshape(-1))
        if not rows:
            raise ValueError("HDF5 序列缺少关节位置通道")
        fps = float(entry.get("fps") or 0)
        if fps <= 0 and len(times) >= 2:
            deltas = [r - l for l, r in zip(times, times[1:]) if r > l]
            if deltas:
                med = float(np.median(deltas))
                fps = (1000.0 / med) if med > 2.0 else (1.0 / med)
        return np.vstack(rows), (fps if fps > 0 else 20.0), feature_names

    if kind == "umi":
        import csv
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
        interp_pose = np.column_stack([np.interp(rgb_t, vive_t, pose[:, c]) for c in range(7)])
        interp_clamp = np.interp(rgb_t, clamp_t, np.asarray([float(r["value"]) for r in clamp_rows], dtype=np.float64))
        span = (rgb_t[-1] - rgb_t[0]) / 1e9 if rgb_t.size >= 2 else 0.0
        fps = (rgb_t.size - 1) / span if span > 0 else 40.0
        return np.column_stack([interp_pose, interp_clamp]), fps, ["x", "y", "z", "qx", "qy", "qz", "qw", "gripper"]

    raise ValueError(f"不支持自动预标的数据格式：{kind}")


def propose_kinematic_segments(
    state: np.ndarray,
    fps: float = 20.0,
    feature_names: list[str] | None = None,
    *,
    min_segment_frames: int = 8,
    idle_ratio_threshold: float = 0.08,
) -> dict[str, Any]:
    """Segment a single trajectory purely via CPU kinematics (speed valleys + gripper transitions)."""
    arr = np.asarray(state, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr[:, None]
    n_frames, n_dims = arr.shape
    safe_fps = float(fps) if (math.isfinite(fps) and fps > 0) else 20.0
    if n_frames < 2:
        return {
            "engine": "cpu-kinematic-auto-segment-v1",
            "frameCount": int(n_frames),
            "fps": round(safe_fps, 3),
            "segments": [{"id": "AUTO-1", "startFrame": 0, "endFrame": max(0, n_frames - 1), "label": "discard", "note": "帧数过短", "confidence": 0.9, "source": "cpu-kinematic-v1"}],
        }

    # Replace any isolated non-finite points defensively for segmentation only
    if not bool(np.isfinite(arr).all()):
        arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)

    diffs = np.linalg.norm(np.diff(arr, axis=0), axis=1)
    # Smooth speed over a short boxcar window to ignore single-frame jitter
    win = max(1, min(7, n_frames // 8 or 1))
    if win > 1:
        kernel = np.ones(win, dtype=np.float64) / win
        smooth_speed = np.convolve(diffs, kernel, mode="same")
    else:
        smooth_speed = diffs

    p90 = float(np.percentile(smooth_speed, 90)) if smooth_speed.size else 0.0
    idle_thresh = max(1e-5, p90 * max(0.01, float(idle_ratio_threshold)))
    active_mask = smooth_speed > idle_thresh

    min_seg = max(2, min(int(min_segment_frames), max(2, n_frames // 3)))
    active_indices = np.flatnonzero(active_mask)

    if active_indices.size == 0:
        return {
            "engine": "cpu-kinematic-auto-segment-v1",
            "frameCount": int(n_frames),
            "fps": round(safe_fps, 3),
            "segments": [{"id": "AUTO-1", "startFrame": 0, "endFrame": n_frames - 1, "label": "discard", "note": "全程近似静止", "confidence": 0.92, "source": "cpu-kinematic-v1"}],
        }

    active_start = int(active_indices[0])
    active_end = min(n_frames - 1, int(active_indices[-1]) + 1)

    # Detect internal split points: gripper actuation peaks or sustained pause valleys
    resolved_names = list(feature_names or [])
    if not resolved_names:
        inferred_profile = resolve_robot_profile(None, joint_count=n_dims)
        if inferred_profile:
            resolved_names = list(inferred_profile.get("jointNames") or [])
    grip_dims = detect_gripper_dims(resolved_names, n_dims)
    split_points: list[int] = []

    # 1) Sustained pause valleys inside [active_start, active_end]
    pause_min = max(min_seg, int(round(safe_fps * 0.4)))
    run_start = None
    for idx in range(active_start, min(active_end, smooth_speed.size)):
        if not active_mask[idx]:
            if run_start is None:
                run_start = idx
        else:
            if run_start is not None and (idx - run_start) >= pause_min:
                mid = (run_start + idx) // 2
                split_points.append(mid)
            run_start = None

    # 2) Significant gripper open/close transitions
    if grip_dims:
        grip_vel = np.zeros(max(1, n_frames - 1), dtype=np.float64)
        for dim in grip_dims:
            col = arr[:, dim]
            ptp = float(np.ptp(col))
            if ptp > 1e-4:
                grip_vel = np.maximum(grip_vel, np.abs(np.diff(col)) / ptp)
        if grip_vel.size:
            g_thresh = max(0.08, float(np.percentile(grip_vel, 96)))
            candidates = np.flatnonzero(grip_vel >= g_thresh)
            last_g = -pause_min
            for c in candidates.tolist():
                if active_start + min_seg <= c <= active_end - min_seg and (c - last_g) >= pause_min:
                    split_points.append(int(c))
                    last_g = int(c)

    # Deduplicate and enforce minimum spacing between boundaries
    boundaries = [active_start]
    for pt in sorted(set(split_points)):
        if pt - boundaries[-1] >= min_seg and active_end - pt >= min_seg:
            boundaries.append(pt)
    boundaries.append(active_end)

    raw_segments: list[dict[str, Any]] = []
    if active_start >= max(4, min_seg // 2):
        raw_segments.append({
            "startFrame": 0,
            "endFrame": active_start - 1,
            "label": "discard",
            "note": "首段静止等待",
            "confidence": 0.88,
        })

    for seg_i in range(len(boundaries) - 1):
        s_f = boundaries[seg_i]
        e_f = boundaries[seg_i + 1] if seg_i == len(boundaries) - 2 else (boundaries[seg_i + 1] - 1)
        if e_f < s_f:
            continue
        seg_slice = smooth_speed[s_f : min(smooth_speed.size, e_f + 1)]
        seg_speed = float(np.mean(seg_slice)) if seg_slice.size else 0.0
        grip_delta = 0.0
        for dim in grip_dims:
            grip_delta = max(grip_delta, float(np.ptp(arr[s_f : e_f + 1, dim])))
        is_active = seg_speed >= idle_thresh * 1.4 or grip_delta > 0.05
        label = "success" if is_active else "intermediate"
        note = f"动作段 #{seg_i + 1}（均速 {seg_speed:.3f}）" if is_active else f"过渡段 #{seg_i + 1}"
        conf = round(min(0.95, 0.68 + 0.22 * min(1.0, seg_speed / max(1e-6, p90))), 2)
        raw_segments.append({
            "startFrame": int(s_f),
            "endFrame": int(e_f),
            "label": label,
            "note": note,
            "confidence": conf,
        })

    if (n_frames - 1 - active_end) >= max(4, min_seg // 2):
        raw_segments.append({
            "startFrame": active_end + 1,
            "endFrame": n_frames - 1,
            "label": "tail",
            "note": "尾段静止收尾",
            "confidence": 0.86,
        })

    if not raw_segments:
        raw_segments.append({"startFrame": 0, "endFrame": n_frames - 1, "label": "success", "note": "完整动作段", "confidence": 0.75})

    segments = []
    for idx, item in enumerate(raw_segments):
        segments.append({
            "id": f"AUTO-{idx + 1}",
            "startFrame": item["startFrame"],
            "endFrame": item["endFrame"],
            "label": item["label"],
            "note": item["note"],
            "confidence": item["confidence"],
            "source": "cpu-kinematic-v1",
        })

    return {
        "engine": "cpu-kinematic-auto-segment-v1",
        "frameCount": int(n_frames),
        "fps": round(safe_fps, 3),
        "gripperDims": grip_dims,
        "segments": segments,
    }


def run_manifest(manifest: dict[str, Any]) -> dict[str, Any]:
    min_seg = int(manifest.get("minSegmentFrames") or 8)
    idle_ratio = float(manifest.get("idleRatioThreshold") or 0.08)
    results = []
    errors = []
    for entry in manifest.get("episodes") or []:
        try:
            mat, fps, names = _load_trajectory(entry)
            res = propose_kinematic_segments(mat, fps=fps, feature_names=names, min_segment_frames=min_seg, idle_ratio_threshold=idle_ratio)
            results.append({"assetId": entry.get("assetId"), **res})
        except Exception as exc:
            errors.append({"assetId": entry.get("assetId"), "error": str(exc)})
    return {"ok": True, "engine": "cpu-kinematic-auto-segment-v1", "results": results, "errors": errors}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", default="")
    args = parser.parse_args()
    try:
        payload = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
        out = run_manifest(payload)
        if args.output:
            target = Path(args.output)
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_suffix(target.suffix + ".tmp")
            tmp.write_text(json.dumps(out, ensure_ascii=True, allow_nan=False), encoding="utf-8")
            os.replace(tmp, target)
            print(json.dumps({"ok": True, "output": str(target), "count": len(out["results"])}, ensure_ascii=True))
        else:
            print(json.dumps(out, ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=True))
        raise SystemExit(1)
