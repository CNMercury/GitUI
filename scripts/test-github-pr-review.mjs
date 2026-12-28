import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHubService } from '../server/github.mjs';
import { gitOrThrow } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-github-pr-sandbox');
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
const TOKEN = 'ghp_test_pr_review_token_1234567890';
const ANON_NOTE = '当前为匿名读取：仅通过 REST 展示审查评论，无法获取讨论的已解决状态。连接 GitHub 账号后可查看解决状态并解决或重新打开讨论。';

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
function user(login) { return { login, name: login + ' Name', avatar_url: 'https://avatars.githubusercontent.com/u/1', html_url: 'https://github.com/' + login }; }
function prDetailData(overrides = {}) {
  return {
    number: 12, title: 'Add GitHub support', body: 'Implements review and discussion.', html_url: 'https://github.com/octo/demo/pull/12',
    user: { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
    state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean',
    head: { ref: 'feature/github', sha: HEAD_SHA, repo: { full_name: 'fork/demo' } },
    base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
    created_at: '2026-12-20T08:00:00Z', updated_at: '2026-12-21T09:00:00Z', closed_at: null, merged_at: null,
    comments: 2, review_comments: 3, commits: 4, additions: 10, deletions: 2, changed_files: 1,
    labels: [{ name: 'enhancement' }], requested_reviewers: [{ login: 'bob' }], requested_teams: [{ slug: 'core' }],
    ...overrides,
  };
}
function fileData(overrides = {}) {
  return {
    filename: 'src/app.ts', previous_filename: null, status: 'modified', additions: 1, deletions: 0, changes: 1, sha: 'file-sha-1',
    patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export default a;',
    blob_url: 'https://github.com/octo/demo/blob/head/src/app.ts', raw_url: 'https://github.com/octo/demo/raw/head/src/app.ts',
    ...overrides,
  };
}
function commitData(overrides = {}) {
  return {
    sha: HEAD_SHA, html_url: 'https://github.com/octo/demo/pull/12/commits/' + HEAD_SHA,
    commit: { message: 'feat: add PR review\n\nDetailed body', author: { name: 'Alice', email: 'alice@example.com', date: '2026-12-21T08:00:00Z' } },
    author: { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
    ...overrides,
  };
}
function reviewData(overrides = {}) {
  return {
    id: 501, user: { login: 'bob', avatar_url: 'https://avatars.githubusercontent.com/u/2' }, state: 'APPROVED', body: 'LGTM',
    commit_id: BASE_SHA, submitted_at: '2026-12-21T09:30:00Z', html_url: 'https://github.com/octo/demo/pull/12#pullrequestreview-501',
    ...overrides,
  };
}
function issueCommentData(overrides = {}) {
  return {
    id: 9001, user: { login: 'carol', avatar_url: 'https://avatars.githubusercontent.com/u/3' }, body: 'Looks ready for review.',
    created_at: '2026-12-21T10:00:00Z', updated_at: '2026-12-21T10:05:00Z',
    html_url: 'https://github.com/octo/demo/pull/12#issuecomment-9001', author_association: 'MEMBER',
    ...overrides,
  };
}
function reviewCommentData(overrides = {}) {
  return {
    id: 7001, node_id: 'PRRC_kwDOComment1', user: { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
    body: 'Root review comment', created_at: '2026-12-21T09:00:00Z', updated_at: '2026-12-21T09:00:00Z',
    html_url: 'https://github.com/octo/demo/pull/12#discussion_r7001', path: 'src/app.ts', line: 2, original_line: 2,
    start_line: null, side: 'RIGHT', commit_id: HEAD_SHA, in_reply_to_id: null, diff_hunk: '@@ -1,2 +1,3 @@',
    ...overrides,
  };
}
function graphqlThreadsPayload({ hasNextPage = false, endCursor = null, resolved = true, remaining = 4990, cost = 1, nodes } = {}) {
  const threadNodes = nodes || [{
    id: 'PRRT_kwDOThread1', isResolved: resolved, isOutdated: false, path: 'src/app.ts', line: 2, startLine: null, diffSide: 'RIGHT',
    resolvedBy: resolved ? { login: 'bob' } : null,
    comments: {
      totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: 'PRRC_kwDOc1', databaseId: 7001, body: 'Root review comment', createdAt: '2026-12-21T09:00:00Z', updatedAt: '2026-12-21T09:00:00Z',
          url: 'https://github.com/octo/demo/pull/12#discussion_r7001', author: { login: 'alice', avatarUrl: 'https://avatars.githubusercontent.com/u/1' },
          replyTo: null, commit: { oid: HEAD_SHA }, originalCommit: { oid: BASE_SHA }, path: 'src/app.ts', line: 2, originalLine: 2,
          startLine: null, diffSide: 'RIGHT', diffHunk: '@@ -1,2 +1,3 @@',
        },
        {
          id: 'PRRC_kwDOc2', databaseId: 7002, body: 'Reply from author', createdAt: '2026-12-21T09:15:00Z', updatedAt: '2026-12-21T09:15:00Z',
          url: 'https://github.com/octo/demo/pull/12#discussion_r7002', author: { login: 'carol', avatarUrl: 'https://avatars.githubusercontent.com/u/3' },
          replyTo: { databaseId: 7001 }, commit: { oid: HEAD_SHA }, originalCommit: { oid: BASE_SHA }, path: 'src/app.ts', line: 2, originalLine: 2,
          startLine: null, diffSide: 'RIGHT', diffHunk: '@@ -1,2 +1,3 @@',
        },
      ],
    },
  }];
  return {
    data: {
      repository: {
        pullRequest: {
          id: 'PR_kwDOPull12',
          reviewThreads: {
            totalCount: threadNodes.length,
            pageInfo: { hasNextPage, endCursor },
            nodes: threadNodes,
          },
        },
      },
      rateLimit: { cost, remaining, resetAt: '2026-12-28T10:00:00Z', limit: 5000 },
    },
  };
}

try {
  const repo = await makeRepo('pr-repo');

  console.log('1 · anonymous PR detail bundle, normalization and REST thread fallback');
  {
    const fetchState = createFetch((call) => {
      if (call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12') return json(prDetailData(), 200, rateHeaders(4990));
      if (call.path === '/repos/octo/demo/pulls/12/files') {
        if (call.query.page === '1') {
          return json([fileData(), fileData({ filename: 'src/other.ts', status: 'added', additions: 3, deletions: 0, changes: 3, patch: '@@ -0,0 +1,3 @@\n+one\n+two\n+three' })], 200, {
            ...rateHeaders(4985), link: '<https://api.github.com/repos/octo/demo/pulls/12/files?per_page=20&page=2>; rel="next"',
          });
        }
        return json([fileData({ filename: 'src/third.ts' })], 200, rateHeaders(4981));
      }
      if (call.path === '/repos/octo/demo/pulls/12/commits') return json([commitData()], 200, rateHeaders(4995));
      if (call.path === '/repos/octo/demo/pulls/12/reviews') return json([reviewData()], 200, rateHeaders(4988));
      if (call.path === '/repos/octo/demo/issues/12/comments') {
        return json([issueCommentData(), issueCommentData({ id: 9002, user: { login: 'dave' }, body: 'Second comment', author_association: 'CONTRIBUTOR' })], 200, rateHeaders(4992));
      }
      if (call.path === '/repos/octo/demo/pulls/12/comments') {
        if (call.query.page === '1') {
          return json([
            reviewCommentData(),
            reviewCommentData({ id: 7002, node_id: 'PRRC_kwDOComment2', in_reply_to_id: 7001, body: 'Reply one', created_at: '2026-12-21T10:00:00Z', updated_at: '2026-12-21T10:00:00Z' }),
            reviewCommentData({ id: 7003, node_id: 'PRRC_kwDOComment3', in_reply_to_id: null, body: 'Second root', created_at: '2026-12-21T09:30:00Z', updated_at: '2026-12-21T09:30:00Z', line: null, original_line: 5, side: 'LEFT' }),
          ], 200, { ...rateHeaders(4980), link: '<https://api.github.com/repos/octo/demo/pulls/12/comments?per_page=100&page=2>; rel="next"' });
        }
        return json([
          reviewCommentData({ id: 7004, node_id: 'PRRC_kwDOComment4', in_reply_to_id: 7003, body: 'Second reply', created_at: '2026-12-21T11:00:00Z', updated_at: '2026-12-21T11:00:00Z', line: null, original_line: 5, side: 'LEFT' }),
        ], 200, rateHeaders(4975));
      }
      return json({ message: 'Not Found' }, 404);
    });
    const service = makeService(fetchState.fetchImpl);
    const bundle = await service.getPullRequestBundle(repo, '12');
    eq(bundle.remote.fullName, 'octo/demo', 'remote included');
    eq(bundle.auth.authenticated, false, 'anonymous bundle auth');
    const pr = bundle.pullRequest;
    eq(pr.number, 12); eq(pr.title, 'Add GitHub support'); eq(pr.body, 'Implements review and discussion.');
    eq(pr.author, 'alice'); eq(pr.authorAvatarUrl, 'https://avatars.githubusercontent.com/u/1');
    eq(pr.state, 'open'); eq(pr.draft, false); eq(pr.merged, false); eq(pr.mergeable, true); eq(pr.mergeableState, 'clean');
    eq(pr.headBranch, 'feature/github'); eq(pr.headSha, HEAD_SHA); eq(pr.headRepo, 'fork/demo');
    eq(pr.baseBranch, 'main'); eq(pr.baseSha, BASE_SHA); eq(pr.baseRepo, 'octo/demo');
    eq(pr.comments, 2); eq(pr.reviewComments, 3); eq(pr.commits, 4); eq(pr.additions, 10); eq(pr.deletions, 2); eq(pr.changedFiles, 1);
    deep(pr.labels, ['enhancement'], 'labels normalized'); deep(pr.requestedReviewers, ['bob', 'core'], 'reviewers normalized');
    eq(pr.htmlUrl, 'https://github.com/octo/demo/pull/12');
    eq(bundle.files.items.length, 2, 'first files page'); eq(bundle.files.page, 1); eq(bundle.files.perPage, 20); eq(bundle.files.hasMore, true, 'Link rel=next sets hasMore');
    eq(bundle.files.items[0].filename, 'src/app.ts'); eq(bundle.files.items[0].status, 'modified'); eq(bundle.files.items[0].additions, 1);
    ok(bundle.files.items[0].patch.includes('+const b = 2;'), 'file patch preserved'); eq(bundle.files.items[0].patchTruncated, false);
    eq(bundle.files.items[0].blobUrl, 'https://github.com/octo/demo/blob/head/src/app.ts');
    const filesPage2 = await service.listPullRequestFiles(repo, 12, { page: '2' });
    eq(filesPage2.page, 2); eq(filesPage2.perPage, 20); eq(filesPage2.hasMore, false); eq(filesPage2.files[0].filename, 'src/third.ts');
    const filesCall2 = fetchState.calls.filter((call) => call.path === '/repos/octo/demo/pulls/12/files').at(-1);
    eq(filesCall2.query.page, '2'); eq(filesCall2.query.per_page, '20');
    eq(bundle.commits.items.length, 1); eq(bundle.commits.hasMore, false, 'short page has no next page');
    const commit = bundle.commits.items[0];
    eq(commit.sha, HEAD_SHA); eq(commit.shortSha, HEAD_SHA.slice(0, 7)); eq(commit.subject, 'feat: add PR review'); eq(commit.message, 'feat: add PR review\n\nDetailed body');
    eq(commit.author, 'Alice'); eq(commit.authorEmail, 'alice@example.com'); eq(commit.authorLogin, 'alice'); eq(commit.date, '2026-12-21T08:00:00Z');
    eq(bundle.reviews.items.length, 1); eq(bundle.reviews.items[0].id, 501); eq(bundle.reviews.items[0].state, 'APPROVED'); eq(bundle.reviews.items[0].body, 'LGTM'); eq(bundle.reviews.items[0].commitId, BASE_SHA);
    eq(bundle.comments.items.length, 2); eq(bundle.comments.items[0].id, 9001); eq(bundle.comments.items[0].authorAssociation, 'MEMBER'); eq(bundle.comments.items[1].body, 'Second comment');
    eq(bundle.threads.source, 'rest', 'anonymous threads use REST fallback'); eq(bundle.threads.canResolve, false); eq(bundle.threads.resolvedStateAvailable, false);
    eq(bundle.threads.note, ANON_NOTE); eq(bundle.threads.totalCount, null); eq(bundle.threads.truncated, false);
    deep(bundle.threads.pageInfo, { hasNextPage: false, endCursor: null }, 'anonymous fallback has no cursor pagination');
    eq(bundle.threads.threads.length, 2, 'review comments grouped into two threads');
    const firstThread = bundle.threads.threads[0]; const secondThread = bundle.threads.threads[1];
    eq(firstThread.id, null); eq(firstThread.resolved, null); eq(firstThread.outdated, true, 'root without new line is outdated');
    eq(firstThread.path, 'src/app.ts'); eq(firstThread.side, 'LEFT'); eq(firstThread.line, null);
    deep(firstThread.comments.map((comment) => comment.id), [7003, 7004], 'reply grouped under root and ordered by creation');
    eq(firstThread.comments[1].inReplyToId, 7003); eq(firstThread.commentsTotal, 2); eq(firstThread.commentsTruncated, false);
    eq(secondThread.path, 'src/app.ts'); eq(secondThread.side, 'RIGHT'); eq(secondThread.line, 2);
    deep(secondThread.comments.map((comment) => comment.id), [7001, 7002]);
    eq(secondThread.comments[0].nodeId, 'PRRC_kwDOComment1'); eq(secondThread.comments[0].authorAvatarUrl, 'https://avatars.githubusercontent.com/u/1');
    eq(secondThread.comments[1].inReplyToId, 7001); eq(secondThread.comments[1].commitId, HEAD_SHA); eq(secondThread.comments[1].diffHunk, '@@ -1,2 +1,3 @@');
    ok(fetchState.calls.every((call) => !authHeader(call)), 'anonymous reads never send Authorization');
    eq(bundle.rateLimit.remaining, 4975, 'bundle rate limit is the minimum across calls');
    const commentPageCalls = fetchState.calls.filter((call) => call.path === '/repos/octo/demo/pulls/12/comments');
    eq(commentPageCalls.length, 2, 'REST fallback read two pages'); eq(commentPageCalls[0].query.per_page, '100'); eq(commentPageCalls[1].query.page, '2');
    ok(!JSON.stringify(bundle).includes(TOKEN), 'bundle never exposes a token');
  }

  console.log('2 · pagination validation and Link header handling');
  {
    let mode = 'len-equal';
    const fetchState = createFetch((call) => {
      if (call.path === '/repos/octo/demo/pulls/12/files') {
        if (mode === 'len-equal') return json([fileData(), fileData({ filename: 'b.ts' })], 200, rateHeaders(4990));
        if (mode === 'link-next') return json([fileData()], 200, { ...rateHeaders(4990), link: '<https://api.github.com/repos/octo/demo/pulls/12/files?per_page=2&page=3>; rel="next"' });
        if (mode === 'link-last') return json([fileData(), fileData({ filename: 'b.ts' })], 200, { ...rateHeaders(4990), link: '<https://api.github.com/repos/octo/demo/pulls/12/files?per_page=2&page=1>; rel="prev"' });
        return json([fileData({ filename: 'c.ts' })], 200, rateHeaders(4990));
      }
      if (call.path === '/repos/octo/demo/pulls/12/commits') return json([commitData()], 200, rateHeaders(4990));
      if (call.path === '/repos/octo/demo/pulls/12/reviews') return json([reviewData()], 200, rateHeaders(4990));
      if (call.path === '/repos/octo/demo/issues/12/comments') return json([issueCommentData()], 200, rateHeaders(4990));
      return json({ message: 'Not Found' }, 404);
    });
    const service = makeService(fetchState.fetchImpl);
    let result = await service.listPullRequestFiles(repo, '12', { page: 2, perPage: 2 });
    eq(result.hasMore, true, 'full page without Link implies more'); eq(result.files.length, 2);
    mode = 'link-next'; result = await service.listPullRequestFiles(repo, '12', { page: 2, perPage: 2 });
    eq(result.hasMore, true, 'Link rel=next implies more even for short page');
    mode = 'link-last'; result = await service.listPullRequestFiles(repo, '12', { page: 2, perPage: 2 });
    eq(result.hasMore, false, 'full page with only prev link has no next page');
    mode = 'short'; result = await service.listPullRequestFiles(repo, '12', { page: 2, perPage: 2 });
    eq(result.hasMore, false, 'short page without Link has no more');
    result = await service.listPullRequestCommits(repo, '12', {});
    result = await service.listPullRequestReviews(repo, '12', {});
    result = await service.listPullRequestComments(repo, '12', {});
    const lastQueries = fetchState.calls.slice(-3).map((call) => call.query.per_page + '/' + call.query.page);
    deep(lastQueries, ['20/1', '30/1', '30/1'], 'default perPage for commits/reviews/comments');
    const before = fetchState.calls.length;
    for (const bad of ['0', '-1', 'abc', '1.5', '2147483648', '', null]) {
      await expectReject(service.listPullRequestFiles(repo, bad, {}), 'GITHUB_INVALID_PULL_REQUEST', 400);
    }
    await expectReject(service.listPullRequestFiles(repo, 12, { page: '0' }), 'GITHUB_INVALID_PAGE', 400);
    await expectReject(service.listPullRequestFiles(repo, 12, { page: '1001' }), 'GITHUB_INVALID_PAGE', 400);
    await expectReject(service.listPullRequestFiles(repo, 12, { page: 'x' }), 'GITHUB_INVALID_PAGE', 400);
    await expectReject(service.listPullRequestFiles(repo, 12, { perPage: '0' }), 'GITHUB_INVALID_PER_PAGE', 400);
    await expectReject(service.listPullRequestFiles(repo, 12, { perPage: '101' }), 'GITHUB_INVALID_PER_PAGE', 400);
    await expectReject(service.listPullRequestFiles(repo, 12, { perPage: '10.2' }), 'GITHUB_INVALID_PER_PAGE', 400);
    await expectReject(service.listPullRequestThreads(repo, 12, { first: '0' }), 'GITHUB_INVALID_FIRST', 400);
    await expectReject(service.listPullRequestThreads(repo, 12, { first: '101' }), 'GITHUB_INVALID_FIRST', 400);
    await expectReject(service.listPullRequestThreads(repo, 12, { cursor: 'bad cursor!' }), 'GITHUB_INVALID_CURSOR', 400);
    await expectReject(service.listPullRequestThreads(repo, 12, { cursor: 'a'.repeat(513) }), 'GITHUB_INVALID_CURSOR', 400);
    await expectReject(service.listPullRequestThreads(repo, 12, { cursor: 42 }), 'GITHUB_INVALID_CURSOR', 400);
    eq(fetchState.calls.length, before, 'invalid pagination never hits GitHub');
    const localOnly = await makeRepo('pr-no-remote', {});
    await expectReject(service.getPullRequestBundle(localOnly, 12), 'GITHUB_REMOTE_NOT_FOUND');
    await expectReject(service.listPullRequestFiles(localOnly, 12), 'GITHUB_REMOTE_NOT_FOUND');
  }

  console.log('3 · authenticated GraphQL review threads and cursor pagination');
  {
    let graphqlMode = 'ok';
    const fetchState = createFetch((call) => {
      if (call.path === '/user') return authHeader(call) === 'Bearer ' + TOKEN ? json(user('pr-reviewer')) : json({ message: 'Bad credentials' }, 401);
      if (call.path === '/graphql') {
        if (graphqlMode === 'notfound') return json({ data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 12.' }] });
        if (graphqlMode === 'forbidden') return json({ data: null, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
        if (graphqlMode === 'rate') return json({ data: { rateLimit: { remaining: 0, limit: 5000, resetAt: '2026-12-28T11:00:00Z', cost: 1 } }, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] });
        if (graphqlMode === 'weird') return json({ data: {}, errors: [{ type: 'INTERNAL', message: 'Something odd' }] });
        if (graphqlMode === 'unauth') return json({ data: null, errors: [{ type: 'UNAUTHENTICATED', message: 'Bad credentials' }] });
        if (graphqlMode === 'badshape') return json({ data: { repository: { pullRequest: { id: 'x', reviewThreads: null } } } });
        if (graphqlMode === 'offline') throw new TypeError('fetch failed');
        if (graphqlMode === 'timeout') { const error = new Error('timeout'); error.name = 'AbortError'; throw error; }
        if (graphqlMode === '500') return json({ message: 'Server Error' }, 500);
        return json(graphqlThreadsPayload({ hasNextPage: true, endCursor: 'CUR_2=', remaining: 4990 }), 200, rateHeaders(4995));
      }
      if (call.path === '/repos/octo/demo/pulls/12') return json(prDetailData(), 200, rateHeaders(4990));
      if (call.path === '/repos/octo/demo/pulls/12/files') return json([fileData()], 200, rateHeaders(4990));
      if (call.path === '/repos/octo/demo/pulls/12/commits') return json([commitData()], 200, rateHeaders(4990));
      if (call.path === '/repos/octo/demo/pulls/12/reviews') return json([reviewData()], 200, rateHeaders(4990));
      if (call.path === '/repos/octo/demo/issues/12/comments') return json([issueCommentData()], 200, rateHeaders(4990));
      return json({ message: 'Not Found' }, 404);
    });
    const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
    const list = await service.listPullRequestThreads(repo, 12, { cursor: 'CURSOR_abc-1=', first: 25 });
    const graphqlCall = fetchState.calls.find((call) => call.path === '/graphql');
    ok(graphqlCall, 'GraphQL request sent for authenticated thread listing');
    eq(graphqlCall.method, 'POST'); eq(graphqlCall.headers['Content-Type'], 'application/json'); eq(authHeader(graphqlCall), 'Bearer ' + TOKEN);
    ok(graphqlCall.body.query.startsWith('query PullRequestReviewThreads'), 'named read query used');
    ok(graphqlCall.body.query.includes('reviewThreads(first: $first, after: $after)'), 'cursor query present');
    deep(graphqlCall.body.variables, { owner: 'octo', repo: 'demo', number: 12, first: 25, after: 'CURSOR_abc-1=' }, 'GraphQL variables passed safely');
    eq(list.source, 'graphql'); eq(list.canResolve, true); eq(list.resolvedStateAvailable, true); eq(list.note, null); eq(list.truncated, false);
    eq(list.totalCount, 1); deep(list.pageInfo, { hasNextPage: true, endCursor: 'CUR_2=' }, 'GraphQL pageInfo mapped');
    const thread = list.threads[0];
    eq(thread.id, 'PRRT_kwDOThread1'); eq(thread.resolved, true); eq(thread.resolvedBy, 'bob'); eq(thread.outdated, false);
    eq(thread.path, 'src/app.ts'); eq(thread.line, 2); eq(thread.side, 'RIGHT'); eq(thread.commentsTotal, 2); eq(thread.commentsTruncated, false);
    eq(thread.comments.length, 2); eq(thread.comments[0].id, 7001); eq(thread.comments[0].nodeId, 'PRRC_kwDOc1');
    eq(thread.comments[0].author, 'alice'); eq(thread.comments[0].authorAvatarUrl, 'https://avatars.githubusercontent.com/u/1');
    eq(thread.comments[0].body, 'Root review comment'); eq(thread.comments[0].htmlUrl, 'https://github.com/octo/demo/pull/12#discussion_r7001');
    eq(thread.comments[0].side, 'RIGHT'); eq(thread.comments[0].commitId, HEAD_SHA); eq(thread.comments[0].originalLine, 2);
    eq(thread.comments[0].inReplyToId, null); eq(thread.comments[0].diffHunk, '@@ -1,2 +1,3 @@');
    eq(thread.comments[1].id, 7002); eq(thread.comments[1].inReplyToId, 7001); eq(thread.comments[1].author, 'carol'); eq(thread.comments[1].commitId, HEAD_SHA);
    eq(list.rateLimit.remaining, 4990, 'GraphQL payload rate limit is merged with headers');
    const bundle = await service.getPullRequestBundle(repo, 12);
    const graphqlCalls = fetchState.calls.filter((call) => call.path === '/graphql');
    eq(graphqlCalls.length, 2, 'bundle uses GraphQL for threads');
    eq(bundle.auth.authenticated, true); eq(bundle.auth.login, 'pr-reviewer'); eq(bundle.auth.source, 'environment');
    eq(bundle.threads.source, 'graphql'); eq(bundle.threads.canResolve, true); eq(bundle.threads.threads[0].id, 'PRRT_kwDOThread1');
    const restCallsForBundle = fetchState.calls.filter((call) => call.method === 'GET' && call.path.startsWith('/repos/octo/demo/'));
    ok(restCallsForBundle.length > 0 && restCallsForBundle.every((call) => authHeader(call) === 'Bearer ' + TOKEN), 'authenticated REST reads carry the token');
    ok(!fetchState.calls.some((call) => call.path === '/repos/octo/demo/pulls/12/comments'), 'authenticated threads never use the REST fallback');
    const beforeErrors = fetchState.calls.length;
    graphqlMode = 'notfound'; let error = await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_PULL_REQUEST_NOT_FOUND', 404);
    ok(error.message.includes('找不到 Pull Request #12'), 'GraphQL NOT_FOUND maps to clear PR message');
    graphqlMode = 'forbidden'; error = await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_FORBIDDEN', 403);
    ok(error.message.includes('讨论'), 'GraphQL FORBIDDEN explains missing discussion permission');
    graphqlMode = 'rate'; error = await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_RATE_LIMITED', 429);
    ok(error.message.includes('配额'), 'GraphQL RATE_LIMITED explains quota'); eq(error.rateLimit.remaining, 0);
    graphqlMode = 'weird'; error = await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_VALIDATION', 422);
    ok(error.message.includes('Something odd'), 'generic GraphQL error message is preserved');
    graphqlMode = 'unauth'; await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_AUTH_INVALID', 401);
    graphqlMode = 'badshape'; await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_BAD_RESPONSE', 502);
    graphqlMode = 'offline'; await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_UNREACHABLE', 502);
    graphqlMode = 'timeout'; await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_TIMEOUT', 504);
    graphqlMode = '500'; await expectReject(service.listPullRequestThreads(repo, 12, {}), 'GITHUB_API_UNAVAILABLE', 502);
    ok(fetchState.calls.length > beforeErrors, 'GraphQL error cases exercised real requests');

    // Invalid credentials degrade reads to anonymous REST fallback.
    let graphqlCallsForBadToken = 0;
    const badTokenFetch = createFetch((call) => {
      if (call.path === '/user') return json({ message: 'Bad credentials' }, 401);
      if (call.path === '/graphql') { graphqlCallsForBadToken += 1; return json(graphqlThreadsPayload()); }
      if (call.path === '/repos/octo/demo/pulls/12') return json(prDetailData());
      if (call.path === '/repos/octo/demo/pulls/12/files') return json([fileData()]);
      if (call.path === '/repos/octo/demo/pulls/12/commits') return json([commitData()]);
      if (call.path === '/repos/octo/demo/pulls/12/reviews') return json([reviewData()]);
      if (call.path === '/repos/octo/demo/issues/12/comments') return json([issueCommentData()]);
      if (call.path === '/repos/octo/demo/pulls/12/comments') return json([reviewCommentData()]);
      return json({ message: 'Not Found' }, 404);
    });
    const badTokenService = makeService(badTokenFetch.fetchImpl, { env: { GITHUB_TOKEN: 'bad_token_value_1234567890' } });
    const anonymousBundle = await badTokenService.getPullRequestBundle(repo, 12);
    eq(anonymousBundle.auth.authenticated, false); eq(anonymousBundle.auth.invalid, true); eq(anonymousBundle.auth.source, 'environment');
    eq(graphqlCallsForBadToken, 0, 'invalid credentials never reach GraphQL');
    eq(anonymousBundle.threads.source, 'rest');
    ok(badTokenFetch.calls.filter((call) => call.method === 'GET' && call.path !== '/user').every((call) => !authHeader(call)), 'fallback reads are anonymous');
  }

  console.log('4 · write auth and input validation never hit GitHub');
  {
    const validReview = { event: 'APPROVE', body: 'LGTM' };
    const validInline = { body: 'Please test', filePath: 'src/app.ts', line: 2, side: 'RIGHT', commitId: HEAD_SHA };
    const validThread = { resolved: true };
    const anonymousFetch = createFetch(() => json({ message: 'should not be called' }, 500));
    const anonymous = makeService(anonymousFetch.fetchImpl);
    let error = await expectReject(anonymous.createReview(repo, 12, validReview), 'GITHUB_AUTH_REQUIRED', 401);
    ok(error.message.includes('连接 GitHub'), 'anonymous review asks to connect');
    error = await expectReject(anonymous.createPullRequestComment(repo, 12, { body: 'hello' }), 'GITHUB_AUTH_REQUIRED', 401);
    ok(error.message.includes('连接 GitHub'), 'anonymous comment asks to connect');
    error = await expectReject(anonymous.createReviewComment(repo, 12, validInline), 'GITHUB_AUTH_REQUIRED', 401);
    ok(error.message.includes('连接 GitHub'), 'anonymous inline comment asks to connect');
    error = await expectReject(anonymous.replyReviewComment(repo, 12, 7001, { body: 'reply' }), 'GITHUB_AUTH_REQUIRED', 401);
    error = await expectReject(anonymous.setReviewThreadResolved(repo, 12, 'PRRT_kwDOThread1', validThread), 'GITHUB_AUTH_REQUIRED', 401);
    ok(error.message.includes('连接 GitHub'), 'anonymous resolve asks to connect');
    eq(anonymousFetch.calls.length, 0, 'anonymous writes make zero GitHub requests');

    const fetchState = createFetch((call) => {
      if (call.path === '/user') return authHeader(call) === 'Bearer ' + TOKEN ? json(user('pr-reviewer')) : json({ message: 'Bad credentials' }, 401);
      return json({ message: 'unexpected write request' }, 500);
    });
    const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
    const postCount = () => fetchState.calls.filter((call) => call.method === 'POST').length;
    // Review validation
    await expectReject(service.createReview(repo, 12, { event: 'PENDING', body: 'x' }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', comments: 'nope' }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', comments: Array.from({ length: 51 }, () => ({ filePath: 'a.ts', line: 1, side: 'RIGHT', body: 'x' })) }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'APPROVE' }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: '   ' }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'REQUEST_CHANGES', body: '' }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: ' ', comments: [] }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x'.repeat(65537) }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 123 }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', commitId: 'abc' }), 'GITHUB_INVALID_REVIEW', 400);
    const badPaths = ['../secret', '/etc/passwd', 'a\\b', 'C:/x', '', 'a//b', './a', 'a/./b', 'a/../b', 'a/', '/a', 'a\u0000b'];
    for (const filePath of badPaths) {
      await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath, line: 1, side: 'RIGHT', body: 'x' }] }), 'GITHUB_INVALID_REVIEW', 400);
    }
    for (const line of [0, -1, 1.5, '2', 1000001, null]) {
      await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath: 'a.ts', line, side: 'RIGHT', body: 'x' }] }), 'GITHUB_INVALID_REVIEW', 400);
    }
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath: 'a.ts', line: 1, side: 'UP', body: 'x' }] }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath: 'a.ts', line: 1, side: 'RIGHT', body: '   ' }] }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath: 'a.ts', line: 2, side: 'RIGHT', body: 'x', startLine: 3, startSide: 'RIGHT' }] }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath: 'a.ts', line: 2, side: 'RIGHT', body: 'x', startLine: 1 }] }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath: 'a.ts', line: 2, side: 'RIGHT', body: 'x', startSide: 'RIGHT' }] }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'x', comments: [{ filePath: 'a.ts', line: 2, side: 'RIGHT', body: 'x', commitId: BASE_SHA }] , commitId: HEAD_SHA }), 'GITHUB_REVIEW_COMMIT_MISMATCH', 400);
    // Comments and replies validation
    await expectReject(service.createPullRequestComment(repo, 12, { body: '   ' }), 'GITHUB_INVALID_COMMENT', 400);
    await expectReject(service.createPullRequestComment(repo, 12, { body: 'x'.repeat(65537) }), 'GITHUB_INVALID_COMMENT', 400);
    await expectReject(service.createPullRequestComment(repo, 12, { body: 42 }), 'GITHUB_INVALID_COMMENT', 400);
    await expectReject(service.createReviewComment(repo, 12, { ...validInline, filePath: '../x' }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReviewComment(repo, 12, { ...validInline, line: 0 }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReviewComment(repo, 12, { ...validInline, side: 'BOTH' }), 'GITHUB_INVALID_REVIEW', 400);
    await expectReject(service.createReviewComment(repo, 12, { ...validInline, commitId: 'not-a-sha' }), 'GITHUB_INVALID_REVIEW', 400);
    for (const commentId of ['abc', '0', '-1', '1.5', '', '9007199254740993']) {
      await expectReject(service.replyReviewComment(repo, 12, commentId, { body: 'reply' }), 'GITHUB_INVALID_COMMENT', 400);
    }
    await expectReject(service.replyReviewComment(repo, 12, 7001, { body: ' ' }), 'GITHUB_INVALID_COMMENT', 400);
    for (const threadId of ['short', 'bad id with spaces', 'bad/id', 'x'.repeat(513), '', 123]) {
      await expectReject(service.setReviewThreadResolved(repo, 12, threadId, { resolved: true }), 'GITHUB_INVALID_THREAD', 400);
    }
    await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOThread1', { resolved: 'yes' }), 'GITHUB_INVALID_THREAD', 400);
    await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOThread1', {}), 'GITHUB_INVALID_THREAD', 400);
    await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', comments: [{ filePath: 'a.ts', line: 1, side: 'RIGHT', body: 'x', commitId: BASE_SHA }], commitId: HEAD_SHA }), 'GITHUB_REVIEW_COMMIT_MISMATCH', 400);
    eq(postCount(), 0, 'validation failures never send GitHub POST requests');
    const localOnly = await makeRepo('pr-write-no-remote', {});
    await expectReject(service.createPullRequestComment(localOnly, 12, { body: 'hello' }), 'GITHUB_REMOTE_NOT_FOUND');
    await expectReject(service.createReview(localOnly, 12, validReview), 'GITHUB_REMOTE_NOT_FOUND');
    await expectReject(service.setReviewThreadResolved(localOnly, 12, 'PRRT_kwDOThread1', validThread), 'GITHUB_REMOTE_NOT_FOUND');
    eq(postCount(), 0, 'missing remote never sends GitHub POST requests');
    // Invalid credentials on a write are rejected with a specific message and no write request.
    const invalidTokenFetch = createFetch((call) => {
      if (call.path === '/user') return json({ message: 'Bad credentials' }, 401);
      return json({ message: 'unexpected' }, 500);
    });
    const invalidService = makeService(invalidTokenFetch.fetchImpl, { env: { GITHUB_TOKEN: 'expired_token_1234567890' } });
    error = await expectReject(invalidService.createPullRequestComment(repo, 12, { body: 'hello' }), 'GITHUB_AUTH_REQUIRED', 401);
    ok(error.message.includes('凭据无效或已过期'), 'invalid credential write explains reconnection');
    eq(invalidTokenFetch.calls.filter((call) => call.method === 'POST').length, 0, 'invalid credentials never send a write');
  }

  console.log('5 · review creation payloads, inline comments in review, and error mapping');
  {
    let reviewMode = 'ok';
    const fetchState = createFetch((call) => {
      if (call.path === '/user') return authHeader(call) === 'Bearer ' + TOKEN ? json(user('pr-reviewer')) : json({ message: 'Bad credentials' }, 401);
      if (call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12') return json(prDetailData(), 200, rateHeaders(4989));
      if (call.method === 'POST' && call.path === '/repos/octo/demo/pulls/12/reviews') {
        if (reviewMode === 'stale') return json({ message: 'Validation Failed', errors: [{ resource: 'PullRequestReviewComment', code: 'custom', field: 'line', message: 'line must be part of the diff' }] }, 422, rateHeaders(4980));
        if (reviewMode === 'invalid') return json({ message: 'Validation Failed', errors: [{ resource: 'PullRequestReview', field: 'body', message: 'body is too long' }] }, 422, rateHeaders(4980));
        if (reviewMode === 'forbidden') return json({ message: 'Resource not accessible by personal access token' }, 403, rateHeaders(4980));
        if (reviewMode === 'notfound') return json({ message: 'Not Found' }, 404, rateHeaders(4980));
        if (reviewMode === 'rate') return json({ message: 'API rate limit exceeded' }, 403, rateHeaders(0, 5000, Math.floor(Date.now() / 1000) + 1800));
        if (reviewMode === 'direct429') return json({ message: 'Too many requests' }, 429, rateHeaders(10));
        return json(reviewData({ id: 660, state: call.body.event === 'APPROVE' ? 'APPROVED' : call.body.event, body: call.body.body || '', commit_id: call.body.commit_id || null, submitted_at: '2026-12-22T09:00:00Z' }), 201, rateHeaders(4980));
      }
      return json({ message: 'Not Found' }, 404);
    });
    const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
    const reviewPosts = () => fetchState.calls.filter((call) => call.method === 'POST' && call.path === '/repos/octo/demo/pulls/12/reviews');
    let result = await service.createReview(repo, 12, { event: 'APPROVE', body: 'Looks good', commitId: HEAD_SHA });
    let post = reviewPosts().at(-1);
    deep(post.body, { event: 'APPROVE', body: 'Looks good', commit_id: HEAD_SHA }, 'approve payload exact');
    eq(authHeader(post), 'Bearer ' + TOKEN); eq(post.headers['Content-Type'], 'application/json');
    eq(result.review.id, 660); eq(result.review.state, 'APPROVED'); eq(result.review.author, 'bob'); eq(result.rateLimit.remaining, 4980);
    ok(!JSON.stringify(result).includes(TOKEN), 'review response never leaks token');
    eq(fetchState.calls.filter((call) => call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12').length, 0, 'explicit commitId avoids fetching PR detail');

    result = await service.createReview(repo, 12, {
      event: 'REQUEST_CHANGES', body: 'Please fix',
      comments: [
        { filePath: 'src/app.ts', line: 2, side: 'RIGHT', body: 'test here', startLine: 1, startSide: 'RIGHT' },
        { filePath: 'src/b.ts', line: 3, side: 'LEFT', body: 'remove', commitId: HEAD_SHA },
      ],
    });
    post = reviewPosts().at(-1);
    deep(post.body, {
      event: 'REQUEST_CHANGES', body: 'Please fix', commit_id: HEAD_SHA,
      comments: [
        { path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'test here', start_line: 1, start_side: 'RIGHT' },
        { path: 'src/b.ts', line: 3, side: 'LEFT', body: 'remove' },
      ],
    }, 'review with inline comments sends top-level commit_id and no per-comment commit_id');
    ok(post.body.comments.every((comment) => !('commit_id' in comment)), 'inline comments inherit review commit_id');
    eq(fetchState.calls.filter((call) => call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12').length, 1, 'missing commitId fetches PR head SHA once');
    eq(result.review.state, 'REQUEST_CHANGES');

    result = await service.createReview(repo, 12, { event: 'COMMENT', comments: [{ filePath: 'src/app.ts', line: 2, side: 'RIGHT', body: 'nit' }] });
    post = reviewPosts().at(-1);
    deep(post.body, { event: 'COMMENT', commit_id: HEAD_SHA, comments: [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'nit' }] }, 'comment-only inline review omits empty body');
    ok(!('body' in post.body), 'empty review body is not sent');

    // Lowercase event is normalized.
    await service.createReview(repo, 12, { event: 'approve', body: 'ok', commitId: HEAD_SHA });
    eq(reviewPosts().at(-1).body.event, 'APPROVE');

    reviewMode = 'stale';
    let count = reviewPosts().length;
    let error = await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'stale', commitId: HEAD_SHA, comments: [{ filePath: 'src/app.ts', line: 99, side: 'RIGHT', body: 'old line' }] }), 'GITHUB_REVIEW_LINE_INVALID', 422);
    ok(error.message.includes('行内评论无法提交'), 'stale line message is explicit');
    ok(error.message.includes('已填写的内容仍保留在输入框中'), 'stale line message promises preserved input');
    ok(String(error.detail).includes('line must be part of the diff'), 'stale line detail keeps GitHub validation');
    eq(reviewPosts().length, count + 1, 'stale line is not retried automatically');
    reviewMode = 'invalid';
    await expectReject(service.createReview(repo, 12, { event: 'COMMENT', body: 'bad', commitId: HEAD_SHA }), 'GITHUB_VALIDATION', 422);
    reviewMode = 'forbidden';
    error = await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', commitId: HEAD_SHA }), 'GITHUB_FORBIDDEN', 403);
    ok(error.message.includes('Pull requests 写入权限'), 'review forbidden message explains permission');
    ok(!error.message.includes(TOKEN) && !String(error.detail || '').includes(TOKEN), 'forbidden error never leaks token');
    reviewMode = 'notfound';
    error = await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', commitId: HEAD_SHA }), 'GITHUB_PULL_REQUEST_NOT_FOUND', 404);
    ok(error.message.includes('找不到 Pull Request #12'), 'missing PR is explicit');
    reviewMode = 'rate';
    error = await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', commitId: HEAD_SHA }), 'GITHUB_RATE_LIMITED', 429);
    ok(error.message.includes('配额'), 'review rate limit explains quota'); eq(error.rateLimit.remaining, 0);
    reviewMode = 'direct429';
    await expectReject(service.createReview(repo, 12, { event: 'APPROVE', body: 'x', commitId: HEAD_SHA }), 'GITHUB_RATE_LIMITED', 429);
  }

  console.log('6 · issue comments, standalone inline comments and replies');
  {
    let inlineMode = 'ok'; let replyMode = 'ok';
    const fetchState = createFetch((call) => {
      if (call.path === '/user') return authHeader(call) === 'Bearer ' + TOKEN ? json(user('pr-reviewer')) : json({ message: 'Bad credentials' }, 401);
      if (call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12') return json(prDetailData(), 200, rateHeaders(4989));
      if (call.method === 'POST' && call.path === '/repos/octo/demo/issues/12/comments') {
        return json(issueCommentData({ id: 9101, body: call.body.body, user: { login: 'pr-reviewer' }, html_url: 'https://github.com/octo/demo/pull/12#issuecomment-9101' }), 201, rateHeaders(4982));
      }
      if (call.method === 'POST' && call.path === '/repos/octo/demo/pulls/12/comments') {
        if (inlineMode === 'stale') return json({ message: 'Validation Failed', errors: [{ resource: 'PullRequestReviewComment', field: 'line', message: 'line must be part of the diff' }] }, 422, rateHeaders(4981));
        if (inlineMode === 'forbidden') return json({ message: 'Resource not accessible by personal access token' }, 403, rateHeaders(4981));
        if (inlineMode === 'notfound') return json({ message: 'Not Found' }, 404, rateHeaders(4981));
        return json(reviewCommentData({
          id: 7101, node_id: 'PRRC_kwDONew1', body: call.body.body, path: call.body.path, line: call.body.line,
          original_line: call.body.line, side: call.body.side, start_line: call.body.start_line ?? null,
          commit_id: call.body.commit_id, in_reply_to_id: null, user: { login: 'pr-reviewer' },
        }), 201, rateHeaders(4981));
      }
      if (call.method === 'POST' && call.path === '/repos/octo/demo/pulls/12/comments/7001/replies') {
        if (replyMode === 'notfound') return json({ message: 'Not Found' }, 404, rateHeaders(4981));
        if (replyMode === 'forbidden') return json({ message: 'Resource not accessible' }, 403, rateHeaders(4981));
        return json(reviewCommentData({ id: 7201, node_id: 'PRRC_kwDOReply1', body: call.body.body, in_reply_to_id: 7001, commit_id: HEAD_SHA, user: { login: 'pr-reviewer' } }), 201, rateHeaders(4981));
      }
      return json({ message: 'Not Found' }, 404);
    });
    const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
    const posts = (match) => fetchState.calls.filter((call) => call.method === 'POST' && call.path === match);
    const rawBody = '  hello\nworld  ';
    let result = await service.createPullRequestComment(repo, 12, { body: rawBody });
    let post = posts('/repos/octo/demo/issues/12/comments').at(-1);
    deep(post.body, { body: rawBody }, 'issue comment preserves original body');
    eq(result.comment.id, 9101); eq(result.comment.author, 'pr-reviewer'); eq(result.comment.body, rawBody); eq(result.comment.htmlUrl, 'https://github.com/octo/demo/pull/12#issuecomment-9101');

    result = await service.createReviewComment(repo, 12, { body: 'Please test this line', commitId: BASE_SHA, filePath: 'src/app.ts', line: 2, side: 'RIGHT' });
    post = posts('/repos/octo/demo/pulls/12/comments').at(-1);
    deep(post.body, { body: 'Please test this line', commit_id: BASE_SHA, path: 'src/app.ts', line: 2, side: 'RIGHT' }, 'inline comment payload carries commit_id, path, line, side');
    eq(result.comment.id, 7101); eq(result.comment.path, 'src/app.ts'); eq(result.comment.line, 2); eq(result.comment.side, 'RIGHT'); eq(result.comment.commitId, BASE_SHA); eq(result.comment.inReplyToId, null);
    eq(fetchState.calls.filter((call) => call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12').length, 0, 'explicit inline commitId avoids PR fetch');

    result = await service.createReviewComment(repo, 12, { body: 'Multi line nit', filePath: 'src/app.ts', line: 5, side: 'RIGHT', startLine: 3, startSide: 'RIGHT' });
    post = posts('/repos/octo/demo/pulls/12/comments').at(-1);
    deep(post.body, { body: 'Multi line nit', commit_id: HEAD_SHA, path: 'src/app.ts', line: 5, side: 'RIGHT', start_line: 3, start_side: 'RIGHT' }, 'missing commitId resolves PR head SHA and keeps range fields');
    eq(fetchState.calls.filter((call) => call.method === 'GET' && call.path === '/repos/octo/demo/pulls/12').length, 1, 'PR detail fetched only when commitId is omitted');

    inlineMode = 'stale';
    let error = await expectReject(service.createReviewComment(repo, 12, { body: 'stale line', commitId: HEAD_SHA, filePath: 'src/app.ts', line: 99, side: 'RIGHT' }), 'GITHUB_REVIEW_LINE_INVALID', 422);
    ok(error.message.includes('已过时') && error.message.includes('已填写的内容仍保留在输入框中'), 'standalone inline stale-line error is explicit');
    inlineMode = 'forbidden';
    error = await expectReject(service.createReviewComment(repo, 12, { body: 'x', commitId: HEAD_SHA, filePath: 'src/app.ts', line: 2, side: 'RIGHT' }), 'GITHUB_FORBIDDEN', 403);
    ok(error.message.includes('行内评论') && error.message.includes('Pull requests 写入权限'), 'inline comment forbidden message explains permission');
    inlineMode = 'notfound';
    await expectReject(service.createReviewComment(repo, 12, { body: 'x', commitId: HEAD_SHA, filePath: 'src/app.ts', line: 2, side: 'RIGHT' }), 'GITHUB_PULL_REQUEST_NOT_FOUND', 404);
    inlineMode = 'ok';

    result = await service.replyReviewComment(repo, 12, '7001', { body: 'Thanks for the fix' });
    post = posts('/repos/octo/demo/pulls/12/comments/7001/replies').at(-1);
    deep(post.body, { body: 'Thanks for the fix' }, 'reply payload only includes body');
    eq(result.comment.id, 7201); eq(result.comment.inReplyToId, 7001); eq(result.comment.body, 'Thanks for the fix');
    result = await service.replyReviewComment(repo, 12, 7001, { body: 'Numeric id works' });
    eq(posts('/repos/octo/demo/pulls/12/comments/7001/replies').length, 2);
    eq(result.comment.id, 7201);
    replyMode = 'notfound';
    error = await expectReject(service.replyReviewComment(repo, 12, 7001, { body: 'x' }), 'GITHUB_COMMENT_NOT_FOUND', 404);
    ok(error.message.includes('找不到要回复的评论'), 'missing comment is explicit');
    replyMode = 'forbidden';
    error = await expectReject(service.replyReviewComment(repo, 12, 7001, { body: 'x' }), 'GITHUB_FORBIDDEN', 403);
    ok(error.message.includes('回复行内评论'), 'reply forbidden message explains permission');
  }

  console.log('7 · resolve and reopen review threads via GraphQL mutations');
  {
    let mutationMode = 'ok';
    const fetchState = createFetch((call) => {
      if (call.path === '/user') return authHeader(call) === 'Bearer ' + TOKEN ? json(user('pr-reviewer')) : json({ message: 'Bad credentials' }, 401);
      if (call.path === '/graphql') {
        const resolve = String(call.body?.query || '').includes('mutation ResolveReviewThread');
        const threadId = call.body?.variables?.threadId;
        if (mutationMode === 'notfound') return json({ data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node with the global id of PRRT_missing.' }] });
        if (mutationMode === 'forbidden') return json({ data: null, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by personal access token' }] });
        if (mutationMode === 'rate') return json({ data: { rateLimit: { remaining: 0, limit: 5000, resetAt: '2026-12-28T12:00:00Z', cost: 1 } }, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] });
        if (mutationMode === 'generic') return json({ data: null, errors: [{ message: 'Thread is locked' }] });
        if (mutationMode === 'missing') return json({ data: { resolveReviewThread: { thread: null }, rateLimit: { remaining: 4990, limit: 5000, resetAt: '2026-12-28T12:00:00Z', cost: 1 } } });
        if (mutationMode === '401') return json({ message: 'Bad credentials' }, 401);
        if (mutationMode === '500') return json({ message: 'Server Error' }, 500);
        const payloadKey = resolve ? 'resolveReviewThread' : 'unresolveReviewThread';
        return json({ data: { [payloadKey]: { thread: { id: threadId, isResolved: resolve } }, rateLimit: { remaining: 4991, limit: 5000, resetAt: '2026-12-28T12:00:00Z', cost: 1 } } }, 200, rateHeaders(4999));
      }
      return json({ message: 'unexpected' }, 500);
    });
    const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
    const graphqlCalls = () => fetchState.calls.filter((call) => call.path === '/graphql');
    let result = await service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true });
    let call = graphqlCalls().at(-1);
    ok(call.body.query.startsWith('mutation ResolveReviewThread'), 'resolve mutation used');
    ok(call.body.query.includes('resolveReviewThread(input: { threadId: $threadId })'), 'thread id passed by variable, not interpolated');
    ok(!call.body.query.includes('PRRT_kwDOAbcd1234'), 'thread id is not embedded in the query string');
    deep(call.body.variables, { threadId: 'PRRT_kwDOAbcd1234' }, 'mutation variables exact');
    eq(call.method, 'POST'); eq(authHeader(call), 'Bearer ' + TOKEN); eq(call.headers['Content-Type'], 'application/json');
    deep(result, { threadId: 'PRRT_kwDOAbcd1234', isResolved: true, rateLimit: { remaining: 4991, limit: 5000, resetAt: '2026-12-28T12:00:00.000Z' } }, 'resolve response');
    result = await service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: false });
    call = graphqlCalls().at(-1);
    ok(call.body.query.startsWith('mutation UnresolveReviewThread'), 'unresolve mutation used');
    ok(call.body.query.includes('unresolveReviewThread(input: { threadId: $threadId })'), 'unresolve mutation shape');
    eq(result.isResolved, false);
  }

  console.log('8 · additional GraphQL mutation and REST read error mapping');
  {
    let mutationMode = 'notfound';
    const fetchState = createFetch((call) => {
      if (call.path === '/user') return authHeader(call) === 'Bearer ' + TOKEN ? json(user('pr-reviewer')) : json({ message: 'Bad credentials' }, 401);
      if (call.path === '/graphql') {
        if (mutationMode === 'notfound') return json({ data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node with the global id of PRRT_missing.' }] });
        if (mutationMode === 'forbidden') return json({ data: null, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by personal access token' }] });
        if (mutationMode === 'rate') return json({ data: { rateLimit: { remaining: 0, limit: 5000, resetAt: '2026-12-28T12:00:00Z', cost: 1 } }, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] });
        if (mutationMode === 'generic') return json({ data: null, errors: [{ message: 'Thread is locked' }] });
        if (mutationMode === 'missing') return json({ data: { resolveReviewThread: { thread: null }, rateLimit: { remaining: 4990, limit: 5000, resetAt: '2026-12-28T12:00:00Z', cost: 1 } } });
        if (mutationMode === '401') return json({ message: 'Bad credentials' }, 401);
        if (mutationMode === '500') return json({ message: 'Server Error' }, 500);
        return json({ data: { resolveReviewThread: { thread: { id: 'PRRT_kwDOAbcd1234', isResolved: true } } } });
      }
      if (call.path === '/repos/octo/rate-limited/pulls/12/files') return json({ message: 'API rate limit exceeded' }, 403, rateHeaders(0, 60, Math.floor(Date.now() / 1000) + 1800));
      if (call.path === '/repos/octo/rate-limited') return json({ message: 'Not Found' }, 404);
      if (call.path === '/repos/octo/octo-broken/pulls/12') return json({ message: 'Not Found' }, 404);
      if (call.path === '/repos/octo/octo-broken/pulls/12/files') return json([{ not: 'a list' }], 200);
      if (call.path === '/repos/octo/bad-pr/pulls/12') return json({ number: 12 });
      if (call.path === '/repos/octo/bad-pr/pulls/12/files') return json([]);
      if (call.path === '/repos/octo/bad-pr/pulls/12/commits') return json([]);
      if (call.path === '/repos/octo/bad-pr/pulls/12/reviews') return json([]);
      if (call.path === '/repos/octo/bad-pr/issues/12/comments') return json([]);
      if (call.path === '/repos/octo/bad-pr/pulls/12/comments') return json([]);
      return json({ message: 'Not Found' }, 404);
    });
    const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: TOKEN } });
    let error = await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true }), 'GITHUB_THREAD_NOT_FOUND', 404);
    ok(error.message.includes('找不到要处理的讨论串'), 'missing thread message');
    mutationMode = 'forbidden'; error = await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true }), 'GITHUB_FORBIDDEN', 403);
    ok(error.message.includes('Pull requests 写入权限'), 'thread forbidden explains permission');
    mutationMode = 'rate'; error = await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true }), 'GITHUB_RATE_LIMITED', 429);
    ok(error.message.includes('配额'), 'thread rate limit message'); eq(error.rateLimit.remaining, 0);
    mutationMode = 'generic'; error = await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true }), 'GITHUB_VALIDATION', 422);
    ok(error.message.includes('Thread is locked'), 'generic GraphQL mutation error text kept');
    mutationMode = 'missing'; await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true }), 'GITHUB_BAD_RESPONSE', 502);
    mutationMode = '401'; await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true }), 'GITHUB_AUTH_INVALID', 401);
    mutationMode = '500'; await expectReject(service.setReviewThreadResolved(repo, 12, 'PRRT_kwDOAbcd1234', { resolved: true }), 'GITHUB_API_UNAVAILABLE', 502);

    // REST PR read error mappings
    let missingRepo = await makeRepo('pr-rate-limited', { origin: 'https://github.com/octo/rate-limited.git' });
    error = await expectReject(service.listPullRequestFiles(missingRepo, 12), 'GITHUB_RATE_LIMITED', 429);
    ok(error.message.includes('配额'), 'REST list rate limit message');
    const notFoundRepo = await makeRepo('pr-not-found', { origin: 'https://github.com/octo/octo-broken.git' });
    error = await expectReject(service.getPullRequestBundle(notFoundRepo, 12), 'GITHUB_PULL_REQUEST_NOT_FOUND', 404);
    ok(error.message.includes('找不到 Pull Request #12'), 'REST 404 maps to PR not found');
    const badListRepo = await makeRepo('pr-bad-list', { origin: 'https://github.com/octo/octo-broken.git' });
    // 404 from the detail endpoint is handled above; a wrong JSON shape on a list call maps to BAD_RESPONSE.
    const plain = await makeRepo('pr-bad-shape', { origin: 'https://github.com/octo/bad-pr.git' });
    error = await expectReject(service.getPullRequestBundle(plain, 12), 'GITHUB_BAD_RESPONSE', 502);
    ok(error.message.includes('无法识别'), 'invalid PR payload maps to BAD_RESPONSE');
  }

  console.log('GITHUB PR REVIEW CHECKS PASSED: ' + checks);
} finally {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
}
