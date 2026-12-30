import { ArrowDownToLine, ArrowUpFromLine, ChevronRight, Cloud, FolderGit2, GitBranch, LoaderCircle, Menu, RefreshCw, Search } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { cn } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';

export function Topbar() {
  const { repo, setSidebarOpen, sidebarOpen, openPalette, navigate, runSync, syncing } = useApp();
  const branchLabel = repo.detached ? 'HEAD 分离' : (repo.branch || '未命名分支');
  const fetchCap = capabilityOf(repo, 'fetch');
  const pullCap = capabilityOf(repo, 'pull');
  const pushCap = capabilityOf(repo, 'push');
  const pushBlocked = !pushCap.enabled;
  const pushTitle = syncing !== null ? '同步任务进行中' : pushCap.reason || '推送当前分支到远程';
  const pullTitle = syncing !== null ? '同步任务进行中' : pullCap.reason || '快进拉取远程更新';
  const fetchTitle = syncing !== null ? '同步任务进行中' : fetchCap.reason || '获取远程更新';
  return (
    <header className="topbar">
      <div className="topbar__left">
        <button type="button" className="icon-btn topbar__menu" aria-label="打开导航" aria-expanded={sidebarOpen} aria-controls="app-sidebar" onClick={() => setSidebarOpen(true)}><Menu size={20} /></button>
        <div className="breadcrumb" aria-label="当前位置">
          <FolderGit2 size={16} aria-hidden="true" />
          <span className="breadcrumb__repo" title={repo.path}>{repo.name}</span>
          <ChevronRight size={14} aria-hidden="true" />
          <span className={cn('breadcrumb__branch', repo.detached && 'is-detached')}><GitBranch size={14} aria-hidden="true" /><span title={branchLabel}>{repo.detached ? 'HEAD' : branchLabel}</span></span>
        </div>
      </div>
      <button type="button" className="top-search" onClick={openPalette} title="搜索提交、分支或命令" aria-keyshortcuts="Control+K Meta+K">
        <Search size={16} aria-hidden="true" />
        <span className="top-search__text">搜索提交、分支或命令</span>
        <kbd className="top-search__keys">Ctrl K</kbd>
      </button>
      {repo.remoteCount === 0 ? (
        <button type="button" className="btn btn--secondary btn--small top-add-remote" onClick={() => navigate('remotes')} aria-label="添加远程"><Cloud size={16} /><span>添加远程</span></button>
      ) : <div className="sync-actions" role="group" aria-label="远程同步">
        <button type="button" className="sync-btn" onClick={() => { void runSync('fetch'); }} disabled={syncing !== null || !fetchCap.enabled} title={fetchTitle} aria-description={fetchTitle} aria-label="获取远程更新">
          {syncing === 'fetch' ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
          <span className="sync-label">获取</span>
        </button>
        <button type="button" className="sync-btn" onClick={() => { void runSync('pull'); }} disabled={syncing !== null || !pullCap.enabled} title={pullTitle} aria-description={pullTitle} aria-label={repo.behind ? `拉取 ${repo.behind} 个远程提交` : '拉取远程更新'}>
          {syncing === 'pull' ? <LoaderCircle size={16} className="spin" /> : <ArrowDownToLine size={16} />}
          <span className="sync-label">拉取</span>
          {repo.behind > 0 ? <span className="sync-count">{repo.behind}</span> : null}
        </button>
        <button type="button" className={cn('sync-btn', 'sync-btn--push', repo.ahead > 0 && !pushBlocked && 'has-changes')} onClick={() => { void runSync('push'); }} disabled={syncing !== null || pushBlocked} title={pushTitle} aria-description={pushTitle} aria-label={repo.ahead ? `推送 ${repo.ahead} 个本地提交` : '推送当前分支'}>
          {syncing === 'push' ? <LoaderCircle size={16} className="spin" /> : <ArrowUpFromLine size={16} />}
          <span className="sync-label">推送</span>
          {repo.ahead > 0 ? <span className="sync-count sync-count--ahead">{repo.ahead}</span> : null}
        </button>
      </div>}
    </header>
  );
}
