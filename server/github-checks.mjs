import { GitrailError } from './git.mjs';

export const CHECKS_DEFAULT_PER_PAGE = 30;
export const CHECKS_MAX_PER_PAGE = 100;
export const CHECKS_AGGREGATE_PAGE_SIZE = 100;
export const CHECKS_AGGREGATE_MAX_PAGES = 10;
export const CHECKS_AGGREGATE_LIMIT = CHECKS_AGGREGATE_PAGE_SIZE * CHECKS_AGGREGATE_MAX_PAGES;

const CHECK_COUNT_KEYS = ['success', 'failure', 'pending', 'skipped', 'neutral', 'unknown'];
const DEGRADE_MESSAGES = {
  anonymous: '当前为匿名读取或凭据权限不足，无法读取检查或提交状态。已按“未检查”处理，不代表检查通过；连接有权限的 GitHub 账号后可重试。',
  forbidden: '当前 GitHub 凭据没有读取检查或提交状态的权限（fine-grained 令牌需要 Checks 与 Commit statuses 的读取权限）。已按“未检查”处理，不代表检查通过。',
  not_found: 'GitHub 没有返回该提交的检查或提交状态（可能仓库未启用相关功能，或当前凭据无权访问）。已按“未检查”处理，不代表检查通过。',
  rate_limited: 'GitHub API 请求次数已达上限，暂时无法读取检查状态。已按“未检查”处理，不代表检查通过，请稍后重试。',
  timeout: '读取 GitHub 检查状态超时。已按“未检查”处理，不代表检查通过，请稍后重试。',
  network: '无法连接 GitHub 读取检查状态。已按“未检查”处理，不代表检查通过，请稍后重试。',
  bad_response: 'GitHub 返回了无法解析的检查状态数据。已按“未检查”处理，不代表检查通过，请稍后重试。',
  unsupported: 'GitHub 无法为这个提交返回检查或提交状态。已按“未检查”处理，不代表检查通过。',
};

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function numberOr(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeHttpsUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

export function emptyChecksCounts() {
  return { total: 0, success: 0, failure: 0, pending: 0, skipped: 0, neutral: 0, unknown: 0 };
}

function addToCounts(counts, state) {
  counts.total += 1;
  if (CHECK_COUNT_KEYS.includes(state)) counts[state] += 1;
  else counts.unknown += 1;
}

export function sumChecksCounts(left, right) {
  const total = emptyChecksCounts();
  for (const key of CHECK_COUNT_KEYS) total[key] = numberOr(left?.[key]) + numberOr(right?.[key]);
  total.total = numberOr(left?.total) + numberOr(right?.total);
  return total;
}

/** Map GitHub check-run status/conclusion to the unified check item state. */
export function normalizeCheckRunState(statusValue, conclusionValue) {
  const status = typeof statusValue === 'string' ? statusValue.trim().toLowerCase() : '';
  const conclusion = typeof conclusionValue === 'string' ? conclusionValue.trim().toLowerCase() : '';
  if (status && status !== 'completed') {
    if (['queued', 'in_progress', 'waiting', 'requested', 'pending'].includes(status)) return 'pending';
    return 'unknown';
  }
  if (!conclusion) return 'unknown';
  if (conclusion === 'success') return 'success';
  if (['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'].includes(conclusion)) return 'failure';
  if (conclusion === 'neutral') return 'neutral';
  if (conclusion === 'skipped') return 'skipped';
  return 'unknown';
}

/** Map GitHub commit status raw state to the unified check item state. */
export function normalizeCommitStatusState(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'success') return 'success';
  if (raw === 'failure' || raw === 'error') return 'failure';
  if (raw === 'pending') return 'pending';
  return 'unknown';
}

export function toCheckRun(data) {
  if (!data || typeof data !== 'object') return null;
  const status = stringOrNull(data.status)?.toLowerCase() || 'unknown';
  const conclusion = stringOrNull(data.conclusion)?.toLowerCase() || null;
  return {
    id: numberOr(data.id, 0),
    name: stringOrNull(data.name) || stringOrNull(data.output?.title) || '未命名检查',
    status,
    conclusion,
    state: normalizeCheckRunState(status, conclusion),
    htmlUrl: safeHttpsUrl(data.html_url),
    detailsUrl: safeHttpsUrl(data.details_url),
    app: stringOrNull(data.app?.name),
    outputTitle: stringOrNull(data.output?.title),
    startedAt: stringOrNull(data.started_at),
    completedAt: stringOrNull(data.completed_at),
  };
}

export function toCommitStatus(data) {
  if (!data || typeof data !== 'object') return null;
  const rawState = stringOrNull(data.state)?.toLowerCase() || 'unknown';
  return {
    id: numberOr(data.id, 0),
    context: stringOrNull(data.context) || '未命名状态',
    state: normalizeCommitStatusState(rawState),
    rawState,
    description: stringOrNull(data.description),
    targetUrl: safeHttpsUrl(data.target_url),
    creator: stringOrNull(data.creator?.login),
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at),
  };
}

export function checksItemRef(kind, item) {
  if (!item) return null;
  if (kind === 'check_run') {
    return {
      kind,
      name: item.name,
      state: item.state,
      status: item.conclusion || item.status || null,
      detail: item.outputTitle || item.app || null,
      url: item.detailsUrl || item.htmlUrl || null,
    };
  }
  return {
    kind: 'commit_status',
    name: item.context,
    state: item.state,
    status: item.rawState || null,
    detail: item.description || null,
    url: item.targetUrl || null,
  };
}

export function okChecksSource(truncated = false) {
  return {
    ok: true,
    reason: null,
    message: truncated ? '检查或提交状态数量超过单次汇总上限（' + CHECKS_AGGREGATE_LIMIT + ' 项），仅汇总了前 ' + CHECKS_AGGREGATE_LIMIT + ' 项；已按“未检查”处理不完整的结果，不代表检查通过。' : null,
    truncated: Boolean(truncated),
  };
}

export function degradedChecksSource(reason, message) {
  return {
    ok: false,
    reason,
    message: message || DEGRADE_MESSAGES[reason] || DEGRADE_MESSAGES.unsupported,
    truncated: false,
  };
}

/** Classify a read failure into a degraded checks source; null means unexpected (rethrow). */
export function checksFailureInfo(error, { authenticated = false } = {}) {
  if (!(error instanceof GitrailError)) return null;
  const code = String(error.code || '');
  const status = error.status;
  let reason = null;
  if (code === 'GITHUB_RATE_LIMITED' || status === 429) reason = 'rate_limited';
  else if (status === 401 || code === 'GITHUB_AUTH_INVALID') reason = authenticated ? 'forbidden' : 'anonymous';
  else if (status === 403 || code === 'GITHUB_FORBIDDEN') reason = authenticated ? 'forbidden' : 'anonymous';
  else if (status === 404 || code === 'GITHUB_REPO_NOT_FOUND' || code === 'GITHUB_NOT_FOUND') reason = 'not_found';
  else if (code === 'GITHUB_TIMEOUT') reason = 'timeout';
  else if (code === 'GITHUB_UNREACHABLE' || code === 'GITHUB_API_UNAVAILABLE') reason = 'network';
  else if (code === 'GITHUB_BAD_RESPONSE') reason = 'bad_response';
  else if (status === 422 || code === 'GITHUB_VALIDATION') reason = 'unsupported';
  if (!reason) return null;
  return { reason, message: DEGRADE_MESSAGES[reason] };
}

/**
 * Roll up all check runs (latest per name) and all latest commit statuses for the PR head.
 * Unknown/unreadable/truncated data never rolls up to success: it degrades to unchecked/unknown.
 */
export function summarizeChecks({ checkRuns = [], statuses = [], checkRunsSource, statusesSource, notes = [] } = {}) {
  const runCounts = emptyChecksCounts();
  const statusCounts = emptyChecksCounts();
  const issues = [];
  for (const run of Array.isArray(checkRuns) ? checkRuns : []) {
    if (!run) continue;
    addToCounts(runCounts, run.state);
    if (run.state !== 'success') { const ref = checksItemRef('check_run', run); if (ref) issues.push(ref); }
  }
  for (const status of Array.isArray(statuses) ? statuses : []) {
    if (!status) continue;
    addToCounts(statusCounts, status.state);
    if (status.state !== 'success') { const ref = checksItemRef('commit_status', status); if (ref) issues.push(ref); }
  }
  const counts = sumChecksCounts(runCounts, statusCounts);
  const runSource = checkRunsSource || okChecksSource(false);
  const statusSource = statusesSource || okChecksSource(false);
  const fullyRead = Boolean(runSource.ok && statusSource.ok && !runSource.truncated && !statusSource.truncated);
  let state;
  if (counts.failure > 0) state = 'failure';
  else if (counts.pending > 0) state = 'pending';
  else if (counts.unknown > 0) state = 'unknown';
  else if (!fullyRead) state = 'unchecked';
  else if (counts.total === 0) state = 'unchecked';
  else if (counts.success === 0) state = 'skipped';
  else state = 'success';
  const safeNotes = [];
  for (const note of [...(Array.isArray(notes) ? notes : []), runSource.message, statusSource.message]) {
    if (typeof note === 'string' && note.trim() && !safeNotes.includes(note)) safeNotes.push(note);
  }
  return {
    state,
    total: counts.total,
    counts,
    checkRuns: { total: runCounts.total, counts: runCounts },
    statuses: { total: statusCounts.total, counts: statusCounts },
    complete: fullyRead,
    sources: { checkRuns: runSource, statuses: statusSource },
    issues,
    notes: safeNotes,
  };
}

export function registerGitHubChecksRoutes(app, { wrap, rootOf, github, oauthStateReady }) {
  app.get('/api/github/pulls/:number/checks', wrap(async (req, res) => {
    if (oauthStateReady) await oauthStateReady;
    const root = await rootOf(req);
    const result = await github.getPullRequestChecks(root, req.params.number, {
      page: req.query?.page,
      perPage: req.query?.perPage,
    });
    res.json({ ok: true, ...result });
  }));
}
