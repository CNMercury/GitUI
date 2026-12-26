import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../lib/format';

export interface MenuItem {
  label: string;
  description?: string;
  icon?: LucideIcon;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
}

export function Dropdown({
  items,
  label,
  trigger,
  className,
  triggerAriaLabel,
}: {
  items: MenuItem[];
  label: string;
  trigger: ReactNode;
  className?: string;
  // 允许调用方让触发器使用可见文本作为名称，避免 aria-label 覆盖可见文字（WCAG 2.5.3）。
  triggerAriaLabel?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, right: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const button = buttonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const estimated = Math.min(420, items.length * 46 + 20);
    let top = rect.bottom + 8;
    if (top + estimated > window.innerHeight - 8) top = Math.max(8, rect.top - 8 - estimated);
    setPosition({ top, right: Math.max(8, window.innerWidth - rect.right) });
  }, [open, items.length]);
  useEffect(() => {
    if (!open) return;
    function handlePointer(event: PointerEvent) {
      const target = event.target as Node | null;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') { setOpen(false); buttonRef.current?.focus(); }
    }
    function handleScroll(event: Event) {
      if (menuRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    }
    function handleResize() { setOpen(false); }
    window.addEventListener('pointerdown', handlePointer, true);
    window.addEventListener('keydown', handleKey);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('pointerdown', handlePointer, true);
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const nodes = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (nodes.length === 0) return;
    let index = nodes.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = nodes.length - 1;
    else if (event.key === 'ArrowDown') index = (index + 1 + nodes.length) % nodes.length;
    else index = (index - 1 + nodes.length) % nodes.length;
    nodes[index]?.focus();
  }
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={className}
        aria-label={triggerAriaLabel === null ? undefined : (triggerAriaLabel ?? label)}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {trigger}
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="dropdown-menu" role="menu" aria-label={label} style={{ top: position.top, right: position.right }} onKeyDown={onMenuKeyDown}>
          {items.map((item, index) => {
            const Icon = item.icon;
            return (
              <Fragment key={item.label + index}>
                {item.separatorBefore ? <div className="dropdown-sep" role="separator" /> : null}
                <button
                  type="button"
                  role="menuitem"
                  className={cn('dropdown-item', item.danger && 'dropdown-item--danger')}
                  disabled={item.disabled}
                  onClick={() => {
                    setOpen(false);
                    item.onClick();
                  }}
                >
                  {Icon ? <Icon size={16} aria-hidden="true" /> : <span className="dropdown-item__spacer" />}
                  <span className="dropdown-item__text">
                    <span>{item.label}</span>
                    {item.description ? <small>{item.description}</small> : null}
                  </span>
                </button>
              </Fragment>
            );
          })}
        </div>,
        document.body,
      ) : null}
    </>
  );
}
