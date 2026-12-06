import {
  ChevronDown16Regular, ChevronUp16Regular, Dismiss16Regular, TextCaseTitle16Regular,
} from '@fluentui/react-icons';
import { useEffect, useRef } from 'react';
import { isImeComposing } from './format';
import './inline-find-bar.css';

type Props = {
  ariaLabel: string;
  placeholder: string;
  classPrefix?: string;
  query: string;
  caseSensitive: boolean;
  matchIndex: number;
  matchCount: number;
  focusSignal: number;
  onQueryChange: (value: string) => void;
  onToggleCase: () => void;
  onStep: (delta: 1 | -1) => void;
  onClose: () => void;
};

export function InlineFindBar({
  ariaLabel,
  placeholder,
  classPrefix,
  query,
  caseSensitive,
  matchIndex,
  matchCount,
  focusSignal,
  onQueryChange,
  onToggleCase,
  onStep,
  onClose,
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [focusSignal]);

  const statusText = !query
    ? ''
    : matchCount === 0
      ? '无匹配'
      : `${matchIndex + 1} / ${matchCount}`;

  const cls = (part: string) =>
    classPrefix ? `inline-find-${part} ${classPrefix}-find-${part}` : `inline-find-${part}`;

  return <div
    className={`${cls('bar')} document-find-panel`}
    role="search"
    aria-label={ariaLabel}
  >
    <input
      ref={inputRef}
      type="search"
      className={cls('input')}
      placeholder={placeholder}
      aria-label="查找关键词"
      value={query}
      onChange={event => onQueryChange(event.target.value)}
      onKeyDown={event => {
        if (isImeComposing(event)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          onStep(event.shiftKey ? -1 : 1);
        }
      }}
    />
    <span className={cls('count')} aria-live="polite">{statusText}</span>
    <button
      type="button"
      className={cls('btn')}
      aria-label="区分大小写"
      title="区分大小写"
      aria-pressed={caseSensitive}
      onClick={onToggleCase}
    >
      <TextCaseTitle16Regular />
    </button>
    <button
      type="button"
      className={cls('btn')}
      aria-label="上一个匹配"
      title="上一个匹配 (Shift+Enter)"
      disabled={matchCount === 0}
      onClick={() => onStep(-1)}
    >
      <ChevronUp16Regular />
    </button>
    <button
      type="button"
      className={cls('btn')}
      aria-label="下一个匹配"
      title="下一个匹配 (Enter)"
      disabled={matchCount === 0}
      onClick={() => onStep(1)}
    >
      <ChevronDown16Regular />
    </button>
    <button
      type="button"
      className={cls('btn')}
      aria-label="关闭查找"
      title="关闭查找 (Esc)"
      onClick={onClose}
    >
      <Dismiss16Regular />
    </button>
  </div>;
}
