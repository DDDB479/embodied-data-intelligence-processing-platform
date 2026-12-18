const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const hdf5Sequence = require(path.join(ROOT, 'tools', 'hdf5-sequence.cjs'));

function request(port, method, urlPath, body, cookie, headers = {}) {
  return new Promise((resolve, reject) => {
    const raw = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(raw && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}),
        ...(raw ? { 'Content-Length': raw.length } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try { parsed = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

async function waitForHealth(port) {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await request(port, 'GET', '/health');
      if (res.status === 200 && res.body?.ok) return res.body;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('Server did not become healthy');
}

function findPython() {
  const bundled = path.join(ROOT, 'runtime', 'python', 'Scripts', 'python.exe');
  if (fs.existsSync(bundled)) return bundled;
  return 'python';
}

test('isWithinRoot handles Windows drive roots, UNC roots, subdirs and rejects escapes', () => {
  if (process.platform === 'win32') {
    assert.equal(hdf5Sequence.isWithinRoot('Z:\\batch\\0.hdf5', 'Z:\\'), true);
    assert.equal(hdf5Sequence.isWithinRoot('z:\\batch\\0.hdf5', 'Z:\\'), true);
    assert.equal(hdf5Sequence.isWithinRoot('Z:\\', 'Z:\\', { allowEqual: true }), true);
    assert.equal(hdf5Sequence.isWithinRoot('Z:\\', 'Z:\\', { allowEqual: false }), false);
    assert.equal(hdf5Sequence.isWithinRoot('\\\\nas\\share\\ep1\\0.hdf5', '\\\\nas\\share\\'), true);
    assert.equal(hdf5Sequence.isWithinRoot('Z:\\data2\\0.hdf5', 'Z:\\data'), false);
    assert.equal(hdf5Sequence.safeRootName('Z:\\'), 'Z');
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nas-root-guard-'));
  try {
    const inside = path.join(tmp, 'ep1', '0.hdf5');
    const outside = path.join(path.dirname(tmp), path.basename(tmp) + '_sibling', '0.hdf5');
    assert.equal(hdf5Sequence.isWithinRoot(inside, tmp), true);
    assert.equal(hdf5Sequence.isWithinRoot(outside, tmp), false);
    assert.equal(hdf5Sequence.isWithinRoot(tmp, tmp, { allowEqual: true }), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hdf5-sequence fast indexMode skips SHA-256 and detects changes cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nas-fast-scan-'));
  try {
    const ep = path.join(tmp, 'ep_1');
    fs.mkdirSync(ep, { recursive: true });
    fs.writeFileSync(path.join(ep, '0.hdf5'), 'frame-0');
    fs.writeFileSync(path.join(ep, '1.hdf5'), 'frame-1');

    const scan = hdf5Sequence.scanHdf5SequenceRoot(tmp, { indexMode: 'fast', maxFiles: 1000000 });
    assert.equal(scan.indexMode, 'fast');
    assert.equal(scan.provenanceVersion, 'metadata-index-v1');
    assert.equal(scan.episodeCount, 1);
    assert.equal(scan.episodes[0].files.every(f => f.sha256 === null), true);

    const manifestPath = path.join(tmp, 'manifest.json');
    const manifest = hdf5Sequence.buildSequenceManifest(scan, scan.episodes[0], { assetId: 'AST-1', bundleId: 'BND-1' });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const loaded = hdf5Sequence.readSequenceManifest(manifestPath);
    assert.equal(loaded.changed, false);
    assert.equal(loaded.provenanceVersion, 'metadata-index-v1');
    assert.equal(loaded.members.length, 2);

    fs.writeFileSync(path.join(ep, '2.hdf5'), 'extra');
    const changed = hdf5Sequence.readSequenceManifest(manifestPath);
    assert.equal(changed.changed, true);
    assert.deepEqual(changed.extraFiles, ['2.hdf5']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('NAS TB-scale end-to-end: fast import, QC without preview storm, diagnostics on HDF5 sequence, settings', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'embodied-nas-work-'));
  const customDelivery = path.join(workDir, 'external-deliveries');
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'embodied-nas-data-'));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  // Generate 2 valid 6-frame HDF5 episodes via Python
  const py = findPython();
  const genScript = `
import av, h5py, numpy as np
from pathlib import Path
root = Path(${JSON.stringify(dataRoot)})
rgb_tmp = root / '_rgb.jpg'
with av.open(str(rgb_tmp), mode='w') as c:
    s = c.add_stream('mjpeg', rate=1); s.width = 640; s.height = 480; s.pix_fmt = 'yuvj420p'
    arr = np.full((480, 640, 3), 128, dtype=np.uint8); arr[::4, ::4, 0] = 220; arr[1::4, 1::4, 2] = 40
    for p in s.encode(av.VideoFrame.from_ndarray(arr, format='rgb24')): c.mux(p)
    for p in s.encode(): c.mux(p)
rgb = np.frombuffer(rgb_tmp.read_bytes(), dtype=np.uint8)
rgb_tmp.unlink()
dep_tmp = root / '_dep.png'
with av.open(str(dep_tmp), mode='w') as c:
    s = c.add_stream('png', rate=1); s.width = 640; s.height = 480; s.pix_fmt = 'gray'
    arr = np.full((480, 640), 120, dtype=np.uint8)
    for p in s.encode(av.VideoFrame.from_ndarray(arr, format='gray')): c.mux(p)
    for p in s.encode(): c.mux(p)
dep = np.frombuffer(dep_tmp.read_bytes(), dtype=np.uint8)
dep_tmp.unlink()
for ep_idx in range(2):
    ep = root / f'ep_{ep_idx}'
    ep.mkdir()
    for i in range(6):
        with h5py.File(str(ep / f'{i}.hdf5'), 'w') as h:
            h.create_dataset('timestamps', data=np.array([float(i * 50)], dtype=np.float64))
            base = np.full((16,), 0.1 + ep_idx * 0.2 + i * 0.02, dtype=np.float32)
            h.create_dataset('puppet/joint_position', data=base)
            h.create_dataset('master/joint_position', data=base + 0.005)
            h.create_dataset('master/eef', data=np.full((28,), 0.2, dtype=np.float32))
            h.create_dataset('puppet/eef', data=np.full((28,), 0.2, dtype=np.float32))
            h.create_dataset('puppet/joint_effort', data=np.full((16,), 0.5, dtype=np.float32))
            h.create_dataset('puppet/6f', data=np.zeros((12,), dtype=np.float32))
            for cam in ('camera_0', 'camera_1', 'camera_2', 'camera_3'):
                h.create_dataset(f'observations/rgb_images/{cam}', data=rgb)
            for cam in ('camera_1', 'camera_2'):
                h.create_dataset(f'observations/depth_images/{cam}', data=dep)
`;
  execFileSync(py, ['-c', genScript], { cwd: ROOT, stdio: 'pipe' });

  const child = spawn(process.execPath, [path.join(ROOT, 'serve.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_WORK_DIR: workDir,
      DELIVERY_DIR: customDelivery,
      QC_CACHE_LIMIT_GB: '2',
      NAS_FAST_INDEX: 'on',
      NAS_FAST_CACHE: 'on',
      AUTO_PREVIEW_AFTER_QC: 'off',
      MAX_SCAN_FILES: '1000000',
    },
    stdio: 'pipe',
  });

  try {
    const health = await waitForHealth(port);
    assert.match(health.version, /^3\.\d+\.\d+$/);
    assert.equal(health.nasScaleEngine, 'fast-index-and-tiered-storage-v1');
    assert.equal(health.qcCacheLimitGb, 2);
    assert.equal(health.nasFastIndexDefault, true);
    assert.equal(health.nasFastCacheDefault, true);
    assert.equal(health.autoPreviewAfterQcDefault, false);
    assert.equal(health.deliveryDirCustom, true);
    assert.equal(health.maxScanFiles, 1000000);

    const setup = await request(port, 'POST', '/api/auth/setup', {
      name: 'NAS管理员', email: 'nas@example.com', password: 'StrongPassword#2026', role: '数据治理负责人', domain: '全部',
    });
    assert.equal(setup.status, 201);
    const cookie = setup.headers['set-cookie']?.[0]?.split(';')[0];
    assert.ok(cookie);

    // 1. Fast metadata import (inherits NAS_FAST_INDEX=on)
    const imported = await request(port, 'POST', '/api/imports/server-directory', {
      rootPath: dataRoot, type: '遥操', bundleName: 'NAS_TB_Batch', preset: 'hdf5-sequence',
    }, cookie);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.createdCount, 2);
    assert.equal(imported.body.scan.indexMode, 'fast');
    assert.equal(imported.body.scan.provenanceVersion, 'metadata-index-v1');
    assert.equal(imported.body.assets.every(a => a.serverFile.provenanceVersion === 'metadata-index-v1'), true);

    // 2. Idempotent repeat import
    const repeated = await request(port, 'POST', '/api/imports/server-directory', {
      rootPath: dataRoot, type: '遥操', preset: 'hdf5-sequence',
    }, cookie);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.createdCount, 0);
    assert.equal(repeated.body.existingCount, 2);

    // 3. Run QC -> passes cleanly AND suppresses auto-preview storm
    const qc = await request(port, 'POST', '/api/qc/run', { scope: '全部数据', template: '标准质检' }, cookie);
    assert.equal(qc.status, 201, JSON.stringify(qc.body));
    assert.equal(qc.body.previewJobs.length, 0);
    assert.equal(qc.body.batch.passed, 2);

    // 4. Run bundle diagnostics on HDF5 sequence (verifies seq.members bug fix + striding)
    const bundleId = imported.body.bundleId;
    const diag = await request(port, 'GET', `/api/bundles/${encodeURIComponent(bundleId)}/diagnostics`, null, cookie);
    assert.equal(diag.status, 200, JSON.stringify(diag.body));
    assert.equal(diag.body.episodeCount, 2);
    assert.ok(diag.body.outcomeTriage);
    assert.ok(diag.body.workspaceCoverage);

    // 5. Update NAS settings via /api/settings
    const saved = await request(port, 'POST', '/api/settings', {
      settings: { nas: { defaultIndexMode: 'strict', fastCache: false, autoPreviewAfterQc: true, maxScanFiles: 500000, diagnosticsMaxFramesPerEpisode: 64 } },
    }, cookie);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.settings.nas.defaultIndexMode, 'strict');
    assert.equal(saved.body.settings.nas.fastCache, false);
    assert.equal(saved.body.settings.nas.autoPreviewAfterQc, true);
    assert.equal(saved.body.settings.nas.maxScanFiles, 500000);
    assert.equal(saved.body.settings.nas.diagnosticsMaxFramesPerEpisode, 64);
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
