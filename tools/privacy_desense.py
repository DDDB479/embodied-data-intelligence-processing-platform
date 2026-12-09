"""CPU-friendly privacy detection and irreversible masking for embodied RGB streams.

Supports:
1. Built-in OpenCV Haar / optional YuNet ONNX face detection on CPU (offline, no GPU required).
2. Static camera ROI masking using pure Pillow + NumPy (zero OpenCV dependency fallback).
3. Optional external GPU desensing HTTP service hook via DESENSING_SERVICE_URL.
4. Reusable `apply_privacy_masks(array, boxes, style)` helper imported by LeRobot converters.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import urllib.request

import numpy as np
from PIL import Image, ImageFilter


SUPPORTED_MODES = ("detect-only", "auto-face-blur", "roi-mask", "auto-plus-roi")
SUPPORTED_STYLES = ("blur", "mosaic", "black")


def apply_privacy_masks(array: np.ndarray, boxes: list[dict], style: str = "blur") -> np.ndarray:
    """Apply irreversible privacy masking to an RGB uint8 HxWx3 numpy array."""
    if not boxes:
        return array
    height, width = int(array.shape[0]), int(array.shape[1])
    out = np.array(array, copy=True)
    style = style if style in SUPPORTED_STYLES else "blur"
    for box in boxes:
        x = int(round(float(box.get("x", 0))))
        y = int(round(float(box.get("y", 0))))
        w = int(round(float(box.get("w", 0))))
        h = int(round(float(box.get("h", 0))))
        if box.get("normalized"):
            x = int(round(float(box.get("x", 0)) * width))
            y = int(round(float(box.get("y", 0)) * height))
            w = int(round(float(box.get("w", 0)) * width))
            h = int(round(float(box.get("h", 0)) * height))
        x1 = max(0, min(width, x))
        y1 = max(0, min(height, y))
        x2 = max(x1, min(width, x + w))
        y2 = max(y1, min(height, y + h))
        if x2 - x1 < 2 or y2 - y1 < 2:
            continue
        region = out[y1:y2, x1:x2]
        if style == "black":
            out[y1:y2, x1:x2] = 0
        elif style == "mosaic":
            block = max(6, min(x2 - x1, y2 - y1) // 6)
            small_w = max(1, (x2 - x1) // block)
            small_h = max(1, (y2 - y1) // block)
            pil_region = Image.fromarray(region).resize((small_w, small_h), Image.Resampling.BILINEAR)
            pil_region = pil_region.resize((x2 - x1, y2 - y1), Image.Resampling.NEAREST)
            out[y1:y2, x1:x2] = np.asarray(pil_region, dtype=np.uint8)
        else:
            radius = max(4, min(25, max(x2 - x1, y2 - y1) // 6))
            pil_region = Image.fromarray(region).filter(ImageFilter.GaussianBlur(radius=radius))
            out[y1:y2, x1:x2] = np.asarray(pil_region, dtype=np.uint8)
    return out


def resolve_frame_boxes(masks_doc: dict | None, episode_index: int, camera_key: str, frame_index: int) -> tuple[list[dict], str]:
    """Resolve boxes and style for a specific (episode, camera, frame) from masks.json."""
    if not masks_doc or not masks_doc.get("applyMask"):
        return [], "blur"
    style = str(masks_doc.get("style") or "blur")
    boxes: list[dict] = []
    for roi in masks_doc.get("staticRois") or []:
        target_cam = str(roi.get("camera") or "all").strip()
        if target_cam in ("", "all", "*", camera_key) or camera_key.endswith(target_cam):
            boxes.append(roi)
    ep_map = (masks_doc.get("episodes") or {}).get(str(episode_index)) or {}
    cam_frames = ep_map.get(camera_key) or ep_map.get(camera_key.split(".")[-1]) or {}
    frame_boxes = cam_frames.get(str(frame_index)) or []
    if frame_boxes:
        boxes.extend(frame_boxes)
    return boxes, style


def load_masks(path: str | Path | None) -> dict | None:
    if not path:
        return None
    file_path = Path(path)
    if not file_path.is_file():
        return None
    return json.loads(file_path.read_text(encoding="utf-8"))


class CpuPrivacyDetector:
    def __init__(self):
        self.engine = "none"
        self.cv2 = None
        self.cascade = None
        self.yunet = None
        self.service_url = str(os.environ.get("DESENSING_SERVICE_URL") or "").strip()
        if self.service_url:
            self.engine = "external-http-service"
            return
        try:
            import cv2  # type: ignore
            self.cv2 = cv2
            yunet_path = str(os.environ.get("YUNET_MODEL_PATH") or "").strip()
            if yunet_path and Path(yunet_path).is_file() and hasattr(cv2, "FaceDetectorYN"):
                self.yunet = cv2.FaceDetectorYN.create(yunet_path, "", (320, 320), 0.75, 0.3, 5000)
                self.engine = "opencv-yunet-cpu"
                return
            haar_dir = getattr(getattr(cv2, "data", None), "haarcascades", "")
            haar_file = Path(haar_dir) / "haarcascade_frontalface_default.xml" if haar_dir else None
            if haar_file and haar_file.is_file():
                cascade = cv2.CascadeClassifier()
                # Load XML via memory FileStorage so non-ASCII Windows paths (e.g. Chinese workspace dirs) work reliably
                xml_text = haar_file.read_text(encoding="utf-8")
                storage = cv2.FileStorage(xml_text, cv2.FILE_STORAGE_READ | cv2.FILE_STORAGE_MEMORY)
                try:
                    loaded = cascade.read(storage.getFirstTopLevelNode())
                finally:
                    storage.release()
                if loaded and not cascade.empty():
                    self.cascade = cascade
                    self.engine = "opencv-haar-cpu"
        except Exception:
            self.engine = "none"

    @property
    def available(self) -> bool:
        return self.engine != "none"

    def detect_faces(self, rgb: np.ndarray, pad_ratio: float = 0.15) -> list[dict]:
        height, width = int(rgb.shape[0]), int(rgb.shape[1])
        if self.service_url:
            buf = io.BytesIO()
            Image.fromarray(rgb).save(buf, format="JPEG", quality=85)
            req = urllib.request.Request(
                self.service_url,
                data=buf.getvalue(),
                headers={"Content-Type": "image/jpeg"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            return list(payload.get("boxes") or [])
        if self.yunet is not None and self.cv2 is not None:
            bgr = self.cv2.cvtColor(rgb, self.cv2.COLOR_RGB2BGR)
            self.yunet.setInputSize((width, height))
            _, faces = self.yunet.detect(bgr)
            if faces is None:
                return []
            boxes = []
            for row in faces:
                x, y, w, h, score = float(row[0]), float(row[1]), float(row[2]), float(row[3]), float(row[14])
                boxes.append(self._pad_box(x, y, w, h, width, height, pad_ratio, score, "face"))
            return boxes
        if self.cascade is not None and self.cv2 is not None:
            gray = self.cv2.cvtColor(rgb, self.cv2.COLOR_RGB2GRAY)
            min_side = max(24, min(width, height) // 16)
            faces = self.cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(min_side, min_side))
            return [
                self._pad_box(float(x), float(y), float(w), float(h), width, height, pad_ratio, 0.85, "face")
                for (x, y, w, h) in faces
            ]
        return []

    @staticmethod
    def _pad_box(x: float, y: float, w: float, h: float, width: int, height: int, pad: float, score: float, label: str) -> dict:
        px = w * pad
        py = h * pad
        nx = max(0, int(round(x - px)))
        ny = max(0, int(round(y - py)))
        nw = min(width - nx, int(round(w + 2 * px)))
        nh = min(height - ny, int(round(h + 2 * py)))
        return {"x": nx, "y": ny, "w": nw, "h": nh, "score": round(score, 3), "label": label}


def decode_hdf5_rgb(raw) -> np.ndarray:
    image = Image.open(io.BytesIO(bytes(raw))).convert("RGB")
    return np.asarray(image, dtype=np.uint8)


def image_buffer(dataset):
    if dataset.ndim == 1 and dataset.dtype == np.uint8:
        return dataset[()]
    if dataset.ndim == 0:
        return dataset[()]
    return dataset[0]


def scan_bundle(manifest: dict, report_path: Path, masks_path: Path) -> dict:
    import av
    import h5py

    mode = str(manifest.get("mode") or "auto-face-blur")
    if mode not in SUPPORTED_MODES:
        raise ValueError(f"不支持的脱敏模式：{mode}")
    style = str(manifest.get("style") or "blur")
    if style not in SUPPORTED_STYLES:
        raise ValueError(f"不支持的遮罩样式：{style}")
    sample_stride = max(1, int(manifest.get("sampleStride") or 1))
    static_rois = list(manifest.get("staticRois") or [])
    episodes = list(manifest.get("episodes") or [])

    need_face_detect = mode in ("detect-only", "auto-face-blur", "auto-plus-roi")
    apply_mask = mode in ("auto-face-blur", "roi-mask", "auto-plus-roi")

    detector = CpuPrivacyDetector() if need_face_detect else None
    capability_blocked = bool(need_face_detect and not (detector and detector.available))
    engine_name = (
        detector.engine if detector and detector.available
        else ("static-roi-pillow" if mode == "roi-mask" else "detector-unavailable")
    )

    episode_masks: dict[str, dict[str, dict[str, list[dict]]]] = {}
    scanned_frames = 0
    detected_frames = 0
    total_boxes = 0
    episode_summaries = []

    total_items = max(1, len(episodes))
    for idx, episode in enumerate(episodes):
        ep_index = int(episode.get("episodeIndex", idx))
        ep_kind = str(episode.get("kind") or "hdf5-sequence")
        ep_scanned = 0
        ep_detected = 0
        ep_boxes = 0
        ep_cam_masks: dict[str, dict[str, list[dict]]] = {}

        if ep_kind == "hdf5-sequence":
            files = list(episode.get("files") or [])
            cameras = list(episode.get("cameras") or [f"camera_{i}" for i in range(4)])
            for frame_idx, file_item in enumerate(files):
                if frame_idx % sample_stride != 0 and frame_idx != len(files) - 1:
                    continue
                file_path = Path(file_item["path"])
                if not file_path.is_file():
                    continue
                with h5py.File(file_path, "r") as handle:
                    for cam in cameras:
                        ds_path = f"observations/rgb_images/{cam}"
                        if ds_path not in handle:
                            continue
                        rgb = decode_hdf5_rgb(image_buffer(handle[ds_path]))
                        ep_scanned += 1
                        scanned_frames += 1
                        boxes = detector.detect_faces(rgb) if (detector and detector.available) else []
                        if boxes:
                            ep_detected += 1
                            detected_frames += 1
                            ep_boxes += len(boxes)
                            total_boxes += len(boxes)
                            cam_key = f"observation.images.{cam}" if not cam.startswith("observation.") else cam
                            ep_cam_masks.setdefault(cam_key, {})[str(frame_idx)] = boxes
                            # Propagate sampled detections forward within stride window to prevent flicker
                            if sample_stride > 1:
                                for fill_idx in range(frame_idx + 1, min(len(files), frame_idx + sample_stride)):
                                    ep_cam_masks[cam_key].setdefault(str(fill_idx), boxes)
        elif ep_kind == "video":
            for video_item in list(episode.get("videos") or []):
                video_path = Path(video_item["path"])
                cam_key = str(video_item.get("camera") or "observation.images.rgb")
                if not video_path.is_file():
                    continue
                with av.open(str(video_path)) as container:
                    stream = container.streams.video[0]
                    for frame_idx, frame in enumerate(container.decode(stream)):
                        if frame_idx % sample_stride != 0:
                            continue
                        rgb = frame.to_ndarray(format="rgb24")
                        ep_scanned += 1
                        scanned_frames += 1
                        boxes = detector.detect_faces(rgb) if (detector and detector.available) else []
                        if boxes:
                            ep_detected += 1
                            detected_frames += 1
                            ep_boxes += len(boxes)
                            total_boxes += len(boxes)
                            ep_cam_masks.setdefault(cam_key, {})[str(frame_idx)] = boxes
                            if sample_stride > 1:
                                for fill_idx in range(frame_idx + 1, frame_idx + sample_stride):
                                    ep_cam_masks[cam_key].setdefault(str(fill_idx), boxes)

        if ep_cam_masks:
            episode_masks[str(ep_index)] = ep_cam_masks
        episode_summaries.append({
            "episodeIndex": ep_index,
            "assetId": episode.get("assetId"),
            "scannedFrames": ep_scanned,
            "detectedFrames": ep_detected,
            "detectedBoxes": ep_boxes,
        })
        print(
            "PROGRESS " + json.dumps({"completed": idx + 1, "total": total_items, "stage": "desensing"}),
            file=sys.stderr,
            flush=True,
        )

    masks_doc = {
        "schemaVersion": "1.0",
        "bundleId": manifest.get("bundleId"),
        "sourceFingerprint": manifest.get("sourceFingerprint"),
        "mode": mode,
        "style": style,
        "applyMask": apply_mask,
        "engine": engine_name,
        "staticRois": static_rois,
        "episodes": episode_masks,
    }
    masks_path.parent.mkdir(parents=True, exist_ok=True)
    masks_bytes = json.dumps(masks_doc, ensure_ascii=False, indent=2).encode("utf-8")
    masks_path.write_bytes(masks_bytes)
    mask_sha256 = hashlib.sha256(masks_bytes).hexdigest()

    if capability_blocked:
        status = "capability_blocked"
    elif detected_frames > 0 and not apply_mask:
        status = "review_required"
    elif (detected_frames > 0 or static_rois) and apply_mask:
        status = "masked"
    else:
        status = "clean"

    report = {
        "ok": not capability_blocked,
        "schemaVersion": "1.0",
        "bundleId": manifest.get("bundleId"),
        "sourceFingerprint": manifest.get("sourceFingerprint"),
        "mode": mode,
        "style": style,
        "engine": engine_name,
        "capabilityBlocked": capability_blocked,
        "status": status,
        "maskApplied": bool(apply_mask and (detected_frames > 0 or static_rois)),
        "scannedEpisodes": len(episodes),
        "scannedFrames": scanned_frames,
        "detectedFrames": detected_frames,
        "detectedBoxes": total_boxes,
        "staticRoiCount": len(static_rois),
        "sampleStride": sample_stride,
        "masksFile": str(masks_path),
        "maskSha256": mask_sha256,
        "episodes": episode_summaries,
        "message": (
            "当前 Python 运行时缺少人脸检测依赖（opencv-python-headless），无法执行自动检测；请安装依赖或改用固定 ROI 遮罩。"
            if capability_blocked
            else f"已扫描 {len(episodes)} 条 Episode（{scanned_frames} 帧），检出 {detected_frames} 帧疑似敏感画面，固定 ROI {len(static_rois)} 处，状态：{status}"
        ),
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def main():
    parser = argparse.ArgumentParser(description="Run privacy detection and generate irreversible mask metadata")
    parser.add_argument("--manifest", required=True, help="Input privacy scan manifest JSON")
    parser.add_argument("--report", required=True, help="Output privacy report JSON")
    parser.add_argument("--masks", required=True, help="Output privacy masks JSON")
    args = parser.parse_args()
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    report = scan_bundle(manifest, Path(args.report), Path(args.masks))
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
