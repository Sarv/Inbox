import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ElectronAPI } from '../../../../electron/preload';

const h = vi.hoisted(() => ({
  api: null as ElectronAPI | null,
  invoke: vi.fn(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}));
vi.mock('@sentry/electron/preload', () => ({}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_key: string, api: ElectronAPI) => { h.api = api; } },
  ipcRenderer: {
    invoke: h.invoke,
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => h.listeners.set(channel, listener),
    removeListener: () => { /* not used here */ },
  },
  webFrame: {},
}));

import '../../../../electron/preload';

beforeEach(() => { h.invoke.mockReset().mockResolvedValue(undefined); });

/** Main asks, as shutdown-order does before a window or the app closes. */
async function askedByMain(id: string): Promise<unknown[]> {
  h.listeners.get('composeJournal:keepNow')!({}, id);
  await vi.waitFor(() => expect(h.invoke).toHaveBeenCalled());
  return h.invoke.mock.calls[0]!;
}

describe('main asks the window to keep what is being written', () => {
  // With no composer opened yet nothing answers, and every close waits out its limit.
  it('a window with nothing to keep answers at once', async () => {
    expect(await askedByMain('r1')).toEqual(['composeJournal:keptNow', 'r1', true]);
  });

  // Main closes the window before the text is written, or without knowing it was refused.
  it('answers what the composers said, once they have', async () => {
    let done = (_: boolean) => { /* set below */ };
    h.api!.composeJournal.onKeepNow(() => new Promise((resolve) => { done = resolve; }));
    h.listeners.get('composeJournal:keepNow')!({}, 'r2');
    await Promise.resolve();
    expect(h.invoke).not.toHaveBeenCalled();
    done(false);
    await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledExactlyOnceWith('composeJournal:keptNow', 'r2', false));
  });

  // Breaks: a form in Settings holds typed text and main closes the window without asking.
  it('says that a form in Settings holds typed text, unless a message could not be kept', async () => {
    let typed = true;
    h.api!.composeJournal.onAskUnsavedText(() => typed);
    h.api!.composeJournal.onKeepNow(async () => true);
    expect(await askedByMain('t1')).toEqual(['composeJournal:keptNow', 't1', 'typed']);
    h.invoke.mockClear();
    h.api!.composeJournal.onKeepNow(async () => false);
    expect(await askedByMain('t2')).toEqual(['composeJournal:keptNow', 't2', false]);
    h.invoke.mockClear();
    typed = false;
    h.api!.composeJournal.onKeepNow(async () => true);
    expect(await askedByMain('t3')).toEqual(['composeJournal:keptNow', 't3', true]);
  });

  // A composer that failed counts as kept, and its text goes with the window.
  it('a failure is not "kept"', async () => {
    h.api!.composeJournal.onKeepNow(async () => { throw new Error('gone'); });
    expect(await askedByMain('r3')).toEqual(['composeJournal:keptNow', 'r3', false]);
  });
});
