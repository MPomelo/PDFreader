import { useEffect, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import type { Material } from './model';

export function MaterialSourceDialog({ material, reason, onChoose, onClose }: {
  material: Material;
  reason: string;
  onChoose: () => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);

  async function choose() {
    setBusy(true);
    try { await onChoose(); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="unsaved-dialog chat-source-dialog" aria-labelledby="chat-source-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <DialogHeading id="chat-source-title" onClose={onClose} busy={busy}>引用原文暂不可定位</DialogHeading>
    <p className="chat-source-name">{material.name}</p>
    <p role="status">{reason}</p>
    <label>发送时的原文片段<textarea aria-label="发送时的原文片段" readOnly value={material.text} /></label>
    <div className="dialog-actions">
      <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>关闭</button>
      {isTauri() && <button type="button" className="btn-primary" onClick={() => { void choose(); }} disabled={busy}>重新选择原文</button>}
    </div>
  </dialog>;
}
import { DialogHeading } from '../ui/DialogHeading';
