const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const extensions = fs.readFileSync(path.join(root, 'assets', 'extensions.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'assets', 'extensions.css'), 'utf8');

test('frontend exposes responsive, keyboard and filter feedback controls', () => {
  assert.match(index, /:focus-visible/);
  assert.match(index, /event\.key!=='Escape'/);
  assert.match(index, /@media\(max-width:520px\)/);
  assert.match(index, /\.layout-bottom>\*.*min-width:0/);
  assert.match(extensions, /id="assetClearFilters"/);
  assert.match(extensions, /id="episodeClearFilters"/);
  assert.match(extensions, /data-task-kpi-filter="failed"/);
  assert.match(extensions, /\['active','执行中 \/ 排队'\]/);
  assert.match(styles, /\.ext-kpi\.kpi-filter/);
  assert.match(styles, /\.pagination-result/);
  assert.match(extensions, /\/signals\?maxPoints=1600/);
  assert.match(extensions, /State \/ Action 数值轨迹/);
  assert.match(extensions, /质量分数分布/);
  assert.match(styles, /\.qc-score-summary/);
  assert.match(extensions, /id="batchDiagnosticsSection"/);
  assert.match(extensions, /workspace-heatmap-grid/);
  assert.match(extensions, /episodePhysicsRefineryPanel/);
  assert.match(extensions, /id="remedyPreviewResult"/);
  assert.match(extensions, /id="physicsRobotProfile"/);
  assert.match(extensions, /id="customRulesEnabled"/);
  assert.match(extensions, /id="customChannelBounds"/);
  assert.match(styles, /\.batch-diag-panel/);
  assert.match(styles, /\.workspace-heatmap-grid/);
  assert.match(styles, /\.refinery-panel/);
  assert.match(styles, /\.custom-rules-divider/);
});
