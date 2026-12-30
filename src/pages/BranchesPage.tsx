import { useEffect, useState } from 'react';
import {
  ArrowDown, ArrowLeftRight, ArrowUp, CircleAlert, Cloud, GitBranch, GitMerge, LoaderCircle,
  MoreHorizontal, Pencil, Plus, RefreshCw, Route, Trash2,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { BranchesResponse, BranchInfo, RemoteBranch } from '../types';
import { avatarTone, cn, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { Dropdown, type MenuItem } from '../components/Dropdown';
import { PageHeader } from '../components/PageHeader';

function BranchesSkeleton() {
  return <div className="branches-skeleton" role="status" aria-label="正在加载分支"><span className="skeleton skeleton--panel" /><span className="skeleton skeleton--panel" /><span className="skeleton skeleton--panel" /><span className="skeleton skeleton--panel" /></div>;
}

export function BranchesPage() {
  const app = useApp();
  const { repo, historyVersion, refresh, toast, confirm, openModal, viewCommit, navigate } = app;
  const [data, setData] = useState<BranchesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const currentName = repo.detached ? 'HEAD（分离）' : (repo.branch || '未命名分支');
  const writeCap = capabilityOf(repo, 'write');
  const createBranchCap = capabilityOf(repo, 'createBranch');
  const mergeCap = capabilityOf(repo, 'merge');
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    gitApi.branches(repo.path).then((result) => { if (!alive) return; setData(result); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取分支失败'); setData(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, historyVersion, tick]);
  async function switchTo(name: string) {
    setPending('switch:' + name);
    try { await gitApi.switchBranch(repo.path, name); toast('已切换到分支 ' + name, 'success'); await refresh(); }
    catch (caught) { toast(caught instanceof Error ? caught.message : '切换分支失败', 'error'); }
    finally { setPending(null); }
  }
  function merge(branch: BranchInfo) {
    confirm({
      title: '合并 ' + branch.name + ' 到 ' + currentName + '？',
      description: '来源为 ' + branch.name + '，目标为 ' + currentName + '。若两个分支已有分叉，可能需要解决冲突并创建合并提交。',
      details: <div className="confirm-branch-summary"><span><GitBranch size={14} />{branch.name}</span><code>{branch.hash.slice(0, 7)}</code><small>{branch.subject}</small></div>,
      confirmLabel: '合并分支',
      action: async () => { await gitApi.mergeBranch(repo.path, branch.name, false); toast('已把 ' + branch.name + ' 合并到 ' + currentName, 'success'); await refresh(); },
    });
  }
  function rebaseOnto(branch: BranchInfo) {
    confirm({
      title: '将 ' + currentName + ' 变基到 ' + branch.name + '？',
      description: '会先暂时取下当前分支独有的提交，再逐个重放到 ' + branch.name + ' 的最新版本上。提交哈希会发生变化。',
      details: <p className="confirm-note">变基会改写历史。如果当前分支已经推送到远程，之后可能需要强制推送；遇到冲突时可以在“变更”页逐个解决。</p>,
      confirmLabel: '开始变基',
      action: async () => { await gitApi.rebaseBranch(repo.path, branch.name); toast('已把 ' + currentName + ' 变基到 ' + branch.name, 'success'); await refresh(); },
    });
  }
  function remove(branch: BranchInfo) {
    const force = !branch.merged;
    confirm({
      title: (force ? '强制删除分支 ' : '删除分支 ') + branch.name + '？',
      description: force ? '这条分支上有还没有合并进当前分支的提交。强制删除后，这些提交只能从引用日志或远程分支里找回。' : '当前提交已包含这条分支的提交。它的最新提交是 ' + branch.hash.slice(0, 7) + '。',
      details: <p className="confirm-note">删除只会移除本地分支引用，不会删除提交对象或远程分支。</p>,
      tone: 'danger', confirmLabel: force ? '强制删除分支' : '删除分支',
      action: async () => { await gitApi.deleteBranch(repo.path, branch.name, force); toast('已删除分支 ' + branch.name, 'info'); await refresh(); },
    });
  }
  function branchMenu(branch: BranchInfo): MenuItem[] {
    const noWrite = !writeCap.enabled;
    const blockedNote = writeCap.reason || '当前状态下不可用';
    return [
      { label: '将 ' + currentName + ' 变基到 ' + branch.name, description: branch.current ? '当前分支不能变基到自身' : noWrite ? blockedNote : '重放当前分支独有的提交', icon: Route, disabled: Boolean(repo.operation) || branch.current || noWrite, onClick: () => rebaseOnto(branch) },
      { label: '在时间线查看最新提交', description: branch.hash.slice(0, 7) + ' · ' + branch.subject, icon: GitBranch, onClick: () => viewCommit(branch.hash) },
      { label: '重命名分支', description: noWrite ? blockedNote : '修改本地分支名称', icon: Pencil, disabled: noWrite, onClick: () => openModal({ type: 'rename-branch', oldName: branch.name }) },
      { label: '删除分支', description: branch.current ? '当前所在分支不能删除，请先切换到其他分支' : noWrite ? blockedNote : branch.merged ? '当前提交已包含这条分支的提交' : '仍有未合并的提交', icon: Trash2, danger: true, separatorBefore: true, disabled: branch.current || noWrite, onClick: () => remove(branch) },
    ];
  }
  function trackRemote(branch: RemoteBranch) {
    confirm({
      title: '跟踪 ' + branch.name + '？',
      description: '将从这条远程分支创建一个本地分支 ' + branch.branch + '，并建立跟踪关系。创建后会立即切换过去。',
      details: <div className="confirm-branch-summary"><span><Cloud size={14} />{branch.name}</span><code>{branch.hash.slice(0, 7)}</code><small>{branch.subject}</small></div>,
      confirmLabel: '创建本地分支',
      action: async () => { await gitApi.checkoutRemote(repo.path, branch.name); toast('已创建并切换到本地分支 ' + branch.branch, 'success'); await refresh(); },
    });
  }
  const local = [...(data?.local ?? [])].sort((a, b) => Number(b.current) - Number(a.current));
  const remote = data?.remote ?? [];
  const mergedCount = local.filter((branch) => !branch.current && branch.merged).length;
  return (
    <div className="page branches-page">
      <PageHeader
        title="分支"
        description={repo.detached ? "HEAD 已分离，切换到本地分支后可整理提交。" : "合并会更新当前分支，变基会重放当前分支的提交。"}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          <button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'branch-create', startPoint: repo.head?.hash, startLabel: '当前 HEAD ' + (repo.head?.short || '') })} disabled={!createBranchCap.enabled} title={createBranchCap.reason || '新建分支'}><Plus size={15} />新建分支</button>
        </>}
      />
      {loading && !data ? <BranchesSkeleton /> : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取分支</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : data ? (
        <>
          <div className="branch-summary" role="group" aria-label="分支摘要">
            <div><span className="branch-summary__icon"><GitBranch size={18} /></span><span><small>本地分支</small><strong>{local.length}</strong></span></div>
            <div><span className="branch-summary__icon"><Cloud size={18} /></span><span><small>远程跟踪</small><strong>{remote.length}</strong></span></div>
            <div><span className="branch-summary__icon"><GitMerge size={18} /></span><span><small>已合并</small><strong>{mergedCount}</strong></span></div>
            <div className="branch-summary__current"><span className="status-dot status-dot--light" /><span>当前分支 <strong>{currentName}</strong></span>{repo.head ? <code>{repo.head.short}</code> : null}</div>
          </div>
          <section className="branches-section" aria-labelledby="local-branches-heading">
            <div className="section-heading section-heading--row"><div><h2 id="local-branches-heading">本地分支<span>{local.length}</span></h2></div></div>
            {local.length === 0 ? <div className="state-block"><GitBranch size={26} /><strong>还没有本地分支</strong><span>完成第一次提交后，就可以在这里创建和管理分支。</span></div> : (
              <div className="branch-grid">
                {local.map((branch) => (
                  <article className={cn('branch-card', 'branch-card--tone-' + avatarTone(branch.name), branch.current && 'is-current')} key={branch.name}>
                    <header className="branch-card__head">
                      <span className="branch-card__icon"><GitBranch size={18} /></span>
                      <div className="branch-card__name"><h3 title={branch.name}>{branch.name}</h3><div className="branch-card__chips">{branch.current ? <span className="chip chip--current">当前分支</span> : null}{!branch.current && (branch.merged ? <span className="chip chip--merged">已合并到 {currentName}</span> : <span className="chip chip--open">未合并</span>)}</div></div>
                    </header>
                    <button type="button" className="branch-card__commit" onClick={() => viewCommit(branch.hash)} title="在时间线中查看"><span><strong>{branch.subject}</strong><small><code>{branch.hash.slice(0, 7)}</code> · {branch.author} · {relativeTime(branch.date)}</small></span></button>
                    <div className="branch-card__sync">
                      {branch.upstream ? (<><span className="branch-upstream"><Cloud size={13} />{branch.upstream}{branch.upstreamGone ? ' · 上游已不存在' : ''}</span><span className="branch-aheadbehind">{branch.ahead > 0 ? <em><ArrowUp size={11} />{branch.ahead}</em> : null}{branch.behind > 0 ? <em><ArrowDown size={11} />{branch.behind}</em> : null}{branch.ahead === 0 && branch.behind === 0 && !branch.upstreamGone ? <span className="is-synced">已同步</span> : null}</span></>) : <span className="branch-local-only">仅本地 · 尚未关联上游分支</span>}
                    </div>
                    <footer className="branch-card__actions">
                      {branch.current ? (<span className="branch-card__current-note">HEAD 正在这里</span>) : (
                        <button type="button" className="btn btn--secondary btn--small" onClick={() => { void switchTo(branch.name); }} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '切换到 ' + branch.name}>{pending === 'switch:' + branch.name ? <LoaderCircle size={14} className="spin" /> : <ArrowLeftRight size={14} />}切换</button>
                      )}
                      {branch.merged && !branch.current ? <button type="button" className="btn btn--ghost btn--small" onClick={() => viewCommit(branch.hash)}>查看最新提交</button> : null}
                      {!branch.current && !branch.merged ? <button type="button" className="btn btn--secondary btn--small" onClick={() => merge(branch)} disabled={pending !== null || !mergeCap.enabled} title={mergeCap.reason || '合并到 ' + currentName}><GitMerge size={14} />合并到 {currentName}</button> : null}
                      <Dropdown label={'分支 ' + branch.name + ' 的更多操作'} className="icon-btn icon-btn--bordered" trigger={<MoreHorizontal size={18} />} items={branchMenu(branch)} />
                    </footer>
                  </article>
                ))}
              </div>
            )}
          </section>
          <section className="paper-panel remote-panel" aria-labelledby="remote-branches-heading">
            <header className="panel-head"><div><span className="section-label">REMOTE BRANCHES</span><h2 id="remote-branches-heading">远程跟踪分支 <span className="panel-count">{remote.length}</span></h2></div><button type="button" className="text-link" onClick={() => navigate('remotes')}>管理远程 <ArrowLeftRight size={13} /></button></header>
            {remote.length === 0 ? <div className="panel-empty">还没有远程跟踪分支。配置远程并获取更新后，这里会显示可跟踪的分支。</div> : (
              <div className="remote-branch-list">
                {remote.map((branch) => {
                  const localExists = local.some((item) => item.name === branch.branch);
                  return (
                    <div className="remote-branch" key={branch.name}>
                      <span className="remote-branch__icon"><Cloud size={17} /></span>
                      <div className="remote-branch__copy"><strong>{branch.name}</strong><span>{branch.subject}</span><small>{branch.author} · {relativeTime(branch.date)} · <code>{branch.hash.slice(0, 7)}</code></small></div>
                      <button type="button" className="btn btn--secondary btn--small" onClick={() => trackRemote(branch)} disabled={localExists || pending !== null || !writeCap.enabled} title={localExists ? '本地已存在同名分支' : writeCap.reason || '创建本地分支并跟踪'}>{localExists ? '已有本地分支' : '创建本地分支'}</button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
