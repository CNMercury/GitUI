import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  gitOrThrow, getRepoInfo, computeRepoCapabilities, getForcePushPreview,
  forcePushWithLease, syncRemote, buildForcePushArgs, buildForcePushInvocation, buildGitHubAuthEnv,
} from '../server/git.mjs';
import { createGitHubService } from '../server/github.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-force-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
async function expectReject(promise, code, status) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (code) eq(caught.code, code, 'error code');
  if (status !== undefined) eq(caught.status, status, 'error status');
  return caught;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function write(repo, file, content) {
  const abs = path.join(repo, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}
function fileUrl(target) {
  return pathToFileURL(target).href;
}
async function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  await gitOrThrow(dir, ['init', '-b', 'main']);
  await gitOrThrow(dir, ['config', 'user.name', 'Tester']);
  await gitOrThrow(dir, ['config', 'user.email', 'tester@example.invalid']);
}
async function commitFile(repo, file, content, message) {
  write(repo, file, content);
  await gitOrThrow(repo, ['add', '.']);
  await gitOrThrow(repo, ['commit', '-m', message]);
}
async function revParse(repo, ref) {
  return (await gitOrThrow(repo, ['rev-parse', ref])).stdout.trim();
}

/**
 * Create a work repo whose configured upstream origin/main has one remote-only
 * commit and whose local main has one local-only commit (diverged).
 */
async function setupDiverged(name, options = {}) {
  const root = path.join(SANDBOX, name);
  const bare = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const other = path.join(root, 'other');
  fs.mkdirSync(root, { recursive: true });
  await gitOrThrow(root, ['init', '--bare', bare]);
  await initRepo(work);
  if (options.insteadOf) {
    await gitOrThrow(work, ['remote', 'add', 'origin', options.originUrl]);
    await gitOrThrow(work, ['config', 'url.' + fileUrl(bare) + '.insteadOf', options.originUrl]);
  } else {
    await gitOrThrow(work, ['remote', 'add', 'origin', bare.split(path.sep).join('/')]);
  }
  await commitFile(work, 'base.txt', 'base\n', 'base');
  await gitOrThrow(work, ['push', '-u', 'origin', 'main']);
  await gitOrThrow(root, ['clone', '-b', 'main', bare, other]);
  await gitOrThrow(other, ['config', 'user.name', 'Other']);
  await gitOrThrow(other, ['config', 'user.email', 'other@example.invalid']);
  await commitFile(other, 'remote.txt', options.remoteText || 'remote one\n', options.remoteSubject || 'remote one');
  await gitOrThrow(other, ['push', 'origin', 'main']);
  await gitOrThrow(work, ['fetch', 'origin']);
  await commitFile(work, 'local.txt', 'local one\n', 'local one');
  return { root, bare, work, other };
}

console.log('1 · force-push capability model');
{
  const base = {
    writable: true, empty: false, branch: 'main', detached: false,
    upstream: 'origin/main', upstreamGone: false, upstreamMatchesBranch: true, ahead: 1, behind: 1,
    counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0 },
    user: { name: 'Test', email: 'test@example.invalid' }, operation: null,
    remoteCount: 1, hasOrigin: true,
  };
  let caps = computeRepoCapabilities(base);
  eq(caps.forcePush.enabled, true, 'diverged branch with configured upstream can use safe force push');
  caps = computeRepoCapabilities({ ...base, upstream: null, upstreamMatchesBranch: true });
  eq(caps.forcePush.enabled, false, 'no upstream disables force push');
  ok(caps.forcePush.reason.includes('上游'), 'no-upstream reason mentions upstream');
  caps = computeRepoCapabilities({ ...base, upstreamGone: true });
  eq(caps.forcePush.enabled, false, 'gone upstream disables force push');
  caps = computeRepoCapabilities({ ...base, upstreamMatchesBranch: false });
  eq(caps.forcePush.enabled, false, 'upstream pointing at another branch disables force push');
  caps = computeRepoCapabilities({ ...base, behind: 0 });
  eq(caps.forcePush.enabled, false, 'fast-forwardable branch does not offer force push');
  ok(caps.forcePush.reason.includes('无需'), 'no-force-needed reason is explicit');
  caps = computeRepoCapabilities({ ...base, writable: false });
  eq(caps.forcePush.enabled, false, 'readonly repo disables force push');
  caps = computeRepoCapabilities({ ...base, branch: null, detached: true });
  eq(caps.forcePush.enabled, false, 'detached HEAD disables force push');
}

console.log('2 · preview, explicit lease arguments and confirmation guards');
{
  const repo = await setupDiverged('preview');
  const info = await getRepoInfo(repo.work);
  eq(info.capabilities.forcePush.enabled, true, 'repo info exposes enabled forcePush capability');
  const preview = await getForcePushPreview(repo.work);
  const remoteHash = await revParse(repo.bare, 'refs/heads/main');
  const localHash = await revParse(repo.work, 'HEAD');
  eq(preview.branch, 'main');
  eq(preview.remoteName, 'origin');
  eq(preview.upstream, 'origin/main');
  eq(preview.upstreamRef, 'refs/heads/main');
  eq(preview.trackingRef, 'refs/remotes/origin/main');
  eq(preview.lease.ref, 'refs/heads/main');
  eq(preview.lease.oid, remoteHash, 'lease is the remote-tracking commit');
  eq(preview.leaseFlag, '--force-with-lease=refs/heads/main:' + remoteHash);
  eq(preview.local.hash, localHash);
  eq(preview.remote.hash, remoteHash);
  eq(preview.ahead, 1);
  eq(preview.behind, 1);
  eq(preview.needsForce, true);
  eq(preview.discarded.total, 1);
  eq(preview.discarded.commits.length, 1);
  eq(preview.discarded.commits[0].hash, remoteHash);
  eq(preview.discarded.commits[0].subject, 'remote one', 'preview lists the remote commit that would be overwritten');
  eq(preview.discarded.truncated, false);

  const args = buildForcePushArgs({ remoteName: 'origin', upstreamRef: 'refs/heads/main', expectedOid: remoteHash });
  eq(args[0], 'push');
  eq(args[1], '--force-with-lease=refs/heads/main:' + remoteHash, 'explicit expected lease is passed to git push');
  eq(args[2], 'origin');
  eq(args[3], 'HEAD:refs/heads/main', 'force push targets the configured upstream ref only');
  eq(args.length, 4, 'no extra force flags are added');
  ok(!args.includes('--force'), 'args never contain bare --force');
  ok(!args.includes('-f'), 'args never contain -f');
  ok(!args.includes('--force-with-lease'), 'args never contain a valueless --force-with-lease');
  ok(args.filter((arg) => arg.startsWith('--force')).every((arg) => arg.startsWith('--force-with-lease=refs/heads/main:')), 'only explicit ref:oid lease form is used');

  await expectReject(Promise.resolve().then(() => buildForcePushArgs({ remoteName: '--force', upstreamRef: 'refs/heads/main', expectedOid: remoteHash })), 'REMOTE_REQUIRED');
  await expectReject(Promise.resolve().then(() => buildForcePushArgs({ remoteName: 'origin', upstreamRef: 'refs/heads/main:evil', expectedOid: remoteHash })), 'INVALID_UPSTREAM_REF');
  await expectReject(Promise.resolve().then(() => buildForcePushArgs({ remoteName: 'origin', upstreamRef: 'refs/heads/main', expectedOid: 'HEAD' })), 'FORCE_PUSH_LEASE_REQUIRED');
  await expectReject(Promise.resolve().then(() => buildForcePushArgs({ remoteName: 'origin', upstreamRef: 'refs/heads/main', expectedOid: remoteHash.slice(0, 7) })), 'FORCE_PUSH_LEASE_REQUIRED');

  await expectReject(forcePushWithLease(repo.work, { expectedOid: remoteHash }), 'FORCE_PUSH_CONFIRM_REQUIRED', 400);
  await expectReject(forcePushWithLease(repo.work, { confirm: true }), 'FORCE_PUSH_LEASE_REQUIRED', 400);
  await expectReject(forcePushWithLease(repo.work, { confirm: true, expectedOid: localHash }), 'FORCE_PUSH_LEASE_STALE', 409);
  eq(await revParse(repo.bare, 'refs/heads/main'), remoteHash, 'rejected confirmation never touches the remote');

  const backup = path.join(repo.root, 'backup.git');
  await gitOrThrow(repo.root, ['init', '--bare', backup]);
  await gitOrThrow(repo.work, ['remote', 'add', 'backup', backup.split(path.sep).join('/')]);
  await expectReject(syncRemote(repo.work, 'force-push', 'backup', { expectedOid: remoteHash, confirm: true }), 'FORCE_PUSH_UPSTREAM_ONLY', 409);
  await expectReject(syncRemote(repo.work, 'force-push', null, { expectedOid: remoteHash, confirm: true, signal: AbortSignal.abort() }), 'GIT_CANCELLED', 499);
  eq(await revParse(repo.bare, 'refs/heads/main'), remoteHash, 'aborted force push leaves remote untouched');
  eq((await gitOrThrow(repo.work, ['status', '--porcelain'])).stdout.trim(), '', 'failed or aborted force push does not dirty the worktree');
}
{
  const repo = await setupDiverged('no-upstream', { skipPush: false });
  await gitOrThrow(repo.work, ['branch', '--unset-upstream']);
  await expectReject(getForcePushPreview(repo.work), 'NO_UPSTREAM');
  await expectReject(forcePushWithLease(repo.work, { confirm: true, expectedOid: 'a'.repeat(40) }), 'NO_UPSTREAM');
  const info = await getRepoInfo(repo.work);
  eq(info.capabilities.forcePush.enabled, false, 'repo without upstream disables force push in capabilities');
  ok(info.capabilities.forcePush.reason.includes('上游'), 'capability explains missing upstream');
}
{
  const repo = await setupDiverged('mismatch');
  await gitOrThrow(repo.work, ['switch', '-c', 'feature']);
  await gitOrThrow(repo.work, ['branch', '--set-upstream-to=origin/main', 'feature']);
  await commitFile(repo.work, 'feature.txt', 'feature\n', 'feature local');
  await expectReject(getForcePushPreview(repo.work), 'FORCE_PUSH_UPSTREAM_MISMATCH', 409);
  const info = await getRepoInfo(repo.work);
  eq(info.capabilities.forcePush.enabled, false, 'upstream mismatch disables force push in capabilities');
  ok(info.capabilities.forcePush.reason.includes('其他分支'), 'capability explains upstream mismatch');
}

console.log('3 · stale lease failure is safe, not retried, and a fresh confirmation succeeds');
{
  const repo = await setupDiverged('flow');
  const firstPreview = await getForcePushPreview(repo.work);
  const firstRemote = firstPreview.lease.oid;
  await commitFile(repo.other, 'remote-two.txt', 'remote two\n', 'remote two');
  await gitOrThrow(repo.other, ['push', 'origin', 'main']);
  const remoteNow = await revParse(repo.bare, 'refs/heads/main');
  const localHead = await revParse(repo.work, 'HEAD');
  ok(remoteNow !== firstRemote, 'remote advanced after the preview was confirmed');
  const stale = await expectReject(forcePushWithLease(repo.work, { confirm: true, expectedOid: firstRemote }), 'GIT_FORCE_PUSH_STALE', 409);
  ok(stale.message.includes('不会自动重试'), 'stale failure explains there is no automatic retry');
  eq(await revParse(repo.bare, 'refs/heads/main'), remoteNow, 'stale force push did not overwrite the newer remote commit');
  eq(await revParse(repo.work, 'refs/remotes/origin/main'), firstRemote, 'stale push did not fetch or update the lease automatically');
  ok(remoteNow !== localHead, 'remote still differs from local HEAD after the failed push');

  await gitOrThrow(repo.work, ['fetch', 'origin']);
  const fresh = await getForcePushPreview(repo.work);
  eq(fresh.lease.oid, remoteNow, 'fetch makes the new remote tip the explicit lease');
  eq(fresh.discarded.total, 2, 'preview lists both remote-only commits that would be overwritten');
  eq(fresh.discarded.commits.map((commit) => commit.subject).sort().join(','), 'remote one,remote two');
  const pushed = await syncRemote(repo.work, 'force-push', null, { confirm: true, expectedOid: fresh.lease.oid });
  eq(pushed.forced, true);
  eq(pushed.lease.oid, remoteNow, 'success result reports the lease that was used');
  eq(pushed.discarded.total, 2, 'success result reports the overwritten remote commits');
  eq(await revParse(repo.bare, 'refs/heads/main'), localHead, 'remote main now points at the confirmed local HEAD');
  const after = await getRepoInfo(repo.work);
  eq(after.ahead, 0);
  eq(after.behind, 0);
  eq(after.capabilities.forcePush.enabled, false, 'force push is disabled again once branches are in sync');
}

console.log('4 · GitHub token stays in the temporary child environment');
{
  const repo = await setupDiverged('auth', { originUrl: 'https://github.com/octo/demo.git', insteadOf: true });
  const preview = await getForcePushPreview(repo.work);
  const configuredRemote = (await gitOrThrow(repo.work, ['config', '--local', '--get', 'remote.origin.url'])).stdout.trim();
  eq(configuredRemote, 'https://github.com/octo/demo.git', 'configured remote is the GitHub HTTPS URL');
  const token = 'ghp_forcelease_test_token_1234567890';
  const base64Token = Buffer.from('x-access-token:' + token, 'utf8').toString('base64');
  const inherited = Number(process.env.GIT_CONFIG_COUNT || 0);
  const authEnv = buildGitHubAuthEnv(configuredRemote, token);
  ok(authEnv['GIT_CONFIG_VALUE_' + inherited].startsWith('AUTHORIZATION: basic '), 'GitHub auth header is prepared through temporary environment config');
  const invocation = buildForcePushInvocation({
    remoteName: 'origin', upstreamRef: 'refs/heads/main', expectedOid: preview.lease.oid,
    remoteUrl: configuredRemote, token,
  });
  eq(invocation.env.GIT_CONFIG_COUNT, String(inherited + 1), 'force push appends one temporary Git config entry');
  eq(invocation.env['GIT_CONFIG_KEY_' + inherited], 'http.https://github.com/.extraheader');
  eq(invocation.env['GIT_CONFIG_VALUE_' + inherited], 'AUTHORIZATION: basic ' + base64Token, 'authorization header is passed through env, not argv');
  eq(invocation.args[0], '-c', 'credentials are kept local to the push invocation');
  eq(invocation.args[1], 'credential.helper=');
  eq(invocation.args[2], 'push');
  eq(invocation.args[3], '--force-with-lease=refs/heads/main:' + preview.lease.oid, 'invocation keeps the explicit lease flag');
  ok(!invocation.args.includes('--force'), 'invocation never contains bare --force');
  ok(!JSON.stringify(invocation.args).includes(token), 'GitHub token never appears in push arguments');
  ok(!JSON.stringify(invocation.args).includes(base64Token), 'basic auth payload never appears in push arguments');
  ok(invocation.secrets.includes(token), 'raw token is tracked for output redaction');
  ok(invocation.secrets.includes(base64Token), 'base64 auth payload is tracked for output redaction');
  const pushed = await forcePushWithLease(repo.work, { confirm: true, expectedOid: preview.lease.oid, token });
  eq(pushed.forced, true);
  eq(await revParse(repo.bare, 'refs/heads/main'), await revParse(repo.work, 'HEAD'), 'token-authenticated force push reaches the rewritten local GitHub remote');
  ok(!JSON.stringify(pushed).includes(token), 'force push result never leaks the token');
  ok(!JSON.stringify(pushed).includes(base64Token), 'force push result never leaks the base64 token');
  const configText = fs.readFileSync(path.join(repo.work, '.git', 'config'), 'utf8');
  ok(!configText.includes(token), 'token is not written to repository config');
  ok(!configText.includes('AUTHORIZATION'), 'authorization header is not persisted in repository config');
  ok(!configText.includes('extraheader'), 'temporary extraheader config is not persisted');

  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ login: 'octo' }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000' },
    });
  };
  const service = createGitHubService({ fetchImpl, env: { GITHUB_TOKEN: token }, ghTokenProvider: async () => null });
  const tokenRemoteRepo = path.join(SANDBOX, 'token-remote');
  fs.mkdirSync(tokenRemoteRepo, { recursive: true });
  await gitOrThrow(tokenRemoteRepo, ['init', '-b', 'main']);
  await gitOrThrow(tokenRemoteRepo, ['remote', 'add', 'origin', 'https://github.com/octo/demo.git']);
  const resolved = await service.gitTokenForRepo(tokenRemoteRepo, 'origin');
  eq(resolved, token, 'GitHub service resolves the temporary Git token for a GitHub HTTPS remote');
  ok(calls.length >= 1, 'token resolution validates through the GitHub API');
  const callCount = calls.length;
  const localRepo = path.join(SANDBOX, 'flow');
  const localResolved = await service.gitTokenForRepo(path.join(localRepo, 'work'), 'origin');
  eq(localResolved, null, 'non-GitHub remote does not receive the GitHub token');
  eq(calls.length, callCount, 'non-GitHub remote token lookup never calls the GitHub API');
}

console.log('5 · HTTP route: W1 session token, explicit confirm/lease validation and async task');
{
  const repo = await setupDiverged('route');
  const remoteBefore = await revParse(repo.bare, 'refs/heads/main');
  const dataDir = path.join(SANDBOX, 'server-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const probe = net.createServer();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const env = { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '' };
  delete env.GITRAIL_GIT_BRIDGE_DIR; delete env.GITHUB_TOKEN; delete env.GH_TOKEN; delete env.GITHUB_OAUTH_CLIENT_ID;
  const child = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  let exited = false;
  child.stdout.on('data', (data) => { logs += String(data); });
  child.stderr.on('data', (data) => { logs += String(data); });
  child.once('exit', () => { exited = true; });
  const base = 'http://127.0.0.1:' + port;
  try {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (exited) throw new Error('Gitrail server exited early: ' + logs);
      try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
      await sleep(100);
      if (attempt === 199) throw new Error('Gitrail server did not become healthy: ' + logs);
    }
    const boot = await (await fetch(base + '/api/bootstrap')).json();
    ok(typeof boot.sessionToken === 'string' && boot.sessionToken.length >= 32, 'bootstrap exposes the W1 session token');
    const previewResponse = await fetch(base + '/api/sync/force-preview?path=' + encodeURIComponent(repo.work));
    eq(previewResponse.status, 200, 'force preview route returns 200');
    const preview = await previewResponse.json();
    eq(preview.lease.oid, remoteBefore);
    eq(preview.discarded.total, 1);
    ok(preview.leaseFlag.startsWith('--force-with-lease=refs/heads/main:'), 'preview exposes the explicit lease flag');

    const post = (body, token, extraHeaders = {}) => fetch(base + '/api/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-gitrail-token': token } : {}), ...extraHeaders },
      body: JSON.stringify(body),
    });
    const validBody = { path: repo.work, action: 'force-push', remoteName: 'origin', expectedOid: preview.lease.oid, confirm: true };
    let response = await post(validBody, null);
    eq(response.status, 403, 'missing W1 session token rejects force push before parsing body');
    eq((await response.json()).code, 'SESSION_TOKEN_INVALID');
    response = await post(validBody, boot.sessionToken + 'x');
    eq(response.status, 403, 'wrong W1 session token rejects force push');
    eq((await response.json()).code, 'SESSION_TOKEN_INVALID');
    response = await post({ ...validBody, confirm: false }, boot.sessionToken);
    eq(response.status, 400);
    eq((await response.json()).code, 'FORCE_PUSH_CONFIRM_REQUIRED', 'force push requires explicit confirmation on the server');
    response = await post({ ...validBody, confirm: undefined }, boot.sessionToken);
    eq((await response.json()).code, 'FORCE_PUSH_CONFIRM_REQUIRED', 'missing confirmation is rejected');
    response = await post({ ...validBody, expectedOid: 'HEAD' }, boot.sessionToken);
    eq(response.status, 400);
    eq((await response.json()).code, 'FORCE_PUSH_LEASE_REQUIRED', 'invalid lease value is rejected before starting a task');
    response = await post({ ...validBody, remoteName: '--force' }, boot.sessionToken);
    eq(response.status, 202, 'unknown remote is handled inside the task, not as a raw option');
    const badRemoteTask = await response.json();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const task = (await (await fetch(base + '/api/tasks/' + badRemoteTask.taskId)).json()).task;
      if (task.status !== 'running') { eq(task.status, 'failed'); eq(task.error.code, 'FORCE_PUSH_UPSTREAM_ONLY'); break; }
      await sleep(80);
    }
    eq(await revParse(repo.bare, 'refs/heads/main'), remoteBefore, 'rejected requests leave the remote untouched');

    const localHead = await revParse(repo.work, 'HEAD');
    response = await post({ ...validBody, expectedOid: localHead }, boot.sessionToken);
    eq(response.status, 202, 'stale lease task is accepted and validated asynchronously');
    let started = await response.json();
    let failedTask = null;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const task = (await (await fetch(base + '/api/tasks/' + started.taskId)).json()).task;
      if (task.status !== 'running') { failedTask = task; break; }
      await sleep(80);
    }
    ok(failedTask, 'stale task finished');
    eq(failedTask.status, 'failed');
    eq(failedTask.error.code, 'FORCE_PUSH_LEASE_STALE');
    eq(await revParse(repo.bare, 'refs/heads/main'), remoteBefore, 'stale async force push leaves remote untouched');

    response = await post(validBody, boot.sessionToken);
    eq(response.status, 202, 'confirmed force push starts a sync task');
    started = await response.json();
    eq(started.task.kind, 'sync');
    eq(started.task.action, 'force-push');
    ok(started.task.label.includes('安全强推'), 'task label identifies safe force push');
    let doneTask = null;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const task = (await (await fetch(base + '/api/tasks/' + started.taskId)).json()).task;
      if (task.status !== 'running') { doneTask = task; break; }
      await sleep(80);
    }
    ok(doneTask, 'force push task finished');
    eq(doneTask.status, 'succeeded', 'force push task succeeded');
    eq(doneTask.result.forced, true);
    eq(doneTask.result.lease.oid, preview.lease.oid);
    eq(doneTask.result.discarded.total, 1);
    eq(await revParse(repo.bare, 'refs/heads/main'), localHead, 'task force push updated the remote to local HEAD');

    const noUpstream = await setupDiverged('route-no-upstream');
    await gitOrThrow(noUpstream.work, ['branch', '--unset-upstream']);
    response = await fetch(base + '/api/sync/force-preview?path=' + encodeURIComponent(noUpstream.work));
    eq(response.status, 400, 'preview route rejects a branch without upstream');
    eq((await response.json()).code, 'NO_UPSTREAM');
  } finally {
    if (!exited) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill();
      });
    }
  }
}

console.log('FORCE_LEASE_TESTS_OK checks=' + checks);
