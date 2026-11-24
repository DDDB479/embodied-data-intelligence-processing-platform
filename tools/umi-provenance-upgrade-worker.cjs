const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const umiData = require(path.join(__dirname, 'umi-data.cjs'));

try {
  const assets = Array.isArray(workerData?.assets) ? workerData.assets : [];
  const uploadDir = String(workerData?.uploadDir || '');
  const results = [];
  assets.forEach((asset, index) => {
    const manifestPath = path.join(uploadDir, String(asset.storedName || ''));
    const upgraded = umiData.upgradeUmiManifest(manifestPath);
    results.push({ assetId: asset.id, name: asset.name, ...upgraded });
    parentPort.postMessage({ type: 'progress', completed: index + 1, total: assets.length, assetId: asset.id, assetName: asset.name });
  });
  parentPort.postMessage({ type: 'result', results });
} catch (error) {
  parentPort.postMessage({ type: 'error', error: { name: String(error?.name || 'Error'), message: String(error?.message || error) } });
}
