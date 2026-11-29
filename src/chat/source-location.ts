import { documentKind, type TextTab } from '../text/document';
import type { DocumentTab } from '../workspace/useWorkspaceStore';
import type { Material, MaterialSource } from './model';

export function sourceKind(material: Material) {
  return material.source?.kind ?? (material.fingerprint || material.page ? 'pdf' : documentKind(material.name));
}

export function sourceFor(tab: DocumentTab, offset?: number): MaterialSource {
  if (tab.kind === 'pdf') return { kind: 'pdf', path: tab.path || undefined };
  const revision = tab.revision && /^[a-f0-9]{64}$/.test(tab.revision) ? tab.revision : undefined;
  return {
    kind: tab.kind, path: tab.path || undefined, revision, encoding: tab.savedEncoding,
    offset: revision && tab.source === tab.savedSource ? offset : undefined,
  };
}

// Use an offset only for the captured on-disk revision. When the file has
// changed, a repeated excerpt cannot safely identify the original location.
export function textQuote(tab: TextTab, material: Material) {
  const { text, source } = material;
  if (!text) return null;
  const offset = source?.offset;
  if (offset !== undefined && source?.revision && source.revision === tab.revision && tab.source === tab.savedSource && tab.source.startsWith(text, offset)) {
    return { from: offset, to: offset + text.length };
  }
  const from = tab.source.indexOf(text);
  if (from < 0 || tab.source.indexOf(text, from + 1) !== -1) return null;
  return { from, to: from + text.length };
}

export function openedSource(tabs: DocumentTab[], material: Material) {
  const kind = sourceKind(material);
  if (kind === 'pdf') return tabs.find(tab => tab.kind === 'pdf' && tab.fingerprint === material.fingerprint);
  const candidates = tabs.filter((tab): tab is TextTab => tab.kind !== 'pdf' && (!kind || tab.kind === kind));
  const path = material.source?.path?.toLowerCase();
  return candidates.find(tab => path && tab.path.toLowerCase() === path) ??
    candidates.find(tab => tab.id === material.documentId) ??
    candidates.find(tab => material.source?.revision && tab.revision === material.source.revision);
}
