import { describe, expect, it } from 'vitest';

import { mainWindowWebPreferences } from '../../../../electron/utils/main-window-preferences';
import { clockFromArguments } from '../../../../src/utils/clock';

// The main window's security boundary. What breaks if this file fails: a page
// in the window gets Node, shares the preload's context, leaves the OS
// sandbox, runs the preload in the email/attachment frames, or — CASA M-6 — a
// file dropped on the window opens IN it with the preload bridge.
const clock = { hourCycle: 'h12', language: 'en-GB' } as const;

describe('mainWindowWebPreferences', () => {
  // Breaks (LT-121): the window does not know how the computer writes the time, and shows 22:30 beside 10:30 PM.
  it('starts the window with the clock of this computer', () => {
    const { additionalArguments } = mainWindowWebPreferences({ preload: 'p', isDev: false, clock });
    expect(clockFromArguments(['electron', ...additionalArguments!])).toEqual(clock);
  });

  it('keeps the window isolated and sandboxed', () => {
    const prefs = mainWindowWebPreferences({ preload: '/app/preload.js', isDev: false, clock });
    expect(prefs).toMatchObject({
      preload: '/app/preload.js',
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      navigateOnDragDrop: false,
    });
    expect(prefs.nodeIntegrationInSubFrames).toBeUndefined();
    expect(prefs.webSecurity).toBeUndefined();
  });

  // Breaks: DevTools (a console onto the whole IPC bridge) in release builds.
  it('allows DevTools only in development', () => {
    expect(mainWindowWebPreferences({ preload: 'p', isDev: false, clock }).devTools).toBe(false);
    expect(mainWindowWebPreferences({ preload: 'p', isDev: true, clock }).devTools).toBe(true);
  });
});
