import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { HistoryResponse } from '../types';

const PAGE_SIZE = 100;
type Scope = 'all' | 'current';
type Position = { hash: string; top?: number; visibleHash?: string; skip?: number; limit?: number };

function row(hash: string) {
  return document.querySelector<HTMLElement>('.commit-row[data-commit="' + hash + '"]');
}

function position(hash: string | null, page?: HistoryResponse | null): Position | null {
  if (!hash) return null;
  const selected = row(hash);
  const rect = selected?.getBoundingClientRect();
  if (!selected || !rect?.height) return { hash };
  const top = document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0;
  if (rect.bottom > top && rect.top < window.innerHeight) return { hash, top: rect.top };

  // The user may have scrolled away from the selection. Restore the line
  // being read, while still querying by the selected hash to verify its scope.
  const list = selected.closest('.timeline-list');
  const bounds = list?.getBoundingClientRect();
  if (!bounds || bounds.bottom <= top || bounds.top >= window.innerHeight) return { hash };
  const index = Math.max(0, Math.floor((top - bounds.top) / rect.height));
  const visible = list?.querySelectorAll<HTMLElement>('.commit-row')[index];
  if (!visible?.dataset.commit) return { hash };
  const visibleTop = visible.getBoundingClientRect().top;
  // Keep the existing window when possible. Centering it on the off-screen
  // selection can otherwise insert rows above the page header on refresh.
  const selectedIndex = page?.commits.findIndex((commit) => commit.hash === hash) ?? -1;
  const limit = Math.min(300, Math.max(PAGE_SIZE, page?.commits.length ?? 0));
  const skip = page && selectedIndex >= 0
    ? page.skip + Math.max(0, Math.min(index, selectedIndex, page.commits.length - limit))
    : undefined;
  return { hash, visibleHash: visible.dataset.commit, top: visibleTop, skip, limit };
}

export function useTimelineHistory(scope: Scope, mergesOnly: boolean, searching: boolean) {
  const { repo, historyVersion, focusCommit, toast } = useApp();
  const key = [repo.path, scope, mergesOnly].join('\0');
  const [page, setPage] = useState<HistoryResponse | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [locating, setLocating] = useState<string | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const loadedKey = useRef('');
  const loadedVersion = useRef(-1);
  const wasSearching = useRef(false);
  const more = useRef<AbortController | null>(null);
  const anchor = useRef<Position | null>(null);
  const jump = useRef<Position | 'latest' | null>(null);
  const selection = useRef<string | null>(null);
  const restore = useRef<Position | null>(null);

  function select(hash: string | null) {
    selection.current = hash;
    setSelected(hash);
    setMissing(null);
  }

  function locate(hash: string | null) {
    jump.current = hash ? { hash } : 'latest';
    setLocating(hash);
    restore.current = null;
    setRevision((value) => value + 1);
  }

  function rememberPosition() {
    restore.current = position(selection.current, page);
  }

  function restorePosition() {
    if (!restore.current) return;
    if (loadedKey.current !== key || mergesOnly || loadedVersion.current !== historyVersion) {
      jump.current = restore.current;
      setRevision((value) => value + 1);
    } else {
      anchor.current = restore.current;
    }
    restore.current = null;
  }

  useLayoutEffect(() => {
    if (!anchor.current || pending || searching) return;
    const { hash, top, visibleHash } = anchor.current;
    const element = row(visibleHash ?? hash);
    anchor.current = null;
    if (!element) { row(hash)?.scrollIntoView({ block: 'center' }); return; }
    if (top !== undefined) window.scrollBy?.(0, element.getBoundingClientRect().top - top);
    else element.scrollIntoView({ block: 'center' });
  });

  useEffect(() => {
    // The page consumes the navigation intent and resets filters together.
    // Never test a new hash against the previous page's hasMore flag.
    if (focusCommit) return;
    if (searching) {
      wasSearching.current = true;
      setPending(false);
      setLoadingMore(false);
      return;
    }
    const sameScope = loadedKey.current === key;
    const resume = wasSearching.current;
    wasSearching.current = false;
    if (resume && sameScope && loadedVersion.current === historyVersion && !jump.current && page && !error) return;
    const controller = new AbortController();
    const requested = jump.current;
    const target = requested === 'latest' ? null : requested || (sameScope ? position(selection.current, page) : null);
    const focus = target?.hash;
    const keepPage = sameScope && !requested;
    setPending(true);
    setError(null);
    setLoadingMore(false);
    setMissing(null);
    if (!keepPage) {
      setPage(null);
      select(null);
    }
    gitApi.history(repo.path, { limit: target?.limit ?? PAGE_SIZE, skip: target?.skip, scope, mergesOnly, focus, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      jump.current = null;
      setLocating(null);
      loadedKey.current = key;
      loadedVersion.current = historyVersion;
      setPending(false);
      setPage(result);
      const wanted = keepPage ? selection.current : focus;
      const found = wanted && result.commits.some((commit) => commit.hash === wanted);
      const current = repo.head?.hash;
      if (found) {
        select(wanted);
        if (target && wanted === focus) anchor.current = keepPage ? position(wanted) : target;
      } else if (wanted) {
        select(null);
        setMissing(wanted);
      } else {
        select(current && result.commits.some((commit) => commit.hash === current) ? current : result.commits[0]?.hash ?? null);
      }
    }).catch((caught) => {
      if (controller.signal.aborted) return;
      setPending(false);
      setLocating(null);
      setError(caught instanceof Error ? caught.message : '读取历史失败');
    });
    return () => {
      controller.abort();
      more.current?.abort();
      more.current = null;
    };
  }, [repo.path, historyVersion, scope, mergesOnly, focusCommit, revision, searching]);

  async function loadMore(newer = false) {
    if (!page || pending || searching || more.current || loadingMore || loadedKey.current !== key) return;
    const controller = new AbortController();
    more.current = controller;
    const skip = newer ? Math.max(0, page.skip - PAGE_SIZE) : page.skip + page.commits.length;
    const limit = newer ? page.skip - skip : PAGE_SIZE;
    setLoadingMore(true);
    try {
      const next = await gitApi.history(repo.path, { scope, mergesOnly, limit, skip, signal: controller.signal });
      if (controller.signal.aborted) return;
      const known = new Set(page.commits.map((commit) => commit.hash));
      const extra = next.commits.filter((commit) => !known.has(commit.hash));
      if (extra.length !== next.commits.length || page.total !== next.total || !extra.length) {
        toast('历史已更新，正在重新定位当前提交。', 'info');
        setRevision((value) => value + 1);
        return;
      }
      if (newer && page.commits.length) anchor.current = position(page.commits[0].hash);
      setPage({
        ...page, refs: next.refs, skip: newer ? next.skip : page.skip, hasMore: newer ? page.hasMore : next.hasMore,
        commits: newer ? [...extra, ...page.commits] : [...page.commits, ...extra],
      });
    } catch (caught) {
      if (!controller.signal.aborted) toast(caught instanceof Error ? caught.message : '读取更多提交失败', 'error');
    } finally {
      if (more.current === controller) { more.current = null; setLoadingMore(false); }
    }
  }

  return {
    history: loadedKey.current === key ? page : null, locating, selected, select, locate, missing, error, loadMore, loadingMore,
    loading: pending && !page, refreshing: pending && Boolean(page), retry: () => setRevision((value) => value + 1),
    rememberPosition, restorePosition,
  };
}
