"""具身物理动力学与视觉可用性质检回归测试。"""
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).parents[1] / "tools"))
from channel_semantics import align_quaternion_signs, classify_channels, slerp_midpoint, wrap_to_pi
from lerobot_schema_check import check_file
from physics_qc import (
    analyze_episode_physics,
    calibrate_cohort_servo_lag,
    compute_sparc_and_ldj,
    detect_gripper_chatter,
    detect_head_tail_idle,
    detect_joint_limit_saturation,
    detect_signal_non_static,
    detect_signal_spikes,
    detect_state_action_lag_and_stall,
)
from production_check import inspect
from visual_qc import compute_frame_visual_metrics, evaluate_visual_sequence


def _smooth_trajectory(n: int = 120, dims: int = 6, fps: float = 30.0) -> np.ndarray:
    t = np.linspace(0.0, n / fps, n)
    cols = [np.sin(2.0 * np.pi * (0.35 + 0.08 * d) * t + 0.5 * d) * (1.2 + 0.2 * d) for d in range(dims)]
    return np.column_stack(cols)


def _textured_frame(height: int = 180, width: int = 320, seed: int = 0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:height, 0:width]
    # 大尺度背景明暗结构（保证模糊后 std_luma 仍 >= 8，模拟真实桌面/机械臂场景）+ 细纹理边缘
    background = 115.0 + 38.0 * np.sin(xx * 0.03) + 28.0 * np.cos(yy * 0.04)
    texture = 28.0 * np.sin(xx * 0.35) * np.cos(yy * 0.35) + rng.normal(0.0, 10.0, (height, width))
    return np.clip(background + texture, 20.0, 235.0).astype(np.float32)


def _blur_box(img: np.ndarray, radius: int = 6) -> np.ndarray:
    out = img.astype(np.float32).copy()
    for _ in range(3):
        cs = np.cumsum(np.pad(out, ((0, 0), (radius, radius)), mode="edge"), axis=1)
        out = (cs[:, 2 * radius :] - cs[:, : -2 * radius]) / (2 * radius)
        cs = np.cumsum(np.pad(out, ((radius, radius), (0, 0)), mode="edge"), axis=0)
        out = (cs[2 * radius :, :] - cs[: -2 * radius, :]) / (2 * radius)
    return out


class EmbodiedPhysicsVisualTests(unittest.TestCase):
    def test_channel_semantics_quaternion_euler_and_discrete(self):
        n = 40
        t = np.linspace(0.0, 1.0, n)
        yaw = wrap_to_pi(np.linspace(2.6, 3.8, n))
        qx = np.zeros(n)
        qy = np.zeros(n)
        qz = np.sin(0.5 * t)
        qw = np.cos(0.5 * t)
        # 注入四元数半球符号翻转 q -> -q，不应被误判为毛刺
        qz[20:] = -qz[20:]
        qw[20:] = -qw[20:]
        gripper = np.where(t > 0.5, 1.0, 0.0)
        mat = np.column_stack([qx, qy, qz, qw, yaw, gripper])
        names = ["qx", "qy", "qz", "qw", "eef_yaw", "gripper"]
        sem = classify_channels(mat, names)
        self.assertEqual(sem["quat_groups"], [(0, 1, 2, 3)])
        self.assertIn(4, sem["euler_dims"])
        self.assertIn(5, sem["discrete_dims"])

        spikes = detect_signal_spikes(mat, None, feature_names=names)
        self.assertFalse(spikes["flagged"], f"拓扑翻转或二值阶跃不应误报毛刺：{spikes}")

        aligned = align_quaternion_signs(mat[:, :4])
        self.assertGreater(float(np.dot(aligned[19], aligned[20])), 0.99)
        mid = slerp_midpoint(np.array([0.0, 0.0, 0.0, 1.0]), np.array([0.0, 0.0, 0.0, -1.0]))
        self.assertIsNotNone(mid)
        self.assertAlmostEqual(float(np.linalg.norm(mid)), 1.0, places=5)

    def test_deadlock_static_and_single_frame_spike(self):
        static_mat = np.ones((20, 6), dtype=np.float64) * 0.5
        res_static = detect_signal_non_static(static_mat, static_mat)
        self.assertTrue(res_static["flagged"])

        traj = _smooth_trajectory(80, 6)
        traj_spiked = traj.copy()
        traj_spiked[35, 2] += 8.0
        res_spike = detect_signal_spikes(traj_spiked, traj)
        self.assertTrue(res_spike["flagged"])
        self.assertIn(35, res_spike["spikeFrames"])
        self.assertEqual(res_spike["spikeTargets"][0]["dims"], [2])

    def test_head_tail_idle_detection(self):
        active = _smooth_trajectory(60, 6)
        head = np.repeat(active[:1], 25, axis=0)
        tail = np.repeat(active[-1:], 25, axis=0)
        mat = np.vstack([head, active, tail])
        idle = detect_head_tail_idle(mat, mat, 30.0)
        self.assertTrue(idle["flagged"])
        self.assertGreaterEqual(idle["idleHeadFrames"], 20)
        self.assertGreaterEqual(idle["idleTailFrames"], 20)
        self.assertIsNotNone(idle["suggestedTrimIn"])
        self.assertIsNotNone(idle["suggestedTrimOut"])
        self.assertLess(idle["suggestedTrimIn"], idle["suggestedTrimOut"])

    def test_sparc_ldj_and_high_action_jerk(self):
        clean = _smooth_trajectory(120, 6, fps=30.0)
        clean_smooth = compute_sparc_and_ldj(clean, 30.0)
        self.assertIsNotNone(clean_smooth["sparcScore"])
        self.assertIsNotNone(clean_smooth["ldjScore"])
        clean_res = analyze_episode_physics(clean, clean, 30.0)
        self.assertFalse(clean_res["metrics"]["highActionJerkFlagged"])

        t = np.linspace(0.0, 120 / 30.0, 120)
        # 5.5 Hz 遥操手部震颤（位于 SPARC <=10Hz 带宽内）+ 高频反向抖动
        jitter = clean.copy()
        jitter[:, :] += (0.28 * np.sin(2.0 * np.pi * 5.5 * t) + 0.22 * (np.arange(120) % 2 * 2 - 1))[:, None]
        jitter_smooth = compute_sparc_and_ldj(jitter, 30.0)
        self.assertLess(jitter_smooth["sparcScore"], clean_smooth["sparcScore"])
        jitter_res = analyze_episode_physics(jitter, jitter, 30.0)
        self.assertTrue(jitter_res["metrics"]["highActionJerkFlagged"])

    def test_gripper_chatter(self):
        clean_grip = np.concatenate([np.zeros(40), np.linspace(0, 100, 10), np.full(40, 100.0)])
        self.assertFalse(detect_gripper_chatter(None, None, 30.0, gripper_series=[clean_grip])["flagged"])

        chatter_grip = np.tile(np.array([0.0, 0.0, 95.0, 95.0]), 15)
        res = detect_gripper_chatter(None, None, 30.0, gripper_series=[chatter_grip])
        self.assertTrue(res["flagged"])
        self.assertGreaterEqual(res["gripperWindowReversals"], 5)

    def test_state_action_lag_delta_space_and_cohort_calibration(self):
        action = _smooth_trajectory(120, 6, fps=30.0)
        # 正常 1 帧跟随延迟不误报
        state_1f = np.vstack([action[:1], action[:-1]])
        res_1f = detect_state_action_lag_and_stall(state_1f, action, 30.0)
        self.assertEqual(res_1f["actionSpace"], "position")
        self.assertFalse(res_1f["lagFlagged"])

        # Delta 动作空间自动识别且不误报滞后
        delta_action = np.vstack([np.diff(action, axis=0), np.zeros((1, 6))])
        res_delta = detect_state_action_lag_and_stall(action, delta_action, 30.0)
        self.assertEqual(res_delta["actionSpace"], "delta")
        self.assertFalse(res_delta["lagFlagged"])

        # 4 帧显著滞后应精确命中
        state_4f = np.vstack([np.repeat(action[:1], 4, axis=0), action[:-4]])
        res_4f = detect_state_action_lag_and_stall(state_4f, action, 30.0)
        self.assertTrue(res_4f["lagFlagged"])
        self.assertEqual(res_4f["lagFrames"], 4)

        # 同批次 4 条轨迹均含 3 帧固有伺服延迟 -> 自动标定降级为 信息
        state_3f = np.vstack([np.repeat(action[:1], 3, axis=0), action[:-3]])
        cohort = [analyze_episode_physics(state_3f, action, 30.0) for _ in range(4)]
        self.assertTrue(all(item["status"] == "warning" for item in cohort))
        calibrated = calibrate_cohort_servo_lag(cohort)
        self.assertEqual(calibrated, 4)
        self.assertTrue(all(item["metrics"]["lagIsHardwareCharacteristic"] for item in cohort))
        self.assertTrue(all(item["status"] == "verified" for item in cohort))
        self.assertTrue(all(
            any(iss["code"] == "state_action_lag" and iss["severity"] == "信息" for iss in item["issues"])
            for item in cohort
        ))

    def test_action_tracking_stall_and_joint_limit_saturation(self):
        action = _smooth_trajectory(100, 6, fps=30.0)
        state = action.copy()
        # 第 30..65 帧卡停不动，但 action 明显偏离
        state[30:65] = state[30]
        action[30:65] = state[30] + 1.5
        res_stall = detect_state_action_lag_and_stall(state, action, 30.0)
        self.assertTrue(res_stall["stallFlagged"])
        self.assertGreaterEqual(len(res_stall["stallRuns"]), 1)

        # 零配置削波饱和：状态被截断贴平在 0.8，动作继续外推到 1.3
        sat_action = _smooth_trajectory(100, 6, fps=30.0)
        sat_action[30:60, 0] = 1.6
        sat_state = sat_action.copy()
        sat_state[:, 0] = np.clip(sat_state[:, 0], -1.0, 0.8)
        res_sat = detect_joint_limit_saturation(sat_state, sat_action, 30.0)
        self.assertTrue(res_sat["flagged"])
        self.assertEqual(res_sat["saturationHits"][0]["mode"], "empirical_clipping")

        # 显式 SO-101 机型限位检测 + 弧度/角度防误报护栏
        deg_state = np.zeros((60, 6), dtype=np.float64)
        deg_state[:, 0] = np.linspace(0.0, 129.0, 60)
        deg_state[35:, 0] = 129.5
        deg_sat = detect_joint_limit_saturation(deg_state, None, 30.0, robot_profile="so101")
        self.assertTrue(deg_sat["flagged"])
        self.assertEqual(deg_sat["saturationHits"][0]["mode"], "profile_limit")

        # 弧度数据套用角度制 so101 时自动跳过，不误报
        rad_state = _smooth_trajectory(60, 6, fps=30.0)
        rad_sat = detect_joint_limit_saturation(rad_state, None, 30.0, robot_profile="so101")
        self.assertFalse(rad_sat["flagged"])

    def test_visual_qc_blur_exposure_occlusion_and_synthetic_guard(self):
        # 清晰纹理序列 -> 通过
        sharp_seq = [(i * 5, _textured_frame(seed=i)) for i in range(10)]
        res_ok = evaluate_visual_sequence(sharp_seq, camera_name="cam_high", fps=30.0)
        self.assertEqual(res_ok["status"], "verified")
        self.assertGreater(res_ok["sharpnessMedian"], 40.0)

        # 模糊帧序列 -> 命中 visual_blur
        blur_seq = [(i * 5, _blur_box(_textured_frame(seed=i), radius=8)) for i in range(10)]
        res_blur = evaluate_visual_sequence(blur_seq, camera_name="cam_high", fps=30.0)
        self.assertTrue(any(f["code"] == "visual_blur" for f in res_blur["findings"]))

        # 过曝序列 -> 命中 visual_exposure
        over_seq = [(i * 5, np.full((180, 320), 252.0, dtype=np.float32)) for i in range(8)]
        res_over = evaluate_visual_sequence(over_seq, camera_name="cam_high", fps=30.0)
        self.assertTrue(any(f["code"] == "visual_exposure" for f in res_over["findings"]))

        # 腕部遮挡/光照骤变 -> 命中 visual_occlusion_or_flash
        occ_seq = [(i * 5, _textured_frame(seed=i)) for i in range(8)]
        occ_seq[4] = (20, np.full((180, 320), 28.0, dtype=np.float32))
        res_occ = evaluate_visual_sequence(occ_seq, camera_name="cam_wrist", fps=30.0)
        self.assertTrue(any(f["code"] == "visual_occlusion_or_flash" for f in res_occ["findings"]))

        # 纯色测试帧 -> 不应误报模糊或遮挡
        flat_seq = [(i, compute_frame_visual_metrics(np.full((180, 320), 60.0 + i, dtype=np.float32))) for i in range(10)]
        res_flat = evaluate_visual_sequence(flat_seq, camera_name="synthetic", fps=30.0)
        self.assertEqual(res_flat["status"], "verified")

    def test_lerobot_parquet_and_inspect_cohort_calibration_end_to_end(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            action = _smooth_trajectory(90, 6, fps=30.0)
            state_lag = np.vstack([np.repeat(action[:1], 3, axis=0), action[:-3]])
            assets = []
            for ep in range(4):
                p = root / f"episode_{ep:06d}.parquet"
                s_ep = state_lag.copy()
                if ep == 3:
                    s_ep[40, 1] += 9.0  # 注入真实单帧毛刺
                table = pa.table({
                    "timestamp": [round(i / 30.0, 6) for i in range(90)],
                    "frame_index": list(range(90)),
                    "episode_index": [ep] * 90,
                    "index": [ep * 90 + i for i in range(90)],
                    "task_index": [0] * 90,
                    "observation.state": s_ep.tolist(),
                    "action": action.tolist(),
                })
                pq.write_table(table, p)
                assets.append({"id": f"ep-{ep}", "bundleId": "B-SO101", "relativePath": p.name, "path": str(p), "role": "trajectory"})

            report = inspect({"assets": assets, "settings": {"physics": {"profile": "balanced"}}})
            json.dumps(report, allow_nan=False)
            by_id = {item["id"]: item for item in report["files"]}

            # ep-0/ep-1/ep-2 滞后已被同批次标定为硬件固有特征（不扣分、不报错）
            self.assertEqual(by_id["ep-0"]["schema"]["status"], "verified")
            self.assertTrue(by_id["ep-0"]["schema"]["physics"]["metrics"]["lagIsHardwareCharacteristic"])
            self.assertEqual(by_id["ep-0"]["schema"]["physics"]["status"], "verified")

            # ep-3 的单帧毛刺被精确拦截为 invalid
            self.assertEqual(by_id["ep-3"]["schema"]["status"], "invalid")
            self.assertIn(40, by_id["ep-3"]["schema"]["physics"]["metrics"]["spikeFrames"])


if __name__ == "__main__":
    unittest.main()
