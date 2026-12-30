import { useEffect, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  ArrowRight, Check, CircleAlert, CircleCheck, CloudDownload, Command, FolderGit2, FolderOpen, GitBranch,
  GitCommitHorizontal, LoaderCircle, Moon, Plus, ShieldCheck, Sparkles, Sun, Tag,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import type { Bootstrap, RepoInfo, TaskSnapshot } from '../types';
import { pollTask } from '../lib/tasks';
import { cn, relativeTime } from '../lib/format';
import { isValidInitialBranch, readPreferences } from '../lib/preferences';
import { pickDirectory } from '../lib/settingsApi';
import { LogoMark, Wordmark } from '../components/Logo';

type LandingTab = 'open' | 'new' | 'clone';
type Notice = { tone: 'error' | 'success'; message: string };
const LANDING_TABS: LandingTab[] = ['open', 'new', 'clone'];

function parentPath(path: string) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (index < 0) return path;
  return path.slice(0, index === 0 || path[index - 1] === ':' ? index + 1 : index);
}

function LandingArt() {
  return (
    <div className="landing-graphic" aria-hidden="true">
      <div className="landing-graphic__top"><span className="landing-graphic__lights"><i /><i /><i /></span><span className="landing-graphic__repo"><FolderGit2 size={14} />aster-notes</span><span className="landing-graphic__branch"><GitBranch size={12} />main</span></div>
      <div className="landing-graphic__canvas">
        {/* 固定 520×200 坐标系，节点与 HTML 标签共用同一比例，避免缩放后错位。 */}
        <svg className="landing-graph" viewBox="0 0 520 200" preserveAspectRatio="xMidYMid meet" focusable="false" aria-hidden="true">
          <path className="landing-graph__line landing-graph__line--main" pathLength={1} d="M48 106 H458" />
          <path className="landing-graph__line landing-graph__line--feature" pathLength={1} d="M134 106 C148 134 166 156 198 156 H314 C338 156 350 134 352 106" />
          <circle className="landing-graph__pulse" cx="458" cy="106" r="8" />
          <circle className="landing-graph__node" cx="48" cy="106" r="5.5" />
          <circle className="landing-graph__node" cx="134" cy="106" r="6" />
          <circle className="landing-graph__node" cx="238" cy="106" r="5.5" />
          <circle className="landing-graph__node" cx="352" cy="106" r="6" />
          <circle className="landing-graph__node landing-graph__node--head" cx="458" cy="106" r="8" />
          <circle className="landing-graph__head-dot" cx="458" cy="106" r="3" />
          <circle className="landing-graph__node landing-graph__node--feature" cx="228" cy="156" r="5" />
          <circle className="landing-graph__node landing-graph__node--feature" cx="284" cy="156" r="5.5" />
        </svg>
        <span className="landing-graphic__label landing-graphic__label--main"><GitBranch size={11} />main</span>
        <span className="landing-graphic__label landing-graphic__label--now"><i />当前 HEAD · 46f0016</span>
        <span className="landing-graphic__label landing-graphic__label--tag"><Tag size={11} />v0.2.0</span>
        <span className="landing-graphic__label landing-graphic__label--feature"><GitBranch size={11} />feature/export</span>
      </div>
      <div className="landing-graphic__foot"><span><i className="art-dot art-dot--green" />3 条分支</span><span><GitCommitHorizontal size={13} />22 个版本</span><span><ShieldCheck size={13} />全部留在本地</span></div>
    </div>
  );
}

function extractDroppedPath(dataTransfer: DataTransfer): { path?: string; error?: string } {
  for (const file of Array.from(dataTransfer.files || [])) {
    const candidate = (file as File & { path?: unknown }).path;
    if (typeof candidate === 'string' && candidate.trim()) return { path: candidate.trim() };
  }
  const raw = dataTransfer.getData('text/uri-list') || dataTransfer.getData('text/plain') || '';
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    if (text.startsWith('file://')) {
      try {
        const url = new URL(text);
        let selected = decodeURIComponent(url.pathname);
        if (/^\/[A-Za-z]:/.test(selected)) selected = selected.slice(1);
        selected = selected.replace(/\//g, '\\');
        if (url.hostname) selected = '\\\\' + url.hostname + selected;
        if (selected) return { path: selected };
      } catch { /* 继续尝试纯文本路径 */ }
    }
    if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(text)) return { path: text };
  }
  const items = Array.from(dataTransfer.items || []);
  const directoryDropped = items.some((item) => {
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }).webkitGetAsEntry?.();
    return Boolean(entry?.isDirectory);
  });
  if (directoryDropped || (dataTransfer.files?.length ?? 0) > 0) return { error: '浏览器没有向页面提供拖入文件夹的完整路径。请改用“选择目录”，或把路径粘贴到输入框。' };
  return { error: '没有识别到目录路径。请把文件夹拖进来，或直接粘贴绝对路径。' };
}

export function LandingPage({
  bootstrap, theme, setTheme, onOpened, onForgot, initialPath, initialNotice, serviceOnline = true, onRetry,
}: {
  bootstrap: Bootstrap;
  theme: 'light' | 'dark';
  setTheme: (theme: 'light' | 'dark') => void;
  onOpened: (repo: RepoInfo) => void;
  initialNotice?: string | null;
  initialPath: string;
  onForgot: (path: string) => void;
  serviceOnline?: boolean;
  onRetry: () => Promise<void>;
}) {
  const [tab, setTab] = useState<LandingTab>('open');
  const recents = bootstrap.recents;
  const [reconnecting, setReconnecting] = useState(false);
  async function reconnect() {
    setReconnecting(true);
    try { await onRetry(); setNotice(null); }
    catch { setNotice({ tone: 'error', message: '仍无法连接，请确认本地 Gitrail 服务已启动。' }); }
    finally { setReconnecting(false); }
  }
  const [notice, setNotice] = useState<Notice | null>(initialNotice ? { tone: 'error', message: initialNotice } : null);
  useEffect(() => {
    if (initialNotice) setNotice({ tone: 'error', message: initialNotice });
  }, [initialNotice]);
  const [busy, setBusy] = useState<string | null>(null);
  const [picking, setPicking] = useState<LandingTab | null>(null);
  const [dragOver, setDragOver] = useState<LandingTab | null>(null);
  const [cloneElapsed, setCloneElapsed] = useState(0);
  const cloneStatusRef = useRef<HTMLDivElement>(null);
  const [openPath, setOpenPath] = useState(initialPath);
  const [failedRecent, setFailedRecent] = useState(initialPath);
  const canForget = tab === 'open' && failedRecent && recents.some((entry) => entry.path === failedRecent);
  const [newPath, setNewPath] = useState('');
  const [newBranch, setNewBranch] = useState(() => readPreferences().initialBranch);
  const [cloneUrl, setCloneUrl] = useState('');
  const [clonePath, setClonePath] = useState('');
  const [cloneTask, setCloneTask] = useState<TaskSnapshot | null>(null);
  const busyAny = busy !== null;
  const locked = busyAny || picking !== null;

  useEffect(() => {
    if (busy !== 'clone') { setCloneElapsed(0); return; }
    cloneStatusRef.current?.focus();
    const started = Date.now();
    const timer = window.setInterval(() => setCloneElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  function showError(message: string) { setNotice({ tone: 'error', message }); }
  function showSuccess(message: string) { setNotice({ tone: 'success', message }); }
  function changeTab(next: LandingTab) { if (locked) return; setTab(next); setFailedRecent(''); if (serviceOnline) setNotice(null); setDragOver(null); }

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, current: LandingTab) {
    const currentIndex = LANDING_TABS.indexOf(current);
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % LANDING_TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + LANDING_TABS.length) % LANDING_TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = LANDING_TABS.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    if (locked) return;
    const next = LANDING_TABS[nextIndex];
    changeTab(next);
    requestAnimationFrame(() => document.getElementById('landing-tab-' + next)?.focus());
  }
  function pathFor(kind: LandingTab) { return kind === 'open' ? openPath : kind === 'new' ? newPath : clonePath; }
  function fieldId(kind: LandingTab) { return kind === 'open' ? 'landing-open-path' : kind === 'new' ? 'landing-new-path' : 'landing-clone-path'; }
  function setPathFor(kind: LandingTab, value: string) {
    if (kind === 'open') { setOpenPath(value); setFailedRecent(''); } else if (kind === 'new') setNewPath(value); else setClonePath(value);
    if (serviceOnline) setNotice(null);
  }
  async function chooseDirectory(kind: LandingTab) {
    if (locked) return;
    setPicking(kind); setNotice(null);
    try {
      const selected = await pickDirectory(pathFor(kind));
      if (selected) {
        setPathFor(kind, selected);
        showSuccess('已选择目录，请确认路径后继续。');
        requestAnimationFrame(() => document.getElementById(fieldId(kind))?.focus());
      }
    } catch (caught) { showError(caught instanceof Error ? caught.message : '无法打开系统目录选择窗口。'); }
    finally { setPicking(null); }
  }
  function dragOverZone(kind: LandingTab, event: DragEvent<HTMLDivElement>) {
    if (busyAny) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (dragOver !== kind) setDragOver(kind);
  }
  function dragLeaveZone(kind: LandingTab, event: DragEvent<HTMLDivElement>) {
    if (!dragOver || dragOver !== kind) return;
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDragOver(null);
  }
  function dropOnZone(kind: LandingTab, event: DragEvent<HTMLDivElement>) {
    event.preventDefault(); setDragOver(null);
    if (busyAny) return;
    const result = extractDroppedPath(event.dataTransfer);
    if (result.path) {
      setPathFor(kind, result.path);
      showSuccess('已填入拖入的目录路径，请确认后继续。');
      requestAnimationFrame(() => document.getElementById(fieldId(kind))?.focus());
    } else showError(result.error || '无法识别拖入的目录路径。');
  }
  async function openRepository(path: string, source = 'open') {
    if (!path.trim()) { showError('请输入本地 Git 仓库的路径。'); return; }
    setBusy(source); setNotice(null);
    try { const result = await gitApi.openRepo(path.trim()); onOpened(result.repo); }
    catch (caught) {
      const value = path.trim();
      if (caught instanceof ApiError && ['PATH_NOT_FOUND', 'PATH_DENIED', 'NOT_A_REPO', 'NOT_DIRECTORY', 'BARE_REPO'].includes(caught.code)
        && recents.some((entry) => entry.path === value)) {
        setTab('open'); setOpenPath(value); setFailedRecent(value);
        showError(caught.code === 'PATH_NOT_FOUND' ? '找不到原目录，仓库可能已移动。请选择新位置。' : caught.message);
        requestAnimationFrame(() => document.getElementById('landing-open-path')?.focus());
      } else showError(caught instanceof Error ? caught.message : '无法打开这个仓库');
    }
    finally { setBusy(null); }
  }
  async function forgetRecent() {
    if (!canForget || locked) return;
    setBusy('forget');
    try {
      await gitApi.forgetRepo(failedRecent);
      onForgot(failedRecent);
      setFailedRecent('');
      showSuccess('已从最近列表移除，本地文件没有变化。');
      requestAnimationFrame(() => document.getElementById('landing-open-path')?.focus());
    } catch (caught) { showError(caught instanceof Error ? caught.message : '无法更新最近列表。'); }
    finally { setBusy(null); }
  }
  async function submitOpen(event: FormEvent) { event.preventDefault(); await openRepository(openPath, 'open'); }
  async function submitNew(event: FormEvent) {
    event.preventDefault();
    if (!newPath.trim()) { showError('请输入新仓库的目录路径。'); return; }
    const branch = newBranch.trim() || 'main';
    if (!isValidInitialBranch(branch)) { showError('初始分支名称不合法。只可包含字母、数字、点、下划线、斜杠和连字符；不能以连字符、点或斜杠开头，不能以点或斜杠结尾，不能包含 “..” 或连续的 “/”，任一段不能以 “.lock” 结尾，且不能为 HEAD。'); return; }
    setBusy('new'); setNotice(null);
    try { const result = await gitApi.initRepo(newPath.trim(), branch); onOpened(result.repo); }
    catch (caught) { showError(caught instanceof Error ? caught.message : '无法初始化仓库'); }
    finally { setBusy(null); }
  }
  async function submitClone(event: FormEvent) {
    event.preventDefault();
    if (!cloneUrl.trim() || !clonePath.trim()) { showError('请填写远程地址和本地目录路径。'); return; }
    setBusy('clone'); setNotice(null); setCloneTask(null);
    try {
      const started = await gitApi.cloneRepo(cloneUrl.trim(), clonePath.trim());
      setCloneTask(started.task);
      const task = await pollTask(started.taskId, started.task, (next) => setCloneTask(next));
      if (task.status === 'succeeded') {
        const repo = task.result?.repo as RepoInfo | undefined;
        if (!repo) throw new Error('克隆完成，但没有读取到仓库信息。');
        onOpened(repo);
      } else if (task.status === 'cancelled') {
        showSuccess('已取消克隆，目标目录未被改动。');
      } else {
        showError(task.error?.message || '克隆仓库失败');
      }
    } catch (caught) { showError(caught instanceof Error ? caught.message : '克隆仓库失败'); }
    finally { setBusy(null); setCloneTask(null); }
  }
  async function cancelClone() {
    if (!cloneTask || cloneTask.status !== 'running') return;
    try {
      const result = await gitApi.cancelTask(cloneTask.id);
      setCloneTask(result.task);
    } catch (caught) { showError(caught instanceof Error ? caught.message : '取消克隆失败'); }
  }
  async function loadDemo() {
    setBusy('demo'); setNotice(null);
    try { const result = await gitApi.loadDemo(false); onOpened(result.repo); }
    catch (caught) { showError(caught instanceof Error ? caught.message : '无法载入演示仓库'); }
    finally { setBusy(null); }
  }
  const cloneStage = cloneElapsed < 5 ? '正在连接远程仓库并接收对象…' : cloneElapsed < 20 ? '仍在接收对象，请稍候…' : '仓库较大，正在继续克隆；请不要关闭窗口。';
  const dropHandlers = (kind: LandingTab) => ({
    onDragEnter: (event: DragEvent<HTMLDivElement>) => dragOverZone(kind, event),
    onDragOver: (event: DragEvent<HTMLDivElement>) => dragOverZone(kind, event),
    onDragLeave: (event: DragEvent<HTMLDivElement>) => dragLeaveZone(kind, event),
    onDrop: (event: DragEvent<HTMLDivElement>) => dropOnZone(kind, event),
  });
  return (
    <div className="landing">
      <section className="landing-art">
        <header className="landing-brand"><LogoMark size={34} /><span className="landing-brand__copy"><Wordmark /><small>LOCAL GIT STUDIO</small></span></header>
        <div className="landing-art__body">
          <div className="landing-art__copy">
            <span className="landing-art__eyebrow"><i />YOUR HISTORY, IN VIEW</span>
            <div className="landing-art__slogan">把版本历史，<br />变成一条<br /><em>看得见的航线。</em></div>
            <p>Gitrail 把提交、分支与撤销，变成清晰可点击的视觉操作。<br className="landing-br" />代码始终留在你的机器上，每一步都有迹可循。</p>
          </div>
          <LandingArt />
        </div>
        <footer className="landing-art__foot"><span><Check size={14} />Git CLI 驱动</span><span><Check size={14} />本地优先</span><span><Check size={14} />GitHub 可选</span></footer>
      </section>
      <main className="landing-access">
        <div className="landing-access__top">
          <span className={cn('landing-local', !serviceOnline && 'landing-local--offline')}><i className="status-dot status-dot--light" />{serviceOnline ? '本地服务运行中' : '本地服务连接失败'} <code>127.0.0.1</code></span>
          {!serviceOnline && <button type="button" className="btn btn--secondary btn--small" disabled={reconnecting} onClick={() => void reconnect()}>{reconnecting ? '连接中…' : '重试连接'}</button>}
          <button type="button" className="icon-btn landing-theme" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} aria-label={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'} title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}>{theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}</button>
        </div>
        <div className="landing-form-wrap">
          <div className="landing-access__heading"><span className="eyebrow">START HERE</span><h1>{tab === 'open' ? '打开一个 Git 仓库' : tab === 'new' ? '新建一个 Git 仓库' : '克隆一个远程仓库'}</h1><p>{tab === 'open' ? '输入本地仓库的路径，从系统选择目录，或从最近打开的地方继续。本地核心无需账号；需要协作时，再连接 GitHub。' : tab === 'new' ? '选择一个目录并设置初始分支，Gitrail 会在本机创建新的 Git 仓库。' : '输入远程地址和本地目录，完成克隆后直接进入仓库工作台。'}</p></div>
          <div className="landing-tabs" role="tablist" aria-label="仓库来源">
            <button type="button" role="tab" id="landing-tab-open" aria-selected={tab === 'open'} aria-controls="landing-panel" tabIndex={tab === 'open' ? 0 : -1} className={cn(tab === 'open' && 'is-active')} onClick={() => changeTab('open')} onKeyDown={(event) => handleTabKeyDown(event, 'open')} disabled={locked}><FolderOpen size={15} />打开仓库</button>
            <button type="button" role="tab" id="landing-tab-new" aria-selected={tab === 'new'} aria-controls="landing-panel" tabIndex={tab === 'new' ? 0 : -1} className={cn(tab === 'new' && 'is-active')} onClick={() => changeTab('new')} onKeyDown={(event) => handleTabKeyDown(event, 'new')} disabled={locked}><Plus size={15} />新建仓库</button>
            <button type="button" role="tab" id="landing-tab-clone" aria-selected={tab === 'clone'} aria-controls="landing-panel" tabIndex={tab === 'clone' ? 0 : -1} className={cn(tab === 'clone' && 'is-active')} onClick={() => changeTab('clone')} onKeyDown={(event) => handleTabKeyDown(event, 'clone')} disabled={locked}><CloudDownload size={15} />克隆远程</button>
          </div>
          <div id="landing-panel" role="tabpanel" aria-labelledby={'landing-tab-' + tab} className="landing-panel">
            {notice ? <div className={cn('landing-alert', notice.tone === 'success' && 'landing-alert--success')} role={notice.tone === 'error' ? 'alert' : 'status'} aria-atomic="true">{notice.tone === 'error' ? <CircleAlert size={17} aria-hidden="true" /> : <CircleCheck size={17} aria-hidden="true" />}<span>{notice.message}</span></div> : null}
            {canForget && <div className="recent-recovery">
              <button type="button" className="text-link" disabled={locked} onClick={() => void forgetRecent()}>从最近列表移除</button>
              <span>只移除这条记录，保留本地文件。</span>
            </div>}
            {tab === 'open' ? (
              <form className="landing-form" onSubmit={(event) => { void submitOpen(event); }} aria-busy={busy === 'open'}>
                <div className={cn('field landing-path-field', dragOver === 'open' && 'is-drag-over')} data-drop-zone="open" {...dropHandlers('open')}>
                  <label htmlFor="landing-open-path">本地仓库路径</label>
                  <div className="path-picker"><div className="input-with-icon"><FolderGit2 size={17} aria-hidden="true" /><input id="landing-open-path" autoFocus value={openPath} onChange={(event) => setPathFor('open', event.target.value)} placeholder="例如 C:\Projects\my-notes" autoComplete="off" disabled={busyAny} /></div><button type="button" className="path-picker__browse" onClick={() => { void chooseDirectory('open'); }} disabled={locked}>{picking === 'open' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <FolderOpen size={15} aria-hidden="true" />}{picking === 'open' ? '选择中…' : canForget ? '重新选择目录' : '选择目录'}</button></div>
                  <small>支持仓库根目录或其任意子目录。Git 会自动识别仓库。也可以把文件夹拖到此区域。</small>
                </div>
                <button type="submit" className="btn btn--primary landing-submit" disabled={locked}>{busy === 'open' ? <LoaderCircle size={16} className="spin" /> : <FolderOpen size={16} />}{busy === 'open' ? '正在打开…' : '打开仓库'} <ArrowRight size={15} /></button>
              </form>
            ) : null}
            {tab === 'new' ? (
              <form className="landing-form" onSubmit={(event) => { void submitNew(event); }} aria-busy={busy === 'new'}>
                <div className={cn('field landing-path-field', dragOver === 'new' && 'is-drag-over')} data-drop-zone="new" {...dropHandlers('new')}>
                  <label htmlFor="landing-new-path">仓库目录路径</label>
                  <div className="path-picker"><div className="input-with-icon"><FolderGit2 size={17} aria-hidden="true" /><input id="landing-new-path" autoFocus value={newPath} onChange={(event) => setPathFor('new', event.target.value)} placeholder="例如 C:\Projects\new-idea" autoComplete="off" disabled={busyAny} /></div><button type="button" className="path-picker__browse" onClick={() => { void chooseDirectory('new'); }} disabled={locked}>{picking === 'new' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <FolderOpen size={15} aria-hidden="true" />}{picking === 'new' ? '选择中…' : '选择目录'}</button></div>
                  <small>可以新建一个空目录，也可以选择已有项目文件的文件夹就地初始化；不会覆盖任何已有文件。目录为空时会创建 README.md 作为起点。</small>
                </div>
                <div className="field"><label htmlFor="landing-new-branch">初始分支名称</label><input id="landing-new-branch" value={newBranch} onChange={(event) => { setNewBranch(event.target.value); if (serviceOnline) setNotice(null); }} placeholder="main" autoComplete="off" disabled={busyAny} /><small>默认值来自“设置 → 初始分支”，可在这里临时修改。</small></div>
                <button type="submit" className="btn btn--primary landing-submit" disabled={locked}>{busy === 'new' ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}{busy === 'new' ? '正在初始化…' : '初始化仓库'} <ArrowRight size={15} /></button>
              </form>
            ) : null}
            {tab === 'clone' ? (
              <form className="landing-form" onSubmit={(event) => { void submitClone(event); }} aria-busy={busy === 'clone'}>
                <div className="field"><label htmlFor="landing-clone-url">远程仓库地址</label><div className="input-with-icon"><CloudDownload size={17} aria-hidden="true" /><input id="landing-clone-url" autoFocus value={cloneUrl} onChange={(event) => { setCloneUrl(event.target.value); if (serviceOnline) setNotice(null); }} placeholder="https://github.com/you/project.git" autoComplete="off" disabled={busyAny} /></div><small>可直接粘贴 GitHub 仓库地址（HTTPS / SSH），也支持其他 Git 远程。公开仓库无需登录即可克隆。</small></div>
                <div className={cn('field landing-path-field', dragOver === 'clone' && 'is-drag-over')} data-drop-zone="clone" {...dropHandlers('clone')}>
                  <label htmlFor="landing-clone-path">克隆到本地路径</label>
                  <div className="path-picker"><div className="input-with-icon"><FolderGit2 size={17} aria-hidden="true" /><input id="landing-clone-path" value={clonePath} onChange={(event) => setPathFor('clone', event.target.value)} placeholder="例如 C:\Projects\project" autoComplete="off" disabled={busyAny} /></div><button type="button" className="path-picker__browse" onClick={() => { void chooseDirectory('clone'); }} disabled={locked}>{picking === 'clone' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <FolderOpen size={15} aria-hidden="true" />}{picking === 'clone' ? '选择中…' : '选择目录'}</button></div>
                  <small>目标目录需要不存在或为空。也可以把空文件夹拖到此区域。</small>
                </div>
                {busy === 'clone' ? (
                  <div ref={cloneStatusRef} className="clone-progress" tabIndex={-1} aria-describedby="clone-progress-note">
                    <span className="sr-only" role="status">正在克隆远程仓库。</span>
                    <div className="clone-progress__head"><LoaderCircle size={17} className="spin" aria-hidden="true" /><strong>正在克隆远程仓库</strong></div>
                    {cloneTask ? (
                      <div className="landing-task" role="status" aria-live="polite">
                        <LoaderCircle size={15} className="spin" aria-hidden="true" />
                        <span className="landing-task__copy"><strong>{cloneTask.cancelRequested ? '正在取消并清理…' : (cloneTask.progress || '正在克隆并读取仓库…')}</strong><small>任务 {cloneTask.id.slice(-8)} · {cloneTask.cancelRequested ? '正在取消…' : '可安全取消'}</small></span>
                        <button type="button" className="btn btn--secondary btn--small" onClick={() => { void cancelClone(); }} disabled={cloneTask.cancelRequested}>{cloneTask.cancelRequested ? '正在取消…' : '取消克隆'}</button>
                      </div>
                    ) : null}
                    <progress className="clone-progress__bar" aria-label="克隆进度：时间不确定" />
                    <span className="clone-progress__stage">{cloneStage}</span>
                    <small id="clone-progress-note"><span aria-hidden="true">已等待 {cloneElapsed} 秒。</span> 大型仓库可能需要几分钟，完成前请不要关闭窗口。</small>
                  </div>
                ) : null}
                <button type="submit" className="btn btn--primary landing-submit" disabled={locked}>{busy === 'clone' ? <LoaderCircle size={16} className="spin" /> : <CloudDownload size={16} />}{busy === 'clone' ? '正在克隆并读取仓库…' : '克隆并打开'} <ArrowRight size={15} /></button>

              </form>
            ) : null}
          </div>
          <div className="landing-divider"><span>想先四处看看？</span></div>
          <button type="button" className="landing-demo" onClick={() => { void loadDemo(); }} disabled={locked}>
            <span className="landing-demo__icon"><Sparkles size={19} /></span>
            <span className="landing-demo__copy"><strong>{busy === 'demo' ? '正在准备演示仓库…' : bootstrap.demoPresent ? '打开 Aster Notes 演示仓库' : '载入 Aster Notes 演示仓库'}</strong><small>一段真实的分支、合并与回退历史，所有功能立刻可试。</small></span>
            {busy === 'demo' ? <LoaderCircle size={17} className="spin" /> : <ArrowRight size={17} />}
          </button>
          <section className="landing-recents" aria-labelledby="recent-heading">
            <div className="landing-recents__head"><h2 id="recent-heading">最近打开</h2><span>{recents.length} 个仓库</span></div>
            {recents.length === 0 ? <p className="landing-recents__empty">还没有最近仓库。输入一个路径，或先载入演示仓库。</p> : recents.slice(0, 4).map((entry) => (
              <button type="button" className="recent-row" key={entry.path} title={entry.path} onClick={() => { void openRepository(entry.path, 'recent:' + entry.path); }} disabled={locked}>
                <span className="recent-row__icon"><FolderGit2 size={17} /></span>
                <span className="recent-row__copy"><strong>{entry.name}</strong><small dir="rtl"><bdi dir="ltr">{parentPath(entry.path)}</bdi></small></span>
                <span className="recent-row__time">{entry.lastOpened ? relativeTime(entry.lastOpened) : ''}</span>
                {busy === 'recent:' + entry.path ? <LoaderCircle size={15} className="spin" /> : <ArrowRight size={15} />}
              </button>
            ))}
          </section>
        </div>
        <footer className="landing-access__foot"><span><ShieldCheck size={14} />仅监听 127.0.0.1，GitHub 连接由你授权</span><span><Command size={13} />Gitrail {serviceOnline ? 'v' + bootstrap.version : '版本暂不可用'}</span></footer>
      </main>
    </div>
  );
}
