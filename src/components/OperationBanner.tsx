import { useState } from 'react';
import { AlertTriangle, ArrowRight, GitCommitHorizontal, Play, X } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import { capabilityOf } from '../lib/capabilities';
import { BisectBanner } from './BisectBanner';

const COMPLETE_LABEL: Record<string, string> = { merge: '合并已提交', rebase: '变基已完成', 'cherry-pick': '拣选已完成', revert: '还原已完成' };
const REBASE_ACTION_LABEL: Record<string, string> = { pick: 'pick · 保留', reword: 'reword · 改词', squash: 'squash · 压缩', fixup: 'fixup · 并入', drop: 'drop · 删除' };

export function OperationBanner() {
  const { repo, navigate, confirm, toast, refresh, openModal } = useApp();
  const [busy, setBusy] = useState(false);
  const state = repo.operation;
  const writeCap = capabilityOf(repo, 'write');
  const continueCap = capabilityOf(repo, 'continueOperation');
  const skipCap = capabilityOf(repo, 'skipOperation');
  const abortCap = capabilityOf(repo, 'abortOperation');
  const createBranchCap = capabilityOf(repo, 'createBranch');
  if (state?.type === 'bisect') return <BisectBanner />;
  if (!state) {
    if (repo.detached && repo.head) {
      return (
        <div className="op-banner op-banner--detached" role="status">
          <GitCommitHorizontal size={19} aria-hidden="true" />
          <div className="op-banner__copy">
            <strong>HEAD 已分离</strong>
            <span>当前签出的是提交 <code>{repo.head.short}</code>，不在任何分支上。所做的提交需要分支来记住。</span>
          </div>
          <div className="op-banner__actions">
            <button type="button" className="btn btn--small btn--primary" onClick={() => openModal({ type: 'branch-create', startPoint: repo.head?.hash, startLabel: '当前提交 ' + repo.head?.short, initialName: '' })} disabled={!createBranchCap.enabled} title={createBranchCap.reason || '在此新建分支'}>在此新建分支</button>
          </div>
        </div>
      );
    }
    return null;
  }
  const conflicts = repo.counts.conflicted;
  const label = state.label.replace('进行中', '');
  const canContinue = state.type !== 'bisect';
  const canSkip = ['rebase', 'cherry-pick', 'revert'].includes(state.type);
  const interactiveStep = state.type === 'rebase' && state.interactive && state.total ? ' · 第 ' + (state.step ?? '?') + '/' + state.total + ' 步' : '';
  const current = state.type === 'rebase' && state.interactive ? state.current : null;
  const showConflictSkip = state.type === 'rebase' && Boolean(state.interactive) && canSkip;
  async function handleContinue() {
    if (!state) return;
    setBusy(true);
    try {
      const result = await gitApi.continueOperation(repo.path);
      toast(COMPLETE_LABEL[state.type] || '操作已完成', 'success');
      await refresh();
      if (result.rebaseCompleted) openModal({ type: 'rebase-complete', completion: result.rebaseCompleted });
    } catch (error) {
      toast(error instanceof Error ? error.message : '继续操作失败', 'error');
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  function handleAbort() {
    if (!state) return;
    confirm({
      title: '中止' + label + '？',
      description: '将放弃本次' + label + '已经进行的所有步骤，仓库会回到操作开始前的状态。',
      details: <p className="confirm-note">如果你已经解决了一些冲突，这些改动会一并丢失。</p>,
      tone: 'danger',
      confirmLabel: '中止' + label,
      action: async () => {
        await gitApi.abortOperation(repo.path);
        toast('已中止' + label + '，仓库已恢复原状', 'info');
        await refresh();
      },
    });
  }
  function handleSkip() {
    if (!state) return;
    confirm({
      title: '跳过当前提交？',
      description: '将放弃本次' + label + '中当前这一步，并继续后面的步骤。',
      details: <p className="confirm-note">被跳过的提交不会进入结果，这一步已做的改动也不会保留。{conflicts > 0 ? ' 当前冲突中已做的更改也会一并丢弃。' : ' 若只是提交为空，可以安全跳过。'}</p>,
      tone: 'danger',
      confirmLabel: '跳过此提交',
      action: async () => {
        const result = await gitApi.skipOperation(repo.path);
        toast('已跳过当前提交', 'info');
        await refresh();
        if (result.rebaseCompleted) {
          const completion = result.rebaseCompleted;
          // ConfirmModal closes the current modal right after this action resolves.
          window.setTimeout(() => openModal({ type: 'rebase-complete', completion }), 0);
        }
      },
    });
  }
  return (
    <div className="op-banner" role="status">
      <AlertTriangle size={19} aria-hidden="true" />
      <div className="op-banner__copy">
        <strong>{state.label}{interactiveStep}{conflicts > 0 ? ' · ' + conflicts + ' 个冲突' : ' · 等待提交'}</strong>
        {current ? (
          <span className="op-banner__step">当前步骤：<strong>{REBASE_ACTION_LABEL[current.action] || current.action}</strong> <code>{current.short}</code> {current.subject}</span>
        ) : null}
        <span>{conflicts > 0 ? '解决冲突文件并在“变更”页暂存后，回到这里继续。' : '所有冲突都已处理。继续即可完成这一步；也可以随时中止。'}</span>
      </div>
      <div className="op-banner__actions">
        {conflicts > 0 ? (
          <button type="button" className="btn btn--small btn--primary" onClick={() => navigate('changes')}>解决冲突 <ArrowRight size={14} /></button>
        ) : canContinue ? (
          <button type="button" className="btn btn--small btn--primary" onClick={() => { void handleContinue(); }} disabled={busy || !continueCap.enabled} title={continueCap.reason || '继续' + label}>{busy ? '处理中…' : '继续' + label} <Play size={13} /></button>
        ) : null}
        {conflicts === 0 || showConflictSkip ? (canSkip ? <button type="button" className="btn btn--small btn--ghost" onClick={handleSkip} disabled={busy || !skipCap.enabled} title={skipCap.reason || '跳过此提交'}>跳过此提交</button> : null) : null}
        <button type="button" className="btn btn--small btn--ghost" onClick={handleAbort} disabled={busy || !abortCap.enabled} title={abortCap.reason || '中止当前操作'}>中止</button>

      </div>
    </div>
  );
}
