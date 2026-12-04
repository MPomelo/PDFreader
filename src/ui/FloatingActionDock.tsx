import { MoreHorizontal20Regular } from '@fluentui/react-icons';
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { dismissToolbarMenus, registerFloatingDock } from './CommandMenu';
import './floating-dock.css';

type Props = {
  label: string;
  title?: string;
  disabled?: boolean;
  trigger?: ReactNode;
  badge?: ReactNode;
  footerOffset?: number;
  className?: string;
  children: ReactNode;
};

function dockButtons(menu: HTMLElement) {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('button:enabled')).filter(button =>
    button.closest('[data-floating-dock-menu]') === menu &&
    !button.closest('[data-command-popup]') &&
    button.getClientRects().length > 0,
  );
}

export function FloatingActionDock({
  label,
  title = label,
  disabled = false,
  trigger,
  badge,
  footerOffset = 0,
  className = '',
  children,
}: Props) {
  const id = useId();
  const dockRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [paneSize, setPaneSize] = useState<{ width: number; height: number } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;

  const clearTimers = () => {
    if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  };

  const hasOpenSubmenu = () => Boolean(dockRef.current?.querySelector('[data-command-popup]:popover-open'));

  const closeDock = (restoreFocus = false) => {
    clearTimers();
    const hadFocus = Boolean(restoreFocus && menuRef.current?.contains(document.activeElement));
    setPinned(false);
    setOpen(false);
    if (hadFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    const unregister = registerFloatingDock({
      isOpen: () => openRef.current,
      close: restoreFocus => closeDock(restoreFocus),
    });
    return () => {
      clearTimers();
      unregister();
    };
  }, []);

  useEffect(() => {
    if (disabled && open) closeDock(false);
  }, [disabled, open]);

  useEffect(() => {
    const pane = dockRef.current?.closest<HTMLElement>('.document-pane');
    if (!pane) return;
    const measure = () => {
      const rect = pane.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setPaneSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    measure();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || dockRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-command-popup]:popover-open')) return;
      closeDock(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  const style: CSSProperties = {
    ['--pane-footer-height' as string]: `${footerOffset}px`,
    ...(paneSize ? {
      ['--dock-pane-width' as string]: `${paneSize.width}px`,
      ['--dock-pane-height' as string]: `${paneSize.height}px`,
    } : {}),
  };

  return <div
    ref={dockRef}
    className={`floating-action-dock${className ? ` ${className}` : ''}`}
    data-floating-dock-open={open ? 'true' : 'false'}
    data-pinned={pinned ? 'true' : 'false'}
    style={style}
    onPointerEnter={event => {
      if (disabled || event.pointerType !== 'mouse') return;
      clearTimers();
      if (!openRef.current) {
        openTimer.current = setTimeout(() => {
          openTimer.current = null;
          setOpen(true);
        }, 85);
      }
    }}
    onPointerLeave={event => {
      if (event.pointerType !== 'mouse') return;
      clearTimers();
      if (pinnedRef.current || hasOpenSubmenu()) return;
      closeTimer.current = setTimeout(() => {
        closeTimer.current = null;
        if (!pinnedRef.current && !hasOpenSubmenu()) setOpen(false);
      }, 220);
    }}
    onBlur={event => {
      const next = event.relatedTarget as Node | null;
      if (!next || dockRef.current?.contains(next)) return;
      if (next instanceof Element && next.closest('[data-command-popup]:popover-open')) return;
      closeDock(false);
    }}
  >
    <div
      id={id}
      ref={menuRef}
      role="group"
      aria-label={label}
      data-floating-dock-menu=""
      className="floating-dock-menu-wrap"
      hidden={!open}
      onClickCapture={event => {
        const button = (event.target as Element).closest('button');
        if (!button || button.matches('.command-trigger') || button.dataset.keepOpen === 'true') return;
        if (button.closest('[data-command-popup]')) {
          closeDock(true);
          return;
        }
        if (button.closest('[data-floating-dock-menu]') === event.currentTarget) {
          closeDock(true);
        }
      }}
      onKeyDown={event => {
        if (!(event.target instanceof HTMLButtonElement) ||
          event.target.closest('[data-floating-dock-menu]') !== event.currentTarget ||
          event.target.closest('[data-command-popup]') ||
          event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        const buttons = dockButtons(event.currentTarget);
        const index = buttons.indexOf(event.target);
        const last = buttons.length - 1;
        const next: Record<string, number> = {
          ArrowDown: index === last ? 0 : index + 1,
          ArrowUp: index <= 0 ? last : index - 1,
          Home: 0,
          End: last,
        };
        if (buttons[next[event.key]]) {
          event.preventDefault();
          buttons[next[event.key]].focus();
        }
      }}
    >
      <div className="floating-dock-menu command-menu">
        {badge && <div className="floating-dock-badge">{badge}</div>}
        {children}
      </div>
    </div>
    <button
      ref={triggerRef}
      type="button"
      className="floating-dock-trigger"
      disabled={disabled}
      aria-label={label}
      title={title}
      aria-expanded={open}
      aria-controls={id}
      onClick={event => {
        clearTimers();
        if (pinnedRef.current) {
          dismissToolbarMenus();
          closeDock(false);
          return;
        }
        setOpen(true);
        setPinned(true);
        if (event.detail === 0) {
          requestAnimationFrame(() => {
            if (menuRef.current) dockButtons(menuRef.current)[0]?.focus();
          });
        }
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        clearTimers();
        setOpen(true);
        setPinned(true);
        const last = event.key === 'ArrowUp';
        requestAnimationFrame(() => {
          if (menuRef.current) dockButtons(menuRef.current).at(last ? -1 : 0)?.focus();
        });
      }}
    >
      {trigger ?? <MoreHorizontal20Regular />}
    </button>
  </div>;
}
