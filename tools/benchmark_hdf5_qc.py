"""Benchmark one stored HDF5 sequence manifest without changing production state."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time


TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))
from production_check import EvidenceCache, inspect  # noqa: E402


def load_manifest(path: Path):
    value = json.loads(path.read_text(encoding='utf-8'))
    source_root = Path(value['sourceRoot']).resolve()
    directory = Path(value['directory']).resolve()
    members = []
    for item in value.get('files') or []:
        source_relative = str(item.get('sourceRelativePath') or item.get('relativePath') or '').replace('\\', '/')
        file = (source_root / source_relative).resolve()
        stat = file.stat()
        members.append({
            'path': str(file), 'relativePath': item.get('relativePath') or file.name,
            'size': stat.st_size, 'mtimeMs': stat.st_mtime_ns // 1_000_000,
            'sha256': item.get('sha256'),
        })
    if not members:
        raise ValueError('manifest has no HDF5 files')
    return source_root, directory, members


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--manifest', type=Path, required=True, help='Stored hdf5-frame-sequence-v1 manifest')
    parser.add_argument('--mode', choices=('fast', 'standard', 'full', 'sync'), default='standard')
    parser.add_argument('--repeat', type=int, default=2)
    parser.add_argument('--cache', type=Path, default=None)
    parser.add_argument('--max-images-per-dataset', type=int, default=200)
    args = parser.parse_args()

    source_root, directory, members = load_manifest(args.manifest.resolve())
    manifest = {
        'assets': [{
            'id': 'benchmark-sequence', 'bundleId': 'benchmark', 'relativePath': directory.name,
            'path': str(directory), 'role': 'trajectory', 'members': members,
        }],
        'settings': {'hdf5': {
            'visualMode': args.mode, 'maxImagesPerDataset': max(1, args.max_images_per_dataset),
            'minWidth': 640, 'minHeight': 480,
        }},
    }
    cache = EvidenceCache(args.cache.resolve()) if args.cache else None
    try:
        runs = []
        for index in range(max(1, args.repeat)):
            started = time.perf_counter()
            result = inspect(manifest, cache)['files'][0]['hdf5']
            elapsed = time.perf_counter() - started
            runs.append({
                'run': index + 1, 'seconds': round(elapsed, 3),
                'framesPerSecond': round(len(members) / elapsed, 2) if elapsed else None,
                'rgbDecodedImages': result['metrics'].get('rgbDecodedImages', 0),
                'depthDecodedImages': result['metrics'].get('depthDecodedImages', 0),
                'cacheHits': result['metrics'].get('cacheHits', 0),
                'cacheMisses': result['metrics'].get('cacheMisses', 0),
                'selectedImageFiles': result.get('imageSampling', {}).get('selectedFiles'),
            })
        print(json.dumps({
            'ok': True, 'manifest': str(args.manifest.resolve()), 'sourceRoot': str(source_root),
            'mode': args.mode, 'fileCount': len(members), 'runs': runs,
        }, ensure_ascii=False, indent=2))
        return 0
    finally:
        if cache: cache.close()


if __name__ == '__main__':
    raise SystemExit(main())
