# W2-A6 提交签名与验证状态 — 交接说明

工作树：`.agents/worktrees/w2-a6-signing`；分支：`w2/a6-signing`；基线：`remediation/w1-w7` / `ae027c7`。

## 目标与验收对应

| 验收点 | 实现 |
| --- | --- |
| 显示签名配置可用性 | `GET /api/signing/config` 只读检查 `gpg.format` / `user.signingkey` / `commit.gpgsign`；“变更”页提交面板显示可用（复选框）或未配置提示（`[data-signing-state=unavailable]`） |
| 在已配置 GPG/SSH 密钥时提供签名提交选项 | #commit-sign 复选框，默认跟随 `commit.gpgsign`；仅 `available=true` 时发出 `sign` 字段 |
| 不托管私钥 | 只读 Git 配置；不读取、不保存、不上传私钥；响应不包含密钥材料 |
| 验证状态只由受控 Git 命令读取 | `git cat-file commit <hash>`（存在性/格式）+ `git log -1 --no-walk --format=%G?\x1f%GS\x1f%GK\x1f%GF\x1f%GT <hash>`（有效性），经 `runGit` 参数数组执行 |
| 区分签名存在 / 有效 / 无法验证 | `{ signed, status, code, reason }`：`none`（未签名）/ `valid`（仅 `G`）/ `invalid`（`B` 且校验器实际运行）/ `unverified`（`U/E/X/Y/R`、`N+存在签名`、校验器无法启动） |
| 未配置密钥时提示配置但不禁用普通提交 | 未配置时无复选框、显示 user.signingkey 指引；`canCommit` 逻辑不变，UI 不发送 `sign` 字段，`SIGNING_NOT_CONFIGURED` 只在显式 `sign:true` 时出现 |
| 签名失败不提交且保留输入 | Git 在签名失败时不会写入提交对象；UI `submitCommit` 的 catch 不清空标题/详情/签名勾选；测试断言 HEAD、提交数、输入值与勾选状态均保留 |
| 不改全局 git config | 签名模块只执行 `git config --show-scope --get-regexp` 读取；测试对临时 global config 与仓库 local config 做 SHA-256 前后对比 |
| 不联网查密钥 | 不调用 `gpg --recv-keys`、keyserver、GitHub API 或任何网络接口；SSH 验证只用本机 key 与 `gpg.ssh.allowedSignersFile`，GPG 用本机密钥环 |
| 文档与测试 | 本文件 + README 新章节；`scripts/test-w2-signing.mjs`、`scripts/ui-dom-signing.mjs` |

## 后端契约

### `GET /api/signing/config?path=…`

```json
{
  "signing": {
    "format": "openpgp | ssh | x509 | unknown",
    "available": true,
    "keySource": "signingkey | default | null",
    "defaultSign": false,
    "reason": "SIGNING_KEY_MISSING | UNSUPPORTED_SIGNING_FORMAT | INVALID_SIGNING_KEY | null"
  }
}
```

- `openpgp` 默认；`ssh` 必须显式设置 `user.signingkey`；`openpgp` 未设置 `user.signingkey` 但 `commit.gpgsign=true` 时 `available=true, keySource="default"`（Git 使用默认 GPG 密钥）；
- `x509` 与未知格式 `available=false, reason=UNSUPPORTED_SIGNING_FORMAT`；
- `user.signingkey` 含控制字符、超过长度上限，或 OpenPGP 格式下以 `-` 开头时 `INVALID_SIGNING_KEY`；
- 响应不包含任何配置值、路径或密钥内容。

### `GET /api/signing/verify?path=…&rev=…`

`rev` 必须是单个非空字符串（≤300 字符，经 `resolveCommit` 的 `--end-of-options` 解析）；重复参数 / 缺失 → 400 `INVALID_REVISION`，不存在 / 选项样式 / 超长 → 400/404 `INVALID_REVISION`。

```json
{
  "signature": {
    "hash": "<full sha>",
    "signed": true,
    "status": "none | valid | invalid | unverified",
    "code": "G | B | U | X | Y | R | E | N",
    "format": "openpgp | ssh | x509 | unknown | null",
    "signer": "a6@example.invalid | null",
    "keyId": "SHA256:… | null",
    "fingerprint": "SHA256:… | null",
    "trust": "fully | undefined | never | marginal | ultimate | null",
    "reason": "invalid | missing-key | untrusted | expired-signature | expired-key | revoked-key | verification-unavailable | null"
  }
}
```

状态映射：

| Git `%G?` | 条件 | status | reason |
| --- | --- | --- | --- |
| `G` | 签名存在且校验通过 | `valid` | `null` |
| `B` | 校验器确实运行 | `invalid` | `invalid` |
| `B` | stderr 表明无法启动校验器（cannot spawn / No such file 等） | `unverified` | `verification-unavailable` |
| `U` | 密码学签名存在，但签名者/密钥未受信任（例如 SSH 未配置可信 allowedSignersFile） | `unverified` | `untrusted` |
| `E` | 本机缺少公钥 | `unverified` | `missing-key` |
| `X` / `Y` / `R` | 签名过期 / 密钥过期 / 密钥吊销 | `unverified` | `expired-signature` / `expired-key` / `revoked-key` |
| `N` 且 `git cat-file commit` 含 `gpgsig` / `gpgsig-sha256` | 校验不可用（例如旧版 Git 或 ssh-keygen 缺失） | `unverified` | `verification-unavailable` |
| `N` 且无签名头 | 未签名 | `none` | `null` |

`signed` 与 `status` 分离：`signed=true, status=unverified` 表示“签名存在但无法验证”，UI 显示“已签名 · 无法验证”；`signed=false, status=none` 才是“未签名”。`git cat-file` 无法读取对象时返回 `signed=false, status=unverified, reason=verification-unavailable`（UI 显示“无法读取签名状态”）。

### `GET /api/commit?path=…&hash=…`

保持原返回结构，新增可选 `signature` 字段（与上表相同）；验证过程抛错时 `signature=null` 且不影响提交详情。类型上 `CommitDetail.signature?: CommitSignature | null`，旧调用方兼容。

### `POST /api/commit`

- 请求体新增可选 `sign: boolean`（必须是布尔值；`null`、字符串、数字 → 400 `INVALID_SIGN_OPTION`）；
- `true` → `git commit -S`；`false` → `git commit --no-gpg-sign`；省略 → 不加签名开关，完全沿用仓库原有 `commit.gpgsign` 行为（兼容旧客户端与 UI 无法读取签名配置的情况）；
- 显式 `sign:true` 但配置不可用 → 400 `SIGNING_NOT_CONFIGURED`（不调用 Git）；
- 任何环节的签名失败（显式或 `commit.gpgsign=true` 触发）→ 400 `SIGNING_FAILED`，`detail=null`，固定友好文案，不包含 git stderr / 路径 / 密钥；提交标题、暂存区、HEAD 均保持不变；
- 仍走现有 session-token 中间件与 `mutate` 仓库锁；UI 写请求走 `post → request → ensureSessionToken` 自动携带 `X-Gitrail-Token`（测试断言了该请求头）。

### 新增 / 变更错误码

`INVALID_SIGN_OPTION`（400）、`SIGNING_NOT_CONFIGURED`（400）、`SIGNING_FAILED`（400）、`SIGNING_KEY_MISSING` / `UNSUPPORTED_SIGNING_FORMAT` / `INVALID_SIGNING_KEY`（配置 `reason`，不是 HTTP 错误）。

## 安全边界与信任模型

1. **配置作用域**：`readSigningEntries` 用 `git config --show-scope --get-regexp '^(gpg\.|user\.signingkey$|commit\.gpgsign$)'` 读取所有作用域（含 `include`，`--show-scope` 把被 include 的值标为其来源作用域）。
   - `gpg.format`、`user.signingkey`、`commit.gpgsign` 按 Git 正常优先级取值（本地仓库的格式/密钥选择是用户显式配置，且只影响“是否提供选项 / 用哪个 key”）。
   - **外部程序与信任锚只采信 `system` / `global` / `command`**：`gpg.program`、`gpg.openpgp.program`、`gpg.x509.program`、`gpg.ssh.program`、`gpg.ssh.allowedSignersFile`。`command` 作用域来自 `-c` 或 `GIT_CONFIG_COUNT/KEY/VALUE` 环境（由启动 Gitrail 的用户控制）。
2. **命令级覆盖**（`buildSigningGuardArgs`，每次提交、每次验证都带上）：
   - `-c gpg.program=<trusted|gpg>`、`-c gpg.openpgp.program=…`、`-c gpg.x509.program=…`、`-c gpg.ssh.program=<trusted|ssh-keygen>`；
   - `-c gpg.ssh.defaultKeyCommand=false`；
   - `-c gpg.ssh.allowedSignersFile=<trusted|不存在的禁用路径>`（禁用路径位于随机 tmp 子目录，保证仓库本地的 allowlist 不会生效）。
   这样即使仓库本地 `.git/config` 或其 `include` 写入恶意 `gpg.ssh.program` / `gpg.program` / `gpg.ssh.defaultKeyCommand` / `gpg.ssh.allowedSignersFile`，签名与验证都不会执行它们，也不会把本地 allowlist 当成“已验证”。签名测试用“恶意 .cmd/.sh 程序写标记文件 + 本地 allowed_signers + core.hooksPath + defaultKeyCommand”验证标记文件始终不出现，且去掉全局 allowlist 后本地 allowlist 仍只得到 `unverified`。
3. **hooks / filters 边界不退**：`runGit` 原有 `BASE_ARGS`（`core.hooksPath` 指向不存在目录、`core.fsmonitor=false`）、`GIT_ATTR_SOURCE` 空树、`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、禁用 editor 等全部保留；签名提交同样不执行仓库 hooks（测试覆盖）。
4. **参数数组、无 shell**：所有 git 调用继续走 `runGit` 的 `spawn('git', [...BASE_ARGS, ...args])`；不拼接 shell 字符串。`signing.mjs` 中唯一的“命令值” `gpg.ssh.defaultKeyCommand=false` 只是配置值且被固定，不来自仓库输入。
5. **输入校验**：`rev` 严格类型/长度；`resolveCommit` 使用 `--end-of-options`；已解析 hash 再经 `/^[0-9a-f]{7,64}$/` 校验后才进入 `git log`；`sign` 只接受布尔值；`user.signingkey` 做控制字符 / 长度 / OpenPGP 前导 `-` 校验。
6. **隐私与错误**：`getSigningConfig` 不返回路径或配置值；`SIGNING_FAILED` / `SIGNING_NOT_CONFIGURED` 不含 `detail`；`verify` 返回结构化字段且在进入响应前剥离控制字符、限制长度（signer/keyId/fingerprint ≤ 200，trust ≤ 40）；`wrap` 全局错误处理仍会脱敏 sessionToken / URL 凭据 / home 路径。
7. **不联网**：签名与验证命令只操作本地 git 对象库、本机 keyring / allowed_signers；不调用 GitHub API、keyserver 或 `gpg --recv-keys`。注意：用户自己的 `gpg.conf` 若启用了 `auto-key-retrieve`，GPG 自身在验证缺钥匙的旧式签名时可能按其配置联网；Gitrail 不生成也不修改该配置，也不主动请求任何密钥。这是本地 GPG 配置的既有行为，需要绝对离线时请使用 SSH 验证或在 GPG 配置中关闭该选项。

## 前端集成点

- `src/types.ts`：新增 `SigningFormat`、`SigningConfig`、`SigningConfigResponse`、`SignatureStatus`、`SignatureReason`、`CommitSignature`、`VerifyCommitResponse`；`CommitDetail.signature?: CommitSignature | null`。
- `src/api.ts`：`commitChanges(path, message, amend = false, sign?: boolean)`（仅在布尔值时携带 `sign`）；新增 `signingConfig(path)`、`verifyCommit(path, rev)`。
- `src/lib/signing.ts`（新增）：`signingFormatLabel`、`describeSigningConfig`、`describeSignature`（中文文案 / 原因说明 / tooltip）。
- `src/components/CommitSignatureBadge.tsx`（新增）：`CommitSignatureBadge`，根元素带 `.commit-signature`、`data-signature-status`、`data-signature-reason`、`title`（签名者 / 指纹 / 信任 / Git 校验码）。
- `src/components/CommitDetailPanel.tsx`：在 `.detail-badges` 后按 `detail.signature` 渲染徽标（旧服务无该字段时不渲染）。
- `src/pages/ChangesPage.tsx`：挂载时和刷新（`version` / `tick` 变化）时调用 `signingConfig`；`#commit-sign` 复选框仅在 `available` 时出现，默认值跟随 `defaultSign`；未配置 / 不支持 / 读取失败显示 `role="note"` 提示且不影响提交；`submitCommit` 仅在 `available` 时传布尔 `sign`，失败 catch 只设置错误、不清空任何表单状态；成功 toast 在签名时为“已创建签名提交 …”。
- `src/styles/changes.css`：`.commit-signing__option`、`.commit-signing--note`；`src/styles/timeline.css`：`.commit-signature` / `__copy` / `__format` 与 `--valid/--invalid/--unverified/--none`。未新增 CSS 文件，因此 `main.tsx` 未改。

## 测试

- `node scripts/test-w2-signing.mjs` → `W2_SIGNING_OK checks=206`：纯函数映射全表（含 GPG `E/X/Y/R/U` 与 `B+spawn` 降级为 unverified）；未配置提示且普通提交成功；SSH 真实签名（`ssh-keygen` 生成临时 ed25519）与验证 `G`；未签名 `N`；篡改签名 `B/invalid`；无可信 allowlist `U/untrusted`；校验器缺失 `B→unverified/verification-unavailable`；`sign:false` 覆盖 `commit.gpgsign=true`、省略沿用配置、amend 签名；签名失败不移动 HEAD 且保留暂存区、错误无路径；本地恶意 gpg 程序 / defaultKeyCommand / allowedSignersFile / hooks 均不生效；HTTP 路由、session token（无令牌 403）、`sign` 严格校验、`INVALID_SIGN_OPTION`、`SIGNING_NOT_CONFIGURED`、`SIGNING_FAILED` 响应脱敏、`/api/commit` 内嵌 `signature`。全程使用临时 global config（`GIT_CONFIG_GLOBAL` + `GIT_CONFIG_NOSYSTEM=1` + `GIT_CEILING_DIRECTORIES`），不读写真实用户配置。
- `node scripts/ui-dom-signing.mjs` → `W2_SIGNING_UI_OK checks=51`：自起隔离端口服务与 `GITRAIL_DATA_DIR`，加载当前 `dist` 构建；覆盖未配置提示 + 普通提交、外部配置 SSH 后刷新出现复选框、勾选签名提交（断言请求体 `sign:true` 与 `X-Gitrail-Token`、提交详情出现“签名有效”与签名者 / 指纹）、去除 allowlist 后详情变为“已签名 · 无法验证”、破坏私钥后签名失败保留标题/详情/勾选且 HEAD 与提交数不变、取消勾选后普通提交成功。
- 共用验证：`npx tsc --noEmit`、`npm run build`、`node scripts/check-css.mjs` 以及既有 `npm test` 回归（见最终交付消息）。

## 已知限制 / 未覆盖

- 当前 Windows 环境没有可用的 `gpg` 可执行文件，因此 **真实 GPG 签名与 GPG 验证只做了配置检测 + 状态映射纯函数单测**（`G/U/E/X/Y/R/B/N` 及字段清理），没有真实 GPG 密钥环端到端用例；SSH 路径是真实签名/验证端到端覆盖。若 CI 有 gpg，可后续补一条 GPG 集成用例（思路：临时 `GNUPGHOME` + `--batch --passphrase ''` 生成密钥，经 `GIT_CONFIG_GLOBAL` 配置）。
- UI 自动化用 happy-dom，不是真实浏览器；未跑真实 Chrome 的 axe / 截图回归（新 UI 复用了现有 `.checkbox-row` 与新的 `role="note"` / `role="status"` 文本块，无新交互控件类型）。
- 验证结果不缓存：提交详情每次加载都会调用 `cat-file` 与（仅签名提交）`log %G?`；带大量签名提交的批量校验目前没有专门接口（仅在详情单条 + `GET /api/signing/verify`），时间线列表不批量显示签名状态（范围外）。
- SSH 签名不采用 `gpg.ssh.defaultKeyCommand`（安全边界：仓库本地可借此执行任意命令；全局默认命令也不在本次支持范围），必须设置 `user.signingkey`；`key::` 字面量 / 公钥路径需要 ssh-agent 里有对应私钥，否则会以 `SIGNING_FAILED` 提示失败且不提交。
- `gpg.ssh.allowedSignersFile` 只采信 system / global / command 作用域；仅在仓库本地配置 allowlist 的用户会看到“已签名 · 无法验证（untrusted）”，这是有意的防伪造边界（README 已说明配置到全局）。
- 带口令的私钥由 git/ssh-keygen/gpg 决定是否通过 agent 或 pinentry 交互；Gitrail 以非交互方式（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、无 TTY stdio）启动子进程，需要交互录入口令时表现为 `SIGNING_FAILED`（超时 120s）。
- GPG 自身的 `auto-key-retrieve` 配置理论上可能由 gpg 触发联网（见安全边界第 7 条）；Gitrail 侧无任何联网代码。

## 给 I1 的合并提示

- 新增文件：`server/signing.mjs`、`src/lib/signing.ts`、`src/components/CommitSignatureBadge.tsx`、`scripts/test-w2-signing.mjs`、`scripts/ui-dom-signing.mjs`、`docs/w2-a6-signing.md`。
- 共享文件均为小 hunk：
  - `server/index.mjs`：import signing 模块；`GET /api/commit` 附加 `signature`；`POST /api/commit` 校验并透传 `sign`；新增 `GET /api/signing/config` 与 `GET /api/signing/verify`（位于 `/api/commit` 路由之后、`/api/sequence/skip` 之前）；
  - `server/git.mjs`：仅 `commitChanges` 及其前面的 `isSigningFailureOutput`；动态 `import('./signing.mjs')` 以避免静态循环依赖；
  - `src/types.ts`：`CommitDetail` 加可选 `signature`，文件末尾追加签名相关类型；
  - `src/api.ts`：type import 追加两类型；`commitChanges` 增加第 4 参数；新增 `signingConfig` / `verifyCommit`；
  - `src/pages/ChangesPage.tsx` 与 `src/components/CommitDetailPanel.tsx` 可能与其他工作流（W3/W6 等）冲突：保留本分支的签名 state/effect、`#commit-sign` / `.commit-signing--note` 区块、`submitCommit` 的 `sign` 参数与 toast 文案、`CommitSignatureBadge` 渲染；
  - `package.json`：`test` 链尾追加 `scripts/test-w2-signing.mjs`，新增 `test:signing` / `test:ui:signing`，`test:ui:all` 尾部追加 `ui-dom-signing.mjs`；与其它工作流的脚本链冲突时取并集；
  - `README.md`：新增“提交签名与验证状态”章节、产品地图两行、路线图一行、安全边界两条、架构三行、接口一条、验证命令若干；与其他文档 hunk 合并即可。
- `src/main.tsx`、`src/App.tsx` 未修改。
- 既有测试兼容性：`npm test` 全链、`ui-dom-flow` / `ui-dom-mutate` 等既有 happy-dom 流程在集成时建议全部复跑；本分支仅运行了自有专项与所列共用检查（见交付消息）。
