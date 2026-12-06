import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

function escaped(source: string, index: number) {
  let count = 0; while (index > 0 && source[--index] === '\\') ++count; return count % 2 === 1;
}
function closeAt(source: string, delimiter: string, start: number) {
  let next = source.indexOf(delimiter, start);
  while (next >= 0) {
    if (!escaped(source, next)) {
      if (delimiter === '$') {
        if (source[next + 1] === '$' || source[next - 1] === '$' || /\d/.test(source[next + 1] || '') || /\s/.test(source[next - 1] || '') || source.slice(start, next).includes('\n\n')) return -1;
      }
      return next;
    }
    next = source.indexOf(delimiter, next + delimiter.length);
  }
  return -1;
}
const FENCE_OPEN_RE = /( {0,3})(`{3,}|~{3,})[^\n]*(?:\n|$)/y;
const INLINE_CODE_RE = /`+/y;
const MONEY_RE = /\$[+-]?\d[\d,.]*(?=\s|$|[、，。;；:：!?！？)\]元美])/y;
const MATH_OP_RE = /[+*/^_=\\{}<>-]/;

/** Render-only normalization. The raw Markdown remains the authoritative value. */
export function prepareMarkdown(source: string, complete = false): { markdown: string; tail: string } {
  const parts: string[] = [];
  let plainStart = 0;
  let i = 0;
  const len = source.length;
  const flushPlain = (end: number) => {
    if (end > plainStart) parts.push(source.slice(plainStart, end));
  };

  while (i < len) {
    const ch = source[i];
    if ((i === 0 || source[i - 1] === '\n') && (ch === ' ' || ch === '`' || ch === '~')) {
      FENCE_OPEN_RE.lastIndex = i;
      const opening = FENCE_OPEN_RE.exec(source);
      if (opening) {
        const marker = opening[2];
        const markerChar = marker[0];
        const markerLen = marker.length;
        i += opening[0].length;
        while (i < len) {
          const nl = source.indexOf('\n', i);
          const stop = nl < 0 ? len : nl + 1;
          let p = i;
          let spaces = 0;
          while (p < stop && source[p] === ' ' && spaces < 3) { p++; spaces++; }
          let count = 0;
          while (p < stop && source[p] === markerChar) { p++; count++; }
          if (count >= markerLen) {
            while (p < stop && (source[p] === ' ' || source[p] === '\t' || source[p] === '\r' || source[p] === '\n')) p++;
            if (p === stop) { i = stop; break; }
          }
          i = stop;
        }
        continue;
      }
    }
    if (ch === '`') {
      INLINE_CODE_RE.lastIndex = i;
      const marker = INLINE_CODE_RE.exec(source)![0];
      const end = source.indexOf(marker, i + marker.length);
      if (end >= 0) {
        i = end + marker.length;
        continue;
      }
    }
    if (ch === '\\') {
      if (source.startsWith('\\(', i) || source.startsWith('\\[', i)) {
        const block = source[i + 1] === '[';
        const closing = block ? '\\]' : '\\)';
        const end = closeAt(source, closing, i + 2);
        flushPlain(i);
        if (end < 0) {
          const nextParagraph = complete ? source.indexOf('\n\n', i + 2) : -1;
          if (nextParagraph >= 0) {
            const raw = source.slice(i, nextParagraph);
            const ticks = '`'.repeat(Math.max(3, ...Array.from(raw.matchAll(/`+/g), m => m[0].length + 1)));
            parts.push('\n\n', ticks, 'text\n', raw, '\n', ticks, '\n\n');
            i = nextParagraph + 2;
            plainStart = i;
            continue;
          }
          return { markdown: parts.join(''), tail: source.slice(i) };
        }
        const math = source.slice(i + 2, end);
        parts.push(block ? '\n\n$$\n' + math + '\n$$\n\n' : '$' + math + '$');
        i = end + 2;
        plainStart = i;
        continue;
      }
      if (i + 1 < len) {
        i += 2;
        continue;
      }
    }
    if (ch === '$') {
      let opening = '', closing = '', block = false;
      if (source[i + 1] === '$') {
        opening = closing = '$$';
        block = true;
      } else if (i + 1 < len && !/\s/.test(source[i + 1])) {
        const end = closeAt(source, '$', i + 1);
        MONEY_RE.lastIndex = i;
        const money = MONEY_RE.test(source);
        if (!money || (end >= 0 && MATH_OP_RE.test(source.slice(i + 1, end)))) {
          opening = closing = '$';
        }
      }
      flushPlain(i);
      if (opening) {
        const end = closeAt(source, closing, i + opening.length);
        if (end < 0) {
          const nextParagraph = complete ? source.indexOf('\n\n', i + opening.length) : -1;
          if (nextParagraph >= 0) {
            const raw = source.slice(i, nextParagraph);
            const ticks = '`'.repeat(Math.max(3, ...Array.from(raw.matchAll(/`+/g), m => m[0].length + 1)));
            parts.push('\n\n', ticks, 'text\n', raw, '\n', ticks, '\n\n');
            i = nextParagraph + 2;
            plainStart = i;
            continue;
          }
          return { markdown: parts.join(''), tail: source.slice(i) };
        }
        const math = source.slice(i + opening.length, end);
        parts.push(block ? '\n\n$$\n' + math + '\n$$\n\n' : '$' + math + '$');
        i = end + closing.length;
        plainStart = i;
        continue;
      }
      // Prevent the Markdown extension from interpreting two monetary $ as math.
      parts.push('\\$');
      i += 1;
      plainStart = i;
      continue;
    }
    i += 1;
  }
  flushPlain(len);
  return { markdown: parts.join(''), tail: '' };
}
const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
type Node = { type: string; value?: string; alt?: string; children?: Node[] };
function plain(node: Node): string {
  if (node.type === 'html') return '';
  if (node.type === 'image') return node.alt || '';
  if (node.value != null) return node.value;
  if (node.type === 'break') return '\n';
  const separator = node.type === 'tableRow' ? '\t' : ['root', 'list', 'listItem', 'table', 'blockquote'].includes(node.type) ? '\n' : '';
  return (node.children || []).map(plain).join(separator);
}
export function plainText(source: string) {
  const { markdown, tail } = prepareMarkdown(source, true);
  return plain(processor.parse(markdown) as Node) + (tail ? '\n' + tail : '');
}

export function mathSource(node: unknown): string {
  const element = node as { tagName?: string; children?: unknown[]; value?: string };
  if (element.tagName === 'annotation') return (element.children || []).map(child => (child as { value?: string }).value || '').join('');
  for (const child of element.children || []) { const source = mathSource(child); if (source) return source; }
  return '';
}
