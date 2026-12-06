import { renderAsync } from 'docx-preview';
import { hydrateOmmlPlaceholders, preprocessDocxOmml } from './omml';
import {
  extractWordHeadings,
  readNativeWordDocxBytes,
  sanitizeWordHtmlToFragment,
  type WordHeading,
  type WordTab,
} from './word';

export interface WordRenderResult {
  plainText: string;
  headings: WordHeading[];
}

export async function renderWordContent(
  tab: WordTab,
  container: HTMLElement,
  styleHost: HTMLElement,
  isCancelled: () => boolean,
): Promise<WordRenderResult | null> {
  if (tab.mode === 'docx' || tab.mode === 'converted_docx') {
    const rawBuffer = tab.file
      ? await tab.file.arrayBuffer()
      : await readNativeWordDocxBytes(tab.path, tab.token);
    if (isCancelled()) return null;

    const { buffer, formulas } = await preprocessDocxOmml(rawBuffer);
    if (isCancelled()) return null;

    await renderAsync(buffer, container, styleHost, {
      className: 'word-docx',
      inWrapper: true,
      ignoreWidth: false,
      ignoreHeight: true,
      ignoreFonts: false,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      useBase64URL: false,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
    });
    if (isCancelled()) return null;

    if (formulas.size > 0) {
      hydrateOmmlPlaceholders(container, formulas);
    }
    container.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (href && !anchor.title) anchor.title = href;
    });
    return {
      // 延迟到 AI `@` 引用时再由 WordPane 按需读取 innerText，避免打开大文档时同步触发全量回流
      plainText: '',
      headings: extractWordHeadings(container),
    };
  }

  if (tab.mode === 'html_safe') {
    const paper = document.createElement('article');
    paper.className = 'word-paper';
    paper.appendChild(sanitizeWordHtmlToFragment(tab.html ?? ''));
    container.appendChild(paper);
    return {
      plainText: tab.plainText || (paper.innerText ?? '').trim(),
      headings: extractWordHeadings(paper),
    };
  }

  // plain_fallback (.doc 未安装 Office 降级纯文本视图)
  const paper = document.createElement('article');
  paper.className = 'word-paper';
  const paragraphs = (tab.plainText ?? '').split(/\r?\n/).filter(line => line.trim().length > 0);
  if (paragraphs.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'word-empty-hint';
    empty.textContent = '该旧版 .doc 文档未能提取出可显示文本。';
    paper.appendChild(empty);
  } else {
    for (const text of paragraphs) {
      const p = document.createElement('p');
      p.textContent = text;
      paper.appendChild(p);
    }
  }
  container.appendChild(paper);
  return {
    plainText: tab.plainText ?? '',
    headings: [],
  };
}
