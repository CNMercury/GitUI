import { LoaderCircle, X } from 'lucide-react';
import { useApp } from '../context/AppContext';

/** Global progress/cancel bar for the current fetch / pull / push task. */
export function TaskBanner() {
  const { syncTask, cancelSync } = useApp();
  if (!syncTask || syncTask.status !== 'running') return null;
  return (
    <div className="task-banner" role="status" aria-live="polite">
      <LoaderCircle size={16} className="spin" aria-hidden="true" />
      <div className="task-banner__copy">
        <strong>{syncTask.label || '远程任务进行中'}</strong>
        <span>{syncTask.cancelRequested ? '正在取消并清理进程树…' : (syncTask.progress || '任务 ' + syncTask.id.slice(-8))}</span>
      </div>
      <button type="button" className="btn btn--secondary btn--small task-banner__cancel" onClick={() => { void cancelSync(); }} disabled={syncTask.cancelRequested}>
        <X size={14} aria-hidden="true" />{syncTask.cancelRequested ? '正在取消…' : '取消任务'}
      </button>
    </div>
  );
}
