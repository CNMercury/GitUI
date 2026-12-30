import type {
  Bootstrap, WatchCheckpoint, HistoryResponse, RepoInfo, CommitDetail, StatusResponse, DiffResponse,
  BranchesResponse, TagInfo, RemoteInfo, StashInfo, StashDiff, ReflogEntry, RollbackReceipt,
  GitHubOverview, GitHubConnectResponse, GitHubDisconnectResponse, GitHubCreatePullRequestInput,
  GitHubCreatePullRequestResponse, GitHubPublishInput, GitHubPublishResponse, GitHubPushResponse,
  GitHubOAuthStartResponse, GitHubOAuthPollResponse, GitHubCreateReleaseInput, GitHubCreateReleaseResponse,
  GitHubReleaseAssetResponse, GitHubBranchesResponse, TaskSnapshot, TaskStartedResponse,
  GitHubPullRequestDetailResponse, GitHubPullRequestFilesResponse, GitHubPullRequestCommitsResponse,
  GitHubPullRequestReviewsResponse, GitHubPullRequestCommentsResponse, GitHubPullRequestThreadsResponse,
  GitHubPullRequestChecksResponse,
  GitHubCreateReviewInput, GitHubCreateReviewResponse, GitHubCreateIssueCommentResponse,
  GitHubCreateReviewCommentInput, GitHubCreateReviewCommentResponse, GitHubReplyReviewCommentResponse,
  GitHubResolveThreadResponse,
  GitHubPullRequestMergeReadinessResponse, GitHubMergePullRequestInput, GitHubMergePullRequestResponse,
  GitHubSetPullRequestStateResponse, GitHubSetPullRequestDraftResponse, GitHubDeletePullRequestHeadBranchResponse,
  GitHubIssueListResponse, GitHubIssueListState, GitHubIssueDetailResponse, GitHubIssueCommentsResponse,
  GitHubIssueOptionsResponse, GitHubIssueCreateInput, GitHubIssueUpdateInput, GitHubIssueMutationResponse,
  GitHubIssueCommentResponse,

  SearchResponse, FileHistoryResponse, BlameResponse, ForcePushPreview,

  RebaseRange, RebasePreview, RebaseTodoItem, RebaseStartResponse, RebaseRecoverResponse, RebaseCompletion,
  WorktreesResponse, CreateWorktreeInput, CreateWorktreeResponse, RemoveWorktreeResponse, PruneWorktreesResponse,
  SubmodulesOverview, SubmoduleActionResult,
  LfsStatus, LfsAction,
  RebaseBackupListResponse,
  SigningConfigResponse, VerifyCommitResponse,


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

let sessionToken: string | null = null;
let sessionTokenRequest: Promise<string | null> | null = null;

function rememberSessionToken(data: unknown) {
  if (data && typeof data === 'object' && 'sessionToken' in data) {
    const value = (data as { sessionToken?: unknown }).sessionToken;
    if (typeof value === 'string' && value) sessionToken = value;
  }
}

async function ensureSessionToken(): Promise<string | null> {
  if (sessionToken) return sessionToken;
  if (!sessionTokenRequest) {
    sessionTokenRequest = (async () => {
      try {
        const response = await fetch('/api/bootstrap', { headers: { 'Content-Type': 'application/json' } });
        if (response.ok) rememberSessionToken(await response.json());
      } catch { /* older server or temporary network failure */ }
      return sessionToken;
    })().finally(() => { sessionTokenRequest = null; });
  }
  return sessionTokenRequest;
}

export async function authedFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method || 'GET').toUpperCase();
  const mutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const headers = new Headers(init?.headers);
    if (mutating) {
      const token = await ensureSessionToken();
      if (token) headers.set('X-Gitrail-Token', token);
    }
    let response: Response;
    try {
      response = await fetch(url, { ...init, headers });
    } catch (caught) {
      if (init?.signal?.aborted || (caught as { name?: string } | null)?.name === 'AbortError') {
        throw new ApiError('请求已取消。', 0, 'REQUEST_ABORTED', null);
      }
      throw new ApiError('无法连接本地 Gitrail 服务，请确认服务仍在运行。', 0, 'NETWORK_ERROR', null);
    }
    if (mutating && attempt === 0 && response.status === 403) {
      const data = await response.clone().json().catch(() => ({})) as { code?: string };
      if (data.code === 'SESSION_TOKEN_INVALID') { sessionToken = null; continue; }
    }
    return response;
  }
  throw new ApiError('操作失败，请稍后重试。', 403, 'SESSION_TOKEN_INVALID', null);
}

function toQuery(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  const value = search.toString();
  return value ? '?' + value : '';
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method || 'GET').toUpperCase();
  const mutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string> | undefined) };
    if (mutating) {
      const token = await ensureSessionToken();
      if (token) headers['X-Gitrail-Token'] = token;
    }
    let response: Response;
    try {
      response = await fetch(url, { ...init, headers });
    } catch (caught) {
      if (init?.signal?.aborted || (caught as { name?: string } | null)?.name === 'AbortError') {
        throw new ApiError('请求已取消。', 0, 'REQUEST_ABORTED', null);
      }
      throw new ApiError('无法连接本地 Gitrail 服务，请确认服务仍在运行。', 0, 'NETWORK_ERROR', null);
    }
    const data = await response.json().catch(() => ({}));
    rememberSessionToken(data);
    if (response.ok) return data as T;
    // The server keeps its session token in memory. After a service restart an
    // already-open page has the old token: refresh it once and retry the write.
    if (mutating && attempt === 0 && response.status === 403 && data.code === 'SESSION_TOKEN_INVALID') {
      sessionToken = null;
      continue;
    }
    throw new ApiError(data.error || '操作失败，请稍后重试。', response.status, data.code || 'UNKNOWN', data.detail || null);
  }
  throw new ApiError('操作失败，请稍后重试。', 403, 'SESSION_TOKEN_INVALID', null);
}

function get<T>(endpoint: string, params: Record<string, string | number | boolean | undefined | null> = {}, options: { signal?: AbortSignal } = {}) {
  return request<T>('/api' + endpoint + toQuery(params), options.signal ? { signal: options.signal } : undefined);
}

function post<T>(endpoint: string, body: Record<string, unknown>) {
  return request<T>('/api' + endpoint, { method: 'POST', body: JSON.stringify(body) });
}

async function requestRaw<T>(url: string, body: Blob, contentType: string): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const headers: Record<string, string> = { 'Content-Type': contentType };
    const token = await ensureSessionToken();
    if (token) headers['X-Gitrail-Token'] = token;
    let response: Response;
    try {
      response = await fetch(url, { method: 'POST', headers, body });
    } catch {
      throw new ApiError('无法连接本地 Gitrail 服务，请确认服务仍在运行。', 0, 'NETWORK_ERROR', null);
    }
    const data = await response.json().catch(() => ({}));
    rememberSessionToken(data);
    if (response.ok) return data as T;
    if (attempt === 0 && response.status === 403 && data.code === 'SESSION_TOKEN_INVALID') {
      sessionToken = null;
      continue;
    }
    throw new ApiError(data.error || '上传产物失败，请稍后重试。', response.status, data.code || 'UNKNOWN', data.detail || null);
  }
  throw new ApiError('上传产物失败，请稍后重试。', 403, 'SESSION_TOKEN_INVALID', null);
}

export const gitApi = {
  bootstrap: () => get<Bootstrap>('/bootstrap'),
  openRepo: (path: string) => post<{ repo: RepoInfo }>('/repos/open', { path }),
  initRepo: (path: string, initialBranch = 'main') => post<{ repo: RepoInfo }>('/repos/init', { path, initialBranch }),
  cloneRepo: (url: string, path: string) => post<TaskStartedResponse>('/repos/clone', { url, path }),
  task: (taskId: string) => get<{ task: TaskSnapshot }>('/tasks/' + encodeURIComponent(taskId)),
  cancelTask: (taskId: string) => post<{ ok: true; task: TaskSnapshot }>('/tasks/' + encodeURIComponent(taskId) + '/cancel', {}),
  tasks: (path?: string) => get<{ tasks: TaskSnapshot[] }>('/tasks', path ? { path } : {}),
  loadDemo: (reset = false) => post<{ repo: RepoInfo }>('/repos/demo', { reset }),
  repo: (path: string, includeStatus = false) => get<{ repo: RepoInfo; checkpoint?: WatchCheckpoint | null }>('/repo', { path, status: includeStatus ? 1 : undefined }),
  history: (path: string, options: { limit?: number; skip?: number; scope?: 'all' | 'current'; mergesOnly?: boolean; focus?: string; signal?: AbortSignal } = {}) => get<HistoryResponse>('/history', { path, limit: options.limit ?? 100, skip: options.skip, scope: options.scope ?? 'all', mergesOnly: options.mergesOnly ? 1 : undefined, focus: options.focus || undefined }, { signal: options.signal }),
  search: (path: string, options: { q: string; scope?: 'all' | 'current'; mergesOnly?: boolean; limit?: number; skip?: number; signal?: AbortSignal }) => get<SearchResponse>('/search', { path, q: options.q, scope: options.scope ?? 'all', mergesOnly: options.mergesOnly ? 1 : undefined, limit: options.limit ?? 100, skip: options.skip ?? 0 }, { signal: options.signal }),
  fileHistory: (path: string, file: string, options: { rev?: string; all?: boolean; limit?: number; skip?: number; follow?: boolean; signal?: AbortSignal } = {}) => get<FileHistoryResponse>('/file-history', { path, file, rev: options.rev, all: options.all ? 1 : undefined, limit: options.limit ?? 50, skip: options.skip ?? 0, follow: options.follow === false ? 0 : undefined }, { signal: options.signal }),
  blame: (path: string, file: string, rev?: string) => get<BlameResponse>('/blame', { path, file, rev: rev || undefined }),
  commit: (path: string, hash: string, signal?: AbortSignal) => get<CommitDetail>('/commit', { path, hash }, { signal }),
  status: (path: string, signal?: AbortSignal) => get<StatusResponse>('/status', { path }, { signal }),
  diff: (path: string, file: string, staged: boolean, signal?: AbortSignal) => get<DiffResponse>('/diff', { path, file, staged: staged ? 1 : 0 }, { signal }),
  branches: (path: string) => get<BranchesResponse>('/branches', { path }),
  tags: (path: string) => get<{ tags: TagInfo[] }>('/tags', { path }),
  remotes: (path: string) => get<{ remotes: RemoteInfo[]; lastFetch: string | null }>('/remotes', { path }),
  stashes: (path: string) => get<{ stashes: StashInfo[] }>('/stashes', { path }),
  stashDiff: (path: string, ref: string, expectedHash: string) => get<StashDiff>('/stashes/diff', { path, ref, expectedHash }),
  reflog: (path: string, limit = 80) => get<{ entries: ReflogEntry[] }>('/reflog', { path, limit }),
  stage: (path: string, files: string[] = []) => post<ActionResponse>('/stage', { path, files }),
  unstage: (path: string, files: string[] = []) => post<ActionResponse>('/unstage', { path, files }),
  discard: (path: string, file: string) => post<ActionResponse>('/discard', { path, file }),
  resolveConflict: (path: string, file: string, side: 'ours' | 'theirs') => post<ActionResponse>('/conflict/resolve', { path, file, side }),
  commitChanges: (path: string, message: string, amend = false, sign?: boolean, target?: { expectedHead: string | null; expectedBranch: string | null }) => post<ActionResponse>('/commit', { path, message, amend, ...target, ...(typeof sign === 'boolean' ? { sign } : {}) }),
  signingConfig: (path: string) => get<SigningConfigResponse>('/signing/config', { path }),
  verifyCommit: (path: string, rev: string) => get<VerifyCommitResponse>('/signing/verify', { path, rev }),
  rollback: (path: string, target: string, mode: 'soft' | 'mixed' | 'hard', expected: { expectedHead: string | null; expectedBranch: string | null }) => post<ActionResponse & RollbackReceipt>('/rollback', { path, target, mode, ...expected }),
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
  rebaseBackups: (path: string, signal?: AbortSignal) => get<RebaseBackupListResponse>('/rebase/backups', { path }, { signal }),
  continueOperation: (path: string) => post<ActionResponse & { rebaseCompleted?: RebaseCompletion }>('/sequence/continue', { path }),
  skipOperation: (path: string) => post<ActionResponse & { rebaseCompleted?: RebaseCompletion }>('/sequence/skip', { path }),
  abortOperation: (path: string) => post<ActionResponse>('/sequence/abort', { path }),
  cherryPick: (path: string, hash: string) => post<ActionResponse>('/commits/cherry-pick', { path, hash }),
  revert: (path: string, hash: string) => post<ActionResponse>('/commits/revert', { path, hash }),
  createTag: (path: string, payload: { name: string; target: string; message: string }) => post<ActionResponse>('/tags/create', { path, ...payload }),
  deleteTag: (path: string, name: string) => post<ActionResponse>('/tags/delete', { path, name }),
  addRemote: (path: string, name: string, url: string) => post<ActionResponse>('/remotes/add', { path, name, url }),
  removeRemote: (path: string, name: string) => post<ActionResponse>('/remotes/remove', { path, name }),
  startSync: (path: string, action: 'fetch' | 'pull' | 'push' | 'force-push', remoteName?: string, options: { expectedOid?: string; confirm?: boolean } = {}) => post<TaskStartedResponse>('/sync', {
    path, action, ...(remoteName ? { remoteName } : {}),
    ...(action === 'force-push' ? { expectedOid: options.expectedOid, confirm: options.confirm === true } : {}),
  }),
  forcePushPreview: (path: string) => get<ForcePushPreview>('/sync/force-preview', { path }),
  lfsStatus: (path: string) => get<LfsStatus>('/lfs/status', { path }),
  startLfs: (path: string, action: LfsAction, remoteName?: string) => post<TaskStartedResponse>('/lfs/' + action, { path, ...(remoteName ? { remoteName } : {}) }),

  githubOverview: (path: string, section: 'all' | 'pulls' | 'summary' | 'releases', signal?: AbortSignal) =>
    get<GitHubOverview>('/github/overview', { path, section }, { signal }),
  connectGitHub: (token: string) => post<GitHubConnectResponse>('/github/session', { token }),
  disconnectGitHub: () => post<GitHubDisconnectResponse>('/github/disconnect', {}),
  githubBranches: (path: string) => get<GitHubBranchesResponse>('/github/branches', { path }),
  createGitHubPullRequest: (path: string, payload: GitHubCreatePullRequestInput) => post<GitHubCreatePullRequestResponse>('/github/pulls', { path, ...payload }),
  pushGitHubBranch: (path: string) => post<GitHubPushResponse>('/github/push', { path }),
  publishGitHubRepository: (path: string, payload: GitHubPublishInput) => post<GitHubPublishResponse>('/github/publish', { path, ...payload }),
  startGitHubOAuth: (clientId?: string) => post<GitHubOAuthStartResponse>('/github/oauth/start', clientId ? { clientId } : {}),
  pollGitHubOAuth: (flowId: string) => post<GitHubOAuthPollResponse>('/github/oauth/poll', { flowId }),
  cancelGitHubOAuth: (flowId: string) => post<{ ok: true; status: string }>('/github/oauth/cancel', { flowId }),
  githubIssues: (path: string, options: { state?: GitHubIssueListState; page?: number; perPage?: number } = {}) => get<GitHubIssueListResponse>('/github/issues', { path, state: options.state ?? 'open', page: options.page ?? 1, per_page: options.perPage ?? 10 }),
  githubIssue: (path: string, number: number) => get<GitHubIssueDetailResponse>('/github/issue', { path, number }),
  githubIssueComments: (path: string, number: number, options: { page?: number; perPage?: number } = {}) => get<GitHubIssueCommentsResponse>('/github/issue/comments', { path, number, page: options.page ?? 1, per_page: options.perPage ?? 20 }),
  githubIssueOptions: (path: string) => get<GitHubIssueOptionsResponse>('/github/issue-options', { path }),
  createGitHubIssue: (path: string, payload: GitHubIssueCreateInput) => post<GitHubIssueMutationResponse>('/github/issues', { path, ...payload }),
  updateGitHubIssue: (path: string, number: number, payload: GitHubIssueUpdateInput) => post<GitHubIssueMutationResponse>('/github/issue/update', { path, number, ...payload }),
  createGitHubIssueComment: (path: string, number: number, body: string) => post<GitHubIssueCommentResponse>('/github/issue/comments', { path, number, body }),
  createGitHubRelease: (path: string, payload: GitHubCreateReleaseInput) => post<GitHubCreateReleaseResponse>('/github/releases', { path, ...payload }),
  githubPullRequest: (path: string, number: number) => get<GitHubPullRequestDetailResponse>('/github/pulls/' + encodeURIComponent(String(number)), { path }),
  githubPullRequestFiles: (path: string, number: number, page = 1, perPage = 20) => get<GitHubPullRequestFilesResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/files', { path, page, perPage }),
  githubPullRequestCommits: (path: string, number: number, page = 1, perPage = 20) => get<GitHubPullRequestCommitsResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/commits', { path, page, perPage }),
  githubPullRequestReviews: (path: string, number: number, page = 1, perPage = 30) => get<GitHubPullRequestReviewsResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/reviews', { path, page, perPage }),
  githubPullRequestComments: (path: string, number: number, page = 1, perPage = 30) => get<GitHubPullRequestCommentsResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/comments', { path, page, perPage }),
  githubPullRequestThreads: (path: string, number: number, cursor?: string | null, first = 30) => get<GitHubPullRequestThreadsResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/threads', { path, first, cursor: cursor || undefined }),
  createGitHubReview: (path: string, number: number, payload: GitHubCreateReviewInput) => post<GitHubCreateReviewResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/reviews', { path, ...payload }),
  createGitHubPullRequestComment: (path: string, number: number, body: string) => post<GitHubCreateIssueCommentResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/comments', { path, body }),
  createGitHubReviewComment: (path: string, number: number, payload: GitHubCreateReviewCommentInput) => post<GitHubCreateReviewCommentResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/review-comments', { path, ...payload }),
  replyGitHubReviewComment: (path: string, number: number, commentId: number, body: string) => post<GitHubReplyReviewCommentResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/review-comments/' + encodeURIComponent(String(commentId)) + '/replies', { path, body }),
  resolveGitHubReviewThread: (path: string, number: number, threadId: string, resolved: boolean) => post<GitHubResolveThreadResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/threads/' + encodeURIComponent(threadId) + '/resolve', { path, resolved }),
  githubPullRequestMergeReadiness: (path: string, number: number) => get<GitHubPullRequestMergeReadinessResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/merge-readiness', { path }),
  mergeGitHubPullRequest: (path: string, number: number, payload: GitHubMergePullRequestInput) => post<GitHubMergePullRequestResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/merge', { path, ...payload }),
  setGitHubPullRequestState: (path: string, number: number, state: 'open' | 'closed') => post<GitHubSetPullRequestStateResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/state', { path, state }),
  setGitHubPullRequestDraft: (path: string, number: number, draft: boolean) => post<GitHubSetPullRequestDraftResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/draft', { path, draft }),
  deleteGitHubPullRequestHeadBranch: (path: string, number: number) => post<GitHubDeletePullRequestHeadBranchResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/delete-head-branch', { path }),
  githubPullRequestChecks: (path: string, number: number, page = 1, perPage = 30) => get<GitHubPullRequestChecksResponse>('/github/pulls/' + encodeURIComponent(String(number)) + '/checks', { path, page, perPage }),

  uploadGitHubReleaseAsset: (path: string, releaseId: number, file: File) => {
    const query = new URLSearchParams({ path, releaseId: String(releaseId), name: file.name });
    return requestRaw<GitHubReleaseAssetResponse>('/api/github/releases/assets?' + query.toString(), file, file.type || 'application/octet-stream');
  },
  createStash: (path: string, payload: { message: string; includeUntracked: boolean }) => post<ActionResponse>('/stashes/create', { path, ...payload }),
  stashAction: (path: string, ref: string, action: 'pop' | 'apply' | 'drop', expectedHash: string) => post<ActionResponse>('/stashes/action', { path, ref, action, expectedHash }),
  submodules: (path: string) => get<SubmodulesOverview>('/submodules', { path }),
  initSubmodules: (path: string, paths: string[]) => post<SubmoduleActionResult>('/submodules/init', { path, paths }),
  updateSubmodules: (path: string, paths: string[], recursive = false) => post<SubmoduleActionResult>('/submodules/update', { path, paths, recursive }),
  syncSubmodules: (path: string, paths: string[]) => post<SubmoduleActionResult>('/submodules/sync', { path, paths }),
  removeSubmodule: (path: string, submodulePath: string, force = false) => post<SubmoduleActionResult>('/submodules/remove', { path, submodulePath, force }),
  forgetRepo: (path: string) => post<{ ok: true; recents: unknown[] }>('/repos/forget', { path }),
  worktrees: (path: string) => get<WorktreesResponse>('/worktrees', { path }),
  createWorktree: (path: string, payload: CreateWorktreeInput) => post<CreateWorktreeResponse>('/worktrees/create', { path, ...payload }),
  removeWorktree: (path: string, worktree: string, force: boolean) => post<RemoveWorktreeResponse>('/worktrees/remove', { path, worktree, force }),
  pruneWorktrees: (path: string) => post<PruneWorktreesResponse>('/worktrees/prune', { path }),
};
