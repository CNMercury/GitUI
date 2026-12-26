import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'long-history');
const repoPath = path.join(SANDBOX, 'repo');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, timeout = 30000, label = '') { const start = Date.now(); while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); } throw new Error('waitFor timeout: ' + label); }

fs.rmSync(SANDBOX, { recursive: true, force: true }); fs.mkdirSync(SANDBOX, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoPath, { recursive: true });
const git = (args) => execFileSync('git', args, { encoding: 'utf8', cwd: repoPath }).trim();
git(['reset', '--hard', 'HEAD']); git(['clean', '-fd']);
const targetHash = git(['rev-parse', 'HEAD']);
const targetSubject = git(['log', '-1', '--format=%s', 'HEAD']);
const tree = git(['rev-parse', 'HEAD^{tree}']);
let parent = targetHash;
for (let index = 1; index <= 110; index += 1) {
  parent = execFileSync('git', ['-C', repoPath, '-c', 'user.name=Gitrail Review', '-c', 'user.email=review@example.invalid', 'commit-tree', tree, '-p', parent, '-m', '长历史回归提交 ' + index], { encoding: 'utf8' }).trim();
}
git(['reset', '--hard', parent]);
const totalCommits = Number(git(['rev-list', '--count', '--all']));
ok(totalCommits > 100, 'fixture has more than one history page');

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/tags', width: 1440, height: 1000 });
window.document.body.innerHTML = '<div id="root"></div>';
window.document.documentElement.dataset.theme = 'light';
window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
window.scrollTo = () => {};
if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
if (window.HTMLDialogElement) { window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; }
window.localStorage.setItem('gitrail.lastRepo', repoPath);
window.localStorage.setItem('gitrail.theme', 'light');
const realFetch = globalThis.fetch.bind(globalThis);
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
const errors = [];
window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.tags-page .tag-card')), 30000, 'tags page');
  const tagCard = Array.from(document.querySelectorAll('.tag-card')).find((card) => card.querySelector('h3')?.textContent === 'v0.3.0');
  ok(tagCard, 'v0.3.0 tag card is present');
  tagCard.querySelector('.tag-target').click();
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 15000, 'timeline after tag target clicked');
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent === targetSubject, 60000, 'requested old commit loaded and shown');
  equal(document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit'), targetHash, 'requested old commit is selected');
  await waitFor(() => document.querySelectorAll('.commit-row').length === totalCommits, 15000, 'all auto-loaded commit rows rendered');
  equal(document.querySelectorAll('.commit-row').length, totalCommits, 'focus lookup loaded all history pages');
  ok(document.querySelector('.timeline-footer')?.textContent.includes(String(totalCommits)), 'footer reflects loaded history');
  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('LONG_HISTORY_FLOW_OK checks=' + checks + ' commits=' + totalCommits);
} catch (error) {
  console.error('LONG HISTORY FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1600));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  try { const boot = await (await realFetch(BASE + '/api/bootstrap')).json(); await realFetch(BASE + '/api/repos/forget', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(boot.sessionToken ? { 'X-Gitrail-Token': boot.sessionToken } : {}) }, body: JSON.stringify({ path: repoPath }) }); } catch {}
}
