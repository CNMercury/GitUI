export interface GitIdentity {
  name: string;
  email: string;
}

interface IdentityResponse { user?: Partial<GitIdentity> }
interface PickDirectoryResponse { path?: string | null; cancelled?: boolean }

async function responseJson<T>(response: Response, fallback: string): Promise<T> {
  let data: unknown = null;
  try { data = await response.json(); } catch { /* 非 JSON 错误由 fallback 兜底 */ }
  if (!response.ok) {
    const message = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error : fallback;
    throw new Error(message);
  }
  return (data ?? {}) as T;
}

async function request<T>(input: string, init: RequestInit, fallback: string): Promise<T> {
  let response: Response;
  try { response = await fetch(input, init); }
  catch { throw new Error('无法连接本地 Gitrail 服务，请稍后重试。'); }
  return responseJson<T>(response, fallback);
}

export async function saveGitIdentity(path: string, identity: GitIdentity): Promise<GitIdentity> {
  const data = await request<IdentityResponse>('/api/settings/identity', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, name: identity.name, email: identity.email }),
  }, '保存 Git 身份失败，请稍后重试。');
  return { name: String(data.user?.name || ''), email: String(data.user?.email || '') };
}

export async function pickDirectory(initialPath = ''): Promise<string | null> {
  const data = await request<PickDirectoryResponse>('/api/fs/pick-directory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initialPath: initialPath.trim() || undefined }),
  }, '无法打开系统目录选择窗口，请直接输入目录路径。');
  if (data.cancelled) return null;
  const selected = typeof data.path === 'string' ? data.path.trim() : '';
  if (!selected) throw new Error('系统目录选择窗口没有返回有效路径，请直接输入目录路径。');
  return selected;
}
