import type {
  Bootstrap, HistoryResponse, RepoInfo, CommitDetail, StatusResponse, DiffResponse,
  BranchesResponse, TagInfo, RemoteInfo, StashInfo, StashDiff, ReflogEntry, RollbackReceipt,
  GitHubOverview, GitHubConnectResponse, GitHubDisconnectResponse, GitHubCreatePullRequestInput,
  GitHubCreatePullRequestResponse, GitHubPublishInput, GitHubPublishResponse, GitHubPushResponse,
  GitHubOAuthStartResponse, GitHubOAuthPollResponse, GitHubCreateReleaseInput, GitHubCreateReleaseResponse,
  GitHubReleaseAssetResponse,
  RebaseRange, RebasePreview, RebaseTodoItem, RebaseStartResponse, RebaseRecoverResponse, RebaseCompletion,
} from './types';

export class ApiError extends Error {
  status: number;
  code: string;
  detail: string | null;
  constructor(message: string, status: number, code: string, detail: string | null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export type ActionResponse = { ok: true } & Record<string, unknown>;

function toQuery(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  const value = search.toString();
  return value ? '?' + value : '';
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
  } catch {
    throw new ApiError('无法连接本地 Gitrail 服务，请确认服务仍在运行。', 0, 'NETWORK_ERROR', null);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(data.error || '操作失败，请稍后重试。', response.status, data.code || 'UNKNOWN', data.detail || null);
  }
  return data as T;
}

function get<T>(endpoint: string, params: Record<string, string | number | boolean | undefined | null> = {}) {
  return request<T>('/api' + endpoint + toQuery(params));
}

function post<T>(endpoint: string, body: Record<string, unknown>) {
  return request<T>('/api' + endpoint, { method: 'POST', body: JSON.stringify(body) });
}

async function requestRaw<T>(url: string, body: Blob, contentType: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers: { 'Content-Type': contentType }, body });
  } catch {
    throw new ApiError('无法连接本地 Gitrail 服务，请确认服务仍在运行。', 0, 'NETWORK_ERROR', null);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(data.error || '上传产物失败，请稍后重试。', response.status, data.code || 'UNKNOWN', data.detail || null);
  }
  return data as T;
}

export const gitApi = {
  bootstrap: () => get<Bootstrap>('/bootstrap'),
  openRepo: (path: string) => post<{ repo: RepoInfo }>('/repos/open', { path }),
  initRepo: (path: string, initialBranch = 'main') => post<{ repo: RepoInfo }>('/repos/init', { path, initialBranch }),
  cloneRepo: (url: string, path: string) => post<{ repo: RepoInfo }>('/repos/clone', { url, path }),
  loadDemo: (reset = false) => post<{ repo: RepoInfo }>('/repos/demo', { reset }),
  repo: (path: string) => get<{ repo: RepoInfo }>('/repo', { path }),
  history: (path: string, options: { limit?: number; skip?: number; scope?: 'all' | 'current' } = {}) => get<HistoryResponse>('/history', { path, limit: options.limit ?? 100, skip: options.skip ?? 0, scope: options.scope ?? 'all' }),
  commit: (path: string, hash: string) => get<CommitDetail>('/commit', { path, hash }),
  status: (path: string) => get<StatusResponse>('/status', { path }),
  diff: (path: string, file: string, staged: boolean) => get<DiffResponse>('/diff', { path, file, staged: staged ? 1 : 0 }),
  branches: (path: string) => get<BranchesResponse>('/branches', { path }),
  tags: (path: string) => get<{ tags: TagInfo[] }>('/tags', { path }),
  remotes: (path: string) => get<{ remotes: RemoteInfo[] }>('/remotes', { path }),
  stashes: (path: string) => get<{ stashes: StashInfo[] }>('/stashes', { path }),
  stashDiff: (path: string, ref: string) => get<StashDiff>('/stashes/diff', { path, ref }),
  reflog: (path: string, limit = 80) => get<{ entries: ReflogEntry[] }>('/reflog', { path, limit }),
  stage: (path: string, files: string[] = []) => post<ActionResponse>('/stage', { path, files }),
  unstage: (path: string, files: string[] = []) => post<ActionResponse>('/unstage', { path, files }),
  discard: (path: string, file: string) => post<ActionResponse>('/discard', { path, file }),
  resolveConflict: (path: string, file: string, side: 'ours' | 'theirs') => post<ActionResponse>('/conflict/resolve', { path, file, side }),
  commitChanges: (path: string, message: string, amend = false) => post<ActionResponse>('/commit', { path, message, amend }),
  rollback: (path: string, target: string, mode: 'soft' | 'mixed' | 'hard') => post<ActionResponse & RollbackReceipt>('/rollback', { path, target, mode }),
  undoRollback: (path: string, payload: { backupRef: string; expectedHead: string; previousBranch?: string | null; mode: string; indexTree?: string | null; autoStash?: boolean; autoStashRef?: string | null }) => post<ActionResponse & { head: string; short: string; restoredAutoStash?: boolean }>('/rollback/undo', { path, ...payload }),
  createBranch: (path: string, name: string, startPoint: string, checkout: boolean) => post<ActionResponse>('/branches/create', { path, name, startPoint, checkout }),
  switchBranch: (path: string, name: string) => post<ActionResponse>('/branches/switch', { path, name }),
  checkoutDetached: (path: string, rev: string) => post<ActionResponse>('/branches/checkout-detached', { path, rev }),
  checkoutRemote: (path: string, remoteBranch: string) => post<ActionResponse>('/branches/checkout-remote', { path, remoteBranch }),
  renameBranch: (path: string, oldName: string, newName: string) => post<ActionResponse>('/branches/rename', { path, oldName, newName }),
  deleteBranch: (path: string, name: string, force: boolean) => post<ActionResponse>('/branches/delete', { path, name, force }),
  mergeBranch: (path: string, source: string, noFf = false) => post<ActionResponse>('/branches/merge', { path, source, noFf }),
  rebaseBranch: (path: string, onto: string) => post<ActionResponse>('/branches/rebase', { path, onto }),
  rebaseRange: (path: string, base: string) => get<RebaseRange>('/rebase/range', { path, base }),
  previewRebase: (path: string, base: string, todo: RebaseTodoItem[]) => post<RebasePreview>('/rebase/preview', { path, base, todo }),
  startRebase: (path: string, base: string, todo: RebaseTodoItem[]) => post<RebaseStartResponse>('/rebase/start', { path, base, todo }),
  recoverRebase: (path: string, payload: { backupRef: string; expectedHead: string; previousBranch?: string | null }) => post<RebaseRecoverResponse>('/rebase/recover', { path, ...payload }),
  continueOperation: (path: string) => post<ActionResponse & { rebaseCompleted?: RebaseCompletion }>('/sequence/continue', { path }),
  skipOperation: (path: string) => post<ActionResponse & { rebaseCompleted?: RebaseCompletion }>('/sequence/skip', { path }),
  abortOperation: (path: string) => post<ActionResponse>('/sequence/abort', { path }),
  cherryPick: (path: string, hash: string) => post<ActionResponse>('/commits/cherry-pick', { path, hash }),
  revert: (path: string, hash: string) => post<ActionResponse>('/commits/revert', { path, hash }),
  createTag: (path: string, payload: { name: string; target: string; message: string }) => post<ActionResponse>('/tags/create', { path, ...payload }),
  deleteTag: (path: string, name: string) => post<ActionResponse>('/tags/delete', { path, name }),
  addRemote: (path: string, name: string, url: string) => post<ActionResponse>('/remotes/add', { path, name, url }),
  removeRemote: (path: string, name: string) => post<ActionResponse>('/remotes/remove', { path, name }),
  sync: (path: string, action: 'fetch' | 'pull' | 'push', remoteName?: string) => post<ActionResponse>('/sync', { path, action, ...(remoteName ? { remoteName } : {}) }),
  githubOverview: (path: string) => get<GitHubOverview>('/github/overview', { path }),
  connectGitHub: (token: string) => post<GitHubConnectResponse>('/github/session', { token }),
  disconnectGitHub: () => post<GitHubDisconnectResponse>('/github/disconnect', {}),
  createGitHubPullRequest: (path: string, payload: GitHubCreatePullRequestInput) => post<GitHubCreatePullRequestResponse>('/github/pulls', { path, ...payload }),
  pushGitHubBranch: (path: string) => post<GitHubPushResponse>('/github/push', { path }),
  publishGitHubRepository: (path: string, payload: GitHubPublishInput) => post<GitHubPublishResponse>('/github/publish', { path, ...payload }),
  startGitHubOAuth: (clientId?: string) => post<GitHubOAuthStartResponse>('/github/oauth/start', clientId ? { clientId } : {}),
  pollGitHubOAuth: (flowId: string) => post<GitHubOAuthPollResponse>('/github/oauth/poll', { flowId }),
  cancelGitHubOAuth: (flowId: string) => post<{ ok: true; status: string }>('/github/oauth/cancel', { flowId }),
  createGitHubRelease: (path: string, payload: GitHubCreateReleaseInput) => post<GitHubCreateReleaseResponse>('/github/releases', { path, ...payload }),
  uploadGitHubReleaseAsset: (path: string, releaseId: number, file: File) => {
    const query = new URLSearchParams({ path, releaseId: String(releaseId), name: file.name });
    return requestRaw<GitHubReleaseAssetResponse>('/api/github/releases/assets?' + query.toString(), file, file.type || 'application/octet-stream');
  },
  createStash: (path: string, payload: { message: string; includeUntracked: boolean }) => post<ActionResponse>('/stashes/create', { path, ...payload }),
  stashAction: (path: string, ref: string, action: 'pop' | 'apply' | 'drop') => post<ActionResponse>('/stashes/action', { path, ref, action }),
  forgetRepo: (path: string) => post<{ ok: true; recents: unknown[] }>('/repos/forget', { path }),
};
