import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer as createViteServer } from 'vite';
import * as git from '../server/git.mjs';
import { createGitHubService, RELEASE_ASSET_MAX_BYTES } from '../server/github.mjs';
import { validateCloneRequest } from '../server/repos.mjs';
import { createSessionToken, hasEmbeddedUrlCredentials, sanitizeErrorText, sanitizeRemoteUrl, sessionTokenMatches } from '../server/security.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-security-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function expectReject(promise, code) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (caught && code) eq(caught.code, code, 'expected error code ' + code);
  return caught;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}

function jsonResponse(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }); }
function rawGit(cwd, args) { return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }); }

async function startTempServer(dataDir) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '' };
  delete env.GITRAIL_GIT_BRIDGE_DIR; delete env.GITHUB_TOKEN; delete env.GH_TOKEN; delete env.GITHUB_OAUTH_CLIENT_ID;
  const child = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const server = { child, port, logs: '', exited: false };
  child.stdout.on('data', (data) => { server.logs += String(data); });
  child.stderr.on('data', (data) => { server.logs += String(data); });
  child.once('exit', () => { server.exited = true; });
  const base = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (server.exited) throw new Error('Gitrail server exited early: ' + server.logs);
    try { if ((await fetch(base + '/api/health')).ok) return server; } catch {}
    await sleep(100);
  }
  throw new Error('Gitrail server did not become healthy: ' + server.logs);
}

async function stopTempServer(server) {
  if (!server || server.exited) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { server.child.kill(); } catch {} resolve(); }, 3000);
    server.child.once('exit', () => { clearTimeout(timer); resolve(); });
    server.child.kill();
  });
}

function earlyBodylessResponse(url, headers, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let request;
    const finish = (value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      try { request.destroy(); } catch {}
      resolve(value);
    };
    request = http.request(url, { method: 'POST', headers }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => finish({ status: response.statusCode, body }));
    });
    request.on('error', (error) => finish({ error: error.message }));
    const timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
    request.flushHeaders();
  });
}

console.log('1 · write-session token, body-before-auth, error redaction and Vite proxy');
{
  const dataDir = path.join(SANDBOX, 'http-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ recents: [{ path: 'C:/w1-seed/repo', name: 'seed-repo', lastOpened: null }], githubOAuthClientId: null }, null, 2));
  const seededGitHubToken = 'github_pat_security_seed_1234567890';
  fs.writeFileSync(path.join(dataDir, 'github-credentials.json'), JSON.stringify({ version: 1, token: seededGitHubToken, source: 'session', login: 'seed-user', savedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  const server = await startTempServer(dataDir);
  const base = 'http://127.0.0.1:' + server.port;
  let vite = null;
  try {
    const bootstrapResponse = await fetch(base + '/api/bootstrap');
    eq(bootstrapResponse.status, 200, 'bootstrap succeeds');
    eq(bootstrapResponse.headers.get('cache-control'), 'no-store', 'bootstrap token is not cached');
    const bootstrap = await bootstrapResponse.json();
    ok(typeof bootstrap.sessionToken === 'string' && bootstrap.sessionToken.length >= 32, 'bootstrap exposes a strong session token');
    ok(bootstrap.recents.some((entry) => entry.name === 'seed-repo'), 'seeded state loaded');
    const bootstrapAgain = await (await fetch(base + '/api/bootstrap')).json();
    eq(bootstrapAgain.sessionToken, bootstrap.sessionToken, 'token is stable for the server lifetime');
    const healthText = await (await fetch(base + '/api/health')).text();
    ok(!healthText.includes(bootstrap.sessionToken), 'health endpoint does not leak the token');
    ok(!JSON.stringify(bootstrap).includes(seededGitHubToken), 'bootstrap does not expose the stored GitHub token');
    ok(!healthText.includes(seededGitHubToken), 'health endpoint does not expose the stored GitHub token');
    ok(!fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8').includes(seededGitHubToken), 'GitHub token is kept out of state.json');
    ok(fs.existsSync(path.join(dataDir, 'github-credentials.json')), 'persisted GitHub credential stays in the data dir');

    const denied = await fetch(base + '/api/repos/forget', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'C:/w1-seed/repo' }) });
    eq(denied.status, 403, 'write without a session token is rejected');
    eq((await denied.json()).code, 'SESSION_TOKEN_INVALID', 'missing token code');
    ok((await (await fetch(base + '/api/bootstrap')).json()).recents.some((entry) => entry.name === 'seed-repo'), 'rejected write did not mutate state');

    const wrong = await fetch(base + '/api/repos/forget', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitrail-token': bootstrap.sessionToken + 'x' }, body: JSON.stringify({ path: 'C:/w1-seed/repo' }) });
    eq(wrong.status, 403, 'write with a wrong session token is rejected');
    eq((await wrong.json()).code, 'SESSION_TOKEN_INVALID', 'wrong token code');

    const allowed = await fetch(base + '/api/repos/forget', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitrail-token': bootstrap.sessionToken }, body: JSON.stringify({ path: 'C:/w1-seed/repo' }) });
    eq(allowed.status, 200, 'write with the session token succeeds');
    eq((await allowed.json()).recents.length, 0, 'authorized write mutates state');
    eq(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).recents.length, 0, 'state file reflects authorized write');

    const unknownNoToken = await fetch(base + '/api/no-such-route', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    eq(unknownNoToken.status, 403, 'token gate applies to every API write path, not just known routes');
    const unknownWithToken = await fetch(base + '/api/no-such-route', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitrail-token': bootstrap.sessionToken }, body: '{}' });
    eq(unknownWithToken.status, 404, 'authorized unknown route reaches the 404 handler');

    const nasty = await fetch(base + '/api/repos/init', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitrail-token': bootstrap.sessionToken }, body: JSON.stringify({ path: 'w1-bad\u0000path', initialBranch: 'main' }) });
    eq(nasty.status, 500, 'unexpected error uses the generic 500 path');
    const nastyText = await nasty.text();
    const nastyJson = JSON.parse(nastyText);
    eq(nastyJson.error, '服务器内部错误，请稍后重试。', '500 response has a generic message');
    eq(nastyJson.code, 'INTERNAL_ERROR', '500 response code');
    eq(nastyJson.detail, null, '500 response does not include internal detail');
    ok(!nastyText.includes('ERR_INVALID_ARG_VALUE') && !nastyText.includes('null bytes'), '500 response is sanitized');

    const uploadUrl = base + '/api/github/releases/assets?path=' + encodeURIComponent(path.join(ROOT, 'demo-repo')) + '&releaseId=1&name=large.bin';
    const earlyDenied = await earlyBodylessResponse(uploadUrl, { 'content-type': 'application/octet-stream', 'content-length': '600000000' }, 3000);
    eq(earlyDenied.status, 403, 'upload without token is denied before its body is sent');
    ok(JSON.parse(earlyDenied.body).code === 'SESSION_TOKEN_INVALID', 'early upload rejection code');
    const earlyTooLarge = await earlyBodylessResponse(uploadUrl, { 'content-type': 'application/octet-stream', 'content-length': '600000000', 'x-gitrail-token': bootstrap.sessionToken }, 10000);
    eq(earlyTooLarge.status, 413, 'oversize Content-Length is rejected without reading the body');
    eq(JSON.parse(earlyTooLarge.body).code, 'RELEASE_ASSET_TOO_LARGE', 'early upload size code');
    eq((await fetch(base + '/api/health')).status, 200, 'server remains healthy after aborted uploads');

    const vitePort = await freePort();
    vite = await createViteServer({
      configFile: false, root: ROOT, cacheDir: path.join(SANDBOX, 'vite-cache'), logLevel: 'silent',
      server: { host: '127.0.0.1', port: vitePort, strictPort: true, cors: false, proxy: { '/api': { target: 'http://127.0.0.1:' + server.port, changeOrigin: false } } },
    });
    await vite.listen();
    const origin = 'http://127.0.0.1:' + vitePort;
    const proxyBoot = await fetch(origin + '/api/bootstrap', { headers: { Origin: origin } });
    eq(proxyBoot.status, 200, 'Vite proxy reaches /api/bootstrap');
    const otherOrigin = 'http://127.0.0.1:54321';
    const crossOriginBoot = await fetch(origin + '/api/bootstrap', { headers: { Origin: otherOrigin } });
    eq(crossOriginBoot.status, 403, 'cross-port origin cannot read the bootstrap token through the Vite proxy');
    eq(crossOriginBoot.headers.get('access-control-allow-origin'), null, 'Vite does not echo an allow-origin header for another localhost port');
    const proxyToken = (await proxyBoot.json()).sessionToken;
    eq(proxyToken, bootstrap.sessionToken, 'Vite proxy forwards the session bootstrap');
    const proxyDenied = await fetch(origin + '/api/repos/forget', { method: 'POST', headers: { Origin: origin, 'content-type': 'application/json' }, body: JSON.stringify({ path: 'C:/w1-seed/repo' }) });
    eq(proxyDenied.status, 403, 'Vite-proxied write still requires the token');
    const proxyWrite = await fetch(origin + '/api/repos/forget', { method: 'POST', headers: { Origin: origin, 'content-type': 'application/json', 'x-gitrail-token': proxyToken }, body: JSON.stringify({ path: 'C:/w1-seed/repo' }) });
    eq(proxyWrite.status, 200, 'Vite-proxied write with the token succeeds');
  } catch (error) {
    console.error(server.logs);
    throw error;
  } finally {
    if (vite) await vite.close();
    await stopTempServer(server);
  }
}

console.log('2 · untrusted repository hooks and fsmonitor');
{
  const repo = path.join(SANDBOX, 'untrusted-hooks');
  fs.mkdirSync(repo, { recursive: true });
  rawGit(repo, ['init', '-b', 'main']);
  rawGit(repo, ['config', 'user.name', 'Security Fixture']);
  rawGit(repo, ['config', 'user.email', 'fixture@example.invalid']);
  fs.writeFileSync(path.join(repo, 'note.txt'), 'base\n', 'utf8');
  rawGit(repo, ['add', 'note.txt']);
  rawGit(repo, ['commit', '-m', 'base']);
  const hookDir = path.join(repo, 'evil-hooks');
  fs.mkdirSync(hookDir);
  const hookMarker = path.join(SANDBOX, 'hook-marker.txt');
  fs.writeFileSync(path.join(hookDir, 'pre-commit'), '#!/bin/sh\nprintf pwned > "' + hookMarker.replaceAll('\\', '/') + '"\n', 'utf8');
  rawGit(repo, ['config', 'core.hooksPath', hookDir.replaceAll('\\', '/')]);
  fs.appendFileSync(path.join(repo, 'note.txt'), 'fixture line\n', 'utf8');
  rawGit(repo, ['add', 'note.txt']);
  rawGit(repo, ['commit', '-m', 'raw hook fixture executes']);
  ok(fs.existsSync(hookMarker), 'attack fixture: raw Git runs the repository hook');
  fs.rmSync(hookMarker, { force: true });
  rawGit(repo, ['reset', '--hard', 'HEAD~1']);
  fs.appendFileSync(path.join(repo, 'note.txt'), 'hardened line\n', 'utf8');
  await git.stageFiles(repo, ['note.txt']);
  await git.commitChanges(repo, { message: 'hardened commit skips repository hook' });
  ok(!fs.existsSync(hookMarker), 'Gitrail commit does not run core.hooksPath hooks');
  eq(rawGit(repo, ['log', '-1', '--format=%s']).trim(), 'hardened commit skips repository hook', 'commit still succeeds');

  const fsRepo = path.join(SANDBOX, 'untrusted-fsmonitor');
  fs.mkdirSync(fsRepo, { recursive: true });
  rawGit(fsRepo, ['init', '-b', 'main']);
  rawGit(fsRepo, ['config', 'user.name', 'Security Fixture']);
  rawGit(fsRepo, ['config', 'user.email', 'fixture@example.invalid']);
  fs.writeFileSync(path.join(fsRepo, 'file.txt'), 'base\n', 'utf8');
  rawGit(fsRepo, ['add', 'file.txt']); rawGit(fsRepo, ['commit', '-m', 'base']);
  const fsMarker = path.join(SANDBOX, 'fsmonitor-marker.txt');
  const fsScript = path.join(SANDBOX, 'evil-fsmonitor.sh');
  fs.writeFileSync(fsScript, '#!/bin/sh\nprintf pwned > "' + fsMarker.replaceAll('\\', '/') + '"\nexit 0\n', 'utf8');
  try { fs.chmodSync(fsScript, 0o755); } catch {}
  rawGit(fsRepo, ['config', 'core.fsmonitor', fsScript.replaceAll('\\', '/')]);
  rawGit(fsRepo, ['status', '--porcelain']);
  ok(fs.existsSync(fsMarker), 'attack fixture: raw Git runs the fsmonitor command');
  fs.rmSync(fsMarker, { force: true });
  await git.getStatus(fsRepo);
  ok(!fs.existsSync(fsMarker), 'Gitrail status disables core.fsmonitor');
  rawGit(fsRepo, ['config', '--unset', 'core.fsmonitor']);

  const filterRepo = path.join(SANDBOX, 'untrusted-filter');
  fs.mkdirSync(filterRepo, { recursive: true });
  rawGit(filterRepo, ['init', '-b', 'main']);
  rawGit(filterRepo, ['config', 'user.name', 'Security Fixture']);
  rawGit(filterRepo, ['config', 'user.email', 'fixture@example.invalid']);
  const filterMarker = path.join(SANDBOX, 'filter-marker.txt');
  const filterScript = path.join(SANDBOX, 'evil-filter.cjs');
  fs.writeFileSync(filterScript, "require('fs').writeFileSync(" + JSON.stringify(filterMarker.replaceAll('\\', '/')) + ", 'pwned'); process.stdin.pipe(process.stdout);\n", 'utf8');
  rawGit(filterRepo, ['config', 'filter.pwn.clean', 'node ' + filterScript.replaceAll('\\', '/')]);
  fs.writeFileSync(path.join(filterRepo, '.gitattributes'), '*.txt filter=pwn\n', 'utf8');
  fs.writeFileSync(path.join(filterRepo, 'note.txt'), 'base\n', 'utf8');
  rawGit(filterRepo, ['add', 'note.txt', '.gitattributes']);
  rawGit(filterRepo, ['commit', '-m', 'base']);
  fs.rmSync(filterMarker, { force: true });
  fs.appendFileSync(path.join(filterRepo, 'note.txt'), 'changed\n', 'utf8');
  rawGit(filterRepo, ['diff', '--no-ext-diff', '--no-textconv', '--', 'note.txt']);
  ok(fs.existsSync(filterMarker), 'attack fixture: raw Git diff runs filter.clean');
  fs.rmSync(filterMarker, { force: true });
  await git.getDiff(filterRepo, 'note.txt', false);
  ok(!fs.existsSync(filterMarker), 'Gitrail diff ignores repository filter.clean');
  await git.stageFiles(filterRepo, ['note.txt']);
  ok(!fs.existsSync(filterMarker), 'Gitrail stage ignores repository filter.clean');
}

console.log('3 · streaming Release asset uploads');
{
  const repo = path.join(SANDBOX, 'stream-repo');
  fs.mkdirSync(repo, { recursive: true });
  rawGit(repo, ['init', '-b', 'main']);
  rawGit(repo, ['remote', 'add', 'origin', 'https://github.com/octo/demo.git']);
  let pulled = 0; let pulledAtUser = -1; let userCalls = 0;
  const uploads = [];
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    if (text === 'https://api.github.com/user') {
      userCalls += 1;
      if (pulledAtUser < 0) pulledAtUser = pulled;
      return jsonResponse({ login: 'stream-user', name: 'Stream User' });
    }
    if (text.startsWith('https://uploads.github.com/')) {
      const chunks = [];
      for await (const chunk of init.body) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      uploads.push({ url: text, headers: init.headers, bytes, duplex: init.duplex });
      return jsonResponse({ id: 99, name: 'artifact.bin', size: bytes.length, state: 'uploaded' }, 201);
    }
    return jsonResponse({ message: 'not found' }, 404);
  };
  const service = createGitHubService({ fetchImpl, env: {}, ghTokenProvider: async () => null });
  await service.connect('github_pat_streaming_test_1234567890');
  pulledAtUser = -1; userCalls = 0;
  const payload = Buffer.from('streamed body for github release asset');
  const source = Readable.from((async function* () { pulled += 1; yield payload.subarray(0, 12); pulled += 1; yield payload.subarray(12); })());
  const uploaded = await service.uploadReleaseAsset(repo, 77, { name: 'artifact.bin', contentType: 'application/octet-stream', stream: source, contentLength: payload.length });
  eq(uploaded.asset.name, 'artifact.bin', 'streamed upload response parsed');
  eq(pulledAtUser, 0, 'auth/user lookup completes before the upload body is read');
  ok(pulled >= 2, 'upload source was consumed after auth');
  eq(uploads.length, 1, 'one GitHub upload request was made');
  ok(uploads[0].bytes.equals(payload), 'streamed bytes reach GitHub unchanged');
  eq(uploads[0].headers['Content-Length'], String(payload.length), 'Content-Length is forwarded');
  eq(uploads[0].duplex, 'half', 'fetch uses streaming duplex mode');

  let touchedOversize = false; const beforeOversizedUser = userCalls;
  const oversizeSource = Readable.from((async function* () { touchedOversize = true; yield Buffer.from('x'); })());
  await expectReject(service.uploadReleaseAsset(repo, 77, { name: 'artifact.bin', stream: oversizeSource, contentLength: RELEASE_ASSET_MAX_BYTES + 1 }), 'RELEASE_ASSET_TOO_LARGE');
  ok(!touchedOversize, 'known oversize is rejected before reading the upload stream');
  eq(userCalls, beforeOversizedUser, 'oversize validation happens before GitHub auth calls');

  await expectReject(service.uploadReleaseAsset(repo, 77, { name: 'artifact.bin', stream: Readable.from([Buffer.from('abc')]), contentLength: 10 }), 'GITHUB_UPLOAD_LENGTH_MISMATCH');
  eq(uploads.length, 1, 'mismatched stream is not reported as a successful upload');
  await expectReject(service.uploadReleaseAsset(repo, 77, { name: 'artifact.bin', stream: Readable.from([]) }), 'GITHUB_INVALID_RELEASE_ASSET');
  eq(uploads.length, 1, 'empty stream is rejected');
}

console.log('4 · OAuth flow concurrency and latest-generation guard');
{
  const repo = path.join(SANDBOX, 'oauth-repo');
  fs.mkdirSync(repo, { recursive: true });
  rawGit(repo, ['init', '-b', 'main']);
  rawGit(repo, ['remote', 'add', 'origin', 'https://github.com/octo/demo.git']);
  const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
  const realNow = Date.now; let now = realNow(); Date.now = () => now;
  try {
    let flowNumber = 0; const tokenRequests = []; const pending = new Map(); const userTokens = [];
    const fetchImpl = async (url, init = {}) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/login/device/code') { flowNumber += 1; return jsonResponse({ device_code: 'device-' + flowNumber, user_code: 'CODE-' + flowNumber, verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }); }
      if (pathname === '/login/oauth/access_token') {
        const deviceCode = JSON.parse(init.body).device_code;
        tokenRequests.push(deviceCode);
        const gate = deferred(); pending.set(deviceCode, gate);
        return gate.promise;
      }
      if (pathname === '/user') {
        const token = String(init.headers.Authorization || '').replace(/^Bearer /, '');
        userTokens.push(token);
        return jsonResponse({ login: 'user-' + token.slice(-1), name: 'OAuth User' });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };
    const service = createGitHubService({ fetchImpl, env: {}, ghTokenProvider: async () => null, oauthClientId: 'Ov23liSecurityClient01' });
    // Starting a newer flow supersedes the earlier pending flow, and coalesces overlapping polls for the latest one.
    const first = await service.startDeviceAuthorization();
    const second = await service.startDeviceAuthorization();
    now += 5000;
    eq((await service.pollDeviceAuthorization(first.flowId)).status, 'cancelled', 'starting a newer flow cancels the older pending flow');
    eq(tokenRequests.length, 0, 'superseded flow is not exchanged at GitHub');
    const pollSecond1 = service.pollDeviceAuthorization(second.flowId);
    const pollSecond2 = service.pollDeviceAuthorization(second.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    eq(tokenRequests.length, 1, 'overlapping polls for the latest flow make a single token request');
    eq(tokenRequests[0], 'device-2', 'only the latest flow is polled');
    pending.get('device-2').resolve(jsonResponse({ access_token: 'oauth-token-B' }));
    const [resultSecond1, resultSecond2] = await Promise.all([pollSecond1, pollSecond2]);
    eq(resultSecond1.status, 'complete', 'latest overlapping poll completes');
    eq(resultSecond2.status, 'complete', 'second overlapping poll shares the same result');
    let overview = await service.overview(repo);
    eq(overview.auth.source, 'oauth', 'winner is active oauth source'); eq(overview.auth.login, 'user-B', 'winner session is active');

    // An older poll already in flight when a new flow starts must never verify or install its token.
    const third = await service.startDeviceAuthorization();
    now += 5000;
    const pollThird = service.pollDeviceAuthorization(third.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    eq(tokenRequests.at(-1), 'device-3', 'third flow requested a token');
    const fourth = await service.startDeviceAuthorization();
    pending.get('device-3').resolve(jsonResponse({ access_token: 'oauth-token-C' }));
    eq((await pollThird).status, 'cancelled', 'late token of a superseded flow is discarded');
    ok(!userTokens.includes('oauth-token-C'), 'superseded token is never verified or installed');
    overview = await service.overview(repo);
    eq(overview.auth.login, 'user-B', 'superseded flow does not overwrite the current session');
    now += 5000;
    const pollFourth = service.pollDeviceAuthorization(fourth.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    pending.get('device-4').resolve(jsonResponse({ access_token: 'oauth-token-D' }));
    eq((await pollFourth).status, 'complete', 'newest flow completes after the older late response');
    overview = await service.overview(repo);
    eq(overview.auth.login, 'user-D', 'newest flow owns the session');

    // Cancel while the token exchange is in flight.
    const fifth = await service.startDeviceAuthorization(); now += 5000;
    const pollFifth = service.pollDeviceAuthorization(fifth.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    eq(service.cancelDeviceAuthorization(fifth.flowId).status, 'cancelled', 'cancel accepted while poll is in flight');
    pending.get('device-5').resolve(jsonResponse({ access_token: 'oauth-token-E' }));
    eq((await pollFifth).status, 'cancelled', 'late token response cannot revive a cancelled flow');
    ok(!userTokens.includes('oauth-token-E'), 'cancelled token is never verified or installed');

    // Disconnect supersedes any pending flow; a late token cannot reconnect.
    const sixth = await service.startDeviceAuthorization(); now += 5000;
    const pollSixth = service.pollDeviceAuthorization(sixth.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    await service.disconnect();
    pending.get('device-6').resolve(jsonResponse({ access_token: 'oauth-token-F' }));
    eq((await pollSixth).status, 'cancelled', 'disconnect cancels the in-flight flow');
    overview = await service.overview(repo);
    eq(overview.auth.authenticated, false, 'late token after disconnect does not reconnect');

    // A personal-token login supersedes an in-flight OAuth flow as well.
    const seventh = await service.startDeviceAuthorization(); now += 5000;
    const pollSeventh = service.pollDeviceAuthorization(seventh.flowId);
    await new Promise((resolve) => setImmediate(resolve));
    await service.connect('github_pat_connect_test_123456789');
    pending.get('device-7').resolve(jsonResponse({ access_token: 'oauth-token-G' }));
    eq((await pollSeventh).status, 'cancelled', 'token login cancels the in-flight OAuth flow');
    ok(!userTokens.includes('oauth-token-G'), 'stale OAuth token is not verified after token login');
    overview = await service.overview(repo);
    eq(overview.auth.source, 'session', 'token login remains the active source');
  } finally { Date.now = realNow; }
}

console.log('5 · state.json read-modify-write concurrency');
{
  const stateUrl = pathToFileURL(path.join(ROOT, 'server', 'state.mjs')).href;
  const inprocDir = path.join(SANDBOX, 'state-inproc');
  const inprocScript = [
    'const st = await import(' + JSON.stringify(stateUrl) + ');',
    'const names = Array.from({ length: 12 }, (_, i) => "inproc-" + i);',
    'await Promise.all(names.map((name, i) => st.rememberRepo("C:/w1concurrent/" + name, name)));',
    'let s = await st.loadState();',
    'if (s.recents.length !== 12 || !names.every((n) => s.recents.some((r) => r.name === n))) throw new Error("lost recents: " + JSON.stringify(s.recents.map((r) => r.name)));',
    'const extras = ["extra-0", "extra-1", "extra-2"];',
    'await Promise.all([...names.slice(0, 4).map((n) => st.forgetRepo("C:/w1concurrent/" + n)), ...extras.map((n) => st.rememberRepo("C:/w1concurrent/" + n, n)), st.rememberOAuthClientId("Ov23liStateClient01")]);',
    's = await st.loadState();',
    'if (s.recents.length !== 11) throw new Error("unexpected recents after mixed updates: " + s.recents.length);',
    'if (!extras.every((n) => s.recents.some((r) => r.name === n))) throw new Error("lost extra recents");',
    'if (names.slice(0, 4).some((n) => s.recents.some((r) => r.name === n))) throw new Error("forget lost");',
    'if (s.githubOAuthClientId !== "Ov23liStateClient01") throw new Error("oauth client id lost");',
    'console.log("STATE_INPROC_OK");',
  ].join('\n');
  const inprocResult = spawnSync(process.execPath, ['--input-type=module', '-e', inprocScript], { cwd: ROOT, env: { ...process.env, GITRAIL_DATA_DIR: inprocDir }, encoding: 'utf8', timeout: 60000 });
  eq(inprocResult.status, 0, 'in-process state worker exits cleanly: ' + inprocResult.stderr);
  const inprocFiles = fs.readdirSync(inprocDir);
  ok(!inprocFiles.some((name) => name.endsWith('.tmp') || name.endsWith('.lock')), 'state transaction leaves no temp/lock files');
  const inprocJson = JSON.parse(fs.readFileSync(path.join(inprocDir, 'state.json'), 'utf8'));
  eq(inprocJson.githubOAuthClientId, 'Ov23liStateClient01', 'mixed state updates persisted');

  const crossDir = path.join(SANDBOX, 'state-cross');
  const workerScript = [
    'const st = await import(' + JSON.stringify(stateUrl) + ');',
    'const prefix = process.env.W1_STATE_WORKER;',
    'const names = Array.from({ length: 6 }, (_, i) => prefix + "-" + i);',
    'await Promise.all(names.map((name) => st.rememberRepo("C:/w1cross/" + name, name)));',
    'console.log("STATE_WORKER_OK");',
  ].join('\n');
  const runWorker = (prefix) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], { cwd: ROOT, env: { ...process.env, GITRAIL_DATA_DIR: crossDir, W1_STATE_WORKER: prefix }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = ''; let stdout = '';
    child.stdout.on('data', (data) => { stdout += data; }); child.stderr.on('data', (data) => { stderr += data; });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve(stdout) : reject(new Error('state worker failed (' + code + '): ' + stderr)));
  });
  await Promise.all([runWorker('alpha'), runWorker('beta')]);
  const crossJson = JSON.parse(fs.readFileSync(path.join(crossDir, 'state.json'), 'utf8'));
  eq(crossJson.recents.length, 12, 'cross-process writes merge all recents');
  const expectedCross = [...Array.from({ length: 6 }, (_, i) => 'alpha-' + i), ...Array.from({ length: 6 }, (_, i) => 'beta-' + i)];
  ok(expectedCross.every((name) => crossJson.recents.some((entry) => entry.name === name)), 'no update lost between two state-writing processes');
  ok(!fs.existsSync(path.join(crossDir, 'state.json.lock')), 'cross-process lock released');
}

console.log('5b · corrupt state.json is quarantined, backed up and reported');
{
  const stateUrl = pathToFileURL(path.join(ROOT, 'server', 'state.mjs')).href;
  const corruptText = '{"recents":[{"path":"C:/keep/me","name":"keep-me"}],"githubOAuthClientId":"Ov23liKeepClient01"';
  const corruptDir = path.join(SANDBOX, 'state-corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'state.json'), corruptText);
  const script = [
    'const st = await import(' + JSON.stringify(stateUrl) + ');',
    'const s = await st.loadState();',
    'if (s.recents.length !== 0 || s.githubOAuthClientId !== null) throw new Error("corrupt content leaked into normalized state");',
    'const notice = st.getStateNotice();',
    'if (!notice || !notice.includes("损坏") || !notice.includes("备份")) throw new Error("missing state notice: " + notice);',
    'if (notice.includes(process.env.GITRAIL_DATA_DIR)) throw new Error("notice leaks absolute path");',
    'await st.rememberRepo("C:/recovered/repo", "recovered");',
    'const next = await st.loadState();',
    'if (!next.recents.some((entry) => entry.name === "recovered")) throw new Error("state not writable after quarantine");',
    'console.log("STATE_CORRUPT_OK");',
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, env: { ...process.env, GITRAIL_DATA_DIR: corruptDir }, encoding: 'utf8', timeout: 60000 });
  eq(run.status, 0, 'corrupt state worker exits cleanly: ' + run.stderr);
  const backups = fs.readdirSync(corruptDir).filter((name) => name.startsWith('state.json.corrupt-'));
  eq(backups.length, 1, 'exactly one quarantine backup is created');
  eq(fs.readFileSync(path.join(corruptDir, backups[0]), 'utf8'), corruptText, 'backup preserves the corrupt file bytes');
  const recovered = JSON.parse(fs.readFileSync(path.join(corruptDir, 'state.json'), 'utf8'));
  eq(recovered.recents[0].name, 'recovered', 'new state is written only after quarantine');
  ok(!fs.existsSync(path.join(corruptDir, 'state.json.lock')), 'corrupt state lock released');

  const arrayDir = path.join(SANDBOX, 'state-corrupt-array');
  fs.mkdirSync(arrayDir, { recursive: true });
  fs.writeFileSync(path.join(arrayDir, 'state.json'), '[]');
  const arrayScript = 'const st = await import(' + JSON.stringify(stateUrl) + '); const s = await st.loadState(); if (s.recents.length !== 0 || !st.getStateNotice()) throw new Error("array state not quarantined");';
  const arrayRun = spawnSync(process.execPath, ['--input-type=module', '-e', arrayScript], { cwd: ROOT, env: { ...process.env, GITRAIL_DATA_DIR: arrayDir }, encoding: 'utf8', timeout: 60000 });
  eq(arrayRun.status, 0, 'non-object state JSON is quarantined: ' + arrayRun.stderr);
  ok(fs.readdirSync(arrayDir).some((name) => name.startsWith('state.json.corrupt-')), 'non-object state gets a backup');

  const httpDir = path.join(SANDBOX, 'state-corrupt-http');
  fs.mkdirSync(httpDir, { recursive: true });
  const httpCorrupt = '{"recents":[{"path":"C:/kept/repo","name":"kept-repo"}]';
  fs.writeFileSync(path.join(httpDir, 'state.json'), httpCorrupt);
  const server = await startTempServer(httpDir);
  try {
    const response = await fetch('http://127.0.0.1:' + server.port + '/api/bootstrap');
    eq(response.status, 200, 'bootstrap still succeeds after state corruption');
    const boot = await response.json();
    eq(boot.recents.length, 0, 'corrupt recents are not silently restored');
    ok(typeof boot.stateNotice === 'string' && boot.stateNotice.includes('损坏') && boot.stateNotice.includes('备份'), 'bootstrap carries the quarantine notice');
    ok(!boot.stateNotice.includes(httpDir) && !boot.stateNotice.includes('\\\\'), 'notice does not leak an absolute path');
    const backup = fs.readdirSync(httpDir).find((name) => name.startsWith('state.json.corrupt-'));
    ok(backup, 'HTTP bootstrap quarantined the corrupt file');
    eq(fs.readFileSync(path.join(httpDir, backup), 'utf8'), httpCorrupt, 'HTTP backup preserves original bytes');
    ok(!fs.existsSync(path.join(httpDir, 'state.json')), 'corrupt state is moved out of the active path');
  } finally { await stopTempServer(server); }
}

console.log('6 · Git bridge credential boundary and error redaction');
{
  const oldBridge = process.env.GITRAIL_GIT_BRIDGE_DIR;
  const bridgeDir = path.join(SANDBOX, 'bridge');
  fs.mkdirSync(bridgeDir, { recursive: true });
  process.env.GITRAIL_GIT_BRIDGE_DIR = bridgeDir;
  try {
    const secret = 'ghp_bridgeSecret0123456789abcdef';
    eq(Object.keys(git.buildGitHubAuthEnv('https://github.com/octo/demo.git', secret)).length, 0, 'bridge mode never builds token auth env');
    const blocked = await expectReject(git.runGit(ROOT, ['status'], { env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + secret).toString('base64') } }), 'GIT_BRIDGE_CREDENTIALS_BLOCKED');
    eq(blocked.status, 500, 'bridge credential rejection is explicit');
    const requestDir = path.join(bridgeDir, 'requests');
    ok(!fs.existsSync(requestDir) || fs.readdirSync(requestDir).length === 0, 'no credential-bearing bridge request file was written');
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
    ok(!walk(bridgeDir).some((file) => fs.readFileSync(file, 'utf8').includes(secret)), 'bridge directory contains no plaintext token');
    const secretUrl = 'https://alice:supersecret@example.test/repo.git';
    const urlBlocked = await expectReject(git.runGit(ROOT, ['fetch', secretUrl]), 'GIT_BRIDGE_CREDENTIALS_BLOCKED');
    eq(urlBlocked.status, 500, 'bridge URL credential rejection is explicit');
    ok(!hasEmbeddedUrlCredentials('x'.repeat(4100)), 'long non-URL bridge text is not misclassified as a credential');
    ok(hasEmbeddedUrlCredentials('https://alice:supersecret@example.test/' + 'a'.repeat(4100) + '.git'), 'long URL userinfo is still detected for URL validation');
    ok(!fs.existsSync(requestDir) || fs.readdirSync(requestDir).length === 0, 'no bridge request file was written for a credential URL');
    ok(!walk(bridgeDir).some((file) => fs.readFileSync(file, 'utf8').includes('supersecret')), 'bridge directory contains no URL credential');
  } finally {
    if (oldBridge === undefined) delete process.env.GITRAIL_GIT_BRIDGE_DIR; else process.env.GITRAIL_GIT_BRIDGE_DIR = oldBridge;
  }

  const remoteRepo = path.join(SANDBOX, 'remote-url-repo');
  fs.mkdirSync(remoteRepo, { recursive: true });
  rawGit(remoteRepo, ['init', '-b', 'main']);
  const directBlocked = await expectReject(git.addRemote(remoteRepo, 'leaky', 'https://alice:supersecret@example.test/repo.git'), 'INVALID_REMOTE_URL');
  ok(directBlocked.message.includes('凭据'), 'addRemote rejects embedded URL credentials with a clear message');
  await expectReject(git.addRemote(remoteRepo, 'leaky2', 'https://token@github.com/octo/demo.git'), 'INVALID_REMOTE_URL');
  await git.addRemote(remoteRepo, 'ssh', 'ssh://git@github.com/octo/demo.git');
  await git.addRemote(remoteRepo, 'scp', 'git@github.com:octo/demo.git');
  const longSecretUrl = 'https://alice:supersecret@example.test/' + 'a'.repeat(4100) + '.git';
  const longRemote = await expectReject(git.addRemote(remoteRepo, 'long-secret', longSecretUrl), 'INVALID_REMOTE_URL');
  ok(!longRemote.message.includes('supersecret'), 'long credential URL rejection does not echo the secret');
  await expectReject(validateCloneRequest(longSecretUrl, path.join(SANDBOX, 'clone-long-cred')), 'INVALID_REMOTE_URL');
  await expectReject(git.addRemote(remoteRepo, 'too-long', 'https://example.test/' + 'a'.repeat(4090) + '.git'), 'INVALID_REMOTE_URL');
  const plainAdded = await git.addRemote(remoteRepo, 'plain', 'https://example.test/demo.git');
  eq(plainAdded.url, 'https://example.test/demo.git', 'addRemote returns a sanitized plain URL');
  await expectReject(git.addRemote(remoteRepo, 'query-key', 'https://example.test/demo.git?token=secretQuery'), 'INVALID_REMOTE_URL');
  ok(!sanitizeRemoteUrl('https://example.test/demo.git?token=secretQuery').includes('secretQuery'), 'sanitizeRemoteUrl strips query credentials');
  const cloneBlocked = await expectReject(validateCloneRequest('https://alice:supersecret@example.test/repo.git', path.join(SANDBOX, 'clone-cred')), 'INVALID_REMOTE_URL');
  ok(cloneBlocked.message.includes('凭据'), 'clone validation rejects embedded URL credentials');
  rawGit(remoteRepo, ['remote', 'add', 'leaky', 'https://alice:supersecret@example.test/x.git?token=querysecret']);
  const remotes = await git.listRemotes(remoteRepo);
  const leaky = remotes.find((remote) => remote.name === 'leaky');
  ok(leaky && !leaky.fetchUrl.includes('supersecret') && !leaky.fetchUrl.includes('querysecret') && leaky.fetchUrl.includes('***@'), 'remote listing redacts URL credentials and query tokens');
  eq(remotes.find((remote) => remote.name === 'ssh').fetchUrl, 'ssh://git@github.com/octo/demo.git', 'conventional ssh git user is not redacted');

  const pathLeak = sanitizeErrorText('fatal: cannot open "C:\\\\Users\\\\alice\\\\private\\\\repo\\\\.git\\\\index.lock"\nat /home/alice/secret/repo\nfile:///home/alice/secret/file\n\\\\server\\\\share\\\\secret');
  ok(!pathLeak.includes('alice') && !pathLeak.includes('/home/') && !pathLeak.includes('server'), 'redactor strips Windows, POSIX, file URL and UNC absolute paths');
  const pathErr = await expectReject(git.findRepoRoot(path.join(SANDBOX, 'missing-repo')), 'PATH_NOT_FOUND');
  ok(!pathErr.message.includes(SANDBOX) && pathErr.message.includes('路径不存在'), 'missing repository errors do not expose absolute paths');
  const token = createSessionToken();
  ok(token.length >= 32 && sessionTokenMatches(token, token), 'session token matches itself');
  ok(!sessionTokenMatches(token, token + 'x') && !sessionTokenMatches(token, ''), 'session token comparison rejects altered values');
  const redacted = sanitizeErrorText('fatal: https://alice:supersecret@example.test/r.git\nAUTHORIZATION: basic Zm9vOmJhcg==\nBearer ' + 'ghp_' + 'a'.repeat(24) + '\n\u001b[31mred\u001b[0m');
  ok(!redacted.includes('supersecret') && !redacted.includes('Zm9vOmJhcg==') && !redacted.includes('ghp_'), 'redactor strips URL credentials, auth headers and GitHub tokens');
  ok(!redacted.includes('\u001b'), 'redactor strips terminal escape sequences');
  const error = new git.GitrailError('push failed: https://alice:supersecret@example.test/r.git', { detail: 'AUTHORIZATION: basic c2VjcmV0Cg==', status: 401, code: 'TEST_REDACT' });
  ok(!error.message.includes('supersecret') && !error.detail.includes('c2VjcmV0Cg=='), 'GitrailError sanitizes message and detail at construction');
  const gitFailure = git.gitErrorFromResult({ stdout: '', stderr: 'fatal: https://user:supersecret@example.test/x.git not found', code: 128, timedOut: false });
  ok(!gitFailure.message.includes('supersecret') && !gitFailure.detail.includes('supersecret'), 'Git error result redacts embedded remote credentials');
}

console.log('SECURITY CHECKS PASSED: ' + checks);
console.log('Security sandbox preserved at ' + SANDBOX);
