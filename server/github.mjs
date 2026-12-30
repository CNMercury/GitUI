import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { APP_VERSION } from './version.mjs';
import { GitrailError, listRemotes, getRepoInfo, addRemote, pushBranchToRemote } from './git.mjs';
import { parseGitHubRemoteUrl } from './github-url.mjs';
import {
  parseIssueNumber, parseIssuePagination, parseIssueListState,
  normalizeNewIssueInput, normalizeIssueUpdateInput, validateIssueCommentBody,
  toIssueDetail, toIssueComment, toIssueLabel, toIssueAssignee, mapIssueValidation,
} from './github-issues.mjs';
import {
  CHECKS_DEFAULT_PER_PAGE, CHECKS_MAX_PER_PAGE, CHECKS_AGGREGATE_PAGE_SIZE, CHECKS_AGGREGATE_MAX_PAGES,
  toCheckRun, toCommitStatus, summarizeChecks, checksFailureInfo, okChecksSource, degradedChecksSource,
} from './github-checks.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_UPLOAD_BASE = 'https://uploads.github.com';
const DEFAULT_OAUTH_BASE = 'https://github.com';
export const DEFAULT_OAUTH_SCOPE = 'repo read:user';
const ACCEPT_HEADER = 'application/vnd.github+json';
const API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 15000;
export const RELEASE_ASSET_MAX_BYTES = 512 * 1024 * 1024;
const MAX_PATCH_CHARS = 30000;
const MAX_COMMENT_CHARS = 65536;
const MAX_REVIEW_COMMENTS = 50;
const MAX_ANON_THREAD_PAGES = 3;
const ANON_THREADS_NOTE = '当前为匿名读取：仅通过 REST 展示审查评论，无法获取讨论的已解决状态。连接 GitHub 账号后可查看解决状态并解决或重新打开讨论。';
const STALE_REVIEW_LINE_MESSAGE = '行内评论无法提交：所选代码行不在该提交的差异中（可能已过时）。请在刷新差异后重新选择行并提交，已填写的内容仍保留在输入框中。';
const PULL_NUMBER_PATTERN = /^[1-9]\d{0,9}$/;
const COMMIT_SHA_PATTERN = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const THREAD_NODE_ID_PATTERN = /^[A-Za-z0-9_+/=-]{8,512}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_+/=-]+$/;
const REVIEW_EVENTS = new Set(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']);
const DIFF_SIDES = new Set(['LEFT', 'RIGHT']);
const PULL_REQUEST_REVIEW_THREADS_QUERY = [
  'query PullRequestReviewThreads($owner: String!, $repo: String!, $number: Int!, $first: Int!, $after: String) {',
  '  repository(owner: $owner, name: $repo) {',
  '    pullRequest(number: $number) {',
  '      id',
  '      reviewThreads(first: $first, after: $after) {',
  '        totalCount',
  '        pageInfo { hasNextPage endCursor }',
  '        nodes {',
  '          id',
  '          isResolved',
  '          isOutdated',
  '          path',
  '          line',
  '          startLine',
  '          diffSide',
  '          resolvedBy { login }',
  '          comments(first: 100) {',
  '            totalCount',
  '            pageInfo { hasNextPage endCursor }',
  '            nodes {',
  '              id',
  '              databaseId',
  '              body',
  '              createdAt',
  '              updatedAt',
  '              url',
  '              author { login avatarUrl }',
  '              replyTo { databaseId }',
  '              commit { oid }',
  '              originalCommit { oid }',
  '              path',
  '              line',
  '              originalLine',
  '              startLine',
  '              diffSide',
  '              diffHunk',
  '            }',
  '          }',
  '        }',
  '      }',
  '    }',
  '  }',
  '  rateLimit { cost remaining resetAt limit }',
  '}',
].join('\n');
const RESOLVE_REVIEW_THREAD_MUTATION = [
  'mutation ResolveReviewThread($threadId: ID!) {',
  '  resolveReviewThread(input: { threadId: $threadId }) {',
  '    thread { id isResolved }',
  '  }',
  '  rateLimit { cost remaining resetAt limit }',
  '}',
].join('\n');
const UNRESOLVE_REVIEW_THREAD_MUTATION = [
  'mutation UnresolveReviewThread($threadId: ID!) {',
  '  unresolveReviewThread(input: { threadId: $threadId }) {',
  '    thread { id isResolved }',
  '  }',
  '  rateLimit { cost remaining resetAt limit }',
  '}',
].join('\n');
const MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);
const PULL_REQUEST_MERGE_READINESS_QUERY = [
  'query PullRequestMergeReadiness($owner: String!, $repo: String!, $number: Int!) {',
  '  repository(owner: $owner, name: $repo) {',
  '    pullRequest(number: $number) {',
  '      id',
  '      mergeable',
  '      mergeStateStatus',
  '      isDraft',
  '      state',
  '      merged',
  '      baseRefName',
  '      baseRefOid',
  '      headRefName',
  '      headRefOid',
  '    }',
  '  }',
  '  rateLimit { cost remaining resetAt limit }',
  '}',
].join('\n');
const CONVERT_PULL_REQUEST_TO_DRAFT_MUTATION = [
  'mutation ConvertPullRequestToDraft($pullRequestId: ID!) {',
  '  convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) {',
  '    pullRequest { id isDraft }',
  '  }',
  '  rateLimit { cost remaining resetAt limit }',
  '}',
].join('\n');
const MARK_PULL_REQUEST_READY_FOR_REVIEW_MUTATION = [
  'mutation MarkPullRequestReadyForReview($pullRequestId: ID!) {',
  '  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {',
  '    pullRequest { id isDraft }',
  '  }',
  '  rateLimit { cost remaining resetAt limit }',
  '}',
].join('\n');

// Turn an upload byte stream into a fetch body that is counted and cut off at
// the same limit as the buffered path. The source is not read until fetch
// pulls from this stream, i.e. after validation and credential resolution.
function limitedUploadStream(source, { expectedBytes = null, maxBytes = RELEASE_ASSET_MAX_BYTES }, onFailure) {
  const iterator = source[Symbol.asyncIterator]();
  let total = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        const step = await iterator.next();
        if (step.done) {
          if (total === 0) throw new GitrailError('产物文件为空，GitHub 不接受 0 字节的 Release 附件。', { code: 'GITHUB_INVALID_RELEASE_ASSET' });
          if (expectedBytes !== null && total !== expectedBytes) throw new GitrailError('上传内容与 Content-Length 不一致，已中止上传。', { status: 400, code: 'GITHUB_UPLOAD_LENGTH_MISMATCH' });
          controller.close();
          return;
        }
        const value = step.value;
        const chunk = typeof value === 'string' ? Buffer.from(value) : (value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(value));
        total += chunk.byteLength;
        if (total > maxBytes) throw new GitrailError('产物文件超过 512 MB 的上限，请压缩或拆分后再上传。', { status: 413, code: 'RELEASE_ASSET_TOO_LARGE' });
        controller.enqueue(chunk);
      } catch (error) {
        const failure = error instanceof GitrailError ? error : new GitrailError('读取上传内容时连接中断，请重试。', { status: 400, code: 'GITHUB_UPLOAD_STREAM_ERROR' });
        onFailure(failure);
        controller.error(failure);
      }
    },
    async cancel() { try { if (typeof iterator.return === 'function') await iterator.return(); } catch {} },
  });
}

function emptyAuth() {
  return { authenticated: false, login: null, name: null, avatarUrl: null, htmlUrl: null, source: null, invalid: false };
}

function numberOr(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function safeHttpsUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

function safeGitHubHtmlUrl(value, fallback) {
  try {
    const url = new URL(String(value));
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (url.protocol === 'https:' && host === 'github.com') return url.href;
  } catch {}
  return fallback;
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : null;
}

function rateFromHeaders(headers) {
  const remaining = Number(headerValue(headers, 'x-ratelimit-remaining'));
  const limit = Number(headerValue(headers, 'x-ratelimit-limit'));
  const reset = Number(headerValue(headers, 'x-ratelimit-reset'));
  if (!Number.isFinite(remaining) || headerValue(headers, 'x-ratelimit-remaining') === null) return null;
  return {
    remaining: Math.max(0, remaining),
    limit: Number.isFinite(limit) && limit > 0 ? limit : 0,
    resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
  };
}

function mergeRateLimit(current, next) {
  if (!current) return next || null;
  if (!next) return current;
  return next.remaining <= current.remaining ? next : current;
}

function sourceIdentity(source, user) {
  const login = stringOrNull(user?.login);
  return {
    authenticated: true,
    login,
    name: stringOrNull(user?.name),
    avatarUrl: safeHttpsUrl(user?.avatar_url),
    htmlUrl: safeGitHubHtmlUrl(user?.html_url, login ? 'https://github.com/' + encodeURIComponent(login) : null),
    source,
    invalid: false,
  };
}

function resetHint(rateLimit) {
  if (!rateLimit?.resetAt) return '';
  const date = new Date(rateLimit.resetAt);
  if (Number.isNaN(date.getTime())) return '';
  try { return '（配额预计在 ' + date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + ' 重置）'; } catch { return ''; }
}

function flattenedValidation(payload) {
  if (!Array.isArray(payload?.errors)) return [];
  return payload.errors.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') return [entry.field, entry.message || entry.code].filter(Boolean).join('：');
    return '';
  }).filter(Boolean);
}

function createApiError(status, payload, context = {}) {
  const raw = typeof payload?.message === 'string' ? payload.message.trim() : '';
  const validationDetails = flattenedValidation(payload);
  const detail = [raw, ...validationDetails].filter(Boolean).join(' | ').slice(0, 3000) || null;
  const rate = context.rateLimit || null;
  const authSource = typeof context.authSource === 'string' ? context.authSource : null;
  const oauthScope = typeof context.oauthScope === 'string' && context.oauthScope.trim() ? context.oauthScope.trim() : DEFAULT_OAUTH_SCOPE;
  let code = 'GITHUB_API_ERROR';
  let message = 'GitHub API 请求失败（HTTP ' + status + '）。';
  let outStatus = status;

  if (status === 401) {
    code = 'GITHUB_AUTH_INVALID';
    outStatus = 401;
    message = 'GitHub 凭据无效或已过期，请重新连接 GitHub。';
  } else if ((status === 403 && (rate?.remaining === 0 || /rate limit|secondary rate/i.test(raw))) || status === 429) {
    code = 'GITHUB_RATE_LIMITED';
    outStatus = 429;
    message = 'GitHub API 请求次数已达上限，请稍后重试' + resetHint(rate) + '。'
      + (authSource ? '已连接的 GitHub 账号同样受配额限制，请等待配额重置。' : '连接 GitHub 账号可获得更高配额。');
  } else if (status === 403) {
    code = 'GITHUB_FORBIDDEN';
    outStatus = 403;
    const oauthHint = authSource === 'oauth'
      ? '当前使用 GitHub 账号授权（申请的 scope：' + oauthScope + '）；若仍被拒绝，请检查组织权限、仓库规则或 SAML SSO 授权。'
      : '';
    if (context.forbiddenMessage) {
      message = context.forbiddenMessage + (oauthHint ? ' ' + oauthHint : '');
    } else if (authSource === 'oauth') {
      message = (/not accessible|resource not accessible|permission/i.test(raw)
        ? 'GitHub 拒绝了这次操作。'
        : '当前 GitHub 账号无权执行此操作，请确认你拥有该仓库的访问权限。') + oauthHint;
    } else {
      message = /not accessible|resource not accessible|permission/i.test(raw)
        ? '当前 GitHub 凭据缺少执行此操作所需的权限。读取私有仓库至少需要 Contents 读取（classic：repo）；创建 Pull Request 需要 Pull requests 写入；发布 Release 及附件需要 Contents 写入；创建仓库需要 Administration 或 Repository creation 写入（classic：repo）。'
        : '当前 GitHub 凭据无权执行此操作，请确认你拥有该仓库的访问权限。';
    }
  } else if (status === 404) {
    code = context.notFoundCode || 'GITHUB_REPO_NOT_FOUND';
    outStatus = 404;
    message = context.notFoundMessage || '找不到请求的 GitHub 资源，可能是私有内容，或当前凭据无权访问。';
  } else if (status === 410) {
    code = context.goneCode || 'GITHUB_GONE';
    outStatus = 410;
    message = context.goneMessage || '请求的 GitHub 资源已被删除或转移，请刷新后重试。';
  } else if (status === 422) {
    code = 'GITHUB_VALIDATION';
    outStatus = 422;
    const mapped = typeof context.mapValidationMessage === 'function' ? context.mapValidationMessage(payload) : null;
    if (mapped) {
      message = mapped;
      const mappedCode = typeof context.mapValidationCode === 'function' ? context.mapValidationCode(payload) : null;
      if (typeof mappedCode === 'string' && mappedCode) code = mappedCode;
    } else {
      message = 'GitHub 拒绝了该请求' + (raw && raw !== 'Validation Failed' ? '：' + raw : '。');
      if (validationDetails.length > 0) message += ' ' + validationDetails.slice(0, 3).join('；');
    }
  } else if (status >= 500) {
    outStatus = 502;
    code = 'GITHUB_API_UNAVAILABLE';
    message = 'GitHub 服务暂时不可用（HTTP ' + status + '），请稍后重试。';
  }

  const override = typeof context.mapError === 'function' ? context.mapError(status, payload) : null;
  if (override && typeof override.message === 'string' && override.message && typeof override.code === 'string' && override.code) {
    const error = new GitrailError(override.message, { status: Number.isInteger(override.status) ? override.status : outStatus, code: override.code, detail });
    error.rateLimit = rate;
    return error;
  }

  const error = new GitrailError(message, { status: outStatus, code, detail });
  error.rateLimit = rate;
  return error;
}

function linkHasNext(link) {
  return typeof link === 'string' && /rel="?next"?/.test(link);
}

function mergeGraphqlRateLimit(headersRate, payloadRate) {
  let fromPayload = null;
  if (payloadRate && typeof payloadRate === 'object' && typeof payloadRate.remaining === 'number' && Number.isFinite(payloadRate.remaining)) {
    const reset = typeof payloadRate.resetAt === 'string' && !Number.isNaN(new Date(payloadRate.resetAt).getTime()) ? new Date(payloadRate.resetAt).toISOString() : null;
    fromPayload = {
      remaining: Math.max(0, payloadRate.remaining),
      limit: typeof payloadRate.limit === 'number' && Number.isFinite(payloadRate.limit) && payloadRate.limit > 0 ? payloadRate.limit : 0,
      resetAt: reset,
    };
  }
  return mergeRateLimit(headersRate || null, fromPayload);
}

function isStaleReviewLinePayload(payload) {
  const text = [payload?.message, ...flattenedValidation(payload)].filter(Boolean).join(' ').toLowerCase();
  if (!text) return false;
  if (/line must be part of the diff|line is not part of the diff|pull_request_review_thread\.line/.test(text)) return true;
  return /(?:start_line|start_side|\bline\b)/.test(text) && /diff|hunk|outdated|stale/.test(text);
}

function mapReviewValidation(payload) {
  return isStaleReviewLinePayload(payload) ? STALE_REVIEW_LINE_MESSAGE : null;
}

function mapReviewValidationCode(payload) {
  return isStaleReviewLinePayload(payload) ? 'GITHUB_REVIEW_LINE_INVALID' : null;
}

function invalidReview(message) { return new GitrailError(message, { status: 400, code: 'GITHUB_INVALID_REVIEW' }); }
function invalidComment(message) { return new GitrailError(message, { status: 400, code: 'GITHUB_INVALID_COMMENT' }); }
function invalidThread(message) { return new GitrailError(message, { status: 400, code: 'GITHUB_INVALID_THREAD' }); }

function validatePullNumber(value) {
  const raw = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  if (!PULL_NUMBER_PATTERN.test(raw) || Number(raw) > 2147483647) {
    throw new GitrailError('Pull Request 编号无效，请刷新页面后重试。', { status: 400, code: 'GITHUB_INVALID_PULL_REQUEST' });
  }
  return Number(raw);
}

function parseBoundedInteger(value, fallback, min, max, errorCode, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const raw = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim() : '');
  if (!/^\d+$/.test(raw)) throw new GitrailError(label + ' 无效：必须是 ' + min + '–' + max + ' 的整数。', { status: 400, code: errorCode });
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new GitrailError(label + ' 无效：必须是 ' + min + '–' + max + ' 的整数。', { status: 400, code: errorCode });
  }
  return parsed;
}

function validateCursor(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 512 || !CURSOR_PATTERN.test(value)) {
    throw new GitrailError('分页游标无效，请刷新页面后重试。', { status: 400, code: 'GITHUB_INVALID_CURSOR' });
  }
  return value;
}

function validateBodyText(value, { label, required, factory }) {
  if (value === undefined || value === null) {
    if (required) throw factory('请填写' + label + '。');
    return '';
  }
  if (typeof value !== 'string') throw factory(label + '必须是文本。');
  if (required && !value.trim()) throw factory('请填写' + label + '。');
  if (value.length > MAX_COMMENT_CHARS) throw factory(label + '不能超过 ' + MAX_COMMENT_CHARS + ' 个字符。');
  return value;
}

function validateFilePath(value, factory) {
  if (typeof value !== 'string') throw factory('文件路径无效。');
  const filePath = value.trim();
  if (!filePath || filePath.length > 4096) throw factory('文件路径无效：不能为空且不能超过 4096 个字符。');
  if (/[\x00-\x1f\x7f\\:]/.test(filePath)) throw factory('文件路径无效：不能包含控制字符、反斜杠或冒号。');
  if (filePath.startsWith('/') || filePath.endsWith('/')) throw factory('文件路径无效：必须是仓库内的相对路径。');
  const segments = filePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) throw factory('文件路径无效：不能包含空路径段、"." 或 ".."。');
  return filePath;
}

function validateCommitSha(value, factory, required) {
  if (value === undefined || value === null || value === '') {
    if (required) throw factory('提交 SHA 无效：必须是 40 或 64 位十六进制字符串。');
    return null;
  }
  if (typeof value !== 'string' || !COMMIT_SHA_PATTERN.test(value)) throw factory('提交 SHA 无效：必须是 40 或 64 位十六进制字符串。');
  return value.toLowerCase();
}

function validateLineNumber(value, factory, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1000000) {
    throw factory(label + '无效：必须是 1–1000000 的整数。');
  }
  return value;
}

function validateDiffSide(value, factory, label = '行内评论的 side ') {
  if (typeof value !== 'string' || !DIFF_SIDES.has(value)) throw factory(label + '无效：必须是 LEFT 或 RIGHT。');
  return value;
}

function validateRange(startLineValue, startSideValue, line, factory) {
  let startLine = null;
  let startSide = null;
  if (startLineValue !== undefined && startLineValue !== null) {
    startLine = validateLineNumber(startLineValue, factory, '行内评论的起始行号');
    if (startLine > line) throw factory('行内评论的起始行号不能大于结束行号。');
    if (startSideValue === undefined || startSideValue === null) throw factory('多行行内评论必须同时提供 startSide。');
    startSide = validateDiffSide(startSideValue, factory, '行内评论的 startSide ');
  } else if (startSideValue !== undefined && startSideValue !== null) {
    throw factory('提供 startSide 时必须同时提供 startLine。');
  }
  return { startLine, startSide };
}

function validateReviewCommentInput(comment, factory) {
  if (!comment || typeof comment !== 'object' || Array.isArray(comment)) throw factory('行内评论格式无效。');
  const filePath = validateFilePath(comment.filePath, factory);
  const line = validateLineNumber(comment.line, factory, '行内评论的行号');
  const side = validateDiffSide(comment.side, factory);
  const body = validateBodyText(comment.body, { label: '行内评论内容', required: true, factory });
  const range = validateRange(comment.startLine, comment.startSide, line, factory);
  const commitId = validateCommitSha(comment.commitId, factory, false);
  return { filePath, line, side, body, startLine: range.startLine, startSide: range.startSide, commitId };
}

function restReviewCommentPayload(comment) {
  const payload = { path: comment.filePath, line: comment.line, side: comment.side, body: comment.body };
  if (comment.startLine !== null) { payload.start_line = comment.startLine; payload.start_side = comment.startSide; }
  return payload;
}

function validatePositiveId(value, factory, label) {
  const raw = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim() : '');
  if (!/^[1-9]\d{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw factory(label + '无效。');
  return Number(raw);
}

function rethrowPullNotFound(error, number, notFound = {}) {
  if (error instanceof GitrailError && error.status === 404 && error.code === 'GITHUB_REPO_NOT_FOUND') {
    const mapped = new GitrailError(notFound.message || ('找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。'), { status: 404, code: notFound.code || 'GITHUB_PULL_REQUEST_NOT_FOUND', detail: error.detail });
    mapped.rateLimit = error.rateLimit || null;
    return mapped;
  }
  return error;
}

function mapPullRequestValidation(payload) {
  const raw = String(payload?.message || '').toLowerCase();
  const entries = Array.isArray(payload?.errors) ? payload.errors : [];
  const details = flattenedValidation(payload).join(' ').toLowerCase();
  const text = raw + ' ' + details;
  if (text.includes('already exists')) return '这个 Pull Request 已经存在：这两个分支之间已有开放的 Pull Request。';
  if (text.includes('no commits between')) return '源分支与目标分支之间没有新的提交，无法创建 Pull Request。';
  if (entries.some((entry) => entry && typeof entry === 'object' && entry.field === 'head') || /\bhead\b/.test(text)) return '无法创建 Pull Request：源分支不存在或尚未推送到 GitHub。请先推送源分支。';
  if (entries.some((entry) => entry && typeof entry === 'object' && entry.field === 'base') || /\bbase\b/.test(text)) return '无法创建 Pull Request：目标分支在 GitHub 上不存在。请确认目标分支名称。';
  return null;
}

function mapRepositoryValidation(payload) {
  const text = [payload?.message, ...flattenedValidation(payload)].filter(Boolean).join(' ').toLowerCase();
  if (/already exists/.test(text)) return '你名下已经有一个同名仓库。请换一个仓库名称，或先到 GitHub 管理已有仓库。';
  if (/name.*(invalid|reserved|not available)|invalid name/.test(text)) return '仓库名称无效，请使用 ASCII 字母、数字、点、下划线和连字符。';
  return null;
}

function invalidMerge(message) { return new GitrailError(message, { status: 400, code: 'GITHUB_INVALID_MERGE' }); }
function invalidPullState(message) { return new GitrailError(message, { status: 400, code: 'GITHUB_INVALID_PULL_STATE' }); }

function pullPayloadText(payload) {
  return [payload?.message, ...flattenedValidation(payload)].filter(Boolean).join(' ').toLowerCase();
}

// Map REST merge failures to explicit, non-optimistic outcomes. 405/409/422 and
// branch protection are all failures: callers must refresh instead of assuming
// the merge happened. Rate limits, auth and 404 are handled by createApiError.
function mapMergeError(status, payload) {
  if (status === 405) {
    return {
      status: 405,
      code: 'GITHUB_MERGE_BLOCKED',
      message: 'GitHub 拒绝合并：Pull Request 当前不可合并。可能原因包括存在合并冲突、草稿状态、必需审查或状态检查未满足、分支保护规则，或所选合并方式不被仓库允许。请刷新合并就绪状态后重试。',
    };
  }
  if (status === 409) {
    return {
      status: 409,
      code: 'GITHUB_MERGE_CONFLICT',
      message: 'GitHub 拒绝合并：Pull Request 或目标分支在确认后发生了变化，或当前存在冲突。请刷新详情和合并就绪状态，确认最新提交后重试。',
    };
  }
  if (status === 422) {
    return {
      status: 422,
      code: 'GITHUB_MERGE_BLOCKED',
      message: 'GitHub 拒绝了此次合并：Pull Request 可能不可合并、源分支已更新，或当前提交不满足合并条件。请刷新合并就绪状态后重试。',
    };
  }
  if (status === 403) {
    const text = pullPayloadText(payload);
    if (/protect|required|review|status check|merge method|not allowed|merge commit|squash|rebase|blocked/.test(text)) {
      return {
        status: 403,
        code: 'GITHUB_BRANCH_PROTECTION',
        message: 'GitHub 分支保护规则或仓库合并设置阻止了此次合并。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic），并满足必需审查、状态检查等分支保护要求。',
      };
    }
    return {
      status: 403,
      code: 'GITHUB_FORBIDDEN',
      message: '当前 GitHub 凭据没有合并这个 Pull Request 的权限，或分支保护规则不允许合并。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
    };
  }
  return null;
}

function mapPullStateError(status, payload) {
  const text = pullPayloadText(payload);
  if (status === 409) {
    return {
      status: 409,
      code: 'GITHUB_PULL_STATE_CONFLICT',
      message: 'GitHub 拒绝更改 Pull Request 状态：状态已在其他地方发生变化，请刷新详情后重试。',
    };
  }
  if (status === 422) {
    if (/merged|reopen|closed/.test(text)) {
      return {
        status: 409,
        code: 'GITHUB_PULL_STATE_CONFLICT',
        message: 'GitHub 拒绝更改 Pull Request 状态：已合并的 Pull Request 不能重新打开，或当前状态不允许该操作。请刷新详情后重试。',
      };
    }
    return {
      status: 422,
      code: 'GITHUB_VALIDATION',
      message: 'GitHub 拒绝了 Pull Request 状态更新。请刷新详情后重试。',
    };
  }
  return null;
}

function encodeBranchRef(branch) {
  return branch.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

function validateReleaseTag(value) {
  const tag = String(value || '').trim();
  if (!tag) throw new GitrailError('请填写版本标签，例如 v1.4.0。', { code: 'GITHUB_INVALID_RELEASE' });
  if (tag.length > 250 || tag.startsWith('-') || tag === '@' || tag.includes('..') || tag.includes('@{') || tag.endsWith('.') || tag.endsWith('/') || tag.startsWith('/') || tag.includes('//') || /[\s~^:?*\\\[\]\x00-\x1f\x7f]/.test(tag)) {
    throw new GitrailError('版本标签不是有效的 Git 标签名，请使用例如 v1.4.0 的名称。', { code: 'GITHUB_INVALID_RELEASE' });
  }
  return tag;
}

function validateReleaseAssetName(value) {
  const name = String(value || '').trim();
  if (!name || name.length > 255 || name === '.' || name === '..' || /[\\/\x00-\x1f\x7f]/.test(name)) {
    throw new GitrailError('产物文件名无效，不能为空、超过 255 个字符或包含路径分隔符。', { code: 'GITHUB_INVALID_RELEASE_ASSET' });
  }
  return name;
}

function normalizeAssetContentType(value) {
  const raw = String(value || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,127}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/.test(raw) ? raw : 'application/octet-stream';
}

function mapReleaseValidation(payload) {
  const text = [payload?.message, ...flattenedValidation(payload)].filter(Boolean).join(' ').toLowerCase();
  if (text.includes('already_exists') || text.includes('already exists')) return '这个标签已经有一个 GitHub Release。请更换版本标签，或到 GitHub 上编辑已有的 Release。';
  if (text.includes('tag_name') && (text.includes('invalid') || text.includes('not a valid'))) return '版本标签不是有效的 Git 标签名，请使用例如 v1.4.0 的名称。';
  if (text.includes('reference does not exist') || text.includes('target_commitish')) return '目标分支或提交在 GitHub 上不存在。请先把目标分支推送到 GitHub，再发布版本。';
  return null;
}

function mapReleaseAssetValidation(payload) {
  const text = [payload?.message, ...flattenedValidation(payload)].filter(Boolean).join(' ').toLowerCase();
  if (text.includes('already_exists') || text.includes('already exists')) return '这个 Release 已经有一个同名附件。请修改产物文件名后重试，或先到 GitHub 上删除旧附件。';
  if (text.includes('too large') || text.includes('too_large')) return '产物文件超过 GitHub 对单个 Release 附件的大小限制（2 GB）。';
  if (text.includes('unsupported') || text.includes('content type')) return 'GitHub 不接受这个产物的类型或格式，请检查文件后重试。';
  return null;
}

function normalizeOAuthClientId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9._-]{6,100}$/.test(id) ? id : null;
}

function validateBranchName(value, label) {
  const name = String(value || '').trim();
  if (!name) throw new GitrailError('请选择 Pull Request 的' + label + '。', { code: 'GITHUB_INVALID_PR' });
  if (name.startsWith('-') || name === '@' || name.includes('..') || name.includes('@{') || name.endsWith('.') || name.endsWith('/') || name.startsWith('/') || name.includes('//') || /[\s~^:?*\\\[\]\x00-\x1f\x7f]/.test(name) || name.length > 255) {
    throw new GitrailError(label + '名称不合法，请使用有效的 Git 分支名。', { code: 'GITHUB_INVALID_PR' });
  }
  return name;
}

function toRepository(data, remote) {
  const value = data && typeof data === 'object' ? data : {};
  const owner = stringOrNull(value.owner?.login) || remote.owner;
  const name = stringOrNull(value.name) || remote.repo;
  const fullName = owner + '/' + name;
  return {
    id: numberOr(value.id),
    name,
    fullName,
    owner,
    description: stringOrNull(value.description),
    htmlUrl: safeGitHubHtmlUrl(value.html_url, remote.webUrl),
    defaultBranch: stringOrNull(value.default_branch) || 'main',
    private: Boolean(value.private),
    archived: Boolean(value.archived),
    fork: Boolean(value.fork),
    stars: numberOr(value.stargazers_count),
    forks: numberOr(value.forks_count),
    watchers: numberOr(value.subscribers_count, numberOr(value.watchers_count)),
    openIssuesCount: numberOr(value.open_issues_count),
    language: stringOrNull(value.language),
    updatedAt: stringOrNull(value.updated_at),
    pushedAt: stringOrNull(value.pushed_at),
  };
}

function toPullRequest(data, remote) {
  if (!data || typeof data !== 'object') return null;
  const number = numberOr(data.number, NaN);
  if (!Number.isFinite(number) || number <= 0) return null;
  const title = stringOrNull(data.title);
  if (!title) return null;
  const fallbackUrl = remote.webUrl + '/pull/' + number;
  return {
    number,
    title,
    htmlUrl: safeGitHubHtmlUrl(data.html_url, fallbackUrl),
    author: stringOrNull(data.user?.login) || '未知作者',
    headBranch: stringOrNull(data.head?.ref) || stringOrNull(data.head?.label) || '未知分支',
    baseBranch: stringOrNull(data.base?.ref) || stringOrNull(data.base?.label) || '未知分支',
    draft: Boolean(data.draft),
    state: stringOrNull(data.state) || 'open',
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at) || stringOrNull(data.created_at),
    comments: numberOr(data.comments),
  };
}

function toPullRequestDetail(data, remote) {
  if (!data || typeof data !== 'object') return null;
  const number = numberOr(data.number, NaN);
  const title = stringOrNull(data.title);
  if (!Number.isFinite(number) || number <= 0 || !title) return null;
  const labels = Array.isArray(data.labels)
    ? data.labels.map((label) => typeof label === 'string' ? label : stringOrNull(label?.name)).filter(Boolean).slice(0, 20)
    : [];
  const requestedReviewers = [];
  if (Array.isArray(data.requested_reviewers)) {
    for (const reviewer of data.requested_reviewers) { const login = stringOrNull(reviewer?.login); if (login) requestedReviewers.push(login); }
  }
  if (Array.isArray(data.requested_teams)) {
    for (const team of data.requested_teams) { const slug = stringOrNull(team?.slug); if (slug) requestedReviewers.push(slug); }
  }
  return {
    number,
    title,
    body: typeof data.body === 'string' ? data.body : null,
    htmlUrl: safeGitHubHtmlUrl(data.html_url, remote.webUrl + '/pull/' + number),
    author: stringOrNull(data.user?.login) || '未知作者',
    authorAvatarUrl: safeHttpsUrl(data.user?.avatar_url),
    state: stringOrNull(data.state) || 'open',
    draft: Boolean(data.draft),
    merged: Boolean(data.merged),
    mergeable: typeof data.mergeable === 'boolean' ? data.mergeable : null,
    mergeableState: stringOrNull(data.mergeable_state),
    headBranch: stringOrNull(data.head?.ref) || '未知分支',
    headSha: stringOrNull(data.head?.sha) || '',
    headRepo: stringOrNull(data.head?.repo?.full_name),
    baseBranch: stringOrNull(data.base?.ref) || '未知分支',
    baseSha: stringOrNull(data.base?.sha) || '',
    baseRepo: stringOrNull(data.base?.repo?.full_name),
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at) || stringOrNull(data.created_at),
    closedAt: stringOrNull(data.closed_at),
    mergedAt: stringOrNull(data.merged_at),
    comments: numberOr(data.comments),
    reviewComments: numberOr(data.review_comments),
    commits: numberOr(data.commits),
    additions: numberOr(data.additions),
    deletions: numberOr(data.deletions),
    changedFiles: numberOr(data.changed_files),
    labels,
    requestedReviewers: requestedReviewers.slice(0, 20),
  };
}

function toPullRequestFile(data) {
  if (!data || typeof data !== 'object') return null;
  const filename = stringOrNull(data.filename);
  if (!filename) return null;
  let patch = typeof data.patch === 'string' ? data.patch : null;
  let patchTruncated = false;
  if (patch && patch.length > MAX_PATCH_CHARS) {
    let cut = patch.slice(0, MAX_PATCH_CHARS);
    const lastNewline = cut.lastIndexOf('\n');
    if (lastNewline > 0) cut = cut.slice(0, lastNewline);
    patch = cut;
    patchTruncated = true;
  }
  return {
    filename,
    previousFilename: stringOrNull(data.previous_filename),
    status: stringOrNull(data.status) || 'modified',
    additions: numberOr(data.additions),
    deletions: numberOr(data.deletions),
    changes: numberOr(data.changes),
    sha: stringOrNull(data.sha),
    patch,
    patchTruncated,
    blobUrl: safeHttpsUrl(data.blob_url),
    rawUrl: safeHttpsUrl(data.raw_url),
  };
}

function toPullRequestCommit(data, remote, number) {
  if (!data || typeof data !== 'object') return null;
  const sha = stringOrNull(data.sha);
  if (!sha) return null;
  const message = typeof data.commit?.message === 'string' ? data.commit.message : '';
  return {
    sha,
    shortSha: sha.slice(0, 7),
    message,
    subject: message.split('\n')[0] || '',
    author: stringOrNull(data.commit?.author?.name) || stringOrNull(data.author?.login) || '未知作者',
    authorEmail: stringOrNull(data.commit?.author?.email),
    authorLogin: stringOrNull(data.author?.login),
    authorAvatarUrl: safeHttpsUrl(data.author?.avatar_url),
    date: stringOrNull(data.commit?.author?.date) || stringOrNull(data.commit?.committer?.date),
    htmlUrl: safeGitHubHtmlUrl(data.html_url, remote.webUrl + '/pull/' + number + '/commits/' + sha),
  };
}

function toPullRequestReview(data, remote, number) {
  if (!data || typeof data !== 'object') return null;
  const id = numberOr(data.id, NaN);
  if (!Number.isFinite(id) || id <= 0) return null;
  return {
    id,
    author: stringOrNull(data.user?.login) || '未知作者',
    authorAvatarUrl: safeHttpsUrl(data.user?.avatar_url),
    state: stringOrNull(data.state) || 'COMMENTED',
    body: typeof data.body === 'string' ? data.body : '',
    commitId: stringOrNull(data.commit_id),
    submittedAt: stringOrNull(data.submitted_at),
    htmlUrl: safeGitHubHtmlUrl(data.html_url, remote.webUrl + '/pull/' + number + '#pullrequestreview-' + id),
  };
}

function toReviewComment(data, remote, number) {
  if (!data || typeof data !== 'object') return null;
  const id = numberOr(data.id, NaN);
  if (!Number.isFinite(id) || id <= 0) return null;
  const sideRaw = typeof data.side === 'string' ? data.side.toUpperCase() : '';
  return {
    id,
    nodeId: stringOrNull(data.node_id),
    author: stringOrNull(data.user?.login) || '未知作者',
    authorAvatarUrl: safeHttpsUrl(data.user?.avatar_url),
    body: typeof data.body === 'string' ? data.body : '',
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at) || stringOrNull(data.created_at),
    htmlUrl: safeGitHubHtmlUrl(data.html_url, remote.webUrl + '/pull/' + number + '#discussion_r' + id),
    path: stringOrNull(data.path),
    line: numberOr(data.line, null),
    originalLine: numberOr(data.original_line, null),
    startLine: numberOr(data.start_line, null),
    side: DIFF_SIDES.has(sideRaw) ? sideRaw : null,
    commitId: stringOrNull(data.commit_id) || stringOrNull(data.original_commit_id),
    inReplyToId: numberOr(data.in_reply_to_id, null),
    diffHunk: typeof data.diff_hunk === 'string' ? data.diff_hunk : null,
  };
}

function toGraphqlReviewComment(node, fallback) {
  if (!node || typeof node !== 'object') return null;
  const databaseId = numberOr(node.databaseId, NaN);
  const nodeId = stringOrNull(node.id);
  const hasDatabaseId = Number.isFinite(databaseId) && databaseId > 0;
  if (!nodeId && !hasDatabaseId) return null;
  const sideRaw = typeof node.diffSide === 'string' ? node.diffSide.toUpperCase() : '';
  return {
    id: hasDatabaseId ? databaseId : null,
    nodeId,
    author: stringOrNull(node.author?.login) || '未知作者',
    authorAvatarUrl: safeHttpsUrl(node.author?.avatarUrl),
    body: typeof node.body === 'string' ? node.body : '',
    createdAt: stringOrNull(node.createdAt),
    updatedAt: stringOrNull(node.updatedAt) || stringOrNull(node.createdAt),
    htmlUrl: safeHttpsUrl(node.url),
    path: stringOrNull(node.path) || stringOrNull(fallback?.path),
    line: numberOr(node.line, null),
    originalLine: numberOr(node.originalLine, null),
    startLine: numberOr(node.startLine, null),
    side: DIFF_SIDES.has(sideRaw) ? sideRaw : null,
    commitId: stringOrNull(node.commit?.oid) || stringOrNull(node.originalCommit?.oid),
    inReplyToId: numberOr(node.replyTo?.databaseId, null),
    diffHunk: typeof node.diffHunk === 'string' ? node.diffHunk : null,
  };
}

function toGraphqlReviewThread(node) {
  if (!node || typeof node !== 'object') return null;
  const id = stringOrNull(node.id);
  if (!id) return null;
  const nodes = Array.isArray(node.comments?.nodes) ? node.comments.nodes : [];
  const comments = nodes.map((entry) => toGraphqlReviewComment(entry, node)).filter(Boolean);
  const sideRaw = typeof node.diffSide === 'string' ? node.diffSide.toUpperCase() : '';
  return {
    id,
    resolved: Boolean(node.isResolved),
    outdated: Boolean(node.isOutdated),
    path: stringOrNull(node.path),
    line: numberOr(node.line, null),
    startLine: numberOr(node.startLine, null),
    side: DIFF_SIDES.has(sideRaw) ? sideRaw : null,
    resolvedBy: stringOrNull(node.resolvedBy?.login),
    commentsTotal: numberOr(node.comments?.totalCount, comments.length),
    commentsTruncated: Boolean(node.comments?.pageInfo?.hasNextPage),
    comments,
  };
}

function groupReviewCommentsIntoThreads(comments) {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  function rootOf(comment) {
    let current = comment;
    const seen = new Set();
    while (current && current.inReplyToId) {
      if (seen.has(current.id)) return { key: current.id, root: null };
      seen.add(current.id);
      const parent = byId.get(current.inReplyToId);
      if (!parent) return { key: current.inReplyToId, root: null };
      if (!parent.inReplyToId) return { key: parent.id, root: parent };
      current = parent;
    }
    return { key: comment.id, root: comment };
  }
  const groups = new Map();
  for (const comment of comments) {
    const { key, root } = rootOf(comment);
    if (!groups.has(key)) groups.set(key, { root, comments: [] });
    groups.get(key).comments.push(comment);
  }
  const collected = [];
  for (const group of groups.values()) {
    group.comments.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const latest = group.comments.reduce((max, comment) => Math.max(max, Date.parse(comment.createdAt || '') || 0), 0);
    const first = group.comments[0] || {};
    collected.push({
      latest,
      thread: {
        id: null,
        resolved: null,
        outdated: Boolean(group.root && group.root.line === null && group.root.originalLine !== null),
        path: first.path ?? null,
        line: first.line ?? null,
        startLine: first.startLine ?? null,
        side: first.side ?? null,
        resolvedBy: null,
        commentsTotal: group.comments.length,
        commentsTruncated: false,
        comments: group.comments,
      },
    });
  }
  collected.sort((a, b) => b.latest - a.latest);
  return collected.map((entry) => entry.thread);
}

function toRelease(data, remote) {
  if (!data || typeof data !== 'object') return null;
  const id = numberOr(data.id, NaN);
  const tagName = stringOrNull(data.tag_name) || stringOrNull(data.tagName);
  if (!Number.isFinite(id) || id <= 0 || !tagName) return null;
  const fallbackUrl = remote.webUrl + '/releases/tag/' + encodeURIComponent(tagName);
  const assets = Array.isArray(data.assets) ? data.assets.map((asset) => toReleaseAsset(asset)).filter(Boolean) : [];
  return {
    id,
    tagName,
    name: stringOrNull(data.name),
    htmlUrl: safeGitHubHtmlUrl(data.html_url, fallbackUrl),
    author: stringOrNull(data.author?.login) || '未知作者',
    draft: Boolean(data.draft),
    prerelease: Boolean(data.prerelease),
    createdAt: stringOrNull(data.created_at),
    publishedAt: stringOrNull(data.published_at),
    assetsCount: Array.isArray(data.assets) ? data.assets.length : numberOr(data.assets_count),
    assets,
    body: typeof data.body === 'string' ? data.body : null,
  };
}

function toReleaseAsset(data) {
  if (!data || typeof data !== 'object') return null;
  const id = numberOr(data.id, NaN);
  const name = stringOrNull(data.name);
  if (!Number.isFinite(id) || id <= 0 || !name) return null;
  return {
    id,
    name,
    size: numberOr(data.size, 0),
    contentType: stringOrNull(data.content_type),
    downloadUrl: safeHttpsUrl(data.browser_download_url),
    downloadCount: numberOr(data.download_count),
    state: stringOrNull(data.state),
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at),
  };
}

function toIssue(data, remote) {
  if (!data || typeof data !== 'object' || data.pull_request) return null;
  const number = numberOr(data.number, NaN);
  if (!Number.isFinite(number) || number <= 0) return null;
  const title = stringOrNull(data.title);
  if (!title) return null;
  const labels = Array.isArray(data.labels)
    ? data.labels.map((label) => typeof label === 'string' ? label : stringOrNull(label?.name)).filter(Boolean).slice(0, 5)
    : [];
  return {
    number,
    title,
    htmlUrl: safeGitHubHtmlUrl(data.html_url, remote.webUrl + '/issues/' + number),
    author: stringOrNull(data.user?.login) || '未知作者',
    labels,
    comments: numberOr(data.comments),
    state: stringOrNull(data.state) || 'open',
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at) || stringOrNull(data.created_at),
  };
}

function repoApiPath(remote) {
  return '/repos/' + encodeURIComponent(remote.owner) + '/' + encodeURIComponent(remote.repo);
}

function pullApiPath(remote, number, suffix = '') {
  return repoApiPath(remote) + '/pulls/' + number + suffix;
}

async function defaultGhToken() {
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token', '--hostname', 'github.com'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    return String(stdout || '').trim() || null;
  } catch { return null; }
}

export async function detectGitHubRemote(repo) {
  const remotes = await listRemotes(repo);
  const matches = remotes.filter((remote) => remote.github);
  const remote = matches.find((entry) => entry.name === 'origin') || matches[0];
  if (!remote?.github) return null;
  return {
    remoteName: remote.name,
    owner: remote.github.owner,
    repo: remote.github.repo,
    fullName: remote.github.fullName,
    webUrl: remote.github.webUrl,
    fetchUrl: remote.fetchUrl,
    pushUrl: remote.pushUrl,
  };
}

function pickPublishRemoteName(remotes) {
  const used = new Set(remotes.map((remote) => remote.name));
  if (!used.has('origin')) return 'origin';
  if (!used.has('github')) return 'github';
  let index = 2;
  while (used.has('github-' + index)) index += 1;
  return 'github-' + index;
}

export function createGitHubService(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const env = options.env || process.env;
  const ghTokenProvider = options.ghTokenProvider || defaultGhToken;
  const apiBase = String(options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const uploadBase = String(options.uploadBase || DEFAULT_UPLOAD_BASE).replace(/\/+$/, '');
  const oauthBase = String(options.oauthBase || DEFAULT_OAUTH_BASE).replace(/\/+$/, '');
  const oauthScope = stringOrNull(options.oauthScope) || stringOrNull(env.GITHUB_OAUTH_SCOPE) || DEFAULT_OAUTH_SCOPE;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : REQUEST_TIMEOUT_MS;
  const pushBranchImpl = typeof options.pushBranchImpl === 'function' ? options.pushBranchImpl : pushBranchToRemote;
  let oauthClientId = normalizeOAuthClientId(options.oauthClientId ?? env.GITHUB_OAUTH_CLIENT_ID);
  const credentialStore = options.credentialStore || null;
  const deviceFlows = new Map();
  let sessionToken = null;
  let sessionTokenSource = null;
  // Restore the credential saved by a previous process. It is still verified
  // against GitHub on each overview, so a revoked token can never be reported
  // as authenticated.
  if (credentialStore && typeof credentialStore.load === 'function') {
    try {
      const stored = credentialStore.load();
      const storedToken = typeof stored?.token === 'string' ? stored.token.trim() : '';
      if ((stored?.source === 'oauth' || stored?.source === 'session') && /^\S{8,512}$/.test(storedToken)) {
        sessionToken = storedToken;
        sessionTokenSource = stored.source;
      }
    } catch { /* 本机凭据不可读时退回环境变量或 GitHub CLI */ }
  }
  // Monotonic generation for the latest OAuth flow. Starting a flow, a token
  // login or a disconnect advances it so older in-flight polls can never
  // install a stale session.
  let oauthGeneration = 0;

  async function apiRequest(token, apiPath, requestOptions = {}) {
    const url = apiBase + apiPath;
    const headers = {
      Accept: ACCEPT_HEADER,
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'Gitrail/' + APP_VERSION,
    };
    if (token) headers.Authorization = 'Bearer ' + token;
    const init = { method: requestOptions.method || 'GET', headers, signal: AbortSignal.timeout(timeoutMs) };
    if (requestOptions.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(requestOptions.body);
    }
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new GitrailError('GitHub 请求超时，请检查网络后重试。', { status: 504, code: 'GITHUB_TIMEOUT' });
      }
      throw new GitrailError('无法连接 GitHub API，请检查网络后重试。', { status: 502, code: 'GITHUB_UNREACHABLE' });
    }
    const rateLimit = rateFromHeaders(response.headers);
    const linkHeader = headerValue(response.headers, 'link');
    const hasNext = linkHeader === null ? null : /rel="next"/i.test(linkHeader);
    let payload = null;
    try {
      const text = await response.text();
      if (text) payload = JSON.parse(text);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new GitrailError('读取 GitHub 响应超时，请检查网络后重试。', { status: 504, code: 'GITHUB_TIMEOUT' });
      }
      if (!response.ok) payload = null;
      else throw new GitrailError('GitHub 返回了无法解析的数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    if (!response.ok) {
      throw createApiError(response.status, payload, {
        rateLimit,
        authSource: requestOptions.authSource || null,
        oauthScope,
        notFoundMessage: requestOptions.notFoundMessage,
        notFoundCode: requestOptions.notFoundCode,
        goneMessage: requestOptions.goneMessage,
        goneCode: requestOptions.goneCode,
        mapValidationMessage: requestOptions.mapValidationMessage,
        mapValidationCode: requestOptions.mapValidationCode,
        forbiddenMessage: requestOptions.forbiddenMessage,
        mapError: requestOptions.mapError,
      });
    }
    if (payload === null) {
      if (response.status === 204 || requestOptions.allowEmpty === true) {
        return { data: null, rateLimit, link: linkHeader, hasNext: hasNext === true };
      }
      throw new GitrailError('GitHub 返回了无法解析的数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return { data: payload, rateLimit, link: linkHeader, hasNext };

  }

  async function candidateToken() {
    if (sessionToken) return { token: sessionToken, source: sessionTokenSource || 'session' };
    const envToken = (typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.trim()) || (typeof env.GH_TOKEN === 'string' && env.GH_TOKEN.trim()) || '';
    if (envToken) return { token: envToken, source: 'environment' };
    let ghToken = '';
    try { ghToken = String(await ghTokenProvider() || '').trim(); } catch { ghToken = ''; }
    if (ghToken) return { token: ghToken, source: 'gh' };
    return null;
  }

  async function resolveAuth() {
    const candidate = await candidateToken();
    if (!candidate) return { token: null, auth: emptyAuth(), rateLimit: null };
    try {
      const result = await apiRequest(candidate.token, '/user', { authSource: candidate.source });
      return { token: candidate.token, auth: sourceIdentity(candidate.source, result.data), rateLimit: result.rateLimit };
    } catch (error) {
      if (error instanceof GitrailError && (error.status === 401 || error.code === 'GITHUB_AUTH_INVALID')) {
        return {
          token: null,
          auth: { ...emptyAuth(), source: candidate.source, invalid: true },
          rateLimit: error.rateLimit || null,
        };
      }
      throw error;
    }
  }

  async function overview(repo, section = 'all') {
    if (!['all', 'pulls', 'releases', 'summary'].includes(section)) {
      throw new GitrailError('未知的 GitHub 数据分区。', { code: 'INVALID_GITHUB_SECTION' });
    }
    const result = {
      remote: null,
      auth: emptyAuth(),
      repository: null,
      pullRequests: [],
      issues: [],
      releases: [],
      rateLimit: null,
      oauth: oauthInfo(),
      error: null,
      fetchedAt: new Date().toISOString(),
    };
    try { result.remote = await detectGitHubRemote(repo); }
    catch (error) {
      result.error = { message: error?.message || '无法读取远程仓库。', code: error?.code || 'GITHUB_ERROR', status: error?.status || null };
      return result;
    }
    let context;
    try { context = await resolveAuth(); } catch (error) {
      result.error = { message: error?.message || '无法验证 GitHub 凭据。', code: error?.code || 'GITHUB_ERROR', status: error?.status || null };
      result.rateLimit = error?.rateLimit || null;
      return result;
    }
    result.auth = context.auth;
    result.rateLimit = context.rateLimit;
    if (!result.remote) return result;
    let repoResult;
    try {
      repoResult = await apiRequest(context.token, repoApiPath(result.remote), {
        authSource: context.auth.source,
        notFoundMessage: '找不到 GitHub 仓库 ' + result.remote.fullName + '。它可能是私有仓库，或当前凭据没有访问权限。',
      });
    } catch (error) {
      result.error = { message: error?.message || '无法读取 GitHub 仓库。', code: error?.code || 'GITHUB_ERROR', status: error?.status || null };
      result.rateLimit = mergeRateLimit(result.rateLimit, error?.rateLimit);
      return result;
    }
    result.repository = toRepository(repoResult.data, result.remote);
    result.rateLimit = mergeRateLimit(result.rateLimit, repoResult.rateLimit);
    const listSuffix = '?state=open&sort=updated&direction=desc&per_page=30';
    // Older clients still receive all three lists. The Issue board has its
    // own paginated endpoint and only needs metadata from this overview.
    const list = (name, suffix) => (section === 'all' || section === name)
      ? apiRequest(context.token, repoApiPath(result.remote) + suffix, { authSource: context.auth.source })
      : { data: [], rateLimit: null };
    const [pullsResult, issuesResult, releasesResult] = await Promise.allSettled([
      list('pulls', '/pulls' + listSuffix),
      list('issues', '/issues' + listSuffix),
      list('releases', '/releases?per_page=10&sort=created&direction=desc'),
    ]);
    let listError = null;
    if (pullsResult.status === 'fulfilled') {
      result.rateLimit = mergeRateLimit(result.rateLimit, pullsResult.value.rateLimit);
      if (Array.isArray(pullsResult.value.data)) result.pullRequests = pullsResult.value.data.map((item) => toPullRequest(item, result.remote)).filter(Boolean);
    } else { listError = listError || pullsResult.reason; }
    if (issuesResult.status === 'fulfilled') {
      result.rateLimit = mergeRateLimit(result.rateLimit, issuesResult.value.rateLimit);
      if (Array.isArray(issuesResult.value.data)) {
        result.issues = issuesResult.value.data
          .filter((item) => item && !item.pull_request)
          .map((item) => toIssue(item, result.remote))
          .filter(Boolean)
          .slice(0, 20);
      }
    } else { listError = listError || issuesResult.reason; }
    if (releasesResult.status === 'fulfilled') {
      result.rateLimit = mergeRateLimit(result.rateLimit, releasesResult.value.rateLimit);
      if (Array.isArray(releasesResult.value.data)) {
        result.releases = releasesResult.value.data
          .map((item) => toRelease(item, result.remote))
          .filter(Boolean)
          .slice(0, 10);
      }
    } else { listError = listError || releasesResult.reason; }
    if (listError) {
      result.rateLimit = mergeRateLimit(result.rateLimit, listError?.rateLimit);
      result.error = { message: listError?.message || '部分 GitHub 数据读取失败。', code: listError?.code || 'GITHUB_ERROR', status: listError?.status || null };
    }
    result.fetchedAt = new Date().toISOString();
    return result;
  }

  function saveCredential(credential) {
    if (!credentialStore || typeof credentialStore.save !== 'function') return;
    try { credentialStore.save(credential); }
    catch { throw new GitrailError('无法将 GitHub 登录状态保存到本机，请检查 Gitrail 数据目录的写入权限后重试。', { status: 500, code: 'GITHUB_CREDENTIAL_SAVE_FAILED' }); }
  }

  function clearPersistedCredential() {
    if (!credentialStore || typeof credentialStore.clear !== 'function') return;
    try { credentialStore.clear(); }
    catch { throw new GitrailError('无法清除本机保存的 GitHub 凭据，请检查 Gitrail 数据目录的写入权限后重试。', { status: 500, code: 'GITHUB_CREDENTIAL_CLEAR_FAILED' }); }
  }

  async function connect(tokenInput) {
    const token = typeof tokenInput === 'string' ? tokenInput.trim() : '';
    if (!token || token.length < 8 || token.length > 512 || /\s/.test(token)) {
      throw new GitrailError('请输入有效的 GitHub 个人访问令牌。', { status: 400, code: 'INVALID_GITHUB_TOKEN' });
    }
    const result = await apiRequest(token, '/user', { authSource: 'session' });
    const identity = sourceIdentity('session', result.data);
    // Persist before installing the in-memory session: reporting success means
    // a restart will still be connected.
    saveCredential({ token, source: 'session', login: identity.login });
    oauthGeneration += 1;
    cancelPendingDeviceFlows();
    sessionToken = token;
    sessionTokenSource = 'session';
    return { auth: identity, rateLimit: result.rateLimit };
  }

  async function disconnect() {
    // Clear the stored credential first; if that fails the in-memory session
    // stays usable so the user can retry instead of silently reconnecting later.
    clearPersistedCredential();
    const hadSession = sessionToken !== null;
    oauthGeneration += 1;
    sessionToken = null;
    sessionTokenSource = null;
    cancelPendingDeviceFlows();
    const context = await resolveAuth();
    return { auth: context.auth, rateLimit: context.rateLimit, clearedSession: hadSession };
  }

  function oauthInfo() {
    return { enabled: Boolean(oauthClientId), scope: oauthScope };
  }

  function configureOAuth(input = {}) {
    const candidate = typeof input?.clientId === 'string' ? input.clientId.trim() : '';
    if (!candidate) throw new GitrailError('请填写 GitHub OAuth App 的 Client ID。', { status: 400, code: 'GITHUB_INVALID_OAUTH_CLIENT_ID' });
    if (!normalizeOAuthClientId(candidate)) {
      throw new GitrailError('GitHub OAuth App 的 Client ID 格式不正确，请从 OAuth App 设置页复制完整的 Client ID。', { status: 400, code: 'GITHUB_INVALID_OAUTH_CLIENT_ID' });
    }
    oauthClientId = candidate;
    return oauthInfo();
  }

  async function oauthPost(pathname, payload) {
    let response;
    try {
      response = await fetchImpl(oauthBase + pathname, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'Gitrail/' + APP_VERSION },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new GitrailError('GitHub 授权请求超时，请检查网络后重试。', { status: 504, code: 'GITHUB_TIMEOUT' });
      }
      throw new GitrailError('无法连接 GitHub 授权服务，请检查网络后重试。', { status: 502, code: 'GITHUB_UNREACHABLE' });
    }
    let data = null;
    try {
      const text = await response.text();
      if (text) data = JSON.parse(text);
    } catch { data = null; }
    if (!response.ok) {
      const reason = stringOrNull(data?.error_description) || stringOrNull(data?.message) || ('HTTP ' + response.status);
      throw new GitrailError('GitHub 账号授权失败：' + reason + '。请确认 Client ID 正确，并在 OAuth App 设置中启用了 Device Flow。', { status: 502, code: 'GITHUB_OAUTH_ERROR', detail: stringOrNull(data?.error) || null });
    }
    if (!data || typeof data !== 'object') {
      throw new GitrailError('GitHub 账号授权服务返回了无法解析的数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return data;
  }

  function deviceFlowSnapshot(flow) {
    return {
      status: flow.status,
      interval: Math.ceil(flow.intervalMs / 1000),
      expiresAt: new Date(flow.expiresAt).toISOString(),
      retryAfterMs: flow.status === 'pending' ? Math.max(0, flow.nextPollAt - Date.now()) : 0,
      auth: flow.status === 'complete' ? flow.auth : null,
      rateLimit: flow.rateLimit || null,
      error: flow.error,
      code: flow.code,
    };
  }

  function unknownDeviceFlowSnapshot() {
    return { status: 'unknown', interval: null, expiresAt: null, retryAfterMs: 0, auth: null, rateLimit: null, error: null, code: null };
  }

  function cancelPendingDeviceFlows(exceptId = null) {
    for (const flow of deviceFlows.values()) {
      if (flow.id !== exceptId && flow.status === 'pending') flow.status = 'cancelled';
    }
  }

  function flowIsCurrent(flow) {
    return flow.status === 'pending' && flow.generation === oauthGeneration && deviceFlows.get(flow.id) === flow;
  }

  async function startDeviceAuthorization(input = {}) {
    let candidateClientId = oauthClientId;
    if (input && typeof input.clientId === 'string' && input.clientId.trim()) {
      candidateClientId = normalizeOAuthClientId(input.clientId);
      if (!candidateClientId) {
        throw new GitrailError('GitHub OAuth App 的 Client ID 格式不正确，请从 OAuth App 设置页复制完整的 Client ID。', { status: 400, code: 'GITHUB_INVALID_OAUTH_CLIENT_ID' });
      }
    }
    if (!candidateClientId) {
      throw new GitrailError('还没有配置 GitHub OAuth App 的 Client ID。请在“连接 GitHub”弹窗中填写 Client ID，或设置环境变量 GITHUB_OAUTH_CLIENT_ID 后重启 Gitrail。', { status: 400, code: 'GITHUB_OAUTH_NOT_CONFIGURED' });
    }
    const data = await oauthPost('/login/device/code', { client_id: candidateClientId, scope: oauthScope });
    const deviceCode = stringOrNull(data.device_code);
    const userCode = stringOrNull(data.user_code);
    const verificationUri = safeHttpsUrl(data.verification_uri) || safeHttpsUrl(data.verification_uri_complete);
    const verificationUriComplete = safeHttpsUrl(data.verification_uri_complete) || null;
    const expiresIn = Number(data.expires_in) > 0 ? Math.floor(Number(data.expires_in)) : 900;
    const intervalSec = Number(data.interval) > 0 ? Math.max(5, Math.floor(Number(data.interval))) : 5;
    if (!deviceCode || !userCode || !verificationUri) {
      throw new GitrailError('GitHub 返回了无法识别的设备授权响应，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    oauthClientId = candidateClientId;
    const generation = ++oauthGeneration;
    // A newly started flow replaces every older pending flow, including ones
    // whose poll request is still in flight.
    cancelPendingDeviceFlows();
    const flow = {
      id: randomUUID(), clientId: candidateClientId, deviceCode, userCode, verificationUri, verificationUriComplete,
      intervalMs: intervalSec * 1000, expiresAt: Date.now() + expiresIn * 1000,
      nextPollAt: Date.now() + intervalSec * 1000, status: 'pending',
      auth: null, error: null, code: null, rateLimit: null,
      pollPromise: null, generation,
    };
    deviceFlows.set(flow.id, flow);
    // Keep only recent snapshots so abandoned tabs cannot grow this map forever.
    for (const [key, entry] of deviceFlows) {
      if (deviceFlows.size <= 64) break;
      if (key !== flow.id && entry.status !== 'pending') deviceFlows.delete(key);
    }
    return {
      flowId: flow.id, userCode, verificationUri, verificationUriComplete,
      expiresIn, interval: intervalSec, expiresAt: new Date(flow.expiresAt).toISOString(),
    };
  }

  async function pollDeviceAuthorization(flowId) {
    const id = typeof flowId === 'string' ? flowId : '';
    const flow = deviceFlows.get(id);
    if (!flow) return unknownDeviceFlowSnapshot();
    if (flow.status !== 'pending') return deviceFlowSnapshot(flow);
    // Coalesce overlapping polls for the same flow. Without this, two browser
    // tabs could pass the interval gate together and exchange the device code
    // twice; the late response could also overwrite a newer login.
    if (flow.pollPromise) return flow.pollPromise;
    flow.pollPromise = pollDeviceFlowOnce(flow).finally(() => { flow.pollPromise = null; });
    return flow.pollPromise;
  }

  async function pollDeviceFlowOnce(flow) {
    const now = Date.now();
    if (!flowIsCurrent(flow)) return deviceFlowSnapshot(flow);
    if (now >= flow.expiresAt) {
      flow.status = 'expired'; flow.error = '授权码已过期，请重新获取。'; flow.code = 'expired_token';
      return deviceFlowSnapshot(flow);
    }
    if (now < flow.nextPollAt) return deviceFlowSnapshot(flow);
    let data;
    try {
      data = await oauthPost('/login/oauth/access_token', {
        client_id: flow.clientId || oauthClientId,
        device_code: flow.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
    } catch (error) {
      if (!flowIsCurrent(flow)) return deviceFlowSnapshot(flow);
      flow.status = 'error';
      flow.error = error?.message || 'GitHub 账号授权失败，请重试。';
      flow.code = error?.code || 'GITHUB_OAUTH_ERROR';
      return deviceFlowSnapshot(flow);
    }
    // The flow may have been cancelled, superseded or invalidated by another
    // login while the network request was in flight. Never revive it.
    if (!flowIsCurrent(flow)) return deviceFlowSnapshot(flow);
    if (typeof data.access_token === 'string' && data.access_token) {
      const accessToken = data.access_token;
      try {
        const result = await apiRequest(accessToken, '/user', { authSource: 'oauth' });
        if (!flowIsCurrent(flow)) return deviceFlowSnapshot(flow);
        const identity = sourceIdentity('oauth', result.data);
        saveCredential({ token: accessToken, source: 'oauth', login: identity.login });
        sessionToken = accessToken;
        sessionTokenSource = 'oauth';
        flow.status = 'complete';
        flow.auth = identity;
        flow.rateLimit = result.rateLimit || null;
        flow.error = null;
        flow.code = null;
        // One successful authorization wins; do not let an older, in-flight
        // flow overwrite the freshly connected session afterwards.
        cancelPendingDeviceFlows(flow.id);
      } catch (error) {
        if (!flowIsCurrent(flow)) return deviceFlowSnapshot(flow);
        flow.status = 'error';
        flow.error = error instanceof GitrailError ? error.message : '无法验证 GitHub 账号授权，请重试。';
        flow.code = error?.code || 'GITHUB_OAUTH_ERROR';
      }
      return deviceFlowSnapshot(flow);
    }
    const errorCode = stringOrNull(data.error) || 'unknown_error';
    if (errorCode === 'authorization_pending') {
      flow.nextPollAt = Date.now() + flow.intervalMs;
      return deviceFlowSnapshot(flow);
    }
    if (errorCode === 'slow_down') {
      flow.intervalMs += 5000;
      flow.nextPollAt = Date.now() + flow.intervalMs;
      return deviceFlowSnapshot(flow);
    }
    if (errorCode === 'expired_token') {
      flow.status = 'expired'; flow.error = '授权码已过期，请重新获取。'; flow.code = errorCode;
      return deviceFlowSnapshot(flow);
    }
    if (errorCode === 'access_denied') {
      flow.status = 'denied'; flow.error = '你在 GitHub 上拒绝了这次授权。'; flow.code = errorCode;
      return deviceFlowSnapshot(flow);
    }
    flow.status = 'error';
    flow.error = 'GitHub 账号授权失败：' + (stringOrNull(data.error_description) || errorCode) + '。';
    flow.code = errorCode;
    return deviceFlowSnapshot(flow);
  }

  function cancelDeviceAuthorization(flowId) {
    const flow = deviceFlows.get(flowId);
    if (!flow) return { status: 'unknown' };
    if (flow.status === 'pending') flow.status = 'cancelled';
    return { status: flow.status };
  }

  /**
   * List branches that actually exist on the GitHub remote. The Create Pull
   * Request dialog uses this instead of local branches (which may not be pushed).
   */
  async function listRemoteBranches(repo) {
    const remote = await detectGitHubRemote(repo);
    if (!remote) throw new GitrailError('这个仓库还没有关联 GitHub 远程仓库。请先在“远程”页添加一个 GitHub 地址。', { code: 'GITHUB_REMOTE_NOT_FOUND' });
    const context = await resolveAuth();
    let rateLimit = context.rateLimit;
    const branches = [];
    for (let page = 1; page <= 10; page++) {
      const result = await apiRequest(context.token, repoApiPath(remote) + '/branches?per_page=100&page=' + page, {
        authSource: context.auth.source,
        notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
        forbiddenMessage: '当前 GitHub 凭据没有读取这个仓库分支列表的权限。',
      });
      rateLimit = mergeRateLimit(rateLimit, result.rateLimit);
      if (!Array.isArray(result.data)) break;
      for (const item of result.data) {
        const name = typeof item?.name === 'string' ? item.name : '';
        if (name) branches.push({ name, sha: stringOrNull(item?.commit?.sha), protected: Boolean(item?.protected) });
      }
      if (result.data.length < 100) break;
    }
    let defaultBranch = '';
    try {
      const repoResult = await apiRequest(context.token, repoApiPath(remote), { authSource: context.auth.source, notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。' });
      defaultBranch = stringOrNull(repoResult.data?.default_branch) || '';
      rateLimit = mergeRateLimit(rateLimit, repoResult.rateLimit);
    } catch { /* default can also come from the overview payload */ }
    return { remote, branches, defaultBranch, rateLimit };
  }

  async function createPullRequest(repo, input = {}) {
    const remote = await detectGitHubRemote(repo);
    if (!remote) throw new GitrailError('这个仓库还没有关联 GitHub 远程仓库。请先在“远程”页添加一个 GitHub 地址。', { code: 'GITHUB_REMOTE_NOT_FOUND' });
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) throw new GitrailError('请填写 Pull Request 标题。', { code: 'GITHUB_INVALID_PR' });
    if (title.length > 256) throw new GitrailError('Pull Request 标题不能超过 256 个字符。', { code: 'GITHUB_INVALID_PR' });
    const body = typeof input.body === 'string' ? input.body : '';
    if (body.length > 65536) throw new GitrailError('Pull Request 描述过长，请精简到 65536 个字符以内。', { code: 'GITHUB_INVALID_PR' });
    const draft = Boolean(input.draft);
    const context = await resolveAuth();
    if (!context.token || !context.auth.authenticated) {
      throw new GitrailError(context.auth.invalid ? 'GitHub 凭据无效或已过期，请重新连接后再创建 Pull Request。' : '连接 GitHub 账号后才能创建 Pull Request。', { status: 401, code: 'GITHUB_AUTH_REQUIRED' });
    }
    let head = typeof input.head === 'string' ? input.head.trim() : '';
    let base = typeof input.base === 'string' ? input.base.trim() : '';
    let rateLimit = context.rateLimit;
    if (!head) {
      const info = await getRepoInfo(repo);
      if (!info.branch) throw new GitrailError('当前处于分离 HEAD 状态，请选择要提交 Pull Request 的源分支。', { code: 'GITHUB_INVALID_PR' });
      head = info.branch;
    }
    if (!base) {
      const repoResult = await apiRequest(context.token, repoApiPath(remote), {
        authSource: context.auth.source,
        notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
      });
      rateLimit = mergeRateLimit(rateLimit, repoResult.rateLimit);
      base = stringOrNull(repoResult.data?.default_branch) || '';
    }
    head = validateBranchName(head, '源分支');
    base = validateBranchName(base, '目标分支');
    if (head === base) throw new GitrailError('源分支与目标分支不能相同，请选择不同的分支。', { code: 'GITHUB_INVALID_PR' });
    const result = await apiRequest(context.token, repoApiPath(remote) + '/pulls', {
      method: 'POST',
      body: { title, body, head, base, draft },
      authSource: context.auth.source,
      notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
      mapValidationMessage: mapPullRequestValidation,
    });
    const pullRequest = toPullRequest(result.data, remote);
    if (!pullRequest) throw new GitrailError('GitHub 返回了无法识别的 Pull Request 数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { pullRequest, rateLimit: mergeRateLimit(rateLimit, result.rateLimit) };
  }

  async function graphqlRequest(token, query, variables = {}, requestOptions = {}) {
    const headers = {
      Accept: ACCEPT_HEADER,
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'Gitrail/' + APP_VERSION,
      'Content-Type': 'application/json',
    };
    if (token) headers.Authorization = 'Bearer ' + token;
    let response;
    try {
      response = await fetchImpl(apiBase + '/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new GitrailError('GitHub 请求超时，请检查网络后重试。', { status: 504, code: 'GITHUB_TIMEOUT' });
      }
      throw new GitrailError('无法连接 GitHub API，请检查网络后重试。', { status: 502, code: 'GITHUB_UNREACHABLE' });
    }
    const headerRate = rateFromHeaders(response.headers);
    let payload = null;
    try {
      const text = await response.text();
      if (text) payload = JSON.parse(text);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new GitrailError('读取 GitHub 响应超时，请检查网络后重试。', { status: 504, code: 'GITHUB_TIMEOUT' });
      }
      if (!response.ok) payload = null;
      else throw new GitrailError('GitHub 返回了无法解析的数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    const rateLimit = mergeGraphqlRateLimit(headerRate, payload && typeof payload === 'object' ? payload.data?.rateLimit : null);
    if (!response.ok) {
      throw createApiError(response.status, payload, { rateLimit, forbiddenMessage: requestOptions.forbiddenMessage });
    }
    const errors = Array.isArray(payload?.errors) ? payload.errors.filter((entry) => entry && typeof entry === 'object') : [];
    if (errors.length > 0) {
      const first = errors[0];
      const type = String(first.type || '').toUpperCase();
      const detail = errors.map((entry) => stringOrNull(entry.message)).filter(Boolean).join(' | ').slice(0, 3000) || null;
      let error;
      if (type === 'NOT_FOUND') {
        error = new GitrailError(requestOptions.notFoundMessage || '找不到请求的 GitHub 资源，可能是私有内容，或当前凭据无权访问。', { status: 404, code: requestOptions.notFoundCode || 'GITHUB_PULL_REQUEST_NOT_FOUND', detail });
      } else if (type === 'FORBIDDEN') {
        error = new GitrailError(requestOptions.forbiddenMessage || '当前 GitHub 凭据无权执行此操作，请确认你拥有该仓库的访问权限。', { status: 403, code: 'GITHUB_FORBIDDEN', detail });
      } else if (type === 'RATE_LIMITED') {
        error = new GitrailError('GitHub API 请求次数已达上限，请稍后重试' + resetHint(rateLimit) + '。连接 GitHub 账号可获得更高配额。', { status: 429, code: 'GITHUB_RATE_LIMITED', detail });
      } else if (type === 'UNAUTHENTICATED') {
        error = new GitrailError('GitHub 凭据无效或已过期，请重新连接 GitHub。', { status: 401, code: 'GITHUB_AUTH_INVALID', detail });
      } else {
        error = new GitrailError('GitHub 拒绝了该请求：' + (stringOrNull(first.message) || '未知错误'), { status: 422, code: 'GITHUB_VALIDATION', detail });
      }
      error.rateLimit = rateLimit;
      throw error;
    }
    const data = payload && typeof payload === 'object' ? payload.data : null;
    if (!payload || typeof payload !== 'object' || !data || typeof data !== 'object') {
      throw new GitrailError('GitHub 返回了无法解析的数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return { data, rateLimit };
  }

  async function resolveWriteAuth(actionLabel) {
    const authContext = await resolveAuth();
    if (!authContext.token || !authContext.auth.authenticated) {
      throw new GitrailError(authContext.auth.invalid
        ? 'GitHub 凭据无效或已过期，请重新连接后再' + actionLabel + '。'
        : '连接 GitHub 账号后才能' + actionLabel + '。', { status: 401, code: 'GITHUB_AUTH_REQUIRED' });
    }
    return authContext;
  }

  async function resolvePullContext(repo, pullNumberValue) {
    const number = validatePullNumber(pullNumberValue);
    const remote = await detectGitHubRemote(repo);
    if (!remote) throw new GitrailError('这个仓库还没有关联 GitHub 远程仓库。请先在“远程”页添加一个 GitHub 地址。', { code: 'GITHUB_REMOTE_NOT_FOUND' });
    return { number, remote };
  }

  async function fetchPullRaw(token, remote, number) {
    let result;
    try {
      result = await apiRequest(token, pullApiPath(remote, number), {
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
        forbiddenMessage: '当前 GitHub 凭据没有读取这个 Pull Request 的权限。',
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    const pullRequest = toPullRequestDetail(result.data, remote);
    if (!pullRequest) throw new GitrailError('GitHub 返回了无法识别的 Pull Request 数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return {
      pullRequest,
      nodeId: stringOrNull(result.data?.node_id),
      rateLimit: result.rateLimit || null,
    };
  }

  async function fetchPullDetail(token, remote, number) {
    const raw = await fetchPullRaw(token, remote, number);
    return { pullRequest: raw.pullRequest, rateLimit: raw.rateLimit };
  }

  // Shared mergeability read boundary for G2 lifecycle UI/actions and G4 Checks.
  // Read-only: REST gives mergeable/mergeable_state, authenticated GraphQL adds
  // mergeStateStatus and the node id used by draft mutations.
  async function readPullRequestMergeability(authContext, remote, number) {
    const raw = await fetchPullRaw(authContext.token, remote, number);
    let rateLimit = mergeRateLimit(authContext.rateLimit, raw.rateLimit);
    let mergeStateStatus = null;
    let nodeId = raw.nodeId;
    if (authContext.token && authContext.auth.authenticated) {
      const result = await graphqlRequest(authContext.token, PULL_REQUEST_MERGE_READINESS_QUERY, {
        owner: remote.owner, repo: remote.repo, number,
      }, {
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
        notFoundCode: 'GITHUB_PULL_REQUEST_NOT_FOUND',
        forbiddenMessage: '当前 GitHub 凭据没有读取这个 Pull Request 合并状态的权限。',
      });
      rateLimit = mergeRateLimit(rateLimit, result.rateLimit);
      const node = result.data?.repository?.pullRequest;
      if (node && typeof node === 'object') {
        const status = stringOrNull(node.mergeStateStatus);
        mergeStateStatus = status ? status.toUpperCase() : null;
        nodeId = stringOrNull(node.id) || nodeId;
      }
    }
    const pr = raw.pullRequest;
    const readiness = {
      number: pr.number,
      state: pr.state,
      draft: pr.draft,
      merged: pr.merged,
      mergeable: pr.mergeable,
      mergeableState: pr.mergeableState,
      mergeStateStatus,
      headBranch: pr.headBranch,
      headSha: pr.headSha,
      baseBranch: pr.baseBranch,
      baseSha: pr.baseSha,
    };
    return { readiness, nodeId, pullRequest: pr, rateLimit };
  }

  async function fetchPagedApi(token, apiPath, page, perPage, mapper, number) {
    let result;
    try {
      result = await apiRequest(token, apiPath + '?per_page=' + perPage + '&page=' + page, {
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    if (!Array.isArray(result.data)) {
      throw new GitrailError('GitHub 返回了无法识别的数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    const items = result.data.map(mapper).filter(Boolean);
    const hasMore = typeof result.link === 'string' ? linkHasNext(result.link) : result.data.length === perPage;
    return { items, page, perPage, hasMore, rateLimit: result.rateLimit || null };
  }

  async function loadFiles(authContext, remote, number, page, perPage) {
    const result = await fetchPagedApi(authContext.token, pullApiPath(remote, number, '/files'), page, perPage, toPullRequestFile, number);
    return { ...result, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function loadCommits(authContext, remote, number, page, perPage) {
    const result = await fetchPagedApi(authContext.token, pullApiPath(remote, number, '/commits'), page, perPage, (item) => toPullRequestCommit(item, remote, number), number);
    return { ...result, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function loadReviews(authContext, remote, number, page, perPage) {
    const result = await fetchPagedApi(authContext.token, pullApiPath(remote, number, '/reviews'), page, perPage, (item) => toPullRequestReview(item, remote, number), number);
    return { ...result, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function loadComments(authContext, remote, number, page, perPage) {
    const result = await fetchPagedApi(authContext.token, repoApiPath(remote) + '/issues/' + number + '/comments', page, perPage, (item) => toIssueComment(item, remote, number), number);
    return { ...result, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function loadThreadsFromGraphql(authContext, remote, number, cursor, first) {
    const result = await graphqlRequest(authContext.token, PULL_REQUEST_REVIEW_THREADS_QUERY, {
      owner: remote.owner, repo: remote.repo, number, first, after: cursor,
    }, {
      notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
      notFoundCode: 'GITHUB_PULL_REQUEST_NOT_FOUND',
      forbiddenMessage: '当前 GitHub 凭据没有读取这个 Pull Request 讨论的权限。',
    });
    const connection = result.data?.repository?.pullRequest?.reviewThreads;
    if (!connection || !Array.isArray(connection.nodes)) {
      throw new GitrailError('GitHub 返回了无法识别的讨论数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return {
      threads: connection.nodes.map(toGraphqlReviewThread).filter(Boolean),
      pageInfo: { hasNextPage: Boolean(connection.pageInfo?.hasNextPage), endCursor: stringOrNull(connection.pageInfo?.endCursor) },
      totalCount: typeof connection.totalCount === 'number' && Number.isFinite(connection.totalCount) ? connection.totalCount : null,
      source: 'graphql',
      canResolve: true,
      resolvedStateAvailable: true,
      truncated: false,
      note: null,
      rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit),
    };
  }

  async function loadThreadsFromRest(authContext, remote, number) {
    const comments = [];
    let rateLimit = authContext.rateLimit || null;
    let truncated = false;
    for (let page = 1; page <= MAX_ANON_THREAD_PAGES; page += 1) {
      const result = await fetchPagedApi(authContext.token, pullApiPath(remote, number, '/comments'), page, 100, (item) => toReviewComment(item, remote, number), number);
      rateLimit = mergeRateLimit(rateLimit, result.rateLimit);
      for (const comment of result.items) if (comment && comment.id !== null) comments.push(comment);
      if (!result.hasMore) break;
      if (page === MAX_ANON_THREAD_PAGES) truncated = true;
    }
    return {
      threads: groupReviewCommentsIntoThreads(comments),
      pageInfo: { hasNextPage: false, endCursor: null },
      totalCount: null,
      source: 'rest',
      canResolve: false,
      resolvedStateAvailable: false,
      truncated,
      note: ANON_THREADS_NOTE,
      rateLimit,
    };
  }

  async function loadThreads(authContext, remote, number, options = {}) {
    const first = parseBoundedInteger(options.first, 30, 1, 100, 'GITHUB_INVALID_FIRST', '讨论分页大小 first');
    const cursor = validateCursor(options.cursor);
    if (authContext.token && authContext.auth.authenticated) return loadThreadsFromGraphql(authContext, remote, number, cursor, first);
    return loadThreadsFromRest(authContext, remote, number);
  }

  function threadListResponse(result) {
    return {
      threads: result.threads,
      pageInfo: result.pageInfo,
      totalCount: result.totalCount,
      source: result.source,
      canResolve: result.canResolve,
      resolvedStateAvailable: result.resolvedStateAvailable,
      truncated: result.truncated,
      note: result.note,
      rateLimit: result.rateLimit,
    };
  }

  async function getPullRequestBundle(repo, pullNumberValue) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveAuth();
    const detailResult = await fetchPullDetail(authContext.token, remote, number);
    const [files, commits, reviews, comments, threads] = await Promise.all([
      loadFiles(authContext, remote, number, 1, 20),
      loadCommits(authContext, remote, number, 1, 20),
      loadReviews(authContext, remote, number, 1, 30),
      loadComments(authContext, remote, number, 1, 30),
      loadThreads(authContext, remote, number, {}),
    ]);
    let rateLimit = mergeRateLimit(authContext.rateLimit, detailResult.rateLimit);
    for (const part of [files, commits, reviews, comments, threads]) rateLimit = mergeRateLimit(rateLimit, part.rateLimit);
    return {
      remote,
      auth: authContext.auth,
      pullRequest: detailResult.pullRequest,
      files: { items: files.items, page: files.page, perPage: files.perPage, hasMore: files.hasMore },
      commits: { items: commits.items, page: commits.page, perPage: commits.perPage, hasMore: commits.hasMore },
      reviews: { items: reviews.items, page: reviews.page, perPage: reviews.perPage, hasMore: reviews.hasMore },
      comments: { items: comments.items, page: comments.page, perPage: comments.perPage, hasMore: comments.hasMore },
      threads: threadListResponse(threads),
      rateLimit,
    };
  }

  async function listPullRequestFiles(repo, pullNumberValue, options = {}) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const page = parseBoundedInteger(options.page, 1, 1, 1000, 'GITHUB_INVALID_PAGE', '分页参数 page');
    const perPage = parseBoundedInteger(options.perPage, 20, 1, 100, 'GITHUB_INVALID_PER_PAGE', '分页参数 perPage');
    const authContext = await resolveAuth();
    const result = await loadFiles(authContext, remote, number, page, perPage);
    return { files: result.items, page: result.page, perPage: result.perPage, hasMore: result.hasMore, rateLimit: result.rateLimit };
  }

  async function listPullRequestCommits(repo, pullNumberValue, options = {}) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const page = parseBoundedInteger(options.page, 1, 1, 1000, 'GITHUB_INVALID_PAGE', '分页参数 page');
    const perPage = parseBoundedInteger(options.perPage, 20, 1, 100, 'GITHUB_INVALID_PER_PAGE', '分页参数 perPage');
    const authContext = await resolveAuth();
    const result = await loadCommits(authContext, remote, number, page, perPage);
    return { commits: result.items, page: result.page, perPage: result.perPage, hasMore: result.hasMore, rateLimit: result.rateLimit };
  }

  async function listPullRequestReviews(repo, pullNumberValue, options = {}) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const page = parseBoundedInteger(options.page, 1, 1, 1000, 'GITHUB_INVALID_PAGE', '分页参数 page');
    const perPage = parseBoundedInteger(options.perPage, 30, 1, 100, 'GITHUB_INVALID_PER_PAGE', '分页参数 perPage');
    const authContext = await resolveAuth();
    const result = await loadReviews(authContext, remote, number, page, perPage);
    return { reviews: result.items, page: result.page, perPage: result.perPage, hasMore: result.hasMore, rateLimit: result.rateLimit };
  }

  async function listPullRequestComments(repo, pullNumberValue, options = {}) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const page = parseBoundedInteger(options.page, 1, 1, 1000, 'GITHUB_INVALID_PAGE', '分页参数 page');
    const perPage = parseBoundedInteger(options.perPage, 30, 1, 100, 'GITHUB_INVALID_PER_PAGE', '分页参数 perPage');
    const authContext = await resolveAuth();
    const result = await loadComments(authContext, remote, number, page, perPage);
    return { comments: result.items, page: result.page, perPage: result.perPage, hasMore: result.hasMore, rateLimit: result.rateLimit };
  }

  async function listPullRequestThreads(repo, pullNumberValue, options = {}) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const first = parseBoundedInteger(options.first, 30, 1, 100, 'GITHUB_INVALID_FIRST', '讨论分页大小 first');
    const cursor = validateCursor(options.cursor);
    const authContext = await resolveAuth();
    const result = await loadThreads(authContext, remote, number, { first, cursor });
    return threadListResponse(result);
  }

  async function getPullRequestMergeReadiness(repo, pullNumberValue) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveAuth();
    const result = await readPullRequestMergeability(authContext, remote, number);
    return {
      remote,
      auth: authContext.auth,
      readiness: result.readiness,
      checks: null,
      rateLimit: result.rateLimit,
    };
  }

  // W2 G4 · read-only Checks (check-runs) and Commit Status aggregation for the PR head.
  // G2 → G4 shared read: once G2's readPullRequestMergeability exists in this scope we reuse
  // it so /merge-readiness, /checks and the lifecycle UI all read mergeability the same way.
  async function readChecksPullContext(authContext, remote, number) {
    if (typeof readPullRequestMergeability === 'function') return readPullRequestMergeability(authContext, remote, number);
    const detail = await fetchPullDetail(authContext.token, remote, number);
    const pr = detail.pullRequest;
    return {
      pullRequest: pr,
      readiness: {
        number: pr.number,
        state: pr.state,
        draft: pr.draft,
        merged: pr.merged,
        mergeable: pr.mergeable,
        mergeableState: pr.mergeableState,
        mergeStateStatus: null,
        headBranch: pr.headBranch,
        headSha: pr.headSha,
        baseBranch: pr.baseBranch,
        baseSha: pr.baseSha,
      },
      rateLimit: detail.rateLimit || null,
    };
  }

  async function fetchCheckRunsPage(authContext, remote, sha, page, perPage) {
    const apiPath = repoApiPath(remote) + '/commits/' + encodeURIComponent(sha) + '/check-runs?filter=latest&per_page=' + perPage + '&page=' + page;
    const result = await apiRequest(authContext.token, apiPath, {
      forbiddenMessage: '当前 GitHub 凭据没有读取该仓库检查状态（Checks）的权限。fine-grained 令牌需要 Checks 读取权限。',
      notFoundMessage: '找不到该提交的检查状态（Checks），可能仓库未启用相关功能，或当前凭据没有访问权限。',
      notFoundCode: 'GITHUB_CHECKS_NOT_FOUND',
    });
    const payload = result.data;
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.check_runs)) {
      throw new GitrailError('GitHub 返回了无法识别的检查状态数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    const items = payload.check_runs.map(toCheckRun).filter(Boolean);
    const totalCount = typeof payload.total_count === 'number' && Number.isFinite(payload.total_count) ? Math.max(0, payload.total_count) : null;
    const hasMore = typeof result.link === 'string' ? linkHasNext(result.link) : (totalCount !== null ? page * perPage < totalCount : items.length === perPage);
    return { items, page, perPage, hasMore, totalCount, rateLimit: result.rateLimit || null };
  }

  async function fetchCommitStatusPage(authContext, remote, sha, page, perPage) {
    const apiPath = repoApiPath(remote) + '/commits/' + encodeURIComponent(sha) + '/status?per_page=' + perPage + '&page=' + page;
    const result = await apiRequest(authContext.token, apiPath, {
      forbiddenMessage: '当前 GitHub 凭据没有读取该仓库提交状态（Commit statuses）的权限。fine-grained 令牌需要 Commit statuses 读取权限。',
      notFoundMessage: '找不到该提交的提交状态（Commit statuses），可能当前凭据没有访问权限。',
      notFoundCode: 'GITHUB_CHECKS_NOT_FOUND',
    });
    const payload = result.data;
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.statuses)) {
      throw new GitrailError('GitHub 返回了无法识别的提交状态数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    const items = payload.statuses.map(toCommitStatus).filter(Boolean);
    const totalCount = typeof payload.total_count === 'number' && Number.isFinite(payload.total_count) ? Math.max(0, payload.total_count) : null;
    const hasMore = typeof result.link === 'string' ? linkHasNext(result.link) : (totalCount !== null ? page * perPage < totalCount : items.length === perPage);
    return { items, page, perPage, hasMore, totalCount, rateLimit: result.rateLimit || null };
  }

  function toChecksList(result) {
    return {
      items: result.items,
      page: result.page,
      perPage: result.perPage,
      hasMore: result.hasMore,
      totalCount: result.totalCount === null || result.totalCount === undefined ? result.items.length : result.totalCount,
    };
  }

  async function loadChecksSource(authContext, remote, sha, kind, displayPage, displayPerPage) {
    const fetchPage = kind === 'checkRuns' ? fetchCheckRunsPage : fetchCommitStatusPage;
    const cache = new Map();
    const requestPage = (page, perPage) => {
      const key = page + ':' + perPage;
      if (!cache.has(key)) cache.set(key, fetchPage(authContext, remote, sha, page, perPage));
      return cache.get(key);
    };
    const authenticated = Boolean(authContext.auth.authenticated);
    let rateLimit = null;
    let display;
    try {
      display = await requestPage(displayPage, displayPerPage);
      rateLimit = mergeRateLimit(rateLimit, display.rateLimit);
    } catch (error) {
      const info = checksFailureInfo(error, { authenticated });
      if (!info) throw error;
      return {
        list: toChecksList({ items: [], page: displayPage, perPage: displayPerPage, hasMore: false, totalCount: 0 }),
        source: degradedChecksSource(info.reason, info.message),
        aggregateItems: [],
        rateLimit: mergeRateLimit(rateLimit, error?.rateLimit),
      };
    }
    const aggregate = [];
    let truncated = false;
    for (let page = 1; page <= CHECKS_AGGREGATE_MAX_PAGES; page += 1) {
      let result;
      try {
        result = await requestPage(page, CHECKS_AGGREGATE_PAGE_SIZE);
        rateLimit = mergeRateLimit(rateLimit, result.rateLimit);
      } catch (error) {
        const info = checksFailureInfo(error, { authenticated });
        if (!info) throw error;
        return {
          list: toChecksList(display),
          source: degradedChecksSource(info.reason, info.message),
          aggregateItems: [],
          rateLimit: mergeRateLimit(rateLimit, error?.rateLimit),
        };
      }
      aggregate.push(...result.items);
      const reachedEnd = !result.hasMore || result.items.length === 0 || (result.totalCount !== null && page * CHECKS_AGGREGATE_PAGE_SIZE >= result.totalCount);
      if (reachedEnd) break;
      if (page === CHECKS_AGGREGATE_MAX_PAGES) truncated = true;
    }
    return { list: toChecksList(display), source: okChecksSource(truncated), aggregateItems: aggregate, rateLimit };
  }

  async function getPullRequestChecks(repo, pullNumberValue, options = {}) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const page = parseBoundedInteger(options.page, 1, 1, 1000, 'GITHUB_INVALID_PAGE', '分页参数 page');
    const perPage = parseBoundedInteger(options.perPage, CHECKS_DEFAULT_PER_PAGE, 1, CHECKS_MAX_PER_PAGE, 'GITHUB_INVALID_PER_PAGE', '分页参数 perPage');
    const authContext = await resolveAuth();
    const pullContext = await readChecksPullContext(authContext, remote, number);
    const pr = pullContext.pullRequest;
    const headSha = pr.headSha;
    if (typeof headSha !== 'string' || !COMMIT_SHA_PATTERN.test(headSha)) {
      throw new GitrailError('Pull Request 的最新提交无效，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    let rateLimit = mergeRateLimit(authContext.rateLimit, pullContext.rateLimit);
    const [runResult, statusResult] = await Promise.all([
      loadChecksSource(authContext, remote, headSha, 'checkRuns', page, perPage),
      loadChecksSource(authContext, remote, headSha, 'statuses', page, perPage),
    ]);
    rateLimit = mergeRateLimit(rateLimit, runResult.rateLimit);
    rateLimit = mergeRateLimit(rateLimit, statusResult.rateLimit);
    const runs = [];
    const seenRuns = new Set();
    for (const run of runResult.aggregateItems) {
      const key = run.id ? 'id:' + run.id : 'name:' + run.name + ':' + (run.startedAt || run.completedAt || '');
      if (seenRuns.has(key)) continue;
      seenRuns.add(key);
      runs.push(run);
    }
    const statuses = [];
    const seenStatuses = new Set();
    for (const status of statusResult.aggregateItems) {
      if (seenStatuses.has(status.context)) continue;
      seenStatuses.add(status.context);
      statuses.push(status);
    }
    const checks = summarizeChecks({ checkRuns: runs, statuses, checkRunsSource: runResult.source, statusesSource: statusResult.source });
    const readiness = pullContext.readiness && typeof pullContext.readiness === 'object' ? pullContext.readiness : {
      number: pr.number, state: pr.state, draft: pr.draft, merged: pr.merged,
      mergeable: pr.mergeable, mergeableState: pr.mergeableState, mergeStateStatus: null,
      headBranch: pr.headBranch, headSha: pr.headSha, baseBranch: pr.baseBranch, baseSha: pr.baseSha,
    };
    const fallbackUrl = 'https://github.com/' + remote.fullName + '/pull/' + number + '/checks';
    const checksUrl = safeGitHubHtmlUrl((remote.webUrl || ('https://github.com/' + remote.fullName)) + '/pull/' + number + '/checks', fallbackUrl);
    return {
      remote,
      auth: authContext.auth,
      readiness,
      pullRequest: {
        number: pr.number,
        title: pr.title,
        htmlUrl: pr.htmlUrl,
        state: pr.state,
        draft: pr.draft,
        merged: pr.merged,
        mergeable: pr.mergeable,
        mergeableState: pr.mergeableState,
        mergeStateStatus: readiness.mergeStateStatus ?? null,
        headSha: pr.headSha,
        headBranch: pr.headBranch,
        baseBranch: pr.baseBranch,
        checksUrl,
      },
      checks,
      checkRuns: runResult.list,
      statuses: statusResult.list,
      rateLimit,
    };
  }

  async function createReview(repo, pullNumberValue, input = {}) {
    const event = typeof input.event === 'string' ? input.event.trim().toUpperCase() : '';
    if (!REVIEW_EVENTS.has(event)) throw invalidReview('审查结论无效：event 只能是 COMMENT、APPROVE 或 REQUEST_CHANGES。');
    if (input.comments !== undefined && input.comments !== null && !Array.isArray(input.comments)) throw invalidReview('行内评论列表必须是数组。');
    const rawComments = Array.isArray(input.comments) ? input.comments : [];
    if (rawComments.length > MAX_REVIEW_COMMENTS) throw invalidReview('一次审查最多附带 ' + MAX_REVIEW_COMMENTS + ' 条行内评论。');
    const body = validateBodyText(input.body, { label: '审查说明', required: false, factory: invalidReview });
    const comments = rawComments.map((entry) => validateReviewCommentInput(entry, invalidReview));
    if (event !== 'COMMENT' && !body.trim()) throw invalidReview((event === 'APPROVE' ? '批准' : '请求修改') + '时必须填写审查说明。');
    if (event === 'COMMENT' && !body.trim() && comments.length === 0) throw invalidReview('请填写审查说明，或至少添加一条行内评论。');
    let commitId = validateCommitSha(input.commitId, invalidReview, false);
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth('提交 Pull Request 审查');
    let rateLimit = authContext.rateLimit || null;
    if (comments.length > 0 && !commitId) {
      const detail = await fetchPullDetail(authContext.token, remote, number);
      rateLimit = mergeRateLimit(rateLimit, detail.rateLimit);
      commitId = detail.pullRequest.headSha;
      if (!commitId) throw new GitrailError('无法确定 Pull Request 的最新提交，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    for (const comment of comments) {
      if (comment.commitId && commitId && comment.commitId !== commitId) {
        throw new GitrailError('行内评论的提交 SHA 与本次审查的提交不一致，请刷新页面后重试。', { status: 400, code: 'GITHUB_REVIEW_COMMIT_MISMATCH' });
      }
    }
    const payload = { event };
    if (body.trim()) payload.body = body;
    if (commitId) payload.commit_id = commitId;
    if (comments.length > 0) payload.comments = comments.map(restReviewCommentPayload);
    let result;
    try {
      result = await apiRequest(authContext.token, pullApiPath(remote, number, '/reviews'), {
        method: 'POST',
        body: payload,
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
        forbiddenMessage: '当前 GitHub 凭据没有提交 Pull Request 审查的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
        mapValidationMessage: mapReviewValidation,
        mapValidationCode: mapReviewValidationCode,
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    const review = toPullRequestReview(result.data, remote, number);
    if (!review) throw new GitrailError('GitHub 返回了无法识别的审查数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { review, rateLimit: mergeRateLimit(rateLimit, result.rateLimit) };
  }

  async function createPullRequestComment(repo, pullNumberValue, input = {}) {
    const body = validateBodyText(input.body, { label: '评论内容', required: true, factory: invalidComment });
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth('发表 Pull Request 评论');
    let result;
    try {
      result = await apiRequest(authContext.token, repoApiPath(remote) + '/issues/' + number + '/comments', {
        method: 'POST',
        body: { body },
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
        forbiddenMessage: '当前 GitHub 凭据没有发表 Pull Request 评论的权限。需要目标仓库的 Issues 或 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    const comment = toIssueComment(result.data, remote, number);
    if (!comment) throw new GitrailError('GitHub 返回了无法识别的评论数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { comment, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function createReviewComment(repo, pullNumberValue, input = {}) {
    const body = validateBodyText(input.body, { label: '评论内容', required: true, factory: invalidReview });
    const filePath = validateFilePath(input.filePath, invalidReview);
    const line = validateLineNumber(input.line, invalidReview, '行内评论的行号');
    const side = validateDiffSide(input.side, invalidReview);
    const range = validateRange(input.startLine, input.startSide, line, invalidReview);
    let commitId = validateCommitSha(input.commitId, invalidReview, false);
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth('发表行内评论');
    let rateLimit = authContext.rateLimit || null;
    if (!commitId) {
      const detail = await fetchPullDetail(authContext.token, remote, number);
      rateLimit = mergeRateLimit(rateLimit, detail.rateLimit);
      commitId = detail.pullRequest.headSha;
      if (!commitId) throw new GitrailError('无法确定 Pull Request 的最新提交，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    const payload = { body, commit_id: commitId, path: filePath, line, side };
    if (range.startLine !== null) { payload.start_line = range.startLine; payload.start_side = range.startSide; }
    let result;
    try {
      result = await apiRequest(authContext.token, pullApiPath(remote, number, '/comments'), {
        method: 'POST',
        body: payload,
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
        forbiddenMessage: '当前 GitHub 凭据没有发表行内评论的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
        mapValidationMessage: mapReviewValidation,
        mapValidationCode: mapReviewValidationCode,
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    const comment = toReviewComment(result.data, remote, number);
    if (!comment) throw new GitrailError('GitHub 返回了无法识别的评论数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { comment, rateLimit: mergeRateLimit(rateLimit, result.rateLimit) };
  }

  async function replyReviewComment(repo, pullNumberValue, commentIdValue, input = {}) {
    const commentId = validatePositiveId(commentIdValue, invalidComment, '评论编号');
    const body = validateBodyText(input.body, { label: '回复内容', required: true, factory: invalidComment });
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth('回复行内评论');
    let result;
    try {
      result = await apiRequest(authContext.token, pullApiPath(remote, number, '/comments/' + commentId + '/replies'), {
        method: 'POST',
        body: { body },
        notFoundMessage: '找不到要回复的评论（可能已被删除）。请刷新页面后重试。',
        forbiddenMessage: '当前 GitHub 凭据没有回复行内评论的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
      });
    } catch (error) {
      throw rethrowPullNotFound(error, number, { code: 'GITHUB_COMMENT_NOT_FOUND', message: '找不到要回复的评论（可能已被删除）。请刷新页面后重试。' });
    }
    const comment = toReviewComment(result.data, remote, number);
    if (!comment) throw new GitrailError('GitHub 返回了无法识别的评论数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { comment, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function setReviewThreadResolved(repo, pullNumberValue, threadIdValue, input = {}) {
    const threadId = typeof threadIdValue === 'string' ? threadIdValue.trim() : '';
    if (!THREAD_NODE_ID_PATTERN.test(threadId)) throw invalidThread('讨论编号无效，请刷新页面后重试。');
    if (typeof input.resolved !== 'boolean') throw invalidThread('resolved 必须是布尔值。');
    await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth('解决或重新打开讨论');
    const mutation = input.resolved ? RESOLVE_REVIEW_THREAD_MUTATION : UNRESOLVE_REVIEW_THREAD_MUTATION;
    const result = await graphqlRequest(authContext.token, mutation, { threadId }, {
      notFoundCode: 'GITHUB_THREAD_NOT_FOUND',
      notFoundMessage: '找不到要处理的讨论串，可能已被删除或当前凭据无权访问。请刷新后重试。',
      forbiddenMessage: '当前 GitHub 凭据没有解决或重开讨论的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
    });
    const thread = input.resolved ? result.data?.resolveReviewThread?.thread : result.data?.unresolveReviewThread?.thread;
    if (!thread || stringOrNull(thread.id) !== threadId || typeof thread.isResolved !== 'boolean') {
      throw new GitrailError('GitHub 返回了无法识别的讨论数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return { threadId, isResolved: thread.isResolved, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function mergePullRequest(repo, pullNumberValue, input = {}) {
    const method = typeof input.method === 'string' ? input.method.trim().toLowerCase() : '';
    if (!MERGE_METHODS.has(method)) throw invalidMerge('合并方式无效：method 只能是 merge、squash 或 rebase。');
    const sha = validateCommitSha(input.sha, invalidMerge, true);
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth('合并 Pull Request');
    let result;
    try {
      result = await apiRequest(authContext.token, pullApiPath(remote, number, '/merge'), {
        method: 'PUT',
        body: { sha, merge_method: method },
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
        forbiddenMessage: '当前 GitHub 凭据没有合并这个 Pull Request 的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic），并满足分支保护要求。',
        mapError: mapMergeError,
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    const data = result.data && typeof result.data === 'object' ? result.data : null;
    if (!data || data.merged !== true || !stringOrNull(data.sha)) {
      throw new GitrailError('GitHub 返回了无法识别的合并结果，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return {
      merged: true,
      sha: stringOrNull(data.sha),
      message: stringOrNull(data.message) || 'Pull Request 已合并',
      method,
      rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit),
    };
  }

  async function setPullRequestState(repo, pullNumberValue, input = {}) {
    const state = input.state;
    if (state !== 'open' && state !== 'closed') throw invalidPullState('Pull Request 状态只能是 open 或 closed。');
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth(state === 'closed' ? '关闭 Pull Request' : '重新打开 Pull Request');
    let result;
    try {
      result = await apiRequest(authContext.token, pullApiPath(remote, number), {
        method: 'PATCH',
        body: { state },
        notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
        forbiddenMessage: '当前 GitHub 凭据没有关闭或重新打开 Pull Request 的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
        mapError: mapPullStateError,
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    const pullRequest = toPullRequestDetail(result.data, remote);
    if (!pullRequest || pullRequest.state !== state) {
      throw new GitrailError('GitHub 返回了无法识别的 Pull Request 状态，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return { pullRequest, rateLimit: mergeRateLimit(authContext.rateLimit, result.rateLimit) };
  }

  async function setPullRequestDraft(repo, pullNumberValue, input = {}) {
    if (typeof input.draft !== 'boolean') throw invalidPullState('draft 必须是布尔值。');
    const draft = input.draft;
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth(draft ? '将 Pull Request 转换为草稿' : '将 Pull Request 标记为就绪');
    let rateLimit = authContext.rateLimit || null;
    const raw = await fetchPullRaw(authContext.token, remote, number);
    rateLimit = mergeRateLimit(rateLimit, raw.rateLimit);
    const pr = raw.pullRequest;
    if (pr.merged || pr.state !== 'open') {
      throw new GitrailError('只有开放的未合并 Pull Request 可以切换草稿/就绪状态，请刷新详情后重试。', { status: 409, code: 'GITHUB_PULL_STATE_CONFLICT' });
    }
    if (pr.draft === draft) return { draft: pr.draft, changed: false, rateLimit };
    const nodeId = raw.nodeId;
    if (!nodeId) throw new GitrailError('GitHub 返回了无法识别的 Pull Request 编号，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    const mutation = draft ? CONVERT_PULL_REQUEST_TO_DRAFT_MUTATION : MARK_PULL_REQUEST_READY_FOR_REVIEW_MUTATION;
    const result = await graphqlRequest(authContext.token, mutation, { pullRequestId: nodeId }, {
      notFoundMessage: '找不到 Pull Request #' + number + '，可能已被删除，或当前凭据没有访问权限。',
      notFoundCode: 'GITHUB_PULL_REQUEST_NOT_FOUND',
      forbiddenMessage: '当前 GitHub 凭据没有切换 Pull Request 草稿/就绪状态的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。',
    });
    const payload = draft ? result.data?.convertPullRequestToDraft : result.data?.markPullRequestReadyForReview;
    const updated = payload && typeof payload === 'object' ? payload.pullRequest : null;
    if (!updated || typeof updated.isDraft !== 'boolean' || updated.isDraft !== draft) {
      throw new GitrailError('GitHub 返回了无法识别的草稿状态，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    return { draft: updated.isDraft, changed: true, rateLimit: mergeRateLimit(rateLimit, result.rateLimit) };
  }

  async function deletePullRequestHeadBranch(repo, pullNumberValue) {
    const { number, remote } = await resolvePullContext(repo, pullNumberValue);
    const authContext = await resolveWriteAuth('删除 Pull Request 的源分支');
    let rateLimit = authContext.rateLimit || null;
    const raw = await fetchPullRaw(authContext.token, remote, number);
    rateLimit = mergeRateLimit(rateLimit, raw.rateLimit);
    const pr = raw.pullRequest;
    if (!pr.merged) {
      throw new GitrailError('Pull Request #' + number + ' 尚未合并，不能删除源分支。', { status: 409, code: 'GITHUB_PULL_REQUEST_NOT_MERGED' });
    }
    if (!pr.headRepo || !pr.baseRepo || pr.headRepo !== pr.baseRepo) {
      throw new GitrailError('这个 Pull Request 的源分支不在当前目标仓库（可能来自 fork），Gitrail 不会删除它。请到 fork 仓库手动清理。', { status: 409, code: 'GITHUB_HEAD_BRANCH_NOT_DELETABLE' });
    }
    if (!pr.headBranch || pr.headBranch === pr.baseBranch) {
      throw new GitrailError('源分支与目标分支相同或无法识别，不能删除源分支。', { status: 409, code: 'GITHUB_HEAD_BRANCH_NOT_DELETABLE' });
    }
    if (/[\x00-\x1f\x7f]/.test(pr.headBranch)) {
      throw new GitrailError('源分支名称包含无法处理的字符，不能删除。请到 GitHub 手动清理。', { status: 409, code: 'GITHUB_HEAD_BRANCH_NOT_DELETABLE' });
    }
    let result;
    try {
      result = await apiRequest(authContext.token, repoApiPath(remote) + '/git/refs/heads/' + encodeBranchRef(pr.headBranch), {
        method: 'DELETE',
        allowEmpty: true,
        notFoundMessage: '删除源分支失败：分支或仓库不存在，或当前凭据没有访问权限。合并已经完成，无需再次合并；请刷新详情确认，或到 GitHub 手动清理。',
        notFoundCode: 'GITHUB_HEAD_BRANCH_DELETE_FAILED',
        forbiddenMessage: '当前 GitHub 凭据没有删除源分支的权限。需要目标仓库的 Contents 或 Pull requests 写入权限（fine-grained）或 repo 范围（classic）；受保护的分支无法删除。',
        mapValidationMessage: () => '无法删除源分支：它可能已被删除或受 GitHub 分支保护规则保护。合并已经完成，无需再次合并；请刷新详情确认，或到 GitHub 手动清理。',
        mapValidationCode: () => 'GITHUB_HEAD_BRANCH_DELETE_FAILED',
      });
    } catch (error) { throw rethrowPullNotFound(error, number); }
    return {
      branch: pr.headBranch,
      deleted: true,
      rateLimit: mergeRateLimit(rateLimit, result.rateLimit),
    };
  }

  async function tokenForGit() {
    try {
      const context = await resolveAuth();
      return context.token || null;
    } catch { return null; }
  }

  /**
   * Resolve the temporary Git credential for an HTTPS github.com remote only.
   * Non-GitHub remotes and SSH remotes return null without touching the API.
   */
  async function gitTokenForRepo(repo, remoteName) {
    try {
      const remotes = await listRemotes(repo);
      const target = remotes.find((item) => item.name === remoteName);
      if (!target?.github) return null;
      let url;
      try { url = new URL(target.pushUrl || target.fetchUrl); } catch { return null; }
      if (url.protocol !== 'https:') return null;
      const host = url.hostname.toLowerCase();
      if (host !== 'github.com' && host !== 'www.github.com') return null;
      return await tokenForGit();
    } catch { return null; }
  }

  async function pushWithFallback(repo, remoteName, token) {
    try {
      return await pushBranchImpl(repo, { remoteName, token: token || null });
    } catch (error) {
      // A connected API token may be read-only while the machine has a working
      // SSH key or credential helper. Retry only on an authentication failure.
      if (token && error instanceof GitrailError && error.code === 'GIT_PUSH_AUTH') {
        return pushBranchImpl(repo, { remoteName, token: null });
      }
      throw error;
    }
  }

  async function pushCurrentBranch(repo) {
    const remote = await detectGitHubRemote(repo);
    if (!remote) {
      throw new GitrailError('这个仓库还没有关联 GitHub 远程仓库。请先添加 GitHub 远程，或通过“发布到 GitHub”创建仓库。', { code: 'GITHUB_REMOTE_NOT_FOUND' });
    }
    const token = await tokenForGit();
    return pushWithFallback(repo, remote.remoteName, token);
  }

  async function publishRepository(repo, input = {}) {
    const existing = await detectGitHubRemote(repo);
    if (existing) {
      throw new GitrailError('这个仓库已经关联 GitHub 远程 ' + existing.fullName + '。请直接在 GitHub 页推送当前分支。', { code: 'GITHUB_REMOTE_EXISTS' });
    }
    const info = await getRepoInfo(repo);
    if (!info.branch) throw new GitrailError('当前处于分离 HEAD 状态，请先切换到一个分支，再发布到 GitHub。', { code: 'DETACHED_HEAD' });
    if (info.empty) throw new GitrailError('当前仓库还没有提交，请先提交第一个版本，再发布到 GitHub。', { code: 'EMPTY_REPO' });
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw new GitrailError('请填写新仓库的名称。', { code: 'GITHUB_INVALID_REPO' });
    if (name.length > 100 || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
      throw new GitrailError('仓库名称只能包含 ASCII 字母、数字、点、下划线和连字符，且不超过 100 个字符。', { code: 'GITHUB_INVALID_REPO' });
    }
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (description.length > 350) throw new GitrailError('仓库简介不能超过 350 个字符。', { code: 'GITHUB_INVALID_REPO' });
    const isPrivate = input.private === true;
    const context = await resolveAuth();
    if (!context.token || !context.auth.authenticated) {
      throw new GitrailError(context.auth.invalid ? 'GitHub 凭据无效或已过期，请重新连接后再发布仓库。' : '连接 GitHub 账号后才能发布新仓库。', { status: 401, code: 'GITHUB_AUTH_REQUIRED' });
    }
    const token = context.token;
    const createdResult = await apiRequest(token, '/user/repos', {
      method: 'POST',
      body: { name, description, private: isPrivate, auto_init: false },
      authSource: context.auth.source,
      mapValidationMessage: mapRepositoryValidation,
      forbiddenMessage: '当前 GitHub 凭据没有创建仓库的权限。经典令牌需要 repo 范围；细粒度令牌需要 Administration 或 Repository creation 的读写权限。',
    });
    const data = createdResult.data && typeof createdResult.data === 'object' ? createdResult.data : {};
    const owner = stringOrNull(data.owner?.login) || context.auth.login || '';
    const createdName = stringOrNull(data.name) || name;
    const parsedClone = parseGitHubRemoteUrl(stringOrNull(data.clone_url)) || parseGitHubRemoteUrl('https://github.com/' + owner + '/' + createdName + '.git');
    if (!parsedClone || !owner) throw new GitrailError('GitHub 返回了无法识别的仓库数据，请刷新 GitHub 页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    const cloneUrl = parsedClone.webUrl + '.git';
    const remotes = await listRemotes(repo);
    const remoteName = pickPublishRemoteName(remotes);
    try {
      await addRemote(repo, remoteName, cloneUrl);
    } catch (error) {
      throw new GitrailError('已在 GitHub 创建仓库 ' + parsedClone.fullName + '，但添加本地远程 ' + remoteName + ' 失败：' + (error?.message || '未知错误') + '。请到“远程”页检查。', { status: 500, code: 'GITHUB_PUBLISH_PARTIAL', detail: error?.detail || null });
    }
    let pushed;
    try {
      pushed = await pushWithFallback(repo, remoteName, token);
    } catch (error) {
      throw new GitrailError('已在 GitHub 创建仓库 ' + parsedClone.fullName + ' 并添加本地远程 ' + remoteName + '，但推送失败：' + (error?.message || '未知错误') + '。关闭此窗口并刷新 GitHub 页后，可再次推送当前分支。', { status: error?.status || 502, code: 'GITHUB_PUBLISH_PUSH_FAILED', detail: error?.detail || null });
    }
    return {
      repository: toRepository(data, { owner: parsedClone.owner, repo: parsedClone.repo, webUrl: parsedClone.webUrl }),
      remoteName,
      remoteUrl: cloneUrl,
      branch: pushed.branch || info.branch,
      upstream: pushed.upstream || remoteName + '/' + info.branch,
    };
  }

  async function createRelease(repo, input = {}) {
    const remote = await detectGitHubRemote(repo);
    if (!remote) {
      throw new GitrailError('这个仓库还没有关联 GitHub 远程仓库。请先添加 GitHub 远程，或通过“发布到 GitHub”创建仓库。', { code: 'GITHUB_REMOTE_NOT_FOUND' });
    }
    const tagName = validateReleaseTag(input.tagName);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length > 256) throw new GitrailError('Release 标题不能超过 256 个字符。', { code: 'GITHUB_INVALID_RELEASE' });
    const body = typeof input.body === 'string' ? input.body : '';
    if (body.length > 125000) throw new GitrailError('发布说明过长，请精简到 125000 个字符以内。', { code: 'GITHUB_INVALID_RELEASE' });
    const draft = Boolean(input.draft);
    const prerelease = Boolean(input.prerelease);
    const context = await resolveAuth();
    if (!context.token || !context.auth.authenticated) {
      throw new GitrailError(context.auth.invalid ? 'GitHub 凭据无效或已过期，请重新连接后再发布版本。' : '连接 GitHub 账号后才能发布版本。', { status: 401, code: 'GITHUB_AUTH_REQUIRED' });
    }
    let targetCommitish = typeof input.targetCommitish === 'string' ? input.targetCommitish.trim() : '';
    if (!targetCommitish) {
      const info = await getRepoInfo(repo);
      targetCommitish = info.branch || '';
    }
    const payload = { tag_name: tagName, name: name || tagName, body, draft, prerelease };
    if (targetCommitish) payload.target_commitish = targetCommitish;
    const result = await apiRequest(context.token, repoApiPath(remote) + '/releases', {
      method: 'POST',
      body: payload,
      authSource: context.auth.source,
      mapValidationMessage: mapReleaseValidation,
      forbiddenMessage: '当前 GitHub 凭据没有发布 Release 的权限。需要目标仓库的 Contents 写入权限（fine-grained）或 repo 范围（classic）。',
      notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
    });
    const release = toRelease(result.data, remote);
    if (!release) throw new GitrailError('GitHub 返回了无法识别的 Release 数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { release, rateLimit: mergeRateLimit(context.rateLimit, result.rateLimit) };
  }

  async function uploadReleaseAsset(repo, releaseId, asset = {}) {
    const remote = await detectGitHubRemote(repo);
    if (!remote) {
      throw new GitrailError('这个仓库还没有关联 GitHub 远程仓库。请先添加 GitHub 远程，或通过“发布到 GitHub”创建仓库。', { code: 'GITHUB_REMOTE_NOT_FOUND' });
    }
    const id = Number(releaseId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new GitrailError('Release 编号无效，请刷新页面后重试。', { code: 'GITHUB_INVALID_RELEASE' });
    const name = validateReleaseAssetName(asset.name);
    const bytes = asset.data instanceof Uint8Array ? asset.data : null;
    const streamSource = asset.stream ?? (asset.data && typeof asset.data[Symbol.asyncIterator] === 'function' ? asset.data : null);
    const stream = !bytes && streamSource && typeof streamSource[Symbol.asyncIterator] === 'function' ? streamSource : null;
    const contentLength = Number.isSafeInteger(asset.contentLength) ? asset.contentLength : (Number.isSafeInteger(asset.length) ? asset.length : null);
    if (contentLength !== null && contentLength < 0) throw new GitrailError('上传内容长度无效。', { status: 400, code: 'GITHUB_INVALID_UPLOAD_LENGTH' });
    if (bytes) {
      if (bytes.length === 0) throw new GitrailError('产物文件为空，GitHub 不接受 0 字节的 Release 附件。', { code: 'GITHUB_INVALID_RELEASE_ASSET' });
      if (bytes.length > RELEASE_ASSET_MAX_BYTES) throw new GitrailError('产物文件超过 512 MB 的上限，请压缩或拆分后再上传。', { status: 413, code: 'RELEASE_ASSET_TOO_LARGE' });
    } else if (stream) {
      if (contentLength === 0) throw new GitrailError('产物文件为空，GitHub 不接受 0 字节的 Release 附件。', { code: 'GITHUB_INVALID_RELEASE_ASSET' });
      if (contentLength !== null && contentLength > RELEASE_ASSET_MAX_BYTES) throw new GitrailError('产物文件超过 512 MB 的上限，请压缩或拆分后再上传。', { status: 413, code: 'RELEASE_ASSET_TOO_LARGE' });
    } else {
      throw new GitrailError('产物文件为空，GitHub 不接受 0 字节的 Release 附件。', { code: 'GITHUB_INVALID_RELEASE_ASSET' });
    }
    const contentType = normalizeAssetContentType(asset.contentType);
    const context = await resolveAuth();
    if (!context.token || !context.auth.authenticated) {
      throw new GitrailError(context.auth.invalid ? 'GitHub 凭据无效或已过期，请重新连接后再上传产物。' : '连接 GitHub 账号后才能上传 Release 产物。', { status: 401, code: 'GITHUB_AUTH_REQUIRED' });
    }
    const url = uploadBase + repoApiPath(remote) + '/releases/' + id + '/assets?name=' + encodeURIComponent(name);
    const headers = {
      Accept: ACCEPT_HEADER,
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'Gitrail/' + APP_VERSION,
      Authorization: 'Bearer ' + context.token,
      'Content-Type': contentType,
    };
    let body = bytes;
    let streamError = null;
    const init = { method: 'POST', headers, body, signal: AbortSignal.timeout(Math.max(timeoutMs, 120000)) };
    if (stream) {
      body = limitedUploadStream(stream, { expectedBytes: contentLength, maxBytes: RELEASE_ASSET_MAX_BYTES }, (error) => { streamError = error; });
      init.body = body;
      init.duplex = 'half';
      if (contentLength !== null) headers['Content-Length'] = String(contentLength);
    }
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      if (streamError) throw streamError;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new GitrailError('上传产物超时，请检查网络后重试。', { status: 504, code: 'GITHUB_TIMEOUT' });
      }
      throw new GitrailError('无法连接 GitHub 上传服务，请检查网络后重试。', { status: 502, code: 'GITHUB_UNREACHABLE' });
    }
    const rateLimit = rateFromHeaders(response.headers);
    let payload = null;
    try {
      const text = await response.text();
      if (text) payload = JSON.parse(text);
    } catch {
      if (response.ok) throw new GitrailError('GitHub 返回了无法解析的数据，请稍后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    }
    if (!response.ok) {
      throw createApiError(response.status, payload, {
        rateLimit,
        authSource: context.auth.source,
        oauthScope,
        mapValidationMessage: mapReleaseAssetValidation,
        forbiddenMessage: '当前 GitHub 凭据没有上传 Release 附件的权限。需要目标仓库的 Contents 写入权限（fine-grained）或 repo 范围（classic）。',
        notFoundMessage: '找不到要上传产物的 Release（可能已被删除）。请刷新页面后重试。',
      });
    }
    const parsed = toReleaseAsset(payload);
    if (!parsed) throw new GitrailError('GitHub 返回了无法识别的 Release 附件数据，请刷新页面确认。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { asset: parsed, releaseId: id, rateLimit: mergeRateLimit(context.rateLimit, rateLimit) };
  }

  const ISSUE_WRITE_FORBIDDEN = '当前 GitHub 凭据没有写入 Issue 的权限。需要目标仓库的 Issues 读写权限（fine-grained）或 repo 范围（classic）；仓库已归档、关闭 Issue 功能或内容被锁定时也会拒绝修改。';
  const ISSUE_REMOTE_REQUIRED = '这个仓库还没有关联 GitHub 远程仓库。请先在“远程”页添加一个 GitHub 地址。';

  async function issueRemote(repo) {
    const remote = await detectGitHubRemote(repo);
    if (!remote) throw new GitrailError(ISSUE_REMOTE_REQUIRED, { code: 'GITHUB_REMOTE_NOT_FOUND' });
    return remote;
  }

  function issueNotFoundMessage(remote, number) {
    return '找不到 Issue #' + number + '（' + remote.fullName + '），它可能已被删除、转移到其他仓库，或当前凭据没有访问权限。';
  }

  function issueReadContext(remote, number) {
    return {
      notFoundMessage: issueNotFoundMessage(remote, number),
      notFoundCode: 'GITHUB_ISSUE_NOT_FOUND',
      goneMessage: 'Issue #' + number + ' 已被删除或转移到其他仓库，请刷新 Issue 列表后重试。',
      goneCode: 'GITHUB_ISSUE_GONE',
      forbiddenMessage: '当前 GitHub 凭据没有读取这个 Issue 的权限。',
    };
  }

  async function requireIssueAuth(action) {
    const context = await resolveAuth();
    if (!context.token || !context.auth.authenticated) {
      throw new GitrailError(context.auth.invalid
        ? 'GitHub 凭据无效或已过期，请重新连接后再' + action + '。'
        : '连接 GitHub 账号后才能' + action + '。', { status: 401, code: 'GITHUB_AUTH_REQUIRED' });
    }
    return context;
  }

  async function listIssues(repo, input = {}) {
    const remote = await issueRemote(repo);
    const state = parseIssueListState(input.state);
    const { page, perPage } = parseIssuePagination({ page: input.page, perPage: input.perPage }, { perPage: 10 });
    const context = await resolveAuth();
    const result = await apiRequest(context.token, repoApiPath(remote) + '/issues?state=' + state + '&sort=updated&direction=desc&per_page=' + perPage + '&page=' + page, {
      notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
      forbiddenMessage: '当前 GitHub 凭据没有读取这个仓库 Issue 列表的权限。',
    });
    if (!Array.isArray(result.data)) throw new GitrailError('GitHub 返回了无法识别的 Issue 列表数据，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    const rawCount = result.data.length;
    const issues = result.data
      .filter((item) => item && !item.pull_request)
      .map((item) => toIssue(item, remote))
      .filter(Boolean);
    const hasMore = typeof result.hasNext === 'boolean' ? result.hasNext : rawCount >= perPage;
    return { issues, state, page, perPage, hasMore, rateLimit: mergeRateLimit(context.rateLimit, result.rateLimit) };
  }

  async function getIssue(repo, numberInput) {
    const number = parseIssueNumber(numberInput);
    const remote = await issueRemote(repo);
    const context = await resolveAuth();
    const result = await apiRequest(context.token, repoApiPath(remote) + '/issues/' + number, issueReadContext(remote, number));
    if (result.data?.pull_request) throw new GitrailError('#' + number + ' 是一个 Pull Request，不是 Issue。这里只管理 Issue。', { status: 400, code: 'GITHUB_NOT_AN_ISSUE' });
    const issue = toIssueDetail(result.data, remote);
    if (!issue) throw new GitrailError('GitHub 返回了无法识别的 Issue 数据，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { issue, rateLimit: mergeRateLimit(context.rateLimit, result.rateLimit) };
  }

  async function listIssueComments(repo, numberInput, input = {}) {
    const number = parseIssueNumber(numberInput);
    const remote = await issueRemote(repo);
    const { page, perPage } = parseIssuePagination({ page: input.page, perPage: input.perPage }, { perPage: 20 });
    const context = await resolveAuth();
    const result = await apiRequest(context.token, repoApiPath(remote) + '/issues/' + number + '/comments?per_page=' + perPage + '&page=' + page, issueReadContext(remote, number));
    if (!Array.isArray(result.data)) throw new GitrailError('GitHub 返回了无法识别的评论列表数据，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    const rawCount = result.data.length;
    const comments = result.data.map((item) => toIssueComment(item, remote, number)).filter(Boolean);
    const hasMore = typeof result.hasNext === 'boolean' ? result.hasNext : rawCount >= perPage;
    return { comments, page, perPage, hasMore, rateLimit: mergeRateLimit(context.rateLimit, result.rateLimit) };
  }

  async function listIssueOptions(repo) {
    const remote = await issueRemote(repo);
    const context = await resolveAuth();
    let rateLimit = context.rateLimit;
    const labels = [];
    const assignees = [];
    const seenLabels = new Set();
    const seenAssignees = new Set();
    let labelsDone = false;
    let assigneesDone = false;
    const maxPages = 10;
    for (let page = 1; page <= maxPages && (!labelsDone || !assigneesDone); page += 1) {
      const requests = [];
      if (!labelsDone) {
        requests.push(apiRequest(context.token, repoApiPath(remote) + '/labels?per_page=100&page=' + page, {
          notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
          forbiddenMessage: '当前 GitHub 凭据没有读取这个仓库标签列表的权限。',
        }).then((result) => ({ kind: 'labels', result })));
      }
      if (!assigneesDone) {
        requests.push(apiRequest(context.token, repoApiPath(remote) + '/assignees?per_page=100&page=' + page, {
          notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
          forbiddenMessage: '当前 GitHub 凭据没有读取这个仓库可指派成员列表的权限。',
        }).then((result) => ({ kind: 'assignees', result })));
      }
      const settled = await Promise.allSettled(requests);
      for (const entry of settled) {
        if (entry.status === 'rejected') throw entry.reason;
        const { kind, result } = entry.value;
        rateLimit = mergeRateLimit(rateLimit, result.rateLimit);
        if (!Array.isArray(result.data)) throw new GitrailError('GitHub 返回了无法识别的 Issue 选项数据，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
        if (kind === 'labels') {
          for (const item of result.data) {
            const label = toIssueLabel(item);
            const key = label ? label.name.toLowerCase() : '';
            if (label && !seenLabels.has(key)) { seenLabels.add(key); labels.push(label); }
          }
          const hasMore = typeof result.hasNext === 'boolean' ? result.hasNext : result.data.length >= 100;
          if (!hasMore) labelsDone = true;
        } else {
          for (const item of result.data) {
            const assignee = toIssueAssignee(item);
            const key = assignee ? assignee.login.toLowerCase() : '';
            if (assignee && !seenAssignees.has(key)) { seenAssignees.add(key); assignees.push(assignee); }
          }
          const hasMore = typeof result.hasNext === 'boolean' ? result.hasNext : result.data.length >= 100;
          if (!hasMore) assigneesDone = true;
        }
      }
    }
    return { labels, assignees, rateLimit };
  }

  async function createIssue(repo, input = {}) {
    const remote = await issueRemote(repo);
    const payload = normalizeNewIssueInput(input);
    const context = await requireIssueAuth('创建 Issue');
    const result = await apiRequest(context.token, repoApiPath(remote) + '/issues', {
      method: 'POST',
      body: payload,
      mapValidationMessage: mapIssueValidation,
      forbiddenMessage: ISSUE_WRITE_FORBIDDEN,
      notFoundMessage: '找不到 GitHub 仓库 ' + remote.fullName + '，或当前凭据没有访问权限。',
    });
    const issue = toIssueDetail(result.data, remote);
    if (!issue) throw new GitrailError('GitHub 返回了无法识别的 Issue 数据，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { issue, rateLimit: mergeRateLimit(context.rateLimit, result.rateLimit) };
  }

  async function assertIssueWriteTarget(context, remote, number) {
    const result = await apiRequest(context.token, repoApiPath(remote) + '/issues/' + number, issueReadContext(remote, number));
    if (result.data?.pull_request) throw new GitrailError('#' + number + ' 是一个 Pull Request，不是 Issue。这里只管理 Issue。', { status: 400, code: 'GITHUB_NOT_AN_ISSUE' });
  }

  async function updateIssue(repo, numberInput, input = {}) {
    const number = parseIssueNumber(numberInput);
    const remote = await issueRemote(repo);
    const payload = normalizeIssueUpdateInput(input);
    const context = await requireIssueAuth('修改 Issue');
    // GitHub's issues endpoint also accepts Pull Request numbers. Check the target
    // first so we never PATCH a Pull Request before discovering its type.
    await assertIssueWriteTarget(context, remote, number);
    const result = await apiRequest(context.token, repoApiPath(remote) + '/issues/' + number, {
      method: 'PATCH',
      body: payload,
      mapValidationMessage: mapIssueValidation,
      forbiddenMessage: ISSUE_WRITE_FORBIDDEN,
      notFoundMessage: issueNotFoundMessage(remote, number),
      notFoundCode: 'GITHUB_ISSUE_NOT_FOUND',
      goneMessage: 'Issue #' + number + ' 已被删除或转移到其他仓库，请刷新 Issue 列表后重试。',
      goneCode: 'GITHUB_ISSUE_GONE',
    });
    if (result.data?.pull_request) throw new GitrailError('#' + number + ' 是一个 Pull Request，不是 Issue。这里只管理 Issue。', { status: 400, code: 'GITHUB_NOT_AN_ISSUE' });
    const issue = toIssueDetail(result.data, remote);
    if (!issue) throw new GitrailError('GitHub 返回了无法识别的 Issue 数据，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { issue, rateLimit: mergeRateLimit(context.rateLimit, result.rateLimit) };
  }

  async function createIssueComment(repo, numberInput, input = {}) {
    const number = parseIssueNumber(numberInput);
    const remote = await issueRemote(repo);
    const body = validateIssueCommentBody(input?.body);
    const context = await requireIssueAuth('发表评论');
    await assertIssueWriteTarget(context, remote, number);
    const result = await apiRequest(context.token, repoApiPath(remote) + '/issues/' + number + '/comments', {
      method: 'POST',
      body: { body },
      mapValidationMessage: mapIssueValidation,
      forbiddenMessage: ISSUE_WRITE_FORBIDDEN,
      notFoundMessage: issueNotFoundMessage(remote, number),
      notFoundCode: 'GITHUB_ISSUE_NOT_FOUND',
      goneMessage: 'Issue #' + number + ' 已被删除或转移到其他仓库，请刷新 Issue 列表后重试。',
      goneCode: 'GITHUB_ISSUE_GONE',
    });
    const comment = toIssueComment(result.data, remote, number);
    if (!comment) throw new GitrailError('GitHub 返回了无法识别的评论数据，请刷新页面后重试。', { status: 502, code: 'GITHUB_BAD_RESPONSE' });
    return { comment, rateLimit: mergeRateLimit(context.rateLimit, result.rateLimit) };
  }

  return {
    overview, connect, disconnect, createPullRequest, listRemoteBranches, pushCurrentBranch, publishRepository,
    gitTokenForRepo,
    createRelease, uploadReleaseAsset,
    getPullRequestBundle, listPullRequestFiles, listPullRequestCommits, listPullRequestReviews, listPullRequestComments,
    listPullRequestThreads, getPullRequestMergeReadiness, getPullRequestChecks,
    mergePullRequest, setPullRequestState, setPullRequestDraft, deletePullRequestHeadBranch,
    createReview, createPullRequestComment, createReviewComment, replyReviewComment, setReviewThreadResolved,

    listIssues, getIssue, listIssueComments, listIssueOptions, createIssue, updateIssue, createIssueComment,

    oauthInfo, configureOAuth, startDeviceAuthorization, pollDeviceAuthorization, cancelDeviceAuthorization,
  };
}
