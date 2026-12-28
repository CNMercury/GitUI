# W2 G3 · GitHub Issue 详情与写操作（集成说明）

分支：`w2/g3-issues`，基线：`remediation/w1-w7`（`ae027c7`）。
隔离工作树：`.agents/worktrees/w2-g3-issues`。

## 范围

- GitHub 页 Issue：分页列表（开放中 / 已关闭 / 全部）、查看详情、分页评论、发表评论、编辑标题/正文、维护标签与指派人、关闭/重开。
- 匿名只读，写入必须连接 GitHub 账号；标签与指派人选项来自仓库 `/labels` 与 `/assignees`。
- 失败保留草稿并展示明确的权限/配额/校验说明；403、404、410、422、429（含次级限流）均可恢复重试。
- 没有实现 PR 详情/合并/Checks（由 G1/G2/G4 负责）。

## 新增/修改文件

| 文件 | 说明 |
| --- | --- |
| `server/github-issues.mjs`（新增） | Issue 输入校验、分页参数、响应映射、422 文案映射、`registerGitHubIssueRoutes(app, { wrap, rootOf, github })` |
| `server/github.mjs` | `apiRequest` 解析 `Link` 响应头得到 `hasNext`；`createApiError` 支持 404 自定义 code 与 410 映射；新增 `listIssues` / `getIssue` / `listIssueComments` / `listIssueOptions` / `createIssue` / `updateIssue` / `createIssueComment` 并从 `createGitHubService` 返回 |
| `server/index.mjs` | 仅 2 行：import `registerGitHubIssueRoutes` 并在 GitHub 路由后调用（位于 `/api` 会话令牌中间件之后、404 之前） |
| `src/components/GitHubIssues.tsx`（新增） | `IssueBoard`（分页列表/筛选/新建入口/详情与新建弹窗）、详情、评论、编辑器、审批式确认、焦点恢复、错误提示 |
| `src/components/GitHubPage.tsx` | 引入 `IssueBoard` 替换原 `IssueList`（原内联 IssueList 已移除，其余未改） |
| `src/types.ts` | 追加 Issue 详情/评论/选项/列表/写操作类型；既有类型不变 |
| `src/api.ts` | 追加 7 个 `gitApi.*` Issue 方法（读 GET；写走既有 `post()`，自动携带 `X-Gitrail-Token`） |
| `src/styles/github.css` | 追加 `.github-issue-*` / `.github-pager` / `.github-issues-*` 等样式，复用既有设计令牌并兼容浅/深色与窄屏 |
| `scripts/test-github-issues.mjs`（新增） | mock GitHub REST 的后端验收（校验/映射/服务/路由与会话令牌） |
| `scripts/ui-dom-issues.mjs`（新增） | happy-dom 界面端到端验收（需要 `dist` 已构建并指向当前分支服务） |
| 其他既有测试脚本 | 未修改 |
| `package.json` | 追加 `test:github:issues` 与 `test:ui:issues` 两个脚本（未改 `test`/`test:ui:all` 链，集成者可按需追加） |
| `README.md` | 产品地图 GitHub 行与后端接口概览各追加一段 Issue 说明 |

## 新增 HTTP 接口（均在 `/api` 下，非 GET 由现有会话令牌中间件保护）

### 读取（匿名可用；公开仓库无需凭据）
- `GET /api/github/issues?path=&state=open|closed|all&page=1&per_page=10` → `{ issues, state, page, perPage, hasMore, rateLimit }`
  - `state` 默认 `open`；`page` 1..10000；`per_page` 1..100（默认 10）；非法值 400 `GITHUB_INVALID_ISSUE`。
  - `issues` 跳过 GitHub 返回的 Pull Request；`hasMore` 优先取 `Link: rel="next"`，否则按满页推断。
- `GET /api/github/issue?path=&number=7` → `{ issue, rateLimit }`
  - `issue = { number, title, body, htmlUrl, author, authorAvatarUrl, authorHtmlUrl, labels:[{name,color,description}], assignees:[{login,avatarUrl,htmlUrl}], comments, state:'open'|'closed', stateReason, locked, createdAt, updatedAt, closedAt, closedBy }`。
  - PR 编号返回 400 `GITHUB_NOT_AN_ISSUE`；不存在 404 `GITHUB_ISSUE_NOT_FOUND`；已删除/转移 410 `GITHUB_ISSUE_GONE`。
- `GET /api/github/issue/comments?path=&number=&page=1&per_page=20` → `{ comments, page, perPage, hasMore, rateLimit }`
  - 评论 `{ id, body, author, authorAvatarUrl, authorHtmlUrl, htmlUrl, createdAt, updatedAt, authorAssociation }`。
- `GET /api/github/issue-options?path=` → `{ labels:[{name,color,description}], assignees:[{login,avatarUrl,htmlUrl}], rateLimit }`
  - 服务端按 100/页读取仓库 `/labels` 与 `/assignees` 并合并去重（最多 10 页/类）。

### 写入（必须登录；缺少凭据或凭据失效 401 `GITHUB_AUTH_REQUIRED` / `GITHUB_AUTH_INVALID`）
- `POST /api/github/issues` `{ path, title, body?, labels?, assignees? }` → 201 `{ ok:true, issue, rateLimit }`
  - 标题去首尾空白后必填且 ≤256；正文 ≤65536（缺省空串）；标签 ≤100 个、每个 ≤50 字符，去重（忽略大小写）；指派人 ≤10 个，GitHub 用户名格式；未知字段忽略。
- `POST /api/github/issue/update` `{ path, number, title?, body?, state?, labels?, assignees? }` → 200 `{ ok:true, issue, rateLimit }`
  - 只发送请求体中出现的字段（例如仅改标题只发 `title`；`body:''` 可清空正文；`labels:[]`/`assignees:[]` 可清空）；`state` 仅 `open`/`closed`；无任何字段 400 `GITHUB_INVALID_ISSUE`。
- `POST /api/github/issue/comments` `{ path, number, body }` → 201 `{ ok:true, comment, rateLimit }`
  - 评论正文去空白后必填且 ≤65536；保留原文空白。
- 错误：403 → `GITHUB_FORBIDDEN`（说明 fine-grained Issues 读写权限 / classic `repo` 范围及归档/禁用/锁定情形）；422 → `GITHUB_VALIDATION`（标题/正文/标签/指派人文案映射）；403/429 且配额耗尽或次级限流 → 429 `GITHUB_RATE_LIMITED`（带重置时间）；5xx → 502 `GITHUB_API_UNAVAILABLE`；错误消息与 detail 经既有脱敏，不包含令牌或堆栈。

## 前端类型与 API 客户端

- `src/types.ts` 新增：`GitHubIssueLabel`、`GitHubIssueAssignee`、`GitHubIssueDetail`、`GitHubIssueComment`、`GitHubIssueListState`、`GitHubIssueListResponse`、`GitHubIssueDetailResponse`、`GitHubIssueCommentsResponse`、`GitHubIssueOptionsResponse`、`GitHubIssueCreateInput`、`GitHubIssueUpdateInput`、`GitHubIssueMutationResponse`、`GitHubIssueCommentResponse`。
- `src/api.ts` 新增：`gitApi.githubIssues(path, { state?, page?, perPage? })`、`gitApi.githubIssue(path, number)`、`gitApi.githubIssueComments(path, number, { page?, perPage? })`、`gitApi.githubIssueOptions(path)`、`gitApi.createGitHubIssue(path, payload)`、`gitApi.updateGitHubIssue(path, number, payload)`、`gitApi.createGitHubIssueComment(path, number, body)`。写方法复用既有 `post()`（自动带 `X-Gitrail-Token` 且 403 会话失效时自动刷新重试一次）。

## 前端集成点（I1）

- 入口无需改 `src/App.tsx`、`src/main.tsx`、`Modal.tsx`、`ModalRoot.tsx`、`AppContext.tsx`；没有新增 PageId 或图标入口。
- `src/pages/GitHubPage.tsx` 已加入 `import { IssueBoard } from '../components/GitHubIssues';` 并用下列 props 替换原 `IssueList`：
  ```tsx
  <IssueBoard
    repoPath={repo.path}
    fallbackIssues={data.issues}
    repository={data.repository}
    authenticated={data.auth.authenticated}
    refreshToken={tick}
    onChanged={reload}
    onConnect={() => setAuthOpen(true)}
  />
  ```
  `fallbackIssues` 在服务端/测试 mock 尚未提供分页接口时保持旧版只读列表兼容；旧 `ui-dom-github.mjs` 已回归通过。
- `server/index.mjs` 只需保证 `import { registerGitHubIssueRoutes } from './github-issues.mjs';` 与 GitHub 路由之后的 `registerGitHubIssueRoutes(app, { wrap, rootOf, github });` 被保留。
- 若合并时 `src/types.ts` / `src/api.ts` / `README.md` 有冲突，保留两边追加内容即可（无重命名或删除既有字段）。
- 建议在 `package.json` 的 `test` 链追加 `&& node scripts/test-github-issues.mjs`，在 `test:ui:all` 链（或 UI 专项流水线）追加 `&& node scripts/ui-dom-issues.mjs`。

## 验证记录（隔离 worktree 内）

- `node scripts/test-github-issues.mjs` → `GITHUB ISSUE CHECKS PASSED: 395`
- `node scripts/test-github.mjs` → `GITHUB CHECKS PASSED: 406`（既有回归）
- `npx tsc --noEmit` 通过；`npm run build` 通过；`node scripts/check-css.mjs` 通过（github.css OK）。
- 对隔离临时服务（`UI_TEST_BASE` 指向非 4173 的临时端口）运行：`ui-dom-issues.mjs` 通过（113 项），`ui-dom-github.mjs` 通过（129 项）。
- 临时服务与数据目录位于 `.ui-sandbox/`，测试结束已停止服务；未触碰 4173 与根工作树。

## 尚未覆盖 / 限制

- Issue 正文与评论按纯文本展示（保留换行），未渲染 Markdown；未实现 Issue 评论编辑/删除、锁定管理、里程碑、项目、订阅、转移仓库或搜索过滤。
- 列表默认每页 10 条，评论默认每页 20 条；`issue-options` 最多读取 10 页（1000 个）标签/成员，超出部分不显示。
- 标签/指派人选择器只列出仓库 `/labels` 与 `/assignees` 的数据；服务端未额外二次校验标签是否仍存在（并发删除时由 GitHub 422 拒绝并转为可读提示）。
- 评论排序沿用 GitHub 默认顺序（按创建时间升序），未提供排序切换。
- 关闭/重开在详情弹窗内使用审批式确认面板（两步确认 + 安全取消聚焦 + 失败保留确认现场）；未复用全局 `confirm()` 以免与详情 `<dialog>` 叠加。
- 不包含 PR 详情/合并/Checks、GitHub Actions、通知等（由 G1/G2/G4 负责）。
