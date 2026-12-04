import {
  Document16Regular, DocumentCode16Regular, DocumentPdf16Regular, DocumentTable16Regular,
  DocumentText16Regular, Image16Regular,
} from '@fluentui/react-icons';
import type { DocumentKind } from '../workspace/document-kind';

export type VisualDocumentKind = DocumentKind | 'textPreview' | 'other';

// 与 Fluent 16 Regular 折角文档风格一致的 Markdown (M↓) 专用图标
export function MarkdownDocument16Icon({ className }: { className?: string }) {
  return <svg
    className={className}
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M4 1.5h5.2c.3 0 .6.12.82.34l3.14 3.14c.22.22.34.52.34.82V13a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 13V3A1.5 1.5 0 0 1 4 1.5Z"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinejoin="round"
    />
    <path
      d="M9.5 1.8V4.5a1 1 0 0 0 1 1h2.7"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M4.2 12V7.85L6 10.1l1.8-2.25V12"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M10.75 7.7v4.05m-1.3-1.3 1.3 1.35 1.3-1.35"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>;
}

// 与 Fluent 16 Regular 折角文档风格一致的 Word (W) 专用图标
export function WordDocument16Icon({ className }: { className?: string }) {
  return <svg
    className={className}
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M4 1.5h5.2c.3 0 .6.12.82.34l3.14 3.14c.22.22.34.52.34.82V13a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 13V3A1.5 1.5 0 0 1 4 1.5Z"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinejoin="round"
    />
    <path
      d="M9.5 1.8V4.5a1 1 0 0 0 1 1h2.7"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M4.45 7.75 5.65 12l1.45-3.45L8.55 12l1.2-4.25"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>;
}

export function DocumentKindIcon({ kind, className }: { kind: VisualDocumentKind; className?: string }) {
  const toneClass = `doc-kind-icon doc-kind-${kind}${className ? ` ${className}` : ''}`;
  if (kind === 'pdf') return <DocumentPdf16Regular className={toneClass} aria-hidden="true" />;
  if (kind === 'markdown') return <MarkdownDocument16Icon className={toneClass} />;
  if (kind === 'txt') return <DocumentText16Regular className={toneClass} aria-hidden="true" />;
  if (kind === 'image') return <Image16Regular className={toneClass} aria-hidden="true" />;
  if (kind === 'sheet') return <DocumentTable16Regular className={toneClass} aria-hidden="true" />;
  if (kind === 'word') return <WordDocument16Icon className={toneClass} />;
  if (kind === 'textPreview') return <DocumentCode16Regular className={toneClass} aria-hidden="true" />;
  return <Document16Regular className={toneClass} aria-hidden="true" />;
}
