import { useEffect, useRef } from 'react';
import { shortcutTabId } from '../reader/tabs';
import type { DocumentCommandHandle } from '../workspace/document-commands';
import { dismissTopCommandMenu } from './CommandMenu';

export type GlobalShortcutsOptions = {
  isModalOpen: () => boolean;
  isExclusive: () => boolean;
  getActiveId: () => string;
  hasPdfPane: (id: string) => boolean;
  hasDocumentTab: (id: string) => boolean;
  getDocumentCommand: (id: string) => DocumentCommandHandle | undefined;
  getTabOrder: () => string[];
  onDismissLinkPreview: (id: string) => void;
  onEscape: (id: string) => boolean;
  onSettings: () => void;
  onPrint: (id: string) => void;
  onReading: () => void;
  onCycleColumns: (reverse: boolean) => void;
  onRequestTranslation: (id: string) => void;
  onChoose: () => void;
  onSaveTab: (id: string, saveAs: boolean) => void;
  onCloseTab: (id: string) => void;
  onReaderZoom: (command: 'zoom-in' | 'zoom-out' | 'zoom-reset', id: string) => void;
  onUndoRedo: (command: 'undo' | 'redo') => void;
  onActivateTab: (id: string) => void;
  hasUnsavedChanges: () => boolean;
};

export function useGlobalShortcuts(options: GlobalShortcutsOptions) {
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const api = latest.current;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        if (event.target instanceof Element && event.target.matches('.pdf-zoom-input[data-editing="true"]')) return;
        if (dismissTopCommandMenu()) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        const target = event.target instanceof Element ? event.target : document.activeElement;
        if (api.isModalOpen() || document.querySelector('.document-find-panel') ||
            target?.closest('.chat-composer, .annotation-panel form, .page-control') ||
            document.querySelector('.chat-picker')) return;
        const id = api.getActiveId();
        api.onDismissLinkPreview(id);
        if (api.onEscape(id)) { event.preventDefault(); event.stopImmediatePropagation(); }
        return;
      }
      if (event.key === 'F6' && !api.isModalOpen() && !api.isExclusive()) {
        event.preventDefault();
        api.onCycleColumns(event.shiftKey);
        return;
      }
      if (event.altKey && event.key.toLowerCase() === 'z' && !api.isModalOpen() && !api.isExclusive()) {
        event.preventDefault(); api.onReading(); return;
      }
      if (!(event.ctrlKey || event.metaKey)) return;
      const value = event.key.toLowerCase();
      if (api.isModalOpen()) {
        if (value === 'w' || value === 'tab') event.preventDefault();
        return;
      }
      if (api.isExclusive()) return;
      const activeId = api.getActiveId();
      if (event.shiftKey && event.key === 'Enter' && api.hasPdfPane(activeId)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        api.onRequestTranslation(activeId);
      } else if (value === 'o') {
        event.preventDefault();
        api.onChoose();
      } else if (value === ',') {
        event.preventDefault();
        api.onSettings();
      } else if (value === 'p' && api.hasPdfPane(activeId)) {
        event.preventDefault();
        api.onPrint(activeId);
      } else if (!event.altKey && ['+', '=', '-', '0'].includes(value)) {
        const zoomCmd = value === '0' ? 'zoom-reset' : value === '-' ? 'zoom-out' : 'zoom-in';
        if (api.hasPdfPane(activeId)) {
          event.preventDefault();
          api.onReaderZoom(zoomCmd, activeId);
        } else if (api.getDocumentCommand(activeId)?.zoom) {
          event.preventDefault();
          api.getDocumentCommand(activeId)?.zoom?.(zoomCmd);
        }
      } else if (value === 's' && api.hasDocumentTab(activeId)) {
        event.preventDefault();
        api.onSaveTab(activeId, event.shiftKey);
      } else if (value === 'f' && api.getDocumentCommand(activeId)?.find) {
        event.preventDefault();
        api.getDocumentCommand(activeId)?.find?.();
      } else if (value === 'w') {
        event.preventDefault();
        if (activeId) api.onCloseTab(activeId);
      } else if ((value === 'z' || value === 'y') && !event.altKey && activeId &&
        !(event.target instanceof Element && event.target.closest('input,textarea,[contenteditable=true]'))) {
        event.preventDefault();
        const command = value === 'y' || event.shiftKey ? 'redo' : 'undo';
        api.onUndoRedo(command);
      } else if (value === 'tab' || /^[1-9]$/.test(value)) {
        event.preventDefault();
        api.onActivateTab(shortcutTabId(api.getTabOrder(), activeId, value === 'tab' ? 'Tab' : value, event.shiftKey));
      }
    };

    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (latest.current.hasUnsavedChanges()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };

    window.addEventListener('keydown', keydown, true);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, []);
}
