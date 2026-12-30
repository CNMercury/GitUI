import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'w2-recovery');
const repoPath = path.join(SANDBOX, 'repo-one');
const repoTwo = path.join(SANDBOX, 'repo-two');
const TARGET_SUBJECT = '完善设置面板的说明与无障碍体验';
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoPath, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoTwo, { recursive: true });

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const realFetch = globalThis.fetch.bind(globalThis);
let uiSessionToken = null;
async function authHeaders() {
  if (uiSessionToken === null) {
    try { const response = await realFetch(BASE + '/api/bootstrap'); uiSessionToken = response.ok ? ((await response.json()).sessionToken || '') : ''; } catch { uiSessionToken = ''; }
  }
  return uiSessionToken ? { 'X-Gitrail-Token': uiSessionToken } : {};
}
const errors = [];
let window = null;
let document = null;
let bootCount = 0;

function apiUrl(endpoint) { return BASE + (endpoint.startsWith('/api') ? endpoint : '/api' + endpoint); }
async function apiGet(endpoint) { const response = await realFetch(apiUrl(endpoint)); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'API GET failed'); return data; }
async function apiPost(endpoint, body) { const response = await realFetch(apiUrl(endpoint), { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders()) }, body: JSON.stringify(body) }); const data = await response.json(); return { status: response.status, data }; }
async function repoInfo(p = repoPath) { return (await apiGet('/repo?path=' + encodeURIComponent(p))).repo; }
async function statusInfo(p = repoPath) { return apiGet('/status?path=' + encodeURIComponent(p)); }
function statusSignature(info) { return info.files.map((file) => file.code + ':' + file.path).sort().join('|'); }

async function boot(hash, startRepo) {
  window = new Window({ url: BASE + '/' + hash, width: 1440, height: 1000 });
  document = window.document;
  window.document.body.innerHTML = '<div id="root"></div>';
  window.document.documentElement.dataset.theme = 'light';
  window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  window.scrollTo = () => {};
  if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
  if (window.HTMLDialogElement) {
    window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  }
  window.localStorage.setItem('gitrail.lastRepo', startRepo);
  window.localStorage.setItem('gitrail.theme', 'light');
  window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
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
  bootCount += 1;
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?recovery-boot=' + bootCount + '-' + Date.now());
}

async function waitFor(predicate, timeout = 30000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); }
  throw new Error('waitFor timeout: ' + label);
}
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function buttonByText(scope, text) { return Array.from(scope.querySelectorAll('button')).find((button) => (button.textContent || '').includes(text)); }
function clickNav(label) { const button = byText('.nav-item', label); ok(button, 'nav item ' + label); button.click(); }
async function targetFor(p) {
  const history = await apiGet('/history?path=' + encodeURIComponent(p) + '&limit=60');
  const commit = history.commits.find((item) => item.subject === TARGET_SUBJECT);
  ok(commit, 'demo target commit exists');
  return commit.hash;
}

try {
  // Make both repos known in the server recents list so the sidebar can switch to repo-two later.
  await apiPost('/api/repos/open', { path: repoTwo });
  const targetOne = await targetFor(repoPath);
  const targetTwo = await targetFor(repoTwo);
  const initialOne = await repoInfo(repoPath);
  const initialStatus = statusSignature(await statusInfo(repoPath));
  const initialHeadOne = initialOne.head.hash;
  equal(initialOne.counts.staged, 1); equal(initialOne.counts.unstaged, 1); equal(initialOne.counts.untracked, 1);

  // Prepare a hard rollback backup in repo-two for the repo-switch part of the flow.
  const initialTwo = await repoInfo(repoTwo);
  const preparedTwo = await apiPost('/api/rollback', { path: repoTwo, target: targetTwo, mode: 'hard' });
  equal(preparedTwo.status, 200, 'repo-two hard rollback created: ' + JSON.stringify(preparedTwo.data));
  equal((await repoInfo(repoTwo)).head.hash, targetTwo, 'repo-two moved to target');

  console.log('1 · UI hard rollback -> close banner -> recovery centre -> preview -> restore');
  await boot('#/timeline', repoPath);
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 60000, 'timeline loaded');
  await waitFor(() => Boolean(document.querySelector('.detail-title h2')), 30000, 'commit detail loaded');
  const targetRow = Array.from(document.querySelectorAll('.commit-row')).find((row) => row.textContent.includes(TARGET_SUBJECT));
  ok(targetRow, 'rollback target row exists');
  targetRow.click();
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent === TARGET_SUBJECT, 30000, 'target detail loaded');
  document.querySelector('.detail-actions__main').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 5000, 'rollback dialog opened');
  const hardRadio = document.querySelector('dialog[open] input[name="rollback-mode"][value="hard"]');
  ok(hardRadio, 'hard radios exists'); hardRadio.click();
  await waitFor(() => document.querySelector('dialog[open] input[value="hard"]').checked, 3000, 'hard mode selected');
  const rollbackButton = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => button.textContent.includes('彻底回退'));
  ok(rollbackButton, 'hard rollback confirm button found'); rollbackButton.click();
  await waitFor(() => Boolean(document.querySelector('.rollback-banner')), 30000, 'rollback banner shown');
  equal((await repoInfo()).head.hash, targetOne, 'head moved to target after hard rollback');
  equal((await repoInfo()).counts.changed, 0, 'hard rollback leaves clean worktree');
  ok(document.querySelector('.rollback-banner').textContent.includes('恢复中心'), 'banner links to recovery centre');
  document.querySelector('.rollback-banner__close').click();
  await waitFor(() => !document.querySelector('.rollback-banner'), 5000, 'banner closed');
  await waitFor(() => window.localStorage.getItem('gitrail.rollbackReceipt') === null, 5000, 'localStorage receipt cleared after close');
  clickNav('恢复中心');
  await waitFor(() => Boolean(document.querySelector('.recovery-page')), 10000, 'recovery page route');
  await waitFor(() => document.querySelectorAll('.recovery-card--backup').length === 1, 30000, 'backup listed after banner closed');
  await waitFor(() => (document.querySelector('.recovery-card--backup .recovery-card__badges')?.textContent || '').includes('可恢复'), 5000, 'backup marked restorable');
  const backupCard = document.querySelector('.recovery-card--backup');
  ok(backupCard.textContent.includes(initialHeadOne.slice(0, 7)), 'backup card shows original HEAD');
  ok(backupCard.textContent.includes('含自动储藏'), 'backup card shows linked auto stash');
  ok(document.querySelectorAll('.recovery-card--stash').length === 1, 'auto stash listed in recovery centre');
  const detailButton = buttonByText(backupCard, '详情');
  ok(detailButton, 'backup detail toggle exists'); detailButton.click();
  await waitFor(() => Boolean(document.querySelector('.recovery-detail')), 10000, 'backup detail loaded');
  await waitFor(() => (document.querySelector('.recovery-detail')?.textContent || '').includes('原暂存区快照'), 5000, 'staged snapshot preview section');
  const detailText = document.querySelector('.recovery-detail').textContent || '';
  ok(detailText.includes('README.md'), 'staged snapshot preview includes README.md');
  ok(detailText.includes('回退前未提交更改'), 'auto stash preview section present');
  ok(detailText.includes('src/styles.css'), 'auto stash preview includes unstaged file');
  await waitFor(() => document.querySelectorAll('.recovery-detail .diff-file').length >= 2, 10000, 'diff previews rendered');
  const restoreButton = buttonByText(document.querySelector('.recovery-card--backup'), '恢复此备份');
  ok(restoreButton && !restoreButton.disabled, 'restore button enabled'); restoreButton.click();
  await waitFor(async () => (await repoInfo()).head.hash === initialHeadOne, 30000, 'HEAD restored after recovery centre restore');
  await waitFor(() => Boolean(document.querySelector('.recovery-list, .recovery-empty')) && !document.querySelector('[data-backup-ref]'), 20000, 'backup consumed and empty state shown');
  const restored = await repoInfo();
  equal(restored.counts.staged, 1, 'staged change restored'); equal(restored.counts.unstaged, 1, 'unstaged change restored'); equal(restored.counts.untracked, 1, 'untracked file restored');
  equal(statusSignature(await statusInfo()), initialStatus, 'exact pre-rollback status restored');
  await waitFor(() => document.querySelectorAll('.recovery-card--stash').length === 1, 10000, 'auto stash remains after restore');
  equal(window.localStorage.getItem('gitrail.rollbackReceipt'), null, 'no browser receipt is needed after restore');
  console.log('   restored', restored.head.short, restored.counts);

  console.log('2 · fresh page load (refresh) at #/recovery without any receipt -> restore again');
  const mixed = await apiPost('/api/rollback', { path: repoPath, target: targetOne, mode: 'mixed' });
  equal(mixed.status, 200, 'mixed rollback created through API');
  equal(mixed.data.ok, true); equal((await repoInfo()).head.hash, targetOne);
  await boot('#/recovery', repoPath);
  await waitFor(() => document.querySelectorAll('.recovery-card--backup').length === 1, 30000, 'refreshed recovery page lists backup');
  equal(window.localStorage.getItem('gitrail.rollbackReceipt'), null, 'fresh boot has no receipt');
  equal(document.querySelector('.rollback-banner'), null, 'no rollback banner needed');
  await waitFor(() => (document.querySelector('.recovery-card--backup .recovery-card__badges')?.textContent || '').includes('可恢复'), 5000, 'fresh backup restorable');
  const freshRestore = buttonByText(document.querySelector('.recovery-card--backup'), '恢复此备份');
  ok(freshRestore && !freshRestore.disabled, 'fresh restore button enabled'); freshRestore.click();
  await waitFor(async () => (await repoInfo()).head.hash === initialHeadOne, 30000, 'HEAD restored after refresh');
  await waitFor(() => Boolean(document.querySelector('.recovery-list, .recovery-empty')) && !document.querySelector('[data-backup-ref]'), 20000, 'fresh backup consumed');
  equal(statusSignature(await statusInfo()), initialStatus, 'refreshed page restores staged/unstaged/untracked exactly');

  console.log('3 · dirty worktree is refused without overwriting, then allowed after cleanup');
  const hardAgain = await apiPost('/api/rollback', { path: repoPath, target: targetOne, mode: 'hard' });
  equal(hardAgain.status, 200, 'hard rollback for dirty guard created');
  equal((await repoInfo()).head.hash, targetOne);
  fs.writeFileSync(path.join(repoPath, 'dirty-after-rollback.txt'), 'must not be overwritten\n', 'utf8');
  await waitFor(() => Boolean(byText('.page-header__actions button', '刷新')), 5000, 'recovery refresh button');
  byText('.page-header__actions button', '刷新').click();
  await waitFor(() => (document.querySelector('.recovery-guard')?.textContent || '').includes('未提交的更改'), 15000, 'dirty guard shown after refresh');
  await waitFor(() => (document.querySelector('.recovery-card--backup .recovery-card__badges')?.textContent || '').includes('需要处理'), 5000, 'dirty backup marked needs attention');
  let guardedButton = buttonByText(document.querySelector('.recovery-card--backup'), '恢复此备份');
  ok(guardedButton && guardedButton.disabled, 'restore button disabled while worktree dirty');
  equal((await repoInfo()).head.hash, targetOne, 'dirty guard does not move HEAD');
  ok(fs.existsSync(path.join(repoPath, 'dirty-after-rollback.txt')), 'dirty file kept');
  const blockedApi = await apiPost('/api/recovery/restore', { path: repoPath, backupRef: hardAgain.data.backupRef });
  equal(blockedApi.status, 409, 'API also refuses dirty worktree restore');
  equal(blockedApi.data.code, 'WORKTREE_DIRTY', 'dirty guard error code');
  ok(fs.existsSync(path.join(repoPath, 'dirty-after-rollback.txt')), 'dirty file kept after refused API restore');
  fs.rmSync(path.join(repoPath, 'dirty-after-rollback.txt'));
  byText('.page-header__actions button', '刷新').click();
  await waitFor(() => { const b = buttonByText(document.querySelector('.recovery-card--backup') || document.body, '恢复此备份'); return b && !b.disabled; }, 15000, 'restore enabled after cleanup');
  guardedButton = buttonByText(document.querySelector('.recovery-card--backup'), '恢复此备份');
  guardedButton.click();
  await waitFor(async () => (await repoInfo()).head.hash === initialHeadOne, 30000, 'restore after cleanup');
  await waitFor(() => Boolean(document.querySelector('.recovery-list, .recovery-empty')) && !document.querySelector('[data-backup-ref]'), 20000, 'cleanup backup consumed');
  equal(statusSignature(await statusInfo()), initialStatus, 'dirty guard test did not lose original changes');

  console.log('4 · switch repository from the sidebar -> stays on recovery centre and restores repo-two');
  byText('button.repo-card', '').click();
  await waitFor(() => Boolean(document.querySelector('.dropdown-menu')), 5000, 'repo dropdown opened');
  const repoTwoItem = Array.from(document.querySelectorAll('.dropdown-menu [role="menuitem"]')).find((item) => (item.textContent || '').includes(path.basename(repoTwo)));
  ok(repoTwoItem, 'repo-two entry in recents'); repoTwoItem.click();
  await waitFor(() => document.querySelector('.repo-card strong')?.textContent === path.basename(repoTwo), 15000, 'switched to repo-two');
  ok(window.location.hash === '#/recovery', 'route remains recovery after repo switch');
  await waitFor(() => Boolean(document.querySelector('.recovery-page')), 5000, 'recovery page still shown after switch');
  await waitFor(() => document.querySelectorAll('.recovery-card--backup').length === 1, 20000, 'repo-two backup listed after switch');
  await waitFor(() => (document.querySelector('.recovery-card--backup h3')?.textContent || '').includes(initialTwo.head.short), 5000, 'repo-two card shows its own original HEAD');
  const switchRestore = buttonByText(document.querySelector('.recovery-card--backup'), '恢复此备份');
  ok(switchRestore && !switchRestore.disabled, 'repo-two restore button enabled'); switchRestore.click();
  await waitFor(async () => (await repoInfo(repoTwo)).head.hash === initialTwo.head.hash, 30000, 'repo-two HEAD restored from switched recovery centre');
  const restoredTwo = await repoInfo(repoTwo);
  equal(restoredTwo.counts.staged, 1); equal(restoredTwo.counts.unstaged, 1); equal(restoredTwo.counts.untracked, 1);
  equal(window.location.hash, '#/recovery', 'still on recovery route after restore');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('RECOVERY_UI_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('RECOVERY FLOW ERROR', error.stack || error);
  try { console.error('BODY', document?.body?.textContent.replace(/\s+/g, ' ').slice(0, 2000)); } catch {}
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  for (const p of [repoPath, repoTwo]) { try { await realFetch(BASE + '/api/repos/forget', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders()) }, body: JSON.stringify({ path: p }) }); } catch {} }
}
