import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { gitApi } from '../api';
import type { RepoInfo, ToastTone, WatchCheckpoint } from '../types';

type Scope = 'all' | 'worktree';
type Change = Partial<WatchCheckpoint> & { paths?: string[]; incomplete?: boolean };
type Read = { path: string; all?: WatchCheckpoint; worktree?: WatchCheckpoint };

function scopeOf(event: Change): Scope {
  if (event.incomplete || !event.paths?.length) return 'all';
  return event.paths.every((path) => path && (path === '.git/index' || !/^\.git(?:\/|$)/i.test(path)))
    ? 'worktree' : 'all';
}

function covered(event: Change, checkpoint?: WatchCheckpoint) {
  return checkpoint && event.watchId === checkpoint.watchId && event.sequence !== undefined && event.sequence <= checkpoint.sequence;
}

function historyChanged(previous: RepoInfo, next: RepoInfo) {
  return previous.head?.hash !== next.head?.hash || previous.branch !== next.branch
    || previous.branchCount !== next.branchCount || previous.tagCount !== next.tagCount
    || previous.operation?.type !== next.operation?.type || previous.remoteCount !== next.remoteCount;
}

export function useRepoUpdates(
  repo: RepoInfo | null,
  pathRef: RefObject<string | null>,
  sequence: RefObject<number>,
  onRead: (repo: RepoInfo) => void,
  toast: (message: string, tone?: ToastTone) => void,
) {
  const [historyVersion, setHistoryVersion] = useState(0);
  const [watchPaused, setWatchPaused] = useState(false);
  const [refreshingRepo, setRefreshingRepo] = useState(false);
  const [stale, setStale] = useState(false);
  const current = useRef(repo);
  current.current = repo;
  const lastRead = useRef<Read | null>(null);
  const inFlight = useRef<Promise<RepoInfo | null> | null>(null);
  const fullReadPending = useRef(false);

  const refresh = useCallback((scope: Scope = 'all') => {
    const previous = current.current;
    if (!previous || previous.path !== repo?.path || previous.path !== pathRef.current) return Promise.resolve(null);
    const path = previous.path;
    // A worktree-only refresh must not downgrade an overlapping full refresh.
    fullReadPending.current ||= scope === 'all';
    const fullRead = fullReadPending.current;
    const seq = ++sequence.current;
    const valid = () => pathRef.current === path && seq === sequence.current;
    setRefreshingRepo(true);
    const request = gitApi.repo(path, window.location.hash.split('?')[0] === '#/changes').then((result) => {
      if (!valid()) return null;
      const full = fullRead || historyChanged(previous, result.repo);
      if (result.checkpoint) {
        const past = lastRead.current?.path === path ? lastRead.current.all : undefined;
        lastRead.current = { path, worktree: result.checkpoint, all: full ? result.checkpoint : past };
      }
      onRead(result.repo);
      setStale(false);
      if (full) setHistoryVersion((version) => version + 1);
      return result.repo;
    }).catch((caught) => {
      if (valid()) {
        setStale(true);
        toast('刷新仓库状态失败：' + (caught instanceof Error ? caught.message : '未知错误'), 'error');
      }
      return null;
    }).finally(() => {
      if (inFlight.current === request) {
        inFlight.current = null;
        fullReadPending.current = false;
        setRefreshingRepo(false);
      }
    });
    inFlight.current = request;
    return request;
  }, [repo?.path, onRead, pathRef, sequence, toast]);

  useEffect(() => {
    setStale(false);
    setRefreshingRepo(false);
    lastRead.current = null;
    inFlight.current = null;
    fullReadPending.current = false;
    if (!repo?.path) return;
    const path = repo.path;
    const Ctor = globalThis.EventSource ?? window.EventSource;
    setWatchPaused(typeof Ctor !== 'function');
    if (typeof Ctor !== 'function') return;
    let disposed = false;
    let timer: number | null = null;
    let pending: Change[] = [];
    let connected = false;
    let interrupted = false;
    let source: EventSource;
    const flush = async () => {
      timer = null;
      // Only skip notifications known to precede the start of a successful read.
      // An event arriving during Git status must still trigger a follow-up.
      while (inFlight.current && !disposed) await inFlight.current;
      if (disposed || pathRef.current !== path) return;
      const last = lastRead.current;
      const changes = pending.filter((event) => last?.path !== path || !covered(event, last[scopeOf(event)]));
      pending = [];
      if (changes.length) void refresh(changes.every((event) => scopeOf(event) === 'worktree') ? 'worktree' : 'all');
    };
    const schedule = (change: Change = {}) => {
      if (disposed) return;
      pending.push(change);
      if (timer === null) timer = window.setTimeout(flush, 300);
    };
    const pause = () => { if (!disposed) { interrupted = true; setWatchPaused(true); } };
    function ready(event: MessageEvent) {
      if (disposed) return;
      if (connected || interrupted) { lastRead.current = null; schedule(); }
      connected = true;
      try {
        const data = JSON.parse(event.data);
        interrupted = !data.watching || Boolean(data.error);
        setWatchPaused(interrupted);
      } catch { pause(); }
    }
    try {
      source = new Ctor('/api/events?path=' + encodeURIComponent(path));
      source.addEventListener('repo-changed', (event) => {
        try { schedule(JSON.parse((event as MessageEvent).data)); } catch { schedule(); }
      });
      source.addEventListener('ready', ready);
      source.addEventListener('watch-ready', ready);
      source.addEventListener('watch-error', pause);
      source.addEventListener('error', pause);
    } catch { pause(); }
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      source?.close();
    };
  }, [repo?.path, pathRef, refresh]);
  return { refresh, historyVersion, watchPaused, refreshingRepo, stale };
}
