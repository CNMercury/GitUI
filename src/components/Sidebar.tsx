import { useEffect, useRef, useState } from 'react';
import {
  Archive, Boxes, ChevronDown, Cloud, Command, FileDiff, FolderGit2, FolderOpen, GitBranch, GitFork, Github,

  GitCommitHorizontal, History, LayoutDashboard, Moon, Package, Settings, ShieldCheck, Sun, Tag, X, type LucideIcon,


} from 'lucide-react';
import { LogoMark, Wordmark } from './Logo';
import { Avatar } from './Avatar';
import { Dropdown, type MenuItem } from './Dropdown';
import { useApp } from '../context/AppContext';
import type { PageId } from '../types';
import { cn } from '../lib/format';
import { useMediaQuery } from '../lib/hooks';
import { trapTabKey } from '../lib/focus';
import { SettingsDialog } from '../pages/SettingsPage';

interface NavDef { id: PageId; label: string; icon: LucideIcon; badge?: number | null; accent?: boolean; }

const OBSERVE: NavDef[] = [
  { id: 'overview', label: '总览', icon: LayoutDashboard },
  { id: 'timeline', label: '时间线', icon: GitCommitHorizontal },
  { id: 'changes', label: '变更', icon: FileDiff },
  { id: 'branches', label: '分支', icon: GitBranch },
];

const LIBRARY: NavDef[] = [
  { id: 'tags', label: '标签', icon: Tag },
  { id: 'stashes', label: '储藏', icon: Archive },
  { id: 'recovery', label: '恢复中心', icon: ShieldCheck },
  { id: 'worktrees', label: '工作树', icon: GitFork },
  { id: 'remotes', label: '远程', icon: Cloud },
  { id: 'submodules', label: '子模块', icon: Boxes },
  { id: 'lfs', label: 'Git LFS', icon: Package },

  { id: 'github', label: 'GitHub', icon: Github },
  { id: 'reflog', label: '引用日志', icon: History },
];

export function Sidebar({ route }: { route: PageId }) {
  const app = useApp();
  const { repo, recents, navigate, switchRepo, openLanding, setSidebarOpen, sidebarOpen, theme, setTheme, openPalette } = app;
  const narrowNav = useMediaQuery('(max-width: 1024px)');
  const sidebarRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    if (!narrowNav && sidebarOpen) setSidebarOpen(false);
  }, [narrowNav, sidebarOpen, setSidebarOpen]);
  useEffect(() => {
    if (!sidebarOpen || !narrowNav) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => sidebarRef.current?.querySelector<HTMLElement>('.sidebar__close')?.focus());
    function onKeyDown(event: KeyboardEvent) {
      if (document.querySelector('dialog.settings-dialog[open]')) return;
      if (event.key === 'Tab') { trapTabKey(event, sidebarRef.current); return; }
      if (event.key === 'Escape') { event.preventDefault(); setSidebarOpen(false); }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      previousFocusRef.current?.focus?.();
    };
  }, [sidebarOpen, narrowNav, setSidebarOpen]);
  const changeCount = repo.counts.changed;
  const badgeFor = (id: PageId): number | null => {
    if (id === 'changes') return changeCount > 0 ? changeCount : null;
    if (id === 'branches') return repo.branchCount;
    if (id === 'tags') return repo.tagCount;
    if (id === 'remotes') return repo.remoteCount > 0 ? repo.remoteCount : null;
    return null;
  };
  const repoItems: MenuItem[] = [
    ...recents.filter((entry) => entry.path !== repo.path).slice(0, 5).map((entry) => ({
      label: entry.name,
      description: entry.path,
      icon: FolderGit2,
      onClick: () => { void switchRepo(entry.path); },
    })),
    { label: '打开其他仓库…', icon: FolderOpen, separatorBefore: recents.some((entry) => entry.path !== repo.path), onClick: openLanding },
  ];
  function renderNav(item: NavDef) {
    const Icon = item.icon;
    const badge = badgeFor(item.id);
    return (
      <button
        key={item.id}
        type="button"
        className={cn('nav-item', route === item.id && 'is-active')}
        aria-current={route === item.id ? 'page' : undefined}
        onClick={() => { navigate(item.id); setSidebarOpen(false); }}
      >
        <Icon size={18} strokeWidth={route === item.id ? 2.25 : 1.8} aria-hidden="true" />
        <span className="nav-item__label">{item.label}</span>
        {badge !== null ? <span className={cn('nav-item__badge', item.id === 'changes' && 'nav-item__badge--hot')}>{badge}</span> : null}
      </button>
    );
  }
  return (<>
    <aside ref={sidebarRef} id="app-sidebar" className={cn('sidebar', sidebarOpen && 'is-open')} aria-label="Gitrail 导航" role={narrowNav && sidebarOpen ? 'dialog' : undefined} aria-modal={narrowNav && sidebarOpen ? true : undefined} inert={narrowNav && !sidebarOpen ? true : undefined} aria-hidden={narrowNav && !sidebarOpen ? true : undefined}>
      <div className="sidebar__top">
        <button type="button" className="brand" onClick={() => { navigate('timeline'); setSidebarOpen(false); }} aria-label="Gitrail LOCAL GIT STUDIO · 返回时间线">
          <LogoMark size={31} />
          <span className="brand__copy"><Wordmark /><small>LOCAL GIT STUDIO</small></span>
        </button>
        <button type="button" className="sidebar__close" aria-label="关闭导航" onClick={() => setSidebarOpen(false)}><X size={19} /></button>
      </div>
      <Dropdown label="切换仓库" triggerAriaLabel={null} className="repo-card" trigger={
        <>
          <span className="repo-card__icon"><FolderGit2 size={18} /></span>
          <span className="repo-card__copy">
            <span className="repo-card__eyebrow">当前仓库</span>
            <strong>{repo.name}</strong>
            <small>{repo.detached ? 'HEAD 分离' : (repo.branch || '未命名分支')}</small>
          </span>
          <ChevronDown size={16} className="repo-card__chevron" aria-hidden="true" />
        </>
      } items={repoItems} />
      <nav className="sidebar__nav">
        <div className="nav-group">
          <span className="nav-label">观察</span>
          {OBSERVE.map(renderNav)}
        </div>
        <div className="nav-group">
          <span className="nav-label">资料库</span>
          {LIBRARY.map(renderNav)}
        </div>
        <div className="nav-group">
          <span className="nav-label">偏好</span>
          <button type="button" className="nav-item sidebar-settings" aria-haspopup="dialog" aria-controls="settings-dialog" onClick={(event) => { event.currentTarget.focus(); setSettingsOpen(true); }}>
            <Settings size={18} strokeWidth={1.8} aria-hidden="true" />
            <span className="nav-item__label">设置</span>
          </button>
        </div>
      </nav>
      <div className="sidebar__spacer" />
      <button type="button" className="sidebar-command" onClick={() => { openPalette(); setSidebarOpen(false); }}>
        <span className="sidebar-command__label"><Command size={15} aria-hidden="true" />快速命令</span>
        <kbd>Ctrl K</kbd>
      </button>
      <div className="sidebar__status"><span className="status-dot" />本地 Git 引擎 <span>运行正常</span></div>
      <div className="sidebar-identity">
        <Avatar name={repo.user.name || repo.name} size={34} />
        <span className="sidebar-identity__copy">
          <strong>{repo.user.name || '未设置 Git 用户'}</strong>
          <small title={repo.user.email}>{repo.user.email || '请先配置 user.name / user.email'}</small>
        </span>
        <button
          type="button"
          className="sidebar-theme"
          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
          aria-label={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}
          title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}
        >
          {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
        </button>
      </div>
    </aside>
    <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
  </>);
}
