import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const repoPath = process.env.UI_TEST_REPO || path.join(ROOT, 'demo-repo');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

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
  while (Date.now() - start < timeout) { if (predicate()) return; await sleep(80); }
  throw new Error('waitFor timeout: ' + label);
}
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function setInputValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}
function clickNav(label) { const button = byText('.nav-item', label); ok(button, 'nav item ' + label); button.click(); }

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 60000, 'all timeline rows');
  await waitFor(() => Boolean(document.querySelector('.detail-title h2')), 30000, 'head detail');
  equal(document.querySelector('.page-header h1').textContent, '时间线');
  equal(document.querySelector('.detail-title h2').textContent, '发布 v0.3.0：打磨写作与键盘体验');
  ok(document.querySelector('.commit-row.is-selected'), 'HEAD row is selected');
  ok(document.querySelector('.detail-actions__main'), 'rollback CTA visible in detail');
  ok(document.querySelectorAll('.commit-graph path.graph-edge').length > 0, 'graph edges rendered');
  ok(document.querySelectorAll('.commit-graph .graph-node').length === 22, 'graph nodes match commits');
  console.log('timeline', document.querySelectorAll('.commit-row').length, 'graph edges', document.querySelectorAll('.commit-graph path.graph-edge').length);

  const beforeKeyRow = document.querySelector('.commit-row.is-selected');
  beforeKeyRow.focus();
  beforeKeyRow.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  await waitFor(() => document.querySelector('.commit-row.is-selected') !== beforeKeyRow, 3000, 'arrow key selects next commit');
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent === '完善设置面板的说明与无障碍体验', 30000, 'arrow key loads next detail');
  await waitFor(() => document.activeElement?.getAttribute('data-commit') === document.querySelector('.commit-row.is-selected').getAttribute('data-commit'), 3000, 'focus follows selection');
  ok(document.querySelector('.commit-row.is-selected').getAttribute('tabindex') === '0', 'selected row has roving tabindex 0');
  console.log('keyboard navigation passed');

  const search = document.querySelector('.timeline-search input');
  setInputValue(search, '导出');
  await waitFor(() => document.querySelectorAll('.commit-row').length > 0 && document.querySelectorAll('.commit-row').length < 22, 8000, 'filtered rows');
  const filteredCount = document.querySelectorAll('.commit-row').length;
  ok(filteredCount >= 2 && filteredCount <= 6, 'search narrows rows (' + filteredCount + ')');
  ok(document.querySelector('.filter-summary'), 'filter summary visible');
  document.querySelector('.timeline-search__clear').click();
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 8000, 'search cleared');
  document.querySelector('.filter-toggle').click();
  await waitFor(() => document.querySelectorAll('.commit-row').length === 3, 8000, 'merge filter rows');
  document.querySelector('.filter-toggle').click();
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 8000, 'merge filter cleared');
  const currentScope = byText('.segmented__btn', '当前分支'); currentScope.click();
  await waitFor(() => document.querySelectorAll('.commit-row').length > 0 && document.querySelectorAll('.commit-row').length < 22, 10000, 'scope current');
  const scopeCount = document.querySelectorAll('.commit-row').length; ok(scopeCount >= 10 && scopeCount < 22, 'current scope count ' + scopeCount);
  byText('.segmented__btn', '全部引用').click();
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 10000, 'scope all');

  const mergeRow = Array.from(document.querySelectorAll('.commit-row')).find((row) => row.textContent.includes('合并 feature/editor'));
  ok(mergeRow, 'merge row found'); mergeRow.click();
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent.includes('合并 feature/editor'), 30000, 'merge detail');
  ok(document.querySelector('.detail-merge-pill'), 'merge pill visible');
  ok(document.querySelectorAll('.detail-panel .diff-file').length > 0, 'merge diff shown');
  byText('.detail-actions button', '回退到此版本').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open]')), 3000, 'rollback modal opens');
  ok(document.querySelector('dialog[open]').textContent.includes('回退到历史版本'), 'rollback modal title');
  ok(document.querySelectorAll('dialog[open] .rollback-option').length === 3, 'three rollback modes');
  document.querySelector('dialog[open] .modal__close').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'rollback modal closes');

  clickNav('总览');
  await waitFor(() => Boolean(document.querySelector('.overview-page')), 5000, 'overview page');
  await waitFor(() => document.querySelectorAll('.flow-stage').length === 4 && document.querySelectorAll('.latest-row').length === 5, 30000, 'overview data');
  ok(document.querySelector('.hero-branch h2').textContent.includes('main'), 'overview hero branch');
  equal(document.querySelectorAll('.branch-mini').length, 3);
  equal(document.querySelectorAll('.mini-commit').length, 0, 'no duplicate commit list');
  ok(document.querySelector('.hero-actions').textContent.includes('核对暂存内容'), 'staged changes get priority');
  ok(byText('.flow-stage', '待拉取').textContent.includes('1'), 'upstream direction and count');
  console.log('overview flow stages and recent rows loaded');

  clickNav('变更');
  await waitFor(() => Boolean(document.querySelector('.changes-page')), 5000, 'changes page');
  await waitFor(() => document.querySelectorAll('.file-row-wrap').length === 3, 30000, 'status files');
  ok(document.querySelector('.commit-staged-summary').textContent.includes('1 个文件已暂存'), 'staged summary');
  await waitFor(() => Boolean(document.querySelector('.diff-file')), 30000, 'diff rendered');
  equal(document.querySelector('.diff-panel__path strong').textContent, 'docs/roadmap.md');
  equal(document.querySelector('.diff-group-badge').textContent, '未跟踪');
  const stagedSection = Array.from(document.querySelectorAll('.file-section')).find((section) => section.querySelector('.file-section__title')?.textContent.includes('已暂存'));
  ok(stagedSection, 'staged section found'); stagedSection.querySelector('.file-row').click();
  await waitFor(() => document.querySelector('.diff-group-badge')?.textContent === '已暂存', 5000, 'staged selection');
  await waitFor(() => document.querySelector('.diff-panel__body .diff-file')?.getAttribute('aria-label')?.includes('README.md'), 20000, 'staged diff');
  ok(document.querySelector('.commit-submit').disabled, 'commit disabled without message');
  setInputValue(document.querySelector('#commit-title'), 'test draft title');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 3000, 'commit enabled with title');
  setInputValue(document.querySelector('#commit-description'), 'keep line one\nline two');
  clickNav('时间线');
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 3000, 'leave form immediately');
  clickNav('变更');
  await waitFor(() => document.querySelector('#commit-title')?.value === 'test draft title', 5000, 'draft title restored');
  equal(document.querySelector('#commit-description')?.value, 'keep line one\nline two', 'draft body restored on return');
  byText('.commit-field-head button', '清空草稿').click();
  await waitFor(() => document.querySelector('#commit-title').value === '', 1000, 'draft cleared');
  byText('.commit-field-head button', '撤销清空').click();
  await waitFor(() => document.querySelector('#commit-title').value === 'test draft title', 1000, 'undo restores draft');
  setInputValue(document.querySelector('#commit-title'), '');
  setInputValue(document.querySelector('#commit-description'), '');
  console.log('changes stage/diff/commit panel loaded');

  clickNav('分支');
  await waitFor(() => document.querySelectorAll('.branch-card').length === 3, 30000, 'branch cards');
  await waitFor(() => document.querySelectorAll('.remote-branch').length === 2, 30000, 'remote branches');
  ok(document.querySelector('.branch-summary').textContent.includes('当前分支 main'), 'branch summary current');
  ok(document.querySelector('.branch-card.is-current')?.textContent.includes('main'), 'current branch card');
  ok(document.querySelector('.branch-card').classList.contains('is-current'), 'current branch first');
  const merged = byText('.branch-card', '已合并到 main');
  ok(merged && !merged.querySelector('.branch-card__actions').textContent.includes('合并到'), 'merged tip offers navigation instead of redundant merge');
  const moreButton = document.querySelector('.branch-card .icon-btn'); moreButton.click();
  await waitFor(() => Boolean(document.querySelector('.dropdown-menu')), 3000, 'branch dropdown');
  ok(document.querySelectorAll('.dropdown-menu .dropdown-item').length === 4, 'branch menu has 4 items');
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await waitFor(() => !document.querySelector('.dropdown-menu'), 3000, 'branch menu closes');
  byText('.page-header__actions button', '新建分支').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #new-branch-name')), 3000, 'new branch modal');
  document.querySelector('dialog[open] .modal__close').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 2000, 'branch modal closes');
  console.log('branches', document.querySelectorAll('.branch-card').length, 'remote', document.querySelectorAll('.remote-branch').length);

  clickNav('标签');
  await waitFor(() => document.querySelectorAll('.tag-card').length === 3, 30000, 'tag cards');
  ok(document.querySelector('.tag-card--annotated'), 'annotated tag card');
  byText('.page-header__actions button', '新建标签').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] #new-tag-name')), 3000, 'tag modal');
  document.querySelector('dialog[open] .modal__close').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 2000, 'tag modal closes');

  clickNav('储藏');
  await waitFor(() => Boolean(document.querySelector('.stashes-page .state-block')), 30000, 'stashes empty state');
  ok(document.querySelector('.stashes-page').textContent.includes('储藏架是空的'), 'stashes empty copy');

  clickNav('远程');
  await waitFor(() => Boolean(document.querySelector('.remote-card')), 30000, 'remote card');
  await waitFor(() => document.querySelectorAll('.tracking-table tbody tr').length === 3, 10000, 'tracking table');
  ok(document.querySelectorAll('.remote-chip').length === 2, 'remote chips show 2 tracking branches');
  ok(document.querySelector('.tracking-table').textContent.includes('落后 1'), 'tracking table lists behind state');

  clickNav('引用日志');
  await waitFor(() => document.querySelectorAll('.reflog-selector').length >= 5, 30000, 'reflog rows');
  ok(document.querySelector('.reflog-selector').textContent === 'HEAD@{0}', 'reflog selector numbering');
  ok(byText('.reflog-row__actions button', '预览回退'), 'reflog preview action exists');
  byText('.reflog-row__actions button', '查看提交').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .diff-view')), 10000, 'inspect reflog commit without resetting');
  document.querySelector('dialog[open] .modal__close').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'reflog modal closes');

  document.querySelector('.top-search').click();
  await waitFor(() => Boolean(document.querySelector('.palette')), 3000, 'command palette');
  setInputValue(document.querySelector('.palette input'), '分支');
  await waitFor(() => Boolean(document.querySelector('.palette__item')), 3000, 'palette results');
  ok(document.querySelector('.palette').textContent.includes('新建分支'), 'palette finds branch action');
  document.querySelector('.palette__esc').click();
  await waitFor(() => !document.querySelector('.palette'), 3000, 'palette closes');

  const previousTheme = document.documentElement.dataset.theme;
  document.querySelector('.sidebar-theme').click();
  await waitFor(() => document.documentElement.dataset.theme !== previousTheme, 3000, 'theme switched');
  ok(document.documentElement.dataset.theme === 'dark', 'dark theme applied');
  document.querySelector('.sidebar-theme').click();
  await waitFor(() => document.documentElement.dataset.theme === 'light', 3000, 'theme back');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('READ_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1200));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
}
