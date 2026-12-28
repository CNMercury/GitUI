import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DATA_DIR, STATE_FILE } from './paths.mjs';

const EMPTY = { recents: [], githubOAuthClientId: null };
const LOCK_FILE = STATE_FILE + '.lock';
const LOCK_STALE_MS = 30000;
const LOCK_TIMEOUT_MS = 8000;
let stateQueue = Promise.resolve();
let stateNotice = null;

function normalizeState(raw) {
  const recents = Array.isArray(raw?.recents) ? raw.recents.filter((r) => r && typeof r.path === 'string') : [];
  const oauthCandidate = typeof raw?.githubOAuthClientId === 'string' ? raw.githubOAuthClientId.trim() : '';
  const githubOAuthClientId = /^[A-Za-z0-9._-]{6,100}$/.test(oauthCandidate) ? oauthCandidate : null;
  return {
    recents: recents.slice(0, 12).map((r) => ({ path: r.path, name: typeof r.name === 'string' ? r.name : path.basename(r.path), lastOpened: r.lastOpened || null })),
    githubOAuthClientId,
  };
}

function parseState(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return normalizeState(parsed);
}

function setStateNotice(message) {
  stateNotice = message;
  console.warn('[gitrail] ' + message);
}

/** A user-facing notice (without absolute paths) when a corrupt state file was quarantined. */
export function getStateNotice() {
  return stateNotice;
}

async function quarantineCorruptState() {
  const backupName = path.basename(STATE_FILE) + '.corrupt-' + Date.now() + '-' + randomBytes(4).toString('hex');
  const backupPath = path.join(path.dirname(STATE_FILE), backupName);
  try {
    await fs.rename(STATE_FILE, backupPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // Another process/request already quarantined the same corrupt file.
      if (!stateNotice) setStateNotice('Gitrail 状态文件已损坏，原文件已备份隔离并重置为空状态；最近仓库和 OAuth Client ID 需要重新配置。');
      return null;
    }
    try {
      await fs.copyFile(STATE_FILE, backupPath);
      await fs.chmod(backupPath, 0o600).catch(() => {});
      await fs.unlink(STATE_FILE).catch(() => {});
    } catch (copyError) {
      if (copyError?.code === 'ENOENT') {
        if (!stateNotice) setStateNotice('Gitrail 状态文件已损坏，原文件已备份隔离并重置为空状态；最近仓库和 OAuth Client ID 需要重新配置。');
        return null;
      }
      throw copyError;
    }
  }
  setStateNotice('Gitrail 状态文件已损坏，原文件已备份为 ' + backupName + ' 并隔离；最近仓库和 OAuth Client ID 已重置。');
  return backupName;
}

export async function loadState() {
  let raw;
  try {
    raw = await fs.readFile(STATE_FILE, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ...EMPTY, recents: [] };
    throw error;
  }
  const parsed = parseState(raw);
  if (parsed) return parsed;
  try {
    await quarantineCorruptState();
  } catch {
    setStateNotice('Gitrail 状态文件已损坏且无法备份，已停止写入以避免覆盖原文件；请检查数据目录权限。');
    const failure = new Error(stateNotice);
    failure.code = 'STATE_CORRUPT_BACKUP_FAILED';
    throw failure;
  }
  return { ...EMPTY, recents: [] };
}

function enqueue(task) {
  const run = stateQueue.catch(() => {}).then(task);
  stateQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function acquireStateLock() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const started = Date.now();
  while (true) {
    try {
      const handle = await fs.open(LOCK_FILE, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8'); } catch {}
      return async () => {
        try { await handle.close(); } catch {}
        try { await fs.unlink(LOCK_FILE); } catch {}
      };
    } catch (error) {
      // On Windows an existing file may briefly report EPERM/EACCES instead
      // of EEXIST while its owner is closing or deleting it. Treat all those
      // codes as contention when a lock file is present and retry with jitter.
      const code = error?.code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error;
      let info = null;
      try { info = await fs.stat(LOCK_FILE); }
      catch (statError) {
        if (statError?.code === 'ENOENT') {
          if (code === 'EEXIST') continue;
          throw error;
        }
      }
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) { await fs.unlink(LOCK_FILE).catch(() => {}); continue; }
      if (Date.now() - started > LOCK_TIMEOUT_MS) throw new Error('写入 Gitrail 状态超时，请稍后重试。');
      await new Promise((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 25)));
    }
  }
}

/** Write via a unique temp file so a crash or a concurrent process never sees partial JSON. */
async function writeState(state) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temp = STATE_FILE + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
  await fs.writeFile(temp, JSON.stringify(normalizeState(state), null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { await fs.rename(temp, STATE_FILE); }
  catch (error) { await fs.unlink(temp).catch(() => {}); throw error; }
}

/** Serialize the complete read-modify-write transaction, across both requests and processes. */
async function updateState(mutator) {
  return enqueue(async () => {
    const release = await acquireStateLock();
    try {
      const state = await loadState();
      const next = await mutator(state);
      await writeState(next);
      return next;
    } finally {
      await release();
    }
  });
}

export async function rememberRepo(repoPath, name) {
  let nextRecents = [];
  await updateState((state) => {
    nextRecents = [{ path: repoPath, name: name || path.basename(repoPath), lastOpened: new Date().toISOString() }, ...state.recents.filter((r) => r.path !== repoPath)].slice(0, 12);
    return { ...state, recents: nextRecents };
  });
  return nextRecents;
}

export async function forgetRepo(repoPath) {
  let nextRecents = [];
  await updateState((state) => {
    nextRecents = state.recents.filter((r) => r.path !== repoPath);
    return { ...state, recents: nextRecents };
  });
  return nextRecents;
}

export async function rememberOAuthClientId(clientId) {
  const value = String(clientId || '').trim();
  const normalized = /^[A-Za-z0-9._-]{6,100}$/.test(value) ? value : null;
  await updateState((state) => ({ ...state, githubOAuthClientId: normalized }));
  return normalized;
}
