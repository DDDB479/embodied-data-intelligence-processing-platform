"""Read-only, server-side evidence checks; never rewrites source data."""
import argparse
import hashlib
import io
import json
import math
import os
import statistics
import sys
from pathlib import Path
from channel_semantics import align_quaternion_signs
from custom_rules import evaluate_custom_rules
from lerobot_schema_check import check_file
from physics_qc import analyze_episode_physics, calibrate_cohort_servo_lag
from robot_profiles import ROBOT_PROFILES, camera_keys, normalize_robot_name, resolve_robot_profile
from visual_qc import compute_frame_visual_metrics, evaluate_visual_sequence

CACHE_FORMAT = 'production-evidence-v5'
HDF5_IN_MEMORY_MAX_BYTES = 32 * 1024 * 1024
TIMESTAMPS_FULL_LIMIT = 256


def _compute_tool_fingerprint():
    digest = hashlib.sha256()
    tool_dir = Path(__file__).parent
    for name in ('production_check.py', 'lerobot_schema_check.py', 'channel_semantics.py', 'physics_qc.py', 'visual_qc.py', 'custom_rules.py', 'robot_profiles.py'):
        target = tool_dir / name
        if target.is_file():
            digest.update(name.encode('utf-8'))
            digest.update(target.read_bytes())
    return digest.hexdigest()


def sample_indexes(total, limit):
    """Deterministically pick evenly spaced frame indices including endpoints."""
    total = max(0, int(total))
    limit = max(0, int(limit))
    if limit <= 0 or total <= 0:
        return []
    if limit >= total:
        return list(range(total))
    if limit == 1:
        return [0]
    step = (total - 1) / (limit - 1)
    picks = sorted({min(total - 1, max(0, int(round(i * step)))) for i in range(limit)})
    return picks


def resolve_visual_mode(options):
    if not isinstance(options, dict):
        return 'full'
    raw = str(options.get('visualMode') or (options.get('hdf5') or {}).get('visualMode') or 'full').strip().lower()
    return raw if raw in ('full', 'standard', 'fast', 'sync') else 'full'


def image_sample_limit(total, visual_mode):
    if visual_mode == 'sync':
        return 0
    if visual_mode == 'fast':
        return min(total, 20)
    if visual_mode == 'standard':
        return min(total, max(20, min(100, math.ceil(total * 0.1))))
    return total


TOOL_FINGERPRINT = _compute_tool_fingerprint()


def stream_sha256(path, chunk_size=1024 * 1024):
    """Hash a file without loading it into memory; keeps large HDF5/MP4 runs flat."""
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(chunk_size), b''):
            digest.update(block)
    return digest.hexdigest()


def _cache_key(options, file_sha256, scope='', expected_sha256=None):
    payload = ':'.join([CACHE_FORMAT, TOOL_FINGERPRINT, scope, str(expected_sha256 or ''), json.dumps(options, sort_keys=True, ensure_ascii=True, default=str), file_sha256])
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def _meta_cache_key(options, file_path, file_size, mtime_ns, scope='', expected_sha256=None):
    payload = ':'.join([
        CACHE_FORMAT, TOOL_FINGERPRINT, 'meta:' + scope,
        str(Path(file_path).resolve()), str(int(file_size)), str(int(mtime_ns)),
        str(expected_sha256 or ''), json.dumps(options, sort_keys=True, ensure_ascii=True, default=str),
    ])
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def _cache_read(cache_dir, key):
    if not cache_dir:
        return None
    target = Path(cache_dir) / key[:2] / f'{key}.json'
    try:
        return json.loads(target.read_text(encoding='utf-8'))
    except Exception:
        return None


def _cache_write(cache_dir, key, report):
    if not cache_dir:
        return
    try:
        target = Path(cache_dir) / key[:2] / f'{key}.json'
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix('.tmp')
        temporary.write_text(json.dumps(report, ensure_ascii=True), encoding='utf-8')
        os.replace(temporary, target)
    except Exception:
        pass


def cached_check(cache_dir, options, file_sha256, compute, scope='', expected_sha256=None):
    """Reuse a report only when tool code, settings and file content are identical."""
    key = _cache_key(options, file_sha256, scope, expected_sha256) if cache_dir and file_sha256 else None
    hit = _cache_read(cache_dir, key) if key else None
    if hit is not None:
        return hit
    report = compute()
    if key:
        _cache_write(cache_dir, key, report)
    return report


HDF5_PROFILE = 'teleop-hdf5-v1'
HDF5_REQUIRED = ['timestamps', 'master/joint_position', 'master/eef', 'puppet/joint_position', 'puppet/eef', 'puppet/joint_effort']
HDF5_OPTIONAL = ['puppet/6f']
HDF5_RGB = ['camera_0', 'camera_1', 'camera_2', 'camera_3']
HDF5_DEPTH = ['camera_1', 'camera_2']


def check_video(path, options):
    import av
    import numpy as np
    count = black = frozen = 0
    findings = []
    previous = previous_pts = None
    visual_samples = []
    visual_opts = options.get('visual', options) if isinstance(options, dict) else {}
    visual_profile = str(visual_opts.get('profile') or 'balanced')
    max_visual_samples = max(12, int(visual_opts.get('maxVisualSamples', 60)))
    with av.open(str(path)) as container:
        if not container.streams.video:
            raise ValueError("没有视频轨道")
        stream = container.streams.video[0]
        fps = float(stream.average_rate) if stream.average_rate else None
        visual_stride = max(1, int(round((fps or 30.0) / 2.0)))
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
            if count % visual_stride == 0:
                visual_samples.append((count, compute_frame_visual_metrics(pixels)))
                if len(visual_samples) >= max_visual_samples * 2:
                    visual_samples = visual_samples[::2]
                    visual_stride *= 2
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
        visual = evaluate_visual_sequence(visual_samples, camera_name=Path(path).stem, fps=fps or 30.0, profile=visual_profile)
        return {"status": "invalid" if findings else "verified", "decoder": "pyav", "frames": count, "width": stream.width, "height": stream.height, "fps": fps, "duration": duration, "blackFrames": black, "frozenFrames": frozen, "findings": findings, "issues": [item['message'] for item in findings], "visual": visual}


def hdf5_issue(code, message, severity='高', field=None, actual=None, expected=None):
    return {'code': code, 'severity': severity, 'message': message, 'field': field, 'actual': actual, 'expected': expected}


def decode_hdf5_image(value):
    import av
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
        visual = compute_frame_visual_metrics(gray)
        return {
            'codec': stream.codec_context.name,
            'pixFmt': stream.codec_context.pix_fmt,
            'width': int(frame.width),
            'height': int(frame.height),
            'mean': float(np.mean(gray)),
            'std': float(np.std(gray)),
            'zeroRatio': float(np.mean(gray == 0)),
            'nearBlackRatio': float(np.mean(gray < 8)),
            'visual': visual,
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
    visual_mode = resolve_visual_mode(options)
    maximum = max(1, int(options.get('maxImagesPerDataset', 200)))
    if visual_mode == 'fast':
        maximum = min(maximum, 20)
    elif visual_mode == 'standard':
        maximum = min(maximum, 100)
    inspect_images = options.get('inspectImages', True) is not False and visual_mode != 'sync'
    decoded = failures = skipped = 0
    dimensions = {}
    zero_ratios = []
    rgb_visual = {}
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
            skipped += min(frames, maximum)
            continue
        for index in range(min(frames, maximum)):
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
                if kind == 'rgb' and index == 0 and stats.get('visual'):
                    rgb_visual[name] = stats['visual']
                if kind == 'depth':
                    zero_ratios.append(stats['zeroRatio'])
                    if stats['zeroRatio'] > depth_max:
                        message = f'{kind}/{name} 第 {index} 帧零值比例过高'
                        issues.append(hdf5_issue('depth_invalid_ratio', message, '中', f'{group_name}/{name}', stats['zeroRatio'], f'<= {depth_max}'))
            except Exception as error:
                failures += 1
                issues.append(hdf5_issue('image_decode', f'{kind}/{name} 第 {index} 帧无法解码：{error}', field=f'{group_name}/{name}'))
    metrics[f'{kind}DecodedImages'] = decoded
    metrics[f'{kind}DecodeFailures'] = failures
    metrics[f'{kind}SkippedImages'] = skipped
    metrics[f'{kind}Dimensions'] = dimensions
    if rgb_visual:
        metrics['_rgbVisual'] = rgb_visual
    if zero_ratios:
        metrics['depthZeroRatioMax'] = max(zero_ratios)


def check_hdf5(path, options, expected_sha256=None, actual_sha256=None, raw_bytes=None):
    import h5py
    import numpy as np
    path = Path(path)
    issues, limitations, datasets = [], [], {}
    metrics = {'nonFiniteValues': 0, 'constantDatasets': [], 'optionalConstantDatasets': [], 'sampleCount': 0}
    if actual_sha256 is not None:
        source_sha256 = actual_sha256
    elif raw_bytes is not None:
        source_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    elif expected_sha256:
        source_sha256 = stream_sha256(path)
    else:
        source_sha256 = None
    hash_issue = hdf5_issue('source_sha256', '源 HDF5 SHA-256 与导入清单不一致', field='sha256', actual=source_sha256, expected=expected_sha256) if expected_sha256 and source_sha256 != expected_sha256 else None
    try:
        handle = h5py.File(io.BytesIO(raw_bytes), 'r') if raw_bytes is not None else h5py.File(str(path), 'r')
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
        check_hdf5_images(hdf, 'observations/rgb_images', HDF5_RGB, 'rgb', options, issues, metrics)
        check_hdf5_images(hdf, 'observations/depth_images', HDF5_DEPTH, 'depth', options, issues, metrics)
        if hash_issue:
            issues.append(hash_issue)
        if not list(hdf.attrs.keys()):
            limitations.append('HDF5 未提供关节单位、相机内参/外参或时间戳单位元数据，物理量和跨模态标定仅能记录，不能最终判定')
        high = any(item['severity'] == '高' for item in issues)
        status = 'invalid' if high else 'warning' if issues else 'verified'
        frame_vectors = None
        physics = None
        if 'puppet/joint_position' in values and 'master/joint_position' in values:
            s_vec = np.asarray(values['puppet/joint_position'], dtype=np.float64)
            a_vec = np.asarray(values['master/joint_position'], dtype=np.float64)
            if s_vec.ndim == 1 and a_vec.ndim == 1 and s_vec.shape == a_vec.shape and bool(np.isfinite(s_vec).all()) and bool(np.isfinite(a_vec).all()):
                frame_vectors = {'state': s_vec.tolist(), 'action': a_vec.tolist()}
            elif s_vec.ndim == 2 and a_vec.ndim == 2 and s_vec.shape == a_vec.shape and s_vec.shape[0] >= 3 and bool(np.isfinite(s_vec).all()) and bool(np.isfinite(a_vec).all()):
                inferred_fps = 30.0
                if len(timestamps) >= 2:
                    deltas = [r - l for l, r in zip(timestamps, timestamps[1:]) if r > l]
                    if deltas:
                        med_dt = float(statistics.median(deltas))
                        if med_dt > 0:
                            inferred_fps = (1000.0 / med_dt) if med_dt > 2.0 else (1.0 / med_dt)
                physics = analyze_episode_physics(s_vec, a_vec, inferred_fps, options=options.get('physics', options) if isinstance(options, dict) else {})
                for p_issue in physics.get('issues') or []:
                    if p_issue.get('severity') == '高':
                        issues.append(p_issue)
                high = any(item['severity'] == '高' for item in issues)
                status = 'invalid' if high else 'warning' if issues else 'verified'
        return {
            'status': status,
            'profile': HDF5_PROFILE,
            'issues': issues,
            'limitations': limitations,
            'metrics': metrics,
            'datasets': datasets,
            'timestamps': timestamps,
            'physics': physics,
            'sourceSha256': source_sha256,
            '_frameVectors': frame_vectors,
        }


def _strip_internal_hdf5(report):
    if not isinstance(report, dict):
        return report
    cleaned = {key: value for key, value in report.items() if not str(key).startswith('_')}
    if isinstance(cleaned.get('metrics'), dict):
        cleaned['metrics'] = {key: value for key, value in cleaned['metrics'].items() if not str(key).startswith('_')}
    return cleaned


def aggregate_hdf5_members(members, reports, options, asset_id=None):
    timestamps = []
    issues = []
    limitations = []
    datasets = {}
    metrics = {
        'sampleCount': 0, 'fileCount': len(members), 'nonFiniteValues': 0,
        'constantDatasets': [], 'optionalConstantDatasets': [],
        'rgbDecodedImages': 0, 'rgbDecodeFailures': 0, 'rgbSkippedImages': 0,
        'depthDecodedImages': 0, 'depthDecodeFailures': 0, 'depthSkippedImages': 0,
    }
    failed_files = []
    state_rows = []
    action_rows = []
    camera_visual_samples = {}
    camera_dim_history = {}
    decoded_member_count = 0
    for member_index, member in enumerate(members):
        report = reports[member_index]
        timestamps.extend(report.get('timestamps') or [])
        rep_metrics = report.get('metrics') or {}
        metrics['sampleCount'] += int(rep_metrics.get('sampleCount', 0))
        metrics['nonFiniteValues'] += int(rep_metrics.get('nonFiniteValues', 0))
        for key in ('rgbDecodedImages', 'rgbDecodeFailures', 'rgbSkippedImages', 'depthDecodedImages', 'depthDecodeFailures', 'depthSkippedImages'):
            metrics[key] += int(rep_metrics.get(key, 0))
        if int(rep_metrics.get('rgbDecodedImages', 0)) > 0 or int(rep_metrics.get('depthDecodedImages', 0)) > 0:
            decoded_member_count += 1
        for kind_key in ('rgbDimensions', 'depthDimensions'):
            dims = rep_metrics.get(kind_key) or {}
            for cam_name, size_pair in dims.items():
                if isinstance(size_pair, (list, tuple)) and len(size_pair) == 2:
                    camera_dim_history.setdefault(f'{kind_key}:{cam_name}', set()).add(tuple(size_pair))
        metrics['constantDatasets'] = sorted(set(metrics['constantDatasets'] + rep_metrics.get('constantDatasets', [])))
        metrics['optionalConstantDatasets'] = sorted(set(metrics['optionalConstantDatasets'] + rep_metrics.get('optionalConstantDatasets', [])))
        datasets.update(report.get('datasets') or {})
        limitations.extend(report.get('limitations') or [])
        frame_vecs = report.get('_frameVectors')
        if isinstance(frame_vecs, dict) and frame_vecs.get('state') and frame_vecs.get('action'):
            state_rows.append(frame_vecs['state'])
            action_rows.append(frame_vecs['action'])
        rgb_vis = rep_metrics.get('_rgbVisual') or {}
        for cam_name, cam_metrics in rgb_vis.items():
            camera_visual_samples.setdefault(cam_name, []).append((member_index, cam_metrics))
        if report.get('status') in ('invalid', 'not_supported', 'warning'):
            failed_files.append({'relativePath': member.get('relativePath'), 'status': report.get('status')})
        for issue in report.get('issues') or []:
            issues.append({**issue, 'file': member.get('relativePath')})

    for cam_key, seen_sizes in sorted(camera_dim_history.items()):
        if len(seen_sizes) > 1:
            issues.append(hdf5_issue('camera_resolution_drift', f'{cam_key} 跨帧分辨率发生变化：{sorted(seen_sizes)}', '中', field=cam_key, actual=[list(s) for s in sorted(seen_sizes)], expected='单 Episode 内分辨率恒定'))

    unique_issues = []
    seen = set()
    for issue in issues:
        raw_field = issue.get('field')
        field_key = tuple(raw_field) if isinstance(raw_field, list) else str(raw_field)
        key = (issue.get('code'), field_key, issue.get('message'))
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
    requested_robot = None
    if isinstance(options, dict):
        requested_robot = (options.get('physics') or {}).get('robotProfile') if isinstance(options.get('physics'), dict) else options.get('robotProfile')
        if requested_robot == 'auto':
            requested_robot = None
    joint_dim = len(state_rows[0]) if state_rows else None
    resolved_profile = resolve_robot_profile(requested_robot, joint_dim)
    robot_profile_summary = None
    profile_joint_names = None
    if resolved_profile:
        expected_joints = len(resolved_profile['jointNames'])
        robot_profile_summary = {
            'name': resolved_profile['name'],
            'label': resolved_profile['label'],
            'expectedJointCount': expected_joints,
            'actualJointCount': joint_dim,
            'jointNames': resolved_profile['jointNames'],
            'cameraRoles': resolved_profile.get('cameraRoles') or {},
        }
        if joint_dim == expected_joints:
            profile_joint_names = list(resolved_profile['jointNames'])
        if requested_robot and joint_dim is not None and joint_dim != expected_joints:
            unique_issues.insert(0, hdf5_issue('robot_profile_joint_mismatch', f'机器人配置 {resolved_profile["label"]} 期望 {expected_joints} 维关节，实际为 {joint_dim} 维', '高', field='puppet/joint_position', actual=joint_dim, expected=expected_joints))
    physics = None
    if state_rows and len(state_rows) == len(action_rows) and len({len(row) for row in state_rows + action_rows}) == 1:
        physics_opts = options.get('physics', options) if isinstance(options, dict) else {}
        physics = analyze_episode_physics(state_rows, action_rows, sequence.get('observedFps') or 30.0, feature_names=profile_joint_names, options=physics_opts)
        for p_issue in physics.get('issues') or []:
            if p_issue.get('severity') == '高':
                unique_issues.insert(0, p_issue)
    visual = None
    if camera_visual_samples:
        import numpy as np
        visual_opts = options.get('visual', options) if isinstance(options, dict) else {}
        visual_profile = str(visual_opts.get('profile') or 'balanced')
        max_vis = max(12, int(visual_opts.get('maxVisualSamples', 60)))
        cam_results = {}
        vis_findings = []
        sharp_medians = []
        for cam_name in sorted(camera_visual_samples.keys()):
            samples = camera_visual_samples[cam_name]
            if len(samples) > max_vis:
                pick = np.unique(np.linspace(0, len(samples) - 1, max_vis).round().astype(int))
                samples = [samples[int(idx)] for idx in pick]
            cam_res = evaluate_visual_sequence(samples, camera_name=cam_name, fps=sequence.get('observedFps') or 30.0, profile=visual_profile)
            cam_results[cam_name] = {
                'sampledFrames': cam_res['sampledFrames'],
                'sharpnessMedian': cam_res['sharpnessMedian'],
                'blurFrames': cam_res['blurFrames'],
                'exposureFrames': cam_res['exposureFrames'],
                'occlusionFrames': cam_res['occlusionFrames'],
            }
            if cam_res.get('sharpnessMedian') is not None:
                sharp_medians.append(float(cam_res['sharpnessMedian']))
            vis_findings.extend(cam_res.get('findings') or [])
        visual = {
            'status': 'warning' if vis_findings else 'verified',
            'sharpnessMedian': round(float(np.median(sharp_medians)), 2) if sharp_medians else None,
            'cameras': cam_results,
            'findings': vis_findings,
            'issues': [item['message'] for item in vis_findings],
        }
    custom_res = None
    custom_cfg = options.get('customRules') if isinstance(options, dict) else None
    if isinstance(custom_cfg, dict) and custom_cfg.get('enabled'):
        custom_res = evaluate_custom_rules(
            custom_cfg,
            frame_count=len(members),
            fps=sequence.get('observedFps') or 30.0,
            cameras=sorted(camera_visual_samples.keys()),
            feature_names=profile_joint_names,
            state=state_rows if state_rows else None,
            action=action_rows if (action_rows and len(action_rows) == len(state_rows)) else None,
        )
    if not recognized:
        status = 'not_supported'
    elif any(report.get('status') == 'invalid' for report in recognized) or any(item.get('severity') == '高' for item in unique_issues):
        status = 'invalid'
    elif unique_issues or any(report.get('status') == 'warning' for report in recognized):
        status = 'warning'
    else:
        status = 'verified'
    timestamps_compacted = len(timestamps) > TIMESTAMPS_FULL_LIMIT
    stored_timestamps = (timestamps[:16] + timestamps[-16:]) if timestamps_compacted else timestamps
    visual_mode = resolve_visual_mode(options)
    return {
        'status': status, 'profile': 'matching_cable_frames_v1',
        'issues': unique_issues, 'limitations': sorted(set(limitations)), 'metrics': metrics,
        'datasets': datasets, 'timestamps': stored_timestamps,
        **({'timestampsCompacted': True, 'timestampsCount': len(timestamps)} if timestamps_compacted else {}),
        'sequence': sequence,
        'imageSampling': {'mode': visual_mode, 'selectedFiles': decoded_member_count, 'totalFiles': len(members)},
        'robotProfileSummary': robot_profile_summary,
        'physics': physics, 'visual': visual, 'customRules': custom_res,
        'failedFiles': failed_files[:100], 'failedFileCount': len(failed_files),
    }


def check_hdf5_sequence(members, options, asset_id=None):
    reports = [check_hdf5(Path(member['path']), options, member.get('sha256')) for member in members]
    if members:
        print('PROGRESS ' + json.dumps({'assetId': asset_id, 'completed': len(members), 'total': len(members)}), file=sys.stderr, flush=True)
    return aggregate_hdf5_members(members, reports, options, asset_id)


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
            actual_sha256 = stream_sha256(file_path)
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

    physics = None
    if len(rgb) >= 3 and len(vive_time) >= 2 and len(clamp_time) >= 2:
        rgb_arr = np.asarray(rgb, dtype=np.float64)
        vive_arr = np.asarray(vive_time, dtype=np.float64)
        clamp_arr = np.asarray(clamp_time, dtype=np.float64)
        vive_pose = np.asarray([[float(row[key]) for key in ('x_m', 'y_m', 'z_m', 'qx', 'qy', 'qz', 'qw')] for row in vive_rows], dtype=np.float64)
        if bool(np.isfinite(vive_pose).all()):
            vive_pose[:, 3:7] = align_quaternion_signs(vive_pose[:, 3:7])
            interp_pose = np.column_stack([np.interp(rgb_arr, vive_arr, vive_pose[:, col]) for col in range(7)])
            q_norms = np.linalg.norm(interp_pose[:, 3:7], axis=1, keepdims=True)
            valid_q = q_norms[:, 0] > 1e-8
            interp_pose[valid_q, 3:7] /= q_norms[valid_q]
            interp_clamp = np.interp(rgb_arr, clamp_arr, np.asarray(clamp_value, dtype=np.float64))
            umi_state = np.column_stack([interp_pose, interp_clamp])
            physics_opts = options.get('physics', options) if isinstance(options, dict) else {}
            physics = analyze_episode_physics(
                umi_state,
                None,
                rgb_metrics['hz'] or 40.0,
                feature_names=['x', 'y', 'z', 'qx', 'qy', 'qz', 'qw', 'gripper'],
                options=physics_opts,
                gripper_series=[interp_clamp],
                check_lag_and_stall=False,
            )
            for p_issue in physics.get('issues') or []:
                if p_issue.get('severity') == '高':
                    issues.append(umi_issue(p_issue['code'], p_issue['message'], '高', field=p_issue.get('field'), actual=p_issue.get('actual'), expected=p_issue.get('expected')))

    custom_res = None
    custom_cfg = options.get('customRules') if isinstance(options, dict) else None
    if isinstance(custom_cfg, dict) and custom_cfg.get('enabled'):
        custom_res = evaluate_custom_rules(
            custom_cfg,
            frame_count=rgb_metrics['count'],
            fps=rgb_metrics['hz'] or 40.0,
            cameras=['rgb'],
            state=umi_state if 'umi_state' in locals() else None,
            action=None,
            feature_names=['x', 'y', 'z', 'qx', 'qy', 'qz', 'qw', 'gripper'],
        )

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
        'physics': physics, 'visual': video.get('visual'), 'customRules': custom_res,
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


def _structure_from_hdf5(report):
    return {
        'status': 'not_supported' if report.get('status') == 'not_supported' else 'verified',
        'profile': report.get('profile'),
        'recordCount': report.get('metrics', {}).get('sampleCount', 0),
        'issues': [item['message'] for item in report.get('issues', [])],
    }


def _json_structure(path, extension):
    fields, count = set(), 0
    with Path(path).open(encoding='utf-8-sig') as stream:
        if extension == '.jsonl':
            for line in stream:
                if not line.strip():
                    continue
                value = json.loads(line)
                if not isinstance(value, dict):
                    raise ValueError('JSONL 每行必须是对象')
                fields.update(value.keys())
                count += 1
            if not count:
                raise ValueError('JSONL 没有记录')
        else:
            value = json.load(stream)
            if not isinstance(value, (dict, list)):
                raise ValueError('JSON 根节点必须是对象或数组')
            count = len(value) if isinstance(value, list) else 1
            for record in value if isinstance(value, list) else [value]:
                if isinstance(record, dict):
                    fields.update(record.keys())
    return {"status": "verified", "fields": sorted(fields), "recordCount": count}


def _single_report(task, options, actual_sha256, raw_bytes=None):
    path = Path(task['path'])
    relative = str(task['relativePath'])
    extension = Path(relative).suffix.lower()
    metadata = task.get('info') or {}
    role = task.get('role')
    entry = {}
    if role == 'trajectory' and extension in ('.h5', '.hdf5'):
        entry['hdf5'] = _strip_internal_hdf5(check_hdf5(path, options.get('hdf5', options), task.get('expectedSha256'), actual_sha256, raw_bytes=raw_bytes))
        entry['structure'] = _structure_from_hdf5(entry['hdf5'])
    elif role == 'trajectory' and extension == '.parquet':
        entry['schema'] = check_file(path, metadata.get('features'), metadata.get('fps'), options.get('physics', options), options.get('customRules'))
    elif extension in ('.mp4', '.mov', '.webm', '.avi'):
        entry['media'] = check_video(path, options)
    elif extension in ('.json', '.jsonl'):
        entry['structure'] = _json_structure(path, extension)
    else:
        entry['structure'] = {"status": "not_supported", "issues": ["该格式没有配置完整解析器，需接入解析器后复检"]}
    return entry


def _run_task(task):
    try:
        options = task['options']
        if task['kind'] == 'umi':
            umi = check_umi_session(task['asset']['umi'], options)
            return {'taskIndex': task['index'], 'assetId': task['assetId'], 'sourceSha256': None, 'report': {'umi': umi, 'structure': {
                'status': 'not_supported' if umi.get('status') == 'not_supported' else 'verified',
                'profile': umi.get('profile'), 'recordCount': umi.get('metrics', {}).get('cameraFrames', 0),
                'issues': [item['message'] for item in umi.get('issues', [])],
            }}}
        path = Path(task['path'])
        cache_dir = task.get('cacheDir')
        nas_opts = options.get('nas') if isinstance(options, dict) and isinstance(options.get('nas'), dict) else {}
        fast_cache = bool(nas_opts.get('fastCache'))
        scope = 'member' if task['kind'] == 'member' else ('single:' + str(task.get('role') or ''))
        scope_options = options.get('hdf5', options) if task['kind'] == 'member' else options
        meta_key = None
        stat_info = None
        if fast_cache and cache_dir:
            try:
                stat_info = path.stat()
                meta_key = _meta_cache_key(scope_options, path, stat_info.st_size, stat_info.st_mtime_ns, scope=scope, expected_sha256=task.get('expectedSha256'))
                cached_meta = _cache_read(cache_dir, meta_key)
                if isinstance(cached_meta, dict) and '_cachedReport' in cached_meta:
                    return {'taskIndex': task['index'], 'assetId': task['assetId'], 'sourceSha256': cached_meta.get('sourceSha256'), 'report': cached_meta['_cachedReport']}
            except Exception:
                meta_key = None
        is_hdf5 = task['kind'] == 'member' or (task.get('role') == 'trajectory' and Path(str(task.get('relativePath') or path.name)).suffix.lower() in ('.h5', '.hdf5'))
        raw_bytes = None
        if is_hdf5:
            try:
                file_size = stat_info.st_size if stat_info is not None else path.stat().st_size
            except Exception:
                file_size = 0
            if 0 < file_size <= HDF5_IN_MEMORY_MAX_BYTES:
                raw_bytes = path.read_bytes()
                actual_sha256 = hashlib.sha256(raw_bytes).hexdigest()
            else:
                actual_sha256 = stream_sha256(path)
        else:
            actual_sha256 = stream_sha256(path)
        if task['kind'] == 'member':
            report = cached_check(cache_dir, scope_options, actual_sha256,
                                  lambda: check_hdf5(path, scope_options, task.get('expectedSha256'), actual_sha256, raw_bytes=raw_bytes),
                                  scope=scope, expected_sha256=task.get('expectedSha256'))
        else:
            report = cached_check(cache_dir, scope_options, actual_sha256,
                                  lambda: _single_report(task, options, actual_sha256, raw_bytes=raw_bytes),
                                  scope=scope, expected_sha256=task.get('expectedSha256'))
        if meta_key and cache_dir:
            _cache_write(cache_dir, meta_key, {'sourceSha256': actual_sha256, '_cachedReport': report})
        return {'taskIndex': task['index'], 'assetId': task['assetId'], 'sourceSha256': actual_sha256, 'report': report}
    except Exception as error:
        return {'taskIndex': task['index'], 'assetId': task.get('assetId'), 'error': str(error)}


def _execute_tasks(tasks, jobs, on_result):
    if jobs <= 1:
        for task in tasks:
            on_result(_run_task(task))
        return
    import concurrent.futures
    with concurrent.futures.ProcessPoolExecutor(max_workers=jobs) as pool:
        futures = [pool.submit(_run_task, task) for task in tasks]
        for future in concurrent.futures.as_completed(futures):
            on_result(future.result())


def inspect(manifest, jobs=None, cache_dir=None):
    assets, options = manifest['assets'], manifest.get('settings', {})
    jobs = max(1, int(jobs or manifest.get('jobs') or 1))
    cache_dir = cache_dir or manifest.get('cacheDir')
    info = {}
    for asset in assets:
        if asset.get('role') == 'meta' and Path(asset['relativePath']).name == 'info.json':
            try:
                info[asset.get('bundleId')] = json.loads(Path(asset['path']).read_text(encoding='utf-8-sig'))
            except Exception:
                pass  # The corresponding metadata result below records the parse failure.
    tasks, groups = [], []

    def add_task(task):
        task['index'] = len(tasks)
        tasks.append(task)
        return task['index']

    for asset in assets:
        group = {'asset': asset, 'kind': 'single', 'tasks': []}
        if asset.get('umi'):
            group['kind'] = 'umi'
            group['tasks'].append(add_task({'kind': 'umi', 'assetId': asset['id'], 'asset': asset, 'options': options, 'cacheDir': cache_dir}))
        elif asset.get('role') == 'trajectory' and asset.get('members'):
            group['kind'] = 'sequence'
            visual_mode = resolve_visual_mode(options)
            total_members = len(asset['members'])
            image_indexes = set(sample_indexes(total_members, image_sample_limit(total_members, visual_mode)))
            base_hdf5_opts = options.get('hdf5') if isinstance(options.get('hdf5'), dict) else {}
            for member_index, member in enumerate(asset['members']):
                member_inspect_images = member_index in image_indexes
                member_options = {
                    **options,
                    'visualMode': visual_mode,
                    'hdf5': {**base_hdf5_opts, 'visualMode': visual_mode, 'inspectImages': member_inspect_images},
                }
                group['tasks'].append(add_task({'kind': 'member', 'assetId': asset['id'], 'memberIndex': member_index,
                                                'path': member['path'], 'relativePath': member.get('relativePath') or asset.get('relativePath'),
                                                'expectedSha256': member.get('sha256'), 'options': member_options, 'cacheDir': cache_dir}))
        else:
            group['tasks'].append(add_task({'kind': 'single', 'assetId': asset['id'], 'path': asset['path'], 'relativePath': asset['relativePath'],
                                            'role': asset.get('role'), 'expectedSha256': asset.get('sha256'),
                                            'info': info.get(asset.get('bundleId'), {}), 'options': options, 'cacheDir': cache_dir}))
        groups.append(group)

    totals = {}
    for group in groups:
        totals[group['asset']['id']] = len(group['tasks'])
    outputs, completed = {}, {}

    def on_result(result):
        outputs[result['taskIndex']] = result
        asset_id = result.get('assetId')
        completed[asset_id] = completed.get(asset_id, 0) + 1
        total = totals.get(asset_id, 1)
        if total > 1 and (completed[asset_id] % 25 == 0 or completed[asset_id] == total):
            print('PROGRESS ' + json.dumps({'assetId': asset_id, 'completed': completed[asset_id], 'total': total}), file=sys.stderr, flush=True)

    _execute_tasks(tasks, jobs, on_result)

    results = []
    for group in groups:
        asset = group['asset']
        entries = [outputs[index] for index in group['tasks']]
        result = {"id": asset['id'], "relativePath": asset['relativePath']}
        error = next((entry.get('error') for entry in entries if entry.get('error')), None)
        if error:
            result['error'] = error
        elif group['kind'] == 'sequence':
            seq_options = {**(options.get('hdf5') if isinstance(options.get('hdf5'), dict) else options), 'visualMode': resolve_visual_mode(options), 'physics': options.get('physics', options), 'visual': options.get('visual', options), 'customRules': options.get('customRules')}
            result['hdf5'] = aggregate_hdf5_members(asset['members'], [entry['report'] for entry in entries], seq_options, asset.get('id'))
            result['structure'] = _structure_from_hdf5(result['hdf5'])
        else:
            result.update(entries[0]['report'])
        results.append(result)
    # Match by declared bundle, Episode stem and view; never assume a camera count.
    by_id = {item['id']: item for item in results}
    enrich_hdf5_sequences(assets, by_id, options.get('hdf5', options))
    # 同批次硬件伺服延迟自动标定（按 bundleId 分组）
    bundle_physics = {}
    for asset in assets:
        report = by_id.get(asset['id']) or {}
        phys = (report.get('schema') or {}).get('physics') or (report.get('hdf5') or {}).get('physics')
        if isinstance(phys, dict):
            bundle_physics.setdefault(asset.get('bundleId') or '__default__', []).append(phys)
    for group_reports in bundle_physics.values():
        calibrate_cohort_servo_lag(group_reports)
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
    parser.add_argument('--jobs', type=int, default=0, help='Parallel workers; 0 keeps the manifest/default single-process path')
    parser.add_argument('--cache-dir', default='', help='Content-addressed report cache directory')
    parser.add_argument('--no-cache', action='store_true')
    parser.add_argument('--output', default='', help='Optional JSON output file path to bypass stdout buffer limits')
    args = parser.parse_args()
    try:
        manifest = json.loads(Path(args.manifest).read_text(encoding='utf-8'))
        cache_dir = '' if args.no_cache else args.cache_dir
        payload = inspect(manifest, jobs=args.jobs or None, cache_dir=cache_dir or None)
        if args.output:
            out_path = Path(args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = out_path.with_suffix(out_path.suffix + '.tmp')
            tmp_path.write_text(json.dumps(payload, ensure_ascii=True, allow_nan=False), encoding='utf-8')
            os.replace(tmp_path, out_path)
            print(json.dumps({"ok": True, "output": str(out_path), "fileCount": len(payload.get("files") or [])}, ensure_ascii=True))
        else:
            print(json.dumps(payload, ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=True))
        raise SystemExit(1)
