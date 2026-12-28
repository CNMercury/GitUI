import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';
import { gitOrThrow } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-force-ui-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeout = 20000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    let value = false;
    try { value = await predicate(); } catch { value = false; }
    if (value) return;
    await sleep(80);
  }
  throw new Error('waitFor timeout: ' + label);
}
async function gitOk(repo, args) {
  return (await gitOrThrow(repo, args)).stdout.trim();
}

// Build a diverged repository: origin/main has one remote-only commit, local main has one local-only commit.
const bare = path.join(SANDBOX, 'origin.git');
const work = path.join(SANDBOX, 'work');
const other = path.join(SANDBOX, 'other');
await gitOrThrow(SANDBOX, ['init', '--bare', bare]);
fs.mkdirSync(work, { recursive: true });
await gitOrThrow(work, ['init', '-b', 'main']);
await gitOrThrow(work, ['config', 'user.name', 'Tester']);
await gitOrThrow(work, ['config', 'user.email', 'tester@example.invalid']);
fs.writeFileSync(path.join(work, 'base.txt'), 'base\n');
await gitOrThrow(work, ['add', '.']);
await gitOrThrow(work, ['commit', '-m', 'base']);
await gitOrThrow(work, ['remote', 'add', 'origin', bare.split(path.sep).join('/')]);
await gitOrThrow(work, ['push', '-u', 'origin', 'main']);
await gitOrThrow(SANDBOX, ['clone', '-b', 'main', bare, other]);
await gitOrThrow(other, ['config', 'user.name', 'Other']);
await gitOrThrow(other, ['config', 'user.email', 'other@example.invalid']);
fs.writeFileSync(path.join(other, 'remote.txt'), 'remote one\n');
await gitOrThrow(other, ['add', '.']);
await gitOrThrow(other, ['commit', '-m', 'remote one']);
await gitOrThrow(other, ['push', 'origin', 'main']);
await gitOrThrow(work, ['fetch', 'origin']);
fs.writeFileSync(path.join(work, 'local.txt'), 'local one\n');
await gitOrThrow(work, ['add', '.']);
await gitOrThrow(work, ['commit', '-m', 'local one']);
const remoteHash = await gitOk(bare, ['rev-parse', 'refs/heads/main']);
const localHash = await gitOk(work, ['rev-parse', 'HEAD']);

const probe = net.createServer();
await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const dataDir = path.join(SANDBOX, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const serverEnv = { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '' };
delete serverEnv.GITRAIL_GIT_BRIDGE_DIR; delete serverEnv.GITHUB_TOKEN; delete serverEnv.GH_TOKEN; delete serverEnv.GITHUB_OAUTH_CLIENT_ID;
const child = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], { cwd: ROOT, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLogs = '';
let exited = false;
child.stdout.on('data', (data) => { serverLogs += String(data); });
child.stderr.on('data', (data) => { serverLogs += String(data); });
child.once('exit', () => { exited = true; });
const BASE = 'http://127.0.0.1:' + port;

try {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (exited) throw new Error('Gitrail server exited early: ' + serverLogs);
    try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
    await sleep(100);
    if (attempt === 199) throw new Error('Gitrail server did not become healthy: ' + serverLogs);
  }

  const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
  const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
  const window = new Window({ url: BASE + '/#/remotes', width: 1440, height: 1000 });
  window.document.body.innerHTML = '<div id="root"></div>';
  window.document.documentElement.dataset.theme = 'light';
  window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  window.scrollTo = () => {};
  if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
  if (window.HTMLDialogElement) {
    window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  }
  window.localStorage.setItem('gitrail.lastRepo', work);
  window.localStorage.setItem('gitrail.theme', 'light');

  const realFetch = globalThis.fetch.bind(globalThis);
  const fetchWrapper = (input, init) => {
    const raw = typeof input === 'string' ? input : input.url;
    const url = new URL(raw, BASE);
    return realFetch(url.toString(), init);
  };
  const globals = {
    window, document: window.document, navigator: window.navigator, location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage, HTMLElement: window.HTMLElement, Element: window.Element,
    Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, InputEvent: window.InputEvent,
    CustomEvent: window.CustomEvent, FormData: window.FormData, File: window.File, Blob: window.Blob, FileReader: window.FileReader,
    DOMParser: window.DOMParser, XMLHttpRequest: window.XMLHttpRequest, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (callback) => setTimeout(() => callback(performance.now()), 0), cancelAnimationFrame: (id) => clearTimeout(id),
    matchMedia: window.matchMedia, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, Image: window.Image,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement, HTMLDialogElement: window.HTMLDialogElement,
    HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment,
    NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper,
  };
  for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
  const errors = [];
  window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
  process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));

  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.remotes-page')), 40000, 'remotes page loaded');
  await waitFor(() => document.querySelectorAll('.tracking-table tbody tr').length >= 1, 20000, 'tracking table loaded');
  ok(document.querySelector('.force-push-trigger'), 'force push trigger is visible for the current branch');
  ok(!document.querySelector('.force-push-trigger').disabled, 'force push trigger enabled for diverged upstream branch');
  console.log('remotes page loaded with force-push trigger');

  // 1 · open the confirmation modal and verify the overwritten commits and explicit lease are shown.
  document.querySelector('.force-push-trigger').click();
  await waitFor(() => Boolean(document.querySelector('dialog[open] .force-push-modal')), 8000, 'force push modal opens');
  await waitFor(() => Boolean(document.querySelector('dialog[open] .force-push-lease')), 12000, 'force preview loads');
  const dialog = document.querySelector('dialog[open]');
  const text = dialog.textContent;
  ok(text.includes('安全强推（force-with-lease）'), 'modal title explains force-with-lease');
  ok(text.includes('--force-with-lease=refs/heads/main:' + remoteHash), 'modal displays explicit expected lease ref and full oid');
  ok(text.includes('将被覆盖的远端提交'), 'modal labels overwritten remote commits');
  eq(dialog.querySelectorAll('.force-push-commits li').length, 1, 'one overwritten remote commit listed');
  ok(dialog.querySelector('.force-push-commits').textContent.includes('remote one'), 'overwritten remote commit subject shown');
  ok(text.includes('绝不使用裸 --force'), 'modal states bare force is never used');
  const confirmButton = dialog.querySelector('.force-push-confirm');
  ok(confirmButton, 'force confirm button exists');
  ok(confirmButton.disabled, 'confirm button is disabled before acknowledgement');
  const ack = dialog.querySelector('#force-push-ack');
  ok(ack && !ack.checked, 'acknowledgement checkbox starts unchecked');
  ack.click();
  await waitFor(() => ack.checked, 2000, 'acknowledgement checkbox toggles');
  await waitFor(() => !confirmButton.disabled, 4000, 'confirm button enables after acknowledgement');
  console.log('force push preview + acknowledgement guard passed');

  // 2 · confirm: the existing sync task pipeline applies --force-with-lease and updates the remote.
  confirmButton.click();
  await waitFor(() => !document.querySelector('dialog[open]'), 8000, 'modal closes after confirm');
  await waitFor(async () => (await gitOk(bare, ['rev-parse', 'refs/heads/main'])) === localHash, 20000, 'remote updated to local HEAD by force-with-lease push');
  await waitFor(() => document.body.textContent.includes('已安全强推当前分支到 origin'), 10000, 'success toast shown');
  await waitFor(() => document.querySelector('.force-push-trigger')?.disabled === true, 12000, 'force trigger disabled again after branches sync');
  ok(document.querySelector('.force-push-trigger').title.includes('无需强推'), 'button explains why force push is no longer needed');
  ok(!document.body.textContent.includes('--force '), 'successful UI never shows bare force usage');
  console.log('force push task + refresh passed');

  // 3 · removing the upstream disables the force-push action with an explicit reason.
  await gitOrThrow(work, ['branch', '--unset-upstream']);
  const refreshButton = Array.from(document.querySelectorAll('.page-header__actions button')).find((button) => (button.textContent || '').includes('刷新'));
  ok(refreshButton, 'remotes refresh button exists');
  await waitFor(() => !refreshButton.disabled, 10000, 'remotes refresh button enabled');
  refreshButton.click();
  await waitFor(() => {
    const button = document.querySelector('.force-push-trigger');
    return Boolean(button && button.disabled && (button.getAttribute('title') || '').includes('尚未配置上游'));
  }, 15000, 'force trigger disabled with no-upstream reason');
  ok(document.querySelector('.force-push-trigger').disabled, 'force push is disabled without a configured upstream');
  eq(document.querySelector('.force-push-trigger').getAttribute('title'), '当前分支尚未配置上游分支，无法安全强推。', 'disabled reason is shown as tooltip');
  console.log('no-upstream disabled state passed');

  eq(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('FORCE_LEASE_UI_OK checks=' + checks);
} catch (error) {
  console.error('FORCE LEASE UI ERROR', error.stack || error);
  console.error('CAPTURED LOGS', serverLogs.slice(-2000));
  process.exitCode = 1;
} finally {
  if (!exited) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill();
    });
  }
}
