import { invoke, isTauri } from '@tauri-apps/api/core';
export { acceptDocuments, documentKind, type DocumentKind } from '../workspace/document-kind';

export type TextKind = 'markdown' | 'txt';
export type TextEncoding = 'UTF-8' | 'UTF-16LE' | 'UTF-16BE' | 'GB18030' | 'Big5' | 'windows-1252';
export type TextMode = 'edit' | 'preview' | 'split';

export interface ReadonlyPreviewMeta {
  sessionId: string;
  relativePath: string;
  key: string;
}

export interface TextTab {
  kind: TextKind;
  id: string;
  name: string;
  path: string;
  revision: string | null;
  encoding: TextEncoding;
  bom: boolean;
  eol: '\n' | '\r\n' | '\r';
  source: string;
  savedSource: string;
  savedEncoding: TextEncoding;
  savedBom: boolean;
  mode: TextMode;
  wrap: boolean;
  position: { line: number; column: number };
  assetsDir: string;
  staged: Record<string, File>;
  handle?: FileSystemFileHandle;
  recoveryCopy?: { path: string; revision: string; sourceAvailable: boolean };
  readonlyPreview?: ReadonlyPreviewMeta;
}

export interface OpenedText {
  name: string;
  path: string;
  revision: string;
  encoding: TextEncoding | null;
  bom: boolean;
  content: string | null;
  assetsDir: string;
}

export const encodings: readonly TextEncoding[] = ['UTF-8', 'UTF-16LE', 'UTF-16BE', 'GB18030', 'Big5', 'windows-1252'];

export function newTextTab(kind: TextKind, name: string): TextTab {
  return {
    kind, id: crypto.randomUUID(), name, path: '', revision: null,
    encoding: 'UTF-8', bom: false, eol: '\n', source: '', savedSource: '',
    savedEncoding: 'UTF-8', savedBom: false, mode: 'edit', wrap: true, position: { line: 1, column: 1 },
    assetsDir: '', staged: {},
  };
}

export function normalizeTextContent(content: string): { source: string; eol: TextTab['eol'] } {
  const counts = new Map<TextTab['eol'], number>();
  const source = content.replace(/\r\n|\r|\n/g, match => {
    const eol = match as TextTab['eol'];
    counts.set(eol, (counts.get(eol) || 0) + 1);
    return '\n';
  });
  const eol = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '\n';
  return { source, eol };
}

export function openedTextTab(kind: TextKind, file: OpenedText, initialMode?: TextMode): TextTab {
  if (file.content === null || !file.encoding) throw Error('无法读取文件编码');
  const { source, eol } = normalizeTextContent(file.content);
  return {
    ...newTextTab(kind, file.name), path: file.path, revision: file.revision, eol,
    encoding: file.encoding, bom: file.bom, source, savedSource: source, savedEncoding: file.encoding,
    savedBom: file.bom, mode: initialMode ?? (kind === 'markdown' ? 'preview' : 'edit'), assetsDir: file.assetsDir,
  };
}

export function readonlyPreviewTab(
  file: { name: string; content: string; encoding: TextEncoding; bom: boolean },
  meta: ReadonlyPreviewMeta,
): TextTab {
  const { source, eol } = normalizeTextContent(file.content);
  return {
    ...newTextTab('txt', file.name),
    path: '',
    revision: null,
    eol,
    encoding: file.encoding,
    bom: file.bom,
    source,
    savedSource: source,
    savedEncoding: file.encoding,
    savedBom: file.bom,
    mode: 'edit',
    readonlyPreview: meta,
  };
}

export function textDirty(tab: TextTab) {
  if (tab.readonlyPreview) return false;
  return !!tab.recoveryCopy || tab.source !== tab.savedSource || tab.encoding !== tab.savedEncoding || tab.bom !== tab.savedBom;
}

export function attachmentSource(tab: TextTab) {
  return tab.path || (tab.recoveryCopy?.sourceAvailable ? tab.recoveryCopy.path : '');
}

export function openNativeText(path: string, encoding?: TextEncoding) {
  return invoke<OpenedText>('read_text', { path, encoding });
}

export interface Destination {
  path: string;
  revision: string | null;
}

export function chooseTextDestination(tab: TextTab) {
  return invoke<Destination | null>('choose_text_destination', { name: tab.name, kind: tab.kind });
}

export async function copyText(text: string) {
  await navigator.clipboard.writeText(text);
}

export function supportsNativeAttachments() {
  return isTauri();
}
