import { useEffect, useState } from 'react';
import {
  Archive, ArrowRight, CircleAlert, Cloud, GitBranch, GitCommitHorizontal, GitMerge, Layers,
  ArrowDown, ArrowUp, Plus, RefreshCw, SquarePen, Tag,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { BranchesResponse, HistoryResponse } from '../types';
import { cn, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { Avatar } from '../components/Avatar';
import { PageHeader } from '../components/PageHeader';

interface OverviewData { history: HistoryResponse; branches: BranchesResponse; }

function OverviewSkeleton() {
  return (
    <div className="overview-skeleton" role="status" aria-label="正在加载仓库总览">
      <div className="overview-skeleton__columns"><span className="skeleton skeleton--panel" /><span className="skeleton skeleton--panel" /></div>
    </div>
  );
}

export function OverviewPage() {
  const app = useApp();
  const { repo, historyVersion, navigate, viewCommit, openModal, refresh, runSync, syncing } = app;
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
    Promise.all([gitApi.history(repo.path, { limit: 5, scope: 'current' }), gitApi.branches(repo.path)])
      .then(([history, branches]) => { if (!alive) return; setData({ history, branches }); setLoading(false); })
      .catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取总览失败'); setData(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, historyVersion, tick]);
  const { counts, head, upstream, upstreamGone, ahead, behind } = repo;
  const trackable = upstream && !upstreamGone && !repo.detached;
  const branchLabel = repo.detached ? '分离 HEAD' : (repo.branch || '尚无分支');
  const next = counts.conflicted ? '解决 ' + counts.conflicted + ' 个冲突'
    : counts.staged ? '核对暂存内容' : counts.changed ? '审阅改动' : !head ? '打开变更页' : '查看历史';
  const showChanges = Boolean(counts.changed || !head);
  const syncState = trackable ? upstream : upstreamGone ? '上游已不存在'
    : repo.detached ? '当前未检出分支' : repo.remoteCount ? '未设置上游' : '未配置远程';
  const flow = [
    { title: '改动文件', value: counts.changed, icon: SquarePen, detail: counts.conflicted ? counts.conflicted + ' 个冲突' : counts.untracked + ' 个未跟踪', route: 'changes' },
    { title: '已暂存', value: counts.staged, icon: Layers, detail: counts.staged ? '检查提交内容' : '暂存区为空', route: 'changes' },
    { title: '待推送', value: trackable ? ahead : '—', icon: ArrowUp, detail: trackable ? '本地领先' : syncState, route: 'remotes' },
    { title: '待拉取', value: trackable ? behind : '—', icon: ArrowDown, detail: trackable ? '本地落后' : syncState, route: 'remotes' },
  ] as const;
  return (
    <div className="page overview-page">
      <PageHeader title="总览"
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} disabled={loading || app.refreshingRepo}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>}
      />
      <section className="overview-hero" aria-label="当前分支摘要">
        <div className="hero-branch">
          <div className="overview-location"><GitBranch size={18} /><h2>{branchLabel}</h2>{head && <code>{head.short}</code>}</div>
          <p>{counts.conflicted ? '工作区有未解决的冲突' : counts.changed ? counts.changed + ' 个文件有改动' : head ? '工作区干净' : '等待第一次提交'}
            <span> · </span>{trackable ? '上游 ' : ''}{syncState}</p>
        </div>
        <div className="hero-actions">
          {trackable && behind > 0 && <button type="button" className="btn btn--hero-ghost" onClick={() => void runSync('pull')}
            disabled={syncing !== null || !pullCap.enabled} title={pullCap.reason || '快进拉取远程更新'}>{syncing === 'pull' ? '拉取中…' : '快进拉取 ' + behind + ' 个提交'}</button>}
          <button type="button" className="btn btn--hero-primary" onClick={() => navigate(showChanges ? 'changes' : 'timeline')}>{next}<ArrowRight size={16} /></button>
        </div>
        <div className="flow-grid">
          {flow.map(({ title, icon: Icon, value, detail, route }) => (
            <button key={title} type="button" className="flow-stage" onClick={() => navigate(route)}>
              <span><Icon size={16} />{title}</span><strong>{value}</strong><small>{detail}</small>
            </button>
          ))}
        </div>
      </section>
      {loading && !data ? <OverviewSkeleton /> : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取最近提交与分支</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : data ? (
        <>
          <div className="overview-columns">
            <section className="paper-panel landscape-card" aria-labelledby="recent-heading">
              <header className="panel-head"><div><h2 id="recent-heading">{repo.detached ? '当前版本' : '当前分支'}的最近提交</h2></div><button type="button" className="text-link" onClick={() => navigate('timeline')}>查看全部 <ArrowRight size={13} /></button></header>
              {data.history.commits.length === 0 ? <div className="panel-empty">还没有提交，可以在变更页创建第一次提交。</div> : (
                <div className="latest-list">
                  {data.history.commits.slice(0, 5).map((commit) => (
                    <button type="button" key={commit.hash} className="latest-row" onClick={() => viewCommit(commit.hash)}>
                      <span className="latest-row__dot"><GitCommitHorizontal size={16} /></span>
                      <span className="latest-row__copy"><strong>{commit.subject}</strong><small><Avatar name={commit.author} size={17} />{commit.author} · {relativeTime(commit.date)} · <code>{commit.short}</code></small></span>
                      {commit.parents.length > 1 ? <span className="latest-row__merge"><GitMerge size={13} />合并</span> : null}
                    </button>
                  ))}
                </div>
              )}
            </section>
            <div className="overview-side">
              <section className="paper-panel branches-card" aria-labelledby="branches-heading">
                <header className="panel-head"><div><h2 id="branches-heading">活跃分支</h2></div><button type="button" className="text-link" onClick={() => navigate('branches')}>管理分支 <ArrowRight size={13} /></button></header>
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
                <header className="panel-head"><div><h2 id="quick-heading">快捷动作</h2></div></header>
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
