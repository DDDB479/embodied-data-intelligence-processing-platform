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
const { PlatformStore } = require(path.join(ROOT, 'tools', 'platform-store.cjs'));
const { TaskQueue } = require(path.join(ROOT, 'tools', 'task-queue.cjs'));

function request(port, method, urlPath, body, cookie) {
  return new Promise((resolve, reject) => {
    const raw = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': raw.length } : {}),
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

test('scanHdf5SequenceRootAsync produces identical SHA-256 fingerprints with bounded concurrency', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-async-scan-'));
  try {
    const ep = path.join(tmp, 'ep_0');
    fs.mkdirSync(ep, { recursive: true });
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(ep, `${i}.hdf5`), `payload-frame-${i}`);
    const syncScan = hdf5Sequence.scanHdf5SequenceRoot(tmp, { indexMode: 'strict' });
    let progressEvents = 0;
    const asyncScan = await hdf5Sequence.scanHdf5SequenceRootAsync(tmp, {
      indexMode: 'strict',
      hashConcurrency: 3,
      onProgress: () => { progressEvents++; },
    });
    assert.equal(progressEvents, 6);
    assert.equal(asyncScan.episodes[0].fingerprints, syncScan.episodes[0].fingerprints);
    assert.equal(asyncScan.provenanceVersion, 'content-sha256-v1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PlatformStore row-level jobs table and TaskQueue resource-pool scheduling', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-queue-'));
  try {
    const store = new PlatformStore(tmp, {
      state: () => ({ assets: [] }),
      auth: () => ({ sessionSecret: 'secret', users: [], nodeCredentials: [] }),
    });
    let maxIoConcurrent = 0, curIo = 0;
    let maxEncodeConcurrent = 0, curEncode = 0;
    const queue = new TaskQueue(store, async (job, progress) => {
      if (job.kind === 'backup') {
        curIo++; maxIoConcurrent = Math.max(maxIoConcurrent, curIo);
        progress({ completed: 1, total: 2, message: 'half' });
        await new Promise(r => setTimeout(r, 60));
        curIo--;
      } else {
        curEncode++; maxEncodeConcurrent = Math.max(maxEncodeConcurrent, curEncode);
        await new Promise(r => setTimeout(r, 50));
        curEncode--;
      }
      return { done: true };
    }, { progressFlushMs: 10, resourceLimits: { io: 2, encode: 1 } });

    const user = { id: 'u1', name: 'Tester', sessionVersion: 1 };
    const j1 = queue.enqueue('backup', { slot: 1 }, user);
    const j2 = queue.enqueue('backup', { slot: 2 }, user);
    const j3 = queue.enqueue('preview', { assetId: 'A1' }, user);
    const j4 = queue.enqueue('preview', { assetId: 'A2' }, user);

    for (let i = 0; i < 60; i++) {
      if (queue.list().every(j => j.status === 'succeeded')) break;
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(queue.list().every(j => j.status === 'succeeded'), true);
    assert.equal(maxIoConcurrent, 2);
    assert.equal(maxEncodeConcurrent, 1);
    assert.ok(store.jobEvents(j1.id).length >= 2);
    assert.ok(j2.id && j3.id && j4.id);
    queue.stop();
    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 1 HTTP APIs: S/A tiering, batch tiering, temporal segments, graded QC template & UI hooks', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-api-work-'));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-api-data-'));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const py = findPython();
  const gen = `
import av, h5py, numpy as np
from pathlib import Path
root = Path(${JSON.stringify(dataRoot)})
rgb_tmp = root / '_rgb.jpg'
with av.open(str(rgb_tmp), mode='w') as c:
    s = c.add_stream('mjpeg', rate=1); s.width = 640; s.height = 480; s.pix_fmt = 'yuvj420p'
    arr = np.full((480, 640, 3), 128, dtype=np.uint8); arr[::4, ::4, 0] = 220
    for p in s.encode(av.VideoFrame.from_ndarray(arr, format='rgb24')): c.mux(p)
    for p in s.encode(): c.mux(p)
rgb = np.frombuffer(rgb_tmp.read_bytes(), dtype=np.uint8); rgb_tmp.unlink()
dep_tmp = root / '_dep.png'
with av.open(str(dep_tmp), mode='w') as c:
    s = c.add_stream('png', rate=1); s.width = 640; s.height = 480; s.pix_fmt = 'gray'
    arr = np.full((480, 640), 120, dtype=np.uint8)
    for p in s.encode(av.VideoFrame.from_ndarray(arr, format='gray')): c.mux(p)
    for p in s.encode(): c.mux(p)
dep = np.frombuffer(dep_tmp.read_bytes(), dtype=np.uint8); dep_tmp.unlink()
for ep_idx in range(2):
    ep = root / f'ep_{ep_idx}'; ep.mkdir()
    for i in range(4):
        with h5py.File(str(ep / f'{i}.hdf5'), 'w') as h:
            h.create_dataset('timestamps', data=np.array([float(i * 50)], dtype=np.float64))
            v = np.full((16,), 0.2 + i * 0.05, dtype=np.float32)
            h.create_dataset('puppet/joint_position', data=v)
            h.create_dataset('master/joint_position', data=v + 0.005)
            h.create_dataset('master/eef', data=np.full((28,), 0.2, dtype=np.float32))
            h.create_dataset('puppet/eef', data=np.full((28,), 0.2, dtype=np.float32))
            h.create_dataset('puppet/joint_effort', data=np.full((16,), 0.5, dtype=np.float32))
            h.create_dataset('puppet/6f', data=np.zeros((12,), dtype=np.float32))
            for cam in ('camera_0', 'camera_1', 'camera_2', 'camera_3'):
                h.create_dataset(f'observations/rgb_images/{cam}', data=rgb)
            for cam in ('camera_1', 'camera_2'):
                h.create_dataset(f'observations/depth_images/{cam}', data=dep)
`;
  execFileSync(py, ['-c', gen], { cwd: ROOT, stdio: 'pipe' });

  const child = spawn(process.execPath, [path.join(ROOT, 'serve.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_WORK_DIR: workDir, AUTO_PREVIEW_AFTER_QC: 'off' },
    stdio: 'pipe',
  });

  try {
    const health = await waitForHealth(port);
    assert.match(health.version, /^3\.\d+\.\d+$/);
    assert.equal(health.gradedImageSampling, 'template-aware-v1');
    assert.equal(health.taskResourcePool, 'row-level-sqlite-v1');
    assert.equal(health.keyboardQcWorkbench, 'multi-track-tier-v1');

    const setup = await request(port, 'POST', '/api/auth/setup', {
      name: '平台负责人', email: 'lead@example.com', password: 'StrongPassword#2026', role: '数据治理负责人', domain: '全部',
    });
    const cookie = setup.headers['set-cookie']?.[0]?.split(';')[0];

    const imported = await request(port, 'POST', '/api/imports/server-directory', {
      rootPath: dataRoot, type: '遥操', preset: 'hdf5-sequence',
    }, cookie);
    assert.equal(imported.status, 201);
    const [ep0, ep1] = imported.body.assets;

    // 1. Run sync-only QC template -> verifies graded image sampling (0 RGB decoded)
    const qcSync = await request(port, 'POST', '/api/qc/run', { scope: '全部数据', template: '仅同步检测' }, cookie);
    assert.equal(qcSync.status, 201, JSON.stringify(qcSync.body));
    const checkedEp0 = qcSync.body.assets.find(a => a.id === ep0.id);
    assert.equal(checkedEp0.inspection.production.hdf5.imageSampling.mode, 'sync');
    assert.equal(checkedEp0.inspection.production.hdf5.metrics.rgbDecodedImages, 0);

    // 2. Single episode S/A/fail grading + invalid tier rejection
    const tierS = await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/qc-tier`, { tier: 'S', note: '轨迹顺滑' }, cookie);
    assert.equal(tierS.status, 200);
    assert.equal(tierS.body.qualityTier, 'S');
    const badTier = await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/qc-tier`, { tier: 'Z' }, cookie);
    assert.equal(badTier.status, 400);

    // 3. Batch grading
    const batchTier = await request(port, 'POST', '/api/episodes/qc-tier-batch', { assetIds: [ep0.id, ep1.id], tier: 'A' }, cookie);
    assert.equal(batchTier.status, 200);
    assert.equal(batchTier.body.count, 2);
    assert.equal(batchTier.body.tier, 'A');

    // 4. Temporal multi-segment annotation CRUD + validation
    const savedSegs = await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/segments`, {
      segments: [
        { startFrame: 2, endFrame: 3, label: 'tail', note: '收尾' },
        { startFrame: 0, endFrame: 1, label: 'success', note: '抓取成功' },
      ],
    }, cookie);
    assert.equal(savedSegs.status, 200);
    assert.equal(savedSegs.body.segments.length, 2);
    assert.equal(savedSegs.body.segments[0].startFrame, 0); // auto-sorted

    const fetchedSegs = await request(port, 'GET', `/api/episodes/${encodeURIComponent(ep0.id)}/segments`, null, cookie);
    assert.equal(fetchedSegs.status, 200);
    assert.equal(fetchedSegs.body.qualityTier, 'A');
    assert.equal(fetchedSegs.body.segments.length, 2);

    const badSegs = await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/segments`, {
      segments: [{ startFrame: 3, endFrame: 1, label: 'success' }],
    }, cookie);
    assert.equal(badSegs.status, 400);

    // 5. Frontend workbench markup & shortcut bindings check
    const extJs = fs.readFileSync(path.join(ROOT, 'assets', 'extensions.js'), 'utf8');
    for (const token of ['episodeWorkbenchPanel', 'wbTimelineBar', 'wbTierS', 'wbTierA', 'episodeBatchTierBar', 'wbShortcutBar', 'marvin', 'telebotw']) {
      assert.ok(extJs.includes(token), `Missing UI workbench token: ${token}`);
    }
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
