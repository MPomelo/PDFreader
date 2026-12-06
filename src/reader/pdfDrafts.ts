import { invoke } from '@tauri-apps/api/core';
import { DebouncedKeyedQueue } from '../ui/DebouncedKeyedQueue';
import type { PdfTab } from './DocumentPane';
import type { ReaderAdapter, ReaderState } from './ReaderAdapter';

export type PdfDraft = { id: string; name: string; path: string; updated: number };

export function binaryCommand<T>(command: string, bytes: Uint8Array, metadata: object) {
  const utf8 = new TextEncoder().encode(JSON.stringify(metadata));
  return invoke<T>(command, bytes, { headers: { 'x-pdfreader-meta': btoa(Array.from(utf8, byte => String.fromCharCode(byte)).join('')) } });
}

type PdfDraftState = {
  id: string;
  observed?: ReaderState;
  savedRevision?: number;
  closing?: boolean;
};
type PdfDraftPayload = { state: ReaderState; tab: PdfTab; pane: ReaderAdapter };

export class PdfDraftWriter {
  private readonly queue: DebouncedKeyedQueue<PdfDraftPayload, PdfDraftState>;

  constructor(report: (message: string) => void) {
    this.queue = new DebouncedKeyedQueue(
      900,
      (entry, payload) => this.write(entry, payload.tab, payload.pane, payload.state),
      (entry, payload, error) => {
        entry.observed = undefined;
        report(`无法备份“${payload.tab.name}”的 PDF 批注：${String(error)}`);
      },
    );
  }

  track(tab: PdfTab, state: ReaderState, pane: ReaderAdapter) {
    const entry = this.queue.get(tab.id) ?? (state.dirty ? { id: crypto.randomUUID() } : undefined);
    if (!entry || entry.closing) return;
    const before = entry.observed;
    if (before?.revision === state.revision && before.dirty === state.dirty) return;
    entry.observed = state;
    this.queue.schedule(tab.id, entry, { state, tab, pane });
  }

  private async write(entry: PdfDraftState, tab: PdfTab, pane: ReaderAdapter, state: ReaderState) {
    if (!state.dirty) {
      if (entry.savedRevision !== undefined) {
        await invoke('pdf_draft_remove', { id: entry.id });
        entry.savedRevision = undefined;
      }
      return;
    }
    if (entry.savedRevision === state.revision) return;
    const bytes = await pane.snapshot();
    if (!bytes || entry.closing) return;
    await binaryCommand('pdf_draft_write', bytes, { id: entry.id, name: tab.name, path: tab.path, updated: Date.now() });
    entry.savedRevision = state.revision;
  }

  async forget(id: string) {
    const entry = this.queue.get(id);
    if (entry) entry.closing = true;
    await this.queue.forget(id, state => invoke('pdf_draft_remove', { id: state.id }));
  }
}
