import express from 'express';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { APP_ROOT, DATA_DIR, DEMO_REPO, IS_SEA, seaModule } from './paths.mjs';
import { APP_VERSION } from './version.mjs';
import { loadState, getStateNotice, rememberRepo, forgetRepo, rememberOAuthClientId } from './state.mjs';
import { initRepository, cloneRepository, validateCloneRequest } from './repos.mjs';
import { TaskManager, cancelledError, snapshotGitArtifacts, findNewGitArtifacts } from './tasks.mjs';
import { createRepoWatcher } from './watcher.mjs';
import { getGitIdentity, saveGitIdentity } from './settings.mjs';
import { pickDirectory } from './directory-picker.mjs';
import { getSigningConfig, verifyCommitSignature, inspectCommitSignature } from './signing.mjs';

import { createGitHubService, RELEASE_ASSET_MAX_BYTES } from './github.mjs';
import { createGitHubCredentialStore } from './github-credentials.mjs';
import { registerGitHubIssueRoutes } from './github-issues.mjs';
import { registerGitHubChecksRoutes } from './github-checks.mjs';
import { createSessionToken, sessionTokenMatches, sanitizeErrorText } from './security.mjs';
import {
  GitrailError, findRepoRoot, getRepoInfo, getHistory, getCommitDetail, getStatus, getDiff,
  stageFiles, unstageFiles, discardFile, resolveConflict, commitChanges, rollbackTo, undoRollback,
  listBranches, createBranch, switchBranch, checkoutDetached, checkoutRemote, renameBranch, deleteBranch,
  mergeBranch, rebaseBranch, cherryPickCommit, revertCommit, continueOperation, abortOperation,
  skipOperation,
  getRebaseRange, previewInteractiveRebase, startInteractiveRebase, recoverInteractiveRebase,
  listInteractiveRebaseBackups,
  listTags, createTag, deleteTag, listRemotes, addRemote, removeRemote, syncRemote, getForcePushPreview,

  listStashes, createStash, stashAction, getStashDiff, getReflog, summarizeCounts, getGitDir, getGitCommonDir,
  searchRepository, getFileHistory, getBlame,

} from './git.mjs';
import { registerPatchRoutes } from './patch-ops.mjs';
import { registerBisectRoutes } from './bisect.mjs';
import { registerRecoveryRoutes, restoreRollback } from './recovery.mjs';
import { registerWorktreeRoutes } from './worktrees.mjs';
import { registerSubmoduleRoutes } from './submodules.mjs';
import { registerLfsRoutes } from './lfs.mjs';


const github = createGitHubService({ credentialStore: createGitHubCredentialStore() });
const oauthStateReady = (async () => {
  try {
    const state = await loadState();
    if (state.githubOAuthClientId && !process.env.GITHUB_OAUTH_CLIENT_ID) {
      github.configureOAuth({ clientId: state.githubOAuthClientId });
    }
  } catch { /* 可选配置读取失败不影响 GitHub 功能 */ }
})();

const argv = process.argv.slice(IS_SEA ? 1 : 2);
const devMode = !IS_SEA && process.env.GITRAIL_DEV === '1';
let port = Number(process.env.PORT) || 4173;
let portExplicit = Boolean(process.env.PORT);
let defaultRepo = process.env.GITRAIL_REPO || '';
let noOpen = process.env.GITRAIL_NO_OPEN === '1';
let autoOpen = IS_SEA;
let showHelp = false;
let showVersion = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--port' && argv[i + 1]) { port = Number(argv[++i]) || port; portExplicit = true; }
  if (argv[i] === '--repo' && argv[i + 1]) defaultRepo = argv[++i];
  if (argv[i] === '--no-open') noOpen = true;
  if (argv[i] === '--open') autoOpen = true;
  if (argv[i] === '--help' || argv[i] === '-h') showHelp = true;
  if (argv[i] === '--version' || argv[i] === '-v') showVersion = true;
}
if (showVersion) { console.log(APP_VERSION); process.exit(0); }
if (showHelp) {
  console.log('Gitrail ' + APP_VERSION + ' — 本地 Git 可视化工作台\n\n用法：\n  Gitrail.exe [选项]\n  node server/index.mjs [选项]\n\n选项：\n  --port <number>   固定本地端口（省略时从 4173 起自动选择）\n  --repo <path>     启动后自动打开指定仓库\n  --open            在服务就绪后打开实际访问地址\n  --no-open         启动后不自动打开浏览器（EXE 默认打开）\n  --version         显示版本号\n  --help            显示这段帮助\n\n数据目录：' + DATA_DIR + '\nGitHub 账号授权：设置 GITHUB_OAUTH_CLIENT_ID（OAuth App Client ID，需启用 Device Flow），或在“连接 GitHub”弹窗中填写。\n服务只监听 127.0.0.1，不会暴露到局域网。');
  process.exit(0);
}

const app = express();
app.disable('x-powered-by');
const sessionToken = createSessionToken();

// Refuse DNS-rebinding/cross-site requests before reading any request body.
// The service itself only listens on loopback, so a non-loopback Host can only
// be an untrusted browser name that was re-pointed at 127.0.0.1.
app.use((req, res, next) => {
  const hostHeader = String(req.headers.host || '').trim().toLowerCase();
  const hostName = hostHeader.replace(/:\d+$/, '');
  if (hostName !== '127.0.0.1' && hostName !== 'localhost') {
    return res.status(403).json({ error: '仅允许从本机地址访问 Gitrail。', code: 'UNTRUSTED_HOST' });
  }
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try { originHost = new URL(String(origin)).host.toLowerCase(); } catch { /* rejected below */ }
    // The Origin must be this exact loopback host:port (including the Vite dev
    // proxy origin, whose Host header is preserved). Other localhost ports are
    // different origins and must not receive the bootstrap session token.
    if (originHost !== hostHeader) {
      return res.status(403).json({ error: '已拒绝来自其他站点的请求。', code: 'UNTRUSTED_ORIGIN' });
    }
  }
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    return res.status(403).json({ error: '已拒绝跨站请求。', code: 'UNTRUSTED_ORIGIN' });
  }
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// Consume no body until the caller proves it can read the per-process bootstrap
// token (same-origin only; no CORS headers are sent). This middleware runs
// before every JSON/raw parser so unauthenticated bodies are never buffered.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const rawHeader = req.headers['x-gitrail-token'] ?? req.headers['x-gitrail-session-token'];
  let supplied = typeof rawHeader === 'string' ? rawHeader : (Array.isArray(rawHeader) ? String(rawHeader[0] || '') : '');
  if (!supplied) {
    const authorization = req.headers.authorization;
    if (typeof authorization === 'string' && /^Bearer\s+/i.test(authorization)) supplied = authorization.replace(/^Bearer\s+/i, '').trim();
  }
  if (!sessionTokenMatches(sessionToken, supplied)) {
    res.setHeader('Connection', 'close');
    return res.status(403).json({ error: '缺少或无效的本地会话令牌，请刷新 Gitrail 页面后重试。', code: 'SESSION_TOKEN_INVALID', detail: null });
  }
  next();
});

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const locks = new Map();
function withLock(key, task) {
  const previous = locks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const stored = run.catch(() => {});
  locks.set(key, stored);
  run.finally(() => { if (locks.get(key) === stored) locks.delete(key); }).catch(() => {});
  return run;
}

// Same per-repo serialization as withLock, but waiting callers can be aborted
// (for example a queued sync task the user cancels before it starts). Once the
// task itself is running, cancellation is handled by the task signal and its
// cleanup; this wrapper waits for that cleanup before settling.
function withLockAbortable(key, signal, task) {
  if (signal?.aborted) return Promise.reject(cancelledError());
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => gate);
  locks.set(key, tail);
  tail.finally(() => { if (locks.get(key) === tail) locks.delete(key); }).catch(() => {});
  return new Promise((resolve, reject) => {
    let started = false;
    let finished = false;
    const settle = (fn, value) => {
      if (finished) return;
      finished = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      if (started) return; // the running task will settle after its process cleanup
      settle(reject, cancelledError());
      release();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    previous.catch(() => {}).then(async () => {
      if (finished || signal?.aborted) { release(); settle(reject, cancelledError()); return; }
      started = true;
      try { const value = await task(); release(); settle(resolve, value); }
      catch (error) { release(); settle(reject, error); }
    }).catch((error) => { release(); settle(reject, error); });
  });
}

const tasks = new TaskManager();
const repoWatcher = createRepoWatcher({ debounceMs: 250 });

function syncTaskLabel(action, remoteName) {
  if (action === 'fetch') return remoteName ? '获取 ' + remoteName + ' 的远程更新' : '获取所有远程更新';
  if (action === 'pull') return '快进拉取远程更新';
  if (action === 'force-push') return remoteName ? '安全强推当前分支到 ' + remoteName : '安全强推当前分支';
  return remoteName ? '推送当前分支到 ' + remoteName : '推送当前分支';
}

// Release 产物以原始二进制上传，必须在 express.json 之前注册，避免 3 MB JSON 限制。
// This route never buffers the upload: validation and auth resolution happen
// first, then req is handed to fetch as a counted, bounded byte stream.
app.post('/api/github/releases/assets', wrap(async (req, res) => {
  const value = req.query.path;
  if (typeof value !== 'string' || !value.trim()) throw new GitrailError('缺少仓库路径。', { code: 'PATH_REQUIRED' });
  const root = await findRepoRoot(value);
  let contentLength = null;
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined) {
    if (!/^\d+$/.test(String(rawLength))) throw new GitrailError('上传内容长度无效。', { status: 400, code: 'GITHUB_INVALID_UPLOAD_LENGTH' });
    contentLength = Number(rawLength);
    if (!Number.isSafeInteger(contentLength)) throw new GitrailError('上传内容长度无效。', { status: 400, code: 'GITHUB_INVALID_UPLOAD_LENGTH' });
  }
  if (contentLength === 0) throw new GitrailError('产物文件为空，GitHub 不接受 0 字节的 Release 附件。', { code: 'GITHUB_INVALID_RELEASE_ASSET' });
  if (contentLength !== null && contentLength > RELEASE_ASSET_MAX_BYTES) {
    throw new GitrailError('产物文件超过 512 MB 的上限，请压缩或拆分后再上传。', { status: 413, code: 'RELEASE_ASSET_TOO_LARGE' });
  }
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
  const result = await withLock(root, () => github.uploadReleaseAsset(root, Number(req.query.releaseId), {
    name: String(req.query.name || ''),
    contentType,
    stream: req,
    contentLength,
  }));
  res.json({ ok: true, ...result });
}));

app.use(express.json({ limit: '3mb' }));

function repoPath(req) {
  const value = req.method === 'GET' ? req.query.path : req.body?.path;
  if (typeof value !== 'string' || !value.trim()) throw new GitrailError('缺少仓库路径。', { code: 'PATH_REQUIRED' });
  return value;
}

async function rootOf(req) { return findRepoRoot(repoPath(req)); }
async function mutate(req, handler) {
  const root = await rootOf(req);
  return withLock(root, () => handler(root, req));
}

registerPatchRoutes(app, { wrap, mutate, rootOf });
registerBisectRoutes(app, { wrap, mutate, rootOf });

app.get('/api/tasks', wrap(async (req, res) => {
  let repo = null;
  if (typeof req.query.path === 'string' && req.query.path.trim()) {
    try { repo = await findRepoRoot(req.query.path); } catch { repo = req.query.path; }
  }
  const active = req.query.active === '1' ? true : req.query.active === '0' ? false : undefined;
  res.json({ tasks: tasks.list({ repo, active, limit: req.query.limit }) });
}));

app.get('/api/tasks/:id', wrap(async (req, res) => {
  const task = tasks.get(String(req.params.id || ''));
  if (!task) throw new GitrailError('找不到该任务，可能已过期。', { status: 404, code: 'TASK_NOT_FOUND' });
  res.json({ task });
}));

app.post('/api/tasks/:id/cancel', wrap(async (req, res) => {
  if (!tasks.has(String(req.params.id || ''))) throw new GitrailError('找不到该任务，可能已过期。', { status: 404, code: 'TASK_NOT_FOUND' });
  const task = await tasks.cancel(String(req.params.id || ''));
  if (!task) throw new GitrailError('找不到该任务，可能已过期。', { status: 404, code: 'TASK_NOT_FOUND' });
  res.json({ ok: true, task });
}));

// A linked worktree has a .git file. Its HEAD and index live under
// <common>/worktrees/<id>, while branches and tags live in <common>/refs.
async function externalGitWatch(root) {
  if (!(await fsp.lstat(path.join(root, '.git'))).isFile()) return null;
  const [dir, privateDir] = await Promise.all([getGitCommonDir(root), getGitDir(root)]);
  const relative = path.relative(dir, privateDir).split(path.sep).join('/');
  if (relative && !/^worktrees\/[^/]+$/.test(relative)) return null;
  if (path.relative(root, dir) === '' || path.parse(dir).root === dir) return null;
  return { dir, prefix: relative ? relative + '/' : '' };
}

// Server-Sent Events: emitted after a debounced repository change. Clients
// receive an initial ready event with the current revision and reconnect
// automatically through EventSource. Heartbeat comments keep proxies awake.
app.get('/api/events', wrap(async (req, res) => {
  const root = await rootOf(req);
  const admin = await externalGitWatch(root);
  if (res.destroyed) return;
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  let closed = false;
  const write = (chunk) => { if (!closed) { try { res.write(chunk); } catch { close(); } } };
  const send = (event, data) => write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  write('retry: 1500\n\n');
  let unsubscribe = () => {};
  const heartbeat = setInterval(() => write(': keep-alive ' + Date.now() + '\n\n'), 15000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  }
  try {
    unsubscribe = repoWatcher.subscribe(root, (payload) => send('repo-changed', payload), (message) => {
      if (message) send('watch-error', { message: sanitizeErrorText(message, { maxLength: 1000 }), at: Date.now() });
      else {
        const watchStatus = repoWatcher.status(root);
        send('watch-ready', { at: Date.now(), ...watchStatus, error: watchStatus.error ? sanitizeErrorText(watchStatus.error, { maxLength: 1000 }) : null });
      }
    }, admin);
    const watchStatus = repoWatcher.status(root);
    send('ready', { revision: repoWatcher.revision(root), at: Date.now(), watching: watchStatus.watching, error: watchStatus.error ? sanitizeErrorText(watchStatus.error, { maxLength: 1000 }) : null });
  } catch (error) {
    send('watch-error', { message: sanitizeErrorText(error?.message || String(error), { maxLength: 1000 }) });
  }
  req.on('close', close);
  res.on('close', close);
  res.on('error', close);
}));


app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: 'Gitrail', version: APP_VERSION, bundled: IS_SEA, instanceId, dataDir: DATA_DIR, time: new Date().toISOString() });
});

app.get('/api/bootstrap', wrap(async (req, res) => {
  const state = await loadState();
  let demoPresent = false;
  try { await fsp.access(path.join(DEMO_REPO, '.git')); demoPresent = true; } catch {}
  res.json({ version: APP_VERSION, recents: state.recents, defaultRepo: defaultRepo || null, demoPresent, sessionToken, stateNotice: getStateNotice() });
}));

app.post('/api/repos/open', wrap(async (req, res) => {
  const root = await findRepoRoot(req.body?.path);
  const repo = await getRepoInfo(root);
  await rememberRepo(root, repo.name);
  res.json({ repo });
}));

app.post('/api/repos/init', wrap(async (req, res) => {
  const { root } = await initRepository(req.body?.path, { initialBranch: req.body?.initialBranch });
  const repo = await getRepoInfo(root);
  await rememberRepo(root, repo.name);
  res.json({ repo });
}));

app.post('/api/repos/clone', wrap(async (req, res) => {
  const { remote, target } = await validateCloneRequest(req.body?.url, req.body?.path);
  const task = tasks.start({
    kind: 'clone', action: 'clone', repo: target, label: '克隆远程仓库到 ' + target,
    run: async (context) => {
      const result = await cloneRepository(remote, target, { signal: context.signal });
      const repo = await getRepoInfo(result.root);
      await rememberRepo(result.root, repo.name);
      return { repo, root: result.root, output: result.output };
    },
  });
  res.status(202).json({ ok: true, taskId: task.id, task });
}));

app.post('/api/repos/demo', wrap(async (req, res) => {
  const mod = await import('../scripts/demo-lib.mjs');
  const result = await mod.ensureDemo({ reset: Boolean(req.body?.reset) });
  const repo = await getRepoInfo(result.root);
  await rememberRepo(result.root, repo.name);
  res.json({ repo });
}));

app.get('/api/repo', wrap(async (req, res) => {
  const root = await rootOf(req);
  const checkpoint = repoWatcher.checkpoint(root);
  const repo = await getRepoInfo(root, { includeStatus: req.query.status === '1' });
  res.json({ repo, checkpoint });
}));

app.get('/api/history', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await getHistory(root, { limit: req.query.limit, skip: req.query.skip, scope: req.query.scope, mergesOnly: req.query.mergesOnly, focus: req.query.focus }));
}));

app.get('/api/search', wrap(async (req, res) => {
  const root = await rootOf(req);
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  if (res.destroyed) return;
  const result = await searchRepository(root, {
    q: req.query.q, scope: req.query.scope, mergesOnly: req.query.mergesOnly, limit: req.query.limit, skip: req.query.skip,
    signal: controller.signal,
  });
  if (!controller.signal.aborted) res.json(result);
}));

app.get('/api/file-history', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await getFileHistory(root, String(req.query.file || ''), {
    rev: req.query.rev || undefined, all: req.query.all, limit: req.query.limit, skip: req.query.skip, follow: req.query.follow,
  }));
}));

app.get('/api/blame', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await getBlame(root, String(req.query.file || ''), { rev: req.query.rev || undefined, limit: req.query.limit }));
}));

app.get('/api/commit', wrap(async (req, res) => {
  const root = await rootOf(req);
  const detail = await getCommitDetail(root, String(req.query.hash || ''));
  // Verification is an enhancement: a verifier failure must not hide commit details.
  let signature = null;
  try { signature = await inspectCommitSignature(root, detail.hash); } catch { signature = null; }
  res.json({ ...detail, signature });
}));

app.get('/api/status', wrap(async (req, res) => {
  const root = await rootOf(req);
  const status = await getStatus(root);
  res.json({ files: status.files, counts: summarizeCounts(status.files) });
}));

app.get('/api/diff', wrap(async (req, res) => {
  const root = await rootOf(req);
  const staged = req.query.staged === '1' || req.query.staged === 'true';
  res.json(await getDiff(root, String(req.query.file || ''), staged));
}));

app.get('/api/branches', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await listBranches(root));
}));

app.get('/api/tags', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json({ tags: await listTags(root) });
}));

app.get('/api/remotes', wrap(async (req, res) => {
  const root = await rootOf(req);
  const [remotes, lastFetch] = await Promise.all([
    listRemotes(root),
    getGitDir(root).then((dir) => fsp.lstat(path.join(dir, 'FETCH_HEAD')))
      .then((file) => file.isFile() && file.size ? file.mtime.toISOString() : null).catch(() => null),
  ]);
  res.json({ remotes, lastFetch });
}));

app.get('/api/stashes', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json({ stashes: await listStashes(root) });
}));

app.get('/api/stashes/diff', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await getStashDiff(root, String(req.query.ref || ''), req.query.expectedHash));
}));

app.get('/api/reflog', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json({ entries: await getReflog(root, Number(req.query.limit) || 80) });
}));

app.post('/api/stage', wrap(async (req, res) => {
  const result = await mutate(req, (root) => stageFiles(root, req.body?.files ?? []));
  res.json({ ok: true, ...result });
}));

app.post('/api/unstage', wrap(async (req, res) => {
  const result = await mutate(req, (root) => unstageFiles(root, req.body?.files ?? []));
  res.json({ ok: true, ...result });
}));

app.post('/api/discard', wrap(async (req, res) => {
  const result = await mutate(req, (root) => discardFile(root, req.body?.file));
  res.json({ ok: true, ...result });
}));

app.post('/api/conflict/resolve', wrap(async (req, res) => {
  const result = await mutate(req, (root) => resolveConflict(root, req.body?.file, req.body?.side));
  res.json({ ok: true, ...result });
}));

app.post('/api/commit', wrap(async (req, res) => {
  const sign = req.body?.sign;
  if (sign !== undefined && typeof sign !== 'boolean') throw new GitrailError('签名选项无效。', { code: 'INVALID_SIGN_OPTION' });
  const result = await mutate(req, (root) => commitChanges(root, {
    message: req.body?.message, amend: Boolean(req.body?.amend), sign,
    expectedHead: req.body?.expectedHead, expectedBranch: req.body?.expectedBranch,
  }));
  res.json({ ok: true, ...result });
}));

// Signing availability (read-only Git config inspection) and commit signature
// verification. Both endpoints only read through controlled Git commands; they
// never modify Git configuration and never host or fetch private keys.
app.get('/api/signing/config', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json({ signing: await getSigningConfig(root) });
}));

app.get('/api/signing/verify', wrap(async (req, res) => {
  const root = await rootOf(req);
  const rev = req.query.rev;
  if (typeof rev !== 'string' || !rev.trim()) throw new GitrailError('缺少提交引用。', { status: 400, code: 'INVALID_REVISION' });
  res.json({ signature: await verifyCommitSignature(root, rev) });
}));

app.post('/api/rollback', wrap(async (req, res) => {
  const result = await mutate(req, (root) => rollbackTo(root, req.body?.target, req.body?.mode, {
    expectedHead: req.body?.expectedHead, expectedBranch: req.body?.expectedBranch,
  }));
  res.json({ ok: true, ...result });
}));

app.post('/api/rollback/undo', wrap(async (req, res) => {
  const result = await mutate(req, (root) => restoreRollback(root, {
    backupRef: req.body?.backupRef, expectedHead: req.body?.expectedHead, previousBranch: req.body?.previousBranch,
    mode: req.body?.mode, indexTree: req.body?.indexTree, autoStash: req.body?.autoStash, autoStashRef: req.body?.autoStashRef,
  }));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/create', wrap(async (req, res) => {
  const result = await mutate(req, (root) => createBranch(root, req.body?.name, req.body?.startPoint || 'HEAD', Boolean(req.body?.checkout)));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/switch', wrap(async (req, res) => {
  const result = await mutate(req, (root) => switchBranch(root, req.body?.name));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/checkout-detached', wrap(async (req, res) => {
  const result = await mutate(req, (root) => checkoutDetached(root, req.body?.rev));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/checkout-remote', wrap(async (req, res) => {
  const result = await mutate(req, (root) => checkoutRemote(root, req.body?.remoteBranch, req.body?.localName));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/rename', wrap(async (req, res) => {
  const result = await mutate(req, (root) => renameBranch(root, req.body?.oldName, req.body?.newName));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/delete', wrap(async (req, res) => {
  const result = await mutate(req, (root) => deleteBranch(root, req.body?.name, Boolean(req.body?.force)));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/merge', wrap(async (req, res) => {
  const result = await mutate(req, (root) => mergeBranch(root, req.body?.source, Boolean(req.body?.noFf)));
  res.json({ ok: true, ...result });
}));

app.post('/api/branches/rebase', wrap(async (req, res) => {
  const result = await mutate(req, (root) => rebaseBranch(root, req.body?.onto));
  res.json({ ok: true, ...result });
}));

app.get('/api/rebase/range', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await getRebaseRange(root, String(req.query.base || '')));
}));

app.get('/api/rebase/backups', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await listInteractiveRebaseBackups(root));
}));

app.post('/api/rebase/preview', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await previewInteractiveRebase(root, { base: req.body?.base, todo: req.body?.todo }));
}));

app.post('/api/rebase/start', wrap(async (req, res) => {
  const result = await mutate(req, (root) => startInteractiveRebase(root, { base: req.body?.base, todo: req.body?.todo }));
  res.json({ ok: true, ...result });
}));

app.post('/api/rebase/recover', wrap(async (req, res) => {
  const result = await mutate(req, (root) => recoverInteractiveRebase(root, {
    backupRef: req.body?.backupRef,
    expectedHead: req.body?.expectedHead,
    previousBranch: req.body?.previousBranch,
  }));
  res.json({ ok: true, ...result });
}));

app.post('/api/sequence/continue', wrap(async (req, res) => {
  const result = await mutate(req, (root) => continueOperation(root));
  res.json({ ok: true, ...result });
}));

app.post('/api/sequence/skip', wrap(async (req, res) => {
  const result = await mutate(req, (root) => skipOperation(root));
  res.json({ ok: true, ...result });
}));

app.post('/api/sequence/abort', wrap(async (req, res) => {
  const result = await mutate(req, (root) => abortOperation(root));
  res.json({ ok: true, ...result });
}));

app.post('/api/commits/cherry-pick', wrap(async (req, res) => {
  const result = await mutate(req, (root) => cherryPickCommit(root, req.body?.hash));
  res.json({ ok: true, ...result });
}));

app.post('/api/commits/revert', wrap(async (req, res) => {
  const result = await mutate(req, (root) => revertCommit(root, req.body?.hash));
  res.json({ ok: true, ...result });
}));

app.post('/api/tags/create', wrap(async (req, res) => {
  const result = await mutate(req, (root) => createTag(root, { name: req.body?.name, target: req.body?.target, message: req.body?.message }));
  res.json({ ok: true, ...result });
}));

app.post('/api/tags/delete', wrap(async (req, res) => {
  const result = await mutate(req, (root) => deleteTag(root, req.body?.name));
  res.json({ ok: true, ...result });
}));

app.post('/api/remotes/add', wrap(async (req, res) => {
  const result = await mutate(req, (root) => addRemote(root, req.body?.name, req.body?.url));
  res.json({ ok: true, ...result });
}));

app.post('/api/remotes/remove', wrap(async (req, res) => {
  const result = await mutate(req, (root) => removeRemote(root, req.body?.name));
  res.json({ ok: true, ...result });
}));

app.get('/api/sync/force-preview', wrap(async (req, res) => {
  const root = await rootOf(req);
  res.json(await getForcePushPreview(root));
}));

app.post('/api/sync', wrap(async (req, res) => {
  const root = await rootOf(req);
  const action = req.body?.action;
  if (!['fetch', 'pull', 'push', 'force-push'].includes(action)) throw new GitrailError('未知的同步操作。', { code: 'INVALID_SYNC_ACTION' });
  const rawRemoteName = req.body?.remoteName ?? null;
  if (action === 'force-push' && rawRemoteName !== null && typeof rawRemoteName !== 'string') {
    throw new GitrailError('远程名称无效。', { status: 400, code: 'INVALID_REMOTE_NAME' });
  }
  const remoteName = rawRemoteName === null ? null : (action === 'force-push' ? (rawRemoteName.trim() || null) : (rawRemoteName ? String(rawRemoteName) : null));
  const forceOptions = {};
  if (action === 'force-push') {
    if (req.body?.confirm !== true) {
      throw new GitrailError('安全强推需要明确确认。请查看将被覆盖的远端提交与 lease 后再确认。', { status: 400, code: 'FORCE_PUSH_CONFIRM_REQUIRED' });
    }
    const expectedOid = typeof req.body?.expectedOid === 'string' ? req.body.expectedOid.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(expectedOid)) {
      throw new GitrailError('缺少或无效的远端 lease 提交。请重新打开安全强推确认窗口。', { status: 400, code: 'FORCE_PUSH_LEASE_REQUIRED' });
    }
    forceOptions.expectedOid = expectedOid;
    forceOptions.confirm = true;
  }
  const task = tasks.start({
    kind: 'sync', action, repo: root, remoteName: remoteName ? String(remoteName) : null,
    label: syncTaskLabel(action, remoteName),
    run: async (context) => withLockAbortable(root, context.signal, async () => {
      context.throwIfCancelled();
      const gitDir = await getGitDir(root);
      const commonDir = await getGitCommonDir(root);
      const artifacts = await snapshotGitArtifacts(gitDir, commonDir);
      try {
        context.setProgress(action === 'fetch' ? '正在获取远程引用…' : action === 'pull' ? '正在拉取远程更新…' : action === 'force-push' ? '正在安全强推当前分支…' : '正在推送提交…');
        if (action === 'force-push') {
          const preview = await getForcePushPreview(root);
          if (remoteName && preview.remoteName !== remoteName) {
            throw new GitrailError('安全强推只支持当前分支已配置的上游分支，不能推送到其他远程。', { status: 409, code: 'FORCE_PUSH_UPSTREAM_ONLY' });
          }
          if (preview.lease.oid !== forceOptions.expectedOid) {
            throw new GitrailError('远端跟踪状态在确认后发生了变化。为避免覆盖未确认的提交，本次安全强推已取消；请重新获取并确认。', { status: 409, code: 'FORCE_PUSH_LEASE_STALE' });
          }
          const token = await github.gitTokenForRepo(root, preview.remoteName);
          context.throwIfCancelled();
          return await syncRemote(root, action, null, { signal: context.signal, ...forceOptions, token, onPhase: (phase) => context.setPhase(phase) });
        }
        return await syncRemote(root, action, remoteName, { signal: context.signal, onPhase: (phase) => context.setPhase(phase) });

      } catch (error) {
        // Record-only: another Git process (terminal, IDE, linked worktree)
        // does not know about our in-memory lock. Never unlink files just
        // because they appeared during this task.
        try {
          const residual = await findNewGitArtifacts(artifacts, gitDir, commonDir);
          if (residual.length > 0) {
            console.warn('[gitrail] 同步任务结束后发现可能残留的 Git 锁/临时文件（未自动删除）：\n' + residual.join('\n'));
          }
        } catch {}
        throw error;
      }
    }),
  });
  res.status(202).json({ ok: true, taskId: task.id, task });
}));

app.get('/api/github/overview', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json(await github.overview(root, req.query.section));
}));

app.post('/api/github/session', wrap(async (req, res) => {
  const result = await github.connect(req.body?.token);
  res.json({ ok: true, auth: result.auth, rateLimit: result.rateLimit });
}));

app.post('/api/github/disconnect', wrap(async (req, res) => {
  const result = await github.disconnect();
  res.json({ ok: true, ...result });
}));

app.get('/api/github/branches', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json(await github.listRemoteBranches(root));
}));

app.post('/api/github/pulls', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.createPullRequest(root, {
    title: req.body?.title,
    body: req.body?.body,
    head: req.body?.head,
    base: req.body?.base,
    draft: Boolean(req.body?.draft),
  });
  res.json({ ok: true, ...result });
}));

app.get('/api/github/pulls/:number', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json({ ok: true, ...(await github.getPullRequestBundle(root, req.params.number)) });
}));

app.get('/api/github/pulls/:number/files', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json({ ok: true, ...(await github.listPullRequestFiles(root, req.params.number, { page: req.query.page, perPage: req.query.perPage })) });
}));

app.get('/api/github/pulls/:number/commits', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json({ ok: true, ...(await github.listPullRequestCommits(root, req.params.number, { page: req.query.page, perPage: req.query.perPage })) });
}));

app.get('/api/github/pulls/:number/reviews', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json({ ok: true, ...(await github.listPullRequestReviews(root, req.params.number, { page: req.query.page, perPage: req.query.perPage })) });
}));

app.get('/api/github/pulls/:number/comments', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json({ ok: true, ...(await github.listPullRequestComments(root, req.params.number, { page: req.query.page, perPage: req.query.perPage })) });
}));

app.get('/api/github/pulls/:number/threads', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json({ ok: true, ...(await github.listPullRequestThreads(root, req.params.number, { cursor: req.query.cursor, first: req.query.first })) });
}));

app.get('/api/github/pulls/:number/merge-readiness', wrap(async (req, res) => {
  await oauthStateReady;
  const root = await rootOf(req);
  res.json({ ok: true, ...(await github.getPullRequestMergeReadiness(root, req.params.number)) });
}));

app.post('/api/github/pulls/:number/reviews', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.createReview(root, req.params.number, {
    event: req.body?.event,
    body: req.body?.body,
    commitId: req.body?.commitId,
    comments: req.body?.comments,
  });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/comments', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.createPullRequestComment(root, req.params.number, { body: req.body?.body });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/review-comments', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.createReviewComment(root, req.params.number, {
    body: req.body?.body,
    commitId: req.body?.commitId,
    filePath: req.body?.filePath,
    line: req.body?.line,
    side: req.body?.side,
    startLine: req.body?.startLine,
    startSide: req.body?.startSide,
  });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/review-comments/:commentId/replies', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.replyReviewComment(root, req.params.number, req.params.commentId, { body: req.body?.body });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/threads/:threadId/resolve', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.setReviewThreadResolved(root, req.params.number, req.params.threadId, { resolved: req.body?.resolved });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/merge', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.mergePullRequest(root, req.params.number, { method: req.body?.method, sha: req.body?.sha });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/state', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.setPullRequestState(root, req.params.number, { state: req.body?.state });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/draft', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.setPullRequestDraft(root, req.params.number, { draft: req.body?.draft });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/pulls/:number/delete-head-branch', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.deletePullRequestHeadBranch(root, req.params.number);
  res.json({ ok: true, ...result });
}));

app.post('/api/github/push', wrap(async (req, res) => {
  const result = await mutate(req, (root) => github.pushCurrentBranch(root));
  res.json({ ok: true, ...result });
}));

app.post('/api/github/publish', wrap(async (req, res) => {
  const result = await mutate(req, (root) => github.publishRepository(root, {
    name: req.body?.name,
    description: req.body?.description,
    private: Boolean(req.body?.private),
  }));
  res.json({ ok: true, ...result });
}));

app.post('/api/github/releases', wrap(async (req, res) => {
  const root = await rootOf(req);
  const result = await github.createRelease(root, {
    tagName: req.body?.tagName,
    name: req.body?.name,
    body: req.body?.body,
    prerelease: Boolean(req.body?.prerelease),
    draft: Boolean(req.body?.draft),
    targetCommitish: req.body?.targetCommitish,
  });
  res.json({ ok: true, ...result });
}));

app.post('/api/github/oauth/start', wrap(async (req, res) => {
  await oauthStateReady;
  const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
  const flow = await github.startDeviceAuthorization(clientId ? { clientId } : {});
  if (clientId) await rememberOAuthClientId(clientId).catch(() => {});
  res.json({ ok: true, ...flow });
}));

app.post('/api/github/oauth/poll', wrap(async (req, res) => {
  const result = await github.pollDeviceAuthorization(String(req.body?.flowId || ''));
  res.json({ ok: true, ...result });
}));

app.post('/api/github/oauth/cancel', wrap(async (req, res) => {
  const result = await github.cancelDeviceAuthorization(String(req.body?.flowId || ''));
  res.json({ ok: true, ...result });
}));

registerGitHubIssueRoutes(app, { wrap, rootOf, github });
registerGitHubChecksRoutes(app, { wrap, rootOf, github, oauthStateReady });

app.post('/api/stashes/create', wrap(async (req, res) => {
  const result = await mutate(req, (root) => createStash(root, { message: req.body?.message, includeUntracked: Boolean(req.body?.includeUntracked) }));
  res.json({ ok: true, ...result });
}));

app.post('/api/stashes/action', wrap(async (req, res) => {
  const result = await mutate(req, (root) => stashAction(root, req.body?.ref, req.body?.action, req.body?.expectedHash));
  res.json({ ok: true, ...result });
}));

registerRecoveryRoutes(app, { wrap, rootOf, mutate });
registerWorktreeRoutes(app, { wrap, rootOf, mutate });
registerSubmoduleRoutes(app, { wrap, rootOf, mutate });
registerLfsRoutes(app, { wrap, rootOf, tasks, withLockAbortable });


app.post('/api/repos/forget', wrap(async (req, res) => {
  const recents = await forgetRepo(String(req.body?.path || ''));
  res.json({ ok: true, recents });
}));

app.get('/api/settings/identity', wrap(async (req, res) => {
  res.json(await getGitIdentity(req.query?.path));
}));

app.post('/api/settings/identity', wrap(async (req, res) => {
  res.json(await mutate(req, (root) => saveGitIdentity(root, { name: req.body?.name, email: req.body?.email })));
}));

app.post('/api/fs/pick-directory', wrap(async (req, res) => {
  const initialPath = req.body?.initialPath;
  if (initialPath !== undefined && initialPath !== null && typeof initialPath !== 'string') {
    throw new GitrailError('初始目录参数无效。', { code: 'INVALID_INITIAL_PATH' });
  }
  res.json(await pickDirectory({ initialPath: typeof initialPath === 'string' ? initialPath : '' }));
}));

app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在。', code: 'NOT_FOUND' }));

const distDir = path.join(APP_ROOT, 'dist');
let bundledAssetKeys = [];
if (IS_SEA && seaModule && typeof seaModule.getAssetKeys === 'function') {
  try { bundledAssetKeys = seaModule.getAssetKeys(); } catch { bundledAssetKeys = []; }
}
const hasBundledUi = IS_SEA && bundledAssetKeys.includes('index.html');

// Two checkouts (or a checkout and an EXE) can have the same version. Capture
// the running build once, before later edits to the files on disk.
function instanceFingerprint() {
  const hash = createHash('sha256').update(JSON.stringify([APP_VERSION, IS_SEA, process.execPath, APP_ROOT, DATA_DIR, defaultRepo]));
  if (IS_SEA) {
    const { size, mtimeMs } = fs.statSync(process.execPath);
    hash.update(size + ':' + mtimeMs);
    if (hasBundledUi) hash.update(Buffer.from(seaModule.getAsset('index.html')));
  } else {
    const dir = path.resolve(path.dirname(process.argv[1]), '..', 'server');
    for (const name of fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort()) {
      hash.update(name).update(fs.readFileSync(path.join(dir, name)));
    }
    const html = path.join(distDir, 'index.html');
    if (fs.existsSync(html)) hash.update(fs.readFileSync(html));
  }
  return hash.digest('hex');
}
const instanceId = devMode ? null : instanceFingerprint();

function sendBundledAsset(res, key, asset) {
  const ext = path.extname(key).toLowerCase();
  const contentTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8',
    '.woff2': 'font/woff2',
    '.json': 'application/json; charset=utf-8',
  };
  res.setHeader('Content-Type', contentTypes[ext] || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', key.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
  res.status(200).send(asset);
}

if (devMode) {
  app.get('/', (_req, res) => res.type('text/plain').send('Gitrail 开发接口已启动。请打开终端显示的 Vite 前端地址。'));
} else if (hasBundledUi) {
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api')) return next();
    let key;
    try { key = decodeURIComponent(req.path).replace(/^\/+/, ''); } catch { return res.status(400).type('text/plain').send('Bad request'); }
    if (!key) key = 'index.html';
    if (key.includes('..') || key.includes('\\') || key.includes('\0')) return next();
    let assetKey = key;
    let asset = null;
    try { asset = seaModule.getAsset(assetKey); } catch { asset = null; }
    if (!asset) {
      if (path.extname(key)) return res.status(404).type('text/plain; charset=utf-8').send('Not found');
      assetKey = 'index.html';
      try { asset = seaModule.getAsset(assetKey); } catch { asset = null; }
    }
    if (!asset) return next();
    return sendBundledAsset(res, assetKey, Buffer.from(asset));
  });
} else if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir, { index: false, maxAge: 'no-cache' }));
  app.use((req, res, next) => {
    if (req.path.startsWith('/assets/')) return res.status(404).type('text/plain').send('Not found');
    // A hidden parent of the install directory is not a requested dotfile.
    if (req.method === 'GET' && !req.path.startsWith('/api')) return res.sendFile('index.html', { root: distDir });
    return next();
  });
} else {
  app.get('/', (req, res) => res.status(200).type('text/plain; charset=utf-8').send('Gitrail API 正在运行。请先执行 npm run build，或使用 npm run dev 启动前端。'));
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (res.destroyed) return;
  if (!req.complete) res.setHeader('Connection', 'close');
  if (err instanceof GitrailError) {
    const message = sanitizeErrorText(err.message || '操作失败。', { maxLength: 1000, secrets: [sessionToken] }) || '操作失败。';
    const detail = err.detail == null ? null : (sanitizeErrorText(err.detail, { maxLength: 2000, secrets: [sessionToken] }) || null);
    return res.status(err.status || 400).json({ error: message, code: err.code || 'GIT_ERROR', detail });
  }
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: '请求内容不是有效的 JSON。', code: 'BAD_JSON' });
  if (err?.type === 'entity.too.large') {
    const isAsset = req.path === '/api/github/releases/assets';
    return res.status(413).json({
      error: isAsset ? '产物文件超过 512 MB 的上限，请压缩或拆分后再上传。' : '请求内容过大。',
      code: isAsset ? 'RELEASE_ASSET_TOO_LARGE' : 'PAYLOAD_TOO_LARGE',
      detail: null,
    });
  }
  if (err?.code === 'ENOENT') return res.status(404).json({ error: '路径不存在。', code: 'PATH_NOT_FOUND' });
  if (err?.status === 400 || err?.statusCode === 400) return res.status(400).json({ error: '请求格式无效。', code: 'BAD_REQUEST', detail: null });
  console.error('[gitrail] unexpected error', sanitizeErrorText(err?.stack || err?.message || String(err), { maxLength: 8000, secrets: [sessionToken] }));
  return res.status(500).json({ error: '服务器内部错误，请稍后重试。', code: 'INTERNAL_ERROR', detail: null });
});

async function existingGitrailInfo(candidatePort) {
  try {
    const response = await fetch('http://127.0.0.1:' + candidatePort + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(1200) });
    if (!response.ok) return null;
    const data = await response.json();
    return data && data.name === 'Gitrail' ? data : null;
  } catch { return null; }
}

function listenOnce(candidatePort) {
  return new Promise((resolve, reject) => {
    const candidate = app.listen(candidatePort, '127.0.0.1');
    const onError = (error) => { candidate.removeListener('listening', onListening); reject(error); };
    const onListening = () => { candidate.removeListener('error', onError); resolve(candidate); };
    candidate.once('error', onError);
    candidate.once('listening', onListening);
  });
}

function openBrowser(url) {
  if (noOpen || !autoOpen) return;
  try {
    const command = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/d', '/c', 'start', '', url] : [url];
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* Browser opening is a convenience; the URL is printed above. */ }
}

async function startServer() {
  const firstPort = port;
  const candidates = portExplicit ? [firstPort] : Array.from({ length: 21 }, (_, index) => firstPort + index);
  let lastError = null;
  for (let index = 0; index < candidates.length; index++) {
    const candidatePort = candidates[index];
    try {
      await listenOnce(candidatePort);
      const url = 'http://127.0.0.1:' + candidatePort;
      console.log('');
      console.log('  Gitrail ' + APP_VERSION + ' · 本地 Git 工作台');
      console.log('  ────────────────────────────────────────────');
      console.log((devMode ? '  开发接口 ' : IS_SEA ? '  独立版   ' : '  源码版   ') + url);
      console.log('  数据目录 ' + DATA_DIR);
      if (defaultRepo) console.log('  默认仓库 ' + defaultRepo);
      if (candidatePort !== firstPort) console.log('  端口 ' + firstPort + ' 已被占用，已自动改用 ' + candidatePort + '。');
      console.log('  关闭此窗口或按 Ctrl+C 可停止服务。');
      console.log('');
      openBrowser(url);
      return url;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EADDRINUSE') break;
      if (!portExplicit && instanceId) {
        const existing = await existingGitrailInfo(candidatePort);
        if (existing?.instanceId === instanceId && existing.version === APP_VERSION && existing.bundled === IS_SEA) {
          const url = 'http://127.0.0.1:' + candidatePort;
          console.log('当前构建的 Gitrail 已在运行，使用 ' + url);
          openBrowser(url);
          return url;
        }
      }
    }
  }
  console.error('[gitrail] 无法启动服务：' + (lastError && lastError.message ? lastError.message : '未知错误'));
  if (lastError && lastError.code === 'EADDRINUSE') console.error('端口 ' + firstPort + ' 已被其他程序占用。可使用 --port 指定另一个端口。');
  process.exitCode = 1;
}

process.on('SIGINT', () => { console.log(''); console.log('Gitrail 已停止。'); process.exit(0); });
export const serverReady = startServer();
