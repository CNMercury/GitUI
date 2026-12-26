import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn as spawnChild, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getRepoInfo, computeRepoCapabilities, getGitDir, syncRemote } from '../server/git.mjs';
import { addRemote } from '../server/git.mjs';
import { TaskManager, snapshotGitArtifacts, cleanupGitArtifacts } from '../server/tasks.mjs';
import { createRepoWatcher, isRelevantWatchPath } from '../server/watcher.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = path.join(ROOT, 'demo-repo');
const ORIGIN = path.join(ROOT, 'demo-origin.git');
const SANDBOX = path.join(ROOT, '.w6-sandbox');
const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
async function waitUntil(predicate, timeout = 8000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(50); }
  throw new Error('waitUntil timeout: ' + label);
}
function fresh(name) {
  const dest = path.join(SANDBOX, name);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(DEMO, dest, { recursive: true });
  return dest;
}

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });

console.log('1 · unified repo capability model');
{
  const base = {
    writable: true, empty: false, branch: 'main', detached: false,
    upstream: 'origin/main', upstreamGone: false, ahead: 0, behind: 0,
    counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0 },
    user: { name: 'Test', email: 'test@example.invalid' }, operation: null,
    remoteCount: 1, hasOrigin: true,
  };
  let caps = computeRepoCapabilities(base);
  eq(caps.commit.enabled, false, 'commit needs staged files'); ok(caps.commit.reason.includes('暂存'), 'commit reason mentions staging');
  eq(caps.pull.enabled, true, 'pull is allowed when only behind/equal');
  eq(caps.push.enabled, true, 'push is allowed when up to date');
  eq(caps.stash.enabled, false, 'stash needs changes');
  eq(caps.amend.enabled, true, 'amend is possible when HEAD exists and identity is configured');
  eq(caps.merge.enabled, true, 'merge allowed when idle');

  caps = computeRepoCapabilities({ ...base, counts: { ...base.counts, staged: 1, changed: 1 } });
  eq(caps.commit.enabled, true, 'commit enabled with staged files and identity');
  eq(caps.stash.enabled, true, 'stash enabled with changes');

  caps = computeRepoCapabilities({ ...base, counts: { ...base.counts, staged: 1, changed: 1 }, user: { name: '', email: '' } });
  eq(caps.commit.enabled, false, 'commit disabled without git identity');
  ok(caps.commit.reason.includes('用户名'), 'missing identity has a clear reason');

  caps = computeRepoCapabilities({ ...base, counts: { ...base.counts, staged: 1, changed: 1 }, writable: false });
  eq(caps.write.enabled, false, 'readonly blocks writes');
  eq(caps.commit.enabled, false, 'readonly blocks commit');
  eq(caps.fetch.enabled, false, 'readonly blocks fetch');
  eq(caps.pull.enabled, false, 'readonly blocks pull');
  eq(caps.push.enabled, false, 'readonly blocks push');
  ok(caps.write.reason.includes('只读'), 'readonly reason is actionable');

  caps = computeRepoCapabilities({ ...base, ahead: 2, behind: 1 });
  eq(caps.pull.enabled, false, 'diverged branch cannot fast-forward pull');
  ok(caps.pull.reason.includes('分叉'), 'diverged pull reason explains the conflict');
  eq(caps.push.enabled, false, 'behind branch cannot be pushed safely');

  caps = computeRepoCapabilities({ ...base, behind: 2 });
  eq(caps.pull.enabled, true, 'behind-only branch can be pulled');
  eq(caps.push.enabled, false, 'behind branch push is blocked');

  caps = computeRepoCapabilities({ ...base, upstream: null, upstreamGone: false });
  eq(caps.pull.enabled, false, 'pull without upstream is blocked');
  caps = computeRepoCapabilities({ ...base, upstreamGone: true });
  eq(caps.pull.enabled, false, 'gone upstream blocks pull');

  caps = computeRepoCapabilities({ ...base, empty: true, branch: 'main', upstream: null });
  eq(caps.createBranch.enabled, false, 'empty repo cannot create a branch');
  eq(caps.push.enabled, false, 'empty repo cannot push');

  caps = computeRepoCapabilities({ ...base, operation: { type: 'merge', label: '合并进行中' } });
  eq(caps.merge.enabled, false, 'merge blocked during an operation');
  eq(caps.rebase.enabled, false, 'rebase blocked during an operation');
  eq(caps.continueOperation.enabled, true, 'continue available during merge');
  eq(caps.skipOperation.enabled, false, 'merge has no skip step');
  eq(caps.abortOperation.enabled, true, 'merge can be aborted');

  const info = await getRepoInfo(DEMO);
  ok(info.capabilities && typeof info.capabilities.pull === 'object', 'getRepoInfo exposes capabilities');
  eq(info.capabilities.push.enabled, false, 'demo repo behind 1 cannot push');
  ok(info.capabilities.push.reason.includes('拉取'), 'demo push reason says to pull first');
  eq(info.capabilities.pull.enabled, true, 'demo repo can fast-forward pull');
  eq(info.capabilities.commit.enabled, true, 'demo repo has staged change + identity');
  eq(info.capabilities.merge.enabled, true, 'demo repo can merge');
}

console.log('2 · repo watcher debounce and filtering');
{
  const dir = path.join(SANDBOX, 'watch-repo');
  fs.mkdirSync(path.join(dir, '.git', 'objects', 'pack'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.gitrail'), { recursive: true });
  ok(isRelevantWatchPath('.git/index.lock') === false, 'lock churn is ignored');
  ok(isRelevantWatchPath('.git/objects/ab/cdef') === false, 'object churn is ignored');
  ok(isRelevantWatchPath('.git/.gitrail-write-probe-1') === false, 'write probe is ignored');
  ok(isRelevantWatchPath('src/app.ts') === true, 'worktree changes are relevant');
  ok(isRelevantWatchPath('.git/HEAD') === true, 'HEAD changes are relevant');
  const watcher = createRepoWatcher({ debounceMs: 120 });
  const events = [];
  const unsubscribe = watcher.subscribe(dir, (payload) => events.push(payload));
  try {
    await sleep(180);
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), 'lock');
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'tmp_obj_x'), 'temp');
    await sleep(250);
    eq(events.length, 0, 'ignored paths do not emit change events');
    fs.writeFileSync(path.join(dir, 'note-1.txt'), 'one');
    fs.writeFileSync(path.join(dir, 'note-2.txt'), 'two');
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await waitUntil(() => events.length >= 1, 3000, 'first watcher event');
    await sleep(240);
    eq(events.length, 1, 'burst of writes is debounced into one event');
    eq(events[0].revision, 1, 'first event has revision 1');
    ok(events[0].paths.some((name) => name.includes('note')), 'event carries changed path hints');
    fs.writeFileSync(path.join(dir, 'note-3.txt'), 'three');
    await waitUntil(() => events.length >= 2, 3000, 'second watcher event');
    eq(events[1].revision, 2, 'revision increments after each debounced batch');
  } finally { unsubscribe(); watcher.closeAll(); }
  await sleep(200);
  fs.writeFileSync(path.join(dir, 'after-unsubscribe.txt'), 'no listener');
  await sleep(200);
  eq(events.length, 2, 'no events after unsubscribe');
}

console.log('3 · cancellable task: process tree, lock and temp cleanup');
async function processNamesMatching(marker) {
  if (process.platform !== 'win32') return [];
  const command = "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'git*' -and $_.CommandLine -like '*" + marker + "*' } | ForEach-Object { $_.ProcessId }";
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 20000 });
  return stdout.split(/\s+/).filter(Boolean).map(Number);
}
{
  const marker = 'w6proc' + Date.now().toString(36);
  let hits = 0; let hitResolve; let hitPromise = new Promise((resolve) => { hitResolve = resolve; });
  const sockets = new Set();
  const hang = http.createServer((req) => {
    hits += 1; sockets.add(req.socket); req.socket.once('close', () => sockets.delete(req.socket));
    if (hitResolve) { hitResolve(); hitResolve = null; }
  });
  await new Promise((resolve) => hang.listen(0, '127.0.0.1', resolve));
  const port = hang.address().port;
  const repo = fresh('task-hang');
  await addRemote(repo, marker, 'http://127.0.0.1:' + port + '/' + marker + '.git');
  const gitDir = await getGitDir(repo);
  fs.writeFileSync(path.join(gitDir, 'w6-keep.lock'), 'pre-existing');
  const manager = new TaskManager();
  const created = manager.start({
    kind: 'sync', action: 'fetch', repo, label: 'hang fetch',
    run: (context) => {
      const artifactsPromise = snapshotGitArtifacts(gitDir);
      return artifactsPromise.then(async (artifacts) => {
        try { return await syncRemote(repo, 'fetch', marker, { signal: context.signal }); }
        finally { await cleanupGitArtifacts(gitDir, artifacts); }
      });
    },
  });
  eq(created.status, 'running', 'task starts running with an id');
  ok(created.id.startsWith('tsk_'), 'task id is present');
  await Promise.race([hitPromise, sleep(15000).then(() => { throw new Error('hang remote never hit'); })]);
  ok(hits > 0, 'fetch reached hanging remote');
  if (process.platform === 'win32') {
    await waitUntil(async () => (await processNamesMatching(marker)).length > 0, 8000, 'git descendant processes exist before cancel');
  }
  // Simulate files a killed git process typically leaves behind after snapshot.
  fs.writeFileSync(path.join(gitDir, 'w6-new.lock'), 'stale lock');
  fs.writeFileSync(path.join(gitDir, 'objects', 'tmp_obj_w6'), 'stale object temp');
  fs.writeFileSync(path.join(gitDir, 'objects', 'pack', 'tmp_pack_w6'), 'stale pack temp');
  const settled = await manager.cancel(created.id);
  eq(settled.status, 'cancelled', 'cancel settles as cancelled');
  eq(settled.cancelRequested, true, 'cancelRequested flag is kept');
  eq(fs.existsSync(path.join(gitDir, 'w6-new.lock')), false, 'newly appeared lock file is removed after cancel');
  eq(fs.existsSync(path.join(gitDir, 'objects', 'tmp_obj_w6')), false, 'new temporary object file is removed after cancel');
  eq(fs.existsSync(path.join(gitDir, 'objects', 'pack', 'tmp_pack_w6')), false, 'new temporary pack file is removed after cancel');
  eq(fs.existsSync(path.join(gitDir, 'w6-keep.lock')), true, 'pre-existing lock is never touched');
  await waitUntil(() => sockets.size === 0, 8000, 'remote connection closed after cancel');
  if (process.platform === 'win32') {
    await waitUntil(async () => (await processNamesMatching(marker)).length === 0, 8000, 'git process tree terminated after cancel');
  }
  eq((await manager.cancel(created.id)).status, 'cancelled', 'cancel is idempotent');
  const again = manager.get(created.id);
  eq(again.status, 'cancelled', 'task remains cancelled');
  fs.rmSync(path.join(gitDir, 'w6-keep.lock'), { force: true });
  hang.closeAllConnections?.();
  await new Promise((resolve) => hang.close(resolve));
  // The repo must still be usable after the cancelled fetch.
  const info = await getRepoInfo(repo);
  eq(info.branch, 'main', 'repo state readable after cancel');
  ok(info.capabilities && info.capabilities.pull.enabled, 'repo remains fully usable after cancel');
}

console.log('4 · HTTP task API, cancel, clone cleanup and SSE');
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function api(base, method, pathname, body) {
  const response = await fetch(base + pathname, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
async function pollTask(base, id, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await api(base, 'GET', '/api/tasks/' + id);
    if (result.data.task && result.data.task.status !== 'running') return result.data.task;
    await sleep(100);
  }
  throw new Error('task polling timeout');
}
let serverProcess = null; let hangServer = null;
try {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dataDir = path.join(SANDBOX, 'server-data');
  serverProcess = spawnChild(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], {
    cwd: ROOT, env: { ...process.env, GITRAIL_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let serverLog = ''; serverProcess.stdout.on('data', (chunk) => { serverLog += chunk; }); serverProcess.stderr.on('data', (chunk) => { serverLog += chunk; });
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 20000, 'test server health');
  const repo = fresh('http-api-repo');
  const info = await api(base, 'GET', '/api/repo?path=' + encodeURIComponent(repo));
  eq(info.status, 200, 'repo endpoint works');
  ok(info.data.repo.capabilities && info.data.repo.capabilities.push.enabled === false, 'HTTP repo info includes capability model');

  // Hanging fetch through the real API: task id, cancel, cleanup.
  const marker = 'w6http' + Date.now().toString(36);
  let hitResolve; let hitPromise = new Promise((resolve) => { hitResolve = resolve; });
  const sockets = new Set();
  hangServer = http.createServer((req) => { sockets.add(req.socket); req.socket.once('close', () => sockets.delete(req.socket)); if (hitResolve) { hitResolve(); hitResolve = null; } });
  await new Promise((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
  const hangPort = hangServer.address().port;
  await addRemote(repo, marker, 'http://127.0.0.1:' + hangPort + '/' + marker + '.git');
  const started = await api(base, 'POST', '/api/sync', { path: repo, action: 'fetch', remoteName: marker });
  eq(started.status, 202, 'sync returns 202 Accepted');
  ok(typeof started.data.taskId === 'string' && started.data.taskId.startsWith('tsk_'), 'sync returns a task id');
  eq(started.data.task.action, 'fetch', 'task records its action');
  eq(started.data.task.status, 'running', 'task initially running');
  await Promise.race([hitPromise, sleep(15000).then(() => { throw new Error('HTTP hang remote was not reached'); })]);
  const lockPath = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(lockPath, 'simulated killed-git lock');
  const cancelResult = await api(base, 'POST', '/api/tasks/' + started.data.taskId + '/cancel', {});
  eq(cancelResult.status, 200, 'cancel endpoint succeeds');
  eq(cancelResult.data.task.status, 'cancelled', 'HTTP task is cancelled after cleanup');
  eq(fs.existsSync(lockPath), false, 'HTTP cancel removes the lock that appeared during the task');
  const fetchedTask = await api(base, 'GET', '/api/tasks/' + started.data.taskId);
  eq(fetchedTask.status, 200, 'task lookup works');
  eq(fetchedTask.data.task.status, 'cancelled', 'cancelled task remains queryable');
  await waitUntil(() => sockets.size === 0, 8000, 'HTTP hang connection closed after cancel');
  eq((await api(base, 'GET', '/api/tasks/tsk_does_not_exist')).status, 404, 'unknown task id is 404');
  eq((await api(base, 'POST', '/api/tasks/tsk_does_not_exist/cancel', {})).status, 404, 'unknown task cancel is 404');
  eq((await api(base, 'POST', '/api/sync', { path: repo, action: 'bogus' })).status, 400, 'invalid sync action stays a synchronous 400');

  // Cancel a hanging clone: partial directory must disappear.
  const cloneTarget = path.join(SANDBOX, 'http-clone-cancelled');
  let cloneHitResolve; let cloneHit = new Promise((resolve) => { cloneHitResolve = resolve; });
  let cloneHitCount = 0;
  const hangClone = http.createServer((req) => { cloneHitCount += 1; if (cloneHitResolve) { cloneHitResolve(); cloneHitResolve = null; } });
  await new Promise((resolve) => hangClone.listen(0, '127.0.0.1', resolve));
  const cloneStarted = await api(base, 'POST', '/api/repos/clone', { url: 'http://127.0.0.1:' + hangClone.address().port + '/slow.git', path: cloneTarget });
  eq(cloneStarted.status, 202, 'clone returns 202 with a task');
  await Promise.race([cloneHit, sleep(15000).then(() => { throw new Error('clone hang remote was not reached'); })]);
  eq(fs.existsSync(cloneTarget), true, 'clone created target directory before cancellation');
  const cloneCancelled = await api(base, 'POST', '/api/tasks/' + cloneStarted.data.taskId + '/cancel', {});
  eq(cloneCancelled.data.task.status, 'cancelled', 'clone task cancels');
  eq(fs.existsSync(cloneTarget), false, 'partial clone directory is removed after cancel');
  hangClone.closeAllConnections?.(); await new Promise((resolve) => hangClone.close(resolve));

  // A pre-existing empty directory is restored empty rather than deleted.
  const existingTarget = path.join(SANDBOX, 'http-clone-existing');
  fs.mkdirSync(existingTarget, { recursive: true });
  let hit2Resolve; let hit2 = new Promise((resolve) => { hit2Resolve = resolve; });
  const hangClone2 = http.createServer(() => { if (hit2Resolve) { hit2Resolve(); hit2Resolve = null; } });
  await new Promise((resolve) => hangClone2.listen(0, '127.0.0.1', resolve));
  const started2 = await api(base, 'POST', '/api/repos/clone', { url: 'http://127.0.0.1:' + hangClone2.address().port + '/slow.git', path: existingTarget });
  await Promise.race([hit2, sleep(15000).then(() => { throw new Error('second clone hang remote not reached'); })]);
  await api(base, 'POST', '/api/tasks/' + started2.data.taskId + '/cancel', {});
  eq(fs.existsSync(existingTarget), true, 'pre-existing empty clone target still exists after cancel');
  eq(fs.readdirSync(existingTarget).length, 0, 'pre-existing empty clone target is restored empty after cancel');
  hangClone2.closeAllConnections?.(); await new Promise((resolve) => hangClone2.close(resolve));

  // Successful clone completes as a task and exposes repo capabilities.
  const cloneOkTarget = path.join(SANDBOX, 'http-clone-ok');
  const cloneOkStarted = await api(base, 'POST', '/api/repos/clone', { url: ORIGIN.split(path.sep).join('/'), path: cloneOkTarget });
  eq(cloneOkStarted.status, 202, 'successful clone starts as a task');
  const cloneOkTask = await pollTask(base, cloneOkStarted.data.taskId, 60000);
  eq(cloneOkTask.status, 'succeeded', 'clone task succeeds');
  eq(cloneOkTask.result.repo.name, 'http-clone-ok', 'clone task returns the opened repo info');
  eq(cloneOkTask.result.repo.capabilities.pull.enabled, true, 'cloned repo info includes capabilities');

  // SSE auto-refresh feed: ready then repo-changed after an external write.
  const controller = new AbortController();
  const sse = await fetch(base + '/api/events?path=' + encodeURIComponent(cloneOkTarget), { signal: controller.signal });
  eq(sse.status, 200, 'SSE endpoint returns 200');
  ok(sse.headers.get('content-type').includes('text/event-stream'), 'SSE content type');
  let sseBuffer = ''; const sseEvents = []; let wake = null;
  const reader = sse.body.getReader(); const decoder = new TextDecoder();
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let index; while ((index = sseBuffer.indexOf('\n\n')) >= 0) { sseEvents.push(sseBuffer.slice(0, index)); sseBuffer = sseBuffer.slice(index + 2); }
        if (wake) { const next = wake; wake = null; next(); }
      }
    } catch {}
  })();
  async function waitSse(predicate, timeout = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeout) { if (sseEvents.some(predicate)) return true; await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 100); }); }
    return sseEvents.some(predicate);
  }
  ok(await waitSse((event) => event.includes('event: ready'), 5000), 'SSE sends ready');
  const markerFile = path.join(cloneOkTarget, 'external-auto-refresh.txt');
  fs.writeFileSync(markerFile, 'changed outside Gitrail\n');
  ok(await waitSse((event) => event.includes('event: repo-changed'), 8000), 'SSE sends repo-changed for an external file write');
  const changedEvent = sseEvents.find((event) => event.includes('event: repo-changed'));
  ok(changedEvent.includes('external-auto-refresh.txt'), 'repo-changed reports the external path');
  controller.abort(); try { await reader.cancel(); } catch {} await pump;
  await sleep(500);
  eq(sseEvents.filter((event) => event.includes('event: repo-changed')).length, 1, 'a single external write is reported once (no refresh loop)');
} finally {
  try { hangServer?.closeAllConnections?.(); hangServer?.close(); } catch {}
  try { serverProcess?.kill(); } catch {}
  await sleep(300);
}

console.log('W6 ASYNC CHECKS PASSED: ' + checks);
console.log('Sandbox preserved at ' + SANDBOX);
