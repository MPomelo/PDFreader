import { useEffect, useRef, useState } from 'react';
import type { AnnotationWorkspace, ReaderAdapter, ReaderState } from './ReaderAdapter';

function Thumbnail({ reader, page, current, marked, adapter, onSelect }: {
  reader: string; page: number; current: boolean; marked: boolean; adapter: ReaderAdapter; onSelect: () => void;
}) {
  const tile = useRef<HTMLButtonElement>(null);
  const [src, setSrc] = useState('');
  useEffect(() => {
    const element = tile.current;
    if (!element) return;
    let disposed = false;
    let url = '';
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void adapter.thumbnail(page).then(blob => {
        if (disposed || !blob) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      }).catch(() => {});
    }, { root: element.closest('.navigation'), rootMargin: '180px' });
    setSrc('');
    observer.observe(element);
    return () => {
      disposed = true;
      observer.disconnect();
      if (url) URL.revokeObjectURL(url);
    };
  }, [adapter, page, reader]);
  return <button ref={tile} className="page-thumbnail" type="button" aria-label={'第 ' + page + ' 页'}
    aria-current={current ? 'page' : undefined} onClick={onSelect}>
    <span className="thumbnail-sheet">{src && <img src={src} alt="" />}</span>
    <span>{page}</span>
    {marked && <span className="dirty-dot" role="img" aria-label="此页有批注" />}
  </button>;
}

export function PageThumbnails({ reader, adapter, annotations, onSelect }: {
  reader: ReaderState | null; adapter?: ReaderAdapter; annotations?: AnnotationWorkspace;
  onSelect: (page: number) => void;
}) {
  if (!reader || !adapter) return <p className="muted">打开 PDF 后查看页面缩略图。</p>;
  return <div className="page-thumbnails" aria-label="PDF 页面缩略图">
    {Array.from({ length: reader.pages }, (_, index) => {
      const page = index + 1;
      const marked = annotations?.entries.some(item => page >= item.page && page <= (item.lastPage ?? item.page)) ?? false;
      return <Thumbnail key={page} reader={reader.documentId} adapter={adapter} page={page} current={page === reader.page}
        marked={marked} onSelect={() => onSelect(page)} />;
    })}
  </div>;
}
