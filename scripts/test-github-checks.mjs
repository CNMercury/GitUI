import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGitHubService } from '../server/github.mjs';
import { gitOrThrow } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-github-checks-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function deep(actual, expected, message) { assert.deepEqual(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function expectReject(promise, code, status) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (caught && code) eq(caught.code, code, 'error code ' + code);
  if (caught && status !== undefined) eq(caught.status, status, 'error status ' + code);
  return caught;
}

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const TOKEN = 'ghp_test_checks_token_1234567890abcdef';
const PULL_PATH = '/repos/octo/demo/pulls/12';
const CHECKS_PATH = '/repos/octo/demo/commits/' + HEAD_SHA + '/check-runs';
const STATUS_PATH = '/repos/octo/demo/commits/' + HEAD_SHA + '/status';

async function makeRepo(name, remotes = { origin: 'https://github.com/octo/demo.git' }) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(dir, { recursive: true });
  await gitOrThrow(dir, ['init', '-b', 'main']);
  for (const [remoteName, url] of Object.entries(remotes)) await gitOrThrow(dir, ['remote', 'add', remoteName, url]);
  return dir;
}
function rateHeaders(remaining = 4990, limit = 5000) {
  return { 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-limit': String(limit), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
}
function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...extraHeaders } });
}
function createFetch(handler) {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url);
    let body = null;
    if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    const call = {
      url: String(url), host: parsed.hostname, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams),
      method: init.method || 'GET', headers: init.headers || {}, body,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }
  return { fetchImpl, calls };
}
function makeService(fetchImpl, extra = {}) {
  return createGitHubService({ fetchImpl, env: {}, ghTokenProvider: async () => null, ...extra });
}
function authHeader(call) { return call.headers.Authorization || call.headers.authorization || null; }

function checkRun(overrides = {}) {
  return {
    id: 1001, name: 'ci / build', status: 'completed', conclusion: 'success',
    html_url: 'https://github.com/octo/demo/runs/1001', details_url: 'https://github.com/octo/demo/actions/runs/1001',
    app: { name: 'GitHub Actions' }, output: { title: 'Build passed', summary: 'ok' },
    started_at: '2026-12-21T08:00:00Z', completed_at: '2026-12-21T08:05:00Z',
    ...overrides,
  };
}
function statusEntry(overrides = {}) {
  return {
    id: 5001, context: 'ci/lint', state: 'success', description: 'Lint passed',
    target_url: 'https://ci.example.com/build/1', creator: { login: 'octo-user' },
    created_at: '2026-12-21T08:00:00Z', updated_at: '2026-12-21T08:01:00Z',
    ...overrides,
  };
}
function prData(overrides = {}) {
  return {
    number: 12, title: 'Add checks and merge readiness', body: 'Checks summary.', html_url: 'https://github.com/octo/demo/pull/12',
    user: { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
    state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean',
    head: { ref: 'feature/checks', sha: HEAD_SHA, repo: { full_name: 'octo/demo' } },
    base: { ref: 'main', sha: '89abcdef0123456789abcdef0123456789abcdef', repo: { full_name: 'octo/demo' } },
    created_at: '2026-12-20T08:00:00Z', updated_at: '2026-12-21T09:00:00Z', closed_at: null, merged_at: null,
    comments: 0, review_comments: 0, commits: 1, additions: 1, deletions: 0, changed_files: 1,
    labels: [], requested_reviewers: [],
    ...overrides,
  };
}
function combinedState(statuses) {
  if (statuses.some((entry) => entry.state === 'failure' || entry.state === 'error')) return 'failure';
  if (statuses.some((entry) => entry.state === 'pending')) return 'pending';
  if (statuses.length > 0 && statuses.every((entry) => entry.state === 'success')) return 'success';
  return 'pending';
}
function mockGitHub({ checkRuns = [], statuses = [], checksMode = 'ok', statusMode = 'ok', prMode = 'ok', prOverrides = {}, checkRunsOverride = null, statusesOverride = null } = {}) {
  const modes = { checkRuns: checksMode, statuses: statusMode };
  async function fail(mode) {
    if (mode === 'timeout') { const error = new Error('The operation was aborted due to timeout'); error.name = 'TimeoutError'; throw error; }
    if (mode === 'network') throw new TypeError('fetch failed');
    if (mode === '403') return json({ message: 'Resource not accessible by integration' }, 403, rateHeaders(4990));
    if (mode === '429') return json({ message: 'API rate limit exceeded' }, 403, rateHeaders(0));
    if (mode === '404') return json({ message: 'Not Found' }, 404, rateHeaders(4990));
    if (mode === '500') return json({ message: 'Server Error' }, 500, rateHeaders(4990));
    if (mode === 'bad') return json({ total_count: 1, check_runs: 'nope', statuses: 'nope' }, 200, rateHeaders(4990));
    return null;
  }
  async function handler(call) {
    eq(call.host, 'api.github.com', 'only GitHub API hosts are requested');
    if (call.path === '/user') {
      if (authHeader(call)) return json({ login: 'octo-user', name: 'Octo User', avatar_url: 'https://avatars.githubusercontent.com/u/1', html_url: 'https://github.com/octo-user' }, 200, rateHeaders(4999));
      return json({ message: 'Requires authentication' }, 401, rateHeaders(60, 60));
    }
    if (call.path === PULL_PATH) {
      if (prMode === '404') return json({ message: 'Not Found' }, 404, rateHeaders(4990));
      return json(prData(prOverrides), 200, rateHeaders(4998));
    }
    if (call.path === '/graphql') {
      // G2 shared readiness helper adds this authenticated mergeStateStatus query after integration.
      return json({ data: { repository: { pullRequest: {
        id: 'PR_kwDO12', mergeable: true, mergeStateStatus: 'CLEAN', isDraft: false, state: 'OPEN', merged: false,
        baseRefName: 'main', baseRefOid: '89abcdef0123456789abcdef0123456789abcdef', headRefName: 'feature/checks', headRefOid: HEAD_SHA,
      } }, rateLimit: { cost: 1, remaining: 4990, resetAt: '2026-12-28T10:00:00Z', limit: 5000 } } }, 200, rateHeaders(4990));
    }
    if (call.path === CHECKS_PATH || call.path === STATUS_PATH) {
      const kind = call.path === CHECKS_PATH ? 'checkRuns' : 'statuses';
      const mode = modes[kind];
      if (mode === 'timeout' || mode === 'network') await fail(mode);
      const failed = await fail(mode);
      if (failed) return failed;
      const page = Number(call.query.page || 1);
      const perPage = Number(call.query.per_page || 30);
      const source = kind === 'checkRuns' ? (checkRunsOverride || checkRuns) : (statusesOverride || statuses);
      const slice = source.slice((page - 1) * perPage, page * perPage);
      const headers = rateHeaders(4997);
      if (mode === 'link' && page === 1) headers.link = '<https://api.github.com/next>; rel="next"';
      if (kind === 'checkRuns') return json({ total_count: source.length, check_runs: slice }, 200, headers);
      return json({ state: combinedState(source), total_count: source.length, statuses: slice, sha: HEAD_SHA }, 200, headers);
    }
    return json({ message: 'Not Found' }, 404, rateHeaders(4990));
  }
  return createFetch(handler);
}

let readinessModulePromise = null;
async function loadReadinessModule() {
  if (!readinessModulePromise) {
    readinessModulePromise = (async () => {
      try { return await import('../src/lib/mergeReadiness.ts'); }
      catch (error) {
        if (error?.code !== 'ERR_UNKNOWN_FILE_EXTENSION' && !/strip-types|TypeScript/i.test(String(error?.message || ''))) throw error;
        const ts = await import('typescript');
        const source = fs.readFileSync(path.join(ROOT, 'src/lib/mergeReadiness.ts'), 'utf8');
        const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
        const tempFile = path.join(SANDBOX, 'mergeReadiness.transpiled.mjs');
        fs.writeFileSync(tempFile, output, 'utf8');
        return import(pathToFileURL(tempFile).href);
      }
    })();
  }
  return readinessModulePromise;
}

async function runService(dir, factory, options = {}) {
  const mock = factory();
  const service = makeService(mock.fetchImpl, options);
  return { service, mock, calls: mock.calls };
}

try {
  const repo = await makeRepo('checks-repo');
  const noRemoteRepo = await makeRepo('checks-no-remote', {});

  console.log('1 · anonymous all-green aggregation, normalization and query contract');
  {
    const runs = [checkRun(), checkRun({ id: 1002, name: 'ci / docs', status: 'completed', conclusion: 'skipped', details_url: 'http://insecure.example.com/run', html_url: 'javascript:alert(1)' })];
    const statuses = [statusEntry(), statusEntry({ id: 5002, context: 'deploy/preview', state: 'success', target_url: 'http://insecure.example.com/ci', description: null, creator: null })];
    const { service, mock } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.remote.fullName, 'octo/demo', 'remote normalized');
    eq(result.auth.authenticated, false, 'anonymous auth state');
    eq(result.pullRequest.number, 12); eq(result.pullRequest.state, 'open'); eq(result.pullRequest.draft, false);
    eq(result.pullRequest.mergeable, true); eq(result.pullRequest.mergeableState, 'clean');
    eq(result.pullRequest.mergeStateStatus, null, 'standalone branch has no G2 GraphQL mergeStateStatus');
    eq(result.pullRequest.headSha, HEAD_SHA);
    eq(result.pullRequest.checksUrl, 'https://github.com/octo/demo/pull/12/checks', 'checks external link');
    eq(result.readiness.number, 12); eq(result.readiness.headSha, HEAD_SHA); eq(result.readiness.baseSha, '89abcdef0123456789abcdef0123456789abcdef');
    eq(result.checks.state, 'success', 'rollup success');
    eq(result.checks.total, 4);
    deep(result.checks.counts, { total: 4, success: 3, failure: 0, pending: 0, skipped: 1, neutral: 0, unknown: 0 }, 'unified item counts');
    eq(result.checks.checkRuns.total, 2); eq(result.checks.statuses.total, 2);
    eq(result.checks.complete, true);
    eq(result.checks.sources.checkRuns.ok, true); eq(result.checks.sources.checkRuns.reason, null); eq(result.checks.sources.statuses.ok, true);
    eq(result.checks.issues.length, 1, 'skipped item listed as non-success issue');
    eq(result.checks.issues[0].name, 'ci / docs'); eq(result.checks.issues[0].state, 'skipped');
    eq(result.checks.notes.length, 0);
    const build = result.checkRuns.items[0];
    eq(build.name, 'ci / build'); eq(build.state, 'success'); eq(build.status, 'completed'); eq(build.conclusion, 'success');
    eq(build.detailsUrl, 'https://github.com/octo/demo/actions/runs/1001'); eq(build.htmlUrl, 'https://github.com/octo/demo/runs/1001');
    eq(build.app, 'GitHub Actions'); eq(build.outputTitle, 'Build passed');
    const skipped = result.checkRuns.items[1];
    eq(skipped.state, 'skipped'); eq(skipped.detailsUrl, null, 'http details URL rejected'); eq(skipped.htmlUrl, null, 'javascript URL rejected');
    eq(result.checkRuns.page, 1); eq(result.checkRuns.perPage, 30); eq(result.checkRuns.hasMore, false); eq(result.checkRuns.totalCount, 2);
    eq(result.statuses.items[0].context, 'ci/lint'); eq(result.statuses.items[0].state, 'success'); eq(result.statuses.items[0].rawState, 'success');
    eq(result.statuses.items[0].targetUrl, 'https://ci.example.com/build/1'); eq(result.statuses.items[0].creator, 'octo-user');
    const unsafeStatus = result.statuses.items[1];
    eq(unsafeStatus.state, 'success'); eq(unsafeStatus.targetUrl, null, 'http target URL rejected'); eq(unsafeStatus.creator, null);
    ok(!('ok' in result), 'route layer owns ok:true');
    const checkCalls = mock.calls.filter((call) => call.path === CHECKS_PATH);
    const statusCalls = mock.calls.filter((call) => call.path === STATUS_PATH);
    ok(checkCalls.every((call) => call.query.filter === 'latest'), 'check-runs always filter=latest');
    deep(checkCalls.map((call) => call.query.per_page + '@' + call.query.page), ['30@1', '100@1'], 'display page + aggregate scan for checks');
    deep(statusCalls.map((call) => call.query.per_page + '@' + call.query.page), ['30@1', '100@1'], 'display page + aggregate scan for commit statuses');
    ok(mock.calls.every((call) => authHeader(call) === null), 'anonymous calls carry no Authorization header');
    ok(mock.calls.every((call) => !call.url.includes('token')), 'token never in URL');
  }

  console.log('2 · multi-page aggregation with pagination and failure hidden on a later page');
  {
    const runs = [];
    for (let index = 0; index < 150; index += 1) runs.push(checkRun({ id: 2000 + index, name: 'check-' + index, status: 'completed', conclusion: index === 120 ? 'failure' : 'success' }));
    const statuses = [];
    for (let index = 0; index < 45; index += 1) statuses.push(statusEntry({ id: 6000 + index, context: 'ctx-' + index, state: index === 40 ? 'pending' : 'success' }));
    const { service, mock } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const page1 = await service.getPullRequestChecks(repo, 12, { page: 1, perPage: 30 });
    eq(page1.checkRuns.items.length, 30); eq(page1.checkRuns.hasMore, true); eq(page1.checkRuns.totalCount, 150);
    eq(page1.checkRuns.items[0].name, 'check-0'); eq(page1.checkRuns.items[29].name, 'check-29');
    eq(page1.statuses.items.length, 30); eq(page1.statuses.hasMore, true); eq(page1.statuses.totalCount, 45);
    eq(page1.checks.checkRuns.total, 150, 'summary covers every check-run page');
    eq(page1.checks.statuses.total, 45, 'summary covers every status page');
    eq(page1.checks.state, 'failure', 'failure on aggregate page 2 is never hidden');
    eq(page1.checks.counts.failure, 1); eq(page1.checks.counts.pending, 1);
    eq(page1.checks.complete, true);
    ok(page1.checks.issues.some((item) => item.name === 'check-120' && item.state === 'failure'), 'failing later-page check listed');
    ok(page1.checks.issues.some((item) => item.name === 'ctx-40' && item.state === 'pending'), 'pending later-page status listed');
    const checkCalls1 = mock.calls.filter((call) => call.path === CHECKS_PATH);
    deep(checkCalls1.map((call) => call.query.per_page + '@' + call.query.page), ['30@1', '100@1', '100@2'], 'aggregate scans both check-run pages');
    const statusCalls1 = mock.calls.filter((call) => call.path === STATUS_PATH);
    deep(statusCalls1.map((call) => call.query.per_page + '@' + call.query.page), ['30@1', '100@1'], '45 statuses fit one aggregate page');

    const page2 = await service.getPullRequestChecks(repo, 12, { page: 2, perPage: 30 });
    eq(page2.checkRuns.page, 2); eq(page2.checkRuns.items.length, 30); eq(page2.checkRuns.items[0].name, 'check-30'); eq(page2.checkRuns.hasMore, true);
    eq(page2.statuses.page, 2); eq(page2.statuses.items.length, 15); eq(page2.statuses.items[0].context, 'ctx-30'); eq(page2.statuses.hasMore, false);
    eq(page2.checks.state, 'failure', 'page 2 keeps the full aggregate rollup');
    const checkCalls2 = mock.calls.filter((call) => call.path === CHECKS_PATH).slice(checkCalls1.length);
    deep(checkCalls2.map((call) => call.query.per_page + '@' + call.query.page), ['30@2', '100@1', '100@2'], 'page 2 display + aggregate scan');
    const statusCalls2 = mock.calls.filter((call) => call.path === STATUS_PATH).slice(statusCalls1.length);
    deep(statusCalls2.map((call) => call.query.per_page + '@' + call.query.page), ['30@2', '100@1'], 'page 2 display + aggregate scan');
  }

  console.log('3 · per_page=100&page=1 shares the display/aggregate request');
  {
    const runs = [checkRun()];
    const statuses = [statusEntry()];
    const { service, mock } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const result = await service.getPullRequestChecks(repo, 12, { page: '1', perPage: '100' });
    eq(result.checkRuns.perPage, 100); eq(result.checkRuns.items.length, 1); eq(result.checks.state, 'success');
    eq(mock.calls.filter((call) => call.path === CHECKS_PATH).length, 1, 'check-runs page reused for aggregate scan');
    eq(mock.calls.filter((call) => call.path === STATUS_PATH).length, 1, 'status page reused for aggregate scan');
  }

  console.log('4 · Link header hasMore, truncation bound and dedupe');
  {
    const runs = [checkRun()];
    const statuses = [statusEntry()];
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses, checksMode: 'link' }));
    const result = await service.getPullRequestChecks(repo, 12, { page: 1, perPage: 30 });
    eq(result.checkRuns.hasMore, true, 'Link rel=next wins over total_count for display hasMore');
    eq(result.checks.sources.checkRuns.truncated, false, 'aggregate stops after empty page 2');
  }
  {
    const runs = [];
    for (let index = 0; index < 1001; index += 1) runs.push(checkRun({ id: 3000 + index, name: 'bulk-' + index }));
    const statuses = [];
    for (let index = 0; index < 1001; index += 1) statuses.push(statusEntry({ id: 7000 + index, context: 'bulk-ctx-' + index }));
    const { service, mock } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const result = await service.getPullRequestChecks(repo, 12, { page: 1, perPage: 30 });
    eq(result.checks.checkRuns.total, 1000, 'check-run aggregate is capped at 1000');
    eq(result.checks.statuses.total, 1000, 'commit status aggregate is capped at 1000');
    eq(result.checks.sources.checkRuns.truncated, true); eq(result.checks.sources.statuses.truncated, true);
    eq(result.checks.state, 'unchecked', 'truncated aggregate never rolls up to success');
    eq(result.checks.complete, false);
    ok(result.checks.notes.length >= 1 && result.checks.notes.every((note) => note.includes('1000')), 'truncation notes explain the limit');
    eq(mock.calls.filter((call) => call.path === CHECKS_PATH && call.query.per_page === '100').length, 10, 'aggregate scan bounded to 10 pages');
    eq(mock.calls.filter((call) => call.path === STATUS_PATH && call.query.per_page === '100').length, 10, 'status aggregate bounded to 10 pages');
  }
  {
    const runs = [checkRun({ id: 1, name: 'dup' }), checkRun({ id: 2, name: 'unique' })];
    const statuses = [statusEntry({ context: 'same' }), statusEntry({ id: 5002, context: 'same' }), statusEntry({ id: 5003, context: 'other' })];
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.statuses.total, 2, 'duplicate status contexts counted once');
    eq(result.checks.checkRuns.total, 2);
  }

  console.log('5 · success/failure/timed_out/pending/skipped/unknown rollups');
  {
    const runs = [
      checkRun({ id: 1, name: 'ok' }),
      checkRun({ id: 2, name: 'boom', status: 'completed', conclusion: 'failure' }),
      checkRun({ id: 3, name: 'slow', status: 'completed', conclusion: 'timed_out', details_url: 'https://github.com/octo/demo/actions/runs/3' }),
    ];
    const statuses = [statusEntry({ context: 'ci/error', state: 'error' })];
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'failure'); eq(result.checks.counts.failure, 3); eq(result.checks.counts.success, 1);
    const slow = result.checkRuns.items.find((run) => run.name === 'slow');
    eq(slow.conclusion, 'timed_out'); eq(slow.state, 'failure', 'timed_out maps to failure');
    eq(result.statuses.items[0].rawState, 'error'); eq(result.statuses.items[0].state, 'failure', 'error maps to failure');
    const names = result.checks.issues.map((item) => item.name);
    ok(names.includes('boom') && names.includes('slow') && names.includes('ci/error'), 'all failing items surfaced');
    const boom = result.checks.issues.find((item) => item.name === 'boom');
    eq(boom.url, 'https://github.com/octo/demo/actions/runs/1001');
  }
  {
    const runs = [
      checkRun({ id: 1, name: 'queued-run', status: 'queued', conclusion: null, completed_at: null }),
      checkRun({ id: 2, name: 'running-run', status: 'in_progress', conclusion: null, completed_at: null }),
    ];
    const statuses = [statusEntry({ context: 'ci/pending', state: 'pending' })];
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'pending'); eq(result.checks.counts.pending, 3);
    eq(result.checkRuns.items[0].state, 'pending'); eq(result.checkRuns.items[1].state, 'pending');
    eq(result.statuses.items[0].state, 'pending');
    ok(result.checks.issues.every((item) => item.state === 'pending'));
  }
  {
    const runs = [
      checkRun({ id: 1, name: 'skipped-run', status: 'completed', conclusion: 'skipped' }),
      checkRun({ id: 2, name: 'neutral-run', status: 'completed', conclusion: 'neutral' }),
    ];
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses: [] }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'skipped', 'only skipped/neutral rolls up to skipped, never success');
    eq(result.checks.counts.skipped, 1); eq(result.checks.counts.neutral, 1); eq(result.checks.counts.success, 0);
    eq(result.checks.complete, true);
  }
  {
    const runs = [
      checkRun({ id: 1, name: 'mystery-run', status: 'completed', conclusion: 'mystery' }),
      checkRun({ id: 2, name: 'weird-status', status: 'teleported', conclusion: null }),
    ];
    const statuses = [statusEntry({ context: 'ci/weird', state: 'weird' })];
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: runs, statuses }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unknown'); eq(result.checks.counts.unknown, 3);
    eq(result.checkRuns.items[0].state, 'unknown'); eq(result.checkRuns.items[1].state, 'unknown');
    eq(result.statuses.items[0].state, 'unknown'); eq(result.statuses.items[0].rawState, 'weird');
    ok(result.checks.issues.every((item) => item.state === 'unknown'));
  }
  {
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: [], statuses: [] }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unchecked', 'no checks/statuses is unchecked, not success');
    eq(result.checks.total, 0); eq(result.checks.complete, true);
    eq(result.checks.issues.length, 0);
  }

  console.log('6 · anonymous / forbidden / rate-limited / not-found degradation never fake green');
  {
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: [], statuses: [statusEntry()], checksMode: '403' }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unchecked', '403 on checks degrades to unchecked');
    eq(result.checks.sources.checkRuns.ok, false); eq(result.checks.sources.checkRuns.reason, 'anonymous');
    ok(result.checks.sources.checkRuns.message.includes('不代表检查通过'));
    eq(result.checks.complete, false);
    eq(result.checkRuns.items.length, 0); eq(result.checkRuns.hasMore, false);
    eq(result.checks.statuses.total, 1, 'readable source still summarized');
    ok(result.checks.notes.some((note) => note.includes('匿名')), 'anonymous note surfaced');
  }
  {
    const { service, mock } = await runService(repo, () => mockGitHub({ checkRuns: [checkRun()], statuses: [], statusMode: '403' }), { env: { GITHUB_TOKEN: TOKEN } });
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.auth.authenticated, true); eq(result.auth.login, 'octo-user');
    eq(result.checks.state, 'unchecked', 'forbidden statuses prevents a green rollup');
    eq(result.checks.sources.statuses.reason, 'forbidden');
    eq(result.checks.sources.checkRuns.ok, true);
    ok(result.checks.notes.some((note) => note.includes('权限')));
    const serialized = JSON.stringify(result);
    ok(!serialized.includes(TOKEN), 'token never appears in checks response');
    const checksCall = mock.calls.find((call) => call.path === CHECKS_PATH);
    const statusCall = mock.calls.find((call) => call.path === STATUS_PATH);
    ok(checksCall && authHeader(checksCall) === 'Bearer ' + TOKEN, 'checks read uses authenticated bearer');
    ok(statusCall && authHeader(statusCall) === 'Bearer ' + TOKEN, 'status read uses authenticated bearer');
  }

  console.log('7 · timeout / network / malformed-response degradation leaves PR readable');
  {
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: [], statuses: [statusEntry()], checksMode: 'timeout' }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unchecked'); eq(result.checks.sources.checkRuns.reason, 'timeout');
    ok(result.checks.sources.checkRuns.message.includes('超时'));
    eq(result.checks.sources.statuses.ok, true);
  }
  {
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: [checkRun()], statuses: [statusEntry()], statusMode: 'network' }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unchecked'); eq(result.checks.sources.statuses.reason, 'network');
  }
  {
    const { service } = await runService(repo, () => mockGitHub({ checksMode: 'bad', statuses: [statusEntry()] }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unchecked'); eq(result.checks.sources.checkRuns.reason, 'bad_response');
  }
  {
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: [], statuses: [statusEntry()], checksMode: '404' }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unchecked'); eq(result.checks.sources.checkRuns.reason, 'not_found');
  }
  {
    const { service } = await runService(repo, () => mockGitHub({ checkRuns: [], statuses: [statusEntry()], checksMode: '429' }));
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'unchecked'); eq(result.checks.sources.checkRuns.reason, 'rate_limited');
    ok(result.rateLimit && result.rateLimit.remaining === 0 && result.rateLimit.resetAt, 'rate limit metadata kept');
  }

  console.log('8 · authenticated reads carry token only in Authorization; input validation makes no GitHub request');
  {
    const { service, mock } = await runService(repo, () => mockGitHub({ checkRuns: [checkRun()], statuses: [statusEntry()] }), { env: { GITHUB_TOKEN: TOKEN } });
    const result = await service.getPullRequestChecks(repo, 12);
    eq(result.checks.state, 'success'); eq(result.auth.authenticated, true);
    ok(mock.calls[0].path === '/user', 'credential validated first');
    ok(authHeader(mock.calls[0]) === 'Bearer ' + TOKEN, 'token sent as Authorization bearer');
    for (const call of mock.calls) {
      ok(!call.url.includes(TOKEN), 'token absent from URL');
      ok(JSON.stringify(call.body || null).indexOf(TOKEN) === -1, 'token absent from request body');
    }
    ok(!JSON.stringify(result).includes(TOKEN), 'token absent from response');
  }
  {
    const { service, mock } = await runService(repo, () => mockGitHub({ checkRuns: [checkRun()], statuses: [statusEntry()] }));
    await expectReject(service.getPullRequestChecks(repo, 0), 'GITHUB_INVALID_PULL_REQUEST', 400);
    await expectReject(service.getPullRequestChecks(repo, 'abc'), 'GITHUB_INVALID_PULL_REQUEST', 400);
    await expectReject(service.getPullRequestChecks(repo, 12, { page: 0 }), 'GITHUB_INVALID_PAGE', 400);
    await expectReject(service.getPullRequestChecks(repo, 12, { page: 1001 }), 'GITHUB_INVALID_PAGE', 400);
    await expectReject(service.getPullRequestChecks(repo, 12, { page: 'x' }), 'GITHUB_INVALID_PAGE', 400);
    await expectReject(service.getPullRequestChecks(repo, 12, { perPage: 0 }), 'GITHUB_INVALID_PER_PAGE', 400);
    await expectReject(service.getPullRequestChecks(repo, 12, { perPage: 101 }), 'GITHUB_INVALID_PER_PAGE', 400);
    eq(mock.calls.length, 0, 'invalid input makes zero GitHub requests');
    await expectReject(service.getPullRequestChecks(noRemoteRepo, 12), 'GITHUB_REMOTE_NOT_FOUND');
    eq(mock.calls.length, 0, 'repo without GitHub remote makes zero GitHub requests');
  }
  {
    const { service } = await runService(repo, () => mockGitHub({ prMode: '404' }));
    const error = await expectReject(service.getPullRequestChecks(repo, 12), 'GITHUB_PULL_REQUEST_NOT_FOUND', 404);
    ok(!String(error?.message || '').includes('C:\\'), 'error never leaks absolute paths');
  }

  console.log('9 · pure evaluateMergeReadiness contract (shared with G2)');
  {
    const readiness = await loadReadinessModule();
    const { evaluateMergeReadiness, combineMergeReadiness } = readiness;
    const counts = (overrides = {}) => ({ total: 0, success: 0, failure: 0, pending: 0, skipped: 0, neutral: 0, unknown: 0, ...overrides });
    function summary(overrides = {}) {
      const baseCounts = counts(overrides.counts);
      const total = baseCounts.total || baseCounts.success + baseCounts.failure + baseCounts.pending + baseCounts.skipped + baseCounts.neutral + baseCounts.unknown;
      return {
        state: 'success', total, counts: { ...baseCounts, total },
        checkRuns: { total, counts: { ...baseCounts, total } }, statuses: { total: 0, counts: counts() },
        complete: true,
        sources: {
          checkRuns: { ok: true, reason: null, message: null, truncated: false },
          statuses: { ok: true, reason: null, message: null, truncated: false },
        },
        issues: [], notes: [],
        ...overrides,
      };
    }
    const pr = (overrides = {}) => ({ state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean', ...overrides });
    const green = summary({ counts: { success: 2 }, total: 2 });
    const ready = evaluateMergeReadiness({ pullRequest: pr(), checks: green });
    eq(ready.ready, true); eq(ready.verdict, 'ready'); eq(ready.blockers.length, 0); eq(ready.checksState, 'success');

    const failedSummary = summary({ state: 'failure', counts: { success: 1, failure: 2 }, total: 3, issues: [
      { kind: 'check_run', name: 'ci / build', state: 'failure', status: 'failure', detail: 'Build failed', url: 'https://github.com/octo/demo/runs/1' },
      { kind: 'commit_status', name: 'ci / lint', state: 'failure', status: 'error', detail: 'Lint error', url: null },
    ] });
    const failed = evaluateMergeReadiness({ pullRequest: pr(), checks: failedSummary });
    eq(failed.ready, false); eq(failed.verdict, 'blocked');
    const failedBlocker = failed.blockers.find((entry) => entry.code === 'CHECKS_FAILED');
    ok(failedBlocker, 'failure blocker present');
    ok(failedBlocker.detail.includes('ci / build') && failedBlocker.detail.includes('ci / lint'), 'failing names listed');
    eq(failedBlocker.severity, 'blocked'); eq(failedBlocker.source, 'checks');
    eq(failedBlocker.items.length, 2);

    const pendingSummary = summary({ state: 'pending', counts: { pending: 1 }, total: 1, issues: [
      { kind: 'check_run', name: 'ci / test', state: 'pending', status: 'in_progress', detail: null, url: null },
    ] });
    const pending = evaluateMergeReadiness({ pullRequest: pr(), checks: pendingSummary });
    eq(pending.verdict, 'pending'); eq(pending.ready, false);
    ok(pending.blockers.some((entry) => entry.code === 'CHECKS_PENDING' && entry.detail.includes('ci / test')));

    const unknownSummary = summary({ state: 'unknown', counts: { unknown: 1 }, total: 1, issues: [
      { kind: 'check_run', name: 'mystery', state: 'unknown', status: 'mystery', detail: null, url: null },
    ] });
    const unknown = evaluateMergeReadiness({ pullRequest: pr(), checks: unknownSummary });
    eq(unknown.verdict, 'unknown'); eq(unknown.ready, false);
    ok(unknown.blockers.some((entry) => entry.code === 'CHECKS_UNKNOWN'));

    const uncheckedSummary = summary({ state: 'unchecked', counts: {}, total: 0, notes: ['无法读取检查状态，已按“未检查”处理。'] });
    const unchecked = evaluateMergeReadiness({ pullRequest: pr(), checks: uncheckedSummary });
    eq(unchecked.verdict, 'unknown'); eq(unchecked.ready, false, 'unchecked is never ready/green');
    ok(unchecked.blockers.some((entry) => entry.code === 'CHECKS_UNCHECKED' && entry.detail.includes('未检查')));
    eq(unchecked.checksState, 'unchecked');

    const noChecks = evaluateMergeReadiness({ pullRequest: pr(), checks: null });
    eq(noChecks.ready, false); eq(noChecks.verdict, 'unknown');
    ok(noChecks.blockers.some((entry) => entry.code === 'CHECKS_UNAVAILABLE'));

    const partial = evaluateMergeReadiness({ pullRequest: pr(), checks: summary({ counts: { success: 1 }, total: 1, complete: false }) });
    eq(partial.ready, false, 'incomplete summary never ready');
    ok(partial.blockers.some((entry) => entry.code === 'CHECKS_UNCHECKED'));

    const skipped = evaluateMergeReadiness({ pullRequest: pr(), checks: summary({ state: 'skipped', counts: { skipped: 1 }, total: 1 }) });
    eq(skipped.ready, true, 'explicit skipped conclusion is non-blocking like GitHub'); eq(skipped.verdict, 'ready');

    const cases = [
      ['merge conflict mergeable=false', pr({ mergeable: false, mergeableState: 'dirty' }), 'blocked', 'MERGE_CONFLICT'],
      ['mergeable still calculating', pr({ mergeable: null }), 'pending', 'MERGEABILITY_UNKNOWN'],
      ['draft PR', pr({ draft: true }), 'blocked', 'PR_DRAFT'],
      ['closed PR', pr({ state: 'closed' }), 'blocked', 'PR_CLOSED'],
      ['merged PR', pr({ state: 'closed', merged: true }), 'blocked', 'PR_MERGED'],
      ['branch protection blocked', pr({ mergeableState: 'blocked' }), 'blocked', 'BRANCH_PROTECTION_BLOCKED'],
      ['behind base branch', pr({ mergeableState: 'behind' }), 'blocked', 'BRANCH_BEHIND'],
      ['unstable merge state', pr({ mergeableState: 'unstable' }), 'blocked', 'MERGE_STATE_UNSTABLE'],
      ['unknown merge state', pr({ mergeableState: 'unknown' }), 'pending', 'MERGE_STATE_UNKNOWN'],
      ['pre-receive hooks', pr({ mergeableState: 'has_hooks' }), 'pending', 'BRANCH_HOOKS'],
    ];
    for (const [label, pullRequest, verdict, code] of cases) {
      const evaluated = evaluateMergeReadiness({ pullRequest, checks: green });
      eq(evaluated.verdict, verdict, label + ' verdict');
      eq(evaluated.ready, false, label + ' is not ready');
      ok(evaluated.blockers.some((entry) => entry.code === code), label + ' blocker ' + code);
    }

    const withReviews = evaluateMergeReadiness({
      pullRequest: pr(), checks: green,
      extraBlockers: [{ code: 'REVIEW_CHANGES_REQUESTED', label: '审查要求修改', detail: '有审查者请求修改。', severity: 'blocked', source: 'reviews' }],
    });
    eq(withReviews.verdict, 'blocked'); eq(withReviews.ready, false);
    eq(withReviews.blockers.filter((entry) => entry.code === 'REVIEW_CHANGES_REQUESTED').length, 1);
    const combined = combineMergeReadiness(ready, [{ code: 'REVIEW_REQUIRED', label: '需要审查', detail: '尚未满足审查要求。', severity: 'pending', source: 'reviews' }]);
    eq(combined.verdict, 'pending'); eq(combined.ready, false);
    eq(combineMergeReadiness(ready, []).ready, true, 'combine with no extra blockers keeps ready');
    eq(combineMergeReadiness(ready, [{ code: 'REVIEW_REQUIRED', label: '需要审查', detail: 'x', severity: 'pending', source: 'reviews' }, { code: 'REVIEW_REQUIRED', label: 'dup', detail: 'x', severity: 'blocked', source: 'reviews' }]).blockers.filter((entry) => entry.code === 'REVIEW_REQUIRED').length, 1, 'extra blockers deduped by code');
  }

  console.log('10 · service output + evaluator: timed_out becomes a hard blocker, unchecked never ready');
  {
    const { evaluateMergeReadiness } = await loadReadinessModule();
    const timed = mockGitHub({ checkRuns: [checkRun({ name: 'slow', conclusion: 'timed_out' })], statuses: [] });
    const timedService = makeService(timed.fetchImpl);
    const timedResult = await timedService.getPullRequestChecks(repo, 12);
    const timedReadiness = evaluateMergeReadiness({ pullRequest: timedResult.pullRequest, checks: timedResult.checks });
    eq(timedResult.checks.state, 'failure');
    eq(timedReadiness.verdict, 'blocked'); eq(timedReadiness.ready, false);
    ok(timedReadiness.blockers.some((entry) => entry.code === 'CHECKS_FAILED' && entry.items?.some((item) => item.name === 'slow')));

    const degraded = mockGitHub({ checkRuns: [checkRun()], statuses: [statusEntry()], statusMode: 'timeout' });
    const degradedService = makeService(degraded.fetchImpl);
    const degradedResult = await degradedService.getPullRequestChecks(repo, 12);
    const degradedReadiness = evaluateMergeReadiness({ pullRequest: degradedResult.pullRequest, checks: degradedResult.checks });
    eq(degradedResult.checks.state, 'unchecked');
    eq(degradedReadiness.verdict, 'unknown'); eq(degradedReadiness.ready, false, 'timeout degradation never fake green');
  }

  console.log('11 · route registration smoke test (isolated port, no GitHub network)');
  {
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => { const address = probe.address(); const value = typeof address === 'object' && address ? address.port : 0; probe.close(() => resolve(value)); });
    });
    const base = 'http://127.0.0.1:' + port;
    const dataDir = path.join(SANDBOX, 'route-data');
    const ghConfigDir = path.join(SANDBOX, 'route-gh');
    fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(ghConfigDir, { recursive: true });
    const child = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], {
      cwd: ROOT,
      env: {
        ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '',
        GITHUB_TOKEN: '', GH_TOKEN: '', GH_CONFIG_DIR: ghConfigDir, XDG_CONFIG_HOME: ghConfigDir,
        GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    try {
      const deadline = Date.now() + 20000;
      let ready = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error('server exited early: ' + stderr);
        try { const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) }); if (response.ok) { ready = true; break; } } catch { /* wait */ }
        await sleep(150);
      }
      ok(ready, 'isolated test server started on a free port');
      const get = async (pathname) => {
        const response = await fetch(base + pathname);
        const data = await response.json().catch(() => null);
        return { status: response.status, data };
      };
      let response = await get('/api/github/pulls/0/checks?path=' + encodeURIComponent(repo));
      eq(response.status, 400, 'checks route registered'); eq(response.data?.code, 'GITHUB_INVALID_PULL_REQUEST');
      response = await get('/api/github/pulls/12/checks?path=' + encodeURIComponent(repo) + '&page=0');
      eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_PAGE');
      response = await get('/api/github/pulls/12/checks?path=' + encodeURIComponent(repo) + '&perPage=101');
      eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_PER_PAGE');
      response = await get('/api/github/pulls/12/checks?path=');
      eq(response.status, 400); eq(response.data?.code, 'PATH_REQUIRED');
      response = await get('/api/github/pulls/12/checks?path=' + encodeURIComponent(noRemoteRepo));
      eq(response.data?.code, 'GITHUB_REMOTE_NOT_FOUND', 'valid route reaches service and reports missing GitHub remote without network');
    } finally {
      if (child.exitCode === null) child.kill();
      const deadline = Date.now() + 5000;
      while (child.exitCode === null && Date.now() < deadline) await sleep(100);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }

  console.log('GITHUB CHECKS TESTS PASSED: ' + checks);
} catch (error) {
  console.error('GITHUB CHECKS TEST ERROR', error.stack || error);
  process.exitCode = 1;
} finally {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
}

