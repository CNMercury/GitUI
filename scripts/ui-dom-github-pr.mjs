import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const repoPath = fs.existsSync(path.join(ROOT, 'demo-repo')) ? path.join(ROOT, 'demo-repo') : ROOT;
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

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

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const anonAuth = { authenticated: false, login: null, name: null, avatarUrl: null, htmlUrl: null, source: null, invalid: false };
const sessionAuth = { authenticated: true, login: 'octo-user', name: 'Octo User', avatarUrl: null, htmlUrl: 'https://github.com/octo-user', source: 'session', invalid: false };
const repo = {
  id: 42, name: 'demo', fullName: 'octo/demo', owner: 'octo', description: 'PR 审阅界面测试仓库',
  htmlUrl: 'https://github.com/octo/demo', defaultBranch: 'main', private: false, archived: false, fork: false,
  stars: 123, forks: 4, watchers: 2, openIssuesCount: 1, language: 'TypeScript',
  updatedAt: '2026-12-22T08:00:00Z', pushedAt: '2026-12-22T08:00:00Z',
};
const remote = {
  remoteName: 'origin', owner: 'octo', repo: 'demo', fullName: 'octo/demo', webUrl: 'https://github.com/octo/demo',
  fetchUrl: 'https://github.com/octo/demo.git', pushUrl: 'https://github.com/octo/demo.git',
};
const pr12 = {
  number: 12, title: '添加 PR 审阅面板', htmlUrl: 'https://github.com/octo/demo/pull/12', author: 'alice',
  headBranch: 'feature/review', baseBranch: 'main', draft: false, state: 'open',
  createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-22T08:00:00Z', comments: 1,
};
const ANON_NOTE = '当前为匿名读取：仅通过 REST 展示审查评论，无法获取讨论的已解决状态。连接 GitHub 账号后可查看解决状态并解决或重新打开讨论。';
const rateLimit = { remaining: 4990, limit: 5000, resetAt: '2026-12-28T10:00:00Z' };
let phase = 'anonymous';
let commentMode = 'ok';
let inlineMode = 'ok';
let replyMode = 'ok';
let resolveMode = 'ok';
const calls = {
  overview: 0, bundle: [], files: [], commits: [], threads: [], sessions: [], comments: [], reviews: [], inline: [], replies: [], resolves: [],
};
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
let nextCommentId = 9101;
let nextReviewId = 601;
let nextReviewCommentId = 7101;
const state = {
  filesLoaded: false, commitsLoaded: false, threadsLoaded: false,
  prDetail: {
    number: 12, title: '添加 PR 审阅面板', body: '这个 PR 增加 PR 详情、审查与讨论面板。', htmlUrl: 'https://github.com/octo/demo/pull/12',
    author: 'alice', authorAvatarUrl: null, state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean',
    headBranch: 'feature/review', headSha: HEAD_SHA, headRepo: 'octo/demo', baseBranch: 'main',
    baseSha: '89abcdef0123456789abcdef0123456789abcdef', baseRepo: 'octo/demo',
    createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-22T08:00:00Z', closedAt: null, mergedAt: null,
    comments: 1, reviewComments: 1, commits: 2, additions: 8, deletions: 2, changedFiles: 2,
    labels: ['enhancement'], requestedReviewers: ['bob'],
  },
  filesPage1: [{
    filename: 'src/app.ts', previousFilename: null, status: 'modified', additions: 2, deletions: 1, changes: 3, sha: 'file-a',
    patch: '@@ -10,3 +10,3 @@\n const before = 1;\n-const removed = 0;\n+const added = 2;\n export { before };',
    patchTruncated: false, blobUrl: 'https://github.com/octo/demo/blob/head/src/app.ts', rawUrl: 'https://github.com/octo/demo/raw/head/src/app.ts',
  }],
  filesPage2: [{
    filename: 'src/extra.ts', previousFilename: null, status: 'added', additions: 1, deletions: 0, changes: 1, sha: 'file-b',
    patch: '@@ -0,0 +1 @@\n+export const extra = true;', patchTruncated: false, blobUrl: null, rawUrl: null,
  }],
  commitsPage1: [{
    sha: HEAD_SHA, shortSha: HEAD_SHA.slice(0, 7), message: 'feat: 增加 PR 审阅面板\n\n详细说明', subject: 'feat: 增加 PR 审阅面板',
    author: 'alice', authorEmail: 'alice@example.com', authorLogin: 'alice', authorAvatarUrl: null,
    date: '2026-12-21T08:00:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12/commits/' + HEAD_SHA,
  }],
  commitsPage2: [{
    sha: '89abcdef0123456789abcdef0123456789abcdef', shortSha: '89abcde', message: 'test: 补充 UI 回归', subject: 'test: 补充 UI 回归',
    author: 'bob', authorEmail: 'bob@example.com', authorLogin: 'bob', authorAvatarUrl: null,
    date: '2026-12-22T08:00:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12/commits/89abcdef0123456789abcdef0123456789abcdef',
  }],
  reviews: [],
  comments: [{
    id: 9001, author: 'bob', authorAvatarUrl: null, body: '请补充测试。', createdAt: '2026-12-21T09:00:00Z',
    updatedAt: '2026-12-21T09:00:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12#issuecomment-9001', authorAssociation: 'MEMBER',
  }],
  threads: [{
    id: 'PRRT_kwDOThread1', resolved: false, outdated: false, path: 'src/app.ts', line: 11, startLine: null, side: 'RIGHT',
    resolvedBy: null, commentsTotal: 1, commentsTruncated: false,
    comments: [{
      id: 7001, nodeId: 'PRRC_kwDOComment1', author: 'bob', authorAvatarUrl: null, body: '这里需要补充单元测试。',
      createdAt: '2026-12-21T09:10:00Z', updatedAt: '2026-12-21T09:10:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12#discussion_r7001',
      path: 'src/app.ts', line: 11, originalLine: 11, startLine: null, side: 'RIGHT', commitId: HEAD_SHA, inReplyToId: null, diffHunk: '@@ -10,3 +10,3 @@',
    }],
  }, {
    id: 'PRRT_kwDOThread2', resolved: true, outdated: false, path: 'src/extra.ts', line: 1, startLine: null, side: 'RIGHT',
    resolvedBy: 'bob', commentsTotal: 1, commentsTruncated: false,
    comments: [{
      id: 7002, nodeId: 'PRRC_kwDOComment2', author: 'bob', authorAvatarUrl: null, body: '第二条讨论。',
      createdAt: '2026-12-22T08:10:00Z', updatedAt: '2026-12-22T08:10:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12#discussion_r7002',
      path: 'src/extra.ts', line: 1, originalLine: 1, startLine: null, side: 'RIGHT', commitId: HEAD_SHA, inReplyToId: null, diffHunk: '@@ -0,0 +1 @@',
    }],
  }],
};

function authState() { return phase === 'session' ? sessionAuth : anonAuth; }
function anonThreads() {
  return {
    threads: state.threads.map((thread) => ({ ...thread, id: null, resolved: null, resolvedBy: null, comments: thread.comments.map((comment) => ({ ...comment })) })),
    pageInfo: { hasNextPage: false, endCursor: null }, totalCount: null, source: 'rest', canResolve: false, resolvedStateAvailable: false,
    truncated: false, note: ANON_NOTE,
  };
}
function authThreads() {
  const visible = state.threadsLoaded ? state.threads : state.threads.slice(0, 1);
  return {
    threads: visible.map((thread) => ({ ...thread, comments: thread.comments.map((comment) => ({ ...comment })) })),
    pageInfo: state.threadsLoaded ? { hasNextPage: false, endCursor: null } : { hasNextPage: true, endCursor: 'CUR_PAGE_2' },
    totalCount: state.threads.length, source: 'graphql', canResolve: true, resolvedStateAvailable: true, truncated: false, note: null,
  };
}
function bundlePayload() {
  return {
    ok: true, remote, auth: authState(), pullRequest: state.prDetail,
    files: { items: state.filesLoaded ? [...state.filesPage1, ...state.filesPage2] : state.filesPage1, page: 1, perPage: 20, hasMore: !state.filesLoaded },
    commits: { items: state.commitsLoaded ? [...state.commitsPage1, ...state.commitsPage2] : state.commitsPage1, page: 1, perPage: 20, hasMore: !state.commitsLoaded },
    reviews: { items: state.reviews, page: 1, perPage: 30, hasMore: false },
    comments: { items: state.comments, page: 1, perPage: 30, hasMore: false },
    threads: phase === 'session' ? authThreads() : anonThreads(),
    rateLimit,
  };
}
function overviewPayload() {
  return {
    remote, auth: authState(), repository: repo, pullRequests: [pr12], issues: [], releases: [],
    rateLimit: { remaining: phase === 'session' ? 4999 : 59, limit: phase === 'session' ? 5000 : 60, resetAt: '2026-12-28T10:00:00Z' },
    oauth: { enabled: false, scope: 'repo read:user' }, error: null, fetchedAt: '2026-12-22T08:00:00Z',
  };
}

async function mockGitHub(url, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = init.headers || {};
  const body = typeof init.body === 'string' ? (() => { try { return JSON.parse(init.body); } catch { return null; } })() : null;
  if (method === 'GET' && url.pathname === '/api/github/overview') { calls.overview += 1; return jsonResponse(overviewPayload()); }
  if (method === 'POST' && url.pathname === '/api/github/session') {
    calls.sessions.push({ headers, body });
    if (body?.token === 'github_pat_ui_pr_token') { phase = 'session'; return jsonResponse({ ok: true, auth: sessionAuth, rateLimit }); }
    return jsonResponse({ error: 'GitHub 凭据无效或已过期，请重新连接 GitHub。', code: 'GITHUB_AUTH_INVALID', detail: null }, 401);
  }
  if (method === 'POST' && url.pathname === '/api/github/disconnect') { phase = 'anonymous'; return jsonResponse({ ok: true, auth: anonAuth, rateLimit: null, clearedSession: true }); }
  if (method === 'GET' && url.pathname === '/api/github/pulls/12') { calls.bundle.push({ headers }); return jsonResponse(bundlePayload()); }
  if (method === 'GET' && url.pathname === '/api/github/pulls/12/files') {
    calls.files.push({ headers, query: Object.fromEntries(url.searchParams) });
    state.filesLoaded = true;
    return jsonResponse({ ok: true, files: state.filesPage2, page: 2, perPage: 20, hasMore: false, rateLimit });
  }
  if (method === 'GET' && url.pathname === '/api/github/pulls/12/commits') {
    calls.commits.push({ headers, query: Object.fromEntries(url.searchParams) });
    state.commitsLoaded = true;
    return jsonResponse({ ok: true, commits: state.commitsPage2, page: 2, perPage: 20, hasMore: false, rateLimit });
  }
  if (method === 'GET' && url.pathname === '/api/github/pulls/12/threads') {
    calls.threads.push({ headers, query: Object.fromEntries(url.searchParams) });
    state.threadsLoaded = true;
    return jsonResponse({ ok: true, threads: [state.threads[1]], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 2, source: 'graphql', canResolve: true, resolvedStateAvailable: true, truncated: false, note: null, rateLimit });
  }
  if (method === 'POST' && url.pathname === '/api/github/pulls/12/comments') {
    calls.comments.push({ headers, body });
    if (commentMode === 'forbidden') return jsonResponse({ error: '当前 GitHub 凭据没有发表 Pull Request 评论的权限。需要目标仓库的 Issues 或 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。', code: 'GITHUB_FORBIDDEN', detail: null }, 403);
    if (commentMode === 'auth') return jsonResponse({ error: '连接 GitHub 账号后才能发表 Pull Request 评论。', code: 'GITHUB_AUTH_REQUIRED', detail: null }, 401);
    const comment = { id: nextCommentId++, author: 'octo-user', authorAvatarUrl: null, body: body.body, createdAt: '2026-12-22T09:00:00Z', updatedAt: '2026-12-22T09:00:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12#issuecomment-' + nextCommentId, authorAssociation: 'OWNER' };
    state.comments.push(comment);
    return jsonResponse({ ok: true, comment, rateLimit }, 201);
  }
  if (method === 'POST' && url.pathname === '/api/github/pulls/12/reviews') {
    calls.reviews.push({ headers, body });
    if (commentMode === 'auth') return jsonResponse({ error: '连接 GitHub 账号后才能提交 Pull Request 审查。', code: 'GITHUB_AUTH_REQUIRED', detail: null }, 401);
    const reviewState = body.event === 'APPROVE' ? 'APPROVED' : body.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED';
    const review = { id: nextReviewId++, author: 'octo-user', authorAvatarUrl: null, state: reviewState, body: body.body || '', commitId: null, submittedAt: '2026-12-22T09:05:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12#pullrequestreview-' + nextReviewId };
    state.reviews.push(review);
    return jsonResponse({ ok: true, review, rateLimit }, 201);
  }
  if (method === 'POST' && url.pathname === '/api/github/pulls/12/review-comments') {
    calls.inline.push({ headers, body });
    if (inlineMode === 'stale') return jsonResponse({ error: '行内评论无法提交：所选代码行不在该提交的差异中（可能已过时）。请在刷新差异后重新选择行并提交，已填写的内容仍保留在输入框中。', code: 'GITHUB_REVIEW_LINE_INVALID', detail: 'line must be part of the diff' }, 422);
    if (inlineMode === 'forbidden') return jsonResponse({ error: '当前 GitHub 凭据没有发表行内评论的权限。', code: 'GITHUB_FORBIDDEN', detail: null }, 403);
    const comment = { id: nextReviewCommentId++, nodeId: 'PRRC_kwDONew' + nextReviewCommentId, author: 'octo-user', authorAvatarUrl: null, body: body.body, createdAt: '2026-12-22T09:10:00Z', updatedAt: '2026-12-22T09:10:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12#discussion_r' + nextReviewCommentId, path: body.filePath, line: body.line, originalLine: body.line, startLine: body.startLine ?? null, side: body.side, commitId: body.commitId || HEAD_SHA, inReplyToId: null, diffHunk: '@@ -10,3 +10,3 @@' };
    state.threads[0].comments.push(comment);
    state.threads[0].commentsTotal += 1;
    state.prDetail.reviewComments += 1;
    return jsonResponse({ ok: true, comment, rateLimit }, 201);
  }
  const replyMatch = url.pathname.match(/^\/api\/github\/pulls\/12\/review-comments\/(\d+)\/replies$/);
  if (method === 'POST' && replyMatch) {
    calls.replies.push({ headers, body, commentId: replyMatch[1] });
    if (replyMode === 'notfound') return jsonResponse({ error: '找不到要回复的评论（可能已被删除）。请刷新页面后重试。', code: 'GITHUB_COMMENT_NOT_FOUND', detail: null }, 404);
    const comment = { id: 7201, nodeId: 'PRRC_kwDOReply1', author: 'octo-user', authorAvatarUrl: null, body: body.body, createdAt: '2026-12-22T09:15:00Z', updatedAt: '2026-12-22T09:15:00Z', htmlUrl: 'https://github.com/octo/demo/pull/12#discussion_r7201', path: 'src/app.ts', line: 11, originalLine: 11, startLine: null, side: 'RIGHT', commitId: HEAD_SHA, inReplyToId: 7001, diffHunk: '@@ -10,3 +10,3 @@' };
    state.threads[0].comments.push(comment);
    state.threads[0].commentsTotal += 1;
    return jsonResponse({ ok: true, comment, rateLimit }, 201);
  }
  const resolveMatch = url.pathname.match(/^\/api\/github\/pulls\/12\/threads\/([^/]+)\/resolve$/);
  if (method === 'POST' && resolveMatch) {
    const threadId = decodeURIComponent(resolveMatch[1]);
    calls.resolves.push({ headers, body, threadId });
    if (resolveMode === 'forbidden') return jsonResponse({ error: '当前 GitHub 凭据没有解决或重开讨论的权限。', code: 'GITHUB_FORBIDDEN', detail: null }, 403);
    const thread = state.threads.find((entry) => entry.id === threadId);
    if (!thread) return jsonResponse({ error: '找不到要处理的讨论串，可能已被删除或当前凭据无权访问。请刷新后重试。', code: 'GITHUB_THREAD_NOT_FOUND', detail: null }, 404);
    thread.resolved = Boolean(body.resolved);
    thread.resolvedBy = body.resolved ? 'octo-user' : null;
    return jsonResponse({ ok: true, threadId, isResolved: thread.resolved, rateLimit }, 200);
  }
  return jsonResponse({ error: '接口不存在。', code: 'NOT_FOUND', detail: null }, 404);
}

const realFetch = globalThis.fetch.bind(globalThis);
const repoSeedResponse = await realFetch(BASE + '/api/repo?path=' + encodeURIComponent(repoPath));
if (!repoSeedResponse.ok) throw new Error('无法读取 UI 测试仓库状态：' + repoSeedResponse.status);
const repoSeed = (await repoSeedResponse.json()).repo;
const mockRepo = { ...repoSeed, ahead: 0, behind: 0, upstream: 'origin/main', upstreamGone: false };
const fetchWrapper = (input, init) => {
  const raw = typeof input === 'string' ? input : input.url;
  const url = new URL(raw, BASE);
  if (url.pathname.startsWith('/api/github/')) return mockGitHub(url, init);
  if (url.pathname === '/api/repo' || url.pathname === '/api/repos/open') return jsonResponse({ repo: mockRepo });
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
  HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement,
  HTMLDialogElement: window.HTMLDialogElement, HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement,
  SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment, NodeList: window.NodeList, HTMLCollection: window.HTMLCollection,
  Range: window.Range, fetch: fetchWrapper,
};
for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
const errors = [];
window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

async function waitFor(predicate, timeout = 25000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await predicate()) return; } catch { /* keep waiting */ }
    await sleep(60);
  }
  throw new Error('waitFor timeout: ' + label);
}
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function setInputValue(element, value) {
  const proto = element.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}
function tokenHeader(entry) {
  const headers = entry.headers || {};
  return headers['X-Gitrail-Token'] || headers['x-gitrail-token'] || '';
}

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.github-page .github-repo-card')), 60000, 'GitHub overview loaded');
  equal(document.querySelector('.github-page .page-header h1').textContent, 'GitHub 协作');
  ok(document.querySelector('.github-row--pr .github-row__open'), 'PR row exposes detail button');
  equal(document.querySelector('.github-row--pr .github-row__open').textContent, '查看详情');
  document.querySelector('.github-row--pr .github-row__open').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-detail .github-pr-detail__title')), 15000, 'PR detail loads');
  equal(document.querySelector('.github-pr-detail__title').textContent, '添加 PR 审阅面板');
  const badgesText = document.querySelector('.github-pr-detail__badges').textContent;
  ok(badgesText.includes('#12'), 'PR number shown'); ok(badgesText.includes('开放'), 'PR state shown');
  const metaText = document.querySelector('.github-pr-detail__meta').textContent;
  ok(metaText.includes('alice'), 'PR author shown');
  ok(metaText.includes('feature/review') && metaText.includes('main'), 'branch pair shown');
  ok(metaText.includes('+8') && metaText.includes('−2'), 'diff stats shown');
  ok(metaText.includes('2 个文件') && metaText.includes('2 个提交'), 'file/commit counts shown');
  ok(document.querySelector('.github-pr-body').textContent.includes('PR 详情、审查与讨论面板'), 'PR body shown');
  ok(document.querySelector('.github-pr-callout').textContent.includes('连接 GitHub 账号后才能发表评论、提交审查、添加行内评论或处理讨论'), 'anonymous write callout shown');
  ok(!document.querySelector('textarea[aria-label="发表评论"]'), 'anonymous users have no comment composer');
  ok(!document.querySelector('select[aria-label="审查结论"]'), 'anonymous users have no review form');
  ok(document.querySelector('.github-pr-section').textContent.includes('这个 PR 增加 PR 详情、审查与讨论面板'), 'description visible');
  ok(document.querySelector('.github-pr-comments').textContent.includes('请补充测试。'), 'existing conversation comment visible anonymously');
  ok(document.body.textContent.includes('还没有审查结论。'), 'empty review state shown');
  console.log('Anonymous PR detail header, description and comments rendered');

  byText('.github-pr-tab', '文件').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-file .github-pr-diff')), 8000, 'Files tab renders diff');
  ok(document.querySelector('.github-pr-file__name').textContent.includes('src/app.ts'), 'changed file path shown');
  ok(document.querySelector('.github-pr-file__name').textContent.includes('修改'), 'file status label shown');
  ok(document.querySelector('.github-pr-diff__line.is-del').textContent.includes('const removed = 0;'), 'deleted line rendered');
  ok(document.querySelector('.github-pr-diff__line.is-add').textContent.includes('const added = 2;'), 'added line rendered');
  const anonymousInlineButtons = Array.from(document.querySelectorAll('.github-pr-diff__comment'));
  ok(anonymousInlineButtons.length >= 3, 'inline comment buttons rendered on diff lines');
  ok(anonymousInlineButtons.every((button) => button.disabled), 'inline comment buttons disabled anonymously');
  ok(document.querySelector('.github-pr-file-thread').textContent.includes('这里需要补充单元测试。'), 'file inline discussion visible anonymously');
  ok(document.querySelector('.github-pr-file-thread').textContent.includes('状态需登录'), 'anonymous thread resolved state marked unknown');
  ok(!document.querySelector('.github-pr-inline-composer'), 'no inline composer while anonymous');
  console.log('Anonymous file diff and inline discussion rendered');

  byText('.github-pr-tab', '提交').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-commit')), 8000, 'Commits tab renders');
  ok(document.querySelector('.github-pr-commit').textContent.includes('feat: 增加 PR 审阅面板'), 'first commit shown');
  ok(document.querySelector('.github-pr-commit').textContent.includes('alice'), 'commit author shown');
  byText('.github-pr-more button', '加载更多提交').click();
  await waitFor(() => Array.from(document.querySelectorAll('.github-pr-commit')).some((node) => node.textContent.includes('test: 补充 UI 回归')), 10000, 'second commit loaded');
  equal(calls.commits.length, 1, 'commit pagination request sent');
  equal(calls.commits[0].query.page, '2'); equal(calls.commits[0].query.perPage, '20');
  console.log('Commit list and load more passed');

  byText('.github-pr-tab', '讨论').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-thread')), 8000, 'Threads tab renders');
  ok(document.querySelector('.github-pr-thread').textContent.includes('这里需要补充单元测试。'), 'thread root comment shown');
  ok(document.querySelector('.github-pr-thread').textContent.includes('状态需登录'), 'anonymous thread unknown state shown');
  ok(document.querySelector('.github-pr-callout').textContent.includes(ANON_NOTE), 'anonymous note shown in threads tab');
  ok(!document.querySelector('.github-pr-reply textarea'), 'anonymous users cannot reply');
  ok(!document.querySelector('.github-pr-thread__resolve'), 'anonymous users cannot resolve');
  ok(document.querySelector('.github-pr-thread').textContent.includes('连接 GitHub 后可回复、解决或重新打开讨论。'), 'anonymous thread hint shown');
  console.log('Anonymous threads rendered with REST fallback note');

  document.querySelector('.github-pr-back').click();
  await waitFor(() => !document.querySelector('.github-pr-detail') && Boolean(document.querySelector('.github-sections')), 8000, 'back to overview');
  ok(document.querySelector('[data-github-section=releases]'), 'release navigation restored after back');
  ok(document.querySelector('[data-github-section=pulls][aria-pressed=true]'), 'back restores the selected PR list');
  ok(document.querySelector('.github-row--pr'), 'overview PR list restored after back');

  byText('.github-account__actions button', '连接 GitHub').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-token')), 5000, 'auth modal opens');
  setInputValue(document.querySelector('#github-token'), 'github_pat_ui_pr_token');
  document.querySelector('dialog[open] button[type="submit"]').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 8000, 'auth modal closes');
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('@octo-user'), 10000, 'session account shown');
  ok(calls.sessions.length === 1 && calls.sessions[0].body.token === 'github_pat_ui_pr_token', 'token sent once to session endpoint');
  ok(Boolean(tokenHeader(calls.sessions[0])), 'session write carries local X-Gitrail-Token');
  document.querySelector('.github-row--pr .github-row__open').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-detail .github-pr-detail__title')), 15000, 'authenticated PR detail loads');
  await waitFor(() => Boolean(document.querySelector('textarea[aria-label="发表评论"]')), 5000, 'authenticated composers appear');
  ok(document.querySelector('select[aria-label="审查结论"]'), 'review form available after connect');
  equal(calls.bundle.length, 2, 'detail reloaded with authenticated credentials');
  console.log('Authenticated PR detail reopened');

  // Conversation comment: failure preserves input, retry succeeds.
  commentMode = 'forbidden';
  const commentBox = document.querySelector('textarea[aria-label="发表评论"]');
  setInputValue(commentBox, '这条评论失败后要保留');
  byText('.github-pr-composer button', '发表评论').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-composer .form-error')), 8000, 'comment error shown');
  ok(document.querySelector('.github-pr-composer .form-error').textContent.includes('没有发表 Pull Request 评论的权限'), 'forbidden comment error is explicit');
  equal(document.querySelector('textarea[aria-label="发表评论"]').value, '这条评论失败后要保留', 'comment input preserved after failure');
  ok(tokenHeader(calls.comments.at(-1)), 'comment mutation carries X-Gitrail-Token');
  equal(calls.comments.at(-1).body.body, '这条评论失败后要保留'); equal(calls.comments.at(-1).body.path, repoPath);
  commentMode = 'ok';
  byText('.github-pr-composer button', '发表评论').click();
  await waitFor(() => document.querySelector('textarea[aria-label="发表评论"]')?.value === '', 8000, 'comment cleared after success');
  await waitFor(() => document.querySelector('.github-pr-comments').textContent.includes('这条评论失败后要保留'), 10000, 'new comment rendered after reload');
  equal(calls.comments.at(-1).body.body, '这条评论失败后要保留');
  ok(tokenHeader(calls.comments.at(-1)).length > 20, 'comment mutation sent a session token');
  console.log('Conversation comment failure, input preservation and retry passed');

  // Review form: body required for request changes, then succeeds.
  const reviewSelect = document.querySelector('select[aria-label="审查结论"]');
  setInputValue(reviewSelect, 'REQUEST_CHANGES');
  await waitFor(() => byText('.github-pr-review-form button', '提交审查')?.disabled === true, 4000, 'review submit disabled without body');
  const reviewBox = document.querySelector('textarea[aria-label="审查说明"]');
  setInputValue(reviewBox, '请补充测试后再合并');
  await waitFor(() => byText('.github-pr-review-form button', '提交审查')?.disabled === false, 4000, 'review submit enabled with body');
  byText('.github-pr-review-form button', '提交审查').click();
  await waitFor(() => document.querySelector('.github-pr-reviews')?.textContent.includes('请补充测试后再合并'), 10000, 'submitted review rendered');
  ok(document.querySelector('.github-pr-reviews').textContent.includes('请求修改'), 'submitted review state rendered');
  equal(calls.reviews.length, 1, 'one review request sent');
  equal(calls.reviews[0].body.event, 'REQUEST_CHANGES'); equal(calls.reviews[0].body.body, '请补充测试后再合并'); equal(calls.reviews[0].body.path, repoPath);
  ok(tokenHeader(calls.reviews[0]), 'review mutation carries X-Gitrail-Token');
  await waitFor(() => document.querySelector('textarea[aria-label="审查说明"]')?.value === '', 6000, 'review body cleared after success');
  console.log('Review conclusion submission passed');

  // Files: inline comment on added line, stale failure preserves input, retry succeeds.
  byText('.github-pr-tab', '文件').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-diff__line.is-add')), 8000, 'authenticated Files tab renders');
  const addCommentButton = document.querySelector('.github-pr-diff__line.is-add .github-pr-diff__comment');
  ok(addCommentButton && !addCommentButton.disabled, 'inline comment button enabled after connect');
  addCommentButton.click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-inline-composer')), 5000, 'inline composer opens');
  ok(document.querySelector('.github-pr-inline-composer__head').textContent.includes('src/app.ts'), 'inline composer shows file');
  ok(document.querySelector('.github-pr-inline-composer__head').textContent.includes('第 11 行'), 'inline composer shows line number');
  ok(document.querySelector('.github-pr-inline-composer__head').textContent.includes('新增后（RIGHT）'), 'inline composer shows side');
  inlineMode = 'stale';
  setInputValue(document.querySelector('textarea[aria-label="行内评论内容"]'), '请补充边界测试');
  byText('.github-pr-inline-composer button', '提交行内评论').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-inline-composer .form-error')), 8000, 'stale inline error shown');
  ok(document.querySelector('.github-pr-inline-composer .form-error').textContent.includes('所选代码行不在该提交的差异中'), 'stale inline error message shown');
  ok(document.querySelector('.github-pr-inline-composer .form-error').textContent.includes('已填写的内容仍保留在输入框中'), 'stale inline error mentions preserved input');
  equal(document.querySelector('textarea[aria-label="行内评论内容"]').value, '请补充边界测试', 'inline input preserved after stale failure');
  ok(document.querySelector('.github-pr-inline-composer'), 'inline composer stays open after failure');
  let inlineCall = calls.inline.at(-1);
  equal(inlineCall.body.commitId, HEAD_SHA); equal(inlineCall.body.filePath, 'src/app.ts'); equal(inlineCall.body.line, 11); equal(inlineCall.body.side, 'RIGHT');
  equal(inlineCall.body.body, '请补充边界测试'); equal(inlineCall.body.path, repoPath);
  ok(tokenHeader(inlineCall), 'inline mutation carries X-Gitrail-Token');
  inlineMode = 'ok';
  byText('.github-pr-inline-composer button', '提交行内评论').click();
  await waitFor(() => !document.querySelector('.github-pr-inline-composer'), 10000, 'inline composer closes after success');
  await waitFor(() => document.querySelector('.github-pr-file__threads')?.textContent.includes('请补充边界测试'), 10000, 'new inline comment rendered under file');
  equal(calls.inline.length, 2, 'inline comment retried once');
  equal(calls.inline.at(-1).body.line, 11); equal(calls.inline.at(-1).body.side, 'RIGHT'); equal(calls.inline.at(-1).body.commitId, HEAD_SHA); equal(calls.inline.at(-1).body.filePath, 'src/app.ts');
  equal(state.filesLoaded, false, 'files page 2 not requested yet');
  byText('.github-pr-more button', '加载更多文件').click();
  await waitFor(() => Boolean(byText('.github-pr-file__name', 'src/extra.ts')), 10000, 'second files page loaded');
  equal(calls.files.length, 1, 'files pagination request sent'); equal(calls.files[0].query.page, '2'); equal(calls.files[0].query.perPage, '20');
  console.log('Inline comment stale failure, preserved input, retry and file pagination passed');

  // Threads: resolve/reopen, reply and pagination.
  byText('.github-pr-tab', '讨论').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-thread')), 8000, 'authenticated Threads tab renders');
  const thread1 = () => document.querySelector('.github-pr-thread');
  ok(thread1().textContent.includes('未解决'), 'open thread shown as unresolved');
  ok(thread1().textContent.includes('这里需要补充单元测试。'), 'thread root visible');
  ok(thread1().querySelector('.github-pr-thread__resolve')?.textContent.includes('解决讨论'), 'resolve button shown');
  thread1().querySelector('.github-pr-thread__resolve').click();
  await waitFor(() => document.querySelector('.github-pr-thread')?.textContent.includes('已解决'), 10000, 'thread marked resolved');
  equal(calls.resolves.length, 1, 'resolve request sent'); equal(calls.resolves[0].threadId, 'PRRT_kwDOThread1');
  equal(calls.resolves[0].body.resolved, true); equal(calls.resolves[0].body.path, repoPath); ok(tokenHeader(calls.resolves[0]), 'resolve carries X-Gitrail-Token');
  await waitFor(() => document.querySelector('.github-pr-thread__resolve')?.textContent.includes('重新打开讨论'), 5000, 'reopen button shown');
  document.querySelector('.github-pr-thread__resolve').click();
  await waitFor(() => document.querySelector('.github-pr-thread')?.textContent.includes('未解决'), 10000, 'thread reopened');
  equal(calls.resolves.length, 2, 'reopen request sent'); equal(calls.resolves[1].body.resolved, false); equal(calls.resolves[1].threadId, 'PRRT_kwDOThread1');
  const replyBox = document.querySelector('textarea[aria-label="回复讨论 PRRT_kwDOThread1"]');
  ok(replyBox, 'reply composer available');
  setInputValue(replyBox, '已修复，请复查');
  byText('.github-pr-reply button', '回复').click();
  await waitFor(() => document.querySelector('.github-pr-thread')?.textContent.includes('已修复，请复查'), 10000, 'reply rendered after reload');
  equal(calls.replies.length, 1, 'reply request sent'); equal(calls.replies[0].commentId, '7001'); equal(calls.replies[0].body.body, '已修复，请复查'); equal(calls.replies[0].body.path, repoPath);
  ok(tokenHeader(calls.replies[0]), 'reply carries X-Gitrail-Token');
  byText('.github-pr-more button', '加载更多讨论').click();
  await waitFor(() => Array.from(document.querySelectorAll('.github-pr-thread')).some((node) => node.textContent.includes('第二条讨论。')), 10000, 'second threads page loaded');
  equal(calls.threads.length, 1, 'threads pagination request sent'); equal(calls.threads[0].query.cursor, 'CUR_PAGE_2'); equal(calls.threads[0].query.first, '30');
  ok(Array.from(document.querySelectorAll('.github-pr-thread')).some((node) => node.textContent.includes('第二条讨论。') && node.textContent.includes('已解决')), 'resolved state for second thread shown');
  console.log('Thread resolve/reopen, reply and pagination passed');

  // At least one GET should still be anonymous-token-free and all writes carry local token.
  ok(calls.bundle.every((entry) => !tokenHeader(entry)), 'read requests do not need the local session token');
  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('GITHUB_PR_UI_FLOW_OK checks=' + checks + ' bundleCalls=' + calls.bundle.length + ' writes=' + (calls.comments.length + calls.reviews.length + calls.inline.length + calls.replies.length + calls.resolves.length));
} catch (error) {
  console.error('GITHUB PR UI FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 2400));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
}
