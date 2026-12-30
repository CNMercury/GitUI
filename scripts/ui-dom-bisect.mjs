import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'w2-bisect');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
const realFetch = globalThis.fetch.bind(globalThis);
let BASE = process.env.UI_TEST_BASE || '';
let serverChild = null;
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, timeout = 30000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await predicate()) return;
    await sleep(60);
  }
  throw new Error('waitFor timeout: ' + label);
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}
async function ensureServer() {
  if (BASE) return;
  const port = Number(process.env.BISECT_UI_PORT) || await freePort();
  const dataDir = path.join(SANDBOX, 'server-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const logFile = path.join(SANDBOX, 'server.log');
  const fd = fs.openSync(logFile, 'w');
  serverChild = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), GITRAIL_DATA_DIR: dataDir, GITRAIL_NO_OPEN: '1' },
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  fs.closeSync(fd);
  BASE = 'http://127.0.0.1:' + port;
  await waitFor(async () => {
    if (serverChild.exitCode !== null) throw new Error('self-hosted server exited early: ' + fs.readFileSync(logFile, 'utf8'));
    try { const response = await realFetch(BASE + '/api/health'); return response.ok; } catch { return false; }
  }, 25000, 'self-hosted server /api/health');
}

let uiSessionToken = '';
async function writeToken() {
  if (uiSessionToken) return uiSessionToken;
  const response = await realFetch(BASE + '/api/bootstrap');
  if (response.ok) uiSessionToken = (await response.json()).sessionToken || '';
  return uiSessionToken;
}
async function apiGet(endpoint) {
  const response = await realFetch(BASE + '/api' + endpoint);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'API GET failed');
  return data;
}
async function apiPost(endpoint, body) {
  const token = await writeToken();
  const response = await realFetch(BASE + '/api' + endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Gitrail-Token': token } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  return { status: response.status, data };
}
async function apiPostNoAuth(endpoint, body) {
  const response = await realFetch(BASE + '/api' + endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  return { status: response.status, data };
}
function git(repo, args, allowFail = false) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (!allowFail && result.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + result.stderr);
  return allowFail ? result : result.stdout.trim();
}
function initRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'w2-ui@example.test']);
  git(repo, ['config', 'user.name', 'W2 UI Test']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
}
function writeCommit(repo, file, content, message) {
  fs.writeFileSync(path.join(repo, file), content, 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}
function makeLinearRepo(name, count = 8) {
  const repo = path.join(SANDBOX, name);
  initRepo(repo);
  const hashes = [];
  for (let i = 1; i <= count; i += 1) {
    const content = i >= 5 ? 'bug-introduced at ' + i + '\n' : 'works at ' + i + '\n';
    hashes.push(writeCommit(repo, 'state.txt', content, 'commit ' + i));
  }
  return { repo, hashes };
}
async function repoInfo(repo) { return (await apiGet('/repo?path=' + encodeURIComponent(repo))).repo; }
async function bisectState(repo) { return apiGet('/bisect?path=' + encodeURIComponent(repo)); }

let currentWindow = null;
let requestLog = [];
const pageErrors = [];
const eventSources = [];
function closeEventSources() {
  for (const source of eventSources) { try { source.closed = true; } catch { /* ignore */ } }
  eventSources.length = 0;
}
function emitRepoChanged() {
  const active = eventSources.filter((source) => !source.closed && source.url.includes('/api/events'));
  const latest = active[active.length - 1];
  if (!latest) throw new Error('no active EventSource stub');
  latest.emit('repo-changed', { at: Date.now() });
}

async function openApp(repoPath, expectedRows = 8) {
  closeEventSources();
  requestLog = [];
  const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
  const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
  const window = new Window({ url: BASE + '/#/timeline', width: 1440, height: 1000 });
  currentWindow = window;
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
  class FakeEventSource {
    constructor(url) {
      this.url = String(url);
      this.listeners = new Map();
      this.closed = false;
      eventSources.push(this);
    }
    addEventListener(type, callback) {
      const list = this.listeners.get(type) || [];
      list.push(callback);
      this.listeners.set(type, list);
    }
    removeEventListener(type, callback) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(type, list.filter((item) => item !== callback));
    }
    close() { this.closed = true; }
    emit(type, payload) {
      for (const callback of this.listeners.get(type) || []) callback({ data: JSON.stringify(payload) });
    }
  }
  window.EventSource = FakeEventSource;
  window.addEventListener('error', (event) => pageErrors.push('window.error: ' + (event.error?.stack || event.message)));
  const fetchWrapper = async (input, init) => {
    const url = typeof input === 'string' ? new URL(input, BASE).toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const tokenHeader = init?.headers ? new Headers(init.headers).get('X-Gitrail-Token') : null;
    const response = await realFetch(url, init);
    if (url.includes('/api/bisect')) {
      const pathname = new URL(url).pathname;
      requestLog.push({ pathname, method, token: tokenHeader, status: response.status });
    }
    return response;
  };
  const globals = {
    window, document: window.document, navigator: window.navigator, location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage, HTMLElement: window.HTMLElement, Element: window.Element,
    Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, InputEvent: window.InputEvent,
    CustomEvent: window.CustomEvent, FormData: window.FormData, File: window.File, Blob: window.Blob, FileReader: window.FileReader,
    DOMParser: window.DOMParser, XMLHttpRequest: window.XMLHttpRequest, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (callback) => setTimeout(() => callback(performance.now()), 0), cancelAnimationFrame: (id) => clearTimeout(id),
    matchMedia: window.matchMedia, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, Image: window.Image,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLDialogElement: window.HTMLDialogElement,
    HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment,
    NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper,
    EventSource: FakeEventSource, Headers,
  };
  for (const [key, value] of Object.entries(globals)) {
    try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch { /* ignore */ }
  }
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?w2bisect=' + Date.now() + '-' + Math.random());
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 20000, 'timeline page');
  await waitFor(() => document.querySelectorAll('.commit-row').length === expectedRows, 20000, 'timeline commit rows ' + expectedRows);
}

function byText(selector, text) {
  return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text));
}
function setNativeValue(element, value) {
  const proto = element.tagName === 'SELECT' ? currentWindow.HTMLSelectElement.prototype : currentWindow.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new currentWindow.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}
async function openBisectFromHeader() {
  byText('.page-header__actions button', '历史工具').click();
  await waitFor(() => Boolean(byText('.dropdown-menu button', '二分查找')), 3000, 'bisect in history tools');
  const button = byText('.dropdown-menu button', '二分查找');
  ok(button, 'timeline header exposes bisect button');
  ok(!button.disabled, 'bisect button is enabled');
  button.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .bisect-wizard')), 10000, 'bisect dialog opened');
}
async function waitForStartForm() {
  await waitFor(() => Boolean(document.querySelector('dialog[open] #bisect-bad-select')), 10000, 'bisect start form');
}
async function waitForRunningView() {
  await waitFor(() => Boolean(document.querySelector('dialog[open] .bisect-current')), 15000, 'bisect running view');
}
async function waitForDoneView() {
  await waitFor(() => Boolean(document.querySelector('dialog[open] .bisect-done')), 15000, 'bisect completion view');
}
async function startFromUi(badHash, goodHash) {
  const badSelect = document.querySelector('dialog[open] #bisect-bad-select');
  const goodSelect = document.querySelector('dialog[open] #bisect-good-select');
  ok(badSelect && !badSelect.disabled, 'bad selector enabled');
  ok(goodSelect && !goodSelect.disabled, 'good selector enabled');
  setNativeValue(badSelect, badHash);
  setNativeValue(goodSelect, goodHash);
  await waitFor(() => {
    const button = byText('dialog[open] .bisect-start button', '开始二分');
    return Boolean(button) && !button.disabled;
  }, 5000, 'start button enabled after both commits chosen');
  ok((document.querySelector('#bisect-bad-preview')?.textContent || '').includes(badHash.slice(0, 7)), 'bad preview shows selected short hash');
  ok((document.querySelector('#bisect-good-preview')?.textContent || '').includes(goodHash.slice(0, 7)), 'good preview shows selected short hash');
  byText('dialog[open] .bisect-start button', '开始二分').click();
  await waitForRunningView();
}
function markOnce(verdict, expectedHash) {
  const button = byText('dialog[open] .bisect-verdicts button', verdict === 'good' ? '标为 good' : verdict === 'bad' ? '标为 bad' : '跳过');
  ok(button, 'verdict button exists: ' + verdict);
  ok((button.textContent || '').includes(expectedHash.slice(0, 7)), 'verdict button names the explicit version');
  ok(!button.disabled, 'verdict button is enabled');
  button.click();
}
async function completeFromUi(repo, hashes) {
  for (let guard = 0; guard < 12; guard += 1) {
    if (document.querySelector('dialog[open] .bisect-done')) return;
    const state = await bisectState(repo);
    if (state.phase === 'completed') {
      await waitForDoneView();
      return;
    }
    const current = state.current.hash;
    const verdict = hashes.indexOf(current) >= 4 ? 'bad' : 'good';
    markOnce(verdict, current);
    await waitFor(async () => {
      const next = await bisectState(repo);
      return next.phase === 'completed' || (next.current && next.current.hash !== current);
    }, 15000, 'ui mark advances bisect');
    await waitFor(() => Boolean(document.querySelector('dialog[open] .bisect-done')) ||
      (document.querySelector('dialog[open] .bisect-current__hash code')?.textContent.trim() || '') !== current.slice(0, 7), 10000, 'ui reflects new candidate');
  }
  await waitForDoneView();
}

try {
  await ensureServer();

  console.log('1 · clean-worktree guard, explicit selection, marks, close/reopen, auto-refresh, completion & reset');
  {
    const { repo, hashes } = makeLinearRepo('flow');
    fs.appendFileSync(path.join(repo, 'state.txt'), 'local dirty change\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'scratch.tmp'), 'untracked\n', 'utf8');
    await openApp(repo, 8);
    await openBisectFromHeader();
    await waitForStartForm();
    await waitFor(() => document.querySelectorAll('#bisect-bad-select option').length >= 9, 10000, 'dirty scenario history options');
    const startDirty = byText('dialog[open] .bisect-start button', '开始二分');
    ok(startDirty && startDirty.disabled, 'start is disabled on a dirty worktree');
    const dirtyText = document.querySelector('dialog[open] .bisect-start')?.textContent || '';
    ok(dirtyText.includes('需要干净的工作区'), 'dirty worktree warning is shown');
    ok(dirtyText.includes('2 项未提交更改'), 'dirty count includes modified and untracked files');
    const badSelectDirty = document.querySelector('#bisect-bad-select');
    ok(badSelectDirty && badSelectDirty.disabled, 'commit selectors disabled while dirty');
    document.querySelector('dialog[open] .modal__close').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'dirty wizard closed');
    git(repo, ['checkout', '--', 'state.txt']);
    fs.rmSync(path.join(repo, 'scratch.tmp'));
    const refreshButton = byText('.page-header__actions button', '刷新');
    ok(refreshButton, 'timeline refresh button exists');
    refreshButton.click();
    await waitFor(async () => (await repoInfo(repo)).counts.changed === 0, 10000, 'repo cleaned and refreshed');
    await sleep(150);
    await openBisectFromHeader();
    await waitForStartForm();
    await waitFor(() => document.querySelectorAll('#bisect-bad-select option').length >= 9, 10000, 'history options loaded');
    const badSelect = document.querySelector('#bisect-bad-select');
    const goodSelect = document.querySelector('#bisect-good-select');
    ok(badSelect && !badSelect.disabled, 'bad selector enabled on clean worktree');
    eq(badSelect.value, '', 'bad selector starts empty (explicit choice required)');
    eq(goodSelect.value, '', 'good selector starts empty (explicit choice required)');
    const startEmpty = byText('dialog[open] .bisect-start button', '开始二分');
    ok(startEmpty && startEmpty.disabled, 'start disabled until both commits are explicitly selected');

    const tokenValue = await writeToken();
    const noAuth = await apiPostNoAuth('/bisect/start', { path: repo, bad: hashes[7], good: hashes[0] });
    eq(noAuth.status, 403, 'unauthenticated bisect start is rejected');
    eq(noAuth.data.code, 'SESSION_TOKEN_INVALID', 'session token middleware protects bisect writes');
    const missingGood = await apiPost('/bisect/start', { path: repo, bad: hashes[7] });
    eq(missingGood.status, 400, 'missing good is rejected');
    eq(missingGood.data.code, 'BISECT_GOOD_REQUIRED', 'missing good error code');
    const missingBoth = await apiPost('/bisect/start', { path: repo });
    eq(missingBoth.status, 400, 'missing both commits is rejected');
    eq(missingBoth.data.code, 'BISECT_BAD_REQUIRED', 'missing bad error code');
    eq((await bisectState(repo)).phase, 'idle', 'rejected starts do not begin bisect');
    eq(fs.existsSync(path.join(repo, '.git', 'BISECT_LOG')), false, 'rejected starts write no git bisect state');

    setNativeValue(badSelect, hashes[7]);
    setNativeValue(goodSelect, hashes[0]);
    await waitFor(() => (document.querySelector('#bisect-bad-preview')?.textContent || '').includes('commit 8'), 3000, 'bad preview shows selected subject');
    await waitFor(() => (document.querySelector('#bisect-good-preview')?.textContent || '').includes('commit 1'), 3000, 'good preview shows selected subject');
    const startButton = byText('dialog[open] .bisect-start button', '开始二分');
    ok(startButton && !startButton.disabled, 'start enabled after explicit selections');
    startButton.click();
    await waitForRunningView();

    let state = await bisectState(repo);
    eq(state.active, true, 'UI start activates bisect');
    eq(state.originalHead, hashes[7], 'UI start saved original HEAD');
    eq(state.originalBranch, 'main', 'UI start saved original branch');
    eq(state.remaining, 3, 'running state exposes remaining estimate');
    eq(state.estimatedSteps, 2, 'running state exposes step estimate');
    const currentShort = state.current.short;
    ok((document.querySelector('dialog[open] .bisect-current__hash')?.textContent || '').includes(currentShort), 'current candidate card shows explicit short hash');
    const runningText = document.querySelector('dialog[open] .bisect-running')?.textContent || '';
    ok(runningText.includes('原分支 main'), 'running view shows saved original branch');
    ok(runningText.includes('开始前已保存'), 'running view states original HEAD/branch were saved');
    ok(runningText.includes('候选') && runningText.includes('预计'), 'running view shows remaining candidate and step estimate');
    const verdictButtons = Array.from(document.querySelectorAll('dialog[open] .bisect-verdicts button'));
    eq(verdictButtons.length, 3, 'three verdict buttons are offered');
    ok(verdictButtons.every((button) => (button.textContent || '').includes(currentShort)), 'every verdict button names the version being marked');
    ok(verdictButtons[0].textContent.includes('good') && verdictButtons[1].textContent.includes('bad') && verdictButtons[2].textContent.includes('跳过'), 'verdict buttons cover good / bad / skip');

    const savedFile = path.join(repo, '.git', 'gitrail-bisect', 'state.json');
    ok(fs.existsSync(savedFile), 'state.json is saved at start');
    const saved = JSON.parse(fs.readFileSync(savedFile, 'utf8'));
    eq(saved.originalHead, hashes[7], 'state.json stores original HEAD');
    eq(saved.originalBranch, 'main', 'state.json stores original branch');
    eq(git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true).status, 1, 'HEAD is detached during bisect');
    await waitFor(() => Boolean(document.querySelector('.op-banner.bisect-banner')), 10000, 'bisect operation banner');
    const bannerText = document.querySelector('.op-banner.bisect-banner')?.textContent || '';
    ok(bannerText.includes('二分查找进行中'), 'operation banner shows bisect running');
    ok(bannerText.includes('继续二分'), 'operation banner offers continue');
    ok(bannerText.includes('候选') || bannerText.includes('最后一个'), 'operation banner shows remaining estimate');
    const startedReq = requestLog.find((item) => item.pathname === '/api/bisect/start' && item.method === 'POST');
    ok(startedReq && startedReq.status === 200, 'UI start posted to bisect API');
    eq(startedReq.token, tokenValue, 'UI start request carries X-Gitrail-Token');

    const beforeWrong = await bisectState(repo);
    const wrongRev = await apiPost('/bisect/mark', { path: repo, verdict: 'good', rev: hashes[0] });
    eq(wrongRev.status, 409, 'mismatched explicit revision is rejected');
    eq(wrongRev.data.code, 'BISECT_REV_MISMATCH', 'mismatch error code');
    const noRev = await apiPost('/bisect/mark', { path: repo, verdict: 'good' });
    eq(noRev.status, 400, 'mark without explicit revision is rejected');
    eq(noRev.data.code, 'BISECT_REV_REQUIRED', 'missing revision error code');
    const afterWrong = await bisectState(repo);
    eq(afterWrong.current.hash, beforeWrong.current.hash, 'rejected marks keep the candidate');
    eq(afterWrong.decisions, beforeWrong.decisions, 'rejected marks keep decision count');

    const firstHash = state.current.hash;
    const firstVerdict = hashes.indexOf(firstHash) >= 4 ? 'bad' : 'good';
    markOnce(firstVerdict, firstHash);
    await waitFor(() => {
      const hashEl = document.querySelector('dialog[open] .bisect-current__hash code');
      return Boolean(hashEl) && hashEl.textContent.trim() !== firstHash.slice(0, 7);
    }, 15000, 'first mark moves to next candidate');
    state = await bisectState(repo);
    eq(state.active, true, 'first mark leaves bisect running with 8 commits');
    eq(state.decisions, 1, 'first mark is counted');
    const firstMarkReq = requestLog.filter((item) => item.pathname === '/api/bisect/mark' && item.method === 'POST').pop();
    ok(firstMarkReq && firstMarkReq.status === 200 && firstMarkReq.token === tokenValue, 'UI mark request carries X-Gitrail-Token');

    document.querySelector('dialog[open] .modal__close').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'wizard closed mid-progress');
    state = await bisectState(repo);
    eq(state.active, true, 'closing wizard keeps bisect active');
    eq((await repoInfo(repo)).operation?.type, 'bisect', 'closing wizard keeps operation state');
    ok(byText('.op-banner__actions button', '继续二分'), 'banner offers continue after closing wizard');
    byText('.op-banner__actions button', '继续二分').click();
    await waitForRunningView();
    eq(document.querySelector('dialog[open] .bisect-current__hash code')?.textContent.trim(), state.current.short, 'reopened wizard resumes the same candidate');

    const externalBefore = await bisectState(repo);
    const externalVerdict = hashes.indexOf(externalBefore.current.hash) >= 4 ? 'bad' : 'good';
    const externalMark = await apiPost('/bisect/mark', { path: repo, verdict: externalVerdict, rev: externalBefore.current.hash });
    eq(externalMark.status, 200, 'out-of-band mark through the API succeeds');
    const externalAfter = externalMark.data.state;
    ok(externalAfter.phase !== 'completed', 'second mark keeps a running bisect for auto-refresh');
    emitRepoChanged();
    await waitFor(() => (document.querySelector('dialog[open] .bisect-current__hash code')?.textContent.trim() || '') === externalAfter.current.short, 15000, 'repo-changed SSE refreshes open wizard state');
    const refreshedButtons = Array.from(document.querySelectorAll('dialog[open] .bisect-verdicts button'));
    ok(refreshedButtons.every((button) => (button.textContent || '').includes(externalAfter.current.short)), 'refreshed verdict buttons reference the newly checked-out version');
    eq((await bisectState(repo)).decisions, 2, 'auto-refresh reflects the external decision');
    ok((document.querySelector('dialog[open] .bisect-estimate')?.textContent || '').includes('最后一个待测版本'), 'last-candidate estimate is shown after the external mark');

    await completeFromUi(repo, hashes);
    await waitForDoneView();
    const doneText = document.querySelector('dialog[open] .bisect-done')?.textContent || '';
    ok(doneText.includes('已找到首个坏提交'), 'completion view announces the first bad commit');
    ok(doneText.includes(hashes[4].slice(0, 7)), 'completion view shows first bad short hash');
    ok(doneText.includes('commit 5'), 'completion view shows first bad subject');
    ok(Boolean(byText('dialog[open] .bisect-first-bad button', '在时间线中查看')), 'completion view has a timeline entry for the first bad commit');
    const logButton = byText('dialog[open] .bisect-log-toggle', '查看二分日志');
    ok(logButton, 'completion view has a bisect log entry');
    logButton.click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .bisect-log')), 5000, 'bisect log opened');
    const logText = document.querySelector('dialog[open] .bisect-log')?.textContent || '';
    ok(logText.includes('# first bad commit: [' + hashes[4] + ']'), 'log entry contains the first bad commit line');
    ok(logText.includes('git bisect good') || logText.includes('git bisect bad'), 'log entry contains step commands');
    const completedState = await bisectState(repo);
    eq(completedState.phase, 'completed', 'server state is completed');
    eq(completedState.active, true, 'bisect remains active until reset');
    eq(completedState.result.firstBad.hash, hashes[4], 'server result is commit 5');
    eq((await repoInfo(repo)).operation?.type, 'bisect', 'operation state remains before reset');

    const resetButton = byText('dialog[open] .bisect-done .modal__actions button', '结束并恢复原分支');
    ok(resetButton && !resetButton.disabled, 'completion view offers end + restore');
    resetButton.click();
    await waitFor(async () => (await bisectState(repo)).active === false, 20000, 'reset finishes');
    await waitFor(() => (document.querySelector('dialog[open] .bisect-done')?.textContent || '').includes('已恢复'), 10000, 'completion view shows restored state');
    const restoredText = document.querySelector('dialog[open] .bisect-done')?.textContent || '';
    ok(restoredText.includes('原分支 main'), 'restored completion view shows original branch');
    ok(restoredText.includes(hashes[4].slice(0, 7)), 'result remains visible after reset');
    ok(restoredText.includes('commit 5'), 'first bad subject remains visible after reset');
    ok(Boolean(document.querySelector('dialog[open] .bisect-log')), 'log stays visible after reset');
    const afterReset = await bisectState(repo);
    eq(afterReset.phase, 'completed', 'completed record survives reset');
    eq(afterReset.restored, true, 'restored flag is set');
    eq(afterReset.result.firstBad.hash, hashes[4], 'result persists after reset');
    eq(git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']), 'main', 'reset restores original branch in git');
    eq(git(repo, ['rev-parse', 'HEAD']), hashes[7], 'reset restores original HEAD in git');
    eq((await repoInfo(repo)).operation, null, 'operation is cleared after reset');
    await waitFor(() => !document.querySelector('.op-banner.bisect-banner'), 10000, 'bisect banner gone after reset');
    const resetReq = requestLog.find((item) => item.pathname === '/api/bisect/reset' && item.method === 'POST');
    ok(resetReq && resetReq.status === 200 && resetReq.token === tokenValue, 'UI reset carries X-Gitrail-Token');
    const newRunButton = byText('dialog[open] .bisect-done .modal__actions button', '开始新的二分');
    ok(newRunButton, 'completion view offers starting a new bisect');
    newRunButton.click();
    await waitForStartForm();
    eq(document.querySelector('#bisect-bad-select').value, '', 'new run clears bad selection');
    eq(document.querySelector('#bisect-good-select').value, '', 'new run clears good selection');
    document.querySelector('dialog[open] .modal__close').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'wizard closed after new run form');
    const uiPosts = requestLog.filter((item) => item.method === 'POST' && item.pathname.startsWith('/api/bisect/'));
    ok(uiPosts.length >= 4, 'UI issued start, mark and reset writes');
    ok(uiPosts.every((item) => item.token === tokenValue), 'every UI bisect write carries X-Gitrail-Token');
    ok(requestLog.filter((item) => item.method === 'GET' && item.pathname === '/api/bisect').length >= 2, 'wizard refreshes state via GET');
    await apiPost('/repos/forget', { path: repo });
    console.log('  flow scenario passed, checks=' + checks);
  }

  console.log('2 · external bisect: continue, dirty reset preserves state, retry restores branch');
  {
    const { repo, hashes } = makeLinearRepo('external');
    git(repo, ['bisect', 'start', hashes[7], hashes[0]]);
    const externalHead = git(repo, ['rev-parse', 'HEAD']);
    await openApp(repo, 8);
    await waitFor(() => Boolean(document.querySelector('.op-banner.bisect-banner')), 10000, 'external bisect banner');
    await waitFor(() => {
      const text = document.querySelector('.op-banner.bisect-banner')?.textContent || '';
      return text.includes('候选') || text.includes('最后一个');
    }, 10000, 'banner shows remaining estimate');
    byText('.page-header__actions button', '历史工具').click();
    await waitFor(() => Boolean(byText('.dropdown-menu button', '二分查找')), 3000, 'bisect in history tools');
    const headerButton = byText('.dropdown-menu button', '二分查找');
    ok(headerButton && !headerButton.disabled, 'header bisect entry is enabled during external bisect');
    headerButton.click();
    await waitForRunningView();
    let state = await bisectState(repo);
    eq(state.active, true, 'external bisect is active');
    eq(state.startedByGitrail, false, 'external bisect is reported as external');
    eq(state.originalBranch, 'main', 'external bisect original branch detected');
    eq(state.originalHead, hashes[7], 'external bisect original HEAD detected');
    const runningText = document.querySelector('dialog[open] .bisect-running')?.textContent || '';
    ok(runningText.includes('检测到外部启动的二分'), 'wizard marks externally started bisect');
    ok(runningText.includes('原分支 main'), 'wizard shows original branch');
    eq(document.querySelector('dialog[open] .bisect-current__hash code')?.textContent.trim(), externalHead.slice(0, 7), 'wizard shows externally checked-out candidate');

    fs.appendFileSync(path.join(repo, 'state.txt'), 'dirty local edit\n', 'utf8');
    emitRepoChanged();
    await waitFor(() => (document.querySelector('dialog[open] .bisect-running > .inline-warning')?.textContent || '').includes('工作区有'), 15000, 'dirty workspace warning via auto-refresh');
    const disabledVerdicts = Array.from(document.querySelectorAll('dialog[open] .bisect-verdicts button'));
    ok(disabledVerdicts.length === 3 && disabledVerdicts.every((button) => button.disabled), 'verdict buttons disabled on dirty worktree');
    byText('dialog[open] .bisect-running__actions button', '结束并恢复原分支').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .bisect-reset-confirm')), 5000, 'reset confirmation shown');
    const confirmButton1 = byText('dialog[open] .bisect-reset-confirm__actions button', '确认结束并恢复');
    ok(confirmButton1 && !confirmButton1.disabled, 'reset confirmation button exists');
    confirmButton1.click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .form-error')), 15000, 'blocked reset error shown');
    const errorText = document.querySelector('dialog[open] .form-error')?.textContent || '';
    ok(errorText.includes('无法结束二分查找并恢复原分支') || errorText.includes('二分状态已完整保留'), 'blocked reset explains state is preserved');
    state = await bisectState(repo);
    eq(state.active, true, 'blocked reset keeps bisect active');
    eq(state.originalHead, hashes[7], 'blocked reset keeps original HEAD metadata');
    eq(git(repo, ['rev-parse', 'HEAD']), externalHead, 'blocked reset keeps HEAD at the candidate');
    ok(fs.existsSync(path.join(repo, '.git', 'BISECT_LOG')), 'blocked reset keeps BISECT_LOG');
    ok(Boolean(document.querySelector('dialog[open] .bisect-current')), 'wizard still shows running state after blocked reset');

    git(repo, ['checkout', '--', 'state.txt']);
    emitRepoChanged();
    await waitFor(async () => (await bisectState(repo)).workspace.clean && !(document.querySelector('dialog[open] .bisect-running > .inline-warning')?.textContent || '').includes('工作区有'), 15000, 'dirty warning cleared via auto-refresh');
    const confirmButton2 = byText('dialog[open] .bisect-reset-confirm__actions button', '确认结束并恢复');
    ok(confirmButton2 && !confirmButton2.disabled, 'retry confirmation is available');
    confirmButton2.click();
    await waitFor(async () => (await bisectState(repo)).active === false, 20000, 'external reset finishes');
    await waitForStartForm();
    await waitFor(() => !document.querySelector('.op-banner.bisect-banner'), 10000, 'banner gone after external reset');
    state = await bisectState(repo);
    eq(state.active, false, 'external bisect is inactive after retry');
    eq(state.restored, true, 'external bisect records restoration');
    eq(git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']), 'main', 'external reset restores main');
    eq(git(repo, ['rev-parse', 'HEAD']), hashes[7], 'external reset restores original HEAD');
    eq((await repoInfo(repo)).operation, null, 'operation is cleared after external reset');
    ok((document.querySelector('dialog[open] .bisect-start')?.textContent || '').includes('已恢复'), 'start view acknowledges restored original branch');
    document.querySelector('dialog[open] .modal__close').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'external wizard closed');
    await apiPost('/repos/forget', { path: repo });
    console.log('  external & dirty reset scenario passed, checks=' + checks);
  }

  console.log('3 · skip verdict through the wizard');
  {
    const { repo, hashes } = makeLinearRepo('skip-ui');
    await openApp(repo, 8);
    await openBisectFromHeader();
    await waitForStartForm();
    await waitFor(() => document.querySelectorAll('#bisect-bad-select option').length >= 9, 10000, 'skip scenario history options');
    await startFromUi(hashes[7], hashes[0]);
    let state = await bisectState(repo);
    const skippedHash = state.current.hash;
    markOnce('skip', skippedHash);
    await waitFor(async () => {
      const next = await bisectState(repo);
      return next.decisions === 1 && (next.phase === 'completed' || (next.current && next.current.hash !== skippedHash));
    }, 15000, 'skip moves candidate');
    await waitFor(() => (document.querySelector('dialog[open] .bisect-current__hash code')?.textContent.trim() || '') !== skippedHash.slice(0, 7), 10000, 'UI shows candidate after skip');
    state = await bisectState(repo);
    eq(state.decisions, 1, 'skip is counted as one decision');
    ok(state.log.includes('# skip: [' + skippedHash + ']'), 'skip is logged by the server');
    ok(state.log.includes('git bisect skip ' + skippedHash), 'skip command is logged');
    ok(document.querySelector('dialog[open] .bisect-log-block') !== null, 'log toggle is available while running');
    byText('dialog[open] .bisect-running__actions button', '结束并恢复原分支').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .bisect-reset-confirm')), 5000, 'skip scenario reset confirmation');
    byText('dialog[open] .bisect-reset-confirm__actions button', '确认结束并恢复').click();
    await waitFor(async () => (await bisectState(repo)).active === false, 20000, 'skip scenario reset finishes');
    await waitForStartForm();
    eq(git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']), 'main', 'skip scenario reset restores main');
    eq(git(repo, ['rev-parse', 'HEAD']), hashes[7], 'skip scenario reset restores original HEAD');
    document.querySelector('dialog[open] .modal__close').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'skip scenario wizard closed');
    await apiPost('/repos/forget', { path: repo });
    console.log('  skip scenario passed, checks=' + checks);
  }

  eq(pageErrors.length, 0, 'no captured page errors: ' + pageErrors.slice(0, 4).join(' | '));
  console.log('BISECT UI CHECKS PASSED: ' + checks);
} catch (error) {
  console.error('UI BISECT FLOW ERROR', error.stack || error);
  if (currentWindow) console.error('BODY', currentWindow.document.body.textContent.replace(/\s+/g, ' ').slice(0, 3000));
  console.error('CAPTURED ERRORS', pageErrors.slice(0, 8));
  process.exitCode = 1;
} finally {
  if (serverChild) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      serverChild.once('exit', finish);
      try { serverChild.kill(); } catch { finish(); }
      setTimeout(finish, 3000);
    });
  }
}
