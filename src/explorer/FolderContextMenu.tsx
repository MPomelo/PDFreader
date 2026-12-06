import { useEffect, useRef } from 'react';
import { parentRelativePath } from './useFolderExplorer';
import type { CreateEntryKind, FolderEntry } from './ipc';

export type ContextMenuState = {
  x: number;
  y: number;
  entry: FolderEntry;
};

type Props = {
  contextMenu: ContextMenuState;
  expandedSet: ReadonlySet<string>;
  onClose: () => void;
  onFocusTreeItem: (id: string) => void;
  onStartCreate: (kind: CreateEntryKind, parentRelativePath: string) => void;
  onToggleDirectory: (relativePath: string) => void;
  onRefresh: (relativePath: string) => void;
  onOpenPreviewAsPlainText: (entry: FolderEntry) => void;
  onOpenEntry: (entry: FolderEntry) => void;
};

export function FolderContextMenu({
  contextMenu,
  expandedSet,
  onClose,
  onFocusTreeItem,
  onStartCreate,
  onToggleDirectory,
  onRefresh,
  onOpenPreviewAsPlainText,
  onOpenEntry,
}: Props) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus();
  }, [contextMenu]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        const returnId = contextMenu.entry.relativePath;
        onClose();
        requestAnimationFrame(() => onFocusTreeItem(returnId));
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [contextMenu, onClose, onFocusTreeItem]);

  const { entry } = contextMenu;

  return (
    <div
      ref={menuRef}
      className="command-menu folder-context-menu"
      role="menu"
      aria-label={`${entry.name} 操作`}
      style={{ left: contextMenu.x, top: contextMenu.y }}
    >
      {entry.kind === 'directory' ? (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              onStartCreate('file', entry.relativePath);
            }}
          >
            在此新建文件
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              onStartCreate('directory', entry.relativePath);
            }}
          >
            在此新建文件夹
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              onToggleDirectory(entry.relativePath);
            }}
          >
            {expandedSet.has(entry.relativePath) ? '折叠文件夹' : '展开文件夹'}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              onRefresh(entry.relativePath);
            }}
          >
            刷新此目录
          </button>
        </>
      ) : (
        <>
          {entry.capability === 'textPreview' ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                onOpenPreviewAsPlainText(entry);
              }}
            >
              以纯文本打开
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                onOpenEntry(entry);
              }}
            >
              打开
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const parent = parentRelativePath(entry.relativePath);
              onClose();
              onStartCreate('file', parent);
            }}
          >
            在所在目录新建文件
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const parent = parentRelativePath(entry.relativePath);
              onClose();
              onStartCreate('directory', parent);
            }}
          >
            在所在目录新建文件夹
          </button>
        </>
      )}
    </div>
  );
}
