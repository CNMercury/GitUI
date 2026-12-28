import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Binary, CheckCircle2, LoaderCircle, RotateCcw } from 'lucide-react';
import { bisectApi, type BisectState } from '../lib/bisectApi';
import { useApp } from '../context/AppContext';

export function originalPointLabel(state: BisectState): string {
  if (state.originalBranch) {
    return '原分支 ' + state.originalBranch + (state.originalHead ? '（' + state.originalHead.slice(0, 7) + '）' : '');
  }
  if (state.originalHead) return '原起点 ' + state.originalHead.slice(0, 7);
  if (state.originalDetached) return '原分离 HEAD';
  return '原起点';
}

function shortHash(value?: string | null) {
  return value ? value.slice(0, 7) : '—';
}

export function BisectBanner() {
  const { repo, version, refresh, toast, confirm, openModal } = useApp();
  const [state, setState] = useState<BisectState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    let alive = true;
    bisectApi.state(repo.path)
      .then((next) => { if (alive && seq === seqRef.current) { setState(next); setError(null); } })
      .catch(() => { /* the banner stays usable through the wizard even if status lookup fails */ });
    return () => { alive = false; };
  }, [repo.path, version]);

  function handleReset() {
    if (!state) return;
    const point = originalPointLabel(state);
    const completed = state.result !== null;
    confirm({
      title: completed ? '结束二分查找并恢复原分支？' : '放弃二分进度并恢复原分支？',
      description: completed
        ? '将结束二分查找并恢复到 ' + point + '。本次首个坏提交结果和日志会被保留。'
        : '将放弃尚未完成的二分步骤并恢复到 ' + point + '。当前待测版本与已有标记会一并结束。',
      details: <p className="confirm-note">正在被覆盖的未提交更改会让 Git 拒绝切换，此时二分状态会完整保留。</p>,
      tone: completed ? 'default' : 'danger',
      confirmLabel: completed ? '结束并恢复原分支' : '放弃进度并恢复',
      action: async () => {
        setBusy(true);
        setError(null);
        try {
          const result = await bisectApi.reset(repo.path);
          toast('已结束二分查找并恢复 ' + point, 'success');
          setState(result.state);
          await refresh();
        } catch (caught) {
          setError(caught instanceof Error ? caught : new Error('结束二分查找失败'));
          await refresh();
          throw caught;
        } finally {
          setBusy(false);
        }
      },
    });
  }

  if (!state) {
    return (
      <div className="op-banner" role="status">
        <AlertTriangle size={19} aria-hidden="true" />
        <div className="op-banner__copy">
          <strong>二分查找进行中</strong>
          <span>打开向导查看剩余估计并继续标记 good / bad / skip，或结束并恢复原分支。</span>
        </div>
        <div className="op-banner__actions">
          <button type="button" className="btn btn--small btn--primary" onClick={() => openModal({ type: 'bisect' })}><Binary size={14} />继续二分</button>
        </div>
      </div>
    );
  }

  const short = state.current?.short || shortHash(state.result?.firstBad?.hash);
  return (
    <div className="op-banner bisect-banner" role="status">
      {state.result && !state.active ? <CheckCircle2 size={19} aria-hidden="true" /> : <AlertTriangle size={19} aria-hidden="true" />}
      <div className="op-banner__copy">
        {state.result ? (
          <>
            <strong>二分查找已完成{state.result.ambiguous ? ' · 结果不唯一' : ' · 首个坏提交 ' + shortHash(state.result.firstBad?.hash)}</strong>
            <span>{state.result.ambiguous ? '剩余候选都被跳过，无法唯一确定首个坏提交。' : (state.result.firstBad?.subject || '已定位首个坏提交')} · 原起点 {originalPointLabel(state)}</span>
          </>
        ) : (
          <>
            <strong>二分查找进行中 · 待测版本 <code>{shortHash(state.current?.hash)}</code></strong>
            <span>{state.current?.subject || '当前没有待测提交'} · {state.remaining === null || state.estimatedSteps === null ? '剩余步数未知' : state.estimatedSteps === 0 ? '当前是最后一个候选' : '之后还剩 ' + state.remaining + ' 个候选 · 预计约 ' + state.estimatedSteps + ' 步'} · 已标记 {state.decisions} 步</span>
          </>
        )}
      </div>
      <div className="op-banner__actions">
        <button type="button" className="btn btn--small btn--primary" onClick={() => openModal({ type: 'bisect' })}><Binary size={14} />{state.result ? '查看结果' : '继续二分'}</button>
        <button type="button" className="btn btn--small btn--ghost" onClick={handleReset} disabled={busy} title="结束二分查找并恢复原分支">
          {busy ? <LoaderCircle size={14} className="spin" /> : <RotateCcw size={14} />}结束并恢复
        </button>
      </div>
      {error ? <span className="sr-only" role="alert">{error.message}</span> : null}
    </div>
  );
}
