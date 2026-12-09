"""Shared robot embodiment profiles for QC and LeRobot conversion."""
from __future__ import annotations


ROBOT_PROFILES = {
    "marvin": {
        "label": "MARVIN dual-arm",
        "jointNames": [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "rm75": {
        "label": "RM75 dual-arm",
        "jointNames": [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "r1pro": {
        "label": "R1 Pro",
        "jointNames": [f"torso_{index}" for index in range(4)] + [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "acone": {
        "label": "ACONE dual-arm",
        "jointNames": [f"left_arm_{index}" for index in range(6)] + [f"right_arm_{index}" for index in range(6)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right", "camera_3": "fourth"},
    },
    "telebotw": {
        "label": "TeleBot-W",
        "jointNames": [f"torso_{index}" for index in range(6)] + [f"left_arm_{index}" for index in range(7)] + [f"right_arm_{index}" for index in range(7)] + ["left_gripper", "right_gripper"],
        "cameraRoles": {"camera_0": "head", "camera_1": "left", "camera_2": "right"},
    },
}


def normalize_robot_name(value):
    text = str(value or "").strip().lower().replace("-", "_").replace(" ", "_")
    aliases = {"rm75_side": "rm75", "telebot_w": "telebotw", "r1_pro": "r1pro"}
    return aliases.get(text, text)


def resolve_robot_profile(requested=None, joint_count=None):
    name = normalize_robot_name(requested)
    if name in ROBOT_PROFILES:
        profile = dict(ROBOT_PROFILES[name])
        profile["name"] = name
        return profile
    if joint_count is not None:
        matches = [
            (key, value) for key, value in ROBOT_PROFILES.items()
            if len(value["jointNames"]) == int(joint_count)
        ]
        if not name and any(key == "marvin" for key, _ in matches):
            matches = [item for item in matches if item[0] == "marvin"]
        if len(matches) == 1:
            name, value = matches[0]
            profile = dict(value)
            profile["name"] = name
            return profile
    return None


def camera_keys(profile, fallback=None):
    if profile and profile.get("cameraRoles"):
        return list(profile["cameraRoles"].keys())
    return list(fallback or ["camera_0", "camera_1", "camera_2", "camera_3"])


def camera_feature_key(camera_key, profile=None):
    role = (profile or {}).get("cameraRoles", {}).get(camera_key) or camera_key
    return f"observation.images.{role}"
