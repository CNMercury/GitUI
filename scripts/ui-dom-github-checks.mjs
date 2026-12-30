import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const repoPath = fs.existsSync(path.join(ROOT, 'demo-repo')) ? path.join(ROOT, 'demo-repo') : ROOT;
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/github', width: 1440, height: 1000 });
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

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const BASE_SHA = '89abcdef0123456789abcdef0123456789abcdef';
const anonAuth = { authenticated: false, login: null, name: null, avatarUrl: null, htmlUrl: null, source: null, invalid: false };
const repo = {
  id: 42, name: 'demo', fullName: 'octo/demo', owner: 'octo', description: 'Checks 界面测试仓库',
  htmlUrl: 'https://github.com/octo/demo', defaultBranch: 'main', private: false, archived: false, fork: false,
  stars: 123, forks: 4, watchers: 2, openIssuesCount: 0, language: 'TypeScript',
  updatedAt: '2026-12-22T08:00:00Z', pushedAt: '2026-12-22T08:00:00Z',
};
const remote = {
  remoteName: 'origin', owner: 'octo', repo: 'demo', fullName: 'octo/demo', webUrl: 'https://github.com/octo/demo',
  fetchUrl: 'https://github.com/octo/demo.git', pushUrl: 'https://github.com/octo/demo.git',
};
const pr12 = {
  number: 12, title: '添加 Checks 与合并就绪', htmlUrl: 'https://github.com/octo/demo/pull/12', author: 'alice',
  headBranch: 'feature/checks', baseBranch: 'main', draft: false, state: 'open',
  createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-22T08:00:00Z', comments: 0,
};
const rateLimit = { remaining: 4990, limit: 5000, resetAt: '2026-12-28T10:00:00Z' };
const ANON_DEGRADE = '当前为匿名读取或凭据权限不足，无法读取检查或提交状态。已按“未检查”处理，不代表检查通过；连接有权限的 GitHub 账号后可重试。';
const TIMEOUT_NOTE = '读取 GitHub 检查状态超时。已按“未检查”处理，不代表检查通过，请稍后重试。';
let mode = 'success';
const checksCalls = [];
let otherGithubCalls = [];
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

const okSource = { ok: true, reason: null, message: null, truncated: false };
const runBuild = { id: 9101, name: 'ci / build', status: 'completed', conclusion: 'success', state: 'success', htmlUrl: 'https://github.com/octo/demo/runs/9101', detailsUrl: 'https://github.com/octo/demo/actions/runs/9101', app: 'GitHub Actions', outputTitle: 'Build passed', startedAt: '2026-12-21T08:00:00Z', completedAt: '2026-12-21T08:05:00Z' };
const runDocs = { id: 9102, name: 'ci / docs', status: 'completed', conclusion: 'skipped', state: 'skipped', htmlUrl: null, detailsUrl: null, app: 'GitHub Actions', outputTitle: null, startedAt: '2026-12-21T08:00:00Z', completedAt: '2026-12-21T08:01:00Z' };
const runE2e = { id: 9103, name: 'ci / e2e', status: 'completed', conclusion: 'success', state: 'success', htmlUrl: 'https://github.com/octo/demo/runs/9103', detailsUrl: 'https://github.com/octo/demo/actions/runs/9103', app: 'GitHub Actions', outputTitle: 'E2E passed', startedAt: '2026-12-21T08:00:00Z', completedAt: '2026-12-21T08:06:00Z' };
const statusLint = { id: 9201, context: 'ci/lint', state: 'success', rawState: 'success', description: 'Lint passed', targetUrl: 'https://ci.example.com/build/1', creator: 'octo-user', createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-21T08:01:00Z' };
const statusPreview = { id: 9202, context: 'deploy/preview', state: 'success', rawState: 'success', description: 'Preview ready', targetUrl: 'https://ci.example.com/preview/1', creator: 'octo-user', createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-21T08:02:00Z' };
const runFail = { id: 9111, name: 'ci / test', status: 'completed', conclusion: 'timed_out', state: 'failure', htmlUrl: 'https://github.com/octo/demo/runs/9111', detailsUrl: 'https://github.com/octo/demo/actions/runs/9111', app: 'GitHub Actions', outputTitle: 'Tests timed out', startedAt: '2026-12-21T08:00:00Z', completedAt: '2026-12-21T08:09:00Z' };
const statusFail = { id: 9211, context: 'ci/lint', state: 'failure', rawState: 'error', description: 'Lint failed', targetUrl: 'https://ci.example.com/build/2', creator: 'octo-user', createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-21T08:02:00Z' };
const runPending = { id: 9121, name: 'ci / integration', status: 'in_progress', conclusion: null, state: 'pending', htmlUrl: 'https://github.com/octo/demo/runs/9121', detailsUrl: 'https://github.com/octo/demo/actions/runs/9121', app: 'GitHub Actions', outputTitle: null, startedAt: '2026-12-21T08:00:00Z', completedAt: null };
const statusPending = { id: 9221, context: 'ci/pending', state: 'pending', rawState: 'pending', description: 'Waiting for runner', targetUrl: 'https://ci.example.com/build/3', creator: 'octo-user', createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-21T08:02:00Z' };
const runMystery = { id: 9131, name: 'ci / mystery', status: 'completed', conclusion: 'mystery', state: 'unknown', htmlUrl: null, detailsUrl: null, app: 'Custom CI', outputTitle: null, startedAt: '2026-12-21T08:00:00Z', completedAt: '2026-12-21T08:03:00Z' };

function emptyCounts() { return { total: 0, success: 0, failure: 0, pending: 0, skipped: 0, neutral: 0, unknown: 0 }; }
function countItems(items) {
  const counts = emptyCounts();
  for (const item of items) {
    const state = item.state;
    if (state === 'success' || state === 'failure' || state === 'pending' || state === 'skipped' || state === 'neutral' || state === 'unknown') counts[state] += 1;
    else counts.unknown += 1;
    counts.total += 1;
  }
  return counts;
}
function addCounts(left, right) {
  const counts = emptyCounts();
  for (const key of Object.keys(counts)) counts[key] = left[key] + right[key];
  return counts;
}
function makeSummary(runs, statuses, overrides = {}) {
  const runCounts = countItems(runs);
  const statusCounts = countItems(statuses);
  const counts = addCounts(runCounts, statusCounts);
  let state = 'success';
  if (counts.failure > 0) state = 'failure';
  else if (counts.pending > 0) state = 'pending';
  else if (counts.unknown > 0) state = 'unknown';
  else if (counts.total === 0) state = 'unchecked';
  else if (counts.success === 0) state = 'skipped';
  const issues = [
    ...runs.filter((run) => run.state !== 'success').map((run) => ({ kind: 'check_run', name: run.name, state: run.state, status: run.conclusion || run.status || null, detail: run.outputTitle || run.app || null, url: run.detailsUrl || run.htmlUrl || null })),
    ...statuses.filter((status) => status.state !== 'success').map((status) => ({ kind: 'commit_status', name: status.context, state: status.state, status: status.rawState || null, detail: status.description || null, url: status.targetUrl || null })),
  ];
  return {
    state, total: counts.total, counts,
    checkRuns: { total: runCounts.total, counts: runCounts }, statuses: { total: statusCounts.total, counts: statusCounts },
    complete: true, sources: { checkRuns: { ...okSource }, statuses: { ...okSource } }, issues, notes: [],
    ...overrides,
  };
}
function checksPayload(page, perPage) {
  const readiness = { number: 12, state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean', mergeStateStatus: 'CLEAN', headBranch: 'feature/checks', headSha: HEAD_SHA, baseBranch: 'main', baseSha: BASE_SHA };
  const pullRequest = { number: 12, title: '添加 Checks 与合并就绪', htmlUrl: 'https://github.com/octo/demo/pull/12', state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean', mergeStateStatus: 'CLEAN', headSha: HEAD_SHA, headBranch: 'feature/checks', baseBranch: 'main', checksUrl: 'https://github.com/octo/demo/pull/12/checks' };
  const base = { ok: true, remote, auth: anonAuth, readiness, pullRequest, rateLimit };
  if (mode === 'success') {
    const allRuns = [runBuild, runDocs, runE2e];
    const allStatuses = [statusLint, statusPreview];
    const checkRuns = page === 2
      ? { items: [runE2e], page: 2, perPage, hasMore: false, totalCount: 3 }
      : { items: [runBuild, runDocs], page: 1, perPage, hasMore: true, totalCount: 3 };
    const statuses = page === 2
      ? { items: [statusPreview], page: 2, perPage, hasMore: false, totalCount: 2 }
      : { items: [statusLint], page: 1, perPage, hasMore: true, totalCount: 2 };
    return { ...base, checks: makeSummary(allRuns, allStatuses), checkRuns, statuses };
  }
  if (mode === 'failure') {
    const runs = [runBuild, runFail];
    const statuses = [statusFail];
    return { ...base, checks: makeSummary(runs, statuses), checkRuns: { items: runs, page, perPage, hasMore: false, totalCount: 2 }, statuses: { items: statuses, page, perPage, hasMore: false, totalCount: 1 } };
  }
  if (mode === 'pending') {
    const runs = [runPending];
    const statuses = [statusPending];
    return { ...base, checks: makeSummary(runs, statuses), checkRuns: { items: runs, page, perPage, hasMore: false, totalCount: 1 }, statuses: { items: statuses, page, perPage, hasMore: false, totalCount: 1 } };
  }
  if (mode === 'unknown') {
    const runs = [runMystery];
    return { ...base, checks: makeSummary(runs, []), checkRuns: { items: runs, page, perPage, hasMore: false, totalCount: 1 }, statuses: { items: [], page, perPage, hasMore: false, totalCount: 0 } };
  }
  if (mode === 'degraded' || mode === 'timeout') {
    const message = mode === 'degraded' ? ANON_DEGRADE : TIMEOUT_NOTE;
    const summary = makeSummary([], [statusLint], {
      state: 'unchecked', complete: false,
      sources: { checkRuns: { ok: false, reason: mode === 'degraded' ? 'anonymous' : 'timeout', message, truncated: false }, statuses: { ...okSource } },
      notes: [message],
    });
    return { ...base, checks: summary, checkRuns: { items: [], page, perPage, hasMore: false, totalCount: 0 }, statuses: { items: [statusLint], page, perPage, hasMore: false, totalCount: 1 } };
  }
  return { ...base, checks: makeSummary([runBuild], [statusLint]), checkRuns: { items: [runBuild], page, perPage, hasMore: false, totalCount: 1 }, statuses: { items: [statusLint], page, perPage, hasMore: false, totalCount: 1 } };
}

const prDetail = {
  number: 12, title: '添加 Checks 与合并就绪', body: '这个 PR 增加 Checks 与提交状态只读视图。', htmlUrl: 'https://github.com/octo/demo/pull/12',
  author: 'alice', authorAvatarUrl: null, state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean',
  headBranch: 'feature/checks', headSha: HEAD_SHA, headRepo: 'octo/demo', baseBranch: 'main', baseSha: BASE_SHA, baseRepo: 'octo/demo',
  createdAt: '2026-12-21T08:00:00Z', updatedAt: '2026-12-22T08:00:00Z', closedAt: null, mergedAt: null,
  comments: 0, reviewComments: 0, commits: 1, additions: 2, deletions: 0, changedFiles: 1,
  labels: [], requestedReviewers: [],
};
function bundlePayload() {
  return {
    ok: true, remote, auth: anonAuth, pullRequest: prDetail,
    files: { items: [], page: 1, perPage: 20, hasMore: false },
    commits: { items: [], page: 1, perPage: 20, hasMore: false },
    reviews: { items: [], page: 1, perPage: 30, hasMore: false },
    comments: { items: [], page: 1, perPage: 30, hasMore: false },
    threads: { threads: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0, source: 'rest', canResolve: false, resolvedStateAvailable: false, truncated: false, note: null },
    rateLimit,
  };
}
function overviewPayload() {
  return {
    remote, auth: anonAuth, repository: repo, pullRequests: [pr12], issues: [], releases: [],
    rateLimit, oauth: { enabled: false, scope: 'repo read:user' }, error: null, fetchedAt: '2026-12-22T08:00:00Z',
  };
}

async function mockGitHub(url, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = init.headers || {};
  if (method === 'GET' && url.pathname === '/api/github/overview') return jsonResponse(overviewPayload());
  if (method === 'GET' && url.pathname === '/api/github/pulls/12') { otherGithubCalls.push({ path: url.pathname, headers }); return jsonResponse(bundlePayload()); }
  if (method === 'GET' && url.pathname === '/api/github/pulls/12/checks') {
    const query = Object.fromEntries(url.searchParams);
    checksCalls.push({ headers, query });
    if (mode === 'error') return jsonResponse({ error: '读取检查状态失败（模拟）。', code: 'INTERNAL_ERROR', detail: null }, 500);
    const page = Number(url.searchParams.get('page') || '1');
    const perPage = Number(url.searchParams.get('perPage') || '30');
    return jsonResponse(checksPayload(page, perPage));
  }
  otherGithubCalls.push({ path: url.pathname, headers, method });
  return jsonResponse({ error: '接口不存在。', code: 'NOT_FOUND', detail: null }, 404);
}

const realFetch = globalThis.fetch.bind(globalThis);
const repoSeedResponse = await realFetch(BASE + '/api/repo?path=' + encodeURIComponent(repoPath));
if (!repoSeedResponse.ok) throw new Error('无法读取 UI 测试仓库状态：' + repoSeedResponse.status);
const repoSeed = (await repoSeedResponse.json()).repo;
const mockRepo = { ...repoSeed, ahead: 0, behind: 0, upstream: 'origin/main', upstreamGone: false };
const fetchWrapper = (input, init) => {
  const raw = typeof input === 'string' ? input : input.url;
  const url = new URL(raw, BASE);
  if (url.pathname.startsWith('/api/github/')) return mockGitHub(url, init);
  if (url.pathname === '/api/repo' || url.pathname === '/api/repos/open') return jsonResponse({ repo: mockRepo });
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
  HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement,
  HTMLDialogElement: window.HTMLDialogElement, HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement,
  SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment, NodeList: window.NodeList, HTMLCollection: window.HTMLCollection,
  Range: window.Range, fetch: fetchWrapper,
};
for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
const errors = [];
window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

async function waitFor(predicate, timeout = 25000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await predicate()) return; } catch { /* keep waiting */ }
    await sleep(60);
  }
  throw new Error('waitFor timeout: ' + label);
}
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function tokenHeader(entry) {
  const headers = entry.headers || {};
  return headers['X-Gitrail-Token'] || headers['x-gitrail-token'] || '';
}
async function refreshChecks(expected, label) {
  byText('.github-pr-detail__links button', '刷新详情').click();
  await waitFor(expected, 15000, label);
}

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.github-page .github-repo-card')), 60000, 'GitHub overview loaded');
  ok(document.querySelector('.github-row--pr .github-row__open'), 'PR row exposes detail button');
  document.querySelector('.github-row--pr .github-row__open').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-detail .github-pr-detail__title')), 15000, 'PR detail loads');
  equal(checksCalls.length, 0, 'checks do not run until the user opens the tab');
  byText('.github-pr-tab', '检查').click();
  await waitFor(() => checksCalls.length === 1, 10000, 'checks endpoint requested once');
  await waitFor(() => (byText('.github-pr-tab', '检查')?.textContent || '').includes('5'), 10000, 'checks tab badge populated');
  ok(document.querySelector('.github-pr-detail__title'), 'existing PR detail still renders');
  console.log('Checks fetched on demand without breaking overview');
  await waitFor(() => Boolean(document.querySelector('.github-merge-readiness')), 10000, 'checks tab renders');
  let card = document.querySelector('.github-merge-readiness');
  equal(card.dataset.mergeVerdict, 'ready', 'green checks + clean PR evaluates ready');
  ok(card.textContent.includes('全部通过'), 'success rollup shown');
  ok(card.textContent.includes('成功 4') && card.textContent.includes('跳过 1'), 'unified counts shown');
  ok(card.textContent.includes('未发现阻断项'), 'ready copy shown');
  const checksUrlLink = card.querySelector('.github-merge-readiness__actions a');
  ok(checksUrlLink && checksUrlLink.getAttribute('href') === 'https://github.com/octo/demo/pull/12/checks', 'GitHub checks external link present');
  equal(checksUrlLink.getAttribute('target'), '_blank'); ok((checksUrlLink.getAttribute('rel') || '').includes('noopener'));
  equal(document.querySelectorAll('[data-check-run]').length, 2, 'page 1 check runs rendered');
  equal(document.querySelectorAll('[data-commit-status]').length, 1, 'page 1 commit status rendered');
  const buildRow = document.querySelector('[data-check-run="ci / build"]');
  ok(buildRow && buildRow.textContent.includes('成功') && buildRow.textContent.includes('Build passed'), 'successful check run row');
  const buildLink = buildRow.querySelector('a');
  ok(buildLink && buildLink.getAttribute('href') === 'https://github.com/octo/demo/actions/runs/9101', 'check run links to GitHub details');
  equal(buildLink.getAttribute('target'), '_blank'); ok((buildLink.getAttribute('rel') || '').includes('noopener'));
  const skippedRow = document.querySelector('[data-check-run="ci / docs"]');
  ok(skippedRow && skippedRow.textContent.includes('跳过') && skippedRow.textContent.includes('无详情链接'), 'skipped check without details link');
  const statusRow = document.querySelector('[data-commit-status="ci/lint"]');
  ok(statusRow && statusRow.textContent.includes('成功') && statusRow.textContent.includes('Lint passed'), 'commit status row shown');
  ok(statusRow.querySelector('a')?.getAttribute('href') === 'https://ci.example.com/build/1', 'commit status external link');
  const rerunButtons = Array.from(document.querySelectorAll('.github-pr-checks button')).filter((button) => /重跑|重新运行|取消检查/.test(button.textContent || ''));
  equal(rerunButtons.length, 0, 'no rerun/cancel controls exist');
  ok(document.querySelector('.github-pr-checks__note').textContent.includes('不会重跑检查'), 'read-only note shown');
  ok(checksCalls.every((entry) => !tokenHeader(entry)), 'checks GET carries no local session token');
  equal(checksCalls[0].query.path, repoPath, 'checks request carries repo path');
  equal(checksCalls[0].query.page, '1'); equal(checksCalls[0].query.perPage, '30');
  console.log('Success / skipped / pending styling, counts and external links passed');

  byText('.github-pr-checks button', '加载更多 Checks').click();
  await waitFor(() => Boolean(document.querySelector('[data-check-run="ci / e2e"]')), 10000, 'second checks page appended');
  const page2CheckCall = checksCalls.at(-1);
  equal(page2CheckCall.query.page, '2', 'load more checks requests page 2'); equal(page2CheckCall.query.perPage, '30');
  byText('.github-pr-checks button', '加载更多提交状态').click();
  await waitFor(() => Boolean(document.querySelector('[data-commit-status="deploy/preview"]')), 10000, 'second status page appended');
  const page2StatusCall = checksCalls.at(-1);
  equal(page2StatusCall.query.page, '2', 'load more statuses requests page 2'); equal(page2StatusCall.query.perPage, '30');
  equal(document.querySelectorAll('[data-check-run]').length, 3, 'check runs appended without duplication');
  equal(document.querySelectorAll('[data-commit-status]').length, 2, 'statuses appended without duplication');
  ok(document.querySelector('.github-merge-readiness').textContent.includes('成功 4'), 'summary stays aggregated after pagination');
  console.log('Checks and commit status pagination passed');

  mode = 'failure';
  await refreshChecks(() => document.querySelector('.github-merge-readiness')?.dataset.mergeVerdict === 'blocked', 'failure readiness');
  card = document.querySelector('.github-merge-readiness');
  ok(card.textContent.includes('存在阻断项') && card.textContent.includes('存在失败'), 'failure verdict and rollup shown');
  const failedBlocker = document.querySelector('[data-blocker="CHECKS_FAILED"]');
  ok(failedBlocker, 'CHECKS_FAILED blocker shown');
  ok(failedBlocker.textContent.includes('检查未通过') && failedBlocker.textContent.includes('ci / test') && failedBlocker.textContent.includes('ci/lint'), 'blocker lists failing check names');
  ok(failedBlocker.querySelectorAll('a').length >= 2, 'failing items keep external detail links');
  const timedOutRow = document.querySelector('[data-check-run="ci / test"]');
  ok(timedOutRow && timedOutRow.textContent.includes('失败') && timedOutRow.textContent.includes('结论：timed_out'), 'timed_out check displays as failed');
  const failedStatusRow = document.querySelector('[data-commit-status="ci/lint"]');
  ok(failedStatusRow && failedStatusRow.textContent.includes('失败') && failedStatusRow.textContent.includes('原始状态：error'), 'error commit status displays as failed');
  ok(!card.textContent.includes('未发现阻断项'), 'failed readiness never claims clear');
  console.log('Failure and timed_out readiness blockers passed');

  mode = 'pending';
  await refreshChecks(() => Boolean(document.querySelector('[data-blocker="CHECKS_PENDING"]')), 'pending readiness');
  card = document.querySelector('.github-merge-readiness');
  equal(card.dataset.mergeVerdict, 'pending', 'pending checks evaluate pending');
  const pendingBlocker = document.querySelector('[data-blocker="CHECKS_PENDING"]');
  ok(pendingBlocker.textContent.includes('检查进行中') && pendingBlocker.textContent.includes('ci / integration') && pendingBlocker.textContent.includes('ci/pending'), 'pending blocker lists in-progress names');
  ok(document.querySelector('[data-check-run="ci / integration"]').textContent.includes('进行中'), 'in-progress check row shown');
  ok(document.querySelector('[data-commit-status="ci/pending"]').textContent.includes('进行中'), 'pending status row shown');
  console.log('Pending readiness passed');

  mode = 'unknown';
  await refreshChecks(() => Boolean(document.querySelector('[data-blocker="CHECKS_UNKNOWN"]')), 'unknown readiness');
  card = document.querySelector('.github-merge-readiness');
  equal(card.dataset.mergeVerdict, 'unknown', 'unknown checks evaluate unknown');
  const unknownBlocker = document.querySelector('[data-blocker="CHECKS_UNKNOWN"]');
  ok(unknownBlocker.textContent.includes('检查状态未知') && unknownBlocker.textContent.includes('ci / mystery'), 'unknown blocker names the item');
  ok(card.textContent.includes('状态未知'), 'rollup unknown label shown');
  ok(!card.textContent.includes('未发现阻断项'), 'unknown never claims clear');
  console.log('Unknown readiness passed');

  mode = 'degraded';
  await refreshChecks(() => Boolean(document.querySelector('[data-blocker="CHECKS_UNCHECKED"]') && document.querySelector('.github-pr-checks__notes')?.textContent.includes('匿名')), 'degraded readiness');
  card = document.querySelector('.github-merge-readiness');
  equal(card.dataset.mergeVerdict, 'unknown', 'anonymous degradation evaluates unknown, not ready');
  ok(card.textContent.includes('未检查') && !card.textContent.includes('未发现阻断项') && !card.textContent.includes('全部通过'), 'anonymous degradation never looks green');
  const uncheckedBlocker = document.querySelector('[data-blocker="CHECKS_UNCHECKED"]');
  ok(uncheckedBlocker.textContent.includes('未检查') && uncheckedBlocker.textContent.includes('不代表检查通过'), 'unchecked blocker explains why');
  ok(document.querySelector('.github-pr-checks__notes').textContent.includes(ANON_DEGRADE), 'anonymous degradation note shown');
  equal(document.querySelectorAll('[data-check-run]').length, 0, 'no check runs fabricated from degraded read');
  ok(byText('.github-pr-checks__section', '当前无法读取 Checks 检查').textContent.includes('不代表检查通过'), 'unreadable checks section explains degradation');
  ok(document.querySelector('[data-commit-status="ci/lint"]'), 'readable commit statuses still shown');
  console.log('Anonymous / permission degradation passed');

  mode = 'timeout';
  await refreshChecks(() => document.querySelector('.github-pr-checks__notes')?.textContent.includes('超时') && document.querySelector('[data-blocker="CHECKS_UNCHECKED"]')?.textContent.includes('超时'), 'timeout degradation');
  card = document.querySelector('.github-merge-readiness');
  equal(card.dataset.mergeVerdict, 'unknown', 'timeout degradation evaluates unknown');
  ok(!card.textContent.includes('未发现阻断项') && !card.textContent.includes('全部通过'), 'timeout never looks green');
  ok(document.querySelector('[data-blocker="CHECKS_UNCHECKED"]').textContent.includes('不代表检查通过'), 'timeout blocker explains degradation');
  console.log('Timeout degradation passed');

  mode = 'error';
  byText('.github-pr-detail__links button', '刷新详情').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-checks__error')), 15000, 'checks fetch error shown');
  const errorBox = document.querySelector('.github-pr-checks__error');
  ok(errorBox.textContent.includes('无法读取 Checks 与提交状态') && errorBox.textContent.includes('读取检查状态失败（模拟）'), 'fetch error is visible');
  card = document.querySelector('.github-merge-readiness');
  equal(card.dataset.mergeVerdict, 'unknown', 'fetch error evaluates unknown');
  ok(document.querySelector('[data-blocker="CHECKS_UNAVAILABLE"]'), 'unavailable blocker shown on fetch error');
  ok(!card.textContent.includes('未发现阻断项'), 'fetch error never claims ready');
  equal(document.querySelectorAll('[data-check-run]').length, 0, 'no stale check rows after fetch error');
  mode = 'success';
  errorBox.querySelector('button').click();
  await waitFor(() => Boolean(document.querySelector('[data-check-run="ci / build"]')), 15000, 'retry recovers checks');
  await waitFor(() => document.querySelector('.github-merge-readiness')?.dataset.mergeVerdict === 'ready', 10000, 'retry restores readiness');
  ok(!document.querySelector('.github-pr-checks__error'), 'error cleared after retry');
  console.log('Fetch error and retry passed');

  byText('.github-pr-tab', '概览').click();
  await waitFor(() => Boolean(document.querySelector('.github-pr-body')), 8000, 'overview returns');
  ok(document.querySelector('.github-pr-body').textContent.includes('Checks 与提交状态只读视图'), 'existing overview content still works');
  ok(byText('.github-pr-tab', '文件') && byText('.github-pr-tab', '提交') && byText('.github-pr-tab', '讨论'), 'existing PR tabs preserved');
  ok(otherGithubCalls.every((entry) => !entry.method || entry.method === 'GET'), 'checks UI issues no GitHub write'),
  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('GITHUB_CHECKS_UI_FLOW_OK checks=' + checks + ' checksCalls=' + checksCalls.length);
} catch (error) {
  console.error('GITHUB CHECKS UI FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 2600));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
}
