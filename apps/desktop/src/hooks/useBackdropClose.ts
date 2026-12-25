import { useRef, type MouseEvent } from 'react';

/**
 * Close a dialog when the user clicks beside it, for the element that covers
 * the window behind the dialog: `<div className="fixed inset-0 …" {...backdrop}>`.
 *
 * Only a click that both began and ended on that element counts. A browser
 * reports a drag from a text field to the space beside the dialog (selecting
 * text) as a click on what holds both, which is the backdrop: a plain `onClick`
 * there closes the dialog with everything typed in it.
 *
 * With `keepTyped`, a click beside the dialog stops closing it once the user has
 * typed or chosen something in it; its Close button and Escape still do. For a
 * form that is lost when it closes.
 */
export function useBackdropClose(onClose: () => void, { keepTyped = false }: { keepTyped?: boolean } = {}) {
  const pressedHere = useRef(false);
  const typed = useRef(false);

  return {
    onMouseDown: (event: MouseEvent) => { pressedHere.current = event.target === event.currentTarget; },
    onClick: (event: MouseEvent) => {
      const began = pressedHere.current;
      pressedHere.current = false;
      if (!began || event.target !== event.currentTarget || (keepTyped && typed.current)) return;
      onClose();
    },
    onInput: () => { typed.current = true; },
  };
}
