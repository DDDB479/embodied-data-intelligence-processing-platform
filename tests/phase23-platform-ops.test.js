const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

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

test('Phase 2 & 3 end-to-end: auto-segment, conversion preflight, robot route lock, assignment/workload, ledger & modules', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p23-ops-work-'));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p23-ops-data-'));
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
    for i in range(30):
        with h5py.File(str(ep / f'{i}.hdf5'), 'w') as h:
            h.create_dataset('timestamps', data=np.array([float(i * 50)], dtype=np.float64))
            v = np.full((16,), 0.25, dtype=np.float32)
            if 5 <= i <= 24:
                v[0] += (i - 5) * 0.06
                v[1] += np.sin((i - 5) * 0.2) * 0.12
                v[14] += min(4, max(0, i - 12)) * 0.12
            elif i > 24:
                v[0] += 19 * 0.06
                v[14] += 4 * 0.12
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
    assert.equal(health.version, '3.11.0');
    assert.equal(health.autoSegmentation, 'cpu-kinematic-v1');
    assert.equal(health.conversionProfiles, 'parameterized-preflight-v1');
    assert.equal(health.robotRouteGovernance, 'bind-lock-v1');
    assert.equal(health.modularArchitecture, 'core-and-extensions-v1');

    const setup = await request(port, 'POST', '/api/auth/setup', {
      name: '治理负责人', email: 'ops@example.com', password: 'StrongPassword#2026', role: '数据治理负责人', domain: '全部',
    });
    const cookie = setup.headers['set-cookie']?.[0]?.split(';')[0];

    const imported = await request(port, 'POST', '/api/imports/server-directory', {
      rootPath: dataRoot, type: '遥操', preset: 'hdf5-sequence', indexMode: 'fast',
    }, cookie);
    assert.equal(imported.status, 201);
    const bundleId = imported.body.bundleId;
    const [ep0, ep1] = imported.body.assets;

    // Run fast QC so both episodes pass
    const qc = await request(port, 'POST', '/api/qc/run', { scope: '全部数据', template: '快速质检' }, cookie);
    assert.equal(qc.status, 201, JSON.stringify(qc.body));
    assert.equal(qc.body.batch.passed, 2);

    // 1. CPU Auto-Segmentation: dry-run (0 mutation) -> human segment -> batch apply (protects human segment!)
    const dry = await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/auto-segment`, { dryRun: true }, cookie);
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.applied, false);
    assert.ok(dry.body.segments.length >= 2);

    const beforeCheck = await request(port, 'GET', `/api/episodes/${encodeURIComponent(ep0.id)}/segments`, null, cookie);
    assert.equal(beforeCheck.body.segments.length, 0);

    // Human saves manual segment on ep0
    const manual = await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/segments`, {
      segments: [{ startFrame: 5, endFrame: 20, label: 'success', note: '人工确认' }],
    }, cookie);
    assert.equal(manual.status, 200);

    // Batch apply with overwrite=false: must apply to ep1 and skip human-confirmed ep0
    const batchAuto = await request(port, 'POST', `/api/bundles/${encodeURIComponent(bundleId)}/auto-segment`, { dryRun: false, overwrite: false }, cookie);
    assert.equal(batchAuto.status, 200, JSON.stringify(batchAuto.body));
    assert.equal(batchAuto.body.appliedCount, 1);
    assert.equal(batchAuto.body.skippedHumanCount, 1);

    // 2. Grade ep0 = S, ep1 = A -> test Conversion Profiles + Preflight (S curated vs S+A)
    await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/qc-tier`, { tier: 'S' }, cookie);
    await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep1.id)}/qc-tier`, { tier: 'A' }, cookie);

    const profList = await request(port, 'GET', '/api/conversion-profiles', null, cookie);
    assert.equal(profList.status, 200);
    assert.ok(profList.body.profiles.some(p => p.id === 'PROF-S-CURATED'));

    const customProf = await request(port, 'POST', '/api/conversion-profiles', {
      name: '仅 S 级切片测试', qcPolicy: 'passed_only', qualityTiers: ['S'], segmentMode: 'split_segments', keepLabels: ['success'], tailPolicy: 'discard',
    }, cookie);
    assert.equal(customProf.status, 200);

    const preflightS = await request(port, 'POST', `/api/bundles/${encodeURIComponent(bundleId)}/preflight`, { profileId: customProf.body.profile.id }, cookie);
    assert.equal(preflightS.status, 200);
    assert.equal(preflightS.body.ready, true);
    assert.equal(preflightS.body.summary.eligibleEpisodes, 1);
    assert.equal(preflightS.body.summary.excludedEpisodes, 1);
    assert.equal(preflightS.body.summary.estimatedOutputFrames, 16); // frames 5..20 inclusive

    // 3. Robot SN & Directory Route Bind-Lock + Token Rotation
    const createdRoute = await request(port, 'POST', '/api/robots/routes', {
      sn: 'MARVIN-HZ-01', city: '湖州基地', model: 'marvin', sourceDirectoryRoute: dataRoot, lockImmediately: true,
    }, cookie);
    assert.equal(createdRoute.status, 201);
    assert.equal(createdRoute.body.route.locked, true);
    assert.ok(createdRoute.body.token.startsWith('rbt_'));

    // Mutating directory route while locked MUST return 409
    const lockedAttempt = await request(port, 'POST', '/api/robots/routes', {
      id: createdRoute.body.route.id, sn: 'MARVIN-HZ-01', sourceDirectoryRoute: path.join(dataRoot, 'mutated'),
    }, cookie);
    assert.equal(lockedAttempt.status, 409);

    // Rotate token works even while locked
    const rotated = await request(port, 'POST', `/api/robots/routes/${encodeURIComponent(createdRoute.body.route.id)}/rotate-token`, {}, cookie);
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.token, createdRoute.body.token);

    // Unlock allows updating route
    const unlocked = await request(port, 'POST', `/api/robots/routes/${encodeURIComponent(createdRoute.body.route.id)}/lock`, { locked: false }, cookie);
    assert.equal(unlocked.status, 200);
    assert.equal(unlocked.body.route.locked, false);

    // 4. Collaboration Assignment + My Todos + Deduplicated Workload Analytics
    const assigned = await request(port, 'POST', `/api/bundles/${encodeURIComponent(bundleId)}/assign`, {
      primaryOwner: '治理负责人', annotators: ['治理负责人', '标注员A'], reviewers: ['质检员B'], shift: 'day',
    }, cookie);
    assert.equal(assigned.status, 200);

    const todos = await request(port, 'GET', '/api/collaboration/todos', null, cookie);
    assert.equal(todos.status, 200);
    assert.equal(todos.body.todos.length, 1);
    assert.equal(todos.body.todos[0].bundleId, bundleId);

    const workload = await request(port, 'GET', '/api/analytics/workload?range=all', null, cookie);
    assert.equal(workload.status, 200);
    const leadRow = workload.body.members.find(m => m.name === '治理负责人');
    assert.equal(leadRow.assignedPrimaryBatches, 1);
    assert.equal(leadRow.assignedCollaboratorBatches, 0); // deduplicated! not double-counted
    assert.equal(leadRow.gradedS, 1);
    assert.equal(leadRow.gradedA, 1);
    assert.ok(workload.body.robots.some(r => r.robot.includes('MARVIN-HZ-01')));

    // 5. Operations Ledger & Core + Extension Modules
    const ledger = await request(port, 'GET', '/api/operations/ledger', null, cookie);
    assert.equal(ledger.status, 200);
    assert.equal(ledger.body.volumes.length, 3);
    assert.equal(ledger.body.bundles.length, 1);
    assert.equal(ledger.body.bundles[0].tierS, 1);

    const mods = await request(port, 'GET', '/api/modules', null, cookie);
    assert.equal(mods.status, 200);
    assert.equal(mods.body.coreCount, 6);
    assert.equal(mods.body.extensionCount, 8);

    // Core module cannot be disabled (409)
    const blockCore = await request(port, 'POST', '/api/modules/toggle', { id: 'core.quality', enabled: false }, cookie);
    assert.equal(blockCore.status, 409);

    // Optional extension can be disabled and re-enabled
    const disableExt = await request(port, 'POST', '/api/modules/toggle', { id: 'ops.auto-segment', enabled: false }, cookie);
    assert.equal(disableExt.status, 200);
    assert.equal(disableExt.body.module.enabled, false);
    const blockedAuto = await request(port, 'POST', `/api/episodes/${encodeURIComponent(ep0.id)}/auto-segment`, { dryRun: true }, cookie);
    assert.equal(blockedAuto.status, 409);
    await request(port, 'POST', '/api/modules/toggle', { id: 'ops.auto-segment', enabled: true }, cookie);

    // 6. Frontend UI tokens verified
    const extJs = fs.readFileSync(path.join(ROOT, 'assets', 'extensions.js'), 'utf8');
    for (const token of ['workflowCollabPanel', 'wfAutoSegDryRun', 'wbAutoSegDry', 'conversionProfilePanel', 'preflightRunBtn', 'robotRoutesPanel', 'opsGovernanceHub', 'opsModulesGrid']) {
      assert.ok(extJs.includes(token), `Missing Phase 2/3 UI token: ${token}`);
    }
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
