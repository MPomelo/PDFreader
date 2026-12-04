import { invoke, isTauri } from '@tauri-apps/api/core';

export type WordFormat = 'docx' | 'doc' | 'rtf' | 'odt';
export type WordMode = 'docx' | 'converted_docx' | 'html_safe' | 'plain_fallback';

export interface WordDocumentMeta {
  name: string;
  path: string;
  format: WordFormat;
  fileSize: number;
  mode: WordMode;
  notice?: string | null;
  token?: string | null;
  html?: string | null;
  plainText?: string | null;
  convertedMediaCount?: number;
}

export interface WordTab {
  kind: 'word';
  id: string;
  name: string;
  path: string;
  format: WordFormat;
  fileSize: number;
  mode: WordMode;
  notice?: string;
  token?: string;
  html?: string;
  plainText?: string;
  convertedMediaCount?: number;
  file?: File;
  error?: string;
}

export interface WordHeading {
  id: string;
  text: string;
  level: number;
  element: HTMLElement;
}

export interface WordDocumentHandle {
  selection: () => string;
  plainText: () => string;
}

export function wordFormatFromName(name: string): WordFormat {
  const ext = name.match(/\.([^.\\/]+)$/)?.[1]?.toLowerCase();
  switch (ext) {
    case 'docx':
    case 'doc':
    case 'rtf':
    case 'odt':
      return ext;
    default:
      return 'docx';
  }
}

export function formatWordSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function isSafeBookmarkHref(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith('#') && trimmed.length > 1 && trimmed.length <= 256 && !/[\u0000-\u001F\u007F]/.test(trimmed);
}

const ALLOWED_HTML_TAGS = new Set([
  'p', 'div', 'span', 'br', 'hr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img',
]);

const DROP_SUBTREE_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'form', 'input', 'textarea', 'select', 'button', 'link', 'meta', 'base',
]);

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i;

/** 对 .odt / .rtf 等生成的 HTML 执行严格 DOM 白名单消毒，杜绝 XSS */
export function sanitizeWordHtmlToFragment(rawHtml: string): DocumentFragment {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');
  const fragment = document.createDocumentFragment();

  const walk = (source: Node): Node | null => {
    if (source.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(source.textContent ?? '');
    }
    if (source.nodeType !== Node.ELEMENT_NODE) return null;
    const el = source as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP_SUBTREE_TAGS.has(tag)) return null;

    if (!ALLOWED_HTML_TAGS.has(tag)) {
      const span = document.createElement('span');
      for (let child = el.firstChild; child; child = child.nextSibling) {
        const clean = walk(child);
        if (clean) span.appendChild(clean);
      }
      return span;
    }

    const cleanEl = document.createElement(tag);
    if (tag === 'a') {
      const href = el.getAttribute('href')?.trim() ?? '';
      if (isSafeExternalUrl(href) || isSafeBookmarkHref(href)) {
        cleanEl.setAttribute('href', href);
        cleanEl.setAttribute('title', href);
      }
    } else if (tag === 'img') {
      const src = el.getAttribute('src')?.trim() ?? '';
      if (!SAFE_DATA_IMAGE_RE.test(src)) return null;
      cleanEl.setAttribute('src', src);
      cleanEl.setAttribute('alt', el.getAttribute('alt') ?? '');
      cleanEl.className = 'word-embedded-img';
      return cleanEl;
    } else if (tag === 'td' || tag === 'th') {
      const colspan = el.getAttribute('colspan');
      const rowspan = el.getAttribute('rowspan');
      if (colspan && /^\d+$/.test(colspan)) cleanEl.setAttribute('colspan', colspan);
      if (rowspan && /^\d+$/.test(rowspan)) cleanEl.setAttribute('rowspan', rowspan);
    }

    const id = el.getAttribute('id');
    if (id && /^[A-Za-z0-9_\-:.]{1,128}$/.test(id)) {
      cleanEl.setAttribute('id', id);
    }
    const className = el.getAttribute('class');
    if (className && className.includes('word-empty-hint')) {
      cleanEl.className = 'word-empty-hint';
    }

    for (let child = el.firstChild; child; child = child.nextSibling) {
      const clean = walk(child);
      if (clean) cleanEl.appendChild(clean);
    }
    return cleanEl;
  };

  for (let child = doc.body.firstChild; child; child = child.nextSibling) {
    const clean = walk(child);
    if (clean) fragment.appendChild(clean);
  }
  return fragment;
}

/** 从渲染后的 Word DOM 容器提取标题目录（兼容原生 h1~h6 与 docx-preview Heading 类名） */
export function extractWordHeadings(container: HTMLElement): WordHeading[] {
  const headings: WordHeading[] = [];
  const seen = new Set<HTMLElement>();
  const candidates = container.querySelectorAll<HTMLElement>(
    'h1, h2, h3, h4, h5, h6, [class*="heading" i], [class*="title" i], [role="heading"]',
  );

  let idx = 0;
  for (const el of candidates) {
    if (seen.has(el)) continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 160) continue;

    let level = 0;
    const tag = el.tagName.toLowerCase();
    const hMatch = tag.match(/^h([1-6])$/);
    if (hMatch) {
      level = Number(hMatch[1]);
    } else {
      const clsMatch = el.className.match(/heading[_-]?([1-6])/i);
      if (clsMatch) level = Number(clsMatch[1]);
      else if (/\btitle\b/i.test(el.className)) level = 1;
      else continue;
    }

    seen.add(el);
    const id = el.id || `word-heading-${idx++}`;
    if (!el.id) el.id = id;
    headings.push({ id, text, level, element: el });
    if (headings.length >= 200) break;
  }
  return headings;
}

/**
 * 基于 TreeWalker 在容器内跨文本节点收集所有匹配 Range（零 DOM 修改，不破坏排版与 MathML）。
 */
export function collectTextMatchRanges(
  container: HTMLElement,
  query: string,
  caseSensitive: boolean,
  maxMatches = 2000,
): Range[] {
  if (!query) return [];
  const needle = caseSensitive ? query : query.toLocaleLowerCase();
  if (!needle) return [];

  // 按块级边界切分连续文本段，避免跨段落误拼接命中
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'LI', 'TD', 'TH', 'TR',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'BR',
  ]);

  type Segment = { node: Text; start: number; end: number };
  const groups: { text: string; segments: Segment[] }[] = [];
  let currentText = '';
  let currentSegments: Segment[] = [];
  let lastBlock: Element | null = null;

  const flush = () => {
    if (currentSegments.length) {
      groups.push({ text: currentText, segments: currentSegments });
      currentText = '';
      currentSegments = [];
    }
  };

  const closestBlock = (node: Node): Element | null => {
    let cur = node.parentElement;
    while (cur && cur !== container) {
      if (BLOCK_TAGS.has(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return container;
  };

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let n: Node | null;
  while ((n = walker.nextNode())) {
    const textNode = n as Text;
    const value = textNode.nodeValue ?? '';
    if (!value) continue;
    const block = closestBlock(textNode);
    if (block !== lastBlock) {
      flush();
      lastBlock = block;
    }
    const start = currentText.length;
    currentText += value;
    currentSegments.push({ node: textNode, start, end: currentText.length });
  }
  flush();

  const ranges: Range[] = [];
  const locatePos = (segments: Segment[], offset: number): { node: Text; localOffset: number } | null => {
    for (const seg of segments) {
      if (offset >= seg.start && offset <= seg.end) {
        return { node: seg.node, localOffset: offset - seg.start };
      }
    }
    return null;
  };

  for (const group of groups) {
    const haystack = caseSensitive ? group.text : group.text.toLocaleLowerCase();
    let searchFrom = 0;
    while (searchFrom <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) break;
      const startPos = locatePos(group.segments, idx);
      const endPos = locatePos(group.segments, idx + needle.length);
      if (startPos && endPos) {
        const range = document.createRange();
        range.setStart(startPos.node, startPos.localOffset);
        range.setEnd(endPos.node, endPos.localOffset);
        ranges.push(range);
        if (ranges.length >= maxMatches) return ranges;
      }
      searchFrom = idx + Math.max(1, needle.length);
    }
  }

  return ranges;
}

export function openedWordTab(meta: WordDocumentMeta, id: string = crypto.randomUUID()): WordTab {
  return {
    kind: 'word',
    id,
    name: meta.name,
    path: meta.path,
    format: meta.format,
    fileSize: meta.fileSize,
    mode: meta.mode,
    notice: meta.notice ?? undefined,
    token: meta.token ?? undefined,
    html: meta.html ?? undefined,
    plainText: meta.plainText ?? undefined,
    convertedMediaCount: meta.convertedMediaCount ?? 0,
  };
}

export function browserWordTab(file: File, id: string = crypto.randomUUID()): WordTab {
  const format = wordFormatFromName(file.name);
  if (format !== 'docx') {
    throw Error(`浏览器预览模式暂仅支持 .docx，请在桌面端打开 .${format} 文档。`);
  }
  return {
    kind: 'word',
    id,
    name: file.name,
    path: '',
    format,
    fileSize: file.size,
    mode: 'docx',
    file,
  };
}

export async function readNativeWordDocument(path: string): Promise<WordDocumentMeta> {
  return invoke<WordDocumentMeta>('read_word_document', { path });
}

export async function readNativeWordDocxBytes(path: string, token?: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>('read_word_docx_bytes', { path, token });
}

export async function openSafeExternalUrl(url: string): Promise<void> {
  if (!isSafeExternalUrl(url)) {
    throw Error('出于安全策略，仅允许打开 http://、https:// 或 mailto: 链接。');
  }
  if (isTauri()) {
    await invoke('open_external_url', { url });
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
