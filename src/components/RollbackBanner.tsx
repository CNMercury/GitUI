import { useState } from 'react';
import { Check, RotateCcw, Undo2, X } from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';

export function RollbackBanner() {
  const { repo, rollbackReceipt: receipt, setRollbackReceipt, toast, refresh } = useApp();
  const [busy, setBusy] = useState(false);
  if (!receipt) return null;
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
      <button type="button" className="btn btn--small btn--primary" onClick={() => { void undo(); }} disabled={busy}><Undo2 size={14} />{busy ? '撤销中…' : '撤销回退'}</button>
      <button type="button" className="icon-btn rollback-banner__close" aria-label="关闭回退提示" onClick={() => setRollbackReceipt(null)}><X size={16} /></button>
    </div>
  );
}
