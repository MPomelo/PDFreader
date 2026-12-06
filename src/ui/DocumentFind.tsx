import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown20Regular, ChevronUp20Regular, Dismiss20Regular, Filter16Regular, Search20Regular } from '@fluentui/react-icons';
import type { FindOptions, ReaderAdapter, ReaderState } from '../reader/ReaderAdapter';

const optionLabels: ReadonlyArray<[keyof FindOptions, string]> = [
  ['highlightAll', '高亮全部'], ['caseSensitive', '区分大小写'],
  ['entireWord', '全字匹配'], ['matchDiacritics', '区分变音符号'],
];

export function DocumentFind({ adapter, result, disabled, keyboardActive = true, labelled = false, onOpen }: {
  adapter?: ReaderAdapter; result?: ReaderState['find']; disabled: boolean; keyboardActive?: boolean; labelled?: boolean; onOpen?: () => void;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [requestId, setRequestId] = useState('');
  const [options, setOptions] = useState<FindOptions>({ highlightAll: false, caseSensitive: false, entireWord: false, matchDiacritics: false });
  const [advanced, setAdvanced] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);

  function search(term: string, settings = options, again = false, previous = false) {
    const id = crypto.randomUUID();
    setRequestId(id);
    adapter?.find(id, term, settings, again, previous);
  }
  function show() {
    onOpen?.();
    if (open) {
      input.current?.focus();
      input.current?.select();
      return;
    }
    setOpen(true);
    if (query) search(query);
  }
  function close(restoreFocus: boolean) {
    setOpen(false);
    composing.current = false;
    setRequestId('');
    adapter?.closeFind();
    if (restoreFocus) trigger.current?.focus();
  }

  useEffect(() => () => adapter?.closeFind(), [adapter]);
  useEffect(() => {
    if (!disabled || !open) return;
    setOpen(false);
    composing.current = false;
    adapter?.closeFind();
  }, [adapter, disabled, open]);
  useLayoutEffect(() => {
    if (!open || disabled || !trigger.current || !panel.current) return;
    const button = trigger.current;
    const popup = panel.current;
    const grid = button.closest('.workspace-grid')!;
    const column = button.closest('.workspace-column')!;
    const position = () => {
      const anchor = button.getBoundingClientRect();
      const bounds = grid.getBoundingClientRect();
      const gap = 6;
      popup.style.maxWidth = `${Math.max(0, bounds.width - 2 * gap)}px`;
      const x = Math.max(bounds.left + gap, Math.min(anchor.left, bounds.right - popup.offsetWidth - gap));
      popup.style.left = `${x - anchor.left}px`;
      const below = bounds.bottom - anchor.bottom - 2 * gap;
      const above = anchor.top - bounds.top - 2 * gap;
      const height = popup.scrollHeight + popup.offsetHeight - popup.clientHeight;
      const flip = below < height && above > below;
      popup.style.maxHeight = `${Math.max(0, flip ? above : below)}px`;
      popup.style.top = `${flip ? -popup.offsetHeight - gap : anchor.height + gap}px`;
    };
    position();
    input.current?.focus({ preventScroll: true });
    input.current?.select();
    const resize = new ResizeObserver(position);
    resize.observe(grid);
    resize.observe(column);
    resize.observe(button);
    return () => resize.disconnect();
  }, [disabled, open]);
  const keyHandlersRef = useRef({ open, query, options, show, close, search });
  keyHandlersRef.current = { open, query, options, show, close, search };
  useEffect(() => {
    if (disabled || !adapter || !keyboardActive) return;
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const key = event.key.toLowerCase();
      const current = keyHandlersRef.current;
      if (key === 'escape' && current.open) {
        event.preventDefault();
        current.close(true);
      } else if ((event.ctrlKey || event.metaKey) && key === 'f' && !event.shiftKey) {
        event.preventDefault();
        current.show();
      } else if ((event.ctrlKey || event.metaKey) && key === 'g' && current.query.trim()) {
        event.preventDefault();
        setOpen(true);
        current.search(current.query, current.options, true, event.shiftKey);
      }
    }
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [disabled, adapter, keyboardActive]);

  const visible = open && !disabled;
  const match = result?.requestId === requestId ? result : null;
  let status = '';
  if (query.trim() && requestId) {
    if (!match || match.status === 'pending') status = '正在查找…';
    else if (match.status === 'not-found') status = '未找到匹配项';
    else if (match.total > 0) {
      status = `${match.current} / ${match.total}`;
      if (match.status === 'wrapped') status += match.previous ? ' · 已回到文档末尾' : ' · 已回到文档开头';
    }
  }
  return <div className="document-find">
    <button ref={trigger} type="button" aria-label="查找" aria-expanded={visible} aria-controls={panelId}
      title="查找文档文字 (Ctrl+F)" disabled={disabled} onClick={() => visible ? close(true) : show()}><Search20Regular />{labelled && <span>查找</span>}</button>
    {visible && <div ref={panel} className="document-find-panel" id={panelId} role="search" aria-label="文档内查找">
      <div className="document-find-controls">
        <input ref={input} type="search" value={query} aria-label="查找文档文字" aria-invalid={match?.status === 'not-found'} placeholder="查找文档文字"
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={event => { composing.current = false; search(event.currentTarget.value); }}
          onChange={event => { setQuery(event.target.value); if (!composing.current) search(event.target.value); }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && !composing.current && query.trim()) {
              event.preventDefault();
              search(query, options, true, event.shiftKey);
            }
          }} />
        <span role="status" className="document-find-status">{status}</span>
        <button type="button" title="上一个匹配项 (Shift+Enter)" aria-label="上一个匹配项" disabled={!query.trim()}
          onClick={() => search(query, options, true, true)}><ChevronUp20Regular /></button>
        <button type="button" title="下一个匹配项 (Enter)" aria-label="下一个匹配项" disabled={!query.trim()}
          onClick={() => search(query, options, true)}><ChevronDown20Regular /></button>
        <button type="button" aria-label="高级查找选项" title="高级查找选项" aria-expanded={advanced}
          aria-controls={panelId + '-advanced'} onClick={() => setAdvanced(value => !value)}><Filter16Regular />
          {Object.values(options).some(Boolean) && <span className="filter-dot" />}</button>
        <button type="button" title="关闭查找 (Esc)" aria-label="关闭查找" onClick={() => close(true)}><Dismiss20Regular /></button>
      </div>
      <div className="document-find-options" id={panelId + '-advanced'} hidden={!advanced}>{optionLabels.map(([key, label]) => <label key={key}>
        <input type="checkbox" checked={options[key]} onChange={event => {
          const next = { ...options, [key]: event.target.checked };
          setOptions(next);
          if (query) search(query, next);
        }} />{label}
      </label>)}</div>
    </div>}
  </div>;
}
