const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const p1 = require(path.join(root, 'tools', 'p1-compliance.cjs'));
const python = process.env.LEROBOT_PYTHON || path.join(root, 'runtime', 'python', 'Scripts', 'python.exe');
const officialPython = process.env.LEROBOT_OFFICIAL_PYTHON || path.join(root, 'runtime', 'lerobot', 'Scripts', 'python.exe');

function request(port, method, route, body, cookie = '') {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method,
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const ct = String(res.headers['content-type'] || '');
        resolve({ status: res.statusCode, headers: res.headers, body: ct.includes('application/json') ? JSON.parse(buffer.toString('utf8')) : buffer.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('p1-compliance unit: Cohen Kappa, deterministic stratified sampling, and secure file wipe', () => {
  const episodes = Array.from({ length: 10 }, (_, idx) => ({
    assetId: `AST-${idx}`,
    episodeIndex: idx,
    episodeId: `BND:EP-${String(idx).padStart(6, '0')}`,
    score: idx === 7 ? 88 : 100,
    hasExceptionReview: idx === 3,
    instruction: 'grasp cable',
    originalOutcome: idx % 2 === 0 ? 'success' : 'failure',
    annotator: 'Alice',
  }));
  const first = p1.selectSamplingEpisodes(episodes, { ratio: 0.3, seed: 'S1', prioritizeRisk: true });
  const second = p1.selectSamplingEpisodes(episodes, { ratio: 0.3, seed: 'S1', prioritizeRisk: true });
  assert.deepEqual(first.selected.map(i => i.assetId), second.selected.map(i => i.assetId));
  assert.equal(first.selected.length, 3);
  assert.equal(first.selected[0].priority, 'risk');
  assert.equal(first.selected[1].priority, 'risk');

  const metrics = p1.computeSamplingMetrics([
    { status: 'reviewed', verdict: 'pass', originalOutcome: 'success', reviewOutcome: 'success' },
    { status: 'reviewed', verdict: 'pass', originalOutcome: 'failure', reviewOutcome: 'failure' },
    { status: 'reviewed', verdict: 'pass', originalOutcome: 'success', reviewOutcome: 'success' },
    { status: 'reviewed', verdict: 'mismatch', originalOutcome: 'success', reviewOutcome: 'failure' },
  ], 0.9);
  assert.equal(metrics.passRate, 0.75);
  assert.equal(metrics.agreementRate, 0.75);
  assert.ok(typeof metrics.cohenKappa === 'number' && metrics.cohenKappa > 0 && metrics.cohenKappa < 1);
  assert.equal(metrics.passed, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-wipe-'));
  const target = path.join(tmp, 'secret.bin');
  fs.writeFileSync(target, 'top-secret-data-bytes');
  const wiped = p1.secureWipeFile(target, tmp);
  assert.equal(wiped.wiped, true);
  assert.equal(fs.existsSync(target), false);
  assert.ok(/^[a-f0-9]{64}$/.test(wiped.sha256Before));
  assert.throws(() => p1.secureWipeFile(path.join(os.tmpdir(), 'outside.bin'), tmp));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('P1 end-to-end: audit archive, privacy desensing, compliance gate, sampling, masked LeRobot delivery, and secure disposal', { timeout: 120000 }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-e2e-'));
  const dataDir = path.join(fixture, 'work');
  const sourceRoot = path.join(fixture, 'matching_cable');
  const source = path.join(sourceRoot, '68');
  fs.mkdirSync(source, { recursive: true });
  const createFrames = String.raw`
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from test_production_check import encoded_image, write_hdf5_episode
root = Path(sys.argv[2])
rgb = encoded_image(root, 'frame.jpg', 'mjpeg', 'yuvj420p', 'rgb24')
depth = encoded_image(root, 'depth.png', 'png', 'gray', 'gray')
for index, timestamp in enumerate([0, 50, 100]):
    write_hdf5_episode(root / 'matching_cable' / '68', f'{index}.hdf5', timestamp, rgb, depth)
`;
  execFileSync(python, ['-c', createFrames, path.join(root, 'tests'), fixture], { windowsHide: true });

  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, [path.join(root, 'serve.js')], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_WORK_DIR: dataDir, LEROBOT_PYTHON: python, LEROBOT_OFFICIAL_PYTHON: officialPython },
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    for (let attempt = 0; attempt < 80; attempt++) {
      try { if ((await request(port, 'GET', '/api/auth/status')).status === 200) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const setup = await request(port, 'POST', '/api/auth/setup', { name: 'LeadAdmin', email: 'lead@example.invalid', password: 'TestPass12345' });
    assert.equal(setup.status, 201);
    const cookie = setup.headers['set-cookie'][0].split(';')[0];

    // Enable strict P1 compliance / privacy / sampling gates
    const settingsRes = await request(port, 'POST', '/api/settings', {
      compliance: { requireComplianceGate: true, requirePrivacyScan: true, requireSamplingGate: true, samplingRatio: 0.5, samplingPassThreshold: 0.95 },
    }, cookie);
    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.body.settings.compliance.requireComplianceGate, true);

    // Import HDF5 sequence, run QC, submit & approve annotation
    const imported = await request(port, 'POST', '/api/imports/server-directory', { rootPath: sourceRoot, preset: 'hdf5-sequence', type: '遥操' }, cookie);
    assert.equal(imported.status, 201);
    const bundleId = imported.body.bundleId;
    const assetIds = imported.body.assets.map(item => item.id);

    const qc = await request(port, 'POST', '/api/qc/run', { scope: 'P1 质检', template: '标准质检', targetIds: assetIds }, cookie);
    assert.ok([200, 201].includes(qc.status));
    const submitAnn = await request(port, 'POST', '/api/annotations/standard', { groupKey: bundleId, instruction: 'grasp red cable safely', action: 'submit' }, cookie);
    assert.equal(submitAnn.status, 200);
    const approveAnn = await request(port, 'POST', '/api/annotations/standard', { groupKey: bundleId, instruction: 'grasp red cable safely', action: 'approve', note: 'ok' }, cookie);
    assert.equal(approveAnn.status, 200);

    // Gate must block acceptance before privacy + compliance + sampling are satisfied
    const blockedAccept = await request(port, 'POST', '/api/bundles/status', { id: bundleId, status: '待验收' }, cookie);
    assert.equal(blockedAccept.status, 409);

    // M4: Run privacy desensing with auto-plus-roi mask
    const desense = await request(port, 'POST', '/api/privacy/desense', {
      bundleId,
      mode: 'auto-plus-roi',
      style: 'mosaic',
      sampleStride: 1,
      staticRois: [{ camera: 'camera_0', x: 0, y: 0, w: 40, h: 40 }],
    }, cookie);
    assert.equal(desense.status, 200);
    assert.equal(desense.body.report.status, 'masked');
    assert.equal(desense.body.report.maskApplied, true);

    // M1: Submit compliance self-assessment
    const comp = await request(port, 'POST', '/api/bundles/compliance', {
      bundleId,
      sourceLegality: true,
      licenseType: '仅内部研发',
      privacyCleared: true,
      ethicsAndIpChecked: true,
      note: 'P1 合规核验通过',
    }, cookie);
    assert.equal(comp.status, 200);
    assert.equal(comp.body.compliance.approved, true);

    // M2: Create sampling review, enforce separation of duties, review with explicit self override, finalize
    const sampling = await request(port, 'POST', '/api/sampling/create', { bundleId, ratio: 1, seed: 'P1-SEED' }, cookie);
    assert.equal(sampling.status, 201);
    const samplingId = sampling.body.sampling.id;
    const sampledAssetId = sampling.body.sampling.items[0].assetId;

    const blockedSelf = await request(port, 'POST', '/api/sampling/review', { samplingId, assetId: sampledAssetId, verdict: 'pass' }, cookie);
    assert.equal(blockedSelf.status, 409);

    const reviewed = await request(port, 'POST', '/api/sampling/review', { samplingId, assetId: sampledAssetId, verdict: 'pass', allowSelfReview: true, note: '单人复核一致' }, cookie);
    assert.equal(reviewed.status, 200);
    const finalized = await request(port, 'POST', '/api/sampling/finalize', { samplingId }, cookie);
    assert.equal(finalized.status, 200);
    assert.equal(finalized.body.sampling.status, '已通过');
    assert.equal(finalized.body.sampling.metrics.passRatePercent, 100);

    // Check V6 nodes desensing & human_case_sample are done
    const stateRes = await request(port, 'GET', '/api/state', null, cookie);
    const v6 = stateRes.body.v6Workflows[bundleId];
    const allNodes = v6.groups.flatMap(g => g.nodes);
    assert.equal(allNodes.find(n => n.id === 'desensing').status, 'done');
    assert.equal(allNodes.find(n => n.id === 'human_case_sample').status, 'done');

    // Acceptance now succeeds
    assert.equal((await request(port, 'POST', '/api/bundles/status', { id: bundleId, status: '待验收' }, cookie)).status, 200);
    assert.equal((await request(port, 'POST', '/api/bundles/status', { id: bundleId, status: '已验收' }, cookie)).status, 200);

    // Deliver LeRobot v3.0 and verify privacy masks were applied during encoding
    const exported = await request(port, 'POST', '/api/exports', { name: 'P1-Masked-Delivery', assetIds, format: 'LeRobot' }, cookie);
    assert.equal(exported.status, 201);
    const lerobotOut = exported.body.job.conversions.lerobot;
    assert.equal(lerobotOut.ok, true);
    assert.equal(lerobotOut.privacyDesensing.applied, true);
    assert.ok(lerobotOut.privacyDesensing.maskedFrameViews >= 3);

    // M1: Verify persistent JSONL audit archive export
    const auditExport = await request(port, 'GET', '/api/audit/export?format=jsonl', null, cookie);
    assert.equal(auditExport.status, 200);
    assert.ok(String(auditExport.body).includes('执行视频隐私脱敏扫描'));
    assert.ok(String(auditExport.body).includes('提交合规自评估'));
    assert.ok(String(auditExport.body).includes('完结标注抽检单'));

    // M3: Three-step secure disposal (request -> approve -> execute -> certificate)
    const dispConflict = await request(port, 'POST', '/api/disposal/request', { bundleId, reasonCode: 'retention_expired', reasonDetail: '测试到期销毁', includeDeliveries: false }, cookie);
    assert.equal(dispConflict.status, 409);

    const dispReq = await request(port, 'POST', '/api/disposal/request', { bundleId, reasonCode: 'retention_expired', reasonDetail: '测试到期合规销毁', includeDeliveries: true }, cookie);
    assert.equal(dispReq.status, 201);
    const dispId = dispReq.body.disposal.id;

    // Cannot execute before approval
    assert.equal((await request(port, 'POST', '/api/disposal/execute', { id: dispId }, cookie)).status, 409);

    const dispApp = await request(port, 'POST', '/api/disposal/approve', { id: dispId, decision: 'approve', note: '同意销毁' }, cookie);
    assert.equal(dispApp.status, 200);
    assert.equal(dispApp.body.disposal.status, '已批准');

    const dispExec = await request(port, 'POST', '/api/disposal/execute', { id: dispId }, cookie);
    assert.equal(dispExec.status, 200);
    assert.equal(dispExec.body.disposal.status, '已销毁');
    assert.ok(dispExec.body.disposal.wipedManagedFileCount > 0);
    assert.equal(dispExec.body.disposal.externalSourceUntouched, true);
    assert.ok(fs.existsSync(path.join(source, '0.hdf5')), 'external HDF5 source remains untouched');

    const certRes = await request(port, 'GET', `/api/disposal/${encodeURIComponent(dispId)}/certificate`, null, cookie);
    assert.equal(certRes.status, 200);
    assert.equal(certRes.body.certificateSha256, dispExec.body.disposal.certificateSha256);
    assert.equal(certRes.body.wipeMethod, 'zero-fill-1pass-fsync-unlink');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
