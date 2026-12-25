import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ElectronAPI } from '../../../../electron/preload';

const h = vi.hoisted(() => ({
  api: null as ElectronAPI | null,
  /** What happened, in order: subscribed first, then said so. */
  order: [] as string[],
}));
vi.mock('@sentry/electron/preload', () => ({}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_key: string, api: ElectronAPI) => { h.api = api; } },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => { h.order.push(`${channel} ${String(args[0])}`); },
    on: (channel: string) => { h.order.push(`on ${channel}`); },
    removeListener: (channel: string) => { h.order.push(`off ${channel}`); },
  },
  webFrame: {},
}));

import '../../../../electron/preload';

beforeEach(() => { h.order.length = 0; });

describe('in-app notices', () => {
  // Breaks: main sends a reminder before anything shows it, or keeps it although the page is ready.
  it('tells main when the page listens, and when it stops', () => {
    const off = h.api!.notifications.onInApp(() => { /* not called here */ });
    expect(h.order).toEqual(['on notifications:in-app', 'notifications:inAppListening true']);
    off();
    expect(h.order.slice(2)).toEqual(['off notifications:in-app', 'notifications:inAppListening false']);
  });
});
