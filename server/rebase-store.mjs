import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Persistent metadata for interactive rebase backups.
 *
 * The pre-rebase commit lives in refs/gitrail/rebase-backups/<id>; the small
 * record here remembers which branch was rewritten and the post-rebase HEAD so
 * a later page load can still verify and restore the backup safely.
 */
const STORE_VERSION = 1;
const BACKUP_REF_RE = /^refs\/gitrail\/rebase-backups\/[A-Za-z0-9._-]+$/;
const HASH_RE = /^[0-9a-fA-F]{40,64}$/;

let storeQueue = Promise.resolve();
function withStoreQueue(task) {
  const run = storeQueue.then(task, task);
  storeQueue = run.catch(() => {});
  return run;
}

export function rebaseStorePath(gitDir) {
  return path.join(gitDir, 'gitrail', 'rebase-backups.json');
}

function emptyStore() {
  return { version: STORE_VERSION, backups: {} };
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeRebaseRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const backupRef = textOrNull(record.backupRef);
  if (!backupRef || !BACKUP_REF_RE.test(backupRef)) return null;
  const oldHead = textOrNull(record.oldHead);
  if (!oldHead || !HASH_RE.test(oldHead)) return null;
  const resultHead = textOrNull(record.resultHead);
  const resultCount = Number(record.resultCount);
  return {
    schema: STORE_VERSION,
    backupRef,
    oldHead,
    previousBranch: textOrNull(record.previousBranch),
    branchKnown: record.branchKnown === true,
    base: textOrNull(record.base),
    startedAt: textOrNull(record.startedAt) || new Date().toISOString(),
    resultHead: resultHead && HASH_RE.test(resultHead) ? resultHead : null,
    completedAt: textOrNull(record.completedAt),
    resultCount: Number.isFinite(resultCount) ? resultCount : null,
  };
}

function sanitizeStore(parsed) {
  if (!parsed || typeof parsed !== 'object' || !parsed.backups || typeof parsed.backups !== 'object' || Array.isArray(parsed.backups)) return emptyStore();
  const backups = {};
  for (const [ref, record] of Object.entries(parsed.backups)) {
    const normalized = normalizeRebaseRecord(record);
    if (normalized && normalized.backupRef === ref) backups[ref] = normalized;
  }
  return { version: STORE_VERSION, backups };
}

export async function readRebaseStore(gitDir) {
  try {
    const raw = await fs.readFile(rebaseStorePath(gitDir), 'utf8');
    return sanitizeStore(JSON.parse(raw));
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyStore();
    if (error instanceof SyntaxError) return emptyStore();
    throw error;
  }
}

async function writeRebaseStore(gitDir, store) {
  const target = rebaseStorePath(gitDir);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = target + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(store, null, 2), 'utf8');
    await fs.rename(temp, target);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

export async function rememberRebaseBackup(gitDir, record) {
  const normalized = normalizeRebaseRecord(record);
  if (!normalized) throw new Error('invalid rebase backup record');
  return withStoreQueue(async () => {
    const store = await readRebaseStore(gitDir);
    store.backups[normalized.backupRef] = normalized;
    await writeRebaseStore(gitDir, store);
    return normalized;
  });
}

export async function completeRebaseBackup(gitDir, backupRef, patch = {}) {
  return withStoreQueue(async () => {
    const store = await readRebaseStore(gitDir);
    const current = store.backups[backupRef];
    if (!current) return null;
    const merged = normalizeRebaseRecord({
      ...current,
      resultHead: patch.resultHead ?? current.resultHead,
      completedAt: patch.completedAt ?? current.completedAt,
      resultCount: patch.resultCount ?? current.resultCount,
    });
    if (!merged) return null;
    store.backups[backupRef] = merged;
    await writeRebaseStore(gitDir, store);
    return merged;
  });
}

export async function forgetRebaseBackup(gitDir, backupRef) {
  return withStoreQueue(async () => {
    const store = await readRebaseStore(gitDir);
    if (!Object.prototype.hasOwnProperty.call(store.backups, backupRef)) return false;
    delete store.backups[backupRef];
    await writeRebaseStore(gitDir, store);
    return true;
  });
}

export async function listRebaseBackupRecords(gitDir) {
  const store = await readRebaseStore(gitDir);
  return store.backups;
}
