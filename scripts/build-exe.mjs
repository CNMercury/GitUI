import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bundleServer } from './build-server.mjs';
import { prepareSea } from './prepare-sea.mjs';
import { APP_VERSION } from '../server/version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE = path.join(ROOT, 'release');
const EXE = path.join(RELEASE, 'Gitrail.exe');
const BUILD = path.join(ROOT, 'build-exe');

function run(command, args) {
  console.log('> ' + [command, ...args].map((part) => part.includes(' ') ? '"' + part + '"' : part).join(' '));
  const result = spawnSync(command, args, { cwd: ROOT, env: process.env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(path.basename(command) + ' exited with code ' + result.status);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Gitrail.exe must be built on Windows.');
  console.log('Building Gitrail ' + APP_VERSION + ' for Windows x64...');
  run(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit']);
  run(process.execPath, [path.join(ROOT, 'scripts', 'build-ui.mjs')]);
  const server = await bundleServer();
  console.log('Bundled server: ' + (server.bytes / 1024 / 1024).toFixed(2) + ' MB');
  prepareSea();
  run(process.execPath, ['--experimental-sea-config', path.join(BUILD, 'sea-config.json')]);

  fs.mkdirSync(RELEASE, { recursive: true });
  fs.copyFileSync(process.execPath, EXE);
  const rcedit = path.join(ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe');
  const icon = path.join(ROOT, 'assets', 'gitrail.ico');
  const version = APP_VERSION + '.0';
  run(rcedit, [EXE, '--set-icon', icon, '--set-file-version', version, '--set-product-version', version,
    '--set-version-string', 'ProductName', 'Gitrail', '--set-version-string', 'FileDescription', 'Gitrail - Local Git Studio',
    '--set-version-string', 'CompanyName', 'Gitrail', '--set-version-string', 'LegalCopyright', 'Copyright (c) 2026 Gitrail',
    '--set-version-string', 'OriginalFilename', 'Gitrail.exe', '--set-version-string', 'InternalName', 'Gitrail']);

  const postjectCli = path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
  run(process.execPath, [postjectCli, EXE, 'NODE_SEA_BLOB', path.join(BUILD, 'sea-prep.blob'), '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', '--overwrite']);

  const readme = [
    'Gitrail ' + APP_VERSION + ' — 本地 Git 可视化工作台',
    '=================================================',
    '',
    '双击 Gitrail.exe 即可启动。程序会：',
    '  1. 在本机 127.0.0.1 上启动一个仅本机可访问的 Git 服务（默认 4173；被其他程序占用会自动换下一个端口）；',
    '  2. 自动打开默认浏览器访问 Gitrail；',
    '  3. 在起始页输入任意本地 Git 仓库路径，或打开最近仓库。',
    '',
    '运行不需要安装 Node.js，也不需要管理员权限；前端资源与 Node 运行时已内嵌在 exe 中。',
    '关闭控制台窗口或按 Ctrl+C 即可停止本地服务。',
    '',
    '命令行参数：',
    '  Gitrail.exe --port 4390     指定端口',
    '  Gitrail.exe --repo <路径>   启动后直接打开这个仓库',
    '  Gitrail.exe --no-open       启动但不自动打开浏览器',
    '  Gitrail.exe --version       显示版本',
    '  Gitrail.exe --help          查看帮助',
    '',
    '运行数据：',
    '  最近仓库与设置状态保存在 %APPDATA%\\Gitrail\\state.json。',
    '  “载入演示仓库”会在此目录的 demo 子目录下创建示例仓库。',
    '  你的目标仓库不会被移动，也不会被复制到别处。',
    '',
    'GitHub 协作（可选）：',
    '  远端为 github.com 的仓库可在侧栏进入 GitHub 页，查看仓库概览、版本发布、Pull Request 与 Issues，',
    '  发布 GitHub Release 并上传 Release 产物（单个文件最大 512 MB），也可向已有 Release 追加产物；',
    '  推送当前分支或创建 Pull Request；没有 GitHub 远程时，可在连接账号后把当前项目发布为新仓库。',
    '  账号连接支持 GitHub 账号授权（OAuth 设备码，需在弹窗填写 OAuth App 的 Client ID 或设置 GITHUB_OAUTH_CLIENT_ID），',
    '  也支持复用 GitHub CLI（gh auth login）、环境变量 GITHUB_TOKEN / GH_TOKEN，或粘贴个人访问令牌。',
    '  账号授权与个人访问令牌保存在本机 Gitrail 数据目录的 github-credentials.json 中，重启后自动恢复连接；断开连接会删除本机保存的令牌，但不会在 GitHub 上撤销应用授权。公开仓库可匿名浏览，私有仓库、创建 PR、发布 Release 产物与发布新仓库需要权限。',
    '  推送优先使用已连接的 GitHub 账号凭据；未连接时使用本机 Git 凭据。Gitrail 不会强制推送。',
    '',
    '系统要求：',
    '  Windows 10/11 x64；已安装 Git 2.35+ 并可在 PATH 中调用 git。',
    '',
    '提示：',
    '  - 如果之前用 start-gitrail.cmd 启动过旧版服务，请先关闭它的窗口；',
    '    新版 Gitrail.exe 检测到同版本已在运行会直接打开现有地址，检测到旧版本则会自动改用下一个端口。',
    '  - 这是本地工具，没有 Gitrail 账号或云端上传；服务只监听 127.0.0.1。只有主动使用 GitHub 功能时才会连接 GitHub API。',
    '  - 请对需要写入的仓库保留当前 Windows 用户权限（不要在只读目录里暂存/提交）。',
    ''
  ].join('\r\n');
  fs.writeFileSync(path.join(RELEASE, 'README.txt'), readme, 'utf8');
  const bytes = fs.readFileSync(EXE);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(RELEASE, 'SHA256SUMS.txt'), hash + '  Gitrail.exe\r\n', 'utf8');
  console.log('');
  console.log('Gitrail.exe ready: ' + EXE);
  console.log('Size: ' + (bytes.length / 1024 / 1024).toFixed(2) + ' MB');
  console.log('SHA-256: ' + hash);
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
