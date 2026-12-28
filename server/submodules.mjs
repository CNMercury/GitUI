import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  GitrailError, runGit, gitErrorFromResult, getGitDir, getGitCommonDir, getOperationState,
} from './git.mjs';
import { sanitizeErrorText } from './security.mjs';

// A2 — Submodule status and explicit operations. Git knowledge lives here, not
// in the HTTP layer. Every git invocation goes through runGit (argument arrays,
// no shell) so the global hooksPath / fsmonitor / attribute-source guards in
// git.mjs apply to both the outer command and the git children it spawns.

export const MAX_SUBMODULE_SELECTION = 200;
const MAX_GITMODULES_BYTES = 256 * 1024;
const GITMODULES_DISPLAY_BYTES = 32 * 1024;
const MAX_URL_LENGTH = 2048;
const ALLOWED_URL_SCHEMES = new Set(['https', 'http', 'ssh', 'git', 'file']);
const ALLOWED_UPDATE_VALUES = new Set(['checkout', 'merge', 'rebase', 'none']);
const ALLOWED_PROTOCOL_ENV = 'https:http:ssh:git:file';

// Command-scope overrides. submodule.recurse=false keeps config/global
// submodule.recurse from turning any operation recursive; recursion only
// happens when the caller explicitly sends recursive=true (update only).
// protocol.ext/fd are never allowed; protocol.file is enabled for update so
// local file:// submodules (common for air-gapped teams and tests) work.
const SAFE_SUBMODULE_ARGS = [
  '-c', 'submodule.recurse=false',
  '-c', 'fetch.recurseSubmodules=false',
  '-c', 'protocol.ext.allow=never',
  '-c', 'protocol.fd.allow=never',
];
const UPDATE_ARGS = [...SAFE_SUBMODULE_ARGS, '-c', 'protocol.file.allow=always'];

const repoLocks = new Map();

/** Serialize submodule mutations per repository inside this service. */
export async function withSubmoduleLock(repo, task) {
  let key = path.resolve(String(repo ?? ''));
  try { key = realpathSync(key); } catch { /* keep resolved key */ }
  const previous = repoLocks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const stored = run.catch(() => {});
  repoLocks.set(key, stored);
  run.finally(() => { if (repoLocks.get(key) === stored) repoLocks.delete(key); }).catch(() => {});
  return run;
}

function fail(message, code, status = 400, detail = null) {
  return new GitrailError(message, { status, code, detail });
}

async function canonicalRoot(input) {
  if (typeof input !== 'string' || !input.trim()) throw fail('缺少仓库路径。', 'PATH_REQUIRED');
  const resolved = path.resolve(input);
  try { return await fs.realpath(resolved); } catch { return resolved; }
}

async function pathExists(target) {
  try { await fs.lstat(target); return true; } catch { return false; }
}

// Error text and command output shown to the browser must not reveal the
// repository's absolute path, other local absolute paths, credentials, control
// sequences or the home directory. Relative paths and gitlink SHAs stay useful.
function redactText(text, root) {
  let out = String(text ?? '');
  if (root) {
    const variants = new Set([root, root.replace(/\\/g, '/'), root.replace(/\//g, '\\')]);
    for (const variant of variants) {
      if (!variant || variant.length < 3) continue;
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      try { out = out.replace(new RegExp(escaped, 'gi'), '<repo>'); } catch { out = out.split(variant).join('<repo>'); }
    }
  }
  out = sanitizeErrorText(out, { maxLength: 8000 });
  out = out.replace(/\b[A-Za-z]:[\\/][^\s'"<>|]+/g, '<path>');
  out = out.replace(/\\\\[^\s'"<>|]+/g, '<path>');
  out = out.replace(/(^|[\s'"(=:])\/(?:home|Users|tmp|var|private|opt|root|mnt|workspace|builds)\/[^\s'"<>|),]+/g, '$1<path>');
  return out.trim();
}

function gitmodulesEntryList(entry) {
  return entry?.errors ?? [];
}

async function readGitmodules(root) {
  const file = path.join(root, '.gitmodules');
  const result = {
    exists: false, content: '', truncated: false, unsafe: false,
    entries: [], byPath: new Map(), byName: new Map(), issues: [],
  };
  let stat;
  try { stat = await fs.lstat(file); } catch (error) {
    if (error && error.code === 'ENOENT') return result;
    throw fail('无法读取 .gitmodules 文件。', 'GITMODULES_UNREADABLE', 500);
  }
  result.exists = true;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    result.unsafe = true;
    result.issues.push({ code: 'GITMODULES_UNSAFE', message: '.gitmodules 不是普通文件（可能是符号链接或目录），已拒绝读取与操作。' });
    return result;
  }
  if (stat.size > MAX_GITMODULES_BYTES) {
    result.issues.push({ code: 'GITMODULES_TOO_LARGE', message: '.gitmodules 文件过大，已停止解析与操作。' });
    return result;
  }
  let raw = '';
  try { raw = await fs.readFile(file, 'utf8'); } catch {
    result.issues.push({ code: 'GITMODULES_UNREADABLE', message: '无法读取 .gitmodules 文件。' });
    return result;
  }
  result.content = raw.length > GITMODULES_DISPLAY_BYTES ? raw.slice(0, GITMODULES_DISPLAY_BYTES) : raw;
  result.truncated = raw.length > GITMODULES_DISPLAY_BYTES;
  const parsed = await runGit(root, ['config', '-f', '.gitmodules', '--list', '-z'], { timeout: 15000 });
  if (!parsed.ok) {
    result.issues.push({ code: 'GITMODULES_INVALID', message: '.gitmodules 无法解析，请检查文件格式。' });
    return result;
  }
  const entries = parseSubmoduleConfig(parsed.stdout);
  const seenPaths = new Set();
  for (const entry of entries) {
    entry.pathOriginal = entry.path;
    entry.pathValid = false;
    entry.urlValid = false;
    entry.errors = [];
    if (entry.path == null || entry.path === '') {
      entry.errors.push('missing-path');
      result.issues.push({ code: 'GITMODULES_MISSING_PATH', message: '.gitmodules 中有子模块条目缺少 path。' });
      entry.path = null;
    } else {
      try { entry.path = validateSubmodulePath(root, entry.path); entry.pathValid = true; }
      catch {
        entry.errors.push('invalid-path');
        entry.path = null;
        result.issues.push({ code: 'GITMODULES_INVALID_PATH', message: '.gitmodules 中有子模块路径无效（必须是仓库内的相对路径）。' });
      }
    }
    if (entry.url == null || entry.url === '') {
      entry.errors.push('missing-url');
      result.issues.push({ code: 'GITMODULES_MISSING_URL', message: '.gitmodules 中有子模块缺少 url' + (entry.path ? '（' + entry.path + '）' : '') + '。' });
    } else {
      try { validateSubmoduleUrl(entry.url); entry.urlValid = true; }
      catch (error) {
        entry.urlValid = false;
        entry.errors.push('invalid-url');
        result.issues.push({ code: 'SUBMODULE_INVALID_URL', message: '子模块地址无效' + (entry.path ? '（' + entry.path + '）' : '') + '：' + (error.message || '格式不受支持') });
      }
    }
    if (entry.update != null && entry.update !== '' && !ALLOWED_UPDATE_VALUES.has(entry.update.toLowerCase())) {
      entry.errors.push('invalid-update');
      result.issues.push({ code: 'GITMODULES_INVALID_UPDATE', message: '.gitmodules 中的 update 只能是 checkout / merge / rebase / none；Gitrail 会拒绝该配置，也不会执行自定义 update 命令。' });
    }
  }
  for (const entry of entries) {
    if (entry.path) {
      if (!seenPaths.has(entry.path)) { seenPaths.add(entry.path); result.byPath.set(entry.path, entry); }
      else result.issues.push({ code: 'GITMODULES_DUPLICATE_PATH', message: '.gitmodules 中存在重复的子模块路径：' + entry.path });
    }
    result.byName.set(entry.name, entry);
  }
  result.entries = entries;
  return result;
}

function parseSubmoduleConfig(stdout) {
  const byName = new Map();
  for (const item of String(stdout || '').split('\0')) {
    if (!item) continue;
    const nl = item.indexOf('\n');
    const key = nl >= 0 ? item.slice(0, nl) : item;
    const value = nl >= 0 ? item.slice(nl + 1) : '';
    const match = /^submodule\.(.+)\.(path|url|branch|update|fetchrecurseSubmodules|ignore|shallow|recommendshallow)$/i.exec(key);
    if (!match) continue;
    const name = match[1];
    const field = match[2].toLowerCase();
    if (field === 'fetchrecurseSubmodules'.toLowerCase() || field === 'recommendshallow') continue;
    if (!byName.has(name)) byName.set(name, { name, path: null, url: null, branch: null, update: null });
    const entry = byName.get(name);
    entry[field] = value;
  }
  return [...byName.values()];
}

async function readParentSubmoduleConfig(root) {
  const sections = new Map();
  const result = await runGit(root, ['config', '--local', '--list', '-z'], { timeout: 15000 });
  if (!result.ok) return { sections, ok: false };
  for (const item of String(result.stdout || '').split('\0')) {
    if (!item) continue;
    const nl = item.indexOf('\n');
    const key = nl >= 0 ? item.slice(0, nl) : item;
    const value = nl >= 0 ? item.slice(nl + 1) : '';
    const match = /^submodule\.(.+)\.(url|active|branch|update)$/i.exec(key);
    if (!match) continue;
    if (!sections.has(match[1])) sections.set(match[1], { url: null, active: null });
    const section = sections.get(match[1]);
    const field = match[2].toLowerCase();
    if (field === 'url') section.url = value;
    else if (field === 'active') section.active = value;
  }
  return { sections, ok: true };
}

/**
 * A repository-relative path only. Reject absolute/drive/UNC paths, NUL and
 * control characters, traversal segments, empty paths and .git components
 * before any Git command or filesystem access.
 */
export function validateSubmodulePath(repo, value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) {
    throw fail('子模块路径无效。', 'INVALID_SUBMODULE_PATH');
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) throw fail('子模块路径包含控制字符。', 'INVALID_SUBMODULE_PATH');
  if (value !== value.trim()) throw fail('子模块路径首尾不能有空白。', 'INVALID_SUBMODULE_PATH');
  const raw = value.replace(/\\/g, '/');
  if (raw.startsWith('/') || raw.startsWith('//') || /^[A-Za-z]:/.test(raw)) {
    throw fail('子模块路径必须是仓库内的相对路径。', 'INVALID_SUBMODULE_PATH');
  }
  const parts = raw.split('/');
  if (parts.some((part) => part === '..')) throw fail('子模块路径不能包含上级目录。', 'INVALID_SUBMODULE_PATH');
  const cleaned = parts.filter((part) => part !== '' && part !== '.');
  if (cleaned.length === 0) throw fail('子模块路径无效。', 'INVALID_SUBMODULE_PATH');
  if (cleaned.some((part) => part.toLowerCase() === '.git')) throw fail('子模块路径不能位于 .git 内部。', 'INVALID_SUBMODULE_PATH');
  const rel = cleaned.join('/');
  if (repo) {
    const rootAbs = path.resolve(repo);
    const abs = path.resolve(rootAbs, ...cleaned);
    const relative = path.relative(rootAbs, abs);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw fail('子模块路径超出仓库范围。', 'INVALID_SUBMODULE_PATH');
    }
  }
  return rel;
}

/**
 * Validate a submodule URL from .gitmodules. Only ordinary Git transports are
 * accepted. Remote-helper syntax (ext::, fd::, ...) is rejected outright and
 * GIT_ALLOW_PROTOCOL is also enforced on update, so repository configuration
 * cannot make Git execute an arbitrary helper command.
 */
export function validateSubmoduleUrl(url) {
  if (typeof url !== 'string') throw fail('子模块地址必须是字符串。', 'SUBMODULE_INVALID_URL');
  const text = url.trim();
  if (!text || text !== url || text.length > MAX_URL_LENGTH) throw fail('子模块地址为空、含有首尾空白或过长。', 'SUBMODULE_INVALID_URL');
  if (/[\u0000-\u0020\u007f]/.test(text)) throw fail('子模块地址包含空白或控制字符。', 'SUBMODULE_INVALID_URL');
  if (text.startsWith('-')) throw fail('子模块地址不能以连字符开头。', 'SUBMODULE_INVALID_URL');
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(text)) throw fail('不支持 remote helper（例如 ext::）形式的子模块地址。', 'SUBMODULE_INVALID_URL');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    if (!ALLOWED_URL_SCHEMES.has(name)) throw fail('子模块地址使用了不支持的协议（仅允许 HTTPS、HTTP、SSH、Git 与 file）。', 'SUBMODULE_INVALID_URL');
    let parsed;
    try { parsed = new URL(text); } catch { throw fail('子模块地址格式无效。', 'SUBMODULE_INVALID_URL'); }
    if (name !== 'file' && !parsed.hostname) throw fail('子模块地址缺少主机名。', 'SUBMODULE_INVALID_URL');
    if (name === 'file' && (!parsed.pathname || parsed.pathname === '/')) throw fail('file 子模块地址缺少路径。', 'SUBMODULE_INVALID_URL');
    return text;
  }
  if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/')) return text;
  if (text.startsWith('./') || text.startsWith('../')) return text;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[^\s]+$/.test(text)) return text;
  if (/^[A-Za-z0-9][A-Za-z0-9.-]*:[^\s]+$/.test(text)) return text;
  throw fail('子模块地址格式无效（需要 HTTPS/SSH/Git/file 地址、SCP 形式或 ./ ../ 相对地址）。', 'SUBMODULE_INVALID_URL');
}

async function readGitlinks(root) {
  const index = new Map();
  const head = new Map();
  const indexResult = await runGit(root, ['ls-files', '--stage', '-z'], { timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  if (!indexResult.ok) throw gitErrorFromResult(indexResult);
  for (const token of indexResult.stdout.split('\0')) {
    if (!token) continue;
    const tab = token.indexOf('\t');
    if (tab < 0) continue;
    const [mode, sha, stageText] = token.slice(0, tab).split(' ');
    if (mode !== '160000') continue;
    const rel = token.slice(tab + 1);
    const stage = Number(stageText) || 0;
    if (!index.has(rel)) index.set(rel, { indexSha: null, conflict: false });
    const record = index.get(rel);
    if (stage === 0) record.indexSha = sha;
    else record.conflict = true;
  }
  const headResult = await runGit(root, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], { timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  if (headResult.ok) {
    for (const token of headResult.stdout.split('\0')) {
      if (!token) continue;
      const tab = token.indexOf('\t');
      if (tab < 0) continue;
      const [mode, type, sha] = token.slice(0, tab).split(' ');
      if (mode !== '160000') continue;
      const rel = token.slice(tab + 1);
      head.set(rel, sha);
    }
  }
  return { index, head };
}

async function readParentStatus(root, paths) {
  const map = new Map();
  if (paths.length === 0) return map;
  const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  const specs = paths.map((rel) => ':(literal)' + rel);
  const result = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--', ...specs], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (!result.ok) return map;
  const tokens = result.stdout.split('\0');
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index++];
    if (!entry) continue;
    const x = entry[0] || ' ';
    const y = entry[1] || ' ';
    const file = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') index += 1;
    if (!file) continue;
    map.set(file.replace(/\\/g, '/'), {
      code: x + y,
      staged: !conflictCodes.has(x + y) && x !== ' ' && x !== '?',
      unstaged: !conflictCodes.has(x + y) && y !== ' ' && y !== '?',
      conflicted: conflictCodes.has(x + y),
    });
  }
  return map;
}

async function readSubmoduleWorktree(root, rel) {
  const abs = path.resolve(root, ...rel.split('/'));
  const info = {
    exists: false, populated: false, gitDir: null, headSha: null, branch: null, originUrl: null,
    locked: false, statusError: false,
    dirty: { dirty: false, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, files: [], truncated: false },
  };
  let stat;
  try { stat = await fs.lstat(abs); } catch (error) {
    if (error && error.code === 'ENOENT') return info;
    info.statusError = true;
    return info;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    info.unsafe = true;
    return info;
  }
  info.exists = true;
  let dotGit;
  try { dotGit = await fs.lstat(path.join(abs, '.git')); } catch { return info; }
  if (!dotGit.isFile() && !dotGit.isDirectory()) return info;
  const gitDirResult = await runGit(abs, ['rev-parse', '--absolute-git-dir'], { timeout: 15000 });
  if (!gitDirResult.ok) return info;
  info.gitDir = path.resolve(gitDirResult.stdout.trim());
  info.populated = true;
  info.locked = (await pathExists(path.join(info.gitDir, 'index.lock'))) || (await pathExists(path.join(info.gitDir, 'HEAD.lock')));
  const headResult = await runGit(abs, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 15000 });
  info.headSha = headResult.ok ? headResult.stdout.trim() || null : null;
  const branchResult = await runGit(abs, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 15000 });
  info.branch = branchResult.ok ? branchResult.stdout.trim() || null : null;
  const originResult = await runGit(abs, ['config', '--get', 'remote.origin.url'], { timeout: 15000 });
  info.originUrl = originResult.ok ? originResult.stdout.trim() || null : null;
  const statusResult = await runGit(abs, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (!statusResult.ok) {
    // Without a trustworthy status we must not overwrite or delete the worktree.
    info.statusError = true;
    info.dirty.unknown = true;
    info.dirty.dirty = true;
    return info;
  }
  const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  const tokens = statusResult.stdout.split('\0');
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index++];
    if (!entry) continue;
    const x = entry[0] || ' ';
    const y = entry[1] || ' ';
    const file = entry.slice(3);
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') origPath = tokens[index++] || null;
    if (!file) continue;
    const code = x + y;
    if (conflictCodes.has(code)) info.dirty.conflicted += 1;
    else if (code === '??') info.dirty.untracked += 1;
    else {
      if (x !== ' ') info.dirty.staged += 1;
      if (y !== ' ') info.dirty.unstaged += 1;
    }
    if (info.dirty.files.length < 20) info.dirty.files.push({ path: file, code, origPath });
    else info.dirty.truncated = true;
  }
  info.dirty.dirty = info.dirty.staged + info.dirty.unstaged + info.dirty.untracked + info.dirty.conflicted > 0;
  return info;
}

async function readDrift(root, rel, worktree, expectedSha) {
  const drift = { ahead: null, behind: null, expectedCommitPresent: null, commitMismatch: false };
  // Only a real checked-out HEAD can drift. A partial/empty worktree left by a
  // failed clone still awaits its first checkout (pending), not a commit mismatch.
  if (!worktree.populated || !worktree.headSha || !expectedSha) return drift;
  drift.commitMismatch = worktree.headSha !== expectedSha;
  if (!drift.commitMismatch) {
    drift.ahead = 0;
    drift.behind = 0;
    drift.expectedCommitPresent = true;
    return drift;
  }
  const abs = path.resolve(root, ...rel.split('/'));
  const exists = await runGit(abs, ['cat-file', '-e', expectedSha + '^{commit}'], { timeout: 15000 });
  drift.expectedCommitPresent = exists.ok;
  if (exists.ok && worktree.headSha) {
    const counts = await runGit(abs, ['rev-list', '--left-right', '--count', expectedSha + '...' + worktree.headSha], { timeout: 20000 });
    if (counts.ok) {
      const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
      drift.behind = Number.isFinite(behind) ? behind : null;
      drift.ahead = Number.isFinite(ahead) ? ahead : null;
    }
  }
  return drift;
}

async function readDefaultRemoteUrl(root) {
  let remote = '';
  const pushDefault = await runGit(root, ['config', '--get', 'remote.pushDefault']);
  if (pushDefault.ok) remote = pushDefault.stdout.trim();
  if (!remote) {
    const branch = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branch.ok && branch.stdout.trim()) {
      const branchRemote = await runGit(root, ['config', '--get', 'branch.' + branch.stdout.trim() + '.remote']);
      if (branchRemote.ok) remote = branchRemote.stdout.trim();
    }
  }
  if (!remote || remote === '.') {
    const remotes = await runGit(root, ['remote']);
    const list = remotes.ok ? remotes.stdout.split(/\r?\n/).filter(Boolean) : [];
    if (list.includes('origin')) remote = 'origin';
    else if (list.length === 1) remote = list[0];
  }
  if (!remote) return null;
  const url = await runGit(root, ['remote', 'get-url', remote]);
  return url.ok ? url.stdout.trim() || null : null;
}

// Git resolves relative submodule URLs against the default remote URL while
// treating the remote itself as a directory (repo.git/ + ../foo => sibling).
export function resolveRelativeSubmoduleUrl(raw, base) {
  if (typeof raw !== 'string' || !(raw.startsWith('./') || raw.startsWith('../'))) return raw;
  if (typeof base !== 'string' || !base) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(base)) {
    try { return new URL(raw, base.endsWith('/') ? base : base + '/').toString().replace(/\/$/, ''); } catch { return null; }
  }
  const scp = /^((?:[^/:@\s]+@)?[^/:@\s]+):(.+)$/.exec(base);
  if (scp && !/^[A-Za-z]:[\\/]/.test(base)) {
    const basePath = scp[2].replace(/\/+$/, '');
    return scp[1] + ':' + path.posix.normalize(basePath + '/' + raw);
  }
  const normalizedBase = base.replace(/\\/g, '/').replace(/\/+$/, '');
  return path.posix.normalize(normalizedBase + '/' + raw);
}

function safeModuleDir(modulesRoot, name) {
  if (typeof name !== 'string' || !name || name.length > 1000 || name.includes('\0')) return null;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  const candidate = path.resolve(modulesRoot, ...parts);
  const relative = path.relative(path.resolve(modulesRoot), candidate);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  return candidate;
}

function pathInside(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function readRepoLocks(root, gitDir, commonDir) {
  return {
    index: await pathExists(path.join(gitDir, 'index.lock')),
    head: await pathExists(path.join(gitDir, 'HEAD.lock')),
    config: (await pathExists(path.join(commonDir, 'config.lock'))) || (await pathExists(path.join(gitDir, 'config.lock'))),
  };
}

async function collect(root) {
  const [gitDir, commonDir] = await Promise.all([getGitDir(root), getGitCommonDir(root)]);
  const modulesRoot = path.join(commonDir, 'modules');
  const [gitmodules, gitlinks, parentConfig, locks] = await Promise.all([
    readGitmodules(root),
    readGitlinks(root),
    readParentSubmoduleConfig(root),
    readRepoLocks(root, gitDir, commonDir),
  ]);
  // Active submodule entries come from the index (mode 160000, including
  // conflict stages) and .gitmodules. A gitlink that only remains in HEAD is
  // a staged deletion shown in the Changes page, not an active submodule.
  const paths = new Set([...gitlinks.index.keys(), ...gitmodules.byPath.keys()]);
  const sortedPaths = [...paths].sort((a, b) => a.localeCompare(b));
  const parentStatus = await readParentStatus(root, sortedPaths);
  const defaultRemoteUrl = await readDefaultRemoteUrl(root);
  const worktrees = new Map();
  for (const rel of sortedPaths) worktrees.set(rel, await readSubmoduleWorktree(root, rel));

  const internal = [];
  for (const rel of sortedPaths) {
    const link = gitlinks.index.get(rel) || null;
    const headSha = gitlinks.head.get(rel) ?? null;
    const indexSha = link?.indexSha ?? null;
    const config = gitmodules.byPath.get(rel) || null;
    const name = config?.name || rel;
    const section = parentConfig.sections.get(name) || null;
    const configuredUrl = section?.url ?? null;
    const registered = typeof configuredUrl === 'string' && configuredUrl.length > 0;
    const worktree = worktrees.get(rel);
    const expectedCommit = indexSha || headSha || null;
    const drift = await readDrift(root, rel, worktree, expectedCommit);
    const checkedOut = worktree.populated && Boolean(worktree.headSha);
    const parentInfo = parentStatus.get(rel) || null;
    const conflicted = Boolean(link?.conflict) || Boolean(parentInfo?.conflicted);
    const moduleDir = safeModuleDir(modulesRoot, config?.name || rel);
    const moduleLocked = moduleDir ? await pathExists(path.join(moduleDir, 'index.lock')) : false;
    const submoduleLocked = worktree.locked || moduleLocked;

    let expectedUrl = null;
    let urlMismatch = false;
    if (config?.urlValid) {
      expectedUrl = resolveRelativeSubmoduleUrl(config.url, defaultRemoteUrl) || config.url;
      if (registered) {
        urlMismatch = configuredUrl !== expectedUrl || (checkedOut && worktree.originUrl ? worktree.originUrl !== expectedUrl : false);
      }
    }

    let state;
    if (conflicted) state = 'conflict';
    else if (!link && headSha) state = 'removed';
    else if (!link && !headSha) state = 'config-only';
    else if (checkedOut) state = 'initialized';
    else if (registered) state = 'pending';
    else state = 'uninitialized';

    const issues = [];
    if (!config && (link || headSha)) issues.push('missing-config');
    if (!link && !headSha) issues.push('missing-gitlink');
    if (state === 'removed') issues.push('staged-removal');
    if (state === 'uninitialized') issues.push('uninitialized');
    if (state === 'pending') issues.push('pending-checkout');
    if (state === 'conflict') issues.push('conflict');
    if (worktree.dirty.dirty) issues.push('dirty');
    if (worktree.unsafe) issues.push('unsafe-worktree');
    if (submoduleLocked) issues.push('submodule-locked');
    if (locks.index || locks.head) issues.push('parent-locked');
    if (drift.commitMismatch) issues.push('commit-mismatch');
    if (urlMismatch) issues.push('url-mismatch');
    if (config && !config.urlValid) issues.push('invalid-url');
    if (config && (config.errors || []).includes('invalid-update')) issues.push('invalid-update');
    if (headSha !== indexSha) issues.push('staged-change');

    const entry = {
      path: rel,
      kind: 'gitlink',
      name,
      configured: Boolean(config && config.path),
      configName: config?.name || null,
      url: config?.url ?? null,
      branch: config?.branch ?? null,
      update: config?.update ?? null,
      urlValid: Boolean(config?.urlValid),
      urlError: config && !config.urlValid ? '子模块地址缺失或无效。' : null,
      indexSha,
      headSha,
      gitlinkInIndex: Boolean(link),
      gitlinkInHead: Boolean(headSha),
      state,
      registered,
      checkedOut,
      checkedOutSha: worktree.populated ? worktree.headSha : null,
      submoduleBranch: worktree.branch,
      detached: checkedOut && !worktree.branch,
      submoduleGitDir: worktree.gitDir,
      dirty: worktree.dirty,
      ahead: drift.ahead,
      behind: drift.behind,
      expectedCommitPresent: drift.expectedCommitPresent,
      commitMismatch: drift.commitMismatch,
      urlMismatch,
      configuredUrl,
      actualRemoteUrl: worktree.originUrl,
      expectedUrl,
      parentStatus: parentInfo || { code: '  ', staged: false, unstaged: false, conflicted: false },
      submoduleLocked,
      parentLocked: locks.index || locks.head,
      issues,
      configErrors: config ? gitmodulesEntryList(config) : [],
    };
    internal.push(entry);
  }

  const entries = internal.map(({ configName, submoduleGitDir, expectedUrl, configErrors, ...entry }) => entry);
  const summary = {
    total: entries.length,
    initialized: entries.filter((e) => e.state === 'initialized').length,
    pending: entries.filter((e) => e.state === 'pending').length,
    uninitialized: entries.filter((e) => e.state === 'uninitialized').length,
    dirty: entries.filter((e) => e.dirty.dirty).length,
    conflicted: entries.filter((e) => e.state === 'conflict').length,
    mismatched: entries.filter((e) => e.commitMismatch).length,
    unconfigured: entries.filter((e) => !e.configured && (e.gitlinkInIndex || e.gitlinkInHead)).length,
    configOnly: entries.filter((e) => e.state === 'config-only').length,
    invalidUrls: entries.filter((e) => e.configured && !e.urlValid).length,
    locked: entries.filter((e) => e.submoduleLocked || e.parentLocked).length,
  };
  return {
    root, gitDir, commonDir, modulesRoot,
    gitmodules, gitlinks, parentConfig, locks,
    entries: internal,
    byPath: new Map(internal.map((entry) => [entry.path, entry])),
    overview: {
      hasGitmodules: gitmodules.exists,
      gitmodules: {
        exists: gitmodules.exists,
        content: gitmodules.content,
        truncated: gitmodules.truncated,
        unsafe: Boolean(gitmodules.unsafe),
      },
      entries,
      issues: gitmodules.issues,
      summary,
      recursion: { default: false, supported: true },
    },
  };
}

function publicOverview(state) {
  return state.overview;
}

function assertGitmodulesUsable(state) {
  if (!state.gitmodules.exists) {
    throw fail('当前仓库没有 .gitmodules，无法执行子模块初始化、更新或同步。', 'GITMODULES_MISSING', 409);
  }
  const blocking = state.gitmodules.issues.find((issue) => ['GITMODULES_UNSAFE', 'GITMODULES_TOO_LARGE', 'GITMODULES_UNREADABLE'].includes(issue.code));
  if (blocking) throw fail(blocking.message, blocking.code === 'GITMODULES_UNSAFE' ? 'GITMODULES_UNSAFE' : 'GITMODULES_INVALID', 409);
  if (state.gitmodules.issues.some((issue) => issue.code === 'GITMODULES_INVALID')) {
    throw fail('.gitmodules 无法解析，请先修复文件格式。', 'GITMODULES_INVALID', 409);
  }
}

function normalizeSelection(root, rawPaths) {
  if (rawPaths === undefined || rawPaths === null) return null;
  if (!Array.isArray(rawPaths)) throw fail('paths 必须是子模块路径数组。', 'INVALID_SUBMODULE_PATHS');
  if (rawPaths.length === 0) throw fail('请至少选择一个子模块。', 'NO_SUBMODULES');
  if (rawPaths.length > MAX_SUBMODULE_SELECTION) throw fail('一次最多操作 ' + MAX_SUBMODULE_SELECTION + ' 个子模块。', 'TOO_MANY_SUBMODULES');
  const selected = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    const rel = validateSubmodulePath(root, raw);
    if (!seen.has(rel)) { seen.add(rel); selected.push(rel); }
  }
  return selected;
}

function selectEntries(state, rawPaths, action) {
  assertGitmodulesUsable(state);
  const requested = normalizeSelection(state.root, rawPaths);
  let selected;
  if (requested === null) {
    selected = state.entries.filter((entry) => entry.gitlinkInIndex);
    if (selected.length === 0) throw fail('当前仓库没有可操作的 gitlink 子模块。', 'SUBMODULE_NOT_FOUND', 404);
  } else {
    selected = requested.map((rel) => {
      const entry = state.byPath.get(rel);
      if (!entry) throw fail('指定的路径不是当前仓库中的 gitlink 子模块。', 'SUBMODULE_NOT_FOUND', 404);
      return entry;
    });
  }
  for (const entry of selected) {
    if (entry.state === 'conflict') throw fail('子模块 ' + entry.path + ' 存在未解决的冲突，请先解决冲突后再操作。', 'SUBMODULE_CONFLICT', 409);
    if (!entry.configured) {
      throw fail('子模块 ' + entry.path + ' 在 .gitmodules 中没有对应配置，Gitrail 不会猜测或自动改写配置。', 'GITMODULES_ENTRY_MISSING', 409);
    }
    if (entry.configErrors.includes('invalid-update')) {
      throw fail('子模块 ' + entry.path + ' 的 update 配置无效；Gitrail 只接受 checkout / merge / rebase / none，不会执行自定义 update 命令。', 'GITMODULES_INVALID_UPDATE', 409);
    }
    if (entry.configErrors.includes('invalid-url') || entry.configErrors.includes('missing-url')) {
      throw fail('子模块 ' + entry.path + ' 的地址缺失或无效，请先修复 .gitmodules。', 'SUBMODULE_INVALID_URL', 400);
    }
    if (entry.configErrors.length > 0) {
      throw fail('子模块 ' + entry.path + ' 在 .gitmodules 中的配置无效，请先修复配置。', 'GITMODULES_INVALID', 409);
    }
    if (!entry.gitlinkInIndex) {
      throw fail(entry.gitlinkInHead ? '子模块 ' + entry.path + ' 的 gitlink 已从暂存区移除，无需再次操作。' : '子模块 ' + entry.path + ' 只有 .gitmodules 配置而没有对应 gitlink，无法执行此操作。', 'SUBMODULE_NOT_IN_INDEX', 409);
    }
  }
  return selected;
}

function indexLockedError() {
  return fail('Git 正在被另一个进程使用（.git/index.lock 已存在）。请等待操作完成，或关闭占用该仓库的 Git 工具后重试。', 'INDEX_LOCKED', 409);
}

function repoLockedError(what = '仓库') {
  return fail(what + '正被另一个 Git 进程使用（发现 .lock 文件）。请等待操作完成或关闭占用' + what + '的工具后重试。', 'SUBMODULE_LOCKED', 409);
}

function dirtyDetail(entry) {
  const dirty = entry.dirty;
  const lines = [];
  if (dirty.unknown) lines.push('无法确认工作区是否干净。');
  else lines.push('已暂存 ' + dirty.staged + '，未暂存 ' + dirty.unstaged + '，未跟踪 ' + dirty.untracked + '，冲突 ' + dirty.conflicted + '。');
  for (const file of dirty.files || []) lines.push((file.code || '??') + ' ' + file.path);
  if (dirty.truncated) lines.push('…还有更多更改未列出。');
  return lines.join('\n');
}

function dirtyError(entry, actionLabel) {
  return fail(
    '子模块 ' + entry.path + ' 存在未提交的本地修改或未跟踪文件；请先在子模块内提交、储藏或清理，再' + actionLabel + '。Gitrail 不会覆盖或丢弃这些修改。',
    'SUBMODULE_DIRTY', 409, dirtyDetail(entry),
  );
}

function submoduleFailure(root, result) {
  const raw = [result.stdout, result.stderr].filter(Boolean).join('\n');
  const detail = redactText(raw.slice(0, 8000), root) || null;
  if (result.cancelled) return fail('操作已取消。', 'GIT_CANCELLED', 499);
  if (result.timedOut) return fail('子模块操作超时，已停止等待。请检查网络或 Git 进程后重试。', 'SUBMODULE_TIMEOUT', 504, detail);
  if (result.overflow) return fail('Git 输出过多，操作已停止。', 'SUBMODULE_OUTPUT_TOO_LARGE', 500, detail);
  if (/another git process seems to be running|\.lock['"]?:?\s*File exists|File exists[^\n]*(?:\.lock|another git process)|cannot lock ref|Unable to (?:create|write) ['"]?[^'"\n]*\.lock|index\.lock/i.test(raw)) {
    return fail('仓库或子模块正被另一个 Git 进程使用（.lock 文件已存在）。已保留当前现场，请等待操作完成后重试。', 'SUBMODULE_LOCKED', 409, detail);
  }
  if (/Your local changes.*would be overwritten|Please commit your changes or stash them|would be overwritten by checkout|overwritten by merge|cannot overwrite/i.test(raw)) {
    return fail('子模块包含会与目标提交冲突的本地修改，已保留当前现场。请先在子模块内提交、储藏或清理后重试。', 'SUBMODULE_DIRTY', 409, detail);
  }
  if (/could not read from remote repository|does not appear to be a git repository|unable to access|failed to connect|could not resolve host|connection (?:timed out|refused)|authentication failed|could not read username|terminal prompts disabled|HTTP Basic: Access denied|permission denied \(publickey|remote end hung up|early eof|rpc failed|ssl|tls|transport ['"][^'"]+['"] not allowed|repository .* not found|the requested url returned error|failed to clone/i.test(raw)) {
    return fail('无法获取子模块远程仓库（网络、权限或地址错误），已保留当前现场；修复后可以重试。', 'SUBMODULE_NETWORK_FAILED', 502, detail);
  }
  if (/no url found for submodule path|no submodule mapping found|invalid value for ['"]?submodule\./i.test(raw)) {
    return fail('.gitmodules 中的子模块配置无效或不完整，请检查后重试。', 'GITMODULES_INVALID', 409, detail);
  }
  const base = gitErrorFromResult(result);
  return new GitrailError(redactText(base.message, root), {
    status: base.status, code: base.code, detail: redactText(base.detail || '', root) || null,
  });
}

function cleanOutput(root, results) {
  const text = results.map((result) => [result?.stdout, result?.stderr].filter(Boolean).join('\n')).filter(Boolean).join('\n').trim();
  return redactText(text.slice(0, 8000), root).slice(0, 4000);
}

export async function getSubmoduleOverview(repo) {
  const root = await canonicalRoot(repo);
  const state = await collect(root);
  return publicOverview(state);
}

async function checkRepoLocksFor(state, { index = true } = {}) {
  if (index && state.locks.index) throw indexLockedError();
  if (state.locks.head || state.locks.config) throw repoLockedError('仓库');
}

function ensureBoolean(value, name) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw fail(name + ' 必须是布尔值。', 'INVALID_ARGUMENT');
  return value;
}

export function initSubmodules(repo, options = {}) {
  return withSubmoduleLock(repo, async () => {
    const root = await canonicalRoot(repo);
    const state = await collect(root);
    const selected = selectEntries(state, options.paths, 'init');
    await checkRepoLocksFor(state, { index: false });
    const paths = selected.map((entry) => entry.path);
    const result = await runGit(root, [...SAFE_SUBMODULE_ARGS, 'submodule', 'init', '--', ...paths], {
      timeout: 60000, maxBuffer: 16 * 1024 * 1024,
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    if (!result.ok) throw submoduleFailure(root, result);
    const after = await collect(root);
    for (const rel of paths) {
      const entry = after.byPath.get(rel);
      if (!entry || !entry.registered) {
        throw fail('初始化命令已结束，但子模块 ' + rel + ' 仍未写入地址配置，请检查 .gitmodules 后重试。', 'SUBMODULE_INIT_INCOMPLETE', 409);
      }
    }
    return { action: 'init', paths, output: cleanOutput(root, [result]), overview: publicOverview(after) };
  });
}

export function updateSubmodules(repo, options = {}) {
  return withSubmoduleLock(repo, async () => {
    const root = await canonicalRoot(repo);
    const recursive = ensureBoolean(options.recursive, 'recursive');
    const state = await collect(root);
    const selected = selectEntries(state, options.paths, 'update');
    const operation = await getOperationState(root);
    if (operation) {
      throw fail('当前有未完成的' + String(operation.label || '操作').replace('进行中', '') + '，请先继续或中止它，再更新子模块。', 'OPERATION_IN_PROGRESS', 409);
    }
    await checkRepoLocksFor(state, { index: true });
    for (const entry of selected) {
      if (!entry.registered) {
        throw fail('子模块 ' + entry.path + ' 尚未初始化（.git/config 中没有地址配置），请先执行“初始化”，再执行更新。', 'SUBMODULE_NOT_INITIALIZED', 409);
      }
      if (entry.submoduleLocked) throw repoLockedError('子模块 ' + entry.path + ' ');
      if (entry.dirty.dirty || entry.dirty.unknown) throw dirtyError(entry, '更新');
    }
    const paths = selected.map((entry) => entry.path);
    const args = [...UPDATE_ARGS, 'submodule', 'update', '--checkout', ...(recursive ? ['--recursive'] : []), '--', ...paths];
    const result = await runGit(root, args, {
      timeout: 180000, maxBuffer: 16 * 1024 * 1024,
      env: {
        GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
        GIT_ALLOW_PROTOCOL: ALLOWED_PROTOCOL_ENV,
      },
    });
    if (!result.ok) throw submoduleFailure(root, result);
    const after = await collect(root);
    for (const rel of paths) {
      const entry = after.byPath.get(rel);
      if (!entry || !entry.checkedOut || entry.checkedOutSha !== entry.indexSha) {
        throw fail('子模块 ' + rel + ' 的更新命令已结束，但检出的提交仍与 gitlink 记录不一致，已保留现场，请检查后重试。', 'SUBMODULE_UPDATE_INCOMPLETE', 409);
      }
    }
    return {
      action: 'update', paths, recursive, output: cleanOutput(root, [result]),
      overview: publicOverview(after),
    };
  });
}

export function syncSubmodules(repo, options = {}) {
  return withSubmoduleLock(repo, async () => {
    const root = await canonicalRoot(repo);
    const state = await collect(root);
    const selected = selectEntries(state, options.paths, 'sync');
    await checkRepoLocksFor(state, { index: false });
    for (const entry of selected) {
      if (!entry.registered) {
        throw fail('子模块 ' + entry.path + ' 尚未初始化（.git/config 中没有地址配置），请先执行“初始化”再同步地址。', 'SUBMODULE_NOT_INITIALIZED', 409);
      }
      if (entry.submoduleLocked) throw repoLockedError('子模块 ' + entry.path + ' ');
    }
    const paths = selected.map((entry) => entry.path);
    const result = await runGit(root, [...SAFE_SUBMODULE_ARGS, 'submodule', 'sync', '--', ...paths], {
      timeout: 60000, maxBuffer: 16 * 1024 * 1024,
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    if (!result.ok) throw submoduleFailure(root, result);
    const after = await collect(root);
    return { action: 'sync', paths, output: cleanOutput(root, [result]), overview: publicOverview(after) };
  });
}

export function removeSubmodule(repo, options = {}) {
  return withSubmoduleLock(repo, async () => {
    const root = await canonicalRoot(repo);
    if (options.force !== undefined && typeof options.force !== 'boolean') throw fail('force 必须是布尔值。', 'INVALID_ARGUMENT');
    const force = options.force === true;
    if (options.submodulePath === undefined || options.submodulePath === null || options.submodulePath === '') {
      throw fail('请指定要移除的子模块路径。', 'INVALID_SUBMODULE_PATH');
    }
    const rel = validateSubmodulePath(root, options.submodulePath);
    const state = await collect(root);
    const entry = state.byPath.get(rel);
    if (!entry || (!entry.gitlinkInIndex && !entry.gitlinkInHead)) {
      throw fail('指定的路径不是当前仓库中的 gitlink 子模块。', 'SUBMODULE_NOT_FOUND', 404);
    }
    if (entry.state === 'conflict') throw fail('子模块 ' + rel + ' 存在未解决的冲突，请先解决冲突后再移除。', 'SUBMODULE_CONFLICT', 409);
    if (!entry.gitlinkInIndex) {
      throw fail(entry.gitlinkInHead ? '子模块 ' + rel + ' 的 gitlink 已从暂存区移除，无需重复移除。' : '该 .gitmodules 配置没有对应的 gitlink，无法移除。', 'SUBMODULE_NOT_IN_INDEX', 409);
    }
    const operation = await getOperationState(root);
    if (operation) {
      throw fail('当前有未完成的' + String(operation.label || '操作').replace('进行中', '') + '，请先继续或中止它，再移除子模块。', 'OPERATION_IN_PROGRESS', 409);
    }
    await checkRepoLocksFor(state, { index: true });
    if (entry.submoduleLocked) throw repoLockedError('子模块 ' + rel + ' ');
    if (entry.dirty.dirty || entry.dirty.unknown) {
      if (!force) throw dirtyError(entry, '移除');
    }
    // Remember valid module directories before deinit clears the worktree.
    const cleanup = new Set();
    if (entry.submoduleGitDir && pathInside(entry.submoduleGitDir, state.modulesRoot)) cleanup.add(path.resolve(entry.submoduleGitDir));
    for (const name of [entry.configName, rel]) {
      const candidate = safeModuleDir(state.modulesRoot, name);
      if (candidate && pathInside(candidate, state.modulesRoot)) cleanup.add(candidate);
    }
    const results = [];
    if (entry.registered || entry.checkedOut) {
      const deinit = await runGit(root, [...SAFE_SUBMODULE_ARGS, 'submodule', 'deinit', '-f', '--', rel], {
        timeout: 60000, maxBuffer: 16 * 1024 * 1024,
        env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      });
      if (!deinit.ok) throw submoduleFailure(root, deinit);
      results.push(deinit);
    }
    const removed = await runGit(root, [...SAFE_SUBMODULE_ARGS, 'rm', '-f', '--', rel], {
      timeout: 60000, maxBuffer: 16 * 1024 * 1024,
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    if (!removed.ok) throw submoduleFailure(root, removed);
    results.push(removed);
    const warnings = [];
    let removedGitDir = false;
    for (const candidate of cleanup) {
      if (!pathInside(candidate, state.modulesRoot)) continue;
      try {
        if (await pathExists(candidate)) {
          await fs.rm(candidate, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
          removedGitDir = true;
        }
        // Clear empty intermediate directories under .git/modules, never above it.
        let parent = path.dirname(candidate);
        while (pathInside(parent, state.modulesRoot)) {
          try { await fs.rmdir(parent); } catch { break; }
          parent = path.dirname(parent);
        }
      } catch {
        warnings.push('子模块已从仓库移除，但清理其 .git/modules 元数据目录失败，可稍后手动检查。');
      }
    }
    const after = await collect(root);
    return {
      action: 'remove', paths: [rel], force, removedGitDir, warnings,
      output: cleanOutput(root, results), overview: publicOverview(after),
    };
  });
}

/** Register the submodule REST endpoints, following the patch-ops/recovery helper contract. */
export function registerSubmoduleRoutes(app, helpers = {}) {
  const { wrap, rootOf, mutate } = helpers;
  if (!app || typeof app.get !== 'function' || typeof app.post !== 'function' || typeof wrap !== 'function' || typeof rootOf !== 'function' || typeof mutate !== 'function') {
    throw new Error('registerSubmoduleRoutes needs app, wrap, rootOf and mutate');
  }
  app.get('/api/submodules', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await getSubmoduleOverview(root));
  }));
  app.post('/api/submodules/init', wrap(async (req, res) => {
    const result = await mutate(req, (root) => initSubmodules(root, { paths: req.body?.paths }));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/submodules/update', wrap(async (req, res) => {
    const result = await mutate(req, (root) => updateSubmodules(root, { paths: req.body?.paths, recursive: req.body?.recursive }));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/submodules/sync', wrap(async (req, res) => {
    const result = await mutate(req, (root) => syncSubmodules(root, { paths: req.body?.paths }));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/submodules/remove', wrap(async (req, res) => {
    const result = await mutate(req, (root) => removeSubmodule(root, { submodulePath: req.body?.submodulePath, force: req.body?.force }));
    res.json({ ok: true, ...result });
  }));
}
