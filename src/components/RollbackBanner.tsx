import { useState } from 'react';
import { Check, RotateCcw, Undo2, X } from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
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
      const result = await gitApi.undoRollback(repo.path, {
        backupRef: receipt.backupRef, expectedHead: receipt.newHead, previousBranch: receipt.previousBranch,
        mode: receipt.mode, indexTree: receipt.oldIndexTree, autoStash: receipt.autoStash, autoStashRef: receipt.autoStashRef ?? null,
      });
      toast(result.restoredAutoStash ? '已撤销回退，并恢复了回退前的未提交更改' : '已撤销回退，分支已回到 ' + receipt.oldShort, 'success');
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
  return (
    <div className="rollback-banner" role="status">
      <span className="rollback-banner__icon"><Check size={16} /></span>
      <div className="rollback-banner__copy">
        <strong>已回退到 <code>{receipt.newShort}</code>{receipt.previousBranch ? ' · ' + receipt.previousBranch : ''}</strong>
        <span>原位置 <code>{receipt.oldShort}</code> 已安全备份{receipt.autoStash ? '，未提交的更改已存入「储藏」' : ''}。可以一键撤销这次回退。</span>
      </div>
      <button type="button" className="btn btn--small btn--primary" onClick={() => { void undo(); }} disabled={busy || undoBlocked} title={undoBlocked ? (undoReason || undefined) : '撤销这次回退并恢复原位置'}><Undo2 size={14} />{busy ? '撤销中…' : '撤销回退'}</button>
      <button type="button" className="icon-btn rollback-banner__close" aria-label="关闭回退提示" onClick={() => setRollbackReceipt(null)}><X size={16} /></button>
    </div>
  );
}
