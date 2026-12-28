import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

// What breaks if this file fails: the renderer and main disagree about which
// mailbox is active. Main now REFUSES to activate an account its registry does
// not list (`{ success: false }`, main stays where it was), except while that
// account is being added. A renderer that carried on after a refusal would
// show — and act on — the previous account's mailbox under the selected
// account's name, or, mid-add, connect the NEW account's credentials on the
// PREVIOUS account's engine and sync its mail into that database.

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers(); teardownStoreEnv(); vi.restoreAllMocks(); });

const config = { username: 'new@example.com', host: 'imap.example.com', port: 993, secure: true, password: 'secret' };

describe('addAccount — the one activation allowed for an unlisted account', () => {
  const addApi = (setActive: ReturnType<typeof vi.fn>) => ({
    imap: {
      probeCredentials: vi.fn(async () => ({ success: true })),
      connect: vi.fn(async () => ({ success: true })),
      removeSyncProgressListener: vi.fn(),
      onSyncProgress: vi.fn(),
    },
    accounts: { setActive },
    secureCreds: { set: vi.fn(async () => ({ success: true })), get: vi.fn(async () => ({ success: true, data: null })) },
  });

  // Breaks: adding an account — main refuses the new id (it is not in the
  // registry until this add's connect succeeds) unless the add says so.
  it('asks main to activate the new account as one being added, then connects it', async () => {
    const setActive = vi.fn(async () => ({ success: true }));
    const api = addApi(setActive);
    const { state } = await loadConnectionSlice({
      loadFolders: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}),
    }, api);

    await state.addAccount(config);

    expect(setActive).toHaveBeenCalledExactlyOnceWith(state.accounts[0].id, { adding: true });
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state.activeAccountId).toBe(state.accounts[0].id);
  });

  // Breaks: main refused (its registry is unreadable), main is still on the
  // previous account, and the add went on to connect the new account's
  // credentials on THAT account's engine — its mail synced into the wrong
  // database. Nothing durable had changed yet, so the add must stop cleanly.
  it('stops before connecting when main refuses, leaving the previous account as it was', async () => {
    const setActive = vi.fn(async () => ({ success: false, error: 'addon failed to load' }));
    const api = addApi(setActive);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-old')], activeAccountId: 'acct-old', connected: true,
      loadFolders: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}),
    }, api);

    await expect(state.addAccount(config)).rejects.toThrow('addon failed to load');

    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(api.secureCreds.set).not.toHaveBeenCalled();
    expect(state.activeAccountId).toBe('acct-old');
    expect(state.connected).toBe(true);
    expect(state.accounts.map((a: { id: string }) => a.id)).toEqual(['acct-old']);
    expect(localStorage.getItem('sarvinbox-active-account')).toBeNull();
  });

  // Breaks: a refusal with no message reaches the user as "undefined".
  it('explains a refusal that carries no message', async () => {
    const api = addApi(vi.fn(async () => ({ success: false })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({ loadLabels: vi.fn(async () => {}) }, api);
    await expect(state.addAccount(config)).rejects.toThrow(/Could not prepare the new account/);
    expect(api.imap.connect).not.toHaveBeenCalled();
  });
});

describe('selectAccount — a refused switch does not happen', () => {
  const stubs = () => ({
    loadFolders: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}), loadQuota: vi.fn(),
    startIdle: vi.fn(async () => {}), syncSingleFolder: vi.fn(async () => {}),
  });

  // Breaks: main refused the switch (the account is not in its registry) and
  // stayed on acct-a, but the renderer switched anyway — showing acct-a's
  // folders and mail under acct-b's name, and acting on acct-a's database.
  it('stays on the current account when main refuses', async () => {
    const api = {
      accounts: { setActive: vi.fn(async () => ({ success: false, error: 'That account is not configured.' })) },
      imap: { isConnected: vi.fn(async () => ({ success: true, data: true })), connect: vi.fn() },
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-a'), account('acct-b')], activeAccountId: 'acct-a', ...stubs(),
    }, api);

    await state.selectAccount('acct-b');

    expect(api.accounts.setActive).toHaveBeenCalledExactlyOnceWith('acct-b');
    expect(state.activeAccountId).toBe('acct-a');
    expect(state.loadFolders).not.toHaveBeenCalled();
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(localStorage.getItem('sarvinbox-active-account')).toBeNull();
  });

  // Breaks: an ordinary switch to a configured account.
  it('switches when main accepts', async () => {
    const api = {
      accounts: { setActive: vi.fn(async () => ({ success: true })) },
      imap: { isConnected: vi.fn(async () => ({ success: true, data: true })) },
    };
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-a'), account('acct-b')], activeAccountId: 'acct-a', viewAccountId: 'acct-a', ...stubs(),
    }, api);

    await state.selectAccount('acct-b');

    expect(state.activeAccountId).toBe('acct-b');
    expect(state.loadFolders).toHaveBeenCalledOnce();
    // Breaks: the previous account stays named as "the open email's", and the
    // next archive or delete goes to that mailbox instead of this one.
    expect(state.viewAccountId).toBeNull();
  });
});

describe('selectAccount — says whether it switched', () => {
  const stubs = () => ({
    loadFolders: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}), loadQuota: vi.fn(),
    startIdle: vi.fn(async () => {}), syncSingleFolder: vi.fn(async () => {}),
  });

  // Breaks: callers that must not go on after a refused switch (removal's
  // fallback, onboarding's retries) cannot tell a switch from a refusal.
  it('resolves true on a switch or for the already-active account, false on a refusal or an unknown account', async () => {
    const setActive = vi.fn(async (id: string) => ({ success: id !== 'acct-refused' }));
    const api = { accounts: { setActive }, imap: { isConnected: vi.fn(async () => ({ success: true, data: true })) } };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-a'), account('acct-b'), account('acct-refused')], activeAccountId: 'acct-a', ...stubs(),
    }, api);

    await expect(state.selectAccount('acct-a')).resolves.toBe(true);
    await expect(state.selectAccount('acct-refused')).resolves.toBe(false);
    await expect(state.selectAccount('acct-unknown')).resolves.toBe(false);
    await expect(state.selectAccount('acct-b')).resolves.toBe(true);
    expect(state.activeAccountId).toBe('acct-b');
  });
});

describe('addAccount — the rollback checks that main went back', () => {
  const addApi = (rollback: () => Promise<unknown>) => ({
    imap: {
      probeCredentials: vi.fn(async () => ({ success: true })),
      connect: vi.fn(async () => ({ success: false, error: 'IMAP connect timed out' })),
      removeSyncProgressListener: vi.fn(),
      onSyncProgress: vi.fn(),
    },
    accounts: {
      setActive: vi.fn(async (_id: string, options?: { adding?: boolean }) => (options?.adding ? { success: true } : rollback())),
    },
    secureCreds: { set: vi.fn(async () => ({ success: true })), get: vi.fn(async () => ({ success: true, data: null })) },
  });

  // Breaks: an add whose connect failed shows the previous account again while
  // main is back on it — the ordinary rollback.
  it('puts the previous account back when main returns to it', async () => {
    const api = addApi(async () => ({ success: true }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-old')], activeAccountId: 'acct-old', connected: true, loadLabels: vi.fn(async () => {}),
    }, api);

    await expect(state.addAccount(config)).rejects.toThrow('IMAP connect timed out');
    expect(api.accounts.setActive).toHaveBeenLastCalledWith('acct-old');
    expect(state.activeAccountId).toBe('acct-old');
    expect(state.connected).toBe(true);
  });

  // Breaks: the rollback's refusal was ignored — the window showed the previous
  // account while main stayed on the half-added one, and the previous
  // account's actions went into the new account's database.
  it('shows no account active when main refuses to go back, keeping the previous one saved', async () => {
    const api = addApi(async () => ({ success: false, error: 'addon failed to load' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-old')], activeAccountId: 'acct-old', connected: true, loadLabels: vi.fn(async () => {}),
    }, api);

    await expect(state.addAccount(config)).rejects.toThrow('IMAP connect timed out');
    expect(state.activeAccountId).toBeNull();
    expect(state.connected).toBe(false);
    // The previous account stays the saved one: the next launch (or a click in
    // the switcher) reopens it.
    expect(localStorage.getItem('sarvinbox-active-account')).toBe('acct-old');
  });
});

describe('removeAccountById — a refused switch never leaves the deleted account active', () => {
  const removalApi = (setActive: (id: string) => Promise<unknown>) => ({
    imap: { disconnect: vi.fn(async () => {}), isConnected: vi.fn(async () => ({ success: true, data: true })) },
    smtp: { disconnect: vi.fn(async () => {}) },
    accounts: { remove: vi.fn(async () => ({ success: true })), setActive: vi.fn(setActive), save: vi.fn() },
    secureCreds: { delete: vi.fn(async () => {}) },
  });
  const stubs = () => ({
    loadFolders: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}), loadQuota: vi.fn(),
    startIdle: vi.fn(async () => {}), syncSingleFolder: vi.fn(async () => {}),
  });

  // Breaks (review item 2): the switch to the next account was refused, and
  // activeAccountId stayed on the DELETED account with its mail on screen —
  // nothing recovered from that.
  it('tries the next remaining account when the first refuses', async () => {
    const api = removalApi(async (id) => ({ success: id !== 'acct-b' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-a'), account('acct-b'), account('acct-c')], activeAccountId: 'acct-a', ...stubs(),
    }, api);

    await state.removeAccountById('acct-a');

    expect(api.accounts.setActive.mock.calls.map(([id]) => id)).toEqual(['acct-b', 'acct-c']);
    expect(state.activeAccountId).toBe('acct-c');
    expect(state.accounts.map((a: { id: string }) => a.id)).toEqual(['acct-b', 'acct-c']);
  });

  // Breaks: with every remaining account refused, the deleted account stayed
  // active. Main is on its pre-account slot (the removal closed the account),
  // so the window shows no account either.
  it('shows no account when every remaining account refuses', async () => {
    const api = removalApi(async () => ({ success: false, error: 'addon failed to load' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-a'), account('acct-b')], activeAccountId: 'acct-a', ...stubs(),
    }, api);

    await state.removeAccountById('acct-a');

    expect(state.activeAccountId).toBeNull();
    expect(state.folders).toEqual([]);
    expect(state.emails).toEqual([]);
    expect(state.accounts.map((a: { id: string }) => a.id)).toEqual(['acct-b']);
  });

  // Breaks (review item 3): while main waits on the removal (the OAuth
  // revocation), a snapshot mirrored by any other change wrote the removed
  // account's registry row straight back.
  it('keeps the account being removed out of the registry mirror, and lets a kept one back', async () => {
    let finishRemoval!: (value: unknown) => void;
    const api = removalApi(async () => ({ success: true }));
    api.accounts.remove = vi.fn(() => new Promise((resolve) => { finishRemoval = resolve; })) as never;
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-a'), account('acct-b')], activeAccountId: 'acct-a', ...stubs(),
    }, api);

    // The slice's own helpers instance (loadConnectionSlice re-imports modules).
    const { saveAccounts } = await import('../../../../../src/store/helpers');
    const removal = state.removeAccountById('acct-b');
    await vi.waitFor(() => expect(api.accounts.remove).toHaveBeenCalled());
    // A reconnect or a sending-setup change mirrors the whole list meanwhile.
    saveAccounts(state.accounts);
    expect(api.accounts.save.mock.lastCall![0].map((a: { id: string }) => a.id)).toEqual(['acct-a']);
    // localStorage still holds it: a failed removal must keep its row.
    expect(JSON.parse(localStorage.getItem('sarvinbox-accounts')!).map((a: { id: string }) => a.id)).toEqual(['acct-a', 'acct-b']);

    finishRemoval({ success: false, error: 'vault locked' });
    await expect(removal).rejects.toThrow('vault locked');
    saveAccounts(state.accounts);
    expect(api.accounts.save.mock.lastCall![0].map((a: { id: string }) => a.id)).toEqual(['acct-a', 'acct-b']);
  });
});
