import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CheckCircle2, CircleAlert, CircleDot, Clock3, ExternalLink, ListChecks, LoaderCircle, MinusCircle, RefreshCw, ShieldCheck, XCircle,
} from 'lucide-react';
import { gitApi } from '../api';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { evaluateMergeReadiness, GITHUB_CHECKS_ROLLUP_LABELS, GITHUB_MERGE_VERDICT_LABELS } from '../lib/mergeReadiness';
import type {
  GitHubCheckRun, GitHubChecksItemState, GitHubChecksRollupState, GitHubChecksSummary, GitHubCommitStatus,
  GitHubMergeBlocker, GitHubMergeReadiness, GitHubPullRequestChecksResponse, GitHubPullRequestDetail,
} from '../types';

export const CHECKS_PER_PAGE = 30;
type ChecksSection = 'checkRuns' | 'statuses';

export interface PullRequestChecksController {
  data: GitHubPullRequestChecksResponse | null;
  loading: boolean;
  error: string | null;
  moreBusy: ChecksSection | null;
  moreError: { section: ChecksSection; message: string } | null;
  reload: () => void;
  loadMoreCheckRuns: () => void;
  loadMoreStatuses: () => void;
}

function checksErrorText(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

/** Read PR/HEAD Checks + commit statuses independently from the G1 detail bundle. */
export function usePullRequestChecks(repoPath: string, number: number, refreshToken: unknown, authenticated: boolean, enabled: boolean): PullRequestChecksController {
  const [data, setData] = useState<GitHubPullRequestChecksResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [moreBusy, setMoreBusy] = useState<ChecksSection | null>(null);
  const [moreError, setMoreError] = useState<{ section: ChecksSection; message: string } | null>(null);
  const keyRef = useRef<string>('');
  const requestKey = repoPath + '\u0000' + String(number);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    if (keyRef.current !== requestKey) {
      keyRef.current = requestKey;
      setData(null);
      setMoreBusy(null);
      setMoreError(null);
    }
    setLoading(true); setError(null);
    gitApi.githubPullRequestChecks(repoPath, number, 1, CHECKS_PER_PAGE).then((result) => {
      if (!alive) return;
      setData(result);
      setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setData(null);
      setError(checksErrorText(caught, '读取 Checks 与提交状态失败，请稍后重试。'));
      setLoading(false);
    });
    return () => { alive = false; };
  }, [requestKey, refreshToken, authenticated, tick, repoPath, number, enabled]);

  function reload() { setMoreError(null); setTick((value) => value + 1); }

  function loadMoreCheckRuns() {
    if (!data || moreBusy) return;
    const nextPage = data.checkRuns.page + 1;
    const perPage = data.checkRuns.perPage || CHECKS_PER_PAGE;
    setMoreBusy('checkRuns'); setMoreError(null);
    gitApi.githubPullRequestChecks(repoPath, number, nextPage, perPage).then((result) => {
      setData((prev) => {
        if (!prev) return prev;
        const seen = new Set(prev.checkRuns.items.map((item) => item.id + ':' + item.name));
        const appended = result.checkRuns.items.filter((item) => !seen.has(item.id + ':' + item.name));
        return {
          ...prev,
          readiness: result.readiness || prev.readiness,
          pullRequest: result.pullRequest || prev.pullRequest,
          checks: result.checks || prev.checks,
          checkRuns: {
            items: [...prev.checkRuns.items, ...appended],
            page: result.checkRuns.page,
            perPage: result.checkRuns.perPage,
            hasMore: result.checkRuns.hasMore,
            totalCount: result.checkRuns.totalCount,
          },
          rateLimit: result.rateLimit ?? prev.rateLimit,
        };
      });
    }).catch((caught) => {
      setMoreError({ section: 'checkRuns', message: checksErrorText(caught, '加载更多 Checks 失败，请稍后重试。') });
    }).finally(() => { setMoreBusy(null); });
  }

  function loadMoreStatuses() {
    if (!data || moreBusy) return;
    const nextPage = data.statuses.page + 1;
    const perPage = data.statuses.perPage || CHECKS_PER_PAGE;
    setMoreBusy('statuses'); setMoreError(null);
    gitApi.githubPullRequestChecks(repoPath, number, nextPage, perPage).then((result) => {
      setData((prev) => {
        if (!prev) return prev;
        const seen = new Set(prev.statuses.items.map((item) => item.context));
        const appended = result.statuses.items.filter((item) => !seen.has(item.context));
        return {
          ...prev,
          readiness: result.readiness || prev.readiness,
          pullRequest: result.pullRequest || prev.pullRequest,
          checks: result.checks || prev.checks,
          statuses: {
            items: [...prev.statuses.items, ...appended],
            page: result.statuses.page,
            perPage: result.statuses.perPage,
            hasMore: result.statuses.hasMore,
            totalCount: result.statuses.totalCount,
          },
          rateLimit: result.rateLimit ?? prev.rateLimit,
        };
      });
    }).catch((caught) => {
      setMoreError({ section: 'statuses', message: checksErrorText(caught, '加载更多提交状态失败，请稍后重试。') });
    }).finally(() => { setMoreBusy(null); });
  }

  return { data, loading, error, moreBusy, moreError, reload, loadMoreCheckRuns, loadMoreStatuses };
}

const ITEM_STATE_LABELS: Record<GitHubChecksItemState, string> = {
  success: '成功', failure: '失败', pending: '进行中', skipped: '跳过', neutral: '中性', unknown: '未知',
};

function itemTone(state: GitHubChecksItemState): string {
  if (state === 'success') return 'is-approved';
  if (state === 'failure') return 'is-changes';
  if (state === 'pending') return 'is-open';
  return 'is-unknown';
}

function rollupTone(state: GitHubChecksRollupState): string {
  if (state === 'success') return 'is-approved';
  if (state === 'failure') return 'is-changes';
  if (state === 'pending') return 'is-open';
  return 'is-unknown';
}

function StateIcon({ state, size = 12 }: { state: GitHubChecksItemState | GitHubChecksRollupState; size?: number }) {
  if (state === 'success') return <CheckCircle2 size={size} aria-hidden="true" />;
  if (state === 'failure') return <XCircle size={size} aria-hidden="true" />;
  if (state === 'pending') return <Clock3 size={size} aria-hidden="true" />;
  if (state === 'skipped') return <MinusCircle size={size} aria-hidden="true" />;
  if (state === 'unchecked' || state === 'unknown') return <CircleAlert size={size} aria-hidden="true" />;
  return <CircleDot size={size} aria-hidden="true" />;
}

function stateLabel(state: GitHubChecksItemState | GitHubChecksRollupState): string {
  if (state === 'success' || state === 'failure' || state === 'pending' || state === 'skipped' || state === 'neutral' || state === 'unknown') {
    return ITEM_STATE_LABELS[state];
  }
  return GITHUB_CHECKS_ROLLUP_LABELS[state];
}

function blockerSeverityLabel(severity: GitHubMergeBlocker['severity']): string {
  if (severity === 'blocked') return '阻断';
  if (severity === 'pending') return '等待中';
  return '未知';
}

function CheckRunRow({ run }: { run: GitHubCheckRun }) {
  const href = run.detailsUrl || run.htmlUrl;
  return (
    <article className="github-check-item" data-check-run={run.name}>
      <span className={cn('github-pill', 'github-pr-state', itemTone(run.state))}><StateIcon state={run.state} />{stateLabel(run.state)}</span>
      <div className="github-check-item__copy">
        <strong>{run.name}</strong>
        <div className="github-check-item__meta">
          {run.outputTitle && run.outputTitle !== run.name ? <span>{run.outputTitle}</span> : null}
          {run.app ? <span>{run.app}</span> : null}
          {run.status !== 'completed' ? <span>状态：{run.status}</span> : null}
          {run.conclusion ? <span>结论：{run.conclusion}</span> : null}
          {run.completedAt || run.startedAt ? <time dateTime={run.completedAt || run.startedAt || undefined} title={absoluteTime(run.completedAt || run.startedAt)}>{relativeTime(run.completedAt || run.startedAt)}</time> : null}
        </div>
      </div>
      {href ? (
        <a className="github-check-item__link" href={href} target="_blank" rel="noopener noreferrer" aria-label={'在 GitHub 查看检查 ' + run.name}>在 GitHub 查看<ExternalLink size={11} aria-hidden="true" /></a>
      ) : <span className="github-check-item__nolink">无详情链接</span>}
    </article>
  );
}

function CommitStatusRow({ status }: { status: GitHubCommitStatus }) {
  const href = status.targetUrl;
  const when = status.updatedAt || status.createdAt;
  return (
    <article className="github-check-item" data-commit-status={status.context}>
      <span className={cn('github-pill', 'github-pr-state', itemTone(status.state))}><StateIcon state={status.state} />{stateLabel(status.state)}</span>
      <div className="github-check-item__copy">
        <strong>{status.context}</strong>
        <div className="github-check-item__meta">
          {status.description ? <span>{status.description}</span> : null}
          {status.creator ? <span>{status.creator}</span> : null}
          {status.rawState === 'error' ? <span>原始状态：error</span> : null}
          {when ? <time dateTime={when} title={absoluteTime(when)}>{relativeTime(when)}</time> : null}
        </div>
      </div>
      {href ? (
        <a className="github-check-item__link" href={href} target="_blank" rel="noopener noreferrer" aria-label={'在 GitHub 查看提交状态 ' + status.context}>在 GitHub 查看<ExternalLink size={11} aria-hidden="true" /></a>
      ) : <span className="github-check-item__nolink">无详情链接</span>}
    </article>
  );
}

function ChecksLoadMore({ label, busy, error, onClick }: { label: string; busy: boolean; error?: string | null; onClick: () => void }) {
  return (
    <div className="github-pr-more">
      {error ? <div className="form-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
      <button type="button" className="btn btn--secondary btn--small" onClick={onClick} disabled={busy}>
        {busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}{busy ? '正在加载…' : label}
      </button>
    </div>
  );
}

/**
 * Reusable readiness card with a slot for G2's merge/close actions.
 * In this branch it is rendered inside the Checks tab only; G2's PullRequestLifecycle
 * remains the sole readiness + actions panel in the PR hero, so the overview has no duplicate card.
 */
export function MergeReadinessCard({
  readiness, checks, loading, error, checksUrl, onViewChecks, onRetry, actions,
}: {
  readiness: GitHubMergeReadiness;
  checks: GitHubChecksSummary | null;
  loading?: boolean;
  error?: string | null;
  checksUrl?: string | null;
  onViewChecks?: () => void;
  onRetry?: () => void;
  actions?: ReactNode;
}) {
  const verdict = readiness.verdict;
  const verdictTone = verdict === 'ready' ? 'is-approved' : verdict === 'blocked' ? 'is-changes' : verdict === 'pending' ? 'is-open' : 'is-unknown';
  return (
    <section className={cn('github-merge-readiness', 'is-' + verdict)} aria-label="合并就绪判断" data-merge-verdict={verdict}>
      <header className="github-merge-readiness__head">
        <div className="github-merge-readiness__title">
          <span className="github-merge-readiness__mark"><ShieldCheck size={18} aria-hidden="true" /></span>
          <div>
            <h3>合并就绪判断 <span className={cn('github-pill', 'github-pr-state', verdictTone)}>{GITHUB_MERGE_VERDICT_LABELS[verdict]}</span></h3>
            <p className="github-pr-muted">只读判断：基于 GitHub 返回的合并性、Checks 与提交状态；Gitrail 不会重跑检查或绕过分支保护。</p>
          </div>
        </div>
        <div className="github-merge-readiness__actions">
          {onViewChecks ? <button type="button" className="btn btn--secondary btn--small" onClick={onViewChecks}>查看检查详情</button> : null}
          {checksUrl ? <a className="btn btn--ghost btn--small" href={checksUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} aria-hidden="true" />在 GitHub 查看检查</a> : null}
          {actions}
        </div>
      </header>
      {loading ? <div className="github-pr-checks__loading" role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" />正在读取 Checks 与提交状态…</div> : null}
      {error ? (
        <div className="github-pr-checks__error" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <span>无法读取 Checks 与提交状态：{error}</span>
          {onRetry ? <button type="button" className="btn btn--secondary btn--small" onClick={onRetry}>重试</button> : null}
        </div>
      ) : null}
      {checks ? (
        <div className="github-merge-readiness__checks">
          <span className={cn('github-pill', 'github-pr-state', rollupTone(checks.state))}><StateIcon state={checks.state} />{GITHUB_CHECKS_ROLLUP_LABELS[checks.state]}</span>
          <span className="github-merge-readiness__counts">
            成功 {checks.counts.success} · 失败 {checks.counts.failure} · 进行中 {checks.counts.pending} · 跳过 {checks.counts.skipped}
            {checks.counts.neutral > 0 ? ' · 中性 ' + checks.counts.neutral : ''}
            {checks.counts.unknown > 0 ? ' · 未知 ' + checks.counts.unknown : ''}
          </span>
        </div>
      ) : null}
      {readiness.blockers.length === 0 ? (
        <p className="github-merge-readiness__clear"><CheckCircle2 size={14} aria-hidden="true" />未发现已知阻断项。GitHub 仍会按分支保护规则做最终校验。</p>
      ) : (
        <ul className="github-merge-readiness__blockers" aria-label="合并阻断原因">
          {readiness.blockers.map((blocker) => (
            <li key={blocker.code} className={cn('github-merge-readiness__blocker', 'is-' + blocker.severity)} data-blocker={blocker.code}>
              <div className="github-merge-readiness__blocker-head">
                <strong>{blocker.label}</strong>
                <span className="github-merge-readiness__severity">{blockerSeverityLabel(blocker.severity)}</span>
                <code>{blocker.code}</code>
              </div>
              <p>{blocker.detail}</p>
              {blocker.items && blocker.items.length > 0 ? (
                <div className="github-merge-readiness__items">
                  {blocker.items.slice(0, 8).map((item, index) => (
                    item.url ? (
                      <a key={item.kind + item.name + index} href={item.url} target="_blank" rel="noopener noreferrer">{item.name}<ExternalLink size={10} aria-hidden="true" /></a>
                    ) : <span key={item.kind + item.name + index}>{item.name}</span>
                  ))}
                  {blocker.items.length > 8 ? <span>等 {blocker.items.length} 项</span> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function PullRequestChecksPanel({ controller, pullRequest }: {
  controller: PullRequestChecksController;
  pullRequest: Pick<GitHubPullRequestDetail, 'state' | 'draft' | 'merged' | 'mergeable' | 'mergeableState'>;
}) {
  const { data, loading, error, reload, moreBusy, moreError, loadMoreCheckRuns, loadMoreStatuses } = controller;
  const readiness = evaluateMergeReadiness({
    pullRequest: data ? data.pullRequest : pullRequest,
    checks: data ? data.checks : null,
  });
  if (!data) {
    return (
      <div className="github-pr-checks github-pr-checks--empty">
        <MergeReadinessCard readiness={readiness} checks={null} loading={loading} error={error} onRetry={reload} />
        {loading ? <div className="github-pr-loading" role="status"><LoaderCircle size={20} className="spin" aria-hidden="true" /><span>正在读取 Pull Request 的 Checks 与提交状态…</span></div> : null}
      </div>
    );
  }
  const checks = data.checks;
  const headSha = data.pullRequest.headSha;
  return (
    <div className="github-pr-checks">
      <MergeReadinessCard readiness={readiness} checks={checks} loading={loading} error={error} checksUrl={data.pullRequest.checksUrl} onRetry={reload} />
      {checks.notes.length > 0 ? (
        <div className="github-pr-checks__notes" role="note">
          {checks.notes.map((note, index) => (
            <p key={index}><CircleAlert size={14} aria-hidden="true" /><span>{note}</span></p>
          ))}
        </div>
      ) : null}
      <div className="github-pr-section github-pr-checks__section">
        <h3><ListChecks size={15} aria-hidden="true" />Checks 检查 <span className="github-count">{checks.checkRuns.total}</span></h3>
        <p className="github-pr-muted">读取当前 PR 最新提交 <code title={headSha}>{headSha.slice(0, 7)}</code> 的 Checks（每个名称只保留最新一次运行），共汇总 {checks.checkRuns.total} 项。</p>
        {data.checkRuns.items.length === 0 ? (
          <p className="github-pr-muted">{checks.sources.checkRuns.ok ? '该提交没有 Checks 检查。' : '当前无法读取 Checks 检查，已按“未检查”处理，不代表检查通过。'}</p>
        ) : (
          <div className="github-checks-list">
            {data.checkRuns.items.map((run) => <CheckRunRow key={run.id ? 'run-' + run.id : run.name + ':' + run.startedAt} run={run} />)}
          </div>
        )}
        {data.checkRuns.hasMore ? <ChecksLoadMore label="加载更多 Checks" busy={moreBusy === 'checkRuns'} error={moreError?.section === 'checkRuns' ? moreError.message : null} onClick={loadMoreCheckRuns} /> : null}
      </div>
      <div className="github-pr-section github-pr-checks__section">
        <h3><CircleDot size={15} aria-hidden="true" />Commit statuses 提交状态 <span className="github-count">{checks.statuses.total}</span></h3>
        <p className="github-pr-muted">每个 context 取最新提交状态，共汇总 {checks.statuses.total} 项。</p>
        {data.statuses.items.length === 0 ? (
          <p className="github-pr-muted">{checks.sources.statuses.ok ? '该提交没有提交状态（commit status）。' : '当前无法读取提交状态，已按“未检查”处理，不代表检查通过。'}</p>
        ) : (
          <div className="github-checks-list">
            {data.statuses.items.map((status) => <CommitStatusRow key={status.id ? 'status-' + status.id : status.context} status={status} />)}
          </div>
        )}
        {data.statuses.hasMore ? <ChecksLoadMore label="加载更多提交状态" busy={moreBusy === 'statuses'} error={moreError?.section === 'statuses' ? moreError.message : null} onClick={loadMoreStatuses} /> : null}
      </div>
      <p className="github-pr-checks__note">只读视图：Gitrail 不会重跑检查、取消检查或绕过分支保护；所有详情请在 GitHub 查看。</p>
    </div>
  );
}
