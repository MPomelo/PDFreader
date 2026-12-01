import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import {
  Add16Regular, ArrowExpand16Regular, ChatBubblesQuestion16Regular, ChevronDown16Regular, ChevronUp16Regular, PanelRight16Regular,
  Dismiss16Regular, DocumentPdf16Regular, DocumentText16Regular, MoreHorizontal16Regular, Translate16Regular,
} from '@fluentui/react-icons';
import { CommandMenu, dismissToolbarMenus } from '../ui/CommandMenu';
import { displayPath } from '../ui/display-path';
import { columns, columnName, defaultWorkspace, MIN_PANE_HEIGHT, MIN_PANE_WIDTH, SPLITTER_SIZE, type Column } from './layout';

export type HeaderTab = { id: string; kind: string; name: string; path?: string; dirty?: boolean };
const dragType = 'application/x-pdfreader-tab';

export function WorkspaceTabs({ column, tabs, selected, busy, onSelect, onClose, onMove, onOpen, onNew, onCollapse, onMaximize, maximized, onReset, actions }: {
  column: Column; tabs: HeaderTab[]; selected: string; busy: boolean; maximized: boolean; actions?: ReactNode;
  onSelect: (id: string) => void; onClose: (id: string) => void;
  onMove: (id: string, column: Column, before?: string) => void;
  onOpen: () => void; onNew: (kind: 'markdown' | 'txt' | 'translation' | 'chat') => void;
  onCollapse?: () => void; onMaximize: () => void; onReset: () => void;
}) {
  const selectedTab = useRef<HTMLDivElement>(null);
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
    <div className="document-tabs" role="tablist" aria-label={column === 'upper' ? '文档标签' : columnName[column] + '标签'}>
      {tabs.map((tab, index) => <div className={'document-tab' + (tab.id === selected ? ' selected' : '')} key={tab.id} data-tab-id={tab.id}
        ref={tab.id === selected ? selectedTab : undefined}
        draggable={!busy} onDragStart={event => { event.dataTransfer.setData(dragType, tab.id); event.dataTransfer.effectAllowed = 'move'; }}>
        <button id={'document-tab-' + tab.id} role="tab" aria-label={tab.name} aria-controls={'document-pane-' + tab.id}
          aria-selected={tab.id === selected} aria-disabled={busy || undefined} tabIndex={tab.id === selected ? 0 : -1} title={displayPath(tab.path) || tab.name} onClick={() => { if (!busy) onSelect(tab.id); }}
          onKeyDown={event => {
            if (busy || event.nativeEvent.isComposing || event.keyCode === 229) return;
            const targets: Record<string, number> = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
            const next = tabs[targets[event.key]];
            if (!next) return;
            event.preventDefault(); onSelect(next.id); document.getElementById('document-tab-' + next.id)?.focus();
          }}>
          {tab.kind === 'translation' ? <Translate16Regular /> : tab.kind === 'chat' ? <ChatBubblesQuestion16Regular />
            : tab.kind === 'pdf' ? <DocumentPdf16Regular /> : <DocumentText16Regular />}
          <span>{tab.name}</span>{tab.dirty && <span className="dirty-dot" aria-label={tab.kind === 'pdf' ? '有未导出修改' : '有未保存修改'} />}
        </button>
        <button className="close-document" aria-label={'关闭 ' + tab.name} title={'关闭 ' + tab.name} disabled={busy} onClick={() => onClose(tab.id)}><Dismiss16Regular /></button>
      </div>)}
    </div>
    <CommandMenu className="new-document" popupClassName="command-menu new-document-menu" withinColumn disabled={busy}
      label={column === 'upper' ? '新建或打开文档' : columnName[column] + '新建或打开文档'} trigger={<Add16Regular />}>
        <button disabled={busy} onClick={onOpen}>打开文档</button>
        <button disabled={busy} onClick={() => onNew('markdown')}>新建 Markdown</button>
        <button disabled={busy} onClick={() => onNew('txt')}>新建 TXT</button>
        <button disabled={busy} onClick={() => onNew('translation')}>新建译文</button>
        <button disabled={busy} onClick={() => onNew('chat')}>新建 AI 对话</button>
    </CommandMenu>
    <div className="column-header-actions">
      {actions}
      {selected && <CommandMenu className="workspace-tab-menu" disabled={busy}
        label={columnName[column] + '标签操作'} trigger={<MoreHorizontal16Regular />}>
          {columns.filter(target => target !== column).map(target => <button key={target} disabled={busy} onClick={() => onMove(selected, target)}>移到{columnName[target]}</button>)}
          <button onClick={onMaximize}><ArrowExpand16Regular />{maximized ? '退出单栏' : '单栏显示' + columnName[column]}</button>
          <button onClick={onReset}>恢复默认比例</button>
      </CommandMenu>}
      {onCollapse && <button type="button" aria-label={'收起' + columnName[column]} title={'收起' + columnName[column]} onClick={onCollapse} disabled={busy}>
        {column === 'right' ? <PanelRight16Regular /> : column === 'upper' ? <ChevronUp16Regular /> : <ChevronDown16Regular />}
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
    const space = (vertical ? grid.width : grid.height) - SPLITTER_SIZE;
    const share = (vertical ? grid.right - bar.right : grid.bottom - bar.bottom) / space;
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
