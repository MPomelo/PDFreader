import { useCallback, useRef, useState, type PointerEvent, type WheelEvent } from 'react';

export type Rotation = 0 | 90 | 180 | 270;

export type ImageTransformOptions = {
  minScale?: number;
  maxScale?: number;
  /** 返回当前视口内“适应窗口”时的基准缩放倍率（自然像素 -> 屏幕 CSS 像素） */
  getFitScale: () => number;
  /** 可选：限制是否允许开始拖拽（例如 Lightbox 仅放大后允许拖拽） */
  canDrag?: (scale: number) => boolean;
  /** 可选：缩放回到 1 时是否自动归零偏移 */
  resetOffsetAtUnit?: boolean;
};

export function useImageTransform({
  minScale = 0.05,
  maxScale = 16,
  getFitScale,
  canDrag,
  resetOffsetAtUnit = false,
}: ImageTransformOptions) {
  const [fitMode, setFitMode] = useState(true);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState<Rotation>(0);
  const [pixelated, setPixelated] = useState(false);
  const [dragging, setDragging] = useState(false);

  const stateRef = useRef({ fitMode, scale, offset });
  stateRef.current = { fitMode, scale, offset };
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);
  const dragFrameRef = useRef(0);
  const pendingOffsetRef = useRef<{ x: number; y: number } | null>(null);

  const clampScale = useCallback((value: number) => Math.max(minScale, Math.min(maxScale, value)), [minScale, maxScale]);

  const effectiveScale = fitMode ? getFitScale() : scale;

  const setZoom = useCallback((nextScale: number, anchor?: { clientX: number; clientY: number; rect: DOMRect }) => {
    const currentFit = getFitScale();
    const prevScale = stateRef.current.fitMode ? currentFit : stateRef.current.scale;
    const clamped = clampScale(nextScale);
    setFitMode(false);
    setScale(clamped);
    if (resetOffsetAtUnit && Math.abs(clamped - 1) < 0.01) {
      setOffset({ x: 0, y: 0 });
      return;
    }
    if (anchor && prevScale > 0) {
      const ratio = clamped / prevScale;
      const cx = anchor.clientX - (anchor.rect.left + anchor.rect.width / 2);
      const cy = anchor.clientY - (anchor.rect.top + anchor.rect.height / 2);
      setOffset(previous => ({
        x: cx - (cx - previous.x) * ratio,
        y: cy - (cy - previous.y) * ratio,
      }));
    }
  }, [clampScale, getFitScale, resetOffsetAtUnit]);

  const zoomIn = useCallback(() => {
    const base = stateRef.current.fitMode ? getFitScale() : stateRef.current.scale;
    setZoom(base * 1.25);
  }, [getFitScale, setZoom]);

  const zoomOut = useCallback(() => {
    const base = stateRef.current.fitMode ? getFitScale() : stateRef.current.scale;
    setZoom(base / 1.25);
  }, [getFitScale, setZoom]);

  const fit = useCallback(() => {
    setFitMode(true);
    setScale(getFitScale());
    setOffset({ x: 0, y: 0 });
  }, [getFitScale]);

  const actualSize = useCallback(() => {
    setFitMode(false);
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const rotateRight = useCallback(() => {
    setRotation(prev => ((prev + 90) % 360) as Rotation);
    setOffset({ x: 0, y: 0 });
  }, []);

  const rotateLeft = useCallback(() => {
    setRotation(prev => ((prev + 270) % 360) as Rotation);
    setOffset({ x: 0, y: 0 });
  }, []);

  const togglePixelated = useCallback(() => {
    setPixelated(prev => !prev);
  }, []);

  const reset = useCallback(() => {
    setFitMode(true);
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setRotation(0);
    setPixelated(false);
  }, []);

  const onWheel = useCallback((event: WheelEvent<HTMLElement>) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    const base = stateRef.current.fitMode ? getFitScale() : stateRef.current.scale;
    setZoom(base * factor, {
      clientX: event.clientX,
      clientY: event.clientY,
      rect: event.currentTarget.getBoundingClientRect(),
    });
  }, [getFitScale, setZoom]);

  const onPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element).closest('.floating-action-dock, button')) return;
    const currentScale = stateRef.current.fitMode ? getFitScale() : stateRef.current.scale;
    if (canDrag && !canDrag(currentScale)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: stateRef.current.offset.x,
      originY: stateRef.current.offset.y,
    };
    setDragging(true);
  }, [canDrag, getFitScale]);

  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    pendingOffsetRef.current = {
      x: active.originX + (event.clientX - active.startX),
      y: active.originY + (event.clientY - active.startY),
    };
    if (!dragFrameRef.current) {
      dragFrameRef.current = requestAnimationFrame(() => {
        dragFrameRef.current = 0;
        if (pendingOffsetRef.current) {
          setOffset(pendingOffsetRef.current);
          pendingOffsetRef.current = null;
        }
      });
    }
  }, []);

  const endDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (dragFrameRef.current) {
      cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = 0;
    }
    if (pendingOffsetRef.current) {
      setOffset(pendingOffsetRef.current);
      pendingOffsetRef.current = null;
    }
    setDragging(false);
  }, []);

  return {
    fitMode,
    scale: effectiveScale,
    offset,
    rotation,
    pixelated,
    dragging,
    setZoom,
    zoomIn,
    zoomOut,
    fit,
    actualSize,
    rotateLeft,
    rotateRight,
    togglePixelated,
    reset,
    onWheel,
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
  };
}
