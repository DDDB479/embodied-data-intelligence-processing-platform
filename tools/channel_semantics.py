"""具身轨迹通道语义分类与拓扑感知几何计算（纯 NumPy，零外部重型依赖）。

识别三类机器人物理通道：
  - SO(3) 四元数 4 元组（支持半球符号对齐与球面线性插值 SLERP）
  - 欧拉角通道（支持跨 ±π 周期解卷绕与最短弧差值）
  - 离散/二值通道（如开关夹爪，避免在运动学计算中误插值）
"""
from __future__ import annotations

from functools import lru_cache
import math
import re
from typing import Any

import numpy as np

_QUAT_AXIS_RE = re.compile(r"(?:^|[._/\-])(?:q|quat[._\-]?|rot[._\-]?)?([xyzw])$", re.IGNORECASE)
_QUAT_GROUP_HINT_RE = re.compile(r"(?:quat|orientation|rot)", re.IGNORECASE)
_EULER_RE = re.compile(r"(?:^|[._/\-])(roll|pitch|yaw|rx|ry|rz|euler[._\-]?[xyz0-2]?)(?:$|[._/\-])", re.IGNORECASE)
_DISCRETE_NAME_RE = re.compile(r"(?:gripper|finger|jaw|claw|clamp|button|switch|flag|binary|open|close)", re.IGNORECASE)
_GRIPPER_TOKENS = ("gripper", "finger", "jaw", "claw", "clamp", "hand", "pinch")


def wrap_to_pi(angle: np.ndarray | float) -> np.ndarray | float:
    """将弧度角折返到 (-π, π]。"""
    return (angle + np.pi) % (2.0 * np.pi) - np.pi


def slerp_midpoint(q0: np.ndarray, q1: np.ndarray) -> np.ndarray | None:
    """计算两个单位四元数沿 SO(3) 最短弧的中点。"""
    a = np.asarray(q0, dtype=np.float64)
    b = np.asarray(q1, dtype=np.float64)
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if not (math.isfinite(na) and math.isfinite(nb)) or na < 1e-6 or nb < 1e-6:
        return None
    a = a / na
    b = b / nb
    dot = float(np.dot(a, b))
    if dot < 0.0:
        b = -b
        dot = -dot
    dot = max(-1.0, min(1.0, dot))
    if dot > 0.9995:
        mid = a + b
        nm = float(np.linalg.norm(mid))
        return (mid / nm) if nm > 1e-8 else a
    theta = math.acos(dot)
    sin_t = math.sin(theta)
    if abs(sin_t) < 1e-8:
        return a
    weight = math.sin(0.5 * theta) / sin_t
    mid = weight * a + weight * b
    nm = float(np.linalg.norm(mid))
    return (mid / nm) if nm > 1e-8 else a


def fast_percentiles_pair(arr: np.ndarray, q_lo: float, q_hi: float) -> tuple[np.ndarray, np.ndarray]:
    """单次排序计算沿 axis=0 的双分位数，避免重复排序开销。"""
    sorted_arr = np.sort(arr, axis=0)
    nm1 = sorted_arr.shape[0] - 1
    v0 = (q_lo * 0.01) * nm1
    i0 = int(v0)
    f0 = v0 - i0
    p_lo = sorted_arr[i0] if f0 == 0.0 else (sorted_arr[i0] + f0 * (sorted_arr[i0 + 1] - sorted_arr[i0]))

    v1 = (q_hi * 0.01) * nm1
    i1 = int(v1)
    f1 = v1 - i1
    p_hi = sorted_arr[i1] if f1 == 0.0 else (sorted_arr[i1] + f1 * (sorted_arr[i1 + 1] - sorted_arr[i1]))
    return p_lo, p_hi


def fast_percentile_single(arr: np.ndarray, q: float) -> np.ndarray | float:
    """单次排序计算沿 axis=0 的单分位数。"""
    sorted_arr = np.sort(arr, axis=0)
    nm1 = sorted_arr.shape[0] - 1
    v = (q * 0.01) * nm1
    idx = int(v)
    frac = v - idx
    result = sorted_arr[idx] if frac == 0.0 else (sorted_arr[idx] + frac * (sorted_arr[idx + 1] - sorted_arr[idx]))
    return float(result) if arr.ndim == 1 else result


@lru_cache(maxsize=64)
def _cached_name_hints(names: tuple[str, ...], n_dims: int) -> tuple[tuple[int, ...], frozenset[int], frozenset[int]]:
    quat_starts: list[int] = []
    if names:
        for start in range(max(0, min(n_dims, len(names)) - 3)):
            slice_names = [names[start + k].strip() for k in range(4)]
            axes: list[str] = []
            has_hint = False
            for name in slice_names:
                match = _QUAT_AXIS_RE.search(name)
                if match:
                    axes.append(match.group(1).lower())
                if _QUAT_GROUP_HINT_RE.search(name):
                    has_hint = True
            if (axes in (["x", "y", "z", "w"], ["w", "x", "y", "z"])) or (
                has_hint and len(axes) == 4 and set(axes) == {"x", "y", "z", "w"}
            ):
                quat_starts.append(start)

    euler_named = frozenset(
        d for d in range(min(n_dims, len(names))) if names[d] and _EULER_RE.search(names[d])
    )
    discrete_named = frozenset(
        d for d in range(n_dims) if d >= len(names) or not names[d] or _DISCRETE_NAME_RE.search(names[d])
    )
    return tuple(quat_starts), euler_named, discrete_named


def classify_channels(matrix: np.ndarray, feature_names: list[str] | None = None) -> dict[str, Any]:
    """将轨迹矩阵列分类为四元数 4 元组、欧拉角、离散二值通道。"""
    n_rows, n_dims = (int(matrix.shape[0]), int(matrix.shape[1])) if matrix.ndim == 2 else (0, 0)
    quat_groups: list[tuple[int, int, int, int]] = []
    quat_dims: set[int] = set()
    if n_rows < 3 or n_dims <= 0:
        return {"quat_groups": quat_groups, "quat_dims": quat_dims, "euler_dims": set(), "discrete_dims": set()}

    names_tuple = tuple(str(x) for x in (feature_names or ()))
    quat_starts, euler_named, discrete_named = _cached_name_hints(names_tuple, n_dims)

    next_free = 0
    for start in quat_starts:
        if start < next_free:
            continue
        norms = np.linalg.norm(matrix[:, start : start + 4].astype(np.float64, copy=False), axis=1)
        finite_norms = norms[np.isfinite(norms)]
        if finite_norms.size > 0 and 0.85 <= float(np.median(finite_norms)) <= 1.15:
            group = (start, start + 1, start + 2, start + 3)
            quat_groups.append(group)
            quat_dims.update(group)
            next_free = start + 4

    euler_dims: set[int] = set()
    discrete_dims: set[int] = set()
    all_finite = bool(np.isfinite(matrix).all())
    unit_set = {0.0, 1.0, -1.0}

    for d in range(n_dims):
        if d in quat_dims:
            continue
        col = matrix[:, d].astype(np.float64, copy=False)
        finite = col if all_finite else col[np.isfinite(col)]
        if finite.size < 3:
            continue
        if d in euler_named and float(np.min(finite)) >= -(2.0 * np.pi + 0.25) and float(np.max(finite)) <= (2.0 * np.pi + 0.25):
            euler_dims.add(d)
            continue
        if n_rows >= 5:
            rcol = np.round(finite, 4)
            v0 = float(rcol[0])
            diff_mask = rcol != v0
            if not bool(diff_mask.any()):
                continue
            v1 = float(rcol[int(np.argmax(diff_mask))])
            if bool(np.all((~diff_mask) | (rcol == v1))) and (d in discrete_named or {v0, v1}.issubset(unit_set)):
                discrete_dims.add(d)

    return {
        "quat_groups": quat_groups,
        "quat_dims": quat_dims,
        "euler_dims": euler_dims,
        "discrete_dims": discrete_dims,
    }


def detect_gripper_dims(feature_names: list[str] | None, n_dims: int) -> list[int]:
    """根据特征名或常见机械臂自由度识别单臂/双臂夹爪通道索引。"""
    if n_dims <= 0:
        return []
    names = list(feature_names or [])
    named = [
        index
        for index, name in enumerate(names[:n_dims])
        if any(token in str(name).lower() for token in _GRIPPER_TOKENS)
    ]
    if named:
        return named
    if n_dims in (14, 16):
        return [n_dims // 2 - 1, n_dims - 1]
    if n_dims in (6, 7, 8):
        return [n_dims - 1]
    return []


def align_quaternion_signs(q_seq: np.ndarray) -> np.ndarray:
    """对齐连续四元数半球符号，消除 q 与 -q 双重覆盖翻转造成的伪跳变。"""
    out = np.array(q_seq, dtype=np.float64, copy=True)
    for t in range(1, out.shape[0]):
        if float(np.dot(out[t], out[t - 1])) < 0.0:
            out[t] = -out[t]
    return out


def compute_semantic_diffs_and_bridge(
    matrix: np.ndarray,
    semantics: dict[str, Any],
) -> tuple[np.ndarray, np.ndarray]:
    """计算拓扑感知的相邻步长 (n-1, D) 与两步跨桥差值 (n-2, D)。"""
    mat64 = np.asarray(matrix, dtype=np.float64)
    diffs = np.abs(mat64[1:] - mat64[:-1])
    bridge = np.abs(mat64[2:] - mat64[:-2])

    for group in semantics.get("quat_groups") or ():
        idx = list(group)
        aligned = align_quaternion_signs(mat64[:, idx])
        diffs[:, idx] = np.abs(aligned[1:] - aligned[:-1])
        bridge[:, idx] = np.abs(aligned[2:] - aligned[:-2])

    for d in semantics.get("euler_dims") or ():
        col = mat64[:, d]
        diffs[:, d] = np.abs(wrap_to_pi(col[1:] - col[:-1]))
        bridge[:, d] = np.abs(wrap_to_pi(col[2:] - col[:-2]))

    return diffs, bridge
