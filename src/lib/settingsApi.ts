export interface GitIdentity {
  name: string;
  email: string;
}

interface IdentityResponse { user?: Partial<GitIdentity> }
interface PickDirectoryResponse { path?: string | null; cancelled?: boolean }

let sessionToken: string | null = null;
let sessionTokenRequest: Promise<string | null> | null = null;

function rememberSessionToken(data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const value = (data as { sessionToken?: unknown }).sessionToken;
  if (typeof value === 'string' && value.trim()) sessionToken = value.trim();
}

// W1 的写接口要求 bootstrap 下发的每进程会话令牌；旧分支的 bootstrap 没有该字段时保持原行为。
async function ensureSessionToken(force = false): Promise<string | null> {
  if (force) sessionToken = null;
  if (sessionToken) return sessionToken;
  if (!sessionTokenRequest) {
    sessionTokenRequest = (async () => {
      try {
        const response = await fetch('/api/bootstrap', { method: 'GET', headers: { 'Content-Type': 'application/json' } });
        if (response.ok) rememberSessionToken(await response.json());
      } catch { /* 无令牌或临时网络失败时由后续请求返回真正的错误 */ }
      return sessionToken;
    })().finally(() => { sessionTokenRequest = null; });
  }
  return sessionTokenRequest;
}

async function request<T>(input: string, init: RequestInit, fallback: string): Promise<T> {
  const method = String(init.method || 'GET').toUpperCase();
  const writes = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const headers = new Headers(init.headers);
    if (writes) {
      const token = await ensureSessionToken(attempt > 0);
      if (token) headers.set('X-Gitrail-Token', token);
    }
    let response: Response;
    try { response = await fetch(input, { ...init, headers }); }
    catch { throw new Error('无法连接本地 Gitrail 服务，请稍后重试。'); }
    let data: unknown = null;
    try { data = await response.json(); } catch { /* 非 JSON 错误由 fallback 兜底 */ }
    const payload = data && typeof data === 'object' ? data as { error?: unknown; code?: unknown } : {};
    if (response.status === 403 && attempt === 0 && payload.code === 'SESSION_TOKEN_INVALID') continue;
    if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : fallback);
    rememberSessionToken(data);
    return (data ?? {}) as T;
  }
  throw new Error(fallback);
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
