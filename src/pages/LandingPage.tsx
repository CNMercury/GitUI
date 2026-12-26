import { useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  ArrowRight, Check, CircleAlert, CloudDownload, Command, FolderGit2, FolderOpen, GitBranch,
  GitCommitHorizontal, LoaderCircle, Moon, Plus, ShieldCheck, Sparkles, Sun, Tag,
} from 'lucide-react';
import { gitApi } from '../api';
import type { Bootstrap, RecentRepo, RepoInfo, TaskSnapshot } from '../types';
import { pollTask } from '../lib/tasks';
import { cn, relativeTime } from '../lib/format';
import { LogoMark, Wordmark } from '../components/Logo';

type LandingTab = 'open' | 'new' | 'clone';
const LANDING_TABS: LandingTab[] = ['open', 'new', 'clone'];

function LandingArt() {
  return (
    <div className="landing-graphic" aria-hidden="true">
      <div className="landing-graphic__top"><span className="landing-graphic__lights"><i /><i /><i /></span><span className="landing-graphic__repo"><FolderGit2 size={14} />aster-notes</span><span className="landing-graphic__branch"><GitBranch size={12} />main</span></div>
      <div className="landing-graphic__canvas">
        <svg viewBox="0 0 520 300" preserveAspectRatio="none">
          <path d="M70 270 C70 190 100 145 150 145 L465 145" stroke="rgba(244,240,230,.28)" strokeWidth="2" fill="none" />
          <path d="M150 145 C170 205 190 225 220 225 L310 225 C360 225 380 180 400 145" stroke="#f28a62" strokeWidth="2.4" fill="none" />
          <path d="M310 225 C345 205 375 90 425 90 L468 90" stroke="#66c7af" strokeWidth="2" fill="none" strokeDasharray="1 0" />
          <circle cx="70" cy="270" r="8" fill="#0f251d" stroke="#f4f0e6" strokeWidth="2.3" />
          <circle cx="70" cy="222" r="7" fill="#0f251d" stroke="#f4f0e6" strokeWidth="2.2" />
          <circle cx="150" cy="145" r="8" fill="#0f251d" stroke="#f4f0e6" strokeWidth="2.4" />
          <circle cx="220" cy="225" r="5.4" fill="#f28a62" />
          <circle cx="310" cy="225" r="7.2" fill="#0f251d" stroke="#f28a62" strokeWidth="2.3" />
          <circle cx="425" cy="145" r="7" fill="#0f251d" stroke="#f4f0e6" strokeWidth="2.2" />
          <circle cx="425" cy="90" r="6" fill="#0f251d" stroke="#66c7af" strokeWidth="2.2" />
          <circle cx="310" cy="225" r="2.4" fill="#f28a62" />
          <circle cx="425" cy="145" r="2.2" fill="#f4f0e6" />
        </svg>
        <span className="landing-graphic__label landing-graphic__label--now"><i />当前 HEAD · 46f0016</span>
        <span className="landing-graphic__label landing-graphic__label--main"><GitBranch size={11} />main</span>
        <span className="landing-graphic__label landing-graphic__label--tag"><Tag size={11} />v0.2.0</span>
        <span className="landing-graphic__label landing-graphic__label--feature"><GitBranch size={11} />feature/export</span>
      </div>
      <div className="landing-graphic__foot"><span><i className="art-dot art-dot--green" />3 条分支</span><span><GitCommitHorizontal size={13} />22 个版本</span><span><ShieldCheck size={13} />全部留在本地</span></div>
    </div>
  );
}

export function LandingPage({
  bootstrap, theme, setTheme, onOpened, initialNotice, serviceOnline = true,
}: {
  bootstrap: Bootstrap;
  theme: 'light' | 'dark';
  setTheme: (theme: 'light' | 'dark') => void;
  onOpened: (repo: RepoInfo) => void;
  initialNotice?: string | null;
  serviceOnline?: boolean;
}) {
  const [tab, setTab] = useState<LandingTab>('open');
  const [recents, setRecents] = useState<RecentRepo[]>(bootstrap.recents);
  const [notice, setNotice] = useState<string | null>(initialNotice || null);
  const [busy, setBusy] = useState<string | null>(null);
  const [openPath, setOpenPath] = useState('');
  const [newPath, setNewPath] = useState('');
  const [newBranch, setNewBranch] = useState('main');
  const [cloneUrl, setCloneUrl] = useState('');
  const [clonePath, setClonePath] = useState('');
  const [cloneTask, setCloneTask] = useState<TaskSnapshot | null>(null);
  function changeTab(next: LandingTab) { setTab(next); setNotice(null); }
  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, current: LandingTab) {
    const currentIndex = LANDING_TABS.indexOf(current);
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % LANDING_TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + LANDING_TABS.length) % LANDING_TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = LANDING_TABS.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const next = LANDING_TABS[nextIndex];
    changeTab(next);
    requestAnimationFrame(() => document.getElementById('landing-tab-' + next)?.focus());
  }
  async function openRepository(path: string, source = 'open') {
    if (!path.trim()) { setNotice('请输入本地 Git 仓库的路径。'); return; }
    setBusy(source); setNotice(null);
    try {
      const result = await gitApi.openRepo(path.trim());
      onOpened(result.repo);
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : '无法打开这个仓库');
    } finally { setBusy(null); }
  }
  async function submitOpen(event: FormEvent) { event.preventDefault(); await openRepository(openPath, 'open'); }
  async function submitNew(event: FormEvent) {
    event.preventDefault();
    if (!newPath.trim()) { setNotice('请输入新仓库的目录路径。'); return; }
    setBusy('new'); setNotice(null);
    try { const result = await gitApi.initRepo(newPath.trim(), newBranch.trim() || 'main'); onOpened(result.repo); }
    catch (caught) { setNotice(caught instanceof Error ? caught.message : '无法初始化仓库'); }
    finally { setBusy(null); }
  }
  async function submitClone(event: FormEvent) {
    event.preventDefault();
    if (!cloneUrl.trim() || !clonePath.trim()) { setNotice('请填写远程地址和本地目录路径。'); return; }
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
        setNotice('已取消克隆，未完成的目录已清理。');
      } else {
        setNotice(task.error?.message || '克隆仓库失败');
      }
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : '克隆仓库失败'); }
    finally { setBusy(null); setCloneTask(null); }
  }
  async function cancelClone() {
    if (!cloneTask || cloneTask.status !== 'running') return;
    try {
      const result = await gitApi.cancelTask(cloneTask.id);
      setCloneTask(result.task);
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : '取消克隆失败'); }
  }
  async function loadDemo() {
    setBusy('demo'); setNotice(null);
    try { const result = await gitApi.loadDemo(false); onOpened(result.repo); }
    catch (caught) { setNotice(caught instanceof Error ? caught.message : '无法载入演示仓库'); }
    finally { setBusy(null); }
  }
  const busyAny = busy !== null;
  const prompt = tab === 'open' ? openPath : tab === 'new' ? newPath : clonePath;
  return (
    <div className="landing">
      <section className="landing-art">
        <header className="landing-brand"><LogoMark size={34} /><span className="landing-brand__copy"><Wordmark /><small>LOCAL GIT STUDIO</small></span></header>
        <div className="landing-art__copy">
          <span className="landing-art__eyebrow"><i />YOUR HISTORY, IN VIEW</span>
          <h1>把版本历史，<br />变成一条<br /><em>看得见的航线。</em></h1>
          <p>Gitrail 把提交、分支与撤销，变成清晰可点击的视觉操作。<br className="landing-br" />代码始终留在你的机器上，每一步都有迹可循。</p>
        </div>
        <LandingArt />
        <footer className="landing-art__foot"><span><Check size={14} />Git CLI 驱动</span><span><Check size={14} />本地优先</span><span><Check size={14} />GitHub 可选</span></footer>
      </section>
      <main className="landing-access">
        <div className="landing-access__top">
          <span className={cn('landing-local', !serviceOnline && 'landing-local--offline')}><i className="status-dot status-dot--light" />{serviceOnline ? '本地服务运行中' : '本地服务连接失败'} <code>127.0.0.1</code></span>
          <button type="button" className="icon-btn landing-theme" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} aria-label={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'} title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}>{theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}</button>
        </div>
        <div className="landing-form-wrap">
          <div className="landing-access__heading"><span className="eyebrow">START HERE</span><h2>打开一个 Git 仓库</h2><p>输入本地仓库的路径，或从最近打开的地方继续。本地核心无需账号；需要协作时，再连接 GitHub。</p></div>
          <div className="landing-tabs" role="tablist" aria-label="仓库来源">
            <button type="button" role="tab" id="landing-tab-open" aria-selected={tab === 'open'} aria-controls="landing-panel" tabIndex={tab === 'open' ? 0 : -1} className={cn(tab === 'open' && 'is-active')} onClick={() => changeTab('open')} onKeyDown={(event) => handleTabKeyDown(event, 'open')}><FolderOpen size={15} />打开仓库</button>
            <button type="button" role="tab" id="landing-tab-new" aria-selected={tab === 'new'} aria-controls="landing-panel" tabIndex={tab === 'new' ? 0 : -1} className={cn(tab === 'new' && 'is-active')} onClick={() => changeTab('new')} onKeyDown={(event) => handleTabKeyDown(event, 'new')}><Plus size={15} />新建仓库</button>
            <button type="button" role="tab" id="landing-tab-clone" aria-selected={tab === 'clone'} aria-controls="landing-panel" tabIndex={tab === 'clone' ? 0 : -1} className={cn(tab === 'clone' && 'is-active')} onClick={() => changeTab('clone')} onKeyDown={(event) => handleTabKeyDown(event, 'clone')}><CloudDownload size={15} />克隆远程</button>
          </div>
          <div id="landing-panel" role="tabpanel" aria-labelledby={'landing-tab-' + tab} className="landing-panel">
            {notice ? <div className="landing-alert" role="alert"><CircleAlert size={17} /><span>{notice}</span></div> : null}
            {tab === 'open' ? (
              <form className="landing-form" onSubmit={(event) => { void submitOpen(event); }}>
                <div className="field"><label htmlFor="landing-open-path">本地仓库路径</label><div className="input-with-icon"><FolderGit2 size={17} aria-hidden="true" /><input id="landing-open-path" autoFocus value={openPath} onChange={(event) => { setOpenPath(event.target.value); setNotice(null); }} placeholder="例如 C:\Projects\my-notes" autoComplete="off" disabled={busyAny} /></div><small>支持仓库根目录或其任意子目录。Git 会自动识别仓库。</small></div>
                <button type="submit" className="btn btn--primary landing-submit" disabled={busyAny}>{busy === 'open' ? <LoaderCircle size={16} className="spin" /> : <FolderOpen size={16} />}{busy === 'open' ? '正在打开…' : '打开仓库'} <ArrowRight size={15} /></button>
              </form>
            ) : null}
            {tab === 'new' ? (
              <form className="landing-form" onSubmit={(event) => { void submitNew(event); }}>
                <div className="field"><label htmlFor="landing-new-path">新仓库的目录路径</label><div className="input-with-icon"><FolderGit2 size={17} aria-hidden="true" /><input id="landing-new-path" autoFocus value={newPath} onChange={(event) => { setNewPath(event.target.value); setNotice(null); }} placeholder="例如 C:\Projects\new-idea" autoComplete="off" disabled={busyAny} /></div><small>目录需要不存在或为空。我们不会覆盖已有文件。</small></div>
                <div className="field"><label htmlFor="landing-new-branch">初始分支名称</label><input id="landing-new-branch" value={newBranch} onChange={(event) => setNewBranch(event.target.value)} placeholder="main" autoComplete="off" disabled={busyAny} /><small>通常保持 <code>main</code> 即可。Gitrail 会创建一个 README.md 作为起点。</small></div>
                <button type="submit" className="btn btn--primary landing-submit" disabled={busyAny}>{busy === 'new' ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}{busy === 'new' ? '正在初始化…' : '初始化仓库'} <ArrowRight size={15} /></button>
              </form>
            ) : null}
            {tab === 'clone' ? (
              <form className="landing-form" onSubmit={(event) => { void submitClone(event); }}>
                <div className="field"><label htmlFor="landing-clone-url">远程仓库地址</label><div className="input-with-icon"><CloudDownload size={17} aria-hidden="true" /><input id="landing-clone-url" autoFocus value={cloneUrl} onChange={(event) => { setCloneUrl(event.target.value); setNotice(null); }} placeholder="https://github.com/you/project.git" autoComplete="off" disabled={busyAny} /></div><small>可直接粘贴 GitHub 仓库地址（HTTPS / SSH），也支持其他 Git 远程。公开仓库无需登录即可克隆。</small></div>
                <div className="field"><label htmlFor="landing-clone-path">克隆到本地路径</label><div className="input-with-icon"><FolderGit2 size={17} aria-hidden="true" /><input id="landing-clone-path" value={clonePath} onChange={(event) => { setClonePath(event.target.value); setNotice(null); }} placeholder="例如 C:\Projects\project" autoComplete="off" disabled={busyAny} /></div><small>目标目录需要不存在或为空。克隆期间请不要关闭窗口。</small></div>
                {busy === 'clone' && cloneTask ? (
                  <div className="landing-task" role="status" aria-live="polite">
                    <LoaderCircle size={15} className="spin" aria-hidden="true" />
                    <span className="landing-task__copy"><strong>{cloneTask.cancelRequested ? '正在取消并清理…' : (cloneTask.progress || '正在克隆并读取仓库…')}</strong><small>任务 {cloneTask.id.slice(-8)} · 可安全取消</small></span>
                    <button type="button" className="btn btn--secondary btn--small" onClick={() => { void cancelClone(); }} disabled={cloneTask.cancelRequested}>{cloneTask.cancelRequested ? '正在取消…' : '取消克隆'}</button>
                  </div>
                ) : null}
                <button type="submit" className="btn btn--primary landing-submit" disabled={busyAny}>{busy === 'clone' ? <LoaderCircle size={16} className="spin" /> : <CloudDownload size={16} />}{busy === 'clone' ? '正在克隆并读取仓库…' : '克隆并打开'} <ArrowRight size={15} /></button>
              </form>
            ) : null}
          </div>
          <div className="landing-divider"><span>想先四处看看？</span></div>
          <button type="button" className="landing-demo" onClick={() => { void loadDemo(); }} disabled={busyAny}>
            <span className="landing-demo__icon"><Sparkles size={19} /></span>
            <span className="landing-demo__copy"><strong>{busy === 'demo' ? '正在准备演示仓库…' : bootstrap.demoPresent ? '打开 Aster Notes 演示仓库' : '载入 Aster Notes 演示仓库'}</strong><small>一段真实的分支、合并与回退历史，所有功能立刻可试。</small></span>
            {busy === 'demo' ? <LoaderCircle size={17} className="spin" /> : <ArrowRight size={17} />}
          </button>
          <section className="landing-recents" aria-labelledby="recent-heading">
            <div className="landing-recents__head"><h3 id="recent-heading">最近打开</h3><span>{recents.length} 个仓库</span></div>
            {recents.length === 0 ? <p className="landing-recents__empty">还没有最近仓库。输入一个路径，或先载入演示仓库。</p> : recents.slice(0, 4).map((entry) => (
              <button type="button" className="recent-row" key={entry.path} onClick={() => { void openRepository(entry.path, 'recent:' + entry.path); }} disabled={busyAny}>
                <span className="recent-row__icon"><FolderGit2 size={17} /></span>
                <span className="recent-row__copy"><strong>{entry.name}</strong><small title={entry.path}>{entry.path}</small></span>
                <span className="recent-row__time">{entry.lastOpened ? relativeTime(entry.lastOpened) : ''}</span>
                {busy === 'recent:' + entry.path ? <LoaderCircle size={15} className="spin" /> : <ArrowRight size={15} />}
              </button>
            ))}
          </section>
        </div>
        <footer className="landing-access__foot"><span><ShieldCheck size={14} />仅监听 127.0.0.1，GitHub 连接由你授权</span><span><Command size={13} />Gitrail v{bootstrap.version}</span></footer>
      </main>
    </div>
  );
}
