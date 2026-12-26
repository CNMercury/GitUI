import { ApiError } from '../api';
import type { OperationState, RepoCounts } from '../types';

/** Client for the W2 recovery centre (`server/recovery.mjs`). */

export interface RecoveryBlocker { code: string; message: string; }

export type RecoveryMode = 'soft' | 'mixed' | 'hard';

export interface RecoveryBackup {
  ref: string;
  id: string;
  oldHead: string;
  oldShort: string;
  oldSubject: string;
  oldAuthor: string;
  oldDate: string | null;
  newHead: string | null;
  newShort: string | null;
  newSubject: string;
  newAuthor: string;
  newDate: string | null;
  mode: RecoveryMode | null;
  previousBranch: string | null;
  at: string | null;
  createdAt: string | null;
  hasMetadata: boolean;
  oldIndexTree: string | null;
  newIndexTree: string | null;
  autoStash: boolean;
  autoStashRef: string | null;
  autoStashAvailable: boolean | null;
  stashMessage: string | null;
  canRestore: boolean;
  blockers: RecoveryBlocker[];
  warnings: RecoveryBlocker[];
  headMatches: boolean;
  branchMatches: boolean;
  indexMatches: boolean | null;
  dirtyCount: number;
}

export interface RecoveryStash {
  ref: string;
  hash: string;
  message: string;
  date: string;
  author: string;
  isAuto: boolean;
  linkedBackupRef: string | null;
}

export interface RecoveryCurrent {
  head: string | null;
  branch: string | null;
  detached: boolean;
  counts: RepoCounts;
  operation: OperationState | null;
}

export interface RecoveryOverview {
  generatedAt: string;
  current: RecoveryCurrent;
  backups: RecoveryBackup[];
  autoStashes: RecoveryStash[];
  totalStashes: number;
}

export interface RecoveryStagedPreview { available: boolean; patch: string; truncated: boolean; files: string[]; }

export interface RecoveryAutoStashDetail {
  available: boolean;
  hash: string;
  ref: string | null;
  message: string;
  date: string | null;
  author: string;
  patch: string;
  truncated: boolean;
}

export interface RecoveryCommitRow { hash: string; short: string; subject: string; }

export interface RecoveryImpact {
  restoredCommitCount: number;
  leavingCommitCount: number;
  restoredCommits: RecoveryCommitRow[];
  leavingCommits: RecoveryCommitRow[];
}

export interface RecoveryBackupDetail {
  backup: RecoveryBackup;
  staged: RecoveryStagedPreview;
  autoStashDetail: RecoveryAutoStashDetail | null;
  impact: RecoveryImpact;
  current: RecoveryCurrent;
}

export interface RecoveryStashDetail extends RecoveryStash { patch: string; truncated: boolean; }

export interface RecoveryStashRestoreResult { ok: true; ref: string; action: string; output: string; hash: string; applied: boolean; dropped: boolean; message: string; }

export interface RecoveryRestoreResult {
  ok: true;
  head: string;
  short: string;
  restoredAutoStash: boolean;
  restoredIndex: boolean;
  mode: RecoveryMode;
  previousBranch: string | null;
  warnings?: string[];
}

export interface RecoveryDeleteResult { ok: true; deleted: boolean; backupRef: string; keptAutoStashRef: string | null; metadataCleanupWarning?: string | null; }

// Protected (W1+) servers require this per-process token on non-GET requests.
// Servers without the gate don't expose one in /api/bootstrap; omitting the
// header keeps the recovery API compatible with them.
let sessionToken: string | null = null;
let sessionTokenChecked = false;
let sessionTokenRequest: Promise<string | null> | null = null;

function rememberSessionToken(data: unknown) {
  if (!data || typeof data !== 'object' || !('sessionToken' in data)) return;
  const value = (data as { sessionToken?: unknown }).sessionToken;
  if (typeof value === 'string' && value) {
    sessionToken = value;
    sessionTokenChecked = true;
  }
}

async function ensureSessionToken(): Promise<string | null> {
  if (sessionToken) return sessionToken;
  if (sessionTokenChecked) return null;
  if (!sessionTokenRequest) {
    sessionTokenRequest = (async () => {
      try {
        const response = await fetch('/api/bootstrap', { headers: { 'Content-Type': 'application/json' } });
        if (response.ok) {
          const data = await response.json().catch(() => null);
          rememberSessionToken(data);
          if (!sessionToken) sessionTokenChecked = true;
        }
      } catch { /* tokenless server or temporary failure: fall back to sending no token */ }
      return sessionToken;
    })().finally(() => { sessionTokenRequest = null; });
  }
  return sessionTokenRequest;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method || 'GET').toUpperCase();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string> | undefined) };
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const token = await ensureSessionToken();
    if (token) headers['X-Gitrail-Token'] = token;
  }
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch {
    throw new ApiError('无法连接本地 Gitrail 服务，请确认服务仍在运行。', 0, 'NETWORK_ERROR', null);
  }
  const data = await response.json().catch(() => ({}));
  rememberSessionToken(data);
  if (!response.ok) {
    throw new ApiError(data.error || '恢复中心操作失败，请稍后重试。', response.status, data.code || 'UNKNOWN', data.detail || null);
  }
  return data as T;
}

function get<T>(endpoint: string, params: Record<string, string | undefined | null> = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) search.set(key, value);
  const query = search.toString();
  return request<T>('/api' + endpoint + (query ? '?' + query : ''));
}

function post<T>(endpoint: string, body: Record<string, unknown>) {
  return request<T>('/api' + endpoint, { method: 'POST', body: JSON.stringify(body) });
}

export const recoveryApi = {
  overview: (path: string) => get<RecoveryOverview>('/recovery/overview', { path }),
  backupDetail: (path: string, ref: string) => get<RecoveryBackupDetail>('/recovery/backup', { path, ref }),
  restoreBackup: (path: string, backupRef: string) => post<RecoveryRestoreResult>('/recovery/restore', { path, backupRef }),
  deleteBackup: (path: string, backupRef: string) => post<RecoveryDeleteResult>('/recovery/delete', { path, backupRef }),
  stashDetail: (path: string, hash: string) => get<RecoveryStashDetail>('/recovery/stash', { path, hash }),
  restoreStash: (path: string, hash: string, drop: boolean) => post<RecoveryStashRestoreResult>('/recovery/stash/restore', { path, hash, drop }),
  deleteStash: (path: string, hash: string) => post<RecoveryStashRestoreResult>('/recovery/stash/delete', { path, hash }),
};
