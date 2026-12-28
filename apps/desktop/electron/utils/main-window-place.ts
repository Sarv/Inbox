import type { BrowserWindow } from 'electron';

/**
 * The main window opens where it was: its size, its place, maximized or full screen.
 * Electron keeps that itself, under the window's name, in the profile folder. It
 * moves a window whose screen is gone onto one that is there. The width, height and
 * centre given beside this are for the very first start.
 */
export const MAIN_WINDOW_PLACE = { name: 'main', windowStatePersistence: true } as const;

let replacing = false;

/** True while the old window goes and the next is not there yet: the app is not being closed. */
export const isReplacingMainWindow = (): boolean => replacing;

/**
 * Destroy what is left of a crashed main window before the next one is made. Two
 * windows cannot have one name: creating the second would throw, and the user would
 * be left with the dead one.
 */
export function removeOldMainWindow(window: Pick<BrowserWindow, 'isDestroyed' | 'destroy'> | null): void {
  if (!window || window.isDestroyed()) return;
  replacing = true;
  try {
    window.destroy();
  } finally {
    replacing = false;
  }
}
