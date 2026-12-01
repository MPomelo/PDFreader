import { useEffect, useId, useRef, useState } from 'react';
import { Copy20Regular, ArrowClockwise20Regular, NoteAdd20Regular, Code20Regular, ChevronRight16Regular, MoreHorizontal20Regular } from '@fluentui/react-icons';
import { CommandMenu } from '../ui/CommandMenu';
import { Disclosure } from '../ui/Disclosure';
import type { DisplayResult } from './client';
import { MarkdownRenderer } from './MarkdownRenderer';
import { plainText } from './markdown';

export type ResultExpansion = { original?: boolean; source?: boolean };

export function TranslationOutput({ result, copy, retry, disabled, saveNote, showMetadata = false, showOriginal = false,
  expansion, onExpansionChange }: {
  result: DisplayResult;
  copy: (value: string) => void | Promise<boolean>;
  retry: () => void;
  disabled: boolean;
  saveNote?: () => void;
  showMetadata?: boolean;
  showOriginal?: boolean;
  expansion?: ResultExpansion;
  onExpansionChange?: (expansion: ResultExpansion) => void;
}) {
  const [localExpansion, setLocalExpansion] = useState<ResultExpansion>({});
  const expanded = expansion ?? localExpansion;
  const changeExpansion = onExpansionChange ?? setLocalExpansion;
  const originalOpen = expanded.original ?? showOriginal;
  const sourceOpen = expanded.source ?? false;
  const originalId = useId();
  const sourceId = useId();
  const actions = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  async function copyResult(value: string) {
    if ((await copy(value)) === false) return;
    clearTimeout(copiedTimer.current);
    setCopied(true);
    copiedTimer.current = setTimeout(() => setCopied(false), 2000);
  }

  const finished = result.outcome === 'complete';
  const plain = result.response.outputFormat === 'plain';
  const statusLabel = finished
    ? '已完成'
    : result.outcome === 'streaming'
      ? '接收中'
      : result.outcome === 'cancelled'
        ? '已取消 · 内容未完成'
        : '已中断 · 内容未完成';
  const usage = result.response.usage;
  const metadata = <p className="muted">{[
    result.service, result.response.model,
    result.response.detectedLanguage && `检测到 ${result.response.detectedLanguage}`,
    result.response.billedCharacters != null && `计费字符 ${result.response.billedCharacters}`,
    finished && Number.isFinite(result.response.elapsedMs) && `${(result.response.elapsedMs / 1000).toFixed(1)} 秒`,
    usage?.total_tokens != null ? `${usage.total_tokens} tokens` : [
      usage?.prompt_tokens != null && `输入 ${usage.prompt_tokens} tokens`,
      usage?.completion_tokens != null && `输出 ${usage.completion_tokens} tokens`,
    ].filter(Boolean).join(' · '),
  ].filter(Boolean).join(' · ')}</p>;

  return <section className="translation-result" aria-label="翻译结果">
    <div className="result-header">
      <div className="result-state">
        <span className={`stream-status ${finished ? '' : 'stream-incomplete'}`} role="status">{statusLabel}</span>
        {result.page > 0 && !result.test && <span className="result-page">第 {result.page} 页</span>}
        {result.cached && <span className="cache-badge" title="来自本地缓存，重译会请求新结果">缓存</span>}
      </div>
      <button
        type="button"
        className="disclosure-label result-original-toggle"
        aria-expanded={originalOpen} aria-controls={originalId}
        onClick={() => changeExpansion({ ...expanded, original: !originalOpen })}
      >
        <ChevronRight16Regular aria-hidden="true" />
        原文
      </button>
    </div>
    <p id={originalId} hidden={!originalOpen} className="selection result-original-body">{result.original}</p>
    {result.response.reasoning && (
      <Disclosure className="thinking" label="思考" title="思考内容不计入译文">
        <pre>{result.response.reasoning}</pre>
      </Disclosure>
    )}
    {plain ? <div className="translation-plain-text">{result.response.text}</div>
      : <MarkdownRenderer source={result.response.text} pending={!finished} onCopy={copy} />}
    <div className="result-actions" ref={actions}>
      <button type="button" className="btn-soft result-copy" data-incomplete={!finished}
        aria-label={copied ? '已复制' : finished ? '复制纯文本' : '复制当前文本（未完成）'}
        title={finished ? '复制纯文本' : '复制当前文本（未完成）'} disabled={!result.response.text}
        onClick={() => { void copyResult(plain ? result.response.text : plainText(result.response.text)); }}>
        <Copy20Regular /><span aria-live="polite">{copied ? '已复制' : finished ? '复制' : '复制未完成文本'}</span>
      </button>
      {finished && !result.test && saveNote && (
        <button type="button" aria-label="保存为笔记" title="保存为笔记" onClick={saveNote}>
          <NoteAdd20Regular />保存笔记
        </button>
      )}
      <CommandMenu label="更多译文操作" trigger={<MoreHorizontal20Regular />}>
        {!plain && <button type="button" disabled={!result.response.text} onClick={() => copy(result.response.text)}>
          <Copy20Regular />{finished ? '复制 Markdown / LaTeX' : '复制未完成的 Markdown / LaTeX'}
        </button>}
        {!plain && <button type="button" aria-expanded={sourceOpen} aria-controls={sourceId} disabled={!result.response.text}
          onClick={() => changeExpansion({ ...expanded, source: !sourceOpen })}>
          <Code20Regular />{sourceOpen ? '收起源码' : '查看源码'}
        </button>}
        <button type="button" aria-label="重新翻译" title="重新翻译，绕过缓存" disabled={disabled} onClick={retry}>
          <ArrowClockwise20Regular />重译
        </button>
      </CommandMenu>
    </div>
    <div className="result-footer-meta">
      {showMetadata ? metadata : <Disclosure className="result-details" label="详情">{metadata}</Disclosure>}
      {!plain && sourceOpen && <button type="button" className="disclosure-label result-source-toggle" aria-expanded="true" aria-controls={sourceId}
        onClick={() => {
          actions.current?.querySelector<HTMLButtonElement>('.command-trigger')?.focus();
          changeExpansion({ ...expanded, source: false });
        }}>
        <ChevronRight16Regular aria-hidden="true" />源码
      </button>}
      {!plain && <div id={sourceId} hidden={!sourceOpen}>
        <textarea className="translation-source" rows={7} readOnly value={result.response.text} aria-label="译文 Markdown 与 LaTeX 源码" />
      </div>}
    </div>
  </section>;
}
