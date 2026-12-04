import { lazy, memo, Suspense } from 'react';
import type { MarkdownProps } from './MarkdownView';
// Styles stay in the startup bundle so the cascade order against base.css is unchanged.
import 'katex/dist/katex.min.css';
import './markdown.css';

// react-markdown, KaTeX and highlight.js load on first render instead of at startup.
const MarkdownView = lazy(() => import('./MarkdownView'));

export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownProps) {
  return <Suspense fallback={null}><MarkdownView {...props} /></Suspense>;
});
