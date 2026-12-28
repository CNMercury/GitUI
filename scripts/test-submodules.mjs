import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getSubmoduleOverview, initSubmodules, updateSubmodules, syncSubmodules, removeSubmodule,
  validateSubmodulePath, validateSubmoduleUrl, resolveRelativeSubmoduleUrl, withSubmoduleLock,
  registerSubmoduleRoutes, MAX_SUBMODULE_SELECTION,
} from '../server/submodules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-a2-submodules-'));
const emptyGlobal = path.join(sandbox, 'empty.gitconfig');
fs.writeFileSync(emptyGlobal, '');
const noHooks = path.join(sandbox, 'no-hooks');
const testEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_GLOBAL: emptyGlobal,
  GIT_CONFIG_NOSYSTEM: '1',
};
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) delete testEnv[key];
const previousEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
};
process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = sandbox;

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function deepEq(actual, expected, message) { assert.deepEqual(actual, expected, message); checks += 1; }
function includes(text, needle, message) { ok(String(text).includes(needle), message); checks += 1; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gitBaseArgs() {
  return ['-c', 'core.hooksPath=' + noHooks, '-c', 'core.fsmonitor=false', '-c', 'protocol.file.allow=always'];
}
function rawGit(cwd, args, env = {}) {
  return execFileSync('git', [...gitBaseArgs(), ...args], {
    cwd, encoding: 'utf8', env: { ...testEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
}
function tryGit(cwd, args) {
  try { return { ok: true, out: rawGit(cwd, args) }; } catch (error) { return { ok: false, out: String(error.stdout || '') + String(error.stderr || '') }; }
}
function write(dir, name, text) { const target = path.join(dir, ...name.split('/')); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text); }
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  rawGit(dir, ['init', '-b', 'main']);
  rawGit(dir, ['config', 'user.name', 'A2 Test']);
  rawGit(dir, ['config', 'user.email', 'a2@example.invalid']);
  rawGit(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}
function commitAll(dir, message) {
  rawGit(dir, ['add', '-A']);
  rawGit(dir, ['commit', '-m', message]);
  return rawGit(dir, ['rev-parse', 'HEAD']).trim();
}
function cloneOf(source, name) {
  const target = path.join(sandbox, name);
  rawGit(sandbox, ['clone', source, target]);
  rawGit(target, ['config', 'user.name', 'A2 Test']);
  rawGit(target, ['config', 'user.email', 'a2@example.invalid']);
  return target;
}
function stageGitlink(repo, rel, sha) {
  rawGit(repo, ['update-index', '--add', '--cacheinfo', '160000,' + sha + ',' + rel]);
}
async function expectReject(promise, code, status, label = '') {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code + ' ' + label);
  if (!caught) return null;
  if (code) eq(caught.code, code, 'error code ' + code + ' ' + label);
  if (status) eq(caught.status, status, 'http status ' + status + ' ' + label);
  return caught;
}
function fileUrl(target) { return pathToFileURL(target).href; }
function assertNoLeak(text, label) {
  const value = String(text ?? '');
  const variants = [sandbox, sandbox.replace(/\\/g, '/'), sandbox.replace(/\//g, '\\'), sandbox.slice(0, 12)];
  for (const variant of variants) {
    if (variant && variant.length > 4) ok(!value.toLowerCase().includes(variant.toLowerCase()), label + ': no sandbox path leak');
  }
  ok(!/\n\s+at\s/.test(value) && !value.includes('node:internal'), label + ': no stack trace');
}
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}
async function startTempServer(dataDir) {
  const port = await freePort();
  const env = {
    ...testEnv, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '',
  };
  delete env.GITRAIL_GIT_BRIDGE_DIR; delete env.GITHUB_TOKEN; delete env.GH_TOKEN; delete env.GITHUB_OAUTH_CLIENT_ID;
  const child = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const server = { child, port, logs: '', exited: false };
  child.stdout.on('data', (data) => { server.logs += String(data); });
  child.stderr.on('data', (data) => { server.logs += String(data); });
  child.once('exit', () => { server.exited = true; });
  const base = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (server.exited) throw new Error('Gitrail server exited early: ' + server.logs);
    try { if ((await fetch(base + '/api/health')).ok) return server; } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('Gitrail server did not become healthy: ' + server.logs);
}
async function stopTempServer(server) {
  if (!server || server.exited) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { server.child.kill(); } catch { /* ignore */ } resolve(); }, 3000);
    server.child.once('exit', () => { clearTimeout(timer); resolve(); });
    server.child.kill();
  });
}

let server = null;

try {
  console.log('1 · path / URL validation and relative URL resolution');
  {
    eq(validateSubmodulePath(null, 'libs/sub'), 'libs/sub', 'plain relative path accepted');
    eq(validateSubmodulePath(null, 'libs\\sub'), 'libs/sub', 'backslash path normalized');
    eq(validateSubmodulePath(null, './libs/sub'), 'libs/sub', 'dot segment cleaned');
    for (const bad of ['', '/abs', '//server/share', 'C:/drive', 'C:\\drive', '../evil', 'a/../../b', 'a/.git/b', '.git', 'a\u0000b', 'a\nb', ' lead', 'trail ', 42, null, ['a']]) {
      let caught = null;
      try { validateSubmodulePath(null, bad); } catch (error) { caught = error; }
      ok(caught && caught.code === 'INVALID_SUBMODULE_PATH', 'invalid submodule path rejected: ' + JSON.stringify(bad));
    }
    for (const good of [
      'https://example.com/org/repo.git', 'http://127.0.0.1:8080/repo.git', 'ssh://git@example.com/org/repo.git',
      'git://example.com/repo.git', 'file:///C:/repos/sub', 'git@github.com:org/repo.git', '../sibling', './local',
      '/srv/git/sub.git', 'C:/repos/sub',
    ]) {
      eq(validateSubmoduleUrl(good), good, 'valid URL accepted: ' + good);
    }
    for (const bad of ['', ' https://example.com/x', 'https://example.com/x ', '-uhttps://x', 'ext::sh -c id', 'fd::3', 'ftp://example.com/x', 'https://', 'not a url', 'https://example.com/a b', 42, null]) {
      let caught = null;
      try { validateSubmoduleUrl(bad); } catch (error) { caught = error; }
      ok(caught && caught.code === 'SUBMODULE_INVALID_URL', 'invalid URL rejected: ' + JSON.stringify(bad));
    }
    eq(resolveRelativeSubmoduleUrl('../subsrc', 'file:///C:/remotes/origin.git'), 'file:///C:/remotes/subsrc', 'relative URL resolves like Git (remote treated as directory)');
    eq(resolveRelativeSubmoduleUrl('../foo', 'https://example.com/org/parent.git'), 'https://example.com/org/foo', 'relative https URL resolves against remote');
    eq(resolveRelativeSubmoduleUrl('../foo', 'git@github.com:org/parent.git'), 'git@github.com:org/foo', 'relative scp URL resolves');
    eq(resolveRelativeSubmoduleUrl('../foo', '/srv/git/parent.git'), '/srv/git/foo', 'relative local path resolves');
    eq(resolveRelativeSubmoduleUrl('https://example.com/sub.git', null), 'https://example.com/sub.git', 'absolute URL is unchanged');
    eq(resolveRelativeSubmoduleUrl('../foo', ''), null, 'unresolvable relative URL returns null');
    eq(typeof registerSubmoduleRoutes, 'function', 'registerSubmoduleRoutes exported');
  }

  console.log('2 · fixtures: local remote submodule and parent repository');
  const subOrigin = initRepo(path.join(sandbox, 'sub-origin'));
  write(subOrigin, 'a.txt', 'one\n');
  write(subOrigin, 'b.txt', 'bee\n');
  const subSha1 = commitAll(subOrigin, 'sub c1');
  const subUrl = fileUrl(subOrigin);
  const parent = initRepo(path.join(sandbox, 'parent'));
  write(parent, 'root.txt', 'root\n');
  commitAll(parent, 'root');
  rawGit(parent, ['submodule', 'add', subUrl, 'libs/sub']);
  commitAll(parent, 'add submodule');
  ok(fs.existsSync(path.join(parent, '.gitmodules')), '.gitmodules exists after git submodule add');
  eq(rawGit(parent, ['ls-files', '--stage']).includes('160000 ' + subSha1 + ' 0\tlibs/sub'), true, 'gitlink stored with mode 160000');
  const advanceSub = (content) => { write(subOrigin, 'a.txt', content); return commitAll(subOrigin, 'sub ' + content.trim()); };

  const clone = cloneOf(parent, 'clone');

  console.log('3 · uninitialized state, explicit init then update (no implicit init)');
  {
    const overview = await getSubmoduleOverview(clone);
    eq(overview.hasGitmodules, true, 'overview reports .gitmodules');
    includes(overview.gitmodules.content, '[submodule "libs/sub"]', 'overview returns .gitmodules content');
    eq(overview.entries.length, 1, 'one gitlink entry');
    const entry = overview.entries[0];
    eq(entry.path, 'libs/sub', 'entry path');
    eq(entry.kind, 'gitlink', 'entry is a gitlink, not a regular file');
    eq(entry.state, 'uninitialized', 'fresh clone submodule is uninitialized');
    eq(entry.registered, false, 'fresh clone has no submodule url in .git/config');
    eq(entry.checkedOut, false, 'fresh clone submodule is not checked out');
    eq(entry.gitlinkInIndex, true, 'gitlink is in the index');
    eq(entry.indexSha, subSha1, 'index records gitlink sha');
    eq(entry.headSha, subSha1, 'HEAD records same gitlink sha');
    eq(entry.urlValid, true, 'url is valid');
    ok(entry.issues.includes('uninitialized'), 'entry issues mention uninitialized');
    eq(overview.summary.uninitialized, 1, 'summary counts uninitialized');
    eq(overview.recursion.default, false, 'recursion is off by default');

    const updateReject = await expectReject(updateSubmodules(clone, { paths: ['libs/sub'] }), 'SUBMODULE_NOT_INITIALIZED', 409, 'update before init');
    includes(updateReject.message, '初始化', 'uninitialized error explains init is required');
    await expectReject(updateSubmodules(clone, {}), 'SUBMODULE_NOT_INITIALIZED', 409, 'update all before init');
    await expectReject(syncSubmodules(clone, { paths: ['libs/sub'] }), 'SUBMODULE_NOT_INITIALIZED', 409, 'sync before init');
    eq(fs.existsSync(path.join(clone, 'libs/sub', '.git')), false, 'rejected update did not populate submodule');
    eq(tryGit(clone, ['config', '--get', 'submodule.libs/sub.url']).ok, false, 'rejected update did not write config');

    const initResult = await initSubmodules(clone, { paths: ['libs/sub'] });
    eq(initResult.action, 'init', 'init result action');
    deepEq(initResult.paths, ['libs/sub'], 'init result paths');
    const pending = initResult.overview.entries[0];
    eq(pending.state, 'pending', 'after init submodule awaits checkout');
    eq(pending.registered, true, 'after init url is registered');
    eq(pending.checkedOut, false, 'after init worktree is still empty');
    eq(pending.configuredUrl, subUrl, 'init writes resolved url into .git/config');
    ok(pending.issues.includes('pending-checkout'), 'pending checkout issue flagged');

    const syncResult = await syncSubmodules(clone, { paths: ['libs/sub'] });
    eq(syncResult.action, 'sync', 'sync works after init');
    eq(syncResult.overview.entries[0].urlMismatch, false, 'synced url has no mismatch');

    const updateResult = await updateSubmodules(clone, { paths: ['libs/sub'] });
    eq(updateResult.action, 'update', 'update result action');
    eq(updateResult.recursive, false, 'update is non-recursive by default');
    const ready = updateResult.overview.entries[0];
    eq(ready.state, 'initialized', 'after update submodule is checked out');
    eq(ready.checkedOut, true, 'checkedOut true');
    eq(ready.checkedOutSha, subSha1, 'checked out recorded commit');
    eq(ready.commitMismatch, false, 'no commit drift after update');
    eq(ready.dirty.dirty, false, 'fresh checkout is clean');
    eq(ready.ahead, 0, 'ahead zero');
    eq(ready.behind, 0, 'behind zero');
    eq(fs.readFileSync(path.join(clone, 'libs/sub/a.txt'), 'utf8'), 'one\n', 'recorded commit checked out');

    await expectReject(updateSubmodules(clone, { paths: ['libs/sub'], recursive: 'yes' }), 'INVALID_ARGUMENT', 400, 'recursive must be boolean');
  }

  console.log('4 · commit drift between gitlink and checked-out submodule');
  {
    const sha4 = advanceSub('four\n');
    stageGitlink(clone, 'libs/sub', sha4);
    const overview = await getSubmoduleOverview(clone);
    const entry = overview.entries[0];
    eq(entry.indexSha, sha4, 'index gitlink advanced');
    eq(entry.headSha, subSha1, 'HEAD gitlink stays at previous commit');
    eq(entry.gitlinkInHead, true, 'gitlink still in HEAD');
    eq(entry.checkedOutSha, subSha1, 'submodule still at old commit');
    eq(entry.commitMismatch, true, 'commit mismatch detected');
    eq(entry.expectedCommitPresent, false, 'expected commit not yet fetched in submodule');
    eq(entry.ahead, null, 'ahead unknown before fetch');
    eq(entry.behind, null, 'behind unknown before fetch');
    eq(entry.parentStatus.staged, true, 'parent status shows staged gitlink change');
    ok(entry.issues.includes('commit-mismatch'), 'commit-mismatch issue flagged');
    ok(entry.issues.includes('staged-change'), 'staged-change issue flagged');
    eq(entry.state, 'initialized', 'state remains initialized');
    eq(overview.summary.mismatched, 1, 'summary counts mismatched');

    const updated = await updateSubmodules(clone, { paths: ['libs/sub'] });
    const after = updated.overview.entries[0];
    eq(after.checkedOutSha, sha4, 'update checked out expected commit');
    eq(after.commitMismatch, false, 'drift resolved after update');
    eq(after.expectedCommitPresent, true, 'expected commit now present');
    eq(after.ahead, 0, 'ahead 0');
    eq(after.behind, 0, 'behind 0');
    eq(fs.readFileSync(path.join(clone, 'libs/sub/a.txt'), 'utf8'), 'four\n', 'worktree advanced to recorded commit');
    eq(after.parentStatus.staged, true, 'parent staged gitlink change remains staged');
  }

  console.log('5 · dirty local changes block update/remove and remain intact');
  {
    const beforeDirtyHead = (await getSubmoduleOverview(clone)).entries[0].checkedOutSha;
    const sha5 = advanceSub('five\n');
    stageGitlink(clone, 'libs/sub', sha5);
    write(path.join(clone, 'libs/sub'), 'a.txt', 'local dirty\n');
    const overview = await getSubmoduleOverview(clone);
    const entry = overview.entries[0];
    eq(entry.dirty.dirty, true, 'dirty submodule detected');
    eq(entry.dirty.unstaged, 1, 'unstaged count');
    eq(entry.dirty.files[0].path, 'a.txt', 'dirty file listed');
    ok(entry.issues.includes('dirty'), 'dirty issue flagged');
    const dirtyError = await expectReject(updateSubmodules(clone, { paths: ['libs/sub'] }), 'SUBMODULE_DIRTY', 409, 'dirty update');
    includes(dirtyError.message, '不会覆盖或丢弃', 'dirty error explains preservation');
    includes(dirtyError.detail, 'a.txt', 'dirty detail lists file');
    eq(fs.readFileSync(path.join(clone, 'libs/sub/a.txt'), 'utf8'), 'local dirty\n', 'dirty content preserved after blocked update');
    eq((await getSubmoduleOverview(clone)).entries[0].checkedOutSha, beforeDirtyHead, 'HEAD unchanged after blocked update');
    await expectReject(removeSubmodule(clone, { submodulePath: 'libs/sub' }), 'SUBMODULE_DIRTY', 409, 'dirty remove without force');
    ok(fs.existsSync(path.join(clone, 'libs/sub/a.txt')), 'remove without force kept dirty worktree');
    eq(fs.existsSync(path.join(clone, '.git/index.lock')), false, 'no index.lock left behind');

    write(path.join(clone, 'libs/sub'), 'a.txt', 'four\n');
    const retried = await updateSubmodules(clone, { paths: ['libs/sub'] });
    eq(retried.overview.entries[0].checkedOutSha, sha5, 'retry after cleaning succeeds');
    eq(fs.readFileSync(path.join(clone, 'libs/sub/a.txt'), 'utf8'), 'five\n', 'retry checked out new commit');
    eq(retried.overview.entries[0].dirty.dirty, false, 'worktree clean after retry');
  }

  console.log('6 · network failure preserves state, sync repairs url, retry succeeds');
  {
    const beforeFailureHead = (await getSubmoduleOverview(clone)).entries[0].checkedOutSha;
    const sha6 = advanceSub('six\n');
    stageGitlink(clone, 'libs/sub', sha6);
    rawGit(path.join(clone, 'libs/sub'), ['remote', 'set-url', 'origin', 'http://127.0.0.1:1/missing.git']);
    const mismatch = await getSubmoduleOverview(clone);
    eq(mismatch.entries[0].urlMismatch, true, 'changed submodule remote url is reported as mismatch');
    ok(mismatch.entries[0].issues.includes('url-mismatch'), 'url-mismatch issue');
    const failure = await expectReject(updateSubmodules(clone, { paths: ['libs/sub'] }), 'SUBMODULE_NETWORK_FAILED', 502, 'network failure');
    includes(failure.message, '重试', 'network failure message says retry is possible');
    assertNoLeak(failure.message, 'network error message');
    assertNoLeak(failure.detail || '', 'network error detail');
    const preserved = await getSubmoduleOverview(clone);
    eq(preserved.entries[0].checkedOutSha, beforeFailureHead, 'failed update kept submodule HEAD');
    eq(fs.readFileSync(path.join(clone, 'libs/sub/a.txt'), 'utf8'), 'five\n', 'failed update kept worktree');
    eq(preserved.entries[0].commitMismatch, true, 'drift still visible before retry');
    eq(fs.existsSync(path.join(clone, '.git/index.lock')), false, 'failed update left no parent index.lock');
    eq(fs.existsSync(path.join(clone, '.git/modules/libs/sub/index.lock')), false, 'failed update left no submodule index.lock');

    const synced = await syncSubmodules(clone, { paths: ['libs/sub'] });
    eq(synced.overview.entries[0].urlMismatch, false, 'sync repairs submodule remote url');
    const retried = await updateSubmodules(clone, { paths: ['libs/sub'] });
    eq(retried.overview.entries[0].checkedOutSha, sha6, 'retry after sync fetches expected commit');
    eq(fs.readFileSync(path.join(clone, 'libs/sub/a.txt'), 'utf8'), 'six\n', 'retry updated worktree');
  }

  console.log('7 · .gitmodules url mismatch and explicit sync both directions');
  {
    rawGit(clone, ['config', '-f', '.gitmodules', 'submodule.libs/sub.url', 'https://example.invalid/org/sub.git']);
    const mismatched = await getSubmoduleOverview(clone);
    eq(mismatched.entries[0].url, 'https://example.invalid/org/sub.git', '.gitmodules url is shown');
    eq(mismatched.entries[0].configuredUrl, subUrl, 'old .git/config url retained before sync');
    eq(mismatched.entries[0].urlMismatch, true, '.gitmodules/config mismatch detected');
    const synced = await syncSubmodules(clone, { paths: ['libs/sub'] });
    eq(synced.overview.entries[0].configuredUrl, 'https://example.invalid/org/sub.git', 'sync copies .gitmodules url into .git/config');
    eq(synced.overview.entries[0].urlMismatch, false, 'no mismatch after sync');
    rawGit(clone, ['config', '-f', '.gitmodules', 'submodule.libs/sub.url', subUrl]);
    const back = await syncSubmodules(clone, { paths: ['libs/sub'] });
    eq(back.overview.entries[0].configuredUrl, subUrl, 'sync restores original url');
    eq(back.overview.entries[0].urlMismatch, false, 'no mismatch after restoring url');
  }

  console.log('8 · local custom update command is never executed (fixed checkout strategy)');
  {
    const marker = path.join(sandbox, 'update-command-ran');
    rawGit(clone, ['config', 'submodule.libs/sub.update', '!touch ' + marker.replace(/\\/g, '/')]);
    const sha7 = advanceSub('seven\n');
    stageGitlink(clone, 'libs/sub', sha7);
    const result = await updateSubmodules(clone, { paths: ['libs/sub'] });
    eq(result.overview.entries[0].checkedOutSha, sha7, 'update with explicit --checkout still works');
    eq(fs.existsSync(marker), false, '.git/config custom update command did not execute');
    eq(fs.readFileSync(path.join(clone, 'libs/sub/a.txt'), 'utf8'), 'seven\n', 'worktree updated via checkout');
    rawGit(clone, ['config', '--unset', 'submodule.libs/sub.update']);
  }

  console.log('9 · path selection validation, operation locks and serialization');
  {
    for (const bad of ['../evil', '/abs', 'C:/x', 'libs/.git/x', 'libs\\..\\x', '', ' lead']) {
      await expectReject(initSubmodules(clone, { paths: [bad] }), 'INVALID_SUBMODULE_PATH', 400, 'selection ' + bad);
    }
    await expectReject(initSubmodules(clone, { paths: 'libs/sub' }), 'INVALID_SUBMODULE_PATHS', 400, 'paths must be array');
    await expectReject(initSubmodules(clone, { paths: [] }), 'NO_SUBMODULES', 400, 'empty selection rejected');
    await expectReject(initSubmodules(clone, { paths: Array.from({ length: MAX_SUBMODULE_SELECTION + 1 }, (_, i) => 'x' + i) }), 'TOO_MANY_SUBMODULES', 400, 'selection cap');
    await expectReject(initSubmodules(clone, { paths: ['not/a/submodule'] }), 'SUBMODULE_NOT_FOUND', 404, 'unknown selection');
    await expectReject(updateSubmodules(clone, { paths: [42] }), 'INVALID_SUBMODULE_PATH', 400, 'non-string path');

    const parentLock = path.join(clone, '.git/index.lock');
    fs.writeFileSync(parentLock, 'parent-lock-sentinel');
    const locked = await expectReject(updateSubmodules(clone, { paths: ['libs/sub'] }), 'INDEX_LOCKED', 409, 'parent index.lock');
    includes(locked.message, 'index.lock', 'lock message names index.lock');
    eq(fs.readFileSync(parentLock, 'utf8'), 'parent-lock-sentinel', 'parent lock file left untouched');
    await expectReject(removeSubmodule(clone, { submodulePath: 'libs/sub' }), 'INDEX_LOCKED', 409, 'remove blocked by parent lock');
    fs.unlinkSync(parentLock);

    const subLock = path.join(clone, '.git/modules/libs/sub/index.lock');
    fs.writeFileSync(subLock, 'sub-lock-sentinel');
    const subOverview = await getSubmoduleOverview(clone);
    eq(subOverview.entries[0].submoduleLocked, true, 'overview reports submodule lock');
    ok(subOverview.entries[0].issues.includes('submodule-locked'), 'submodule lock issue flagged');
    eq(subOverview.summary.locked, 1, 'summary counts locked');
    await expectReject(updateSubmodules(clone, { paths: ['libs/sub'] }), 'SUBMODULE_LOCKED', 409, 'submodule index.lock');
    await expectReject(removeSubmodule(clone, { submodulePath: 'libs/sub' }), 'SUBMODULE_LOCKED', 409, 'remove blocked by submodule lock');
    eq(fs.readFileSync(subLock, 'utf8'), 'sub-lock-sentinel', 'submodule lock file left untouched');
    fs.unlinkSync(subLock);
    const unlocked = await updateSubmodules(clone, { paths: ['libs/sub'] });
    eq(unlocked.action, 'update', 'update succeeds after lock cleared');

    const order = [];
    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    const first = withSubmoduleLock(clone, async () => { order.push('first-start'); await gate; order.push('first-end'); });
    const second = withSubmoduleLock(clone, async () => { order.push('second-start'); order.push('second-end'); });
    await sleep(60);
    deepEq(order, ['first-start'], 'second mutation waits for first');
    releaseFirst();
    await Promise.all([first, second]);
    deepEq(order, ['first-start', 'first-end', 'second-start', 'second-end'], 'mutations serialize in order');
    await assert.rejects(withSubmoduleLock(clone, async () => { throw new Error('boom'); }), /boom/);
    checks += 1;
    const recovered = await withSubmoduleLock(clone, async () => 'after-failure');
    eq(recovered, 'after-failure', 'lock queue recovers after rejection');
  }

  console.log('10 · submodule hooks and attribute filters do not run during update');
  {
    const hookMarker = path.join(sandbox, 'hook-ran');
    const filterMarker = path.join(sandbox, 'filter-ran');
    const secOrigin = initRepo(path.join(sandbox, 'sec-origin'));
    write(secOrigin, '.gitattributes', 'a.txt filter=evil\n');
    write(secOrigin, 'a.txt', 'sec1\n');
    commitAll(secOrigin, 'sec c1');
    const secParent = initRepo(path.join(sandbox, 'sec-parent'));
    write(secParent, 'root.txt', 'root\n');
    commitAll(secParent, 'root');
    rawGit(secParent, ['submodule', 'add', fileUrl(secOrigin), 'libs/sub']);
    commitAll(secParent, 'add submodule');
    const secClone = cloneOf(secParent, 'sec-clone');
    await initSubmodules(secClone, { paths: ['libs/sub'] });
    await updateSubmodules(secClone, { paths: ['libs/sub'] });
    const subRoot = path.join(secClone, 'libs/sub');
    rawGit(subRoot, ['config', 'filter.evil.smudge', 'sh -c "echo filtered > ' + filterMarker.replace(/\\/g, '/') + '; cat"']);
    rawGit(subRoot, ['config', 'filter.evil.clean', 'cat']);
    const hookFile = path.join(secClone, '.git/modules/libs/sub/hooks/post-checkout');
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.writeFileSync(hookFile, '#!/bin/sh\necho hooked > "' + hookMarker.replace(/\\/g, '/') + '"\n', { mode: 0o755 });
    write(secOrigin, 'a.txt', 'sec2\n');
    const secSha2 = commitAll(secOrigin, 'sec c2');
    stageGitlink(secClone, 'libs/sub', secSha2);
    const updated = await updateSubmodules(secClone, { paths: ['libs/sub'] });
    eq(updated.overview.entries[0].checkedOutSha, secSha2, 'security fixture updated to new commit');
    eq(fs.readFileSync(path.join(secClone, 'libs/sub/a.txt'), 'utf8'), 'sec2\n', 'filtered file content is raw checkout content');
    eq(fs.existsSync(hookMarker), false, 'submodule post-checkout hook did not execute');
    eq(fs.existsSync(filterMarker), false, 'submodule attribute filter did not execute');
  }

  console.log('11 · missing .gitmodules, config-only entries and invalid URL/update config');
  {
    const missingParent = initRepo(path.join(sandbox, 'missing-parent'));
    write(missingParent, 'root.txt', 'root\n');
    commitAll(missingParent, 'root');
    stageGitlink(missingParent, 'libs/sub', subSha1);
    rawGit(missingParent, ['commit', '-m', 'gitlink without .gitmodules']);
    const missingOverview = await getSubmoduleOverview(missingParent);
    eq(missingOverview.hasGitmodules, false, 'missing .gitmodules reported');
    eq(missingOverview.gitmodules.exists, false, 'gitmodules exists false');
    eq(missingOverview.entries.length, 1, 'gitlink still listed without .gitmodules');
    const orphanLink = missingOverview.entries[0];
    eq(orphanLink.kind, 'gitlink', 'gitlink without config is still a gitlink');
    eq(orphanLink.configured, false, 'gitlink without config is unconfigured');
    eq(orphanLink.url, null, 'url null without config');
    eq(orphanLink.state, 'uninitialized', 'unconfigured gitlink state');
    ok(orphanLink.issues.includes('missing-config'), 'missing-config issue flagged');
    eq(missingOverview.summary.unconfigured, 1, 'summary counts unconfigured');
    const missingInit = await expectReject(initSubmodules(missingParent, { paths: ['libs/sub'] }), 'GITMODULES_MISSING', 409, 'init without .gitmodules');
    assertNoLeak(missingInit.message, 'missing gitmodules error');
    await expectReject(updateSubmodules(missingParent, { paths: ['libs/sub'] }), 'GITMODULES_MISSING', 409, 'update without .gitmodules');
    await expectReject(syncSubmodules(missingParent, { paths: ['libs/sub'] }), 'GITMODULES_MISSING', 409, 'sync without .gitmodules');
    eq((await getSubmoduleOverview(missingParent)).entries.length, 1, 'rejected operations kept gitlink');
    const removed = await removeSubmodule(missingParent, { submodulePath: 'libs/sub' });
    eq(removed.overview.entries.length, 0, 'gitlink removed even without .gitmodules');
    eq(fs.existsSync(path.join(missingParent, '.gitmodules')), false, 'remove does not invent .gitmodules');
    includes(rawGit(missingParent, ['status', '--porcelain']), 'D  libs/sub', 'removal staged without .gitmodules');

    const configOnly = initRepo(path.join(sandbox, 'config-only'));
    write(configOnly, 'root.txt', 'root\n');
    write(configOnly, '.gitmodules', '[submodule "ghost"]\n\tpath = ghost\n\turl = https://example.com/ghost.git\n');
    commitAll(configOnly, 'config only');
    const ghostOverview = await getSubmoduleOverview(configOnly);
    eq(ghostOverview.entries.length, 1, 'config-only entry listed');
    eq(ghostOverview.entries[0].path, 'ghost', 'config-only path');
    eq(ghostOverview.entries[0].state, 'config-only', 'config-only state');
    eq(ghostOverview.entries[0].gitlinkInIndex, false, 'config-only has no gitlink');
    ok(ghostOverview.entries[0].issues.includes('missing-gitlink'), 'missing-gitlink issue');
    await expectReject(initSubmodules(configOnly, { paths: ['ghost'] }), 'SUBMODULE_NOT_IN_INDEX', 409, 'init config-only entry');
    await expectReject(removeSubmodule(configOnly, { submodulePath: 'ghost' }), 'SUBMODULE_NOT_FOUND', 404, 'remove config-only entry');

    const marker = path.join(sandbox, 'bad-config-ran');
    const badConfig = initRepo(path.join(sandbox, 'bad-config'));
    write(badConfig, 'root.txt', 'root\n');
    commitAll(badConfig, 'root');
    stageGitlink(badConfig, 'libs/sub', subSha1);
    // Keep the malicious .gitmodules in the working tree only: Git itself may
    // refuse to commit an invalid update value, and the service reads the file.
    write(badConfig, '.gitmodules', '[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = ext::sh -c "echo pwned > ' + marker.replace(/\\/g, '/') + '"\n\tupdate = !touch ' + marker.replace(/\\/g, '/') + '\n');
    const badOverview = await getSubmoduleOverview(badConfig);
    eq(badOverview.entries.length, 1, 'bad-config gitlink listed');
    const badEntry = badOverview.entries[0];
    eq(badEntry.configured, true, 'bad-config entry is configured');
    eq(badEntry.urlValid, false, 'ext:: URL marked invalid');
    ok(badEntry.issues.includes('invalid-url'), 'invalid-url issue flagged');
    ok(badEntry.issues.includes('invalid-update'), 'invalid-update issue flagged');
    ok(badOverview.issues.some((issue) => issue.code === 'SUBMODULE_INVALID_URL'), 'top-level invalid URL issue');
    ok(badOverview.issues.some((issue) => issue.code === 'GITMODULES_INVALID_UPDATE'), 'top-level invalid update issue');
    eq(badOverview.summary.invalidUrls, 1, 'summary counts invalid urls');
    const badInit = await expectReject(initSubmodules(badConfig, { paths: ['libs/sub'] }), 'GITMODULES_INVALID_UPDATE', 409, 'invalid update config rejected');
    assertNoLeak(badInit.message, 'invalid update error');
    eq(fs.existsSync(marker), false, 'invalid update command never ran');
    write(badConfig, '.gitmodules', '[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = ext::sh -c "echo pwned > ' + marker.replace(/\\/g, '/') + '"\n');
    const badUrlOverview = await getSubmoduleOverview(badConfig);
    ok(badUrlOverview.entries[0].issues.includes('invalid-url'), 'invalid URL issue remains');
    ok(!badUrlOverview.entries[0].issues.includes('invalid-update'), 'invalid update issue cleared');
    const badUrlInit = await expectReject(initSubmodules(badConfig, { paths: ['libs/sub'] }), 'SUBMODULE_INVALID_URL', 400, 'invalid URL rejected');
    assertNoLeak(badUrlInit.message, 'invalid URL error');
    eq(fs.existsSync(marker), false, 'invalid URL command never ran');

    const malformed = initRepo(path.join(sandbox, 'malformed-modules'));
    write(malformed, 'root.txt', 'root\n');
    commitAll(malformed, 'root');
    write(malformed, '.gitmodules', '[submodule "broken"\n\tpath = broken\n');
    const malformedOverview = await getSubmoduleOverview(malformed);
    eq(malformedOverview.hasGitmodules, true, 'malformed .gitmodules exists');
    ok(malformedOverview.issues.some((issue) => issue.code === 'GITMODULES_INVALID'), 'malformed config flagged');
    await expectReject(initSubmodules(malformed, {}), 'GITMODULES_INVALID', 409, 'malformed .gitmodules blocks actions');
  }

  console.log('12 · explicit removal (clean, forced dirty, uninitialized)');
  {
    const removeClone = cloneOf(parent, 'remove-clone');
    await initSubmodules(removeClone, { paths: ['libs/sub'] });
    await updateSubmodules(removeClone, { paths: ['libs/sub'] });
    const before = await getSubmoduleOverview(removeClone);
    eq(before.entries[0].checkedOut, true, 'remove fixture checked out');
    const removed = await removeSubmodule(removeClone, { submodulePath: 'libs/sub' });
    eq(removed.action, 'remove', 'remove action');
    deepEq(removed.paths, ['libs/sub'], 'remove paths');
    eq(removed.removedGitDir, true, 'module git dir cleaned');
    deepEq(removed.warnings, [], 'no removal warnings');
    eq(removed.overview.entries.length, 0, 'entry gone after remove');
    eq(fs.existsSync(path.join(removeClone, 'libs/sub')), false, 'submodule worktree removed');
    eq(fs.existsSync(path.join(removeClone, '.git/modules/libs/sub')), false, '.git/modules entry removed');
    eq(fs.readFileSync(path.join(removeClone, '.gitmodules'), 'utf8').includes('libs/sub'), false, '.gitmodules entry removed');
    eq(rawGit(removeClone, ['ls-files', '--stage']).includes('libs/sub'), false, 'gitlink removed from index');
    const status = rawGit(removeClone, ['status', '--porcelain']);
    ok(status.includes('D  libs/sub'), 'gitlink deletion staged');
    ok(/^[MD]  \.gitmodules$/m.test(status), '.gitmodules update staged');
    rawGit(removeClone, ['commit', '-m', 'remove submodule']);
    eq(tryGit(removeClone, ['ls-files', '--stage']).out.includes('160000'), false, 'removal commits cleanly');

    const dirtyClone = cloneOf(parent, 'dirty-remove-clone');
    await initSubmodules(dirtyClone, { paths: ['libs/sub'] });
    await updateSubmodules(dirtyClone, { paths: ['libs/sub'] });
    write(path.join(dirtyClone, 'libs/sub'), 'a.txt', 'dirty\n');
    write(path.join(dirtyClone, 'libs/sub'), 'extra.txt', 'untracked\n');
    const dirtyOverview = await getSubmoduleOverview(dirtyClone);
    eq(dirtyOverview.entries[0].dirty.dirty, true, 'dirty fixture detected');
    eq(dirtyOverview.entries[0].dirty.untracked, 1, 'untracked file counted');
    await expectReject(removeSubmodule(dirtyClone, { submodulePath: 'libs/sub' }), 'SUBMODULE_DIRTY', 409, 'dirty remove without force');
    ok(fs.existsSync(path.join(dirtyClone, 'libs/sub/a.txt')), 'dirty file survives refused remove');
    ok(fs.existsSync(path.join(dirtyClone, 'libs/sub/extra.txt')), 'untracked file survives refused remove');
    await expectReject(removeSubmodule(dirtyClone, { submodulePath: 'libs/sub', force: 'true' }), 'INVALID_ARGUMENT', 400, 'force must be boolean');
    const forced = await removeSubmodule(dirtyClone, { submodulePath: 'libs/sub', force: true });
    eq(forced.force, true, 'forced removal reported');
    eq(forced.overview.entries.length, 0, 'dirty entry removed with force');
    eq(fs.existsSync(path.join(dirtyClone, 'libs/sub')), false, 'forced removal cleared worktree');
    ok(fs.readFileSync(path.join(dirtyClone, '.gitmodules'), 'utf8').includes('libs/sub') === false, 'forced removal updated .gitmodules');

    const uninitClone = cloneOf(parent, 'uninit-remove-clone');
    const uninitRemoved = await removeSubmodule(uninitClone, { submodulePath: 'libs/sub' });
    eq(uninitRemoved.overview.entries.length, 0, 'uninitialized submodule can be removed');
    eq(fs.existsSync(path.join(uninitClone, '.git/modules/libs/sub')), false, 'uninitialized removal has no module git dir');
    includes(rawGit(uninitClone, ['status', '--porcelain']), 'D  libs/sub', 'uninitialized removal staged');

    await expectReject(removeSubmodule(uninitClone, { submodulePath: 'libs/sub' }), 'SUBMODULE_NOT_FOUND', 404, 'second removal rejected');
    await expectReject(removeSubmodule(uninitClone, { submodulePath: '../evil' }), 'INVALID_SUBMODULE_PATH', 400, 'remove path validation');
    await expectReject(removeSubmodule(uninitClone, {}), 'INVALID_SUBMODULE_PATH', 400, 'remove requires submodulePath');
  }

  console.log('13 · recursion is off by default and requires an explicit opt-in');
  {
    const leafOrigin = initRepo(path.join(sandbox, 'leaf-origin'));
    write(leafOrigin, 'inner.txt', 'inner\n');
    commitAll(leafOrigin, 'leaf c1');
    const midOrigin = initRepo(path.join(sandbox, 'mid-origin'));
    write(midOrigin, 'top.txt', 'top\n');
    commitAll(midOrigin, 'mid root');
    rawGit(midOrigin, ['submodule', 'add', fileUrl(leafOrigin), 'nested']);
    commitAll(midOrigin, 'mid add nested');
    const nestedParent = initRepo(path.join(sandbox, 'nested-parent'));
    write(nestedParent, 'root.txt', 'root\n');
    commitAll(nestedParent, 'nested parent root');
    rawGit(nestedParent, ['submodule', 'add', fileUrl(midOrigin), 'libs/sub']);
    commitAll(nestedParent, 'nested parent add sub');
    const nestedClone = cloneOf(nestedParent, 'nested-clone');
    const initialNested = await getSubmoduleOverview(nestedClone);
    eq(initialNested.entries.length, 1, 'overview lists only top-level gitlinks by default');
    await initSubmodules(nestedClone, { paths: ['libs/sub'] });
    const shallow = await updateSubmodules(nestedClone, { paths: ['libs/sub'] });
    eq(shallow.recursive, false, 'shallow update result is non-recursive');
    eq(fs.existsSync(path.join(nestedClone, 'libs/sub/nested/inner.txt')), false, 'nested submodule is not checked out without recursive opt-in');
    eq(fs.existsSync(path.join(nestedClone, 'libs/sub/nested/.git')), false, 'nested submodule has no git dir after shallow update');
    ok(fs.existsSync(path.join(nestedClone, 'libs/sub/.gitmodules')), 'nested .gitmodules exists after shallow update');

    const nestedRoot = path.join(nestedClone, 'libs/sub');
    const nestedOverview = await getSubmoduleOverview(nestedRoot);
    eq(nestedOverview.entries.length, 1, 'nested repository exposes its own gitlink when opened directly');
    await initSubmodules(nestedRoot, { paths: ['nested'] });
    const deep = await updateSubmodules(nestedClone, { paths: ['libs/sub'], recursive: true });
    eq(deep.recursive, true, 'explicit recursive update reported');
    eq(fs.readFileSync(path.join(nestedClone, 'libs/sub/nested/inner.txt'), 'utf8'), 'inner\n', 'recursive opt-in checks out initialized nested submodule');
    ok(fs.existsSync(path.join(nestedClone, 'libs/sub/nested/.git')), 'nested submodule populated after recursive update');
  }

  console.log('14 · HTTP routes use session-token middleware and sanitize errors');
  {
    const dataDir = path.join(sandbox, 'http-data');
    fs.mkdirSync(dataDir, { recursive: true });
    server = await startTempServer(dataDir);
    const base = 'http://127.0.0.1:' + server.port;
    const bootstrap = await (await fetch(base + '/api/bootstrap')).json();
    const token = bootstrap.sessionToken;
    ok(typeof token === 'string' && token.length >= 32, 'bootstrap returns session token');
    const routeRepo = cloneOf(parent, 'route-repo');
    const overviewResponse = await fetch(base + '/api/submodules?path=' + encodeURIComponent(routeRepo));
    eq(overviewResponse.status, 200, 'GET /api/submodules succeeds');
    const overviewBody = await overviewResponse.json();
    eq(overviewBody.entries[0].state, 'uninitialized', 'route overview lists uninitialized submodule');

    const noToken = await fetch(base + '/api/submodules/init', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: routeRepo, paths: ['libs/sub'] }),
    });
    eq(noToken.status, 403, 'POST without token rejected');
    eq((await noToken.json()).code, 'SESSION_TOKEN_INVALID', 'missing token code');
    eq(tryGit(routeRepo, ['config', '--get', 'submodule.libs/sub.url']).ok, false, 'unauthenticated POST had no effect');

    const authHeaders = { 'content-type': 'application/json', 'x-gitrail-token': token };
    const initResponse = await fetch(base + '/api/submodules/init', { method: 'POST', headers: authHeaders, body: JSON.stringify({ path: routeRepo, paths: ['libs/sub'] }) });
    eq(initResponse.status, 200, 'authenticated init succeeds');
    const initBody = await initResponse.json();
    eq(initBody.ok, true, 'init ok flag');
    eq(initBody.overview.entries[0].registered, true, 'init route registers submodule');

    const badBool = await fetch(base + '/api/submodules/update', { method: 'POST', headers: authHeaders, body: JSON.stringify({ path: routeRepo, paths: ['libs/sub'], recursive: 'true' }) });
    eq(badBool.status, 400, 'non-boolean recursive rejected by route');
    eq((await badBool.json()).code, 'INVALID_ARGUMENT', 'non-boolean recursive code');
    const updateResponse = await fetch(base + '/api/submodules/update', { method: 'POST', headers: authHeaders, body: JSON.stringify({ path: routeRepo, paths: ['libs/sub'] }) });
    eq(updateResponse.status, 200, 'authenticated update succeeds');
    const updateBody = await updateResponse.json();
    eq(updateBody.overview.entries[0].checkedOut, true, 'update route checks out submodule');

    const badPath = await fetch(base + '/api/submodules/update', { method: 'POST', headers: authHeaders, body: JSON.stringify({ path: routeRepo, paths: ['../evil'] }) });
    eq(badPath.status, 400, 'invalid path rejected by route');
    const badPathText = await badPath.text();
    ok(!badPathText.includes(token), 'error response does not leak session token');
    assertNoLeak(badPathText, 'route path error');
    const badPathJson = JSON.parse(badPathText);
    eq(badPathJson.code, 'INVALID_SUBMODULE_PATH', 'route path error code');

    const wrongToken = await fetch(base + '/api/submodules/sync', { method: 'POST', headers: { ...authHeaders, 'x-gitrail-token': 'wrong-token' }, body: JSON.stringify({ path: routeRepo, paths: ['libs/sub'] }) });
    eq(wrongToken.status, 403, 'wrong token rejected');
    eq((await wrongToken.json()).code, 'SESSION_TOKEN_INVALID', 'wrong token code');

    const badForce = await fetch(base + '/api/submodules/remove', { method: 'POST', headers: authHeaders, body: JSON.stringify({ path: routeRepo, submodulePath: 'libs/sub', force: 'false' }) });
    eq(badForce.status, 400, 'string force rejected by route');
    eq((await badForce.json()).code, 'INVALID_ARGUMENT', 'string force error code');
    ok(fs.existsSync(path.join(routeRepo, 'libs/sub/a.txt')), 'rejected remove kept submodule');

    const syncResponse = await fetch(base + '/api/submodules/sync', { method: 'POST', headers: authHeaders, body: JSON.stringify({ path: routeRepo, paths: ['libs/sub'] }) });
    eq(syncResponse.status, 200, 'authenticated sync succeeds');
    const syncBody = await syncResponse.json();
    eq(syncBody.action, 'sync', 'sync route action');
    eq(syncBody.overview.entries[0].urlMismatch, false, 'sync route keeps URL aligned');

    const removeNoToken = await fetch(base + '/api/submodules/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: routeRepo, submodulePath: 'libs/sub' }) });
    eq(removeNoToken.status, 403, 'remove without token rejected');
    const removeResponse = await fetch(base + '/api/submodules/remove', { method: 'POST', headers: authHeaders, body: JSON.stringify({ path: routeRepo, submodulePath: 'libs/sub' }) });
    eq(removeResponse.status, 200, 'authenticated remove succeeds');
    const removeBody = await removeResponse.json();
    eq(removeBody.overview.entries.length, 0, 'remove route clears entry');
    eq(fs.existsSync(path.join(routeRepo, 'libs/sub')), false, 'remove route removed worktree');

    await stopTempServer(server);
    server = null;
  }

  console.log('A2_SUBMODULES_OK checks=' + checks);
} catch (error) {
  console.error('A2 SUBMODULES TEST ERROR', error.stack || error);
  process.exitCode = 1;
} finally {
  await stopTempServer(server);
  for (const key of Object.keys(previousEnv)) {
    if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
  }
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
}
