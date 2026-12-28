import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ElectronAPI } from '../../../../electron/preload';
import { clockArgument } from '../../../../src/utils/clock';

const h = vi.hoisted(() => ({ api: null as ElectronAPI | null, listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>() }));
vi.mock('@sentry/electron/preload', () => ({}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_key: string, api: ElectronAPI) => { h.api = api; } },
  ipcRenderer: {
    invoke: vi.fn(),
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => h.listeners.set(channel, listener),
    removeListener: (channel: string) => h.listeners.delete(channel),
  },
  webFrame: {},
}));

/** What main tells the window without being asked: the computer's clock, and a panel that did not load. */
const argv = process.argv;
beforeEach(() => { vi.resetModules(); h.listeners.clear(); });
afterEach(() => { process.argv = argv; });

// Breaks (LT-121): main knows that the computer shows 22:30, and the window writes 10:30 PM.
it('hands the clock of the computer to the window', async () => {
  process.argv = [...argv, clockArgument({ hourCycle: 'h23', language: 'en-GB' })];
  await import('../../../../electron/preload');
  expect(h.api!.clock).toEqual({ hourCycle: 'h23', language: 'en-GB' });
});

// Breaks (LT-015): a panel that did not load stays an empty frame with nothing said, or its listener outlives the frame.
it('tells of a panel that did not load, until nobody listens', async () => {
  await import('../../../../electron/preload');
  const heard = vi.fn();
  const stop = h.api!.extensions.onPanelFailed(heard);
  const [channel, listener] = [...h.listeners].find(([name]) => /panel/i.test(name))!;
  listener({}, { extensionId: 'scanner' });
  expect(heard).toHaveBeenCalledWith({ extensionId: 'scanner' });
  stop();
  expect(h.listeners.has(channel)).toBe(false);
});
