import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import type { ReaderAdapter } from './ReaderAdapter';
import { binaryCommand } from './pdfDrafts';
import { WebTranslationMenu, copyAndOpenTranslator } from '../translation/WebTranslationMenu';
import type { WebTranslator } from '../translation/presets';

type Languages = { languages: [string, string][]; max_dimension: number };

export interface OcrRasterSource {
  subtitle: string;
  title?: string;
  raster: (maxDimension: number, id: string) => Promise<{ pixels: Uint8Array; width: number; height: number }>;
  cancelRaster?: (id: string) => void;
}

export function OcrDialog({ page, name, pane, source, onClose, onTranslate, onAsk }: {
  page?: number; name: string; pane?: ReaderAdapter; source?: OcrRasterSource; onClose: () => void;
  onTranslate: (text: string) => void; onAsk: (text: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const current = useRef('');
  const [options, setOptions] = useState<Languages | null>(null);
  const [language, setLanguage] = useState('');
  const [split, setSplit] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    dialog.current?.showModal();
    let mounted = true;
    void invoke<Languages>('ocr_languages').then(value => {
      if (!mounted) return;
      setOptions(value);
      const prefix = navigator.language.split('-')[0].toLowerCase();
      const preferred = value.languages.find(([tag]) => tag.toLowerCase() === navigator.language.toLowerCase())
        ?? value.languages.find(([tag]) => tag.toLowerCase().split('-')[0] === prefix) ?? value.languages[0];
      setLanguage(preferred?.[0] ?? '');
      if (!preferred) setError('没有可用的 OCR 语言。请在 Windows 的语言设置中安装对应语言的光学字符识别组件。');
    }).catch(reason => { if (mounted) setError(String(reason)); });
    return () => {
      mounted = false;
      if (current.current) {
        if (source) source.cancelRaster?.(current.current);
        else pane?.cancelRaster(current.current);
        void invoke('ocr_cancel', { id: current.current }).catch(() => {});
      }
      current.current = '';
    };
  }, [pane, source]);

  function cancel() {
    if (current.current) {
      if (source) source.cancelRaster?.(current.current);
      else pane?.cancelRaster(current.current);
      void invoke('ocr_cancel', { id: current.current }).catch(() => {});
    }
    current.current = '';
    setBusy(false);
    setStatus('已取消。');
  }

  async function recognize() {
    if (!options || !language || current.current) return;
    const id = current.current = crypto.randomUUID();
    setBusy(true);
    setError('');
    setStatus(source ? '正在本机识别图片文字…' : '正在本机识别当前页…');
    try {
      const { pixels, width, height } = source
        ? await source.raster(options.max_dimension, id)
        : await pane!.raster(page ?? 1, options.max_dimension, id);
      if (current.current !== id) return;
      const result = await binaryCommand<string>('ocr_recognize', pixels, { id, width, height, language, split });
      if (current.current !== id) return;
      setText(result);
      setStatus(result.trim() ? '识别完成，可先校对文字。' : '未识别到文字。');
    } catch (reason) {
      if (current.current === id) { setStatus(''); setError(String(reason)); }
    } finally {
      if (current.current === id) { current.current = ''; setBusy(false); }
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('已复制。');
    } catch { setError('复制失败，可在校对框中选中文字后手动复制。'); }
  }

  async function openWebTranslator(service: WebTranslator) {
    if (busy || !text.trim()) return;
    setError('');
    try {
      await copyAndOpenTranslator(text.trim(), service);
      setStatus('校对后的文字已复制，请在翻译网页粘贴。');
    } catch (reason) { setError(String(reason)); }
  }

  function useText(limit: number, action: (text: string) => void) {
    const value = text.trim();
    if (new TextEncoder().encode(value).length > limit) {
      setError('文字超过此操作的长度限制，请删减后重试。');
      return;
    }
    action(value);
    onClose();
  }

  return <dialog ref={dialog} className="unsaved-dialog draft-recovery pdf-ocr" aria-labelledby="ocr-title"
    onCancel={event => { event.preventDefault(); if (busy) cancel(); else onClose(); }}>
    <DialogHeading id="ocr-title" onClose={busy ? cancel : onClose} closeLabel={busy ? '停止当前识别' : '关闭识别窗口'}>{source?.title ?? '离线识别当前页'}</DialogHeading>
    <p className="draft-origin">{source ? source.subtitle : `${name} · 第 ${page ?? 1} 页`}</p>
    <div className="ocr-options">
      <label>识别语言 <select value={language} disabled={busy || !options?.languages.length} onChange={event => setLanguage(event.target.value)}>
        {options?.languages.map(([tag, label]) => <option key={tag} value={tag}>{label}</option>)}
      </select></label>
      <label><input type="checkbox" checked={split} disabled={busy} onChange={event => setSplit(event.target.checked)} /> 双栏（先左后右）</label>
      <button className="btn-primary" type="button" disabled={!language || busy} onClick={() => { void recognize(); }}>开始识别</button>
    </div>
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
    <label className="draft-select">校对识别结果
      <textarea className="draft-preview" value={text} spellCheck={false} readOnly={busy} onChange={event => setText(event.target.value)} />
    </label>
    <div className="dialog-actions">
      <button className="btn-secondary" type="button" onClick={busy ? cancel : onClose}>{busy ? '取消识别' : '关闭'}</button>
      <button className="btn-soft" type="button" disabled={busy || !text.trim()} onClick={() => { void copy(); }}>复制</button>
      <button className="btn-secondary" type="button" disabled={busy || !text.trim()} onClick={() => useText(40000, onTranslate)}>翻译</button>
      <WebTranslationMenu disabled={busy || !text.trim()} onOpen={service => void openWebTranslator(service)} />
      <button className="btn-secondary" type="button" disabled={busy || !text.trim()} onClick={() => useText(32000, onAsk)}>加入问答</button>
    </div>
  </dialog>;
}
import { DialogHeading } from '../ui/DialogHeading';
