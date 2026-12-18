import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import h5py
import numpy as np

TOOLS_DIR = Path(__file__).resolve().parents[1] / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import auto_segment as aseg


class TestAutoSegment(unittest.TestCase):
    def test_propose_kinematic_segments_splits_idle_active_pause_tail(self):
        # 120 frames @ 20 FPS:
        # [0..19] leading standstill -> discard
        # [20..49] active arm motion #1 -> success
        # [50..69] sustained pause valley -> splits active #1 and #2
        # [70..99] active arm motion #2 + gripper close -> success
        # [100..119] trailing standstill -> tail
        n = 120
        state = np.zeros((n, 6), dtype=np.float64)
        for i in range(20, 50):
            state[i, 0] = (i - 20) * 0.05
            state[i, 1] = np.sin((i - 20) * 0.15) * 0.4
        state[50:70] = state[49]
        for i in range(70, 100):
            state[i] = state[69]
            state[i, 0] += (i - 70) * 0.06
            state[i, 5] = 0.0 if i < 82 else 1.0  # gripper closes cleanly
        state[100:] = state[99]

        res = aseg.propose_kinematic_segments(
            state,
            fps=20.0,
            feature_names=["j0", "j1", "j2", "j3", "j4", "gripper"],
            min_segment_frames=8,
        )
        segs = res["segments"]
        self.assertEqual(res["frameCount"], 120)
        self.assertGreaterEqual(len(segs), 3)
        self.assertEqual(segs[0]["label"], "discard")
        self.assertEqual(segs[-1]["label"], "tail")
        self.assertGreaterEqual(sum(1 for s in segs if s["label"] == "success"), 2)

    def test_all_static_episode_produces_single_discard(self):
        static = np.ones((40, 6), dtype=np.float64) * 0.5
        res = aseg.propose_kinematic_segments(static, fps=20.0)
        self.assertEqual(len(res["segments"]), 1)
        self.assertEqual(res["segments"][0]["label"], "discard")

    def test_hdf5_sequence_cli_output_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ep_dir = root / "ep_0"
            ep_dir.mkdir()
            members = []
            for i in range(50):
                p = ep_dir / f"{i}.hdf5"
                with h5py.File(str(p), "w") as h:
                    h.create_dataset("timestamps", data=np.array([float(i * 50)], dtype=np.float64))
                    val = np.zeros((16,), dtype=np.float64)
                    if 12 <= i <= 36:
                        val[0] = (i - 12) * 0.08
                    elif i > 36:
                        val[0] = 24 * 0.08
                    h.create_dataset("puppet/joint_position", data=val)
                members.append({"path": str(p), "relativePath": p.name})

            manifest = root / "manifest.json"
            out = root / "out.json"
            manifest.write_text(json.dumps({"episodes": [{"assetId": "AST-1", "kind": "hdf5_sequence", "members": members}]}), encoding="utf-8")
            proc = subprocess.run([sys.executable, str(TOOLS_DIR / "auto_segment.py"), "--manifest", str(manifest), "--output", str(out)], capture_output=True, text=True, check=True)
            self.assertTrue(json.loads(proc.stdout)["ok"])
            data = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(len(data["results"]), 1)
            labels = [s["label"] for s in data["results"][0]["segments"]]
            self.assertIn("success", labels)
            self.assertIn("discard", labels)
            self.assertIn("tail", labels)


if __name__ == "__main__":
    unittest.main()
