import { CheckCircle2, CircleAlert, Info, X } from 'lucide-react';
import type { ToastItem } from '../types';

export function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toast-stack" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => {
        const Icon = toast.tone === 'success' ? CheckCircle2 : toast.tone === 'error' ? CircleAlert : Info;
        return (
          <div key={toast.id} className={'toast toast--' + toast.tone} role={toast.tone === 'error' ? 'alert' : 'status'}>
            <Icon size={18} aria-hidden="true" />
            <span>{toast.message}</span>
            <button type="button" className="toast__close" aria-label="关闭提示" onClick={() => onDismiss(toast.id)}><X size={14} /></button>
          </div>
        );
      })}
    </div>
  );
}
