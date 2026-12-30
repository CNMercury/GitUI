import { useEffect, useId, useRef, type MouseEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { cn } from '../lib/format';

export interface ModalShellProps {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  tone?: 'default' | 'danger';
}

export function ModalShell({ title, description, icon, onClose, children, footer, size = 'md', tone = 'default' }: ModalShellProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descId = useId();
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    const frame = requestAnimationFrame(() => {
      if (dialog.open && !dialog.contains(document.activeElement)) dialog.querySelector<HTMLElement>('.modal__close')?.focus();
    });
    document.body.classList.add('has-modal');
    return () => {
      cancelAnimationFrame(frame);
      if (dialog.open) dialog.close();
      document.body.classList.remove('has-modal');
      const previous = previousFocusRef.current;
      const fallback = document.querySelector<HTMLElement>('.detail-panel.is-open .detail-panel__close')
        ?? document.querySelector<HTMLElement>('.commit-row.is-selected');
      const target = previous?.isConnected && previous !== document.body && !previous.matches(':disabled') ? previous : fallback;
      target?.focus({ preventScroll: true });
    };
  }, []);
  function handleClick(event: MouseEvent<HTMLDialogElement>) {
    const target = event.currentTarget;
    if (event.target !== target) return;
    const rect = target.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose();
  }
  return (
    <dialog
      ref={dialogRef}
      className={cn('modal', 'modal--' + size)}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={handleClick}
    >
      <section className={cn('modal__surface', tone === 'danger' && 'modal__surface--danger')}>
        <header className="modal__header">
          <div className="modal__heading">
            {icon ? <span className={cn('modal__icon', tone === 'danger' && 'modal__icon--danger')}>{icon}</span> : null}
            <div>
              <h2 id={titleId}>{title}</h2>
              {description ? <p id={descId}>{description}</p> : null}
            </div>
          </div>
          <button type="button" className="icon-btn modal__close" aria-label="关闭对话框" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="modal__body">{children}</div>
        {footer ? <footer className="modal__footer">{footer}</footer> : null}
      </section>
    </dialog>
  );
}
