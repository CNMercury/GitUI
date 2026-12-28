import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle, ArrowRight, Binary, Check, CheckCircle2, CircleAlert, FileText, GitBranch, History,
  LoaderCircle, RotateCcw, ShieldCheck, SkipForward, X,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { Commit } from '../types';
import { bisectApi, type BisectCommit, type BisectState, type BisectVerdict } from '../lib/bisectApi';
import { originalPointLabel } from './BisectBanner';
import { cn, relativeTime } from '../lib/format';
import { ModalShell } from './Modal';

function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error('操作失败，请稍后重试。');
}

function shortHash(value?: string | null) {
  return value ? value.slice(0, 7) : '—';
}

function ErrorNotice({ error, children }: { error: Error | null; children?: ReactNode }) {
  if (!error) return null;
  return (
    <div className="form-error" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <div className="form-error__copy">
        <strong>{error.message}</strong>
        {children}
      </div>
    </div>
  );
}

function CommitPreview({ commit, empty }: { commit: BisectCommit | Commit | null; empty: string }) {
  if (!commit) return <div className="bisect-commit-preview is-empty" data-empty="true"><span>{empty}</span></div>;
  return (
    <div className="bisect-commit-preview" data-empty="false">
      <div className="bisect-commit-preview__hash"><code>{commit.short}</code></div>
      <div className="bisect-commit-preview__copy">
        <strong>{commit.subject || '（无提交说明）'}</strong>
        <small>{commit.author || '未知作者'}{commit.date ? ' · ' + relativeTime(commit.date) : ''}</small>
        <code className="bisect-commit-preview__full" title={commit.hash}>{commit.hash}</code>
      </div>
    </div>
  );
}

export function BisectModal({ onClose }: { onClose: () => void }) {
  const { repo, version, refresh, toast, navigate, viewCommit } = useApp();
  const [state, setState] = useState<BisectState | null>(null);
  const stateRef = useRef<BisectState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [history, setHistory] = useState<Commit[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<Error | null>(null);
  const [badHash, setBadHash] = useState('');
  const [goodHash, setGoodHash] = useState('');
  const [logOpen, setLogOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [newRun, setNewRun] = useState(false);
  const historyLoadedRef = useRef(false);
  const seqRef = useRef(0);

  function applyState(next: BisectState) {
    stateRef.current = next;
    setState(next);
  }

  useEffect(() => {
    let alive = true;
    const seq = ++seqRef.current;
    if (!stateRef.current) setLoading(true);
    bisectApi.state(repo.path)
      .then((next) => {
        if (!alive || seq !== seqRef.current) return;
        if (!busyRef.current) applyState(next);
        setLoadError(null);
      })
      .catch((caught) => {
        if (!alive || seq !== seqRef.current) return;
        if (!stateRef.current) setLoadError(asError(caught));
      })
      .finally(() => {
        if (alive && seq === seqRef.current) setLoading(false);
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.path, version, reloadTick]);

  useEffect(() => {
    if (historyLoadedRef.current) return;
    historyLoadedRef.current = true;
    void loadHistory(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadHistory(skip: number) {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const result = await gitApi.history(repo.path, { limit: 100, skip, scope: 'all' });
      setHistory((previous) => {
        if (skip === 0) return result.commits;
        const known = new Set(previous.map((commit) => commit.hash));
        return [...previous, ...result.commits.filter((commit) => !known.has(commit.hash))];
      });
      setHistoryTotal(result.total);
      setHistoryHasMore(result.hasMore);
    } catch (caught) {
      setHistoryError(asError(caught));
    } finally {
      setHistoryLoading(false);
    }
  }

  const commitByHash = useMemo(() => new Map(history.map((commit) => [commit.hash, commit] as const)), [history]);
  const selectedBad = badHash ? commitByHash.get(badHash) || null : null;
  const selectedGood = goodHash ? commitByHash.get(goodHash) || null : null;

  async function runAction(kind: string, action: () => Promise<{ state: BisectState }>, onSuccess?: (next: BisectState) => void) {
    if (busyRef.current) return;
    busyRef.current = kind;
    setBusy(kind);
    setError(null);
    try {
      const result = await action();
      applyState(result.state);
      onSuccess?.(result.state);
    } catch (caught) {
      setError(asError(caught));
      try {
        const latest = await bisectApi.state(repo.path);
        applyState(latest);
      } catch { /* keep the current view; the next refresh will retry */ }
    } finally {
      busyRef.current = null;
      setBusy(null);
      await refresh();
    }
  }

  function handleStart() {
    if (!badHash || !goodHash) {
      setError(new Error('请明确选择 bad 和 good 两个提交版本。'));
      return;
    }
    if (badHash === goodHash) {
      setError(new Error('好提交和坏提交不能是同一个版本，请重新选择。'));
      return;
    }
    void runAction('start', () => bisectApi.start(repo.path, { bad: badHash, good: goodHash }), (next) => {
      setNewRun(false);
      setConfirmReset(false);
      setLogOpen(false);
      if (next.phase === 'completed') {
        toast(next.result?.ambiguous ? '二分查找结束，但无法唯一确定首个坏提交' : '二分查找完成，首个坏提交 ' + shortHash(next.result?.firstBad?.hash), next.result?.ambiguous ? 'info' : 'success');
      } else {
        toast('二分查找已开始，当前待测版本 ' + shortHash(next.current?.hash), 'success');
      }
    });
  }

  function handleMark(verdict: BisectVerdict) {
    const current = stateRef.current?.current;
    if (!current) return;
    const label = verdict === 'good' ? 'good' : verdict === 'bad' ? 'bad' : 'skip';
    void runAction(verdict, () => bisectApi.mark(repo.path, verdict, current.hash), (next) => {
      if (next.phase === 'completed') {
        if (next.result?.ambiguous) toast('二分查找结束，但剩余提交均被跳过，无法唯一确定首个坏提交', 'info');
        else toast('二分查找完成，首个坏提交 ' + shortHash(next.result?.firstBad?.hash), 'success');
        setLogOpen(false);
      } else {
        toast('已将 ' + current.short + ' 标记为 ' + label, 'info');
      }
    });
  }

  function handleReset() {
    const current = stateRef.current;
    const point = current ? originalPointLabel(current) : '原起点';
    void runAction('reset', () => bisectApi.reset(repo.path), (next) => {
      setConfirmReset(false);
      if (next.result) toast('已结束二分查找并恢复 ' + point, 'success');
      else toast('已结束二分查找并恢复 ' + point, 'info');
    });
  }

  function handleDismiss() {
    void runAction('dismiss', () => bisectApi.dismiss(repo.path), () => {
      setNewRun(false);
      setLogOpen(false);
      setConfirmReset(false);
      toast('已清除二分结果记录', 'info');
    });
  }

  function renderLogSection(log: string, label: string) {
    return (
      <div className="bisect-log-block">
        <button
          type="button"
          className="btn btn--ghost btn--small bisect-log-toggle"
          aria-expanded={logOpen}
          aria-controls="bisect-log-panel"
          onClick={() => setLogOpen((value) => !value)}
        >
          <FileText size={14} aria-hidden="true" />{logOpen ? '收起二分日志' : label}
        </button>
        {logOpen ? <pre id="bisect-log-panel" className="bisect-log" tabIndex={0} aria-label="Git bisect 日志">{log || '（暂无日志）'}</pre> : null}
      </div>
    );
  }

  const showCompletion = Boolean(state && state.phase === 'completed' && state.result && !newRun);
  const showRunning = Boolean(state && state.active && !showCompletion);
  const showStart = Boolean(state && !showCompletion && !showRunning);
  const title = showCompletion ? '二分查找结果' : showRunning ? '二分查找进行中' : '二分查找向导';
  const description = showCompletion
    ? '查看首个坏提交与完整日志，并把仓库安全恢复到原分支。'
    : showRunning
      ? '在当前检出的版本上验证问题，然后明确标记 good、bad 或 skip。'
      : '从已知好版本和坏版本开始，用二分法逐步定位首个坏提交。';

  function renderStart() {
    if (!state) return null;
    const otherOperation = repo.operation && repo.operation.type !== 'bisect' ? repo.operation : null;
    const dirty = !state.workspace.clean;
    const blocked = Boolean(otherOperation) || dirty || repo.empty;
    const blockedReason = repo.empty
      ? '仓库还没有提交，无法开始二分查找。'
      : otherOperation
        ? '当前有未完成的' + String(otherOperation.label || '操作').replace('进行中', '') + '，请先继续或中止它。'
        : dirty
          ? '开始前需要干净的工作区。'
          : null;
    return (
      <div className="bisect-start">
        {state.restored && !state.result ? (
          <div className="modal-info"><ShieldCheck size={16} aria-hidden="true" /><span>上次二分已结束，已恢复 {originalPointLabel(state)}。</span></div>
        ) : null}
        {otherOperation || repo.empty ? (
          <div className="inline-warning"><AlertTriangle size={16} aria-hidden="true" /><span>{blockedReason}</span></div>
        ) : null}
        {dirty ? (
          <div className="inline-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>工作区有 {state.workspace.counts.changed} 项未提交更改{state.workspace.counts.conflicted > 0 ? '（含 ' + state.workspace.counts.conflicted + ' 个未解决冲突）' : ''}。开始二分查找前需要干净的工作区，请先提交、储藏或丢弃这些更改。</span>
            <button type="button" className="text-link bisect-warning-link" onClick={() => { onClose(); navigate('changes'); }}>前往变更页 <ArrowRight size={13} /></button>
          </div>
        ) : null}
        {!blocked ? (
          <div className="modal-info">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>开始前会保存当前 HEAD <code>{shortHash(repo.head?.hash)}</code> {repo.branch ? '与分支 ' + repo.branch : '（分离 HEAD）'}，并要求工作区干净。完成后可一键结束并恢复原分支。</span>
          </div>
        ) : null}
        <div className="bisect-commit-picks">
          <div className="field bisect-pick">
            <label htmlFor="bisect-bad-select">坏提交（bad）<span>最后一个已知有问题的版本</span></label>
            <select id="bisect-bad-select" value={badHash} onChange={(event) => { setBadHash(event.target.value); setError(null); }} disabled={Boolean(busy) || blocked} aria-describedby="bisect-bad-preview">
              <option value="">{historyLoading && history.length === 0 ? '正在加载提交…' : '请选择 bad 提交…'}</option>
              {history.map((commit) => <option key={commit.hash} value={commit.hash}>{commit.short} · {commit.subject}</option>)}
            </select>
            <div id="bisect-bad-preview"><CommitPreview commit={selectedBad} empty="尚未选择坏提交" /></div>
          </div>
          <div className="field bisect-pick">
            <label htmlFor="bisect-good-select">好提交（good）<span>已知工作正常的祖先版本</span></label>
            <select id="bisect-good-select" value={goodHash} onChange={(event) => { setGoodHash(event.target.value); setError(null); }} disabled={Boolean(busy) || blocked} aria-describedby="bisect-good-preview">
              <option value="">{historyLoading && history.length === 0 ? '正在加载提交…' : '请选择 good 提交…'}</option>
              {history.map((commit) => <option key={commit.hash} value={commit.hash}>{commit.short} · {commit.subject}</option>)}
            </select>
            <div id="bisect-good-preview"><CommitPreview commit={selectedGood} empty="尚未选择好提交" /></div>
          </div>
        </div>
        <div className="bisect-pick-footer">
          <span>已加载 {history.length} / {historyTotal || history.length} 个提交。bad 应是较新的坏版本，good 必须是它的祖先提交。</span>
          {historyHasMore ? (
            <button type="button" className="btn btn--ghost btn--tiny" onClick={() => { void loadHistory(history.length); }} disabled={historyLoading || Boolean(busy)}>
              {historyLoading ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}{historyLoading ? '加载中…' : '加载更多提交'}
            </button>
          ) : null}
        </div>
        <ErrorNotice error={historyError} />
        {badHash && goodHash && badHash === goodHash ? (
          <div className="form-error form-error--inline" role="alert"><CircleAlert size={16} aria-hidden="true" /><div className="form-error__copy"><strong>好提交和坏提交不能是同一个版本。</strong></div></div>
        ) : null}
        <ErrorNotice error={error} />
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={Boolean(busy)}>取消</button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={handleStart}
            disabled={Boolean(busy) || blocked || !badHash || !goodHash || badHash === goodHash}
            title={blockedReason || (!badHash || !goodHash ? '请明确选择 bad 和 good 两个提交版本' : '开始二分查找')}
          >
            {busy === 'start' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Binary size={15} aria-hidden="true" />}
            {busy === 'start' ? '正在开始…' : '开始二分'}
          </button>
        </div>
      </div>
    );
  }

  function renderRunning() {
    if (!state) return null;
    const current = state.current;
    const dirty = !state.workspace.clean;
    const blocked = dirty || !state.supported || !current;
    const point = originalPointLabel(state);
    const lastCandidate = state.remaining === 0;
    const estimateText = state.remaining === null || state.estimatedSteps === null
      ? '剩余步数未知'
      : lastCandidate
        ? '当前是最后一个待测版本'
        : '当前之后还剩 ' + state.remaining + ' 个候选，预计约 ' + state.estimatedSteps + ' 步';
    return (
      <div className="bisect-running">
        <div className="bisect-progress" role="status" aria-live="polite">
          <div><strong>{state.decisions}</strong><span>已标记步骤</span></div>
          <div><strong>{state.remaining === null ? '—' : state.remaining}</strong><span>当前之后待测</span></div>
          <div><strong>{state.estimatedSteps === null ? '—' : state.estimatedSteps}</strong><span>预计还需步数</span></div>
          <div><strong>{shortHash(state.originalHead)}</strong><span>{state.originalBranch ? '原分支 ' + state.originalBranch : '原起点'}</span></div>
        </div>
        <div className="bisect-original">
          <GitBranch size={14} aria-hidden="true" />
          <span>开始前已保存：{point}</span>
          {!state.startedByGitrail ? <em>检测到外部启动的二分</em> : null}
        </div>
        <p className="bisect-estimate">{estimateText}</p>
        {state.pathLimited ? (
          <div className="modal-info"><ShieldCheck size={16} aria-hidden="true" /><span>当前是按路径限定的二分查找，Gitrail 不估算剩余步数，但仍可继续标记 good / bad / skip。</span></div>
        ) : null}
        {!state.supported ? (
          <div className="inline-warning"><AlertTriangle size={16} aria-hidden="true" /><span>{state.unsupportedReason}</span></div>
        ) : null}
        {dirty ? (
          <div className="inline-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>工作区有 {state.workspace.counts.changed} 项未提交更改{state.workspace.counts.conflicted > 0 ? '（含 ' + state.workspace.counts.conflicted + ' 个未解决冲突）' : ''}。请先清理工作区再标记，避免切换待测版本时覆盖更改；当前二分进度已保留。</span>
            <button type="button" className="text-link bisect-warning-link" onClick={() => { onClose(); navigate('changes'); }}>前往变更页 <ArrowRight size={13} /></button>
          </div>
        ) : null}
        {current ? (
          <>
            <section className="bisect-current" aria-label="当前待测版本">
              <div className="bisect-current__top">
                <span className="eyebrow">当前待测版本 · HEAD</span>
                <span className="bisect-current__hash"><code>{current.short}</code></span>
              </div>
              <strong className="bisect-current__subject">{current.subject || '（无提交说明）'}</strong>
              <div className="bisect-current__meta">
                <span>{current.author || '未知作者'}</span>
                {current.date ? <span>{relativeTime(current.date)}</span> : null}
                <code title={current.hash}>{current.hash}</code>
              </div>
              <div className="bisect-baseline">
                {state.bad ? <span className="bisect-chip bisect-chip--bad">已知 bad <code>{state.bad.short}</code> {state.bad.subject}</span> : null}
                {state.good ? <span className="bisect-chip bisect-chip--good">已知 good <code>{state.good.short}</code> {state.good.subject}</span> : null}
              </div>
            </section>
            <div className="bisect-verdicts" role="group" aria-label={'标记当前版本 ' + current.short}>
              <button type="button" className="btn bisect-verdict bisect-verdict--good" onClick={() => handleMark('good')} disabled={Boolean(busy) || blocked} title={dirty ? '请先清理工作区' : '这个版本工作正常'}>
                {busy === 'good' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Check size={15} aria-hidden="true" />} 将 {current.short} 标为 good
              </button>
              <button type="button" className="btn bisect-verdict bisect-verdict--bad" onClick={() => handleMark('bad')} disabled={Boolean(busy) || blocked} title={dirty ? '请先清理工作区' : '这个版本已经存在问题'}>
                {busy === 'bad' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <X size={15} aria-hidden="true" />} 将 {current.short} 标为 bad
              </button>
              <button type="button" className="btn btn--secondary bisect-verdict" onClick={() => handleMark('skip')} disabled={Boolean(busy) || blocked} title={dirty ? '请先清理工作区' : '无法测试这个版本时跳过'}>
                {busy === 'skip' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <SkipForward size={15} aria-hidden="true" />} 跳过 {current.short}
              </button>
            </div>
            <p className="bisect-legend-note"><strong>good</strong> 表示此版本没问题，<strong>bad</strong> 表示问题已存在，<strong>skip</strong> 用于无法测试的版本。每次标记都只作用于上面显示的 <code>{current.short}</code>。</p>
          </>
        ) : (
          <div className="inline-warning"><AlertTriangle size={16} aria-hidden="true" /><span>当前没有可用的 HEAD 提交可供标记，请结束并恢复原分支。</span></div>
        )}
        {renderLogSection(state.log, '查看二分日志')}
        <ErrorNotice error={error} />
        {confirmReset ? (
          <div className="bisect-reset-confirm" role="group" aria-label="确认结束二分">
            <div className="inline-warning">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>结束后会放弃尚未完成的二分进度，并切回 {point}。如果工作区有未提交更改，Git 会拒绝并保留当前状态。</span>
            </div>
            <div className="bisect-reset-confirm__actions">
              <button type="button" className="btn btn--ghost btn--small" onClick={() => setConfirmReset(false)} disabled={Boolean(busy)}>取消</button>
              <button type="button" className="btn btn--danger btn--small" onClick={handleReset} disabled={Boolean(busy)}>
                {busy === 'reset' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <RotateCcw size={14} aria-hidden="true" />}{busy === 'reset' ? '正在恢复…' : '确认结束并恢复'}
              </button>
            </div>
          </div>
        ) : null}
        <div className="modal__actions bisect-running__actions">
          <span className="bisect-actions-note">关闭向导不会丢失进度，可随时从顶部横幅继续。</span>
          <button type="button" className="btn btn--ghost" onClick={() => setConfirmReset(true)} disabled={Boolean(busy) || confirmReset}><RotateCcw size={14} aria-hidden="true" />结束并恢复原分支</button>
          <button type="button" className="btn btn--secondary" onClick={onClose} disabled={Boolean(busy)}>稍后继续</button>
        </div>
      </div>
    );
  }

  function renderCompletion() {
    if (!state || !state.result) return null;
    const result = state.result;
    const firstBad = result.firstBad;
    const possible = result.possibleFirstBad || [];
    const point = originalPointLabel(state);
    return (
      <div className="bisect-done">
        <div className="bisect-done__head">
          <span className={cn('bisect-done__icon', result.ambiguous && 'bisect-done__icon--warn')}>
            {result.ambiguous ? <AlertTriangle size={22} aria-hidden="true" /> : <CheckCircle2 size={22} aria-hidden="true" />}
          </span>
          <div>
            <strong>{result.ambiguous ? '无法唯一确定首个坏提交' : '已找到首个坏提交'}</strong>
            <span>{result.ambiguous ? '剩余候选版本都被跳过了，请查看可能范围或结合日志人工判断。' : '这就是引入问题的第一个版本；可查看完整日志或跳转到时间线。'}</span>
          </div>
        </div>
        {firstBad ? (
          <section className="bisect-first-bad" aria-label="首个坏提交">
            <div className="bisect-first-bad__label">第一个坏提交 · first bad commit</div>
            <div className="bisect-first-bad__main">
              <code className="bisect-first-bad__short">{firstBad.short}</code>
              <div>
                <strong>{firstBad.subject || '（无提交说明）'}</strong>
                <small>{firstBad.author || '未知作者'}{firstBad.date ? ' · ' + relativeTime(firstBad.date) : ''}</small>
              </div>
            </div>
            <code className="bisect-first-bad__full" title={firstBad.hash}>{firstBad.hash}</code>
            <div className="bisect-first-bad__actions">
              <button type="button" className="btn btn--secondary btn--small" onClick={() => { onClose(); viewCommit(firstBad.hash); }}><History size={14} aria-hidden="true" />在时间线中查看</button>
            </div>
          </section>
        ) : possible.length > 0 ? (
          <div className="bisect-possible">
            <div className="bisect-section-label">可能的第一个坏提交</div>
            <ul>
              {possible.map((item) => (
                <li key={item.hash}>
                  <code>{item.short}</code>
                  <span>{item.subject}</span>
                  <button type="button" className="text-link" onClick={() => { onClose(); viewCommit(item.hash); }}>在时间线查看</button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="bisect-result-meta">
          <span>已标记 <strong>{state.decisions}</strong> 步</span>
          <span>原起点 <strong>{point}</strong></span>
          {result.finishedAt ? <span>完成于 {relativeTime(result.finishedAt)}</span> : null}
        </div>
        {!state.active && state.restored ? (
          <div className="modal-info"><ShieldCheck size={16} aria-hidden="true" /><span>二分查找已结束，已恢复 {point}。</span></div>
        ) : null}
        {state.active && !state.workspace.clean ? (
          <div className="inline-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>工作区有 {state.workspace.counts.changed} 项未提交更改。请先清理工作区再结束二分；首个坏提交与日志已保存，当前状态不会丢失。</span>
            <button type="button" className="text-link bisect-warning-link" onClick={() => { onClose(); navigate('changes'); }}>前往变更页 <ArrowRight size={13} /></button>
          </div>
        ) : null}
        {state.active ? (
          <div className="modal-info"><ShieldCheck size={16} aria-hidden="true" /><span>首个坏提交与日志已保存。结束并恢复原分支后，仍可在这里查看本次结果。</span></div>
        ) : null}
        {renderLogSection(result.log || state.log, '查看二分日志')}
        <ErrorNotice error={error} />
        <div className="modal__actions">
          {state.active ? (
            <>
              <button type="button" className="btn btn--ghost" onClick={onClose} disabled={Boolean(busy)}>稍后处理</button>
              <button type="button" className="btn btn--primary" onClick={handleReset} disabled={Boolean(busy)}>
                {busy === 'reset' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <RotateCcw size={15} aria-hidden="true" />}
                {busy === 'reset' ? '正在恢复…' : '结束并恢复原分支' + (state.originalBranch ? '（' + state.originalBranch + '）' : '')}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--ghost" onClick={handleDismiss} disabled={Boolean(busy)}>{busy === 'dismiss' ? '清除中…' : '清除结果'}</button>
              <button type="button" className="btn btn--secondary" onClick={() => { setNewRun(true); setBadHash(''); setGoodHash(''); setError(null); setConfirmReset(false); setLogOpen(false); }} disabled={Boolean(busy)}>开始新的二分</button>
              <button type="button" className="btn btn--primary" onClick={onClose} disabled={Boolean(busy)}>关闭</button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <ModalShell
      title={title}
      description={description}
      icon={<Binary size={19} />}
      onClose={() => { if (!busy) onClose(); }}
      size="lg"
    >
      <div className="modal-form bisect-wizard">
        {loading && !state ? (
          <div className="bisect-loading" role="status"><LoaderCircle size={18} className="spin" aria-hidden="true" />正在读取二分状态…</div>
        ) : loadError && !state ? (
          <>
            <ErrorNotice error={loadError} />
            <div className="modal__actions">
              <button type="button" className="btn btn--ghost" onClick={onClose}>关闭</button>
              <button type="button" className="btn btn--primary" onClick={() => { setLoadError(null); setLoading(true); setReloadTick((value) => value + 1); }}>重试</button>
            </div>
          </>
        ) : showCompletion ? (
          renderCompletion()
        ) : showRunning ? (
          renderRunning()
        ) : showStart ? (
          renderStart()
        ) : (
          <div className="bisect-loading" role="status"><LoaderCircle size={18} className="spin" aria-hidden="true" />正在读取二分状态…</div>
        )}
      </div>
    </ModalShell>
  );
}
