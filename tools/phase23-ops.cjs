// Phase 2 & 3 modular domain engine:
// - Reusable Conversion Profiles & Publishing Preflight
// - Robot SN & Directory Route Bind-Lock Governance
// - Batch Collaboration Assignment & My Todos
// - Non-Double-Counting Personnel & Robot Workload Analytics
// - Live Storage / NAS Disk Health & Raw-to-Episode Operations Ledger

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VALID_QC_POLICIES = new Set(['all_passed', 'passed_only', 'skip_qc']);
const VALID_TIERS = new Set(['S', 'A', 'ungraded', 'fail']);
const VALID_SEGMENT_MODES = new Set(['full', 'bounds_only', 'split_segments']);
const VALID_SEG_LABELS = new Set(['success', 'fail', 'intermediate', 'tail', 'discard']);
const VALID_TAIL_POLICIES = new Set(['keep', 'inherit', 'discard']);
const VALID_TARGET_FORMATS = new Set(['LeRobot v3.0', 'MCAP JSON + original videos', 'Zarr v2']);

function defaultConversionProfiles() {
  return [
    {
      id: 'PROF-SA-STRICT',
      name: '标准 S+A 整批交付',
      description: '要求整批质检通过，导出 S 精选与 A 普通级完整 Episode（适配正式交付验收）。',
      builtin: true,
      enabled: true,
      qcPolicy: 'all_passed',
      qualityTiers: ['S', 'A', 'ungraded'],
      segmentMode: 'full',
      keepLabels: ['success', 'intermediate', 'tail'],
      tailPolicy: 'keep',
      includeFailed: false,
      targetFormat: 'LeRobot v3.0',
    },
    {
      id: 'PROF-S-CURATED',
      name: 'S 精选切片训练集',
      description: '仅提取人工评级为 S（精选）且质检通过的 Episode，并按标注片段切分、丢弃尾段与失败段。',
      builtin: true,
      enabled: true,
      qcPolicy: 'passed_only',
      qualityTiers: ['S'],
      segmentMode: 'split_segments',
      keepLabels: ['success'],
      tailPolicy: 'discard',
      includeFailed: false,
      targetFormat: 'LeRobot v3.0',
    },
    {
      id: 'PROF-FAST-VERIFY',
      name: '已通过快速发布（含边界裁剪）',
      description: '仅取当前已通过质检的 Episode，按首尾有效分段边界裁剪输出，适合快速算法验证。',
      builtin: true,
      enabled: true,
      qcPolicy: 'passed_only',
      qualityTiers: ['S', 'A', 'ungraded'],
      segmentMode: 'bounds_only',
      keepLabels: ['success', 'intermediate'],
      tailPolicy: 'inherit',
      includeFailed: false,
      targetFormat: 'LeRobot v3.0',
    },
  ];
}

function normalizeConversionProfile(input, existing = null) {
  if (!input || typeof input !== 'object') {
    throw Object.assign(new Error('转换发布方案参数无效'), { status: 400 });
  }
  const name = String(input.name || existing?.name || '').trim().slice(0, 80);
  if (!name) throw Object.assign(new Error('方案名称不能为空'), { status: 400 });
  const qcPolicy = String(input.qcPolicy || existing?.qcPolicy || 'all_passed').trim();
  if (!VALID_QC_POLICIES.has(qcPolicy)) throw Object.assign(new Error(`质检策略无效：${qcPolicy}`), { status: 400 });

  const rawTiers = Array.isArray(input.qualityTiers) ? input.qualityTiers : (existing?.qualityTiers || ['S', 'A', 'ungraded']);
  const qualityTiers = [...new Set(rawTiers.map(v => String(v || '').trim()).filter(v => VALID_TIERS.has(v)))];
  if (!qualityTiers.length) throw Object.assign(new Error('至少需要选择一个质量评级范围'), { status: 400 });

  const segmentMode = String(input.segmentMode || existing?.segmentMode || 'full').trim();
  if (!VALID_SEGMENT_MODES.has(segmentMode)) throw Object.assign(new Error(`片段模式无效：${segmentMode}`), { status: 400 });

  const rawLabels = Array.isArray(input.keepLabels) ? input.keepLabels : (existing?.keepLabels || ['success', 'intermediate', 'tail']);
  const keepLabels = [...new Set(rawLabels.map(v => String(v || '').trim().toLowerCase()).filter(v => VALID_SEG_LABELS.has(v)))];
  if (!keepLabels.length) throw Object.assign(new Error('至少需要保留一种片段类型'), { status: 400 });

  const tailPolicy = String(input.tailPolicy || existing?.tailPolicy || 'keep').trim();
  if (!VALID_TAIL_POLICIES.has(tailPolicy)) throw Object.assign(new Error(`尾部处理策略无效：${tailPolicy}`), { status: 400 });

  const targetFormat = String(input.targetFormat || existing?.targetFormat || 'LeRobot v3.0').trim();
  if (!VALID_TARGET_FORMATS.has(targetFormat)) throw Object.assign(new Error(`目标格式无效：${targetFormat}`), { status: 400 });

  const id = String(input.id || existing?.id || `PROF-${Date.now().toString(36).toUpperCase()}`).trim().slice(0, 64);
  return {
    id,
    name,
    description: String(input.description ?? existing?.description ?? '').trim().slice(0, 300),
    builtin: Boolean(existing?.builtin),
    enabled: input.enabled === undefined ? (existing?.enabled !== false) : Boolean(input.enabled),
    qcPolicy,
    qualityTiers,
    segmentMode,
    keepLabels,
    tailPolicy,
    includeFailed: input.includeFailed === undefined ? Boolean(existing?.includeFailed) : Boolean(input.includeFailed),
    targetFormat,
  };
}

function evaluateBundlePreflight({ bundleId, bundle, trajectories, openIssues, annotations, profile, deliveryDir }) {
  const normalizedProfile = normalizeConversionProfile(profile);
  const issueByAsset = new Map();
  for (const issue of openIssues || []) {
    if (issue.status === '已关闭') continue;
    const list = issueByAsset.get(issue.assetId) || [];
    list.push(issue);
    issueByAsset.set(issue.assetId, list);
  }
  const annotationByAsset = new Map((annotations || []).map(item => [item.assetId, item]));
  const tierSet = new Set(normalizedProfile.qualityTiers);
  const keepLabelSet = new Set(normalizedProfile.keepLabels);
  const blockers = [];
  const warnings = [];
  const episodes = [];

  let eligibleEpisodes = 0;
  let totalFrames = 0;
  let estimatedOutputFrames = 0;
  let estimatedSegments = 0;
  let unpassedInBundle = 0;

  for (const asset of trajectories || []) {
    const frames = Math.max(0, Number(asset.frameCount ?? asset.serverFile?.contentCheck?.recordCount ?? 0));
    totalFrames += frames;
    const tier = asset.qualityTier || 'ungraded';
    const assetIssues = issueByAsset.get(asset.id) || [];
    const highIssues = assetIssues.filter(i => i.level === '高').length;
    const qcPassed = asset.status === '已通过' && highIssues === 0;
    if (!qcPassed) unpassedInBundle++;
    const ann = annotationByAsset.get(asset.id);
    const annApproved = ann?.status === '已通过';

    const reasons = [];
    if (!asset.serverFile) reasons.push('缺少原始源文件');
    if (normalizedProfile.qcPolicy !== 'skip_qc' && !qcPassed) reasons.push(`质检状态为“${asset.status || '待质检'}”或存在高优问题`);
    if (tier === 'fail' && !normalizedProfile.includeFailed) reasons.push('人工定级为不通过');
    if (!tierSet.has(tier)) reasons.push(`当前评级（${tier === 'ungraded' ? '未定级' : tier}）不在方案范围 [${normalizedProfile.qualityTiers.join('/')}] 内`);

    const rawSegments = Array.isArray(asset.temporalSegments) ? asset.temporalSegments : [];
    let outputFrames = frames;
    let outputSegCount = 1;
    if (normalizedProfile.segmentMode !== 'full') {
      if (rawSegments.length) {
        const kept = [];
        for (const seg of rawSegments) {
          if (seg.label === 'tail') {
            if (normalizedProfile.tailPolicy === 'discard') continue;
            if (normalizedProfile.tailPolicy === 'inherit' && kept.length) {
              kept[kept.length - 1] = { ...kept[kept.length - 1], endFrame: Math.max(kept[kept.length - 1].endFrame, seg.endFrame) };
              continue;
            }
          }
          if (keepLabelSet.has(seg.label)) kept.push(seg);
        }
        if (!kept.length) {
          reasons.push('按当前片段策略筛选后没有保留片段');
          outputFrames = 0;
          outputSegCount = 0;
        } else if (normalizedProfile.segmentMode === 'bounds_only') {
          const minF = Math.min(...kept.map(s => s.startFrame));
          const maxF = Math.max(...kept.map(s => s.endFrame));
          outputFrames = Math.max(1, maxF - minF + 1);
          outputSegCount = 1;
        } else {
          outputFrames = kept.reduce((sum, s) => sum + Math.max(1, s.endFrame - s.startFrame + 1), 0);
          outputSegCount = kept.length;
        }
      } else {
        warnings.push(`${asset.name} 尚未划分时间轴分段，将回退为完整 Episode`);
      }
    }

    const eligible = reasons.length === 0;
    if (eligible) {
      eligibleEpisodes++;
      estimatedOutputFrames += outputFrames;
      estimatedSegments += outputSegCount;
    }
    episodes.push({
      assetId: asset.id,
      name: asset.name,
      status: asset.status || '待质检',
      score: Number(asset.score || 0),
      qualityTier: asset.qualityTier || null,
      annotationApproved: annApproved,
      segmentCount: rawSegments.length,
      frames,
      outputFrames: eligible ? outputFrames : 0,
      outputSegments: eligible ? outputSegCount : 0,
      eligible,
      reasons,
    });
  }

  if (normalizedProfile.qcPolicy === 'all_passed' && unpassedInBundle > 0) {
    blockers.push(`方案要求“整批完成质检”，当前仍有 ${unpassedInBundle}/${(trajectories || []).length} 条 Episode 未通过质检`);
  }
  if (eligibleEpisodes === 0) {
    blockers.push('按当前转换方案筛选后没有可交付的 Episode');
  }
  const missingAnnotations = episodes.filter(e => e.eligible && !e.annotationApproved).length;
  if (missingAnnotations > 0 && normalizedProfile.targetFormat === 'LeRobot v3.0') {
    warnings.push(`${missingAnnotations} 条入围 Episode 尚未完成任务指令审核（正式 LeRobot v3.0 交付需先审核任务指令）`);
  }

  const safeBundleFolder = String(bundleId || 'batch').replace(/[^A-Za-z0-9._-]/g, '_');
  const deliveryTargetPath = deliveryDir ? path.join(deliveryDir, safeBundleFolder) : `deliveries/${safeBundleFolder}`;

  return {
    ok: true,
    ready: blockers.length === 0,
    bundleId,
    bundleName: bundle?.name || bundleId,
    profile: normalizedProfile,
    deliveryTargetPath,
    summary: {
      totalEpisodes: (trajectories || []).length,
      eligibleEpisodes,
      excludedEpisodes: Math.max(0, (trajectories || []).length - eligibleEpisodes),
      totalFrames,
      estimatedOutputFrames,
      estimatedSegments,
      blockerCount: blockers.length,
      warningCount: warnings.length,
    },
    blockers,
    warnings: [...new Set(warnings)].slice(0, 50),
    episodes,
  };
}

function upsertRobotRoute(routes, input, operator) {
  const sn = String(input.sn || '').trim().slice(0, 64);
  const name = String(input.name || sn).trim().slice(0, 80);
  const sourceDirectoryRoute = String(input.sourceDirectoryRoute || '').trim().slice(0, 260);
  const lerobotRoute = String(input.lerobotRoute || '').trim().slice(0, 260);
  if (!sn) throw Object.assign(new Error('机器人 SN 编号不能为空'), { status: 400 });
  if (!sourceDirectoryRoute && !lerobotRoute) throw Object.assign(new Error('请至少填写一条原始采集或 LeRobot 目录路由'), { status: 400 });

  const id = String(input.id || `RBT-${sn.replace(/[^A-Za-z0-9_-]/g, '').toUpperCase() || Date.now().toString(36).toUpperCase()}`);
  const existing = (routes || []).find(item => item.id === id || item.sn.toLowerCase() === sn.toLowerCase());
  const now = new Date().toISOString();

  if (existing && existing.locked) {
    const identityChanged = existing.sn !== sn || existing.sourceDirectoryRoute !== sourceDirectoryRoute || existing.lerobotRoute !== lerobotRoute;
    if (identityChanged) {
      throw Object.assign(new Error(`机台 ${existing.sn} 已绑定锁定，禁止修改 SN 或目录路由；请先执行解锁/重新配对`), { status: 409 });
    }
  }

  let issuedToken = null;
  let tokenHash = existing?.tokenHash || null;
  let tokenPrefix = existing?.tokenPrefix || null;
  if (!tokenHash) {
    issuedToken = `rbt_${sn.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12)}_${crypto.randomBytes(20).toString('base64url')}`;
    tokenHash = crypto.createHash('sha256').update(issuedToken).digest('hex');
    tokenPrefix = issuedToken.slice(0, 14) + '…';
  }

  const record = {
    id: existing?.id || id,
    sn,
    name,
    city: String(input.city || existing?.city || '默认基地').trim().slice(0, 40),
    robotType: String(input.robotType || existing?.robotType || '遥操').trim().slice(0, 24),
    model: String(input.model || existing?.model || 'marvin').trim().slice(0, 48),
    sourceDirectoryRoute,
    lerobotRoute,
    locked: existing ? Boolean(existing.locked) : Boolean(input.lockImmediately),
    boundAgentId: String(input.boundAgentId ?? existing?.boundAgentId ?? '').trim().slice(0, 64),
    tokenHash,
    tokenPrefix,
    pairedAt: existing?.pairedAt || now,
    lockedAt: existing?.locked ? existing.lockedAt : (input.lockImmediately ? now : null),
    updatedAt: now,
    updatedBy: operator || '系统',
  };
  return { record, issuedToken, isNew: !existing };
}

function setRobotRouteLock(route, locked, operator, boundAgentId = null) {
  if (!route) throw Object.assign(new Error('机台路由不存在'), { status: 404 });
  const now = new Date().toISOString();
  route.locked = Boolean(locked);
  if (locked) {
    route.lockedAt = now;
    if (boundAgentId) route.boundAgentId = String(boundAgentId).trim().slice(0, 64);
  } else {
    route.unlockedAt = now;
  }
  route.updatedAt = now;
  route.updatedBy = operator || '系统';
  return route;
}

function rotateRobotRouteToken(route, operator) {
  if (!route) throw Object.assign(new Error('机台路由不存在'), { status: 404 });
  const now = new Date().toISOString();
  const token = `rbt_${String(route.sn || 'node').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12)}_${crypto.randomBytes(20).toString('base64url')}`;
  route.tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  route.tokenPrefix = token.slice(0, 14) + '…';
  route.tokenRotatedAt = now;
  route.updatedAt = now;
  route.updatedBy = operator || '系统';
  return { route, token };
}

function normalizeAssignment(input, operator) {
  const cleanList = raw => [...new Set((Array.isArray(raw) ? raw : String(raw || '').split(/[,，、]/)).map(v => String(v || '').trim()).filter(Boolean))].slice(0, 20);
  const shift = ['day', 'night', 'all'].includes(String(input.shift || '').trim()) ? String(input.shift).trim() : 'all';
  return {
    primaryOwner: String(input.primaryOwner || '').trim().slice(0, 64),
    annotators: cleanList(input.annotators),
    reviewers: cleanList(input.reviewers),
    shift,
    dueDate: String(input.dueDate || '').trim().slice(0, 32),
    note: String(input.note || '').trim().slice(0, 300),
    updatedAt: new Date().toISOString(),
    updatedBy: operator || '系统',
  };
}

function listMyTodos(state, currentUser, isTrajectoryFn) {
  const userName = String(currentUser?.name || '').trim();
  const todos = [];
  for (const bundle of state.bundles || []) {
    const assign = bundle.assignment;
    if (!assign) continue;
    const roles = [];
    if (assign.primaryOwner === userName) roles.push('负责人');
    if ((assign.annotators || []).includes(userName)) roles.push('标注/切分');
    if ((assign.reviewers || []).includes(userName)) roles.push('质检复核');
    if (!roles.length) continue;
    const eps = (state.assets || []).filter(a => !a.isDemo && a.bundleId === bundle.id && isTrajectoryFn(a));
    const qcPending = eps.filter(a => a.status !== '已通过').length;
    const ungraded = eps.filter(a => !a.qualityTier).length;
    const segmented = eps.filter(a => Array.isArray(a.temporalSegments) && a.temporalSegments.length > 0).length;
    const openIssues = (state.issues || []).filter(i => i.status !== '已关闭' && eps.some(a => a.id === i.assetId)).length;
    todos.push({
      bundleId: bundle.id,
      bundleName: bundle.name || bundle.id,
      status: bundle.status || '待质检',
      roles,
      shift: assign.shift || 'all',
      dueDate: assign.dueDate || '',
      note: assign.note || '',
      totalEpisodes: eps.length,
      qcPending,
      ungraded,
      segmented,
      openIssues,
      updatedAt: assign.updatedAt || bundle.updatedAt || '',
    });
  }
  return todos.sort((a, b) => (b.qcPending + b.ungraded) - (a.qcPending + a.ungraded));
}

function computeWorkloadAnalytics(state, range, isTrajectoryFn) {
  const nowMs = Date.now();
  const windowMs = range === 'today' ? 24 * 3600 * 1000 : range === '7d' ? 7 * 24 * 3600 * 1000 : range === '30d' ? 30 * 24 * 3600 * 1000 : 0;
  const inWindow = iso => {
    if (!windowMs) return true;
    const ts = Date.parse(String(iso || ''));
    return Number.isFinite(ts) && (nowMs - ts) <= windowMs;
  };

  const memberNameById = new Map((state.members || []).map(m => [m.id, m.name]));
  const byMember = new Map();
  const ensureMember = name => {
    const key = String(name || '未归属').trim() || '未归属';
    if (!byMember.has(key)) {
      byMember.set(key, {
        name: key,
        importedEpisodes: 0,
        gradedS: 0,
        gradedA: 0,
        gradedFail: 0,
        segmentedEpisodes: 0,
        assignedPrimaryBatches: 0,
        assignedCollaboratorBatches: 0,
      });
    }
    return byMember.get(key);
  };

  const routes = Array.isArray(state.robotRoutes) ? state.robotRoutes : [];
  const byRobot = new Map();
  const ensureRobot = key => {
    const name = String(key || '未绑定机台').trim() || '未绑定机台';
    if (!byRobot.has(name)) {
      byRobot.set(name, { robot: name, episodes: 0, frames: 0, passedQc: 0, tierS: 0, tierA: 0, tierFail: 0, ungraded: 0 });
    }
    return byRobot.get(name);
  };

  const trajectories = (state.assets || []).filter(a => !a.isDemo && isTrajectoryFn(a));
  let totalEpisodes = 0, totalFrames = 0, ungradedCount = 0, unverifiedQcCount = 0, segmentedCount = 0;

  for (const asset of trajectories) {
    if (!inWindow(asset.updatedAt || asset.createdAt)) continue;
    totalEpisodes++;
    const frames = Math.max(0, Number(asset.frameCount ?? asset.serverFile?.contentCheck?.recordCount ?? 0));
    totalFrames += frames;
    if (!asset.qualityTier) ungradedCount++;
    if (asset.status !== '已通过') unverifiedQcCount++;
    if (Array.isArray(asset.temporalSegments) && asset.temporalSegments.length) segmentedCount++;

    const creator = memberNameById.get(asset.createdById) || asset.createdById || '未归属';
    if (inWindow(asset.createdAt)) ensureMember(creator).importedEpisodes++;
    if (asset.qualityTier && asset.qualityTierBy && inWindow(asset.qualityTierAt)) {
      const m = ensureMember(asset.qualityTierBy);
      if (asset.qualityTier === 'S') m.gradedS++;
      else if (asset.qualityTier === 'A') m.gradedA++;
      else if (asset.qualityTier === 'fail') m.gradedFail++;
    }
    if (asset.temporalSegmentsUpdatedBy && Array.isArray(asset.temporalSegments) && asset.temporalSegments.length && inWindow(asset.temporalSegmentsUpdatedAt)) {
      ensureMember(asset.temporalSegmentsUpdatedBy).segmentedEpisodes++;
    }

    const srcDir = String(asset.sourceDirectory || asset.serverFile?.sourceRoot || '').toLowerCase();
    const matchedRoute = routes.find(r => r.sourceDirectoryRoute && srcDir.startsWith(r.sourceDirectoryRoute.toLowerCase()));
    const robotKey = matchedRoute ? `${matchedRoute.sn} (${matchedRoute.model})` : (asset.node || '未绑定机台');
    const r = ensureRobot(robotKey);
    r.episodes++;
    r.frames += frames;
    if (asset.status === '已通过') r.passedQc++;
    if (asset.qualityTier === 'S') r.tierS++;
    else if (asset.qualityTier === 'A') r.tierA++;
    else if (asset.qualityTier === 'fail') r.tierFail++;
    else r.ungraded++;
  }

  // Deduplicated primary vs collaborator batch attribution (never double-counts a user in both roles on the same batch)
  for (const bundle of state.bundles || []) {
    const assign = bundle.assignment;
    if (!assign || !inWindow(assign.updatedAt || bundle.updatedAt)) continue;
    if (assign.primaryOwner) ensureMember(assign.primaryOwner).assignedPrimaryBatches++;
    const collabs = new Set([...(assign.annotators || []), ...(assign.reviewers || [])]);
    collabs.delete(assign.primaryOwner);
    for (const person of collabs) ensureMember(person).assignedCollaboratorBatches++;
  }

  return {
    ok: true,
    range: range || 'all',
    generatedAt: new Date().toISOString(),
    summary: {
      totalEpisodes,
      totalFrames,
      segmentedCount,
      ungradedCount,
      unverifiedQcCount,
      openIssues: (state.issues || []).filter(i => i.status !== '已关闭').length,
      memberCount: byMember.size,
      robotCount: byRobot.size,
    },
    members: [...byMember.values()].sort((a, b) => (b.gradedS + b.gradedA + b.segmentedEpisodes + b.importedEpisodes) - (a.gradedS + a.gradedA + a.segmentedEpisodes + a.importedEpisodes)),
    robots: [...byRobot.values()].sort((a, b) => b.episodes - a.episodes),
  };
}

function inspectStorageVolume(label, dirPath) {
  try {
    const resolved = path.resolve(dirPath);
    const exists = fs.existsSync(resolved);
    if (!exists) return { label, path: resolved, status: 'missing', freeGiB: 0, totalGiB: 0, alertLevel: 'critical', alertMessage: '目录不存在' };
    const stat = fs.statfsSync(resolved);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const freeGiB = Number((freeBytes / (1024 ** 3)).toFixed(2));
    const totalGiB = Number((totalBytes / (1024 ** 3)).toFixed(2));
    const alertLevel = freeGiB < 20 ? 'critical' : freeGiB < 200 ? 'warning' : 'ok';
    const alertMessage = alertLevel === 'critical' ? '磁盘剩余 < 20 GiB（严重不足）' : alertLevel === 'warning' ? '磁盘剩余 < 200 GiB（低空间预警）' : '空间健康';
    return { label, path: resolved, status: 'ready', freeGiB, totalGiB, usedRatio: totalGiB > 0 ? Number((1 - freeGiB / totalGiB).toFixed(3)) : 0, alertLevel, alertMessage };
  } catch (error) {
    return { label, path: String(dirPath), status: 'error', freeGiB: 0, totalGiB: 0, alertLevel: 'warning', alertMessage: error.message };
  }
}

function computeOperationsLedger({ state, jobs, workDir, deliveryDir, previewDir, isTrajectoryFn }) {
  const volumes = [
    inspectStorageVolume('本机工作区 (DATA_WORK_DIR)', workDir),
    inspectStorageVolume('交付存储区 (DELIVERY_DIR)', deliveryDir),
    inspectStorageVolume('预览缓存区 (PREVIEW_DIR)', previewDir),
  ];
  const jobList = Array.isArray(jobs) ? jobs : [];
  const jobSummary = {
    total: jobList.length,
    queued: jobList.filter(j => j.status === 'queued').length,
    running: jobList.filter(j => j.status === 'running').length,
    failed: jobList.filter(j => ['failed', 'interrupted'].includes(j.status)).length,
    succeeded: jobList.filter(j => j.status === 'succeeded').length,
  };

  const bundles = (state.bundles || []).map(bundle => {
    const eps = (state.assets || []).filter(a => !a.isDemo && a.bundleId === bundle.id && isTrajectoryFn(a));
    const passed = eps.filter(a => a.status === '已通过').length;
    const failed = eps.filter(a => a.status === '问题' || a.qualityTier === 'fail').length;
    const pending = eps.filter(a => a.status === '待质检' || a.status === '待深检').length;
    const tierS = eps.filter(a => a.qualityTier === 'S').length;
    const tierA = eps.filter(a => a.qualityTier === 'A').length;
    const segmented = eps.filter(a => Array.isArray(a.temporalSegments) && a.temporalSegments.length > 0).length;
    const bytes = eps.reduce((sum, a) => sum + Number(a.serverFile?.size || a.size || 0), 0);
    const frames = eps.reduce((sum, a) => sum + Number(a.frameCount ?? a.serverFile?.contentCheck?.recordCount ?? 0), 0);
    const ledgerState = failed > 0 ? 'failed' : pending > 0 ? 'pending' : (eps.length > 0 && passed === eps.length ? 'completed' : 'processing');
    return {
      bundleId: bundle.id,
      bundleName: bundle.name || bundle.id,
      sourceRoot: bundle.sourceRoot || '',
      provenanceVersion: bundle.provenanceVersion || eps[0]?.serverFile?.provenanceVersion || 'content-sha256-v1',
      status: bundle.status || '待质检',
      ledgerState,
      episodes: eps.length,
      frames,
      bytes,
      passed,
      failed,
      pending,
      tierS,
      tierA,
      segmented,
      primaryOwner: bundle.assignment?.primaryOwner || '',
      updatedAt: bundle.updatedAt || bundle.createdAt || '',
    };
  });

  const alerts = [];
  for (const vol of volumes) {
    if (vol.alertLevel !== 'ok') alerts.push({ level: vol.alertLevel, category: 'storage', title: vol.label, detail: `${vol.alertMessage}（剩余 ${vol.freeGiB} GiB）` });
  }
  if (jobSummary.failed > 0) alerts.push({ level: 'warning', category: 'queue', title: '后台失败/中断任务', detail: `当前有 ${jobSummary.failed} 个失败或中断任务待重试` });
  const unlockedRoutes = (state.robotRoutes || []).filter(r => !r.locked).length;
  if (unlockedRoutes > 0) alerts.push({ level: 'info', category: 'robot', title: '未锁定机台路由', detail: `${unlockedRoutes} 台已登记机台尚未锁定采集目录路由` });

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    volumes,
    jobs: jobSummary,
    alerts,
    ledgerSummary: {
      totalBundles: bundles.length,
      completed: bundles.filter(b => b.ledgerState === 'completed').length,
      pending: bundles.filter(b => b.ledgerState === 'pending').length,
      failed: bundles.filter(b => b.ledgerState === 'failed').length,
    },
    bundles,
  };
}

module.exports = {
  defaultConversionProfiles,
  normalizeConversionProfile,
  evaluateBundlePreflight,
  upsertRobotRoute,
  setRobotRouteLock,
  rotateRobotRouteToken,
  normalizeAssignment,
  listMyTodos,
  computeWorkloadAnalytics,
  computeOperationsLedger,
};
