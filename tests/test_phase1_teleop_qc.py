import hashlib
import sys
import tempfile
import unittest
from pathlib import Path

import av
import h5py
import numpy as np

TOOLS_DIR = Path(__file__).resolve().parents[1] / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import production_check as pc
import robot_profiles as rp


def _encoded_image(root: Path, name: str, width: int, height: int, codec: str, pix_fmt: str, fmt: str) -> bytes:
    target = root / name
    with av.open(str(target), mode="w") as container:
        stream = container.add_stream(codec, rate=1)
        stream.width = width
        stream.height = height
        stream.pix_fmt = pix_fmt
        arr = np.full((height, width, 3), 128, dtype=np.uint8) if fmt == "rgb24" else np.full((height, width), 120, dtype=np.uint8)
        if fmt == "rgb24":
            arr[::4, ::4, 0] = 210
            arr[1::4, 1::4, 2] = 40
        frame = av.VideoFrame.from_ndarray(arr, format=fmt)
        for packet in stream.encode(frame):
            container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
    return target.read_bytes()


def _write_frame(directory: Path, name: str, ts_ms: float, rgb_bytes: bytes, depth_bytes: bytes, dof: int = 16) -> Path:
    target = directory / name
    rgb_arr = np.frombuffer(rgb_bytes, dtype=np.uint8)
    depth_arr = np.frombuffer(depth_bytes, dtype=np.uint8)
    with h5py.File(str(target), "w") as hdf:
        hdf.create_dataset("timestamps", data=np.array([ts_ms], dtype=np.float64))
        vec = np.linspace(0.1, 0.9, dof, dtype=np.float32) + float(ts_ms) * 1e-4
        hdf.create_dataset("master/joint_position", data=vec + 0.005)
        hdf.create_dataset("puppet/joint_position", data=vec)
        hdf.create_dataset("master/eef", data=np.full((28,), 0.2, dtype=np.float32))
        hdf.create_dataset("puppet/eef", data=np.full((28,), 0.2, dtype=np.float32))
        hdf.create_dataset("puppet/joint_effort", data=np.full((dof,), 0.5, dtype=np.float32))
        hdf.create_dataset("puppet/6f", data=np.zeros((12,), dtype=np.float32))
        for cam in ("camera_0", "camera_1", "camera_2", "camera_3"):
            hdf.create_dataset(f"observations/rgb_images/{cam}", data=rgb_arr)
        for cam in ("camera_1", "camera_2"):
            hdf.create_dataset(f"observations/depth_images/{cam}", data=depth_arr)
    return target


class TestPhase1TeleopQc(unittest.TestCase):
    def test_robot_profiles_resolution_and_aliases(self):
        marvin = rp.resolve_robot_profile(None, joint_count=16)
        self.assertEqual(marvin["name"], "marvin")
        self.assertEqual(len(marvin["jointNames"]), 16)
        self.assertEqual(rp.resolve_robot_profile("R1-Pro")["name"], "r1pro")
        self.assertEqual(len(rp.resolve_robot_profile("telebot_w")["jointNames"]), 22)
        self.assertEqual(rp.camera_feature_key("camera_0", marvin), "observation.images.head")

    def test_graded_image_sampling_fast_sync_full_and_profile_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ep_dir = root / "ep_40"
            ep_dir.mkdir()
            rgb = _encoded_image(root, "rgb.jpg", 640, 480, "mjpeg", "yuvj420p", "rgb24")
            depth = _encoded_image(root, "dep.png", 640, 480, "png", "gray", "gray")
            members = []
            for i in range(40):
                p = _write_frame(ep_dir, f"{i}.hdf5", float(i * 50), rgb, depth, dof=16)
                members.append({"relativePath": p.name, "path": str(p), "sha256": hashlib.sha256(p.read_bytes()).hexdigest()})

            asset = {"id": "EP-40", "bundleId": "B1", "relativePath": "ep_40", "path": str(ep_dir), "role": "trajectory", "members": members}

            fast_res = pc.inspect({"assets": [asset], "settings": {"visualMode": "fast", "hdf5": {"minWidth": 640, "minHeight": 480}}}, jobs=1)
            fast_h5 = fast_res["files"][0]["hdf5"]
            self.assertEqual(fast_h5["status"], "verified")
            self.assertEqual(fast_h5["imageSampling"], {"mode": "fast", "selectedFiles": 20, "totalFiles": 40})
            self.assertEqual(fast_h5["metrics"]["sampleCount"], 40)
            self.assertEqual(fast_h5["metrics"]["rgbDecodedImages"], 20 * 4)
            self.assertEqual(fast_h5["metrics"]["rgbSkippedImages"], 20 * 4)
            self.assertEqual(fast_h5["robotProfileSummary"]["name"], "marvin")

            sync_res = pc.inspect({"assets": [asset], "settings": {"visualMode": "sync", "hdf5": {"minWidth": 640, "minHeight": 480}}}, jobs=1)
            sync_h5 = sync_res["files"][0]["hdf5"]
            self.assertEqual(sync_h5["imageSampling"], {"mode": "sync", "selectedFiles": 0, "totalFiles": 40})
            self.assertEqual(sync_h5["metrics"]["rgbDecodedImages"], 0)
            self.assertEqual(sync_h5["metrics"]["rgbSkippedImages"], 40 * 4)
            self.assertEqual(sync_h5["metrics"]["sampleCount"], 40)

            mismatch = pc.inspect({"assets": [asset], "settings": {"visualMode": "sync", "physics": {"robotProfile": "r1pro"}}}, jobs=1)
            mismatch_h5 = mismatch["files"][0]["hdf5"]
            self.assertEqual(mismatch_h5["status"], "invalid")
            self.assertTrue(any(item["code"] == "robot_profile_joint_mismatch" for item in mismatch_h5["issues"]))

    def test_cross_frame_camera_resolution_drift_detected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ep_dir = root / "ep_drift"
            ep_dir.mkdir()
            rgb_hi = _encoded_image(root, "rgb_hi.jpg", 640, 480, "mjpeg", "yuvj420p", "rgb24")
            rgb_lo = _encoded_image(root, "rgb_lo.jpg", 320, 240, "mjpeg", "yuvj420p", "rgb24")
            depth = _encoded_image(root, "dep.png", 640, 480, "png", "gray", "gray")
            p0 = _write_frame(ep_dir, "0.hdf5", 0.0, rgb_hi, depth)
            p1 = _write_frame(ep_dir, "1.hdf5", 50.0, rgb_lo, depth)
            members = [
                {"relativePath": p0.name, "path": str(p0), "sha256": hashlib.sha256(p0.read_bytes()).hexdigest()},
                {"relativePath": p1.name, "path": str(p1), "sha256": hashlib.sha256(p1.read_bytes()).hexdigest()},
            ]
            res = pc.inspect({"assets": [{"id": "EP-D", "bundleId": "B1", "relativePath": "ep_drift", "path": str(ep_dir), "role": "trajectory", "members": members}], "settings": {"hdf5": {"minWidth": 320, "minHeight": 240}}}, jobs=1)
            h5 = res["files"][0]["hdf5"]
            self.assertTrue(any(item["code"] == "camera_resolution_drift" for item in h5["issues"]))


if __name__ == "__main__":
    unittest.main()
