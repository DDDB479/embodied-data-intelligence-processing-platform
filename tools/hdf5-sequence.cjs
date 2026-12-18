const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HDF5_EXTENSIONS = new Set(['.h5', '.hdf5']);
const MAX_ALLOWED_SCAN_FILES = 5000000;

function isWithinRoot(candidate, rootDir, { allowEqual = false } = {}) {
  let resolvedRoot = path.resolve(rootDir);
  let resolvedCandidate = path.resolve(candidate);
  if (process.platform === 'win32') {
    resolvedRoot = resolvedRoot.toLowerCase();
    resolvedCandidate = resolvedCandidate.toLowerCase();
  }
  if (resolvedCandidate === resolvedRoot) return allowEqual;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return resolvedCandidate.startsWith(prefix);
}

function safeRootName(rootPath) {
  const base = path.basename(rootPath);
  if (base) return base;
  const cleaned = String(rootPath || '').replace(/[\\/:]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'nas-root';
}

function naturalCompare(left, right) {
  return String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: 'base' });
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = fs.openSync(filePath, 'r');
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytesRead));
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest('hex');
}

async function sha256FileAsync(filePath) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = await fs.promises.open(filePath, 'r');
  try {
    let bytesRead;
    while ((bytesRead = (await descriptor.read(buffer, 0, buffer.length, null)).bytesRead) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await descriptor.close();
  }
  return hash.digest('hex');
}

function metadataFingerprint(files) {
  return sha256(JSON.stringify(files.map(file => [file.relativePath, file.size, file.mtimeMs])));
}

function sequenceFingerprint(files) {
  if (files.every(file => /^[a-f0-9]{64}$/.test(String(file.sha256 || '')))) {
    return sha256(JSON.stringify(files.map(file => [file.relativePath, file.size, file.sha256])));
  }
  return metadataFingerprint(files);
}

function scanHdf5SequenceRoot(input, options = {}) {
  const normalized = String(input || '').trim().replace(/^["']|["']$/g, '').trim();
  const rootPath = path.resolve(normalized);
  const stat = fs.statSync(rootPath);
  if (!stat.isDirectory()) throw new Error('服务端数据路径必须是目录');
  const maxFiles = Math.max(1, Math.min(Number(options.maxFiles || process.env.MAX_SCAN_FILES || 250000), MAX_ALLOWED_SCAN_FILES));
  const indexMode = String(options.indexMode || 'strict').toLowerCase() === 'fast' ? 'fast' : 'strict';
  const provenanceVersion = indexMode === 'fast' ? 'metadata-index-v1' : 'content-sha256-v1';
  const files = [];

  function walk(directory) {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => naturalCompare(left.name, right.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || ['$RECYCLE.BIN', 'System Volume Information'].includes(entry.name)) continue;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(absolutePath);
        continue;
      }
      if (!entry.isFile() || !HDF5_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      const info = fs.statSync(absolutePath);
      if (!info.isFile() || info.size <= 0) continue;
      files.push({
        absolutePath,
        relativePath: path.relative(rootPath, absolutePath).replaceAll('\\', '/'),
        size: info.size,
        mtimeMs: Math.trunc(info.mtimeMs),
        sha256: indexMode === 'fast' ? null : sha256File(absolutePath),
      });
      if (files.length > maxFiles) throw new Error(`目录内 HDF5 文件超过 ${maxFiles} 个，请分批导入或在设置/MAX_SCAN_FILES 中调高上限`);
    }
  }

  walk(rootPath);
  if (!files.length) throw new Error('目录内没有可导入的 HDF5 文件');
  const rootName = safeRootName(rootPath);
  const grouped = new Map();
  for (const file of files) {
    const parent = path.posix.dirname(file.relativePath);
    const relativePath = parent === '.' ? rootName : parent;
    if (!grouped.has(relativePath)) grouped.set(relativePath, []);
    grouped.get(relativePath).push(file);
  }
  const episodes = [...grouped.entries()].map(([relativePath, members], index) => {
    members.sort((left, right) => naturalCompare(path.posix.basename(left.relativePath), path.posix.basename(right.relativePath)));
    const isRootEpisode = members.every(member => path.posix.dirname(member.relativePath) === '.');
    const prefixed = members.map(member => ({
      relativePath: isRootEpisode ? path.posix.basename(member.relativePath) : path.posix.relative(relativePath, member.relativePath),
      size: member.size,
      mtimeMs: member.mtimeMs,
      sha256: member.sha256,
    }));
    const directory = isRootEpisode ? rootPath : path.resolve(rootPath, ...relativePath.split('/'));
    return {
      episodeIndex: index,
      relativePath,
      name: path.posix.basename(relativePath),
      directory,
      fileCount: members.length,
      totalBytes: members.reduce((sum, member) => sum + member.size, 0),
      firstFile: members[0].relativePath,
      lastFile: members[members.length - 1].relativePath,
      fingerprints: sequenceFingerprint(prefixed),
      metadataFingerprint: metadataFingerprint(prefixed),
      indexMode,
      provenanceVersion,
      files: members,
    };
  }).sort((left, right) => naturalCompare(left.relativePath, right.relativePath));
  episodes.forEach((episode, index) => { episode.episodeIndex = index; });
  return {
    schemaVersion: 1,
    profile: 'hdf5-frame-sequence-v1',
    indexMode,
    provenanceVersion,
    rootPath,
    rootName,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    episodeCount: episodes.length,
    episodes,
  };
}

async function scanHdf5SequenceRootAsync(input, options = {}) {
  const requestedMode = String(options.indexMode || 'strict').toLowerCase() === 'fast' ? 'fast' : 'strict';
  if (requestedMode === 'fast') {
    return scanHdf5SequenceRoot(input, { ...options, indexMode: 'fast' });
  }
  const scan = scanHdf5SequenceRoot(input, { ...options, indexMode: 'fast' });
  const files = scan.episodes.flatMap(episode => episode.files);
  const concurrency = Math.max(1, Math.min(8, Number(options.hashConcurrency || process.env.HASH_CONCURRENCY || 2)));
  let cursor = 0, completed = 0;
  const worker = async () => {
    while (cursor < files.length) {
      const file = files[cursor++];
      file.sha256 = await sha256FileAsync(file.absolutePath);
      completed++;
      options.onProgress?.({ completed, total: files.length, relativePath: file.relativePath });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
  scan.indexMode = 'strict';
  scan.provenanceVersion = 'content-sha256-v1';
  for (const episode of scan.episodes) {
    episode.files.sort((left, right) => naturalCompare(path.posix.basename(left.relativePath), path.posix.basename(right.relativePath)));
    const isRootEpisode = path.resolve(episode.directory) === path.resolve(scan.rootPath);
    const prefixed = episode.files.map(member => ({
      relativePath: isRootEpisode ? path.posix.basename(member.relativePath) : path.posix.relative(episode.relativePath, member.relativePath),
      size: member.size,
      mtimeMs: member.mtimeMs,
      sha256: member.sha256,
    }));
    episode.fingerprints = sequenceFingerprint(prefixed);
    episode.metadataFingerprint = metadataFingerprint(prefixed);
    episode.indexMode = 'strict';
    episode.provenanceVersion = 'content-sha256-v1';
  }
  return scan;
}

function buildSequenceManifest(scan, episode, metadata = {}) {
  if (!scan || !episode) throw new Error('缺少 HDF5 序列扫描结果');
  const isRootEpisode = path.resolve(episode.directory) === path.resolve(scan.rootPath);
  const indexMode = episode.indexMode || scan.indexMode || (episode.files.every(file => /^[a-f0-9]{64}$/.test(String(file.sha256 || ''))) ? 'strict' : 'fast');
  const provenanceVersion = episode.provenanceVersion || scan.provenanceVersion || (indexMode === 'fast' ? 'metadata-index-v1' : 'content-sha256-v1');
  return {
    schemaVersion: 1,
    profile: scan.profile,
    indexMode,
    provenanceVersion,
    sourceRoot: scan.rootPath,
    relativePath: episode.relativePath,
    directory: episode.directory,
    assetId: metadata.assetId || null,
    bundleId: metadata.bundleId || null,
    episodeIndex: Number(episode.episodeIndex),
    fileCount: Number(episode.fileCount),
    totalBytes: Number(episode.totalBytes),
    fingerprint: episode.fingerprints,
    metadataFingerprint: episode.metadataFingerprint,
    files: episode.files.map(file => ({
      relativePath: isRootEpisode ? path.posix.basename(file.relativePath) : path.posix.relative(episode.relativePath, file.relativePath),
      sourceRelativePath: file.relativePath,
      size: file.size,
      mtimeMs: file.mtimeMs,
      sha256: file.sha256 || null,
    })),
  };
}

function readSequenceManifest(manifestPath) {
  const file = path.resolve(manifestPath);
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.profile !== 'hdf5-frame-sequence-v1' || !Array.isArray(manifest.files) || !manifest.files.length) throw new Error('HDF5 序列清单无效');
  const sourceRoot = path.resolve(manifest.sourceRoot);
  const planned = manifest.files.map(item => {
    const relativePath = String(item.relativePath || '').replaceAll('\\', '/');
    const sourceRelativePath = String(item.sourceRelativePath || '').replaceAll('\\', '/');
    if (!relativePath || !sourceRelativePath || sourceRelativePath.startsWith('/') || sourceRelativePath.split('/').includes('..')) throw new Error('HDF5 序列清单包含非法路径');
    const absolutePath = path.resolve(sourceRoot, ...sourceRelativePath.split('/'));
    if (!isWithinRoot(absolutePath, sourceRoot)) throw new Error('HDF5 序列文件越过源目录');
    return { ...item, relativePath, sourceRelativePath, absolutePath };
  });
  const episodeDirectory = path.resolve(manifest.directory || path.dirname(planned[0].absolutePath));
  if (!isWithinRoot(episodeDirectory, sourceRoot, { allowEqual: true })) throw new Error('HDF5 Episode 目录越过源根目录');
  const actual = fs.readdirSync(episodeDirectory, { withFileTypes: true })
    .filter(entry => entry.isFile() && HDF5_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map(entry => {
      const absolutePath = path.join(episodeDirectory, entry.name);
      const stat = fs.statSync(absolutePath);
      return { relativePath: entry.name, absolutePath, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    }).filter(entry => entry.size > 0)
    .sort((left, right) => naturalCompare(left.relativePath, right.relativePath));
  const actualByPath = new Map(actual.map(entry => [entry.absolutePath, entry]));
  const members = planned.map(item => {
    const found = actualByPath.get(item.absolutePath);
    if (!found && !fs.existsSync(item.absolutePath)) throw new Error(`HDF5 序列文件不存在：${item.sourceRelativePath}`);
    return found ? { ...item, size: found.size, mtimeMs: found.mtimeMs } : item;
  });
  const expectedNames = new Set(members.map(member => member.relativePath));
  const actualNames = new Set(actual.map(entry => entry.relativePath));
  const missingFiles = [...expectedNames].filter(name => !actualNames.has(name));
  const extraFiles = [...actualNames].filter(name => !expectedNames.has(name));
  const actualMetadataFingerprint = metadataFingerprint(actual);
  const expectedMetadataFingerprint = manifest.metadataFingerprint || manifest.fingerprint;
  const changed = missingFiles.length > 0 || extraFiles.length > 0 || actualMetadataFingerprint !== expectedMetadataFingerprint;
  const hasAllHashes = members.every(member => /^[a-f0-9]{64}$/.test(String(member.sha256 || '')));
  const provenanceVersion = manifest.provenanceVersion || (hasAllHashes ? 'content-sha256-v1' : 'legacy-metadata-v1');
  const indexMode = manifest.indexMode || (provenanceVersion === 'metadata-index-v1' ? 'fast' : 'strict');
  return { ...manifest, indexMode, provenanceVersion, sourceRoot, directory: episodeDirectory, file, members, currentFingerprint: changed ? actualMetadataFingerprint : manifest.fingerprint, actualMetadataFingerprint, missingFiles, extraFiles, changed };
}

module.exports = { HDF5_EXTENSIONS, MAX_ALLOWED_SCAN_FILES, isWithinRoot, safeRootName, naturalCompare, sha256File, sha256FileAsync, metadataFingerprint, sequenceFingerprint, scanHdf5SequenceRoot, scanHdf5SequenceRootAsync, buildSequenceManifest, readSequenceManifest };
