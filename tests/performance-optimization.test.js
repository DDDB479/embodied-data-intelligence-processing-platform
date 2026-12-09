const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('performance patch enables parallel import hashing and cache-backed sampled QC', () => {
  const sequence = read('tools/hdf5-sequence.cjs');
  const worker = read('tools/server-directory-scan-worker.cjs');
  const production = read('tools/production_check.py');
  const server = read('serve.js');
  assert.match(sequence, /scanHdf5SequenceRootAsync/);
  assert.match(sequence, /hashConcurrency/);
  assert.match(worker, /scanHdf5SequenceRootAsync/);
  assert.match(production, /class EvidenceCache/);
  assert.match(production, /def sample_indexes/);
  assert.match(production, /visualMode/);
  assert.match(server, /qc-evidence-cache\.sqlite/);
  assert.match(server, /visualMode = template === '快速质检'/);
});

test('background progress is coalesced and preview encoding uses fast validation defaults', () => {
  const queue = read('tools/task-queue.cjs');
  const preview = read('tools/hdf5_preview.py');
  const conversion = read('tools/hdf5_sequence_convert.py');
  const official = read('tools/official_lerobot.py');
  const verifier = read('tools/verify_delivery.py');
  const server = read('serve.js');
  const index = read('index.html');
  assert.match(queue, /progressFlushMs/);
  assert.match(queue, /TASK_PROGRESS_FLUSH_MS/);
  assert.match(preview, /Image\.Resampling\.BICUBIC/);
  assert.match(preview, /'preset': 'superfast'/);
  assert.match(preview, /thread_count = 2/);
  assert.doesNotMatch(conversion, /file_path\.read_bytes\(\)/);
  assert.match(conversion, /ThreadPoolExecutor/);
  assert.match(official, /ThreadPoolExecutor/);
  assert.match(verifier, /ThreadPoolExecutor/);
  assert.match(server, /'--max-width', '480', '--crf', '30'/);
  assert.match(server, /3\.7\.0-teleop\.4/);
  assert.match(index, /extensions\.js\?v=20261209-v82/);
});

test('cross-host optimization handoff defines remaining work and acceptance gates', () => {
  const guide = read('docs/PERFORMANCE_OPTIMIZATION.md');
  const benchmark = read('tools/benchmark_hdf5_qc.py');
  assert.match(guide, /Episode 级 NVMe 源缓存/);
  assert.match(guide, /转换阶段内存与编码并发/);
  assert.match(guide, /任务资源池/);
  assert.match(guide, /测试与基准命令/);
  assert.match(guide, /不可破坏的约束/);
  assert.match(benchmark, /EvidenceCache/);
  assert.match(benchmark, /framesPerSecond/);
});

test('second optimization batch wires source cache, resource pools and row-level job events', () => {
  const sourceCache = read('tools/source-cache.cjs');
  const cachePruner = read('tools/prune-source-cache.cjs');
  const queue = read('tools/task-queue.cjs');
  const store = read('tools/platform-store.cjs');
  const server = read('serve.js');
  const extensions = read('assets/extensions.js');
  const hdf5Conversion = read('tools/hdf5_sequence_convert.py');
  const umiConversion = read('tools/umi_convert.py');
  assert.match(sourceCache, /ensureHdf5SequenceCache/);
  assert.match(sourceCache, /SOURCE_CACHE_MAX_GB|pruneCache/);
  assert.match(cachePruner, /retention-minutes/);
  assert.match(queue, /resourceLimits/);
  assert.match(queue, /RESOURCE_BY_KIND/);
  assert.match(store, /CREATE TABLE IF NOT EXISTS jobs/);
  assert.match(store, /job_events/);
  assert.match(server, /sourceCache: "episode-nvme-sha256-verified"/);
  assert.match(server, /jobEventsRoute/);
  assert.match(server, /historyLimit/);
  assert.match(extensions, /historyLimit=200/);
  assert.match(server, /LEROBOT_IMAGE_WRITER_THREADS/);
  assert.match(hdf5Conversion, /parallel_encoding/);
  assert.match(umiConversion, /parallel_encoding/);
});
