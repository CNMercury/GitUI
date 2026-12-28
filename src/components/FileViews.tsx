import { useEffect, useRef, useState } from 'react';
import {
  ChevronRight, CircleAlert, FileClock, FileSearch, GitCommitHorizontal, LoaderCircle, RefreshCw,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { BlameResponse, FileHistoryResponse } from '../types';
import { absoluteTime, cn, relativeTime } from '../lib/format';
import { Avatar } from './Avatar';
import { ModalShell } from './Modal';

function errorMessage(caught: unknown, fallback: string) {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

export function FileHistoryModal({
  file, rev, revLabel, all, onClose,
}: { file: string; rev?: string; revLabel?: string; all?: boolean; onClose: () => void }) {
  const { repo, viewCommit, closeModal, toast } = useApp();
  const generationRef = useRef(0);
  const moreAbortRef = useRef<AbortController | null>(null);
  const nextSkipRef = useRef(0);
  const [scopeAll, setScopeAll] = useState<boolean>(Boolean(all ?? !rev));
  const [data, setData] = useState<FileHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const generation = ++generationRef.current;
    moreAbortRef.current?.abort();
    moreAbortRef.current = null;
    nextSkipRef.current = 0;
    setLoading(true); setError(null); setData(null); setLoadingMore(false);
    gitApi.fileHistory(repo.path, file, { rev: scopeAll ? undefined : rev, all: scopeAll, limit: 50, signal: controller.signal }).then((result) => {
      if (generation !== generationRef.current || controller.signal.aborted) return;
      nextSkipRef.current = result.skip + result.commits.length;
      setData(result); setLoading(false);
    }).catch((caught) => {
      if (generation !== generationRef.current || controller.signal.aborted) return;
      setError(errorMessage(caught, '读取文件历史失败')); setLoading(false);
    });
    return () => { generationRef.current += 1; controller.abort(); };
  }, [repo.path, file, rev, scopeAll, tick]);
  async function loadMore() {
    if (!data || loadingMore || moreAbortRef.current) return;
    const generation = generationRef.current;
    const controller = new AbortController();
    moreAbortRef.current = controller;
    setLoadingMore(true);
    try {
      const next = await gitApi.fileHistory(repo.path, file, { rev: scopeAll ? undefined : rev, all: scopeAll, limit: 50, skip: nextSkipRef.current, signal: controller.signal });
      if (generation !== generationRef.current || controller.signal.aborted) return;
      nextSkipRef.current = next.skip + next.commits.length;
      setData((previous) => {
        if (!previous || generation !== generationRef.current) return previous;
        const known = new Set(previous.commits.map((commit) => commit.hash));
        return { ...next, commits: [...previous.commits, ...next.commits.filter((commit) => !known.has(commit.hash))] };
      });
    } catch (caught) {
      if (generation === generationRef.current && !controller.signal.aborted) toast(errorMessage(caught, '加载更早的文件历史失败'), 'error');
    } finally {
      if (moreAbortRef.current === controller) {
        moreAbortRef.current = null;
        if (generation === generationRef.current) setLoadingMore(false);
      }
    }
  }
  function locate(hash: string) { closeModal(); viewCommit(hash); }
  const scopeLabel = scopeAll ? '全部引用' : (revLabel || '所选提交') + ' 及之前';
  return (
    <ModalShell
      title="文件历史"
      description={<span className="fileview-desc"><code>{file}</code><span>沿提交演进取向，查看这个文件的每一次修改。</span></span>}
      icon={<FileClock size={19} />}
      size="lg"
      onClose={onClose}
    >
      <div className="fileview">
        {rev ? (
          <div className="fileview-scope" role="group" aria-label="文件历史范围">
            <button type="button" className={cn('scope-chip', !scopeAll && 'is-active')} aria-pressed={!scopeAll} onClick={() => setScopeAll(false)}>从 {revLabel || '所选提交'} 出发</button>
            <button type="button" className={cn('scope-chip', scopeAll && 'is-active')} aria-pressed={scopeAll} onClick={() => setScopeAll(true)}>全部引用</button>
            <span className="fileview-follow">自动跟随重命名</span>
          </div>
        ) : null}
        {loading ? (
          <div className="fileview-state" role="status"><LoaderCircle size={22} className="spin" aria-hidden="true" /><strong>正在读取文件历史…</strong><span>正在遍历 {scopeLabel}。</span></div>
        ) : error ? (
          <div className="fileview-state fileview-state--error" role="alert"><CircleAlert size={22} aria-hidden="true" /><strong>无法读取文件历史</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}><RefreshCw size={13} />重试</button></div>
        ) : !data || data.commits.length === 0 ? (
          <div className="fileview-state fileview-state--empty"><FileClock size={22} aria-hidden="true" /><strong>没有文件历史</strong><span>这个文件在{scopeLabel}中没有提交记录，或它还没有被任何提交纳入版本管理。</span></div>
        ) : (
          <>
            <div className="fileview-summary">在{scopeLabel}中找到 <strong>{data.total}</strong> 个提交{data.follow ? ' · 已开启重命名跟随' : ''}</div>
            <ol className="file-history-list">
              {data.commits.map((commit) => (
                <li key={commit.hash}>
                  <button type="button" className="file-history-row" data-commit={commit.hash} onClick={() => locate(commit.hash)} title={'查看提交 ' + commit.short + '：' + commit.subject}>
                    <span className="file-history-row__icon"><GitCommitHorizontal size={15} /></span>
                    <span className="file-history-row__copy"><strong>{commit.subject}</strong><small>{commit.author} · {relativeTime(commit.date)} · <code>{commit.short}</code></small></span>
                    <ChevronRight size={15} className="file-history-row__chevron" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ol>
            {data.hasMore ? (
              <div className="fileview-more"><button type="button" className="btn btn--ghost btn--small" onClick={() => { void loadMore(); }} disabled={loadingMore}>{loadingMore ? <LoaderCircle size={14} className="spin" /> : null}{loadingMore ? '加载中…' : '加载更早的历史'}</button></div>
            ) : null}
          </>
        )}
      </div>
    </ModalShell>
  );
}

export function BlameModal({
  file, rev, revLabel, onClose,
}: { file: string; rev?: string; revLabel?: string; onClose: () => void }) {
  const { repo, viewCommit, closeModal } = useApp();
  const [data, setData] = useState<BlameResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null); setData(null);
    gitApi.blame(repo.path, file, rev).then((result) => {
      if (!alive) return;
      setData(result); setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setError(errorMessage(caught, '读取 Blame 失败')); setLoading(false);
    });
    return () => { alive = false; };
  }, [repo.path, file, rev, tick]);
  function locate(hash: string) { closeModal(); viewCommit(hash); }
  const description = <span className="fileview-desc"><code>{file}</code><span>{revLabel ? '查看 ' + revLabel + ' 版本中每一行最后的修改来源。' : '查看每一行最后的修改来源。'}</span></span>;
  return (
    <ModalShell title="逐行 Blame" description={description} icon={<FileSearch size={19} />} size="xl" onClose={onClose}>
      <div className="fileview blame-view">
        {loading ? (
          <div className="fileview-state" role="status"><LoaderCircle size={22} className="spin" aria-hidden="true" /><strong>正在计算逐行 Blame…</strong><span>正在把每一行追溯到对应的提交与作者。</span></div>
        ) : error ? (
          <div className="fileview-state fileview-state--error" role="alert"><CircleAlert size={22} aria-hidden="true" /><strong>无法查看这个文件的 Blame</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}><RefreshCw size={13} />重试</button></div>
        ) : !data || data.lineCount === 0 ? (
          <div className="fileview-state fileview-state--empty"><FileSearch size={22} aria-hidden="true" /><strong>这个文件是空的</strong><span>当前版本没有任何一行内容可以追溯。</span></div>
        ) : (
          <>
            <div className="blame-summary">
              <span><strong>{data.lineCount}</strong> 行</span>
              <span>来自 <strong>{data.contributors.length}</strong> 个提交</span>
              {revLabel ? <span>版本 <code>{revLabel}</code></span> : <span>版本 <code>{data.short}</code></span>}
              {data.truncated ? <span className="blame-truncated">仅显示前 {data.lines.length} 行</span> : null}
            </div>
            {data.contributors.length > 0 ? (
              <div className="blame-contributors" aria-label="参与此文件的提交">
                {data.contributors.slice(0, 8).map((entry) => (
                  <button type="button" key={entry.hash} className="blame-contributor" onClick={() => locate(entry.hash)} title={entry.summary + ' · ' + entry.lines + ' 行 · ' + absoluteTime(entry.date)}>
                    <Avatar name={entry.author} size={18} />
                    <span>{entry.author}</span><small>{entry.lines} 行 · {entry.short}</small>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="blame-scroll" tabIndex={0} role="group" aria-label="Blame 行列表">
              <ol className="blame-lines">
                {data.lines.map((line) => (
                  <li key={line.line} className="blame-line" data-commit={line.commit}>
                    <span className="blame-line__no" aria-hidden="true">{line.line}</span>
                    <code className="blame-line__code">{line.content || ' '}</code>
                    <button type="button" className="blame-line__commit" onClick={() => locate(line.commit)} title={'查看提交 ' + line.short + '：' + line.summary + ' · ' + absoluteTime(line.date)}>
                      <span className="blame-line__author">{line.author || '未知作者'}</span>
                      <small>{line.short} · {relativeTime(line.date)}</small>
                    </button>
                  </li>
                ))}
              </ol>
            </div>
          </>
        )}
      </div>
    </ModalShell>
  );
}
