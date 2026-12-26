import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as g from '../server/git.mjs';
import * as recovery from '../server/recovery.mjs';
import { recoveryStorePath } from '../server/recovery-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = path.join(ROOT, 'demo-repo');
const SANDBOX = path.join(ROOT, '.test-sandbox', 'w2-recovery');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
const TARGET_SUBJECT = '完善设置面板的说明与无障碍体验';

async function fresh(name, clean = false) {
  const dest = path.join(SANDBOX, name);
  fs.cpSync(DEMO, dest, { recursive: true });
  if (clean) {
    await g.gitOrThrow(dest, ['reset', '--hard', 'HEAD']);
    await g.gitOrThrow(dest, ['clean', '-fd']);
  }
  return dest;
}

function write(repo, file, content) {
  const abs = path.join(repo, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

async function targetHash(repo) {
  const hist = await g.getHistory(repo, { limit: 60 });
  const commit = hist.commits.find((c) => c.subject === TARGET_SUBJECT);
  ok(commit, 'demo target commit exists');
  return commit.hash;
}

function statusSignature(status) {
  return status.files.map((file) => file.code + ':' + file.path).sort().join('|');
}

async function expectReject(promise, code) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (code) eq(caught.code, code, 'error code');
  return caught;
}

console.log('1 · mixed rollback persists metadata and restores HEAD + index after banner/reload is gone');
{
  const repo = await fresh('mixed');
  const beforeInfo = await g.getRepoInfo(repo);
  const beforeStatus = await g.getStatus(repo);
  const oldHead = beforeInfo.head.hash;
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'mixed');
  eq(receipt.newHead, target);
  ok(typeof receipt.oldIndexTree === 'string' && receipt.oldIndexTree.length >= 40, 'receipt records old index tree');
  ok(typeof receipt.newIndexTree === 'string' && receipt.newIndexTree.length >= 40, 'receipt records post-rollback index tree');
  eq(receipt.newIndexTree, (await g.gitOrThrow(repo, ['rev-parse', target + '^{tree}'])).stdout.trim(), 'mixed rollback index equals target tree');
  const storeFile = recoveryStorePath(await g.getGitDir(repo));
  ok(fs.existsSync(storeFile), 'server-side metadata file exists after refresh');
  const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  eq(raw.backups[receipt.backupRef].oldIndexTree, receipt.oldIndexTree, 'store keeps exact old index tree');
  eq(raw.backups[receipt.backupRef].newIndexTree, receipt.newIndexTree, 'store keeps post-rollback index tree');

  let overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 1, 'one backup listed from refs/gitrail/backups');
  const backup = overview.backups[0];
  eq(backup.ref, receipt.backupRef); eq(backup.oldHead, oldHead); eq(backup.newHead, target);
  eq(backup.mode, 'mixed'); eq(backup.previousBranch, 'main'); eq(backup.previousBranch, beforeInfo.branch);
  ok(backup.hasMetadata, 'backup has metadata after refresh');
  ok(backup.canRestore, 'clean post-rollback state can be restored');
  eq(backup.blockers.length, 0, 'no blockers for fresh rollback');
  ok(backup.oldSubject.length > 0 && backup.newSubject.length > 0, 'commit summaries are present');
  ok(typeof backup.at === 'string' && !Number.isNaN(Date.parse(backup.at)), 'backup timestamp present');
  eq(overview.autoStashes.length, 0, 'mixed rollback creates no auto stash');

  const detail = await recovery.getBackupDetail(repo, receipt.backupRef);
  ok(detail.staged.available, 'staged snapshot preview is available');
  ok(detail.staged.patch.includes('README.md'), 'staged snapshot preview shows original staged README');
  ok(detail.impact.restoredCommitCount > 0, 'impact preview lists commits that would return');
  ok(Array.isArray(detail.impact.restoredCommits) && detail.impact.restoredCommits.length > 0, 'impact preview has commit rows');

  // The banner is closed: no localStorage receipt is sent, only the backup ref.
  const restored = await recovery.restoreRollback(repo, { backupRef: receipt.backupRef });
  eq(restored.head, oldHead, 'original HEAD restored');
  eq((await g.getRepoInfo(repo)).head.hash, oldHead, 'repo HEAD is the original commit');
  eq(statusSignature(await g.getStatus(repo)), statusSignature(beforeStatus), 'staged/unstaged/untracked state matches pre-rollback');
  const restoredInfo = await g.getRepoInfo(repo);
  eq(restoredInfo.counts.staged, 1); eq(restoredInfo.counts.unstaged, 1); eq(restoredInfo.counts.untracked, 1);
  overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 0, 'backup is consumed after successful restore');
  await expectReject(recovery.getBackupDetail(repo, receipt.backupRef), 'BACKUP_NOT_FOUND');
  await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'BACKUP_NOT_FOUND');
}

console.log('2 · hard rollback auto stash: list, preview, restore and dirty worktreeprotection');
{
  const repo = await fresh('hard');
  const beforeInfo = await g.getRepoInfo(repo);
  const beforeStatus = await g.getStatus(repo);
  const oldHead = beforeInfo.head.hash;
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'hard');
  ok(receipt.autoStash, 'hard rollback created auto stash');
  ok(typeof receipt.autoStashRef === 'string' && receipt.autoStashRef.length >= 40, 'auto stash commit captured');
  eq((await g.getStatus(repo)).files.length, 0, 'hard rollback leaves clean worktree');

  let overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 1);
  ok(overview.backups[0].autoStash, 'backup marks auto stash');
  eq(overview.backups[0].autoStashRef, receipt.autoStashRef);
  eq(overview.backups[0].autoStashAvailable, true);
  ok(overview.backups[0].canRestore, 'hard backup is restorable while clean');
  eq(overview.autoStashes.length, 1, 'auto stash is listed');
  eq(overview.autoStashes[0].hash, receipt.autoStashRef);
  eq(overview.autoStashes[0].linkedBackupRef, receipt.backupRef);
  ok(overview.autoStashes[0].message.includes(recovery.AUTO_STASH_MARKER), 'auto stash keeps its marker');

  const detail = await recovery.getBackupDetail(repo, receipt.backupRef);
  ok(detail.autoStashDetail && detail.autoStashDetail.available, 'auto stash diff preview is available');
  ok(detail.autoStashDetail.patch.includes('src/styles.css'), 'auto stash preview includes unstaged edit');
  ok(detail.autoStashDetail.patch.includes('README.md'), 'auto stash preview includes staged file');
  ok(detail.staged.available, 'staged snapshot preview present for hard rollback');
  const stashDetail = await recovery.getAutoStashDetail(repo, receipt.autoStashRef);
  eq(stashDetail.hash, receipt.autoStashRef);
  ok(stashDetail.isAuto, 'auto stash detail is classified as automatic');
  ok(stashDetail.patch.length > 0, 'auto stash detail returns patch');
  eq(stashDetail.linkedBackupRef, receipt.backupRef);

  write(repo, 'after-hard.txt', 'work after rollback must not be lost\n');
  const dirtyHead = (await g.getRepoInfo(repo)).head.hash;
  const blocked = await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'WORKTREE_DIRTY');
  eq(blocked.status, 409);
  ok(fs.existsSync(path.join(repo, 'after-hard.txt')), 'dirty file is preserved when restore is refused');
  eq((await g.getRepoInfo(repo)).head.hash, dirtyHead, 'HEAD is untouched when restore is refused');
  overview = await recovery.getRecoveryOverview(repo);
  ok(!overview.backups[0].canRestore, 'dirty state marks backup not restorable');
  ok(overview.backups[0].blockers.some((item) => item.code === 'WORKTREE_DIRTY'), 'dirty blocker is reported');
  fs.rmSync(path.join(repo, 'after-hard.txt'));

  const restored = await recovery.restoreBackup(repo, receipt.backupRef);
  eq(restored.restoredAutoStash, true);
  eq((await g.getRepoInfo(repo)).head.hash, oldHead, 'hard restore returns to original HEAD');
  eq(statusSignature(await g.getStatus(repo)), statusSignature(beforeStatus), 'hard restore brings back staged, unstaged and untracked files');
  const info = await g.getRepoInfo(repo);
  eq(info.counts.staged, 1); eq(info.counts.unstaged, 1); eq(info.counts.untracked, 1);
  overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 0, 'backup consumed after hard restore');
  eq(overview.autoStashes.length, 1, 'auto stash remains as a safety copy after restore');
}

console.log('3 · stale index / head / branch / missing stash are refused without overwriting');
{
  const repo = await fresh('index-guard');
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'mixed');
  await g.stageFiles(repo, []);
  const afterStage = await g.getRepoInfo(repo);
  const headBefore = afterStage.head.hash;
  const signatureBefore = statusSignature(await g.getStatus(repo));
  const blocked = await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'INDEX_CHANGED');
  eq(blocked.status, 409);
  eq((await g.getRepoInfo(repo)).head.hash, headBefore, 'HEAD untouched when index changed');
  eq(statusSignature(await g.getStatus(repo)), signatureBefore, 'staged changes are untouched when index changed');
  const overview = await recovery.getRecoveryOverview(repo);
  ok(!overview.backups[0].canRestore && overview.backups[0].blockers.some((item) => item.code === 'INDEX_CHANGED'), 'INDEX_CHANGED blocker listed');
}
{
  const repo = await fresh('head-guard');
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'mixed');
  await g.stageFiles(repo, []);
  const newCommit = await g.commitChanges(repo, { message: 'post rollback work' });
  const blocked = await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'HEAD_CHANGED');
  eq(blocked.status, 409);
  eq((await g.getRepoInfo(repo)).head.hash, newCommit.hash, 'new history is not discarded');
  const overview = await recovery.getRecoveryOverview(repo);
  ok(overview.backups[0].blockers.some((item) => item.code === 'HEAD_CHANGED'), 'HEAD_CHANGED blocker listed');
}
{
  const repo = await fresh('branch-guard');
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'mixed');
  await g.gitOrThrow(repo, ['switch', '-c', 'investigation']);
  const blocked = await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'BRANCH_CHANGED');
  eq(blocked.status, 409);
  eq((await g.getRepoInfo(repo)).branch, 'investigation', 'branch stays put when guard blocks restore');
  await g.gitOrThrow(repo, ['switch', 'main']);
  const restored = await recovery.restoreBackup(repo, receipt.backupRef);
  eq(restored.head, receipt.oldHead, 'after returning to original branch the restore succeeds');
}
{
  const repo = await fresh('stash-missing');
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'hard');
  await g.stashAction(repo, 'stash@{0}', 'drop');
  const blocked = await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'AUTO_STASH_MISSING');
  eq(blocked.status, 409);
  eq((await g.getRepoInfo(repo)).head.hash, target, 'HEAD untouched when auto stash disappeared');
  eq((await g.getStatus(repo)).files.length, 0, 'worktree untouched when auto stash disappeared');
  const overview = await recovery.getRecoveryOverview(repo);
  ok(overview.backups[0].blockers.some((item) => item.code === 'AUTO_STASH_MISSING'), 'missing stash blocker listed');
}

console.log('4 · automatic stash detail / apply / pop / drop');
{
  const repo = await fresh('auto-stash', true);
  write(repo, 'README.md', fs.readFileSync(path.join(repo, 'README.md'), 'utf8') + 'local edit for auto stash\n');
  write(repo, 'scratch-auto.txt', 'untracked auto stash file\n');
  await g.stageFiles(repo, ['README.md']);
  const created = await g.createStash(repo, { message: recovery.AUTO_STASH_MARKER + ' · 测试自动储藏', includeUntracked: true });
  eq((await g.getStatus(repo)).files.length, 0);
  let overview = await recovery.getRecoveryOverview(repo);
  eq(overview.autoStashes.length, 1);
  eq(overview.autoStashes[0].hash, created.hash);
  const detail = await recovery.getAutoStashDetail(repo, created.hash);
  ok(detail.isAuto && detail.patch.includes('README.md'), 'auto stash detail has patch');
  const applied = await recovery.restoreAutoStash(repo, created.hash, { drop: false });
  ok(applied.applied && !applied.dropped, 'apply leaves stash in place');
  ok((await g.getStatus(repo)).files.length > 0, 'apply restored working tree changes');
  overview = await recovery.getRecoveryOverview(repo);
  eq(overview.autoStashes.length, 1, 'stash remains after apply');
  await recovery.dropAutoStash(repo, created.hash);
  overview = await recovery.getRecoveryOverview(repo);
  eq(overview.autoStashes.length, 0, 'drop removes auto stash');
  await expectReject(recovery.getAutoStashDetail(repo, created.hash), 'STASH_NOT_FOUND');
}
{
  const repo = await fresh('auto-stash-pop', true);
  write(repo, 'README.md', fs.readFileSync(path.join(repo, 'README.md'), 'utf8') + 'pop this auto stash\n');
  await g.stageFiles(repo, ['README.md']);
  const created = await g.createStash(repo, { message: recovery.AUTO_STASH_MARKER + ' · pop', includeUntracked: true });
  const popped = await recovery.restoreAutoStash(repo, created.hash, { drop: true });
  ok(popped.applied && popped.dropped, 'restore with drop pops the stash');
  const overview = await recovery.getRecoveryOverview(repo);
  eq(overview.autoStashes.length, 0, 'pop removes stash entry');
  ok((await g.getStatus(repo)).files.length > 0, 'pop restored changes');
}
{
  // Manual stashes stay on the stash page and are not misreported as automatic.
  const repo = await fresh('manual-stash', true);
  write(repo, 'README.md', fs.readFileSync(path.join(repo, 'README.md'), 'utf8') + 'manual stash\n');
  await g.createStash(repo, { message: 'manual note', includeUntracked: true });
  const overview = await recovery.getRecoveryOverview(repo);
  eq(overview.autoStashes.length, 0, 'manual stash is not listed as automatic');
  eq(overview.totalStashes, 1, 'other stash count remains visible');
}

console.log('5 · delete backup keeps the linked auto stash; legacy metadata-less backups are refused');
{
  const repo = await fresh('delete');
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'hard');
  let overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 1); eq(overview.autoStashes.length, 1);
  const deleted = await recovery.deleteBackup(repo, receipt.backupRef);
  ok(deleted.deleted); eq(deleted.keptAutoStashRef, receipt.autoStashRef);
  overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 0, 'backup ref deleted');
  eq(overview.autoStashes.length, 1, 'linked auto stash is kept when backup is deleted');
  await expectReject(recovery.deleteBackup(repo, receipt.backupRef), 'BACKUP_NOT_FOUND');
  await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'BACKUP_NOT_FOUND');
  await expectReject(recovery.deleteBackup(repo, 'not-a-ref'), 'INVALID_BACKUP');
}
{
  const repo = await fresh('legacy', true);
  const oldHead = (await g.getRepoInfo(repo)).head.hash;
  await g.gitOrThrow(repo, ['update-ref', 'refs/gitrail/backups/legacy-manual', oldHead]);
  let overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 1);
  ok(!overview.backups[0].hasMetadata, 'legacy backup has no metadata');
  ok(!overview.backups[0].canRestore, 'legacy backup cannot be restored automatically');
  ok(overview.backups[0].blockers.some((item) => item.code === 'BACKUP_METADATA_MISSING'), 'legacy blocker reported');
  await expectReject(recovery.restoreBackup(repo, 'refs/gitrail/backups/legacy-manual'), 'BACKUP_METADATA_MISSING');
  const detail = await recovery.getBackupDetail(repo, 'refs/gitrail/backups/legacy-manual');
  eq(detail.backup.hasMetadata, false);
  await recovery.deleteBackup(repo, 'refs/gitrail/backups/legacy-manual');
  overview = await recovery.getRecoveryOverview(repo);
  eq(overview.backups.length, 0, 'legacy backup can be deleted');
}

console.log('6 · old receipt path still works when metadata is missing (legacy fallback)');
{
  const repo = await fresh('legacy-undo');
  const target = await targetHash(repo);
  const receipt = await g.rollbackTo(repo, target, 'mixed');
  const storeFile = recoveryStorePath(await g.getGitDir(repo));
  fs.rmSync(storeFile, { force: true });
  const restored = await recovery.restoreRollback(repo, {
    backupRef: receipt.backupRef, expectedHead: receipt.newHead, previousBranch: receipt.previousBranch,
    mode: receipt.mode, indexTree: receipt.oldIndexTree, autoStash: receipt.autoStash, autoStashRef: receipt.autoStashRef,
  });
  eq(restored.head, receipt.oldHead, 'legacy receipt still restores HEAD');
  eq((await g.getRepoInfo(repo)).counts.staged, 1, 'legacy receipt still restores staged change');
}

console.log('7 · hard restore rejects ignored local files that reset --hard would overwrite');
{
  const repo = await fresh('ignored-guard', true);
  const gitignorePath = path.join(repo, '.gitignore');
  const originalIgnore = fs.readFileSync(gitignorePath, 'utf8');
  write(repo, '.gitignore', originalIgnore + (originalIgnore.endsWith('\n') ? '' : '\n') + 'secret.env\n');
  await g.gitOrThrow(repo, ['add', '.gitignore']);
  await g.gitOrThrow(repo, ['commit', '-m', 'target ignores secret.env']);
  const target = (await g.gitOrThrow(repo, ['rev-parse', 'HEAD'])).stdout.trim();

  write(repo, '.gitignore', originalIgnore);
  write(repo, 'secret.env', 'TRACKED VERSION\n');
  await g.gitOrThrow(repo, ['add', '-A']);
  await g.gitOrThrow(repo, ['commit', '-m', 'oldHead tracks secret.env']);
  const oldHead = (await g.gitOrThrow(repo, ['rev-parse', 'HEAD'])).stdout.trim();

  const receipt = await g.rollbackTo(repo, target, 'hard');
  eq(receipt.newHead, target);
  write(repo, 'secret.env', 'LOCAL IGNORED DATA\n');
  eq((await g.getStatus(repo)).files.length, 0, 'ignored local file is invisible to git status');
  let overview = await recovery.getRecoveryOverview(repo);
  ok(!overview.backups[0].canRestore, 'ignored local file blocks hard restore in overview');
  ok(overview.backups[0].blockers.some((item) => item.code === 'IGNORED_WORKTREE_OVERWRITE'), 'ignored overwrite blocker is listed');
  const blocked = await expectReject(recovery.restoreBackup(repo, receipt.backupRef), 'IGNORED_WORKTREE_OVERWRITE');
  eq(blocked.status, 409);
  eq((await g.getRepoInfo(repo)).head.hash, target, 'HEAD is untouched when ignored local file is in the way');
  eq(fs.readFileSync(path.join(repo, 'secret.env'), 'utf8'), 'LOCAL IGNORED DATA\n', 'ignored local file content is untouched');
  fs.rmSync(path.join(repo, 'secret.env'));
  write(repo, 'unrelated.local', 'KEEP UNRELATED\n');
  overview = await recovery.getRecoveryOverview(repo);
  ok(overview.backups[0].canRestore, 'non-overlapping ignored file does not block hard restore');
  const restored = await recovery.restoreBackup(repo, receipt.backupRef);
  eq(restored.head, oldHead, 'hard restore succeeds after the ignored file is removed');
  eq(fs.readFileSync(path.join(repo, 'secret.env'), 'utf8'), 'TRACKED VERSION\n', 'restored file is the tracked oldHead version');
  eq(fs.readFileSync(path.join(repo, 'unrelated.local'), 'utf8'), 'KEEP UNRELATED\n', 'unrelated ignored local file survives hard restore');
}

console.log('8 · metadata write failure is surfaced to the caller and does not hide rollback success');
{
  const repo = await fresh('metadata-warning');
  const target = await targetHash(repo);
  const gitDir = await g.getGitDir(repo);
  const blockedPath = path.join(gitDir, 'gitrail');
  fs.rmSync(blockedPath, { recursive: true, force: true });
  fs.writeFileSync(blockedPath, 'not a directory\n', 'utf8');
  const receipt = await g.rollbackTo(repo, target, 'mixed');
  eq(receipt.metadataPersisted, false, 'receipt reports metadata persistence failure');
  ok(typeof receipt.metadataWarning === 'string' && receipt.metadataWarning.includes('未能保存'), 'receipt carries a user-facing metadata warning');
  const overview = await recovery.getRecoveryOverview(repo);
  ok(!overview.backups[0].hasMetadata, 'backup falls back to metadata-less listing');
  ok(!overview.backups[0].canRestore, 'metadata-less backup refuses automatic restore');
  ok(overview.backups[0].blockers.some((item) => item.code === 'BACKUP_METADATA_MISSING'), 'metadata missing blocker is explicit');
  const legacy = await recovery.restoreRollback(repo, {
    backupRef: receipt.backupRef, expectedHead: receipt.newHead, previousBranch: receipt.previousBranch,
    mode: receipt.mode, indexTree: receipt.oldIndexTree, autoStash: receipt.autoStash, autoStashRef: receipt.autoStashRef,
  });
  eq(legacy.head, receipt.oldHead, 'receipt-based legacy undo still works after metadata write failure');
}

console.log('RECOVERY_BACKEND_OK checks=' + checks);
