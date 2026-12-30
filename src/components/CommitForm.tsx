import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, CircleAlert, GitBranch, GitCommitHorizontal, LoaderCircle, ShieldAlert, TriangleAlert, UserRound, X } from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import { capabilityOf } from '../lib/capabilities';
import { clearSubmittedDraft, loadCommitDraft, saveCommitDraft, type CommitDraft, type DraftText } from '../lib/commitDraft';
import { trapTabKey } from '../lib/focus';
import { cn } from '../lib/format';
import { describeSigningConfig } from '../lib/signing';
import type { SigningConfig } from '../types';

interface Props {
  stagedCount: number;
  conflicts: number;
  blocked: boolean;
  statusError: boolean;
  drawer: boolean;
  open: boolean;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
}

const empty: DraftText = { title: '', description: '' };
function messageOf(text: DraftText) {
  return text.title.trim() + (text.description.trim() ? '\n\n' + text.description.trim() : '');
}

// This component is keyed by the worktree, ref and HEAD. Its input state never
// invalidates the file list or a large patch, and no mode is restored from storage.
export function CommitForm({ stagedCount, conflicts, blocked, statusError, drawer, open, onClose, onBusy }: Props) {
  const { repo, historyVersion, refresh, navigate, toast, openSettings, stale, refreshingRepo } = useApp();
  const [snapshot, setSnapshot] = useState(() => loadCommitDraft(repo));
  const [undo, setUndo] = useState<CommitDraft | null>(null);
  const [amend, setAmend] = useState(false);
  const [original, setOriginal] = useState<DraftText | null>(null);
  const [edited, setEdited] = useState<DraftText | null>(null);
  const [sourceError, setSourceError] = useState(false);
  const [sourceTick, setSourceTick] = useState(0);
  const [signing, setSigning] = useState<SigningConfig | null>(null);
  const [signingError, setSigningError] = useState('');
  const [signChecked, setSignChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const alive = useRef(true);
  const submitting = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const head = repo.head?.hash ?? null;
  const branch = repo.detached ? '分离 HEAD · ' + repo.head?.short : (repo.branch || 'HEAD');
  const conflict = snapshot.draft && snapshot.draft.headHash !== head ? snapshot.draft : null;
  const text = amend ? edited ?? original ?? empty : conflict ? empty : snapshot.draft ?? empty;
  const signView = signing && describeSigningConfig(signing);
  const cap = capabilityOf(repo, amend ? 'amend' : 'commit');
  const message = amend && !edited ? '' : messageOf(text);
  const writeCap = capabilityOf(repo, 'write');
  const reason = busy || refreshingRepo ? '正在核实仓库状态…'
    : stale || statusError ? '仓库状态未更新，请刷新后重试。'
    : !writeCap.enabled ? writeCap.reason || '当前仓库不可写。'
    : blocked ? '正在核实仓库状态…'
    : !signing && !signingError ? '正在读取签名配置…'
    : uncertain ? '请先核对时间线，确认上次提交结果。'
    : conflict ? '请先处理基于旧版本的草稿。'
    : conflicts ? '请先解决文件冲突。'
    : !cap.enabled ? cap.reason || '当前无法提交。'
    : amend && !original ? (sourceError ? '请重试读取原提交。' : '正在读取原提交…')
    : (!amend || edited) && !text.title.trim() ? '请填写提交标题。'
    : message.length > 8000 ? '提交说明不能超过 8000 个字符。'
    : !stagedCount && (!amend || !edited) ? '请先暂存要提交的更改。'
    : !stagedCount && original && message === messageOf(original) ? '提交说明没有变化，无需修补。'
    : null;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 6000);
    return () => window.clearTimeout(timer);
  }, [undo]);
  useEffect(() => {
    if (!drawer || !open) return;
    const previous = document.activeElement;
    const frame = requestAnimationFrame(() => {
      const focus = panel.current?.querySelector<HTMLElement>('#commit-title:enabled, .commit-draft-warning button, .amend-source button');
      (focus || panel.current)?.focus({ preventScroll: true });
    });
    function onKeyDown(event: KeyboardEvent) {
      if (document.querySelector('dialog[open], .palette, .dropdown-menu') || event.defaultPrevented) return;
      if (event.key === 'Tab') trapTabKey(event, panel.current);
      if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    }
    document.addEventListener('keydown', onKeyDown);
    document.body.classList.add('has-commit-drawer');
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      document.body.classList.remove('has-commit-drawer');
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [drawer, open, onClose]);
  useEffect(() => {
    let active = true;
    gitApi.signingConfig(repo.path).then(({ signing }) => {
      if (!active) return;
      setSigning(signing);
      setSigningError('');
    }).catch((caught) => {
      if (!active) return;
      setSigning(null);
      setSigningError(caught instanceof Error ? caught.message : '读取签名配置失败');
    });
    return () => { active = false; };
  }, [repo.path, historyVersion]);
  useEffect(() => {
    setSignChecked(Boolean(signing?.available && signing.defaultSign));
  }, [signing?.available, signing?.defaultSign]);
  useEffect(() => {
    if (!amend || !head) return;
    const controller = new AbortController();
    setSourceError(false);
    gitApi.commit(repo.path, head, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.hash !== head) { setSourceError(true); return; }
      setOriginal({ title: result.subject, description: result.body || '' });
    }).catch(() => { if (!controller.signal.aborted) setSourceError(true); });
    return () => controller.abort();
  }, [repo.path, head, amend, sourceTick]);

  function change(next: DraftText) {
    setError('');
    setUndo(null);
    if (amend) setEdited(next);
    else setSnapshot(saveCommitDraft(repo, next));
  }
  function clearDraft() {
    setUndo(snapshot.draft);
    setSnapshot(saveCommitDraft(repo, null));
    setError('');
  }
  function toggleAmend(checked: boolean) {
    setAmend(checked);
    setEdited(null);
    setOriginal(null);
    setSourceError(false);
    setError('');
    setUndo(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || reason || (drawer && !open)) return;
    submitting.current = true;
    setBusy(true);
    onBusy(true);
    setError('');
    const sign = signing?.available ? signChecked : undefined;
    try {
      const result = await gitApi.commitChanges(repo.path, message, amend, sign, { expectedHead: head, expectedBranch: repo.branch });
      if (result?.ok !== true || typeof result.hash !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(result.hash)) {
        throw new ApiError('未收到完整提交结果。', 0, 'COMMIT_UNCONFIRMED', null);
      }
      if (!amend) {
        const next = clearSubmittedDraft(repo, snapshot);
        if (alive.current) setSnapshot(next);
      }
      if (alive.current) toast((amend ? '已修补' : '已创建') + (sign ? '签名' : '') + '提交 ' + result.short + ' · 写入 ' + branch, 'success');
      const updated = await refresh();
      if (alive.current && updated?.path === repo.path) navigate('timeline');
    } catch (caught) {
      const unknown = caught instanceof ApiError && (caught.code === 'NETWORK_ERROR' || caught.code === 'COMMIT_UNCONFIRMED' || caught.status >= 500);
      setUncertain(unknown);
      setError(unknown ? '提交结果尚未确认。请先核对时间线，避免重复提交。' : caught instanceof Error ? caught.message : '提交失败');
      if (unknown || (caught instanceof ApiError && caught.code === 'COMMIT_TARGET_CHANGED')) await refresh();
    } finally {
      submitting.current = false;
      setBusy(false);
      onBusy(false);
    }
  }
  const inDrawer = drawer && open;
  return (
    <aside ref={panel} className={cn('paper-panel commit-panel', inDrawer && 'is-open')} tabIndex={-1}
      role={inDrawer ? 'dialog' : undefined} aria-modal={inDrawer || undefined} aria-label="准备提交">
      <div className="commit-panel__head">
        <h2>准备提交</h2>
        {!amend && !conflict && snapshot.draft && !snapshot.memoryOnly && (
          <span className="commit-draft-status" title="仅保存在当前标签页会话">已存草稿</span>
        )}
        {inDrawer && <button type="button" className="icon-btn" aria-label="关闭提交面板" onClick={onClose}><X size={18} /></button>}
      </div>
      <form className="commit-form" onSubmit={submit} onKeyDown={(event) => {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        if (!event.nativeEvent.isComposing && !event.repeat && !reason) event.currentTarget.requestSubmit();
      }}>
        <div className="commit-fields">
          <div className={cn('commit-staged-summary', stagedCount > 0 && 'has-files')}>
            <CheckCircle2 size={18} />
            <div><strong>{stagedCount} 个文件已暂存</strong>
              <small>{stagedCount ? '仅提交已暂存的改动' : '先将要提交的改动加入暂存区'}</small>
            </div>
          </div>
          {repo.operation && <div className="inline-warning"><TriangleAlert size={16} /><span>{repo.operation.label}。解决冲突后可在页面顶部继续。</span></div>}
          {snapshot.memoryOnly && <div className="inline-warning" role="status">浏览器存储不可用，草稿仅在当前页面保留。刷新前请复制文字。</div>}
          {conflict ? (
            <div className="commit-draft-warning" role="alert">
              <strong>这里有一份基于旧版本的提交草稿</strong>
              <p>{conflict.headHash?.slice(0, 7) || '首次提交前'} → {repo.head?.short || '空分支'}</p>
              <blockquote>{conflict.title || conflict.description}</blockquote>
              <div className="commit-draft-warning__actions">
                <button type="button" className="text-link" onClick={() => change(conflict)}>继续编辑</button>
                <button type="button" className="text-link text-link--danger" onClick={clearDraft}>丢弃草稿</button>
              </div>
            </div>
          ) : (
            <>
              {amend && <div className="amend-source">
                <strong>修补 {repo.head?.short} · 将改写提交历史</strong>
                {sourceError ? <button type="button" className="text-link" onClick={() => setSourceTick((tick) => tick + 1)}>重新读取原提交</button> : !original ? <span>正在读取原提交…</span> : <>
                  {!edited && <div className="amend-original"><strong>{original.title}</strong>{original.description && <p>{original.description}</p>}</div>}
                  <label className="checkbox-row"><input type="checkbox" checked={Boolean(edited)} onChange={(event) => setEdited(event.target.checked ? original : null)} disabled={busy} />编辑修补说明</label>
                  {!edited && <small>沿用原标题和正文，仅写入已暂存的改动。</small>}
                </>}
              </div>}
              {(!amend || edited) && <>
                <div className="field">
                  <div className="commit-field-head">
                    <label htmlFor="commit-title">提交标题 <span>必填</span></label>
                    {!amend && snapshot.draft && <button type="button" className="text-link" disabled={busy} onClick={clearDraft}>清空草稿</button>}
                    {undo && <button type="button" className="text-link" disabled={busy} onClick={() => { if (undo.headHash === head) change(undo); else { setSnapshot(saveCommitDraft(repo, undo, undo.headHash)); setUndo(null); } }}>撤销清空</button>}
                  </div>
                  <input id="commit-title" value={text.title} onChange={(event) => change({ title: event.target.value, description: text.description })} placeholder="简要描述这次改动" maxLength={amend ? undefined : 120} disabled={busy} autoComplete="off" required />
                </div>
                <div className="field">
                  <label htmlFor="commit-description">详细描述 <span>可选</span></label>
                  <textarea id="commit-description" rows={3} value={text.description} onChange={(event) => change({ title: text.title, description: event.target.value })} placeholder="补充改动的原因或影响" disabled={busy} />
                </div>
              </>}
              <label className="checkbox-row commit-amend">
                <input type="checkbox" checked={amend} onChange={(event) => toggleAmend(event.target.checked)} disabled={busy || repo.empty || !capabilityOf(repo, 'amend').enabled} />
                <span>修补上一次提交</span>
              </label>
            </>
          )}
          {signing?.available && signView ? (
            <label className="checkbox-row commit-signing__option" htmlFor="commit-sign" title={signView.title}>
              <input id="commit-sign" type="checkbox" checked={signChecked} onChange={(event) => setSignChecked(event.target.checked)} disabled={busy} aria-describedby="commit-signing-hint" />
              <span><strong>{signView.toggleLabel}</strong><small id="commit-signing-hint">{signView.detail}</small></span>
            </label>
          ) : signView ? (
            <details className="commit-signing commit-signing--note" data-signing-state="unavailable">
              <summary><ShieldAlert size={15} aria-hidden="true" />{signView.title}</summary>
              <small>{signView.detail}</small>
            </details>
          ) : (
            <div className="commit-signing" role="status" data-signing-state={signingError ? 'error' : 'loading'}>
              <ShieldAlert size={15} aria-hidden="true" />
              <span>{signingError || '正在读取签名配置…'}</span>
            </div>
          )}
          <div className="commit-author">
            <UserRound size={15} aria-hidden="true" />
            <span title={repo.user.email}>{repo.user.name && repo.user.email ? repo.user.name : '未设置 Git 身份'}</span>
            <button type="button" className="text-link" disabled={busy} onClick={openSettings}>身份设置</button>
          </div>
        </div>
        <footer className="commit-footer">
          {error && <div role="alert" className="form-error form-error--inline"><CircleAlert size={16} /><div className="form-error__copy"><strong>{error}</strong></div></div>}
          {uncertain && <button type="button" className="text-link" onClick={() => navigate('timeline')}>核对时间线</button>}
          {!error && reason && !busy && <div className="commit-reason" id="commit-reason">{reason}</div>}
          <div className="commit-target"><GitBranch size={14} /><strong title={branch}>{branch}</strong><span>仅写入本地</span></div>
          <button type="submit" className="btn btn--primary commit-submit" disabled={Boolean(reason)} title={reason || undefined}
            aria-describedby={!error && reason && !busy ? 'commit-reason' : undefined} aria-keyshortcuts="Control+Enter Meta+Enter">
            {busy ? <LoaderCircle className="spin" size={16} /> : <GitCommitHorizontal size={17} />}
            <span>{busy ? '正在提交…' : amend ? '修补 ' + repo.head?.short : '提交到 ' + branch}</span>
            <span className="commit-shortcut" aria-hidden="true">Ctrl ↵</span>
          </button>
        </footer>
      </form>
    </aside>
  );
}
