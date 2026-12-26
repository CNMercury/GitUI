import {
  GitrailError, runGit, getGitDir, getStatus, getOperationState, gitErrorFromResult,
  listStashes, getStashDiff, stashAction, summarizeCounts, assertNoOperation, undoRollback,
} from './git.mjs';
import { getBackupRecord, listBackupRecords, forgetBackup } from './recovery-store.mjs';

/**
 * 恢复中心：让 refs/gitrail/backups 与“回退前自动储藏”不再依赖临时提示条。
 *
 * 元数据由 recovery-store.mjs 写入 <git-dir>/gitrail/recovery-backups.json；
 * 这里负责读取/预览、带脏工作区保护的恢复，以及删除。
 */
export const AUTO_STASH_MARKER = 'Gitrail 回退前自动备份';
const BACKUP_PREFIX = 'refs/gitrail/backups/';
const BACKUP_REF_RE = /^refs\/gitrail\/backups\/[A-Za-z0-9._-]+$/;
const HASH_RE = /^[0-9a-fA-F]{7,64}$/;
const PATCH_LIMIT = 400000;

function normalizeBackupRef(value) {
  const ref = typeof value === 'string' ? value.trim() : '';
  if (!BACKUP_REF_RE.test(ref)) throw new GitrailError('无效的回退备份引用。', { status: 400, code: 'INVALID_BACKUP' });
  return ref;
}

function isAutoStash(stash) {
  return Boolean(stash && typeof stash.message === 'string' && stash.message.includes(AUTO_STASH_MARKER));
}

async function objectExists(repo, spec) {
  const r = await runGit(repo, ['cat-file', '-e', spec]);
  return r.ok;
}

function splitNulPaths(stdout) {
  return String(stdout || '').split('\0').filter(Boolean).map((item) => (item.endsWith('/') ? item.slice(0, -1) : item));
}

/**
 * `git status` (and therefore our WORKTREE_DIRTY guard) intentionally hides
 * ignored files.  `reset --hard oldHead` can still overwrite or replace an
 * ignored local file when oldHead tracks that path (or an ancestor/descendant
 * path).  List those collisions explicitly and fail closed if Git cannot list
 * them.
 */
async function findIgnoredResetConflicts(repo, oldHead, cache) {
  let ignoredPaths;
  if (cache && cache.ignoredPaths !== undefined) ignoredPaths = cache.ignoredPaths;
  else {
    const ignored = await runGit(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { allowFail: true, timeout: 60000 });
    ignoredPaths = ignored.ok ? splitNulPaths(ignored.stdout) : null;
    if (cache) cache.ignoredPaths = ignoredPaths;
  }
  if (!ignoredPaths) return { ok: false, paths: [] };
  if (ignoredPaths.length === 0 || !oldHead) return { ok: true, paths: [] };
  const treeMap = cache ? (cache.oldTreePaths || (cache.oldTreePaths = new Map())) : new Map();
  let oldPaths = treeMap.get(oldHead);
  if (!oldPaths) {
    const tree = await runGit(repo, ['ls-tree', '-r', '--name-only', '-z', oldHead], { allowFail: true, timeout: 60000 });
    if (!tree.ok) return { ok: false, paths: [] };
    oldPaths = splitNulPaths(tree.stdout);
    treeMap.set(oldHead, oldPaths);
  }
  const conflicts = ignoredPaths.filter((ignoredPath) => oldPaths.some((oldPath) => (
    oldPath === ignoredPath || oldPath.startsWith(ignoredPath + '/') || ignoredPath.startsWith(oldPath + '/')
  )));
  return { ok: true, paths: conflicts };
}

async function commitSummary(repo, hash) {
  if (!hash) return null;
  const r = await runGit(repo, ['log', '-1', '--no-show-signature', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%cI', hash]);
  if (!r.ok) return null;
  const f = r.stdout.trim().split('\x1f');
  if (f.length < 6) return null;
  return { hash: f[0], short: f[1], subject: f[2], author: f[3], authorDate: f[4], date: f[5] };
}

async function listBackupRefs(repo) {
  const fmt = '%(refname)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(creatordate:iso-strict)';
  const r = await runGit(repo, ['for-each-ref', '--format=' + fmt, 'refs/gitrail/backups']);
  if (!r.ok) return [];
  const refs = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const f = line.split('\0');
    if (f.length < 5) continue;
    const ref = f[0];
    const objecttype = f[1];
    const objectname = f[2];
    const peeled = f[3];
    const createdAt = f[4] || null;
    if (!BACKUP_REF_RE.test(ref)) continue;
    const oldHead = objecttype === 'commit' ? objectname : (objecttype === 'tag' ? (peeled || null) : null);
    if (!oldHead) continue;
    refs.push({ ref, oldHead, createdAt });
  }
  return refs;
}

async function collectCurrentState(repo) {
  const status = await getStatus(repo);
  const headRes = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const head = headRes.ok ? headRes.stdout.trim() : null;
  const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : null;
  const indexRes = await runGit(repo, ['write-tree'], { allowFail: true });
  const indexTree = indexRes.ok ? indexRes.stdout.trim() : null;
  const operation = await getOperationState(repo);
  return { head, branch, indexTree, files: status.files, counts: summarizeCounts(status.files), operation };
}

function blocker(code, message) { return { code, message }; }

async function evaluateBackupRecord(repo, record, current, stashHashes = null, guardCache = null) {
  const blockers = [];
  const warnings = [];
  const checks = { headMatches: false, branchMatches: false, indexMatches: null };
  let autoStashAvailable = null;
  if (!record || !record.mode) {
    blockers.push(blocker('BACKUP_METADATA_MISSING', '这个回退备份由旧版本创建或缺少恢复元数据，无法安全恢复；仍可查看原 HEAD 与删除它。'));
    return { blockers, warnings, canRestore: false, checks, autoStashAvailable };
  }
  checks.headMatches = Boolean(current.head && current.head === record.newHead);
  checks.branchMatches = (current.branch ?? null) === (record.previousBranch ?? null);
  if (record.newIndexTree) checks.indexMatches = current.indexTree === record.newIndexTree;
  if (record.autoStashRef) {
    // A dropped stash may still linger as a dangling object (stash reflog) for a
    // while.  Treat it as unavailable once it leaves the stash list so deleting
    // the auto stash really means it cannot be restored from the centre.
    autoStashAvailable = stashHashes ? stashHashes.has(record.autoStashRef) : await objectExists(repo, record.autoStashRef + '^{commit}');
  }
  if (current.operation) blockers.push(blocker('OPERATION_IN_PROGRESS', '当前有未完成的 Git 操作，请先继续或中止它，再恢复备份。'));
  if (!checks.headMatches) blockers.push(blocker('HEAD_CHANGED', '回退后版本又发生了新的变化，不能直接恢复到原版本。请先处理新的历史，或重新回退到目标版本后再试。'));
  if (!checks.branchMatches) blockers.push(blocker('BRANCH_CHANGED', '当前所在分支已经改变，不能自动恢复到原来的分支。请切回原分支后再试。'));
  if (current.files.some((file) => file.conflicted)) blockers.push(blocker('CONFLICTED_WORKTREE', '当前有未解决的冲突文件，请先解决冲突再恢复备份。'));
  if (record.mode === 'hard') {
    if (current.files.length > 0) blockers.push(blocker('WORKTREE_DIRTY', '回退后工作区或暂存区还有未提交的更改，恢复原版本会覆盖它们。请先提交或储藏这些更改，再重试。'));
    else {
      const ignored = await findIgnoredResetConflicts(repo, record.oldHead, guardCache);
      if (!ignored.ok) blockers.push(blocker('WORKTREE_GUARD_UNAVAILABLE', '无法确认被忽略的本地文件是否会被覆盖，已保守禁止硬恢复。请检查工作区后再试。'));
      else if (ignored.paths.length > 0) {
        const shown = ignored.paths.slice(0, 5).map((value) => '「' + value + '」').join('、');
        const more = ignored.paths.length > 5 ? ' 等 ' + ignored.paths.length + ' 个文件' : '';
        blockers.push(blocker('IGNORED_WORKTREE_OVERWRITE', '工作区里有被 Git 忽略、但恢复原版本会覆盖或删除的本地文件：' + shown + more + '。请先备份并移走这些文件后再试。'));
      }
      if (record.newIndexTree && checks.indexMatches === false) blockers.push(blocker('INDEX_CHANGED', '回退后暂存区又发生了变化，恢复原版本会覆盖这些更改。请先处理后再试。'));
    }
  } else {
    if (!record.newIndexTree) blockers.push(blocker('INDEX_GUARD_MISSING', '缺少回退后的暂存区校验信息，无法确认恢复不会覆盖暂存区更改。'));
    else if (checks.indexMatches === false) blockers.push(blocker('INDEX_CHANGED', '回退后暂存区又发生了变化，恢复原暂存区会覆盖这些更改。请先提交或取消暂存后再试。'));
    if (!record.oldIndexTree) blockers.push(blocker('INDEX_SNAPSHOT_MISSING', '这个备份没有保存原暂存区快照，无法完整恢复。'));
    else if (!(await objectExists(repo, record.oldIndexTree + '^{tree}'))) blockers.push(blocker('INDEX_SNAPSHOT_MISSING', '原暂存区快照已不在仓库对象库中，无法完整恢复。'));
    if (current.files.length > 0) warnings.push(blocker('WORKTREE_KEPT', '当前工作区还有未提交的更改；恢复只切换 HEAD 与暂存区，不会覆盖工作区文件。'));
  }
  if (record.autoStash) {
    if (!record.autoStashRef) blockers.push(blocker('AUTO_STASH_REF_REQUIRED', '回退记录缺少自动储藏引用，无法安全恢复原始未提交更改。'));
    else if (!autoStashAvailable) blockers.push(blocker('AUTO_STASH_MISSING', '回退前的自动储藏已不存在，无法完整撤销。请检查“储藏”列表，或手动恢复到备份引用。'));
  }
  return { blockers, warnings, canRestore: blockers.length === 0, checks, autoStashAvailable };
}

export async function getRecoveryOverview(repo) {
  const gitDir = await getGitDir(repo);
  const [refs, records, stashes, current] = await Promise.all([
    listBackupRefs(repo),
    listBackupRecords(gitDir),
    listStashes(repo),
    collectCurrentState(repo),
  ]);
  const summaries = new Map();
  const hashes = new Set();
  for (const refInfo of refs) {
    hashes.add(refInfo.oldHead);
    const record = records[refInfo.ref];
    if (record?.newHead) hashes.add(record.newHead);
  }
  for (const hash of hashes) summaries.set(hash, await commitSummary(repo, hash));
  const stashHashes = new Set(stashes.map((stash) => stash.hash));
  const activeRecords = new Map();
  const backups = [];
  const guardCache = {};
  for (const refInfo of refs) {
    let record = records[refInfo.ref] || null;
    // Metadata that no longer matches the actual ref must never authorise a restore.
    if (record && record.oldHead && record.oldHead !== refInfo.oldHead) record = null;
    activeRecords.set(refInfo.ref, record);
    const evaluation = await evaluateBackupRecord(repo, record, current, stashHashes, guardCache);
    const oldInfo = summaries.get(refInfo.oldHead) || null;
    const newInfo = record?.newHead ? summaries.get(record.newHead) || null : null;
    backups.push({
      ref: refInfo.ref,
      id: refInfo.ref.slice(BACKUP_PREFIX.length),
      oldHead: refInfo.oldHead,
      oldShort: oldInfo?.short || refInfo.oldHead.slice(0, 7),
      oldSubject: oldInfo?.subject || '',
      oldAuthor: oldInfo?.author || '',
      oldDate: oldInfo?.date || null,
      newHead: record?.newHead || null,
      newShort: record?.newShort || (record?.newHead ? record.newHead.slice(0, 7) : null),
      newSubject: newInfo?.subject || '',
      newAuthor: newInfo?.author || '',
      newDate: newInfo?.date || null,
      mode: record?.mode || null,
      previousBranch: record?.previousBranch ?? null,
      at: record?.at || refInfo.createdAt || oldInfo?.date || null,
      createdAt: refInfo.createdAt || null,
      hasMetadata: Boolean(record),
      oldIndexTree: record?.oldIndexTree || null,
      newIndexTree: record?.newIndexTree || null,
      autoStash: Boolean(record?.autoStash),
      autoStashRef: record?.autoStashRef || null,
      autoStashAvailable: record?.autoStash ? evaluation.autoStashAvailable : null,
      stashMessage: record?.stashMessage || null,
      canRestore: evaluation.canRestore,
      blockers: evaluation.blockers,
      warnings: evaluation.warnings,
      headMatches: evaluation.checks.headMatches,
      branchMatches: evaluation.checks.branchMatches,
      indexMatches: evaluation.checks.indexMatches,
      dirtyCount: current.files.length,
    });
  }
  backups.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || b.ref.localeCompare(a.ref));
  const autoStashes = stashes.filter(isAutoStash).map((stash) => {
    let linkedBackupRef = null;
    for (const [ref, record] of activeRecords) {
      if (record?.autoStashRef && record.autoStashRef === stash.hash) { linkedBackupRef = ref; break; }
    }
    return { ...stash, isAuto: true, linkedBackupRef };
  });
  return {
    generatedAt: new Date().toISOString(),
    current: {
      head: current.head,
      branch: current.branch,
      detached: !current.branch && Boolean(current.head),
      counts: current.counts,
      operation: current.operation,
    },
    backups,
    autoStashes,
    totalStashes: stashes.length,
  };
}

function truncatePatch(patch) {
  const text = String(patch || '');
  const truncated = text.length > PATCH_LIMIT;
  return { patch: truncated ? text.slice(0, PATCH_LIMIT) : text, truncated };
}

function patchFileNames(patch) {
  const files = [];
  const re = /^diff --git a\/(.+?) b\/(.+)$/gm;
  let match;
  while ((match = re.exec(patch))) {
    const name = match[2];
    if (name && !files.includes(name)) files.push(name);
  }
  return files;
}

function parseCommitRows(stdout) {
  return String(stdout || '').split(/\r?\n/).filter(Boolean).map((line) => {
    const f = line.split('\x1f');
    return { hash: f[0] || '', short: f[1] || '', subject: f[2] || '' };
  });
}

export async function getBackupDetail(repo, backupRef) {
  const ref = normalizeBackupRef(backupRef);
  const overview = await getRecoveryOverview(repo);
  const backup = overview.backups.find((item) => item.ref === ref);
  if (!backup) throw new GitrailError('回退备份已不存在。', { status: 404, code: 'BACKUP_NOT_FOUND' });
  let staged = { available: false, patch: '', truncated: false, files: [] };
  if (backup.oldIndexTree) {
    const diff = await runGit(repo, ['diff', '--no-color', '--patch', '--unified=3', backup.oldHead, backup.oldIndexTree], { allowFail: true });
    if (diff.ok) {
      const cut = truncatePatch(diff.stdout);
      staged = { available: true, patch: cut.patch, truncated: cut.truncated, files: patchFileNames(diff.stdout) };
    }
  }
  let autoStashDetail = null;
  if (backup.autoStashRef) {
    const stashes = await listStashes(repo);
    const stash = stashes.find((item) => item.hash === backup.autoStashRef);
    if (stash) {
      try {
        const diff = await getStashDiff(repo, stash.ref);
        autoStashDetail = { available: true, ...stash, patch: diff.patch, truncated: diff.truncated };
      } catch {
        autoStashDetail = { available: false, hash: backup.autoStashRef, ref: stash.ref, message: stash.message, date: stash.date, author: stash.author, patch: '', truncated: false };
      }
    } else {
      autoStashDetail = { available: false, hash: backup.autoStashRef, ref: null, message: backup.stashMessage || '', date: null, author: '', patch: '', truncated: false };
    }
  }
  const impact = { restoredCommitCount: 0, leavingCommitCount: 0, restoredCommits: [], leavingCommits: [] };
  const currentHead = overview.current.head;
  if (currentHead && backup.oldHead) {
    if (currentHead !== backup.oldHead) {
      const [rightCount, leftCount] = await Promise.all([
        runGit(repo, ['rev-list', '--count', currentHead + '..' + backup.oldHead], { allowFail: true }),
        runGit(repo, ['rev-list', '--count', backup.oldHead + '..' + currentHead], { allowFail: true }),
      ]);
      impact.restoredCommitCount = rightCount.ok ? Number(rightCount.stdout.trim()) || 0 : 0;
      impact.leavingCommitCount = leftCount.ok ? Number(leftCount.stdout.trim()) || 0 : 0;
      const [restoredLog, leavingLog] = await Promise.all([
        runGit(repo, ['log', '--format=%H%x1f%h%x1f%s', '--max-count=20', currentHead + '..' + backup.oldHead], { allowFail: true }),
        runGit(repo, ['log', '--format=%H%x1f%h%x1f%s', '--max-count=20', backup.oldHead + '..' + currentHead], { allowFail: true }),
      ]);
      impact.restoredCommits = restoredLog.ok ? parseCommitRows(restoredLog.stdout) : [];
      impact.leavingCommits = leavingLog.ok ? parseCommitRows(leavingLog.stdout) : [];
    }
  }
  return { backup, staged, autoStashDetail, impact, current: overview.current };
}

async function locateStash(repo, key) {
  const stashes = await listStashes(repo);
  const value = typeof key === 'string' ? key.trim() : '';
  const refMatch = value.match(/^stash@\{(\d+)\}$/);
  if (refMatch) return stashes[Number(refMatch[1])] || null;
  if (!HASH_RE.test(value)) throw new GitrailError('无效的储藏记录。', { code: 'INVALID_STASH' });
  const needle = value.toLowerCase();
  const matches = stashes.filter((item) => item.hash.toLowerCase().startsWith(needle));
  if (matches.length > 1) throw new GitrailError('储藏哈希不唯一，请使用完整哈希。', { code: 'INVALID_STASH' });
  return matches[0] || null;
}

function stashNotFound() {
  return new GitrailError('找不到这条储藏记录，可能已被删除。', { status: 404, code: 'STASH_NOT_FOUND' });
}

export async function getAutoStashDetail(repo, hash) {
  const stash = await locateStash(repo, hash);
  if (!stash) throw stashNotFound();
  const diff = await getStashDiff(repo, stash.ref);
  const gitDir = await getGitDir(repo);
  const records = await listBackupRecords(gitDir);
  let linkedBackupRef = null;
  for (const record of Object.values(records)) {
    if (record?.autoStashRef && record.autoStashRef === stash.hash) { linkedBackupRef = record.backupRef; break; }
  }
  return { ...stash, isAuto: isAutoStash(stash), linkedBackupRef, ...diff };
}

export async function restoreAutoStash(repo, hash, options = {}) {
  const drop = Boolean(options.drop);
  await assertNoOperation(repo);
  const stash = await locateStash(repo, hash);
  if (!stash) throw stashNotFound();
  const action = drop ? 'pop' : 'apply';
  const result = await stashAction(repo, stash.ref, action);
  return { ...result, hash: stash.hash, applied: true, dropped: drop, message: stash.message };
}

export async function dropAutoStash(repo, hash) {
  const stash = await locateStash(repo, hash);
  if (!stash) throw stashNotFound();
  const result = await stashAction(repo, stash.ref, 'drop');
  return { ...result, hash: stash.hash, message: stash.message };
}

export async function deleteBackup(repo, backupRef) {
  const ref = normalizeBackupRef(backupRef);
  const exists = await runGit(repo, ['rev-parse', '--verify', '--quiet', ref + '^{commit}']);
  if (!exists.ok) throw new GitrailError('回退备份已不存在。', { status: 404, code: 'BACKUP_NOT_FOUND' });
  const gitDir = await getGitDir(repo);
  const record = await getBackupRecord(gitDir, ref);
  const removed = await runGit(repo, ['update-ref', '-d', ref], { allowFail: true });
  if (!removed.ok) throw gitErrorFromResult(removed);
  let metadataCleanupWarning = null;
  try { await forgetBackup(gitDir, ref); } catch (error) {
    metadataCleanupWarning = '备份引用已删除，但本地恢复元数据清理失败；该备份不会再出现在列表中。';
    console.warn('[gitrail] recovery metadata cleanup failed after delete:', error?.message || error);
  }
  return { deleted: true, backupRef: ref, keptAutoStashRef: record?.autoStashRef || null, metadataCleanupWarning };
}

function commandText(result) {
  return [result?.stdout, result?.stderr].filter(Boolean).join('\n').trim();
}

/** Re-read Git state after a compensation attempt instead of trusting that the commands ran. */
async function compensationProblems(repo, record, requireClean) {
  const state = await collectCurrentState(repo);
  const problems = [];
  if (state.head !== record.newHead) problems.push('HEAD 未回到恢复前版本');
  if (requireClean && state.files.length > 0) problems.push('工作区或暂存区仍有 ' + state.files.length + ' 项未清理的更改');
  if (record.newIndexTree && state.indexTree !== record.newIndexTree) problems.push('暂存区未回到恢复前的快照');
  return problems;
}

export async function restoreBackup(repo, backupRef) {
  const ref = normalizeBackupRef(backupRef);
  const gitDir = await getGitDir(repo);
  const [record, refCheck] = await Promise.all([
    getBackupRecord(gitDir, ref),
    runGit(repo, ['rev-parse', '--verify', '--quiet', ref + '^{commit}']),
  ]);
  if (!refCheck.ok) throw new GitrailError('回退备份已不存在，无法恢复。', { status: 404, code: 'BACKUP_NOT_FOUND' });
  if (!record || !record.mode) throw new GitrailError('这个回退备份缺少恢复所需的元数据（可能由旧版本创建），为避免覆盖已拒绝自动恢复；仍可删除该备份。', { status: 409, code: 'BACKUP_METADATA_MISSING' });
  if (record.oldHead !== refCheck.stdout.trim()) throw new GitrailError('回退备份指向的提交与元数据不一致，已拒绝恢复。', { status: 409, code: 'BACKUP_CHANGED' });
  await assertNoOperation(repo);
  const current = await collectCurrentState(repo);
  const stashes = await listStashes(repo);
  const evaluation = await evaluateBackupRecord(repo, record, current, new Set(stashes.map((stash) => stash.hash)), {});
  if (evaluation.blockers.length > 0) {
    const first = evaluation.blockers[0];
    throw new GitrailError(first.message, { status: 409, code: first.code });
  }
  if (record.mode === 'hard') {
    const reset = await runGit(repo, ['reset', '--hard', record.oldHead], { allowFail: true, timeout: 120000 });
    if (!reset.ok) throw gitErrorFromResult(reset);
    if (record.autoStashRef) {
      const applied = await runGit(repo, ['stash', 'apply', '--index', record.autoStashRef], { allowFail: true, timeout: 120000 });
      if (!applied.ok) {
        const detail = [applied.stdout, applied.stderr].filter(Boolean).join('\n').trim().slice(0, 8000);
        // We verified a clean worktree above, so restoring the pre-restore
        // snapshot cannot lose any user data.  Put it back instead of leaving
        // conflict markers from a restore the user did not ask to resolve.
        const reverted = await runGit(repo, ['reset', '--hard', record.newHead], { allowFail: true, timeout: 120000 });
        const cleaned = await runGit(repo, ['clean', '-fd'], { allowFail: true, timeout: 60000 });
        const problems = [];
        if (!reverted.ok) problems.push('恢复前版本的 reset --hard 失败');
        if (!cleaned.ok) problems.push('清理恢复过程中产生的未跟踪文件失败');
        problems.push(...await compensationProblems(repo, record, true));
        if (problems.length > 0) {
          const compensationDetail = [detail, problems.join('\n'), commandText(reverted), commandText(cleaned)].filter(Boolean).join('\n').slice(0, 8000);
          throw new GitrailError('恢复原版本时应用自动储藏失败，且未能确认已回到恢复前状态。请检查工作区、暂存区和“储藏”列表；备份与自动储藏仍保留。', { status: 500, code: 'RESTORE_COMPENSATION_FAILED', detail: compensationDetail });
        }
        throw new GitrailError('恢复原版本时应用自动储藏发生冲突，已保持恢复前状态（备份与储藏仍保留）。请到“储藏”页手动应用并解决冲突。', { status: 409, code: 'RESTORE_CONFLICT', detail });
      }
    }
  } else {
    const reset = await runGit(repo, ['reset', '--mixed', record.oldHead], { allowFail: true, timeout: 120000 });
    if (!reset.ok) throw gitErrorFromResult(reset);
    const restoredIndex = await runGit(repo, ['read-tree', record.oldIndexTree], { allowFail: true });
    if (!restoredIndex.ok) {
      const detail = [restoredIndex.stdout, restoredIndex.stderr].filter(Boolean).join('\n').trim().slice(0, 8000);
      const reverted = await runGit(repo, ['reset', '--mixed', record.newHead], { allowFail: true, timeout: 120000 });
      const restoredOldIndex = record.newIndexTree ? await runGit(repo, ['read-tree', record.newIndexTree], { allowFail: true }) : null;
      const problems = [];
      if (!reverted.ok) problems.push('恢复前版本的 reset --mixed 失败');
      if (restoredOldIndex && !restoredOldIndex.ok) problems.push('恢复前的暂存区快照 read-tree 失败');
      problems.push(...await compensationProblems(repo, record, false));
      if (problems.length > 0) {
        const compensationDetail = [detail, problems.join('\n'), commandText(reverted), commandText(restoredOldIndex)].filter(Boolean).join('\n').slice(0, 8000);
        throw new GitrailError('恢复原暂存区失败，且未能确认已回到恢复前状态。请检查 HEAD 与暂存区；备份仍保留。', { status: 500, code: 'RESTORE_COMPENSATION_FAILED', detail: compensationDetail });
      }
      throw new GitrailError('恢复原暂存区失败，已还原到恢复前状态，备份仍保留。', { status: 409, code: 'RESTORE_INDEX_FAILED', detail });
    }
  }
  const warnings = [];
  const removed = await runGit(repo, ['update-ref', '-d', ref], { allowFail: true });
  if (!removed.ok) {
    warnings.push('恢复已完成，但备份引用未能删除；请稍后在恢复中心手动删除这个备份。');
    console.warn('[gitrail] recovery backup ref cleanup failed:', commandText(removed));
  } else {
    try { await forgetBackup(gitDir, ref); } catch (error) {
      warnings.push('恢复已完成，但备份元数据未能清理；备份引用已删除，不会再出现在列表中。');
      console.warn('[gitrail] recovery metadata cleanup failed after restore:', error?.message || error);
    }
  }
  return {
    head: record.oldHead,
    short: record.oldHead.slice(0, 7),
    restoredAutoStash: Boolean(record.autoStashRef),
    restoredIndex: true,
    mode: record.mode,
    previousBranch: record.previousBranch,
    warnings,
  };
}

/**
 * Small, self-contained Express wiring for the recovery centre.  index.mjs only
 * needs to import this and call registerRecoveryRoutes(app, { wrap, rootOf, mutate })
 * once (after express.json).  Mutating endpoints go through the same per-repo
 * lock helper as every other write route.
 */
export function registerRecoveryRoutes(app, helpers) {
  const { wrap, rootOf, mutate } = helpers || {};
  if (!app || typeof app.get !== 'function' || typeof wrap !== 'function' || typeof rootOf !== 'function' || typeof mutate !== 'function') {
    throw new Error('registerRecoveryRoutes needs app, wrap, rootOf and mutate');
  }
  app.get('/api/recovery/overview', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await getRecoveryOverview(root));
  }));
  app.get('/api/recovery/backup', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await getBackupDetail(root, String(req.query.ref || '')));
  }));
  app.get('/api/recovery/stash', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await getAutoStashDetail(root, String(req.query.hash || '')));
  }));
  app.post('/api/recovery/restore', wrap(async (req, res) => {
    const result = await mutate(req, (root) => restoreBackup(root, req.body?.backupRef));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/recovery/delete', wrap(async (req, res) => {
    const result = await mutate(req, (root) => deleteBackup(root, req.body?.backupRef));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/recovery/stash/restore', wrap(async (req, res) => {
    const result = await mutate(req, (root) => restoreAutoStash(root, req.body?.hash, { drop: Boolean(req.body?.drop) }));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/recovery/stash/delete', wrap(async (req, res) => {
    const result = await mutate(req, (root) => dropAutoStash(root, req.body?.hash));
    res.json({ ok: true, ...result });
  }));
}

/**
 * Replaces the old /api/rollback/undo implementation.  New backups are restored
 * from server-side metadata (so a missing/stale browser receipt cannot weaken
 * the checks); older backups without metadata keep the legacy payload path.
 */
export async function restoreRollback(repo, payload = {}) {
  const backupRef = normalizeBackupRef(payload?.backupRef);
  const gitDir = await getGitDir(repo);
  const record = await getBackupRecord(gitDir, backupRef);
  if (!record || !record.mode) return undoRollback(repo, payload);
  return restoreBackup(repo, backupRef);
}
