import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight, Check, CheckCircle2, CircleAlert, GitMerge, LoaderCircle, Pencil, RefreshCw, Trash2,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import { cn } from '../lib/format';
import type {
  GitHubMergeMethod, GitHubPullRequestDetail, GitHubPullRequestMergeReadiness,
} from '../types';

type StateConfirm = 'close' | 'reopen' | null;

const MERGE_METHOD_OPTIONS: Array<{ value: GitHubMergeMethod; label: string; hint: string }> = [
  { value: 'merge', label: '创建合并提交', hint: '保留源分支的所有提交，并生成一个合并提交。' },
  { value: 'squash', label: '压缩合并', hint: '把源分支的提交压缩为一个提交合并到目标分支。' },
  { value: 'rebase', label: '变基并合并', hint: '将源分支提交依次变基到目标分支后合并，不生成合并提交。' },
];

const MERGE_STATE_LABELS: Record<string, string> = {
  CLEAN: '干净（可合并）',
  DIRTY: '存在合并冲突',
  BLOCKED: '被分支保护或必需检查阻止',
  BEHIND: '落后于目标分支',
  UNSTABLE: '状态检查未通过或不稳定',
  DRAFT: '草稿状态',
  HAS_HOOKS: '需要完成仓库钩子',
  UNKNOWN: '未知（请刷新）',
};

const MERGEABLE_STATE_LABELS: Record<string, string> = {
  clean: '干净', dirty: '有冲突', blocked: '被阻止', behind: '落后', unstable: '不稳定', draft: '草稿', has_hooks: '需完成钩子', unknown: '未知',
};

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

function mergeMethodLabel(method: GitHubMergeMethod): string {
  const option = MERGE_METHOD_OPTIONS.find((entry) => entry.value === method);
  return option ? option.label + '（' + option.value + '）' : method;
}

function mergeStateStatusText(readiness: GitHubPullRequestMergeReadiness | null, canWrite: boolean): string {
  if (!readiness) return '未知';
  if (readiness.mergeStateStatus) {
    const label = MERGE_STATE_LABELS[readiness.mergeStateStatus];
    return readiness.mergeStateStatus + (label ? ' · ' + label : '');
  }
  return canWrite ? '未知（请刷新）' : '需连接 GitHub';
}

function mergeableStateText(readiness: GitHubPullRequestMergeReadiness | null): string {
  if (!readiness?.mergeableState) return '—';
  const key = readiness.mergeableState.toLowerCase();
  const label = MERGEABLE_STATE_LABELS[key];
  return readiness.mergeableState + (label ? ' · ' + label : '');
}

export function PullRequestLifecycle({
  repoPath, number, pr, canWrite, authInvalid, readiness, readinessLoading, readinessError, onRetryReadiness, onReload, onChanged, hideReadinessSummary = false,
}: {
  repoPath: string;
  number: number;
  pr: GitHubPullRequestDetail;
  canWrite: boolean;
  authInvalid: boolean;
  readiness: GitHubPullRequestMergeReadiness | null;
  readinessLoading: boolean;
  readinessError: string | null;
  onRetryReadiness: () => void;
  onReload: () => void;
  onChanged?: () => void;
  hideReadinessSummary?: boolean;
}) {
  const { toast } = useApp();
  const [mergeMethod, setMergeMethod] = useState<GitHubMergeMethod>('merge');
  const [mergeConfirm, setMergeConfirm] = useState(false);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [mergedLocally, setMergedLocally] = useState(false);
  const [stateConfirm, setStateConfirm] = useState<StateConfirm>(null);
  const [stateBusy, setStateBusy] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [cleanupDismissed, setCleanupDismissed] = useState(false);
  const [cleanupConfirm, setCleanupConfirm] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [branchDeleted, setBranchDeleted] = useState(false);
  const mergeCancelRef = useRef<HTMLButtonElement>(null);
  const stateCancelRef = useRef<HTMLButtonElement>(null);
  const cleanupCancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMergeMethod('merge'); setMergeConfirm(false); setMergeError(null); setMergedLocally(false);
    setStateConfirm(null); setStateError(null); setDraftError(null);
    setCleanupDismissed(false); setCleanupConfirm(false); setCleanupError(null); setBranchDeleted(false);
  }, [repoPath, number]);

  useEffect(() => {
    if (mergeConfirm) window.requestAnimationFrame(() => mergeCancelRef.current?.focus());
  }, [mergeConfirm]);
  useEffect(() => {
    if (stateConfirm) window.requestAnimationFrame(() => stateCancelRef.current?.focus());
  }, [stateConfirm]);
  useEffect(() => {
    if (cleanupConfirm) window.requestAnimationFrame(() => cleanupCancelRef.current?.focus());
  }, [cleanupConfirm]);

  const isMerged = Boolean(pr.merged) || mergedLocally;
  const isDraft = Boolean(pr.draft);
  const prState = pr.state;
  const headBranch = readiness?.headBranch || pr.headBranch;
  const baseBranch = readiness?.baseBranch || pr.baseBranch;
  const headSha = readiness?.headSha || pr.headSha;
  const anyBusy = mergeBusy || stateBusy || draftBusy || cleanupBusy;
  const actionLocked = anyBusy || mergeConfirm || stateConfirm !== null;
  const sameRepo = Boolean(pr.headRepo && pr.baseRepo && pr.headRepo === pr.baseRepo);

  let mergeabilityText = '未知';
  let mergeabilityTone = 'is-unknown';
  if (isMerged) { mergeabilityText = '已合并'; mergeabilityTone = 'is-merged'; }
  else if (prState !== 'open') { mergeabilityText = '已关闭'; mergeabilityTone = 'is-closed'; }
  else if (isDraft) { mergeabilityText = '草稿'; mergeabilityTone = 'is-draft'; }
  else if (readiness) {
    if (readiness.mergeable === true) { mergeabilityText = '可合并'; mergeabilityTone = 'is-ready'; }
    else if (readiness.mergeable === false) { mergeabilityText = '不可合并'; mergeabilityTone = 'is-blocked'; }
    else { mergeabilityText = '正在计算'; mergeabilityTone = 'is-unknown'; }
  }

  let mergeDisabledReason: string | null = null;
  if (!canWrite) {
    mergeDisabledReason = authInvalid
      ? 'GitHub 凭据无效或已过期，请重新连接 GitHub 后再合并 Pull Request。'
      : '连接 GitHub 账号后才能合并 Pull Request。';
  } else if (isMerged) mergeDisabledReason = 'Pull Request 已合并。';
  else if (prState !== 'open') mergeDisabledReason = '只有开放的 Pull Request 才能合并。';
  else if (isDraft) mergeDisabledReason = '草稿 Pull Request 需先标记为就绪后才能合并。';
  else if (readinessError) mergeDisabledReason = '无法读取合并就绪状态，请刷新后重试。';
  else if (readinessLoading) mergeDisabledReason = '正在刷新合并就绪状态，请稍候。';
  else if (!readiness) mergeDisabledReason = '尚未获取合并就绪状态。';
  else if (readiness.merged || readiness.state !== 'open') mergeDisabledReason = '合并就绪状态显示 Pull Request 当前不是开放状态，请刷新状态。';
  else if (readiness.draft) mergeDisabledReason = '合并就绪状态显示为草稿，请先标记为就绪并刷新状态。';
  else if (!readiness.headSha) mergeDisabledReason = '无法确定源分支的最新提交，请刷新状态。';
  else if (readiness.mergeable === null) mergeDisabledReason = 'GitHub 正在计算可合并性，请稍后刷新状态。';
  else if (readiness.mergeable === false) mergeDisabledReason = 'GitHub 标记此 Pull Request 当前不可合并。';
  else if (readiness.mergeStateStatus === 'DIRTY') mergeDisabledReason = '源分支与目标分支存在合并冲突。';
  else if (readiness.mergeStateStatus === 'BLOCKED') mergeDisabledReason = '合并被分支保护规则或必需状态检查阻止。';
  else if (readiness.mergeStateStatus === 'DRAFT') mergeDisabledReason = '草稿 Pull Request 需先标记为就绪。';
  else if (readiness.mergeStateStatus === 'BEHIND') mergeDisabledReason = '源分支落后于目标分支，请先更新分支。';
  else if (readiness.mergeStateStatus === 'HAS_HOOKS') mergeDisabledReason = '需要先完成仓库钩子。';
  else if (readiness.mergeStateStatus === 'UNSTABLE') mergeDisabledReason = 'GitHub 标记合并状态不稳定（可能存在未通过的检查），请刷新后重试。';
  else if (readiness.mergeStateStatus === 'UNKNOWN') mergeDisabledReason = 'GitHub 暂时无法确定合并状态，请稍后刷新。';

  function refreshAfterMutation() {
    onReload();
    onChanged?.();
  }

  async function toggleDraft() {
    if (!canWrite || actionLocked) return;
    const nextDraft = !isDraft;
    setDraftBusy(true); setDraftError(null);
    try {
      const result = await gitApi.setGitHubPullRequestDraft(repoPath, number, nextDraft);
      toast(result.changed
        ? (result.draft ? '已转换为草稿 Pull Request' : '已标记为就绪')
        : (result.draft ? 'Pull Request 已是草稿状态' : 'Pull Request 已是就绪状态'), 'success');
      refreshAfterMutation();
    } catch (caught) {
      setDraftError(errorText(caught, '切换草稿状态失败，请稍后重试。'));
    } finally { setDraftBusy(false); }
  }

  function openStateConfirm(kind: 'close' | 'reopen') {
    if (!canWrite || actionLocked) return;
    setStateError(null);
    setDraftError(null);
    setStateConfirm(kind);
  }

  async function applyStateChange() {
    if (!stateConfirm || stateBusy || !canWrite || mergeBusy || mergeConfirm || draftBusy || cleanupBusy) return;
    const nextState: 'open' | 'closed' = stateConfirm === 'close' ? 'closed' : 'open';
    setStateBusy(true); setStateError(null);
    try {
      await gitApi.setGitHubPullRequestState(repoPath, number, nextState);
      const kind = stateConfirm;
      setStateConfirm(null);
      toast(kind === 'close' ? '已关闭 Pull Request #' + number : '已重新打开 Pull Request #' + number, 'success');
      refreshAfterMutation();
    } catch (caught) {
      setStateError(errorText(caught, nextState === 'closed' ? '关闭 Pull Request 失败，请稍后重试。' : '重新打开 Pull Request 失败，请稍后重试。'));
    } finally { setStateBusy(false); }
  }

  async function applyMerge() {
    if (!canWrite || mergeBusy || !mergeConfirm || mergeDisabledReason || stateBusy || draftBusy || cleanupBusy || stateConfirm !== null) return;
    if (!headSha) { setMergeError('无法确定源分支的最新提交，请刷新详情后重试。'); return; }
    const method = mergeMethod;
    setMergeBusy(true); setMergeError(null);
    try {
      const result = await gitApi.mergeGitHubPullRequest(repoPath, number, { method, sha: headSha });
      setMergedLocally(true);
      setMergeConfirm(false);
      setStateConfirm(null);
      setDraftError(null);
      toast('已合并 Pull Request #' + number + '（' + mergeMethodLabel(result.method || method) + '）', 'success');
      refreshAfterMutation();
    } catch (caught) {
      setMergeError(errorText(caught, '合并 Pull Request 失败，请稍后重试。'));
    } finally { setMergeBusy(false); }
  }

  async function deleteHeadBranch() {
    if (!canWrite || cleanupBusy || !cleanupConfirm) return;
    setCleanupBusy(true); setCleanupError(null);
    try {
      const result = await gitApi.deleteGitHubPullRequestHeadBranch(repoPath, number);
      setBranchDeleted(true);
      setCleanupConfirm(false);
      setCleanupError(null);
      toast('已删除源分支 ' + result.branch, 'success');
      refreshAfterMutation();
    } catch (caught) {
      setCleanupError(errorText(caught, '删除源分支失败，请稍后重试。合并已完成，无需再次合并。'));
    } finally { setCleanupBusy(false); }
  }

  return (
    <section className="github-pr-lifecycle" aria-label="合并与生命周期">
      <div className="github-pr-lifecycle__head">
        <h3><GitMerge size={16} aria-hidden="true" />合并与生命周期</h3>
        <button type="button" className="btn btn--ghost btn--small" onClick={onRetryReadiness} disabled={readinessLoading}>
          <RefreshCw size={13} className={readinessLoading ? 'spin' : ''} aria-hidden="true" />刷新状态
        </button>
      </div>
      {!hideReadinessSummary ? (
        <div className="github-pr-readiness" role="status" aria-live="polite">
          <span className={cn('github-pill', 'github-pr-readiness__pill', mergeabilityTone)}>可合并性：{mergeabilityText}</span>
          <span className="github-pill">mergeStateStatus：{mergeStateStatusText(readiness, canWrite)}</span>
          <span className="github-pill">mergeable_state：{mergeableStateText(readiness)}</span>
          <span className="github-pr-lifecycle__target">合并目标：<code>{headBranch}</code><ArrowRight size={11} aria-hidden="true" /><code>{baseBranch}</code></span>
        </div>
      ) : null}
      {readinessLoading && readiness ? <p className="github-pr-muted" role="status">正在刷新合并就绪状态…</p> : null}
      {readinessLoading && !readiness ? <p className="github-pr-muted" role="status">正在读取合并就绪状态…</p> : null}
      {readinessError ? (
        <div className="form-error" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <div className="form-error__copy">
            <strong>无法读取合并就绪状态：{readinessError}</strong>
            <button type="button" className="text-link" onClick={onRetryReadiness} disabled={readinessLoading}>重试</button>
          </div>
        </div>
      ) : null}
      {!canWrite ? (
        <p className="github-pr-lifecycle__note">{authInvalid
          ? 'GitHub 凭据无效或已过期，请重新连接 GitHub 后再合并、关闭、切换草稿或删除分支。'
          : '连接 GitHub 账号后才能合并、关闭、切换草稿或删除分支。'}</p>
      ) : null}
      {!readiness && !readinessLoading && !readinessError ? <p className="github-pr-muted">尚未获取合并就绪状态，请刷新状态后重试。</p> : null}
      {!canWrite && !readiness ? (
        <p className="github-pr-lifecycle__note">匿名读取仅包含 REST 可合并性；连接 GitHub 后可读取 GraphQL mergeStateStatus。</p>
      ) : null}

      {!isMerged ? (
        <div className="github-pr-lifecycle__actions">
          {prState === 'open' ? (
            <button type="button" className="btn btn--secondary btn--small github-pr-draft-toggle" onClick={() => { void toggleDraft(); }} disabled={!canWrite || actionLocked}>
              {draftBusy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : isDraft ? <Check size={14} aria-hidden="true" /> : <Pencil size={14} aria-hidden="true" />}
              {draftBusy ? '正在更新…' : isDraft ? '标记为就绪' : '转换为草稿'}
            </button>
          ) : null}
          {prState === 'open' ? (
            <button type="button" className="btn btn--secondary btn--small github-pr-state-toggle" onClick={() => openStateConfirm('close')} disabled={!canWrite || actionLocked}>关闭 Pull Request</button>
          ) : (
            <button type="button" className="btn btn--primary btn--small github-pr-state-toggle" onClick={() => openStateConfirm('reopen')} disabled={!canWrite || actionLocked}>重新打开 Pull Request</button>
          )}
        </div>
      ) : null}
      {draftError ? (
        <div className="form-error" role="alert">
          <CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{draftError}</strong></div>
        </div>
      ) : null}
      {stateConfirm ? (
        <section className="github-pr-confirm" role="group" aria-label={stateConfirm === 'close' ? '确认关闭 Pull Request' : '确认重新打开 Pull Request'}>
          <div className="github-pr-confirm__copy">
            <strong>{stateConfirm === 'close' ? '确认关闭 Pull Request #' + number + '？' : '确认重新打开 Pull Request #' + number + '？'}</strong>
            <span>{stateConfirm === 'close'
              ? '关闭不会合并任何提交；关闭后仍可重新打开。'
              : '重新打开后会恢复为开放状态，可继续合并或切换草稿/就绪。'}</span>
          </div>
          {stateError ? (
            <div className="form-error" role="alert">
              <CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{stateError}</strong></div>
            </div>
          ) : null}
          <div className="github-pr-confirm__actions">
            <button type="button" className="btn btn--ghost btn--small" ref={stateCancelRef} onClick={() => { if (stateBusy) return; setStateConfirm(null); setStateError(null); }} disabled={stateBusy}>取消</button>
            <button type="button" className={cn('btn', 'btn--small', stateConfirm === 'close' ? 'btn--secondary' : 'btn--primary', 'github-pr-state-confirm')} onClick={() => { void applyStateChange(); }} disabled={stateBusy}>
              {stateBusy ? '正在处理…' : stateConfirm === 'close' ? '确认关闭' : '确认重新打开'}
            </button>
          </div>
        </section>
      ) : null}

      {!isMerged && prState === 'open' ? (
        <div className="github-pr-merge-box">
          <h4>合并 Pull Request</h4>
          <fieldset className="github-pr-merge-methods" disabled={!canWrite || anyBusy || stateConfirm !== null || Boolean(mergeDisabledReason)}>
            <legend>合并方式</legend>
            {MERGE_METHOD_OPTIONS.map((option) => (
              <label key={option.value} className={cn('github-pr-merge-method', mergeMethod === option.value && 'is-selected')}>
                <input
                  type="radio"
                  name={'github-pr-merge-method-' + number}
                  value={option.value}
                  checked={mergeMethod === option.value}
                  onChange={() => { setMergeMethod(option.value); setMergeError(null); }}
                  disabled={!canWrite || anyBusy || stateConfirm !== null || Boolean(mergeDisabledReason)}
                />
                <span><strong>{option.label}</strong><small>{option.hint}</small></span>
              </label>
            ))}
          </fieldset>
          {mergeDisabledReason ? <p className="github-pr-lifecycle__reason">{mergeDisabledReason}</p> : null}
          {!mergeConfirm ? (
            <div className="github-pr-lifecycle__actions">
              <button type="button" className="btn btn--primary btn--small github-pr-merge-open" onClick={() => { if (!canWrite || actionLocked || mergeDisabledReason) return; setMergeError(null); setMergeConfirm(true); }} disabled={!canWrite || Boolean(mergeDisabledReason) || actionLocked}>
                <GitMerge size={14} aria-hidden="true" />合并 Pull Request
              </button>
            </div>
          ) : (
            <section className="github-pr-confirm github-pr-confirm--merge" role="group" aria-label="确认合并 Pull Request">
              <div className="github-pr-confirm__copy">
                <strong>确认将 <code>{headBranch}</code> 合并到 <code>{baseBranch}</code>？</strong>
                <span>合并方式：{mergeMethodLabel(mergeMethod)}。确认后会通过 GitHub API 修改目标分支，无法在 Gitrail 中撤销。</span>
                {pr.headRepo && pr.baseRepo && pr.headRepo !== pr.baseRepo ? <span>这是来自 fork（{pr.headRepo}）的 Pull Request；合并只会写入目标仓库的 <code>{baseBranch}</code>。</span> : null}
              </div>
              {mergeError ? (
                <div className="form-error" role="alert">
                  <CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{mergeError}</strong></div>
                </div>
              ) : null}
              <div className="github-pr-confirm__actions">
                <button type="button" className="btn btn--ghost btn--small" ref={mergeCancelRef} onClick={() => { if (mergeBusy) return; setMergeConfirm(false); setMergeError(null); }} disabled={mergeBusy}>取消</button>
                <button type="button" className="btn btn--primary btn--small github-pr-merge-confirm" onClick={() => { void applyMerge(); }} disabled={anyBusy || Boolean(mergeDisabledReason) || stateConfirm !== null}>
                  {mergeBusy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <GitMerge size={14} aria-hidden="true" />}
                  {mergeBusy ? '正在合并…' : '确认合并到 ' + baseBranch}
                </button>
              </div>
            </section>
          )}
        </div>
      ) : null}

      {isMerged ? (
        branchDeleted ? (
          <p className="github-pr-lifecycle__done" role="status"><CheckCircle2 size={15} aria-hidden="true" /><span>已删除源分支 <code>{headBranch}</code>。</span></p>
        ) : !sameRepo ? (
          <p className="github-pr-lifecycle__note">{pr.headRepo && pr.baseRepo
            ? '这个 Pull Request 的源分支位于 fork 仓库（' + pr.headRepo + '），Gitrail 不会删除它；请到 fork 仓库手动清理。'
            : '无法确认源分支属于当前目标仓库，因此不会删除源分支；如需清理，请到 GitHub 手动操作。'}</p>
        ) : cleanupDismissed ? (
          <p className="github-pr-lifecycle__note">已保留源分支 <code>{headBranch}</code>。如需清理，可稍后在 GitHub 上删除。</p>
        ) : (
          <div className="github-pr-cleanup" role="group" aria-label="合并后清理源分支">
            <div className="github-pr-cleanup__copy">
              <strong><CheckCircle2 size={15} aria-hidden="true" />合并完成，是否删除源分支？</strong>
              <span>源分支 <code>{headBranch}</code> 已合并到 <code>{baseBranch}</code>。删除分支是单独的 GitHub 操作，不会影响已完成的合并。</span>
            </div>
            {!cleanupConfirm ? (
              <>
                {!canWrite ? (
                  <p className="github-pr-lifecycle__note">{authInvalid
                    ? 'GitHub 凭据无效或已过期，请重新连接 GitHub 后再删除源分支。'
                    : '连接 GitHub 账号后才能删除源分支。'}</p>
                ) : null}
                <div className="github-pr-cleanup__actions">
                  <button type="button" className="btn btn--ghost btn--small" onClick={() => { if (cleanupBusy) return; setCleanupDismissed(true); setCleanupError(null); }} disabled={cleanupBusy}>暂不删除</button>
                  <button type="button" className="btn btn--secondary btn--small github-pr-cleanup-open" onClick={() => { setCleanupError(null); setCleanupConfirm(true); }} disabled={!canWrite || cleanupBusy}>
                    <Trash2 size={14} aria-hidden="true" />删除源分支…
                  </button>
                </div>
              </>
            ) : (
              <section className="github-pr-confirm" role="group" aria-label="确认删除源分支">
                <div className="github-pr-confirm__copy">
                  <strong>确认删除源分支 <code>{headBranch}</code>？</strong>
                  <span>此操作不可撤销。合并已经完成；如果删除失败，只需重试删除，不需要再次合并。</span>
                </div>
                {cleanupError ? (
                  <div className="form-error" role="alert">
                    <CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{cleanupError}</strong></div>
                  </div>
                ) : null}
                <div className="github-pr-confirm__actions">
                  <button type="button" className="btn btn--ghost btn--small" ref={cleanupCancelRef} onClick={() => { if (cleanupBusy) return; setCleanupConfirm(false); setCleanupError(null); }} disabled={cleanupBusy}>取消</button>
                  <button type="button" className="btn btn--danger btn--small github-pr-cleanup-confirm" onClick={() => { void deleteHeadBranch(); }} disabled={cleanupBusy || !canWrite}>
                    {cleanupBusy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
                    {cleanupBusy ? '正在删除…' : '确认删除源分支'}
                  </button>
                </div>
              </section>
            )}
          </div>
        )
      ) : null}
    </section>
  );
}
