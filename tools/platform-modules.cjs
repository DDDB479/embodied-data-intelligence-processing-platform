// Core + Pluggable Extension Registry (inspired by AgesHub's Core + Module architecture).
// Core modules are locked to guarantee minimal closed-loop platform integrity;
// extension adapters can be enabled/disabled cleanly at runtime with audit trails.

const CORE_MODULES = [
  { id: 'core.identity', name: '身份与权限底座', category: 'core', version: '3.11.0', locked: true, description: '本地加盐认证、RBAC 角色策略、数据域隔离与操作审计。' },
  { id: 'core.storage', name: 'SQLite WAL 与行级任务库', category: 'core', version: '3.11.0', locked: true, description: '事务文档库、行级 jobs/job_events 队列与资源池并发调度。' },
  { id: 'core.ingestion', name: '零拷贝入库与断点续传', category: 'core', version: '3.11.0', locked: true, description: '浏览器分片续传与服务端目录/NAS 挂载扫描（严格 SHA-256 / 快速元数据索引）。' },
  { id: 'core.quality', name: '证据型质检底座', category: 'core', version: '3.11.0', locked: true, description: '多进程并行质检、分级图像采样、物理/视觉深检与热缓存。' },
  { id: 'core.workbench', name: '键盘优先质检与切分工作台', category: 'core', version: '3.11.0', locked: true, description: '多视角同步播放、逐帧步进、多轨时间轴切分与 S/A 分级定级。' },
  { id: 'core.delivery', name: '验收门禁与可溯源交付', category: 'core', version: '3.11.0', locked: true, description: '官方 LeRobot v3.0 独立验包、MCAP/Zarr 输出与防篡改下载校验。' },
];

const EXTENSION_MODULES = [
  { id: 'dataset.hdf5-sequence', name: '逐帧 HDF5 遥操适配器', category: 'dataset', version: '3.11.0', locked: false, defaultEnabled: true, description: '按子目录聚合逐帧 HDF5 Episode，支持单遍内存读取与四路 H.264 同步预览。' },
  { id: 'dataset.umi-session', name: 'TeleUMI 会话适配器', category: 'dataset', version: '3.11.0', locked: false, defaultEnabled: true, description: '按 session_* 聚合 RGB/VIVE/夹爪数据流，校验同步与四元数范数。' },
  { id: 'dataset.lerobot-parquet', name: 'LeRobot v2/v3 Parquet 适配器', category: 'dataset', version: '3.11.0', locked: false, defaultEnabled: true, description: 'PyArrow 深度 Schema 校验、多视角对齐与官方 v3.0 转换。' },
  { id: 'ops.auto-segment', name: 'CPU 运动学自动切分预标', category: 'ai', version: '3.11.0', locked: false, defaultEnabled: true, description: '零 GPU 成本基于速度谷值与夹爪开合自动建议时间轴片段，支持单条试跑不落盘。' },
  { id: 'ops.conversion-profiles', name: '参数化转换发布方案与预检', category: 'delivery', version: '3.11.0', locked: false, defaultEnabled: true, description: '可复用 S/A 分层过滤、按片段拆分、尾部处理策略与发布前 Preflight 预检。' },
  { id: 'ops.robot-route-lock', name: '机台 SN 与目录路由锁定', category: 'ops', version: '3.11.0', locked: false, defaultEnabled: true, description: '统一物理机器人身份与采集目录路由，绑定后锁定防改名漂移，支持令牌轮换。' },
  { id: 'ops.workload-analytics', name: '人员/机台工作量对账与协作待办', category: 'ops', version: '3.11.0', locked: false, defaultEnabled: true, description: '按时间窗统计采集/质检/标注工作量（防主协重复计功），支持批次指派与我的待办。' },
  { id: 'ops.nas-ledger', name: '运行中心：磁盘监控与 Raw 流水账', category: 'ops', version: '3.11.0', locked: false, defaultEnabled: true, description: '监控本地/NAS 磁盘余量告警（<200 GiB）与 Raw → Episode 物化流水状态。' },
];

function defaultModuleStates() {
  const map = {};
  for (const mod of EXTENSION_MODULES) map[mod.id] = mod.defaultEnabled !== false;
  return map;
}

function listModules(storedStates = {}) {
  const states = { ...defaultModuleStates(), ...(storedStates && typeof storedStates === 'object' ? storedStates : {}) };
  const core = CORE_MODULES.map(item => ({ ...item, enabled: true }));
  const extensions = EXTENSION_MODULES.map(item => ({ ...item, enabled: states[item.id] !== false }));
  return {
    coreCount: core.length,
    extensionCount: extensions.length,
    enabledExtensionCount: extensions.filter(item => item.enabled).length,
    modules: [...core, ...extensions],
  };
}

function toggleModule(storedStates, moduleId, enabled) {
  const id = String(moduleId || '').trim();
  if (CORE_MODULES.some(item => item.id === id)) {
    const err = new Error(`核心模块 ${id} 不可停用`);
    err.status = 409;
    throw err;
  }
  const ext = EXTENSION_MODULES.find(item => item.id === id);
  if (!ext) {
    const err = new Error(`未找到扩展模块：${id}`);
    err.status = 404;
    throw err;
  }
  const next = { ...defaultModuleStates(), ...(storedStates && typeof storedStates === 'object' ? storedStates : {}) };
  next[id] = Boolean(enabled);
  return { states: next, module: { ...ext, enabled: next[id] } };
}

module.exports = { CORE_MODULES, EXTENSION_MODULES, defaultModuleStates, listModules, toggleModule };
