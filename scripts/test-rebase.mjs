import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as g from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-sandbox', 'w5-rebase');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function expectReject(promise, code) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code);
  if (code) eq(caught.code, code, 'rejection code (' + code + ')');
  return caught;
}

async function initRepo(name) {
  const repo = path.join(SANDBOX, name);
  fs.mkdirSync(repo, { recursive: true });
  await g.gitOrThrow(repo, ['init', '-q', '-b', 'main']);
  await g.gitOrThrow(repo, ['config', 'user.email', 'w5@example.test']);
  await g.gitOrThrow(repo, ['config', 'user.name', 'W5 Test']);
  await g.gitOrThrow(repo, ['config', 'commit.gpgsign', 'false']);
  await g.gitOrThrow(repo, ['config', 'core.autocrlf', 'false']);
  return repo;
}

async function commitFile(repo, file, content, subject, body) {
  const abs = path.join(repo, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  await g.stageFiles(repo, [file]);
  const args = ['commit', '-q', '-m', subject];
  if (body) args.push('-m', body);
  await g.gitOrThrow(repo, args);
  return (await g.gitOrThrow(repo, ['rev-parse', 'HEAD'])).stdout.trim();
}

async function linearRepo(name) {
  const repo = await initRepo(name);
  const base = await commitFile(repo, 'base.txt', 'base\n', 'base: initialize');
  const c1 = await commitFile(repo, 'reader.txt', 'reader v1\n', 'feat: add reader', 'Adds the first reading pane.');
  const c2 = await commitFile(repo, 'pane.css', '.pane { gap: 1px; }\n', 'fix: tune reader', 'Fixes spacing in the reading pane.');
  const c3 = await commitFile(repo, 'roadmap.md', '# Roadmap\n', 'docs: add roadmap');
  const c4 = await commitFile(repo, 'cleanup.txt', 'cleanup\n', 'chore: final cleanup');
  return { repo, base, hashes: [c1, c2, c3, c4], commits: [c1, c2, c3, c4] };
}

function defaultTodo(range) { return range.commits.map((commit) => ({ action: 'pick', hash: commit.hash })); }
function subjects(repo, from) {
  return g.gitOrThrow(repo, ['log', '--reverse', '--format=%s', from + '..HEAD']).then((r) => r.stdout.trim().split(/\r?\n/).filter(Boolean));
}
async function headOf(repo) { return (await g.gitOrThrow(repo, ['rev-parse', 'HEAD'])).stdout.trim(); }
async function subjectOf(repo, rev) { return (await g.gitOrThrow(repo, ['show', '-s', '--format=%s', rev])).stdout.trim(); }
async function bodyOf(repo, rev) { return (await g.gitOrThrow(repo, ['show', '-s', '--format=%b', rev])).stdout.trim(); }
async function stateDirExists(repo) {
  const dir = (await g.gitOrThrow(repo, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
  return fs.existsSync(path.join(dir, 'gitrail-rebase'));
}

try {
  console.log('1 · range, validation, and preview');
  {
    const { repo, base, hashes } = await linearRepo('preview');
    const range = await g.getRebaseRange(repo, base);
    eq(range.base.hash, base);
    eq(range.branch, 'main');
    eq(range.commits.length, 4);
    eq(range.commits.map((c) => c.hash).join(','), hashes.join(','));
    eq(range.blockers.length, 0, 'clean linear range has no blockers');
    eq(range.commits[0].subject, 'feat: add reader');
    eq(range.commits[0].body, 'Adds the first reading pane.');
    eq(range.commits[0].message, 'feat: add reader\n\nAdds the first reading pane.');
    const todo = defaultTodo(range);
    const oldHead = await headOf(repo);
    let plan = await g.previewInteractiveRebase(repo, { base, todo });
    ok(plan.valid, 'default preview is valid');
    eq(plan.summary.result, 4); eq(plan.summary.changed, false); eq(plan.summary.reordered, false);
    eq(plan.result[0].kind, 'pick');
    eq(plan.result[0].subject, 'feat: add reader');
    eq(await headOf(repo), oldHead, 'preview never changes HEAD');

    let invalid = todo.map((t) => t.hash === hashes[1] ? { ...t, action: 'reword', message: '   ' } : t);
    plan = await g.previewInteractiveRebase(repo, { base, todo: invalid });
    ok(!plan.valid && plan.errors.some((e) => e.code === 'REWORD_MESSAGE_REQUIRED'), 'empty reword message is rejected');

    invalid = todo.map((t) => t.hash === hashes[0] ? { ...t, action: 'squash' } : t);
    plan = await g.previewInteractiveRebase(repo, { base, todo: invalid });
    ok(plan.errors.some((e) => e.code === 'SQUASH_WITHOUT_PARENT'), 'first kept commit cannot squash');

    plan = await g.previewInteractiveRebase(repo, { base, todo: todo.slice(0, 3) });
    ok(plan.errors.some((e) => e.code === 'MISSING_COMMIT'), 'missing commits are reported');

    plan = await g.previewInteractiveRebase(repo, { base, todo: [...todo, todo[0]] });
    ok(plan.errors.some((e) => e.code === 'DUPLICATE_COMMIT'), 'duplicate commits are reported');

    plan = await g.previewInteractiveRebase(repo, { base, todo: todo.map((t) => t.hash === hashes[0] ? { ...t, action: 'bogus' } : t) });
    ok(plan.errors.some((e) => e.code === 'INVALID_ACTION'), 'unknown actions are reported');

    fs.appendFileSync(path.join(repo, 'base.txt'), 'dirty\n', 'utf8');
    const dirty = await g.getRebaseRange(repo, base);
    ok(dirty.blockers.some((b) => b.code === 'DIRTY_WORKTREE'), 'dirty worktree blocks rebase');
    await g.discardFile(repo, 'base.txt');
    eq((await g.getRebaseRange(repo, base)).blockers.length, 0, 'discard clears the blocker');

    await expectReject(g.getRebaseRange(repo, hashes[3]), 'EMPTY_REBASE_RANGE');
    await expectReject(g.getRebaseRange(repo, base + 'ffffffff'), 'INVALID_REVISION');

    console.log('  preview & validation checks:', checks);
  }

  console.log('2 · reword, backup, and recover');
  {
    const { repo, base, hashes } = await linearRepo('reword');
    const range = await g.getRebaseRange(repo, base);
    const todo = defaultTodo(range).map((item) => item.hash === hashes[1]
      ? { ...item, action: 'reword', message: 'fix: polish reader pane\n\nClarifies the spacing fix.' }
      : item);
    const oldHead = await headOf(repo);
    const result = await g.startInteractiveRebase(repo, { base, todo });
    eq(result.oldHead, oldHead);
    ok(result.head !== oldHead, 'rewritten history has a new head');
    eq(result.short, result.head.slice(0, 7));
    eq(await subjectOf(repo, 'HEAD~2'), 'fix: polish reader pane');
    eq(await bodyOf(repo, 'HEAD~2'), 'Clarifies the spacing fix.');
    eq((await subjects(repo, base)).length, 4);
    eq((await g.getRepoInfo(repo)).operation, null, 'reword completes without pending operation');
    eq(await stateDirExists(repo), false, 'interactive state is cleaned after success');
    ok(result.backupRef.startsWith('refs/gitrail/rebase-backups/'), 'backup ref recorded');
    eq((await g.gitOrThrow(repo, ['rev-parse', result.backupRef])).stdout.trim(), oldHead, 'backup points at old HEAD');
    const persisted = await g.listInteractiveRebaseBackups(repo);
    eq(persisted.backups.length, 1, 'completed rebase backup is discoverable after a fresh list call');
    const listedBackup = persisted.backups[0];
    eq(listedBackup.ref, result.backupRef, 'listed backup ref matches');
    eq(listedBackup.oldHead, oldHead, 'listed backup points at the pre-rebase head');
    eq(listedBackup.resultHead, result.head, 'listed backup records the post-rebase head');
    eq(listedBackup.previousBranch, 'main', 'listed backup records the rewritten branch');
    eq(listedBackup.hasMetadata, true, 'listed backup has persistent metadata');
    eq(listedBackup.canRestore, true, 'clean repository can restore the listed backup');
    const gitDir = await g.getGitDir(repo);
    ok(fs.existsSync(path.join(gitDir, 'gitrail', 'rebase-backups.json')), 'rebase backup metadata is persisted under the git dir');
    fs.appendFileSync(path.join(repo, 'base.txt'), 'dirty after rebase\n', 'utf8');
    const dirtyListed = await g.listInteractiveRebaseBackups(repo);
    eq(dirtyListed.backups[0].canRestore, false, 'dirty worktree blocks restoring a listed backup');
    ok(dirtyListed.backups[0].blockers.some((blocker) => blocker.code === 'RECOVER_WOULD_OVERWRITE'), 'dirty worktree blocker is reported');
    await g.discardFile(repo, 'base.txt');

    await expectReject(g.recoverInteractiveRebase(repo, { backupRef: result.backupRef, expectedHead: result.head, previousBranch: 'other' }), 'BRANCH_CHANGED');
    await expectReject(g.recoverInteractiveRebase(repo, { backupRef: result.backupRef, expectedHead: oldHead, previousBranch: 'main' }), 'HEAD_CHANGED');
    const recovered = await g.recoverInteractiveRebase(repo, { backupRef: result.backupRef, expectedHead: result.head, previousBranch: 'main' });
    eq(recovered.head, oldHead, 'recovery restores old HEAD');
    eq(await headOf(repo), oldHead);
    eq(await subjectOf(repo, 'HEAD~2'), 'fix: tune reader');
    eq((await g.listInteractiveRebaseBackups(repo)).backups.length, 0, 'recovery removes the backup from persistent discovery');
    console.log('  reword & recovery checks:', checks);
  }

  console.log('3 · drop, reorder, squash, fixup');
  {
    const { repo, base, hashes } = await linearRepo('drop');
    const todo = defaultTodo(await g.getRebaseRange(repo, base)).map((item) => item.hash === hashes[2] ? { ...item, action: 'drop' } : item);
    const plan = await g.previewInteractiveRebase(repo, { base, todo });
    ok(plan.valid); eq(plan.summary.drop, 1); eq(plan.summary.result, 3);
    ok(plan.steps.find((step) => step.hash === hashes[2]).dropped, 'step is marked dropped');
    const before = await headOf(repo);
    const result = await g.startInteractiveRebase(repo, { base, todo });
    ok(result.head !== before);
    const log = await subjects(repo, base);
    eq(log.length, 3);
    ok(!log.includes('docs: add roadmap'), 'dropped commit subject is gone');
    ok(log.includes('feat: add reader') && log.includes('fix: tune reader') && log.includes('chore: final cleanup'), 'other commits remain');
    const files = (await g.gitOrThrow(repo, ['ls-tree', '-r', '--name-only', 'HEAD'])).stdout;
    ok(!files.includes('roadmap.md'), 'dropped commit change is absent from the new tree');
    ok(files.includes('reader.txt') && files.includes('cleanup.txt'), 'kept changes are present');
  }
  {
    const { repo, base, hashes } = await linearRepo('reorder');
    const range = await g.getRebaseRange(repo, base);
    const reordered = [hashes[0], hashes[2], hashes[1], hashes[3]];
    const todo = defaultTodo(range).slice().sort((a, b) => reordered.indexOf(a.hash) - reordered.indexOf(b.hash));
    const plan = await g.previewInteractiveRebase(repo, { base, todo });
    ok(plan.valid); eq(plan.summary.reordered, true);
    eq(plan.result.map((r) => r.subject).join('|'), 'feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup');
    await g.startInteractiveRebase(repo, { base, todo });
    const log = await subjects(repo, base);
    eq(log.join('|'), 'feat: add reader|docs: add roadmap|fix: tune reader|chore: final cleanup', 'reordered history matches the todo');
    ok(fs.existsSync(path.join(repo, 'roadmap.md')), 'reordered commit content applied');
  }
  {
    const { repo, base, hashes } = await linearRepo('squash');
    const range = await g.getRebaseRange(repo, base);
    const todo = defaultTodo(range).map((item) => {
      if (item.hash === hashes[2]) return { ...item, action: 'squash' };
      if (item.hash === hashes[3]) return { ...item, action: 'fixup', message: 'fix: reader consolidated\n\nSquashes the reader fixes.' };
      return item;
    });
    const plan = await g.previewInteractiveRebase(repo, { base, todo });
    ok(plan.valid, 'squash todo is valid: ' + JSON.stringify(plan.errors));
    eq(plan.summary.squash, 1); eq(plan.summary.fixup, 1); eq(plan.summary.result, 2);
    eq(plan.result[1].kind, 'squash');
    eq(plan.result[1].subject, 'fix: reader consolidated');
    eq(plan.result[1].message, 'fix: reader consolidated\n\nSquashes the reader fixes.');
    eq(plan.result[1].sources.length, 3);
    await g.startInteractiveRebase(repo, { base, todo });
    const log = await subjects(repo, base);
    eq(log.length, 2, 'squash and fixup collapse three commits into one');
    eq(log.join('|'), 'feat: add reader|fix: reader consolidated');
    eq(await bodyOf(repo, 'HEAD'), 'Squashes the reader fixes.');
    ok(fs.existsSync(path.join(repo, 'reader.txt')) && fs.existsSync(path.join(repo, 'pane.css')) && fs.existsSync(path.join(repo, 'roadmap.md')) && fs.existsSync(path.join(repo, 'cleanup.txt')), 'all squashed changes are present');
  }
  {
    const { repo, base, hashes } = await linearRepo('squash-default');
    const range = await g.getRebaseRange(repo, base);
    const todo = defaultTodo(range).map((item) => item.hash === hashes[2] ? { ...item, action: 'squash' } : item);
    const plan = await g.previewInteractiveRebase(repo, { base, todo });
    await g.startInteractiveRebase(repo, { base, todo });
    eq((await subjects(repo, base)).length, 3);
    const actual = await g.gitOrThrow(repo, ['show', '-s', '--format=%B', 'HEAD~1']).then((r) => r.stdout.replace(/\s+$/, '').replace(/\r\n/g, '\n'));
    eq(actual, plan.result[1].message, 'default squash message matches the preview');
  }

  {
    const { repo, base, hashes } = await linearRepo('squash-multi');
    const range = await g.getRebaseRange(repo, base);
    const todo = defaultTodo(range).map((item) => (item.hash === hashes[2] || item.hash === hashes[3]) ? { ...item, action: 'squash' } : item);
    const plan = await g.previewInteractiveRebase(repo, { base, todo });
    ok(plan.valid); eq(plan.summary.result, 2); eq(plan.result[1].sources.length, 3);
    await g.startInteractiveRebase(repo, { base, todo });
    eq((await subjects(repo, base)).length, 2, 'two squashes collapse into one commit');
    const actual = await g.gitOrThrow(repo, ['show', '-s', '--format=%B', 'HEAD']).then((r) => r.stdout.replace(/\s+$/, '').replace(/\r\n/g, '\n'));
    eq(actual, plan.result[1].message, 'multi-squash default message matches the preview');
  }
  {
    const { repo, base, hashes } = await linearRepo('fixup-only');
    const range = await g.getRebaseRange(repo, base);
    const todo = defaultTodo(range).map((item) => item.hash === hashes[1] ? { ...item, action: 'fixup' } : item);
    const plan = await g.previewInteractiveRebase(repo, { base, todo });
    eq(plan.summary.fixup, 1); eq(plan.result.length, 3); eq(plan.result[0].kind, 'fixup');
    eq(plan.result[0].message, 'feat: add reader\n\nAdds the first reading pane.', 'fixup keeps the leader message');
    await g.startInteractiveRebase(repo, { base, todo });
    eq((await subjects(repo, base)).join('|'), 'feat: add reader|docs: add roadmap|chore: final cleanup');
    eq(await bodyOf(repo, 'HEAD~2'), 'Adds the first reading pane.');
  }
  {
    const { repo, base, hashes } = await linearRepo('merge-blocker');
    await g.createBranch(repo, 'side', hashes[1], true);
    await commitFile(repo, 'side.txt', 'side\n', 'side: parallel work');
    await g.switchBranch(repo, 'main');
    await g.mergeBranch(repo, 'side');
    const blocked = await g.getRebaseRange(repo, base);
    ok(blocked.blockers.some((b) => b.code === 'NON_LINEAR_HISTORY'), 'merge history is blocked');
    await expectReject(g.startInteractiveRebase(repo, { base, todo: defaultTodo(blocked) }), 'NON_LINEAR_HISTORY');
  }

  console.log('4 · conflict continue applies reword and finishes');
  async function conflictRepo(name) {
    const repo = await initRepo(name);
    const base = await commitFile(repo, 'shared.txt', 'base\n', 'base: shared file');
    await g.switchBranch(repo, 'main');
    await g.createBranch(repo, 'topic', base, true);
    const t1 = await commitFile(repo, 'shared.txt', 'topic side\n', 'topic: feature change');
    const t2 = await commitFile(repo, 'helper.txt', 'helper\n', 'topic: add helper');
    const t3 = await commitFile(repo, 'notes.txt', 'notes\n', 'topic: add notes');
    await g.switchBranch(repo, 'main');
    const mainCommit = await commitFile(repo, 'shared.txt', 'main side\n', 'main: advance shared file');
    await g.switchBranch(repo, 'topic');
    return { repo, base, mainCommit, t1, t2, t3 };
  }
  {
    const { repo, mainCommit, t1, t2, t3 } = await conflictRepo('conflict-continue');
    const range = await g.getRebaseRange(repo, mainCommit);
    eq(range.commits.length, 3, 'divergent upstream still yields the branch commits');
    const todo = [
      { action: 'pick', hash: t1 },
      { action: 'reword', hash: t2, message: 'topic: helper reworded after conflict' },
      { action: 'pick', hash: t3 },
    ];
    let caught = null;
    try { await g.startInteractiveRebase(repo, { base: mainCommit, todo }); } catch (error) { caught = error; }
    ok(caught && caught.code === 'CONFLICT', 'conflict is surfaced as CONFLICT');
    eq(caught.status, 409);
    const info = await g.getRepoInfo(repo);
    eq(info.operation?.type, 'rebase'); ok(info.operation?.interactive, 'interactive flag set');
    eq(info.operation.step, 1); eq(info.operation.total, 3);
    eq(info.operation.current?.action, 'pick'); eq(info.operation.current?.hash, t1);
    eq(info.counts.conflicted, 1);
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'resolved\n', 'utf8');
    await g.stageFiles(repo, ['shared.txt']);
    await g.continueOperation(repo);
    eq((await g.getRepoInfo(repo)).operation, null, 'continue finished the rebase');
    const log = await subjects(repo, mainCommit);
    eq(log.join('|'), 'topic: feature change|topic: helper reworded after conflict|topic: add notes');
    eq(await subjectOf(repo, 'HEAD~1'), 'topic: helper reworded after conflict');
    eq(await subjectOf(repo, 'HEAD~2'), 'topic: feature change');
    eq((await g.getCommitDetail(repo, 'HEAD~2')).parents[0], mainCommit, 'rebased commits land on the chosen base');
    eq(fs.existsSync(path.join(repo, 'helper.txt')), true);
    eq(await stateDirExists(repo), false, 'state cleaned after conflict continues successfully');
  }

  console.log('5 · conflict skip and abort');
  {
    const { repo, mainCommit, t1, t2, t3 } = await conflictRepo('conflict-skip');
    const range = await g.getRebaseRange(repo, mainCommit);
    await expectReject(g.startInteractiveRebase(repo, { base: mainCommit, todo: defaultTodo(range) }), 'CONFLICT');
    await g.skipOperation(repo);
    eq((await g.getRepoInfo(repo)).operation, null, 'skip finished the rebase');
    const log = await subjects(repo, mainCommit);
    eq(log.join('|'), 'topic: add helper|topic: add notes', 'conflicted commit is skipped');
    ok(!log.includes('topic: feature change'));
  }
  {
    const { repo, mainCommit, t1 } = await conflictRepo('conflict-abort');
    const oldHead = await headOf(repo);
    const beforeStatus = await g.getStatus(repo);
    const range = await g.getRebaseRange(repo, mainCommit);
    await expectReject(g.startInteractiveRebase(repo, { base: mainCommit, todo: defaultTodo(range) }), 'CONFLICT');
    ok((await g.getRepoInfo(repo)).operation?.type === 'rebase');
    await g.abortOperation(repo);
    eq(await headOf(repo), oldHead, 'abort restores the exact original HEAD');
    const after = await g.getRepoInfo(repo);
    eq(after.operation, null); eq(after.branch, 'topic');
    eq(after.head.hash, oldHead);
    eq((await g.getStatus(repo)).files.length, beforeStatus.files.length, 'abort restores clean working tree');
    eq(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'topic side\n', 'aborted conflict content is restored');
    eq(await stateDirExists(repo), false, 'state dir cleaned after abort');
    eq((await g.listInteractiveRebaseBackups(repo)).backups.length, 0, 'aborting an interactive rebase removes its redundant backup');
  }

  console.log('6 · validation failures leave HEAD and worktree untouched');
  {
    const { repo, base, hashes } = await linearRepo('validation-failure');
    const oldHead = await headOf(repo);
    const todo = defaultTodo(await g.getRebaseRange(repo, base)).map((item) => item.hash === hashes[1] ? { ...item, action: 'reword', message: '' } : item);
    await expectReject(g.startInteractiveRebase(repo, { base, todo }), 'REWORD_MESSAGE_REQUIRED');
    eq(await headOf(repo), oldHead);
    eq((await g.getRepoInfo(repo)).operation, null);
    eq(await stateDirExists(repo), false);
    const beforeRefs = (await g.gitOrThrow(repo, ['for-each-ref', '--format=%(refname)', 'refs/gitrail/rebase-backups'])).stdout.trim();
    eq(beforeRefs, '', 'no backup ref is left behind by invalid todo');
  }

  console.log('7 · skip guard for squash/fixup group leaders, then continue and recover');
  {
    const { repo, mainCommit, t1, t2, t3 } = await conflictRepo('skip-group-guard');
    const oldHead = await headOf(repo);
    const todo = [
      { action: 'reword', hash: t1, message: 'topic: feature reworded after skip guard' },
      { action: 'squash', hash: t2 },
      { action: 'pick', hash: t3 },
    ];
    let caught = null;
    try { await g.startInteractiveRebase(repo, { base: mainCommit, todo }); } catch (error) { caught = error; }
    ok(caught && caught.code === 'CONFLICT', 'group-leader todo pauses on a conflict');
    const pausedHead = await headOf(repo);
    const gitDir = await g.getGitDir(repo);
    const todoPath = path.join(gitDir, 'rebase-merge', 'git-rebase-todo');
    const originalTodo = fs.readFileSync(todoPath, 'utf8');
    ok(/^squash\s+/m.test(originalTodo), 'remaining todo starts with squash');
    for (const token of ['squash', 's', 'fixup', 'f']) {
      const lines = originalTodo.trim().split(/\r?\n/);
      lines[0] = lines[0].replace(/^\S+/, token);
      fs.writeFileSync(todoPath, lines.join('\n') + '\n', 'utf8');
      const rejected = await expectReject(g.skipOperation(repo), 'SKIP_WOULD_FOLD_FOLLOWING_COMMITS');
      eq(rejected.status, 409, 'unsafe skip is rejected (' + token + ')');
      const still = await g.getRepoInfo(repo);
      eq(still.operation?.type, 'rebase', 'rejected skip leaves rebase in progress (' + token + ')');
      eq(still.operation?.current?.hash, t1, 'rejected skip keeps the stopped commit (' + token + ')');
      eq(await headOf(repo), pausedHead, 'rejected skip does not move HEAD (' + token + ')');
    }
    for (const dropToken of ['drop', 'd']) {
      fs.writeFileSync(todoPath, dropToken + ' ' + t3 + ' dropped notes\n' + originalTodo, 'utf8');
      await expectReject(g.skipOperation(repo), 'SKIP_WOULD_FOLD_FOLLOWING_COMMITS');
      eq((await g.getRepoInfo(repo)).operation?.type, 'rebase', 'rejected skip with leading drop keeps rebase (' + dropToken + ')');
    }
    fs.writeFileSync(todoPath, originalTodo, 'utf8');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'resolved\n', 'utf8');
    await g.stageFiles(repo, ['shared.txt']);
    const continued = await g.continueOperation(repo);
    ok(continued.rebaseCompleted, 'continue completion returns the rebase backup');
    eq(continued.rebaseCompleted?.oldHead, oldHead, 'completion oldHead matches pre-rebase HEAD');
    eq(continued.rebaseCompleted?.previousBranch, 'topic', 'completion keeps the previous branch');
    ok(continued.rebaseCompleted?.backupRef?.startsWith('refs/gitrail/rebase-backups/'), 'completion exposes the backup ref');
    const continuedList = await g.listInteractiveRebaseBackups(repo);
    eq(continuedList.backups.length, 1, 'continue completion persists backup metadata');
    eq(continuedList.backups[0].resultHead, continued.rebaseCompleted.head, 'continue completion records the new head');
    eq(continuedList.backups[0].previousBranch, 'topic', 'continue completion records the previous branch');
    eq(continuedList.backups[0].canRestore, true, 'continue completion backup is restorable');
    eq((await g.getRepoInfo(repo)).operation, null, 'continue completes the rebase after the rejected skips');
    eq((await subjects(repo, mainCommit)).join('|'), 'topic: feature reworded after skip guard|topic: add notes', 'continue after refused skip keeps the planned squash result');
    eq(await stateDirExists(repo), false, 'interactive state is cleaned after completing via continue');
    const recovered = await g.recoverInteractiveRebase(repo, {
      backupRef: continued.rebaseCompleted.backupRef,
      expectedHead: continued.rebaseCompleted.head,
      previousBranch: continued.rebaseCompleted.previousBranch,
    });
    eq(recovered.head, oldHead, 'backup from continue completion restores pre-rebase HEAD');
    eq(await headOf(repo), oldHead);
    eq((await subjects(repo, mainCommit)).join('|'), 'topic: feature change|topic: add helper|topic: add notes', 'recovered history is the original topic');
    eq(await stateDirExists(repo), false, 'state stays cleaned after recovery');
    eq((await g.listInteractiveRebaseBackups(repo)).backups.length, 0, 'completion recovery removes persistent backup metadata');
  }
  {
    const repo = await initRepo('skip-squash-member');
    const base = await commitFile(repo, 'shared.txt', 'base\n', 'base');
    await g.createBranch(repo, 'topic', base, true);
    const a1 = await commitFile(repo, 'helper.txt', 'helper\n', 'a1: helper');
    const a2 = await commitFile(repo, 'shared.txt', 'topic side\n', 'a2: shared');
    const a3 = await commitFile(repo, 'notes.txt', 'notes\n', 'a3: notes');
    await g.switchBranch(repo, 'main');
    const mainCommit = await commitFile(repo, 'shared.txt', 'main side\n', 'main: advance shared');
    await g.switchBranch(repo, 'topic');
    const oldHead = await headOf(repo);
    let caught = null;
    try {
      await g.startInteractiveRebase(repo, { base: mainCommit, todo: [
        { action: 'pick', hash: a1 },
        { action: 'squash', hash: a2 },
        { action: 'squash', hash: a3 },
      ] });
    } catch (error) { caught = error; }
    ok(caught && caught.code === 'CONFLICT', 'squash member conflict is surfaced');
    eq((await g.getRepoInfo(repo)).operation?.current?.action, 'squash', 'stop is on a squash member');
    const skipped = await g.skipOperation(repo);
    ok(skipped.rebaseCompleted, 'skip of a conflicted squash member is allowed and completes');
    eq(skipped.rebaseCompleted?.oldHead, oldHead, 'skip completion carries the backup oldHead');
    eq((await g.getRepoInfo(repo)).operation, null, 'skip of the squash member completes the rebase');
    eq(await stateDirExists(repo), false, 'state cleaned after skipping a squash member');
  }

  console.log('REBASE BACKEND CHECKS PASSED: ' + checks);

  console.log('8 · legacy backup without metadata fails closed');
  {
    const { repo } = await linearRepo('legacy-backup');
    const oldHead = await headOf(repo);
    await g.gitOrThrow(repo, ['update-ref', 'refs/gitrail/rebase-backups/legacy-no-record', oldHead]);
    const listed = await g.listInteractiveRebaseBackups(repo);
    eq(listed.backups.length, 1, 'legacy backup ref is still listed');
    eq(listed.backups[0].hasMetadata, false, 'legacy backup reports missing metadata');
    eq(listed.backups[0].canRestore, false, 'legacy backup cannot be restored without verification metadata');
    ok(listed.backups[0].blockers.some((blocker) => blocker.code === 'REBASE_BACKUP_METADATA_MISSING'), 'legacy backup explains its missing metadata');
  }
  console.log('Sandbox preserved at ' + SANDBOX);
} catch (error) {
  console.error('REBASE TEST ERROR', error.stack || error);
  process.exitCode = 1;
}
