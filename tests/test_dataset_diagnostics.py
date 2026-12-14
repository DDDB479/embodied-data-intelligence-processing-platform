"""Phase 2 批次级运动学成败初筛与训练毒性诊断回归测试。"""
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).parents[1] / "tools"))
from dataset_diagnostics import (
    analyze_dataset_diagnostics,
    compute_action_conflicts,
    compute_diversity_selection,
    compute_outcome_triage,
    compute_workspace_coverage,
    run_manifest,
)


def _pick_place_ep(asset_id: str, n: int = 120, goal_x: float = 1.0, grasp: bool = True,
                   tail_retry: bool = False, score: float = 95.0, task: str = "pick_cube") -> dict:
    t = np.linspace(0.0, 1.0, n)
    x = t * goal_x
    y = np.sin(np.pi * t) * 0.4
    z = 0.2 + 0.3 * np.sin(np.pi * t)
    grip = np.where((t >= 0.35) & (t <= 0.8), 1.0, 0.0) if grasp else np.zeros(n)
    if tail_retry:
        tail_len = max(16, int(n * 0.25))
        grip[-tail_len:] = np.tile([0.0, 0.0, 1.0, 1.0], tail_len // 4 + 1)[:tail_len]
    state = np.column_stack([x, y, z, grip])
    action = np.vstack([state[1:], state[-1:]])
    return {
        "assetId": asset_id, "episodeIndex": int(asset_id.split("-")[-1]),
        "task": task, "score": score, "fps": 30.0, "frameCount": n,
        "featureNames": ["eef_x", "eef_y", "eef_z", "gripper"],
        "state": state, "action": action,
    }


class DatasetDiagnosticsTests(unittest.TestCase):
    def test_layer3_outcome_triage_all_four_signatures_and_multimodal_goals(self):
        # 多工位合法双目标（左箱 goal_x=+1.0 × 4 条，右箱 goal_x=-1.0 × 4 条）都不应误报
        eps = [
            _pick_place_ep(f"ep-{i}", n=120, goal_x=1.0 if i < 4 else -1.0)
            for i in range(8)
        ]
        # 注入 4 种典型失败模式
        eps.append(_pick_place_ep("ep-8", n=25, goal_x=1.0))               # aborted_short
        eps.append(_pick_place_ep("ep-9", n=120, goal_x=1.0, grasp=False)) # missed_grasp
        eps.append(_pick_place_ep("ep-10", n=120, goal_x=1.0, tail_retry=True))  # tail_frantic_retry
        eps.append(_pick_place_ep("ep-11", n=120, goal_x=4.5))             # terminal_pose_outlier

        res = compute_outcome_triage(eps)
        by_id = {c["assetId"]: c["reasons"] for c in res["candidates"]}
        # 健康双工位轨迹 0 误报
        for i in range(8):
            self.assertNotIn(f"ep-{i}", by_id, f"健康双工位轨迹 ep-{i} 不应误报")
        self.assertIn("aborted_short", by_id.get("ep-8", []))
        self.assertIn("missed_grasp", by_id.get("ep-9", []))
        self.assertIn("tail_frantic_retry", by_id.get("ep-10", []))
        self.assertIn("terminal_pose_outlier", by_id.get("ep-11", []))

    def test_layer4_multimodal_action_conflicts(self):
        n = 80
        t = np.linspace(0.0, 1.0, n)
        # 两条轨迹在同一任务同一阶段经过相同状态，却朝相反方向运动
        s_pos = np.column_stack([np.where(t < 0.5, 0.5, 0.5 + (t - 0.5) * 2.0), np.sin(2.0 * np.pi * t) * 0.1 + 0.5, np.linspace(0.0, 1.0, n)])
        s_neg = np.column_stack([np.where(t < 0.5, 0.5, 0.5 - (t - 0.5) * 2.0), np.sin(2.0 * np.pi * t) * 0.1 + 0.5, np.linspace(0.0, 1.0, n)])
        # 让中间段重合后反向分叉
        t_mid = np.linspace(-1.0, 1.0, n)
        ep_a = {
            "assetId": "ep-0", "episodeIndex": 0, "task": "avoid", "fps": 30.0,
            "state": np.column_stack([t_mid, np.zeros(n), np.zeros(n)]),
            "action": np.column_stack([t_mid + 0.05, np.zeros(n), np.zeros(n)]),
        }
        ep_b = {
            "assetId": "ep-1", "episodeIndex": 1, "task": "avoid", "fps": 30.0,
            "state": np.column_stack([-t_mid, np.zeros(n), np.zeros(n)]),
            "action": np.column_stack([-t_mid - 0.05, np.zeros(n), np.zeros(n)]),
        }
        res_pos = compute_action_conflicts([ep_a, ep_b], has_cameras=False)
        self.assertTrue(res_pos["flagged"], f"反向动作冲突应当命中：{res_pos}")
        self.assertGreaterEqual(res_pos["conflictPairCount"], 1)
        self.assertLessEqual(res_pos["topConflicts"][0]["cosineSim"], -0.55)

        # 一致方向运动 -> 0 冲突
        ep_c = {
            "assetId": "ep-2", "episodeIndex": 2, "task": "avoid", "fps": 30.0,
            "state": np.column_stack([t_mid + 0.01, np.zeros(n), np.zeros(n)]),
            "action": np.column_stack([t_mid + 0.06, np.zeros(n), np.zeros(n)]),
        }
        res_neg = compute_action_conflicts([ep_a, ep_c], has_cameras=False)
        self.assertFalse(res_neg["flagged"])
        self.assertEqual(res_neg["conflictPairCount"], 0)

    def test_layer4_workspace_coverage_and_hotspot(self):
        # 显式 EEF XY 投影 + 分散覆盖
        spread_eps = []
        for idx, (gx, gy) in enumerate([(0.1, 0.1), (0.9, 0.1), (0.1, 0.9), (0.9, 0.9), (0.5, 0.5)]):
            t = np.linspace(0.0, 1.0, 40)
            s = np.column_stack([t * gx, t * gy, np.sin(t)])
            spread_eps.append({"assetId": f"ep-{idx}", "featureNames": ["eef_x", "eef_y", "eef_z"], "state": s})
        cov = compute_workspace_coverage(spread_eps)
        self.assertEqual(cov["projectionMode"], "eef_xy")
        self.assertEqual(cov["axisLabels"], ["eef_x", "eef_y"])
        self.assertGreater(cov["gridCoveragePct"], 15.0)
        self.assertGreater(cov["spatialEntropyScore"], 40)
        self.assertFalse(cov["hotspotFlagged"])

        # 无命名 XY 时自动走 PCA 2D；高度集中在极小区域触发 hotspotFlagged
        hotspot_eps = []
        for idx in range(5):
            base = np.zeros((40, 4))
            base[:38, 0] = 0.0 + idx * 1e-3
            base[:38, 1] = 0.0
            base[38:, 0] = 5.0
            base[38:, 1] = 5.0
            hotspot_eps.append({"assetId": f"h-{idx}", "state": base})
        cov_hot = compute_workspace_coverage(hotspot_eps)
        self.assertEqual(cov_hot["projectionMode"], "pca_2d")
        self.assertTrue(cov_hot["hotspotFlagged"])

    def test_layer4_diversity_selection_keeps_highest_score(self):
        base = _pick_place_ep("ep-0", n=80, goal_x=1.0, score=72.0)
        dup_high = _pick_place_ep("ep-1", n=80, goal_x=1.005, score=98.0)
        distinct = _pick_place_ep("ep-2", n=80, goal_x=-1.5, score=91.0)
        res = compute_diversity_selection([base, dup_high, distinct])
        self.assertEqual(res["duplicateClusterCount"], 1)
        self.assertEqual(res["clusters"][0]["recommendedKeepAssetId"], "ep-1")
        self.assertIn("ep-0", res["redundantAssetIds"])
        self.assertLess(res["diversityScore"], 100)

    def test_manifest_cli_end_to_end(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            entries = []
            for ep in range(4):
                p = root / f"episode_{ep:06d}.parquet"
                ep_data = _pick_place_ep(f"A-{ep}", n=90 if ep < 3 else 20, goal_x=1.0)
                table = pa.table({
                    "timestamp": [round(i / 30.0, 6) for i in range(ep_data["frameCount"])],
                    "frame_index": list(range(ep_data["frameCount"])),
                    "episode_index": [ep] * ep_data["frameCount"],
                    "index": list(range(ep_data["frameCount"])),
                    "task_index": [0] * ep_data["frameCount"],
                    "observation.state": ep_data["state"].tolist(),
                    "action": ep_data["action"].tolist(),
                })
                pq.write_table(table, p)
                entries.append({
                    "assetId": f"A-{ep}", "episodeIndex": ep, "task": "pick_cube",
                    "score": 95, "kind": "parquet", "path": str(p), "fps": 30.0,
                    "featureNames": ["eef_x", "eef_y", "eef_z", "gripper"],
                })
            res = run_manifest({"bundleId": "B1", "hasCameras": True, "episodes": entries})
            json.dumps(res, allow_nan=False)
            self.assertTrue(res["ok"])
            self.assertEqual(res["episodeCount"], 4)
            self.assertIn("A-3", res["outcomeTriage"]["suspectedAssetIds"])


if __name__ == "__main__":
    unittest.main()
