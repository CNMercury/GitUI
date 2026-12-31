# Gitrail · 本地 Git 可视化工作台

> 把版本历史，变成一条看得见的航线。

Gitrail 1.5.5 是一套本地运行的 Git 可视化管理工具：用时间线整理提交历史，用可点击的节点回退版本，
用分支卡片管理分叉，用三栏工作区完成暂存、差异审阅与提交。界面完整中文化，仓库数据与本地历史留在本机，
由真实 Git CLI 驱动；本地功能不要求账号，GitHub 协作是可选连接。

## 验收当前源码

Windows 用户安装好 Git 和 Node.js（含 npm）后，可以双击项目根目录的 **[start-gitrail.cmd](start-gitrail.cmd)**。首次启动需要联网安装依赖。界面构建完成且服务就绪后，浏览器会打开本次启动的地址。请保持终端窗口开启，使用 `Ctrl+C` 停止服务。

也可以在项目根目录的终端运行以下命令。

```powershell
npm install          # 首次运行或依赖有变化时执行
npm start -- --open  # 在默认浏览器打开当前项目
```

- `npm start` 会检查前端源码和 `dist/` 的内容。源码更新、缺少文件或产物不匹配时，会自动执行与 `npm run build` 相同的类型检查和构建。省略 `--open` 可只在终端打印访问地址。直接运行 `node server/index.mjs` 会跳过构建检查。
- 默认从 4173 开始选择端口。不同构建、不同目录或独立版占用该端口时，使用终端打印的 **源码版** 地址。旧书签和已打开的标签页仍可能指向旧服务。用 `npm start -- --port 4390` 可固定端口，端口被占用时会提示失败。
- 持续修改源码时运行 `npm run dev`，打开 Vite 打印的 `http://127.0.0.1:5173/`。页面支持热更新，开发接口由同一次启动自动连接。
- 验收变更页时，打开有改动的仓库，点击“变更”（`#/changes`），关闭“自动换行”并选择含长行的文件。可以直接拖动差异区底部的横向滚动条。切换长短文件时，外框高度保持稳定，差异内容在面板内滚动。

## 运行已打包版本（Windows EXE，无需 Node.js）

**合并源码不会更新已经生成的 EXE。** `release/` 和 `dist/` 都是本地构建产物。要让 EXE 包含本次修改，需要在 Windows 上用 Node.js 24 运行 `npm run build:exe`，该命令会替换 `release/Gitrail.exe`。

**[release/Gitrail.exe](release/Gitrail.exe)** 是自包含的 Windows x64 可执行程序，已内嵌 Node 运行时、Express API、
全部前端资源与字体。也可以直接下载便携压缩包：`release/Gitrail-v1.5.5-win-x64.zip`。

1. 双击 **release/Gitrail.exe**（首次启动约需 1–2 秒）；
2. 程序只在 `127.0.0.1` 启动本地服务，并自动打开默认浏览器，默认地址为 `http://127.0.0.1:4173`；
3. 在起始页输入任意本地 Git 仓库路径（或从最近仓库选择），即可开始管理。
4. 保持控制台窗口打开；关闭它或按 `Ctrl+C` 即停止服务。

系统要求：Windows 10/11 x64，已安装 Git 2.35+ 且 `git` 在 PATH 中。程序未做商业代码签名，Windows SmartScreen
可能提示未知发布者，选择“更多信息 → 仍要运行”即可。

EXE 命令行参数：

```powershell
Gitrail.exe --port 4390      # 指定端口
Gitrail.exe --repo D:\src\my-repo   # 启动后直接打开仓库
Gitrail.exe --no-open        # 启动但不自动打开浏览器
Gitrail.exe --version        # 显示版本
Gitrail.exe --help           # 查看帮助
```

- 默认端口 4173 被其他程序占用时，会自动尝试后续端口；
- 从当前源码重新打包的 EXE 仅在构建和运行配置相符时复用已有服务。旧版 EXE 可能只检查版本号，建议先关闭旧窗口；
- EXE 运行状态保存在 `%APPDATA%\Gitrail\state.json`；“载入演示仓库”会在 `%APPDATA%\Gitrail\demo` 中生成演示仓库；
- 目标 Git 仓库原地使用，不会被复制或移动。

其他开发命令

```bash
npm run demo      # 可选：重建 Aster Notes 演示仓库（22 个提交 / 3 条分支 / 3 个标签）
npm run build     # TypeScript 类型检查 + 生产构建
npm run build:exe # 重新构建 release/Gitrail.exe（需要 Windows + Node 24）
```

## 1.5.5 体验与性能优化

- **页面按需加载**：除时间线与变更页外，其余页面改为独立代码块按需加载；首次打开只下载当前所需资源，失败时可单独重试加载。
- **长差异与时间线更流畅**：变更页的大 diff 仅渲染视口附近的差异行，支持跳转、搜索与键盘操作；时间线拆分加载逻辑，切换范围或搜索时取消过期请求并保留正在阅读的位置。
- **全历史搜索与自动刷新**：服务端为搜索增加按仓库版本隔离的分页缓存，并在请求关闭时取消 Git 读取；同一仓库的多个刷新监听共享文件监听器，使用尾沿去抖与最大等待，避免持续写入拖住刷新。
- **提交草稿与并发保护**：提交表单独立渲染，未提交的标题与说明保存在当前标签页会话中，可清空并撤销；提交、回退与储藏操作会校验目标 HEAD / 分支 / 储藏，目标已变化时拒绝覆盖并提示刷新。
- **启动与实例复用**：`npm start` 根据源码与构建产物摘要决定是否重新构建；打包版按构建、运行时、数据目录等指纹识别兼容实例，默认端口被占用时继续回退，使用 `--port` 固定端口时仍明确提示失败。

完整功能见“产品地图”和“更多能力”，安全边界与已知限制见后文。`release/` 中 1.5.2 及更早的压缩包保留为历史版本。

## 1.5.2 GitHub 连接持久化

- **账号授权与个人访问令牌都会持久化**：OAuth 设备码授权与个人访问令牌（PAT）验证通过后，写入本机数据目录的 `github-credentials.json`（源码模式为 `<仓库目录>/.gitrail/github-credentials.json`，EXE 模式为 `%APPDATA%\Gitrail\github-credentials.json`；POSIX 下权限 0600，Windows 继承用户目录 ACL，经临时文件原子替换；本地 JSON 文件未额外加密，依赖用户目录权限保护，请勿共享该数据目录）。重启 Gitrail 后自动恢复连接，无需再次授权或粘贴令牌。
- **断开连接清除本机凭据**：GitHub 账号卡片的“断开连接”会删除保存的令牌，不会在 GitHub 上撤销应用授权（账号授权需到 GitHub 设置 → Applications 自行撤销）。凭据失效时仍显示“已失效”并可通过“清除凭据”移除，不会静默当作已连接。
- **启动校验与安全边界**：只恢复形状合法的 `oauth` / `session` 凭据；每次读取仍会通过 GitHub `/user` 验证，失效令牌会被标记为无效。令牌不会进入 `state.json`、`/api/bootstrap`、`/api/health`、响应体、日志或 Git 配置；保存或清除失败会返回明确的错误并保持原有连接状态不变。

## 1.5.1 修复与起始页优化

- **仓库切换下拉框不再溢出屏幕**：菜单按视口实时计算位置与最大高度，上下左右都留在可视区域内；最近仓库较多时在菜单内部滚动，窄屏与低高度窗口同样可用。
- **可在已有项目文件的文件夹中新建仓库**：对非空目录也能就地执行 `git init`，不会移动、修改或覆盖已有文件，也不会额外写入 `README.md`；新建或原本为空的目录仍会创建 `README.md` 作为起点。目录已经是 Git 仓库时会明确提示直接打开，不会重复初始化。
- **起始页时间线图重绘**：统一 520×200 坐标系与等比缩放，修正标签压住分支线与节点的问题，`main` / `feature/export` / `v0.2.0` / 当前 HEAD 标签清晰分离；加入轻量的路径绘制与 HEAD 呼吸动画（遵循“减少动态效果”偏好）；801–1120px 宽度改为文案与图示并排，1366×768 与 1440×900 的桌面窗口无需滚动即可看到完整时间线图。

完整功能见“产品地图”和“更多能力”，安全边界与已知限制见后文。

## 1.5.0 GitHub 协作写操作与高级 Git

第二波在 1.4.0 基础上补齐了 GitHub 协作写操作与高级 Git 工作流：

- **PR 审阅与讨论**：PR 详情、文件 / 提交 / 评论分页、审阅结论、行内评论，以及讨论线程的解析、回复与分页；
- **PR 生命周期**：草稿切换、关闭 / 重开、合并方式选择、合并后的源分支清理与失败保护；
- **Issue 管理**：Issue 详情、评论、创建 / 编辑 / 关闭 / 重开，并在写操作前阻止把 PR 当作 Issue 处理；
- **Checks 与合并就绪**：Checks 与提交状态分页汇总，失败 / 超时 / 未知状态不会被误报为可合并；
- **高级 Git**：工作树、子模块、Git LFS 状态 / 获取 / 安全检出、交互式 bisect 向导、`--force-with-lease` 安全强推、提交签名与验证状态；
- **安全与交互收口**：URL 凭据校验、Git 属性与 hooks 执行边界、任务取消和并发保护、可访问性基线。

完整功能见“产品地图”和“更多能力”，安全边界与已知限制见后文。

## 1.4.0 GitHub Releases 产物与账号授权

- **发布 Release 及产物**：在 GitHub 页的“版本发布”卡片点击“发布版本”，填写版本标签、标题、发布说明（支持 Markdown），可选择目标分支、预发布与草稿，并一次选择多个本地文件（单个最大 512 MB）作为 Release 附件上传。创建成功后逐个上传产物并显示进度与已上传结果；上传失败时会保留已创建的 Release，可直接重试剩余产物。
- **向已有 Release 追加产物**：连接账号后可点击任意 Release 的“添加产物”，只上传附件，不会重复创建版本。Release 列表直接展示每个产物的名称、大小与下载链接。
- **账号授权连接（OAuth Device Flow）**：在“连接 GitHub”弹窗切换到“账号授权”，获取一次性用户码并在 GitHub 授权页面确认，即可完成连接，无需粘贴个人访问令牌。访问令牌保存在本机数据目录，重启 Gitrail 后仍保持连接；断开连接会清除本机保存的令牌，但不会在 GitHub 上撤销应用授权。
- **OAuth App 配置**：GitHub 的 Device Flow 需要一个 OAuth App 的 Client ID（不是密钥，可以公开）。可在弹窗里直接填写（保存在本机 Gitrail 状态的 `githubOAuthClientId`），或设置环境变量 `GITHUB_OAUTH_CLIENT_ID`；OAuth App 设置里需勾选 **Enable Device Flow**。默认申请 `repo read:user` 范围，可用 `GITHUB_OAUTH_SCOPE` 覆盖。
- **权限**：发布 Release 与上传产物需要目标仓库的 `Contents: Read and write`（fine-grained）或 `repo` 范围（classic）；OAuth App 的 `repo` 范围同样适用。个人访问令牌连接方式继续保留。

## Pull Request 详情、审阅与讨论（W2 G1）

- 在 GitHub 页的开放 Pull Request 列表点击“查看详情”，可阅读 PR 描述、分支、增删统计、变更文件逐行 diff、提交、审查结论、会话评论与行内讨论；匿名可读取公开仓库。
- 连接 GitHub 后可发表会话评论、提交审查结论（评论 / 批准 / 请求修改）、在 diff 的任意行添加行内评论、回复讨论，以及解决 / 重新打开讨论（经 GraphQL）。
- 行内评论始终携带 `commit_id`、`path`、`line`、`side`；无权限、缺凭据或行已失效时会明确提示并保留已填写的输入，不会自动重试写请求。
- 匿名读取讨论时无法获得 GraphQL 的已解决状态，评论通过 REST 分组展示（最多 300 条）；登录后显示真实解决状态与讨论串分页。

## Pull Request 合并、关闭与草稿（W2 G2）

- 详情页新增“合并与生命周期”面板：先展示可合并性（REST `mergeable` / `mergeable_state`）与登录后的 GraphQL `mergeStateStatus`、目标分支；合并就绪读取端点与 G4 Checks 共用（详见 `docs/w2-github-pr-lifecycle-contract.md`）。
- 合并前在确认区明确源分支 → 目标分支与合并方式（`merge` / `squash` / `rebase`），并携带当前 head SHA；支持关闭 / 重开 Pull Request、草稿 / 就绪切换。
- 405、409、分支保护（403）、422、限流或网络失败都不会乐观更新状态，错误显示在对应 `role="alert"` 区域并保留确认区；成功后刷新详情与列表。未实现 auto-merge、管理员绕过或检查重跑。
- 合并成功后单独提示是否删除源分支；删除前需二次确认，失败只重试删除，不会重复合并；fork 或无法确认归属的源分支不会自动删除。
- 写操作需要有效 GitHub 凭据与对应权限：合并/关闭/草稿切换需要 `Pull requests: Read and write`（fine-grained）或 `repo`（classic）；删除源分支还需要 `Contents` 写入权限，且受保护分支无法删除。

## 1.3.0 GitHub 推送与版本发布

- **推送当前分支**：GitHub 页显示当前分支到 GitHub 上游的同步状态（领先 / 落后 / 已同步）与未提交文件数；领先或尚未关联上游时可一键推送，首次推送自动设置上游。落后时普通推送会阻止并引导先获取、拉取；改写历史后可使用下方的安全强推。
- **安全强推（force-with-lease）**：仅对当前分支已配置的同名上游提供。确认窗口会展示将被覆盖的远端提交、远程跟踪引用与显式 lease（`--force-with-lease=<ref>:<expected-oid>`），勾选确认后才可执行；无上游或本地已包含全部远端提交时禁用。推送复用现有异步同步任务（可取消），GitHub HTTPS 远程继续只通过子进程临时环境传递令牌；若远端在确认后又有新提交，Git 会拒绝推送且不会自动重试。Gitrail 绝不使用裸 `--force`。
- **发布当前项目**：没有 GitHub 远程的仓库，连接账号后可在空状态打开“发布到 GitHub”弹窗，填写仓库名、简介与可见性（默认私有），一次性创建 GitHub 仓库、添加远程并推送当前分支。首次发布只推送当前分支；若创建成功但推送失败，会保留新远程并说明如何重试。
- **查看版本发布**：GitHub 页展示最近 10 个 GitHub Release 的版本名称、标签、作者、发布时间、附件数与草稿 / 预发布标记；无发布时提供创建入口，所有条目均可直达 GitHub。
- **推送凭据**：HTTPS 推送优先使用当前连接的 GitHub 账号令牌（令牌只通过子进程环境临时传递给 git 子进程，不写入 Git 配置）；若令牌无写入权限会回退到本机 Git 凭据。未连接账号时直接使用 `gh auth login` / 本机 Git 凭据完成推送；SSH 远程继续使用 SSH 密钥。
- **权限提醒**：推送需要对目标仓库的 `Contents: Read and write`；创建新仓库需要经典令牌的 `repo` 范围，或细粒度令牌的 `Administration` / `Repository creation` 写入权限（推送还要 `Contents` 写入）。

## 1.2.0 GitHub 协作

- **自动识别 GitHub 远程**：`origin`（或任意已配置远程）使用 `github.com` 的 HTTPS、SSH、`git://` 或 `git@github.com:owner/repo.git` 地址时，远程页会出现“GitHub 协作”入口；侧栏与命令面板也可直接进入 GitHub 页。
- **仓库动态**：展示仓库可见性、默认分支、语言、Star / Fork / Watch / 开放议题统计、最近推送时间，以及开放的 Pull Request 与 Issue（Issue 列表已过滤 Pull Request）。
- **创建 Pull Request**：选择本地源分支与目标分支，填写标题、描述，可创建草稿；后端通过 GitHub REST API 提交并自动刷新列表。源分支需要先推送到 GitHub。
- **三种连接方式**：
  1. 推荐在终端执行 `gh auth login`，Gitrail 会自动复用 GitHub CLI 的登录状态；
  2. 设置环境变量 `GITHUB_TOKEN` 或 `GH_TOKEN`；
  3. 在“连接 GitHub”弹窗粘贴个人访问令牌。令牌验证通过后保存在本机 Gitrail 数据目录的 `github-credentials.json`，重启后自动恢复连接；不会写入仓库、最近项目或浏览器存储，断开连接即清除。
- **凭据与权限**：公开仓库可匿名浏览；私有仓库、更高 API 配额与创建 Pull Request 需要 GitHub 凭据。Fine-grained token 需要目标仓库访问权、`Pull requests: Read and write` 与 `Contents: Read`；Classic token 使用 `repo` 范围（仅公开仓库时可用 `public_repo`）。
- **可理解的错误**：未连接/凭据失效、限流、无权限、仓库不存在、PR 已存在、没有新提交、源分支未推送等情况会在界面中说明；GitHub API 错误不会显示本地堆栈。
- **1.2.0 的范围**：仓库概览 + 创建 Pull Request；PR 详情、文件/提交/审查/评论/讨论读取与审查写操作已由后续 W2 G1 补充（见“Pull Request 详情、审阅与讨论”），PR 合并/关闭/草稿与合并后清理分支已由 W2 G2 补充（见“Pull Request 合并、关闭与草稿”），Issue 写入与详情已由 W2 G3 补充；标签/指派编辑、GitHub Actions、通知与 GitHub Enterprise Server 仍可继续在 GitHub 网站完成。 W2 G4 进一步补充了只读的 Checks / commit status 视图与合并就绪阻断原因（不重跑检查、不绕过分支保护）。


## 1.1.0 精细打磨

- **只读仓库提示**：打开当前环境不可写的仓库时（例如工作区被 DSH 沙箱限制），顶部会显示“当前仓库为只读”横幅和“重新检测”按钮；
  暂存/提交等写操作会收到明确的处理提示，而不是裸 `fatal` 文本。
- **时间线键盘导航**：焦点在提交行时，用 `↑` / `↓` / `Home` / `End` 切换版本并同步右侧详情，焦点跟随选择；
  采用 roving tabindex，Tab 不会在 22 个提交行间反复停留。
- **错误边界**：页面局部渲染异常时显示友好的恢复面板，不再整页白屏；仓库数据不受影响。
- **可访问性**：新增“跳到主要内容”skip link、只读状态 live region、更明显的 `:focus-visible` 焦点反馈与提示；
- **独立 EXE 体验**：SEA 单文件、内嵌资源、自定义应用图标与文件版本信息、自动打开浏览器、端口回退、当前构建实例探测与其他实例端口避让；
- **启动界面**：`--help` / `--version`、启动横幅（地址、数据目录、说明）与 `Ctrl+C` 停止提示；
- **文档与测试**：新增 readonly DOM 流程、键盘导航断言、EXE 构建流水线与发布说明。

## 提交签名与验证状态

- **签名配置可用性**：“变更”页的提交面板只读检查当前仓库有效的 Git 配置（`gpg.format`、`user.signingkey`、`commit.gpgsign`），显示 GPG / SSH 签名是否可用；配置了密钥时出现“使用 GPG/SSH 签名提交”复选框，并默认跟随 `commit.gpgsign`。未配置密钥、`user.signingkey` 无效或格式不是 GPG / SSH 时，只显示配置指引，**不会禁用普通提交**；
- **签名提交**：勾选后 `POST /api/commit` 携带 `sign: true`（取消勾选为 `false`，无法提供签名选项时不发送该字段，普通提交继续沿用仓库原有 Git 行为）；签名失败返回 `SIGNING_FAILED`，不创建提交、不清空提交标题 / 详情 / 签名选择，并给出可重试的友好提示；
- **验证状态**：提交详情面板单独展示“未签名 / 签名有效 / 已签名 · 无法验证 / 已签名 · 签名无效”，同时显示 GPG / SSH 格式、签名者（可用时）与详细信息。验证结果只来自受控 Git 命令：`git cat-file commit <hash>`（签名存在性与格式）和 `git log -1 --no-walk --format=%G?…`（有效性），不直接读取 `.git` 文件、不依赖 GitHub API；
- **不托管私钥、不改配置、不联网查密钥**：Gitrail 不保存、不上传、不回显私钥，只读取当前 Git 配置并交给本机 Git 使用现有 GPG 密钥环或 SSH 密钥；不会写入全局或仓库的 `git config`，不会执行 `gpg --recv-keys`、keyserver 查询或 GitHub 密钥查询。缺少公钥时显示“已签名 · 无法验证”，由用户自行导入公钥；
- **配置建议**：SSH 签名使用 `git config --global gpg.format ssh`、`git config --global user.signingkey <私钥或公钥路径 / key:: 公钥>`，并把允许签名者写入 `git config --global gpg.ssh.allowedSignersFile <文件>`（用 `email key` 格式，才能显示“签名有效”）；GPG 签名使用 `user.signingkey`（或 `commit.gpgsign=true` + GPG 默认密钥）。以上配置均由用户自己在 Git 中完成，Gitrail 不会代写；
- **限制**：仅支持 GPG（openpgp）与 SSH 提交签名，不支持 X.509 签名选项；SSH 签名必须设置 `user.signingkey`（有意忽略 `gpg.ssh.defaultKeyCommand`）；带口令的密钥依赖系统 ssh-agent / gpg-agent 与 pinentry；验证不做结果缓存，每次读取提交详情都会按当前本机配置重新校验。

## 产品地图

| 页面 | 能做什么 |
| --- | --- |
| **时间线** | SVG 提交轨道图、全部引用 / 当前分支范围、跨全部引用的全历史搜索（提交标题 / 说明 / 作者 / 短哈希 / 文件路径 / 分支 / 标签）、仅合并视图、加载更早提交；右侧提交详情包含父提交、文件统计、提交签名验证状态（未签名 / 签名有效 / 已签名·无法验证 / 签名无效）、逐行 diff、文件历史与逐行 Blame（从文件行进入）、回退、新建分支、拣选、还原、分离检出、创建标签、复制哈希；支持方向键切换版本；**二分查找向导**从明确的 good / bad 提交开始，逐步标记当前待测版本，显示剩余候选与预计步数，完成后展示首个坏提交、完整日志入口并可恢复原分支 |
| **工作台** | 当前分支与同步状态、HEAD 摘要、最近航线缩略图；**Git 数据流** 把 工作区 → 暂存区 → 本地版本 → 远程仓库 的状态连成一条可点击的路径；最近提交、活跃分支与快捷动作 |
| **变更** | 冲突 / 已暂存 / 未暂存分组，单文件与全部暂存/取消暂存，未跟踪文件，暂存前后 diff，按 hunk / 行选择暂存、取消暂存、丢弃，三方冲突工作台（逐块选择 ours / theirs / 两者都保留、残留标记提示），采用 ours / theirs 解决冲突，提交标题 + 详情 + amend，签名配置可用性提示与签名提交选项，Ctrl+Enter 提交 |
| **分支** | 本地 / 远程分支卡片，切换、合并到当前、变基当前到目标、重命名、安全或强制删除、从远程跟踪分支创建本地分支；领先 / 落后 / 已合并状态 |
| **标签** | 附注与轻量标签卡片、版本说明、查看目标提交、从此标签新建分支、删除标签 |
| **储藏** | 储藏当前更改（可包含未跟踪文件），查看逐行差异、应用、恢复并移除、删除；冲突会引导到变更页，储藏仍保留 |
| **工作树** | 列出同一仓库的主工作区与关联工作树（路径、分支、HEAD、锁定与工作区脏状态）；新建工作树时可选已有本地分支或新建分支（可选起点），切换窗口前给出明确提示；安全移除（脏 / 锁定需显式强制确认）与清理失效记录（prune）；拒绝移除主工作区或当前窗口工作树，支持含空格与中文的路径 |
| **远程** | 获取更新、快进拉取（`pull --ff-only`）、推送、安全强推（`--force-with-lease`，仅当前已配置同名上游）、添加/移除远程；展示 fetch/push URL、远程跟踪分支与上游状态表 |
| **Git LFS** | 检测本机 `git-lfs`；查看跟踪规则、已跟踪文件与缺失对象；安全获取缺失对象或“拉取并检出”（只替换未修改的 LFS 指针文件）；缺失依赖给出明确提示且不会自动安装；获取任务支持进度、取消与超时 |
| **子模块** | 展示 `.gitmodules` 与 gitlink（160000）状态、检出提交偏差与本地修改；显式初始化、更新、同步地址与移除；默认不递归，失败保留现场可重试；不会把 gitlink 当普通文件读取 |
| **GitHub** | 识别 GitHub 远程；展示仓库统计、开放 Pull Request / Issue、GitHub Releases（含产物名称、大小与下载链接）与 API 配额；通过账号授权（OAuth 设备码）或个人访问令牌连接账号，发布 Release 与上传/追加产物，推送当前分支、发布新仓库、创建草稿或正式 Pull Request；打开开放 Pull Request 的详情，读取描述、文件 diff、提交、审查结论、会话评论与行内讨论，支持发表评论、提交审查（评论/批准/请求修改）、行内评论、回复以及解决/重开讨论；支持合并（merge/squash/rebase）、关闭/重开、草稿/就绪切换以及合并后单独确认删除源分支；分页查看 Issue 详情与评论，并在登录后新建/编辑 Issue、维护标签与指派人、发表评论、关闭或重开 Issue（匿名可读公开仓库，写操作需要当前 GitHub 凭据） |
| **引用日志** | HEAD 的提交、切换、重置等移动记录；可把任意旧状态设为当前版本（同样有备份与撤销） |
| **命令面板** | `Ctrl + K` 打开，搜索页面、操作、提交（标题 / 说明 / 作者 / 短哈希 / 路径）、分支与标签（走全历史搜索，不受已加载的 80/100 条提交限制），方向键选择、Enter 执行、Esc 关闭；加载中、无结果与失败三种状态清晰可辨 |
| **外观** | 浅色 / 深色主题切换并记住偏好；窄屏下侧栏变抽屉，提交详情变右侧抽屉；支持 `prefers-reduced-motion` |

### 更多能力

- **Git LFS 状态与获取**：新增独立的 Git LFS 页面与 `server/lfs.mjs` 服务。检测 `git-lfs` 是否可用（未安装时返回明确提示，不崩溃、不自动下载或安装）；只读展示 `.gitattributes` 等属性源中的跟踪规则、当前检出的已跟踪文件与缺失对象，大仓库会限制返回数量并标注截断。`获取缺失对象` 仅执行 `git lfs fetch` 下载到本地缓存；`拉取并检出` 在下载后只替换工作区中仍为 LFS 指针的干净文件，本地修改过的文件会被跳过。获取任务复用共享任务注册表，支持进度、取消、超时与仓库级串行；不会上传对象、托管凭据、自动 `migrate` 或修改跟踪规则。**已知限制：** 变更页的暂存仍受 Git 属性安全边界保护（`GIT_ATTR_SOURCE` 为空树），不会运行仓库属性声明的 LFS clean 过滤器；需要编辑并提交 LFS 文件内容时，请先在终端执行 `git add` 再回到 Gitrail 提交。LFS 页面当前只负责状态、获取与安全检出，不在此修复范围内。
- **仓库接入**：输入路径自动识别仓库根目录、可从子目录打开；仓库切换器与最近仓库；初始化新仓库（可在已有项目文件的目录中就地初始化，保留已有文件）；克隆远程仓库；
- **一键回退**：时间线选中任意提交 → “回退到此版本” → 选择模式 → 确认；成功后顶部出现“撤销回退”；
- **安全恢复**：回退前创建内部引用 `refs/gitrail/backups/<timestamp>-<random>` 并保存原暂存区树；
  撤销会校验原分支、当前 HEAD 与工作区：彻底回退的撤销会恢复原始暂存区与回退前自动储藏的未提交更改；若回退后又有了新的历史变动或未提交改动，会自动拒绝覆盖并说明原因；回退回执按仓库保存在浏览器中，刷新后仍可撤销；
- **冲突流程**：合并 / 变基 / 拣选 / 还原发生冲突时，页面顶部显示操作横幅和冲突数量；可采用一侧解决，或在工作台对照 BASE / OURS / THEIRS 三方预览逐块选择；有残留标记或未选冲突块时文件行的“标记已解决”不会静默暂存；空提交可以显式跳过；
  - **交互式变基与提交历史编辑**：从时间线“交互式变基”按钮或提交详情菜单进入，选择最早要改写的提交，在待办列表中为每个提交设置 `pick` / `reword` / `squash` / `fixup` / `drop`，可拖动左侧手柄或用上移 / 下移按钮重排（上下按钮保留完整键盘等价操作），并可编辑改词与压缩后的提交信息。点击“预览变更”先查看将生成的提交历史与统计（不改动仓库），确认后才执行。运行前会把原 HEAD 备份到 `refs/gitrail/rebase-backups/…` 并写入仓库内恢复记录；冲突时顶部横幅显示“第 x/y 步”与当前动作，可继续、跳过或中止（中止恢复原 HEAD）；跳过 squash/fixup 组的组长会被拒绝，避免把后续提交并入更早提交；无冲突直达完成或经冲突继续/跳过完成后，可从完成面板恢复变基前状态。刷新页面或关闭完成面板后，时间线会显示持久备份入口，恢复中心也会列出变基备份，需二次确认后恢复（校验变基后 HEAD、分支与工作区）。仅支持线性历史（不含合并提交）且要求工作区没有未提交的改动，一次最多 120 个提交；

- **提交级操作**：拣选（合并提交取第一父主线）、还原（生成反向提交）、分离 HEAD 检出；
- **工作树管理**：侧栏“工作树”页展示 `git worktree list` 的路径、分支、HEAD、锁定原因与工作区更改统计；可在新工作树中新建分支（从 HEAD 或已有本地分支起步）或检出未占用的已有本地分支；创建 / 移除 / prune 都不切换当前窗口的仓库，只有确认“打开工作树”才会切换。主工作区与当前窗口工作树不可移除；脏工作树与锁定工作树需要强制确认（锁定需双重 `--force`）；目录缺失的记录只能通过 prune 清理且保留分支；失效且锁定的记录需先在终端执行 `git worktree unlock`；
- **二分查找（bisect）向导**：从时间线“二分查找”或顶部操作横幅进入；开始前保存原 HEAD / 分支并要求工作区干净，good / bad 必须从提交列表明确选择且 good 必须是 bad 的祖先；进行中的二分（包括在终端外部启动的）可继续或结束并恢复原分支；每一步只能标记当前 HEAD 对应的明确版本（good / bad / skip），标记前保持工作区干净以避免切换候选时覆盖更改；标记失败、冲突或重置被脏工作区阻塞时完整保留 `BISECT_*` 与 Gitrail 状态文件；完成后显示首个坏提交、可能范围与完整 `git bisect log`，取消、关闭向导或自动刷新不会丢失进度；尚未支持自定义 bisect 术语与按路径二分限制下的剩余估计（仍可继续标记与重置）；

- **导入演示数据**：Aster Notes 演示仓库包含真实分支、合并、标签、远程、储藏与未提交改动。

### 尚未支持的 Git 能力（路线图）

当前明确未提供：
Git hooks 管理；
多远程同步策略选择器、Git 凭据管理；未跟踪文件的交互式 `.gitignore` 生成；
X.509 提交签名、SSH `gpg.ssh.defaultKeyCommand` 签名方式、GPG/SSH 私钥托管与签名密钥生成/导入。


## 一键回退的三种方式

| 模式 | 分支指针 | 之后的改动 | 适合 |
| --- | --- | --- | --- |
| **保留更改到工作区**（推荐） | 移到目标提交 | 保留为未暂存文件 | 想回到旧版本检查，同时继续修改 |
| **仅移动分支指针** | 移到目标提交 | 保留在暂存区 | 想重新整理提交 / 拆分提交 |
| **彻底回退** | 移到目标提交 | 自动先存入“储藏”，再让工作区干净 | 想让工作区完全回到旧版本 |

回退前的 `HEAD` 会先存入内部安全引用（不会弄脏分支列表）。在第一次产生新的历史变动之前，页面顶部的
**撤销回退** 会恢复分支指针和原始暂存区（soft / mixed），彻底回退则在需要时从储藏恢复未提交改动。

## 安全边界

- 服务只监听 `127.0.0.1`，并校验 Host、Origin 与 Sec-Fetch-Site，拒绝跨站和伪装域名的请求；没有 Gitrail 账号系统、联网遥测或 Gitrail 云端存储；最近仓库写在 `.gitrail/state.json`（EXE 为 `%APPDATA%\Gitrail\state.json`），主题偏好、回退回执写在浏览器 `localStorage`；
- 写接口使用每次启动随机生成的本地会话令牌：`GET /api/bootstrap` 同源返回 `sessionToken`，所有非 GET/HEAD/OPTIONS 的 `/api` 请求必须携带 `X-Gitrail-Token`（或 `Authorization: Bearer`）；校验发生在任何 JSON/原子上传解析之前，缺少或错误令牌返回 403 `SESSION_TOKEN_INVALID`，令牌只驻留进程内存；
- GitHub 协作是可选功能：只有打开 GitHub 页、连接账号、创建或查看 Pull Request / 版本发布，或确认推送、发布时，服务端才会请求 `api.github.com` 或 `github.com`；公开仓库可以匿名读取，要写入 GitHub 必须由用户提供凭据；
- 普通 Node / SEA 模式下，Gitrail 不会把 GitHub 令牌写入日志、`state.json`、仓库或 Git 配置：`GITHUB_TOKEN` / `GH_TOKEN` 来自环境，`gh` 凭据由 GitHub CLI 管理；弹窗中的个人访问令牌与 OAuth 设备码换取的访问令牌保存为本机数据目录的 `github-credentials.json`（POSIX 下权限 0600，Windows 继承用户目录 ACL，经唯一临时文件原子替换，仅当前用户可读；本地 JSON 未额外加密，请勿共享该数据目录），重启 Gitrail 后自动恢复，断开连接即删除该文件；`/api/bootstrap`、`/api/health`、错误响应与 GET 响应都不会返回令牌。调用 REST API 时通过 `Authorization` 头发送，推送到 github.com 的 HTTPS 仓库时仅通过子进程环境临时传递 Basic 认证头，不写入 Git 配置、URL 或命令参数；可选的 Git 文件桥（`GITRAIL_GIT_BRIDGE_DIR`）不接受认证凭据：桥接模式不生成令牌 Git 配置、拒绝凭据类环境变量，推送回退到本机 Git 凭据，请求文件中不会出现明文令牌；
- OAuth 授权按 GitHub Device Flow 进行：在 GitHub 的授权页面确认用户码后，访问令牌保存在本机数据目录并在启动时自动恢复；断开连接不会在 GitHub 端撤销授权，可到 GitHub 设置 → Applications 中撤销；
- OAuth 设备流按 `flowId` 独立跟踪：同一流的并发轮询会合并为一次令牌交换，取消、断开连接或另一条流先完成时，迟到的令牌响应不会再安装或覆盖当前会话；`state.json` 的读改写在进程内串行并用独占锁跨进程串行，经唯一临时文件原子替换；
- Release 产物以原始二进制请求体上传到 GitHub 的 `uploads.github.com`，不经过第三方服务，单个文件上限 512 MB；
- Release 产物上传在读 body 前完成令牌与大小校验，`req` 作为有界的字节流直接交给 `fetch` 转发（不再用 `express.raw` 整段缓冲）；已知超限的 `Content-Length` 在未读取 body 时即返回 413；
- `/api/diff` 只读取当前变更列表中的文件，拒绝 `.git` 内部路径、符号链接与指向仓库外的实际路径；
- 所有 Git 调用使用参数数组（`execFile`）或等价的 spawn 参数传递，不拼接 shell 字符串；
- Git LFS 安全边界：只允许只读的 `git lfs version` / `track` / `ls-files`（旧版纯文本回退会读取 `git lfs env` 的本地对象目录判断缺失，不返回该绝对路径）与参数数组形式的 `git lfs fetch`；不安装、不上传、不迁移、不修剪；`pull` 不调用会绕过属性边界触发仓库本地 `filter.lfs.*` 的 `git lfs pull/checkout`，而是只替换工作区中未修改的 LFS 指针文件（跳过符号链接、仓库外路径、`.git`/`.gitrail` 和本地修改文件）；仓库本地配置的 `lfs.standalonetransferagent` 与 `lfs.customtransfer.*.path` 会被拒绝并在页面告警，避免执行任意传输代理；LFS 路由错误统一脱敏绝对路径、凭据与堆栈；
- 所有 Git 调用都在命令级覆盖 `core.hooksPath`（指向不存在的位置）与 `core.fsmonitor=false`，并给提交详情 diff 加 `--no-ext-diff --no-textconv`：即使仓库本地配置了恶意 hooks、fsmonitor 或 textconv 命令，Gitrail 也不会执行；
- 子模块操作同样继承上述边界：`.gitmodules` 中的地址只允许 HTTPS / HTTP / SSH / Git / file、SCP 形式与 `./` `../` 相对地址，拒绝 `ext::` 等 remote helper，并在更新时用 `GIT_ALLOW_PROTOCOL` 收紧协议；更新固定显式 `--checkout`，不会执行 `.gitmodules` / `.git/config` 中的自定义 update 命令；默认不递归，子模块有未提交修改时拒绝更新/非强制移除并保留现场；更新失败保留已有检出，修复地址或网络后可重试；`remove` 需要确认，脏子模块需要显式强制确认；
- 提交签名与验证同样只在受控 Git 命令中进行：配置读取使用 `git config --show-scope --get-regexp`，签名存在性使用 `git cat-file commit`，有效性使用 `git log -1 --no-walk --format=%G?…`；签名 / 验证命令在命令级用 `-c` 固定外部程序与信任锚，只采信 system / global / command 作用域的 `gpg.program`、`gpg.openpgp.program`、`gpg.x509.program`、`gpg.ssh.program`、`gpg.ssh.allowedSignersFile`，仓库本地（含 include）的 `gpg.*` 程序与 `gpg.ssh.defaultKeyCommand` 一律被覆盖为默认程序 / 禁用命令 / 不可读的 allowlist 路径，防止恶意仓库借签名或验证执行任意程序或伪造“已验证”；签名提交与普通提交一样不执行仓库 hooks / filters；`POST /api/commit` 的 `sign` 只接受布尔值（否则 400 `INVALID_SIGN_OPTION`），错误的签名配置返回 `SIGNING_NOT_CONFIGURED`，失败返回 `SIGNING_FAILED` 且不回显 git 原始 stderr、密钥材料或绝对路径；

- 错误响应不返回内部堆栈；未预期异常统一为通用 500，Git 错误和 API 错误中的 URL 凭据、Authorization/Bearer 头与 GitHub 令牌会被脱敏后再返回；
- 写入型操作按仓库串行排队，减少多个按钮并发导致的索引锁冲突；
- 危险动作（丢弃改动、删除未跟踪文件、删除分支/标签/远程、中止冲突操作）都要求确认；
- 工作树写操作（create / remove / prune）同样要求会话令牌并按仓库排队：只接受绝对路径（可含空格与中文、可 `~` 展开），拒绝已存在、位于现有仓库/工作树内部或含控制字符的路径；主工作区与当前窗口工作树始终拒绝移除；脏 / 锁定状态需要显式强制确认，缺失目录只能 prune；错误信息不回显绝对路径、令牌或堆栈；
- 拉取固定 `--ff-only`，不会在背后制造合并提交；普通推送在落后于远程时被禁用，GitHub 页普通推送拒绝非快进更新；安全强推只针对当前分支已配置的同名上游，必须由用户勾选确认后以显式 `--force-with-lease=<ref>:<expected-oid>` 执行（lease 来自最近一次获取的远程跟踪引用，若未获取则要求先获取），展示将被覆盖的远端提交与完整 lease，无上游或无需强推时禁用，失败不自动重试，且绝不使用裸 `--force`；

- “发布到 GitHub”只在用户打开弹窗并确认后创建仓库，默认私有；创建成功但推送失败时会保留已添加的远程，便于修复凭据后重试；
- 回退 `hard` 前自动把未提交更改（包括未跟踪文件）存入一条新储藏；发生冲突会留下可恢复现场；
  - 交互式变基前创建 `refs/gitrail/rebase-backups/…` 备份并在仓库内持久记录原分支与变基后 HEAD；只允许干净工作区与线性历史，冲突时可继续 / 跳过 / 中止，中止会恢复原 HEAD；刷新后可从时间线入口或恢复中心发现备份，确认恢复前会校验当前 HEAD、原分支并拒绝覆盖未提交的改动；
- 打开不可写仓库时显示只读横幅；权限失败返回 `REPO_PERMISSION_DENIED` 和处理指引。

## 快捷键

| 按键 | 动作 |
| --- | --- |
| `Ctrl + K` / `⌘K` | 打开或关闭命令面板（输入框聚焦时同样生效；模态框打开时不抢占） |
| `↑` `↓` / `Home` `End` | 时间线提交列表切换选中版本（焦点在提交行时） |
| `↑` `↓` / `Enter` / `Esc` | 命令面板选择、执行、关闭 |
| `Ctrl + Enter` | 在“变更”页提交表单内提交 |
| `Esc` | 关闭模态框、下拉菜单；焦点回到触发按钮 |

## EXE 的构成与数据位置

Gitrail.exe 使用 Node.js 24 的 **Single Executable Application（SEA）** 机制构建：

- 约 89.9 MB 的单文件，内含 Node 24 运行时、Rollup 打包后的 Express 服务（约 1.63 MB）以及 29 个内嵌资源（14 个 JS 分块、CSS、12 个字体、favicon 与 index.html）；
- 生产前端首屏约 466 KiB JS + 304 KB CSS，所有 JS 分块合计约 785 KiB；字体全部本地内嵌，非首屏页面按需加载，只有使用 GitHub 功能时才请求 GitHub API；
- 应用图标与版本资源：`assets/gitrail.ico`、ProductName `Gitrail`、FileVersion `1.5.5.0`；
- 源码模式数据目录：`<仓库目录>/.gitrail/`；EXE 模式：`%APPDATA%\Gitrail\`；也可用 `GITRAIL_DATA_DIR` 覆盖；
- GitHub 登录凭据：数据目录下的 `github-credentials.json`（个人访问令牌或 OAuth 访问令牌，仅由 Gitrail 服务端读取；断开连接会删除）；`state.json` 只保存最近仓库与 OAuth Client ID 等非令牌状态；
- 演示仓库：源码模式在项目根目录；EXE 模式在 `%APPDATA%\Gitrail\demo\`。

## 架构

```text
src/                    React 19 + TypeScript 前端
  pages/                时间线、工作台、变更、分支、标签、储藏、远程、GitHub 协作、引用日志、起始页
  components/           Graph / DiffView / 详情面板 / 命令面板 / 模态框 / 侧栏 / 顶栏 / 错误边界 / 只读横幅
  context/AppContext    仓库状态、主题、导航、提示、模态框等共享约定
  lib/                  Git 图布局、unified diff 解析、日期/作者头像格式化、hooks、签名状态文案（signing.ts）
  styles/               设计令牌与分模块原生 CSS（浅/深两套主题）
server/                 Express 5 + 原生 ESM
  git.mjs               全部 Git CLI 能力 + 可写性探针 + 错误翻译
  submodules.mjs        子模块状态/偏差/本地修改检查与显式 init/update/sync/remove（参数数组、无 shell）
  bisect.mjs            二分查找向导的独立 Git 服务模块：状态读取 / 显式版本校验 / 完成结果持久化 / 安全重置
signing.mjs           提交签名配置检测、签名受控命令参数、提交签名验证与状态分类

  github.mjs            GitHub 凭据发现、REST 适配、OAuth 设备码、Releases 与产物上传、PR 创建、推送/发布与错误映射
  lfs.mjs               Git LFS 检测、只读状态、参数数组 fetch、安全指针检出与自定义传输代理拦截
  github-url.mjs        GitHub 远程 URL 解析（HTTPS / SSH / SCP 形式）
  repos.mjs             初始化 / 克隆仓库
  state.mjs             最近仓库状态与 OAuth Client ID 持久化（损坏文件备份隔离并提示）
  security.mjs          启动会话令牌、常量时间比较、URL 凭据检查与错误文本脱敏
  worktrees.mjs         工作树服务与路由：列表状态、创建、安全移除、prune、路径校验与错误脱敏

  index.mjs             本地 REST API、嵌入式静态资源、端口回退、启动器
  paths.mjs / version.mjs  源码与 SEA 模式路径适配 / 版本号
scripts/
  seed-demo.mjs, demo-lib.mjs   重建演示仓库（Aster Notes）
  build-ui.mjs          TypeScript 转译 + Rollup 打包 + 字体/CSS/HTML 生成（不依赖 esbuild 子进程）
  build-server.mjs      用 Rollup 把服务端打包成 CJS SEA 入口
  prepare-sea.mjs       生成 sea-config.json（29 个内嵌资源）
  build-exe.mjs         一键：UI → server bundle → SEA blob → 图标/版本 → postject → SHA256
  make-icon.py          Pillow 生成 256px 图标与多尺寸 .ico
  test-backend.mjs      后端 Git 行为测试（在 .test-sandbox 副本中运行）
  test-rebase.mjs       交互式变基专项后端测试（Todo / 预览 / 冲突继续跳过中止 / 备份恢复）
  test-github.mjs       GitHub 适配层测试（模拟 REST 响应，不触网）
  test-security.mjs     W1 安全边界：令牌/流式上传/hooks/fsmonitor/OAuth 并发/state 并发/bridge/脱敏/Vite 代理
  test-submodules.mjs   A2 子模块专项：缺失 .gitmodules、URL/路径校验、锁、网络失败重试、脏修改、移除与 hooks/filters 边界
  ui-dom-submodules.mjs A2 子模块 happy-dom 界面流程（自带临时服务，不触碰 4173）
  test-lfs.mjs          Git LFS 专项：缺失依赖/状态/缺失对象/fetch 进度与取消超时/安全检出/安全边界/HTTP API

  ui-dom-*.mjs          以 happy-dom 驱动真实构建产物的界面交互测试
  ui-dom-lfs.mjs        Git LFS 页面 happy-dom 回归：状态、缺失对象、进度取消、安全拉取与缺失依赖提示
  test-w2-signing.mjs   提交签名专项后端测试：配置可用性/签名/验证状态/本地配置隔离/HTTP 鉴权

  git-worker.ps1        可选：Node 无法创建子进程的受限宿主使用的 Git 文件桥 worker
assets/                 浏览器/Windows 图标源文件
build-exe/              EXE 构建中间产物
release/                Gitrail.exe、便携 ZIP、README.txt、SHA256SUMS.txt
demo-repo/              Aster Notes 演示仓库（真实分支、合并、标签、远程、未提交改动）
demo-origin.git/        演示仓库的本地裸远程
dist/                   已构建前端（npm start 会检查并按需更新）
```

### 后端接口概览

均为同源 `/api` JSON 接口，错误统一返回 `{ error, code, detail }`。`GET /api/bootstrap` 额外返回本次进程的 `sessionToken`；若 `state.json` 损坏，原文件会备份为 `state.json.corrupt-*` 隔离，并返回 `stateNotice` 提示（不会静默清空）。所有非 GET/HEAD/OPTIONS 的 `/api` 请求都需要带 `X-Gitrail-Token` 请求头（未带或错误返回 403 `SESSION_TOKEN_INVALID`）。

- 仓库：`POST /api/repos/open|init|clone|demo`、`GET /api/repo`、`GET /api/bootstrap`；`GET /api/repo` 同时返回 `capabilities`（统一的按钮可用性模型：每个动作是否可用及不可用原因）；
- 异步任务：`POST /api/sync`（支持 `action=fetch|pull|push|force-push`，其中 `force-push` 必须同时携带 `confirm=true` 与 `expectedOid`）与 `POST /api/repos/clone` 返回 `202 { taskId, task }`；`GET /api/tasks/:id` 查询结果，`POST /api/tasks/:id/cancel` 取消并等待子进程树结束；拉取的网络 fetch 阶段可取消，已进入本地 fast-forward 的临界阶段会通过 `cancellable=false` / `phase=local-fast-forward` / `phaseMessage` 明确告知不可取消，取消接口返回 `cancelOutcome=not-cancellable`，该阶段会完成并如实记为 succeeded（若真实失败则记为 failed 而不是 cancelled）；克隆先写入同目录的私有 `.gitrail-clone-*` 暂存目录，成功才发布到目标路径；`GET /api/tasks?path=…` 列出最近任务。任务状态为 `running | succeeded | failed | cancelled`；同步失败/取消后新出现的 Git 锁与临时对象只记录为待检查候选，不自动删除（不能证明属于本任务）；
- Git LFS：`GET /api/lfs/status?path=…` 返回 `available`/`version`、跟踪规则、已跟踪文件、缺失对象、远程名称、截断信息与告警（缺失依赖返回 200 且 `available:false`）；`POST /api/lfs/fetch` 与 `POST /api/lfs/pull`（`{ path, remoteName? }`）经会话令牌校验和远程/输入校验后返回 `202 { taskId, task }`，共用 `/api/tasks/:id` 查询进度与取消；`pull` 的安全检出结果包含 `checkedOut/skipped/unresolved`。
- 自动刷新：`GET /api/events?path=…` 是 SSE 流，文件监听经 250ms 尾沿防抖、1200ms 最大等待后推送 `repo-changed` 事件；运行期监听错误会发送 `watch-error` 并带退避重启，恢复后补发一次刷新；前端再以 300ms 防抖合并刷新；后台刷新不替换时间线或禁用正在输入的搜索框，旧搜索/文件历史请求使用 `AbortController` 取消并以原始分页游标避免重复或漏页；

- 读取：`GET /api/history`、`/api/commit`、`/api/status`、`/api/diff`、`/api/branches`、`/api/tags`、`/api/remotes`、`/api/stashes`、`/api/stashes/diff`、`/api/reflog`；
- 安全强推预览：`GET /api/sync/force-preview?path=…` 返回当前分支已配置同名上游的显式 lease（ref / oid / `--force-with-lease=…`）、远端与本地提交，以及将被覆盖的远端提交列表；无上游、上游不存在或分支不一致时返回明确错误；
- 全历史搜索与文件追溯：`GET /api/search`（`q`、`scope=all|current`、`limit`、`skip`，返回提交、分支、标签、作者、路径命中与分页信息）、`GET /api/file-history`（`file`、`rev` 或 `all=1`、`follow`、`limit`、`skip`；默认跟随重命名）、`GET /api/blame`（`file`、`rev`，逐行返回提交、作者、时间与内容）；
- 写入：`POST /api/stage|unstage|discard|commit|rollback|rollback/undo`、`/api/branches/*`、`/api/conflicts/resolve`、`/api/sequence/continue|skip|abort`、`/api/commits/cherry-pick|revert`、`/api/tags/*`、`/api/remotes/*`、`/api/sync`、`/api/stashes/*`；
- 交互式变基：`GET /api/rebase/range?base=…`（候选范围与阻碍）、`GET /api/rebase/backups`（持久列出变基备份、恢复保护提示与可恢复状态）、`POST /api/rebase/preview`（校验 Todo 并预测结果，不改仓库）、`POST /api/rebase/start`（执行，冲突返回 409 `CONFLICT`）、`POST /api/rebase/recover`（按备份引用恢复变基前状态）。
- GitHub：`GET /api/github/overview`（返回 `remote`、`auth`、`oauth`、仓库、Pull Request、Issue、`releases`（含每个产物的 `assets` 名称、大小与下载链接）、配额与可展示的 `error`）；`POST /api/github/session`（验证个人访问令牌并保存到本机 `github-credentials.json`）、`/api/github/disconnect`（清除当前会话与本机凭据）、`/api/github/pulls`（创建 Pull Request）、`/api/github/push`（推送当前分支并设置上游）、`/api/github/publish`（创建新仓库并推送当前分支）、`/api/github/releases`（创建 Release）、`/api/github/releases/assets?path=…&releaseId=…&name=…`（以原始二进制请求体上传产物，最大 512 MB）、`/api/github/oauth/start|poll|cancel`（OAuth Device Flow：获取设备码、轮询令牌、取消；只允许最新启动的流生效，旧流迟到的轮询结果会被丢弃，界面展示的权限范围与 `oauth.scope` 一致）；OAuth 轮询完成与 `/api/github/session` 成功后都会把令牌写入本机 `github-credentials.json`，启动时读取恢复；`/api/github/disconnect` 同时清除内存与本机凭据。
- GitHub PR 审阅（W2 G1）：`GET /api/github/pulls/:number`（详情聚合）、`GET /api/github/pulls/:number/files|commits|reviews|comments|threads`（分页/游标）、`POST /api/github/pulls/:number/reviews|comments|review-comments`、`POST /api/github/pulls/:number/review-comments/:commentId/replies`、`POST /api/github/pulls/:number/threads/:threadId/resolve`；完整字段、错误码与匿名/登录差异见 `docs/w2-github-pr-contract.md`。
- GitHub Checks 与合并就绪（W2 G4）：`GET /api/github/pulls/:number/checks?path=…&page=…&perPage=…`（只读汇总当前 PR 最新提交的 Checks 检查与 commit status；Checks 每个名称、提交状态每个 context 取最新一项；成功/失败/进行中/跳过/中性/未知统一计数；列表分页读取并始终汇总所有页；匿名/权限不足/超时/解析失败降级为“未检查”而非通过）；完整字段、降级矩阵、合并就绪阻断 contract 与给 I1/G2 的集成点见 `docs/w2-g4-checks-contract.md`。

- GitHub Issue：`GET /api/github/issues?path=…&state=open|closed|all&page=…&per_page=…`（分页 Issue 列表，过滤 Pull Request）、`GET /api/github/issue?path=…&number=…`（Issue 详情）、`GET /api/github/issue/comments?path=…&number=…&page=…&per_page=…`（分页评论）、`GET /api/github/issue-options?path=…`（仓库标签与可指派成员）；写入（需要连接 GitHub 且具备目标仓库 Issues 读写权限或 repo 范围）：`POST /api/github/issues`（新建）、`POST /api/github/issue/update`（仅更新提交的标题/正文/状态/标签/指派人字段）、`POST /api/github/issue/comments`（发表评论）。匿名仅可读取；失败保留前端草稿，403/404/422/限流返回可操作的中文说明。
- 子模块：`GET /api/submodules?path=…`（`.gitmodules`、gitlink、检出/提交偏差/本地修改/地址不一致/操作锁）；`POST /api/submodules/init|update|sync|remove`（显式操作；`update` 默认不递归，可显式 `recursive: true` 递归更新已初始化的嵌套子模块；`remove` 使用 `submodulePath`，脏子模块需要 `force: true`）。
- 提交签名与验证：`GET /api/signing/config?path=…` 返回 `{ signing: { format, available, keySource, defaultSign, reason } }`（只读 Git 配置）；`GET /api/signing/verify?path=…&rev=…` 返回 `{ signature: { hash, signed, status, code, format, signer, keyId, fingerprint, trust, reason } }`，`status` 为 `none | valid | invalid | unverified`；`GET /api/commit` 的返回额外内嵌 `signature`（校验失败时为 `null`，不影响提交详情读取）；


`GET /api/repo` 的返回包含 `writable`（在 `.git` 中创建并删除一个探针文件的真实可写检测）。

## 验证

```bash
npm run demo                 # 干净 checkout 先补齐 gitignored 的 demo-repo / demo-origin.git
npm test                     # 后端总回归，22 个套件
npm run build                # tsc --noEmit + 生产 UI 构建
node scripts/check-css.mjs   # CSS 解析
# 在另一个终端运行 npm start，将下方端口替换为本次启动的实际端口
UI_TEST_BASE=http://127.0.0.1:4173 npm run test:ui:all     # 21 条 happy-dom 界面流程
npm run test:ui:a11y         # 自启隔离服务，检查 Chrome 布局、滚动和可访问性
```

2026-12-28 在 Windows 源码环境验证 1.5.0 发布候选：`npm test` 的 22 个后端/后段专项套件（4855 项）通过；`npm run test:ui:all` 的 21 条界面流程（1372 项）通过；`npm run test:ui:a11y` 的真实 Chrome E2E 177 项通过；`npm run build`、`npm run build:exe` 与 `node scripts/check-css.mjs` 通过。生成后的 1.5.0 EXE 通过 `--version`、文件版本元数据、隔离端口启动（`/api/health` 返回 `version=1.5.0`、`bundled=true`）与 ZIP 解压哈希校验。真实 Chrome 在 640 / 390 CSS px 下遍历主要页面无横向页面溢出，axe 无新增违规（timeline 的既有 `label-content-name-mismatch` 基线保留）；200% 场景使用 640 CSS px 等效布局，不是浏览器缩放菜单。

2026-12-29 在 Windows 源码环境验证 1.5.1 发布候选：`npm test` 的 22 个后端/后段专项套件（4865 项）通过；`npm run test:ui:all` 的 21 条界面流程（1372 项）通过；`npm run test:ui:a11y` 的真实 Chrome E2E 177 项通过；`npm run build`、`npm run build:exe` 与 `node scripts/check-css.mjs` 通过。真实 Chrome 验证：1440×900、1366×768、1280×720、1024×768、390×844 与 390×360 等视口下仓库切换菜单始终留在视口内、内容较多时在菜单内滚动；在包含 `package.json`、`src/index.js` 与既有 `README.md` 的目录中经起始页“新建仓库”成功就地初始化，已有文件内容原样保留且未额外写入 README，再次初始化同一目录会提示已存在 Git 仓库；起始页时间线图在 1920×1080 至 900×800 的桌面/平板布局中标签无重叠，1366×768 与 1440×900 完整可见。生成后的 1.5.1 EXE 通过 `--version`（1.5.1）、文件版本元数据（1.5.1.0）、隔离端口启动（`/api/health` 返回 `version=1.5.1`、`bundled=true`）、内置界面三项修复的 Chrome 复测与 ZIP 解压哈希校验。

2026-12-29 在 Windows 源码环境验证 1.5.2 发布候选：`npm test` 的 22 个后端/后段专项套件（4915 项）通过；`npm run test:ui:all` 的 21 条界面流程（1372 项）通过；`npm run test:ui:a11y` 的真实 Chrome E2E 177 项通过；`npm run build`、`npm run build:exe` 与 `node scripts/check-css.mjs` 通过。新增的 GitHub 凭据持久化测试覆盖个人访问令牌与 OAuth 设备码授权落盘、重启恢复、断开清除、损坏/不可读文件回退、保存/清除失败保护与 POSIX 文件权限；隔离服务测试确认保存的令牌不会出现在 `/api/bootstrap`、`/api/health` 与 `state.json`。生成后的 1.5.2 EXE 通过 `--version`（1.5.2）、文件版本元数据（1.5.2.0）、隔离端口启动（`/api/health` 返回 `version=1.5.2`、`bundled=true`）与 ZIP 解压哈希校验；在隔离数据目录预置 `github-credentials.json` 后启动，可观察到持久化凭据被恢复并用于 GitHub 校验（`auth.source=session`），`/api/bootstrap` 与 `/api/health` 不泄露令牌。

2026-12-31 在 Windows 源码环境验证 1.5.5 发布候选：22 个后端/专项套件共 5001 项检查通过；`npm run test:ui:all` 的 21 条界面流程（1415 项）通过；`npm run test:ui:a11y` 的真实 Chrome E2E 191 项通过；`npm run build`、`npm run build:exe` 与 `node scripts/check-css.mjs` 通过。生成后的 1.5.5 EXE 通过 `--version`（1.5.5）、文件版本元数据（1.5.5.0）、隔离端口启动（`/api/health` 返回 `version=1.5.5`、`bundled=true`）与 ZIP 解压哈希校验。

**已知范围外：** Git hooks 管理、多远程同步策略、Git 凭据管理、X.509 签名与私钥托管、LFS 上传/migrate 与编辑后的属性感知暂存、PR auto-merge/管理员绕过/检查重跑等；各条工作流的详细限制见 `docs/` 下的相关契约与集成文档。
**发布物：** 本次发布为 1.5.5，`release/` 下的 `Gitrail.exe`、`Gitrail-v1.5.5-win-x64.zip`、`README.txt` 与 `SHA256SUMS.txt` 已按本版本重建；1.1.0–1.5.2 的 ZIP 保留为历史版本。`release/` 不参与 Git 跟踪，GitHub Release 附件需另行上传。

`test:ui*` 需要已启动的当前服务（默认 `http://127.0.0.1:4173`，可用 `UI_TEST_BASE` 覆盖）；部分 `ui-dom-*` 测试在未设置 `UI_TEST_BASE` 时会自起随机端口的隔离服务。GitHub 界面测试通过模拟 `/api/github/*` 响应运行，不会访问真实 GitHub 或提交真实 PR。

### 在受限宿主中运行（可选）

有些 Windows 沙箱会禁止 Node 创建子进程，但允许 PowerShell 启动 Git。此时可使用附带的 Git 文件桥：

```powershell
# 终端 A（需要保持运行）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\git-worker.ps1
# 终端 B
$env:GITRAIL_GIT_BRIDGE_DIR="$PWD\.gitrail-bridge"
node server/index.mjs
```

桥接模式对本地 Git 读写、状态、提交、回退、合并冲突等生效；其中依赖 Git 命名管道的远程 helper
（例如本地裸仓库上的 fetch/push）仍应在普通终端中验证。设置 `GITRAIL_TEST_SKIP_SYNC=1` 可在该模式下跳过后端远程测试组。
文件桥不接收认证凭据：`buildGitHubAuthEnv` 在桥接模式返回空，`runGit` 会拒绝包含凭据的桥接环境变量或 URL 内嵌凭据的参数（添加远程与克隆也会拒绝内嵌凭据地址），推送回退到本机 Git 凭据；请求文件不再包含 Token/Authorization 头。
这是受限环境的调试/验证方式；**普通用户请直接使用 release\Gitrail.exe**。

## 常见问题

### `fatal: Unable to create '…/.git/index.lock': Permission denied` 怎么办？

这不是 Git 的正常锁冲突，通常也不是“残留 index.lock”。如果 Gitrail 当前运行在 workspace-write 沙箱中，
它只有当前工作区的写权限；打开工作区之外的仓库时，读取、diff、时间线可用，但暂存、提交、回退会被拒绝。
Gitrail 会在顶部显示“当前仓库为只读”横幅，并给出可执行的处理提示。

**推荐解决：** 双击 `release\Gitrail.exe`（或普通 PowerShell 中 `npm start`）后用完整用户权限运行，再打开仓库。
若 `4173` 被旧版服务占用，EXE 会自动改用下一个端口并打开它；也可以关闭旧控制台窗口后再启动。

如果**普通终端**也报同一个错误：先确认没有其他 Git/Gitrail 进程仍在运行，再检查残留锁：

```powershell
Test-Path C:\path\to\repo\.git\index.lock
# 仅当确认没有 Git 进程运行时，才删除残留锁
Remove-Item C:\path\to\repo\.git\index.lock -Force -ErrorAction SilentlyContinue
```

若目录本身被 ACL 锁定，再以管理员 PowerShell 修复目标仓库的所有权：

```powershell
takeown /F C:\path\to\repo /R /D Y
icacls C:\path\to\repo /grant "$env:USERNAME:(OI)(CI)F" /T /C
```

## 说明

- `demo-repo` 与 `demo-origin.git` 是便于体验的演示数据，可随时用 `npm run demo` 重建（会覆盖演示目录里的手工改动）；
- 真实仓库可以位于任意本地路径；Gitrail 只读写你主动打开的仓库、自己的状态目录，以及在你明确操作 GitHub 功能时与 GitHub 交换的数据；
- 服务没有暴露到网络，也没有 CORS 放开；请不要将端口反向代理到公网；
- EXE 未做商业代码签名；如组织内分发，可使用自己的代码签名证书对 `release/Gitrail.exe` 二次签名；
- 详细构建过程见 `scripts/build-exe.mjs`；哈希见 `release/SHA256SUMS.txt`。

## 许可证

Gitrail 采用 [PolyForm Noncommercial License 1.0.0](LICENSE)（SPDX：`PolyForm-Noncommercial-1.0.0`）。

- 允许按许可证条款用于非商业目的，并进行修改和分发；
- **禁止任何商业用途**；如需商业使用，须另行取得版权人的许可；
- 这是源码可用的非商业许可证，不是 OSI 批准的开源许可证。完整条款与定义以 [LICENSE](LICENSE) 为准。

分发本项目或其修改版时，请遵守 [LICENSE](LICENSE) 的 Notices 条款：让接收者获得许可证条款或官方链接，并保留许可证要求的 `Required Notice` 声明。第三方依赖、字体和内嵌的 Node 运行时仍适用各自的许可证。
