const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(root, 'serve.js'), 'utf8');
const ui = fs.readFileSync(path.join(root, 'assets', 'extensions.js'), 'utf8');

test('frontend assets are local and platform responses include security controls', () => {
  assert.doesNotMatch(index, /<script[^>]+src="https?:\/\//i);
  assert.match(index, /assets\/lucide\.min\.js/);
  assert.ok(fs.existsSync(path.join(root, 'assets', 'lucide.min.js')));
  assert.match(index, /rel="icon" href="\/assets\/favicon\.svg"/);
  assert.ok(fs.existsSync(path.join(root, 'assets', 'favicon.svg')));
  assert.match(server, /Content-Security-Policy/);
  assert.match(server, /X-Frame-Options/);
  assert.match(server, /X-Content-Type-Options/);
  assert.match(server, /交付包 SHA-256 与登记值不一致/);
  assert.match(ui, /assetLimit=500/);
  assert.match(ui, /\/api\/assets\/page/);
  assert.match(server, /\/api\/state\/summary/);
});
