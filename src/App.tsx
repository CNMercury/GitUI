import { useCallback, useEffect, useRef, useState } from 'react';
import { gitApi } from './api';
import { useRepoUpdates } from './lib/useRepoUpdates';
import { SettingsDialog } from './pages/SettingsPage';
import { AppContext, type ConfirmOptions, type ModalSpec } from './context/AppContext';
import type { Bootstrap, PageId, RepoInfo, RollbackReceipt, TaskSnapshot, ToastItem, ToastTone } from './types';
import { pollTask, taskFailureMessage } from './lib/tasks';
import { LogoMark, Wordmark } from './components/Logo';
import { Sidebar } from './components/Sidebar';
import { Topbar } from './components/Topbar';
import { TaskBanner } from './components/TaskBanner';
import { OperationBanner } from './components/OperationBanner';
import { ReadOnlyBanner } from './components/ReadOnlyBanner';
import { ErrorBoundary } from './components/ErrorBoundary';
import { RollbackBanner } from './components/RollbackBanner';
import { CommandPalette } from './components/CommandPalette';
import { ModalRoot } from './components/ModalRoot';
import { ToastStack } from './components/ToastStack';
import { LandingPage } from './pages/LandingPage';
import { TimelinePage } from './pages/TimelinePage';
import { OverviewPage } from './pages/OverviewPage';
import { ChangesPage } from './pages/ChangesPage';
import { BranchesPage } from './pages/BranchesPage';
import { TagsPage } from './pages/TagsPage';
import { StashesPage } from './pages/StashesPage';
import { RemotesPage } from './pages/RemotesPage';
import { SubmodulesPage } from './pages/SubmodulesPage';
import { GitHubPage } from './pages/GitHubPage';
import { ReflogPage } from './pages/ReflogPage';
import { RecoveryPage } from './pages/RecoveryPage';
import { WorktreesPage } from './pages/WorktreesPage';
import { LfsPage } from './pages/LfsPage';

const LAST_REPO_KEY = 'gitrail.lastRepo';
const THEME_KEY = 'gitrail.theme';
const ROLLBACK_RECEIPT_KEY = 'gitrail.rollbackReceipt';
const PAGE_IDS: PageId[] = ['timeline', 'overview', 'changes', 'branches', 'tags', 'stashes', 'recovery', 'worktrees', 'submodules', 'remotes', 'github', 'reflog', 'lfs'];
const PAGE_TITLES: Record<PageId, string> = { timeline: '时间线', overview: '总览', changes: '变更', branches: '分支', tags: '标签', stashes: '储藏', recovery: '恢复中心', worktrees: '工作树', submodules: '子模块', remotes: '远程', github: 'GitHub 协作', reflog: '引用日志', lfs: 'Git LFS' };

function pageFromHash(): PageId | null {
  const raw = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  return (PAGE_IDS as string[]).includes(raw) ? raw as PageId : null;
}

function getInitialTheme(): 'light' | 'dark' {
  try { const stored = window.localStorage.getItem(THEME_KEY); if (stored === 'light' || stored === 'dark') return stored; } catch {}
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function readRollbackReceipt(repoPath: string): RollbackReceipt | null {
  try {
    const raw = window.localStorage.getItem(ROLLBACK_RECEIPT_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as { repoPath?: string; receipt?: RollbackReceipt };
    return saved.repoPath === repoPath && saved.receipt?.backupRef ? saved.receipt : null;
  } catch { return null; }
}

export default function App() {
  const [booting, setBooting] = useState(true);
  const [bootstrapInfo, setBootstrapInfo] = useState<Bootstrap | null>(null);
  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [route, setRoute] = useState<PageId>(() => pageFromHash() || 'timeline');
  const [version, setVersion] = useState(0);
  const [themeState, setThemeState] = useState<'light' | 'dark'>(getInitialTheme);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [modal, setModal] = useState<ModalSpec | null>(null);
  const [focusCommit, setFocusCommit] = useState<string | null>(null);
  const [landingNotice, setLandingNotice] = useState<string | null>(null);
  const [serviceOnline, setServiceOnline] = useState(true);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [syncTask, setSyncTask] = useState<TaskSnapshot | null>(null);
  const syncBusyRef = useRef(false);
  const repoPathRef = useRef<string | null>(null);
  const refreshSeqRef = useRef(0);
  const switchSeqRef = useRef(0);
  const [rollbackReceipt, setRollbackReceipt] = useState<RollbackReceipt | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);
  const toast = useCallback((message: string, tone: ToastTone = 'info') => {
    const id = ++toastSeq.current;
    setToasts((current) => [...current.slice(-3), { id, message, tone }]);
    window.setTimeout(() => setToasts((current) => current.filter((item) => item.id !== id)), tone === 'error' ? 6500 : 4500);
  }, []);
  repoPathRef.current = repo?.path ?? null;
  const onRead = useCallback((next: RepoInfo) => { setRepo(next); setVersion((value) => value + 1); }, []);
  const updates = useRepoUpdates(repo, repoPathRef, refreshSeqRef, onRead, toast);
  const { refresh } = updates;
  const retryConnection = useCallback(async () => {
    const boot = await gitApi.bootstrap();
    setBootstrapInfo(boot);
    setServiceOnline(true);
    setLandingNotice(null);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = themeState;
    document.documentElement.style.colorScheme = themeState;
    try { window.localStorage.setItem(THEME_KEY, themeState); } catch {}
  }, [themeState]);
  useEffect(() => {
    if (!repo) return;
    try {
      if (rollbackReceipt) window.localStorage.setItem(ROLLBACK_RECEIPT_KEY, JSON.stringify({ repoPath: repo.path, receipt: rollbackReceipt }));
      else window.localStorage.removeItem(ROLLBACK_RECEIPT_KEY);
    } catch {}
  }, [repo?.path, rollbackReceipt]);
  const changeTheme = useCallback((next: 'light' | 'dark') => setThemeState(next), []);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const boot = await gitApi.bootstrap();
        if (!alive) return;
        setServiceOnline(true);
        setBootstrapInfo(boot);
        if (boot.stateNotice) toast(boot.stateNotice, 'error');
        let preferred: string | null = null;
        if (window.location.hash !== '#/welcome') {
          preferred = window.history.state?.gitrailRepo || null;
          if (!preferred) { try { preferred = window.localStorage.getItem(LAST_REPO_KEY); } catch {} }
          if (!preferred) preferred = boot.defaultRepo || boot.recents[0]?.path || null;
        }
        if (!preferred && window.location.hash !== '#/welcome') window.history.replaceState(null, '', '#/welcome');
        if (preferred) {
          const request = switchSeqRef.current;
          try {
            const result = await gitApi.openRepo(preferred);
            if (!alive || request !== switchSeqRef.current) return;
            setRollbackReceipt(readRollbackReceipt(result.repo.path));
            setRepo(result.repo);
            if (pageFromHash() === 'timeline' && window.history.state?.commit) setFocusCommit(window.history.state.commit);
            try { window.localStorage.setItem(LAST_REPO_KEY, result.repo.path); } catch {}
            if (!pageFromHash()) window.history.replaceState(null, '', '#/timeline');
            setVersion((value) => value + 1);
          } catch (caught) {
            if (!alive || request !== switchSeqRef.current) return;
            try { window.localStorage.removeItem(LAST_REPO_KEY); } catch {}
            setLandingNotice('无法重新打开上次的仓库：' + (caught instanceof Error ? caught.message : '路径可能已移动。'));
            if (window.location.hash !== '#/welcome') window.history.replaceState(null, '', '#/welcome');
          }
        }
      } catch {
        if (!alive) return;
        window.history.replaceState(null, '', '#/welcome');
        setServiceOnline(false);
        setBootstrapInfo({ version: '版本暂不可用', recents: [], defaultRepo: null, demoPresent: false });
        setLandingNotice('无法连接本地 Gitrail 服务。请确认 Gitrail 已启动后重试。');
      } finally { if (alive) setBooting(false); }
    })();
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    // Keep the return path on the corresponding browser entry, never infer a
    // repository from the recents list when navigating back from Welcome.
    if (!repo || pageFromHash() !== route) return;
    const state = window.history.state;
    if (state?.gitrailRepo !== repo.path) window.history.replaceState({ gitrailRepo: repo.path }, '');
  }, [repo?.path, route]);
  useEffect(() => {
    async function syncRoute() {
      const page = pageFromHash();
      const request = ++switchSeqRef.current;
      if (window.location.hash === '#/welcome') {
        refreshSeqRef.current += 1;
        repoPathRef.current = null;
        setRepo(null); setModal(null); setPaletteOpen(false); setSidebarOpen(false); setSettingsOpen(false);
        setRollbackReceipt(null); setFocusCommit(null);
        return;
      }
      if (!page) return;
      const entry = window.history.state;
      const path = entry?.gitrailRepo;
      if (path && path !== repoPathRef.current) {
        try {
          const { repo: restored } = await gitApi.openRepo(path);
          if (request !== switchSeqRef.current) return;
          refreshSeqRef.current += 1;
          repoPathRef.current = restored.path;
          setRollbackReceipt(readRollbackReceipt(restored.path));
          setModal(null); setPaletteOpen(false); setSidebarOpen(false); setSettingsOpen(false);
          setRepo(restored); setLandingNotice(null); setServiceOnline(true);
          setVersion((value) => value + 1);
          try { window.localStorage.setItem(LAST_REPO_KEY, restored.path); } catch {}
        } catch (caught) {
          if (request !== switchSeqRef.current) return;
          refreshSeqRef.current += 1;
          repoPathRef.current = null;
          setRepo(null); setModal(null); setPaletteOpen(false); setSidebarOpen(false); setSettingsOpen(false);
          setLandingNotice('无法返回原仓库：' + (caught instanceof Error ? caught.message : '路径可能已移动。'));
          window.history.replaceState(null, '', '#/welcome');
          return;
        }
      } else if (!repoPathRef.current) {
        window.history.replaceState(null, '', '#/welcome');
        return;
      }
      if (page === 'timeline' && entry?.commit) setFocusCommit(entry.commit);
      setRoute(page);
    }
    window.addEventListener('hashchange', syncRoute);
    return () => window.removeEventListener('hashchange', syncRoute);
  }, []);
  useEffect(() => {
    document.title = repo ? PAGE_TITLES[route] + ' · ' + repo.name + ' · Gitrail' : 'Gitrail · 本地 Git 工作台';
  }, [route, repo]);
  useEffect(() => {
    if (!repo) return;
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        if (document.querySelector('dialog[open]')) return;
        event.preventDefault(); setPaletteOpen((value) => !value);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [repo]);
  const navigate = useCallback((page: PageId) => {
    setSidebarOpen(false); setPaletteOpen(false);
    setRoute(page);
    if (window.location.hash !== '#/' + page) window.location.hash = '#/' + page;
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);
  const viewCommit = useCallback((hash: string) => { setFocusCommit(hash); navigate('timeline'); }, [navigate]);
  const clearFocusCommit = useCallback(() => setFocusCommit(null), []);
  const openModal = useCallback((next: ModalSpec) => setModal(next), []);
  const closeModal = useCallback(() => setModal(null), []);
  const confirm = useCallback((options: ConfirmOptions) => setModal({ type: 'confirm', ...options }), []);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const handleOpened = useCallback((opened: RepoInfo) => {
    switchSeqRef.current += 1;
    setServiceOnline(true);
    refreshSeqRef.current += 1;
    repoPathRef.current = opened.path;
    setRepo(opened);
    try { window.localStorage.setItem(LAST_REPO_KEY, opened.path); } catch {}
    setLandingNotice(null); setRollbackReceipt(readRollbackReceipt(opened.path)); setFocusCommit(null); setVersion((value) => value + 1);
    setBootstrapInfo((previous) => previous ? { ...previous, recents: [{ path: opened.path, name: opened.name, lastOpened: new Date().toISOString() }, ...previous.recents.filter((entry) => entry.path !== opened.path)] } : previous);
    setRoute('timeline');
    if (window.location.hash !== '#/timeline') window.location.hash = '#/timeline';
    window.scrollTo({ top: 0, behavior: 'auto' });
    void gitApi.bootstrap().then((info) => setBootstrapInfo((previous) => previous ? { ...previous, recents: info.recents, demoPresent: info.demoPresent } : info)).catch(() => {});
  }, []);
  const openLanding = useCallback(() => {
    switchSeqRef.current += 1;
    if (repoPathRef.current) {
      const commit = document.querySelector<HTMLElement>('.commit-row.is-selected')?.dataset.commit;
      window.history.replaceState({ gitrailRepo: repoPathRef.current, commit }, '');
    }
    try { window.localStorage.removeItem(LAST_REPO_KEY); } catch {}
    refreshSeqRef.current += 1;
    repoPathRef.current = null;
    setRepo(null); setModal(null); setPaletteOpen(false); setSidebarOpen(false); setSettingsOpen(false); setRollbackReceipt(null); setLandingNotice(null);
    if (window.location.hash !== '#/welcome') window.location.hash = '#/welcome';
    void gitApi.bootstrap().then((info) => setBootstrapInfo(info)).catch(() => {});
  }, []);
  const switchRepo = useCallback(async (path: string) => {
    const request = ++switchSeqRef.current;
    try {
      const result = await gitApi.openRepo(path);
      if (request !== switchSeqRef.current) return;
      setModal(null); setSettingsOpen(false); setPaletteOpen(false); setSidebarOpen(false);
      refreshSeqRef.current += 1;
      repoPathRef.current = result.repo.path;
      setRepo(result.repo);
      setRollbackReceipt(readRollbackReceipt(result.repo.path));
      try { window.localStorage.setItem(LAST_REPO_KEY, result.repo.path); } catch {}
      setFocusCommit(null); setVersion((value) => value + 1);
      toast('已切换到仓库 ' + result.repo.name, 'success');
      void gitApi.bootstrap().then((info) => setBootstrapInfo((previous) => previous ? { ...previous, recents: info.recents, demoPresent: info.demoPresent } : info)).catch(() => {});
    } catch (caught) { if (request === switchSeqRef.current) toast(caught instanceof Error ? caught.message : '切换仓库失败', 'error'); }
  }, [toast]);
  const runSync = useCallback(async (action: 'fetch' | 'pull' | 'push' | 'force-push', remoteName?: string, options?: { expectedOid?: string; confirm?: boolean }) => {
    const currentPath = repo?.path;
    if (!currentPath || syncBusyRef.current) return;
    syncBusyRef.current = true;
    setSyncing(action);
    try {
      const started = await gitApi.startSync(currentPath, action, remoteName, options);
      setSyncTask(started.task);
      const finished = await pollTask(started.taskId, started.task, (next) => setSyncTask(next));
      const stillCurrent = repoPathRef.current === currentPath;
      // If the user switched repositories while this ran, keep the new repo's state
      // and don't surface a toast that appears to belong to the new repo.
      if (stillCurrent) {
        if (finished.status === 'succeeded') {
          toast(action === 'fetch' ? (remoteName ? remoteName + ' 的远程引用已更新' : '远程引用已更新') : action === 'pull' ? '已拉取远程更新' : action === 'force-push' ? (remoteName ? '已安全强推当前分支到 ' + remoteName : '当前分支已安全强推到远程') : (remoteName ? '当前分支已推送到 ' + remoteName : '当前分支已推送到远程'), 'success');
        } else if (finished.status === 'cancelled') {
          toast('已取消' + (action === 'fetch' ? '获取' : action === 'pull' ? '拉取' : action === 'push' ? '推送' : '强推') + '。', 'info');
        } else {
          toast(taskFailureMessage(finished), 'error');
        }
      }
    } catch (caught) { if (repoPathRef.current === currentPath) toast(caught instanceof Error ? caught.message : '同步失败', 'error'); }
    finally { syncBusyRef.current = false; setSyncing(null); setSyncTask(null); }
    if (repoPathRef.current === currentPath) await refresh();
  }, [repo?.path, refresh, toast]);
  const cancelSync = useCallback(async () => {
    const current = syncTask;
    if (!current || current.status !== 'running') return;
    try {
      const result = await gitApi.cancelTask(current.id);
      setSyncTask(result.task);
      if (result.task.cancelOutcome === 'not-cancellable') {
        toast(result.task.phaseMessage || '本地快进正在完成，无法中途取消。', 'info');
      }
    } catch (caught) { toast(caught instanceof Error ? caught.message : '取消任务失败', 'error'); }
  }, [syncTask, toast]);
  const handleToastDismiss = useCallback((id: number) => setToasts((current) => current.filter((item) => item.id !== id)), []);
  if (booting) {
    return <div className="splash" role="status" aria-label="正在启动 Gitrail"><div className="splash__mark"><LogoMark size={48} /></div><span className="splash__word"><Wordmark /></span><p>正在展开版本航线…</p><span className="splash__bar"><i /></span></div>;
  }
  if (!repo) {
    const boot = bootstrapInfo ?? { version: '版本暂不可用', recents: [], defaultRepo: null, demoPresent: false };
    return <><LandingPage bootstrap={boot} theme={themeState} setTheme={changeTheme} onOpened={handleOpened} initialNotice={landingNotice || boot.stateNotice || null} serviceOnline={serviceOnline} onRetry={retryConnection} /><ToastStack toasts={toasts} onDismiss={handleToastDismiss} /></>;
  }
  const value = {
    repo, version, ...updates, openSettings, navigate, viewCommit, focusCommit, clearFocusCommit, toast, openModal, closeModal, confirm,
    theme: themeState, setTheme: changeTheme, sidebarOpen, setSidebarOpen, openPalette, runSync, syncing, syncTask, cancelSync,
    recents: bootstrapInfo?.recents ?? [], switchRepo, openLanding, rollbackReceipt, setRollbackReceipt,
  };
  let page;
  if (route === 'overview') page = <OverviewPage />;
  else if (route === 'changes') page = <ChangesPage />;
  else if (route === 'branches') page = <BranchesPage />;
  else if (route === 'tags') page = <TagsPage />;
  else if (route === 'stashes') page = <StashesPage />;
  else if (route === 'recovery') page = <RecoveryPage />;
  else if (route === 'worktrees') page = <WorktreesPage />;
  else if (route === 'remotes') page = <RemotesPage />;
  else if (route === 'submodules') page = <SubmodulesPage />;
  else if (route === 'github') page = <GitHubPage />;
  else if (route === 'reflog') page = <ReflogPage />;
  else if (route === 'lfs') page = <LfsPage />;
  else page = <TimelinePage />;
  return (
    <AppContext.Provider value={value}>
      <a className="skip-link" href="#main-content" onClick={(event) => {
        event.preventDefault();
        document.getElementById('main-content')?.focus();
      }}>跳到主要内容</a>
      <div className="app-shell">
        <Sidebar route={route} />
        {sidebarOpen ? <button type="button" className="sidebar-scrim" tabIndex={-1} aria-label="关闭导航" onClick={() => setSidebarOpen(false)} /> : null}
        <main id="main-content" className="app-main" tabIndex={-1} inert={sidebarOpen ? true : undefined}>
          <Topbar />
          <div className="app-content">
            {updates.watchPaused || updates.stale ? (
              <div className="inline-warning watch-notice" role="status">
                <span>{updates.stale ? '未能核实最新仓库状态，请刷新后再操作。' : '自动刷新暂停，可手动刷新。'}</span>
                <button type="button" className="text-link" onClick={() => void refresh()} disabled={updates.refreshingRepo}>手动刷新</button>
              </div>
            ) : null}
            <TaskBanner />
            <ReadOnlyBanner />
            <OperationBanner />
            <RollbackBanner />
            <ErrorBoundary key={repo.path + ':' + route}>{page}</ErrorBoundary>
          </div>
        </main>
        <CommandPalette open={paletteOpen} onClose={closePalette} />
        <ModalRoot modal={modal} onClose={closeModal} />
        <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
        <ToastStack toasts={toasts} onDismiss={handleToastDismiss} />
      </div>
    </AppContext.Provider>
  );
}
