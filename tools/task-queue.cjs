const crypto = require('node:crypto');

const RESOURCE_BY_KIND = {
  quality: 'quality', deep: 'quality', recheck: 'quality',
  preview: 'encode', convert: 'encode', delivery: 'encode',
  verify: 'verify', backup: 'io', provenance: 'io',
};
const RESOURCE_PRIORITY = { io: 0, quality: 1, encode: 2, verify: 3 };

class TaskQueue {
  constructor(store, execute, options = {}) {
    this.store = store; this.execute = execute; this.stopped = false;
    this.progressFlushMs = Math.max(0, Number(options.progressFlushMs ?? process.env.TASK_PROGRESS_FLUSH_MS ?? 750));
    const environmentLimits = (() => {
      try { return JSON.parse(process.env.TASK_RESOURCE_LIMITS || '{}'); }
      catch { return {}; }
    })();
    this.resourceLimits = { io: 2, quality: 2, encode: 1, verify: 1, ...environmentLimits, ...(options.resourceLimits || {}) };
    this.runningByResource = new Map();
    this.drainPromise = null; this.scheduled = false;
    for (const job of this.list()) {
      if (job.status === 'running') this.update(job.id, { status: 'interrupted', finishedAt: new Date().toISOString(), error: '服务重启中断任务；请检查结果后重试。已完成文件不会回滚。' });
    }
  }
  list() { return this.store.listJobs(); }
  resourceForKind(kind) { return RESOURCE_BY_KIND[kind] || 'io'; }
  save(job) {
    job.updatedAt = new Date().toISOString();
    this.store.saveJob(job);
    this.store.recordJobEvent(job);
    return job;
  }
  enqueue(kind, payload, user, retryOf = null) {
    const key = crypto.createHash('sha256').update(JSON.stringify([kind, payload, user.id])).digest('hex');
    const duplicate = this.list().find(job => job.key === key && ['queued', 'running', 'paused'].includes(job.status));
    if (duplicate) return duplicate;
    const now = new Date().toISOString();
    const job = {
      id: `JOB-${crypto.randomUUID()}`, key, kind, resourceClass: this.resourceForKind(kind), payload,
      userId: user.id, userName: user.name, sessionVersion: user.sessionVersion,
      status: 'queued', completed: 0, total: 0, message: '等待执行', createdAt: now, updatedAt: now, retryOf,
    };
    this.save(job); this.schedule(); return job;
  }
  update(id, patch) {
    const job = this.list().find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    Object.assign(job, patch); return this.save(job);
  }
  pause(id) {
    const job = this.list().find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    if (job.status === 'running') { const error = new Error('运行中的任务需要等待当前处理结束后才能暂停'); error.status = 409; throw error; }
    if (job.status !== 'queued') throw new Error('只有排队中的任务可以暂停');
    Object.assign(job, { status: 'paused', pausedAt: new Date().toISOString(), message: '任务已暂停，等待继续' });
    return this.save(job);
  }
  resume(id) {
    const job = this.list().find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    if (job.status !== 'paused') throw new Error('只有已暂停的任务可以继续');
    Object.assign(job, { status: 'queued', resumedAt: new Date().toISOString(), message: '任务已继续，等待执行' });
    this.save(job); this.schedule(); return job;
  }
  remove(id) {
    const job = this.list().find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    if (job.status === 'running') { const error = new Error('运行中的任务不能直接删除'); error.status = 409; throw error; }
    this.store.deleteJob(id); return job;
  }
  schedule() {
    if (this.stopped || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.drain().catch(error => console.error('[task-queue]', error));
    });
  }
  async drain() {
    if (this.stopped) return;
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = this.drainAvailable();
    try { return await this.drainPromise; }
    finally { this.drainPromise = null; if (!this.stopped && this.list().some(job => job.status === 'queued')) this.schedule(); }
  }
  async drainAvailable() {
    const active = new Set();
    while (!this.stopped) {
      const queued = this.list().filter(job => job.status === 'queued').sort((left, right) => {
        const leftResource = left.resourceClass || this.resourceForKind(left.kind), rightResource = right.resourceClass || this.resourceForKind(right.kind);
        return (RESOURCE_PRIORITY[leftResource] ?? 9) - (RESOURCE_PRIORITY[rightResource] ?? 9) || String(left.createdAt).localeCompare(String(right.createdAt));
      });
      let launched = 0;
      for (const job of queued) {
        const resource = job.resourceClass || this.resourceForKind(job.kind);
        const activeCount = Number(this.runningByResource.get(resource) || 0), limit = Math.max(1, Number(this.resourceLimits[resource] || 1));
        if (activeCount >= limit) continue;
        this.runningByResource.set(resource, activeCount + 1);
        let promise;
        promise = this.runJob(job, resource).finally(() => {
          active.delete(promise);
          this.runningByResource.set(resource, Math.max(0, Number(this.runningByResource.get(resource) || 0) - 1));
        });
        active.add(promise); launched++;
      }
      if (!active.size) break;
      if (launched) continue;
      await Promise.race(active);
    }
  }
  async runJob(job, resource) {
    this.update(job.id, { status: 'running', startedAt: new Date().toISOString(), message: `正在执行 · ${resource}` });
    let pendingProgress = null, progressTimer = null, lastProgressWrite = Date.now(), progressError = null;
    const flushProgress = () => {
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
      if (!pendingProgress) return;
      const patch = pendingProgress; pendingProgress = null; lastProgressWrite = Date.now();
      try { this.update(job.id, patch); }
      catch (error) { progressError = error; }
    };
    const reportProgress = patch => {
      pendingProgress = { ...(pendingProgress || {}), ...(patch || {}) };
      const wait = Math.max(0, this.progressFlushMs - (Date.now() - lastProgressWrite));
      if (wait === 0) flushProgress();
      else if (!progressTimer) progressTimer = setTimeout(flushProgress, wait);
    };
    try {
      const result = await this.execute(job, reportProgress);
      flushProgress();
      if (progressError) throw progressError;
      this.update(job.id, { status: 'succeeded', finishedAt: new Date().toISOString(), result, message: '执行完成；数据是否合格请查看检测结果' });
    } catch (error) {
      flushProgress();
      this.update(job.id, { status: 'failed', finishedAt: new Date().toISOString(), error: error.message, message: '执行失败，保留证据供重试' });
    } finally {
      if (progressTimer) clearTimeout(progressTimer);
      this.schedule();
    }
  }
  stop() { this.stopped = true; }
}

module.exports = { TaskQueue, RESOURCE_BY_KIND, RESOURCE_PRIORITY };
