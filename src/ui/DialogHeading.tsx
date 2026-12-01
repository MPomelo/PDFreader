import { Dismiss20Regular } from '@fluentui/react-icons';
import type { ReactNode } from 'react';

export function DialogHeading({ id, children, onClose, closeLabel, busy }: {
  id: string; children: ReactNode; onClose: () => void; closeLabel?: string; busy?: boolean;
}) {
  return <header className="dialog-heading">
    <h2 id={id}>{children}</h2>
    <button type="button" aria-label={closeLabel ?? '关闭对话框'} title={closeLabel ?? '关闭对话框'}
      disabled={busy} onClick={onClose}><Dismiss20Regular /></button>
  </header>;
}
