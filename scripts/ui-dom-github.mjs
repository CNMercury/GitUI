import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const repoPath = path.join(ROOT, 'demo-repo');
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

const anonAuth = { authenticated: false, login: null, name: null, avatarUrl: null, htmlUrl: null, source: null, invalid: false };
const sessionAuth = { authenticated: true, login: 'octo-user', name: 'Octo User', avatarUrl: null, htmlUrl: 'https://github.com/octo-user', source: 'session', invalid: false };
let repository = {
  id: 42, name: 'demo', fullName: 'octo/demo', owner: 'octo', description: '供界面测试使用的 GitHub 仓库',
  htmlUrl: 'https://github.com/octo/demo', defaultBranch: 'main', private: false, archived: false, fork: false,
  stars: 1234, forks: 56, watchers: 7, openIssuesCount: 8, language: 'TypeScript',
  updatedAt: '2026-12-20T08:00:00Z', pushedAt: '2026-12-21T09:00:00Z',
};
let remote = {
  remoteName: 'origin', owner: 'octo', repo: 'demo', fullName: 'octo/demo', webUrl: 'https://github.com/octo/demo',
  fetchUrl: 'https://github.com/octo/demo.git', pushUrl: 'https://github.com/octo/demo.git',
};
const pulls = [
  { number: 12, title: '添加 GitHub 协作页面', htmlUrl: 'https://github.com/octo/demo/pull/12', author: 'alice', headBranch: 'feature/github', baseBranch: 'main', draft: false, state: 'open', createdAt: '2026-12-20T08:00:00Z', updatedAt: '2026-12-21T09:00:00Z', comments: 3 },
  { number: 15, title: '完善文档说明', htmlUrl: 'https://github.com/octo/demo/pull/15', author: 'carol', headBranch: 'docs/github', baseBranch: 'main', draft: true, state: 'open', createdAt: '2026-12-19T08:00:00Z', updatedAt: '2026-12-20T09:00:00Z', comments: 0 },
];
const issues = [
  { number: 7, title: '记录 GitHub 使用流程', htmlUrl: 'https://github.com/octo/demo/issues/7', author: 'bob', labels: ['docs', 'enhancement'], comments: 2, state: 'open', createdAt: '2026-12-19T08:00:00Z', updatedAt: '2026-12-20T09:00:00Z' },
  { number: 8, title: '改进权限提示', htmlUrl: 'https://github.com/octo/demo/issues/8', author: 'dave', labels: ['ux'], comments: 1, state: 'open', createdAt: '2026-12-18T08:00:00Z', updatedAt: '2026-12-19T09:00:00Z' },
];
const releases = [
  { id: 501, tagName: 'v1.2.0', name: 'Gitrail 1.2.0', htmlUrl: 'https://github.com/octo/demo/releases/tag/v1.2.0', author: 'alice', draft: false, prerelease: false, createdAt: '2026-12-18T08:00:00Z', publishedAt: '2026-12-19T08:00:00Z', assetsCount: 2 },
  { id: 502, tagName: 'v1.3.0-rc.1', name: null, htmlUrl: 'https://github.com/octo/demo/releases/tag/v1.3.0-rc.1', author: 'bob', draft: false, prerelease: true, createdAt: '2026-12-22T08:00:00Z', publishedAt: '2026-12-22T09:00:00Z', assetsCount: 0 },
  { id: 503, tagName: 'draft-v2', name: '下一版本', htmlUrl: 'https://github.com/octo/demo/releases/tag/draft-v2', author: 'carol', draft: true, prerelease: false, createdAt: '2026-12-23T08:00:00Z', publishedAt: null, assetsCount: 0 },
];
let phase = 'anonymous';
const calls = { overview: 0, session: [], pulls: [], disconnect: 0, push: [], publish: [] };
const latestPulls = [...pulls];
let pushMode = 'ok';
let includeReleases = true;
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
function overviewPayload() {
  if (phase === 'noRemote') return { remote: null, auth: anonAuth, repository: null, pullRequests: [], issues: [], releases: [], rateLimit: null, error: null, fetchedAt: '2026-12-24T03:00:00Z' };
  if (phase === 'noRemoteSession') return { remote: null, auth: sessionAuth, repository: null, pullRequests: [], issues: [], releases: [], rateLimit: { remaining: 4990, limit: 5000, resetAt: null }, error: null, fetchedAt: '2026-12-24T03:00:00Z' };
  if (phase === 'error') return { remote, auth: anonAuth, repository: null, pullRequests: [], issues: [], releases: [], rateLimit: null, error: { message: '找不到 GitHub 仓库 octo/demo。它可能是私有仓库，或当前凭据没有访问权限。', code: 'GITHUB_REPO_NOT_FOUND', status: 404 }, fetchedAt: '2026-12-24T03:00:00Z' };
  const auth = phase === 'session' || phase === 'afterPublish' ? sessionAuth : anonAuth;
  return { remote, auth, repository, pullRequests: latestPulls, issues, releases: includeReleases ? releases : [], rateLimit: { remaining: auth.authenticated ? 4990 : 58, limit: auth.authenticated ? 5000 : 60, resetAt: '2026-12-24T04:00:00Z' }, error: null, fetchedAt: '2026-12-24T03:00:00Z' };
}
async function mockGitHub(url, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  if (method === 'GET' && url.pathname === '/api/github/overview') { calls.overview += 1; return jsonResponse(overviewPayload()); }
  if (method === 'POST' && url.pathname === '/api/github/session') {
    const token = JSON.parse(init.body || '{}').token;
    calls.session.push(token);
    if (token === 'github_pat_ui_valid_token') { phase = 'session'; return jsonResponse({ ok: true, auth: sessionAuth, rateLimit: { remaining: 4999, limit: 5000, resetAt: null } }); }
    return jsonResponse({ error: 'GitHub 凭据无效或已过期，请重新连接 GitHub。', code: 'GITHUB_AUTH_INVALID', detail: null }, 401);
  }
  if (method === 'POST' && url.pathname === '/api/github/disconnect') { calls.disconnect += 1; phase = 'anonymous'; return jsonResponse({ ok: true, auth: anonAuth, rateLimit: null, clearedSession: true }); }
  if (method === 'POST' && url.pathname === '/api/github/pulls') {
    const body = JSON.parse(init.body || '{}'); calls.pulls.push(body);
    const pullRequest = { number: 31, title: body.title, htmlUrl: 'https://github.com/octo/demo/pull/31', author: 'octo-user', headBranch: body.head, baseBranch: body.base, draft: Boolean(body.draft), state: 'open', createdAt: '2026-12-24T03:00:00Z', updatedAt: '2026-12-24T03:00:00Z', comments: 0 };
    latestPulls.unshift(pullRequest);
    return jsonResponse({ ok: true, pullRequest, rateLimit: { remaining: 4989, limit: 5000, resetAt: null } }, 201);
  }
  if (method === 'POST' && url.pathname === '/api/github/push') {
    calls.push.push(JSON.parse(init.body || '{}'));
    if (pushMode === 'auth-error') return jsonResponse({ error: 'Git 推送认证失败。请确认当前 GitHub 账号对这个仓库有写入权限，或在终端完成 Git 认证（例如 gh auth login）后重试。', code: 'GIT_PUSH_AUTH', detail: null }, 401);
    mockRepo = { ...mockRepo, ahead: 0, behind: 0, upstream: 'origin/main', upstreamGone: false };
    return jsonResponse({ ok: true, branch: 'main', remoteName: 'origin', upstream: 'origin/main', ahead: 0, behind: 0, output: 'To https://github.com/octo/demo.git' });
  }
  if (method === 'POST' && url.pathname === '/api/github/publish') {
    const body = JSON.parse(init.body || '{}');
    calls.publish.push(body);
    repository = { ...repository, name: body.name, fullName: 'octo-user/' + body.name, owner: 'octo-user', description: body.description || null, htmlUrl: 'https://github.com/octo-user/' + body.name, private: Boolean(body.private) };
    remote = { ...remote, owner: 'octo-user', repo: body.name, fullName: 'octo-user/' + body.name, webUrl: 'https://github.com/octo-user/' + body.name, fetchUrl: 'https://github.com/octo-user/' + body.name + '.git', pushUrl: 'https://github.com/octo-user/' + body.name + '.git' };
    mockRepo = { ...mockRepo, remoteCount: mockRepo.remoteCount + 1 };
    phase = 'afterPublish';
    return jsonResponse({ ok: true, repository, remoteName: 'origin', remoteUrl: remote.pushUrl, branch: 'main', upstream: 'origin/main' }, 201);
  }
  return jsonResponse({ error: '接口不存在。', code: 'NOT_FOUND', detail: null }, 404);
}
const realFetch = globalThis.fetch.bind(globalThis);
const repoSeedResponse = await realFetch(BASE + '/api/repo?path=' + encodeURIComponent(repoPath));
if (!repoSeedResponse.ok) throw new Error('无法读取 UI 测试仓库状态：' + repoSeedResponse.status);
const repoSeed = (await repoSeedResponse.json()).repo;
let mockRepo = { ...repoSeed, ahead: 1, behind: 0, upstream: 'origin/main', upstreamGone: false };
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
  HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLDialogElement: window.HTMLDialogElement,
  HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment,
  NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper,
};
for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
const errors = [];
window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

async function waitFor(predicate, timeout = 25000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); }
  throw new Error('waitFor timeout: ' + label);
}
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function setInputValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.github-page .github-repo-card')), 60000, 'GitHub page with repository');
  equal(document.querySelector('.github-page .page-header h1').textContent, 'GitHub 协作');
  ok(document.querySelector('.nav-item.is-active')?.textContent.includes('GitHub'), 'GitHub navigation is active');
  ok(document.querySelector('.github-account').textContent.includes('未连接 GitHub 账号'), 'anonymous account state');
  ok(document.querySelector('.github-account').textContent.includes('公开仓库可以直接浏览'), 'anonymous capabilities explained');
  equal(document.querySelector('.github-repo__title').textContent, 'octo/demo');
  equal(document.querySelector('.github-repo__title a').getAttribute('href'), 'https://github.com/octo/demo');
  ok(document.querySelector('.github-repo__meta').textContent.includes('main'), 'default branch shown');
  ok(document.querySelector('.github-repo__stats').textContent.includes('1.2k'), 'stars are compacted');
  equal(document.querySelectorAll('.github-row--pr').length, 2, 'two pull requests shown');
  equal(document.querySelectorAll('.github-row--issue').length, 2, 'two issues shown');
  ok(document.querySelector('.github-row--pr').textContent.includes('feature/github'), 'PR branch pair shown');
  ok(byText('.github-row--pr', '草稿'), 'draft badge shown');
  ok(document.querySelector('.github-row--issue').textContent.includes('docs'), 'issue labels shown');
  ok(!byText('.page-header__actions button', '新建 Pull Request'), 'anonymous users do not get a create button');
  const external = document.querySelector('.github-repo__title a');
  equal(external.getAttribute('target'), '_blank'); equal(external.getAttribute('rel'), 'noopener noreferrer');
  console.log('GitHub repository, stats and lists loaded for anonymous access');
  equal(document.querySelectorAll('.github-row--release').length, 3, 'three releases shown');
  ok(document.querySelector('.github-releases-head').textContent.includes('版本发布'), 'releases heading shown');
  ok(document.querySelector('.github-releases-head a')?.getAttribute('href')?.endsWith('/releases'), 'all-releases link shown');
  ok(document.querySelector('.github-row--release').textContent.includes('Gitrail 1.2.0'), 'release name shown');
  ok(document.querySelector('.github-row--release').textContent.includes('v1.2.0'), 'release tag shown');
  ok(document.querySelector('.github-row--release').textContent.includes('2 个附件'), 'release asset count shown');
  ok(byText('.github-row--release', '预发布'), 'prerelease badge shown');
  ok(byText('.github-row--release', '草稿'), 'draft release badge shown');
  ok(!document.querySelector('.github-releases-head').textContent.includes('undefined'), 'release rendering is complete');
  console.log('GitHub release list rendered');

  const branchPanel = document.querySelector('.github-branch');
  ok(branchPanel, 'branch push panel shown');
  ok(branchPanel.textContent.includes('领先 1'), 'ahead tracking state shown');
  ok(branchPanel.textContent.includes('origin/main'), 'target upstream shown');
  ok(branchPanel.textContent.includes('会使用本机 Git 凭据'), 'anonymous push credential note shown');
  let pushButton = branchPanel.querySelector('.github-branch__push');
  ok(pushButton && !pushButton.disabled, 'push action enabled for an ahead branch');
  pushMode = 'auth-error';
  pushButton.click();
  await waitFor(() => Boolean(document.querySelector('.github-branch__error')), 8000, 'push error shown');
  ok(document.querySelector('.github-branch__error').textContent.includes('Git 推送认证失败'), 'push error explains authentication failure');
  equal(calls.push.length, 1, 'first push request sent');
  ok(calls.push[0].path, 'push request includes the repo path');
  await waitFor(() => !document.querySelector('.github-branch__push').disabled, 5000, 'push action re-enabled after error');
  pushMode = 'ok';
  document.querySelector('.github-branch__push').click();
  await waitFor(() => calls.push.length === 2, 8000, 'second push request sent');
  await waitFor(() => document.querySelector('.github-branch__push')?.textContent.includes('已是最新'), 15000, 'push success refreshes branch state');
  ok(document.querySelector('.github-branch__push').disabled, 'synced branch cannot be pushed again');
  ok(!document.querySelector('.github-branch__error'), 'push error cleared after successful retry');
  ok(document.body.textContent.includes('已推送 main 到 origin/main'), 'push success toast shown');
  equal(mockRepo.ahead, 0, 'mock repo marked synced after push');
  console.log('GitHub push flow passed');


  byText('.github-account__actions button', '连接 GitHub').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-token')), 4000, 'auth modal opens');
  const authDialog = document.querySelector('dialog[open]');
  ok(authDialog.textContent.includes('gh auth login'), 'GitHub CLI hint shown');
  ok(authDialog.textContent.includes('不会写入磁盘'), 'token memory-only copy shown');
  setInputValue(document.querySelector('#github-token'), 'github_pat_invalid_token');
  authDialog.querySelector('button[type="submit"]').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .form-error')), 5000, 'invalid token error');
  ok(document.querySelector('dialog[open] .form-error').textContent.includes('无效或已过期'), 'invalid token error shown in modal');
  equal(calls.session.length, 1, 'invalid token submitted once');
  setInputValue(document.querySelector('#github-token'), 'github_pat_ui_valid_token');
  document.querySelector('dialog[open] button[type="submit"]').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'auth modal closes after connection');
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('@octo-user'), 10000, 'connected account shown');
  ok(document.querySelector('.github-account').textContent.includes('本次会话'), 'session credential source shown');
  ok(byText('.page-header__actions button', '新建 Pull Request'), 'authenticated user can create a PR');
  console.log('GitHub account connection flow passed');

  byText('.page-header__actions button', '新建 Pull Request').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-pr-head')), 4000, 'PR modal opens');
  await waitFor(() => document.querySelector('#github-pr-head').value.length > 0, 15000, 'local branch suggestions load');
  const originalHead = document.querySelector('#github-pr-head').value;
  ok(originalHead !== 'main', 'modal prefers a non-default local branch');
  equal(document.querySelector('#github-pr-base').value, 'main');
  ok(document.querySelector('dialog[open]').textContent.includes('源分支与目标分支不能相同') === false, 'no warning before choosing the same branch');
  setInputValue(document.querySelector('#github-pr-head'), 'main');
  await waitFor(() => Boolean(document.querySelector('dialog[open] .github-form-warning')), 3000, 'same-branch warning appears');
  ok(document.querySelector('dialog[open] button[type="submit"]').disabled, 'same branch blocks submit');
  setInputValue(document.querySelector('#github-pr-head'), originalHead);
  await waitFor(() => !document.querySelector('dialog[open] .github-form-warning'), 3000, 'same-branch warning clears');
  setInputValue(document.querySelector('#github-pr-title'), '添加 GitHub 协作界面');
  setInputValue(document.querySelector('#github-pr-body'), '验证连接、概览与创建 Pull Request 的完整流程。');
  const draftCheckbox = document.querySelector('dialog[open] .github-check input');
  draftCheckbox.click();
  await waitFor(() => draftCheckbox.checked, 2000, 'draft checkbox toggles');
  document.querySelector('dialog[open] button[type="submit"]').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'PR modal closes after creation');
  await waitFor(() => Boolean(byText('.github-row--pr', '添加 GitHub 协作界面')), 10000, 'new PR appears in list');
  equal(calls.pulls.length, 1, 'one pull request created');
  const created = calls.pulls[0];
  equal(created.title, '添加 GitHub 协作界面');
  equal(created.body, '验证连接、概览与创建 Pull Request 的完整流程。');
  equal(created.head, originalHead); equal(created.base, 'main'); equal(created.draft, true);
  ok(created.path, 'front end sends repo path');
  ok(document.body.textContent.includes('已创建 Pull Request #31'), 'creation toast shown');
  console.log('Pull request creation modal flow passed');

  byText('.github-account__actions button', '断开连接').click();
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('未连接 GitHub 账号'), 10000, 'account returns to anonymous');
  equal(calls.disconnect, 1, 'disconnect request sent');
  await waitFor(() => !byText('.page-header__actions button', '新建 Pull Request'), 5000, 'create action removed after disconnect');
  console.log('GitHub disconnect flow passed');

  phase = 'noRemote';
  byText('.page-header__actions button', '刷新').click();
  await waitFor(() => Boolean(document.querySelector('.github-empty')), 10000, 'empty GitHub remote state');
  ok(document.querySelector('.github-empty').textContent.includes('还没有关联 GitHub'), 'no-remote explanation shown');
  ok(document.querySelector('.github-empty').textContent.includes('git remote add origin https://github.com/<owner>/<repo>.git'), 'remote setup command shown');
  ok(byText('.github-empty__actions button', '前往远程仓库'), 'remote page shortcut shown');
  console.log('No-remote empty state passed');

  phase = 'error';
  byText('.github-empty__actions button', '重新检测').click();
  await waitFor(() => Boolean(document.querySelector('.github-error')), 10000, 'GitHub error state');
  ok(document.querySelector('.github-error').textContent.includes('找不到 GitHub 仓库'), 'GitHub API error is shown');
  ok(document.querySelector('.github-error').textContent.includes('GITHUB_REPO_NOT_FOUND'), 'error code is shown');
  phase = 'anonymous';
  byText('.github-error button', '重试').click();
  await waitFor(() => Boolean(document.querySelector('.github-repo-card')), 10000, 'retry restores repository');
  console.log('GitHub error and retry states passed');

  phase = 'noRemoteSession';
  byText('.page-header__actions button', '刷新').click();
  await waitFor(() => Boolean(document.querySelector('.github-empty')), 10000, 'authenticated no-remote state');
  ok(document.querySelector('.github-account__name')?.textContent.includes('@octo-user'), 'account remains authenticated for publishing');
  const publishTrigger = byText('.github-empty__actions button', '发布到 GitHub');
  ok(publishTrigger && !publishTrigger.disabled, 'publish action is available for an authenticated non-empty repo');
  ok(document.querySelector('.github-empty__publish-note')?.textContent.includes('main'), 'publish note names the current branch');
  publishTrigger.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-publish-name')), 4000, 'publish modal opens');
  const publishDialog = document.querySelector('dialog[open]');
  equal(document.querySelector('#github-publish-name').value, 'demo-repo', 'repository name defaults to the local project');
  equal(publishDialog.querySelector('input[value="private"]').checked, true, 'private visibility is the default');
  setInputValue(document.querySelector('#github-publish-name'), 'bad name!');
  await waitFor(() => document.querySelector('dialog[open] button[type="submit"]').disabled, 3000, 'invalid repository name blocks submit');
  ok(document.querySelector('#github-publish-name-note').textContent.includes('仓库名称只能包含'), 'invalid name guidance shown');
  setInputValue(document.querySelector('#github-publish-name'), 'new-project');
  setInputValue(document.querySelector('#github-publish-description'), '从 Gitrail 发布的新项目。');
  const publicRadio = publishDialog.querySelector('input[value="public"]');
  publicRadio.click();
  await waitFor(() => publicRadio.checked, 2000, 'public visibility is selected');
  ok(publicRadio.closest('.github-visibility-option').classList.contains('is-selected'), 'selected visibility card is highlighted');
  publishDialog.querySelector('button[type="submit"]').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'publish modal closes after success');
  await waitFor(() => document.querySelector('.github-repo__title')?.textContent.includes('octo-user/new-project'), 15000, 'published repository reloads');
  equal(calls.publish.length, 1, 'one repository was published');
  equal(calls.publish[0].name, 'new-project'); equal(calls.publish[0].description, '从 Gitrail 发布的新项目。'); equal(calls.publish[0].private, false);
  ok(calls.publish[0].path, 'publish request includes the repo path');
  ok(document.body.textContent.includes('已发布到 GitHub：octo-user/new-project'), 'publish success toast shown');
  ok(document.querySelector('.github-branch'), 'push panel is available again after publishing');
  console.log('Publish-to-GitHub flow passed');


  includeReleases = false;
  byText('.page-header__actions button', '刷新').click();
  await waitFor(() => Boolean(document.querySelector('.github-releases-card .github-list-empty')), 10000, 'empty release state shown');
  ok(document.querySelector('.github-releases-card .github-list-empty').textContent.includes('还没有 GitHub 版本发布'), 'release empty state explains what will appear');
  ok(document.querySelector('.github-releases-card .github-list-empty a')?.getAttribute('href')?.endsWith('/releases/new'), 'release empty state links to GitHub release creation');
  console.log('Empty GitHub release state passed');


  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('GITHUB_UI_FLOW_OK checks=' + checks + ' overviewCalls=' + calls.overview);
} catch (error) {
  console.error('GITHUB UI FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1800));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
}
