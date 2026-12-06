import { useRef, type RefObject } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import type { TextTab } from '../text/document';
import type { TextEditor } from '../text/TextPane';
import { imageName, markdownUrl, readDroppedImage, storeImage } from '../text/attachments';
import { columns, type Column } from './layout';
import type { DocumentTab } from './useWorkspaceStore';

type MarkdownImagesOptions = {
  tabsRef: RefObject<DocumentTab[]>;
  activeRef: RefObject<string>;
  editors: RefObject<Map<string, TextEditor>>;
  modalRef: RefObject<boolean>;
  patchText: (id: string, patch: Partial<TextTab>) => void;
  runOperation: <T>(label: string, work: () => Promise<T>) => Promise<T | undefined>;
  queueOpen: (work: () => Promise<void>) => Promise<void>;
  openPaths: (paths: string[], column?: Column) => Promise<void>;
  targetDocumentColumn: () => Column;
};

/**
 * 处理 Markdown 编辑器的本地图片粘贴、选取与拖放插入。
 */
export function useMarkdownImages(options: MarkdownImagesOptions) {
  const imageInput = useRef<HTMLInputElement>(null);
  const imageTarget = useRef('');

  async function insertImageBatch(id: string, makeFiles: () => Promise<File[]>, position?: number) {
    const tab = options.tabsRef.current.find(item => item.id === id);
    const editor = options.editors.current.get(id);
    if (tab?.kind !== 'markdown' || !editor || !isTauri()) return;
    const untrack = position === undefined ? undefined : editor.track(position);
    try {
      await options.runOperation('attaching', async () => {
        const files = await makeFiles();
        if (tab.mode === 'preview') options.patchText(id, { mode: 'split' });
        let nextPosition = untrack?.();
        for (const file of files) {
          const name = imageName(file);
          if (!file.size || file.size > 16 * 1024 * 1024) throw Error('图片为空或超过 16 MiB。');
          let path: string;
          if (tab.path) {
            path = tab.assetsDir + '/' + await storeImage(tab, file);
          } else {
            path = '.pdfreader-staged/' + crypto.randomUUID() + '/' + name;
            const current = options.tabsRef.current.find(item => item.id === id);
            if (current?.kind !== 'markdown') return;
            options.patchText(id, { staged: { ...current.staged, [path]: file } });
          }
          const label = name.replace(/\.[^.]+$/, '').replace(/[\[\]]/g, '\\$&');
          const link = `![${label}](${markdownUrl(path)})`;
          editor.insert(link, nextPosition);
          if (nextPosition !== undefined) nextPosition += link.length;
        }
      });
    } finally {
      untrack?.();
    }
  }

  function insertImages(id: string, files: File[], position?: number) {
    return insertImageBatch(id, async () => files, position);
  }

  function handleImagesDropped(paths: string[], x: number, y: number) {
    if (options.modalRef.current) return;
    const canAttachAll = paths.every(path => /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i.test(path));
    const hitElement = (x > 0 || y > 0) ? document.elementFromPoint(x, y) : null;
    const hitPane = hitElement?.closest<HTMLElement>('.text-pane');
    const hitId = hitPane?.id?.startsWith('document-pane-') ? hitPane.id.slice('document-pane-'.length) : '';
    const markdownTabId = hitId
      ? (options.tabsRef.current.some(tab => tab.id === hitId && tab.kind === 'markdown' && tab.mode !== 'preview') ? hitId : '')
      : (x === 0 && y === 0 && options.tabsRef.current.some(tab => tab.id === options.activeRef.current && tab.kind === 'markdown' && tab.mode !== 'preview')
        ? options.activeRef.current
        : '');
    if (markdownTabId && canAttachAll) {
      void insertImageBatch(
        markdownTabId,
        () => Promise.all(paths.map(readDroppedImage)),
        options.editors.current.get(markdownTabId)?.atCoordinates(x, y),
      );
      return;
    }
    const hitColumn = hitElement?.closest<HTMLElement>('[data-column]')?.dataset.column as Column | undefined;
    const column = hitColumn && columns.includes(hitColumn) ? hitColumn : options.targetDocumentColumn();
    void options.queueOpen(() => options.openPaths(paths, column));
  }

  function triggerImagePicker(tabId: string) {
    imageTarget.current = tabId;
    imageInput.current?.click();
  }

  function handleImageInputFiles(files: File[]) {
    if (files.length && imageTarget.current) {
      void insertImages(imageTarget.current, files);
    }
    imageTarget.current = '';
  }

  return {
    imageInput,
    insertImages,
    handleImagesDropped,
    triggerImagePicker,
    handleImageInputFiles,
  };
}
