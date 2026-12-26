import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * folders:setSyncPolicy: what a folder's sync choice changes here and on the server.
 *
 * What breaks if this file fails: the Inbox can be set to "Don't sync", which
 * takes it off the server's folder list (other mail apps lose it) while new mail
 * goes on arriving here; or an Inbox an older version switched off can never be
 * switched on again; or another folder's choice is not kept.
 */
const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  folders: {} as Record<string, { id: string; path: string; specialUse?: string | null }>,
  updateFolder: vi.fn(async () => {}),
  subscribed: vi.fn(async () => {}),
  engine: true,
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) } }));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => ({ getFolder: async (id: string) => h.folders[id] ?? null, updateFolder: h.updateFolder }),
  getSyncEngine: () => (h.engine ? { setMailboxSubscribed: h.subscribed } : null),
}));
vi.mock('../../../../electron/services/account-target', () => ({ resolveNamedOrActiveAccountTarget: vi.fn() }));

import { registerFolderHandlers } from '../../../../electron/ipc/folder-handlers';
import { INBOX_ALWAYS_SYNCS_MESSAGE, isAccountInbox } from '../../../../src/config/account-inbox';

const setPolicy = (id: string, policy: Record<string, unknown>) => h.handlers.get('folders:setSyncPolicy')!({}, id, policy);

beforeEach(() => {
  h.handlers.clear();
  h.engine = true;
  h.updateFolder.mockClear();
  h.subscribed.mockClear();
  h.folders = {
    inbox: { id: 'inbox', path: 'INBOX' },
    marked: { id: 'marked', path: 'Posteingang', specialUse: '\\Inbox' },
    nested: { id: 'nested', path: 'Archive/Inbox' },
    lists: { id: 'lists', path: 'Lists' },
  };
  registerFolderHandlers();
});

describe('"Don\'t sync"', () => {
  it.each(['inbox', 'marked'])('is refused for the Inbox (%s), here and on the server', async (id) => {
    expect(await setPolicy(id, { syncEnabled: false, syncMode: null })).toEqual({ success: false, error: INBOX_ALWAYS_SYNCS_MESSAGE });
    expect(h.updateFolder).not.toHaveBeenCalled();
    expect(h.subscribed).not.toHaveBeenCalled();
  });

  it('can still be left for an Inbox an older version switched off', async () => {
    expect(await setPolicy('inbox', { syncEnabled: true, syncMode: 'headers' })).toEqual({ success: true });
    expect(h.updateFolder).toHaveBeenCalledWith('inbox', { syncEnabled: true, syncMode: 'headers', subscribed: true });
    expect(h.subscribed).toHaveBeenCalledWith('INBOX', true);
  });

  // A folder of that name somewhere else is an ordinary one.
  it.each([['lists', 'Lists'], ['nested', 'Archive/Inbox']])('is kept for any other folder (%s)', async (id, path) => {
    expect(await setPolicy(id, { syncEnabled: false, syncMode: null })).toEqual({ success: true });
    expect(h.updateFolder).toHaveBeenCalledWith(id, { syncEnabled: false, syncMode: null, subscribed: false });
    expect(h.subscribed).toHaveBeenCalledWith(path, false);
  });

  it('is saved while there is no connection to the server', async () => {
    h.engine = false;
    expect(await setPolicy('lists', { syncEnabled: false })).toEqual({ success: true });
    expect(h.updateFolder).toHaveBeenCalledOnce();
  });

  // The download choice alone leaves the server's list alone.
  it('leaves the subscription alone when only the download choice changes', async () => {
    expect(await setPolicy('inbox', { syncMode: 'headers' })).toEqual({ success: true });
    expect(h.updateFolder).toHaveBeenCalledWith('inbox', { syncMode: 'headers' });
    expect(h.subscribed).not.toHaveBeenCalled();
  });
});

describe('isAccountInbox', () => {
  it('knows INBOX in any spelling and the folder the server marks, and nothing that only looks like it', () => {
    expect(['INBOX', 'Inbox', 'inbox'].every((path) => isAccountInbox({ path }))).toBe(true);
    expect(isAccountInbox({ path: 'Eingang', specialUse: '\\Inbox' })).toBe(true);
    expect([{ path: 'Work/Inbox' }, { path: 'Inbox 2' }, { path: null }, {}].some(isAccountInbox)).toBe(false);
  });
});
