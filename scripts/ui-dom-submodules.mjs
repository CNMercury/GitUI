import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-a2-ui-'));
const emptyGlobal = path.join(SANDBOX, 'empty.gitconfig');
fs.writeFileSync(emptyGlobal, '');
const testEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: '1' };
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeout = 25000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await predicate()) return; } catch { /* DOM may be mid-render */ }
    await sleep(80);
  }
  throw new Error('waitFor timeout: ' + label);
}
function git(cwd, args, env = {}) {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'core.hooksPath=' + path.join(SANDBOX, 'no-hooks'), ...args], {
    cwd, encoding: 'utf8', env: { ...testEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
}
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'A2 UI']);
  git(dir, ['config', 'user.email', 'a2-ui@example.invalid']);
  return dir;
}
function commitAll(dir, message) { git(dir, ['add', '-A']); git(dir, ['commit', '-m', message]); }
function fileUrl(target) { return pathToFileURL(target).href; }
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}

let serverChild = null;
let BASE = process.env.UI_TEST_BASE || '';
async function ensureServer() {
  if (BASE) return;
  const port = await freePort();
  const dataDir = path.join(SANDBOX, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { ...testEnv, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '' };
  delete env.GITRAIL_GIT_BRIDGE_DIR; delete env.GITHUB_TOKEN; delete env.GH_TOKEN; delete env.GITHUB_OAUTH_CLIENT_ID;
  serverChild = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let logs = '';
  serverChild.stdout.on('data', (chunk) => { logs += String(chunk); });
  serverChild.stderr.on('data', (chunk) => { logs += String(chunk); });
  BASE = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try { if ((await fetch(BASE + '/api/health')).ok) return; } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('UI test server did not become healthy: ' + logs);
}
async function stopServer() {
  if (!serverChild) return;
  const child = serverChild; serverChild = null;
  if (child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill();
  });
}

let fakeEventSources = [];
let windowRef = null;
const capturedErrors = [];
try {
  // Fixtures: two local submodule remotes, a parent repository, and a fresh clone.
  const alphaOrigin = initRepo(path.join(SANDBOX, 'alpha-origin'));
  fs.writeFileSync(path.join(alphaOrigin, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(alphaOrigin, 'b.txt'), 'bee\n');
  commitAll(alphaOrigin, 'alpha c1');
  const betaOrigin = initRepo(path.join(SANDBOX, 'beta-origin'));
  fs.writeFileSync(path.join(betaOrigin, 'a.txt'), 'beta one\n');
  commitAll(betaOrigin, 'beta c1');
  const betaUrl = fileUrl(betaOrigin);
  const parent = initRepo(path.join(SANDBOX, 'parent'));
  fs.writeFileSync(path.join(parent, 'root.txt'), 'root\n');
  commitAll(parent, 'root');
  git(parent, ['submodule', 'add', fileUrl(alphaOrigin), 'libs/alpha']);
  git(parent, ['submodule', 'add', betaUrl, 'libs/beta']);
  commitAll(parent, 'add submodules');
  const repoPath = path.join(SANDBOX, 'repo');
  git(SANDBOX, ['clone', parent, repoPath]);
  git(repoPath, ['config', 'user.name', 'A2 UI']);
  git(repoPath, ['config', 'user.email', 'a2-ui@example.invalid']);
  const gitmodulesPath = path.join(repoPath, '.gitmodules');

  await ensureServer();
  const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
  const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
  const window = new Window({ url: BASE + '/#/submodules', width: 1440, height: 1000 });
  windowRef = window;
  window.document.body.innerHTML = '<div id="root"></div>';
  window.document.documentElement.dataset.theme = 'light';
  window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  window.scrollTo = () => {};
  if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
  if (window.HTMLDialogElement) { window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; }
  window.localStorage.setItem('gitrail.lastRepo', repoPath);
  window.localStorage.setItem('gitrail.theme', 'light');

  const realFetch = globalThis.fetch.bind(globalThis);
  const fetchWrapper = (input, init) => {
    const raw = typeof input === 'string' ? input : input.url;
    return realFetch(new URL(raw, BASE).toString(), init);
  };
  class FakeEventSource {
    constructor(url) { this.url = url; this.listeners = new Map(); this.closed = false; this.controller = new AbortController(); fakeEventSources.push(this); void this.connect(); }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    close() { this.closed = true; try { this.controller.abort(); } catch { /* ignore */ } }
    dispatch(type, event) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
    async connect() {
      try {
        const response = await realFetch(new URL(this.url, BASE).toString(), { signal: this.controller.signal });
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
        while (true) {
          const { value, done } = await reader.read(); if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, index); buffer = buffer.slice(index + 2);
            let event = 'message'; let data = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (data !== '') this.dispatch(event, { data });
          }
        }
      } catch { if (!this.closed) this.dispatch('error', {}); }
    }
  }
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
    EventSource: FakeEventSource,
  };
  for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch { /* ignore */ } }
  window.EventSource = FakeEventSource;
  globalThis.EventSource = FakeEventSource;
  window.addEventListener('error', (event) => capturedErrors.push('window.error: ' + (event.error?.stack || event.message)));
  process.on('unhandledRejection', (reason) => capturedErrors.push('unhandledRejection: ' + (reason?.stack || reason)));

  const card = (name) => document.querySelector('.submodule-card[data-submodule="' + name + '"]');
  const actionBtn = (name, action) => card(name)?.querySelector('button[data-action="' + action + '"]');
  const refreshButton = () => Array.from(document.querySelectorAll('.page-header__actions button')).find((button) => button.textContent.includes('刷新'));
  const clickRefresh = async () => { const button = refreshButton(); ok(button, 'refresh button exists'); button.click(); await sleep(120); };

  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.submodules-page')), 30000, 'submodules page loaded');
  await waitFor(() => document.querySelectorAll('.submodule-card').length === 2, 30000, 'two submodule cards rendered');
  console.log('submodules page rendered with 2 uninitialized entries');

  // 1 · Initial render: both uninitialized, non-recursive default, config visible.
  equal(card('libs/alpha').textContent.includes('未初始化'), true, 'alpha starts uninitialized');
  equal(card('libs/beta').textContent.includes('未初始化'), true, 'beta starts uninitialized');
  equal(card('libs/alpha').textContent.includes('尚未初始化'), true, 'uninitialized explanation is shown');
  equal(actionBtn('libs/alpha', 'init').disabled, false, 'init enabled for uninitialized submodule');
  equal(actionBtn('libs/alpha', 'update').disabled, true, 'update disabled before init');
  ok(actionBtn('libs/alpha', 'update').title.includes('尚未初始化'), 'disabled update explains init is required: ' + actionBtn('libs/alpha', 'update').title);
  equal(actionBtn('libs/alpha', 'sync').disabled, true, 'sync disabled before init');
  const recursiveBox = document.querySelector('.submodule-recursive input');
  ok(recursiveBox, 'recursion checkbox exists');
  equal(recursiveBox.checked, false, 'recursion is unchecked by default');
  ok(document.querySelector('.submodule-config__code').textContent.includes('[submodule "libs/alpha"]'), '.gitmodules content is shown');
  equal(document.querySelectorAll('.submodule-summary .submodule-stat').length, 8, 'summary chips rendered');

  // 2 · Explicit init moves alpha to pending; beta stays untouched.
  actionBtn('libs/alpha', 'init').click();
  await waitFor(() => card('libs/alpha')?.textContent.includes('已初始化 · 待检出') && actionBtn('libs/alpha', 'update')?.disabled === false, 30000, 'alpha pending after init with update enabled');
  equal(actionBtn('libs/alpha', 'update').disabled, false, 'update enabled after init');
  equal(actionBtn('libs/alpha', 'init').disabled, true, 'init disabled once registered');
  equal(card('libs/beta').textContent.includes('未初始化'), true, 'beta remains uninitialized');
  equal(fs.existsSync(path.join(repoPath, 'libs/alpha', '.git')), false, 'init did not check out alpha');
  ok(document.body.textContent.includes('已初始化 libs/alpha'), 'init toast shown');

  // 3 · Explicit update checks out the recorded commit (not remote tip).
  actionBtn('libs/alpha', 'update').click();
  await waitFor(() => card('libs/alpha')?.textContent.includes('已就绪') && actionBtn('libs/alpha', 'update')?.disabled === false, 40000, 'alpha ready after update');
  equal(fs.readFileSync(path.join(repoPath, 'libs/alpha/a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\n', 'alpha worktree checked out (line-ending tolerant)');
  equal(card('libs/alpha').textContent.includes('已就绪'), true, 'alpha state pill is ready');
  equal(card('libs/beta').textContent.includes('未初始化'), true, 'beta untouched by alpha update');
  ok(document.body.textContent.includes('已更新子模块 libs/alpha'), 'update toast shown');

  // 4 · Local modification is explained and blocks update; removal warns and can be cancelled.
  fs.writeFileSync(path.join(repoPath, 'libs/alpha/a.txt'), 'dirty local\n');
  await clickRefresh();
  await waitFor(() => card('libs/alpha')?.textContent.includes('本地修改'), 25000, 'dirty alpha observed');
  ok(card('libs/alpha').textContent.includes('不会覆盖或丢弃'), 'dirty explanation shown');
  ok(card('libs/alpha').textContent.includes('a.txt'), 'dirty file listed');
  equal(actionBtn('libs/alpha', 'update').disabled, true, 'dirty alpha blocks update');
  ok(actionBtn('libs/alpha', 'update').title.includes('本地修改'), 'disabled update explains local changes: ' + actionBtn('libs/alpha', 'update').title);
  equal(actionBtn('libs/alpha', 'remove').disabled, false, 'remove stays available for dirty alpha with confirmation');
  actionBtn('libs/alpha', 'remove').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 8000, 'remove confirm dialog opens');
  const dialog = document.querySelector('dialog[open]');
  ok(dialog.textContent.includes('强制移除'), 'dirty removal dialog warns about force');
  ok(dialog.textContent.includes('a.txt'), 'dirty removal dialog lists local file');
  const cancel = Array.from(dialog.querySelectorAll('.modal__actions button')).find((button) => button.textContent.includes('取消'));
  ok(cancel, 'cancel button exists'); cancel.click();
  await waitFor(() => !document.querySelector('dialog[open]'), 8000, 'cancel closes dialog');
  ok(fs.existsSync(path.join(repoPath, 'libs/alpha/a.txt')), 'cancelled removal kept submodule worktree');

  // 5 · Force removal discards the dirty worktree only after explicit confirmation.
  actionBtn('libs/alpha', 'remove').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 8000, 'remove confirm dialog reopens');
  const confirmButton = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => button.textContent.includes('强制移除'));
  ok(confirmButton, 'force remove confirm button exists'); confirmButton.click();
  await waitFor(() => !card('libs/alpha'), 30000, 'alpha card removed after force remove');
  await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'dialog closes after removal');
  equal(fs.existsSync(path.join(repoPath, 'libs/alpha')), false, 'alpha worktree removed');
  ok(git(repoPath, ['status', '--porcelain']).includes('D  libs/alpha'), 'alpha deletion staged');
  ok(document.body.textContent.includes('已移除子模块 libs/alpha'), 'remove toast shown');
  await waitFor(() => document.querySelectorAll('.submodule-card').length === 1, 15000, 'one card remains');

  // 6 · Beta: network failure is surfaced with preserved scene, then sync + retry succeeds.
  fs.writeFileSync(path.join(betaOrigin, 'a.txt'), 'beta two\n');
  commitAll(betaOrigin, 'beta c2');
  const betaSha2 = git(betaOrigin, ['rev-parse', 'HEAD']).trim();
  git(repoPath, ['update-index', '--cacheinfo', '160000,' + betaSha2 + ',libs/beta']);
  git(repoPath, ['config', '-f', '.gitmodules', 'submodule.libs/beta.url', 'http://127.0.0.1:1/missing.git']);
  await clickRefresh();
  await waitFor(() => actionBtn('libs/beta', 'init').disabled === false, 20000, 'beta init available with broken url');
  actionBtn('libs/beta', 'init').click();
  await waitFor(() => card('libs/beta')?.textContent.includes('已初始化 · 待检出') && actionBtn('libs/beta', 'update')?.disabled === false, 30000, 'beta pending after init with update enabled');
  actionBtn('libs/beta', 'update').click();
  await waitFor(() => Boolean(document.querySelector('.submodule-action-error')), 40000, 'network failure error panel appears');
  const errorPanel = document.querySelector('.submodule-action-error');
  ok(errorPanel.textContent.includes('无法获取子模块远程仓库'), 'error panel explains network failure');
  ok(errorPanel.textContent.includes('现场已保留'), 'error panel explains state is preserved');
  equal(card('libs/beta').textContent.includes('已初始化 · 待检出'), true, 'beta stays pending after failed update');
  equal(fs.existsSync(path.join(repoPath, 'libs/beta/.git')), false, 'failed update did not populate beta');
  ok(!errorPanel.textContent.includes(SANDBOX), 'UI error detail does not leak absolute sandbox path');

  fs.writeFileSync(gitmodulesPath, fs.readFileSync(gitmodulesPath, 'utf8').replace('http://127.0.0.1:1/missing.git', betaUrl));
  await clickRefresh();
  await waitFor(() => card('libs/beta')?.textContent.includes('地址待同步') && actionBtn('libs/beta', 'sync')?.disabled === false, 20000, 'url mismatch after fixing .gitmodules');
  equal(actionBtn('libs/beta', 'sync').disabled, false, 'sync enabled after init');
  actionBtn('libs/beta', 'sync').click();
  await waitFor(() => !card('libs/beta')?.textContent.includes('地址待同步') && actionBtn('libs/beta', 'update')?.disabled === false, 30000, 'sync clears url mismatch');
  actionBtn('libs/beta', 'update').click();
  await waitFor(() => card('libs/beta')?.textContent.includes('已就绪') && actionBtn('libs/beta', 'update')?.disabled === false, 40000, 'beta ready after retry');
  equal(fs.readFileSync(path.join(repoPath, 'libs/beta/a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'beta two\n', 'beta worktree checked out after retry (line-ending tolerant)');
  ok(!document.querySelector('.submodule-action-error'), 'error panel cleared after successful retry');
  ok(document.querySelector('.submodule-config__code').textContent.includes('[submodule "libs/beta"]'), '.gitmodules content still shown');

  equal(capturedErrors.length, 0, 'no captured page errors: ' + capturedErrors.join(' | '));
  console.log('A2_UI_SUBMODULES_OK checks=' + checks);
} catch (error) {
  console.error('A2 UI SUBMODULES ERROR', error.stack || error);
  if (typeof document !== 'undefined') console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1600));
  console.error('CAPTURED ERRORS', capturedErrors.slice(0, 8));
  process.exitCode = 1;
} finally {
  for (const source of fakeEventSources) { try { source.close(); } catch { /* ignore */ } }
  await sleep(300);
  await stopServer();
  try {
    fs.rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch (error) {
    // With UI_TEST_BASE the shared server may still hold a watcher handle for a moment;
    // this is cleanup after all assertions, not a product/test failure.
    if (!BASE) throw error;
    console.warn('A2 UI submodules: external server still holds sandbox; left for OS cleanup:', error?.code || error);
  }
}
