"""Phase 3 可逆非破坏修片 Recipe、几何保真平滑与声明式自定义厂规回归测试。"""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).parents[1] / "tools"))
from custom_rules import evaluate_custom_rules, normalize_custom_rules
from delivery_convert import convert as convert_delivery
from production_check import inspect
from signal_remedies import (
    apply_episode_remedies,
    apply_geometry_safe_smooth,
    normalize_recipe,
    preview_remedy_impact,
    recipe_sha256,
)
from test_delivery_convert import fixture
from verify_delivery import verify as verify_delivery


def _smooth_traj(n: int = 120, dims: int = 6, fps: float = 30.0) -> np.ndarray:
    t = np.linspace(0.0, n / fps, n)
    return np.column_stack([np.sin(2.0 * np.pi * (0.35 + 0.07 * d) * t + 0.4 * d) * 1.4 for d in range(dims)])


class SignalRemediesAndCustomRulesTests(unittest.TestCase):
    def test_topology_aware_spike_repair_and_geometry_safe_smooth(self):
        n = 90
        t = np.linspace(0.0, 3.0, n)
        # 四元数（含半球翻转）+ 跨 ±π 欧拉角 + 二值夹爪 + 连续关节
        qz = np.sin(0.5 * t)
        qw = np.cos(0.5 * t)
        qx = np.zeros(n)
        qy = np.zeros(n)
        qz[45:] = -qz[45:]
        qw[45:] = -qw[45:]
        yaw = ((np.linspace(2.7, 3.6, n) + np.pi) % (2.0 * np.pi)) - np.pi
        gripper = np.where(t >= 1.5, 1.0, 0.0)
        joint0 = np.sin(2.0 * np.pi * 0.4 * t) + 0.25 * np.sin(2.0 * np.pi * 5.5 * t)
        mat = np.column_stack([qx, qy, qz, qw, yaw, gripper, joint0])
        names = ["qx", "qy", "qz", "qw", "eef_yaw", "gripper", "joint_0"]

        # 注入单帧毛刺：四元数第 20 帧、欧拉角第 50 帧、连续关节第 30 帧、二值夹爪第 10 帧孤立错包
        spiked = mat.copy()
        spiked[20, :4] = [0.5, 0.5, 0.5, 0.5]
        spiked[30, 6] += 8.5
        spiked[10, 5] = 1.0  # 邻帧 9 和 11 均为 0.0 -> 应还原为 0.0

        repairs = [
            {"column": "observation.state", "frame": 20, "dims": [0, 1, 2, 3]},
            {"column": "observation.state", "frame": 30, "dims": [6]},
            {"column": "observation.state", "frame": 10, "dims": [5]},
            # 试图在夹爪正常阶跃边界（45 帧，邻帧 0 与 1）做修复 -> 绝不能造出 0.5
            {"column": "observation.state", "frame": 45, "dims": [5]},
        ]
        repaired, _, summary = apply_episode_remedies(
            spiked, None,
            {"spikeRepairs": repairs, "smooth": {"window": 7, "polyorder": 2, "columns": ["observation.state"]}},
            feature_names=names,
        )
        self.assertGreaterEqual(summary["repairedSpikes"], 3)
        # 四元数严格保持单位模长
        q_norms = np.linalg.norm(repaired[:, :4], axis=1)
        self.assertTrue(np.all(np.abs(q_norms - 1.0) < 1e-4), f"四元数模长偏离单位圆：{q_norms.min()}..{q_norms.max()}")
        # 离散夹爪孤立错包已修复为 0.0，且全程只含 {0.0, 1.0}，绝无 0.5 半开合态
        self.assertEqual(float(repaired[10, 5]), 0.0)
        self.assertTrue(set(np.unique(repaired[:, 5]).tolist()).issubset({0.0, 1.0}))
        # 连续关节毛刺已消除
        self.assertLess(abs(float(repaired[30, 6]) - float(mat[30, 6])), 0.6)

    def test_lag_alignment_auto_spike_and_trim_preview_impact(self):
        action = _smooth_traj(120, 6, fps=30.0)
        # 4 帧滞后 + 第 50 帧毛刺 + 头部 30 帧静止
        head_a = np.repeat(action[:1], 30, axis=0)
        full_a = np.vstack([head_a, action])
        full_s = np.vstack([np.repeat(full_a[:1], 4, axis=0), full_a[:-4]])
        full_s[70, 2] += 9.5

        preview = preview_remedy_impact(
            full_s, full_a, 30.0,
            {"autoRepairSpikes": True, "lagShift": 4, "smooth": {"window": 5, "polyorder": 2, "columns": ["action"]}, "trim": [26, 149]},
        )
        self.assertTrue(preview["ok"])
        self.assertEqual(preview["before"]["spikeCount"], 1)
        self.assertEqual(preview["after"]["spikeCount"], 0)
        self.assertEqual(preview["before"]["lagFrames"], 4)
        self.assertEqual(preview["after"]["lagFrames"], 0)
        self.assertEqual(preview["summary"]["trimmedFrames"], 26)
        self.assertGreater(len(preview["overlay"]), 0)

    def test_declarative_custom_team_rules(self):
        rules = normalize_custom_rules({
            "enabled": True,
            "minDurationS": 2.0,
            "maxDurationS": 30.0,
            "minFrames": 60,
            "requiredCameras": ["up", "wrist"],
            "channelBounds": [
                {"channel": "shoulder_lift", "min": -90.0, "max": 90.0, "target": "both"},
                {"channel": "#1", "min": -10.0, "max": 10.0, "target": "state"},
            ],
        })
        state = np.zeros((40, 2), dtype=np.float64)
        state[10, 0] = 105.0
        state[12, 1] = -25.0
        res = evaluate_custom_rules(
            rules,
            frame_count=40,
            fps=30.0,
            cameras=["observation.images.up"],
            state=state,
            action=np.zeros((40, 2)),
            feature_names=["shoulder_lift", "elbow"],
        )
        self.assertEqual(res["violationCount"], 5)  # minFrames, minDurationS, missing wrist, shoulder_lift bound, #1 bound
        self.assertEqual(res["issues"][0]["code"], "custom_team_rule")

        # 满足全部厂规时 0 违规
        ok_res = evaluate_custom_rules(
            rules,
            frame_count=90,
            fps=30.0,
            cameras=["observation.images.up", "observation.images.wrist"],
            state=np.zeros((90, 2)),
            action=np.zeros((90, 2)),
            feature_names=["shoulder_lift", "elbow"],
        )
        self.assertEqual(ok_res["violationCount"], 0)
        self.assertEqual(ok_res["issues"], [])

    def test_delivery_convert_with_reversible_recipe_keeps_source_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, annotations = fixture(root)
            pq_path = source / "data" / "chunk-000" / "episode_000000.parquet"
            # fixture 视频为 3 帧，保持 3 行对齐并在第 1 帧注入毛刺验证可逆修复与原盘零改动
            table = pq.read_table(pq_path)
            s_arr = np.asarray(table["observation.state"].to_pylist(), dtype=np.float64)
            s_arr[1, 0] += 8.0
            table = table.set_column(table.column_names.index("observation.state"), "observation.state", pa.array(s_arr.tolist(), type=table["observation.state"].type))
            pq.write_table(table, pq_path)
            src_hash_before = hashlib.sha256(pq_path.read_bytes()).hexdigest()

            recipe_path = root / "recipe.json"
            recipe_obj = {"version": "refinery-recipe-v1", "episodes": {"0": {"spikeRepairs": [{"column": "observation.state", "frame": 1, "dims": [0]}]}}}
            recipe_path.write_text(json.dumps(recipe_obj), encoding="utf-8")

            report = convert_delivery(source, root / "mcap_out", "mcap", annotations, recipe=recipe_path)
            self.assertTrue(report["ok"])
            self.assertEqual(report["refinery"]["episodesModified"], 1)
            self.assertEqual(report["refinery"]["repairedSpikes"], 1)
            self.assertEqual(report["refinery"]["recipeSha256"], recipe_sha256(recipe_obj))
            # 源 Parquet 必须逐字节未改动
            self.assertEqual(hashlib.sha256(pq_path.read_bytes()).hexdigest(), src_hash_before)
            # 独立验包必须通过
            verified = verify_delivery(report["archive"], "mcap")
            self.assertTrue(verified["ok"])


if __name__ == "__main__":
    unittest.main()
