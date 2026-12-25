import { useState } from 'react';
import { LoaderCircle, Lock, RefreshCw } from 'lucide-react';
import { useApp } from '../context/AppContext';

export function ReadOnlyBanner() {
  const { repo, refresh } = useApp();
  const [busy, setBusy] = useState(false);
  if (repo.writable !== false) return null;
  async function recheck() {
    setBusy(true);
    try { await refresh(); } finally { setBusy(false); }
  }
  return (
    <div className="readonly-banner" role="status">
      <span className="readonly-banner__icon"><Lock size={15} aria-hidden="true" /></span>
      <div className="readonly-banner__copy">
        <strong>当前仓库为只读</strong>
        <span>当前运行环境无法写入 <code>.git</code>，暂存、提交、回退等写操作会被拒绝。请把仓库放进可写目录，或在普通 PowerShell 中启动 Gitrail 后重试。</span>
      </div>
      <button type="button" className="btn btn--small btn--secondary" onClick={() => { void recheck(); }} disabled={busy}>{busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}重新检测</button>
    </div>
  );
}
