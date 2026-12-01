import { useEffect, useState } from 'react';
import { ArrowUndo16Regular, Checkmark16Regular } from '@fluentui/react-icons';
import type { InkStyle } from '../reader/ReaderAdapter';

const colors = [['黑色', '#23262b'], ['蓝色', '#1e55a3'], ['青绿', '#066353'], ['红色', '#b63836'], ['紫色', '#6842b5']];

export function InkToolbar({ style, busy, undo, onChange, onUndo, onDone }: {
  style: InkStyle; busy: boolean; undo: boolean; onChange: (value: InkStyle) => void; onUndo: () => void; onDone: () => void;
}) {
  const [draft, setDraft] = useState(style);
  useEffect(() => { setDraft(style); }, [style.color, style.width, style.opacity]);
  const change = (next: Partial<InkStyle>) => {
    const value = { ...draft, ...next };
    setDraft(value);
    onChange(value);
  };
  return <div className="ink-toolbar" role="toolbar" aria-label="画笔参数">
    <div className="ink-swatches" role="group" aria-label="画笔颜色">
      {colors.map(([name, color]) => <button key={color} type="button" title={name} aria-label={name} disabled={busy}
        aria-pressed={draft.color === color} onClick={() => change({ color })}><i style={{ background: color }} /></button>)}
      <input type="color" aria-label="自定义画笔颜色" title="自定义画笔颜色" value={draft.color} disabled={busy}
        onChange={event => change({ color: event.target.value })} />
    </div>
    <label>线宽<input type="range" min={1} max={12} value={draft.width} disabled={busy}
      onChange={event => change({ width: event.target.valueAsNumber })} /><output>{draft.width} px</output></label>
    <label>不透明度<input type="range" min={20} max={100} value={Math.round(draft.opacity * 100)} disabled={busy}
      onChange={event => change({ opacity: event.target.valueAsNumber / 100 })} /><output>{Math.round(draft.opacity * 100)}%</output></label>
    <button type="button" disabled={busy || !undo} onClick={onUndo}><ArrowUndo16Regular />撤销</button>
    <button type="button" className="btn-soft" disabled={busy} onClick={onDone}><Checkmark16Regular />完成</button>
  </div>;
}
