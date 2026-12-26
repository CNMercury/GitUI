export type PageId = 'timeline' | 'overview' | 'changes' | 'branches' | 'tags' | 'stashes' | 'remotes' | 'github' | 'reflog';

export interface OperationState {
  type: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect' | string;
  label: string;
  command: string;
  interactive?: boolean;
  step?: number | null;
  total?: number | null;
  current?: { action: string; hash: string; short: string; subject: string } | null;
  remaining?: number | null;
  originalHead?: string | null;
  stoppedSha?: string | null;
}

export interface RepoCounts {
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  changed: number;
}

export interface HeadInfo {
  hash: string;
  short: string;
  subject: string;
  author: string;
  email: string;
  date: string;
  parents: string[];
}

export interface RepoInfo {
  path: string;
  name: string;
  branch: string | null;
  detached: boolean;
  empty: boolean;
  head: HeadInfo | null;
  upstream: string | null;
  upstreamGone: boolean;
  ahead: number;
  behind: number;
  counts: RepoCounts;
  writable?: boolean;
  branchCount: number;
  tagCount: number;
  remoteCount: number;
  user: { name: string; email: string };
  operation: OperationState | null;
}

export interface RecentRepo { path: string; name: string; lastOpened: string | null; }

export interface Bootstrap {
  version: string;
  recents: RecentRepo[];
  defaultRepo: string | null;
  demoPresent: boolean;
}

export interface CommitRef {
  type: 'branch' | 'remote' | 'tag';
  name: string;
  current?: boolean;
  full?: string;
}

export interface Commit {
  hash: string;
  short: string;
  parents: string[];
  author: string;
  email: string;
  authorDate: string;
  committer: string;
  committerEmail: string;
  date: string;
  subject: string;
  body: string;
}

export interface HistoryResponse {
  commits: Commit[];
  refs: Record<string, CommitRef[]>;
  total: number;
  hasMore: boolean;
  limit: number;
  skip: number;
}

export interface CommitFile {
  additions: number | null;
  deletions: number | null;
  path: string;
  binary: boolean;
}

export interface CommitDetail {
  hash: string;
  short: string;
  parents: string[];
  author: string;
  email: string;
  authorDate: string;
  committer: string;
  committerEmail: string;
  date: string;
  subject: string;
  body: string;
  isMerge: boolean;
  additions: number;
  deletions: number;
  files: CommitFile[];
  patch: string;
  patchTruncated: boolean;
}

export interface StatusFile {
  path: string;
  origPath: string | null;
  x: string;
  y: string;
  code: string;
  untracked: boolean;
  conflicted: boolean;
  staged: boolean;
  unstaged: boolean;
}

export interface StatusResponse { files: StatusFile[]; counts: RepoCounts; }

export interface DiffResponse {
  patch: string;
  staged: boolean;
  file: string;
  untracked: boolean;
  binary: boolean;
  truncated: boolean;
}

export interface BranchInfo {
  name: string;
  hash: string;
  current: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  upstreamGone: boolean;
  date: string;
  author: string;
  subject: string;
  merged: boolean;
}

export interface RemoteBranch {
  name: string;
  remote: string;
  branch: string;
  hash: string;
  date: string;
  author: string;
  subject: string;
}

export interface BranchesResponse { local: BranchInfo[]; remote: RemoteBranch[]; }

export interface TagInfo {
  name: string;
  annotated: boolean;
  hash: string;
  date: string;
  tagger: string;
  message: string;
  targetSubject: string;
  targetAuthor: string;
  targetDate: string;
}

export interface RemoteGitHubInfo { owner: string; repo: string; fullName: string; webUrl: string; }
export interface RemoteInfo { name: string; fetchUrl: string; pushUrl: string; github: RemoteGitHubInfo | null; }

export type GitHubAuthSource = 'session' | 'oauth' | 'environment' | 'gh';
export interface GitHubAuthState {
  authenticated: boolean;
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
  htmlUrl: string | null;
  source: GitHubAuthSource | null;
  invalid: boolean;
}

export interface GitHubRemote {
  remoteName: string;
  owner: string;
  repo: string;
  fullName: string;
  webUrl: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface GitHubRepository {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  description: string | null;
  htmlUrl: string;
  defaultBranch: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  stars: number;
  forks: number;
  watchers: number;
  openIssuesCount: number;
  language: string | null;
  updatedAt: string | null;
  pushedAt: string | null;
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  htmlUrl: string;
  author: string;
  headBranch: string;
  baseBranch: string;
  draft: boolean;
  state: string;
  createdAt: string | null;
  updatedAt: string | null;
  comments: number;
}

export interface GitHubReleaseAsset {
  id: number;
  name: string;
  size: number;
  contentType: string | null;
  downloadUrl: string | null;
  downloadCount: number;
  state: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface GitHubRelease {
  id: number;
  tagName: string;
  name: string | null;
  htmlUrl: string;
  author: string;
  draft: boolean;
  prerelease: boolean;
  createdAt: string | null;
  publishedAt: string | null;
  assetsCount: number;
  assets: GitHubReleaseAsset[];
  body: string | null;
}

export interface GitHubIssue {
  number: number;
  title: string;
  htmlUrl: string;
  author: string;
  labels: string[];
  comments: number;
  state: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface GitHubRateLimit { remaining: number; limit: number; resetAt: string | null; }
export interface GitHubOverviewError { message: string; code: string; status: number | null; }
export interface GitHubOAuthInfo { enabled: boolean; scope: string; }

export interface GitHubOverview {
  remote: GitHubRemote | null;
  auth: GitHubAuthState;
  repository: GitHubRepository | null;
  pullRequests: GitHubPullRequest[];
  issues: GitHubIssue[];
  releases: GitHubRelease[];
  rateLimit: GitHubRateLimit | null;
  oauth: GitHubOAuthInfo;
  error: GitHubOverviewError | null;
  fetchedAt: string;
}

export interface GitHubConnectResponse { ok: true; auth: GitHubAuthState; rateLimit: GitHubRateLimit | null; }
export interface GitHubDisconnectResponse { ok: true; auth: GitHubAuthState; rateLimit: GitHubRateLimit | null; clearedSession: boolean; }
export interface GitHubCreatePullRequestInput { title: string; body: string; head: string; base: string; draft: boolean; }
export interface GitHubCreatePullRequestResponse { ok: true; pullRequest: GitHubPullRequest; rateLimit: GitHubRateLimit | null; }
export interface GitHubPushResponse { ok: true; branch: string; remoteName: string; upstream: string; ahead: number; behind: number; output: string; }
export interface GitHubPublishInput { name: string; description: string; private: boolean; }
export interface GitHubPublishResponse { ok: true; repository: GitHubRepository; remoteName: string; remoteUrl: string; branch: string; upstream: string; }

export interface GitHubOAuthStartResponse {
  ok: true;
  flowId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | null;
  expiresIn: number;
  interval: number;
  expiresAt: string;
}
export type GitHubOAuthPollStatus = 'pending' | 'complete' | 'denied' | 'expired' | 'cancelled' | 'error' | 'unknown';
export interface GitHubOAuthPollResponse {
  ok: true;
  status: GitHubOAuthPollStatus;
  interval: number | null;
  expiresAt: string | null;
  retryAfterMs: number;
  auth: GitHubAuthState | null;
  rateLimit: GitHubRateLimit | null;
  error: string | null;
  code: string | null;
}
export interface GitHubCreateReleaseInput {
  tagName: string;
  name: string;
  body: string;
  prerelease: boolean;
  draft: boolean;
  targetCommitish?: string;
}
export interface GitHubCreateReleaseResponse { ok: true; release: GitHubRelease; rateLimit: GitHubRateLimit | null; }
export interface GitHubReleaseAssetResponse { ok: true; asset: GitHubReleaseAsset; releaseId: number; rateLimit: GitHubRateLimit | null; }

export interface StashInfo { ref: string; hash: string; message: string; date: string; author: string; }

export interface StashDiff { ref: string; patch: string; truncated: boolean; }

export interface ReflogEntry { hash: string; short: string; selector: string; message: string; date: string; author: string; }

export interface RollbackReceipt {
  backupRef: string;
  oldHead: string;
  oldShort: string;
  newHead: string;
  newShort: string;
  mode: 'soft' | 'mixed' | 'hard';
  previousBranch: string | null;
  oldIndexTree?: string | null;
  autoStash: boolean;
  autoStashRef?: string | null;
  stashMessage: string | null;
  at: string;
}

export interface CommitTarget { hash: string; short: string; subject: string; date?: string; }

export type ToastTone = 'success' | 'error' | 'info';
export interface ToastItem { id: number; message: string; tone: ToastTone; }

export type RebaseAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop';

export interface RebaseNote { code: string; message: string; index?: number; hash?: string; }
export interface RebaseRefSummary { hash: string; short: string; subject: string; }
export interface RebaseCommitInfo {
  hash: string;
  short: string;
  parents: string[];
  author: string;
  email: string;
  authorDate: string;
  subject: string;
  body: string;
  message: string;
}
export interface RebaseRange {
  base: RebaseRefSummary;
  head: RebaseRefSummary;
  branch: string | null;
  detached: boolean;
  mergeBase?: string;
  commits: RebaseCommitInfo[];
  blockers: RebaseNote[];
  warnings: RebaseNote[];
}
export interface RebaseTodoItem { action: RebaseAction; hash: string; message?: string; }
export interface RebasePreviewStep {
  index: number;
  action: RebaseAction;
  hash: string;
  short: string;
  subject: string;
  resultSubject: string | null;
  dropped: boolean;
  group?: number;
}
export interface RebaseResultCommit {
  kind: 'pick' | 'reword' | 'squash' | 'fixup';
  sources: string[];
  sourceShorts: string[];
  subject: string;
  message: string;
  originalSubject: string;
  group: number;
}
export interface RebaseSummary {
  original: number;
  result: number;
  pick: number;
  reword: number;
  squash: number;
  fixup: number;
  drop: number;
  reordered: boolean;
  changed: boolean;
}
export interface RebasePreview extends RebaseRange {
  valid: boolean;
  errors: RebaseNote[];
  steps: RebasePreviewStep[];
  result: RebaseResultCommit[];
  summary: RebaseSummary | null;
}
export interface RebaseStartResponse {
  ok: true;
  head: string;
  short: string;
  oldHead: string;
  oldShort: string;
  previousBranch: string | null;
  backupRef: string;
  summary: RebaseSummary;
  result: RebaseResultCommit[];
}
export interface RebaseRecoverResponse { ok: true; head: string; short: string; recovered: boolean; }
export interface RebaseCompletion {
  backupRef: string;
  head: string;
  short: string;
  oldHead: string;
  oldShort: string;
  previousBranch: string | null;
}
