import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle, CheckCircle2, CircleAlert, Copy, FolderGit2, FolderOpen, GitBranch, GitFork, Info,
  LoaderCircle, Lock, Plus, RefreshCw, ShieldCheck, Trash2, Unlink,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import { PageHeader } from '../components/PageHeader';
import { ModalShell } from '../components/Modal';
import { capabilityOf } from '../lib/capabilities';
import { cn } from '../lib/format';
import { copyText } from '../lib/hooks';
import type { BranchInfo, RepoInfo, WorktreeInfo, WorktreesResponse } from '../types';

const WORKTREE_PATH_MAX = 1024;

interface CreatedHint {
  worktree: WorktreeInfo | null;
  target: string;
  branch: string;
  mode: 'new' | 'existing';
}

function basenameOf(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  return trimmed.split(/[\\/]/).filter(Boolean).pop() || value;
}

function normalizeForCompare(value: string): string {
  let text = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(text) || text.startsWith('//')) text = text.toLowerCase();
  return text;
}

function isInsidePath(parent: string, child: string): boolean {
  const root = normalizeForCompare(parent);
  const target = normalizeForCompare(child);
  return target === root || target.startsWith(root + '/');
}

function looksAbsolutePath(value: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value)) return true;
  if (value.startsWith('/')) return true;
  return value === '~' || value.startsWith('~/') || value.startsWith('~\\');
}

/**
 * Client-side mirror of the server's structural path checks. The backend
 * repeats these checks against the resolved filesystem and stays authoritative.
 */
export function validateWorktreePathDraft(value: string, existingPaths: string[]): string | null {
  const trimmed = value.trim();
  if (!trimmed) return '请输入目标路径。';
  if (trimmed.length > WORKTREE_PATH_MAX) return '目标路径过长，请选择更短的路径（最多 1024 个字符）。';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '目标路径包含无效字符。';
  if (trimmed.startsWith('~') && !(trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\'))) {
    return '不支持 ~用户名 形式，请使用完整绝对路径。';
  }
  if (!looksAbsolutePath(trimmed)) return '请输入绝对路径，例如 D:\\projects\\feature 或 ~/projects/feature。';
  if (!trimmed.startsWith('~')) {
    const cleaned = trimmed.replace(/[\\/]+$/, '');
    for (const existing of existingPaths) {
      if (existing && isInsidePath(existing, cleaned)) {
        return '新工作树不能放在现有仓库或工作树内部，请选择它们外部的路径。';
      }
    }
  }
  return null;
}

function branchDraftProblem(name: string): string | null {
  const value = name.trim();
  if (!value) return '请输入新分支名称。';
  if (value.length > 150) return '分支名称过长（最多 150 个字符）。';
  if (/\s/.test(value)) return '分支名称不能包含空格。';
  if (value.startsWith('-')) return '分支名称不能以 - 开头。';
  if (value === 'HEAD' || value === '@') return 'HEAD 不能作为分支名称。';
  if (value.includes('..') || value.includes('@{') || value.includes('//') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) {
    return '分支名称包含 Git 不允许的片段，请使用例如 feature/reader-mode 的名称。';
  }
  return null;
}

function Spinner() {
  return <LoaderCircle size={15} className="spin" aria-hidden="true" />;
}

function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="form-error" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <div className="form-error__copy"><strong>{message}</strong></div>
    </div>
  );
}

function FieldProblem({ id, message }: { id: string; message: string }) {
  return (
    <p id={id} className="worktree-field-error" role="alert">
      <CircleAlert size={13} aria-hidden="true" /><span>{message}</span>
    </p>
  );
}

function WorktreeCreateModal({
  repo, branches, worktrees, writeBlockedReason, onClose, onCreated,
}: {
  repo: RepoInfo;
  branches: BranchInfo[];
  worktrees: WorktreeInfo[];
  writeBlockedReason: string | null;
  onClose: () => void;
  onCreated: (worktree: WorktreeInfo | null, meta: { target: string; branch: string; mode: 'new' | 'existing' }) => void;
}) {
  const inUse = new Set(worktrees.map((item) => item.branch).filter((value): value is string => Boolean(value)));
  const available = branches.filter((branch) => !inUse.has(branch.name));
  const hasAvailable = available.length > 0;
  const existingPaths = [repo.path, ...worktrees.map((item) => item.path)];
  const currentName = repo.detached ? 'HEAD' : (repo.branch || 'main');
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [branchName, setBranchName] = useState('');
  const [startPoint, setStartPoint] = useState('HEAD');
  const [existingBranch, setExistingBranch] = useState(available[0]?.name || '');
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [pathError, setPathError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFormError(null);
    const pathProblem = validateWorktreePathDraft(target, existingPaths);
    setPathError(pathProblem);
    let branchProblem: string | null = null;
    let chosenBranch = '';
    if (mode === 'new') {
      branchProblem = branchDraftProblem(branchName);
      chosenBranch = branchName.trim();
    } else if (!existingBranch || inUse.has(existingBranch)) {
      branchProblem = '请选择一个尚未在任何工作树中检出的本地分支。';
    } else {
      chosenBranch = existingBranch;
    }
    setBranchError(branchProblem);
    if (pathProblem || branchProblem) return;
    if (writeBlockedReason) { setFormError(writeBlockedReason); return; }
    setBusy(true);
    try {
      const result = await gitApi.createWorktree(repo.path, {
        target: target.trim(),
        mode,
        branch: chosenBranch,
        ...(mode === 'new' ? { startPoint } : {}),
      });
      onCreated(result.worktree, { target: target.trim(), branch: result.branch || chosenBranch, mode: result.mode || mode });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '创建工作树失败，请稍后重试。';
      setFormError(message);
      if (caught instanceof ApiError && (caught.code === 'INVALID_WORKTREE_PATH' || caught.code === 'WORKTREE_PATH_EXISTS' || caught.code === 'WORKTREE_PATH_INSIDE_REPO')) setPathError(message);
      if (caught instanceof ApiError && (caught.code === 'INVALID_BRANCH_NAME' || caught.code === 'BRANCH_EXISTS' || caught.code === 'WORKTREE_BRANCH_IN_USE')) setBranchError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell
      title="新建工作树"
      description="为一个分支准备独立的工作目录，同时保留当前窗口所在的仓库。"
      onClose={() => { if (!busy) onClose(); }}
      icon={<GitFork size={19} aria-hidden="true" />}
      size="md"
    >
      <form className="modal-form" noValidate onSubmit={(event) => { void submit(event); }}>
        <fieldset className="rollback-modes worktree-mode-options" disabled={busy}>
          <legend>分支方式</legend>
          <label className={cn('rollback-option', mode === 'new' && 'is-selected')}>
            <input
              id="worktree-mode-new"
              type="radio"
              name="worktree-mode"
              value="new"
              checked={mode === 'new'}
              onChange={() => { setMode('new'); setBranchError(null); setFormError(null); }}
              disabled={busy}
            />
            <span className="rollback-option__control" aria-hidden="true" />
            <span className="rollback-option__copy">
              <span className="rollback-option__title">新建分支</span>
              <small>从当前 HEAD 或某个本地分支创建一个新分支，并在新工作树中检出。</small>
            </span>
          </label>
          <label className={cn('rollback-option', mode === 'existing' && 'is-selected', !hasAvailable && 'worktree-option--disabled')}>
            <input
              id="worktree-mode-existing"
              type="radio"
              name="worktree-mode"
              value="existing"
              checked={mode === 'existing'}
              onChange={() => { setMode('existing'); setBranchError(null); setFormError(null); if (!existingBranch && available[0]) setExistingBranch(available[0].name); }}
              disabled={busy || !hasAvailable}
            />
            <span className="rollback-option__control" aria-hidden="true" />
            <span className="rollback-option__copy">
              <span className="rollback-option__title">使用已有本地分支 <em>{available.length} 个可用</em></span>
              <small>{hasAvailable ? '把一条尚未在任何工作树中检出的本地分支放到新工作树里。' : '所有本地分支都已在工作树中检出，请先新建分支。'}</small>
            </span>
          </label>
        </fieldset>

        {mode === 'new' ? (
          <>
            <div className="field">
              <label htmlFor="worktree-branch-name">新分支名称</label>
              <input
                id="worktree-branch-name"
                value={branchName}
                onChange={(event) => { setBranchName(event.target.value); setBranchError(null); setFormError(null); }}
                placeholder="例如 feature/reader-mode"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-invalid={Boolean(branchError)}
                aria-describedby={branchError ? 'worktree-branch-error' : undefined}
              />
              {branchError ? <FieldProblem id="worktree-branch-error" message={branchError} /> : <small>不能包含空格；推荐使用 <code>feature/…</code> 或 <code>fix/…</code> 前缀。</small>}
            </div>
            <div className="field">
              <label htmlFor="worktree-start-point">起点</label>
              <select id="worktree-start-point" value={startPoint} onChange={(event) => setStartPoint(event.target.value)} disabled={busy}>
                <option value="HEAD">当前 HEAD（{currentName}{repo.head ? ' · ' + repo.head.short : ''}）</option>
                {branches.map((branch) => <option key={branch.name} value={branch.name}>{branch.name}</option>)}
              </select>
              <small>新分支从所选起点创建，不会移动起点分支或其提交。</small>
            </div>
          </>
        ) : (
          <div className="field">
            <label htmlFor="worktree-existing-branch">本地分支</label>
            <select
              id="worktree-existing-branch"
              value={existingBranch}
              onChange={(event) => { setExistingBranch(event.target.value); setBranchError(null); setFormError(null); }}
              disabled={busy || !hasAvailable}
              aria-invalid={Boolean(branchError)}
              aria-describedby={branchError ? 'worktree-branch-error' : undefined}
            >
              {branches.length === 0 ? <option value="">没有本地分支</option> : null}
              {branches.map((branch) => {
                const used = inUse.has(branch.name);
                return <option key={branch.name} value={branch.name} disabled={used}>{branch.name}{used ? '（已在工作树中检出）' : ''}</option>;
              })}
            </select>
            {branchError ? <FieldProblem id="worktree-branch-error" message={branchError} /> : <small>已在任何工作树中检出的分支（包括当前分支）不能重复检出。</small>}
          </div>
        )}

        <div className="field">
          <label htmlFor="worktree-target-path">目标路径 <span>必须是尚不存在的绝对路径</span></label>
          <input
            id="worktree-target-path"
            value={target}
            onChange={(event) => { setTarget(event.target.value); setPathError(null); setFormError(null); }}
            placeholder="例如 D:\projects\我的项目 功能分支"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            aria-invalid={Boolean(pathError)}
            aria-describedby={pathError ? 'worktree-target-error' : 'worktree-target-hint'}
          />
          {pathError ? <FieldProblem id="worktree-target-error" message={pathError} /> : (
            <small id="worktree-target-hint">支持空格与中文，支持 <code>~</code> 展开到用户目录；不存在的上级目录会一并创建。<strong>新工作树不会自动切换当前窗口。</strong></small>
          )}
        </div>

        {writeBlockedReason ? (
          <div className="inline-warning"><AlertTriangle size={16} aria-hidden="true" /><span>{writeBlockedReason}</span></div>
        ) : (
          <div className="modal-info"><Info size={16} aria-hidden="true" /><span>创建只会写入新工作树目录和 Git 工作树记录；当前窗口的分支、暂存区与工作文件不会改变。</span></div>
        )}
        <FormError message={formError} />

        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={busy || Boolean(writeBlockedReason)} title={writeBlockedReason || '创建工作树'}>
            {busy ? <Spinner /> : <Plus size={15} aria-hidden="true" />}{busy ? '创建中…' : '创建工作树'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

function WorktreeCreatedDialog({
  repo, created, onClose, onOpen,
}: {
  repo: RepoInfo;
  created: CreatedHint;
  onClose: () => void;
  onOpen: (path: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const item = created.worktree;
  const targetPath = item?.path || created.target;
  const branch = item?.branch || created.branch;
  const currentLabel = repo.detached ? 'HEAD' : (repo.branch || 'main');
  return (
    <ModalShell
      title="工作树已创建"
      description="新工作树已经就绪。Gitrail 不会自动切换当前窗口所在的仓库。"
      onClose={() => { if (!busy) onClose(); }}
      icon={<GitFork size={19} aria-hidden="true" />}
      size="md"
    >
      <div className="modal-form">
        <div className="worktree-hint-card">
          <div className="worktree-hint-card__row"><span>新工作树</span><code>{targetPath}</code></div>
          <div className="worktree-hint-card__row"><span>分支</span><strong><GitBranch size={14} aria-hidden="true" />{branch}{created.mode === 'new' ? '（新建）' : '（已有分支）'}</strong></div>
          {item?.short ? <div className="worktree-hint-card__row"><span>HEAD</span><code title={item.head || undefined}>{item.short}</code></div> : null}
        </div>
        <div className="modal-info">
          <Info size={16} aria-hidden="true" />
          <span>当前窗口仍停留在 <strong>{repo.name}</strong>（{currentLabel}），当前仓库的分支、暂存区与工作文件都没有改变。要在这个新工作树里继续工作，可以点击“打开工作树”。</span>
        </div>
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={() => { setBusy(true); void onOpen(targetPath).finally(() => setBusy(false)); }} disabled={busy}>
            {busy ? <Spinner /> : <FolderOpen size={15} aria-hidden="true" />}{busy ? '正在打开…' : '打开工作树'}
          </button>
          <button type="button" className="btn btn--primary" onClick={onClose} disabled={busy}>留在当前仓库</button>
        </div>
      </div>
    </ModalShell>
  );
}

function WorktreeStateSummary({ worktree }: { worktree: WorktreeInfo }) {
  if (!worktree.exists) {
    return (
      <div className="worktree-card__state">
        <span className="chip worktree-chip--missing"><Unlink size={12} aria-hidden="true" />目录缺失</span>
        <small>{worktree.locked ? '目录缺失且已锁定，需先在终端执行 git worktree unlock 才能清理记录。' : '可通过“清理失效记录”移除这条记录，分支不会被删除。'}</small>
      </div>
    );
  }
  if (worktree.bare) {
    return <div className="worktree-card__state"><span className="chip chip--plain">裸仓库</span><small>裸仓库没有可读取的工作区状态。</small></div>;
  }
  if (worktree.statusError || worktree.dirty === null) {
    return (
      <div className="worktree-card__state">
        <span className="chip worktree-chip--warn"><AlertTriangle size={12} aria-hidden="true" />无法读取状态</span>
        <small>无法确认工作区是否干净；移除前需要明确确认。</small>
      </div>
    );
  }
  if (!worktree.dirty) {
    return (
      <div className="worktree-card__state">
        <span className="chip worktree-chip--clean"><CheckCircle2 size={12} aria-hidden="true" />工作区干净</span>
      </div>
    );
  }
  const counts = worktree.counts;
  return (
    <div className="worktree-card__state">
      <span className="chip worktree-chip--dirty"><AlertTriangle size={12} aria-hidden="true" />有未提交的更改</span>
      <div className="worktree-dirty-counts" aria-label="更改统计">
        {counts && counts.staged > 0 ? <span><strong>{counts.staged}</strong> 已暂存</span> : null}
        {counts && counts.unstaged > 0 ? <span><strong>{counts.unstaged}</strong> 未暂存</span> : null}
        {counts && counts.untracked > 0 ? <span><strong>{counts.untracked}</strong> 未跟踪</span> : null}
        {counts && counts.conflicted > 0 ? <span className="is-danger"><strong>{counts.conflicted}</strong> 冲突</span> : null}
      </div>
    </div>
  );
}

export function WorktreesPage() {
  const app = useApp();
  const { repo, version, refresh, toast, confirm, switchRepo, navigate } = app;
  const [data, setData] = useState<WorktreesResponse | null>(null);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);
  const [created, setCreated] = useState<CreatedHint | null>(null);
  const loadedPathRef = useRef<string | null>(null);
  const writeCap = capabilityOf(repo, 'write');
  const createBlockedReason = !writeCap.enabled
    ? (writeCap.reason || '当前仓库不可写，无法创建工作树。')
    : repo.empty
      ? '仓库还没有提交，请先在“变更”页完成第一次提交，再创建工作树。'
      : null;
  const currentName = repo.detached ? 'HEAD' : (repo.branch || 'main');

  useEffect(() => {
    let alive = true;
    if (loadedPathRef.current !== repo.path) {
      loadedPathRef.current = repo.path;
      setData(null);
      setBranches([]);
      setCreateOpen(false);
      setCreated(null);
    }
    setLoading(true);
    setLoadError(null);
    Promise.all([gitApi.worktrees(repo.path), gitApi.branches(repo.path)])
      .then(([worktrees, branchResult]) => {
        if (!alive) return;
        setData(worktrees);
        setBranches(branchResult.local);
        setLoading(false);
      })
      .catch((caught) => {
        if (!alive) return;
        setLoadError(caught instanceof Error ? caught.message : '读取工作树失败，请稍后重试。');
        setLoading(false);
      });
    return () => { alive = false; };
  }, [repo.path, version, tick]);

  function handleCreated(worktree: WorktreeInfo | null, meta: { target: string; branch: string; mode: 'new' | 'existing' }) {
    setCreateOpen(false);
    setCreated({ worktree, ...meta });
    toast('已创建工作树 ' + (worktree?.name || basenameOf(meta.target)), 'success');
    void refresh();
  }

  function openWorktree(worktree: WorktreeInfo) {
    if (worktree.isCurrent) return;
    confirm({
      title: '打开工作树 ' + worktree.name + '？',
      description: 'Gitrail 会把当前窗口切换到该工作树对应的仓库。当前仓库的未提交更改会保留在原处，不会丢失。',
      details: (
        <div className="worktree-confirm-details">
          <code>{worktree.path}</code>
          <span>分支 {worktree.branch || '分离 HEAD'} · HEAD {worktree.short || '—'}</span>
        </div>
      ),
      confirmLabel: '打开此工作树',
      action: async () => {
        await switchRepo(worktree.path);
        navigate('worktrees');
      },
    });
  }

  function removeWorktree(worktree: WorktreeInfo) {
    const unknownState = worktree.exists && !worktree.bare && (worktree.statusError || worktree.dirty === null);
    const needsForce = Boolean(worktree.locked || worktree.dirty || unknownState);
    const risks: string[] = [];
    if (unknownState) risks.push('无法确认工作区是否干净');
    else if (worktree.dirty) risks.push('有 ' + (worktree.counts?.changed ?? 0) + ' 个未提交的更改（含未跟踪文件）');
    if (worktree.locked) risks.push('已锁定' + (worktree.lockReason ? '：' + worktree.lockReason : ''));
    confirm({
      title: (needsForce ? '强制移除工作树 ' : '移除工作树 ') + worktree.name + '？',
      description: needsForce
        ? '这个工作树包含需要明确确认的状态。强制移除会删除工作树目录，其中未提交的更改和未跟踪文件将无法找回；分支及其已提交历史会保留。'
        : '将删除这个工作树的工作目录以及 Git 的工作树记录。分支及其提交历史会保留，不会被删除。',
      details: (
        <div className="worktree-confirm-details">
          <code>{worktree.path}</code>
          <span>分支 {worktree.branch || '分离 HEAD'} · HEAD {worktree.short || '—'}</span>
          {risks.length > 0 ? (
            <ul className="worktree-risk-list" aria-label="强制移除风险">
              {risks.map((item) => <li key={item}><AlertTriangle size={14} aria-hidden="true" /><span>{item}</span></li>)}
            </ul>
          ) : null}
          <p className="confirm-note">当前窗口所在的仓库不会被切换，也不会失去任何提交。</p>
        </div>
      ),
      tone: 'danger',
      confirmLabel: needsForce ? '强制移除工作树' : '移除工作树',
      action: async () => {
        await gitApi.removeWorktree(repo.path, worktree.path, needsForce);
        toast('已移除工作树 ' + worktree.name, 'info');
        await refresh();
      },
    });
  }

  function pruneWorktrees() {
    const count = data?.prunableCount ?? 0;
    if (!count) return;
    const prunable = (data?.worktrees ?? []).filter((item) => !item.isMain && !item.locked && (item.prunable || (!item.exists && !item.bare)));
    confirm({
      title: '清理失效的工作树记录？',
      description: '将清理 ' + count + ' 条目录已缺失的工作树记录。不会删除任何目录或分支；已锁定或目录仍存在的记录不受影响。',
      details: prunable.length > 0 ? (
        <ul className="worktree-prune-list">
          {prunable.map((item) => (
            <li key={item.path}>
              <Unlink size={14} aria-hidden="true" />
              <span><code>{item.path}</code><small>分支 {item.branch || '分离 HEAD'} · HEAD {item.short || '—'}</small></span>
            </li>
          ))}
        </ul>
      ) : null,
      confirmLabel: '清理失效记录',
      action: async () => {
        const result = await gitApi.pruneWorktrees(repo.path);
        toast(result.pruned.length > 0 ? '已清理 ' + result.pruned.length + ' 条失效记录' : '没有可清理的失效记录', 'info');
        await refresh();
      },
    });
  }

  const worktrees = [...(data?.worktrees ?? [])].sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
  const linkedCount = worktrees.filter((item) => !item.isMain).length;
  const dirtyCount = worktrees.filter((item) => item.dirty === true).length;
  return (
    <div className="page worktrees-page">
      <PageHeader
        title="工作树"
        description="当前窗口置顶。主工作区和当前工作树均受保护。"
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={15} className={loading ? 'spin' : ''} aria-hidden="true" />刷新
          </button>
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={pruneWorktrees}
            disabled={loading || !data || data.prunableCount === 0 || !writeCap.enabled}
            title={!writeCap.enabled ? (writeCap.reason || '当前仓库不可写，无法清理失效记录。') : !data || data.prunableCount === 0 ? '没有目录已缺失且未锁定的工作树记录' : '清理 ' + data.prunableCount + ' 条失效记录'}
          >
            <Unlink size={15} aria-hidden="true" />清理失效记录
            {data && data.prunableCount > 0 ? <span className="worktree-action-count">{data.prunableCount}</span> : null}
          </button>
          <button
            type="button"
            className="btn btn--primary btn--small"
            onClick={() => setCreateOpen(true)}
            disabled={Boolean(createBlockedReason) || loading || !data}
            title={createBlockedReason || '创建工作树'}
          >
            <Plus size={15} aria-hidden="true" />新建工作树
          </button>
        </>}
      />

      {loading && !data ? (
        <div className="worktrees-skeleton" role="status" aria-label="正在加载工作树">
          <span className="skeleton" /><span className="skeleton" /><span className="skeleton" />
        </div>
      ) : loadError && !data ? (
        <div className="state-block state-block--error" role="alert">
          <CircleAlert size={26} aria-hidden="true" />
          <strong>无法读取工作树</strong>
          <span>{loadError}</span>
          <button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button>
        </div>
      ) : data ? (
        <>
          <div className="worktree-summary" role="group" aria-label="工作树摘要">
            <div>
              <span className="worktree-summary__icon"><GitFork size={18} aria-hidden="true" /></span>
              <span><small>全部工作树</small><strong>{worktrees.length}</strong></span>
            </div>
            <div>
              <span className="worktree-summary__icon"><FolderGit2 size={18} aria-hidden="true" /></span>
              <span><small>关联工作树</small><strong>{linkedCount}</strong></span>
            </div>
            <div>
              <span className="worktree-summary__icon worktree-summary__icon--warn"><AlertTriangle size={18} aria-hidden="true" /></span>
              <span><small>有未提交更改</small><strong>{dirtyCount}</strong></span>
            </div>
            <div className="worktree-summary__current">
              <span className="status-dot status-dot--light" aria-hidden="true" />
              <span>当前窗口 <strong>{repo.name}</strong> · {currentName}{repo.head ? ' · ' + repo.head.short : ''}</span>
            </div>
          </div>

          <section aria-labelledby="worktrees-heading">
            <div className="section-heading section-heading--row">
              <div><h2 id="worktrees-heading">工作树<span>{worktrees.length}</span></h2></div>
              <p>创建和清理工作树不会自动切换当前窗口。</p>
            </div>
            {worktrees.length === 0 ? (
              <div className="state-block"><GitFork size={26} aria-hidden="true" /><strong>还没有工作树</strong><span>点击页头的“新建工作树”，为一个分支准备独立的工作目录。</span></div>
            ) : (
              <div className="worktree-grid">
                {worktrees.map((worktree, index) => {
                  const titleId = 'worktree-title-' + index;
                  const removable = !worktree.isMain && !worktree.isCurrent && worktree.exists;
                  return (
                    <article
                      key={worktree.path}
                      className={cn('worktree-card', worktree.isMain && 'worktree-card--main', worktree.isCurrent && 'worktree-card--current', !worktree.exists && 'worktree-card--missing')}
                      data-worktree-path={worktree.path}
                      data-worktree-main={worktree.isMain ? 'true' : undefined}
                      aria-labelledby={titleId}
                    >
                      <header className="worktree-card__head">
                        <span className="worktree-card__icon" aria-hidden="true">{worktree.isMain ? <ShieldCheck size={18} /> : <FolderGit2 size={18} />}</span>
                        <div className="worktree-card__title">
                          <h3 id={titleId} title={worktree.name}>{worktree.name}</h3>
                          <div className="worktree-card__chips">
                            {worktree.isMain ? <span className="chip chip--merged"><ShieldCheck size={12} aria-hidden="true" />主工作区</span> : null}
                            {worktree.isCurrent ? <span className="chip chip--current"><span className="status-dot status-dot--light" aria-hidden="true" />当前窗口</span> : null}
                            {worktree.locked ? <span className="chip worktree-chip--locked"><Lock size={12} aria-hidden="true" />已锁定</span> : null}
                            {!worktree.exists ? <span className="chip worktree-chip--missing"><Unlink size={12} aria-hidden="true" />目录缺失</span> : null}
                            {worktree.detached ? <span className="chip chip--open">分离 HEAD</span> : null}
                            {worktree.bare ? <span className="chip chip--plain">裸仓库</span> : null}
                          </div>
                        </div>
                      </header>

                      <div className="worktree-card__path">
                        <div><span>路径</span>
                          <button type="button" className="text-link" aria-label={'复制路径 ' + worktree.name} onClick={async () => {
                            const copied = await copyText(worktree.path);
                            toast(copied ? '已复制工作树路径' : '无法复制，请选择下方路径手动复制。', copied ? 'success' : 'error');
                          }}><Copy size={14} />复制路径</button>
                        </div>
                        <code title={worktree.path} dir="auto">{worktree.path}</code>
                      </div>

                      <dl className="worktree-card__meta">
                        <div>
                          <dt><GitBranch size={13} aria-hidden="true" />分支</dt>
                          <dd>{worktree.branch ? <strong>{worktree.branch}</strong> : <span className="worktree-muted">{worktree.detached ? '分离 HEAD' : '—'}</span>}</dd>
                        </div>
                        <div>
                          <dt><GitFork size={13} aria-hidden="true" />HEAD</dt>
                          <dd>{worktree.head ? <code title={worktree.head}>{worktree.short}</code> : <span className="worktree-muted">尚无提交</span>}</dd>
                        </div>
                      </dl>

                      {worktree.locked && worktree.lockReason ? (
                        <p className="worktree-lock-reason"><Lock size={13} aria-hidden="true" /><span>锁定原因：{worktree.lockReason}</span></p>
                      ) : null}

                      <WorktreeStateSummary worktree={worktree} />

                      <footer className="worktree-card__actions">
                        {worktree.isMain ? (
                          <span className="worktree-card__note worktree-card__note--protected"><ShieldCheck size={14} aria-hidden="true" />主工作区不可移除</span>
                        ) : null}
                        {worktree.isCurrent && !worktree.isMain ? (
                          <span className="worktree-card__note"><ShieldCheck size={14} aria-hidden="true" />当前窗口正在使用</span>
                        ) : null}
                        {!worktree.isMain && worktree.exists && !worktree.isCurrent ? (
                          <button type="button" className="btn btn--secondary btn--small" onClick={() => openWorktree(worktree)} aria-label={'打开工作树 ' + worktree.name}>
                            <FolderOpen size={14} aria-hidden="true" />打开
                          </button>
                        ) : null}
                        {!worktree.isMain && !worktree.exists && !worktree.locked ? (
                          <button type="button" className="btn btn--secondary btn--small" onClick={pruneWorktrees} aria-label={'清理失效记录 ' + worktree.name} disabled={loading || !writeCap.enabled} title={writeCap.reason || '清理失效记录'}>
                            <Unlink size={14} aria-hidden="true" />清理记录
                          </button>
                        ) : null}
                        {removable ? (
                          <button
                            type="button"
                            className="btn btn--danger btn--small"
                            onClick={() => removeWorktree(worktree)}
                            aria-label={'移除工作树 ' + worktree.name}
                            disabled={!writeCap.enabled}
                            title={writeCap.reason || '移除工作树 ' + worktree.name}
                          >
                            <Trash2 size={14} aria-hidden="true" />移除
                          </button>
                        ) : null}
                      </footer>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      ) : null}

      {createOpen && data ? (
        <WorktreeCreateModal
          repo={repo}
          branches={branches}
          worktrees={worktrees}
          writeBlockedReason={createBlockedReason}
          onClose={() => setCreateOpen(false)}
          onCreated={handleCreated}
        />
      ) : null}

      {created ? (
        <WorktreeCreatedDialog
          repo={repo}
          created={created}
          onClose={() => setCreated(null)}
          onOpen={async (path) => {
            await switchRepo(path);
            setCreated(null);
            navigate('worktrees');
          }}
        />
      ) : null}
    </div>
  );
}
