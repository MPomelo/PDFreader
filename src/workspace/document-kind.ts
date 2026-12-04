import type { PdfTab } from '../reader/DocumentPane';
import type { ImageTab } from '../image/image';
import type { SheetTab } from '../sheet/sheet';
import type { WordTab } from '../word/word';
import type { ReadonlyPreviewMeta, TextKind, TextTab } from '../text/document';

export type { ImageTab, SheetTab, WordTab };

export type DocumentKind = 'pdf' | TextKind | 'image' | 'sheet' | 'word';

export const PDF_EXTENSIONS = ['pdf'] as const;
export const MARKDOWN_EXTENSIONS = ['md', 'markdown'] as const;
export const TXT_EXTENSIONS = ['txt'] as const;
export const IMAGE_EXTENSIONS = [
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'svg', 'avif', 'tif', 'tiff', 'heic', 'heif',
] as const;
export const SHEET_EXTENSIONS = ['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'] as const;
export const WORD_EXTENSIONS = ['docx', 'doc', 'rtf', 'odt'] as const;

export const DOCUMENT_KINDS: readonly DocumentKind[] = ['pdf', 'markdown', 'txt', 'image', 'sheet', 'word'];

const extensionToKind = new Map<string, DocumentKind>([
  ...PDF_EXTENSIONS.map(ext => [ext, 'pdf'] as const),
  ...MARKDOWN_EXTENSIONS.map(ext => [ext, 'markdown'] as const),
  ...TXT_EXTENSIONS.map(ext => [ext, 'txt'] as const),
  ...IMAGE_EXTENSIONS.map(ext => [ext, 'image'] as const),
  ...SHEET_EXTENSIONS.map(ext => [ext, 'sheet'] as const),
  ...WORD_EXTENSIONS.map(ext => [ext, 'word'] as const),
]);

export const acceptDocuments = [
  ...PDF_EXTENSIONS,
  ...WORD_EXTENSIONS,
  ...SHEET_EXTENSIONS,
  ...IMAGE_EXTENSIONS,
  ...MARKDOWN_EXTENSIONS,
  ...TXT_EXTENSIONS,
].map(ext => `.${ext}`).concat([
  'application/pdf',
  'text/markdown',
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'image/*',
]).join(',');

export function documentKind(name: string): DocumentKind | undefined {
  const extension = name.match(/\.([^.\\/]+)$/)?.[1]?.toLowerCase();
  return extension ? extensionToKind.get(extension) : undefined;
}

export function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === 'string' && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

export type DocumentTab = PdfTab | TextTab | ImageTab | SheetTab | WordTab;

export function isPdfTab(tab: DocumentTab | null | undefined): tab is PdfTab {
  return tab?.kind === 'pdf';
}

export function isTextTab(tab: DocumentTab | null | undefined): tab is TextTab {
  return tab?.kind === 'markdown' || tab?.kind === 'txt';
}

export function isReadonlyTextPreviewTab(tab: DocumentTab | null | undefined): tab is TextTab & { readonlyPreview: ReadonlyPreviewMeta } {
  return isTextTab(tab) && !!tab.readonlyPreview;
}

export function isImageTab(tab: DocumentTab | null | undefined): tab is ImageTab {
  return tab?.kind === 'image';
}

export function isSheetTab(tab: DocumentTab | null | undefined): tab is SheetTab {
  return tab?.kind === 'sheet';
}

export function isWordTab(tab: DocumentTab | null | undefined): tab is WordTab {
  return tab?.kind === 'word';
}

export function isTextKind(kind: DocumentKind | undefined): kind is TextKind {
  return kind === 'markdown' || kind === 'txt';
}
