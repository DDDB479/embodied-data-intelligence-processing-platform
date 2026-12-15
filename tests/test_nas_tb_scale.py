import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import av
import h5py
import numpy as np

TOOLS_DIR = Path(__file__).resolve().parents[1] / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import dataset_diagnostics as dd
import production_check as pc


def _make_encoded_image(root: Path, name: str, codec: str, pix_fmt: str, fmt: str) -> bytes:
    target = root / name
    with av.open(str(target), mode="w") as container:
        stream = container.add_stream(codec, rate=1)
        stream.width = 640
        stream.height = 480
        stream.pix_fmt = pix_fmt
        arr = np.full((480, 640, 3), 120, dtype=np.uint8) if fmt == "rgb24" else np.full((480, 640), 120, dtype=np.uint8)
        if fmt == "rgb24":
            arr[::4, ::4, 0] = 210
            arr[1::4, 1::4, 2] = 40
        frame = av.VideoFrame.from_ndarray(arr, format=fmt)
        for packet in stream.encode(frame):
            container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
    return target.read_bytes()


def _write_frame_hdf5(directory: Path, name: str, timestamp_ms: float, rgb_bytes: bytes, depth_bytes: bytes, joint_val: float = 0.25) -> Path:
    target = directory / name
    rgb_arr = np.frombuffer(rgb_bytes, dtype=np.uint8)
    depth_arr = np.frombuffer(depth_bytes, dtype=np.uint8)
    with h5py.File(str(target), "w") as hdf:
        hdf.create_dataset("timestamps", data=np.array([timestamp_ms], dtype=np.float64))
        for field, width in (
            ("master/joint_position", 16),
            ("puppet/joint_position", 16),
            ("master/eef", 28),
            ("puppet/eef", 28),
            ("puppet/joint_effort", 16),
        ):
            hdf.create_dataset(field, data=np.full((width,), joint_val, dtype=np.float32))
        hdf.create_dataset("puppet/6f", data=np.zeros((12,), dtype=np.float32))
        for cam in ("camera_0", "camera_1", "camera_2", "camera_3"):
            hdf.create_dataset(f"observations/rgb_images/{cam}", data=rgb_arr)
        for cam in ("camera_1", "camera_2"):
            hdf.create_dataset(f"observations/depth_images/{cam}", data=depth_arr)
    return target


class TestNasTbScalePython(unittest.TestCase):
    def test_in_memory_hdf5_matches_disk_and_fast_cache_skips_file_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache_dir = root / "cache"
            rgb = _make_encoded_image(root, "rgb.jpg", "mjpeg", "yuvj420p", "rgb24")
            depth = _make_encoded_image(root, "depth.png", "png", "gray", "gray")
            frame = _write_frame_hdf5(root, "0.hdf5", 100.0, rgb, depth)
            raw = frame.read_bytes()
            sha = hashlib.sha256(raw).hexdigest()

            disk_rep = pc.check_hdf5(frame, {"minWidth": 640, "minHeight": 480}, expected_sha256=sha, actual_sha256=sha)
            mem_rep = pc.check_hdf5(frame, {"minWidth": 640, "minHeight": 480}, expected_sha256=sha, actual_sha256=sha, raw_bytes=raw)
            self.assertEqual(json.dumps(disk_rep, sort_keys=True), json.dumps(mem_rep, sort_keys=True))

            manifest = {
                "assets": [{"id": "EP-1", "bundleId": "B1", "relativePath": "0.hdf5", "path": str(frame), "role": "trajectory", "sha256": None}],
                "settings": {"hdf5": {"minWidth": 640, "minHeight": 480}, "nas": {"fastCache": True}},
            }
            first = pc.inspect(manifest, jobs=1, cache_dir=str(cache_dir))
            self.assertEqual(first["files"][0]["hdf5"]["status"], "verified")

            # Warm run with nas.fastCache=True must NOT read file bytes over NAS again
            with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("Should not read bytes on warm fastCache hit")), \
                 mock.patch.object(pc, "stream_sha256", side_effect=AssertionError("Should not stream_sha256 on warm fastCache hit")):
                second = pc.inspect(manifest, jobs=1, cache_dir=str(cache_dir))
            self.assertEqual(json.dumps(first, sort_keys=True), json.dumps(second, sort_keys=True))

            # Modifying the file invalidates fastCache cleanly
            _write_frame_hdf5(root, "0.hdf5", 250.0, rgb, depth, joint_val=0.8)
            st = frame.stat()
            os.utime(frame, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
            third = pc.inspect(manifest, jobs=1, cache_dir=str(cache_dir))
            self.assertEqual(third["files"][0]["hdf5"]["timestamps"], [250.0])

    def test_aggregate_compacts_large_timestamps_and_cli_output_file(self):
        members = [{"relativePath": f"{i}.hdf5"} for i in range(300)]
        reports = [
            {
                "status": "verified",
                "timestamps": [float(i * 50)],
                "metrics": {"sampleCount": 1, "nonFiniteValues": 0, "constantDatasets": [], "optionalConstantDatasets": [], "rgbDecodedImages": 4, "rgbDecodeFailures": 0, "depthDecodedImages": 2, "depthDecodeFailures": 0},
                "datasets": {"timestamps": {"shape": [1], "dtype": "float64"}},
                "issues": [],
                "limitations": [],
                "_frameVectors": {"state": [float(i) * 0.01] * 6, "action": [float(i) * 0.01] * 6},
            }
            for i in range(300)
        ]
        agg = pc.aggregate_hdf5_members(members, reports, {"gapAbsoluteMs": 100, "gapFactor": 2.5, "cadenceToleranceMs": 10})
        self.assertTrue(agg.get("timestampsCompacted"))
        self.assertEqual(agg.get("timestampsCount"), 300)
        self.assertEqual(len(agg["timestamps"]), 32)
        self.assertEqual(agg["sequence"]["fileCount"], 300)
        self.assertAlmostEqual(agg["sequence"]["observedFps"], 20.0, places=2)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rgb = _make_encoded_image(root, "rgb.jpg", "mjpeg", "yuvj420p", "rgb24")
            depth = _make_encoded_image(root, "depth.png", "png", "gray", "gray")
            frame = _write_frame_hdf5(root, "0.hdf5", 100.0, rgb, depth)
            manifest_path = root / "manifest.json"
            out_path = root / "report.json"
            manifest_path.write_text(json.dumps({
                "assets": [{"id": "A1", "bundleId": "B1", "relativePath": "0.hdf5", "path": str(frame), "role": "trajectory"}],
                "settings": {"hdf5": {"minWidth": 640, "minHeight": 480}},
            }), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(TOOLS_DIR / "production_check.py"), "--manifest", str(manifest_path), "--output", str(out_path)],
                capture_output=True, text=True, check=True,
            )
            stdout_obj = json.loads(proc.stdout)
            self.assertTrue(stdout_obj["ok"])
            self.assertEqual(stdout_obj["fileCount"], 1)
            report_obj = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertTrue(report_obj["ok"])
            self.assertEqual(report_obj["files"][0]["hdf5"]["status"], "verified")

    def test_diagnostics_sparse_striding_and_output_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ep_dir = root / "ep_0"
            ep_dir.mkdir()
            members = []
            for i in range(120):
                p = ep_dir / f"{i}.hdf5"
                with h5py.File(str(p), "w") as hdf:
                    hdf.create_dataset("timestamps", data=np.array([float(i * 50)], dtype=np.float64))
                    val = np.linspace(0.0, 1.0, 6, dtype=np.float64) + i * 0.005
                    hdf.create_dataset("puppet/joint_position", data=val)
                    hdf.create_dataset("master/joint_position", data=val + 0.002)
                members.append({"path": str(p), "relativePath": p.name})

            open_count = 0
            real_h5 = h5py.File

            def counting_open(*args, **kwargs):
                nonlocal open_count
                open_count += 1
                return real_h5(*args, **kwargs)

            with mock.patch("h5py.File", side_effect=counting_open):
                ep = dd._load_hdf5_sequence_episode({"assetId": "EP-0", "members": members}, max_frames_per_episode=40)

            self.assertLessEqual(open_count, 40)
            self.assertTrue(ep["strided"])
            self.assertEqual(ep["frameCount"], 120)
            self.assertAlmostEqual(ep["fps"], 20.0, places=2)
            self.assertEqual(ep["state"].shape[0], open_count)
            self.assertLessEqual(len(dd._select_strided_indices(120, 10)), 10)

            # Verify CLI --output works end-to-end
            manifest_path = root / "diag-manifest.json"
            out_path = root / "diag-out.json"
            manifest_path.write_text(json.dumps({
                "bundleId": "B1",
                "hasCameras": True,
                "maxFramesPerEpisode": 40,
                "episodes": [{"assetId": "EP-0", "episodeIndex": 0, "kind": "hdf5_sequence", "members": members}],
            }), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(TOOLS_DIR / "dataset_diagnostics.py"), "--manifest", str(manifest_path), "--output", str(out_path)],
                capture_output=True, text=True, check=True,
            )
            self.assertTrue(json.loads(proc.stdout)["ok"])
            diag = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertTrue(diag["ok"])
            self.assertEqual(diag["episodeCount"], 1)
            self.assertEqual(diag["stridedEpisodeCount"], 1)


if __name__ == "__main__":
    unittest.main()
