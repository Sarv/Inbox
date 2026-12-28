import { expect, it, vi } from 'vitest';

import type { ElectronAPI } from '../../../../electron/preload';

const h = vi.hoisted(() => ({ api: null as ElectronAPI | null, on: vi.fn(), removeListener: vi.fn(), invoke: vi.fn() }));
vi.mock('@sentry/electron/preload', () => ({}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_name: string, api: ElectronAPI) => { h.api = api; } },
  ipcRenderer: { invoke: h.invoke, on: h.on, removeListener: h.removeListener }, webFrame: {},
}));
import '../../../../electron/preload';

// Breaks: a locked mail never hears that its key was unlocked in the composer, or a closed mail keeps
// listening, or the raw IPC event (a way back into the bridge) reaches the page.
// The same for "keys changed", or an open composer never hears of the key that was just imported.
it.each([['pgp:unlocked', 'onUnlocked'], ['pgp:keysChanged', 'onKeysChanged']] as const)('passes %s on without its event, until unsubscribed', (event, subscribe) => {
  const listener = vi.fn();
  const stop = h.api!.pgp[subscribe](listener);
  const [channel, handler] = h.on.mock.calls.find(([name]) => name === event)!;
  handler({ sender: {} });
  expect(listener.mock.calls).toEqual([[]]);
  stop();
  expect(h.removeListener).toHaveBeenCalledWith(channel, handler);
});

// Breaks: "It is the same" in Settings reaches no handler, or another one.
it('asks main to confirm one key', () => {
  void h.api!.pgp.confirmContactKey('gee@example.org', 'F1');
  expect(h.invoke).toHaveBeenCalledWith('pgp:confirmContactKey', 'gee@example.org', 'F1');
});
