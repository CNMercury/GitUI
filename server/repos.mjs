import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_ROOT } from './paths.mjs';
import { GitrailError, expandUserPath, findRepoRoot, gitErrorFromResult, runGit } from './git.mjs';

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

export async function cloneRepository(url, targetInput) {
  const remote = typeof url === 'string' ? url.trim() : '';
  if (!remote || remote.startsWith('-')) throw new GitrailError('请输入有效的远程仓库地址。', { code: 'INVALID_REMOTE_URL' });
  const target = expandUserPath(targetInput);
  if (!target) throw new GitrailError('请输入克隆到本地的目录路径。', { code: 'PATH_REQUIRED' });
  try {
    const entries = await fs.readdir(target);
    if (entries.length > 0) throw new GitrailError('克隆目标目录不为空，请换一个新路径。', { code: 'DIRECTORY_NOT_EMPTY' });
  } catch (error) { if (error instanceof GitrailError) throw error; }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const r = await runGit(APP_ROOT, ['clone', '--', remote, target], { allowFail: true, timeout: 300000, env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
  if (!r.ok) throw gitErrorFromResult(r);
  const root = await findRepoRoot(target);
  return { root, output: [r.stdout, r.stderr].filter(Boolean).join('\n').trim().slice(0, 4000) };
}
