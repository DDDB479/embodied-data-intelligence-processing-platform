const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const hdf5Sequence = require('../tools/hdf5-sequence.cjs');
const sourceCache = require('../tools/source-cache.cjs');

test('HDF5 Episode NVMe cache copies once, verifies every SHA and reuses the mirror', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-cache-'));
  try {
    const sourceRoot = path.join(root, 'matching_cable');
    const episode = path.join(sourceRoot, '68');
    fs.mkdirSync(episode, { recursive: true });
    for (let index = 0; index < 5; index++) fs.writeFileSync(path.join(episode, `${index}.hdf5`), Buffer.from(`cached-frame-${index}`));
    const scan = hdf5Sequence.scanHdf5SequenceRoot(sourceRoot);
    const sourceManifest = path.join(root, 'source-manifest.json');
    fs.writeFileSync(sourceManifest, JSON.stringify(hdf5Sequence.buildSequenceManifest(scan, scan.episodes[0], { assetId: 'A-CACHE', bundleId: 'B-CACHE' })));
    const cacheRoot = path.join(root, 'source-cache');
    const progress = [];
    const first = await sourceCache.ensureHdf5SequenceCache({ sourcePath: sourceManifest, assetId: 'A-CACHE', cacheRoot, copyConcurrency: 2, maxBytes: 30 * 1024 ** 3, onProgress: item => progress.push(item) });
    const second = await sourceCache.ensureHdf5SequenceCache({ sourcePath: sourceManifest, assetId: 'A-CACHE', cacheRoot, copyConcurrency: 2, maxBytes: 30 * 1024 ** 3 });
    assert.equal(first.cacheHit, false);
    assert.equal(second.cacheHit, true);
    assert.equal(progress.length, 5);
    const cached = hdf5Sequence.readSequenceManifest(second.manifestPath);
    assert.equal(cached.changed, false);
    assert.equal(cached.members.length, 5);
    assert.ok(cached.members.every(member => member.absolutePath.startsWith(path.join(cacheRoot, 'hdf5'))));
    assert.deepEqual(cached.members.map(member => member.sha256), hdf5Sequence.readSequenceManifest(sourceManifest).members.map(member => member.sha256));
    assert.deepEqual(fs.readFileSync(cached.members[2].absolutePath), Buffer.from('cached-frame-2'));
    const pruned = await sourceCache.pruneCache(cacheRoot, 1, '', 0);
    assert.equal(pruned.removed, 1);
    assert.equal(fs.existsSync(first.cacheBase), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('source cache rejects an Episode whose source file set changed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-cache-change-'));
  try {
    const episode = path.join(root, '68');
    fs.mkdirSync(episode, { recursive: true });
    fs.writeFileSync(path.join(episode, '0.hdf5'), 'one');
    const scan = hdf5Sequence.scanHdf5SequenceRoot(root);
    const sourceManifest = path.join(root, 'manifest.json');
    fs.writeFileSync(sourceManifest, JSON.stringify(hdf5Sequence.buildSequenceManifest(scan, scan.episodes[0], { assetId: 'A', bundleId: 'B' })));
    fs.writeFileSync(path.join(episode, '1.hdf5'), 'two');
    await assert.rejects(() => sourceCache.ensureHdf5SequenceCache({ sourcePath: sourceManifest, assetId: 'A', cacheRoot: path.join(root, 'cache'), maxBytes: 1024 ** 3 }), /已变化/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
