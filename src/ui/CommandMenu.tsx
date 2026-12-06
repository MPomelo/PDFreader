import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

const openPopover = '[data-command-popup]:popover-open';

type FloatingDockController = {
  isOpen: () => boolean;
  close: (restoreFocus: boolean) => void;
};

const floatingDocks = new Set<FloatingDockController>();

export function registerFloatingDock(controller: FloatingDockController) {
  floatingDocks.add(controller);
  return () => { floatingDocks.delete(controller); };
}

export function dismissToolbarMenus() {
  document.querySelectorAll<HTMLElement>(openPopover).forEach(popup => {
    if (popup.matches(openPopover)) popup.hidePopover();
  });
  floatingDocks.forEach(dock => {
    if (dock.isOpen()) dock.close(false);
  });
}

function closePopup(popup: HTMLElement, restoreFocus: boolean) {
  const trigger = popup.previousElementSibling as HTMLButtonElement;
  const hadFocus = popup.contains(document.activeElement);
  popup.hidePopover();
  if (restoreFocus && hadFocus) trigger.focus({ preventScroll: true });
}

export function dismissTopCommandMenu() {
  const popup = Array.from(document.querySelectorAll<HTMLElement>(openPopover)).at(-1);
  if (popup) {
    closePopup(popup, true);
    return true;
  }
  const openDock = Array.from(floatingDocks).reverse().find(dock => dock.isOpen());
  if (openDock) {
    openDock.close(true);
    return true;
  }
  return false;
}

function menuButtons(popup: HTMLElement) {
  return Array.from(popup.querySelectorAll<HTMLButtonElement>('button:enabled')).filter(button =>
    button.closest('[data-command-popup]') === popup && button.getClientRects().length > 0);
}

export function CommandMenu({ label, title = label, trigger, children, className = '', popupClassName = 'command-menu',
  withinColumn = false, preserveSelection = false, keepOpen = false, closeParent = false, disabled = false }: {
  label: string;
  title?: string;
  trigger: ReactNode;
  children: ReactNode;
  className?: string;
  popupClassName?: string;
  withinColumn?: boolean;
  preserveSelection?: boolean;
  keepOpen?: boolean;
  closeParent?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef<'first' | 'last' | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const button = buttonRef.current!;
    const popup = popupRef.current!;
    const column = withinColumn ? button.closest('.column-tabs') : null;
    const grid = column?.closest('.workspace-grid');
    const gap = 4;

    function place() {
      if (!popup.matches(openPopover)) return;
      if (!button.getClientRects().length) {
        closePopup(popup, false);
        return;
      }
      const anchor = button.getBoundingClientRect();
      const pane = column?.getBoundingClientRect();
      const workspace = grid?.getBoundingClientRect();
      const left = Math.max(gap, (pane?.left ?? 0) + gap);
      const right = Math.min(document.documentElement.clientWidth, pane?.right ?? Infinity) - gap;
      popup.style.maxWidth = `${Math.max(0, right - left)}px`;
      const width = popup.offsetWidth;
      const start = button.closest('.activity-rail') ? anchor.right + gap : pane ? anchor.left : anchor.right - width;
      popup.style.left = `${Math.max(left, Math.min(start, right - width))}px`;

      const below = Math.min(document.documentElement.clientHeight, workspace?.bottom ?? Infinity) - anchor.bottom - 2 * gap;
      const above = anchor.top - Math.max(0, workspace?.top ?? 0) - 2 * gap;
      const height = popup.scrollHeight + popup.offsetHeight - popup.clientHeight;
      const flip = below < Math.min(420, height) && above > below;
      popup.style.maxHeight = `${Math.max(0, Math.min(420, flip ? above : below))}px`;
      popup.style.top = `${flip ? anchor.top - gap - popup.offsetHeight : anchor.bottom + gap}px`;
      popup.dataset.positioned = '';
    }

    let resize: ResizeObserver | null = null;
    let listening = false;
    function stopTracking() {
      if (!listening) return;
      listening = false;
      resize?.disconnect();
      resize = null;
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    }
    function startTracking() {
      if (listening) return;
      listening = true;
      resize = new ResizeObserver(place);
      for (const element of [button, popup, column, grid]) if (element) resize.observe(element);
      window.addEventListener('resize', place);
      window.addEventListener('scroll', place, true);
    }

    function toggle() {
      const shown = popup.matches(openPopover);
      setOpen(shown);
      if (shown) {
        place();
        startTracking();
        if (focusOnOpen.current) menuButtons(popup).at(focusOnOpen.current === 'last' ? -1 : 0)?.focus();
      } else {
        stopTracking();
        delete popup.dataset.positioned;
      }
      focusOnOpen.current = null;
    }

    popup.addEventListener('toggle', toggle);
    if (popup.matches(openPopover)) {
      place();
      startTracking();
    }
    return () => {
      stopTracking();
      popup.removeEventListener('toggle', toggle);
    };
  }, [withinColumn]);

  return <div className={`toolbar-menu ${className}`}>
    <button type="button" className="command-trigger" ref={buttonRef} popoverTarget={id} disabled={disabled}
      aria-label={label} title={title} aria-expanded={open} aria-controls={id}
      onMouseDown={event => { if (preserveSelection && event.button === 0) event.preventDefault(); }}
      onClick={event => { if (event.detail === 0) focusOnOpen.current ??= 'first'; }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
        event.preventDefault();
        const popup = popupRef.current!;
        const last = event.key === 'ArrowUp';
        if (popup.matches(openPopover)) menuButtons(popup).at(last ? -1 : 0)?.focus();
        else {
          focusOnOpen.current = last ? 'last' : 'first';
          event.currentTarget.click();
        }
      }}>{trigger}</button>
    <div id={id} ref={popupRef} role="group" aria-label={label} popover="auto" data-command-popup=""
      className={`command-popup ${popupClassName}`} onBlur={event => {
        const popup = event.currentTarget;
        if (event.relatedTarget && !popup.parentElement?.contains(event.relatedTarget) && popup.matches(openPopover)) closePopup(popup, false);
      }} onMouseDown={event => {
        if (preserveSelection && event.button === 0 && (event.target as Element).closest('button')) event.preventDefault();
      }} onClickCapture={event => {
        const popup = event.currentTarget;
        const button = (event.target as Element).closest('button');
        if (keepOpen || !button || button.matches('.command-trigger') || button.closest('[data-command-popup]') !== popup || !popup.matches(openPopover)) return;
        closePopup(popup, true);
        const parent = popup.parentElement?.closest<HTMLElement>(openPopover);
        if (closeParent && parent) closePopup(parent, true);
      }} onKeyDown={event => {
        if (!(event.target instanceof HTMLButtonElement) || event.target.closest('[data-command-popup]') !== event.currentTarget ||
          event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        const buttons = menuButtons(event.currentTarget);
        const index = buttons.indexOf(event.target);
        const last = buttons.length - 1;
        const next: Record<string, number> = { ArrowDown: index === last ? 0 : index + 1, ArrowUp: index <= 0 ? last : index - 1, Home: 0, End: last };
        if (!buttons[next[event.key]]) return;
        event.preventDefault();
        buttons[next[event.key]].focus();
      }}>{children}</div>
  </div>;
}
