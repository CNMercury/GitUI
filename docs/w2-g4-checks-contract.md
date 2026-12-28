# W2 G4 · Checks、提交状态与合并就绪（只读 contract 与集成说明）

> 分支：`w2/g4-checks`；基线：`w2/integration` @ `9f857f7`；隔离工作树：`.agents/worktrees/w2-g4-checks`。
> 本流只做读取、展示与判断，**没有新增写接口**：不重跑/取消 Checks，不合并/关闭 PR，不绕过分支保护。PR 合并/关闭/草稿/清理由 G2 负责。
> 与 G2 并行实现时的分工：G2 的 `PullRequestLifecycle` 仍是概览/hero 中唯一的合并就绪 + 动作面板；G4 提供 Checks 标签页、可复用的阻断原因判断 `evaluateMergeReadiness` 与 `/checks` 读取端点，概览不重复渲染第二张合并就绪卡。

## 1. 范围与验收映射

- 读取当前 PR HEAD（`pullRequest.headSha`）的 Checks（check-runs）与 commit status（combined status 的最新 context）。
- 汇总所有页：Checks 按名称、提交状态按 context 取最新一项；任意聚合页里出现失败/进行中/未知都会反映到总汇总，`page` 只影响展示列表。
- 列表分页：`GET /api/github/pulls/:number/checks?path=&page=&perPage=`，两套列表各自返回 `hasMore` / `totalCount`，UI 分别「加载更多 Checks」「加载更多提交状态」。
- 统一状态：成功 / 失败 / 进行中 / 跳过 / 中性 / 未知；失败包含 `failure`、`timed_out`、`cancelled`、`action_required`、`startup_failure`、`stale` 以及 commit status 的 `failure` / `error`。
- 匿名、凭据权限不足、404、限流、超时、网络错误、无法解析、超过汇总上限：对应来源降级为 `{ ok:false, reason, message }`，总汇总为 `unchecked`（有已确定的失败/进行中/未知时仍保留对应状态），**绝不冒充成功**。
- 外链：每个 Check/Status 提供经 `https:` 校验的详情链接；概览卡片和 Checks 面板提供 `https://github.com/{owner}/{repo}/pull/{number}/checks`。
- 测试覆盖成功/失败（含 `timed_out`）/进行中/跳过/中性/未知/未检查（匿名/权限/超时/截断）。

## 2. HTTP 读接口（无需本地会话令牌，匿名可读）

`GET /api/github/pulls/:number/checks?path=<repo>&page=1&perPage=30`

- `number`：复用 G1 校验（正整数 1–2147483647，非法 400 `GITHUB_INVALID_PULL_REQUEST`）。
- `page`：默认 1，整数 1–1000，非法 400 `GITHUB_INVALID_PAGE`；`perPage`：默认 30，整数 1–100，非法 400 `GITHUB_INVALID_PER_PAGE`（分页参数先于任何 GitHub 请求校验）。
- 仓库没有 GitHub 远程：`GITHUB_REMOTE_NOT_FOUND`；PR 不存在/无权访问：404 `GITHUB_PULL_REQUEST_NOT_FOUND`（沿用 G1 行为）。
- 成功响应 `{ ok:true, remote, auth, readiness, pullRequest, checks, checkRuns, statuses, rateLimit }`；`ok:true` 在路由层添加（与 G1 一致）。
- 没有 `POST/PUT/PATCH/DELETE` Checks 路由；写请求仍只走既有 `/api` session-token 中间件。

### 2.1 内部 GitHub 读取

1. PR 合并性/HEAD 读取：通过 `readChecksPullContext(authContext, remote, number)` 单一入口。
   - 合并 G2 后：该入口用 `typeof readPullRequestMergeability === 'function'` 自动复用 G2 的共享 helper（`fetchPullRaw` REST + 登录后 GraphQL `mergeStateStatus`），`/checks`、`/merge-readiness` 与生命周期 UI 读取同一份字段，`readiness.mergeStateStatus` 一致。
   - 本分支（G2 尚未合入）：回退到既有 `fetchPullDetail`（G1 已用路径，不新增 REST/GraphQL 读取），`mergeStateStatus` 为 `null`。合并到 `w2/integration` 时无需改本流代码即自动切换；若 G2 的 helper 改名，只需更新 `readChecksPullContext` 中这一处调用。
2. Checks：`GET /repos/{owner}/{repo}/commits/{headSha}/check-runs?filter=latest&per_page={perPage}&page={page}`。
   - 展示页用 `perPage/page`；汇总扫描固定 `per_page=100`，最多 10 页（1000 项，常量 `CHECKS_AGGREGATE_MAX_PAGES` / `CHECKS_AGGREGATE_LIMIT`）。
   - `page=1&perPage=100` 时展示页与汇总页共享同一请求。
   - `hasMore` 优先取 `Link: rel="next"`，否则按 `total_count` 判断，再否则按满页判断。
3. Commit status：`GET /repos/{owner}/{repo}/commits/{headSha}/status?per_page={perPage}&page={page}`（GitHub 的 combined status，每个 context 只返回最新一条）。
   - 展示页 + 汇总扫描规则同上；跨页按 context 去重，汇总只计最新一条。
   - 不读取 `/commits/{ref}/statuses` 的历史事件，避免同一 context 的历史记录污染合并判断。
4. 所有 GET 均通过既有 `apiRequest`：令牌只放 `Authorization: Bearer`，不出现在 URL、错误消息、响应或日志；错误 `detail` 经既有 `sanitizeErrorText`。
5. 请求顺序：校验 PR 编号/分页 → 解析 GitHub 远程 → 解析凭据（匿名或登录）→ 读取 PR/HEAD → 并行读取 Checks 与提交状态。

### 2.2 降级矩阵（来源级，不影响 PR 详情其他区域）

| 情况 | `err` 来源 | `reason` | 总汇总 |
| --- | --- | --- | --- |
| 匿名且 GitHub 403/404，或凭据失效 | 对应来源 | `anonymous` | `unchecked`（若另一来源已确定失败/进行中/未知则保留） |
| 已登录但 403（Fine-grained 缺少 Checks / Commit statuses 读取权限） | 对应来源 | `forbidden` | 同上 |
| 404 | 对应来源 | `not_found` | 同上 |
| 403 限流/429 | 对应来源 | `rate_limited` | 同上，`rateLimit` 保留并提示重置时间 |
| 请求超时（`GITHUB_TIMEOUT`） | 对应来源 | `timeout` | 同上 |
| 网络失败/5xx | 对应来源 | `network` | 同上 |
| 响应不是预期 JSON 结构（`GITHUB_BAD_RESPONSE`） | 对应来源 | `bad_response` | 同上 |
| 422 | 对应来源 | `unsupported` | 同上 |
| 超过 1000 项汇总上限 | 对应来源 `truncated=true` | `null`（`ok:true, truncated:true` 并带说明） | 无已确定失败/进行中/未知时降级为 `unchecked` |

来源对象：`{ ok:boolean, reason: GitHubChecksDegradeReason|null, message: string|null, truncated:boolean }`；降级原因会汇总到 `checks.notes` 并显示在 UI 中。

### 2.3 汇总规则（`checks.state`）

1. 任一已读取项为 `failure` → `failure`；
2. 否则任一 `pending` → `pending`；
3. 否则任一 `unknown` → `unknown`；
4. 否则任一来源不可用/被截断（`checks.complete=false`）→ `unchecked`；
5. 否则总项数为 0 → `unchecked`；
6. 否则没有成功项（全部为 skipped/neutral）→ `skipped`；
7. 否则 → `success`。

`complete = sources.checkRuns.ok && sources.statuses.ok && !sources.checkRuns.truncated && !sources.statuses.truncated`。

## 3. 前端类型契约（`src/types.ts`）

- 枚举/基础：`GitHubChecksItemState`、`GitHubChecksRollupState`、`GitHubChecksDegradeReason`、`GitHubChecksItemKind`。
- 汇总：`GitHubChecksCounts`、`GitHubChecksItemRef`、`GitHubChecksSource`、`GitHubChecksSummary`。
- 列表项：`GitHubCheckRun`、`GitHubCommitStatus`、`GitHubCheckRunList`、`GitHubCommitStatusList`。
- 响应：`GitHubPullRequestChecksReadiness`、`GitHubPullRequestChecksContext`、`GitHubPullRequestChecksResponse`。
  - `readiness` 与 G2 的 `GitHubPullRequestMergeReadiness` 字段结构一致：`number, state, draft, merged, mergeable, mergeableState, mergeStateStatus, headBranch, headSha, baseBranch, baseSha`；集成后 I1 可把 `GitHubPullRequestChecksReadiness` 别名到 `GitHubPullRequestMergeReadiness`（或保留结构兼容）。
  - `pullRequest` 额外带 `title/htmlUrl/checksUrl/mergeStateStatus`。
- 合并就绪：`GitHubMergeReadinessVerdict`、`GitHubMergeBlockerSeverity`、`GitHubMergeBlockerSource`、`GitHubMergeBlocker`、`GitHubMergeReadiness`、`GitHubMergeReadinessInput`。
- 未改动 G1/G2/G3 既有字段。

## 4. 前端 API 与 UI

- `src/api.ts`：`gitApi.githubPullRequestChecks(path, number, page = 1, perPage = 30)` → `GET /github/pulls/:number/checks`，走既有 `get()`。本流没有写请求。
- `src/components/PullRequestChecks.tsx`：
  - `usePullRequestChecks(repoPath, number, refreshToken, authenticated)`：独立读取 `/checks`，支持页内 `reload()`、`loadMoreCheckRuns()`、`loadMoreStatuses()`；失败时清空数据并把错误交给 UI（不抛未捕获异常）。
  - `PullRequestChecksPanel({ controller, pullRequest })`：在「检查」标签页渲染合并就绪判断、Checks 列表、commit status 列表、加载更多、外链与只读说明。
  - `MergeReadinessCard({ readiness, checks, loading, error, checksUrl, onViewChecks, onRetry, actions? })`：可复用阻断原因卡片，预留 `actions?: ReactNode` 插槽给 G2/I1 的合并/关闭动作。本分支只在 Checks 标签内渲染，**概览不重复渲染**。
- `src/lib/mergeReadiness.ts`（纯函数，Node 24 可直接导入 TS 做单测；无运行时依赖）：
  - `evaluateMergeReadiness({ pullRequest, checks, extraBlockers? })` → `{ ready, verdict, checksState, blockers, checks }`。
  - `combineMergeReadiness(readiness, extraBlockers)`：G2 可把自己的审查/生命周期阻断项合并后重算 `verdict/ready`。
  - 导出 `GITHUB_CHECKS_ROLLUP_LABELS`、`GITHUB_MERGE_VERDICT_LABELS` 供两侧 UI 统一文案。
  - `ready === true` 的条件：无任何 blocker，`pullRequest.mergeable === true`，且 `checks.state` 为 `success` 或 `skipped` 且 `complete === true`。`unchecked` / `unknown` / 无 checks / 汇总不完整一律不 ready。
  - `extraBlockers` 按 `code` 去重；示例：`{ code:'REVIEW_CHANGES_REQUESTED', label:'审查要求修改', detail:'…', severity:'blocked', source:'reviews' }`。
- `src/components/PullRequestDetail.tsx`：仅新增「检查」标签（`PullTab` 加 `'checks'`；`usePullRequestChecks(...)`；标签按钮；检查面板），不改动概览的描述/审查/评论/文件/提交/讨论逻辑。
- `src/styles/github.css`：末尾追加 `.github-pr-checks*` / `.github-merge-readiness*` / `.github-check-item*` 样式（复用既有颜色令牌，含窄屏与 reduced-motion 规则）。
- `src/pages/GitHubPage.tsx`：**未修改**。
- 没有新增 `PageId`、路由、对话框或全局状态。

### 4.1 合并就绪阻断码（`GitHubMergeBlocker.code`）

| code | severity | 来源 | 触发 |
| --- | --- | --- | --- |
| `PR_MERGED` / `PR_CLOSED` | blocked | pull | 已合并 / 非 open |
| `PR_DRAFT` | blocked | pull | `draft=true` 或 `mergeable_state=draft` |
| `MERGE_CONFLICT` | blocked | pull | `mergeable=false` 或 `mergeable_state=dirty` |
| `MERGEABILITY_UNKNOWN` | pending | pull | `mergeable` 为 `null`/非布尔 |
| `BRANCH_PROTECTION_BLOCKED` | blocked | branch_protection | `mergeable_state=blocked`（不绕过，提示去 GitHub 完成要求） |
| `BRANCH_BEHIND` | blocked | branch_protection | `mergeable_state=behind` |
| `MERGE_STATE_UNSTABLE` | blocked | checks | `mergeable_state=unstable` |
| `MERGE_STATE_UNKNOWN` | pending/unknown | pull | `mergeable_state=unknown` 或未识别值 |
| `BRANCH_HOOKS` | pending | branch_protection | `mergeable_state=has_hooks` |
| `CHECKS_FAILED` | blocked | checks | 汇总 `failure`（含 `timed_out`）；detail 列出失败项名称，`items` 带详情外链 |
| `CHECKS_PENDING` | pending | checks | 汇总 `pending` |
| `CHECKS_UNKNOWN` | unknown | checks | 汇总 `unknown` |
| `CHECKS_UNCHECKED` | unknown | checks | `unchecked` / 来源降级 / 被截断 / 汇总不完整；detail 优先使用来源说明（匿名/权限/超时等） |
| `CHECKS_UNAVAILABLE` | unknown | checks | 尚未读取或 `checks=null` |

## 5. 给 I1 / G2 的集成点

1. **服务端（最小改动）**：
   - 新增 `server/github-checks.mjs`（规范化、汇总、降级分类、`registerGitHubChecksRoutes`）。
   - `server/github.mjs`：import 上述 helper；在 `createGitHubService` 内新增 `readChecksPullContext` / `fetchCheckRunsPage` / `fetchCommitStatusPage` / `toChecksList` / `loadChecksSource` / `getPullRequestChecks`；return 对象加入 `getPullRequestChecks`。G2 合并后 `readChecksPullContext` 自动调用 G2 的 `readPullRequestMergeability`，无需手工改调用点（若 G2 helper 改名，只改这一处）。
   - `server/index.mjs`：仅 2 行 —— import `registerGitHubChecksRoutes`，并在 `registerGitHubIssueRoutes(...)` 之后调用 `registerGitHubChecksRoutes(app, { wrap, rootOf, github, oauthStateReady })`。路由是 GET，不经过也不绕过 session-token 中间件。
2. **共享类型/API**：`src/types.ts` 末尾 G4 块（保留 G2 的 `GitHubPullRequestMergeReadiness*` 与 G1/G3 块）；`src/api.ts` import 增加 `GitHubPullRequestChecksResponse`，`gitApi` 增加 `githubPullRequestChecks`。
3. **`PullRequestDetail.tsx`**：合并 G2 的 `PullRequestLifecycle`/readiness state 改动与本流的 4 处改动：
   - import `PullRequestChecksPanel, usePullRequestChecks`；
   - `PullTab` 增加 `'checks'`；
   - `const checks = usePullRequestChecks(repoPath, number, tick, authenticated);`（放在其它 state 之后即可；`tick` 已是本文件状态，详情刷新/写操作成功后会同步刷新 Checks）；
   - tabs 中在「提交」后加「检查」按钮；在「提交」panel 后加 `tab === 'checks'` 的 `PullRequestChecksPanel controller={checks} pullRequest={data.pullRequest}`。
   为不干扰既有 G1 UI 测试，检查卡片使用独立 class（未占用 `.github-pr-section` / `.github-pr-callout` 的首个匹配），未在概览新增区块。
4. **G2 去重**：G2 的 `PullRequestLifecycle` 保持唯一 readiness+动作面板；本流 `MergeReadinessCard` 只在 Checks tab 内使用。若 I1 之后希望概览统一用 `MergeReadinessCard`，可把 G2 的 readiness 与动作作为 `actions`/`extraBlockers` 传入，并启用 G2 面板的摘要隐藏开关（需 G2 增加 `hideReadinessSummary`，本分支未假设/未实现）。
5. **CSS**：`src/styles/github.css` 末尾追加块，与 G2 的 lifecycle 样式块互不覆盖；合并时保留两段即可。
6. **package.json**：新增 `test:github:checks` / `test:ui:github:checks`，并追加到 `test` / `test:ui:all` 链；README 补充端点、测试命令与契约文档链接。

## 6. 测试与验证记录

- `node scripts/test-github-checks.mjs` → `GITHUB CHECKS TESTS PASSED: 415`（mock fetch 服务层 + 纯判断 contract + 路由冒烟：隔离端口与临时数据目录，结束自动停止服务；不触网）。
- `node scripts/ui-dom-github-checks.mjs`（happy-dom，mock `/api/github/*`，隔离端口 4481 + `.ui-sandbox/` 数据目录，结束已停止服务）→ `GITHUB_CHECKS_UI_FLOW_OK checks=66 checksCalls=10`。
- 既有回归（隔离端口 4482–4484，临时数据目录）：
  - `node scripts/test-github-pr-review.mjs` → `GITHUB PR REVIEW CHECKS PASSED: 584`
  - `node scripts/test-github-pr-routes.mjs` → `GITHUB PR ROUTE CHECKS PASSED: 70`
  - `node scripts/test-github-issues.mjs` → `GITHUB ISSUE CHECKS PASSED: 395`
  - `node scripts/test-github.mjs` → `GITHUB CHECKS PASSED: 406`
  - `node scripts/ui-dom-github-pr.mjs` → `GITHUB_PR_UI_FLOW_OK checks=103 bundleCalls=8 writes=8`
  - `node scripts/ui-dom-issues.mjs` → `GITHUB ISSUES UI FLOW OK checks=113 listCalls=13 updates=6`
  - `node scripts/ui-dom-github.mjs` → `GITHUB_UI_FLOW_OK checks=129 overviewCalls=16`
- `npx tsc --noEmit`、`npm run build`、`node scripts/check-css.mjs` → 通过（`github.css OK 464`）。
- 既有 PR UI 回归的 mock 不处理 `/checks`：检查 hook 收到 404 后仅静默记录错误（检查卡只在「检查」标签渲染），因此 G1/G3 概览与审阅流程保持通过。

## 7. 未覆盖 / 明确限制

- 汇总最多读取 1000 个 Checks + 1000 个最新提交状态（10 页 × 100）；超出时标记 `truncated=true`、`complete=false`、汇总降级为 `unchecked`（除非已发现失败/进行中/未知），不会假绿，也不继续翻页到任意深度。
- Checks 使用 `filter=latest`（GitHub 每个名称只保留最新一次运行）；不展示同名的历史重跑记录。提交状态使用 combined status（每个 context 最新一条），不展示 `/statuses` 的历史事件。
- 未直接读取分支保护规则/必需检查列表；合并就绪依赖 GitHub 返回的 `mergeable`/`mergeable_state`（合并 G2 后含 GraphQL `mergeStateStatus`）与 Checks 汇总，提示用户到 GitHub 完成分支保护要求，不提供绕过能力。
- 本分支基线未含 G2：`readiness.mergeStateStatus` 为 `null`（合并 G2 后自动有值）。
- 未实现自动轮询/实时刷新；需要用户点击「刷新详情」或重新打开 PR（与 G1 的讨论刷新语义一致）。
- 不读取 Actions 日志/产物、不重跑/取消检查、不做通知、不支持 GitHub Enterprise Server。
- Fork PR：Checks/Status 以 base 仓库路径 + PR `headSha` 读取（与 GitHub PR checks 语义一致）；极端情况下 fork HEAD 检查不可见时按来源降级为 `unchecked`。
- 未在真实 GitHub 线上仓库做联网 E2E（网络测试均为 mock fetch）；UI 外链只做 `https:` 校验，不校验目标可达性。
