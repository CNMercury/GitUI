import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { GitrailError, runGit } from './git.mjs';
import { sanitizeErrorText } from './security.mjs';

/**
 * Git LFS status and object acquisition.
 *
 * Gitrail never installs git-lfs, never uploads objects, never changes tracking
 * rules and never runs `git lfs migrate`. Every Git command below goes through
 * runGit(), so it stays an argument array with the app's existing hooks,
 * fsmonitor, prompt and attribute-source guards. `git lfs pull` is deliberately
 * NOT used: it enables attribute-driven filters and then invokes the
 * repository-local `filter.lfs.*` commands. Instead `pull` fetches with
 * `git lfs fetch` (which does not need attributes and is safe under the empty
 * attribute tree) and Gitrail itself replaces only unmodified LFS pointer files
 * in the working tree with the downloaded object bytes.
 */

export const LFS_FETCH_TIMEOUT_MS = 10 * 60 * 1000;
export const LFS_STATUS_TIMEOUT_MS = 20000;
export const LFS_VERSION_TIMEOUT_MS = 8000;
export const LFS_STATUS_FILE_LIMIT = 200;
export const LFS_PATTERN_LIMIT = 100;
export const LFS_UNAVAILABLE_MESSAGE = '未检测到 Git LFS（git-lfs）。请先在本机安装 git-lfs 并确保它在 PATH 中，然后重新检测；Gitrail 不会自动下载或安装依赖。';
export const LFS_CUSTOM_TRANSFER_MESSAGE = '当前仓库的本地 Git 配置启用了自定义 LFS 传输代理。为防止执行仓库配置的任意程序，Gitrail 不会获取或拉取 LFS 对象；请检查并移除 lfs.standalonetransferagent 或 lfs.customtransfer.*.path 后重试。';
const POINTER_MAX_BYTES = 1024;
const STATUS_LIST_MAX_BUFFER = 48 * 1024 * 1024;
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function cancelledError(message = '操作已取消。') {
  return new GitrailError(message, { status: 499, code: 'GIT_CANCELLED' });
}

function isCancellation(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'GIT_CANCELLED' || error.code === 'ABORT_ERR');
}

/**
 * Redact local absolute paths (and credentials via the shared sanitizer) from
 * text that may reach the browser. Keeps repository-relative paths readable.
 */
export function redactLocalPaths(value, extraRoots = []) {
  let text = sanitizeErrorText(value, { maxLength: 8000 });
  for (const root of Array.isArray(extraRoots) ? extraRoots : []) {
    if (typeof root !== 'string' || root.length <= 1) continue;
    const trimmed = root.replace(/[\\/]+$/, '');
    if (!trimmed) continue;
    const variants = new Set([trimmed, trimmed.replace(/\\/g, '/'), trimmed.replace(/\//g, '\\')]);
    for (const variant of variants) {
      if (!variant) continue;
      text = text.split(variant).join('<路径>');
    }
  }
  text = text.replace(/(^|[^A-Za-z0-9])([A-Za-z]:[\\/][^\s'"<>|]*)/g, '$1<路径>');
  text = text.replace(/(^|[^A-Za-z0-9])\\\\[^\s'"<>|]+/g, '$1<路径>');
  text = text.replace(/(^|[\s'"(=])(\/[^\s'"<>|]+)/g, '$1<路径>');
  text = text.replace(/[ \t]+$/gm, '');
  return text.slice(0, 4000);
}

export function normalizeRemoteName(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new GitrailError('远程名称不合法。', { status: 400, code: 'INVALID_REMOTE_NAME' });
  const name = value.trim();
  if (!name) return null;
  if (name.length > 200 || name.startsWith('-') || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new GitrailError('远程名称不合法。', { status: 400, code: 'INVALID_REMOTE_NAME' });
  }
  return name;
}

/** Detect git-lfs without installing anything. Missing git-lfs is a normal state. */
export async function detectGitLfs(repo, options = {}) {
  const run = options.runGit || runGit;
  let result;
  try {
    result = await run(repo, ['lfs', 'version'], { timeout: options.timeoutMs ?? LFS_VERSION_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  } catch (error) {
    if (isCancellation(error)) throw error;
    if (error instanceof GitrailError && error.code === 'GIT_NOT_FOUND') {
      return { available: false, version: null, code: 'GIT_NOT_FOUND', message: '未找到 Git，无法检测 Git LFS。请确认 Git 已安装并加入 PATH 后重试。' };
    }
    return { available: false, version: null, code: 'LFS_DETECT_FAILED', message: '无法检测 Git LFS，请确认 git-lfs 已正确安装并可运行；Gitrail 不会自动下载或安装依赖。' };
  }
  if (!result || !result.ok) {
    return { available: false, version: null, code: 'LFS_NOT_INSTALLED', message: LFS_UNAVAILABLE_MESSAGE };
  }
  const versionText = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  const match = versionText.match(/git-lfs\/([0-9][^\s(]*)/i);
  return { available: true, version: match ? match[1] : (versionText.slice(0, 80) || 'unknown'), code: null, message: null };
}

export async function assertLfsAvailable(repo, options = {}) {
  const detection = await detectGitLfs(repo, options);
  if (!detection.available) {
    throw new GitrailError(detection.message || LFS_UNAVAILABLE_MESSAGE, {
      status: detection.code === 'GIT_NOT_FOUND' ? 500 : 400,
      code: detection.code || 'LFS_NOT_INSTALLED',
    });
  }
  return detection;
}

function sanitizeAttributeSource(source, repo) {
  let value = String(source ?? '').trim().replace(/\\/g, '/');
  if (!value) return '.gitattributes';
  const repoPosix = String(repo || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (repoPosix && value.toLowerCase().startsWith(repoPosix.toLowerCase() + '/')) value = value.slice(repoPosix.length + 1);
  if (/^[A-Za-z]:\//.test(value) || value.startsWith('/') || value.startsWith('//') || value.startsWith('~/')) {
    const parts = value.split('/').filter(Boolean);
    value = parts[parts.length - 1] || '.gitattributes';
  }
  if (!value || value.length > 200 || CONTROL_RE.test(value)) { CONTROL_RE.lastIndex = 0; return 'gitattributes'; }
  CONTROL_RE.lastIndex = 0;
  return value;
}

/** Parse the read-only `git lfs track` listing (never passes a pattern or --json to it). */
export function parseLfsTrackOutput(output, repo = '') {
  const patterns = [];
  let section = null;
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.replace(ANSI_RE, '');
    const trimmed = line.trim();
    if (/^Listing tracked patterns/i.test(trimmed)) { section = 'tracked'; continue; }
    if (/^Listing excluded patterns/i.test(trimmed)) { section = 'excluded'; continue; }
    if (/^Listing /i.test(trimmed)) { section = null; continue; }
    if (section !== 'tracked' || !trimmed) continue;
    const match = trimmed.match(/^(.*)\s+\(([^()]*)\)$/);
    if (!match) continue;
    const pattern = match[1].trim();
    if (!pattern || pattern.length > 500 || CONTROL_RE.test(pattern)) { CONTROL_RE.lastIndex = 0; continue; }
    CONTROL_RE.lastIndex = 0;
    patterns.push({ pattern, source: sanitizeAttributeSource(match[2], repo), lockable: false });
    if (patterns.length >= 500) break;
  }
  const seen = new Set();
  return patterns.filter((entry) => {
    const key = entry.pattern + '\0' + entry.source;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeLfsFile(name, oid, size, downloaded, oidType) {
  if (typeof name !== 'string' || !name || name.length > 4096 || CONTROL_RE.test(name)) { CONTROL_RE.lastIndex = 0; return null; }
  CONTROL_RE.lastIndex = 0;
  if (typeof oid !== 'string' || !/^[0-9a-fA-F]{32,128}$/.test(oid)) return null;
  const numericSize = typeof size === 'number' ? size : (typeof size === 'string' && size.trim() ? Number(size) : NaN);
  const safeSize = Number.isSafeInteger(numericSize) && numericSize >= 0 ? numericSize : null;
  const type = typeof oidType === 'string' && /^[a-z0-9-]{3,20}$/i.test(oidType) ? oidType.toLowerCase() : 'sha256';
  return { path: name, oid: oid.toLowerCase(), size: safeSize, oidType: type, downloaded: Boolean(downloaded) };
}

/** Parse `git lfs ls-files -l --json`; returns null when the JSON is unusable. */
export function parseLfsLsFilesJson(text) {
  let data;
  try { data = JSON.parse(String(text || '').trim() || '{}'); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  let raw;
  if (data.files === null) raw = [];
  else if (Array.isArray(data.files)) raw = data.files;
  else return null;
  const files = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const file = normalizeLfsFile(item.name, item.oid, item.size, item.downloaded, item.oid_type);
    if (!file) continue;
    const key = file.path + '\0' + file.oid;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(file);
  }
  return files;
}

/** Parse the older plain `git lfs ls-files -l` listing; caller verifies local objects. */
export function parseLfsLsFilesPlain(output) {
  const files = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.replace(ANSI_RE, '');
    if (!line) continue;
    const match = line.match(/^([0-9a-fA-F]{32,128}) ([*-]) (.*)$/);
    if (!match || !match[3]) continue;
    const file = normalizeLfsFile(match[3], match[1], null, match[2] === '*', 'sha256');
    if (file) files.push(file);
  }
  return files;
}

function objectPath(mediaDir, oid) {
  return path.join(mediaDir, oid.slice(0, 2), oid.slice(2, 4), oid);
}

async function getLocalMediaDir(repo, run) {
  const result = await run(repo, ['lfs', 'env'], { timeout: LFS_VERSION_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 });
  if (!result || !result.ok) return null;
  const line = String(result.stdout || '').split(/\r?\n/).find((entry) => entry.startsWith('LocalMediaDir='));
  if (!line) return null;
  const value = line.slice('LocalMediaDir='.length).trim();
  if (!value) return null;
  return path.resolve(repo, value);
}

async function withLocalObjectPresence(files, mediaDir) {
  const output = [];
  for (let index = 0; index < files.length; index += 64) {
    const chunk = files.slice(index, index + 64);
    const present = await Promise.all(chunk.map(async (file) => {
      try { const stat = await fsp.stat(objectPath(mediaDir, file.oid)); return stat.isFile(); } catch { return false; }
    }));
    chunk.forEach((file, offset) => output.push({ ...file, downloaded: present[offset] }));
  }
  return output;
}

function statusError(result, repo) {
  const detail = redactLocalPaths([result?.stdout, result?.stderr].filter(Boolean).join('\n').trim(), [repo]);
  return new GitrailError('无法读取 Git LFS 状态，请确认仓库完整且 git-lfs 可以正常工作后重试。', { status: 500, code: 'LFS_STATUS_FAILED', detail: detail || null });
}

async function listLfsFiles(repo, options = {}) {
  const run = options.runGit || runGit;
  const timeout = options.timeoutMs ?? LFS_STATUS_TIMEOUT_MS;
  const jsonResult = await run(repo, ['lfs', 'ls-files', '-l', '--json'], { timeout, maxBuffer: STATUS_LIST_MAX_BUFFER });
  if (jsonResult && (jsonResult.timedOut || jsonResult.cancelled)) {
    if (jsonResult.cancelled) throw cancelledError();
    throw new GitrailError('读取 Git LFS 文件列表超时，请稍后重试。', { status: 504, code: 'LFS_STATUS_TIMEOUT' });
  }
  if (jsonResult && jsonResult.ok) {
    const parsed = parseLfsLsFilesJson(jsonResult.stdout);
    if (parsed) return parsed;
  } else if (jsonResult && jsonResult.overflow) {
    throw new GitrailError('仓库的 LFS 文件列表超过可读取上限，无法在页面中展示。请在命令行中查看该仓库的 LFS 文件。', { status: 413, code: 'LFS_STATUS_TOO_LARGE' });
  }
  // Older git-lfs versions do not support --json. Fall back to the plain listing
  // plus a local object-store existence check so missing objects stay accurate.
  const plainResult = await run(repo, ['lfs', 'ls-files', '-l'], { timeout, maxBuffer: STATUS_LIST_MAX_BUFFER });
  if (plainResult && (plainResult.timedOut || plainResult.cancelled)) {
    if (plainResult.cancelled) throw cancelledError();
    throw new GitrailError('读取 Git LFS 文件列表超时，请稍后重试。', { status: 504, code: 'LFS_STATUS_TIMEOUT' });
  }
  if (!plainResult || !plainResult.ok) throw statusError(plainResult, repo);
  const plainFiles = parseLfsLsFilesPlain(plainResult.stdout);
  if (plainFiles.length === 0) return [];
  const mediaDir = await getLocalMediaDir(repo, run);
  if (!mediaDir) {
    throw new GitrailError('无法读取 Git LFS 对象存储位置，因此无法判断哪些 LFS 对象缺失。请确认 git-lfs 可以正常工作后重试。', { status: 500, code: 'LFS_STATUS_FAILED' });
  }
  return withLocalObjectPresence(plainFiles, mediaDir);
}

async function listRemoteNames(repo, run) {
  const result = await run(repo, ['remote'], { timeout: LFS_VERSION_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  if (!result || !result.ok) return [];
  const names = [];
  for (const rawLine of String(result.stdout || '').split(/\r?\n/)) {
    const name = rawLine.trim();
    if (!name || name.length > 200 || CONTROL_RE.test(name)) { CONTROL_RE.lastIndex = 0; continue; }
    CONTROL_RE.lastIndex = 0;
    if (!names.includes(name)) names.push(name);
    if (names.length >= 100) break;
  }
  return names;
}

async function findUnsafeLfsConfig(repo, run) {
  const result = await run(repo, ['config', '--local', '--includes', '--name-only', '--get-regexp', '^lfs\\.'], { timeout: LFS_VERSION_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  if (result && result.timedOut) throw new GitrailError('读取 Git LFS 配置超时，请稍后重试。', { status: 504, code: 'LFS_CONFIG_TIMEOUT' });
  if (!result || (!result.ok && result.code !== 1)) {
    throw new GitrailError('无法读取当前仓库的 Git LFS 配置。', { status: 500, code: 'LFS_CONFIG_UNREADABLE' });
  }
  if (!result.ok) return [];
  const unsafe = [];
  for (const rawLine of String(result.stdout || '').split(/\r?\n/)) {
    const key = rawLine.trim().toLowerCase();
    if (!key) continue;
    if (key === 'lfs.standalonetransferagent' || /^lfs\.customtransfer\..+\.path$/.test(key)) unsafe.push(key);
  }
  return unsafe;
}

export async function assertSafeLfsConfig(repo, options = {}) {
  const run = options.runGit || runGit;
  const unsafe = await findUnsafeLfsConfig(repo, run);
  if (unsafe.length > 0) throw new GitrailError(LFS_CUSTOM_TRANSFER_MESSAGE, { status: 409, code: 'LFS_CUSTOM_TRANSFER_BLOCKED' });
}

async function resolveRemote(repo, remoteName, run) {
  const names = await listRemoteNames(repo, run);
  if (remoteName) {
    if (!names.includes(remoteName)) throw new GitrailError('找不到指定的远程仓库。', { status: 404, code: 'REMOTE_NOT_FOUND' });
    return { remoteName, remotes: names };
  }
  if (names.length === 0) {
    throw new GitrailError('此仓库尚未配置远程仓库，无法获取或拉取 Git LFS 对象。', { status: 400, code: 'NO_REMOTES' });
  }
  return { remoteName: null, remotes: names };
}

/** Pure parser for one git-lfs progress line (stdout progress or stderr status). */
export function parseLfsProgressLine(line) {
  const text = String(line || '').replace(ANSI_RE, '').replace(CONTROL_RE, '').trim();
  if (!text) return null;
  const download = text.match(/^Downloading LFS objects:\s*(\d+)%\s*\((\d+)\/(\d+)\)(?:,\s*([^|]+?))?(?:\|\s*([^,]+?))?(?:,\s*done)?$/);
  if (download) {
    const percent = Math.max(0, Math.min(100, Number(download[1])));
    const completed = Number(download[2]);
    const total = Number(download[3]);
    const transferred = (download[4] || '').trim().replace(/\s+/g, ' ');
    const rate = (download[5] || '').trim().replace(/\s+/g, ' ');
    const done = /,\s*done\s*$/i.test(text) || (total > 0 && completed >= total && percent >= 100);
    const parts = ['正在下载 LFS 对象：' + percent + '%（' + completed + '/' + total + '）'];
    if (transferred) parts.push('已下载 ' + transferred);
    if (rate && !/^0 B\/s$/i.test(rate)) parts.push(rate);
    if (done) parts.push('完成');
    return { kind: 'download', percent, completed, total, transferred, rate, done, label: parts.join('，') };
  }
  const reference = text.match(/^Fetching reference (.+)$/);
  if (reference) {
    const ref = reference[1].replace(CONTROL_RE, '').trim().slice(0, 160);
    if (ref) return { kind: 'reference', ref, label: '正在获取 ' + ref + ' 的 LFS 对象…' };
  }
  return null;
}

function createProgressFeed(onProgress) {
  if (typeof onProgress !== 'function') return { push() {}, flush() {} };
  let pending = '';
  let lastLabel = null;
  const emit = (line) => {
    const parsed = parseLfsProgressLine(line);
    if (!parsed || parsed.label === lastLabel) return;
    lastLabel = parsed.label;
    try { onProgress(parsed.label); } catch { /* progress must not break the task */ }
  };
  return {
    push(chunk) {
      pending += String(chunk || '');
      if (pending.length > 16384) pending = pending.slice(-8192);
      const parts = pending.split(/[\r\n]/);
      pending = parts.pop() ?? '';
      for (const part of parts) emit(part);
    },
    flush() {
      if (pending) emit(pending);
      pending = '';
    },
  };
}

function lfsActionError(result, repo, action) {
  const raw = redactLocalPaths([result?.stdout, result?.stderr].filter(Boolean).join('\n').trim(), [repo]);
  let message = action === 'pull' ? '拉取 Git LFS 文件失败，请稍后重试。' : '获取 Git LFS 对象失败，请稍后重试。';
  if (/authentication failed|could not read Username|terminal prompts disabled|HTTP Basic: Access denied|\b401\b|\b403\b|authorization|unauthorized/i.test(raw)) {
    message = '远程 LFS 认证失败或没有权限，请在终端中完成认证后重试。';
  } else if (/could not resolve|failed to connect|connection refused|timed out|timeout|does not appear to be a git repository|Could not read from remote repository|\b404\b|not found|missing protocol|no remote/i.test(raw)) {
    message = '无法访问远程仓库或 Git LFS 服务，请检查远程地址、网络和访问权限。';
  } else if (/not a git command|command not found/i.test(raw)) {
    message = LFS_UNAVAILABLE_MESSAGE;
  } else if (/error downloading object|smudge|batch|download|failed to fetch|EOF|object/i.test(raw)) {
    message = '下载 Git LFS 对象失败，请检查网络与远程 LFS 服务后重试。';
  }
  return new GitrailError(message, { status: 400, code: action === 'pull' ? 'LFS_PULL_FAILED' : 'LFS_FETCH_FAILED', detail: raw || null });
}

async function runLfsFetch(repo, remoteName, options, run) {
  const feed = createProgressFeed(options.onProgress);
  const result = await run(repo, ['lfs', 'fetch', ...(remoteName ? [remoteName] : [])], {
    timeout: options.timeoutMs ?? LFS_FETCH_TIMEOUT_MS,
    signal: options.signal,
    maxBuffer: 16 * 1024 * 1024,
    env: { GIT_LFS_FORCE_PROGRESS: '1' },
    onOutput: (chunk) => feed.push(chunk),
  });
  feed.flush();
  if (result && result.timedOut) {
    throw new GitrailError('获取 Git LFS 对象超时，已停止相关进程。请检查网络或远程 LFS 服务后重试。', { status: 504, code: 'LFS_TIMEOUT' });
  }
  if (!result || !result.ok) throw lfsActionError(result, repo, 'fetch');
  return result;
}

export async function fetchLfs(repo, options = {}) {
  const run = options.runGit || runGit;
  const remoteName = normalizeRemoteName(options.remoteName);
  await assertLfsAvailable(repo, { runGit: run });
  await assertSafeLfsConfig(repo, { runGit: run });
  const remote = await resolveRemote(repo, remoteName, run);
  if (typeof options.onProgress === 'function') { try { options.onProgress('准备获取 Git LFS 对象…'); } catch {} }
  await runLfsFetch(repo, remote.remoteName, options, run);
  return { action: 'fetch', remote: remote.remoteName, completedAt: new Date().toISOString() };
}

export function parseLfsPointer(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  if (buffer.length === 0 || buffer.length > POINTER_MAX_BYTES) return null;
  const text = buffer.toString('utf8');
  if (text.includes('\uFFFD')) return null;
  let versionOk = false;
  let oid = null;
  let size = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.startsWith('version ')) {
      versionOk = /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1$/.test(line);
    } else if (line.startsWith('oid ')) {
      const match = line.match(/^oid (sha256|sha512):([0-9a-fA-F]{64,128})$/);
      if (match) oid = { algorithm: match[1], hex: match[2].toLowerCase() };
    } else if (line.startsWith('size ')) {
      const match = line.match(/^size (\d+)$/);
      if (match) { const parsed = Number(match[1]); if (Number.isSafeInteger(parsed)) size = parsed; }
    }
  }
  if (!versionOk || !oid || size === null) return null;
  if ((oid.algorithm === 'sha256' && oid.hex.length !== 64) || (oid.algorithm === 'sha512' && oid.hex.length !== 128)) return null;
  return { algorithm: oid.algorithm, oid: oid.hex, size };
}

function normalizeRepoRelativePath(value) {
  if (typeof value !== 'string' || !value) return null;
  const raw = value.replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const segments = raw.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  if (segments.some((segment) => { const lower = segment.toLowerCase(); return lower === '.git' || lower === '.gitrail'; })) return null;
  return segments.join('/');
}

function isInsideRoot(root, candidate) {
  const left = process.platform === 'win32' ? root.toLowerCase() : root;
  const right = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  return right === left || right.startsWith(left + path.sep);
}

/**
 * Replace only clean LFS pointer files in the working tree using objects already
 * downloaded by `git lfs fetch`. Locally modified files, symlinks, missing files
 * and paths outside the repository are skipped, never overwritten.
 */
async function refreshLfsIndexStat(repo, run, paths) {
  if (paths.length === 0) return;
  const dirRes = await run(repo, ['rev-parse', '--absolute-git-dir'], { timeout: 10000 });
  if (!dirRes.ok) throw new GitrailError('LFS 检出后无法定位 Git 目录，刷新索引状态失败。', { status: 500, code: 'LFS_CHECKOUT_INDEX_FAILED' });
  const gitDir = dirRes.stdout.trim();
  const token = randomBytes(6).toString('hex');
  const attrFile = path.join(gitDir, '.gitrail-lfs-attrs-' + token + '.tmp');
  const treeFile = path.join(gitDir, '.gitrail-lfs-tree-' + token + '.tmp');
  const hooksDir = path.join(gitDir, '.gitrail-lfs-hooks-' + token);
  try {
    // A minimal attribute source for this one refresh only: the real .gitattributes
    // may contain attacker-controlled filters. The command-scope filter.lfs.* values
    // below override any repository-local LFS filter commands.
    await fsp.writeFile(attrFile, '* filter=lfs diff=lfs merge=lfs -text\n', 'utf8');
    const blobRes = await run(repo, ['hash-object', '-w', attrFile], { timeout: 20000 });
    const blob = blobRes.stdout.trim();
    if (!blobRes.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(blob)) throw new Error('cannot write LFS attribute blob');
    await fsp.writeFile(treeFile, Buffer.concat([Buffer.from('100644 .gitattributes\0', 'utf8'), Buffer.from(blob, 'hex')]));
    const treeRes = await run(repo, ['hash-object', '-t', 'tree', '-w', treeFile], { timeout: 20000 });
    const attrTree = treeRes.stdout.trim();
    if (!treeRes.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(attrTree)) throw new Error('cannot write LFS attribute tree');
    // update-index refreshes the stat cache after the clean filter maps the actual
    // object back to the pointer in the index. Exit code 1 means entries were
    // refreshed/need attention; verify with status below instead of trusting it.
    await run(repo, [
      '-c', 'filter.lfs.clean=git-lfs clean -- %f',
      '-c', 'filter.lfs.smudge=git-lfs smudge -- %f',
      '-c', 'filter.lfs.process=git-lfs filter-process',
      '-c', 'filter.lfs.required=true',
      '-c', 'core.hooksPath=' + hooksDir.replace(/\\/g, '/'),
      'update-index', '--refresh', '--', ...paths,
    ], { env: { GIT_ATTR_SOURCE: attrTree }, timeout: 30000 });
    const check = await run(repo, ['status', '--porcelain', '--untracked-files=no', '--', ...paths], { timeout: 20000 });
    if (!check.ok || check.stdout.trim() !== '') {
      throw new GitrailError('LFS 检出后无法刷新索引状态，文件会显示为已修改；请刷新仓库后重试。', { status: 500, code: 'LFS_CHECKOUT_INDEX_FAILED' });
    }
  } catch (error) {
    if (error instanceof GitrailError) throw error;
    throw new GitrailError('LFS 检出后刷新索引状态失败，请刷新仓库后重试。', { status: 500, code: 'LFS_CHECKOUT_INDEX_FAILED', detail: redactLocalPaths(error?.message || '', [repo]) });
  } finally {
    await fsp.rm(attrFile, { force: true }).catch(() => {});
    await fsp.rm(treeFile, { force: true }).catch(() => {});
    await fsp.rm(hooksDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function checkoutLfsPointers(repo, options = {}) {
  const run = options.runGit || runGit;
  const signal = options.signal;
  const files = await listLfsFiles(repo, { runGit: run });
  if (files.length === 0) return { checkedOut: 0, skipped: 0, unresolved: 0 };
  const mediaDir = await getLocalMediaDir(repo, run);
  if (!mediaDir) return { checkedOut: 0, skipped: 0, unresolved: files.length };
  const repoAbs = path.resolve(repo);
  let repoReal = repoAbs;
  try { repoReal = await fsp.realpath(repoAbs); } catch { repoReal = repoAbs; }
  let checkedOut = 0;
  let skipped = 0;
  let unresolved = 0;
  const checkedOutPaths = [];
  for (const file of files) {
    if (signal?.aborted) throw cancelledError();
    const rel = normalizeRepoRelativePath(file.path);
    if (!rel) { skipped += 1; continue; }
    const abs = path.resolve(repoReal, ...rel.split('/'));
    if (!isInsideRoot(repoReal, abs)) { skipped += 1; continue; }
    let stat;
    try { stat = await fsp.lstat(abs); } catch { skipped += 1; continue; }
    if (!stat.isFile() || stat.size > POINTER_MAX_BYTES) { skipped += 1; continue; }
    let pointerBuffer;
    try { pointerBuffer = await fsp.readFile(abs); } catch { skipped += 1; continue; }
    const pointer = parseLfsPointer(pointerBuffer);
    if (!pointer || pointer.oid !== file.oid || pointer.algorithm !== file.oidType || (file.size !== null && pointer.size !== file.size)) {
      skipped += 1;
      continue;
    }
    const parent = path.dirname(abs);
    let parentReal;
    try { parentReal = await fsp.realpath(parent); } catch { skipped += 1; continue; }
    if (!isInsideRoot(repoReal, parentReal)) { skipped += 1; continue; }
    const source = objectPath(mediaDir, file.oid);
    let objectStat;
    try { objectStat = await fsp.lstat(source); } catch { unresolved += 1; continue; }
    if (!objectStat.isFile() || objectStat.size !== pointer.size || (file.size !== null && objectStat.size !== file.size)) {
      unresolved += 1;
      continue;
    }
    const tempPath = path.join(parent, '.gitrail-lfs-' + randomBytes(8).toString('hex') + '.tmp');
    try {
      await fsp.copyFile(source, tempPath, fs.constants.COPYFILE_EXCL);
      try { await fsp.chmod(tempPath, stat.mode & 0o777); } catch { /* best effort mode preservation */ }
      // Re-read the tiny file right before replacing it so a concurrent local edit is never overwritten.
      const currentStat = await fsp.lstat(abs).catch(() => null);
      const currentBuffer = currentStat && currentStat.isFile() && currentStat.size <= POINTER_MAX_BYTES ? await fsp.readFile(abs).catch(() => null) : null;
      if (!currentBuffer || !currentBuffer.equals(pointerBuffer)) {
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        skipped += 1;
        continue;
      }
      await fsp.rename(tempPath, abs);
      checkedOut += 1;
      checkedOutPaths.push(rel);
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      throw new GitrailError('检出 LFS 文件失败：' + rel.slice(0, 200), {
        status: 500, code: 'LFS_CHECKOUT_FAILED', detail: redactLocalPaths(error?.message || '', [repoAbs, repoReal]),
      });
    }
  }
  await refreshLfsIndexStat(repo, run, checkedOutPaths);
  return { checkedOut, skipped, unresolved };
}

export async function pullLfs(repo, options = {}) {
  const run = options.runGit || runGit;
  const remoteName = normalizeRemoteName(options.remoteName);
  await assertLfsAvailable(repo, { runGit: run });
  await assertSafeLfsConfig(repo, { runGit: run });
  const remote = await resolveRemote(repo, remoteName, run);
  if (typeof options.onProgress === 'function') { try { options.onProgress('准备拉取并检出 Git LFS 文件…'); } catch {} }
  await runLfsFetch(repo, remote.remoteName, options, run);
  if (options.signal?.aborted) throw cancelledError();
  if (typeof options.onProgress === 'function') { try { options.onProgress('正在检出 LFS 文件…'); } catch {} }
  const checkout = await checkoutLfsPointers(repo, { runGit: run, signal: options.signal });
  return { action: 'pull', remote: remote.remoteName, fetched: true, ...checkout, completedAt: new Date().toISOString() };
}

export async function getLfsStatus(repo, options = {}) {
  const run = options.runGit || runGit;
  const rawLimit = Number(options.fileLimit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1000) : LFS_STATUS_FILE_LIMIT;
  const rawPatternLimit = Number(options.patternLimit);
  const patternLimit = Number.isFinite(rawPatternLimit) && rawPatternLimit > 0 ? Math.min(Math.floor(rawPatternLimit), 500) : LFS_PATTERN_LIMIT;
  const checkedAt = new Date().toISOString();
  const detection = await detectGitLfs(repo, options);
  const base = {
    available: detection.available,
    version: detection.version,
    code: detection.code,
    message: detection.message,
    checkedAt,
    limit,
    patterns: [],
    patternsTruncated: false,
    files: [],
    missing: [],
    missingTruncated: false,
    truncated: false,
    summary: { patterns: 0, files: 0, downloaded: 0, missing: 0 },
    remotes: [],
    warnings: [],
  };
  if (!detection.available) return base;
  const [trackResult, remotes, unsafeKeys] = await Promise.all([
    run(repo, ['lfs', 'track'], { timeout: options.timeoutMs ?? LFS_STATUS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }),
    listRemoteNames(repo, run),
    findUnsafeLfsConfig(repo, run),
  ]);
  if (trackResult && trackResult.timedOut) throw new GitrailError('读取 Git LFS 跟踪规则超时，请稍后重试。', { status: 504, code: 'LFS_STATUS_TIMEOUT' });
  if (!trackResult || !trackResult.ok) throw statusError(trackResult, repo);
  const patterns = parseLfsTrackOutput(trackResult.stdout, repo);
  const allFiles = await listLfsFiles(repo, { runGit: run, timeoutMs: options.timeoutMs });
  const missingAll = allFiles.filter((file) => !file.downloaded);
  const ordered = [...missingAll, ...allFiles.filter((file) => file.downloaded)];
  const warnings = [];
  if (unsafeKeys.length > 0) warnings.push({ code: 'LFS_CUSTOM_TRANSFER_CONFIGURED', message: LFS_CUSTOM_TRANSFER_MESSAGE });
  return {
    ...base,
    patterns: patterns.slice(0, patternLimit),
    patternsTruncated: patterns.length > patternLimit,
    files: ordered.slice(0, limit),
    missing: missingAll.slice(0, limit),
    missingTruncated: missingAll.length > limit,
    truncated: ordered.length > limit,
    summary: { patterns: patterns.length, files: allFiles.length, downloaded: allFiles.length - missingAll.length, missing: missingAll.length },
    remotes,
    warnings,
  };
}

function sanitizeRouteError(error) {
  if (!(error instanceof GitrailError)) return error;
  return new GitrailError(redactLocalPaths(error.message || 'Git LFS 操作失败。'), {
    status: error.status,
    code: error.code,
    detail: error.detail == null ? null : redactLocalPaths(error.detail),
  });
}

/**
 * Express wiring, mirroring registerRecoveryRoutes: index.mjs imports this and
 * calls it once after express.json(). Mutating endpoints go through the same
 * task registry and per-repository abortable lock as every other async write.
 */
export function registerLfsRoutes(app, helpers = {}) {
  const { wrap, rootOf, tasks, withLockAbortable } = helpers;
  if (!app || typeof app.get !== 'function' || typeof app.post !== 'function' || typeof wrap !== 'function' || typeof rootOf !== 'function' || !tasks || typeof tasks.start !== 'function' || typeof withLockAbortable !== 'function') {
    throw new Error('registerLfsRoutes needs app, wrap, rootOf, tasks and withLockAbortable');
  }
  const wrapSafe = (handler) => wrap(async (req, res, next) => {
    try { await handler(req, res, next); }
    catch (error) { throw sanitizeRouteError(error); }
  });
  app.get('/api/lfs/status', wrapSafe(async (req, res) => {
    const root = await rootOf(req);
    res.json(await getLfsStatus(root));
  }));
  async function startAction(req, res, action) {
    const root = await rootOf(req);
    const rawRemote = req.body?.remoteName;
    if (rawRemote !== undefined && rawRemote !== null && typeof rawRemote !== 'string') {
      throw new GitrailError('远程名称不合法。', { status: 400, code: 'INVALID_REMOTE_NAME' });
    }
    const remoteName = normalizeRemoteName(rawRemote);
    await assertLfsAvailable(root);
    await assertSafeLfsConfig(root);
    const { remoteName: chosen } = await resolveRemote(root, remoteName, runGit);
    const label = action === 'fetch'
      ? (chosen ? '获取 ' + chosen + ' 的 Git LFS 对象' : '获取 Git LFS 对象')
      : (chosen ? '拉取并检出 ' + chosen + ' 的 Git LFS 文件' : '拉取并检出 Git LFS 文件');
    const task = tasks.start({
      kind: 'lfs',
      action,
      repo: root,
      remoteName: chosen,
      label,
      run: async (context) => withLockAbortable(root, context.signal, async () => {
        context.throwIfCancelled();
        context.setProgress(action === 'fetch' ? '准备获取 Git LFS 对象…' : '准备拉取并检出 Git LFS 文件…');
        const runner = action === 'fetch' ? fetchLfs : pullLfs;
        return runner(root, {
          remoteName: chosen,
          signal: context.signal,
          onProgress: (text) => { if (text) context.setProgress(text); },
        });
      }),
    });
    res.status(202).json({ ok: true, taskId: task.id, task });
  }
  app.post('/api/lfs/fetch', wrapSafe(async (req, res) => { await startAction(req, res, 'fetch'); }));
  app.post('/api/lfs/pull', wrapSafe(async (req, res) => { await startAction(req, res, 'pull'); }));
}
