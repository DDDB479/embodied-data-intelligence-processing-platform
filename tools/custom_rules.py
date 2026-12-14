"""零代码声明式自定义厂规引擎（纯 JSON 配置，绝不执行任意外部脚本）。

支持四类团队验收约束：
  1. 轨迹时长上下限（`minDurationS` / `maxDurationS`，单位秒）
  2. 轨迹总帧数上下限（`minFrames` / `maxFrames`，整数帧）
  3. 必含相机列表（`requiredCameras`，支持完整键名或末尾短名，最多 16 路）
  4. 通道数值上下限（`channelBounds`，按通道名/子串/`#索引` 校验 `state`/`action`/`both`，最多 32 项）
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

MAX_REQUIRED_CAMERAS = 16
MAX_CHANNEL_BOUNDS = 32


def _finite_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _nonneg_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        iv = int(value)
    except (TypeError, ValueError):
        return None
    return iv if iv >= 0 else None


def normalize_custom_rules(raw: Any) -> dict[str, Any]:
    """校验并规范化声明式自定义厂规 JSON。"""
    if not isinstance(raw, dict):
        return {"enabled": False, "requiredCameras": [], "channelBounds": []}
    enabled = bool(raw.get("enabled", False))
    min_dur = _finite_float(raw.get("minDurationS"))
    max_dur = _finite_float(raw.get("maxDurationS"))
    if min_dur is not None and min_dur < 0:
        min_dur = 0.0
    if max_dur is not None and max_dur < 0:
        max_dur = None
    if min_dur is not None and max_dur is not None and min_dur > max_dur:
        min_dur, max_dur = max_dur, min_dur

    min_frames = _nonneg_int(raw.get("minFrames"))
    max_frames = _nonneg_int(raw.get("maxFrames"))
    if min_frames is not None and max_frames is not None and min_frames > max_frames:
        min_frames, max_frames = max_frames, min_frames

    req_cams = []
    if isinstance(raw.get("requiredCameras"), list):
        for item in raw["requiredCameras"]:
            text = str(item or "").strip()
            if text and text not in req_cams:
                req_cams.append(text)
            if len(req_cams) >= MAX_REQUIRED_CAMERAS:
                break

    bounds = []
    if isinstance(raw.get("channelBounds"), list):
        for entry in raw["channelBounds"]:
            if not isinstance(entry, dict):
                continue
            channel = str(entry.get("channel") or "").strip()
            if not channel:
                continue
            lo = _finite_float(entry.get("min"))
            hi = _finite_float(entry.get("max"))
            if lo is None and hi is None:
                continue
            if lo is not None and hi is not None and lo > hi:
                lo, hi = hi, lo
            target = str(entry.get("target") or "both").strip().lower()
            if target not in {"state", "action", "both"}:
                target = "both"
            bounds.append({"channel": channel, "min": lo, "max": hi, "target": target})
            if len(bounds) >= MAX_CHANNEL_BOUNDS:
                break

    return {
        "enabled": enabled,
        "minDurationS": min_dur,
        "maxDurationS": max_dur,
        "minFrames": min_frames,
        "maxFrames": max_frames,
        "requiredCameras": req_cams,
        "channelBounds": bounds,
    }


def _match_camera(required: str, available: list[str]) -> bool:
    req = required.lower()
    for cam in available:
        c = str(cam).lower()
        if c == req or c.endswith("." + req) or c.endswith("/" + req) or c.endswith("_" + req):
            return True
    return False


def _resolve_channel_dims(spec: str, n_dims: int, feature_names: list[str] | None) -> list[int]:
    if spec.startswith("#"):
        try:
            idx = int(spec[1:])
            return [idx] if 0 <= idx < n_dims else []
        except ValueError:
            return []
    names = [str(n) for n in (feature_names or [])][:n_dims]
    low = spec.lower()
    exact = [i for i, n in enumerate(names) if n.lower() == low]
    if exact:
        return exact
    return [i for i, n in enumerate(names) if low in n.lower()]


def evaluate_custom_rules(
    raw_rules: Any,
    *,
    frame_count: int = 0,
    fps: float | None = None,
    cameras: list[str] | None = None,
    state: np.ndarray | list | None = None,
    action: np.ndarray | list | None = None,
    feature_names: list[str] | None = None,
) -> dict[str, Any]:
    """执行零代码声明式自定义厂规检查，返回违规明细与标准 issue 列表。"""
    rules = normalize_custom_rules(raw_rules)
    if not rules["enabled"]:
        return {"enabled": False, "violationCount": 0, "reasons": [], "issues": []}

    reasons: list[dict[str, Any]] = []
    safe_fps = float(fps) if isinstance(fps, (int, float)) and math.isfinite(fps) and fps > 0 else None
    duration_s = (frame_count / safe_fps) if (safe_fps and frame_count > 0) else None

    if rules["minFrames"] is not None and frame_count < rules["minFrames"]:
        reasons.append({"kind": "minFrames", "message": f"总帧数 {frame_count} 低于厂规下限 {rules['minFrames']}", "actual": frame_count, "expected": rules["minFrames"]})
    if rules["maxFrames"] is not None and frame_count > rules["maxFrames"]:
        reasons.append({"kind": "maxFrames", "message": f"总帧数 {frame_count} 超过厂规上限 {rules['maxFrames']}", "actual": frame_count, "expected": rules["maxFrames"]})
    if duration_s is not None:
        if rules["minDurationS"] is not None and duration_s < rules["minDurationS"]:
            reasons.append({"kind": "minDurationS", "message": f"时长 {duration_s:.2f}s 低于厂规下限 {rules['minDurationS']}s", "actual": round(duration_s, 3), "expected": rules["minDurationS"]})
        if rules["maxDurationS"] is not None and duration_s > rules["maxDurationS"]:
            reasons.append({"kind": "maxDurationS", "message": f"时长 {duration_s:.2f}s 超过厂规上限 {rules['maxDurationS']}s", "actual": round(duration_s, 3), "expected": rules["maxDurationS"]})

    avail_cams = list(cameras or [])
    if rules["requiredCameras"] and cameras is not None:
        missing = [cam for cam in rules["requiredCameras"] if not _match_camera(cam, avail_cams)]
        if missing:
            reasons.append({"kind": "requiredCameras", "message": f"缺少厂规要求相机：{', '.join(missing)}", "actual": avail_cams, "expected": rules["requiredCameras"]})

    s_mat = np.asarray(state, dtype=np.float64) if state is not None else None
    a_mat = np.asarray(action, dtype=np.float64) if action is not None else None
    if s_mat is not None and s_mat.ndim == 1:
        s_mat = s_mat[:, None]
    if a_mat is not None and a_mat.ndim == 1:
        a_mat = a_mat[:, None]

    for bound in rules["channelBounds"]:
        targets = []
        if bound["target"] in {"state", "both"} and s_mat is not None and s_mat.ndim == 2 and s_mat.size:
            targets.append(("observation.state", s_mat))
        if bound["target"] in {"action", "both"} and a_mat is not None and a_mat.ndim == 2 and a_mat.size:
            targets.append(("action", a_mat))
        for col_name, mat in targets:
            dims = _resolve_channel_dims(bound["channel"], mat.shape[1], feature_names)
            for dim in dims:
                col = mat[:, dim]
                finite_mask = np.isfinite(col)
                if not bool(finite_mask.any()):
                    continue
                bad_mask = np.zeros(col.shape[0], dtype=bool)
                if bound["min"] is not None:
                    bad_mask |= finite_mask & (col < bound["min"])
                if bound["max"] is not None:
                    bad_mask |= finite_mask & (col > bound["max"])
                hits = np.flatnonzero(bad_mask)
                if hits.size > 0:
                    first = int(hits[0])
                    val = round(float(col[first]), 4)
                    reasons.append({
                        "kind": "channelBounds",
                        "column": col_name,
                        "channel": bound["channel"],
                        "dim": dim,
                        "row": first,
                        "actual": val,
                        "expected": [bound["min"], bound["max"]],
                        "message": f"{col_name}[{bound['channel']}] 第 {first} 帧数值 {val} 越出厂规区间 [{bound['min']}, {bound['max']}]",
                    })

    issues = []
    if reasons:
        summary = "；".join(item["message"] for item in reasons[:5])
        if len(reasons) > 5:
            summary += f" 等共 {len(reasons)} 项"
        issues.append({
            "code": "custom_team_rule",
            "severity": "中",
            "field": "custom_rules",
            "actual": len(reasons),
            "expected": 0,
            "row": reasons[0].get("row"),
            "message": f"不符合自定义厂规：{summary}",
            "reasons": reasons[:24],
        })

    return {
        "enabled": True,
        "violationCount": len(reasons),
        "reasons": reasons[:24],
        "issues": issues,
    }
