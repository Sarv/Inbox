import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ElectronAPI } from '../../../../electron/preload';

const h = vi.hoisted(() => ({
  api: null as ElectronAPI | null,
  invoke: vi.fn(async (..._args: unknown[]) => ({ success: true })),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}));
vi.mock('@sentry/electron/preload', () => ({}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_key: string, api: ElectronAPI) => { h.api = api; } },
  ipcRenderer: {
    invoke: h.invoke,
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => h.listeners.set(channel, listener),
    removeListener: (channel: string) => h.listeners.delete(channel),
  },
  webFrame: {},
}));

import '../../../../electron/preload';

/**
 * What the mail lists send main through the bridge, and what they hear back.
 * The window and main are each tested alone; a value dropped here is one that
 * both are right about and neither has.
 */
describe('the mail lists over the bridge', () => {
  beforeEach(() => h.invoke.mockClear());

  // Breaks: R-8 / x-reading-2. Main reads a changed mail of another account from
  // the account on screen: a second row, or no word of the new message.
  it('says whose mail is read', async () => {
    await h.api!.emails.get('e1', 'acct-b');
    await h.api!.emails.get('e2');
    expect(h.invoke.mock.calls).toEqual([['emails:get', 'e1', 'acct-b'], ['emails:get', 'e2', undefined]]);
  });

  // Breaks (LT-033): a deleted reply opened from Trash shows the living conversation instead.
  it('says from which folder a conversation is opened', async () => {
    await h.api!.emails.getThread('t1', 'acct-b', 'INBOX.Trash');
    await h.api!.emails.getThread('t1');
    expect(h.invoke.mock.calls).toEqual([['emails:thread', 't1', 'acct-b', 'INBOX.Trash'], ['emails:thread', 't1', undefined, undefined]]);
  });

  // Breaks: a label's list has no "of N" and no page after the first.
  it('asks for the total of a label', async () => {
    await h.api!.ai.getByCategory('Bills', 25, 50, undefined, true);
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith('ai:getByCategory', 'Bills', 25, 50, undefined, true);
  });

  // Breaks: an open folder stays as it was when a filter or the spam check files mail in it.
  it('passes on which folders main counted again, until it stops listening', () => {
    const heard = vi.fn();
    const stop = h.api!.imap.onFoldersUpdated(heard);
    const info = { accountId: 'acct-a', countedFolders: ['Work'] };
    h.listeners.get('folders:updated')!({}, info);
    expect(heard).toHaveBeenCalledExactlyOnceWith(info);
    stop();
    expect(h.listeners.has('folders:updated')).toBe(false);
  });
});
