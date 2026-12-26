import { useState } from 'react';
import { Check, ShieldCheck, Undo2, X } from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import { recoveryApi } from '../lib/recoveryApi';
import { capabilityOf } from '../lib/capabilities';


export function RollbackBanner() {
  const { repo, rollbackReceipt: receipt, setRollbackReceipt, toast, refresh } = useApp();
  const [busy, setBusy] = useState(false);
  const writeCap = capabilityOf(repo, 'write');
  if (!receipt) return null;
  const undoBlocked = !writeCap.enabled || Boolean(repo.operation) || repo.head?.hash !== receipt.newHead || (receipt.previousBranch !== null && receipt.previousBranch !== undefined && repo.branch !== receipt.previousBranch);
  const undoReason = !writeCap.enabled ? writeCap.reason : repo.operation ? '当前有未完成的操作，请先继续或中止它。' : repo.head?.hash !== receipt.newHead ? '回退后又有了新的历史变动，不能再自动撤销。' : '当前分支已经改变，不能再自动撤销这次回退。';
  async function undo() {
    if (!receipt) return;
    setBusy(true);
    try {
      let restoredAutoStash = false;
      let warnings: string[] = [];
      try {
        const result = await recoveryApi.restoreBackup(repo.path, receipt.backupRef);
        restoredAutoStash = result.restoredAutoStash;
        warnings = result.warnings ?? [];
      } catch (error) {
        // Backups created by older Gitrail versions have no server-side
        // metadata; fall back to the original receipt payload for those, and
        // for a host whose recovery routes are not wired yet.
        if (error instanceof ApiError && (error.code === 'BACKUP_METADATA_MISSING' || error.code === 'UNKNOWN' || error.status === 404)) {
          const legacy = await gitApi.undoRollback(repo.path, {
            backupRef: receipt.backupRef, expectedHead: receipt.newHead, previousBranch: receipt.previousBranch,
            mode: receipt.mode, indexTree: receipt.oldIndexTree, autoStash: receipt.autoStash, autoStashRef: receipt.autoStashRef ?? null,
          });
          restoredAutoStash = Boolean(legacy.restoredAutoStash);
        } else {
          throw error;
        }
      }
      toast((restoredAutoStash ? '已撤销回退，并恢复了回退前的未提交更改' : '已撤销回退，分支已回到 ' + receipt.oldShort) + (warnings.length > 0 ? ' ' + warnings.join(' ') : ''), warnings.length > 0 ? 'info' : 'success');
      setRollbackReceipt(null);
      await refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : '撤销回退失败';
      toast(message, 'error');
      if (error instanceof ApiError && ['HEAD_CHANGED', 'BACKUP_NOT_FOUND', 'INVALID_BACKUP'].includes(error.code)) setRollbackReceipt(null);
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const metadataFailed = receipt.metadataPersisted === false;
  const metadataWarning = metadataFailed ? (receipt.metadataWarning || '回退已成功，但恢复元数据未能保存；关闭提示条后恢复中心可能无法完整恢复。请先用此提示条撤销，或到“储藏”页手动处理。') : null;
  function closeBanner() {
    setRollbackReceipt(null);
    toast(metadataFailed ? '已关闭提示条；恢复元数据未保存，关闭后可能无法从恢复中心完整恢复。' : '已关闭提示条，备份仍保留在恢复中心', metadataFailed ? 'error' : 'info');
  }
  return (
    <div className="rollback-banner" role="status">
      <span className="rollback-banner__icon"><Check size={16} /></span>
      <div className="rollback-banner__copy">
        <strong>已回退到 <code>{receipt.newShort}</code>{receipt.previousBranch ? ' · ' + receipt.previousBranch : ''}</strong>
        {metadataFailed ? <span className="rollback-banner__warning" role="alert"><strong>恢复元数据未保存：</strong>{metadataWarning}</span> : <span>原位置 <code>{receipt.oldShort}</code> 已安全备份{receipt.autoStash ? '，未提交的更改已存入「储藏」' : ''}。关闭这条提示也没关系，可以在「恢复中心」继续恢复。</span>}
      </div>
      <button type="button" className="btn btn--small btn--primary" onClick={() => { void undo(); }} disabled={busy || undoBlocked} title={undoBlocked ? (undoReason || undefined) : '撤销这次回退并恢复原位置'}><Undo2 size={14} />{busy ? '撤销中…' : '撤销回退'}</button>
      <button type="button" className="btn btn--ghost btn--small rollback-banner__recovery" onClick={() => { window.location.hash = '#/recovery'; }}><ShieldCheck size={14} />恢复中心</button>
      <button type="button" className="icon-btn rollback-banner__close" aria-label={metadataFailed ? '关闭回退提示（恢复元数据未保存）' : '关闭回退提示（备份仍保留在恢复中心）'} title={metadataFailed ? '恢复元数据未保存；关闭后可能无法从恢复中心完整恢复' : '关闭提示；备份仍保留在恢复中心'} onClick={closeBanner}><X size={16} /></button>

    </div>
  );
}
