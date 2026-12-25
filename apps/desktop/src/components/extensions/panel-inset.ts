import { useLayoutEffect, type RefObject } from 'react';

/**
 * How far an open extension panel reaches in from the right edge of the window, in pixels.
 * A property on the page rather than state: the cards in that corner are drawn elsewhere
 * in the tree, and only their position depends on it.
 */
export const PANEL_INSET_PROPERTY = '--extension-panel-inset';

/**
 * `right` for something `width` wide in the window's bottom right corner: beside an open
 * panel, which would be covered. In a window too narrow for both, it stays in the window.
 */
export const besidePanel = (width: string): string =>
  `max(1rem, min(calc(1rem + var(${PANEL_INSET_PROPERTY}, 0px)), calc(100vw - ${width} - 1rem)))`;

/** Publish that distance while `ref` is on screen, and take it away with it. */
export function usePanelInset(ref: RefObject<HTMLElement | null>, shown: boolean): void {
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!shown || !panel) return;
    const root = document.documentElement;
    const publish = () => {
      const inset = Math.max(0, window.innerWidth - panel.getBoundingClientRect().left);
      root.style.setProperty(PANEL_INSET_PROPERTY, `${Math.round(inset)}px`);
    };
    publish();
    // The panel moves without changing size when what is beside it opens or closes; the
    // row it stands in then changes width instead.
    const observer = new ResizeObserver(publish);
    observer.observe(panel);
    if (panel.parentElement) observer.observe(panel.parentElement);
    window.addEventListener('resize', publish);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', publish);
      root.style.removeProperty(PANEL_INSET_PROPERTY);
    };
  }, [ref, shown]);
}
