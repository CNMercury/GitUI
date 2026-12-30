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
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const button = buttonRef.current;
    const menu = menuRef.current;
    if (!button || !menu) return;
    const rect = button.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const margin = 8;
    const gap = 8;
    const maxMenuHeight = 440;
    // 宽度与 CSS 保持一致：菜单始终留在视口内，窄屏时随视口收缩。
    const width = Math.min(264, Math.max(0, viewportWidth - margin * 2));
    const naturalHeight = menu.scrollHeight + 2;
    const viewportMaxHeight = Math.max(0, viewportHeight - margin * 2);
    const desiredHeight = Math.min(naturalHeight, maxMenuHeight, viewportMaxHeight);
    const spaceBelow = viewportHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const placeAbove = desiredHeight > spaceBelow && spaceAbove > spaceBelow;
    let maxHeight = Math.min(desiredHeight, Math.max(0, placeAbove ? spaceAbove : spaceBelow));
    let top: number;
    if (maxHeight < Math.min(desiredHeight, 120)) {
      // 上下都放不下（例如触发器位于极窄视口的中间）：限高后贴住视口，保证菜单仍可见可滚动。
      maxHeight = desiredHeight;
      top = margin;
    } else {
      top = placeAbove ? rect.top - gap - maxHeight : rect.bottom + gap;
      top = Math.min(Math.max(top, margin), Math.max(margin, viewportHeight - margin - maxHeight));
    }
    // 优先与触发器左缘对齐；右侧放不下时改为右对齐，最后再钳制回视口。
    let left = rect.left;
    if (left + width > viewportWidth - margin) left = rect.right - width;
    left = Math.min(Math.max(left, margin), Math.max(margin, viewportWidth - margin - width));
    const next = { top: Math.round(top), left: Math.round(left), maxHeight: Math.round(maxHeight) };
    setPosition((previous) => (previous && previous.top === next.top && previous.left === next.left && previous.maxHeight === next.maxHeight ? previous : next));
  }, [open, items]);
  useEffect(() => {
    if (!open) return;
    function handlePointer(event: PointerEvent) {
      const target = event.target as Node | null;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus({ preventScroll: true });
      }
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
        <div ref={menuRef} className="dropdown-menu" role="menu" aria-label={label} style={{ top: position?.top ?? 0, left: position?.left ?? 0, maxHeight: position?.maxHeight, visibility: position ? undefined : 'hidden' }} onKeyDown={onMenuKeyDown}>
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
                    buttonRef.current?.focus({ preventScroll: true });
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
