import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitOrThrow } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-github-pr-lifecycle-routes-sandbox');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(base, child, stderr) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('server exited early: ' + stderr.text);
    try {
      const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* not ready yet */ }
    await sleep(150);
  }
  throw new Error('server did not start in time: ' + stderr.text);
}

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
const repoDir = path.join(SANDBOX, 'repo');
const dataDir = path.join(SANDBOX, 'data');
const ghConfigDir = path.join(SANDBOX, 'gh-config');
fs.mkdirSync(repoDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(ghConfigDir, { recursive: true });
let child = null;
const stderr = { text: '' };
try {
  await gitOrThrow(repoDir, ['init', '-b', 'main']);
  await gitOrThrow(repoDir, ['remote', 'add', 'origin', 'https://github.com/octo/demo.git']);
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const env = {
    ...process.env,
    PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '',
    GITHUB_TOKEN: '', GH_TOKEN: '', GH_CONFIG_DIR: ghConfigDir, XDG_CONFIG_HOME: ghConfigDir,
    GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1',
  };
  child = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stderr.on('data', (chunk) => { stderr.text += String(chunk); });
  await waitForServer(base, child, stderr);
  const bootstrap = await (await fetch(base + '/api/bootstrap')).json();
  ok(typeof bootstrap.sessionToken === 'string' && bootstrap.sessionToken.length >= 32, 'session token issued');
  const token = bootstrap.sessionToken;

  async function request(method, pathname, body, headers = {}) {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const response = await fetch(base + pathname, init);
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    return { status: response.status, data, text };
  }

  const writes = [
    ['/api/github/pulls/12/merge', { path: repoDir, method: 'merge', sha: HEAD_SHA }],
    ['/api/github/pulls/12/state', { path: repoDir, state: 'closed' }],
    ['/api/github/pulls/12/draft', { path: repoDir, draft: true }],
    ['/api/github/pulls/12/delete-head-branch', { path: repoDir }],
  ];

  console.log('1 · G2 write routes require the local session token before parsing');
  for (const [pathname, body] of writes) {
    let response = await request('POST', pathname, body);
    eq(response.status, 403, 'missing token rejected for ' + pathname);
    eq(response.data?.code, 'SESSION_TOKEN_INVALID');
    ok(!response.text.includes(token), 'rejection never echoes the session token');
    response = await request('POST', pathname, body, { 'x-gitrail-token': token + 'x' });
    eq(response.status, 403, 'wrong token rejected for ' + pathname);
    eq(response.data?.code, 'SESSION_TOKEN_INVALID');
    response = await request('POST', pathname, '{invalid json', {});
    eq(response.status, 403, 'token check precedes JSON parsing for ' + pathname);
    eq(response.data?.code, 'SESSION_TOKEN_INVALID');
  }
  console.log('2 · valid token reaches G2 routes; anonymous writes are 401 without GitHub tokens');
  for (const [pathname, body] of writes) {
    const response = await request('POST', pathname, body, { 'x-gitrail-token': token });
    eq(response.status, 401, 'anonymous GitHub write rejected for ' + pathname);
    eq(response.data?.code, 'GITHUB_AUTH_REQUIRED');
    ok(String(response.data?.error || '').includes('连接 GitHub'), 'clear connect message for ' + pathname);
    ok(!response.text.includes(token), 'error never echoes local session token for ' + pathname);
    ok(!response.text.includes(repoDir), 'error never echoes absolute repo path for ' + pathname);
    eq(response.data?.detail ?? null, null, 'auth failure has no detail for ' + pathname);
  }
  console.log('3 · validation failures happen before any GitHub request');
  let response = await request('POST', '/api/github/pulls/12/merge', { path: repoDir, method: 'fast-forward', sha: HEAD_SHA }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_MERGE');
  response = await request('POST', '/api/github/pulls/12/merge', { path: repoDir, method: 'squash', sha: 'bad-sha' }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_MERGE');
  response = await request('POST', '/api/github/pulls/12/merge', { path: repoDir, method: 'merge', sha: HEAD_SHA }, { 'x-gitrail-token': token });
  eq(response.status, 401, 'valid merge falls through to anonymous auth error');
  response = await request('POST', '/api/github/pulls/0/merge', { path: repoDir, method: 'merge', sha: HEAD_SHA }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_PULL_REQUEST');
  response = await request('POST', '/api/github/pulls/12/state', { path: repoDir, state: 'merged' }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_PULL_STATE');
  response = await request('POST', '/api/github/pulls/12/state', { path: repoDir, state: 'closed' }, { 'x-gitrail-token': token });
  eq(response.status, 401, 'valid close falls through to anonymous auth error');
  response = await request('POST', '/api/github/pulls/12/draft', { path: repoDir, draft: 'true' }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_PULL_STATE');
  response = await request('POST', '/api/github/pulls/12/draft', { path: repoDir, draft: true }, { 'x-gitrail-token': token });
  eq(response.status, 401, 'valid draft toggle falls through to anonymous auth error');
  response = await request('POST', '/api/github/pulls/12/delete-head-branch', { path: repoDir }, { 'x-gitrail-token': token });
  eq(response.status, 401, 'valid cleanup falls through to anonymous auth error');
  for (const [pathname, body] of writes) {
    const missing = await request('POST', pathname, body, { 'x-gitrail-token': token });
    ok(missing.status === 401 || missing.status === 400, 'route without JSON body is rejected for ' + pathname);
  }
  response = await request('POST', '/api/github/pulls/12/merge', { method: 'merge', sha: HEAD_SHA }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'PATH_REQUIRED');
  response = await request('POST', '/api/github/pulls/12/state', { state: 'closed' }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'PATH_REQUIRED');
  response = await request('POST', '/api/github/pulls/12/draft', { draft: true }, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'PATH_REQUIRED');
  response = await request('POST', '/api/github/pulls/12/delete-head-branch', {}, { 'x-gitrail-token': token });
  eq(response.status, 400); eq(response.data?.code, 'PATH_REQUIRED');
  console.log('4 · merge-readiness GET is anonymous and validates PR/path');
  response = await request('GET', '/api/github/pulls/0/merge-readiness?path=' + encodeURIComponent(repoDir));
  eq(response.status, 400); eq(response.data?.code, 'GITHUB_INVALID_PULL_REQUEST');
  response = await request('GET', '/api/github/pulls/12/merge-readiness?path=');
  eq(response.status, 400); eq(response.data?.code, 'PATH_REQUIRED');
  console.log('GITHUB PR LIFECYCLE ROUTE CHECKS PASSED: ' + checks);
} catch (error) {
  console.error('GITHUB PR LIFECYCLE ROUTE TEST ERROR', error.stack || error);
  if (stderr.text) console.error('SERVER STDERR', stderr.text.slice(-2000));
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    child.kill();
    const deadline = Date.now() + 5000;
    while (child.exitCode === null && Date.now() < deadline) await sleep(100);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true });
}
