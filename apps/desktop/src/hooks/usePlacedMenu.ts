import { useEffectEvent, useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

import { currentViewport, placeMenu } from '../utils/menu-placement';

/** Before it is placed. */
const NOWHERE: CSSProperties = { top: -9999, left: -9999 };

interface PlacedMenuOptions {
  open: boolean;
  /** The box on the page the menu stands at, asked for each time it is placed; null keeps it where it is. */
  anchor: () => DOMRect | null | undefined;
  width: number;
  /** About as tall as the menu gets: with less room under the box it opens upward. */
  height: number;
  /** The edge the menu shares with the box. */
  edge: 'left' | 'right';
  /** Anything that can move the box without a scroll (the text the user types): placed again when it changes. */
  moved?: unknown;
}

/**
 * Where a menu drawn over the page (`position: fixed`) stands beside its anchor,
 * kept inside the window (`placeMenu`). It moves with the anchor while something
 * other than the menu itself scrolls, and when the window changes its size.
 */
export function usePlacedMenu(menuRef: RefObject<HTMLElement | null>, { open, anchor, width, height, edge, moved }: PlacedMenuOptions): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>(NOWHERE);
  const place = useEffectEvent(() => {
    const rect = anchor();
    if (rect) setStyle(placeMenu({ kind: 'rect', rect, edge }, currentViewport(), width, height));
  });

  useLayoutEffect(() => { if (open) place(); }, [open, width, height, edge, moved]);

  useLayoutEffect(() => {
    if (!open) return;
    const onResize = () => place();
    const onScroll = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) place();
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [open, menuRef]);

  return style;
}
