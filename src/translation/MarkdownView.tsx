import { memo, useMemo, type ComponentType } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import { common } from 'lowlight';
import type { Element, Root } from 'hast';
import type { PluggableList } from 'unified';
import { katexOptions, prepareDocumentMath } from './document-math';
import { mathSource, prepareMarkdown } from './markdown';

type PreviewImage = ComponentType<{ alt: string; src: string; title?: string }>;

function rehypeReferences(markers: string) {
  const numbers = new Map(markers.split(' ').map((marker, index) => [marker, index + 1]));
  function formatReferences(node: Root | Element) {
    node.children = node.children.flatMap(child => {
      if (child.type === 'element' && !['pre', 'code', 'a', 'math'].includes(child.tagName)) formatReferences(child);
      if (child.type !== 'text' || !child.value.includes('[[M')) return [child];
      return child.value.split(/(\[\[M[a-f0-9]{32}\]\])/g).map((value, index) => {
        const number = index % 2 ? numbers.get(value.slice(2, -2)) : undefined;
        return { type: 'text', value: number ? `[${number}]` : value };
      });
    });
  }
  return formatReferences;
}

const BASE_REMARK_PLUGINS: PluggableList = [remarkGfm, remarkMath];
const BASE_REHYPE_PLUGINS: PluggableList = [[rehypeKatex, katexOptions]];
const DOC_REHYPE_PLUGINS: PluggableList = [
  [rehypeKatex, katexOptions],
  [rehypeHighlight, { languages: common, detect: false }],
];

// 若文档含引用式链接定义或脚注定义，跨块依赖会导致分块渲染语义偏移，自动退回整篇渲染。
const CROSS_BLOCK_REF_RE = /^ {0,3}\[[^\]]+\]:\s+\S/m;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * 语法感知的顶级块拆分器：只在围栏代码块与块级数学（$$ / \[）外部的空行处切分，
 * 让已闭合的前序块命中 React.memo 零重解析，流式回复/编辑时仅重渲染最后一个活跃块。
 */
function splitMarkdownBlocks(markdown: string): string[] {
  if (markdown.length < 320 || CROSS_BLOCK_REF_RE.test(markdown)) return [markdown];
  const lines = markdown.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;
  let mathCloser = '';
  let listOrQuote = false;

  const flush = () => {
    if (!buf.length) return;
    const chunk = buf.join('\n').trim();
    if (chunk) blocks.push(chunk);
    buf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (fenceChar) {
      buf.push(line);
      const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    if (mathCloser) {
      buf.push(line);
      if (trimmed === mathCloser || trimmed.endsWith(mathCloser)) mathCloser = '';
      continue;
    }

    const openFence = FENCE_RE.exec(line);
    if (openFence) {
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      buf.push(line);
      continue;
    }

    if (trimmed === '$$') {
      mathCloser = '$$';
      buf.push(line);
      continue;
    }
    if (trimmed === '\\[' || trimmed === '\\\\[') {
      mathCloser = trimmed === '\\[' ? '\\]' : '\\\\]';
      buf.push(line);
      continue;
    }

    if (trimmed === '') {
      const next = lines[i + 1];
      if (next !== undefined && (/^(?:\s{2,}|\t|>\s?|[-*+]\s|\d+[.)]\s)/.test(next) && listOrQuote)) {
        buf.push(line);
        continue;
      }
      flush();
      listOrQuote = false;
      continue;
    }

    if (/^ {0,3}(?:>|[-*+]\s|\d+[.)]\s)/.test(line)) listOrQuote = true;
    buf.push(line);
  }
  flush();
  return blocks.length ? blocks : [markdown];
}

function sourceText(value: unknown): string {
  const child = value as { value?: string; children?: unknown[] };
  return child.value ?? child.children?.map(sourceText).join('') ?? '';
}

const PlainMarkdownBlock = memo(function PlainMarkdownBlock({
  content,
  rehypePlugins,
  components,
}: {
  content: string;
  rehypePlugins: PluggableList;
  components: Components;
}) {
  return (
    <Markdown skipHtml remarkPlugins={BASE_REMARK_PLUGINS} rehypePlugins={rehypePlugins} components={components}>
      {content}
    </Markdown>
  );
});

const DocumentMarkdownBlock = memo(function DocumentMarkdownBlock({
  rawBlock,
  components,
}: {
  rawBlock: string;
  components: Components;
}) {
  const doc = useMemo(() => prepareDocumentMath(rawBlock), [rawBlock]);
  const remarkPlugins = useMemo<PluggableList>(
    () => [remarkGfm, remarkMath, doc.preserveInvalidMath],
    [doc.preserveInvalidMath],
  );
  return (
    <Markdown skipHtml remarkPlugins={remarkPlugins} rehypePlugins={DOC_REHYPE_PLUGINS} components={components}>
      {doc.markdown}
    </Markdown>
  );
});

export type MarkdownProps = {
  source: string;
  pending?: boolean;
  onCopy?: (text: string) => void;
  image?: PreviewImage;
  onCopyCode?: (text: string) => void;
  referenceMarkers?: string;
};

export default function MarkdownView({ source, pending = false, onCopy, image, onCopyCode, referenceMarkers }: MarkdownProps) {
  const rehypePlugins = useMemo<PluggableList>(() => {
    if (referenceMarkers) return [[rehypeReferences, referenceMarkers], [rehypeKatex, katexOptions]];
    return BASE_REHYPE_PLUGINS;
  }, [referenceMarkers]);

  const components = useMemo<Components>(() => {
    const Image = image;
    return {
      img: ({ alt, src, title }) => Image && typeof src === 'string'
        ? <Image alt={alt || ''} src={src} title={title ?? undefined} />
        : <span className="image-placeholder">[图片{alt ? `：${alt}` : ''}]</span>,
      pre: ({ node, children, ...props }) => {
        if (!onCopyCode) return <pre {...props}>{children}</pre>;
        return <div className="preview-code"><button type="button" onClick={() => onCopyCode(sourceText(node))}>复制代码</button>
          <pre {...props}>{children}</pre></div>;
      },
      a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
      span: ({ node, children, ...props }) => {
        if (props.className?.split(' ').some(name => name === 'katex' || name === 'katex-error')) {
          const latex = mathSource(node) || (props.className.includes('katex-error') ? (node?.children || []).map(child => 'value' in child ? child.value : '').join('') : '');
          return <span className="math-unit"><span {...props}>{children}</span>{latex && onCopy && <button className="copy-math" onClick={() => onCopy(latex)} title="复制此公式的 LaTeX 源码">复制公式</button>}</span>;
        }
        return <span {...props}>{children}</span>;
      },
    };
  }, [image, onCopyCode, onCopy]);

  const prepared = useMemo(() => {
    if (image) {
      return { blocks: splitMarkdownBlocks(source), tail: '' };
    }
    const { markdown, tail } = prepareMarkdown(source, !pending);
    return { blocks: splitMarkdownBlocks(markdown), tail };
  }, [source, pending, image]);

  return <div className="markdown-body">
    {image
      ? prepared.blocks.map((block, index) => (
        <DocumentMarkdownBlock key={index} rawBlock={block} components={components} />
      ))
      : prepared.blocks.map((block, index) => (
        <PlainMarkdownBlock key={index} content={block} rehypePlugins={rehypePlugins} components={components} />
      ))}
    {prepared.tail && <span className="math-pending" title={pending ? '公式尚未闭合，暂显示原文' : '公式未闭合，保留原文'}>{prepared.tail}</span>}
  </div>;
}
