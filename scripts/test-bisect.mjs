import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as g from '../server/git.mjs';
import * as b from '../server/bisect.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-sandbox', 'w2-bisect');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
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
  await g.gitOrThrow(repo, ['config', 'user.email', 'w2-bisect@example.test']);
  await g.gitOrThrow(repo, ['config', 'user.name', 'W2 Bisect Test']);
  await g.gitOrThrow(repo, ['config', 'commit.gpgsign', 'false']);
  await g.gitOrThrow(repo, ['config', 'core.autocrlf', 'false']);
  return repo;
}

async function commitFile(repo, file, content, subject) {
  fs.writeFileSync(path.join(repo, file), content, 'utf8');
  await g.stageFiles(repo, [file]);
  await g.gitOrThrow(repo, ['commit', '-q', '-m', subject]);
  return (await g.gitOrThrow(repo, ['rev-parse', 'HEAD'])).stdout.trim();
}

async function bugRepo(name, count = 8) {
  const repo = await initRepo(name);
  const hashes = [];
  for (let i = 1; i <= count; i += 1) {
    const content = i >= 5 ? 'bug-introduced at ' + i + '\n' : 'works at ' + i + '\n';
    hashes.push(await commitFile(repo, 'state.txt', content, 'commit ' + i));
  }
  return { repo, hashes };
}

async function gitDirOf(repo) { return (await g.gitOrThrow(repo, ['rev-parse', '--absolute-git-dir'])).stdout.trim(); }
async function stateFilePath(repo) { return path.join(await gitDirOf(repo), 'gitrail-bisect', 'state.json'); }
async function readSaved(repo) { return JSON.parse(fs.readFileSync(await stateFilePath(repo), 'utf8')); }
async function headOf(repo) { return (await g.gitOrThrow(repo, ['rev-parse', 'HEAD'])).stdout.trim(); }
async function branchOf(repo) {
  const result = await g.runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return result.ok ? result.stdout.trim() : null;
}
function verdictFor(hashes, hash) { return hashes.indexOf(hash) >= 4 ? 'bad' : 'good'; }

async function markToCompletion(repo, hashes) {
  let state = await b.getBisectState(repo);
  let steps = 0;
  while (state.phase !== 'completed' && steps < 16) {
    const current = state.current.hash;
    const before = state.decisions;
    state = await b.markBisect(repo, { verdict: verdictFor(hashes, current), rev: current });
    eq(state.decisions, before + 1, 'decision count increments after mark');
    steps += 1;
  }
  return { state, steps };
}

try {
  console.log('1 · start validation, original HEAD/branch snapshot, operation lock');
  {
    const { repo, hashes } = await bugRepo('validation');
    await expectReject(b.startBisect(repo, {}), 'BISECT_BAD_REQUIRED');
    await expectReject(b.startBisect(repo, { bad: hashes[7] }), 'BISECT_GOOD_REQUIRED');
    await expectReject(b.startBisect(repo, { bad: hashes[7], good: '   ' }), 'BISECT_GOOD_REQUIRED');
    const invalid = await expectReject(b.startBisect(repo, { bad: '--help', good: hashes[0] }), 'INVALID_REVISION');
    ok(!invalid.message.includes(repo) && !String(invalid.detail || '').includes(repo), 'invalid revision error does not leak the repo path');
    await expectReject(b.startBisect(repo, { bad: hashes[7], good: 'no-such-ref' }), 'INVALID_REVISION');
    await expectReject(b.startBisect(repo, { bad: hashes[3], good: hashes[3] }), 'BISECT_SAME_COMMIT');
    await expectReject(b.startBisect(repo, { bad: hashes[2], good: hashes[6] }), 'BISECT_NOT_ANCESTOR');

    fs.appendFileSync(path.join(repo, 'state.txt'), 'dirty local change\n', 'utf8');
    await expectReject(b.startBisect(repo, { bad: hashes[7], good: hashes[0] }), 'BISECT_DIRTY_WORKTREE');
    eq(await g.getOperationState(repo), null, 'rejected dirty start leaves no bisect state');
    ok(!fs.existsSync(await stateFilePath(repo)), 'rejected dirty start writes no saved state');
    await g.gitOrThrow(repo, ['checkout', '--', 'state.txt']);
    eq((await g.getStatus(repo)).files.length, 0, 'fixture cleaned after dirty start rejection');

    let state = await b.startBisect(repo, { bad: hashes[7], good: hashes[0] });
    eq(state.active, true, 'start activates bisect');
    eq(state.phase, 'running', 'start enters running phase');
    eq(state.startedByGitrail, true, 'startedByGitrail marks our saved state');
    eq(state.originalHead, hashes[7], 'original HEAD is saved before start');
    eq(state.originalBranch, 'main', 'original branch is saved before start');
    eq(state.originalDetached, false, 'original branch is not detached');
    eq(state.bad.hash, hashes[7], 'bad commit is recorded');
    eq(state.good.hash, hashes[0], 'good commit is recorded');
    eq(state.bad.subject, 'commit 8', 'bad commit summary includes subject');
    ok(state.current && state.current.hash !== hashes[7] && state.current.hash !== hashes[0], 'current candidate is a middle commit');
    eq(typeof state.remaining, 'number', 'remaining candidates estimate is numeric');
    eq(typeof state.estimatedSteps, 'number', 'estimated steps is numeric');
    eq(state.remaining, 3, 'remaining matches git midpoint count for 8 commits');
    eq(state.estimatedSteps, 2, 'estimated steps matches git rough step count');
    eq(state.decisions, 0, 'no decisions yet');
    eq(state.workspace.clean, true, 'workspace reports clean');
    eq(state.result, null, 'no result while running');
    eq(state.supported, true, 'standard good/bad terms supported');
    ok(state.log.includes('# bad: [' + hashes[7] + ']'), 'bisect log records bad endpoint');
    ok(state.log.includes('# good: [' + hashes[0] + ']'), 'bisect log records good endpoint');
    ok(state.log.includes('git bisect start'), 'bisect log records start command');

    const saved = await readSaved(repo);
    eq(saved.originalHead, hashes[7], 'state file persists original HEAD');
    eq(saved.originalBranch, 'main', 'state file persists original branch');
    eq(saved.version, 1, 'state file carries schema version');
    eq(await g.getOperationState(repo).then((op) => op?.type), 'bisect', 'repo operation state reports bisect');
    eq(await branchOf(repo), null, 'bisect checkout is detached');
    const info = await g.getRepoInfo(repo);
    eq(info.operation?.type, 'bisect', 'repo info exposes bisect operation');
    eq(info.capabilities?.merge.enabled, false, 'operation lock disables merge while bisecting');
    eq(info.capabilities?.continueOperation.enabled, false, 'generic continue stays disabled for bisect');
    await expectReject(g.cherryPickCommit(repo, hashes[0]), 'OPERATION_IN_PROGRESS');
    await expectReject(b.startBisect(repo, { bad: hashes[7], good: hashes[0] }), 'BISECT_IN_PROGRESS');
    eq((await g.getOperationState(repo))?.type, 'bisect', 'nested start rejection keeps bisect active');
    console.log('  validation & start passed, checks=' + checks);
  }

  console.log('2 · explicit revision marks, dirty/conflict guards, completion, reset, dismiss');
  {
    const { repo, hashes } = await bugRepo('flow');
    let state = await b.startBisect(repo, { bad: hashes[7], good: hashes[0] });
    const initialCurrent = state.current.hash;
    const initialLog = state.log;
    await expectReject(b.markBisect(repo, { verdict: 'good' }), 'BISECT_REV_REQUIRED');
    await expectReject(b.markBisect(repo, { verdict: 'bad', rev: '' }), 'BISECT_REV_REQUIRED');
    await expectReject(b.markBisect(repo, { verdict: 'bad', rev: hashes[0] }), 'BISECT_REV_MISMATCH');
    await expectReject(b.markBisect(repo, { verdict: 'maybe', rev: initialCurrent }), 'BISECT_INVALID_VERDICT');
    await expectReject(b.markBisect(repo, { verdict: 'good', rev: initialCurrent + '^!' }), 'INVALID_REVISION');
    state = await b.getBisectState(repo);
    eq(state.current.hash, initialCurrent, 'rejected marks leave the candidate unchanged');
    eq(state.log, initialLog, 'rejected marks leave the bisect log unchanged');
    eq(state.decisions, 0, 'rejected marks do not count as decisions');
    eq(await headOf(repo), initialCurrent, 'rejected marks do not move HEAD');

    fs.appendFileSync(path.join(repo, 'state.txt'), 'dirty local change\n', 'utf8');
    const savedBefore = fs.readFileSync(await stateFilePath(repo), 'utf8');
    await expectReject(b.markBisect(repo, { verdict: verdictFor(hashes, initialCurrent), rev: initialCurrent }), 'BISECT_DIRTY_WORKTREE');
    const dirtyState = await b.getBisectState(repo);
    eq(dirtyState.active, true, 'dirty mark keeps bisect active');
    eq(dirtyState.current.hash, initialCurrent, 'dirty mark keeps the candidate');
    eq(dirtyState.log, initialLog, 'dirty mark leaves log untouched');
    eq(fs.readFileSync(await stateFilePath(repo), 'utf8'), savedBefore, 'dirty mark leaves saved state untouched');
    eq(dirtyState.workspace.clean, false, 'dirty state is reported to the UI');
    await g.gitOrThrow(repo, ['checkout', '--', 'state.txt']);

    // Build unmerged index entries without starting a merge so the conflict guard is exercised.
    const baseTree = (await g.gitOrThrow(repo, ['rev-parse', hashes[2] + '^{tree}'])).stdout.trim();
    const oursTree = (await g.gitOrThrow(repo, ['rev-parse', hashes[3] + '^{tree}'])).stdout.trim();
    const theirsTree = (await g.gitOrThrow(repo, ['rev-parse', hashes[4] + '^{tree}'])).stdout.trim();
    const readTree = await g.runGit(repo, ['read-tree', '-m', baseTree, oursTree, theirsTree]);
    eq(readTree.ok, true, 'conflict fixture read-tree succeeded');
    eq((await g.getStatus(repo)).files.some((file) => file.conflicted), true, 'conflict fixture produces an unmerged path');
    await expectReject(b.markBisect(repo, { verdict: verdictFor(hashes, initialCurrent), rev: initialCurrent }), 'BISECT_CONFLICT');
    const conflictState = await b.getBisectState(repo);
    eq(conflictState.active, true, 'conflicted mark keeps bisect active');
    eq(conflictState.current.hash, initialCurrent, 'conflicted mark keeps the candidate');
    eq(conflictState.log, initialLog, 'conflicted mark leaves log untouched');
    eq(conflictState.workspace.counts.conflicted, 1, 'conflict count is reported');
    await g.gitOrThrow(repo, ['reset', '--hard', 'HEAD']);

    const { state: finished, steps } = await markToCompletion(repo, hashes);
    eq(finished.active, true, 'completed bisect remains active until reset');
    eq(finished.phase, 'completed', 'phase becomes completed');
    eq(finished.result?.ambiguous, false, 'first bad commit is unambiguous');
    eq(finished.result?.firstBad?.hash, hashes[4], 'first bad commit is commit 5');
    eq(finished.result?.firstBadHash, hashes[4], 'first bad hash matches');
    eq(finished.result?.firstBad?.subject, 'commit 5', 'first bad subject is resolved');
    eq(finished.decisions, steps, 'decision count matches completed steps');
    eq(finished.remaining, 0, 'completed bisect reports zero remaining');
    eq(finished.estimatedSteps, 0, 'completed bisect reports zero estimated steps');
    ok(finished.log.includes('# first bad commit: [' + hashes[4] + ']'), 'log records the first bad commit');
    ok(finished.result?.log.includes('# first bad commit: [' + hashes[4] + ']'), 'result carries the bisect log');
    eq(finished.current.hash, hashes[4], 'HEAD is checked out at the first bad commit');
    eq((await readSaved(repo)).result.firstBadHash, hashes[4], 'completion result is persisted in state file');
    const savedAfterSteps = await readSaved(repo);
    eq(savedAfterSteps.originalBranch, 'main', 'completion preserves original branch metadata');
    eq(savedAfterSteps.originalHead, hashes[7], 'completion preserves original HEAD metadata');
    await expectReject(b.markBisect(repo, { verdict: 'bad', rev: hashes[4] }), 'BISECT_ALREADY_FINISHED');
    eq((await b.getBisectState(repo)).result.firstBad.hash, hashes[4], 'mark after completion does not lose the result');

    let reset = await b.resetBisect(repo);
    eq(reset.active, false, 'reset ends bisect');
    eq(reset.phase, 'completed', 'phase stays completed after reset so the result remains visible');
    eq(reset.restored, true, 'reset marks restoration');
    eq(reset.result?.firstBad?.hash, hashes[4], 'reset keeps first bad result');
    eq(reset.result?.log.includes('# first bad commit:'), true, 'reset keeps bisect log for the log entry');
    eq(reset.originalBranch, 'main', 'reset reports original branch');
    eq(await branchOf(repo), 'main', 'reset restores original branch');
    eq(await headOf(repo), hashes[7], 'reset restores original HEAD');
    eq(await g.getOperationState(repo), null, 'reset clears operation state');
    eq(await g.getRepoInfo(repo).then((r) => r.operation), null, 'repo info is idle after reset');
    eq(fs.existsSync(path.join(await gitDirOf(repo), 'BISECT_LOG')), false, 'git bisect files are removed after reset');
    ok(fs.existsSync(await stateFilePath(repo)), 'saved completion record survives reset');
    const resetAgain = await b.resetBisect(repo);
    eq(resetAgain.active, false, 'reset is idempotent');
    eq(resetAgain.result?.firstBad?.hash, hashes[4], 'idempotent reset keeps result');
    const dismissed = await b.dismissBisect(repo);
    eq(dismissed.phase, 'idle', 'dismiss clears completed phase');
    eq(dismissed.result, null, 'dismiss clears result');
    eq(fs.existsSync(await stateFilePath(repo)), false, 'dismiss removes saved state file');
    console.log('  mark flow & reset passed, checks=' + checks);
  }

  console.log('3 · dirty reset is blocked and keeps every bit of bisect state');
  {
    const { repo, hashes } = await bugRepo('dirty-reset');
    let state = await b.startBisect(repo, { bad: hashes[7], good: hashes[0] });
    const candidateBefore = state.current.hash;
    fs.appendFileSync(path.join(repo, 'state.txt'), 'local edit that blocks checkout\n', 'utf8');
    const savedBefore = fs.readFileSync(await stateFilePath(repo), 'utf8');
    const logBefore = state.log;
    const blocked = await expectReject(b.resetBisect(repo), 'BISECT_RESET_BLOCKED');
    eq(blocked.status, 409, 'blocked reset is a conflict response');
    ok(!blocked.message.includes(repo) && !String(blocked.detail || '').includes(repo), 'blocked reset error does not leak the absolute repo path');
    const after = await b.getBisectState(repo);
    eq(after.active, true, 'blocked reset keeps bisect active');
    eq(after.phase, 'running', 'blocked reset keeps running phase');
    eq(after.current.hash, candidateBefore, 'blocked reset keeps HEAD at the candidate');
    eq(after.originalHead, hashes[7], 'blocked reset keeps original HEAD metadata');
    eq(after.originalBranch, 'main', 'blocked reset keeps original branch metadata');
    eq(after.log, logBefore, 'blocked reset keeps bisect log');
    eq(fs.readFileSync(await stateFilePath(repo), 'utf8'), savedBefore, 'blocked reset keeps saved state byte-for-byte');
    eq((await g.getOperationState(repo))?.type, 'bisect', 'blocked reset keeps git bisect operation state');
    eq(await headOf(repo), candidateBefore, 'blocked reset does not move HEAD');
    await g.gitOrThrow(repo, ['checkout', '--', 'state.txt']);
    const reset = await b.resetBisect(repo);
    eq(reset.active, false, 'reset succeeds after cleaning the worktree');
    eq(reset.phase, 'idle', 'aborted bisect without completion returns to idle');
    eq(reset.result, null, 'aborted bisect has no first bad result');
    eq(await branchOf(repo), 'main', 'reset after cleanup restores the branch');
    eq(await headOf(repo), hashes[7], 'reset after cleanup restores HEAD');
    console.log('  dirty reset guard passed, checks=' + checks);
  }

  console.log('4 · skip steps and ambiguous only-skipped completion');
  {
    const { repo, hashes } = await bugRepo('skip');
    let state = await b.startBisect(repo, { bad: hashes[7], good: hashes[0] });
    const skippedHash = state.current.hash;
    const prevDecisions = state.decisions;
    state = await b.markBisect(repo, { verdict: 'skip', rev: skippedHash });
    eq(state.active, true, 'skip keeps bisect active while candidates remain');
    eq(state.decisions, prevDecisions + 1, 'skip counts as a decision');
    ok(state.log.includes('# skip: [' + skippedHash + ']'), 'skip is recorded in bisect log');
    ok(state.log.includes('git bisect skip ' + skippedHash), 'skip command is recorded');
    eq(state.phase, 'running', 'skip with remaining candidates keeps running phase');
    ok(state.current && state.current.hash !== skippedHash, 'skip moves to another candidate');
    const { state: skippedFinish } = await markToCompletion(repo, hashes);
    eq(skippedFinish.phase, 'completed', 'bisect can finish after a skip');
    ok(skippedFinish.result && (skippedFinish.result.firstBad || skippedFinish.result.ambiguous), 'skip flow produces a completion result');
    if (skippedFinish.result.firstBad) eq(skippedFinish.result.firstBad.hash, hashes[4], 'skip flow still finds commit 5 as first bad');
    const skippedReset = await b.resetBisect(repo);
    eq(skippedReset.active, false, 'reset after skip flow succeeds');
    eq(await branchOf(repo), 'main', 'reset after skip flow restores main');

    const small = await bugRepo('skip-all', 5);
    let smallState = await b.startBisect(small.repo, { bad: small.hashes[4], good: small.hashes[2] });
    eq(smallState.current.hash, small.hashes[3], 'single candidate is checked out');
    const ambiguous = await b.markBisect(small.repo, { verdict: 'skip', rev: small.hashes[3] });
    eq(ambiguous.phase, 'completed', 'skipping the last candidate finishes bisect');
    eq(ambiguous.active, true, 'only-skipped bisect still waits for reset');
    eq(ambiguous.result?.ambiguous, true, 'only-skipped completion is marked ambiguous');
    eq(ambiguous.result?.firstBad, null, 'only-skipped completion has no single first bad commit');
    ok((ambiguous.result?.possibleFirstBad?.length || 0) >= 2, 'possible first bad candidates are returned');
    ok(ambiguous.log.includes('only skipped commits left to test'), 'log records only-skipped state');
    const ambiguousReset = await b.resetBisect(small.repo);
    eq(ambiguousReset.active, false, 'only-skipped reset succeeds');
    eq(ambiguousReset.phase, 'completed', 'only-skipped result survives reset');
    eq(ambiguousReset.result?.ambiguous, true, 'ambiguous result is persisted after reset');
    eq(await branchOf(small.repo), 'main', 'only-skipped reset restores main');
    eq(await headOf(small.repo), small.hashes[4], 'only-skipped reset restores original HEAD');
    console.log('  skip handling passed, checks=' + checks);
  }

  console.log('5 · externally started bisect (attached and detached) and custom terms');
  {
    const { repo, hashes } = await bugRepo('external');
    await g.gitOrThrow(repo, ['bisect', 'start', hashes[7], hashes[0]]);
    let state = await b.getBisectState(repo);
    eq(state.active, true, 'external bisect is detected');
    eq(state.startedByGitrail, false, 'external bisect is not marked as started by Gitrail');
    eq(state.originalBranch, 'main', 'external bisect original branch is read from BISECT_START');
    eq(state.originalHead, hashes[7], 'external bisect original HEAD is resolved');
    eq(state.bad.hash, hashes[7], 'external bisect bad commit is parsed');
    eq(state.good.hash, hashes[0], 'external bisect good commit is parsed');
    eq(state.remaining, 3, 'external bisect remaining estimate matches');
    eq(state.estimatedSteps, 2, 'external bisect steps estimate matches');
    await expectReject(b.startBisect(repo, { bad: hashes[7], good: hashes[0] }), 'BISECT_IN_PROGRESS');
    const current = state.current.hash;
    state = await b.markBisect(repo, { verdict: verdictFor(hashes, current), rev: current });
    eq(state.active, true, 'external bisect can be continued through the module');
    eq(state.decisions, 1, 'external bisect decision count starts at zero');
    const { state: externalFinished } = await markToCompletion(repo, hashes);
    eq(externalFinished.result?.firstBad?.hash, hashes[4], 'external bisect completes with first bad commit');
    const externalReset = await b.resetBisect(repo);
    eq(externalReset.active, false, 'external bisect reset works');
    eq(await branchOf(repo), 'main', 'external bisect reset returns to the original branch');
    eq(await headOf(repo), hashes[7], 'external bisect reset returns to the original HEAD');

    const detached = await bugRepo('external-detached');
    await g.gitOrThrow(detached.repo, ['checkout', '-q', '--detach', detached.hashes[0]]);
    await g.gitOrThrow(detached.repo, ['bisect', 'start', detached.hashes[7], detached.hashes[0]]);
    let detachedState = await b.getBisectState(detached.repo);
    eq(detachedState.originalDetached, true, 'detached external bisect reports detached original state');
    eq(detachedState.originalBranch, null, 'detached external bisect has no original branch');
    eq(detachedState.originalHead, detached.hashes[0], 'detached external bisect resolves original HEAD');
    const detachedReset = await b.resetBisect(detached.repo);
    eq(detachedReset.active, false, 'detached external bisect resets');
    eq(await branchOf(detached.repo), null, 'detached original stays detached');
    eq(await headOf(detached.repo), detached.hashes[0], 'detached original HEAD is restored');

    const custom = await bugRepo('custom-terms');
    const termsStart = await g.runGit(termsStartRepo(custom.repo), ['bisect', 'start', '--term-new=broken', '--term-old=fixed', custom.hashes[7], custom.hashes[0]]);
    eq(termsStart.ok, true, 'custom term bisect fixture starts');
    const customState = await b.getBisectState(custom.repo);
    eq(customState.active, true, 'custom term bisect is detected');
    eq(customState.supported, false, 'custom terms are flagged unsupported');
    ok(customState.unsupportedReason && customState.unsupportedReason.includes('broken'), 'unsupported reason names the custom term');
    await expectReject(b.markBisect(custom.repo, { verdict: 'good', rev: customState.current.hash }), 'BISECT_UNSUPPORTED_TERMS');
    eq((await b.getBisectState(custom.repo)).active, true, 'unsupported mark keeps bisect active');
    const customReset = await b.resetBisect(custom.repo);
    eq(customReset.active, false, 'custom term bisect can still be reset');
    eq(await branchOf(custom.repo), 'main', 'custom term reset restores main');
    console.log('  external & custom terms passed, checks=' + checks);
  }

  console.log('6 · operation lock with another in-progress operation, corrupt state, and restart after completion');
  {
    const repo = await initRepo('other-operation');
    const base = await commitFile(repo, 'shared.txt', 'base\n', 'base');
    await g.createBranch(repo, 'side', base, true);
    await commitFile(repo, 'shared.txt', 'side\n', 'side change');
    await g.switchBranch(repo, 'main');
    const mainCommit = await commitFile(repo, 'shared.txt', 'main\n', 'main change');
    await expectReject(g.mergeBranch(repo, 'side'), 'CONFLICT');
    eq((await g.getOperationState(repo))?.type, 'merge', 'merge conflict fixture is paused');
    await expectReject(b.startBisect(repo, { bad: mainCommit, good: base }), 'OPERATION_IN_PROGRESS');
    eq((await g.getOperationState(repo))?.type, 'merge', 'start rejection keeps the merge state intact');

    const corrupt = await bugRepo('corrupt-state');
    let state = await b.startBisect(corrupt.repo, { bad: corrupt.hashes[7], good: corrupt.hashes[0] });
    const candidate = state.current.hash;
    fs.writeFileSync(await stateFilePath(corrupt.repo), '{not valid json', 'utf8');
    state = await b.getBisectState(corrupt.repo);
    eq(state.active, true, 'corrupt saved state does not hide live bisect');
    eq(state.originalBranch, 'main', 'corrupt saved state falls back to BISECT_START for original branch');
    eq(state.startedByGitrail, false, 'corrupt saved state is treated as external state');
    state = await b.markBisect(corrupt.repo, { verdict: verdictFor(corrupt.hashes, candidate), rev: candidate });
    eq(state.decisions, 1, 'corrupt saved state can still be marked');
    const freshSaved = await readSaved(corrupt.repo);
    eq(freshSaved.version, 1, 'saved state is rewritten after the next mutation');
    const corruptReset = await b.resetBisect(corrupt.repo);
    eq(corruptReset.active, false, 'corrupt saved state can still be reset');
    eq(await branchOf(corrupt.repo), 'main', 'corrupt saved state reset restores main');

    const repeat = await bugRepo('repeat');
    await b.startBisect(repeat.repo, { bad: repeat.hashes[7], good: repeat.hashes[0] });
    const { state: firstDone } = await markToCompletion(repeat.repo, repeat.hashes);
    eq(firstDone.phase, 'completed', 'first run completes');
    await expectReject(b.startBisect(repeat.repo, { bad: repeat.hashes[7], good: repeat.hashes[0] }), 'BISECT_IN_PROGRESS');
    const resetDone = await b.resetBisect(repeat.repo);
    eq(resetDone.result?.firstBad?.hash, repeat.hashes[4], 'completed run result persists after reset');
    const secondRun = await b.startBisect(repeat.repo, { bad: repeat.hashes[7], good: repeat.hashes[0] });
    eq(secondRun.active, true, 'a new bisect can start after the previous run was reset');
    eq(secondRun.phase, 'running', 'new run is running');
    eq(secondRun.result, null, 'new run clears the previous result');
    eq(secondRun.decisions, 0, 'new run starts with zero decisions');
    eq(secondRun.originalBranch, 'main', 'new run snapshots the original branch again');
    const resetSecond = await b.resetBisect(repeat.repo);
    eq(resetSecond.active, false, 'second run reset succeeds');
    console.log('  operation lock, corrupt state & repeat start passed, checks=' + checks);
  }

  console.log('BISECT BACKEND CHECKS PASSED: ' + checks);
} catch (error) {
  console.error('BISECT TEST ERROR', error.stack || error);
  process.exitCode = 1;
}

function termsStartRepo(repo) { return repo; }
