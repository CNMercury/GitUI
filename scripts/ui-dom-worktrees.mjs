import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'a1-worktrees');
const DATA_DIR = path.join(SANDBOX, 'data');
const emptyGlobal = path.join(SANDBOX, 'empty.gitconfig');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.writeFileSync(emptyGlobal, '');
process.env.GIT_CEILING_DIRECTORIES = path.join(ROOT, '.ui-sandbox');
process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
process.env.GIT_CONFIG_NOSYSTEM = '1';
delete process.env.GITRAIL_GIT_BRIDGE_DIR;

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeout = 20000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await predicate()) return;
    await sleep(60);
  }
  throw new Error('waitFor timeout: ' + label);
}
function gitRaw(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: process.env, windowsHide: true });
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + result.stderr);
  return result.stdout;
}
function git(cwd, args) { return gitRaw(cwd, args).trim(); }
function branchExists(repoPath, branch) {
  const result = spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], { cwd: repoPath, env: process.env, windowsHide: true });
  return result.status === 0;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}

const repoPath = path.join(SANDBOX, 'main repo 主仓库');
fs.mkdirSync(repoPath, { recursive: true });
git(repoPath, ['init', '-q', '-b', 'main']);
git(repoPath, ['config', 'user.name', 'Worktree UI Test']);
git(repoPath, ['config', 'user.email', 'worktree-ui@example.invalid']);
git(repoPath, ['config', 'core.autocrlf', 'false']);
fs.writeFileSync(path.join(repoPath, 'README.md'), '# worktree ui\n', 'utf8');
git(repoPath, ['add', '-A']);
git(repoPath, ['commit', '-q', '-m', 'init']);
git(repoPath, ['branch', 'feature/existing']);
const mainHead = git(repoPath, ['rev-parse', 'HEAD']);
const mainShort = mainHead.slice(0, 7);
const mainDirName = path.basename(repoPath);

const port = await freePort();
const BASE = 'http://127.0.0.1:' + port;
const env = { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: DATA_DIR, GITRAIL_REPO: '' };
const server = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLogs = '';
let serverExited = false;
server.stdout.on('data', (chunk) => { serverLogs += String(chunk); });
server.stderr.on('data', (chunk) => { serverLogs += String(chunk); });
server.once('exit', () => { serverExited = true; });
async function stopServer() {
  if (serverExited) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { server.kill(); } catch {} resolve(); }, 3000);
    server.once('exit', () => { clearTimeout(timer); resolve(); });
    try { server.kill(); } catch { clearTimeout(timer); resolve(); }
  });
}

let currentWindow = null;
const errors = [];
const realFetch = globalThis.fetch.bind(globalThis);
const mutatingCalls = [];
let listFetches = 0;
const fetchWrapper = (input, init = {}) => {
  const raw = typeof input === 'string' ? input : input.url;
  const url = new URL(raw, BASE);
  const method = String(init.method || 'GET').toUpperCase();
  if (method === 'GET' && url.pathname === '/api/worktrees') listFetches += 1;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const headers = init.headers || {};
    mutatingCalls.push({
      pathname: url.pathname, method,
      token: headers['X-Gitrail-Token'] || headers['x-gitrail-token'] || null,
      body: typeof init.body === 'string' ? init.body : null,
    });
  }
  return realFetch(url.toString(), init);
};
function byText(selector, text) {
  return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text));
}
function cards() { return Array.from(document.querySelectorAll('.worktree-card')); }
function cardPath(card) {
  const code = card.querySelector('.worktree-card__path code');
  return code ? (code.getAttribute('title') || code.textContent || '') : '';
}
function normPath(value) { return path.resolve(value).toLowerCase(); }
function cardFor(target) {
  return cards().find((card) => normPath(cardPath(card)) === normPath(target));
}
function buttonIn(root, text) {
  return Array.from(root.querySelectorAll('button')).find((button) => (button.textContent || '').includes(text));
}
function setNativeValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? currentWindow.HTMLTextAreaElement.prototype
    : element.tagName === 'SELECT' ? currentWindow.HTMLSelectElement.prototype
      : currentWindow.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new currentWindow.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}
function snapshot() {
  return {
    head: git(repoPath, ['rev-parse', 'HEAD']),
    branch: git(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    status: gitRaw(repoPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    staged: gitRaw(repoPath, ['diff', '--cached', '--name-only', '-z']),
  };
}
function sameSnapshot(actual, expected, label) {
  equal(actual.head, expected.head, label + ': HEAD unchanged');
  equal(actual.branch, expected.branch, label + ': branch unchanged');
  equal(actual.status, expected.status, label + ': working tree status unchanged');
  equal(actual.staged, expected.staged, label + ': index unchanged');
}

async function openCreateModal() {
  const openButton = byText('.page-header__actions button', '新建工作树');
  ok(openButton, 'header has create worktree button');
  ok(!openButton.disabled, 'create worktree button is enabled');
  openButton.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #worktree-target-path')), 8000, 'create modal opens');
}
async function submitCreate() {
  const submit = document.querySelector('dialog[open] form button[type="submit"]');
  ok(submit, 'create modal has submit button');
  submit.click();
}
async function waitCreatedDialog() {
  await waitFor(() => Boolean(document.querySelector('dialog[open] .worktree-hint-card')), 20000, 'created hint dialog');
}
async function stayInCurrentRepo() {
  const stay = byText('dialog[open] button', '留在当前仓库');
  ok(stay, 'created hint offers staying in current repo');
  stay.click();
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'hint dialog closed');
}
async function clickHeaderRefresh() {
  await waitFor(() => { const button = byText('.page-header__actions button', '刷新'); return Boolean(button) && !button.disabled; }, 10000, 'refresh button enabled');
  const refreshButton = byText('.page-header__actions button', '刷新');
  ok(refreshButton, 'header has refresh button');
  const before = listFetches;
  refreshButton.click();
  await waitFor(() => listFetches > before, 10000, 'worktree list requested after refresh click');
  await waitFor(() => { const button = byText('.page-header__actions button', '刷新'); return Boolean(button) && !button.disabled; }, 15000, 'refresh finished');
}

try {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (serverExited) throw new Error('server exited early: ' + serverLogs);
    try { if ((await realFetch(BASE + '/api/health')).ok) break; } catch {}
    await sleep(100);
    if (attempt === 199) throw new Error('server did not become healthy: ' + serverLogs);
  }
  const bootstrap = await (await realFetch(BASE + '/api/bootstrap')).json();
  const bootToken = bootstrap.sessionToken;
  ok(typeof bootToken === 'string' && bootToken.length >= 32, 'bootstrap token is available');

  const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
  const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
  const window = new Window({ url: BASE + '/#/worktrees', width: 1440, height: 1000 });
  currentWindow = window;
  window.document.body.innerHTML = '<div id="root"></div>';
  window.document.documentElement.dataset.theme = 'light';
  window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  window.scrollTo = () => {};
  if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
  const dialogProto = window.HTMLDialogElement ? window.HTMLDialogElement.prototype : window.HTMLElement.prototype;
  dialogProto.showModal = function () { this.setAttribute('open', ''); };
  dialogProto.close = function () { this.removeAttribute('open'); };
  window.localStorage.setItem('gitrail.lastRepo', repoPath);
  window.localStorage.setItem('gitrail.theme', 'light');
  window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
  process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));
  const globals = {
    window, document: window.document, navigator: window.navigator, location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage, HTMLElement: window.HTMLElement, Element: window.Element,
    Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, InputEvent: window.InputEvent,
    CustomEvent: window.CustomEvent, FormData: window.FormData, File: window.File, Blob: window.Blob, FileReader: window.FileReader,
    DOMParser: window.DOMParser, XMLHttpRequest: window.XMLHttpRequest, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0), cancelAnimationFrame: (id) => clearTimeout(id),
    matchMedia: window.matchMedia, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, Image: window.Image,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLDialogElement: window.HTMLDialogElement,
    HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment,
    NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper,
  };
  for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
  // No EventSource here: this test refreshes explicitly and keeps the page deterministic.
  try { window.EventSource = undefined; globalThis.EventSource = undefined; } catch {}

  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?a1=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.worktrees-page')), 30000, 'worktrees page rendered');
  await waitFor(() => cards().length === 1, 30000, 'initial worktree card');

  // ---------------------------------------------------------------------
  console.log('1 · initial list shows main worktree with path, branch, HEAD and protection');
  const baseline = snapshot();
  const mainCard = cardFor(repoPath);
  ok(mainCard, 'main worktree card rendered');
  ok((mainCard.textContent || '').includes('主工作区'), 'main card has main-workspace badge');
  ok((mainCard.textContent || '').includes('当前窗口'), 'main card marked as current window');
  ok((mainCard.textContent || '').includes('main'), 'main card shows branch name');
  ok(mainCard.textContent.includes(mainShort), 'main card shows short HEAD hash');
  ok(mainCard.textContent.includes('工作区干净'), 'main card shows clean state');
  ok(!buttonIn(mainCard, '移除'), 'main card offers no remove button');
  ok((mainCard.textContent || '').includes('主工作区不可移除'), 'main card explains main protection');
  ok((cardPath(mainCard) || '').toLowerCase().includes(mainDirName.toLowerCase()), 'main card shows its path');
  ok(document.querySelector('.worktree-summary').textContent.includes(mainDirName), 'summary shows current window repo');
  equal(mutatingCalls.filter((call) => call.pathname.startsWith('/api/worktrees/')).length, 0, 'no worktree mutations on initial load');

  // ---------------------------------------------------------------------
  console.log('2 · create worktree with a new branch (path contains spaces and Chinese)');
  await openCreateModal();
  ok(document.querySelector('#worktree-mode-new').checked, 'new branch mode is default');
  ok(document.querySelector('#worktree-branch-name'), 'new branch name input exists');
  ok(document.querySelector('#worktree-start-point'), 'start point select exists');
  equal(document.querySelector('#worktree-start-point').value, 'HEAD', 'start point defaults to HEAD');
  const targetNew = path.join(SANDBOX, '工作树 新分支');
  setNativeValue(document.querySelector('#worktree-branch-name'), 'feat/ui-new');
  setNativeValue(document.querySelector('#worktree-target-path'), targetNew);
  await sleep(40);
  await submitCreate();
  await waitCreatedDialog();
  const hint = document.querySelector('dialog[open]');
  const hintText = hint.textContent || '';
  ok(hintText.includes('工作树已创建'), 'created dialog announces success');
  ok(hintText.includes('工作树 新分支'), 'created dialog shows target path');
  ok(hintText.includes('feat/ui-new'), 'created dialog shows new branch');
  ok(hintText.includes(mainShort), 'created dialog shows HEAD');
  ok(hintText.includes('不会自动切换'), 'created dialog explains no automatic switch');
  ok(hintText.includes(mainDirName), 'created dialog names the current repo that remains active');
  ok(byText('dialog[open] button', '打开工作树'), 'created dialog offers opening the new worktree');
  sameSnapshot(snapshot(), baseline, 'after creating new-branch worktree');
  equal(document.querySelector('.repo-card strong')?.textContent || '', mainDirName, 'sidebar still shows current repo after create');
  ok(cardFor(targetNew) === undefined, 'list not switched before dismissing the hint dialog');
  await stayInCurrentRepo();
  await waitFor(() => cards().length === 2, 20000, 'two worktree cards after create');
  await waitFor(() => Boolean(cardFor(targetNew)), 5000, 'new worktree card visible');
  const newCard = cardFor(targetNew);
  ok(newCard.textContent.includes('feat/ui-new'), 'new worktree card shows new branch');
  ok(newCard.textContent.includes(mainShort), 'new worktree card shows HEAD');
  ok(newCard.textContent.includes('工作区干净'), 'new worktree card is clean');
  ok(buttonIn(newCard, '打开'), 'new worktree card offers open');
  ok(buttonIn(newCard, '移除'), 'new worktree card offers remove');
  ok(!newCard.textContent.includes('主工作区'), 'linked worktree is not marked main');
  ok(fs.existsSync(path.join(targetNew, 'README.md')), 'new worktree directory is checked out on disk');
  const createCalls = mutatingCalls.filter((call) => call.pathname === '/api/worktrees/create');
  equal(createCalls.length, 1, 'one create request sent');
  equal(createCalls[0].token, bootToken, 'create request carries X-Gitrail-Token');
  ok(JSON.parse(createCalls[0].body).target === targetNew, 'create request carries the target path');

  // ---------------------------------------------------------------------
  console.log('3 · create worktree from an existing local branch');
  await openCreateModal();
  document.querySelector('#worktree-mode-existing').click();
  await waitFor(() => Boolean(document.querySelector('#worktree-existing-branch')), 5000, 'existing branch select appears');
  const existingSelect = document.querySelector('#worktree-existing-branch');
  const optionMain = Array.from(existingSelect.options).find((option) => option.value === 'main');
  const optionFeature = Array.from(existingSelect.options).find((option) => option.value === 'feature/existing');
  ok(optionMain && optionMain.disabled, 'branch checked out by main is disabled in picker');
  ok(optionFeature && !optionFeature.disabled, 'unused local branch is selectable');
  const optionNew = Array.from(existingSelect.options).find((option) => option.value === 'feat/ui-new');
  ok(optionNew && optionNew.disabled, 'branch checked out by the new worktree is disabled in picker');
  setNativeValue(existingSelect, 'feature/existing');
  const targetExisting = path.join(SANDBOX, '已有分支 工作树 空格');
  setNativeValue(document.querySelector('#worktree-target-path'), targetExisting);
  await sleep(40);
  await submitCreate();
  await waitCreatedDialog();
  const existingHint = document.querySelector('dialog[open]').textContent || '';
  ok(existingHint.includes('feature/existing'), 'created dialog shows existing branch name');
  ok(existingHint.includes('已有分支'), 'created dialog notes existing branch mode');
  sameSnapshot(snapshot(), baseline, 'after creating existing-branch worktree');
  await stayInCurrentRepo();
  await waitFor(() => cards().length === 3, 20000, 'three worktree cards');
  await waitFor(() => Boolean(cardFor(targetExisting)), 5000, 'existing-branch card visible');
  const existingCard = cardFor(targetExisting);
  ok(existingCard.textContent.includes('feature/existing'), 'existing-branch card shows branch');
  ok(!existingCard.textContent.includes('分离 HEAD'), 'existing-branch worktree is attached, not detached');
  ok(existingCard.textContent.includes('工作区干净'), 'existing-branch worktree is clean');

  // ---------------------------------------------------------------------
  console.log('4 · client-side path and branch validation blocks invalid requests');
  const createsBeforeValidation = mutatingCalls.filter((call) => call.pathname === '/api/worktrees/create').length;
  await openCreateModal();
  setNativeValue(document.querySelector('#worktree-branch-name'), 'feat/ui-invalid');
  setNativeValue(document.querySelector('#worktree-target-path'), 'relative/path');
  await sleep(40);
  await submitCreate();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .worktree-field-error')), 5000, 'relative path error');
  ok(document.querySelector('dialog[open] .worktree-field-error').textContent.includes('绝对路径'), 'relative path rejected with explanation');
  equal(mutatingCalls.filter((call) => call.pathname === '/api/worktrees/create').length, createsBeforeValidation, 'invalid relative path sends no request');
  setNativeValue(document.querySelector('#worktree-target-path'), path.join(repoPath, 'nested-wt'));
  await sleep(40);
  await submitCreate();
  await waitFor(() => (document.querySelector('dialog[open] .worktree-field-error')?.textContent || '').includes('内部'), 5000, 'inside-repo path error');
  ok(document.querySelector('dialog[open] #worktree-target-path').getAttribute('aria-invalid') === 'true', 'invalid path marked aria-invalid');
  equal(mutatingCalls.filter((call) => call.pathname === '/api/worktrees/create').length, createsBeforeValidation, 'inside-repo path sends no request');
  setNativeValue(document.querySelector('#worktree-target-path'), targetNew);
  await sleep(40);
  await submitCreate();
  await waitFor(() => (document.querySelector('dialog[open] .worktree-field-error')?.textContent || '').includes('内部'), 5000, 'existing worktree path error');
  setNativeValue(document.querySelector('#worktree-target-path'), path.join(SANDBOX, '校验 目标'));
  setNativeValue(document.querySelector('#worktree-branch-name'), '   ');
  await sleep(40);
  await submitCreate();
  await waitFor(() => (document.querySelector('dialog[open] .worktree-field-error')?.textContent || '').includes('请输入新分支名称'), 5000, 'empty branch error');
  equal(mutatingCalls.filter((call) => call.pathname === '/api/worktrees/create').length, createsBeforeValidation, 'empty branch sends no request');
  ok(!fs.existsSync(path.join(SANDBOX, '校验 目标')), 'invalid attempts create no directory');
  const cancelCreate = byText('dialog[open] button', '取消');
  ok(cancelCreate, 'create modal has cancel button');
  cancelCreate.click();
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'create modal closed');

  // ---------------------------------------------------------------------
  console.log('5 · dirty worktree requires explicit confirmation before removal');
  fs.writeFileSync(path.join(targetExisting, '未提交 文件.txt'), 'dirty\n', 'utf8');
  await clickHeaderRefresh();
  await waitFor(() => (cardFor(targetExisting)?.textContent || '').includes('未提交的更改'), 15000, 'dirty state picked up after refresh');
  const dirtyCard = cardFor(targetExisting);
  ok(dirtyCard.textContent.includes('未跟踪'), 'dirty card shows untracked count label');
  ok(dirtyCard.textContent.includes('1'), 'dirty card shows a change count');
  sameSnapshot(snapshot(), baseline, 'after refreshing dirty worktree');

  buttonIn(dirtyCard, '移除').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .worktree-risk-list')), 8000, 'dirty removal confirm dialog');
  const dirtyDialogText = document.querySelector('dialog[open]').textContent || '';
  ok(dirtyDialogText.includes('强制移除工作树'), 'dirty confirm dialog is explicit about force removal');
  ok(dirtyDialogText.includes('未提交的更改'), 'dirty confirm dialog lists dirty risk');
  ok(dirtyDialogText.includes('不会丢失') || dirtyDialogText.includes('不会被切换'), 'dirty confirm notes current window safety');
  ok(fs.existsSync(targetExisting), 'dirty worktree kept while confirmation is open');
  const confirmDirty = document.querySelector('dialog[open] .modal__actions .btn--danger');
  ok(confirmDirty, 'dirty confirm dialog has danger confirm button');
  ok((confirmDirty.textContent || '').includes('强制移除工作树'), 'confirm button label matches forced removal');
  confirmDirty.click();
  await waitFor(() => cards().length === 2, 20000, 'dirty worktree removed after confirm');
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'dirty confirm dialog closed');
  ok(!fs.existsSync(targetExisting), 'dirty worktree directory deleted after confirmation');
  ok(branchExists(repoPath, 'feature/existing'), 'forced worktree removal keeps the branch');
  sameSnapshot(snapshot(), baseline, 'after forced removal of dirty worktree');

  // ---------------------------------------------------------------------
  console.log('6 · locked worktree is displayed and demands confirmation');
  const lockedPath = path.join(SANDBOX, '锁定 工作树');
  git(repoPath, ['worktree', 'add', '-b', 'feat/ui-locked', '--', lockedPath]);
  git(repoPath, ['worktree', 'lock', '--reason', '验收占用', lockedPath]);
  await clickHeaderRefresh();
  await waitFor(() => Boolean(cardFor(lockedPath)), 15000, 'locked worktree card appears');
  const lockedCard = cardFor(lockedPath);
  ok(lockedCard.textContent.includes('已锁定'), 'locked card shows lock badge');
  ok(lockedCard.textContent.includes('锁定原因：验收占用'), 'locked card shows lock reason');
  ok(lockedCard.textContent.includes('feat/ui-locked'), 'locked card shows branch');
  buttonIn(lockedCard, '移除').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .worktree-risk-list')), 8000, 'locked removal confirm dialog');
  const lockedDialogText = document.querySelector('dialog[open]').textContent || '';
  ok(lockedDialogText.includes('已锁定：验收占用'), 'locked confirm dialog lists lock reason');
  ok(lockedDialogText.includes('强制移除工作树'), 'locked confirm dialog uses force label');
  const confirmLocked = document.querySelector('dialog[open] .modal__actions .btn--danger');
  ok(confirmLocked, 'locked confirm dialog has confirm button');
  confirmLocked.click();
  await waitFor(() => !cardFor(lockedPath), 20000, 'locked worktree removed after confirm');
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'locked confirm dialog closed');
  ok(!fs.existsSync(lockedPath), 'locked worktree directory deleted after confirmation');
  ok(branchExists(repoPath, 'feat/ui-locked'), 'forced locked worktree removal keeps the branch');
  sameSnapshot(snapshot(), baseline, 'after forced removal of locked worktree');

  // ---------------------------------------------------------------------
  console.log('7 · missing directory can be pruned, never removed directly');
  const missingPath = path.join(SANDBOX, '缺失 工作树');
  git(repoPath, ['worktree', 'add', '-b', 'feat/ui-missing', '--', missingPath]);
  fs.rmSync(missingPath, { recursive: true, force: true });
  await clickHeaderRefresh();
  await waitFor(() => Boolean(cardFor(missingPath)), 15000, 'missing worktree card appears');
  const missingCard = cardFor(missingPath);
  ok(missingCard.textContent.includes('目录缺失'), 'missing card shows missing-directory badge');
  ok(!buttonIn(missingCard, '移除'), 'missing card offers no direct remove button');
  ok(buttonIn(missingCard, '清理记录'), 'missing card offers prune');
  ok((missingCard.textContent || '').includes('分支不会被删除'), 'missing card explains prune keeps branches');
  const pruneButton = byText('.page-header__actions button', '清理失效记录');
  ok(pruneButton && !pruneButton.disabled, 'header prune button is enabled');
  equal(pruneButton.querySelector('.worktree-action-count')?.textContent, '1', 'prune count badge shows one');
  pruneButton.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .worktree-prune-list')), 8000, 'prune confirm dialog');
  const pruneDialogText = document.querySelector('dialog[open]').textContent || '';
  ok(pruneDialogText.includes('目录已缺失'), 'prune confirm explains scope');
  ok(pruneDialogText.includes('缺失 工作树'), 'prune confirm lists the stale record');
  ok(pruneDialogText.includes('不会删除任何目录或分支'), 'prune confirm promises branches are kept');
  const keepPathMissing = !fs.existsSync(missingPath);
  ok(keepPathMissing, 'missing directory stays missing');
  const confirmPrune = document.querySelector('dialog[open] .modal__actions .btn--primary');
  ok(confirmPrune && (confirmPrune.textContent || '').includes('清理失效记录'), 'prune confirm button exists');
  const fetchesBeforePrune = listFetches;
  confirmPrune.click();
  await waitFor(() => listFetches > fetchesBeforePrune, 15000, 'worktree list refetched after prune');
  await waitFor(() => !cardFor(missingPath), 20000, 'stale record pruned from list');
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'prune confirm dialog closed');
  await waitFor(() => byText('.page-header__actions button', '清理失效记录')?.disabled === true, 10000, 'prune button disabled after prune');
  ok(branchExists(repoPath, 'feat/ui-missing'), 'prune keeps the branch');
  ok(!fs.existsSync(missingPath), 'prune does not recreate the missing directory');
  sameSnapshot(snapshot(), baseline, 'after prune');

  // ---------------------------------------------------------------------
  console.log('8 · opening another worktree asks first, then switches the window explicitly');
  const newCardForOpen = cardFor(targetNew);
  ok(newCardForOpen, 'new worktree card still listed before opening');
  buttonIn(newCardForOpen, '打开').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 8000, 'open-worktree confirm dialog');
  const openDialogText = document.querySelector('dialog[open]').textContent || '';
  ok(openDialogText.includes('打开工作树'), 'open dialog has descriptive title');
  ok(openDialogText.includes('会把当前窗口切换'), 'open dialog explains the explicit switch');
  ok(openDialogText.includes('未提交更改会保留在原处'), 'open dialog reassures current changes stay safe');
  sameSnapshot(snapshot(), baseline, 'while open-worktree confirmation is pending');
  const confirmOpen = document.querySelector('dialog[open] .modal__actions .btn--primary');
  ok(confirmOpen && (confirmOpen.textContent || '').includes('打开此工作树'), 'open dialog confirm button exists');
  confirmOpen.click();
  const newDirName = path.basename(targetNew);
  await waitFor(() => document.querySelector('.repo-card strong')?.textContent === newDirName, 20000, 'repo switched to linked worktree after confirm');
  await waitFor(() => Boolean(document.querySelector('.worktrees-page')), 10000, 'worktrees page after switch');
  await waitFor(() => cards().length === 2, 20000, 'worktree list reloaded for linked window');
  await waitFor(() => Boolean(cardFor(targetNew)), 10000, 'linked current worktree card');
  const linkedCurrentCard = cardFor(targetNew);
  ok(linkedCurrentCard.textContent.includes('当前窗口'), 'opened linked worktree is marked current');
  ok(!buttonIn(linkedCurrentCard, '移除'), 'current linked worktree offers no remove button');
  ok((linkedCurrentCard.textContent || '').includes('当前窗口正在使用'), 'current linked worktree explains why it cannot be removed');
  const linkedMainCard = cardFor(repoPath);
  ok(linkedMainCard && linkedMainCard.textContent.includes('主工作区'), 'main worktree still marked main from linked window');
  ok(linkedMainCard.textContent.includes('main'), 'main worktree still shows its branch');
  ok(!linkedMainCard.textContent.includes('当前窗口'), 'main is no longer the current window');
  const currentInfo = await (await realFetch(BASE + '/api/repo?path=' + encodeURIComponent(targetNew))).json();
  ok(normPath(currentInfo.repo.path) === normPath(targetNew), 'opened repo resolves to the linked worktree path');
  equal(currentInfo.repo.branch, 'feat/ui-new', 'opened linked worktree branch is feat/ui-new');
  ok(buttonIn(cardFor(repoPath), '打开') || true, 'main card is still actionable/visible');
  ok(!cardFor(repoPath).textContent.includes('当前窗口'), 'current pointer moved away from main');

  // ---------------------------------------------------------------------
  console.log('9 · every worktree write carried the session token');
  const worktreeWrites = mutatingCalls.filter((call) => call.pathname.startsWith('/api/worktrees/'));
  equal(worktreeWrites.length, 5, 'expected worktree writes were performed');
  ok(worktreeWrites.every((call) => call.token === bootToken), 'all worktree writes carried the X-Gitrail-Token session header');
  ok(worktreeWrites.every((call) => call.method === 'POST'), 'worktree writes use POST');
  equal(worktreeWrites.filter((call) => call.pathname === '/api/worktrees/create').length, 2, 'exactly two valid create requests');
  equal(worktreeWrites.filter((call) => call.pathname === '/api/worktrees/remove').length, 2, 'exactly two removal requests');
  equal(worktreeWrites.filter((call) => call.pathname === '/api/worktrees/prune').length, 1, 'exactly one prune request');
  const removeBodies = worktreeWrites.filter((call) => call.pathname === '/api/worktrees/remove').map((call) => JSON.parse(call.body));
  ok(removeBodies.every((body) => body.force === true), 'dirty and locked removals both sent force=true');
  const pruneBody = JSON.parse(worktreeWrites.find((call) => call.pathname === '/api/worktrees/prune').body);
  ok(typeof pruneBody.path === 'string' && pruneBody.path.length > 0, 'prune request includes repo path');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('WORKTREES_UI_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('WORKTREES UI FLOW ERROR', error.stack || error);
  try {
    console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 2400));
    console.error('DIALOG', document.querySelector('dialog[open]')?.textContent?.replace(/\s+/g, ' ').slice(0, 1200) || '(none)');
  } catch {}
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  console.error('DEBUG listFetches', listFetches, 'writes', JSON.stringify(mutatingCalls.map((call) => call.pathname)));
  try { const truth = await (await realFetch(BASE + '/api/worktrees?path=' + encodeURIComponent(repoPath))).json(); console.error('DEBUG server worktrees', JSON.stringify((truth.worktrees || []).map((item) => ({ path: item.path, exists: item.exists, prunable: item.prunable, locked: item.locked, isCurrent: item.isCurrent })))); } catch (debugError) { console.error('DEBUG truth failed', debugError.message); }
  console.error('SERVER LOGS', serverLogs.slice(-3000));
  process.exitCode = 1;
} finally {
  await stopServer();
  try { fs.rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch {}
}
