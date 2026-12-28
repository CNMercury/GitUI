import { ApiError, authedFetch } from '../api';

export interface BisectCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  email: string;
  date: string;
}

export interface BisectResult {
  firstBad: BisectCommit | null;
  firstBadHash: string | null;
  possibleFirstBad: BisectCommit[];
  ambiguous: boolean;
  log: string;
  finishedAt: string | null;
}

export interface BisectWorkspaceCounts {
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  changed: number;
}

export interface BisectWorkspace {
  clean: boolean;
  counts: BisectWorkspaceCounts;
}

export type BisectPhase = 'idle' | 'running' | 'completed';
export type BisectVerdict = 'good' | 'bad' | 'skip';

export interface BisectState {
  active: boolean;
  phase: BisectPhase;
  startedByGitrail: boolean;
  originalHead: string | null;
  originalBranch: string | null;
  originalDetached: boolean;
  bad: BisectCommit | null;
  good: BisectCommit | null;
  current: BisectCommit | null;
  remaining: number | null;
  estimatedSteps: number | null;
  decisions: number;
  terms: { bad: string; good: string };
  supported: boolean;
  unsupportedReason: string | null;
  pathLimited: boolean;
  log: string;
  result: BisectResult | null;
  restored: boolean;
  restoredAt: string | null;
  workspace: BisectWorkspace;
}

export interface BisectStateResponse {
  ok: true;
  state: BisectState;
}

interface ErrorBody {
  error?: string;
  code?: string;
  detail?: string | null;
}

const jsonHeaders = { 'Content-Type': 'application/json' };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await authedFetch(url, init);
  const data = await response.json().catch(() => ({})) as ErrorBody;
  if (!response.ok) {
    throw new ApiError(data.error || '二分查找操作失败，请稍后重试。', response.status, data.code || 'UNKNOWN', data.detail || null);
  }
  return data as T;
}

function postState(path: string, endpoint: string, payload: Record<string, unknown> = {}) {
  return request<BisectStateResponse>(endpoint, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ path, ...payload }),
  });
}

export const bisectApi = {
  state: (path: string) => request<BisectState>('/api/bisect?' + new URLSearchParams({ path }).toString()),
  start: (path: string, payload: { bad: string; good: string }) => postState(path, '/api/bisect/start', payload),
  mark: (path: string, verdict: BisectVerdict, rev: string) => postState(path, '/api/bisect/mark', { verdict, rev }),
  reset: (path: string) => postState(path, '/api/bisect/reset'),
  dismiss: (path: string) => postState(path, '/api/bisect/dismiss'),
};
