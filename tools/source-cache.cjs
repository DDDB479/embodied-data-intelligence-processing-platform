const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const hdf5Sequence = require(path.join(__dirname, 'hdf5-sequence.cjs'));

const activeEnsures = new Map();

function safeSegment(value) {
  return String(value || 'asset').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'asset';
}

function cacheBase(cacheRoot, assetId, fingerprint) {
  return path.join(path.resolve(cacheRoot), 'hdf5', safeSegment(assetId), String(fingerprint));
}

function safeCachePath(root, relativePath) {
  const normalized = String(relativePath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').includes('..')) throw new Error('缓存文件路径非法');
  const target = path.resolve(root, ...normalized.split('/'));
  const resolvedRoot = path.resolve(root);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) throw new Error('缓存文件路径越过缓存目录');
  return target;
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function copyPool(items, concurrency, copy) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await copy(items[index], index);
    }
  });
  await Promise.all(workers);
}

function cacheManifest(source, base, assetId, copiedStats) {
  const episodeDirectory = path.join(base, 'episode');
  const files = source.files.map((item, index) => ({
    ...item,
    size: copiedStats[index].size,
    mtimeMs: copiedStats[index].mtimeMs,
    sourceRelativePath: `episode/${String(item.relativePath || '').replaceAll('\\', '/').replace(/^\/+/, '')}`,
  }));
  return {
    schemaVersion: source.schemaVersion,
    profile: source.profile,
    sourceRoot: base,
    originalSourceRoot: source.sourceRoot,
    relativePath: source.relativePath,
    directory: episodeDirectory,
    assetId,
    bundleId: source.bundleId,
    episodeIndex: source.episodeIndex,
    fileCount: source.fileCount,
    totalBytes: source.totalBytes,
    fingerprint: source.fingerprint,
    metadataFingerprint: hdf5Sequence.metadataFingerprint(files.map(item => ({ relativePath: item.relativePath, size: item.size, mtimeMs: item.mtimeMs }))),
    cacheVersion: 1,
    files,
  };
}

async function manifestIsReady(manifestPath) {
  try {
    const loaded = hdf5Sequence.readSequenceManifest(manifestPath);
    return !loaded.changed;
  } catch { return false; }
}

async function pruneCache(cacheRoot, maxBytes, keepBase, retentionMs) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return { removed: 0, bytes: 0 };
  const root = path.join(path.resolve(cacheRoot), 'hdf5');
  const candidates = [];
  let totalBytes = 0;
  try {
    for (const asset of await fsp.readdir(root, { withFileTypes: true })) {
      if (!asset.isDirectory()) continue;
      const assetRoot = path.join(root, asset.name);
      for (const entry of await fsp.readdir(assetRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const base = path.join(assetRoot, entry.name), manifestPath = path.join(base, 'manifest.json');
        try {
          const value = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
          const stat = await fsp.stat(manifestPath), bytes = Number(value.totalBytes || 0);
          totalBytes += bytes;
          candidates.push({ base, bytes, lastUsed: stat.mtimeMs, recent: Date.now() - stat.mtimeMs < retentionMs });
        } catch {}
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (totalBytes <= maxBytes) return { removed: 0, bytes: totalBytes };
  let removed = 0;
  for (const candidate of candidates.sort((left, right) => left.lastUsed - right.lastUsed)) {
    if (totalBytes <= maxBytes) break;
    if (candidate.recent || path.resolve(candidate.base) === path.resolve(keepBase)) continue;
    await fsp.rm(candidate.base, { recursive: true, force: true });
    totalBytes -= candidate.bytes;
    removed++;
  }
  return { removed, bytes: totalBytes };
}

async function ensureHdf5SequenceCache(options) {
  const sourcePath = path.resolve(options.sourcePath);
  const source = hdf5Sequence.readSequenceManifest(sourcePath);
  if (source.changed) throw new Error(`源目录 ${source.relativePath} 的文件集合或元数据已变化，请重新导入`);
  if (source.members.some(member => !/^[a-f0-9]{64}$/.test(String(member.sha256 || '')))) throw new Error('源清单缺少逐文件 SHA-256，不能建立本地缓存');
  const base = cacheBase(options.cacheRoot, options.assetId, source.fingerprint);
  const manifestPath = path.join(base, 'manifest.json');
  if (await manifestIsReady(manifestPath)) {
    await fsp.utimes(manifestPath, new Date(), new Date()).catch(() => {});
    return { manifestPath, cacheHit: true, totalBytes: Number(source.totalBytes || 0), cacheBase: base };
  }
  if (activeEnsures.has(base)) return activeEnsures.get(base);
  const operation = (async () => {
    const staging = `${base}.partial-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const episodeDirectory = path.join(staging, 'episode');
    await fsp.rm(staging, { recursive: true, force: true });
    await fsp.mkdir(episodeDirectory, { recursive: true });
    try {
      const copiedStats = [];
      await copyPool(source.members, Number(options.copyConcurrency || 2), async (member, index) => {
        const destination = safeCachePath(episodeDirectory, member.relativePath);
        await fsp.mkdir(path.dirname(destination), { recursive: true });
        await fsp.copyFile(member.absolutePath, destination);
        const stat = await fsp.stat(member.absolutePath);
        await fsp.utimes(destination, stat.atime, stat.mtime);
        const cachedHash = await hashFile(destination);
        if (cachedHash !== member.sha256) throw new Error(`缓存文件 SHA-256 校验失败：${member.relativePath}`);
        const cachedStat = await fsp.stat(destination);
        copiedStats[index] = { size: cachedStat.size, mtimeMs: Math.trunc(cachedStat.mtimeMs) };
        options.onProgress?.({ completed: index + 1, total: source.members.length, relativePath: member.relativePath });
      });
      const cached = cacheManifest(source, base, options.assetId, copiedStats);
      await fsp.writeFile(path.join(staging, 'manifest.json'), JSON.stringify(cached, null, 2), 'utf8');
      await fsp.rm(base, { recursive: true, force: true });
      await fsp.mkdir(path.dirname(base), { recursive: true });
      await fsp.rename(staging, base);
      if (!(await manifestIsReady(manifestPath))) throw new Error('本地源缓存清单校验失败');
      await pruneCache(options.cacheRoot, Number(options.maxBytes || 0), base, Number(options.retentionMs || 24 * 60 * 60 * 1000));
      return { manifestPath, cacheHit: false, totalBytes: Number(source.totalBytes || 0), cacheBase: base };
    } catch (error) {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  })();
  activeEnsures.set(base, operation);
  try { return await operation; }
  finally { activeEnsures.delete(base); }
}

module.exports = { cacheBase, ensureHdf5SequenceCache, pruneCache, safeCachePath };
