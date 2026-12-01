import { useEffect, useState } from 'react';
import {
  ArrowRotateClockwise20Regular, ArrowUndo20Regular, ArrowRedo20Regular, BookOpen20Regular,
  ChevronLeft20Regular, ChevronRight20Regular, Comment20Regular, Cursor20Regular,
  Edit20Regular, Highlight20Regular, ImageMultiple20Regular, MoreHorizontal20Regular,
  Print20Regular, SaveArrowRight20Regular, ScanText20Regular, TextQuote20Regular,
  TextStrikethrough20Regular, TextT20Regular, TextUnderline20Regular, Translate20Regular,
  Wrench20Regular, ZoomIn20Regular, ZoomOut20Regular,
} from '@fluentui/react-icons';
import type { ReaderAction, ReaderAdapter, ReaderState } from '../reader/ReaderAdapter';
import { DocumentFind } from './DocumentFind';
import { CommandMenu } from './CommandMenu';
import { useToolbarWidth } from './useToolbarWidth';

const moreTools: ReadonlyArray<{ label: string; items: ReadonlyArray<readonly [ReaderAction, string]> }> = [
  { label: '页面', items: [['first-page', '首页'], ['last-page', '末页'], ['rotate-left', '逆时针旋转']] },
  { label: '光标', items: [['cursor-select', '选择文字'], ['cursor-hand', '手形拖动']] },
  { label: '滚动方式', items: [['scroll-page', '逐页滚动'], ['scroll-vertical', '垂直滚动'], ['scroll-horizontal', '水平滚动'], ['scroll-wrapped', '多页滚动']] },
  { label: '页面布局', items: [['spread-none', '单页'], ['spread-odd', '双页（奇数页在左）'], ['spread-even', '双页（偶数页在左）']] },
  { label: '文档', items: [['document-properties', '文档属性']] },
];

export function DocumentToolbar({ reader, findAdapter, keyboardActive, fontSize, busy, right, reading, onExport, onRight, onReading, onCitation, onAction, onPosition, onComment, onComments, onOcr }: { reader: ReaderState | null; findAdapter?: ReaderAdapter; keyboardActive: boolean; fontSize: number; busy: boolean; right: boolean; reading: boolean; onExport: () => void; onRight: () => void; onReading: () => void; onCitation: () => void; onAction: (action: ReaderAction) => void; onPosition: (page: number, zoom?: string) => void; onComment: () => void; onComments: () => void; onOcr?: () => void }) {
  const [page, setPage] = useState('');
  const [toolbar, width] = useToolbarWidth();
  useEffect(() => setPage(reader ? String(reader.page) : ''), [reader?.page, reader?.documentId]);
  const disabled = !reader || busy;
  const extra = fontSize - 12;
  const full = width >= 600 + extra * 22;
  const inlineZoom = width >= 450 + extra * 12;
  const inlinePaging = width >= 235 + extra * 5;
  function commit() { const value = Number(page); if (reader && Number.isSafeInteger(value) && value >= 1 && value <= reader.pages) { if (value !== reader.page) onPosition(value); } else setPage(reader ? String(reader.page) : ''); }
  const zoom = reader?.zoom || 'auto', options = [['auto','自动'],['page-width','适合页宽'],['page-fit','适合页面'],['1','100%'],['1.25','125%'],['1.5','150%'],['2','200%']];
  const exportButton = <button aria-label="导出" disabled={disabled} title="另存带批注的副本 (Ctrl+S)" onClick={onExport}><SaveArrowRight20Regular />导出</button>;
  const previous = <button aria-label="上一页" title="上一页" disabled={disabled || reader?.page === 1} onClick={() => onAction('previous')}><ChevronLeft20Regular /></button>;
  const next = <button aria-label="下一页" title="下一页" disabled={disabled || reader?.page === reader?.pages} onClick={() => onAction('next')}><ChevronRight20Regular /></button>;
  const zoomControls = <div className="toolbar-group zoom-group"><button aria-label="缩小" title="缩小" disabled={disabled} onClick={() => onAction('zoom-out')}><ZoomOut20Regular /></button><select aria-label="缩放" disabled={disabled} value={zoom} onChange={event => { if (reader) onPosition(reader.page, event.target.value); }}>{options.map(([value,label]) => <option key={value} value={value}>{label}</option>)}{!options.some(([value]) => value === zoom) && <option value={zoom}>{Math.round(Number(zoom) * 100)}%</option>}</select><button aria-label="放大" title="放大" disabled={disabled} onClick={() => onAction('zoom-in')}><ZoomIn20Regular /></button></div>;
  const annotationActions = <>
      <CommandMenu label="批注工具" disabled={busy} preserveSelection trigger={<><Highlight20Regular /><span>批注</span></>}>
        <button disabled={disabled} onClick={() => onAction('select')}><Cursor20Regular />选择文字</button>
        <button disabled={disabled} onClick={() => onAction('highlight')}><Highlight20Regular />高亮</button>
        <button disabled={disabled || !reader?.selection} onClick={() => onAction('underline')}><TextUnderline20Regular />下划线</button>
        <button disabled={disabled || !reader?.selection} onClick={() => onAction('strikeout')}><TextStrikethrough20Regular />删除线</button>
        <button disabled={disabled} onClick={() => onAction('text')}><TextT20Regular />添加文本框</button>
        <button disabled={disabled} onClick={() => onAction('ink')}><Edit20Regular />画笔</button>
        <button disabled={disabled || !reader?.selection} onClick={onComment}><Comment20Regular />为选区写注释</button>
        <button disabled={disabled} onClick={onComments}><Comment20Regular />管理批注</button>
        <button disabled={disabled || !reader?.annotationHistory?.undo} onClick={() => onAction('undo')}><ArrowUndo20Regular />撤销</button>
        <button disabled={disabled || !reader?.annotationHistory?.redo} onClick={() => onAction('redo')}><ArrowRedo20Regular />重做</button>
      </CommandMenu>
      <button disabled={disabled} aria-label="翻译侧栏" title="显示译文" aria-pressed={right && !reading} onClick={onRight}><Translate20Regular /><span>翻译</span></button>
      <button disabled={disabled} aria-label="生成引文" title="生成文档引文" onClick={onCitation}><TextQuote20Regular /><span>引文</span></button>
  </>;
  const readingTools = <CommandMenu label="阅读工具" disabled={busy} preserveSelection trigger={<><Wrench20Regular /><span>工具</span></>}>
          {onOcr && <button disabled={disabled} onClick={onOcr}><ScanText20Regular />离线识别当前页</button>}
          <button disabled={disabled} onClick={() => onAction('thumbnails')}><ImageMultiple20Regular />页面缩略图</button>
          <button disabled={disabled} onClick={() => onAction('rotate')}><ArrowRotateClockwise20Regular />旋转页面</button>
          <button disabled={disabled} onClick={() => onAction('print')}><Print20Regular />打印</button>
          <button aria-pressed={reading} onClick={onReading}><BookOpen20Regular />{reading ? '退出专注阅读' : '专注阅读'}</button>
          {!disabled && <CommandMenu label="更多 PDF 工具" popupClassName="command-menu more-pdf-tools" preserveSelection closeParent
            trigger={<><Wrench20Regular />更多 PDF 工具</>}>
            {moreTools.map(group => <section key={group.label} role="group" aria-label={group.label}>
              <p>{group.label}</p>
              {group.items.map(([action, label]) => <button key={action} onClick={() => onAction(action)}>{label}</button>)}
            </section>)}
          </CommandMenu>}
  </CommandMenu>;
  return <div ref={toolbar} role="toolbar" className="document-toolbar" aria-label="文档工具栏">
    {full && <div className="toolbar-group">{exportButton}</div>}
    <div className="toolbar-group paging-group">
      {inlinePaging && previous}
      <label className="page-control"><input aria-label="页码" inputMode="numeric" value={page} disabled={disabled} onChange={event => setPage(event.target.value)} onBlur={commit} onKeyDown={event => { if (event.key === 'Enter') commit(); if (event.key === 'Escape') setPage(reader ? String(reader.page) : ''); }} /><span>/ {reader?.pages || '—'}</span></label>
      {inlinePaging && next}
    </div>
    {inlineZoom && zoomControls}
    <DocumentFind key={reader?.documentId} adapter={findAdapter} result={reader?.find} disabled={disabled} keyboardActive={keyboardActive} />
    {full ? <>
      <div className="toolbar-group">{annotationActions}</div>
      <div className="toolbar-group utilities-group">{readingTools}</div>
    </> : <div className="toolbar-group utilities-group">
      <CommandMenu label="PDF 工具" popupClassName="compact-document-popup" disabled={busy}
        keepOpen preserveSelection trigger={<MoreHorizontal20Regular />}>
        {!inlinePaging && <div className="toolbar-group" role="group" aria-label="翻页">{previous}{next}</div>}
        {!inlineZoom && zoomControls}
        <div className="toolbar-group">{exportButton}{annotationActions}</div>
        <div className="toolbar-group">{readingTools}</div>
      </CommandMenu>
    </div>}
  </div>;
}
