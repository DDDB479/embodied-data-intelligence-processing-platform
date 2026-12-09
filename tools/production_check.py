"""Read-only, server-side evidence checks; never rewrites source data."""
import argparse
import hashlib
import io
import json
import math
import os
import re
import sqlite3
import statistics
import sys
from pathlib import Path
import numpy as np
from lerobot_schema_check import check_file
from robot_profiles import ROBOT_PROFILES, camera_keys, normalize_robot_name, resolve_robot_profile


HDF5_PROFILE = 'teleop-hdf5-v1'
HDF5_REQUIRED = ['timestamps', 'master/joint_position', 'master/eef', 'puppet/joint_position', 'puppet/eef', 'puppet/joint_effort']
HDF5_OPTIONAL = ['puppet/6f']
HDF5_RGB = ['camera_0', 'camera_1', 'camera_2', 'camera_3']
HDF5_DEPTH = ['camera_1', 'camera_2']
CACHE_SCHEMA_VERSION = 2


class EvidenceCache:
    """SQLite-backed content-addressed cache for immutable frame evidence."""
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(self.path), timeout=30)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=NORMAL')
        self.db.execute('CREATE TABLE IF NOT EXISTS evidence (cache_key TEXT PRIMARY KEY, report TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)')
        self.db.commit()

    def get(self, key):
        row = self.db.execute('SELECT report FROM evidence WHERE cache_key=?', (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, key, report):
        payload = json.dumps(report, ensure_ascii=True, allow_nan=True, separators=(',', ':'))
        self.db.execute('INSERT INTO evidence(cache_key,report) VALUES(?,?) ON CONFLICT(cache_key) DO UPDATE SET report=excluded.report, created_at=CURRENT_TIMESTAMP', (key, payload))
        self.db.commit()

    def close(self):
        self.db.close()


def sample_indexes(total, maximum):
    total, maximum = int(total), max(0, int(maximum))
    if total <= 0 or maximum <= 0:
        return []
    if total <= maximum:
        return list(range(total))
    if maximum == 1:
        return [0]
    return sorted({round(index * (total - 1) / (maximum - 1)) for index in range(maximum)})


def cache_signature(options, inspect_images):
    keys = (
        'minWidth', 'minHeight', 'blackMeanMax', 'blackRatioMax', 'freezeDifferenceMax', 'freezeRatioMax',
        'maxImagesPerDataset', 'depthZeroRatioMax', 'overexposureRatioMax', 'blurVarianceMin',
        'robotProfile', 'expectedJointCount', 'jointVelocityMax', 'jointAccelerationMax', 'maxActionStateMae',
        'requireJointMetadata', 'requireCalibration',
    )
    value = {'cacheSchema': CACHE_SCHEMA_VERSION, 'inspectImages': bool(inspect_images), **{key: options.get(key) for key in keys}}
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()


def member_metadata_matches(member):
    try:
        stat = Path(member['path']).stat()
        return int(stat.st_size) == int(member['size']) and math.trunc(stat.st_mtime_ns / 1_000_000) == int(member['mtimeMs'])
    except (KeyError, TypeError, ValueError, OSError):
        return False


def plain_value(value):
    if isinstance(value, bytes):
        return value.decode('utf-8', errors='replace')
    if hasattr(value, 'tolist'):
        return value.tolist()
    return value


def first_attribute(target, names):
    for name in names:
        if target is not None and name in target.attrs:
            return plain_value(target.attrs[name])
    return None


def hdf5_profile_metadata(hdf, values, options):
    configured = options.get('robotProfile') or os.environ.get('TELEOP_ROBOT_PROFILE') or ''
    detected = configured or first_attribute(hdf, ['robot_name', 'robot_type', 'embodiment', 'robot/model'])
    joint = values.get('master/joint_position')
    joint_count = int(np.asarray(joint).size) if joint is not None else None
    profile = resolve_robot_profile(detected or 'marvin', joint_count)
    name = profile.get('name') if profile else normalize_robot_name(detected) or 'unknown'
    master_target = hdf.get('master/joint_position')
    names = first_attribute(master_target, ['names', 'joint_names', 'motor_names'])
    if isinstance(names, str):
        try:
            names = json.loads(names) if names.strip().startswith('[') else [item.strip() for item in names.split(',') if item.strip()]
        except Exception:
            names = [item.strip() for item in names.split(',') if item.strip()]
    if not isinstance(names, (list, tuple)) or not names:
        names = profile.get('jointNames') if profile else [f'joint_{index}' for index in range(joint_count or 0)]
    if joint_count is None:
        joint_count = len(names)
    unit = first_attribute(master_target, ['unit', 'units', 'joint_unit']) or first_attribute(hdf, ['joint_unit', 'joint_units', 'unit'])
    if unit is not None:
        unit = str(plain_value(unit)).lower()
    lower = first_attribute(master_target, ['lower', 'lower_limits', 'min'])
    upper = first_attribute(master_target, ['upper', 'upper_limits', 'max'])
    calibration_keys = [key for key in hdf.attrs.keys() if re.search(r'calib|intrinsic|extrinsic|transform|tf_tree', str(key), re.I)]
    calibration_group = 'calibration' in hdf or 'sensors/calibration' in hdf
    camera_roles = options.get('cameraRoles') or (profile.get('cameraRoles') if profile else None)
    return {
        'name': name,
        'label': profile.get('label') if profile else name,
        'known': bool(profile),
        'jointCount': joint_count,
        'jointNames': list(names),
        'expectedJointCount': len(profile['jointNames']) if profile else None,
        'unit': unit,
        'lower': lower,
        'upper': upper,
        'cameraKeys': camera_keys(profile) if profile else None,
        'cameraRoles': camera_roles,
        'hasCalibration': bool(calibration_keys or calibration_group),
        'calibrationKeys': calibration_keys,
    }


def check_video(path, options):
    import av
    import numpy as np
    count = black = frozen = 0
    findings = []
    previous = previous_pts = None
    with av.open(str(path)) as container:
        if not container.streams.video:
            raise ValueError("没有视频轨道")
        stream = container.streams.video[0]
        fps = float(stream.average_rate) if stream.average_rate else None
        first = last = None
        for frame in container.decode(stream):
            time = float(frame.time) if frame.time is not None else None
            if time is not None:
                first = time if first is None else first
                last = time
                if previous_pts is not None and time <= previous_pts and len(findings) < 100:
                    findings.append({"code": "video_pts", "row": count, "time": time, "actual": time, "expected": f"> {previous_pts}", "message": "视频时间戳重复或逆序"})
                previous_pts = time
            pixels = frame.to_ndarray(format="gray")
            # These are review candidates, not proof the task failed.
            if float(np.mean(pixels)) <= options.get("blackMeanMax", 8):
                black += 1
            small = pixels[::max(1, pixels.shape[0] // 64), ::max(1, pixels.shape[1] // 64)].astype(float)
            if previous is not None and small.shape == previous.shape and float(np.mean(np.abs(small - previous))) <= options.get("freezeDifferenceMax", 0.15):
                frozen += 1
            previous = small
            count += 1
        duration = (last - first + 1 / fps) if first is not None and last is not None and fps else None
        if not count or not duration or duration <= 0:
            raise ValueError("视频无法解码出有效帧和时长")
        if black / count >= options.get("blackRatioMax", 0.95):
            findings.append({"code": "black_frames", "actual": black / count, "expected": f"< {options.get('blackRatioMax', 0.95)}", "message": "黑屏候选比例超过阈值，需人工查看"})
        if frozen / max(1, count - 1) >= options.get("freezeRatioMax", 0.98) and count >= 10:
            findings.append({"code": "frozen_frames", "actual": frozen / max(1, count - 1), "expected": f"< {options.get('freezeRatioMax', 0.98)}", "message": "静止或冻结候选比例超过阈值，需人工查看"})
        return {"status": "invalid" if findings else "verified", "decoder": "pyav", "frames": count, "width": stream.width, "height": stream.height, "fps": fps, "duration": duration, "blackFrames": black, "frozenFrames": frozen, "findings": findings, "issues": [item['message'] for item in findings]}


def hdf5_issue(code, message, severity='高', field=None, actual=None, expected=None):
    return {'code': code, 'severity': severity, 'message': message, 'field': field, 'actual': actual, 'expected': expected}


def decode_hdf5_image(value):
    import av
    import cv2
    import numpy as np
    array = np.asarray(value)
    if array.dtype == object:
        array = np.asarray(array.reshape(-1)[0])
    raw = array.reshape(-1).tobytes()
    if not raw:
        raise ValueError('图像缓冲区为空')
    with av.open(io.BytesIO(raw)) as container:
        if not container.streams.video:
            raise ValueError('图像缓冲区没有可解码视频流')
        stream = container.streams.video[0]
        frame = next(container.decode(stream))
        gray = frame.to_ndarray(format='gray')
        blur_variance = float(cv2.Laplacian(gray, cv2.CV_64F).var()) if gray.size else 0.0
        return {
            'codec': stream.codec_context.name,
            'pixFmt': stream.codec_context.pix_fmt,
            'width': int(frame.width),
            'height': int(frame.height),
            'mean': float(np.mean(gray)),
            'std': float(np.std(gray)),
            'zeroRatio': float(np.mean(gray == 0)),
            'nearBlackRatio': float(np.mean(gray < 8)),
            'overexposedRatio': float(np.mean(gray >= 250)),
            'blurVariance': blur_variance,
        }


def check_hdf5_images(hdf, group_name, names, kind, options, issues, metrics):
    import h5py
    import numpy as np
    group = hdf.get(group_name)
    available = set(group.keys()) if group is not None else set()
    missing = [name for name in names if name not in available]
    if missing:
        cameras = ', '.join(missing)
        issues.append(hdf5_issue('missing_images', f'{kind} 缺少相机：{cameras}', field=group_name, actual=sorted(available), expected=names))
    visual_mode = options.get('visualMode', 'full')
    maximum = max(1, int(options.get('maxImagesPerDataset', 200)))
    if visual_mode == 'fast': maximum = min(maximum, 20)
    elif visual_mode == 'standard': maximum = min(maximum, 100)
    inspect_images = options.get('inspectImages', True) is not False and visual_mode != 'sync'
    decoded = failures = 0
    skipped = 0
    dimensions = {}
    zero_ratios = []
    overexposed_ratios = []
    blur_variances = []
    min_width = int(options.get('minWidth', 640))
    min_height = int(options.get('minHeight', 480))
    black_max = float(options.get('blackMeanMax', 8))
    depth_max = float(options.get('depthZeroRatioMax', 0.8))
    for name in names:
        if name not in available:
            continue
        dataset = group[name]
        if not isinstance(dataset, h5py.Dataset):
            issues.append(hdf5_issue('image_dataset_type', f'{kind}/{name} 不是数据集', field=f'{group_name}/{name}'))
            continue
        flat_buffer = dataset.ndim == 1 and dataset.dtype == np.uint8
        frames = 1 if flat_buffer or dataset.ndim == 0 else dataset.shape[0]
        if not inspect_images:
            skipped += frames
            continue
        indexes = sample_indexes(frames, min(frames, maximum))
        skipped += frames - len(indexes)
        for index in indexes:
            try:
                value = dataset[()] if flat_buffer or dataset.ndim == 0 else dataset[index]
                stats = decode_hdf5_image(value)
                decoded += 1
                dimensions[name] = [stats['width'], stats['height']]
                width, height = stats['width'], stats['height']
                if width < min_width or height < min_height:
                    message = f'{kind}/{name} 分辨率 {width}x{height} 低于门禁'
                    issues.append(hdf5_issue('image_resolution', message, '中', f'{group_name}/{name}', [width, height], [min_width, min_height]))
                if kind == 'rgb' and stats['mean'] <= black_max:
                    message = f'{kind}/{name} 第 {index} 帧接近全黑'
                    issues.append(hdf5_issue('black_image', message, '中', f'{group_name}/{name}', stats['mean'], f'> {black_max}'))
                if kind == 'depth':
                    zero_ratios.append(stats['zeroRatio'])
                    if stats['zeroRatio'] > depth_max:
                        message = f'{kind}/{name} 第 {index} 帧零值比例过高'
                        issues.append(hdf5_issue('depth_invalid_ratio', message, '中', f'{group_name}/{name}', stats['zeroRatio'], f'<= {depth_max}'))
                if kind == 'rgb':
                    overexposed_ratios.append(stats['overexposedRatio'])
                    blur_variances.append(stats['blurVariance'])
                    overexposure_max = float(options.get('overexposureRatioMax', 0.5))
                    if stats['overexposedRatio'] > overexposure_max:
                        issues.append(hdf5_issue('overexposed_image', f'{kind}/{name} 第 {index} 帧过曝比例过高', '中', f'{group_name}/{name}', stats['overexposedRatio'], f'<= {overexposure_max}'))
                    blur_min = options.get('blurVarianceMin')
                    if blur_min is not None and stats['blurVariance'] < float(blur_min):
                        issues.append(hdf5_issue('blurred_image', f'{kind}/{name} 第 {index} 帧清晰度不足', '中', f'{group_name}/{name}', stats['blurVariance'], f'>= {float(blur_min)}'))
            except Exception as error:
                failures += 1
                issues.append(hdf5_issue('image_decode', f'{kind}/{name} 第 {index} 帧无法解码：{error}', field=f'{group_name}/{name}'))
    metrics[f'{kind}DecodedImages'] = decoded
    metrics[f'{kind}DecodeFailures'] = failures
    metrics[f'{kind}SkippedImages'] = skipped
    metrics[f'{kind}Dimensions'] = dimensions
    if zero_ratios:
        metrics['depthZeroRatioMax'] = max(zero_ratios)
    if overexposed_ratios:
        metrics['rgbOverexposureRatioMax'] = max(overexposed_ratios)
        metrics['rgbOverexposureRatioMean'] = sum(overexposed_ratios) / len(overexposed_ratios)
    if blur_variances:
        metrics['rgbBlurVarianceMin'] = min(blur_variances)
        metrics['rgbBlurVarianceMean'] = sum(blur_variances) / len(blur_variances)


def check_hdf5(path, options, expected_sha256=None):
    import h5py
    import numpy as np
    path = Path(path)
    issues, limitations, datasets = [], [], {}
    metrics = {'nonFiniteValues': 0, 'constantDatasets': [], 'optionalConstantDatasets': [], 'sampleCount': 0}
    source_bytes = path.read_bytes() if expected_sha256 else None
    source_sha256 = hashlib.sha256(source_bytes).hexdigest() if source_bytes is not None else None
    hash_issue = hdf5_issue('source_sha256', '源 HDF5 SHA-256 与导入清单不一致', field='sha256', actual=source_sha256, expected=expected_sha256) if expected_sha256 and source_sha256 != expected_sha256 else None
    try:
        handle = h5py.File(io.BytesIO(source_bytes) if source_bytes is not None else path, 'r')
    except Exception as error:
        issue = hdf5_issue('hdf5_open', f'HDF5 无法打开：{error}')
        return {'status': 'invalid', 'profile': HDF5_PROFILE, 'issues': [issue, *([hash_issue] if hash_issue else [])], 'limitations': [], 'metrics': metrics, 'datasets': {}, 'timestamps': [], 'sourceSha256': source_sha256}
    with handle as hdf:
        known = HDF5_REQUIRED + HDF5_OPTIONAL
        present = [name for name in known if name in hdf]
        if not present:
            limitation = '未识别到遥操 HDF5 所需数据集，未执行语义质检'
            return {'status': 'invalid' if hash_issue else 'not_supported', 'profile': None, 'issues': [hash_issue] if hash_issue else [], 'limitations': [limitation], 'metrics': metrics, 'datasets': {}, 'timestamps': [], 'sourceSha256': source_sha256}
        missing = [name for name in HDF5_REQUIRED if name not in hdf]
        if missing:
            missing_text = ', '.join(missing)
            issues.append(hdf5_issue('missing_dataset', f'缺少必需数据集：{missing_text}', field=missing))
        values = {}
        for name in known:
            if name not in hdf or not isinstance(hdf[name], h5py.Dataset):
                continue
            dataset = hdf[name]
            datasets[name] = {'shape': list(dataset.shape), 'dtype': str(dataset.dtype)}
            try:
                value = np.asarray(dataset[()])
                values[name] = value
                if name == 'timestamps':
                    continue
                if value.dtype.kind not in 'iuf':
                    issues.append(hdf5_issue('dataset_dtype', f'{name} 不是数值数据集', field=name, actual=str(value.dtype), expected='int/float'))
                    continue
                invalid = int(np.size(value) - np.count_nonzero(np.isfinite(value)))
                metrics['nonFiniteValues'] += invalid
                if invalid:
                    issues.append(hdf5_issue('non_finite', f'{name} 含 {invalid} 个 NaN 或 Inf', field=name, actual=invalid, expected=0))
                if value.size and np.all(value == 0):
                    metrics['constantDatasets'].append(name)
            except Exception as error:
                issues.append(hdf5_issue('dataset_read', f'{name} 读取失败：{error}', field=name))
        profile = hdf5_profile_metadata(hdf, values, options)
        master_joint = values.get('master/joint_position')
        puppet_joint = values.get('puppet/joint_position')
        observed_joint_count = int(np.asarray(master_joint).size) if master_joint is not None else None
        expected_joint_count = options.get('expectedJointCount') or profile.get('expectedJointCount')
        if expected_joint_count and observed_joint_count and int(expected_joint_count) != observed_joint_count:
            issues.append(hdf5_issue('joint_dimension_profile', f'关节数量 {observed_joint_count} 与机器人 Profile {profile.get("name")} 期望 {expected_joint_count} 不一致', field='master/joint_position', actual=observed_joint_count, expected=int(expected_joint_count)))
        if observed_joint_count and len(profile.get('jointNames') or []) != observed_joint_count:
            issues.append(hdf5_issue('joint_name_count', '关节名称数量与关节向量维度不一致', field='master/joint_position', actual=len(profile.get('jointNames') or []), expected=observed_joint_count))
        if not profile.get('unit'):
            limitations.append('缺少关节单位元数据（rad/deg 或 m/mm），物理限位和速度阈值只能记录，不能最终判定')
            if options.get('requireJointMetadata'):
                issues.append(hdf5_issue('joint_unit_missing', '机器人 Profile 要求关节单位，但源 HDF5 未声明', '高', field='master/joint_position'))
        if not profile.get('hasCalibration'):
            limitations.append('缺少 Base/Tool/Camera 标定或 TF 元数据，跨传感器空间一致性不能最终判定')
            if options.get('requireCalibration'):
                issues.append(hdf5_issue('calibration_missing', '机器人 Profile 要求标定信息，但源 HDF5 未提供', '高', field='calibration'))
        lower = np.asarray(profile.get('lower'), dtype=np.float64).reshape(-1) if profile.get('lower') is not None else None
        upper = np.asarray(profile.get('upper'), dtype=np.float64).reshape(-1) if profile.get('upper') is not None else None
        if lower is not None and upper is not None and master_joint is not None:
            collection = np.asarray(master_joint, dtype=np.float64).reshape(-1)
            if lower.size == collection.size and upper.size == collection.size:
                below = np.flatnonzero(collection < lower)
                above = np.flatnonzero(collection > upper)
                if below.size or above.size:
                    issues.append(hdf5_issue('joint_limit', '关节位置超出源数据声明的物理限位', field='master/joint_position', actual={'below': below.tolist()[:16], 'above': above.tolist()[:16]}, expected='lower <= position <= upper'))
            else:
                issues.append(hdf5_issue('joint_limit_dimension', '关节限位维度与关节向量不一致', field='master/joint_position', actual=[int(lower.size), int(upper.size)], expected=collection.size))
        if master_joint is not None and puppet_joint is not None:
            master_flat = np.asarray(master_joint, dtype=np.float32).reshape(-1)
            puppet_flat = np.asarray(puppet_joint, dtype=np.float32).reshape(-1)
            if master_flat.size == puppet_flat.size:
                metrics['actionStateAbsMean'] = float(np.mean(np.abs(master_flat - puppet_flat)))
                metrics['actionStateAbsMax'] = float(np.max(np.abs(master_flat - puppet_flat)))
        if 'master/joint_position' in values and 'puppet/joint_position' in values:
            master = values['master/joint_position']
            puppet = values['puppet/joint_position']
            if master.shape != puppet.shape:
                issues.append(hdf5_issue('joint_shape', '主从关节位置维度不一致', field='joint_position', actual=list(master.shape), expected=list(puppet.shape)))
        if 'master/eef' in values and 'puppet/eef' in values:
            master = values['master/eef']
            puppet = values['puppet/eef']
            if master.shape != puppet.shape:
                issues.append(hdf5_issue('eef_shape', '主从末端位姿维度不一致', field='eef', actual=list(master.shape), expected=list(puppet.shape)))
        timestamps = []
        if 'timestamps' in values:
            timestamps = [float(value) for value in np.asarray(values['timestamps']).reshape(-1).tolist()]
            metrics['sampleCount'] = len(timestamps)
            if not timestamps:
                issues.append(hdf5_issue('empty_timestamps', 'timestamps 没有有效记录', field='timestamps'))
            elif any(not math.isfinite(value) or value < 0 for value in timestamps):
                issues.append(hdf5_issue('invalid_timestamp', 'timestamps 含负数、NaN 或 Inf', field='timestamps', actual=timestamps[:10], expected='非负有限数'))
        optional_constant = [name for name in metrics['constantDatasets'] if name in HDF5_OPTIONAL]
        blocking_constant = [name for name in metrics['constantDatasets'] if name not in HDF5_OPTIONAL]
        metrics['optionalConstantDatasets'] = optional_constant
        if optional_constant:
            names = ', '.join(optional_constant)
            limitations.append(f'可选通道 {names} 在样本中未启用或恒为零，已按 teleop-hdf5-v1 配置标记为不适用')
        if blocking_constant:
            names = ', '.join(blocking_constant)
            message = f'检测到恒定数据集：{names}，需确认是否为未使用通道'
            issues.append(hdf5_issue('constant_dataset', message, '中', field=blocking_constant))
        rgb_cameras = profile.get('cameraKeys') or HDF5_RGB
        check_hdf5_images(hdf, 'observations/rgb_images', rgb_cameras, 'rgb', options, issues, metrics)
        check_hdf5_images(hdf, 'observations/depth_images', HDF5_DEPTH, 'depth', options, issues, metrics)
        if hash_issue:
            issues.append(hash_issue)
        if not list(hdf.attrs.keys()):
            limitations.append('HDF5 未提供关节单位、相机内参/外参或时间戳单位元数据，物理量和跨模态标定仅能记录，不能最终判定')
        high = any(item['severity'] == '高' for item in issues)
        status = 'invalid' if high else 'warning' if issues else 'verified'
        return {
            'status': status,
            'profile': HDF5_PROFILE,
            'issues': issues,
            'limitations': limitations,
            'metrics': metrics,
            'datasets': datasets,
            'robotProfile': profile,
            'timestamps': timestamps,
            'jointPositions': {
                'action': np.asarray(master_joint, dtype=np.float32).reshape(-1).tolist() if master_joint is not None else None,
                'state': np.asarray(puppet_joint, dtype=np.float32).reshape(-1).tolist() if puppet_joint is not None else None,
            },
            'sourceSha256': source_sha256,
        }


def sequence_joint_dynamics(reports, timestamps, options, issues, metrics, limitations):
    actions = [report.get('jointPositions', {}).get('action') for report in reports]
    states = [report.get('jointPositions', {}).get('state') for report in reports]
    if not actions or any(value is None for value in actions) or any(value is None for value in states):
        limitations.append('部分帧缺少主从关节向量，未执行跨帧速度、加速度和动作跟随检查')
        return {'available': False}
    if len(timestamps) != len(actions):
        limitations.append('时间戳数量与关节向量数量不一致，未执行跨帧动力学检查')
        return {'available': False}
    action = np.asarray(actions, dtype=np.float32)
    state = np.asarray(states, dtype=np.float32)
    if action.ndim != 2 or state.shape != action.shape or not action.shape[1]:
        limitations.append('主从关节向量维度不一致，未执行跨帧动力学检查')
        return {'available': False}
    error = np.abs(action - state)
    summary = {
        'available': True,
        'jointCount': int(action.shape[1]),
        'actionStateMae': float(np.mean(error)),
        'actionStateP95': float(np.percentile(error, 95)),
        'actionStateMax': float(np.max(error)),
        'velocityMax': None,
        'accelerationMax': None,
        'velocityOutliers': 0,
        'accelerationOutliers': 0,
    }
    action_mae_max = options.get('maxActionStateMae')
    if action_mae_max is not None and summary['actionStateMae'] > float(action_mae_max):
        issues.append(hdf5_issue('action_state_tracking', '主从动作跟随误差超过阈值', '中', field='master/puppet/joint_position', actual=summary['actionStateMae'], expected=f'<= {float(action_mae_max)}'))
    times = np.asarray(timestamps, dtype=np.float64) / 1000.0
    if action.shape[0] >= 2:
        delta_t = np.diff(times)
        valid = delta_t > 0
        if np.any(valid):
            velocities = np.diff(action, axis=0)[valid] / delta_t[valid, None]
            velocity_abs = np.abs(velocities)
            summary['velocityMax'] = float(np.max(velocity_abs))
            summary['velocityP95'] = float(np.percentile(velocity_abs, 95))
            velocity_limit = options.get('jointVelocityMax')
            if velocity_limit is not None:
                summary['velocityOutliers'] = int(np.count_nonzero(velocity_abs > float(velocity_limit)))
                if summary['velocityOutliers']:
                    issues.append(hdf5_issue('joint_velocity_spike', f'关节速度超过阈值 {summary["velocityOutliers"]} 个采样', '中', field='master/joint_position', actual=summary['velocityMax'], expected=f'<= {float(velocity_limit)}'))
            if action.shape[0] >= 3:
                accel_t = delta_t[1:][valid[1:]]
                accel = np.diff(velocities, axis=0)
                if accel_t.size == accel.shape[0]:
                    accel = accel / accel_t[:, None]
                    accel_abs = np.abs(accel)
                    summary['accelerationMax'] = float(np.max(accel_abs))
                    summary['accelerationP95'] = float(np.percentile(accel_abs, 95))
                    accel_limit = options.get('jointAccelerationMax')
                    if accel_limit is not None:
                        summary['accelerationOutliers'] = int(np.count_nonzero(accel_abs > float(accel_limit)))
                        if summary['accelerationOutliers']:
                            issues.append(hdf5_issue('joint_acceleration_spike', f'关节加速度超过阈值 {summary["accelerationOutliers"]} 个采样', '中', field='master/joint_position', actual=summary['accelerationMax'], expected=f'<= {float(accel_limit)}'))
    metrics.update({key: value for key, value in summary.items() if key not in ('available', 'jointCount')})
    return summary


def check_hdf5_sequence(members, options, asset_id=None, cache=None):
    reports = []
    timestamps = []
    issues = []
    limitations = []
    datasets = {}
    metrics = {
        'sampleCount': 0, 'fileCount': len(members), 'nonFiniteValues': 0,
        'constantDatasets': [], 'optionalConstantDatasets': [],
        'rgbDecodedImages': 0, 'rgbDecodeFailures': 0,
        'depthDecodedImages': 0, 'depthDecodeFailures': 0,
        'rgbSkippedImages': 0, 'depthSkippedImages': 0,
        'cacheHits': 0, 'cacheMisses': 0,
    }
    failed_files = []
    visual_mode = options.get('visualMode', 'full')
    if visual_mode == 'fast': image_limit = min(len(members), 20)
    elif visual_mode == 'standard': image_limit = min(len(members), max(20, min(100, math.ceil(len(members) * 0.1))))
    elif visual_mode == 'sync': image_limit = 0
    else: image_limit = len(members)
    image_indexes = set(sample_indexes(len(members), image_limit))
    for member_index, member in enumerate(members):
        inspect_images = member_index in image_indexes
        member_options = {**options, 'visualMode': visual_mode, 'inspectImages': inspect_images}
        expected_sha256 = str(member.get('sha256') or '').strip()
        cache_key = f'{expected_sha256}:{cache_signature(member_options, inspect_images)}' if cache and expected_sha256 else None
        report = cache.get(cache_key) if cache_key and member_metadata_matches(member) else None
        if report is not None:
            metrics['cacheHits'] += 1
        else:
            metrics['cacheMisses'] += 1
            report = check_hdf5(Path(member['path']), member_options, expected_sha256 or None)
            if cache_key and report.get('sourceSha256') == expected_sha256:
                cache.put(cache_key, report)
        reports.append(report)
        timestamps.extend(report.get('timestamps') or [])
        metrics['sampleCount'] += int(report.get('metrics', {}).get('sampleCount', 0))
        metrics['nonFiniteValues'] += int(report.get('metrics', {}).get('nonFiniteValues', 0))
        for key in ('rgbDecodedImages', 'rgbDecodeFailures', 'depthDecodedImages', 'depthDecodeFailures', 'rgbSkippedImages', 'depthSkippedImages'):
            metrics[key] += int(report.get('metrics', {}).get(key, 0))
        report_metrics = report.get('metrics', {})
        if report_metrics.get('rgbOverexposureRatioMax') is not None:
            metrics['rgbOverexposureRatioMax'] = max(float(metrics.get('rgbOverexposureRatioMax', 0)), float(report_metrics['rgbOverexposureRatioMax']))
        if report_metrics.get('rgbBlurVarianceMin') is not None:
            metrics['rgbBlurVarianceMin'] = min(float(metrics.get('rgbBlurVarianceMin', float('inf'))), float(report_metrics['rgbBlurVarianceMin']))
        metrics['constantDatasets'] = sorted(set(metrics['constantDatasets'] + report.get('metrics', {}).get('constantDatasets', [])))
        metrics['optionalConstantDatasets'] = sorted(set(metrics['optionalConstantDatasets'] + report.get('metrics', {}).get('optionalConstantDatasets', [])))
        datasets.update(report.get('datasets') or {})
        limitations.extend(report.get('limitations') or [])
        if report.get('status') in ('invalid', 'not_supported', 'warning'):
            failed_files.append({'relativePath': member.get('relativePath'), 'status': report.get('status')})
        for issue in report.get('issues') or []:
            issues.append({**issue, 'file': member.get('relativePath')})
        if (member_index + 1) % 25 == 0 or member_index + 1 == len(members):
            print('PROGRESS ' + json.dumps({'assetId': asset_id, 'completed': member_index + 1, 'total': len(members)}), file=sys.stderr, flush=True)

    profiles = [report.get('robotProfile') for report in reports if report.get('robotProfile')]
    profile_summary = {}
    if profiles:
        first_profile = profiles[0]
        signatures = {(profile.get('name'), profile.get('jointCount'), profile.get('unit')) for profile in profiles}
        if len(signatures) > 1:
            issues.append(hdf5_issue('profile_inconsistent', '同一 Episode 内机器人 Profile、关节数或单位声明不一致', '高', field='robotProfile', actual=sorted([list(item) for item in signatures], key=str), expected='所有帧保持一致'))
        expected_cameras = first_profile.get('cameraKeys')
        actual_cameras = sorted((reports[0].get('metrics', {}).get('rgbDimensions') or {}).keys())
        if expected_cameras and actual_cameras and set(expected_cameras) != set(actual_cameras):
            issues.append(hdf5_issue('camera_profile_mismatch', 'RGB 相机集合与机器人 Profile 不一致', '中', field='observations/rgb_images', actual=actual_cameras, expected=expected_cameras))
        dimensions = {}
        for report in reports:
            for camera, shape in (report.get('metrics', {}).get('rgbDimensions') or {}).items():
                dimensions.setdefault(camera, set()).add(tuple(shape))
        inconsistent_cameras = {camera: [list(shape) for shape in sorted(shapes)] for camera, shapes in dimensions.items() if len(shapes) > 1}
        if inconsistent_cameras:
            issues.append(hdf5_issue('camera_shape_variance', '同一 Episode 内相机分辨率发生变化', '中', field='observations/rgb_images', actual=inconsistent_cameras, expected='每路相机尺寸固定'))
        profile_summary = {
            'name': first_profile.get('name'), 'label': first_profile.get('label'), 'known': first_profile.get('known'),
            'jointCount': first_profile.get('jointCount'), 'jointNames': first_profile.get('jointNames'),
            'unitDeclared': bool(first_profile.get('unit')), 'calibrationDeclared': bool(first_profile.get('hasCalibration')),
            'metadataComplete': bool(first_profile.get('unit') and first_profile.get('hasCalibration')),
            'cameraDimensions': {camera: [list(shape) for shape in sorted(shapes)] for camera, shapes in dimensions.items()},
        }
    dynamics = sequence_joint_dynamics(reports, timestamps, options, issues, metrics, limitations)

    unique_issues = []
    seen = set()
    for issue in issues:
        key = (issue.get('code'), issue.get('field'), issue.get('message'))
        if key in seen:
            continue
        seen.add(key)
        unique_issues.append(issue)
        if len(unique_issues) >= 200:
            break
    sequence = {}
    if timestamps:
        deltas = [right - left for left, right in zip(timestamps, timestamps[1:])]
        positive = [value for value in deltas if value > 0]
        expected = (statistics.median(positive) if len(positive) >= 4 else min(positive)) if positive else None
        cadence_tolerance = float(options.get('cadenceToleranceMs', 10))
        cadence_deviations = [{'index': index, 'delta': value, 'deviation': abs(value - expected)} for index, value in enumerate(deltas) if value > 0 and expected and abs(value - expected) > cadence_tolerance]
        threshold = max(float(options.get('gapAbsoluteMs', 100)), expected * float(options.get('gapFactor', 2.5))) if expected else None
        gaps = [{'index': index, 'delta': value} for index, value in enumerate(deltas) if threshold and value > threshold]
        non_increasing = [{'index': index, 'delta': value} for index, value in enumerate(deltas) if value <= 0]
        if len(set(timestamps)) != len(timestamps):
            unique_issues.insert(0, hdf5_issue('duplicate_timestamp', '采集序列存在重复时间戳', field='timestamps', actual=len(timestamps) - len(set(timestamps)), expected=0))
        if non_increasing:
            unique_issues.insert(0, hdf5_issue('timestamp_order', f'采集序列存在 {len(non_increasing)} 个非递增时间戳间隔', field='timestamps', actual=non_increasing[:20], expected='> 0'))
        if cadence_deviations:
            unique_issues.insert(0, hdf5_issue('timestamp_cadence', f'采集序列有 {len(cadence_deviations)} 个帧间隔偏离目标 {expected}ms 超过 {cadence_tolerance}ms', field='timestamps', actual=cadence_deviations[:20], expected=f'{expected}±{cadence_tolerance}ms'))
        if gaps:
            unique_issues.insert(0, hdf5_issue('timestamp_gap', f'采集序列存在 {len(gaps)} 个时间缺口，最大 {max(item["delta"] for item in gaps)} ms', '中', field='timestamps', actual=len(gaps), expected=0))
        sequence = {
            'fileCount': len(timestamps), 'start': timestamps[0], 'end': timestamps[-1],
            'expectedIntervalMs': expected, 'observedFps': round(1000 / expected, 3) if expected else None,
            'cadenceToleranceMs': cadence_tolerance, 'cadenceDeviationCount': len(cadence_deviations), 'maxCadenceDeviationMs': max([item['deviation'] for item in cadence_deviations], default=0),
            'gapThresholdMs': threshold, 'gapCount': len(gaps), 'gapRatio': len(gaps) / max(1, len(deltas)),
            'maxGapMs': max([item['delta'] for item in gaps], default=0), 'gaps': gaps[:100],
        }
    recognized = [report for report in reports if report.get('status') != 'not_supported']
    if not recognized:
        status = 'not_supported'
    elif any(report.get('status') == 'invalid' for report in recognized) or any(item.get('severity') == '高' for item in unique_issues):
        status = 'invalid'
    elif unique_issues or any(report.get('status') == 'warning' for report in recognized):
        status = 'warning'
    else:
        status = 'verified'
    return {
        'status': status, 'profile': 'matching_cable_frames_v1',
        'issues': unique_issues, 'limitations': sorted(set(limitations)), 'metrics': metrics,
        'datasets': datasets, 'timestamps': timestamps, 'sequence': sequence,
        'robotProfileSummary': profile_summary, 'jointDynamics': dynamics,
        'imageSampling': {'mode': visual_mode, 'selectedFiles': len(image_indexes), 'totalFiles': len(members)},
        'failedFiles': failed_files[:100], 'failedFileCount': len(failed_files),
    }


def umi_issue(code, message, severity='高', field=None, actual=None, expected=None):
    return {'code': code, 'message': message, 'severity': severity, 'field': field, 'actual': actual, 'expected': expected}


def read_csv_rows(file_path):
    import csv
    with Path(file_path).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def numeric_series(rows, field):
    values = []
    for index, row in enumerate(rows):
        try:
            value = float(row[field])
        except (KeyError, TypeError, ValueError) as error:
            raise ValueError(f'Invalid numeric field {field} at row {index + 2}') from error
        if not math.isfinite(value):
            raise ValueError(f'Non-finite numeric field {field} at row {index + 2}')
        values.append(value)
    return values


def series_metrics(values):
    if not values:
        return {'count': 0, 'first': None, 'last': None, 'spanSeconds': 0, 'hz': None, 'maxGapMs': None, 'nonMonotonic': 0}
    gaps = [(right - left) / 1e6 for left, right in zip(values, values[1:])]
    span = (values[-1] - values[0]) / 1e9 if len(values) > 1 else 0
    return {
        'count': len(values), 'first': values[0], 'last': values[-1], 'spanSeconds': span,
        'hz': (len(values) - 1) / span if span > 0 else None,
        'maxGapMs': max(gaps, default=0), 'nonMonotonic': sum(value <= 0 for value in gaps),
    }


def check_umi_session(asset, options):
    import numpy as np
    required = asset.get('required') or {}
    issues, limitations = [], []
    for file_record in asset.get('files') or []:
        file_path = Path(file_record.get('path') or '')
        expected_sha256 = str(file_record.get('sha256') or '').strip()
        if not file_path.is_file():
            issues.append(umi_issue('missing_source_file', f'UMI 源文件不存在：{file_record.get("relativePath") or file_path.name}', field=file_record.get('relativePath')))
            continue
        if expected_sha256:
            actual_sha256 = hashlib.sha256(file_path.read_bytes()).hexdigest()
            if actual_sha256 != expected_sha256:
                issues.append(umi_issue('source_sha256', 'UMI 源文件 SHA-256 与导入清单不一致', field=file_record.get('relativePath'), actual=actual_sha256, expected=expected_sha256))
    missing = [role for role, file in required.items() if not Path(file).is_file()]
    if missing:
        raise ValueError(f'Missing required UMI files: {", ".join(missing)}')
    metadata = json.loads(Path(required['metadata']).read_text(encoding='utf-8'))
    ui = json.loads(Path(required['uiMetadata']).read_text(encoding='utf-8'))
    rgb_rows = read_csv_rows(required['rgbTimestamps'])
    vive_rows = read_csv_rows(required['vive'])
    clamp_rows = read_csv_rows(required['clamp'])
    rgb = numeric_series(rgb_rows, 'timestamp_ns')
    vive_time = numeric_series(vive_rows, 'timestamp_ns')
    clamp_time = numeric_series(clamp_rows, 'timestamp_ns')
    clamp_value = numeric_series(clamp_rows, 'value')
    quaternions = np.asarray([[float(row[key]) for key in ('qx', 'qy', 'qz', 'qw')] for row in vive_rows], dtype=np.float64)
    if not np.isfinite(quaternions).all():
        raise ValueError('VIVE quaternion contains NaN or Inf')
    quaternion_norm = np.linalg.norm(quaternions, axis=1)
    video = check_video(Path(required['video']), options.get('video', options))
    rgb_metrics = series_metrics(rgb)
    vive_metrics = series_metrics(vive_time)
    clamp_metrics = series_metrics(clamp_time)
    start_offset_ms = (vive_time[0] - rgb[0]) / 1e6
    end_offset_ms = (vive_time[-1] - rgb[-1]) / 1e6
    settings = options.get('umi', options)

    if str(ui.get('capture_status') or '') != 'completed':
        issues.append(umi_issue('capture_status', f'Capture did not complete: {ui.get("capture_status") or "unknown"}', field='capture_status', expected='completed'))
    if str(ui.get('quality_status') or '').lower() != 'pass':
        issues.append(umi_issue('source_quality', f'TeleUMI source quality status is {ui.get("quality_status") or "unknown"}', severity='中', field='quality_status', expected='pass'))
    if ui.get('can_process') is not True:
        limitations.append('TeleUMI source metadata reports can_process=false; source workflow meaning must be confirmed before training use.')
    if len(rgb_rows) != video.get('frames'):
        issues.append(umi_issue('camera_frame_count', 'RGB timestamp rows do not match decoded video frames', field='RGB_Images/timestamps.csv', actual=len(rgb_rows), expected=video.get('frames')))
    if rgb_metrics['nonMonotonic']:
        issues.append(umi_issue('camera_timestamp_order', 'RGB timestamps are not strictly increasing', field='RGB_Images/timestamps.csv', actual=rgb_metrics['nonMonotonic'], expected=0))
    if vive_metrics['nonMonotonic']:
        issues.append(umi_issue('vive_timestamp_order', 'VIVE timestamps are not strictly increasing', field='vut_raw.csv', actual=vive_metrics['nonMonotonic'], expected=0))
    if clamp_metrics['nonMonotonic']:
        issues.append(umi_issue('clamp_timestamp_order', 'Clamp timestamps are not strictly increasing', field='clamp_timebase.csv', actual=clamp_metrics['nonMonotonic'], expected=0))
    if not (float(settings.get('minCameraFps', 35)) <= float(rgb_metrics['hz'] or 0) <= float(settings.get('maxCameraFps', 45))):
        issues.append(umi_issue('camera_fps', 'RGB camera FPS is outside the accepted range', field='RGB_Images/timestamps.csv', actual=rgb_metrics['hz'], expected=[settings.get('minCameraFps', 35), settings.get('maxCameraFps', 45)]))
    if not (float(settings.get('minViveHz', 80)) <= float(vive_metrics['hz'] or 0) <= float(settings.get('maxViveHz', 150))):
        issues.append(umi_issue('vive_frequency', 'VIVE sample frequency is outside the accepted range', severity='中', field='vut_raw.csv', actual=vive_metrics['hz'], expected=[settings.get('minViveHz', 80), settings.get('maxViveHz', 150)]))
    if float(vive_metrics['maxGapMs'] or 0) > float(settings.get('maxViveGapMs', 70)):
        issues.append(umi_issue('vive_gap', 'VIVE contains a timestamp gap above the threshold', severity='中', field='vut_raw.csv', actual=vive_metrics['maxGapMs'], expected=f'<= {settings.get("maxViveGapMs", 70)} ms'))
    if not (float(settings.get('minClampHz', 50)) <= float(clamp_metrics['hz'] or 0) <= float(settings.get('maxClampHz', 70))):
        issues.append(umi_issue('clamp_frequency', 'Gripper sample frequency is outside the accepted range', severity='中', field='clamp_timebase.csv', actual=clamp_metrics['hz'], expected=[settings.get('minClampHz', 50), settings.get('maxClampHz', 70)]))
    if float(clamp_metrics['maxGapMs'] or 0) > float(settings.get('maxClampGapMs', 50)):
        issues.append(umi_issue('clamp_gap', 'Gripper contains a timestamp gap above the threshold', severity='中', field='clamp_timebase.csv', actual=clamp_metrics['maxGapMs'], expected=f'<= {settings.get("maxClampGapMs", 50)} ms'))
    if float(quaternion_norm.min()) < float(settings.get('minQuaternionNorm', 0.98)) or float(quaternion_norm.max()) > float(settings.get('maxQuaternionNorm', 1.02)):
        issues.append(umi_issue('quaternion_norm', 'VIVE quaternion norm is outside tolerance', field='vut_raw.csv', actual=[float(quaternion_norm.min()), float(quaternion_norm.max())], expected=[settings.get('minQuaternionNorm', 0.98), settings.get('maxQuaternionNorm', 1.02)]))
    if min(clamp_value) < float(settings.get('minClampValue', 0)) or max(clamp_value) > float(settings.get('maxClampValue', 100)):
        issues.append(umi_issue('clamp_range', 'Gripper values are outside 0..100', field='clamp_timebase.csv', actual=[min(clamp_value), max(clamp_value)], expected=[settings.get('minClampValue', 0), settings.get('maxClampValue', 100)]))
    if abs(start_offset_ms) > float(settings.get('maxStartOffsetMs', 100)):
        issues.append(umi_issue('sync_start', 'RGB and VIVE start times are not synchronized', field='timestamps', actual=start_offset_ms, expected=f'<= {settings.get("maxStartOffsetMs", 100)} ms'))
    if abs(end_offset_ms) > float(settings.get('maxEndOffsetMs', 100)):
        issues.append(umi_issue('sync_end', 'RGB and VIVE end times are not synchronized', field='timestamps', actual=end_offset_ms, expected=f'<= {settings.get("maxEndOffsetMs", 100)} ms'))
    if video.get('status') == 'invalid':
        issues.extend(umi_issue(f'video_{item.get("code", "invalid")}', item.get('message', 'Video check failed')) for item in video.get('findings', []))

    status = 'invalid' if any(item.get('severity') == '高' for item in issues) else 'warning' if issues else 'verified'
    metrics = {
        'cameraFrames': rgb_metrics['count'], 'cameraFps': rgb_metrics['hz'], 'cameraSpanSeconds': rgb_metrics['spanSeconds'], 'cameraMaxGapMs': rgb_metrics['maxGapMs'],
        'viveSamples': vive_metrics['count'], 'viveHz': vive_metrics['hz'], 'viveMaxGapMs': vive_metrics['maxGapMs'],
        'clampSamples': clamp_metrics['count'], 'clampHz': clamp_metrics['hz'], 'clampMaxGapMs': clamp_metrics['maxGapMs'],
        'quaternionNormMin': float(quaternion_norm.min()), 'quaternionNormMax': float(quaternion_norm.max()),
        'clampMin': min(clamp_value), 'clampMax': max(clamp_value), 'video': video,
    }
    return {
        'status': status, 'profile': 'umi-session-v1', 'sessionId': asset.get('sessionId'),
        'taskName': asset.get('taskName'), 'issues': issues, 'limitations': limitations, 'metrics': metrics,
        'sync': {'startOffsetMs': start_offset_ms, 'endOffsetMs': end_offset_ms}, 'sourceQualityStatus': ui.get('quality_status'), 'canProcess': ui.get('can_process'),
    }


def enrich_hdf5_sequences(assets, reports, options):
    groups = {}
    for asset in assets:
        if asset.get('members'):
            continue
        report = reports.get(asset['id'], {}).get('hdf5')
        if not report or report.get('status') == 'not_supported' or not report.get('timestamps'):
            continue
        relative = Path(asset['relativePath'])
        key = f'{asset.get("bundleId") or "bundle"}:{relative.parent.as_posix()}'
        groups.setdefault(key, {'bundleId': asset.get('bundleId'), 'directory': relative.parent.as_posix(), 'items': []})
        groups[key]['items'].append({'assetId': asset['id'], 'relativePath': asset['relativePath'], 'timestamp': report['timestamps'][0]})
    for key, group in groups.items():
        group['items'].sort(key=lambda item: item['timestamp'])
        timestamps = [item['timestamp'] for item in group['items']]
        deltas = [right - left for left, right in zip(timestamps, timestamps[1:])]
        positive = [value for value in deltas if value > 0]
        expected = (statistics.median(positive) if len(positive) >= 4 else min(positive)) if positive else None
        threshold = max(float(options.get('gapAbsoluteMs', 100)), expected * float(options.get('gapFactor', 2.5))) if expected else None
        gaps = [{'from': group['items'][index]['relativePath'], 'to': group['items'][index + 1]['relativePath'], 'delta': value} for index, value in enumerate(deltas) if threshold and value > threshold]
        sequence_issues = []
        if len(set(timestamps)) != len(timestamps):
            sequence_issues.append(hdf5_issue('duplicate_timestamp', '采集序列存在重复时间戳', field='timestamps', actual=len(timestamps) - len(set(timestamps)), expected=0))
        if gaps:
            maximum = max(item['delta'] for item in gaps)
            sequence_issues.append(hdf5_issue('timestamp_gap', f'采集序列存在 {len(gaps)} 个时间缺口，最大 {maximum} ms', '中', field='timestamps', actual=len(gaps), expected=0))
        summary = {
            'key': key,
            'bundleId': group.get('bundleId'),
            'directory': group['directory'],
            'fileCount': len(timestamps),
            'start': timestamps[0],
            'end': timestamps[-1],
            'expectedIntervalMs': expected,
            'observedFps': round(1000 / expected, 3) if expected else None,
            'gapThresholdMs': threshold,
            'gapCount': len(gaps),
            'gapRatio': len(gaps) / max(1, len(deltas)),
            'maxGapMs': max([item['delta'] for item in gaps], default=0),
            'gaps': gaps[:100],
            'issues': sequence_issues,
        }
        for item in group['items']:
            reports[item['assetId']]['hdf5']['sequence'] = summary


def inspect(manifest, cache=None):
    assets, options = manifest['assets'], manifest.get('settings', {})
    info = {}
    for asset in assets:
        if asset.get('role') == 'meta' and Path(asset['relativePath']).name == 'info.json':
            try:
                info[asset.get('bundleId')] = json.loads(Path(asset['path']).read_text(encoding='utf-8-sig'))
            except Exception:
                pass  # The corresponding metadata result below records the parse failure.
    results = []
    for asset in assets:
        result = {"id": asset['id'], "relativePath": asset['relativePath']}
        try:
            path = Path(asset['path'])
            extension = Path(asset['relativePath']).suffix.lower()
            metadata = info.get(asset.get('bundleId'), {})
            if asset.get('umi'):
                result['umi'] = check_umi_session(asset['umi'], options)
                result['structure'] = {
                    'status': 'not_supported' if result['umi']['status'] == 'not_supported' else 'verified',
                    'profile': result['umi'].get('profile'), 'recordCount': result['umi'].get('metrics', {}).get('cameraFrames', 0),
                    'issues': [item['message'] for item in result['umi'].get('issues', [])],
                }
            elif asset.get('role') == 'trajectory' and asset.get('members'):
                result['hdf5'] = check_hdf5_sequence(asset['members'], options.get('hdf5', options), asset.get('id'), cache)
                structure_status = 'not_supported' if result['hdf5']['status'] == 'not_supported' else 'verified'
                result['structure'] = {'status': structure_status, 'profile': result['hdf5'].get('profile'), 'recordCount': result['hdf5']['metrics'].get('sampleCount', 0), 'issues': [item['message'] for item in result['hdf5'].get('issues', [])]}
            elif asset.get('role') == 'trajectory' and extension in ('.h5', '.hdf5'):
                result['hdf5'] = check_hdf5(path, options.get('hdf5', options))
                structure_status = 'not_supported' if result['hdf5']['status'] == 'not_supported' else 'verified'
                result['structure'] = {'status': structure_status, 'profile': result['hdf5'].get('profile'), 'recordCount': result['hdf5']['metrics'].get('sampleCount', 0), 'issues': [item['message'] for item in result['hdf5'].get('issues', [])]}
            elif asset.get('role') == 'trajectory' and extension == '.parquet':
                result['schema'] = check_file(path, metadata.get('features'), metadata.get('fps'))
            elif extension in ('.mp4', '.mov', '.webm', '.avi'):
                result['media'] = check_video(path, options)
            elif extension in ('.json', '.jsonl'):
                fields, count = set(), 0
                with path.open(encoding='utf-8-sig') as stream:
                    if extension == '.jsonl':
                        for line in stream:
                            if not line.strip(): continue
                            value = json.loads(line)
                            if not isinstance(value, dict): raise ValueError('JSONL 每行必须是对象')
                            fields.update(value.keys())
                            count += 1
                        if not count: raise ValueError('JSONL 没有记录')
                    else:
                        value = json.load(stream)
                        if not isinstance(value, (dict, list)): raise ValueError('JSON 根节点必须是对象或数组')
                        count = len(value) if isinstance(value, list) else 1
                        for record in value if isinstance(value, list) else [value]:
                            if isinstance(record, dict): fields.update(record.keys())
                result['structure'] = {"status": "verified", "fields": sorted(fields), "recordCount": count}
            else:
                result['structure'] = {"status": "not_supported", "issues": ["该格式没有配置完整解析器，需接入解析器后复检"]}
        except Exception as error:
            result['error'] = str(error)
        results.append(result)
    # Match by declared bundle, Episode stem and view; never assume a camera count.
    by_id = {item['id']: item for item in results}
    enrich_hdf5_sequences(assets, by_id, options.get('hdf5', options))
    for asset in assets:
        report = by_id[asset['id']]
        if 'media' not in report: continue
        metadata = info.get(asset.get('bundleId'), {})
        matches = [other for other in assets if other.get('bundleId') == asset.get('bundleId') and other.get('role') == 'trajectory' and Path(other['relativePath']).stem == Path(asset['relativePath']).stem]
        if len(matches) != 1: continue
        trajectory = by_id[matches[0]['id']].get('schema', {})
        fps = metadata.get('fps')
        if isinstance(fps, (int, float)) and fps > 0 and trajectory.get('rowCount'):
            actual, expected = report['media']['duration'], trajectory['rowCount'] / fps
            tolerance = max(options.get('durationToleranceSeconds', 0.1), 2 / fps)
            if abs(actual - expected) > tolerance:
                report['media']['findings'].append({"code": "duration_alignment", "actual": actual, "expected": expected, "tolerance": tolerance, "message": "视频与轨迹时长偏差超过阈值"})
                report['media']['issues'].append("视频与轨迹时长偏差超过阈值")
                report['media']['status'] = 'invalid'
    return {"ok": True, "engine": "production-evidence-v1", "files": results}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--manifest', required=True)
    parser.add_argument('--cache', required=False)
    args = parser.parse_args()
    cache = None
    try:
        cache = EvidenceCache(args.cache) if args.cache else None
        print(json.dumps(inspect(json.loads(Path(args.manifest).read_text(encoding='utf-8')), cache), ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=True))
        raise SystemExit(1)
    finally:
        if cache: cache.close()
