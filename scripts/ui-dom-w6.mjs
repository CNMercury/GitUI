import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.w6-ui-sandbox');
const repoPath = path.join(SANDBOX, 'repo');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeout = 20000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); }
  throw new Error('waitFor timeout: ' + label);
}

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoPath, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-origin.git'), path.join(SANDBOX, 'origin.git'), { recursive: true });
// Re-point origin to a stable sandbox copy (avoids mutating the shared demo origin).
execFileSync('git', ['-C', repoPath, 'remote', 'set-url', 'origin', path.join(SANDBOX, 'origin.git').replace(/\\/g, '/')]);

let hangHits = 0;
const hangSockets = new Set();
let hangHitResolve = null;
let hangHitPromise = new Promise((resolve) => { hangHitResolve = resolve; });
const hangServer = http.createServer((req) => {
  hangHits += 1;
  hangSockets.add(req.socket);
  req.socket.once('close', () => hangSockets.delete(req.socket));
  if (hangHitResolve) { hangHitResolve(); hangHitResolve = null; }
});
await new Promise((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
const hangName = 'w6uihang';
execFileSync('git', ['-C', repoPath, 'remote', 'add', hangName, 'http://127.0.0.1:' + hangServer.address().port + '/slow.git']);

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/changes', width: 1440, height: 1000 });
window.document.body.innerHTML = '<div id="root"></div>';
window.document.documentElement.dataset.theme = 'light';
window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
window.scrollTo = () => {};
if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
if (window.HTMLDialogElement) { window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; }
window.localStorage.setItem('gitrail.lastRepo', repoPath);
window.localStorage.setItem('gitrail.theme', 'light');

const realFetch = globalThis.fetch.bind(globalThis);
let repoFetches = 0;
const fetchWrapper = (input, init) => {
  const raw = typeof input === 'string' ? input : input.url;
  const url = new URL(raw, BASE);
  if (url.pathname === '/api/repo') repoFetches += 1;
  return realFetch(url.toString(), init);
};

// Minimal EventSource implementation backed by a real streaming fetch, because
// happy-dom does not ship EventSource. It exercises the same wire protocol as a browser.
class FakeEventSource {
  constructor(url) {
    this.url = url; this.listeners = new Map(); this.closed = false; this.controller = new AbortController();
    FakeEventSource.instances.push(this);
    void this.connect();
  }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  close() { this.closed = true; try { this.controller.abort(); } catch {} }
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
    } catch (error) { if (!this.closed) this.dispatch('error', {}); }
  }
}
FakeEventSource.instances = [];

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
for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
window.EventSource = FakeEventSource;
globalThis.EventSource = FakeEventSource;
const errors = [];
window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.changes-page')), 30000, 'changes page loaded');
  await waitFor(() => document.querySelectorAll('.file-row-wrap').length === 3, 30000, 'initial change rows');
  await waitFor(() => FakeEventSource.instances.length > 0, 5000, 'auto-refresh EventSource opened');
  ok(FakeEventSource.instances[0].url.includes('/api/events?path='), 'EventSource targets the repo watcher endpoint');
  console.log('capability + watcher page loaded, change rows', document.querySelectorAll('.file-row-wrap').length);

  // 1 · external write triggers a debounced auto-refresh of the open page.
  await sleep(500);
  repoFetches = 0;
  fs.writeFileSync(path.join(repoPath, 'external-auto-refresh.md'), '# written outside Gitrail\n');
  await waitFor(() => document.querySelectorAll('.file-row-wrap').length === 4, 12000, 'auto refresh picked up external file');
  ok(document.querySelector('.file-row-wrap').parentElement.textContent.includes('external-auto-refresh.md') || document.body.textContent.includes('external-auto-refresh.md'), 'new external file is rendered after auto-refresh');
  equal(repoFetches, 1, 'one external write causes a single /api/repo refresh');
  console.log('external file auto-refresh passed');

  // 2 · a burst of writes is coalesced and the visible file list still updates.
  await sleep(400);
  repoFetches = 0;
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(repoPath, 'burst-' + i + '.txt'), 'burst ' + i + '\n');
  await waitFor(() => document.querySelectorAll('.file-row-wrap').length === 9, 12000, 'burst of external files appears');
  ok(repoFetches >= 1 && repoFetches <= 2, 'rapid external writes are coalesced into at most two refreshes (got ' + repoFetches + ')');
  console.log('burst debounce passed, repo fetches', repoFetches);

  // 3 · capability model: diverge the branch; the previously clickable pull button
  //     must become disabled with an explanatory title after auto-refresh.
  const pullButton = () => document.querySelector('button[aria-label="拉取远程更新"]');
  const pushButton = () => document.querySelector('button[aria-label="推送当前分支"]');
  const fetchButton = () => document.querySelector('button[aria-label="获取远程更新"]');
  ok(pullButton(), 'topbar pull button exists');
  equal(pullButton().disabled, false, 'pull enabled while only behind');
  equal(pushButton().disabled, true, 'push disabled while behind');
  execFileSync('git', ['-C', repoPath, '-c', 'user.name=W6 Test', '-c', 'user.email=w6@example.invalid', 'commit', '--allow-empty', '-m', 'W6 local divergence commit']);
  await waitFor(() => pullButton() && pullButton().disabled === true, 12000, 'diverge state disables pull after auto-refresh');
  ok(pullButton().title.includes('分叉'), 'disabled pull explains the divergence: ' + pullButton().title);
  ok(pushButton().disabled, 'push remains disabled when diverged');
  ok(fetchButton() && fetchButton().disabled === false, 'fetch is still allowed when diverged');
  console.log('capability-based pull gating passed:', pullButton().title);

  // 4 · start a hanging fetch from the topbar, then cancel it through the task banner.
  fetchButton().click();
  await Promise.race([hangHitPromise, sleep(15000).then(() => { throw new Error('topbar fetch did not reach the hanging remote'); })]);
  ok(hangHits > 0, 'UI fetch reached the hanging remote');
  await waitFor(() => Boolean(document.querySelector('.task-banner')), 8000, 'task banner shows running sync');
  ok(document.querySelector('.task-banner').textContent.includes('获取所有远程更新'), 'task banner shows the task label');
  const cancel = document.querySelector('.task-banner__cancel');
  ok(cancel && cancel.textContent.includes('取消'), 'task banner has a cancel button');
  equal(fetchButton().disabled, true, 'sync buttons are disabled while the task is running');
  cancel.click();
  await waitFor(() => !document.querySelector('.task-banner'), 15000, 'task banner disappears after cancel');
  await waitFor(() => fetchButton() && fetchButton().disabled === false, 8000, 'fetch button re-enabled after cancel');
  await waitFor(() => document.body.textContent.includes('已取消获取'), 5000, 'cancel toast appears');
  await waitFor(() => hangSockets.size === 0, 8000, 'cancelled fetch connection closed');
  ok(!fs.existsSync(path.join(repoPath, '.git', 'index.lock')), 'no index.lock left after cancel');
  console.log('task banner cancel flow passed');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('W6_UI_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('W6 UI FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1600));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  for (const source of FakeEventSource.instances) source.close();
  try { hangServer.closeAllConnections?.(); await new Promise((resolve) => hangServer.close(resolve)); } catch {}
}
