import { useEffect, useRef, useState } from 'react';
import { CircleAlert, History, RefreshCw, RotateCcw } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { ReflogEntry } from '../types';
import { absoluteTime, relativeTime } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { ModalShell } from '../components/Modal';
import { DiffView } from '../components/DiffView';
import type { CommitDetail } from '../types';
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
  const { repo, historyVersion, openModal, navigate, refresh } = useApp();
  const [entries, setEntries] = useState<ReflogEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true; setLoading(true); setError(null);
    gitApi.reflog(repo.path, 100).then((result) => { if (!alive) return; setEntries(result.entries); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取引用日志失败'); setEntries(null); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, historyVersion, tick]);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ selector: string; text: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    setFailure(null);
    setPending(null);
    return () => request.current?.abort();
  }, [repo.path, historyVersion]);
  async function inspect(entry: ReflogEntry, rollback = false) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(entry.selector);
    setFailure(null);
    try {
      // Reflog targets need not be reachable from any branch or tag.
      const target = await gitApi.commit(repo.path, entry.hash, controller.signal);
      if (controller.signal.aborted) return;
      if (target.hash !== entry.hash) throw new Error('提交标识已变化，请重新读取。');
      if (rollback) openModal({ type: 'rollback', target: { hash: target.hash, short: target.short, subject: target.subject, date: target.date } });
      else setDetail(target);
    } catch (caught) {
      if (!controller.signal.aborted) setFailure({ selector: entry.selector, text: caught instanceof Error ? caught.message : '该提交可能已被 Git 清理。' });
    } finally {
      if (!controller.signal.aborted) setPending(null);
    }
  }
  const list = entries ?? [];
  const rollbackCap = capabilityOf(repo, 'rollback');
  return (
    <div className="page reflog-page">
      <PageHeader
        title="引用日志"
        description={entries ? '最近 ' + list.length + ' 次 HEAD 移动' : '查看提交、切换和回退记录'}
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>}
      />
      <div className="reflog-note"><History size={17} /><span>引用日志会过期，只记录 HEAD 的去向。查找暂存区快照和自动储藏，请到恢复中心。</span>
        <button type="button" className="text-link" onClick={() => navigate('recovery')}>打开恢复中心</button>
      </div>
      {loading && !entries ? (
        <div className="reflog-list reflog-skeleton" role="status" aria-label="正在加载引用日志">{Array.from({ length: 5 }).map((_, index) => <div className="reflog-row" key={index}><span className="reflog-dot" /><div className="reflog-row__main"><span className="skeleton skeleton--title" /><span className="skeleton skeleton--line skeleton--short" /></div></div>)}</div>
      ) : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取引用日志</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : entries && entries.length === 0 ? (
        <div className="state-block"><span className="state-block__icon"><History size={27} /></span><strong>还没有任何引用日志</strong><span>完成第一次提交后，可以在这里查看 HEAD 移动记录。</span></div>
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
                    <div className="reflog-row__meta"><code title={entry.hash}>{entry.short}</code><span>{entry.author}</span><span className="meta-dot">·</span><time title={absoluteTime(entry.date, { seconds: true })}>{relativeTime(entry.date)}</time></div>
                  </div>
                  <div className="reflog-row__actions">
                    {isCurrent && <span className="reflog-current">{index === 0 ? '当前 HEAD' : '与当前版本相同'}</span>}
                    <button type="button" className="btn btn--ghost btn--small" onClick={() => void inspect(entry)} disabled={pending === entry.selector}>{pending === entry.selector ? '读取中…' : '查看提交'}</button>
                    {!isCurrent && <button type="button" className="btn btn--secondary btn--small" onClick={() => void inspect(entry, true)} disabled={pending === entry.selector || !rollbackCap.enabled} title={rollbackCap.reason || '先核对目标与回退方式'}><RotateCcw size={14} />预览回退</button>}
                  </div>
                  {failure?.selector === entry.selector && <div className="inline-warning reflog-error" role="alert">无法读取 {entry.short}，{failure.text}</div>}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      {detail && <ModalShell title={detail.subject || '提交详情'} size="lg" onClose={() => setDetail(null)}
        description={detail.short + ' · ' + detail.author + ' · ' + absoluteTime(detail.date)}>
        {detail.body && <p className="reflog-body">{detail.body}</p>}
        <DiffView patch={detail.patch} truncated={detail.patchTruncated} compact />
      </ModalShell>}
    </div>
  );
}
