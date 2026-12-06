import { useState } from 'react';
import { RecoveryDialogShell } from '../ui/RecoveryDialogShell';
import type { PdfDraft } from './pdfDrafts';

export function PdfRecoveryDialog({ drafts, onRestore, onDiscard, onClose }: {
  drafts: PdfDraft[];
  onRestore: (id: string) => Promise<boolean>;
  onDiscard: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(drafts[0]?.id ?? '');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draft = drafts.find(item => item.id === selected) ?? drafts[0];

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
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }

  return <RecoveryDialogShell
    titleId="pdf-recovery-title"
    title="恢复 PDF 批注"
    selectLabel="选择批注快照"
    emptyOriginText="原文来自临时标签"
    items={drafts}
    selectedId={draft?.id ?? ''}
    onSelect={next => { setSelected(next); setError(''); }}
    busy={busy}
    confirmDiscard={confirm}
    onClose={onClose}
    actions={<>
      <button type="button" className="btn-danger" disabled={busy} onClick={() => confirm ? void finish(true) : setConfirm(true)}>
        {confirm ? '确认放弃' : '放弃此快照'}
      </button>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => confirm ? setConfirm(false) : onClose()}>
        {confirm ? '取消放弃' : '稍后'}
      </button>
      {!confirm && <button type="button" className="btn-primary" disabled={busy} onClick={() => { void finish(false); }}>导出并打开副本</button>}
    </>}
  >
    <p>{confirm ? '永久放弃这份批注快照？' : '选择保存位置后，PDFreader 会打开带批注的副本。'}</p>
    {error && <p role="alert">{error}</p>}
  </RecoveryDialogShell>;
}
