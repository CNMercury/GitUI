import { useEffect, useState } from 'react';
import {
  AlertTriangle, Archive, ChevronDown, ChevronUp, CircleAlert, GitCommitHorizontal, History,
  Layers, LoaderCircle, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck, Trash2, Undo2,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { RebaseBackup } from '../types';
import { PageHeader } from '../components/PageHeader';
import { DiffView } from '../components/DiffView';
import { cn, relativeTime, absoluteTime } from '../lib/format';
import {
  recoveryApi,
  type RecoveryBackup,
  type RecoveryBackupDetail,
  type RecoveryBlocker,
  type RecoveryOverview,
  type RecoveryStash,
  type RecoveryStashDetail,
} from '../lib/recoveryApi';

const MODE_LABEL: Record<string, string> = {
  soft: '仅移动分支指针',
  mixed: '保留更改到工作区',
  hard: '彻底回退',
};

function shortHash(value?: string | null) {
  return value ? value.slice(0, 7) : '—';
}

function GuardList({ blockers, warnings }: { blockers: RecoveryBlocker[]; warnings: RecoveryBlocker[] }) {
  if (blockers.length === 0 && warnings.length === 0) return null;
  return (
    <div className="recovery-guard">
      {blockers.length > 0 ? (
        <ul className="recovery-guard__list recovery-guard__list--blockers" aria-label="恢复保护提示">
          {blockers.map((item, index) => (
            <li key={item.code + '-' + index}><ShieldAlert size={14} aria-hidden="true" /><span>{item.message}</span></li>
          ))}
        </ul>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="recovery-guard__list recovery-guard__list--warnings" aria-label="恢复注意事项">
          {warnings.map((item, index) => (
            <li key={item.code + '-' + index}><AlertTriangle size={14} aria-hidden="true" /><span>{item.message}</span></li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ImpactList({ detail }: { detail: RecoveryBackupDetail }) {
  const { impact } = detail;
  if (impact.restoredCommitCount === 0 && impact.leavingCommitCount === 0) {
    return <p className="recovery-impact__summary">恢复不会改变当前分支的提交范围。</p>;
  }
  return (
    <>
      <p className="recovery-impact__summary">
        恢复后重新可达 <strong>{impact.restoredCommitCount}</strong> 个提交；离开当前分支 <strong>{impact.leavingCommitCount}</strong> 个提交。
      </p>
      {impact.restoredCommits.length > 0 ? (
        <div className="recovery-impact__group">
          <span>恢复后会重新可达</span>
          <ul>{impact.restoredCommits.map((commit) => <li key={commit.hash}><code>{commit.short}</code><span>{commit.subject}</span></li>)}</ul>
        </div>
      ) : null}
      {impact.leavingCommits.length > 0 ? (
        <div className="recovery-impact__group recovery-impact__group--leaving">
          <span>恢复后会离开当前分支</span>
          <ul>{impact.leavingCommits.map((commit) => <li key={commit.hash}><code>{commit.short}</code><span>{commit.subject}</span></li>)}</ul>
        </div>
      ) : null}
      {impact.restoredCommitCount > impact.restoredCommits.length || impact.leavingCommitCount > impact.leavingCommits.length ? <small>列表最多显示 20 条提交。</small> : null}
    </>
  );
}

function BackupDetailBody({ detail }: { detail: RecoveryBackupDetail }) {
  const { backup, staged, autoStashDetail } = detail;
  return (
    <div className="recovery-detail">
      <div className="recovery-detail__facts">
        <div>
          <span>原 HEAD</span>
          <strong><code>{backup.oldShort}</code> {backup.oldSubject || '（提交信息不可用）'}</strong>
          <small>{backup.oldAuthor || '—'} · {backup.oldDate ? absoluteTime(backup.oldDate) : '—'}</small>
        </div>
        <div>
          <span>回退到</span>
          <strong><code>{backup.newShort || '—'}</code> {backup.newSubject || (backup.newHead ? '' : '元数据缺失')}</strong>
          <small>{backup.newAuthor || '—'}{backup.newDate ? ' · ' + absoluteTime(backup.newDate) : ''}</small>
        </div>
        <div>
          <span>回退方式</span>
          <strong>{backup.mode ? MODE_LABEL[backup.mode] || backup.mode : '未知'}</strong>
          <small>{backup.previousBranch ? '原分支 ' + backup.previousBranch : '原为分离 HEAD'}</small>
        </div>
        <div>
          <span>备份时间</span>
          <strong>{backup.at ? absoluteTime(backup.at) : '未知'}</strong>
          <small>{backup.at ? relativeTime(backup.at) : ''}</small>
        </div>
      </div>
      <section className="recovery-impact" aria-label="恢复影响的提交">
        <h4><GitCommitHorizontal size={15} aria-hidden="true" />恢复后提交范围的变化</h4>
        <ImpactList detail={detail} />
      </section>
      <section className="recovery-preview" aria-label="原暂存区快照">
        <h4><Layers size={15} aria-hidden="true" />原暂存区快照</h4>
        {staged.available ? (
          <DiffView patch={staged.patch} truncated={staged.truncated} compact emptyMessage="原暂存区与旧 HEAD 相同，没有已暂存的改动。" />
        ) : (
          <p className="recovery-muted">无法读取原暂存区快照。</p>
        )}
      </section>
      {autoStashDetail ? (
        <section className="recovery-preview" aria-label="回退前未提交更改">
          <h4><Archive size={15} aria-hidden="true" />回退前未提交更改{autoStashDetail.available ? '' : '（自动储藏不可用）'}</h4>
          {autoStashDetail.available ? (
            <DiffView patch={autoStashDetail.patch} truncated={autoStashDetail.truncated} compact emptyMessage="自动储藏没有文件差异。" />
          ) : (
            <p className="recovery-muted">关联的自动储藏已不存在，当前不能完整恢复未提交更改。</p>
          )}
        </section>
      ) : null}
      <p className="recovery-detail__ref">备份引用 <code>{backup.ref}</code>{backup.oldIndexTree ? <> · 原暂存区树 <code>{backup.oldIndexTree.slice(0, 12)}</code></> : null}</p>
    </div>
  );
}

export function RecoveryPage() {
  const { repo, version, refresh, toast, confirm, navigate, rollbackReceipt, setRollbackReceipt } = useApp();
  const [overview, setOverview] = useState<RecoveryOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [expandedBackup, setExpandedBackup] = useState<string | null>(null);
  const [backupDetail, setBackupDetail] = useState<RecoveryBackupDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailNonce, setDetailNonce] = useState(0);
  const [expandedStash, setExpandedStash] = useState<string | null>(null);
  const [stashDetail, setStashDetail] = useState<RecoveryStashDetail | null>(null);
  const [stashDetailLoading, setStashDetailLoading] = useState(false);
  const [stashDetailError, setStashDetailError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [rebaseBackups, setRebaseBackups] = useState<RebaseBackup[] | null>(null);
  const [rebaseLoading, setRebaseLoading] = useState(true);
  const [rebaseError, setRebaseError] = useState<string | null>(null);

  useEffect(() => { setExpandedBackup(null); setExpandedStash(null); setBackupDetail(null); setStashDetail(null); setOverview(null); setRebaseBackups(null); }, [repo.path]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    recoveryApi.overview(repo.path).then((result) => {
      if (!alive) return;
      setOverview(result); setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setError(caught instanceof Error ? caught.message : '读取恢复中心失败');
      setLoading(false);
    });
    return () => { alive = false; };
  }, [repo.path, version, tick]);

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    setRebaseLoading(true); setRebaseError(null);
    gitApi.rebaseBackups(repo.path, controller.signal).then((result) => {
      if (!alive) return;
      setRebaseBackups(result.backups); setRebaseLoading(false);
    }).catch((caught) => {
      if (!alive || controller.signal.aborted) return;
      setRebaseError(caught instanceof Error ? caught.message : '读取变基备份失败'); setRebaseLoading(false);
    });
    return () => { alive = false; controller.abort(); };
  }, [repo.path, version, tick]);

  useEffect(() => {
    if (overview && expandedBackup && !overview.backups.some((item) => item.ref === expandedBackup)) setExpandedBackup(null);
  }, [overview, expandedBackup]);
  useEffect(() => {
    if (overview && expandedStash && !overview.autoStashes.some((item) => item.hash === expandedStash)) setExpandedStash(null);
  }, [overview, expandedStash]);

  useEffect(() => {
    if (!expandedBackup) { setBackupDetail(null); setDetailLoading(false); setDetailError(null); return; }
    let alive = true;
    setDetailLoading(true); setDetailError(null); setBackupDetail(null);
    recoveryApi.backupDetail(repo.path, expandedBackup).then((result) => {
      if (!alive) return;
      setBackupDetail(result); setDetailLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setDetailError(caught instanceof Error ? caught.message : '读取备份详情失败');
      setDetailLoading(false);
    });
    return () => { alive = false; };
  }, [expandedBackup, repo.path, version, detailNonce]);

  useEffect(() => {
    if (!expandedStash) { setStashDetail(null); setStashDetailLoading(false); setStashDetailError(null); return; }
    let alive = true;
    setStashDetailLoading(true); setStashDetailError(null); setStashDetail(null);
    recoveryApi.stashDetail(repo.path, expandedStash).then((result) => {
      if (!alive) return;
      setStashDetail(result); setStashDetailLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setStashDetailError(caught instanceof Error ? caught.message : '读取自动储藏详情失败');
      setStashDetailLoading(false);
    });
    return () => { alive = false; };
  }, [expandedStash, repo.path, version, detailNonce]);

  async function reload() {
    setTick((value) => value + 1);
    await refresh();
  }

  async function restore(backup: RecoveryBackup) {
    if (!backup.canRestore || pending !== null) return;
    setPending('restore:' + backup.ref);
    try {
      const result = await recoveryApi.restoreBackup(repo.path, backup.ref);
      const warnings = result.warnings ?? [];
      toast((result.restoredAutoStash ? '已恢复备份：原 HEAD、暂存区与未提交更改都已回来' : '已恢复备份：原 HEAD 与暂存区已还原') + (warnings.length > 0 ? ' ' + warnings.join(' ') : ''), warnings.length > 0 ? 'info' : 'success');
      if (rollbackReceipt?.backupRef === backup.ref) setRollbackReceipt(null);
      if (expandedBackup === backup.ref) setExpandedBackup(null);
      await reload();
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : '恢复备份失败', 'error');
      await reload();
    } finally { setPending(null); }
  }

  function removeBackup(backup: RecoveryBackup) {
    confirm({
      title: '删除这个回退备份？',
      description: '备份引用 ' + backup.id + ' 将被删除，之后无法再从恢复中心恢复这个备份。',
      details: (
        <div className="recovery-confirm">
          <p className="confirm-note">原 HEAD 提交本身不会被删除。{backup.autoStashRef ? '关联的自动储藏会保留在“自动储藏”列表中。' : ''}</p>
          <code>{backup.ref}</code>
        </div>
      ),
      tone: 'danger',
      confirmLabel: '删除备份',
      action: async () => {
        const result = await recoveryApi.deleteBackup(repo.path, backup.ref);
        toast(result.metadataCleanupWarning ? '已删除回退备份。' + result.metadataCleanupWarning : '已删除回退备份', 'info');
        if (rollbackReceipt?.backupRef === backup.ref) setRollbackReceipt(null);
        if (expandedBackup === backup.ref) setExpandedBackup(null);
        await reload();
      },
    });
  }

  function restoreRebaseBackup(backup: RebaseBackup) {
    if (!backup.canRestore || !backup.resultHead || pending !== null) return;
    confirm({
      title: '恢复变基前的状态？',
      description: '将把 ' + (backup.branchKnown ? (backup.previousBranch ?? 'HEAD') : '当前分支') + ' 移回 ' + backup.oldShort + '，并丢弃本次变基产生的新历史。',
      details: (
        <div className="recovery-confirm">
          <p className="confirm-note">备份提交是 {backup.oldShort} {backup.oldSubject}。当前 HEAD 必须仍是变基后的 {backup.resultShort}，且没有未提交的更改；否则会被安全拒绝。</p>
          <code>{backup.ref}</code>
        </div>
      ),
      tone: 'danger',
      confirmLabel: '确认恢复变基前状态',
      action: async () => {
        setPending('rebase:' + backup.ref);
        try {
          await gitApi.recoverRebase(repo.path, {
            backupRef: backup.ref,
            expectedHead: backup.resultHead as string,
            ...(backup.branchKnown ? { previousBranch: backup.previousBranch } : {}),
          });
          toast('已恢复到变基前的版本 ' + backup.oldShort, 'success');
          await reload();
        } finally {
          setPending(null);
        }
      },
    });
  }

  async function applyStash(stash: RecoveryStash, drop: boolean) {
    if (pending !== null) return;
    setPending((drop ? 'pop:' : 'apply:') + stash.hash);
    try {
      await recoveryApi.restoreStash(repo.path, stash.hash, drop);
      toast(drop ? '已恢复自动储藏并从列表移除' : '已把自动储藏应用到工作区', 'success');
      if (drop) setExpandedStash(null);
      await reload();
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : '应用自动储藏失败', 'error');
      await reload();
      if (caught instanceof ApiError && caught.code === 'CONFLICT') navigate('changes');
    } finally { setPending(null); }
  }

  function removeStash(stash: RecoveryStash) {
    confirm({
      title: '删除这条自动储藏？',
      description: '储藏 ' + stash.ref + ' 中保存的更改会被永久丢弃，无法恢复。',
      details: <p className="confirm-note">如果只是想恢复改动，请使用“恢复并移除”或“仅应用”。</p>,
      tone: 'danger',
      confirmLabel: '删除储藏',
      action: async () => {
        await recoveryApi.deleteStash(repo.path, stash.hash);
        toast('已删除自动储藏 ' + stash.ref, 'info');
        if (expandedStash === stash.hash) setExpandedStash(null);
        await reload();
      },
    });
  }

  const busy = pending !== null;
  return (
    <div className="page recovery-page">
      <PageHeader
        eyebrow="RECOVERY / 安全网"
        title="恢复中心"
        description="回退与交互式变基前保存的原 HEAD、暂存区与未提交更改都留在仓库内部。关闭提示条、刷新页面或切换仓库后，仍然可以从这里预览并恢复。"
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => { setTick((value) => value + 1); void refresh(); }} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>}
      />

      {loading && !overview ? (
        <div className="recovery-skeleton" aria-hidden="true">{[0, 1, 2].map((item) => <span key={item} className="skeleton recovery-skeleton__card" />)}</div>
      ) : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取恢复中心</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : overview ? (
        <>
          <section className="recovery-current" aria-label="当前仓库状态">
            <div><span>当前分支</span><strong>{overview.current.branch || (overview.current.head ? 'HEAD 分离' : '暂无提交')}</strong></div>
            <div><span>当前 HEAD</span><strong><code>{shortHash(overview.current.head)}</code></strong></div>
            <div><span>工作区</span><strong>{overview.current.counts.changed} 项未提交</strong><small>暂存 {overview.current.counts.staged} · 未暂存 {overview.current.counts.unstaged} · 未跟踪 {overview.current.counts.untracked}</small></div>
            <div><span>回退备份</span><strong>{overview.backups.length}</strong><small>refs/gitrail/backups</small></div>
            <div><span>变基备份</span><strong>{rebaseBackups?.length ?? 0}</strong><small>refs/gitrail/rebase-backups</small></div>
            <div><span>自动储藏</span><strong>{overview.autoStashes.length}</strong><small>共 {overview.totalStashes} 条储藏</small></div>
          </section>
          {overview.current.operation ? (
            <div className="inline-warning recovery-operation"><AlertTriangle size={16} aria-hidden="true" /><span>当前有未完成的操作（{overview.current.operation.label}）。请先在页面顶部继续或中止它，再恢复备份。</span></div>
          ) : null}

          <section className="recovery-section" aria-labelledby="recovery-backups-title">
            <div className="recovery-section__head">
              <div><span className="section-label">BACKUP REFS</span><h2 id="recovery-backups-title">回退备份 <span>{overview.backups.length}</span></h2></div>
              <p>每次回退前自动创建；恢复会把分支指针、暂存区快照与未提交更改一起带回去。</p>
            </div>
            {overview.backups.length === 0 ? (
              <div className="state-block recovery-empty"><span className="state-block__icon"><ShieldCheck size={27} /></span><strong>目前没有可恢复的回退备份</strong><span>下次在时间线或引用日志里回退版本时，Gitrail 会先在这里保存一份可以恢复的备份。</span></div>
            ) : (
              <div className="recovery-list">
                {overview.backups.map((backup) => {
                  const isExpanded = expandedBackup === backup.ref;
                  return (
                    <article className={cn('recovery-card', 'recovery-card--backup', isExpanded && 'is-expanded')} key={backup.ref} data-backup-ref={backup.ref}>
                      <div className="recovery-card__main">
                        <div className="recovery-card__icon"><History size={18} aria-hidden="true" /></div>
                        <div className="recovery-card__copy">
                          <div className="recovery-card__eyebrow">
                            <span className="recovery-mode">{backup.mode ? MODE_LABEL[backup.mode] : '旧版备份'}</span>
                            <span>{backup.previousBranch ? '分支 ' + backup.previousBranch : '分离 HEAD'}</span>
                            <time dateTime={backup.at || undefined}>{backup.at ? relativeTime(backup.at) : '时间未知'}</time>
                          </div>
                          <h3><span>原 HEAD <code>{backup.oldShort}</code></span><span className="recovery-arrow" aria-hidden="true">→</span><span>回退到 <code>{backup.newShort || '—'}</code></span></h3>
                          <p className="recovery-card__subject">{backup.oldSubject || '（无法读取原提交信息）'}</p>
                          <small>{backup.oldAuthor ? backup.oldAuthor + ' · ' : ''}{backup.oldDate ? absoluteTime(backup.oldDate) : ''} · <code>{backup.id}</code></small>
                          <div className="recovery-card__badges">
                            {backup.canRestore ? <span className="recovery-pill recovery-pill--ok"><ShieldCheck size={13} aria-hidden="true" />可恢复</span> : backup.hasMetadata ? <span className="recovery-pill recovery-pill--warn"><ShieldAlert size={13} aria-hidden="true" />需要处理</span> : <span className="recovery-pill recovery-pill--muted">缺少元数据</span>}
                            {backup.autoStash ? <span className={cn('recovery-pill', backup.autoStashAvailable ? 'recovery-pill--info' : 'recovery-pill--warn')}><Archive size={13} aria-hidden="true" />{backup.autoStashAvailable ? '含自动储藏' : '自动储藏不可用'}</span> : null}
                          </div>
                        </div>
                        <div className="recovery-card__actions">
                          <button type="button" className="btn btn--primary btn--small" onClick={() => { void restore(backup); }} disabled={!backup.canRestore || busy} title={backup.canRestore ? '恢复原 HEAD、暂存区和未提交更改' : '当前状态不满足恢复条件，请查看下方保护提示'}>{pending === 'restore:' + backup.ref ? <LoaderCircle size={14} className="spin" /> : <RotateCcw size={14} />}恢复此备份</button>
                          <button type="button" className="btn btn--secondary btn--small recovery-toggle" onClick={() => { setExpandedBackup(isExpanded ? null : backup.ref); setDetailNonce((value) => value + 1); }} aria-expanded={isExpanded}>{isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}详情</button>
                          <button type="button" className="btn btn--ghost btn--small recovery-delete" onClick={() => removeBackup(backup)} disabled={busy} aria-label={'删除备份 ' + backup.id}><Trash2 size={14} />删除</button>
                        </div>
                      </div>
                      <GuardList blockers={backup.blockers} warnings={backup.warnings} />
                      {isExpanded ? (
                        <div className="recovery-card__detail">
                          {detailLoading ? <div className="diff-loading"><LoaderCircle size={20} className="spin" /><span>正在读取备份预览…</span></div> : detailError ? <div className="form-error" role="alert"><CircleAlert size={16} /><div className="form-error__copy"><strong>{detailError}</strong><button type="button" className="text-link" onClick={() => setDetailNonce((value) => value + 1)}>重试</button></div></div> : backupDetail && backupDetail.backup.ref === backup.ref ? <BackupDetailBody detail={backupDetail} /> : null}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <section className="recovery-section" aria-labelledby="recovery-rebase-title">
            <div className="recovery-section__head">
              <div><span className="section-label">REBASE BACKUPS</span><h2 id="recovery-rebase-title">变基备份 <span>{rebaseBackups?.length ?? 0}</span></h2></div>
              <p>每次交互式变基前自动保存的原 HEAD；刷新页面后仍可确认并恢复。恢复会丢弃本次变基产生的新历史。</p>
            </div>
            {rebaseLoading && !rebaseBackups ? (
              <div className="recovery-skeleton" aria-hidden="true">{[0].map((item) => <span key={item} className="skeleton recovery-skeleton__card" />)}</div>
            ) : rebaseError && !rebaseBackups ? (
              <div className="inline-warning recovery-operation"><CircleAlert size={16} aria-hidden="true" /><span>{rebaseError}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重试</button></div>
            ) : !rebaseBackups || rebaseBackups.length === 0 ? (
              <div className="state-block recovery-empty"><span className="state-block__icon"><ShieldCheck size={27} /></span><strong>目前没有变基备份</strong><span>下次在时间线执行交互式变基时，Gitrail 会先在这里保存一份可恢复到变基前状态的备份。</span></div>
            ) : (
              <div className="recovery-list">
                {rebaseBackups.map((backup) => (
                  <article className="recovery-card recovery-card--backup recovery-card--rebase" key={backup.ref} data-rebase-backup-ref={backup.ref}>
                    <div className="recovery-card__main">
                      <div className="recovery-card__icon"><History size={18} aria-hidden="true" /></div>
                      <div className="recovery-card__copy">
                        <div className="recovery-card__eyebrow">
                          <span className="recovery-mode">交互式变基</span>
                          <span>{backup.branchKnown ? (backup.previousBranch ? '分支 ' + backup.previousBranch : '分离 HEAD') : '原分支未知'}</span>
                          <time dateTime={backup.at || undefined}>{backup.at ? relativeTime(backup.at) : '时间未知'}</time>
                        </div>
                        <h3><span>原 HEAD <code>{backup.oldShort}</code></span><span className="recovery-arrow" aria-hidden="true">→</span><span>变基后 <code>{backup.resultShort || '—'}</code></span></h3>
                        <p className="recovery-card__subject">{backup.oldSubject || '（无法读取原提交信息）'}</p>
                        <small>{backup.oldAuthor ? backup.oldAuthor + ' · ' : ''}{backup.oldDate ? absoluteTime(backup.oldDate) : ''} · <code>{backup.id}</code></small>
                        <div className="recovery-card__badges">
                          {backup.canRestore ? <span className="recovery-pill recovery-pill--ok"><ShieldCheck size={13} aria-hidden="true" />可恢复</span> : backup.hasMetadata ? <span className="recovery-pill recovery-pill--warn"><ShieldAlert size={13} aria-hidden="true" />需要处理</span> : <span className="recovery-pill recovery-pill--muted">缺少恢复记录</span>}
                        </div>
                      </div>
                      <div className="recovery-card__actions">
                        <button type="button" className="btn btn--primary btn--small" onClick={() => restoreRebaseBackup(backup)} disabled={!backup.canRestore || busy} title={backup.canRestore ? '把分支移回变基前的提交并丢弃变基后的新历史' : '当前状态不满足恢复条件，请查看下方保护提示'}>{pending === 'rebase:' + backup.ref ? <LoaderCircle size={14} className="spin" /> : <Undo2 size={14} />}恢复变基前状态</button>
                      </div>
                    </div>
                    <GuardList blockers={backup.blockers} warnings={[]} />
                  </article>
                ))}
              </div>
            )}
          </section>

          <section className="recovery-section" aria-labelledby="recovery-stashes-title">
            <div className="recovery-section__head">
              <div><span className="section-label">AUTO STASHES</span><h2 id="recovery-stashes-title">自动储藏 <span>{overview.autoStashes.length}</span></h2></div>
              <p>彻底回退前自动收起的未提交更改。可以在这里直接预览、应用或删除。</p>
            </div>
            {overview.autoStashes.length === 0 ? (
              <div className="recovery-empty-inline"><Archive size={17} aria-hidden="true" /><span>没有自动储藏。彻底回退时如果有未提交的更改，Gitrail 会把它们存到这里。</span></div>
            ) : (
              <div className="recovery-list">
                {overview.autoStashes.map((stash) => {
                  const isExpanded = expandedStash === stash.hash;
                  return (
                    <article className={cn('recovery-card', 'recovery-card--stash', isExpanded && 'is-expanded')} key={stash.hash} data-stash-hash={stash.hash}>
                      <div className="recovery-card__main">
                        <div className="recovery-card__icon recovery-card__icon--stash"><Archive size={18} aria-hidden="true" /></div>
                        <div className="recovery-card__copy">
                          <div className="recovery-card__eyebrow"><code>{stash.ref}</code><span>自动储藏</span><time dateTime={stash.date || undefined}>{stash.date ? relativeTime(stash.date) : ''}</time></div>
                          <h3>{stash.message}</h3>
                          <small>{stash.author || '—'} · <code>{stash.hash.slice(0, 7)}</code>{stash.linkedBackupRef ? ' · 关联备份 ' + stash.linkedBackupRef.slice('refs/gitrail/backups/'.length) : ''}</small>
                        </div>
                        <div className="recovery-card__actions">
                          <button type="button" className="btn btn--primary btn--small" onClick={() => { void applyStash(stash, true); }} disabled={busy || Boolean(repo.operation)} title="恢复更改并从储藏列表移除">{pending === 'pop:' + stash.hash ? <LoaderCircle size={14} className="spin" /> : <Undo2 size={14} />}恢复并移除</button>
                          <button type="button" className="btn btn--secondary btn--small" onClick={() => { void applyStash(stash, false); }} disabled={busy || Boolean(repo.operation)} title="应用后保留这条储藏">{pending === 'apply:' + stash.hash ? <LoaderCircle size={14} className="spin" /> : null}仅应用</button>
                          <button type="button" className="btn btn--ghost btn--small recovery-toggle" onClick={() => { setExpandedStash(isExpanded ? null : stash.hash); setDetailNonce((value) => value + 1); }} aria-expanded={isExpanded}>{isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}详情</button>
                          <button type="button" className="btn btn--ghost btn--small recovery-delete" onClick={() => removeStash(stash)} disabled={busy} aria-label={'删除自动储藏 ' + stash.ref}><Trash2 size={14} />删除</button>
                        </div>
                      </div>
                      {isExpanded ? (
                        <div className="recovery-card__detail">
                          {stashDetailLoading ? <div className="diff-loading"><LoaderCircle size={20} className="spin" /><span>正在读取自动储藏差异…</span></div> : stashDetailError ? <div className="form-error" role="alert"><CircleAlert size={16} /><div className="form-error__copy"><strong>{stashDetailError}</strong><button type="button" className="text-link" onClick={() => setDetailNonce((value) => value + 1)}>重试</button></div></div> : stashDetail && stashDetail.hash === stash.hash ? <DiffView patch={stashDetail.patch} truncated={stashDetail.truncated} compact emptyMessage="这条自动储藏没有文件差异。" /> : null}
                        </div>
                      ) : null}
                    </article>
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
