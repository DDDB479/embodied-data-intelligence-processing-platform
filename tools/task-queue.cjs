const crypto = require('node:crypto');
class TaskQueue {
  constructor(store, execute, options = {}) {
    this.store = store; this.execute = execute; this.busy = false; this.stopped = false;
    this.progressFlushMs = Math.max(0, Number(options.progressFlushMs ?? process.env.TASK_PROGRESS_FLUSH_MS ?? 750));
    const jobs = store.read('jobs');
    for (const job of jobs) if (job.status === 'running') Object.assign(job, { status: 'interrupted', finishedAt: new Date().toISOString(), error: '服务重启中断任务；请检查结果后重试。已完成文件不会回滚。' });
    store.write('jobs', jobs);
  }
  list() { return this.store.read('jobs'); }
  enqueue(kind, payload, user, retryOf = null) {
    const key = crypto.createHash('sha256').update(JSON.stringify([kind, payload, user.id])).digest('hex');
    const jobs = this.list(), duplicate = jobs.find(job => job.key === key && ['queued', 'running', 'paused'].includes(job.status));
    if (duplicate) return duplicate;
    const job = { id: `JOB-${crypto.randomUUID()}`, key, kind, payload, userId: user.id, userName: user.name, sessionVersion: user.sessionVersion, status: 'queued', completed: 0, total: 0, message: '等待执行', createdAt: new Date().toISOString(), retryOf };
    jobs.unshift(job); this.store.write('jobs', jobs); this.schedule(); return job;
  }
  update(id, patch) {
    const jobs = this.list(), job = jobs.find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    Object.assign(job, patch); this.store.write('jobs', jobs); return job;
  }
  pause(id) {
    const jobs = this.list(), job = jobs.find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    if (job.status === 'running') { const error = new Error('运行中的任务需要等待当前处理结束后才能暂停'); error.status = 409; throw error; }
    if (job.status !== 'queued') throw new Error('只有排队中的任务可以暂停');
    Object.assign(job, { status: 'paused', pausedAt: new Date().toISOString(), message: '任务已暂停，等待继续' });
    this.store.write('jobs', jobs); return job;
  }
  resume(id) {
    const jobs = this.list(), job = jobs.find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    if (job.status !== 'paused') throw new Error('只有已暂停的任务可以继续');
    Object.assign(job, { status: 'queued', resumedAt: new Date().toISOString(), message: '任务已继续，等待执行' });
    this.store.write('jobs', jobs); this.schedule(); return job;
  }
  remove(id) {
    const jobs = this.list(), job = jobs.find(item => item.id === id);
    if (!job) throw new Error('后台任务不存在');
    if (job.status === 'running') { const error = new Error('运行中的任务不能直接删除'); error.status = 409; throw error; }
    const remaining = jobs.filter(item => item.id !== id);
    this.store.track(remaining, 'jobs', jobs);
    this.store.write('jobs', remaining);
    return job;
  }
  schedule() { if (!this.stopped) setImmediate(() => this.drain()); }
  async drain() {
    if (this.busy || this.stopped) return;
    const job = this.list().findLast(item => item.status === 'queued');
    if (!job) return;
    this.busy = true;
    this.update(job.id, { status: 'running', startedAt: new Date().toISOString(), message: '正在执行' });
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
    }
    finally { if (progressTimer) clearTimeout(progressTimer); this.busy = false; this.schedule(); }
  }
  stop() { this.stopped = true; }
}
module.exports = { TaskQueue };
