import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import {
  ArrowClockwise16Regular, ArrowUp16Regular, ChevronDown16Regular, ChevronRight16Regular, Dismiss16Regular,
  DocumentAdd16Regular, Folder16Regular, FolderAdd16Regular, FolderOpen16Regular,
  Link16Regular, MoreHorizontal16Regular,
} from '@fluentui/react-icons';
import { CommandMenu } from '../ui/CommandMenu';
import { DocumentKindIcon } from '../ui/DocumentKindIcon';
import { FolderContextMenu, type ContextMenuState } from './FolderContextMenu';
import { FolderInlineCreateRow, type CreateDraftState } from './FolderInlineCreateRow';
import { parentRelativePath, type ActiveLocalDocument, type FolderExplorerState } from './useFolderExplorer';
import type { CreateEntryKind, FolderEntry } from './ipc';
import './explorer.css';

type VisibleRow =
  | { kind: 'root'; id: ''; level: 1; parentId: null; expanded: boolean }
  | { kind: 'create'; id: '__create'; dirPath: string; level: number }
  | { kind: 'entry'; id: string; level: number; parentId: string; entry: FolderEntry; expanded: boolean }
  | { kind: 'more'; id: string; dirPath: string; level: number; parentId: string; shown: number; total: number; loading: boolean }
  | { kind: 'status'; id: string; dirPath: string; level: number; text: string; isError?: boolean };

function entryIcon(entry: FolderEntry, expanded: boolean) {
  if (entry.kind === 'directory') return expanded ? <FolderOpen16Regular className="explorer-icon-dir" /> : <Folder16Regular className="explorer-icon-dir" />;
  if (entry.kind === 'link') return <Link16Regular className="explorer-icon-link" />;
  return <DocumentKindIcon kind={entry.documentKind ?? (entry.capability === 'textPreview' ? 'textPreview' : 'other')} />;
}

export function FolderPanel({
  explorer, activeDocument, busy, savedScrollTop, onScrollChange, onOpenCurrentFolder, onCloseFolder, onClosePanel,
}: {
  explorer: FolderExplorerState; activeDocument: ActiveLocalDocument | null; busy: boolean;
  savedScrollTop: number; onScrollChange: (scrollTop: number) => void;
  onOpenCurrentFolder: () => void; onCloseFolder: () => void; onClosePanel: () => void;
}) {
  const {
    session, branches, expanded, selectedPath, focusedPath, activeRelativePath, locateSignal,
    openingNotice, feedback, pendingPreview, openingPreview, hasExpandedSubdirs,
    setSelectedPath: onSelectPath, setFocusedPath: onFocusPath,
    ensureDirectoryExpanded: onEnsureDirectoryExpanded, createEntry: onCreateEntry, collapseAll: onCollapseAll,
  } = explorer;
  const scrollContainer = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const scrolledTo = useRef<typeof locateSignal>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const submittingCreateRef = useRef(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [createDraft, setCreateDraft] = useState<CreateDraftState | null>(null);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const focusTreeItemById = useCallback((id: string) => {
    treeRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(id)}"]`)?.focus();
  }, []);
  const expandedSet = useMemo(() => new Set(expanded), [expanded]);
  const rootBranch = branches[''];

  useEffect(() => { setCreateDraft(null); setContextMenu(null); submittingCreateRef.current = false; }, [session?.sessionId]);

  function startCreate(kind: CreateEntryKind, explicitParent?: string) {
    if (!session || busy) return;
    let parentDir = explicitParent;
    if (parentDir === undefined) {
      if (!selectedPath) parentDir = '';
      else {
        const parent = parentRelativePath(selectedPath);
        const entry = branches[parent]?.entries.find(i => i.relativePath === selectedPath);
        parentDir = entry?.kind === 'directory' ? entry.relativePath : parent;
      }
    }
    setContextMenu(null); explorer.setPendingPreview(null); explorer.setFeedback(null);
    void onEnsureDirectoryExpanded(parentDir);
    setCreateDraft({ kind, parentRelativePath: parentDir, value: '', error: '', submitting: false });
    requestAnimationFrame(() => { createInputRef.current?.focus(); createInputRef.current?.scrollIntoView({ block: 'nearest' }); });
  }

  function cancelCreate() {
    if (submittingCreateRef.current) return;
    const returnId = createDraft?.parentRelativePath ?? '';
    setCreateDraft(null);
    requestAnimationFrame(() => focusTreeItemById(returnId));
  }

  async function submitCreate() {
    if (!createDraft || submittingCreateRef.current) return;
    if (!createDraft.value.trim()) {
      setCreateDraft(prev => prev ? { ...prev, error: '请输入名称。' } : null);
      createInputRef.current?.focus();
      return;
    }
    submittingCreateRef.current = true;
    setCreateDraft(prev => prev ? { ...prev, submitting: true, error: '' } : null);
    try {
      const outcome = await onCreateEntry(createDraft.parentRelativePath, createDraft.value, createDraft.kind);
      if (outcome.ok) setCreateDraft(null);
      else {
        setCreateDraft(prev => prev ? { ...prev, submitting: false, error: outcome.error.message } : null);
        requestAnimationFrame(() => { createInputRef.current?.focus(); createInputRef.current?.select(); });
      }
    } finally { submittingCreateRef.current = false; }
  }

  const rows = useMemo<VisibleRow[]>(() => {
    if (!session) return [];
    const list: VisibleRow[] = [{ kind: 'root', id: '', level: 1, parentId: null, expanded: expandedSet.has('') }];
    if (!expandedSet.has('')) return list;
    const visit = (dirPath: string, level: number) => {
      const hasInlineCreate = createDraft?.parentRelativePath === dirPath;
      if (hasInlineCreate) list.push({ kind: 'create', id: '__create', dirPath, level });
      const branch = branches[dirPath];
      if (!branch || (branch.loading && branch.entries.length === 0)) {
        if (!hasInlineCreate) list.push({ kind: 'status', id: `__loading:${dirPath}`, dirPath, level, text: '正在加载…' });
        return;
      }
      if (branch.error && branch.entries.length === 0) {
        list.push({ kind: 'status', id: `__error:${dirPath}`, dirPath, level, text: branch.error.message, isError: true });
        return;
      }
      if (branch.entries.length === 0) {
        if (!hasInlineCreate) list.push({ kind: 'status', id: `__empty:${dirPath}`, dirPath, level, text: dirPath === '' ? '此文件夹为空' : '空文件夹' });
        return;
      }
      for (const entry of branch.entries) {
        const isOpen = entry.kind === 'directory' && expandedSet.has(entry.relativePath);
        list.push({ kind: 'entry', id: entry.relativePath, level, parentId: dirPath, entry, expanded: isOpen });
        if (isOpen) visit(entry.relativePath, level + 1);
      }
      if (branch.hasMore) {
        list.push({ kind: 'more', id: `__more:${dirPath}`, dirPath, level, parentId: dirPath, shown: branch.entries.length, total: branch.total, loading: branch.loadingMore });
      }
    };
    visit('', 2);
    return list;
  }, [session, branches, expandedSet, createDraft?.parentRelativePath]);

  const navigableRows = useMemo(
    () => rows.filter((row): row is Exclude<VisibleRow, { kind: 'status' | 'create' }> => row.kind !== 'status' && row.kind !== 'create'),
    [rows],
  );

  useEffect(() => { if (scrollContainer.current && savedScrollTop > 0) scrollContainer.current.scrollTop = savedScrollTop; }, [session?.sessionId]);
  useEffect(() => {
    if (!locateSignal || scrolledTo.current === locateSignal) return;
    const target = treeRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(locateSignal.path)}"]`);
    if (!target) return;
    scrolledTo.current = locateSignal;
    target.scrollIntoView({ block: 'nearest' });
  }, [locateSignal, rows]);

  useEffect(() => {
    if (!createDraft) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || composingRef.current) return;
      event.preventDefault(); event.stopImmediatePropagation(); cancelCreate();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [createDraft]);

  useEffect(() => { if (createDraft && !createDraft.submitting) createInputRef.current?.focus(); }, [createDraft?.kind, createDraft?.parentRelativePath]);

  const focusRow = (id: string) => { onFocusPath(id); requestAnimationFrame(() => focusTreeItemById(id)); };
  const openItemContextMenu = (entry: FolderEntry, x: number, y: number) => {
    onSelectPath(entry.relativePath); onFocusPath(entry.relativePath);
    setContextMenu({ x: Math.max(8, Math.min(x, window.innerWidth - 200)), y: Math.max(8, Math.min(y, window.innerHeight - 170)), entry });
  };

  function handleTreeKeyDown(event: KeyboardEvent<HTMLDivElement>, row: Exclude<VisibleRow, { kind: 'status' | 'create' }>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
    const index = navigableRows.findIndex(item => item.id === row.id);
    if (index < 0) return;
    const { key } = event;
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      event.preventDefault();
      const target = key === 'ArrowDown' ? navigableRows[Math.min(index + 1, navigableRows.length - 1)]
        : key === 'ArrowUp' ? navigableRows[Math.max(index - 1, 0)]
        : key === 'Home' ? navigableRows[0] : navigableRows.at(-1);
      if (target) focusRow(target.id);
    } else if (key === 'ArrowRight') {
      event.preventDefault();
      if (row.kind === 'root' || (row.kind === 'entry' && row.entry.kind === 'directory')) {
        if (!row.expanded) void explorer.toggleDirectory(row.id);
        else { const next = navigableRows[index + 1]; if (next && (row.kind === 'root' || next.level > row.level)) focusRow(next.id); }
      }
    } else if (key === 'ArrowLeft') {
      event.preventDefault();
      if (row.kind === 'root') { if (row.expanded) void explorer.toggleDirectory(''); }
      else if (row.kind === 'entry' && row.entry.kind === 'directory' && row.expanded) void explorer.toggleDirectory(row.id);
      else if (row.parentId !== null) focusRow(row.parentId);
    } else if (!event.shiftKey && (key === 'Enter' || key === ' ')) {
      event.preventDefault();
      if (row.kind === 'root') void explorer.toggleDirectory('');
      else if (row.kind === 'more') void explorer.loadMore(row.dirPath);
      else void explorer.openEntry(row.entry);
    } else if (key === 'ContextMenu' || (event.shiftKey && key === 'F10')) {
      if (row.kind !== 'entry') return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openItemContextMenu(row.entry, rect.left + 24, rect.bottom + 2);
    }
  }

  const effectiveFocused = navigableRows.some(row => row.id === focusedPath) ? focusedPath : navigableRows[0]?.id ?? '';

  return <aside className="folder-panel" aria-label="文件夹面板">
    <div className="panel-heading navigation-title folder-panel-title">
      <h2>文件夹</h2>
      <div className="folder-title-actions">
        <CommandMenu label="更多文件夹操作" popupClassName="command-menu folder-more-menu"
          disabled={busy || explorer.rootChanging} trigger={<MoreHorizontal16Regular />}>
          <button type="button" onClick={() => { void explorer.chooseFolder(); }}>{session ? '切换文件夹…' : '打开文件夹…'}</button>
          <button type="button" disabled={!activeDocument} title={activeDocument ? `打开 ${activeDocument.name} 所在目录` : '当前标签没有本地磁盘路径'}
            onClick={onOpenCurrentFolder}>当前文档目录</button>
          {session && <button type="button" disabled={!hasExpandedSubdirs} onClick={onCollapseAll}>全部折叠</button>}
          {session && <button type="button" onClick={onCloseFolder}>关闭文件夹</button>}
        </CommandMenu>
        <button type="button" aria-label="收起文件夹面板" title="收起文件夹面板" onClick={onClosePanel}><Dismiss16Regular /></button>
      </div>
    </div>

    {session && <button type="button" className="folder-up" title={session.hasParent ? '返回上一级文件夹' : '已到根目录'}
      disabled={busy || explorer.rootChanging || !session.hasParent} onClick={() => { void explorer.openParentFolder(); }}>
      <ArrowUp16Regular aria-hidden="true" />上一级
    </button>}

    {openingNotice && <p className="folder-status-banner" role="status">{openingNotice}</p>}

    {pendingPreview && <div className="folder-preview-prompt" role="status">
      <div className="folder-preview-prompt-text"><span>“{pendingPreview.name}”此格式无法直接预览</span></div>
      <div className="folder-preview-prompt-actions">
        <button type="button" className="btn-soft" disabled={busy || openingPreview} onClick={() => { void explorer.openPreviewAsPlainText(pendingPreview); }}>
          {openingPreview ? '正在打开…' : '以纯文本打开'}
        </button>
        <button type="button" aria-label="关闭纯文本提示" disabled={openingPreview} onClick={() => explorer.setPendingPreview(null)}><Dismiss16Regular /></button>
      </div>
    </div>}

    {feedback && <div className={`folder-feedback folder-feedback-${feedback.kind}`} role={feedback.kind === 'error' ? 'alert' : 'status'}>
      <span>{feedback.message}</span>
      <div className="folder-feedback-actions">
        {feedback.canRefresh && session && <button type="button" onClick={() => { void explorer.refresh(selectedPath ? parentRelativePath(selectedPath) : ''); }}>刷新</button>}
        <button type="button" aria-label="关闭提示" onClick={() => explorer.setFeedback(null)}><Dismiss16Regular /></button>
      </div>
    </div>}

    {!session ? <div className="folder-empty">
      <p>{openingNotice ? '' : '打开文件夹后，可在这里浏览和新建文件。'}</p>
      <div className="folder-empty-actions">
        <button type="button" className="btn-soft" disabled={busy} onClick={() => { void explorer.chooseFolder(); }}>打开文件夹…</button>
        {activeDocument && <button type="button" className="btn-secondary" disabled={busy} onClick={onOpenCurrentFolder}>打开当前文件所在文件夹</button>}
      </div>
    </div> : <div className="folder-scroll" ref={scrollContainer} onScroll={e => onScrollChange(e.currentTarget.scrollTop)}>
      {rootBranch?.error && rootBranch.entries.length === 0 ? <div className="folder-root-error" role="alert">
        <p>{rootBranch.error.message}</p>
        <div className="folder-empty-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => { void explorer.refresh(''); }}>重试</button>
          <button type="button" className="btn-soft" disabled={busy} onClick={() => { void explorer.chooseFolder(); }}>打开其他文件夹</button>
        </div>
      </div> : <div ref={treeRef} className="folder-tree" role="tree" aria-label={session.name}>
        {rows.map(row => {
          if (row.kind === 'status') {
            return <div key={row.id} className={'folder-tree-status' + (row.isError ? ' is-error' : '')}
              style={{ paddingInlineStart: `${Math.max(0, row.level - 2) * 12 + 12}px` }} role={row.isError ? 'alert' : 'status'}>
              <span>{row.text}</span>
              {row.isError && <button type="button" onClick={() => { void explorer.refresh(row.dirPath); }}>重试</button>}
            </div>;
          }
          if (row.kind === 'create') {
            return createDraft ? <FolderInlineCreateRow key="__create" draft={createDraft} level={row.level} inputRef={createInputRef}
              composingRef={composingRef} onChangeValue={v => setCreateDraft(prev => prev ? { ...prev, value: v, error: '' } : null)}
              onSubmit={() => { void submitCreate(); }} onCancel={cancelCreate} /> : null;
          }
          if (row.kind === 'root') {
            return <div key="__root" role="treeitem" data-tree-id="" aria-level={1} aria-expanded={row.expanded}
              aria-selected={selectedPath === ''} tabIndex={effectiveFocused === '' ? 0 : -1}
              className={'folder-row folder-root-row' + (selectedPath === '' ? ' is-selected' : '')} title={session.path}
              onClick={() => { onSelectPath(''); onFocusPath(''); void explorer.toggleDirectory(''); }}
              onKeyDown={e => handleTreeKeyDown(e, row)}>
              <span className="folder-chevron" aria-hidden="true">{row.expanded ? <ChevronDown16Regular /> : <ChevronRight16Regular />}</span>
              <span className="folder-root-name">{session.name}</span>
              <span className="folder-row-tools" onClick={e => e.stopPropagation()}>
                <button type="button" aria-label="新建文件" title="新建文件" disabled={busy} onClick={() => startCreate('file')}><DocumentAdd16Regular /></button>
                <button type="button" aria-label="新建文件夹" title="新建文件夹" disabled={busy} onClick={() => startCreate('directory')}><FolderAdd16Regular /></button>
                <button type="button" aria-label="刷新文件夹" title="刷新文件夹" disabled={busy} onClick={() => { void explorer.refresh(); }}><ArrowClockwise16Regular /></button>
              </span>
            </div>;
          }
          if (row.kind === 'more') {
            return <div key={row.id} role="treeitem" data-tree-id={row.id} aria-level={row.level} aria-selected={false}
              tabIndex={effectiveFocused === row.id ? 0 : -1} className="folder-row folder-more-row"
              style={{ paddingInlineStart: `${Math.max(0, row.level - 2) * 12 + 12}px` }}
              onClick={() => { if (!row.loading) void explorer.loadMore(row.dirPath); }} onKeyDown={e => handleTreeKeyDown(e, row)}>
              <span>{row.loading ? '正在加载更多…' : `加载更多（已显示 ${row.shown} / ${row.total}）`}</span>
            </div>;
          }
          const { entry } = row;
          const isDir = entry.kind === 'directory';
          const isActiveDoc = activeRelativePath !== null && activeRelativePath.toLowerCase() === entry.relativePath.toLowerCase();
          const isSelected = selectedPath === entry.relativePath;
          const fullTitle = `${session.path}\\${entry.relativePath.replace(/\//g, '\\')}`;
          return <div key={entry.relativePath} role="treeitem" data-tree-id={entry.relativePath}
            data-entry-kind={entry.kind} data-capability={entry.capability}
            aria-level={row.level} aria-expanded={isDir ? row.expanded : undefined}
            aria-selected={isSelected} aria-current={isActiveDoc ? 'true' : undefined}
            tabIndex={effectiveFocused === entry.relativePath ? 0 : -1}
            className={'folder-row' + (isSelected ? ' is-selected' : '') + (isActiveDoc ? ' is-active-doc' : '') + (entry.kind === 'link' ? ' is-link' : '')}
            style={{ paddingInlineStart: `${Math.max(0, row.level - 2) * 12 + (isDir ? 6 : 10)}px` }}
            title={entry.kind === 'link' ? `${fullTitle}（符号链接或目录联接，无法在目录树中打开）` : fullTitle}
            onClick={() => { void explorer.openEntry(entry); }}
            onContextMenu={(e: MouseEvent<HTMLDivElement>) => { e.preventDefault(); openItemContextMenu(entry, e.clientX, e.clientY); }}
            onKeyDown={e => handleTreeKeyDown(e, row)}>
            {isDir && <span className="folder-chevron" aria-hidden="true">{row.expanded ? <ChevronDown16Regular /> : <ChevronRight16Regular />}</span>}
            <span className="folder-entry-icon" aria-hidden="true">{entryIcon(entry, row.expanded)}</span>
            <span className="folder-entry-name">{entry.name}</span>
            {entry.kind === 'link' && <span className="folder-entry-badge">链接</span>}
          </div>;
        })}
      </div>}
    </div>}

    {contextMenu && (
      <FolderContextMenu
        contextMenu={contextMenu} expandedSet={expandedSet} onClose={closeContextMenu} onFocusTreeItem={focusTreeItemById}
        onStartCreate={(kind, dir) => startCreate(kind, dir)}
        onToggleDirectory={p => { void explorer.toggleDirectory(p); }}
        onRefresh={p => { void explorer.refresh(p); }}
        onOpenPreviewAsPlainText={e => { void explorer.openPreviewAsPlainText(e); }}
        onOpenEntry={e => { void explorer.openEntry(e); }}
      />
    )}
  </aside>;
}
