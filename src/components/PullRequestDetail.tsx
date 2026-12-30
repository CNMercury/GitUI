import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ArrowLeft, ArrowRight, CheckCircle2, CircleAlert, CircleDot, ExternalLink, FileCode2, GitCommitHorizontal,
  GitPullRequest, LoaderCircle, MessageSquare, RefreshCw, RotateCcw, Send,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type {
  GitHubDiffSide, GitHubPullRequestCommit, GitHubPullRequestDetailResponse, GitHubPullRequestFile,
  GitHubPullRequestMergeReadiness, GitHubPullRequestReview, GitHubReviewEvent, GitHubReviewThread,
} from '../types';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { parsePatch } from '../lib/diff';
import { Avatar } from './Avatar';
import { PullRequestLifecycle } from './PullRequestLifecycle';
import { PullRequestChecksPanel, usePullRequestChecks } from './PullRequestChecks';


type PullTab = 'overview' | 'files' | 'commits' | 'checks' | 'threads';
type InlineTarget = { file: string; line: number; side: GitHubDiffSide };

const REVIEW_EVENT_OPTIONS: Array<{ value: GitHubReviewEvent; label: string }> = [
  { value: 'COMMENT', label: '评论' },
  { value: 'APPROVE', label: '批准' },
  { value: 'REQUEST_CHANGES', label: '请求修改' },
];

const REVIEW_STATE_LABELS: Record<string, string> = {
  APPROVED: '已批准', CHANGES_REQUESTED: '请求修改', COMMENTED: '已评论', DISMISSED: '已驳回', PENDING: '待提交',
};

const FILE_STATUS_LABELS: Record<string, string> = {
  added: '新增', removed: '删除', modified: '修改', renamed: '重命名', copied: '复制', changed: '变更', unchanged: '未变',
};

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

function reviewStateTone(state: string): string {
  if (state === 'APPROVED') return 'is-approved';
  if (state === 'CHANGES_REQUESTED') return 'is-changes';
  if (state === 'DISMISSED' || state === 'PENDING') return 'is-dismissed';
  return 'is-commented';
}

function threadKey(thread: GitHubReviewThread, index: number): string {
  const root = thread.comments.find((comment) => comment.inReplyToId === null && comment.id !== null);
  return thread.id || 'rest-' + String(root?.id ?? thread.comments[0]?.id ?? index);
}

function threadRootCommentId(thread: GitHubReviewThread): number | null {
  const root = thread.comments.find((comment) => comment.inReplyToId === null && comment.id !== null);
  return root?.id ?? thread.comments[0]?.id ?? null;
}

function threadStatus(thread: GitHubReviewThread): { label: string; tone: string } {
  if (thread.resolved === true) return { label: '已解决', tone: 'is-resolved' };
  if (thread.resolved === false) return { label: '未解决', tone: 'is-open' };
  return { label: '状态需登录', tone: 'is-unknown' };
}

function MetaTime({ value, prefix }: { value: string | null; prefix?: string }) {
  return <time dateTime={value || undefined} title={absoluteTime(value)}>{prefix}{relativeTime(value)}</time>;
}

function LoadMore({ label, busy, error, onClick }: { label: string; busy: boolean; error?: string | null; onClick: () => void }) {
  return (
    <div className="github-pr-more">
      {error ? <div className="form-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
      <button type="button" className="btn btn--secondary btn--small" onClick={onClick} disabled={busy}>
        {busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}{busy ? '正在加载…' : label}
      </button>
    </div>
  );
}

function ConversationComposer({ repoPath, number, onDone }: { repoPath: string; number: number; onDone: () => void }) {
  const { toast } = useApp();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSubmit = !busy && body.trim().length > 0;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true); setError(null);
    try {
      await gitApi.createGitHubPullRequestComment(repoPath, number, body);
      toast('已发表评论', 'success');
      setBody('');
      onDone();
    } catch (caught) { setError(errorText(caught, '发表评论失败，请稍后重试。')); }
    finally { setBusy(false); }
  }
  return (
    <form className="github-pr-composer" onSubmit={(event) => { void submit(event); }}>
      <label htmlFor="github-pr-comment-body">发表评论</label>
      <textarea id="github-pr-comment-body" aria-label="发表评论" value={body} onChange={(event) => { setBody(event.target.value); setError(null); }} rows={3} maxLength={65536} placeholder="写下你的想法，支持多行文本…" disabled={busy} />
      {error ? <div className="form-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
      <div className="github-pr-composer__actions">
        <button type="submit" className="btn btn--primary btn--small" disabled={!canSubmit}>{busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}{busy ? '正在发送…' : '发表评论'}</button>
      </div>
    </form>
  );
}

function ReviewForm({ repoPath, number, onDone }: { repoPath: string; number: number; onDone: () => void }) {
  const { toast } = useApp();
  const [event, setEvent] = useState<GitHubReviewEvent>('COMMENT');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSubmit = !busy && body.trim().length > 0;
  async function submit(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (!canSubmit) return;
    setBusy(true); setError(null);
    try {
      await gitApi.createGitHubReview(repoPath, number, { event, body });
      const label = REVIEW_EVENT_OPTIONS.find((entry) => entry.value === event)?.label || event;
      toast('已提交审查：' + label, 'success');
      setBody('');
      onDone();
    } catch (caught) { setError(errorText(caught, '提交审查失败，请稍后重试。')); }
    finally { setBusy(false); }
  }
  return (
    <form className="github-pr-review-form" onSubmit={(formEvent) => { void submit(formEvent); }}>
      <div className="github-pr-review-form__head"><MessageSquare size={15} aria-hidden="true" /><strong>提交审查</strong></div>
      <div className="github-pr-review-form__row">
        <div className="field">
          <label htmlFor="github-pr-review-event">审查结论</label>
          <select id="github-pr-review-event" aria-label="审查结论" value={event} onChange={(changeEvent) => { setEvent(changeEvent.target.value as GitHubReviewEvent); setError(null); }} disabled={busy}>
            {REVIEW_EVENT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </div>
        <div className="field github-pr-review-form__body">
          <label htmlFor="github-pr-review-body">审查说明 <span>批准与请求修改时必须填写</span></label>
          <textarea id="github-pr-review-body" aria-label="审查说明" value={body} onChange={(changeEvent) => { setBody(changeEvent.target.value); setError(null); }} rows={3} maxLength={65536} placeholder="说明你的审查结论。针对具体代码行的意见，请到「文件」标签点击行尾的评论按钮。" disabled={busy} />
        </div>
      </div>
      {error ? <div className="form-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
      <div className="github-pr-composer__actions">
        <button type="submit" className="btn btn--primary btn--small" disabled={!canSubmit}>{busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}{busy ? '正在提交…' : '提交审查'}</button>
      </div>
    </form>
  );
}

function InlineComposer({ repoPath, number, filePath, line, side, commitId, onCancel, onDone }: {
  repoPath: string; number: number; filePath: string; line: number; side: GitHubDiffSide; commitId: string; onCancel: () => void; onDone: () => void;
}) {
  const { toast } = useApp();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSubmit = !busy && body.trim().length > 0;
  async function send() {
    if (!canSubmit) return;
    setBusy(true); setError(null);
    try {
      await gitApi.createGitHubReviewComment(repoPath, number, { body, commitId: commitId || undefined, filePath, line, side });
      toast('已添加行内评论', 'success');
      onDone();
    } catch (caught) { setError(errorText(caught, '提交行内评论失败，请稍后重试。')); }
    finally { setBusy(false); }
  }
  return (
    <div className="github-pr-inline-composer">
      <div className="github-pr-inline-composer__head">
        <MessageSquare size={13} aria-hidden="true" />
        <span><code>{filePath}</code> 第 {line} 行 · {side === 'LEFT' ? '删除前（LEFT）' : '新增后（RIGHT）'}</span>
      </div>
      <textarea aria-label="行内评论内容" value={body} onChange={(event) => { setBody(event.target.value); setError(null); }} rows={2} maxLength={65536} placeholder="写下对这一行的审阅意见…" disabled={busy} />
      {error ? <div className="form-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
      <div className="github-pr-inline-composer__actions">
        <button type="button" className="btn btn--ghost btn--small" onClick={onCancel} disabled={busy}>取消</button>
        <button type="button" className="btn btn--primary btn--small" onClick={() => { void send(); }} disabled={!canSubmit}>{busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}{busy ? '正在提交…' : '提交行内评论'}</button>
      </div>
    </div>
  );
}

function FileCard({ file, threads, repoPath, number, commitId, canWrite, inlineTarget, onOpenInline, onCancelInline, onInlineDone }: {
  file: GitHubPullRequestFile; threads: GitHubReviewThread[]; repoPath: string; number: number; commitId: string; canWrite: boolean;
  inlineTarget: InlineTarget | null; onOpenInline: (file: string, line: number, side: GitHubDiffSide) => void; onCancelInline: () => void; onInlineDone: () => void;
}) {
  const hunks = useMemo(() => {
    if (!file.patch) return [];
    return parsePatch(file.patch).files.flatMap((parsed) => parsed.hunks);
  }, [file.patch]);
  return (
    <article className="github-pr-file">
      <header className="github-pr-file__head">
        <div className="github-pr-file__name">
          <FileCode2 size={15} aria-hidden="true" />
          <span className={cn('github-pill', 'github-pr-file__status', 'is-' + file.status)}>{FILE_STATUS_LABELS[file.status] || file.status}</span>
          <code>{file.filename}</code>
          {file.previousFilename ? <span className="github-pr-muted">← <code>{file.previousFilename}</code></span> : null}
        </div>
        <div className="github-pr-file__stats">
          <span className="github-pr-add">+{file.additions}</span><span className="github-pr-del">−{file.deletions}</span>
          {file.blobUrl ? <a href={file.blobUrl} target="_blank" rel="noopener noreferrer" aria-label={'在 GitHub 查看 ' + file.filename}><ExternalLink size={13} aria-hidden="true" /></a> : null}
        </div>
      </header>
      {hunks.length > 0 ? (
        <div className="github-pr-diff" role="table" aria-label={'差异 ' + file.filename}>
          {hunks.map((hunk, hunkIndex) => (
            <div className="github-pr-diff__hunk-group" key={hunk.header + '-' + hunkIndex}>
              <div className="github-pr-diff__hunk">{hunk.header}</div>
              {hunk.lines.map((line, lineIndex) => {
                const lineNo = line.kind === 'del' ? line.oldNo : line.newNo;
                const side: GitHubDiffSide = line.kind === 'del' ? 'LEFT' : 'RIGHT';
                const commentable = line.kind !== 'meta' && lineNo !== null;
                const mark = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : line.kind === 'context' ? ' ' : '·';
                const isTarget = Boolean(inlineTarget && inlineTarget.file === file.filename && inlineTarget.line === lineNo && inlineTarget.side === side);
                return (
                  <div className="github-pr-diff__row-wrap" key={hunkIndex + '-' + lineIndex}>
                    <div className={cn('github-pr-diff__line', 'is-' + line.kind)}>
                      <span className="github-pr-diff__no">{line.oldNo ?? ''}</span>
                      <span className="github-pr-diff__no">{line.newNo ?? ''}</span>
                      <span className="github-pr-diff__mark">{mark}</span>
                      <code className="github-pr-diff__code">{line.text || ' '}</code>
                      {commentable && lineNo !== null ? (
                        <button type="button" className="github-pr-diff__comment" aria-label={'评论 ' + file.filename + ' 第 ' + lineNo + ' 行'} title={canWrite ? '在此行添加行内评论' : '连接 GitHub 后可添加行内评论'} disabled={!canWrite} onClick={() => onOpenInline(file.filename, lineNo, side)}><MessageSquare size={12} aria-hidden="true" /></button>
                      ) : <span className="github-pr-diff__spacer" />}
                    </div>
                    {isTarget && inlineTarget ? (
                      <InlineComposer key={file.filename + ':' + inlineTarget.line + ':' + inlineTarget.side} repoPath={repoPath} number={number} filePath={file.filename} line={inlineTarget.line} side={inlineTarget.side} commitId={commitId} onCancel={onCancelInline} onDone={onInlineDone} />
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ) : (
        <p className="github-pr-muted github-pr-file__nopatch">此文件没有逐行差异（二进制、过大或被 GitHub 省略），无法添加行内评论。</p>
      )}
      {file.patchTruncated ? <p className="github-pr-muted">差异过长，已截断显示。</p> : null}
      {threads.length > 0 ? (
        <div className="github-pr-file__threads">
          {threads.map((thread, index) => (
            <div className="github-pr-file-thread" key={threadKey(thread, index) + '-' + index}>
              <div className="github-pr-file-thread__head">
                <MessageSquare size={12} aria-hidden="true" /><span>{threadStatus(thread).label}</span><code>第 {thread.line ?? '—'} 行</code>{thread.outdated ? <span>已过时</span> : null}
              </div>
              {thread.comments.map((comment, commentIndex) => (
                <p key={comment.nodeId || comment.id || commentIndex}><strong>{comment.author}</strong> {comment.body}</p>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function ThreadCard({ thread, index, repoPath, number, canWrite, onChanged }: {
  thread: GitHubReviewThread; index: number; repoPath: string; number: number; canWrite: boolean; onChanged: () => void;
}) {
  const { toast } = useApp();
  const key = threadKey(thread, index);
  const rootId = threadRootCommentId(thread);
  const [reply, setReply] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [resolveBusy, setResolveBusy] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const status = threadStatus(thread);
  async function sendReply() {
    if (!canWrite || rootId === null || replyBusy || !reply.trim()) return;
    setReplyBusy(true); setReplyError(null);
    try {
      await gitApi.replyGitHubReviewComment(repoPath, number, rootId, reply);
      toast('已回复讨论', 'success');
      setReply('');
      onChanged();
    } catch (caught) { setReplyError(errorText(caught, '回复讨论失败，请稍后重试。')); }
    finally { setReplyBusy(false); }
  }
  async function toggleResolved() {
    if (!canWrite || !thread.id || resolveBusy || thread.resolved === null) return;
    setResolveBusy(true); setResolveError(null);
    try {
      const next = !thread.resolved;
      await gitApi.resolveGitHubReviewThread(repoPath, number, thread.id, next);
      toast(next ? '已解决讨论' : '已重新打开讨论', 'success');
      onChanged();
    } catch (caught) { setResolveError(errorText(caught, '更新讨论状态失败，请稍后重试。')); }
    finally { setResolveBusy(false); }
  }
  return (
    <article className={cn('github-pr-thread', thread.resolved === true && 'is-resolved')} data-thread-key={key}>
      <header className="github-pr-thread__head">
        <div className="github-pr-thread__place">
          <span className={cn('github-pill', 'github-pr-state', status.tone)}>{thread.resolved === true ? <CheckCircle2 size={11} aria-hidden="true" /> : <CircleDot size={11} aria-hidden="true" />}{status.label}</span>
          {thread.outdated ? <span className="github-pill github-pill--draft">已过时</span> : null}
          <code>{thread.path || '文件评论'}{thread.line !== null ? ':' + thread.line : ''}</code>
          {thread.resolvedBy ? <span className="github-pr-muted">由 {thread.resolvedBy} 标记</span> : null}
        </div>
        {canWrite && thread.id && thread.resolved !== null ? (
          <button type="button" className="btn btn--secondary btn--small github-pr-thread__resolve" onClick={() => { void toggleResolved(); }} disabled={resolveBusy}>
            {resolveBusy ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : thread.resolved ? <RotateCcw size={13} aria-hidden="true" /> : <CheckCircle2 size={13} aria-hidden="true" />}
            {resolveBusy ? '正在更新…' : thread.resolved ? '重新打开讨论' : '解决讨论'}
          </button>
        ) : null}
      </header>
      {resolveError ? <div className="form-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{resolveError}</strong></div></div> : null}
      <div className="github-pr-thread__comments">
        {thread.comments.map((comment, commentIndex) => (
          <div className="github-pr-thread__comment" key={comment.nodeId || comment.id || commentIndex}>
            <Avatar name={comment.author} size={24} />
            <div className="github-pr-thread__copy">
              <div className="github-pr-thread__meta">
                <strong>{comment.author}</strong><MetaTime value={comment.createdAt} />
                <span className="github-pr-muted">第 {comment.line ?? '—'} 行 · {comment.side || '—'}</span>
                {comment.htmlUrl ? <a href={comment.htmlUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看<ExternalLink size={11} aria-hidden="true" /></a> : null}
              </div>
              <p>{comment.body}</p>
            </div>
          </div>
        ))}
      </div>
      {thread.commentsTruncated ? <p className="github-pr-muted">仅显示前 100 条评论（共 {thread.commentsTotal} 条），其余请在 GitHub 查看。</p> : null}
      {canWrite ? (
        rootId === null ? <p className="github-pr-muted">无法定位这条讨论的根评论，暂时无法回复。</p> : (
          <div className="github-pr-reply">
            <textarea aria-label={'回复讨论 ' + key} value={reply} onChange={(event) => { setReply(event.target.value); setReplyError(null); }} rows={2} maxLength={65536} placeholder="回复这条讨论…" disabled={replyBusy} />
            {replyError ? <div className="form-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{replyError}</strong></div></div> : null}
            <div className="github-pr-composer__actions">
              <button type="button" className="btn btn--secondary btn--small" onClick={() => { void sendReply(); }} disabled={replyBusy || !reply.trim()}>{replyBusy ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <Send size={13} aria-hidden="true" />}{replyBusy ? '正在回复…' : '回复'}</button>
            </div>
          </div>
        )
      ) : <p className="github-pr-muted">连接 GitHub 后可回复、解决或重新打开讨论。</p>}
    </article>
  );
}

export function PullRequestDetail({ repoPath, number, authenticated, onBack, onChanged }: { repoPath: string; number: number; authenticated: boolean; onBack: () => void; onChanged?: () => void }) {
  const [data, setData] = useState<GitHubPullRequestDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<PullTab>('overview');
  const [moreBusy, setMoreBusy] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<{ section: string; message: string } | null>(null);
  const [inlineTarget, setInlineTarget] = useState<InlineTarget | null>(null);
  const [readiness, setReadiness] = useState<GitHubPullRequestMergeReadiness | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(true);
  const [readinessError, setReadinessError] = useState<string | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const checks = usePullRequestChecks(repoPath, number, tick, authenticated, tab === 'checks');

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    gitApi.githubPullRequest(repoPath, number).then((result) => {
      if (!alive) return;
      setData(result);
      setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setError(errorText(caught, '读取 Pull Request 详情失败，请稍后重试。'));
      setLoading(false);
    });
    return () => { alive = false; };
  }, [repoPath, number, tick, authenticated]);

  useEffect(() => { setReadiness(null); }, [repoPath, number]);
  useEffect(() => {
    let alive = true;
    setReadinessLoading(true); setReadinessError(null);
    gitApi.githubPullRequestMergeReadiness(repoPath, number).then((result) => {
      if (!alive) return;
      setReadiness(result.readiness);
      setReadinessLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setReadiness(null);
      setReadinessError(errorText(caught, '读取合并就绪状态失败，请稍后重试。'));
      setReadinessLoading(false);
    });
    return () => { alive = false; };
  }, [repoPath, number, authenticated, tick, readinessTick]);

  function reload() { setMoreError(null); setTick((value) => value + 1); }
  function moreErrorFor(section: string): string | null { return moreError?.section === section ? moreError.message : null; }

  async function loadMoreFiles() {
    if (!data || moreBusy) return;
    setMoreBusy('files'); setMoreError(null);
    try {
      const result = await gitApi.githubPullRequestFiles(repoPath, number, data.files.page + 1, data.files.perPage);
      setData((prev) => prev ? { ...prev, files: { items: [...prev.files.items, ...result.files], page: result.page, perPage: result.perPage, hasMore: result.hasMore }, rateLimit: result.rateLimit ?? prev.rateLimit } : prev);
    } catch (caught) { setMoreError({ section: 'files', message: errorText(caught, '加载更多文件失败，请稍后重试。') }); }
    finally { setMoreBusy(null); }
  }
  async function loadMoreCommits() {
    if (!data || moreBusy) return;
    setMoreBusy('commits'); setMoreError(null);
    try {
      const result = await gitApi.githubPullRequestCommits(repoPath, number, data.commits.page + 1, data.commits.perPage);
      setData((prev) => prev ? { ...prev, commits: { items: [...prev.commits.items, ...result.commits], page: result.page, perPage: result.perPage, hasMore: result.hasMore }, rateLimit: result.rateLimit ?? prev.rateLimit } : prev);
    } catch (caught) { setMoreError({ section: 'commits', message: errorText(caught, '加载更多提交失败，请稍后重试。') }); }
    finally { setMoreBusy(null); }
  }
  async function loadMoreReviews() {
    if (!data || moreBusy) return;
    setMoreBusy('reviews'); setMoreError(null);
    try {
      const result = await gitApi.githubPullRequestReviews(repoPath, number, data.reviews.page + 1, data.reviews.perPage);
      setData((prev) => prev ? { ...prev, reviews: { items: [...prev.reviews.items, ...result.reviews], page: result.page, perPage: result.perPage, hasMore: result.hasMore }, rateLimit: result.rateLimit ?? prev.rateLimit } : prev);
    } catch (caught) { setMoreError({ section: 'reviews', message: errorText(caught, '加载更多审查失败，请稍后重试。') }); }
    finally { setMoreBusy(null); }
  }
  async function loadMoreComments() {
    if (!data || moreBusy) return;
    setMoreBusy('comments'); setMoreError(null);
    try {
      const result = await gitApi.githubPullRequestComments(repoPath, number, data.comments.page + 1, data.comments.perPage);
      setData((prev) => prev ? { ...prev, comments: { items: [...prev.comments.items, ...result.comments], page: result.page, perPage: result.perPage, hasMore: result.hasMore }, rateLimit: result.rateLimit ?? prev.rateLimit } : prev);
    } catch (caught) { setMoreError({ section: 'comments', message: errorText(caught, '加载更多评论失败，请稍后重试。') }); }
    finally { setMoreBusy(null); }
  }
  async function loadMoreThreads() {
    if (!data || moreBusy || !data.threads.pageInfo.endCursor) return;
    setMoreBusy('threads'); setMoreError(null);
    try {
      const result = await gitApi.githubPullRequestThreads(repoPath, number, data.threads.pageInfo.endCursor, 30);
      setData((prev) => prev ? { ...prev, threads: { ...prev.threads, threads: [...prev.threads.threads, ...result.threads], pageInfo: result.pageInfo, totalCount: result.totalCount, source: result.source, canResolve: result.canResolve, resolvedStateAvailable: result.resolvedStateAvailable, truncated: result.truncated, note: result.note }, rateLimit: result.rateLimit ?? prev.rateLimit } : prev);
    } catch (caught) { setMoreError({ section: 'threads', message: errorText(caught, '加载更多讨论失败，请稍后重试。') }); }
    finally { setMoreBusy(null); }
  }

  if (!data) {
    return (
      <section className="paper-panel github-pr-detail" aria-label={'Pull Request #' + number + ' 详情'}>
        <header className="github-pr-detail__top">
          <button type="button" className="btn btn--ghost btn--small github-pr-back" onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />返回 Pull Request 列表</button>
        </header>
        {loading ? (
          <div className="github-pr-loading" role="status"><LoaderCircle size={20} className="spin" aria-hidden="true" /><span>正在读取 Pull Request #{number} 的详情…</span></div>
        ) : (
          <div className="state-block state-block--error" role="alert"><CircleAlert size={27} aria-hidden="true" /><strong>无法读取 Pull Request 详情</strong><span>{error || '请稍后重试。'}</span><button type="button" className="btn btn--secondary btn--small" onClick={reload}><RefreshCw size={14} aria-hidden="true" />重新加载</button></div>
        )}
      </section>
    );
  }

  const pr = data.pullRequest;
  const canWrite = Boolean(data.auth.authenticated);
  const threads = data.threads.threads;
  return (
    <section className="paper-panel github-pr-detail" aria-label={'Pull Request #' + pr.number + ' 详情'}>
      <header className="github-pr-detail__top">
        <button type="button" className="btn btn--ghost btn--small github-pr-back" onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />返回 Pull Request 列表</button>
        <div className="github-pr-detail__links">
          <button type="button" className="btn btn--ghost btn--small" onClick={reload} disabled={loading}><RefreshCw size={14} className={loading ? 'spin' : ''} aria-hidden="true" />刷新详情</button>
          <a className="btn btn--secondary btn--small" href={pr.htmlUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} aria-hidden="true" />在 GitHub 查看</a>
        </div>
      </header>
      {error ? <div className="github-inline-error" role="alert"><CircleAlert size={17} aria-hidden="true" /><span>{error}</span><button type="button" className="text-link" onClick={reload}>重新获取</button></div> : null}
      <div className="github-pr-detail__hero">
        <div className="github-pr-detail__title-line">
          <span className="github-pr-detail__mark"><GitPullRequest size={20} aria-hidden="true" /></span>
          <div className="github-pr-detail__title-copy">
            <div className="github-pr-detail__badges">
              <span className="github-pill">#{pr.number}</span>
              <span className="github-pill">{pr.merged ? '已合并' : pr.state === 'open' ? '开放' : '已关闭'}</span>
              {pr.draft ? <span className="github-pill github-pill--draft">草稿</span> : null}
              {pr.mergeableState ? <span className="github-pill">合并状态：{pr.mergeableState}</span> : null}
            </div>
            <h2 className="github-pr-detail__title">{pr.title}</h2>
            <div className="github-pr-detail__meta">
              <Avatar name={pr.author} size={22} /><strong>{pr.author}</strong>
              <span className="github-branch-pair"><code>{pr.headBranch}</code><ArrowRight size={11} aria-hidden="true" /><code>{pr.baseBranch}</code></span>
              <MetaTime value={pr.updatedAt} prefix="更新于 " />
              <span className="github-pr-add">+{pr.additions}</span><span className="github-pr-del">−{pr.deletions}</span>
              <span>{pr.changedFiles} 个文件</span><span>{pr.commits} 个提交</span><span>{pr.comments} 条评论</span>
              {data.rateLimit ? <span>API 配额 {data.rateLimit.remaining}/{data.rateLimit.limit || '—'}</span> : null}
            </div>
          </div>
        </div>
        {pr.labels.length > 0 ? <div className="github-pr-detail__labels">{pr.labels.map((label) => <span className="github-label" key={label}>{label}</span>)}</div> : null}
        {pr.requestedReviewers.length > 0 ? <p className="github-pr-muted">等待审阅：{pr.requestedReviewers.join('、')}</p> : null}
      </div>
      <PullRequestLifecycle
        repoPath={repoPath}
        number={number}
        pr={pr}
        canWrite={canWrite}
        authInvalid={Boolean(data.auth.invalid)}
        readiness={readiness}
        readinessLoading={readinessLoading}
        readinessError={readinessError}
        onRetryReadiness={() => setReadinessTick((value) => value + 1)}
        onReload={reload}
        onChanged={onChanged}
      />
      <div className="github-pr-tabs" role="tablist" aria-label="Pull Request 详情标签">
        <button type="button" role="tab" aria-selected={tab === 'overview'} className={cn('github-pr-tab', tab === 'overview' && 'is-active')} onClick={() => setTab('overview')}>概览</button>
        <button type="button" role="tab" aria-selected={tab === 'files'} className={cn('github-pr-tab', tab === 'files' && 'is-active')} onClick={() => setTab('files')}>文件 <span>{data.files.items.length}</span></button>
        <button type="button" role="tab" aria-selected={tab === 'commits'} className={cn('github-pr-tab', tab === 'commits' && 'is-active')} onClick={() => setTab('commits')}>提交 <span>{data.commits.items.length}</span></button>
        <button type="button" role="tab" aria-selected={tab === 'checks'} className={cn('github-pr-tab', tab === 'checks' && 'is-active')} onClick={() => setTab('checks')}>检查 {checks.data && <span>{checks.data.checks.total}</span>}</button>
        <button type="button" role="tab" aria-selected={tab === 'threads'} className={cn('github-pr-tab', tab === 'threads' && 'is-active')} onClick={() => setTab('threads')}>讨论 <span>{threads.length}</span></button>
      </div>
      {tab === 'overview' ? (
        <div className="github-pr-panel" role="tabpanel" aria-label="概览">
          <div className="github-pr-section">
            <h3>描述</h3>
            {pr.body ? <div className="github-pr-body">{pr.body}</div> : <p className="github-pr-muted">这个 Pull Request 没有填写描述。</p>}
          </div>
          <div className="github-pr-section">
            <h3>审查结论 <span className="github-count">{data.reviews.items.length}</span></h3>
            {data.reviews.items.length === 0 ? <p className="github-pr-muted">还没有审查结论。</p> : (
              <div className="github-pr-reviews">
                {data.reviews.items.map((review: GitHubPullRequestReview) => (
                  <article className={cn('github-pr-review', reviewStateTone(review.state))} key={review.id}>
                    <div className="github-pr-review__head">
                      <Avatar name={review.author} size={24} /><strong>{review.author}</strong>
                      <span className={cn('github-pill', 'github-pr-state', reviewStateTone(review.state))}>{REVIEW_STATE_LABELS[review.state] || review.state || '已评论'}</span>
                      <MetaTime value={review.submittedAt || pr.updatedAt} />
                      {review.commitId ? <code title={review.commitId}>{review.commitId.slice(0, 7)}</code> : null}
                      <a href={review.htmlUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看<ExternalLink size={11} aria-hidden="true" /></a>
                    </div>
                    {review.body ? <p className="github-pr-review__body">{review.body}</p> : <p className="github-pr-muted">（无审查说明）</p>}
                  </article>
                ))}
              </div>
            )}
            {data.reviews.hasMore ? <LoadMore label="加载更多审查" busy={moreBusy === 'reviews'} error={moreErrorFor('reviews')} onClick={() => { void loadMoreReviews(); }} /> : null}
            {canWrite ? <ReviewForm repoPath={repoPath} number={number} onDone={reload} /> : <div className="github-pr-callout"><CircleAlert size={15} aria-hidden="true" /><span>连接 GitHub 账号后才能发表评论、提交审查、添加行内评论或处理讨论。</span></div>}
          </div>
          <div className="github-pr-section">
            <h3>会话评论 <span className="github-count">{data.comments.items.length}</span></h3>
            {data.comments.items.length === 0 ? <p className="github-pr-muted">还没有会话评论。</p> : (
              <div className="github-pr-comments">
                {data.comments.items.map((comment) => (
                  <article className="github-pr-comment" key={comment.id}>
                    <div className="github-pr-comment__head">
                      <Avatar name={comment.author} size={24} /><strong>{comment.author}</strong><MetaTime value={comment.createdAt} />
                      {comment.authorAssociation ? <span className="github-pr-muted">{comment.authorAssociation}</span> : null}
                      <a href={comment.htmlUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看<ExternalLink size={11} aria-hidden="true" /></a>
                    </div>
                    <p className="github-pr-comment__body">{comment.body}</p>
                  </article>
                ))}
              </div>
            )}
            {data.comments.hasMore ? <LoadMore label="加载更多评论" busy={moreBusy === 'comments'} error={moreErrorFor('comments')} onClick={() => { void loadMoreComments(); }} /> : null}
            {canWrite ? <ConversationComposer repoPath={repoPath} number={number} onDone={reload} /> : null}
          </div>
        </div>
      ) : null}
      {tab === 'files' ? (
        <div className="github-pr-panel" role="tabpanel" aria-label="文件">
          {data.files.items.length === 0 ? <p className="github-pr-muted">这个 Pull Request 没有文件改动。</p> : (
            <div className="github-pr-files">
              {data.files.items.map((file: GitHubPullRequestFile) => (
                <FileCard
                  key={file.filename}
                  file={file}
                  threads={threads.filter((thread) => thread.path === file.filename)}
                  repoPath={repoPath}
                  number={number}
                  commitId={pr.headSha}
                  canWrite={canWrite}
                  inlineTarget={inlineTarget}
                  onOpenInline={(targetFile, targetLine, targetSide) => setInlineTarget({ file: targetFile, line: targetLine, side: targetSide })}
                  onCancelInline={() => setInlineTarget(null)}
                  onInlineDone={() => { setInlineTarget(null); reload(); }}
                />
              ))}
            </div>
          )}
          {data.files.hasMore ? <LoadMore label="加载更多文件" busy={moreBusy === 'files'} error={moreErrorFor('files')} onClick={() => { void loadMoreFiles(); }} /> : null}
        </div>
      ) : null}
      {tab === 'commits' ? (
        <div className="github-pr-panel" role="tabpanel" aria-label="提交">
          {data.commits.items.length === 0 ? <p className="github-pr-muted">没有提交记录。</p> : (
            <div className="github-pr-commits">
              {data.commits.items.map((commit: GitHubPullRequestCommit) => (
                <article className="github-pr-commit" key={commit.sha}>
                  <GitCommitHorizontal size={16} aria-hidden="true" />
                  <div className="github-pr-commit__copy">
                    <a href={commit.htmlUrl} target="_blank" rel="noopener noreferrer" title={commit.message}>{commit.subject || commit.shortSha}<ExternalLink size={11} aria-hidden="true" /></a>
                    <div className="github-pr-commit__meta"><code>{commit.shortSha}</code><span>{commit.author}</span><MetaTime value={commit.date} /></div>
                  </div>
                </article>
              ))}
            </div>
          )}
          {data.commits.hasMore ? <LoadMore label="加载更多提交" busy={moreBusy === 'commits'} error={moreErrorFor('commits')} onClick={() => { void loadMoreCommits(); }} /> : null}
        </div>
      ) : null}
      {tab === 'checks' ? (
        <div className="github-pr-panel" role="tabpanel" aria-label="检查">
          <PullRequestChecksPanel controller={checks} pullRequest={data.pullRequest} />
        </div>
      ) : null}
      {tab === 'threads' ? (
        <div className="github-pr-panel" role="tabpanel" aria-label="讨论">
          <div className="github-pr-thread-summary">
            <span>{data.threads.source === 'graphql' ? '已连接 GitHub：显示讨论解决状态' : '匿名读取：讨论状态不可用'}</span>
            {data.threads.totalCount !== null ? <span>共 {data.threads.totalCount} 条讨论</span> : null}
          </div>
          {data.threads.note ? <div className="github-pr-callout"><CircleAlert size={15} aria-hidden="true" /><span>{data.threads.note}</span></div> : null}
          {data.threads.truncated ? <p className="github-pr-muted">匿名回退只读取了前 300 条审查评论，可能还有未显示的讨论。</p> : null}
          {threads.length === 0 ? <p className="github-pr-muted">还没有行内讨论。</p> : (
            <div className="github-pr-threads">
              {threads.map((thread, index) => (
                <ThreadCard key={threadKey(thread, index) + '-' + index} thread={thread} index={index} repoPath={repoPath} number={number} canWrite={canWrite} onChanged={reload} />
              ))}
            </div>
          )}
          {data.threads.pageInfo.hasNextPage && data.threads.pageInfo.endCursor ? <LoadMore label="加载更多讨论" busy={moreBusy === 'threads'} error={moreErrorFor('threads')} onClick={() => { void loadMoreThreads(); }} /> : null}
        </div>
      ) : null}
    </section>
  );
}
