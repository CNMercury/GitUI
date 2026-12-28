import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitrailError, getGitCommonDir, getStatus, resolveCommit, runGit, validateBranchName } from './git.mjs';
import { sanitizeErrorText } from './security.mjs';

/**
 * Worktree management service (A1).
 *
 * Everything here talks to Git through runGit (argument arrays, hooks and
 * fsmonitor disabled, attribute source pinned to the empty tree). The service
 * never touches the current window's HEAD, index or working files:
 *   - list: read-only; status runs with GIT_OPTIONAL_LOCKS=0 so no index lock
 *   - create: git worktree add writes only the new directory + admin files
 *   - remove: refuses the main worktree, the current worktree and missing dirs
 *   - prune: only drops admin entries for missing, unlocked worktrees
 *
 * Error text never embeds absolute paths, tokens or stack traces: messages are
 * fixed Chinese strings and raw Git output is path-redacted before becoming
 * the optional "detail" field.
 */

export const WORKTREE_PATH_MAX_LENGTH = 1024;
const ZERO_HASH = /^0+$/;
const DEFAULT_GIT_TIMEOUT = 60000;
const CREATE_GIT_TIMEOUT = 120000;
const MUTATION_LOCKS = new Map();

function wtError(message, code, status = 400, detail = null) {
  return new GitrailError(message, { status, code, detail: detail || null });
}

/** Redact absolute paths (Windows, UNC and POSIX) from Git output before returning it. */
export function redactWorktreeDetail(value) {
  let text = String(value ?? '');
  // Quoted absolute paths may legitimately contain spaces, so remove them first.
  text = text.replace(/(['"])((?:[A-Za-z]:[\\/]|\\\\|\/)[^'"]*)\1/g, '$1<路径>$1');
  text = text.replace(/[A-Za-z]:[\\/][^\s'"`<>|]*/g, '<路径>');
  text = text.replace(/\\\\[^\s'"`<>|]+/g, '<路径>');
  text = text.replace(/(^|[\s'"`(=:,])\/(?:[^\s'"`<>|]+\/)*[^\s'"`<>|]+/g, '$1<路径>');
  return sanitizeErrorText(text, { maxLength: 1000 });
}

function describeFailure(result) {
  const raw = [result?.stdout, result?.stderr].filter(Boolean).join('\n').trim();
  return redactWorktreeDetail(raw) || null;
}

// ---------------------------------------------------------------------------
// Porcelain parsing
// ---------------------------------------------------------------------------

function newEntry(worktreePath) {
  return {
    path: worktreePath,
    head: '',
    branch: null,
    detached: false,
    bare: false,
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
  };
}

function applyPorcelainToken(entry, token) {
  if (token.startsWith('HEAD ')) { entry.head = token.slice(5).trim(); return; }
  if (token.startsWith('branch ')) { entry.branch = token.slice(7).trim(); return; }
  if (token === 'detached') { entry.detached = true; return; }
  if (token === 'bare') { entry.bare = true; return; }
  if (token === 'locked' || token.startsWith('locked ')) {
    entry.locked = true;
    entry.lockReason = token.length > 7 ? token.slice(7) : null;
    return;
  }
  if (token === 'prunable' || token.startsWith('prunable ')) {
    entry.prunable = true;
    entry.prunableReason = token.length > 9 ? token.slice(9) : null;
  }
}

/** Parse `git worktree list --porcelain` (line separated, blank line between entries). */
export function parseWorktreePorcelain(stdout) {
  const entries = [];
  let current = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) {
      if (current) { entries.push(current); current = null; }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = newEntry(line.slice(9));
      continue;
    }
    if (current) applyPorcelainToken(current, line);
  }
  if (current) entries.push(current);
  return entries;
}

/** Parse `git worktree list --porcelain -z` (NUL terminated fields, supports newlines in paths). */
export function parseWorktreePorcelainZ(stdout) {
  const entries = [];
  let current = null;
  for (const token of String(stdout || '').split('\0')) {
    if (!token) {
      if (current) { entries.push(current); current = null; }
      continue;
    }
    if (token.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = newEntry(token.slice(9));
      continue;
    }
    if (current) applyPorcelainToken(current, token);
  }
  if (current) entries.push(current);
  return entries;
}

async function readWorktreeEntries(repo) {
  const raw = await runGit(repo, ['worktree', 'list', '--porcelain', '-z']);
  let entries;
  if (raw.ok) {
    entries = parseWorktreePorcelainZ(raw.stdout);
  } else {
    // Git before 2.36 has no -z for worktree list; fall back to line format.
    const legacy = await runGit(repo, ['worktree', 'list', '--porcelain']);
    if (!legacy.ok) {
      throw wtError('无法读取工作树列表，请确认这是一个可用的 Git 仓库。', 'WORKTREE_LIST_FAILED', 400, describeFailure(legacy));
    }
    entries = parseWorktreePorcelain(legacy.stdout);
  }
  return entries.map((entry, index) => ({ ...entry, isMain: index === 0 }));
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function pathKey(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function pathKeysOf(value) {
  const keys = new Set();
  try { keys.add(pathKey(value)); } catch { return keys; }
  try { keys.add(pathKey(await fs.realpath(value))); } catch { /* missing path: keep lexical key */ }
  return keys;
}

function setsIntersect(left, right) {
  for (const value of left) if (right.has(value)) return true;
  return false;
}

function isInsidePath(parentKey, childKey) {
  if (parentKey === childKey) return true;
  const prefix = parentKey.endsWith(path.sep) ? parentKey : parentKey + path.sep;
  return childKey.startsWith(prefix);
}

async function realpathNearest(target) {
  let current = path.resolve(target);
  const missing = [];
  for (let depth = 0; depth < 512; depth += 1) {
    try {
      const real = await fs.realpath(current);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      missing.push(path.basename(current));
      current = parent;
    }
  }
  return path.resolve(target);
}

async function pathExists(target) {
  try { await fs.lstat(target); return true; }
  catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

async function safeDirectoryExists(target) {
  try { const info = await fs.stat(target); return info.isDirectory(); }
  catch { return false; }
}

/**
 * Validate and normalize a worktree path supplied by the browser.
 * Absolute paths only (drive / UNC on Windows, "/" on POSIX); "~" expands to the
 * home directory. Rejects NUL/control characters, over-long input and roots.
 */
export function normalizeWorktreePathInput(input, { allowHome = true } = {}) {
  if (typeof input !== 'string') throw wtError('目标路径无效，请输入绝对路径。', 'INVALID_WORKTREE_PATH');
  let value = input.trim();
  if (!value) throw wtError('请输入目标路径。', 'INVALID_WORKTREE_PATH');
  if (value.length > WORKTREE_PATH_MAX_LENGTH) throw wtError('目标路径过长，请选择更短的路径。', 'INVALID_WORKTREE_PATH');
  if (/[\u0000-\u001f\u007f]/.test(value)) throw wtError('目标路径包含无效字符。', 'INVALID_WORKTREE_PATH');
  if (allowHome) {
    if (value === '~') value = os.homedir();
    else if (value.startsWith('~/') || value.startsWith('~\\')) value = path.join(os.homedir(), value.slice(2));
    else if (value.startsWith('~')) throw wtError('不支持 ~用户名 形式，请使用完整绝对路径。', 'INVALID_WORKTREE_PATH');
  }
  const absolute = process.platform === 'win32'
    ? (/^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value))
    : value.startsWith('/');
  if (!absolute) throw wtError('请输入绝对路径，例如 D:\\projects\\feature 或 ~/projects/feature。', 'INVALID_WORKTREE_PATH');
  const resolved = path.resolve(value);
  const parsed = path.parse(resolved);
  if (parsed.root === resolved || !parsed.base) throw wtError('目标路径不能是磁盘根目录。', 'INVALID_WORKTREE_PATH');
  if (process.platform === 'win32' && /[. ]$/.test(parsed.base)) {
    throw wtError('Windows 路径的文件夹名称不能以点或空格结尾。', 'INVALID_WORKTREE_PATH');
  }
  return resolved;
}

async function validateWorktreeTarget(repo, rawPath, entries) {
  const target = normalizeWorktreePathInput(rawPath);
  let exists;
  try { exists = await pathExists(target); }
  catch { throw wtError('无法访问目标路径，请检查路径与权限。', 'WORKTREE_PATH_INVALID'); }
  if (exists) throw wtError('目标路径已存在，请选择一个尚不存在的文件夹。', 'WORKTREE_PATH_EXISTS', 409);
  let targetCanonical;
  try { targetCanonical = await realpathNearest(target); }
  catch { throw wtError('无法解析目标路径，请检查路径与权限。', 'WORKTREE_PATH_INVALID'); }
  const targetKey = pathKey(targetCanonical);
  const roots = [repo, ...entries.map((entry) => entry.path)].filter(Boolean);
  for (const root of roots) {
    let rootCanonical;
    try { rootCanonical = await fs.realpath(root); } catch { rootCanonical = path.resolve(root); }
    if (isInsidePath(pathKey(rootCanonical), targetKey)) {
      throw wtError('新工作树不能放在现有仓库或工作树内部，请选择它们外部的路径。', 'WORKTREE_PATH_INSIDE_REPO', 409);
    }
  }
  return target;
}

// ---------------------------------------------------------------------------
// Status helpers
// ---------------------------------------------------------------------------

function summarizeFiles(files) {
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: files.length };
  for (const file of files) {
    if (file.staged) counts.staged += 1;
    if (file.unstaged) counts.unstaged += 1;
    if (file.untracked) counts.untracked += 1;
    if (file.conflicted) counts.conflicted += 1;
  }
  return counts;
}

async function readWorktreeStatus(worktreePath) {
  try {
    const status = await getStatus(worktreePath);
    const counts = summarizeFiles(status.files);
    return { dirty: counts.changed > 0, counts };
  } catch {
    return null;
  }
}

function baseNameOf(value) {
  const trimmed = String(value || '').replace(/[\\/]+$/, '');
  return path.basename(trimmed) || String(value || '');
}

function publicBranch(branchRef) {
  if (!branchRef) return null;
  return branchRef.startsWith('refs/heads/') ? branchRef.slice('refs/heads/'.length) : branchRef;
}

async function decorateWorktree(entry, repoKeys) {
  const head = entry.head && !ZERO_HASH.test(entry.head) ? entry.head : null;
  const exists = await safeDirectoryExists(entry.path);
  const keys = await pathKeysOf(entry.path);
  const isCurrent = setsIntersect(keys, repoKeys);
  const status = exists && !entry.bare && !entry.prunable ? await readWorktreeStatus(entry.path) : null;
  return {
    path: entry.path,
    name: baseNameOf(entry.path),
    head,
    short: head ? head.slice(0, 7) : null,
    branch: publicBranch(entry.branch),
    detached: Boolean(entry.detached),
    bare: Boolean(entry.bare),
    isMain: Boolean(entry.isMain),
    isCurrent,
    locked: Boolean(entry.locked),
    lockReason: entry.lockReason || null,
    prunable: Boolean(entry.prunable),
    prunableReason: entry.prunableReason || null,
    exists,
    dirty: status ? status.dirty : null,
    counts: status ? status.counts : null,
    statusError: Boolean(exists && !entry.bare && !entry.prunable && !status),
  };
}

function isPrunableEntry(worktree) {
  if (worktree.isMain || worktree.locked) return false;
  if (worktree.prunable) return true;
  return !worktree.exists && !worktree.bare;
}

async function serializeMutation(repo, task) {
  let key;
  try { key = pathKey(await getGitCommonDir(repo)); }
  catch { key = pathKey(repo); }
  const previous = MUTATION_LOCKS.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const stored = run.catch(() => {});
  MUTATION_LOCKS.set(key, stored);
  run.finally(() => { if (MUTATION_LOCKS.get(key) === stored) MUTATION_LOCKS.delete(key); }).catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Public service API
// ---------------------------------------------------------------------------

export async function listWorktrees(repo) {
  const entries = await readWorktreeEntries(repo);
  const repoKeys = await pathKeysOf(repo);
  const worktrees = [];
  for (const entry of entries) worktrees.push(await decorateWorktree(entry, repoKeys));
  return {
    worktrees,
    prunableCount: worktrees.filter(isPrunableEntry).length,
    mainPath: worktrees.find((worktree) => worktree.isMain)?.path ?? null,
    currentPath: worktrees.find((worktree) => worktree.isCurrent)?.path ?? repo,
  };
}

function createFailure(result) {
  const raw = [result?.stderr, result?.stdout].filter(Boolean).join('\n');
  const detail = describeFailure(result);
  if (/missing but already registered|is a missing but already registered/i.test(raw)) {
    return wtError('该目标路径已有失效的工作树记录，请先点击“清理失效记录”后重试。', 'WORKTREE_PRUNE_REQUIRED', 409, detail);
  }
  if (/already used by worktree|already checked out/i.test(raw)) {
    return wtError('该分支已在其他工作树中检出，请选择其他分支或新建分支。', 'WORKTREE_BRANCH_IN_USE', 409, detail);
  }
  if (/already exists/i.test(raw)) {
    return wtError('目标路径或同名引用已存在，请刷新列表后重试。', 'WORKTREE_CREATE_CONFLICT', 409, detail);
  }
  if (/not a valid|invalid reference|check-ref-format/i.test(raw)) {
    return wtError('分支名称不合法，请换一个名称后重试。', 'INVALID_BRANCH_NAME', 400, detail);
  }
  if (/not a valid object name|could not resolve|not a commit|unknown revision|ambiguous argument/i.test(raw)) {
    return wtError('找不到起点分支对应的提交，请刷新列表后重试。', 'START_POINT_NOT_FOUND', 404, detail);
  }
  if (/Permission denied|Access is denied|unable to create|could not create|Invalid argument|No such file|too long|filename or extension is too long/i.test(raw)) {
    return wtError('无法在目标位置创建工作树，请检查路径是否有效以及是否有写入权限。', 'WORKTREE_PATH_UNWRITABLE', 403, detail);
  }
  return wtError('创建工作树失败，请检查分支、起点与目标路径后重试。', 'WORKTREE_CREATE_FAILED', 400, detail);
}

async function createWorktreeUnlocked(repo, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw wtError('请求内容无效。', 'INVALID_WORKTREE_INPUT');
  }
  const mode = input.mode === 'new' ? 'new' : input.mode === 'existing' ? 'existing' : null;
  if (!mode) throw wtError('请选择创建方式：新建分支或使用已有本地分支。', 'INVALID_WORKTREE_MODE');
  if (typeof input.branch !== 'string') throw wtError('请输入分支名称。', 'INVALID_BRANCH_NAME');
  const branch = input.branch.trim();
  await validateBranchName(repo, branch);
  const entries = await readWorktreeEntries(repo);
  const target = await validateWorktreeTarget(repo, input.target, entries);
  let args;
  if (mode === 'new') {
    const branchExists = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch]);
    if (branchExists.ok) {
      throw wtError('本地已存在同名分支：' + branch + '。请改用“已有本地分支”，或换一个新名称。', 'BRANCH_EXISTS', 409);
    }
    const rawStart = input.startPoint == null || input.startPoint === '' ? 'HEAD' : input.startPoint;
    if (typeof rawStart !== 'string') throw wtError('无效的起点分支。', 'INVALID_START_POINT');
    const startPoint = rawStart.trim() || 'HEAD';
    let startHash;
    if (startPoint === 'HEAD' || startPoint === '@') {
      const headCheck = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      if (!headCheck.ok) throw wtError('仓库还没有提交，请先创建第一个版本，再创建工作树。', 'EMPTY_REPOSITORY', 409);
      startHash = await resolveCommit(repo, 'HEAD');
    } else {
      await validateBranchName(repo, startPoint);
      const refExists = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + startPoint]);
      if (!refExists.ok) throw wtError('找不到起点分支：' + startPoint + '。请刷新列表后重试。', 'START_POINT_NOT_FOUND', 404);
      startHash = await resolveCommit(repo, 'refs/heads/' + startPoint);
    }
    args = ['worktree', 'add', '-b', branch, '--', target, startHash];
  } else {
    const refExists = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch]);
    if (!refExists.ok) throw wtError('找不到本地分支：' + branch + '。请刷新分支列表后重试。', 'BRANCH_NOT_FOUND', 404);
    const inUse = entries.find((entry) => entry.branch === 'refs/heads/' + branch);
    if (inUse) {
      const missing = inUse.prunable || !(await safeDirectoryExists(inUse.path));
      throw wtError(
        missing
          ? '该分支登记在一个目录已缺失的工作树中，请先清理失效记录后再试。'
          : '该分支已在其他工作树中检出，请选择其他分支或新建分支。',
        'WORKTREE_BRANCH_IN_USE', 409,
      );
    }
    // Pass the short branch name (never refs/heads/...) so Git attaches HEAD to
    // the branch and enforces its single-worktree checkout rule.
    args = ['worktree', 'add', '--', target, branch];
  }
  const result = await runGit(repo, args, { timeout: CREATE_GIT_TIMEOUT });
  if (!result.ok) throw createFailure(result);
  const after = await listWorktrees(repo);
  const targetKeys = await pathKeysOf(target);
  const worktree = after.worktrees.find((item) => setsIntersect(targetKeys, new Set([pathKey(item.path)]))) ?? null;
  return { worktree, branch, mode, currentPath: repo };
}

export async function createWorktree(repo, input) {
  return serializeMutation(repo, () => createWorktreeUnlocked(repo, input));
}

function removeFailure(result) {
  const raw = [result?.stderr, result?.stdout].filter(Boolean).join('\n');
  const detail = describeFailure(result);
  if (/cannot remove a locked working tree|locked working tree|lock reason/i.test(raw)) {
    return wtError('该工作树已锁定，需要更强的强制确认才能移除。', 'WORKTREE_LOCKED', 409, detail);
  }
  if (/contains modified or untracked files|use --force|contains untracked/i.test(raw)) {
    return wtError('该工作树有未提交的更改，需要明确确认后才能移除。', 'WORKTREE_DIRTY', 409, detail);
  }
  if (/not a working tree|not a valid|does not exist|No such file|is not a directory/i.test(raw)) {
    return wtError('该工作树已不存在，可能已被其他程序移除，请刷新列表。', 'WORKTREE_NOT_FOUND', 404, detail);
  }
  if (/Permission denied|Access is denied|being used by another process|resource busy|EBUSY/i.test(raw)) {
    return wtError('无法移除该工作树，可能仍有程序占用其中的文件。请关闭占用后重试。', 'WORKTREE_REMOVE_BLOCKED', 409, detail);
  }
  return wtError('移除工作树失败，请确认该工作树没有被其他程序占用。', 'WORKTREE_REMOVE_FAILED', 400, detail);
}

async function removeWorktreeUnlocked(repo, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw wtError('请求内容无效。', 'INVALID_WORKTREE_INPUT');
  }
  const force = input.force === true;
  const target = normalizeWorktreePathInput(input.worktree, { allowHome: false });
  const entries = await readWorktreeEntries(repo);
  const targetKeys = await pathKeysOf(target);
  let entry = null;
  for (const candidate of entries) {
    if (setsIntersect(targetKeys, await pathKeysOf(candidate.path))) { entry = candidate; break; }
  }
  if (!entry) throw wtError('找不到该工作树记录，可能已被移除，请刷新列表。', 'WORKTREE_NOT_FOUND', 404);
  if (entry.isMain) throw wtError('主工作区不能移除。', 'WORKTREE_MAIN', 409);
  const repoKeys = await pathKeysOf(repo);
  if (setsIntersect(await pathKeysOf(entry.path), repoKeys)) {
    throw wtError('不能移除当前窗口正在使用的工作树，请先切换到其他仓库。', 'WORKTREE_CURRENT', 409);
  }
  const exists = await safeDirectoryExists(entry.path);
  if (!exists) {
    throw wtError('该工作树的目录已缺失，不能直接移除；请使用“清理失效记录”清理元数据。', 'WORKTREE_MISSING', 409);
  }
  if (entry.bare) throw wtError('裸仓库记录不能作为工作树移除。', 'WORKTREE_BARE', 409);
  const status = await readWorktreeStatus(entry.path);
  const dirty = status ? status.dirty : null;
  if (!force) {
    if (entry.locked) throw wtError('该工作树已锁定，移除前需要明确确认。', 'WORKTREE_LOCKED', 409);
    if (!status) throw wtError('无法确认该工作树是否干净，移除前需要明确确认。', 'WORKTREE_STATUS_UNKNOWN', 409);
    if (dirty) throw wtError('该工作树有未提交的更改，移除前需要明确确认。', 'WORKTREE_DIRTY', 409);
  }
  const args = ['worktree', 'remove'];
  // Git needs --force twice to remove a locked worktree even when the lock was confirmed.
  if (entry.locked && force) args.push('-f', '-f');
  else if (force) args.push('-f');
  args.push('--', entry.path);
  const result = await runGit(repo, args, { timeout: DEFAULT_GIT_TIMEOUT });
  if (!result.ok) throw removeFailure(result);
  return {
    removed: {
      path: entry.path,
      name: baseNameOf(entry.path),
      branch: publicBranch(entry.branch),
      head: entry.head && !ZERO_HASH.test(entry.head) ? entry.head : null,
      short: entry.head && !ZERO_HASH.test(entry.head) ? entry.head.slice(0, 7) : null,
      wasDirty: status ? Boolean(status.dirty) : null,
      wasLocked: Boolean(entry.locked),
    },
  };
}

export async function removeWorktree(repo, input) {
  return serializeMutation(repo, () => removeWorktreeUnlocked(repo, input));
}

function prunedSummary(entry) {
  const head = entry.head && !ZERO_HASH.test(entry.head) ? entry.head : null;
  return {
    path: entry.path,
    name: baseNameOf(entry.path),
    branch: publicBranch(entry.branch),
    head,
    short: head ? head.slice(0, 7) : null,
  };
}

async function pruneWorktreesUnlocked(repo) {
  const entries = await readWorktreeEntries(repo);
  const candidates = [];
  for (const entry of entries) {
    if (entry.isMain || entry.bare || entry.locked) continue;
    const exists = await safeDirectoryExists(entry.path);
    if (entry.prunable || !exists) candidates.push(entry);
  }
  if (candidates.length === 0) return { pruned: [], remaining: entries.length };
  const result = await runGit(repo, ['worktree', 'prune', '--expire', 'now'], { timeout: DEFAULT_GIT_TIMEOUT });
  if (!result.ok) throw wtError('清理失效工作树记录失败，请稍后重试。', 'WORKTREE_PRUNE_FAILED', 400, describeFailure(result));
  const after = await readWorktreeEntries(repo);
  const remainingKeys = new Set();
  for (const entry of after) {
    try { remainingKeys.add(pathKey(entry.path)); } catch { /* ignore odd paths */ }
  }
  const pruned = candidates.filter((entry) => {
    try { return !remainingKeys.has(pathKey(entry.path)); } catch { return false; }
  });
  return { pruned: pruned.map(prunedSummary), remaining: after.length };
}

export async function pruneWorktrees(repo) {
  return serializeMutation(repo, () => pruneWorktreesUnlocked(repo));
}

// ---------------------------------------------------------------------------
// Express wiring
// ---------------------------------------------------------------------------

/**
 * Register worktree routes. index.mjs only calls
 *   registerWorktreeRoutes(app, { wrap, rootOf, mutate })
 * after the session-token middleware and express.json(), exactly like the
 * recovery and patch route modules. Every write goes through mutate (per-repo
 * lock) and the service-level common-dir lock.
 */
export function registerWorktreeRoutes(app, helpers) {
  const { wrap, rootOf, mutate } = helpers || {};
  if (!app || typeof app.get !== 'function' || typeof wrap !== 'function' || typeof rootOf !== 'function' || typeof mutate !== 'function') {
    throw new Error('registerWorktreeRoutes needs app, wrap, rootOf and mutate');
  }
  app.get('/api/worktrees', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await listWorktrees(root));
  }));
  app.post('/api/worktrees/create', wrap(async (req, res) => {
    const result = await mutate(req, (root) => createWorktree(root, req.body ?? {}));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/worktrees/remove', wrap(async (req, res) => {
    const result = await mutate(req, (root) => removeWorktree(root, {
      worktree: req.body?.worktree,
      force: req.body?.force === true,
    }));
    res.json({ ok: true, ...result });
  }));
  app.post('/api/worktrees/prune', wrap(async (req, res) => {
    const result = await mutate(req, (root) => pruneWorktrees(root));
    res.json({ ok: true, ...result });
  }));
}
