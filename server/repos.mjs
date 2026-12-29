import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_ROOT } from './paths.mjs';
import { GitrailError, expandUserPath, findRepoRoot, gitErrorFromResult, runGit } from './git.mjs';
import { hasEmbeddedUrlCredentials } from './security.mjs';

// Keep this in sync with src/lib/preferences.ts isValidInitialBranch and Git's check-ref-format rules.
export function isValidInitialBranchName(value) {
  if (typeof value !== 'string') return false;
  const branch = value.trim();
  if (!branch || branch.length > 120 || branch === 'HEAD') return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) return false;
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false;
  if (branch.includes('..') || branch.includes('//')) return false;
  return branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

export async function initRepository(inputPath, options = {}) {
  const target = expandUserPath(inputPath);
  if (!target) throw new GitrailError('请输入新仓库的目录路径。', { code: 'PATH_REQUIRED' });
  const branch = typeof options.initialBranch === 'string' && options.initialBranch.trim() ? options.initialBranch.trim() : 'main';
  if (!isValidInitialBranchName(branch)) throw new GitrailError('初始分支名称不合法。', { code: 'INVALID_BRANCH_NAME' });
  let exists = false;
  let empty = true;
  try {
    const stat = await fs.stat(target);
    exists = true;
    if (!stat.isDirectory()) throw new GitrailError('目标路径已经被文件占用。', { code: 'PATH_IS_FILE' });
  } catch (error) {
    if (error instanceof GitrailError) throw error;
    if (!error || error.code !== 'ENOENT') throw error;
  }
  if (exists) {
    // 目标已经是 Git 仓库时直接打开即可，不要重复初始化。
    try {
      await fs.stat(path.join(target, '.git'));
      throw new GitrailError('这个目录已经是一个 Git 仓库，请直接打开它，无需重新初始化。', { code: 'ALREADY_GIT_REPOSITORY' });
    } catch (error) {
      if (error instanceof GitrailError) throw error;
      if (!error || error.code !== 'ENOENT') throw error;
    }
    const entries = await fs.readdir(target);
    empty = entries.length === 0;
  } else {
    await fs.mkdir(target, { recursive: true });
  }
  const r = await runGit(APP_ROOT, ['init', '-b', branch, target], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  const root = await findRepoRoot(target);
  // 新建或原本为空的目录才附带 README 起点；已有项目文件时保持原样，绝不覆盖。
  if (empty) {
    const readme = path.join(root, 'README.md');
    try { await fs.writeFile(readme, '# ' + path.basename(root) + '\n\n由 Gitrail 创建的新仓库。\n', { encoding: 'utf8', flag: 'wx' }); } catch {}
  }
  return { root };
}

/**
 * Validate a clone request without touching the filesystem. Used by the HTTP
 * layer to reject bad requests immediately, before an async clone task starts.
 */
export async function validateCloneRequest(url, targetInput) {
  const remote = typeof url === 'string' ? url.trim() : '';
  if (!remote || remote.startsWith('-')) throw new GitrailError('请输入有效的远程仓库地址。', { code: 'INVALID_REMOTE_URL' });
  if (remote.length > 4096) throw new GitrailError('远程仓库地址过长（最多 4096 个字符）。', { code: 'INVALID_REMOTE_URL' });
  if (hasEmbeddedUrlCredentials(remote)) throw new GitrailError('远程仓库地址不能包含内嵌的用户名、密码或令牌等凭据；请使用本机 Git 凭据。', { code: 'INVALID_REMOTE_URL' });
  const target = expandUserPath(targetInput);
  if (!target) throw new GitrailError('请输入克隆到本地的目录路径。', { code: 'PATH_REQUIRED' });
  let existed = false;
  try {
    const stat = await fs.stat(target);
    existed = true;
    if (!stat.isDirectory()) throw new GitrailError('克隆目标路径已经被一个文件占用，请换一个新路径。', { code: 'PATH_IS_FILE' });
    const entries = await fs.readdir(target);
    if (entries.length > 0) throw new GitrailError('克隆目标目录不为空，请换一个新路径。', { code: 'DIRECTORY_NOT_EMPTY' });
  } catch (error) {
    if (error instanceof GitrailError) throw error;
    if (!error || error.code !== 'ENOENT') throw error;
  }
  return { remote, target, existed };
}

async function missingAncestors(dir) {
  const missing = [];
  let current = path.resolve(dir);
  while (true) {
    try { await fs.stat(current); break; } catch (error) { if (!error || error.code !== 'ENOENT') break; }
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return missing;
}

async function removeEmptyAncestors(createdParents) {
  for (const dir of createdParents) {
    try { await fs.rmdir(dir); } catch { /* not empty or already gone */ }
  }
}

/**
 * Clone into a private sibling staging directory. The public target is never
 * written until the clone is complete, so a cancelled/failed clone cannot
 * delete files that appeared in the target after validation (and two clones
 * racing for one path cannot remove each other's output).
 */
async function cleanupCloneStaging(staging, createdParents = []) {
  if (!staging) { await removeEmptyAncestors(createdParents); return null; }
  try {
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    await removeEmptyAncestors(createdParents);
    return null;
  } catch (error) {
    console.warn('[gitrail] 无法完全清理克隆临时目录：' + staging, error?.message || error);
    return staging;
  }
}

async function publishStagedClone(staging, target, existed) {
  if (existed) {
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) throw new GitrailError('克隆期间目标路径已被占用，已保留已有内容。', { code: 'DIRECTORY_NOT_EMPTY' });
    const entries = await fs.readdir(target);
    if (entries.length > 0) throw new GitrailError('克隆期间目标目录不再为空，已保留已有文件，请换一个新路径。', { code: 'DIRECTORY_NOT_EMPTY' });
    try {
      await fs.rmdir(target);
    } catch (error) {
      if (error && ['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) {
        throw new GitrailError('克隆期间目标目录已被其他操作改动，已保留已有内容，请换一个新路径。', { code: 'DIRECTORY_NOT_EMPTY' });
      }
      throw error;
    }
    try {
      await fs.rename(staging, target);
    } catch (error) {
      // We removed only a validated empty directory; restore it if publishing failed.
      try { await fs.mkdir(target, { recursive: true }); } catch {}
      throw error;
    }
  } else {
    try {
      await fs.stat(target);
      throw new GitrailError('克隆期间目标路径已被占用，已保留已有内容，请换一个新路径。', { code: 'DIRECTORY_NOT_EMPTY' });
    } catch (error) {
      if (error instanceof GitrailError) throw error;
      if (!error || error.code !== 'ENOENT') throw error;
    }
    await fs.rename(staging, target);
  }
}

export async function cloneRepository(url, targetInput, options = {}) {
  const { remote, target, existed } = await validateCloneRequest(url, targetInput);
  const parent = path.dirname(target);
  const createdParents = await missingAncestors(parent);
  let staging = null;
  let published = false;
  try {
    await fs.mkdir(parent, { recursive: true });
    staging = await fs.mkdtemp(path.join(parent, '.gitrail-clone-'));
    const r = await runGit(APP_ROOT, ['clone', '--', remote, staging], {
      allowFail: true, timeout: 300000, signal: options.signal,
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    if (!r.ok) throw gitErrorFromResult(r);
    if (options.signal?.aborted) throw new GitrailError('操作已取消。', { status: 499, code: 'GIT_CANCELLED' });
    await publishStagedClone(staging, target, existed);
    published = true;
    const root = await findRepoRoot(target);
    const output = [r.stdout, r.stderr].filter(Boolean).join('\n').trim().replaceAll(staging, target).slice(0, 4000);
    return { root, output };
  } catch (error) {
    // Only the private staging directory is disposable; the validated target
    // may have acquired user/other-task files while the network clone ran.
    if (!published) await cleanupCloneStaging(staging, createdParents);
    throw error;
  }
}
