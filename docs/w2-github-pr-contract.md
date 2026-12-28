# W2 G1 · GitHub PR 详情、审阅与讨论接口契约（冻结）

> 状态：**已冻结**。后续读接口、写接口、前端类型、mock 测试与 UI 都以此文档为准；任何字段/端点变更必须先改本文件并在交付说明中列出。
> 范围：G1 只做开放 Pull Request 的详情、文件、提交、审查、评论/讨论与审查写操作。**不做** G2 合并/关闭、G3 Issue 写操作、G4 Checks/状态检查；不改动已有仓库概览与创建 PR 的语义。

## 1. 通用约定

- 所有接口都在同源 `/api` 下，JSON 请求/响应；仓库定位参数 `path` 在 GET 中走 query，在 POST 中位于 body 顶层（与现有 `/api/github/*` 一致）。
- 成功响应统一带 `ok: true`（详情、各集合、写操作均如此），失败统一为 `{ error, code, detail }`，不返回堆栈、服务器绝对路径或令牌。
- **本地会话令牌**：所有非 GET/HEAD/OPTIONS 的 `/api` 请求继续由现有 `server/index.mjs` 中间件校验 `X-Gitrail-Token`（或 `Authorization: Bearer`），在读取/解析任何请求体之前执行；缺失或错误返回 403 `SESSION_TOKEN_INVALID`。新增写接口不绕过、不重复实现该中间件。
- **GitHub 凭据**：
  - 读接口允许匿名访问公开仓库；有可用凭据时自动携带（`session` / `oauth` / 环境变量 / `gh`），凭据失效时读接口降级为匿名并返回 `auth.invalid = true`。
  - 写接口必须存在有效 GitHub 凭据，否则不发送任何 GitHub 请求，直接返回 401 `GITHUB_AUTH_REQUIRED`（未连接与凭据失效的提示文案不同）。
- **GitHub 令牌**只通过 `Authorization: Bearer …` 头发送给 `api.github.com`，不出现在 URL、错误消息、错误 `detail`、日志或测试夹具断言中。
- 错误映射只面向 GitHub REST/GraphQL 返回体；`detail` 最多保留 GitHub 返回的原始 message/errors（经 `sanitizeErrorText` 脱敏）。

## 2. 类型契约（与 `src/types.ts` 逐字一致）

```ts
export type GitHubDiffSide = 'LEFT' | 'RIGHT';
export type GitHubReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface GitHubPullRequestDetail {
  number: number;
  title: string;
  body: string | null;
  htmlUrl: string;
  author: string;
  authorAvatarUrl: string | null;
  state: string;                 // GitHub 原值：open | closed
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;     // GitHub 可能返回 null（仍在计算）
  mergeableState: string | null;
  headBranch: string;
  headSha: string;               // 行内评论默认 commit_id 的来源
  headRepo: string | null;       // full_name（fork PR 时与 base 不同）
  baseBranch: string;
  baseSha: string;
  baseRepo: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  closedAt: string | null;
  mergedAt: string | null;
  comments: number;              // 会话评论数
  reviewComments: number;        // 行内审查评论数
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
  status: string;                // added | removed | modified | renamed | copied | changed | unchanged
  additions: number;
  deletions: number;
  changes: number;
  sha: string | null;
  patch: string | null;          // GitHub 返回的 hunk 文本；二进制/过大时为 null
  patchTruncated: boolean;       // 服务端截断到 30000 字符时为 true
  blobUrl: string | null;        // 仅 https
  rawUrl: string | null;         // 仅 https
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
  state: string;                 // APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING ...
  body: string;
  commitId: string | null;
  submittedAt: string | null;
  htmlUrl: string;
}

export interface GitHubIssueComment {
  id: number;
  author: string;
  authorAvatarUrl: string | null;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string;
  authorAssociation: string | null;
}

export interface GitHubReviewComment {
  id: number | null;             // REST 数据库 id；回复接口用它作为 commentId
  nodeId: string | null;         // GraphQL node id（REST 的 node_id）
  author: string;
  authorAvatarUrl: string | null;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string | null;
  path: string | null;           // 文件路径（GitHub 的 path）
  line: number | null;           // 过时评论可能为 null
  originalLine: number | null;
  startLine: number | null;
  side: GitHubDiffSide | null;
  commitId: string | null;
  inReplyToId: number | null;    // 顶层评论为 null
  diffHunk: string | null;
}

export interface GitHubReviewThread {
  id: string | null;             // GraphQL 讨论串 node id；匿名 REST 回退为 null
  resolved: boolean | null;      // null = 匿名回退无法得知解决状态
  outdated: boolean;
  path: string | null;
  line: number | null;
  startLine: number | null;
  side: GitHubDiffSide | null;
  resolvedBy: string | null;
  commentsTotal: number;
  commentsTruncated: boolean;    // 单串只取前 100 条评论时为 true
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
  canResolve: boolean;           // 已登录且拿到 GraphQL thread id 时为 true
  resolvedStateAvailable: boolean;
  truncated: boolean;            // REST 回退超过 300 条评论时可能为 true
  note: string | null;           // 匿名回退时的说明文案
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

// 以下 Input 是前端函数载荷（不含仓库定位 path）；HTTP body 统一为 { path, ...input }。
export interface GitHubPendingReviewComment {
  filePath: string;              // 对应 GitHub 评论对象的 path
  line: number;
  side: GitHubDiffSide;
  body: string;
  startLine?: number;
  startSide?: GitHubDiffSide;
  commitId?: string;             // 可选；若给出必须等于审查顶层 commitId，否则 400 GITHUB_REVIEW_COMMIT_MISMATCH
}
export interface GitHubCreateReviewInput {
  event: GitHubReviewEvent;
  body?: string;
  commitId?: string;             // 40/64 位十六进制；行内评论时默认取 PR headSha
  comments?: GitHubPendingReviewComment[];
}
export interface GitHubCreateReviewResponse { ok: true; review: GitHubPullRequestReview; rateLimit: GitHubRateLimit | null; }
export interface GitHubCreateIssueCommentInput { body: string; }
export interface GitHubCreateIssueCommentResponse { ok: true; comment: GitHubIssueComment; rateLimit: GitHubRateLimit | null; }
export interface GitHubCreateReviewCommentInput {
  body: string;
  commitId?: string;             // 省略时取 PR headSha；最终发给 GitHub 的 payload 必带 commit_id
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
```

## 3. 读接口

| 方法与路径 | Query | 响应 | 说明 |
| --- | --- | --- | --- |
| `GET /api/github/pulls/:number` | `path` | `GitHubPullRequestDetailResponse` | 详情聚合：PR 详情 + 文件/提交/审查/会话评论各第 1 页 + 讨论串第 1 页 |
| `GET /api/github/pulls/:number/files` | `path`, `page`, `perPage` | `GitHubPullRequestFilesResponse` | 分页读取 PR 文件（含 patch） |
| `GET /api/github/pulls/:number/commits` | `path`, `page`, `perPage` | `GitHubPullRequestCommitsResponse` | 分页读取 PR 提交 |
| `GET /api/github/pulls/:number/reviews` | `path`, `page`, `perPage` | `GitHubPullRequestReviewsResponse` | 分页读取审查结论 |
| `GET /api/github/pulls/:number/comments` | `path`, `page`, `perPage` | `GitHubPullRequestCommentsResponse` | 分页读取会话评论（issue comments） |
| `GET /api/github/pulls/:number/threads` | `path`, `cursor`, `first` | `GitHubPullRequestThreadsResponse` | 讨论串；登录后走 GraphQL，可得到 `resolved` 与 thread id |

分页与上限：

- `number` 必须是正的十进制整数（1–2147483647），否则 400 `GITHUB_INVALID_PULL_REQUEST`。
- `page` 默认 1，整数 1–1000，否则 400 `GITHUB_INVALID_PAGE`；`perPage` 整数 1–100，否则 400 `GITHUB_INVALID_PER_PAGE`。
- 默认每页：files **20**、commits **20**、reviews **30**、comments **30**；详情聚合固定使用这些默认值取第 1 页。列表接口的「加载更多」用相同 `perPage` 请求下一页。
- `hasMore` 优先取 GitHub 响应头 `Link: <…>; rel="next"`，没有 Link 头时退化为 `items.length === perPage`。
- `threads`：`first` 默认 30，整数 1–100，否则 400 `GITHUB_INVALID_FIRST`；`cursor` 为上一页 `pageInfo.endCursor` 的不透明字符串（1–512 字符，仅允许 `[A-Za-z0-9_+/=-]`），否则 400 `GITHUB_INVALID_CURSOR`。每个讨论串最多取前 100 条评论，超出时 `commentsTruncated=true`、`commentsTotal` 仍为真实总数。
- 匿名讨论串（REST 回退）：最多读取 3 页 × 100 条审查评论（按 `created_at` 升序），按根评论分组、按最后活动时间倒序排列；`source='rest'`、`resolved=null`、`id=null`、`canResolve=false`、`resolvedStateAvailable=false`、`pageInfo={hasNextPage:false,endCursor:null}`、`totalCount=null`；超过 300 条时 `truncated=true` 并给出说明。`cursor` 在回退路径被忽略。
- 登录讨论串（GraphQL）：`source='graphql'`、`resolvedStateAvailable=true`、`canResolve=true`、`totalCount` 来自 `reviewThreads.totalCount`；`pageInfo` 直接映射 GraphQL 连接分页。
- 列表顺序沿用 GitHub 返回顺序，不做二次排序（匿名讨论串回退除外）。

### 3.1 详情聚合内部调用

一次 `resolveAuth()` 后并行请求（均带同一凭据策略）：

1. `GET /repos/{owner}/{repo}/pulls/{number}` → `pullRequest`
2. `GET /repos/{owner}/{repo}/pulls/{number}/files?per_page=20&page=1` → `files`
3. `GET /repos/{owner}/{repo}/pulls/{number}/commits?per_page=20&page=1` → `commits`
4. `GET /repos/{owner}/{repo}/pulls/{number}/reviews?per_page=30&page=1` → `reviews`
5. `GET /repos/{owner}/{repo}/issues/{number}/comments?per_page=30&page=1` → `comments`（GitHub 的 PR 会话评论即 issue comments；也可用 `/pulls/{number}/comments` 之外的 issue 端点，GitHub 两者等价，本实现固定用 `/issues/{number}/comments`）
6. 讨论串：有 GitHub 凭据时 `POST /graphql`（`PullRequestReviewThreads` 查询）；匿名时 `GET /repos/{owner}/{repo}/pulls/{number}/comments`（最多 3 页）

`rateLimit` 为全部子请求与 `/user` 校验结果中 `remaining` 最小者（与现有 `mergeRateLimit` 一致）。

### 3.2 匿名与登录的讨论串差异（明确限制）

- GitHub GraphQL API **必须**带凭据；匿名时无法取得 `isResolved` / thread node id。
- 读接口仍保证匿名可读：会话评论、审查、文件、提交、行内评论内容（通过 REST 回退分组）均可读；只是解决状态未知、不能执行解决/重开。
- 响应 `note` 在匿名回退时固定为：`当前为匿名读取：仅通过 REST 展示审查评论，无法获取讨论的已解决状态。连接 GitHub 账号后可查看解决状态并解决或重新打开讨论。`；其它情况为 `null`。

## 4. 写接口

所有写接口：本地 session token 中间件通过后进入路由；路由校验 `path`、调用 GitHub 服务；服务内部再次严格校验输入，**校验失败不发送任何 GitHub 请求**。

### 4.1 提交审查结论（评论 / 批准 / 请求修改，可批量行内评论）

`POST /api/github/pulls/:number/reviews`

```json
{
  "path": "C:/repo",
  "event": "APPROVE",
  "body": "LGTM",
  "commitId": "<可选 40/64 位十六进制>",
  "comments": [
    { "filePath": "src/app.ts", "line": 12, "side": "RIGHT", "body": "请补充测试", "startLine": 10, "startSide": "RIGHT" }
  ]
}
```

- `event` 只能是 `COMMENT` / `APPROVE` / `REQUEST_CHANGES`。
- `body` 可省略/空串的情况：`COMMENT` 且 `comments` 非空时允许空 body；其余情况（`APPROVE`、`REQUEST_CHANGES`、无行内评论的 `COMMENT`）必须具备非空 body（去首尾空白后）。`body` 最长 65536 字符。
- `comments` 最多 50 条。每条：`filePath`（1–4096 字符，安全相对路径，见 §4.6）、`line` 正整数（1–1000000）、`side` 为 `LEFT|RIGHT`、`body` 非空且 ≤65536；`startLine` 若给出须为 1–1000000 且 ≤ `line`，此时必须同时给出 `startSide`（`LEFT|RIGHT`）。
- `commitId` 若给出须为 40 或 64 位十六进制。`comments` 非空且未给 `commitId` 时，服务端先读 `GET /repos/{owner}/{repo}/pulls/{number}` 取 `head.sha` 作为 `commit_id`。
- 发给 GitHub 的 payload 中 `body` 仅在去空白后非空时出现（空审查说明不发送 `body` 字段）。
- 发给 GitHub 的 payload：
  ```json
  { "event": "APPROVE", "body": "LGTM", "commit_id": "<sha>", "comments": [{ "path": "src/app.ts", "line": 12, "side": "RIGHT", "body": "请补充测试", "start_line": 10, "start_side": "RIGHT" }] }
  ```
  - 顶层 `commit_id` 在 `comments` 非空时**必带**；每条 comment 不再单独发送 `commit_id`（GitHub 审查评论数组不接受该字段）。
  - 若请求中某条 comment 给了 `commitId` 且与顶层 `commitId` 不一致 → 400 `GITHUB_REVIEW_COMMIT_MISMATCH`，不发写请求。未给顶层 `commitId` 时先读取 PR head sha 再比较（可能已发生一次只读 GET，但不会发出写请求）。
  - 无 `comments` 时：给了 `commitId` 才发送 `commit_id`；`comments` 字段不发送。
- GitHub REST：`POST /repos/{owner}/{repo}/pulls/{number}/reviews`。
- 响应：`GitHubCreateReviewResponse`（`review` 由 GitHub 返回的 review 对象规范化；`state` 保留 GitHub 原值）。
- 错误：
  - 401 `GITHUB_AUTH_REQUIRED`（未连接 / 凭据失效，不发送 GitHub 请求）。
  - 403 `GITHUB_FORBIDDEN`，message 明确说明需要 `Pull requests` 写入权限（fine-grained）或 `repo` 范围（classic）。
  - 422：若 GitHub 错误文本表明行号/行不在 diff 中（如 `line must be part of the diff`、`pull_request_review_thread.line`、`line is not part of the diff`），映射为 **`GITHUB_REVIEW_LINE_INVALID`（422）**，message 固定包含「行内评论无法提交：所选代码行不在该提交的差异中（可能已过时）。请在刷新差异后重新选择行并提交，已填写的内容仍保留在输入框中。」；其它 422 保持 `GITHUB_VALIDATION`。
  - 404 `GITHUB_PULL_REQUEST_NOT_FOUND`。
  - 429 `GITHUB_RATE_LIMITED`（含重置时间提示）。

### 4.2 会话评论（PR 普通评论）

`POST /api/github/pulls/:number/comments` — body `{ path, body }`

- `body`：非空（去首尾空白后）字符串，≤65536；否则 400 `GITHUB_INVALID_COMMENT`，不发请求。
- GitHub REST：`POST /repos/{owner}/{repo}/issues/{number}/comments`，payload `{ body }`（保留原始换行与空白，仅校验非空）。
- 响应：`GitHubCreateIssueCommentResponse`；403/404/429 文案明确（404 → `GITHUB_PULL_REQUEST_NOT_FOUND`；403 说明需要 `Issues` 或 `Pull requests` 写入权限）。

### 4.3 行内评论（单独提交）

`POST /api/github/pulls/:number/review-comments` — body `{ path, body, commitId?, filePath, line, side, startLine?, startSide? }`

- 校验同 §4.1 单条 comment + `body`；`commitId` 省略时读 PR 详情取 `head.sha`。
- GitHub REST：`POST /repos/{owner}/{repo}/pulls/{number}/comments`，payload **必带** `commit_id`、`path`、`line`、`side`、`body`（可选 `start_line`/`start_side`），例如：
  ```json
  { "body": "请补充测试", "commit_id": "<40/64 hex>", "path": "src/app.ts", "line": 12, "side": "RIGHT" }
  ```
- 响应：`GitHubCreateReviewCommentResponse`；行失效 422 映射与 §4.1 相同（`GITHUB_REVIEW_LINE_INVALID`）。

### 4.4 回复行内评论

`POST /api/github/pulls/:number/review-comments/:commentId/replies` — body `{ path, body }`

- `commentId` 必须是正整数（1–9007199254740991），否则 400 `GITHUB_INVALID_COMMENT`；`body` 非空且 ≤65536。
- GitHub REST：`POST /repos/{owner}/{repo}/pulls/{number}/comments/{commentId}/replies`，payload `{ body }`；不发送 `commit_id`/`path`/`line`/`side`（GitHub 回复接口从父评论继承）。
- 响应：`GitHubCreateReviewCommentResponse`；父评论不存在/已删除 → 404 `GITHUB_COMMENT_NOT_FOUND`；403 说明需要 `Pull requests` 写入权限。

### 4.5 解决 / 重新打开讨论（仅 GraphQL）

`POST /api/github/pulls/:number/threads/:threadId/resolve` — body `{ path, resolved }`

- `threadId` 非空字符串，8–512 字符，仅允许 `[A-Za-z0-9_+/=-]`（GraphQL node id，例如 `PRRT_kwDO…`），否则 400 `GITHUB_INVALID_THREAD`；`resolved` 必须是布尔值，否则 400 `GITHUB_INVALID_THREAD`。
- 需要有效 GitHub 凭据（否则 401 `GITHUB_AUTH_REQUIRED`）。
- GitHub GraphQL：`POST /graphql`，`resolved=true` 使用 `resolveReviewThread(input:{threadId})`，`resolved=false` 使用 `unresolveReviewThread(input:{threadId})`；查询包含 `thread { id isResolved }` 与 `rateLimit { cost remaining resetAt limit }`，写成命名 mutation（`ResolveReviewThread` / `UnresolveReviewThread`）并传入 variables，禁止字符串拼接。
- 响应：`GitHubResolveThreadResponse`（`threadId` 为请求的 id，`isResolved` 取 GitHub 返回值；若响应缺少 thread/id 则为 502 `GITHUB_BAD_RESPONSE`）。
- GraphQL 错误映射：`NOT_FOUND` → 404 `GITHUB_THREAD_NOT_FOUND`（message：找不到要处理的讨论串，可能已被删除或当前凭据无权访问。请刷新后重试。）；`FORBIDDEN` → 403 `GITHUB_FORBIDDEN`（说明需要 `Pull requests` 写入权限）；`RATE_LIMITED` → 429 `GITHUB_RATE_LIMITED`；其它 GraphQL errors → 422 `GITHUB_VALIDATION`；HTTP 401 → 401 `GITHUB_AUTH_INVALID`。

### 4.6 输入校验细则（服务端）

- `filePath`：去首尾空白后 1–4096 字符；不得以 `/` 开头或结尾、不得包含 `\`、NUL/控制字符、`:`（盘符）；按 `/` 分段后不得存在空段、`.`、`..`；否则 400（审查/行内评论用 `GITHUB_INVALID_REVIEW`，其它用对应错误码）。
- 所有字符串长度按 JS 字符串长度计算（与现有 createPullRequest 一致）。
- 校验顺序：先校验 PR 编号、分页参数与写接口输入字段（格式非法 → 400，且不读取 GitHub 凭据、不发任何 GitHub 请求）；再解析 GitHub 远程与有效凭据（未连接或失效 → 401 `GITHUB_AUTH_REQUIRED`）；再按需读取 PR head SHA；最后发送唯一的写请求。即：匿名且输入合法 → 401；匿名且输入非法 → 400。
- 未预期异常仍走现有统一 500 `INTERNAL_ERROR`，不泄漏堆栈。

## 5. 错误码汇总（新增）

| code | status | 触发 |
| --- | --- | --- |
| `GITHUB_INVALID_PULL_REQUEST` | 400 | PR 编号非法 |
| `GITHUB_INVALID_PAGE` / `GITHUB_INVALID_PER_PAGE` / `GITHUB_INVALID_FIRST` / `GITHUB_INVALID_CURSOR` | 400 | 分页参数非法 |
| `GITHUB_INVALID_REVIEW` | 400 | 审查/批量行内评论输入非法 |
| `GITHUB_INVALID_COMMENT` | 400 | 评论/回复输入或 commentId 非法 |
| `GITHUB_INVALID_THREAD` | 400 | threadId 或 resolved 非法 |
| `GITHUB_REVIEW_COMMIT_MISMATCH` | 400 | 单条行内评论 commitId 与审查顶层不一致 |
| `GITHUB_REVIEW_LINE_INVALID` | 422 | GitHub 判定行号不在 diff 中（行失效） |
| `GITHUB_PULL_REQUEST_NOT_FOUND` | 404 | PR 不存在/无权限/已删除 |
| `GITHUB_COMMENT_NOT_FOUND` | 404 | 回复的父评论不存在 |
| `GITHUB_THREAD_NOT_FOUND` | 404 | GraphQL 讨论串不存在 |

复用现有：`SESSION_TOKEN_INVALID`(403)、`GITHUB_AUTH_REQUIRED`(401)、`GITHUB_AUTH_INVALID`(401)、`GITHUB_FORBIDDEN`(403)、`GITHUB_VALIDATION`(422)、`GITHUB_RATE_LIMITED`(429)、`GITHUB_REMOTE_NOT_FOUND`、`GITHUB_BAD_RESPONSE`(502)、`GITHUB_TIMEOUT`(504)、`GITHUB_UNREACHABLE`(502)、`GITHUB_API_UNAVAILABLE`(502)、`PATH_REQUIRED`。

限流：REST 继续用 `createApiError`（403/429 且 `x-ratelimit-remaining: 0` 或消息含 rate limit/secondary rate 时 → 429 `GITHUB_RATE_LIMITED`，带重置时间）；GraphQL 同时读响应头与 `data.rateLimit`，`errors[].type === 'RATE_LIMITED'` 亦 → 429 `GITHUB_RATE_LIMITED`。所有读/写响应都带 `rateLimit`（可能为 null）。

## 6. 前端契约与 UI 行为

- `src/api.ts` 新增 `gitApi` 方法（均经现有 `request`，写请求自动带 `X-Gitrail-Token`）：
  - `githubPullRequest(path, number)` → `GitHubPullRequestDetailResponse`
  - `githubPullRequestFiles(path, number, page?, perPage?)`、`githubPullRequestCommits(...)`、`githubPullRequestReviews(...)`、`githubPullRequestComments(...)`
  - `githubPullRequestThreads(path, number, cursor?, first?)`
  - `createGitHubReview(path, number, input)`、`createGitHubPullRequestComment(path, number, body)`、`createGitHubReviewComment(path, number, input)`、`replyGitHubReviewComment(path, number, commentId, body)`、`resolveGitHubReviewThread(path, number, threadId, resolved)`
- GitHub 页：开放 PR 列表每行新增「查看详情」按钮（保留原外链标题），进入内联的 `PullRequestDetail` 面板（返回按钮回到概览）。不新增 `PageId`，不改路由。
- 详情面板：
  - 头部：标题、`#number`、作者、`head → base`、状态/草稿/合并标记、`+additions −deletions`、`changedFiles`、`commits`、评论数、GitHub 外链、返回按钮。
  - 标签页：`概览`（PR 描述、审查结论列表与审查表单、会话评论列表与评论输入框）、`文件`（逐文件 diff + 行内评论按钮 + 行内评论输入框 + 该文件已有讨论摘要 + 加载更多）、`提交`（提交列表 + 加载更多）、`讨论`（讨论串、回复输入框、解决/重开按钮 + 加载更多）。
  - 匿名：所有读内容可见；写控件禁用并显示需要连接 GitHub 的说明；讨论串显示 `note`。
  - 写操作失败（401/403/404/422/429/网络）：错误显示在对应表单的 `role="alert"` 区域，**不重置输入内容、不关闭行内评论框/表单**；成功后 toast 并重新拉取详情聚合。
  - 行内评论：在 `文件` 标签的 diff 行上点击「评论」，根据 `parsePatch(file.patch)` 的行号定位：新增/上下文行 `side='RIGHT', line=newNo`；删除行 `side='LEFT', line=oldNo`；提交时携带 `commitId=pullRequest.headSha`、`filePath=file.filename`、`line`、`side`、`body`。无 patch（二进制/被省略/被截断到无行）时不提供行评论入口。
  - 行号失效（`GITHUB_REVIEW_LINE_INVALID`）：输入框保留文本并显示服务端明确文案，用户可刷新详情后重选行。
  - 分页：各列表底部「加载更多」按当前 `perPage` 请求下一页并追加；讨论串用 `pageInfo.endCursor` 作为 `cursor`。

## 7. 测试与验收映射

- 后端服务单测（临时本地仓库 + mock fetch，不触网）：`scripts/test-github-pr-review.mjs`
  - 匿名详情聚合与 6 类子资源规范化、分页、REST 讨论串回退分组；
  - 登录后的 GraphQL 讨论串读取、分页 cursor、解决状态；
  - 审查/评论/行内评论/回复/解决讨论的 payload 精确断言（含 `commit_id`、`path`、`line`、`side`）；
  - 未登录写 → 401 且零 GitHub 请求；403/404/422（行失效）/429 的错误码与文案；输入校验零请求；令牌不出现在响应/错误中；
  - 分页参数边界、Link 头 `hasMore`、GraphQL 限流。
- 路由级认证回归：`scripts/test-github-pr-routes.mjs`（临时隔离服务 + 临时仓库）：新写接口缺少/错误 `X-Gitrail-Token` → 403 `SESSION_TOKEN_INVALID`；带令牌但匿名 → 401 `GITHUB_AUTH_REQUIRED`。
- UI 回归（happy-dom，mock `/api/github/*`）：`scripts/ui-dom-github-pr.mjs`：匿名读详情、切换标签、查看 diff/提交/讨论；连接后发表评论、提交审查、行内评论（含行失效保留输入并重试）、回复、解决/重开、加载更多；写请求带 `X-Gitrail-Token`；已有创建 PR 与概览流程（`ui-dom-github.mjs`）保持通过。
- 必跑：`npx tsc --noEmit`、`npm run build`、`node scripts/check-css.mjs`、上述专项测试、`node scripts/test-github.mjs`、`node scripts/ui-dom-github.mjs`。

## 8. 明确不在 G1 范围

- PR 合并、关闭、标记可审阅、修改标题/描述/标签/指派（G2 及后续）；
- Issue 的创建/回复/编辑/关闭（G3）；
- Checks / 状态检查 / Actions 日志（G4）；
- 审查评论的编辑/删除、单条评论表情反应、审查者请求、草稿审查的内联评论批量提交（G1 采用「批量行内评论随审查一起提交」或「单独即时行内评论」两种服务端能力；UI 采用单独即时行内评论 + 独立审查表单）；
- 行内评论的多行选区 UI（服务端与类型已支持 `startLine/startSide`，UI 只从单行发起）；
- GitHub Enterprise Server、实时刷新讨论（需手动刷新/重新打开详情）。

## 9. 实现与验证记录（交付给 I1）

### 9.1 新增/修改文件

- 新增 `src/components/PullRequestDetail.tsx`：PR 详情内联面板（概览 / 文件 / 提交 / 讨论四个标签页、审查与会话评论表单、diff 行内评论、回复、解决/重开、分页加载更多）。
- 新增 `scripts/test-github-pr-review.mjs`（mock fetch 服务层单测，584 checks）、`scripts/test-github-pr-routes.mjs`（路由级 session token 与匿名写回归，70 checks）、`scripts/ui-dom-github-pr.mjs`（happy-dom UI 流程，103 checks）。
- 修改 `server/github.mjs`：PR 详情聚合、文件/提交/审查/会话评论分页读取、REST 讨论串回退分组、GraphQL `PullRequestReviewThreads` 查询与 `ResolveReviewThread`/`UnresolveReviewThread` mutation、写操作输入校验与错误映射、`apiRequest` 透传 `Link` 头与 `mapValidationCode`、GraphQL 限流解析。
- 修改 `server/index.mjs`：注册 6 个读路由与 5 个写路由（见 §3、§4）；写路由自动经过现有 `/api` session-token 中间件，无需新中间件。
- 修改 `src/types.ts`：追加 §2 全部类型（不改动既有类型）。
- 修改 `src/api.ts`：追加 11 个 `gitApi` 方法（6 读 + 5 写），全部复用 `request`/`post`，写请求自动携带 `X-Gitrail-Token`。
- 修改 `src/pages/GitHubPage.tsx`：`PullRequestList` 每行新增「查看详情」按钮；页面新增 `selectedPull` 状态，选中后以 `PullRequestDetail` 替换概览的发布/推送/列表区域（仓库卡片与账号卡片保留），返回即恢复；切换仓库自动关闭详情。不改动创建 PR、Release、OAuth、推送逻辑。
- 修改 `src/styles/github.css`：追加 `github-pr-*` 样式与窄屏规则。
- 修改 `package.json`：新增 `test:github:pr`、`test:ui:github:pr`，并把它们追加到 `test` / `test:ui:all` 链路。
- 修改 `README.md`：补充 PR 详情/审阅/讨论能力与 API 端点说明。
- 契约文档：`docs/w2-github-pr-contract.md`（本文件，先于实现提交）。

### 9.2 实际验证

- `node scripts/test-github-pr-review.mjs` → `GITHUB PR REVIEW CHECKS PASSED: 584`
- `node scripts/test-github-pr-routes.mjs` → `GITHUB PR ROUTE CHECKS PASSED: 70`
- `node scripts/ui-dom-github-pr.mjs`（隔离端口 4397，临时服务已停止）→ `GITHUB_PR_UI_FLOW_OK checks=103 bundleCalls=8 writes=8`
- `node scripts/test-github.mjs` → `GITHUB CHECKS PASSED: 406`（既有 GitHub 后端回归）
- `node scripts/ui-dom-github.mjs`（隔离端口 4398，临时服务已停止）→ `GITHUB_UI_FLOW_OK checks=129 overviewCalls=16`（既有 GitHub UI 回归）
- `npx tsc --noEmit`、`npm run build`、`node scripts/check-css.mjs` → 通过。

### 9.3 给 I1 的集成注意

- 共享文件改动均为追加型：`server/index.mjs` 的 GitHub 路由块、`src/types.ts` 末尾、`src/api.ts` 的 import 与 `gitApi` 末尾、`GitHubPage.tsx` 中 `PullRequestList`/`selectedPull`/条件渲染三处、`src/styles/github.css` 末尾。合并 G2/G3/G4 时保留各流的新增路由与按钮字段即可。
- `package.json` 的 `test` 与 `test:ui:all` 链路是共享位置，与其他流的测试追加可能冲突，按两边都保留处理。
- `scripts/ui-dom-github-pr.mjs` 在 worktree 没有 `demo-repo` 时会回退到仓库根作为只读仓库路径（不写仓库）；运行需要已构建 `dist` 与一个隔离端口服务，`UI_TEST_BASE` 指向该服务。不要使用用户正在运行的 4173 服务做写测试；可用临时 `GITRAIL_DATA_DIR` 与独立端口。
- 行内评论 UI 采用「单独即时评论」(`POST /review-comments`)，审查表单只提交审查结论；批量行内评论随审查提交由服务端 `POST /reviews` 的 `comments` 支持（测试已覆盖），UI 暂未使用该批量入口。
- 匿名讨论串通过 REST 分组：单串解决状态为 `null`、thread id 为 `null`、无游标分页、最多 300 条评论；登录后 GraphQL 提供 `resolved`、thread id 与游标分页，单串评论最多前 100 条（`commentsTruncated`/`commentsTotal` 暴露）。
- 审查评论/会话评论/解决讨论的写请求永不重试；前端仅对本地 session token 失效做一次自动刷新重试（由现有 `request` 处理）。GitHub 写失败时输入保留在组件本地状态。
