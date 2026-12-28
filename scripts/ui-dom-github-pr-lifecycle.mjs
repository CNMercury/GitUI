import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoPath = ROOT;
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function deepEqual(actual, expected, message) { assert.deepEqual(actual, expected, message); checks += 1; }

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}
async function waitForServer(base, child, stderr) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('server exited early: ' + stderr.text);
    try {
      const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* not ready yet */ }
    await sleep(150);
  }
  throw new Error('server did not start in time: ' + stderr.text);
}

if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) throw new Error('dist 未构建，请先运行 npm run build');
const port = await freePort();
const BASE = 'http://127.0.0.1:' + port;
const dataDir = path.join(ROOT, '.test-ui-github-pr-lifecycle-data');
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const serverStderr = { text: '' };
let serverChild = null;
try {
  serverChild = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '', GITHUB_TOKEN: '', GH_TOKEN: '', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  serverChild.stderr.on('data', (chunk) => { serverStderr.text += String(chunk); });
  await waitForServer(BASE, serverChild, serverStderr);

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
  const BASE_SHA = '89abcdef0123456789abcdef0123456789abcdef';
  const MERGED_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
  const anonAuth = { authenticated: false, login: null, name: null, avatarUrl: null, htmlUrl: null, source: null, invalid: false };
  const sessionAuth = { authenticated: true, login: 'octo-user', name: 'Octo User', avatarUrl: null, htmlUrl: 'https://github.com/octo-user', source: 'session', invalid: false };
  const repo = {
    id: 42, name: 'demo', fullName: 'octo/demo', owner: 'octo', description: 'PR 生命周期界面测试仓库',
    htmlUrl: 'https://github.com/octo/demo', defaultBranch: 'main', private: false, archived: false, fork: false,
    stars: 123, forks: 4, watchers: 2, openIssuesCount: 1, language: 'TypeScript',
    updatedAt: '2026-12-22T08:00:00Z', pushedAt: '2026-12-22T08:00:00Z',
  };
  const remote = {
    remoteName: 'origin', owner: 'octo', repo: 'demo', fullName: 'octo/demo', webUrl: 'https://github.com/octo/demo',
    fetchUrl: 'https://github.com/octo/demo.git', pushUrl: 'https://github.com/octo/demo.git',
  };
  const ANON_NOTE = '当前为匿名读取：仅通过 REST 展示审查评论，无法获取讨论的已解决状态。连接 GitHub 账号后可查看解决状态并解决或重新打开讨论。';
  const rateLimit = { remaining: 4990, limit: 5000, resetAt: '2026-12-28T10:00:00Z' };
  let phase = 'anonymous';
  let mergeMode = 'ok';
  let stateMode = 'ok';
  let draftMode = 'ok';
  let deleteMode = 'ok';
  const calls = { overview: 0, bundle: 0, readiness: 0, merge: [], state: [], draft: [], deleteBranch: [], sessions: [] };
  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  }
  const state = {
    prDetail: {
      number: 12, title: '添加 PR 生命周期面板', body: '这个 PR 支持合并、关闭、草稿切换与合并后清理分支。', htmlUrl: 'https://github.com/octo/demo/pull/12',
      author: 'alice', authorAvatarUrl: null, state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean',
      headBranch: 'feature/review', headSha: HEAD_SHA, headRepo: 'octo/demo', baseBranch: 'main',
      baseSha: BASE_SHA, baseRepo: 'octo/demo',
      createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-22T08:00:00Z', closedAt: null, mergedAt: null,
      comments: 1, reviewComments: 1, commits: 2, additions: 8, deletions: 2, changedFiles: 2,
      labels: ['enhancement'], requestedReviewers: ['bob'],
    },
  };
  function authState() { return phase === 'session' ? sessionAuth : anonAuth; }
  function prSummary() {
    return {
      number: 12, title: state.prDetail.title, htmlUrl: state.prDetail.htmlUrl, author: 'alice',
      headBranch: 'feature/review', baseBranch: 'main', draft: state.prDetail.draft, state: state.prDetail.state,
      createdAt: state.prDetail.createdAt, updatedAt: state.prDetail.updatedAt, comments: 1,
    };
  }
  function readinessPayload() {
    const pr = state.prDetail;
    return {
      ok: true, remote, auth: authState(),
      readiness: {
        number: 12, state: pr.state, draft: pr.draft, merged: pr.merged,
        mergeable: pr.merged ? false : true,
        mergeableState: pr.draft ? 'draft' : 'clean',
        mergeStateStatus: phase === 'session' ? (pr.draft ? 'DRAFT' : pr.merged ? 'UNKNOWN' : 'CLEAN') : null,
        headBranch: pr.headBranch, headSha: pr.headSha, baseBranch: pr.baseBranch, baseSha: pr.baseSha,
      },
      checks: null, rateLimit,
    };
  }
  function bundlePayload() {
    const pr = state.prDetail;
    return {
      ok: true, remote, auth: authState(), pullRequest: { ...pr },
      files: { items: [], page: 1, perPage: 20, hasMore: false },
      commits: { items: [], page: 1, perPage: 20, hasMore: false },
      reviews: { items: [], page: 1, perPage: 30, hasMore: false },
      comments: { items: [], page: 1, perPage: 30, hasMore: false },
      threads: {
        threads: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0,
        source: phase === 'session' ? 'graphql' : 'rest', canResolve: phase === 'session',
        resolvedStateAvailable: phase === 'session', truncated: false, note: phase === 'session' ? null : ANON_NOTE,
      },
      rateLimit,
    };
  }
  function overviewPayload() {
    return {
      remote, auth: authState(), repository: repo, pullRequests: [prSummary()], issues: [], releases: [],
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
      if (body?.token === 'github_pat_ui_lifecycle_token') { phase = 'session'; return jsonResponse({ ok: true, auth: sessionAuth, rateLimit }); }
      return jsonResponse({ error: 'GitHub 凭据无效或已过期，请重新连接 GitHub。', code: 'GITHUB_AUTH_INVALID', detail: null }, 401);
    }
    if (method === 'POST' && url.pathname === '/api/github/disconnect') { phase = 'anonymous'; return jsonResponse({ ok: true, auth: anonAuth, rateLimit: null, clearedSession: true }); }
    if (method === 'GET' && url.pathname === '/api/github/pulls/12') { calls.bundle += 1; return jsonResponse(bundlePayload()); }
    if (method === 'GET' && url.pathname === '/api/github/pulls/12/merge-readiness') { calls.readiness += 1; return jsonResponse(readinessPayload()); }
    if (method === 'POST' && url.pathname === '/api/github/pulls/12/merge') {
      calls.merge.push({ headers, body });
      if (mergeMode === 'conflict') return jsonResponse({ error: 'GitHub 拒绝合并：Pull Request 或目标分支在确认后发生了变化，或当前存在冲突。请刷新详情和合并就绪状态，确认最新提交后重试。', code: 'GITHUB_MERGE_CONFLICT', detail: 'Head branch was modified' }, 409);
      if (mergeMode === 'blocked') return jsonResponse({ error: 'GitHub 拒绝合并：Pull Request 当前不可合并。可能原因包括存在合并冲突、草稿状态、必需审查或状态检查未满足、分支保护规则，或所选合并方式不被仓库允许。请刷新合并就绪状态后重试。', code: 'GITHUB_MERGE_BLOCKED', detail: 'Pull Request is not mergeable' }, 405);
      if (mergeMode === 'protection') return jsonResponse({ error: 'GitHub 分支保护规则或仓库合并设置阻止了此次合并。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic），并满足必需审查、状态检查等分支保护要求。', code: 'GITHUB_BRANCH_PROTECTION', detail: 'Protected branch update failed' }, 403);
      state.prDetail.merged = true; state.prDetail.state = 'closed'; state.prDetail.mergedAt = '2026-12-22T10:00:00Z';
      return jsonResponse({ ok: true, merged: true, sha: MERGED_SHA, message: 'Pull Request successfully merged', method: body.method, rateLimit }, 200);
    }
    if (method === 'POST' && url.pathname === '/api/github/pulls/12/state') {
      calls.state.push({ headers, body });
      if (stateMode === 'fail') return jsonResponse({ error: '当前 GitHub 凭据没有关闭或重新打开 Pull Request 的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。', code: 'GITHUB_FORBIDDEN', detail: null }, 403);
      state.prDetail.state = body.state;
      return jsonResponse({ ok: true, pullRequest: { ...state.prDetail }, rateLimit }, 200);
    }
    if (method === 'POST' && url.pathname === '/api/github/pulls/12/draft') {
      calls.draft.push({ headers, body });
      if (draftMode === 'fail') return jsonResponse({ error: '当前 GitHub 凭据没有切换 Pull Request 草稿/就绪状态的权限。需要目标仓库的 Pull requests 写入权限（fine-grained）或 repo 范围（classic）。', code: 'GITHUB_FORBIDDEN', detail: null }, 403);
      state.prDetail.draft = body.draft;
      return jsonResponse({ ok: true, draft: body.draft, changed: true, rateLimit }, 200);
    }
    if (method === 'POST' && url.pathname === '/api/github/pulls/12/delete-head-branch') {
      calls.deleteBranch.push({ headers, body });
      if (deleteMode === 'fail') return jsonResponse({ error: '无法删除源分支：它可能已被删除或受 GitHub 分支保护规则保护。合并已经完成，无需再次合并；请刷新详情确认，或到 GitHub 手动清理。', code: 'GITHUB_HEAD_BRANCH_DELETE_FAILED', detail: 'Reference does not exist' }, 422);
      return jsonResponse({ ok: true, branch: 'feature/review', deleted: true, rateLimit }, 200);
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
  function lifecycleAlertText() {
    return document.querySelector('.github-pr-lifecycle [role="alert"]')?.textContent || '';
  }

  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.github-page .github-repo-card')), 60000, 'GitHub overview loaded');
  document.querySelector('.github-row--pr .github-row__open').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-detail .github-pr-detail__title')), 15000, 'PR detail loads');
  await waitFor(() => Boolean(document.querySelector('.github-pr-lifecycle')), 8000, 'lifecycle panel renders');

  console.log('1 · anonymous readiness and disabled lifecycle actions');
  await waitFor(() => document.querySelector('.github-pr-readiness')?.textContent.includes('mergeStateStatus：需连接 GitHub'), 10000, 'anonymous readiness loads');
  let readinessText = document.querySelector('.github-pr-readiness').textContent;
  ok(readinessText.includes('可合并性：可合并'), 'REST mergeable shown first');
  ok(readinessText.includes('mergeable_state：clean'), 'REST mergeable_state shown');
  ok(readinessText.includes('feature/review') && readinessText.includes('main'), 'target branch pair shown');
  ok(document.querySelector('.github-pr-lifecycle__note').textContent.includes('连接 GitHub 账号后才能合并、关闭、切换草稿或删除分支'), 'anonymous lifecycle note shown');
  ok(document.querySelector('.github-pr-merge-open').disabled, 'anonymous merge button disabled');
  ok(document.querySelector('.github-pr-state-toggle').disabled, 'anonymous close button disabled');
  ok(document.querySelector('.github-pr-draft-toggle').disabled, 'anonymous draft toggle disabled');
  ok(!document.querySelector('[aria-label="确认合并 Pull Request"]'), 'no merge confirmation while anonymous');

  console.log('2 · connect GitHub and load authenticated mergeStateStatus');
  byText('.github-account__actions button', '连接 GitHub').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-token')), 5000, 'auth modal opens');
  setInputValue(document.querySelector('#github-token'), 'github_pat_ui_lifecycle_token');
  document.querySelector('dialog[open] button[type="submit"]').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 8000, 'auth modal closes');
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('@octo-user'), 10000, 'session account shown');
  await waitFor(() => document.querySelector('.github-pr-readiness')?.textContent.includes('mergeStateStatus：CLEAN'), 10000, 'authenticated mergeStateStatus loads');
  readinessText = document.querySelector('.github-pr-readiness').textContent;
  ok(readinessText.includes('可合并性：可合并'), 'authenticated mergeable shown');
  ok(readinessText.includes('CLEAN') && readinessText.includes('干净（可合并）'), 'mergeStateStatus CLEAN label shown');
  ok(!document.querySelector('.github-pr-merge-open').disabled, 'merge button enabled when CLEAN');
  ok(document.querySelectorAll('.github-pr-merge-method input[type="radio"]').length === 3, 'three merge methods offered');
  equal(document.querySelector('.github-pr-merge-method input[value="merge"]').checked, true, 'merge is default method');

  console.log('3 · draft toggle failure preserves state, then draft/ready round trip');
  let bundleBefore = calls.bundle;
  let overviewBefore = calls.overview;
  draftMode = 'fail';
  document.querySelector('.github-pr-draft-toggle').click();
  await waitFor(() => lifecycleAlertText().includes('没有切换 Pull Request 草稿/就绪状态的权限'), 8000, 'draft failure alert shown');
  equal(calls.draft.length, 1, 'one draft request sent');
  deepEqual(calls.draft[0].body, { path: repoPath, draft: true }, 'draft request body');
  ok(tokenHeader(calls.draft[0]), 'draft request carries X-Gitrail-Token');
  ok(!document.querySelector('.github-pr-detail__badges').textContent.includes('草稿'), 'draft failure does not optimistically update');
  equal(document.querySelector('.github-pr-draft-toggle').textContent.includes('转换为草稿'), true, 'draft button text unchanged on failure');
  equal(calls.bundle, bundleBefore, 'draft failure does not refresh as success');
  equal(calls.overview, overviewBefore, 'draft failure does not refresh list');
  draftMode = 'ok';
  document.querySelector('.github-pr-draft-toggle').click();
  await waitFor(() => document.querySelector('.github-pr-detail__badges')?.textContent.includes('草稿'), 10000, 'draft state shown after success');
  await waitFor(() => document.querySelector('.github-pr-readiness')?.textContent.includes('mergeStateStatus：DRAFT'), 10000, 'readiness refreshed after draft');
  ok(document.querySelector('.github-pr-merge-open').disabled, 'merge disabled while draft');
  ok(document.querySelector('.github-pr-lifecycle__reason').textContent.includes('草稿 Pull Request 需先标记为就绪后才能合并'), 'draft merge blocker explained');
  ok(document.querySelector('.github-pr-draft-toggle').textContent.includes('标记为就绪'), 'ready button shown for draft');
  equal(calls.draft.length, 2, 'second draft request sent');
  deepEqual(calls.draft[1].body, { path: repoPath, draft: true });
  ok(calls.bundle > bundleBefore && calls.overview > overviewBefore, 'draft success refreshes detail and list');
  document.querySelector('.github-pr-draft-toggle').click();
  await waitFor(() => !document.querySelector('.github-pr-detail__badges')?.textContent.includes('草稿'), 10000, 'ready state restored');
  await waitFor(() => document.querySelector('.github-pr-readiness')?.textContent.includes('mergeStateStatus：CLEAN'), 10000, 'readiness CLEAN after ready');
  equal(calls.draft.length, 3); deepEqual(calls.draft[2].body, { path: repoPath, draft: false }, 'mark ready payload');
  ok(!document.querySelector('.github-pr-merge-open').disabled, 'merge enabled after marking ready');

  console.log('4 · close/reopen confirmation and state refresh');
  bundleBefore = calls.bundle;
  overviewBefore = calls.overview;
  document.querySelector('.github-pr-state-toggle').click();
  await waitFor(() => Boolean(document.querySelector('[aria-label="确认关闭 Pull Request"]')), 5000, 'close confirm shown');
  ok(document.querySelector('[aria-label="确认关闭 Pull Request"]').textContent.includes('确认关闭 Pull Request #12'), 'close confirm names PR');
  byText('.github-pr-confirm button', '取消').click();
  await waitFor(() => !document.querySelector('[aria-label="确认关闭 Pull Request"]'), 5000, 'close confirm cancelled');
  document.querySelector('.github-pr-state-toggle').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-state-confirm')), 5000, 'close confirm reopened');
  document.querySelector('.github-pr-state-confirm').click();
  await waitFor(() => document.querySelector('.github-pr-detail__badges')?.textContent.includes('已关闭'), 10000, 'closed state shown');
  equal(calls.state.length, 1, 'one state request sent');
  deepEqual(calls.state[0].body, { path: repoPath, state: 'closed' }, 'close body');
  ok(tokenHeader(calls.state[0]), 'state request carries X-Gitrail-Token');
  await waitFor(() => document.querySelector('.github-pr-state-toggle')?.textContent.includes('重新打开 Pull Request'), 8000, 'reopen button shown');
  ok(!document.querySelector('.github-pr-merge-open'), 'merge box hidden when closed');
  ok(!document.querySelector('.github-pr-draft-toggle'), 'draft toggle hidden when closed');
  ok(calls.bundle > bundleBefore && calls.overview > overviewBefore, 'close success refreshes detail and list');
  document.querySelector('.github-pr-state-toggle').click();
  await waitFor(() => Boolean(document.querySelector('[aria-label="确认重新打开 Pull Request"]')), 5000, 'reopen confirm shown');
  document.querySelector('.github-pr-state-confirm').click();
  await waitFor(() => document.querySelector('.github-pr-detail__badges')?.textContent.includes('开放'), 10000, 'reopened state shown');
  await waitFor(() => document.querySelector('.github-pr-readiness')?.textContent.includes('mergeStateStatus：CLEAN'), 10000, 'readiness fresh after reopen');
  equal(calls.state.length, 2); deepEqual(calls.state[1].body, { path: repoPath, state: 'open' }, 'reopen body');
  ok(!document.querySelector('.github-pr-merge-open').disabled, 'merge enabled after reopen');

  console.log('5 · merge confirmation, method choice, failure preservation and success refresh');
  bundleBefore = calls.bundle;
  overviewBefore = calls.overview;
  document.querySelector('.github-pr-merge-open').click();
  await waitFor(() => Boolean(document.querySelector('[aria-label="确认合并 Pull Request"]')), 5000, 'merge confirm shown');
  let confirmText = document.querySelector('[aria-label="确认合并 Pull Request"]').textContent;
  ok(confirmText.includes('feature/review') && confirmText.includes('main'), 'merge confirm names source and target branches');
  ok(confirmText.includes('创建合并提交（merge）'), 'merge confirm names default method');
  ok(document.querySelector('.github-pr-merge-confirm').textContent.includes('确认合并到 main'), 'confirm button names target branch');
  document.querySelector('.github-pr-merge-method input[value="squash"]').click();
  await waitFor(() => document.querySelector('[aria-label="确认合并 Pull Request"]')?.textContent.includes('压缩合并（squash）'), 4000, 'squash method reflected in confirm');
  mergeMode = 'conflict';
  document.querySelector('.github-pr-merge-confirm').click();
  await waitFor(() => document.querySelector('[aria-label="确认合并 Pull Request"] [role="alert"]')?.textContent.includes('发生了变化'), 8000, '409 conflict alert shown');
  ok(Boolean(document.querySelector('[aria-label="确认合并 Pull Request"]')), 'merge confirm stays open after 409');
  ok(document.querySelector('.github-pr-detail__badges').textContent.includes('开放'), '409 does not optimistically mark merged');
  ok(!document.querySelector('.github-pr-cleanup'), '409 does not show cleanup');
  equal(calls.merge.length, 1, 'one merge request after 409');
  deepEqual(calls.merge[0].body, { path: repoPath, method: 'squash', sha: HEAD_SHA }, 'merge payload');
  ok(tokenHeader(calls.merge[0]), 'merge carries X-Gitrail-Token');
  equal(calls.bundle, bundleBefore, '409 does not refresh detail'); equal(calls.overview, overviewBefore, '409 does not refresh list');
  mergeMode = 'protection';
  document.querySelector('.github-pr-merge-confirm').click();
  await waitFor(() => document.querySelector('[aria-label="确认合并 Pull Request"] [role="alert"]')?.textContent.includes('分支保护'), 8000, '403 branch protection alert shown');
  ok(document.querySelector('.github-pr-detail__badges').textContent.includes('开放'), '403 protection does not merge');
  equal(calls.merge.length, 2, 'branch protection failure not retried automatically');
  deepEqual(calls.merge[1].body, { path: repoPath, method: 'squash', sha: HEAD_SHA });
  mergeMode = 'blocked';
  document.querySelector('.github-pr-merge-confirm').click();
  await waitFor(() => document.querySelector('[aria-label="确认合并 Pull Request"] [role="alert"]')?.textContent.includes('当前不可合并'), 8000, '405 blocked alert shown');
  equal(calls.merge.length, 3); ok(document.querySelector('.github-pr-detail__badges').textContent.includes('开放'), '405 does not merge');
  equal(calls.bundle, bundleBefore, 'failed merges never refresh as success'); equal(calls.overview, overviewBefore, 'failed merges never refresh list');
  mergeMode = 'ok';
  document.querySelector('.github-pr-merge-confirm').click();
  await waitFor(() => document.querySelector('.github-pr-detail__badges')?.textContent.includes('已合并'), 10000, 'merged state shown after success');
  equal(calls.merge.length, 4, 'successful merge sent once');
  deepEqual(calls.merge[3].body, { path: repoPath, method: 'squash', sha: HEAD_SHA }, 'successful merge payload');
  ok(tokenHeader(calls.merge[3]));
  await waitFor(() => Boolean(document.querySelector('.github-pr-cleanup')), 8000, 'post-merge cleanup prompt appears');
  ok(document.querySelector('.github-pr-cleanup').textContent.includes('合并完成，是否删除源分支？'), 'cleanup asks confirmation');
  ok(document.querySelector('.github-pr-cleanup').textContent.includes('feature/review'), 'cleanup names head branch');
  ok(!document.querySelector('[aria-label="确认删除源分支"]'), 'branch delete needs separate confirmation');
  equal(calls.deleteBranch.length, 0, 'no branch delete before confirmation');
  ok(!document.querySelector('.github-pr-merge-open'), 'merge action is gone after merge');
  ok(calls.bundle > bundleBefore && calls.overview > overviewBefore, 'merge success refreshes detail and list');

  console.log('6 · separate branch cleanup confirm, failure retry without repeating merge');
  bundleBefore = calls.bundle; overviewBefore = calls.overview;
  document.querySelector('.github-pr-cleanup-open').click();
  await waitFor(() => Boolean(document.querySelector('[aria-label="确认删除源分支"]')), 5000, 'cleanup confirm shown');
  ok(document.querySelector('[aria-label="确认删除源分支"]').textContent.includes('合并已经完成'), 'cleanup confirm explains merge already finished');
  byText('[aria-label="确认删除源分支"] button', '取消').click();
  await waitFor(() => !document.querySelector('[aria-label="确认删除源分支"]'), 4000, 'cleanup confirm cancelled');
  equal(calls.deleteBranch.length, 0, 'cancel sends no delete');
  document.querySelector('.github-pr-cleanup-open').click();
  await waitFor(() => Boolean(document.querySelector('[aria-label="确认删除源分支"]')), 5000, 'cleanup confirm reopened');
  deleteMode = 'fail';
  document.querySelector('.github-pr-cleanup-confirm').click();
  await waitFor(() => document.querySelector('[aria-label="确认删除源分支"] [role="alert"]')?.textContent.includes('无需再次合并'), 8000, 'cleanup failure alert shown');
  equal(calls.deleteBranch.length, 1, 'one delete request after failure');
  deepEqual(calls.deleteBranch[0].body, { path: repoPath }, 'cleanup payload only has path');
  ok(tokenHeader(calls.deleteBranch[0]), 'cleanup carries X-Gitrail-Token');
  equal(calls.merge.length, 4, 'cleanup failure never repeats merge');
  ok(document.querySelector('.github-pr-detail__badges').textContent.includes('已合并'), 'merge result preserved after cleanup failure');
  ok(Boolean(document.querySelector('[aria-label="确认删除源分支"]')), 'cleanup confirm stays open for delete-only retry');
  equal(calls.bundle, bundleBefore, 'cleanup failure does not refresh detail'); equal(calls.overview, overviewBefore, 'cleanup failure does not refresh list');
  deleteMode = 'ok';
  document.querySelector('.github-pr-cleanup-confirm').click();
  await waitFor(() => document.querySelector('.github-pr-lifecycle__done')?.textContent.includes('已删除源分支'), 10000, 'cleanup success shown');
  ok(document.querySelector('.github-pr-lifecycle__done').textContent.includes('feature/review'), 'deleted branch named in success');
  equal(calls.deleteBranch.length, 2, 'cleanup retried delete only');
  deepEqual(calls.deleteBranch[1].body, { path: repoPath });
  equal(calls.merge.length, 4, 'cleanup success never repeats merge');
  ok(!document.querySelector('.github-pr-cleanup'), 'cleanup prompt gone after deletion');
  ok(calls.bundle > bundleBefore && calls.overview > overviewBefore, 'cleanup success refreshes detail and list');
  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('GITHUB_PR_LIFECYCLE_UI_FLOW_OK checks=' + checks + ' bundleCalls=' + calls.bundle + ' readinessCalls=' + calls.readiness + ' mergeCalls=' + calls.merge.length + ' deleteCalls=' + calls.deleteBranch.length);
} catch (error) {
  console.error('GITHUB PR LIFECYCLE UI FLOW ERROR', error.stack || error);
  if (typeof document !== 'undefined') console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 2600));
  process.exitCode = 1;
} finally {
  if (serverChild && serverChild.exitCode === null) {
    serverChild.kill();
    const deadline = Date.now() + 5000;
    while (serverChild.exitCode === null && Date.now() < deadline) await sleep(100);
    if (serverChild.exitCode === null) serverChild.kill('SIGKILL');
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
}
