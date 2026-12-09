import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

from test_production_check import encoded_image, write_hdf5_episode

tools_dir = Path(__file__).parents[1] / "tools"
if str(tools_dir) not in sys.path:
    sys.path.insert(0, str(tools_dir))

import privacy_desense  # noqa: E402

try:
    import lerobot  # noqa: F401
    HAS_OFFICIAL_LEROBOT = True
except Exception:
    HAS_OFFICIAL_LEROBOT = False


class PrivacyDesenseTests(unittest.TestCase):
    def test_apply_privacy_masks_modifies_only_target_region(self):
        rng = np.random.default_rng(42)
        img = rng.integers(0, 255, size=(120, 160, 3), dtype=np.uint8)
        boxes = [{"x": 10, "y": 10, "w": 40, "h": 40}]
        for style in ("blur", "mosaic", "black"):
            masked = privacy_desense.apply_privacy_masks(img, boxes, style=style)
            self.assertEqual(masked.shape, img.shape)
            self.assertFalse(np.array_equal(masked[10:50, 10:50], img[10:50, 10:50]))
            self.assertTrue(np.array_equal(masked[60:, 60:], img[60:, 60:]))
            if style == "black":
                self.assertEqual(int(masked[10:50, 10:50].max()), 0)

    def test_scan_bundle_hdf5_sequence_generates_report_and_masks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            rgb = encoded_image(root, "frame.jpg", "mjpeg", "yuvj420p", "rgb24")
            depth = encoded_image(root, "depth.png", "png", "gray", "gray")
            session = root / "68"
            session.mkdir()
            files = [write_hdf5_episode(session, f"{idx}.hdf5", idx * 50, rgb, depth) for idx in range(3)]
            manifest = {
                "bundleId": "BND-TEST",
                "sourceFingerprint": "abc123",
                "mode": "auto-plus-roi",
                "style": "mosaic",
                "sampleStride": 1,
                "staticRois": [{"camera": "camera_0", "x": 0, "y": 0, "w": 32, "h": 32}],
                "episodes": [{
                    "assetId": "AST-1",
                    "episodeIndex": 0,
                    "kind": "hdf5-sequence",
                    "cameras": ["camera_0", "camera_1"],
                    "files": [{"path": str(f), "relativePath": f.name} for f in files],
                }],
            }
            report_path = root / "report.json"
            masks_path = root / "masks.json"
            report = privacy_desense.scan_bundle(manifest, report_path, masks_path)
            self.assertTrue(report["ok"])
            self.assertEqual(report["status"], "masked")
            self.assertEqual(report["scannedFrames"], 6)
            self.assertTrue(report["maskApplied"])
            self.assertTrue(masks_path.is_file())
            masks_doc = json.loads(masks_path.read_text(encoding="utf-8"))
            boxes, style = privacy_desense.resolve_frame_boxes(masks_doc, 0, "observation.images.camera_0", 0)
            self.assertEqual(len(boxes), 1)
            self.assertEqual(style, "mosaic")

    @unittest.skipUnless(HAS_OFFICIAL_LEROBOT, "official LeRobot runtime is not installed in this Python environment")
    def test_hdf5_converter_applies_privacy_masks_and_passes_official_v3(self):
        spec = importlib.util.spec_from_file_location("hdf5_sequence_convert", tools_dir / "hdf5_sequence_convert.py")
        converter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(converter)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            rgb = encoded_image(root, "frame.jpg", "mjpeg", "yuvj420p", "rgb24")
            depth = encoded_image(root, "depth.png", "png", "gray", "gray")
            session = root / "68"
            session.mkdir()
            files = [write_hdf5_episode(session, f"{idx}.hdf5", idx * 50, rgb, depth) for idx in range(3)]
            manifest = root / "manifest.json"
            frame_files = [{"path": str(p), "relativePath": p.name, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()} for p in files]
            manifest.write_text(json.dumps({"repoId": "local/test-masked", "episodes": [{"episodeIndex": 0, "relativePath": "68", "instruction": "grasp cable safely", "files": frame_files}]}), encoding="utf-8")
            masks_path = root / "masks.json"
            masks_path.write_text(json.dumps({"applyMask": True, "mode": "roi-mask", "style": "black", "staticRois": [{"camera": "camera_0", "x": 0, "y": 0, "w": 20, "h": 20}], "episodes": {}}), encoding="utf-8")
            report = converter.convert(manifest, root / "dataset", root / "dataset.zip", root / "report.json", None, masks_path)
            self.assertTrue(report["ok"])
            self.assertTrue(report["privacyDesensing"]["applied"])
            self.assertEqual(report["privacyDesensing"]["maskedFrameViews"], 3)
            self.assertEqual(report["officialVerification"]["status"], "passed")


if __name__ == "__main__":
    unittest.main()
