# W2 恢复中心与备份治理 · 集成说明

分支：`opt-w2-recovery`（基于 `6d808e0`）。W2 的共享接线文件现已提交到本分支，可独立 build、启动并打开恢复中心。
旁边的 `docs/w2-recovery-integration.patch` 是修复前联调时提取的历史补丁，已被本分支提交取代，请勿再次应用。

## 本分支已经包含的实现文件（可直接合并）

| 文件 | 说明 |
| --- | --- |
| `server/recovery.mjs` | 恢复中心服务端：备份列表/详情/恢复/删除、自动储藏列表/详情/应用/删除、保护校验、`registerRecoveryRoutes(app, { wrap, rootOf, mutate })` |
| `server/recovery-store.mjs` | 将回退元数据写入 `<git-dir>/gitrail/recovery-backups.json`，保留原暂存区树、原 HEAD、自动储藏引用 |
| `server/git.mjs` | `rollbackTo` 末尾记录元数据（含 `newIndexTree` / `newHead`）并通过回执返回 `metadataPersisted` / `metadataWarning`；`undoRollback` 清理元数据；导入 store |
| `src/lib/recoveryApi.ts` | 恢复中心 API 客户端与类型；非 GET 请求自动读取并附带 W1 的 `X-Gitrail-Token`，无令牌服务器照常工作 |
| `src/pages/RecoveryPage.tsx` | 恢复中心页面：回退备份 + 自动储藏列表、详情预览、恢复、删除、脏工作区保护提示 |
| `src/styles/recovery.css` | 恢复中心样式（响应式、浅/深色令牌） |
| `src/components/RollbackBanner.tsx` | 提示条改为调用恢复 API（保留旧 payload 回退），增加“恢复中心”入口；关闭提示只清浏览器 receipt，不再丢备份 |
| `scripts/test-recovery.mjs` | 后端验收（157 checks，含 ignored 文件保护与元数据写失败回归） |
| `scripts/test-recovery-auth.mjs` | recoveryApi 令牌兼容回归（7 checks） |
| `scripts/ui-dom-recovery.mjs` | happy-dom 端到端验收（51 checks） |
| `src/types.ts` / `src/App.tsx` / `src/main.tsx` / `src/components/Sidebar.tsx` / `src/components/CommandPalette.tsx` | `recovery` PageId、页面路由、标题、侧栏与命令面板入口、`recovery.css` 入口 import |
| `server/index.mjs` | 导入 `recovery.mjs`，`/api/rollback/undo` 改用 `restoreRollback`，并在 404 之前注册 `registerRecoveryRoutes` |
| `src/components/ModalRoot.tsx` / `src/components/RollbackBanner.tsx` / `src/styles/layout.css` | 回退元数据写失败时在 toast、提示条文案及关闭动作中显式告警 |

## 共享接线（已在本分支提交）

本分支已补上：`PageId` 的 `'recovery'`、`App.tsx` 的页面导入 / `PAGE_IDS` / `PAGE_TITLES` / route、`Sidebar` 与 `CommandPalette` 入口、`src/main.tsx` 的 `recovery.css` import，以及 `server/index.mjs` 的恢复路由注册和 `restoreRollback` 替换。
无需再次应用历史 patch；若与 W1/W4/W7 的共享文件改动重叠，按当前分支内容手工合并并保留 W1 的 `X-Gitrail-Token` 逻辑。

package.json 已加入 `test:recovery`、`test:recovery:auth`、`test:ui:recovery`。`test:ui:recovery` 同其它 ui-dom 测试一样需要先 `node scripts/build-ui.mjs`，并启动一个已加载本分支代码的服务（用 `UI_TEST_BASE` 指向它，默认 4173）；测试只改动本地 demo 仓库副本与服务 recents。

## 新增 HTTP 接口（`registerRecoveryRoutes` 自动注册）

- `GET /api/recovery/overview?path=` → `{ generatedAt, current:{head,branch,detached,counts,operation}, backups[], autoStashes[], totalStashes }`。
- `GET /api/recovery/backup?path=&ref=` → `{ backup, staged:{available,patch,truncated,files}, autoStashDetail, impact:{restoredCommitCount,leavingCommitCount,restoredCommits,leavingCommits}, current }`。
- `POST /api/recovery/restore` `{path, backupRef}` → `{ok, head, short, restoredAutoStash, restoredIndex, mode, previousBranch, warnings[]}`。
- `POST /api/recovery/delete` `{path, backupRef}` → `{ok, deleted, backupRef, keptAutoStashRef, metadataCleanupWarning}`（只删备份引用，不删关联自动储藏）。
- `GET /api/recovery/stash?path=&hash=` → 自动储藏详情（含 `patch`）。
- `POST /api/recovery/stash/restore` `{path, hash, drop}` → 应用/弹出自动储藏（按完整 hash 定位，避免 stash 索引漂移）。
- `POST /api/recovery/stash/delete` `{path, hash}` → 删除自动储藏。

## 保护规则（`restoreBackup` / 列表 blockers）

- 依据服务端元数据校验：当前 HEAD 必须等于回退后的 `newHead`（`HEAD_CHANGED`）；分支必须等于 `previousBranch`（`BRANCH_CHANGED`）；有未完成操作时拒绝（`OPERATION_IN_PROGRESS`）；有冲突文件时拒绝（`CONFLICTED_WORKTREE`）。
- `mixed` / `soft`：当前暂存区树必须等于回退后记录的 `newIndexTree`，否则 `INDEX_CHANGED`；不会覆盖工作区文件（恢复只切换 HEAD + index，原工作区未提交更改保留），提示 `WORKTREE_KEPT`。
- `hard`：回退后必须保持干净；有未提交更改时 `WORKTREE_DIRTY`（409）且不改动 HEAD、不删除任何文件。另会检查 `git ls-files --others --ignored --exclude-standard` 与 `oldHead` 树的重叠（含父子路径冲突）：会让 `reset --hard` 覆盖被忽略本地文件时拒绝为 `IGNORED_WORKTREE_OVERWRITE`，无法完成检查时保守拒绝为 `WORKTREE_GUARD_UNAVAILABLE`。恢复时 `reset --hard oldHead` + `stash apply --index <autoStashRef>`；若 apply 失败，会尝试 `reset --hard newHead` + `clean -fd` 并重新读取 HEAD / 工作区 / 暂存区验证；验证通过报 `RESTORE_CONFLICT`，无法确认回到恢复前状态则报 `RESTORE_COMPENSATION_FAILED`，备份与储藏仍保留。
- 自动储藏必须仍在 `git stash list` 中（`AUTO_STASH_MISSING`），否则拒绝完整恢复；旧版无元数据的 `refs/gitrail/backups/*` 会显示为旧备份（`BACKUP_METADATA_MISSING`），只允许查看/删除。
- 恢复成功后删除备份引用与元数据；自动储藏保留为安全副本（与原有撤销一致）。删除备份不删除自动储藏。
- 元数据文件在 `<git-dir>/gitrail/recovery-backups.json`，只存本仓库内部引用用到的信息；不进入提交、不进入工作区、不发给任何外部服务。
- 元数据写失败不再静默：`rollbackTo` 仍成功但回执带 `metadataPersisted=false` 与 `metadataWarning`，toast、提示条与关闭提示都会明确告警；旧 payload 的撤销仍可用。恢复结束后的清理失败会通过 `warnings` / 服务日志暴露。
- `recoveryApi` 在 W1 令牌网关存在时从 `/api/bootstrap` 自动取得 `sessionToken` 并为所有非 GET 请求附带 `X-Gitrail-Token`；服务器没有该字段时不带令牌头，兼容基线服务器。

## 验证记录（已在隔离 worktree 中跑通）

- `node scripts/test-recovery.mjs` → `RECOVERY_BACKEND_OK checks=157`。
- `node scripts/test-recovery-auth.mjs` → `RECOVERY_API_AUTH_OK checks=7`。
- `node scripts/test-backend.mjs` → `BACK-END CHECKS PASSED: 143`（rollback 旧接口/旧函数无回归）。
- `node scripts/build-ui.mjs`、`node node_modules/typescript/bin/tsc --noEmit`、`node scripts/check-css.mjs`（`recovery.css OK 77`）通过。
- 对隔离临时服务（本分支 build-ui 产物，`UI_TEST_BASE` 指向临时端口）运行：`ui-dom-recovery.mjs` → `RECOVERY_UI_FLOW_OK checks=51`；`ui-dom-mutate.mjs` → `MUTATION_FLOW_OK checks=19`；`ui-dom-flow.mjs` → `READ_FLOW_OK checks=42`。
- UI 验收覆盖：UI 彻底回退 → 关闭提示条 → 侧栏进入恢复中心 → 详情（暂存区快照/自动储藏 patch/影响提交）→ 恢复后原 HEAD + staged/unstaged/untracked 全还原；全新窗口在 `#/recovery` 刷新（无浏览器 receipt）后再次列表并恢复；脏工作区时按钮禁用/API 409 且文件与 HEAD 不被覆盖；清理后可恢复；从侧栏切换第二个仓库后仍停留在恢复中心并恢复其备份。

## README 建议追加（由集成者写入 README）

```md
### 恢复中心

- 侧栏“恢复中心”集中展示 `refs/gitrail/backups/*` 与回退前自动储藏；关闭回退提示条、刷新页面或切换仓库后仍可进入。
- 每条备份可预览原 HEAD、回退目标、原暂存区快照、关联自动储藏与恢复会影响哪些提交；支持恢复与删除。
- 恢复会校验当前 HEAD/分支/暂存区；工作区有未提交更改（hard）、暂存区改动或自动储藏已不存在时拒绝覆盖并说明原因，不会静默覆盖。
```

## 其它注意

- `RollbackBanner` 现在优先调用 `POST /api/recovery/restore`；旧备份没有服务端元数据时会自动回退到旧 payload 的 `POST /api/rollback/undo` 撤销路径。
- 新建备份时 `rollbackTo` 会写入 `newIndexTree` 并在回执里追加 `newIndexTree` / `metadataPersisted` / `metadataWarning`（旧字段完全兼容）；`RollbackReceipt` 类型已补上对应可选字段。
- 如果 W1/W6 的 `server/git.mjs` 改动与 W2 的 hunk 冲突，保留两边的 additive 改动；合并后务必跑 `test:recovery`、`test:recovery:auth`，并确认 recoveryApi 的令牌请求走的是合并后统一且正确的认证方式。
