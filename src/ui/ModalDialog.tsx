import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DialogHeading } from './DialogHeading';
import { displayPath } from './display-path';
import type { PdfDraft } from '../reader/pdfDrafts';
import { readTextDraft, type DraftSummary, type TextDraft } from '../text/drafts';

export function ModalDialog({
  open = true,
  className,
  titleId,
  title,
  ariaLabel,
  busy = false,
  closeLabel,
  onClose,
  children,
}: {
  open?: boolean;
  className?: string;
  titleId?: string;
  title?: ReactNode;
  ariaLabel?: string;
  busy?: boolean;
  closeLabel?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (open && !el?.open) el?.showModal();
    if (!open && el?.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={title ? titleId : undefined}
      aria-label={!title ? ariaLabel : undefined}
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
    >
      {title && titleId && <DialogHeading id={titleId} onClose={onClose} busy={busy} closeLabel={closeLabel}>{title}</DialogHeading>}
      {children}
    </dialog>
  );
}

export type RecoveryItem = { id: string; name: string; path: string; updated: number };

function RecoveryShell<T extends RecoveryItem>({
  titleId, title, selectLabel, emptyOriginText, items, selectedId, onSelect, busy, confirmDiscard, onClose, children, actions,
}: {
  titleId: string; title: string; selectLabel: string; emptyOriginText: string;
  items: T[]; selectedId: string; onSelect: (id: string) => void;
  busy: boolean; confirmDiscard: boolean; onClose: () => void; children: ReactNode; actions: ReactNode;
}) {
  const selected = items.find(item => item.id === selectedId) ?? items[0];
  return (
    <ModalDialog className="unsaved-dialog draft-recovery" titleId={titleId} title={title} busy={busy} onClose={onClose}>
      {selected && <>
        <label className="draft-select">
          {selectLabel}
          <select value={selected.id} disabled={busy || confirmDiscard} onChange={e => { if (e.target.value !== selected.id) onSelect(e.target.value); }}>
            {items.map(item => <option key={item.id} value={item.id}>{item.name} · {new Date(item.updated).toLocaleString()}</option>)}
          </select>
        </label>
        <p className="draft-origin">{displayPath(selected.path) || emptyOriginText}</p>
        {children}
        <div className="dialog-actions">{actions}</div>
      </>}
    </ModalDialog>
  );
}

export function PdfRecoveryDialog({ drafts, onRestore, onDiscard, onClose }: {
  drafts: PdfDraft[]; onRestore: (id: string) => Promise<boolean>; onDiscard: (id: string) => Promise<void>; onClose: () => void;
}) {
  const [selected, setSelected] = useState(drafts[0]?.id ?? '');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draft = drafts.find(item => item.id === selected) ?? drafts[0];

  async function finish(discard: boolean) {
    if (!draft) return;
    setBusy(true); setError('');
    try {
      if (discard) { await onDiscard(draft.id); setConfirm(false); if (drafts.length === 1) onClose(); }
      else if (await onRestore(draft.id)) onClose();
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }

  return (
    <RecoveryShell titleId="pdf-recovery-title" title="恢复 PDF 批注" selectLabel="选择批注快照" emptyOriginText="原文来自临时标签"
      items={drafts} selectedId={draft?.id ?? ''} onSelect={next => { setSelected(next); setError(''); }}
      busy={busy} confirmDiscard={confirm} onClose={onClose}
      actions={<>
        <button type="button" className="btn-danger" disabled={busy} onClick={() => confirm ? void finish(true) : setConfirm(true)}>{confirm ? '确认放弃' : '放弃此快照'}</button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => confirm ? setConfirm(false) : onClose()}>{confirm ? '取消放弃' : '稍后'}</button>
        {!confirm && <button type="button" className="btn-primary" disabled={busy} onClick={() => { void finish(false); }}>导出并打开副本</button>}
      </>}>
      <p>{confirm ? '永久放弃这份批注快照？' : '选择保存位置后，PDFreader 会打开带批注的副本。'}</p>
      {error && <p role="alert">{error}</p>}
    </RecoveryShell>
  );
}

export function DraftRecoveryDialog({ drafts, onRestore, onDiscard, onClose }: {
  drafts: DraftSummary[]; onRestore: (draft: TextDraft) => Promise<boolean>; onDiscard: (id: string) => Promise<void>; onClose: () => void;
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
    void readTextDraft(id).then(v => { if (current) setDraft(v); }).catch(e => { if (current) setPreviewError(`无法预览草稿：${String(e)}`); });
    return () => { current = false; };
  }, [id]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setActionError('');
    try { await action(); } catch (e) { setActionError(String(e)); } finally { setBusy(false); }
  }

  return (
    <RecoveryShell titleId="draft-recovery-title" title="恢复文本草稿" selectLabel="选择草稿" emptyOriginText="未保存到文件"
      items={drafts} selectedId={id} onSelect={next => { setSelectedId(next); setDraft(null); setPreviewError(''); setActionError(''); }}
      busy={busy} confirmDiscard={confirmDiscard} onClose={onClose}
      actions={confirmDiscard ? <>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => setConfirmDiscard(false)}>取消放弃</button>
        <button type="button" className="btn-danger" disabled={busy} onClick={() => {
          void run(async () => {
            if (!id) return;
            try { await onDiscard(id); } catch (e) { throw `无法放弃草稿：${String(e)}`; }
            setConfirmDiscard(false); setPreviewError(''); setDraft(null);
            if (drafts.length === 1) onClose();
          });
        }}>确认放弃</button>
      </> : <>
        <button type="button" className="btn-danger" disabled={busy} onClick={() => setConfirmDiscard(true)}>放弃此草稿</button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>稍后</button>
        <button type="button" className="btn-primary" disabled={busy || !preview} onClick={() => {
          void run(async () => {
            if (!preview) return;
            if (await onRestore(preview)) onClose();
            else setActionError('无法恢复此草稿。请检查主窗口的提示后重试。');
          });
        }}>恢复草稿</button>
      </>}>
      {previewError && <p role="alert">{previewError}</p>}
      {preview ? <>
        <textarea className="draft-preview" aria-label="草稿正文预览" readOnly value={preview.source.slice(0, 12000)} />
        {preview.source.length > 12000 && <p>仅预览前 12,000 个字符，恢复时会保留完整正文。</p>}
        {!!preview.meta.assets.length && <p>包含 {preview.meta.assets.length} 张未保存的图片。</p>}
      </> : !previewError && <p role="status">正在读取草稿…</p>}
      {confirmDiscard && selected && <p>永久放弃“{selected.name}”的这份草稿？</p>}
      {actionError && <p role="alert">{actionError}</p>}
    </RecoveryShell>
  );
}
