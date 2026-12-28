import { describe, expect, it, vi } from 'vitest';

import { isReplacingMainWindow, MAIN_WINDOW_PLACE, removeOldMainWindow } from '../../../../electron/utils/main-window-place';

// What breaks if this file fails: the window opens in the middle of the screen at its
// first size every time, or a window that crashed cannot be replaced.

describe('the place of the main window', () => {
  // Without the name Electron keeps nothing, and says so only in its own log.
  it('is kept by Electron, under a name', () => {
    expect(MAIN_WINDOW_PLACE).toEqual({ name: 'main', windowStatePersistence: true });
  });
});

describe('replacing a crashed window', () => {
  // Breaks: on Windows and Linux the app quits when its last window goes, here in the
  // moment before the next one is made.
  it('destroys the old one, and says meanwhile that the app is not being closed', () => {
    let during = false;
    const old = { isDestroyed: () => false, destroy: vi.fn(() => { during = isReplacingMainWindow(); }) };
    removeOldMainWindow(old);
    expect(old.destroy).toHaveBeenCalledOnce();
    expect([during, isReplacingMainWindow()]).toEqual([true, false]);
  });

  it('has nothing to do without one, or with one that is gone', () => {
    const gone = { isDestroyed: () => true, destroy: vi.fn() };
    removeOldMainWindow(null);
    removeOldMainWindow(gone);
    expect(gone.destroy).not.toHaveBeenCalled();
  });

  // Breaks: after one failure the app never quits with its last window again.
  it('is over also when that failed', () => {
    expect(() => removeOldMainWindow({ isDestroyed: () => false, destroy: () => { throw new Error('x'); } })).toThrow();
    expect(isReplacingMainWindow()).toBe(false);
  });
});
