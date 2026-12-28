import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-w2-signing-ui-'));
const fwd = (value) => String(value).replace(/\\/g, '/');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
async function waitFor(predicate, timeout = 20000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); }
  throw new Error('waitFor timeout: ' + label);
}
function byText(selector, text) { return Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text)); }
function setInputValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}

const previousEnv = {};
for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_COUNT']) previousEnv[key] = process.env[key];
for (const key of Object.keys(process.env)) { if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete process.env[key]; }
const globalConfig = path.join(sandbox, 'global.gitconfig');
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = path.dirname(sandbox);
delete process.env.GITRAIL_GIT_BRIDGE_DIR;

function globalConfigText({ format, signingKey, allowedSigners } = {}) {
  const parts = ['[user]\n\tname = A6 UI Test\n\temail = a6-ui@example.invalid'];
  if (format) parts.push('[gpg]\n\tformat = ' + format);
  if (signingKey) parts.push('[user]\n\tsigningkey = ' + fwd(signingKey));
  if (allowedSigners) parts.push('[gpg "ssh"]\n\tallowedSignersFile = ' + fwd(allowedSigners));
  return parts.join('\n') + '\n';
}
function setGlobalConfig(options) { fs.writeFileSync(globalConfig, globalConfigText(options)); }
setGlobalConfig({});
function rawGit(cwd, args, input) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, input, stdio: ['pipe', 'pipe', 'pipe'] });
}
function write(repo, file, content) { fs.writeFileSync(path.join(repo, file), content, 'utf8'); }
function headHash(repo) { return rawGit(repo, ['rev-parse', 'HEAD']).trim(); }
function commitCount(repo) { return Number(rawGit(repo, ['rev-list', '--count', 'HEAD']).trim()); }

const repoPath = path.join(sandbox, 'repo');
fs.mkdirSync(repoPath, { recursive: true });
rawGit(repoPath, ['init', '-b', 'main', '-q']);
write(repoPath, 'base.txt', 'base\n');
rawGit(repoPath, ['add', 'base.txt']);
rawGit(repoPath, ['commit', '-q', '-m', 'base commit']);
write(repoPath, 'draft.txt', 'first draft\n');
rawGit(repoPath, ['add', 'draft.txt']);

const keyDir = path.join(sandbox, 'keys');
fs.mkdirSync(keyDir, { recursive: true });
const keyPath = path.join(keyDir, 'id_ed25519');
execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-f', keyPath, '-N', '', '-C', 'a6-ui@example.invalid'], { stdio: 'ignore', windowsHide: true });
const publicKey = fs.readFileSync(keyPath + '.pub', 'utf8').trim();
const allowedPath = path.join(sandbox, 'allowed_signers');
fs.writeFileSync(allowedPath, 'a6-ui@example.invalid ' + publicKey + '\n', 'utf8');
const sshGlobal = { format: 'ssh', signingKey: keyPath, allowedSigners: allowedPath };

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}
const port = await freePort();
const BASE = 'http://127.0.0.1:' + port;
const serverEnv = { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: path.join(sandbox, 'data'), GITRAIL_REPO: '' };
delete serverEnv.GITRAIL_GIT_BRIDGE_DIR; delete serverEnv.GITHUB_TOKEN; delete serverEnv.GH_TOKEN;
const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), '--port', String(port), '--no-open'], { cwd: ROOT, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let serverLogs = '';
server.stdout.on('data', (chunk) => { serverLogs += String(chunk); });
server.stderr.on('data', (chunk) => { serverLogs += String(chunk); });
let serverExited = false;
server.once('exit', () => { serverExited = true; });

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const realFetch = globalThis.fetch.bind(globalThis);
let window = null;
let token = null;
const commitRequests = [];
const errors = [];

try {
  let healthy = false;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (serverExited) throw new Error('Gitrail server exited early: ' + serverLogs);
    try { if ((await realFetch(BASE + '/api/health')).ok) { healthy = true; break; } } catch {}
    await sleep(100);
  }
  if (!healthy) throw new Error('Gitrail server did not become healthy: ' + serverLogs);
  token = (await (await realFetch(BASE + '/api/bootstrap')).json()).sessionToken;
  ok(typeof token === 'string' && token.length >= 32, 'isolated server exposes a session token');

  window = new Window({ url: BASE + '/#/changes', width: 1440, height: 1000 });
  window.document.body.innerHTML = '<div id="root"></div>';
  window.document.documentElement.dataset.theme = 'light';
  window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  window.scrollTo = () => {};
  if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
  if (window.HTMLDialogElement) { window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; }
  window.localStorage.setItem('gitrail.lastRepo', repoPath);
  window.localStorage.setItem('gitrail.theme', 'light');

  const fetchWrapper = (input, init) => {
    const raw = typeof input === 'string' ? input : input.url;
    const url = new URL(raw, BASE);
    if (url.pathname === '/api/commit' && (init?.method || 'GET').toUpperCase() === 'POST') {
      const headers = {};
      try { new Headers(init?.headers).forEach((value, key) => { headers[key.toLowerCase()] = value; }); } catch {}
      commitRequests.push({ headers, body: JSON.parse(String(init?.body || '{}')) });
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
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement, HTMLDialogElement: window.HTMLDialogElement,
    HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment,
    NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper,
    Headers,
  };
  for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
  window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
  process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

  function clickNav(label) { const button = byText('.nav-item', label); ok(button, 'nav item ' + label); button.click(); }
  async function clickRefresh() {
    await waitFor(() => { const button = byText('.page-header__actions button', '刷新'); return button && !button.disabled; }, 20000, 'refresh button ready');
    const button = byText('.page-header__actions button', '刷新');
    ok(button, 'page refresh button');
    button.click();
  }
  async function waitForPage(selector, label) { await waitFor(() => Boolean(document.querySelector(selector)), 30000, label); }

  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitForPage('.changes-page', 'changes page loaded');
  await waitFor(() => document.querySelectorAll('.file-row-wrap').length === 1, 30000, 'staged draft row');

  // ---------------------------------------------------------------
  console.log('1 · unconfigured signing: prompt shown, ordinary commit remains available');
  await waitFor(() => Boolean(document.querySelector('.commit-signing--note')), 15000, 'unconfigured signing note');
  const note1 = document.querySelector('.commit-signing--note');
  equal(note1.getAttribute('data-signing-state'), 'unavailable', 'signing note state');
  ok(note1.textContent.includes('尚未配置提交签名密钥'), 'signing note prompts for configuration: ' + note1.textContent);
  ok(note1.textContent.includes('user.signingkey'), 'signing note names the config key');
  ok(note1.textContent.includes('普通提交'), 'signing note says normal commits still work');
  equal(document.querySelector('#commit-sign'), null, 'no signing checkbox without a configured key');
  const title1 = document.querySelector('#commit-title');
  ok(title1, 'commit title input exists');
  setInputValue(title1, 'plain ui commit');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 5000, 'plain commit enabled without signing config');
  document.querySelector('.commit-submit').click();
  await waitFor(() => window.location.hash === '#/timeline' && Boolean(document.querySelector('.timeline-page')), 20000, 'navigated to timeline after plain commit');
  await waitFor(() => document.body.textContent.includes('已创建提交'), 8000, 'plain commit toast');
  equal(commitRequests.length, 1, 'one commit request sent');
  ok(!Object.prototype.hasOwnProperty.call(commitRequests[0].body, 'sign'), 'unconfigured UI omits the sign field');
  equal(commitRequests[0].headers['x-gitrail-token'], token, 'UI write request carries X-Gitrail-Token');
  equal(rawGit(repoPath, ['log', '-1', '--format=%s']).trim(), 'plain ui commit', 'plain commit reached git');
  ok(!/^gpgsig /m.test(rawGit(repoPath, ['cat-file', 'commit', 'HEAD'])), 'plain commit has no signature header');
  await waitFor(() => Boolean(document.querySelector('.detail-panel .commit-signature')), 20000, 'verification block rendered');
  equal(document.querySelector('.commit-signature').getAttribute('data-signature-status'), 'none', 'unsigned commit verification status');
  ok(document.querySelector('.commit-signature').textContent.includes('未签名'), 'unsigned commit labelled 未签名');
  console.log('unconfigured flow passed');

  // ---------------------------------------------------------------
  console.log('2 · configured SSH key: option appears, signed commit created and verified');
  setGlobalConfig(sshGlobal);
  write(repoPath, 'signed-ui.txt', 'signed from ui\n');
  rawGit(repoPath, ['add', 'signed-ui.txt']);
  clickNav('变更');
  await waitForPage('.changes-page', 'changes page after enabling signing');
  await waitFor(() => document.querySelectorAll('.file-row-wrap').length === 1, 30000, 'staged rows before refresh');
  await clickRefresh();
  await waitFor(() => Boolean(document.querySelector('#commit-sign')), 15000, 'signing checkbox after enabling SSH');
  const signBox = document.querySelector('#commit-sign');
  equal(signBox.checked, false, 'sign checkbox follows commit.gpgsign=false');
  const option = signBox.closest('.commit-signing__option');
  ok(option && option.textContent.includes('SSH 签名可用') || option?.textContent.includes('使用 SSH 签名提交'), 'signing option explains SSH availability');
  ok(option.textContent.includes('user.signingkey'), 'signing option mentions user.signingkey');
  equal(document.querySelector('.commit-signing--note'), null, 'unavailable note replaced by signing option');
  const title2 = document.querySelector('#commit-title');
  setInputValue(title2, 'signed from ui');
  setInputValue(document.querySelector('#commit-description'), 'signed body text');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 5000, 'signed commit enabled with title and staged file');
  signBox.click();
  await waitFor(() => document.querySelector('#commit-sign').checked === true, 5000, 'sign checkbox toggled on');
  document.querySelector('.commit-submit').click();
  await waitFor(() => window.location.hash === '#/timeline' && Boolean(document.querySelector('.timeline-page')), 20000, 'navigated to timeline after signed commit');
  await waitFor(() => document.body.textContent.includes('已创建签名提交'), 8000, 'signed commit toast');
  equal(commitRequests.length, 2, 'second commit request sent');
  equal(commitRequests[1].body.sign, true, 'UI sends sign:true when checked');
  equal(commitRequests[1].headers['x-gitrail-token'], token, 'signed commit request carries session token');
  ok(/^gpgsig -----BEGIN SSH SIGNATURE-----/m.test(rawGit(repoPath, ['cat-file', 'commit', 'HEAD'])), 'signed commit stores an SSH signature');
  equal(rawGit(repoPath, ['log', '-1', '--format=%s']).trim(), 'signed from ui', 'signed commit subject');
  await waitFor(() => Boolean(document.querySelector('.detail-panel .commit-signature[data-signature-status=valid]')), 25000, 'valid signature verification block');
  const validBlock = document.querySelector('.commit-signature[data-signature-status=valid]');
  ok(validBlock.textContent.includes('签名有效'), 'valid signature labelled 签名有效');
  ok(validBlock.textContent.includes('SSH'), 'valid signature shows SSH format');
  ok(validBlock.textContent.includes('a6-ui@example.invalid'), 'valid signature shows signer identity');
  ok(validBlock.getAttribute('title').includes('SHA256:'), 'verification tooltip exposes key fingerprint');
  console.log('signed commit flow passed');

  // ---------------------------------------------------------------
  console.log('3 · signed but untrusted: presence and validity are distinguished');
  setGlobalConfig({ format: 'ssh', signingKey: keyPath });
  await clickRefresh();
  await waitFor(() => Boolean(document.querySelector('.detail-panel .commit-signature[data-signature-status=unverified]')), 25000, 'unverified signature block');
  const unverifiedBlock = document.querySelector('.commit-signature[data-signature-status=unverified]');
  ok(unverifiedBlock.textContent.includes('已签名 · 无法验证'), 'unverified signature labelled 已签名 · 无法验证');
  equal(unverifiedBlock.getAttribute('data-signature-reason'), 'untrusted', 'unverified reason is untrusted');
  ok(unverifiedBlock.textContent.includes('allowed_signers'), 'unverified SSH detail points at allowedSignersFile');
  setGlobalConfig(sshGlobal);
  await clickRefresh();
  await waitFor(() => Boolean(document.querySelector('.detail-panel .commit-signature[data-signature-status=valid]')), 25000, 'valid again after restoring allowed signers');
  console.log('unverified/valid display passed');

  // ---------------------------------------------------------------
  console.log('4 · signing failure keeps input, creates no commit, and plain retry still works');
  clickNav('变更');
  await waitForPage('.changes-page', 'changes page for failure flow');
  write(repoPath, 'fail-ui.txt', 'failing sign\n');
  rawGit(repoPath, ['add', 'fail-ui.txt']);
  await clickRefresh();
  await waitFor(() => Boolean(document.querySelector('#commit-sign')), 15000, 'signing checkbox before failure flow');
  await waitFor(() => document.body.textContent.includes('fail-ui.txt'), 15000, 'fail-ui file listed');
  fs.writeFileSync(keyPath, 'this is not a usable ssh key\n', 'utf8');
  setInputValue(document.querySelector('#commit-title'), 'must keep my title');
  setInputValue(document.querySelector('#commit-description'), 'must keep my description');
  const failBox = document.querySelector('#commit-sign');
  failBox.click();
  await waitFor(() => document.querySelector('#commit-sign').checked === true, 5000, 'sign checkbox toggled on for failure');
  const headBefore = headHash(repoPath);
  const countBefore = commitCount(repoPath);
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 10000, 'commit enabled before failing sign');
  document.querySelector('.commit-submit').click();
  await waitFor(() => Boolean(document.querySelector('.commit-form .form-error')), 20000, 'signing error shown');
  const formError = document.querySelector('.commit-form .form-error');
  ok(formError.textContent.includes('提交签名失败'), 'signing failure message shown: ' + formError.textContent);
  ok(formError.textContent.includes('未创建提交'), 'signing failure states no commit was created');
  ok(!formError.textContent.includes(sandbox) && !formError.textContent.includes(fwd(sandbox)), 'signing failure UI does not leak fixture paths');
  equal(document.querySelector('#commit-title').value, 'must keep my title', 'commit title preserved after signing failure');
  equal(document.querySelector('#commit-description').value, 'must keep my description', 'commit description preserved after signing failure');
  equal(document.querySelector('#commit-sign').checked, true, 'signing choice preserved after failure');
  equal(headHash(repoPath), headBefore, 'failed signed commit did not move HEAD');
  equal(commitCount(repoPath), countBefore, 'failed signed commit did not add a commit');
  equal(commitRequests.length, 3, 'third commit request was the failed signed attempt');
  equal(commitRequests[2].body.sign, true, 'failed request had sign:true');
  await waitFor(() => !document.querySelector('.commit-submit').disabled, 5000, 'commit re-enabled after failure');
  document.querySelector('#commit-sign').click();
  await waitFor(() => document.querySelector('#commit-sign').checked === false, 5000, 'sign checkbox toggled off');
  document.querySelector('.commit-submit').click();
  await waitFor(() => window.location.hash === '#/timeline' && Boolean(document.querySelector('.timeline-page')), 20000, 'navigated to timeline after unsigned retry');
  await waitFor(() => document.body.textContent.includes('已创建提交'), 8000, 'unsigned retry toast');
  equal(commitRequests.length, 4, 'fourth commit request was the unsigned retry');
  equal(commitRequests[3].body.sign, false, 'UI sends sign:false when unchecked');
  equal(rawGit(repoPath, ['log', '-1', '--format=%s']).trim(), 'must keep my title', 'unsigned retry committed the preserved title');
  ok(!/^gpgsig /m.test(rawGit(repoPath, ['cat-file', 'commit', 'HEAD'])), 'unsigned retry has no signature header');
  await waitFor(() => Boolean(document.querySelector('.detail-panel .commit-signature[data-signature-status=none]')), 25000, 'unsigned retry verification block');
  console.log('signing failure preservation passed');

  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('W2_SIGNING_UI_OK checks=' + checks);
} catch (error) {
  console.error('W2_SIGNING_UI_ERROR', error.stack || error);
  try { if (typeof document !== 'undefined' && document.body) console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 2000)); } catch {}
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  console.error('SERVER LOGS', serverLogs.slice(-2000));
  process.exitCode = 1;
} finally {
  try { window?.close?.(); } catch {}
  if (!serverExited) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { server.kill(); } catch {} resolve(); }, 3000);
      server.once('exit', () => { clearTimeout(timer); resolve(); });
      server.kill();
    });
  }
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
}
