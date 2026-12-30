import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'g3-issues-ui');
const repoPath = path.join(SANDBOX, 'repo');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoPath, { recursive: true });

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, timeout = 20000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(60); }
  throw new Error('waitFor timeout: ' + label);
}

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/github', width: 1440, height: 1000 });
window.document.body.innerHTML = '<div id="root"></div>';
window.document.documentElement.dataset.theme = 'light';
window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
window.scrollTo = () => {};
if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
if (window.HTMLDialogElement) {
  window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
}
window.localStorage.setItem('gitrail.lastRepo', repoPath);
window.localStorage.setItem('gitrail.theme', 'light');

const realFetch = globalThis.fetch.bind(globalThis);
const bootstrapResponse = await realFetch(BASE + '/api/bootstrap');
if (!bootstrapResponse.ok) throw new Error('无法读取本地 bootstrap：' + bootstrapResponse.status);
const realSessionToken = (await bootstrapResponse.json()).sessionToken;
ok(typeof realSessionToken === 'string' && realSessionToken.length > 0, 'bootstrap returned a session token');

const anonAuth = { authenticated: false, login: null, name: null, avatarUrl: null, htmlUrl: null, source: null, invalid: false };
const sessionAuth = { authenticated: true, login: 'octo-user', name: 'Octo User', avatarUrl: null, htmlUrl: 'https://github.com/octo-user', source: 'session', invalid: false };
const repository = {
  id: 42, name: 'demo', fullName: 'octo/demo', owner: 'octo', description: '供 Issue 界面测试使用的 GitHub 仓库',
  htmlUrl: 'https://github.com/octo/demo', defaultBranch: 'main', private: false, archived: false, fork: false,
  stars: 10, forks: 2, watchers: 1, openIssuesCount: 11, language: 'TypeScript',
  updatedAt: '2026-12-20T08:00:00Z', pushedAt: '2026-12-21T09:00:00Z',
};
const remote = { remoteName: 'origin', owner: 'octo', repo: 'demo', fullName: 'octo/demo', webUrl: 'https://github.com/octo/demo', fetchUrl: 'https://github.com/octo/demo.git', pushUrl: 'https://github.com/octo/demo.git' };
const repoLabels = [
  { name: 'bug', color: 'd73a4a', description: '需要修复' },
  { name: 'docs', color: 'd1d5da', description: '文档相关' },
  { name: 'ux', color: 'a2eeef', description: null },
];
const repoAssignees = [
  { login: 'alice', avatarUrl: null, htmlUrl: 'https://github.com/alice' },
  { login: 'octo-user', avatarUrl: null, htmlUrl: 'https://github.com/octo-user' },
];
const state = { phase: 'anonymous' };
const calls = { issueList: [], issueDetail: [], issueComments: [], issueOptions: 0, createIssue: [], updateIssue: [], createComment: [], session: [] };
const failures = { detail: {}, create: null, update: null, comment: null, listOnce: null };
const details = new Map();
const commentsByIssue = new Map();
let nextIssueNumber = 200;
let nextCommentId = 9001;
let stampCounter = 0;
function stamp() { stampCounter += 1; return '2026-12-28T09:' + String(stampCounter % 60).padStart(2, '0') + ':00Z'; }
function labelObject(name) { return repoLabels.find((label) => label.name === name) || { name, color: 'd1d5da', description: null }; }
function assigneeObject(login) { return repoAssignees.find((user) => user.login === login) || { login, avatarUrl: null, htmlUrl: 'https://github.com/' + login }; }
function addIssue(input) {
  const detail = {
    number: input.number, title: input.title, body: input.body || '', htmlUrl: 'https://github.com/octo/demo/issues/' + input.number,
    author: input.author || 'bob', authorAvatarUrl: null, authorHtmlUrl: 'https://github.com/' + (input.author || 'bob'),
    labels: (input.labels || []).map(labelObject), assignees: (input.assignees || []).map(assigneeObject),
    comments: input.comments || 0, state: input.state || 'open', stateReason: null, locked: false,
    createdAt: input.createdAt || '2026-12-19T08:00:00Z', updatedAt: input.updatedAt || stamp(), closedAt: null, closedBy: null,
  };
  details.set(detail.number, detail);
  if (!commentsByIssue.has(detail.number)) commentsByIssue.set(detail.number, []);
  return detail;
}
function summaryOf(detail) {
  return {
    number: detail.number, title: detail.title, htmlUrl: detail.htmlUrl, author: detail.author,
    labels: detail.labels.map((label) => label.name), comments: detail.comments, state: detail.state,
    createdAt: detail.createdAt, updatedAt: detail.updatedAt,
  };
}
function issuesForState(which) {
  return Array.from(details.values())
    .filter((detail) => which === 'all' || detail.state === which)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)) || left.number - right.number);
}
addIssue({ number: 7, title: '记录 GitHub 使用流程', body: '第一段说明。\n第二行内容。', labels: ['docs', 'enhancement'], assignees: ['alice'], comments: 21, updatedAt: '2026-12-27T09:00:00Z' });
addIssue({ number: 8, title: '改进权限提示', body: '权限说明需要更清楚。', labels: ['ux'], assignees: [], updatedAt: '2026-12-26T09:00:00Z' });
addIssue({ number: 9, title: '列表中的第三个议题', body: '第三个。', labels: ['bug'], assignees: [], updatedAt: '2026-12-25T09:00:00Z' });
addIssue({ number: 10, title: '已关闭的旧问题', body: '这个问题已经解决。', labels: ['docs'], assignees: [], state: 'closed', updatedAt: '2026-12-24T09:00:00Z' });
addIssue({ number: 11, title: '已关闭的重复问题', body: '重复。', labels: [], assignees: [], state: 'closed', updatedAt: '2026-12-23T09:00:00Z' });
for (let number = 101; number <= 108; number += 1) {
  addIssue({ number, title: number === 108 ? '第二页的 Issue' : '列表填充 Issue #' + number, body: '填充内容 ' + number, labels: [], assignees: [], updatedAt: '2026-12-22T09:00:00Z' });
}
details.get(7).labels = [labelObject('docs'), labelObject('enhancement')];
const pageOneComments = [];
for (let index = 1; index <= 21; index += 1) {
  pageOneComments.push({
    id: 5000 + index, body: index === 1 ? '第一条评论：已确认问题。' : index === 21 ? '第二页的最后一条评论。' : '评论内容 ' + index,
    author: index % 2 === 0 ? 'octo-user' : 'alice', authorAvatarUrl: null, authorHtmlUrl: 'https://github.com/' + (index % 2 === 0 ? 'octo-user' : 'alice'),
    htmlUrl: 'https://github.com/octo/demo/issues/7#issuecomment-' + (5000 + index),
    createdAt: '2026-12-20T08:' + String(index).padStart(2, '0') + ':00Z', updatedAt: '2026-12-20T08:' + String(index).padStart(2, '0') + ':00Z',
    authorAssociation: index === 1 ? 'MEMBER' : 'NONE',
  });
}
commentsByIssue.set(7, pageOneComments);

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
function errorResponse(status, message, code) {
  return jsonResponse({ error: message, code, detail: null }, status);
}
function requestToken(init = {}) {
  const headers = init.headers || {};
  return headers['X-Gitrail-Token'] || headers['x-gitrail-token'] || headers.Authorization || null;
}
function parseBody(init = {}) { return JSON.parse(init.body || '{}'); }
function overviewPayload() {
  const openIssues = issuesForState('open');
  return {
    remote, auth: state.phase === 'session' ? sessionAuth : anonAuth, repository, pullRequests: [],
    issues: openIssues.slice(0, 2).map(summaryOf), releases: [],
    rateLimit: { remaining: 4990, limit: 5000, resetAt: '2026-12-28T10:00:00Z' },
    oauth: { enabled: false, scope: 'repo read:user' }, error: null, fetchedAt: '2026-12-28T09:00:00Z',
  };
}
function mockIssueDetail(url) {
  const number = Number(url.searchParams.get('number'));
  calls.issueDetail.push({ number });
  const failure = failures.detail[number];
  if (failure) { delete failures.detail[number]; return jsonResponse({ error: failure.message, code: failure.code, detail: null }, failure.status); }
  const detail = details.get(number);
  if (!detail) return errorResponse(404, '找不到 Issue #' + number + '。', 'GITHUB_ISSUE_NOT_FOUND');
  return jsonResponse({ issue: detail, rateLimit: { remaining: 4970, limit: 5000, resetAt: null } });
}
function mockIssueList(url) {
  const which = url.searchParams.get('state') || 'open';
  const page = Number(url.searchParams.get('page') || '1');
  const perPage = Number(url.searchParams.get('per_page') || '10');
  calls.issueList.push({ state: which, page, perPage });
  if (failures.listOnce) {
    const failure = failures.listOnce; failures.listOnce = null;
    return errorResponse(failure.status, failure.message, failure.code);
  }
  const pool = issuesForState(which);
  const items = pool.slice((page - 1) * perPage, page * perPage).map(summaryOf);
  return jsonResponse({ issues: items, state: which, page, perPage, hasMore: page * perPage < pool.length, rateLimit: { remaining: 4980, limit: 5000, resetAt: null } });
}
function mockIssueComments(url, init, method) {
  if (method === 'POST') {
    const body = parseBody(init);
    const number = Number(body.number);
    calls.createComment.push({ number, body: body.body, path: body.path, token: requestToken(init) });
    if (failures.comment) {
      const failure = failures.comment; failures.comment = null;
      return errorResponse(failure.status, failure.message, failure.code);
    }
    const detail = details.get(number);
    if (!detail) return errorResponse(404, '找不到 Issue #' + number + '。', 'GITHUB_ISSUE_NOT_FOUND');
    const list = commentsByIssue.get(number) || [];
    const comment = {
      id: nextCommentId++, body: body.body, author: 'octo-user', authorAvatarUrl: null, authorHtmlUrl: 'https://github.com/octo-user',
      htmlUrl: 'https://github.com/octo/demo/issues/' + number + '#issuecomment-' + (nextCommentId - 1),
      createdAt: stamp(), updatedAt: stamp(), authorAssociation: 'OWNER',
    };
    list.push(comment); commentsByIssue.set(number, list); detail.comments = list.length;
    return jsonResponse({ ok: true, comment, rateLimit: { remaining: 4960, limit: 5000, resetAt: null } }, 201);
  }
  const number = Number(url.searchParams.get('number'));
  const page = Number(url.searchParams.get('page') || '1');
  const perPage = Number(url.searchParams.get('per_page') || '20');
  calls.issueComments.push({ number, page, perPage });
  const list = commentsByIssue.get(number) || [];
  return jsonResponse({ comments: list.slice((page - 1) * perPage, page * perPage), page, perPage, hasMore: page * perPage < list.length, rateLimit: { remaining: 4975, limit: 5000, resetAt: null } });
}
function mockIssueUpdate(init) {
  const body = parseBody(init);
  const payload = { ...body }; delete payload.path; delete payload.number;
  calls.updateIssue.push({ number: body.number, path: body.path, payload, token: requestToken(init) });
  if (failures.update) {
    const failure = failures.update; failures.update = null;
    return errorResponse(failure.status, failure.message, failure.code);
  }
  const detail = details.get(body.number);
  if (!detail) return errorResponse(404, '找不到 Issue #' + body.number + '。', 'GITHUB_ISSUE_NOT_FOUND');
  if (payload.title !== undefined) detail.title = payload.title;
  if (payload.body !== undefined) detail.body = payload.body;
  if (payload.labels !== undefined) detail.labels = payload.labels.map(labelObject);
  if (payload.assignees !== undefined) detail.assignees = payload.assignees.map(assigneeObject);
  if (payload.state !== undefined) {
    detail.state = payload.state;
    detail.closedAt = payload.state === 'closed' ? stamp() : null;
  }
  detail.updatedAt = stamp();
  return jsonResponse({ ok: true, issue: detail, rateLimit: { remaining: 4965, limit: 5000, resetAt: null } });
}
async function mockGitHub(url, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  const pathname = url.pathname;
  if (method === 'GET' && pathname === '/api/github/overview') return jsonResponse(overviewPayload());
  if (method === 'GET' && pathname === '/api/github/issues') return mockIssueList(url);
  if (method === 'POST' && pathname === '/api/github/issues') {
    const body = parseBody(init);
    calls.createIssue.push({ path: body.path, title: body.title, body: body.body, labels: body.labels, assignees: body.assignees, token: requestToken(init) });
    if (failures.create) {
      const failure = failures.create; failures.create = null;
      return errorResponse(failure.status, failure.message, failure.code);
    }
    const number = nextIssueNumber++;
    const detail = addIssue({ number, title: body.title, body: body.body, labels: body.labels || [], assignees: body.assignees || [], author: 'octo-user' });
    return jsonResponse({ ok: true, issue: detail, rateLimit: { remaining: 4950, limit: 5000, resetAt: null } }, 201);
  }
  if (method === 'GET' && pathname === '/api/github/issue') return mockIssueDetail(url);
  if (pathname === '/api/github/issue/comments') return mockIssueComments(url, init, method);
  if (method === 'GET' && pathname === '/api/github/issue-options') {
    calls.issueOptions += 1;
    return jsonResponse({ labels: repoLabels, assignees: repoAssignees, rateLimit: { remaining: 4978, limit: 5000, resetAt: null } });
  }
  if (method === 'POST' && pathname === '/api/github/issue/update') return mockIssueUpdate(init);
  if (method === 'POST' && pathname === '/api/github/session') {
    const body = parseBody(init);
    calls.session.push(body.token);
    if (body.token === 'github_pat_ui_valid_token') { state.phase = 'session'; return jsonResponse({ ok: true, auth: sessionAuth, rateLimit: { remaining: 4999, limit: 5000, resetAt: null } }); }
    return errorResponse(401, 'GitHub 凭据无效或已过期，请重新连接 GitHub。', 'GITHUB_AUTH_INVALID');
  }
  return errorResponse(404, '接口不存在。', 'NOT_FOUND');
}
const fetchWrapper = (input, init) => {
  const raw = typeof input === 'string' ? input : input.url;
  const url = new URL(raw, BASE);
  if (url.pathname.startsWith('/api/github/')) return mockGitHub(url, init);
  return realFetch(url.toString(), init);
};
const globals = {
  window, document: window.document, navigator: window.navigator, location: window.location, history: window.history,
  localStorage: window.localStorage, sessionStorage: window.sessionStorage, HTMLElement: window.HTMLElement, Element: window.Element,
  Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, InputEvent: window.InputEvent,
  CustomEvent: window.CustomEvent, FormData: window.FormData, File: window.File, Blob: window.Blob, FileReader: window.FileReader,
  DOMParser: window.DOMParser, XMLHttpRequest: window.XMLHttpRequest, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0), cancelAnimationFrame: (id) => clearTimeout(id),
  matchMedia: window.matchMedia, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, Image: window.Image,
  HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement, HTMLDialogElement: window.HTMLDialogElement,
  HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment,
  NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper,
};
for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
const errors = [];
window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function buttonIn(root, text) { return Array.from(root.querySelectorAll('button')).find((element) => (element.textContent || '').includes(text) && !element.disabled); }
function setInputValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}
function openDialog() { return document.querySelector('dialog[open]'); }
function closeDialog() { const button = openDialog()?.querySelector('.modal__close'); ok(button, 'dialog close button'); button.click(); }

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.github-page .github-repo-card')), 60000, 'GitHub page with repository');
  equal(calls.issueList.length, 0, 'no issue requests on PR overview');
  document.querySelector('[data-github-section=issues]').click();
  await waitFor(() => document.querySelectorAll('.github-issues-card .github-row--issue').length === 10, 15000, 'paginated issue list page 1');
  console.log('Issue list loaded for anonymous access');

  // ---- 1. 列表分页 + 失败重试 + 状态筛选 ----
  equal(document.querySelector('.github-issues-card .github-count').textContent, '10', 'page one lists ten issues');
  ok(calls.issueList.some((entry) => entry.state === 'open' && entry.page === 1 && entry.perPage === 10), 'first page request uses state=open page=1 per_page=10');
  ok(!buttonIn(document.querySelector('.github-issues-card'), '新建 Issue'), 'anonymous users do not get the create issue action');
  ok(document.querySelector('.github-issue-readonly-pill')?.textContent.includes('连接账号后可写入'), 'read-only hint shown for anonymous users');
  let nextButton = document.querySelector('.github-pager__next');
  ok(nextButton && !nextButton.disabled, 'next page enabled when hasMore is true');
  failures.listOnce = { status: 502, message: 'GitHub 服务暂时不可用（HTTP 502），请稍后重试。', code: 'GITHUB_API_UNAVAILABLE' };
  nextButton.click();
  await waitFor(() => Boolean(document.querySelector('.github-issues-card .github-issue-error')), 8000, 'list page failure shown');
  ok(document.querySelector('.github-issues-card .github-issue-error').textContent.includes('暂时不可用'), 'list page error message shown');
  buttonIn(document.querySelector('.github-issues-card'), '重试').click();
  await waitFor(() => document.querySelectorAll('.github-issues-card .github-row--issue').length === 1 && document.querySelector('.github-row--issue')?.textContent.includes('第二页的 Issue'), 8000, 'retry loads page 2');
  equal(document.querySelector('.github-pager__label').textContent, '第 2 页', 'pager reflects page 2');
  ok(document.querySelector('.github-pager__next').disabled, 'next disabled on the last page');
  document.querySelector('.github-pager__prev').click();
  await waitFor(() => document.querySelectorAll('.github-issues-card .github-row--issue').length === 10, 8000, 'previous page returns to page 1');
  equal(calls.issueList.filter((entry) => entry.state === 'open').length, 4, 'list requested page 1, failed page 2, retried page 2 and returned to page 1');
  document.querySelector('#github-issues-tab-closed').click();
  await waitFor(() => document.querySelectorAll('.github-issues-card .github-row--issue').length === 2 && document.querySelector('.github-row--issue')?.textContent.includes('已关闭的旧问题'), 8000, 'closed tab shows closed issues');
  ok(calls.issueList.at(-1).state === 'closed' && calls.issueList.at(-1).page === 1, 'state filter requests state=closed page=1');
  ok(document.querySelector('.github-row--issue .github-pill--closed'), 'closed state pill rendered in list');
  document.querySelector('#github-issues-tab-open').click();
  await waitFor(() => document.querySelectorAll('.github-issues-card .github-row--issue').length === 10 && byText('.github-row--issue', '记录 GitHub 使用流程'), 8000, 'open tab restores open issues');
  console.log('Issue list pagination, retry and state filter passed');

  // ---- 2. 匿名详情 + 评论分页 + 只读 ----
  const issue7Trigger = document.querySelector('.github-row--issue .github-issue-open');
  ok(issue7Trigger && issue7Trigger.textContent.includes('记录 GitHub 使用流程'), 'issue title is a detail trigger');
  issue7Trigger.focus();
  issue7Trigger.click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-detail')), 8000, 'issue detail modal opens');
  await waitFor(() => document.querySelector('#github-issue-comments-heading') && document.querySelectorAll('.github-issue-comment').length === 20, 8000, 'first page of comments loads');
  const detailDialog = openDialog();
  equal(detailDialog.querySelector('.github-issue-detail__title').textContent, '记录 GitHub 使用流程');
  ok(detailDialog.querySelector('.github-issue-detail__meta').textContent.includes('bob'), 'detail shows author');
  ok(detailDialog.querySelector('.github-issue-body').textContent.includes('第一段说明。') && detailDialog.querySelector('.github-issue-body').textContent.includes('第二行内容。'), 'issue body keeps line breaks');
  ok(detailDialog.querySelector('.github-issue-detail').textContent.includes('docs'), 'detail shows labels');
  ok(detailDialog.querySelector('.github-issue-assignee')?.textContent.includes('alice'), 'detail shows assignees');
  ok(detailDialog.querySelector('.github-pill--open')?.textContent.includes('开放中'), 'detail shows open state');
  equal(detailDialog.querySelector('.github-issue-detail__meta a')?.getAttribute('target'), '_blank', 'external link opens a new tab');
  await waitFor(() => document.activeElement?.classList.contains('github-issue-detail__title'), 3000, 'focus moves into the detail heading');
  ok(detailDialog.querySelector('.github-issue-readonly')?.textContent.includes('匿名只读访问'), 'anonymous detail shows read-only notice');
  ok(detailDialog.querySelector('.github-issue-readonly')?.textContent.includes('连接 GitHub 账号'), 'read-only notice explains login requirement');
  ok(!detailDialog.querySelector('.github-issue-edit'), 'anonymous users cannot edit');
  ok(!detailDialog.querySelector('.github-issue-state-toggle'), 'anonymous users cannot close or reopen');
  ok(!detailDialog.querySelector('#github-issue-comment-input'), 'anonymous users do not get a comment composer');
  ok(detailDialog.querySelector('.github-issue-comments').textContent.includes('已加载 20 / 21 条'), 'comment pagination progress shown');
  ok(detailDialog.querySelector('.github-issue-comments').textContent.includes('第一条评论：已确认问题。'), 'first comment rendered');
  const loadMore = detailDialog.querySelector('.github-issue-comments__more');
  ok(loadMore && loadMore.textContent.includes('加载更多评论'), 'load more comments button shown');
  loadMore.click();
  await waitFor(() => detailDialog.querySelectorAll('.github-issue-comment').length === 21, 8000, 'second page of comments appended');
  ok(detailDialog.querySelector('.github-issue-comments').textContent.includes('第二页的最后一条评论。'), 'appended comment visible');
  const commentCalls = calls.issueComments.filter((entry) => entry.number === 7);
  equal(commentCalls.length, 2, 'comments requested twice');
  equal(commentCalls[0].page, 1); equal(commentCalls[1].page, 2); equal(commentCalls[0].perPage, 20);
  ok(!detailDialog.querySelector('.github-issue-comments__more'), 'no more comments button after the last page');
  closeDialog();
  await waitFor(() => !openDialog(), 5000, 'detail modal closes');
  await waitFor(() => document.activeElement === issue7Trigger, 3000, 'focus returns to the issue trigger');
  console.log('Anonymous issue detail, comment pagination and read-only state passed');

  // ---- 3. 详情 404 可恢复 ----
  failures.detail[8] = { status: 404, message: '找不到 Issue #8（octo/demo），它可能已被删除、转移到其他仓库，或当前凭据没有访问权限。', code: 'GITHUB_ISSUE_NOT_FOUND' };
  const issue8Trigger = Array.from(document.querySelectorAll('.github-row--issue .github-issue-open')).find((button) => button.textContent.includes('改进权限提示'));
  ok(issue8Trigger, 'second issue trigger exists');
  issue8Trigger.click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-detail-error .github-issue-error')), 8000, 'detail 404 error shown');
  const detailError = openDialog().querySelector('.github-issue-error');
  ok(detailError.textContent.includes('找不到 Issue #8'), '404 message shown in dialog');
  ok(detailError.textContent.includes('GITHUB_ISSUE_NOT_FOUND'), 'error code shown in dialog');
  buttonIn(openDialog(), '重试').click();
  await waitFor(() => openDialog()?.querySelector('.github-issue-detail__title')?.textContent === '改进权限提示', 8000, 'retry loads issue detail');
  closeDialog();
  await waitFor(() => !openDialog(), 5000, 'detail error modal closes');
  console.log('Issue detail 404 recovery passed');

  // ---- 4. 登录后出现写操作入口 ----
  byText('.github-account__actions button', '连接 GitHub').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('#github-token')), 4000, 'auth modal opens');
  setInputValue(document.querySelector('#github-token'), 'github_pat_ui_valid_token');
  openDialog().querySelector('button[type="submit"]').click();
  await waitFor(() => !openDialog(), 8000, 'auth modal closes');
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('@octo-user'), 10000, 'account connected');
  await waitFor(() => Boolean(buttonIn(document.querySelector('.github-issues-card'), '新建 Issue')), 8000, 'create issue action available after login');
  equal(calls.session[0], 'github_pat_ui_valid_token', 'session token submitted');
  console.log('Login enables Issue write actions');

  // ---- 5. 新建 Issue：403 保留草稿 → 重试成功 ----
  buttonIn(document.querySelector('.github-issues-card'), '新建 Issue').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('#github-issue-title')), 4000, 'create issue modal opens');
  await waitFor(() => openDialog()?.querySelectorAll('.github-issue-edit-form, .github-issue-form input[type="checkbox"]').length >= 5, 8000, 'repository labels and assignees loaded');
  await waitFor(() => document.activeElement?.id === 'github-issue-title', 3000, 'create modal focuses the title');
  const createDialog = openDialog();
  ok(createDialog.querySelector('.github-issue-permission').textContent.includes('Issues 读写权限'), 'create modal explains permission requirements');
  const createLabelValues = Array.from(createDialog.querySelectorAll('.github-issue-form fieldset:first-of-type input[type="checkbox"]')).map((input) => input.value);
  equal(createLabelValues.sort().join(','), 'bug,docs,ux', 'label options come from repository labels');
  const createAssigneeValues = Array.from(createDialog.querySelectorAll('.github-issue-form fieldset:last-of-type input[type="checkbox"]')).map((input) => input.value);
  equal(createAssigneeValues.sort().join(','), 'alice,octo-user', 'assignee options come from repository assignees');
  setInputValue(document.querySelector('#github-issue-title'), '新建 Issue：草稿保留');
  setInputValue(document.querySelector('#github-issue-body'), '这是新建正文。\n第二行。');
  createDialog.querySelector('input[type="checkbox"][value="docs"]').click();
  createDialog.querySelector('input[type="checkbox"][value="alice"]').click();
  await waitFor(() => createDialog.querySelector('input[value="docs"]').checked && createDialog.querySelector('input[value="alice"]').checked, 2000, 'label and assignee selections toggled');
  failures.create = { status: 403, message: '当前 GitHub 凭据没有写入 Issue 的权限。需要目标仓库的 Issues 读写权限（fine-grained）或 repo 范围（classic）；仓库已归档、关闭 Issue 功能或内容被锁定时也会拒绝修改。', code: 'GITHUB_FORBIDDEN' };
  createDialog.querySelector('.github-issue-submit').click();
  await waitFor(() => Boolean(createDialog.querySelector('.github-issue-error')), 5000, 'create 403 error shown');
  const createError = createDialog.querySelector('.github-issue-error').textContent;
  ok(createError.includes('没有写入 Issue 的权限'), 'create 403 explains missing permission');
  ok(createError.includes('Issues 读写权限') && createError.includes('草稿'), 'create error includes permission guidance and draft note');
  ok(createDialog.isConnected && openDialog() === createDialog, 'create modal stays open after failure');
  equal(document.querySelector('#github-issue-title').value, '新建 Issue：草稿保留', 'title draft kept after failure');
  equal(document.querySelector('#github-issue-body').value, '这是新建正文。\n第二行。', 'body draft kept after failure');
  ok(createDialog.querySelector('input[value="docs"]').checked && createDialog.querySelector('input[value="alice"]').checked, 'label/assignee drafts kept after failure');
  equal(calls.createIssue.length, 1, 'failed create sent once');
  ok(calls.createIssue[0].token === realSessionToken, 'create request carried the local session token');
  createDialog.querySelector('.github-issue-submit').click();
  await waitFor(() => !openDialog(), 10000, 'create modal closes after success');
  await waitFor(() => Boolean(byText('.github-row--issue', '新建 Issue：草稿保留')), 10000, 'created issue appears in the list');
  equal(calls.createIssue.length, 2, 'create retried once');
  const createPayload = calls.createIssue[1];
  equal(createPayload.path, repoPath, 'create sends the repository path');
  equal(createPayload.title, '新建 Issue：草稿保留'); equal(createPayload.body, '这是新建正文。\n第二行。');
  equal((createPayload.labels || []).join(','), 'docs'); equal((createPayload.assignees || []).join(','), 'alice');
  ok(document.body.textContent.includes('已创建 Issue #200'), 'create toast shown');
  console.log('Issue creation with 403 draft retention and retry passed');

  // ---- 6. 编辑标题/正文/标签/指派人：422 保留草稿 → 重试 & 局部更新 ----
  const createdTrigger = Array.from(document.querySelectorAll('.github-row--issue .github-issue-open')).find((button) => button.textContent.includes('新建 Issue：草稿保留'));
  ok(createdTrigger, 'created issue trigger exists');
  createdTrigger.click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-edit')), 8000, 'detail opens for created issue with write actions');
  await waitFor(() => openDialog()?.querySelectorAll('.github-issue-comment').length === 0 && Boolean(openDialog()?.querySelector('#github-issue-comment-input')), 8000, 'comment composer visible for authenticated user');
  const optionsBeforeEdit = calls.issueOptions;
  openDialog().querySelector('.github-issue-edit').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('#github-issue-edit-title')), 4000, 'edit form opens');
  await waitFor(() => openDialog()?.querySelectorAll('.github-issue-edit-form input[type="checkbox"]').length === 5, 8000, 'edit options loaded from repository');
  ok(calls.issueOptions > optionsBeforeEdit, 'edit form asks the repository for labels and assignees');
  await waitFor(() => document.activeElement?.id === 'github-issue-edit-title', 3000, 'edit form focuses the title');
  const editDialog = openDialog();
  equal(editDialog.querySelector('#github-issue-edit-title').value, '新建 Issue：草稿保留');
  equal(editDialog.querySelector('#github-issue-edit-body').value, '这是新建正文。\n第二行。');
  ok(editDialog.querySelector('input[value="docs"]').checked, 'existing label is preselected');
  ok(editDialog.querySelector('input[value="alice"]').checked, 'existing assignee is preselected');
  setInputValue(document.querySelector('#github-issue-edit-title'), '编辑后的标题');
  setInputValue(document.querySelector('#github-issue-edit-body'), '编辑后的正文。\n保留草稿。');
  editDialog.querySelector('input[type="checkbox"][value="ux"]').click();
  editDialog.querySelector('input[type="checkbox"][value="octo-user"]').click();
  await waitFor(() => editDialog.querySelector('input[value="ux"]').checked && editDialog.querySelector('input[value="octo-user"]').checked, 2000, 'additional label and assignee selected');
  failures.update = { status: 422, message: 'GitHub 拒绝了该请求：Validation Failed | title：is too long', code: 'GITHUB_VALIDATION' };
  editDialog.querySelector('.github-issue-edit-save').click();
  await waitFor(() => Boolean(editDialog.querySelector('.github-issue-edit-form .github-issue-error')), 5000, 'edit 422 error shown');
  const editError = editDialog.querySelector('.github-issue-edit-form .github-issue-error').textContent;
  ok(editError.includes('Validation Failed') && editError.includes('GITHUB_VALIDATION'), '422 error details shown');
  ok(editError.includes('草稿'), '422 error explains the draft is kept');
  equal(document.querySelector('#github-issue-edit-title').value, '编辑后的标题', 'edited title kept after failure');
  equal(document.querySelector('#github-issue-edit-body').value, '编辑后的正文。\n保留草稿。', 'edited body kept after failure');
  ok(editDialog.querySelector('input[value="ux"]').checked && editDialog.querySelector('input[value="octo-user"]').checked, 'label/assignee edits kept after failure');
  equal(calls.updateIssue.length, 1, 'failed update sent once');
  ok(calls.updateIssue[0].token === realSessionToken, 'update request carried the local session token');
  editDialog.querySelector('.github-issue-edit-save').click();
  await waitFor(() => !openDialog()?.querySelector('#github-issue-edit-title'), 8000, 'edit form closes after save');
  await waitFor(() => openDialog()?.querySelector('.github-issue-detail__title')?.textContent === '编辑后的标题', 5000, 'detail title updates after save');
  ok(openDialog().querySelector('.github-issue-body').textContent.includes('编辑后的正文。'), 'detail body updates after save');
  ok(Array.from(openDialog().querySelectorAll('.github-issue-label')).some((element) => element.textContent === 'ux'), 'detail labels update after save');
  ok(Array.from(openDialog().querySelectorAll('.github-issue-assignee')).some((element) => element.textContent.includes('octo-user')), 'detail assignees update after save');
  ok(document.body.textContent.includes('已保存 Issue #200 的修改'), 'save toast shown');
  const firstUpdate = calls.updateIssue[1];
  equal(firstUpdate.number, 200); equal(firstUpdate.path, repoPath);
  equal(firstUpdate.payload.title, '编辑后的标题'); equal(firstUpdate.payload.body, '编辑后的正文。\n保留草稿。');
  equal(firstUpdate.payload.labels.sort().join(','), 'docs,ux'); equal(firstUpdate.payload.assignees.sort().join(','), 'alice,octo-user');
  // 只改标题时只发送 title，验证局部更新。
  openDialog().querySelector('.github-issue-edit').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('#github-issue-edit-title')), 4000, 'edit form reopens');
  setInputValue(document.querySelector('#github-issue-edit-title'), '只改标题');
  await waitFor(() => !openDialog().querySelector('.github-issue-edit-save').disabled, 3000, 'save enabled after title change');
  openDialog().querySelector('.github-issue-edit-save').click();
  await waitFor(() => calls.updateIssue.length === 3, 8000, 'second save sent');
  await waitFor(() => !openDialog()?.querySelector('#github-issue-edit-title'), 8000, 'edit form closes after second save');
  equal(Object.keys(calls.updateIssue[2].payload).join(','), 'title', 'unchanged labels/assignees/body are not resent');
  console.log('Issue edit with 422 draft retention, partial update and retry passed');

  // ---- 7. 评论：403 保留草稿 → 重试成功 ----
  const commentInput = document.querySelector('#github-issue-comment-input');
  ok(commentInput, 'comment composer available');
  setInputValue(commentInput, '这是一条重要评论，失败后必须保留。');
  failures.comment = { status: 403, message: '当前 GitHub 凭据没有写入 Issue 的权限。需要目标仓库的 Issues 读写权限（fine-grained）或 repo 范围（classic）；仓库已归档、关闭 Issue 功能或内容被锁定时也会拒绝修改。', code: 'GITHUB_FORBIDDEN' };
  document.querySelector('.github-issue-comment-submit').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-comment-form .github-issue-error')), 5000, 'comment 403 error shown');
  const commentError = openDialog().querySelector('.github-issue-comment-form .github-issue-error').textContent;
  ok(commentError.includes('Issues 读写权限') && commentError.includes('草稿'), 'comment 403 explains permission and draft retention');
  equal(document.querySelector('#github-issue-comment-input').value, '这是一条重要评论，失败后必须保留。', 'comment draft kept after failure');
  equal(calls.createComment.length, 1, 'failed comment sent once');
  ok(calls.createComment[0].token === realSessionToken, 'comment request carried the local session token');
  document.querySelector('.github-issue-comment-submit').click();
  await waitFor(() => calls.createComment.length === 2, 8000, 'comment retried');
  await waitFor(() => Array.from(openDialog().querySelectorAll('.github-issue-comment')).some((element) => element.textContent.includes('这是一条重要评论，失败后必须保留。')), 8000, 'new comment rendered');
  equal(document.querySelector('#github-issue-comment-input').value, '', 'comment composer clears after success');
  ok(document.body.textContent.includes('已发表评论'), 'comment toast shown');
  equal(calls.createComment[1].number, 200, 'comment targets the current issue');
  equal(calls.createComment[1].body, '这是一条重要评论，失败后必须保留。');
  console.log('Issue comment with 403 draft retention and retry passed');

  // ---- 8. 关闭/重开：审批式确认 + 限流可恢复 ----
  let stateToggle = openDialog().querySelector('.github-issue-state-toggle');
  ok(stateToggle && stateToggle.textContent.includes('关闭 Issue'), 'close action available');
  const updatesBeforeClose = calls.updateIssue.length;
  stateToggle.click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-confirm')), 4000, 'close confirmation panel opens');
  equal(calls.updateIssue.length, updatesBeforeClose, 'closing requires explicit confirmation');
  ok(openDialog().querySelector('.github-issue-confirm').textContent.includes('确认关闭 Issue #200'), 'confirmation copy names the issue');
  const cancelButton = buttonIn(openDialog().querySelector('.github-issue-confirm'), '取消');
  ok(cancelButton, 'confirmation has a cancel action');
  ok(document.activeElement === cancelButton, 'focus moves to the safe cancel action');
  cancelButton.click();
  await waitFor(() => !openDialog().querySelector('.github-issue-confirm'), 3000, 'confirmation closes on cancel');
  await waitFor(() => document.activeElement === openDialog().querySelector('.github-issue-state-toggle'), 3000, 'focus returns to state toggle after cancel');
  equal(calls.updateIssue.length, updatesBeforeClose, 'cancel sends no request');
  openDialog().querySelector('.github-issue-state-toggle').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-confirm')), 4000, 'close confirmation reopens');
  failures.update = { status: 429, message: 'GitHub API 请求次数已达上限，请稍后重试（配额预计在 12月28日 10:00 重置）。连接 GitHub 账号可获得更高配额。', code: 'GITHUB_RATE_LIMITED' };
  buttonIn(openDialog().querySelector('.github-issue-confirm'), '确认关闭').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-confirm .github-issue-error')), 5000, 'state update rate limit error shown');
  const stateError = openDialog().querySelector('.github-issue-confirm .github-issue-error').textContent;
  ok(stateError.includes('上限') && stateError.includes('重置'), 'rate limit explanation includes reset hint');
  ok(stateError.includes('配额受限') && stateError.includes('草稿'), 'rate limit hint explains recovery');
  ok(openDialog().querySelector('.github-issue-confirm'), 'confirmation panel stays open after failure');
  ok(openDialog().querySelector('.github-pill--open'), 'issue remains open after failed close');
  equal(calls.updateIssue.at(-1).payload.state, 'closed');
  buttonIn(openDialog().querySelector('.github-issue-confirm'), '确认关闭').click();
  await waitFor(() => openDialog()?.querySelector('.github-pill--closed'), 8000, 'issue closes after retry');
  ok(openDialog().querySelector('.github-pill--closed').textContent.includes('已关闭'), 'closed state shown');
  ok(!openDialog().querySelector('.github-issue-confirm'), 'confirmation closes after success');
  ok(openDialog().querySelector('.github-issue-state-toggle').textContent.includes('重新打开 Issue'), 'toggle offers reopen after closing');
  ok(document.body.textContent.includes('已关闭 Issue #200'), 'close toast shown');
  const closePayload = calls.updateIssue.at(-1);
  equal(JSON.stringify(closePayload.payload), JSON.stringify({ state: 'closed' }), 'closing sends only the state field');
  await waitFor(() => !Array.from(document.querySelectorAll('.github-row--issue .github-issue-open')).some((button) => button.textContent.includes('只改标题')), 8000, 'closed issue leaves the open list');
  openDialog().querySelector('.github-issue-state-toggle').click();
  await waitFor(() => Boolean(openDialog()?.querySelector('.github-issue-confirm')), 4000, 'reopen confirmation opens');
  ok(openDialog().querySelector('.github-issue-confirm').textContent.includes('确认重新打开 Issue #200'), 'reopen confirmation copy shown');
  buttonIn(openDialog().querySelector('.github-issue-confirm'), '确认重新打开').click();
  await waitFor(() => openDialog()?.querySelector('.github-pill--open'), 8000, 'issue reopens');
  ok(openDialog().querySelector('.github-issue-state-toggle').textContent.includes('关闭 Issue'), 'toggle returns to close action');
  ok(document.body.textContent.includes('已重新打开 Issue #200'), 'reopen toast shown');
  equal(JSON.stringify(calls.updateIssue.at(-1).payload), JSON.stringify({ state: 'open' }), 'reopening sends only the state field');
  await waitFor(() => Array.from(document.querySelectorAll('.github-row--issue .github-issue-open')).some((button) => button.textContent.includes('只改标题')), 8000, 'reopened issue returns to the open list');
  closeDialog();
  await waitFor(() => !openDialog(), 5000, 'issue detail closes');
  console.log('Issue close/reopen confirmation, rate limit recovery passed');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('GITHUB ISSUES UI FLOW OK checks=' + checks + ' listCalls=' + calls.issueList.length + ' updates=' + calls.updateIssue.length);
} catch (error) {
  console.error('GITHUB ISSUES UI FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 2200));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
}
