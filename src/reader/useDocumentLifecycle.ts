import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AnnotationDraft, ReaderAdapter } from './ReaderAdapter';
import type { PdfTab } from './DocumentPane';
import { mayLeaveDocument, type LeaveChoice } from './leave-document';
import { useDraftRecovery } from './useDraftRecovery';
import { useEncodingRetry } from './useEncodingRetry';
import { repository, digest, type Layout, type Note, type Recent, type ReaderPreferences } from '../local/repository';
import type { UnsavedPrompt } from '../ui/ConfirmDialogs';
import type { TextEditor } from '../text/TextPane';
import { cursorStore } from '../text/cursor-store';
import {
  chooseTextDestination, documentKind, normalizeTextContent, openedTextTab, openNativeText,
  readonlyPreviewTab, textDirty,
  type OpenedText, type ReadonlyPreviewMeta, type TextEncoding, type TextKind, type TextMode, type TextTab,
} from '../text/document';
import { parseExplorerError, type WorkspaceTextPreview } from '../explorer/ipc';
import { saveNativeText } from '../text/attachments';
import type { Material } from '../chat/model';
import type { StopChat } from '../chat/ChatPane';
import { chatHistory } from '../chat/history';
import { sourceKind, textQuote } from '../chat/source-location';
import { downloadBlob } from '../ui/format';
import { binaryCommand } from './pdfDrafts';
import { displayPath } from '../ui/display-path';
import { columnOf, documentsToRestore, readWorkspace, saveWorkspace, singleTranslation, type Column, type Resource, type Workspace } from '../workspace/layout';
import {
  isImageTab, isPdfTab, isReadonlyTextPreviewTab, isSheetTab, isTextKind, isTextTab, isWordTab,
  type ImageTab, type SheetTab, type WordTab,
} from '../workspace/document-kind';
import type { SheetFileData } from '../sheet/sheet';
import { openedImageTab, readNativeImageMeta } from '../image/image';
import type { DocumentTab } from '../workspace/useWorkspaceStore';

export type LocalSnapshot = typeof repository.snapshot;

export type DocumentLifecycleOptions = {
  exclusiveRef: RefObject<boolean>;
  tabsRef: RefObject<DocumentTab[]>;
  workspaceRef: RefObject<Workspace>;
  extrasRef: RefObject<Resource[]>;
  layoutReadyRef: RefObject<boolean>;
  preserveLayout: RefObject<boolean>;
  temporaryChats: RefObject<Set<string>>;
  updateTabs: (mutate: (previous: DocumentTab[]) => DocumentTab[]) => void;
  updateWorkspace: (next: Workspace) => void;
  updateExtras: (next: Resource[]) => void;
  focusColumn: (column: Column, force?: boolean) => void;
  addFeature: (kind: 'translation' | 'chat', column: Column, source?: string) => string;
  addDocument: (tab: DocumentTab, column: Column, restoring?: boolean) => void;
  patchText: (id: string, patch: Partial<TextTab>) => void;
  patchSheet: (id: string, patch: Partial<SheetTab>) => void;
  activate: (id: string, force?: boolean) => void;
  removeFromWorkspace: (id: string) => void;
  workspaceSnapshot: (current?: Workspace) => ReturnType<typeof saveWorkspace>;
  panes: RefObject<Map<string, ReaderAdapter>>;
  editors: RefObject<Map<string, TextEditor>>;
  chatStops: RefObject<Map<string, StopChat>>;
  prefsRef: RefObject<ReaderPreferences>;
  layoutRef: RefObject<Layout>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  pickerColumnRef: RefObject<Column>;
  pendingNote: (id: string) => { draft: AnnotationDraft; value: string } | undefined;
  showAnnotations: (id: string) => void;
  finishNote: (tabId: string, draftId: string, value: string | null) => Promise<void>;
  onCleanupPdfTab: (id: string) => void;
  onCleanupExtraTab: (id: string) => void;
  onImagesDropped: (paths: string[], x: number, y: number) => void;
  onInitLocal: (snapshot: LocalSnapshot) => void;
  onLayoutReady: () => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
};

export function useDocumentLifecycle(options: DocumentLifecycleOptions) {
  const opts = useRef(options);

  const [operation, setOperation] = useState('');
  const [missing, setMissing] = useState<Record<string, string>>({});
  const [prompt, setPrompt] = useState<UnsavedPrompt | null>(null);
  const leaveAnswer = useRef<((choice: LeaveChoice) => void) | null>(null);
  const progressTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const restoreRender = useRef<{ id: string; resolve: () => void } | null>(null);

  const {
    encodingFile,
    encodingPrompt,
    encodingError,
    answerEncoding,
    resolveInitialEncoding,
    reencodeWithRetry,
  } = useEncodingRetry();

  const draftDepsRef = useRef({
    tabsRef: options.tabsRef,
    workspaceRef: options.workspaceRef,
    panes: options.panes,
    editors: options.editors,
    addDocument: options.addDocument,
    patchText: options.patchText,
    activate: options.activate,
    runOperation,
    openPath,
    onError: options.onError,
    onNotice: options.onNotice,
  });

  const {
    recoverableDrafts,
    recoverablePdfs,
    trackTextDraft,
    trackPdfDraft,
    forgetTabDraft,
    scanRecoverableDrafts,
    recoverTextDraft,
    discardTextDraft,
    recoverPdfDraft,
    discardPdfDraft,
  } = useDraftRecovery(draftDepsRef);

  function reportRestoreRender(id: string) {
    if (restoreRender.current?.id === id) restoreRender.current.resolve();
  }

  // 用启动就绪 Promise 与独占空闲等待队列替代定时轮询锁
  const [bootGate] = useState(() => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  });
  const idleWaiters = useRef<(() => void)[]>([]);
  const openQueue = useRef(Promise.resolve());

  function waitUntilIdle() {
    if (!opts.current.exclusiveRef.current) return Promise.resolve();
    return new Promise<void>(resolve => { idleWaiters.current.push(resolve); });
  }

  function notifyIdle() {
    const waiters = idleWaiters.current.splice(0);
    for (const resolve of waiters) resolve();
  }

  async function runOperation<T>(label: string, work: () => Promise<T>): Promise<T | undefined> {
    if (opts.current.exclusiveRef.current) return;
    opts.current.exclusiveRef.current = true;
    setOperation(label);
    opts.current.onError('');
    opts.current.onNotice('');
    try {
      return await work();
    } catch (error) {
      opts.current.onError(String(error));
    } finally {
      opts.current.exclusiveRef.current = false;
      setOperation('');
      notifyIdle();
    }
  }

  function queueOpen(work: () => Promise<void>) {
    openQueue.current = openQueue.current.catch(() => {}).then(async () => {
      await bootGate.promise;
      while (opts.current.exclusiveRef.current) await waitUntilIdle();
      await runOperation('opening', work);
    });
    return openQueue.current;
  }

  function answerLeave(choice: LeaveChoice) {
    const resolve = leaveAnswer.current;
    leaveAnswer.current = null;
    setPrompt(null);
    resolve?.(choice);
  }

  async function persist(tab: DocumentTab) {
    if (tab.kind === 'pdf' && tab.state) {
      await repository.progress({
        fingerprint: tab.fingerprint,
        name: tab.name,
        path: tab.path,
        page: tab.state.page,
        zoom: tab.state.zoom || 'auto',
        time: new Date().toISOString(),
      });
    }
  }

  function scheduleProgress(id: string) {
    clearTimeout(progressTimers.current.get(id));
    progressTimers.current.set(id, setTimeout(() => {
      progressTimers.current.delete(id);
      const tab = opts.current.tabsRef.current.find(item => item.id === id);
      if (tab) void persist(tab).catch(() => {});
    }, 500));
  }

  async function openNativePdfUrl(
    docToken: string,
    fingerprint: string,
    name: string,
    path: string,
    expected = '',
    page?: number,
    column = opts.current.workspaceRef.current.focus,
    restoredId?: string,
  ): Promise<string> {
    if (expected && fingerprint !== expected) throw Error('所选文件内容不匹配，未替换旧记录。');
    const existing = opts.current.tabsRef.current.find((tab): tab is PdfTab =>
      tab.kind === 'pdf' && tab.path.toLowerCase() === path.toLowerCase(),
    );
    if (existing) {
      if (expected && existing.fingerprint !== expected) throw Error('此路径已打开另一个版本，请关闭旧标签后重试。');
      opts.current.updateTabs(items => items.map(tab => tab.id === existing.id ? { ...tab, path } : tab));
      opts.current.activate(existing.id, true);
      if (page && existing.state) await opts.current.panes.current.get(existing.id)?.restore(page, existing.state.zoom);
      return existing.id;
    }
    const saved = opts.current.prefsRef.current.restoreProgress
      ? repository.snapshot.book.recents.find(item => item.fingerprint === fingerprint)
      : null;
    const id = restoredId ?? crypto.randomUUID();
    opts.current.addDocument({
      kind: 'pdf',
      id,
      name,
      path,
      fingerprint,
      docUrl: `http://localdoc.localhost/pdf/${encodeURIComponent(docToken)}`,
      initialPage: page || saved?.page || 1,
      initialZoom: saved?.zoom || opts.current.prefsRef.current.defaultZoom,
      state: null,
    }, column, !!restoredId);
    return id;
  }

  async function openData(
    bytes: Uint8Array,
    name: string,
    path = '',
    expected = '',
    page?: number,
    column = opts.current.workspaceRef.current.focus,
    restoredId?: string,
  ): Promise<string> {
    if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw Error(`${name} 不是有效的 PDF`);
    const fingerprint = await digest(bytes);
    if (expected && fingerprint !== expected) throw Error('所选文件内容不匹配，未替换旧记录。');
    const existing = opts.current.tabsRef.current.find((tab): tab is PdfTab =>
      tab.kind === 'pdf' && (path ? tab.path.toLowerCase() === path.toLowerCase() : !tab.path && tab.name === name && tab.fingerprint === fingerprint),
    );
    if (existing) {
      if (expected && existing.fingerprint !== expected) throw Error('此路径已打开另一个版本，请关闭旧标签后重试。');
      if (path) opts.current.updateTabs(items => items.map(tab => tab.id === existing.id ? { ...tab, path } : tab));
      opts.current.activate(existing.id, true);
      if (page && existing.state) await opts.current.panes.current.get(existing.id)?.restore(page, existing.state.zoom);
      return existing.id;
    }
    const saved = opts.current.prefsRef.current.restoreProgress
      ? repository.snapshot.book.recents.find(item => item.fingerprint === fingerprint)
      : null;
    const id = restoredId ?? crypto.randomUUID();
    opts.current.addDocument({
      kind: 'pdf',
      id,
      name,
      path,
      fingerprint,
      bytes,
      initialPage: page || saved?.page || 1,
      initialZoom: saved?.zoom || opts.current.prefsRef.current.defaultZoom,
      state: null,
    }, column, !!restoredId);
    return id;
  }

  async function openText(
    kind: TextKind,
    load: (encoding?: TextEncoding) => Promise<OpenedText>,
    column = opts.current.workspaceRef.current.focus,
    restoredId?: string,
    verify?: (tab: TextTab) => void,
    initialMode?: TextMode,
  ) {
    const initial = await load();
    const existing = opts.current.tabsRef.current.find((tab): tab is TextTab => isTextTab(tab) && !!initial.path && tab.path.toLowerCase() === initial.path.toLowerCase());
    if (existing) {
      verify?.(existing);
      if (initialMode && existing.mode !== initialMode) opts.current.patchText(existing.id, { mode: initialMode });
      opts.current.activate(existing.id, true);
      return existing.id;
    }
    const file = await resolveInitialEncoding({
      initial,
      getName: item => item.name,
      needsEncoding: item => item.content === null,
      load: encoding => load(encoding),
    });
    if (!file) return '';
    const tab = openedTextTab(kind, file, initialMode);
    verify?.(tab);
    if (restoredId) tab.id = restoredId;
    opts.current.addDocument(tab, column, !!restoredId);
    return tab.id;
  }

  async function openReadonlyPreview(
    load: (encoding?: TextEncoding) => Promise<WorkspaceTextPreview>,
    meta: ReadonlyPreviewMeta,
    column = opts.current.workspaceRef.current.focus,
  ): Promise<string> {
    const existing = opts.current.tabsRef.current.find((tab): tab is TextTab =>
      isReadonlyTextPreviewTab(tab) && tab.readonlyPreview?.key === meta.key,
    );
    if (existing) {
      opts.current.activate(existing.id, true);
      return existing.id;
    }
    const initial = await load();
    const preview = await resolveInitialEncoding({
      initial,
      getName: item => item.name,
      needsEncoding: item => item.content === null || !item.encoding,
      load: encoding => load(encoding),
      mapError: error => {
        const parsed = parseExplorerError(error);
        return parsed.code === 'invalid_encoding' ? parsed.message : null;
      },
    });
    if (!preview || preview.content === null || !preview.encoding) return '';
    const tab = readonlyPreviewTab(
      { name: preview.name, content: preview.content, encoding: preview.encoding, bom: preview.bom },
      meta,
    );
    opts.current.addDocument(tab, column);
    return tab.id;
  }

  async function changeReadonlyPreviewEncoding(
    tabId: string,
    load: (encoding: TextEncoding) => Promise<WorkspaceTextPreview>,
  ): Promise<boolean> {
    const current = opts.current.tabsRef.current.find((tab): tab is TextTab => isReadonlyTextPreviewTab(tab) && tab.id === tabId);
    if (!current) return false;
    const result = await reencodeWithRetry({
      name: current.name,
      initialEncoding: current.encoding,
      reason: `选择用于重新读取“${current.name}”的文件编码。`,
      load,
      isValid: preview => preview.content !== null && Boolean(preview.encoding),
      invalidMessage: '无法用所选编码读取此文件，请选择其他编码。',
      mapError: error => {
        const parsed = parseExplorerError(error);
        if (parsed.code === 'invalid_encoding') return parsed.message;
        if (parsed.code === 'stale_session') {
          throw Error('原文件夹会话已关闭或已切换，当前仅保留已读取的只读快照，无法重新读取文件编码。');
        }
        throw Error(parsed.message);
      },
    });
    if (!result) return false;
    const { content, encoding, bom } = result.value;
    if (content === null || !encoding) return false;
    const { source, eol } = normalizeTextContent(content);
    opts.current.editors.current.get(tabId)?.replaceDoc(source);
    opts.current.patchText(tabId, {
      source,
      savedSource: source,
      encoding,
      savedEncoding: encoding,
      bom,
      savedBom: bom,
      eol,
    });
    opts.current.onNotice(`已按 ${encoding} 重新读取 ${current.name}`);
    return true;
  }

  async function openImage(
    path: string,
    column = opts.current.workspaceRef.current.focus,
    restoredId?: string,
  ) {
    const existing = opts.current.tabsRef.current.find((tab): tab is ImageTab =>
      isImageTab(tab) && !!path && tab.path.toLowerCase() === path.toLowerCase(),
    );
    if (existing) {
      opts.current.activate(existing.id, true);
      return existing.id;
    }
    const meta = await readNativeImageMeta(path);
    const sameMeta = opts.current.tabsRef.current.find((tab): tab is ImageTab =>
      isImageTab(tab) && !!meta.path && tab.path.toLowerCase() === meta.path.toLowerCase(),
    );
    if (sameMeta) {
      opts.current.activate(sameMeta.id, true);
      return sameMeta.id;
    }
    const tab = openedImageTab(meta, restoredId || crypto.randomUUID());
    opts.current.addDocument(tab, column, !!restoredId);
    return tab.id;
  }

  async function openSheet(
    load: (encoding?: TextEncoding) => Promise<SheetFileData>,
    column = opts.current.workspaceRef.current.focus,
    restoredId?: string,
  ) {
    const initial = await load();
    const existing = opts.current.tabsRef.current.find((tab): tab is SheetTab =>
      isSheetTab(tab) && !!initial.path && tab.path.toLowerCase() === initial.path.toLowerCase(),
    );
    if (existing) {
      opts.current.activate(existing.id, true);
      return existing.id;
    }
    const file = await resolveInitialEncoding({
      initial,
      getName: item => item.name,
      needsEncoding: item => item.needsEncoding,
      load: encoding => load(encoding),
    });
    if (!file) return '';
    const { openedSheetTab } = await import('../sheet/sheet');
    const tab = openedSheetTab(file, restoredId || crypto.randomUUID());
    opts.current.addDocument(tab, column, !!restoredId);
    return tab.id;
  }

  async function changeSheetEncoding(tabId: string): Promise<boolean> {
    const current = opts.current.tabsRef.current.find((tab): tab is SheetTab => isSheetTab(tab) && tab.id === tabId);
    if (!current || !current.path || !isTauri()) return false;
    if (current.dirty) {
      opts.current.onError('请先保存当前修改后再切换编码。');
      return false;
    }
    const { readNativeSheet } = await import('../sheet/sheet');
    const result = await reencodeWithRetry({
      name: current.name,
      initialEncoding: current.encoding ?? 'UTF-8',
      reason: `选择用于重新读取“${current.name}”的文件编码。`,
      load: encoding => readNativeSheet(current.path, encoding),
      isValid: reloaded => !reloaded.needsEncoding,
      invalidMessage: '无法用所选编码读取此表格，请选择其他编码。',
    });
    if (!result) return false;
    const { value: reloaded, encoding: currentChoice } = result;
    opts.current.patchSheet(tabId, {
      sheets: reloaded.sheets,
      activeSheet: 0,
      encoding: reloaded.encoding,
      bom: reloaded.bom,
      revision: reloaded.revision,
      editableMode: reloaded.editableMode,
      readonly: reloaded.editableMode === 'saveAsOnly',
      patches: [],
      version: 0,
      savedVersion: 0,
      dirty: false,
    });
    opts.current.onNotice(`已按 ${reloaded.encoding ?? currentChoice} 重新读取 ${current.name}`);
    return true;
  }

  async function openWord(
    path: string,
    column = opts.current.workspaceRef.current.focus,
    restoredId?: string,
  ) {
    const existing = opts.current.tabsRef.current.find((tab): tab is WordTab =>
      isWordTab(tab) && !!path && tab.path.toLowerCase() === path.toLowerCase(),
    );
    if (existing) {
      opts.current.activate(existing.id, true);
      return existing.id;
    }
    const { readNativeWordDocument, openedWordTab } = await import('../word/word');
    const meta = await readNativeWordDocument(path);
    const sameMeta = opts.current.tabsRef.current.find((tab): tab is WordTab =>
      isWordTab(tab) && !!meta.path && tab.path.toLowerCase() === meta.path.toLowerCase(),
    );
    if (sameMeta) {
      opts.current.activate(sameMeta.id, true);
      return sameMeta.id;
    }
    const tab = openedWordTab(meta, restoredId || crypto.randomUUID());
    opts.current.addDocument(tab, column, !!restoredId);
    return tab.id;
  }

  async function openPath(
    path: string,
    expected = '',
    page?: number,
    column = opts.current.workspaceRef.current.focus,
    restoredId?: string,
    initialMode?: TextMode,
  ) {
    const kind = documentKind(path);
    if (!kind) throw Error('请选择支持的文档、表格或图片文件');
    if (isTextKind(kind)) {
      if (expected) throw Error('请选择匹配的 PDF 文件');
      return openText(kind, encoding => openNativeText(path, encoding), column, restoredId, undefined, initialMode);
    }
    if (kind === 'image') {
      if (expected) throw Error('请选择匹配的 PDF 文件');
      return openImage(path, column, restoredId);
    }
    if (kind === 'sheet') {
      if (expected) throw Error('请选择匹配的 PDF 文件');
      const { readNativeSheet } = await import('../sheet/sheet');
      return openSheet(encoding => readNativeSheet(path, encoding), column, restoredId);
    }
    if (kind === 'word') {
      if (expected) throw Error('请选择匹配的 PDF 文件');
      return openWord(path, column, restoredId);
    }
    const meta = await invoke<{ name: string; path: string; fingerprint?: string; docToken?: string }>('resolve_pdf_meta', { path });
    if (meta.docToken && meta.fingerprint) {
      return openNativePdfUrl(meta.docToken, meta.fingerprint, meta.name, meta.path, expected, page, column, restoredId);
    }
    const buffer = await invoke<ArrayBuffer>('read_pdf_bytes', { path: meta.path });
    return openData(new Uint8Array(buffer), meta.name, meta.path, expected, page, column, restoredId);
  }

  async function openPaths(paths: string[], column = opts.current.workspaceRef.current.focus) {
    for (const path of paths) {
      try { await openPath(path, '', undefined, column); }
      catch (error) { opts.current.onError(String(error)); }
    }
  }

  async function openCitationPath(path: string, material: Material, column: Column) {
    const kind = documentKind(path);
    const expected = sourceKind(material);
    if (!kind || expected && expected !== kind) throw Error('所选文件的类型与引用不符。');
    if (kind === 'pdf') {
      if (!material.fingerprint) throw Error('这条引用缺少可核对的 PDF 内容指纹。');
      return openPath(path, material.fingerprint, material.page, column);
    }
    if (!isTextKind(kind)) throw Error('当前文档类型暂不支持引用原文定位。');
    const savedEncoding = material.source?.encoding;
    return openText(kind, async encoding => {
      if (encoding || !savedEncoding) return openNativeText(path, encoding);
      const detected = await openNativeText(path);
      if (detected.bom || detected.encoding === savedEncoding || detected.revision !== material.source?.revision && detected.content !== null) return detected;
      return openNativeText(path, savedEncoding).catch(() => detected);
    }, column, undefined, tab => {
      if (!textQuote(tab, material)) throw Error('这份文档中找不到唯一匹配的原文片段。');
    });
  }

  function fileOpen(files: File[], column = opts.current.workspaceRef.current.focus) {
    return queueOpen(async () => {
      for (const file of files) {
        try {
          const kind = documentKind(file.name);
          if (kind === 'pdf') await openData(new Uint8Array(await file.arrayBuffer()), file.name, '', '', undefined, column);
          else throw Error('请在 Windows 桌面端打开此文档格式。');
        } catch (error) {
          opts.current.onError(String(error));
        }
      }
    });
  }

  async function choose(column = opts.current.workspaceRef.current.focus) {
    if (!opts.current.layoutReadyRef.current || opts.current.exclusiveRef.current) return;
    opts.current.pickerColumnRef.current = column;
    if (!isTauri()) { opts.current.fileInputRef.current?.click(); return; }
    const focus = document.activeElement;
    const cancelled = await runOperation('choosing', async () => {
      const paths = await invoke<string[]>('choose_documents');
      if (!paths.length) return true;
      await openPaths(paths, column);
      return false;
    });
    if (cancelled && focus instanceof HTMLElement) requestAnimationFrame(() => {
      if (focus.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true });
    });
  }

  async function openRecent(recent: Recent) {
    await queueOpen(async () => {
      if (!recent.path || !isTauri()) throw Error('请重新选择同一 PDF，以恢复阅读进度。');
      await openPath(await invoke<string>('reopen_pdf', { path: recent.path }));
    });
  }

  async function relocate(recent: Recent) {
    if (!isTauri()) { opts.current.fileInputRef.current?.click(); return; }
    await runOperation('choosing', async () => {
      const path = await invoke<string | null>('choose_pdf');
      if (path) await openPath(path, recent.fingerprint);
    });
  }

  async function locateNote(note: Note) {
    await queueOpen(async () => {
      const opened = opts.current.tabsRef.current.find((tab): tab is PdfTab => tab.kind === 'pdf' && tab.fingerprint === note.fingerprint);
      if (opened) {
        opts.current.activate(opened.id, true);
        if (opened.state) await opts.current.panes.current.get(opened.id)?.restore(note.page, opened.state.zoom);
        return;
      }
      const recent = repository.snapshot.book.recents.find(item => item.fingerprint === note.fingerprint);
      if (!recent?.path || !isTauri()) throw Error('请先打开这条笔记对应的 PDF。');
      await openPath(await invoke<string>('reopen_pdf', { path: recent.path }), note.fingerprint, note.page);
    });
  }

  async function exportTab(id: string): Promise<boolean> {
    const tab = opts.current.tabsRef.current.find(item => item.id === id);
    const pane = opts.current.panes.current.get(id);
    if (tab?.kind !== 'pdf' || !tab.state || !pane) return false;
    const note = opts.current.pendingNote(id);
    if (note) {
      opts.current.showAnnotations(id);
      if (!note.value.trim()) throw Error('请填写、取消或删除当前注释后再导出。');
      await opts.current.finishNote(id, note.draft.id, note.value);
    }
    setOperation('exporting');
    const { bytes, token } = await pane.export();
    const suggestedName = tab.name.replace(/\.pdf$/i, '') + '-批注.pdf';
    let destination: string | null;
    if (isTauri()) {
      destination = await binaryCommand<string | null>('export_pdf', bytes, { suggestedName });
    } else {
      const picker = (window as any).showSaveFilePicker;
      if (!picker) {
        downloadBlob(new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), suggestedName, 60000);
        opts.current.onNotice('已发起下载，尚无法确认文件落盘。');
        return false;
      }
      let file;
      try {
        file = await picker({ suggestedName, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
      } catch (error) {
        if ((error as DOMException).name === 'AbortError') return false;
        throw error;
      }
      const writable = await file.createWritable();
      try {
        await writable.write(new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }));
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
      destination = file.name;
    }
    if (!destination) {
      opts.current.onNotice('已取消导出，批注仍保留在标签中。');
      return false;
    }
    const state = await pane.markExported(token);
    opts.current.updateTabs(items => items.map(item => item.id === id && item.kind === 'pdf' ? { ...item, state } : item));
    trackPdfDraft(id, state);
    opts.current.onNotice('已导出 ' + displayPath(destination));
    return !state.dirty;
  }

  async function saveTab(id: string, saveAs = false): Promise<boolean> {
    const tab = opts.current.tabsRef.current.find(item => item.id === id);
    if (!tab) return false;
    if (isPdfTab(tab)) return exportTab(id);
    if (isSheetTab(tab)) {
      const effectiveSaveAs = saveAs || tab.editableMode === 'saveAsOnly' || !tab.path;
      if (!effectiveSaveAs && !tab.dirty) return true;
      setOperation('saving');
      if (!isTauri()) {
        throw Error('请在 Windows 桌面端保存表格文件。');
      }
      const { chooseNativeSheetDestination, saveNativeSheet } = await import('../sheet/sheet');
      const destination = effectiveSaveAs
        ? await chooseNativeSheetDestination(tab.name, tab.format)
        : {
          path: tab.path,
          format: (tab.format === 'csv' || tab.format === 'tsv' ? tab.format : 'xlsx') as 'xlsx' | 'csv' | 'tsv',
          revision: tab.revision,
        };
      if (!destination) return false;
      if (opts.current.tabsRef.current.some(item => item.id !== id && item.path && item.path.toLowerCase() === destination.path.toLowerCase())) {
        throw Error('目标文件已在另一个标签中打开，请选择其他文件。');
      }
      if (destination.path.toLowerCase() === tab.path.toLowerCase()) {
        destination.revision = tab.revision;
      }
      const saved = await saveNativeSheet(tab, destination);
      opts.current.patchSheet(id, {
        path: saved.path,
        name: saved.name,
        format: saved.format,
        editableMode: saved.editableMode,
        readonly: saved.editableMode === 'saveAsOnly',
        encoding: saved.encoding,
        bom: saved.bom,
        revision: saved.revision,
        patches: [],
        dirty: false,
        savedVersion: tab.version,
      });
      opts.current.onNotice('已保存 ' + saved.name);
      return true;
    }
    if (!isTextTab(tab) || tab.readonlyPreview) return false;
    opts.current.editors.current.get(id)?.flush();
    const latestTab = opts.current.tabsRef.current.find(item => item.id === id);
    if (!latestTab || !isTextTab(latestTab)) return false;
    if (!saveAs && latestTab.path && !textDirty(latestTab)) return true;
    if (!isTauri()) throw Error('请在 Windows 桌面端保存文本文档。');
    setOperation('saving');
    const destination = saveAs || !latestTab.path ? await chooseTextDestination(latestTab) : { path: latestTab.path, revision: latestTab.revision };
    if (!destination) return false;
    if (latestTab.recoveryCopy?.path.toLowerCase() === destination.path.toLowerCase()) {
      throw Error('原文件已变更、无法读取或在其他标签中编辑。请为恢复副本选择其他路径。');
    }
    if (opts.current.tabsRef.current.some(item => item.id !== id && item.path && item.path.toLowerCase() === destination.path.toLowerCase())) {
      throw Error('目标文件已在另一个标签中打开，请选择其他文件。');
    }
    if (destination.path.toLowerCase() === latestTab.path.toLowerCase()) destination.revision = latestTab.revision;
    const saved = await saveNativeText(latestTab, destination);
    opts.current.editors.current.get(id)?.apply(saved.changes);
    opts.current.patchText(id, { ...saved.tab, recoveryCopy: undefined });
    opts.current.onNotice('已保存 ' + saved.tab.name);
    await forgetTabDraft(latestTab).catch(error => opts.current.onError(`文档已保存，但清理恢复草稿失败：${String(error)}`));
    return true;
  }

  async function mayClose(tab: DocumentTab) {
    if (isTextTab(tab)) opts.current.editors.current.get(tab.id)?.flush();
    const currentTab = opts.current.tabsRef.current.find(item => item.id === tab.id) ?? tab;
    const pane = opts.current.panes.current.get(currentTab.id);
    if (isPdfTab(currentTab) && (!currentTab.state || !pane)) return true;
    return mayLeaveDocument(
      async () => ({
        dirty: isPdfTab(currentTab)
          ? !!opts.current.pendingNote(currentTab.id) || (await pane!.flush()).dirty
          : isTextTab(currentTab)
            ? textDirty(currentTab)
            : isSheetTab(currentTab)
              ? Boolean(currentTab.dirty)
              : false,
      }),
      () => {
        opts.current.activate(currentTab.id, true);
        return new Promise<LeaveChoice>(resolve => {
          leaveAnswer.current = resolve;
          setPrompt({
            id: currentTab.id,
            name: currentTab.name,
            kind: currentTab.kind,
            saveAsOnly: isSheetTab(currentTab) && currentTab.editableMode === 'saveAsOnly',
          });
        });
      },
      () => saveTab(currentTab.id),
    );
  }

  async function closeTab(id: string) {
    if (opts.current.exclusiveRef.current) return;
    if (!opts.current.tabsRef.current.some(tab => tab.id === id)) {
      try { await opts.current.chatStops.current.get(id)?.(true); }
      catch (error) { opts.current.onError(String(error)); return; }
      opts.current.updateExtras(opts.current.extrasRef.current.filter(tab => tab.id !== id));
      setMissing(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== id)));
      opts.current.temporaryChats.current.delete(id);
      opts.current.onCleanupExtraTab(id);
      opts.current.removeFromWorkspace(id);
      return;
    }
    await runOperation('closing', async () => {
      const tab = opts.current.tabsRef.current.find(item => item.id === id);
      if (!tab || !await mayClose(tab)) return;
      await forgetTabDraft(tab);
      await persist(tab).catch(() => {});
      clearTimeout(progressTimers.current.get(id));
      progressTimers.current.delete(id);
      cursorStore.delete(id);
      opts.current.onCleanupPdfTab(id);
      opts.current.updateTabs(items => items.filter(item => item.id !== id));
      opts.current.removeFromWorkspace(id);
    });
  }

  async function closeWindow(installUpdate = false) {
    return runOperation('closing', async () => {
      const initialWorkspace = opts.current.workspaceRef.current;
      for (const tab of [...opts.current.tabsRef.current]) {
        if (!await mayClose(tab)) return;
        await persist(opts.current.tabsRef.current.find(item => item.id === tab.id) || tab).catch(() => {});
      }
      await Promise.all([...opts.current.chatStops.current.values()].map(stop => stop(true)));
      await repository.saveLayout(opts.current.layoutRef.current).catch(() => {});
      if (opts.current.layoutReadyRef.current && !opts.current.preserveLayout.current) {
        await repository.saveWorkspace(opts.current.workspaceSnapshot(initialWorkspace)).catch(() => {});
      }
      await repository.flush();
      await chatHistory.flush();
      const tabs = opts.current.tabsRef.current;
      try {
        for (const tab of tabs) {
          await forgetTabDraft(tab);
        }
        await invoke(installUpdate ? 'update_install' : 'finish_close');
      } catch (error) {
        for (const tab of tabs) {
          if (isTextTab(tab)) trackTextDraft(tab.id);
          else if (isPdfTab(tab) && tab.state) trackPdfDraft(tab.id, tab.state);
        }
        if (installUpdate) return String(error);
        throw error;
      }
    });
  }

  async function relocateWorkspace(resource: Resource) {
    const column = columnOf(opts.current.workspaceRef.current, resource.id);
    if (!column) return;
    await runOperation('choosing', async () => {
      const paths = resource.kind === 'pdf'
        ? [await invoke<string | null>('choose_pdf')]
        : await invoke<string[]>('choose_documents');
      const path = paths.find(value => value && documentKind(value) === resource.kind);
      if (!path) return;
      const id = await openPath(path, resource.fingerprint ?? '', undefined, column, resource.id);
      if (!id) return;
      opts.current.updateExtras(opts.current.extrasRef.current.filter(tab => tab.id !== resource.id));
      setMissing(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== resource.id)));
      if (id !== resource.id) opts.current.removeFromWorkspace(resource.id);
    });
  }

  const handlersRef = useRef({ closeWindow, openPaths, openPath, queueOpen, runOperation, scanRecoverableDrafts });
  useLayoutEffect(() => {
    opts.current = options;
    draftDepsRef.current = {
      tabsRef: options.tabsRef,
      workspaceRef: options.workspaceRef,
      panes: options.panes,
      editors: options.editors,
      addDocument: options.addDocument,
      patchText: options.patchText,
      activate: options.activate,
      runOperation,
      openPath,
      onError: options.onError,
      onNotice: options.onNotice,
    };
    handlersRef.current = { closeWindow, openPaths, openPath, queueOpen, runOperation, scanRecoverableDrafts };
  });

  // 启动恢复、本地数据初始化与 Tauri 原生文件事件订阅
  useEffect(() => {
    let disposed = false;
    const releases: (() => void)[] = [];
    const local = repository.init().then(snapshot => {
      if (!disposed) opts.current.onInitLocal(snapshot);
      return snapshot;
    });
    const restore = local.then(async snapshot => {
      if (disposed) return false;
      const saved = readWorkspace(snapshot.book.workspace);
      const wasOpen = Boolean(snapshot.book.layout.right);
      function recoverLegacyTranslation() {
        const focus = opts.current.workspaceRef.current.focus;
        const column = opts.current.workspaceRef.current.order.right.length ? 'lower' : 'right';
        opts.current.addFeature('translation', column, 'upper');
        opts.current.focusColumn(focus, true);
      }
      if (!saved) {
        opts.current.preserveLayout.current = snapshot.book.workspace !== undefined;
        if (!opts.current.preserveLayout.current && wasOpen) recoverLegacyTranslation();
        if (opts.current.preserveLayout.current) {
          opts.current.onNotice('无法读取上次的工作区布局。已使用默认布局，原记录仍保留。');
        }
        return false;
      }
      const restored = singleTranslation(saved);
      opts.current.updateWorkspace(restored);
      opts.current.updateExtras(restored.resources.filter(resource => resource.kind === 'chat' || resource.kind === 'translation'));
      if (wasOpen && !opts.current.extrasRef.current.some(tab => tab.kind === 'translation')) recoverLegacyTranslation();
      if (isTauri()) {
        await handlersRef.current.runOperation('opening', async () => {
          const { visible, background } = documentsToRestore(restored);
          const firstPdf = visible.find(resource => resource.kind === 'pdf');
          const painted = firstPdf && background.length ? new Promise<void>(resolve => {
            restoreRender.current = { id: firstPdf.id, resolve };
          }) : null;
          const restoreFiles = async (files: typeof visible) => {
            for (const resource of files) {
              if (disposed) return;
              try {
                const path = await invoke<string>('reopen_workspace_document', { path: resource.path });
                if (!await handlersRef.current.openPath(path, '', undefined, columnOf(restored, resource.id), resource.id)) {
                  throw Error('未选择文件编码');
                }
              } catch (error) {
                reportRestoreRender(resource.id);
                opts.current.updateExtras([...opts.current.extrasRef.current, resource]);
                setMissing(previous => ({ ...previous, [resource.id]: String(error) }));
              }
            }
          };
          try {
            await restoreFiles(visible);
            if (painted && !disposed) {
              // Let the visible PDF render before reading background files. Password prompts and render failures can outlast startup.
              let timeout: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([painted, new Promise<void>(resolve => { timeout = setTimeout(resolve, 1500); })]);
              clearTimeout(timeout);
            }
          } finally {
            restoreRender.current = null;
          }
          await restoreFiles(background);
        });
      }
      return true;
    }).finally(() => {
      if (!disposed) {
        bootGate.resolve();
        opts.current.onLayoutReady();
      }
    });

    if (isTauri()) {
      handlersRef.current.scanRecoverableDrafts(() => disposed);
      void (async () => {
        for (const [name, callback] of [
          ['images-dropped', (event: { payload: { paths: string[]; x: number; y: number } }) => {
            const { paths, x, y } = event.payload;
            opts.current.onImagesDropped(paths, x, y);
          }],
          ['pdfs-dropped', (event: { payload: string[] }) => {
            void handlersRef.current.queueOpen(() => handlersRef.current.openPaths(event.payload));
          }],
          ['pdfs-queued', () => {
            void handlersRef.current.queueOpen(async () => {
              const batch = await invoke<{ paths: string[]; errors: string[] }>('startup_pdfs');
              if (batch.errors.length) opts.current.onError(batch.errors.join('\n'));
              await handlersRef.current.openPaths(batch.paths);
            });
          }],
          ['pdf-open-error', (event: { payload: string }) => opts.current.onError(event.payload)],
          ['close-requested', () => { void handlersRef.current.closeWindow(); }],
        ] as const) {
          const release = await listen<any>(name, callback);
          if (disposed) release(); else releases.push(release);
        }
        try {
          const snapshot = await local;
          const restored = await restore;
          const batch = await invoke<{ paths: string[]; errors: string[] }>('startup_pdfs');
          if (disposed) return;
          if (batch.errors.length) opts.current.onError(batch.errors.join('\n'));
          if (batch.paths.length) {
            await handlersRef.current.queueOpen(() => handlersRef.current.openPaths(batch.paths));
          } else if (!restored && opts.current.prefsRef.current.restoreProgress) {
            const recent = snapshot.book.recents.find(item => item.path);
            if (recent) {
              const path = await invoke<string>('reopen_pdf', { path: recent.path });
              await handlersRef.current.queueOpen(() => handlersRef.current.openPaths([path]));
            }
          }
        } catch (error) {
          if (!disposed) opts.current.onError(String(error));
        }
      })().catch(error => {
        if (!disposed) opts.current.onError(String(error));
      });
    }

    return () => {
      disposed = true;
      restoreRender.current?.resolve();
      releases.forEach(release => release());
      progressTimers.current.forEach(clearTimeout);
    };
  }, [bootGate]);

  return {
    operation,
    missing,
    prompt,
    answerLeave,
    encodingFile,
    encodingPrompt,
    encodingError,
    answerEncoding,
    runOperation,
    queueOpen,
    persist,
    scheduleProgress,
    reportRestoreRender,
    openData,
    openText,
    openReadonlyPreview,
    changeReadonlyPreviewEncoding,
    changeSheetEncoding,
    openPath,
    openPaths,
    openCitationPath,
    fileOpen,
    choose,
    openRecent,
    relocate,
    locateNote,
    exportTab,
    saveTab,
    closeTab,
    closeWindow,
    relocateWorkspace,
    recoverableDrafts,
    trackTextDraft,
    recoverTextDraft,
    discardTextDraft,
    trackPdfDraft,
    recoverablePdfs,
    recoverPdfDraft,
    discardPdfDraft,
  };
}
