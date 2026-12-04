import { useEffect, useRef, useState, type RefObject } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { repository } from '../local/repository';
import type { ReaderAdapter } from '../reader/ReaderAdapter';
import { documentKind, type TextTab } from '../text/document';
import { isPdfTab, isTextTab } from '../workspace/document-kind';
import type { TextEditor } from '../text/TextPane';
import { columnOf, columns, readWorkspace, type Column, type Workspace } from '../workspace/layout';
import type { DocumentTab } from '../workspace/useWorkspaceStore';
import type { Material, MaterialSource } from './model';
import { openedSource, sourceFor, sourceKind, textQuote } from './source-location';

type Citation = { material: Material; remember: (source: MaterialSource) => void };
type Target = Citation & { id: string };
type MissingSource = Citation & { reason: string };
type Options = {
  tabs: DocumentTab[];
  tabsRef: RefObject<DocumentTab[]>;
  workspaceRef: RefObject<Workspace>;
  exclusiveRef: RefObject<boolean>;
  panes: RefObject<Map<string, ReaderAdapter>>;
  editors: RefObject<Map<string, TextEditor>>;
  /** Changes whenever a text editor registers or unregisters; text panes mount asynchronously. */
  editorRevision: number;
  activate: (id: string) => void;
  moveTab: (id: string, column: Column) => void;
  patchText: (id: string, patch: Partial<TextTab>) => void;
  runOperation: <T>(label: string, action: () => Promise<T>) => Promise<T | undefined>;
  openCitationPath: (path: string, material: Material, column: Column) => Promise<string>;
};

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function savedPaths(conversationId: string, material: Material) {
  const path = material.source?.path;
  const recent = material.fingerprint && repository.snapshot.book.recents.find(item => item.fingerprint === material.fingerprint);
  const workspace = readWorkspace(repository.snapshot.book.workspace);
  const resource = workspace?.resources.find(item => item.id === material.documentId && item.kind === sourceKind(material));
  const candidates: { path: string; reopen: () => Promise<string> }[] = [];
  if (path) candidates.push({ path, reopen: () => invoke('reopen_chat_source', { path, conversationId, materialId: material.id }) });
  if (recent && recent.path) candidates.push({ path: recent.path, reopen: () => invoke('reopen_pdf', { path: recent.path }) });
  if (resource?.path) candidates.push({ path: resource.path, reopen: () => invoke('reopen_workspace_document', { path: resource.path }) });
  return candidates;
}

export function useMaterialLocation(options: Options) {
  const opts = useRef(options);
  opts.current = options;
  const [target, setTarget] = useState<Target | null>(null);
  const latest = useRef<Target | null>(null);
  const dispatched = useRef<Target | null>(null);
  const [missingSource, setMissingSource] = useState<MissingSource | null>(null);

  function sourceColumn() {
    const { focus, order } = opts.current.workspaceRef.current;
    const alternatives = columns.filter(column => column !== focus);
    return alternatives.find(column => !order[column].length) ?? alternatives[0];
  }

  function navigate(citation: Citation, id: string) {
    const workspace = opts.current.workspaceRef.current;
    const column = columnOf(workspace, id);
    if (column === workspace.focus) {
      const other = columns.find(item => item !== column && !workspace.order[item].length);
      if (other) opts.current.moveTab(id, other);
    }
    opts.current.activate(id);
    const next = { ...citation, id };
    latest.current = next;
    setTarget(next);
    setMissingSource(null);
  }

  useEffect(() => {
    if (!target || dispatched.current === target) return;
    const tab = options.tabs.find(tab => tab.id === target.id);
    const fail = (reason: string) => {
      if (latest.current !== target) return;
      latest.current = null;
      setTarget(null);
      setMissingSource({ ...target, reason });
    };
    const finish = (source: MaterialSource) => {
      if (latest.current !== target) return;
      latest.current = null;
      setTarget(null);
      const previous = target.material.source;
      if (source.path && (source.path !== previous?.path || source.revision !== previous?.revision ||
        source.offset !== previous?.offset || source.encoding !== previous?.encoding)) target.remember(source);
    };
    if (!tab) { fail('原文标签已关闭。'); return; }
    if (isPdfTab(tab)) {
      if (tab.error) { fail(tab.error); return; }
      const pane = opts.current.panes.current.get(tab.id);
      if (!pane || !tab.state || tab.bytes) return;
      dispatched.current = target;
      void pane.locateSource(target.material.page ?? 1, target.material.position)
        .then(() => finish(sourceFor(tab))).catch(error => fail(errorMessage(error)));
      return;
    }
    if (!isTextTab(tab)) { fail('当前文档类型暂不支持原文定位。'); return; }
    const editor = opts.current.editors.current.get(tab.id);
    if (!editor) return;
    const range = textQuote(tab, target.material);
    if (!range) { fail('当前文档中找不到唯一匹配的原文片段。'); return; }
    if (tab.mode === 'preview') { opts.current.patchText(tab.id, { mode: 'split' }); return; }
    dispatched.current = target;
    editor.locate(range.from, range.to);
    finish(sourceFor(tab, range.from));
  }, [options.tabs, options.editorRevision, target]);

  async function locateMaterial(conversationId: string, material: Material, remember: Citation['remember']) {
    if (opts.current.exclusiveRef.current) throw Error('请等待当前文档操作完成后重试。');
    latest.current = null;
    setTarget(null);
    const citation = { material, remember };
    const tab = openedSource(opts.current.tabsRef.current, material);
    if (tab) { navigate(citation, tab.id); return; }
    let reason = '原文未打开。';
    if (isTauri()) {
      const column = sourceColumn();
      const result = await opts.current.runOperation('opening', async () => {
        const tried = new Set<string>();
        for (const { path: candidate, reopen } of savedPaths(conversationId, material)) {
          const key = candidate.toLowerCase();
          if (tried.has(key)) continue;
          try {
            const path = await reopen();
            tried.add(key);
            const id = await opts.current.openCitationPath(path, material, column);
            if (id) return id;
          } catch (error) { reason = errorMessage(error); }
        }
        return '';
      });
      if (result === undefined) throw Error('请等待当前文档操作完成后重试。');
      if (result) { navigate(citation, result); return; }
    }
    setMissingSource({ ...citation, reason });
  }

  async function chooseCitationSource() {
    if (!missingSource) return;
    const { material } = missingSource;
    const column = sourceColumn();
    const result = await opts.current.runOperation('opening', async () => {
      try {
        const kind = sourceKind(material);
        const paths = kind === 'pdf' ? [await invoke<string | null>('choose_pdf')] : await invoke<string[]>('choose_documents');
        if (paths.length > 1) return { error: '请选择一份原文文件。' };
        const path = paths[0];
        if (!path) return {};
        if (kind && documentKind(path) !== kind) return { error: '所选文件的类型与引用不符。' };
        return { id: await opts.current.openCitationPath(path, material, column) };
      } catch (error) { return { error: errorMessage(error) }; }
    });
    if (result?.id) navigate(missingSource, result.id);
    if (result?.error) setMissingSource({ ...missingSource, reason: result.error });
  }

  return { locateMaterial, missingSource, chooseCitationSource, closeMissingSource: () => setMissingSource(null) };
}
