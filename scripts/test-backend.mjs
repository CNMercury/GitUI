import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as g from '../server/git.mjs';
import { createSearchCache } from '../server/search-cache.mjs';
import { initRepository, cloneRepository } from '../server/repos.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = path.join(ROOT, 'demo-repo');
const ORIGIN = path.join(ROOT, 'demo-origin.git');
const SANDBOX = path.join(ROOT, '.test-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }

async function fresh(name, clean = true) {
  const dest = path.join(SANDBOX, name);
  fs.cpSync(DEMO, dest, { recursive: true });
  const originCopy = path.join(SANDBOX, name + '-origin.git');
  fs.cpSync(ORIGIN, originCopy, { recursive: true });
  await g.gitOrThrow(dest, ['remote', 'set-url', 'origin', originCopy.split(path.sep).join('/')]);
  if (clean) {
    await g.gitOrThrow(dest, ['reset', '--hard', 'HEAD']);
    await g.gitOrThrow(dest, ['clean', '-fd']);
  }
  return dest;
}

async function write(repo, file, content) {
  const abs = path.join(repo, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

async function expectReject(promise, code) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (code) eq(caught.code, code, 'error code');
  return caught;
}

console.log('0 · bounded read-only search reuse');
{
  const cache = createSearchCache({ maxEntries: 2, maxBytes: 1024, ttl: 5000 });
  const full = { commits: [{ hash: 'abc', subject: 'first' }], refs: { abc: ['main'] }, totals: { commits: 1 } };
  const read = (id, version = 'v1') => cache.read(version, id, { skip: 0, limit: 1 });
  eq(read('a'), null);
  cache.write('v1', 'a', full);
  cache.write('v1', 'b', full);
  read('a').commits[0].subject = 'modified';
  eq(read('a').commits[0].subject, 'first', 'reads are independent');
  cache.write('v1', 'c', full);
  eq(read('b'), null, 'oldest query evicted');
  cache.write('v1', 'huge', { ...full, commits: [{ hash: 'abc', subject: 'x'.repeat(2000) }] });
  eq(read('huge'), null, 'oversize entries are not retained');
  eq(read('a', 'v2'), null, 'version switch invalidates previous keys');
  cache.write('v1', 'late', full);
  eq(read('late', 'v2'), null, 'late result cannot replace current snapshot');
  const short = createSearchCache({ ttl: 1 });
  short.read('v1', 'a', {});
  short.write('v1', 'a', full);
  await new Promise((resolve) => setTimeout(resolve, 10));
  eq(short.read('v1', 'a', { skip: 0, limit: 1 }), null, 'idle entries expire');
}
console.log('1 · repository reads');
{
  const info = await g.getRepoInfo(DEMO);
  eq(info.branch, 'main'); eq(info.behind, 1); eq(info.counts.changed, 3); eq(info.counts.staged, 1); eq(info.counts.untracked, 1);
  const hist = await g.getHistory(DEMO, { limit: 100 });
  eq(hist.commits.length, 22); eq(hist.total, 22); eq(hist.hasMore, false);
  ok(hist.commits.some((c) => c.parents.length > 1), 'contains merge commits');
  ok(hist.refs[info.head.hash].some((r) => r.type === 'branch' && r.current), 'head is current branch');
  ok(hist.refs[info.head.hash].some((r) => r.type === 'tag' && r.name === 'v0.3.0'), 'tag ref is mapped');
  const merge = hist.commits.find((c) => c.parents.length > 1);
  const detail = await g.getCommitDetail(DEMO, merge.hash);
  ok(detail.isMerge && detail.parents.length > 1 && detail.files.length > 0 && detail.patch.length > 100, 'merge detail has files and patch');
  const status = await g.getStatus(DEMO);
  eq(status.files.length, 3);
  const stagedDiff = await g.getDiff(DEMO, 'README.md', true);
  ok(stagedDiff.patch.includes('## 接下来') && stagedDiff.staged, 'staged diff works');
  const untracked = await g.getDiff(DEMO, 'docs/roadmap.md', false);
  ok(untracked.untracked && untracked.patch.includes('+## 上半年'), 'untracked diff is synthetic');
  const branches = await g.listBranches(DEMO);
  eq(branches.local.length, 3); eq(branches.remote.length, 2);
  eq(branches.local.find((b) => b.name === 'feature/markdown-export').ahead, 1);
  const tags = await g.listTags(DEMO);
  eq(tags.length, 3);
  ok(tags.every((t) => t.targetSubject), 'all tags have target subject');
  eq(tags.find((t) => t.name === 'v0.3.0').annotated, true);
  eq((await g.listRemotes(DEMO)).length, 1);
  eq((await g.listStashes(DEMO)).length, 0);
  const reflog = await g.getReflog(DEMO, 8);
  ok(reflog.length > 0 && reflog[0].selector === 'HEAD@{0}', 'reflog selectors are numeric');
  ok(!Number.isNaN(Date.parse(reflog[0].date)), 'reflog has a date');
  const scoped = await g.getHistory(DEMO, { limit: 100, scope: 'current' });
  ok(scoped.commits.length < hist.commits.length, 'current branch scope narrows history');
}

console.log('2 · staging, committing, discarding');
{
  const repo = await fresh('commit');
  await write(repo, 'notes/test-note.md', '# Test\n\nA temporary note for validation.\n');
  await g.stageFiles(repo, ['notes/test-note.md']);
  eq((await g.getRepoInfo(repo)).counts.staged, 1);
  const before = await g.getRepoInfo(repo);
  await expectReject(g.commitChanges(repo, { message: 'stale target', amend: true, expectedHead: '0'.repeat(40) }), 'COMMIT_TARGET_CHANGED');
  await expectReject(g.commitChanges(repo, { message: 'stale branch', expectedHead: before.head.hash, expectedBranch: 'other' }), 'COMMIT_TARGET_CHANGED');
  eq((await g.getRepoInfo(repo)).head.hash, before.head.hash, 'stale targets never change HEAD');
  let res = await g.commitChanges(repo, { message: 'test: add validation note', expectedHead: before.head.hash, expectedBranch: before.branch });
  eq(res.subject, 'test: add validation note');
  ok((await g.getCommitDetail(repo, res.hash)).files.some((f) => f.path === 'notes/test-note.md'), 'committed file is in detail');
  res = await g.commitChanges(repo, { message: 'test: reword validation note', amend: true });
  eq(res.subject, 'test: reword validation note');
  await expectReject(g.commitChanges(repo, { message: 'should fail' }), 'NOTHING_STAGED');
  await write(repo, 'notes/test-note.md', '# Changed\n');
  eq((await g.getStatus(repo)).files.length, 1);
  await g.discardFile(repo, 'notes/test-note.md');
  eq((await g.getStatus(repo)).files.length, 0);
  await write(repo, 'scratch.txt', 'untracked');
  await g.discardFile(repo, 'scratch.txt');
  eq(fs.existsSync(path.join(repo, 'scratch.txt')), false);
  await write(repo, 'a.md', 'a\n'); await write(repo, 'b.md', 'b\n');
  await g.stageFiles(repo, ['a.md', 'b.md']);
  eq((await g.getRepoInfo(repo)).counts.staged, 2);
  await g.unstageFiles(repo, ['a.md']);
  eq((await g.getRepoInfo(repo)).counts.staged, 1);
  await g.unstageFiles(repo, []);
  eq((await g.getRepoInfo(repo)).counts.staged, 0);
}

console.log('2b · literal pathspecs and index.lock');
{
  const repo = await fresh('literal-paths');
  await write(repo, '[ab].txt', 'bracket base\n'); await write(repo, 'a.txt', 'a base\n');
  await g.stageFiles(repo, ['[ab].txt', 'a.txt']); await g.commitChanges(repo, { message: 'literal base' });
  await write(repo, '[ab].txt', 'bracket changed\n'); await write(repo, 'a.txt', 'a changed\n');
  await g.stageFiles(repo, ['[ab].txt']);
  let st = await g.getStatus(repo);
  ok(st.files.find((f) => f.path === '[ab].txt')?.staged, 'bracket file is staged');
  ok(!st.files.find((f) => f.path === 'a.txt')?.staged, 'literal pathspec does not stage a.txt');
  await g.unstageFiles(repo, ['[ab].txt']);
  await g.discardFile(repo, '[ab].txt');
  st = await g.getStatus(repo);
  eq(st.files.map((f) => f.path).join(','), 'a.txt', 'literal discard only restores the bracket file');
  await write(repo, '[xy].txt', 'untracked bracket\n'); await write(repo, 'x.txt', 'untracked x\n');
  await g.discardFile(repo, '[xy].txt');
  ok(!fs.existsSync(path.join(repo, '[xy].txt')), 'literal clean removes the selected untracked bracket file');
  ok(fs.existsSync(path.join(repo, 'x.txt')), 'literal clean keeps x.txt');
  const lockRepo = await fresh('index-lock');
  fs.appendFileSync(path.join(lockRepo, 'README.md'), 'lock test\n', 'utf8');
  fs.writeFileSync(path.join(lockRepo, '.git', 'index.lock'), 'locked', 'utf8');
  const locked = await expectReject(g.stageFiles(lockRepo, ['README.md']), 'INDEX_LOCKED');
  eq(locked.status, 409, 'index.lock conflict has 409 status');
  ok(!locked.message.includes('没有权限'), 'index.lock is not reported as permission denied');
  fs.rmSync(path.join(lockRepo, '.git', 'index.lock'), { force: true });
  const boundary = await fresh('diff-boundary');
  await g.gitOrThrow(boundary, ['remote', 'add', 'secret', 'https://user:topsecret@example.invalid/x.git']);
  await expectReject(g.getDiff(boundary, '.git/config', false), 'INVALID_PATH');
  fs.appendFileSync(path.join(boundary, '.gitignore'), '\n.env\n', 'utf8');
  await write(boundary, '.env', 'TOKEN=must-not-leak\n');
  await expectReject(g.getDiff(boundary, '.env', false), 'FILE_NOT_CHANGED');
}

console.log('2c · conflict edge cases and skip');
{
  const repo = await fresh('conflict-delete');
  await g.gitOrThrow(repo, ['switch', '-c', 'delete-side']);
  fs.rmSync(path.join(repo, 'README.md'));
  await g.stageFiles(repo, ['README.md']);
  await g.gitOrThrow(repo, ['commit', '-q', '-m', 'delete README']);
  await g.switchBranch(repo, 'main');
  fs.appendFileSync(path.join(repo, 'README.md'), 'main keeps editing README\n', 'utf8');
  await g.stageFiles(repo, ['README.md']); await g.commitChanges(repo, { message: 'edit README' });
  await expectReject(g.mergeBranch(repo, 'delete-side'), 'CONFLICT');
  ok((await g.getStatus(repo)).files.some((f) => f.conflicted), 'modify/delete merge is conflicted');
  const resolved = await g.resolveConflict(repo, 'README.md', 'theirs');
  ok(resolved.deleted, 'taking the deleted side marks the result as deleted');
  const st = await g.getStatus(repo);
  ok(!st.files.some((f) => f.conflicted) && st.files.some((f) => f.path === 'README.md' && f.staged), 'delete-side conflict is resolved and staged');
  await g.continueOperation(repo);
  eq((await g.getRepoInfo(repo)).operation, null);
}
{
  const repo = await fresh('skip-empty');
  await g.gitOrThrow(repo, ['switch', '-c', 'feature/empty-pick']);
  fs.appendFileSync(path.join(repo, 'README.md'), 'feature side for empty pick\n', 'utf8');
  await g.stageFiles(repo, ['README.md']);
  const picked = await g.commitChanges(repo, { message: 'feature conflict side' });
  await g.switchBranch(repo, 'main');
  fs.appendFileSync(path.join(repo, 'README.md'), 'main side for empty pick\n', 'utf8');
  await g.stageFiles(repo, ['README.md']); await g.commitChanges(repo, { message: 'main conflict side' });
  await expectReject(g.cherryPickCommit(repo, picked.hash), 'CONFLICT');
  await g.resolveConflict(repo, 'README.md', 'ours');
  const empty = await expectReject(g.continueOperation(repo), 'EMPTY_OPERATION');
  eq(empty.status, 409);
  eq((await g.getRepoInfo(repo)).operation?.type, 'cherry-pick');
  await g.skipOperation(repo);
  eq((await g.getRepoInfo(repo)).operation, null);
}

console.log('3 · rollback and undo');
{
  const repo = await fresh('rollback');
  const info = await g.getRepoInfo(repo);
  const oldHead = info.head.hash;
  const hist = await g.getHistory(repo, { limit: 30 });
  const target = hist.commits.find((c) => c.subject === '完善设置面板的说明与无障碍体验').hash;
  await write(repo, 'staged-before-rollback.txt', 'staged before rollback\n');
  await g.stageFiles(repo, ['staged-before-rollback.txt']);
  await g.gitOrThrow(repo, ['tag', info.branch, oldHead]);
  eq((await g.getRepoInfo(repo)).branch, info.branch, 'a tag with the same name does not change the branch identity');
  const beforeRefs = (await g.gitOrThrow(repo, ['show-ref'])).stdout;
  await expectReject(g.rollbackTo(repo, target, 'hard', { expectedHead: target, expectedBranch: info.branch }), 'ROLLBACK_TARGET_CHANGED');
  await expectReject(g.rollbackTo(repo, target, 'mixed', { expectedHead: oldHead, expectedBranch: 'another' }), 'ROLLBACK_TARGET_CHANGED');
  eq((await g.gitOrThrow(repo, ['show-ref'])).stdout, beforeRefs, 'outdated rollback does not change refs, stash or backups');
  ok((await g.getStatus(repo)).files.some((file) => file.path === 'staged-before-rollback.txt' && file.staged), 'outdated rollback preserves staged changes');
  const receipt = await g.rollbackTo(repo, target, 'mixed', { expectedHead: oldHead, expectedBranch: info.branch });
  eq(receipt.oldHead, oldHead); eq(receipt.newHead, target); eq(receipt.mode, 'mixed');
  eq((await g.getRepoInfo(repo)).head.hash, target);
  ok((await g.getStatus(repo)).files.length > 0, 'mixed rollback keeps changes');
  ok(typeof receipt.oldIndexTree === 'string' && receipt.oldIndexTree.length === 40, 'rollback receipt records index tree');
  const undo = await g.undoRollback(repo, { backupRef: receipt.backupRef, expectedHead: receipt.newHead, previousBranch: receipt.previousBranch, mode: receipt.mode, indexTree: receipt.oldIndexTree });
  eq(undo.head, oldHead);
  await g.gitOrThrow(repo, ['tag', '-d', info.branch]);
  eq((await g.getRepoInfo(repo)).head.hash, oldHead);
  const restoredStatus = await g.getStatus(repo);
  ok(restoredStatus.files.some((f) => f.path === 'staged-before-rollback.txt' && f.staged), 'undo restores the original staged index');
  const stale = await g.rollbackTo(repo, target, 'soft');
  await g.gitOrThrow(repo, ['commit', '--allow-empty', '-m', 'post rollback work']);
  await expectReject(g.undoRollback(repo, { backupRef: stale.backupRef, expectedHead: stale.newHead, previousBranch: stale.previousBranch, mode: stale.mode }), 'HEAD_CHANGED');
  await expectReject(g.undoRollback(repo, { backupRef: stale.backupRef, mode: stale.mode }), 'EXPECTED_HEAD_REQUIRED');
  await g.gitOrThrow(repo, ['reset', '--hard', stale.oldHead]);
  await g.gitOrThrow(repo, ['update-ref', '-d', stale.backupRef]);
  await write(repo, 'scratch-hard.txt', 'dirty work\n');
  fs.appendFileSync(path.join(repo, 'README.md'), 'uncommitted hard rollback change\n', 'utf8');
  const hard = await g.rollbackTo(repo, target, 'hard');
  ok(hard.autoStash, 'hard rollback auto-stashes local changes');
  ok(typeof hard.autoStashRef === 'string' && hard.autoStashRef.length >= 40, 'hard rollback records the exact auto stash commit');
  eq((await g.getStatus(repo)).files.length, 0);
  ok((await g.listStashes(repo)).some((s) => s.message.includes('Gitrail 回退前自动备份')), 'auto stash is listed');
  await write(repo, 'after-hard.txt', 'work after rollback must not be lost\n');
  const dangerous = await expectReject(g.undoRollback(repo, { backupRef: hard.backupRef, expectedHead: hard.newHead, previousBranch: hard.previousBranch, mode: hard.mode, autoStash: hard.autoStash, autoStashRef: hard.autoStashRef }), 'UNDO_WOULD_OVERWRITE');
  eq(dangerous.status, 409);
  ok(fs.existsSync(path.join(repo, 'after-hard.txt')), 'dirty work is preserved when automatic undo is refused');
  fs.rmSync(path.join(repo, 'after-hard.txt'));
  await expectReject(g.undoRollback(repo, { backupRef: hard.backupRef, expectedHead: hard.newHead, previousBranch: hard.previousBranch, mode: hard.mode, autoStash: true, autoStashRef: null }), 'AUTO_STASH_REF_REQUIRED');
  const hardUndo = await g.undoRollback(repo, { backupRef: hard.backupRef, expectedHead: hard.newHead, previousBranch: hard.previousBranch, mode: hard.mode, autoStash: hard.autoStash, autoStashRef: hard.autoStashRef });
  eq(hardUndo.restoredAutoStash, true);
  eq((await g.getRepoInfo(repo)).head.hash, oldHead);
  const restoredHard = await g.getStatus(repo);
  ok(restoredHard.files.some((f) => f.path === 'README.md' && f.unstaged), 'hard undo restores the original unstaged edit');
  ok(restoredHard.files.some((f) => f.path === 'scratch-hard.txt' && f.untracked), 'hard undo restores the original untracked file');
  await expectReject(g.rollbackTo(repo, oldHead, 'mixed'), 'ALREADY_AT_TARGET');
}
{
  const repo = await fresh('rollback-branch-guard');
  const oldHead = (await g.getRepoInfo(repo)).head.hash;
  const hist = await g.getHistory(repo, { limit: 30 });
  const target = hist.commits.find((c) => c.subject === '完善设置面板的说明与无障碍体验').hash;
  const receipt = await g.rollbackTo(repo, target, 'soft');
  await g.gitOrThrow(repo, ['switch', '-c', 'investigation']);
  const wrongBranch = await expectReject(g.undoRollback(repo, { backupRef: receipt.backupRef, expectedHead: receipt.newHead, previousBranch: receipt.previousBranch, mode: receipt.mode, indexTree: receipt.oldIndexTree }), 'BRANCH_CHANGED');
  eq(wrongBranch.status, 409);
  await g.switchBranch(repo, 'main');
  await g.undoRollback(repo, { backupRef: receipt.backupRef, expectedHead: receipt.newHead, previousBranch: receipt.previousBranch, mode: receipt.mode, indexTree: receipt.oldIndexTree });
  eq((await g.getRepoInfo(repo)).head.hash, oldHead);
}

console.log('4 · branches, conflicts, merge, rebase');
{
  const repo = await fresh('branches');
  const base = (await g.getRepoInfo(repo)).head.hash;
  await g.createBranch(repo, 'feature/conflict-check', base, true);
  fs.appendFileSync(path.join(repo, 'README.md'), 'feature side\n', 'utf8');
  await g.stageFiles(repo, ['README.md']);
  const featureCommit = await g.commitChanges(repo, { message: 'feature side change' });
  await g.switchBranch(repo, 'main');
  fs.appendFileSync(path.join(repo, 'README.md'), 'main side\n', 'utf8');
  await g.stageFiles(repo, ['README.md']);
  const mainCommit = await g.commitChanges(repo, { message: 'main side change' });
  const err = await expectReject(g.mergeBranch(repo, 'feature/conflict-check'), 'CONFLICT');
  ok(err.status === 409, 'conflict is 409');
  ok((await g.getRepoInfo(repo)).operation.type === 'merge', 'merge state is reported');
  const status = await g.getStatus(repo);
  ok(status.files.some((f) => f.path === 'README.md' && f.conflicted), 'conflict file is flagged');
  await expectReject(g.commitChanges(repo, { message: 'should not commit conflict' }), 'UNRESOLVED_CONFLICTS');
  await g.resolveConflict(repo, 'README.md', 'ours');
  eq((await g.getStatus(repo)).files.some((f) => f.conflicted), false);
  await g.continueOperation(repo);
  eq((await g.getRepoInfo(repo)).operation, null);
  const merged = await g.getCommitDetail(repo, 'HEAD');
  ok(merged.isMerge, 'merge commit created');
  const list = await g.listBranches(repo);
  ok(list.local.find((b) => b.name === 'feature/conflict-check').merged, 'merged branch is marked');
  await expectReject(g.deleteBranch(repo, 'main'), 'CURRENT_BRANCH');
  await g.renameBranch(repo, 'feature/conflict-check', 'feature/conflict-renamed');
  ok((await g.listBranches(repo)).local.some((b) => b.name === 'feature/conflict-renamed'));
  await g.deleteBranch(repo, 'feature/conflict-renamed');
  await g.createBranch(repo, 'feature/abort-me', base, false);
  await g.switchBranch(repo, 'feature/abort-me');
  fs.appendFileSync(path.join(repo, 'README.md'), 'abort side\n', 'utf8');
  await g.stageFiles(repo, ['README.md']); await g.commitChanges(repo, { message: 'abort branch' });
  await g.switchBranch(repo, 'main');
  fs.appendFileSync(path.join(repo, 'README.md'), 'main side again\n', 'utf8');
  await g.stageFiles(repo, ['README.md']); await g.commitChanges(repo, { message: 'main moves again' });
  await expectReject(g.mergeBranch(repo, 'feature/abort-me'), 'CONFLICT');
  const beforeAbort = (await g.getRepoInfo(repo)).head.hash;
  await g.abortOperation(repo);
  eq((await g.getRepoInfo(repo)).operation, null);
  eq((await g.getRepoInfo(repo)).head.hash, beforeAbort);
}
{
  const repo = await fresh('rebase');
  const base = (await g.getRepoInfo(repo)).head.hash;
  await g.createBranch(repo, 'feature/rebase-check', base, true);
  await write(repo, 'rebase-a.txt', 'a\n'); await g.stageFiles(repo, ['rebase-a.txt']); await g.commitChanges(repo, { message: 'rebase: branch commit' });
  await g.switchBranch(repo, 'main');
  await write(repo, 'rebase-b.txt', 'b\n'); await g.stageFiles(repo, ['rebase-b.txt']); await g.commitChanges(repo, { message: 'rebase: main commit' });
  await g.switchBranch(repo, 'feature/rebase-check');
  await g.rebaseBranch(repo, 'main');
  const parents = (await g.getCommitDetail(repo, 'HEAD')).parents;
  eq((await g.getCommitDetail(repo, parents[0])).subject, 'rebase: main commit');
  eq((await g.getRepoInfo(repo)).operation, null);
}

console.log('5 · cherry-pick, revert, tags, stashes');
{
  const repo = await fresh('pick');
  const head = (await g.getRepoInfo(repo)).head.hash;
  await g.createBranch(repo, 'test/cherry', 'HEAD~1', true);
  await g.cherryPickCommit(repo, head);
  eq((await g.getCommitDetail(repo, 'HEAD')).subject, '发布 v0.3.0：打磨写作与键盘体验');
  await g.switchBranch(repo, 'main');
  await g.revertCommit(repo, 'HEAD');
  eq((await g.getRepoInfo(repo)).head.subject, 'Revert "发布 v0.3.0：打磨写作与键盘体验"');
  await g.createTag(repo, { name: 'test-tag', target: 'HEAD', message: 'A test tag' });
  let tags = await g.listTags(repo);
  ok(tags.find((t) => t.name === 'test-tag').annotated, 'annotated tag created');
  ok(tags.find((t) => t.name === 'test-tag').targetSubject.includes('Revert'), 'new tag target subject resolved');
  await expectReject(g.createTag(repo, { name: 'bad name', target: 'HEAD', message: '' }), 'INVALID_TAG_NAME');
  await g.deleteTag(repo, 'test-tag');
  ok(!(await g.listTags(repo)).some((t) => t.name === 'test-tag'), 'tag deleted');
  await expectReject(g.createTag(repo, { name: 'v0.3.0', target: 'HEAD', message: '' }));
}
{
  const repo = await fresh('stash', false);
  await g.createStash(repo, { message: 'wip: writing roadmap', includeUntracked: true });
  eq((await g.getStatus(repo)).files.length, 0);
  const stashes = await g.listStashes(repo);
  eq(stashes.length, 1); ok(stashes[0].message.includes('wip: writing roadmap'));
  const diff = await g.getStashDiff(repo, stashes[0].ref);
  ok(diff.patch.includes('roadmap'), 'stash diff includes untracked file');
  await write(repo, 'incoming.txt', 'newer stash');
  await g.createStash(repo, { message: 'another stash', includeUntracked: true });
  const [newer, original] = await g.listStashes(repo);
  eq(original.hash, stashes[0].hash);
  await expectReject(g.getStashDiff(repo, newer.ref, original.hash), 'STASH_STALE');
  for (const action of ['apply', 'pop', 'drop']) {
    await expectReject(g.stashAction(repo, newer.ref, action, original.hash), 'STASH_STALE');
  }
  eq((await g.listStashes(repo)).length, 2, 'stale actions leave both stashes untouched');
  eq((await g.getStatus(repo)).files.length, 0, 'stale actions leave the worktree untouched');
  await g.stashAction(repo, newer.ref, 'drop', newer.hash);
  await g.stashAction(repo, stashes[0].ref, 'pop', original.hash);
  eq((await g.listStashes(repo)).length, 0);
  eq((await g.getStatus(repo)).files.length, 3);
}

if (process.env.GITRAIL_TEST_SKIP_SYNC === '1') {
  console.log('6 · sync, init, clone SKIPPED (bridge mode lacks Git remote helper named pipes)');
} else {
console.log('6 · sync, init, clone');
{
  const repo = await fresh('sync');
  await g.syncRemote(repo, 'fetch');
  await g.syncRemote(repo, 'pull');
  const info = await g.getRepoInfo(repo);
  eq(info.behind, 0); eq(info.ahead, 0);
  ok(fs.existsSync(path.join(repo, 'CONTRIBUTING.md')), 'pull brought remote file');
  await write(repo, 'local-sync.txt', 'sync\n'); await g.stageFiles(repo, ['local-sync.txt']); await g.commitChanges(repo, { message: 'sync: local commit' });
  eq((await g.getRepoInfo(repo)).ahead, 1);
  await g.syncRemote(repo, 'push');
  eq((await g.getRepoInfo(repo)).ahead, 0);
}
{
  const repo = await fresh('sync-target');
  const backup = path.join(SANDBOX, 'sync-target-backup.git');
  await g.gitOrThrow(SANDBOX, ['init', '--bare', backup]);
  await g.addRemote(repo, 'backup', backup.split(path.sep).join('/'));
  const originBefore = (await g.gitOrThrow(repo, ['rev-parse', 'refs/remotes/origin/main'])).stdout.trim();
  await write(repo, 'targeted-push.txt', 'push only to the chosen remote\n');
  await g.stageFiles(repo, ['targeted-push.txt']);
  const localCommit = await g.commitChanges(repo, { message: 'sync: targeted remote push' });
  const pushed = await g.syncRemote(repo, 'push', 'backup');
  eq(pushed.remote, 'backup');
  eq((await g.gitOrThrow(backup, ['rev-parse', 'refs/heads/main'])).stdout.trim(), localCommit.hash);
  eq((await g.gitOrThrow(repo, ['rev-parse', 'refs/remotes/origin/main'])).stdout.trim(), originBefore);
}
{
  const initPath = path.join(SANDBOX, 'brand-new-repo');
  const { root } = await initRepository(initPath, { initialBranch: 'main' });
  eq((await g.getRepoInfo(root)).empty, true);
  ok((await g.getStatus(root)).files.some((f) => f.path === 'README.md' && f.untracked), 'initial README is untracked');
  await g.stageFiles(root, ['README.md']);
  const first = await g.commitChanges(root, { message: 'initial commit' });
  eq((await g.getRepoInfo(root)).head.hash, first.hash);
  const clonePath = path.join(SANDBOX, 'cloned-demo');
  const cloned = await cloneRepository(ORIGIN.split(path.sep).join('/'), clonePath);
  ok((await g.getRepoInfo(cloned.root)).name === 'cloned-demo', 'clone opens as repository');
  // 已有项目文件的目录也可以就地初始化，保留所有文件且不额外写入 README。
  const projectPath = path.join(SANDBOX, 'existing-project');
  await write(projectPath, 'package.json', '{ "name": "existing-project" }\n');
  await write(projectPath, 'src/index.js', 'console.log(1);\n');
  const projectInit = await initRepository(projectPath, { initialBranch: 'trunk' });
  eq(path.resolve(projectInit.root), path.resolve(projectPath), 'init inside existing folder keeps its root');
  eq(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'), '{ "name": "existing-project" }\n', 'existing files are preserved');
  ok(fs.existsSync(path.join(projectPath, 'src/index.js')), 'existing nested files are preserved');
  ok(!fs.existsSync(path.join(projectPath, 'README.md')), 'existing project folder gets no surprise README');
  const projectInfo = await g.getRepoInfo(projectPath);
  eq(projectInfo.branch, 'trunk', 'initial branch applies to existing folder');
  ok((await g.getStatus(projectPath)).files.every((file) => file.path === 'package.json' || file.path === 'src/index.js'), 'existing files show up as untracked');
  const again = await expectReject(initRepository(projectPath, { initialBranch: 'main' }), 'ALREADY_GIT_REPOSITORY');
  ok(again instanceof Error && again.message.includes('已经是一个 Git 仓库'), 'already initialized folders are reported clearly');
  const emptyPath = path.join(SANDBOX, 'empty-folder-repo');
  fs.mkdirSync(emptyPath, { recursive: true });
  await initRepository(emptyPath, { initialBranch: 'main' });
  ok(fs.existsSync(path.join(emptyPath, 'README.md')), 'empty folder still gets the README starting point');
}
}

console.log('7 · full-refs search, file history and blame (100+ commits)');
{
  const repo = await fresh('w4-search-history');
  const baseHead = (await g.getRepoInfo(repo)).head.hash;
  const tree = (await g.gitOrThrow(repo, ['rev-parse', baseHead + '^{tree}'])).stdout.trim();
  let parent = baseHead;
  for (let index = 1; index <= 110; index += 1) {
    const env = index === 105
      ? { GIT_AUTHOR_NAME: 'W4 检索作者', GIT_AUTHOR_EMAIL: 'w4-author@example.invalid' }
      : { GIT_AUTHOR_NAME: 'W4 回归机器人', GIT_AUTHOR_EMAIL: 'w4-bot@example.invalid' };
    const subject = index === 5 ? 'W4 深层提交线索' : '全历史回归样本 ' + index;
    parent = (await g.gitOrThrow(repo, ['commit-tree', tree, '-p', parent, '-m', subject], { env })).stdout.trim();
  }
  await g.gitOrThrow(repo, ['reset', '--hard', parent]);
  await g.gitOrThrow(repo, ['checkout', '--detach', baseHead]);
  await write(repo, 'docs/w4-search-path.md', '# W4 路径检索\n');
  await g.stageFiles(repo, ['docs/w4-search-path.md']);
  await g.gitOrThrow(repo, ['commit', '--no-verify', '-m', 'W4 路径检索目标提交'], {
    env: {
      GIT_AUTHOR_NAME: 'W4路径作者', GIT_AUTHOR_EMAIL: 'w4-path@example.invalid',
      GIT_COMMITTER_NAME: 'W4路径作者', GIT_COMMITTER_EMAIL: 'w4-path@example.invalid',
      GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
    },
  });
  const refCommit = (await g.gitOrThrow(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  await g.gitOrThrow(repo, ['branch', 'feature/w4branch', refCommit]);
  await g.gitOrThrow(repo, ['tag', 'w4tag-2026', refCommit]);
  await g.gitOrThrow(repo, ['switch', 'main']);
  ok(Number((await g.gitOrThrow(repo, ['rev-list', '--count', '--all'])).stdout.trim()) > 100, 'search fixture has more than 100 commits');

  const firstPage = await g.getHistory(repo, { limit: 100 });
  eq(firstPage.commits.length, 100, 'history first page is capped at 100');
  ok(firstPage.total > 100 && firstPage.hasMore, 'history knows about commits beyond the first page');
  ok(!firstPage.commits.some((commit) => commit.hash === baseHead), 'v0.3.0 is beyond the first loaded page');
  ok(!firstPage.commits.some((commit) => commit.hash === refCommit), 'the old-dated branch commit is beyond the first loaded page');

  const focused = await g.getHistory(repo, { focus: refCommit, limit: 7 });
  ok(focused.focusIndex >= 100 && focused.commits.some((entry) => entry.hash === refCommit), 'jump lands on the old ref');
  eq(focused.commits[focused.focusIndex - focused.skip].hash, refCommit, 'target position is absolute');
  const windowTarget = firstPage.commits[20].hash;
  const retained = await g.getHistory(repo, { focus: windowTarget, skip: 14, limit: 7 });
  eq(retained.skip, 14, 'refresh preserves the original window when it contains the selected commit');
  eq(retained.commits[6].hash, windowTarget, 'selection stays at the same offset inside the window');
  eq((await g.getHistory(repo, { focus: windowTarget, skip: 0, limit: 21 })).skip, 0, 'zero is an explicit window start');
  const moved = await g.getHistory(repo, { focus: windowTarget, skip: 21, limit: 7 });
  eq(moved.commits[3].hash, windowTarget, 'a stale window is recentered on the target');
  eq((await g.getHistory(repo, { focus: refCommit, scope: 'current' })).focusIndex, -1, 'out-of-scope target is reported');
  eq((await g.getHistory(repo, { focus: refCommit, scope: 'current', skip: 999 })).skip, 0, 'an expired window cannot hide available history');
  await expectReject(g.getHistory(repo, { focus: 'not-a-hash' }), 'INVALID_REVISION');
  const mergeIds = (await g.gitOrThrow(repo, ['log', '--date-order', '--merges', '--format=%H', '--exclude=refs/gitrail/*', '--all', 'HEAD'])).stdout.trim().split(/\r?\n/);
  ok(mergeIds.length > 1, 'more than a page of merges with limit=1');
  for (let i = 0; i < mergeIds.length; i++) {
    const merged = await g.getHistory(repo, { mergesOnly: true, limit: 1, skip: i });
    eq(merged.total, mergeIds.length);
    eq(merged.commits[0].hash, mergeIds[i]);
    eq(merged.hasMore, i + 1 < mergeIds.length);
  }
  const matches = await g.searchRepository(repo, { q: '合并' });
  const mergeMatches = await g.searchRepository(repo, { q: '合并', mergesOnly: true, limit: 1 });
  eq(mergeMatches.total, matches.commits.filter((entry) => entry.parents.length > 1).length, 'merge filter precedes search pagination');
  eq((await g.searchRepository(repo, { q: 'W4 深层提交线索', mergesOnly: '1' })).total, 0, 'non-merge match excluded');

  const bySubject = await g.searchRepository(repo, { q: '发布 v0.3.0：打磨写作与键盘体验' });
  const subjectHit = bySubject.commits.find((commit) => commit.hash === baseHead);
  ok(subjectHit && subjectHit.matchedFields.includes('message'), 'subject search finds a commit beyond the load cap');
  const byDeep = await g.searchRepository(repo, { q: 'W4 深层提交线索' });
  eq(byDeep.total, 1, 'deep-chain commit is searchable by its exact subject');
  ok((await g.searchRepository(repo, { q: baseHead.slice(0, 8) })).commits.some((commit) => commit.hash === baseHead), 'hash prefix search works');
  const byAuthor = await g.searchRepository(repo, { q: 'W4 检索作者' });
  eq(byAuthor.total, 1, 'author search finds the one commit by that author');
  ok(byAuthor.authors.some((author) => author.name === 'W4 检索作者' && author.count === 1), 'authors facet is returned');
  const byPath = await g.searchRepository(repo, { q: 'w4-search-path' });
  const pathHit = byPath.commits.find((commit) => commit.hash === refCommit);
  ok(pathHit && pathHit.matchedPaths.includes('docs/w4-search-path.md'), 'path search finds a branch-only commit');
  ok(byPath.paths.some((entry) => entry.path === 'docs/w4-search-path.md' && entry.count === 1), 'paths facet is returned');
  const byBranch = await g.searchRepository(repo, { q: 'feature/w4branch' });
  ok(byBranch.branches.some((branch) => branch.name === 'feature/w4branch' && branch.hash === refCommit), 'branch name search returns the branch');
  ok(byBranch.commits.some((commit) => commit.hash === refCommit), 'branch name also matches its tip commit');
  const byTag = await g.searchRepository(repo, { q: 'w4tag-2026' });
  ok(byTag.tags.some((tag) => tag.name === 'w4tag-2026' && tag.hash === refCommit), 'tag name search returns the tag');
  eq((await g.searchRepository(repo, { q: 'W4 路径检索目标提交', scope: 'current' })).total, 0, 'current scope excludes a branch-only commit');
  eq((await g.searchRepository(repo, { q: 'W4 路径检索目标提交', scope: 'all' })).total, 1, 'all refs scope includes a branch-only commit');
  const currentTagHit = await g.searchRepository(repo, { q: 'w4tag-2026', scope: 'current' });
  eq(currentTagHit.tags.length, 0, 'current scope excludes tags outside the current history');
  const currentBranchHit = await g.searchRepository(repo, { q: 'feature/w4branch', scope: 'current' });
  eq(currentBranchHit.branches.length, 0, 'current scope excludes branches outside the current history');
  const paged = await g.searchRepository(repo, { q: '全历史回归样本', limit: 25 });
  eq(paged.commits.length, 25, 'search results paginate');
  ok(paged.total > 100 && paged.hasMore, 'search total is not capped by the page size');
  const pagedNext = await g.searchRepository(repo, { q: '全历史回归样本', limit: 25, skip: 25 });
  eq(pagedNext.commits.length, 25, 'second search page is returned');
  ok(pagedNext.commits.every((commit) => !paged.commits.some((first) => first.hash === commit.hash)), 'search pages do not overlap');
  const pagedTail = await g.searchRepository(repo, { q: '全历史回归样本', limit: 25, skip: paged.total - 5 });
  eq(pagedTail.commits.length, 5, 'search last page stops exactly at total');
  eq(pagedTail.hasMore, false, 'search last page reports no more results');
  const pagedBeyond = await g.searchRepository(repo, { q: '全历史回归样本', limit: 25, skip: paged.total + 100 });
  eq(pagedBeyond.commits.length, 0, 'search skip beyond total is empty');
  eq(pagedBeyond.hasMore, false, 'search skip beyond total has no more pages');
  const pagedClamped = await g.searchRepository(repo, { q: '全历史回归样本', limit: 0, skip: -10 });
  eq(pagedClamped.limit, 100, 'search limit=0 falls back to the default page size');
  eq(pagedClamped.skip, 0, 'negative search skip is clamped to zero');
  const pagedFraction = await g.searchRepository(repo, { q: '全历史回归样本', limit: 10.9, skip: 2.9 });
  eq(pagedFraction.limit, 10, 'fractional search limit is truncated');
  eq(pagedFraction.skip, 2, 'fractional search skip is truncated');
  eq((await g.searchRepository(repo, { q: '   ' })).totals.commits, 0, 'blank search returns nothing');

  const crossBlock = await g.searchRepository(repo, { q: '  全历史回归样本  ', limit: 21, skip: 95 });
  const unpaged = await g.searchRepository(repo, { q: '全历史回归样本', limit: 500 });
  ok(paged.revision && paged.revision === crossBlock.revision, 'stable revision across page boundaries');
  assert.deepEqual(crossBlock.commits, unpaged.commits.slice(95, 116));
  assert.deepEqual(Object.keys(crossBlock.refs), crossBlock.commits.filter((row) => unpaged.refs[row.hash]).map((row) => row.hash));
  eq(crossBlock.total, unpaged.total, 'unaligned page has same total');
  const mixed = await g.searchRepository(repo, { q: 'W4 路径作者 w4-search-path' });
  eq(mixed.total, 1, 'tokens can match author and path together');
  const caseMatch = await g.searchRepository(repo, { q: 'w4   路径作者 W4-search-path' });
  eq(caseMatch.query, 'w4   路径作者 W4-search-path', 'normalized entries preserve caller spelling');
  assert.deepEqual(caseMatch.commits, mixed.commits);
  const controller = new AbortController();
  controller.abort();
  await expectReject(g.searchRepository(repo, { q: '全历史回归样本', signal: controller.signal }), 'GIT_CANCELLED');
  await g.gitOrThrow(repo, ['tag', '-f', 'w4tag-2026', baseHead]);
  const tagMoved = await g.searchRepository(repo, { q: 'w4tag-2026' });
  ok(tagMoved.revision !== paged.revision && tagMoved.tags.some((tag) => tag.hash === baseHead), 'moved tag invalidates unchanged ref count');
  await g.gitOrThrow(repo, ['tag', '-f', 'w4tag-2026', refCommit]);

  const archiveTree = (await g.gitOrThrow(repo, ['rev-parse', refCommit + '^{tree}'])).stdout.trim();
  const archiveCommit = (await g.gitOrThrow(repo, ['commit-tree', archiveTree, '-p', refCommit, '-m', 'W4 自定义引用唯一提交'])).stdout.trim();
  await g.gitOrThrow(repo, ['update-ref', 'refs/archive/w4-only', archiveCommit]);
  eq((await g.searchRepository(repo, { q: 'W4 自定义引用唯一提交' })).total, 1, 'search includes commits reachable only from a custom ref');
  ok((await g.getHistory(repo, { limit: 300 })).commits.some((commit) => commit.hash === archiveCommit), 'all history includes custom-ref commits');
  ok(!(await g.getHistory(repo, { limit: 300, scope: 'current' })).commits.some((commit) => commit.hash === archiveCommit), 'current history excludes custom-ref commits');
  eq((await g.searchRepository(repo, { q: 'W4 自定义引用唯一提交', scope: 'current' })).total, 0, 'current search excludes custom-ref-only commits');
  const internalCommit = (await g.gitOrThrow(repo, ['commit-tree', archiveTree, '-p', archiveCommit, '-m', 'W4 内部备份隐藏提交'])).stdout.trim();
  await g.gitOrThrow(repo, ['update-ref', 'refs/gitrail/backups/w4-hidden', internalCommit]);
  eq((await g.searchRepository(repo, { q: 'W4 内部备份隐藏提交' })).total, 0, 'internal backup refs do not pollute search');
  ok(!(await g.getHistory(repo, { limit: 300 })).commits.some((commit) => commit.hash === internalCommit), 'internal backup refs do not pollute timeline history');

  const stylesHistory = await g.getFileHistory(repo, 'src/styles.css', { limit: 100 });
  ok(stylesHistory.total >= 5, 'file history returns all commits touching the file');
  eq(stylesHistory.commits[0].subject, '发布 v0.3.0：打磨写作与键盘体验', 'file history is newest first');
  ok(stylesHistory.commits.every((commit) => commit.hash && commit.subject && commit.author), 'file history entries carry commit metadata');
  const filePage = await g.getFileHistory(repo, 'src/styles.css', { limit: 2 });
  eq(filePage.commits.length, 2, 'file history paginates');
  ok(filePage.total > 2 && filePage.hasMore, 'file history reports remaining pages');
  const fileNext = await g.getFileHistory(repo, 'src/styles.css', { limit: 2, skip: 2 });
  eq(fileNext.skip, 2, 'file history echoes the skip boundary');
  ok(fileNext.commits.every((commit) => !filePage.commits.some((first) => first.hash === commit.hash)), 'file history pages do not overlap');
  const fileTail = await g.getFileHistory(repo, 'src/styles.css', { limit: 2, skip: stylesHistory.total - 1 });
  eq(fileTail.commits.length, 1, 'file history last page stops at total');
  eq(fileTail.hasMore, false, 'file history last page reports no more');
  const fileBeyond = await g.getFileHistory(repo, 'src/styles.css', { limit: 2, skip: stylesHistory.total + 10 });
  eq(fileBeyond.commits.length, 0, 'file history skip beyond total is empty');
  eq(fileBeyond.hasMore, false, 'file history skip beyond total has no more pages');
  const fileClamped = await g.getFileHistory(repo, 'src/styles.css', { limit: -5, skip: -3 });
  eq(fileClamped.limit, 1, 'negative file history limit is clamped to one');
  eq(fileClamped.skip, 0, 'negative file history skip is clamped to zero');
  ok((await g.getFileHistory(repo, 'src/styles.css', { rev: baseHead, limit: 100 })).total >= 5, 'file history accepts an explicit revision');
  eq((await g.getFileHistory(repo, 'definitely-missing.txt')).total, 0, 'unknown file history is empty');

  const renameRepo = await fresh('w4-file-history-rename');
  const beforeRename = await g.getFileHistory(renameRepo, 'src/styles.css', { limit: 100 });
  await g.gitOrThrow(renameRepo, ['mv', 'src/styles.css', 'src/styles-renamed.css']);
  await g.commitChanges(renameRepo, { message: 'W4 rename styles for follow test' });
  const afterRename = await g.getFileHistory(renameRepo, 'src/styles-renamed.css', { limit: 100 });
  ok(afterRename.total >= beforeRename.total + 1, 'file history follows the rename into the old file name');
  ok(afterRename.commits.some((commit) => commit.subject === '初始化 Aster Notes 项目骨架'), 'rename follow reaches the original file history');
  eq((await g.getFileHistory(renameRepo, 'src/styles-renamed.css', { limit: 100, follow: false })).total, 1, 'follow can be turned off');

  const allFollowRepo = await fresh('w4-file-history-all-follow');
  await g.gitOrThrow(allFollowRepo, ['branch', 'side']);
  await g.gitOrThrow(allFollowRepo, ['mv', 'README.md', 'RENAMED.md']);
  await g.commitChanges(allFollowRepo, { message: 'W4 rename README to RENAMED' });
  await g.switchBranch(allFollowRepo, 'side');
  fs.appendFileSync(path.join(allFollowRepo, 'README.md'), '\nside edits old filename\n', 'utf8');
  await g.stageFiles(allFollowRepo, ['README.md']);
  await g.commitChanges(allFollowRepo, { message: 'W4 side edits old filename' });
  await g.gitOrThrow(allFollowRepo, ['tag', 'w4-side-old-name']);
  await g.switchBranch(allFollowRepo, 'main');
  fs.appendFileSync(path.join(allFollowRepo, 'RENAMED.md'), '\nmain edits renamed file\n', 'utf8');
  await g.stageFiles(allFollowRepo, ['RENAMED.md']);
  await g.commitChanges(allFollowRepo, { message: 'W4 main edits renamed file' });
  const allFollow = await g.getFileHistory(allFollowRepo, 'RENAMED.md', { all: true, limit: 100 });
  ok(allFollow.commits.some((commit) => commit.subject === 'W4 side edits old filename'), 'all-refs follow includes side branch edits under the old filename');
  ok(allFollow.commits.some((commit) => commit.subject === 'W4 main edits renamed file'), 'all-refs follow includes main edits under the new filename');
  ok(allFollow.total > (await g.getFileHistory(allFollowRepo, 'RENAMED.md', { all: true, follow: false, limit: 100 })).total, 'follow expands all-refs history beyond the new name');

  const blame = await g.getBlame(repo, 'src/styles.css', { rev: baseHead });
  const shown = (await g.gitOrThrow(repo, ['show', baseHead + ':src/styles.css'])).stdout;
  const expectedLines = shown.replace(/\n$/, '').split('\n');
  eq(blame.lineCount, expectedLines.length, 'blame covers every line of the file');
  eq(blame.lines.length, expectedLines.length, 'blame lines are returned');
  eq(blame.lines[0].content, expectedLines[0], 'blame line content matches the file');
  eq(blame.lines[0].line, 1, 'blame line numbers start at 1');
  eq(blame.lines[blame.lines.length - 1].line, expectedLines.length, 'blame line numbers are sequential');
  ok(blame.lines.every((line) => /^[0-9a-f]{40,64}$/.test(line.commit) && line.author && line.short), 'blame lines carry commit and author metadata');
  ok(blame.contributors.length >= 2, 'blame groups lines by contributing commit');
  eq(blame.contributors.reduce((sum, entry) => sum + entry.lines, 0), blame.lineCount, 'contributor line counts add up');
  const missingBlame = await expectReject(g.getBlame(repo, 'missing-file.txt'), 'FILE_NOT_FOUND');
  eq(missingBlame.status, 404, 'missing blame file is a 404');
  await expectReject(g.getBlame(repo, '../outside.txt'), 'INVALID_PATH');
}

console.log('BACK-END CHECKS PASSED: ' + checks);
console.log('Sandbox preserved at ' + SANDBOX);
