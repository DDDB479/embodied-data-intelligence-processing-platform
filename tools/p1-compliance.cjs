const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const LICENSE_TYPES = ["仅内部研发", "商业授权", "开源授权", "公共授权", "其他"];
const DISPOSAL_REASONS = {
  retention_expired: "留存期满销毁",
  privacy_withdrawal: "隐私合规撤回",
  defect_scrap: "质量缺陷清退",
  client_request: "客户/业务方要求销毁",
};

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function fileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function auditDirFor(workDir) {
  const dir = path.join(workDir, "audit");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function appendAuditLog(workDir, entry) {
  if (!workDir || !entry) return null;
  const isoTime = entry.isoTime || new Date().toISOString();
  const monthKey = isoTime.slice(0, 7);
  const record = {
    id: entry.id || `AUD-${crypto.randomBytes(6).toString("hex").toUpperCase()}`,
    isoTime,
    time: entry.time || new Date(isoTime).toLocaleString("zh-CN", { hour12: false }),
    user: String(entry.user || "系统"),
    action: String(entry.action || ""),
    target: String(entry.target || ""),
    detail: String(entry.detail || ""),
  };
  try {
    const file = path.join(auditDirFor(workDir), `audit-${monthKey}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
  } catch {}
  return record;
}

function readAuditArchive(workDir, options = {}) {
  const dir = path.join(workDir, "audit");
  const fromMs = options.from ? Date.parse(options.from) : null;
  const toMs = options.to ? Date.parse(options.to) : null;
  const actionFilter = String(options.action || "").trim();
  const limit = Math.min(100000, Math.max(1, Number(options.limit || 20000)));
  if (!fs.existsSync(dir)) return { total: 0, files: [], entries: [] };
  const files = fs.readdirSync(dir)
    .filter(name => /^audit-\d{4}-\d{2}\.jsonl$/.test(name))
    .sort()
    .reverse();
  const entries = [];
  for (const name of files) {
    const lines = fs.readFileSync(path.join(dir, name), "utf8").split(/\r?\n/).filter(Boolean).reverse();
    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        const ts = Date.parse(item.isoTime || item.time || "");
        if (Number.isFinite(fromMs) && Number.isFinite(ts) && ts < fromMs) continue;
        if (Number.isFinite(toMs) && Number.isFinite(ts) && ts > toMs) continue;
        if (actionFilter && !String(item.action || "").includes(actionFilter)) continue;
        entries.push(item);
        if (entries.length >= limit) return { total: entries.length, truncated: true, files, entries };
      } catch {}
    }
  }
  return { total: entries.length, truncated: false, files, entries };
}

function bundleComplianceFingerprint(assets = [], privacyReport = null) {
  const assetTokens = assets
    .map(asset => `${asset.id}:${asset.serverFile?.sha256 || ""}:${asset.status || ""}`)
    .sort();
  const privacyToken = privacyReport
    ? `${privacyReport.id || ""}:${privacyReport.sourceFingerprint || ""}:${privacyReport.status || ""}:${privacyReport.mode || ""}:${privacyReport.maskSha256 || ""}`
    : "no-privacy-report";
  return sha256Hex(JSON.stringify({ assets: assetTokens, privacy: privacyToken }));
}

function evaluateComplianceRecord(record, currentFingerprint, privacyReport = null) {
  const privacyHasUnmaskedHits = Boolean(
    privacyReport &&
    Number(privacyReport.detectedFrames || 0) > 0 &&
    !privacyReport.maskApplied &&
    privacyReport.status !== "masked" &&
    privacyReport.status !== "clean"
  );
  if (!record) {
    return {
      status: privacyHasUnmaskedHits ? "blocked" : "missing",
      approved: false,
      stale: false,
      privacyHasUnmaskedHits,
      reason: privacyHasUnmaskedHits
        ? `隐私扫描检出 ${privacyReport.detectedFrames} 帧疑似敏感画面，须完成脱敏掩码后再签署合规自评估`
        : "尚未完成批次合规自评估",
    };
  }
  const stale = Boolean(currentFingerprint && record.sourceFingerprint && record.sourceFingerprint !== currentFingerprint);
  const checksOk =
    record.sourceLegality === true &&
    LICENSE_TYPES.includes(record.licenseType) &&
    record.privacyCleared === true &&
    record.ethicsAndIpChecked === true;
  if (privacyHasUnmaskedHits) {
    return {
      status: "blocked",
      approved: false,
      stale,
      privacyHasUnmaskedHits: true,
      reason: `隐私扫描检出 ${privacyReport.detectedFrames} 帧未脱敏敏感画面，阻断合规通过`,
    };
  }
  if (stale) {
    return {
      status: "stale",
      approved: false,
      stale: true,
      privacyHasUnmaskedHits: false,
      reason: "源数据或隐私脱敏结果已变更，原合规自评估已失效，请重新核验",
    };
  }
  if (!checksOk) {
    return {
      status: "incomplete",
      approved: false,
      stale: false,
      privacyHasUnmaskedHits: false,
      reason: "合规自评估必选项尚未全部确认通过",
    };
  }
  return {
    status: "approved",
    approved: true,
    stale: false,
    privacyHasUnmaskedHits: false,
    reason: "",
  };
}

function deterministicSortKey(seed, value) {
  return sha256Hex(`${seed}:${value}`);
}

function selectSamplingEpisodes(episodes = [], options = {}) {
  const ratio = Math.min(1, Math.max(0.05, Number(options.ratio || 0.2)));
  const minCount = Math.max(1, Math.floor(Number(options.minCount || 1)));
  const seed = String(options.seed || `SEED-${Date.now()}`);
  const prioritizeRisk = options.prioritizeRisk !== false;
  if (!episodes.length) return { seed, ratio, selected: [] };

  const targetCount = Math.min(episodes.length, Math.max(minCount, Math.ceil(episodes.length * ratio)));
  const riskPool = [];
  const normalPool = [];
  episodes.forEach(ep => {
    const isRisk = prioritizeRisk && (
      ep.hasExceptionReview ||
      ep.wasRejected ||
      (Number.isFinite(Number(ep.score)) && Number(ep.score) < 95)
    );
    (isRisk ? riskPool : normalPool).push(ep);
  });

  riskPool.sort((a, b) => deterministicSortKey(seed, a.assetId).localeCompare(deterministicSortKey(seed, b.assetId)));
  normalPool.sort((a, b) => deterministicSortKey(seed, a.assetId).localeCompare(deterministicSortKey(seed, b.assetId)));

  const ordered = [...riskPool, ...normalPool];
  return {
    seed,
    ratio,
    selected: ordered.slice(0, targetCount).map(ep => ({
      assetId: ep.assetId,
      episodeIndex: ep.episodeIndex,
      episodeId: ep.episodeId,
      priority: riskPool.includes(ep) ? "risk" : "random",
      originalInstruction: ep.instruction || "",
      originalOutcome: ep.originalOutcome || "pass",
      annotator: ep.annotator || "",
      status: "pending",
      verdict: null,
      reviewOutcome: null,
      note: "",
      reviewedBy: null,
      reviewedAt: null,
    })),
  };
}

function computeSamplingMetrics(items = [], threshold = 0.95) {
  const totalCount = items.length;
  const reviewed = items.filter(item => item.status === "reviewed" && ["pass", "mismatch"].includes(item.verdict));
  const reviewedCount = reviewed.length;
  const passCount = reviewed.filter(item => item.verdict === "pass").length;
  const mismatchCount = reviewed.filter(item => item.verdict === "mismatch").length;
  const passRate = reviewedCount ? Number((passCount / reviewedCount).toFixed(4)) : 0;

  // Binary / multiclass confusion matrix for Cohen's Kappa between originalOutcome and reviewOutcome
  let exactMatches = 0;
  const labels = new Set();
  const origCounts = new Map();
  const revCounts = new Map();
  reviewed.forEach(item => {
    const orig = String(item.originalOutcome || "pass");
    const rev = String(item.reviewOutcome || (item.verdict === "pass" ? orig : "mismatch"));
    labels.add(orig);
    labels.add(rev);
    if (orig === rev) exactMatches++;
    origCounts.set(orig, (origCounts.get(orig) || 0) + 1);
    revCounts.set(rev, (revCounts.get(rev) || 0) + 1);
  });

  const agreementRate = reviewedCount ? Number((exactMatches / reviewedCount).toFixed(4)) : 0;
  let cohenKappa = null;
  let kappaNote = "";
  if (reviewedCount === 0) {
    kappaNote = "尚无已复核样本";
  } else {
    const po = exactMatches / reviewedCount;
    let pe = 0;
    labels.forEach(label => {
      pe += ((origCounts.get(label) || 0) / reviewedCount) * ((revCounts.get(label) || 0) / reviewedCount);
    });
    if (Math.abs(1 - pe) < 1e-9) {
      cohenKappa = null;
      kappaNote = po >= 0.9999 ? "单类别完全一致，Kappa 退化，以一致率和通过率为准" : "单类别分布，以一致率为准";
    } else {
      cohenKappa = Number(((po - pe) / (1 - pe)).toFixed(4));
      kappaNote = cohenKappa >= 0.85 ? "高度一致" : cohenKappa >= 0.65 ? "中度一致，建议关注分歧样本" : "一致性偏低，建议退回整批复核";
    }
  }

  const complete = totalCount > 0 && reviewedCount === totalCount;
  const passed = complete && passRate >= Number(threshold || 0.95);
  return {
    totalCount,
    reviewedCount,
    pendingCount: Math.max(0, totalCount - reviewedCount),
    passCount,
    mismatchCount,
    passRate,
    passRatePercent: Number((passRate * 100).toFixed(1)),
    agreementRate,
    agreementPercent: Number((agreementRate * 100).toFixed(1)),
    cohenKappa,
    kappaNote,
    threshold: Number(threshold || 0.95),
    complete,
    passed,
  };
}

function isInsideRoot(targetPath, allowedRoot) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(allowedRoot);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
}

function secureWipeFile(filePath, allowedRoot) {
  const resolved = path.resolve(filePath);
  if (!isInsideRoot(resolved, allowedRoot)) {
    throw new Error(`安全擦除拒绝越界路径：${filePath}`);
  }
  if (!fs.existsSync(resolved)) {
    return { path: resolved, relativePath: path.relative(allowedRoot, resolved).replace(/\\/g, "/"), existed: false, bytes: 0, sha256Before: null, wiped: false, method: "missing" };
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`目标不是普通文件：${filePath}`);
  }
  const beforeHash = fileSha256(resolved);
  const fd = fs.openSync(resolved, "r+");
  try {
    const chunk = Buffer.alloc(Math.min(Math.max(stat.size, 1), 256 * 1024), 0);
    let remaining = stat.size;
    let position = 0;
    while (remaining > 0) {
      const toWrite = Math.min(remaining, chunk.length);
      fs.writeSync(fd, chunk, 0, toWrite, position);
      remaining -= toWrite;
      position += toWrite;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.unlinkSync(resolved);
  return {
    path: resolved,
    relativePath: path.relative(allowedRoot, resolved).replace(/\\/g, "/"),
    existed: true,
    bytes: stat.size,
    sha256Before: beforeHash,
    wiped: true,
    method: "zero-fill-1pass-fsync-unlink",
  };
}

function secureWipeDirectory(dirPath, allowedRoot) {
  const resolved = path.resolve(dirPath);
  if (!isInsideRoot(resolved, allowedRoot) || resolved === path.resolve(allowedRoot)) {
    throw new Error(`安全擦除目录拒绝越界或根目录：${dirPath}`);
  }
  if (!fs.existsSync(resolved)) return [];
  const wipedFiles = [];
  const stack = [resolved];
  const dirs = [];
  while (stack.length) {
    const current = stack.pop();
    dirs.push(current);
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile()) wipedFiles.push(secureWipeFile(child, allowedRoot));
    }
  }
  for (const dir of dirs.reverse()) {
    try { fs.rmdirSync(dir); } catch {}
  }
  return wipedFiles;
}

function writeDisposalCertificate(workDir, certificatePayload) {
  const dir = path.join(workDir, "disposal-certificates");
  fs.mkdirSync(dir, { recursive: true });
  const body = {
    schemaVersion: "1.0",
    standardAlignment: ["SJ/T 12354-2026", "GB/T 45652-2025"],
    ...certificatePayload,
  };
  const digest = sha256Hex(JSON.stringify(body));
  const finalCert = { ...body, certificateSha256: digest };
  const fileName = `${certificatePayload.id}.json`;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, JSON.stringify(finalCert, null, 2), "utf8");
  return { fileName, filePath, certificate: finalCert };
}

module.exports = {
  LICENSE_TYPES,
  DISPOSAL_REASONS,
  sha256Hex,
  fileSha256,
  appendAuditLog,
  readAuditArchive,
  bundleComplianceFingerprint,
  evaluateComplianceRecord,
  selectSamplingEpisodes,
  computeSamplingMetrics,
  secureWipeFile,
  secureWipeDirectory,
  writeDisposalCertificate,
};
