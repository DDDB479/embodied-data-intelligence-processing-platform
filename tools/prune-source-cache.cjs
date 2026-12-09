const path = require('node:path');
const { pruneCache } = require(path.join(__dirname, 'source-cache.cjs'));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

async function main() {
  const workDir = path.resolve(option('--work-dir', path.join(__dirname, '..', 'work')));
  const cacheRoot = path.resolve(option('--cache-dir', path.join(workDir, 'source-cache')));
  const maxGb = Math.max(0, Number(option('--max-gb', process.env.SOURCE_CACHE_MAX_GB || 30)));
  const retentionMinutes = Math.max(0, Number(option('--retention-minutes', 10)));
  const result = await pruneCache(cacheRoot, maxGb * 1024 ** 3, '', retentionMinutes * 60 * 1000);
  console.log(JSON.stringify({ ok: true, cacheRoot, maxGb, retentionMinutes, ...result, remainingGb: Number((result.bytes / 1024 ** 3).toFixed(3)) }, null, 2));
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
});
