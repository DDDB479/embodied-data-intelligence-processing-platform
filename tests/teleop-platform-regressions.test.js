const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('standalone teleoperation scripts use the independent port and service', () => {
  for (const file of ['开启局域网访问.bat', '关闭局域网访问.bat', 'update-platform.ps1']) {
    const source = read(file);
    assert.match(source, /4174/);
    assert.doesNotMatch(source, /4173/);
  }
  const updater = read('update-platform.ps1');
  assert.match(updater, /embodied-teleoperation/);
  assert.doesNotMatch(updater, /embodied-data-quality/);
});

test('episode KPI, navigation and embedded HDF5 exception logic are consistent', () => {
  const source = read('assets/extensions.js');
  assert.match(source, /episodeRegisteredKpi/);
  assert.match(source, /episodePendingKpi/);
  assert.match(source, /episodeBlockedKpi/);
  assert.match(source, /function updateEpisodeKpis\(\)/);
  assert.match(source, /renderEpisodeRows[\s\S]*updateEpisodeKpis\(\)/);
  assert.match(source, /navigate\('annotation'\)/);
  const annotationHandler = source.split(/\r?\n/).find(line => line.includes("dialog.querySelector('[data-episode-annotation]')"));
  assert.ok(annotationHandler);
  assert.doesNotMatch(annotationHandler, /document\.querySelector\('\.nav button\[data-page="annotation"\]'\)/);
  assert.match(source, /!isSequenceAsset\(asset\)&&!isUmiSessionAsset\(asset\)&&!videos\.length/);
});

test('teleoperation profile hides unrelated visible options and short charts use precise ticks', () => {
  const source = read('assets/extensions.js');
  const html = read('index.html');
  const styles = read('assets/extensions.css');
  assert.match(html, /name="platform-profile" content="teleoperation"/);
  assert.match(source, /function applyTeleopProfile\(\)/);
  assert.match(source, /TELEOP_ONLY\?\['遥操'\]/);
  assert.match(source, /signalTimeTick\(value,duration\)/);
  assert.match(source, /duration<1\?2:1/);
  assert.match(source, /TELEOP_ONLY\?'遥操数据已执行质检平均分'/);
  assert.match(source, /delivery-records-table/);
  assert.match(styles, /\.page-head\{display:flex/);
  assert.match(styles, /white-space:nowrap/);
});
