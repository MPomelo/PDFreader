import {
  ChatBubblesQuestion16Regular, Copy16Regular, Dismiss16Regular, List16Regular, Search20Regular,
  Translate16Regular, ZoomIn16Regular, ZoomOut16Regular,
} from '@fluentui/react-icons';
import { renderAsync } from 'docx-preview';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScrollbarMode } from '../local/repository';
import { copyText } from '../text/document';
import { CommandMenu } from '../ui/CommandMenu';
import { FloatingActionDock } from '../ui/FloatingActionDock';
import { scrollbarOptions } from '../ui/WorkspaceRail';
import type { DocumentCommandHandle } from '../workspace/document-commands';
import { WordFindBar } from './WordFindBar';
import { hydrateOmmlPlaceholders, preprocessDocxOmml } from './omml';
import {
  collectTextMatchRanges, extractWordHeadings, formatWordSize, isSafeBookmarkHref, isSafeExternalUrl,
  openSafeExternalUrl, readNativeWordDocxBytes, sanitizeWordHtmlToFragment,
  type WordDocumentHandle, type WordHeading, type WordTab,
} from './word';
import './word.css';

type Props = {
  tab: WordTab;
  active: boolean;
  busy: boolean;
  scrollbarMode: ScrollbarMode;
  registerCommand: (id: string, handle: DocumentCommandHandle | null) => void;
  registerWordHandle: (id: string, handle: WordDocumentHandle | null) => void;
  onScrollbar: (mode: ScrollbarMode) => void;
  onTranslateSelection?: (text: string) => void;
  onAskSelection?: (text: string) => void;
  onCopy: (message: string) => void;
  onError: (message: string) => void;
  onClose: () => void;
};

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.0;
const ZOOM_STEP = 0.15;
const WORD_HIBERNATE_DELAY_MS = 15_000;
const WORD_LARGE_BYTES = 512 * 1024;
const WORD_LARGE_DOM_NODES = 400;

function clearHighlights() {
  const highlights = (globalThis.CSS as any)?.highlights;
  if (!highlights) return;
  highlights.delete('word-find-all');
  highlights.delete('word-find-current');
}

function applyHighlights(ranges: Range[], currentIndex: number) {
  const cssObj = globalThis.CSS as any;
  const HighlightCtor = (globalThis as any).Highlight;
  if (!cssObj?.highlights || typeof HighlightCtor !== 'function') return;
  if (!ranges.length) {
    clearHighlights();
    return;
  }
  cssObj.highlights.set('word-find-all', new HighlightCtor(...ranges));
  const activeRange = ranges[currentIndex % ranges.length];
  if (activeRange) {
    cssObj.highlights.set('word-find-current', new HighlightCtor(activeRange));
  } else {
    cssObj.highlights.delete('word-find-current');
  }
}

export function WordPane({
  tab,
  active,
  busy,
  scrollbarMode,
  registerCommand,
  registerWordHandle,
  onScrollbar,
  onTranslateSelection,
  onAskSelection,
  onCopy,
  onError,
  onClose,
}: Props) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const styleHostRef = useRef<HTMLDivElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const plainTextRef = useRef(tab.plainText ?? '');
  const savedScrollRef = useRef({ top: 0, left: 0 });

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(tab.error ?? '');
  const [zoom, setZoom] = useState(1);
  const [headings, setHeadings] = useState<WordHeading[]>([]);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [hibernated, setHibernated] = useState(false);

  // 文内查找状态
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  const [findCount, setFindCount] = useState(0);
  const [findFocusSignal, setFindFocusSignal] = useState(0);

  const zoomIn = useCallback(() => {
    setZoom(z => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 100) / 100));
  }, []);
  const zoomOut = useCallback(() => {
    setZoom(z => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 100) / 100));
  }, []);
  const zoomReset = useCallback(() => setZoom(1), []);
  const openFind = useCallback(() => {
    setFindOpen(true);
    setFindFocusSignal(n => n + 1);
  }, []);

  // 注册统一命令句柄（缩放与 Ctrl+F 查找；Word 为只读，不提供 undo/redo）
  const commandApiRef = useRef({ zoomIn, zoomOut, zoomReset, openFind });
  commandApiRef.current = { zoomIn, zoomOut, zoomReset, openFind };

  useEffect(() => {
    registerCommand(tab.id, {
      find: () => commandApiRef.current.openFind(),
      zoom: cmd => {
        if (cmd === 'zoom-in') commandApiRef.current.zoomIn();
        else if (cmd === 'zoom-out') commandApiRef.current.zoomOut();
        else commandApiRef.current.zoomReset();
      },
    });
    return () => registerCommand(tab.id, null);
  }, [tab.id, registerCommand]);

  // 获取容器内当前选中文本
  const getSelectionText = useCallback(() => {
    const sel = window.getSelection();
    const container = contentRef.current;
    if (!sel || sel.isCollapsed || !container) return '';
    if (!container.contains(sel.anchorNode) && !container.contains(sel.focusNode)) return '';
    return sel.toString().trim();
  }, []);

  useEffect(() => {
    registerWordHandle(tab.id, {
      selection: getSelectionText,
      plainText: () => {
        const rendered = contentRef.current?.innerText?.trim();
        return rendered || plainTextRef.current;
      },
    });
    return () => registerWordHandle(tab.id, null);
  }, [tab.id, registerWordHandle, getSelectionText]);

  // 后台高内存 Word 标签延迟休眠：释放重型 DOM 与内嵌图片缓存，切回激活时透明重载并恢复滚动位置与缩放
  useEffect(() => {
    if (active) {
      if (hibernated) setHibernated(false);
      else if (viewportRef.current) {
        const { top, left } = savedScrollRef.current;
        if (viewportRef.current.scrollTop !== top || viewportRef.current.scrollLeft !== left) {
          viewportRef.current.scrollTo({ top, left });
        }
      }
      return;
    }
    if (hibernated || loading || loadError) return;
    const container = contentRef.current;
    const isHeavy = tab.fileSize >= WORD_LARGE_BYTES
      || Boolean(container && (container.querySelector('img') || container.getElementsByTagName('*').length >= WORD_LARGE_DOM_NODES));
    if (!isHeavy) return;
    const timer = setTimeout(() => {
      contentRef.current?.replaceChildren();
      styleHostRef.current?.replaceChildren();
      rangesRef.current = [];
      setHibernated(true);
    }, WORD_HIBERNATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [active, hibernated, loading, loadError, tab.fileSize]);

  // 渲染 Word 文档内容（.docx / 转换后的 .doc / .odt / .rtf / .doc 降级文本）
  useEffect(() => {
    if (hibernated) return;
    let cancelled = false;
    const container = contentRef.current;
    const styleHost = styleHostRef.current;
    if (!container || !styleHost) return;

    const restoreScroll = () => {
      requestAnimationFrame(() => {
        const vp = viewportRef.current;
        if (!vp || cancelled) return;
        const { top, left } = savedScrollRef.current;
        if (top > 0 || left > 0) vp.scrollTo({ top, left });
      });
    };

    setLoading(true);
    setLoadError('');
    setHeadings([]);
    container.replaceChildren();
    styleHost.replaceChildren();
    rangesRef.current = [];
    setFindCount(0);

    const run = async () => {
      if (tab.mode === 'docx' || tab.mode === 'converted_docx') {
        const rawBuffer = tab.file
          ? await tab.file.arrayBuffer()
          : await readNativeWordDocxBytes(tab.path, tab.token);
        if (cancelled) return;

        const { buffer, formulas } = await preprocessDocxOmml(rawBuffer);
        if (cancelled) return;

        await renderAsync(buffer, container, styleHost, {
          className: 'word-docx',
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: true,
          ignoreFonts: false,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
          useBase64URL: false,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
        });
        if (cancelled) return;

        if (formulas.size > 0) {
          hydrateOmmlPlaceholders(container, formulas);
        }
        // 为所有链接附加目标地址 Tooltip
        container.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
          const href = anchor.getAttribute('href')?.trim() ?? '';
          if (href && !anchor.title) anchor.title = href;
        });
        plainTextRef.current = (container.innerText ?? '').trim();
        setHeadings(extractWordHeadings(container));
        setLoading(false);
        restoreScroll();
        return;
      }

      if (tab.mode === 'html_safe') {
        const paper = document.createElement('article');
        paper.className = 'word-paper';
        paper.appendChild(sanitizeWordHtmlToFragment(tab.html ?? ''));
        container.appendChild(paper);
        plainTextRef.current = tab.plainText || (paper.innerText ?? '').trim();
        setHeadings(extractWordHeadings(paper));
        setLoading(false);
        restoreScroll();
        return;
      }

      // plain_fallback (.doc 未安装 Office 降级纯文本视图)
      const paper = document.createElement('article');
      paper.className = 'word-paper';
      const paragraphs = (tab.plainText ?? '').split(/\r?\n/).filter(line => line.trim().length > 0);
      if (paragraphs.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'word-empty-hint';
        empty.textContent = '该旧版 .doc 文档未能提取出可显示文本。';
        paper.appendChild(empty);
      } else {
        for (const text of paragraphs) {
          const p = document.createElement('p');
          p.textContent = text;
          paper.appendChild(p);
        }
      }
      container.appendChild(paper);
      plainTextRef.current = tab.plainText ?? '';
      setHeadings([]);
      setLoading(false);
      restoreScroll();
    };

    void run().catch(err => {
      if (!cancelled) {
        setLoading(false);
        setLoadError(String(err));
      }
    });

    return () => {
      cancelled = true;
      clearHighlights();
    };
  }, [tab.id, tab.path, tab.token, tab.file, tab.mode, tab.html, tab.plainText, hibernated]);

  const scrollToRange = useCallback((range: Range) => {
    const target = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
    target?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  }, []);

  // 执行文内非破坏性查找 + CSS Custom Highlight API 高亮
  useEffect(() => {
    if (!active) {
      clearHighlights();
      return;
    }
    const container = contentRef.current;
    if (!findOpen || !findQuery || !container || loading) {
      rangesRef.current = [];
      setFindCount(0);
      clearHighlights();
      return;
    }
    const ranges = collectTextMatchRanges(container, findQuery, findCaseSensitive);
    rangesRef.current = ranges;
    setFindCount(ranges.length);
    setFindIndex(0);
    applyHighlights(ranges, 0);
    if (ranges[0]) scrollToRange(ranges[0]);
  }, [active, findOpen, findQuery, findCaseSensitive, loading, scrollToRange]);

  const stepFind = useCallback((delta: 1 | -1) => {
    const ranges = rangesRef.current;
    if (!ranges.length) return;
    setFindIndex(prev => {
      const next = (prev + delta + ranges.length) % ranges.length;
      applyHighlights(ranges, next);
      scrollToRange(ranges[next]);
      return next;
    });
  }, [scrollToRange]);

  // 拦截容器内超链接点击：外链安全调用系统浏览器，文内书签平滑滚动
  const handleContentClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href]');
    if (!anchor) return;
    event.preventDefault();
    const href = anchor.getAttribute('href')?.trim() ?? '';
    if (!href) return;

    if (isSafeBookmarkHref(href)) {
      const id = decodeURIComponent(href.slice(1));
      const container = contentRef.current;
      if (!container || !id) return;
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/"/g, '\\"');
      const target = container.querySelector<HTMLElement>(`#${escaped}, [name="${escaped}"]`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.remove('word-bookmark-flash');
        void target.offsetWidth;
        target.classList.add('word-bookmark-flash');
      }
      return;
    }

    if (isSafeExternalUrl(href)) {
      void openSafeExternalUrl(href).catch(err => onError(String(err)));
      return;
    }
    onError('出于安全策略，已阻止打开不支持协议的链接。');
  };

  const handleCopySelection = () => {
    const selected = getSelectionText();
    if (!selected) {
      onError('请先在文档中选中需要复制的文字。');
      return;
    }
    void copyText(selected).then(() => onCopy('已复制选中文字'), err => onError(String(err)));
  };

  const handleTranslateSelection = () => {
    const selected = getSelectionText();
    if (!selected) {
      onError('请先在文档中选中需要翻译的文字。');
      return;
    }
    onTranslateSelection?.(selected);
  };

  const handleAskSelection = () => {
    const selected = getSelectionText();
    if (!selected) {
      onError('请先在文档中选中需要发送给 AI 的文字。');
      return;
    }
    onAskSelection?.(selected);
  };

  const percent = Math.round(zoom * 100);
  const formatLabel = tab.format.toUpperCase();
  const modeNote = tab.notice || (
    tab.mode === 'converted_docx'
      ? '已转换为临时只读视图'
      : tab.mode === 'plain_fallback'
        ? '旧版 .doc 文本降级只读视图'
        : 'Word 只读查看'
  );

  return <div
    id={'document-pane-' + tab.id}
    className="document-pane word-pane"
    data-active={active}
    data-format={tab.format}
    data-word-mode={tab.mode}
    role="tabpanel"
    aria-labelledby={'document-tab-' + tab.id}
    aria-hidden={!active}
    inert={!active}
  >
    {tab.notice && !bannerDismissed && (tab.mode === 'plain_fallback' || tab.mode === 'converted_docx') && (
      <div className="word-status-banner" role="status">
        <span>{tab.notice}</span>
        <button type="button" aria-label="隐藏状态提示" onClick={() => setBannerDismissed(true)}>
          <Dismiss16Regular />
        </button>
      </div>
    )}

    {findOpen && <WordFindBar
      query={findQuery}
      caseSensitive={findCaseSensitive}
      matchIndex={findIndex}
      matchCount={findCount}
      focusSignal={findFocusSignal}
      onQueryChange={setFindQuery}
      onToggleCase={() => setFindCaseSensitive(v => !v)}
      onStep={stepFind}
      onClose={() => {
        setFindOpen(false);
        clearHighlights();
      }}
    />}

    <div
      ref={viewportRef}
      className="word-viewport"
      onScroll={event => {
        if (!active || hibernated) return;
        const el = event.currentTarget;
        savedScrollRef.current = { top: el.scrollTop, left: el.scrollLeft };
      }}
    >
      <div ref={styleHostRef} className="word-style-host" hidden />
      {loading && !loadError && <div className="loading" role="status">正在解析 {tab.name}…</div>}
      {loadError && <div className="document-error" role="alert">
        <h2>Word 文档无法打开</h2>
        <p>{loadError}</p>
        <button type="button" onClick={onClose}>关闭此标签</button>
      </div>}
      <div
        className="word-stage"
        style={{ zoom }}
      >
        <div
          ref={contentRef}
          className={tab.mode === 'docx' || tab.mode === 'converted_docx' ? 'word-docx-host' : 'word-html-host'}
          onClick={handleContentClick}
        />
      </div>
    </div>

    <FloatingActionDock
      label="Word 文档操作"
      disabled={busy}
      badge={<div className="word-dock-meta">
        <strong>{formatLabel} · 只读</strong>
        <span>{formatWordSize(tab.fileSize)} · {percent}% · {modeNote}</span>
      </div>}
    >
      <button type="button" disabled={busy || loading || !!loadError} onClick={openFind}>
        <Search20Regular /><span>文档内查找</span><kbd>Ctrl+F</kbd>
      </button>

      <section aria-label="缩放">
        <div className="word-dock-row">
          <button type="button" disabled={busy || zoom >= MAX_ZOOM} data-keep-open="true" onClick={zoomIn}>
            <ZoomIn16Regular />放大
          </button>
          <button type="button" disabled={busy || zoom <= MIN_ZOOM} data-keep-open="true" onClick={zoomOut}>
            <ZoomOut16Regular />缩小
          </button>
        </div>
        <button type="button" disabled={busy || Math.abs(zoom - 1) < 0.01} onClick={zoomReset}>
          重置缩放 (100%)
        </button>
      </section>

      {headings.length > 0 && <section aria-label="目录跳转">
        <CommandMenu
          label="标题目录"
          popupClassName="command-menu word-outline-popup"
          closeParent
          trigger={<><List16Regular /><span>标题目录 ({headings.length})</span></>}
        >
          {headings.map(item => <button
            key={item.id}
            type="button"
            className="word-outline-item"
            style={{ paddingInlineStart: `${8 + (item.level - 1) * 12}px` }}
            title={item.text}
            onClick={() => item.element.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          >
            {item.text}
          </button>)}
        </CommandMenu>
      </section>}

      <section aria-label="选中文本与引用">
        <button type="button" disabled={busy || loading || !!loadError} onClick={handleCopySelection}>
          <Copy16Regular /><span>复制选中文本</span>
        </button>
        {onTranslateSelection && <button type="button" disabled={busy || loading || !!loadError} onClick={handleTranslateSelection}>
          <Translate16Regular /><span>翻译选中内容</span>
        </button>}
        {onAskSelection && <button type="button" disabled={busy || loading || !!loadError} onClick={handleAskSelection}>
          <ChatBubblesQuestion16Regular /><span>发送到 AI 对话</span>
        </button>}
      </section>

      <section aria-label="显示选项">
        <CommandMenu label="滚动条显示" closeParent trigger={<>滚动条显示</>}>
          {scrollbarOptions.map(([mode, label]) => <button key={mode} aria-pressed={mode === scrollbarMode}
            onClick={() => onScrollbar(mode)}>{label}</button>)}
        </CommandMenu>
      </section>
    </FloatingActionDock>
  </div>;
}

export default WordPane;
