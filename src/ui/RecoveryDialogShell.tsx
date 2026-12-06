import { useEffect, useRef, type ReactNode } from 'react';
import { DialogHeading } from './DialogHeading';
import { displayPath } from './display-path';

export type RecoveryItem = { id: string; name: string; path: string; updated: number };

type Props<T extends RecoveryItem> = {
  titleId: string;
  title: string;
  selectLabel: string;
  emptyOriginText: string;
  items: T[];
  selectedId: string;
  onSelect: (id: string) => void;
  busy: boolean;
  confirmDiscard: boolean;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
};

export function RecoveryDialogShell<T extends RecoveryItem>({
  titleId,
  title,
  selectLabel,
  emptyOriginText,
  items,
  selectedId,
  onSelect,
  busy,
  confirmDiscard,
  onClose,
  children,
  actions,
}: Props<T>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = items.find(item => item.id === selectedId) ?? items[0];

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="unsaved-dialog draft-recovery"
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <DialogHeading id={titleId} onClose={onClose} busy={busy}>{title}</DialogHeading>
      {selected && (
        <>
          <label className="draft-select">
            {selectLabel}
            <select
              value={selected.id}
              disabled={busy || confirmDiscard}
              onChange={event => {
                if (event.target.value !== selected.id) onSelect(event.target.value);
              }}
            >
              {items.map(item => (
                <option key={item.id} value={item.id}>
                  {item.name} · {new Date(item.updated).toLocaleString()}
                </option>
              ))}
            </select>
          </label>
          <p className="draft-origin">{displayPath(selected.path) || emptyOriginText}</p>
          {children}
          <div className="dialog-actions">{actions}</div>
        </>
      )}
    </dialog>
  );
}
