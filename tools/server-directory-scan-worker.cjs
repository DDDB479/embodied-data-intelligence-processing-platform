const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

(async () => {
  try {
    const kind = String(workerData?.kind || '');
    const rootPath = String(workerData?.rootPath || '');
    let scan;
    if (kind === 'umi-session') {
      scan = require(path.join(__dirname, 'umi-data.cjs')).scanUmiRoot(rootPath);
    } else if (kind === 'hdf5-sequence') {
      scan = await require(path.join(__dirname, 'hdf5-sequence.cjs')).scanHdf5SequenceRootAsync(rootPath, {
        hashConcurrency: Number(workerData?.hashConcurrency || 2),
        onProgress: progress => parentPort.postMessage({ ok: false, progress }),
      });
    } else {
      throw new Error(`Unsupported directory scan type: ${kind}`);
    }
    parentPort.postMessage({ ok: true, scan });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      error: {
        name: String(error?.name || 'Error'),
        message: String(error?.message || error),
      },
    });
  }
})();
