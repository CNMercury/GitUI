import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createWorktree, listWorktrees, normalizeWorktreePathInput, parseWorktreePorcelain, parseWorktreePorcelainZ,
  pruneWorktrees, redactWorktreeDetail, removeWorktree,
} from '../server/worktrees.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-worktrees-'));
const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
process.env.GIT_CEILING_DIRECTORIES = path.dirname(sandbox);
const emptyGlobal = path.join(sandbox, 'empty.gitconfig');
fs.writeFileSync(emptyGlobal, '');
process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
process.env.GIT_CONFIG_NOSYSTEM = '1';
delete process.env.GITRAIL_GIT_BRIDGE_DIR;

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
}
function samePath(left, right) {
  const normalize = (value) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(left) === normalize(right);
}
async function expectReject(promise, code, label) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(Boolean(caught), 'expected rejection: ' + label + ' (' + code + ')');
  if (caught && code) equal(caught.code, code, 'error code: ' + label);
  return caught;
}
function snapshot(repo) {
  return {
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    branch: git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim(),
    status: git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    staged: git(repo, ['diff', '--cached', '--name-only', '-z']),
  };
}
function assertNoLeak(error, label, extra = []) {
  const text = String(error && error.message || '') + '|' + String(error && error.detail || '');
  ok(!text.toLowerCase().includes(sandbox.toLowerCase()), label + ': error does not contain sandbox path');
  ok(!/[\\\/]/.test(text) || !/(?:[A-Za-z]:[\\\/]|\/(?:Users|Windows|home|tmp)\b)/i.test(text), label + ': error does not contain an absolute path');
  ok(!text.includes('at ' + 'Object.') && !/\n\s+at\s/.test(text), label + ': error has no stack trace');
  for (const secret of extra) ok(!text.includes(secret), label + ': error does not contain secret');
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}
async function startTempServer(dataDir) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '' };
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

try {
  // -------------------------------------------------------------------------
  console.log('1 · porcelain parsing and path validation');
  {
    const sampleLines = [
      'worktree C:/tmp/main repo', 'HEAD ' + 'a'.repeat(40), 'branch refs/heads/main', '',
      'worktree C:/tmp/工作树 一', 'HEAD ' + 'b'.repeat(40), 'branch refs/heads/feat/x', 'locked 占用中', '',
      'worktree C:/tmp/gone', 'HEAD ' + 'b'.repeat(40), 'detached', 'prunable gitdir file points to non-existent location', '',
    ].join('\n');
    const parsed = parseWorktreePorcelain(sampleLines);
    equal(parsed.length, 3, 'line porcelain parses three entries');
    equal(parsed[0].path, 'C:/tmp/main repo', 'line porcelain keeps spaces in path');
    equal(parsed[1].path, 'C:/tmp/工作树 一', 'line porcelain keeps Chinese path');
    equal(parsed[1].branch, 'refs/heads/feat/x', 'line porcelain branch');
    equal(parsed[1].locked, true, 'line porcelain locked flag');
    equal(parsed[1].lockReason, '占用中', 'line porcelain lock reason');
    equal(parsed[2].detached, true, 'line porcelain detached flag');
    equal(parsed[2].prunable, true, 'line porcelain prunable flag');
    equal(parsed[2].prunableReason, 'gitdir file points to non-existent location', 'line porcelain prunable reason');

    const zTokens = [
      'worktree C:/tmp/a b', 'HEAD ' + 'c'.repeat(40), 'branch refs/heads/main', '',
      'worktree C:/tmp/中文 目录', 'HEAD ' + 'd'.repeat(40), 'detached', '',
      'worktree C:/tmp/bare dir', 'HEAD ' + 'e'.repeat(40), 'bare', 'locked', '',
      'worktree C:/tmp/line\nbreak', 'HEAD ' + 'e'.repeat(40), 'prunable gone', '',
    ];
    const parsedZ = parseWorktreePorcelainZ(zTokens.join('\0'));
    equal(parsedZ.length, 4, 'NUL porcelain parses four entries');
    equal(parsedZ[1].path, 'C:/tmp/中文 目录', 'NUL porcelain keeps Chinese path');
    equal(parsedZ[1].detached, true, 'NUL porcelain detached');
    equal(parsedZ[2].bare, true, 'NUL porcelain bare');
    equal(parsedZ[2].locked, true, 'NUL porcelain locked without reason');
    equal(parsedZ[2].lockReason, null, 'NUL porcelain bare locked has no reason');
    equal(parsedZ[3].path, 'C:/tmp/line\nbreak', 'NUL porcelain keeps newline in path');
    equal(parsedZ[3].prunableReason, 'gone', 'NUL porcelain prunable reason');

    const spaced = path.join(sandbox, '合法 路径', '工作树 目录');
    equal(normalizeWorktreePathInput(spaced), path.resolve(spaced), 'absolute path with spaces and Chinese is accepted');
    const forward = spaced.split(path.sep).join('/');
    equal(normalizeWorktreePathInput(forward), path.resolve(spaced), 'forward slash path is normalized');
    equal(normalizeWorktreePathInput('  ' + spaced + '  '), path.resolve(spaced), 'surrounding whitespace is trimmed');
    equal(normalizeWorktreePathInput('~'), path.resolve(os.homedir()), 'bare tilde expands to home');
    for (const bad of ['', '   ', 'relative/path', 'a\0b', 'bad\npath', 'x'.repeat(1100), '~someone/work']) {
      await expectReject(Promise.resolve().then(() => normalizeWorktreePathInput(bad)), 'INVALID_WORKTREE_PATH', 'invalid path ' + JSON.stringify(bad.slice(0, 20)));
    }
    await expectReject(Promise.resolve().then(() => normalizeWorktreePathInput(42)), 'INVALID_WORKTREE_PATH', 'non-string path');
    await expectReject(Promise.resolve().then(() => normalizeWorktreePathInput(path.parse(sandbox).root)), 'INVALID_WORKTREE_PATH', 'filesystem root rejected');
    if (process.platform === 'win32') {
      await expectReject(Promise.resolve().then(() => normalizeWorktreePathInput('C:relative')), 'INVALID_WORKTREE_PATH', 'drive-relative path rejected');
      await expectReject(Promise.resolve().then(() => normalizeWorktreePathInput('C:\\work\\trailing. ')), 'INVALID_WORKTREE_PATH', 'trailing dot/space rejected');
    }

    const redacted = redactWorktreeDetail("fatal: 'C:/Users/张三/My Repo' /home/alice/work and \\\\server\\share\\dir failed");
    ok(!redacted.includes('C:/Users'), 'Windows absolute path redacted');
    ok(!redacted.includes('My Repo'), 'quoted Windows path with spaces fully redacted');
    ok(!redacted.includes('/home/alice'), 'POSIX absolute path redacted');
    ok(!redacted.includes('server\\share'), 'UNC path redacted');
    ok(redacted.includes('<路径>'), 'redaction marker present');
    const quotedPosix = redactWorktreeDetail("fatal: '/home/al ice/My Work' and '/tmp/中文 目录' failed");
    ok(!quotedPosix.includes('al ice') && !quotedPosix.includes('My Work') && !quotedPosix.includes('中文 目录'), 'quoted POSIX paths with spaces and Chinese fully redacted');
  }

  // -------------------------------------------------------------------------
  console.log('2 · list and create (new branch, existing branch, spaces + Chinese)');
  const repo = path.join(sandbox, 'main repo 主仓库');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Worktree Test']);
  git(repo, ['config', 'user.email', 'worktree@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# worktree test\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['branch', 'feature/existing']);
  const mainHead = git(repo, ['rev-parse', 'HEAD']).trim();
  const baseline = snapshot(repo);

  const initial = await listWorktrees(repo);
  equal(initial.worktrees.length, 1, 'initial list has only main worktree');
  const mainEntry = initial.worktrees[0];
  equal(mainEntry.isMain, true, 'first entry is main');
  equal(mainEntry.isCurrent, true, 'main is current when opened from main');
  equal(mainEntry.branch, 'main', 'main branch name');
  equal(mainEntry.head, mainHead, 'main full head hash');
  equal(mainEntry.short, mainHead.slice(0, 7), 'main short head hash');
  equal(mainEntry.exists, true, 'main directory exists');
  equal(mainEntry.dirty, false, 'main starts clean');
  equal(mainEntry.locked, false, 'main starts unlocked');
  equal(mainEntry.counts.changed, 0, 'main change count zero');
  equal(initial.prunableCount, 0, 'nothing prunable initially');
  ok(samePath(initial.mainPath, repo), 'mainPath matches repo');
  ok(samePath(initial.currentPath, repo), 'currentPath matches repo');

  const newWtPath = path.join(sandbox, '工作树 新分支');
  const created = await createWorktree(repo, { target: newWtPath, mode: 'new', branch: 'feat/new-branch', startPoint: 'HEAD' });
  ok(created.worktree, 'create returns the created worktree');
  equal(created.worktree.branch, 'feat/new-branch', 'created worktree is on new branch');
  equal(created.worktree.head, mainHead, 'new branch starts at HEAD');
  equal(created.worktree.isMain, false, 'new worktree is linked');
  equal(created.worktree.isCurrent, false, 'new worktree is not the window current repo');
  equal(created.worktree.exists, true, 'new worktree directory exists');
  ok(fs.existsSync(path.join(newWtPath, 'README.md')), 'new worktree is checked out with files');
  ok(created.worktree.path.includes('工作树 新分支'), 'created path keeps Chinese and spaces');
  ok(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/new-branch']) !== null, 'new branch exists');
  equal(snapshot(repo).head, baseline.head, 'creating a worktree does not move current HEAD');
  equal(snapshot(repo).branch, baseline.branch, 'creating a worktree does not switch current branch');
  equal(snapshot(repo).status, baseline.status, 'creating a worktree does not dirty current status');
  equal(snapshot(repo).staged, baseline.staged, 'creating a worktree does not touch current index');

  const fromExistingRefPath = path.join(sandbox, '从已有分支 起点');
  const fromBranch = await createWorktree(repo, { target: fromExistingRefPath, mode: 'new', branch: 'feat/from-existing', startPoint: 'feature/existing' });
  equal(fromBranch.worktree.branch, 'feat/from-existing', 'new branch from existing start point');
  equal(fromBranch.worktree.head, mainHead, 'start point branch tip is used as base');

  const existingWtPath = path.join(sandbox, '已有分支 工作树 空格');
  const existing = await createWorktree(repo, { target: existingWtPath, mode: 'existing', branch: 'feature/existing' });
  equal(existing.worktree.branch, 'feature/existing', 'existing branch worktree attaches to branch');
  equal(existing.worktree.detached, false, 'existing branch worktree is not detached');
  equal(existing.worktree.head, mainHead, 'existing branch head is unchanged');
  ok(existing.worktree.path.includes('已有分支 工作树 空格'), 'existing branch worktree path keeps spaces and Chinese');
  equal(snapshot(repo).head, baseline.head, 'existing-branch worktree creation leaves HEAD alone');
  equal(snapshot(repo).branch, baseline.branch, 'existing-branch worktree creation leaves branch alone');
  equal(snapshot(repo).status, baseline.status, 'existing-branch worktree creation leaves status alone');

  const listed = await listWorktrees(repo);
  equal(listed.worktrees.length, 4, 'list shows main + three linked worktrees');
  equal(listed.worktrees.filter((item) => item.isMain).length, 1, 'exactly one main worktree');
  equal(listed.worktrees.filter((item) => item.isCurrent).length, 1, 'exactly one current worktree');
  const listedExisting = listed.worktrees.find((item) => samePath(item.path, existingWtPath));
  ok(listedExisting, 'existing branch worktree appears in list');
  equal(listedExisting.branch, 'feature/existing', 'listed branch matches');
  equal(listedExisting.dirty, false, 'fresh worktree is clean');
  equal(listedExisting.counts.changed, 0, 'fresh worktree counts zero');

  // -------------------------------------------------------------------------
  console.log('3 · create validation and refusals');
  {
    const safeTarget = path.join(sandbox, 'never created');
    let error = await expectReject(createWorktree(repo, { target: safeTarget, mode: 'existing', branch: 'main' }), 'WORKTREE_BRANCH_IN_USE', 'existing branch already checked out in main');
    assertNoLeak(error, 'branch-in-use');
    ok(!fs.existsSync(safeTarget), 'rejected branch-in-use creates no directory');
    error = await expectReject(createWorktree(repo, { target: safeTarget, mode: 'existing', branch: 'feature/existing' }), 'WORKTREE_BRANCH_IN_USE', 'existing branch already checked out in linked worktree');
    assertNoLeak(error, 'branch-in-use-linked');
    await expectReject(createWorktree(repo, { target: safeTarget, mode: 'existing', branch: 'no/such-branch' }), 'BRANCH_NOT_FOUND', 'existing branch must exist');
    await expectReject(createWorktree(repo, { target: safeTarget, mode: 'new', branch: 'feature/existing' }), 'BRANCH_EXISTS', 'new branch name must be free');
    for (const bad of ['bad name', 'a..b', 'HEAD', '-dash', 'x.lock', 'a//b', '']) {
      await expectReject(createWorktree(repo, { target: safeTarget, mode: 'new', branch: bad }), 'INVALID_BRANCH_NAME', 'invalid branch name ' + JSON.stringify(bad));
    }
    await expectReject(createWorktree(repo, { target: safeTarget, mode: 'new', branch: 'feat/x', startPoint: 'no-such-branch' }), 'START_POINT_NOT_FOUND', 'start point must exist');
    await expectReject(createWorktree(repo, { target: safeTarget, mode: 'new', branch: 'feat/x', startPoint: '-bad' }), 'INVALID_BRANCH_NAME', 'start point is validated');
    await expectReject(createWorktree(repo, { target: safeTarget, mode: 'bogus', branch: 'feat/x' }), 'INVALID_WORKTREE_MODE', 'mode is validated');
    await expectReject(createWorktree(repo, { target: 'relative/wt', mode: 'new', branch: 'feat/x' }), 'INVALID_WORKTREE_PATH', 'relative target rejected');
    await expectReject(createWorktree(repo, { target: safeTarget, branch: 'feat/x' }), 'INVALID_WORKTREE_MODE', 'missing mode rejected');
    error = await expectReject(createWorktree(repo, { target: path.join(repo, 'nested-wt'), mode: 'new', branch: 'feat/nested' }), 'WORKTREE_PATH_INSIDE_REPO', 'target inside main repo rejected');
    assertNoLeak(error, 'inside-repo');
    await expectReject(createWorktree(repo, { target: path.join(existingWtPath, 'inner'), mode: 'new', branch: 'feat/nested' }), 'WORKTREE_PATH_INSIDE_REPO', 'target inside linked worktree rejected');
    await expectReject(createWorktree(repo, { target: sandbox, mode: 'new', branch: 'feat/existing-dir' }), 'WORKTREE_PATH_EXISTS', 'existing path rejected');
    ok(!fs.existsSync(path.join(repo, 'nested-wt')), 'rejected nested target is not created');
    const emptyRepo = path.join(sandbox, 'empty repo');
    fs.mkdirSync(emptyRepo, { recursive: true });
    git(emptyRepo, ['init', '-q', '-b', 'main']);
    await expectReject(createWorktree(emptyRepo, { target: path.join(sandbox, 'empty wt'), mode: 'new', branch: 'feat/x' }), 'EMPTY_REPOSITORY', 'empty repository cannot create worktree');
    ok(!fs.existsSync(path.join(sandbox, 'empty wt')), 'empty repository rejection creates nothing');
  }

  // -------------------------------------------------------------------------
  console.log('4 · dirty status and safe removal gates');
  {
    ok(!fs.existsSync(path.join(sandbox, 'never created')), 'no rejected create left a worktree behind');
    fs.writeFileSync(path.join(existingWtPath, 'untracked 文件.txt'), 'dirty\n', 'utf8');
    fs.appendFileSync(path.join(existingWtPath, 'README.md'), 'modified\n', 'utf8');
    const dirtyList = await listWorktrees(repo);
    const dirtyEntry = dirtyList.worktrees.find((item) => samePath(item.path, existingWtPath));
    equal(dirtyEntry.dirty, true, 'untracked + modified worktree reports dirty');
    ok(dirtyEntry.counts.changed >= 2, 'dirty worktree counts all changed files');
    equal(dirtyEntry.counts.untracked, 1, 'untracked count reported');
    equal(dirtyEntry.counts.unstaged, 1, 'unstaged count reported');
    equal(snapshot(repo).status, baseline.status, 'reading another worktree status never dirties the current repo');
    equal(snapshot(repo).head, baseline.head, 'reading status leaves current HEAD unchanged');
    ok(!fs.existsSync(path.join(repo, '.git', 'index.lock')), 'reading status leaves no index.lock in main repo');
    ok(!fs.existsSync(path.join(existingWtPath, '.git', 'index.lock')) && !fs.existsSync(path.join(repo, '.git', 'worktrees', 'index.lock')), 'no stray lock files expected');

    let error = await expectReject(removeWorktree(repo, { worktree: existingWtPath, force: false }), 'WORKTREE_DIRTY', 'dirty worktree needs confirmation');
    assertNoLeak(error, 'dirty-remove');
    ok(fs.existsSync(existingWtPath), 'dirty worktree is kept without force');
    error = await expectReject(removeWorktree(repo, { worktree: existingWtPath, force: 'yes' }), 'WORKTREE_DIRTY', 'only boolean true counts as force');
    ok(fs.existsSync(existingWtPath), 'string force does not bypass dirty gate');
    const removedDirty = await removeWorktree(repo, { worktree: existingWtPath, force: true });
    equal(removedDirty.removed.wasDirty, true, 'forced removal reports prior dirty state');
    equal(removedDirty.removed.branch, 'feature/existing', 'forced removal reports branch');
    ok(!fs.existsSync(existingWtPath), 'forced removal deletes the worktree directory');
    ok(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature/existing']) !== null, 'branch survives worktree removal');
    equal(git(repo, ['show-ref', '--hash', 'refs/heads/feature/existing']).trim(), mainHead, 'branch tip survives forced worktree removal');
    equal(snapshot(repo).head, baseline.head, 'removal does not change current HEAD');
    equal(snapshot(repo).branch, baseline.branch, 'removal does not change current branch');
    equal(snapshot(repo).status, baseline.status, 'removal does not change current status');

    // Staged-only changes must also count as dirty.
    const stagedPath = path.join(sandbox, 'staged only 工作树');
    await createWorktree(repo, { target: stagedPath, mode: 'new', branch: 'feat/staged' });
    fs.writeFileSync(path.join(stagedPath, 'staged.txt'), 'staged\n', 'utf8');
    git(stagedPath, ['add', 'staged.txt']);
    const stagedEntry = (await listWorktrees(repo)).worktrees.find((item) => samePath(item.path, stagedPath));
    equal(stagedEntry.dirty, true, 'staged-only worktree reports dirty');
    equal(stagedEntry.counts.staged, 1, 'staged count reported');
    await expectReject(removeWorktree(repo, { worktree: stagedPath, force: false }), 'WORKTREE_DIRTY', 'staged-only worktree needs confirmation');
    await removeWorktree(repo, { worktree: stagedPath, force: true });
    ok(!fs.existsSync(stagedPath), 'staged-only worktree removed with force');

    // Clean worktree removes without force.
    const cleanPath = path.join(sandbox, 'clean 工作树');
    await createWorktree(repo, { target: cleanPath, mode: 'new', branch: 'feat/clean' });
    const removedClean = await removeWorktree(repo, { worktree: cleanPath, force: false });
    equal(removedClean.removed.wasDirty, false, 'clean removal reports clean');
    ok(!fs.existsSync(cleanPath), 'clean worktree removed without force');
    ok(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/clean']) !== null, 'clean worktree branch kept');
  }

  // -------------------------------------------------------------------------
  console.log('5 · main and current worktree removal refused');
  {
    const list = await listWorktrees(repo);
    const main = list.worktrees.find((item) => item.isMain);
    let error = await expectReject(removeWorktree(repo, { worktree: main.path, force: true }), 'WORKTREE_MAIN', 'main worktree refused even with force');
    assertNoLeak(error, 'remove-main');
    ok(fs.existsSync(repo), 'main worktree still exists after refusal');
    ok(fs.existsSync(path.join(repo, 'README.md')), 'main worktree files still exist');
    equal(snapshot(repo).head, baseline.head, 'main HEAD unchanged after refused removal');

    // Open the window from the from-existing linked worktree: main is still
    // refused, the current linked worktree is refused, other worktrees can be removed.
    const linked = await listWorktrees(fromExistingRefPath);
    ok(linked.worktrees.some((item) => item.isCurrent && samePath(item.path, fromExistingRefPath)), 'linked window marks itself current');
    ok(samePath(linked.worktrees.find((item) => item.isMain).path, repo), 'linked window still lists main first');
    const mainFromLinked = linked.worktrees.find((item) => item.isMain);
    await expectReject(removeWorktree(fromExistingRefPath, { worktree: mainFromLinked.path, force: true }), 'WORKTREE_MAIN', 'main refused when window is a linked worktree');
    await expectReject(removeWorktree(fromExistingRefPath, { worktree: fromExistingRefPath, force: true }), 'WORKTREE_CURRENT', 'current linked worktree refused');
    ok(fs.existsSync(fromExistingRefPath), 'current linked worktree still exists');
    ok(fs.existsSync(path.join(fromExistingRefPath, 'README.md')), 'current linked worktree files intact');
    const removedLinked = await removeWorktree(repo, { worktree: fromExistingRefPath, force: false });
    equal(removedLinked.removed.branch, 'feat/from-existing', 'main window can remove another clean linked worktree');
    ok(!(await listWorktrees(repo)).worktrees.some((item) => samePath(item.path, fromExistingRefPath)), 'other linked worktree record removed');
    ok(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/from-existing']) !== null, 'other linked worktree branch survives');
    await expectReject(removeWorktree(repo, { worktree: path.join(sandbox, 'not a worktree'), force: true }), 'WORKTREE_NOT_FOUND', 'unknown worktree path rejected');
    await expectReject(removeWorktree(repo, { worktree: 'relative/path', force: true }), 'INVALID_WORKTREE_PATH', 'relative removal path rejected');
    await expectReject(removeWorktree(repo, { worktree: 123, force: true }), 'INVALID_WORKTREE_PATH', 'non-string removal path rejected');
  }

  // -------------------------------------------------------------------------
  console.log('6 · locked worktrees require explicit force');
  {
    const lockedPath = path.join(sandbox, 'locked 工作树');
    await createWorktree(repo, { target: lockedPath, mode: 'new', branch: 'feat/locked' });
    git(repo, ['worktree', 'lock', '--reason', '占用测试', lockedPath]);
    const entry = (await listWorktrees(repo)).worktrees.find((item) => samePath(item.path, lockedPath));
    equal(entry.locked, true, 'locked flag listed');
    equal(entry.lockReason, '占用测试', 'lock reason listed');
    equal(entry.dirty, false, 'locked clean worktree still reports status');
    let error = await expectReject(removeWorktree(repo, { worktree: lockedPath, force: false }), 'WORKTREE_LOCKED', 'locked worktree refused without confirmation');
    assertNoLeak(error, 'locked-remove');
    ok(fs.existsSync(lockedPath), 'locked worktree kept without force');
    error = await expectReject(removeWorktree(repo, { worktree: lockedPath, force: null }), 'WORKTREE_LOCKED', 'null force does not unlock');
    const removed = await removeWorktree(repo, { worktree: lockedPath, force: true });
    equal(removed.removed.wasLocked, true, 'forced removal reports locked state');
    ok(!fs.existsSync(lockedPath), 'locked worktree removed with confirmed force');
    ok(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/locked']) !== null, 'locked worktree branch survives');

    const lockedDirtyPath = path.join(sandbox, 'locked dirty 工作树');
    await createWorktree(repo, { target: lockedDirtyPath, mode: 'new', branch: 'feat/locked-dirty' });
    git(repo, ['worktree', 'lock', '--reason', '脏且锁定', lockedDirtyPath]);
    fs.writeFileSync(path.join(lockedDirtyPath, 'change.txt'), 'x\n', 'utf8');
    await expectReject(removeWorktree(repo, { worktree: lockedDirtyPath, force: false }), 'WORKTREE_LOCKED', 'locked+dirty refused first for lock');
    const removedLockedDirty = await removeWorktree(repo, { worktree: lockedDirtyPath, force: true });
    equal(removedLockedDirty.removed.wasDirty, true, 'locked+dirty forced removal reports dirty');
    equal(removedLockedDirty.removed.wasLocked, true, 'locked+dirty forced removal reports locked');
    ok(!fs.existsSync(lockedDirtyPath), 'locked+dirty worktree removed with double force');
  }

  // -------------------------------------------------------------------------
  console.log('7 · detached listing and missing-path prune');
  {
    const detachedPath = path.join(sandbox, 'detached 工作树');
    git(repo, ['worktree', 'add', '--detach', detachedPath, mainHead]);
    const detachedEntry = (await listWorktrees(repo)).worktrees.find((item) => samePath(item.path, detachedPath));
    ok(detachedEntry, 'detached worktree listed');
    equal(detachedEntry.detached, true, 'detached flag listed');
    equal(detachedEntry.branch, null, 'detached worktree has no branch');
    equal(detachedEntry.head, mainHead, 'detached worktree head');
    equal(detachedEntry.dirty, false, 'detached worktree clean');
    await removeWorktree(repo, { worktree: detachedPath, force: false });
    ok(!fs.existsSync(detachedPath), 'clean detached worktree removable');

    const missingPath = path.join(sandbox, 'missing 工作树');
    await createWorktree(repo, { target: missingPath, mode: 'new', branch: 'feat/missing' });
    fs.rmSync(missingPath, { recursive: true, force: true });
    const afterDelete = await listWorktrees(repo);
    const missingEntry = afterDelete.worktrees.find((item) => samePath(item.path, missingPath));
    equal(missingEntry.exists, false, 'missing directory detected');
    equal(missingEntry.dirty, null, 'missing worktree has unknown dirty state');
    ok(afterDelete.prunableCount >= 1, 'missing-unlocked entry counted as prunable');
    let error = await expectReject(removeWorktree(repo, { worktree: missingPath, force: true }), 'WORKTREE_MISSING', 'missing path refused for remove even with force');
    assertNoLeak(error, 'missing-remove');
    ok(!fs.existsSync(missingPath), 'missing path removal creates nothing');

    const lockedMissingPath = path.join(sandbox, 'locked missing 工作树');
    await createWorktree(repo, { target: lockedMissingPath, mode: 'new', branch: 'feat/locked-missing' });
    git(repo, ['worktree', 'lock', '--reason', '先别清理', lockedMissingPath]);
    fs.rmSync(lockedMissingPath, { recursive: true, force: true });
    const beforePrune = await listWorktrees(repo);
    const lockedMissing = beforePrune.worktrees.find((item) => samePath(item.path, lockedMissingPath));
    equal(lockedMissing.exists, false, 'locked missing directory detected');
    equal(lockedMissing.locked, true, 'locked missing entry still flagged locked');
    await expectReject(removeWorktree(repo, { worktree: lockedMissingPath, force: true }), 'WORKTREE_MISSING', 'locked missing path refused for remove');

    const pruned = await pruneWorktrees(repo);
    ok(pruned.pruned.some((item) => samePath(item.path, missingPath)), 'prune reports the unlocked missing worktree');
    ok(!pruned.pruned.some((item) => samePath(item.path, lockedMissingPath)), 'prune leaves locked missing worktree alone');
    const afterPrune = await listWorktrees(repo);
    ok(!afterPrune.worktrees.some((item) => samePath(item.path, missingPath)), 'pruned entry gone from list');
    ok(afterPrune.worktrees.some((item) => samePath(item.path, lockedMissingPath)), 'locked missing entry remains listed');
    ok(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/missing']) !== null, 'prune keeps branches');
    ok(!fs.existsSync(missingPath), 'prune does not create directories');
    equal(afterPrune.worktrees.filter((item) => !item.locked && !item.exists).length, 0, 'no unlocked missing entries remain');

    // After manual unlock, the same entry can be pruned.
    git(repo, ['worktree', 'unlock', lockedMissingPath]);
    const prunedAgain = await pruneWorktrees(repo);
    ok(prunedAgain.pruned.some((item) => samePath(item.path, lockedMissingPath)), 'unlocked missing entry can be pruned');
    const stable = await pruneWorktrees(repo);
    equal(stable.pruned.length, 0, 'prune with no candidates is a no-op');
    equal(snapshot(repo).head, baseline.head, 'prune leaves current HEAD unchanged');
    equal(snapshot(repo).branch, baseline.branch, 'prune leaves current branch unchanged');
    equal(snapshot(repo).status, baseline.status, 'prune leaves current status unchanged');

    // A prunable branch can be checked out again after pruning.
    const reusedPath = path.join(sandbox, 'reused 工作树');
    const reused = await createWorktree(repo, { target: reusedPath, mode: 'existing', branch: 'feat/missing' });
    equal(reused.worktree.branch, 'feat/missing', 'pruned branch can be checked out again');
  }

  // -------------------------------------------------------------------------
  console.log('8 · concurrent creates serialize on the common git dir');
  {
    const [first, second] = await Promise.all([
      createWorktree(repo, { target: path.join(sandbox, '并发 一'), mode: 'new', branch: 'feat/parallel-1' }),
      createWorktree(repo, { target: path.join(sandbox, '并发 二'), mode: 'new', branch: 'feat/parallel-2' }),
    ]);
    equal(first.worktree.branch, 'feat/parallel-1', 'first concurrent create succeeded');
    equal(second.worktree.branch, 'feat/parallel-2', 'second concurrent create succeeded');
    const current = await listWorktrees(repo);
    ok(current.worktrees.some((item) => samePath(item.path, first.worktree.path)), 'first concurrent worktree listed');
    ok(current.worktrees.some((item) => samePath(item.path, second.worktree.path)), 'second concurrent worktree listed');
    const before = snapshot(repo);
    equal(before.head, baseline.head, 'concurrent creates leave current HEAD unchanged');
    equal(before.status, baseline.status, 'concurrent creates leave current status unchanged');
  }

  // -------------------------------------------------------------------------
  console.log('9 · HTTP routes: session token, validation, no leaks');
  {
    const dataDir = path.join(sandbox, 'http-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const server = await startTempServer(dataDir);
    const base = 'http://127.0.0.1:' + server.port;
    try {
      const boot = await (await fetch(base + '/api/bootstrap')).json();
      const token = boot.sessionToken;
      ok(typeof token === 'string' && token.length >= 32, 'bootstrap exposes a session token');

      const listResponse = await fetch(base + '/api/worktrees?path=' + encodeURIComponent(repo));
      equal(listResponse.status, 200, 'GET worktrees is allowed without a token (read-only)');
      const listJson = await listResponse.json();
      ok(listJson.worktrees.length >= 2, 'GET worktrees returns current worktrees');
      ok(listJson.worktrees.some((item) => item.isMain), 'GET worktrees marks main');

      const target = path.join(sandbox, 'http 工作树 空格');
      const payload = { path: repo, target, mode: 'new', branch: 'feat/http', startPoint: 'HEAD' };
      const denied = await fetch(base + '/api/worktrees/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      equal(denied.status, 403, 'create without token is rejected');
      equal((await denied.json()).code, 'SESSION_TOKEN_INVALID', 'create without token code');
      ok(!fs.existsSync(target), 'unauthorized create does not create a directory');
      const wrong = await fetch(base + '/api/worktrees/create', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitrail-token': token + 'x' }, body: JSON.stringify(payload) });
      equal(wrong.status, 403, 'create with wrong token is rejected');
      const deniedRemove = await fetch(base + '/api/worktrees/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: repo, worktree: listJson.mainPath, force: true }) });
      equal(deniedRemove.status, 403, 'remove without token is rejected');
      ok(fs.existsSync(repo), 'unauthorized remove keeps main worktree');
      const deniedPrune = await fetch(base + '/api/worktrees/prune', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: repo }) });
      equal(deniedPrune.status, 403, 'prune without token is rejected');

      const headers = { 'content-type': 'application/json', 'x-gitrail-token': token };
      const createdResponse = await fetch(base + '/api/worktrees/create', { method: 'POST', headers, body: JSON.stringify(payload) });
      const createdText = await createdResponse.text();
      equal(createdResponse.status, 200, 'authorized create succeeds: ' + createdText.slice(0, 200));
      const createdJson = JSON.parse(createdText);
      equal(createdJson.ok, true, 'create response ok');
      equal(createdJson.worktree.branch, 'feat/http', 'create response carries worktree');
      ok(fs.existsSync(path.join(target, 'README.md')), 'HTTP-created worktree is checked out');
      equal(snapshot(repo).head, baseline.head, 'HTTP create leaves current repo HEAD unchanged');
      equal(snapshot(repo).branch, baseline.branch, 'HTTP create leaves current repo branch unchanged');
      equal(snapshot(repo).status, baseline.status, 'HTTP create leaves current repo status unchanged');

      const mainRemove = await fetch(base + '/api/worktrees/remove', { method: 'POST', headers, body: JSON.stringify({ path: repo, worktree: listJson.mainPath, force: true }) });
      equal(mainRemove.status, 409, 'HTTP main removal refused');
      const mainRemoveText = await mainRemove.text();
      equal(JSON.parse(mainRemoveText).code, 'WORKTREE_MAIN', 'HTTP main removal error code');
      ok(!mainRemoveText.toLowerCase().includes(sandbox.toLowerCase()), 'HTTP remove error does not leak sandbox path');
      ok(!mainRemoveText.includes(token), 'HTTP remove error does not leak session token');
      ok(!mainRemoveText.includes('    at '), 'HTTP remove error does not leak stack trace');
      const mainRemoveJson = JSON.parse(mainRemoveText);
      equal(mainRemoveJson.detail, null, 'HTTP refusal has no raw Git detail to leak');

      const badBranch = await fetch(base + '/api/worktrees/create', { method: 'POST', headers, body: JSON.stringify({ path: repo, target: path.join(sandbox, 'bad branch wt'), mode: 'new', branch: 'bad..name' }) });
      equal(badBranch.status, 400, 'HTTP invalid branch rejected');
      const badBranchText = await badBranch.text();
      equal(JSON.parse(badBranchText).code, 'INVALID_BRANCH_NAME', 'HTTP invalid branch code');
      ok(!badBranchText.toLowerCase().includes(sandbox.toLowerCase()), 'HTTP invalid branch error has no path');
      ok(!badBranchText.includes(token), 'HTTP invalid branch error has no token');

      const relative = await fetch(base + '/api/worktrees/create', { method: 'POST', headers, body: JSON.stringify({ path: repo, target: 'relative/wt', mode: 'new', branch: 'feat/http-relative' }) });
      equal(relative.status, 400, 'HTTP relative target rejected');
      equal((await relative.json()).code, 'INVALID_WORKTREE_PATH', 'HTTP relative target code');

      const missingTarget = await fetch(base + '/api/worktrees/create', { method: 'POST', headers, body: JSON.stringify({ path: repo }) });
      equal(missingTarget.status, 400, 'HTTP create without target fields rejected');
      equal((await missingTarget.json()).code, 'INVALID_WORKTREE_MODE', 'HTTP empty payload has a validation code');

      const removeResponse = await fetch(base + '/api/worktrees/remove', { method: 'POST', headers, body: JSON.stringify({ path: repo, worktree: target, force: false }) });
      equal(removeResponse.status, 200, 'HTTP remove clean worktree succeeds');
      ok(!fs.existsSync(target), 'HTTP removed worktree directory gone');
      const pruneResponse = await fetch(base + '/api/worktrees/prune', { method: 'POST', headers, body: JSON.stringify({ path: repo }) });
      equal(pruneResponse.status, 200, 'HTTP prune succeeds');
      equal((await pruneResponse.json()).ok, true, 'HTTP prune ok');
    } catch (error) {
      console.error(server.logs);
      throw error;
    } finally {
      await stopTempServer(server);
    }
  }

  console.log('WORKTREES_OK checks=' + checks);
} finally {
  if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
