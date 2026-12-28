import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, Binary, CircleAlert, Cloud, FileCode2, GitBranch, GitCommitHorizontal, GitMerge, ListOrdered, LoaderCircle,
  Plus, RefreshCw, Search, Tag, Users, X,

} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { Commit, CommitRef, HistoryResponse, SearchCommit, SearchResponse } from '../types';
import { cn, relativeTime } from '../lib/format';
import { flatLayout, layoutGraph } from '../lib/graph';
import { useMediaQuery } from '../lib/hooks';
import { Avatar } from '../components/Avatar';
import { CommitDetailPanel } from '../components/CommitDetailPanel';
import { CommitGraph, GRAPH_ROW_HEIGHT, graphMetrics } from '../components/CommitGraph';
import { PageHeader } from '../components/PageHeader';
import { RefBadge } from '../components/Pills';
import { RebaseBackupNotice } from '../components/RebaseBackupNotice';

function TimelineSkeleton() {
  return (
    <div className="timeline-skeleton" aria-label="正在加载提交时间线">
      {Array.from({ length: 6 }).map((_, index) => (
        <div className="timeline-skeleton__row" key={index}>
          <span className="timeline-skeleton__node" />
          <div className="timeline-skeleton__copy"><span className="skeleton skeleton--title" /><span className="skeleton skeleton--line skeleton--short" /></div>
        </div>
      ))}
    </div>
  );
}

const MATCH_FIELD_LABELS: Record<string, string> = {
  message: '提交信息', author: '作者', hash: '哈希', path: '路径', ref: '引用',
};

function describeMatch(commit: SearchCommit): string {
  const paths = commit.matchedPaths || [];
  if (paths.length > 0) return '路径：' + paths.slice(0, 2).join('、') + (paths.length > 2 ? ' 等 ' + paths.length + ' 个文件' : '');
  const labels = (commit.matchedFields || []).filter((field) => field !== 'path').map((field) => MATCH_FIELD_LABELS[field] || field);
  return labels.length > 0 ? '匹配：' + labels.join(' / ') : '匹配全历史搜索';
}

export function TimelinePage() {
  const app = useApp();
  const { repo, version, refresh, navigate, toast, viewCommit, focusCommit, clearFocusCommit, openModal } = app;
  const narrow = useMediaQuery('(max-width: 1180px)');
  const [scope, setScope] = useState<'all' | 'current'>('all');
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [mergesOnly, setMergesOnly] = useState(false);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [searchState, setSearchState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [searchTick, setSearchTick] = useState(0);
  const focusedHashRef = useRef<string | null>(null);
  const focusLoadingRef = useRef(false);
  const detailPreviousFocusRef = useRef<HTMLElement | null>(null);
  const historyKeyRef = useRef<string | null>(null);
  const historySkipRef = useRef(0);
  const historyMoreAbortRef = useRef<AbortController | null>(null);
  const historyPendingRef = useRef(false);
  const searchQuery = query.trim();
  const searchActive = searchQuery.length > 0;
  const searchGenerationRef = useRef(0);
  const searchKeyRef = useRef<string | null>(null);
  const searchSkipRef = useRef(0);
  const searchMoreAbortRef = useRef<AbortController | null>(null);
  const searchPendingRef = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    const key = repo.path + '\0' + scope;
    const background = historyKeyRef.current === key;
    historyMoreAbortRef.current?.abort();
    historyMoreAbortRef.current = null;
    historyPendingRef.current = true;
    setLoadingMore(false);
    if (background) setRefreshing(true);
    else { setRefreshing(false); setLoading(true); setError(null); }
    gitApi.history(repo.path, { limit: 100, scope, signal: controller.signal }).then((result) => {
      if (!alive) return;
      historyPendingRef.current = false;
      setHistory(result);
      historyKeyRef.current = key;
      historySkipRef.current = result.skip + result.commits.length;
      setError(null); setLoading(false); setRefreshing(false);
    }).catch((caught) => {
      if (!alive) return;
      historyPendingRef.current = false;
      if (background) {
        setRefreshing(false);
        toast('刷新提交历史失败：' + (caught instanceof Error ? caught.message : '未知错误'), 'error');
        return;
      }
      setError(caught instanceof Error ? caught.message : '读取历史失败');
      setHistory(null); historyKeyRef.current = null; setLoading(false);
    });
    return () => { alive = false; controller.abort(); if (historyPendingRef.current) historyPendingRef.current = false; };
  }, [repo.path, version, scope, reloadTick]);
  useEffect(() => {
    searchMoreAbortRef.current?.abort();
    searchMoreAbortRef.current = null;
    setSearchLoadingMore(false);
    if (!searchActive) {
      searchGenerationRef.current += 1;
      searchKeyRef.current = null;
      searchSkipRef.current = 0;
      searchPendingRef.current = false;
      setSearchState('idle'); setSearchResult(null); setSearchError(null);
      return;
    }
    const generation = ++searchGenerationRef.current;
    searchPendingRef.current = true;
    const key = repo.path + '\0' + scope + '\0' + searchQuery;
    const quiet = searchKeyRef.current === key;
    const controller = new AbortController();
    let alive = true;
    if (!quiet) { setSearchState('loading'); searchKeyRef.current = null; }
    setSearchError(null);
    const timer = window.setTimeout(() => {
      gitApi.search(repo.path, { q: searchQuery, scope, limit: 100, signal: controller.signal }).then((result) => {
        if (!alive || generation !== searchGenerationRef.current || controller.signal.aborted) return;
        searchPendingRef.current = false;
        setSearchResult(result);
        searchKeyRef.current = key;
        searchSkipRef.current = result.skip + result.commits.length;
        setSearchState('ready');
      }).catch((caught) => {
        if (!alive || generation !== searchGenerationRef.current || controller.signal.aborted) return;
        searchPendingRef.current = false;
        searchKeyRef.current = null;
        setSearchError(caught instanceof Error ? caught.message : '搜索失败，请稍后重试。'); setSearchState('error');
      });
    }, 180);
    return () => { alive = false; window.clearTimeout(timer); controller.abort(); if (searchGenerationRef.current === generation) searchPendingRef.current = false; };
  }, [searchQuery, searchActive, repo.path, scope, version, searchTick]);
  useEffect(() => {
    if (!history) return;
    if (focusCommit) {
      if (searchActive) { setQuery(''); setMergesOnly(false); }
      if (history.commits.some((commit) => commit.hash === focusCommit)) {
        setSelectedHash(focusCommit);
        focusedHashRef.current = focusCommit;
        clearFocusCommit();
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>('[data-commit="' + focusCommit + '"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      } else if (history.hasMore) {
        if (!focusLoadingRef.current) {
          focusLoadingRef.current = true;
          void loadMore().finally(() => { focusLoadingRef.current = false; });
        }
      } else {
        clearFocusCommit();
        toast('没有在完整历史中找到这个提交，它可能已被历史改写。', 'info');
      }
      return;
    }
    if (searchActive) return;
    if (selectedHash && history.commits.some((commit) => commit.hash === selectedHash)) return;
    const fallback = repo.head && history.commits.some((commit) => commit.hash === repo.head!.hash) ? repo.head.hash : history.commits[0]?.hash || null;
    setSelectedHash(fallback);
  }, [history, focusCommit, searchActive]);
  useEffect(() => {
    if (!narrow || !detailOpen) return;
    detailPreviousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => document.querySelector<HTMLElement>('.detail-panel__close')?.focus());
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); setDetailOpen(false); }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      detailPreviousFocusRef.current?.focus?.();
    };
  }, [narrow, detailOpen]);
  const visibleCommits = useMemo<Commit[]>(() => {
    const commits = history?.commits ?? [];
    if (!mergesOnly) return commits;
    return commits.filter((commit) => commit.parents.length >= 2);
  }, [history, mergesOnly]);
  const displayCommits = (searchActive ? (searchResult?.commits ?? []) : visibleCommits) as Array<Commit | SearchCommit>;
  const displayRefs: Record<string, CommitRef[]> = searchActive ? (searchResult?.refs ?? {}) : (history?.refs ?? {});
  const displayLayout = useMemo(() => (searchActive || mergesOnly ? flatLayout(displayCommits.length) : layoutGraph(visibleCommits)), [searchActive, mergesOnly, displayCommits, visibleCommits]);
  const graphWidth = graphMetrics(displayLayout.maxLane).width;
  const selectedIndex = displayCommits.findIndex((commit) => commit.hash === selectedHash);
  const headIndex = displayCommits.findIndex((commit) => commit.hash === repo.head?.hash);
  const selectedRefs = selectedHash ? (displayRefs[selectedHash] || (history?.refs[selectedHash] ?? [])) : [];
  const isFiltered = searchActive || mergesOnly;
  function selectCommit(hash: string) {
    setSelectedHash(hash);
    if (narrow) setDetailOpen(true);
  }
  function handleRowKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = -1;
    if (event.key === 'ArrowDown') nextIndex = Math.min(displayCommits.length - 1, index + 1);
    else if (event.key === 'ArrowUp') nextIndex = Math.max(0, index - 1);
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = displayCommits.length - 1;
    if (nextIndex < 0 || nextIndex === index) return;
    event.preventDefault();
    const nextCommit = displayCommits[nextIndex];
    if (!nextCommit) return;
    selectCommit(nextCommit.hash);
    if (!narrow) requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-commit="' + nextCommit.hash + '"]')?.focus());
  }
  function clearFilters() { setQuery(''); setMergesOnly(false); }
  function locateRef(hash: string) { clearFilters(); viewCommit(hash); }
  async function loadMore() {
    if (!history || loadingMore || historyMoreAbortRef.current || historyPendingRef.current) return;
    const controller = new AbortController();
    historyMoreAbortRef.current = controller;
    const key = repo.path + '\0' + scope;
    setLoadingMore(true);
    try {
      const next = await gitApi.history(repo.path, { limit: 100, skip: historySkipRef.current, scope, signal: controller.signal });
      if (controller.signal.aborted || historyKeyRef.current !== key) return;
      historySkipRef.current = next.skip + next.commits.length;
      setHistory((previous) => {
        if (!previous || historyKeyRef.current !== key) return previous;
        const known = new Set(previous.commits.map((commit) => commit.hash));
        return { ...next, commits: [...previous.commits, ...next.commits.filter((commit) => !known.has(commit.hash))], refs: { ...previous.refs, ...next.refs } };
      });
    } catch (caught) {
      if (controller.signal.aborted || historyKeyRef.current !== key) return;
      toast(caught instanceof Error ? caught.message : '加载更多提交失败', 'error');
    } finally {
      if (historyMoreAbortRef.current === controller) {
        historyMoreAbortRef.current = null;
        if (historyKeyRef.current === key) setLoadingMore(false);
      }
    }
  }
  async function loadMoreSearch() {
    if (!searchResult || searchLoadingMore || searchMoreAbortRef.current || searchPendingRef.current) return;
    const generation = searchGenerationRef.current;
    const controller = new AbortController();
    searchMoreAbortRef.current = controller;
    setSearchLoadingMore(true);
    try {
      const next = await gitApi.search(repo.path, { q: searchQuery, scope, limit: 100, skip: searchSkipRef.current, signal: controller.signal });
      if (generation !== searchGenerationRef.current || controller.signal.aborted) return;
      searchSkipRef.current = next.skip + next.commits.length;
      setSearchResult((previous) => {
        if (!previous || generation !== searchGenerationRef.current) return previous;
        const known = new Set(previous.commits.map((commit) => commit.hash));
        return { ...next, commits: [...previous.commits, ...next.commits.filter((commit) => !known.has(commit.hash))], refs: { ...previous.refs, ...next.refs } };
      });
    } catch (caught) {
      if (generation !== searchGenerationRef.current || controller.signal.aborted) return;
      toast(caught instanceof Error ? caught.message : '加载更多搜索结果失败', 'error');
    } finally {
      if (searchMoreAbortRef.current === controller) {
        searchMoreAbortRef.current = null;
        if (generation === searchGenerationRef.current) setSearchLoadingMore(false);
      }
    }
  }
  function renderCommitRows(commits: Array<Commit | SearchCommit>, refsMap: Record<string, CommitRef[]>, searchMode: boolean) {
    return commits.map((commit, index) => {
      const references = refsMap[commit.hash] || [];
      const visibleRefs = references.slice(0, 2);
      const hidden = references.length - visibleRefs.length;
      const selected = commit.hash === selectedHash;
      const match = searchMode ? describeMatch(commit as SearchCommit) : '';
      return (
        <button
          type="button"
          key={commit.hash}
          data-commit={commit.hash}
          className={cn('commit-row', searchMode && 'commit-row--search', selected && 'is-selected')}
          style={{ paddingLeft: graphWidth + 12 }}
          aria-pressed={selected}
          tabIndex={selected || (selectedIndex === -1 && index === 0) ? 0 : -1}
          aria-keyshortcuts="ArrowUp ArrowDown Home End"
          aria-label={commit.subject + '，' + commit.author + '，' + relativeTime(commit.date)}
          onClick={() => selectCommit(commit.hash)}
          onKeyDown={(event) => handleRowKeyDown(event, index)}
        >
          <span className="commit-row__body">
            <span className="commit-row__line">
              <span className="commit-row__subject">{commit.subject}</span>
              {visibleRefs.length > 0 ? <span className="commit-row__refs" title={references.map((ref) => ref.name).join(' · ')}>{visibleRefs.map((reference, refIndex) => <RefBadge key={reference.type + reference.name + refIndex} reference={reference} />)}{hidden > 0 ? <span className="commit-row__morerefs">+{hidden}</span> : null}</span> : null}
            </span>
            <span className="commit-row__meta">
              <Avatar name={commit.author} size={18} />
              <span>{commit.author}</span><span className="meta-dot">·</span><span title={new Date(commit.date).toLocaleString('zh-CN')}>{relativeTime(commit.date)}</span><span className="meta-dot">·</span><code>{commit.short}</code>
            </span>
            {match ? <span className="commit-row__match">{match}</span> : null}
          </span>
          <span className="commit-row__chevron" aria-hidden="true">›</span>
        </button>
      );
    });
  }
  const description = history ? (
    <span>共 <strong>{history.total}</strong> 个提交 · <strong>{repo.branchCount}</strong> 条分支 · <strong>{repo.tagCount}</strong> 个标签。点击任意节点查看差异，或把它设为回退目标。</span>
  ) : '每条分支都是一段演进。点击版本查看差异，随时回退或创建新分支。';
  const hasSearchHits = Boolean(searchResult && (searchResult.totals.commits > 0 || searchResult.totals.branches > 0 || searchResult.totals.tags > 0 || searchResult.totals.authors > 0 || searchResult.totals.paths > 0));
  return (
    <div className="page timeline-page">
      <PageHeader
        eyebrow="HISTORY / 版本航线"
        title="版本时间线"
        description={description}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => { setReloadTick((value) => value + 1); void refresh(); }} disabled={loading || refreshing}><RefreshCw size={15} className={loading || refreshing ? 'spin' : ''} />刷新</button>
          <button type="button" className="btn btn--secondary btn--small" onClick={() => openModal({ type: 'bisect' })} disabled={repo.empty && !repo.operation} title={repo.operation?.type === 'bisect' ? '继续二分查找：查看剩余估计并标记 good / bad / skip' : '从好 / 坏提交开始，二分定位首个坏提交'}><Binary size={15} />二分查找</button>

          <button type="button" className="btn btn--secondary btn--small" onClick={() => openModal({ type: 'rebase' })} disabled={repo.empty || Boolean(repo.operation)} title={repo.operation ? '请先完成或中止当前操作' : '编辑提交历史：pick / reword / squash / fixup / drop'}><ListOrdered size={15} />交互式变基</button>
          <button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'branch-create', startPoint: repo.head?.hash, startLabel: '当前 HEAD ' + (repo.head?.short || '') })} disabled={repo.empty} title={repo.empty ? '完成首次提交后才能创建分支' : '新建分支'}><Plus size={15} />新建分支</button>
        </>}

      />
      <RebaseBackupNotice />
      <div className="timeline-layout">
        <section className="timeline-card paper-panel" aria-label="提交时间线">
          <div className="timeline-toolbar">
            <div className="segmented" role="group" aria-label="历史范围">
              <button type="button" className={cn('segmented__btn', scope === 'all' && 'is-active')} aria-pressed={scope === 'all'} onClick={() => setScope('all')}>全部引用</button>
              <button type="button" className={cn('segmented__btn', scope === 'current' && 'is-active')} aria-pressed={scope === 'current'} onClick={() => setScope('current')} disabled={repo.empty}>当前分支</button>
            </div>
            <label className="timeline-search">
              <Search size={15} aria-hidden="true" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索全历史：提交 / 作者 / 路径…" aria-label="搜索全历史（提交、作者、路径、分支与标签）" disabled={loading || !history} />
              {query ? <button type="button" className="timeline-search__clear" aria-label="清除搜索" onClick={() => setQuery('')}><X size={13} /></button> : null}
            </label>
            <button type="button" className={cn('filter-toggle', mergesOnly && 'is-active')} aria-pressed={mergesOnly} onClick={() => setMergesOnly((value) => !value)} disabled={loading || !history}><GitMerge size={14} />仅合并</button>
          </div>
          {isFiltered ? (
            <div className="filter-summary">
              {searchActive ? (
                <span>全历史搜索 <strong>“{searchQuery}”</strong>{searchState === 'ready' && searchResult ? <> · 命中 <strong>{searchResult.totals.commits}</strong> 个提交、<strong>{searchResult.totals.branches}</strong> 条分支、<strong>{searchResult.totals.tags}</strong> 个标签</> : searchState === 'loading' ? ' · 正在搜索…' : null}</span>
              ) : (
                <span>筛选结果 <strong>{visibleCommits.length}</strong> 条</span>
              )}
              <button type="button" onClick={clearFilters}>清除筛选</button>
            </div>
          ) : null}
          {loading ? <TimelineSkeleton /> : error ? (
            <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取提交历史</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setReloadTick((value) => value + 1)}>重新加载</button></div>
          ) : !history || history.commits.length === 0 ? (
            <div className="state-block timeline-empty"><span className="state-block__icon"><GitCommitHorizontal size={26} /></span><strong>还没有任何提交</strong><span>这段历史还等待第一笔。去“变更”页暂存文件并提交，航线就会从这里出发。</span><button type="button" className="btn btn--primary btn--small" onClick={() => navigate('changes')}>前往变更</button></div>
          ) : searchActive ? (
            searchState === 'loading' ? (
              <div className="state-block timeline-search-state" role="status" aria-live="polite">
                <LoaderCircle size={26} className="spin" aria-hidden="true" />
                <strong>正在搜索全部引用…</strong>
                <span>正在检索提交标题、说明、作者、哈希与文件路径，也包括尚未加载的提交、分支和标签。</span>
              </div>
            ) : searchState === 'error' ? (
              <div className="state-block state-block--error timeline-search-state" role="alert">
                <CircleAlert size={26} aria-hidden="true" />
                <strong>搜索失败</strong>
                <span>{searchError || '读取搜索结果失败，请稍后重试。'}</span>
                <button type="button" className="btn btn--secondary btn--small" onClick={() => setSearchTick((value) => value + 1)}><RefreshCw size={14} />重试</button>
              </div>
            ) : searchState === 'ready' && searchResult ? (
              !hasSearchHits ? (
                <div className="state-block timeline-search-state timeline-search-empty">
                  <Search size={26} aria-hidden="true" />
                  <strong>没有找到匹配项</strong>
                  <span>试试更短的提交标题或作者名，也可以输入短哈希、分支名、标签名或文件路径。</span>
                  <button type="button" className="btn btn--secondary btn--small" onClick={clearFilters}>清除搜索</button>
                </div>
              ) : (
                <>
                  {searchResult.branches.length > 0 || searchResult.tags.length > 0 ? (
                    <div className="search-refs">
                      {searchResult.branches.length > 0 ? (
                        <section className="search-ref-group" aria-label="命中的分支">
                          <h3><GitBranch size={13} aria-hidden="true" />分支<span>{searchResult.totals.branches}</span></h3>
                          <div className="search-ref-list">
                            {searchResult.branches.map((branch) => (
                              <button key={(branch.remote ? 'remote:' : 'local:') + branch.name} type="button" className="search-ref search-ref--branch" onClick={() => locateRef(branch.hash)} title={'查看' + (branch.remote ? '远程分支 ' : '分支 ') + branch.name + ' 指向的提交 ' + branch.hash.slice(0, 7)}>
                                {branch.remote ? <Cloud size={13} aria-hidden="true" /> : <GitBranch size={13} aria-hidden="true" />}
                                <span className="search-ref__name">{branch.name}</span>
                                <span className="search-ref__meta">{[branch.current ? '当前分支' : branch.remote ? '远程分支' : '本地分支', branch.subject].filter(Boolean).join(' · ')}</span>
                                <code>{branch.hash.slice(0, 7)}</code>
                              </button>
                            ))}
                          </div>
                        </section>
                      ) : null}
                      {searchResult.tags.length > 0 ? (
                        <section className="search-ref-group" aria-label="命中的标签">
                          <h3><Tag size={13} aria-hidden="true" />标签<span>{searchResult.totals.tags}</span></h3>
                          <div className="search-ref-list">
                            {searchResult.tags.map((tag) => (
                              <button key={'tag:' + tag.name + ':' + tag.hash} type="button" className="search-ref search-ref--tag" onClick={() => locateRef(tag.hash)} title={'查看标签 ' + tag.name + ' 指向的提交 ' + tag.hash.slice(0, 7)}>
                                <Tag size={13} aria-hidden="true" />
                                <span className="search-ref__name">{tag.name}</span>
                                <span className="search-ref__meta">{tag.message || tag.targetSubject}</span>
                                <code>{tag.hash.slice(0, 7)}</code>
                              </button>
                            ))}
                          </div>
                        </section>
                      ) : null}
                    </div>
                  ) : null}
                  {searchResult.authors.length > 0 || searchResult.paths.length > 0 ? (
                    <div className="search-facets" aria-label="作者与路径">
                      {searchResult.authors.length > 0 ? (
                        <div className="search-facet-row">
                          <span className="search-facet-label"><Users size={12} aria-hidden="true" />作者</span>
                          {searchResult.authors.map((author) => (
                            <button type="button" key={author.name + ':' + author.email} className="search-facet-chip" title={'只看 ' + author.name + ' <' + author.email + '> 的提交'} onClick={() => setQuery(author.name)}>
                              <span>{author.name}</span><small>{author.count}</small>
                            </button>
                          ))}
                          {searchResult.totals.authors > searchResult.authors.length ? <span className="search-facet-more">共 {searchResult.totals.authors} 位</span> : null}
                        </div>
                      ) : null}
                      {searchResult.paths.length > 0 ? (
                        <div className="search-facet-row">
                          <span className="search-facet-label"><FileCode2 size={12} aria-hidden="true" />路径</span>
                          {searchResult.paths.map((entry) => (
                            <button type="button" key={entry.path} className="search-facet-chip" title={'查看 ' + entry.path + ' 的文件历史'} onClick={() => openModal({ type: 'file-history', file: entry.path, all: true })}>
                              <span>{entry.path}</span><small>{entry.count}</small>
                            </button>
                          ))}
                          {searchResult.totals.paths > searchResult.paths.length ? <span className="search-facet-more">共 {searchResult.totals.paths} 处</span> : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {displayCommits.length > 0 ? (
                    <div className="timeline-list" aria-label="搜索命中的提交">
                      <CommitGraph layout={displayLayout} rowHeight={GRAPH_ROW_HEIGHT} selectedIndex={selectedIndex} headIndex={headIndex} />
                      {renderCommitRows(displayCommits, displayRefs, true)}
                    </div>
                  ) : (
                    <div className="search-no-commits">没有直接命中的提交。可以改用更短的关键词，或从上方命中的分支与标签继续查看。</div>
                  )}
                  <div className="timeline-footer">
                    <span>匹配 <strong>{searchResult.commits.length}</strong> / {searchResult.total} 个提交</span>
                    <span className="timeline-legend"><i><GitBranch size={12} />本地分支</i><i><Cloud size={12} />远程分支</i><i><Tag size={12} />标签</i></span>
                    <span className="timeline-keyhint" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd>切换版本</span>
                  </div>
                  {searchResult.hasMore ? (
                    <div className="load-more"><button type="button" className="btn btn--ghost btn--small" onClick={() => { void loadMoreSearch(); }} disabled={searchLoadingMore}>{searchLoadingMore ? <LoaderCircle size={15} className="spin" /> : <ArrowDown size={15} />}{searchLoadingMore ? '加载中…' : '加载更多搜索结果'}</button></div>
                  ) : null}
                </>
              )
            ) : null
          ) : visibleCommits.length === 0 ? (
            <div className="state-block"><Search size={26} /><strong>没有匹配的提交</strong><span>试试更短的关键词，或清除筛选查看全部版本。</span><button type="button" className="btn btn--secondary btn--small" onClick={clearFilters}>清除筛选</button></div>
          ) : (
            <>
              <div className="timeline-list" aria-label="提交列表">
                <CommitGraph layout={displayLayout} rowHeight={GRAPH_ROW_HEIGHT} selectedIndex={selectedIndex} headIndex={headIndex} />
                {renderCommitRows(displayCommits, displayRefs, false)}
              </div>
              <div className="timeline-footer">
                <span>显示 <strong>{visibleCommits.length}</strong> / {history.total} 个提交</span>
                <span className="timeline-legend"><i><GitBranch size={12} />本地分支</i><i><Cloud size={12} />远程分支</i><i><Tag size={12} />标签</i></span>
                <span className="timeline-keyhint" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd>切换版本</span>
              </div>
              {history.hasMore && !mergesOnly ? (
                <div className="load-more"><button type="button" className="btn btn--ghost btn--small" onClick={() => { void loadMore(); }} disabled={loadingMore || refreshing}>{loadingMore ? <LoaderCircle size={15} className="spin" /> : <ArrowDown size={15} />}{loadingMore ? '加载中…' : '加载更早的提交'}</button></div>
              ) : null}
            </>
          )}
        </section>
        {narrow && detailOpen ? <button type="button" className="detail-backdrop" aria-label="关闭提交详情" onClick={() => setDetailOpen(false)} /> : null}
        <CommitDetailPanel hash={selectedHash} refs={selectedRefs} drawerOpen={detailOpen} onClose={() => setDetailOpen(false)} />
      </div>
    </div>
  );
}
