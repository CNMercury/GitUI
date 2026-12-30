import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'w4-search');
const repoPath = path.join(SANDBOX, 'repo');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, timeout = 30000, label = '') { const start = Date.now(); while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(60); } throw new Error('waitFor timeout: ' + label); }

fs.rmSync(SANDBOX, { recursive: true, force: true }); fs.mkdirSync(SANDBOX, { recursive: true });
fs.cpSync(path.join(ROOT, 'demo-repo'), repoPath, { recursive: true });
const gitRaw = (args, options = {}) => execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', maxBuffer: 1e8, ...options });
const git = (args, options = {}) => gitRaw(args, options).trim();
git(['reset', '--hard', 'HEAD']); git(['clean', '-fd']);
const baseHash = git(['rev-parse', 'HEAD']);
const baseSubject = git(['log', '-1', '--format=%s', 'HEAD']);
const tree = git(['rev-parse', 'HEAD^{tree}']);
let parent = baseHash;
for (let index = 1; index <= 110; index += 1) {
  const subject = index === 5 ? 'W4 深层提交线索' : '全历史回归样本 ' + index;
  const env = index === 105 ? { ...process.env, GIT_AUTHOR_NAME: 'W4 检索作者', GIT_AUTHOR_EMAIL: 'w4-author@example.invalid' } : process.env;
  parent = git(['-c', 'user.name=W4 回归机器人', '-c', 'user.email=w4-bot@example.invalid', 'commit-tree', tree, '-p', parent, '-m', subject], { env }).trim();
}
git(['reset', '--hard', parent]);
git(['checkout', '--detach', baseHash]);
fs.mkdirSync(path.join(repoPath, 'docs'), { recursive: true });
fs.writeFileSync(path.join(repoPath, 'docs', 'w4-search-path.md'), '# W4 路径检索\n', 'utf8');
git(['add', 'docs/w4-search-path.md']);
git(['-c', 'user.name=W4路径作者', '-c', 'user.email=w4-path@example.invalid', 'commit', '-m', 'W4 路径检索目标提交'], { env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } });
const refHash = git(['rev-parse', 'HEAD']);
git(['branch', 'feature/w4branch', refHash]);
git(['tag', 'w4tag-2026', refHash]);
git(['switch', 'main']);
// A separate file with >50 commits exercises file-history pagination without
// changing the existing styles.css history assertions below.
fs.mkdirSync(path.join(repoPath, 'docs'), { recursive: true });
for (let index = 1; index <= 55; index += 1) {
  fs.writeFileSync(path.join(repoPath, 'docs', 'w4-history-pagination.txt'), 'pagination line ' + index + '\n', 'utf8');
  git(['add', 'docs/w4-history-pagination.txt']);
  git(['-c', 'user.name=W4 分页机器人', '-c', 'user.email=w4-pages@example.invalid', 'commit', '-q', '-m', 'W4 文件分页样本 ' + index]);
}
const totalCommits = Number(git(['rev-list', '--count', '--branches', '--remotes', '--tags', 'HEAD']));
ok(totalCommits > 100, 'fixture has more than 100 commits: ' + totalCommits);
const firstPageHashes = git(['log', '--date-order', '--max-count=100', '--format=%H', '--branches', '--remotes', '--tags', 'HEAD']).split('\n').filter(Boolean);
ok(!firstPageHashes.includes(baseHash), 'v0.3.0 target is beyond the first loaded page');
ok(!firstPageHashes.includes(refHash), 'old-dated branch target is beyond the first loaded page');
const expectedFileHistory = git(['log', '--date-order', '--follow', '--format=%H', baseHash, '--', 'src/styles.css']).split('\n').filter(Boolean).length;
ok(expectedFileHistory >= 5, 'styles.css has multi-commit history: ' + expectedFileHistory);
const stylesAtBase = gitRaw(['show', baseHash + ':src/styles.css']).replace(/\r\n/g, '\n');
const expectedLines = stylesAtBase.replace(/\n$/, '').split('\n');
ok(expectedLines.length > 20, 'styles.css has enough lines for blame: ' + expectedLines.length);

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/timeline', width: 1440, height: 1000 });
window.document.body.innerHTML = '<div id="root"></div>';
window.document.documentElement.dataset.theme = 'light';
window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
window.scrollTo = () => {};
if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
if (window.HTMLDialogElement) { window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; }
window.localStorage.setItem('gitrail.lastRepo', repoPath);
window.localStorage.setItem('gitrail.theme', 'light');
const realFetch = globalThis.fetch.bind(globalThis);
let failSearch = false;
let delaySearchQuery = null;
let delayFileHistory = null;
const observedRequests = [];
const fetchWrapper = (input, init) => {
  const url = typeof input === 'string' ? new URL(input, BASE) : new URL(input.url, BASE);
  if (url.pathname === '/api/search' || url.pathname === '/api/file-history') {
    observedRequests.push({ pathname: url.pathname, q: url.searchParams.get('q'), all: url.searchParams.get('all'), skip: url.searchParams.get('skip'), signal: init?.signal || null });
  }
  if (failSearch && url.pathname === '/api/search') return Promise.reject(new TypeError('Simulated search outage'));
  const slowSearch = delaySearchQuery !== null && url.pathname === '/api/search' && url.searchParams.get('q') === delaySearchQuery;
  const slowHistory = typeof delayFileHistory === 'function' && url.pathname === '/api/file-history' && delayFileHistory(url.searchParams);
  if (slowSearch || slowHistory) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const signal = init?.signal;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        realFetch(url.toString(), init).then(resolve, reject);
      }, 700);
      if (signal) {
        const abort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }
    });
  }
  return realFetch(url.toString(), init);
};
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

function setInputValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}
function timelineInput() { return document.querySelector('.timeline-search input'); }
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function fileRow(file) { return Array.from(document.querySelectorAll('.detail-file')).find((row) => row.textContent.includes(file)); }
function fileAction(file, label) { const row = fileRow(file); return row && Array.from(row.querySelectorAll('.detail-file__action')).find((button) => button.textContent.includes(label)); }
async function clearTimelineSearch() { if (timelineInput()?.value) { setInputValue(timelineInput(), ''); await sleep(300); } }

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => document.querySelectorAll('.commit-row').length === 100, 60000, 'first timeline page has 100 rows');
  equal(document.querySelectorAll('.commit-row').length, 100, 'timeline initially loads only the first 100 commits');
  ok(document.querySelector('.page-header')?.textContent.includes(String(totalCommits)), 'header states the full commit total');
  await waitFor(() => Boolean(document.querySelector('.detail-title h2')), 30000, 'initial detail loaded');
  console.log('initial page ok: 100 rows of', totalCommits);

  console.log('timeline stale search cancellation and search pagination');
  {
    delaySearchQuery = 'w4branch';
    setInputValue(timelineInput(), 'w4branch');
    await waitFor(() => observedRequests.some((entry) => entry.pathname === '/api/search' && entry.q === 'w4branch'), 5000, 'slow old search request started');
    const oldSearch = observedRequests.find((entry) => entry.pathname === '/api/search' && entry.q === 'w4branch');
    ok(oldSearch && oldSearch.signal, 'timeline search passes an abort signal');
    delaySearchQuery = null;
    setInputValue(timelineInput(), 'w4tag-2026');
    await waitFor(() => Boolean(document.querySelector('.search-ref--tag')), 15000, 'new query tag result');
    await sleep(900);
    ok(oldSearch.signal.aborted, 'superseded timeline search request is aborted');
    ok(document.querySelector('.search-ref--tag')?.textContent.includes('w4tag-2026'), 'new search filter stays visible');
    ok(!document.querySelector('.search-ref--branch'), 'old search response cannot overwrite the new filter');
    equal(timelineInput().value, 'w4tag-2026', 'search input keeps the latest query');
    setInputValue(timelineInput(), '全历史回归样本');
    await waitFor(() => document.querySelectorAll('.commit-row').length === 100, 15000, 'timeline search first page has 100 rows');
    const expectedSearchHits = git(['log', '--all', '--format=%s']).split('\n').filter((subject) => subject.includes('全历史回归样本')).length;
    ok(expectedSearchHits > 100, 'search fixture spans more than one page');
    const searchMore = byText('.load-more button', '加载更多搜索结果');
    ok(searchMore, 'timeline search offers a load-more boundary button');
    searchMore.click();
    await waitFor(() => document.querySelectorAll('.commit-row').length === expectedSearchHits, 15000, 'timeline search loads the final page');
    const searchHashes = Array.from(document.querySelectorAll('.commit-row')).map((row) => row.getAttribute('data-commit'));
    equal(new Set(searchHashes).size, expectedSearchHits, 'paged search results contain no duplicates');
    ok(!byText('.load-more button', '加载更多搜索结果'), 'search load-more disappears at the exact total');
    ok(document.querySelector('.timeline-footer')?.textContent.includes(expectedSearchHits + ' / ' + expectedSearchHits), 'search footer reports the exact final boundary');
    document.querySelector('.timeline-search__clear').click();
    await waitFor(() => !document.querySelector('.filter-summary'), 5000, 'timeline search cleared after pagination check');
    await waitFor(() => document.querySelectorAll('.commit-row').length === 100, 10000, 'timeline returns to first history page');
  }

  setInputValue(timelineInput(), baseSubject);
  await waitFor(() => Boolean(document.querySelector('.timeline-search-state')), 3000, 'timeline loading state');
  ok(document.querySelector('.timeline-search-state').textContent.includes('正在搜索全部引用'), 'timeline shows a loading state while searching');
  const targetRow = await waitFor(() => document.querySelector('.commit-row[data-commit="' + baseHash + '"]'), 20000, 'search finds commit beyond first 100').then(() => document.querySelector('.commit-row[data-commit="' + baseHash + '"]'));
  ok(targetRow, 'full-history search returns a commit outside the loaded 100');
  ok(targetRow.querySelector('.commit-row__match')?.textContent.includes('提交信息'), 'search result shows the matched field');
  ok(document.querySelector('.filter-summary')?.textContent.includes('全历史搜索'), 'filter summary describes full-history search');
  targetRow.click();
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent === baseSubject, 30000, 'old commit detail after search click');
  ok(document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit') === baseHash, 'the old commit is selected after clicking the search hit');
  await waitFor(() => Boolean(fileAction('src/styles.css', '文件历史')), 15000, 'detail files offer file history action');
  console.log('timeline full-history search located old commit', baseHash.slice(0, 7));

  delayFileHistory = (params) => params.get('file') === 'src/styles.css' && params.get('all') !== '1';
  fileAction('src/styles.css', '文件历史').click();
  await waitFor(() => observedRequests.some((entry) => entry.pathname === '/api/file-history' && entry.all === null && entry.signal), 5000, 'slow initial file history request started');
  const oldHistoryRequest = observedRequests.find((entry) => entry.pathname === '/api/file-history' && entry.all === null && entry.signal);
  ok(oldHistoryRequest && oldHistoryRequest.signal, 'file history passes an abort signal');
  byText('dialog[open] button', '全部引用').click();
  await waitFor(() => document.querySelector('dialog[open] .fileview-summary')?.textContent.includes('全部引用'), 15000, 'all-refs file history loads');
  delayFileHistory = null;
  await sleep(900);
  ok(oldHistoryRequest.signal.aborted, 'superseded file history request is aborted');
  ok(document.querySelector('dialog[open] .fileview-summary')?.textContent.includes('全部引用'), 'old file history scope cannot overwrite the new scope');
  byText('dialog[open] button', '出发').click();
  await waitFor(() => document.querySelectorAll('dialog[open] .file-history-row').length === expectedFileHistory, 20000, 'file history rows after returning to selected commit scope');
  let dialog = document.querySelector('dialog[open]');
  ok(dialog.textContent.includes('文件历史'), 'file history dialog title');
  ok(dialog.textContent.includes('src/styles.css'), 'file history dialog names the file');
  equal(dialog.querySelectorAll('.file-history-row').length, expectedFileHistory, 'file history view lists every commit touching the file');
  ok(dialog.textContent.includes(baseSubject), 'file history includes the target commit');
  dialog.querySelector('.modal__close').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'file history dialog closes');

  fileAction('src/styles.css', 'Blame').click();
  await waitFor(() => document.querySelectorAll('dialog[open] .blame-line').length === expectedLines.length, 20000, 'blame lines render');
  dialog = document.querySelector('dialog[open]');
  equal(dialog.querySelectorAll('.blame-line').length, expectedLines.length, 'blame view shows every line of the file');
  ok(dialog.querySelector('.blame-summary').textContent.includes(String(expectedLines.length)), 'blame summary reports the line count');
  equal(dialog.querySelector('.blame-line .blame-line__code').textContent, expectedLines[0], 'blame first line text matches the file');
  ok(dialog.querySelector('.blame-line__commit')?.textContent.length > 0, 'blame lines expose their commit/author metadata');
  const blameFirstCommit = dialog.querySelector('.blame-line').getAttribute('data-commit');
  ok(/^[0-9a-f]{40}$/.test(blameFirstCommit || ''), 'blame line has the full commit hash');
  dialog.querySelector('.blame-line__commit').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'blame dialog closes after clicking a commit');
  await waitFor(() => document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit') === blameFirstCommit, 60000, 'blame commit located in timeline');
  equal(timelineInput().value, '', 'locating a commit clears the timeline search');
  console.log('file history and blame views verified');

  console.log('file history pagination boundary');
  setInputValue(timelineInput(), 'w4-history-pagination');
  await waitFor(() => Boolean(byText('.search-facet-chip', 'w4-history-pagination.txt')), 15000, 'pagination file path facet');
  byText('.search-facet-chip', 'w4-history-pagination.txt').click();
  await waitFor(() => document.querySelectorAll('dialog[open] .file-history-row').length === 50, 15000, 'file history first page has 50 rows');
  dialog = document.querySelector('dialog[open]');
  ok(dialog.querySelector('.fileview-summary')?.textContent.includes('55'), 'file history summary reports all 55 commits');
  const fileMore = byText('dialog[open] .fileview-more button', '加载更早的历史');
  ok(fileMore, 'file history offers a load-more boundary button');
  fileMore.click();
  await waitFor(() => document.querySelectorAll('dialog[open] .file-history-row').length === 55, 15000, 'file history loads the final page');
  const fileRowHashes = Array.from(document.querySelectorAll('dialog[open] .file-history-row')).map((row) => row.getAttribute('data-commit'));
  equal(new Set(fileRowHashes).size, 55, 'paged file history rows contain no duplicates');
  ok(!dialog.querySelector('.fileview-more'), 'file history load-more disappears at the exact total');
  dialog.querySelector('.modal__close').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'paginated file history closes');
  console.log('file history pagination verified');

  setInputValue(timelineInput(), 'w4branch');
  await waitFor(() => Boolean(document.querySelector('.search-ref.search-ref--branch')), 15000, 'branch search hit');
  ok(document.querySelector('.search-ref--branch').textContent.includes('feature/w4branch'), 'branch search returns the branch name');
  ok(document.querySelector('.search-ref--branch').textContent.includes(refHash.slice(0, 7)), 'branch search shows the tip hash');
  document.querySelector('.search-ref--branch').click();
  await waitFor(() => document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit') === refHash, 30000, 'branch tip selected');
  await waitFor(() => document.querySelector('.detail-title h2')?.textContent === 'W4 路径检索目标提交', 30000, 'branch target detail');
  equal(timelineInput().value, '', 'branch result clears the search after locating');
  console.log('branch search locates ref tip', refHash.slice(0, 7));

  setInputValue(timelineInput(), 'w4tag-2026');
  await waitFor(() => Boolean(document.querySelector('.search-ref.search-ref--tag')), 15000, 'tag search hit');
  ok(document.querySelector('.search-ref--tag').textContent.includes('w4tag-2026'), 'tag search returns the tag name');
  document.querySelector('.search-ref--tag').click();
  await waitFor(() => document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit') === refHash, 30000, 'tag target selected');
  console.log('tag search locates ref target');

  setInputValue(timelineInput(), 'W4路径作者');
  await waitFor(() => byText('.search-facet-chip', 'W4路径作者'), 15000, 'author facet');
  ok(document.querySelector('.commit-row[data-commit="' + refHash + '"]'), 'author search finds the commit beyond the load cap');
  ok(document.querySelector('.search-facet-row').textContent.includes('作者'), 'author facet is labelled');
  setInputValue(timelineInput(), 'w4-search-path');
  await waitFor(() => Boolean(byText('.search-facet-chip', 'docs/w4-search-path.md')), 15000, 'path facet');
  const pathRow = document.querySelector('.commit-row[data-commit="' + refHash + '"]');
  ok(pathRow?.querySelector('.commit-row__match')?.textContent.includes('docs/w4-search-path.md'), 'path search hit explains the matched path');
  byText('.search-facet-chip', 'docs/w4-search-path.md').click();
  await waitFor(() => document.querySelectorAll('dialog[open] .file-history-row').length === 1, 15000, 'path facet opens file history');
  dialog = document.querySelector('dialog[open]');
  ok(dialog.textContent.includes('W4 路径检索目标提交') && dialog.textContent.includes('docs/w4-search-path.md'), 'file history opened from a path facet');
  dialog.querySelector('.modal__close').click();
  await waitFor(() => !document.querySelector('dialog[open]'), 3000, 'path file history closes');
  console.log('author and path facets verified');

  setInputValue(timelineInput(), 'no-such-w4-xyzzy');
  await waitFor(() => Boolean(document.querySelector('.timeline-search-empty')), 15000, 'timeline empty state');
  ok(document.querySelector('.timeline-search-empty').textContent.includes('没有找到匹配项'), 'timeline has a distinct empty state');
  ok(!document.querySelector('.detail-actions__main'), 'empty search cannot roll back to a previous result');
  byText('.timeline-search-empty button', '清除搜索').click();
  await waitFor(() => document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit') === refHash, 10000, 'clearing search restores the pre-search anchor');
  ok(document.querySelectorAll('.commit-row').length <= 100, 'locating a distant branch does not load intervening history');

  failSearch = true;
  setInputValue(timelineInput(), 'w4branch');
  await waitFor(() => Boolean(document.querySelector('.timeline-search-state.state-block--error')), 15000, 'timeline error state');
  ok(document.querySelector('.timeline-search-state').textContent.includes('搜索失败'), 'timeline has a distinct search error state');
  failSearch = false;
  byText('.timeline-search-state button', '重试').click();
  await waitFor(() => Boolean(document.querySelector('.search-ref.search-ref--branch')), 15000, 'timeline retry recovers');
  document.querySelector('.timeline-search__clear').click();
  await waitFor(() => !document.querySelector('.filter-summary'), 5000, 'timeline search cleared after error recovery');
  console.log('timeline empty and error states recovered');

  document.querySelector('.top-search').click();
  await waitFor(() => Boolean(document.querySelector('.palette')), 3000, 'command palette opens');
  ok(!document.querySelector('.palette').textContent.includes(baseSubject), 'palette initial recent list does not contain the old commit');
  setInputValue(document.querySelector('.palette input'), 'w4branch');
  await waitFor(() => Boolean(document.querySelector('.palette__state--loading')), 3000, 'palette loading state');
  ok(document.querySelector('.palette__state--loading').textContent.includes('正在搜索'), 'palette shows a loading state');
  await waitFor(() => Boolean(document.querySelector('.palette__item[data-group="分支"]')), 15000, 'palette branch hit');
  ok(document.querySelector('.palette__item[data-group="分支"]').textContent.includes('feature/w4branch'), 'palette finds branches');
  ok(document.querySelector('.palette__group-title[aria-label="分支"]') || Array.from(document.querySelectorAll('.palette__group-title')).some((title) => title.textContent.includes('分支')), 'palette groups branch results');
  document.querySelector('.palette__item[data-group="分支"]').click();
  await waitFor(() => !document.querySelector('.palette'), 3000, 'palette closes after branch click');
  await waitFor(() => document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit') === refHash, 30000, 'palette branch selection locates tip');

  document.querySelector('.top-search').click();
  await waitFor(() => Boolean(document.querySelector('.palette')), 3000, 'palette reopens');
  setInputValue(document.querySelector('.palette input'), 'w4tag-2026');
  await waitFor(() => Boolean(document.querySelector('.palette__item[data-group="标签"]')), 15000, 'palette tag hit');
  ok(document.querySelector('.palette__item[data-group="标签"]').textContent.includes('w4tag-2026'), 'palette finds tags');
  setInputValue(document.querySelector('.palette input'), '发布 v0.3.0：打磨写作');
  await waitFor(() => Boolean(Array.from(document.querySelectorAll('.palette__item[data-group="提交"]')).find((item) => item.textContent.includes('发布 v0.3.0'))), 15000, 'palette commit beyond 80');
  document.querySelector('.palette input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await waitFor(() => !document.querySelector('.palette'), 3000, 'palette closes after Enter on old commit');
  await waitFor(() => document.querySelector('.commit-row.is-selected')?.getAttribute('data-commit') === baseHash, 30000, 'palette old commit located');
  console.log('palette branch, tag and old commit search verified');

  document.querySelector('.top-search').click();
  await waitFor(() => Boolean(document.querySelector('.palette')), 3000, 'palette opens for empty state');
  setInputValue(document.querySelector('.palette input'), 'zzzz-nothing-w4');
  await waitFor(() => Boolean(document.querySelector('.palette__empty')), 15000, 'palette empty state');
  ok(document.querySelector('.palette__empty').textContent.includes('没有找到匹配项'), 'palette has a distinct empty state');
  failSearch = true;
  setInputValue(document.querySelector('.palette input'), 'w4branch-error');
  await waitFor(() => Boolean(document.querySelector('.palette__state--error')), 15000, 'palette error state');
  ok(document.querySelector('.palette__state--error').textContent.includes('搜索失败'), 'palette has a distinct error state');
  failSearch = false;
  document.querySelector('.palette__state--error button').click();
  await waitFor(() => Boolean(document.querySelector('.palette__empty')), 15000, 'palette retry recovers');
  document.querySelector('.palette__esc').click();
  await waitFor(() => !document.querySelector('.palette'), 3000, 'palette closes');
  console.log('palette loading, empty and error states verified');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('W4_SEARCH_FLOW_OK checks=' + checks + ' commits=' + totalCommits);
} catch (error) {
  console.error('W4 SEARCH FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1800));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  try { const boot = await (await realFetch(BASE + '/api/bootstrap')).json(); await realFetch(BASE + '/api/repos/forget', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(boot.sessionToken ? { 'X-Gitrail-Token': boot.sessionToken } : {}) }, body: JSON.stringify({ path: repoPath }) }); } catch {}
}
