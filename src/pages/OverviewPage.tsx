import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  Archive, ArrowRight, CircleAlert, Cloud, GitBranch, GitCommitHorizontal, GitMerge, Layers,
  Plus, RefreshCw, Route, Sparkles, SquarePen, Tag,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { BranchesResponse, HistoryResponse } from '../types';
import { cn, relativeTime } from '../lib/format';
import { layoutGraph } from '../lib/graph';
import { capabilityOf } from '../lib/capabilities';
import { Avatar } from '../components/Avatar';
import { CommitGraph, graphMetrics } from '../components/CommitGraph';
import { PageHeader } from '../components/PageHeader';

interface OverviewData { history: HistoryResponse; branches: BranchesResponse; }

function OverviewSkeleton() {
  return (
    <div className="overview-skeleton" aria-label="正在加载仓库总览">
      <div className="skeleton skeleton--hero" />
      <div className="overview-skeleton__flow">{Array.from({ length: 4 }).map((_, index) => <span className="skeleton skeleton--flow" key={index} />)}</div>
      <div className="overview-skeleton__columns"><span className="skeleton skeleton--panel" /><span className="skeleton skeleton--panel" /></div>
    </div>
  );
}

export function OverviewPage() {
  const app = useApp();
  const { repo, version, navigate, viewCommit, openModal, refresh, runSync, syncing } = app;
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const pullCap = capabilityOf(repo, 'pull');
  const createBranchCap = capabilityOf(repo, 'createBranch');
  const createTagCap = capabilityOf(repo, 'createTag');
  const stashCap = capabilityOf(repo, 'stash');
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    Promise.all([gitApi.history(repo.path, { limit: 24 }), gitApi.branches(repo.path)])
      .then(([history, branches]) => { if (!alive) return; setData({ history, branches }); setLoading(false); })
      .catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取总览失败'); setData(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, version, tick]);
  const preview = data?.history.commits.slice(0, 9) || [];
  const miniLayout = useMemo(() => layoutGraph(preview), [preview]);
  const miniWidth = graphMetrics(miniLayout.maxLane).width;
  const branchLabel = repo.detached ? 'HEAD 分离' : (repo.branch || '尚无分支');
  const workCount = repo.counts.unstaged + repo.counts.untracked;
  const heroHeadline = repo.operation ? repo.operation.label.replace('进行中', '') + '进行中' : (repo.counts.conflicted > 0 ? '有冲突需要处理' : null);
  const behind = repo.behind;
  const ahead = repo.ahead;
  const remoteValue = repo.remoteCount === 0 ? '未连接' : repo.upstreamGone ? '上游已不存在' : !repo.upstream ? '未关联上游' : ahead > 0 && behind > 0 ? '领先 ' + ahead + ' · 落后 ' + behind : behind > 0 ? '落后 ' + behind : ahead > 0 ? '领先 ' + ahead : '已同步';
  const remoteDescription = repo.remoteCount === 0 ? '添加一个远程地址开始同步' : repo.upstreamGone ? (repo.upstream || '原上游') + ' 已不存在' : repo.upstream || '还没有设置上游分支';
  let syncLabel = repo.upstream || '';
  let syncState = '';
  if (repo.upstreamGone) { syncState = '上游已不存在'; }
  else if (!repo.upstream) { syncState = repo.remoteCount > 0 ? '未关联远程分支' : '未配置远程仓库'; }
  else if (ahead > 0 && behind > 0) { syncState = '领先 ' + ahead + ' · 落后 ' + behind; }
  else if (behind > 0) { syncState = '落后 ' + behind + ' 个提交'; }
  else if (ahead > 0) { syncState = '领先 ' + ahead + ' 个提交'; }
  else { syncState = '已同步'; }
  const flow = [
    {
      id: 'worktree', step: '01', title: '工作区', icon: SquarePen, accent: 'clay',
      value: workCount > 0 ? workCount + ' 个文件' : '干净',
      description: workCount > 0 ? repo.counts.unstaged + ' 个已修改 · ' + repo.counts.untracked + ' 个未跟踪' : '没有未暂存的改动',
      active: workCount > 0, onClick: () => navigate('changes'),
    },
    {
      id: 'index', step: '02', title: '暂存区', icon: Layers, accent: 'moss',
      value: repo.counts.staged > 0 ? repo.counts.staged + ' 个文件' : '空',
      description: repo.counts.staged > 0 ? '准备写入下一次提交' : '把想记录的改动放进来',
      active: repo.counts.staged > 0, onClick: () => navigate('changes'),
    },
    {
      id: 'local', step: '03', title: '本地版本', icon: GitCommitHorizontal, accent: 'ink',
      value: repo.head?.short || '尚无提交',
      description: repo.head?.subject || '等待第一笔提交',
      active: Boolean(repo.head), onClick: () => navigate('timeline'),
    },
    {
      id: 'remote', step: '04', title: '远程仓库', icon: Cloud, accent: 'blue',
      value: remoteValue,
      description: remoteDescription,
      active: behind > 0 || ahead > 0, onClick: () => navigate('remotes'),
    },
  ];
  return (
    <div className="page overview-page">
      <PageHeader
        eyebrow="WORKSPACE / 工作台"
        title="仓库总览"
        description="从工作区到远程，一眼看清这段版本旅程的当前位置。"
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => { setTick((value) => value + 1); void refresh(); }} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>}
      />
      {loading && !data ? <OverviewSkeleton /> : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取工作区总览</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : data ? (
        <>
          <section className="overview-hero" aria-label="当前分支摘要">
            <div className="hero-copy">
              <span className="hero-kicker"><GitBranch size={14} />CURRENT BRANCH</span>
              <div className="hero-branch"><h2>{branchLabel}</h2>{repo.upstream ? <span className="hero-upstream">→ {repo.upstream}</span> : null}</div>
              <div className="hero-sync"><span className={cn('hero-sync__dot', (behind > 0 || ahead > 0 || repo.upstreamGone) && 'is-warm')} /><span>{syncLabel ? syncLabel + ' · ' : ''}{syncState}</span>{behind > 0 ? <button type="button" className="hero-sync__action" onClick={() => { void runSync('pull'); }} disabled={syncing !== null || !pullCap.enabled} title={pullCap.reason || '快进拉取远程更新'}>{syncing === 'pull' ? '拉取中…' : '快进拉取 ' + behind + ' 个提交'}</button> : null}</div>
              {heroHeadline ? <div className="hero-alert">{heroHeadline}</div> : null}
              <div className="hero-head">
                {repo.head ? (
                  <button type="button" className="hero-head__button" onClick={() => viewCommit(repo.head!.hash)} title="在时间线中查看这次提交">
                    <span className="hero-head__label">HEAD</span>
                    <span className="hero-head__copy"><strong>{repo.head.subject}</strong><small><Avatar name={repo.head.author} size={18} />{repo.head.author} · {relativeTime(repo.head.date)} · <code>{repo.head.short}</code></small></span>
                  </button>
                ) : <div className="hero-head__empty">还没有提交。去“变更”页记录第一段历史吧。</div>}
              </div>
              <div className="hero-actions">
                <button type="button" className="btn btn--hero-primary" onClick={() => navigate('timeline')}><Route size={16} />查看时间线 <ArrowRight size={15} /></button>
                <button type="button" className="btn btn--hero-ghost" onClick={() => navigate('changes')}>{repo.counts.changed > 0 ? '处理 ' + repo.counts.changed + ' 项更改' : '打开变更'} <ArrowRight size={15} /></button>
              </div>
            </div>
            <div className="hero-rail">
              <div className="hero-rail__head"><span><Sparkles size={14} />最近航线</span><button type="button" onClick={() => navigate('timeline')}>全部提交 <ArrowRight size={13} /></button></div>
              {preview.length > 0 ? (
                <div className="mini-timeline">
                  <CommitGraph layout={miniLayout} rowHeight={31} selectedIndex={-1} headIndex={preview.findIndex((commit) => commit.hash === repo.head?.hash)} />
                  {preview.map((commit) => (
                    <button type="button" key={commit.hash} className="mini-commit" style={{ paddingLeft: miniWidth + 5 }} onClick={() => viewCommit(commit.hash)} title={commit.subject}>
                      <span className="mini-commit__subject">{commit.subject}</span><code>{commit.short}</code>
                    </button>
                  ))}
                </div>
              ) : <div className="hero-rail__empty">还没有提交记录，第一段航线正等着你。</div>}
              <div className="hero-rail__foot"><span><i className="rail-dot rail-dot--main" />主分支</span><span><i className="rail-dot rail-dot--feature" />功能分支</span><span>点击节点可直接跳转</span></div>
            </div>
          </section>
          <section className="flow-section" aria-labelledby="flow-heading">
            <div className="section-heading"><div><span className="eyebrow">THE GIT FLOW</span><h2 id="flow-heading">Git 数据流</h2></div><p>改动沿着 <strong>工作区 → 暂存区 → 本地版本 → 远程仓库</strong> 流动。点开任意一站查看细节。</p></div>
            <div className="flow-grid">
              {flow.map((stage, index) => {
                const Icon = stage.icon;
                return (
                  <Fragment key={stage.id}>
                    {index > 0 ? <span className="flow-connector" aria-hidden="true"><ArrowRight size={17} /></span> : null}
                    <button type="button" className={cn('flow-stage', 'flow-stage--' + stage.accent, stage.active && 'is-active')} onClick={stage.onClick}>
                      <span className="flow-stage__top"><span className="flow-stage__step">{stage.step}</span><span className="flow-stage__icon"><Icon size={19} /></span><ArrowRight size={16} className="flow-stage__arrow" /></span>
                      <span className="flow-stage__title">{stage.title}</span>
                      <strong>{stage.value}</strong>
                      <small>{stage.description}</small>
                    </button>
                  </Fragment>
                );
              })}
            </div>
          </section>
          <div className="overview-columns">
            <section className="paper-panel landscape-card" aria-labelledby="recent-heading">
              <header className="panel-head"><div><span className="section-label">RECENT COMMITS</span><h2 id="recent-heading">最近提交</h2></div><button type="button" className="text-link" onClick={() => navigate('timeline')}>查看全部 <ArrowRight size={13} /></button></header>
              {data.history.commits.length === 0 ? <div className="panel-empty">还没有提交，去“变更”页开始记录吧。</div> : (
                <div className="latest-list">
                  {data.history.commits.slice(0, 5).map((commit) => (
                    <button type="button" key={commit.hash} className="latest-row" onClick={() => viewCommit(commit.hash)}>
                      <span className="latest-row__dot"><GitCommitHorizontal size={15} /></span>
                      <span className="latest-row__copy"><strong>{commit.subject}</strong><small><Avatar name={commit.author} size={17} />{commit.author} · {relativeTime(commit.date)} · <code>{commit.short}</code></small></span>
                      {commit.parents.length > 1 ? <span className="latest-row__merge"><GitMerge size={13} />合并</span> : null}
                    </button>
                  ))}
                </div>
              )}
            </section>
            <div className="overview-side">
              <section className="paper-panel branches-card" aria-labelledby="branches-heading">
                <header className="panel-head"><div><span className="section-label">BRANCHES</span><h2 id="branches-heading">活跃分支</h2></div><button type="button" className="text-link" onClick={() => navigate('branches')}>管理分支 <ArrowRight size={13} /></button></header>
                {data.branches.local.length === 0 ? <div className="panel-empty">还没有分支记录。</div> : (
                  <div className="branch-mini-list">
                    {data.branches.local.slice(0, 4).map((branch) => (
                      <button type="button" key={branch.name} className={cn('branch-mini', branch.current && 'is-current')} onClick={() => navigate('branches')}>
                        <span className="branch-mini__top"><span className="branch-mini__name"><GitBranch size={14} />{branch.name}</span>{branch.current ? <em>当前</em> : branch.merged ? <span className="branch-mini__merged">已合并</span> : null}</span>
                        <span className="branch-mini__subject">{branch.subject}</span>
                        <span className="branch-mini__meta">{branch.ahead > 0 ? '↑' + branch.ahead + ' ' : ''}{branch.behind > 0 ? '↓' + branch.behind + ' ' : ''}{relativeTime(branch.date)} · {branch.author}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
              <section className="paper-panel quick-card" aria-labelledby="quick-heading">
                <header className="panel-head"><div><span className="section-label">SHORTCUTS</span><h2 id="quick-heading">快捷动作</h2></div></header>
                <div className="quick-grid">
                  <button type="button" onClick={() => openModal({ type: 'branch-create', startPoint: repo.head?.hash, startLabel: '当前 HEAD ' + (repo.head?.short || '') })} disabled={!createBranchCap.enabled} title={createBranchCap.reason || '新建分支'}><GitBranch size={17} /><span>新建分支</span><Plus size={13} /></button>
                  <button type="button" onClick={() => openModal({ type: 'tag-create', target: repo.head?.hash || 'HEAD', targetLabel: repo.head?.short || 'HEAD' })} disabled={repo.empty || !createTagCap.enabled} title={repo.empty ? '完成首次提交后才能创建标签' : createTagCap.reason || '创建标签'}><Tag size={17} /><span>创建标签</span><Plus size={13} /></button>
                  <button type="button" onClick={() => openModal({ type: 'stash-create' })} disabled={!stashCap.enabled} title={stashCap.reason || '储藏更改'}><Archive size={17} /><span>储藏更改</span><Plus size={13} /></button>
                  <button type="button" onClick={() => navigate('remotes')}><Cloud size={17} /><span>管理远程</span><ArrowRight size={13} /></button>
                </div>
              </section>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
