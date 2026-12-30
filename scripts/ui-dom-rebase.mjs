import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'w5-rebase');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, timeout = 30000, label = '') { const start = Date.now(); while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); } throw new Error('waitFor timeout: ' + label); }

const realFetch = globalThis.fetch.bind(globalThis);
async function apiGet(endpoint) { const response = await realFetch(BASE + '/api' + endpoint); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'API GET failed'); return data; }
async function apiPost(endpoint, body) { const response = await realFetch(BASE + '/api' + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, data: await response.json() }; }
function git(repo, args) { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr); return r.stdout.trim(); }
async function repoInfo(repo) { return (await apiGet('/repo?path=' + encodeURIComponent(repo))).repo; }
async function logSubjects(repo) { return git(repo, ['log', '--reverse', '--format=%s']).split(/\r?\n/).filter(Boolean); }

function initRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'w5-ui@example.test']);
  git(repo, ['config', 'user.name', 'W5 UI Test']);
  git(repo, ['config', 'core.autocrlf', 'false']);
}
function writeCommit(repo, file, content, message) {
  fs.writeFileSync(path.join(repo, file), content, 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}
function makeLinearRepo(name) {
  const repo = path.join(SANDBOX, name);
  initRepo(repo);
  const base = writeCommit(repo, 'base.txt', 'base\n', 'base: initialize');
  const c1 = writeCommit(repo, 'reader.txt', 'reader v1\n', 'feat: add reader');
  const c2 = writeCommit(repo, 'pane.css', '.pane { gap: 1px; }\n', 'fix: tune reader');
  const c3 = writeCommit(repo, 'roadmap.md', '# Roadmap\n', 'docs: add roadmap');
  const c4 = writeCommit(repo, 'cleanup.txt', 'cleanup\n', 'chore: final cleanup');
  return { repo, base, hashes: [c1, c2, c3, c4] };
}
function makeConflictRepo(name) {
  const repo = path.join(SANDBOX, name);
  initRepo(repo);
  writeCommit(repo, 'shared.txt', 'base\n', 'base: change shared file');
  writeCommit(repo, 'shared.txt', 'alpha\n', 'A: alpha change');
  writeCommit(repo, 'shared.txt', 'beta\n', 'B: beta change');
  writeCommit(repo, 'extra1.txt', 'c\n', 'C: add extra');
  writeCommit(repo, 'extra2.txt', 'd\n', 'D: add last');
  return repo;
}

let currentWindow = null;
let pageErrors = [];
async function openApp(repoPath, expectedRows = 5) {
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
  window.addEventListener('error', (event) => pageErrors.push('window.error: ' + (event.error?.stack || event.message)));
  const fetchWrapper = (input, init) => realFetch(typeof input === 'string' ? new URL(input, BASE).toString() : input.url, init);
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
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?w5=' + Date.now() + '-' + Math.random());
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 20000, 'timeline page');
  await waitFor(() => document.querySelectorAll('.commit-row').length === expectedRows, 20000, 'timeline commit rows ' + expectedRows);
}

function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function todoRows() { return Array.from(document.querySelectorAll('.rebase-todo-row')); }
function todoSubjects() { return todoRows().map((row) => row.querySelector('.rebase-todo-row__subject')?.textContent || ''); }
function rowBySubject(subject) { return todoRows().find((row) => (row.querySelector('.rebase-todo-row__subject')?.textContent || '').includes(subject)); }
function resultSubjects() { return Array.from(document.querySelectorAll('.rebase-result-row strong')).map((element) => element.textContent || ''); }
function setNativeValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? currentWindow.HTMLTextAreaElement.prototype : element.tagName === 'SELECT' ? currentWindow.HTMLSelectElement.prototype : currentWindow.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new currentWindow.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}
async function openRebaseFromHeader() {
  byText('.page-header__actions button', '历史工具').click();
  await waitFor(() => Boolean(byText('.dropdown-menu button', '交互式变基')), 3000, 'rebase in history tools');
  const button = byText('.dropdown-menu button', '交互式变基');
  ok(button, 'timeline has interactive rebase button');
  ok(!button.disabled, 'interactive rebase button is enabled');
  button.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-choose-list')), 10000, 'rebase choose list');
}
async function chooseStartingCommit(subject) {
  const row = Array.from(document.querySelectorAll('.rebase-choose-row')).find((item) => (item.textContent || '').includes(subject));
  ok(row, 'choose row contains ' + subject);
  ok(!row.disabled, 'choose row is enabled');
  row.click();
  await waitFor(() => { const button = byText('dialog[open] button', '编辑待办列表'); return button && !button.disabled; }, 5000, 'choose next enabled');
  byText('dialog[open] button', '编辑待办列表').click();
  await waitFor(() => document.querySelectorAll('.rebase-todo-row').length > 0, 10000, 'todo list opened');
}
function fireDrag(target, type, dataTransfer) {
  const event = new currentWindow.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  target.dispatchEvent(event);
}
async function dragRow(sourceRow, targetRow) {
  const store = {};
  const dataTransfer = { effectAllowed: '', dropEffect: '', setData(key, value) { store[key] = String(value); }, getData(key) { return store[key] || ''; } };
  const handle = sourceRow.querySelector('.rebase-todo-row__drag');
  ok(handle && handle.getAttribute('draggable') === 'true', 'todo row exposes a draggable handle');
  fireDrag(handle, 'dragstart', dataTransfer);
  await sleep(40);
  fireDrag(targetRow, 'dragover', dataTransfer);
  await sleep(40);
  fireDrag(targetRow, 'drop', dataTransfer);
  await sleep(40);
  fireDrag(handle, 'dragend', dataTransfer);
}
async function previewAndStart() {
  byText('dialog[open] button', '预览变更').click();
  await waitFor(() => Boolean(document.querySelector('.rebase-preview')), 10000, 'preview step');
}
async function waitDoneAndFinish() {
  await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 20000, 'done step');
  await waitFor(() => { const button = byText('dialog[open] button', '完成'); return Boolean(button) && !button.disabled; }, 5000, 'done button enabled');
  byText('dialog[open] button', '完成').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'modal closed after done');
}
async function setupConflictTodo(repo, options = {}) {
  await openApp(repo, 5);
  await openRebaseFromHeader();
  await chooseStartingCommit('A: alpha change');
  await waitFor(() => todoRows().length === 4, 10000, 'conflict todo rows');
  eq(todoSubjects().join('|'), 'A: alpha change|B: beta change|C: add extra|D: add last');
  const bRow = rowBySubject('B: beta change');
  bRow.querySelector('button[aria-label^="上移 "]').click();
  await waitFor(() => todoSubjects()[0] === 'B: beta change', 3000, 'B moved before A');
  const aRow = rowBySubject('A: alpha change');
  setNativeValue(aRow.querySelector('select.rebase-todo-row__action'), 'drop');
  await waitFor(() => aRow.getAttribute('data-rebase-action') === 'drop', 3000, 'A set to drop');
  let expectedResult = 'B: beta change|C: add extra|D: add last';
  if (options.rewordC) {
    const cRow = rowBySubject('C: add extra');
    setNativeValue(cRow.querySelector('select.rebase-todo-row__action'), 'reword');
    await waitFor(() => Boolean(cRow.querySelector('textarea[data-rebase-field="reword"]')), 5000, 'conflict scenario reword field');
    setNativeValue(cRow.querySelector('textarea[data-rebase-field="reword"]'), 'C: add extra reworded after conflict');
    expectedResult = 'B: beta change|C: add extra reworded after conflict|D: add last';
  }
  await previewAndStart();
  eq(resultSubjects().join('|'), expectedResult, 'preview predicts reordered result');
  byText('dialog[open] button', '开始变基').click();
  await waitFor(() => Boolean(document.querySelector('.changes-page')), 30000, 'conflict navigates to changes');
  await waitFor(() => Boolean(document.querySelector('.op-banner')), 10000, 'operation banner appears');
  const banner = document.querySelector('.op-banner');
  ok((banner.textContent || '').includes('变基进行中'), 'banner says rebase in progress');
  ok((banner.textContent || '').includes('第 1/4 步'), 'banner shows rebase step');
  ok((banner.textContent || '').includes('1 个冲突'), 'banner shows conflict count');
  ok((banner.textContent || '').includes('B: beta change'), 'banner shows conflicting commit subject');
  ok((banner.textContent || '').includes('pick'), 'banner shows todo action');
  const info = await repoInfo(repo);
  eq(info.operation?.type, 'rebase'); ok(info.operation?.interactive, 'operation state marked interactive');
  eq(info.counts.conflicted, 1);
}

try {
  console.log('1 · reorder through todo, preview, execute');
  {
    const { repo } = makeLinearRepo('linear');
    await openApp(repo, 5);
    const headBefore = (await repoInfo(repo)).head.hash;
    await openRebaseFromHeader();
    eq(document.querySelectorAll('.rebase-choose-row').length, 5, 'choose list shows all branch commits');
    const rootRow = Array.from(document.querySelectorAll('.rebase-choose-row')).find((item) => (item.textContent || '').includes('base: initialize'));
    ok(rootRow && rootRow.disabled, 'root commit cannot be chosen as rebase start');
    await chooseStartingCommit('feat: add reader');
    await waitFor(() => todoRows().length === 4, 10000, 'todo rows 4');
    eq(todoSubjects().join('|'), 'feat: add reader|fix: tune reader|docs: add roadmap|chore: final cleanup');
    const docsRow = rowBySubject('docs: add roadmap');
    docsRow.querySelector('button[aria-label^="上移 "]').click();
    await waitFor(() => todoSubjects()[2] === 'docs: add roadmap', 3000, 'docs moved up');
    eq(todoSubjects().join('|'), 'feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup');
    await previewAndStart();
    eq((await repoInfo(repo)).head.hash, headBefore, 'preview does not modify history');
    eq(resultSubjects().join('|'), 'feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup', 'preview shows reordered history');
    ok(document.querySelector('.rebase-summary').textContent.includes('已重排'), 'preview summary marks reordered');
    byText('dialog[open] button', '开始变基').click();
    await waitFor(async () => (await repoInfo(repo)).head.hash !== headBefore, 30000, 'reorder completed');
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 10000, 'done step');
    eq((await logSubjects(repo)).join('|'), 'base: initialize|feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup');
    await waitDoneAndFinish();
    await waitFor(() => {
      const subjects = Array.from(document.querySelectorAll('.commit-row__subject')).map((element) => element.textContent);
      return subjects.join('|') === 'chore: final cleanup|docs: add roadmap|fix: tune reader|feat: add reader|base: initialize';
    }, 10000, 'timeline refreshed to the rebased order (stale history must not win)');
    eq(Array.from(document.querySelectorAll('.commit-row__subject')).map((element) => element.textContent).join('|'), 'chore: final cleanup|docs: add roadmap|fix: tune reader|feat: add reader|base: initialize', 'timeline reflects the new history, not a late pre-rebase response');
    eq((await repoInfo(repo)).operation, null);
    console.log('  reorder passed, checks=' + checks);
  }

  console.log('1b · drag reorder and keyboard-equivalent move buttons');
  {
    const { repo } = makeLinearRepo('drag-order');
    await openApp(repo, 5);
    await openRebaseFromHeader();
    await chooseStartingCommit('feat: add reader');
    await waitFor(() => todoRows().length === 4, 10000, 'todo rows for drag');
    eq(todoSubjects().join('|'), 'feat: add reader|fix: tune reader|docs: add roadmap|chore: final cleanup');
    const docsRow = rowBySubject('docs: add roadmap');
    await dragRow(docsRow, rowBySubject('feat: add reader'));
    await waitFor(() => todoSubjects()[0] === 'docs: add roadmap', 3000, 'drag moved docs to first position');
    eq(todoSubjects().join('|'), 'docs: add roadmap|feat: add reader|fix: tune reader|chore: final cleanup', 'drag reorder updates todo order');
    const movedRow = rowBySubject('docs: add roadmap');
    ok(movedRow.querySelector('button[aria-label^="下移 "]'), 'keyboard-equivalent move buttons remain after drag');
    movedRow.querySelector('button[aria-label^="下移 "]').click();
    await waitFor(() => todoSubjects()[1] === 'docs: add roadmap', 3000, 'button moved docs back down');
    eq(todoSubjects().join('|'), 'feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup', 'button keyboard equivalent matches drag reordering');
    await previewAndStart();
    eq(resultSubjects().join('|'), 'feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup', 'preview uses the drag/button reordered todo');
    byText('dialog[open] button', '开始变基').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 20000, 'drag order rebase done');
    eq((await logSubjects(repo)).join('|'), 'base: initialize|feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup', 'dragged order is applied by Git');
    await waitDoneAndFinish();
    console.log('  drag reorder passed, checks=' + checks);
  }

  console.log('2 · reword through todo editor');
  {
    const repo = path.join(SANDBOX, 'linear');
    await openApp(repo, 5);
    await openRebaseFromHeader();
    await chooseStartingCommit('feat: add reader');
    await waitFor(() => todoRows().length === 4, 10000, 'todo rows for reword');
    const fixRow = rowBySubject('fix: tune reader');
    setNativeValue(fixRow.querySelector('select.rebase-todo-row__action'), 'reword');
    await waitFor(() => Boolean(fixRow.querySelector('textarea[data-rebase-field="reword"]')), 5000, 'reword textarea');
    const textarea = fixRow.querySelector('textarea[data-rebase-field="reword"]');
    eq(textarea.value, 'fix: tune reader', 'reword field is prefilled with the original message');
    setNativeValue(textarea, 'fix: reader refined\n\nClarifies spacing and focus.');
    await waitFor(() => textarea.value.includes('reader refined'), 3000, 'reword value state');
    await previewAndStart();
    ok(resultSubjects().includes('fix: reader refined'), 'preview shows the reworded subject');
    ok(document.querySelector('.rebase-result-list').textContent.includes('原题：fix: tune reader'), 'preview shows original subject');
    byText('dialog[open] button', '开始变基').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 20000, 'reword done');
    eq((await logSubjects(repo)).join('|'), 'base: initialize|feat: add reader|docs: add roadmap|fix: reader refined|chore: final cleanup');
    eq(git(repo, ['show', '-s', '--format=%B', 'HEAD~1']).replace(/\r\n/g, '\n').trim(), 'fix: reader refined\n\nClarifies spacing and focus.');
    await waitDoneAndFinish();
    console.log('  reword passed, checks=' + checks);
  }

  console.log('3 · squash group with custom combined message');
  {
    const repo = path.join(SANDBOX, 'linear');
    await openApp(repo, 5);
    await openRebaseFromHeader();
    await chooseStartingCommit('feat: add reader');
    await waitFor(() => todoRows().length === 4, 10000, 'todo rows for squash');
    const docsRow = rowBySubject('docs: add roadmap');
    setNativeValue(docsRow.querySelector('select.rebase-todo-row__action'), 'squash');
    await waitFor(() => Boolean(docsRow.querySelector('textarea[data-rebase-field="squash-message"]')), 5000, 'squash message textarea');
    const textarea = docsRow.querySelector('textarea[data-rebase-field="squash-message"]');
    ok(textarea.value.includes('feat: add reader') && textarea.value.includes('docs: add roadmap'), 'squash message starts as combined default');
    setNativeValue(textarea, 'feat: reader documentation\n\nCombines the reader and roadmap work.');
    await previewAndStart();
    eq(resultSubjects().length, 3, 'preview result has 3 commits');
    eq(resultSubjects()[0], 'feat: reader documentation');
    ok(document.querySelector('.rebase-summary').textContent.includes('压缩'), 'preview summary shows squash count');
    byText('dialog[open] button', '开始变基').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 20000, 'squash done');
    eq((await logSubjects(repo)).join('|'), 'base: initialize|feat: reader documentation|fix: reader refined|chore: final cleanup');
    eq(git(repo, ['show', '-s', '--format=%B', 'HEAD~2']).replace(/\r\n/g, '\n').trim(), 'feat: reader documentation\n\nCombines the reader and roadmap work.');
    await waitDoneAndFinish();
    console.log('  squash passed, checks=' + checks);
  }

  console.log('4 · drop commit through todo editor');
  {
    const repo = path.join(SANDBOX, 'linear');
    await openApp(repo, 4);
    await openRebaseFromHeader();
    await chooseStartingCommit('feat: reader documentation');
    await waitFor(() => todoRows().length === 3, 10000, 'todo rows for drop');
    const choreRow = rowBySubject('chore: final cleanup');
    setNativeValue(choreRow.querySelector('select.rebase-todo-row__action'), 'drop');
    await waitFor(() => choreRow.getAttribute('data-rebase-action') === 'drop', 3000, 'drop state applied');
    await previewAndStart();
    eq(resultSubjects().join('|'), 'feat: reader documentation|fix: reader refined', 'preview excludes dropped commit');
    ok(document.querySelector('.rebase-summary').textContent.includes('删除'), 'preview summary shows drop count');
    byText('dialog[open] button', '开始变基').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 20000, 'drop done');
    eq((await logSubjects(repo)).join('|'), 'base: initialize|feat: reader documentation|fix: reader refined');
    ok(!fs.existsSync(path.join(repo, 'cleanup.txt')), 'dropped commit file is gone');
    await waitDoneAndFinish();
    console.log('  drop passed, checks=' + checks);
  }

  console.log('4b · restore pre-rebase state from completion screen');
  {
    const { repo } = makeLinearRepo('recover');
    const originalHead = git(repo, ['rev-parse', 'HEAD']);
    await openApp(repo, 5);
    await openRebaseFromHeader();
    await chooseStartingCommit('feat: add reader');
    await waitFor(() => todoRows().length === 4, 10000, 'todo rows for recovery');
    const choreRow = rowBySubject('chore: final cleanup');
    setNativeValue(choreRow.querySelector('select.rebase-todo-row__action'), 'drop');
    await previewAndStart();
    byText('dialog[open] button', '开始变基').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 20000, 'recovery setup done');
    const recoverButton = byText('dialog[open] button', '恢复变基前状态');
    ok(recoverButton, 'recovery button is available after success');
    await waitFor(() => !recoverButton.disabled, 15000, 'recovery button enabled');
    recoverButton.click();
    await waitFor(() => Boolean(byText('dialog[open] button', '确认恢复')), 3000, 'recovery confirmation');
    ok(document.querySelector('dialog[open]').textContent.includes('丢弃本次变基产生的新历史'), 'recovery warns about discarding new history');
    byText('dialog[open] button', '确认恢复').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'dialog closed after recovery');
    await waitFor(async () => (await repoInfo(repo)).head.hash === originalHead, 15000, 'recovered original head');
    eq((await logSubjects(repo)).join('|'), 'base: initialize|feat: add reader|fix: tune reader|docs: add roadmap|chore: final cleanup');
    eq((await repoInfo(repo)).operation, null);
    console.log('  recover passed, checks=' + checks);
  }

  console.log('4c · dirty worktree shows blocker instead of starting');
  {
    const { repo } = makeLinearRepo('blocked');
    fs.appendFileSync(path.join(repo, 'base.txt'), 'uncommitted\n', 'utf8');
    await openApp(repo, 5);
    await openRebaseFromHeader();
    const row = Array.from(document.querySelectorAll('.rebase-choose-row')).find((item) => (item.textContent || '').includes('feat: add reader'));
    row.click();
    await waitFor(() => { const button = byText('dialog[open] button', '编辑待办列表'); return button && !button.disabled; }, 5000, 'blocked choose enabled');
    byText('dialog[open] button', '编辑待办列表').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-blockers')), 10000, 'blocked screen');
    ok(document.querySelector('dialog[open]').textContent.includes('未提交的更改'), 'blocker explains dirty worktree');
    eq((await repoInfo(repo)).operation, null, 'blocked start does not create an operation');
    byText('dialog[open] button', '关闭').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'blocked dialog closed');
    console.log('  blocked state passed, checks=' + checks);
  }

  console.log('4d · persistent rebase backup discovery and confirmation after refresh');
  {
    const { repo } = makeLinearRepo('persist-recover');
    const originalHead = git(repo, ['rev-parse', 'HEAD']);
    const originalLog = await logSubjects(repo);
    await openApp(repo, 5);
    await openRebaseFromHeader();
    await chooseStartingCommit('feat: add reader');
    await waitFor(() => todoRows().length === 4, 10000, 'todo rows for persistent recovery');
    const choreRow = rowBySubject('chore: final cleanup');
    setNativeValue(choreRow.querySelector('select.rebase-todo-row__action'), 'drop');
    await previewAndStart();
    byText('dialog[open] button', '开始变基').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-done')), 20000, 'persistent recovery setup done');
    await waitDoneAndFinish();
    await waitFor(() => Boolean(document.querySelector('.rebase-backup-banner')), 10000, 'timeline persists rebase backup entry after closing modal');
    ok(document.querySelector('.rebase-backup-banner').textContent.includes('发现 1 个变基前备份'), 'timeline entry announces the persisted backup');
    // A brand-new window simulates a full page refresh; no in-memory completion state exists.
    await openApp(repo, 4);
    await waitFor(() => Boolean(document.querySelector('.rebase-backup-banner')), 10000, 'fresh window discovers the persisted backup from the repository');
    ok(document.querySelector('.rebase-backup-banner').textContent.includes(originalHead.slice(0, 7)), 'fresh window shows the original HEAD on the persistent entry');
    byText('.rebase-backup-banner button', '查看变基备份').click();
    await waitFor(() => Boolean(document.querySelector('.recovery-page')), 10000, 'timeline entry navigates to recovery center');
    await waitFor(() => Boolean(document.querySelector('.recovery-card--rebase')), 15000, 'recovery center lists persisted rebase backup');
    const rebaseCard = document.querySelector('.recovery-card--rebase');
    ok(rebaseCard.textContent.includes(originalHead.slice(0, 7)), 'rebase backup card identifies the pre-rebase commit');
    ok(rebaseCard.textContent.includes('可恢复'), 'rebase backup card marks the backup restorable');
    byText('.recovery-card--rebase button', '恢复变基前状态').click();
    await waitFor(() => { const dialog = document.querySelector('dialog[open]'); return Boolean(dialog) && dialog.textContent.includes('恢复变基前的状态'); }, 5000, 'rebase recovery confirmation dialog');
    const confirmDialog = document.querySelector('dialog[open]');
    ok(confirmDialog.textContent.includes('丢弃本次变基产生的新历史'), 'rebase recovery confirmation warns about rewritten history');
    byText('dialog[open] button', '确认恢复变基前状态').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'rebase recovery confirmation closes');
    await waitFor(async () => (await repoInfo(repo)).head.hash === originalHead, 15000, 'fresh window recovery restores original HEAD');
    eq(git(repo, ['rev-parse', 'HEAD']), originalHead, 'persistent recovery restores the exact original HEAD');
    eq((await logSubjects(repo)).join('|'), originalLog.join('|'), 'persistent recovery restores the original history');
    await waitFor(() => !document.querySelector('.recovery-card--rebase'), 10000, 'recovered rebase backup disappears from recovery center');
    console.log('  persistent rebase recovery passed, checks=' + checks);
  }

  console.log('5 · conflict abort restores original HEAD from operation banner');
  {
    const repo = makeConflictRepo('conflict-abort');
    const originalHead = git(repo, ['rev-parse', 'HEAD']);
    await setupConflictTodo(repo);
    byText('.op-banner__actions button', '中止').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'abort confirm dialog');
    ok(document.querySelector('dialog[open]').textContent.includes('中止变基'), 'abort confirm copy');
    document.querySelector('dialog[open] .modal__actions .btn--danger').click();
    await waitFor(async () => (await repoInfo(repo)).operation === null, 20000, 'abort finished');
    eq((await repoInfo(repo)).head.hash, originalHead, 'abort restored original HEAD');
    eq(git(repo, ['rev-parse', 'HEAD']), originalHead);
    eq((await logSubjects(repo)).join('|'), 'base: change shared file|A: alpha change|B: beta change|C: add extra|D: add last');
    eq((await repoInfo(repo)).counts.conflicted, 0);
    eq(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'beta\n', 'conflict content restored by abort');
    await waitFor(() => !document.querySelector('.op-banner'), 5000, 'banner gone after abort');
    console.log('  conflict abort passed, checks=' + checks);
  }

  console.log('6 · conflict skip through operation banner');
  {
    const repo = makeConflictRepo('conflict-skip');
    await setupConflictTodo(repo);
    byText('.op-banner__actions button', '跳过此提交').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'skip confirm dialog');
    document.querySelector('dialog[open] .modal__actions .btn--danger').click();
    await waitFor(async () => (await repoInfo(repo)).operation === null, 20000, 'skip finished');
    eq((await logSubjects(repo)).join('|'), 'base: change shared file|C: add extra|D: add last', 'conflicted B skipped and dropped A removed');
    await waitFor(() => !document.querySelector('.op-banner'), 5000, 'banner gone after skip');
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-recovery')), 10000, 'skip completion recovery dialog');
    ok(document.querySelector('dialog[open] .rebase-recovery').textContent.includes('恢复变基前状态'), 'skip completion exposes the backup restore action');
    byText('dialog[open] button', '完成').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'skip completion dialog closed');
    console.log('  conflict skip passed, checks=' + checks);
  }

  console.log('7 · conflict resolve + continue through operation banner');
  {
    const repo = makeConflictRepo('conflict-continue');
    const originalHead = git(repo, ['rev-parse', 'HEAD']);
    const originalLog = await logSubjects(repo);
    await setupConflictTodo(repo, { rewordC: true });
    await waitFor(() => Boolean(document.querySelector('.conflict-banner__actions button')), 15000, 'conflict action banner');
    const theirs = byText('.conflict-banner__actions button', '采用传入版本');
    ok(theirs, 'theirs resolve button exists');
    theirs.click();
    await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'resolve confirm dialog');
    const resolveButton = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => (button.textContent || '').includes('采用并标记已解决'));
    ok(resolveButton, 'resolve confirm button');
    resolveButton.click();
    await waitFor(async () => (await repoInfo(repo)).counts.conflicted === 0, 20000, 'conflict resolved');
    await waitFor(() => Boolean(byText('.op-banner__actions button', '继续变基')), 10000, 'continue button appears');
    byText('.op-banner__actions button', '继续变基').click();
    await waitFor(async () => (await repoInfo(repo)).operation === null, 20000, 'continue finished');
    eq((await logSubjects(repo)).join('|'), 'base: change shared file|B: beta change|C: add extra reworded after conflict|D: add last');
    eq(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'beta\n');
    await waitFor(() => !document.querySelector('.op-banner'), 5000, 'banner gone after continue');
    await waitFor(() => Boolean(document.querySelector('dialog[open] .rebase-recovery')), 10000, 'continue completion recovery dialog');
    ok(document.querySelector('dialog[open] .rebase-recovery').textContent.includes('恢复变基前状态'), 'continue completion exposes the backup restore action');
    byText('dialog[open] button', '恢复变基前状态').click();
    await waitFor(() => Boolean(byText('dialog[open] button', '确认恢复')), 3000, 'completion recover confirmation');
    ok(document.querySelector('dialog[open] .rebase-recovery').textContent.includes('丢弃本次变基产生的新历史'), 'completion recovery warns about discarding new history');
    byText('dialog[open] button', '确认恢复').click();
    await waitFor(() => !document.querySelector('dialog[open]'), 10000, 'completion recovery closed');
    await waitFor(async () => (await repoInfo(repo)).head.hash === originalHead, 15000, 'completion recovery restored original head');
    eq(git(repo, ['rev-parse', 'HEAD']), originalHead, 'backup from continue completion restores HEAD');
    eq((await logSubjects(repo)).join('|'), originalLog.join('|'), 'backup from continue completion restores original history');
    console.log('  conflict continue passed, checks=' + checks);
  }

  console.log('8 · skip guard rejects skipping a squash/fixup group leader');
  {
    const repo = makeConflictRepo('conflict-skip-guard');
    const originalHead = git(repo, ['rev-parse', 'HEAD']);
    const originalLog = await logSubjects(repo);
    await openApp(repo, 5);
    await openRebaseFromHeader();
    await chooseStartingCommit('A: alpha change');
    await waitFor(() => todoRows().length === 4, 10000, 'guard todo rows');
    const bRow = rowBySubject('B: beta change');
    bRow.querySelector('button[aria-label^="上移 "]').click();
    await waitFor(() => todoSubjects()[0] === 'B: beta change', 3000, 'guard B moved before A');
    const aRow = rowBySubject('A: alpha change');
    setNativeValue(aRow.querySelector('select.rebase-todo-row__action'), 'drop');
    await waitFor(() => aRow.getAttribute('data-rebase-action') === 'drop', 3000, 'guard A set to drop');
    const cRow = rowBySubject('C: add extra');
    setNativeValue(cRow.querySelector('select.rebase-todo-row__action'), 'squash');
    await waitFor(() => cRow.getAttribute('data-rebase-action') === 'squash', 3000, 'guard C set to squash');
    await previewAndStart();
    eq(resultSubjects().join('|'), 'B: beta change|D: add last', 'guard preview folds C into the leader B');
    byText('dialog[open] button', '开始变基').click();
    await waitFor(() => Boolean(document.querySelector('.changes-page')), 30000, 'guard conflict navigates to changes');
    await waitFor(() => Boolean(document.querySelector('.op-banner')), 10000, 'guard operation banner');
    const before = await repoInfo(repo);
    eq(before.operation?.type, 'rebase', 'guard case is paused in rebase');
    ok(before.operation?.interactive, 'guard case is an interactive rebase');
    eq(before.operation?.current?.action, 'pick', 'guard stops on the pick leader');
    const pausedHead = before.head.hash;
    byText('.op-banner__actions button', '跳过此提交').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'guard skip confirm dialog');
    document.querySelector('dialog[open] .modal__actions .btn--danger').click();
    await waitFor(() => { const d = document.querySelector('dialog[open]'); return Boolean(d) && (d.textContent || '').includes('不能直接跳过'); }, 10000, 'guard skip rejection message');
    ok(document.querySelector('dialog[open]').textContent.includes('squash/fixup'), 'guard rejection explains the squash/fixup group');
    const after = await repoInfo(repo);
    eq(after.operation?.type, 'rebase', 'rejected skip keeps the rebase in progress');
    ok(after.operation?.interactive, 'rejected skip keeps the interactive state');
    eq(after.operation?.current?.action, 'pick', 'rejected skip keeps the stopped leader');
    eq(after.head.hash, pausedHead, 'rejected skip does not move HEAD');
    eq(git(repo, ['rev-parse', 'refs/heads/main']), originalHead, 'rejected skip leaves the branch pointer untouched');
    const cancelButton = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => (button.textContent || '').includes('取消'));
    ok(cancelButton, 'guard dialog has a cancel action');
    await waitFor(() => { const b = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => (button.textContent || '').includes('取消')); return Boolean(b) && !b.disabled; }, 5000, 'guard dialog cancel enabled after refresh');
    Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => (button.textContent || '').includes('取消')).click();
    await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'guard dialog closed');
    byText('.op-banner__actions button', '中止').click();
    await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'guard abort confirmation');
    document.querySelector('dialog[open] .modal__actions .btn--danger').click();
    await waitFor(async () => (await repoInfo(repo)).operation === null, 20000, 'guard abort finished');
    eq(git(repo, ['rev-parse', 'HEAD']), originalHead, 'guard abort restores original HEAD');
    eq((await logSubjects(repo)).join('|'), originalLog.join('|'), 'guard abort restores original history');
    console.log('  skip group-leader guard passed, checks=' + checks);
  }

  eq(pageErrors.length, 0, 'no captured page errors: ' + pageErrors.slice(0, 4).join(' | '));
  console.log('REBASE UI CHECKS PASSED: ' + checks);
} catch (error) {
  console.error('UI REBASE FLOW ERROR', error.stack || error);
  if (currentWindow) console.error('BODY', currentWindow.document.body.textContent.replace(/\s+/g, ' ').slice(0, 2500));
  console.error('CAPTURED ERRORS', pageErrors.slice(0, 8));
  process.exitCode = 1;
}
