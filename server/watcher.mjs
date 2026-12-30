import fs from 'node:fs';
import path from 'node:path';

/** Paths that must not trigger a repository refresh (our own probe, lock churn, object storage). */
export function isRelevantWatchPath(relPath) {
  if (relPath === null || relPath === undefined) return true;
  const rel = String(relPath).replace(/\\/g, '/');
  if (!rel) return true;
  if (rel.includes('.gitrail-write-probe-')) return false;
  if (rel === '.gitrail' || rel.startsWith('.gitrail/')) return false;
  if (rel.endsWith('.lock')) return false;
  if (rel === '.git/objects' || rel.startsWith('.git/objects/')) return false;
  if (rel === '.git/lfs' || rel.startsWith('.git/lfs/')) return false;
  if (rel.startsWith('.git/logs/')) return false;
  if (rel.startsWith('.git/hooks/')) return false;
  return true;
}

/**
 * Per-repository watcher shared by all SSE listeners. Linked worktrees
 * also watch the external Git directory on the same sequence and timers.
 * Events are coalesced with both a trailing debounce and a hard
 * maxWait so a continuous writer (build output, logs) cannot starve refresh.
 * Runtime watch errors are reported and retried with capped backoff; after a
 * recovery a synthetic repo-changed event catches clients up on missed edits.
 */
export function createRepoWatcher(options = {}) {
  const debounceMs = Math.max(20, Number(options.debounceMs) || 250);
  const maxWaitMs = Math.max(debounceMs, Number(options.maxWaitMs) || 1200);
  const restartBaseMs = Math.max(10, Number(options.restartBaseMs) || 200);
  const restartMaxMs = Math.max(restartBaseMs, Number(options.restartMaxMs) || 5000);
  const watchImpl = typeof options.watch === 'function' ? options.watch : (root, watchOptions, listener) => fs.watch(root, watchOptions, listener);
  const states = new Map();
  let nextWatchId = 0;

  function unref(timer) { if (timer && typeof timer.unref === 'function') timer.unref(); }

  function notifyError(state, message) {
    for (const listener of [...state.errorListeners]) {
      try { listener(message); } catch { /* one broken listener must not stop the rest */ }
    }
  }

  function clearTimers(state) {
    if (state.timer) clearTimeout(state.timer);
    if (state.maxTimer) clearTimeout(state.maxTimer);
    state.timer = null;
    state.maxTimer = null;
  }

  function emitChange(state, extra = {}) {
    if (state.subscribers.size === 0) { state.paths.clear(); return; }
    state.revision += 1;
    state.at = Date.now();
    const payload = {
      revision: state.revision, at: state.at, paths: [...state.paths].slice(0, 20),
      incomplete: state.incomplete || state.paths.size > 20, ...checkpoint(state.root), ...extra,
    };
    state.incomplete = false;
    state.paths.clear();
    for (const listener of [...state.subscribers]) {
      try { listener(payload); } catch { /* a disconnected listener must not stop others */ }
    }
  }

  function flush(state) {
    clearTimers(state);
    emitChange(state);
  }

  function handle(state, root, filename) {
    const external = root !== state.root;
    const rel = filename === null || filename === undefined ? '' : String(filename).replace(/\\/g, '/');
    if (external && rel && state.admin.prefix && !rel.startsWith(state.admin.prefix)
        && !/^(?:refs\/|reftable\/|packed-refs$|config$|shallow$|HEAD$)/.test(rel)) return;
    if (!isRelevantWatchPath(external ? '.git/' + rel : rel)) return;
    if (rel) {
      // Windows recursive fs.watch also reports directory-mtime changes for the
      // parent folders (.git, .git/refs/...). The actual child file event is
      // delivered too, so ignoring directory-only events removes noise from
      // ignored subtrees without losing real HEAD/ref/worktree changes.
      try { if (fs.statSync(path.join(root, rel)).isDirectory()) return; } catch { /* deleted path: keep it relevant */ }
      // Never send external filenames to clients. Only our own index can
      // safely use the worktree-only refresh path. All refs require a full read.
      if (external && rel !== state.admin.prefix + 'index') state.incomplete = true;
      else if (state.paths.size < 30) state.paths.add(external ? '.git/index' : rel);
    }
    // Sequence is assigned before debounce. A read may already cover a queued event.
    state.sequence += 1;
    if (!rel) state.incomplete = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => { state.timer = null; flush(state); }, debounceMs);
    unref(state.timer);
    if (!state.maxTimer) {
      state.maxTimer = setTimeout(() => { state.maxTimer = null; flush(state); }, maxWaitMs);
      unref(state.maxTimer);
    }
  }

  function scheduleRestart(state) {
    if (state.restartTimer || state.subscribers.size === 0) return;
    const delay = Math.min(restartMaxMs, restartBaseMs * Math.pow(2, Math.min(state.restartAttempts, 10)));
    state.restartAttempts += 1;
    state.restartTimer = setTimeout(() => {
      state.restartTimer = null;
      if (states.get(state.root) !== state || state.subscribers.size === 0) return;
      start(state);
    }, delay);
    unref(state.restartTimer);
  }

  function attach(state, recursive) {
    const watchOptions = recursive ? { recursive: true, persistent: false } : { persistent: false };
    const handles = [];
    const group = { close() { for (const handle of handles) handle.close(); } };
    try {
      const roots = state.admin ? [state.root, state.admin.dir] : [state.root];
      for (const root of roots) {
        const watcher = watchImpl(root, watchOptions, (_eventType, filename) => {
          if (state.watcher === group) handle(state, root, filename);
        });
        handles.push(watcher);
        watcher.on('error', (error) => handleWatcherError(state, group, error));
        watcher.unref?.();
      }
      state.watcher = group;
    } catch (error) {
      group.close();
      throw error;
    }
  }

  function handleWatcherError(state, watcher, error) {
    if (state.watcher !== watcher) return;
    state.error = String(error?.message || error);
    state.needsCatchUp = true;
    state.watcher = null;
    try { watcher.close(); } catch { /* already closed */ }
    notifyError(state, state.error);
    scheduleRestart(state);
  }

  function start(state) {
    let recursiveError = null;
    try {
      attach(state, true);
      state.recursive = true;
    } catch (error) {
      recursiveError = String(error?.message || error);
      try {
        // Fallback for platforms without recursive watching. It only sees the
        // repo root, so runtime recovery still prefers recursive when possible.
        attach(state, false);
        state.recursive = false;
      } catch (secondError) {
        state.error = String(secondError?.message || secondError);
        state.needsCatchUp = true;
        state.watcher = null;
        notifyError(state, state.error);
        scheduleRestart(state);
        return;
      }
    }
    state.restartAttempts = 0;
    state.error = recursiveError;
    if (state.needsCatchUp) {
      state.needsCatchUp = false;
      notifyError(state, null);
      // A watch outage may have hidden edits: force one coalesced refresh.
      queueMicrotask(() => {
        if (state.watcher && states.get(state.root) === state && state.subscribers.size > 0) flush(state);
      });
    }
  }

  function ensure(root, admin) {
    let state = states.get(root);
    if (state) return state;
    state = {
      root, admin, watchId: ++nextWatchId, sequence: 0, incomplete: false, revision: 0, at: null, subscribers: new Set(), errorListeners: new Set(),
      paths: new Set(), timer: null, maxTimer: null, watcher: null, error: null,
      restartTimer: null, restartAttempts: 0, recursive: false, needsCatchUp: false,
    };
    states.set(root, state);
    start(state);
    return state;
  }

  function stop(state) {
    clearTimers(state);
    if (state.restartTimer) clearTimeout(state.restartTimer);
    state.restartTimer = null;
    state.paths.clear();
    try { state.watcher?.close(); } catch { /* already closed */ }
    state.watcher = null;
    state.subscribers.clear();
    state.errorListeners.clear();
    if (states.get(state.root) === state) states.delete(state.root);
  }

  function subscribe(root, listener, onError, admin = null) {
    const state = ensure(root, admin);
    state.subscribers.add(listener);
    if (typeof onError === 'function') state.errorListeners.add(onError);
    // An initial start attempt happens before the first subscriber exists, so
    // scheduleRestart could not arm a retry. Kick it off now that someone is listening.
    if (!state.watcher && !state.restartTimer) start(state);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      state.subscribers.delete(listener);
      if (typeof onError === 'function') state.errorListeners.delete(onError);
      if (state.subscribers.size === 0) stop(state);
    };
  }

  function checkpoint(root) {
    const state = states.get(root);
    return state && state.watcher ? { watchId: state.watchId, sequence: state.sequence } : null;
  }

  function revision(root) {
    return states.get(root)?.revision ?? 0;
  }

  function status(root) {
    const state = states.get(root);
    if (!state) return { watching: false, recursive: false, revision: 0, error: null, restarting: false };
    return { watching: Boolean(state.watcher), recursive: state.recursive, revision: state.revision, error: state.error, restarting: Boolean(state.restartTimer) };
  }

  function closeAll() {
    for (const state of [...states.values()]) stop(state);
  }

  return { subscribe, revision, checkpoint, status, closeAll };
}
