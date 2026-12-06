import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRotateClockwise16Regular, Dismiss16Regular, ZoomIn16Regular, ZoomOut16Regular,
} from '@fluentui/react-icons';
import { useImageTransform } from './useImageTransform';
import './image.css';

export interface LightboxImage {
  src: string;
  alt?: string;
  title?: string;
}

const unitScale = () => 1;
const allowZoomedDrag = (scale: number) => scale > 1.01;

export function ImageLightbox({ image, onClose }: { image: LightboxImage | null; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);

  const transform = useImageTransform({
    minScale: 0.5,
    maxScale: 8,
    getFitScale: unitScale,
    canDrag: allowZoomedDrag,
    resetOffsetAtUnit: true,
  });
  const resetView = useCallback(() => transform.reset(), [transform.reset]);

  useEffect(() => {
    if (!image) return;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    resetView();
    setNatural(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      } else if (event.key === '0' && !event.ctrlKey && !event.metaKey) {
        resetView();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    };
  }, [image?.src, onClose, resetView]);

  if (!image) return null;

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

  const { scale: zoom, offset, rotation, dragging } = transform;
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
      onWheel={transform.onWheel}
      onPointerDown={transform.onPointerDown}
      onPointerMove={transform.onPointerMove}
      onPointerUp={transform.onPointerUp}
      onPointerCancel={transform.onPointerCancel}
      onDoubleClick={event => {
        if ((event.target as Element).closest('button')) return;
        if (isTransformed) resetView();
        else transform.setZoom(2);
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
        <button type="button" aria-label="缩小" title="缩小" onClick={transform.zoomOut}><ZoomOut16Regular /></button>
        <span>{Math.round(zoom * 100)}%</span>
        <button type="button" aria-label="放大" title="放大" onClick={transform.zoomIn}><ZoomIn16Regular /></button>
        <button type="button" aria-label="向右旋转 90°" title="旋转 90°" onClick={transform.rotateRight}><ArrowRotateClockwise16Regular /></button>
        {isTransformed && <button type="button" aria-label="还原" title="还原 (0)" onClick={resetView}>还原</button>}
      </div>
    </div>
  </div>;
}
