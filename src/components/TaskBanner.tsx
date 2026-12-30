import { LoaderCircle, X } from 'lucide-react';
import { useApp } from '../context/AppContext';

/** Global progress/cancel bar for the current fetch / pull / push task. */
export function TaskBanner() {
  const { repo, syncTask, cancelSync } = useApp();
  if (!syncTask || syncTask.status !== 'running') return null;
  const criticalPhase = syncTask.cancellable === false && !syncTask.cancelRequested;
  return (
    <div className="task-banner" role="status" aria-live="polite">
      <LoaderCircle size={16} className="spin" aria-hidden="true" />
      <div className="task-banner__copy">
        <strong title={repo.path}>{repo.name} · {syncTask.label || '远程任务进行中'}</strong>
        <span>{syncTask.cancelRequested ? '正在取消并清理进程树…' : criticalPhase ? (syncTask.phaseMessage || '正在完成本地快进，无法中途取消…') : (syncTask.progress || '任务 ' + syncTask.id.slice(-8))}</span>
      </div>
      <button type="button" className="btn btn--secondary btn--small task-banner__cancel" onClick={() => { void cancelSync(); }} disabled={syncTask.cancelRequested || criticalPhase} title={criticalPhase ? (syncTask.phaseMessage || '本地快进已经开始，无法中途取消') : '取消远程任务'}>
        <X size={14} aria-hidden="true" />{syncTask.cancelRequested ? '正在取消…' : criticalPhase ? '本地快进中，无法取消' : '取消任务'}
      </button>
    </div>
  );
}
