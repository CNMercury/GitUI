import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn as spawnChild, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getRepoInfo, computeRepoCapabilities, getGitDir, getGitCommonDir, syncRemote } from '../server/git.mjs';
import { addRemote } from '../server/git.mjs';
import { TaskManager, snapshotGitArtifacts, findNewGitArtifacts } from '../server/tasks.mjs';
import { createRepoWatcher, isRelevantWatchPath } from '../server/watcher.mjs';
import { EventEmitter } from 'node:events';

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
function cloneStagingDirs() {
  try { return fs.readdirSync(SANDBOX).filter((name) => name.startsWith('.gitrail-clone-')); } catch { return []; }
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
  eq(caps.commit.enabled, true, 'missing config identity must not pre-disable commit (env/auto identity may work)');
  eq(caps.amend.enabled, true, 'missing config identity must not pre-disable amend');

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
  eq(caps.createTag.enabled, false, 'empty repo cannot create a tag targeting HEAD');
  eq(caps.push.enabled, false, 'empty repo cannot push');

  caps = computeRepoCapabilities({ ...base, operation: { type: 'merge', label: '合并进行中' } });
  eq(caps.merge.enabled, false, 'merge blocked during an operation');
  eq(caps.rebase.enabled, false, 'rebase blocked during an operation');
  eq(caps.continueOperation.enabled, true, 'continue available during merge');
  eq(caps.skipOperation.enabled, false, 'merge has no skip step');
  eq(caps.abortOperation.enabled, true, 'merge can be aborted');
  eq(caps.amend.enabled, false, 'amend is not allowed during an unfinished operation');

  caps = computeRepoCapabilities({ ...base, branch: null, detached: true });
  ok(caps.pull.reason.includes('分离 HEAD'), 'detached HEAD gives the specific pull reason');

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
{
  // A continuous writer must not starve the trailing-only debounce forever.
  const dir = path.join(SANDBOX, 'watch-maxwait');
  fs.mkdirSync(dir, { recursive: true });
  const watcher = createRepoWatcher({ debounceMs: 120, maxWaitMs: 320 });
  const events = [];
  const unsubscribe = watcher.subscribe(dir, (payload) => events.push(payload));
  let stopWriter = false;
  let writerFinished = false;
  const writer = (async () => {
    let i = 0;
    while (!stopWriter) {
      fs.writeFileSync(path.join(dir, 'continuous-' + (i % 3) + '.txt'), String(i++));
      await sleep(45);
    }
    writerFinished = true;
  })();
  try {
    await sleep(120);
    await waitUntil(() => events.length >= 1, 2500, 'maxWait emits during continuous writes');
    eq(writerFinished, false, 'maxWait emits while the writer is still active');
    ok(events[0].paths.some((name) => name.includes('continuous-')), 'maxWait event carries path hints');
  } finally { stopWriter = true; await writer; unsubscribe(); watcher.closeAll(); }
}
{
  // Runtime fs.watch errors must be surfaced, retried, and followed by a catch-up refresh.
  const dir = path.join(SANDBOX, 'watch-recovery');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'note.txt'), 'hello');
  class FakeWatcher extends EventEmitter {
    constructor(listener) { super(); this.listener = listener; this.closed = false; }
    close() { this.closed = true; }
    unref() {}
  }
  const created = [];
  const watcher = createRepoWatcher({
    debounceMs: 30, maxWaitMs: 200, restartBaseMs: 15, restartMaxMs: 40,
    watch(root, options, listener) { const fake = new FakeWatcher(listener); created.push({ fake, recursive: options.recursive }); return fake; },
  });
  const events = []; const errors = []; let recoveredNotices = 0;
  const unsubscribe = watcher.subscribe(dir, (payload) => events.push(payload), (message) => {
    if (message) errors.push(message); else recoveredNotices += 1;
  });
  try {
    eq(created.length, 1, 'initial watcher created once');
    eq(created[0].recursive, true, 'prefers recursive watch');
    created[0].fake.emit('error', new Error('simulated watch failure'));
    ok(errors.length === 1 && errors[0].includes('simulated watch failure'), 'runtime watcher error is reported');
    eq(watcher.status(dir).watching, false, 'failed watcher is not reported as watching');
    ok(watcher.status(dir).restarting, 'watcher schedules a retry');
    await waitUntil(() => created.length >= 2, 2500, 'watcher restart');
    await sleep(80);
    eq(watcher.status(dir).watching, true, 'watcher is watching again after retry');
    eq(watcher.status(dir).error, null, 'watcher error clears after recovery');
    eq(recoveredNotices, 1, 'recovered watcher notifies subscribers');
    ok(events.length >= 1, 'recovered watcher emits one catch-up repo-changed');
    const before = events.length;
    const initial = watcher.checkpoint(dir);
    created[1].fake.listener('change', 'note.txt');
    const inQueue = watcher.checkpoint(dir);
    eq(inQueue.sequence, initial.sequence + 1, 'the raw event is counted before the debounce timer fires');
    await waitUntil(() => events.length > before, 2500, 'events flow after recovery');
    eq(events.at(-1).watchId, inQueue.watchId, 'read and change identify the same watcher');
    eq(events.at(-1).sequence, inQueue.sequence, 'the event carries the latest covered sequence');
    eq(events.at(-1).incomplete, false, 'ordinary change identifies its file');
    created[1].fake.listener('change', undefined);
    await waitUntil(() => events.length > before + 1, 2500, 'missing filename');
    eq(events.at(-1).incomplete, true, 'unknown paths require full refresh');
    for (let i = 0; i < 21; i++) created[1].fake.listener('change', 'file-' + i);
    await waitUntil(() => events.length > before + 2, 2500, 'truncated batch');
    eq(events.at(-1).paths.length, 20, 'batch path count stays bounded');
    eq(events.at(-1).incomplete, true, 'truncated paths require full refresh');
  } finally { unsubscribe(); eq(watcher.status(dir).watching, false, 'unsubscribe closes recovered watcher'); }
}

console.log('3 · cancellable task: process tree and residual artifact reporting');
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
  let residual = [];
  const created = manager.start({
    kind: 'sync', action: 'fetch', repo, label: 'hang fetch',
    run: (context) => {
      const artifactsPromise = snapshotGitArtifacts(gitDir);
      return artifactsPromise.then(async (artifacts) => {
        try { return await syncRemote(repo, 'fetch', marker, { signal: context.signal }); }
        finally { residual = await findNewGitArtifacts(artifacts, gitDir); }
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
  // Simulate a concurrent Git writer creating lock/temp files after snapshot.
  fs.writeFileSync(path.join(gitDir, 'w6-new.lock'), 'stale lock');
  fs.writeFileSync(path.join(gitDir, 'objects', 'tmp_obj_w6'), 'stale object temp');
  fs.writeFileSync(path.join(gitDir, 'objects', 'pack', 'tmp_pack_w6'), 'stale pack temp');
  const settled = await manager.cancel(created.id);
  eq(settled.status, 'cancelled', 'cancel settles as cancelled');
  eq(settled.cancelRequested, true, 'cancelRequested flag is kept');
  eq(fs.existsSync(path.join(gitDir, 'w6-new.lock')), true, 'newly appeared lock is preserved (ownership is not provable)');
  eq(fs.existsSync(path.join(gitDir, 'objects', 'tmp_obj_w6')), true, 'new temporary object is preserved');
  eq(fs.existsSync(path.join(gitDir, 'objects', 'pack', 'tmp_pack_w6')), true, 'new temporary pack is preserved');
  eq(fs.existsSync(path.join(gitDir, 'w6-keep.lock')), true, 'pre-existing lock is never touched');
  ok(residual.some((file) => file.endsWith('w6-new.lock')), 'new lock is reported as a cleanup candidate');
  ok(residual.some((file) => file.endsWith('tmp_obj_w6')), 'new object temp is reported as a cleanup candidate');
  ok(!residual.some((file) => file.endsWith('w6-keep.lock')), 'pre-existing lock is not reported as new');
  await waitUntil(() => sockets.size === 0, 8000, 'remote connection closed after cancel');
  if (process.platform === 'win32') {
    await waitUntil(async () => (await processNamesMatching(marker)).length === 0, 8000, 'git process tree terminated after cancel');
  }
  eq((await manager.cancel(created.id)).status, 'cancelled', 'cancel is idempotent');
  const again = manager.get(created.id);
  eq(again.status, 'cancelled', 'task remains cancelled');
  fs.rmSync(path.join(gitDir, 'w6-keep.lock'), { force: true });
  fs.rmSync(path.join(gitDir, 'w6-new.lock'), { force: true });
  fs.rmSync(path.join(gitDir, 'objects', 'tmp_obj_w6'), { force: true });
  fs.rmSync(path.join(gitDir, 'objects', 'pack', 'tmp_pack_w6'), { force: true });
  hang.closeAllConnections?.();
  await new Promise((resolve) => hang.close(resolve));
  // The repo must still be usable after the cancelled fetch.
  const info = await getRepoInfo(repo);
  eq(info.branch, 'main', 'repo state readable after cancel');
  ok(info.capabilities && info.capabilities.pull.enabled, 'repo remains fully usable after cancel');
}
{
  // A task in its non-cancellable local fast-forward phase must say so and
  // must never be mislabelled as cancelled when it completes or fails.
  const manager = new TaskManager();
  let release; let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const started = manager.start({
    kind: 'sync', action: 'pull', label: 'critical pull',
    run: async (context) => {
      context.setPhase({ phase: 'local-fast-forward', cancellable: false, message: '正在完成本地快进，无法中途取消…' });
      entered();
      await gate;
      return { action: 'pull', output: 'done' };
    },
  });
  await enteredPromise;
  const refused = await manager.cancel(started.id);
  eq(refused.cancelOutcome, 'not-cancellable', 'critical phase cancel returns an explicit not-cancellable outcome');
  eq(refused.status, 'running', 'critical phase task keeps running after refused cancel');
  eq(refused.cancellable, false, 'task snapshot exposes non-cancellable phase');
  eq(refused.cancelRequested, false, 'refused cancel is not recorded as a cancellation request');
  ok(refused.phaseMessage.includes('本地快进'), 'critical phase carries an explanatory message');
  release();
  const completed = await manager.wait(started.id);
  eq(completed.status, 'succeeded', 'critical phase that finished after refused cancel is recorded as succeeded');
}
{
  const manager = new TaskManager();
  let release; let abortSeenResolve;
  const gate = new Promise((resolve) => { release = resolve; });
  const abortSeen = new Promise((resolve) => { abortSeenResolve = resolve; });
  const started = manager.start({
    kind: 'sync', action: 'pull', label: 'critical pull fails',
    run: async (context) => {
      context.signal.addEventListener('abort', () => {
        context.setPhase({ phase: 'local-fast-forward', cancellable: false, message: '正在完成本地快进，无法中途取消…' });
        abortSeenResolve();
      }, { once: true });
      await gate;
      throw new Error('local merge failed');
    },
  });
  const pendingCancel = manager.cancel(started.id);
  await abortSeen;
  release();
  const settled = await pendingCancel;
  eq(settled.status, 'failed', 'real failure after entering critical phase is not mislabelled cancelled');
  eq(settled.cancelOutcome, 'failed', 'failed critical task exposes failed cancel outcome');
  ok(settled.error?.message.includes('local merge failed'), 'critical phase failure keeps its real error');
}
{
  // Pull is cancellable during fetch, but once local fast-forward begins the
  // abort signal is ignored and the already-started checkout finishes safely.
  const repo = fresh('pull-critical');
  await execFileAsync('git', ['-C', repo, 'reset', '--hard', 'HEAD'], { encoding: 'utf8' });
  await execFileAsync('git', ['-C', repo, 'clean', '-fd'], { encoding: 'utf8' });
  const origin = path.join(SANDBOX, 'pull-critical-origin.git');
  await execFileAsync('git', ['clone', '--bare', repo, origin], { encoding: 'utf8' });
  await execFileAsync('git', ['-C', repo, 'remote', 'set-url', 'origin', origin], { encoding: 'utf8' });
  const other = path.join(SANDBOX, 'pull-critical-other');
  await execFileAsync('git', ['clone', origin, other], { encoding: 'utf8' });
  fs.writeFileSync(path.join(other, 'pull-critical.txt'), 'remote change\n', 'utf8');
  await execFileAsync('git', ['-C', other, 'add', 'pull-critical.txt'], { encoding: 'utf8' });
  await execFileAsync('git', ['-C', other, '-c', 'user.name=W6 Crit', '-c', 'user.email=w6-crit@example.invalid', 'commit', '-m', 'W6 remote critical commit'], { encoding: 'utf8' });
  await execFileAsync('git', ['-C', other, 'push', 'origin', 'HEAD'], { encoding: 'utf8' });
  const otherHead = (await execFileAsync('git', ['-C', other, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).stdout.trim();
  const controller = new AbortController();
  const phases = [];
  const pulled = await syncRemote(repo, 'pull', null, {
    signal: controller.signal,
    onPhase: (phase) => { phases.push(phase); controller.abort(); },
  });
  eq(phases.length, 1, 'pull exposes exactly one critical phase transition');
  eq(phases[0].phase, 'local-fast-forward', 'pull critical phase is identified');
  eq(phases[0].cancellable, false, 'pull critical phase declares itself non-cancellable');
  ok(phases[0].message.includes('无法中途取消'), 'pull critical phase explains cancellation is unavailable');
  eq(pulled.action, 'pull', 'pull resolves successfully even when aborted in the critical phase');
  eq((await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).stdout.trim(), otherHead, 'local fast-forward completed to the remote commit');
  ok(fs.existsSync(path.join(repo, 'pull-critical.txt')), 'critical checkout wrote the new tracked file');
}
{
  // In a linked worktree the admin dir is under .git/worktrees but refs and
  // objects live in the common dir. Artifact reporting must scan both.
  const repo = fresh('artifact-linked-main');
  const linked = path.join(SANDBOX, 'artifact-linked-worktree');
  await execFileAsync('git', ['-C', repo, 'worktree', 'add', '--detach', linked, 'HEAD']);
  const adminDir = await getGitDir(linked);
  const commonDir = await getGitCommonDir(linked);
  ok(path.resolve(adminDir) !== path.resolve(commonDir), 'linked worktree admin dir differs from common dir');
  const before = await snapshotGitArtifacts(adminDir, commonDir);
  const commonLock = path.join(commonDir, 'refs', 'heads', 'w6-artifact-probe.lock');
  fs.mkdirSync(path.dirname(commonLock), { recursive: true });
  fs.writeFileSync(commonLock, 'external lock');
  const freshArtifacts = await findNewGitArtifacts(before, adminDir, commonDir);
  ok(freshArtifacts.some((file) => path.resolve(file) === path.resolve(commonLock)), 'common-dir ref lock is reported for linked worktree');
  eq(fs.existsSync(commonLock), true, 'artifact reporting never deletes the lock');
  fs.rmSync(commonLock, { force: true });
}

console.log('4 · HTTP task API, cancel, clone cleanup and SSE');
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
let httpSessionToken = '';
async function api(base, method, pathname, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && httpSessionToken) headers['X-Gitrail-Token'] = httpSessionToken;
  const response = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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
  httpSessionToken = (await (await fetch(base + '/api/bootstrap')).json()).sessionToken || '';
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
  eq(cancelResult.data.task.status, 'cancelled', 'HTTP task is cancelled');
  eq(fs.existsSync(lockPath), true, 'HTTP cancel must not delete a lock that may belong to another Git process');
  fs.rmSync(lockPath, { force: true });
  const fetchedTask = await api(base, 'GET', '/api/tasks/' + started.data.taskId);
  eq(fetchedTask.status, 200, 'task lookup works');
  eq(fetchedTask.data.task.status, 'cancelled', 'cancelled task remains queryable');
  await waitUntil(() => sockets.size === 0, 8000, 'HTTP hang connection closed after cancel');
  eq((await api(base, 'GET', '/api/tasks/tsk_does_not_exist')).status, 404, 'unknown task id is 404');
  eq((await api(base, 'POST', '/api/tasks/tsk_does_not_exist/cancel', {})).status, 404, 'unknown task cancel is 404');
  eq((await api(base, 'POST', '/api/sync', { path: repo, action: 'bogus' })).status, 400, 'invalid sync action stays a synchronous 400');

  // Cancel a hanging clone: only the private staging dir is disposable; the target is untouched.
  const cloneTarget = path.join(SANDBOX, 'http-clone-cancelled');
  let cloneHitResolve; let cloneHit = new Promise((resolve) => { cloneHitResolve = resolve; });
  let cloneHitCount = 0;
  const hangClone = http.createServer((req) => { cloneHitCount += 1; if (cloneHitResolve) { cloneHitResolve(); cloneHitResolve = null; } });
  await new Promise((resolve) => hangClone.listen(0, '127.0.0.1', resolve));
  const cloneStarted = await api(base, 'POST', '/api/repos/clone', { url: 'http://127.0.0.1:' + hangClone.address().port + '/slow.git', path: cloneTarget });
  eq(cloneStarted.status, 202, 'clone returns 202 with a task');
  await Promise.race([cloneHit, sleep(15000).then(() => { throw new Error('clone hang remote was not reached'); })]);
  eq(fs.existsSync(cloneTarget), false, 'clone does not create the public target while staging');
  ok(cloneStagingDirs().length > 0, 'clone writes into a private staging directory');
  const cloneCancelled = await api(base, 'POST', '/api/tasks/' + cloneStarted.data.taskId + '/cancel', {});
  eq(cloneCancelled.data.task.status, 'cancelled', 'clone task cancels');
  eq(fs.existsSync(cloneTarget), false, 'cancelled clone leaves no target directory');
  eq(cloneStagingDirs().length, 0, 'cancelled clone removes its private staging directory');
  hangClone.closeAllConnections?.(); await new Promise((resolve) => hangClone.close(resolve));

  // A pre-existing empty directory is left untouched while staging.
  const existingTarget = path.join(SANDBOX, 'http-clone-existing');
  fs.mkdirSync(existingTarget, { recursive: true });
  let hit2Resolve; let hit2 = new Promise((resolve) => { hit2Resolve = resolve; });
  const hangClone2 = http.createServer(() => { if (hit2Resolve) { hit2Resolve(); hit2Resolve = null; } });
  await new Promise((resolve) => hangClone2.listen(0, '127.0.0.1', resolve));
  const started2 = await api(base, 'POST', '/api/repos/clone', { url: 'http://127.0.0.1:' + hangClone2.address().port + '/slow.git', path: existingTarget });
  await Promise.race([hit2, sleep(15000).then(() => { throw new Error('second clone hang remote not reached'); })]);
  await api(base, 'POST', '/api/tasks/' + started2.data.taskId + '/cancel', {});
  eq(fs.existsSync(existingTarget), true, 'pre-existing empty clone target still exists after cancel');
  eq(fs.readdirSync(existingTarget).length, 0, 'pre-existing empty clone target stays empty after cancel');
  hangClone2.closeAllConnections?.(); await new Promise((resolve) => hangClone2.close(resolve));

  // Files created in the target while a clone is in flight must never be deleted by cleanup.
  const raceTarget = path.join(SANDBOX, 'http-clone-race-target');
  let raceHitResolve; let raceHit = new Promise((resolve) => { raceHitResolve = resolve; });
  const raceServer = http.createServer(() => { if (raceHitResolve) { raceHitResolve(); raceHitResolve = null; } });
  await new Promise((resolve) => raceServer.listen(0, '127.0.0.1', resolve));
  const raceStarted = await api(base, 'POST', '/api/repos/clone', { url: 'http://127.0.0.1:' + raceServer.address().port + '/slow.git', path: raceTarget });
  await Promise.race([raceHit, sleep(15000).then(() => { throw new Error('race clone hang remote was not reached'); })]);
  fs.mkdirSync(raceTarget, { recursive: true });
  fs.writeFileSync(path.join(raceTarget, 'user-note.txt'), 'do not delete');
  const raceCancelled = await api(base, 'POST', '/api/tasks/' + raceStarted.data.taskId + '/cancel', {});
  eq(raceCancelled.data.task.status, 'cancelled', 'race clone cancels');
  eq(fs.readFileSync(path.join(raceTarget, 'user-note.txt'), 'utf8'), 'do not delete', 'cancel cleanup preserves files created in target during clone');
  eq(cloneStagingDirs().length, 0, 'race cancel removes only its staging directory');
  raceServer.closeAllConnections?.(); await new Promise((resolve) => raceServer.close(resolve));

  // Successful clone completes as a task and exposes repo capabilities.
  const cloneOkTarget = path.join(SANDBOX, 'http-clone-ok');
  const cloneOkStarted = await api(base, 'POST', '/api/repos/clone', { url: ORIGIN.split(path.sep).join('/'), path: cloneOkTarget });
  eq(cloneOkStarted.status, 202, 'successful clone starts as a task');
  const cloneOkTask = await pollTask(base, cloneOkStarted.data.taskId, 60000);
  eq(cloneOkTask.status, 'succeeded', 'clone task succeeds');
  eq(cloneStagingDirs().length, 0, 'successful clone renames its staging dir to the target');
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

  // Linked worktrees keep refs in the common Git directory. Their watcher
  // must see both the private HEAD and shared ref changes.
  const linkedRoot = path.join(SANDBOX, 'linked-watch-root');
  const linkedWorktree = path.join(SANDBOX, 'linked-watch-worktree');
  fs.cpSync(DEMO, linkedRoot, { recursive: true });
  await execFileAsync('git', ['-C', linkedRoot, 'worktree', 'add', '--detach', linkedWorktree, 'HEAD']);
  const linkedGitDir = await getGitDir(linkedWorktree);
  const linkedCommonDir = await getGitCommonDir(linkedWorktree);
  const linkedPrefix = path.relative(linkedCommonDir, linkedGitDir).split(path.sep).join('/') + '/';
  const linkedWatcher = createRepoWatcher({ debounceMs: 120 });
  const linkedEvents = [];
  const stopLinkedWatch = linkedWatcher.subscribe(linkedWorktree, (payload) => linkedEvents.push(payload), null, {
    dir: linkedCommonDir, prefix: linkedPrefix,
  });
  try {
    await execFileAsync('git', ['-C', linkedWorktree, 'switch', '-c', 'qa/linked-watch']);
    await waitUntil(() => linkedEvents.length > 0, 5000, 'linked worktree branch event');
    ok(linkedEvents.some((event) => event.incomplete), 'linked worktree branch switch forces a complete refresh');
    const beforeLinkedFile = linkedEvents.length;
    fs.writeFileSync(path.join(linkedWorktree, 'linked-watch.txt'), 'external worktree file\n');
    await waitUntil(() => linkedEvents.length > beforeLinkedFile, 5000, 'linked worktree file event');
    ok(linkedEvents.at(-1).paths.includes('linked-watch.txt'), 'linked worktree file event keeps its worktree path');
  } finally {
    stopLinkedWatch();
    linkedWatcher.closeAll();
    await execFileAsync('git', ['-C', linkedRoot, 'worktree', 'remove', '--force', linkedWorktree]).catch(() => {});
  }
} finally {
  try { hangServer?.closeAllConnections?.(); hangServer?.close(); } catch {}
  try { serverProcess?.kill(); } catch {}
  await sleep(300);
}

console.log('W6 ASYNC CHECKS PASSED: ' + checks);
console.log('Sandbox preserved at ' + SANDBOX);
