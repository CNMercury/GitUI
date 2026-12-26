import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// A small in-memory task registry for cancellable Git network operations.
// Git commands run in child processes; the task AbortSignal is forwarded to them
// so cancellation terminates the whole process tree before the task settles.

const FINISHED_TASK_TTL_MS = 30 * 60 * 1000;
const MAX_FINISHED_TASKS = 60;

export function cancelledError() {
  const error = new Error('操作已取消。');
  error.name = 'AbortError';
  error.code = 'GIT_CANCELLED';
  error.status = 499;
  return error;
}

export function isCancellation(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'GIT_CANCELLED' || error.code === 'ABORT_ERR');
}

function serializeError(error) {
  if (!error) return { message: '操作失败', code: 'UNKNOWN', status: null, detail: null };
  return {
    message: typeof error.message === 'string' && error.message ? error.message : '操作失败',
    code: typeof error.code === 'string' ? error.code : 'UNKNOWN',
    status: typeof error.status === 'number' ? error.status : null,
    detail: typeof error.detail === 'string' ? error.detail.slice(0, 4000) : null,
  };
}

function snapshot(record) {
  return {
    id: record.id,
    kind: record.kind,
    action: record.action,
    repo: record.repo,
    remoteName: record.remoteName,
    label: record.label,
    status: record.status,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    cancelRequested: record.cancelRequested,
    progress: record.progress,
    error: record.error,
    result: record.result,
  };
}

/** Race a promise against an AbortSignal without leaking the underlying rejection. */
export function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(cancelledError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      Promise.resolve(promise).catch(() => {});
      reject(cancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export class TaskManager {
  constructor(options = {}) {
    this.records = new Map();
    this.listeners = new Set();
    this.finishedTtlMs = options.finishedTtlMs ?? FINISHED_TASK_TTL_MS;
    this.maxFinished = options.maxFinished ?? MAX_FINISHED_TASKS;
    this.now = options.now ?? (() => Date.now());
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(record) {
    const value = snapshot(record);
    for (const listener of this.listeners) {
      try { listener(value); } catch { /* a slow listener must not break a task */ }
    }
  }

  /**
   * Register and immediately start an asynchronous task.
   * `run(context)` receives { taskId, signal, setProgress, throwIfCancelled }.
   * It must throw (or let runGit throw GIT_CANCELLED) when the signal is aborted.
   */
  start(spec) {
    const now = this.now();
    const record = {
      id: 'tsk_' + randomUUID().replace(/-/g, '').slice(0, 20),
      kind: spec.kind || 'task',
      action: spec.action ?? null,
      repo: spec.repo ?? null,
      remoteName: spec.remoteName ?? null,
      label: spec.label || '',
      status: 'running',
      createdAt: now,
      startedAt: now,
      endedAt: null,
      cancelRequested: false,
      progress: null,
      error: null,
      result: null,
    };
    const controller = new AbortController();
    Object.defineProperty(record, 'controller', { value: controller, enumerable: false });
    const context = {
      taskId: record.id,
      signal: controller.signal,
      setProgress: (text) => {
        if (record.status !== 'running') return;
        record.progress = text ? String(text).slice(0, 200) : null;
        this.emit(record);
      },
      throwIfCancelled: () => {
        if (controller.signal.aborted) throw cancelledError();
      },
    };
    this.records.set(record.id, record);
    this.prune();
    record.promise = (async () => {
      try {
        const result = await spec.run(context);
        if (record.status === 'running') {
          record.status = 'succeeded';
          record.result = result ?? null;
        }
      } catch (error) {
        if (record.status === 'running') {
          if (record.cancelRequested || controller.signal.aborted || isCancellation(error)) {
            record.status = 'cancelled';
            record.error = null;
          } else {
            record.status = 'failed';
            record.error = serializeError(error);
          }
        }
      } finally {
        record.endedAt = this.now();
        record.progress = null;
        this.emit(record);
        this.prune();
      }
      return snapshot(record);
    })();
    record.promise.catch(() => {});
    this.emit(record);
    return snapshot(record);
  }

  get(id) {
    const record = this.records.get(String(id || ''));
    return record ? snapshot(record) : null;
  }

  has(id) { return this.records.has(String(id || '')); }

  list(options = {}) {
    const values = [...this.records.values()];
    const filtered = values.filter((record) => {
      if (options.repo && record.repo !== options.repo) return false;
      if (options.active === true && record.status !== 'running') return false;
      if (options.active === false && record.status === 'running') return false;
      return true;
    });
    filtered.sort((a, b) => b.createdAt - a.createdAt);
    return filtered.slice(0, Math.max(1, Math.min(Number(options.limit) || 50, 200))).map(snapshot);
  }

  /** Abort a running task and wait until its process tree and cleanup have settled. */
  async cancel(id) {
    const record = this.records.get(String(id || ''));
    if (!record) return null;
    if (record.status !== 'running') return snapshot(record);
    if (!record.cancelRequested) {
      record.cancelRequested = true;
      record.progress = '正在取消…';
      this.emit(record);
      record.controller.abort();
    }
    await record.promise;
    return snapshot(record);
  }

  async wait(id) {
    const record = this.records.get(String(id || ''));
    if (!record) return null;
    await record.promise;
    return snapshot(record);
  }

  prune() {
    const cutoff = this.now() - this.finishedTtlMs;
    const finished = [...this.records.values()]
      .filter((record) => record.status !== 'running')
      .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
    for (const record of finished) {
      if (record.endedAt && record.endedAt < cutoff) this.records.delete(record.id);
    }
    const remaining = [...this.records.values()].filter((record) => record.status !== 'running').sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
    while (remaining.length > this.maxFinished) {
      const oldest = remaining.shift();
      if (oldest) this.records.delete(oldest.id);
    }
  }
}

// ---------------------------------------------------------------------------
// Git lock / temporary object cleanup after a cancelled network operation.
// We snapshot before the task starts and only remove files that appeared while
// it was running, so an unrelated pre-existing lock is never touched.
// ---------------------------------------------------------------------------

const TEMP_OBJECT_RE = /^(?:tmp_obj_|tmp_pack_|tmp_idx_|tmp_rev_|incoming-)/;

async function walkGitLocks(dir, out, depth = 0) {
  if (depth > 8) return;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Object storage rarely uses .lock files and is far too large to scan recursively.
      if (entry.name === 'objects' || entry.name === 'hooks' || entry.name === 'info') continue;
      await walkGitLocks(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith('.lock')) {
      out.add(full);
    }
  }
}

export async function snapshotGitArtifacts(gitDir) {
  const snap = { locks: new Set(), temps: new Set() };
  await walkGitLocks(gitDir, snap.locks);
  try {
    for (const entry of await fs.readdir(path.join(gitDir, 'objects'), { withFileTypes: true })) {
      if (entry.isFile() && TEMP_OBJECT_RE.test(entry.name)) snap.temps.add(path.join(gitDir, 'objects', entry.name));
    }
  } catch { /* unborn or missing objects directory */ }
  try {
    for (const entry of await fs.readdir(path.join(gitDir, 'objects', 'pack'), { withFileTypes: true })) {
      if (entry.isFile() && TEMP_OBJECT_RE.test(entry.name)) snap.temps.add(path.join(gitDir, 'objects', 'pack', entry.name));
    }
  } catch { /* no packs yet */ }
  return snap;
}

/** Remove lock/temp files that did not exist before the task started. Returns removed paths. */
export async function cleanupGitArtifacts(gitDir, snapshot) {
  const removed = [];
  const locks = new Set();
  await walkGitLocks(gitDir, locks);
  for (const file of locks) {
    if (snapshot.locks.has(file)) continue;
    try { await fs.unlink(file); removed.push(file); } catch { /* already gone or locked */ }
  }
  const temps = new Set();
  try {
    for (const entry of await fs.readdir(path.join(gitDir, 'objects'), { withFileTypes: true })) {
      if (entry.isFile() && TEMP_OBJECT_RE.test(entry.name)) temps.add(path.join(gitDir, 'objects', entry.name));
    }
  } catch {}
  try {
    for (const entry of await fs.readdir(path.join(gitDir, 'objects', 'pack'), { withFileTypes: true })) {
      if (entry.isFile() && TEMP_OBJECT_RE.test(entry.name)) temps.add(path.join(gitDir, 'objects', 'pack', entry.name));
    }
  } catch {}
  for (const file of temps) {
    if (snapshot.temps.has(file)) continue;
    try { await fs.unlink(file); removed.push(file); } catch {}
  }
  return removed;
}
