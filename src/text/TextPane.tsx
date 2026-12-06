import { useCallback, useEffect, useMemo, useRef, useDeferredValue, useState } from 'react';
import {
  Edit16Regular, Eye16Regular, ImageAdd20Regular, LayoutColumnTwo16Regular, Search20Regular,
} from '@fluentui/react-icons';
import { Compartment, EditorState, Transaction, type ChangeSpec } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { MarkdownRenderer } from '../translation/MarkdownRenderer';
import { isImage, loadImage, relativePath } from './attachments';
import { attachmentSource, copyText, supportsNativeAttachments, type TextTab } from './document';
import { StatusBar } from '../ui/StatusBar';
import { CommandMenu } from '../ui/CommandMenu';
import { FloatingActionDock } from '../ui/FloatingActionDock';
import { scrollbarOptions } from '../ui/WorkspaceRail';
import type { ScrollbarMode } from '../local/repository';
import { EMPTY_HISTORY, type HistoryState } from '../workspace/document-commands';

const markdownModes = [
  ['edit', '编辑', Edit16Regular],
  ['split', '左右分栏', LayoutColumnTwo16Regular],
  ['preview', '预览', Eye16Regular],
] as const;

export interface TextEditor {
  selection(): { text: string; line: number; from: number };
  locate(from: number, to: number): void;
  find(): void;
  undo(): void;
  redo(): void;
  history(): { undo: boolean; redo: boolean };
  insert(text: string, position?: number): void;
  apply(changes: ChangeSpec[]): void;
  replaceDoc(text: string): void;
  atCoordinates(x: number, y: number): number | undefined;
  track(position: number): () => number;
  flush(): void;
}

const phrases = EditorState.phrases.of({
  Find: '查找', Replace: '替换', next: '下一个', previous: '上一个', all: '选择全部',
  'match case': '区分大小写', regexp: '正则表达式', 'by word': '全字匹配',
  replace: '替换当前', 'replace all': '全部替换', close: '关闭查找',
});
const theme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--ui-font-size)', backgroundColor: 'var(--panel)', color: 'var(--text)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'Consolas, "Microsoft YaHei", monospace', lineHeight: '1.65' },
  '.cm-content': { padding: '12px 0', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 10px' },
  '.cm-gutters': { backgroundColor: 'var(--panel)', color: 'var(--muted)', borderInlineEnd: '1px solid var(--border)' },
  '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--muted)', borderColor: 'var(--border)' },
  '.cm-activeLine,.cm-activeLineGutter': { backgroundColor: 'var(--hover)' },
  '.cm-selectionBackground,.cm-content ::selection': { backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent) !important' },
  '.cm-cursor,.cm-dropCursor': { borderLeftColor: 'var(--text)' },
  '.cm-textfield,.cm-button': { background: 'var(--panel)', color: 'var(--text)', borderColor: 'var(--border)' },
});

function imageFiles(transfer: DataTransfer | null) {
  return Array.from(transfer?.files ?? []).filter(isImage);
}

function useImageSource(file: File | undefined, path: string, relative: string | null) {
  const [result, setResult] = useState<{ file?: File; path: string; relative: string | null; source?: string }>({ path: '', relative: null });
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    if (file) {
      url = URL.createObjectURL(file);
      setResult({ file, path, relative, source: url });
    } else if (path && relative) {
      void loadImage(path, relative).then(
        source => { if (active) setResult({ path, relative, source }); },
        () => { if (active) setResult({ path, relative }); },
      );
    }
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [file, path, relative]);
  return result.file === file && result.path === path && result.relative === relative ? result : null;
}

function PreviewImage({ alt, src, title, path, staged, onZoom }: {
  alt: string;
  src: string;
  title?: string;
  path: string;
  staged: TextTab['staged'];
  onZoom?: (image: { src: string; alt?: string; title?: string }) => void;
}) {
  const remote = /^https?:\/\//i.test(src);
  const [loaded, setLoaded] = useState('');
  const [failed, setFailed] = useState('');
  const relative = remote ? null : relativePath(src);
  const file = relative ? staged[relative] : undefined;
  const local = useImageSource(file, remote ? '' : path, relative);
  const url = remote && loaded === src ? src : local?.source;
  if (url && failed !== src) {
    return <img
      className={onZoom ? 'preview-zoomable' : undefined}
      alt={alt}
      src={url}
      title={onZoom ? (title ? `${title}（双击放大查看）` : '双击放大查看') : title}
      referrerPolicy="no-referrer"
      onError={() => setFailed(src)}
      onDoubleClick={onZoom ? event => {
        event.preventDefault();
        onZoom({ src: url, alt, title });
      } : undefined}
    />;
  }
  if (remote && loaded !== src) return <button className="network-image" title={src} onClick={() => setLoaded(src)}>加载网络图片{alt ? ` · ${alt}` : ''}</button>;
  if (!remote && (file || path && relative) && !local && !url) return <span className="image-placeholder">正在读取图片 {alt || relative}</span>;
  return <span className="image-placeholder" title={src}>图片不可用 · {relative || src || alt}</span>;
}

export function TextPane({
  tab, active, busy, showLineNumbers = true, attachments, scrollbarMode, register,
  onEdit, onHistoryChange, onMode, onWrap, onImage, onPreviewImage, onUtf8, onChangeEncoding, onScrollbar, onImages, onCopy, onError,
}: {
  tab: TextTab;
  active: boolean;
  busy: boolean;
  showLineNumbers?: boolean;
  attachments: boolean;
  scrollbarMode: ScrollbarMode;
  register: (id: string, editor: TextEditor | null) => void;
  onEdit: (id: string, source: string | undefined, position: TextTab['position']) => void;
  onHistoryChange: (id: string, state: HistoryState) => void;
  onMode: (id: string, mode: TextTab['mode']) => void;
  onWrap: () => void;
  onImage: () => void;
  onPreviewImage?: (image: { src: string; alt?: string; title?: string }) => void;
  onUtf8: () => void;
  onChangeEncoding?: () => void;
  onScrollbar: (mode: ScrollbarMode) => void;
  onImages: (id: string, files: File[], position?: number) => void;
  onCopy: (message: string) => void;
  onError: (message: string) => void;
}) {
  const editorHost = useRef<HTMLDivElement>(null);
  const controller = useRef<EditorView | null>(null);
  const wrap = useRef(new Compartment()).current;
  const readOnly = useRef(new Compartment()).current;
  const gutter = useRef(new Compartment()).current;
  const isReadonlyPreview = !!tab.readonlyPreview;
  const isReadOnly = busy || isReadonlyPreview;
  const lastHistory = useRef<HistoryState>(EMPTY_HISTORY);
  const [lineCount, setLineCount] = useState(() => (tab.source ? tab.source.split('\n').length : 1));
  const callbacks = useRef({ onEdit, onHistoryChange, onMode, onImages, onPreviewImage, busy, isReadOnly, isReadonlyPreview });
  callbacks.current = { onEdit, onHistoryChange, onMode, onImages, onPreviewImage, busy, isReadOnly, isReadonlyPreview };
  const deferredSource = useDeferredValue(tab.source);
  const Image = useMemo(() => ({ alt, src, title }: { alt: string; src: string; title?: string }) =>
    <PreviewImage key={src} alt={alt} src={src} title={title} path={attachmentSource(tab)} staged={tab.staged}
      onZoom={image => callbacks.current.onPreviewImage?.(image)} />,
    [tab.path, tab.recoveryCopy, tab.staged]);

  const openFind = useCallback(() => {
    const view = controller.current;
    if (!view) return;
    if (editorHost.current?.parentElement?.dataset.mode === 'preview') callbacks.current.onMode(tab.id, 'split');
    requestAnimationFrame(() => openSearchPanel(view));
  }, [tab.id]);

  useEffect(() => {
    const tracked = new Set<{ position: number }>();
    let editTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingPos: TextTab['position'] | null = null;
    const flushDoc = (view: EditorView) => {
      if (!editTimer) return;
      clearTimeout(editTimer);
      editTimer = null;
      const head = view.state.selection.main.head;
      const line = view.state.doc.lineAt(head);
      const pos = pendingPos ?? { line: line.number, column: head - line.from + 1 };
      pendingPos = null;
      callbacks.current.onEdit(tab.id, view.state.doc.toString(), pos);
    };
    const emitHistory = (state: EditorState) => {
      const next: HistoryState = callbacks.current.isReadonlyPreview
        ? EMPTY_HISTORY
        : { undo: undoDepth(state) > 0, redo: redoDepth(state) > 0 };
      if (next.undo !== lastHistory.current.undo || next.redo !== lastHistory.current.redo) {
        lastHistory.current = next;
        callbacks.current.onHistoryChange(tab.id, next);
      }
    };
    const view = new EditorView({
      parent: editorHost.current!,
      state: EditorState.create({
        doc: tab.source,
        extensions: [
          gutter.of(showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
          highlightActiveLine(), drawSelection(), history(), search({ top: true }), phrases, theme,
          keymap.of([...searchKeymap, ...historyKeymap, ...defaultKeymap]),
          wrap.of(tab.wrap ? EditorView.lineWrapping : []), readOnly.of(EditorState.readOnly.of(isReadOnly)),
          ...(tab.kind === 'markdown' ? [markdown(), syntaxHighlighting(defaultHighlightStyle)] : []),
          EditorView.contentAttributes.of({
            'aria-label': isReadonlyPreview ? '纯文本只读预览' : tab.kind === 'txt' ? 'TXT 编辑器' : 'Markdown 编辑器',
            'aria-readonly': isReadonlyPreview ? 'true' : 'false',
            spellcheck: 'false',
          }),
          EditorView.updateListener.of(update => {
            if (update.docChanged) {
              for (const marker of tracked) marker.position = update.changes.mapPos(marker.position, 1);
              setLineCount(update.state.doc.lines);
            }
            if (update.docChanged || update.transactions.length > 0) emitHistory(update.state);
            if (!update.docChanged && !update.selectionSet) return;
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            const pos = { line: line.number, column: head - line.from + 1 };
            if (!update.docChanged) {
              callbacks.current.onEdit(tab.id, undefined, pos);
              return;
            }
            // 先即时同步光标位置（不触发根渲染），防抖合并高频连续打字的整文拷贝
            callbacks.current.onEdit(tab.id, undefined, pos);
            pendingPos = pos;
            if (editTimer) clearTimeout(editTimer);
            editTimer = setTimeout(() => flushDoc(view), 140);
          }),
          ...(tab.kind === 'markdown' && supportsNativeAttachments() ? [EditorView.domEventHandlers({
            paste(event) {
              const files = imageFiles(event.clipboardData);
              if (!files.length) return false;
              if (!callbacks.current.busy) callbacks.current.onImages(tab.id, files);
              return true;
            },
            drop(event, view) {
              const files = imageFiles(event.dataTransfer);
              if (!files.length) return false;
              if (!callbacks.current.busy) callbacks.current.onImages(tab.id, files, view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? undefined);
              return true;
            },
          })] : []),
        ],
      }),
    });
    controller.current = view;
    setLineCount(view.state.doc.lines);
    callbacks.current.onHistoryChange(tab.id, EMPTY_HISTORY);
    register(tab.id, {
      selection() {
        const range = view.state.selection.main;
        return { text: view.state.sliceDoc(range.from, range.to), line: view.state.doc.lineAt(range.from).number, from: range.from };
      },
      locate(from, to) {
        view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
        view.focus();
      },
      find() {
        if (editorHost.current?.parentElement?.dataset.mode === 'preview') callbacks.current.onMode(tab.id, 'split');
        requestAnimationFrame(() => openSearchPanel(view));
      },
      undo: () => { if (!callbacks.current.isReadonlyPreview) undo(view); },
      redo: () => { if (!callbacks.current.isReadonlyPreview) redo(view); },
      history: () => callbacks.current.isReadonlyPreview
        ? EMPTY_HISTORY
        : { undo: undoDepth(view.state) > 0, redo: redoDepth(view.state) > 0 },
      insert(text, position) {
        if (callbacks.current.isReadonlyPreview) return;
        const selection = view.state.selection.main;
        const from = position ?? selection.from, to = position ?? selection.to;
        view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true });
        requestAnimationFrame(() => view.focus());
      },
      apply(changes) {
        if (changes.length) view.dispatch({ changes, annotations: Transaction.addToHistory.of(false) });
      },
      replaceDoc(text) {
        if (editTimer) { clearTimeout(editTimer); editTimer = null; pendingPos = null; }
        view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(false)) });
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          selection: { anchor: 0 },
          annotations: Transaction.addToHistory.of(false),
        });
        view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(callbacks.current.isReadOnly)) });
        if (editTimer) { clearTimeout(editTimer); editTimer = null; pendingPos = null; }
        setLineCount(view.state.doc.lines);
      },
      atCoordinates(x, y) {
        const element = document.elementFromPoint(x, y);
        return element && view.contentDOM.contains(element) ? view.posAtCoords({ x, y }) ?? undefined : undefined;
      },
      track(position) {
        const marker = { position };
        tracked.add(marker);
        return () => { tracked.delete(marker); return marker.position; };
      },
      flush() {
        flushDoc(view);
      },
    });
    return () => {
      flushDoc(view);
      register(tab.id, null);
      controller.current = null;
      view.destroy();
    };
  }, []);

  useEffect(() => {
    controller.current?.dispatch({ effects: wrap.reconfigure(tab.wrap ? EditorView.lineWrapping : []) });
  }, [tab.wrap, wrap]);
  useEffect(() => {
    controller.current?.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(isReadOnly)) });
  }, [isReadOnly, readOnly]);
  useEffect(() => {
    controller.current?.dispatch({ effects: gutter.reconfigure(showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []) });
  }, [showLineNumbers, gutter]);
  useEffect(() => { if (active && tab.mode !== 'preview') controller.current?.requestMeasure(); }, [active, tab.mode]);

  const copied = useCallback((text: string, message: string) => {
    void copyText(text).then(() => onCopy(message), error => onError(String(error)));
  }, [onCopy, onError]);
  const copyMath = useCallback((text: string) => copied(text, '已复制公式'), [copied]);
  const copyCode = useCallback((text: string) => copied(text, '已复制代码'), [copied]);
  const hasStatusBar = tab.mode !== 'preview';
  const showUtf8Convert = !isReadonlyPreview && (tab.encoding !== 'UTF-8' || tab.bom);
  const showInsertImage = !isReadonlyPreview && tab.kind === 'markdown' && attachments;
  const currentModeLabel = markdownModes.find(([value]) => value === tab.mode)?.[1] ?? '编辑';
  const dockTitle = tab.kind === 'markdown'
    ? (isReadonlyPreview ? 'Markdown · 只读' : 'Markdown · 可编辑')
    : (isReadonlyPreview ? '纯文本 · 只读' : '纯文本 · 可编辑');
  const dockSummary = [
    tab.kind === 'markdown' ? currentModeLabel : null,
    `${tab.encoding}${tab.bom ? ' BOM' : ''}`,
    `${lineCount} 行`,
  ].filter(Boolean).join(' · ');

  return <div id={'document-pane-' + tab.id} className="document-pane text-pane" data-active={active}
    data-mode={tab.mode} role="tabpanel" aria-labelledby={'document-tab-' + tab.id} aria-hidden={!active} inert={!active}>
    <div className="text-content">
      <div className="text-editor" ref={editorHost} hidden={tab.mode === 'preview'} />
      {tab.kind === 'markdown' && tab.mode !== 'edit' && <article className="text-preview" aria-label="Markdown 预览">
        <MarkdownRenderer source={deferredSource} image={Image} onCopy={copyMath} onCopyCode={copyCode} />
      </article>}
    </div>
    {hasStatusBar && <StatusBar text={tab} />}
    <FloatingActionDock
      label={isReadonlyPreview ? '纯文本只读操作' : tab.kind === 'markdown' ? 'Markdown 文档操作' : '文本操作'}
      disabled={busy}
      footerOffset={hasStatusBar ? 26 : 0}
      badge={<div className="floating-dock-meta" role="status">
        <strong>{dockTitle}</strong>
        <span>{dockSummary}</span>
      </div>}
    >
      <button type="button" disabled={busy} onClick={openFind}>
        <Search20Regular /><span>{isReadonlyPreview ? '查找' : '查找替换'}</span><kbd>Ctrl+F</kbd>
      </button>
      {!isReadonlyPreview && tab.kind === 'markdown' && <section aria-label="Markdown 显示模式">
        {markdownModes.map(([value, label, Icon]) =>
          <button type="button" key={value} disabled={busy} aria-label={label} title={label} aria-pressed={tab.mode === value}
            onClick={() => onMode(tab.id, value)}>
            <Icon /><span>{label}</span>
          </button>)}
      </section>}
      {(showInsertImage || (isReadonlyPreview && onChangeEncoding)) && <section aria-label="文档操作">
        {showInsertImage && <button type="button" disabled={busy} onClick={onImage}>
          <ImageAdd20Regular /><span>插入图片</span>
        </button>}
        {isReadonlyPreview && onChangeEncoding && <button type="button" disabled={busy} onClick={onChangeEncoding}>
          <span>更换编码</span><kbd>{tab.encoding}</kbd>
        </button>}
      </section>}
      <section aria-label="文本视图选项">
        <button type="button" disabled={busy} aria-pressed={tab.wrap} onClick={onWrap}>自动换行</button>
        {showUtf8Convert && <button type="button" disabled={busy} onClick={onUtf8}>转换为 UTF-8</button>}
        <CommandMenu label="滚动条显示" closeParent trigger={<>滚动条显示</>}>
          {scrollbarOptions.map(([mode, label]) => <button key={mode} aria-pressed={mode === scrollbarMode}
            onClick={() => onScrollbar(mode)}>{label}</button>)}
        </CommandMenu>
      </section>
    </FloatingActionDock>
  </div>;
}
