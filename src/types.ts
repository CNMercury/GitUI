export type PageId = 'timeline' | 'overview' | 'changes' | 'branches' | 'tags' | 'stashes' | 'recovery' | 'worktrees' | 'submodules' | 'remotes' | 'github' | 'reflog' | 'lfs';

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

export interface WatchCheckpoint { watchId: number; sequence: number; }

export interface RepoInfo {
  /** Optional status from the same read that populated counts and capabilities. */
  status?: StatusResponse;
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
  /** Server-computed availability model for repo-level actions. */
  capabilities?: RepoCapabilities;
}

export interface Capability {
  enabled: boolean;
  reason: string | null;
}

export interface RepoCapabilities {
  write: Capability;
  commit: Capability;
  amend: Capability;
  stash: Capability;
  fetch: Capability;
  pull: Capability;
  push: Capability;
  forcePush: Capability;
  createBranch: Capability;
  merge: Capability;
  rebase: Capability;
  cherryPick: Capability;
  revert: Capability;
  checkoutDetached: Capability;
  rollback: Capability;
  continueOperation: Capability;
  skipOperation: Capability;
  abortOperation: Capability;
  createTag: Capability;
  deleteTag: Capability;
  stage: Capability;
  unstage: Capability;
  discard: Capability;
  resolveConflict: Capability;
}

export interface RecentRepo { path: string; name: string; lastOpened: string | null; }

export interface Bootstrap {
  version: string;
  recents: RecentRepo[];
  defaultRepo: string | null;
  demoPresent: boolean;
  /** Per-process write-session token; delivered only by the same-origin bootstrap call. */
  sessionToken?: string;
  /** User-facing notice when a corrupt local state file was backed up and reset. */
  stateNotice?: string | null;
}

export interface CommitRef {
  type: 'branch' | 'remote' | 'tag' | 'other';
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
  focusIndex?: number;
  commits: Commit[];
  refs: Record<string, CommitRef[]>;
  total: number;
  hasMore: boolean;
  limit: number;
  skip: number;
}

export interface SearchCommit extends Commit {
  matchedFields?: string[];
  matchedPaths?: string[];
}

export interface SearchBranchHit {
  name: string;
  hash: string;
  current: boolean;
  remote: boolean;
  remoteName: string | null;
  branch: string;
  date: string;
  author: string;
  subject: string;
  upstream: string | null;
}

export interface SearchAuthorHit { name: string; email: string; count: number; }
export interface SearchPathHit { path: string; count: number; }

export interface SearchResponse {
  revision?: string;
  query: string;
  scope: 'all' | 'current';
  commits: SearchCommit[];
  refs: Record<string, CommitRef[]>;
  total: number;
  hasMore: boolean;
  limit: number;
  skip: number;
  branches: SearchBranchHit[];
  tags: TagInfo[];
  authors: SearchAuthorHit[];
  paths: SearchPathHit[];
  totals: { commits: number; branches: number; tags: number; authors: number; paths: number };
}

export interface FileHistoryResponse {
  file: string;
  rev: string | null;
  all: boolean;
  follow: boolean;
  commits: Commit[];
  total: number;
  hasMore: boolean;
  limit: number;
  skip: number;
}

export interface BlameLine {
  commit: string;
  short: string;
  line: number;
  author: string;
  email: string;
  date: string;
  summary: string;
  content: string;
}

export interface BlameContributor {
  hash: string;
  short: string;
  author: string;
  email: string;
  date: string;
  summary: string;
  lines: number;
}

export interface BlameResponse {
  file: string;
  rev: string;
  short: string;
  lines: BlameLine[];
  lineCount: number;
  truncated: boolean;
  limit: number;
  contributors: BlameContributor[];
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
  /** Git-reported signature presence/validity; absent on older servers or when verification could not be read. */
  signature?: CommitSignature | null;
}

/** Signing configuration availability for the commit form (read from Git config, never written). */
export type SigningFormat = 'openpgp' | 'ssh' | 'x509' | 'unknown';
export type SigningConfigReason = 'SIGNING_KEY_MISSING' | 'UNSUPPORTED_SIGNING_FORMAT' | 'INVALID_SIGNING_KEY';
export interface SigningConfig {
  format: SigningFormat;
  available: boolean;
  keySource: 'signingkey' | 'default' | null;
  defaultSign: boolean;
  reason: SigningConfigReason | null;
}
export interface SigningConfigResponse { signing: SigningConfig; }

/** Verification status of a commit signature. Presence (signed) is tracked separately from validity (status). */
export type SignatureStatus = 'none' | 'valid' | 'invalid' | 'unverified';
export type SignatureReason = 'invalid' | 'missing-key' | 'untrusted' | 'expired-signature' | 'expired-key' | 'revoked-key' | 'verification-unavailable';
export interface CommitSignature {
  hash: string;
  signed: boolean;
  status: SignatureStatus;
  /** Raw %G? code reported by Git (G/B/U/X/Y/R/E/N). */
  code: string;
  format: SigningFormat | null;
  signer: string | null;
  keyId: string | null;
  fingerprint: string | null;
  trust: string | null;
  reason: SignatureReason | null;
}
export interface VerifyCommitResponse { signature: CommitSignature; }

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

export interface ForcePushCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  date: string;
}

export interface ForcePushPreview {
  branch: string;
  remoteName: string;
  upstream: string;
  upstreamRef: string;
  trackingRef: string;
  lease: { ref: string; oid: string; short: string; trackingRef: string };
  leaseFlag: string;
  local: { hash: string; short: string; subject: string };
  remote: { hash: string; short: string; subject: string; author: string; date: string };
  ahead: number;
  behind: number;
  needsForce: boolean;
  discarded: { total: number; truncated: boolean; commits: ForcePushCommit[] };
}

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
export interface GitHubIssueLabel { name: string; color: string | null; description: string | null; }
export interface GitHubIssueAssignee { login: string; avatarUrl: string | null; htmlUrl: string | null; }
export interface GitHubIssueDetail {
  number: number;
  title: string;
  body: string;
  htmlUrl: string;
  author: string;
  authorAvatarUrl: string | null;
  authorHtmlUrl: string | null;
  labels: GitHubIssueLabel[];
  assignees: GitHubIssueAssignee[];
  comments: number;
  state: 'open' | 'closed';
  stateReason: string | null;
  locked: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  closedAt: string | null;
  closedBy: string | null;
}
export interface GitHubIssueComment {
  id: number;
  body: string;
  author: string;
  authorAvatarUrl: string | null;
  authorHtmlUrl?: string | null;
  htmlUrl: string;
  createdAt: string | null;
  updatedAt: string | null;
  authorAssociation: string | null;
}
export type GitHubIssueListState = 'open' | 'closed' | 'all';
export interface GitHubIssueListResponse {
  issues: GitHubIssue[];
  state: GitHubIssueListState;
  page: number;
  perPage: number;
  hasMore: boolean;
  rateLimit: GitHubRateLimit | null;
}
export interface GitHubIssueDetailResponse { issue: GitHubIssueDetail; rateLimit: GitHubRateLimit | null; }
export interface GitHubIssueCommentsResponse {
  comments: GitHubIssueComment[];
  page: number;
  perPage: number;
  hasMore: boolean;
  rateLimit: GitHubRateLimit | null;
}
export interface GitHubIssueOptionsResponse {
  labels: GitHubIssueLabel[];
  assignees: GitHubIssueAssignee[];
  rateLimit: GitHubRateLimit | null;
}
export interface GitHubIssueCreateInput { title: string; body: string; labels?: string[]; assignees?: string[]; }
export interface GitHubIssueUpdateInput { title?: string; body?: string; state?: 'open' | 'closed'; labels?: string[]; assignees?: string[]; }
export interface GitHubIssueMutationResponse { ok: true; issue: GitHubIssueDetail; rateLimit: GitHubRateLimit | null; }
export interface GitHubIssueCommentResponse { ok: true; comment: GitHubIssueComment; rateLimit: GitHubRateLimit | null; }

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
export interface GitHubRemoteBranch { name: string; sha: string | null; protected: boolean; }
export interface GitHubBranchesResponse { remote: GitHubRemote; branches: GitHubRemoteBranch[]; defaultBranch: string; rateLimit: GitHubRateLimit | null; }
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

export type GitHubDiffSide = 'LEFT' | 'RIGHT';
export type GitHubReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface GitHubPullRequestDetail {
  number: number;
  title: string;
  body: string | null;
  htmlUrl: string;
  author: string;
  authorAvatarUrl: string | null;
  state: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
  headBranch: string;
  headSha: string;
  headRepo: string | null;
  baseBranch: string;
  baseSha: string;
  baseRepo: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  closedAt: string | null;
  mergedAt: string | null;
  comments: number;
  reviewComments: number;
  commits: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  labels: string[];
  requestedReviewers: string[];
}

export interface GitHubPullRequestFile {
  filename: string;
  previousFilename: string | null;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  sha: string | null;
  patch: string | null;
  patchTruncated: boolean;
  blobUrl: string | null;
  rawUrl: string | null;
}

export interface GitHubPullRequestCommit {
  sha: string;
  shortSha: string;
  message: string;
  subject: string;
  author: string;
  authorEmail: string | null;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  date: string | null;
  htmlUrl: string;
}

export interface GitHubPullRequestReview {
  id: number;
  author: string;
  authorAvatarUrl: string | null;
  state: string;
  body: string;
  commitId: string | null;
  submittedAt: string | null;
  htmlUrl: string;
}

export interface GitHubReviewComment {
  id: number | null;
  nodeId: string | null;
  author: string;
  authorAvatarUrl: string | null;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string | null;
  path: string | null;
  line: number | null;
  originalLine: number | null;
  startLine: number | null;
  side: GitHubDiffSide | null;
  commitId: string | null;
  inReplyToId: number | null;
  diffHunk: string | null;
}

export interface GitHubReviewThread {
  id: string | null;
  resolved: boolean | null;
  outdated: boolean;
  path: string | null;
  line: number | null;
  startLine: number | null;
  side: GitHubDiffSide | null;
  resolvedBy: string | null;
  commentsTotal: number;
  commentsTruncated: boolean;
  comments: GitHubReviewComment[];
}

export interface GitHubThreadPageInfo { hasNextPage: boolean; endCursor: string | null; }
export interface GitHubPullRequestFileList { items: GitHubPullRequestFile[]; page: number; perPage: number; hasMore: boolean; }
export interface GitHubPullRequestCommitList { items: GitHubPullRequestCommit[]; page: number; perPage: number; hasMore: boolean; }
export interface GitHubPullRequestReviewList { items: GitHubPullRequestReview[]; page: number; perPage: number; hasMore: boolean; }
export interface GitHubPullRequestCommentList { items: GitHubIssueComment[]; page: number; perPage: number; hasMore: boolean; }
export interface GitHubReviewThreadList {
  threads: GitHubReviewThread[];
  pageInfo: GitHubThreadPageInfo;
  totalCount: number | null;
  source: 'graphql' | 'rest';
  canResolve: boolean;
  resolvedStateAvailable: boolean;
  truncated: boolean;
  note: string | null;
}
export interface GitHubPullRequestDetailResponse {
  ok: true;
  remote: GitHubRemote;
  auth: GitHubAuthState;
  pullRequest: GitHubPullRequestDetail;
  files: GitHubPullRequestFileList;
  commits: GitHubPullRequestCommitList;
  reviews: GitHubPullRequestReviewList;
  comments: GitHubPullRequestCommentList;
  threads: GitHubReviewThreadList;
  rateLimit: GitHubRateLimit | null;
}
export interface GitHubPullRequestFilesResponse { ok: true; files: GitHubPullRequestFile[]; page: number; perPage: number; hasMore: boolean; rateLimit: GitHubRateLimit | null; }
export interface GitHubPullRequestCommitsResponse { ok: true; commits: GitHubPullRequestCommit[]; page: number; perPage: number; hasMore: boolean; rateLimit: GitHubRateLimit | null; }
export interface GitHubPullRequestReviewsResponse { ok: true; reviews: GitHubPullRequestReview[]; page: number; perPage: number; hasMore: boolean; rateLimit: GitHubRateLimit | null; }
export interface GitHubPullRequestCommentsResponse { ok: true; comments: GitHubIssueComment[]; page: number; perPage: number; hasMore: boolean; rateLimit: GitHubRateLimit | null; }
export interface GitHubPullRequestThreadsResponse extends GitHubReviewThreadList { ok: true; rateLimit: GitHubRateLimit | null; }
export interface GitHubPendingReviewComment {
  filePath: string;
  line: number;
  side: GitHubDiffSide;
  body: string;
  startLine?: number;
  startSide?: GitHubDiffSide;
  commitId?: string;
}
export interface GitHubCreateReviewInput {
  event: GitHubReviewEvent;
  body?: string;
  commitId?: string;
  comments?: GitHubPendingReviewComment[];
}
export interface GitHubCreateReviewResponse { ok: true; review: GitHubPullRequestReview; rateLimit: GitHubRateLimit | null; }
export interface GitHubCreateIssueCommentInput { body: string; }
export interface GitHubCreateIssueCommentResponse { ok: true; comment: GitHubIssueComment; rateLimit: GitHubRateLimit | null; }
export interface GitHubCreateReviewCommentInput {
  body: string;
  commitId?: string;
  filePath: string;
  line: number;
  side: GitHubDiffSide;
  startLine?: number;
  startSide?: GitHubDiffSide;
}
export interface GitHubCreateReviewCommentResponse { ok: true; comment: GitHubReviewComment; rateLimit: GitHubRateLimit | null; }
export interface GitHubReplyReviewCommentInput { body: string; }
export interface GitHubReplyReviewCommentResponse { ok: true; comment: GitHubReviewComment; rateLimit: GitHubRateLimit | null; }
export interface GitHubResolveThreadInput { resolved: boolean; }
export interface GitHubResolveThreadResponse { ok: true; threadId: string; isResolved: boolean; rateLimit: GitHubRateLimit | null; }

export type GitHubMergeMethod = 'merge' | 'squash' | 'rebase';

export interface GitHubPullRequestMergeReadiness {
  number: number;
  state: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
  mergeStateStatus: string | null;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  baseSha: string;
}

export interface GitHubPullRequestMergeReadinessResponse {
  ok: true;
  remote: GitHubRemote;
  auth: GitHubAuthState;
  readiness: GitHubPullRequestMergeReadiness;
  checks: null;
  rateLimit: GitHubRateLimit | null;
}

export interface GitHubMergePullRequestInput { method: GitHubMergeMethod; sha: string; }
export interface GitHubMergePullRequestResponse {
  ok: true;
  merged: true;
  sha: string;
  message: string;
  method: GitHubMergeMethod;
  rateLimit: GitHubRateLimit | null;
}

export interface GitHubSetPullRequestStateInput { state: 'open' | 'closed'; }
export interface GitHubSetPullRequestStateResponse {
  ok: true;
  pullRequest: GitHubPullRequestDetail;
  rateLimit: GitHubRateLimit | null;
}

export interface GitHubSetPullRequestDraftInput { draft: boolean; }
export interface GitHubSetPullRequestDraftResponse {
  ok: true;
  draft: boolean;
  changed: boolean;
  rateLimit: GitHubRateLimit | null;
}

export interface GitHubDeletePullRequestHeadBranchResponse {
  ok: true;
  branch: string;
  deleted: true;
  rateLimit: GitHubRateLimit | null;
}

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
  newIndexTree?: string | null;
  autoStash: boolean;
  autoStashRef?: string | null;
  stashMessage: string | null;
  at: string;
  /** False when the rollback succeeded but its server-side recovery metadata could not be saved. */
  metadataPersisted?: boolean;
  metadataWarning?: string | null;
}

export interface CommitTarget { hash: string; short: string; subject: string; date?: string; }

export type ToastTone = 'success' | 'error' | 'info';
export interface ToastItem { repoPath?: string | null; id: number; message: string; tone: ToastTone; }

export type TaskStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TaskError { message: string; code: string; status: number | null; detail: string | null; }

export interface TaskSnapshot {
  id: string;
  kind: string;
  action: string | null;
  repo: string | null;
  remoteName: string | null;
  label: string;
  status: TaskStatus;
  createdAt: number;
  startedAt: number;
  endedAt: number | null;
  cancelRequested: boolean;
  cancellable?: boolean;
  phase?: string | null;
  phaseMessage?: string | null;
  cancelOutcome?: 'cancelled' | 'completed' | 'not-cancellable' | 'already-finished' | 'failed';
  progress: string | null;
  error: TaskError | null;
  result: Record<string, unknown> | null;
}

export interface TaskStartedResponse { ok: true; taskId: string; task: TaskSnapshot; }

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

export interface WorktreeStatusCounts {
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  changed: number;
}

export interface WorktreeInfo {
  path: string;
  name: string;
  head: string | null;
  short: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  isMain: boolean;
  isCurrent: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  prunableReason: string | null;
  exists: boolean;
  /** null when the working tree state cannot be read (missing directory, bare, status failure). */
  dirty: boolean | null;
  counts: WorktreeStatusCounts | null;
  statusError: boolean;
}

export interface WorktreesResponse {
  worktrees: WorktreeInfo[];
  prunableCount: number;
  mainPath: string | null;
  currentPath: string;
}

export interface CreateWorktreeInput {
  /** Absolute destination path; rejected when it already exists or lies inside an existing worktree. */
  target: string;
  mode: 'new' | 'existing';
  branch: string;
  /** For mode 'new': 'HEAD' or an existing local branch name. */
  startPoint?: string;
}

export interface CreateWorktreeResponse {
  ok: true;
  worktree: WorktreeInfo | null;
  branch: string;
  mode: 'new' | 'existing';
  currentPath: string;
}

export interface RemovedWorktreeSummary {
  path: string;
  name: string;
  branch: string | null;
  head: string | null;
  short: string | null;
  wasDirty: boolean | null;
  wasLocked: boolean;
}

export interface RemoveWorktreeResponse { ok: true; removed: RemovedWorktreeSummary; }

export interface PrunedWorktreeSummary {
  path: string;
  name: string;
  branch: string | null;
  head: string | null;
  short: string | null;
}

export interface PruneWorktreesResponse { ok: true; pruned: PrunedWorktreeSummary[]; remaining: number; }

export type SubmoduleState = 'initialized' | 'pending' | 'uninitialized' | 'conflict' | 'config-only' | 'removed';

export interface SubmoduleDirtyFile { path: string; code: string; origPath?: string | null; }

export interface SubmoduleDirtyState {
  dirty: boolean;
  unknown?: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  files: SubmoduleDirtyFile[];
  truncated: boolean;
}

export interface SubmoduleEntry {
  path: string;
  kind: 'gitlink';
  name: string;
  configured: boolean;
  url: string | null;
  branch: string | null;
  update: string | null;
  urlValid: boolean;
  urlError: string | null;
  indexSha: string | null;
  headSha: string | null;
  gitlinkInIndex: boolean;
  gitlinkInHead: boolean;
  state: SubmoduleState;
  registered: boolean;
  checkedOut: boolean;
  checkedOutSha: string | null;
  submoduleBranch: string | null;
  detached: boolean;
  dirty: SubmoduleDirtyState;
  ahead: number | null;
  behind: number | null;
  expectedCommitPresent: boolean | null;
  commitMismatch: boolean;
  urlMismatch: boolean;
  configuredUrl: string | null;
  actualRemoteUrl: string | null;
  parentStatus: { code: string; staged: boolean; unstaged: boolean; conflicted: boolean };
  submoduleLocked: boolean;
  parentLocked: boolean;
  issues: string[];
}

export interface SubmoduleIssue { code: string; message: string; }

export interface SubmoduleSummary {
  total: number;
  initialized: number;
  pending: number;
  uninitialized: number;
  dirty: number;
  conflicted: number;
  mismatched: number;
  unconfigured: number;
  configOnly: number;
  invalidUrls: number;
  locked: number;
}

export interface SubmodulesOverview {
  hasGitmodules: boolean;
  gitmodules: { exists: boolean; content: string; truncated: boolean; unsafe: boolean };
  entries: SubmoduleEntry[];
  issues: SubmoduleIssue[];
  summary: SubmoduleSummary;
  recursion: { default: boolean; supported: boolean };
}

export type SubmoduleAction = 'init' | 'update' | 'sync' | 'remove';

export interface SubmoduleActionResult {
  ok: true;
  action: SubmoduleAction;
  paths: string[];
  recursive?: boolean;
  force?: boolean;
  removedGitDir?: boolean;
  warnings?: string[];
  output: string;
  overview: SubmodulesOverview;
}

export interface LfsPattern {
  pattern: string;
  source: string;
  lockable: boolean;
}

export interface LfsFile {
  path: string;
  oid: string;
  size: number | null;
  oidType: string;
  downloaded: boolean;
}

export interface LfsWarning {
  code: string;
  message: string;
}

export interface LfsSummary {
  patterns: number;
  files: number;
  downloaded: number;
  missing: number;
}

export interface LfsStatus {
  available: boolean;
  version: string | null;
  code: string | null;
  message: string | null;
  checkedAt: string;
  limit: number;
  patterns: LfsPattern[];
  patternsTruncated: boolean;
  files: LfsFile[];
  missing: LfsFile[];
  missingTruncated: boolean;
  truncated: boolean;
  summary: LfsSummary;
  remotes: string[];
  warnings: LfsWarning[];
}

export type LfsAction = 'fetch' | 'pull';

// W2 G4 · Checks / Commit Status / Merge Readiness contract
export type GitHubChecksItemState = 'success' | 'failure' | 'pending' | 'skipped' | 'neutral' | 'unknown';
export type GitHubChecksRollupState = 'success' | 'failure' | 'pending' | 'skipped' | 'unchecked' | 'unknown';
export type GitHubChecksDegradeReason =
  'anonymous' | 'forbidden' | 'not_found' | 'rate_limited' | 'timeout' | 'network' | 'bad_response' | 'unsupported';
export type GitHubChecksItemKind = 'check_run' | 'commit_status';

export interface GitHubChecksCounts {
  total: number;
  success: number;
  failure: number;
  pending: number;
  skipped: number;
  neutral: number;
  unknown: number;
}

export interface GitHubChecksItemRef {
  kind: GitHubChecksItemKind;
  name: string;
  state: GitHubChecksItemState;
  status: string | null;
  detail: string | null;
  url: string | null;
}

export interface GitHubChecksSource {
  ok: boolean;
  reason: GitHubChecksDegradeReason | null;
  message: string | null;
  truncated: boolean;
}

export interface GitHubChecksSummary {
  state: GitHubChecksRollupState;
  total: number;
  counts: GitHubChecksCounts;
  checkRuns: { total: number; counts: GitHubChecksCounts };
  statuses: { total: number; counts: GitHubChecksCounts };
  complete: boolean;
  sources: { checkRuns: GitHubChecksSource; statuses: GitHubChecksSource };
  issues: GitHubChecksItemRef[];
  notes: string[];
}

export interface GitHubCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  state: GitHubChecksItemState;
  htmlUrl: string | null;
  detailsUrl: string | null;
  app: string | null;
  outputTitle: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface GitHubCommitStatus {
  id: number;
  context: string;
  state: GitHubChecksItemState;
  rawState: string;
  description: string | null;
  targetUrl: string | null;
  creator: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface GitHubCheckRunList { items: GitHubCheckRun[]; page: number; perPage: number; hasMore: boolean; totalCount: number; }
export interface GitHubCommitStatusList { items: GitHubCommitStatus[]; page: number; perPage: number; hasMore: boolean; totalCount: number; }

export interface GitHubPullRequestChecksReadiness {
  number: number;
  state: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
  mergeStateStatus: string | null;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  baseSha: string;
}

export interface GitHubPullRequestChecksContext {
  number: number;
  title: string;
  htmlUrl: string;
  state: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
  mergeStateStatus: string | null;
  headSha: string;
  headBranch: string;
  baseBranch: string;
  checksUrl: string;
}

export interface GitHubPullRequestChecksResponse {
  ok: true;
  remote: GitHubRemote;
  auth: GitHubAuthState;
  readiness: GitHubPullRequestChecksReadiness;
  pullRequest: GitHubPullRequestChecksContext;
  checks: GitHubChecksSummary;
  checkRuns: GitHubCheckRunList;
  statuses: GitHubCommitStatusList;
  rateLimit: GitHubRateLimit | null;
}

export type GitHubMergeReadinessVerdict = 'ready' | 'blocked' | 'pending' | 'unknown';
export type GitHubMergeBlockerSeverity = 'blocked' | 'pending' | 'unknown';
export type GitHubMergeBlockerSource = 'pull' | 'checks' | 'reviews' | 'branch_protection' | 'other';

export interface GitHubMergeBlocker {
  code: string;
  label: string;
  detail: string;
  severity: GitHubMergeBlockerSeverity;
  source: GitHubMergeBlockerSource;
  items?: GitHubChecksItemRef[];
}

export interface GitHubMergeReadiness {
  ready: boolean;
  verdict: GitHubMergeReadinessVerdict;
  checksState: GitHubChecksRollupState;
  blockers: GitHubMergeBlocker[];
  checks: GitHubChecksSummary | null;
}

export interface GitHubMergeReadinessInput {
  pullRequest: Pick<GitHubPullRequestDetail, 'state' | 'draft' | 'merged' | 'mergeable' | 'mergeableState'>;
  checks: GitHubChecksSummary | null | undefined;
  extraBlockers?: GitHubMergeBlocker[];
}

export interface RebaseBackupBlocker { code: string; message: string; }
export interface RebaseBackup {
  ref: string;
  id: string;
  oldHead: string;
  oldShort: string;
  oldSubject: string;
  oldAuthor: string;
  oldDate: string | null;
  at: string | null;
  startedAt: string | null;
  completedAt: string | null;
  previousBranch: string | null;
  branchKnown: boolean;
  hasMetadata: boolean;
  resultHead: string | null;
  resultShort: string | null;
  resultSubject: string;
  resultCount: number | null;
  canRestore: boolean;
  blockers: RebaseBackupBlocker[];
}
export interface RebaseBackupListResponse {
  backups: RebaseBackup[];
  current: {
    head: string | null;
    branch: string | null;
    detached: boolean;
    operation: { type: string; label: string; interactive: boolean } | null;
  };
}
