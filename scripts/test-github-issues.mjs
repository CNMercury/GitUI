import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { createGitHubService } from '../server/github.mjs';
import { GitrailError, gitOrThrow, findRepoRoot } from '../server/git.mjs';
import { createSessionToken, sessionTokenMatches, sanitizeErrorText } from '../server/security.mjs';
import {
  registerGitHubIssueRoutes, parseIssueNumber, parseIssuePagination, parseIssueListState,
  validateIssueTitle, validateIssueBody, validateIssueCommentBody, normalizeIssueLabels, normalizeIssueAssignees,
  normalizeNewIssueInput, normalizeIssueUpdateInput, toIssueDetail, toIssueComment, toIssueLabel, toIssueAssignee,
  mapIssueValidation,
} from '../server/github-issues.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'g3-issues-backend');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
async function expectReject(promise, code, status) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (caught && code) eq(caught.code, code, 'error code');
  if (caught && status !== undefined) eq(caught.status, status, 'error status');
  return caught;
}

async function makeCommittedRepo(name, remotes = {}) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(dir, { recursive: true });
  await gitOrThrow(dir, ['init', '-b', 'main']);
  await gitOrThrow(dir, ['config', 'user.name', 'Issue Tester']);
  await gitOrThrow(dir, ['config', 'user.email', 'issues@example.test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'issue tests\n');
  await gitOrThrow(dir, ['add', '.']);
  await gitOrThrow(dir, ['commit', '-m', 'initial']);
  for (const [remoteName, url] of Object.entries(remotes)) await gitOrThrow(dir, ['remote', 'add', remoteName, url]);
  return dir;
}

function headers(extra = {}) { return { 'content-type': 'application/json', ...extra }; }
function rateHeaders(remaining, limit = 5000, reset = Math.floor(Date.now() / 1000) + 3600) {
  return { 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-limit': String(limit), 'x-ratelimit-reset': String(reset) };
}
function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), { status, headers: headers(extraHeaders) });
}
function createFetch(handler) {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url);
    let body = null;
    if (typeof init.body === 'string') body = JSON.parse(init.body);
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
function user(login) { return { login, avatar_url: 'https://avatars.githubusercontent.com/u/1', html_url: 'https://github.com/' + login }; }
function issuePayload(overrides = {}) {
  return {
    number: 7, title: 'Document the GitHub flow', html_url: 'https://github.com/octo/demo/issues/7',
    user: { login: 'bob', avatar_url: 'https://avatars.githubusercontent.com/u/2', html_url: 'https://github.com/bob' },
    body: 'First line\nSecond line', labels: [{ name: 'docs', color: 'D73A4A', description: 'Documentation' }, { name: 'enhancement', color: '#0969da', description: null }],
    assignees: [{ login: 'octo-user', avatar_url: 'https://avatars.githubusercontent.com/u/3', html_url: 'https://github.com/octo-user' }],
    comments: 2, state: 'open', state_reason: null, locked: false,
    created_at: '2026-12-19T08:00:00Z', updated_at: '2026-12-20T09:00:00Z', closed_at: null, closed_by: null, ...overrides,
  };
}
function commentPayload(overrides = {}) {
  return {
    id: 5001, body: 'Looks good to me', html_url: 'https://github.com/octo/demo/issues/7#issuecomment-5001',
    user: { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/4', html_url: 'https://github.com/alice' },
    created_at: '2026-12-20T08:00:00Z', updated_at: '2026-12-20T08:00:00Z', author_association: 'MEMBER', ...overrides,
  };
}
const TOKEN = 'ghp_issueTestToken1234567890';
const LINK_NEXT = { link: '<https://api.github.com/repositories/42/issues?page=2>; rel="next", <https://api.github.com/repositories/42/issues?page=3>; rel="last"' };

console.log('1 · Issue input validation and payload builders');
{
  eq(parseIssueNumber(7), 7);
  eq(parseIssueNumber(' 42 '), 42);
  for (const bad of [0, -1, '0', '-1', 'abc', '1.2', '01', '', null, undefined, 1e30, '12345678901']) {
    let caught = null;
    try { parseIssueNumber(bad); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE' && caught.status === 400, 'rejects issue number ' + String(bad));
  }
  eq(parseIssuePagination({}, { perPage: 10 }).page, 1);
  eq(parseIssuePagination({}, { perPage: 10 }).perPage, 10);
  eq(parseIssuePagination({ page: '2', perPage: '50' }, { perPage: 10 }).page, 2);
  eq(parseIssuePagination({ page: 3, perPage: 100 }, { perPage: 10 }).perPage, 100);
  for (const bad of [{ page: 0 }, { page: 'abc' }, { page: 1.5 }, { page: 10001 }, { perPage: 0 }, { perPage: 101 }, { perPage: -2 }]) {
    let caught = null;
    try { parseIssuePagination(bad, { perPage: 10 }); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE', 'rejects pagination ' + JSON.stringify(bad));
  }
  eq(parseIssueListState(undefined), 'open');
  eq(parseIssueListState('closed'), 'closed');
  eq(parseIssueListState(' ALL '), 'all');
  let stateError = null;
  try { parseIssueListState('merged'); } catch (error) { stateError = error; }
  ok(stateError && stateError.code === 'GITHUB_INVALID_ISSUE', 'rejects invalid issue state');
  eq(validateIssueTitle('  Fix docs  '), 'Fix docs');
  for (const bad of ['', '   ', null, 5, 'x'.repeat(257), 'bad\u0007title']) {
    let caught = null;
    try { validateIssueTitle(bad); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE', 'rejects invalid title');
  }
  eq(validateIssueBody('', { required: false }), '');
  eq(validateIssueBody('line 1\nline 2'), 'line 1\nline 2');
  ok(validateIssueBody('x'.repeat(65536)).length === 65536, 'accepts maximum body length');
  for (const bad of [null, 7, 'x'.repeat(65537)]) {
    let caught = null;
    try { validateIssueBody(bad); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE', 'rejects invalid body');
  }
  for (const bad of ['', '   ', null, 'x'.repeat(65537)]) {
    let caught = null;
    try { validateIssueCommentBody(bad); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE', 'rejects invalid comment body');
  }
  eq(normalizeIssueLabels([' bug ', 'Bug', 'docs']).join(','), 'bug,docs');
  eq(normalizeIssueLabels([]).length, 0);
  for (const bad of ['bug', [1], [''], ['x'.repeat(51)], Array.from({ length: 101 }, (_, i) => 'l' + i)]) {
    let caught = null;
    try { normalizeIssueLabels(bad); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE', 'rejects invalid labels');
  }
  eq(normalizeIssueAssignees([' octo-user ', 'OCTO-USER', 'alice']).join(','), 'octo-user,alice');
  for (const bad of ['octo', [1], ['-bad'], ['bad-'], ['bad login'], ['@user'], Array.from({ length: 11 }, (_, i) => 'user' + i)]) {
    let caught = null;
    try { normalizeIssueAssignees(bad); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE', 'rejects invalid assignees');
  }
  const created = normalizeNewIssueInput({ title: ' Hello ', body: 'World', labels: ['bug'], assignees: ['alice'], state: 'closed', milestone: 1 });
  eq(created.title, 'Hello');
  eq(created.body, 'World');
  eq(created.labels.join(','), 'bug');
  eq(created.assignees.join(','), 'alice');
  ok(!('state' in created) && !('milestone' in created), 'only whitelisted create fields are kept');
  eq(normalizeNewIssueInput({ title: 'No body' }).body, '');
  const updated = normalizeIssueUpdateInput({ body: '', state: 'closed' });
  eq(Object.keys(updated).sort().join(','), 'body,state');
  eq(updated.body, '', 'empty body can clear the issue body');
  const clearedLabels = normalizeIssueUpdateInput({ labels: [] });
  eq(clearedLabels.labels.length, 0);
  for (const bad of [{}, { state: 'openish' }, { title: '' }, { labels: 'bug' }, { assignees: 'alice' }]) {
    let caught = null;
    try { normalizeIssueUpdateInput(bad); } catch (error) { caught = error; }
    ok(caught && caught.code === 'GITHUB_INVALID_ISSUE', 'rejects invalid update ' + JSON.stringify(bad));
  }
}

console.log('2 · response mapping and validation messages');
{
  const remote = { owner: 'octo', repo: 'demo', fullName: 'octo/demo', webUrl: 'https://github.com/octo/demo' };
  const detail = toIssueDetail(issuePayload(), remote);
  eq(detail.number, 7); eq(detail.title, 'Document the GitHub flow'); eq(detail.body, 'First line\nSecond line');
  eq(detail.state, 'open'); eq(detail.comments, 2); eq(detail.author, 'bob');
  eq(detail.labels.length, 2); eq(detail.labels[0].color, 'd73a4a'); eq(detail.labels[1].color, '0969da'); eq(detail.labels[0].description, 'Documentation');
  eq(detail.assignees[0].login, 'octo-user'); eq(detail.assignees[0].htmlUrl, 'https://github.com/octo-user');
  eq(detail.htmlUrl, 'https://github.com/octo/demo/issues/7');
  const closed = toIssueDetail(issuePayload({ state: 'closed', closed_at: '2026-12-21T08:00:00Z', closed_by: { login: 'carol' }, state_reason: 'completed', title: 'Closed issue' }), remote);
  eq(closed.state, 'closed'); eq(closed.closedBy, 'carol'); eq(closed.stateReason, 'completed');
  eq(toIssueDetail(issuePayload({ pull_request: { url: 'https://api.github.com/repos/octo/demo/pulls/7' } }), remote), null, 'pull requests are never mapped as issues');
  eq(toIssueDetail({ number: 0, title: 'bad' }, remote), null);
  eq(toIssueDetail({ number: 7, title: '   ' }, remote), null);
  const unsafe = toIssueDetail(issuePayload({ html_url: 'javascript:alert(1)', labels: [{ name: 'x', color: 'red' }, { name: '' }], assignees: [{ login: 'eve', avatar_url: 'http://insecure.test/a.png', html_url: 'https://evil.test/eve' }] }), remote);
  eq(unsafe.htmlUrl, 'https://github.com/octo/demo/issues/7', 'non-GitHub links fall back');
  eq(unsafe.labels.length, 1); eq(unsafe.labels[0].color, null, 'invalid colors are dropped');
  eq(unsafe.assignees[0].avatarUrl, null); eq(unsafe.assignees[0].htmlUrl, 'https://github.com/eve');
  eq(toIssueLabel('legacy').name, 'legacy', 'string labels are tolerated'); eq(toIssueLabel('legacy').color, null); eq(toIssueLabel(''), null);
  eq(toIssueAssignee(null), null); eq(toIssueAssignee({ login: '' }), null);
  const comment = toIssueComment(commentPayload(), remote, 7);
  eq(comment.id, 5001); eq(comment.body, 'Looks good to me'); eq(comment.author, 'alice'); eq(comment.authorAssociation, 'MEMBER');
  eq(comment.htmlUrl, 'https://github.com/octo/demo/issues/7#issuecomment-5001');
  eq(toIssueComment(commentPayload({ html_url: 'javascript:alert(1)' }), remote, 7).htmlUrl, 'https://github.com/octo/demo/issues/7#issuecomment-5001');
  eq(toIssueComment({ id: 0 }, remote), null);
  ok(mapIssueValidation({ message: 'Validation Failed', errors: [{ field: 'title', message: "can't be blank" }] }).includes('标题'));
  ok(mapIssueValidation({ message: 'Validation Failed', errors: [{ field: 'body', message: 'is too long (maximum is 65536 characters)' }] }).includes('65536'));
  ok(mapIssueValidation({ message: 'Validation Failed', errors: [{ field: 'assignees', message: 'Assignee is not assignable' }] }).includes('指派人'));
  ok(mapIssueValidation({ message: 'Validation Failed', errors: [{ field: 'labels', code: 'invalid' }] }).includes('标签'));
  ok(mapIssueValidation({ message: 'Issues are disabled for this repo' }).includes('关闭 Issue 功能'));
  ok(mapIssueValidation({ message: 'Repository was archived so is read-only.' }).includes('归档'));
  ok(mapIssueValidation({ message: 'Issue is locked' }).includes('锁定'));
  eq(mapIssueValidation({ message: 'Validation Failed' }), null);
}

console.log('3 · anonymous issue reads, pagination and error mapping');
{
  const repo = await makeCommittedRepo('anonymous', { origin: 'https://github.com/octo/demo.git' });
  const state = { mode: 'list' };
  const fetchState = createFetch((call) => {
    if (call.path === '/repos/octo/demo/issues' && call.method === 'GET') {
      if (state.mode === 'list') {
        return json([
          issuePayload(),
          issuePayload({ number: 99, title: 'PR must be filtered', pull_request: { url: 'https://api.github.com/repos/octo/demo/pulls/99' } }),
          issuePayload({ number: 8, title: 'Second issue', comments: 0 }),
        ], 200, { ...rateHeaders(4998), ...LINK_NEXT });
      }
      if (state.mode === 'no-link') return json([issuePayload(), issuePayload({ number: 8, title: 'Second' })], 200, rateHeaders(4998));
      if (state.mode === 'bad-data') return json({ message: 'unexpected object' }, 200, rateHeaders(4998));
      if (state.mode === 'forbidden') return json({ message: 'Resource not accessible by integration' }, 403, rateHeaders(4998));
      if (state.mode === 'rate') return json({ message: 'API rate limit exceeded' }, 403, { ...rateHeaders(0, 5000, Math.floor(Date.now() / 1000) + 600) });
    }
    if (call.path === '/repos/octo/demo/issues/7' && call.method === 'GET') {
      if (state.mode === 'not-found') return json({ message: 'Not Found' }, 404, rateHeaders(4998));
      if (state.mode === 'gone') return json({ message: 'Gone' }, 410, rateHeaders(4998));
      if (state.mode === 'pr') return json({ number: 7, title: 'A pull request', pull_request: { url: 'https://api.github.com/repos/octo/demo/pulls/7' } }, 200, rateHeaders(4998));
      if (state.mode === 'rate') return json({ message: 'You have exceeded a secondary rate limit' }, 403, { ...rateHeaders(12), 'retry-after': '60' });
      return json(issuePayload(), 200, rateHeaders(4997));
    }
    if (call.path === '/repos/octo/demo/issues/7/comments' && call.method === 'GET') {
      if (state.mode === 'not-found') return json({ message: 'Not Found' }, 404, rateHeaders(4998));
      if (state.mode === 'comments-bad-data') return json({ message: 'bad' }, 200, rateHeaders(4998));
      return json([commentPayload(), commentPayload({ id: 5002, body: 'Second comment' })], 200, { ...rateHeaders(4996), ...LINK_NEXT });
    }
    if (call.path === '/repos/octo/demo/labels' || call.path === '/repos/octo/demo/assignees') {
      if (call.path.endsWith('/labels')) {
        if (call.query.page === '2') return json([{ name: 'triage', color: 'ededed', description: null }], 200, rateHeaders(4995));
        return json([{ name: 'bug', color: 'd73a4a', description: 'Something is broken' }, { name: 'docs', color: '0969da', description: null }], 200, { ...rateHeaders(4996), ...LINK_NEXT });
      }
      if (call.query.page === '2') return json([], 200, rateHeaders(4994));
      return json([user('octo-user'), user('alice')], 200, { ...rateHeaders(4995), ...LINK_NEXT });
    }
    return json({ message: 'Not Found' }, 404);
  });
  const service = makeService(fetchState.fetchImpl, { env: {} });
  const list = await service.listIssues(repo, {});
  eq(list.issues.length, 2, 'pull requests are filtered out of the issue list');
  eq(list.issues[0].number, 7); eq(list.issues[1].number, 8);
  eq(list.state, 'open'); eq(list.page, 1); eq(list.perPage, 10); eq(list.hasMore, true, 'Link rel=next drives hasMore');
  eq(fetchState.calls[0].query.state, 'open'); eq(fetchState.calls[0].query.per_page, '10'); eq(fetchState.calls[0].query.page, '1');
  eq(fetchState.calls[0].query.sort, 'updated'); eq(fetchState.calls[0].query.direction, 'desc');
  eq(authHeader(fetchState.calls[0]), null, 'anonymous read sends no Authorization header');
  const filteredList = await service.listIssues(repo, { state: 'closed', page: 2, perPage: 5 });
  const closedCall = fetchState.calls.at(-1);
  eq(closedCall.query.state, 'closed'); eq(closedCall.query.page, '2'); eq(closedCall.query.per_page, '5');
  eq(filteredList.state, 'closed'); eq(filteredList.page, 2); eq(filteredList.perPage, 5);
  state.mode = 'no-link';
  const fallbackPager = await service.listIssues(repo, { perPage: 2 });
  eq(fallbackPager.hasMore, true, 'fallback infers hasMore when a full page has no Link header');
  const beforeInvalid = fetchState.calls.length;
  await expectReject(service.listIssues(repo, { state: 'bogus' }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.listIssues(repo, { page: 0 }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.listIssues(repo, { perPage: 101 }), 'GITHUB_INVALID_ISSUE', 400);
  eq(fetchState.calls.length, beforeInvalid, 'invalid list input never reaches GitHub');
  state.mode = 'bad-data';
  await expectReject(service.listIssues(repo), 'GITHUB_BAD_RESPONSE', 502);
  state.mode = 'forbidden';
  const forbidden = await expectReject(service.listIssues(repo), 'GITHUB_FORBIDDEN', 403);
  ok(forbidden.message.includes('权限'), '403 explains missing permission');
  state.mode = 'rate';
  const limited = await expectReject(service.listIssues(repo), 'GITHUB_RATE_LIMITED', 429);
  ok(limited.message.includes('重置'), 'rate limit explains when the quota resets');

  state.mode = 'detail';
  const detail = await service.getIssue(repo, '7');
  eq(detail.issue.number, 7); eq(detail.issue.body, 'First line\nSecond line'); eq(detail.issue.labels[0].color, 'd73a4a');
  eq(detail.rateLimit.remaining, 4997);
  ok(!JSON.stringify(detail).toLowerCase().includes('authorization'), 'read payload contains no credentials');
  const beforeBadNumber = fetchState.calls.length;
  await expectReject(service.getIssue(repo, '7/../99'), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.getIssue(repo, 0), 'GITHUB_INVALID_ISSUE', 400);
  eq(fetchState.calls.length, beforeBadNumber, 'invalid issue numbers never reach GitHub');
  state.mode = 'pr';
  await expectReject(service.getIssue(repo, 7), 'GITHUB_NOT_AN_ISSUE', 400);
  state.mode = 'not-found';
  const missingIssue = await expectReject(service.getIssue(repo, 7), 'GITHUB_ISSUE_NOT_FOUND', 404);
  ok(missingIssue.message.includes('Issue #7'), '404 names the requested issue');
  state.mode = 'gone';
  const goneIssue = await expectReject(service.getIssue(repo, 7), 'GITHUB_ISSUE_GONE', 410);
  ok(goneIssue.message.includes('刷新'), '410 tells the user to refresh');
  state.mode = 'rate';
  const secondary = await expectReject(service.getIssue(repo, 7), 'GITHUB_RATE_LIMITED', 429);
  ok(secondary.message.includes('上限'), 'secondary rate limits are mapped to 429');

  state.mode = 'comments';
  const comments = await service.listIssueComments(repo, 7, { page: 1, perPage: 2 });
  const commentCall = fetchState.calls.at(-1);
  eq(commentCall.path, '/repos/octo/demo/issues/7/comments');
  eq(commentCall.query.page, '1'); eq(commentCall.query.per_page, '2');
  eq(comments.comments.length, 2); eq(comments.comments[0].id, 5001); eq(comments.hasMore, true); eq(comments.page, 1); eq(comments.perPage, 2);
  await service.listIssueComments(repo, 7, { page: 2, perPage: 2 });
  eq(fetchState.calls.at(-1).query.page, '2');
  await expectReject(service.listIssueComments(repo, 'abc'), 'GITHUB_INVALID_ISSUE', 400);
  state.mode = 'comments-bad-data';
  await expectReject(service.listIssueComments(repo, 7), 'GITHUB_BAD_RESPONSE', 502);
  state.mode = 'not-found';
  await expectReject(service.listIssueComments(repo, 7), 'GITHUB_ISSUE_NOT_FOUND', 404);

  const beforeOptions = fetchState.calls.length;
  state.mode = 'options';
  const options = await service.listIssueOptions(repo);
  eq(options.labels.map((label) => label.name).join(','), 'bug,docs,triage', 'labels are paginated and merged');
  eq(options.assignees.map((assignee) => assignee.login).join(','), 'octo-user,alice', 'assignees are paginated and merged');
  const optionCalls = fetchState.calls.slice(beforeOptions);
  ok(optionCalls.some((call) => call.path === '/repos/octo/demo/labels' && call.query.page === '2'), 'second labels page requested');
  ok(optionCalls.some((call) => call.path === '/repos/octo/demo/assignees' && call.query.page === '2'), 'second assignees page requested');
  ok(optionCalls.every((call) => call.query.per_page === '100'), 'options request 100 entries per page');
  ok(optionCalls.every((call) => authHeader(call) === null), 'anonymous metadata reads carry no token');

  const bare = await makeCommittedRepo('no-remote');
  await expectReject(service.listIssues(bare), 'GITHUB_REMOTE_NOT_FOUND', 400);
  await expectReject(service.getIssue(bare, 7), 'GITHUB_REMOTE_NOT_FOUND', 400);
  await expectReject(service.listIssueOptions(bare), 'GITHUB_REMOTE_NOT_FOUND', 400);
}

console.log('4 · authenticated Issue writes and recoverable failures');
{
  const repo = await makeCommittedRepo('writes', { origin: 'https://github.com/octo/demo.git' });
  const state = { mode: 'ok', reply: null, targetPr: false };
  const fetchState = createFetch((call) => {
    if (call.path === '/user') {
      if (authHeader(call) === 'Bearer ' + TOKEN) return json(user('octo-user'), 200, rateHeaders(4999));
      return json({ message: 'Bad credentials' }, 401, rateHeaders(4999));
    }
    if (call.path === '/repos/octo/demo/issues' && call.method === 'POST') {
      if (state.mode === 'validation') return json({ message: 'Validation Failed', errors: [{ field: 'assignees', message: 'Assignee is not assignable' }] }, 422, rateHeaders(4998));
      if (state.mode === 'forbidden') return json({ message: 'Resource not accessible by integration' }, 403, rateHeaders(4998));
      if (state.mode === 'rate') return json({ message: 'API rate limit exceeded' }, 403, { ...rateHeaders(0, 5000, Math.floor(Date.now() / 1000) + 600) });
      if (state.mode === 'not-found') return json({ message: 'Not Found' }, 404, rateHeaders(4998));
      if (state.mode === 'unavailable') return json({ message: 'Server Error' }, 500, rateHeaders(4998));
      if (state.mode === 'bad-data') return json({ message: 'unexpected' }, 200, rateHeaders(4998));
      if (state.mode === 'echo-token') return json({ message: 'Validation Failed', errors: [{ field: 'title', message: 'Bad header Authorization: Bearer ' + TOKEN }] }, 422, rateHeaders(4998));
      const created = issuePayload({ number: 101, title: call.body.title, body: call.body.body, labels: (call.body.labels || []).map((name) => ({ name, color: 'd73a4a' })), assignees: (call.body.assignees || []).map((login) => user(login)), comments: 0 });
      return json(created, 201, rateHeaders(4997));
    }
    if (call.path === '/repos/octo/demo/issues/7' && call.method === 'GET') {
      if (state.mode === 'not-found') return json({ message: 'Not Found' }, 404, rateHeaders(4998));
      if (state.mode === 'gone') return json({ message: 'Gone' }, 410, rateHeaders(4998));
      if (state.targetPr) return json(issuePayload({ number: 7, title: 'A pull request', pull_request: { url: 'https://api.github.com/repos/octo/demo/pulls/7' } }), 200, rateHeaders(4998));
      return json(issuePayload(), 200, rateHeaders(4998));
    }
    if (call.path === '/repos/octo/demo/issues/7' && call.method === 'PATCH') {
      if (state.mode === 'not-found') return json({ message: 'Not Found' }, 404, rateHeaders(4998));
      if (state.mode === 'gone') return json({ message: 'Gone' }, 410, rateHeaders(4998));
      if (state.mode === 'validation') return json({ message: 'Validation Failed', errors: [{ field: 'body', message: 'body cannot be blank' }] }, 422, rateHeaders(4998));
      if (state.mode === 'locked') return json({ message: 'Validation Failed', errors: [{ message: 'Issue is locked' }] }, 422, rateHeaders(4998));
      if (state.mode === 'forbidden') return json({ message: 'Resource not accessible by integration' }, 403, rateHeaders(4998));
      if (state.mode === 'rate') return json({ message: 'You have exceeded a secondary rate limit' }, 429, rateHeaders(2));
      return json(issuePayload({ ...call.body, labels: (call.body.labels || ['docs']).map((name) => ({ name, color: 'd73a4a' })), assignees: (call.body.assignees || ['octo-user']).map((login) => user(login)) }), 200, rateHeaders(4996));
    }
    if (call.path === '/repos/octo/demo/issues/7/comments' && call.method === 'POST') {
      if (state.mode === 'validation') return json({ message: 'Validation Failed', errors: [{ field: 'body', message: 'body cannot be blank' }] }, 422, rateHeaders(4998));
      if (state.mode === 'forbidden') return json({ message: 'Resource not accessible by integration' }, 403, rateHeaders(4998));
      if (state.mode === 'not-found') return json({ message: 'Not Found' }, 404, rateHeaders(4998));
      if (state.mode === 'rate') return json({ message: 'API rate limit exceeded' }, 403, { ...rateHeaders(0, 5000, Math.floor(Date.now() / 1000) + 600) });
      return json(commentPayload({ id: 9101, body: call.body.body }), 201, rateHeaders(4995));
    }
    return json({ message: 'Not Found' }, 404);
  });
  const anonymous = makeService(fetchState.fetchImpl, { env: {} });
  const before = fetchState.calls.length;
  const anonCreate = await expectReject(anonymous.createIssue(repo, { title: 'Hello', body: 'World' }), 'GITHUB_AUTH_REQUIRED', 401);
  ok(anonCreate.message.includes('连接 GitHub 账号后才能创建 Issue'), 'anonymous create explains login requirement');
  await expectReject(anonymous.updateIssue(repo, 7, { title: 'Changed' }), 'GITHUB_AUTH_REQUIRED', 401);
  const anonComment = await expectReject(anonymous.createIssueComment(repo, 7, { body: 'Hello' }), 'GITHUB_AUTH_REQUIRED', 401);
  ok(anonComment.message.includes('连接 GitHub 账号后才能发表评论'), 'anonymous comment explains login requirement');
  eq(fetchState.calls.length, before, 'anonymous writes never reach GitHub');

  const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
  const created = await service.createIssue(repo, { title: ' New issue ', body: 'Body\nwith lines', labels: ['bug', 'docs'], assignees: ['octo-user'], state: 'closed', unknown: true });
  eq(created.issue.number, 101); eq(created.issue.title, 'New issue'); eq(created.issue.body, 'Body\nwith lines');
  const createCall = fetchState.calls.find((call) => call.method === 'POST' && call.path === '/repos/octo/demo/issues');
  ok(createCall, 'issue creation reached GitHub');
  eq(authHeader(createCall), 'Bearer ' + TOKEN, 'authenticated write carries the bearer token');
  eq(JSON.stringify(createCall.body), JSON.stringify({ title: 'New issue', body: 'Body\nwith lines', labels: ['bug', 'docs'], assignees: ['octo-user'] }), 'create payload contains only whitelisted fields');
  ok(!JSON.stringify(created).includes(TOKEN), 'create result never exposes the token');

  const callsBeforeValidation = fetchState.calls.length;
  await expectReject(service.createIssue(repo, { title: '   ', body: 'x' }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.createIssue(repo, { title: 'x'.repeat(257) }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.createIssue(repo, { title: 'ok', body: 'x'.repeat(65537) }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.createIssue(repo, { title: 'ok', labels: ['bad\u0000label'] }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.createIssue(repo, { title: 'ok', assignees: ['not a login'] }), 'GITHUB_INVALID_ISSUE', 400);
  eq(fetchState.calls.length, callsBeforeValidation, 'local validation fails before any GitHub request');

  state.mode = 'validation';
  const invalidIssue = await expectReject(service.createIssue(repo, { title: 'Hello', assignees: ['alice'] }), 'GITHUB_VALIDATION', 422);
  ok(invalidIssue.message.includes('指派人'), '422 validation is mapped to an actionable message');
  state.mode = 'forbidden';
  const forbiddenCreate = await expectReject(service.createIssue(repo, { title: 'Hello' }), 'GITHUB_FORBIDDEN', 403);
  ok(forbiddenCreate.message.includes('Issues 读写权限'), '403 explains Issue permission requirements');
  state.mode = 'rate';
  const limitedCreate = await expectReject(service.createIssue(repo, { title: 'Hello' }), 'GITHUB_RATE_LIMITED', 429);
  ok(limitedCreate.message.includes('重置'), 'rate-limited create explains when to retry');
  state.mode = 'not-found';
  await expectReject(service.createIssue(repo, { title: 'Hello' }), 'GITHUB_REPO_NOT_FOUND', 404);
  state.mode = 'unavailable';
  await expectReject(service.createIssue(repo, { title: 'Hello' }), 'GITHUB_API_UNAVAILABLE', 502);
  state.mode = 'bad-data';
  await expectReject(service.createIssue(repo, { title: 'Hello' }), 'GITHUB_BAD_RESPONSE', 502);
  state.mode = 'echo-token';
  const echoed = await expectReject(service.createIssue(repo, { title: 'Hello' }), 'GITHUB_VALIDATION', 422);
  ok(!echoed.message.includes(TOKEN) && !String(echoed.detail || '').includes(TOKEN), 'tokens echoed by GitHub are sanitized');

  state.mode = 'ok';
  const titleOnly = await service.updateIssue(repo, 7, { title: 'Renamed' });
  eq(titleOnly.issue.title, 'Renamed');
  let updateCall = fetchState.calls.at(-1);
  eq(updateCall.method, 'PATCH'); eq(updateCall.path, '/repos/octo/demo/issues/7');
  eq(JSON.stringify(updateCall.body), JSON.stringify({ title: 'Renamed' }), 'partial update only sends the title');
  eq(authHeader(updateCall), 'Bearer ' + TOKEN);
  await service.updateIssue(repo, 7, { body: '' });
  updateCall = fetchState.calls.at(-1);
  eq(JSON.stringify(updateCall.body), JSON.stringify({ body: '' }), 'empty body clears the body');
  await service.updateIssue(repo, 7, { state: 'closed' });
  eq(JSON.stringify(fetchState.calls.at(-1).body), JSON.stringify({ state: 'closed' }));
  await service.updateIssue(repo, 7, { labels: [], assignees: ['alice'] });
  eq(JSON.stringify(fetchState.calls.at(-1).body), JSON.stringify({ labels: [], assignees: ['alice'] }));
  const titleBodyUpdate = await service.updateIssue(repo, 7, { title: 'Edited', body: 'Edited body', state: 'open', labels: ['bug'], assignees: ['octo-user'] });
  eq(titleBodyUpdate.issue.title, 'Edited');
  eq(Object.keys(fetchState.calls.at(-1).body).sort().join(','), 'assignees,body,labels,state,title');

  state.targetPr = true;
  const callsBeforePrTarget = fetchState.calls.length;
  await expectReject(service.updateIssue(repo, 7, { title: 'Must not change PR' }), 'GITHUB_NOT_AN_ISSUE', 400);
  await expectReject(service.createIssueComment(repo, 7, { body: 'Must not comment on PR' }), 'GITHUB_NOT_AN_ISSUE', 400);
  const prWriteCalls = fetchState.calls.slice(callsBeforePrTarget).filter((call) => (call.method === 'PATCH' || call.method === 'POST') && call.path.startsWith('/repos/octo/demo/issues/7'));
  eq(prWriteCalls.length, 0, 'PR-number Issue writes are rejected before PATCH/POST');
  state.targetPr = false;
  const callsBeforeUpdateValidation = fetchState.calls.length;
  await expectReject(service.updateIssue(repo, 7, {}), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.updateIssue(repo, 7, { state: 'merged' }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.updateIssue(repo, 0, { state: 'closed' }), 'GITHUB_INVALID_ISSUE', 400);
  eq(fetchState.calls.length, callsBeforeUpdateValidation, 'invalid updates never reach GitHub');

  state.mode = 'not-found';
  await expectReject(service.updateIssue(repo, 7, { title: 'Missing' }), 'GITHUB_ISSUE_NOT_FOUND', 404);
  state.mode = 'gone';
  await expectReject(service.updateIssue(repo, 7, { title: 'Gone' }), 'GITHUB_ISSUE_GONE', 410);
  state.mode = 'validation';
  const blankBody = await expectReject(service.updateIssue(repo, 7, { body: '' }), 'GITHUB_VALIDATION', 422);
  ok(blankBody.message.includes('不能为空'), '422 body validation is translated');
  state.mode = 'locked';
  const locked = await expectReject(service.updateIssue(repo, 7, { state: 'closed' }), 'GITHUB_VALIDATION', 422);
  ok(locked.message.includes('锁定'), 'locked issues get a specific explanation');
  state.mode = 'forbidden';
  const forbiddenUpdate = await expectReject(service.updateIssue(repo, 7, { state: 'closed' }), 'GITHUB_FORBIDDEN', 403);
  ok(forbiddenUpdate.message.includes('Issues 读写权限'), 'update 403 explains permissions');
  state.mode = 'rate';
  await expectReject(service.updateIssue(repo, 7, { state: 'closed' }), 'GITHUB_RATE_LIMITED', 429);

  state.mode = 'ok';
  const commented = await service.createIssueComment(repo, 7, { body: '  Hello from Gitrail  ' });
  eq(commented.comment.id, 9101); eq(commented.comment.body, '  Hello from Gitrail  ');
  const commentCall = fetchState.calls.at(-1);
  eq(commentCall.method, 'POST'); eq(commentCall.path, '/repos/octo/demo/issues/7/comments');
  eq(JSON.stringify(commentCall.body), JSON.stringify({ body: '  Hello from Gitrail  ' }), 'comment body is preserved exactly');
  const callsBeforeCommentValidation = fetchState.calls.length;
  await expectReject(service.createIssueComment(repo, 7, { body: '   ' }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.createIssueComment(repo, 7, { body: 'x'.repeat(65537) }), 'GITHUB_INVALID_ISSUE', 400);
  await expectReject(service.createIssueComment(repo, 0, { body: 'Hello' }), 'GITHUB_INVALID_ISSUE', 400);
  eq(fetchState.calls.length, callsBeforeCommentValidation, 'invalid comments never reach GitHub');
  state.mode = 'validation';
  await expectReject(service.createIssueComment(repo, 7, { body: 'Hello' }), 'GITHUB_VALIDATION', 422);
  state.mode = 'forbidden';
  const forbiddenComment = await expectReject(service.createIssueComment(repo, 7, { body: 'Hello' }), 'GITHUB_FORBIDDEN', 403);
  ok(forbiddenComment.message.includes('Issues 读写权限'), 'comment 403 explains permissions');
  state.mode = 'not-found';
  await expectReject(service.createIssueComment(repo, 7, { body: 'Hello' }), 'GITHUB_ISSUE_NOT_FOUND', 404);
  state.mode = 'rate';
  await expectReject(service.createIssueComment(repo, 7, { body: 'Hello' }), 'GITHUB_RATE_LIMITED', 429);

  const badTokenService = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: 'ghp_invalidToken123456789' } });
  const invalidAuth = await expectReject(badTokenService.createIssue(repo, { title: 'Hello' }), 'GITHUB_AUTH_REQUIRED', 401);
  ok(invalidAuth.message.includes('无效或已过期'), 'invalid token explains that credentials expired');
  state.mode = 'ok';
  const healthy = await service.createIssue(repo, { title: 'After failures' });
  eq(healthy.issue.title, 'After failures', 'service remains usable after prior failures');
}

console.log('5 · route wiring and session-token protection');
{
  const repo = await makeCommittedRepo('routes', { origin: 'https://github.com/octo/demo.git' });
  const sessionToken = createSessionToken();
  const calls = [];
  const stub = {
    listIssues: async (root, input) => { calls.push(['listIssues', root, input]); return { issues: [], state: 'open', page: 1, perPage: 10, hasMore: false, rateLimit: null }; },
    getIssue: async (root, number) => { calls.push(['getIssue', root, number]); return { issue: { number: 7 }, rateLimit: null }; },
    listIssueComments: async (root, number, input) => { calls.push(['listIssueComments', root, number, input]); return { comments: [], page: 1, perPage: 20, hasMore: false, rateLimit: null }; },
    listIssueOptions: async (root) => { calls.push(['listIssueOptions', root]); return { labels: [], assignees: [], rateLimit: null }; },
    createIssue: async (root, input) => { calls.push(['createIssue', root, input]); return { issue: { number: 21, title: input.title }, rateLimit: null }; },
    updateIssue: async (root, number, input) => { calls.push(['updateIssue', root, number, input]); return { issue: { number: 7 }, rateLimit: null }; },
    createIssueComment: async (root, number, input) => { calls.push(['createIssueComment', root, number, input]); return { comment: { id: 1 }, rateLimit: null }; },
  };
  const app = express();
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const supplied = typeof req.headers['x-gitrail-token'] === 'string' ? req.headers['x-gitrail-token'] : '';
    if (!sessionTokenMatches(sessionToken, supplied)) return res.status(403).json({ error: '缺少或无效的本地会话令牌，请刷新 Gitrail 页面后重试。', code: 'SESSION_TOKEN_INVALID', detail: null });
    next();
  });
  app.use(express.json({ limit: '256kb' }));
  const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  const rootOf = async (req) => findRepoRoot(req.method === 'GET' ? req.query.path : req.body?.path);
  registerGitHubIssueRoutes(app, { wrap, rootOf, github: stub });
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof GitrailError) {
      return res.status(err.status || 400).json({
        error: sanitizeErrorText(err.message, { maxLength: 1000, secrets: [sessionToken] }),
        code: err.code || 'GIT_ERROR',
        detail: err.detail == null ? null : sanitizeErrorText(err.detail, { maxLength: 2000, secrets: [sessionToken] }),
      });
    }
    return res.status(500).json({ error: '服务器内部错误，请稍后重试。', code: 'INTERNAL_ERROR', detail: null });
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = async (method, url, body, token) => {
    const response = await fetch(base + url, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token === undefined ? {} : { 'x-gitrail-token': token }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    return { status: response.status, data };
  };
  try {
    const noToken = await request('POST', '/api/github/issues', { path: repo, title: 'Blocked' });
    eq(noToken.status, 403); eq(noToken.data.code, 'SESSION_TOKEN_INVALID');
    const wrongToken = await request('POST', '/api/github/issue/update', { path: repo, number: 7, state: 'closed' }, 'wrong');
    eq(wrongToken.status, 403);
    const noTokenComment = await request('POST', '/api/github/issue/comments', { path: repo, number: 7, body: 'no' });
    eq(noTokenComment.status, 403);
    eq(calls.length, 0, 'unauthenticated writes are rejected before any handler runs');

    const created = await request('POST', '/api/github/issues', { path: repo, title: 'Route issue', body: 'Body', labels: ['bug'], assignees: ['alice'], admin: true }, sessionToken);
    eq(created.status, 201); eq(created.data.ok, true); eq(created.data.issue.number, 21);
    eq(calls.at(-1)[0], 'createIssue'); eq(calls.at(-1)[1], fs.realpathSync.native(repo));
    eq(JSON.stringify(calls.at(-1)[2]), JSON.stringify({ title: 'Route issue', body: 'Body', labels: ['bug'], assignees: ['alice'] }), 'route forwards only issue fields');
    const updated = await request('POST', '/api/github/issue/update', { path: repo, number: 7, title: 'T', state: 'closed', labels: [], assignees: [], admin: true, milestone: 3 }, sessionToken);
    eq(updated.status, 200); eq(updated.data.ok, true);
    eq(calls.at(-1)[0], 'updateIssue'); eq(calls.at(-1)[2], 7);
    eq(JSON.stringify(calls.at(-1)[3]), JSON.stringify({ title: 'T', state: 'closed', labels: [], assignees: [] }), 'route ignores unknown update fields');
    const emptyUpdate = await request('POST', '/api/github/issue/update', { path: repo, number: 7, admin: true }, sessionToken);
    eq(emptyUpdate.status, 200); eq(calls.at(-1)[0], 'updateIssue'); eq(JSON.stringify(calls.at(-1)[3]), JSON.stringify({}));
    const commented = await request('POST', '/api/github/issue/comments', { path: repo, number: 7, body: 'Hello' }, sessionToken);
    eq(commented.status, 201); eq(calls.at(-1)[0], 'createIssueComment'); eq(calls.at(-1)[2], 7); eq(calls.at(-1)[3].body, 'Hello');

    const list = await request('GET', '/api/github/issues?path=' + encodeURIComponent(repo) + '&state=closed&page=2&per_page=5');
    eq(list.status, 200); eq(calls.at(-1)[0], 'listIssues'); eq(calls.at(-1)[2].state, 'closed'); eq(calls.at(-1)[2].page, '2'); eq(calls.at(-1)[2].perPage, '5');
    const issue = await request('GET', '/api/github/issue?path=' + encodeURIComponent(repo) + '&number=7');
    eq(issue.status, 200); eq(calls.at(-1)[0], 'getIssue'); eq(calls.at(-1)[2], '7');
    const comments = await request('GET', '/api/github/issue/comments?path=' + encodeURIComponent(repo) + '&number=7&page=3&per_page=2');
    eq(comments.status, 200); eq(calls.at(-1)[0], 'listIssueComments'); eq(calls.at(-1)[2], '7'); eq(calls.at(-1)[3].page, '3'); eq(calls.at(-1)[3].perPage, '2');
    const options = await request('GET', '/api/github/issue-options?path=' + encodeURIComponent(repo));
    eq(options.status, 200); eq(calls.at(-1)[0], 'listIssueOptions');

    const beforeMissing = calls.length;
    const missingPath = await request('GET', '/api/github/issues');
    ok(missingPath.status === 400 && missingPath.data.code === 'PATH_REQUIRED', 'routes require a repository path');
    eq(calls.length, beforeMissing, 'missing path never reaches the GitHub service');
    const badBody = await fetch(base + '/api/github/issues', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitrail-token': sessionToken }, body: '[]' });
    eq(badBody.status, 400, 'non-object JSON body is rejected by validation');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

console.log('GITHUB ISSUE CHECKS PASSED: ' + checks);
fs.rmSync(SANDBOX, { recursive: true, force: true });
