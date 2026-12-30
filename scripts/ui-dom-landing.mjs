import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const demoPath = path.join(ROOT, 'demo-repo');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/welcome', width: 1440, height: 1000 });
window.document.body.innerHTML = '<div id="root"></div>';
window.document.documentElement.dataset.theme = 'light';
window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
window.scrollTo = () => {};
if (window.HTMLElement) window.HTMLElement.prototype.scrollIntoView = function () {};
if (window.HTMLDialogElement) { window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; }
window.localStorage.clear();
const realFetch = globalThis.fetch.bind(globalThis);
const fetchWrapper = (input, init) => realFetch(typeof input === 'string' ? new URL(input, BASE).toString() : input.url, init);
const globals = {
  window, document: window.document, navigator: window.navigator, location: window.location, history: window.history,
  localStorage: window.localStorage, sessionStorage: window.sessionStorage, HTMLElement: window.HTMLElement, Element: window.Element,
  Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, InputEvent: window.InputEvent,
  CustomEvent: window.CustomEvent, FormData: window.FormData, File: window.File, Blob: window.Blob, FileReader: window.FileReader,
  DOMParser: window.DOMParser, XMLHttpRequest: window.XMLHttpRequest, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0), cancelAnimationFrame: (id) => clearTimeout(id),
  matchMedia: window.matchMedia, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, Image: window.Image,
  HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLDialogElement: window.HTMLDialogElement,
  HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment,
  NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper,
};
for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
const errors = [];
window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandledRejection: ' + (reason?.stack || reason)));
async function waitFor(predicate, timeout = 25000, label = '') { const start = Date.now(); while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); } throw new Error('waitFor timeout: ' + label); }
const byText = (selector, text) => Array.from(document.querySelectorAll(selector)).find((element) => (element.textContent || '').includes(text));
function setInputValue(element, value) { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(element, value); element.dispatchEvent(new window.Event('input', { bubbles: true })); }

try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.landing')), 10000, 'landing');
  ok(document.querySelector('.landing-art__slogan').textContent.includes('看得见的航线'), 'landing headline');
  const heading = () => document.querySelector('.landing h1')?.textContent;
  equal(heading(), '打开一个 Git 仓库', 'main heading for open');
  equal(document.querySelectorAll('.landing-tabs button').length, 3);
  ok(document.querySelectorAll('.landing-graphic__label').length >= 3, 'rail illustration labels');
  ok(document.querySelector('.landing-demo').textContent.includes('Aster Notes'), 'demo CTA');
  console.log('landing loaded, recents', document.querySelectorAll('.recent-row').length);
  document.querySelector('#landing-tab-open').focus();
  document.querySelector('#landing-tab-open').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await waitFor(() => Boolean(document.querySelector('#landing-new-path')), 3000, 'arrow-key switches landing tab');
  equal(document.activeElement?.id, 'landing-tab-new', 'landing tab focus follows arrow key');
  equal(document.querySelector('#landing-tab-new').getAttribute('aria-selected'), 'true', 'landing tab aria-selected updated');
  equal(heading(), '新建一个 Git 仓库', 'main heading for create');
  console.log('landing tabs keyboard navigation passed');
  byText('.landing-tabs button', '新建仓库').click();
  await waitFor(() => Boolean(document.querySelector('#landing-new-path')), 3000, 'new repo tab');
  byText('.landing-tabs button', '克隆远程').click();
  await waitFor(() => Boolean(document.querySelector('#landing-clone-url')), 3000, 'clone tab');
  equal(heading(), '克隆一个远程仓库', 'main heading for clone');
  byText('.landing-tabs button', '打开仓库').click();
  await waitFor(() => Boolean(document.querySelector('#landing-open-path')), 3000, 'open tab');
  setInputValue(document.querySelector('#landing-open-path'), 'C:/definitely-not-a-gitrepo-ui-test');
  document.querySelector('.landing-form .landing-submit').click();
  await waitFor(() => Boolean(document.querySelector('.landing-alert')), 20000, 'invalid path alert');
  ok(document.querySelector('.landing-alert').textContent.includes('路径不存在'), 'invalid path shows helpful error');
  console.log('landing tabs and error state passed');
  document.querySelector('.landing-demo').click();
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 30000, 'timeline after demo load');
  await waitFor(() => document.querySelectorAll('.commit-row').length === 22, 60000, 'demo timeline rows');
  equal(window.localStorage.getItem('gitrail.lastRepo'), demoPath);
  equal(window.location.hash, '#/timeline');
  console.log('demo open via landing passed');
  equal(errors.length, 0, 'no captured page errors: ' + errors.join(' | '));
  console.log('LANDING_FLOW_OK checks=' + checks);
} catch (error) {
  console.error('LANDING FLOW ERROR', error.stack || error);
  console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1600));
  console.error('CAPTURED ERRORS', errors.slice(0, 8));
  process.exitCode = 1;
}
