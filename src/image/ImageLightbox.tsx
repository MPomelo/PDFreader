import { useEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import {
  ArrowRotateClockwise16Regular, Dismiss16Regular, ZoomIn16Regular, ZoomOut16Regular,
} from '@fluentui/react-icons';
import type { Rotation } from './useImageTransform';
import './image.css';

export interface LightboxImage {
  src: string;
  alt?: string;
  title?: string;
}

export function ImageLightbox({ image, onClose }: { image: LightboxImage | null; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState<Rotation>(0);
  const [dragging, setDragging] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);
  const stateRef = useRef({ zoom, offset });
  stateRef.current = { zoom, offset };

  useEffect(() => {
    if (!image) return;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setRotation(0);
    setNatural(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      } else if (event.key === '0' && !event.ctrlKey && !event.metaKey) {
        setZoom(1);
        setOffset({ x: 0, y: 0 });
        setRotation(0);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    };
  }, [image?.src, onClose]);

  if (!image) return null;

  const clampZoom = (value: number) => Math.max(0.5, Math.min(8, value));
  const resetView = () => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setRotation(0);
  };

  const applyZoom = (nextZoom: number, anchor?: { clientX: number; clientY: number; rect: DOMRect }) => {
    const prev = stateRef.current.zoom;
    const clamped = clampZoom(nextZoom);
    setZoom(clamped);
    if (Math.abs(clamped - 1) < 0.01) {
      setOffset({ x: 0, y: 0 });
      return;
    }
    if (anchor && prev > 0) {
      const ratio = clamped / prev;
      const cx = anchor.clientX - (anchor.rect.left + anchor.rect.width / 2);
      const cy = anchor.clientY - (anchor.rect.top + anchor.rect.height / 2);
      setOffset(previous => ({
        x: cx - (cx - previous.x) * ratio,
        y: cy - (cy - previous.y) * ratio,
      }));
    }
  };

  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    applyZoom(stateRef.current.zoom * factor, {
      clientX: event.clientX,
      clientY: event.clientY,
      rect: event.currentTarget.getBoundingClientRect(),
    });
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || stateRef.current.zoom <= 1.01) return;
    if ((event.target as Element).closest('button')) return;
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
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    setOffset({
      x: active.originX + (event.clientX - active.startX),
      y: active.originY + (event.clientY - active.startY),
    });
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
  };

  // 小图在弹窗中按自然比例适度放大（不超过 2 倍且严格贴合视口边界），避免周围留白
  const tightDimensions = (() => {
    if (!natural || !natural.width || !natural.height) return undefined;
    const maxW = Math.max(120, window.innerWidth * 0.92);
    const maxH = Math.max(120, window.innerHeight * 0.9);
    const desiredScale = Math.min(2, maxW / natural.width, maxH / natural.height);
    if (desiredScale <= 1) return undefined;
    return {
      width: Math.round(natural.width * desiredScale),
      height: Math.round(natural.height * desiredScale),
    };
  })();

  const isTransformed = Math.abs(zoom - 1) > 0.01 || rotation !== 0 || offset.x !== 0 || offset.y !== 0;

  return <div
    className="image-lightbox-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={image.alt ? `放大查看图片：${image.alt}` : '放大查看图片'}
    onClick={event => {
      if (event.target === event.currentTarget) onClose();
    }}
  >
    <div
      className="image-lightbox-frame"
      data-zoomed={zoom > 1.01 ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : 'false'}
      onWheel={onWheel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={event => {
        if ((event.target as Element).closest('button')) return;
        if (isTransformed) resetView();
        else applyZoom(2);
      }}
    >
      <img
        className="image-lightbox-img"
        src={image.src}
        alt={image.alt ?? ''}
        title={image.title}
        referrerPolicy="no-referrer"
        style={{
          ...(tightDimensions ? { width: `${tightDimensions.width}px`, height: `${tightDimensions.height}px` } : {}),
          ...(isTransformed ? { transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${zoom}) rotate(${rotation}deg)` } : {}),
        }}
        onLoad={event => {
          const el = event.currentTarget;
          if (el.naturalWidth && el.naturalHeight) {
            setNatural({ width: el.naturalWidth, height: el.naturalHeight });
          }
        }}
      />
      <button
        ref={closeRef}
        type="button"
        className="image-lightbox-close"
        aria-label="关闭放大预览"
        title="关闭 (Esc)"
        onClick={onClose}
      >
        <Dismiss16Regular />
      </button>
      <div className="image-lightbox-controls" role="group" aria-label="图片缩放控制">
        <button type="button" aria-label="缩小" title="缩小" onClick={() => applyZoom(zoom / 1.25)}><ZoomOut16Regular /></button>
        <span>{Math.round(zoom * 100)}%</span>
        <button type="button" aria-label="放大" title="放大" onClick={() => applyZoom(zoom * 1.25)}><ZoomIn16Regular /></button>
        <button type="button" aria-label="向右旋转 90°" title="旋转 90°" onClick={() => setRotation(r => ((r + 90) % 360) as Rotation)}><ArrowRotateClockwise16Regular /></button>
        {isTransformed && <button type="button" aria-label="还原" title="还原 (0)" onClick={resetView}>还原</button>}
      </div>
    </div>
  </div>;
}
