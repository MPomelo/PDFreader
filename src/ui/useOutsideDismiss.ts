import { useEffect } from 'react';

export function useOutsideDismiss(
  getContainer: () => Node | null | undefined,
  open: boolean,
  onDismiss: () => void,
) {
  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (!getContainer()?.contains(event.target as Node)) onDismiss();
    }
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [getContainer, open, onDismiss]);
}
