#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.A11Y_OUT || path.join(ROOT, '.chrome-probe', 'w7-a11y');
const AXE_PATH = path.join(ROOT, 'scripts', 'vendor', 'axe.min.js');
const BASELINE_PATH = path.join(ROOT, 'scripts', 'a11y-baseline.json');
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE_VERSION = '4.14.1';
// 这些场景沿用接入前的非 W7 组件基线；W7 自有的设置、欢迎、侧栏、错误记录、详情壳必须为 0。
const BASELINE_ALLOWED = new Set(['timeline-1280', 'timeline-640-200pct', 'detail-open-640-200pct']);
const BASELINE_SCOPE_NOTE = '仅记录其他工作流负责的既有规则；新出现的 axe 违规必须失败';
const UPDATE_BASELINE = process.argv.includes('--update-baseline');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const axeSource = fs.readFileSync(AXE_PATH, 'utf8');
let checks = 0;
let serverRef = null;
let chromeRef = null;
let cdpRef = null;
let tempRoot = null;
const axeResults = new Map();
const screenshots = [];

function log(message) { console.log('[W7 a11y] ' + message); }
function pass(message) { checks += 1; console.log('  ✓ ' + message); }
function check(condition, message) { assert.ok(condition, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('找不到 Chrome/Edge，可通过 CHROME_PATH 指定可执行文件。');
  return found;
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGTERM');
  } catch { /* 清理时容错 */ }
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...extraEnv }, encoding: 'utf8', windowsHide: true }).trim();
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const address = server.address(); server.close(() => resolve(address.port)); });
  });
}

function buildUi() {
  log('运行 TypeScript 检查与 UI 构建');
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], { cwd: ROOT, stdio: 'inherit' });
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-ui.mjs')], { cwd: ROOT, stdio: 'inherit' });
}

function createFixture(root) {
  fs.mkdirSync(root, { recursive: true });
  const emptyGlobal = path.join(root, 'empty.gitconfig');
  fs.writeFileSync(emptyGlobal, '');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
  process.env.GIT_TERMINAL_PROMPT = '0';
  const primary = path.join(root, 'w7-primary-repo');
  const cloneSource = path.join(root, 'w7-clone-source.git');
  const cloneTarget = path.join(root, 'w7-cloned-repo');
  fs.mkdirSync(primary, { recursive: true });
  git(primary, ['init', '-b', 'main']);
  git(primary, ['config', 'user.name', 'W7 Tester']);
  git(primary, ['config', 'user.email', 'w7.tester@example.com']);
  git(primary, ['config', 'commit.gpgsign', 'false']);
  const commits = [
    { file: 'README.md', content: '# Gitrail W7 Fixture\n\n用于真实浏览器可访问性回归。\n', message: 'docs: 初始化 W7 夹具' },
    { file: 'src/app.txt', content: 'welcome\n', message: 'feat: 添加欢迎文案' },
    { file: 'src/app.txt', content: 'welcome\nsettings\n', message: 'feat: 调整导航文案' },
    { file: 'notes.md', content: '发布前检查：键盘、缩放、反馈。\n', message: 'docs: 整理发布说明' },
  ];
  commits.forEach((entry, index) => {
    const file = path.join(primary, entry.file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entry.content, 'utf8');
    git(primary, ['add', entry.file]);
    const stamp = new Date(Date.UTC(2026, 0, 2 + index, 8, 0, 0)).toISOString();
    git(primary, ['commit', '-m', entry.message], { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp });
  });
  git(root, ['clone', '--bare', primary, cloneSource]);
  git(primary, ['remote', 'add', 'origin', path.join(root, 'missing-remote.git')]);
  return { primary, cloneSource, cloneTarget, emptyGlobal };
}

async function startServer(port, dataDir) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), '--port', String(port), '--no-open'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), GITRAIL_DATA_DIR: dataDir, GITRAIL_NO_OPEN: '1' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  const collect = (chunk) => { logs = (logs + chunk).slice(-30000); };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', collect); child.stderr.on('data', collect);
  return { child, logs: () => logs };
}

async function waitForServer(base, getLogs) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { const response = await fetch(base + '/api/health'); if (response.ok) return; } catch { /* 尚未监听 */ }
    await sleep(200);
  }
  throw new Error('隔离服务未就绪：\n' + getLogs());
}

class Cdp {
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.pending = new Map(); this.pageErrors = [];
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const pending = this.pending.get(msg.id);
        if (pending) { this.pending.delete(msg.id); msg.error ? pending.reject(new Error(JSON.stringify(msg.error))) : pending.resolve(msg.result); }
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.pageErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'unknown page exception');
      }
    };
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    return new Cdp(ws);
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq; this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate failed');
    return result.result?.value;
  }
  async waitFor(expression, timeout = 20000, label = expression) {
    const started = Date.now(); let lastError = '';
    while (Date.now() - started < timeout) {
      try { if (await this.eval(expression)) return; } catch (error) { lastError = String(error.message || error); }
      await sleep(100);
    }
    throw new Error('等待超时：' + label + (lastError ? '；' + lastError : ''));
  }
  async key(key, modifiers = 0) {
    const codes = { Tab: 9, Enter: 13, Escape: 27, ArrowRight: 39, ArrowLeft: 37, ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35 };
    const code = codes[key] ?? key.toUpperCase().charCodeAt(0);
    const params = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    await sleep(45);
  }
  async focus(selector) {
    const ok = await this.eval('(()=>{const el=document.querySelector(' + JSON.stringify(selector) + '); if(!el) return false; el.focus(); return document.activeElement===el;})()');
    check(ok, '无法聚焦元素：' + selector);
  }
  close() { try { this.ws.close(); } catch { /* 已关闭 */ } }
}

async function launchChrome(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const executable = findChrome();
  const child = spawn(executable, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profileDir, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let port = 0;
  for (let i = 0; i < 150 && !port; i += 1) {
    try { port = Number(fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim()); } catch { /* 等 Chrome 启动 */ }
    if (!port) await sleep(100);
  }
  if (!port) { killTree(child); throw new Error('Chrome 调试端口未就绪。'); }
  let targets = [];
  for (let i = 0; i < 30 && !targets.some((item) => item.type === 'page'); i += 1) {
    try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); } catch { /* 等目标出现 */ }
    if (!targets.some((item) => item.type === 'page')) await sleep(100);
  }
  const page = targets.find((item) => item.type === 'page');
  if (!page) { killTree(child); throw new Error('未找到 Chrome 页面目标。'); }
  const cdp = await Cdp.connect(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  return { child, cdp };
}

async function setViewport(width, height = 900, deviceScaleFactor = 1) {
  await cdpRef.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false, screenWidth: width * deviceScaleFactor, screenHeight: height * deviceScaleFactor });
  await sleep(160);
}

async function reloadPage() {
  const token = '__w7_reload_' + Date.now() + '_' + Math.random().toString(36).slice(2);
  await cdpRef.eval('window[' + JSON.stringify(token) + '] = 1');
  await cdpRef.send('Page.reload', { ignoreCache: true });
  await cdpRef.waitFor('!(' + JSON.stringify(token) + ' in window) && document.readyState !== "loading"', 30000, '页面 reload');
  await sleep(250);
}

async function navigate(url, selector) {
  await cdpRef.send('Page.navigate', { url });
  await sleep(150);
  if (selector) await cdpRef.waitFor('Boolean(document.querySelector(' + JSON.stringify(selector) + '))', 30000, '页面 ' + selector);
  await sleep(250);
}

async function goHash(hash, selector, settle = 350) {
  await cdpRef.eval('location.hash = ' + JSON.stringify(hash));
  await sleep(90);
  if (selector) await cdpRef.waitFor('Boolean(document.querySelector(' + JSON.stringify(selector) + '))', 25000, '页面 ' + hash);
  await sleep(settle);
}

async function setInput(selector, value) {
  const expression = "(()=>{const el=document.querySelector(" + JSON.stringify(selector) + "); if(!el) throw new Error('missing input'); const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(el," + JSON.stringify(value) + "); el.dispatchEvent(new Event('input',{bubbles:true})); return el.value;})()";
  return await cdpRef.eval(expression);
}

async function checkNoOverflow(label) {
  const info = await cdpRef.eval("(()=>{const w=innerWidth; const d=document.documentElement; const b=document.body; const max=Math.max(d.scrollWidth,b.scrollWidth); if(max<=w+1) return {ok:true,w,max}; const offenders=[]; for(const e of document.querySelectorAll('body *')){ const s=getComputedStyle(e); if(s.display==='none'||s.visibility==='hidden') continue; const r=e.getBoundingClientRect(); if(r.width<=0||r.height<=0) continue; if(r.right>w+1 && !e.closest('.diff-scroll,.tracking-table-wrap,.table-scroll')){ offenders.push({tag:e.tagName.toLowerCase(),cls:String(e.className||'').slice(0,90),left:Math.round(r.left),right:Math.round(r.right)}); if(offenders.length>=8) break; } } return {ok:false,w,max,offenders};})()");
  assert.ok(info.ok, '水平溢出 ' + label + '：' + JSON.stringify(info));
  checks += 1;
  return info;
}

async function checkChangesViewport(repo) {
  // Only the last line is wide. In a windowed diff it starts outside the DOM.
  for (const count of [1, 150, 1200]) {
    const lines = count === 1 ? 'short' : 'line\n'.repeat(count - 1) + 'wide line '.repeat(32);
    fs.writeFileSync(path.join(repo, 'change-' + count + '.txt'), lines + '\n');
  }
  await setViewport(1366, 768);
  await goHash('#/changes', '.file-row');
  let baseline;
  for (const count of [1, 150, 1200, 1]) {
    const file = 'change-' + count + '.txt';
    const selector = JSON.stringify('.file-row[title="' + file + '"]');
    await cdpRef.waitFor('document.querySelector(' + selector + ') !== null');
    await cdpRef.eval('document.querySelector(' + selector + ').click()');
    await cdpRef.waitFor(`document.querySelector('.diff-panel__path strong')?.title === '${file}'
      && !!document.querySelector('.diff-panel__body[aria-busy=false] .diff-line--add')`);
    const result = await cdpRef.eval(`(() => {
      const panel = document.querySelector('.diff-panel');
      const scroller = panel.querySelector('.diff-window__viewport') || panel.querySelector('.diff-panel__body');
      const rect = scroller.getBoundingClientRect();
      const initial = [scroller.scrollLeft, scroller.scrollTop];
      scroller.scrollLeft = 120;
      return {
        size: [document.documentElement.scrollHeight, document.documentElement.scrollWidth, panel.offsetHeight],
        initial, left: scroller.scrollLeft, top: scroller.scrollTop,
        inside: rect.bottom <= innerHeight && rect.bottom <= panel.getBoundingClientRect().bottom,
        vertical: scroller.scrollHeight > scroller.clientHeight
      };
    })()`);
    baseline ??= result.size;
    equal(result.size.join(','), baseline.join(','), '切换文件保持页面与面板尺寸 ' + file);
    check(result.initial.join(',') === '0,0' && result.inside, '差异从左上角开始且底边可见 ' + file);
    if (count > 1) check(result.vertical && result.left === 120 && result.top === 0, '首屏可独立横向滚动 ' + file);
  }
  pass('变更页切换长短文件保持高度，普通和按需渲染的差异均可从顶部横向滚动');
}

async function scanAxe(name, selector = null) {
  const target = selector ? 'document.querySelector(' + JSON.stringify(selector) + ')' : 'document';
  const expression = '(async()=>{const target=' + target + '; if(!target) return {missing:true}; const result=await axe.run(target,{runOnly:{type:"tag",values:' + JSON.stringify(AXE_TAGS) + '},resultTypes:["violations"]}); return {violations:result.violations.map(v=>({id:v.id,impact:v.impact,help:v.help,helpUrl:v.helpUrl,nodes:v.nodes.map(n=>({target:n.target,html:(n.html||"").slice(0,500),failureSummary:n.failureSummary}))}))};})()';
  const result = await cdpRef.eval(expression);
  check(!result.missing, 'axe 扫描目标不存在：' + name);
  const counts = {};
  for (const violation of result.violations) counts[violation.id] = (counts[violation.id] || 0) + violation.nodes.length;
  axeResults.set(name, { selector, counts, violations: result.violations });
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  console.log('  axe ' + name + '：' + total + ' 个违规节点' + (total ? ' ' + JSON.stringify(counts) : ''));
  if (total > 0 && !BASELINE_ALLOWED.has(name)) console.log('  axe detail ' + name + ' ' + JSON.stringify(result.violations));
  return counts;
}

async function screenshot(name) {
  const result = await cdpRef.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  fs.writeFileSync(path.join(OUT, name), Buffer.from(result.data, 'base64'));
  screenshots.push(name);
}

async function waitTimeline(min = 4) {
  await cdpRef.waitFor('document.querySelectorAll(".timeline-page .commit-row").length >= ' + min, 30000, '时间线夹具就绪');
  if (await cdpRef.eval("matchMedia('(max-width: 1180px)').matches")) {
    check(await cdpRef.eval('!document.querySelector(".timeline-page .detail-panel")'), '窄屏未打开抽屉时不挂载提交详情');
  } else {
    await cdpRef.waitFor('Boolean(document.querySelector(".timeline-page .detail-title h2"))', 30000, '提交详情就绪');
  }
  await sleep(250);
}

const FOCUSABLE_SELECTOR = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
async function focusableInfo(selector) {
  const expression = "(()=>{const root=document.querySelector(ROOT_SELECTOR); if(!root) return null; const els=[...root.querySelectorAll(FOCUSABLE_SELECTOR)].filter(e=>e.tabIndex>=0 && e.getClientRects().length>0 && getComputedStyle(e).visibility!==\"hidden\" && getComputedStyle(e).display!==\"none\"); return {count:els.length,activeInside:root.contains(document.activeElement),activeClass:String(document.activeElement?.className||\"\"),firstClass:String(els[0]?.className||\"\"),lastClass:String(els[els.length-1]?.className||\"\")};})()".replace('ROOT_SELECTOR', JSON.stringify(selector)).replace('FOCUSABLE_SELECTOR', JSON.stringify(FOCUSABLE_SELECTOR));
  return await cdpRef.eval(expression);
}

async function enterSettings() {
  await cdpRef.focus('.sidebar-settings');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#settings-dialog[open]"))', 5000, '设置对话框打开');
  await sleep(280);
}

async function probeWiredPost(base, pathname, body, expectedCode, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['X-Gitrail-Token'] = token;
  let response;
  try { response = await fetch(base + pathname, { method: 'POST', headers, body: JSON.stringify(body) }); }
  catch { throw new Error('W7 路由探测失败：无法连接 ' + pathname); }
  const payload = await response.json().catch(() => ({}));
  if (response.status === 404) throw new Error('W7 路由未接线（404）：POST ' + pathname + '；不再回退到 mock');
  if (response.status === 403 && payload.code === 'SESSION_TOKEN_INVALID') throw new Error('W7 路由探测被会话令牌拒绝：' + pathname + '（请确认 X-Gitrail-Token 兼容）');
  if (response.status !== 400 || payload.code !== expectedCode) throw new Error('W7 路由探测异常：POST ' + pathname + ' 返回 ' + response.status + ' ' + JSON.stringify(payload));
  log('真实路由已接线：POST ' + pathname + ' → ' + response.status + ' ' + expectedCode);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (process.env.A11Y_SKIP_BUILD !== '1') buildUi();
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-w7-a11y-'));
  const fixture = createFixture(path.join(tempRoot, 'fixture'));
  let base = (process.env.A11Y_BASE || '').replace(/\/+$/, '');
  if (!base) {
    const port = await freePort();
    serverRef = await startServer(port, path.join(tempRoot, 'data'));
    base = 'http://127.0.0.1:' + port;
    await waitForServer(base, serverRef.logs);
  }
  const bootstrapResponse = await fetch(base + '/api/bootstrap');
  const bootstrapPayload = await bootstrapResponse.json().catch(() => ({}));
  const sessionToken = typeof bootstrapPayload.sessionToken === 'string' && bootstrapPayload.sessionToken ? bootstrapPayload.sessionToken : '';
  await probeWiredPost(base, '/api/settings/identity', {}, 'PATH_REQUIRED', sessionToken);
  await probeWiredPost(base, '/api/fs/pick-directory', { initialPath: 123 }, 'INVALID_INITIAL_PATH', sessionToken);
  log('W7 端点均已接线：身份保存直连真实服务；目录弹窗的浏览器响应由显式桩替代，W1 会话令牌头在浏览器层模拟校验。');
  chromeRef = await launchChrome(path.join(tempRoot, 'chrome-profile'));
  cdpRef = chromeRef.cdp;

  const initialStorage = "try {\n  if (!sessionStorage.getItem('w7.a11y.session')) {\n    localStorage.removeItem('gitrail.preferences'); localStorage.removeItem('gitrail.errorLog.v1'); localStorage.removeItem('gitrail.lastRepo');\n    localStorage.setItem('gitrail.theme', 'light'); sessionStorage.setItem('w7.a11y.session', '1');\n  }\n} catch {}\n";
  const fetchShim = "(() => {\n  const originalFetch = window.fetch.bind(window);\n  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });\n  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));\n  const pickPath = __PRIMARY_PATH__;\n  let expectedToken = 'w7-e2e-session-token';\n  const authorized = (init) => new Headers((init && init.headers) || {}).get('X-Gitrail-Token') === expectedToken;\n  window.fetch = async (input, init) => {\n    const requestUrl = new URL(typeof input === 'string' ? input : input.url, location.href);\n    const method = String((init && init.method) || (typeof input === 'object' && input.method) || 'GET').toUpperCase();\n    if (requestUrl.pathname === '/api/bootstrap' && method === 'GET') {\n      const response = await originalFetch(input, init);\n      if (!response.ok) return response;\n      const data = await response.json();\n      if (typeof data.sessionToken === 'string' && data.sessionToken) expectedToken = data.sessionToken;\n      else data.sessionToken = expectedToken;\n      return json(data);\n    }\n    if (requestUrl.pathname === '/api/settings/identity' && method === 'POST') {\n      if (!authorized(init)) return json({ error: '缺少或无效的本地会话令牌，请刷新 Gitrail 页面后重试。', code: 'SESSION_TOKEN_INVALID' }, 403);\n      return originalFetch(input, init);\n    }\n    if (requestUrl.pathname === '/api/fs/pick-directory' && method === 'POST') {\n      if (!authorized(init)) return json({ error: '缺少或无效的本地会话令牌，请刷新 Gitrail 页面后重试。', code: 'SESSION_TOKEN_INVALID' }, 403);\n      await delay(120);\n      const picked = sessionStorage.getItem('w7.a11y.pickPath') || pickPath;\n      return json({ path: picked, cancelled: false });\n    }\n    if (requestUrl.pathname === '/api/repos/clone' && method === 'POST') {\n      const response = await originalFetch(input, init);\n      await delay(1200);\n      return response;\n    }\n    return originalFetch(input, init);\n  };\n})();".replace('__PRIMARY_PATH__', JSON.stringify(fixture.primary));
  await cdpRef.send('Page.addScriptToEvaluateOnNewDocument', { source: initialStorage });
  await cdpRef.send('Page.addScriptToEvaluateOnNewDocument', { source: fetchShim });
  await cdpRef.send('Page.addScriptToEvaluateOnNewDocument', { source: axeSource });

  await setViewport(1280, 900, 1);
  await navigate(base + '/index.html#/welcome', '.landing');
  equal(await cdpRef.eval('document.title'), 'Gitrail · 本地 Git 工作台', '欢迎页标题');
  check((await cdpRef.eval('document.body.innerText')).includes('本地服务运行中'), '欢迎页显示本地服务运行中');
  await checkNoOverflow('landing-1280');
  await scanAxe('landing-1280');
  await screenshot('landing-1280.png');
  pass('欢迎页 1280px 基线通过');

  log('欢迎页 200% 缩放与移动宽度');
  await setViewport(640, 450, 2);
  await reloadPage();
  await cdpRef.waitFor('Boolean(document.querySelector(".landing"))', 20000, '欢迎页重载');
  await checkNoOverflow('landing-640-200pct');
  await scanAxe('landing-640-200pct');
  await screenshot('landing-640-200pct.png');
  await setViewport(390, 844, 1);
  await reloadPage();
  await cdpRef.waitFor('Boolean(document.querySelector(".landing"))', 20000, '欢迎页移动重载');
  await checkNoOverflow('landing-390');
  await scanAxe('landing-390');
  pass('欢迎页 200% 缩放与 390px 移动宽度均无横向溢出');
  await setViewport(1280, 900, 1);
  await reloadPage();
  await cdpRef.waitFor('Boolean(document.querySelector(".landing"))', 20000, '欢迎页桌面重载');

  log('欢迎页键盘切换、目录选择、拖放与打开仓库');
  await cdpRef.focus('#landing-tab-open');
  await cdpRef.key('ArrowRight');
  await cdpRef.waitFor('document.activeElement?.id === "landing-tab-new" && document.getElementById("landing-tab-new")?.getAttribute("aria-selected") === "true"', 5000, 'ArrowRight 切到新建');
  pass('欢迎页标签可用方向键切换并同步焦点');
  await cdpRef.key('ArrowRight');
  await cdpRef.waitFor('document.activeElement?.id === "landing-tab-clone" && document.getElementById("landing-tab-clone")?.getAttribute("aria-selected") === "true"', 5000, 'ArrowRight 切到克隆');
  await cdpRef.key('ArrowLeft');
  await cdpRef.waitFor('document.activeElement?.id === "landing-tab-new"', 5000, 'ArrowLeft 回到新建');
  await cdpRef.key('Home');
  await cdpRef.waitFor('document.activeElement?.id === "landing-tab-open"', 5000, 'Home 回到打开');
  await cdpRef.eval('sessionStorage.setItem("w7.a11y.pickPath", ' + JSON.stringify(fixture.primary) + ')');
  await cdpRef.focus('#landing-tab-open');
  await cdpRef.key('ArrowRight'); await cdpRef.key('ArrowRight');
  await cdpRef.waitFor('document.activeElement?.id === "landing-tab-clone"', 5000, '切到克隆标签');
  await cdpRef.focus('[data-drop-zone=clone] .path-picker__browse');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('document.querySelector("#landing-clone-path")?.value === ' + JSON.stringify(fixture.primary), 6000, '目录选择回填克隆路径');
  check((await cdpRef.eval('document.querySelector(".landing-alert")?.getAttribute("role")')) === 'status', '目录选择成功反馈使用 status');
  check((await cdpRef.eval('document.querySelector(".landing-alert")?.textContent || ""')).includes('已选择目录'), '目录选择成功文案可见');
  await cdpRef.waitFor('document.activeElement?.id === "landing-clone-path"', 3000, '选择目录后回到路径输入');
  pass('键盘触发系统目录选择入口并回填路径');
  await cdpRef.focus('#landing-tab-clone');
  await cdpRef.key('Home');
  await cdpRef.waitFor('document.activeElement?.id === "landing-tab-open"', 5000, '回到打开标签');
  await cdpRef.eval('(()=>{const dt=new DataTransfer(); dt.setData("text/plain", ' + JSON.stringify(fixture.primary) + '); const zone=document.querySelector("[data-drop-zone=open]"); for(const type of ["dragenter","dragover","drop"]) zone.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:dt})); return true;})()');
  await cdpRef.waitFor('document.querySelector("#landing-open-path")?.value === ' + JSON.stringify(fixture.primary), 5000, '拖放回填打开路径');
  check((await cdpRef.eval('document.querySelector(".landing-alert")?.textContent || ""')).includes('拖入'), '拖放成功文案可见');
  await cdpRef.waitFor('document.activeElement?.id === "landing-open-path"', 3000, '拖放后回到路径输入');
  await cdpRef.key('Enter');
  await waitTimeline(4);
  pass('拖放路径后按 Enter 完成打开仓库主流程');
  check((await cdpRef.eval('document.querySelector(".breadcrumb__repo")?.textContent')) === 'w7-primary-repo', '已打开拖入的夹具仓库');
  await checkNoOverflow('timeline-1280');
  await scanAxe('timeline-1280');
  await screenshot('timeline-1280.png');

  log('设置对话框：Git 身份、字号、密度与初始分支');
  await enterSettings();
  check(await cdpRef.eval('Boolean(document.activeElement?.closest?.("#settings-dialog"))'), '打开设置后焦点进入模态对话框');
  check(await cdpRef.eval('document.querySelector("#settings-dialog")?.getAttribute("aria-label") === "设置"'), '设置对话框有可访问名称');
  await checkNoOverflow('settings-1280');
  await scanAxe('settings-1280', '#settings-dialog');
  await screenshot('settings-1280.png');
  const dialogBox = await cdpRef.eval('(()=>{const r=document.querySelector(".settings-dialog__surface").getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,vw:innerWidth,vh:innerHeight,sw:document.querySelector(".settings-dialog__surface").scrollWidth,cw:document.querySelector(".settings-dialog__surface").clientWidth};})()');
  check(dialogBox.left >= 0 && dialogBox.right <= dialogBox.vw + 1 && dialogBox.top >= 0 && dialogBox.bottom <= dialogBox.vh + 1 && dialogBox.sw <= dialogBox.cw + 1, '1280px 设置对话框完全位于视口内');
  equal(await cdpRef.eval('document.querySelector("#settings-dialog input[name=git-name]")?.value || ""'), 'W7 Tester', '设置页预填仓库 Git 用户名');
  equal(await cdpRef.eval('document.querySelector("#settings-dialog input[name=git-email]")?.value || ""'), 'w7.tester@example.com', '设置页预填仓库 Git 邮箱');
  await setInput('#settings-dialog input[name=git-name]', '');
  await cdpRef.focus('#settings-dialog input[name=git-name]');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#settings-dialog .settings-field-error"))', 5000, '身份必填错误');
  const invalidField = await cdpRef.eval('(()=>{const el=document.querySelector("#settings-dialog input[name=git-name]"); return {invalid:el.getAttribute("aria-invalid"),focused:document.activeElement===el,error:document.querySelector("#settings-dialog .settings-field-error").textContent};})()');
  check(invalidField.invalid === 'true' && invalidField.focused && invalidField.error.includes('请输入'), '身份必填校验可见、aria-invalid 正确且焦点回到错误字段');
  await setInput('#settings-dialog input[name=git-name]', 'W7 Updated');
  await setInput('#settings-dialog input[name=git-email]', 'w7.updated@example.com');
  await cdpRef.eval('document.querySelectorAll("#settings-dialog .settings-card")[0].querySelector("button[type=submit]").focus()');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('document.querySelector("#settings-dialog .settings-feedback--success")?.textContent.includes("已保存")', 20000, '身份保存成功');
  equal(await cdpRef.eval('document.querySelector("#settings-dialog input[name=git-name]")?.value'), 'W7 Updated', '保存后用户名回显');
  equal(await cdpRef.eval('document.querySelector("#settings-dialog input[name=git-email]")?.value'), 'w7.updated@example.com', '保存后邮箱回显');
  equal(git(fixture.primary, ['config', '--local', '--get', 'user.name']), 'W7 Updated', '真实端点写入仓库本地 user.name');
  equal(git(fixture.primary, ['config', '--local', '--get', 'user.email']), 'w7.updated@example.com', '真实端点写入仓库本地 user.email');
  pass('Git 身份表单校验、键盘保存与回显通过');
  await setInput('#settings-dialog input[name=initial-branch]', 'trunk');
  await cdpRef.eval('document.querySelector("#settings-dialog input[name=settings-font-size][value=xlarge]").click()');
  await cdpRef.eval('document.querySelector("#settings-dialog input[name=settings-density][value=compact]").click()');
  await cdpRef.eval('document.querySelectorAll("#settings-dialog .settings-card")[1].querySelector("button[type=submit]").focus()');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('document.documentElement.dataset.fontSize === "xlarge" && document.documentElement.dataset.density === "compact"', 5000, '偏好应用');
  await cdpRef.waitFor('document.querySelectorAll("#settings-dialog .settings-card")[1].querySelector(".settings-feedback--success")?.textContent.includes("界面偏好已保存")', 5000, '偏好保存成功');
  assert.deepEqual(JSON.parse(await cdpRef.eval('localStorage.getItem("gitrail.preferences")')), { initialBranch: 'trunk', fontSize: 'xlarge', density: 'compact' }); checks += 1;
  pass('字号、密度与初始分支保存后立即应用并持久化');
  await cdpRef.key('Escape');
  await cdpRef.waitFor('!document.querySelector("#settings-dialog")', 5000, '设置对话框关闭');
  await sleep(160);
  check(await cdpRef.eval('document.activeElement?.classList.contains("sidebar-settings")'), 'Escape 关闭设置后焦点回到触发按钮');
  await checkNoOverflow('timeline-1280-xlarge-font');
  pass('1280px 使用特大字号与紧凑密度无横向溢出');
  await setViewport(640, 450, 2);
  await reloadPage();
  await waitTimeline(4);
  check(await cdpRef.eval('document.documentElement.dataset.fontSize === "xlarge" && document.documentElement.dataset.density === "compact"'), '刷新后字号/密度偏好仍生效');
  await checkNoOverflow('timeline-640-200pct');
  await scanAxe('timeline-640-200pct');
  await screenshot('timeline-640-200pct.png');
  check(await cdpRef.eval('document.querySelector(".sidebar")?.inert === true && document.querySelector(".sidebar")?.getAttribute("aria-hidden") === "true"'), '窄屏收起的侧栏已从 Tab 顺序与无障碍树移除');
  log('200% 缩放页面扫描');
  for (const route of ['overview', 'changes', 'branches', 'tags', 'stashes', 'remotes', 'reflog', 'timeline']) {
    await goHash('#/' + route, null, 500);
    await checkNoOverflow('640-200pct-' + route);
  }
  await goHash('#/timeline', '.timeline-page', 250);
  await waitTimeline(4);
  pass('8 个主要页面在 640 CSS px（1280px 的 200%）无横向页面溢出');
  log('390px 移动宽度页面扫描');
  await setViewport(390, 844, 1);
  for (const route of ['overview', 'changes', 'branches', 'tags', 'stashes', 'remotes', 'reflog', 'timeline']) {
    await goHash('#/' + route, null, 500);
    await checkNoOverflow('390-mobile-' + route);
  }
  await goHash('#/timeline', '.timeline-page', 250);
  await waitTimeline(4);
  pass('8 个主要页面在 390px 移动宽度无横向页面溢出');
  await setViewport(640, 450, 2);
  await sleep(220);

  log('200% 缩放：侧栏焦点闭环');
  await cdpRef.focus('.topbar__menu');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".sidebar.is-open"))', 5000, '窄屏侧栏打开');
  await sleep(260);
  check(await cdpRef.eval('document.querySelector(".sidebar")?.getAttribute("role") === "dialog"'), '窄屏打开的侧栏有模态语义');
  let sidebarFocus = await focusableInfo('.sidebar.is-open');
  check(Boolean(sidebarFocus && sidebarFocus.activeInside && sidebarFocus.count >= 5), '侧栏打开后焦点进入且含可操作项');
  const sidebarStart = sidebarFocus.activeClass;
  for (let index = 0; index < sidebarFocus.count; index += 1) {
    await cdpRef.key('Tab');
    const inside = await focusableInfo('.sidebar.is-open');
    check(Boolean(inside && inside.activeInside), '侧栏 Tab 顺序未逃逸（第 ' + (index + 1) + ' 次）');
  }
  check((await focusableInfo('.sidebar.is-open')).activeClass === sidebarStart, '完整 Tab 循环后回到起始控件');
  await cdpRef.eval('document.querySelector(".sidebar.is-open .brand").focus()');
  await cdpRef.key('Tab', 8);
  check((await focusableInfo('.sidebar.is-open')).activeInside, 'Shift+Tab 在侧栏首项处回卷到末项');
  check(await cdpRef.eval('document.activeElement !== document.querySelector(".sidebar.is-open .brand")'), 'Shift+Tab 回卷后不再停留首项');
  await cdpRef.key('Tab');
  check(await cdpRef.eval('document.activeElement === document.querySelector(".sidebar.is-open .brand")'), '末项 Tab 回卷到首项');
  await scanAxe('sidebar-open-640-200pct', '.sidebar.is-open');
  await screenshot('sidebar-640-200pct.png');
  await cdpRef.key('Escape');
  await cdpRef.waitFor('!document.querySelector(".sidebar.is-open")', 5000, '侧栏 Escape 关闭');
  await sleep(180);
  check(await cdpRef.eval('document.activeElement?.classList.contains("topbar__menu")'), 'Escape 关闭侧栏后焦点回到菜单按钮');
  pass('200% 缩放下侧栏的 Tab/Shift+Tab 圈闭、Escape 与回焦通过');

  log('200% 缩放：提交详情焦点闭环');
  const selectedHash = await cdpRef.eval(`(()=>{const row=document.querySelector('.commit-row[tabindex="0"]') || document.querySelector('.commit-row'); if(!row) return null; row.focus(); return row.getAttribute('data-commit');})()`);
  check(Boolean(selectedHash), '找到可用键盘打开的提交行');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".detail-panel.is-open[role=dialog]"))', 5000, '详情抽屉打开为 dialog');
  await cdpRef.waitFor('document.querySelector(".detail-panel.is-open")?.contains(document.activeElement)', 5000, '详情焦点进入');
  await cdpRef.waitFor('!!document.querySelector(".detail-panel.is-open .detail-content")', 15000, '加载提交详情操作项');
  const detailFocus = await focusableInfo('.detail-panel.is-open');
  check(Boolean(detailFocus && detailFocus.activeInside && detailFocus.count >= 3), '详情抽屉焦点位于内部且具备操作项');
  for (let index = 0; index < detailFocus.count; index += 1) {
    await cdpRef.key('Tab');
    const inside = await focusableInfo('.detail-panel.is-open');
    check(Boolean(inside && inside.activeInside), '详情 Tab 顺序未逃逸（第 ' + (index + 1) + ' 次）');
  }
  await checkNoOverflow('detail-open-640-200pct');
  await scanAxe('detail-open-640-200pct', '.detail-panel.is-open');
  await screenshot('detail-open-640-200pct.png');
  await cdpRef.key('Escape');
  await cdpRef.waitFor('!document.querySelector(".detail-panel.is-open")', 5000, '详情抽屉 Escape 关闭');
  await sleep(200);
  check(await cdpRef.eval('document.activeElement?.getAttribute("data-commit") === ' + JSON.stringify(selectedHash)), 'Escape 关闭详情后焦点回到触发行');
  check(await cdpRef.eval('!document.body.classList.contains("has-detail-drawer")'), '详情关闭后页面滚动锁被清理');
  pass('200% 缩放下详情抽屉的 Tab 圈闭、Escape 与回焦通过');

  log('200% 缩放：设置对话框');
  await cdpRef.focus('.topbar__menu');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".sidebar.is-open"))', 5000, '侧栏再次打开');
  await sleep(250);
  await cdpRef.focus('.sidebar-settings');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#settings-dialog[open]"))', 5000, '窄屏设置打开');
  await sleep(300);
  await checkNoOverflow('settings-640-200pct');
  const narrowDialog = await cdpRef.eval('(()=>{const r=document.querySelector(".settings-dialog__surface").getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,vw:innerWidth,vh:innerHeight,sw:document.querySelector(".settings-dialog__surface").scrollWidth,cw:document.querySelector(".settings-dialog__surface").clientWidth};})()');
  check(narrowDialog.left >= 0 && narrowDialog.right <= narrowDialog.vw + 1 && narrowDialog.top >= 0 && narrowDialog.bottom <= narrowDialog.vh + 1 && narrowDialog.sw <= narrowDialog.cw + 1, '200% 缩放设置对话框完全位于视口内');
  await scanAxe('settings-640-200pct', '#settings-dialog');
  await screenshot('settings-640-200pct.png');
  await cdpRef.key('Escape');
  await cdpRef.waitFor('!document.querySelector("#settings-dialog")', 5000, '窄屏设置 Escape 关闭');
  await sleep(200);
  check(await cdpRef.eval('document.activeElement?.classList.contains("sidebar-settings")'), '窄屏设置关闭后焦点回设置按钮');
  await cdpRef.key('Escape');
  await cdpRef.waitFor('!document.querySelector(".sidebar.is-open")', 5000, '侧栏最后关闭');
  await sleep(180);
  check(await cdpRef.eval('document.activeElement?.classList.contains("topbar__menu")'), '最后关闭侧栏后焦点回菜单按钮');
  pass('200% 缩放下设置对话框无溢出、可访问；设置→侧栏→菜单的 Escape 回焦链正确');

  log('重新打开设置：保留初始分支并恢复默认外观');
  await setViewport(1280, 900, 1);
  await reloadPage();
  await waitTimeline(4);
  await enterSettings();
  equal(await cdpRef.eval('document.querySelector("#settings-dialog input[name=initial-branch]")?.value'), 'trunk', '刷新后初始分支偏好仍为 trunk');
  check(await cdpRef.eval('document.querySelector("#settings-dialog input[name=settings-font-size][value=xlarge]").checked'), '刷新后特大字号仍选中');
  check(await cdpRef.eval('document.querySelector("#settings-dialog input[name=settings-density][value=compact]").checked'), '刷新后紧凑密度仍选中');
  const portalZoom = await cdpRef.eval('Number(getComputedStyle(document.querySelector(".settings-dialog__surface")).zoom)');
  check(Math.abs(portalZoom - 1.16) < 0.001, '特大字号同样作用于 portal 设置对话框');
  log('设置校验与持久化失败保护');
  await setInput('#settings-dialog input[name=initial-branch]', '.hidden');
  await cdpRef.eval('document.querySelectorAll("#settings-dialog .settings-card")[1].querySelector("button[type=submit]").focus()');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#settings-dialog input[name=initial-branch][aria-invalid=true]"))', 5000, '非法初始分支被拒绝');
  const invalidBranch = await cdpRef.eval('(()=>{const input=document.querySelector("#settings-dialog input[name=initial-branch]"); const err=document.querySelector("#settings-dialog .settings-field-error"); const saved=JSON.parse(localStorage.getItem("gitrail.preferences")||"{}"); return {focused:document.activeElement===input,text:err?err.textContent:"",saved:saved.initialBranch};})()');
  check(invalidBranch.focused && invalidBranch.text.includes('分支名需为') && invalidBranch.saved === 'trunk', '非法初始分支拒绝后焦点回到字段且不写入偏好');
  await setInput('#settings-dialog input[name=initial-branch]', 'trunk');
  await cdpRef.eval('window.__w7StorageSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) { if (String(key) === "gitrail.preferences") throw new DOMException("Quota exceeded", "QuotaExceededError"); return window.__w7StorageSetItem.apply(this, arguments); }; true');
  await setInput('#settings-dialog input[name=initial-branch]', 'storage-blocked');
  await cdpRef.eval('document.querySelectorAll("#settings-dialog .settings-card")[1].querySelector("button[type=submit]").focus()');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#settings-dialog .settings-feedback--error"))', 5000, 'localStorage 失败反馈');
  const storageFailure = await cdpRef.eval('(()=>{const d=document.documentElement; const saved=JSON.parse(localStorage.getItem("gitrail.preferences")||"{}"); return {feedback:document.querySelector("#settings-dialog .settings-feedback--error")?.textContent||"",font:d.dataset.fontSize,density:d.dataset.density,saved,success:Boolean(document.querySelector("#settings-dialog .settings-feedback--success"))};})()');
  check(storageFailure.feedback.includes('未能保存') && storageFailure.font === 'xlarge' && storageFailure.density === 'compact' && storageFailure.saved.initialBranch === 'trunk' && !storageFailure.success, 'localStorage 失败不宣称成功，也不应用未持久化的偏好');
  await cdpRef.eval('Storage.prototype.setItem = window.__w7StorageSetItem; delete window.__w7StorageSetItem; true');
  await setInput('#settings-dialog input[name=initial-branch]', 'trunk');
  await cdpRef.eval('document.querySelector("#settings-dialog input[name=settings-font-size][value=default]").click()');
  await cdpRef.eval('document.querySelector("#settings-dialog input[name=settings-density][value=comfortable]").click()');
  await cdpRef.eval('document.querySelectorAll("#settings-dialog .settings-card")[1].querySelector("button[type=submit]").focus()');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('document.documentElement.dataset.fontSize === "default" && document.documentElement.dataset.density === "comfortable"', 5000, '恢复默认外观');
  await sleep(200);
  assert.deepEqual(JSON.parse(await cdpRef.eval('localStorage.getItem("gitrail.preferences")')), { initialBranch: 'trunk', fontSize: 'default', density: 'comfortable' }); checks += 1;
  await cdpRef.key('Escape');
  await cdpRef.waitFor('!document.querySelector("#settings-dialog")', 5000, '恢复偏好后关闭设置');
  await sleep(140);
  pass('字号与密度可恢复默认，初始分支仍保持 trunk');

  await checkChangesViewport(fixture.primary);

  log('欢迎页：初始分支偏好与克隆进度');
  await cdpRef.focus('.repo-card');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".dropdown-menu"))', 5000, '仓库切换菜单打开');
  const openOtherFocused = await cdpRef.eval('(()=>{const item=[...document.querySelectorAll(".dropdown-menu .dropdown-item")].find((el)=>el.textContent.includes("打开其他仓库")); if(!item) return false; item.focus(); return document.activeElement===item;})()');
  check(openOtherFocused, '可通过仓库菜单选择打开其他仓库');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".landing"))', 15000, '回到欢迎页');
  await cdpRef.focus('#landing-tab-new');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#landing-new-branch"))', 5000, '新建仓库标签');
  equal(await cdpRef.eval('document.querySelector("#landing-new-branch").value'), 'trunk', '设置页保存的初始分支成为新建仓库默认值');
  pass('初始分支偏好已用于新建仓库表单默认值');
  await cdpRef.focus('#landing-tab-new');
  await cdpRef.key('ArrowRight');
  await cdpRef.waitFor('document.activeElement?.id === "landing-tab-clone"', 5000, '克隆标签');
  check(!fs.existsSync(fixture.cloneTarget), '克隆目标在测试开始前不存在');
  await setInput('#landing-clone-url', fixture.cloneSource);
  await setInput('#landing-clone-path', fixture.cloneTarget);
  await cdpRef.eval('document.querySelector("#landing-panel .landing-form button[type=submit]").focus()');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".clone-progress"))', 2500, '克隆进度出现');
  const cloneProgress = await cdpRef.eval('(()=>{const p=document.querySelector(".clone-progress"); const bar=p && p.querySelector("progress"); const form=p && p.closest("form"); return {text:p ? p.innerText : "",indeterminate:bar ? !bar.hasAttribute("value") : false,busy:form ? form.getAttribute("aria-busy") : null,active:Boolean(document.activeElement && document.activeElement.classList.contains("clone-progress")),status:Boolean(p && p.querySelector(".sr-only[role=status]"))};})()');
  check(cloneProgress.text.includes('正在克隆远程仓库') && cloneProgress.indeterminate && cloneProgress.busy === 'true' && cloneProgress.status, '克隆期间显示确定性文案、aria-busy 与不确定进度条');
  check(cloneProgress.active, '克隆开始后焦点移动到进度区');
  await screenshot('clone-progress-1280.png');
  await waitTimeline(4);
  equal(await cdpRef.eval('document.querySelector(".breadcrumb__repo")?.textContent'), 'w7-cloned-repo', '克隆完成后打开目标仓库');
  pass('真实克隆请求期间显示进度反馈，完成后进入时间线');
  log('切换回主夹具并触发错误 Toast 持久化');
  await cdpRef.focus('.repo-card');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".dropdown-menu"))', 5000, '仓库切换菜单再次打开');
  const primaryFocused = await cdpRef.eval('(()=>{const item=[...document.querySelectorAll(".dropdown-menu .dropdown-item")].find((el)=>el.textContent.includes("w7-primary-repo")); if(!item) return false; item.focus(); return document.activeElement===item;})()');
  check(primaryFocused, '最近仓库菜单中可切回主测试仓库');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('document.querySelector(".breadcrumb__repo")?.textContent === "w7-primary-repo"', 15000, '切回主仓库');
  await waitTimeline(4);
  await setViewport(1280, 900, 1);
  await cdpRef.focus('button[aria-label="获取远程更新"]');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".toast--error"))', 15000, '失败操作产生错误 Toast');
  const errorMessage = await cdpRef.eval('document.querySelector(".toast--error > span")?.textContent || ""');
  check(errorMessage.length > 0, '错误 Toast 包含错误文案');
  await sleep(7300);
  check(await cdpRef.eval('Boolean(document.querySelector(".toast--error[data-toast-persistent]"))'), '错误 Toast 在应用原 6.5 秒定时移除后仍保留');
  check(await cdpRef.eval('Boolean(document.querySelector(".toast-history__toggle"))'), '错误记录入口可见');
  await cdpRef.focus('.toast-history__toggle');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#toast-history-panel"))', 5000, '错误记录面板打开');
  check((await cdpRef.eval('document.querySelector("#toast-history-panel")?.innerText || ""')).includes(errorMessage), '错误记录面板可回看原始错误文案');
  await checkNoOverflow('error-history-1280');
  await scanAxe('error-history-1280', '.toast-stack');
  await screenshot('error-history-1280.png');
  await setViewport(640, 450, 2);
  await sleep(220);
  await checkNoOverflow('error-history-640-200pct');
  await scanAxe('error-history-640-200pct', '.toast-stack');
  await screenshot('error-history-640-200pct.png');
  await setViewport(1280, 900, 1);
  await sleep(160);
  await cdpRef.focus('.toast--error .toast__close');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('!document.querySelector(".toast--error")', 5000, '错误 Toast 可关闭');
  check(await cdpRef.eval('Boolean(document.querySelector(".toast-history__toggle"))'), '关闭 Toast 后错误记录仍保留');
  check(await cdpRef.eval('document.activeElement?.classList.contains("toast-history__toggle")'), '关闭错误 Toast 后焦点回到错误记录入口');
  await reloadPage();
  await waitTimeline(4);
  check(await cdpRef.eval('Boolean(document.querySelector(".toast-history__toggle"))'), '刷新后错误记录入口仍在');
  check(await cdpRef.eval('!document.querySelector(".toast--error")'), '刷新后不重复弹出已读错误 Toast');
  await cdpRef.focus('.toast-history__toggle');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector("#toast-history-panel"))', 5000, '刷新后错误记录面板打开');
  check((await cdpRef.eval('document.querySelector("#toast-history-panel")?.innerText || ""')).includes(errorMessage), '刷新后仍可从错误记录回看原始错误');
  await cdpRef.focus('.toast-history__clear');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('!document.querySelector(".toast-history__toggle")', 5000, '清空错误记录');
  assert.deepEqual(JSON.parse(await cdpRef.eval('localStorage.getItem("gitrail.errorLog.v1") || "[]"')), []); checks += 1;
  check(await cdpRef.eval('document.activeElement?.classList.contains("toast-stack")'), '清空错误记录后焦点留在通知区域而非 body');
  pass('错误 Toast 停留可关闭，错误记录跨刷新可回看且可清空');
  log('错误记录跨 ToastStack 重挂载去重');
  await cdpRef.focus('button[aria-label="获取远程更新"]');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".toast--error"))', 15000, '再次失败操作产生错误 Toast');
  const firstLog = JSON.parse(await cdpRef.eval('localStorage.getItem("gitrail.errorLog.v1") || "[]"'));
  check(firstLog.length === 1 && firstLog[0].count === 1, '重挂载前错误记录仅一条且计数为 1');
  await cdpRef.focus('.repo-card');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".dropdown-menu"))', 5000, '错误 Toast 显示期间打开仓库切换菜单');
  const leaveFocused = await cdpRef.eval('(()=>{const item=[...document.querySelectorAll(".dropdown-menu .dropdown-item")].find((el)=>el.textContent.includes("打开其他仓库")); if(!item) return false; item.focus(); return document.activeElement===item;})()');
  check(leaveFocused, '错误 Toast 显示期间可键盘选择打开其他仓库');
  await cdpRef.key('Enter');
  await cdpRef.waitFor('Boolean(document.querySelector(".landing"))', 15000, '错误 Toast 未到期时回到欢迎页');
  await sleep(220);
  const afterRemount = JSON.parse(await cdpRef.eval('localStorage.getItem("gitrail.errorLog.v1") || "[]"'));
  check(afterRemount.length === 1 && afterRemount[0].count === 1, 'ToastStack 重挂载不重复计入同一条错误');
  check(await cdpRef.eval('!document.querySelector(".toast--error")'), '欢迎页不重复弹出已在工作区消费过的错误 Toast');
  check(await cdpRef.eval('Boolean(document.querySelector(".toast-history__toggle"))'), '欢迎页仍可回看错误记录');
  pass('错误记录跨 ToastStack 重挂载保持单条计数与可回看');

  check(cdpRef.pageErrors.length === 0, '真实浏览器无未捕获异常：' + cdpRef.pageErrors.join(' | '));
  await finalizeAxe();
  const report = {
    generatedAt: new Date().toISOString(),
    axeCore: AXE_VERSION,
    checks,
    wiring: { identity: 'real', picker: 'real-probe; browser response stubbed', tokenHeader: 'verified by browser fetch shim' },
    screenshots,
    pageErrors: cdpRef.pageErrors,
    scenarios: Object.fromEntries([...axeResults].map(([name, result]) => [name, { selector: result.selector, counts: result.counts, violations: result.violations }])),
  };
  fs.writeFileSync(path.join(OUT, 'a11y-report.json'), JSON.stringify(report, null, 2) + '\n');
  log('报告与截图输出到 ' + OUT);
  log('PASS checks=' + checks + ' screenshot=' + screenshots.length);
}

async function finalizeAxe() {
  const current = {};
  for (const [name, result] of axeResults) {
    const counts = {}; let total = 0;
    for (const [rule, count] of Object.entries(result.counts)) { if (count > 0) { counts[rule] = count; total += count; } }
    if (!BASELINE_ALLOWED.has(name)) {
      assert.equal(total, 0, 'W7 可访问性门禁失败：' + name + ' ' + JSON.stringify(result.violations));
      checks += 1;
    } else if (total > 0) current[name] = counts;
  }
  if (UPDATE_BASELINE) {
    const baseline = { version: 1, axeCore: AXE_VERSION, note: BASELINE_SCOPE_NOTE, scenarios: current };
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n');
    log('已更新 axe 基线 scripts/a11y-baseline.json');
    pass('axe 基线已写入且 W7 自有界面违规为 0');
    return;
  }
  if (!fs.existsSync(BASELINE_PATH)) throw new Error('缺少 scripts/a11y-baseline.json，请先运行：node scripts/ui-browser-a11y.mjs --update-baseline');
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const allowed = baseline.scenarios || {};
  const regressions = [];
  for (const [name, counts] of Object.entries(current)) {
    for (const [rule, count] of Object.entries(counts)) {
      const before = allowed[name]?.[rule] || 0;
      if (count > before) regressions.push(name + ' / ' + rule + '：基线 ' + before + '，现在 ' + count);
    }
  }
  if (regressions.length > 0) throw new Error('axe 出现新增违规：' + regressions.join('；'));
  pass('axe 无新增违规：W7 自有界面为 0，既有基线条目未增加');
}

main().then(() => {
  console.log('[W7 a11y] PASS checks=' + checks);
}).catch((error) => {
  console.error('[W7 a11y] FAILED:', error?.stack || error);
  if (serverRef) console.error('[W7 a11y] server tail:\n' + serverRef.logs().slice(-4000));
  process.exitCode = 1;
}).finally(async () => {
  try { cdpRef?.close(); } catch { /* ignore */ }
  killTree(chromeRef?.child);
  killTree(serverRef?.child);
  await sleep(150);
  if (tempRoot && fs.existsSync(tempRoot)) { try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* 临时目录可稍后回收 */ } }
});
