import { GitrailError, findRepoRoot, gitErrorFromResult, runGit } from './git.mjs';

const MAX_NAME = 120;
const MAX_EMAIL = 254;

export function validateGitIdentity(input) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  const email = typeof input?.email === 'string' ? input.email.trim() : '';
  if (!name) throw new GitrailError('请输入 Git 用户名。', { code: 'INVALID_GIT_NAME' });
  if (name.length > MAX_NAME || /[\u0000-\u001f\u007f]/.test(name)) throw new GitrailError('Git 用户名不能超过 120 个字符，也不能包含换行或控制字符。', { code: 'INVALID_GIT_NAME' });
  if (!email) throw new GitrailError('请输入 Git 邮箱。', { code: 'INVALID_GIT_EMAIL' });
  if (email.length > MAX_EMAIL || /\s/.test(email) || /[<>\u0000-\u001f\u007f]/.test(email) || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new GitrailError('请输入有效的 Git 邮箱地址。', { code: 'INVALID_GIT_EMAIL' });
  return { name, email };
}

async function readValue(root, key, local = false) {
  const result = await runGit(root, ['config', ...(local ? ['--local'] : []), '--get', key], { allowFail: true });
  return result.ok ? result.stdout.trim() : '';
}

export async function readGitIdentity(root) {
  const [name, email] = await Promise.all([readValue(root, 'user.name'), readValue(root, 'user.email')]);
  return { name, email };
}

export async function getGitIdentity(pathInput, raw = false) {
  const root = await findRepoRoot(pathInput);
  return raw ? readGitIdentity(root) : { user: await readGitIdentity(root) };
}

export async function saveGitIdentity(pathInput, input) {
  const root = await findRepoRoot(pathInput);
  const { name, email } = validateGitIdentity(input);
  const previous = { name: await readValue(root, 'user.name', true), email: await readValue(root, 'user.email', true) };
  const nameResult = await runGit(root, ['config', '--local', '--replace-all', 'user.name', name], { allowFail: true });
  if (!nameResult.ok) throw gitErrorFromResult(nameResult);
  const emailResult = await runGit(root, ['config', '--local', '--replace-all', 'user.email', email], { allowFail: true });
  if (!emailResult.ok) {
    const rollback = previous.name ? ['config', '--local', '--replace-all', 'user.name', previous.name] : ['config', '--local', '--unset-all', 'user.name'];
    await runGit(root, rollback, { allowFail: true });
    throw gitErrorFromResult(emailResult);
  }
  return { user: await readGitIdentity(root) };
}
