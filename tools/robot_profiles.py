"""Shared robot embodiment profiles for QC and LeRobot conversion."""
from __future__ import annotations


ROBOT_PROFILES = {
    "marvin": {
        "label": "MARVIN dual-arm (16-DOF)",
        "jointNames": [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "rm75": {
        "label": "RM75 dual-arm (16-DOF)",
        "jointNames": [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "r1pro": {
        "label": "R1 Pro (20-DOF)",
        "jointNames": [f"torso_{index}" for index in range(4)] + [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "acone": {
        "label": "ACONE dual-arm (14-DOF)",
        "jointNames": [f"left_arm_{index}" for index in range(6)] + [f"right_arm_{index}" for index in range(6)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "telebotw": {
        "label": "TeleBot-W (22-DOF)",
        "jointNames": [f"torso_{index}" for index in range(6)] + [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right"},
    },
    "so101": {
        "label": "SO-100 / SO-101 (6-DOF)",
        "jointNames": ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"],
        "cameraRoles": {},
    },
    "aloha_vx300s": {
        "label": "ALOHA ViperX-300S (14-DOF)",
        "jointNames": [f"left_joint_{index}" for index in range(6)] + ["left_gripper"] + [f"right_joint_{index}" for index in range(6)] + ["right_gripper"],
        "cameraRoles": {},
    },
    "piper": {
        "label": "AgileX Piper (7-DOF)",
        "jointNames": [f"joint_{index}" for index in range(6)] + ["gripper"],
        "cameraRoles": {},
    },
    "franka_panda": {
        "label": "Franka Panda (8-DOF)",
        "jointNames": [f"panda_joint_{index}" for index in range(7)] + ["panda_gripper"],
        "cameraRoles": {},
    },
}


def normalize_robot_name(value):
    text = str(value or "").strip().lower().replace("-", "_").replace(" ", "_")
    aliases = {
        "rm75_side": "rm75",
        "telebot_w": "telebotw",
        "r1_pro": "r1pro",
        "so_101": "so101",
        "so100": "so101",
        "aloha": "aloha_vx300s",
        "franka": "franka_panda",
    }
    return aliases.get(text, text)


def resolve_robot_profile(requested=None, joint_count=None):
    name = normalize_robot_name(requested)
    if name in ROBOT_PROFILES:
        profile = dict(ROBOT_PROFILES[name])
        profile["name"] = name
        return profile
    if joint_count is not None:
        teleop_candidates = ("marvin", "rm75", "r1pro", "acone", "telebotw")
        matches = [
            (key, ROBOT_PROFILES[key]) for key in teleop_candidates
            if len(ROBOT_PROFILES[key]["jointNames"]) == int(joint_count)
        ]
        if not name and any(key == "marvin" for key, _ in matches):
            matches = [item for item in matches if item[0] == "marvin"]
        if len(matches) == 1:
            key, value = matches[0]
            profile = dict(value)
            profile["name"] = key
            return profile
    return None


def camera_keys(profile, fallback=None):
    if profile and profile.get("cameraRoles"):
        return list(profile["cameraRoles"].keys())
    return list(fallback or ["camera_0", "camera_1", "camera_2", "camera_3"])


def camera_feature_key(camera_key, profile=None):
    role = (profile or {}).get("cameraRoles", {}).get(camera_key) or camera_key
    return f"observation.images.{role}"
