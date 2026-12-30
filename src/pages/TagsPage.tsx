import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, GitBranch, MoreHorizontal, Plus, RefreshCw, Tag, Trash2 } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { TagInfo } from '../types';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { Dropdown, type MenuItem } from '../components/Dropdown';
import { PageHeader } from '../components/PageHeader';

export function TagsPage() {
  const { repo, historyVersion, refresh, toast, confirm, openModal, viewCommit } = useApp();
  const [tags, setTags] = useState<TagInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true; setLoading(true); setError(null);
    gitApi.tags(repo.path).then((result) => { if (!alive) return; setTags(result.tags); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取标签失败'); setTags(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, historyVersion, tick]);
  const grid = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  function visit(tag: TagInfo) {
    const target = Array.from(grid.current?.querySelectorAll<HTMLElement>('[data-tag]') ?? [])
      .find((item) => item.dataset.tag === tag.name);
    if (target) {
      window.history.replaceState({ ...window.history.state, gitrailRepo: repo.path,
        tagAnchor: { name: tag.name, top: target.getBoundingClientRect().top } }, '');
    }
    viewCommit(tag.hash);
  }
  useLayoutEffect(() => {
    if (restored.current || !tags) return;
    restored.current = true;
    const entry = window.history.state;
    if (entry?.gitrailRepo !== repo.path || !entry.tagAnchor) return;
    const target = Array.from(grid.current?.querySelectorAll<HTMLElement>('[data-tag]') ?? [])
      .find((item) => item.dataset.tag === entry.tagAnchor.name);
    if (target) {
      window.scrollBy(0, target.getBoundingClientRect().top - entry.tagAnchor.top);
      target.focus({ preventScroll: true });
    }
  }, [tags, repo.path]);
  const annotated = (tags ?? []).filter((tag) => tag.annotated).length;
  const createTagCap = capabilityOf(repo, 'createTag');
  const deleteTagCap = capabilityOf(repo, 'deleteTag');
  const createBranchCap = capabilityOf(repo, 'createBranch');
  function remove(tag: TagInfo) {
    confirm({
      title: '删除标签 ' + tag.name + '？',
      description: '只会删除这枚标签引用，对应的提交以及它的历史都不会受到影响。',
      details: <div className="confirm-tag-summary"><span><Tag size={14} />{tag.name}</span><code>{tag.hash.slice(0, 7)}</code><small>{tag.targetSubject}</small></div>,
      tone: 'danger', confirmLabel: '删除标签',
      action: async () => { await gitApi.deleteTag(repo.path, tag.name); toast('已删除标签 ' + tag.name, 'info'); await refresh(); },
    });
  }
  function menu(tag: TagInfo): MenuItem[] {
    return [
      { label: '查看指向的提交', description: tag.hash.slice(0, 7) + ' · ' + tag.targetSubject, icon: Tag, onClick: () => visit(tag) },
      { label: '从此标签新建分支', description: createBranchCap.enabled ? '以这个版本为起点' : createBranchCap.reason || '当前不可用', icon: GitBranch, disabled: !createBranchCap.enabled, onClick: () => openModal({ type: 'branch-create', startPoint: tag.hash, startLabel: '标签 ' + tag.name + ' · ' + tag.hash.slice(0, 7) }) },
      { label: '删除标签', description: deleteTagCap.enabled ? '仅删除引用，不影响提交' : deleteTagCap.reason || '当前不可用', icon: Trash2, danger: true, separatorBefore: true, disabled: !deleteTagCap.enabled, onClick: () => remove(tag) },
    ];
  }
  return (
    <div className="page tags-page">
      <PageHeader
        title="标签"
        description={tags ? tags.length + ' 个标签 · ' + annotated + ' 个附注标签 · ' + (tags.length - annotated) + ' 个轻量标签' : '查看版本标记和对应的提交'}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          <button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'tag-create', target: repo.head?.hash || 'HEAD', targetLabel: repo.head?.short || 'HEAD' })} disabled={repo.empty || !createTagCap.enabled} title={repo.empty ? '完成首次提交后才能创建标签' : createTagCap.reason || '新建标签'}><Plus size={15} />新建标签</button>
        </>}
      />
      {loading && !tags ? (
        <div className="tags-skeleton"><span className="skeleton skeleton--tag" /><span className="skeleton skeleton--tag" /><span className="skeleton skeleton--tag" /></div>
      ) : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取标签</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : tags && tags.length === 0 ? (
        <div className="state-block tags-empty"><span className="state-block__icon"><Tag size={27} /></span><strong>还没有标签</strong><span>当某个版本值得记住时，为它钉下一枚书签。附注标签还能写下版本说明。</span><button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'tag-create', target: repo.head?.hash || 'HEAD', targetLabel: repo.head?.short || 'HEAD' })} disabled={repo.empty || !createTagCap.enabled} title={repo.empty ? '完成首次提交后才能创建标签' : createTagCap.reason || '创建标签'}><Plus size={15} />创建第一枚标签</button></div>
      ) : tags ? (
        <div className="tag-grid" ref={grid}>
          {tags.map((tag) => (
            <article className={cn('tag-card', tag.annotated ? 'tag-card--annotated' : 'tag-card--lightweight')} key={tag.name}>
              <header className="tag-card__head">
                <span className="tag-card__icon"><Tag size={18} /></span>
                <div className="tag-card__title"><h3>{tag.name}</h3><span className={cn('chip', tag.annotated ? 'chip--annotated' : 'chip--plain')}>{tag.annotated ? '附注标签' : '轻量标签'}</span></div>
                <Dropdown label={'标签 ' + tag.name + ' 的更多操作'} className="icon-btn icon-btn--bordered" trigger={<MoreHorizontal size={18} />} items={menu(tag)} />
              </header>
              {tag.annotated && tag.message ? <p className="tag-card__message">{tag.message}</p> : null}
              <button type="button" className="tag-target" data-tag={tag.name} onClick={() => visit(tag)} title="在时间线中查看这个提交">
                <span className="tag-target__label">指向提交</span>
                <strong>{tag.targetSubject || '（没有提交说明）'}</strong>
                <small><code>{tag.hash.slice(0, 7)}</code> · {tag.targetAuthor || tag.tagger || '未知作者'} · {relativeTime(tag.targetDate || tag.date)}</small>
              </button>
              <footer className="tag-card__foot">
                <span title={absoluteTime(tag.date)}>{tag.annotated ? '标记时间' : '提交时间'} · {absoluteTime(tag.date)}</span>
                <span>{tag.annotated ? tag.tagger : '轻量标签无独立时间'}</span>
              </footer>
            </article>
          ))}
        </div>
      ) : null}
    </div>
  );
}
