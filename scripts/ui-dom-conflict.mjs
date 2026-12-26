import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox');
const repoPath = path.join(SANDBOX, 'conflict-repo');
const originPath = path.join(SANDBOX, 'conflict-origin.git');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
const realFetch = globalThis.fetch.bind(globalThis);
async function apiGet(endpoint) { const response = await realFetch(BASE + '/api' + endpoint); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'API GET failed'); return data; }
let uiSessionToken = null;
async function writeToken() { if (!uiSessionToken) { try { const response = await realFetch(BASE + '/api/bootstrap'); if (response.ok) uiSessionToken = (await response.json()).sessionToken || null; } catch {} } return uiSessionToken; }
async function apiPost(endpoint, body) { const token = await writeToken(); const response = await realFetch(BASE + '/api' + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Gitrail-Token': token } : {}) }, body: JSON.stringify(body) }); const data = await response.json(); return { status: response.status, data }; }
const enc = encodeURIComponent(repoPath);

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoPath, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-origin.git'), originPath, { recursive: true });
const configPath = path.join(repoPath, '.git', 'config');
fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(/demo-origin\.git/g, '.ui-sandbox/conflict-origin.git'), 'utf8');

async function waitFor(predicate, timeout = 25000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); }
  throw new Error('waitFor timeout: ' + label);
}

async function setupConflict() {
  await apiPost('/repos/open', { path: repoPath });
  const stash = await apiPost('/stashes/create', { path: repoPath, message: 'ui conflict setup', includeUntracked: true });
  if (stash.status !== 200) throw new Error('stash setup failed ' + JSON.stringify(stash.data));
  const info = (await apiGet('/repo?path=' + enc)).repo;
  await apiPost('/branches/create', { path: repoPath, name: 'feature/conflict-ui', startPoint: info.head.hash, checkout: true });
  fs.appendFileSync(path.join(repoPath, 'README.md'), '\n\n冲突实验：来自 feature/conflict-ui 的改动。\n', 'utf8');
  await apiPost('/stage', { path: repoPath, files: ['README.md'] });
  await apiPost('/commit', { path: repoPath, message: 'feature: add conflicting note', amend: false });
  await apiPost('/branches/switch', { path: repoPath, name: 'main' });
  fs.appendFileSync(path.join(repoPath, 'README.md'), '\n\n冲突实验：来自 main 的改动。\n', 'utf8');
  await apiPost('/stage', { path: repoPath, files: ['README.md'] });
  await apiPost('/commit', { path: repoPath, message: 'main: add competing note', amend: false });
  const merge = await apiPost('/branches/merge', { path: repoPath, source: 'feature/conflict-ui' });
  if (merge.status !== 409 || merge.data.code !== 'CONFLICT') throw new Error('merge did not conflict: ' + JSON.stringify(merge));
  const after = (await apiGet('/repo?path=' + enc)).repo;
  equal(after.operation.type, 'merge'); equal(after.counts.conflicted, 1);
  console.log('conflict prepared', after.operation, after.counts);
}

let window; let errors = [];
try {
  await setupConflict();
  const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
  const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
  window = new Window({ url: BASE + '/#/changes', width: 1440, height: 1000 });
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
  const fetchWrapper = (input, init) => realFetch(typeof input === 'string' ? new URL(input, BASE).toString() : input.url, init);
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
  window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
  process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));
  const byText = (selector, text) => Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text));

  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.changes-page')), 10000, 'changes page');
  await waitFor(() => Boolean(document.querySelector('.file-section__title--danger')), 30000, 'conflict section');
  await waitFor(() => Boolean(document.querySelector('.conflict-banner')), 10000, 'conflict banner');
  ok(document.querySelector('.op-banner').textContent.includes('合并进行中'), 'operation banner shows merge');
  ok(document.querySelector('.op-banner').textContent.includes('1 个冲突'), 'operation banner shows conflict count');
  await waitFor(() => Boolean(document.querySelector('.diff-panel__body .diff-file')), 30000, 'conflict diff rendered');
  console.log('conflict UI rendered', document.querySelector('.diff-group-badge').textContent);
  ok(document.querySelector('.file-row__action[aria-label="标记已解决 README.md"]'), 'manual mark-resolved action exists');
  const oursButton = document.querySelector('.conflict-banner__actions .btn');
  ok(oursButton.textContent.includes('当前分支'), 'adopt ours button'); oursButton.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'resolve confirm dialog');
  ok(document.querySelector('dialog[open]').textContent.includes('采用当前分支版本'), 'resolve confirm copy');
  const confirmResolve = document.querySelector('dialog[open] .modal__actions .btn--primary');
  ok(confirmResolve && confirmResolve.textContent.includes('采用并标记已解决'), 'resolve confirm button');
  confirmResolve.click();
  await waitFor(async () => (await apiGet('/repo?path=' + enc)).repo.counts.conflicted === 0, 30000, 'conflict resolved');
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'resolve dialog closed');
  await waitFor(() => Boolean(byText('.op-banner__actions button', '继续合并')), 30000, 'continue merge button');
  ok(document.querySelector('.op-banner').textContent.includes('等待提交'), 'operation banner waits for continue');
  byText('.op-banner__actions button', '继续合并').click();
  await waitFor(async () => (await apiGet('/repo?path=' + enc)).repo.operation === null, 45000, 'merge completed');
  await waitFor(() => !document.querySelector('.op-banner'), 10000, 'operation banner gone');
  const after = (await apiGet('/repo?path=' + enc)).repo;
  ok(after.head.subject.includes('Merge branch') || after.head.parents.length === 2, 'merge commit at HEAD');
  const status = await apiGet('/status?path=' + enc);
  equal(status.counts.conflicted, 0); equal(status.counts.changed, 0);
  console.log('merge completed', after.head.subject, after.head.short);
  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('CONFLICT_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('CONFLICT FLOW ERROR', error.stack || error);
  if (window) console.error('BODY', window.document.body.textContent.replace(/\s+/g, ' ').slice(0, 1600));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  try { await apiPost('/repos/forget', { path: repoPath }); } catch {}
}
