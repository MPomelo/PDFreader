import { useEffect, useRef } from 'react';
import { DEFAULT_WIDTHS, MIN_LEFT_WIDTH } from './panel-widths';
import { dismissToolbarMenus } from './CommandMenu';
export function ResizeHandle({
  side, width, max, min, defaultWidth, label, controlsId, onResize, disabled = false,
}: {
  side: 'left' | 'right'; width: number; max: number; min?: number; defaultWidth?: number; label?: string; controlsId?: string;
  onResize: (width: number) => void; disabled?: boolean;
}) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const direction = side === 'left' ? 1 : -1;
  const minWidth = min ?? (side === 'left' ? MIN_LEFT_WIDTH : 280);
  const resetWidth = defaultWidth ?? DEFAULT_WIDTHS[side];
  function finish() { drag.current = null; document.documentElement.classList.remove('resizing-panels'); }
  useEffect(() => () => { if (drag.current) finish(); }, []);
  return <div className={`resize-handle resize-${side}`} role="separator" tabIndex={disabled ? -1 : 0} aria-orientation="vertical" aria-disabled={disabled || undefined}
    aria-label={label ?? (side === 'left' ? '调整左侧栏宽度' : '调整右侧栏宽度')} aria-controls={controlsId ?? (side === 'left' ? 'left-panel' : 'translation-panel')}
    aria-valuenow={Math.round(width)} aria-valuemin={minWidth} aria-valuemax={Math.floor(max)}
    title="拖动调整宽度；方向键微调；双击恢复默认宽度"
    onPointerDown={event => {
      if (disabled || event.button !== 0 || drag.current) return;
      event.preventDefault();
      dismissToolbarMenus();
      event.currentTarget.focus({ preventScroll: true });
      drag.current = { x: event.clientX, width };
      event.currentTarget.setPointerCapture(event.pointerId);
      document.documentElement.classList.add('resizing-panels');
    }}
    onPointerMove={event => { if (!disabled && drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) onResize(drag.current.width + direction * (event.clientX - drag.current.x)); }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onDoubleClick={() => { if (!disabled) onResize(resetWidth); }}
    onKeyDown={event => {
      if (disabled || drag.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); onResize(width + (event.key === 'ArrowRight' ? 1 : -1) * direction * (event.shiftKey ? 50 : 20)); }
      else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); onResize(event.key === 'Home' ? resetWidth : max); }
    }} />;
}
