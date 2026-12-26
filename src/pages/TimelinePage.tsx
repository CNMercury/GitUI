import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, CircleAlert, Cloud, GitBranch, GitCommitHorizontal, GitMerge, LoaderCircle,
  ListOrdered, Plus, RefreshCw, Search, Tag, X,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { Commit, HistoryResponse } from '../types';
import { cn, relativeTime } from '../lib/format';
import { flatLayout, layoutGraph } from '../lib/graph';
import { useMediaQuery } from '../lib/hooks';
import { Avatar } from '../components/Avatar';
import { CommitDetailPanel } from '../components/CommitDetailPanel';
import { CommitGraph, GRAPH_ROW_HEIGHT, graphMetrics } from '../components/CommitGraph';
import { PageHeader } from '../components/PageHeader';
import { RefBadge } from '../components/Pills';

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

export function TimelinePage() {
  const app = useApp();
  const { repo, version, refresh, navigate, toast, viewCommit, focusCommit, clearFocusCommit, openModal } = app;
  const narrow = useMediaQuery('(max-width: 1180px)');
  const [scope, setScope] = useState<'all' | 'current'>('all');
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [mergesOnly, setMergesOnly] = useState(false);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const focusedHashRef = useRef<string | null>(null);
  const focusLoadingRef = useRef(false);
  const detailPreviousFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    gitApi.history(repo.path, { limit: 100, scope }).then((result) => {
      if (!alive) return;
      setHistory(result); setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setError(caught instanceof Error ? caught.message : '读取历史失败'); setHistory(null); setLoading(false);
    });
    return () => { alive = false; };
  }, [repo.path, version, scope, reloadTick]);
  useEffect(() => {
    if (!history) return;
    if (focusCommit) {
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
    if (selectedHash && history.commits.some((commit) => commit.hash === selectedHash)) return;
    const fallback = repo.head && history.commits.some((commit) => commit.hash === repo.head!.hash) ? repo.head.hash : history.commits[0]?.hash || null;
    setSelectedHash(fallback);
  }, [history, focusCommit]);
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
  const deferredQuery = useDeferredValue(query);
  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const isFiltered = normalizedQuery.length > 0 || mergesOnly;
  const visibleCommits = useMemo<Commit[]>(() => {
    const commits = history?.commits ?? [];
    if (!isFiltered) return commits;
    return commits.filter((commit) => {
      if (mergesOnly && commit.parents.length < 2) return false;
      if (!normalizedQuery) return true;
      return [commit.subject, commit.body, commit.author, commit.short, commit.hash].join(' ').toLowerCase().includes(normalizedQuery);
    });
  }, [history, isFiltered, mergesOnly, normalizedQuery]);
  const layout = useMemo(() => (isFiltered ? flatLayout(visibleCommits.length) : layoutGraph(visibleCommits)), [visibleCommits, isFiltered]);
  const graphWidth = graphMetrics(layout.maxLane).width;
  const selectedIndex = visibleCommits.findIndex((commit) => commit.hash === selectedHash);
  const headIndex = visibleCommits.findIndex((commit) => commit.hash === repo.head?.hash);
  const selectedRefs = selectedHash && history ? (history.refs[selectedHash] || []) : [];
  function selectCommit(hash: string) {
    setSelectedHash(hash);
    if (narrow) setDetailOpen(true);
  }
  function handleRowKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = -1;
    if (event.key === 'ArrowDown') nextIndex = Math.min(visibleCommits.length - 1, index + 1);
    else if (event.key === 'ArrowUp') nextIndex = Math.max(0, index - 1);
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = visibleCommits.length - 1;
    if (nextIndex < 0 || nextIndex === index) return;
    event.preventDefault();
    const nextCommit = visibleCommits[nextIndex];
    if (!nextCommit) return;
    selectCommit(nextCommit.hash);
    if (!narrow) requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-commit="' + nextCommit.hash + '"]')?.focus());
  }
  function clearFilters() { setQuery(''); setMergesOnly(false); }
  async function loadMore() {
    if (!history || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await gitApi.history(repo.path, { limit: 100, skip: history.commits.length, scope });
      setHistory((previous) => {
        if (!previous) return next;
        const known = new Set(previous.commits.map((commit) => commit.hash));
        return { ...next, commits: [...previous.commits, ...next.commits.filter((commit) => !known.has(commit.hash))], refs: { ...previous.refs, ...next.refs } };
      });
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : '加载更多提交失败', 'error');
    } finally { setLoadingMore(false); }
  }
  const description = history ? (
    <span>共 <strong>{history.total}</strong> 个提交 · <strong>{repo.branchCount}</strong> 条分支 · <strong>{repo.tagCount}</strong> 个标签。点击任意节点查看差异，或把它设为回退目标。</span>
  ) : '每条分支都是一段演进。点击版本查看差异，随时回退或创建新分支。';
  return (
    <div className="page timeline-page">
      <PageHeader
        eyebrow="HISTORY / 版本航线"
        title="版本时间线"
        description={description}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => { setReloadTick((value) => value + 1); void refresh(); }} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          <button type="button" className="btn btn--secondary btn--small" onClick={() => openModal({ type: 'rebase' })} disabled={repo.empty || Boolean(repo.operation)} title={repo.operation ? '请先完成或中止当前操作' : '编辑提交历史：pick / reword / squash / fixup / drop'}><ListOrdered size={15} />交互式变基</button>
          <button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'branch-create', startPoint: repo.head?.hash, startLabel: '当前 HEAD ' + (repo.head?.short || '') })} disabled={repo.empty} title={repo.empty ? '完成首次提交后才能创建分支' : '新建分支'}><Plus size={15} />新建分支</button>
        </>}
      />
      <div className="timeline-layout">
        <section className="timeline-card paper-panel" aria-label="提交时间线">
          <div className="timeline-toolbar">
            <div className="segmented" role="group" aria-label="历史范围">
              <button type="button" className={cn('segmented__btn', scope === 'all' && 'is-active')} aria-pressed={scope === 'all'} onClick={() => setScope('all')}>全部引用</button>
              <button type="button" className={cn('segmented__btn', scope === 'current' && 'is-active')} aria-pressed={scope === 'current'} onClick={() => setScope('current')} disabled={repo.empty}>当前分支</button>
            </div>
            <label className="timeline-search">
              <Search size={15} aria-hidden="true" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="筛选已加载提交…" aria-label="筛选已加载的提交" disabled={loading || !history} />
              {query ? <button type="button" className="timeline-search__clear" aria-label="清除搜索" onClick={() => setQuery('')}><X size={13} /></button> : null}
            </label>
            <button type="button" className={cn('filter-toggle', mergesOnly && 'is-active')} aria-pressed={mergesOnly} onClick={() => setMergesOnly((value) => !value)} disabled={loading || !history}><GitMerge size={14} />仅合并</button>
          </div>
          {isFiltered ? (
            <div className="filter-summary"><span>筛选结果 <strong>{visibleCommits.length}</strong> 条</span><button type="button" onClick={clearFilters}>清除筛选</button></div>
          ) : null}
          {loading ? <TimelineSkeleton /> : error ? (
            <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取提交历史</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setReloadTick((value) => value + 1)}>重新加载</button></div>
          ) : !history || history.commits.length === 0 ? (
            <div className="state-block timeline-empty"><span className="state-block__icon"><GitCommitHorizontal size={26} /></span><strong>还没有任何提交</strong><span>这段历史还等待第一笔。去“变更”页暂存文件并提交，航线就会从这里出发。</span><button type="button" className="btn btn--primary btn--small" onClick={() => navigate('changes')}>前往变更</button></div>
          ) : visibleCommits.length === 0 ? (
            <div className="state-block"><Search size={26} /><strong>没有匹配的提交</strong><span>试试更短的关键词，或清除筛选查看全部版本。</span><button type="button" className="btn btn--secondary btn--small" onClick={clearFilters}>清除筛选</button></div>
          ) : (
            <>
              <div className="timeline-list" aria-label="提交列表">
                <CommitGraph layout={layout} rowHeight={GRAPH_ROW_HEIGHT} selectedIndex={selectedIndex} headIndex={headIndex} />
                {visibleCommits.map((commit, index) => {
                  const references = history.refs[commit.hash] || [];
                  const visibleRefs = references.slice(0, 2);
                  const hidden = references.length - visibleRefs.length;
                  const selected = commit.hash === selectedHash;
                  return (
                    <button
                      type="button"
                      key={commit.hash}
                      data-commit={commit.hash}
                      className={cn('commit-row', selected && 'is-selected')}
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
                      </span>
                      <span className="commit-row__chevron" aria-hidden="true">›</span>
                    </button>
                  );
                })}
              </div>
              <div className="timeline-footer">
                <span>显示 <strong>{visibleCommits.length}</strong> / {history.total} 个提交</span>
                <span className="timeline-legend"><i><GitBranch size={12} />本地分支</i><i><Cloud size={12} />远程分支</i><i><Tag size={12} />标签</i></span>
                <span className="timeline-keyhint" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd>切换版本</span>
              </div>
              {history.hasMore && !isFiltered ? (
                <div className="load-more"><button type="button" className="btn btn--ghost btn--small" onClick={() => { void loadMore(); }} disabled={loadingMore}>{loadingMore ? <LoaderCircle size={15} className="spin" /> : <ArrowDown size={15} />}{loadingMore ? '加载中…' : '加载更早的提交'}</button></div>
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
