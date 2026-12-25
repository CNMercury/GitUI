import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, STATE_FILE } from './paths.mjs';

const EMPTY = { recents: [], githubOAuthClientId: null };
let writeQueue = Promise.resolve();

function normalizeState(raw) {
  const recents = Array.isArray(raw?.recents) ? raw.recents.filter((r) => r && typeof r.path === 'string') : [];
  const oauthCandidate = typeof raw?.githubOAuthClientId === 'string' ? raw.githubOAuthClientId.trim() : '';
  const githubOAuthClientId = /^[A-Za-z0-9._-]{6,100}$/.test(oauthCandidate) ? oauthCandidate : null;
  return {
    recents: recents.slice(0, 12).map((r) => ({ path: r.path, name: typeof r.name === 'string' ? r.name : path.basename(r.path), lastOpened: r.lastOpened || null })),
    githubOAuthClientId,
  };
}

export async function loadState() {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf8');
    return normalizeState(JSON.parse(raw));
  } catch {
    return { ...EMPTY, recents: [] };
  }
}

async function saveState(state) {
  const run = writeQueue.catch(() => {}).then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temp = STATE_FILE + '.tmp';
    await fs.writeFile(temp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    await fs.rename(temp, STATE_FILE);
  });
  writeQueue = run.catch(() => {});
  await run;
}

export async function rememberRepo(repoPath, name) {
  const state = await loadState();
  const next = [{ path: repoPath, name: name || path.basename(repoPath), lastOpened: new Date().toISOString() }, ...state.recents.filter((r) => r.path !== repoPath)].slice(0, 12);
  await saveState({ ...state, recents: next });
  return next;
}

export async function forgetRepo(repoPath) {
  const state = await loadState();
  const next = state.recents.filter((r) => r.path !== repoPath);
  await saveState({ ...state, recents: next });
  return next;
}

export async function rememberOAuthClientId(clientId) {
  const state = await loadState();
  const value = String(clientId || '').trim();
  await saveState({ ...state, githubOAuthClientId: value });
  return value;
}
