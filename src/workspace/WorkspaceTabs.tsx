import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Add16Regular, ArrowExpand16Regular, ChatBubblesQuestion16Regular, ChevronDown16Regular,
  Dismiss16Regular, List16Regular, PanelBottomContract20Regular,
  PanelRightContract16Regular, PanelTopContract20Regular, Translate16Regular, WindowMultiple16Regular,
} from '@fluentui/react-icons';
import { CommandMenu, dismissToolbarMenus } from '../ui/CommandMenu';
import { DocumentKindIcon, type VisualDocumentKind } from '../ui/DocumentKindIcon';
import { isDocumentKind } from './document-kind';
import { displayPath } from '../ui/display-path';
import { columns, columnName, defaultWorkspace, MIN_PANE_HEIGHT, MIN_PANE_WIDTH, SPLITTER_SIZE, SPLITTER_TRACK_SIZE, type Column } from './layout';

export type HeaderTab = { id: string; kind: string; name: string; path?: string; dirty?: boolean; readonly?: boolean };
const dragType = 'application/x-pdfreader-tab';

export function WorkspaceTabs({ column, tabs, selected, busy, onSelect, onClose, onMove, onOpen, onNew, onCollapse, onMaximize, maximized, onReset, onExpandTools, narrowCommands }: {
  column: Column; tabs: HeaderTab[]; selected: string; busy: boolean; maximized: boolean;
  onSelect: (id: string) => void; onClose: (id: string) => void;
  onMove: (id: string, column: Column, before?: string) => void;
  onOpen: () => void; onNew: (kind: 'markdown' | 'txt' | 'translation' | 'chat') => void;
  onCollapse?: () => void; onMaximize: () => void; onReset: () => void;
  onExpandTools?: () => void; narrowCommands?: ReactNode;
}) {
  const selectedTab = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [filter, setFilter] = useState('');
  useLayoutEffect(() => {
    const element = strip.current!;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const count = element.children.length;
        const length = [...element.children].reduce((total, child) => total + child.getBoundingClientRect().width, 0) + Math.max(0, count - 1) * 2;
        setOverflow(previous => count > 1 && length > element.clientWidth + (previous ? -30 : 1));
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    measure();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [tabs.map(tab => tab.id + tab.name).join()]);
  useLayoutEffect(() => {
    selectedTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected]);
  return <div className="column-tabs" onDragOver={event => {
    if (!busy && event.dataTransfer.types.includes(dragType)) event.preventDefault();
  }} onDrop={event => {
    const id = event.dataTransfer.getData(dragType);
    if (busy || !id) return;
    event.preventDefault();
    const before = (event.target as Element).closest<HTMLElement>('[data-tab-id]')?.dataset.tabId;
    onMove(id, column, before);
  }}>
    <div ref={strip} className="document-tabs" role="tablist" aria-label={column === 'upper' ? '文档标签' : columnName[column] + '标签'}>
      {tabs.map((tab, index) => <div className={'document-tab' + (tab.id === selected ? ' selected' : '')} key={tab.id} data-tab-id={tab.id} data-kind={tab.kind}
        ref={tab.id === selected ? selectedTab : undefined}
        onPointerEnter={event => {
          const viewport = strip.current;
          const close = event.currentTarget.querySelector('.close-document');
          if (!viewport || !close || event.pointerType !== 'mouse') return;
          const stripBounds = viewport.getBoundingClientRect();
          const tabBounds = event.currentTarget.getBoundingClientRect();
          const visible = Math.min(stripBounds.right, tabBounds.right) - Math.max(stripBounds.left, tabBounds.left);
          const minimum = Math.min(close.clientWidth + 8, stripBounds.width, tabBounds.width);
          if (visible > 0 && visible < minimum) {
            viewport.scrollLeft += (tabBounds.left < stripBounds.left ? -1 : 1) * (minimum - visible);
          }
        }}
        draggable={!busy} onDragStart={event => { event.dataTransfer.setData(dragType, tab.id); event.dataTransfer.effectAllowed = 'move'; }}>
        <button id={'document-tab-' + tab.id} role="tab" aria-label={tab.name} aria-controls={'document-pane-' + tab.id}
          aria-description={tab.dirty ? (tab.kind === 'pdf' ? '有未导出批注' : '有未保存修改') : undefined}
          aria-selected={tab.id === selected} aria-disabled={busy || undefined} tabIndex={tab.id === selected ? 0 : -1} title={tab.readonly ? `${tab.name}（纯文本 · 只读）` : displayPath(tab.path) || tab.name} onClick={() => { if (!busy) onSelect(tab.id); }}
          onKeyDown={event => {
            if (busy || event.nativeEvent.isComposing || event.keyCode === 229) return;
            const targets: Record<string, number> = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
            const next = tabs[targets[event.key]];
            if (!next) return;
            event.preventDefault(); onSelect(next.id); document.getElementById('document-tab-' + next.id)?.focus();
          }}>
          {tab.kind === 'translation' ? <Translate16Regular /> : tab.kind === 'chat' ? <ChatBubblesQuestion16Regular />
            : <DocumentKindIcon kind={tab.readonly ? 'textPreview' : (isDocumentKind(tab.kind) ? tab.kind : 'other') as VisualDocumentKind} />}
          <span>{tab.name}{tabs.some(other => other.id !== tab.id && other.name === tab.name) && tab.path &&
            <small> · {tab.path.split(/[\\/]/).at(-2)}/</small>}</span>
          {tab.dirty && <span className="dirty-dot" role="img" aria-label={tab.kind === 'pdf' ? '有未导出批注' : '有未保存修改'} />}
        </button>
        <button className="close-document" aria-label={'关闭 ' + tab.name} title={'关闭 ' + tab.name} disabled={busy} onClick={() => onClose(tab.id)}><Dismiss16Regular /></button>
      </div>)}
    </div>
    <CommandMenu className="new-document" popupClassName="command-menu new-document-menu" withinColumn disabled={busy}
      label={column === 'upper' ? '新建或打开文档' : columnName[column] + '新建或打开文档'} trigger={<Add16Regular />}>
        <button disabled={busy} onClick={onOpen}>打开文档</button>
        <button disabled={busy} onClick={() => onNew('markdown')}><DocumentKindIcon kind="markdown" />新建 Markdown</button>
        <button disabled={busy} onClick={() => onNew('txt')}><DocumentKindIcon kind="txt" />新建 TXT</button>
        <button disabled={busy} onClick={() => onNew('translation')}>新建译文</button>
        <button disabled={busy} onClick={() => onNew('chat')}>新建 AI 对话</button>
    </CommandMenu>
    <div className="column-header-actions">
      {overflow && <CommandMenu label="已打开文档" disabled={busy} trigger={<List16Regular />} popupClassName="command-menu tab-overflow-popup">
        <p>已打开文档 ({tabs.length})</p>
        <input type="search" aria-label="筛选已打开文档" placeholder="筛选文档" value={filter} onChange={event => setFilter(event.target.value)} />
        {tabs.filter(tab => tab.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase())).map(tab => <button key={tab.id}
          aria-pressed={tab.id === selected} title={displayPath(tab.path) || tab.name} onClick={() => { onSelect(tab.id); setFilter(''); }}>{tab.name}</button>)}
      </CommandMenu>}
      {onExpandTools && <button type="button" aria-label="展开 PDF 工具栏" title="展开工具栏" onClick={onExpandTools}><ChevronDown16Regular /></button>}
      {(selected || narrowCommands) && <CommandMenu className="workspace-tab-menu" disabled={busy}
        label={columnName[column] + '标签操作'} title={columnName[column] + '窗格操作'} trigger={<WindowMultiple16Regular />}>
          {selected && columns.filter(target => target !== column).map(target => <button key={target} disabled={busy} onClick={() => onMove(selected, target)}>移到{columnName[target]}</button>)}
          <button onClick={onMaximize}><ArrowExpand16Regular />{maximized ? '退出单栏' : '单栏显示' + columnName[column]}</button>
          <button onClick={onReset}>恢复默认比例</button>
          {narrowCommands}
      </CommandMenu>}
      {onCollapse && <button type="button" aria-label={'收起' + columnName[column]} title={'收起' + columnName[column]} onClick={onCollapse} disabled={busy}>
        {column === 'right' ? <PanelRightContract16Regular /> : column === 'upper' ? <PanelTopContract20Regular /> : <PanelBottomContract20Regular />}
      </button>}
    </div>
  </div>;
}

export function WorkspaceSeparator({ vertical, value, onChange, disabled }: { vertical?: boolean; value: number; onChange: (value: number) => void; disabled: boolean }) {
  const drag = useRef<{ pointer: number; start: number; share: number; space: number } | null>(null);
  const resizeClass = vertical ? 'resizing-columns' : 'resizing-rows';
  const defaults = defaultWorkspace();
  const defaultShare = vertical ? defaults.rightShare : defaults.lowerShare;
  function finishDrag() {
    if (!drag.current) return;
    drag.current = null;
    document.documentElement.classList.remove('resizing-panels', resizeClass);
  }
  useEffect(() => finishDrag, [resizeClass]);
  function measure(element: HTMLElement) {
    const grid = element.parentElement!.getBoundingClientRect();
    const bar = element.getBoundingClientRect();
    const space = (vertical ? grid.width : grid.height) - SPLITTER_TRACK_SIZE;
    const overlap = (SPLITTER_SIZE - SPLITTER_TRACK_SIZE) / 2;
    const share = (vertical ? grid.right - bar.right + overlap : grid.bottom - bar.bottom + overlap) / space;
    return { space, share };
  }
  function resize(share: number, space: number) {
    const min = Math.max(0.15, Math.min(0.5, (vertical ? MIN_PANE_WIDTH : MIN_PANE_HEIGHT) / space));
    onChange(Math.max(min, Math.min(1 - min, share)));
  }
  return <div className={'workspace-separator ' + (vertical ? 'workspace-separator-right' : 'workspace-separator-lower')} role="separator"
    tabIndex={disabled ? -1 : 0} aria-disabled={disabled || undefined} aria-orientation={vertical ? 'vertical' : 'horizontal'} aria-label={vertical ? '调整右栏宽度' : '调整下栏高度'}
    aria-controls={vertical ? 'workspace-column-right' : 'workspace-column-lower'}
    aria-valuenow={Math.round(value * 100)} aria-valuemin={15} aria-valuemax={85}
    onPointerDown={event => {
      if (disabled || event.button !== 0 || drag.current) return;
      event.preventDefault();
      dismissToolbarMenus();
      event.currentTarget.focus({ preventScroll: true });
      drag.current = { pointer: event.pointerId, start: vertical ? event.clientX : event.clientY, ...measure(event.currentTarget) };
      event.currentTarget.setPointerCapture(event.pointerId);
      document.documentElement.classList.add('resizing-panels', resizeClass);
    }}
    onPointerMove={event => {
      const current = drag.current;
      if (disabled || current?.pointer !== event.pointerId) return;
      const position = vertical ? event.clientX : event.clientY;
      if (position !== current.start || current.share !== value) resize(current.share + (current.start - position) / current.space, current.space);
    }}
    onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
    onKeyDown={event => {
      if (disabled || drag.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      const direction = vertical ? { ArrowLeft: 1, ArrowRight: -1 } : { ArrowUp: 1, ArrowDown: -1 };
      const step = direction[event.key as keyof typeof direction];
      if (!step && !['Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const { space, share } = measure(event.currentTarget);
      resize(step ? share + step * (event.shiftKey ? 0.1 : 0.02) : Number(event.key === 'End'), space);
    }}
    onDoubleClick={() => { if (!disabled) onChange(defaultShare); }} />;
}
