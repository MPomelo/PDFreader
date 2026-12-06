import { useState, type RefObject } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import type { ReaderAdapter, ReaderState } from './ReaderAdapter';
import { PdfDraftWriter, type PdfDraft } from './pdfDrafts';
import {
  listTextDrafts,
  loadDraftImages,
  removeTextDraft,
  reopenDraftOriginal,
  TextDraftWriter,
  type DraftSummary,
  type TextDraft,
} from '../text/drafts';
import { newTextTab, openedTextTab, openNativeText, textDirty, type TextTab } from '../text/document';
import type { TextEditor } from '../text/TextPane';
import { columnOf, type Column, type Workspace } from '../workspace/layout';
import { isPdfTab, isTextTab } from '../workspace/document-kind';
import type { DocumentTab } from '../workspace/useWorkspaceStore';

type DraftRecoveryDeps = {
  tabsRef: RefObject<DocumentTab[]>;
  workspaceRef: RefObject<Workspace>;
  panes: RefObject<Map<string, ReaderAdapter>>;
  editors: RefObject<Map<string, TextEditor>>;
  addDocument: (tab: DocumentTab, column: Column, restoring?: boolean) => void;
  patchText: (id: string, patch: Partial<TextTab>) => void;
  activate: (id: string, force?: boolean) => void;
  runOperation: <T>(label: string, work: () => Promise<T>) => Promise<T | undefined>;
  openPath: (path: string) => Promise<string>;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
};

/**
 * 集中管理文本草稿与 PDF 批注快照的后台落盘、启动扫描、恢复与清理。
 */
export function useDraftRecovery(depsRef: RefObject<DraftRecoveryDeps>) {
  const [recoverableDrafts, setRecoverableDrafts] = useState<DraftSummary[]>([]);
  const [recoverablePdfs, setRecoverablePdfs] = useState<PdfDraft[]>([]);
  const [draftWriter] = useState(() => new TextDraftWriter(message => depsRef.current.onError(message)));
  const [pdfDraftWriter] = useState(() => new PdfDraftWriter(message => depsRef.current.onError(message)));

  function trackTextDraft(id: string) {
    if (!isTauri()) return;
    const tab = depsRef.current.tabsRef.current.find(item => item.id === id);
    if (isTextTab(tab) && !tab.readonlyPreview) {
      draftWriter.track(tab, columnOf(depsRef.current.workspaceRef.current, id) ?? 'upper');
    }
  }

  function trackPdfDraft(id: string, state: ReaderState) {
    if (!isTauri()) return;
    const tab = depsRef.current.tabsRef.current.find(item => item.id === id);
    const pane = depsRef.current.panes.current.get(id);
    if (tab?.kind === 'pdf' && pane) pdfDraftWriter.track(tab, state, pane);
  }

  async function forgetTabDraft(tab: DocumentTab) {
    if (isPdfTab(tab)) await pdfDraftWriter.forget(tab.id);
    else if (isTextTab(tab) && !tab.readonlyPreview) await draftWriter.forget(tab);
  }

  function scanRecoverableDrafts(isDisposed: () => boolean) {
    if (!isTauri()) return;
    void invoke<{ drafts: PdfDraft[]; unreadable: number }>('pdf_draft_list').then(({ drafts, unreadable }) => {
      if (isDisposed()) return;
      setRecoverablePdfs(drafts);
      if (unreadable) depsRef.current.onError(`有 ${unreadable} 份批注快照无法读取，文件已保留。`);
    }).catch(error => {
      if (!isDisposed()) depsRef.current.onError(`无法读取批注快照：${String(error)}`);
    });
    void listTextDrafts().then(({ drafts, unreadable }) => {
      if (isDisposed()) return;
      setRecoverableDrafts(drafts);
      if (unreadable) depsRef.current.onError(`有 ${unreadable} 份草稿无法读取，原草稿已保留。`);
    }).catch(error => {
      if (!isDisposed()) depsRef.current.onError(`无法读取恢复草稿：${String(error)}`);
    });
  }

  async function recoverTextDraft(draft: TextDraft) {
    return !!await depsRef.current.runOperation('recovering', async () => {
      const { meta, source } = draft;
      const path = meta.path ? await reopenDraftOriginal(meta.id) : null;
      const original = path ? await openNativeText(path, meta.savedEncoding).catch(() => null) : null;
      const staged = await loadDraftImages(draft);
      const existing = path
        ? depsRef.current.tabsRef.current.find((tab): tab is TextTab =>
            isTextTab(tab) && tab.path.toLowerCase() === path.toLowerCase())
        : undefined;
      const editor = existing && depsRef.current.editors.current.get(existing.id);
      const sameOriginal = !meta.copy && original?.revision === meta.revision && original.content !== null && original.encoding &&
        (!existing || (editor && !textDirty(existing) && existing.revision === meta.revision));
      const copy = !!meta.path && !sameOriginal;
      const rootName = meta.copy ? meta.name : meta.name.replace(/(\.[^.]+)$/, '（恢复）$1');
      const tab = sameOriginal ? openedTextTab(meta.kind, original) : newTextTab(meta.kind, copy ? rootName : meta.name);
      const restored: TextTab = {
        ...tab,
        id: sameOriginal && existing ? existing.id : tab.id,
        source,
        staged,
        mode: meta.mode === 'preview' ? 'split' : meta.mode,
        wrap: meta.wrap,
        encoding: meta.encoding,
        bom: meta.bom,
        eol: meta.eol,
      };
      if (copy) {
        restored.recoveryCopy = { path: meta.path, revision: meta.revision!, sourceAvailable: !!path };
        const originalName = meta.path.split(/[\\/]/).at(-1) ?? '';
        restored.assetsDir = original?.assetsDir ?? originalName.replace(/\.[^.]+$/, '') + '.assets';
      }
      if (sameOriginal && existing && editor) {
        await draftWriter.forget(existing);
        draftWriter.remember(restored.id, draft);
        editor.apply([{ from: 0, to: existing.source.length, insert: source }]);
        depsRef.current.patchText(existing.id, restored);
        depsRef.current.activate(existing.id, true);
      } else {
        draftWriter.remember(restored.id, draft);
        depsRef.current.addDocument(restored, meta.column);
      }
      trackTextDraft(restored.id);
      setRecoverableDrafts(items => items.filter(item => item.id !== meta.id));
      depsRef.current.onNotice(copy ? '已打开恢复副本，请另存为。原文件未改动。' : '已恢复草稿，请保存以写入文件。');
      return true;
    });
  }

  async function discardTextDraft(id: string) {
    await removeTextDraft(id);
    setRecoverableDrafts(items => items.filter(item => item.id !== id));
  }

  async function discardPdfDraft(id: string) {
    await invoke('pdf_draft_remove', { id });
    setRecoverablePdfs(items => items.filter(item => item.id !== id));
  }

  async function recoverPdfDraft(id: string) {
    const result = await depsRef.current.runOperation('exporting', async () => {
      try {
        const path = await invoke<string | null>('pdf_draft_export', { id });
        if (!path) return false;
        await depsRef.current.openPath(path);
        await discardPdfDraft(id);
        depsRef.current.onNotice('已导出并打开批注恢复副本。');
        return true;
      } catch (error) {
        return String(error);
      }
    });
    if (typeof result === 'string') throw Error(result);
    return result === true;
  }

  return {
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
  };
}
