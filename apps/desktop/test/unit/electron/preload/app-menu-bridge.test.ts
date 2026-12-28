import { expect, it, vi } from 'vitest';

import { APP_COMMAND_CHANNEL, TAKE_APP_COMMAND_CHANNEL } from '../../../../electron/menu/app-commands';
import type { ElectronAPI } from '../../../../electron/preload';

const h = vi.hoisted(() => ({
  api: null as ElectronAPI | null,
  invoke: vi.fn(async () => 'settings'),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}));
vi.mock('@sentry/electron/preload', () => ({}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_key: string, api: ElectronAPI) => { h.api = api; } },
  ipcRenderer: {
    invoke: h.invoke,
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => h.listeners.set(channel, listener),
    removeListener: (channel: string, listener: unknown) => { if (h.listeners.get(channel) === listener) h.listeners.delete(channel); },
  },
  webFrame: {},
}));

import '../../../../electron/preload';

// Breaks: the menu and the window talk on different channels, and the items do nothing.
it('joins the menu items in main to the window, and hands it no event', async () => {
  await expect(h.api!.appMenu.takeCommand()).resolves.toBe('settings');
  expect(h.invoke).toHaveBeenCalledExactlyOnceWith(TAKE_APP_COMMAND_CHANNEL);
  const listener = vi.fn();
  const stop = h.api!.appMenu.onCommand(listener);
  h.listeners.get(APP_COMMAND_CHANNEL)!({ sender: 'main' }, 'more');
  expect(listener).toHaveBeenCalledExactlyOnceWith();
  stop();
  expect(h.listeners.has(APP_COMMAND_CHANNEL)).toBe(false);
});
