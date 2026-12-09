const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const root = path.resolve(__dirname, '..');

function request(port, method, route, body, cookie = '') {
  return new Promise((resolve, reject) => {
    const payload = body == null ? '' : Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { const raw = Buffer.concat(chunks), text = raw.toString('utf8'); resolve({ status: res.statusCode, headers: res.headers, body: String(res.headers['content-type']).includes('application/json') ? JSON.parse(text) : raw }); });
    });
    req.on('error', reject); req.end(payload);
  });
}

test('state filters cross-domain annotation history and supports asset pagination', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'state-scope-'));
  const listener = net.createServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, [path.join(root, 'serve.js')], { cwd: root, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_WORK_DIR: directory }, stdio: 'ignore', windowsHide: true });
  try {
    for (let attempt = 0; attempt < 60; attempt++) { try { if ((await request(port, 'GET', '/api/auth/status')).status === 200) break; } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
    const setup = await request(port, 'POST', '/api/auth/setup', { name: 'Owner', email: 'owner@example.invalid', password: 'OwnerPass12345' });
    const cookie = setup.headers['set-cookie'][0].split(';')[0];
    const settingsUpdate = await request(port, 'POST', '/api/settings', { settings: { hdf5: { robotProfile: 'r1pro', overexposureRatioMax: 0.35, blurVarianceMin: 12, jointVelocityMax: 40, jointAccelerationMax: 500, maxActionStateMae: 0.2, requireJointMetadata: true, requireCalibration: true } }, user: 'Owner' }, cookie);
    assert.equal(settingsUpdate.status, 200, JSON.stringify(settingsUpdate.body));
    assert.equal(settingsUpdate.body.settings.hdf5.robotProfile, 'r1pro');
    assert.equal(settingsUpdate.body.settings.hdf5.requireCalibration, true);
    const umiAsset = await request(port, 'POST', '/api/assets', { id: 'UMI-META', name: 'annotations.jsonl', type: 'UMI', bundleId: 'B-UMI', bundleName: 'UMI bundle', bundleRole: 'meta', relativePath: 'umi/meta/annotations.jsonl' }, cookie);
    assert.equal(umiAsset.status, 201, JSON.stringify(umiAsset.body));
    const teleAsset = await request(port, 'POST', '/api/assets', { id: 'TELE-META', name: 'annotations.jsonl', type: '遥操', bundleId: 'B-TELE', bundleName: 'Tele bundle', bundleRole: 'meta', relativePath: 'tele/meta/annotations.jsonl' }, cookie);
    assert.equal(teleAsset.status, 201, JSON.stringify(teleAsset.body));
    const teleContent = Buffer.from('{"episode_index":0,"instruction":"teleop secret"}\n');
    assert.equal((await request(port, 'PUT', '/api/assets/TELE-META/content', teleContent, cookie)).status, 201);
    assert.equal((await request(port, 'POST', '/api/imports/analyze', { bundleId: 'B-TELE' }, cookie)).status, 200);
    assert.equal((await request(port, 'POST', '/api/members', { name: 'UMI User', email: 'umi@example.invalid', role: '质量工程师', domain: 'UMI', password: 'UmiPass12345' }, cookie)).status, 201);
    const login = await request(port, 'POST', '/api/auth/login', { email: 'umi@example.invalid', password: 'UmiPass12345' });
    const umiCookie = login.headers['set-cookie'][0].split(';')[0];
    const scoped = await request(port, 'GET', '/api/state', null, umiCookie);
    assert.equal(scoped.status, 200);
    assert.deepEqual(scoped.body.assets.map(asset => asset.id), ['UMI-META']);
    assert.equal(scoped.body.annotationImports.some(item => item.bundleId === 'B-TELE'), false, JSON.stringify(scoped.body.annotationImports));
    assert.equal(scoped.body.legacyAnnotations.some(item => item.type === '遥操'), false);
    const summary = await request(port, 'GET', '/api/state/summary', null, umiCookie);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.assets.total, 1);
    assert.deepEqual(summary.body.assets.byType, { UMI: 1 });
    assert.equal(summary.body.bundles.total, 1);
    assert.equal(Array.isArray(summary.body.assets), false);
    const ownerSummary = await request(port, 'GET', '/api/state/summary', null, cookie);
    assert.equal(ownerSummary.body.assets.total, 2);
    assert.equal(ownerSummary.body.bundles.total, 2);
    const pageState = await request(port, 'GET', '/api/state?assetLimit=1', null, cookie);
    assert.equal(pageState.body.assets.length, 1);
    assert.equal(pageState.body.assetTotal, 2);
    assert.equal(pageState.body.assetsTruncated, true);
    const historyState = await request(port, 'GET', '/api/state?assetLimit=1&historyLimit=1', null, cookie);
    assert.equal(historyState.body.historyLimit, 1);
    assert.ok(historyState.body.qcBatches.length <= 1);
    assert.ok(historyState.body.runs.length <= 1);
    assert.ok(historyState.body.exports.length <= 1);
    const page = await request(port, 'GET', '/api/assets/page?offset=1&limit=1', null, cookie);
    assert.equal(page.status, 200);
    assert.equal(page.body.assets.length, 1);
    assert.equal(page.body.total, 2);
    assert.equal(page.body.nextOffset, 2);
    assert.equal(page.body.hasMore, false);
    const invalidPage = await request(port, 'GET', '/api/assets/page?offset=bad&limit=bad', null, cookie);
    assert.equal(invalidPage.status, 200);
    assert.equal(invalidPage.body.offset, 0);
    assert.equal(invalidPage.body.limit, 300);
  } finally {
    if (child.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
