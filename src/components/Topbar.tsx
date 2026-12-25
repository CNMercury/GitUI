import { ArrowDownToLine, ArrowUpFromLine, ChevronRight, LoaderCircle, Menu, RefreshCw, Search } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { cn } from '../lib/format';

export function Topbar() {
  const { repo, setSidebarOpen, sidebarOpen, openPalette, runSync, syncing } = useApp();
  const branchLabel = repo.detached ? 'HEAD 分离' : (repo.branch || '未命名分支');
  const noRemote = repo.remoteCount === 0;
  const pushNeedsTarget = !repo.upstream && !repo.upstreamGone && repo.remoteCount > 1;
  const pushBlocked = noRemote || repo.detached || repo.behind > 0 || repo.upstreamGone || pushNeedsTarget;
  const pushTitle = noRemote ? '尚未配置远程仓库' : repo.detached ? '分离 HEAD 状态无法直接推送，请先创建分支' : repo.upstreamGone ? '上游分支已不存在，请到远程页设置' : pushNeedsTarget ? '有多个远程仓库，请到远程页选择推送目标' : repo.behind > 0 ? '先拉取远程更新，再推送你的提交' : '推送当前分支到远程';
  const pullBlocked = noRemote || !repo.upstream || repo.upstreamGone;
  const pullTitle = noRemote ? '尚未配置远程仓库' : repo.upstreamGone ? '上游分支已不存在，请到远程页设置' : !repo.upstream ? '当前分支尚未关联上游分支' : '快进拉取远程更新';
  return (
    <header className="topbar">
      <div className="topbar__left">
        <button type="button" className="icon-btn topbar__menu" aria-label="打开导航" aria-expanded={sidebarOpen} aria-controls="app-sidebar" onClick={() => setSidebarOpen(true)}><Menu size={20} /></button>
        <div className="breadcrumb" aria-label="当前位置">
          <span className="breadcrumb__repo" title={repo.path}>{repo.name}</span>
          <ChevronRight size={14} aria-hidden="true" />
          <span className={cn('breadcrumb__branch', repo.detached && 'is-detached')}>{repo.detached ? 'HEAD' : branchLabel}</span>
        </div>
      </div>
      <button type="button" className="top-search" onClick={openPalette} aria-label="打开命令面板（Ctrl+K）">
        <Search size={16} aria-hidden="true" />
        <span className="top-search__text">搜索提交、分支或命令</span>
        <span className="top-search__keys" aria-hidden="true"><kbd>Ctrl</kbd><kbd>K</kbd></span>
      </button>
      <div className="sync-actions" role="group" aria-label="远程同步">
        <button type="button" className="sync-btn" onClick={() => { void runSync('fetch'); }} disabled={syncing !== null || noRemote} title={noRemote ? '尚未配置远程仓库' : '获取远程更新'} aria-label="获取远程更新">
          {syncing === 'fetch' ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
          <span className="sync-label">获取</span>
        </button>
        <button type="button" className="sync-btn" onClick={() => { void runSync('pull'); }} disabled={syncing !== null || pullBlocked} title={pullTitle} aria-label="拉取远程更新">
          {syncing === 'pull' ? <LoaderCircle size={16} className="spin" /> : <ArrowDownToLine size={16} />}
          <span className="sync-label">拉取</span>
          {repo.behind > 0 ? <span className="sync-count">{repo.behind}</span> : null}
        </button>
        <button type="button" className={cn('sync-btn', 'sync-btn--push', repo.ahead > 0 && !pushBlocked && 'has-changes')} onClick={() => { void runSync('push'); }} disabled={syncing !== null || pushBlocked} title={pushTitle} aria-label="推送当前分支">
          {syncing === 'push' ? <LoaderCircle size={16} className="spin" /> : <ArrowUpFromLine size={16} />}
          <span className="sync-label">推送</span>
          {repo.ahead > 0 ? <span className="sync-count sync-count--ahead">{repo.ahead}</span> : null}
        </button>
      </div>
    </header>
  );
}
