import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';
import { runGit } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'w3-ui');
const repoPath = path.join(SANDBOX, 'repo');
const realFetch = globalThis.fetch.bind(globalThis);
let uiSessionToken = null;
async function authHeaders() {
  if (uiSessionToken === null) {
    try { const response = await realFetch(BASE + '/api/bootstrap'); uiSessionToken = response.ok ? ((await response.json()).sessionToken || '') : ''; } catch { uiSessionToken = ''; }
  }
  return uiSessionToken ? { 'X-Gitrail-Token': uiSessionToken } : {};
}
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, timeout = 30000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); }
  throw new Error('waitFor timeout: ' + label);
}
async function apiGet(endpoint) { const response = await realFetch(BASE + '/api' + endpoint); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'API GET failed'); return data; }
async function apiPost(endpoint, body) { const response = await realFetch(BASE + '/api' + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders()) }, body: JSON.stringify(body) }); const data = await response.json(); return { status: response.status, data }; }
const enc = encodeURIComponent(repoPath);
async function repoInfo() { return (await apiGet('/repo?path=' + enc)).repo; }
async function statusInfo() { return apiGet('/status?path=' + enc); }
function git(...args) { return runGit(repoPath, args); }
async function gitOk(...args) { const result = await git(...args); if (!result.ok) throw new Error('git ' + args.join(' ') + ' failed: ' + result.output); return result; }
function writeFile(name, value) { fs.writeFileSync(path.join(repoPath, name), value, 'utf8'); }
function readFile(name) { return fs.readFileSync(path.join(repoPath, name), 'utf8'); }

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let setup = await apiPost('/repos/init', { path: repoPath, initialBranch: 'main' });
if (setup.status !== 200) throw new Error('init failed ' + JSON.stringify(setup));
await gitOk('config', 'user.name', 'W3 UI Test');
await gitOk('config', 'user.email', 'w3-ui@example.test');
await gitOk('config', 'core.autocrlf', 'false');
const base = Array.from({ length: 24 }, (_, index) => 'line ' + (index + 1)).join('\n') + '\n';
writeFile('story.txt', base);
await gitOk('add', '.');
await gitOk('commit', '-m', 'base');

let window; let errors = [];
function boot() {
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
  return import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now()).then(() => jsName);
}
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function clickNav(label) { const button = byText('.nav-item', label); ok(button, 'nav item ' + label); button.click(); }
async function refreshChanges() {
  const button = byText('.page-header__actions button', '刷新');
  ok(button, 'changes refresh button');
  await waitFor(() => !button.disabled, 15000, 'previous refresh finished');
  button.click();
  await waitFor(() => button.getAttribute('aria-busy') === 'true', 5000, 'refresh started');
  await waitFor(() => !button.disabled && button.getAttribute('aria-busy') === 'false', 15000, 'changes refresh completed');
}
function setInputValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}

try {
  // Two well-separated edits in one file -> two hunks.
  const v2 = base.replace('line 2\n', 'line two changed\n').replace('line 22\n', 'line twenty-two changed\n');
  writeFile('story.txt', v2);
  await boot();
  await waitFor(() => Boolean(document.querySelector('.changes-page')), 15000, 'changes page');
  await waitFor(() => document.querySelectorAll('.diff-hunk').length === 2, 30000, 'two hunks rendered');
  await waitFor(() => Boolean(document.querySelector('.hunk-selection-bar')), 5000, 'hunk selection bar');
  console.log('scenario A: two hunks rendered', document.querySelector('.diff-panel__meta').textContent.replace(/\s+/g, ' ').trim());

  const firstHunk = document.querySelectorAll('.diff-hunk')[0];
  const stageFirst = Array.from(firstHunk.querySelectorAll('.diff-hunk__action')).find((button) => button.textContent.includes('暂存此块'));
  ok(stageFirst, 'first hunk has 暂存此块 action');
  ok(Array.from(document.querySelectorAll('.diff-hunk__action')).some((b) => b.textContent.includes('丢弃此块')), 'unstable hunk has 丢弃此块 action');
  stageFirst.click();
  await waitFor(async () => (await statusInfo()).counts.staged === 1, 30000, 'first hunk staged');
  let stagedDiff = await apiGet('/diff?path=' + enc + '&file=story.txt&staged=1');
  ok(stagedDiff.patch.includes('line two changed') && !stagedDiff.patch.includes('line twenty-two changed'), 'first commit contains only first hunk');
  await waitFor(() => Boolean(document.querySelector('.diff-hunk')) && document.querySelectorAll('.diff-hunk').length === 1, 30000, 'remaining unstaged hunk after partial stage');
  ok(document.querySelector('.diff-hunk').textContent.includes('line twenty-two changed'), 'remaining diff is the second hunk');

  await waitFor(() => Boolean(document.querySelector('#commit-title')), 3000, 'commit form');
  setInputValue(document.querySelector('#commit-title'), 'hunk: first part');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 5000, 'commit enabled after partial stage');
  document.querySelector('.commit-submit').click();
  await waitFor(async () => (await repoInfo()).head?.subject === 'hunk: first part', 30000, 'first commit via UI');
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 15000, 'timeline after first commit');
  const afterFirst = await git('show', 'HEAD:story.txt');
  ok(afterFirst.stdout.includes('line two changed') && !afterFirst.stdout.includes('line twenty-two changed'), 'first commit tree has only hunk 1');
  equal(readFile('story.txt'), v2, 'working tree still holds both edits after first commit');

  clickNav('变更');
  await waitFor(() => Boolean(document.querySelector('.changes-page')), 15000, 'back to changes');
  await waitFor(() => document.querySelectorAll('.diff-hunk').length === 1 && document.querySelector('.diff-hunk').textContent.includes('line twenty-two changed'), 30000, 'remaining second hunk on changes page');
  const stageSecond = Array.from(document.querySelector('.diff-hunk').querySelectorAll('.diff-hunk__action')).find((button) => button.textContent.includes('暂存此块'));
  ok(stageSecond, 'remaining hunk has 暂存此块 action');
  stageSecond.click();
  await waitFor(async () => (await statusInfo()).counts.staged === 1, 30000, 'remaining hunk staged');
  setInputValue(document.querySelector('#commit-title'), 'hunk: second part');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 10000, 'second commit enabled after staging remaining hunk');
  document.querySelector('.commit-submit').click();
  await waitFor(async () => (await repoInfo()).head?.subject === 'hunk: second part', 30000, 'second commit via UI');
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 15000, 'timeline after second commit');
  const log = await git('log', '-3', '--format=%s');
  ok(log.stdout.includes('hunk: second part') && log.stdout.includes('hunk: first part'), 'two commits made from one file');
  const afterSecond = await git('show', 'HEAD:story.txt');
  ok(afterSecond.stdout.includes('line two changed') && afterSecond.stdout.includes('line twenty-two changed'), 'final tree includes both edits');
  equal((await statusInfo()).counts.changed, 0, 'worktree clean after two commits');


  // ── Scenario B · line-level discard, stage and hunk unstage ─────────────
  const v3 = v2.replace('line 4\n', 'line 4 enhanced\n').replace('line 6\n', 'line 6 enhanced\n');
  writeFile('story.txt', v3);
  clickNav('变更');
  await waitFor(() => Boolean(document.querySelector('.changes-page')), 15000, 'changes for line-level scenario');
  await waitFor(() => document.querySelectorAll('.diff-hunk').length === 1 && document.querySelectorAll('.diff-line--selectable input[type=checkbox]').length === 4, 30000, 'one hunk with four change-line checkboxes');
  const changeCheckbox = (kind, needle) => {
    const rows = Array.from(document.querySelectorAll('.diff-line--' + kind + '.diff-line--selectable'));
    const row = rows.find((candidate) => (candidate.querySelector('.diff-text')?.textContent || '').includes(needle));
    return row ? row.querySelector('input[type=checkbox]') : null;
  };
  const delLine4 = changeCheckbox('del', 'line 4');
  const addLine4 = changeCheckbox('add', 'line 4 enhanced');
  ok(delLine4 && addLine4, 'line 4 deletion and addition each have a selection checkbox');
  // Let the W6 debounced auto-refresh from the file write settle before selecting lines.
  await sleep(700);
  delLine4.click();
  await waitFor(() => document.querySelector('.hunk-selection-bar__copy strong').textContent.includes('1 行已选'), 3000, 'line 4 deletion selected');
  changeCheckbox('add', 'line 4 enhanced').click();
  await waitFor(() => document.querySelector('.hunk-selection-bar__copy strong').textContent.includes('2 行已选'), 3000, 'two lines selected');
  ok(document.querySelector('.hunk-selection-bar__copy').textContent.includes('涉及 1 个差异块'), 'selection summary names one hunk');
  const discardSelected = Array.from(document.querySelectorAll('.hunk-selection-bar__actions button')).find((button) => button.textContent.includes('丢弃所选'));
  ok(discardSelected && !discardSelected.disabled, 'discard selected is enabled');
  discardSelected.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'line discard confirmation dialog');
  ok(document.querySelector('dialog[open]').textContent.includes('2 行未暂存改动'), 'discard dialog reports selected line count');
  document.querySelector('dialog[open] .modal__actions .btn--danger').click();
  await waitFor(async () => (await statusInfo()).counts.unstaged === 1, 30000, 'line-level discard completed');
  const expectedAfterLineDiscard = v2.replace('line 6\n', 'line 6 enhanced\n');
  await waitFor(() => readFile('story.txt') === expectedAfterLineDiscard, 5000, 'discard restores only selected pair');
  ok(readFile('story.txt').includes('line 4\n') && readFile('story.txt').includes('line 6 enhanced'), 'unselected line change survives line-level discard');
  await waitFor(() => Boolean(document.querySelector('.diff-hunk')) && document.querySelector('.diff-hunk').textContent.includes('line 6 enhanced') && !document.querySelector('.diff-hunk').textContent.includes('line 4 enhanced'), 10000, 'diff refreshed after line discard');
  await waitFor(() => document.querySelector('.hunk-selection-bar__copy strong').textContent.includes('按块或按行选择'), 5000, 'selection cleared after line discard');

  // Stage just the remaining line pair, then undo that stage with the hunk action.
  await waitFor(() => Boolean(changeCheckbox('del', 'line 6')) && Boolean(changeCheckbox('add', 'line 6 enhanced')), 10000, 'remaining line checkboxes re-rendered');
  // W6 auto-refresh is debounced; let a pending watcher refresh settle before selecting lines.
  await sleep(700);
  changeCheckbox('del', 'line 6').click();
  await waitFor(() => document.querySelector('.hunk-selection-bar__copy strong').textContent.includes('1 行已选'), 3000, 'line 6 deletion selected');
  changeCheckbox('add', 'line 6 enhanced').click();
  await waitFor(() => document.querySelector('.hunk-selection-bar__copy strong').textContent.includes('2 行已选'), 3000, 'remaining lines selected');
  const stageSelected = Array.from(document.querySelectorAll('.hunk-selection-bar__actions button')).find((button) => button.textContent.includes('暂存所选'));
  ok(stageSelected && !stageSelected.disabled, 'stage selected is enabled');
  stageSelected.click();
  await waitFor(async () => (await statusInfo()).counts.staged === 1 && (await statusInfo()).counts.unstaged === 0, 30000, 'line-level stage completed');
  const indexAfterLineStage = await git('show', ':story.txt');
  ok(indexAfterLineStage.stdout.includes('line 6 enhanced'), 'index contains selected line change');
  await waitFor(() => Boolean(document.querySelector('.diff-group-badge')) && document.querySelector('.diff-group-badge').textContent.includes('已暂存'), 15000, 'selection follows staged diff');
  await waitFor(() => Boolean(document.querySelector('button[aria-label="取消暂存此块 第 1 块"]')), 10000, 'staged hunk shows 取消暂存此块');
  document.querySelector('button[aria-label="取消暂存此块 第 1 块"]').click();
  await waitFor(async () => (await statusInfo()).counts.staged === 0 && (await statusInfo()).counts.unstaged === 1, 30000, 'hunk unstage completed');
  const indexAfterUnstage = await git('show', ':story.txt');
  ok(!indexAfterUnstage.stdout.includes('line 6 enhanced'), 'hunk unstage removed selected staged change');
  await gitOk('reset', '--hard', 'HEAD');
  await refreshChanges();
  await waitFor(() => document.querySelector('.file-panel__clean'), 10000, 'clean list rendered before a new external edit');
  await waitFor(async () => (await statusInfo()).counts.changed === 0, 30000, 'workspace reset after line-level scenario');
  console.log('line-level stage/discard/unstage passed');


  // ── Scenario C · discard a whole hunk, leaving the other untouched ──────
  const v4 = v2.replace('line two changed\n', 'line two AGAIN\n').replace('line twenty-two changed\n', 'line twenty-two AGAIN\n') + 'tail one\ntail two\n';
  writeFile('story.txt', v4);
  await refreshChanges();
  await waitFor(() => document.querySelectorAll('.diff-hunk').length === 2, 30000, 'two hunks for discard');
  await waitFor(() => document.querySelector('.diff-hunk').textContent.includes('line two AGAIN'), 10000, 'discard hunk content refreshed');
  const discardFirstHunk = Array.from(document.querySelectorAll('.diff-hunk')[0].querySelectorAll('.diff-hunk__action')).find((button) => button.textContent.includes('丢弃此块'));
  ok(discardFirstHunk, 'hunk has 丢弃此块 action');
  discardFirstHunk.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'hunk discard dialog');
  ok(document.querySelector('dialog[open]').textContent.includes('丢弃此块'), 'dialog names hunk discard');
  document.querySelector('dialog[open] .modal__actions .btn--danger').click();
  await waitFor(async () => (await statusInfo()).counts.unstaged === 1, 30000, 'hunk discard completed');
  const expectedAfterHunkDiscard = v2.replace('line twenty-two changed\n', 'line twenty-two AGAIN\n') + 'tail one\ntail two\n';
  await waitFor(() => readFile('story.txt') === expectedAfterHunkDiscard, 5000, 'other hunk survives hunk discard');
  ok(readFile('story.txt').includes('line two changed') && !readFile('story.txt').includes('line two AGAIN'), 'discard restored only the selected hunk');
  await waitFor(() => Boolean(document.querySelector('.diff-hunk')) && document.querySelector('.diff-hunk').textContent.includes('line twenty-two AGAIN') && !document.querySelector('.diff-hunk').textContent.includes('line two AGAIN'), 10000, 'diff refreshed after hunk discard');
  await gitOk('reset', '--hard', 'HEAD');
  await refreshChanges();
  await waitFor(async () => (await statusInfo()).counts.changed === 0, 30000, 'clean before conflict scenario');
  console.log('hunk discard passed');

  // ── Scenario D · modify/modify (UU) with two blocks and mixed choices ───
  const uuMain = v2.replace('line two changed\n', 'line two MAIN\n').replace('line twenty-two changed\n', 'line twenty-two MAIN\n');
  const uuFeature = v2.replace('line two changed\n', 'line two FEATURE\n').replace('line twenty-two changed\n', 'line twenty-two FEATURE\n');
  const uuMixed = v2.replace('line two changed\n', 'line two MAIN\n').replace('line twenty-two changed\n', 'line twenty-two FEATURE\n');
  await gitOk('branch', 'feature-uu');
  writeFile('story.txt', uuMain); await gitOk('add', 'story.txt'); await gitOk('commit', '-m', 'uu: main edits');
  await gitOk('checkout', 'feature-uu');
  writeFile('story.txt', uuFeature); await gitOk('add', 'story.txt'); await gitOk('commit', '-m', 'uu: feature edits');
  await gitOk('checkout', 'main');
  let merge = await git('merge', '--no-edit', 'feature-uu');
  ok(!merge.ok, 'uu merge should conflict');
  equal((await statusInfo()).files.find((file) => file.path === 'story.txt')?.code, 'UU', 'UU conflict code');
  await refreshChanges();
  await waitFor(() => document.querySelector('.changes-page') && document.querySelector('.diff-group-badge')?.textContent.includes('冲突中'), 30000, 'UU conflict selected');
  await waitFor(() => document.querySelectorAll('.conflict-block').length === 2, 30000, 'UU workbench has two blocks');
  await waitFor(() => document.querySelectorAll('.conflict-versions .conflict-pane').length === 3, 5000, 'three-way preview panes');
  equal(document.querySelector('.conflict-pane--base .conflict-pane__eyebrow').textContent, 'BASE', 'base preview pane');
  equal(document.querySelector('.conflict-pane--ours .conflict-pane__eyebrow').textContent, 'OURS', 'ours preview pane');
  equal(document.querySelector('.conflict-pane--theirs .conflict-pane__eyebrow').textContent, 'THEIRS', 'theirs preview pane');
  ok(document.querySelector('.conflict-workbench')?.textContent.includes('双方修改'), 'UU conflict kind labelled');
  ok(document.querySelector('.conflict-marker-warning')?.textContent.includes('2 个冲突块未解决'), 'pending conflict marker warning shown');
  ok(document.querySelector('.conflict-pane--base')?.textContent.includes('row') || document.querySelector('.conflict-pane--base')?.textContent.includes('line '), 'base preview has ancestor content');
  ok(Boolean(document.querySelector('.conflict-banner')), 'legacy whole-side banner remains available');
  const uuBlocks = document.querySelectorAll('.conflict-block');
  uuBlocks[0].querySelector('.conflict-block__side--ours input[type=radio]').click();
  uuBlocks[1].querySelector('.conflict-block__side--theirs input[type=radio]').click();
  await waitFor(() => !document.querySelector('.conflict-apply-btn').disabled, 5000, 'apply enabled after choosing both blocks');
  ok(document.querySelector('.conflict-apply-bar__status').textContent.includes('已选择 2 / 2 个冲突块'), 'selection status reports both blocks');
  document.querySelector('.conflict-apply-btn').click();
  await waitFor(async () => (await statusInfo()).files.every((file) => !file.conflicted), 30000, 'UU blocks applied');
  await waitFor(() => readFile('story.txt') === uuMixed, 5000, 'mixed block choices rebuilt working file');
  await waitFor(() => Boolean(document.querySelector('.diff-group-badge')) && document.querySelector('.diff-group-badge').textContent.includes('已暂存'), 30000, 'UI follows resolved file to staged diff');
  ok(document.querySelector('.conflict-workbench') === null, 'workbench leaves conflict state after block apply');
  let continued = await apiPost('/sequence/continue', { path: repoPath });
  if (continued.status !== 200) throw new Error('continue after UU failed ' + JSON.stringify(continued));
  await waitFor(async () => (await repoInfo()).operation === null, 30000, 'UU merge completed');
  await refreshChanges();
  await waitFor(async () => (await statusInfo()).counts.changed === 0, 30000, 'clean after UU merge');
  ok((await repoInfo()).head.parents.length === 2, 'UU merge commit has two parents');
  console.log('modify/modify mixed-block resolution passed');


  // ── Scenario E · modify/delete (UD): ours modified, theirs deleted ──────
  const docBase = 'doc line 1\ndoc line 2\ndoc line 3\n';
  const docMain = docBase.replace('doc line 2\n', 'doc line 2 MAIN\n');
  writeFile('doc.txt', docBase); await gitOk('add', 'doc.txt'); await gitOk('commit', '-m', 'ud: add doc');
  await gitOk('branch', 'feature-ud');
  writeFile('doc.txt', docMain); await gitOk('add', 'doc.txt'); await gitOk('commit', '-m', 'ud: main modifies doc');
  await gitOk('checkout', 'feature-ud'); await gitOk('rm', 'doc.txt'); await gitOk('commit', '-m', 'ud: feature removes doc');
  await gitOk('checkout', 'main');
  merge = await git('merge', '--no-edit', 'feature-ud'); ok(!merge.ok, 'UD merge should conflict');
  equal((await statusInfo()).files.find((file) => file.path === 'doc.txt')?.code, 'UD', 'UD conflict code');
  await refreshChanges();
  await waitFor(() => document.querySelector('.conflict-kind-badge')?.textContent.includes('当前分支修改'), 30000, 'UD workbench kind');
  equal(document.querySelectorAll('.conflict-block').length, 0, 'UD has a file-level decision, not text blocks');
  ok(document.querySelector('.conflict-pane--theirs .conflict-pane__absent')?.textContent.includes('删除'), 'UD preview says theirs deleted the file');
  ok(document.querySelector('.conflict-pane--ours')?.textContent.includes('doc line 2 MAIN'), 'UD ours preview carries the modification');
  ok(document.querySelector('.conflict-pane--base')?.textContent.includes('doc line 2'), 'UD base preview carries the common ancestor');
  const deleteDocButton = Array.from(document.querySelectorAll('.conflict-decision-action')).find((button) => button.textContent.includes('接受传入版本的删除'));
  ok(deleteDocButton, 'UD decision offers accept their deletion');
  deleteDocButton.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'UD delete confirm dialog');
  ok(document.querySelector('dialog[open]').textContent.includes('从工作区删除'), 'UD delete confirmation explains removal');
  document.querySelector('dialog[open] .modal__actions .btn--primary').click();
  await waitFor(async () => (await statusInfo()).files.every((file) => !file.conflicted), 30000, 'UD conflict resolved');
  await waitFor(() => !fs.existsSync(path.join(repoPath, 'doc.txt')), 5000, 'UD theirs deletion applied to worktree');
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'UD dialog closed');
  continued = await apiPost('/sequence/continue', { path: repoPath });
  if (continued.status !== 200) throw new Error('continue after UD failed ' + JSON.stringify(continued));
  await waitFor(async () => (await repoInfo()).operation === null, 30000, 'UD merge completed');
  await refreshChanges();
  await waitFor(async () => (await statusInfo()).counts.changed === 0, 30000, 'clean after UD merge');
  equal(fs.existsSync(path.join(repoPath, 'doc.txt')), false, 'UD deletion survives merge commit');
  console.log('modify/delete (ours modified, theirs deleted) passed');

  // ── Scenario F · modify/delete (DU): ours deleted, theirs modified ──────
  const doc2Base = 'doc2 one\ndoc2 two\ndoc2 three\n';
  const doc2Feature = doc2Base.replace('doc2 two\n', 'doc2 two FEATURE\n');
  writeFile('doc2.txt', doc2Base); await gitOk('add', 'doc2.txt'); await gitOk('commit', '-m', 'du: add doc2');
  await gitOk('branch', 'feature-du'); await gitOk('rm', 'doc2.txt'); await gitOk('commit', '-m', 'du: main deletes doc2');
  await gitOk('checkout', 'feature-du');
  writeFile('doc2.txt', doc2Feature); await gitOk('add', 'doc2.txt'); await gitOk('commit', '-m', 'du: feature modifies doc2');
  await gitOk('checkout', 'main');
  merge = await git('merge', '--no-edit', 'feature-du'); ok(!merge.ok, 'DU merge should conflict');
  equal((await statusInfo()).files.find((file) => file.path === 'doc2.txt')?.code, 'DU', 'DU conflict code');
  await refreshChanges();
  await waitFor(() => document.querySelector('.conflict-kind-badge')?.textContent.includes('当前分支删除'), 30000, 'DU workbench kind');
  ok(document.querySelector('.conflict-pane--ours .conflict-pane__absent')?.textContent.includes('删除'), 'DU preview says ours deleted the file');
  ok(document.querySelector('.conflict-pane--theirs')?.textContent.includes('doc2 two FEATURE'), 'DU theirs preview carries the modification');
  const keepTheirsButton = Array.from(document.querySelectorAll('.conflict-decision-action')).find((button) => button.textContent.includes('保留传入版本的修改'));
  ok(keepTheirsButton, 'DU decision offers keeping their modification');
  keepTheirsButton.click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'DU keep confirm dialog');
  document.querySelector('dialog[open] .modal__actions .btn--primary').click();
  await waitFor(async () => (await statusInfo()).files.every((file) => !file.conflicted), 30000, 'DU conflict resolved');
  await waitFor(() => readFile('doc2.txt') === doc2Feature, 5000, 'DU keeps modified theirs file');
  await waitFor(() => !document.querySelector('dialog[open]'), 5000, 'DU dialog closed');
  continued = await apiPost('/sequence/continue', { path: repoPath });
  if (continued.status !== 200) throw new Error('continue after DU failed ' + JSON.stringify(continued));
  await waitFor(async () => (await repoInfo()).operation === null, 30000, 'DU merge completed');
  await refreshChanges();
  await waitFor(async () => (await statusInfo()).counts.changed === 0, 30000, 'clean after DU merge');
  equal(readFile('doc2.txt'), doc2Feature, 'DU keeps modified theirs file after merge');
  console.log('modify/delete (ours deleted, theirs modified) passed');

  // ── Scenario G · add/add (AA), choose both in the block ─────────────────
  const aaMain = 'main apple\nmain banana\n';
  const aaFeature = 'feature cherry\nfeature date\n';
  await gitOk('branch', 'feature-aa');
  writeFile('newdoc.txt', aaMain); await gitOk('add', 'newdoc.txt'); await gitOk('commit', '-m', 'aa: main adds newdoc');
  await gitOk('checkout', 'feature-aa');
  writeFile('newdoc.txt', aaFeature); await gitOk('add', 'newdoc.txt'); await gitOk('commit', '-m', 'aa: feature adds newdoc');
  await gitOk('checkout', 'main');
  merge = await git('merge', '--no-edit', 'feature-aa'); ok(!merge.ok, 'AA merge should conflict');
  equal((await statusInfo()).files.find((file) => file.path === 'newdoc.txt')?.code, 'AA', 'AA conflict code');
  await refreshChanges();
  await waitFor(() => document.querySelector('.conflict-kind-badge')?.textContent.includes('双方新增'), 30000, 'AA workbench kind');
  await waitFor(() => document.querySelectorAll('.conflict-block').length === 1, 10000, 'AA has one text block');
  ok(document.querySelector('.conflict-pane--base .conflict-pane__absent')?.textContent.includes('无共同祖先'), 'AA base preview has no common ancestor');
  ok(document.querySelector('.conflict-pane--ours')?.textContent.includes('main apple') && document.querySelector('.conflict-pane--theirs')?.textContent.includes('feature cherry'), 'AA both added versions previewed');
  document.querySelector('.conflict-block__both input[type=radio]').click();
  await waitFor(() => !document.querySelector('.conflict-apply-btn').disabled, 5000, 'AA apply enabled after both choice');
  document.querySelector('.conflict-apply-btn').click();
  await waitFor(async () => (await statusInfo()).files.every((file) => !file.conflicted), 30000, 'AA conflict resolved via blocks');
  await waitFor(() => readFile('newdoc.txt') === aaMain + aaFeature, 5000, 'AA both sides concatenated ours then theirs');
  await waitFor(() => Boolean(document.querySelector('.diff-group-badge')) && document.querySelector('.diff-group-badge').textContent.includes('已暂存'), 30000, 'AA UI moves to staged result');
  continued = await apiPost('/sequence/continue', { path: repoPath });
  if (continued.status !== 200) throw new Error('continue after AA failed ' + JSON.stringify(continued));
  await waitFor(async () => (await repoInfo()).operation === null, 30000, 'AA merge completed');
  await refreshChanges();
  await waitFor(async () => (await statusInfo()).counts.changed === 0, 30000, 'clean after AA merge');
  equal(readFile('newdoc.txt'), aaMain + aaFeature, 'AA resolved file kept in merged history');
  console.log('add/add both-kept resolution passed');


  // ── Scenario H · residual conflict markers block the resolve action ─────
  const resBase = readFile('story.txt');
  const resMain = resBase.replace('line two MAIN\n', 'line two RES MAIN\n').replace('line twenty-two FEATURE\n', 'line twenty-two RES MAIN\n');
  const resFeature = resBase.replace('line two MAIN\n', 'line two RES FEATURE\n').replace('line twenty-two FEATURE\n', 'line twenty-two RES FEATURE\n');
  await gitOk('branch', 'feature-res');
  writeFile('story.txt', resMain); await gitOk('add', 'story.txt'); await gitOk('commit', '-m', 'res: main edits');
  await gitOk('checkout', 'feature-res');
  writeFile('story.txt', resFeature); await gitOk('add', 'story.txt'); await gitOk('commit', '-m', 'res: feature edits');
  await gitOk('checkout', 'main');
  merge = await git('merge', '--no-edit', 'feature-res'); ok(!merge.ok, 'residual scenario merge should conflict');
  await refreshChanges();
  await waitFor(() => document.querySelectorAll('.conflict-block').length === 2, 30000, 'residual scenario blocks shown');
  const conflictedText = readFile('story.txt');
  writeFile('story.txt', conflictedText + '\n<<<<<<< leftover manual marker\nstray unresolved tail\n');
  document.querySelector('.conflict-refresh').click();
  await waitFor(() => document.querySelector('.conflict-marker-warning[role="alert"]')?.textContent.includes('残留冲突标记'), 30000, 'residual marker alert shown');
  ok(document.querySelector('.conflict-marker-warning[role="alert"]').textContent.includes('第'), 'residual warning names line numbers');
  const allOurs = Array.from(document.querySelectorAll('.conflict-blocks-bulk button')).find((button) => button.textContent.includes('全部采用 ours'));
  ok(allOurs, 'bulk ours button available');
  allOurs.click();
  await waitFor(() => document.querySelector('.conflict-apply-bar__status')?.textContent.includes('已选择 2 / 2'), 5000, 'all residual-scenario blocks chosen');
  ok(document.querySelector('.conflict-apply-btn').disabled, 'apply stays disabled while residual markers exist');
  ok(document.querySelector('.conflict-apply-bar__status').textContent.includes('请先处理残留冲突标记'), 'apply status explains residual marker block');
  console.log('residual conflict marker warning passed');
  let aborted = await apiPost('/sequence/abort', { path: repoPath });
  if (aborted.status !== 200) throw new Error('abort after residual test failed ' + JSON.stringify(aborted));
  await waitFor(async () => (await repoInfo()).operation === null && (await statusInfo()).files.every((file) => !file.conflicted), 30000, 'residual scenario aborted');
  await refreshChanges();
  await waitFor(async () => (await statusInfo()).counts.changed === 0, 30000, 'clean after residual scenario abort');
  await waitFor(() => !document.querySelector('.conflict-workbench'), 10000, 'workbench removed after abort');
  equal(readFile('story.txt'), resMain, 'abort restored the main-side file');
  console.log('residual scenario cleanup passed');

  // Exercise both presentation modes with a real Git patch. The viewport
  // height in happy-dom is zero, so the window uses its initial estimate.
  writeFile('story.txt', Array.from({ length: 1200 }, (_, i) => 'window test ' + i + '\n').join(''));
  await refreshChanges();
  await waitFor(() => Boolean(document.querySelector('.diff-window .diff-line')), 15000, 'large patch rendered');
  const windowed = document.querySelector('.diff-window');
  ok(Number(windowed.dataset.diffLines) >= 1200, 'all logical lines retained');
  ok(windowed.querySelectorAll('.diff-line').length < 100, 'only visible lines and buffer are mounted');
  const fullBlock = windowed.querySelector('.diff-hunk__select input');
  fullBlock.click();
  await waitFor(() => document.querySelector('.hunk-selection-bar strong').textContent.includes(windowed.dataset.diffLines + ' 行已选'), 4000, 'select whole diff including hidden rows');
  fullBlock.click();
  const find = windowed.querySelector('.diff-window__search input');
  setInputValue(find, 'window test 1199');
  await waitFor(() => windowed.querySelector('[aria-label="下一处匹配行"]'), 4000, 'search all rows');
  windowed.querySelector('[aria-label="下一处匹配行"]').click();
  await waitFor(() => windowed.querySelector('.diff-window__hit')?.textContent.includes('window test 1199'), 4000, 'find offscreen last line');
  windowed.querySelector('.diff-window__hit input').click();
  await waitFor(() => document.querySelector('.hunk-selection-bar strong').textContent.includes('1 行已选'), 4000, 'offscreen selection');
  windowed.querySelector('.diff-window__mode').click();
  await waitFor(() => Boolean(windowed.querySelector('pre')), 4000, 'read-only raw mode');
  const raw = windowed.querySelector('pre').textContent;
  ok(raw.includes('window test 0\n') && raw.includes('window test 1199\n'), 'raw patch contains first and last line');
  windowed.querySelector('.diff-window__mode').click();
  await waitFor(() => windowed.querySelector('.diff-window__hit input')?.checked, 4000, 'raw mode preserves selection and anchor');
  console.log('windowed patch navigation and selection passed');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('W3_UI_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('W3 UI FLOW ERROR', error.stack || error);
  if (window) console.error('BODY', window.document.body.textContent.replace(/\s+/g, ' ').slice(0, 2000));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  try { await realFetch(BASE + '/api/repos/forget', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders()) }, body: JSON.stringify({ path: repoPath }) }); } catch {}
}
