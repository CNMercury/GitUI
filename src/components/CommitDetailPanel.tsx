import { useEffect, useRef, useState } from 'react';
import {
  Copy, FileClock, FileCode2, FileSearch, GitBranch, GitCommitHorizontal, GitMerge, GitPullRequest, ListOrdered,
  LocateFixed, MoreHorizontal, RotateCcw, Tag, Undo2, X,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { CommitDetail, CommitRef, CommitTarget } from '../types';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { copyText, useMediaQuery } from '../lib/hooks';
import { capabilityOf } from '../lib/capabilities';
import { trapTabKey } from '../lib/focus';

import { CommitSignatureBadge } from './CommitSignatureBadge';
import { DiffView } from './DiffView';
import { Dropdown, type MenuItem } from './Dropdown';
import { RefBadge } from './Pills';

export function CommitDetailPanel({
  hash,
  refs,
  drawerOpen,
  waiting,
  index,
  total,
  onClose,
}: {
  hash: string | null;
  refs: CommitRef[];
  drawerOpen: boolean;
  waiting?: boolean;
  index?: number | null;
  total?: number;
  onClose: () => void;
}) {
  const { repo, stale, historyVersion: version, viewCommit, openModal, confirm, toast, refresh } = useApp();
  const narrow = useMediaQuery('(max-width: 1180px)');
  const panelRef = useRef<HTMLElement>(null);
  const modal = narrow && drawerOpen;
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  useEffect(() => {
    if (!hash) { setDetail(null); setLoading(false); setError(null); return; }
    const controller = new AbortController();
    setLoading(true); setError(null);
    gitApi.commit(repo.path, hash, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setDetail(result); setLoading(false);
    }).catch((caught) => {
      if (controller.signal.aborted) return;
      setDetail(null); setLoading(false);
      setError(caught instanceof Error ? caught.message : '读取提交详情失败');
    });
    return () => controller.abort();
  }, [hash, repo.path, version, reloadTick]);
  useEffect(() => {
    if (!modal) return;
    function onKeyDown(event: KeyboardEvent) {
      if (document.querySelector('dialog[open], .palette, .dropdown-menu')) return;
      if (event.key === 'Tab') trapTabKey(event, panelRef.current);
    }
    document.addEventListener('keydown', onKeyDown);
    document.body.classList.add('has-detail-drawer');
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.classList.remove('has-detail-drawer');
    };
  }, [modal]);
  const operationPending = stale || Boolean(repo.operation);
  const cherryPickCap = capabilityOf(repo, 'cherryPick');
  const revertCap = capabilityOf(repo, 'revert');
  const checkoutCap = capabilityOf(repo, 'checkoutDetached');
  const rollbackCap = capabilityOf(repo, 'rollback');
  const createBranchCap = capabilityOf(repo, 'createBranch');
  const createTagCap = capabilityOf(repo, 'createTag');
  const currentBranch = repo.detached ? '分离 HEAD' : (repo.branch || 'HEAD');
  async function copyHash() {
    if (!detail) return;
    const copied = await copyText(detail.hash);
    toast(copied ? '已复制完整提交哈希' : '复制失败，请手动选择哈希', copied ? 'success' : 'error');
  }
  function buildMenu(item: CommitDetail): MenuItem[] {
    const target: CommitTarget = { hash: item.hash, short: item.short, subject: item.subject, date: item.date };
    return [
      {
        label: '从此提交开始交互式变基',
        description: item.parents.length === 1 ? '重排、合并、改词或删除此提交到 HEAD 的历史' : '仅支持线性历史中的非合并、非根提交',
        icon: ListOrdered,
        disabled: operationPending || item.parents.length !== 1,
        onClick: () => openModal({ type: 'rebase', base: item.parents[0], startHash: item.hash }),
      },
      {
        label: '拣选此提交', description: repo.head?.hash === item.hash ? '当前 HEAD 已经是这个提交' : cherryPickCap.enabled ? '把改动应用到当前分支' : cherryPickCap.reason || '当前不可用', icon: GitPullRequest, disabled: operationPending || repo.head?.hash === item.hash || !cherryPickCap.enabled,
        onClick: () => confirm({
          title: '拣选提交 ' + item.short + '？',
          description: '会把这次提交的改动应用到当前分支 ' + currentBranch + '，并生成一个新提交。原提交保持不变。',
          details: <p className="confirm-note">{item.isMerge ? '这是一个合并提交，将沿第一父提交主线拣选其改动，可能产生冲突。' : '如果目标位置已有相似改动，Git 可能提示空提交，或留下需要解决的冲突。'}</p>,
          confirmLabel: '开始拣选',
          action: async () => {
            await gitApi.cherryPick(repo.path, item.hash);
            toast('已拣选提交 ' + item.short, 'success');
            await refresh();
          },
        }),
      },
      {
        label: '还原此提交', description: revertCap.enabled ? '创建反向提交，不改写历史' : revertCap.reason || '当前不可用', icon: Undo2, disabled: operationPending || !revertCap.enabled,
        onClick: () => confirm({
          title: '还原提交 ' + item.short + '？',
          description: '会创建一个新的反向提交来抵消这次更改，不会改写已有历史。',
          details: <p className="confirm-note">{item.isMerge ? '这是一个合并提交，将只还原它相对于第一父提交的改动。' : '如果后续提交依赖这里的改动，可能会产生冲突，届时可在“变更”页解决。'}</p>,
          confirmLabel: '还原提交',
          action: async () => {
            await gitApi.revert(repo.path, item.hash);
            toast('已创建还原提交', 'success');
            await refresh();
          },
        }),
      },
      {
        label: '分离检出此提交', description: checkoutCap.enabled ? '临时查看或试验该版本' : checkoutCap.reason || '当前不可用', icon: LocateFixed, disabled: operationPending || !checkoutCap.enabled,
        onClick: () => confirm({
          title: '签出 ' + item.short + '？',
          description: '会进入分离 HEAD 状态，让你直接查看这个版本。此时的新提交不会被任何分支记住。',
          details: <p className="confirm-note">如果想在这里继续工作，建议使用“新建分支”而不是分离检出。</p>,
          confirmLabel: '分离检出',
          action: async () => {
            await gitApi.checkoutDetached(repo.path, item.hash);
            toast('已分离检出 ' + item.short, 'info');
            await refresh();
          },
        }),
      },
      { label: '在此创建标签', description: createTagCap.enabled ? '为这个版本钉下书签' : createTagCap.reason || '当前不可用', icon: Tag, disabled: stale || !createTagCap.enabled, onClick: () => openModal({ type: 'tag-create', target: item.hash, targetLabel: item.short }) },
      { label: '复制完整哈希', description: item.hash.slice(0, 18) + '…', icon: Copy, separatorBefore: true, onClick: () => { void copyHash(); } },
      { label: '回退到此版本', description: '把当前分支移回这个提交', icon: RotateCcw, separatorBefore: true, disabled: operationPending || repo.head?.hash === item.hash || !rollbackCap.enabled, onClick: () => openModal({ type: 'rollback', target }) },
    ];
  }
  return (
    <aside ref={panelRef} tabIndex={-1} className={cn('detail-panel', drawerOpen && 'is-open')} aria-label="提交详情" role={modal ? 'dialog' : undefined} aria-modal={modal ? true : undefined}>
      <header className="detail-panel__header">
        <strong>提交详情</strong>
        <div className="detail-header-refs">{refs.map((reference, i) => <RefBadge key={reference.type + reference.name + i} reference={reference} />)}</div>
        <button type="button" className="icon-btn detail-panel__close" onClick={onClose} aria-label="关闭提交详情"><X size={18} /></button>
      </header>
      {!hash ? (
        <div className="detail-empty"><GitCommitHorizontal size={30} /><strong>请选择列表中的提交</strong><span>选中后可查看提交说明与文件差异。</span></div>
      ) : waiting || loading ? (
        <div className="detail-skeleton" role="status" aria-label="正在加载提交详情">
          <span className="skeleton skeleton--title" /><span className="skeleton skeleton--line" /><span className="skeleton skeleton--line skeleton--short" />
          <div className="detail-skeleton__actions"><span className="skeleton skeleton--button" /><span className="skeleton skeleton--button" /></div>
          <span className="skeleton skeleton--block" /><span className="skeleton skeleton--block skeleton--tall" />
        </div>
      ) : error ? (
        <div className="detail-error"><strong>无法读取这个提交</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setReloadTick((value) => value + 1)}>重试</button></div>
      ) : detail?.hash === hash ? (
        <>
          <div className="detail-content" key={detail.hash}>
            <div className="detail-badges">
              <button type="button" className="hash-chip" title="复制完整提交哈希" onClick={() => { void copyHash(); }}>{detail.short}<Copy size={13} /></button>
              {detail.isMerge && <span className="detail-merge-pill"><GitMerge size={13} />合并提交 · {detail.parents.length} 个父提交</span>}
              {detail.signature && <CommitSignatureBadge signature={detail.signature} />}
            </div>
            <div className="detail-title"><h2>{detail.subject}</h2></div>
            {detail.body && <p className="detail-body">{detail.body}</p>}
            <div className="detail-author">
              <span title={detail.email}>{detail.author}</span>
              <time title={absoluteTime(detail.date) + ' · 提交者 ' + detail.committer} dateTime={detail.date}>{relativeTime(detail.date)}</time>
              <div className="detail-parents">{!detail.parents.length ? '根提交' : <>父提交 {detail.parents.map((parent) =>
                <button type="button" key={parent} title={parent} onClick={() => viewCommit(parent)}>{parent.slice(0, 7)}</button>)}</>}</div>
            </div>
            <div className="detail-actions">
              <button type="button" className="btn btn--secondary detail-actions__branch" onClick={() => openModal({ type: 'branch-create', startPoint: detail.hash, startLabel: detail.short })} disabled={stale || !createBranchCap.enabled} title={createBranchCap.reason || '新建分支'}><GitBranch size={16} />从此提交建分支</button>
              <button type="button" className="btn btn--ghost detail-actions__main" onClick={() => openModal({ type: 'rollback', target: { hash: detail.hash, short: detail.short, subject: detail.subject, date: detail.date } })} disabled={operationPending || repo.head?.hash === detail.hash || !rollbackCap.enabled} title={repo.head?.hash === detail.hash ? '这已经是当前版本' : !rollbackCap.enabled ? rollbackCap.reason || '当前不能回退' : '回退到此版本'}><RotateCcw size={16} />回退到此版本</button>
              <Dropdown label="更多提交操作" className="icon-btn icon-btn--bordered detail-actions__more" trigger={<MoreHorizontal size={18} />} items={buildMenu(detail)} />
            </div>
            <div className="detail-stats">
              <strong>{detail.files.length} 个文件有改动</strong>
              <span className="stat-add" title="新增行">+{detail.additions}</span>
              <span className="stat-del" title="删除行">−{detail.deletions}</span>
            </div>
            {detail.files.length > 0 ? (
              <div className="detail-files" aria-label="改动的文件">
                {detail.files.map((file) => (
                  <div className="detail-file" key={file.path}>
                    <div className="detail-file__main">
                      <FileCode2 size={14} aria-hidden="true" />
                      <span className="detail-file__path" title={file.path}>{file.path}</span>
                      {(detail.files.length > 1 || file.binary) && <small>{file.binary ? '二进制' : '+' + (file.additions ?? 0) + '  −' + (file.deletions ?? 0)}</small>}
                    </div>
                    <div className="detail-file__actions">
                      <button type="button" className="detail-file__action" title={'查看 ' + file.path + ' 的文件历史'} onClick={() => openModal({ type: 'file-history', file: file.path, rev: detail.hash, revLabel: detail.short })}><FileClock size={13} aria-hidden="true" />文件历史</button>
                      <button type="button" className="detail-file__action" title={'查看 ' + file.path + ' 的逐行 Blame'} onClick={() => openModal({ type: 'blame', file: file.path, rev: detail.hash, revLabel: detail.short })}><FileSearch size={13} aria-hidden="true" />Blame</button>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            <DiffView patch={detail.patch} hideFileHeader={detail.files.length === 1} truncated={detail.patchTruncated} compact emptyMessage="这个提交没有文件改动。" />
          </div>
          {index != null && total != null && <footer className="detail-footer"><span>↑ ↓ 切换版本</span><span>当前第 {index} 条 / 共 {total} 条</span></footer>}
        </>
      ) : null}
    </aside>
  );
}
