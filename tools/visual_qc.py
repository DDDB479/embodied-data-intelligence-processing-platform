"""纯 NumPy 视觉可用性质检引擎（零 OpenCV / 零 Pillow 依赖）。

覆盖 3 项视觉可用性检查（与现有黑屏/冻帧互补）：
  1. `visual_blur`：离散拉普拉斯方差检测运动模糊/失焦（自动排除纯色/无纹理帧）
  2. `visual_exposure`：高光过曝（>=248）与暗部欠曝（<=10）占比检测
  3. `visual_occlusion_or_flash`：相邻采样帧亮度骤变或锐度/方差同步骤降（腕部遮挡/频闪）
"""
from __future__ import annotations

from typing import Any

import numpy as np

_VISUAL_WIDTH = 320
_VISUAL_HEIGHT = 180


def downsample_gray(gray: np.ndarray, width: int = _VISUAL_WIDTH, height: int = _VISUAL_HEIGHT) -> np.ndarray:
    """将二维灰度图按均匀步长下采样到固定尺度，保证不同分辨率下锐度阈值可比。"""
    arr = np.asarray(gray, dtype=np.float32)
    if arr.ndim != 2:
        raise ValueError("gray 必须是二维灰度矩阵")
    h, w = arr.shape
    if h <= height and w <= width:
        return arr
    y_idx = np.linspace(0, h - 1, min(height, h)).astype(int)
    x_idx = np.linspace(0, w - 1, min(width, w)).astype(int)
    return arr[np.ix_(y_idx, x_idx)]


def compute_frame_visual_metrics(gray: np.ndarray) -> dict[str, float | bool]:
    """计算单帧灰度图的亮度均值/标准差、拉普拉斯方差锐度及过曝/欠曝占比。"""
    arr = downsample_gray(gray)
    mean_luma = float(np.mean(arr))
    std_luma = float(np.std(arr))
    is_blackout = mean_luma < 6.0 and std_luma < 3.0
    over_ratio = float(np.mean(arr >= 248.0))
    under_ratio = float(np.mean(arr <= 10.0))

    if arr.shape[0] >= 3 and arr.shape[1] >= 3:
        lap = (
            -4.0 * arr[1:-1, 1:-1]
            + arr[:-2, 1:-1]
            + arr[2:, 1:-1]
            + arr[1:-1, :-2]
            + arr[1:-1, 2:]
        )
        sharpness = float(np.var(lap))
    else:
        sharpness = 0.0

    return {
        "meanLuma": round(mean_luma, 2),
        "stdLuma": round(std_luma, 2),
        "sharpness": round(sharpness, 2),
        "overRatio": round(over_ratio, 4),
        "underRatio": round(under_ratio, 4),
        "isBlackout": is_blackout,
    }


def _profile_thresholds(profile: str) -> dict[str, float]:
    prof = str(profile or "balanced").strip().lower()
    if prof == "strict":
        return {"absBlur": 22.0, "relBlur": 0.28, "over": 0.32, "under": 0.55, "lumaJump": 45.0}
    if prof == "relaxed":
        return {"absBlur": 8.0, "relBlur": 0.16, "over": 0.52, "under": 0.75, "lumaJump": 68.0}
    return {"absBlur": 14.0, "relBlur": 0.22, "over": 0.42, "under": 0.65, "lumaJump": 55.0}


def evaluate_visual_sequence(
    sampled: list[tuple[int, np.ndarray | dict[str, Any]]],
    *,
    camera_name: str = "camera",
    fps: float = 30.0,
    profile: str = "balanced",
) -> dict[str, Any]:
    """对采样帧序列执行模糊、曝光、遮挡/光照骤变检测。

    `sampled` 每项为 `(frame_index, gray_ndarray_or_metrics_dict)`，
    支持视频流采样和 HDF5 逐帧聚合两种场景复用。
    """
    empty = {
        "status": "verified",
        "sampledFrames": 0,
        "sharpnessMedian": None,
        "blurFrames": [],
        "exposureFrames": [],
        "occlusionFrames": [],
        "findings": [],
        "issues": [],
    }
    if not sampled:
        return empty

    th = _profile_thresholds(profile)
    safe_fps = max(1.0, float(fps or 30.0))
    timeline: list[dict[str, Any]] = []
    for frame_idx, item in sampled:
        metrics = item if isinstance(item, dict) else compute_frame_visual_metrics(item)
        timeline.append({
            "frameIndex": int(frame_idx),
            "timestamp": round(float(frame_idx / safe_fps), 3),
            **metrics,
        })

    non_black = [row for row in timeline if not row.get("isBlackout")]
    if not non_black:
        return {**empty, "sampledFrames": len(timeline)}

    sharp_vals = np.asarray([float(row["sharpness"]) for row in non_black], dtype=np.float64)
    std_vals = np.asarray([float(row["stdLuma"]) for row in non_black], dtype=np.float64)
    med_sharp = float(np.median(sharp_vals))
    p75_sharp = float(np.percentile(sharp_vals, 75))
    med_std = float(np.median(std_vals))

    blur_frames: list[int] = []
    sudden_blur_frames: list[int] = []
    exposure_frames: list[int] = []
    occlusion_frames: list[int] = []

    for index, row in enumerate(non_black):
        frame_idx = int(row["frameIndex"])
        sh = float(row["sharpness"])
        ov = float(row["overRatio"])
        un = float(row["underRatio"])
        luma = float(row["meanLuma"])
        std_l = float(row["stdLuma"])

        if std_l >= 8.0 and sh < th["absBlur"]:
            blur_frames.append(frame_idx)
        elif p75_sharp >= 35.0 and sh < p75_sharp * th["relBlur"]:
            sudden_blur_frames.append(frame_idx)

        if ov >= th["over"] or (un >= th["under"] and luma < 32.0):
            exposure_frames.append(frame_idx)

        if index > 0:
            prev = non_black[index - 1]
            luma_delta = abs(luma - float(prev["meanLuma"]))
            sharp_collapsed = med_sharp >= 40.0 and sh < med_sharp * 0.25 and std_l < med_std * 0.45
            if luma_delta >= th["lumaJump"] or (sharp_collapsed and luma_delta >= 20.0):
                occlusion_frames.append(frame_idx)

    findings: list[dict[str, Any]] = []
    min_persist = max(2, int(len(non_black) * 0.35))
    all_blur = sorted(set(blur_frames + sudden_blur_frames))
    if len(blur_frames) >= min_persist or len(sudden_blur_frames) >= 2:
        findings.append({
            "code": "visual_blur",
            "severity": "中",
            "field": camera_name,
            "row": all_blur[0],
            "actual": round(med_sharp, 2),
            "expected": f">= {th['absBlur']}",
            "message": f"相机 {camera_name} 检测到画面模糊或失焦（命中 {len(all_blur)}/{len(non_black)} 帧，中位锐度 {med_sharp:.1f}）",
        })
    else:
        all_blur = []

    if len(exposure_frames) >= min_persist:
        findings.append({
            "code": "visual_exposure",
            "severity": "中",
            "field": camera_name,
            "row": exposure_frames[0],
            "actual": len(exposure_frames),
            "expected": f"< {min_persist}",
            "message": f"相机 {camera_name} 存在严重过曝或欠曝（命中 {len(exposure_frames)}/{len(non_black)} 帧，首帧 #{exposure_frames[0]}）",
        })
    else:
        exposure_frames = []

    if occlusion_frames:
        findings.append({
            "code": "visual_occlusion_or_flash",
            "severity": "中",
            "field": camera_name,
            "row": occlusion_frames[0],
            "actual": len(occlusion_frames),
            "expected": 0,
            "message": f"相机 {camera_name} 疑似瞬间镜头遮挡或光照骤变（命中 {len(occlusion_frames)} 处，首帧 #{occlusion_frames[0]}）",
        })

    return {
        "status": "warning" if findings else "verified",
        "sampledFrames": len(timeline),
        "sharpnessMedian": round(med_sharp, 2),
        "blurFrames": all_blur[:32],
        "exposureFrames": exposure_frames[:32],
        "occlusionFrames": occlusion_frames[:32],
        "findings": findings,
        "issues": [item["message"] for item in findings],
    }
