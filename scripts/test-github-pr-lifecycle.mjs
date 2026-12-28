import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHubService } from '../server/github.mjs';
import { gitOrThrow } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-github-pr-lifecycle-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function deep(actual, expected, message) { assert.deepEqual(actual, expected, message); checks += 1; }
async function expectReject(promise, code, status) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (caught && code) eq(caught.code, code, 'error code ' + code);
  if (caught && status !== undefined) eq(caught.status, status, 'error status ' + code);
  return caught;
}

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const BASE_SHA = '89abcdef0123456789abcdef0123456789abcdef';
const MERGED_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const TOKEN = 'ghp_test_pr_lifecycle_token_1234567890';

async function makeRepo(name, remotes = { origin: 'https://github.com/octo/demo.git' }) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(dir, { recursive: true });
  await gitOrThrow(dir, ['init', '-b', 'main']);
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
function empty204(extraHeaders = {}) {
  return new Response(null, { status: 204, headers: extraHeaders });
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
function authService(fetchImpl) {
  return makeService(fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
}
function authHeader(call) { return call.headers.Authorization || call.headers.authorization || null; }
function user(login) { return { login, name: login + ' Name', avatar_url: 'https://avatars.githubusercontent.com/u/1', html_url: 'https://github.com/' + login }; }
function prDetailData(overrides = {}) {
  return {
    number: 12, title: 'Add PR lifecycle', body: 'Lifecycle body.', html_url: 'https://github.com/octo/demo/pull/12',
    user: { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
    state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean', node_id: 'PR_kwDO12',
    head: { ref: 'feature/lifecycle', sha: HEAD_SHA, repo: { full_name: 'octo/demo' } },
    base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
    created_at: '2026-12-20T08:00:00Z', updated_at: '2026-12-21T09:00:00Z', closed_at: null, merged_at: null,
    comments: 2, review_comments: 3, commits: 4, additions: 10, deletions: 2, changed_files: 1,
    labels: [], requested_reviewers: [], requested_teams: [],
    ...overrides,
  };
}
function graphqlMergeReadiness(overrides = {}) {
  return {
    data: {
      repository: {
        pullRequest: {
          id: 'PR_kwDO12', mergeable: true, mergeStateStatus: 'CLEAN', isDraft: false, state: 'OPEN', merged: false,
          baseRefName: 'main', baseRefOid: BASE_SHA, headRefName: 'feature/lifecycle', headRefOid: HEAD_SHA,
          ...overrides,
        },
      },
      rateLimit: { cost: 1, remaining: 4980, resetAt: '2026-12-28T10:00:00Z', limit: 5000 },
    },
  };
}

try {
  const repo = await makeRepo('pr-lifecycle-repo');

  console.log('1 · shared merge readiness read (anonymous REST, authenticated GraphQL)');
  {
    const anon = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12') {
        return json(prDetailData({ mergeable: null, mergeable_state: 'draft', draft: true, node_id: null }), 200, rateHeaders(4990));
      }
      return json({ message: 'Not Found' }, 404);
    });
    const service = makeService(anon.fetchImpl);
    const result = await service.getPullRequestMergeReadiness(repo, '12');
    eq(anon.calls.length, 1, 'anonymous readiness only calls REST PR');
    eq(anon.calls[0].method, 'GET'); eq(anon.calls[0].path, '/repos/octo/demo/pulls/12');
    eq(result.remote.fullName, 'octo/demo');
    eq(result.auth.authenticated, false);
    eq(result.readiness.number, 12); eq(result.readiness.state, 'open');
    eq(result.readiness.draft, true); eq(result.readiness.merged, false);
    eq(result.readiness.mergeable, null, 'null mergeable preserved while computing');
    eq(result.readiness.mergeableState, 'draft');
    eq(result.readiness.mergeStateStatus, null, 'anonymous mergeStateStatus unknown, never assumed clean');
    eq(result.readiness.headBranch, 'feature/lifecycle'); eq(result.readiness.headSha, HEAD_SHA);
    eq(result.readiness.baseBranch, 'main'); eq(result.readiness.baseSha, BASE_SHA);
    eq(result.checks, null, 'checks slot reserved for G4');
    eq(result.rateLimit.remaining, 4990);
    eq(anon.calls[0].url.includes(TOKEN), false, 'URL never contains token');
  }
  {
    const auth = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/user') return json(user('octo-user'), 200, rateHeaders(4999));
      if (call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12') return json(prDetailData(), 200, rateHeaders(4995));
      if (call.method === 'POST' && call.path === '/graphql') {
        ok(String(call.body.query).includes('query PullRequestMergeReadiness'), 'GraphQL readiness query is named');
        ok(String(call.body.query).includes('mergeStateStatus'), 'GraphQL query asks mergeStateStatus');
        deep(call.body.variables, { owner: 'octo', repo: 'demo', number: 12 }, 'GraphQL readiness variables');
        return json(graphqlMergeReadiness({ mergeStateStatus: 'BLOCKED' }), 200, rateHeaders(4980));
      }
      return json({ message: 'unexpected' }, 500);
    });
    const service = authService(auth.fetchImpl);
    const result = await service.getPullRequestMergeReadiness(repo, 12);
    eq(result.auth.authenticated, true); eq(result.auth.login, 'octo-user');
    eq(result.readiness.mergeable, true); eq(result.readiness.mergeableState, 'clean');
    eq(result.readiness.mergeStateStatus, 'BLOCKED');
    eq(result.checks, null); eq(result.rateLimit.remaining, 4980, 'minimum rate limit across user/REST/GraphQL');
    deep(auth.calls.map((call) => call.method + ' ' + call.path), ['GET /user', 'GET /repos/octo/demo/pulls/12', 'POST /graphql']);
    ok(auth.calls.every((call) => authHeader(call) === 'Bearer ' + TOKEN), 'every readiness read carries bearer only in header');
    ok(auth.calls.every((call) => !call.url.includes(TOKEN) && !JSON.stringify(call.body ?? '').includes(TOKEN)), 'token never in URL/body');
  }
  {
    const missing = createFetch(() => json({ message: 'Not Found' }, 404));
    const service = makeService(missing.fetchImpl);
    const caught = await expectReject(service.getPullRequestMergeReadiness(repo, 99), 'GITHUB_PULL_REQUEST_NOT_FOUND', 404);
    ok(caught && !String(caught.message).includes(TOKEN) && !String(caught.detail || '').includes(TOKEN));
    const before = missing.calls.length;
    await expectReject(service.getPullRequestMergeReadiness(repo, '0'), 'GITHUB_INVALID_PULL_REQUEST', 400);
    eq(missing.calls.length, before, 'invalid PR number sends no GitHub request');
  }

  console.log('2 · merge validation, exact payload, and non-optimistic error mapping');
  {
    const none = createFetch(() => json({ message: 'should not be called' }, 500));
    const anon = makeService(none.fetchImpl);
    await expectReject(anon.mergePullRequest(repo, 12, { method: 'fast-forward', sha: HEAD_SHA }), 'GITHUB_INVALID_MERGE', 400);
    await expectReject(anon.mergePullRequest(repo, 12, { method: 'merge' }), 'GITHUB_INVALID_MERGE', 400);
    await expectReject(anon.mergePullRequest(repo, 12, { method: 'merge', sha: 'not-a-sha' }), 'GITHUB_INVALID_MERGE', 400);
    await expectReject(anon.mergePullRequest(repo, '0', { method: 'merge', sha: HEAD_SHA }), 'GITHUB_INVALID_PULL_REQUEST', 400);
    eq(none.calls.length, 0, 'invalid merge input never touches GitHub');
    await expectReject(anon.mergePullRequest(repo, 12, { method: 'merge', sha: HEAD_SHA }), 'GITHUB_AUTH_REQUIRED', 401);
    eq(none.calls.length, 0, 'anonymous merge sends zero GitHub requests');
  }
  for (const method of ['merge', 'squash', 'rebase']) {
    const state = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/user') return json(user('octo-user'), 200, rateHeaders(4999));
      if (call.method === 'PUT' && call.path === '/repos/octo/demo/pulls/12/merge') {
        return json({ sha: MERGED_SHA, merged: true, message: 'Pull Request successfully merged' }, 200, rateHeaders(4990));
      }
      return json({ message: 'unexpected' }, 500);
    });
    const service = authService(state.fetchImpl);
    const result = await service.mergePullRequest(repo, 12, { method, sha: HEAD_SHA.toUpperCase() });
    deep(result, { merged: true, sha: MERGED_SHA, message: 'Pull Request successfully merged', method, rateLimit: result.rateLimit }, 'merge response normalized');
    eq(result.method, method); eq(result.rateLimit.remaining, 4990);
    const mergeCall = state.calls.find((call) => call.method === 'PUT');
    ok(mergeCall, 'merge uses GitHub PUT endpoint');
    eq(mergeCall.path, '/repos/octo/demo/pulls/12/merge');
    deep(mergeCall.body, { sha: HEAD_SHA, merge_method: method }, 'exact merge payload only');
    eq('auto_merge' in mergeCall.body, false, 'no auto-merge field');
    eq('admin' in mergeCall.body, false, 'no admin override field');
    eq('delete_branch' in mergeCall.body, false, 'branch cleanup is a separate request only');
    eq(authHeader(mergeCall), 'Bearer ' + TOKEN);
    eq(state.calls.filter((call) => call.path.endsWith('/merge')).length, 1, 'merge is sent once');
    ok(!mergeCall.url.includes(TOKEN));
  }
  async function mergeFailure(status, payload, extraHeaders = {}) {
    const state = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/user') return json(user('octo-user'), 200, rateHeaders(4999));
      if (call.method === 'PUT' && call.path === '/repos/octo/demo/pulls/12/merge') return json(payload, status, extraHeaders);
      return json({ message: 'unexpected' }, 500);
    });
    const service = authService(state.fetchImpl);
    const caught = await expectReject(service.mergePullRequest(repo, 12, { method: 'merge', sha: HEAD_SHA }), undefined, undefined);
    ok(caught, 'merge failure raised');
    eq(state.calls.filter((call) => call.method === 'PUT').length, 1, 'failed merge is never retried');
    ok(!String(caught.message).includes(TOKEN) && !String(caught.detail || '').includes(TOKEN), 'merge error never leaks token');
    return caught;
  }
  {
    let caught = await mergeFailure(405, { message: 'Pull Request is not mergeable' });
    eq(caught.code, 'GITHUB_MERGE_BLOCKED'); eq(caught.status, 405); ok(caught.message.includes('不可合并'));
    caught = await mergeFailure(409, { message: 'Head branch was modified. Review and try the merge again.' });
    eq(caught.code, 'GITHUB_MERGE_CONFLICT'); eq(caught.status, 409); ok(caught.message.includes('发生变化') || caught.message.includes('冲突'));
    caught = await mergeFailure(403, { message: 'Protected branch update failed for refs/heads/main.' });
    eq(caught.code, 'GITHUB_BRANCH_PROTECTION'); eq(caught.status, 403); ok(caught.message.includes('分支保护'));
    caught = await mergeFailure(403, { message: 'Resource not accessible by integration' });
    eq(caught.code, 'GITHUB_FORBIDDEN'); eq(caught.status, 403); ok(caught.message.includes('Pull requests 写入权限'));
    caught = await mergeFailure(422, { message: 'Validation Failed', errors: [{ field: 'sha', message: 'Head branch was modified' }] });
    eq(caught.code, 'GITHUB_MERGE_BLOCKED'); eq(caught.status, 422); ok(String(caught.detail).includes('Head branch was modified'));
    caught = await mergeFailure(429, { message: 'API rate limit exceeded' }, rateHeaders(0));
    eq(caught.code, 'GITHUB_RATE_LIMITED'); eq(caught.status, 429);
    caught = await mergeFailure(404, { message: 'Not Found' });
    eq(caught.code, 'GITHUB_PULL_REQUEST_NOT_FOUND'); eq(caught.status, 404);
    caught = await mergeFailure(200, { merged: false, sha: null });
    eq(caught.code, 'GITHUB_BAD_RESPONSE'); eq(caught.status, 502);
  }

  console.log('3 · close/reopen validation, PATCH payload and conflict mapping');
  {
    const none = createFetch(() => json({ message: 'should not be called' }, 500));
    const service = makeService(none.fetchImpl);
    await expectReject(service.setPullRequestState(repo, 12, { state: 'merged' }), 'GITHUB_INVALID_PULL_STATE', 400);
    await expectReject(service.setPullRequestState(repo, 12, { state: true }), 'GITHUB_INVALID_PULL_STATE', 400);
    await expectReject(service.setPullRequestState(repo, 12, {}), 'GITHUB_INVALID_PULL_STATE', 400);
    eq(none.calls.length, 0, 'invalid state never touches GitHub');
    await expectReject(service.setPullRequestState(repo, 12, { state: 'closed' }), 'GITHUB_AUTH_REQUIRED', 401);
    eq(none.calls.length, 0, 'anonymous state change sends zero GitHub requests');
  }
  {
    const state = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/user') return json(user('octo-user'), 200, rateHeaders(4999));
      if (call.method === 'PATCH' && call.path === '/repos/octo/demo/pulls/12') {
        return json(prDetailData({ state: call.body.state, merged: false }), 200, rateHeaders(4991));
      }
      return json({ message: 'unexpected' }, 500);
    });
    const service = authService(state.fetchImpl);
    const closed = await service.setPullRequestState(repo, 12, { state: 'closed' });
    eq(closed.pullRequest.state, 'closed'); eq(closed.rateLimit.remaining, 4991);
    const closeCall = state.calls.find((call) => call.method === 'PATCH');
    eq(closeCall.path, '/repos/octo/demo/pulls/12');
    deep(closeCall.body, { state: 'closed' }, 'close PATCH body exact');
    eq(authHeader(closeCall), 'Bearer ' + TOKEN);
    const reopened = await service.setPullRequestState(repo, 12, { state: 'open' });
    eq(reopened.pullRequest.state, 'open');
    eq(state.calls.filter((call) => call.method === 'PATCH').length, 2, 'close then reopen each PATCH once');
    deep(state.calls.filter((call) => call.method === 'PATCH').at(-1).body, { state: 'open' });
  }
  async function stateFailure(status, payload, requested = 'closed') {
    const state = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/user') return json(user('octo-user'), 200, rateHeaders(4999));
      if (call.method === 'PATCH' && call.path === '/repos/octo/demo/pulls/12') return json(payload, status);
      return json({ message: 'unexpected' }, 500);
    });
    const service = authService(state.fetchImpl);
    let caught = null;
    try { await service.setPullRequestState(repo, 12, { state: requested }); } catch (error) { caught = error; }
    ok(caught, 'state failure raised');
    eq(state.calls.filter((call) => call.method === 'PATCH').length, 1, 'state write is never retried');
    ok(!String(caught.message).includes(TOKEN));
    return { caught, calls: state.calls };
  }
  {
    let { caught } = await stateFailure(422, { message: 'Validation Failed', errors: [{ message: 'Cannot reopen a merged pull request.' }] }, 'open');
    eq(caught.code, 'GITHUB_PULL_STATE_CONFLICT'); eq(caught.status, 409); ok(caught.message.includes('合并'));
    ({ caught } = await stateFailure(422, { message: 'Validation Failed' }));
    eq(caught.code, 'GITHUB_VALIDATION'); eq(caught.status, 422);
    ({ caught } = await stateFailure(403, { message: 'Resource not accessible by integration' }));
    eq(caught.code, 'GITHUB_FORBIDDEN'); eq(caught.status, 403); ok(caught.message.includes('Pull requests 写入权限'));
    ({ caught } = await stateFailure(409, { message: 'Conflict' }));
    eq(caught.code, 'GITHUB_PULL_STATE_CONFLICT'); eq(caught.status, 409);
    ({ caught } = await stateFailure(404, { message: 'Not Found' }));
    eq(caught.code, 'GITHUB_PULL_REQUEST_NOT_FOUND'); eq(caught.status, 404);
    ({ caught } = await stateFailure(200, prDetailData({ state: 'open' })));
    eq(caught.code, 'GITHUB_BAD_RESPONSE'); eq(caught.status, 502);
  }

  console.log('4 · draft/ready validation, GraphQL mutations and state guards');
  {
    const none = createFetch(() => json({ message: 'should not be called' }, 500));
    const service = makeService(none.fetchImpl);
    await expectReject(service.setPullRequestDraft(repo, 12, { draft: 'true' }), 'GITHUB_INVALID_PULL_STATE', 400);
    await expectReject(service.setPullRequestDraft(repo, 12, { draft: 1 }), 'GITHUB_INVALID_PULL_STATE', 400);
    await expectReject(service.setPullRequestDraft(repo, 12, {}), 'GITHUB_INVALID_PULL_STATE', 400);
    eq(none.calls.length, 0, 'invalid draft input never touches GitHub');
    await expectReject(service.setPullRequestDraft(repo, 12, { draft: true }), 'GITHUB_AUTH_REQUIRED', 401);
    eq(none.calls.length, 0, 'anonymous draft toggle sends zero GitHub requests');
  }
  function draftFetch({ pr = {}, mutation = 'convert', mutationResult, graphqlErrors, graphqlStatus = 200 } = {}) {
    return createFetch((call) => {
      if (call.method === 'GET' && call.path === '/user') return json(user('octo-user'), 200, rateHeaders(4999));
      if (call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12') return json(prDetailData(pr), 200, rateHeaders(4990));
      if (call.method === 'POST' && call.path === '/graphql') {
        if (graphqlErrors) return json({ errors: graphqlErrors }, graphqlStatus, rateHeaders(4985));
        if (mutationResult) return json(mutationResult, 200, rateHeaders(4985));
        const isDraft = mutation === 'convert';
        const key = isDraft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
        return json({ data: { [key]: { pullRequest: { id: 'PR_kwDO12', isDraft } }, rateLimit: { cost: 1, remaining: 4985, resetAt: '2026-12-28T10:00:00Z', limit: 5000 } } }, 200, rateHeaders(4985));
      }
      return json({ message: 'unexpected' }, 500);
    });
  }
  {
    const state = draftFetch({ pr: { draft: false, state: 'open', merged: false, node_id: 'PR_kwDO12' }, mutation: 'convert' });
    const service = authService(state.fetchImpl);
    const result = await service.setPullRequestDraft(repo, 12, { draft: true });
    deep({ draft: result.draft, changed: result.changed }, { draft: true, changed: true });
    eq(result.rateLimit.remaining, 4985);
    const gql = state.calls.find((call) => call.method === 'POST' && call.path === '/graphql');
    ok(gql, 'convert to draft uses GraphQL');
    ok(String(gql.body.query).includes('mutation ConvertPullRequestToDraft'), 'named ConvertPullRequestToDraft mutation');
    ok(String(gql.body.query).includes('convertPullRequestToDraft(input: { pullRequestId: $pullRequestId })'), 'mutation uses input variable');
    deep(gql.body.variables, { pullRequestId: 'PR_kwDO12' }, 'pull request node id passed via variables');
    ok(!String(gql.body.query).includes('PR_kwDO12'), 'no node id string interpolation');
    eq(authHeader(gql), 'Bearer ' + TOKEN);
    eq(state.calls.some((call) => call.method === 'PATCH'), false, 'draft toggle does not PATCH REST');
  }
  {
    const state = draftFetch({ pr: { draft: true, state: 'open', merged: false, node_id: 'PR_kwDO12' }, mutation: 'ready' });
    const service = authService(state.fetchImpl);
    const result = await service.setPullRequestDraft(repo, 12, { draft: false });
    eq(result.draft, false); eq(result.changed, true);
    const gql = state.calls.find((call) => call.method === 'POST' && call.path === '/graphql');
    ok(String(gql.body.query).includes('mutation MarkPullRequestReadyForReview'), 'named MarkPullRequestReadyForReview mutation');
    ok(String(gql.body.query).includes('markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId })'), 'ready mutation uses input variable');
    deep(gql.body.variables, { pullRequestId: 'PR_kwDO12' });
  }
  {
    const state = draftFetch({ pr: { draft: false, state: 'open', merged: false } });
    const service = authService(state.fetchImpl);
    const result = await service.setPullRequestDraft(repo, 12, { draft: false });
    eq(result.draft, false); eq(result.changed, false, 'already ready returns changed=false');
    eq(state.calls.some((call) => call.path === '/graphql'), false, 'no mutation when already in target state');
  }
  {
    for (const pr of [{ draft: false, state: 'closed' }, { draft: true, state: 'closed', merged: true }]) {
      const state = draftFetch({ pr });
      const service = authService(state.fetchImpl);
      const caught = await expectReject(service.setPullRequestDraft(repo, 12, { draft: true }), 'GITHUB_PULL_STATE_CONFLICT', 409);
      ok(caught && caught.message.includes('开放的未合并'));
      eq(state.calls.some((call) => call.path === '/graphql'), false, 'closed/merged PR sends no draft mutation');
    }
  }
  {
    const state = draftFetch({ pr: { draft: false, state: 'open', merged: false, node_id: null } });
    const service = authService(state.fetchImpl);
    await expectReject(service.setPullRequestDraft(repo, 12, { draft: true }), 'GITHUB_BAD_RESPONSE', 502);
    eq(state.calls.some((call) => call.path === '/graphql'), false, 'missing node id sends no mutation');
  }
  {
    const state = draftFetch({ pr: { draft: false, state: 'open', merged: false }, mutationResult: { data: { convertPullRequestToDraft: { pullRequest: { id: 'PR_kwDO12', isDraft: false } }, rateLimit: { cost: 1, remaining: 4985, resetAt: null, limit: 5000 } } } });
    const service = authService(state.fetchImpl);
    await expectReject(service.setPullRequestDraft(repo, 12, { draft: true }), 'GITHUB_BAD_RESPONSE', 502);
  }
  {
    const state = draftFetch({ pr: { draft: false, state: 'open', merged: false }, graphqlErrors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] });
    const service = authService(state.fetchImpl);
    const caught = await expectReject(service.setPullRequestDraft(repo, 12, { draft: true }), 'GITHUB_FORBIDDEN', 403);
    ok(caught.message.includes('Pull requests 写入权限'));
    ok(!String(caught.message).includes(TOKEN));
    const notFound = draftFetch({ pr: { draft: false, state: 'open', merged: false }, graphqlErrors: [{ type: 'NOT_FOUND', message: 'Could not resolve' }] });
    await expectReject(authService(notFound.fetchImpl).setPullRequestDraft(repo, 12, { draft: true }), 'GITHUB_PULL_REQUEST_NOT_FOUND', 404);
    const limited = draftFetch({ pr: { draft: false, state: 'open', merged: false }, graphqlErrors: [{ type: 'RATE_LIMITED', message: 'Rate limited' }] });
    await expectReject(authService(limited.fetchImpl).setPullRequestDraft(repo, 12, { draft: true }), 'GITHUB_RATE_LIMITED', 429);
  }

  console.log('5 · post-merge head branch cleanup guards, encoding and failure isolation');
  {
    const none = createFetch(() => json({ message: 'should not be called' }, 500));
    const service = makeService(none.fetchImpl);
    await expectReject(service.deletePullRequestHeadBranch(repo, 'abc'), 'GITHUB_INVALID_PULL_REQUEST', 400);
    eq(none.calls.length, 0, 'invalid PR number never touches GitHub');
    await expectReject(service.deletePullRequestHeadBranch(repo, 12), 'GITHUB_AUTH_REQUIRED', 401);
    eq(none.calls.length, 0, 'anonymous cleanup sends zero GitHub requests');
  }
  async function cleanupCase(pr, deleteResponse) {
    const state = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/user') return json(user('octo-user'), 200, rateHeaders(4999));
      if (call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12') return json(prDetailData(pr), 200, rateHeaders(4990));
      if (call.method === 'DELETE') return deleteResponse(call);
      if (call.method === 'PUT' && call.path.endsWith('/merge')) return json({ sha: MERGED_SHA, merged: true, message: 'merged' }, 200);
      return json({ message: 'unexpected' }, 500);
    });
    const service = authService(state.fetchImpl);
    let caught = null; let result = null;
    try { result = await service.deletePullRequestHeadBranch(repo, 12); } catch (error) { caught = error; }
    return { state, service, caught, result };
  }
  {
    const { state, caught } = await cleanupCase({ merged: false, state: 'open' }, () => empty204());
    eq(caught.code, 'GITHUB_PULL_REQUEST_NOT_MERGED'); eq(caught.status, 409);
    eq(state.calls.some((call) => call.method === 'DELETE'), false, 'unmerged PR sends no DELETE');
  }
  {
    const fork = await cleanupCase({ merged: true, state: 'closed', head: { ref: 'feature/lifecycle', sha: HEAD_SHA, repo: { full_name: 'fork/demo' } } }, () => empty204());
    eq(fork.caught.code, 'GITHUB_HEAD_BRANCH_NOT_DELETABLE'); eq(fork.caught.status, 409); ok(fork.caught.message.includes('fork'));
    eq(fork.state.calls.some((call) => call.method === 'DELETE'), false, 'fork PR sends no DELETE');
    const same = await cleanupCase({ merged: true, state: 'closed', head: { ref: 'main', sha: HEAD_SHA, repo: { full_name: 'octo/demo' } } }, () => empty204());
    eq(same.caught.code, 'GITHUB_HEAD_BRANCH_NOT_DELETABLE');
    eq(same.state.calls.some((call) => call.method === 'DELETE'), false, 'base branch is never deleted');
    const missingRepo = await cleanupCase({ merged: true, state: 'closed', head: { ref: 'feature/lifecycle', sha: HEAD_SHA, repo: null } }, () => empty204());
    eq(missingRepo.caught.code, 'GITHUB_HEAD_BRANCH_NOT_DELETABLE');
    eq(missingRepo.state.calls.some((call) => call.method === 'DELETE'), false, 'missing head repo info sends no DELETE');
  }
  {
    const { state, result, caught } = await cleanupCase({
      merged: true, state: 'closed', merged_at: '2026-12-22T10:00:00Z',
      head: { ref: 'feature/cleanup#1', sha: HEAD_SHA, repo: { full_name: 'octo/demo' } },
      base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
    }, () => empty204(rateHeaders(4987)));
    eq(caught, null, 'merged same-repo cleanup succeeds');
    eq(result.branch, 'feature/cleanup#1'); eq(result.deleted, true); eq(result.rateLimit.remaining, 4987);
    const del = state.calls.find((call) => call.method === 'DELETE');
    ok(del, 'DELETE request sent');
    eq(del.path, '/repos/octo/demo/git/refs/heads/feature/cleanup%231', 'branch path segments encoded');
    eq(del.body, null); eq(authHeader(del), 'Bearer ' + TOKEN);
    eq(state.calls.filter((call) => call.method === 'DELETE').length, 1, 'delete sent once');
    eq(state.calls.some((call) => call.path.endsWith('/merge')), false, 'cleanup never calls merge');
    ok(state.calls.every((call) => !call.url.includes(TOKEN)));
  }
  {
    const failed = await cleanupCase({
      merged: true, state: 'closed',
      head: { ref: 'feature/lifecycle', sha: HEAD_SHA, repo: { full_name: 'octo/demo' } },
      base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
    }, () => json({ message: 'Reference does not exist' }, 422));
    eq(failed.caught.code, 'GITHUB_HEAD_BRANCH_DELETE_FAILED'); eq(failed.caught.status, 422);
    ok(failed.caught.message.includes('合并已经完成') && failed.caught.message.includes('无需再次合并'));
    eq(failed.state.calls.filter((call) => call.method === 'DELETE').length, 1, 'failed cleanup not retried');
    eq(failed.state.calls.some((call) => call.path.endsWith('/merge')), false, 'cleanup failure never repeats merge');
    ok(!String(failed.caught.message).includes(TOKEN));
    const forbidden = await cleanupCase({
      merged: true, state: 'closed',
      head: { ref: 'feature/lifecycle', sha: HEAD_SHA, repo: { full_name: 'octo/demo' } },
      base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
    }, () => json({ message: 'Resource not accessible by integration' }, 403));
    eq(forbidden.caught.code, 'GITHUB_FORBIDDEN'); eq(forbidden.caught.status, 403);
    ok(forbidden.caught.message.includes('Contents'));
    const gone = await cleanupCase({
      merged: true, state: 'closed',
      head: { ref: 'feature/lifecycle', sha: HEAD_SHA, repo: { full_name: 'octo/demo' } },
      base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
    }, () => json({ message: 'Not Found' }, 404));
    eq(gone.caught.code, 'GITHUB_HEAD_BRANCH_DELETE_FAILED'); eq(gone.caught.status, 404);
  }

  console.log('GITHUB PR LIFECYCLE CHECKS PASSED: ' + checks);
} catch (error) {
  console.error('GITHUB PR LIFECYCLE TEST ERROR', error.stack || error);
  process.exitCode = 1;
} finally {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
}
