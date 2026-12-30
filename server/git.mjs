import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createSearchCache, searchPage } from './search-cache.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseGitHubRemoteUrl } from './github-url.mjs';
import { hasEmbeddedUrlCredentials, sanitizeErrorText, sanitizeRemoteUrl } from './security.mjs';
import { forgetBackup, rememberBackup } from './recovery-store.mjs';
import { rememberRebaseBackup, completeRebaseBackup, forgetRebaseBackup, listRebaseBackupRecords } from './rebase-store.mjs';

const execFileAsync = promisify(execFile);
// Command scope overrides win over any repository-local configuration. Pointing
// hooksPath at a non-existent directory disables hooks; fsmonitor=false turns
// off both the built-in monitor and a repository supplied monitor command.
const DISABLED_HOOKS_PATH = path.join(os.tmpdir(), 'gitrail-no-hooks-' + process.pid + '-' + Math.random().toString(36).slice(2));
const BASE_ARGS = [
  '-c', 'core.quotepath=false', '-c', 'color.ui=false', '-c', 'core.pager=cat',
  '-c', 'core.hooksPath=' + DISABLED_HOOKS_PATH,
  '-c', 'core.fsmonitor=false',
];

// Git applies repository .gitattributes filters and merge drivers for ordinary
// add/diff/checkout commands. Those commands may execute arbitrary repository
// configuration (for example filter.<name>.clean). Point attribute lookup at
// the empty tree so untrusted repositories cannot run commands from attributes.
const EMPTY_ATTR_TREE = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};
const emptyAttrSourceCache = new Map();
async function emptyAttrSource(cwd) {
  const key = path.resolve(cwd);
  if (emptyAttrSourceCache.has(key)) return emptyAttrSourceCache.get(key);
  try {
    const { stdout } = await execFileAsync('git', [...BASE_ARGS, 'rev-parse', '--show-object-format'], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 5000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    const value = EMPTY_ATTR_TREE[stdout.trim()];
    if (!value) return null;
    emptyAttrSourceCache.set(key, value);
    return value;
  } catch { return null; }
}


export class GitrailError extends Error {
  constructor(message, options = {}) {
    super(sanitizeErrorText(message, { maxLength: 4000 }) || '操作失败。');
    this.name = 'GitrailError';
    this.status = options.status ?? 400;
    this.code = options.code ?? 'GIT_ERROR';
    this.detail = options.detail == null ? null : (sanitizeErrorText(options.detail, { maxLength: 8000 }) || null);
  }
}

export function expandUserPath(value) {
  let input = String(value ?? '').trim();
  if ((input.startsWith('"') && input.endsWith('"')) || (input.startsWith("'") && input.endsWith("'"))) {
    input = input.slice(1, -1).trim();
  }
  if (!input) return '';
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(os.homedir(), input.slice(2));
  return path.resolve(input);
}

export function friendlyGitMessage(detail) {
  const text = String(detail || '');
  if (/not a git repository/i.test(text)) return '此路径不是 Git 仓库';
  if (/must be run in a work tree|not a working tree/i.test(text)) return '该路径不是可用的工作区仓库';
  if (/Please tell me who you are|unable to auto-detect email/i.test(text)) return '尚未设置 Git 用户名或邮箱，请先完成 git config 配置';
  if (/Your local changes.*would be overwritten|Please commit your changes or stash them|overwritten by checkout|overwritten by merge/i.test(text)) return '未提交的更改与目标分支冲突，请先提交或储藏后再试';
  if (/already exists/i.test(text)) return '同名引用已存在，请换一个名称';
  if (/not fully merged/i.test(text)) return '该分支尚未合并，请先合并，或确认后强制删除';
  if (/divergent branches|Need to specify how to reconcile|Not possible to fast-forward/i.test(text)) return '本地分支与远程分支已分叉，请先手动整合后再同步';
  if (/no upstream branch/i.test(text)) return '当前分支尚未关联远程分支';
  if (isIndexLockMessage(text)) return 'Git 正在被另一个进程使用（.git/index.lock 已存在）。请等待操作完成，或关闭占用该仓库的 Git 工具后重试。';
  if (/Unable to (?:create|write) ['"]?[^'"\n]*\.lock|Unable to create ['"]?[^'"\n]*index\.lock|cannot lock ref|failed to lock/i.test(text)) return '无法写入仓库：当前运行环境没有创建 .git/index.lock 的权限。请把仓库放到 Gitrail 可写的工作区，或在普通 PowerShell 终端中运行 Gitrail（可双击 start-gitrail.cmd）后重试。只读浏览不受影响。';
  if (/Authentication failed|could not read Username|terminal prompts disabled|HTTP Basic: Access denied/i.test(text)) return '远程认证失败或需要凭据，请在终端中完成认证后重试';
  if (/does not appear to be a git repository|Could not read from remote repository/i.test(text)) return '无法访问远程仓库，请检查地址和访问权限';
  if (/CONFLICT|Automatic merge failed|could not apply/i.test(text)) return '操作产生冲突，仓库已保留现场，请在“变更”页解决';
  if (/not something we can merge|did not match any file/i.test(text)) return '找不到目标引用或文件';
  if (/nothing to commit|no changes added to commit/i.test(text)) return '没有可提交的更改';
  if (/You have not concluded your merge|MERGE_HEAD exists/i.test(text)) return '当前有尚未完成的合并，请先完成或中止它';
  const tail = text.trim().split(/\r?\n/).filter(Boolean).slice(-4).join('\n');
  return sanitizeErrorText(tail) || 'Git 操作失败';
}

export function gitErrorFromResult(result) {
  if (result.cancelled) return new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' });
  const rawDetail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim().slice(0, 8000);
  const detail = sanitizeErrorText(rawDetail, { maxLength: 8000 }) || null;

  if (result.timedOut) return new GitrailError('Git 操作超时，请稍后重试。', { status: 504, code: 'GIT_TIMEOUT', detail });
  if (isIndexLockMessage(rawDetail)) return new GitrailError(friendlyGitMessage(rawDetail), { status: 409, code: 'INDEX_LOCKED', detail });
  if (/Unable to (?:create|write) ['"]?[^'"\n]*\.lock|Unable to create ['"]?[^'"\n]*index\.lock|cannot lock ref|failed to lock/i.test(rawDetail)) {
    return new GitrailError(friendlyGitMessage(rawDetail), { status: 403, code: 'REPO_PERMISSION_DENIED', detail });
  }
  return new GitrailError(friendlyGitMessage(rawDetail), { status: 400, code: 'GIT_ERROR', detail });
}

function isIndexLockMessage(text) {
  return /another git process seems to be running|\.lock['"]?:?\s*File exists|File exists[^\n]*(?:\.lock|another git process)|cannot lock ref/i.test(String(text || ''));
}

export function conflictErrorFromResult(result) {
  const detail = sanitizeErrorText([result?.stdout, result?.stderr].filter(Boolean).join('\n').trim().slice(0, 8000), { maxLength: 8000 }) || null;
  return new GitrailError('操作产生冲突，仓库已保留现场。请在“变更”页解决冲突。', { status: 409, code: 'CONFLICT', detail });
}

function quoteWindowsArg(value) {
  const arg = String(value);
  if (arg.length === 0) return '""';
  if (!/[\s"]/.test(arg)) return arg;
  const slash = String.fromCharCode(92);
  let out = '"';
  let slashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === slash) { slashes += 1; continue; }
    if (ch === '"') { out += slash.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += slash.repeat(slashes) + ch; slashes = 0;
  }
  out += slash.repeat(slashes * 2) + '"';
  return out;
}

async function runGitViaBridge(cwd, args, options, bridgeDir) {
  const envOverrides = {};
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value !== undefined && value !== null) envOverrides[key] = String(value);
  }
  assertBridgeEnvSafe(envOverrides);
  assertBridgeArgsSafe(args);
  const base = path.resolve(bridgeDir);
  const reqDir = path.join(base, 'requests');
  const resDir = path.join(base, 'responses');
  await fs.mkdir(reqDir, { recursive: true });
  await fs.mkdir(resDir, { recursive: true });
  const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const gitArgs = [...BASE_ARGS, ...args];
  const payload = { id, cwd, args: gitArgs, argLine: gitArgs.map(quoteWindowsArg).join(' '), env: envOverrides, timeoutMs: options.timeout ?? 30000 };
  const reqPath = path.join(reqDir, id + '.json');
  const tempPath = reqPath + '.tmp';
  await fs.writeFile(tempPath, JSON.stringify(payload), 'utf8');
  await fs.rename(tempPath, reqPath);
  const resPath = path.join(resDir, id + '.json');
  const deadline = Date.now() + (options.timeout ?? 30000) + 15000;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      await fs.unlink(reqPath).catch(() => {});
      throw new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' });
    }
    try {
      const text = await fs.readFile(resPath, 'utf8');
      await fs.unlink(resPath).catch(() => {});
      const data = JSON.parse(text);
      const stdout = Buffer.from(data.stdout || '', 'base64').toString('utf8');
      const stderr = Buffer.from(data.stderr || '', 'base64').toString('utf8');
      if (typeof options.onOutput === 'function') {
        try {
          if (stdout) options.onOutput(stdout, 'stdout');
          if (stderr) options.onOutput(stderr, 'stderr');
        } catch { /* a progress listener must never break a Git command */ }
      }
      return { ok: data.code === 0, code: data.code ?? 1, stdout, stderr, timedOut: Boolean(data.timedOut), output: [stdout, stderr].filter(Boolean).join('\n').trim() };
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 18));
  }
  await fs.unlink(reqPath).catch(() => {});
  throw new GitrailError('Git 本地桥接没有在规定时间响应，请确认 Git worker 正在运行。', { status: 504, code: 'GIT_BRIDGE_TIMEOUT' });
}

// The file bridge is intentionally credential-free: request files can outlive a
// crash and are readable by anything watching the bridge directory. Secrets
// must not be serialized there. Direct mode continues to use temporary env config.
const BRIDGE_CREDENTIAL_RE = /\b(?:proxy-)?authorization\s*[:=]|\bBearer\s+[A-Za-z0-9]|\bBasic\s+[A-Za-z0-9+/=]{8,}|\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{16,})\b/i;

function containsBridgeCredential(text) {
  return hasEmbeddedUrlCredentials(text) || BRIDGE_CREDENTIAL_RE.test(text);
}

function assertBridgeEnvSafe(env) {
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    const credentialKey = /^(?:GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)|GIT_ASKPASS|SSH_ASKPASS|GIT_SSH_COMMAND)$/i.test(key)
      || /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTHORIZATION)/i.test(key);
    const credentialValue = containsBridgeCredential(text);
    if (credentialKey || credentialValue) {
      throw new GitrailError('Git 文件桥模式不会传递认证凭据；请使用本机 Git 凭据或改用直接运行模式。', { status: 500, code: 'GIT_BRIDGE_CREDENTIALS_BLOCKED' });
    }
  }
}

// Request files are plaintext JSON on disk. A remote URL with embedded
// credentials (https://user:token@host/...) must never be serialized there.
function assertBridgeArgsSafe(args) {
  for (const arg of args || []) {
    if (typeof arg === 'string' && containsBridgeCredential(arg)) {
      throw new GitrailError('Git 文件桥模式不会传递 URL 内嵌凭据或其他认证凭据；请使用本机 Git 凭据或改用直接运行模式。', { status: 500, code: 'GIT_BRIDGE_CREDENTIALS_BLOCKED' });
    }
  }
}

/**
 * Terminate a Git child process and every descendant it spawned. On Windows
 * ChildProcess.kill() only ends the direct child (for example git.exe), leaving
 * git-remote-https.exe or git-upload-pack.exe behind; taskkill /T removes the
 * whole tree. On POSIX the child is started in its own process group so the
 * group can be signalled atomically.
 */
export function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || !child.pid) { resolve(false); return; }
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve(true);
    };
    if (process.platform === 'win32') {
      let killer = null;
      try {
        killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch { finish(); return; }
      killer.once('error', finish);
      killer.once('close', finish);
      timer = setTimeout(finish, 5000);
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      finish();
    }
  });
}

function runGitProcess(cwd, args, env, options) {
  return new Promise((resolve, reject) => {
    const signal = options.signal;
    if (signal && signal.aborted) {
      reject(new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' }));
      return;
    }
    let child;
    try {
      child = spawn('git', [...BASE_ARGS, ...args], {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      if (error && error.code === 'ENOENT') reject(new GitrailError('未找到 Git，请确认已安装并加入 PATH。', { status: 500, code: 'GIT_NOT_FOUND' }));
      else reject(error);
      return;
    }
    const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
    const timeoutMs = options.timeout ?? 30000;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let overflow = false;
    let timer = null;
    let killPromise = null;
    const startKill = () => {
      if (!killPromise) killPromise = killProcessTree(child);
      return killPromise;
    };
    const onAbort = () => { cancelled = true; void startKill(); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    timer = setTimeout(() => { timedOut = true; void startKill(); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const emitOutput = (chunk, stream) => {
      if (typeof options.onOutput !== 'function') return;
      try { options.onOutput(chunk, stream); } catch { /* progress must not break the process */ }
    };
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes + stderrBytes > maxBuffer) { overflow = true; void startKill(); }
      emitOutput(chunk, 'stdout');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      stderrBytes += Buffer.byteLength(chunk);
      if (stdoutBytes + stderrBytes > maxBuffer) { overflow = true; void startKill(); }
      emitOutput(chunk, 'stderr');
    });
    const settle = (value) => { if (settled) return; settled = true; cleanup(); resolve(value); };
    child.once('error', (error) => {
      if (settled) return;
      if (error && error.code === 'ENOENT') { settled = true; cleanup(); reject(new GitrailError('未找到 Git，请确认已安装并加入 PATH。', { status: 500, code: 'GIT_NOT_FOUND' })); return; }
      settle({ ok: false, code: 1, stdout, stderr, timedOut, cancelled, overflow, output: [stdout, stderr].filter(Boolean).join('\n').trim() });
    });
    child.once('close', (code) => {
      if (settled) return;
      if (cancelled || (signal && signal.aborted)) {
        settled = true; cleanup();
        reject(new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' }));
        return;
      }
      const output = [stdout, stderr].filter(Boolean).join('\n').trim();
      settle({
        ok: !timedOut && !overflow && code === 0,
        code: timedOut ? 124 : (typeof code === 'number' ? code : 1),
        stdout, stderr, timedOut, overflow,
        output,
      });
    });
  });

}

export async function runGit(cwd, args, options = {}) {
  const bridgeDir = process.env.GITRAIL_GIT_BRIDGE_DIR;
  // git apply never runs repository attribute filters; setting an attribute source
  // for it can crash some Git versions on --reverse. Keep the guard for all other commands.
  const attrSource = args[0] === 'apply' ? null : await emptyAttrSource(cwd);
  const effectiveOptions = attrSource ? { ...options, env: { GIT_ATTR_SOURCE: attrSource, ...(options.env ?? {}) } } : options;
  if (bridgeDir) return runGitViaBridge(cwd, args, effectiveOptions, bridgeDir);
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    GCM_INTERACTIVE: 'never',
    ...(effectiveOptions.env ?? {}),
  };
  return runGitProcess(cwd, args, env, effectiveOptions);

}

export async function gitOrThrow(cwd, args, options = {}) {
  const result = await runGit(cwd, args, options);
  if (!result.ok) throw gitErrorFromResult(result);
  return result;
}

function cleanOutput(result) {
  return [result.stdout, result.stderr].filter(Boolean).join('\n').trim().slice(0, 12000);
}

export async function findRepoRoot(inputPath) {
  const resolved = expandUserPath(inputPath);
  if (!resolved) throw new GitrailError('请输入仓库路径。', { code: 'PATH_REQUIRED' });
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new GitrailError('无法读取此目录，请检查本机访问权限。', { status: 403, code: 'PATH_DENIED' });
    }
    throw new GitrailError('路径不存在，请检查路径是否正确。', { status: 404, code: 'PATH_NOT_FOUND' });
  }
  if (!stat.isDirectory()) throw new GitrailError('请选择一个文件夹，而不是文件。', { code: 'NOT_DIRECTORY' });
  const bare = await runGit(resolved, ['rev-parse', '--is-bare-repository']);
  if (bare.ok && bare.stdout.trim() === 'true') {
    throw new GitrailError('这是一个裸仓库，Gitrail 需要带工作区的 Git 仓库。', { code: 'BARE_REPO' });
  }
  const top = await runGit(resolved, ['rev-parse', '--show-toplevel']);
  const detail = [top.stdout, top.stderr].filter(Boolean).join('\n').trim().slice(0, 2000);
  if (!top.ok && /permission denied|access is denied|dubious ownership/i.test(detail)) {
    throw new GitrailError('Git 无法访问此仓库，请核对目录权限与所有者。', { status: 403, code: 'PATH_DENIED', detail });
  }
  if (!top.ok) throw new GitrailError('此路径不在 Git 仓库中，请输入仓库根目录或其子目录。', { code: 'NOT_A_REPO', detail });
  const root = top.stdout.trim();
  try { return await fs.realpath(root); } catch { return path.resolve(root); }
}

function assertRelativePaths(repo, files) {
  if (!Array.isArray(files) || files.length === 0) throw new GitrailError('没有选择文件。', { code: 'NO_FILES' });
  const rootAbs = path.resolve(repo);
  const withSep = rootAbs.endsWith(path.sep) ? rootAbs : rootAbs + path.sep;
  return files.map((file) => {
    if (typeof file !== 'string' || !file.trim()) throw new GitrailError('文件路径无效。', { code: 'INVALID_PATH' });
    const abs = path.resolve(rootAbs, file);
    if (abs !== rootAbs && !abs.startsWith(withSep)) throw new GitrailError('文件路径超出仓库范围。', { code: 'INVALID_PATH' });
    return path.relative(rootAbs, abs).split(path.sep).join('/');
  });
}

function literalPathspec(rel) {
  return ':(literal)' + rel;
}

async function hasHead(repo) {
  return (await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok;
}

export async function resolveCommit(repo, rev) {
  if (typeof rev !== 'string' || !rev.trim() || rev.length > 300) {
    throw new GitrailError('无效的提交引用。', { status: 400, code: 'INVALID_REVISION' });
  }
  const r = await runGit(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', rev + '^{commit}']);
  if (!r.ok) throw new GitrailError('找不到提交：' + rev.slice(0, 40), { status: 404, code: 'INVALID_REVISION' });
  return r.stdout.trim();
}

export async function getGitDir(repo) {
  const r = await gitOrThrow(repo, ['rev-parse', '--absolute-git-dir']);
  return r.stdout.trim();
}

/** Git admin dirs for linked worktrees differ from the shared object/ref dir. */
export async function getGitCommonDir(repo) {
  const r = await gitOrThrow(repo, ['rev-parse', '--git-common-dir']);
  return path.resolve(repo, r.stdout.trim());
}

export async function getOperationState(repo, gitDir) {
  const dir = gitDir || await getGitDir(repo);
  async function exists(name) {
    try { await fs.access(path.join(dir, name)); return true; } catch { return false; }
  }
  if (await exists('rebase-merge') || await exists('rebase-apply')) {
    const state = { type: 'rebase', label: '变基进行中', command: 'rebase' };
    try {
      state.interactive = (await fileExists(path.join(rebaseStateDir(dir), 'state.json')))
        && (await fileExists(path.join(dir, 'rebase-merge', 'interactive')));
      const progress = await readRebaseProgress(dir);
      state.step = progress.step;
      state.total = progress.total;
      state.current = progress.current;
      state.remaining = progress.remaining;
      state.originalHead = progress.originalHead;
      state.stoppedSha = progress.stoppedSha;
    } catch { /* 进度信息是增强展示，读取失败不影响操作状态 */ }
    return state;
  }
  if (await exists('MERGE_HEAD')) return { type: 'merge', label: '合并进行中', command: 'merge' };
  if (await exists('CHERRY_PICK_HEAD')) return { type: 'cherry-pick', label: '拣选进行中', command: 'cherry-pick' };
  if (await exists('REVERT_HEAD')) return { type: 'revert', label: '还原进行中', command: 'revert' };
  if (await exists('BISECT_LOG')) return { type: 'bisect', label: '二分查找进行中', command: 'bisect' };
  return null;
}

const REBASE_ACTIONS = ['pick', 'reword', 'squash', 'fixup', 'drop'];
const REBASE_STATE_NAME = 'gitrail-rebase';
const REBASE_BACKUP_PREFIX = 'refs/gitrail/rebase-backups/';
const REBASE_MAX_COMMITS = 120;

function rebaseStateDir(gitDir) { return path.join(gitDir, REBASE_STATE_NAME); }

function posixPath(value) { return String(value).replace(/\\/g, '/'); }

async function fileExists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function readTextOrEmpty(file) {
  try { return await fs.readFile(file, 'utf8'); } catch { return ''; }
}

function parseRebaseTodoLine(line) {
  const text = String(line || '').trim();
  if (!text || text.startsWith('#')) return null;
  const match = text.match(/^([A-Za-z-]+)\s+([0-9a-fA-F]{4,64})(?:\s+(.*))?$/);
  if (!match) return null;
  return { action: match[1].toLowerCase(), hash: match[2], subject: (match[3] || '').trim() };
}

const REBASE_SQUASH_FIXUP_ACTIONS = new Set(['squash', 's', 'fixup', 'f']);

function rebaseTodoLineAction(line) {
  const text = String(line || '').trim();
  if (!text || text.startsWith('#')) return null;
  return text.split(/\s+/)[0].toLowerCase();
}

function rebaseTodoNextEffectiveAction(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const action = rebaseTodoLineAction(line);
    if (!action) continue;
    // drop has no effect on HEAD; the next effective command may still squash
    // into whatever HEAD is after skipping the current leader.
    if (action === 'drop' || action === 'd') continue;
    return action;
  }
  return null;
}

function rebaseTodoLastAction(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const action = rebaseTodoLineAction(lines[i]);
    if (action) return action;
  }
  return null;
}

// Skipping a pick/reword leader while the next todo is squash/fixup makes
// `git rebase --skip` fold those commits into whatever HEAD happens to be
// (the previous kept commit, or even the rebase base). Refuse that skip.
async function assertRebaseSkipSafe(repo) {
  const gitDir = await getGitDir(repo);
  const mergeDir = path.join(gitDir, 'rebase-merge');
  let todoText;
  try { todoText = await fs.readFile(path.join(mergeDir, 'git-rebase-todo'), 'utf8'); } catch { return; }
  const nextAction = rebaseTodoNextEffectiveAction(todoText);
  if (!REBASE_SQUASH_FIXUP_ACTIONS.has(nextAction || '')) return;
  const currentAction = rebaseTodoLastAction(await readTextOrEmpty(path.join(mergeDir, 'done')));
  // Skipping a conflicted squash/fixup member is fine: the next member still
  // squashes into the same group leader. Only a pick/reword (or unknown) stop
  // would orphan the following squash/fixup commands.
  if (REBASE_SQUASH_FIXUP_ACTIONS.has(currentAction || '')) return;
  throw new GitrailError('当前提交是 squash/fixup 组的组长，不能直接跳过：跳过它会把后续的 squash/fixup 提交静默并入更早的提交（可能改写范围外的基准）。请先继续完成当前步骤，或中止后重新编辑待办列表。', { status: 409, code: 'SKIP_WOULD_FOLD_FOLLOWING_COMMITS', detail: 'current todo action: ' + (currentAction || '(unknown)') + '; next todo action: ' + nextAction });
}

async function readRebaseProgress(dir) {
  const mergeDir = path.join(dir, 'rebase-merge');
  const [msgnumText, endText, doneText, todoText, stoppedText, origHeadText] = await Promise.all([
    readTextOrEmpty(path.join(mergeDir, 'msgnum')),
    readTextOrEmpty(path.join(mergeDir, 'end')),
    readTextOrEmpty(path.join(mergeDir, 'done')),
    readTextOrEmpty(path.join(mergeDir, 'git-rebase-todo')),
    readTextOrEmpty(path.join(mergeDir, 'stopped-sha')),
    readTextOrEmpty(path.join(mergeDir, 'orig-head')),
  ]);
  const doneLines = doneText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = parseRebaseTodoLine(doneLines[doneLines.length - 1] || '');
  const current = last ? { action: last.action, hash: last.hash, short: last.hash.slice(0, 7), subject: last.subject } : null;
  const step = Number(msgnumText.trim()) || (doneLines.length || null);
  const total = Number(endText.trim()) || null;
  const remaining = todoText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).length;
  const stoppedSha = stoppedText.trim();
  return { step, total, current, remaining, stoppedSha: stoppedSha || null, originalHead: origHeadText.trim() || null };
}

async function assertNoOperation(repo) {
  const state = await getOperationState(repo);
  if (state) throw new GitrailError('当前有未完成的' + state.label.replace('进行中', '') + '，请先继续或中止它。', { status: 409, code: 'OPERATION_IN_PROGRESS' });
}

export async function getStatus(repo) {
  const r = await gitOrThrow(repo, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all']);
  const tokens = r.stdout.split('\0');
  let i = 0;
  if (tokens[0]?.startsWith('## ')) i = 1;
  const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  const files = [];
  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry) continue;
    const x = entry[0] || ' ';
    const y = entry[1] || ' ';
    const code = x + y;
    const filePath = entry.slice(3);
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') origPath = tokens[i++] || null;
    if (!filePath) continue;
    const untracked = code === '??';
    const conflicted = conflictCodes.has(code);
    files.push({
      path: filePath,
      origPath,
      x,
      y,
      code,
      untracked,
      conflicted,
      staged: !untracked && !conflicted && x !== ' ',
      unstaged: !untracked && !conflicted && y !== ' ',
    });
  }
  files.sort((a, b) => Number(b.conflicted) - Number(a.conflicted) || a.path.localeCompare(b.path));
  return { files };
}

function summarizeCounts(files) {
  return {
    staged: files.filter((f) => f.staged).length,
    unstaged: files.filter((f) => f.unstaged).length,
    untracked: files.filter((f) => f.untracked).length,
    conflicted: files.filter((f) => f.conflicted).length,
    changed: files.length,
  };
}

async function probeRepoWritable(repo, gitDir) {
  let probe = null;
  let created = false;
  try {
    const dir = gitDir || await getGitDir(repo);
    probe = path.join(dir, '.gitrail-write-probe-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
    const handle = await fs.open(probe, 'wx');
    created = true;
    await handle.close();
    await fs.unlink(probe);
    created = false;
    return true;
  } catch {
    if (created && probe) { try { await fs.unlink(probe); } catch {} }
    return false;
  }
}

function capability(enabled, reason = null) {
  return { enabled: Boolean(enabled), reason: enabled ? null : reason };
}

/**
 * Unified action availability model. The server is the single source of truth
 * for whether a repo-level action can possibly succeed in the current state,
 * and why it is blocked. UI buttons consume these flags instead of re-deriving
 * ad-hoc preconditions (which previously left guaranteed-failure buttons live).
 */
export function computeRepoCapabilities(input) {
  const readOnlyReason = input.writable === false ? '当前仓库为只读，无法执行写操作。' : null;
  const operationReason = input.operation
    ? '当前有未完成的' + String(input.operation.label || '操作').replace('进行中', '') + '，请先继续或中止它。'
    : null;
  const noCommitsReason = input.empty ? '仓库还没有提交，请先创建第一个版本。' : null;
  const conflictReason = input.counts.conflicted > 0 ? '还有未解决的冲突，请先解决并暂存。' : null;
  const noStagedReason = input.counts.staged === 0 ? '暂存区为空，请先暂存要提交的更改。' : null;
  const noRemoteReason = input.remoteCount > 0 ? null : '尚未配置远程仓库。';
  const noChangeReason = input.counts.changed === 0 ? '当前没有可储藏的更改。' : null;
  const upstreamMissingReason = !input.upstream ? '当前分支尚未关联上游分支。' : null;
  const upstreamGoneReason = input.upstreamGone ? '上游分支已不存在，请到远程页重新设置。' : null;
  const divergedReason = input.ahead > 0 && input.behind > 0 ? '本地分支与远程分支已分叉，请先手动整合后再快进拉取。' : null;

  let pushReason = null;
  if (readOnlyReason) pushReason = readOnlyReason;
  else if (!input.branch) pushReason = '当前处于分离 HEAD 状态，请先切换到分支后再推送。';
  else if (input.empty) pushReason = '仓库还没有提交，请先创建第一个版本。';
  else if (!input.remoteCount) pushReason = noRemoteReason;
  else if (input.upstream) {
    if (input.upstreamGone) pushReason = upstreamGoneReason;
    else if (input.behind > 0) pushReason = '先获取并拉取远程更新，再推送你的提交。';
  } else if (input.remoteCount > 1 && !input.hasOrigin) {
    pushReason = '有多个远程仓库，请到远程页选择推送目标。';
  }

  let pullReason = readOnlyReason || operationReason;
  if (!pullReason && !input.branch) pullReason = '当前处于分离 HEAD 状态，无法拉取；请先切换到一个本地分支。';
  if (!pullReason) pullReason = noRemoteReason || upstreamMissingReason || upstreamGoneReason || divergedReason;

  let forcePushReason = null;
  if (readOnlyReason) forcePushReason = readOnlyReason;
  else if (!input.branch) forcePushReason = '当前处于分离 HEAD 状态，请先切换到分支后再安全强推。';
  else if (input.empty) forcePushReason = '仓库还没有提交，请先创建第一个版本。';
  else if (!input.remoteCount) forcePushReason = noRemoteReason;
  else if (!input.upstream) forcePushReason = '当前分支尚未配置上游分支，无法安全强推。';
  else if (input.upstreamGone) forcePushReason = upstreamGoneReason;
  else if (input.upstreamMatchesBranch === false) forcePushReason = '当前分支的上游指向了其他分支，安全强推只允许推送到与当前分支同名的已配置上游。';
  else if (input.behind === 0) forcePushReason = '当前分支无需强推：本地已经包含全部远端提交，可以直接快进推送。';

  let continueReason = readOnlyReason;
  if (!continueReason && !input.operation) continueReason = '当前没有进行中的操作。';
  else if (!continueReason && input.operation.type === 'bisect') continueReason = '暂不支持继续该类型的操作。';
  let skipReason = readOnlyReason;
  if (!skipReason && !input.operation) skipReason = '当前没有进行中的操作。';
  else if (!skipReason && !['rebase', 'cherry-pick', 'revert'].includes(input.operation.type)) skipReason = '当前操作不支持跳过提交，请继续或中止。';
  let abortReason = readOnlyReason;
  if (!abortReason && !input.operation) abortReason = '当前没有进行中的操作。';
  else if (!abortReason && input.operation.type === 'bisect') abortReason = '暂不支持在此中止二分查找。';

  return {
    write: capability(!readOnlyReason, readOnlyReason),
    // Git identity can come from env/auto-detection, so a missing config value
    // must not pre-disable the button; Git itself remains the source of truth.
    commit: capability(!readOnlyReason && !conflictReason && !noStagedReason, readOnlyReason || conflictReason || noStagedReason),
    amend: capability(!readOnlyReason && !operationReason && !noCommitsReason && !conflictReason, readOnlyReason || operationReason || noCommitsReason || conflictReason),
    stash: capability(!readOnlyReason && !operationReason && !noChangeReason, readOnlyReason || operationReason || noChangeReason),
    fetch: capability(!readOnlyReason && !noRemoteReason, readOnlyReason || noRemoteReason),
    pull: capability(!pullReason, pullReason),
    push: capability(!pushReason, pushReason),
    forcePush: capability(!forcePushReason, forcePushReason),
    createBranch: capability(!readOnlyReason && !noCommitsReason, readOnlyReason || noCommitsReason),
    merge: capability(!readOnlyReason && !operationReason && !noCommitsReason, readOnlyReason || operationReason || noCommitsReason),
    rebase: capability(!readOnlyReason && !operationReason && !noCommitsReason, readOnlyReason || operationReason || noCommitsReason),
    cherryPick: capability(!readOnlyReason && !operationReason && !noCommitsReason, readOnlyReason || operationReason || noCommitsReason),
    revert: capability(!readOnlyReason && !operationReason && !noCommitsReason, readOnlyReason || operationReason || noCommitsReason),
    checkoutDetached: capability(!readOnlyReason && !operationReason && !noCommitsReason, readOnlyReason || operationReason || noCommitsReason),
    rollback: capability(!readOnlyReason && !operationReason && !noCommitsReason, readOnlyReason || operationReason || noCommitsReason),
    continueOperation: capability(!continueReason, continueReason),
    skipOperation: capability(!skipReason, skipReason),
    abortOperation: capability(!abortReason, abortReason),
    createTag: capability(!readOnlyReason && !noCommitsReason, readOnlyReason || noCommitsReason),
    deleteTag: capability(!readOnlyReason, readOnlyReason),
    stage: capability(!readOnlyReason, readOnlyReason),
    unstage: capability(!readOnlyReason, readOnlyReason),
    discard: capability(!readOnlyReason, readOnlyReason),
    resolveConflict: capability(!readOnlyReason, readOnlyReason),
  };
}

export async function currentBranchName(repo) {
  const sym = await runGit(repo, ['symbolic-ref', '--quiet', 'HEAD']);
  if (!sym.ok && sym.code !== 1) throw gitErrorFromResult(sym);
  return sym.ok ? sym.stdout.trim().replace(/^refs\/heads\//, '') || null : null;
}

export async function getRepoInfo(repo, { includeStatus = false } = {}) {
  // Limit fan-out to small groups. Never cache write probes or operation state.
  const [status, branch, headPresent, gitDir] = await Promise.all([
    getStatus(repo), currentBranchName(repo), hasHead(repo), getGitDir(repo),
  ]);
  const counts = summarizeCounts(status.files);
  const [log, upstreamRes, names, remoteRes] = await Promise.all([
    headPresent ? gitOrThrow(repo, ['log', '-1', '--no-show-signature', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%cI%x1f%P', 'HEAD']) : null,
    branch ? runGit(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']) : null,
    runGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags']),
    runGit(repo, ['remote']),
  ]);
  let head = null;
  if (log) {
    const parts = log.stdout.replace(/\n$/, '').split('\x1f');
    head = { hash: parts[0], short: parts[1], subject: parts[2], author: parts[3], email: parts[4], date: parts[5], parents: parts[6] ? parts[6].split(' ').filter(Boolean) : [] };
  }
  let upstream = null;
  let upstreamGone = false;
  let ahead = 0;
  let behind = 0;
  if (branch) {
    if (upstreamRes.ok && upstreamRes.stdout.trim()) {
      upstream = upstreamRes.stdout.trim();
      if (headPresent) {
        const cnt = await runGit(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
        if (cnt.ok) {
          const nums = cnt.stdout.trim().split(/\s+/).map(Number);
          ahead = nums[0] || 0;
          behind = nums[1] || 0;
        }
      }
    } else {
      const [remoteRes, mergeRes] = await Promise.all([
        runGit(repo, ['config', '--get', 'branch.' + branch + '.remote']),
        runGit(repo, ['config', '--get', 'branch.' + branch + '.merge']),
      ]);
      if (remoteRes.ok && mergeRes.ok && remoteRes.stdout.trim() && mergeRes.stdout.trim()) {
        const mergeName = mergeRes.stdout.trim().replace(/^refs\/heads\//, '');
        upstream = remoteRes.stdout.trim() === '.' ? mergeName : remoteRes.stdout.trim() + '/' + mergeName;
        upstreamGone = true;
      }
    }
  }
  const refLines = names.ok ? names.stdout.split(/\r?\n/).filter(Boolean) : [];
  const branchCount = refLines.filter((x) => x.startsWith('refs/heads/')).length;
  const tagCount = refLines.filter((x) => x.startsWith('refs/tags/')).length;
  const remoteCount = remoteRes.ok ? remoteRes.stdout.split(/\r?\n/).filter(Boolean).length : 0;
  const [nameRes, emailRes, operation, writable] = await Promise.all([
    runGit(repo, ['config', '--get', 'user.name']),
    runGit(repo, ['config', '--get', 'user.email']),
    getOperationState(repo, gitDir),
    probeRepoWritable(repo, gitDir),
  ]);
  const user = { name: nameRes.ok ? nameRes.stdout.trim() : '', email: emailRes.ok ? emailRes.stdout.trim() : '' };
  const remoteNames = remoteRes.ok ? remoteRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  const upstreamTarget = branch && upstream && !upstreamGone ? await currentUpstreamTarget(repo, branch) : null;
  const upstreamMatchesBranch = upstreamTarget ? upstreamTarget.ref === 'refs/heads/' + branch : true;
  const capabilities = computeRepoCapabilities({
    writable, empty: !headPresent, branch, detached: !branch && headPresent,
    upstream, upstreamGone, ahead, behind, counts, user, operation, remoteCount,
    hasOrigin: remoteNames.includes('origin'), upstreamMatchesBranch,
  });
  return {
    path: repo,
    name: path.basename(repo),
    branch,
    detached: !branch && headPresent,
    empty: !headPresent,
    head,
    upstream,
    upstreamGone,
    ahead,
    behind,
    counts,
    ...(includeStatus && { status: { files: status.files, counts } }),
    writable,
    branchCount,
    tagCount,
    remoteCount,
    user,
    operation,
    capabilities,
  };
}

const REF_FORMAT = '%(refname)%00%(refname:short)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(HEAD)%00%(symref)';

async function readAllRefs(repo, options = {}) {
  const args = ['for-each-ref', '--format=' + REF_FORMAT];
  if (options.mergedInto) args.push('--merged=' + options.mergedInto);
  const r = await gitOrThrow(repo, args, { signal: options.signal });
  return parseRefs(r.stdout);
}

function parseRefs(stdout) {
  const map = {};
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const f = line.split('\0');
    const full = f[0], short = f[1], objectType = f[2], objectName = f[3], peeled = f[4], isHead = f[5], symref = f[6];
    if (full.startsWith('refs/gitrail/')) continue;
    const type = full.startsWith('refs/heads/') ? 'branch' : full.startsWith('refs/tags/') ? 'tag' : full.startsWith('refs/remotes/') ? 'remote' : 'other';
    if (type === 'remote' && (short.endsWith('/HEAD') || symref)) continue;
    const hash = objectType === 'tag' ? (peeled || objectName) : objectName;
    if (!hash) continue;
    if (!map[hash]) map[hash] = [];
    map[hash].push({ type, name: short, current: type === 'branch' && isHead === '*', full });
  }
  const order = { branch: 0, tag: 1, remote: 2, other: 3 };
  for (const list of Object.values(map)) list.sort((a, b) => Number(b.current) - Number(a.current) || order[a.type] - order[b.type] || a.name.localeCompare(b.name));
  return map;
}

const HISTORY_FORMAT = '%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%b%x1e';

function pageInteger(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function onlyMerges(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

export async function getHistory(repo, options = {}) {
  const limit = pageInteger(options.limit, 80, 1, 300);
  let skip = pageInteger(options.skip, 0, 0);
  const current = options.scope === 'current';
  const focus = typeof options.focus === 'string' ? options.focus.trim().toLowerCase() : '';
  if (focus && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(focus)) {
    throw new GitrailError('定位历史需要完整的提交哈希。', { code: 'INVALID_REVISION' });
  }
  const headPresent = await hasHead(repo);
  const refs = current && !headPresent ? {} : await readAllRefs(repo, current ? { mergedInto: 'HEAD' } : {});
  if (!headPresent && (current || !Object.keys(refs).length)) {
    return { commits: [], refs, total: 0, hasMore: false, limit, skip, ...(focus && { focusIndex: -1 }) };
  }
  const revs = current ? ['HEAD'] : ['--exclude=refs/gitrail/*', '--all', ...(headPresent ? ['HEAD'] : [])];
  if (onlyMerges(options.mergesOnly)) revs.unshift('--merges');
  const log = ['log', '--no-show-signature', '--date-order', '--encoding=UTF-8'];
  const readPage = () => gitOrThrow(repo, [...log, '--max-count=' + limit, '--skip=' + skip, '--format=' + HISTORY_FORMAT, ...revs]);
  let total;
  let focusIndex;
  let page;
  if (focus) {
    // A parent walk from the target would lose parallel branches. Use the same
    // order and refs as the page, and count in this pass without an array of IDs.
    const { stdout } = await gitOrThrow(repo, ['rev-list', '--date-order', ...revs], { timeout: 60000 });
    total = 0;
    focusIndex = -1;
    for (let offset = 0; offset < stdout.length;) {
      const end = stdout.indexOf('\n', offset);
      if (stdout.slice(offset, end < 0 ? stdout.length : end).trim() === focus) focusIndex = total;
      total += 1;
      if (end < 0) break;
      offset = end + 1;
    }
    // An explicit window is a refresh hint, never a reason to omit the target.
    if (focusIndex >= 0 && (options.skip == null || focusIndex < skip || focusIndex >= skip + limit)) {
      skip = Math.max(0, Math.min(focusIndex - Math.floor(limit / 2), total - limit));
    }
    if (focusIndex < 0 && skip >= total) skip = 0;
    page = await readPage();
  } else {
    const [count, result] = await Promise.all([gitOrThrow(repo, ['rev-list', '--count', ...revs]), readPage()]);
    total = Number(count.stdout.trim()) || 0;
    page = result;
  }
  const commits = parseHistoryCommits(page.stdout);
  return { commits, refs, total, hasMore: skip + commits.length < total, limit, skip, ...(focus && { focusIndex }) };
}

function parseHistoryCommits(stdout) {
  const commits = [];
  const seen = new Set();
  for (let raw of String(stdout || '').split('\x1e')) {
    if (raw.startsWith('\r\n')) raw = raw.slice(2);
    else if (raw.startsWith('\n')) raw = raw.slice(1);
    if (!raw.trim()) continue;
    const f = raw.split('\x1f');
    if (f.length < 10) continue;
    const hash = f[0];
    if (seen.has(hash)) continue;
    seen.add(hash);
    commits.push({ hash, short: hash.slice(0, 7), parents: f[1] ? f[1].split(' ').filter(Boolean) : [], author: f[2], email: f[3], authorDate: f[4], committer: f[5], committerEmail: f[6], date: f[7], subject: f[8], body: f[9].trim() });
  }
  return commits;
}

// 格式必须以 \x1e 开头：配合 --name-only -z 时，每个提交的字段与文件名列表同属一个记录。
const SEARCH_LOG_FORMAT = '\x1e%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%b';

function parseSearchHistory(stdout) {
  const rows = [];
  for (let raw of String(stdout || '').split('\x1e')) {
    if (raw.startsWith('\r\n')) raw = raw.slice(2);
    else if (raw.startsWith('\n')) raw = raw.slice(1);
    if (!raw.trim()) continue;
    const tokens = raw.split('\0');
    const f = tokens[0].split('\x1f');
    if (f.length < 10) continue;
    const hash = f[0].trim();
    if (!/^[0-9a-f]{40,64}$/i.test(hash)) continue;
    const paths = [];
    for (let index = 1; index < tokens.length; index += 1) {
      const name = index === 1 ? tokens[index].replace(/^\r?\n/, '') : tokens[index];
      if (name) paths.push(name);
    }
    rows.push({
      hash, short: hash.slice(0, 7), parents: f[1] ? f[1].split(' ').filter(Boolean) : [],
      author: f[2], email: f[3], authorDate: f[4], committer: f[5], committerEmail: f[6], date: f[7],
      subject: f[8], body: f[9].trim(), paths,
    });
  }
  return rows;
}

function searchTokens(value) {
  return String(value || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
}

function matchesSearchTokens(haystack, tokens) {
  if (tokens.length === 0) return false;
  const text = String(haystack).toLowerCase();
  return tokens.every((token) => text.includes(token));
}

const searchCache = createSearchCache();

// Watch notifications may be coalesced or absent. Validate refs, upstream
// names and every worktree HEAD directly, including detached checkouts.
async function searchSnapshot(repo, signal) {
  const [head, refs, trees] = await Promise.all([
    runGit(repo, ['rev-parse', '--is-shallow-repository', '--git-common-dir', '--verify', '--quiet', 'HEAD'], { signal }),
    runGit(repo, ['for-each-ref', '--format=' + REF_FORMAT + '%00%(upstream:short)'], { signal }),
    runGit(repo, ['worktree', 'list', '--porcelain', '-z'], { signal }),
  ]);
  if (![head, refs, trees].every((r) => r.ok && !r.stderr)) return null;
  const [shallow, common, oid, ...extra] = head.stdout.trimEnd().split(/\r?\n/);
  if (shallow !== 'false' || !common || extra.length || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid)) return null;
  // Grafts and a shallow boundary can change reachability without moving refs.
  try { await fs.stat(path.resolve(repo, common, 'info', 'grafts')); return null; }
  catch (error) { if (error.code !== 'ENOENT') return null; }
  const revision = createHash('sha256').update(repo).update('\0').update(head.stdout)
    .update(refs.stdout).update('\0').update(trees.stdout).digest('hex');
  return { revision, refs: refs.stdout };
}

export async function searchRepository(repo, options = {}) {
  return readSearch(repo, options, true);
}

async function readSearch(repo, options, retry) {
  const query = String(options.q ?? options.query ?? '').trim();
  const tokens = searchTokens(query);
  const scope = options.scope === 'current' ? 'current' : 'all';
  const mergesOnly = onlyMerges(options.mergesOnly);
  const limit = pageInteger(options.limit, 100, 1, 500);
  const skip = pageInteger(options.skip, 0, 0);
  const result = {
    query, scope, commits: [], refs: {}, total: 0, hasMore: false, limit, skip,
    branches: [], tags: [], authors: [], paths: [],
    totals: { commits: 0, branches: 0, tags: 0, authors: 0, paths: 0 },
  };
  if (tokens.length === 0) return result;
  const signal = options.signal;
  const request = { query, scope, skip, limit };
  const key = createHash('sha256').update(JSON.stringify([scope, mergesOnly, tokens])).digest('hex');
  const snapshot = await searchSnapshot(repo, signal);
  const cached = searchCache.read(snapshot?.revision, key, request);
  if (cached) return cached;

  const headPresent = Boolean(snapshot) || await hasHead(repo);
  if (scope === 'current' && !headPresent) return result;
  const refs = scope === 'all' && snapshot ? parseRefs(snapshot.refs)
    : await readAllRefs(repo, { mergedInto: scope === 'current' ? 'HEAD' : null, signal });
  if (!headPresent && !Object.keys(refs).length) return result;
  const revArgs = scope === 'current' ? ['HEAD'] : ['--exclude=refs/gitrail/*', '--all', ...(headPresent ? ['HEAD'] : [])];
  const [logRes, branchData, tags] = await Promise.all([
    gitOrThrow(repo, ['log', '--no-show-signature', '--date-order', '--encoding=UTF-8', '--format=' + SEARCH_LOG_FORMAT, '--name-only', '-z', ...revArgs],
      { maxBuffer: 256 * 1024 * 1024, timeout: 60000, signal }),
    listBranches(repo, { signal, forSearch: true }),
    listTags(repo, { signal }),
  ]);
  const allRows = parseSearchHistory(logRes.stdout);
  // Branches and tags remain navigable independently of the commit filter.
  const reachable = new Set(allRows.map((row) => row.hash));
  const rows = mergesOnly ? allRows.filter((row) => row.parents.length > 1) : allRows;
  const refNames = new Map();
  for (const [hash, list] of Object.entries(refs)) refNames.set(hash, list.map((entry) => entry.name).join('\n'));
  const authorMap = new Map();
  const pathCounts = new Map();
  for (const row of rows) {
    const key = row.author + '\0' + row.email;
    const author = authorMap.get(key);
    if (author) author.count += 1;
    else authorMap.set(key, { name: row.author, email: row.email, count: 1 });
    for (const path of new Set(row.paths)) pathCounts.set(path, (pathCounts.get(path) || 0) + 1);
  }
  const matchedCommits = [];
  for (const row of rows) {
    const fields = {
      message: (row.subject + '\n' + row.body).toLowerCase(),
      author: (row.author + '\n' + row.email).toLowerCase(),
      hash: (row.hash + '\n' + row.short).toLowerCase(),
      path: row.paths.join('\n').toLowerCase(),
      ref: (refNames.get(row.hash) || '').toLowerCase(),
    };
    const combined = [fields.message, fields.author, fields.hash, fields.path, fields.ref].join('\n');
    if (!tokens.every((token) => combined.includes(token))) continue;
    const matchedFields = Object.keys(fields).filter((name) => tokens.every((token) => fields[name].includes(token)));
    const matchedPaths = tokens.some((token) => fields.path.includes(token))
      ? row.paths.filter((path) => tokens.some((token) => path.toLowerCase().includes(token))).slice(0, 8)
      : [];
    const { paths: _paths, ...commit } = row;
    matchedCommits.push({ ...commit, matchedFields, matchedPaths });
  }
  const branchHits = [];
  for (const branch of branchData.local) {
    const haystack = [branch.name, branch.upstream || '', branch.subject || '', branch.author || '', branch.hash].join('\n');
    if (scope === 'current' && !reachable.has(branch.hash)) continue;
    if (matchesSearchTokens(haystack, tokens)) branchHits.push({ name: branch.name, hash: branch.hash, current: Boolean(branch.current), remote: false, remoteName: null, branch: branch.name, date: branch.date, author: branch.author, subject: branch.subject, upstream: branch.upstream || null });
  }
  for (const remote of branchData.remote) {
    const haystack = [remote.name, remote.subject || '', remote.author || '', remote.hash].join('\n');
    if (scope === 'current' && !reachable.has(remote.hash)) continue;
    if (matchesSearchTokens(haystack, tokens)) branchHits.push({ name: remote.name, hash: remote.hash, current: false, remote: true, remoteName: remote.remote, branch: remote.branch, date: remote.date, author: remote.author, subject: remote.subject, upstream: null });
  }
  const tagHits = [];
  for (const tag of tags) {
    const haystack = [tag.name, tag.message || '', tag.targetSubject || '', tag.targetAuthor || '', tag.tagger || '', tag.hash].join('\n');
    if (scope === 'current' && !reachable.has(tag.hash)) continue;
    if (matchesSearchTokens(haystack, tokens)) tagHits.push(tag);
  }
  const authorHits = [...authorMap.values()]
    .filter((entry) => matchesSearchTokens(entry.name + '\n' + entry.email, tokens))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const pathHits = [...pathCounts.entries()]
    .map(([path, count]) => ({ path, count }))
    .filter((entry) => matchesSearchTokens(entry.path, tokens))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  const full = {
    commits: matchedCommits, refs, branches: branchHits, tags: tagHits,
    authors: authorHits.slice(0, 20), paths: pathHits.slice(0, 30),
    totals: { commits: matchedCommits.length, branches: branchHits.length, tags: tagHits.length, authors: authorHits.length, paths: pathHits.length },
  };
  if (snapshot) {
    const after = await searchSnapshot(repo, signal);
    if (after?.revision !== snapshot.revision) {
      if (retry && !signal?.aborted) return readSearch(repo, options, false);
      throw new GitrailError('搜索时仓库引用持续变化，请稍后重新搜索。', { status: 409, code: 'SEARCH_CHANGED' });
    }
    full.revision = snapshot.revision;
    if (!signal?.aborted) searchCache.write(snapshot.revision, key, full);
  } else {
    // Uncacheable histories (e.g. shallow clones) can still paginate. Compare
    // ordered results before appending a page, even if their count is unchanged.
    const revision = createHash('sha256').update(repo).update('\0');
    for (const commit of matchedCommits) revision.update(commit.hash).update('\0');
    for (const ref of [...branchHits, ...tagHits]) revision.update(ref.name).update('\0').update(ref.hash).update('\0');
    for (const [hash, names] of refNames) revision.update(hash).update(names).update('\0');
    full.revision = revision.digest('hex');
  }
  return searchPage(full, request);
}

export async function getFileHistory(repo, file, options = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new GitrailError('缺少文件路径。', { code: 'FILE_REQUIRED' });
  const [rel] = assertRelativePaths(repo, [file]);
  if (rel.split('/').some((part) => part.toLowerCase() === '.git')) throw new GitrailError('不能读取 Git 内部目录的历史。', { code: 'INVALID_PATH' });
  const limit = pageInteger(options.limit, 50, 1, 200);
  const skip = pageInteger(options.skip, 0, 0);
  const all = options.all === true || options.all === 1 || options.all === '1' || options.all === 'true';
  const follow = !(options.follow === false || options.follow === '0' || options.follow === 'false');
  const empty = { file: rel, rev: null, all, follow, commits: [], total: 0, hasMore: false, limit, skip };
  const headPresent = await hasHead(repo);
  let rev = null;
  if (!all) {
    if (options.rev) rev = await resolveCommit(repo, options.rev);
    else if (headPresent) rev = 'HEAD';
    else return empty;
  }
  let commits = [];
  if (all && follow) {
    // --follow with multiple branches only walks one chain. Discover the rename
    // alias set from the target path, then query all refs for every alias so a
    // side branch that edited the pre-rename name is not silently lost.
    const logEnv = { GIT_LITERAL_PATHSPECS: '1' };
    const aliases = [rel];
    const knownAliases = new Set([rel]);
    for (let index = 0; index < aliases.length && index < 32; index += 1) {
      const renameArgs = ['log', '--exclude=refs/gitrail/*', '--all'];
      if (headPresent) renameArgs.push('HEAD');
      renameArgs.push('--follow', '--diff-filter=R', '--name-status', '-z', '--format=%x1e%H', '--', aliases[index]);
      const renames = await runGit(repo, renameArgs, { maxBuffer: 64 * 1024 * 1024, timeout: 60000, env: logEnv });
      if (!renames.ok) continue;
      for (const match of renames.stdout.matchAll(/(?:^|\0|\n)R\d+\0([^\0]+)\0([^\0]+)\0/g)) {
        const oldPath = match[1];
        if (oldPath && !knownAliases.has(oldPath)) { knownAliases.add(oldPath); aliases.push(oldPath); }
      }
    }
    const args = ['log', '--date-order', '--encoding=UTF-8', '--format=' + HISTORY_FORMAT, '--exclude=refs/gitrail/*', '--all'];
    if (headPresent) args.push('HEAD');
    args.push('--', ...aliases);
    const r = await runGit(repo, args, { maxBuffer: 128 * 1024 * 1024, timeout: 60000, env: logEnv });
    if (!r.ok) throw gitErrorFromResult(r);
    commits = parseHistoryCommits(r.stdout);
  } else {
    const args = ['log', '--date-order', '--encoding=UTF-8'];
    if (follow) args.push('--follow');
    args.push('--format=' + HISTORY_FORMAT);
    if (all) {
      args.push('--exclude=refs/gitrail/*', '--all');
      if (headPresent) args.push('HEAD');
    } else args.push(rev);
    args.push('--', rel);
    const r = await runGit(repo, args, { maxBuffer: 128 * 1024 * 1024, timeout: 60000, env: { GIT_LITERAL_PATHSPECS: '1' } });
    if (!r.ok) throw gitErrorFromResult(r);
    commits = parseHistoryCommits(r.stdout);
  }
  const total = commits.length;
  const page = commits.slice(skip, skip + limit);
  return { file: rel, rev: rev || null, all, follow, commits: page, total, hasMore: skip + page.length < total, limit, skip };
}

export async function getBlame(repo, file, options = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new GitrailError('缺少文件路径。', { code: 'FILE_REQUIRED' });
  const [rel] = assertRelativePaths(repo, [file]);
  if (rel.split('/').some((part) => part.toLowerCase() === '.git')) throw new GitrailError('不能读取 Git 内部目录的 Blame。', { code: 'INVALID_PATH' });
  const headPresent = await hasHead(repo);
  const revArg = options.rev || (headPresent ? 'HEAD' : null);
  if (!revArg) throw new GitrailError('仓库还没有提交，暂时无法查看 Blame。', { code: 'EMPTY_REPO' });
  const rev = await resolveCommit(repo, revArg);
  const r = await runGit(repo, ['blame', '--line-porcelain', rev, '--', rel], { maxBuffer: 256 * 1024 * 1024, timeout: 60000, env: { GIT_LITERAL_PATHSPECS: '1' } });
  if (!r.ok) {
    const detail = r.stderr || r.stdout || '';
    if (/binary file/i.test(detail)) throw new GitrailError('这是二进制文件，无法查看逐行 Blame。', { code: 'BINARY_FILE', detail: detail.trim().slice(0, 2000) });
    if (/no such path|does not exist in|no such file/i.test(detail)) throw new GitrailError('该版本中找不到这个文件：' + rel, { status: 404, code: 'FILE_NOT_FOUND', detail: detail.trim().slice(0, 2000) });
    throw gitErrorFromResult(r);
  }
  const allLines = [];
  let current = null;
  for (const raw of r.stdout.split('\n')) {
    if (raw.startsWith('\t')) {
      if (current) allLines.push({ ...current, content: raw.slice(1) });
      continue;
    }
    const header = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(raw);
    if (header) {
      current = { commit: header[1], short: header[1].slice(0, 7), line: Number(header[2]), author: '', email: '', date: '', summary: '' };
      continue;
    }
    if (!current) continue;
    if (raw.startsWith('author-mail ')) current.email = raw.slice(12).trim().replace(/^<|>$/g, '');
    else if (raw.startsWith('author ')) current.author = raw.slice(7).trim();
    else if (raw.startsWith('author-time ')) { const seconds = Number(raw.slice(12)); if (Number.isFinite(seconds)) current.date = new Date(seconds * 1000).toISOString(); }
    else if (raw.startsWith('summary ')) current.summary = raw.slice(8);
  }
  const limit = Math.min(Math.max(Number(options.limit) || 2000, 1), 5000);
  const lines = allLines.slice(0, limit);
  const contributorMap = new Map();
  for (const line of allLines) {
    const existing = contributorMap.get(line.commit);
    if (existing) existing.lines += 1;
    else contributorMap.set(line.commit, { hash: line.commit, short: line.short, author: line.author, email: line.email, date: line.date, summary: line.summary, lines: 1 });
  }
  return {
    file: rel, rev, short: rev.slice(0, 7), lines, lineCount: allLines.length,
    truncated: lines.length < allLines.length, limit,
    contributors: [...contributorMap.values()].sort((a, b) => b.lines - a.lines).slice(0, 30),
  };
}

function buildUntrackedPatch(relPath, content) {
  const header = 'diff --git a/' + relPath + ' b/' + relPath + '\nnew file mode 100644\n--- /dev/null\n+++ b/' + relPath + '\n';
  if (content === null) return header + 'Binary files /dev/null and b/' + relPath + ' differ\n';
  if (content.length === 0) return header;
  const endsWithNewline = content.endsWith('\n');
  const body = endsWithNewline ? content.slice(0, -1) : content;
  const rows = body.split(/\r?\n/);
  let patch = header + '@@ -0,0 +1,' + rows.length + ' @@\n';
  patch += rows.map((row) => '+' + row.replace(/\r$/, '')).join('\n') + '\n';
  if (!endsWithNewline) patch += '\\ No newline at end of file\n';
  return patch;
}

export async function getDiff(repo, file, staged = false) {
  const [rel] = assertRelativePaths(repo, [file]);
  const spec = literalPathspec(rel);
  if (rel.split('/').some((part) => part.toLowerCase() === '.git')) {
    throw new GitrailError('不能读取 Git 内部目录的差异。', { code: 'INVALID_PATH' });
  }
  const status = await getStatus(repo);
  const changed = status.files.find((entry) => entry.path === rel || entry.origPath === rel);
  if (!changed) throw new GitrailError('该文件当前不在更改列表中，无法读取差异。', { status: 404, code: 'FILE_NOT_CHANGED' });
  let patch = '';
  let untracked = false;
  let binary = false;
  let truncated = false;
  if (!staged) {
    const tracked = await runGit(repo, ['ls-files', '--error-unmatch', '--', spec]);
    if (!tracked.ok) {
      untracked = true;
      const abs = path.resolve(repo, rel);
      let stat;
      try { stat = await fs.lstat(abs); } catch { stat = null; }
      if (stat && stat.isSymbolicLink()) throw new GitrailError('不支持读取符号链接的差异。', { code: 'UNSAFE_PATH' });
      if (stat && stat.isFile()) {
        const realRoot = await fs.realpath(repo);
        const realAbs = await fs.realpath(abs);
        const relativeReal = path.relative(realRoot, realAbs);
        if (relativeReal.startsWith('..') || path.isAbsolute(relativeReal)) {
          throw new GitrailError('文件实际指向仓库外的位置，已拒绝读取。', { code: 'UNSAFE_PATH' });
        }
        if (stat.size > 1024 * 1024) {
          patch = 'diff --git a/' + rel + ' b/' + rel + '\nnew file mode 100644\n--- /dev/null\n+++ b/' + rel + '\nBinary files /dev/null and b/' + rel + ' differ (file larger than 1 MB)\n';
          binary = true; truncated = true;
        } else {
          const buf = await fs.readFile(abs);
          const sample = buf.subarray(0, Math.min(buf.length, 8000));
          binary = sample.includes(0);
          const content = binary ? null : buf.toString('utf8');
          patch = buildUntrackedPatch(rel, content);
        }
      }
    }
  }
  if (!untracked) {
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3'];
    if (staged) args.push('--cached');
    // A staged rename is reported by status as path=new (+origPath=old). A
    // pathspec limited to the new path makes Git print the file as brand new,
    // hiding the rename and making partial unstage impossible to reason about.
    // Include both sides and explicitly ask for rename detection so the diff
    // contains only the real modifications plus rename metadata.
    let specs = [spec];
    if (changed.origPath) {
      specs = [literalPathspec(changed.path), literalPathspec(changed.origPath)];
      args.push('--find-renames');
    }
    args.push('--', ...specs);
    const r = await runGit(repo, args, { allowNoDiff: true });
    if (!r.ok && r.code !== 1) throw gitErrorFromResult(r);
    patch = r.stdout;
    if (patch.includes('Binary files ') || patch.includes('GIT binary patch')) binary = true;
  }
  if (patch.length > 600000) { patch = patch.slice(0, 600000); truncated = true; }
  return { patch, staged: Boolean(staged), file, untracked, binary, truncated };
}

export async function getCommitDetail(repo, rev) {
  const hash = await resolveCommit(repo, rev);
  const fmt = '%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%b';
  const [info, patchRes, numstat] = await Promise.all([
    gitOrThrow(repo, ['show', '-s', '--no-show-signature', '--format=' + fmt, hash]),
    gitOrThrow(repo, ['show', '--format=', '--patch', '--find-renames', '--first-parent', '--root', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=3', hash], { maxBuffer: 96 * 1024 * 1024 }),
    runGit(repo, ['show', '--format=', '--numstat', '--find-renames', '--first-parent', '--root', hash]),
  ]);
  const f = info.stdout.replace(/\n$/, '').split('\x1f');
  const parents = f[1] ? f[1].split(' ').filter(Boolean) : [];
  let patch = patchRes.stdout;
  const truncated = patch.length > 500000;
  if (truncated) patch = patch.slice(0, 500000);
  const files = [];
  if (numstat.ok) {
    for (const line of numstat.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      files.push({ additions: parts[0] === '-' ? null : Number(parts[0]) || 0, deletions: parts[1] === '-' ? null : Number(parts[1]) || 0, path: parts.slice(2).join('\t'), binary: parts[0] === '-' });
    }
  }
  let additions = 0, deletions = 0;
  for (const file of files) { additions += file.additions || 0; deletions += file.deletions || 0; }
  return { hash: f[0], short: f[0].slice(0, 7), parents, author: f[2], email: f[3], authorDate: f[4], committer: f[5], committerEmail: f[6], date: f[7], subject: f[8], body: f[9].trim(), isMerge: parents.length > 1, additions, deletions, files, patch, patchTruncated: truncated };
}

function parseUpstreamTrack(track) {
  const result = { ahead: 0, behind: 0, gone: false };
  if (!track) return result;
  if (/gone/i.test(track)) result.gone = true;
  const a = track.match(/ahead (\d+)/i); if (a) result.ahead = Number(a[1]);
  const b = track.match(/behind (\d+)/i); if (b) result.behind = Number(b[1]);
  return result;
}

export async function listBranches(repo, { signal, forSearch = false } = {}) {
  const localFmt = '%(refname:short)%00%(objectname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:iso-strict)%00%(authorname)%00%(subject)';
  const localRes = await gitOrThrow(repo, ['for-each-ref', '--sort=-committerdate', '--format=' + localFmt, 'refs/heads'], { signal });
  const mergedRes = forSearch ? null : await runGit(repo, ['branch', '--merged', 'HEAD', '--format=%(refname:short)'], { signal });
  const merged = new Set(mergedRes?.ok ? mergedRes.stdout.split(/\r?\n/).filter(Boolean) : []);
  const local = [];
  for (const line of localRes.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const p = line.split('\0');
    if (p.length < 8) continue;
    const track = parseUpstreamTrack(p[4]);
    local.push({ name: p[0], hash: p[1], current: p[2] === '*', upstream: p[3] || null, ahead: track.ahead, behind: track.behind, upstreamGone: track.gone, date: p[5], author: p[6], subject: p[7], merged: merged.has(p[0]) });
  }
  local.sort((a, b) => Number(b.current) - Number(a.current) || String(b.date).localeCompare(String(a.date)));
  const remoteFmt = '%(refname)%00%(refname:short)%00%(objectname)%00%(*objectname)%00%(committerdate:iso-strict)%00%(authorname)%00%(subject)%00%(symref)';
  const remoteRes = await gitOrThrow(repo, ['for-each-ref', '--sort=-committerdate', '--format=' + remoteFmt, 'refs/remotes'], { signal });
  const remote = [];
  for (const line of remoteRes.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const p = line.split('\0');
    if (p.length < 8) continue;
    const full = p[0], name = p[1];
    if (p[7] || name.endsWith('/HEAD')) continue;
    const shortName = full.replace(/^refs\/remotes\//, '');
    const slash = shortName.indexOf('/');
    const remoteName = slash === -1 ? 'origin' : shortName.slice(0, slash);
    const branchName = slash === -1 ? shortName : shortName.slice(slash + 1);
    remote.push({ name, remote: remoteName, branch: branchName, hash: p[3] || p[2], date: p[4], author: p[5], subject: p[6] });
  }
  remote.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return { local, remote };
}

export async function validateBranchName(repo, name) {
  if (typeof name !== 'string' || !name.trim() || name.trim() !== name || name.length > 150 || name.startsWith('-') || name === 'HEAD') {
    throw new GitrailError('分支名称不合法。请使用简洁的名称，例如 feature/search。', { code: 'INVALID_BRANCH_NAME' });
  }
  const r = await runGit(repo, ['check-ref-format', '--branch', name]);
  if (!r.ok) throw new GitrailError('分支名称不合法。请使用简洁的名称，例如 feature/search。', { code: 'INVALID_BRANCH_NAME', detail: r.stderr.trim() });
  return name;
}

export async function createBranch(repo, name, startRev, checkout = false) {
  await validateBranchName(repo, name);
  const start = await resolveCommit(repo, startRev || 'HEAD');
  const args = checkout ? ['switch', '-c', name, start] : ['branch', name, start];
  const r = await runGit(repo, args, { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name, hash: start, checkedOut: Boolean(checkout), output: cleanOutput(r) };
}

export async function switchBranch(repo, name) {
  await validateBranchName(repo, name);
  const exists = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + name]);
  if (!exists.ok) throw new GitrailError('找不到本地分支：' + name, { status: 404, code: 'BRANCH_NOT_FOUND' });
  const r = await runGit(repo, ['switch', name], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name, output: cleanOutput(r) };
}

export async function checkoutDetached(repo, rev) {
  const hash = await resolveCommit(repo, rev);
  await assertNoOperation(repo);
  const r = await runGit(repo, ['switch', '--detach', hash], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { hash, output: cleanOutput(r) };
}

export async function checkoutRemote(repo, remoteBranch, localName) {
  if (typeof remoteBranch !== 'string' || !remoteBranch.includes('/') || remoteBranch.startsWith('-')) throw new GitrailError('无效的远程分支。', { code: 'INVALID_REMOTE_BRANCH' });
  const fullRef = 'refs/remotes/' + remoteBranch;
  const exists = await runGit(repo, ['show-ref', '--verify', '--quiet', fullRef]);
  if (!exists.ok) throw new GitrailError('找不到远程分支：' + remoteBranch, { status: 404, code: 'BRANCH_NOT_FOUND' });
  const derived = localName || remoteBranch.slice(remoteBranch.indexOf('/') + 1);
  await validateBranchName(repo, derived);
  if ((await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + derived])).ok) throw new GitrailError('本地已存在同名分支：' + derived, { code: 'BRANCH_EXISTS' });
  const r = await runGit(repo, ['switch', '--track', '-c', derived, fullRef], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name: derived, remoteBranch, output: cleanOutput(r) };
}

export async function renameBranch(repo, oldName, newName) {
  await validateBranchName(repo, oldName);
  await validateBranchName(repo, newName);
  if (oldName === newName) throw new GitrailError('新名称与原名称相同。', { code: 'SAME_NAME' });
  const r = await runGit(repo, ['branch', '-m', oldName, newName], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { oldName, newName, output: cleanOutput(r) };
}

export async function deleteBranch(repo, name, force = false) {
  await validateBranchName(repo, name);
  const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (sym.ok && sym.stdout.trim() === name) throw new GitrailError('不能删除当前所在的分支。', { code: 'CURRENT_BRANCH' });
  const r = await runGit(repo, ['branch', force ? '-D' : '-d', name], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name, output: cleanOutput(r) };
}

export async function mergeBranch(repo, source, noFf = false) {
  await assertNoOperation(repo);
  if (typeof source !== 'string' || !source.trim() || source.startsWith('-')) throw new GitrailError('无效的分支名称。', { code: 'INVALID_BRANCH' });
  await resolveCommit(repo, source);
  const args = ['merge', '--no-edit'];
  if (noFf) args.push('--no-ff');
  args.push(source);
  const r = await runGit(repo, args, { allowFail: true, timeout: 60000 });
  if (r.ok) return { output: cleanOutput(r) };
  const state = await getOperationState(repo);
  if (state && state.type === 'merge') throw conflictErrorFromResult(r);
  throw gitErrorFromResult(r);
}

export async function rebaseBranch(repo, onto) {
  await assertNoOperation(repo);
  if (typeof onto !== 'string' || !onto.trim() || onto.startsWith('-')) throw new GitrailError('无效的目标分支。', { code: 'INVALID_BRANCH' });
  await resolveCommit(repo, onto);
  const r = await runGit(repo, ['rebase', onto], { allowFail: true, timeout: 60000 });
  if (r.ok) return { output: cleanOutput(r) };
  const state = await getOperationState(repo);
  if (state && state.type === 'rebase') throw conflictErrorFromResult(r);
  throw gitErrorFromResult(r);
}

function normalizeRebaseMessage(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
}

function firstRebaseLine(message) {
  return normalizeRebaseMessage(message).split('\n')[0].trim();
}

function rebaseTodoError(code, message, extra = {}) {
  return { code, message, ...extra };
}

// Validate a user-supplied todo list against the commits in the rebase range and
// predict the resulting history without touching the repository.
export function planRebaseTodo(commits, todo) {
  if (!Array.isArray(todo)) {
    return { errors: [rebaseTodoError('INVALID_TODO', '待办列表格式无效。')], steps: [], result: [], summary: null };
  }
  const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
  const errors = [];
  const seen = new Set();
  const items = [];
  todo.forEach((raw, index) => {
    const hash = typeof raw?.hash === 'string' ? raw.hash.trim() : '';
    const action = typeof raw?.action === 'string' ? raw.action : '';
    const commit = byHash.get(hash) || null;
    if (!commit) errors.push(rebaseTodoError('UNKNOWN_COMMIT', '待办列表中包含不属于该范围的提交。', { index, hash }));
    if (commit && seen.has(hash)) errors.push(rebaseTodoError('DUPLICATE_COMMIT', '提交 ' + commit.short + ' 在待办列表中出现了多次。', { index, hash }));
    if (commit) seen.add(hash);
    if (!REBASE_ACTIONS.includes(action)) errors.push(rebaseTodoError('INVALID_ACTION', '未知的待办动作：' + (action || '(空)'), { index, hash }));
    const message = normalizeRebaseMessage(raw?.message ?? '');
    if (action === 'reword' && !message.trim()) errors.push(rebaseTodoError('REWORD_MESSAGE_REQUIRED', '改词（reword）需要填写新的提交信息' + (commit ? '：' + commit.short : '。'), { index, hash }));
    if (message.length > 30000) errors.push(rebaseTodoError('MESSAGE_TOO_LONG', '提交信息过长（最多 30000 个字符）。', { index, hash }));
    items.push({ index, hash, action, message, commit });
  });
  for (const commit of commits) {
    if (!seen.has(commit.hash)) errors.push(rebaseTodoError('MISSING_COMMIT', '待办列表缺少提交 ' + commit.short + '（' + commit.subject + '）。如果要删除它，请把动作设为 drop。', { hash: commit.hash }));
  }
  let hasKept = false;
  for (const item of items) {
    if (item.action === 'drop') continue;
    if ((item.action === 'squash' || item.action === 'fixup') && !hasKept) {
      errors.push(rebaseTodoError('SQUASH_WITHOUT_PARENT', (item.action === 'squash' ? 'squash' : 'fixup') + ' 前面没有可以合并的提交。第一个保留的提交必须是 pick 或 reword。', { index: item.index, hash: item.hash }));
    }
    hasKept = true;
  }
  if (errors.length > 0) return { errors, steps: [], result: [], summary: null };

  const steps = items.map((item) => ({
    index: item.index,
    action: item.action,
    hash: item.hash,
    short: item.commit.short,
    subject: item.commit.subject,
    resultSubject: null,
    dropped: item.action === 'drop',
  }));
  const kept = items.filter((item) => item.action !== 'drop');
  const result = [];
  let cursor = 0;
  let groupIndex = 0;
  while (cursor < kept.length) {
    const group = [kept[cursor]];
    cursor += 1;
    while (cursor < kept.length && (kept[cursor].action === 'squash' || kept[cursor].action === 'fixup')) {
      group.push(kept[cursor]);
      cursor += 1;
    }
    const leader = group[0];
    const hasSquash = group.some((item) => item.action === 'squash');
    const hasFixup = group.some((item) => item.action === 'fixup');
    const leaderMessage = leader.action === 'reword' ? (leader.message || leader.commit.message) : leader.commit.message;
    let override = '';
    for (const member of group.slice(1)) {
      if (member.message.trim()) override = member.message;
    }
    let message = leaderMessage;
    if (hasSquash) {
      if (override.trim()) message = override;
      else {
        const parts = [leaderMessage];
        for (const member of group.slice(1)) if (member.action === 'squash') parts.push(member.commit.message);
        message = parts.join('\n\n');
      }
    } else if (leader.action !== 'reword') {
      message = leader.commit.message;
    }
    message = normalizeRebaseMessage(message);
    const subject = firstRebaseLine(message) || leader.commit.subject;
    const kind = hasSquash ? 'squash' : (hasFixup ? 'fixup' : (leader.action === 'reword' ? 'reword' : 'pick'));
    result.push({
      kind,
      sources: group.map((item) => item.hash),
      sourceShorts: group.map((item) => item.commit.short),
      subject,
      message,
      originalSubject: leader.commit.subject,
      group: groupIndex,
    });
    for (const member of group) {
      steps[member.index].resultSubject = subject;
      steps[member.index].group = groupIndex;
    }
    groupIndex += 1;
  }
  const counts = { pick: 0, reword: 0, squash: 0, fixup: 0, drop: 0 };
  for (const item of items) counts[item.action] += 1;
  const droppedHashes = new Set(items.filter((item) => item.action === 'drop').map((item) => item.hash));
  const keptOrder = items.filter((item) => item.action !== 'drop').map((item) => item.hash);
  const originalKeptOrder = commits.map((commit) => commit.hash).filter((hash) => !droppedHashes.has(hash));
  const reordered = keptOrder.join(',') !== originalKeptOrder.join(',');
  const summary = {
    original: commits.length,
    result: result.length,
    pick: counts.pick,
    reword: counts.reword,
    squash: counts.squash,
    fixup: counts.fixup,
    drop: counts.drop,
    reordered,
    changed: counts.reword + counts.squash + counts.fixup + counts.drop > 0 || reordered,
  };
  return { errors, steps, result, summary };
}

export async function getRebaseRange(repo, baseRev) {
  if (typeof baseRev !== 'string' || !baseRev.trim() || baseRev.startsWith('-')) {
    throw new GitrailError('请选择一个变基基准提交。', { code: 'REBASE_BASE_REQUIRED' });
  }
  const base = await resolveCommit(repo, baseRev);
  const headRes = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headRes.ok) throw new GitrailError('当前仓库还没有提交，无法进行交互式变基。', { code: 'NO_HEAD' });
  const head = headRes.stdout.trim();
  if (base === head) throw new GitrailError('所选范围为空：基准提交已经是当前 HEAD。请选择要改写的提交。', { code: 'EMPTY_REBASE_RANGE' });
  const mergeBaseRes = await runGit(repo, ['merge-base', base, head]);
  const mergeBase = mergeBaseRes.ok ? mergeBaseRes.stdout.trim() : '';
  if (!mergeBase) throw new GitrailError('所选基准与当前 HEAD 没有共同历史，无法交互式变基。', { code: 'REBASE_BASE_NOT_ANCESTOR' });

  const fmt = '%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e';
  const logRes = await gitOrThrow(repo, ['log', '--reverse', '--topo-order', '--format=' + fmt, base + '..' + head], { maxBuffer: 64 * 1024 * 1024 });
  const commits = [];
  for (let part of logRes.stdout.split('\x1e')) {
    part = part.replace(/^\r?\n/, '');
    if (!part.trim()) continue;
    const f = part.split('\x1f');
    if (f.length < 7) continue;
    const parents = f[1] ? f[1].split(' ').filter(Boolean) : [];
    const subject = f[5].trim();
    const body = f[6].replace(/\s+$/, '');
    const message = normalizeRebaseMessage(body.trim() ? subject + '\n\n' + body.trim() : subject);
    commits.push({ hash: f[0], short: f[0].slice(0, 7), parents, author: f[2], email: f[3], authorDate: f[4], subject, body: body.trim(), message });
  }

  const blockers = [];
  const operation = await getOperationState(repo);
  if (operation) blockers.push({ code: 'OPERATION_IN_PROGRESS', message: '当前有未完成的' + operation.label.replace('进行中', '') + '，请先继续或中止它。' });
  const status = await getStatus(repo);
  if (status.files.some((file) => !file.untracked)) blockers.push({ code: 'DIRTY_WORKTREE', message: '当前有未提交的更改。请先提交或储藏它们，再开始交互式变基。' });
  if (commits.length === 0) blockers.push({ code: 'EMPTY_REBASE_RANGE', message: '所选范围内没有可改写的提交。' });
  if (commits.length > REBASE_MAX_COMMITS) blockers.push({ code: 'RANGE_TOO_LARGE', message: '一次最多重写 ' + REBASE_MAX_COMMITS + ' 个提交，请选择更近的起始提交。' });
  let nonLinear = commits.some((commit) => commit.parents.length !== 1);
  if (!nonLinear) {
    for (let i = 0; i < commits.length; i++) {
      const expected = i === 0 ? mergeBase : commits[i - 1].hash;
      if (commits[i].parents[0] !== expected) { nonLinear = true; break; }
    }
  }
  if (nonLinear) blockers.push({ code: 'NON_LINEAR_HISTORY', message: '所选范围包含合并提交或非线性历史。交互式变基目前仅支持线性的提交序列。' });

  const warnings = [];
  const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : null;
  if (!branch) warnings.push({ code: 'DETACHED_HEAD', message: '当前处于分离 HEAD 状态；变基完成后不会移动任何本地分支。' });
  else {
    const upstream = await runGit(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
    if (upstream.ok && upstream.stdout.trim()) warnings.push({ code: 'UPSTREAM_BRANCH', message: '当前分支已有上游 ' + upstream.stdout.trim() + '。重写已推送的历史后需要强制推送，Gitrail 不提供强推。' });
  }
  if (status.files.some((file) => file.untracked)) warnings.push({ code: 'UNTRACKED_FILES', message: '工作区存在未跟踪文件，它们不会进入变基；若与重放的提交冲突，Git 会中止并保留现场。' });

  const baseSubjectRes = await runGit(repo, ['show', '-s', '--format=%s', base]);
  const headSubjectRes = await runGit(repo, ['show', '-s', '--format=%s', head]);
  return {
    base: { hash: base, short: base.slice(0, 7), subject: baseSubjectRes.ok ? baseSubjectRes.stdout.trim() : '' },
    head: { hash: head, short: head.slice(0, 7), subject: headSubjectRes.ok ? headSubjectRes.stdout.trim() : '' },
    branch,
    detached: !branch,
    mergeBase,
    commits,
    blockers,
    warnings,
  };
}

export async function previewInteractiveRebase(repo, { base, todo } = {}) {
  const range = await getRebaseRange(repo, base);
  const input = Array.isArray(todo) ? todo : range.commits.map((commit) => ({ action: 'pick', hash: commit.hash }));
  const plan = planRebaseTodo(range.commits, input);
  const warnings = [...range.warnings];
  if (plan.summary && (plan.summary.reordered || plan.summary.drop > 0 || plan.summary.squash > 0 || plan.summary.fixup > 0)) {
    warnings.push({ code: 'CONFLICT_POSSIBLE', message: '重排、合并或删除提交会改变补丁的上下文，可能产生冲突；若发生冲突，可在顶部横幅继续、跳过或中止。' });
  }
  return { ...range, ...plan, warnings, valid: range.blockers.length === 0 && plan.errors.length === 0 };
}

function rebaseEditorEnv(gitDir) {
  const stateDir = rebaseStateDir(gitDir);
  return {
    GITRAIL_REBASE_DIR: posixPath(stateDir),
    GITRAIL_REBASE_META: posixPath(path.join(gitDir, 'rebase-merge')),
    GIT_SEQUENCE_EDITOR: 'sh "$GITRAIL_REBASE_DIR/seq-editor.sh"',
    GIT_EDITOR: 'sh "$GITRAIL_REBASE_DIR/message-editor.sh"',
  };
}

const REBASE_SEQ_EDITOR = [
  '#!/bin/sh',
  '# Gitrail interactive rebase sequence editor: replace the generated todo with the user plan.',
  'if [ -f "$GITRAIL_REBASE_DIR/todo.txt" ]; then',
  '  cat "$GITRAIL_REBASE_DIR/todo.txt" > "$1"',
  'fi',
  'exit 0',
  '',
].join('\n');

const REBASE_MESSAGE_EDITOR = [
  '#!/bin/sh',
  '# Gitrail interactive rebase message editor: apply planned reword/squash messages.',
  'if [ -n "$GITRAIL_REBASE_DIR" ] && [ -n "$GITRAIL_REBASE_META" ]; then',
  '  line=$(tail -n 1 "$GITRAIL_REBASE_META/done" 2>/dev/null)',
  "  sha=$(printf '%s\\n' \"$line\" | awk '{print $2}')",
  '  if [ -n "$sha" ] && [ -f "$GITRAIL_REBASE_DIR/messages/$sha.txt" ]; then',
  '    cat "$GITRAIL_REBASE_DIR/messages/$sha.txt" > "$1"',
  '  fi',
  'fi',
  'exit 0',
  '',
].join('\n');

async function interactiveRebaseEnv(repo, state) {
  if (!state || state.type !== 'rebase' || !state.interactive) return {};
  const gitDir = await getGitDir(repo);
  if (!(await fileExists(path.join(rebaseStateDir(gitDir), 'state.json')))) return {};
  return rebaseEditorEnv(gitDir);
}

async function cleanupInteractiveRebaseState(repo) {
  try { const gitDir = await getGitDir(repo); await fs.rm(rebaseStateDir(gitDir), { recursive: true, force: true }); } catch { /* state cleanup is best effort */ }
}

async function readRebaseRecord(gitDir) {
  try { return JSON.parse(await fs.readFile(path.join(rebaseStateDir(gitDir), 'state.json'), 'utf8')); } catch { return null; }
}

async function completedInteractiveRebase(repo, state) {
  try {
    if (!state || state.type !== 'rebase' || !state.interactive) return null;
    const gitDir = await getGitDir(repo);
    const record = await readRebaseRecord(gitDir);
    if (!record || typeof record.backupRef !== 'string' || !record.originalHead) return null;
    const headRes = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const head = headRes.ok ? headRes.stdout.trim() : '';
    if (!head) return null;
    try {
      await completeRebaseBackup(gitDir, record.backupRef, {
        resultHead: head,
        completedAt: new Date().toISOString(),
        resultCount: record.resultCount ?? null,
      });
    } catch (error) {
      console.warn('[gitrail] 保存变基完成后的备份记录失败:', error?.message || error);
    }
    return {
      backupRef: record.backupRef,
      head,
      short: head.slice(0, 7),
      oldHead: record.originalHead,
      oldShort: String(record.originalHead).slice(0, 7),
      previousBranch: record.branch ?? null,
    };
  } catch { return null; }
}

async function restoreInterruptedRebase(repo, snapshot) {
  try {
    const headNow = (await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim();
    const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branchNow = sym.ok ? sym.stdout.trim() : null;
    if (headNow === snapshot.oldHead && branchNow === snapshot.branch) return false;
    if (snapshot.branch) {
      const branchRef = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + snapshot.branch]);
      if (branchRef.ok && branchRef.stdout.trim() === snapshot.oldHead) await runGit(repo, ['checkout', '-f', snapshot.branch], { allowFail: true, timeout: 60000 });
      else await runGit(repo, ['checkout', '-f', '--detach', snapshot.oldHead], { allowFail: true, timeout: 60000 });
    } else {
      await runGit(repo, ['checkout', '-f', '--detach', snapshot.oldHead], { allowFail: true, timeout: 60000 });
    }
    await runGit(repo, ['reset', '--hard', snapshot.oldHead], { allowFail: true, timeout: 60000 });
    return true;
  } catch { return false; }
}

export async function startInteractiveRebase(repo, { base, todo } = {}) {
  await assertNoOperation(repo);
  const range = await getRebaseRange(repo, base);
  if (range.blockers.length > 0) {
    const first = range.blockers[0];
    throw new GitrailError(first.message, { status: 409, code: first.code, detail: range.blockers.map((blocker) => blocker.message).join('\n') });
  }
  const plan = planRebaseTodo(range.commits, todo);
  if (plan.errors.length > 0) {
    const first = plan.errors[0];
    throw new GitrailError(first.message, { status: 400, code: first.code, detail: plan.errors.map((error) => error.message).join('\n') });
  }

  const gitDir = await getGitDir(repo);
  const stateDir = rebaseStateDir(gitDir);
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.mkdir(path.join(stateDir, 'messages'), { recursive: true });
  const byHash = new Map(range.commits.map((commit) => [commit.hash, commit]));
  const todoItems = todo.map((item) => ({
    hash: item.hash,
    action: item.action,
    ...(typeof item.message === 'string' ? { message: normalizeRebaseMessage(item.message) } : {}),
  }));
  const todoText = todoItems.map((item) => item.action + ' ' + item.hash + ' ' + String(byHash.get(item.hash)?.subject || '').replace(/[\r\n]+/g, ' ')).join('\n') + '\n';
  await fs.writeFile(path.join(stateDir, 'todo.txt'), todoText, 'utf8');

  const messageFiles = new Map();
  const kept = todoItems.filter((item) => item.action !== 'drop');
  let cursor = 0;
  while (cursor < kept.length) {
    const group = [kept[cursor]];
    cursor += 1;
    while (cursor < kept.length && (kept[cursor].action === 'squash' || kept[cursor].action === 'fixup')) {
      group.push(kept[cursor]);
      cursor += 1;
    }
    const leader = group[0];
    if (leader.action === 'reword') {
      messageFiles.set(leader.hash, normalizeRebaseMessage(leader.message || byHash.get(leader.hash).message));
    }
    const hasSquash = group.some((item) => item.action === 'squash');
    if (hasSquash && group.length > 1) {
      let override = '';
      for (const member of group.slice(1)) if (member.message && member.message.trim()) override = member.message;
      if (override.trim()) messageFiles.set(group[group.length - 1].hash, normalizeRebaseMessage(override));
    }
  }
  for (const [hash, text] of messageFiles) {
    await fs.writeFile(path.join(stateDir, 'messages', hash + '.txt'), text + '\n', 'utf8');
  }
  await fs.writeFile(path.join(stateDir, 'seq-editor.sh'), REBASE_SEQ_EDITOR, 'utf8');
  await fs.writeFile(path.join(stateDir, 'message-editor.sh'), REBASE_MESSAGE_EDITOR, 'utf8');

  const oldHead = range.head.hash;
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 17);
  const backupRef = REBASE_BACKUP_PREFIX + stamp + '-' + Math.random().toString(36).slice(2, 6);
  const backup = await runGit(repo, ['update-ref', backupRef, oldHead]);
  if (!backup.ok) {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    throw gitErrorFromResult(backup);
  }
  const stateRecord = {
    version: 1,
    base: range.base.hash,
    originalHead: oldHead,
    branch: range.branch,
    detached: range.detached,
    backupRef,
    startedAt: new Date().toISOString(),
    todo: todoItems,
    resultCount: plan.summary.result,
  };
  await fs.writeFile(path.join(stateDir, 'state.json'), JSON.stringify(stateRecord, null, 2), 'utf8');
  try {
    await rememberRebaseBackup(gitDir, {
      backupRef,
      oldHead,
      previousBranch: range.branch ?? null,
      branchKnown: true,
      base: range.base.hash,
      startedAt: stateRecord.startedAt,
      resultCount: plan.summary.result,
    });
  } catch {
    await runGit(repo, ['update-ref', '-d', backupRef], { allowFail: true });
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    throw new GitrailError('无法保存变基备份的恢复记录，已取消本次变基。', { code: 'REBASE_BACKUP_RECORD_FAILED' });
  }

  const r = await runGit(repo, ['rebase', '-i', base], { allowFail: true, timeout: 180000, env: rebaseEditorEnv(gitDir) });
  if (r.ok) {
    const newHead = (await gitOrThrow(repo, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
    try {
      await completeRebaseBackup(gitDir, backupRef, {
        resultHead: newHead,
        completedAt: new Date().toISOString(),
        resultCount: plan.summary.result,
      });
    } catch (error) {
      console.warn('[gitrail] 保存变基完成后的备份记录失败:', error?.message || error);
    }
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    return {
      head: newHead,
      short: newHead.slice(0, 7),
      oldHead,
      oldShort: oldHead.slice(0, 7),
      previousBranch: range.branch,
      backupRef,
      summary: plan.summary,
      result: plan.result,
    };
  }
  const after = await getOperationState(repo);
  if (after && after.type === 'rebase') {
    const afterStatus = await getStatus(repo);
    if (afterStatus.files.some((file) => file.conflicted)) throw conflictErrorFromResult(r);
    const detail = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
    if (/nothing to commit|nothing left to commit|No changes - did you forget|--skip/i.test(detail)) {
      throw new GitrailError('当前步骤没有可提交的更改。可以跳过这个提交，或中止本次变基。', { status: 409, code: 'EMPTY_OPERATION', detail });
    }
    throw gitErrorFromResult(r);
  }
  const restored = await restoreInterruptedRebase(repo, { oldHead, branch: range.branch });
  await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  await runGit(repo, ['update-ref', '-d', backupRef], { allowFail: true });
  await forgetRebaseBackup(gitDir, backupRef).catch(() => {});
  if (restored) {
    throw new GitrailError('交互式变基意外中断，已自动恢复到操作前的 HEAD。', { code: 'REBASE_FAILED_RESTORED', detail: cleanOutput(r) });
  }
  throw gitErrorFromResult(r);
}

export async function recoverInteractiveRebase(repo, payload = {}) {
  await assertNoOperation(repo);
  const backupRef = String(payload.backupRef || '');
  const backupTail = backupRef.startsWith(REBASE_BACKUP_PREFIX) ? backupRef.slice(REBASE_BACKUP_PREFIX.length) : '';
  if (!backupTail || !/^[A-Za-z0-9._-]+$/.test(backupTail)) throw new GitrailError('无效的变基备份。', { code: 'INVALID_REBASE_BACKUP' });
  const backup = await runGit(repo, ['rev-parse', '--verify', '--quiet', backupRef + '^{commit}']);
  if (!backup.ok) throw new GitrailError('找不到变基前的备份，无法恢复。', { status: 404, code: 'REBASE_BACKUP_NOT_FOUND' });
  const oldHead = backup.stdout.trim();
  const headRes = await runGit(repo, ['rev-parse', '--verify', 'HEAD']);
  const current = headRes.ok ? headRes.stdout.trim() : '';
  if (!payload.expectedHead) throw new GitrailError('缺少当前 HEAD 校验值，请刷新后重试。', { code: 'EXPECTED_HEAD_REQUIRED' });
  if (String(payload.expectedHead) !== current) throw new GitrailError('变基后 HEAD 又发生了变化，不能自动恢复到变基前。', { status: 409, code: 'HEAD_CHANGED' });
  if (payload.previousBranch !== undefined) {
    const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const nowBranch = sym.ok ? sym.stdout.trim() : null;
    const expected = payload.previousBranch === null || payload.previousBranch === '' ? null : String(payload.previousBranch);
    if (expected !== nowBranch) throw new GitrailError('当前所在分支已经改变，不能自动恢复到变基前。', { status: 409, code: 'BRANCH_CHANGED' });
  }
  const status = await getStatus(repo);
  if (status.files.some((file) => !file.untracked)) throw new GitrailError('变基后还有未提交的更改。恢复会覆盖它们，请先提交或储藏。', { status: 409, code: 'RECOVER_WOULD_OVERWRITE' });
  const reset = await runGit(repo, ['reset', '--hard', oldHead], { allowFail: true, timeout: 120000 });
  if (!reset.ok) throw gitErrorFromResult(reset);
  await runGit(repo, ['update-ref', '-d', backupRef]);
  const gitDir = await getGitDir(repo);
  await forgetRebaseBackup(gitDir, backupRef).catch(() => {});
  await cleanupInteractiveRebaseState(repo);
  return { head: oldHead, short: oldHead.slice(0, 7), recovered: true };
}

async function rebaseBackupCommitSummary(repo, hash) {
  if (!hash) return null;
  const r = await runGit(repo, ['log', '-1', '--no-show-signature', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%cI', hash]);
  if (!r.ok) return null;
  const f = r.stdout.trim().split('\x1f');
  if (f.length < 6) return null;
  return { hash: f[0], short: f[1], subject: f[2], author: f[3], authorDate: f[4], date: f[5] };
}

export async function listInteractiveRebaseBackups(repo) {
  const gitDir = await getGitDir(repo);
  const fmt = '%(refname)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(creatordate:iso-strict)';
  const refsRes = await runGit(repo, ['for-each-ref', '--sort=-creatordate', '--format=' + fmt, 'refs/gitrail/rebase-backups']);
  const refInfos = [];
  if (refsRes.ok) {
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const f = line.split('\0');
      if (f.length < 5) continue;
      const ref = f[0];
      const tail = ref.startsWith(REBASE_BACKUP_PREFIX) ? ref.slice(REBASE_BACKUP_PREFIX.length) : '';
      if (!tail || !/^[A-Za-z0-9._-]+$/.test(tail)) continue;
      const oldHead = f[1] === 'commit' ? f[2] : (f[1] === 'tag' ? (f[3] || null) : null);
      if (!oldHead || !/^[0-9a-fA-F]{40,64}$/.test(oldHead)) continue;
      refInfos.push({ ref, id: tail, oldHead, createdAt: f[4] || null });
    }
  }
  const [records, status, operation, headRes, sym] = await Promise.all([
    listRebaseBackupRecords(gitDir).catch(() => ({})),
    getStatus(repo),
    getOperationState(repo),
    runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ]);
  const current = {
    head: headRes.ok ? headRes.stdout.trim() : null,
    branch: sym.ok && sym.stdout.trim() ? sym.stdout.trim() : null,
    operation,
  };
  const activeRecords = new Map();
  const hashes = new Set();
  for (const info of refInfos) {
    let record = Object.prototype.hasOwnProperty.call(records, info.ref) ? records[info.ref] : null;
    // Stored metadata must match the ref it claims to describe.
    if (record && record.oldHead !== info.oldHead) record = null;
    activeRecords.set(info.ref, record);
    hashes.add(info.oldHead);
    if (record?.resultHead) hashes.add(record.resultHead);
  }
  const summaries = new Map();
  for (const hash of hashes) summaries.set(hash, await rebaseBackupCommitSummary(repo, hash));
  const backups = [];
  for (const info of refInfos) {
    const record = activeRecords.get(info.ref) || null;
    const oldInfo = summaries.get(info.oldHead) || null;
    const resultInfo = record?.resultHead ? summaries.get(record.resultHead) || null : null;
    const blockers = [];
    if (!record) {
      blockers.push({ code: 'REBASE_BACKUP_METADATA_MISSING', message: '这个变基备份缺少持久化恢复记录，无法确认变基后的 HEAD，因此不能安全恢复。' });
    } else {
      if (!record.resultHead) blockers.push({ code: 'REBASE_RESULT_MISSING', message: '这次变基尚未正常完成，备份记录中还没有变基后的 HEAD。请先完成或中止当前操作。' });
      if (operation) blockers.push({ code: 'OPERATION_IN_PROGRESS', message: '当前有未完成的 Git 操作，请先继续或中止它，再恢复变基前状态。' });
      if (record.resultHead && current.head !== record.resultHead) blockers.push({ code: 'HEAD_CHANGED', message: '变基后 HEAD 又发生了变化，不能自动恢复到变基前。' });
      if (record.branchKnown && (current.branch ?? null) !== (record.previousBranch ?? null)) blockers.push({ code: 'BRANCH_CHANGED', message: '当前所在分支已经改变，不能自动恢复到变基前的分支。' });
      if (status.files.some((file) => !file.untracked)) blockers.push({ code: 'RECOVER_WOULD_OVERWRITE', message: '变基后还有未提交的更改。恢复会覆盖它们，请先提交或储藏。' });
    }
    backups.push({
      ref: info.ref,
      id: info.id,
      oldHead: info.oldHead,
      oldShort: oldInfo?.short || info.oldHead.slice(0, 7),
      oldSubject: oldInfo?.subject || '',
      oldAuthor: oldInfo?.author || '',
      oldDate: oldInfo?.date || null,
      at: record?.completedAt || record?.startedAt || info.createdAt || oldInfo?.date || null,
      startedAt: record?.startedAt || null,
      completedAt: record?.completedAt || null,
      previousBranch: record?.previousBranch ?? null,
      branchKnown: Boolean(record?.branchKnown),
      hasMetadata: Boolean(record),
      resultHead: record?.resultHead || null,
      resultShort: resultInfo?.short || (record?.resultHead ? record.resultHead.slice(0, 7) : null),
      resultSubject: resultInfo?.subject || '',
      resultCount: record?.resultCount ?? null,
      canRestore: blockers.length === 0,
      blockers,
    });
  }
  backups.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || b.ref.localeCompare(a.ref));
  return {
    backups,
    current: {
      head: current.head,
      branch: current.branch,
      detached: !current.branch && Boolean(current.head),
      operation: current.operation ? { type: current.operation.type, label: current.operation.label, interactive: Boolean(current.operation.interactive) } : null,
    },
  };
}

async function commitParents(repo, hash) {
  const r = await gitOrThrow(repo, ['rev-list', '--parents', '-n', '1', hash]);
  return r.stdout.trim().split(/\s+/).slice(1).filter(Boolean);
}

export async function cherryPickCommit(repo, rev) {
  await assertNoOperation(repo);
  const hash = await resolveCommit(repo, rev);
  const parents = await commitParents(repo, hash);
  const args = ['cherry-pick'];
  if (parents.length > 1) args.push('-m', '1');
  args.push(hash);
  const r = await runGit(repo, args, { allowFail: true, timeout: 60000 });
  if (r.ok) return { output: cleanOutput(r), isMerge: parents.length > 1 };
  const state = await getOperationState(repo);
  if (state && state.type === 'cherry-pick') throw conflictErrorFromResult(r);
  throw gitErrorFromResult(r);
}

export async function revertCommit(repo, rev) {
  await assertNoOperation(repo);
  const hash = await resolveCommit(repo, rev);
  const parents = await commitParents(repo, hash);
  const args = ['revert', '--no-edit'];
  if (parents.length > 1) args.push('-m', '1');
  args.push(hash);
  const r = await runGit(repo, args, { allowFail: true, timeout: 60000 });
  if (r.ok) return { output: cleanOutput(r), isMerge: parents.length > 1 };
  const state = await getOperationState(repo);
  if (state && state.type === 'revert') throw conflictErrorFromResult(r);
  throw gitErrorFromResult(r);
}

export async function continueOperation(repo) {
  const state = await getOperationState(repo);
  if (!state) throw new GitrailError('当前没有进行中的操作。', { code: 'NO_OPERATION' });
  let args;
  if (state.type === 'merge') args = ['commit', '--no-edit'];
  else if (state.type === 'rebase') args = ['rebase', '--continue'];
  else if (state.type === 'cherry-pick') args = ['cherry-pick', '--continue'];
  else if (state.type === 'revert') args = ['revert', '--continue'];
  else throw new GitrailError('暂不支持继续该类型的操作。', { code: 'UNSUPPORTED_OPERATION' });
  const rebaseEnv = await interactiveRebaseEnv(repo, state);
  const options = { allowFail: true, timeout: 60000 };
  if (Object.keys(rebaseEnv).length > 0) options.env = rebaseEnv;
  const r = await runGit(repo, args, options);
  if (r.ok) {
    let rebaseCompleted = null;
    if (state.type === 'rebase') {
      const left = await getOperationState(repo);
      if (!left) {
        rebaseCompleted = await completedInteractiveRebase(repo, state);
        await cleanupInteractiveRebaseState(repo);
      }
    }
    return rebaseCompleted ? { output: cleanOutput(r), rebaseCompleted } : { output: cleanOutput(r) };
  }
  const after = await getOperationState(repo);
  if (after) {
    const detail = [r.stdout, r.stderr].filter(Boolean).join('\n');
    const afterStatus = await getStatus(repo);
    if (afterStatus.files.some((file) => file.conflicted)) throw conflictErrorFromResult(r);
    if (/previous cherry-pick is now empty|nothing (?:left )?to commit|No changes - did you forget|--skip/i.test(detail)) {
      throw new GitrailError('当前步骤没有可提交的更改。可以跳过这个提交，或中止本次操作。', { status: 409, code: 'EMPTY_OPERATION', detail });
    }
  }
  throw gitErrorFromResult(r);
}

export async function skipOperation(repo) {
  const state = await getOperationState(repo);
  if (!state) throw new GitrailError('当前没有进行中的操作。', { code: 'NO_OPERATION' });
  let args;
  if (state.type === 'rebase') {
    await assertRebaseSkipSafe(repo);
    args = ['rebase', '--skip'];
  }
  else if (state.type === 'cherry-pick') args = ['cherry-pick', '--skip'];
  else if (state.type === 'revert') args = ['revert', '--skip'];
  else throw new GitrailError('当前操作不支持跳过提交，请继续或中止。', { code: 'UNSUPPORTED_OPERATION' });
  const rebaseEnv = await interactiveRebaseEnv(repo, state);
  const options = { allowFail: true, timeout: 120000 };
  if (Object.keys(rebaseEnv).length > 0) options.env = rebaseEnv;
  const r = await runGit(repo, args, options);
  if (r.ok) {
    let rebaseCompleted = null;
    if (state.type === 'rebase') {
      const left = await getOperationState(repo);
      if (!left) {
        rebaseCompleted = await completedInteractiveRebase(repo, state);
        await cleanupInteractiveRebaseState(repo);
      }
    }
    return rebaseCompleted ? { output: cleanOutput(r), rebaseCompleted } : { output: cleanOutput(r) };
  }
  const after = await getOperationState(repo);
  if (after) {
    const afterStatus = await getStatus(repo);
    if (afterStatus.files.some((file) => file.conflicted)) throw conflictErrorFromResult(r);
  }
  throw gitErrorFromResult(r);
}

export async function abortOperation(repo) {
  const state = await getOperationState(repo);
  if (!state) throw new GitrailError('当前没有进行中的操作。', { code: 'NO_OPERATION' });
  if (state.type === 'bisect') throw new GitrailError('暂不支持在此中止二分查找。', { code: 'UNSUPPORTED_OPERATION' });
  const r = await runGit(repo, [state.command, '--abort'], { allowFail: true, timeout: 60000 });
  if (!r.ok) throw gitErrorFromResult(r);
  if (state.type === 'rebase') {
    const gitDir = await getGitDir(repo);
    const record = await readRebaseRecord(gitDir);
    await cleanupInteractiveRebaseState(repo);
    if (state.interactive && record?.backupRef && record.originalHead) {
      const headNow = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      const symNow = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const branchNow = symNow.ok && symNow.stdout.trim() ? symNow.stdout.trim() : null;
      const expectedBranch = record.branch ?? null;
      if (headNow.ok && headNow.stdout.trim() === record.originalHead && branchNow === expectedBranch) {
        await runGit(repo, ['update-ref', '-d', record.backupRef], { allowFail: true });
        await forgetRebaseBackup(gitDir, record.backupRef).catch(() => {});
      }
    }
  }
  return { output: cleanOutput(r) };
}

export async function stageFiles(repo, files) {
  const args = ['add', '-A', '--'];
  if (!files || files.length === 0) args.push('.');
  else args.push(...assertRelativePaths(repo, files).map(literalPathspec));
  const r = await runGit(repo, args, { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { output: cleanOutput(r) };
}

export async function unstageFiles(repo, files) {
  const headPresent = await hasHead(repo);
  const paths = files && files.length > 0 ? assertRelativePaths(repo, files).map(literalPathspec) : [];
  const r = headPresent
    ? await runGit(repo, ['reset', '-q', 'HEAD', '--', ...(paths.length ? paths : ['.'])], { allowFail: true })
    : await runGit(repo, ['rm', '--cached', '-r', '-q', '--', ...(paths.length ? paths : ['.'])], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { output: cleanOutput(r) };
}

export async function discardFile(repo, file) {
  const [rel] = assertRelativePaths(repo, [file]);
  const spec = literalPathspec(rel);
  const status = await getStatus(repo);
  const entry = status.files.find((f) => f.path === rel);
  if (!entry) throw new GitrailError('文件已不再处于更改状态。', { status: 404, code: 'FILE_NOT_CHANGED' });
  if (entry.conflicted) throw new GitrailError('冲突文件不能直接丢弃，请先解决冲突。', { code: 'FILE_CONFLICTED' });
  const r = entry.untracked
    ? await runGit(repo, ['clean', '-f', '--', spec], { allowFail: true })
    : await runGit(repo, ['restore', '--worktree', '--', spec], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { file: rel, output: cleanOutput(r) };
}

export async function resolveConflict(repo, file, side) {
  if (side !== 'ours' && side !== 'theirs') throw new GitrailError('请选择要采用的冲突版本。', { code: 'INVALID_SIDE' });
  const [rel] = assertRelativePaths(repo, [file]);
  const status = await getStatus(repo);
  const entry = status.files.find((f) => f.path === rel);
  if (!entry || !entry.conflicted) throw new GitrailError('该文件当前没有冲突。', { code: 'NOT_CONFLICTED' });
  const spec = literalPathspec(rel);
  const take = await runGit(repo, ['checkout', '--' + side, '--', spec], { allowFail: true });
  let removed = false;
  let output = null;
  if (!take.ok) {
    const rm = await runGit(repo, ['rm', '-f', '--', spec], { allowFail: true });
    if (!rm.ok) throw gitErrorFromResult(take);
    removed = true;
    output = cleanOutput(rm);
  } else {
    const add = await runGit(repo, ['add', '--', spec], { allowFail: true });
    if (!add.ok) throw gitErrorFromResult(add);
    output = cleanOutput(add);
  }
  return { file: rel, side, deleted: removed, output };
}

// A signed commit can fail before Git writes the commit object (missing key,
// bad passphrase, verifier program unavailable). Those failures get a stable
// code and a friendly message without echoing raw paths or key material.
function isSigningFailureOutput(text) {
  const raw = String(text || '');
  if (/Please tell me who you are|unable to auto-detect email|Author identity unknown|empty ident name/i.test(raw)) return false;
  return /(failed to sign|signing failed|cannot spawn|Couldn't load public key|could not load public key|failed to write commit object|unable to sign|No secret key|gpg failed|ssh-keygen|agent socket|no signing key|signing key|signingkey|defaultKeyCommand|gpg\.ssh\.|failed to run gpg|gpg: cannot|error: gpg)/i.test(raw);
}

export async function commitChanges(repo, options = {}) {
  const amend = Boolean(options.amend);
  const sign = options.sign;
  if (sign !== undefined && typeof sign !== 'boolean') throw new GitrailError('签名选项无效。', { code: 'INVALID_SIGN_OPTION' });
  const message = typeof options.message === 'string' ? options.message.trim() : '';
  if (!amend && !message) throw new GitrailError('请填写提交标题。', { code: 'EMPTY_MESSAGE' });
  if (message.length > 8000) throw new GitrailError('提交信息过长。', { code: 'MESSAGE_TOO_LONG' });
  const status = await getStatus(repo);
  if (status.files.some((f) => f.conflicted)) throw new GitrailError('仍有未解决的冲突，请先解决并暂存。', { code: 'UNRESOLVED_CONFLICTS' });
  const staged = status.files.filter((f) => f.staged).length;
  if (!amend && staged === 0) throw new GitrailError('暂存区为空，请先暂存要提交的更改。', { code: 'NOTHING_STAGED' });
  if (amend && staged === 0 && !message) throw new GitrailError('没有可修补的更改，请填写新的提交信息。', { code: 'NOTHING_TO_AMEND' });
  // Imported lazily so signing.mjs can depend on this module without a static
  // import cycle. The guard arguments override repository-local gpg programs,
  // gpg.ssh.defaultKeyCommand and allowedSignersFile at command scope for every
  // commit (including plain commits that might inherit commit.gpgsign=true).
  const signing = await import('./signing.mjs');
  const { config: signingConfig, guardArgs } = await signing.getSigningContext(repo);
  if (sign === true && !signingConfig.available) {
    throw new GitrailError('尚未配置可用的提交签名密钥，无法创建签名提交。请先配置 user.signingkey 与 gpg.format（Gitrail 不会修改你的 Git 配置），或取消签名后普通提交。', { status: 400, code: 'SIGNING_NOT_CONFIGURED' });
  }
  // Validate the visible destination again inside the repository mutation lock.
  // null is an explicit unborn HEAD or detached branch. Absent fields are for older clients.
  if (options.expectedHead !== undefined || options.expectedBranch !== undefined) {
    const [oid, branch] = await Promise.all([
      runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']), currentBranchName(repo),
    ]);
    if (!oid.ok && oid.code !== 1) throw gitErrorFromResult(oid);
    const head = oid.ok ? oid.stdout.trim() : null;
    if ((options.expectedHead !== undefined && options.expectedHead !== head)
        || (options.expectedBranch !== undefined && options.expectedBranch !== branch)) {
      throw new GitrailError('分支或 HEAD 已变化，未执行提交。请核对新的目标后重试。', { status: 409, code: 'COMMIT_TARGET_CHANGED' });
    }
  }
  const args = [...guardArgs, 'commit'];
  if (amend) args.push('--amend');
  if (sign === true) args.push('-S');
  else if (sign === false) args.push('--no-gpg-sign');
  if (message) args.push('-m', message);
  else args.push('--no-edit');
  const r = await runGit(repo, args, { allowFail: true, timeout: 120000 });
  if (!r.ok) {
    const rawOutput = [r.stdout, r.stderr].filter(Boolean).join('\n');
    if (sign !== false && isSigningFailureOutput(rawOutput)) {
      throw new GitrailError('提交签名失败，未创建提交。请检查本机的 GPG/SSH 签名密钥与配置后重试。', { status: 400, code: 'SIGNING_FAILED', detail: null });
    }
    throw gitErrorFromResult(r);
  }
  const head = await gitOrThrow(repo, ['rev-parse', 'HEAD']);
  const sub = await runGit(repo, ['log', '-1', '--format=%s', 'HEAD']);
  const hash = head.stdout.trim();
  return { hash, short: hash.slice(0, 7), subject: sub.ok ? sub.stdout.trim() : message.split(/\r?\n/)[0], amended: amend, output: cleanOutput(r) };
}

function randomBackupName() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 17);
  const suffix = Math.random().toString(36).slice(2, 6);
  return 'refs/gitrail/backups/' + stamp + '-' + suffix;
}

export async function rollbackTo(repo, targetRev, mode = 'mixed', expected = {}) {
  if (!['soft', 'mixed', 'hard'].includes(mode)) throw new GitrailError('无效的回退模式。', { code: 'INVALID_MODE' });
  await assertNoOperation(repo);
  const target = await resolveCommit(repo, targetRev);
  const [oldHeadRes, previousBranch] = await Promise.all([
    gitOrThrow(repo, ['rev-parse', '--verify', 'HEAD']), currentBranchName(repo),
  ]);
  const oldHead = oldHeadRes.stdout.trim();
  // Check the destination shown in the confirmation before creating a
  // backup, stashing changes or moving a ref, even if SSE has not caught up.
  if ((expected.expectedHead !== undefined && expected.expectedHead !== oldHead)
      || (expected.expectedBranch !== undefined && expected.expectedBranch !== previousBranch)) {
    throw new GitrailError('分支或 HEAD 已变化，未执行回退。请刷新后重新确认。', { status: 409, code: 'ROLLBACK_TARGET_CHANGED' });
  }
  if (oldHead === target) throw new GitrailError('目标版本已经是当前版本，无需回退。', { code: 'ALREADY_AT_TARGET' });
  const indexTreeRes = await runGit(repo, ['write-tree'], { allowFail: true });
  const oldIndexTree = indexTreeRes.ok ? indexTreeRes.stdout.trim() : null;
  const backupRef = randomBackupName();
  const backup = await runGit(repo, ['update-ref', backupRef, oldHead], { allowFail: true });
  if (!backup.ok) throw gitErrorFromResult(backup);
  let autoStash = false;
  let stashMessage = null;
  let autoStashRef = null;
  if (mode === 'hard') {
    const before = await getStatus(repo);
    if (before.files.length > 0) {
      stashMessage = 'Gitrail 回退前自动备份 · ' + new Date().toLocaleString('zh-CN', { hour12: false });
      const beforeStash = (await runGit(repo, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).stdout.trim();
      const st = await runGit(repo, ['stash', 'push', '--include-untracked', '-m', stashMessage], { allowFail: true, timeout: 60000 });
      if (!st.ok) throw gitErrorFromResult(st);
      const afterStash = (await runGit(repo, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).stdout.trim();
      if (!afterStash || afterStash === beforeStash) throw new GitrailError('无法创建回退前的自动储藏，已取消回退。', { code: 'AUTO_STASH_FAILED' });
      autoStash = true;
      autoStashRef = afterStash;
    }
  }
  const reset = await runGit(repo, ['reset', '--' + mode, target], { allowFail: true, timeout: 120000 });
  if (!reset.ok) throw gitErrorFromResult(reset);
  const newHeadRes = await gitOrThrow(repo, ['rev-parse', 'HEAD']);
  const newHead = newHeadRes.stdout.trim();
  const nextIndexRes = await runGit(repo, ['write-tree'], { allowFail: true });
  const receipt = { backupRef, oldHead, oldShort: oldHead.slice(0, 7), newHead, newShort: target.slice(0, 7), mode, previousBranch, oldIndexTree, newIndexTree: nextIndexRes.ok ? nextIndexRes.stdout.trim() : null, autoStash, autoStashRef, stashMessage, at: new Date().toISOString() };
  // Persist the receipt outside the browser so the recovery centre can find the
  // staging snapshot and the auto stash after a refresh, a repo switch or a
  // dismissed banner. Rollback already succeeded: a metadata write failure must
  // not turn it into an error, because the banner receipt still works. It must
  // not be silent either: the caller surfaces metadataWarning in the banner and
  // the operation stays reversible through the receipt-based legacy undo.
  let metadataPersisted = false;
  let metadataWarning = null;
  try {
    const gitDir = await getGitDir(repo);
    const stored = await rememberBackup(gitDir, receipt);
    metadataPersisted = Boolean(stored);
    if (!stored) {
      metadataWarning = '回退已成功，但恢复元数据未能保存；关闭提示条后恢复中心可能无法完整恢复。请先用此提示条撤销，或到“储藏”页手动处理。';
      console.warn('[gitrail] recovery metadata write returned no record');
    }
  } catch (error) {
    metadataWarning = '回退已成功，但恢复元数据未能保存；关闭提示条后恢复中心可能无法完整恢复。请先用此提示条撤销，或到“储藏”页手动处理。';
    console.warn('[gitrail] recovery metadata write failed:', error?.message || error);
  }
  return { ...receipt, metadataPersisted, metadataWarning };
}

export async function undoRollback(repo, payload = {}) {
  const backupRef = String(payload.backupRef || '');
  if (!/^refs\/gitrail\/backups\/[A-Za-z0-9._-]+$/.test(backupRef)) throw new GitrailError('无效的回退备份。', { code: 'INVALID_BACKUP' });
  await assertNoOperation(repo);
  const backup = await runGit(repo, ['rev-parse', '--verify', '--quiet', backupRef + '^{commit}']);
  if (!backup.ok) throw new GitrailError('回退备份已不存在，无法自动撤销。', { status: 404, code: 'BACKUP_NOT_FOUND' });
  const oldHead = backup.stdout.trim();
  const now = await gitOrThrow(repo, ['rev-parse', '--verify', 'HEAD']);
  const current = now.stdout.trim();
  if (!payload.expectedHead) throw new GitrailError('缺少回退后的版本校验，请刷新页面后重新确认再撤销。', { status: 400, code: 'EXPECTED_HEAD_REQUIRED' });
  if (String(payload.expectedHead) !== current) throw new GitrailError('回退后又有了新的历史变动，不能再自动撤销。', { status: 409, code: 'HEAD_CHANGED' });
  const undoMode = payload.mode === 'hard' ? 'hard' : 'mixed';
  if (payload.previousBranch !== undefined) {
    const currentBranch = await currentBranchName(repo);
    const expectedBranch = payload.previousBranch === null || payload.previousBranch === '' ? null : String(payload.previousBranch);
    if (expectedBranch !== currentBranch) {
      throw new GitrailError('当前所在分支已经改变，不能自动撤销到原来的分支。请切回原分支后再试，或手动使用备份恢复。', { status: 409, code: 'BRANCH_CHANGED' });
    }
  }
  const autoStashRef = typeof payload.autoStashRef === 'string' && payload.autoStashRef.trim() ? payload.autoStashRef.trim() : null;
  if (payload.autoStash && !autoStashRef) throw new GitrailError('回退记录缺少自动储藏引用，无法安全恢复原始未提交更改。', { status: 409, code: 'AUTO_STASH_REF_REQUIRED' });
  if (autoStashRef) {
    if (!/^[0-9a-f]{7,64}$/i.test(autoStashRef)) throw new GitrailError('回退记录中的自动储藏引用无效。', { code: 'INVALID_STASH_REF' });
    const stashResolve = await runGit(repo, ['rev-parse', '--verify', '--quiet', autoStashRef + '^{commit}']);
    if (!stashResolve.ok) throw new GitrailError('回退前的自动储藏已不存在，无法完整撤销。请检查“储藏”列表，或手动恢复到备份引用。', { status: 409, code: 'AUTO_STASH_MISSING' });
  }
  const currentStatus = await getStatus(repo);
  if (undoMode === 'hard' && currentStatus.files.length > 0) {
    throw new GitrailError('回退后还有未提交的更改。自动撤销会覆盖这些改动；请先提交或储藏它们，再撤销回退。', { status: 409, code: 'UNDO_WOULD_OVERWRITE' });
  }
  const reset = await runGit(repo, ['reset', '--' + undoMode, oldHead], { allowFail: true, timeout: 120000 });
  if (!reset.ok) throw gitErrorFromResult(reset);
  if (undoMode === 'mixed' && typeof payload.indexTree === 'string' && /^[0-9a-f]{40,64}$/i.test(payload.indexTree)) {
    const validTree = await runGit(repo, ['cat-file', '-e', payload.indexTree + '^{tree}']);
    if (validTree.ok) await runGit(repo, ['read-tree', payload.indexTree], { allowFail: true });
  }
  if (undoMode === 'hard' && autoStashRef) {
    const applied = await runGit(repo, ['stash', 'apply', '--index', autoStashRef], { allowFail: true, timeout: 120000 });
    if (!applied.ok) {
      const detail = [applied.stdout, applied.stderr].filter(Boolean).join('\n').trim().slice(0, 8000);
      throw new GitrailError('分支已回到原版本，但自动储藏恢复失败；储藏仍保留，请在“储藏”页手动应用并检查冲突。', { status: 409, code: 'AUTO_STASH_APPLY_FAILED', detail });
    }
  }
  await runGit(repo, ['update-ref', '-d', backupRef]);
  try { await forgetBackup(await getGitDir(repo), backupRef); } catch (error) { console.warn('[gitrail] recovery metadata cleanup failed after undo:', error?.message || error); }
  return { head: oldHead, short: oldHead.slice(0, 7), restoredAutoStash: Boolean(autoStashRef) };
}

export async function listTags(repo, { signal } = {}) {
  const fmt = '%(refname:short)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(creatordate:iso-strict)%00%(taggername)%00%(contents:subject)';
  const r = await gitOrThrow(repo, ['for-each-ref', '--sort=-creatordate', '--format=' + fmt, 'refs/tags'], { signal });
  const tags = [];
  const hashes = new Set();
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const f = line.split('\0');
    if (f.length < 7) continue;
    const annotated = f[1] === 'tag';
    const hash = f[3] || f[2];
    hashes.add(hash);
    tags.push({ name: f[0], annotated, hash, date: f[4], tagger: f[5] || '', message: (f[6] || '').trim() });
  }
  if (hashes.size > 0) {
    const rs = await runGit(repo, ['log', '--no-walk=unsorted', '--format=%H%x1f%s%x1f%an%x1f%cI', ...hashes], { signal });
    const info = new Map();
    if (rs.ok) {
      for (const line of rs.stdout.split(/\r?\n/)) {
        if (!line) continue;
        const f = line.split('\x1f');
        if (f.length >= 4) info.set(f[0], { subject: f[1], author: f[2], date: f[3] });
      }
    }
    for (const tag of tags) {
      const x = info.get(tag.hash);
      tag.targetSubject = x?.subject || '';
      tag.targetAuthor = x?.author || '';
      tag.targetDate = x?.date || tag.date;
      if (!tag.annotated) tag.message = x?.subject || '';
    }
  }
  return tags;
}

function validateTagName(repo, name) {
  if (typeof name !== 'string' || !name.trim() || name.trim() !== name || name.startsWith('-') || name.length > 150) throw new GitrailError('标签名称不合法。', { code: 'INVALID_TAG_NAME' });
  return name;
}

export async function createTag(repo, { name, target, message }) {
  validateTagName(repo, name);
  const chk = await runGit(repo, ['check-ref-format', 'refs/tags/' + name]);
  if (!chk.ok) throw new GitrailError('标签名称不合法。', { code: 'INVALID_TAG_NAME', detail: chk.stderr.trim() });
  const hash = await resolveCommit(repo, target || 'HEAD');
  const text = typeof message === 'string' ? message.trim() : '';
  const args = text ? ['tag', '-a', name, '-m', text, hash] : ['tag', name, hash];
  const r = await runGit(repo, args, { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name, hash, annotated: Boolean(text), message: text, output: cleanOutput(r) };
}

export async function deleteTag(repo, name) {
  validateTagName(repo, name);
  const r = await runGit(repo, ['tag', '-d', name], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name, output: cleanOutput(r) };
}

export async function listRemotes(repo) {
  const r = await gitOrThrow(repo, ['remote', '-v']);
  const map = new Map();
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const m = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)\s*$/);
    if (!m) continue;
    if (!map.has(m[1])) map.set(m[1], { name: m[1], fetchUrl: '', pushUrl: '', github: null });
    if (m[3] === 'fetch') map.get(m[1]).fetchUrl = sanitizeRemoteUrl(m[2]);
    else map.get(m[1]).pushUrl = sanitizeRemoteUrl(m[2]);
  }
  for (const remote of map.values()) {
    remote.github = parseGitHubRemoteUrl(remote.fetchUrl) || parseGitHubRemoteUrl(remote.pushUrl);
  }
  return [...map.values()];
}

export async function addRemote(repo, name, url) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new GitrailError('远程名称只能包含字母、数字、点、下划线和连字符。', { code: 'INVALID_REMOTE_NAME' });
  if (typeof url !== 'string' || !url.trim() || url.trim().startsWith('-')) throw new GitrailError('请输入有效的远程地址。', { code: 'INVALID_REMOTE_URL' });
  const trimmedUrl = url.trim();
  if (trimmedUrl.length > 4096) throw new GitrailError('远程地址过长（最多 4096 个字符）。', { code: 'INVALID_REMOTE_URL' });
  if (hasEmbeddedUrlCredentials(trimmedUrl)) throw new GitrailError('远程地址不能包含内嵌的用户名、密码或令牌等凭据；请使用本机 Git 凭据。', { code: 'INVALID_REMOTE_URL' });
  const r = await runGit(repo, ['remote', 'add', name, trimmedUrl], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name, url: sanitizeRemoteUrl(trimmedUrl), output: cleanOutput(r) };
}

export async function removeRemote(repo, name) {
  if (typeof name !== 'string' || !name.trim() || name.startsWith('-')) throw new GitrailError('无效的远程名称。', { code: 'INVALID_REMOTE_NAME' });
  const r = await runGit(repo, ['remote', 'remove', name], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  return { name, output: cleanOutput(r) };
}

async function currentUpstreamTarget(repo, branch) {
  const r = await runGit(repo, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads/' + branch]);
  if (!r.ok) return null;
  const [remote, ref] = r.stdout.replace(/\r?\n$/, '').split('\0');
  return remote && ref ? { remote, ref } : null;
}

export async function syncRemote(repo, action, remoteName = null, options = {}) {
  if (!['fetch', 'pull', 'push', 'force-push'].includes(action)) throw new GitrailError('未知的同步操作。', { code: 'INVALID_SYNC_ACTION' });
  const signal = options.signal;
  const remotes = await listRemotes(repo);
  if (remotes.length === 0) throw new GitrailError('此仓库尚未配置远程仓库。', { code: 'NO_REMOTES' });
  let selectedRemote = null;
  if (remoteName !== null && remoteName !== undefined && String(remoteName).trim()) {
    selectedRemote = remotes.find((remote) => remote.name === String(remoteName).trim());
    if (!selectedRemote) throw new GitrailError('找不到指定的远程仓库。', { status: 404, code: 'REMOTE_NOT_FOUND' });
  }
  if (action === 'force-push') {
    return forcePushWithLease(repo, {
      expectedOid: options.expectedOid,
      confirm: options.confirm,
      remoteName: selectedRemote ? selectedRemote.name : null,
      token: options.token,
      signal,
    });
  }
  const netEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  let args;
  if (action === 'fetch') {
    args = selectedRemote ? ['fetch', '--prune', selectedRemote.name] : ['fetch', '--all', '--prune'];
  } else if (action === 'pull') {
    if (selectedRemote) throw new GitrailError('拉取只跟随当前分支的上游；请切换分支或修改上游设置。', { code: 'PULL_UPSTREAM_ONLY' });
    await assertNoOperation(repo);
    // Split pull into a cancellable network fetch followed by a very short
    // non-cancellable fast-forward. Killing git in the middle of a worktree
    // checkout could leave half-written files, so cancellation is honoured
    // only while the network phase is active.
    const branchRes = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = branchRes.ok ? branchRes.stdout.trim() : null;
    if (!branch) throw new GitrailError('当前处于分离 HEAD 状态，无法拉取；请先切换到一个本地分支。', { code: 'DETACHED_HEAD' });
    const upstream = await currentUpstreamTarget(repo, branch);
    if (!upstream) throw new GitrailError('当前分支尚未关联上游分支，无法拉取。', { code: 'NO_UPSTREAM' });
    const fetchRes = await runGit(repo, ['fetch', upstream.remote], { allowFail: true, timeout: 180000, env: netEnv, signal });
    if (!fetchRes.ok) throw gitErrorFromResult(fetchRes);
    if (signal?.aborted) throw new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' });
    const countsRes = await runGit(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
    if (countsRes.ok) {
      const [ahead, behind] = countsRes.stdout.trim().split(/\s+/).map(Number);
      if (behind === 0) {
        return { action, remote: null, output: [cleanOutput(fetchRes), 'Already up to date.'].filter(Boolean).join('\n') };
      }
      if (ahead > 0) {
        throw new GitrailError('本地分支与远程分支已分叉，请先手动整合后再同步。', { status: 409, code: 'GIT_DIVERGED' });
      }
    }
    if (signal?.aborted) throw new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' });
    // Critical local fast-forward: deliberately not abortable once it starts.
    // Expose that phase so the task layer and UI can say "cannot cancel"
    // instead of pretending the user's abort stopped a completed checkout.
    if (typeof options.onPhase === 'function') {
      options.onPhase({ phase: 'local-fast-forward', cancellable: false, message: '正在完成本地快进，无法中途取消…' });
    }
    const mergeRes = await runGit(repo, ['merge', '--ff-only', '--no-edit', '@{upstream}'], { allowFail: true, timeout: 120000, env: netEnv });
    if (!mergeRes.ok) throw gitErrorFromResult(mergeRes);
    return { action, remote: null, output: [cleanOutput(fetchRes), cleanOutput(mergeRes)].filter(Boolean).join('\n') };
  } else {
    const branchRes = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = branchRes.ok ? branchRes.stdout.trim() : null;
    if (!branch) throw new GitrailError('当前处于分离 HEAD 状态，请先切换到分支后再推送。', { code: 'DETACHED_HEAD' });
    const upstream = await currentUpstreamTarget(repo, branch);
    if (selectedRemote) {
      // Always pass an explicit refspec. Bare `git push` may follow push.default=matching and push unrelated branches.
      args = ['push'];
      if (!upstream) args.push('--set-upstream');
      args.push(selectedRemote.name, 'HEAD:refs/heads/' + branch);
    } else if (upstream) {
      args = ['push', upstream.remote, 'HEAD:' + upstream.ref];
    } else {
      let remote = remotes.find((r) => r.name === 'origin')?.name;
      if (!remote && remotes.length === 1) remote = remotes[0].name;
      if (!remote) throw new GitrailError('当前分支没有上游分支，请先指定要推送到的远程仓库。', { code: 'NO_UPSTREAM' });
      args = ['push', '--set-upstream', remote, 'HEAD:refs/heads/' + branch];
    }
  }
  const r = await runGit(repo, args, { allowFail: true, timeout: 180000, env: netEnv, signal });
  if (!r.ok) throw gitErrorFromResult(r);
  return { action, remote: selectedRemote?.name || null, output: cleanOutput(r) };
}

/**
 * Build temporary Git config that authenticates an HTTPS push to github.com with
 * the connected account token. The header is passed through environment config,
 * so the secret never appears in command-line arguments or on disk.
 */
export function buildGitHubAuthEnv(remoteUrl, token) {
  const secret = typeof token === 'string' ? token.trim() : '';
  if (!secret) return {};
  // Credentials must never be serialized into file-bridge request JSON. In
  // bridge mode the push falls back to the machine's own Git credentials.
  if (process.env.GITRAIL_GIT_BRIDGE_DIR) return {};
  let url;
  try { url = new URL(remoteUrl); } catch { return {}; }
  if (url.protocol !== 'https:') return {};
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return {};
  const index = Number(process.env.GIT_CONFIG_COUNT) || 0;
  const basic = Buffer.from('x-access-token:' + secret, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    ['GIT_CONFIG_KEY_' + index]: 'http.' + url.protocol + '//' + url.host + '/.extraheader',
    ['GIT_CONFIG_VALUE_' + index]: 'AUTHORIZATION: basic ' + basic,
  };
}

function redactGitResult(result, secrets) {
  let stdout = result.stdout || '';
  let stderr = result.stderr || '';
  let output = result.output || '';
  for (const secret of secrets) {
    if (!secret) continue;
    stdout = stdout.split(secret).join('***');
    stderr = stderr.split(secret).join('***');
    output = output.split(secret).join('***');
  }
  return { ...result, stdout, stderr, output };
}

function pushErrorFromResult(result) {
  const rawDetail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim().slice(0, 8000);
  const detail = sanitizeErrorText(rawDetail, { maxLength: 8000 }) || null;
  if (result.timedOut) return new GitrailError('Git 推送超时，请检查网络后重试。', { status: 504, code: 'GIT_TIMEOUT', detail });
  if (/non-fast-forward|fetch first|updates were rejected because the remote contains work|updates were rejected because the tip of your current branch is behind|\[rejected\]/i.test(rawDetail)) {
    return new GitrailError('无法推送：远程分支包含本地没有的提交。请先获取并拉取最新更改，再尝试推送；Gitrail 不会强制覆盖远程历史。', { status: 409, code: 'GIT_PUSH_REJECTED', detail });
  }
  if (/authentication failed|could not read Username|terminal prompts disabled|http basic: access denied|permission to .* denied|requested url returned error: 40[13]/i.test(rawDetail)) {
    return new GitrailError('Git 推送认证失败。请确认当前 GitHub 账号对这个仓库有写入权限，或在终端完成 Git 认证（例如 gh auth login）后重试。', { status: 401, code: 'GIT_PUSH_AUTH', detail });
  }
  if (/protected branch|hook declined|required status check|GH006|GH013|remote rejected/i.test(rawDetail)) {
    return new GitrailError('GitHub 拒绝了这次推送。请确认分支保护规则允许更新远程分支，且当前账号有写入权限。', { status: 403, code: 'GIT_PUSH_REJECTED', detail });
  }
  if (/does not appear to be a git repository|could not read from remote repository|repository not found/i.test(rawDetail)) {
    return new GitrailError('无法访问 GitHub 远程仓库，请检查仓库地址和访问权限。', { status: 404, code: 'GIT_PUSH_REMOTE', detail });
  }
  return gitErrorFromResult(result);
}

function isSafeBranchRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('refs/heads/')) return false;
  const name = ref.slice('refs/heads/'.length);
  if (!name || name.length > 250) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  if (/[\x00-\x20\x7f~^:?*\[\\]/.test(name)) return false;
  return true;
}

function validLeaseOid(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);
}

/**
 * Pure argument builder for a safe force push. It always binds the push to an
 * explicit expected lease (ref + expected commit) and never emits a bare
 * --force/-f or a valueless --force-with-lease.
 */
export function buildForcePushArgs({ remoteName, upstreamRef, expectedOid }) {
  if (typeof remoteName !== 'string' || !remoteName || remoteName.startsWith('-')) {
    throw new GitrailError('请选择要推送到的远程仓库。', { code: 'REMOTE_REQUIRED' });
  }
  if (!isSafeBranchRef(upstreamRef)) {
    throw new GitrailError('上游分支引用不合法，无法安全强推。', { code: 'INVALID_UPSTREAM_REF' });
  }
  if (!validLeaseOid(expectedOid)) {
    throw new GitrailError('缺少或无效的远端 lease 提交。请重新打开安全强推确认窗口。', { status: 400, code: 'FORCE_PUSH_LEASE_REQUIRED' });
  }
  return ['push', '--force-with-lease=' + upstreamRef + ':' + expectedOid, remoteName, 'HEAD:' + upstreamRef];
}

/**
 * Build the complete safe force-push invocation. Credentials only ever travel
 * through temporary GIT_CONFIG_* environment entries, never through argv.
 */
export function buildForcePushInvocation({ remoteName, upstreamRef, expectedOid, remoteUrl, token } = {}) {
  const args = [];
  const env = {};
  const secrets = [];
  const secret = typeof token === 'string' ? token.trim() : '';
  const authEnv = secret ? buildGitHubAuthEnv(remoteUrl, secret) : {};
  if (Object.keys(authEnv).length > 0) {
    Object.assign(env, authEnv);
    // Keep the connected token as the only HTTPS credential for this attempt.
    args.push('-c', 'credential.helper=');
    secrets.push(secret, Buffer.from('x-access-token:' + secret, 'utf8').toString('base64'));
  }
  args.push(...buildForcePushArgs({ remoteName, upstreamRef, expectedOid }));
  return { args, env, secrets };
}

/**
 * Inspect what a safe force push of the current branch to its configured
 * upstream would overwrite. The lease is the exact commit of the upstream's
 * remote-tracking ref, so the caller can display both the overwritten commits
 * and the expected remote state before asking for confirmation.
 */
export async function getForcePushPreview(repo) {
  const branchRes = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  if (!branch) throw new GitrailError('当前处于分离 HEAD 状态，无法安全强推。请先切换到分支。', { code: 'DETACHED_HEAD' });
  if (branch.startsWith('-')) throw new GitrailError('当前分支名称不合法，无法安全强推。', { code: 'INVALID_BRANCH_NAME' });
  const headRes = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headRes.ok) throw new GitrailError('当前仓库还没有提交，无法安全强推。', { code: 'EMPTY_REPO' });
  const upstreamRes = await runGit(repo, ['for-each-ref', '--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads/' + branch]);
  const [trackingRefRaw, remoteName, upstreamRef] = upstreamRes.ok ? upstreamRes.stdout.replace(/\r?\n$/, '').split('\0') : [];
  if (!remoteName || !upstreamRef) {
    throw new GitrailError('当前分支尚未配置上游分支，无法安全强推。请先设置上游。', { code: 'NO_UPSTREAM' });
  }
  if (remoteName.startsWith('-')) throw new GitrailError('上游远程名称不合法，无法安全强推。', { code: 'INVALID_REMOTE_NAME' });
  if (!isSafeBranchRef(upstreamRef)) throw new GitrailError('上游分支引用不合法，无法安全强推。', { code: 'INVALID_UPSTREAM_REF' });
  if (upstreamRef !== 'refs/heads/' + branch) {
    throw new GitrailError('当前分支的上游指向了其他分支。安全强推只允许推送到与当前分支同名的已配置上游。', { status: 409, code: 'FORCE_PUSH_UPSTREAM_MISMATCH' });
  }
  const remotes = await listRemotes(repo);
  const remote = remotes.find((item) => item.name === remoteName);
  if (!remote) throw new GitrailError('找不到当前分支的上游远程仓库。', { status: 404, code: 'UPSTREAM_REMOTE_NOT_FOUND' });
  let leaseOid = '';
  if (trackingRefRaw) {
    const rev = await runGit(repo, ['rev-parse', '--verify', '--quiet', trackingRefRaw + '^{commit}']);
    if (rev.ok) leaseOid = rev.stdout.trim().toLowerCase();
  }
  if (!validLeaseOid(leaseOid)) {
    throw new GitrailError('上游分支在本地没有可用的远程跟踪引用。请先获取远程更新，确认远端状态后再安全强推。', { status: 409, code: 'UPSTREAM_NOT_FETCHED' });
  }
  const countsRes = await runGit(repo, ['rev-list', '--left-right', '--count', 'HEAD...' + leaseOid]);
  let ahead = 0;
  let behind = 0;
  if (countsRes.ok) {
    const [a, b] = countsRes.stdout.trim().split(/\s+/).map(Number);
    ahead = a || 0;
    behind = b || 0;
  }
  const countRes = await runGit(repo, ['rev-list', '--count', leaseOid, '^HEAD']);
  const total = countRes.ok ? Number(countRes.stdout.trim()) || 0 : behind;
  const logRes = await runGit(repo, ['log', '--no-show-signature', '--max-count=50', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI', leaseOid, '^HEAD']);
  const commits = (logRes.ok ? logRes.stdout.split(/\r?\n/).filter(Boolean) : []).map((line) => {
    const f = line.split('\x1f');
    if (f.length < 5) return null;
    return { hash: f[0], short: f[1], subject: f[2], author: f[3], date: f[4] };
  }).filter(Boolean);
  const localRes = await runGit(repo, ['log', '-1', '--no-show-signature', '--format=%H%x1f%h%x1f%s', 'HEAD']);
  const localParts = localRes.ok ? localRes.stdout.trim().split('\x1f') : [];
  const remoteRes = await runGit(repo, ['log', '-1', '--no-show-signature', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI', leaseOid]);
  const remoteParts = remoteRes.ok ? remoteRes.stdout.trim().split('\x1f') : [];
  const leaseFlag = '--force-with-lease=' + upstreamRef + ':' + leaseOid;
  return {
    branch,
    remoteName,
    upstream: remoteName + '/' + upstreamRef.slice('refs/heads/'.length),
    upstreamRef,
    trackingRef: trackingRefRaw || '',
    lease: { ref: upstreamRef, oid: leaseOid, short: leaseOid.slice(0, 7), trackingRef: trackingRefRaw || '' },
    leaseFlag,
    local: { hash: localParts[0] || headRes.stdout.trim(), short: localParts[1] || '', subject: localParts[2] || '' },
    remote: { hash: remoteParts[0] || leaseOid, short: remoteParts[1] || leaseOid.slice(0, 7), subject: remoteParts[2] || '', author: remoteParts[3] || '', date: remoteParts[4] || '' },
    ahead,
    behind,
    needsForce: behind > 0,
    discarded: { total, truncated: total > commits.length, commits },
  };
}

function forcePushErrorFromResult(result) {
  const rawDetail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim().slice(0, 8000);
  const detail = sanitizeErrorText(rawDetail, { maxLength: 8000 }) || null;
  if (result.timedOut) return new GitrailError('Git 安全强推超时，请检查网络后重新确认。', { status: 504, code: 'GIT_TIMEOUT', detail });
  if (/stale info|fetch first|non-fast-forward|updates were rejected because the remote contains work|updates were rejected because the tip of your current branch is behind|\[rejected\]/i.test(rawDetail)) {
    return new GitrailError('安全强推被拒绝：远端分支在确认后发生了变化，或 lease 不匹配。未覆盖远端历史，也不会自动重试；请重新获取远程更新并确认。', { status: 409, code: 'GIT_FORCE_PUSH_STALE', detail });
  }
  return pushErrorFromResult(result);
}

/**
 * Force push the current branch to its configured upstream using an explicit
 * --force-with-lease=<ref>:<expected-oid>. Requires an explicit confirmation,
 * a fresh lease matching the remote-tracking ref, and a diverged branch. Any
 * failure is reported once and never retried automatically.
 */
export async function forcePushWithLease(repo, options = {}) {
  if (options.confirm !== true) {
    throw new GitrailError('安全强推需要明确确认。请查看将被覆盖的远端提交与 lease 后再确认。', { status: 400, code: 'FORCE_PUSH_CONFIRM_REQUIRED' });
  }
  const expectedOid = typeof options.expectedOid === 'string' ? options.expectedOid.trim().toLowerCase() : '';
  if (!validLeaseOid(expectedOid)) {
    throw new GitrailError('缺少或无效的远端 lease 提交。请重新打开安全强推确认窗口。', { status: 400, code: 'FORCE_PUSH_LEASE_REQUIRED' });
  }
  const preview = await getForcePushPreview(repo);
  if (options.remoteName !== undefined && options.remoteName !== null && String(options.remoteName) !== preview.remoteName) {
    throw new GitrailError('安全强推只支持当前分支已配置的上游分支，不能推送到其他远程。', { status: 409, code: 'FORCE_PUSH_UPSTREAM_ONLY' });
  }
  if (preview.behind === 0) {
    throw new GitrailError('当前分支无需强推：本地已经包含全部远端提交，可以直接快进推送。', { status: 409, code: 'FORCE_PUSH_NOT_NEEDED' });
  }
  if (preview.lease.oid !== expectedOid) {
    throw new GitrailError('远端跟踪状态在确认后发生了变化。为避免覆盖未确认的提交，本次安全强推已取消；请重新获取并确认。', { status: 409, code: 'FORCE_PUSH_LEASE_STALE' });
  }
  const remote = (await listRemotes(repo)).find((item) => item.name === preview.remoteName);
  if (!remote) throw new GitrailError('找不到当前分支的上游远程仓库。', { status: 404, code: 'UPSTREAM_REMOTE_NOT_FOUND' });
  const invocation = buildForcePushInvocation({
    remoteName: preview.remoteName,
    upstreamRef: preview.upstreamRef,
    expectedOid,
    remoteUrl: remote.pushUrl || remote.fetchUrl,
    token: options.token,
  });
  const env = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...invocation.env };
  let result = await runGit(repo, invocation.args, { allowFail: true, timeout: 180000, env, signal: options.signal });
  if (invocation.secrets.length > 0) result = redactGitResult(result, invocation.secrets);
  if (options.signal?.aborted) throw new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' });
  if (!result.ok) throw forcePushErrorFromResult(result);
  return {
    branch: preview.branch,
    remoteName: preview.remoteName,
    upstream: preview.upstream,
    upstreamRef: preview.upstreamRef,
    lease: { ref: preview.upstreamRef, oid: expectedOid, short: expectedOid.slice(0, 7) },
    discarded: preview.discarded,
    forced: true,
    output: sanitizeErrorText(cleanOutput(result), { maxLength: 12000 }) || '',
  };
}

/**
 * Push the current branch to one explicit remote without ever forcing it.
 * The first push (or a push to a new target) sets the branch upstream. A
 * connected GitHub token is only used for HTTPS github.com remotes, and can
 * optionally fall back to the machine's Git credentials when rejected.
 * Safe force push is a separate confirmed action (forcePushWithLease).
 */
export async function pushBranchToRemote(repo, options = {}) {
  const info = await getRepoInfo(repo);
  const branch = info.branch;
  if (!branch) throw new GitrailError('当前处于分离 HEAD 状态，请先切换到分支后再推送。', { code: 'DETACHED_HEAD' });
  if (info.empty) throw new GitrailError('当前仓库还没有提交，无法推送。请先提交第一个版本。', { code: 'EMPTY_REPO' });
  if (branch.startsWith('-')) throw new GitrailError('当前分支名称不合法，无法推送。', { code: 'INVALID_BRANCH_NAME' });
  const remoteName = typeof options.remoteName === 'string' ? options.remoteName : '';
  if (!remoteName || remoteName.startsWith('-')) throw new GitrailError('请选择要推送到的远程仓库。', { code: 'REMOTE_REQUIRED' });
  const remotes = await listRemotes(repo);
  const remote = remotes.find((item) => item.name === remoteName);
  if (!remote) throw new GitrailError('找不到远程仓库：' + remoteName, { status: 404, code: 'REMOTE_NOT_FOUND' });
  const target = remoteName + '/' + branch;
  const trackingTarget = info.upstream === target && !info.upstreamGone;
  if (trackingTarget && info.behind > 0) {
    throw new GitrailError('当前分支落后 ' + target + ' ' + info.behind + ' 个提交。请先获取并拉取远程更新，再推送。', { status: 409, code: 'GIT_PUSH_BEHIND' });
  }
  if (trackingTarget && info.ahead === 0) {
    throw new GitrailError('当前分支已与 ' + target + ' 同步，没有新的提交需要推送。', { status: 409, code: 'GIT_NOTHING_TO_PUSH' });
  }

  const env = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const token = typeof options.token === 'string' ? options.token.trim() : '';
  const authEnv = token ? buildGitHubAuthEnv(remote.pushUrl || remote.fetchUrl, token) : {};
  const args = [];
  const secrets = [];
  if (Object.keys(authEnv).length > 0) {
    Object.assign(env, authEnv);
    // Keep the connected token as the only HTTPS credential for this attempt.
    args.push('-c', 'credential.helper=');
    secrets.push(token, Buffer.from('x-access-token:' + token, 'utf8').toString('base64'));
  }
  args.push('push');
  if (!trackingTarget) args.push('--set-upstream');
  // Always use the validated remote name and the branch checked out right now.
  // Never add --force or --force-with-lease here: rejected history is reported
  // to the user, and safe force push has its own confirmed action.
  args.push(remoteName, branch);
  let result = await runGit(repo, args, { allowFail: true, timeout: 180000, env });
  if (secrets.length > 0) result = redactGitResult(result, secrets);
  if (!result.ok) throw pushErrorFromResult(result);
  return { branch, remoteName, upstream: target, ahead: 0, behind: 0, output: cleanOutput(result) };
}

export async function listStashes(repo) {
  const fmt = '%H%x1f%gs%x1f%ci%x1f%an';
  const r = await runGit(repo, ['stash', 'list', '--date=iso-strict', '--format=' + fmt]);
  if (!r.ok) return [];
  const list = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const f = line.split('\x1f');
    if (f.length < 4) continue;
    list.push({ ref: 'stash@{' + list.length + '}', hash: f[0], message: f[1], date: f[2], author: f[3] });
  }
  return list;
}

export async function createStash(repo, { message = '', includeUntracked = false } = {}) {
  await assertNoOperation(repo);
  const before = (await runGit(repo, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).stdout.trim();
  const args = ['stash', 'push'];
  if (includeUntracked) args.push('--include-untracked');
  const msg = typeof message === 'string' ? message.trim() : '';
  if (msg) args.push('-m', msg);
  const r = await runGit(repo, args, { allowFail: true, timeout: 60000 });
  if (!r.ok) throw gitErrorFromResult(r);
  const after = (await runGit(repo, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).stdout.trim();
  if (!after || after === before) throw new GitrailError('当前没有可储藏的更改。', { status: 400, code: 'NOTHING_TO_STASH' });
  return { hash: after, message: msg, includeUntracked: Boolean(includeUntracked), output: cleanOutput(r) };
}

// A new stash renumbers every stash@{n}. Recheck the UI's object ID inside
// the mutation lock before asking Git to operate on a numbered entry.
async function checkStash(repo, ref, expectedHash) {
  if (expectedHash == null) return;
  const current = await runGit(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref]);
  if (!current.ok || current.stdout.trim() !== expectedHash) {
    throw new GitrailError('储藏列表已变化，请刷新后重新选择。', { status: 409, code: 'STASH_STALE' });
  }
}

export async function stashAction(repo, ref, action, expectedHash) {
  if (!/^stash@\{\d+\}$/.test(String(ref))) throw new GitrailError('无效的储藏记录。', { code: 'INVALID_STASH' });
  if (!['pop', 'apply', 'drop'].includes(action)) throw new GitrailError('未知的储藏操作。', { code: 'INVALID_STASH_ACTION' });
  if (action !== 'drop') await assertNoOperation(repo);
  await checkStash(repo, ref, expectedHash);
  const r = await runGit(repo, ['stash', action, ref], { allowFail: true, timeout: 60000 });
  if (!r.ok) {
    if (action !== 'drop') {
      const st = await getStatus(repo);
      if (st.files.some((f) => f.conflicted)) throw conflictErrorFromResult(r);
    }
    throw gitErrorFromResult(r);
  }
  return { ref, action, output: cleanOutput(r) };
}

export async function getStashDiff(repo, ref, expectedHash) {
  if (!/^stash@\{\d+\}$/.test(String(ref))) throw new GitrailError('无效的储藏记录。', { code: 'INVALID_STASH' });
  await checkStash(repo, ref, expectedHash);
  let r = await runGit(repo, ['stash', 'show', '--patch', '--include-untracked', '--no-color', '--unified=3', ref]);
  if (!r.ok) r = await runGit(repo, ['stash', 'show', '--patch', '--no-color', '--unified=3', ref]);
  if (!r.ok) throw gitErrorFromResult(r);
  let patch = r.stdout;
  await checkStash(repo, ref, expectedHash);
  const truncated = patch.length > 400000;
  if (truncated) patch = patch.slice(0, 400000);
  return { ref, patch, truncated };
}

export async function getReflog(repo, limit = 80) {
  const fmt = '%H%x1f%h%x1f%gd%x1f%gs%x1f%cd%x1f%an';
  const r = await runGit(repo, ['reflog', 'show', '--date=iso-strict', '--format=' + fmt, '-n', String(Math.min(Math.max(limit, 1), 200)), 'HEAD']);
  if (!r.ok) {
    const head = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (head.code === 1) return [];
    throw gitErrorFromResult(r);
  }
  const rows = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const f = line.split('\x1f');
    if (f.length < 6) continue;
    const dateMatch = f[2].match(/^HEAD@\{(.+)\}$/);
    rows.push({ hash: f[0], short: f[1], selector: 'HEAD@{' + rows.length + '}', message: f[3], date: dateMatch ? dateMatch[1] : f[4], author: f[5] });
  }
  return rows;
}

export { summarizeCounts, assertRelativePaths, assertNoOperation };
