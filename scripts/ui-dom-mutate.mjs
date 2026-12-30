import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox');
const repoPath = path.join(SANDBOX, 'ui-repo');
const originPath = path.join(SANDBOX, 'ui-origin.git');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoPath, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-origin.git'), originPath, { recursive: true });
const configPath = path.join(repoPath, '.git', 'config');
const config = fs.readFileSync(configPath, 'utf8').replace(/demo-origin\.git/g, '.ui-sandbox/ui-origin.git');
fs.writeFileSync(configPath, config, 'utf8');

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/timeline', width: 1440, height: 1000 });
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
function clickNav(label) { const button = byText('.nav-item', label); ok(button, 'nav item ' + label); button.click(); }
function apiUrl(endpoint) { return BASE + '/api' + endpoint; }
async function apiGet(endpoint) { const response = await realFetch(apiUrl(endpoint)); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'API GET failed'); return data; }
let uiSessionToken = null;
async function writeToken() { if (!uiSessionToken) { try { const response = await realFetch(BASE + '/api/bootstrap'); if (response.ok) uiSessionToken = (await response.json()).sessionToken || null; } catch {} } return uiSessionToken; }
async function apiPost(endpoint, body) { const token = await writeToken(); const response = await realFetch(apiUrl(endpoint), { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Gitrail-Token': token } : {}) }, body: JSON.stringify(body) }); const data = await response.json(); return { status: response.status, data }; }
async function repoInfo() { return (await apiGet('/repo?path=' + encodeURIComponent(repoPath))).repo; }
async function statusInfo() { return apiGet('/status?path=' + encodeURIComponent(repoPath)); }

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 60000, 'timeline loaded');
  await waitFor(() => Boolean(document.querySelector('.detail-title h2')), 30000, 'detail loaded');
  const initial = await repoInfo();
  const initialHead = initial.head.hash;
  equal(initial.branch, 'main'); equal(initial.counts.changed, 3);
  console.log('initial', initial.head.short, initial.counts);

  const targetRow = Array.from(document.querySelectorAll('.commit-row')).find((row) => row.textContent.includes('完善设置面板的说明与无障碍体验'));
  ok(targetRow, 'rollback target row'); targetRow.click();
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent === '完善设置面板的说明与无障碍体验', 30000, 'target detail');
  document.querySelector('.detail-actions__main').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'rollback dialog');
  ok(document.querySelector('dialog[open] input[value=mixed]').checked, 'mixed is recommended default');
  const rollbackButton = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => button.textContent.includes('回退到此版本'));
  ok(rollbackButton, 'rollback confirm button'); rollbackButton.click();
  await waitFor(() => Boolean(document.querySelector('.rollback-banner')), 30000, 'rollback banner');
  const afterRollback = await repoInfo();
  equal(afterRollback.head.hash, targetRow.getAttribute('data-commit'), 'branch moved to target');
  ok(afterRollback.counts.changed > 0, 'mixed rollback preserved changes');
  ok(document.querySelector('.rollback-banner').textContent.includes('撤销回退'), 'undo affordance');
  await waitFor(() => { const button = document.querySelector('.rollback-banner .btn--primary'); return Boolean(button) && !button.disabled; }, 10000, 'rollback undo enabled after capability refresh');
  document.querySelector('.rollback-banner .btn--primary').click();
  await waitFor(() => !document.querySelector('.rollback-banner'), 30000, 'rollback undone');
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 30000, 'timeline back after undo');
  let info = await repoInfo();
  equal(info.head.hash, initialHead, 'undo restored original head');
  equal(info.counts.staged, 1); equal(info.counts.unstaged, 1); equal(info.counts.untracked, 1);
  console.log('rollback + undo passed');

  byText('.page-header__actions button', '从 HEAD 建分支').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #new-branch-name')), 3000, 'new branch dialog');
  setInputValue(document.querySelector('#new-branch-name'), 'feature/ui-flow-test');
  const checkoutBox = document.querySelector('dialog[open] .checkbox-row input[type=checkbox]');
  if (checkoutBox.checked) checkoutBox.click();
  await waitFor(() => document.querySelector('dialog[open] #new-branch-name').value === 'feature/ui-flow-test', 1000, 'branch name state');
  const createBranchButton = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => button.textContent.includes('创建分支'));
  createBranchButton.click();
  await waitFor(async () => (await repoInfo()).branchCount === 4, 30000, 'branch created');
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'branch dialog closed');
  info = await repoInfo(); equal(info.branch, 'main');
  const branchList = await apiGet('/branches?path=' + encodeURIComponent(repoPath));
  ok(branchList.local.some((branch) => branch.name === 'feature/ui-flow-test'), 'new branch exists via API');
  console.log('new branch passed');

  clickNav('变更');
  await waitFor(() => document.querySelectorAll('.file-row-wrap').length === 3, 30000, 'changes loaded after undo');
  await waitFor(() => Boolean(document.querySelector('.file-row__action[aria-label="取消暂存 README.md"]')), 30000, 'unstage README action');
  document.querySelector('.file-row__action[aria-label="取消暂存 README.md"]').click();
  await waitFor(async () => (await statusInfo()).counts.staged === 0, 30000, 'README unstaged via UI');
  await waitFor(() => Boolean(document.querySelector('.file-row__action[aria-label="暂存更改 README.md"]')), 30000, 'stage README action');
  document.querySelector('.file-row__action[aria-label="暂存更改 README.md"]').click();
  await waitFor(async () => (await statusInfo()).counts.staged === 1, 30000, 'README staged via UI');
  await waitFor(() => document.querySelector('.commit-staged-summary')?.textContent.includes('1 个文件已暂存'), 30000, 'staged summary updates');
  console.log('stage / unstage passed');

  await waitFor(() => Boolean(document.querySelector('#commit-title')), 3000, 'commit form');
  setInputValue(document.querySelector('#commit-title'), 'test: validate commit from UI');
  setInputValue(document.querySelector('#commit-description'), 'Created by the Gitrail UI integration test.');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 3000, 'commit submit enabled');
  document.querySelector('.commit-amend input').click();
  await waitFor(() => document.querySelector('.amend-original'), 12000, 'amend original loaded');
  ok(!document.querySelector('#commit-title, #commit-description'), 'no free-form fields when reusing the original message');
  ok(document.querySelector('.amend-original').textContent.includes(info.head.subject), 'original subject shown before amend');
  ok(document.querySelector('.commit-submit').textContent.includes(info.head.short), 'amend shows the commit that will change');
  document.querySelector('.amend-source input').click();
  await waitFor(() => document.querySelector('#commit-title')?.value === info.head.subject, 3000, 'amend copy prefilled');
  setInputValue(document.querySelector('#commit-title'), '   ');
  setInputValue(document.querySelector('#commit-description'), 'a body alone must not replace the subject');
  await waitFor(() => document.querySelector('.commit-submit').disabled, 3000, 'amend requires a nonempty title when editing');
  document.querySelector('.commit-amend input').click();
  await waitFor(() => document.querySelector('#commit-title')?.value === 'test: validate commit from UI', 3000, 'return to original draft');
  equal(document.querySelector('#commit-description').value, 'Created by the Gitrail UI integration test.', 'amend edits cannot overwrite ordinary draft');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 3000, 'plain submit enabled');
  document.querySelector('.commit-submit').click();
  await waitFor(async () => (await repoInfo()).head?.subject === 'test: validate commit from UI', 45000, 'commit created via UI');
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 10000, 'navigated to timeline after commit');
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent === 'test: validate commit from UI', 30000, 'new commit detail');
  info = await repoInfo();
  equal(info.counts.staged, 0); equal(info.counts.unstaged, 1); equal(info.counts.untracked, 1);
  console.log('commit passed', info.head.short);
  clickNav('变更');
  await waitFor(() => Boolean(document.querySelector('#commit-title')), 10000, 'changes after successful commit');
  equal(document.querySelector('#commit-title').value, '', 'successful commit clears submitted draft');
  equal(document.querySelector('#commit-description').value, '', 'successful commit clears submitted body');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('MUTATION_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1600));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  try { await apiPost('/repos/forget', { path: repoPath }); } catch {}
}
