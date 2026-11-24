const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const umiData = require('../tools/umi-data.cjs');

const root = path.resolve(__dirname, '..');
const python = path.join(root, 'runtime', 'python', 'Scripts', 'python.exe');

test('UMI legacy manifests can be upgraded to content SHA and detect file-set changes', { skip: !fs.existsSync(python) }, () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'umi-provenance-'));
  try {
    const sessionRoot = path.join(fixture, 'session_00001');
    execFileSync(python, ['-X', 'utf8', '-c', 'import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); from test_production_check import write_umi_session; write_umi_session(Path(sys.argv[2]))', path.join(root, 'tests'), sessionRoot], { windowsHide: true });
    const scan = umiData.scanUmiRoot(fixture);
    const manifest = umiData.buildUmiManifest(scan, { ...scan.sessions[0], episodeIndex: 0 }, { assetId: 'A', bundleId: 'B' });
    const manifestPath = path.join(fixture, 'legacy.json');
    const legacy = { ...manifest, fingerprint: manifest.metadataFingerprint, files: manifest.files.map(({ sha256, ...file }) => file) };
    delete legacy.metadataFingerprint;
    fs.writeFileSync(manifestPath, JSON.stringify(legacy));

    const upgraded = umiData.upgradeUmiManifest(manifestPath);
    assert.equal(upgraded.provenanceVersion, 'content-sha256-v1');
    const loaded = umiData.readUmiManifest(manifestPath);
    assert.equal(loaded.changed, false);
    assert.ok(loaded.members.every(member => /^[a-f0-9]{64}$/.test(member.sha256)));

    const mutable = path.join(sessionRoot, 'single_hand', 'Metadata', 'pc_metadata.json');
    const fixed = new Date('2026-01-01T00:00:00.000Z');
    fs.writeFileSync(mutable, '{}');
    fs.utimesSync(mutable, fixed, fixed);
    const beforeContent = umiData.scanUmiRoot(fixture).sessions[0].fingerprint;
    fs.writeFileSync(mutable, '[]');
    fs.utimesSync(mutable, fixed, fixed);
    const afterContent = umiData.scanUmiRoot(fixture).sessions[0].fingerprint;
    assert.notEqual(afterContent, beforeContent);

    fs.writeFileSync(path.join(sessionRoot, 'extra.txt'), 'new file');
    const changed = umiData.readUmiManifest(manifestPath);
    assert.equal(changed.changed, true);
    assert.deepEqual(changed.extraFiles, ['extra.txt']);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
