import { useRef, useState } from 'react';
import type { TextEncoding } from '../text/document';

export type EncodingPromptState = {
  name: string;
  initialEncoding?: TextEncoding;
  reason?: string;
};

type LoadRetryOptions<T> = {
  initial: T;
  getName: (value: T) => string;
  needsEncoding: (value: T) => boolean;
  load: (encoding: TextEncoding) => Promise<T>;
  /** 返回要显示的编码错误字符串；若返回 null 则重新抛出异常终止循环 */
  mapError?: (error: unknown) => string | null;
};

type ReencodeRetryOptions<T> = {
  name: string;
  initialEncoding: TextEncoding;
  reason: string;
  load: (encoding: TextEncoding) => Promise<T>;
  isValid: (value: T) => boolean;
  invalidMessage: string;
  /** 返回要显示的编码错误字符串；若返回 null 则由外部重新抛出（或抛出抛出的错误） */
  mapError?: (error: unknown) => string | null;
};

/**
 * 统一文本、只读预览与表格文件打开/重读时的字符编码交互式选择与重试流程。
 */
export function useEncodingRetry() {
  const [encodingPrompt, setEncodingPrompt] = useState<EncodingPromptState | null>(null);
  const [encodingError, setEncodingError] = useState('');
  const encodingAnswer = useRef<((value: TextEncoding | null) => void) | null>(null);

  function answerEncoding(value: TextEncoding | null) {
    const resolve = encodingAnswer.current;
    encodingAnswer.current = null;
    setEncodingPrompt(null);
    resolve?.(value);
  }

  function selectEncoding(name: string, options?: { initialEncoding?: TextEncoding; reason?: string }) {
    return new Promise<TextEncoding | null>(resolve => {
      encodingAnswer.current = resolve;
      setEncodingPrompt({ name, initialEncoding: options?.initialEncoding, reason: options?.reason });
    });
  }

  async function resolveInitialEncoding<T>({
    initial,
    getName,
    needsEncoding,
    load,
    mapError,
  }: LoadRetryOptions<T>): Promise<T | null> {
    let current = initial;
    setEncodingError('');
    while (needsEncoding(current)) {
      const encoding = await selectEncoding(getName(current));
      if (!encoding) return null;
      try {
        current = await load(encoding);
      } catch (error) {
        if (mapError) {
          const message = mapError(error);
          if (message === null) throw error;
          setEncodingError(message);
        } else {
          setEncodingError(String(error));
        }
      }
    }
    return current;
  }

  async function reencodeWithRetry<T>({
    name,
    initialEncoding,
    reason,
    load,
    isValid,
    invalidMessage,
    mapError,
  }: ReencodeRetryOptions<T>): Promise<{ value: T; encoding: TextEncoding } | null> {
    setEncodingError('');
    let chosen: TextEncoding | null = await selectEncoding(name, { initialEncoding, reason });
    while (chosen) {
      const currentChoice = chosen;
      try {
        const loaded = await load(currentChoice);
        if (!isValid(loaded)) {
          setEncodingError(invalidMessage);
          chosen = await selectEncoding(name, { initialEncoding: currentChoice, reason });
          continue;
        }
        return { value: loaded, encoding: currentChoice };
      } catch (error) {
        if (mapError) {
          const message = mapError(error);
          if (message === null) throw error;
          setEncodingError(message);
        } else {
          setEncodingError(String(error));
        }
        chosen = await selectEncoding(name, { initialEncoding: currentChoice, reason });
      }
    }
    return null;
  }

  return {
    encodingFile: encodingPrompt?.name ?? '',
    encodingPrompt,
    encodingError,
    setEncodingError,
    answerEncoding,
    selectEncoding,
    resolveInitialEncoding,
    reencodeWithRetry,
  };
}
