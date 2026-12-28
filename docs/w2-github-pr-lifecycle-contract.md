# W2 G2 · GitHub PR 生命周期接口契约（新增）

> 依赖：`docs/w2-github-pr-contract.md`（G1 冻结契约）。本文档只描述 G2 增量，全部为向后兼容的追加；不修改 G1 已有字段与端点语义。
> 范围：开放/已关闭/已合并 Pull Request 的合并（merge / squash / rebase）、关闭/重开、草稿/就绪切换、合并后删除源分支确认流程，以及合并就绪状态读取。
> 不在范围：auto-merge、管理员绕过分支保护、Checks/状态检查明细（G4）、Issue 写操作（G3）。

## 1. 通用约定

- 复用 G1 §1：同源 `/api`、JSON、`path` 在 GET 走 query / POST 在 body 顶层、成功 `{ ok: true, ... }`、失败 `{ error, code, detail }`。
- 所有新增写接口仍是 `POST /api/github/pulls/:number/...`；现有 `server/index.mjs` 的 `/api` session-token 中间件在读取/解析请求体前校验 `X-Gitrail-Token`（或 `Authorization: Bearer`），缺失/错误返回 403 `SESSION_TOKEN_INVALID`。
- 前端写请求全部走 `gitApi` 的 `post`，自动携带 `X-Gitrail-Token`；GitHub 写请求由服务端使用 `Authorization: Bearer …` 发送到 `api.github.com`，令牌不出现在 URL、响应、错误、日志中。
- 服务端写接口校验顺序：先校验 PR 编号与输入字段（非法 → 400，且不读取 GitHub 凭据、不发送任何 GitHub 请求）→ 解析远程与有效凭据（未连接/失效 → 401 `GITHUB_AUTH_REQUIRED`）→ 按需读取 PR → 发送唯一写请求。
- 所有写接口不重试；返回非 2xx 时前端不做乐观更新，保留确认区域与错误提示。

## 2. 类型契约（与 `src/types.ts` 一致）

```ts
export type GitHubMergeMethod = 'merge' | 'squash' | 'rebase';

export interface GitHubPullRequestMergeReadiness {
  number: number;
  state: string;                 // GitHub 原值：open | closed
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;     // REST mergeable；null 表示 GitHub 仍在计算
  mergeableState: string | null; // REST mergeable_state（clean/dirty/blocked/behind/unstable/draft/...）
  mergeStateStatus: string | null; // GraphQL mergeStateStatus（CLEAN/BLOCKED/...）；匿名读取为 null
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
  checks: null;                  // 预留给 G4 Checks；G2 固定返回 null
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
  changed: boolean;              // false 表示请求目标状态与 GitHub 当前状态一致，未发送 mutation
  rateLimit: GitHubRateLimit | null;
}

export interface GitHubDeletePullRequestHeadBranchResponse {
  ok: true;
  branch: string;
  deleted: true;
  rateLimit: GitHubRateLimit | null;
}
```

## 3. 合并就绪读取（与 G4 Checks 共享边界）

### 3.1 端点

`GET /api/github/pulls/:number/merge-readiness?path=...` → `GitHubPullRequestMergeReadinessResponse`

- 匿名可读：服务端只调用 REST `GET /repos/{owner}/{repo}/pulls/{number}`，`mergeStateStatus` 为 `null`，`checks` 为 `null`；REST 的 `mergeable`、`mergeable_state` 会规范化返回。
- 有效 GitHub 凭据时：在 REST 读取（取 `mergeable` / `mergeable_state` 与 `node_id`）后，再调用 GraphQL `PullRequestMergeReadiness` 查询取 `mergeStateStatus`（以及 `id` 回退），两者 `rateLimit` 取较小剩余值。
- 只读，不发送任何写请求；`number` 校验沿用 `GITHUB_INVALID_PULL_REQUEST`，不存在/无权限沿用 `GITHUB_PULL_REQUEST_NOT_FOUND`。
- `readiness` 始终由 `server/github.mjs` 内的共享读取函数 `readPullRequestMergeability(authContext, remote, number)` 生成（同时返回 `nodeId`、规范化 `pullRequest` 与合并后的 `rateLimit`）。

### 3.2 与 G4 Checks 的共享约定

- G4 Checks 的读取端点/服务方法必须复用 `readPullRequestMergeability(...)` 或服务方法 `getPullRequestMergeReadiness(repo, number)` 获取 `readiness`，不要另起一套 REST/GraphQL 合并状态读取逻辑；G4 只需追加自己的 Checks 查询并在响应中填充 `checks`（G2 固定为 `null` 的预留字段）。
- 合并 UI 与合并动作以 `readiness.mergeable`、`readiness.mergeStateStatus`、`readiness.draft`、`readiness.state`、`readiness.merged` 作为展示与客户端前置禁用依据；最终是否可合并仍以 GitHub 合并端点响应为准。
- G2 不查询或展示 Checks/状态检查明细；分支保护/必需检查导致 `mergeStateStatus='BLOCKED'` 或合并端点 403/405 时，只显示可读错误并保持现状，不实现绕过。

## 4. 写接口

### 4.1 合并 Pull Request

`POST /api/github/pulls/:number/merge`

```json
{ "path": "C:/repo", "method": "squash", "sha": "0123456789abcdef0123456789abcdef01234567" }
```

- `method` 必须是 `merge` / `squash` / `rebase`；`sha` 必须是 40 或 64 位十六进制（合并前当前 head SHA，避免合并到已变化的分支）。否则 400 `GITHUB_INVALID_MERGE`，不发任何 GitHub 请求。
- 需要有效 GitHub 凭据（否则 401 `GITHUB_AUTH_REQUIRED`，不发请求）。
- GitHub REST：`PUT /repos/{owner}/{repo}/pulls/{number}/merge`，payload 精确为 `{ sha, merge_method }`；不发送 `auto_merge`、`admin`、`delete_branch` 等字段，不支持 auto-merge 或管理员绕过。
- 成功（GitHub 200 且 `merged === true` 且有 `sha`）：返回 `GitHubMergePullRequestResponse`；否则 502 `GITHUB_BAD_RESPONSE`。
- 错误映射：
  - 405 → `GITHUB_MERGE_BLOCKED`（405），说明当前不可合并（冲突、草稿、必需审查/状态检查、分支保护或合并方式限制）。
  - 409 → `GITHUB_MERGE_CONFLICT`（409），说明 PR/目标分支已变化或存在冲突，需要刷新后重试。
  - 403 且 GitHub 文本命中分支保护/必需审查/检查/合并方式设置 → `GITHUB_BRANCH_PROTECTION`（403）；其它 403 → `GITHUB_FORBIDDEN`（403，说明需要 `Pull requests` 写入权限）。
  - 422 → `GITHUB_MERGE_BLOCKED`（422），说明 GitHub 拒绝合并（可能源分支更新或提交不满足条件）。
  - 429 → `GITHUB_RATE_LIMITED`；404 → `GITHUB_PULL_REQUEST_NOT_FOUND`；401 → `GITHUB_AUTH_INVALID`。
- 前端任何失败（405/409/422/403 分支保护/429/网络）都不更新 PR 状态、不调用刷新伪装成功；保留合并确认框与错误 `role="alert"`，允许用户刷新状态后重试。

### 4.2 关闭 / 重新打开 Pull Request

`POST /api/github/pulls/:number/state` — body `{ path, state }`

- `state` 必须是 `open` 或 `closed`（严格字符串），否则 400 `GITHUB_INVALID_PULL_STATE`，不发请求。
- 需要有效 GitHub 凭据。GitHub REST：`PATCH /repos/{owner}/{repo}/pulls/{number}`，payload `{ state }`。
- 成功返回 `GitHubSetPullRequestStateResponse`（`pullRequest` 由 GitHub 响应规范化，`state` 必须与请求一致，否则 502 `GITHUB_BAD_RESPONSE`）。
- 错误：422 中已合并 PR 不能重开/状态冲突 → 409 `GITHUB_PULL_STATE_CONFLICT`；其它 422 → `GITHUB_VALIDATION`；403 → `GITHUB_FORBIDDEN`（说明需要 `Pull requests` 写入权限）；404 → `GITHUB_PULL_REQUEST_NOT_FOUND`；429 → `GITHUB_RATE_LIMITED`。
- UI：关闭与重新打开均先在行内确认区确认；失败保留确认区与错误，不乐观更新；成功后刷新详情与列表。

### 4.3 草稿 / 就绪切换

`POST /api/github/pulls/:number/draft` — body `{ path, draft }`

- `draft` 必须是布尔值，否则 400 `GITHUB_INVALID_PULL_STATE`，不发请求。
- 需要有效 GitHub 凭据。服务端先读取 PR（REST）取得 `node_id`、`state`、`draft`、`merged`；只有开放的未合并 PR 可以切换：
  - 已合并或非 `open` → 409 `GITHUB_PULL_STATE_CONFLICT`，不发 GraphQL mutation。
  - 目标状态与当前一致 → 返回 `{ changed: false }`，不发 mutation。
- GitHub GraphQL（命名 mutation + variables，禁止字符串拼接）：
  - `draft=true`：`mutation ConvertPullRequestToDraft($pullRequestId: ID!) { convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) { pullRequest { id isDraft } } rateLimit { cost remaining resetAt limit } }`
  - `draft=false`：`mutation MarkPullRequestReadyForReview($pullRequestId: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) { pullRequest { id isDraft } } rateLimit { cost remaining resetAt limit } }`
- 响应缺少 `pullRequest`、`isDraft` 非布尔或与请求目标不一致 → 502 `GITHUB_BAD_RESPONSE`。
- 错误：GraphQL `NOT_FOUND` → 404 `GITHUB_PULL_REQUEST_NOT_FOUND`；`FORBIDDEN` → 403 `GITHUB_FORBIDDEN`（说明需要 `Pull requests` 写入权限）；`RATE_LIMITED` → 429；其它 → 422 `GITHUB_VALIDATION`。
- UI：草稿显示「标记为就绪」，非草稿显示「转换为草稿」；失败保留原状态与错误提示，成功刷新详情与列表。

### 4.4 合并后删除源分支（独立确认、独立请求）

`POST /api/github/pulls/:number/delete-head-branch` — body `{ path }`

- 输入只有仓库定位 `path` 与 PR 编号；被删除的分支名由服务端从 GitHub PR 读取，前端不能指定任意分支。
- 需要有效 GitHub 凭据；先读取 PR 并严格校验：
  - 未合并 → 409 `GITHUB_PULL_REQUEST_NOT_MERGED`，不发 DELETE。
  - 来自 fork（`headRepo` 与 `baseRepo` 不同）、`headRepo/baseRepo` 缺失、`headBranch` 为空或等于 `baseBranch` → 409 `GITHUB_HEAD_BRANCH_NOT_DELETABLE`，不发 DELETE。
- GitHub REST：`DELETE /repos/{owner}/{repo}/git/refs/heads/{headBranch}`；分支名按 `/` 分段后逐段 `encodeURIComponent`，仅通过参数化路径发送；成功接受 204 空响应。
- 成功返回 `GitHubDeletePullRequestHeadBranchResponse`。
- 错误：403 → `GITHUB_FORBIDDEN`（需要 Contents 或 Pull requests 写入权限，受保护分支不可删除）；422 → `GITHUB_HEAD_BRANCH_DELETE_FAILED`（422，说明合并已完成、无需再次合并，只需刷新详情或到 GitHub 手动清理）；404 → `GITHUB_HEAD_BRANCH_DELETE_FAILED`（404）。
- UI/流程：合并成功后始终先显示「是否删除源分支？」；用户点击「删除源分支…」再进入第二次确认（确认删除源分支）后才发 DELETE；删除失败保留错误与确认区，只重试 DELETE，绝不重新调用合并；「暂不删除」不发送 DELETE。fork PR 不显示删除按钮并说明原因。

## 5. 错误码汇总（G2 新增）

| code | status | 触发 |
| --- | --- | --- |
| `GITHUB_INVALID_MERGE` | 400 | 合并方式或 `sha` 非法 |
| `GITHUB_INVALID_PULL_STATE` | 400 | `state` 或 `draft` 字段非法 |
| `GITHUB_MERGE_BLOCKED` | 405 / 422 | GitHub 405 或 422 拒绝合并 |
| `GITHUB_MERGE_CONFLICT` | 409 | GitHub 409（状态/分支变化或冲突） |
| `GITHUB_BRANCH_PROTECTION` | 403 | 分支保护/必需审查/检查/合并方式设置阻止合并 |
| `GITHUB_PULL_STATE_CONFLICT` | 409 / 422 | 已合并或非开放 PR 不允许状态/草稿切换 |
| `GITHUB_PULL_REQUEST_NOT_MERGED` | 409 | 未合并时请求删除源分支 |
| `GITHUB_HEAD_BRANCH_NOT_DELETABLE` | 409 | fork/缺失仓库信息/源分支等于目标分支，不允许清理 |
| `GITHUB_HEAD_BRANCH_DELETE_FAILED` | 404 / 422 | GitHub 删除源分支失败 |

复用 G1：`GITHUB_INVALID_PULL_REQUEST`(400)、`GITHUB_AUTH_REQUIRED`(401)、`GITHUB_AUTH_INVALID`(401)、`GITHUB_FORBIDDEN`(403)、`GITHUB_VALIDATION`(422)、`GITHUB_RATE_LIMITED`(429)、`GITHUB_PULL_REQUEST_NOT_FOUND`(404)、`GITHUB_BAD_RESPONSE`(502)、`GITHUB_TIMEOUT`(504)、`GITHUB_UNREACHABLE`(502)、`GITHUB_API_UNAVAILABLE`(502)、`GITHUB_REMOTE_NOT_FOUND`、`PATH_REQUIRED`。

## 6. 前端 API 客户端方法（`src/api.ts`）

- `githubPullRequestMergeReadiness(path, number)` → `GitHubPullRequestMergeReadinessResponse`（GET）
- `mergeGitHubPullRequest(path, number, input)` → `GitHubMergePullRequestResponse`（POST）
- `setGitHubPullRequestState(path, number, state)` → `GitHubSetPullRequestStateResponse`（POST）
- `setGitHubPullRequestDraft(path, number, draft)` → `GitHubSetPullRequestDraftResponse`（POST）
- `deleteGitHubPullRequestHeadBranch(path, number)` → `GitHubDeletePullRequestHeadBranchResponse`（POST）

全部复用现有 `request` / `post`，写请求自动带本地 `X-Gitrail-Token`。

## 7. UI 行为与验收

- 详情头部下方、G1 标签页之前新增独立的「合并与生命周期」面板（新组件 `src/components/PullRequestLifecycle.tsx`），保留 G1 的 `selectedPull`/详情容器与全部 G1 标签页、G3 IssueBoard 路由不变。
- 面板先展示合并就绪状态：可合并性（`mergeable`）、`mergeStateStatus`、`mergeable_state` 与 `headBranch → baseBranch` 目标分支；读取中/读取失败有明确状态与重试，不显示为可合并。
- 合并前必须打开确认区：明确显示源分支、目标分支、所选合并方式（merge/squash/rebase，单选并带说明），确认按钮文案包含目标分支（「确认合并到 <baseBranch>」）；发送的 payload 为 `{ path, method, sha }`。
- 草稿 PR 禁用合并并说明先标记为就绪；已关闭未合并 PR 可重新打开、合并禁用；已合并 PR 不再显示合并/关闭/草稿操作，只显示清理流程与合并结果。
- 失败（405/409/422/403 分支保护/429/网络）：错误显示在对应 `role="alert"`，不更新合并/关闭/草稿状态，不刷新为成功，保留确认区/输入；成功后 toast，刷新详情聚合与合并就绪，并通过 `onChanged` 通知 GitHubPage 刷新概览列表。
- 合并成功后才出现清理分支提示；删除分支单独二次确认；删除失败只影响清理区域，合并结果保持已合并，不会再次调用合并。
- 匿名：合并就绪 REST 状态可读，`mergeStateStatus` 提示需连接 GitHub；所有生命周期写按钮禁用并说明需连接/凭据失效需重连。

## 8. 测试与验证记录

- `node scripts/test-github-pr-lifecycle.mjs` → `GITHUB PR LIFECYCLE CHECKS PASSED: 300`（mock fetch 服务层：共享合并就绪读取、merge/squash/rebase 精确 payload、关闭/重开 PATCH、草稿/就绪 GraphQL mutation 与状态守卫、分支清理校验/编码/失败隔离、405/409/403 分支保护/422/429 错误映射与零重试）。
- `node scripts/test-github-pr-lifecycle-routes.mjs` → `GITHUB PR LIFECYCLE ROUTE CHECKS PASSED: 83`（临时隔离服务与独立 `GITRAIL_DATA_DIR`，测后已停止并清理：新写路由缺少/错误 session token → 403；带令牌匿名 → 401；输入非法 → 400 且不触网；不泄露会话令牌/绝对路径）。
- `node scripts/ui-dom-github-pr-lifecycle.mjs` → `GITHUB_PR_LIFECYCLE_UI_FLOW_OK checks=83 bundleCalls=8 readinessCalls=8 mergeCalls=4 deleteCalls=2`（happy-dom mock fetch；脚本自启独立端口临时服务与临时数据目录，测后停止并清理）。
- 回归：
  - `node scripts/test-github-pr-review.mjs` → `GITHUB PR REVIEW CHECKS PASSED: 584`
  - `node scripts/test-github-pr-routes.mjs` → `GITHUB PR ROUTE CHECKS PASSED: 70`
  - `node scripts/test-github.mjs` → `GITHUB CHECKS PASSED: 406`
  - `node scripts/test-backend.mjs` → `BACK-END CHECKS PASSED: 197`
  - `node scripts/ui-dom-github-pr.mjs`（隔离端口 4511，临时数据目录）→ `GITHUB_PR_UI_FLOW_OK checks=103 bundleCalls=8 writes=8`
  - `node scripts/ui-dom-github.mjs`（隔离端口 4513，临时 demo 仓库与数据目录）→ `GITHUB_UI_FLOW_OK checks=129 overviewCalls=16`
  - `node scripts/ui-dom-issues.mjs`（隔离端口 4514，临时数据目录）→ `GITHUB ISSUES UI FLOW OK checks=113 listCalls=13 updates=6`
- `npx tsc --noEmit`、`npm run build`、`node scripts/check-css.mjs`（github.css OK 470）→ 通过。
- 所有临时服务使用独立端口与独立 `GITRAIL_DATA_DIR`，已停止并清理；未使用 4173。

## 9. 给 I1 的集成点

- `server/github.mjs`：新增合并就绪查询常量、`mapMergeError` / `mapPullStateError`、`encodeBranchRef`；`createApiError` 新增可选 `mapError` 覆写点；`apiRequest` 新增 204/空响应成功与透传 `mapError`；新增 `fetchPullRaw`、共享 `readPullRequestMergeability`、服务方法 `getPullRequestMergeReadiness` / `mergePullRequest` / `setPullRequestState` / `setPullRequestDraft` / `deletePullRequestHeadBranch` 并加入 return 对象。G4 Checks 服务应复用 `readPullRequestMergeability(authContext, remote, number)` 或 `getPullRequestMergeReadiness(repo, number)` 获取 readiness，响应中填充本契约预留的 `checks` 槽位（G2 固定 `null`）。
- `server/index.mjs`：在 G1 PR 读/写路由块之后追加 `GET /api/github/pulls/:number/merge-readiness` 与 4 个 `POST /api/github/pulls/:number/merge|state|draft|delete-head-branch` 路由，均沿用现有 `/api` session-token 中间件与 `wrap`。
- `src/types.ts`：在 G1 PR 类型块（`GitHubResolveThreadResponse` 之后）追加 G2 类型；`src/api.ts` 在 G1 PR 方法之后追加 5 个 `gitApi` 方法（全部沿用 `get/post`）。
- `src/components/PullRequestLifecycle.tsx`（新增）：独立生命周期面板与确认流程；`src/components/PullRequestDetail.tsx` 仅新增 readiness 状态/effect、在 hero 与 tabs 之间渲染面板、增加可选 `onChanged` prop；`src/pages/GitHubPage.tsx` 只在 `PullRequestDetail` 上传入 `onChanged={reload}`，保留 `selectedPull`/G1 详情容器与 G3 `IssueBoard` 不变。
- `src/styles/github.css`：仅在文件末尾追加 `github-pr-lifecycle*` / `github-pr-readiness*` / `github-pr-merge-*` / `github-pr-confirm*` / `github-pr-cleanup*` 样式与窄屏规则；未复用 `.github-pr-callout` / `.github-pr-section`，避免与 G1 测试选择器冲突。
- `package.json`：`test` 与 `test:ui:all` 链上追加 G2 测试；新增 `test:github:pr:lifecycle` 与 `test:ui:github:pr:lifecycle`。与 G4 合并时保留两边脚本。
- G4 UI 对齐：G4 计划在概览顶部渲染 `MergeReadinessCard`；G2 的 `.github-pr-lifecycle` 已包含 readiness 状态与全部生命周期动作，建议概览只保留一处 readiness 展示（G4 Checks tab/面板独立即可），或在 I1 合并时由 G4 的 `evaluateMergeReadiness` 复用 G2 `readiness` 字段并移除重复展示；G2 动作仍由 `PullRequestLifecycle` 持有。`PullRequestLifecycle` 已提供可选 `hideReadinessSummary`（默认 false），I1 在采用 G4 概览就绪卡片时可在 `PullRequestDetail` 传入 `hideReadinessSummary` 隐藏 G2 状态行避免重复。
- 测试文件：新增 `scripts/test-github-pr-lifecycle.mjs`、`scripts/test-github-pr-lifecycle-routes.mjs`、`scripts/ui-dom-github-pr-lifecycle.mjs`；未修改 G1/G3 测试文件。
