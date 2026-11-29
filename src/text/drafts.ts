import { invoke } from '@tauri-apps/api/core';
import type { Column } from '../workspace/layout';
import { readBase64, referencedStagedImages } from './attachments';
import { textDirty, type TextTab } from './document';

type Asset = { id: string; name: string };
export type DraftSummary = { id: string; name: string; path: string; updated: number };
export type TextDraft = {
  meta: DraftSummary & Pick<TextTab, 'kind' | 'revision' | 'savedEncoding' | 'encoding' | 'bom' | 'eol' | 'mode' | 'wrap'> & {
    version: 1;
    column: Column;
    copy: boolean;
    assets: Asset[];
  };
  source: string;
};

export const listTextDrafts = () => invoke<{ drafts: DraftSummary[]; unreadable: number }>('text_draft_list');
export const readTextDraft = (id: string) => invoke<TextDraft>('text_draft_read', { id });
export const reopenDraftOriginal = (id: string) => invoke<string | null>('text_draft_reopen', { id });
export const removeTextDraft = (id: string) => invoke<void>('text_draft_remove', { id });

const assetPath = (asset: Asset) => `.pdfreader-staged/${asset.id}/${asset.name}`;
const imageTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml' };

export async function loadDraftImages({ meta }: TextDraft) {
  const staged: TextTab['staged'] = {};
  for (const asset of meta.assets) {
    const bytes = await invoke<ArrayBuffer>('text_draft_read_asset', { id: meta.id, assetId: asset.id });
    const suffix = asset.name.split('.').at(-1)?.toLowerCase() ?? '';
    staged[assetPath(asset)] = new File([new Uint8Array(bytes)], asset.name, { type: imageTypes[suffix] });
  }
  return staged;
}

type Entry = {
  id: string;
  pending?: { tab: TextTab; column: Column };
  timer?: ReturnType<typeof setTimeout>;
  task?: Promise<void>;
  assets: Set<string>;
};

export class TextDraftWriter {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly onError: (message: string) => void) {}

  remember(tabId: string, draft: TextDraft) {
    this.entries.set(tabId, { id: draft.meta.id, assets: new Set(draft.meta.assets.map(asset => asset.id)) });
  }

  track(tab: TextTab, column: Column) {
    const entry = this.entries.get(tab.id);
    if (!entry && !textDirty(tab)) return;
    const current = entry ?? { id: crypto.randomUUID(), assets: new Set<string>() };
    current.pending = { tab, column };
    this.entries.set(tab.id, current);
    this.schedule(tab.id, current);
  }

  async forget(tab: TextTab) {
    const entry = this.entries.get(tab.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.pending = undefined;
    await entry.task?.catch(() => {});
    if (this.entries.get(tab.id) !== entry) return;
    await removeTextDraft(entry.id);
    this.entries.delete(tab.id);
  }

  private schedule(tabId: string, entry: Entry) {
    if (entry.timer || entry.task || !entry.pending) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const pending = entry.pending!;
      entry.pending = undefined;
      const task = this.write(entry, pending.tab, pending.column);
      entry.task = task;
      void task.catch(error => this.onError(`无法备份“${pending.tab.name}”的草稿：${String(error)}`)).finally(() => {
        entry.task = undefined;
        this.schedule(tabId, entry);
      });
    }, 500);
  }

  private async write(entry: Entry, tab: TextTab, column: Column) {
    const { id } = entry;
    if (!textDirty(tab)) {
      await removeTextDraft(id);
      entry.assets.clear();
      if (!entry.pending) this.entries.delete(tab.id);
      return;
    }
    const assets: Asset[] = [];
    for (const [path, file] of referencedStagedImages(tab)) {
      const [, assetId, name] = path.split('/');
      assets.push({ id: assetId, name });
      if (!entry.assets.has(assetId)) {
        await invoke('text_draft_store_asset', { id, assetId, data: await readBase64(file) });
        entry.assets.add(assetId);
      }
    }
    const { kind, name, savedEncoding, encoding, bom, eol, mode, wrap, source, recoveryCopy } = tab;
    const draft: TextDraft = { source, meta: {
      version: 1, id, name, kind, savedEncoding, encoding, bom, eol, mode, wrap, column, assets,
      path: recoveryCopy?.path ?? tab.path, revision: recoveryCopy?.revision ?? tab.revision,
      copy: !!recoveryCopy, updated: Date.now(),
    } };
    await invoke('text_draft_write', { draft });
  }
}
