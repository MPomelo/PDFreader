import { invoke } from '@tauri-apps/api/core';
import { DebouncedKeyedQueue } from '../ui/DebouncedKeyedQueue';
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

type DraftState = { id: string; assets: Set<string> };
type DraftPayload = { tab: TextTab; column: Column };

export class TextDraftWriter {
  private readonly queue: DebouncedKeyedQueue<DraftPayload, DraftState>;

  constructor(onError: (message: string) => void) {
    this.queue = new DebouncedKeyedQueue(
      500,
      (state, payload, hasPending) => this.write(state, payload.tab, payload.column, hasPending),
      (_state, payload, error) => onError(`无法备份“${payload.tab.name}”的草稿：${String(error)}`),
    );
  }

  remember(tabId: string, draft: TextDraft) {
    this.queue.setState(tabId, { id: draft.meta.id, assets: new Set(draft.meta.assets.map(asset => asset.id)) });
  }

  track(tab: TextTab, column: Column) {
    const state = this.queue.get(tab.id);
    if (!state && !textDirty(tab)) return;
    this.queue.schedule(tab.id, state ?? { id: crypto.randomUUID(), assets: new Set<string>() }, { tab, column });
  }

  async forget(tab: TextTab) {
    await this.queue.forget(tab.id, state => removeTextDraft(state.id));
  }

  private async write(state: DraftState, tab: TextTab, column: Column, hasPending: () => boolean) {
    const { id } = state;
    if (!textDirty(tab)) {
      await removeTextDraft(id);
      state.assets.clear();
      if (!hasPending()) this.queue.deleteIfIdle(tab.id);
      return;
    }
    const assets: Asset[] = [];
    for (const [path, file] of referencedStagedImages(tab)) {
      const [, assetId, name] = path.split('/');
      assets.push({ id: assetId, name });
      if (!state.assets.has(assetId)) {
        await invoke('text_draft_store_asset', { id, assetId, data: await readBase64(file) });
        state.assets.add(assetId);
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
