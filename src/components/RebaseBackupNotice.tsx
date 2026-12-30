import { useEffect, useState } from 'react';
import { ListOrdered, ShieldAlert, ShieldCheck } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { RebaseBackup } from '../types';
import { relativeTime } from '../lib/format';

/** Persistent entry shown on the timeline while a rebase backup ref exists. */
export function RebaseBackupNotice() {
  const { repo, historyVersion: version, navigate, refresh, confirm, toast } = useApp();
  const [backups, setBackups] = useState<RebaseBackup[]>([]);
  const [busyRef, setBusyRef] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    gitApi.rebaseBackups(repo.path, controller.signal).then((result) => {
      if (alive) setBackups(result.backups);
    }).catch(() => { if (alive) setBackups([]); });
    return () => { alive = false; controller.abort(); };
  }, [repo.path, version]);

  if (backups.length === 0) return null;
  const latest = backups.find((backup) => backup.canRestore && backup.resultHead) || backups[0];
  const canRestore = Boolean(latest.canRestore && latest.resultHead);

  function restore(backup: RebaseBackup) {
    if (!backup.canRestore || !backup.resultHead) return;
    confirm({
      title: '恢复变基前的状态？',
      description: '将把 ' + (backup.branchKnown ? (backup.previousBranch ?? 'HEAD') : '当前分支') + ' 移回 ' + backup.oldShort + '，并丢弃本次变基产生的新历史。',
      details: (
        <div className="recovery-confirm">
          <p className="confirm-note">原备份提交是 {backup.oldShort} {backup.oldSubject}。此操作只应在确认变基结果不符合预期时使用。</p>
          <code>{backup.ref}</code>
        </div>
      ),
      tone: 'danger',
      confirmLabel: '确认恢复变基前状态',
      action: async () => {
        setBusyRef(backup.ref);
        try {
          await gitApi.recoverRebase(repo.path, {
            backupRef: backup.ref,
            expectedHead: backup.resultHead as string,
            ...(backup.branchKnown ? { previousBranch: backup.previousBranch } : {}),
          });
          toast('已恢复到变基前的版本 ' + backup.oldShort, 'success');
          await refresh();
        } finally {
          setBusyRef(null);
        }
      },
    });
  }

  return (
    <div className="op-banner rebase-backup-banner" role="status">
      {canRestore ? <ShieldCheck size={19} aria-hidden="true" /> : <ShieldAlert size={19} aria-hidden="true" />}
      <div className="op-banner__copy">
        <strong>发现 {backups.length} 个变基前备份</strong>
        <span>
          {canRestore
            ? <>最近一次原 HEAD <code>{latest.oldShort}</code> 仍可恢复{latest.at ? ' · ' + relativeTime(latest.at) : ''}。刷新页面后备份仍然保留。</>
            : <>最近的备份暂时无法自动恢复，请前往恢复中心查看保护提示。</>}
        </span>
      </div>
      <div className="op-banner__actions">
        {canRestore ? (
          <button type="button" className="btn btn--small btn--primary" onClick={() => restore(latest)} disabled={busyRef !== null}>
            <ListOrdered size={14} aria-hidden="true" />{busyRef ? '恢复中…' : '恢复变基前状态'}
          </button>
        ) : null}
        <button type="button" className="btn btn--small btn--ghost" onClick={() => navigate('recovery')}>查看变基备份</button>
      </div>
    </div>
  );
}
