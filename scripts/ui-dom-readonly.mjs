import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.UI_TEST_BASE || 'http://127.0.0.1:4173';
const repoPath = process.env.UI_READONLY_REPO || 'C:/Users/Administrator/Desktop/ZXS';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
async function waitFor(predicate, timeout = 20000, label = '') { const start = Date.now(); while (Date.now() - start < timeout) { if (await predicate()) return; await sleep(80); } throw new Error('waitFor timeout: ' + label); }
const realFetch = globalThis.fetch.bind(globalThis);
const res = await realFetch(BASE + '/api/repo?path=' + encodeURIComponent(repoPath)); const body = await res.json();
if (!body.repo) throw new Error('Repo did not load: ' + JSON.stringify(body));
if (body.repo.writable !== false) { console.log('SKIP: repo is writable in this environment'); process.exit(0); }

const html = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const jsName = html.match(/src="\/assets\/([^"]+\.js)"/)[1];
const window = new Window({ url: BASE + '/#/timeline', width: 1440, height: 1000 });
window.document.body.innerHTML = '<div id="root"></div>';
window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
window.scrollTo = () => {}; window.HTMLElement.prototype.scrollIntoView = function () {};
window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
window.localStorage.setItem('gitrail.lastRepo', repoPath); window.localStorage.setItem('gitrail.theme', 'light');
const fetchWrapper = (input, init) => realFetch(typeof input === 'string' ? new URL(input, BASE).toString() : input.url, init);
const globals = { window, document: window.document, navigator: window.navigator, location: window.location, history: window.history, localStorage: window.localStorage, sessionStorage: window.sessionStorage, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, InputEvent: window.InputEvent, CustomEvent: window.CustomEvent, FormData: window.FormData, File: window.File, Blob: window.Blob, FileReader: window.FileReader, DOMParser: window.DOMParser, XMLHttpRequest: window.XMLHttpRequest, getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0), cancelAnimationFrame: (id) => clearTimeout(id), matchMedia: window.matchMedia, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, Image: window.Image, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLDialogElement: window.HTMLDialogElement, HTMLFormElement: window.HTMLFormElement, HTMLButtonElement: window.HTMLButtonElement, SVGElement: window.SVGElement, DocumentFragment: window.DocumentFragment, NodeList: window.NodeList, HTMLCollection: window.HTMLCollection, Range: window.Range, fetch: fetchWrapper };
for (const [key, value] of Object.entries(globals)) { try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch {} }
const errors = []; window.addEventListener('error', (event) => errors.push('window.error: ' + (event.error?.stack || event.message)));
try {
  await import(pathToFileURL(path.join(ROOT, 'dist', 'assets', jsName)).href + '?t=' + Date.now());
  await waitFor(() => Boolean(document.querySelector('.timeline-page')), 30000, 'timeline page');
  await waitFor(() => Boolean(document.querySelector('.readonly-banner')), 30000, 'readonly banner');
  ok(document.querySelector('.readonly-banner').textContent.includes('当前仓库为只读'), 'readonly banner title');
  ok(document.querySelector('.readonly-banner').textContent.includes('普通 PowerShell'), 'readonly banner guidance');
  ok(document.querySelector('.readonly-banner .btn'), 'recheck button exists');
  await waitFor(() => document.querySelectorAll('.commit-row').length > 0, 30000, 'readonly repo still browsable');
  ok(errors.length === 0, 'no page errors');
  console.log('READONLY_FLOW_OK checks=' + checks, 'rows=' + document.querySelectorAll('.commit-row').length);
} catch (error) { console.error('READONLY FLOW ERROR', error.stack || error); console.error('BODY', document.body.textContent.replace(/\s+/g, ' ').slice(0, 1200)); process.exitCode = 1; }
