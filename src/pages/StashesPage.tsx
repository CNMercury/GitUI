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
  const [diffTick, setDiffTick] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const writeCap = capabilityOf(repo, 'write');
  const stashCap = capabilityOf(repo, 'stash');
  useEffect(() => {
    let alive = true; setLoading(true); setError(null);
    gitApi.stashes(repo.path).then((result) => { if (!alive) return; setStashes(result.stashes); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取储藏失败'); setStashes(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, version, tick]);
  useEffect(() => {
    if (stashes && expanded && !stashes.some((stash) => stash.ref === expanded)) setExpanded(null);
  }, [stashes, expanded]);
  useEffect(() => {
    if (!expanded) { setStashDiff(null); setDiffLoading(false); setDiffError(null); return; }
    let alive = true; setDiffLoading(true); setDiffError(null);
    gitApi.stashDiff(repo.path, expanded).then((result) => { if (!alive) return; setStashDiff(result); setDiffLoading(false); }).catch((caught) => { if (!alive) return; setStashDiff(null); setDiffLoading(false); setDiffError(caught instanceof Error ? caught.message : '读取储藏差异失败'); });
    return () => { alive = false; };
  }, [expanded, repo.path, version, diffTick]);
  async function stashAction(stash: StashInfo, action: 'pop' | 'apply') {
    setPending(action + ':' + stash.ref);
    try {
      await gitApi.stashAction(repo.path, stash.ref, action);
      toast(action === 'pop' ? '已恢复储藏并从列表移除' : '已把储藏应用到工作区', 'success');
      if (action === 'pop') setExpanded(null);
      await refresh();
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : '应用储藏失败', 'error');
      await refresh();
      if (caught instanceof ApiError && caught.code === 'CONFLICT') navigate('changes');
    } finally { setPending(null); }
  }
  function drop(stash: StashInfo) {
    confirm({
      title: '删除这条储藏？',
      description: '储藏 ' + stash.ref + ' 中保存的更改会被永久丢弃，无法恢复。',
      details: <p className="confirm-note">如果只是想恢复改动，请使用“应用”或“恢复并移除”。</p>,
      tone: 'danger', confirmLabel: '删除储藏',
      action: async () => { await gitApi.stashAction(repo.path, stash.ref, 'drop'); toast('已删除储藏 ' + stash.ref, 'info'); if (expanded === stash.ref) setExpanded(null); await refresh(); },
    });
  }
  function menu(stash: StashInfo): MenuItem[] {
    return [
      { label: expanded === stash.ref ? '收起改动对比' : '查看改动对比', description: '检查储藏里的统一差异', icon: Archive, onClick: () => { setExpanded(expanded === stash.ref ? null : stash.ref); setDiffTick((value) => value + 1); } },
      { label: '仅应用（保留储藏）', description: !writeCap.enabled ? writeCap.reason || '当前不可用' : '应用后这条记录仍然留在列表中', icon: Undo2, disabled: pending !== null || Boolean(repo.operation) || !writeCap.enabled, onClick: () => { void stashAction(stash, 'apply'); } },
      { label: '删除储藏', description: writeCap.enabled ? '永久丢弃保存的改动' : writeCap.reason || '当前不可用', icon: Trash2, danger: true, separatorBefore: true, disabled: !writeCap.enabled, onClick: () => drop(stash) },
    ];
  }
  const list = stashes ?? [];
  return (
    <div className="page stashes-page">
      <PageHeader
        eyebrow="STASHES / 暂停一下"
        title="储藏"
        description={stashes ? '共 ' + list.length + ' 条储藏。把尚未完成的改动暂存到一旁，换一条思路再回来。' : '把尚未完成的改动暂存到一旁，换一条思路再回来。'}
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => { setTick((value) => value + 1); void refresh(); }} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          <button type="button" className="btn btn--primary btn--small" onClick={() => openModal({ type: 'stash-create' })} disabled={!stashCap.enabled} title={stashCap.reason || '把当前更改收进储藏'}><Plus size={15} />储藏当前更改</button>
        </>}
      />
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
            const isExpanded = expanded === stash.ref;
            return (
              <article className={cn('stash-card', isExpanded && 'is-expanded')} key={stash.ref}>
                <div className="stash-card__main">
                  <div className="stash-card__icon"><Archive size={18} /></div>
                  <div className="stash-card__copy">
                    <div className="stash-card__eyebrow"><code>{stash.ref}</code>{parsed.branch ? <span>来自 {parsed.branch}</span> : null}</div>
                    <h3>{parsed.title}</h3>
                    <small>{stash.author} · {relativeTime(stash.date)} · <code>{stash.hash.slice(0, 7)}</code></small>
                  </div>
                  <div className="stash-card__actions">
                    <button type="button" className="btn btn--primary btn--small" onClick={() => { void stashAction(stash, 'pop'); }} disabled={pending !== null || Boolean(repo.operation) || !writeCap.enabled} title={writeCap.reason || '恢复更改并从储藏列表移除'}>{pending === 'pop:' + stash.ref ? <LoaderCircle size={14} className="spin" /> : <Undo2 size={14} />}恢复并移除</button>
                    <button type="button" className="btn btn--secondary btn--small" onClick={() => { void stashAction(stash, 'apply'); }} disabled={pending !== null || Boolean(repo.operation) || !writeCap.enabled} title={writeCap.reason || '应用后保留这条储藏'}>{pending === 'apply:' + stash.ref ? <LoaderCircle size={14} className="spin" /> : null}应用</button>
                    <button type="button" className="btn btn--ghost btn--small stash-toggle" onClick={() => { setExpanded(isExpanded ? null : stash.ref); setDiffTick((value) => value + 1); }} aria-expanded={isExpanded}>{isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}改动</button>
                    <Dropdown label={'储藏 ' + stash.ref + ' 的更多操作'} className="icon-btn icon-btn--bordered" trigger={<MoreHorizontal size={18} />} items={menu(stash)} />
                  </div>
                </div>
                {isExpanded ? (
                  <div className="stash-card__diff">
                    {diffLoading ? <div className="diff-loading"><LoaderCircle size={20} className="spin" /><span>正在读取储藏差异…</span></div> : diffError ? <div className="form-error" role="alert"><CircleAlert size={16} /><div className="form-error__copy"><strong>{diffError}</strong></div></div> : stashDiff ? <DiffView patch={stashDiff.patch} truncated={stashDiff.truncated} compact emptyMessage="这条储藏没有文件差异。" /> : null}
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
