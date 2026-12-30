import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, CircleAlert, Cloud, GitBranch, Github, LoaderCircle, Plus, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { BranchesResponse, RemoteInfo } from '../types';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { capabilityOf, combined, when, actionTitle } from '../lib/capabilities';
import { ModalShell } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';

interface RemoteData { lastFetch: string | null; remotes: RemoteInfo[]; branches: BranchesResponse; }

function AddRemoteModal({ onClose }: { onClose: () => void }) {
  const { repo, refresh, toast, closeModal } = useApp();
  const [name, setName] = useState('origin');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !url.trim()) { setError('请填写远程名称和地址。'); return; }
    setBusy(true); setError(null);
    try {
      await gitApi.addRemote(repo.path, name.trim(), url.trim());
      toast('已添加远程 ' + name.trim(), 'success');
      await refresh(); closeModal();
    } catch (caught) { setError(caught instanceof Error ? caught.message : '添加远程失败'); }
    finally { setBusy(false); }
  }
  return (
    <ModalShell title="添加远程仓库" description="把一个远程地址关联到这个本地仓库。" onClose={() => { if (!busy) onClose(); }} icon={<Cloud size={19} />}>
      <form className="modal-form" onSubmit={(event) => { void submit(event); }}>
        <div className="field"><label htmlFor="remote-name">远程名称</label><input id="remote-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="origin" autoComplete="off" disabled={busy} /><small>通常使用 <code>origin</code>，也可以使用团队约定的名称。</small></div>
        <div className="field"><label htmlFor="remote-url">远程地址</label><input id="remote-url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://… 或 git@… 或本地裸仓库路径" autoComplete="off" disabled={busy} /><small>支持 HTTPS、SSH 与本地裸仓库路径。Gitrail 不会保存任何凭据。</small></div>
        {error ? <div className="form-error" role="alert"><CircleAlert size={17} /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
        <div className="modal__actions"><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="submit" className="btn btn--primary" disabled={busy}>{busy ? <LoaderCircle size={15} className="spin" /> : <Plus size={15} />}{busy ? '添加中…' : '添加远程'}</button></div>
      </form>
    </ModalShell>
  );
}

export function RemotesPage() {
  const { repo, historyVersion, refresh, toast, confirm, runSync, syncing, navigate, openModal } = useApp();
  const [data, setData] = useState<RemoteData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  useEffect(() => {
    let alive = true; setLoading(true); setError(null);
    Promise.all([gitApi.remotes(repo.path), gitApi.branches(repo.path)]).then(([remoteResult, branchResult]) => { if (!alive) return; setData({ lastFetch: remoteResult.lastFetch, remotes: remoteResult.remotes, branches: branchResult }); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取远程仓库失败'); setData(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, historyVersion, tick]);
  function remove(remote: RemoteInfo) {
    confirm({
      title: '移除远程 ' + remote.name + '？',
      description: '会删除这个远程地址和本地的远程跟踪引用，但不会删除任何本地提交或分支。',
      details: <p className="confirm-note">之后可以随时重新添加同一地址。</p>,
      tone: 'danger', confirmLabel: '移除远程',
      action: async () => { await gitApi.removeRemote(repo.path, remote.name); toast('已移除远程 ' + remote.name, 'info'); await refresh(); },
    });
  }
  const remotes = data?.remotes ?? [];
  const branches = data?.branches.local ?? [];
  const remoteBranches = data?.branches.remote ?? [];
  const writeCap = capabilityOf(repo, 'write');
  const fetchCap = capabilityOf(repo, 'fetch');
  const forcePushCap = capabilityOf(repo, 'forcePush');
  const remotePushCap = combined(
    writeCap,
    when(!repo.detached, '当前处于分离 HEAD 状态，请先切换分支后再推送。'),
    when(!repo.empty, '仓库还没有提交，请先创建第一个版本。'),
  );
  const cardPushBlocked = syncing !== null || !remotePushCap.enabled;
  return (
    <div className="page remotes-page">
      <PageHeader
        title="远程"
        description={remotes.length ? '按本机最近获取的引用比较，拉取仅允许快进。' : undefined}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          {remotes.length > 0 && <button type="button" className="btn btn--primary btn--small" onClick={() => setAddOpen(true)} disabled={!writeCap.enabled} title={writeCap.reason || '添加远程仓库'}><Plus size={15} />添加远程</button>}
        </>}
      />
      {loading && !data ? (
        <div className="remotes-skeleton"><span className="skeleton skeleton--remote" /><span className="skeleton skeleton--tracking" /></div>
      ) : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取远程仓库</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : data ? (
        <>
          {remotes.length === 0 ? (
            <div className="state-block remotes-empty"><span className="state-block__icon"><Cloud size={27} /></span><strong>还没有配置远程仓库</strong><span>添加已有仓库的地址后，可以获取远程更新。添加地址不会推送本地提交。</span><button type="button" className="btn btn--primary btn--small" onClick={() => setAddOpen(true)} disabled={!writeCap.enabled} title={writeCap.reason || '添加远程仓库'}><Plus size={15} />添加远程仓库</button></div>
          ) : (
            <div className="remote-card-list">
              <section className="remote-direction" aria-label="当前分支同步状态">
                <strong>{repo.branch || '分离 HEAD'} {repo.upstream && <>↔ {repo.upstream}</>}</strong>
                <span>{repo.upstreamGone ? '上游已不存在' : repo.upstream ? '本地领先 ' + repo.ahead + ' · 落后 ' + repo.behind : '当前分支没有关联上游'}</span>
                <span title="本工作树 FETCH_HEAD 的最近更新时间">{data.lastFetch ? '本工作树最近获取 · ' + absoluteTime(data.lastFetch) : '暂无本地获取记录'}</span>
              </section>
              {remotes.map((remote) => {
                const related = remoteBranches.filter((branch) => branch.remote === remote.name);
                return (
                  <article className="paper-panel remote-card" key={remote.name}>
                    <header className="remote-card__head">
                      <span className="remote-card__icon"><Cloud size={20} /></span>
                      <div className="remote-card__title"><span className="section-label">REMOTE</span><h2>{remote.name}</h2></div>
                      <div className="remote-card__actions">
                        {remote.github ? <button type="button" className="btn btn--secondary btn--small" onClick={() => navigate('github')} title={'查看 ' + remote.github.fullName + ' 的 Pull Request 与 Issues'}><Github size={14} />GitHub 协作</button> : null}
                        <button type="button" className="btn btn--secondary btn--small" onClick={() => { void runSync('fetch', remote.name); }} disabled={syncing !== null || !fetchCap.enabled} title={actionTitle(fetchCap, '仅获取 ' + remote.name + ' 的远程引用')}>{syncing === 'fetch' ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}获取更新</button>
                        <button type="button" className="btn btn--primary btn--small" onClick={() => { void runSync('push', remote.name); }} disabled={cardPushBlocked} title={syncing !== null ? '同步任务进行中' : remotePushCap.reason || '把当前分支推送到 ' + remote.name}><LoaderCircle size={14} className={cn(syncing === 'push' && 'spin')} style={{ opacity: syncing === 'push' ? 1 : 0 }} /><ArrowUp size={14} />推送当前分支</button>
                        <button type="button" className="icon-btn icon-btn--bordered" aria-label={'移除远程 ' + remote.name} title={writeCap.reason || '移除远程'} onClick={() => remove(remote)} disabled={!writeCap.enabled}><Trash2 size={16} /></button>
                      </div>
                    </header>
                    <dl className="remote-card__urls">
                      <div><dt>获取地址</dt><dd><code title={remote.fetchUrl}>{remote.fetchUrl}</code></dd></div>
                      {remote.pushUrl && remote.pushUrl !== remote.fetchUrl ? <div><dt>推送地址</dt><dd><code title={remote.pushUrl}>{remote.pushUrl}</code></dd></div> : null}
                    </dl>
                    {related.length > 0 ? (
                      <div className="remote-card__branches"><span className="remote-card__branches-label">跟踪分支</span>{related.map((branch) => <button type="button" key={branch.name} className="remote-chip" disabled={!writeCap.enabled} title={writeCap.reason || undefined} onClick={() => confirm({ title: '跟踪 ' + branch.name + '？', description: '将从此远程分支创建本地跟踪分支 ' + branch.branch + ' 并切换过去。', details: <div className="confirm-branch-summary"><span><Cloud size={14} />{branch.name}</span><code>{branch.hash.slice(0, 7)}</code><small>{branch.subject}</small></div>, confirmLabel: '创建本地分支', action: async () => { await gitApi.checkoutRemote(repo.path, branch.name); toast('已创建并切换到本地分支 ' + branch.branch, 'success'); await refresh(); } })}><Cloud size={12} />{branch.name}<small>{relativeTime(branch.date)}</small></button>)}</div>
                    ) : <p className="remote-card__emptybranches">还没有跟踪分支。点击“获取更新”从远程拉取引用。</p>}
                  </article>
                );
              })}
            </div>
          )}
          {remotes.length > 0 && <>
          <section className="paper-panel tracking-card" aria-labelledby="tracking-heading">
            <header className="panel-head"><div><span className="section-label">UPSTREAM TRACKING</span><h2 id="tracking-heading">本地分支的上游</h2></div><span className="panel-head__hint">同步前先了解领先与落后</span></header>
            {branches.length === 0 ? <div className="panel-empty">完成第一次提交后，这里会显示分支和上游的关系。</div> : (
              <div className="tracking-table-wrap"><table className="tracking-table"><thead><tr><th>本地分支</th><th>上游分支</th><th>状态</th><th>最新提交</th><th>操作</th></tr></thead><tbody>
                {branches.map((branch) => (
                  <tr key={branch.name}>
                    <td><span className="tracking-branch"><GitBranch size={14} />{branch.name}{branch.current ? <em>当前</em> : null}</span></td>
                    <td>{branch.upstream ? <code>{branch.upstream}</code> : <span className="muted">未关联</span>}</td>
                    <td><span className="tracking-state">{branch.upstreamGone ? <span className="tracking-pill tracking-pill--danger">上游不存在</span> : branch.ahead > 0 ? <span className="tracking-pill tracking-pill--ahead"><ArrowUp size={11} />领先 {branch.ahead}</span> : null}{branch.behind > 0 ? <span className="tracking-pill tracking-pill--behind"><ArrowDown size={11} />落后 {branch.behind}</span> : null}{!branch.upstreamGone && branch.ahead === 0 && branch.behind === 0 && branch.upstream ? <span className="tracking-pill tracking-pill--ok">已同步</span> : null}</span></td>
                    <td><span className="tracking-subject" title={branch.subject}>{branch.subject}</span></td>
                    <td>{branch.current ? <button type="button" className="btn btn--ghost btn--small force-push-trigger" onClick={() => openModal({ type: 'force-push' })} disabled={syncing !== null || !forcePushCap.enabled} title={syncing !== null ? '同步任务进行中' : forcePushCap.reason || '用 --force-with-lease 覆盖当前分支已配置的上游'}><ShieldAlert size={13} aria-hidden="true" />安全强推…</button> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody></table></div>
            )}
          </section>
          <div className="remotes-note"><ArrowDown size={15} /><span>快进拉取只在本地可以直接前移时更新分支。安全强推会先核对上游和可能被覆盖的提交，需要另外确认。</span></div>
          </>}
        </>
      ) : null}
      {addOpen ? <AddRemoteModal onClose={() => setAddOpen(false)} /> : null}
    </div>
  );
}
