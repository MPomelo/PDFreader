import { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { ReaderAdapter, type NativePageLayout, type ReaderEvent, type ReaderState } from './ReaderAdapter';
import type { Accent, ColorScheme, Density, Palette } from '../ui/appearance';
import type { ScrollbarMode } from '../local/repository';

export type PdfTab = {
  kind: 'pdf';
  id: string;
  name: string;
  path: string;
  fingerprint: string;
  docUrl?: string;
  bytes?: Uint8Array;
  initialPage: number;
  initialZoom: string;
  state: ReaderState | null;
  error?: string;
};

const PDF_HIBERNATE_DELAY_MS = 45_000;

export function DocumentPane({
  tab, active, linkPreviewActive, theme, accent, palette, density, uiFontSize, scrollbarMode, selectionToolbar,
  register, onEvent, onOpened, onClose,
}: {
  tab: PdfTab; active: boolean; linkPreviewActive: boolean; theme: ColorScheme; accent: Accent; palette: Palette;
  density: Density; uiFontSize: number; scrollbarMode: ScrollbarMode; selectionToolbar: boolean;
  register: (id: string, adapter: ReaderAdapter | null) => void;
  onEvent: (id: string, event: ReaderEvent) => void;
  onOpened: (id: string, state?: ReaderState, error?: string) => void;
  onClose: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const adapter = useRef<ReaderAdapter | null>(null);
  const events = useRef(onEvent);
  const opened = useRef(onOpened);
  events.current = onEvent;
  opened.current = onOpened;

  // 后台恢复且支持流式重开的标签延迟到首次激活再挂载 iframe，避免多标签冷启动并发实例化多个 PDF.js Worker
  const canDefer = Boolean(tab.docUrl);
  const [mounted, setMounted] = useState(() => active || !canDefer);
  const resumeRef = useRef({ page: tab.initialPage, zoom: tab.initialZoom });
  if (tab.state) {
    resumeRef.current = { page: tab.state.page, zoom: tab.state.zoom || tab.initialZoom };
  }

  useEffect(() => {
    if (active) {
      if (!mounted) setMounted(true);
      return;
    }
    // 仅对干净（无未保存批注）且支持流式重载的后台标签执行超时休眠释放 iframe/Worker
    if (!mounted || !tab.docUrl || tab.state?.dirty) return;
    const timer = setTimeout(() => {
      if (!tab.state?.dirty) setMounted(false);
    }, PDF_HIBERNATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [active, mounted, tab.docUrl, tab.state?.dirty]);

  useEffect(() => {
    if (!mounted || !frame.current) return;
    let disposed = false;
    const nativeLayout = tab.path && isTauri() ? async (page: number) =>
      invoke<NativePageLayout | null>('native_page_layout', { path: tab.path, fingerprint: tab.fingerprint, page }) : undefined;
    const reader = new ReaderAdapter(frame.current, event => events.current(tab.id, event), nativeLayout);
    adapter.current = reader;
    register(tab.id, reader);
    reader.setHostToolbar(true);
    reader.setAppearance(theme, accent, palette, density, uiFontSize, scrollbarMode);
    reader.setSelectionToolbar(selectionToolbar);
    reader.setLinkPreviewActive(linkPreviewActive);
    void (async () => {
      try {
        const source = tab.docUrl ? { url: tab.docUrl } : tab.bytes;
        if (!source) throw Error('文档数据不可用，请重新打开');
        const state = await reader.open(source, tab.name);
        const target = resumeRef.current;
        const restored = await reader.restore(Math.min(target.page, state.pages), target.zoom);
        if (!disposed) opened.current(tab.id, restored);
      } catch (error) {
        if (!disposed) opened.current(tab.id, undefined, String(error));
      }
    })();
    return () => {
      disposed = true;
      adapter.current = null;
      register(tab.id, null);
      reader.dispose();
    };
  }, [mounted]);

  useEffect(() => { adapter.current?.setAppearance(theme, accent, palette, density, uiFontSize, scrollbarMode); }, [theme, accent, palette, density, uiFontSize, scrollbarMode]);
  useEffect(() => { adapter.current?.setSelectionToolbar(selectionToolbar); }, [selectionToolbar]);
  useEffect(() => { adapter.current?.setLinkPreviewActive(linkPreviewActive); }, [linkPreviewActive]);

  return <div id={'document-pane-' + tab.id} className="document-pane" data-active={active} role="tabpanel" aria-labelledby={'document-tab-' + tab.id} aria-hidden={!active} inert={!active}>
    {mounted && <iframe ref={frame} title={'PDF · ' + tab.name} src="/pdfjs/web/viewer.html?file=" />}
    {(!mounted || (!tab.state && !tab.error)) && <div className="loading" role="status">正在打开 {tab.name}…</div>}
    {tab.error && <div className="document-error" role="alert"><h2>文档无法打开</h2><p>{tab.error}</p><button onClick={onClose}>关闭此标签</button></div>}
  </div>;
}
