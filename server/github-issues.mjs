import { GitrailError } from './git.mjs';

export const ISSUE_TITLE_MAX = 256;
export const ISSUE_BODY_MAX = 65536;
export const ISSUE_COMMENT_MAX = 65536;
export const ISSUE_LABEL_NAME_MAX = 50;
export const ISSUE_LABELS_MAX = 100;
export const ISSUE_ASSIGNEES_MAX = 10;
export const ISSUE_PAGE_MAX = 100;
export const ISSUE_LIST_STATES = ['open', 'closed', 'all'];
const ISSUE_PAGE_MAX_NUMBER = 10000;
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function invalidIssue(message) {
  return new GitrailError(message, { status: 400, code: 'GITHUB_INVALID_ISSUE' });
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

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function numberOr(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Issue numbers are positive integers; never interpolate arbitrary input into REST paths. */
export function parseIssueNumber(value) {
  const raw = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^[1-9]\d{0,9}$/.test(raw)) throw invalidIssue('Issue 编号无效，请输入正整数。');
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number <= 0) throw invalidIssue('Issue 编号无效，请输入正整数。');
  return number;
}

function parseIntegerField(value, label, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const raw = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,6}$/.test(raw)) throw invalidIssue(label + '必须是 ' + min + ' 到 ' + max + ' 之间的整数。');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw invalidIssue(label + '必须是 ' + min + ' 到 ' + max + ' 之间的整数。');
  return parsed;
}

export function parseIssuePagination(input = {}, defaults = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const fallbackPerPage = Number.isInteger(defaults.perPage) ? defaults.perPage : 10;
  const page = parseIntegerField(source.page, '页码', 1, ISSUE_PAGE_MAX_NUMBER, 1);
  const perPage = parseIntegerField(source.perPage, '每页数量', 1, ISSUE_PAGE_MAX, fallbackPerPage);
  return { page, perPage };
}

export function parseIssueListState(value) {
  if (value === undefined || value === null || value === '') return 'open';
  const state = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!ISSUE_LIST_STATES.includes(state)) throw invalidIssue('Issue 状态筛选只能是 open、closed 或 all。');
  return state;
}

export function validateIssueTitle(value) {
  if (typeof value !== 'string') throw invalidIssue('请填写 Issue 标题。');
  const title = value.trim();
  if (!title) throw invalidIssue('Issue 标题不能为空。');
  if (title.length > ISSUE_TITLE_MAX) throw invalidIssue('Issue 标题不能超过 256 个字符。');
  if (CONTROL_CHARS.test(title)) throw invalidIssue('Issue 标题包含不可见的控制字符。');
  return title;
}

export function validateIssueBody(value, options = {}) {
  const label = options.label || 'Issue 正文';
  const max = Number.isInteger(options.max) ? options.max : ISSUE_BODY_MAX;
  if (typeof value !== 'string') throw invalidIssue(label + '格式无效。');
  if (options.required === true && !value.trim()) throw invalidIssue(label + '不能为空。');
  if (value.length > max) throw invalidIssue(label + '不能超过 ' + max + ' 个字符。');
  return value;
}

export function validateIssueCommentBody(value) {
  return validateIssueBody(value, { label: '评论内容', required: true, max: ISSUE_COMMENT_MAX });
}

export function normalizeIssueLabels(value) {
  if (!Array.isArray(value)) throw invalidIssue('标签必须是名称数组。');
  if (value.length > ISSUE_LABELS_MAX) throw invalidIssue('一个 Issue 最多设置 ' + ISSUE_LABELS_MAX + ' 个标签。');
  const seen = new Set();
  const labels = [];
  for (const item of value) {
    if (typeof item !== 'string') throw invalidIssue('标签名称必须是文本。');
    const name = item.trim();
    if (!name) throw invalidIssue('标签名称不能为空。');
    if (name.length > ISSUE_LABEL_NAME_MAX) throw invalidIssue('标签名称不能超过 ' + ISSUE_LABEL_NAME_MAX + ' 个字符。');
    if (CONTROL_CHARS.test(name)) throw invalidIssue('标签名称包含不可见的控制字符。');
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(name);
  }
  return labels;
}

export function normalizeIssueAssignees(value) {
  if (!Array.isArray(value)) throw invalidIssue('指派人必须是用户名数组。');
  if (value.length > ISSUE_ASSIGNEES_MAX) throw invalidIssue('一个 Issue 最多指派 ' + ISSUE_ASSIGNEES_MAX + ' 位成员。');
  const seen = new Set();
  const assignees = [];
  for (const item of value) {
    if (typeof item !== 'string') throw invalidIssue('指派人用户名必须是文本。');
    const login = item.trim();
    if (!login || login.length > 39 || !LOGIN_PATTERN.test(login)) throw invalidIssue('指派人用户名无效，请从仓库可指派成员中选择。');
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    assignees.push(login);
  }
  return assignees;
}

export function normalizeNewIssueInput(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const payload = { title: validateIssueTitle(source.title), body: source.body === undefined ? '' : validateIssueBody(source.body) };
  if (source.labels !== undefined) payload.labels = normalizeIssueLabels(source.labels);
  if (source.assignees !== undefined) payload.assignees = normalizeIssueAssignees(source.assignees);
  return payload;
}

export function normalizeIssueUpdateInput(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const payload = {};
  if (source.title !== undefined) payload.title = validateIssueTitle(source.title);
  if (source.body !== undefined) payload.body = validateIssueBody(source.body);
  if (source.state !== undefined) {
    if (source.state !== 'open' && source.state !== 'closed') throw invalidIssue('Issue 状态只能是 open 或 closed。');
    payload.state = source.state;
  }
  if (source.labels !== undefined) payload.labels = normalizeIssueLabels(source.labels);
  if (source.assignees !== undefined) payload.assignees = normalizeIssueAssignees(source.assignees);
  if (Object.keys(payload).length === 0) throw invalidIssue('请提供要修改的内容。');
  return payload;
}

export function normalizeLabelColor(value) {
  const raw = typeof value === 'string' ? value.trim().replace(/^#/, '') : '';
  return /^[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : null;
}

export function toIssueLabel(data) {
  if (typeof data === 'string') {
    const name = data.trim();
    return name ? { name, color: null, description: null } : null;
  }
  if (!data || typeof data !== 'object') return null;
  const name = stringOrNull(data.name);
  if (!name) return null;
  return {
    name,
    color: normalizeLabelColor(data.color),
    description: stringOrNull(data.description),
  };
}

export function toIssueAssignee(data) {
  if (!data || typeof data !== 'object') return null;
  const login = stringOrNull(data.login);
  if (!login) return null;
  return {
    login,
    avatarUrl: safeHttpsUrl(data.avatar_url),
    htmlUrl: safeGitHubHtmlUrl(data.html_url, 'https://github.com/' + encodeURIComponent(login)),
  };
}

export function toIssueDetail(data, remote) {
  if (!data || typeof data !== 'object' || data.pull_request) return null;
  const number = numberOr(data.number, NaN);
  if (!Number.isFinite(number) || number <= 0) return null;
  const title = stringOrNull(data.title);
  if (!title) return null;
  const login = stringOrNull(data.user?.login);
  const fallbackUrl = remote.webUrl + '/issues/' + number;
  const labels = Array.isArray(data.labels) ? data.labels.map(toIssueLabel).filter(Boolean) : [];
  const assignees = Array.isArray(data.assignees) ? data.assignees.map(toIssueAssignee).filter(Boolean) : [];
  return {
    number,
    title,
    body: typeof data.body === 'string' ? data.body : '',
    htmlUrl: safeGitHubHtmlUrl(data.html_url, fallbackUrl),
    author: login || '未知作者',
    authorAvatarUrl: safeHttpsUrl(data.user?.avatar_url),
    authorHtmlUrl: safeGitHubHtmlUrl(data.user?.html_url, login ? 'https://github.com/' + encodeURIComponent(login) : null),
    labels,
    assignees,
    comments: numberOr(data.comments),
    state: data.state === 'closed' ? 'closed' : 'open',
    stateReason: stringOrNull(data.state_reason),
    locked: Boolean(data.locked),
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at) || stringOrNull(data.created_at),
    closedAt: stringOrNull(data.closed_at),
    closedBy: stringOrNull(data.closed_by?.login),
  };
}

export function toIssueComment(data, remote, issueNumber = null) {
  if (!data || typeof data !== 'object') return null;
  const id = numberOr(data.id, NaN);
  if (!Number.isFinite(id) || id <= 0) return null;
  const login = stringOrNull(data.user?.login);
  const fallbackUrl = remote.webUrl + (issueNumber ? '/issues/' + issueNumber : '/issues') + '#issuecomment-' + id;
  return {
    id,
    body: typeof data.body === 'string' ? data.body : '',
    author: login || '未知作者',
    authorAvatarUrl: safeHttpsUrl(data.user?.avatar_url),
    authorHtmlUrl: safeGitHubHtmlUrl(data.user?.html_url, login ? 'https://github.com/' + encodeURIComponent(login) : null),
    htmlUrl: safeGitHubHtmlUrl(data.html_url, fallbackUrl),
    createdAt: stringOrNull(data.created_at),
    updatedAt: stringOrNull(data.updated_at) || stringOrNull(data.created_at),
    authorAssociation: stringOrNull(data.author_association),
  };
}

function flattenedValidation(payload) {
  if (!Array.isArray(payload?.errors)) return [];
  return payload.errors.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') return [entry.field, entry.message || entry.code].filter(Boolean).join('：');
    return '';
  }).filter(Boolean);
}

/** Map GitHub 422 validation payloads to actionable Chinese messages. */
export function mapIssueValidation(payload) {
  const raw = typeof payload?.message === 'string' ? payload.message : '';
  const text = [raw, ...flattenedValidation(payload)].filter(Boolean).join(' ').toLowerCase();
  if (!text) return null;
  if (text.includes('issues are disabled')) return '这个 GitHub 仓库已关闭 Issue 功能，无法创建或修改 Issue。';
  if (text.includes('archived')) return '这个 GitHub 仓库已归档，Issue 为只读状态，无法修改。';
  if (text.includes('locked')) return '这个 Issue 已被锁定，目前不能修改或评论。';
  if (/title/.test(text) && /(blank|empty|missing|required)/.test(text)) return 'Issue 标题不能为空。';
  if (/title/.test(text) && /(too long|longer than|maximum|exceeds?)/.test(text)) return 'Issue 标题不能超过 256 个字符。';
  if (/body/.test(text) && /(blank|empty|missing|required)/.test(text)) return '内容不能为空：请填写 Issue 正文或评论内容。';
  if (/body/.test(text) && /(too long|longer than|maximum|exceeds?)/.test(text)) return '正文或评论内容过长，请精简到 65536 个字符以内。';
  if (/assignee/.test(text)) return '所选指派人无效或不是这个仓库可指派的成员。请刷新指派人列表后重新选择。';
  if (/label/.test(text)) return '所选标签无效或不存在。请刷新标签列表后重新选择。';
  return null;
}

function safeBody(req) {
  const body = req.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function updateInputFromBody(body) {
  const input = {};
  for (const key of ['title', 'body', 'state', 'labels', 'assignees']) {
    if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) input[key] = body[key];
  }
  return input;
}

/** Register Issue endpoints. Non-GET requests are already gated by the /api session-token middleware. */
export function registerGitHubIssueRoutes(app, { wrap, rootOf, github }) {
  app.get('/api/github/issues', wrap(async (req, res) => {
    const root = await rootOf(req);
    const result = await github.listIssues(root, {
      state: req.query?.state,
      page: req.query?.page,
      perPage: req.query?.per_page,
    });
    res.json(result);
  }));

  app.get('/api/github/issue', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await github.getIssue(root, req.query?.number));
  }));

  app.get('/api/github/issue/comments', wrap(async (req, res) => {
    const root = await rootOf(req);
    const result = await github.listIssueComments(root, req.query?.number, {
      page: req.query?.page,
      perPage: req.query?.per_page,
    });
    res.json(result);
  }));

  app.get('/api/github/issue-options', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await github.listIssueOptions(root));
  }));

  app.post('/api/github/issues', wrap(async (req, res) => {
    const body = safeBody(req);
    const root = await rootOf(req);
    const result = await github.createIssue(root, {
      title: body.title,
      body: body.body,
      labels: body.labels,
      assignees: body.assignees,
    });
    res.status(201).json({ ok: true, ...result });
  }));

  app.post('/api/github/issue/update', wrap(async (req, res) => {
    const body = safeBody(req);
    const root = await rootOf(req);
    const result = await github.updateIssue(root, body.number, updateInputFromBody(body));
    res.json({ ok: true, ...result });
  }));

  app.post('/api/github/issue/comments', wrap(async (req, res) => {
    const body = safeBody(req);
    const root = await rootOf(req);
    const result = await github.createIssueComment(root, body.number, { body: body.body });
    res.status(201).json({ ok: true, ...result });
  }));
}
