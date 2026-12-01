import { useEffect, useRef, useState } from 'react';
import { displayPath } from '../ui/display-path';
import type { PdfDraft } from './pdfDrafts';

export function PdfRecoveryDialog({ drafts, onRestore, onDiscard, onClose }: {
  drafts: PdfDraft[];
  onRestore: (id: string) => Promise<boolean>;
  onDiscard: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(drafts[0]?.id);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draft = drafts.find(item => item.id === selected) ?? drafts[0];
  useEffect(() => { dialog.current?.showModal(); }, []);

  async function finish(discard: boolean) {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      if (discard) {
        await onDiscard(draft.id);
        setConfirm(false);
        if (drafts.length === 1) onClose();
      } else if (await onRestore(draft.id)) onClose();
    } catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="unsaved-dialog draft-recovery" aria-labelledby="pdf-recovery-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <DialogHeading id="pdf-recovery-title" onClose={onClose} busy={busy}>恢复 PDF 批注</DialogHeading>
    {draft && <>
      <label className="draft-select">选择批注快照
        <select value={draft.id} disabled={busy || confirm} onChange={event => { setSelected(event.target.value); setError(''); }}>
          {drafts.map(item => <option value={item.id} key={item.id}>{item.name} · {new Date(item.updated).toLocaleString()}</option>)}
        </select>
      </label>
      <p className="draft-origin">{displayPath(draft.path) || '原文来自临时标签'}</p>
      <p>{confirm ? '永久放弃这份批注快照？' : '选择保存位置后，PDFreader 会打开带批注的副本。'}</p>
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="btn-danger" disabled={busy} onClick={() => confirm ? void finish(true) : setConfirm(true)}>
          {confirm ? '确认放弃' : '放弃此快照'}
        </button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => confirm ? setConfirm(false) : onClose()}>
          {confirm ? '取消放弃' : '稍后'}
        </button>
        {!confirm && <button type="button" className="btn-primary" disabled={busy} onClick={() => { void finish(false); }}>导出并打开副本</button>}
      </div>
    </>}
  </dialog>;
}
import { DialogHeading } from '../ui/DialogHeading';
