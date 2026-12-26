import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Gitrail recovery metadata store.
 *
 * The backup commit itself lives in refs/gitrail/backups/<id>.  Everything needed
 * to restore the staging area and the auto stash (which the original receipt
 * kept only in browser localStorage) is written next to the repository's git
 * directory so it survives a refresh, a closed banner or a repository switch.
 */
const STORE_VERSION = 1;
const BACKUP_REF_RE = /^refs\/gitrail\/backups\/[A-Za-z0-9._-]+$/;

let storeQueue = Promise.resolve();
function withStoreQueue(task) {
  const run = storeQueue.then(task, task);
  storeQueue = run.catch(() => {});
  return run;
}

export function recoveryStorePath(gitDir) {
  return path.join(gitDir, 'gitrail', 'recovery-backups.json');
}

function emptyStore() {
  return { version: STORE_VERSION, backups: {} };
}

function sanitizeStore(parsed) {
  if (!parsed || typeof parsed !== 'object' || !parsed.backups || typeof parsed.backups !== 'object' || Array.isArray(parsed.backups)) return emptyStore();
  const backups = {};
  for (const [ref, record] of Object.entries(parsed.backups)) {
    const normalized = normalizeBackupRecord(record);
    if (normalized && normalized.backupRef === ref) backups[ref] = normalized;
  }
  return { version: STORE_VERSION, backups };
}

export async function readRecoveryStore(gitDir) {
  try {
    const raw = await fs.readFile(recoveryStorePath(gitDir), 'utf8');
    return sanitizeStore(JSON.parse(raw));
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyStore();
    // A corrupt metadata file must not make the backup list unusable: the refs
    // remain visible (as metadata-less backups) and can still be deleted.
    if (error instanceof SyntaxError) return emptyStore();
    throw error;
  }
}

async function writeRecoveryStore(gitDir, store) {
  const target = recoveryStorePath(gitDir);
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

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeBackupRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const backupRef = textOrNull(record.backupRef);
  if (!backupRef || !BACKUP_REF_RE.test(backupRef)) return null;
  const mode = record.mode === 'soft' || record.mode === 'mixed' || record.mode === 'hard' ? record.mode : null;
  return {
    schema: STORE_VERSION,
    backupRef,
    oldHead: textOrNull(record.oldHead),
    oldShort: textOrNull(record.oldShort),
    newHead: textOrNull(record.newHead),
    newShort: textOrNull(record.newShort),
    mode,
    previousBranch: textOrNull(record.previousBranch),
    oldIndexTree: textOrNull(record.oldIndexTree),
    newIndexTree: textOrNull(record.newIndexTree),
    autoStash: Boolean(record.autoStash),
    autoStashRef: textOrNull(record.autoStashRef),
    stashMessage: textOrNull(record.stashMessage),
    at: textOrNull(record.at),
    recordedAt: textOrNull(record.recordedAt) || new Date().toISOString(),
  };
}

export async function rememberBackup(gitDir, record) {
  const normalized = normalizeBackupRecord(record);
  if (!normalized) return null;
  return withStoreQueue(async () => {
    const store = await readRecoveryStore(gitDir);
    store.backups[normalized.backupRef] = normalized;
    await writeRecoveryStore(gitDir, store);
    return normalized;
  });
}

export async function getBackupRecord(gitDir, backupRef) {
  const store = await readRecoveryStore(gitDir);
  return store.backups[backupRef] || null;
}

export async function listBackupRecords(gitDir) {
  const store = await readRecoveryStore(gitDir);
  return store.backups;
}

export async function forgetBackup(gitDir, backupRef) {
  return withStoreQueue(async () => {
    const store = await readRecoveryStore(gitDir);
    if (!Object.prototype.hasOwnProperty.call(store.backups, backupRef)) return false;
    delete store.backups[backupRef];
    await writeRecoveryStore(gitDir, store);
    return true;
  });
}
