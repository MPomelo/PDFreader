import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import {
  ArrowClockwise16Regular,
  ChevronDown16Regular,
  ChevronRight16Regular,
  Dismiss16Regular,
  DocumentAdd16Regular,
  Folder16Regular,
  FolderAdd16Regular,
  FolderOpen16Regular,
  Link16Regular,
  MoreHorizontal16Regular,
} from '@fluentui/react-icons';
import { CommandMenu } from '../ui/CommandMenu';
import { DocumentKindIcon } from '../ui/DocumentKindIcon';
import {
  parentRelativePath,
  type ActiveLocalDocument,
  type BranchState,
  type CreateEntryOutcome,
  type TreeFeedback,
} from './useFolderExplorer';
import type { CreateEntryKind, FolderEntry, WorkspaceFolderSession } from './ipc';
import './explorer.css';

type VisibleRow =
  | { kind: 'root'; id: ''; level: 1; parentId: null; expanded: boolean }
  | { kind: 'create'; id: '__create'; dirPath: string; level: number }
  | { kind: 'entry'; id: string; level: number; parentId: string; entry: FolderEntry; expanded: boolean }
  | { kind: 'more'; id: string; dirPath: string; level: number; parentId: string; shown: number; total: number; loading: boolean }
  | { kind: 'status'; id: string; dirPath: string; level: number; text: string; isError?: boolean };

type ContextMenuState = {
  x: number;
  y: number;
  entry: FolderEntry;
};

type CreateDraftState = {
  kind: CreateEntryKind;
  parentRelativePath: string;
  value: string;
  error: string;
  submitting: boolean;
};

function previewAppendedTxt(raw: string): string | null {
  if (!raw || !raw.trim()) return null;
  if (/[\\/:*?"<>|]/.test(raw) || raw.endsWith('.') || raw.endsWith(' ')) return null;
  const lastDot = raw.lastIndexOf('.');
  if (lastDot <= 0) return `${raw}.txt`;
  return null;
}

function entryIcon(entry: FolderEntry, expanded: boolean) {
  if (entry.kind === 'directory') {
    return expanded ? <FolderOpen16Regular className="explorer-icon-dir" /> : <Folder16Regular className="explorer-icon-dir" />;
  }
  if (entry.kind === 'link') {
    return <Link16Regular className="explorer-icon-link" />;
  }
  if (entry.documentKind === 'pdf') return <DocumentKindIcon kind="pdf" />;
  if (entry.documentKind === 'markdown') return <DocumentKindIcon kind="markdown" />;
  if (entry.documentKind === 'txt') return <DocumentKindIcon kind="txt" />;
  if (entry.capability === 'textPreview') return <DocumentKindIcon kind="textPreview" />;
  return <DocumentKindIcon kind="other" />;
}

export function FolderPanel({
  session,
  branches,
  expanded,
  selectedPath,
  focusedPath,
  activeRelativePath,
  locateSignal,
  openingNotice,
  feedback,
  pendingPreview,
  openingPreview,
  hasExpandedSubdirs,
  activeDocument,
  busy,
  savedScrollTop,
  onScrollChange,
  onSelectPath,
  onFocusPath,
  onChooseFolder,
  onOpenCurrentFolder,
  onCloseFolder,
  onToggleDirectory,
  onEnsureDirectoryExpanded,
  onOpenEntry,
  onOpenPreviewAsPlainText,
  onDismissPendingPreview,
  onCreateEntry,
  onLoadMore,
  onRefresh,
  onCollapseAll,
  onDismissFeedback,
  onClosePanel,
}: {
  session: WorkspaceFolderSession | null;
  branches: Record<string, BranchState>;
  expanded: string[];
  selectedPath: string;
  focusedPath: string;
  activeRelativePath: string | null;
  locateSignal: { path: string; seq: number } | null;
  openingNotice: string;
  feedback: TreeFeedback | null;
  pendingPreview: FolderEntry | null;
  openingPreview: boolean;
  hasExpandedSubdirs: boolean;
  activeDocument: ActiveLocalDocument | null;
  busy: boolean;
  savedScrollTop: number;
  onScrollChange: (scrollTop: number) => void;
  onSelectPath: (path: string) => void;
  onFocusPath: (path: string) => void;
  onChooseFolder: () => void;
  onOpenCurrentFolder: () => void;
  onCloseFolder: () => void;
  onToggleDirectory: (relativePath: string) => void;
  onEnsureDirectoryExpanded: (relativePath: string) => Promise<void>;
  onOpenEntry: (entry: FolderEntry) => void;
  onOpenPreviewAsPlainText: (entry: FolderEntry) => void;
  onDismissPendingPreview: () => void;
  onCreateEntry: (parentRelativePath: string, name: string, kind: CreateEntryKind) => Promise<CreateEntryOutcome>;
  onLoadMore: (relativePath: string) => void;
  onRefresh: (relativePath?: string) => void;
  onCollapseAll: () => void;
  onDismissFeedback: () => void;
  onClosePanel: () => void;
}) {
  const scrollContainer = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const submittingCreateRef = useRef(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [createDraft, setCreateDraft] = useState<CreateDraftState | null>(null);

  const expandedSet = useMemo(() => new Set(expanded), [expanded]);
  const rootBranch = branches[''];

  // 切换或关闭目录时取消进行中的行内新建与右键菜单
  useEffect(() => {
    setCreateDraft(null);
    setContextMenu(null);
    submittingCreateRef.current = false;
  }, [session?.sessionId]);

  function resolveCreateTargetDir(): string {
    if (!selectedPath) return '';
    const parent = parentRelativePath(selectedPath);
    const entry = branches[parent]?.entries.find(item => item.relativePath === selectedPath);
    if (entry?.kind === 'directory') return entry.relativePath;
    return parent;
  }

  function startCreate(kind: CreateEntryKind, explicitParent?: string) {
    if (!session || busy) return;
    const parentDir = explicitParent !== undefined ? explicitParent : resolveCreateTargetDir();
    setContextMenu(null);
    onDismissPendingPreview();
    onDismissFeedback();
    void onEnsureDirectoryExpanded(parentDir);
    setCreateDraft({ kind, parentRelativePath: parentDir, value: '', error: '', submitting: false });
    requestAnimationFrame(() => {
      createInputRef.current?.focus();
      createInputRef.current?.scrollIntoView({ block: 'nearest' });
    });
  }

  function cancelCreate() {
    if (submittingCreateRef.current) return;
    const returnId = createDraft?.parentRelativePath ?? '';
    setCreateDraft(null);
    requestAnimationFrame(() => {
      treeRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(returnId)}"]`)?.focus();
    });
  }

  async function submitCreate() {
    if (!createDraft || submittingCreateRef.current) return;
    const rawName = createDraft.value;
    if (!rawName.trim()) {
      setCreateDraft(prev => prev ? { ...prev, error: '请输入名称。' } : null);
      createInputRef.current?.focus();
      return;
    }
    submittingCreateRef.current = true;
    setCreateDraft(prev => prev ? { ...prev, submitting: true, error: '' } : null);
    try {
      const outcome = await onCreateEntry(createDraft.parentRelativePath, rawName, createDraft.kind);
      if (outcome.ok) {
        setCreateDraft(null);
      } else {
        setCreateDraft(prev => prev ? { ...prev, submitting: false, error: outcome.error.message } : null);
        requestAnimationFrame(() => {
          createInputRef.current?.focus();
          createInputRef.current?.select();
        });
      }
    } finally {
      submittingCreateRef.current = false;
    }
  }

  // 构建扁平化的可见树行，供渲染与 WAI-ARIA 键盘导航共用
  const rows = useMemo<VisibleRow[]>(() => {
    if (!session) return [];
    const list: VisibleRow[] = [
      { kind: 'root', id: '', level: 1, parentId: null, expanded: expandedSet.has('') },
    ];
    if (!expandedSet.has('')) return list;

    const visit = (dirPath: string, level: number) => {
      const hasInlineCreate = createDraft?.parentRelativePath === dirPath;
      if (hasInlineCreate) {
        list.push({ kind: 'create', id: '__create', dirPath, level });
      }
      const branch = branches[dirPath];
      if (!branch || (branch.loading && branch.entries.length === 0)) {
        if (!hasInlineCreate) {
          list.push({ kind: 'status', id: `__loading:${dirPath}`, dirPath, level, text: '正在加载…' });
        }
        return;
      }
      if (branch.error && branch.entries.length === 0) {
        list.push({ kind: 'status', id: `__error:${dirPath}`, dirPath, level, text: branch.error.message, isError: true });
        return;
      }
      if (branch.entries.length === 0) {
        if (!hasInlineCreate) {
          list.push({
            kind: 'status',
            id: `__empty:${dirPath}`,
            dirPath,
            level,
            text: dirPath === '' ? '此文件夹为空' : '空文件夹',
          });
        }
        return;
      }
      for (const entry of branch.entries) {
        const isDir = entry.kind === 'directory';
        const isOpen = isDir && expandedSet.has(entry.relativePath);
        list.push({ kind: 'entry', id: entry.relativePath, level, parentId: dirPath, entry, expanded: isOpen });
        if (isOpen) visit(entry.relativePath, level + 1);
      }
      if (branch.hasMore) {
        list.push({
          kind: 'more',
          id: `__more:${dirPath}`,
          dirPath,
          level,
          parentId: dirPath,
          shown: branch.entries.length,
          total: branch.total,
          loading: branch.loadingMore,
        });
      }
    };

    visit('', 2);
    return list;
  }, [session, branches, expandedSet, createDraft?.parentRelativePath]);

  const navigableRows = useMemo(
    () => rows.filter((row): row is Exclude<VisibleRow, { kind: 'status' | 'create' }> => row.kind !== 'status' && row.kind !== 'create'),
    [rows],
  );

  // 恢复上次滚动位置
  useEffect(() => {
    if (scrollContainer.current && savedScrollTop > 0) {
      scrollContainer.current.scrollTop = savedScrollTop;
    }
  }, [session?.sessionId]);

  // 定位目标条目并滚动到可见区
  useEffect(() => {
    if (!locateSignal || !treeRef.current) return;
    const selector = `[data-tree-id="${CSS.escape(locateSignal.path)}"]`;
    const element = treeRef.current.querySelector<HTMLElement>(selector);
    element?.scrollIntoView({ block: 'nearest' });
  }, [locateSignal, rows]);

  // 关闭右键菜单的外部点击与 Escape 处理
  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setContextMenu(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        const returnId = contextMenu.entry.relativePath;
        setContextMenu(null);
        requestAnimationFrame(() => {
          treeRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(returnId)}"]`)?.focus();
        });
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (contextMenu) {
      menuRef.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus();
    }
  }, [contextMenu]);

  // 行内新建输入时的 Escape 优先取消行内输入，避免误关闭覆盖式抽屉
  useEffect(() => {
    if (!createDraft) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.isComposing || event.keyCode === 229 || composingRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelCreate();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [createDraft]);

  useEffect(() => {
    if (createDraft && !createDraft.submitting) {
      createInputRef.current?.focus();
    }
  }, [createDraft?.kind, createDraft?.parentRelativePath]);

  function focusRow(id: string) {
    onFocusPath(id);
    requestAnimationFrame(() => {
      treeRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(id)}"]`)?.focus();
    });
  }

  function openItemContextMenu(entry: FolderEntry, x: number, y: number) {
    const clampedX = Math.max(8, Math.min(x, window.innerWidth - 200));
    const clampedY = Math.max(8, Math.min(y, window.innerHeight - 170));
    onSelectPath(entry.relativePath);
    onFocusPath(entry.relativePath);
    setContextMenu({ x: clampedX, y: clampedY, entry });
  }

  function handleTreeKeyDown(event: KeyboardEvent<HTMLDivElement>, row: Exclude<VisibleRow, { kind: 'status' | 'create' }>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const index = navigableRows.findIndex(item => item.id === row.id);
    if (index < 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = navigableRows[Math.min(index + 1, navigableRows.length - 1)];
      if (next) focusRow(next.id);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = navigableRows[Math.max(index - 1, 0)];
      if (prev) focusRow(prev.id);
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (navigableRows[0]) focusRow(navigableRows[0].id);
    } else if (event.key === 'End') {
      event.preventDefault();
      const last = navigableRows.at(-1);
      if (last) focusRow(last.id);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (row.kind === 'root') {
        if (!row.expanded) onToggleDirectory('');
        else if (navigableRows[index + 1]) focusRow(navigableRows[index + 1].id);
      } else if (row.kind === 'entry' && row.entry.kind === 'directory') {
        if (!row.expanded) onToggleDirectory(row.id);
        else {
          const next = navigableRows[index + 1];
          if (next && next.level > row.level) focusRow(next.id);
        }
      }
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (row.kind === 'root') {
        if (row.expanded) onToggleDirectory('');
      } else if (row.kind === 'entry' && row.entry.kind === 'directory' && row.expanded) {
        onToggleDirectory(row.id);
      } else if (row.parentId !== null) {
        focusRow(row.parentId);
      }
    } else if (!event.shiftKey && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      if (row.kind === 'root') onToggleDirectory('');
      else if (row.kind === 'more') onLoadMore(row.dirPath);
      else onOpenEntry(row.entry);
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      if (row.kind !== 'entry') return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openItemContextMenu(row.entry, rect.left + 24, rect.bottom + 2);
    }
  }

  function handleContextMenu(event: MouseEvent<HTMLDivElement>, entry: FolderEntry) {
    event.preventDefault();
    openItemContextMenu(entry, event.clientX, event.clientY);
  }

  const effectiveFocused = navigableRows.some(row => row.id === focusedPath)
    ? focusedPath
    : navigableRows[0]?.id ?? '';

  return <aside className="folder-panel" aria-label="文件夹面板">
    <div className="panel-heading navigation-title folder-panel-title">
      <h2>文件夹</h2>
      <div className="folder-title-actions">
        <CommandMenu label="更多文件夹操作" disabled={busy} trigger={<MoreHorizontal16Regular />}>
          <button type="button" onClick={onChooseFolder}>{session ? '切换文件夹…' : '打开文件夹…'}</button>
          <button type="button" disabled={!activeDocument} title={activeDocument ? `定位 ${activeDocument.name} 所在目录` : '当前标签没有本地磁盘路径'}
            onClick={onOpenCurrentFolder}>打开当前文件所在文件夹</button>
          {session && <button type="button" disabled={!hasExpandedSubdirs} onClick={onCollapseAll}>全部折叠</button>}
          {session && <button type="button" onClick={onCloseFolder}>关闭文件夹</button>}
        </CommandMenu>
        <button type="button" aria-label="收起文件夹面板" title="收起文件夹面板" onClick={onClosePanel}>
          <Dismiss16Regular />
        </button>
      </div>
    </div>

    {openingNotice && <p className="folder-status-banner" role="status">{openingNotice}</p>}

    {pendingPreview && <div className="folder-preview-prompt" role="status">
      <div className="folder-preview-prompt-text">
        <span>“{pendingPreview.name}”此格式无法直接预览</span>
      </div>
      <div className="folder-preview-prompt-actions">
        <button type="button" className="btn-soft" disabled={busy || openingPreview}
          onClick={() => onOpenPreviewAsPlainText(pendingPreview)}>
          {openingPreview ? '正在打开…' : '以纯文本打开'}
        </button>
        <button type="button" aria-label="关闭纯文本提示" disabled={openingPreview}
          onClick={onDismissPendingPreview}><Dismiss16Regular /></button>
      </div>
    </div>}

    {feedback && <div className={`folder-feedback folder-feedback-${feedback.kind}`} role={feedback.kind === 'error' ? 'alert' : 'status'}>
      <span>{feedback.message}</span>
      <div className="folder-feedback-actions">
        {feedback.canRefresh && session && <button type="button" onClick={() => onRefresh(selectedPath ? parentRelativePath(selectedPath) : '')}>刷新</button>}
        <button type="button" aria-label="关闭提示" onClick={onDismissFeedback}><Dismiss16Regular /></button>
      </div>
    </div>}

    {!session ? <div className="folder-empty">
      <p>{openingNotice ? '' : '打开文件夹后，可在这里浏览和新建文件。'}</p>
      <div className="folder-empty-actions">
        <button type="button" className="btn-soft" disabled={busy} onClick={onChooseFolder}>打开文件夹…</button>
        {activeDocument && <button type="button" className="btn-secondary" disabled={busy} onClick={onOpenCurrentFolder}>
          打开当前文件所在文件夹
        </button>}
      </div>
    </div> : <div className="folder-scroll" ref={scrollContainer} onScroll={event => onScrollChange(event.currentTarget.scrollTop)}>
      {rootBranch?.error && rootBranch.entries.length === 0 ? <div className="folder-root-error" role="alert">
        <p>{rootBranch.error.message}</p>
        <div className="folder-empty-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => onRefresh('')}>重试</button>
          <button type="button" className="btn-soft" disabled={busy} onClick={onChooseFolder}>打开其他文件夹</button>
        </div>
      </div> : <div ref={treeRef} className="folder-tree" role="tree" aria-label={session.name}>
        {rows.map(row => {
          if (row.kind === 'status') {
            return <div key={row.id} className={'folder-tree-status' + (row.isError ? ' is-error' : '')}
              style={{ paddingInlineStart: `${Math.max(0, row.level - 2) * 12 + 12}px` }} role={row.isError ? 'alert' : 'status'}>
              <span>{row.text}</span>
              {row.isError && <button type="button" onClick={() => onRefresh(row.dirPath)}>重试</button>}
            </div>;
          }

          if (row.kind === 'create') {
            if (!createDraft) return null;
            const locationLabel = createDraft.parentRelativePath ? `${createDraft.parentRelativePath}/` : '根目录';
            const appended = createDraft.kind === 'file' ? previewAppendedTxt(createDraft.value) : null;
            return <div key="__create" className="folder-create-card"
              style={{ marginInlineStart: `${Math.max(0, row.level - 2) * 10}px` }}
              onClick={event => event.stopPropagation()}>
              <div className="folder-create-header">
                <span className="folder-create-icon" aria-hidden="true">
                  {createDraft.kind === 'directory' ? <FolderAdd16Regular /> : <DocumentAdd16Regular />}
                </span>
                <span className="folder-create-location" title={locationLabel}>
                  {createDraft.kind === 'directory' ? '新建文件夹' : '新建文件'} · 位置：{locationLabel}
                </span>
              </div>
              <div className="folder-create-input-row">
                <input
                  ref={createInputRef}
                  type="text"
                  className="folder-create-input"
                  aria-label={createDraft.kind === 'directory' ? '新建文件夹名称' : '新建文件名称'}
                  placeholder={createDraft.kind === 'directory' ? '输入文件夹名称' : '输入文件名（默认 .txt，支持 .md）'}
                  value={createDraft.value}
                  disabled={createDraft.submitting}
                  onCompositionStart={() => { composingRef.current = true; }}
                  onCompositionEnd={() => { composingRef.current = false; }}
                  onChange={event => {
                    const value = event.target.value;
                    setCreateDraft(prev => prev ? { ...prev, value, error: '' } : null);
                  }}
                  onKeyDown={event => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229 || composingRef.current) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void submitCreate();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelCreate();
                    }
                  }}
                />
              </div>
              {appended && <div className="folder-create-preview">将创建为：{appended}</div>}
              {createDraft.error && <div className="folder-create-error" role="alert">{createDraft.error}</div>}
              <div className="folder-create-actions">
                <button type="button" className="btn-soft" disabled={createDraft.submitting} onClick={() => { void submitCreate(); }}>
                  {createDraft.submitting ? '正在创建…' : '创建'}
                </button>
                <button type="button" className="btn-secondary" disabled={createDraft.submitting} onClick={cancelCreate}>
                  取消
                </button>
              </div>
            </div>;
          }

          if (row.kind === 'root') {
            return <div key="__root" role="treeitem" data-tree-id="" aria-level={1} aria-expanded={row.expanded}
              aria-selected={selectedPath === ''} tabIndex={effectiveFocused === '' ? 0 : -1}
              className={'folder-row folder-root-row' + (selectedPath === '' ? ' is-selected' : '')}
              title={session.path}
              onClick={() => { onSelectPath(''); onFocusPath(''); onToggleDirectory(''); }}
              onKeyDown={event => handleTreeKeyDown(event, row)}>
              <span className="folder-chevron" aria-hidden="true">
                {row.expanded ? <ChevronDown16Regular /> : <ChevronRight16Regular />}
              </span>
              <span className="folder-root-name">{session.name}</span>
              <span className="folder-row-tools" onClick={event => event.stopPropagation()}>
                <button type="button" aria-label="新建文件" title="新建文件" disabled={busy}
                  onClick={() => startCreate('file')}><DocumentAdd16Regular /></button>
                <button type="button" aria-label="新建文件夹" title="新建文件夹" disabled={busy}
                  onClick={() => startCreate('directory')}><FolderAdd16Regular /></button>
                <button type="button" aria-label="刷新文件夹" title="刷新文件夹" disabled={busy}
                  onClick={() => onRefresh()}><ArrowClockwise16Regular /></button>
              </span>
            </div>;
          }

          if (row.kind === 'more') {
            return <div key={row.id} role="treeitem" data-tree-id={row.id} aria-level={row.level} aria-selected={false}
              tabIndex={effectiveFocused === row.id ? 0 : -1}
              className="folder-row folder-more-row"
              style={{ paddingInlineStart: `${Math.max(0, row.level - 2) * 12 + 12}px` }}
              onClick={() => { if (!row.loading) onLoadMore(row.dirPath); }}
              onKeyDown={event => handleTreeKeyDown(event, row)}>
              <span>{row.loading ? '正在加载更多…' : `加载更多（已显示 ${row.shown} / ${row.total}）`}</span>
            </div>;
          }

          const { entry } = row;
          const isDir = entry.kind === 'directory';
          const isActiveDoc = activeRelativePath !== null && activeRelativePath.toLowerCase() === entry.relativePath.toLowerCase();
          const isSelected = selectedPath === entry.relativePath;
          const fullTitle = `${session.path}\\${entry.relativePath.replace(/\//g, '\\')}`;
          const rowIndent = Math.max(0, row.level - 2) * 12 + (isDir ? 6 : 10);
          return <div key={entry.relativePath} role="treeitem" data-tree-id={entry.relativePath}
            data-entry-kind={entry.kind} data-capability={entry.capability}
            aria-level={row.level} aria-expanded={isDir ? row.expanded : undefined}
            aria-selected={isSelected} aria-current={isActiveDoc ? 'true' : undefined}
            tabIndex={effectiveFocused === entry.relativePath ? 0 : -1}
            className={'folder-row' + (isSelected ? ' is-selected' : '') + (isActiveDoc ? ' is-active-doc' : '') + (entry.kind === 'link' ? ' is-link' : '')}
            style={{ paddingInlineStart: `${rowIndent}px` }}
            title={entry.kind === 'link' ? `${fullTitle}（符号链接或目录联接，无法在目录树中打开）` : fullTitle}
            onClick={() => onOpenEntry(entry)}
            onContextMenu={event => handleContextMenu(event, entry)}
            onKeyDown={event => handleTreeKeyDown(event, row)}>
            {isDir && <span className="folder-chevron" aria-hidden="true">
              {row.expanded ? <ChevronDown16Regular /> : <ChevronRight16Regular />}
            </span>}
            <span className="folder-entry-icon" aria-hidden="true">{entryIcon(entry, row.expanded)}</span>
            <span className="folder-entry-name">{entry.name}</span>
            {entry.kind === 'link' && <span className="folder-entry-badge">链接</span>}
          </div>;
        })}
      </div>}
    </div>}

    {contextMenu && <div ref={menuRef} className="command-menu folder-context-menu" role="menu" aria-label={`${contextMenu.entry.name} 操作`}
      style={{ left: contextMenu.x, top: contextMenu.y }}>
      {contextMenu.entry.kind === 'directory' ? <>
        <button type="button" role="menuitem" onClick={() => { const entry = contextMenu.entry; setContextMenu(null); startCreate('file', entry.relativePath); }}>
          在此新建文件
        </button>
        <button type="button" role="menuitem" onClick={() => { const entry = contextMenu.entry; setContextMenu(null); startCreate('directory', entry.relativePath); }}>
          在此新建文件夹
        </button>
        <button type="button" role="menuitem" onClick={() => { const entry = contextMenu.entry; setContextMenu(null); onToggleDirectory(entry.relativePath); }}>
          {expandedSet.has(contextMenu.entry.relativePath) ? '折叠文件夹' : '展开文件夹'}
        </button>
        <button type="button" role="menuitem" onClick={() => { const entry = contextMenu.entry; setContextMenu(null); onRefresh(entry.relativePath); }}>
          刷新此目录
        </button>
      </> : <>
        {contextMenu.entry.capability === 'textPreview' ? <button type="button" role="menuitem" onClick={() => { const entry = contextMenu.entry; setContextMenu(null); onOpenPreviewAsPlainText(entry); }}>
          以纯文本打开
        </button> : <button type="button" role="menuitem" onClick={() => { const entry = contextMenu.entry; setContextMenu(null); onOpenEntry(entry); }}>
          打开
        </button>}
        <button type="button" role="menuitem" onClick={() => { const parent = parentRelativePath(contextMenu.entry.relativePath); setContextMenu(null); startCreate('file', parent); }}>
          在所在目录新建文件
        </button>
        <button type="button" role="menuitem" onClick={() => { const parent = parentRelativePath(contextMenu.entry.relativePath); setContextMenu(null); startCreate('directory', parent); }}>
          在所在目录新建文件夹
        </button>
      </>}
    </div>}
  </aside>;
}
