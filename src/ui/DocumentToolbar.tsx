import { useEffect, useId, useState } from 'react';
import {
  ArrowRotateClockwise16Regular, ArrowRotateCounterclockwiseRegular, ArrowUndo16Regular, ArrowRedo16Regular,
  BookOpen16Regular, ChevronDown16Regular, ChevronLeft16Regular, ChevronRight16Regular, ChevronUp16Regular,
  ChatBubblesQuestion20Regular, Comment20Regular, Cursor16Regular, Document16Regular, HandLeft16Regular,
  Highlight20Regular, InkingTool20Regular, MoreHorizontal20Regular, Print20Regular, SaveArrowRight20Regular,
  ScanText20Regular, TextQuote20Regular, TextStrikethrough20Regular, TextT20Regular, TextUnderline20Regular,
  Translate20Regular, ZoomIn16Regular, ZoomOut16Regular,
} from '@fluentui/react-icons';
import type { ReaderAction, ReaderAdapter, ReaderState, ZoomChange } from '../reader/ReaderAdapter';
import type { Density } from './appearance';
import type { ScrollbarMode } from '../local/repository';
import { DocumentFind } from './DocumentFind';
import { CommandMenu } from './CommandMenu';
import { isImeComposing } from './format';
import { ScrollbarMenu } from './WorkspaceRail';
import { useToolbarWidth } from './useToolbarWidth';

const zoomOptions = [['auto', '自动'], ['page-width', '适合页宽'], ['page-fit', '适合页面'], ['page-actual', '实际大小'],
  ['1', '100%'], ['1.25', '125%'], ['1.5', '150%'], ['2', '200%']];
const minZoom = 10, maxZoom = 200;

function parseZoomPercent(value: string) {
  const match = /^(\d+)\s*%?$/.exec(value.trim());
  const percent = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(percent) ? percent : null;
}
const highlightColors = [
  ['暖黄', '#FDE047'], ['薄荷绿', '#86EFAC'], ['晴空蓝', '#93C5FD'], ['樱花粉', '#F9A8D4'], ['淡紫', '#D8B4FE'],
];
const moreView: ReadonlyArray<[ReaderAction, string]> = [
  ['first-page', '首页'], ['last-page', '末页'], ['scroll-page', '逐页滚动'], ['scroll-horizontal', '水平滚动'],
  ['scroll-wrapped', '多页滚动'], ['spread-even', '双页（偶数页在左）'],
];

export function DocumentToolbar({ reader, findAdapter, keyboardActive, fontSize, density, busy, right, chatOpen, ocrOpen, citationOpen, reading,
  collapsed, scrollbarMode, onCollapse, onExport, onRight, onReading, onCitation, onAsk, onAction,
  onPosition, onZoom, onComment, onComments, onOcr, onScrollbar, onHighlightColor }: {
  reader: ReaderState | null; findAdapter?: ReaderAdapter; keyboardActive: boolean; fontSize: number; density: Density;
  busy: boolean; right: boolean; chatOpen: boolean; ocrOpen: boolean; citationOpen: boolean; reading: boolean; collapsed: boolean; scrollbarMode: ScrollbarMode;
  onCollapse: () => void; onExport: () => void; onRight: () => void; onReading: () => void;
  onCitation: () => void; onAsk: () => void; onAction: (action: ReaderAction) => void;
  onPosition: (page: number) => void; onZoom: (change: ZoomChange) => void; onComment: () => void; onComments: () => void;
  onOcr?: () => void; onScrollbar: (mode: ScrollbarMode) => void; onHighlightColor: (color: string) => void;
}) {
  const [page, setPage] = useState('');
  const [pageError, setPageError] = useState('');
  const [zoomDraft, setZoomDraft] = useState<string | null>(null);
  const [zoomError, setZoomError] = useState(false);
  const zoomErrorId = useId();
  const [toolbar, width] = useToolbarWidth();
  useEffect(() => { setPage(reader ? String(reader.page) : ''); setPageError(''); }, [reader?.page, reader?.documentId]);
  useEffect(() => { setZoomDraft(null); setZoomError(false); }, [reader?.documentId]);
  const available = width - (fontSize - 12) * 15;
  const wide = available >= 820 && density === 'standard' && !reading;
  const inlineZoom = available >= 430 || reading;
  const inlineCursor = available >= 520 && !reading;
  const inlineZoomButtons = available >= 600 || reading;
  const inlineResearch = wide || available >= 900 && !reading;
  const labelled = available >= 620 && !reading;
  const disabled = !reader || busy;
  const isHighlight = reader?.annotationMode === 'highlight';
  const ink = reader?.highlightColor ?? highlightColors[0][1];
  const zoom = reader?.zoom || 'auto';
  const zoomPercent = reader?.zoomPercent ?? 100;
  const zoomTo = (value: string) => onZoom({ value });
  const zoomToPercent = (value: number) => zoomTo(String(Math.max(minZoom, Math.min(maxZoom, value)) / 100));
  const resetZoomInput = () => { setZoomDraft(null); setZoomError(false); };
  const commit = () => {
    const value = Number(page);
    if (!reader) return;
    if (!Number.isSafeInteger(value) || value < 1 || value > reader.pages) {
      setPageError('请输入 1 至 ' + reader.pages + ' 的页码');
      setPage(String(reader.page));
    } else {
      setPageError('');
      if (value !== reader.page) onPosition(value);
    }
  };
  const cursor = <div className="pdf-view-pair" role="group" aria-label="光标">
    <button type="button" aria-label="选择文字" title="选择文字" aria-pressed={reader?.cursor !== 'hand'} disabled={disabled}
      onClick={() => onAction('cursor-select')}><Cursor16Regular />{wide && <span>选择</span>}</button>
    <button type="button" aria-label="手形拖动" title="手形拖动" aria-pressed={reader?.cursor === 'hand'} disabled={disabled}
      onClick={() => onAction('cursor-hand')}><HandLeft16Regular />{wide && <span>手形</span>}</button>
  </div>;
  const zoomControl = <div className="pdf-zoom-control">
    <input className="pdf-zoom-input" aria-label="缩放百分比" inputMode="numeric" disabled={disabled}
      data-editing={zoomDraft !== null || undefined}
      aria-invalid={zoomError || undefined} aria-describedby={zoomError ? zoomErrorId : undefined}
      value={zoomDraft ?? (reader ? `${zoomPercent}%` : '')}
      onFocus={event => event.currentTarget.select()}
      onBlur={resetZoomInput}
      onChange={event => { setZoomDraft(event.target.value); setZoomError(false); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation();
          resetZoomInput();
        } else if (event.key === 'Enter' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          const percent = zoomDraft === null ? null : parseZoomPercent(zoomDraft);
          if (zoomDraft !== null && percent === null) { setZoomError(true); return; }
          if (event.key === 'Enter') {
            if (percent !== null) zoomToPercent(percent);
          } else {
            const step = event.key === 'ArrowUp' ? 1 : -1;
            if (percent === null) onZoom({ step });
            else zoomToPercent(percent + step);
          }
          resetZoomInput();
        }
      }} />
    <select className="pdf-zoom-select" aria-label="缩放" title="缩放预设" disabled={disabled} value={zoom}
      onChange={event => zoomTo(event.target.value)}>
      {zoomOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      {!zoomOptions.some(([value]) => value === zoom) && <option value={zoom}>自定义</option>}
    </select>
    {zoomError && <span className="page-error" id={zoomErrorId} role="status">请输入整数百分比</span>}
  </div>;
  const pageView = <div className="pdf-view-pair" role="group" aria-label="页面布局">
    <button aria-label="单页" title="单页" aria-pressed={!reader?.spreadMode} disabled={disabled} onClick={() => onAction('spread-none')}><Document16Regular /><span>单页</span></button>
    <button aria-label="双页" title="双页" aria-pressed={!!reader?.spreadMode} disabled={disabled} onClick={() => onAction('spread-odd')}><BookOpen16Regular /><span>双页</span></button>
  </div>;
  const presets = <div className="pdf-preset-row" role="group" aria-label="页面缩放及旋转">
    <button title="实际大小" aria-pressed={zoom === 'page-actual'} disabled={disabled} onClick={() => zoomTo('page-actual')}>1:1</button>
    <button title="适合页面" aria-pressed={zoom === 'page-fit'} disabled={disabled} onClick={() => zoomTo('page-fit')}>整页</button>
    <button title="适合页宽" aria-pressed={zoom === 'page-width'} disabled={disabled} onClick={() => zoomTo('page-width')}>页宽</button>
    <button aria-label="逆时针旋转" title="逆时针旋转" disabled={disabled} onClick={() => onAction('rotate-left')}><ArrowRotateCounterclockwiseRegular /></button>
    <button aria-label="顺时针旋转" title="顺时针旋转" disabled={disabled} onClick={() => onAction('rotate')}><ArrowRotateClockwise16Regular /></button>
  </div>;
  const highlight = <div className="highlight-split" role="group" aria-label="高亮">
    <button aria-label="持续高亮" title={isHighlight ? '退出持续高亮 (Esc)' : '持续高亮'} aria-pressed={isHighlight} disabled={disabled}
      onMouseDown={event => { if (event.button === 0) event.preventDefault(); }} onClick={() => onAction('toggle-highlight')}>
      <span className="highlight-tool-icon"><Highlight20Regular /><i style={{ background: ink }} /></span>{labelled && <span>高亮</span>}
    </button>
    <CommandMenu label="批注工具" disabled={disabled} preserveSelection popupClassName="command-menu annotation-tool-popup" trigger={<ChevronDown16Regular />}>
      <div className="ink-swatches" role="group" aria-label="高亮颜色">
        {highlightColors.map(([label, color]) => <button type="button" key={color} title={label} aria-label={label}
          aria-pressed={ink.toUpperCase() === color} onClick={() => onHighlightColor(color)}><i style={{ background: color }} /></button>)}
      </div>
      <section aria-label="文字标记"><p>文字标记</p>
        <button aria-pressed={isHighlight} onClick={() => onAction('toggle-highlight')}><Highlight20Regular />持续高亮</button>
        <button onClick={() => onAction('select')}><Cursor16Regular />选择文字</button>
        <button disabled={!reader?.selection} onClick={() => onAction('underline')}><TextUnderline20Regular />下划线</button>
        <button disabled={!reader?.selection} onClick={() => onAction('strikeout')}><TextStrikethrough20Regular />删除线</button>
        <button disabled={!reader?.selection} onClick={onComment}><Comment20Regular />为选区写注释</button>
        {!reader?.selection && <p className="muted">请先选中文字以使用选区工具</p>}
      </section>
      <section aria-label="页面标注"><p>页面标注</p>
        <button aria-pressed={reader?.annotationMode === 'text'} onClick={() => onAction('text')}><TextT20Regular />添加文本框</button>
        <button aria-pressed={reader?.annotationMode === 'ink'} onClick={() => onAction('ink')}><InkingTool20Regular />自由画笔</button>
      </section>
      <section aria-label="管理与历史">
        <button onClick={onComments}><Comment20Regular />管理批注</button>
        <button disabled={!reader?.annotationHistory?.undo} onClick={() => onAction('undo')}><ArrowUndo16Regular />撤销<kbd>Ctrl+Z</kbd></button>
        <button disabled={!reader?.annotationHistory?.redo} onClick={() => onAction('redo')}><ArrowRedo16Regular />重做<kbd>Ctrl+Y</kbd></button>
      </section>
    </CommandMenu>
  </div>;
  return <div ref={toolbar} role="toolbar" className="document-toolbar pdf-toolbar" aria-label="文档工具栏"
    data-wide={wide} data-reading={reading} data-collapsed={collapsed && !reading}>
    {inlineCursor && <div className="toolbar-group pdf-cursor-group">{cursor}</div>}
    <div className="toolbar-group paging-group">
      <button aria-label="上一页" title="上一页" disabled={disabled || reader?.page === 1} onClick={() => onAction('previous')}><ChevronLeft16Regular /></button>
      <label className="page-control"><input aria-label="页码" aria-invalid={pageError ? true : undefined} inputMode="numeric" value={page}
        disabled={disabled} onChange={event => { setPage(event.target.value); setPageError(''); }} onBlur={commit}
        onKeyDown={event => {
          if (isImeComposing(event)) return;
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape') { event.stopPropagation(); setPageError(''); setPage(reader ? String(reader.page) : ''); }
        }} /><span>/ {reader?.pages || '—'}</span></label>
      <button aria-label="下一页" title="下一页" disabled={disabled || reader?.page === reader?.pages} onClick={() => onAction('next')}><ChevronRight16Regular /></button>
      {pageError && <span className="page-error" role="status">{pageError}</span>}
    </div>
    {inlineZoom && <div className="toolbar-group pdf-zoom-group">
      <div className="zoom-group">
        {inlineZoomButtons && <button aria-label="缩小" title="缩小 10 个百分点" disabled={disabled || zoomPercent <= minZoom} onClick={() => onAction('zoom-out')}><ZoomOut16Regular /></button>}
        {zoomControl}
        {inlineZoomButtons && <button aria-label="放大" title="放大 10 个百分点" disabled={disabled || zoomPercent >= maxZoom} onClick={() => onAction('zoom-in')}><ZoomIn16Regular /></button>}
      </div>
      {wide && presets}
    </div>}
    {wide && <div className="toolbar-group pdf-page-view">{pageView}
      <button aria-label="连续滚动" title="连续滚动" aria-pressed={reader?.scrollMode === 0} disabled={disabled}
        onClick={() => onAction(reader?.scrollMode === 0 ? 'scroll-page' : 'scroll-vertical')}><Document16Regular /><span>连续</span></button>
    </div>}
    <div className="toolbar-group pdf-markup-group">{highlight}</div>
    <div className="toolbar-group pdf-research-group">
      <DocumentFind key={reader?.documentId} adapter={findAdapter} result={reader?.find} disabled={disabled}
        keyboardActive={keyboardActive} labelled={labelled} onOpen={collapsed && !reading ? onCollapse : undefined} />
      <button disabled={disabled} aria-label="译文" title="显示或收起译文" aria-pressed={right && !reading} onClick={onRight}>
        <Translate20Regular />{labelled && <span>译文</span>}
      </button>
      {inlineResearch && <>
        <button disabled={disabled} aria-label="问 AI" title="问 AI" aria-pressed={chatOpen && !reading} onClick={onAsk}><ChatBubblesQuestion20Regular /><span>问 AI</span></button>
        {onOcr && <button disabled={disabled} className={reader?.pageHasText === false ? 'btn-soft' : undefined} aria-label="离线识别当前页"
          title="离线识别当前页" aria-pressed={ocrOpen} onClick={onOcr}><ScanText20Regular /><span>OCR</span></button>}
        <button disabled={disabled} aria-label="生成引文" title="生成引文" aria-pressed={citationOpen} onClick={onCitation}><TextQuote20Regular /><span>引文</span></button>
      </>}
    </div>
    <div className="toolbar-group utilities-group">
      {reading ? <button type="button" title="退出专注阅读 (Esc)" onClick={onReading}>退出专注阅读</button> : <>
        <CommandMenu label="更多 PDF 工具" disabled={busy} preserveSelection trigger={<MoreHorizontal20Regular />}>
          {(!inlineCursor || !inlineZoom) && <div className="compact-tools">{!inlineCursor && cursor}{!inlineZoom && zoomControl}</div>}
          {!wide && <section aria-label="页面视图"><p>页面视图</p>{presets}{pageView}
            <button disabled={disabled} aria-pressed={reader?.scrollMode === 0}
              onClick={() => onAction(reader?.scrollMode === 0 ? 'scroll-page' : 'scroll-vertical')}>连续滚动</button>
            {!inlineZoomButtons && <>
              <button disabled={disabled || zoomPercent <= minZoom} onClick={() => onAction('zoom-out')}><ZoomOut16Regular />缩小</button>
              <button disabled={disabled || zoomPercent >= maxZoom} onClick={() => onAction('zoom-in')}><ZoomIn16Regular />放大</button>
            </>}
          </section>}
          <section aria-label="文档"><p>文档</p>
            <button disabled={disabled} onClick={onExport}><SaveArrowRight20Regular />导出 PDF 副本</button>
            <button disabled={disabled} onClick={() => onAction('print')}><Print20Regular />打印</button>
            {!inlineResearch && <><button disabled={disabled} aria-pressed={chatOpen && !reading} onClick={onAsk}>问 AI</button>
              {onOcr && <button disabled={disabled} aria-pressed={ocrOpen} onClick={onOcr}>离线识别当前页</button>}
              <button disabled={disabled} aria-pressed={citationOpen} onClick={onCitation}>生成引文</button></>}
            <button disabled={disabled} onClick={() => onAction('document-properties')}>文档属性</button>
            <button disabled={disabled} onClick={onReading}>专注阅读<kbd>Alt+Z</kbd></button>
          </section>
          <CommandMenu label="更多页面选项" disabled={disabled} closeParent trigger={<>更多页面选项</>}>
            {moreView.map(([action, label]) => <button key={action} onClick={() => onAction(action)}>{label}</button>)}
          </CommandMenu>
          <ScrollbarMenu scrollbarMode={scrollbarMode} onScrollbar={onScrollbar} />
        </CommandMenu>
        <button aria-label="折叠 PDF 工具栏" title="折叠工具栏" onClick={onCollapse}><ChevronUp16Regular /></button>
      </>}
    </div>
  </div>;
}
