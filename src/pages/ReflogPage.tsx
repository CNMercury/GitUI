import { useEffect, useState } from 'react';
import { CircleAlert, History, RefreshCw, RotateCcw } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { ReflogEntry } from '../types';
import { absoluteTime, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { PageHeader } from '../components/PageHeader';

const KIND_LABEL: Record<string, string> = {
  commit: '提交', checkout: '切换', reset: '重置', merge: '合并', rebase: '变基', 'cherry-pick': '拣选', revert: '还原', clone: '克隆', pull: '拉取', 'commit (initial)': '首次提交', 'commit (amend)': '修补提交', 'commit (merge)': '合并提交', 'branch: Created from': '创建分支', 'rebase (finish)': '完成变基', 'rebase (start)': '开始变基', 'rebase (abort)': '中止变基', 'reset: moving to': '重置', 'update by push': '推送', 'finish': '完成',
};

function parseMessage(message: string) {
  const match = message.match(/^([a-z][a-z -]*?):\s*(.*)$/i);
  if (!match) return { kind: 'update', text: message };
  return { kind: match[1], text: match[2] || message };
}

export function ReflogPage() {
  const { repo, version, toast, openModal, viewCommit, refresh } = useApp();
  const [entries, setEntries] = useState<ReflogEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true; setLoading(true); setError(null);
    gitApi.reflog(repo.path, 100).then((result) => { if (!alive) return; setEntries(result.entries); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取引用日志失败'); setEntries(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, version, tick]);
  const list = entries ?? [];
  const rollbackCap = capabilityOf(repo, 'rollback');
  return (
    <div className="page reflog-page">
      <PageHeader
        eyebrow="REFLOG / 时光倒带"
        title="引用日志"
        description={entries ? 'HEAD 最近的 ' + list.length + ' 次移动。误操作后，历史往往还在这里等你。' : 'HEAD 的每一次移动都会留下记录。误操作后，往往还能从这里找回历史。'}
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => { setTick((value) => value + 1); void refresh(); }} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>}
      />
      <div className="reflog-note"><History size={17} /><span><strong>什么是引用日志？</strong> Git 会在每次提交、切换、重置时把 HEAD 的去向写进这里（默认保留 90 天）。点击“回到此状态”就像一次回退：会先安全备份当前 HEAD，并且可以在页面顶部一键撤销。</span></div>
      {loading && !entries ? (
        <div className="reflog-list reflog-skeleton" aria-label="正在加载引用日志">{Array.from({ length: 5 }).map((_, index) => <div className="reflog-row" key={index}><span className="reflog-dot" /><div className="reflog-row__main"><span className="skeleton skeleton--title" /><span className="skeleton skeleton--line skeleton--short" /></div></div>)}</div>
      ) : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取引用日志</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : entries && entries.length === 0 ? (
        <div className="state-block"><span className="state-block__icon"><History size={27} /></span><strong>还没有任何引用日志</strong><span>完成第一次提交后，每次历史移动都会被记录在这里。</span></div>
      ) : entries ? (
        <div className="paper-panel reflog-panel">
          <div className="reflog-list">
            {list.map((entry, index) => {
              const parsed = parseMessage(entry.message);
              const kind = (KIND_LABEL[parsed.kind] || parsed.kind || '更新').replace('commit', '提交');
              const isCurrent = entry.hash === repo.head?.hash;
              return (
                <div className="reflog-row" key={entry.selector + '-' + index}>
                  <span className="reflog-rail" aria-hidden="true"><span className="reflog-dot" /><span className="reflog-line" /></span>
                  <div className="reflog-row__main">
                    <div className="reflog-row__head"><code className="reflog-selector">{entry.selector}</code><span className="reflog-kind">{kind}</span><strong>{parsed.text}</strong></div>
                    <div className="reflog-row__meta"><button type="button" className="short-hash" onClick={() => viewCommit(entry.hash)} title="在时间线中查看这个提交">{entry.short}</button><span>{entry.author}</span><span className="meta-dot">·</span><time title={absoluteTime(entry.date, { seconds: true })}>{relativeTime(entry.date)}</time></div>
                  </div>
                  <div className="reflog-row__actions">{isCurrent ? <span className="reflog-current">当前 HEAD</span> : <button type="button" className="btn btn--secondary btn--small" onClick={() => openModal({ type: 'rollback', target: { hash: entry.hash, short: entry.short, subject: parsed.text, date: entry.date } })} disabled={!rollbackCap.enabled} title={rollbackCap.reason || '把这个状态设为当前版本'}><RotateCcw size={14} />回到此状态</button>}</div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
