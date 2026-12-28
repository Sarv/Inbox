import { useEffect, useEffectEvent, type RefObject } from 'react';

import { isModalAlertOpen } from '../utils/modal-alert';

/** Places whose keys are their own: a field, and another dialog. */
export const OWN_KEYS = 'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]';

/**
 * Close an open panel with Escape although the focus is not in it any more: a
 * press beside it, or a button that is gone, takes the focus away, and the panel
 * itself hears nothing then. Escape inside the panel stays the panel's own, so
 * what is open in it closes first.
 */
export function useEscapeOutsidePanel(panel: RefObject<HTMLElement | null>, open: boolean, onClose: () => void): void {
  const close = useEffectEvent(() => onClose());

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isModalAlertOpen()) return;
      const { target } = event;
      if (target instanceof Element && (panel.current?.contains(target) || target.closest(OWN_KEYS))) return;
      // The same press must not also leave the page behind the panel.
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, panel]);
}
