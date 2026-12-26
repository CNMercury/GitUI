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
  if (rel.startsWith('.git/logs/')) return false;
  if (rel.startsWith('.git/hooks/')) return false;
  return true;
}

/**
 * Per-repository file watcher with trailing-edge debounce. One fs.watch per
 * subscribed repo feeds all SSE listeners; rapid external writes (editors,
 * git CLI, branch switches) coalesce into a single repo-changed event.
 */
export function createRepoWatcher(options = {}) {
  const debounceMs = Math.max(20, Number(options.debounceMs) || 250);
  const states = new Map();

  function handle(state, eventType, filename) {
    const rel = filename === null || filename === undefined ? '' : String(filename).replace(/\\/g, '/');
    if (!isRelevantWatchPath(rel)) return;
    if (rel) {
      // Windows recursive fs.watch also reports directory-mtime changes for the
      // parent folders (.git, .git/refs/...). The actual child file event is
      // delivered too, so ignoring directory-only events removes noise from
      // ignored subtrees without losing real HEAD/ref/worktree changes.
      try { if (fs.statSync(path.join(state.root, rel)).isDirectory()) return; } catch { /* deleted path: keep it relevant */ }
      if (state.paths.size < 30) state.paths.add(rel);
    }
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => flush(state), debounceMs);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }

  function flush(state) {
    state.timer = null;
    if (state.subscribers.size === 0) { state.paths.clear(); return; }
    state.revision += 1;
    state.at = Date.now();
    const payload = { revision: state.revision, at: state.at, paths: [...state.paths].slice(0, 20) };
    state.paths.clear();
    for (const listener of [...state.subscribers]) {
      try { listener(payload); } catch { /* a disconnected listener must not stop others */ }
    }
  }

  function start(state) {
    try {
      const watcher = fs.watch(state.root, { recursive: true, persistent: false }, (eventType, filename) => handle(state, eventType, filename));
      watcher.on('error', (error) => { state.error = String(error?.message || error); });
      if (typeof watcher.unref === 'function') watcher.unref();
      state.watcher = watcher;
    } catch (error) {
      state.error = String(error?.message || error);
      // Retry a non-recursive root watch if recursive watching is unavailable.
      try {
        const watcher = fs.watch(state.root, { persistent: false }, (eventType, filename) => handle(state, eventType, filename));
        watcher.on('error', (err) => { state.error = String(err?.message || err); });
        if (typeof watcher.unref === 'function') watcher.unref();
        state.watcher = watcher;
      } catch (secondError) { state.error = String(secondError?.message || secondError); }
    }
  }

  function ensure(root) {
    let state = states.get(root);
    if (state) return state;
    state = { root, revision: 0, at: null, subscribers: new Set(), paths: new Set(), timer: null, watcher: null, error: null };
    states.set(root, state);
    start(state);
    return state;
  }

  function stop(state) {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.paths.clear();
    try { state.watcher?.close(); } catch {}
    state.watcher = null;
    states.delete(state.root);
  }

  function subscribe(root, listener) {
    const state = ensure(root);
    state.subscribers.add(listener);
    return () => {
      state.subscribers.delete(listener);
      if (state.subscribers.size === 0) stop(state);
    };
  }

  function revision(root) {
    return states.get(root)?.revision ?? 0;
  }

  function status(root) {
    const state = states.get(root);
    if (!state) return { watching: false, revision: 0, error: null };
    return { watching: Boolean(state.watcher), revision: state.revision, error: state.error };
  }

  function closeAll() {
    for (const state of [...states.values()]) stop(state);
  }

  return { subscribe, revision, status, closeAll };
}
