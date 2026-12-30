import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, Binary, ChevronDown, ChevronRight, CircleAlert, Cloud, FileCode2, GitBranch, GitCommitHorizontal, GitMerge, ListOrdered, LoaderCircle,
  Plus, RefreshCw, Search, Tag, Users, X,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { Commit, CommitRef, SearchCommit, SearchResponse } from '../types';
import { cn, relativeTime } from '../lib/format';
import { flatLayout, layoutGraph } from '../lib/graph';
import { useMediaQuery } from '../lib/hooks';
import { Dropdown } from '../components/Dropdown';
import { useTimelineHistory } from '../lib/useTimelineHistory';
import { CommitDetailPanel } from '../components/CommitDetailPanel';
import { CommitGraph, GRAPH_ROW_HEIGHT, graphMetrics } from '../components/CommitGraph';
import { PageHeader } from '../components/PageHeader';
import { RefBadge } from '../components/Pills';
import { RebaseBackupNotice } from '../components/RebaseBackupNotice';

function TimelineSkeleton() {
  return (
    <div className="timeline-skeleton" role="status" aria-label="正在加载提交时间线">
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
  const { repo, historyVersion: version, refresh, navigate, toast, viewCommit, focusCommit, clearFocusCommit, openModal } = app;
  const narrow = useMediaQuery('(max-width: 1180px)');
  const [scope, setScope] = useState<'all' | 'current'>('all');
  const [query, setQuery] = useState('');
  const [mergesOnly, setMergesOnly] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [searchSelection, setSearchSelection] = useState<string | null>(null);
  const [searchState, setSearchState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [searchTick, setSearchTick] = useState(0);
  const detailPreviousFocusRef = useRef<HTMLElement | null>(null);
  const searchQuery = query.trim();
  const searchActive = searchQuery.length > 0;
  const searchGenerationRef = useRef(0);
  const searchKeyRef = useRef<string | null>(null);
  const searchSkipRef = useRef(0);
  const searchMoreAbortRef = useRef<AbortController | null>(null);
  const searchPendingRef = useRef(false);
  const timeline = useTimelineHistory(scope, mergesOnly, searchActive);
  const { history, loading, refreshing, error, loadMore, loadingMore } = timeline;
  const searchKey = [repo.path, scope, mergesOnly, version, searchQuery].join('\0');
  const [compact, setCompact] = useState(() => document.documentElement.dataset.density === 'compact');
  useEffect(() => {
    const observer = new MutationObserver(() => setCompact(document.documentElement.dataset.density === 'compact'));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-density'] });
    return () => observer.disconnect();
  }, []);
  const rowHeight = compact ? 56 : GRAPH_ROW_HEIGHT;

  useLayoutEffect(() => {
    if (!focusCommit) return;
    setQuery('');
    setMergesOnly(false);
    setSearchSelection(null);
    timeline.locate(focusCommit);
    if (narrow) setDetailOpen(true);
    clearFocusCommit();
  }, [focusCommit, clearFocusCommit]);
  function changeQuery(next: string) {
    if (!searchActive && next.trim()) {
      if (!mergesOnly) timeline.rememberPosition();
      setSearchSelection(timeline.selected);
    } else if (searchActive && !next.trim()) {
      setSearchSelection(null);
      if (!mergesOnly) timeline.restorePosition();
    }
    setQuery(next);
    setDetailOpen(false);
  }
  function toggleMerges() {
    if (!searchActive) {
      if (mergesOnly) timeline.restorePosition();
      else timeline.rememberPosition();
    }
    setMergesOnly((value) => !value);
    setDetailOpen(false);
  }
  function clearFilters() {
    timeline.restorePosition();
    setQuery('');
    setSearchSelection(null);
    setMergesOnly(false);
    setDetailOpen(false);
  }
  function locateRef(hash: string) { viewCommit(hash); }
  function changeScope(next: 'current' | 'all') {
    if (next === scope) return;
    if (!searchActive) timeline.locate(timeline.locating ?? timeline.selected ?? timeline.missing);
    setDetailOpen(false);
    setScope(next);
  }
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
    const key = searchKey;
    const controller = new AbortController();
    let alive = true;
    setSearchState('loading'); searchKeyRef.current = null;
    setSearchError(null);
    const timer = window.setTimeout(() => {
      gitApi.search(repo.path, { q: searchQuery, scope, mergesOnly, limit: 100, signal: controller.signal }).then((result) => {
        if (!alive || generation !== searchGenerationRef.current || controller.signal.aborted) return;
        searchPendingRef.current = false;
        setSearchResult(result);
        setSearchSelection((hash) => result.commits.some((item) => item.hash === hash) ? hash : null);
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
    return () => { alive = false; window.clearTimeout(timer); controller.abort(); searchMoreAbortRef.current?.abort(); if (searchGenerationRef.current === generation) searchPendingRef.current = false; };
  }, [searchQuery, searchActive, repo.path, scope, mergesOnly, version, searchTick]);
  useEffect(() => {
    if (!narrow || timeline.missing || error) setDetailOpen(false);
  }, [narrow, timeline.missing, error]);
  useEffect(() => {
    if (!narrow || !detailOpen) return;
    detailPreviousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => document.querySelector<HTMLElement>('.detail-panel__close')?.focus());
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], .dropdown-menu, .palette')) return;
      event.preventDefault();
      setDetailOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      const previous = detailPreviousFocusRef.current;
      const target = previous?.isConnected && previous !== document.body ? previous : document.querySelector<HTMLElement>('.commit-row.is-selected');
      target?.focus({ preventScroll: true });
    };
  }, [narrow, detailOpen]);
  const visibleCommits = history?.commits ?? [];
  const searchReady = searchState === 'ready' && searchKeyRef.current === searchKey;
  const displayCommits = searchActive ? (searchReady ? searchResult?.commits ?? [] : []) : visibleCommits;
  const displayRefs = searchActive ? (searchReady ? searchResult?.refs ?? {} : {}) : (history?.refs ?? {});
  const isFiltered = searchActive || mergesOnly;
  const displayLayout = useMemo(() => isFiltered ? flatLayout(displayCommits.length) : layoutGraph(displayCommits), [isFiltered, displayCommits]);
  const graphWidth = graphMetrics(displayLayout.maxLane).width;
  const selectedIndex = displayCommits.findIndex((commit) => commit.hash === (searchActive ? searchSelection : timeline.selected));
  const selectedHash = displayCommits[selectedIndex]?.hash ?? null;
  const headIndex = displayCommits.findIndex((commit) => commit.hash === repo.head?.hash);
  const selectedRefs = selectedHash ? displayRefs[selectedHash] || [] : [];
  function selectCommit(hash: string) {
    if (searchActive) setSearchSelection(hash);
    else timeline.select(hash);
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
    if (!narrow) selectCommit(nextCommit.hash);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-commit="' + nextCommit.hash + '"]')?.focus());
  }
  async function loadMoreSearch() {
    if (!searchResult || searchLoadingMore || searchMoreAbortRef.current || searchPendingRef.current) return;
    const generation = searchGenerationRef.current;
    const controller = new AbortController();
    searchMoreAbortRef.current = controller;
    setSearchLoadingMore(true);
    try {
      const next = await gitApi.search(repo.path, { q: searchQuery, scope, mergesOnly, limit: 100, skip: searchSkipRef.current, signal: controller.signal });
      if (generation !== searchGenerationRef.current || controller.signal.aborted) return;
      if (next.revision !== searchResult.revision || next.total !== searchResult.total) {
        searchKeyRef.current = null;
        setSearchTick((value) => value + 1);
        toast('仓库历史已变化，正在重新读取搜索结果。', 'info');
        return;
      }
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
          style={{ paddingLeft: isFiltered ? 46 : graphWidth + 6, height: searchMode ? undefined : rowHeight }}
          aria-pressed={selected}
          tabIndex={selected || (selectedIndex === -1 && index === 0) ? 0 : -1}
          aria-keyshortcuts="ArrowUp ArrowDown Home End"
          title={commit.subject}
          onClick={() => selectCommit(commit.hash)}
          onKeyDown={(event) => handleRowKeyDown(event, index)}
        >
          {isFiltered ? <span className={cn('commit-row__node', 'graph-node', selected && 'is-active')} aria-hidden="true" /> : null}
          <span className="commit-row__body">
            <span className="commit-row__line">
              <span className="commit-row__subject">{commit.subject}</span>
              {visibleRefs.length > 0 ? <span className="commit-row__refs" title={references.map((ref) => ref.name).join(' · ')}>{visibleRefs.map((reference, refIndex) => <RefBadge key={reference.type + reference.name + refIndex} reference={reference} />)}{hidden > 0 ? <span className="commit-row__morerefs">+{hidden}</span> : null}</span> : null}
            </span>
            <span className="commit-row__meta">
              <span>{commit.author}</span><span className="meta-dot">·</span><span title={new Date(commit.date).toLocaleString('zh-CN')}>{relativeTime(commit.date)}</span><span className="meta-dot">·</span><code>{commit.short}</code>
            </span>
            {match ? <span className="commit-row__match" title={match}>{match}</span> : null}
          </span>
          <ChevronRight className="commit-row__chevron" size={16} aria-hidden="true" />
        </button>
      );
    });
  }
  const description = searchActive ? (
    <span>{scope === 'all' ? '全部引用' : '当前分支'} · {mergesOnly ? '仅合并' : '搜索提交'}</span>
  ) : history ? (
    <span><strong>{history.total}</strong> 个{mergesOnly ? '合并' : ''}提交 · {repo.branchCount} 个分支 · {repo.tagCount} 个标签</span>
  ) : null;
  const hasSearchHits = Boolean(searchResult && (searchResult.totals.commits > 0 || searchResult.totals.branches > 0 || searchResult.totals.tags > 0 || searchResult.totals.authors > 0 || searchResult.totals.paths > 0));
  return (
    <div className="page timeline-page">
      <PageHeader
        title="时间线"
        description={description}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small workspace-refresh" aria-label="刷新" onClick={() => void refresh()} disabled={loading || refreshing || app.refreshingRepo}><RefreshCw size={15} className={loading || refreshing || app.refreshingRepo ? 'spin' : ''} /><span>刷新</span></button>
          <Dropdown label="历史工具" trigger={<>历史工具<ChevronDown size={14} /></>} className="btn btn--secondary btn--small" items={[
            { label: repo.operation?.type === 'bisect' ? '继续二分查找' : '二分查找', icon: Binary, disabled: repo.empty && !repo.operation, onClick: () => openModal({ type: 'bisect' }) },
            { label: '交互式变基', icon: ListOrdered, disabled: repo.empty || Boolean(repo.operation), description: repo.operation ? '请先完成或中止当前操作' : '重排、合并或编辑提交', onClick: () => openModal({ type: 'rebase' }) },
          ]} />
          <button type="button" className="btn btn--primary btn--small timeline-create" onClick={() => openModal({ type: 'branch-create', startPoint: repo.head?.hash, startLabel: '当前 HEAD ' + (repo.head?.short || '') })} disabled={repo.empty || app.stale} title={repo.empty ? '完成首次提交后才能创建分支' : '从 HEAD 建分支'}><Plus size={15} /><span>从 HEAD 建分支</span></button>
        </>}
      />
      <RebaseBackupNotice />
      <div className="timeline-layout">
        <section className="timeline-card paper-panel" aria-label="提交时间线">
          <div className="timeline-toolbar">
            <div className="segmented" role="group" aria-label="历史范围">
              <button type="button" className={cn('segmented__btn', scope === 'all' && 'is-active')} aria-pressed={scope === 'all'} onClick={() => changeScope('all')}>全部引用</button>
              <button type="button" className={cn('segmented__btn', scope === 'current' && 'is-active')} aria-pressed={scope === 'current'} onClick={() => changeScope('current')} disabled={repo.empty}>当前分支</button>
            </div>
            <label className="timeline-search">
              <Search size={15} aria-hidden="true" />
              <input value={query} onChange={(event) => changeQuery(event.target.value)} placeholder="搜索提交、作者或路径" aria-label={'搜索' + (scope === 'all' ? '全部引用' : '当前分支') + '中的提交、作者、路径、分支与标签'} />
              {query ? <button type="button" className="timeline-search__clear" aria-label="清除搜索" onClick={() => changeQuery('')}><X size={13} /></button> : null}
            </label>
            <button type="button" className={cn('filter-toggle', mergesOnly && 'is-active')} aria-pressed={mergesOnly} onClick={toggleMerges}><GitMerge size={14} />仅合并</button>
          </div>
          {isFiltered ? (
            <div className="filter-summary">
              {searchActive ? (
                <span>{scope === 'all' ? '全历史搜索' : '当前分支搜索'}{mergesOnly ? ' · 仅合并' : ''} <strong>“{searchQuery}”</strong>{searchReady && searchResult ? <> · 命中 <strong>{searchResult.totals.commits}</strong> 个提交、<strong>{searchResult.totals.branches}</strong> 条分支、<strong>{searchResult.totals.tags}</strong> 个标签</> : searchState === 'loading' ? ' · 正在搜索…' : null}</span>
              ) : (
                <span>合并提交 <strong>{history?.total ?? '…'}</strong> 条</span>
              )}
              <button type="button" onClick={clearFilters}>清除筛选</button>
            </div>
          ) : null}
          {timeline.missing && !searchActive ? (
            <div className="filter-summary" role="status">
              <span>当前范围内未找到 {timeline.missing.slice(0, 7)}，引用或历史可能已改变。</span>
              {scope === 'current' || mergesOnly ? <button type="button" onClick={() => { setScope('all'); setMergesOnly(false); timeline.locate(timeline.missing); }}>切换到全部引用</button> : null}
            </div>
          ) : null}
          {!searchActive && loading ? <TimelineSkeleton /> : !searchActive && error ? (
            <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取提交历史</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={timeline.retry}>重新加载</button></div>
          ) : !searchActive && !mergesOnly && repo.empty && history?.total === 0 ? (
            <div className="state-block timeline-empty"><span className="state-block__icon"><GitCommitHorizontal size={26} /></span><strong>还没有任何提交</strong><span>这段历史还等待第一笔。去“变更”页暂存文件并提交，航线就会从这里出发。</span><button type="button" className="btn btn--primary btn--small" onClick={() => navigate('changes')}>前往变更</button></div>
          ) : searchActive ? (
            searchState === 'loading' || searchState === 'idle' ? (
              <div className="state-block timeline-search-state" role="status" aria-live="polite">
                <LoaderCircle size={26} className="spin" aria-hidden="true" />
                <strong>正在搜索{scope === 'current' ? '当前分支' : '全部引用'}…</strong>
                <span>正在检索提交标题、说明、作者、哈希与文件路径，也包括尚未加载的提交、分支和标签。</span>
              </div>
            ) : searchState === 'error' ? (
              <div className="state-block state-block--error timeline-search-state" role="alert">
                <CircleAlert size={26} aria-hidden="true" />
                <strong>搜索失败</strong>
                <span>{searchError || '读取搜索结果失败，请稍后重试。'}</span>
                <button type="button" className="btn btn--secondary btn--small" onClick={() => setSearchTick((value) => value + 1)}><RefreshCw size={14} />重试</button>
              </div>
            ) : searchReady && searchResult ? (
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
                    <details className="search-refs" open={!mergesOnly}>
                      <summary>分支和标签 · 点击引用会清除筛选并定位提交</summary>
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
                    </details>
                  ) : null}
                  {searchResult.authors.length > 0 || searchResult.paths.length > 0 ? (
                    <div className="search-facets" aria-label="作者与路径">
                      {searchResult.authors.length > 0 ? (
                        <div className="search-facet-row">
                          <span className="search-facet-label"><Users size={12} aria-hidden="true" />作者</span>
                          {searchResult.authors.map((author) => (
                            <button type="button" key={author.name + ':' + author.email} className="search-facet-chip" title={'只看 ' + author.name + ' <' + author.email + '> 的提交'} onClick={() => changeQuery(author.name)}>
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
          ) : !history || visibleCommits.length === 0 ? (
            <div className="state-block"><Search size={26} /><strong>没有匹配的提交</strong><span>试试更短的关键词，或清除筛选查看全部版本。</span><button type="button" className="btn btn--secondary btn--small" onClick={clearFilters}>清除筛选</button></div>
          ) : (
            <>
              {history.skip > 0 ? (
                <div className="load-more load-newer">
                  <button type="button" className="btn btn--ghost btn--small" onClick={() => void loadMore(true)} disabled={loadingMore || refreshing}><ArrowUp size={15} />加载较新的提交</button>
                  <button type="button" className="btn btn--ghost btn--small" onClick={() => { timeline.locate(null); window.scrollTo({ top: 0 }); }}>返回最新</button>
                </div>
              ) : null}
              <div className="timeline-list" aria-label="提交列表">
                {!mergesOnly && <CommitGraph layout={displayLayout} rowHeight={rowHeight} selectedIndex={selectedIndex} headIndex={headIndex} />}
                {renderCommitRows(displayCommits, displayRefs, false)}
              </div>
              <div className="timeline-footer">
                <span>显示 <strong>{history.skip > 0 ? (history.skip + 1) + '–' : ''}{history.skip + visibleCommits.length}</strong> / {history.total} 个提交</span>
                <span className="timeline-legend"><i><GitBranch size={12} />本地分支</i><i><Cloud size={12} />远程分支</i><i><Tag size={12} />标签</i></span>
                <span className="timeline-keyhint" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd>切换版本</span>
              </div>
              {history.hasMore ? (
                <div className="load-more"><button type="button" className="btn btn--ghost btn--small" onClick={() => { void loadMore(); }} disabled={loadingMore || refreshing}>{loadingMore ? <LoaderCircle size={15} className="spin" /> : <ArrowDown size={15} />}{loadingMore ? '加载中…' : '加载更早的提交'}</button></div>
              ) : null}
            </>
          )}
        </section>
        {narrow && detailOpen ? <button type="button" className="detail-backdrop" tabIndex={-1} aria-label="关闭提交详情" onClick={() => setDetailOpen(false)} /> : null}
        {!narrow || detailOpen ? (
          <CommitDetailPanel hash={searchActive ? selectedHash : error ? null : (timeline.locating ?? selectedHash)}
            waiting={!searchActive && Boolean(timeline.locating || refreshing)} refs={selectedRefs}
            index={selectedIndex < 0 ? null : selectedIndex + 1 + (searchActive ? 0 : history?.skip ?? 0)}
            total={searchActive ? searchResult?.total : history?.total} drawerOpen={detailOpen} onClose={() => setDetailOpen(false)} />
        ) : null}
      </div>
    </div>
  );
}
