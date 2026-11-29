import { invoke } from '@tauri-apps/api/core';
import type { PdfTab } from './DocumentPane';
import type { ReaderAdapter, ReaderState } from './ReaderAdapter';

export type PdfDraft = { id: string; name: string; path: string; updated: number };

export function binaryCommand<T>(command: string, bytes: Uint8Array, metadata: object) {
  const utf8 = new TextEncoder().encode(JSON.stringify(metadata));
  return invoke<T>(command, bytes, { headers: { 'x-pdfreader-meta': btoa(Array.from(utf8, byte => String.fromCharCode(byte)).join('')) } });
}

type Entry = {
  id: string;
  scheduled?: { state: ReaderState; tab: PdfTab; pane: ReaderAdapter };
  observed?: ReaderState;
  savedRevision?: number;
  timer?: ReturnType<typeof setTimeout>;
  task?: Promise<void>;
  closing?: boolean;
};

export class PdfDraftWriter {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly report: (message: string) => void) {}

  track(tab: PdfTab, state: ReaderState, pane: ReaderAdapter) {
    const entry = this.entries.get(tab.id) ?? (state.dirty ? { id: crypto.randomUUID() } : undefined);
    if (!entry || entry.closing) return;
    const before = entry.observed;
    if (before?.revision === state.revision && before.dirty === state.dirty) return;
    entry.observed = state;
    entry.scheduled = { state, tab, pane };
    this.entries.set(tab.id, entry);
    this.schedule(entry);
  }

  private schedule(entry: Entry) {
    if (entry.timer || entry.task || !entry.scheduled || entry.closing) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const { tab, pane, state } = entry.scheduled!;
      entry.scheduled = undefined;
      const task = this.write(entry, tab, pane, state);
      entry.task = task;
      void task.catch(error => {
        entry.observed = undefined;
        this.report(`无法备份“${tab.name}”的 PDF 批注：${String(error)}`);
      }).finally(() => { entry.task = undefined; this.schedule(entry); });
    }, 900);
  }

  private async write(entry: Entry, tab: PdfTab, pane: ReaderAdapter, state: ReaderState) {
    if (!state.dirty) {
      if (entry.savedRevision !== undefined) {
        await invoke('pdf_draft_remove', { id: entry.id });
        entry.savedRevision = undefined;
      }
      return;
    }
    if (entry.savedRevision === state.revision) return;
    const bytes = await pane.snapshot();
    if (!bytes) return;
    if (entry.closing) return;
    await binaryCommand('pdf_draft_write', bytes, { id: entry.id, name: tab.name, path: tab.path, updated: Date.now() });
    entry.savedRevision = state.revision;
  }

  async forget(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.closing = true;
    clearTimeout(entry.timer);
    await entry.task?.catch(() => {});
    try { await invoke('pdf_draft_remove', { id: entry.id }); }
    finally { this.entries.delete(id); }
  }
}
