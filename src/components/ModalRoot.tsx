import { useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, ArrowRight, CircleAlert, LoaderCircle, RotateCcw, ShieldCheck, Undo2 } from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp, type ConfirmOptions, type ModalSpec } from '../context/AppContext';
import type { CommitTarget } from '../types';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { ModalShell } from './Modal';
import { BlameModal, FileHistoryModal } from './FileViews';
import { RebaseModal, RebaseRecoveryModal } from './RebaseModal';
import { ForcePushModal } from './ForcePushModal';
import { BisectModal } from './BisectModal';



function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error('操作失败，请稍后重试。');
}

function ErrorCallout({ error, onResolve }: { error: Error | null; onResolve?: () => void }) {
  if (!error) return null;
  const conflict = error instanceof ApiError && error.code === 'CONFLICT';
  return (
    <div className="form-error" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <div className="form-error__copy">
        <strong>{error.message}</strong>
        {conflict ? <span>冲突现场已经保留，解决冲突文件并暂存后，再回来继续操作。</span> : null}
        {conflict && onResolve ? <button type="button" className="text-link" onClick={onResolve}>前往变更页解决 <ArrowRight size={13} /></button> : null}
      </div>
    </div>
  );
}

function Spinner() { return <LoaderCircle size={15} className="spin" aria-hidden="true" />; }

function ConfirmModal({ options, onClose }: { options: ConfirmOptions; onClose: () => void }) {
  const { refresh, closeModal, navigate } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  async function handleConfirm() {
    setBusy(true);
    setError(null);
    try {
      await options.action();
      closeModal();
    } catch (caught) {
      setError(asError(caught));
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const danger = options.tone === 'danger';
  const confirmLabel = options.confirmLabel || '确认操作';
  return (
    <ModalShell
      title={options.title}
      description={options.description}
      onClose={() => { if (!busy) onClose(); }}
      size="sm"
      tone={danger ? 'danger' : 'default'}
      icon={danger ? <AlertTriangle size={19} /> : undefined}
    >
      <div className="modal-form">
        {options.details ? <div className="confirm-details">{options.details}</div> : null}
        <ErrorCallout error={error} onResolve={() => { closeModal(); navigate('changes'); }} />
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>{options.cancelLabel || '取消'}</button>
          <button type="button" className={cn('btn', danger ? 'btn--danger' : 'btn--primary')} onClick={() => { void handleConfirm(); }} disabled={busy}>
            {busy ? <Spinner /> : null}{busy ? '处理中…' : confirmLabel}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}

function RollbackModal({ target, onClose }: { target: CommitTarget; onClose: () => void }) {
  const app = useApp();
  const { repo, refresh, toast, setRollbackReceipt, viewCommit, closeModal } = app;
  const [mode, setMode] = useState<'soft' | 'mixed' | 'hard'>('mixed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const atHead = repo.head?.hash === target.hash;
  const rollbackCap = capabilityOf(repo, 'rollback');
  const [openedAt] = useState(() => ({ path: repo.path, head: repo.head?.hash, branch: repo.branch }));
  const changed = openedAt.path !== repo.path || openedAt.head !== repo.head?.hash || openedAt.branch !== repo.branch;
  const blocked = app.stale || changed || !rollbackCap.enabled || atHead;
  const modes: Array<{ value: 'soft' | 'mixed' | 'hard'; title: string; description: string; tag?: string }> = [
    { value: 'mixed', title: '保留更改到工作区', description: '移动当前分支指针，把目标之后的变化留作未暂存文件，推荐先检查再重新提交。', tag: '推荐' },
    { value: 'soft', title: '仅移动分支指针', description: '目标版本之后的更改会完整保留在暂存区，适合想重新整理提交的情况。' },
    { value: 'hard', title: '彻底回退到该版本', description: '工作区与暂存区都会回到目标版本；当前未提交的更改会先自动存入储藏，避免丢失。' },
  ];
  async function handleRollback() {
    if (busy || blocked) return;
    setBusy(true);
    setError(null);
    try {
      const result = await gitApi.rollback(repo.path, target.hash, mode, {
        expectedHead: openedAt.head ?? null, expectedBranch: openedAt.branch,
      });
      const { ok: _ok, ...receipt } = result;
      setRollbackReceipt(receipt);
      if (receipt.metadataPersisted === false) toast(receipt.metadataWarning || '回退已成功，但恢复元数据未能保存；请保留提示条并用“撤销回退”处理。', 'error');
      else toast('已回退到 ' + receipt.newShort, 'success');
      await refresh();
      closeModal();
      viewCommit(receipt.newHead);
    } catch (caught) {
      setError(asError(caught));
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const label = mode === 'hard' ? '彻底回退' : '回退到此版本';
  return (
    <ModalShell
      title="回退到历史版本"
      description="把当前分支移回这个提交。回退前会先为当前位置创建安全备份。"
      onClose={() => { if (!busy) onClose(); }}
      size="md"
      icon={<RotateCcw size={19} />}
    >
      <div className="modal-form">
        <div className="rollback-target">
          <div className="rollback-target__top">
            <span className="eyebrow">TARGET COMMIT</span>
            <code>{target.short}</code>
            {target.date ? <span>{relativeTime(target.date)}</span> : null}
          </div>
          <strong>{target.subject}</strong>
          {target.date ? <small title={absoluteTime(target.date)}>{absoluteTime(target.date)}</small> : null}
        </div>
        <div className="rollback-path">
          <span>当前 {(repo.detached ? 'HEAD' : repo.branch) || 'HEAD'} · <code>{repo.head?.short || '—'}</code></span>
          <ArrowRight size={15} aria-hidden="true" />
          <span className="rollback-path__target">目标版本 · <code>{target.short}</code></span>
        </div>
        <fieldset className="rollback-modes" disabled={busy}>
          <legend>选择回退方式</legend>
          {modes.map((item) => (
            <label key={item.value} className={cn('rollback-option', mode === item.value && 'is-selected', item.value === 'hard' && 'rollback-option--danger')}>
              <input type="radio" name="rollback-mode" value={item.value} checked={mode === item.value} onChange={() => setMode(item.value)} />
              <span className="rollback-option__control" aria-hidden="true" />
              <span className="rollback-option__copy">
                <span className="rollback-option__title">{item.title}{item.tag ? <em>{item.tag}</em> : null}</span>
                <small>{item.description}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {mode === 'hard' && repo.counts.changed > 0 ? (
          <div className="inline-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>当前有 {repo.counts.changed} 个未提交更改，回退前会自动存入一条新的储藏记录。</span>
          </div>
        ) : null}
        {blocked ? (
          <div className="inline-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{changed || app.stale ? '仓库状态已变化或无法核实。请关闭后刷新并重新选择回退目标。' : atHead ? '这里已经是当前版本，无需回退。' : rollbackCap.reason || '当前状态下不能回退。'}</span>
          </div>
        ) : (
          <div className="modal-info"><ShieldCheck size={16} aria-hidden="true" /><span>当前 HEAD 会先保存为内部安全引用。回退成功后，页面顶部会出现一键“撤销回退”。</span></div>
        )}
        <ErrorCallout error={error} />
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className={cn('btn', mode === 'hard' ? 'btn--danger' : 'btn--primary')} onClick={() => { void handleRollback(); }} disabled={busy || blocked}>
            {busy ? <Spinner /> : <RotateCcw size={15} />}{busy ? '回退中…' : label}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}

function BranchCreateModal({ startPoint, startLabel, initialName, onClose }: { startPoint?: string; startLabel?: string; initialName?: string; onClose: () => void }) {
  const { repo, refresh, toast, closeModal } = useApp();
  const [name, setName] = useState(initialName || '');
  const [checkout, setCheckout] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const createBranchCap = capabilityOf(repo, 'createBranch');
  const blocked = !createBranchCap.enabled;
  const displayStart = startLabel || (startPoint && startPoint !== 'HEAD' ? startPoint.slice(0, 7) : '当前 HEAD');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (blocked) return;
    if (!name.trim()) { setError(new Error('请输入分支名称。')); return; }
    setBusy(true); setError(null);
    try {
      await gitApi.createBranch(repo.path, name.trim(), startPoint || 'HEAD', checkout);
      toast(checkout ? '已创建并切换到分支 ' + name.trim() : '已创建分支 ' + name.trim(), 'success');
      await refresh();
      closeModal();
    } catch (caught) { setError(asError(caught)); }
    finally { setBusy(false); }
  }
  return (
    <ModalShell title="新建分支" description={'从 ' + displayStart + ' 开始，创建一条独立的演进航线。'} onClose={() => { if (!busy) onClose(); }} icon={<GitBranchIcon />}>
      <form className="modal-form" onSubmit={(event) => { void submit(event); }}>
        <div className="field">
          <label htmlFor="new-branch-name">分支名称</label>
          <input id="new-branch-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 feature/reader-mode" autoComplete="off" disabled={busy || blocked} />
          <small>不能包含空格。推荐使用 <code>feature/…</code> 或 <code>fix/…</code> 前缀。</small>
        </div>
        <label className="checkbox-row">
          <input type="checkbox" checked={checkout} onChange={(event) => setCheckout(event.target.checked)} disabled={busy || blocked} />
          <span><strong>创建后立即切换到此分支</strong><small>切换时未提交的更改如果会被覆盖，Git 会自动阻止并提示。</small></span>
        </label>
        {blocked ? <div className="inline-warning"><AlertTriangle size={16} /><span>{createBranchCap.reason || '当前状态下不能创建分支。'}</span></div> : null}
        <ErrorCallout error={error} />
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={busy || blocked || !name.trim()} title={createBranchCap.reason || '创建分支'}>{busy ? <Spinner /> : null}{busy ? '创建中…' : '创建分支'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function GitBranchIcon() {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="7" r="2.5"/><path d="M6 7.5v9"/><path d="M18 9.5c0 4-4.5 4-9.5 5"/></svg>;
}

function TagCreateModal({ target, targetLabel, initialName, onClose }: { target?: string; targetLabel?: string; initialName?: string; onClose: () => void }) {
  const { repo, refresh, toast, closeModal } = useApp();
  const [name, setName] = useState(initialName || '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const targetValue = target || repo.head?.hash || 'HEAD';
  const targetSub = targetLabel || repo.head?.short || '当前 HEAD';
  const createTagCap = capabilityOf(repo, 'createTag');
  const noTarget = repo.empty && !target;
  const empty = noTarget || !createTagCap.enabled;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (empty) return;
    if (!name.trim()) { setError(new Error('请输入标签名称。')); return; }
    setBusy(true); setError(null);
    try {
      await gitApi.createTag(repo.path, { name: name.trim(), target: targetValue, message: message.trim() });
      toast('已创建标签 ' + name.trim(), 'success');
      await refresh();
      closeModal();
    } catch (caught) { setError(asError(caught)); }
    finally { setBusy(false); }
  }
  return (
    <ModalShell title="创建标签" description="为值得记住的版本钉下一枚书签。" onClose={() => { if (!busy) onClose(); }}>
      <form className="modal-form" onSubmit={(event) => { void submit(event); }}>
        <div className="field">
          <label htmlFor="new-tag-name">标签名称</label>
          <input id="new-tag-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 v1.0.0" autoComplete="off" disabled={busy || empty} />
        </div>
        <div className="field">
          <span className="field__label">目标提交</span>
          <div className="target-field"><code>{targetSub}</code><span>当前指向的版本</span></div>
        </div>
        <div className="field">
          <label htmlFor="new-tag-message">附注信息 <span>可选</span></label>
          <textarea id="new-tag-message" rows={3} value={message} onChange={(event) => setMessage(event.target.value)} placeholder="写下这个版本的意义。留空则创建轻量标签。" disabled={busy || empty} />
          <small>填写附注会创建带说明的 annotated tag（附注标签）；留空则是 lightweight tag（轻量标签）。</small>
        </div>
        {empty ? <div className="inline-warning"><AlertTriangle size={16} /><span>{noTarget ? '这个仓库还没有提交，先在“变更”页完成第一次提交再打标签吧。' : createTagCap.reason || '当前状态下不能创建标签。'}</span></div> : null}
        <ErrorCallout error={error} />
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={busy || empty || !name.trim()} title={createTagCap.reason || '创建标签'}>{busy ? <Spinner /> : null}{busy ? '创建中…' : '创建标签'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function StashCreateModal({ onClose }: { onClose: () => void }) {
  const { repo, refresh, toast, closeModal } = useApp();
  const [message, setMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const stashCap = capabilityOf(repo, 'stash');
  const nothing = !stashCap.enabled;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (nothing) return;
    setBusy(true); setError(null);
    try {
      await gitApi.createStash(repo.path, { message: message.trim(), includeUntracked });
      toast('已储藏当前更改', 'success');
      await refresh();
      closeModal();
    } catch (caught) { setError(asError(caught)); }
    finally { setBusy(false); }
  }
  return (
    <ModalShell title="储藏当前更改" description="把尚未完成的工作暂存到一旁，让工作区回到干净状态。" onClose={() => { if (!busy) onClose(); }} icon={<StashIcon />}>
      <form className="modal-form" onSubmit={(event) => { void submit(event); }}>
        <div className="field">
          <label htmlFor="stash-message">储藏说明 <span>可选</span></label>
          <input id="stash-message" autoFocus value={message} onChange={(event) => setMessage(event.target.value)} placeholder="例如：尝试新的导出布局，尚未完成" disabled={busy || nothing} />
        </div>
        <label className="checkbox-row">
          <input type="checkbox" checked={includeUntracked} onChange={(event) => setIncludeUntracked(event.target.checked)} disabled={busy || nothing} />
          <span><strong>包含未跟踪文件</strong><small>新建但还没被 Git 跟踪的文件也会一起收进储藏。</small></span>
        </label>
        {nothing ? <div className="inline-warning"><AlertTriangle size={16} /><span>{stashCap.reason || '当前工作区没有可储藏的更改。'}</span></div> : <div className="modal-info"><ShieldCheck size={16} /><span>储藏会记录已暂存和未暂存的改动，之后可以随时应用或恢复。</span></div>}
        <ErrorCallout error={error} />
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={busy || nothing} title={stashCap.reason || '储藏更改'}>{busy ? <Spinner /> : <Undo2 size={15} />}{busy ? '储藏中…' : '储藏更改'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function StashIcon() {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16v4H4z"/><path d="M6 11v8h12v-8"/><path d="M10 15h4"/></svg>;
}

function RenameBranchModal({ oldName, onClose }: { oldName: string; onClose: () => void }) {
  const { repo, refresh, toast, closeModal } = useApp();
  const [name, setName] = useState(oldName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const writeCap = capabilityOf(repo, 'write');
  const blocked = !writeCap.enabled;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (blocked) return;
    if (!name.trim() || name.trim() === oldName) { setError(new Error(name.trim() === oldName ? '新名称与原名称相同。' : '请输入新的分支名称。')); return; }
    setBusy(true); setError(null);
    try {
      await gitApi.renameBranch(repo.path, oldName, name.trim());
      toast('分支已重命名为 ' + name.trim(), 'success');
      await refresh();
      closeModal();
    } catch (caught) { setError(asError(caught)); }
    finally { setBusy(false); }
  }
  return (
    <ModalShell title="重命名分支" description={'将 ' + oldName + ' 改为一个更清晰的名字。'} onClose={() => { if (!busy) onClose(); }} icon={<GitBranchIcon />}>
      <form className="modal-form" onSubmit={(event) => { void submit(event); }}>
        <div className="field"><label htmlFor="rename-branch">新的分支名称</label><input id="rename-branch" autoFocus value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" disabled={busy || blocked} /></div>
        {blocked ? <div className="inline-warning"><AlertTriangle size={16} /><span>{writeCap.reason || '当前状态下不能重命名分支。'}</span></div> : null}
        <ErrorCallout error={error} />
        <div className="modal__actions"><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="submit" className="btn btn--primary" disabled={busy || blocked || !name.trim() || name.trim() === oldName} title={writeCap.reason || '重命名分支'}>{busy ? <Spinner /> : null}{busy ? '重命名中…' : '重命名分支'}</button></div>
      </form>
    </ModalShell>
  );
}

export function ModalRoot({ modal, onClose }: { modal: ModalSpec | null; onClose: () => void }) {
  if (!modal) return null;
  if (modal.type === 'confirm') return <ConfirmModal options={modal} onClose={onClose} />;
  if (modal.type === 'rebase') return <RebaseModal base={modal.base} startHash={modal.startHash} onClose={onClose} />;
  if (modal.type === 'rebase-complete') return <RebaseRecoveryModal completion={modal.completion} onClose={onClose} />;
  if (modal.type === 'bisect') return <BisectModal onClose={onClose} />;
  if (modal.type === 'rollback') return <RollbackModal target={modal.target} onClose={onClose} />;
  if (modal.type === 'branch-create') return <BranchCreateModal startPoint={modal.startPoint} startLabel={modal.startLabel} initialName={modal.initialName} onClose={onClose} />;
  if (modal.type === 'tag-create') return <TagCreateModal target={modal.target} targetLabel={modal.targetLabel} initialName={modal.initialName} onClose={onClose} />;
  if (modal.type === 'stash-create') return <StashCreateModal onClose={onClose} />;
  if (modal.type === 'rename-branch') return <RenameBranchModal oldName={modal.oldName} onClose={onClose} />;
  if (modal.type === 'file-history') return <FileHistoryModal file={modal.file} rev={modal.rev} revLabel={modal.revLabel} all={modal.all} onClose={onClose} />;
  if (modal.type === 'blame') return <BlameModal file={modal.file} rev={modal.rev} revLabel={modal.revLabel} onClose={onClose} />;
  if (modal.type === 'force-push') return <ForcePushModal onClose={onClose} />;
  return null;
}
