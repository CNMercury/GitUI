# W2 恢复中心与备份治理 · 集成说明

分支：`opt-w2-recovery`（基于 `6d808e0`）。W2 的共享接线文件**没有提交到本分支**；本文件旁边的
`docs/w2-recovery-integration.patch` 是集成者在联调时提取的共享文件补丁。

## 本分支已经包含的实现文件（可直接合并）

| 文件 | 说明 |
| --- | --- |
| `server/recovery.mjs` | 恢复中心服务端：备份列表/详情/恢复/删除、自动储藏列表/详情/应用/删除、保护校验、`registerRecoveryRoutes(app, { wrap, rootOf, mutate })` |
| `server/recovery-store.mjs` | 将回退元数据写入 `<git-dir>/gitrail/recovery-backups.json`，保留原暂存区树、原 HEAD、自动储藏引用 |
| `server/git.mjs` | 仅 W2 的 3 个小 hunk：`rollbackTo` 末尾记录元数据（含 `newIndexTree` / `newHead`）、`undoRollback` 成功/失败后清理元数据、导入 store |
| `src/lib/recoveryApi.ts` | 恢复中心 API 客户端与类型（不依赖对 `src/api.ts`/`src/types.ts` 的改动） |
| `src/pages/RecoveryPage.tsx` | 恢复中心页面：回退备份 + 自动储藏列表、详情预览、恢复、删除、脏工作区保护提示 |
| `src/styles/recovery.css` | 恢复中心样式（响应式、浅/深色令牌） |
| `src/components/RollbackBanner.tsx` | 提示条改为调用恢复 API（保留旧 payload 回退），增加“恢复中心”入口；关闭提示只清浏览器 receipt，不再丢备份 |
| `scripts/test-recovery.mjs` | 后端验收（137 checks） |
| `scripts/ui-dom-recovery.mjs` | happy-dom 端到端验收（51 checks） |

## 集成者必须接入的共享文件

### 方式 A：直接套用补丁

```bash
git apply --3way docs/w2-recovery-integration.patch
```

补丁基于 `6d808e0` 生成；若 W4/W7 已改过 `CommandPalette.tsx` / `Sidebar.tsx`，按冲突手动合并（改动很小，见下）。

### 方式 B：手动接线（6 处）

1. `src/types.ts`：`PageId` 增加 `'recovery'`。
2. `src/main.tsx`：`import './styles/recovery.css';`（必须在入口文件的 CSS import 中，`scripts/build-ui.mjs` 只从入口收集 CSS）。
3. `src/App.tsx`：导入 `RecoveryPage`；`PAGE_IDS` 增加 `'recovery'`；`PAGE_TITLES` 增加 `recovery: '恢复中心'`；route 链增加 `else if (route === 'recovery') page = <RecoveryPage />;`。
4. `src/components/Sidebar.tsx`（W7 也拥有此文件）：`lucide-react` 增加 `ShieldCheck`；`LIBRARY` 在 `stashes` 后加 `{ id: 'recovery', label: '恢复中心', icon: ShieldCheck },`。
5. `src/components/CommandPalette.tsx`（W4 拥有）：`lucide-react` 增加 `ShieldCheck`；`PAGES` 在 `stashes` 后加 `{ id: 'recovery', label: '恢复中心', icon: ShieldCheck, keywords: 'recovery backup restore stash 恢复 备份 回退 撤销 自动储藏' },`。
6. `server/index.mjs`：
   ```js
   import { registerRecoveryRoutes, restoreRollback } from './recovery.mjs';
   ```
   - 把现有 `POST /api/rollback/undo` 的 `undoRollback(root, {...})` 改为 `restoreRollback(root, {...})`（新备份走服务端元数据校验；无元数据的旧备份仍回退到旧实现）。
   - 在 `/api/stashes/action` 之后、`/api/repos/forget` 与 `app.use('/api', 404)` 之前加一行：
     `registerRecoveryRoutes(app, { wrap, rootOf, mutate });`
   - `undoRollback` 的 import 可保留（其它地方未用也无妨）。

### 建议的 package.json 脚本

```json
"test:recovery": "node scripts/test-recovery.mjs",
"test:ui:recovery": "node scripts/ui-dom-recovery.mjs"
```

可把 `node scripts/test-recovery.mjs` 接到 `npm test` 的末尾。`test:ui:recovery` 同其它 ui-dom 测试一样需要已启动的服务（默认 4173，可用 `UI_TEST_BASE` 覆盖），并且只用本地 demo 仓库副本。

## 新增 HTTP 接口（`registerRecoveryRoutes` 自动注册）

- `GET /api/recovery/overview?path=` → `{ generatedAt, current:{head,branch,detached,counts,operation}, backups[], autoStashes[], totalStashes }`。
- `GET /api/recovery/backup?path=&ref=` → `{ backup, staged:{available,patch,truncated,files}, autoStashDetail, impact:{restoredCommitCount,leavingCommitCount,restoredCommits,leavingCommits}, current }`。
- `POST /api/recovery/restore` `{path, backupRef}` → `{ok, head, short, restoredAutoStash, restoredIndex, mode, previousBranch}`。
- `POST /api/recovery/delete` `{path, backupRef}` → `{ok, deleted, backupRef, keptAutoStashRef}`（只删备份引用，不删关联自动储藏）。
- `GET /api/recovery/stash?path=&hash=` → 自动储藏详情（含 `patch`）。
- `POST /api/recovery/stash/restore` `{path, hash, drop}` → 应用/弹出自动储藏（按完整 hash 定位，避免 stash 索引漂移）。
- `POST /api/recovery/stash/delete` `{path, hash}` → 删除自动储藏。

## 保护规则（`restoreBackup` / 列表 blockers）

- 依据服务端元数据校验：当前 HEAD 必须等于回退后的 `newHead`（`HEAD_CHANGED`）；分支必须等于 `previousBranch`（`BRANCH_CHANGED`）；有未完成操作时拒绝（`OPERATION_IN_PROGRESS`）；有冲突文件时拒绝（`CONFLICTED_WORKTREE`）。
- `mixed` / `soft`：当前暂存区树必须等于回退后记录的 `newIndexTree`，否则 `INDEX_CHANGED`；不会覆盖工作区文件（恢复只切换 HEAD + index，原工作区未提交更改保留），提示 `WORKTREE_KEPT`。
- `hard`：回退后必须保持干净；有未提交更改时 `WORKTREE_DIRTY`（409）且不改动 HEAD、不删除任何文件；恢复时 `reset --hard oldHead` + `stash apply --index <autoStashRef>`；若 apply 失败，会尝试 `reset --hard newHead` + `clean -fd` 回到恢复前状态并报 `RESTORE_CONFLICT`，备份与储藏仍保留。
- 自动储藏必须仍在 `git stash list` 中（`AUTO_STASH_MISSING`），否则拒绝完整恢复；旧版无元数据的 `refs/gitrail/backups/*` 会显示为旧备份（`BACKUP_METADATA_MISSING`），只允许查看/删除。
- 恢复成功后删除备份引用与元数据；自动储藏保留为安全副本（与原有撤销一致）。删除备份不删除自动储藏。
- 元数据文件在 `<git-dir>/gitrail/recovery-backups.json`，只存本仓库内部引用用到的信息；不进入提交、不进入工作区、不发给任何外部服务。

## 验证记录（已在隔离 worktree 中跑通）

- `node scripts/test-recovery.mjs` → `RECOVERY_BACKEND_OK checks=137`。
- `node scripts/test-backend.mjs` → `BACK-END CHECKS PASSED: 143`（rollback 旧接口/旧函数无回归）。
- `node scripts/build-ui.mjs`、`node node_modules/typescript/bin/tsc --noEmit`、`node scripts/check-css.mjs`（77 条 recovery.css 规则）通过。
- `UI_TEST_BASE=http://127.0.0.1:4273 node scripts/ui-dom-mutate.mjs` → 19 checks 通过；`ui-dom-flow.mjs` → 42 checks 通过；`ui-dom-recovery.mjs` → 51 checks 通过。
- UI 验收覆盖：UI 彻底回退 → 关闭提示条 → 侧栏进入恢复中心 → 详情（暂存区快照/自动储藏 patch/影响提交）→ 恢复后原 HEAD + staged/unstaged/untracked 全还原；全新窗口在 `#/recovery` 刷新（无浏览器 receipt）后再次列表并恢复；脏工作区时按钮禁用/API 409 且文件与 HEAD 不被覆盖；清理后可恢复；从侧栏切换第二个仓库后仍停留在恢复中心并恢复其备份。

## README 建议追加（由集成者写入 README）

```md
### 恢复中心

- 侧栏“恢复中心”集中展示 `refs/gitrail/backups/*` 与回退前自动储藏；关闭回退提示条、刷新页面或切换仓库后仍可进入。
- 每条备份可预览原 HEAD、回退目标、原暂存区快照、关联自动储藏与恢复会影响哪些提交；支持恢复与删除。
- 恢复会校验当前 HEAD/分支/暂存区；工作区有未提交更改（hard）、暂存区改动或自动储藏已不存在时拒绝覆盖并说明原因，不会静默覆盖。
```

## 其它注意

- `RollbackBanner` 现在优先调用 `POST /api/recovery/restore`；若宿主还没注册恢复路由，会自动回退到旧的 `POST /api/rollback/undo`，因此即使只合 W2 代码未接线，原有撤销行为也不回归。
- 新建备份时 `rollbackTo` 会写入 `newIndexTree` 并追加在回执里（旧字段完全兼容）；`RollbackReceipt` 类型可选择性补 `newIndexTree?: string | null`（恢复中心自己的类型在 `src/lib/recoveryApi.ts`）。
- 如果 W1/W6 的 `server/git.mjs` 改动与 W2 的 3 个 hunk（import 行、`rollbackTo` 末尾、`undoRollback` 末尾）冲突，保留两边的 additive 改动即可。
