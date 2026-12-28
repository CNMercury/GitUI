import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const SANDBOX = path.join(ROOT, '.ui-sandbox', 'w2-lfs');
const repoPath = path.join(SANDBOX, 'repo');
const realFetch = globalThis.fetch.bind(globalThis);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
async function waitFor(predicate, timeout = 20000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await predicate()) return; } catch { /* DOM may be updating */ }
    await sleep(70);
  }
  throw new Error('waitFor timeout: ' + label);
}
let uiSessionToken = null;
async function authHeaders() {
  if (uiSessionToken === null) {
    try { const response = await realFetch(BASE + '/api/bootstrap'); uiSessionToken = response.ok ? ((await response.json()).sessionToken || '') : ''; } catch { uiSessionToken = ''; }
  }
  return uiSessionToken ? { 'X-Gitrail-Token': uiSessionToken } : {};
}
async function apiGet(endpoint) {
  const response = await realFetch(BASE + '/api' + endpoint);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'API GET failed');
  return data;
}
async function apiPost(endpoint, body) {
  const response = await realFetch(BASE + '/api' + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders()) }, body: JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}

function makeContent(seed, length) {
  const buffer = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) buffer[index] = (index * 31 + seed * 17) & 255;
  return buffer;
}
function pointerFor(content) {
  return 'version https://git-lfs.github.com/spec/v1\noid sha256:' + crypto.createHash('sha256').update(content).digest('hex') + '\nsize ' + content.length + '\n';
}
function rawGit(cwd, args, env = {}) {
  return spawnSync('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true });
}
function gitOk(cwd, args, env = {}) {
  const result = rawGit(cwd, args, env);
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + result.stderr);
  return result.stdout;
}
function fileAt(rel) { return path.join(repoPath, ...rel.split('/')); }

async function createLfsServer() {
  const objects = new Map();
  const state = { batchHits: 0, objectHits: 0, sockets: new Set(), slow: null, uploadAttempts: 0 };
  const server = http.createServer((req, res) => {
    state.sockets.add(req.socket);
    req.socket.once('close', () => state.sockets.delete(req.socket));
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'POST' && req.url.endsWith('/info/lfs/objects/batch')) {
        state.batchHits += 1;
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { data = {}; }
        if (data.operation && data.operation !== 'download') state.uploadAttempts += 1;
        const requested = Array.isArray(data.objects) ? data.objects : [];
        const batchObjects = requested.map((item) => {
          const content = objects.get(item.oid);
          if (!content) return { oid: item.oid, size: item.size, error: { code: 404, message: 'Object does not exist' } };
          const href = 'http://127.0.0.1:' + server.address().port + '/objects/' + item.oid;
          return { oid: item.oid, size: content.length, authenticated: false, actions: { download: { href, header: {} } } };
        });
        const payload = JSON.stringify({ transfer: 'basic', objects: batchObjects });
        res.writeHead(200, { 'Content-Type': 'application/vnd.git-lfs+json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/objects/')) {
        const oid = req.url.slice('/objects/'.length).split('?')[0];
        const content = objects.get(oid);
        state.objectHits += 1;
        if (!content) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': content.length });
        const slow = state.slow;
        if (!slow) { res.end(content); return; }
        let offset = 0;
        const timer = setInterval(() => {
          if (offset >= content.length) { clearInterval(timer); res.end(); return; }
          res.write(content.subarray(offset, offset + slow.chunkSize));
          offset += slow.chunkSize;
        }, slow.delayMs);
        res.on('close', () => clearInterval(timer));
        return;
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server, objects, state,
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/repo.git',
    add(file) { objects.set(crypto.createHash('sha256').update(file.content).digest('hex'), file.content); },
    async close() { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); },
  };
}

const files = [
  { path: 'data.bin', content: makeContent(21, 160 * 1024) },
  { path: 'local.bin', content: makeContent(22, 12 * 1024) },
];
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(repoPath, { recursive: true });
const emptyGlobal = path.join(SANDBOX, 'empty.gitconfig');
fs.writeFileSync(emptyGlobal, '');
const gitEnv = { GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: '1' };
gitOk(repoPath, ['init', '-b', 'main'], gitEnv);
gitOk(repoPath, ['config', 'user.name', 'LFS UI Test'], gitEnv);
gitOk(repoPath, ['config', 'user.email', 'lfs-ui@example.invalid'], gitEnv);
gitOk(repoPath, ['config', 'core.autocrlf', 'false'], gitEnv);
fs.writeFileSync(path.join(repoPath, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
for (const file of files) fs.writeFileSync(fileAt(file.path), pointerFor(file.content));
gitOk(repoPath, ['add', '.'], gitEnv);
gitOk(repoPath, ['commit', '-m', 'add lfs ui fixtures'], gitEnv);

const mock = await createLfsServer();
for (const file of files) mock.add(file);
gitOk(repoPath, ['remote', 'add', 'origin', mock.baseUrl], gitEnv);

let window;
const errors = [];
let forceUnavailable = false;
const lfsPostCalls = [];
const unavailablePayload = {
  available: false, version: null, code: 'LFS_NOT_INSTALLED',
  message: '未检测到 Git LFS（git-lfs）。请先在本机安装 git-lfs 并确保它在 PATH 中，然后重新检测；Gitrail 不会自动下载或安装依赖。',
  checkedAt: new Date().toISOString(), limit: 200, patterns: [], patternsTruncated: false, files: [], missing: [],
  missingTruncated: false, truncated: false, summary: { patterns: 0, files: 0, downloaded: 0, missing: 0 }, remotes: [], warnings: [],
};

try {
  let serverAvailable = false;
  try { serverAvailable = Boolean((await apiGet('/lfs/status?path=' + encodeURIComponent(repoPath))).available); } catch { serverAvailable = false; }
  console.log('LFS UI test:', serverAvailable ? 'real git-lfs flow + missing dependency state' : 'missing dependency state only (server has no git-lfs)');

  const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
  const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
  window = new Window({ url: BASE + '/#/timeline', width: 1440, height: 1000 });
  window.document.body.innerHTML = '<div id="root"></div>';
  window.document.documentElement.dataset.theme = 'light';
  window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  window.scrollTo = () => {};
  if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
  if (window.HTMLDialogElement) {
    window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  }
  window.localStorage.setItem('gitrail.lastRepo', repoPath);
  window.localStorage.setItem('gitrail.theme', 'light');
  const fetchWrapper = async (input, init) => {
    const raw = typeof input === 'string' ? input : input.url;
    const url = new URL(raw, BASE);
    const method = (init?.method || 'GET').toUpperCase();
    if (url.pathname === '/api/lfs/status' && forceUnavailable) {
      return new Response(JSON.stringify(unavailablePayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname.startsWith('/api/lfs/') && method === 'POST') {
      const headers = new Headers(init?.headers);
      lfsPostCalls.push({ path: url.pathname, token: headers.get('X-Gitrail-Token') });
    }
    return realFetch(url.toString(), init);
  };
  const globals = {
    window, document: window.document, navigator: window.navigator, location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage, HTMLElement: window.HTMLElement, Element: window.Element,
    Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, InputEvent: window.InputEvent,
    CustomEvent: window.CustomEvent, FormData: window.FormData, File: window.File, Blob: window.Blob, FileReader: window.FileReader,
    DOMParser: window.DOMParser, XMLHttpRequest: window.XMLHttpRequest, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0), cancelAnimationFrame: (id) => clearTimeout(id),
    matchMedia: window.matchMedia, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, Image: window.Image,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLDialogElement: window.HTMLDialogElement, HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment, NodeList: window.NodeList, HTMLCollection: window.HTMLCollection,
    Range: window.Range, fetch: fetchWrapper,
  };
  for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
  window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
  process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?lfs-ui=' + Date.now());
  await waitFor(() => Array.from(document.querySelectorAll('.nav-item')).some((item) => (item.textContent || '').includes('Git LFS')), 20000, 'sidebar has Git LFS entry');
  const nav = Array.from(document.querySelectorAll('.nav-item')).find((item) => (item.textContent || '').includes('Git LFS'));
  nav.click();
  await waitFor(() => Boolean(document.querySelector('.lfs-page')), 15000, 'LFS page visible');
  ok(document.querySelector('.nav-item.is-active')?.textContent.includes('Git LFS'), 'Git LFS navigation is active');

  if (!serverAvailable) {
    await waitFor(() => Boolean(document.querySelector('.lfs-missing')), 15000, 'missing dependency state visible');
    const text = document.querySelector('.lfs-missing').textContent;
    ok(text.includes('尚未检测到 Git LFS') && text.includes('不会自动下载或安装依赖'), 'missing git-lfs has an explicit non-installing notice');
    equal(document.querySelector('#lfs-remote'), null, 'remote selector is hidden when git-lfs is missing');
    ok(!Array.from(document.querySelectorAll('button')).some((button) => (button.textContent || '').includes('获取缺失对象')), 'fetch action is absent when git-lfs is missing');
  } else {
    await waitFor(() => Boolean(document.querySelector('.lfs-overview')), 20000, 'LFS status overview loaded');
    ok(document.querySelector('.lfs-overview').textContent.includes('缺少 2 个 LFS 对象'), 'overview reports two missing objects');
    const stats = Array.from(document.querySelectorAll('.lfs-stats dd')).map((node) => node.textContent.trim());
    equal(stats.length, 4, 'four status stats are shown');
    equal(stats[1], '1', 'one tracking pattern is shown');
    equal(stats[2], '2', 'two LFS files are shown');
    equal(stats[3], '2', 'two missing objects are shown');
    ok(Array.from(document.querySelectorAll('.lfs-pattern code')).some((node) => node.textContent === '*.bin'), 'tracking pattern is rendered');
    equal(document.querySelectorAll('.lfs-panel[aria-labelledby="lfs-missing-title"] .lfs-row').length, 2, 'missing list renders both rows');
    equal(document.querySelectorAll('.lfs-panel[aria-labelledby="lfs-files-title"] .lfs-row').length, 2, 'tracked files list renders both rows');

    // 1 · fetch progress + cancel
    mock.state.slow = { delayMs: 65, chunkSize: 4096 };
    const fetchButton = () => Array.from(document.querySelectorAll('.lfs-actions__buttons button')).find((button) => (button.textContent || '').includes('获取缺失对象'));
    ok(fetchButton() && !fetchButton().disabled, 'fetch missing objects button is available');
    fetchButton().click();
    await waitFor(() => Boolean(document.querySelector('.lfs-task')), 10000, 'LFS task progress panel appears');
    await waitFor(() => (document.querySelector('.lfs-task')?.textContent || '').includes('正在下载 LFS 对象'), 15000, 'download progress text appears');
    ok((document.querySelector('.lfs-task')?.textContent || '').includes('%'), 'download progress includes a percentage');
    await waitFor(() => Boolean(document.querySelector('.lfs-task__cancel')), 5000, 'cancel button appears');
    document.querySelector('.lfs-task__cancel').click();
    await waitFor(() => !document.querySelector('.lfs-task'), 15000, 'task panel disappears after cancel');
    await waitFor(() => document.body.textContent.includes('已取消 Git LFS 获取'), 8000, 'cancel toast appears');
    await waitFor(() => Boolean(document.querySelector('.lfs-overview')) && document.querySelector('.lfs-overview').textContent.includes('缺少 2 个 LFS 对象'), 15000, 'missing objects remain after cancel');
    mock.state.slow = null;
    console.log('fetch progress and cancel flow passed');

    // 2 · fetch completes, then safe pull replaces only clean pointers
    fetchButton().click();
    await waitFor(() => document.body.textContent.includes('Git LFS 对象获取完成'), 20000, 'fetch success toast appears');
    await waitFor(() => document.querySelector('.lfs-overview').textContent.includes('所有 LFS 对象都已在本地'), 15000, 'overview reports all objects present');
    await waitFor(() => document.querySelectorAll('.lfs-pill--ok').length >= 2, 10000, 'downloaded pills appear');
    fs.writeFileSync(fileAt('local.bin'), 'local edits must stay untouched\n');
    const pullButton = Array.from(document.querySelectorAll('.lfs-actions__buttons button')).find((button) => (button.textContent || '').includes('拉取并检出'));
    ok(pullButton && !pullButton.disabled, 'pull and checkout button is available');
    pullButton.click();
    await waitFor(() => Boolean(document.querySelector('dialog[open]')) && document.querySelector('dialog[open]').textContent.includes('拉取并检出 LFS 文件？'), 5000, 'pull confirmation modal appears');
    const confirmButton = Array.from(document.querySelectorAll('dialog[open] .modal__actions button')).find((button) => (button.textContent || '').includes('拉取并检出'));
    ok(confirmButton, 'confirmation modal has a pull action');
    confirmButton.click();
    await waitFor(() => !document.querySelector('dialog[open]'), 8000, 'confirmation modal closes');
    await waitFor(() => document.body.textContent.includes('Git LFS 拉取完成'), 20000, 'pull success toast appears');
    await waitFor(() => fs.readFileSync(fileAt('data.bin')).equals(files[0].content), 10000, 'clean pointer is checked out');
    equal(fs.readFileSync(fileAt('local.bin'), 'utf8'), 'local edits must stay untouched\n', 'locally modified file is preserved by pull');
    await waitFor(() => { const rows = Array.from(document.querySelectorAll('.lfs-panel[aria-labelledby="lfs-files-title"] .lfs-row')); return rows.length === 2 && rows.some((row) => row.textContent.includes('local.bin') && row.textContent.includes('已下载')); }, 15000, 'files list refreshes after pull');
    console.log('fetch completion and safe pull flow passed');

    // 3 · missing dependency UI state (API response mocked in the page fetch layer)
    forceUnavailable = true;
    await waitFor(() => {
      const button = Array.from(document.querySelectorAll('.page-header__actions button')).find((candidate) => (candidate.textContent || '').includes('刷新'));
      return Boolean(button) && !button.disabled;
    }, 15000, 'refresh action becomes enabled after the pull reload');
    const refreshButton = Array.from(document.querySelectorAll('.page-header__actions button')).find((button) => (button.textContent || '').includes('刷新'));
    ok(refreshButton, 'refresh action exists');
    refreshButton.click();
    await waitFor(() => Boolean(document.querySelector('.lfs-missing')), 10000, 'missing dependency state appears');
    const missingText = document.querySelector('.lfs-missing').textContent;
    ok(missingText.includes('尚未检测到 Git LFS') && missingText.includes('不会自动下载或安装依赖'), 'missing dependency guidance is explicit and does not auto-install');
    equal(document.querySelector('#lfs-remote'), null, 'remote selector is absent in missing state');
    ok(!Array.from(document.querySelectorAll('.lfs-actions__buttons button')).some((button) => (button.textContent || '').includes('获取缺失对象')), 'fetch button is absent in missing state');
    forceUnavailable = false;
    const redetectButton = Array.from(document.querySelectorAll('.lfs-missing button')).find((button) => (button.textContent || '').includes('重新检测'));
    ok(redetectButton, 'redetect button exists');
    redetectButton.click();
    await waitFor(() => Boolean(document.querySelector('.lfs-overview')) && !document.querySelector('.lfs-missing'), 15000, 'redetect returns to the ready state');
    console.log('missing dependency UI state passed');

    ok(lfsPostCalls.length >= 2, 'LFS write requests were sent');
    ok(lfsPostCalls.every((call) => typeof call.token === 'string' && call.token.length >= 32), 'every LFS write request carries X-Gitrail-Token');
    equal(mock.state.uploadAttempts, 0, 'UI flow never uploads LFS objects');
    await waitFor(() => mock.state.sockets.size === 0, 8000, 'mock LFS connections closed');
  }

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('W2_LFS_UI_OK checks=' + checks);
} catch (error) {
  console.error('W2 LFS UI ERROR', error.stack || error);
  if (window) console.error('BODY', window.document.body.textContent.replace(/\s+/g, ' ').slice(0, 2400));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
} finally {
  try { await mock.close(); } catch {}
}