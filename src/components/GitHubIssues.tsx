import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import {
  ArrowLeft, ArrowRight, CircleAlert, CircleCheck, CircleDot, ExternalLink, LoaderCircle, Lock, MessageSquare,
  Pencil, Plus, RotateCcw, Send, ShieldCheck,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type {
  GitHubIssue, GitHubIssueAssignee, GitHubIssueComment, GitHubIssueDetail, GitHubIssueLabel,
  GitHubIssueListState, GitHubIssueUpdateInput, GitHubRepository,
} from '../types';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { Avatar } from './Avatar';
import { ModalShell } from './Modal';

function asIssueError(caught: unknown, fallback = '操作失败，请稍后重试。'): Error {
  if (caught instanceof Error && caught.message) return caught;
  return new Error(fallback);
}

function issueErrorHint(error: Error | null): string | null {
  const code = error instanceof ApiError ? error.code : null;
  if (!code) return null;
  if (code === 'GITHUB_AUTH_REQUIRED') return '请先连接 GitHub 账号后再试；当前草稿会保留。';
  if (code === 'GITHUB_AUTH_INVALID') return 'GitHub 凭据无效或已过期，请重新连接账号后再试；当前草稿会保留。';
  if (code === 'GITHUB_FORBIDDEN') return '当前账号缺少 Issues 读写权限：fine-grained 令牌需要目标仓库的 Issues 读写权限，classic 令牌需要 repo 范围。草稿已保留，切换有权限的账号后可直接重试。';
  if (code === 'GITHUB_RATE_LIMITED') return 'GitHub API 配额受限，请等待重置后重试；当前草稿已保留。';
  if (code === 'GITHUB_VALIDATION') return '请按提示修改后重试；当前草稿已保留。';
  if (code === 'GITHUB_ISSUE_NOT_FOUND' || code === 'GITHUB_ISSUE_GONE' || code === 'GITHUB_REPO_NOT_FOUND') return 'Issue 可能已被删除或转移，请刷新列表后重试。';
  return null;
}

function IssueError({ error, onRetry }: { error: Error | null; onRetry?: () => void }) {
  if (!error) return null;
  const hint = issueErrorHint(error);
  return (
    <div className="form-error github-issue-error" role="alert">
      <CircleAlert size={17} aria-hidden="true" />
      <div className="form-error__copy">
        <strong>{error.message}</strong>
        {hint ? <span>{hint}</span> : null}
        {error instanceof ApiError && error.code ? <small>错误代码：{error.code}</small> : null}
        {onRetry ? <button type="button" className="text-link" onClick={onRetry}>重试</button> : null}
      </div>
    </div>
  );
}

function ExternalAnchor({ href, children, className, label }: { href: string; children: ReactNode; className?: string; label?: string }) {
  return <a className={className} href={href} target="_blank" rel="noopener noreferrer" aria-label={label}>{children}</a>;
}

function useRestoreFocus(skipRestore?: { current: boolean }) {
  const previousRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    previousRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (skipRestore?.current) return;
      const previous = previousRef.current;
      window.requestAnimationFrame(() => { if (previous?.isConnected) previous.focus(); });
    };
  }, []);
}

function relativeLuminance(red: number, green: number, blue: number): number {
  const channel = (value: number) => {
    const normalized = value / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
}

function labelColorStyle(color: string | null): { backgroundColor: string; color: string; borderColor: string } | undefined {
  if (!color || !/^[0-9a-fA-F]{6}$/.test(color)) return undefined;
  const red = parseInt(color.slice(0, 2), 16);
  const green = parseInt(color.slice(2, 4), 16);
  const blue = parseInt(color.slice(4, 6), 16);
  const background = relativeLuminance(red, green, blue);
  const darkInk = { value: '#0c1a14', luminance: relativeLuminance(12, 26, 20) };
  const lightInk = { value: '#ffffff', luminance: 1 };
  const contrast = (ink: number) => (Math.max(background, ink) + 0.05) / (Math.min(background, ink) + 0.05);
  const ink = contrast(darkInk.luminance) >= contrast(lightInk.luminance) ? darkInk : lightInk;
  return { backgroundColor: '#' + color.toLowerCase(), color: ink.value, borderColor: 'rgba(0, 0, 0, 0.16)' };
}

function toggleValue(values: string[], value: string): string[] {
  const key = value.toLowerCase();
  return values.some((item) => item.toLowerCase() === key) ? values.filter((item) => item.toLowerCase() !== key) : [...values, value];
}

function sameValues(left: string[], right: string[]): boolean {
  const a = Array.from(new Set(left.map((item) => item.toLowerCase()))).sort();
  const b = Array.from(new Set(right.map((item) => item.toLowerCase()))).sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function IssueOptionsFields({
  labels, assignees, selectedLabels, selectedAssignees, onToggleLabel, onToggleAssignee, disabled, loading, error, onRetry,
}: {
  labels: GitHubIssueLabel[];
  assignees: GitHubIssueAssignee[];
  selectedLabels: string[];
  selectedAssignees: string[];
  onToggleLabel: (name: string) => void;
  onToggleAssignee: (login: string) => void;
  disabled: boolean;
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  if (loading && labels.length === 0 && assignees.length === 0) {
    return <div className="github-issue-options-state" role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" />正在从仓库读取标签与指派人…</div>;
  }
  if (error) {
    return (
      <div className="github-form-warning" role="alert">
        <CircleAlert size={16} aria-hidden="true" />
        <span>无法读取仓库的标签与指派人：{error.message}<button type="button" className="text-link" onClick={onRetry}>重试</button></span>
      </div>
    );
  }
  return (
    <div className="github-issue-options">
      <fieldset className="github-issue-fieldset" disabled={disabled}>
        <legend>标签 <span>来自仓库标签数据 · 已选 {selectedLabels.length}</span></legend>
        {labels.length === 0 ? <p className="github-issue-empty-note">这个仓库还没有标签，可先到 GitHub 创建。</p> : (
          <div className="github-issue-choices">
            {labels.map((label) => {
              const checked = selectedLabels.some((item) => item.toLowerCase() === label.name.toLowerCase());
              return (
                <label key={label.name} className={cn('github-issue-choice', checked && 'is-selected')}>
                  <input type="checkbox" value={label.name} checked={checked} onChange={() => onToggleLabel(label.name)} />
                  <span className="github-issue-choice__label" style={labelColorStyle(label.color)}>{label.name}</span>
                </label>
              );
            })}
          </div>
        )}
      </fieldset>
      <fieldset className="github-issue-fieldset" disabled={disabled}>
        <legend>指派人 <span>来自仓库可指派成员 · 已选 {selectedAssignees.length}</span></legend>
        {assignees.length === 0 ? <p className="github-issue-empty-note">这个仓库没有可指派的成员。</p> : (
          <div className="github-issue-choices">
            {assignees.map((assignee) => {
              const checked = selectedAssignees.some((item) => item.toLowerCase() === assignee.login.toLowerCase());
              return (
                <label key={assignee.login} className={cn('github-issue-choice', checked && 'is-selected')}>
                  <input type="checkbox" value={assignee.login} checked={checked} onChange={() => onToggleAssignee(assignee.login)} />
                  <span className="github-issue-choice__person"><Avatar name={assignee.login} size={18} />{assignee.login}</span>
                </label>
              );
            })}
          </div>
        )}
      </fieldset>
    </div>
  );
}

function IssueCreateModal({
  repoPath, repository, onClose, onCreated,
}: {
  repoPath: string;
  repository: GitHubRepository;
  onClose: () => void;
  onCreated: (issue: GitHubIssueDetail) => void;
}) {
  const { toast } = useApp();
  useRestoreFocus();
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>([]);
  const [labels, setLabels] = useState<GitHubIssueLabel[]>([]);
  const [assignees, setAssignees] = useState<GitHubIssueAssignee[]>([]);
  const [optionsLoaded, setOptionsLoaded] = useState(false);
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsError, setOptionsError] = useState<Error | null>(null);
  const [optionsTick, setOptionsTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const canSubmit = !busy && title.trim().length > 0;

  useEffect(() => {
    window.requestAnimationFrame(() => titleRef.current?.focus());
  }, []);

  useEffect(() => {
    let alive = true;
    setOptionsLoading(true); setOptionsError(null);
    gitApi.githubIssueOptions(repoPath).then((result) => {
      if (!alive) return;
      setLabels(result.labels); setAssignees(result.assignees); setOptionsLoaded(true); setOptionsLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setOptionsError(asIssueError(caught)); setOptionsLoading(false);
    });
    return () => { alive = false; };
  }, [repoPath, optionsTick]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = title.trim();
    if (!trimmed) { setError(new Error('请填写 Issue 标题。')); titleRef.current?.focus(); return; }
    if (trimmed.length > 256) { setError(new Error('Issue 标题不能超过 256 个字符。')); titleRef.current?.focus(); return; }
    setBusy(true); setError(null);
    try {
      const result = await gitApi.createGitHubIssue(repoPath, { title: trimmed, body, labels: selectedLabels, assignees: selectedAssignees });
      toast('已创建 Issue #' + result.issue.number, 'success');
      onCreated(result.issue);
    } catch (caught) { setError(asIssueError(caught)); }
    finally { setBusy(false); }
  }

  return (
    <ModalShell
      title="新建 Issue"
      description={'在 ' + repository.fullName + ' 创建一个新的 Issue。'}
      icon={<CircleDot size={19} aria-hidden="true" />}
      onClose={() => { if (!busy) onClose(); }}
      size="lg"
    >
      <form className="modal-form github-issue-form" onSubmit={(event) => { void submit(event); }}>
        <div className="modal-info github-issue-permission">
          <ShieldCheck size={16} aria-hidden="true" />
          <span>创建 Issue 需要目标仓库的 Issues 读写权限（fine-grained）或 repo 范围（classic）。</span>
        </div>
        <div className="field">
          <label htmlFor="github-issue-title">标题 <span>{title.length}/256</span></label>
          <input id="github-issue-title" ref={titleRef} value={title} onChange={(event) => { setTitle(event.target.value); setError(null); }} placeholder="概括这个 Issue" maxLength={256} autoComplete="off" spellCheck={false} disabled={busy} />
        </div>
        <div className="field">
          <label htmlFor="github-issue-body">正文 <span>支持 Markdown · {body.length}/65536</span></label>
          <textarea id="github-issue-body" value={body} onChange={(event) => { setBody(event.target.value); setError(null); }} rows={7} maxLength={65536} placeholder="描述问题、复现步骤或期望的结果。" disabled={busy} />
        </div>
        <IssueOptionsFields
          labels={labels}
          assignees={assignees}
          selectedLabels={selectedLabels}
          selectedAssignees={selectedAssignees}
          onToggleLabel={(name) => { setSelectedLabels((current) => toggleValue(current, name)); setError(null); }}
          onToggleAssignee={(login) => { setSelectedAssignees((current) => toggleValue(current, login)); setError(null); }}
          disabled={busy}
          loading={optionsLoading && !optionsLoaded}
          error={optionsError}
          onRetry={() => setOptionsTick((value) => value + 1)}
        />
        <IssueError error={error} />
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary github-issue-submit" disabled={!canSubmit}>
            {busy ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
            {busy ? '正在创建…' : '创建 Issue'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

function IssueDetailModal({
  repoPath, number, repository, authenticated, onClose, onChanged, onRequestConnect,
}: {
  repoPath: string;
  number: number;
  repository: GitHubRepository;
  authenticated: boolean;
  onClose: () => void;
  onChanged: () => void;
  onRequestConnect: () => void;
}) {
  const { toast } = useApp();
  const skipRestoreRef = useRef(false);
  useRestoreFocus(skipRestoreRef);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const editToggleRef = useRef<HTMLButtonElement>(null);
  const stateToggleRef = useRef<HTMLButtonElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const commentsSeq = useRef(0);
  const [detail, setDetail] = useState<GitHubIssueDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(true);
  const [detailError, setDetailError] = useState<Error | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [comments, setComments] = useState<GitHubIssueComment[]>([]);
  const [commentsPage, setCommentsPage] = useState(1);
  const [commentsHasMore, setCommentsHasMore] = useState(false);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [commentsError, setCommentsError] = useState<Error | null>(null);
  const [commentsRetry, setCommentsRetry] = useState({ page: 1, append: false });
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [draftLabels, setDraftLabels] = useState<string[]>([]);
  const [draftAssignees, setDraftAssignees] = useState<string[]>([]);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<Error | null>(null);
  const [options, setOptions] = useState<{ labels: GitHubIssueLabel[]; assignees: GitHubIssueAssignee[] } | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState<Error | null>(null);
  const [optionsTick, setOptionsTick] = useState(0);
  const [commentDraft, setCommentDraft] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState<Error | null>(null);
  const [stateConfirm, setStateConfirm] = useState<'close' | 'reopen' | null>(null);
  const [stateBusy, setStateBusy] = useState(false);
  const [stateError, setStateError] = useState<Error | null>(null);

  useEffect(() => {
    let alive = true;
    setDetailLoading(true); setDetailError(null);
    gitApi.githubIssue(repoPath, number).then((result) => {
      if (!alive) return;
      setDetail(result.issue); setDetailLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setDetailError(asIssueError(caught)); setDetailLoading(false);
    });
    return () => { alive = false; };
  }, [repoPath, number, detailTick]);

  useEffect(() => {
    if (detailLoading || !detail) return;
    window.requestAnimationFrame(() => headingRef.current?.focus());
  }, [detailLoading, detail?.number]);

  async function loadComments(targetPage: number, append: boolean) {
    const seq = ++commentsSeq.current;
    setCommentsLoading(true); setCommentsError(null); setCommentsRetry({ page: targetPage, append });
    try {
      const result = await gitApi.githubIssueComments(repoPath, number, { page: targetPage, perPage: 20 });
      if (seq !== commentsSeq.current) return;
      setComments((current) => append
        ? [...current.filter((item) => !result.comments.some((entry) => entry.id === item.id)), ...result.comments]
        : result.comments);
      setCommentsPage(result.page); setCommentsHasMore(result.hasMore);
    } catch (caught) {
      if (seq !== commentsSeq.current) return;
      setCommentsError(asIssueError(caught));
    } finally {
      if (seq === commentsSeq.current) setCommentsLoading(false);
    }
  }

  useEffect(() => {
    if (!detail || detail.number !== number) return;
    setComments([]); setCommentsPage(1); setCommentsHasMore(false); setCommentsError(null);
    void loadComments(1, false);
  }, [detail?.number, repoPath, number]);

  useEffect(() => {
    if (!editing || !authenticated) return;
    let alive = true;
    setOptionsLoading(true); setOptionsError(null);
    gitApi.githubIssueOptions(repoPath).then((result) => {
      if (!alive) return;
      setOptions({ labels: result.labels, assignees: result.assignees }); setOptionsLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setOptionsError(asIssueError(caught)); setOptionsLoading(false);
    });
    return () => { alive = false; };
  }, [editing, authenticated, repoPath, optionsTick]);

  useEffect(() => {
    if (!editing) return;
    window.requestAnimationFrame(() => titleInputRef.current?.focus());
  }, [editing]);

  useEffect(() => {
    if (stateConfirm) window.requestAnimationFrame(() => confirmCancelRef.current?.focus());
  }, [stateConfirm]);

  const labelOptions = useMemo(() => {
    const map = new Map<string, GitHubIssueLabel>();
    for (const label of options?.labels ?? []) map.set(label.name.toLowerCase(), label);
    for (const label of detail?.labels ?? []) if (!map.has(label.name.toLowerCase())) map.set(label.name.toLowerCase(), label);
    return Array.from(map.values());
  }, [options, detail]);
  const assigneeOptions = useMemo(() => {
    const map = new Map<string, GitHubIssueAssignee>();
    for (const assignee of options?.assignees ?? []) map.set(assignee.login.toLowerCase(), assignee);
    for (const assignee of detail?.assignees ?? []) if (!map.has(assignee.login.toLowerCase())) map.set(assignee.login.toLowerCase(), assignee);
    return Array.from(map.values());
  }, [options, detail]);

  const titleChanged = Boolean(detail && draftTitle.trim() !== detail.title);
  const bodyChanged = Boolean(detail && draftBody !== detail.body);
  const labelsChanged = Boolean(detail && !sameValues(draftLabels, detail.labels.map((label) => label.name)));
  const assigneesChanged = Boolean(detail && !sameValues(draftAssignees, detail.assignees.map((assignee) => assignee.login)));
  const hasChanges = titleChanged || bodyChanged || labelsChanged || assigneesChanged;
  const writing = editBusy || commentBusy || stateBusy;

  function startEditing() {
    if (!detail || editBusy) return;
    setDraftTitle(detail.title);
    setDraftBody(detail.body);
    setDraftLabels(detail.labels.map((label) => label.name));
    setDraftAssignees(detail.assignees.map((assignee) => assignee.login));
    setEditError(null);
    setStateConfirm(null); setStateError(null);
    setEditing(true);
  }

  function cancelEditing() {
    if (editBusy) return;
    setEditing(false); setEditError(null);
    window.requestAnimationFrame(() => editToggleRef.current?.focus());
  }

  async function saveEdit(event: FormEvent) {
    event.preventDefault();
    if (!detail || editBusy) return;
    const title = draftTitle.trim();
    if (!title) { setEditError(new Error('Issue 标题不能为空。')); titleInputRef.current?.focus(); return; }
    if (title.length > 256) { setEditError(new Error('Issue 标题不能超过 256 个字符。')); titleInputRef.current?.focus(); return; }
    if (draftBody.length > 65536) { setEditError(new Error('Issue 正文不能超过 65536 个字符。')); return; }
    const payload: GitHubIssueUpdateInput = {};
    if (title !== detail.title) payload.title = title;
    if (draftBody !== detail.body) payload.body = draftBody;
    if (labelsChanged) payload.labels = draftLabels;
    if (assigneesChanged) payload.assignees = draftAssignees;
    if (Object.keys(payload).length === 0) { setEditError(new Error('没有需要保存的修改。')); return; }
    setEditBusy(true); setEditError(null);
    try {
      const result = await gitApi.updateGitHubIssue(repoPath, detail.number, payload);
      setDetail(result.issue);
      setEditing(false);
      toast('已保存 Issue #' + detail.number + ' 的修改', 'success');
      onChanged();
      window.requestAnimationFrame(() => editToggleRef.current?.focus());
    } catch (caught) { setEditError(asIssueError(caught)); }
    finally { setEditBusy(false); }
  }

  async function applyStateChange() {
    if (!detail || !stateConfirm || stateBusy) return;
    const nextState = stateConfirm === 'close' ? 'closed' : 'open';
    setStateBusy(true); setStateError(null);
    try {
      const result = await gitApi.updateGitHubIssue(repoPath, detail.number, { state: nextState });
      setDetail(result.issue);
      setStateConfirm(null);
      toast(nextState === 'closed' ? '已关闭 Issue #' + detail.number : '已重新打开 Issue #' + detail.number, 'success');
      onChanged();
      window.requestAnimationFrame(() => stateToggleRef.current?.focus());
    } catch (caught) { setStateError(asIssueError(caught)); }
    finally { setStateBusy(false); }
  }

  async function submitComment(event?: FormEvent) {
    event?.preventDefault();
    if (!detail || commentBusy) return;
    if (!commentDraft.trim()) { setCommentError(new Error('评论内容不能为空。')); return; }
    if (commentDraft.length > 65536) { setCommentError(new Error('评论内容不能超过 65536 个字符。')); return; }
    setCommentBusy(true); setCommentError(null);
    try {
      const result = await gitApi.createGitHubIssueComment(repoPath, detail.number, commentDraft);
      setCommentDraft('');
      setComments((current) => current.some((item) => item.id === result.comment.id) ? current : [...current, result.comment]);
      setDetail((current) => current ? { ...current, comments: current.comments + 1 } : current);
      toast('已发表评论', 'success');
      onChanged();
    } catch (caught) { setCommentError(asIssueError(caught)); }
    finally { setCommentBusy(false); }
  }

  function handleCommentKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void submitComment();
    }
  }

  return (
    <ModalShell
      title={'Issue #' + number}
      description={repository.fullName + ' · GitHub Issue'}
      icon={<CircleDot size={19} aria-hidden="true" />}
      onClose={() => { if (!writing) onClose(); }}
      size="xl"
    >
      {detailLoading && !detail ? (
        <div className="github-issue-loading" role="status"><LoaderCircle size={18} className="spin" aria-hidden="true" />正在读取 Issue #{number}…</div>
      ) : detailError && !detail ? (
        <div className="github-issue-detail-error">
          <IssueError error={detailError} onRetry={() => setDetailTick((value) => value + 1)} />
          <div className="modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>关闭</button>
          </div>
        </div>
      ) : detail ? (
        <div className="github-issue-detail">
          <header className="github-issue-detail__head">
            <div className="github-issue-detail__title-row">
              <h3 ref={headingRef} tabIndex={-1} className="github-issue-detail__title">{detail.title}</h3>
              <span className={cn('github-pill', detail.state === 'closed' ? 'github-pill--closed' : 'github-pill--open')}>
                {detail.state === 'closed' ? <CircleCheck size={11} aria-hidden="true" /> : <CircleDot size={11} aria-hidden="true" />}
                {detail.state === 'closed' ? '已关闭' : '开放中'}
              </span>
              {detail.locked ? <span className="github-pill github-pill--warning"><Lock size={11} aria-hidden="true" />已锁定</span> : null}
            </div>
            <div className="github-issue-detail__meta">
              <Avatar name={detail.author} size={22} />
              <span className="github-issue-detail__author">{detail.author}</span>
              <span>创建于 <time dateTime={detail.createdAt || undefined} title={absoluteTime(detail.createdAt)}>{relativeTime(detail.createdAt)}</time></span>
              <span>更新于 <time dateTime={detail.updatedAt || undefined} title={absoluteTime(detail.updatedAt)}>{relativeTime(detail.updatedAt)}</time></span>
              <ExternalAnchor className="text-link" href={detail.htmlUrl} label={'在 GitHub 查看 Issue #' + detail.number}><ExternalLink size={13} aria-hidden="true" />在 GitHub 查看</ExternalAnchor>
            </div>
          </header>
          <section className="github-issue-section" aria-label="Issue 正文">
            {detail.body ? <div className="github-issue-body">{detail.body}</div> : <p className="github-issue-empty-note">这个 Issue 没有填写正文。</p>}
          </section>
          <div className="github-issue-detail__tags">
            <div className="github-issue-tag-group">
              <span className="github-issue-tag-group__label">标签</span>
              {detail.labels.length > 0 ? detail.labels.map((label) => (
                <span key={label.name} className="github-issue-label" style={labelColorStyle(label.color)} title={label.description || undefined}>{label.name}</span>
              )) : <span className="github-issue-empty-inline">无标签</span>}
            </div>
            <div className="github-issue-tag-group">
              <span className="github-issue-tag-group__label">指派人</span>
              {detail.assignees.length > 0 ? detail.assignees.map((assignee) => (
                <span key={assignee.login} className="github-issue-assignee"><Avatar name={assignee.login} size={18} />{assignee.login}</span>
              )) : <span className="github-issue-empty-inline">未指派</span>}
            </div>
          </div>

          {!authenticated ? (
            <div className="github-issue-readonly" role="note">
              <Lock size={16} aria-hidden="true" />
              <div><strong>匿名只读访问</strong><span>连接 GitHub 账号后才能编辑 Issue、发表评论、维护标签与指派人，以及关闭或重新打开 Issue。</span></div>
              <button type="button" className="btn btn--secondary btn--small" onClick={() => { skipRestoreRef.current = true; onRequestConnect(); }}>连接 GitHub 账号</button>
            </div>
          ) : null}

          {authenticated && !editing ? (
            <div className="github-issue-actions">
              <button type="button" className="btn btn--secondary btn--small github-issue-edit" ref={editToggleRef} onClick={startEditing} disabled={Boolean(stateConfirm)}><Pencil size={14} aria-hidden="true" />编辑 Issue</button>
              <button type="button" className={cn('btn', 'btn--small', 'github-issue-state-toggle', detail.state === 'closed' ? 'btn--primary' : 'btn--secondary')} ref={stateToggleRef} onClick={() => { setStateError(null); setStateConfirm(detail.state === 'closed' ? 'reopen' : 'close'); }} disabled={Boolean(stateConfirm)}>
                {detail.state === 'closed' ? <RotateCcw size={14} aria-hidden="true" /> : <CircleCheck size={14} aria-hidden="true" />}
                {detail.state === 'closed' ? '重新打开 Issue' : '关闭 Issue'}
              </button>
            </div>
          ) : null}

          {authenticated && stateConfirm ? (
            <section className="github-issue-confirm" role="group" aria-label="确认更改 Issue 状态">
              <div className="github-issue-confirm__copy">
                <strong>{stateConfirm === 'close' ? '确认关闭 Issue #' + detail.number + '？' : '确认重新打开 Issue #' + detail.number + '？'}</strong>
                <span>{stateConfirm === 'close' ? '关闭后 Issue 会从“开放中”列表移出，之后可以在“已关闭”中重新打开。' : '重新打开后 Issue 会回到“开放中”列表。'}</span>
              </div>
              <IssueError error={stateError} />
              <div className="github-issue-confirm__actions">
                <button type="button" className="btn btn--ghost btn--small" ref={confirmCancelRef} onClick={() => { if (stateBusy) return; setStateConfirm(null); setStateError(null); window.requestAnimationFrame(() => stateToggleRef.current?.focus()); }} disabled={stateBusy}>取消</button>
                <button type="button" className={cn('btn', 'btn--small', stateConfirm === 'close' ? 'btn--danger' : 'btn--primary')} onClick={() => { void applyStateChange(); }} disabled={stateBusy}>
                  {stateBusy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : null}
                  {stateBusy ? '正在处理…' : stateConfirm === 'close' ? '确认关闭' : '确认重新打开'}
                </button>
              </div>
            </section>
          ) : null}

          {authenticated && editing ? (
            <form className="modal-form github-issue-form github-issue-edit-form" onSubmit={(event) => { void saveEdit(event); }}>
              <div className="field">
                <label htmlFor="github-issue-edit-title">标题 <span>{draftTitle.length}/256</span></label>
                <input id="github-issue-edit-title" ref={titleInputRef} value={draftTitle} onChange={(event) => { setDraftTitle(event.target.value); setEditError(null); }} maxLength={256} autoComplete="off" spellCheck={false} disabled={editBusy} aria-invalid={!draftTitle.trim() ? true : undefined} />
              </div>
              <div className="field">
                <label htmlFor="github-issue-edit-body">正文 <span>支持 Markdown · {draftBody.length}/65536</span></label>
                <textarea id="github-issue-edit-body" value={draftBody} onChange={(event) => { setDraftBody(event.target.value); setEditError(null); }} rows={7} maxLength={65536} disabled={editBusy} />
              </div>
              <IssueOptionsFields
                labels={labelOptions}
                assignees={assigneeOptions}
                selectedLabels={draftLabels}
                selectedAssignees={draftAssignees}
                onToggleLabel={(name) => { setDraftLabels((current) => toggleValue(current, name)); setEditError(null); }}
                onToggleAssignee={(login) => { setDraftAssignees((current) => toggleValue(current, login)); setEditError(null); }}
                disabled={editBusy}
                loading={optionsLoading && !options}
                error={optionsError}
                onRetry={() => setOptionsTick((value) => value + 1)}
              />
              <IssueError error={editError} />
              <div className="modal__actions">
                <button type="button" className="btn btn--ghost" onClick={cancelEditing} disabled={editBusy}>取消编辑</button>
                <button type="submit" className="btn btn--primary github-issue-edit-save" disabled={editBusy || !draftTitle.trim() || !hasChanges}>
                  {editBusy ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Pencil size={15} aria-hidden="true" />}
                  {editBusy ? '正在保存…' : '保存修改'}
                </button>
              </div>
            </form>
          ) : null}

          <section className="github-issue-comments" aria-labelledby="github-issue-comments-heading">
            <header className="github-issue-comments__head">
              <h4 id="github-issue-comments-heading"><MessageSquare size={15} aria-hidden="true" />评论 <span className="github-count">{detail.comments}</span></h4>
              {comments.length > 0 ? <span className="github-issue-comments__count">已加载 {comments.length}{detail.comments > comments.length ? ' / ' + detail.comments : ''} 条</span> : null}
            </header>
            <IssueError error={commentsError} onRetry={() => { void loadComments(commentsRetry.page, commentsRetry.append); }} />
            {comments.length === 0 && !commentsLoading && !commentsError ? <p className="github-issue-empty-note">还没有评论。</p> : null}
            {comments.length > 0 ? (
              <ol className="github-issue-comment-list">
                {comments.map((comment) => (
                  <li key={comment.id} className="github-issue-comment">
                    <div className="github-issue-comment__meta">
                      <Avatar name={comment.author} size={20} />
                      <strong>{comment.author}</strong>
                      {comment.authorAssociation === 'MEMBER' || comment.authorAssociation === 'OWNER' || comment.authorAssociation === 'COLLABORATOR' ? <span className="github-pill">维护者</span> : null}
                      <time dateTime={comment.createdAt || undefined} title={absoluteTime(comment.createdAt)}>{relativeTime(comment.createdAt)}</time>
                    </div>
                    <div className="github-issue-comment__body">{comment.body || '（空评论）'}</div>
                  </li>
                ))}
              </ol>
            ) : null}
            {commentsLoading ? <div className="github-issue-comments__loading" role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" />正在读取评论…</div> : null}
            {!commentsLoading && commentsHasMore ? (
              <button type="button" className="btn btn--secondary btn--small github-issue-comments__more" onClick={() => { void loadComments(commentsPage + 1, true); }}>加载更多评论</button>
            ) : null}
            {authenticated ? (
              <form className="github-issue-comment-form" onSubmit={(event) => { void submitComment(event); }}>
                <div className="field">
                  <label htmlFor="github-issue-comment-input">发表评论 <span>{commentDraft.length}/65536 · Ctrl + Enter 发送</span></label>
                  <textarea id="github-issue-comment-input" value={commentDraft} onChange={(event) => { setCommentDraft(event.target.value); setCommentError(null); }} onKeyDown={handleCommentKeyDown} rows={3} maxLength={65536} placeholder="写下你的评论…" disabled={commentBusy} />
                </div>
                <IssueError error={commentError} />
                <div className="github-issue-comment-form__actions">
                  <button type="submit" className="btn btn--primary btn--small github-issue-comment-submit" disabled={commentBusy || !commentDraft.trim()} aria-busy={commentBusy || undefined}>
                    {commentBusy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}
                    {commentBusy ? '正在发表…' : '发表评论'}
                  </button>
                </div>
              </form>
            ) : null}
          </section>
        </div>
      ) : null}
    </ModalShell>
  );
}

function IssueRow({ issue, onOpen }: { issue: GitHubIssue; onOpen: (number: number) => void }) {
  return (
    <article className="github-row github-row--issue" key={issue.number}>
      <span className="github-row__icon"><CircleDot size={17} aria-hidden="true" /></span>
      <div className="github-row__copy">
        <div className="github-row__title-line">
          <button type="button" className="github-row__title github-row__title--button github-issue-open" onClick={() => onOpen(issue.number)} aria-label={'查看 Issue #' + issue.number + '：' + issue.title}>{issue.title}</button>
          {issue.state === 'closed' ? <span className="github-pill github-pill--closed">已关闭</span> : null}
          <ExternalAnchor className="github-row__external" href={issue.htmlUrl} label={'在 GitHub 查看 Issue #' + issue.number}><ExternalLink size={13} aria-hidden="true" /></ExternalAnchor>
        </div>
        <div className="github-row__meta">
          <code>#{issue.number}</code>
          <span>{issue.author}</span>
          {issue.labels.slice(0, 3).map((label, index) => <span className="github-label" key={label + '-' + index}>{label}</span>)}
          <span className="github-row__comments"><MessageSquare size={11} aria-hidden="true" />{issue.comments}</span>
        </div>
      </div>
      <time className="github-row__time" dateTime={issue.updatedAt || undefined} title={'更新于 ' + absoluteTime(issue.updatedAt)}>{relativeTime(issue.updatedAt)}</time>
    </article>
  );
}

export function IssueBoard({
  repoPath, fallbackIssues, repository, authenticated, refreshToken, onChanged, onConnect,
}: {
  repoPath: string;
  fallbackIssues: GitHubIssue[];
  repository: GitHubRepository;
  authenticated: boolean;
  refreshToken: number;
  onChanged: () => void;
  onConnect: () => void;
}) {
  const PAGE_SIZE = 10;
  const [stateFilter, setStateFilter] = useState<GitHubIssueListState>('open');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<{ state: GitHubIssueListState; page: number; perPage: number; issues: GitHubIssue[]; hasMore: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<Error | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [detailNumber, setDetailNumber] = useState<number | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const succeededRef = useRef(false);
  const requestSeq = useRef(0);
  const fallbackRef = useRef(fallbackIssues);
  fallbackRef.current = fallbackIssues;

  useEffect(() => {
    const seq = ++requestSeq.current;
    setLoading(true); setListError(null);
    gitApi.githubIssues(repoPath, { state: stateFilter, page, perPage: PAGE_SIZE }).then((response) => {
      if (seq !== requestSeq.current) return;
      succeededRef.current = true;
      setResult({ state: response.state, page: response.page, perPage: response.perPage, issues: response.issues, hasMore: response.hasMore });
      setLoading(false);
    }).catch((caught) => {
      if (seq !== requestSeq.current) return;
      setLoading(false);
      // Older servers without the paginated endpoint keep the overview issues as a read-only fallback.
      if (!succeededRef.current && stateFilter === 'open' && page === 1 && fallbackRef.current.length > 0) {
        setResult(null); setListError(null);
        return;
      }
      setListError(asIssueError(caught));
    });
  }, [repoPath, stateFilter, page, retryTick, refreshToken]);

  const current = result && result.state === stateFilter && result.page === page ? result : null;
  const showFallback = !current && !succeededRef.current && !listError && stateFilter === 'open' && page === 1 && fallbackIssues.length > 0;
  const issues = current ? current.issues : showFallback ? fallbackIssues : [];
  const emptyCopy: Record<GitHubIssueListState, { title: string; note: string }> = {
    open: { title: '目前没有开放的 Issue', note: '这里会显示仓库里等待处理的议题与讨论。' },
    closed: { title: '没有已关闭的 Issue', note: '关闭后的 Issue 会出现在这里，可随时重新打开。' },
    all: { title: '这个仓库还没有 Issue', note: '新建 Issue 后会显示在这里。' },
  };

  function changeState(next: GitHubIssueListState) {
    if (next === stateFilter) return;
    setStateFilter(next); setPage(1); setResult(null); setListError(null);
  }
  function goPage(next: number) {
    if (loading || next < 1) return;
    setPage(next); setResult(null); setListError(null);
  }
  function retryList() { setListError(null); setRetryTick((value) => value + 1); }
  function handleCreated() {
    setCreateOpen(false);
    if (page !== 1) { setPage(1); setResult(null); }
    setRetryTick((value) => value + 1);
    onChanged();
  }
  function handleDetailChanged() {
    setRetryTick((value) => value + 1);
    onChanged();
  }

  return (
    <section className="paper-panel github-list-card github-issues-card" aria-labelledby="github-issues-heading">
      <header className="panel-head github-list-head github-issues-head">
        <div><span className="section-label">ISSUES</span><h2 id="github-issues-heading">议题 <span className="github-count">{issues.length}</span></h2></div>
        <div className="github-issues-head__actions">
          <div className="github-issue-tabs" role="tablist" aria-label="按状态筛选 Issue">
            {(['open', 'closed', 'all'] as const).map((value) => (
              <button key={value} type="button" role="tab" aria-selected={stateFilter === value} aria-controls="github-issues-panel" id={'github-issues-tab-' + value} className={cn('github-issue-tab', stateFilter === value && 'is-active')} onClick={() => changeState(value)}>
                {value === 'open' ? '开放中' : value === 'closed' ? '已关闭' : '全部'}
              </button>
            ))}
          </div>
          {authenticated ? (
            <button type="button" className="btn btn--primary btn--small github-issues-create" onClick={() => setCreateOpen(true)}><Plus size={14} aria-hidden="true" />新建 Issue</button>
          ) : (
            <span className="github-issue-readonly-pill"><Lock size={11} aria-hidden="true" />只读 · 连接账号后可写入</span>
          )}
        </div>
      </header>
      <div id="github-issues-panel" role="tabpanel" aria-labelledby={'github-issues-tab-' + stateFilter} aria-busy={loading || undefined}>
        {listError ? <IssueError error={listError} onRetry={retryList} /> : null}
        {loading && !current && !showFallback && !listError ? (
          <div className="github-issue-list-state" role="status"><LoaderCircle size={15} className="spin" aria-hidden="true" />正在读取 Issue 列表…</div>
        ) : null}
        {issues.length > 0 ? (
          <div className="github-rows">
            {issues.map((issue) => <IssueRow key={issue.number} issue={issue} onOpen={(value) => setDetailNumber(value)} />)}
          </div>
        ) : (!loading && !listError && !showFallback ? (
          <div className="github-list-empty">
            <span className="github-list-empty__icon"><CircleDot size={21} aria-hidden="true" /></span>
            <strong>{emptyCopy[stateFilter].title}</strong>
            <span>{emptyCopy[stateFilter].note}</span>
            <ExternalAnchor className="text-link" href={repository.htmlUrl + '/issues'}><ExternalLink size={13} aria-hidden="true" />在 GitHub 查看全部</ExternalAnchor>
          </div>
        ) : null)}
      </div>
      {current && (current.page > 1 || current.hasMore) ? (
        <nav className="github-pager" aria-label="Issue 列表分页">
          <button type="button" className="btn btn--ghost btn--small github-pager__prev" onClick={() => goPage(page - 1)} disabled={loading || page <= 1}><ArrowLeft size={13} aria-hidden="true" />上一页</button>
          <span className="github-pager__label" aria-live="polite">第 {current.page} 页</span>
          <button type="button" className="btn btn--ghost btn--small github-pager__next" onClick={() => goPage(page + 1)} disabled={loading || !current.hasMore}>下一页<ArrowRight size={13} aria-hidden="true" /></button>
        </nav>
      ) : null}
      {createOpen && authenticated ? (
        <IssueCreateModal repoPath={repoPath} repository={repository} onClose={() => setCreateOpen(false)} onCreated={handleCreated} />
      ) : null}
      {detailNumber !== null ? (
        <IssueDetailModal
          key={detailNumber}
          repoPath={repoPath}
          number={detailNumber}
          repository={repository}
          authenticated={authenticated}
          onClose={() => setDetailNumber(null)}
          onChanged={handleDetailChanged}
          onRequestConnect={() => { setDetailNumber(null); onConnect(); }}
        />
      ) : null}
    </section>
  );
}
