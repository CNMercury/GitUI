import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGitHubRemoteUrl } from '../server/github-url.mjs';
import { createGitHubService, detectGitHubRemote } from '../server/github.mjs';
import { createGitHubCredentialStore, normalizeGitHubCredential } from '../server/github-credentials.mjs';
import { GitrailError, gitOrThrow, listRemotes, getRepoInfo, runGit, pushBranchToRemote, buildGitHubAuthEnv } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-github-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }

async function expectReject(promise, code) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (caught && code) eq(caught.code, code, 'error code');
  return caught;
}

async function makeRepo(name, remotes = {}) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(dir, { recursive: true });
  await gitOrThrow(dir, ['init', '-b', 'main']);
  for (const [remoteName, url] of Object.entries(remotes)) await gitOrThrow(dir, ['remote', 'add', remoteName, url]);
  return dir;
}

async function makeCommittedRepo(name, remotes = {}) {
  const dir = await makeRepo(name, remotes);
  await gitOrThrow(dir, ['config', 'user.name', 'Tester']);
  await gitOrThrow(dir, ['config', 'user.email', 'tester@example.com']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello from Gitrail tests\n');
  await gitOrThrow(dir, ['add', '.']);
  await gitOrThrow(dir, ['commit', '-m', 'initial']);
  return dir;
}

function headers(extra = {}) {
  return { 'content-type': 'application/json', ...extra };
}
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
    else if (init.body instanceof Uint8Array) body = Buffer.from(init.body);
    else if (init.body !== undefined) body = init.body;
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
function repoData(overrides = {}) {
  return {
    id: 42, name: 'demo', full_name: 'octo/demo', owner: { login: 'octo' },
    description: 'A sample repository', html_url: 'https://github.com/octo/demo', default_branch: 'main',
    private: false, archived: false, fork: false, stargazers_count: 1234, forks_count: 56,
    subscribers_count: 7, watchers_count: 88, open_issues_count: 9, language: 'TypeScript',
    updated_at: '2026-12-20T08:00:00Z', pushed_at: '2026-12-21T09:00:00Z', ...overrides,
  };
}
function pullData(overrides = {}) {
  return {
    number: 12, title: 'Add GitHub support', html_url: 'https://github.com/octo/demo/pull/12',
    user: { login: 'alice' }, head: { ref: 'feature/github' }, base: { ref: 'main' }, draft: false,
    state: 'open', created_at: '2026-12-20T08:00:00Z', updated_at: '2026-12-21T09:00:00Z', comments: 3, ...overrides,
  };
}
function issueData(overrides = {}) {
  return {
    number: 7, title: 'Document the GitHub flow', html_url: 'https://github.com/octo/demo/issues/7',
    user: { login: 'bob' }, labels: [{ name: 'docs' }, { name: 'enhancement' }, { name: 'ignored' }, { name: 'extra' }, { name: 'more' }, { name: 'last' }],
    comments: 2, state: 'open', created_at: '2026-12-19T08:00:00Z', updated_at: '2026-12-20T09:00:00Z', ...overrides,
  };
}
function releaseData(overrides = {}) {
  return {
    id: 501, tag_name: 'v1.2.0', name: 'Gitrail 1.2.0', html_url: 'https://github.com/octo/demo/releases/tag/v1.2.0',
    author: { login: 'alice' }, draft: false, prerelease: false,
    created_at: '2026-12-18T08:00:00Z', published_at: '2026-12-19T08:00:00Z',
    assets: [{ name: 'Gitrail.zip' }, { name: 'SHA256SUMS.txt' }], ...overrides,
  };
}

console.log('1 · GitHub remote URL parsing');
{
  const valid = [
    ['https://github.com/octo/demo', 'octo/demo'],
    ['https://github.com/octo/demo.git', 'octo/demo'],
    ['https://github.com/octo/demo/', 'octo/demo'],
    ['http://www.github.com/Octo-Org/demo.repo.git', 'Octo-Org/demo.repo'],
    ['git@github.com:octo/demo.git', 'octo/demo'],
    ['ssh://git@github.com/octo/demo.git', 'octo/demo'],
    ['ssh://git@github.com:22/octo/demo', 'octo/demo'],
    ['git://github.com/octo/demo.git', 'octo/demo'],
    ['git+ssh://git@github.com/octo/demo.git', 'octo/demo'],
  ];
  for (const [url, expected] of valid) {
    const parsed = parseGitHubRemoteUrl(url);
    ok(parsed, 'parses ' + url);
    eq(parsed.fullName, expected, 'full name ' + url);
    eq(parsed.webUrl, 'https://github.com/' + expected, 'web URL ' + url);
  }
  const invalid = [
    '', 'https://gitlab.com/octo/demo', 'https://github.com.evil.test/octo/demo', 'https://github.com/octo',
    'https://github.com/octo/demo/issues', 'https://github.com/octo/demo?tab=readme', 'https://user:pass@github.com/octo/demo',
    'https://token@github.com/octo/demo', 'file:///github.com/octo/demo', 'ssh://evil@github.com/octo/demo',
    'https://github.com/octo/..', 'https://github.com/-bad/demo', 'https://github.com/octo/demo%2Fother',
    'github.com/octo/demo', 'ftp://github.com/octo/demo',
  ];
  for (const url of invalid) eq(parseGitHubRemoteUrl(url), null, 'rejects ' + url);
}

console.log('2 · GitHub remote detection');
{
  const repo = await makeRepo('detect', {
    upstream: 'https://gitlab.com/other/demo.git',
    origin: 'https://github.com/octo/demo.git',
    mirror: 'git@github.com:octo/mirror.git',
  });
  const remotes = await listRemotes(repo);
  const origin = remotes.find((remote) => remote.name === 'origin');
  eq(origin.github.fullName, 'octo/demo', 'listRemotes exposes GitHub metadata');
  eq(remotes.find((remote) => remote.name === 'upstream').github, null, 'non-GitHub remote remains null');
  const detected = await detectGitHubRemote(repo);
  eq(detected.remoteName, 'origin', 'origin is preferred');
  eq(detected.owner, 'octo'); eq(detected.repo, 'demo');
  eq(detected.webUrl, 'https://github.com/octo/demo');
  eq(detected.pushUrl, 'https://github.com/octo/demo.git');
  const localOnly = await makeRepo('local-remote', { origin: path.join(SANDBOX, 'missing.git') });
  eq((await listRemotes(localOnly))[0].github, null, 'local path is not GitHub');
  eq(await detectGitHubRemote(localOnly), null, 'no GitHub remote detected');
}

console.log('3 · anonymous GitHub overview');
{
  const repo = await makeRepo('overview', { origin: 'https://github.com/octo/demo.git' });
  const fetchState = createFetch((call) => {
    if (call.path === '/repos/octo/demo') return json(repoData(), 200, rateHeaders(4999));
    if (call.path === '/repos/octo/demo/pulls') return json([pullData(), pullData({ number: 15, title: 'Fix docs', draft: true, user: { login: 'carol' }, head: { ref: 'docs/fix' }, base: { ref: 'main' }, comments: 0 })], 200, rateHeaders(4998));
    if (call.path === '/repos/octo/demo/issues') return json([issueData(), pullData({ number: 99, title: 'This pull request must be filtered out', pull_request: { url: 'https://api.github.com/repos/octo/demo/pulls/99' } })], 200, rateHeaders(4997));
    if (call.path === '/repos/octo/demo/releases') return json([
      releaseData(),
      releaseData({ id: 502, tag_name: 'v1.3.0-rc.1', name: null, author: { login: 'bob' }, prerelease: true, assets: [], created_at: '2026-12-22T08:00:00Z', published_at: '2026-12-22T09:00:00Z' }),
      releaseData({ id: 503, tag_name: 'draft-v2', draft: true, published_at: null, author: { login: 'carol' }, assets: [] }),
      { id: 900, tag_name: '', name: 'invalid release must be ignored' },
    ], 200, rateHeaders(4996));
    return json({ message: 'Not Found' }, 404);
  });
  const service = makeService(fetchState.fetchImpl);
  const result = await service.overview(repo);
  eq(result.remote.fullName, 'octo/demo', 'remote is detected');
  eq(result.auth.authenticated, false, 'anonymous auth');
  eq(result.auth.source, null, 'anonymous source');
  eq(result.repository.fullName, 'octo/demo');
  eq(result.repository.description, 'A sample repository');
  eq(result.repository.defaultBranch, 'main');
  eq(result.repository.stars, 1234); eq(result.repository.forks, 56); eq(result.repository.watchers, 7);
  eq(result.repository.openIssuesCount, 9);
  eq(result.pullRequests.length, 2, 'two pull requests');
  eq(result.pullRequests[0].author, 'alice'); eq(result.pullRequests[0].headBranch, 'feature/github');
  eq(result.pullRequests[1].draft, true); eq(result.pullRequests[1].author, 'carol');
  eq(result.issues.length, 1, 'pull requests are filtered out of issues');
  eq(result.issues[0].labels.length, 5, 'labels are capped');
  eq(result.releases.length, 3, 'three valid releases');
  eq(result.releases[0].tagName, 'v1.2.0'); eq(result.releases[0].name, 'Gitrail 1.2.0');
  eq(result.releases[0].author, 'alice'); eq(result.releases[0].assetsCount, 2, 'release asset count');
  eq(result.releases[0].htmlUrl, 'https://github.com/octo/demo/releases/tag/v1.2.0');
  eq(result.releases[1].name, null, 'missing release name is preserved'); eq(result.releases[1].prerelease, true);
  eq(result.releases[1].assetsCount, 0); eq(result.releases[2].draft, true); eq(result.releases[2].publishedAt, null, 'draft has no published time');
  eq(result.error, null, 'no overview error');
  eq(result.rateLimit.remaining, 4996, 'lowest remaining quota is kept');
  eq(result.rateLimit.limit, 5000);
  eq(fetchState.calls.length, 4, 'four REST requests');
  for (const section of ['pulls', 'releases', 'summary']) {
    const start = fetchState.calls.length;
    const scoped = await service.overview(repo, section);
    const requests = fetchState.calls.slice(start).map((call) => call.path);
    eq(requests.length, section === 'summary' ? 1 : 2, 'only the selected list is read');
    eq(requests[0], '/repos/octo/demo');
    if (section !== 'summary') eq(requests[1], '/repos/octo/demo/' + section);
    eq(scoped.issues.length, 0, 'paginated Issue board owns its list');
    eq(scoped.pullRequests.length, section === 'pulls' ? result.pullRequests.length : 0);
    eq(scoped.releases.length, section === 'releases' ? result.releases.length : 0);
  }
  await assert.rejects(service.overview(repo, 'unknown'), { code: 'INVALID_GITHUB_SECTION' });
  ok(fetchState.calls.every((call) => authHeader(call) === null), 'anonymous requests carry no Authorization header');
  ok(fetchState.calls.every((call) => /^Gitrail\//.test(call.headers['User-Agent'])), 'user agent is set');
  ok(fetchState.calls.every((call) => call.headers.Accept === 'application/vnd.github+json'), 'GitHub API media type is set');
  eq(fetchState.calls[1].query.state, 'open'); eq(fetchState.calls[1].query.per_page, '30');
  eq(fetchState.calls[2].query.direction, 'desc');
  eq(fetchState.calls[3].path, '/repos/octo/demo/releases');
  eq(fetchState.calls[3].query.per_page, '10'); eq(fetchState.calls[3].query.direction, 'desc');
  ok(!JSON.stringify(result).toLowerCase().includes('authorization'), 'credentials never leak into payload');
}

console.log('4 · credential discovery, connection and disconnect');
{
  const repo = await makeRepo('auth', { origin: 'git@github.com:octo/demo.git' });
  const envToken = 'env-token-1234567890';
  const sessionToken = 'session-token-1234567890';
  const ghToken = 'gh-token-1234567890';
  const fetchState = createFetch((call) => {
    const auth = authHeader(call);
    if (call.path === '/user') {
      if (auth === 'Bearer ' + envToken) return json(user('env-user'));
      if (auth === 'Bearer ' + sessionToken) return json(user('session-user'));
      if (auth === 'Bearer ' + ghToken) return json(user('gh-user'));
      return json({ message: 'Bad credentials' }, 401);
    }
    if (call.path === '/repos/octo/demo') return json(repoData());
    if (call.path === '/repos/octo/demo/pulls' || call.path === '/repos/octo/demo/issues' || call.path === '/repos/octo/demo/releases') return json([]);
    return json({ message: 'Not Found' }, 404);
  });
  const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: envToken }, ghTokenProvider: async () => ghToken });
  let result = await service.overview(repo);
  eq(result.auth.authenticated, true); eq(result.auth.login, 'env-user'); eq(result.auth.source, 'environment');
  ok(!JSON.stringify(result).includes(envToken), 'environment token is not serialized');
  ok(fetchState.calls.some((call) => call.path === '/repos/octo/demo' && authHeader(call) === 'Bearer ' + envToken), 'environment token authorizes REST calls');
  const connected = await service.connect('  ' + sessionToken + '  ');
  eq(connected.auth.login, 'session-user'); eq(connected.auth.source, 'session');
  result = await service.overview(repo);
  eq(result.auth.source, 'session', 'session token overrides fallback sources'); eq(result.auth.login, 'session-user');
  const invalid = await expectReject(service.connect('invalid-token-123456'), 'GITHUB_AUTH_INVALID');
  ok(invalid.message.includes('无效或已过期'));
  eq((await service.overview(repo)).auth.login, 'session-user', 'failed connect keeps the previous session');
  const malformed = await expectReject(service.connect('short'), 'INVALID_GITHUB_TOKEN');
  ok(malformed.message.includes('令牌'));
  const disconnected = await service.disconnect();
  eq(disconnected.clearedSession, true); eq(disconnected.auth.source, 'environment'); eq(disconnected.auth.login, 'env-user');
  const ghOnly = makeService(fetchState.fetchImpl, { ghTokenProvider: async () => ghToken });
  const ghResult = await ghOnly.overview(repo);
  eq(ghResult.auth.source, 'gh'); eq(ghResult.auth.login, 'gh-user');
  ok(fetchState.calls.some((call) => authHeader(call) === 'Bearer ' + ghToken), 'gh token is used when no env token exists');
  const invalidEnv = makeService(fetchState.fetchImpl, { env: { GH_TOKEN: 'bad-token-123456' } });
  const invalidResult = await invalidEnv.overview(repo);
  eq(invalidResult.auth.authenticated, false); eq(invalidResult.auth.invalid, true); eq(invalidResult.auth.source, 'environment');
  ok(invalidResult.repository, 'invalid optional credentials fall back to public access');
  ok(fetchState.calls.some((call) => call.path === '/repos/octo/demo' && authHeader(call) === null), 'anonymous fallback omits Authorization');
}

console.log('5 · GitHub API errors and partial failures');
{
  const repo = await makeRepo('errors', { origin: 'https://github.com/octo/private-repo.git' });
  let mode = '404';
  const fetchState = createFetch((call) => {
    if (mode === '404' && call.path === '/repos/octo/private-repo') return json({ message: 'Not Found' }, 404);
    if (mode === 'rate') return json({ message: 'API rate limit exceeded' }, 403, { ...rateHeaders(0, 60, Math.floor(Date.now() / 1000) + 1800) });
    if (mode === 'offline') throw new TypeError('fetch failed');
    if (mode === 'timeout') { const error = new Error('The operation was aborted due to timeout'); error.name = 'AbortError'; throw error; }
    if (mode === '500') return json({ message: 'Server Error' }, 500);
    if (mode === 'partial') {
      if (call.path === '/repos/octo/private-repo') return json(repoData({ full_name: 'octo/private-repo', name: 'private-repo' }));
      if (call.path.endsWith('/pulls')) return json({ message: 'Server Error' }, 500);
      if (call.path.endsWith('/issues')) return json([issueData()]);
      if (call.path.endsWith('/releases')) return json([releaseData()]);
    }
    return json({ message: 'Not Found' }, 404);
  });
  const service = makeService(fetchState.fetchImpl);
  let result = await service.overview(repo);
  eq(result.error.code, 'GITHUB_REPO_NOT_FOUND'); eq(result.error.status, 404);
  ok(result.error.message.includes('octo/private-repo') && result.error.message.includes('私有仓库'), '404 explains private repos');
  mode = 'rate'; result = await service.overview(repo);
  eq(result.error.code, 'GITHUB_RATE_LIMITED'); eq(result.error.status, 429); eq(result.rateLimit.remaining, 0);
  ok(result.error.message.includes('配额'), 'rate limit error explains reset and login');
  mode = 'offline'; result = await service.overview(repo);
  eq(result.error.code, 'GITHUB_UNREACHABLE'); eq(result.error.status, 502);
  mode = 'timeout'; result = await service.overview(repo);
  eq(result.error.code, 'GITHUB_TIMEOUT'); eq(result.error.status, 504);
  mode = '500'; result = await service.overview(repo);
  eq(result.error.code, 'GITHUB_API_UNAVAILABLE'); eq(result.error.status, 502);
  mode = 'partial'; result = await service.overview(repo);
  ok(result.repository, 'repository survives a list failure'); eq(result.issues.length, 1, 'other list is still returned');
  eq(result.pullRequests.length, 0); eq(result.releases.length, 1, 'releases survive a pull list failure'); eq(result.error.code, 'GITHUB_API_UNAVAILABLE');
  const forge = await makeRepo('no-remote', {});
  result = await service.overview(forge);
  eq(result.remote, null); eq(result.error, null);
}

console.log('6 · creating pull requests');
{
  const repo = await makeRepo('create-pr', { origin: 'https://github.com/octo/demo.git' });
  const token = 'pr-token-1234567890';
  let responseMode = 'ok';
  const fetchState = createFetch((call) => {
    if (call.path === '/user') return authHeader(call) === 'Bearer ' + token ? json(user('pr-author')) : json({ message: 'Bad credentials' }, 401);
    if (call.path === '/repos/octo/demo' && call.method === 'GET') return json(repoData());
    if (call.path === '/repos/octo/demo/pulls' && call.method === 'POST') {
      if (responseMode === 'duplicate') return json({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'base', code: 'custom', message: 'A pull request already exists for octo:feature/github.' }] }, 422);
      if (responseMode === 'head') return json({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }] }, 422);
      if (responseMode === 'nocommits') return json({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'base', code: 'custom', message: 'No commits between main and feature/github' }] }, 422);
      return json(pullData({ title: call.body.title, draft: call.body.draft }), 201, rateHeaders(4990));
    }
    return json({ message: 'Not Found' }, 404);
  });
  const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: token } });
  let created = await service.createPullRequest(repo, { title: '  Add GitHub support  ', body: 'Implements GitHub collaboration.', head: 'feature/github', base: 'main', draft: true });
  eq(created.pullRequest.number, 12); eq(created.pullRequest.title, 'Add GitHub support'); eq(created.pullRequest.draft, true);
  ok(created.rateLimit.remaining <= 4990);
  let post = fetchState.calls.find((call) => call.method === 'POST');
  ok(post, 'POST request was sent'); eq(post.body.title, 'Add GitHub support'); eq(post.body.body, 'Implements GitHub collaboration.');
  eq(post.body.head, 'feature/github'); eq(post.body.base, 'main'); eq(post.body.draft, true); eq(authHeader(post), 'Bearer ' + token);
  eq(post.headers['Content-Type'], 'application/json');
  ok(!JSON.stringify(created).includes(token), 'create response does not leak token');
  await expectReject(service.createPullRequest(repo, { title: 'x', head: 'main', base: 'main' }), 'GITHUB_INVALID_PR');
  await expectReject(service.createPullRequest(repo, { title: '   ', head: 'feature/x', base: 'main' }), 'GITHUB_INVALID_PR');
  await expectReject(service.createPullRequest(repo, { title: 'x', head: 'bad branch', base: 'main' }), 'GITHUB_INVALID_PR');
  await expectReject(service.createPullRequest(repo, { title: 'x', head: 'a..b', base: 'main' }), 'GITHUB_INVALID_PR');
  const before = fetchState.calls.filter((call) => call.method === 'POST').length;
  responseMode = 'duplicate';
  const duplicate = await expectReject(service.createPullRequest(repo, { title: 'x', head: 'feature/github', base: 'main' }), 'GITHUB_VALIDATION');
  ok(duplicate.message.includes('已经存在'), 'duplicate PR error is translated');
  responseMode = 'nocommits';
  const noCommits = await expectReject(service.createPullRequest(repo, { title: 'x', head: 'feature/github', base: 'main' }), 'GITHUB_VALIDATION');
  ok(noCommits.message.includes('没有新的提交'), 'no-commits error is translated');
  responseMode = 'head';
  const badHead = await expectReject(service.createPullRequest(repo, { title: 'x', head: 'feature/missing', base: 'main' }), 'GITHUB_VALIDATION');
  ok(badHead.message.includes('尚未推送'), 'missing-head error is translated');
  responseMode = 'ok';
  eq(fetchState.calls.filter((call) => call.method === 'POST').length, before + 3, 'invalid input never sends POST');
  const anonymous = makeService(fetchState.fetchImpl);
  const unauth = await expectReject(anonymous.createPullRequest(repo, { title: 'x', head: 'feature/x', base: 'main' }), 'GITHUB_AUTH_REQUIRED');
  ok(unauth.message.includes('连接 GitHub'), 'anonymous PR creation asks to connect');
  const localOnly = await makeRepo('create-pr-no-remote', {});
  await expectReject(service.createPullRequest(localOnly, { title: 'x', head: 'feature/x', base: 'main' }), 'GITHUB_REMOTE_NOT_FOUND');
  const defaultsRepo = await makeRepo('create-pr-defaults', { origin: 'https://github.com/octo/demo.git' });
  await gitOrThrow(defaultsRepo, ['-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', 'commit', '--allow-empty', '-m', 'initial']);
  await gitOrThrow(defaultsRepo, ['checkout', '-b', 'feature/defaults']);
  responseMode = 'ok';
  const defaulted = await service.createPullRequest(defaultsRepo, { title: 'Use defaults' });
  ok(defaulted.pullRequest, 'defaults resolve a PR');
  const defaultPost = fetchState.calls.filter((call) => call.method === 'POST').at(-1);
  eq(defaultPost.body.head, 'feature/defaults', 'head defaults to current branch'); eq(defaultPost.body.base, 'main', 'base defaults to repository default branch');
}

console.log('7 · branch push helper, token auth config and non-forcing guards');
{
  const token = 'ghp_test_token_1234567890';
  const inherited = Number(process.env.GIT_CONFIG_COUNT || 0);
  const authEnv = buildGitHubAuthEnv('https://github.com/octo/demo.git', token);
  eq(authEnv.GIT_CONFIG_COUNT, String(inherited + 1), 'one temporary Git config entry appended');
  eq(Object.keys(authEnv).length, 3, 'only the count and the new key/value pair are set');
  eq(authEnv['GIT_CONFIG_KEY_' + inherited], 'http.https://github.com/.extraheader');
  const header = authEnv['GIT_CONFIG_VALUE_' + inherited];
  ok(header.startsWith('AUTHORIZATION: basic '), 'basic auth header is prepared');
  eq(Buffer.from(header.slice('AUTHORIZATION: basic '.length), 'base64').toString('utf8'), 'x-access-token:' + token);
  ok(!JSON.stringify(authEnv).includes(token), 'raw token is not stored in env value');
  eq(Object.keys(buildGitHubAuthEnv('http://github.com/octo/demo.git', token)).length, 0, 'token is never sent over plaintext HTTP');
  eq(Object.keys(buildGitHubAuthEnv('git@github.com:octo/demo.git', token)).length, 0, 'SSH remotes use SSH credentials');
  eq(Object.keys(buildGitHubAuthEnv('https://gitlab.com/octo/demo.git', token)).length, 0, 'non-GitHub hosts never receive the token');

  const root = path.join(SANDBOX, 'push');
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  fs.mkdirSync(root, { recursive: true });
  await gitOrThrow(root, ['init', '--bare', bare]);
  fs.mkdirSync(work, { recursive: true });
  await gitOrThrow(work, ['init', '-b', 'main']);
  await gitOrThrow(work, ['config', 'user.name', 'Tester']);
  await gitOrThrow(work, ['config', 'user.email', 'tester@example.com']);
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
  await gitOrThrow(work, ['add', '.']);
  await gitOrThrow(work, ['commit', '-m', 'first']);
  await gitOrThrow(work, ['remote', 'add', 'origin', bare]);

  const first = await pushBranchToRemote(work, { remoteName: 'origin' });
  eq(first.branch, 'main'); eq(first.remoteName, 'origin'); eq(first.upstream, 'origin/main');
  let info = await getRepoInfo(work);
  eq(info.upstream, 'origin/main', 'first push sets upstream'); eq(info.ahead, 0); eq(info.behind, 0);
  eq((await gitOrThrow(bare, ['rev-parse', 'refs/heads/main'])).stdout.trim(), (await gitOrThrow(work, ['rev-parse', 'HEAD'])).stdout.trim(), 'remote received the commit');
  await expectReject(pushBranchToRemote(work, { remoteName: 'origin' }), 'GIT_NOTHING_TO_PUSH');
  await expectReject(pushBranchToRemote(work, { remoteName: 'missing' }), 'REMOTE_NOT_FOUND');
  await expectReject(pushBranchToRemote(work, { remoteName: '--force' }), 'REMOTE_REQUIRED');

  fs.writeFileSync(path.join(work, 'b.txt'), 'two\n');
  await gitOrThrow(work, ['add', '.']);
  await gitOrThrow(work, ['commit', '-m', 'second']);
  eq((await getRepoInfo(work)).ahead, 1, 'local commit is ahead before push');
  await pushBranchToRemote(work, { remoteName: 'origin' });
  eq((await getRepoInfo(work)).ahead, 0, 'ahead clears after push');

  const other = path.join(root, 'other');
  await gitOrThrow(root, ['clone', '-b', 'main', bare, other]);
  await gitOrThrow(other, ['config', 'user.name', 'Other']);
  await gitOrThrow(other, ['config', 'user.email', 'other@example.com']);
  fs.writeFileSync(path.join(other, 'c.txt'), 'remote only\n');
  await gitOrThrow(other, ['add', '.']);
  await gitOrThrow(other, ['commit', '-m', 'remote third']);
  await gitOrThrow(other, ['push', 'origin', 'main']);
  await gitOrThrow(work, ['fetch', 'origin']);
  info = await getRepoInfo(work);
  eq(info.behind, 1, 'fetched remote commit puts local behind');
  const behindError = await expectReject(pushBranchToRemote(work, { remoteName: 'origin' }), 'GIT_PUSH_BEHIND');
  ok(behindError.message.includes('落后'), 'behind push explains why it is blocked');

  await gitOrThrow(work, ['switch', '-c', 'feature']);
  fs.writeFileSync(path.join(work, 'feature-local.txt'), 'local branch\n');
  await gitOrThrow(work, ['add', '.']);
  await gitOrThrow(work, ['commit', '-m', 'local feature']);
  await gitOrThrow(other, ['switch', '-c', 'feature', 'HEAD~1']);
  fs.writeFileSync(path.join(other, 'feature-remote.txt'), 'remote branch\n');
  await gitOrThrow(other, ['add', '.']);
  await gitOrThrow(other, ['commit', '-m', 'remote feature']);
  await gitOrThrow(other, ['push', 'origin', 'feature']);
  await gitOrThrow(work, ['fetch', 'origin']);
  const remoteFeatureBefore = (await gitOrThrow(bare, ['rev-parse', 'refs/heads/feature'])).stdout.trim();
  const rejected = await expectReject(pushBranchToRemote(work, { remoteName: 'origin' }), 'GIT_PUSH_REJECTED');
  ok(rejected.message.includes('不会强制'), 'non-fast-forward rejection explains no force push');
  eq((await gitOrThrow(bare, ['rev-parse', 'refs/heads/feature'])).stdout.trim(), remoteFeatureBefore, 'rejected push left remote history untouched');
  eq((await getRepoInfo(work)).upstream, null, 'failed first upstream push does not configure tracking');

  await gitOrThrow(work, ['switch', '--detach', 'HEAD']);
  await expectReject(pushBranchToRemote(work, { remoteName: 'origin' }), 'DETACHED_HEAD');
  const emptyRepo = await makeRepo('push-empty', { origin: 'https://github.com/octo/empty.git' });
  await expectReject(pushBranchToRemote(emptyRepo, { remoteName: 'origin' }), 'EMPTY_REPO');
}

console.log('8 · GitHub push and publish orchestration');
{
  const token = 'write-token-1234567890';
  const fetchState = createFetch((call) => {
    if (call.path === '/user' && authHeader(call) === 'Bearer ' + token) return json(user('octo-user'));
    return json({ message: 'Not Found' }, 404);
  });
  const repo = await makeCommittedRepo('service-push', { origin: 'https://github.com/octo/demo.git' });
  const pushCalls = [];
  const fakePush = async (target, options) => {
    pushCalls.push({ target, options });
    return { branch: 'main', remoteName: options.remoteName, upstream: options.remoteName + '/main', ahead: 0, behind: 0, output: '' };
  };
  const service = createGitHubService({ fetchImpl: fetchState.fetchImpl, env: { GITHUB_TOKEN: token }, ghTokenProvider: async () => null, pushBranchImpl: fakePush });
  const pushed = await service.pushCurrentBranch(repo);
  eq(pushCalls.length, 1); eq(pushCalls[0].options.remoteName, 'origin');
  eq(pushCalls[0].options.token, token, 'validated GitHub token is handed to the HTTPS Git push');
  eq(pushed.upstream, 'origin/main');

  const anonCalls = [];
  const anonymous = createGitHubService({ fetchImpl: fetchState.fetchImpl, env: {}, ghTokenProvider: async () => null, pushBranchImpl: async (target, options) => {
    anonCalls.push(options);
    return { branch: 'main', remoteName: 'origin', upstream: 'origin/main', ahead: 0, behind: 0, output: '' };
  } });
  await anonymous.pushCurrentBranch(repo);
  eq(anonCalls[0].token, null, 'anonymous push relies on local Git credentials');

  let fallbackAttempts = 0;
  const fallback = createGitHubService({ fetchImpl: fetchState.fetchImpl, env: { GITHUB_TOKEN: token }, ghTokenProvider: async () => null, pushBranchImpl: async (target, options) => {
    fallbackAttempts += 1;
    if (fallbackAttempts === 1) throw new GitrailError('Git 推送认证失败。', { status: 401, code: 'GIT_PUSH_AUTH' });
    eq(options.token, null, 'fallback retries without the API token');
    return { branch: 'main', remoteName: 'origin', upstream: 'origin/main', ahead: 0, behind: 0, output: '' };
  } });
  await fallback.pushCurrentBranch(repo);
  eq(fallbackAttempts, 2, 'auth failure retries once with machine Git credentials');

  const localOnly = await makeCommittedRepo('service-push-local');
  await expectReject(service.pushCurrentBranch(localOnly), 'GITHUB_REMOTE_NOT_FOUND');

  let publishMode = 'ok';
  const createdBodies = [];
  const publishFetch = createFetch((call) => {
    if (call.path === '/user' && authHeader(call) === 'Bearer ' + token) return json(user('octo-user'));
    if (call.path === '/user/repos' && call.method === 'POST') {
      createdBodies.push(call.body);
      if (publishMode === 'duplicate') return json({ message: 'Repository creation failed.', errors: [{ resource: 'Repository', field: 'name', code: 'custom', message: 'name already exists on this account' }] }, 422);
      if (publishMode === 'forbidden') return json({ message: 'Resource not accessible by personal access token' }, 403);
      const createdName = call.body.name;
      return json(repoData({ id: 77, name: createdName, full_name: 'octo-user/' + createdName, owner: { login: 'octo-user' }, description: call.body.description, html_url: 'https://github.com/octo-user/' + createdName, clone_url: 'https://github.com/octo-user/' + createdName + '.git', private: call.body.private, default_branch: 'main', stargazers_count: 0, forks_count: 0, subscribers_count: 1, watchers_count: 0, open_issues_count: 0, language: null }), 201);
    }
    return json({ message: 'Not Found' }, 404);
  });
  const publishPushCalls = [];
  const makePublishService = (override) => createGitHubService({ fetchImpl: publishFetch.fetchImpl, env: { GITHUB_TOKEN: token }, ghTokenProvider: async () => null, pushBranchImpl: override || (async (target, options) => {
    publishPushCalls.push({ target, options });
    return { branch: 'main', remoteName: options.remoteName, upstream: options.remoteName + '/main', ahead: 0, behind: 0, output: '' };
  }) });
  const publishService = makePublishService();
  const project = await makeCommittedRepo('publish-project', { origin: 'https://gitlab.com/octo/existing.git' });
  await expectReject(publishService.publishRepository(project, { name: 'bad name!' }), 'GITHUB_INVALID_REPO');
  eq(createdBodies.length, 0, 'invalid GitHub repository names never call the API');
  const noAuth = createGitHubService({ fetchImpl: publishFetch.fetchImpl, env: {}, ghTokenProvider: async () => null, pushBranchImpl: fakePush });
  await expectReject(noAuth.publishRepository(project, { name: 'new-project' }), 'GITHUB_AUTH_REQUIRED');
  eq(createdBodies.length, 0, 'anonymous publishing never calls the API');

  publishMode = 'duplicate';
  const duplicate = await expectReject(publishService.publishRepository(project, { name: 'taken' }), 'GITHUB_VALIDATION');
  ok(duplicate.message.includes('同名仓库'), 'duplicate repository name is translated');
  eq(createdBodies.length, 1);
  publishMode = 'forbidden';
  const forbidden = await expectReject(publishService.publishRepository(project, { name: 'forbidden' }), 'GITHUB_FORBIDDEN');
  ok(forbidden.message.includes('创建仓库'), 'forbidden error uses repository-specific permission guidance');
  eq(createdBodies.length, 2);

  publishMode = 'ok';
  createdBodies.length = 0;
  const published = await publishService.publishRepository(project, { name: '  new-project  ', description: '  Fresh project  ', private: true });
  eq(createdBodies.length, 1);
  eq(createdBodies[0].name, 'new-project'); eq(createdBodies[0].description, 'Fresh project'); eq(createdBodies[0].private, true); eq(createdBodies[0].auto_init, false);
  eq(published.repository.fullName, 'octo-user/new-project'); eq(published.repository.private, true);
  eq(published.remoteName, 'github', 'existing origin is preserved and a free remote name is chosen');
  eq(published.remoteUrl, 'https://github.com/octo-user/new-project.git');
  eq(published.branch, 'main'); eq(published.upstream, 'github/main');
  eq(publishPushCalls.length, 1); eq(publishPushCalls[0].options.remoteName, 'github'); eq(publishPushCalls[0].options.token, token, 'publishing uses the connected token to push');
  ok(!JSON.stringify(published).includes(token), 'publish response never leaks the token');
  const remotesAfter = await listRemotes(project);
  eq(remotesAfter.find((r) => r.name === 'github')?.fetchUrl, 'https://github.com/octo-user/new-project.git', 'new remote is configured');
  eq(remotesAfter.find((r) => r.name === 'origin')?.fetchUrl, 'https://gitlab.com/octo/existing.git', 'existing non-GitHub remote is kept');
  await expectReject(publishService.publishRepository(project, { name: 'another' }), 'GITHUB_REMOTE_EXISTS');
  eq(createdBodies.length, 1, 'existing GitHub remote blocks a second repository creation');

  const freshRepo = await makeCommittedRepo('publish-fresh');
  const fresh = await publishService.publishRepository(freshRepo, { name: 'fresh-repo', private: false });
  eq(fresh.remoteName, 'origin', 'origin is chosen when no remote exists');
  eq((await listRemotes(freshRepo)).find((r) => r.name === 'origin')?.github?.fullName, 'octo-user/fresh-repo');

  const emptyProject = await makeRepo('publish-empty');
  publishMode = 'ok';
  await expectReject(publishService.publishRepository(emptyProject, { name: 'empty-project' }), 'EMPTY_REPO');
  const pushFailProject = await makeCommittedRepo('publish-push-fails');
  const failPushes = [];
  const failingPushService = makePublishService(async (target, options) => {
    failPushes.push(options);
    throw new GitrailError('Git 推送认证失败。', { status: 401, code: 'GIT_PUSH_AUTH' });
  });
  const failedPush = await expectReject(failingPushService.publishRepository(pushFailProject, { name: 'push-fails' }), 'GITHUB_PUBLISH_PUSH_FAILED');
  ok(failedPush.message.includes('已在 GitHub 创建仓库') && failedPush.message.includes('推送失败'), 'partial publish failure explains that the GitHub repo exists');
  eq(failPushes.length, 2, 'partial publish auth failure still tries the local credential fallback');
  ok((await listRemotes(pushFailProject)).some((r) => r.name === 'origin' && r.github), 'partial failure keeps the new remote so push can be retried');
}


console.log('9 · release creation and artifact upload');
{
  const token = 'release-token-1234567890';
  const repo = await makeCommittedRepo('release-create', { origin: 'https://github.com/octo/demo.git' });
  let releaseMode = 'ok';
  let assetMode = 'ok';
  const releaseBodies = [];
  const assetUploads = [];
  const fetchState = createFetch((call) => {
    if (call.path === '/user') return authHeader(call) === 'Bearer ' + token ? json(user('release-user')) : json({ message: 'Bad credentials' }, 401);
    if (call.path === '/repos/octo/demo/releases' && call.method === 'POST') {
      releaseBodies.push(call.body);
      if (releaseMode === 'duplicate') return json({ message: 'Validation Failed', errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }] }, 422);
      if (releaseMode === 'badtag') return json({ message: 'Validation Failed', errors: [{ resource: 'Release', field: 'tag_name', code: 'invalid', message: 'tag_name is not a valid tag name' }] }, 422);
      if (releaseMode === 'noref') return json({ message: 'Validation Failed', errors: [{ resource: 'Release', field: 'target_commitish', code: 'invalid', message: 'Reference does not exist' }] }, 422);
      return json(releaseData({
        id: 7701, tag_name: call.body.tag_name, name: call.body.name, body: call.body.body, draft: call.body.draft, prerelease: call.body.prerelease, published_at: null,
        assets: [{ id: 9001, name: 'demo-asset.txt', size: 2048, content_type: 'text/plain', browser_download_url: 'https://github.com/octo/demo/releases/download/' + call.body.tag_name + '/demo-asset.txt', download_count: 3, state: 'uploaded', created_at: '2026-12-24T01:00:00Z', updated_at: '2026-12-24T01:00:00Z' }],
      }), 201, rateHeaders(4400));
    }
    if (call.path === '/repos/octo/demo/releases/7701/assets' && call.method === 'POST') {
      assetUploads.push(call);
      if (assetMode === 'duplicate') return json({ message: 'Validation Failed', errors: [{ resource: 'ReleaseAsset', code: 'already_exists', field: 'name' }] }, 422);
      if (assetMode === 'forbidden') return json({ message: 'Resource not accessible by personal access token' }, 403);
      if (assetMode === 'missing') return json({ message: 'Not Found' }, 404);
      return json({ id: 9101, name: call.query.name, size: call.body.length, content_type: call.headers['Content-Type'], browser_download_url: 'https://github.com/octo/demo/releases/download/v1.4.0/' + encodeURIComponent(call.query.name), download_count: 0, state: 'uploaded', created_at: '2026-12-24T01:01:00Z', updated_at: '2026-12-24T01:01:00Z' }, 201, rateHeaders(4390));
    }
    return json({ message: 'Not Found' }, 404);
  });
  const service = makeService(fetchState.fetchImpl, { env: { GITHUB_TOKEN: token } });

  await expectReject(makeService(fetchState.fetchImpl).createRelease(repo, { tagName: 'v1.4.0' }), 'GITHUB_AUTH_REQUIRED');
  await expectReject(service.createRelease(await makeCommittedRepo('release-no-remote'), { tagName: 'v1.4.0' }), 'GITHUB_REMOTE_NOT_FOUND');
  eq(releaseBodies.length, 0, 'invalid or anonymous release requests never POST');

  await expectReject(service.createRelease(repo, { tagName: '   ' }), 'GITHUB_INVALID_RELEASE');
  await expectReject(service.createRelease(repo, { tagName: 'bad tag' }), 'GITHUB_INVALID_RELEASE');
  await expectReject(service.createRelease(repo, { tagName: 'a..b' }), 'GITHUB_INVALID_RELEASE');
  await expectReject(service.createRelease(repo, { tagName: '-v1.0.0' }), 'GITHUB_INVALID_RELEASE');
  await expectReject(service.createRelease(repo, { tagName: 'v1.4.0', name: 'x'.repeat(257) }), 'GITHUB_INVALID_RELEASE');
  await expectReject(service.createRelease(repo, { tagName: 'v1.4.0', body: 'x'.repeat(125001) }), 'GITHUB_INVALID_RELEASE');
  eq(releaseBodies.length, 0, 'invalid release input is rejected locally');

  const created = await service.createRelease(repo, {
    tagName: '  v1.4.0  ', name: '  Gitrail 1.4.0  ', body: '## 新功能\n- Release 产物', prerelease: true, draft: false,
  });
  eq(releaseBodies.length, 1);
  eq(releaseBodies[0].tag_name, 'v1.4.0'); eq(releaseBodies[0].name, 'Gitrail 1.4.0'); eq(releaseBodies[0].body, '## 新功能\n- Release 产物');
  eq(releaseBodies[0].prerelease, true); eq(releaseBodies[0].draft, false);
  eq(releaseBodies[0].target_commitish, 'main', 'new tag target defaults to the current branch');
  eq(created.release.id, 7701); eq(created.release.tagName, 'v1.4.0'); eq(created.release.name, 'Gitrail 1.4.0');
  eq(created.release.assets.length, 1, 'asset detail is parsed'); eq(created.release.assets[0].name, 'demo-asset.txt');
  eq(created.release.assets[0].size, 2048); eq(created.release.assets[0].downloadUrl, 'https://github.com/octo/demo/releases/download/v1.4.0/demo-asset.txt');
  eq(created.release.assets[0].downloadCount, 3);
  eq(created.release.assetsCount, 1);
  ok(!JSON.stringify(created).includes(token), 'release response never leaks the token');

  const explicit = await service.createRelease(repo, { tagName: 'v1.5.0', targetCommitish: 'release/1.5', draft: true, prerelease: false, name: '' });
  eq(releaseBodies.at(-1).target_commitish, 'release/1.5', 'explicit target commitish is forwarded');
  eq(releaseBodies.at(-1).draft, true); eq(releaseBodies.at(-1).prerelease, false);
  eq(releaseBodies.at(-1).name, 'v1.5.0', 'title defaults to the tag');
  ok(explicit.release, 'draft release returned');

  releaseMode = 'duplicate';
  const duplicate = await expectReject(service.createRelease(repo, { tagName: 'v1.4.0' }), 'GITHUB_VALIDATION');
  ok(duplicate.message.includes('已经有一个 GitHub Release'), 'duplicate tag is explained');
  releaseMode = 'badtag';
  const badTag = await expectReject(service.createRelease(repo, { tagName: 'v-bad' }), 'GITHUB_VALIDATION');
  ok(badTag.message.includes('版本标签'), 'invalid tag_name validation is translated');
  releaseMode = 'noref';
  const noRef = await expectReject(service.createRelease(repo, { tagName: 'v9.0.0' }), 'GITHUB_VALIDATION');
  ok(noRef.message.includes('目标分支'), 'missing target commitish is explained');
  releaseMode = 'ok';

  const bytes = Buffer.from('fake-binary-release-artifact');
  const uploaded = await service.uploadReleaseAsset(repo, 7701, { name: 'gitrail.exe', data: bytes, contentType: 'application/octet-stream' });
  eq(assetUploads.length, 1);
  const upload = assetUploads[0];
  eq(upload.host, 'uploads.github.com', 'asset upload goes to the uploads host');
  eq(upload.path, '/repos/octo/demo/releases/7701/assets');
  eq(upload.query.name, 'gitrail.exe');
  eq(authHeader(upload), 'Bearer ' + token);
  eq(upload.headers['Content-Type'], 'application/octet-stream');
  eq(upload.headers['X-GitHub-Api-Version'], '2022-11-28');
  ok(Buffer.isBuffer(upload.body) && upload.body.equals(bytes), 'raw binary body is forwarded unchanged');
  eq(uploaded.asset.name, 'gitrail.exe'); eq(uploaded.asset.size, bytes.length); eq(uploaded.asset.contentType, 'application/octet-stream');
  eq(uploaded.asset.downloadCount, 0); eq(uploaded.asset.state, 'uploaded');
  ok(!JSON.stringify(uploaded).includes(token), 'upload response never leaks the token');

  const secondUpload = await service.uploadReleaseAsset(repo, 7701, { name: 'SHA256SUMS.txt', data: Buffer.from('abc  gitrail.exe\n'), contentType: 'text/plain; charset=utf-8' });
  eq(assetUploads[1].query.name, 'SHA256SUMS.txt');
  eq(assetUploads[1].headers['Content-Type'], 'text/plain', 'content type parameters are stripped');
  eq(secondUpload.asset.name, 'SHA256SUMS.txt');

  await expectReject(service.uploadReleaseAsset(repo, 7701, { name: 'empty.bin', data: Buffer.alloc(0) }), 'GITHUB_INVALID_RELEASE_ASSET');
  await expectReject(service.uploadReleaseAsset(repo, 7701, { name: 'bad/name.bin', data: bytes }), 'GITHUB_INVALID_RELEASE_ASSET');
  await expectReject(service.uploadReleaseAsset(repo, 0, { name: 'x.bin', data: bytes }), 'GITHUB_INVALID_RELEASE');
  eq(assetUploads.length, 2, 'invalid uploads are rejected before any request');
  await expectReject(makeService(fetchState.fetchImpl).uploadReleaseAsset(repo, 7701, { name: 'x.bin', data: bytes }), 'GITHUB_AUTH_REQUIRED');

  assetMode = 'duplicate';
  const assetDuplicate = await expectReject(service.uploadReleaseAsset(repo, 7701, { name: 'gitrail.exe', data: bytes }), 'GITHUB_VALIDATION');
  ok(assetDuplicate.message.includes('同名附件'), 'duplicate asset name is translated');
  assetMode = 'forbidden';
  const assetForbidden = await expectReject(service.uploadReleaseAsset(repo, 7701, { name: 'gitrail.exe', data: bytes }), 'GITHUB_FORBIDDEN');
  ok(assetForbidden.message.includes('Contents 写入权限'), 'upload permission guidance is shown');
  assetMode = 'missing';
  const assetMissing = await expectReject(service.uploadReleaseAsset(repo, 7701, { name: 'gitrail.exe', data: bytes }), 'GITHUB_REPO_NOT_FOUND');
  ok(assetMissing.message.includes('Release'), 'missing release is explained');
  assetMode = 'ok';
}

console.log('10 · OAuth device-flow authorization');
{
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const token = 'oauth-access-token-1234567890';
    let tokenMode = 'pending';
    const deviceCalls = [];
    const tokenCalls = [];
    const fetchState = createFetch((call) => {
      if (call.path === '/login/device/code' && call.method === 'POST') {
        deviceCalls.push(call);
        return json({ device_code: 'device-code-abc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', verification_uri_complete: 'https://github.com/login/device?user_code=ABCD-1234', expires_in: 900, interval: 5 });
      }
      if (call.path === '/login/oauth/access_token' && call.method === 'POST') {
        tokenCalls.push(call);
        if (tokenMode === 'pending') return json({ error: 'authorization_pending', error_description: 'Authorization pending' });
        if (tokenMode === 'slow_down') return json({ error: 'slow_down' });
        if (tokenMode === 'denied') return json({ error: 'access_denied', error_description: 'The user denied your request' });
        if (tokenMode === 'expired') return json({ error: 'expired_token' });
        if (tokenMode === 'error') return json({ error: 'unsupported_grant_type', error_description: 'Bad grant' });
        return json({ access_token: token, token_type: 'bearer', scope: 'repo,read:user' });
      }
      if (call.path === '/user') return authHeader(call) === 'Bearer ' + token ? json(user('oauth-user')) : json({ message: 'Bad credentials' }, 401);
      if (call.path === '/repos/octo/demo') return json(repoData());
      if (call.path === '/repos/octo/demo/pulls' || call.path === '/repos/octo/demo/issues' || call.path === '/repos/octo/demo/releases') return json([]);
      return json({ message: 'Not Found' }, 404);
    });

    const unconfigured = makeService(fetchState.fetchImpl, { env: {} });
    eq(unconfigured.oauthInfo().enabled, false);
    await expectReject(unconfigured.startDeviceAuthorization(), 'GITHUB_OAUTH_NOT_CONFIGURED');
    await expectReject(Promise.resolve().then(() => unconfigured.configureOAuth({ clientId: 'bad id' })), 'GITHUB_INVALID_OAUTH_CLIENT_ID');
    eq(deviceCalls.length, 0, 'device code endpoint is not called without a client id');

    const service = makeService(fetchState.fetchImpl, { env: {}, oauthClientId: 'Ov23liTestClientId01' });
    eq(service.oauthInfo().enabled, true);
    eq(service.oauthInfo().scope, 'repo read:user');

    const repo = await makeCommittedRepo('oauth-repo', { origin: 'https://github.com/octo/demo.git' });
    const flow = await service.startDeviceAuthorization();
    ok(flow.flowId && flow.userCode === 'ABCD-1234', 'device flow returns a stable user code');
    eq(flow.verificationUri, 'https://github.com/login/device');
    eq(flow.verificationUriComplete, 'https://github.com/login/device?user_code=ABCD-1234');
    eq(flow.interval, 5); eq(flow.expiresIn, 900);
    eq(deviceCalls.length, 1);
    eq(deviceCalls[0].body.client_id, 'Ov23liTestClientId01');
    eq(deviceCalls[0].body.scope, 'repo read:user');
    eq(deviceCalls[0].host, 'github.com');
    ok(!JSON.stringify(service.oauthInfo()).includes('Ov23liTestClientId01'), 'oauth info does not expose the configured id');
    ok(!JSON.stringify(flow).includes('device-code-abc'), 'device code is never returned to the UI');

    let poll = await service.pollDeviceAuthorization(flow.flowId);
    eq(poll.status, 'pending'); eq(poll.auth, null);
    eq(tokenCalls.length, 0, 'poll before the interval sends nothing');
    now += 5000;
    tokenMode = 'pending';
    poll = await service.pollDeviceAuthorization(flow.flowId);
    eq(poll.status, 'pending'); eq(tokenCalls.length, 1);
    eq(tokenCalls[0].body.client_id, 'Ov23liTestClientId01'); eq(tokenCalls[0].body.device_code, 'device-code-abc');
    eq(tokenCalls[0].body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
    now += 5000;
    tokenMode = 'slow_down';
    poll = await service.pollDeviceAuthorization(flow.flowId);
    eq(poll.status, 'pending'); eq(poll.interval, 10, 'slow_down increases the polling interval');
    eq(tokenCalls.length, 2);
    now += 5000;
    poll = await service.pollDeviceAuthorization(flow.flowId);
    eq(tokenCalls.length, 2, 'slow_down interval is respected');
    now += 5000;
    tokenMode = 'ok';
    poll = await service.pollDeviceAuthorization(flow.flowId);
    eq(poll.status, 'complete'); eq(poll.auth.login, 'oauth-user'); eq(poll.auth.source, 'oauth'); eq(poll.auth.authenticated, true);
    ok(!JSON.stringify(poll).includes(token), 'oauth token never appears in the poll snapshot');
    const overview = await service.overview(repo);
    eq(overview.auth.source, 'oauth', 'overview reports the oauth credential source'); eq(overview.auth.login, 'oauth-user');
    ok(overview.oauth.enabled, 'overview advertises oauth availability');

    const disconnected = await service.disconnect();
    eq(disconnected.clearedSession, true); eq(disconnected.auth.authenticated, false);
    eq((await service.pollDeviceAuthorization(flow.flowId)).status, 'complete', 'completed flow stays idempotent after disconnect');

    const deniedFlow = await service.startDeviceAuthorization();
    now += 5000;
    tokenMode = 'denied';
    poll = await service.pollDeviceAuthorization(deniedFlow.flowId);
    eq(poll.status, 'denied'); ok(poll.error.includes('拒绝'));

    const expiredFlow = await service.startDeviceAuthorization();
    now += 901000;
    poll = await service.pollDeviceAuthorization(expiredFlow.flowId);
    eq(poll.status, 'expired');

    const errorFlow = await service.startDeviceAuthorization();
    now += 5000;
    tokenMode = 'error';
    poll = await service.pollDeviceAuthorization(errorFlow.flowId);
    eq(poll.status, 'error'); ok(poll.error.includes('Bad grant'));

    const cancelFlow = await service.startDeviceAuthorization();
    const cancelled = service.cancelDeviceAuthorization(cancelFlow.flowId);
    eq(cancelled.status, 'cancelled');
    eq((await service.pollDeviceAuthorization(cancelFlow.flowId)).status, 'cancelled');
    eq((await service.pollDeviceAuthorization('missing-flow-id')).status, 'unknown');

    const userFlow = await service.startDeviceAuthorization({ clientId: 'Iv1.userSuppliedClient42' });
    ok(userFlow.flowId, 'user supplied client id starts a flow');
    eq(deviceCalls.at(-1).body.client_id, 'Iv1.userSuppliedClient42');
    eq(service.oauthInfo().enabled, true);
    await expectReject(service.startDeviceAuthorization({ clientId: 'not valid id' }), 'GITHUB_INVALID_OAUTH_CLIENT_ID');
  } finally {
    Date.now = realNow;
  }
}

console.log('11 · OAuth latest flow, scope and permission guidance');
{
  const realNow = Date.now; let now = realNow(); Date.now = () => now;
  try {
    const repo = await makeCommittedRepo('oauth-guidance-repo', { origin: 'https://github.com/octo/demo.git' });
    const deviceBodies = [];
    const scopeFetch = createFetch((call) => {
      if (call.path === '/login/device/code') { deviceBodies.push(call.body); return json({ device_code: 'device-custom', user_code: 'CUSTOM-1', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }); }
      if (call.path === '/login/oauth/access_token') return json({ access_token: 'oauth-custom-token', token_type: 'bearer', scope: 'public_repo,read:user' });
      if (call.path === '/user') return json(user('custom-user'));
      if (call.path === '/repos/octo/demo') return json({ message: 'Resource not accessible by integration' }, 403);
      return json({ message: 'Not Found' }, 404);
    });
    const scopeService = makeService(scopeFetch.fetchImpl, { env: {}, oauthClientId: 'Ov23liScopeClient99', oauthScope: 'public_repo read:user' });
    eq(scopeService.oauthInfo().scope, 'public_repo read:user', 'configured scope is reported to the UI');
    const flow = await scopeService.startDeviceAuthorization();
    eq(deviceBodies[0].scope, 'public_repo read:user', 'device code request uses the configured scope');
    now += 5000;
    eq((await scopeService.pollDeviceAuthorization(flow.flowId)).status, 'complete', 'custom scope flow completes');
    const oauthOverview = await scopeService.overview(repo);
    eq(oauthOverview.error.code, 'GITHUB_FORBIDDEN', 'oauth 403 is reported as forbidden');
    ok(oauthOverview.error.message.includes('public_repo read:user'), 'oauth permission error names the actually requested scope');
    ok(oauthOverview.error.message.includes('SAML') && !oauthOverview.error.message.includes('缺少执行此操作所需的权限'), 'oauth permission error does not falsely claim OAuth lacks classic token scopes');

    const sessionFetch = createFetch((call) => {
      if (call.path === '/user') return json(user('token-user'));
      if (call.path === '/repos/octo/demo') return json({ message: 'Resource not accessible by integration' }, 403);
      return json({ message: 'Not Found' }, 404);
    });
    const sessionService = makeService(sessionFetch.fetchImpl, { env: {} });
    await sessionService.connect('github_pat_scope_test_123456789');
    const sessionOverview = await sessionService.overview(repo);
    eq(sessionOverview.error.code, 'GITHUB_FORBIDDEN', 'token 403 is reported as forbidden');
    ok(sessionOverview.error.message.includes('Contents 读取') && sessionOverview.error.message.includes('Pull requests 写入') && sessionOverview.error.message.includes('classic：repo'), 'token guidance explains classic and fine-grained permissions');

    let flowCount = 0; const gates = new Map(); const verifiedTokens = [];
    const lateFetch = async (url, init = {}) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/login/device/code') { flowCount += 1; return json({ device_code: 'late-' + flowCount, user_code: 'LATE-' + flowCount, verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }); }
      if (pathname === '/login/oauth/access_token') { const code = JSON.parse(init.body).device_code; let resolve; const promise = new Promise((done) => { resolve = done; }); gates.set(code, resolve); return promise; }
      if (pathname === '/user') { verifiedTokens.push(String(init.headers.Authorization || '').replace(/^Bearer /, '')); return json(user('late-user')); }
      return json({ message: 'Not Found' }, 404);
    };
    const lateService = makeService(lateFetch, { env: {}, oauthClientId: 'Ov23liLateClientId01' });
    const oldFlow = await lateService.startDeviceAuthorization();
    now += 5000;
    const oldPoll = lateService.pollDeviceAuthorization(oldFlow.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    const newFlow = await lateService.startDeviceAuthorization();
    gates.get('late-1')(json({ access_token: 'oauth-late-old' }));
    eq((await oldPoll).status, 'cancelled', 'late response from the older flow is cancelled');
    ok(!verifiedTokens.includes('oauth-late-old'), 'older flow token is never verified after a newer flow starts');
    now += 5000;
    const newPoll = lateService.pollDeviceAuthorization(newFlow.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    gates.get('late-2')(json({ access_token: 'oauth-late-new' }));
    eq((await newPoll).status, 'complete', 'newest flow completes');
    eq((await lateService.overview(repo)).auth.login, 'late-user', 'newest flow identity is installed');
  } finally { Date.now = realNow; }
}

console.log('12 · persistent GitHub credentials (OAuth and personal access token)');
{
  const storeDir = path.join(SANDBOX, 'credential-store');
  const file = path.join(storeDir, 'github-credentials.json');
  const store = createGitHubCredentialStore({ file });
  const repo = await makeRepo('auth-persist', { origin: 'git@github.com:octo/demo.git' });
  const patToken = 'github_pat_persist_1234567890';
  const oauthToken = 'oauth_persist_token_123456';
  const userTokens = [];
  const persistFetch = createFetch((call) => {
    const auth = authHeader(call);
    if (call.path === '/user') {
      userTokens.push(auth);
      if (auth === 'Bearer ' + patToken) return json(user('persisted-pat-user'));
      if (auth === 'Bearer ' + oauthToken) return json(user('persisted-oauth-user'));
      return json({ message: 'Bad credentials' }, 401);
    }
    if (call.path === '/repos/octo/demo') return json(repoData());
    if (call.path.endsWith('/pulls') || call.path.endsWith('/issues') || call.path.endsWith('/releases')) return json([]);
    if (call.path === '/login/device/code') return json({ device_code: 'persist-device', user_code: 'PERSIST-1', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
    if (call.path === '/login/oauth/access_token') return json({ access_token: oauthToken, token_type: 'bearer' });
    return json({ message: 'Not Found' }, 404);
  });

  // 个人访问令牌：验证成功后落盘，重启后无需再次输入。
  const patService = makeService(persistFetch.fetchImpl, { credentialStore: store });
  const connected = await patService.connect('  ' + patToken + '  ');
  eq(connected.auth.source, 'session'); eq(connected.auth.login, 'persisted-pat-user');
  ok(fs.existsSync(file), 'PAT is persisted to the credential file');
  let saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  eq(saved.token, patToken, 'stored PAT token');
  eq(saved.source, 'session', 'stored PAT source');
  eq(saved.login, 'persisted-pat-user', 'stored login');
  ok(typeof saved.savedAt === 'string' && Number.isFinite(Date.parse(saved.savedAt)), 'savedAt is recorded');
  ok(!JSON.stringify(connected).includes(patToken), 'connect result does not echo the token');
  if (process.platform !== 'win32') eq(fs.statSync(file).mode & 0o777, 0o600, 'credential file is owner-only on POSIX');
  const restartedPat = makeService(persistFetch.fetchImpl, { credentialStore: store });
  const patOverview = await restartedPat.overview(repo);
  eq(patOverview.auth.authenticated, true, 'PAT restored after restart');
  eq(patOverview.auth.source, 'session', 'restored PAT keeps its source');
  eq(patOverview.auth.login, 'persisted-pat-user', 'restored PAT identity is verified');
  eq(userTokens.at(-1), 'Bearer ' + patToken, 'restored PAT authenticates GitHub requests');
  const patDisconnected = await restartedPat.disconnect();
  eq(patDisconnected.clearedSession, true, 'disconnect clears restored PAT');
  eq(patDisconnected.auth.authenticated, false, 'disconnect leaves anonymous auth');
  ok(!fs.existsSync(file), 'disconnect deletes the credential file');
  eq((await makeService(persistFetch.fetchImpl, { credentialStore: store }).overview(repo)).auth.authenticated, false, 'restart after disconnect is anonymous');

  // OAuth 设备码：授权完成即落盘，重启后恢复。
  const realNow = Date.now; let now = realNow(); Date.now = () => now;
  try {
    const oauthService = makeService(persistFetch.fetchImpl, { credentialStore: store, env: {}, oauthClientId: 'Ov23liPersistClient01' });
    const flow = await oauthService.startDeviceAuthorization();
    eq(flow.userCode, 'PERSIST-1');
    now += 5000;
    const poll = await oauthService.pollDeviceAuthorization(flow.flowId);
    eq(poll.status, 'complete', 'OAuth flow completes with persistence');
    eq(poll.auth.source, 'oauth', 'OAuth flow reports its source');
    ok(!JSON.stringify(poll).includes(oauthToken), 'poll snapshot never contains the token');
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq(saved.token, oauthToken, 'OAuth token is persisted');
    eq(saved.source, 'oauth', 'stored OAuth source');
    eq(saved.login, 'persisted-oauth-user', 'stored OAuth login');
    const restartedOAuth = makeService(persistFetch.fetchImpl, { credentialStore: store, env: {} });
    const oauthOverview = await restartedOAuth.overview(repo);
    eq(oauthOverview.auth.authenticated, true, 'OAuth login restored after restart');
    eq(oauthOverview.auth.source, 'oauth', 'restored OAuth source');
    eq(oauthOverview.auth.login, 'persisted-oauth-user', 'restored OAuth identity is verified');
    const oauthDisconnected = await restartedOAuth.disconnect();
    eq(oauthDisconnected.clearedSession, true, 'disconnect clears restored OAuth credential');
    ok(!fs.existsSync(file), 'disconnect deletes the OAuth credential file');
  } finally { Date.now = realNow; }

  // 不传 credentialStore 时保持原有纯内存行为。
  const memoryOnly = makeService(persistFetch.fetchImpl, {});
  await memoryOnly.connect(patToken);
  ok(!fs.existsSync(file), 'service without a credential store never writes credentials');
  await memoryOnly.disconnect();

  // 损坏或形状不合法的文件被忽略，不影响匿名或其他凭据回退。
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(file, '{broken', 'utf8');
  eq(store.load(), null, 'corrupt credential JSON is ignored');
  eq((await makeService(persistFetch.fetchImpl, { credentialStore: store }).overview(repo)).auth.authenticated, false, 'corrupt store falls back to anonymous');
  for (const bad of [null, { token: 'short', source: 'session' }, { token: 'github_pat_valid_123456', source: 'env' }, { token: 'github pat with spaces', source: 'oauth' }, []]) {
    eq(normalizeGitHubCredential(bad), null, 'malformed credential is rejected');
  }
  ok(!normalizeGitHubCredential({ token: patToken, source: 'session' }).savedAt, 'savedAt is optional');

  // 保存失败时不报告成功会话；清除失败时保留原会话便于重试。
  const saveFailingStore = { load: () => null, save: () => { throw new Error('disk full'); }, clear: () => {} };
  const saveFailService = makeService(persistFetch.fetchImpl, { credentialStore: saveFailingStore });
  const saveError = await expectReject(saveFailService.connect(patToken), 'GITHUB_CREDENTIAL_SAVE_FAILED');
  ok(saveError.message.includes('保存'), 'save failure explains the persistence problem');
  eq((await saveFailService.overview(repo)).auth.authenticated, false, 'failed save does not install a session');
  const clearFailingStore = { load: () => ({ token: patToken, source: 'session' }), save: () => {}, clear: () => { throw new Error('locked'); } };
  const clearFailService = makeService(persistFetch.fetchImpl, { credentialStore: clearFailingStore });
  const clearError = await expectReject(clearFailService.disconnect(), 'GITHUB_CREDENTIAL_CLEAR_FAILED');
  ok(clearError.message.includes('清除'), 'clear failure explains the credential problem');
  eq((await clearFailService.overview(repo)).auth.authenticated, true, 'failed clear keeps the stored session connected');
  const unreadableStore = { load: () => { throw new Error('denied'); }, save: () => {}, clear: () => {} };
  eq((await makeService(persistFetch.fetchImpl, { credentialStore: unreadableStore }).overview(repo)).auth.authenticated, false, 'unreadable store falls back to other credential sources');
}

console.log('GITHUB CHECKS PASSED: ' + checks);
console.log('Sandbox preserved at ' + SANDBOX);
