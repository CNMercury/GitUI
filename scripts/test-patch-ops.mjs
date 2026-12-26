import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runGit, getDiff, getStatus, stageFiles, resolveConflict, commitChanges } from '../server/git.mjs';
import {
  applyPatchSelection, getConflictWorkbench, resolveConflictBlocks,
  parseSelectionDiff, analyzeConflictText, buildSelectionPatch, sha256Hex,
} from '../server/patch-ops.mjs';

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function includes(value, part, message) { assert.ok(String(value).includes(part), message + ' (missing ' + JSON.stringify(part) + ')'); checks += 1; }
async function expectReject(promise, code, message) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, message || ('expected rejection ' + code));
  if (code && caught) eq(caught.code, code, (message || 'rejection') + ' code');
  return caught;
}

const ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'gitrail-w3-test-'));
let repoCounter = 0;
async function makeRepo(name) {
  repoCounter += 1;
  const repo = path.join(ROOT, String(repoCounter) + '-' + name);
  await fs.mkdir(repo, { recursive: true });
  const okGit = async (...args) => { const result = await runGit(repo, args); if (!result.ok) throw new Error('git ' + args.join(' ') + ' failed: ' + result.output); return result; };
  await okGit('init', '-b', 'main');
  await okGit('config', 'user.name', 'W3 Backend Test');
  await okGit('config', 'user.email', 'w3-test@example.test');
  await okGit('config', 'core.autocrlf', 'false');
  const write = (name2, value) => fs.writeFile(path.join(repo, name2), value, 'utf8');
  const read = (name2) => fs.readFile(path.join(repo, name2), 'utf8');
  return { repo, git: (...args) => runGit(repo, args), okGit, write, read };
}
function allHunkSelections(parsed) {
  return parsed.hunks.map((hunk) => ({
    hunk: hunk.index,
    lines: hunk.lines.map((line, index) => (line.kind === 'add' || line.kind === 'del' ? index : -1)).filter((index) => index >= 0),
  })).filter((selection) => selection.lines.length > 0);
}
async function selectedDiff(repo, file, staged) {
  const diff = await getDiff(repo, file, staged);
  const parsed = parseSelectionDiff(diff.patch);
  return { diff, parsed, digest: sha256Hex(diff.patch), selections: allHunkSelections(parsed) };
}

try {
  // 1 · hunk staging, two commits from one file, hunk discard, hunk unstage
  console.log('1 · hunk staging, split commit, discard, unstage');
  {
    const t = await makeRepo('hunks');
    const base = Array.from({ length: 24 }, (_, index) => 'line ' + (index + 1)).join('\n') + '\n';
    await t.write('story.txt', base);
    await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    const edited = base.replace('line 2\n', 'line two changed\n').replace('line 22\n', 'line twenty-two changed\n');
    await t.write('story.txt', edited);
    let d = await selectedDiff(t.repo, 'story.txt', false);
    eq(d.parsed.hunks.length, 2, 'two separated edits create two hunks');
    let result = await applyPatchSelection(t.repo, { file: 'story.txt', scope: 'unstaged', action: 'stage', selections: [d.selections[0]], digest: d.digest });
    eq(result.applied.hunks, 1, 'first hunk applied count');
    let staged = await getDiff(t.repo, 'story.txt', true);
    includes(staged.patch, 'line two changed', 'staged diff includes first hunk');
    ok(!staged.patch.includes('line twenty-two changed'), 'staged diff excludes second hunk');
    let unstaged = await getDiff(t.repo, 'story.txt', false);
    ok(unstaged.patch.includes('line twenty-two changed') && !unstaged.patch.includes('line two changed'), 'unstaged diff retains only second hunk');
    const first = await commitChanges(t.repo, { message: 'first hunk commit' });
    eq(first.subject, 'first hunk commit', 'first commit message');
    const treeAfterFirst = (await t.git('show', 'HEAD:story.txt')).stdout;
    includes(treeAfterFirst, 'line two changed', 'first commit contains hunk 1');
    ok(!treeAfterFirst.includes('line twenty-two changed'), 'first commit excludes hunk 2');
    d = await selectedDiff(t.repo, 'story.txt', false);
    eq(d.selections.length, 1, 'only second hunk remains unstaged');
    await applyPatchSelection(t.repo, { file: 'story.txt', scope: 'unstaged', action: 'stage', selections: d.selections, digest: d.digest });
    const second = await commitChanges(t.repo, { message: 'second hunk commit' });
    eq(second.subject, 'second hunk commit', 'second commit message');
    const log = (await t.git('log', '-3', '--format=%s')).stdout.split('\n').filter(Boolean);
    eq(log[0], 'second hunk commit', 'second commit at HEAD');
    eq(log[1], 'first hunk commit', 'first commit preserved below');
    const finalTree = (await t.git('show', 'HEAD:story.txt')).stdout;
    includes(finalTree, 'line twenty-two changed', 'final tree contains hunk 2');
    eq((await getStatus(t.repo)).files.length, 0, 'worktree clean after two commits');

    // hunk discard affects only the selected hunk
    const discardSource = edited.replace('line two changed\n', 'line two AGAIN\n').replace('line twenty-two changed\n', 'line twenty-two AGAIN\n') + 'tail one\ntail two\n';
    await t.write('story.txt', discardSource);
    d = await selectedDiff(t.repo, 'story.txt', false);
    eq(d.parsed.hunks.length, 2, 'discard case has two hunks');
    const before = d.parsed.hunks[1].index;
    await applyPatchSelection(t.repo, { file: 'story.txt', scope: 'unstaged', action: 'discard', selections: [{ hunk: 0, lines: d.selections[0].lines }], digest: d.digest });
    let after = await t.read('story.txt');
    includes(after, 'line two changed', 'discard restored selected hunk to HEAD content');
    ok(!after.includes('line two AGAIN'), 'discard removed selected hunk change');
    includes(after, 'line twenty-two AGAIN', 'discard kept other hunk change');
    ok(after.includes('tail two'), 'discard kept other hunk appended lines');
    ok(before >= 0, 'second hunk index valid');
    await t.okGit('reset', '--hard', 'HEAD');

    // hunk unstage
    const stagedText = edited.replace('line two changed\n', 'line two unstaged\n').replace('line twenty-two changed\n', 'line twenty-two unstaged\n');
    await t.write('story.txt', stagedText);
    await stageFiles(t.repo, ['story.txt']);
    d = await selectedDiff(t.repo, 'story.txt', true);
    eq(d.parsed.hunks.length, 2, 'staged case has two hunks');
    await applyPatchSelection(t.repo, { file: 'story.txt', scope: 'staged', action: 'unstage', selections: [d.selections[0]], digest: d.digest });
    const remainingStaged = await getDiff(t.repo, 'story.txt', true);
    ok(remainingStaged.patch.includes('line twenty-two unstaged') && !remainingStaged.patch.includes('line two unstaged'), 'unstage keeps other staged hunk');
    const unstagedAfter = await getDiff(t.repo, 'story.txt', false);
    ok(unstagedAfter.patch.includes('line two unstaged') && !unstagedAfter.patch.includes('line twenty-two unstaged'), 'unstaged diff now contains just the unstaged hunk');
    await t.okGit('reset', '--hard', 'HEAD');
  }

  // 2 · arbitrary line selection inside one hunk, untracked stage/discard
  console.log('2 · line-level selection and untracked files');
  {
    const t = await makeRepo('lines');
    const base = 'aaa\nbbb\nccc\nddd\neee\nfff\nggg\nhhh\niii\njjj\nkkk\nlll\nmmm\nnnn\nooo\n';
    await t.write('lines.txt', base); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    const changed = 'aaa\nBBB\nccc\nddd\neee\nFFF\nGGG\nhhh\niii\njjj\nkkk\nlll\nmmm\nnnn\nOOO\n';
    await t.write('lines.txt', changed);
    let d = await selectedDiff(t.repo, 'lines.txt', false);
    eq(d.parsed.hunks.length, 2, 'line scenario starts with two hunks');
    const first = d.parsed.hunks[0];
    const addIndex = first.lines.findIndex((line) => line.kind === 'add' && line.text === 'BBB');
    ok(addIndex >= 1, 'BBB addition line index found');
    await applyPatchSelection(t.repo, { file: 'lines.txt', scope: 'unstaged', action: 'stage', selections: [{ hunk: 0, lines: [addIndex] }], digest: d.digest });
    let index = (await t.git('show', ':lines.txt')).stdout;
    includes(index, 'BBB', 'selected added line staged');
    includes(index, 'bbb', 'unselected deletion keeps old line in index');
    ok(!index.includes('FFF') && !index.includes('GGG'), 'other add lines from same hunk not staged');
    includes(index, 'ooo', 'untouched second hunk remains old in index');
    await t.okGit('reset', '--hard', 'HEAD');
    await t.write('lines.txt', changed);
    d = await selectedDiff(t.repo, 'lines.txt', false);
    const delLine = d.parsed.hunks[0].lines.findIndex((line) => line.kind === 'del' && line.text === 'bbb');
    await applyPatchSelection(t.repo, { file: 'lines.txt', scope: 'unstaged', action: 'stage', selections: [{ hunk: 0, lines: [delLine] }], digest: d.digest });
    index = (await t.git('show', ':lines.txt')).stdout;
    ok(!index.includes('bbb') && !index.includes('BBB'), 'staging only a deletion leaves the replacement line unstaged');
    await t.okGit('reset', '--hard', 'HEAD');

    // untracked partial stage: index gets exactly chosen lines, then the rest
    await t.write('brand-new.txt', 'a\nb\nc\nd\n');
    d = await selectedDiff(t.repo, 'brand-new.txt', false);
    eq(d.parsed.hunks[0].lines.length, 4, 'untracked synthetic hunk has four add lines');
    await applyPatchSelection(t.repo, { file: 'brand-new.txt', scope: 'unstaged', action: 'stage', selections: [{ hunk: 0, lines: [1, 3] }], digest: d.digest });
    eq((await t.git('show', ':brand-new.txt')).stdout, 'b\nd\n', 'selected untracked lines staged');
    const rest = await selectedDiff(t.repo, 'brand-new.txt', false);
    await applyPatchSelection(t.repo, { file: 'brand-new.txt', scope: 'unstaged', action: 'stage', selections: rest.selections, digest: rest.digest });
    eq((await t.git('show', ':brand-new.txt')).stdout, 'a\nb\nc\nd\n', 'remaining untracked lines staged in second step');
    await t.okGit('reset', '--hard', 'HEAD'); await t.okGit('clean', '-fd');

    // untracked partial discard removes selected lines only
    await t.write('scratch-new.txt', 'one\ntwo\nthree\nfour\n');
    d = await selectedDiff(t.repo, 'scratch-new.txt', false);
    const res = await applyPatchSelection(t.repo, { file: 'scratch-new.txt', scope: 'unstaged', action: 'discard', selections: [{ hunk: 0, lines: [1, 3] }], digest: d.digest });
    ok(res.untrackedDiscard && res.untrackedDiscard.remainingLines === 2, 'untracked partial discard reports remaining lines');
    eq(await t.read('scratch-new.txt'), 'one\nthree\n', 'untracked partial discard kept unselected lines');
    await t.okGit('clean', '-fd');
  }

  // 3 · path boundary, invalid selections, stale digest, newline edge
  console.log('3 · path boundaries and stale/invalid selections');
  {
    const t = await makeRepo('bounds');
    await t.write('a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n');
    await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.write('a.txt', 'one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nTEN\n');
    const d = await selectedDiff(t.repo, 'a.txt', false);
    for (const bad of ['../outside.txt', 'sub/../../outside.txt', 'C:\\Windows\\win.ini', '/etc/passwd', '.git/config', 'sub/.git/config', '', 'a\0b', '..', 'a/../../b']) {
      await expectReject(applyPatchSelection(t.repo, { file: bad, scope: 'unstaged', action: 'stage', selections: d.selections, digest: d.digest }), 'INVALID_PATH', 'reject path ' + JSON.stringify(bad));
    }
    const contextLine = d.parsed.hunks[0].lines.findIndex((line) => line.kind === 'context');
    await expectReject(applyPatchSelection(t.repo, { file: 'a.txt', scope: 'unstaged', action: 'stage', selections: [{ hunk: 0, lines: [contextLine] }], digest: d.digest }), 'INVALID_SELECTION', 'context line is not selectable');
    await expectReject(applyPatchSelection(t.repo, { file: 'a.txt', scope: 'unstaged', action: 'stage', selections: [], digest: d.digest }), 'NO_CHANGES_SELECTED', 'empty selection rejected');
    await expectReject(applyPatchSelection(t.repo, { file: 'a.txt', scope: 'unstaged', action: 'stage', selections: d.selections, digest: 'not-the-digest' }), 'PATCH_STALE', 'stale digest rejected');
    await expectReject(applyPatchSelection(t.repo, { file: 'a.txt', scope: 'staged', action: 'unstage', selections: d.selections, digest: d.digest }), 'FILE_NOT_STAGED', 'cannot unstage unstaged file');
    await expectReject(applyPatchSelection(t.repo, { file: 'not-changed.txt', scope: 'unstaged', action: 'stage', selections: d.selections, digest: d.digest }), 'FILE_NOT_CHANGED', 'path not in the change list is rejected');
    eq((await getStatus(t.repo)).files[0].staged, false, 'failed attempts did not touch index');
    // EOF no-newline hunk: whole hunk works, arbitrary line split rejects cleanly.
    await t.okGit('reset', '--hard', 'HEAD');
    await t.write('a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nTEN'); // no trailing newline
    const noNewline = await selectedDiff(t.repo, 'a.txt', false);
    const eofHunk = noNewline.parsed.hunks.find((hunk) => hunk.hasMeta);
    ok(eofHunk, 'EOF hunk carries no-newline metadata');
    const addIndex = eofHunk.lines.findIndex((line) => line.kind === 'add');
    await expectReject(applyPatchSelection(t.repo, { file: 'a.txt', scope: 'unstaged', action: 'stage', selections: [{ hunk: eofHunk.index, lines: [addIndex] }], digest: noNewline.digest }), 'PARTIAL_NEWLINE_UNSUPPORTED', 'partial line selection at EOF rejected clearly');
    await applyPatchSelection(t.repo, { file: 'a.txt', scope: 'unstaged', action: 'stage', selections: noNewline.selections, digest: noNewline.digest });
    eq((await t.git('show', ':a.txt')).stdout, 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nTEN', 'whole EOF hunk stages without newline');
  }

  // 4 · conflict workbench: UU with two blocks, invalid choices, residual markers
  console.log('4 · conflict workbench · modify/modify');
  {
    const t = await makeRepo('uu');
    const base = Array.from({ length: 24 }, (_, index) => 'row ' + (index + 1)).join('\n') + '\n';
    await t.write('app.txt', base); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    const mainText = base.replace('row 2\n', 'row 2 main\n').replace('row 22\n', 'row 22 main\n');
    await t.write('app.txt', mainText); await t.okGit('commit', '-am', 'main edits');
    await t.okGit('checkout', 'feature');
    const featureText = base.replace('row 2\n', 'row 2 feature\n').replace('row 22\n', 'row 22 feature\n');
    await t.write('app.txt', featureText); await t.okGit('commit', '-am', 'feature edits');
    await t.okGit('checkout', 'main');
    const merge = await t.git('merge', '--no-edit', 'feature');
    ok(!merge.ok, 'UU merge conflicts');
    const status = await getStatus(t.repo);
    eq(status.files.find((file) => file.path === 'app.txt').code, 'UU', 'UU status code');
    const wb = await getConflictWorkbench(t.repo, 'app.txt');
    eq(wb.kind, 'both-modified', 'kind both-modified');
    eq(wb.blocks.length, 2, 'UU has two blocks');
    eq(wb.residualMarkers.length, 0, 'valid conflict markers are not residual');
    eq(wb.markerCount, 6, 'UU marker line count');
    ok(wb.base.exists && wb.ours.exists && wb.theirs.exists, 'UU has all three stages');
    includes(wb.base.text, 'row 2\n', 'base preview content');
    includes(wb.ours.text, 'row 2 main', 'ours preview content');
    includes(wb.theirs.text, 'row 22 feature', 'theirs preview content');
    includes(wb.working.text, '<<<<<<< HEAD', 'working text retains conflict markers');
    eq(wb.blocks[0].ours.join('\n'), 'row 2 main', 'block ours lines');
    eq(wb.blocks[0].theirs.join('\n'), 'row 2 feature', 'block theirs lines');
    eq(wb.blocks[0].oursLabel, 'HEAD', 'ours marker label');
    eq(wb.blocks[0].theirsLabel, 'feature', 'theirs marker label');
    await expectReject(resolveConflictBlocks(t.repo, { file: 'app.txt', digest: wb.digest, choices: ['ours'] }), 'INCOMPLETE_CONFLICT_CHOICES', 'incomplete block choices rejected');
    await expectReject(resolveConflictBlocks(t.repo, { file: 'app.txt', digest: 'bad', choices: ['ours', 'theirs'] }), 'CONFLICT_STALE', 'stale conflict digest rejected');
    const applied = await resolveConflictBlocks(t.repo, { file: 'app.txt', digest: wb.digest, choices: ['ours', 'theirs'] });
    eq(applied.blocks, 2, 'two blocks applied');
    eq(applied.staged, true, 'block resolution staged');
    equalFile(await t.read('app.txt'), base.replace('row 2\n', 'row 2 main\n').replace('row 22\n', 'row 22 feature\n'), 'mixed block choices rebuilt contents');
    let after = await getStatus(t.repo);
    ok(after.files.every((file) => !file.conflicted), 'no conflicts remain after block apply');
    ok(after.files.find((file) => file.path === 'app.txt').staged, 'resolved file staged');
    const staged = await getDiff(t.repo, 'app.txt', true);
    includes(staged.patch, 'row 22 feature', 'staged diff includes chosen block');
  }

  // 5 · residual markers, add/add, modify/delete workbench data
  console.log('5 · residual markers, add/add and modify/delete metadata');
  {
    const t = await makeRepo('aa');
    await t.write('base.txt', 'base\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    await t.write('both.txt', 'main one\nmain two\n'); await t.okGit('add', 'both.txt'); await t.okGit('commit', '-m', 'main add');
    await t.okGit('checkout', 'feature');
    await t.write('both.txt', 'feat one\nfeat two\n'); await t.okGit('add', 'both.txt'); await t.okGit('commit', '-m', 'feature add');
    await t.okGit('checkout', 'main');
    let merge = await t.git('merge', '--no-edit', 'feature'); ok(!merge.ok, 'AA merge conflicts');
    let wb = await getConflictWorkbench(t.repo, 'both.txt');
    eq(wb.kind, 'both-added', 'AA kind');
    eq(wb.base.exists, false, 'AA has no base stage');
    ok(wb.ours.exists && wb.theirs.exists, 'AA has both sides');
    eq(wb.blocks.length, 1, 'AA text conflict has one block');
    await resolveConflictBlocks(t.repo, { file: 'both.txt', digest: wb.digest, choices: ['theirs'] });
    eq(await t.read('both.txt'), 'feat one\nfeat two\n', 'AA chose theirs for its single block');
    ok((await getStatus(t.repo)).files.every((file) => !file.conflicted), 'AA resolved after block choice');
  }

  {
    const t = await makeRepo('ud');
    await t.write('doc.txt', 'one\ntwo\nthree\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    await t.write('doc.txt', 'one\ntwo main change\nthree\n'); await t.okGit('commit', '-am', 'main edits');
    await t.okGit('checkout', 'feature'); await t.okGit('rm', 'doc.txt'); await t.okGit('commit', '-m', 'feature deletes');
    await t.okGit('checkout', 'main');
    const merge = await t.git('merge', '--no-edit', 'feature'); ok(!merge.ok, 'UD merge conflicts');
    eq((await getStatus(t.repo)).files.find((file) => file.path === 'doc.txt').code, 'UD', 'UD status code');
    const wb = await getConflictWorkbench(t.repo, 'doc.txt');
    eq(wb.kind, 'modify-delete', 'UD kind modify-delete');
    eq(wb.blocks.length, 0, 'UD has no text blocks');
    ok(wb.base.exists && wb.ours.exists && !wb.theirs.exists, 'UD stage existence');
    eq(wb.ours.text, 'one\ntwo main change\nthree\n', 'UD ours text');
    const result = await resolveConflict(t.repo, 'doc.txt', 'theirs');
    eq(result.deleted, true, 'UD whole-side deletion works');
    await fs.access(path.join(t.repo, 'doc.txt')).then(() => { throw new Error('doc should be deleted'); }, () => { checks += 1; });
    ok((await getStatus(t.repo)).files.every((file) => !file.conflicted), 'UD removed from conflict list');
  }

  {
    const t = await makeRepo('du');
    await t.write('doc.txt', 'one\ntwo\nthree\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    await t.okGit('rm', 'doc.txt'); await t.okGit('commit', '-m', 'main deletes');
    await t.okGit('checkout', 'feature');
    await t.write('doc.txt', 'one\ntwo feature change\nthree\n'); await t.okGit('commit', '-am', 'feature edits');
    await t.okGit('checkout', 'main');
    const merge = await t.git('merge', '--no-edit', 'feature'); ok(!merge.ok, 'DU merge conflicts');
    eq((await getStatus(t.repo)).files.find((file) => file.path === 'doc.txt').code, 'DU', 'DU status code');
    const wb = await getConflictWorkbench(t.repo, 'doc.txt');
    eq(wb.kind, 'delete-modify', 'DU kind delete-modify');
    eq(wb.blocks.length, 0, 'DU has no text blocks');
    ok(wb.base.exists && !wb.ours.exists && wb.theirs.exists, 'DU stage existence');
    eq(wb.theirs.text, 'one\ntwo feature change\nthree\n', 'DU theirs text');
    await resolveConflict(t.repo, 'doc.txt', 'theirs');
    eq(await t.read('doc.txt'), 'one\ntwo feature change\nthree\n', 'DU kept modified theirs file');
  }

  {
    const t = await makeRepo('residual');
    await t.write('app.txt', 'first\nsecond\nthird\nfourth\nfifth\nsixth\nseventh\neighth\n');
    await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    await t.write('app.txt', 'first main\nsecond\nthird\nfourth\nfifth\nsixth\nseventh\neighth\n'); await t.okGit('commit', '-am', 'main edit');
    await t.okGit('checkout', 'feature');
    await t.write('app.txt', 'first feature\nsecond\nthird\nfourth\nfifth\nsixth\nseventh\neighth\n'); await t.okGit('commit', '-am', 'feature edit');
    await t.okGit('checkout', 'main');
    const merge = await t.git('merge', '--no-edit', 'feature'); ok(!merge.ok, 'residual merge conflicts');
    const cleanText = await t.read('app.txt');
    await t.write('app.txt', cleanText + '\n<<<<<<< leftover manual marker\nstill unresolved\n');
    const wb = await getConflictWorkbench(t.repo, 'app.txt');
    eq(wb.blocks.length, 1, 'valid block still parsed beside stray marker');
    eq(wb.residualMarkers.length, 1, 'stray opener detected');
    ok(wb.residualMarkers[0].line > 0, 'residual marker line number reported');
    await expectReject(resolveConflictBlocks(t.repo, { file: 'app.txt', digest: wb.digest, choices: ['ours'] }), 'RESIDUAL_CONFLICT_MARKERS', 'block apply refuses to stage residual marker text');
    includes(await t.read('app.txt'), 'leftover manual marker', 'rejected apply did not overwrite the file');
    await t.write('app.txt', cleanText);
    const fresh = await getConflictWorkbench(t.repo, 'app.txt');
    await resolveConflictBlocks(t.repo, { file: 'app.txt', digest: fresh.digest, choices: ['ours'] });
    eq(await t.read('app.txt'), 'first main\nsecond\nthird\nfourth\nfifth\nsixth\nseventh\neighth\n', 'after removing stray markers block apply succeeds');
    await expectReject(getConflictWorkbench(t.repo, '../app.txt'), 'INVALID_PATH', 'conflict path traversal rejected');
    await expectReject(getConflictWorkbench(t.repo, '.git/config'), 'INVALID_PATH', 'conflict .git path rejected');
  }

  {
    const a = analyzeConflictText('a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\nb\n<<<<<<< unresolved\nx\n');
    eq(a.blocks.length, 1, 'parser keeps well-formed block');
    eq(a.residualMarkers.length, 1, 'parser reports unmatched opener exactly once');
    const direct = parseSelectionDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n');
    eq(direct.hunks.length, 1, 'direct parser handles one-line hunk');
    let built = buildSelectionPatch(direct, [{ hunk: 0, lines: [0, 1] }], 'apply');
    includes(built.patch, '@@ -1,1 +1,1 @@', 'apply patch rebuilds header counts');
  }

  // 6 · repaired file-level partial operations: new/deleted/renamed files and guards
  console.log('6 · new/deleted/renamed partial operations, digest and encoding guards');
  {
    const t = await makeRepo('newfile-partial-unstage');
    await t.write('seed.txt', 'seed\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.write('new.txt', 'a1\na2\na3\na4\na5\na6\n'); await t.okGit('add', 'new.txt');
    let d = await selectedDiff(t.repo, 'new.txt', true);
    eq(d.parsed.hunks.length, 1, 'staged new file has one hunk');
    const addLines = d.parsed.hunks[0].lines.map((line, index) => line.kind === 'add' ? index : -1).filter((index) => index >= 0).slice(1);
    await applyPatchSelection(t.repo, { file: 'new.txt', scope: 'staged', action: 'unstage', selections: [{ hunk: 0, lines: addLines }], digest: d.digest });
    eq((await t.git('show', ':new.txt')).stdout, 'a1\n', 'partial unstage of a new file keeps only the unselected lines');
    d = await selectedDiff(t.repo, 'new.txt', true);
    await applyPatchSelection(t.repo, { file: 'new.txt', scope: 'staged', action: 'unstage', selections: allHunkSelections(d.parsed), digest: d.digest });
    eq((await getStatus(t.repo)).files.find((file) => file.path === 'new.txt')?.untracked, true, 'after partial unstage, unstage all returns the new file to untracked');
    await t.okGit('reset', '--hard', 'HEAD'); await t.okGit('clean', '-fd');
  }
  {
    const t = await makeRepo('deleted-partial-stage');
    await t.write('gone.txt', 'g1\ng2\ng3\ng4\ng5\ng6\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await fs.rm(path.join(t.repo, 'gone.txt'));
    const d = await selectedDiff(t.repo, 'gone.txt', false);
    eq(d.parsed.hunks.length, 1, 'deleted worktree file has one hunk');
    await applyPatchSelection(t.repo, { file: 'gone.txt', scope: 'unstaged', action: 'stage', selections: [{ hunk: 0, lines: [2, 3] }], digest: d.digest });
    eq((await t.git('show', ':gone.txt')).stdout, 'g1\ng2\ng5\ng6\n', 'partial stage of a deleted file keeps the unselected lines in the index');
  }
  {
    const t = await makeRepo('rename-partial-unstage');
    const rows = Array.from({ length: 14 }, (_, index) => 'r' + (index + 1));
    await t.write('old.txt', rows.join('\n') + '\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('mv', 'old.txt', 'new.txt');
    const edited = rows.slice(); edited[1] = 'r2 changed'; edited[9] = 'r10 changed';
    await t.write('new.txt', edited.join('\n') + '\n'); await t.okGit('add', 'new.txt');
    const status = await getStatus(t.repo);
    eq(status.files.find((file) => file.path === 'new.txt')?.origPath, 'old.txt', 'rename status exposes origPath');
    let d = await selectedDiff(t.repo, 'new.txt', true);
    includes(d.parsed.headerLines.join('\n'), 'rename from old.txt', 'staged rename diff keeps rename metadata');
    includes(d.parsed.headerLines.join('\n'), 'rename to new.txt', 'staged rename diff keeps new path');
    eq(d.parsed.hunks.length, 2, 'rename diff only contains the two modified hunks');
    const firstHunkLines = d.parsed.hunks[0].lines.map((line, index) => (line.kind === 'add' || line.kind === 'del' ? index : -1)).filter((index) => index >= 0);
    await applyPatchSelection(t.repo, { file: 'new.txt', scope: 'staged', action: 'unstage', selections: [{ hunk: 0, lines: firstHunkLines }], digest: d.digest });
    const expected = rows.slice(); expected[9] = 'r10 changed';
    eq((await t.git('show', ':new.txt')).stdout, expected.join('\n') + '\n', 'partial unstage of a rename restores only the selected hunk in new path');
    ok(!(await t.git('show', ':old.txt')).ok, 'rename itself stays staged after partial hunk unstage');
  }
  {
    const t = await makeRepo('guards');
    await t.write('d.txt', 'a\nb\nc\nd\ne\nf\ng\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.write('d.txt', 'a\nB\nc\nd\ne\nf\nG\n');
    const d = await selectedDiff(t.repo, 'd.txt', false);
    await expectReject(applyPatchSelection(t.repo, { file: 'd.txt', scope: 'unstaged', action: 'stage', selections: d.selections }), 'PATCH_DIGEST_REQUIRED', 'missing digest is rejected');
    await expectReject(applyPatchSelection(t.repo, { file: 'd.txt', scope: 'unstaged', action: 'stage', selections: d.selections, digest: '' }), 'PATCH_DIGEST_REQUIRED', 'empty digest is rejected');
    eq((await getStatus(t.repo)).files.find((file) => file.path === 'd.txt')?.staged, false, 'missing digest did not change the index');
  }
  {
    const t = await makeRepo('encoding');
    await t.write('g.txt', 'alpha\nbeta\ngamma\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文 in GBK
    await fs.writeFile(path.join(t.repo, 'g.txt'), Buffer.concat([Buffer.from('alpha\n'), gbk, Buffer.from('\nbeta\ngamma\n')]));
    const d = await selectedDiff(t.repo, 'g.txt', false);
    await expectReject(applyPatchSelection(t.repo, { file: 'g.txt', scope: 'unstaged', action: 'stage', selections: d.selections, digest: d.digest }), 'NON_UTF8_TEXT_UNSUPPORTED', 'non-UTF-8 line staging is explicitly rejected');
    eq((await t.git('show', ':g.txt')).stdout, 'alpha\nbeta\ngamma\n', 'rejected non-UTF-8 staging leaves the index bytes unchanged');
  }

  // 7 · conflict marker widths, large conflicts and invalid-encoding guard
  console.log('7 · conflict marker width, large file guard and invalid encoding');
  {
    const t = await makeRepo('marker-width');
    await t.write('.gitattributes', 'm.txt conflict-marker-size=9\n'); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'attrs');
    const baseText = 'a\nb\nc\nd\ne\nf\n';
    await t.write('m.txt', baseText); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    await t.write('m.txt', baseText.replace('c\n', 'c MAIN\n')); await t.okGit('commit', '-am', 'main edit');
    await t.okGit('checkout', 'feature');
    await t.write('m.txt', baseText.replace('c\n', 'c FEATURE\n')); await t.okGit('commit', '-am', 'feature edit');
    await t.okGit('checkout', 'main');
    const merge = await t.git('merge', '--no-edit', 'feature'); ok(!merge.ok, 'marker-width merge conflicts');
    const wb = await getConflictWorkbench(t.repo, 'm.txt');
    eq(wb.blocks.length, 1, '9-character conflict block parsed');
    eq(wb.blockCount, 1, '9-character block counted');
    eq(wb.residualMarkers.length, 0, '9-character block markers are not residual');
    eq(wb.blocks[0].oursLabel, 'HEAD', '9-character open marker label parsed');
    eq(wb.canMarkResolved, false, 'file-row mark-resolved is blocked while a block remains');
    await resolveConflictBlocks(t.repo, { file: 'm.txt', digest: wb.digest, choices: ['theirs'] });
    eq(await t.read('m.txt'), baseText.replace('c\n', 'c FEATURE\n'), '9-character block resolves to the chosen side');
    const parsed = analyzeConflictText('x\n<<<<<<<<< HEAD\nours\n||||||||| base\nbase\n=========\ntheirs\n>>>>>>>>> feat\ny\n');
    eq(parsed.blocks.length, 1, 'pure parser handles 9-character diff3 blocks');
    eq(parsed.blocks[0].base[0], 'base', 'pure parser reads 9-character base section');
    eq(parsed.blocks[0].theirsLabel, 'feat', 'pure parser strips the full 9-character marker width');
  }
  {
    const t = await makeRepo('large-conflict');
    const rows = Array.from({ length: 12000 }, (_, index) => 'row ' + String(index).padStart(5, '0') + ' ' + 'x'.repeat(100));
    const baseText = rows.join('\n') + '\n';
    const mainRows = rows.slice(); mainRows[10] += ' MAIN'; mainRows[9000] += ' MAIN';
    const featureRows = rows.slice(); featureRows[10] += ' FEATURE'; featureRows[9000] += ' FEATURE';
    await t.write('big.txt', baseText); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    await t.write('big.txt', mainRows.join('\n') + '\n'); await t.okGit('commit', '-am', 'main edit');
    await t.okGit('checkout', 'feature');
    await t.write('big.txt', featureRows.join('\n') + '\n'); await t.okGit('commit', '-am', 'feature edit');
    await t.okGit('checkout', 'main');
    const merge = await t.git('merge', '--no-edit', 'feature'); ok(!merge.ok, 'large merge conflicts');
    const wb = await getConflictWorkbench(t.repo, 'big.txt');
    eq(wb.working.truncated, true, 'large conflicted file is truncated for preview');
    eq(wb.blocks.length, 0, 'large conflicted file does not return preview blocks');
    eq(wb.blockCount, 2, 'large conflicted file still reports its conflict block count');
    eq(wb.markerCount, 6, 'large conflicted file still counts markers');
    eq(wb.canMarkResolved, false, 'large conflicted file blocks the mark-resolved shortcut');
    eq(wb.canApplyBlocks, false, 'large conflicted file cannot apply preview blocks');
  }
  {
    const t = await makeRepo('conflict-bad-encoding');
    const baseText = 'alpha\nbeta\ngamma\ndelta\n';
    await t.write('u.txt', baseText); await t.okGit('add', '.'); await t.okGit('commit', '-m', 'base');
    await t.okGit('branch', 'feature');
    await t.write('u.txt', baseText.replace('beta\n', 'beta MAIN\n')); await t.okGit('commit', '-am', 'main edit');
    await t.okGit('checkout', 'feature');
    await t.write('u.txt', baseText.replace('beta\n', 'beta FEATURE\n')); await t.okGit('commit', '-am', 'feature edit');
    await t.okGit('checkout', 'main');
    const merge = await t.git('merge', '--no-edit', 'feature'); ok(!merge.ok, 'encoding merge conflicts');
    const file = path.join(t.repo, 'u.txt');
    const before = Buffer.from((await fs.readFile(file)).toString('utf8').replace('beta MAIN', 'beta \u4e2d\u6587'), 'utf8');
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
    const needle = Buffer.from('\u4e2d\u6587', 'utf8');
    const at = before.indexOf(needle);
    const raw = Buffer.concat([before.subarray(0, at), gbk, before.subarray(at + needle.length)]);
    await fs.writeFile(file, raw);
    const wb = await getConflictWorkbench(t.repo, 'u.txt');
    eq(wb.working.binary, false, 'invalid UTF-8 text is not mislabelled as binary');
    eq(wb.working.encodingInvalid, true, 'invalid UTF-8 working text is flagged');
    eq(wb.blocks.length, 0, 'invalid UTF-8 text does not expose preview blocks');
    eq(wb.canApplyBlocks, false, 'invalid UTF-8 text cannot apply blocks');
    eq(wb.canMarkResolved, false, 'invalid UTF-8 text stops the mark-resolved shortcut');
    await expectReject(resolveConflictBlocks(t.repo, { file: 'u.txt', digest: wb.digest, choices: ['ours'] }), 'NON_UTF8_TEXT_UNSUPPORTED', 'invalid UTF-8 block write is rejected');
    ok(Buffer.compare(await fs.readFile(file), raw) === 0, 'rejected invalid UTF-8 block write leaves the file byte-identical');
  }

  console.log('PATCH_OPS_OK checks=' + checks);
} finally {
  await fs.rm(ROOT, { recursive: true, force: true }).catch(() => {});
}

function equalFile(actual, expected, message) {
  eq(actual.replace(/\r\n/g, '\n'), expected.replace(/\r\n/g, '\n'), message);
}
