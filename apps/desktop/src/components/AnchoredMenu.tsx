import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useClickAway } from '../hooks/useClickAway';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { usePlacedMenu } from '../hooks/usePlacedMenu';

interface AnchoredMenuProps {
  /** What the menu is, for a screen reader. */
  label: string;
  onClose: () => void;
  width: number;
  /** About as tall as the menu gets: with less room under the button it opens upward. */
  height: number;
  /** The edge the menu shares with its button. */
  edge?: 'left' | 'right';
  /** A dialog the menu opened lies over it: a click or Escape there is not one for the menu. */
  held?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * An open menu at its button. Put it beside the button, in a box around both.
 *
 * It is drawn over the page, so no scrolling list or sidebar cuts it off, and
 * kept inside the window: upward when there is no room below, never taller than
 * the room there is (it scrolls, or a list in it with `min-h-0`). It moves with
 * the button while something scrolls, and closes on Escape and on a click
 * elsewhere. While it is open the mail keys rest (`isPopupOpen`).
 */
export function AnchoredMenu({ label, onClose, width, height, edge = 'right', held = false, className = '', children }: AnchoredMenuProps) {
  const anchorRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const style = usePlacedMenu(menuRef, { open: true, anchor: () => anchorRef.current?.getBoundingClientRect(), width, height, edge });
  // Read before anything in the menu can take the focus (a filter box does).
  const [cameFrom] = useState(() => document.activeElement);

  useEscapeToClose(!held, onClose);
  useClickAway([anchorRef, menuRef], !held, onClose);

  // The keyboard goes into the menu with it, and back to where it was.
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu?.contains(document.activeElement)) menu?.focus({ preventScroll: true });
    return () => {
      // Not when something else has taken the focus since.
      if (document.activeElement === document.body && cameFrom instanceof HTMLElement) cameFrom.focus({ preventScroll: true });
    };
  }, [cameFrom]);

  return (
    <>
      <span hidden ref={(mark) => { anchorRef.current = mark?.parentElement ?? null; }} />
      {createPortal(
        // To React it is still inside the button's row: a click on its empty space is not one on the row.
        <div
          ref={menuRef}
          role="dialog"
          tabIndex={-1}
          aria-label={label}
          style={{ ...style, width }}
          onClick={(event) => event.stopPropagation()}
          className={`fixed z-[100] overflow-y-auto focus:outline-none border border-border shadow-lg ${className}`}
        >
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}
