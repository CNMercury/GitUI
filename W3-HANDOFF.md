# W3 交付说明 · Hunk / 行级变更与冲突工作台

- 工作分支：`opt/w3-changes`（独立工作树 `.agents/worktrees/opt-w3-changes`）
- 基线：`6d808e0`
- 范围：按 hunk / 行暂存、取消暂存、丢弃；base / ours / theirs 三方预览；按冲突块选择；残留冲突标记提示。
- 计划：本会话 Timeline `tree-eef858ccb68726a7`，任务 `w3-changes`（原共享树在当前会话不可见，故新建本会话树记录 W3 进度）。

## 改动清单

新增：
- `server/patch-ops.mjs`：补丁重建、hunk/行操作、冲突阶段读取、冲突块解析 / 合并、残留标记检测、路由注册器。
- `src/lib/patchOps.ts`：W3 专用 API client 与类型（不改共享 `src/api.ts`、`src/types.ts`）。
- `src/components/ConflictWorkbench.tsx`：三方预览、冲突块选择、文件级决策、残留标记提示。
- `scripts/test-patch-ops.mjs`：后端 / Git 语义测试。
- `scripts/ui-dom-w3.mjs`：happy-dom 界面验收流程。

修改：
- `src/components/DiffView.tsx`：可选的行勾选、整块勾选与块级快捷操作；默认调用保持原样。
- `src/pages/ChangesPage.tsx`：W3 选择状态与操作、工作台接入、残留标记检查的「标记已解决」入口。
- `src/styles/changes.css`：W3 选择条、冲突工作台、响应式容器查询。

善后修复已接线：`server/index.mjs`（注册 patch routes）、`server/git.mjs`（重命名感知 diff）、`src/lib/patchOps.ts`（新增守卫字段）、`package.json`（W3 测试脚本）、`README.md`（能力说明已更新）。未改：`src/App.tsx`、`src/api.ts`、`src/types.ts`、`server/version.mjs`。

## 路由接线（已在分支完成，集成时不要重复注册）

已在 `server/index.mjs` 的 git 模块 import 之后加入：

```js
import { registerPatchRoutes } from './patch-ops.mjs';
```

已在 `async function mutate(...)` / `rootOf` 已定义之后、`app.get('/api/health'` 之前调用：

```js
registerPatchRoutes(app, { wrap, mutate, rootOf });
```

它位于 `app.use(express.json(...))` 之后，借助 `mutate` 复用仓库写锁。注册后新增：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/patch/apply` | hunk/行级 `stage` / `unstage` / `discard` |
| GET | `/api/conflict/workbench?path=…&file=…` | 三方版本、冲突块、残留标记、文件指纹 |
| POST | `/api/conflict/blocks` | 按块选择写入并 `git add` 暂存 |

其余仍走既有接口：整侧解决 `/api/conflict/resolve`（modify/delete 与二进制冲突的整侧选择）、`/api/stage`、`/api/unstage`、`/api/diff`、`/api/status`。

契约要点：
- POST `/api/patch/apply` 输入 `{ path, file, scope: 'staged'|'unstaged', action: 'stage'|'unstage'|'discard', selections: [{hunk: number, lines: number[]}], digest }`。`lines` 是该 hunk `lines` 中新增/删除行的下标；`digest` 必填，是原始 diff 文本的 SHA-256（缺失返回 400 `PATCH_DIGEST_REQUIRED`；服务端重新生成 diff 校验，变化时返回 409 `PATCH_STALE`）。含 U+FFFD（非 UTF-8 解码）的差异返回 409 `NON_UTF8_TEXT_UNSUPPORTED`，不做部分行操作。
- 服务端绝不接受浏览器提交的 patch 文本或路径；文件来自当前 status 列表，路径拒绝绝对路径、`..`、盘符、`.git` 与仓库外真实路径。
- GET workbench 返回 `base` / `ours` / `theirs`（含 exists、文本、二进制/截断/`encodingInvalid` 标志）、`blocks`（ours/theirs/base 行、起止行号、标签）、`blockCount`（即使大文件不返回预览块也会计数）、`residualMarkers`、`markerCount`、`digest`、`kind`（both-modified/both-added/modify-delete/delete-modify/…）、`canMarkResolved`（文件行「标记已解决」守卫）。
- POST `/api/conflict/blocks` 输入 `{ path, file, digest, choices: ('ours'|'theirs'|'both')[] }`；必须覆盖全部冲突块，写入后自动暂存；发现残留标记返回 409 `RESIDUAL_CONFLICT_MARKERS`，不会覆盖文件。

## 交互摘要

- **未暂存**：每个 hunk 标题有「整块」勾选、「暂存此块」「丢弃此块」；每条新增/删除行有复选框。选择条提供「全选改动」「清除」「暂存所选」「丢弃所选」。丢弃需确认。
- **已暂存**：hunk 标题及选择条改为「取消暂存此块」「取消暂存所选」。
- **冲突中**：保留原 `.conflict-banner` 的「采用当前分支版本 ours / 采用传入版本 theirs」整侧入口；下方工作台为 BASE / OURS / THEIRS 三方全文预览 + 逐块选择（采用 ours / theirs / 两者都保留）+ 全选侧快捷 + 「应用并标记已解决」。
- **modify/delete**：文件级决策用语义按钮（「保留当前分支的修改」「接受传入版本的删除」「保留传入版本的修改」等），走既有整侧接口并带确认。
- **残留标记**：工作台单独标红显示无法归入冲突块的行号；有残留时「应用并标记已解决」保持禁用。文件列表的「标记已解决」也会先读取 workbench，仍有冲突块/残留标记时不会静默暂存。
- **窄栏**：`.diff-panel` 是 inline-size 容器；中间栏 ≤520px 时三方预览与块内三方列改为纵向堆叠（1180px 视口实测），1440px 仍为并排三栏。

## 验证命令与结果（最终构建）

- `node scripts/test-patch-ops.mjs` → `PATCH_OPS_OK checks=179`（善后修复后复跑）
  - 原有 134 项 + 善后新增 45 项：新文件部分取消暂存、已删文件部分暂存、重命名感知 diff 与部分取消暂存；digest 必填；非 UTF-8 拒绝且索引不变；9 字符冲突标记解析/解决；>1MB 冲突块计数与「标记已解决」守卫；非 UTF-8 冲突拒绝按块写回且文件字节不变。
- `UI_TEST_BASE=http://127.0.0.1:4377 node scripts/ui-dom-w3.mjs` → `W3_UI_FLOW_OK checks=75`
  - 通过真实界面：hunk 分两次提交；同一 hunk 的行级丢弃 / 暂存 / hunk 取消暂存；整块丢弃；modify/modify 两块分别选 ours/theirs；modify/delete 两个方向；add/add「两者都保留」；手工残留标记提示与按钮禁用。测试经 `/api/repos/init` 建临时仓库，不依赖 demo 数据。
  - 该测试需要已构建并启动当前分支服务（路由已在分支内接线）；`package.json` 已加 `test:ui:w3` 与 `test:patch-ops` script。
- `npm run build`（tsc + UI 构建）通过；`node scripts/check-css.mjs` 全部 CSS OK。
- `npm test`：后端 143 项 + GitHub 406 项通过。
- 既有 UI 回归（均对最终构建）：`test:ui` 42、`test:ui:mutate` 19、`test:ui:conflict` 13、`test:ui:history` 6 通过。`landing` / `readonly` / `github` 未在本工作流单独复跑（未改这些区域），建议集成按全量脚本再跑。
- 真实 Chrome 1440 / 1180 / 760 / 390 宽走查：无页面横向溢出；1180 中间栏过窄时已改纵向堆叠三方预览，390 下单列堆叠。截图仅用于本地验证，不在交付中。

## 已知边界

- 二进制差异、`getDiff` 截断的超大差异不做 hunk/行操作，界面会隐藏选择控件并使用整文件操作；后端返回明确错误码。
- hunk 含 `\ No newline at end of file` 时支持整块 / 整文件，不支持只拆其中几行（`PARTIAL_NEWLINE_UNSUPPORTED`），避免生成不安全补丁。
- 冲突块解析支持默认 merge（3 段）与 diff3（带 `|||||||` base 段）标记；支持 7 个及以上等宽标记（含 `conflict-marker-size`）。逐块 base 只在 diff3 时内嵌，否则指向上方由 stage 1 得到的 BASE 全文预览。超过 1 MB 的冲突文件仍做标记扫描和 `blockCount` 守卫，但不在响应里返回逐块预览；非 UTF-8 文本不提供按块重写（仅整侧版本）。
- 整侧 modify/delete 继续使用既有 `/api/conflict/resolve`；新增的后端并不重复实现它。
- `README.md` 已同步更新能力说明与 W3 测试脚本，不再是“按 hunk / 行暂存尚未支持”。
