import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive, ArrowDown, ArrowUp, CircleAlert, Boxes, Cloud, Command, CornerDownLeft, FileDiff, FolderOpen, GitBranch, GitFork, Github,

  GitCommitHorizontal, History, LayoutDashboard, LoaderCircle, Moon, Package, Plus, RefreshCw, Search, ShieldCheck, Sun, Tag, X,

  type LucideIcon,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { Commit, PageId, SearchResponse } from '../types';
import { cn, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';

interface PaletteItem {
  key: string;
  group: '页面' | '操作' | '分支' | '标签' | '提交';
  label: string;
  sub?: string;
  icon: LucideIcon;
  keywords?: string;
  run: () => void;
}

type SearchPhase = 'idle' | 'loading' | 'ready' | 'error';

const PAGES: Array<{ id: PageId; label: string; icon: LucideIcon; keywords: string }> = [
  { id: 'timeline', label: '时间线', icon: GitCommitHorizontal, keywords: 'history commits 提交 历史' },
  { id: 'overview', label: '总览', icon: LayoutDashboard, keywords: 'overview dashboard 工作台' },
  { id: 'changes', label: '变更', icon: FileDiff, keywords: 'changes diff stage 暂存' },
  { id: 'branches', label: '分支', icon: GitBranch, keywords: 'branches merge switch 合并 切换' },
  { id: 'tags', label: '标签', icon: Tag, keywords: 'tags release 版本' },
  { id: 'stashes', label: '储藏', icon: Archive, keywords: 'stash 暂存' },
  { id: 'recovery', label: '恢复中心', icon: ShieldCheck, keywords: 'recovery backup restore stash 恢复 备份 回退 撤销 自动储藏' },
  { id: 'worktrees', label: '工作树', icon: GitFork, keywords: 'worktree worktrees 工作树 多工作区 并行' },
  { id: 'remotes', label: '远程', icon: Cloud, keywords: 'remote fetch push pull 同步' },
  { id: 'submodules', label: '子模块', icon: Boxes, keywords: 'submodule gitlink gitmodules 子模块 依赖' },
  { id: 'lfs', label: 'Git LFS', icon: Package, keywords: 'lfs large file 大文件 对象 缺失 fetch pull 拉取' },

  { id: 'github', label: 'GitHub', icon: Github, keywords: 'github pull request pr issue 协作 拉取请求 议题' },
  { id: 'reflog', label: '引用日志', icon: History, keywords: 'reflog undo 恢复' },
];

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const app = useApp();
  const { repo, version, navigate, viewCommit, openModal, runSync, setTheme, theme } = app;
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [recentCommits, setRecentCommits] = useState<Commit[]>([]);
  const [searchState, setSearchState] = useState<SearchPhase>('idle');
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchTick, setSearchTick] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const searchKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    setSearchState('idle');
    setSearchResult(null);
    setSearchError(null);
    searchKeyRef.current = null;
    setRecentCommits([]);
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    const historyController = new AbortController();
    let alive = true;
    gitApi.history(repo.path, { limit: 20, signal: historyController.signal }).then((result) => { if (alive) setRecentCommits(result.commits); }).catch(() => { if (alive) setRecentCommits([]); });
    document.body.classList.add('has-palette');
    function onWindowKey(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') { onClose(); return; }
      if (event.key !== 'Tab') return;
      const root = dialogRef.current;
      if (!root) return;
      const focusable = Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter((element) => element.tabIndex >= 0 && element.getAttribute('aria-hidden') !== 'true');
      if (focusable.length === 0) { event.preventDefault(); return; }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    }
    window.addEventListener('keydown', onWindowKey);
    return () => {
      alive = false;
      historyController.abort();
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onWindowKey);
      document.body.classList.remove('has-palette');
      if (!document.querySelector('dialog[open]')) previousFocusRef.current?.focus?.();
    };
  }, [open, repo.path, onClose]);
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) { searchKeyRef.current = null; setSearchState('idle'); setSearchResult(null); setSearchError(null); return; }
    let alive = true;
    const controller = new AbortController();
    const key = repo.path + '\0' + q;
    const quiet = searchKeyRef.current === key;
    if (!quiet) { searchKeyRef.current = null; setSearchState('loading'); }
    setSearchError(null);
    const timer = window.setTimeout(() => {
      gitApi.search(repo.path, { q, limit: 30, signal: controller.signal }).then((result) => {
        if (!alive || controller.signal.aborted) return;
        setSearchResult(result);
        searchKeyRef.current = key;
        setSearchState('ready');
      }).catch((caught) => {
        if (!alive || controller.signal.aborted) return;
        searchKeyRef.current = null;
        setSearchResult(null);
        setSearchError(caught instanceof Error ? caught.message : '搜索失败，请稍后重试。');
        setSearchState('error');
      });
    }, 180);
    return () => { alive = false; window.clearTimeout(timer); controller.abort(); };
  }, [open, query, repo.path, version, searchTick]);
  const normalized = query.trim().toLowerCase();
  const sections = useMemo(() => {
    if (!open) return [];
    const match = (...values: Array<string | undefined>) => !normalized || values.join(' ').toLowerCase().includes(normalized);
    const pages: PaletteItem[] = PAGES.filter((page) => match(page.label, page.keywords)).map((page) => ({
      key: 'page-' + page.id, group: '页面', label: page.label, sub: page.keywords.split(' ').slice(0, 3).join(' · '), icon: page.icon,
      run: () => navigate(page.id),
    }));
    const rawActions: PaletteItem[] = [];
    if (capabilityOf(repo, 'createBranch').enabled) {
      rawActions.push({ key: 'act-branch', group: '操作', label: '新建分支', sub: '从当前 HEAD 创建', icon: Plus, run: () => openModal({ type: 'branch-create', startPoint: repo.head?.hash, startLabel: '当前 HEAD ' + (repo.head?.short || '') }) });
    }
    if (capabilityOf(repo, 'createTag').enabled && repo.head) {
      rawActions.push({ key: 'act-tag', group: '操作', label: '创建标签', sub: '为当前版本钉下书签', icon: Tag, run: () => openModal({ type: 'tag-create', target: repo.head?.hash || 'HEAD', targetLabel: repo.head?.short || 'HEAD' }) });
    }
    if (capabilityOf(repo, 'stash').enabled) rawActions.push({ key: 'act-stash', group: '操作', label: '储藏当前更改', sub: '把未完成的工作放到一旁', icon: Archive, run: () => openModal({ type: 'stash-create' }) });
    if (capabilityOf(repo, 'fetch').enabled) rawActions.push({ key: 'act-fetch', group: '操作', label: '获取远程更新', sub: 'git fetch --all --prune', icon: RefreshCw, run: () => { void runSync('fetch'); } });
    if (capabilityOf(repo, 'pull').enabled) rawActions.push({ key: 'act-pull', group: '操作', label: '拉取远程更新', sub: 'git pull --ff-only', icon: ArrowDown, run: () => { void runSync('pull'); } });
    if (capabilityOf(repo, 'push').enabled) rawActions.push({ key: 'act-push', group: '操作', label: '推送当前分支', sub: 'git push', icon: ArrowUp, run: () => { void runSync('push'); } });
    rawActions.push({ key: 'act-theme', group: '操作', label: theme === 'light' ? '切换到深色外观' : '切换到浅色外观', sub: '外观偏好', icon: theme === 'light' ? Moon : Sun, run: () => setTheme(theme === 'light' ? 'dark' : 'light') });
    rawActions.push({ key: 'act-landing', group: '操作', label: '打开其他仓库', sub: '返回仓库选择页', icon: FolderOpen, run: app.openLanding });
    const actions = rawActions.filter((item) => match(item.label, item.sub));
    const searchReady = searchState === 'ready' && searchResult !== null;
    const branchItems: PaletteItem[] = searchReady ? searchResult.branches.slice(0, 6).map((branch) => ({
      key: 'branch-' + (branch.remote ? 'remote-' : 'local-') + branch.name,
      group: '分支',
      label: branch.name,
      sub: [branch.current ? '当前分支' : branch.remote ? '远程分支' : '本地分支', branch.hash.slice(0, 7), branch.subject].filter(Boolean).join(' · '),
      icon: branch.remote ? Cloud : GitBranch,
      run: () => viewCommit(branch.hash),
    })) : [];
    const tagItems: PaletteItem[] = searchReady ? searchResult.tags.slice(0, 6).map((tag) => ({
      key: 'tag-' + tag.name + '-' + tag.hash,
      group: '标签',
      label: tag.name,
      sub: [tag.annotated ? '附注标签' : '轻量标签', tag.hash.slice(0, 7), tag.targetSubject || tag.message].filter(Boolean).join(' · '),
      icon: Tag,
      run: () => viewCommit(tag.hash),
    })) : [];
    const commitSource = searchReady ? searchResult.commits.slice(0, 10) : (normalized ? [] : recentCommits.slice(0, 4));
    const commitItems: PaletteItem[] = commitSource.map((commit) => ({
      key: 'commit-' + commit.hash,
      group: '提交',
      label: commit.subject,
      sub: commit.short + ' · ' + commit.author + ' · ' + relativeTime(commit.date) + ('matchedPaths' in commit && (commit as { matchedPaths?: string[] }).matchedPaths?.length ? ' · 路径 ' + (commit as { matchedPaths?: string[] }).matchedPaths![0] : ''),
      icon: GitCommitHorizontal,
      run: () => viewCommit(commit.hash),
    }));
    return [
      { label: '页面', items: pages },
      { label: '操作', items: actions },
      { label: '分支', items: branchItems },
      { label: '标签', items: tagItems },
      { label: '提交', items: commitItems },
    ].filter((section) => section.items.length > 0);
  }, [open, normalized, recentCommits, searchState, searchResult, repo, theme, navigate, openModal, runSync, setTheme, viewCommit, app.openLanding]);
  const flat = useMemo(() => sections.flatMap((section) => section.items), [sections]);
  useEffect(() => { setSelectedIndex(0); }, [normalized, open]);
  useEffect(() => { if (selectedIndex > flat.length - 1) setSelectedIndex(0); }, [flat.length, selectedIndex]);
  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>('[data-index="' + selectedIndex + '"]');
    node?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);
  if (!open) return null;
  function invoke(item: PaletteItem | undefined) {
    if (!item) return;
    onClose();
    item.run();
  }
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') { event.preventDefault(); setSelectedIndex((index) => Math.min(flat.length - 1, index + 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setSelectedIndex((index) => Math.max(0, index - 1)); }
    else if (event.key === 'Enter') { event.preventDefault(); invoke(flat[selectedIndex]); }
    else if (event.key === 'Escape') { event.preventDefault(); onClose(); }
  }
  let runningIndex = -1;
  return createPortal(
    <div className="palette-layer" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} className="palette" role="dialog" aria-modal="true" aria-label="命令面板" data-search-state={searchState}>
        <header className="palette__header">
          <Search size={19} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="搜索提交、分支、标签或操作…"
            aria-label="搜索提交、分支、标签或操作"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-results"
            aria-autocomplete="list"
            aria-activedescendant={flat[selectedIndex] ? 'palette-option-' + selectedIndex : undefined}
          />
          <button type="button" className="palette__esc" onClick={onClose} aria-label="关闭命令面板"><kbd>Esc</kbd><X size={14} /></button>
        </header>
        <div className="palette__body" id="palette-results" ref={listRef} role="listbox" aria-label="搜索结果">
          {searchState === 'loading' ? (
            <div className="palette__state palette__state--loading" role="status" aria-live="polite"><LoaderCircle size={15} className="spin" aria-hidden="true" /><span>正在搜索全部引用与历史提交…</span></div>
          ) : null}
          {searchState === 'error' ? (
            <div className="palette__state palette__state--error" role="alert">
              <CircleAlert size={17} aria-hidden="true" />
              <span><strong>搜索失败</strong><small>{searchError || '读取搜索结果失败。'}</small></span>
              <button type="button" onClick={() => setSearchTick((value) => value + 1)}><RefreshCw size={12} />重试</button>
            </div>
          ) : null}
          {searchState === 'ready' && flat.length === 0 ? (
            <div className="palette__empty"><Search size={22} /><strong>没有找到匹配项</strong><span>没有提交、分支或标签匹配“{query.trim()}”。试试提交标题、作者、短哈希或文件路径。</span></div>
          ) : null}
          {searchState === 'ready' && flat.length > 0 && (searchResult?.totals.commits ?? 0) + (searchResult?.totals.branches ?? 0) + (searchResult?.totals.tags ?? 0) === 0 ? (
            <div className="palette__state palette__state--muted"><Search size={14} aria-hidden="true" /><span>没有匹配的提交、分支或标签，上方只显示匹配的页面与操作。</span></div>
          ) : null}
          {sections.map((section) => (
            <div className="palette__group" role="group" aria-label={section.label} key={section.label}>
              <div className="palette__group-title">{section.label}<span>{section.items.length}</span></div>
              {section.items.map((item) => {
                runningIndex += 1;
                const index = runningIndex;
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    id={'palette-option-' + index}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    data-index={index}
                    data-group={item.group}
                    aria-selected={index === selectedIndex}
                    className={cn('palette__item', index === selectedIndex && 'is-selected')}
                    onMouseMove={() => setSelectedIndex(index)}
                    onClick={() => invoke(item)}
                  >
                    <span className="palette__icon"><Icon size={17} /></span>
                    <span className="palette__text"><strong>{item.label}</strong>{item.sub ? <small>{item.sub}</small> : null}</span>
                    {index === selectedIndex ? <CornerDownLeft size={14} className="palette__enter" /> : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <footer className="palette__footer">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 打开</span>
          <span><kbd>Esc</kbd> 关闭</span>
          <span className="palette__brand"><Command size={12} /> Gitrail 命令面板</span>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
