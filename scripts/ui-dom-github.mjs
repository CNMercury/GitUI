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
const releaseAssets = [
  { id: 5011, name: 'Gitrail-1.2.0-win-x64.zip', size: 34760053, contentType: 'application/zip', downloadUrl: 'https://github.com/octo/demo/releases/download/v1.2.0/Gitrail-1.2.0-win-x64.zip', downloadCount: 12, state: 'uploaded', createdAt: '2026-12-19T08:00:00Z', updatedAt: '2026-12-19T08:00:00Z' },
  { id: 5012, name: 'SHA256SUMS.txt', size: 104, contentType: 'text/plain', downloadUrl: 'https://github.com/octo/demo/releases/download/v1.2.0/SHA256SUMS.txt', downloadCount: 5, state: 'uploaded', createdAt: '2026-12-19T08:00:00Z', updatedAt: '2026-12-19T08:00:00Z' },
];
const releases = [
  { id: 501, tagName: 'v1.2.0', name: 'Gitrail 1.2.0', htmlUrl: 'https://github.com/octo/demo/releases/tag/v1.2.0', author: 'alice', draft: false, prerelease: false, createdAt: '2026-12-18T08:00:00Z', publishedAt: '2026-12-19T08:00:00Z', assetsCount: 2, assets: releaseAssets, body: '1.2.0 版本说明' },
  { id: 502, tagName: 'v1.3.0-rc.1', name: null, htmlUrl: 'https://github.com/octo/demo/releases/tag/v1.3.0-rc.1', author: 'bob', draft: false, prerelease: true, createdAt: '2026-12-22T08:00:00Z', publishedAt: '2026-12-22T09:00:00Z', assetsCount: 0, assets: [], body: null },
  { id: 503, tagName: 'draft-v2', name: '下一版本', htmlUrl: 'https://github.com/octo/demo/releases/tag/draft-v2', author: 'carol', draft: true, prerelease: false, createdAt: '2026-12-23T08:00:00Z', publishedAt: null, assetsCount: 0, assets: [], body: null },
];
let phase = 'anonymous';
const oauthAuth = { authenticated: true, login: 'octo-oauth', name: 'OAuth User', avatarUrl: null, htmlUrl: 'https://github.com/octo-oauth', source: 'oauth', invalid: false };
const calls = { overview: 0, sections: [], issueReads: 0, session: [], pulls: [], disconnect: 0, push: [], publish: [], oauthStart: [], oauthPoll: 0, oauthCancel: [], releases: [], assets: [], branches: 0 };
const latestPulls = [...pulls];
let pushMode = 'ok';
let includeReleases = true;
let oauthEnabled = false;
let oauthConnected = false;
let oauthPendingPolls = 1;
let assetUploadMode = 'ok';
let latestCreatedRelease = null;
let nextAssetId = 9201;
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
function overviewPayload() {
  const oauth = { enabled: oauthEnabled, scope: 'repo read:user' };
  if (phase === 'noRemote') return { remote: null, auth: anonAuth, repository: null, pullRequests: [], issues: [], releases: [], rateLimit: null, oauth, error: null, fetchedAt: '2026-12-24T03:00:00Z' };
  if (phase === 'noRemoteSession') return { remote: null, auth: sessionAuth, repository: null, pullRequests: [], issues: [], releases: [], rateLimit: { remaining: 4990, limit: 5000, resetAt: null }, oauth, error: null, fetchedAt: '2026-12-24T03:00:00Z' };
  if (phase === 'error') return { remote, auth: anonAuth, repository: null, pullRequests: [], issues: [], releases: [], rateLimit: null, oauth, error: { message: '找不到 GitHub 仓库 octo/demo。它可能是私有仓库，或当前凭据没有访问权限。', code: 'GITHUB_REPO_NOT_FOUND', status: 404 }, fetchedAt: '2026-12-24T03:00:00Z' };
  if (phase === 'transient') return { remote, auth: sessionAuth, repository: null, pullRequests: [], issues: [], releases: [], rateLimit: null, oauth, error: { message: 'GitHub 暂时不可达，请稍后重试。', code: 'GITHUB_UNREACHABLE', status: 502 }, fetchedAt: '2026-12-24T03:00:00Z' };
  const auth = oauthConnected ? oauthAuth : (phase === 'session' || phase === 'afterPublish' ? sessionAuth : anonAuth);
  return { remote, auth, repository, pullRequests: latestPulls, issues, releases: includeReleases ? releases : [], rateLimit: { remaining: auth.authenticated ? 4990 : 58, limit: auth.authenticated ? 5000 : 60, resetAt: '2026-12-24T04:00:00Z' }, oauth, error: null, fetchedAt: '2026-12-24T03:00:00Z' };
}
async function mockGitHub(url, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  if (method === 'GET' && url.pathname === '/api/github/overview') {
    calls.overview += 1;
    const section = url.searchParams.get('section');
    calls.sections.push(section);
    const result = overviewPayload();
    return jsonResponse({ ...result, issues: [], pullRequests: section === 'pulls' ? result.pullRequests : [], releases: section === 'releases' ? result.releases : [] });
  }
  if (method === 'GET' && url.pathname === '/api/github/issues') {
    calls.issueReads += 1;
    return jsonResponse({ issues, state: 'open', page: 1, perPage: 10, hasMore: false });
  }
  if (method === 'GET' && url.pathname === '/api/github/branches') {
    calls.branches += 1;
    return jsonResponse({ remote, defaultBranch: 'main', branches: [{ name: 'main', sha: '1111111', protected: true }, { name: 'feature/github', sha: '2222222', protected: false }, { name: 'docs/github', sha: '3333333', protected: false }], rateLimit: { remaining: 4995, limit: 5000, resetAt: null } });
  }
  if (method === 'POST' && url.pathname === '/api/github/session') {
    const token = JSON.parse(init.body || '{}').token;
    calls.session.push(token);
    if (token === 'github_pat_ui_valid_token') { phase = phase === 'noRemote' ? 'noRemoteSession' : 'session'; return jsonResponse({ ok: true, auth: sessionAuth, rateLimit: { remaining: 4999, limit: 5000, resetAt: null } }); }
    return jsonResponse({ error: 'GitHub 凭据无效或已过期，请重新连接 GitHub。', code: 'GITHUB_AUTH_INVALID', detail: null }, 401);
  }
  if (method === 'POST' && url.pathname === '/api/github/disconnect') { calls.disconnect += 1; phase = 'anonymous'; oauthConnected = false; return jsonResponse({ ok: true, auth: anonAuth, rateLimit: null, clearedSession: true }); }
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
  if (method === 'POST' && url.pathname === '/api/github/oauth/start') {
    const body = JSON.parse(init.body || '{}');
    calls.oauthStart.push(body);
    if (!oauthEnabled && !body.clientId) return jsonResponse({ error: '还没有配置 GitHub OAuth App 的 Client ID。', code: 'GITHUB_OAUTH_NOT_CONFIGURED', detail: null }, 400);
    if (body.clientId) oauthEnabled = true;
    oauthPendingPolls = 1;
    return jsonResponse({ ok: true, flowId: 'flow-ui-oauth-1', userCode: 'WXYZ-9876', verificationUri: 'https://github.com/login/device', verificationUriComplete: 'https://github.com/login/device?user_code=WXYZ-9876', expiresIn: 900, interval: 1, expiresAt: new Date(Date.now() + 900000).toISOString() });
  }
  if (method === 'POST' && url.pathname === '/api/github/oauth/poll') {
    calls.oauthPoll += 1;
    if (oauthPendingPolls > 0) {
      oauthPendingPolls -= 1;
      return jsonResponse({ ok: true, status: 'pending', interval: 1, expiresAt: new Date(Date.now() + 900000).toISOString(), retryAfterMs: 600, auth: null, rateLimit: null, error: null, code: null });
    }
    oauthConnected = true;
    return jsonResponse({ ok: true, status: 'complete', interval: 1, expiresAt: null, retryAfterMs: 0, auth: oauthAuth, rateLimit: { remaining: 4997, limit: 5000, resetAt: null }, error: null, code: null });
  }
  if (method === 'POST' && url.pathname === '/api/github/oauth/cancel') {
    calls.oauthCancel.push(JSON.parse(init.body || '{}'));
    return jsonResponse({ ok: true, status: 'cancelled' });
  }
  if (method === 'POST' && url.pathname === '/api/github/releases') {
    const body = JSON.parse(init.body || '{}');
    calls.releases.push(body);
    const now = new Date().toISOString();
    latestCreatedRelease = { id: 8801, tagName: body.tagName, name: body.name || body.tagName, htmlUrl: 'https://github.com/' + repository.fullName + '/releases/tag/' + body.tagName, author: oauthConnected ? 'octo-oauth' : 'octo-user', draft: Boolean(body.draft), prerelease: Boolean(body.prerelease), createdAt: now, publishedAt: body.draft ? null : now, assetsCount: 0, assets: [], body: body.body || null };
    releases.unshift(latestCreatedRelease);
    return jsonResponse({ ok: true, release: latestCreatedRelease, rateLimit: { remaining: 4988, limit: 5000, resetAt: null } }, 201);
  }
  if (method === 'POST' && url.pathname === '/api/github/releases/assets') {
    const releaseId = Number(url.searchParams.get('releaseId'));
    const name = url.searchParams.get('name');
    const file = init.body;
    calls.assets.push({ path: url.searchParams.get('path'), releaseId, name, size: file && typeof file.size === 'number' ? file.size : null, type: file && file.type ? file.type : null });
    if (assetUploadMode === 'error') return jsonResponse({ error: '这个 Release 已经有一个同名附件。请修改产物文件名后重试，或先到 GitHub 上删除旧附件。', code: 'GITHUB_VALIDATION', detail: null }, 422);
    const release = releases.find((item) => item.id === releaseId);
    if (!release) return jsonResponse({ error: '找不到要上传产物的 Release（可能已被删除）。请刷新页面后重试。', code: 'GITHUB_REPO_NOT_FOUND', detail: null }, 404);
    const asset = { id: nextAssetId++, name, size: file && typeof file.size === 'number' ? file.size : 0, contentType: file && file.type ? file.type : 'application/octet-stream', downloadUrl: 'https://github.com/' + repository.fullName + '/releases/download/' + release.tagName + '/' + encodeURIComponent(name), downloadCount: 0, state: 'uploaded', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    release.assets.push(asset);
    release.assetsCount = release.assets.length;
    return jsonResponse({ ok: true, asset, releaseId, rateLimit: { remaining: 4987, limit: 5000, resetAt: null } }, 201);
  }
  return jsonResponse({ error: '接口不存在。', code: 'NOT_FOUND', detail: null }, 404);
}
const realFetch = globalThis.fetch.bind(globalThis);
const repoSeedResponse = await realFetch(BASE + '/api/repo?path=' + encodeURIComponent(repoPath));
if (!repoSeedResponse.ok) throw new Error('无法读取 UI 测试仓库状态：' + repoSeedResponse.status);
const repoSeed = (await repoSeedResponse.json()).repo;
let mockRepo = { ...repoSeed, ahead: 1, behind: 0, upstream: 'origin/main', upstreamGone: false };
const stateNoticeText = 'Gitrail 状态文件已损坏，原文件已备份隔离；最近仓库和 OAuth Client ID 已重置。';
const fetchWrapper = (input, init) => {
  const raw = typeof input === 'string' ? input : input.url;
  const url = new URL(raw, BASE);
  if (url.pathname === '/api/bootstrap') {
    return realFetch(url.toString(), init).then(async (response) => {
      const data = await response.json();
      return jsonResponse({ ...data, stateNotice: stateNoticeText });
    });
  }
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
  const proto = element.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.github-page .github-repo-card')), 60000, 'GitHub page with repository');
  ok(document.body.textContent.includes('状态文件已损坏'), 'corrupt state notice is surfaced to the UI');
  equal(document.querySelector('.github-page .page-header h1').textContent, 'GitHub 协作');
  ok(document.querySelector('.nav-item.is-active')?.textContent.includes('GitHub'), 'GitHub navigation is active');
  ok(document.querySelector('.github-account').textContent.includes('未连接 GitHub 账号'), 'anonymous account state');
  ok(document.querySelector('.github-account').textContent.includes('公开仓库可以直接浏览'), 'anonymous capabilities explained');
  equal(document.querySelector('.github-repo__title').textContent, 'octo/demo');
  equal(document.querySelector('.github-repo__title a').getAttribute('href'), 'https://github.com/octo/demo');
  ok(document.querySelector('.github-repo__meta').textContent.includes('main'), 'default branch shown');
  ok(document.querySelector('.github-repo__stats').textContent.includes('1.2k'), 'stars are compacted');
  equal(document.querySelectorAll('.github-row--pr').length, 2, 'two pull requests shown');
  equal(calls.sections.join(','), 'pulls', 'initial view only asks for PRs');
  equal(calls.issueReads, 0, 'Issue board is not prefetched');
  equal(document.querySelectorAll('.github-row--release').length, 0, 'release list deferred');
  ok(document.querySelector('.github-row--pr').textContent.includes('feature/github'), 'PR branch pair shown');
  ok(byText('.github-row--pr', '草稿'), 'draft badge shown');
  document.querySelector('[data-github-section=issues]').click();
  await waitFor(() => document.querySelectorAll('.github-row--issue').length === 2, 5000, 'two issues shown');
  equal(calls.issueReads, 1, 'one paginated request for issues');
  equal(calls.overview, 1, 'no duplicate overview for issues');
  ok(document.querySelector('.github-row--issue').textContent.includes('docs'), 'issue labels shown');
  ok(!byText('.page-header__actions button', '新建 Pull Request'), 'anonymous users do not get a create button');
  const external = document.querySelector('.github-repo__title a');
  equal(external.getAttribute('target'), '_blank'); equal(external.getAttribute('rel'), 'noopener noreferrer');
  console.log('GitHub repository, stats and lists loaded for anonymous access');
  document.querySelector('[data-github-section=releases]').click();
  await waitFor(() => document.querySelectorAll('.github-row--release').length === 3, 5000, 'release section visible');
  equal(calls.sections.at(-1), 'releases', 'releases loaded on demand');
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
  document.querySelector('[data-github-section=pulls]').click();
  await waitFor(() => Boolean(document.querySelector('.github-row--pr')), 5000, 'PR list restored');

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
  ok(authDialog.textContent.includes('保存在本机'), 'token persistence copy shown');
  setInputValue(document.querySelector('#github-token'), 'github_pat_invalid_token');
  authDialog.querySelector('button[type="submit"]').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .form-error')), 5000, 'invalid token error');
  ok(document.querySelector('dialog[open] .form-error').textContent.includes('无效或已过期'), 'invalid token error shown in modal');
  equal(calls.session.length, 1, 'invalid token submitted once');
  setInputValue(document.querySelector('#github-token'), 'github_pat_ui_valid_token');
  document.querySelector('dialog[open] button[type="submit"]').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'auth modal closes after connection');
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('@octo-user'), 10000, 'connected account shown');
  ok(document.querySelector('.github-account').textContent.includes('个人访问令牌'), 'personal token credential source shown');
  ok(byText('.page-header__actions button', '新建 Pull Request'), 'authenticated user can create a PR');
  console.log('GitHub account connection flow passed');

  byText('.page-header__actions button', '新建 Pull Request').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-pr-head')), 4000, 'PR modal opens');
  await waitFor(() => document.querySelector('#github-pr-head').value.length > 0, 15000, 'remote branch suggestions load');
  ok(calls.branches > 0, 'PR modal asks the GitHub remote for branches');
  const remoteOptions = Array.from(document.querySelectorAll('#github-pr-head option')).map((option) => option.value);
  equal(remoteOptions.join(','), 'main,feature/github,docs/github', 'PR source list only contains branches returned by the remote');
  ok(!remoteOptions.includes('feature/editor'), 'local-only branch is not offered for a PR');
  equal(Array.from(document.querySelectorAll('#github-pr-base option')).map((option) => option.value).join(','), 'main,feature/github,docs/github', 'target list is the remote branch list');
  const originalHead = document.querySelector('#github-pr-head').value;
  ok(originalHead !== 'main', 'modal prefers a non-default remote branch');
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
  // A background reload failure must not unmount the open dialog or clear typed form state.
  phase = 'transient';
  const overviewsBefore = calls.overview;
  byText('.page-header__actions button', '刷新').click();
  await waitFor(() => calls.overview > overviewsBefore && document.querySelector('.github-inline-error')?.textContent.includes('暂时不可达'), 8000, 'refresh failure shown inline');
  ok(document.querySelector('dialog[open] #github-pr-head'), 'PR dialog stays open after failed refresh');
  equal(document.querySelector('#github-pr-title').value, '添加 GitHub 协作界面', 'PR title survives failed refresh');
  equal(document.querySelector('#github-pr-body').value, '验证连接、概览与创建 Pull Request 的完整流程。', 'PR body survives failed refresh');
  ok(document.querySelector('dialog[open] .github-check input').checked, 'draft state survives failed refresh');
  phase = 'session';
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
  ok(byText('.github-empty__actions button', '关联已有仓库'), 'remote page shortcut shown');
  byText('.github-empty__actions button', '发布新仓库').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-token')), 4000, 'publishing asks for auth first');
  ok(document.querySelector('dialog[open]').textContent.includes('环境变量仍保留'), 'credential clearing scope explained before sign-in');
  setInputValue(document.querySelector('#github-token'), 'github_pat_ui_valid_token');
  document.querySelector('dialog[open] button[type="submit"]').click();
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('@octo-user'), 8000, 'signed in without publishing');
  equal(calls.publish.length, 0, 'sign-in never creates a repository');
  ok(!document.querySelector('dialog[open]'), 'login returns to explicit publish choice');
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
  const publishTrigger = byText('.github-empty__actions button', '发布新仓库');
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


  // ---- Release 创建与产物上传 ----
  document.querySelector('[data-github-section=releases]').click();
  await waitFor(() => Boolean(document.querySelector('.github-releases-head__publish')), 5000, 'publish release controls loaded on demand');
  const publishReleaseTrigger = document.querySelector('.github-releases-head__publish');
  ok(publishReleaseTrigger && publishReleaseTrigger.textContent.includes('发布版本'), 'authenticated users can publish a GitHub Release');
  ok(document.querySelector('.github-releases-card').textContent.includes('Gitrail-1.2.0-win-x64.zip'), 'existing release assets are listed');
  ok(document.querySelector('.github-releases-card .github-release__asset').getAttribute('href').startsWith('https://github.com/'), 'release asset links to GitHub download');
  publishReleaseTrigger.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-release-tag')), 4000, 'release modal opens');
  let releaseDialog = document.querySelector('dialog[open]');
  ok(releaseDialog.textContent.includes('发布 GitHub Release'), 'release modal title shown');
  ok(releaseDialog.querySelector('button[type="submit"]').disabled, 'release modal requires a tag');
  setInputValue(document.querySelector('#github-release-tag'), 'v1.4.0');
  await waitFor(() => !releaseDialog.querySelector('button[type="submit"]').disabled, 2000, 'valid tag enables publishing');
  setInputValue(document.querySelector('#github-release-title'), 'Gitrail 1.4.0');
  setInputValue(document.querySelector('#github-release-notes'), '发布 Release 产物并支持账号授权。');
  setInputValue(document.querySelector('#github-release-target'), 'main');
  document.querySelector('#github-release-prerelease').click();
  await waitFor(() => document.querySelector('#github-release-prerelease').checked, 2000, 'prerelease toggle works');
  const releaseFileInput = document.querySelector('#github-release-files');
  const zipFile = new window.File(['zip-bytes'], 'Gitrail-1.4.0-win-x64.zip', { type: 'application/zip' });
  const sumsFile = new window.File(['checksum-bytes'], 'SHA256SUMS.txt', { type: 'text/plain' });
  Object.defineProperty(releaseFileInput, 'files', { value: [zipFile, sumsFile], configurable: true });
  releaseFileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => document.querySelectorAll('.github-release-file').length === 2, 3000, 'selected release files listed');
  ok(document.querySelector('.github-release-files').textContent.includes('Gitrail-1.4.0-win-x64.zip'), 'selected file name is shown');
  ok(document.querySelector('.github-release-files').textContent.includes('B'), 'selected file size is formatted');
  releaseDialog.querySelector('button[type="submit"]').click();
  await waitFor(() => calls.releases.length === 1, 8000, 'release creation requested');
  await waitFor(() => calls.assets.length === 2, 8000, 'both release assets uploaded');
  await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'release modal closes after upload');
  await waitFor(() => Array.from(document.querySelectorAll('.github-row--release')).some((row) => row.textContent.includes('Gitrail 1.4.0')), 12000, 'new release rendered');
  equal(calls.releases[0].tagName, 'v1.4.0', 'release tag is sent');
  equal(calls.releases[0].name, 'Gitrail 1.4.0', 'release title is sent');
  equal(calls.releases[0].body, '发布 Release 产物并支持账号授权。', 'release notes are sent');
  equal(calls.releases[0].prerelease, true, 'prerelease flag is sent');
  equal(calls.releases[0].draft, false, 'draft flag defaults to false');
  equal(calls.releases[0].targetCommitish, 'main', 'target commitish is sent');
  ok(calls.releases[0].path, 'release request includes repo path');
  equal(calls.assets[0].releaseId, 8801, 'asset upload targets the created release');
  equal(calls.assets[0].name, 'Gitrail-1.4.0-win-x64.zip', 'first asset name is sent');
  equal(calls.assets[1].name, 'SHA256SUMS.txt', 'second asset name is sent');
  ok(calls.assets[0].path, 'asset upload includes repo path');
  ok(document.body.textContent.includes('已上传 2 个 Release 产物到 Gitrail 1.4.0'), 'release upload success toast shown');
  const newReleaseRow = Array.from(document.querySelectorAll('.github-row--release')).find((row) => row.textContent.includes('Gitrail 1.4.0'));
  ok(newReleaseRow && newReleaseRow.querySelectorAll('.github-release__asset').length === 2, 'new release shows asset links');
  ok(newReleaseRow.textContent.includes('SHA256SUMS.txt'), 'new release lists asset names');
  console.log('Release creation with artifacts flow passed');

  // 向已有 Release 追加产物
  const uploadTrigger = newReleaseRow.querySelector('.github-release__upload');
  ok(uploadTrigger, 'existing release offers add-assets action');
  uploadTrigger.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .github-release-form')) && !document.querySelector('#github-release-tag'), 4000, 'add-assets modal opens');
  releaseDialog = document.querySelector('dialog[open]');
  ok(releaseDialog.textContent.includes('向 Release 添加产物'), 'add-assets modal title shown');
  ok(releaseDialog.textContent.includes('Gitrail 1.4.0'), 'add-assets modal names the release');
  const extraInput = document.querySelector('#github-release-files');
  const extraFile = new window.File(['extra'], 'RELEASE-NOTES.txt', { type: 'text/plain' });
  Object.defineProperty(extraInput, 'files', { value: [extraFile], configurable: true });
  extraInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => document.querySelectorAll('.github-release-file').length === 1, 2000, 'extra asset listed');
  releaseDialog.querySelector('button[type="submit"]').click();
  await waitFor(() => calls.assets.length === 3, 8000, 'extra asset uploaded to existing release');
  await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'add-assets modal closes');
  await waitFor(() => {
    const row = Array.from(document.querySelectorAll('.github-row--release')).find((item) => item.textContent.includes('Gitrail 1.4.0'));
    return Boolean(row && row.querySelectorAll('.github-release__asset').length === 3);
  }, 12000, 'extra asset appears after reload');
  equal(calls.assets[2].releaseId, 8801, 'add-assets reuses existing release id');
  equal(calls.assets[2].name, 'RELEASE-NOTES.txt');
  equal(calls.releases.length, 1, 'adding assets does not create another release');
  console.log('Add assets to existing release flow passed');

  // 上传失败提示与重试
  assetUploadMode = 'error';
  const failingRow = Array.from(document.querySelectorAll('.github-row--release')).find((row) => row.textContent.includes('Gitrail 1.4.0'));
  failingRow.querySelector('.github-release__upload').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .github-release-form')), 4000, 'add-assets modal reopens');
  releaseDialog = document.querySelector('dialog[open]');
  const failInput = document.querySelector('#github-release-files');
  const failFile = new window.File(['dup'], 'Gitrail-1.4.0-win-x64.zip', { type: 'application/zip' });
  Object.defineProperty(failInput, 'files', { value: [failFile], configurable: true });
  failInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => document.querySelectorAll('.github-release-file').length === 1, 2000, 'duplicate asset listed');
  releaseDialog.querySelector('button[type="submit"]').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .form-error')), 8000, 'asset upload error shown');
  ok(document.querySelector('dialog[open] .form-error').textContent.includes('同名附件'), 'duplicate asset error is shown in the modal');
  ok(!document.querySelector('dialog[open] button[type="submit"]').disabled, 'retry upload stays available');
  assetUploadMode = 'ok';
  byText('dialog[open] .modal__actions button', '取消').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'failed upload modal closes');
  console.log('Release asset error handling passed');

  includeReleases = false;
  byText('.page-header__actions button', '刷新').click();
  await waitFor(() => Boolean(document.querySelector('.github-releases-card .github-list-empty')), 10000, 'empty release state shown');
  ok(document.querySelector('.github-releases-card .github-list-empty').textContent.includes('还没有 GitHub 版本发布'), 'release empty state explains what will appear');
  ok(document.querySelector('.github-releases-card .github-list-empty a')?.getAttribute('href')?.endsWith('/releases/new'), 'release empty state links to GitHub release creation');
  console.log('Empty GitHub release state passed');

  // ---- GitHub 账号授权（OAuth Device Flow） ----
  byText('.github-account__actions button', '切换账号').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .github-auth-tabs')), 4000, 'auth modal with tabs opens');
  ok(document.querySelector('dialog[open] #github-token'), 'token tab remains available by default when OAuth is not configured');
  const oauthTab = byText('dialog[open] .github-auth-tab', '账号授权');
  ok(oauthTab, 'account authorization tab shown');
  oauthTab.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #github-oauth-client-id')), 3000, 'OAuth setup panel shown');
  ok(document.querySelector('dialog[open]').textContent.includes('Enable Device Flow'), 'device flow setup instructions shown');
  const scopePanel = document.querySelector('dialog[open] .github-oauth-scope');
  ok(scopePanel && scopePanel.textContent.includes('repo') && scopePanel.textContent.includes('read:user'), 'requested OAuth scopes are shown from the server payload');
  ok(scopePanel && scopePanel.textContent.includes('含私有仓库'), 'scope description matches the access Gitrail asks for');
  ok(document.querySelector('dialog[open] .github-oauth-start').disabled, 'start is disabled without a client id');
  setInputValue(document.querySelector('#github-oauth-client-id'), 'Ov23liUiTestClientId01');
  await waitFor(() => !document.querySelector('dialog[open] .github-oauth-start').disabled, 2000, 'valid client id enables authorization');
  document.querySelector('dialog[open] .github-oauth-start').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .github-oauth-code')), 5000, 'device user code shown');
  equal(document.querySelector('dialog[open] .github-oauth-code').textContent, 'WXYZ-9876', 'user code is displayed');
  equal(calls.oauthStart.length, 1, 'one device code request sent');
  equal(calls.oauthStart[0].clientId, 'Ov23liUiTestClientId01', 'client id is sent to the server');
  const oauthLink = document.querySelector('dialog[open] .github-oauth-actions a');
  ok(oauthLink.getAttribute('href').includes('login/device'), 'verification link is shown');
  ok(oauthLink.getAttribute('href').includes('WXYZ-9876'), 'complete verification link carries the user code');
  ok(document.querySelector('dialog[open] .github-oauth-status').textContent.includes('等待'), 'pending status shown');
  await waitFor(() => !document.querySelector('dialog[open]'), 20000, 'OAuth modal closes after authorization');
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('@octo-oauth'), 12000, 'oauth account shown');
  ok(document.querySelector('.github-account').textContent.includes('账号授权'), 'oauth credential source shown');
  ok(document.querySelector('.github-account').textContent.includes('不会在 GitHub 上撤销应用授权'), 'disconnect scope is explained truthfully');
  ok(calls.oauthPoll >= 2, 'device flow polled until complete');
  ok(document.body.textContent.includes('已通过 GitHub 账号授权连接：@octo-oauth'), 'oauth success toast shown');
  console.log('GitHub account OAuth device flow passed');

  byText('.github-account__actions button', '断开连接').click();
  await waitFor(() => document.querySelector('.github-account__name')?.textContent.includes('未连接 GitHub 账号'), 10000, 'oauth disconnect returns to anonymous');
  ok(calls.disconnect >= 2, 'oauth disconnect request sent');
  ok(document.body.textContent.includes('不会撤销 GitHub 上的应用授权'), 'disconnect toast says local token only');
  console.log('OAuth disconnect flow passed');


  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('GITHUB_UI_FLOW_OK checks=' + checks + ' overviewCalls=' + calls.overview);
} catch (error) {
  console.error('GITHUB UI FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1800));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
}
