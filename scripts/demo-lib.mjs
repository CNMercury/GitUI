import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { DEMO_ROOT, DEMO_REPO, DEMO_ORIGIN } from '../server/paths.mjs';

const DAY = 24 * 60 * 60 * 1000;
const text = (...lines) => lines.join(String.fromCharCode(10)) + String.fromCharCode(10);

const AUTHORS = {
  lin: { name: '林知夏', email: 'lin@asternotes.dev' },
  shen: { name: '沈星野', email: 'shen@asternotes.dev' },
  xu: { name: '许南乔', email: 'xu@asternotes.dev' },
  zhou: { name: '周予安', email: 'zhou@asternotes.dev' },
};

function git(cwd, args, options = {}) {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.quotepath=false', ...args], {
    cwd,
    env: { ...process.env, ...(options.env || {}) },
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFail) {
    throw new Error('git ' + args.join(' ') + ' 失败: ' + (result.stderr || result.stdout || '').trim());
  }
  return result;
}

function dateEnv(daysAgo, author) {
  const date = new Date(Date.now() - daysAgo * DAY).toISOString();
  const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  if (author) { env.GIT_AUTHOR_NAME = author.name; env.GIT_AUTHOR_EMAIL = author.email; }
  return env;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function appendFile(root, rel, content) {
  fs.appendFileSync(path.join(root, rel), content, 'utf8');
}

function replaceInFile(root, rel, search, replacement) {
  const abs = path.join(root, rel);
  const before = fs.readFileSync(abs, 'utf8');
  if (!before.includes(search)) throw new Error('Cannot find snippet in ' + rel);
  fs.writeFileSync(abs, before.replace(search, replacement), 'utf8');
}

function commit(root, message, body, daysAgo, author = AUTHORS.lin) {
  git(root, ['add', '-A']);
  const args = ['commit', '-m', message];
  if (body) args.push('-m', body);
  git(root, args, { env: dateEnv(daysAgo, author) });
  return git(root, ['rev-parse', 'HEAD']).stdout.trim();
}

function merge(root, branch, message, daysAgo, author = AUTHORS.lin) {
  git(root, ['merge', '--no-ff', branch, '-m', message], { env: dateEnv(daysAgo, author) });
  return git(root, ['rev-parse', 'HEAD']).stdout.trim();
}

function tag(root, name, rev, message, daysAgo) {
  if (message) git(root, ['tag', '-a', name, rev, '-m', message], { env: dateEnv(daysAgo || 1, AUTHORS.lin) });
  else git(root, ['tag', name, rev]);
}

const styleV1 = text(
  ':root {',
  '  font-family: "Segoe UI", "Microsoft YaHei", sans-serif;',
  '  color: #24231f;',
  '  background: #f1eee5;',
  '}',
  '',
  'body { margin: 0; }',
  '.shell { max-width: 780px; margin: 0 auto; padding: 48px 24px; }',
  '.topbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 28px; }',
  '.brand { font-weight: 800; letter-spacing: -0.04em; font-size: 20px; }',
  '.badge { font-size: 12px; padding: 4px 10px; border: 1px solid #d6d0c2; border-radius: 99px; }',
  '.paper { background: #fffdf8; border: 1px solid #dfdacd; border-radius: 18px; padding: 38px; box-shadow: 0 16px 50px rgba(36, 35, 31, 0.08); }',
  '.title-input { width: 100%; border: 0; outline: 0; background: transparent; font: inherit; font-size: 34px; font-weight: 750; margin-bottom: 16px; }',
  '.note-input { width: 100%; min-height: 360px; border: 0; outline: 0; resize: vertical; background: transparent; font: inherit; font-size: 16px; line-height: 1.8; }',
);

const styleV2 = text(
  ':root {',
  '  --paper: #f6f2e8;',
  '  --paper-raised: #fffdf8;',
  '  --ink: #23231f;',
  '  --ink-soft: #69665d;',
  '  --line: #ddd7c9;',
  '  --moss: #2d5b46;',
  '  --clay: #c6673d;',
  '  font-family: "Segoe UI", "Microsoft YaHei", sans-serif;',
  '  color: var(--ink);',
  '  background: var(--paper);',
  '}',
  '',
  'body { margin: 0; background: radial-gradient(circle at 10% 0%, #fbf7ee 0, transparent 45%), var(--paper); }',
  '.shell { max-width: 840px; margin: 0 auto; padding: 56px 24px; }',
  '.topbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 28px; }',
  '.brand { font-weight: 800; letter-spacing: -0.04em; font-size: 20px; }',
  '.brand-dot { color: var(--clay); }',
  '.badge { font-size: 12px; padding: 5px 11px; color: var(--moss); background: #e7efe8; border-radius: 99px; font-weight: 600; }',
  '.paper { background: var(--paper-raised); border: 1px solid var(--line); border-radius: 20px; padding: 42px; box-shadow: 0 20px 60px rgba(50, 43, 30, 0.09); }',
  '.eyebrow { font-size: 11px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: var(--clay); }',
  '.title-input { width: 100%; border: 0; outline: 0; background: transparent; font: inherit; font-size: 38px; font-weight: 760; letter-spacing: -0.03em; margin: 8px 0 18px; }',
  '.note-input { width: 100%; min-height: 360px; border: 0; outline: 0; resize: vertical; background: transparent; font: inherit; font-size: 16px; line-height: 1.85; }',
  '.hint { border-top: 1px solid var(--line); padding-top: 16px; margin-top: 16px; color: var(--ink-soft); font-size: 12px; }',
);

const themeTs = text(
  'export const theme = {',
  '  paper: "#f6f2e8",',
  '  paperRaised: "#fffdf8",',
  '  ink: "#23231f",',
  '  inkSoft: "#69665d",',
  '  line: "#ddd7c9",',
  '  moss: "#2d5b46",',
  '  clay: "#c6673d",',
  '} as const;',
  '',
  'export type ThemeName = keyof typeof theme;',
);

const appV1 = text(
  'import { useState } from "react";',
  '',
  'export default function App() {',
  '  const [title, setTitle] = useState("未命名笔记");',
  '  return (',
  '    <main className="shell">',
  '      <header className="topbar">',
  '        <span className="brand">Aster<span className="brand-dot">.</span></span>',
  '        <span className="badge">本地草稿</span>',
  '      </header>',
  '      <section className="paper">',
  '        <span className="eyebrow">TODAY / 随手记</span>',
  '        <input className="title-input" value={title} onChange={(event) => setTitle(event.target.value)} aria-label="笔记标题" />',
  '        <textarea className="note-input" placeholder="从这里开始写下第一行……" aria-label="笔记内容" />',
  '        <p className="hint">本地优先 · 自动保存即将到来</p>',
  '      </section>',
  '    </main>',
  '  );',
  '}',
);

const editorV1 = text(
  'import { useMemo, useState } from "react";',
  'import { renderMarkdown } from "../utils/markdown";',
  '',
  'export function Editor() {',
  '  const [source, setSource] = useState("# 新的笔记\\n\\n从这里开始写作。");',
  '  const preview = useMemo(() => renderMarkdown(source), [source]);',
  '  return (',
  '    <div className="editor">',
  '      <textarea',
  '        className="editor-source"',
  '        value={source}',
  '        onChange={(event) => setSource(event.target.value)}',
  '        aria-label="Markdown 原文"',
  '      />',
  '      <article className="editor-preview" dangerouslySetInnerHTML={{ __html: preview }} />',
  '    </div>',
  '  );',
  '}',
);

const markdownV1 = text(
  'function escapeHtml(value: string) {',
  '  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");',
  '}',
  '',
  'export function renderMarkdown(source: string) {',
  '  const lines = source.split(/\\r?\\n/);',
  '  const html: string[] = [];',
  '  let inList = false;',
  '  for (const line of lines) {',
  '    if (line.startsWith("- ")) {',
  '      if (!inList) { html.push("<ul>"); inList = true; }',
  '      html.push("<li>" + escapeHtml(line.slice(2)) + "</li>");',
  '      continue;',
  '    }',
  '    if (inList) { html.push("</ul>"); inList = false; }',
  '    if (line.startsWith("### ")) html.push("<h3>" + escapeHtml(line.slice(4)) + "</h3>");',
  '    else if (line.startsWith("## ")) html.push("<h2>" + escapeHtml(line.slice(3)) + "</h2>");',
  '    else if (line.startsWith("# ")) html.push("<h1>" + escapeHtml(line.slice(2)) + "</h1>");',
  '    else if (line.trim() === "") html.push("<p></p>");',
  '    else html.push("<p>" + escapeHtml(line) + "</p>");',
  '  }',
  '  if (inList) html.push("</ul>");',
  '  return html.join("");',
  '}',
);

const editorV2 = text(
  'import { useEffect, useMemo, useState } from "react";',
  'import { renderMarkdown } from "../utils/markdown";',
  'import { loadDraft, saveDraft } from "../lib/storage";',
  '',
  'export function Editor() {',
  '  const [source, setSource] = useState(() => loadDraft() ?? "# 新的笔记\\n\\n从这里开始写作。");',
  '  const [savedAt, setSavedAt] = useState<Date | null>(null);',
  '  const preview = useMemo(() => renderMarkdown(source), [source]);',
  '',
  '  useEffect(() => {',
  '    const timer = window.setTimeout(() => {',
  '      saveDraft(source);',
  '      setSavedAt(new Date());',
  '    }, 600);',
  '    return () => window.clearTimeout(timer);',
  '  }, [source]);',
  '',
  '  return (',
  '    <div className="editor">',
  '      <textarea',
  '        className="editor-source"',
  '        value={source}',
  '        onChange={(event) => setSource(event.target.value)}',
  '        aria-label="Markdown 原文"',
  '      />',
  '      <article className="editor-preview" dangerouslySetInnerHTML={{ __html: preview }} />',
  '      <footer className="editor-status">{savedAt ? "草稿已自动保存" : "正在编辑"}</footer>',
  '    </div>',
  '  );',
  '}',
);

const storageV1 = text(
  'const DRAFT_KEY = "aster.notes.draft";',
  '',
  'export function loadDraft(): string | null {',
  '  try {',
  '    return window.localStorage.getItem(DRAFT_KEY);',
  '  } catch {',
  '    return null;',
  '  }',
  '}',
  '',
  'export function saveDraft(source: string) {',
  '  try {',
  '    window.localStorage.setItem(DRAFT_KEY, source);',
  '  } catch {',
  '    // Storage may be unavailable in private mode.',
  '  }',
  '}',
);

const editorV3 = text(
  'import { useEffect, useMemo, useRef, useState } from "react";',
  'import { renderMarkdown } from "../utils/markdown";',
  'import { loadDraft, saveDraft } from "../lib/storage";',
  '',
  'export function Editor() {',
  '  const [source, setSource] = useState(() => loadDraft() ?? "# 新的笔记\\n\\n从这里开始写作。");',
  '  const [savedAt, setSavedAt] = useState<Date | null>(null);',
  '  const previewRef = useRef<HTMLElement>(null);',
  '  const sourceRef = useRef<HTMLTextAreaElement>(null);',
  '  const preview = useMemo(() => renderMarkdown(source), [source]);',
  '',
  '  useEffect(() => {',
  '    const timer = window.setTimeout(() => {',
  '      saveDraft(source);',
  '      setSavedAt(new Date());',
  '    }, 600);',
  '    return () => window.clearTimeout(timer);',
  '  }, [source]);',
  '',
  '  useEffect(() => {',
  '    const input = sourceRef.current;',
  '    const previewEl = previewRef.current;',
  '    if (!input || !previewEl) return;',
  '    const syncScroll = () => {',
  '      const ratio = input.scrollTop / Math.max(1, input.scrollHeight - input.clientHeight);',
  '      previewEl.scrollTop = ratio * (previewEl.scrollHeight - previewEl.clientHeight);',
  '    };',
  '    input.addEventListener("scroll", syncScroll, { passive: true });',
  '    return () => input.removeEventListener("scroll", syncScroll);',
  '  }, []);',
  '',
  '  return (',
  '    <div className="editor">',
  '      <textarea ref={sourceRef} className="editor-source" value={source} onChange={(event) => setSource(event.target.value)} aria-label="Markdown 原文" />',
  '      <article ref={previewRef} className="editor-preview" dangerouslySetInnerHTML={{ __html: preview }} />',
  '      <footer className="editor-status">{savedAt ? "草稿已自动保存" : "正在编辑"}</footer>',
  '    </div>',
  '  );',
  '}',
);

const persistenceV1 = text(
  'export interface StoredWorkspace {',
  '  name: string;',
  '  updatedAt: string;',
  '}',
  '',
  'export function serializeWorkspace(workspace: StoredWorkspace) {',
  '  return JSON.stringify(workspace, null, 2);',
  '}',
  '',
  'export function parseWorkspace(raw: string): StoredWorkspace | null {',
  '  try {',
  '    const value = JSON.parse(raw) as Partial<StoredWorkspace>;',
  '    if (!value.name || !value.updatedAt) return null;',
  '    return { name: value.name, updatedAt: value.updatedAt };',
  '  } catch {',
  '    return null;',
  '  }',
  '}',
);

const settingsV1 = text(
  'import { useState } from "react";',
  '',
  'export function SettingsPanel() {',
  '  const [serif, setSerif] = useState(false);',
  '  const [focusMode, setFocusMode] = useState(true);',
  '  return (',
  '    <aside className="settings-panel" aria-label="写作设置">',
  '      <h2>写作体验</h2>',
  '      <label className="setting-row">',
  '        <span>衬线正文字体</span>',
  '        <input type="checkbox" checked={serif} onChange={(event) => setSerif(event.target.checked)} />',
  '      </label>',
  '      <label className="setting-row">',
  '        <span>专注模式</span>',
  '        <input type="checkbox" checked={focusMode} onChange={(event) => setFocusMode(event.target.checked)} />',
  '      </label>',
  '    </aside>',
  '  );',
  '}',
);

const editorFix = text(
  'import { useEffect, useMemo, useRef, useState } from "react";',
  'import { renderMarkdown } from "../utils/markdown";',
  'import { loadDraft, saveDraft } from "../lib/storage";',
  '',
  'export function Editor() {',
  '  const [source, setSource] = useState(() => loadDraft() ?? "# 新的笔记\\n\\n从这里开始写作。");',
  '  const [savedAt, setSavedAt] = useState<Date | null>(null);',
  '  const previewRef = useRef<HTMLElement>(null);',
  '  const sourceRef = useRef<HTMLTextAreaElement>(null);',
  '  const scrollRatio = useRef(0);',
  '  const preview = useMemo(() => renderMarkdown(source), [source]);',
  '',
  '  useEffect(() => {',
  '    const timer = window.setTimeout(() => {',
  '      saveDraft(source);',
  '      setSavedAt(new Date());',
  '    }, 600);',
  '    return () => window.clearTimeout(timer);',
  '  }, [source]);',
  '',
  '  useEffect(() => {',
  '    const previewEl = previewRef.current;',
  '    if (previewEl) previewEl.scrollTop = scrollRatio.current * (previewEl.scrollHeight - previewEl.clientHeight);',
  '  }, [preview]);',
  '',
  '  useEffect(() => {',
  '    const input = sourceRef.current;',
  '    const previewEl = previewRef.current;',
  '    if (!input || !previewEl) return;',
  '    const syncScroll = () => {',
  '      const max = Math.max(1, input.scrollHeight - input.clientHeight);',
  '      const ratio = input.scrollTop / max;',
  '      scrollRatio.current = ratio;',
  '      previewEl.scrollTop = ratio * (previewEl.scrollHeight - previewEl.clientHeight);',
  '    };',
  '    input.addEventListener("scroll", syncScroll, { passive: true });',
  '    return () => input.removeEventListener("scroll", syncScroll);',
  '  }, []);',
  '',
  '  return (',
  '    <div className="editor">',
  '      <textarea ref={sourceRef} className="editor-source" value={source} onChange={(event) => setSource(event.target.value)} aria-label="Markdown 原文" />',
  '      <article ref={previewRef} className="editor-preview" dangerouslySetInnerHTML={{ __html: preview }} />',
  '      <footer className="editor-status">{savedAt ? "草稿已自动保存" : "正在编辑"}</footer>',
  '    </div>',
  '  );',
  '}',
);

const checkScript = text(
  'import { readFileSync } from "node:fs";',
  '',
  'const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));',
  'if (!pkg.version) throw new Error("package.json is missing a version");',
  'console.log("Preflight OK · Aster Notes " + pkg.version);',
);

const fuzzyV1 = text(
  'export interface FuzzyMatch {',
  '  score: number;',
  '  positions: number[];',
  '}',
  '',
  'export function fuzzyMatch(query: string, value: string): FuzzyMatch | null {',
  '  const needle = query.toLowerCase();',
  '  const haystack = value.toLowerCase();',
  '  let cursor = 0;',
  '  const positions: number[] = [];',
  '  for (const character of needle) {',
  '    const found = haystack.indexOf(character, cursor);',
  '    if (found === -1) return null;',
  '    positions.push(found);',
  '    cursor = found + 1;',
  '  }',
  '  return { score: positions.length * 4 - (positions[positions.length - 1] - positions[0]), positions };',
  '}',
);

const paletteV1 = text(
  'import { useEffect, useMemo, useState } from "react";',
  'import { fuzzyMatch } from "../utils/fuzzy";',
  '',
  'const COMMANDS = [',
  '  { id: "new-note", label: "新建笔记", hint: "N" },',
  '  { id: "export", label: "导出 Markdown", hint: "E" },',
  '  { id: "settings", label: "打开写作设置", hint: "S" },',
  '];',
  '',
  'export function CommandPalette() {',
  '  const [open, setOpen] = useState(false);',
  '  const [query, setQuery] = useState("");',
  '  const results = useMemo(() => COMMANDS.filter((command) => !query.trim() || fuzzyMatch(query, command.label)), [query]);',
  '  useEffect(() => {',
  '    const onKeyDown = (event: KeyboardEvent) => {',
  '      if ((event.ctrlKey || event.metaKey) && event.key === "k") { event.preventDefault(); setOpen((value) => !value); }',
  '      if (event.key === "Escape") setOpen(false);',
  '    };',
  '    window.addEventListener("keydown", onKeyDown);',
  '    return () => window.removeEventListener("keydown", onKeyDown);',
  '  }, []);',
  '  if (!open) return null;',
  '  return (',
  '    <div className="command-layer">',
  '      <section className="command-panel" role="dialog" aria-label="命令面板">',
  '        <input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="输入命令…" />',
  '        <ul>{results.map((command) => <li key={command.id}><span>{command.label}</span><kbd>{command.hint}</kbd></li>)}</ul>',
  '      </section>',
  '    </div>',
  '  );',
  '}',
);

const paletteV2 = text(
  'import { useEffect, useMemo, useRef, useState } from "react";',
  'import { fuzzyMatch } from "../utils/fuzzy";',
  '',
  'interface Command { id: string; label: string; hint: string; }',
  'const COMMANDS: Command[] = [',
  '  { id: "new-note", label: "新建笔记", hint: "N" },',
  '  { id: "export", label: "导出 Markdown", hint: "E" },',
  '  { id: "settings", label: "打开写作设置", hint: "S" },',
  '  { id: "toggle-focus", label: "切换专注模式", hint: "F" },',
  '];',
  '',
  'export function CommandPalette() {',
  '  const [open, setOpen] = useState(false);',
  '  const [query, setQuery] = useState("");',
  '  const [activeIndex, setActiveIndex] = useState(0);',
  '  const inputRef = useRef<HTMLInputElement>(null);',
  '  const results = useMemo(() => COMMANDS.filter((command) => !query.trim() || fuzzyMatch(query, command.label)), [query]);',
  '  useEffect(() => {',
  '    const onKeyDown = (event: KeyboardEvent) => {',
  '      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setOpen((value) => !value); setQuery(""); setActiveIndex(0); }',
  '      if (!open) return;',
  '      if (event.key === "Escape") setOpen(false);',
  '      if (event.key === "ArrowDown") { event.preventDefault(); setActiveIndex((index) => Math.min(results.length - 1, index + 1)); }',
  '      if (event.key === "ArrowUp") { event.preventDefault(); setActiveIndex((index) => Math.max(0, index - 1)); }',
  '      if (event.key === "Enter") { event.preventDefault(); setOpen(false); }',
  '    };',
  '    window.addEventListener("keydown", onKeyDown);',
  '    return () => window.removeEventListener("keydown", onKeyDown);',
  '  }, [open, results.length]);',
  '  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);',
  '  if (!open) return null;',
  '  return (',
  '    <div className="command-layer" onClick={() => setOpen(false)}>',
  '      <section className="command-panel" role="dialog" aria-modal="true" aria-label="命令面板" onClick={(event) => event.stopPropagation()}>',
  '        <input ref={inputRef} value={query} onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }} placeholder="输入命令…" aria-label="搜索命令" />',
  '        <ul role="listbox">',
  '          {results.map((command, index) => (',
  '            <li key={command.id} role="option" aria-selected={index === activeIndex} onMouseEnter={() => setActiveIndex(index)}>',
  '              <span>{command.label}</span><kbd>{command.hint}</kbd>',
  '            </li>',
  '          ))}',
  '        </ul>',
  '        {results.length === 0 ? <p className="command-empty">没有找到匹配的命令</p> : null}',
  '        <footer>↑↓ 选择 · Enter 执行 · Esc 关闭</footer>',
  '      </section>',
  '    </div>',
  '  );',
  '}',
);

const emptyStateV1 = text(
  'export function EmptyState() {',
  '  return (',
  '    <section className="empty-state">',
  '      <span className="empty-state-mark">A</span>',
  '      <h2>这里还很安静</h2>',
  '      <p>写下一行文字，或者按 Ctrl + K 唤起命令面板。</p>',
  '      <button type="button">新建第一篇笔记</button>',
  '    </section>',
  '  );',
  '}',
);

const paletteV3 = paletteV2
  .replace('if (!open) return null;', 'if (!open) return null;' + String.fromCharCode(10) + '  const activeId = results[activeIndex]?.id;')
  .replace('aria-label="命令面板"', 'aria-label="命令面板" aria-describedby="command-help"')
  .replace('<footer>↑↓ 选择 · Enter 执行 · Esc 关闭</footer>', '<footer id="command-help">↑↓ 选择 · Enter 执行 · Esc 关闭</footer>');

const settingsV2 = text(
  'import { useState } from "react";',
  '',
  'export function SettingsPanel() {',
  '  const [serif, setSerif] = useState(false);',
  '  const [focusMode, setFocusMode] = useState(true);',
  '  return (',
  '    <aside className="settings-panel" aria-label="写作设置">',
  '      <h2>写作体验</h2>',
  '      <label className="setting-row">',
  '        <span><strong>衬线正文字体</strong><small>为长文阅读换一种节奏</small></span>',
  '        <input type="checkbox" checked={serif} onChange={(event) => setSerif(event.target.checked)} />',
  '      </label>',
  '      <label className="setting-row">',
  '        <span><strong>专注模式</strong><small>隐藏次要界面，只留下当前段落</small></span>',
  '        <input type="checkbox" checked={focusMode} onChange={(event) => setFocusMode(event.target.checked)} />',
  '      </label>',
  '    </aside>',
  '  );',
  '}',
);

const exportV1 = text(
  'export interface ExportOptions {',
  '  includeTitle: boolean;',
  '  format: "markdown" | "html";',
  '}',
  '',
  'export function toExportDocument(title: string, body: string, options: ExportOptions) {',
  '  if (options.format === "html") return "<article><h1>" + title + "</h1>" + body + "</article>";',
  '  return (options.includeTitle ? "# " + title + "\\n\\n" : "") + body;',
  '}',
);

const exportDialogV1 = text(
  'import { useState } from "react";',
  'import { toExportDocument } from "../lib/export";',
  '',
  'export function ExportDialog() {',
  '  const [open, setOpen] = useState(false);',
  '  const [includeTitle, setIncludeTitle] = useState(true);',
  '  if (!open) return <button type="button" onClick={() => setOpen(true)}>导出文档</button>;',
  '  return (',
  '    <div className="export-dialog" role="dialog" aria-label="导出文档">',
  '      <h2>导出为 Markdown</h2>',
  '      <label><input type="checkbox" checked={includeTitle} onChange={(event) => setIncludeTitle(event.target.checked)} /> 包含文档标题</label>',
  '      <button type="button" onClick={() => { toExportDocument("未命名笔记", "正文", { includeTitle, format: "markdown" }); setOpen(false); }}>生成文件</button>',
  '    </div>',
  '  );',
  '}',
);

const exportV2 = text(
  'export interface ExportOptions {',
  '  includeTitle: boolean;',
  '  embedAssets: boolean;',
  '  format: "markdown" | "html";',
  '}',
  '',
  'export function toExportDocument(title: string, body: string, options: ExportOptions) {',
  '  if (options.format === "html") return "<article><h1>" + title + "</h1>" + body + "</article>";',
  '  const heading = options.includeTitle ? "# " + title + "\\n\\n" : "";',
  '  return heading + body + (options.embedAssets ? "\\n\\n<!-- 图片以 data URL 内嵌 -->" : "");',
  '}',
);

const exportDialogV2 = text(
  'import { useState } from "react";',
  'import { toExportDocument } from "../lib/export";',
  '',
  'export function ExportDialog() {',
  '  const [open, setOpen] = useState(false);',
  '  const [includeTitle, setIncludeTitle] = useState(true);',
  '  const [embedAssets, setEmbedAssets] = useState(true);',
  '  if (!open) return <button type="button" onClick={() => setOpen(true)}>导出文档</button>;',
  '  return (',
  '    <div className="export-dialog" role="dialog" aria-label="导出文档">',
  '      <h2>导出为 Markdown</h2>',
  '      <label><input type="checkbox" checked={includeTitle} onChange={(event) => setIncludeTitle(event.target.checked)} /> 包含文档标题</label>',
  '      <label><input type="checkbox" checked={embedAssets} onChange={(event) => setEmbedAssets(event.target.checked)} /> 内嵌本地图片资源</label>',
  '      <button type="button" onClick={() => { toExportDocument("未命名笔记", "正文", { includeTitle, embedAssets, format: "markdown" }); setOpen(false); }}>生成文件</button>',
  '    </div>',
  '  );',
  '}',
);

const contrib = text(
  '# 参与贡献',
  '',
  '感谢你愿意让 Aster Notes 更好用。提交改动前，请先创建主题分支：',
  '',
  '~~~bash',
  'git switch -c feature/your-topic',
  '~~~',
  '',
  '## 提交约定',
  '',
  '- 标题使用祈使句，不超过 50 个字符。',
  '- 一次提交只做一件事，正文说明动机与取舍。',
  '- UI 改动请附上浅色与深色两种截图。',
  '',
  '## 分支命名',
  '',
  '- 功能使用 feature/ 前缀',
  '- 修复使用 fix/ 前缀',
  '',
);

function resetDemo() {
  for (const target of [DEMO_REPO, DEMO_ORIGIN]) {
    const resolved = path.resolve(target);
    if (path.dirname(resolved) !== path.resolve(DEMO_ROOT)) throw new Error('Refusing to remove path outside demo root: ' + resolved);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

const editorStyles = text(
  '',
  '/* Markdown editor */',
  '.editor { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 28px; text-align: left; }',
  '.editor-source { width: 100%; min-height: 360px; border: 0; outline: 0; resize: vertical; background: transparent; color: var(--ink); font: 15px/1.85 ui-monospace, SFMono-Regular, Consolas, monospace; }',
  '.editor-preview { max-height: 360px; overflow: auto; padding: 0 4px 0 28px; border-left: 1px solid var(--line); line-height: 1.8; }',
  '.editor-preview h1 { font-size: 28px; margin: 0 0 16px; }',
  '.editor-preview h2 { font-size: 20px; margin: 24px 0 8px; }',
  '.editor-status { grid-column: 1 / -1; min-height: 18px; color: var(--ink-soft); font-size: 12px; }',
);

const commandStyles = text(
  '',
  '/* Command palette */',
  '.command-layer { position: fixed; inset: 0; display: grid; place-items: start center; padding-top: 16vh; background: rgba(28, 25, 19, 0.4); backdrop-filter: blur(6px); z-index: 20; }',
  '.command-panel { width: min(560px, 90vw); overflow: hidden; border: 1px solid var(--line); border-radius: 18px; background: var(--paper-raised); box-shadow: 0 30px 80px rgba(28, 25, 19, 0.24); }',
  '.command-panel input { box-sizing: border-box; width: 100%; border: 0; border-bottom: 1px solid var(--line); outline: 0; padding: 18px 20px; background: transparent; color: var(--ink); font: inherit; font-size: 16px; }',
  '.command-panel ul { list-style: none; margin: 0; padding: 8px; }',
  '.command-panel li { display: flex; justify-content: space-between; padding: 11px 12px; border-radius: 9px; }',
  '.command-panel li[aria-selected="true"] { background: #e9efe7; color: var(--moss); }',
  '.command-panel kbd { border: 1px solid var(--line); border-radius: 6px; padding: 1px 7px; font: 12px ui-monospace, monospace; background: var(--paper); }',
  '.command-panel footer, .command-empty { margin: 0; padding: 12px 20px; border-top: 1px solid var(--line); color: var(--ink-soft); font-size: 12px; }',
);

const emptyStyles = text(
  '',
  '/* Empty state */',
  '.empty-state { display: grid; justify-items: center; gap: 10px; padding: 56px 24px; border: 1px dashed var(--line); border-radius: 20px; text-align: center; }',
  '.empty-state-mark { display: grid; place-items: center; width: 52px; height: 52px; border-radius: 16px; background: #e9efe7; color: var(--moss); font-size: 22px; font-weight: 800; }',
  '.empty-state h2 { margin: 4px 0 0; font-size: 22px; }',
  '.empty-state p { margin: 0; color: var(--ink-soft); }',
  '.empty-state button { margin-top: 8px; border: 0; border-radius: 10px; padding: 10px 16px; background: var(--moss); color: #fff; font: inherit; cursor: pointer; }',
);

const extraStyles = text(
  '',
  '/* Settings, export and supporting surfaces */',
  '.settings-panel { margin-top: 22px; padding: 22px 26px; border: 1px solid var(--line); border-radius: 16px; background: var(--paper-raised); }',
  '.settings-panel h2 { margin: 0 0 12px; font-size: 16px; }',
  '.setting-row { display: flex; align-items: center; justify-content: space-between; gap: 18px; padding: 10px 0; cursor: pointer; }',
  '.setting-row strong { display: block; font-size: 14px; }',
  '.setting-row small { display: block; margin-top: 2px; color: var(--ink-soft); font-size: 12px; }',
  '.export-dialog { margin-top: 20px; padding: 22px 26px; border: 1px solid var(--line); border-radius: 16px; background: var(--paper-raised); }',
  '.export-dialog label { display: block; margin: 10px 0; }',
);

function makePkg(version, extraScripts) {
  return {
    name: 'aster-notes',
    private: true,
    version: version,
    type: 'module',
    description: 'A calm, local-first Markdown notebook.',
    scripts: { dev: 'vite', build: 'tsc && vite build', preview: 'vite preview', ...(extraScripts || {}) },
    dependencies: { react: '^19.1.0', 'react-dom': '^19.1.0', 'lucide-react': '^0.468.0' },
    devDependencies: { vite: '^6.3.0', typescript: '^5.8.2' },
  };
}

function json(value) { return JSON.stringify(value, null, 2) + String.fromCharCode(10); }

function appendStyles(root, content) { appendFile(root, 'src/styles.css', content); }

export async function ensureDemo(options = {}) {
  const reset = Boolean(options.reset);
  if (!reset) {
    try { fs.accessSync(path.join(DEMO_REPO, '.git')); return { root: DEMO_REPO, created: false }; } catch {}
  }
  resetDemo();
  const root = DEMO_REPO;
  fs.mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', AUTHORS.lin.name]);
  git(root, ['config', 'user.email', AUTHORS.lin.email]);
  git(root, ['config', 'core.autocrlf', 'false']);

  writeFiles(root, {
    'README.md': text(
      '# Aster Notes',
      '',
      '> 一片安静、专注的写作空间。',
      '',
      'Aster Notes 是一个本地优先的 Markdown 笔记应用，围绕“写下去”这件事设计。',
      '',
      '## 特性',
      '',
      '- 实时 Markdown 预览',
      '- 草稿自动保存',
      '- 命令面板与键盘导航',
      '- 轻量、无账户、离线可用',
      '',
      '## 开发',
      '',
      '~~~bash',
      'npm install',
      'npm run dev',
      '~~~',
    ),
    '.gitignore': text('node_modules', 'dist', '.DS_Store', '*.local'),
    'package.json': json(makePkg('0.1.0')),
    'index.html': text(
      '<!doctype html>',
      '<html lang="zh-CN">',
      '  <head>',
      '    <meta charset="UTF-8" />',
      '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
      '    <title>Aster Notes</title>',
      '  </head>',
      '  <body>',
      '    <div id="root"></div>',
      '    <script type="module" src="/src/main.tsx"></script>',
      '  </body>',
      '</html>',
    ),
    'src/main.tsx': text(
      'import { createRoot } from "react-dom/client";',
      'import App from "./App";',
      'import "./styles.css";',
      '',
      'createRoot(document.getElementById("root")!).render(<App />);',
    ),
    'src/App.tsx': appV1,
    'src/styles.css': styleV1,
  });
  commit(root, '初始化 Aster Notes 项目骨架', '建立 Vite + React + TypeScript 的最小起点，并写下第一版阅读纸面。', 18, AUTHORS.lin);

  writeFiles(root, { 'src/styles.css': styleV2, 'src/theme.ts': themeTs });
  const c2 = commit(root, '确立纸感主题与排版基线', '把颜色收敛为纸、墨、苔绿与陶土四组令牌，方便后续界面保持一致。', 17, AUTHORS.lin);
  tag(root, 'v0.1.0', c2);

  git(root, ['switch', '-c', 'feature/editor']);
  writeFiles(root, { 'src/components/Editor.tsx': editorV1, 'src/utils/markdown.ts': markdownV1 });
  let app = appV1
    .replace('import { useState } from "react";', 'import { useState } from "react";' + String.fromCharCode(10) + 'import { Editor } from "./components/Editor";')
    .replace('        <textarea className="note-input" placeholder="从这里开始写下第一行……" aria-label="笔记内容" />' + String.fromCharCode(10) + '        <p className="hint">本地优先 · 自动保存即将到来</p>', '        <Editor />');
  fs.writeFileSync(path.join(root, 'src/App.tsx'), app, 'utf8');
  appendStyles(root, editorStyles);
  commit(root, '添加 Markdown 编辑器的实时预览', '左写右读，先提供标题、段落与列表的最小渲染能力。', 16, AUTHORS.shen);

  writeFiles(root, { 'src/lib/storage.ts': storageV1, 'src/components/Editor.tsx': editorV2 });
  commit(root, '支持自动保存与草稿恢复', '输入停顿 600ms 后写入 localStorage，刷新页面也能找回未完成的文字。', 14.5, AUTHORS.shen);

  writeFiles(root, { 'src/components/Editor.tsx': editorV3 });
  commit(root, '优化长文档的预览滚动同步', '按滚动比例联动原文与预览面板，长文阅读时不再丢失位置感。', 12, AUTHORS.shen);

  git(root, ['switch', 'main']);
  writeFiles(root, { 'src/lib/persistence.ts': persistenceV1 });
  commit(root, '接入本地持久化适配层', '为工作区序列化预留窄接口，不让页面直接依赖存储实现。', 15.2, AUTHORS.lin);
  writeFiles(root, { 'src/components/SettingsPanel.tsx': settingsV1 });
  commit(root, '完善设置面板的基础选项', '先放入衬线正文与专注模式两个开关，作为后续偏好的落点。', 11, AUTHORS.lin);
  const m1 = merge(root, 'feature/editor', '合并 feature/editor：完成编辑器预览与自动保存', 10, AUTHORS.lin);
  tag(root, 'v0.2.0', m1, 'v0.2.0 · 双栏编辑器与自动保存', 10);

  git(root, ['switch', '-c', 'fix/scroll-jump']);
  writeFiles(root, { 'src/components/Editor.tsx': editorFix });
  commit(root, '修复切换文档后滚动位置丢失', '把滚动比例保存在 ref 中，并在预览内容重新渲染后恢复。', 9, AUTHORS.lin);
  git(root, ['switch', 'main']);
  fs.writeFileSync(path.join(root, 'src/components/SettingsPanel.tsx'), settingsV1, 'utf8');
  writeFiles(root, { 'scripts/check.mjs': checkScript, 'package.json': json(makePkg('0.2.0', { check: 'node scripts/check.mjs' })) });
  commit(root, '补充发布前检查脚本', '在构建之前确认包版本存在，给出一个可依赖的 preflight。', 8.5, AUTHORS.lin);
  merge(root, 'fix/scroll-jump', '合并 fix/scroll-jump：稳定长文档滚动', 7.5, AUTHORS.lin);
  git(root, ['branch', '-d', 'fix/scroll-jump']);

  git(root, ['switch', '-c', 'feature/command-palette']);
  writeFiles(root, { 'src/utils/fuzzy.ts': fuzzyV1, 'src/components/CommandPalette.tsx': paletteV1, 'src/command.css': commandStyles });
  app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  app = app.replace('import { Editor } from "./components/Editor";', 'import { Editor } from "./components/Editor";' + String.fromCharCode(10) + 'import { CommandPalette } from "./components/CommandPalette";');
  app = app.replace('        <Editor />', '        <Editor />' + String.fromCharCode(10) + '        <CommandPalette />');
  fs.writeFileSync(path.join(root, 'src/App.tsx'), app, 'utf8');
  replaceInFile(root, 'src/main.tsx', 'import "./styles.css";', 'import "./styles.css";' + String.fromCharCode(10) + 'import "./command.css";');
  commit(root, '搭建命令面板与模糊搜索', '按下 Ctrl/Cmd + K 唤起命令层，先支持新建、导出与设置三个入口。', 7, AUTHORS.xu);

  writeFiles(root, { 'src/components/CommandPalette.tsx': paletteV2 });
  replaceInFile(root, 'src/utils/fuzzy.ts', 'return { score: positions.length * 4 - (positions[positions.length - 1] - positions[0]), positions };', 'const span = positions[positions.length - 1] - positions[0];' + String.fromCharCode(10) + '  return { score: positions.length * 4 - span, positions };');
  commit(root, '为命令面板添加键盘导航与快捷提示', '支持上下方向键选择、回车执行和 Esc 关闭，鼠标悬停同步当前项。', 5, AUTHORS.xu);

  git(root, ['switch', 'main']);
  let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  html = html.replace('<title>Aster Notes</title>', '<meta name="theme-color" content="#f6f2e8" />' + String.fromCharCode(10) + '    <meta name="description" content="Aster Notes — 安静、本地优先的 Markdown 笔记。" />' + String.fromCharCode(10) + '    <title>Aster Notes · 安静写作</title>');
  fs.writeFileSync(path.join(root, 'index.html'), html, 'utf8');
  commit(root, '整理应用元信息与图标', '补齐页面描述与主题色，让分享卡片和浏览器标签更像一个完整产品。', 6.2, AUTHORS.lin);
  writeFiles(root, { 'src/components/EmptyState.tsx': emptyStateV1 });
  appendStyles(root, emptyStyles);
  commit(root, '更新空状态插画与首次使用引导', '给新用户一个明确的起点：写下第一行，或者打开命令面板。', 4.5, AUTHORS.lin);
  merge(root, 'feature/command-palette', '合并 feature/command-palette：更快的键盘操作', 4, AUTHORS.lin);
  git(root, ['branch', '-d', 'feature/command-palette']);

  writeFiles(root, { 'src/components/CommandPalette.tsx': paletteV3 });
  commit(root, '打磨命令面板的键盘焦点与空状态', '给对话框补充可访问描述，并给快捷键说明一个稳定的关联节点。', 3.1, AUTHORS.xu);
  writeFiles(root, { 'src/components/SettingsPanel.tsx': settingsV2 });
  commit(root, '完善设置面板的说明与无障碍体验', '为每个开关补充解释文字，降低第一次打开设置时的理解成本。', 2.4, AUTHORS.lin);
  appendStyles(root, extraStyles);
  writeFiles(root, { 'docs/CHANGELOG.md': text(
    '# 更新日志',
    '',
    '## v0.3.0',
    '',
    '- 新增命令面板与键盘导航',
    '- 改进命令面板的焦点与空状态',
    '- 完善设置面板说明与无障碍体验',
    '',
    '## v0.2.0',
    '',
    '- 新增双栏 Markdown 编辑器与自动保存',
    '- 修复长文档滚动位置丢失',
  ) });
  fs.writeFileSync(path.join(root, 'package.json'), json(makePkg('0.3.0', { check: 'node scripts/check.mjs' })), 'utf8');
  const c14 = commit(root, '发布 v0.3.0：打磨写作与键盘体验', '整理本轮的键盘交互、无障碍与文档更新，准备第一个公开预览版本。', 1.5, AUTHORS.lin);
  tag(root, 'v0.3.0', c14, 'v0.3.0 · 专注、轻快、可访问', 1.5);

  git(root, ['switch', '-c', 'feature/markdown-export']);
  writeFiles(root, { 'src/lib/export.ts': exportV1, 'src/components/ExportDialog.tsx': exportDialogV1 });
  app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  app = app.replace('import { CommandPalette } from "./components/CommandPalette";', 'import { CommandPalette } from "./components/CommandPalette";' + String.fromCharCode(10) + 'import { ExportDialog } from "./components/ExportDialog";');
  app = app.replace('        <CommandPalette />', '        <CommandPalette />' + String.fromCharCode(10) + '        <ExportDialog />');
  fs.writeFileSync(path.join(root, 'src/App.tsx'), app, 'utf8');
  commit(root, '设计 Markdown 导出对话框', '先支持标题开关与 Markdown 文本导出，为后续资源处理留出接口。', 1.3, AUTHORS.lin);
  git(root, ['switch', 'main']);

  fs.mkdirSync(DEMO_ROOT, { recursive: true });
  git(path.resolve(DEMO_ROOT), ['init', '--bare', '-b', 'main', DEMO_ORIGIN]);
  const originUrl = DEMO_ORIGIN.split(path.sep).join('/');
  git(root, ['remote', 'add', 'origin', originUrl]);
  git(root, ['push', '-u', 'origin', 'main']);
  git(root, ['push', '--tags']);
  git(root, ['push', '-u', 'origin', 'feature/markdown-export']);

  git(root, ['switch', 'feature/markdown-export']);
  writeFiles(root, { 'src/lib/export.ts': exportV2, 'src/components/ExportDialog.tsx': exportDialogV2 });
  commit(root, '支持导出时的资源内嵌选项', '把本地图片内嵌到导出文档中，并给用户一个显式开关。', 0.7, AUTHORS.lin);
  git(root, ['switch', 'main']);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-demo-remote-'));
  const cloneDir = path.join(tempRoot, 'clone');
  try {
    git(tempRoot, ['clone', '--', DEMO_ORIGIN, cloneDir]);
    git(cloneDir, ['config', 'user.name', AUTHORS.zhou.name]);
    git(cloneDir, ['config', 'user.email', AUTHORS.zhou.email]);
    fs.writeFileSync(path.join(cloneDir, 'CONTRIBUTING.md'), contrib, 'utf8');
    commit(cloneDir, '文档：补充贡献指南与提交约定', '把分支命名、提交粒度与评审约定写下来，降低第一次贡献的门槛。', 0.25, AUTHORS.zhou);
    git(cloneDir, ['push', 'origin', 'main']);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  git(root, ['fetch', 'origin', '--prune']);

  const roadmap = text(
    '# 路线图 · 2027',
    '',
    '## 上半年',
    '',
    '- 离线附件与图片管理',
    '- 多工作区检索',
    '- 可选的端到端加密同步',
    '',
    '## 正在考虑',
    '',
    '- 更细粒度的专注模式',
    '- 导出为 EPUB',
    '- 插件化的主题系统',
  );
  fs.writeFileSync(path.join(root, 'docs/roadmap.md'), roadmap, 'utf8');
  fs.appendFileSync(path.join(root, 'README.md'), text('', '## 接下来', '', '我们正在整理一份面向贡献者的路线图。欢迎从文档、无障碍与编辑器体验开始参与。', '', '提交改动前，请先阅读根目录下的 CONTRIBUTING.md。'), 'utf8');
  git(root, ['add', 'README.md']);
  fs.appendFileSync(path.join(root, 'src/styles.css'), text('', '/* Notes for the next release */', '.note-card { border-radius: 18px; }', '.note-card--pinned { box-shadow: 0 14px 40px rgba(50, 43, 30, 0.1); }'), 'utf8');

  return { root, created: true };
}