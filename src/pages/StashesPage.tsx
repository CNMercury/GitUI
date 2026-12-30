import { useEffect, useState } from 'react';
import { Archive, ChevronDown, ChevronUp, CircleAlert, LoaderCircle, MoreHorizontal, Plus, RefreshCw, Trash2, Undo2 } from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { StashDiff, StashInfo } from '../types';
import { cn, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { DiffView } from '../components/DiffView';
import { Dropdown, type MenuItem } from '../components/Dropdown';
import { PageHeader } from '../components/PageHeader';

// The same object can appear in the reflog at multiple numbered entries.
function stashKey(stash: StashInfo) {
  return stash.ref + ':' + stash.hash;
}

function parseStashMessage(message: string) {
  const match = message.match(/^(?:WIP on|On) ([^:]+): (.*)$/);
  if (match) return { branch: match[1], title: match[2] || message };
  return { branch: '', title: message };
}

export function StashesPage() {
  const { repo, version, refresh, toast, confirm, navigate, openModal } = useApp();
  const [stashes, setStashes] = useState<StashInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [stashDiff, setStashDiff] = useState<StashDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [conflict, setConflict] = useState('');
  const writeCap = capabilityOf(repo, 'write');
  const stashCap = capabilityOf(repo, 'stash');
  useEffect(() => {
    let alive = true; setLoading(true); setError(null);
    gitApi.stashes(repo.path).then((result) => { if (!alive) return; setStashes(result.stashes); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取储藏失败'); setStashes(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, version, tick]);
  useEffect(() => {
    if (stashes && expanded && !stashes.some((stash) => stashKey(stash) === expanded)) setExpanded(null);
  }, [stashes, expanded]);
  useEffect(() => {
    if (!expanded) { setStashDiff(null); setDiffLoading(false); setDiffError(null); return; }
    let alive = true; setDiffLoading(true); setDiffError(null);
    const item = stashes?.find((stash) => stashKey(stash) === expanded);
    if (!item) return;
    setStashDiff(null);
    gitApi.stashDiff(repo.path, item.ref, item.hash).then((result) => { if (!alive) return; setStashDiff(result); setDiffLoading(false); }).catch((caught) => { if (!alive) return; setStashDiff(null); setDiffLoading(false); setDiffError(caught instanceof Error ? caught.message : '读取储藏差异失败'); });
    return () => { alive = false; };
  }, [expanded, repo.path, stashes]);
  async function stashAction(stash: StashInfo, action: 'pop' | 'apply') {
    if (pending || loading || repo.operation || repo.counts.conflicted || !writeCap.enabled) return;
    setConflict('');
    setPending(action + ':' + stash.ref);
    try {
      await gitApi.stashAction(repo.path, stash.ref, action, stash.hash);
      toast(action === 'pop' ? '已恢复储藏并从列表移除' : '已把储藏应用到工作区', 'success');
      if (action === 'pop') setExpanded(null);
      await refresh();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CONFLICT') {
        setConflict('应用储藏 ' + stash.hash.slice(0, 7) + ' 时出现冲突。部分改动已进入工作区，原储藏仍保留。请先处理冲突，避免重复应用。');
      } else toast(caught instanceof Error ? caught.message : '应用储藏失败，请先核对工作区和储藏列表。', 'error');
      await refresh();
    } finally { setPending(null); }
  }
  function drop(stash: StashInfo) {
    confirm({
      title: '删除这条储藏？',
      description: '储藏 ' + stash.ref + ' 中保存的更改会被永久丢弃，无法恢复。',
      details: <p className="confirm-note">需要恢复内容时，请使用“应用并保留”或“应用成功后移除”。</p>,
      tone: 'danger', confirmLabel: '删除储藏',
      action: async () => { await gitApi.stashAction(repo.path, stash.ref, 'drop', stash.hash); toast('已删除储藏 ' + stash.ref, 'info'); if (expanded === stashKey(stash)) setExpanded(null); await refresh(); },
    });
  }
  function menu(stash: StashInfo): MenuItem[] {
    return [
      { label: expanded === stashKey(stash) ? '收起改动对比' : '查看改动对比', description: '检查储藏里的统一差异', icon: Archive, onClick: () => { setExpanded(expanded === stashKey(stash) ? null : stashKey(stash)); } },
      { label: '删除储藏', description: writeCap.enabled ? '永久丢弃保存的改动' : writeCap.reason || '当前不可用', icon: Trash2, danger: true, separatorBefore: true, disabled: loading || Boolean(pending) || !writeCap.enabled, onClick: () => drop(stash) },
    ];
  }
  const list = stashes ?? [];
  return (
    <div className="page stashes-page">
      <PageHeader
        title="储藏"
        description={stashes ? list.length + ' 条储藏 · 应用到当前工作区' : '查看暂时保存的改动'}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          <button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'stash-create' })} disabled={!stashCap.enabled} title={stashCap.reason || '把当前更改收进储藏'}><Plus size={15} />储藏当前更改</button>
        </>}
      />
      {conflict && repo.counts.conflicted > 0 && <div className="inline-warning" role="alert">
        <span>{conflict}</span><button className="text-link" type="button" onClick={() => navigate('changes')}>前往变更页</button>
      </div>}
      {loading && !stashes ? (
        <div className="stashes-skeleton"><span className="skeleton skeleton--stash" /><span className="skeleton skeleton--stash" /></div>
      ) : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取储藏</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : stashes && stashes.length === 0 ? (
        <div className="state-block stashes-empty"><span className="state-block__icon"><Archive size={27} /></span><strong>储藏架是空的</strong><span>当你在两件事之间切换，或想暂时收起未完成的改动时，把工作区收进这里。</span><button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'stash-create' })} disabled={!stashCap.enabled} title={stashCap.reason || '把当前更改收进储藏'}><Plus size={15} />储藏当前更改</button>{repo.counts.changed === 0 ? <small>当前工作区很干净，先去修改一些文件吧。</small> : null}</div>
      ) : stashes ? (
        <div className="stash-list">
          {stashes.map((stash) => {
            const parsed = parseStashMessage(stash.message);
            const isExpanded = expanded === stashKey(stash);
            return (
              <article className={cn('stash-card', isExpanded && 'is-expanded')} key={stashKey(stash)}>
                <div className="stash-card__main">
                  <div className="stash-card__icon"><Archive size={18} /></div>
                  <div className="stash-card__copy">
                    <div className="stash-card__eyebrow"><code>{stash.ref}</code>{parsed.branch ? <span>来自 {parsed.branch}</span> : null}</div>
                    <h3>{parsed.title}</h3>
                    <small>{stash.author} · {relativeTime(stash.date)} · <code>{stash.hash.slice(0, 7)}</code></small>
                  </div>
                  <div className="stash-card__actions">
                    {(['apply', 'pop'] as const).map((action) => (
                      <button key={action} type="button" className={cn('btn btn--small', action === 'apply' ? 'btn--primary' : 'btn--secondary')}
                        onClick={() => void stashAction(stash, action)}
                        disabled={loading || Boolean(pending || repo.operation || repo.counts.conflicted) || !writeCap.enabled}
                        title={writeCap.reason || (action === 'apply' ? '应用后保留原记录' : '仅成功应用后才从列表移除')}>
                        {pending === action + ':' + stash.ref ? <LoaderCircle size={14} className="spin" /> : action === 'apply' && <Undo2 size={14} />}
                        {action === 'apply' ? '应用并保留' : '应用成功后移除'}
                      </button>
                    ))}
                    <button type="button" className="btn btn--ghost btn--small stash-toggle" onClick={() => { setExpanded(isExpanded ? null : stashKey(stash)); }} aria-expanded={isExpanded}>{isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}改动</button>
                    <Dropdown label={'储藏 ' + stash.ref + ' 的更多操作'} className="icon-btn icon-btn--bordered" trigger={<MoreHorizontal size={18} />} items={menu(stash)} />
                  </div>
                </div>
                {isExpanded ? (
                  <div className="stash-card__diff">
                    {diffLoading ? <div className="diff-loading"><LoaderCircle size={20} className="spin" /><span>正在读取储藏差异…</span></div> : diffError ? <div className="form-error" role="alert"><CircleAlert size={16} /><div className="form-error__copy"><strong>{diffError}</strong></div></div> : stashDiff?.ref === stash.ref ? <DiffView patch={stashDiff.patch} truncated={stashDiff.truncated} compact emptyMessage="这条储藏没有文件差异。" /> : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
