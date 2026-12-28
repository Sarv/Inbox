import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  active: { getEmailsByThread: vi.fn(), getEmail: vi.fn() },
  cited: { getEmailsByThread: vi.fn(), getEmail: vi.fn() },
  registered: true,
  changed: false,
  strict: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(name, handler) }, dialog: {}, shell: {}, app: { getPath: () => '/tmp' } }));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.active, requireSyncEngine: vi.fn(), getMainWindow: () => null,
  getSyncEngine: () => null, getStorageFor: vi.fn(), getSyncEngineFor: vi.fn(), getCurrentAccountId: () => 'active',
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: vi.fn() }));
// Changed deliberately: the lenient resolver no longer exists (every caller
// resolves strictly), so there is no fallback resolver left to mock or to
// assert unused — the module cannot reach one.
vi.mock('../../../../electron/services/account-target', () => ({
  resolveNamedOrActiveAccountTarget: h.strict,
  requireTargetAccountId: (id: string) => { if (id !== 'cited' || !h.registered) throw new Error('Source account unavailable'); return id; },
}));

import { registerEmailHandlers } from '../../../../electron/ipc/email-handlers';
import { wasOpened } from '../../../../electron/services/opened-mail';

beforeEach(() => {
  vi.resetAllMocks();
  h.handlers.clear(); h.registered = true; h.changed = false;
  h.active.getEmailsByThread.mockResolvedValue([{ id: 'same-id', account: 'wrong-active-account' }]);
  h.cited.getEmailsByThread.mockResolvedValue([{ id: 'same-id', account: 'cited-account' }]);
  h.active.getEmail.mockResolvedValue(null); h.cited.getEmail.mockResolvedValue(null);
  h.strict.mockImplementation(async (id?: string) => ({ storage: id === undefined || h.changed ? h.active : h.cited, syncEngine: null }));
  registerEmailHandlers();
});

const load = (accountId?: string, ...more: unknown[]) => h.handlers.get('emails:thread')!({}, 'same-thread', accountId, ...more);

describe('source thread mailbox ownership', () => {
  it('loads the cited account despite colliding IDs in the active inbox', async () => {
    expect(await load('cited')).toEqual({ success: true, data: [{ id: 'same-id', account: 'cited-account' }] });
    expect(h.cited.getEmailsByThread).toHaveBeenCalledExactlyOnceWith('same-thread');
    expect(h.active.getEmailsByThread).not.toHaveBeenCalled();
  });

  it('preserves the unnamed active-mailbox path', async () => {
    expect(await load()).toMatchObject({ success: true });
    expect(h.active.getEmailsByThread).toHaveBeenCalledExactlyOnceWith('same-thread');
  });

  // Breaks: a deleted reply opened from Trash shows the living conversation instead (LT-033).
  it('passes on the folder it is opened from, and nothing that is not a path', async () => {
    await load(undefined, 'INBOX.Trash');
    expect(h.active.getEmailsByThread).toHaveBeenLastCalledWith('same-thread', 'INBOX.Trash');
    await load(undefined, { path: 'INBOX.Trash' });
    expect(h.active.getEmailsByThread.mock.lastCall).toEqual(['same-thread']);
  });

  it('opens legacy unthreaded messages only from the cited account', async () => {
    h.cited.getEmailsByThread.mockResolvedValue([]);
    h.cited.getEmail.mockResolvedValue({ id: 'same-thread', threadId: '', account: 'cited-account' });
    expect(await load('cited')).toEqual({ success: true, data: [{ id: 'same-thread', threadId: '', account: 'cited-account' }] });
    expect(h.active.getEmail).not.toHaveBeenCalled();
    h.cited.getEmail.mockResolvedValue({ id: 'same-thread', threadId: 'different-thread' });
    expect(await load('cited')).toEqual({ success: true, data: [] });
  });

  // Breaks: a message is filed as spam and vanishes while the user is reading it.
  it('notes the messages it opened, and none that it did not show', async () => {
    h.registered = false;
    h.cited.getEmailsByThread.mockResolvedValue([{ id: 'opened-1' }, { id: 'opened-2' }]);
    await load('cited');
    expect(wasOpened('opened-1')).toBe(false);
    h.registered = true;
    await load('cited');
    expect(['opened-1', 'opened-2', 'other'].map(wasOpened)).toEqual([true, true, false]);
  });

  it('rejects removed accounts and a source changed during loading', async () => {
    h.registered = false;
    expect(await load('cited')).toMatchObject({ success: false });
    expect(h.active.getEmailsByThread).not.toHaveBeenCalled();
    h.registered = true;
    h.cited.getEmailsByThread.mockImplementation(async () => { h.changed = true; return [{ id: 'same-id' }]; });
    expect(await load('cited')).toEqual({ success: false, error: 'The thread account changed while loading.' });
    expect(h.active.getEmailsByThread).not.toHaveBeenCalled();
  });
});
