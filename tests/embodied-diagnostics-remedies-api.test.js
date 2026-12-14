const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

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
  for (let i = 0; i < 60; i++) {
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

test('Phase 1-3 HTTP APIs: health capabilities, custom rules, diagnostics, recipe and remedy preview', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'embodied-p23-'));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const pyExe = findPython();
  const child = spawn(process.execPath, [path.join(ROOT, 'serve.js')], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_WORK_DIR: workDir, LEROBOT_PYTHON: pyExe },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const health = await waitForHealth(port);
    assert.equal(health.physicsQc, 'embodied-physics-v1');
    assert.equal(health.visualQc, 'pure-numpy-visual-v1');
    assert.equal(health.datasetDiagnostics, 'layer3-triage-and-layer4-toxicity-v1');
    assert.equal(health.signalRemedies, 'reversible-geometry-safe-recipe-v1');
    assert.equal(health.customTeamRules, 'declarative-json-v1');

    // 初始化管理员并登录
    const setup = await request(port, 'POST', '/api/auth/setup', { name: '管理员', email: 'admin@example.invalid', password: 'Password123!' });
    assert.equal(setup.status, 201, JSON.stringify(setup.body));
    const cookie = (setup.headers['set-cookie'] || [])[0].split(';')[0];

    // 生成 4 条 Parquet Episode（其中 ep-3 极短触发 aborted_short，ep-2 含单帧毛刺，全批次 3 帧硬件滞后）
    const fixtureDir = path.join(workDir, 'parquets');
    fs.mkdirSync(fixtureDir, { recursive: true });
    execFileSync(findPython(), ['-c', `
import json, pathlib, numpy as np, pyarrow as pa, pyarrow.parquet as pq
out = pathlib.Path(r'${fixtureDir.replaceAll('\\', '\\\\')}')
t = np.linspace(0, 3.0, 90)
action = np.column_stack([np.sin(2*np.pi*0.4*t + d*0.5)*1.2 for d in range(5)] + [np.where((t>=0.8)&(t<=2.2), 1.0, 0.0)])
state_lag = np.vstack([np.repeat(action[:1], 3, axis=0), action[:-3]])
for ep, n in [(0, 90), (1, 90), (2, 90), (3, 18)]:
    s = state_lag[:n].copy()
    a = action[:n].copy()
    if ep == 2:
        s[40, 1] += 9.0
    table = pa.table({
        'timestamp': [round(i/30.0, 6) for i in range(n)],
        'frame_index': list(range(n)),
        'episode_index': [ep]*n,
        'index': list(range(n)),
        'task_index': [0]*n,
        'observation.state': s.tolist(),
        'action': a.tolist(),
    })
    pq.write_table(table, out / f'episode_{ep:06d}.parquet')
`]);

    // 通过标准分片上传接口入库 4 个 Parquet
    const bundleId = 'BND-P23-TEST';
    const assetIds = [];
    for (let ep = 0; ep < 4; ep++) {
      const file = path.join(fixtureDir, `episode_${String(ep).padStart(6, '0')}.parquet`);
      const buf = fs.readFileSync(file);
      const id = `AST-P23-${ep}`;
      const rel = `data/chunk-000/episode_${String(ep).padStart(6, '0')}.parquet`;
      const created = await request(port, 'POST', '/api/assets', {
        id,
        name: path.basename(rel),
        relativePath: rel,
        type: '遥操',
        format: 'PARQUET',
        bundleId,
        bundleName: 'SO-101 测试批',
        bundleRole: 'trajectory',
        bundlePreset: 'parquet',
        episodeIndex: ep,
      }, cookie);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assetIds.push(id);
      const session = await request(port, 'POST', '/api/uploads', { assetId: id, name: path.basename(rel), size: buf.length, key: crypto.createHash('sha256').update(rel).digest('hex') }, cookie);
      assert.equal(session.status, 201, JSON.stringify(session.body));
      const part = await request(port, 'PATCH', `/api/uploads/${session.body.upload.id}`, buf, cookie, { 'Content-Type': 'application/octet-stream', 'Upload-Offset': '0' });
      assert.equal(part.status, 200, JSON.stringify(part.body));
      const done = await request(port, 'POST', `/api/uploads/${session.body.upload.id}/complete`, {}, cookie);
      assert.equal(done.status, 201, JSON.stringify(done.body));
    }

    // 1. 验证设置更新保留 hdf5/umi 并启用 customRules
    const updSettings = await request(port, 'POST', '/api/settings', {
      physics: { profile: 'balanced', robotProfile: 'auto' },
      customRules: { enabled: true, minFrames: 30 },
    }, cookie);
    assert.equal(updSettings.status, 200, JSON.stringify(updSettings.body));
    assert.equal(updSettings.body.settings.customRules.enabled, true);
    assert.equal(updSettings.body.settings.customRules.minFrames, 30);
    assert.ok(updSettings.body.settings.hdf5?.gapAbsoluteMs, 'hdf5 设置必须保留');

    // 2. 运行服务端质检：ep-2 命中毛刺(高)，ep-3 命中自定义厂规 minFrames(中)，ep-0/1 同批次 3 帧硬件滞后自动标定为信息(通过)
    const qc = await request(port, 'POST', '/api/qc/run', { scope: '全部数据', template: '标准质检', targetIds: assetIds }, cookie);
    assert.equal(qc.status, 201, JSON.stringify(qc.body));
    const byId = new Map(qc.body.assets.map(a => [a.id, a]));
    assert.equal(byId.get(assetIds[0]).status, '已通过', JSON.stringify({ asset: byId.get(assetIds[0]), issues: qc.body.issues }));
    assert.equal(byId.get(assetIds[2]).status, '问题', JSON.stringify({ asset: byId.get(assetIds[2]), issues: qc.body.issues }));
    assert.equal(byId.get(assetIds[3]).status, '待深检', JSON.stringify({ asset: byId.get(assetIds[3]), issues: qc.body.issues }));

    // 3. 调用 Phase 2 批次级诊断 API
    const diag = await request(port, 'GET', `/api/bundles/${encodeURIComponent(bundleId)}/diagnostics`, null, cookie);
    assert.equal(diag.status, 200, JSON.stringify(diag.body));
    assert.equal(diag.body.ok, true);
    assert.equal(diag.body.episodeCount, 4);
    assert.ok(diag.body.outcomeTriage.suspectedAssetIds.includes(assetIds[3]), '极短 Episode 应被成败初筛置顶');
    assert.ok(diag.body.workspaceCoverage.gridSize === 8);

    // 4. 调用 Phase 3 单条修片预览 API（修复 ep-2 第 40 帧毛刺）
    const preview = await request(port, 'POST', `/api/episodes/${encodeURIComponent(assetIds[2])}/remedy-preview`, {
      recipe: { autoRepairSpikes: true, lagShift: 3, smooth: { window: 5, polyorder: 2, columns: ['action'] } },
    }, cookie);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.before.spikeCount, 1);
    assert.equal(preview.body.after.spikeCount, 0);
    assert.ok(preview.body.overlay.length > 0);

    // 5. 保存与读取批次可逆修片 Recipe
    const saved = await request(port, 'POST', `/api/bundles/${encodeURIComponent(bundleId)}/recipe`, {
      recipe: { episodes: { [assetIds[2]]: { autoRepairSpikes: true, lagShift: 3 } } },
    }, cookie);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const fetched = await request(port, 'GET', `/api/bundles/${encodeURIComponent(bundleId)}/recipe`, null, cookie);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.recipe.episodes[assetIds[2]].autoRepairSpikes, true);
  } finally {
    child.kill();
    await new Promise(resolve => setTimeout(resolve, 250));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
