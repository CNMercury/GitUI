import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sanitizeErrorText } from './security.mjs';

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
    message: typeof error.message === 'string' && error.message ? (sanitizeErrorText(error.message, { maxLength: 1000 }) || '操作失败') : '操作失败',
    code: typeof error.code === 'string' ? error.code : 'UNKNOWN',
    status: typeof error.status === 'number' ? error.status : null,
    detail: typeof error.detail === 'string' ? (sanitizeErrorText(error.detail, { maxLength: 4000 }) || null) : null,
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
    cancellable: record.cancellable !== false,
    phase: record.phase ?? null,
    phaseMessage: record.phaseMessage ?? null,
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
      cancellable: true,
      phase: null,
      phaseMessage: null,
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
      /** Publish the current execution phase. A non-cancellable phase tells the
       *  UI and cancel endpoint that the critical local step cannot be aborted. */
      setPhase: (update = {}) => {
        if (record.status !== 'running' || !update || typeof update !== 'object') return;
        if (update.phase !== undefined) record.phase = update.phase ? String(update.phase).slice(0, 80) : null;
        if (update.message !== undefined) record.phaseMessage = update.message ? String(update.message).slice(0, 200) : null;
        if (update.cancellable !== undefined) record.cancellable = Boolean(update.cancellable);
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
          // Once a critical phase ignores abort, a real Git failure must be
          // reported as failed rather than mislabelled as a user cancellation.
          const interrupted = record.cancellable !== false && (record.cancelRequested || controller.signal.aborted);
          if (interrupted || isCancellation(error)) {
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

  /**
   * Abort a running task and wait until its process tree and cleanup have settled.
   * A task in a non-cancellable critical phase returns `cancelOutcome:
   * 'not-cancellable'` immediately; it is never marked cancelled when it finishes.
   */
  async cancel(id) {
    const record = this.records.get(String(id || ''));
    if (!record) return null;
    if (record.status !== 'running') return { ...snapshot(record), cancelOutcome: 'already-finished' };
    if (!record.cancelRequested && record.cancellable === false) {
      return { ...snapshot(record), cancelOutcome: 'not-cancellable' };
    }
    if (!record.cancelRequested) {
      record.cancelRequested = true;
      record.progress = '正在取消…';
      this.emit(record);
      record.controller.abort();
    }
    await record.promise;
    const final = snapshot(record);
    const cancelOutcome = final.status === 'cancelled' ? 'cancelled' : final.status === 'succeeded' ? 'completed' : 'failed';
    return { ...final, cancelOutcome };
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
// Git lock / temporary object *reporting* after a failed or cancelled network
// operation. A Git lock file is an ownership claim, not disposable output:
// another terminal, IDE or worktree may have created it while our task was
// running. The in-memory task lock does not coordinate with those processes,
// so "the path did not exist before our task" is NOT proof that the file is
// ours. We therefore only report newly appeared artifacts; Gitrail never
// unlinks a lock it cannot prove it owns.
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
      // `worktrees` contains other checkouts' private admin directories; only the
      // current worktree's admin dir is passed explicitly by the caller.
      if (entry.name === 'objects' || entry.name === 'hooks' || entry.name === 'info' || entry.name === 'worktrees') continue;
      await walkGitLocks(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith('.lock')) {
      out.add(full);
    }
  }
}

async function collectGitArtifacts(root, snap) {
  await walkGitLocks(root, snap.locks);
  try {
    for (const entry of await fs.readdir(path.join(root, 'objects'), { withFileTypes: true })) {
      if (entry.isFile() && TEMP_OBJECT_RE.test(entry.name)) snap.temps.add(path.join(root, 'objects', entry.name));
    }
  } catch { /* unborn or missing objects directory */ }
  try {
    for (const entry of await fs.readdir(path.join(root, 'objects', 'pack'), { withFileTypes: true })) {
      if (entry.isFile() && TEMP_OBJECT_RE.test(entry.name)) snap.temps.add(path.join(root, 'objects', 'pack', entry.name));
    }
  } catch { /* no packs yet */ }
}

function artifactRoots(dirs) {
  return [...new Set(dirs.flat().filter((dir) => typeof dir === 'string' && dir).map((dir) => path.resolve(dir)))];
}

/** Snapshot lock/temp paths in the given Git admin and common directories. */
export async function snapshotGitArtifacts(...dirs) {
  const snap = { locks: new Set(), temps: new Set() };
  for (const root of artifactRoots(dirs)) await collectGitArtifacts(root, snap);
  return snap;
}

/**
 * Return lock/temp paths that appeared after the snapshot. Read-only: callers
 * may log or surface these candidates, but must not assume they own them.
 */
export async function findNewGitArtifacts(snapshot, ...dirs) {
  const current = { locks: new Set(), temps: new Set() };
  for (const root of artifactRoots(dirs)) await collectGitArtifacts(root, current);
  const fresh = [];
  for (const file of current.locks) if (!snapshot.locks.has(file)) fresh.push(file);
  for (const file of current.temps) if (!snapshot.temps.has(file)) fresh.push(file);
  return fresh.sort();
}
