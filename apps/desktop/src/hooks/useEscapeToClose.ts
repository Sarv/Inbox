import { useEffect, useEffectEvent } from 'react';

import { isConfirmDialogOpen, isModalAlertOpen } from '../utils/modal-alert';

/**
 * Close an open popup with Escape, and nothing else with it.
 *
 * Listens on the window in the capture phase, before every other Escape
 * handler, and ends the key there: the same press must not also close the
 * composer under the menu, the open email, or jump to the Inbox. Attached only
 * while the popup is open. A warning or a question that came up over the popup
 * has the key first.
 */
export function useEscapeToClose(open: boolean, onClose: () => void): void {
  const close = useEffectEvent(() => onClose());

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isModalAlertOpen() || isConfirmDialogOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open]);
}
