"""Extract compact numeric state/action signals for Episode review."""
from __future__ import annotations

import argparse
import csv
import json
import math
from pathlib import Path
import re

from channel_semantics import align_quaternion_signs
from physics_qc import analyze_episode_physics


def natural_key(value):
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r'(\d+)', str(value))]


def finite_number(value):
    value = float(value)
    return value if math.isfinite(value) else None


def correlation(left, right):
    import numpy as np
    left = np.asarray(left, dtype=np.float64)
    right = np.asarray(right, dtype=np.float64)
    mask = np.isfinite(left) & np.isfinite(right)
    if mask.sum() < 2 or np.std(left[mask]) < 1e-12 or np.std(right[mask]) < 1e-12:
        return None
    return float(np.corrcoef(left[mask], right[mask])[0, 1])


def channel_metrics(state, action):
    import numpy as np
    state = np.asarray(state, dtype=np.float64)
    action = np.asarray(action, dtype=np.float64) if action is not None else None
    finite_state = state[np.isfinite(state)]
    metrics = {
        'stateMin': float(np.min(finite_state)) if finite_state.size else None,
        'stateMax': float(np.max(finite_state)) if finite_state.size else None,
    }
    if action is None:
        return metrics
    mask = np.isfinite(state) & np.isfinite(action)
    error = np.abs(action[mask] - state[mask])
    finite_action = action[np.isfinite(action)]
    metrics.update({
        'actionMin': float(np.min(finite_action)) if finite_action.size else None,
        'actionMax': float(np.max(finite_action)) if finite_action.size else None,
        'mae': float(np.mean(error)) if error.size else None,
        'rmse': float(np.sqrt(np.mean(error ** 2))) if error.size else None,
        'p95AbsError': float(np.percentile(error, 95)) if error.size else None,
        'maxAbsError': float(np.max(error)) if error.size else None,
        'correlation': correlation(state, action),
    })
    return metrics


def downsample_indices(length, maximum):
    import numpy as np
    if length <= maximum:
        return list(range(length))
    return sorted(set(np.linspace(0, length - 1, maximum, dtype=int).tolist()))


def select_values(values, indexes):
    return [finite_number(values[index]) for index in indexes]


def make_channel(channel_id, label, group, state, action=None, unit='', coordinate=None):
    indexes = make_channel.indexes
    result = {
        'id': channel_id,
        'label': label,
        'group': group,
        'unit': unit,
        'state': select_values(state, indexes),
        'metrics': channel_metrics(state, action),
    }
    if action is not None:
        result['action'] = select_values(action, indexes)
    if coordinate is not None:
        result['coordinate'] = coordinate
    return result


def read_vector(handle, field):
    import numpy as np
    if field not in handle:
        return None
    return np.asarray(handle[field][()], dtype=np.float64).reshape(-1)


def csv_rows(path: Path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def interpolate(source_time, source_values, target_time):
    import numpy as np
    source_time = np.asarray(source_time, dtype=np.float64)
    target_time = np.asarray(target_time, dtype=np.float64)
    values = np.asarray(source_values, dtype=np.float64)
    if values.ndim == 1:
        return np.interp(target_time, source_time, values)
    return np.stack([np.interp(target_time, source_time, values[:, index]) for index in range(values.shape[1])], axis=1)
def load_hdf5(manifest_path: Path, maximum: int):
    import numpy as np
    import h5py
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    source_root = Path(manifest['sourceRoot']).resolve()
    records = sorted(manifest.get('files') or [], key=lambda item: natural_key(item.get('relativePath') or item.get('sourceRelativePath') or ''))
    if not records:
        raise ValueError('HDF5 清单没有帧文件')
    times, state_joints, action_joints = [], [], []
    extras = {}
    for record in records:
        relative = str(record.get('sourceRelativePath') or record.get('relativePath') or '')
        source = (source_root / Path(*relative.split('/'))).resolve()
        if source_root != source and source_root not in source.parents:
            raise ValueError('HDF5 信号文件越过源目录')
        with h5py.File(source, 'r') as handle:
            if 'timestamps' not in handle:
                raise ValueError(f'{relative} 缺少 timestamps')
            times.append(float(np.asarray(handle['timestamps'][()]).reshape(-1)[0]))
            state = read_vector(handle, 'puppet/joint_position')
            action = read_vector(handle, 'master/joint_position')
            if state is None or action is None:
                raise ValueError(f'{relative} 缺少主从关节位置')
            state_joints.append(state)
            action_joints.append(action)
            for key, field in {
                'eef': 'puppet/eef', 'actionEef': 'master/eef', 'jointEffort': 'puppet/joint_effort', 'forceTorque': 'puppet/6f',
            }.items():
                value = read_vector(handle, field)
                if value is not None:
                    extras.setdefault(key, []).append(value)
    dimensions = {len(item) for item in state_joints + action_joints}
    if len(dimensions) != 1:
        raise ValueError('主从关节维度在不同帧之间不一致')
    if any(right <= left for left, right in zip(times, times[1:])):
        raise ValueError('HDF5 时间戳必须严格递增')
    origin = times[0]
    relative_times = [round((value - origin) / 1000.0, 6) for value in times]
    make_channel.indexes = downsample_indices(len(times), maximum)
    channels = []
    for index in range(len(state_joints[0])):
        channels.append(make_channel(f'joint_{index}', f'J{index}', 'joints', [row[index] for row in state_joints], [row[index] for row in action_joints], 'rad'))
    eef_state = extras.get('eef') or []
    eef_action = extras.get('actionEef') or []
    if eef_state:
        eef_labels = ['x', 'y', 'z', 'qx', 'qy', 'qz', 'qw']
        for index in range(len(eef_state[0])):
            label = eef_labels[index] if index < len(eef_labels) else f'eef_{index}'
            group = 'eef_position' if index < 3 else 'eef_orientation' if index < 7 else 'eef_extra'
            unit = 'm' if index < 3 else ''
            channels.append(make_channel(f'eef_{index}', label, group, [row[index] for row in eef_state], [row[index] for row in eef_action] if eef_action else None, unit))
    effort = extras.get('jointEffort') or []
    for index in range(len(effort[0]) if effort else 0):
        channels.append(make_channel(f'effort_{index}', f'Effort {index}', 'joint_effort', [row[index] for row in effort], None, ''))
    torque = extras.get('forceTorque') or []
    for index in range(len(torque[0]) if torque else 0):
        channels.append(make_channel(f'force_{index}', f'F/T {index}', 'force_torque', [row[index] for row in torque], None, ''))
    groups = [
        {'id': 'joints', 'label': '主从关节', 'channelIds': [f'joint_{index}' for index in range(len(state_joints[0]))]},
        {'id': 'eef_position', 'label': '末端位置', 'channelIds': [channel['id'] for channel in channels if channel['group'] == 'eef_position']},
        {'id': 'eef_orientation', 'label': '末端姿态', 'channelIds': [channel['id'] for channel in channels if channel['group'] == 'eef_orientation']},
        {'id': 'joint_effort', 'label': '关节力矩', 'channelIds': [channel['id'] for channel in channels if channel['group'] == 'joint_effort']},
        {'id': 'force_torque', 'label': '六维力', 'channelIds': [channel['id'] for channel in channels if channel['group'] == 'force_torque']},
    ]
    groups = [group for group in groups if group['channelIds']]
    duration = relative_times[-1] if relative_times else None
    fps = round((len(times) - 1) / duration, 6) if duration and duration > 0 else None
    physics = analyze_episode_physics(state_joints, action_joints, fps or 20.0)
    return {
        'ok': True, 'profile': 'hdf5-teleop-signals-v1', 'frameCount': len(times), 'fps': fps,
        'durationSeconds': duration, 'times': [relative_times[index] for index in make_channel.indexes],
        'channels': channels, 'groups': groups, 'physics': physics,
        'coordinate': {'frame': 'source_native', 'verified': False, 'unit': 'unknown', 'note': 'HDF5 未提供关节单位及主从基座坐标定义，曲线按源文件原始数值显示。'},
        'warnings': ['未提供关节单位；未验证主从基座、末端工具坐标和相机外参。'],
    }
def load_umi(manifest_path: Path, maximum: int):
    import numpy as np
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    root = Path(manifest['sourceRoot']).resolve()
    paths = {key: (root / Path(*str(value).replace('\\', '/').split('/'))).resolve() for key, value in (manifest.get('required') or {}).items()}
    rgb = csv_rows(paths['rgbTimestamps'])
    vive = csv_rows(paths['vive'])
    clamp = csv_rows(paths['clamp'])
    rgb_time = np.asarray([float(row['timestamp_ns']) for row in rgb], dtype=np.float64)
    vive_time = np.asarray([float(row['timestamp_ns']) for row in vive], dtype=np.float64)
    clamp_time = np.asarray([float(row['timestamp_ns']) for row in clamp], dtype=np.float64)
    pose = np.asarray([[float(row[key]) for key in ('x_m', 'y_m', 'z_m', 'qx', 'qy', 'qz', 'qw')] for row in vive], dtype=np.float64)
    pose[:, 3:7] = align_quaternion_signs(pose[:, 3:7])
    grip = np.asarray([float(row['value']) for row in clamp], dtype=np.float64)
    pose = interpolate(vive_time, pose, rgb_time)
    norms = np.linalg.norm(pose[:, 3:7], axis=1)
    if np.any(norms < 1e-8):
        raise ValueError('UMI 四元数存在零范数')
    pose[:, 3:7] /= norms[:, None]
    grip = interpolate(clamp_time, grip, rgb_time)
    state = np.column_stack([pose, grip])
    action = np.vstack([state[1:], state[-1:]]) if len(state) > 1 else state.copy()
    names = ['x', 'y', 'z', 'qx', 'qy', 'qz', 'qw', 'gripper']
    groups = {'x': 'position', 'y': 'position', 'z': 'position', 'qx': 'orientation', 'qy': 'orientation', 'qz': 'orientation', 'qw': 'orientation', 'gripper': 'gripper'}
    units = {'x': 'm', 'y': 'm', 'z': 'm', 'qx': '', 'qy': '', 'qz': '', 'qw': '', 'gripper': ''}
    relative_times = [round((value - rgb_time[0]) / 1e9, 6) for value in rgb_time]
    make_channel.indexes = downsample_indices(len(rgb_time), maximum)
    channels = []
    for index, name in enumerate(names):
        channels.append(make_channel(f'umi_{name}', name, groups[name], state[:, index], action[:, index], units[name], 'tracker' if index < 7 else None))
    group_defs = [
        {'id': 'position', 'label': 'Tracker 位置', 'channelIds': [channel['id'] for channel in channels if channel['group'] == 'position']},
        {'id': 'orientation', 'label': 'Tracker 姿态四元数', 'channelIds': [channel['id'] for channel in channels if channel['group'] == 'orientation']},
        {'id': 'gripper', 'label': '夹爪', 'channelIds': [channel['id'] for channel in channels if channel['group'] == 'gripper']},
    ]
    indexes = make_channel.indexes
    duration = relative_times[-1] if relative_times else None
    fps = round((len(rgb_time) - 1) / duration, 6) if duration and duration > 0 else None
    physics = analyze_episode_physics(state, None, fps or 40.0, feature_names=names, gripper_series=[grip], check_lag_and_stall=False)
    return {
        'ok': True, 'profile': 'umi-tracking-signals-v1', 'frameCount': len(rgb_time), 'fps': fps,
        'durationSeconds': duration, 'times': [relative_times[index] for index in indexes], 'channels': channels, 'groups': group_defs, 'physics': physics,
        'trajectory': {
            'positions': [[finite_number(state[index, axis]) for axis in range(3)] for index in indexes],
            'quaternions': [[finite_number(state[index, axis]) for axis in range(3, 7)] for index in indexes],
        },
        'coordinate': {'frame': 'vive_tracker', 'verified': False, 'unit': 'm', 'quaternionOrder': 'xyzw', 'note': '当前数据只有 VIVE Tracker 位姿，未提供 Tracker 到工具中心的刚体变换，不能声明为工具坐标系。'},
        'warnings': ['坐标系为原始 VIVE 跟踪坐标；工具中心、机器人基座和相机外参尚未验证。'],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--kind', choices=['hdf5', 'umi'], required=True)
    parser.add_argument('--manifest', type=Path, required=True)
    parser.add_argument('--max-points', type=int, default=1600)
    args = parser.parse_args()
    try:
        maximum = max(100, min(5000, args.max_points))
        result = load_hdf5(args.manifest, maximum) if args.kind == 'hdf5' else load_umi(args.manifest, maximum)
    except Exception as error:
        result = {'ok': False, 'error': str(error), 'type': type(error).__name__}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == '__main__':
    main()
