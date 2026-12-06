import { useEffect, useState } from 'react';
import { RecoveryDialogShell } from '../ui/RecoveryDialogShell';
import { readTextDraft, type DraftSummary, type TextDraft } from './drafts';

export function DraftRecoveryDialog({ drafts, onRestore, onDiscard, onClose }: {
  drafts: DraftSummary[];
  onRestore: (draft: TextDraft) => Promise<boolean>;
  onDiscard: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [selectedId, setSelectedId] = useState(drafts[0]?.id ?? '');
  const [draft, setDraft] = useState<TextDraft | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [actionError, setActionError] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const selected = drafts.find(item => item.id === selectedId) ?? drafts[0];
  const id = selected?.id ?? '';
  const preview = draft?.meta.id === id ? draft : null;

  useEffect(() => {
    if (!id) return;
    let current = true;
    void readTextDraft(id).then(value => { if (current) setDraft(value); })
      .catch(error => { if (current) setPreviewError(`无法预览草稿：${String(error)}`); });
    return () => { current = false; };
  }, [id]);

  async function restore() {
    if (!preview) return;
    setBusy(true);
    setActionError('');
    try {
      if (await onRestore(preview)) onClose();
      else setActionError('无法恢复此草稿。请检查主窗口的提示后重试。');
    } catch (error) {
      setActionError(String(error));
    } finally { setBusy(false); }
  }

  async function discard() {
    if (!id) return;
    setBusy(true);
    setActionError('');
    try {
      await onDiscard(id);
      setConfirmDiscard(false);
      setPreviewError('');
      setDraft(null);
      if (drafts.length === 1) onClose();
    } catch (error) {
      setActionError(`无法放弃草稿：${String(error)}`);
    } finally { setBusy(false); }
  }

  return <RecoveryDialogShell
    titleId="draft-recovery-title"
    title="恢复文本草稿"
    selectLabel="选择草稿"
    emptyOriginText="未保存到文件"
    items={drafts}
    selectedId={id}
    onSelect={next => { setSelectedId(next); setDraft(null); setPreviewError(''); setActionError(''); }}
    busy={busy}
    confirmDiscard={confirmDiscard}
    onClose={onClose}
    actions={confirmDiscard ? <>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => setConfirmDiscard(false)}>取消放弃</button>
      <button type="button" className="btn-danger" disabled={busy} onClick={() => { void discard(); }}>确认放弃</button>
    </> : <>
      <button type="button" className="btn-danger" disabled={busy} onClick={() => setConfirmDiscard(true)}>放弃此草稿</button>
      <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>稍后</button>
      <button type="button" className="btn-primary" disabled={busy || !preview} onClick={() => { void restore(); }}>恢复草稿</button>
    </>}
  >
    {previewError && <p role="alert">{previewError}</p>}
    {preview ? <>
      <textarea className="draft-preview" aria-label="草稿正文预览" readOnly value={preview.source.slice(0, 12000)} />
      {preview.source.length > 12000 && <p>仅预览前 12,000 个字符，恢复时会保留完整正文。</p>}
      {!!preview.meta.assets.length && <p>包含 {preview.meta.assets.length} 张未保存的图片。</p>}
    </> : !previewError && <p role="status">正在读取草稿…</p>}
    {confirmDiscard && selected && <p>永久放弃“{selected.name}”的这份草稿？</p>}
    {actionError && <p role="alert">{actionError}</p>}
  </RecoveryDialogShell>;
}
