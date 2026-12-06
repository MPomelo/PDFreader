import { useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import type { Material } from './model';
import { ModalDialog } from '../ui/ModalDialog';

export function MaterialSourceDialog({ material, reason, onChoose, onClose }: {
  material: Material; reason: string; onChoose: () => Promise<void>; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  async function choose() {
    setBusy(true);
    try { await onChoose(); } finally { setBusy(false); }
  }
  return (
    <ModalDialog className="unsaved-dialog chat-source-dialog" titleId="chat-source-title" title="引用原文暂不可定位" busy={busy} onClose={onClose}>
      <p className="chat-source-name">{material.name}</p>
      <p role="status">{reason}</p>
      <label>发送时的原文片段<textarea aria-label="发送时的原文片段" readOnly value={material.text} /></label>
      <div className="dialog-actions">
        <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>关闭</button>
        {isTauri() && <button type="button" className="btn-primary" onClick={() => { void choose(); }} disabled={busy}>重新选择原文</button>}
      </div>
    </ModalDialog>
  );
}
