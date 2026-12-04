const assert = require('node:assert/strict');
const test = require('node:test');
const { parseJsonOutput } = require('../tools/command-output.cjs');

test('command JSON parser ignores progress and encoder noise', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true,"completed":3}'), { ok: true, completed: 3 });
  assert.deepEqual(parseJsonOutput('PROGRESS {"completed":1}\n[libx264] encoder ready\n{"ok":true,"cameras":4}\n'), { ok: true, cameras: 4 });
  assert.deepEqual(parseJsonOutput('[warning] before\n{"ok":true,"profile":"preview"}'), { ok: true, profile: 'preview' });
  assert.throws(() => parseJsonOutput('PROGRESS only'), /没有返回|无效 JSON/);
});
