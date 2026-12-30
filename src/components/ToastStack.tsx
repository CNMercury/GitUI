import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleAlert, History, Info, Trash2, X } from 'lucide-react';
import type { ToastItem } from '../types';

type ErrorRecord = { key: string; message: string; at: string; count: number };
type PinnedError = { key: string; message: string; toastId: number | null };
type Announcement = { id: number; message: string } | null;

const ERROR_LOG_KEY = 'gitrail.errorLog.v1';
const MAX_RECORDS = 30;
// App 在欢迎页与工作区之间切换时会重建 ToastStack；按 ToastItem 对象身份去重，
// 既不会重复计数，也不会因新 App 实例的 id 从 1 重新开始而漏记。
const consumedToastItems = new WeakSet<ToastItem>();

function readErrorLog(): ErrorRecord[] {
  try {
    const raw = window.localStorage.getItem(ERROR_LOG_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry, index): ErrorRecord[] => {
      if (!entry || typeof entry !== 'object') return [];
      const value = entry as Record<string, unknown>;
      if (typeof value.message !== 'string' || !value.message.trim()) return [];
      return [{
        key: typeof value.key === 'string' ? value.key : 'legacy-' + index + '-' + Date.now(),
        message: value.message.slice(0, 4000),
        at: typeof value.at === 'string' && !Number.isNaN(Date.parse(value.at)) ? value.at : new Date().toISOString(),
        count: typeof value.count === 'number' && Number.isFinite(value.count) && value.count > 1 ? Math.floor(value.count) : 1,
      }];
    }).slice(0, MAX_RECORDS);
  } catch { return []; }
}

function persistErrorLog(records: ErrorRecord[]): void {
  try { window.localStorage.setItem(ERROR_LOG_KEY, JSON.stringify(records)); } catch { /* 存储不可用时本次会话仍可回看 */ }
}

function formatErrorTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  const [errorLog, setErrorLog] = useState<ErrorRecord[]>(() => readErrorLog());
  const [pinnedErrors, setPinnedErrors] = useState<PinnedError[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [politeAnnouncement, setPoliteAnnouncement] = useState<Announcement>(null);
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState<Announcement>(null);
  const stackRef = useRef<HTMLDivElement>(null);
  const focusAfterChangeRef = useRef(false);

  useEffect(() => {
    const fresh = toasts.filter((item) => !consumedToastItems.has(item));
    if (fresh.length === 0) return;
    for (const item of fresh) consumedToastItems.add(item);
    const freshErrors = fresh.filter((item) => item.tone === 'error');
    if (freshErrors.length > 0) {
      const now = Date.now();
      setPinnedErrors((current) => [
        ...current,
        ...freshErrors.map((item) => ({ key: 'live-' + now + '-' + item.id, message: item.message, toastId: item.id })),
      ].slice(-3));
      setErrorLog((current) => {
        const next = [...current];
        for (const item of freshErrors) {
          const existing = next.findIndex((record) => record.message === item.message && now - Date.parse(record.at) < 3000);
          if (existing >= 0) {
            next[existing] = { ...next[existing], count: next[existing].count + 1, at: new Date(now).toISOString() };
          } else {
            next.unshift({ key: 'error-' + now + '-' + item.id, message: item.message.slice(0, 4000), at: new Date(now).toISOString(), count: 1 });
          }
        }
        const trimmed = next.slice(0, MAX_RECORDS);
        persistErrorLog(trimmed);
        return trimmed;
      });
      const lastError = freshErrors[freshErrors.length - 1];
      setAssertiveAnnouncement({ id: lastError.id, message: lastError.message });
    }
    const freshPolite = fresh.filter((item) => item.tone !== 'error');
    if (freshPolite.length > 0) {
      const lastPolite = freshPolite[freshPolite.length - 1];
      setPoliteAnnouncement({ id: lastPolite.id, message: lastPolite.message });
    }
  }, [toasts]);

  useEffect(() => {
    if (!focusAfterChangeRef.current) return;
    focusAfterChangeRef.current = false;
    const stack = stackRef.current;
    if (!stack) return;
    const next = stack.querySelector<HTMLElement>('.toast-list .toast__close')
      ?? stack.querySelector<HTMLElement>('.toast-history__toggle');
    (next ?? stack).focus();
  }, [toasts, pinnedErrors, errorLog, historyOpen]);

  const activeToasts = toasts.filter((item) => item.tone !== 'error' && (!pinnedErrors.length || item.tone !== 'success')).slice(-2);
  const visibleErrors = pinnedErrors.slice(-3);
  function closePinned(error: PinnedError) {
    focusAfterChangeRef.current = true;
    setPinnedErrors((current) => current.filter((item) => item.key !== error.key));
    if (error.toastId !== null) onDismiss(error.toastId);
  }
  function clearHistory() {
    focusAfterChangeRef.current = true;
    setErrorLog([]);
    persistErrorLog([]);
    setHistoryOpen(false);
  }
  return (
    <>
      <div className="toast-announcer sr-only" aria-live="polite" aria-atomic="true">{politeAnnouncement ? <span key={politeAnnouncement.id}>{politeAnnouncement.message}</span> : null}</div>
      <div className="toast-announcer sr-only" role="alert" aria-atomic="true">{assertiveAnnouncement ? <span key={assertiveAnnouncement.id}>{assertiveAnnouncement.message}</span> : null}</div>
      <div ref={stackRef} className="toast-stack" role="region" aria-label="通知与错误记录" tabIndex={-1}>
        <div className="toast-list">
          {activeToasts.map((toast) => {
            const Icon = toast.tone === 'success' ? CheckCircle2 : Info;
            return (
              <div key={toast.id} className={'toast toast--' + toast.tone}>
                <Icon size={18} aria-hidden="true" />
                <span>{toast.message}</span>
                <button type="button" className="toast__close" aria-label={toast.tone === 'success' ? '关闭成功提示' : '关闭通知'} onClick={() => { focusAfterChangeRef.current = true; onDismiss(toast.id); }}><X size={14} /></button>
              </div>
            );
          })}
          {visibleErrors.map((error) => (
            <div key={error.key} className="toast toast--error" data-toast-persistent="true">
              <CircleAlert size={18} aria-hidden="true" />
              <span>{error.message}</span>
              <button type="button" className="toast__close" aria-label="关闭错误提示，错误记录仍会保留" onClick={() => closePinned(error)}><X size={14} /></button>
            </div>
          ))}
        </div>
        {errorLog.length > 0 || pinnedErrors.length > 0 ? (
          <div className="toast-history-wrap">
            {errorLog.length > 0 ? (
              <button type="button" className="toast-history__toggle" aria-expanded={historyOpen} aria-controls="toast-history-panel" onClick={() => setHistoryOpen((value) => !value)}>
                <History size={14} aria-hidden="true" /><span>错误记录</span><span className="toast-history__count">{errorLog.length}</span><span className="toast-history__action">{historyOpen ? '收起' : '回看'}</span>
              </button>
            ) : null}
            {historyOpen && errorLog.length > 0 ? (
              <section id="toast-history-panel" className="toast-history" aria-label="最近错误">
                <header className="toast-history__head"><div><strong>最近错误</strong><small>保留最近 {MAX_RECORDS} 条，刷新页面后仍可回看</small></div><button type="button" className="toast-history__clear" onClick={clearHistory}><Trash2 size={13} aria-hidden="true" />清空记录</button></header>
                <ul className="toast-history__list">
                  {errorLog.map((record) => (
                    <li key={record.key} className="toast-history__item">
                      <div className="toast-history__meta"><time dateTime={record.at}>{formatErrorTime(record.at)}</time>{record.count > 1 ? <span>发生 {record.count} 次</span> : null}</div>
                      <p>{record.message}</p>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
