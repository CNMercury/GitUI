import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_ROOT } from './paths.mjs';
import { GitrailError, expandUserPath, findRepoRoot, gitErrorFromResult, runGit } from './git.mjs';

export async function initRepository(inputPath, options = {}) {
  const target = expandUserPath(inputPath);
  if (!target) throw new GitrailError('请输入新仓库的目录路径。', { code: 'PATH_REQUIRED' });
  const branch = typeof options.initialBranch === 'string' && options.initialBranch.trim() ? options.initialBranch.trim() : 'main';
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) throw new GitrailError('初始分支名称不合法。', { code: 'INVALID_BRANCH_NAME' });
  let exists = false;
  try { const stat = await fs.stat(target); exists = true; if (!stat.isDirectory()) throw new GitrailError('目标路径已经被文件占用。', { code: 'PATH_IS_FILE' }); } catch (error) { if (error instanceof GitrailError) throw error; }
  if (exists) {
    const entries = await fs.readdir(target);
    if (entries.length > 0) throw new GitrailError('目标目录不为空。为避免覆盖，请选择一个新路径或空目录。', { code: 'DIRECTORY_NOT_EMPTY' });
  } else {
    await fs.mkdir(target, { recursive: true });
  }
  const r = await runGit(APP_ROOT, ['init', '-b', branch, target], { allowFail: true });
  if (!r.ok) throw gitErrorFromResult(r);
  const root = await findRepoRoot(target);
  const readme = path.join(root, 'README.md');
  try { await fs.writeFile(readme, '# ' + path.basename(root) + '\n\n由 Gitrail 创建的新仓库。\n', { encoding: 'utf8', flag: 'wx' }); } catch {}
  return { root };
}

/**
 * Validate a clone request without touching the filesystem. Used by the HTTP
 * layer to reject bad requests immediately, before an async clone task starts.
 */
export async function validateCloneRequest(url, targetInput) {
  const remote = typeof url === 'string' ? url.trim() : '';
  if (!remote || remote.startsWith('-')) throw new GitrailError('请输入有效的远程仓库地址。', { code: 'INVALID_REMOTE_URL' });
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

async function cleanupPartialClone(target, existed, createdParents = []) {
  // The target was verified to be empty (or absent) before git started, so any
  // contents belong to this clone attempt and may be removed safely.
  try { await fs.rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); } catch {}
  if (existed) { try { await fs.mkdir(target, { recursive: true }); } catch {} }
  for (const dir of createdParents) { try { await fs.rmdir(dir); } catch { /* not empty or already gone */ } }
}

export async function cloneRepository(url, targetInput, options = {}) {
  const { remote, target, existed } = await validateCloneRequest(url, targetInput);
  const createdParents = await missingAncestors(path.dirname(target));
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    const r = await runGit(APP_ROOT, ['clone', '--', remote, target], {
      allowFail: true, timeout: 300000, signal: options.signal,
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    if (!r.ok) throw gitErrorFromResult(r);
    const root = await findRepoRoot(target);
    return { root, output: [r.stdout, r.stderr].filter(Boolean).join('\n').trim().slice(0, 4000) };
  } catch (error) {
    // A cancelled or failed clone must not leave a half-populated directory.
    await cleanupPartialClone(target, existed, createdParents);
    throw error;
  }
}
