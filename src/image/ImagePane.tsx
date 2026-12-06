import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import {
  ArrowRotateClockwise16Regular, ArrowRotateCounterclockwiseRegular, ChevronLeft16Regular, ChevronRight16Regular,
  Copy16Regular, FullScreenMaximize16Regular, ScanText16Regular, ZoomIn16Regular, ZoomOut16Regular,
} from '@fluentui/react-icons';
import { FloatingActionDock } from '../ui/FloatingActionDock';
import type { DocumentCommandHandle } from '../workspace/document-commands';
import {
  copyImageElementToClipboard, formatFileSize, isLargeImage, loadImageBlobUrl, rasterizeImageElementForOcr,
  type ImageTab,
} from './image';
import { useImageTransform, type Rotation } from './useImageTransform';
import './image.css';

export interface ImageOcrTarget {
  name: string;
  subtitle: string;
  raster: (maxDimension: number, id: string) => Promise<{ pixels: Uint8Array; width: number; height: number }>;
}

export function ImagePane({
  tab,
  active,
  busy,
  registerCommand,
  onDimensions,
  onOcr,
  onCopy,
  onError,
  onClose,
}: {
  tab: ImageTab;
  active: boolean;
  busy: boolean;
  registerCommand: (id: string, handle: DocumentCommandHandle | null) => void;
  onDimensions?: (id: string, width: number, height: number) => void;
  onOcr?: (target: ImageOcrTarget) => void;
  onCopy: (message: string) => void;
  onError: (message: string) => void;
  onClose: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [page, setPage] = useState(0);
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(tab.error ?? '');
  const [natural, setNatural] = useState({ width: tab.width, height: tab.height });
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });

  const naturalRef = useRef(natural);
  naturalRef.current = natural;
  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;
  const rotationRef = useRef<Rotation>(0);

  const getFitScale = useCallback(() => {
    const { width: sw, height: sh } = stageSizeRef.current;
    const { width: nw, height: nh } = naturalRef.current;
    if (!sw || !sh || !nw || !nh) return 1;
    const quarter = rotationRef.current === 90 || rotationRef.current === 270;
    const rw = quarter ? nh : nw;
    const rh = quarter ? nw : nh;
    const pad = 28;
    const scale = Math.min((sw - pad) / rw, (sh - pad) / rh, 1);
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
  }, []);

  const transform = useImageTransform({ getFitScale });
  rotationRef.current = transform.rotation;

  const zoomActions = useRef({ zoomIn: transform.zoomIn, zoomOut: transform.zoomOut, fit: transform.fit });
  zoomActions.current = { zoomIn: transform.zoomIn, zoomOut: transform.zoomOut, fit: transform.fit };

  useEffect(() => {
    registerCommand(tab.id, {
      zoom(command) {
        if (command === 'zoom-in') zoomActions.current.zoomIn();
        else if (command === 'zoom-out') zoomActions.current.zoomOut();
        else zoomActions.current.fit();
      },
    });
    return () => registerCommand(tab.id, null);
  }, [tab.id, registerCommand]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      const rect = stage.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    measure();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    // 非激活的大型图片释放 Blob URL 以降低多标签内存峰值，切回时自动重新载入
    const revoke = (target: string) => { if (target.startsWith('blob:')) URL.revokeObjectURL(target); };
    if (!active && isLargeImage(tab)) {
      setUrl(previous => {
        if (previous) revoke(previous);
        return '';
      });
      return;
    }
    let cancelled = false;
    let createdUrl = '';
    setLoading(true);
    setLoadError('');
    void loadImageBlobUrl(tab, page)
      .then(nextUrl => {
        if (cancelled) {
          revoke(nextUrl);
          return;
        }
        createdUrl = nextUrl;
        setUrl(previous => {
          if (previous) revoke(previous);
          return nextUrl;
        });
      })
      .catch(error => {
        if (!cancelled) {
          setLoading(false);
          setLoadError(String(error));
        }
      });
    return () => {
      cancelled = true;
      if (createdUrl) revoke(createdUrl);
    };
  }, [tab.id, tab.path, tab.file, tab.needsTranscode, page, active]);

  const percent = Math.round(transform.scale * 100);
  const displayWidth = natural.width || tab.width;
  const displayHeight = natural.height || tab.height;
  const canOcr = isTauri() && !!onOcr && !!url && !loading && !loadError;

  const handleCopyImage = () => {
    const img = imgRef.current;
    if (!img) return;
    void copyImageElementToClipboard(img).then(
      () => onCopy('已复制图片到剪贴板'),
      error => onError(String(error)),
    );
  };

  const handleOcr = () => {
    const img = imgRef.current;
    if (!img || !onOcr) return;
    const currentRotation = transform.rotation;
    const pageLabel = tab.pageCount > 1 ? ` · 第 ${page + 1}/${tab.pageCount} 页` : '';
    onOcr({
      name: tab.name,
      subtitle: `${tab.name}${pageLabel}`,
      raster: maxDimension => rasterizeImageElementForOcr(img, currentRotation, maxDimension),
    });
  };

  return <div
    id={'document-pane-' + tab.id}
    className="document-pane image-pane"
    data-active={active}
    role="tabpanel"
    aria-labelledby={'document-tab-' + tab.id}
    aria-hidden={!active}
    inert={!active}
  >
    <div
      ref={stageRef}
      className="image-stage"
      data-dragging={transform.dragging ? 'true' : 'false'}
      onWheel={transform.onWheel}
      onPointerDown={transform.onPointerDown}
      onPointerMove={transform.onPointerMove}
      onPointerUp={transform.onPointerUp}
      onPointerCancel={transform.onPointerCancel}
      onDoubleClick={event => {
        if ((event.target as Element).closest('.floating-action-dock')) return;
        if (transform.fitMode) transform.actualSize();
        else transform.fit();
      }}
    >
      {url && !loadError && <img
        ref={imgRef}
        className="image-stage-img"
        src={url}
        alt={tab.name}
        data-pixelated={transform.pixelated ? 'true' : 'false'}
        style={{
          transform: `translate3d(${transform.offset.x}px, ${transform.offset.y}px, 0) scale(${transform.scale}) rotate(${transform.rotation}deg)`,
        }}
        onLoad={event => {
          const el = event.currentTarget;
          const nw = el.naturalWidth;
          const nh = el.naturalHeight;
          setNatural({ width: nw, height: nh });
          setLoading(false);
          if (nw && nh && (nw !== tab.width || nh !== tab.height)) {
            onDimensions?.(tab.id, nw, nh);
          }
        }}
        onError={() => {
          setLoading(false);
          setLoadError(`无法解码图片：${tab.name}`);
        }}
      />}
      {loading && !loadError && <div className="loading" role="status">正在加载 {tab.name}…</div>}
      {loadError && <div className="document-error" role="alert">
        <h2>图片无法打开</h2>
        <p>{loadError}</p>
        <button type="button" onClick={onClose}>关闭此标签</button>
      </div>}
    </div>
    <FloatingActionDock
      label="图片查看操作"
      disabled={busy}
      badge={<div className="floating-dock-meta">
        <strong>{tab.format}{tab.pageCount > 1 ? ` · 第 ${page + 1}/${tab.pageCount} 页` : ''}</strong>
        <span>{displayWidth && displayHeight ? `${displayWidth} × ${displayHeight}` : '尺寸读取中'} · {formatFileSize(tab.fileSize)} · {percent}%</span>
      </div>}
    >
      <div className="floating-dock-row" role="group" aria-label="缩放">
        <button type="button" disabled={busy || !url} data-keep-open="true" onClick={transform.zoomIn}><ZoomIn16Regular />放大</button>
        <button type="button" disabled={busy || !url} data-keep-open="true" onClick={transform.zoomOut}><ZoomOut16Regular />缩小</button>
        <button type="button" disabled={busy || !url} aria-pressed={transform.fitMode} onClick={transform.fit}><FullScreenMaximize16Regular />适应窗口</button>
        <button type="button" disabled={busy || !url} aria-pressed={!transform.fitMode && Math.abs(transform.scale - 1) < 0.01} onClick={transform.actualSize}>1:1 实际</button>
      </div>
      <section aria-label="方向与显示">
        <div className="floating-dock-row">
          <button type="button" disabled={busy || !url} data-keep-open="true" onClick={transform.rotateLeft}><ArrowRotateCounterclockwiseRegular />左旋 90°</button>
          <button type="button" disabled={busy || !url} data-keep-open="true" onClick={transform.rotateRight}><ArrowRotateClockwise16Regular />右旋 90°</button>
        </div>
        <button type="button" disabled={busy || !url} aria-pressed={transform.pixelated} onClick={transform.togglePixelated}>像素清晰模式</button>
      </section>
      {tab.pageCount > 1 && <section aria-label="多页切换">
        <div className="floating-dock-row">
          <button type="button" disabled={busy || page <= 0} data-keep-open="true" onClick={() => setPage(p => Math.max(0, p - 1))}><ChevronLeft16Regular />上一页</button>
          <button type="button" disabled={busy || page >= tab.pageCount - 1} data-keep-open="true" onClick={() => setPage(p => Math.min(tab.pageCount - 1, p + 1))}>下一页<ChevronRight16Regular /></button>
        </div>
      </section>}
      <section aria-label="实用操作">
        <button type="button" disabled={busy || !url || !!loadError} onClick={handleCopyImage}><Copy16Regular />复制图片</button>
        {canOcr && <button type="button" disabled={busy} onClick={handleOcr}><ScanText16Regular />离线识别文字 (OCR)</button>}
      </section>
    </FloatingActionDock>
  </div>;
}
