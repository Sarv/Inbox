import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

// What breaks if this file fails (1.5.3): editing an account in Settings →
// Accounts or the reconnect dialog runs its connect under an id MINTED from the
// settings instead of the account's own. Main fills the open (active) mailbox,
// but the window then writes the account again under the new id — a second
// registry row and vault entry, the active pointer moved to it — and after a
// restart the new id opens an empty database while the old account stays
// listed. A form editing an account names it (`connect(config, { accountId })`)
// and the connect runs as exactly that id.

/** An account whose login is not its address, so its id cannot be re-derived from the settings. */
const ME = account('acct-me', {
  email: 'me@example.com',
  imapConfig: { host: 'imap.example.com', port: 993, username: 'me-login', security: 'ssl' },
  smtpConfig: { host: 'smtp.example.com', port: 465, username: 'me-login' },
  smtpConfigured: true,
});

function makeApi() {
  return {
    imap: {
      connect: vi.fn(async (_config: unknown, _acctId: string) => ({ success: true })),
      removeSyncProgressListener: vi.fn(),
      onSyncProgress: vi.fn(),
    },
    secureCreds: { set: vi.fn(async () => undefined) },
    accounts: { save: vi.fn(async () => ({ success: true })), setActivePointer: vi.fn(async () => ({ success: true })) },
  };
}

const storeStubs = () => ({
  accounts: [ME],
  activeAccountId: 'acct-me',
  loadFolders: vi.fn(async () => undefined),
  syncEmails: vi.fn(async () => undefined),
  setSyncStatus: vi.fn(),
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  teardownStoreEnv();
  vi.restoreAllMocks();
});

describe('connect() for a form editing an existing account', () => {
  // THE bug. Breaks: the edit's connect, vault write and registry row go to a
  // new id; the account list grows and the active pointer leaves the account.
  it('runs as the account\'s own id: one account, its vault entry, its pointer', async () => {
    const api = makeApi();
    const { state } = await loadConnectionSlice(storeStubs(), api);
    const edited = { ...ME.imapConfig, port: 143, security: 'starttls', password: 'typed-pw' };

    await state.connect(edited, { accountId: 'acct-me' });

    expect(api.imap.connect).toHaveBeenCalledWith(edited, 'acct-me');
    expect(api.secureCreds.set).toHaveBeenCalledWith('acct-me', expect.objectContaining({ imap: expect.objectContaining({ password: 'typed-pw' }) }));
    expect(state.accounts.map((a: { id: string }) => a.id)).toEqual(['acct-me']);
    expect(state.accounts[0]).toMatchObject({ imapConfig: expect.objectContaining({ port: 143, security: 'starttls' }) });
    expect(state.activeAccountId).toBe('acct-me');
    // Re-authenticating must never cost the account its sending setup.
    expect(state.accounts[0].smtpConfigured).toBe(true);
    // The window's mirror lists the same single account.
    expect(api.accounts.save).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'acct-me' })]);
  });

  // Breaks: two edits of one account in flight dial twice (the single-flight
  // key is the id the connect runs as).
  it('coalesces with another connect of the same account', async () => {
    const api = makeApi();
    let release!: (v: { success: boolean }) => void;
    api.imap.connect.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const { state } = await loadConnectionSlice(storeStubs(), api);

    const first = state.connect({ ...ME.imapConfig, password: 'a' }, { accountId: 'acct-me' });
    const second = state.connect({ ...ME.imapConfig, password: 'b' }, { accountId: 'acct-me' });
    expect(api.imap.connect).toHaveBeenCalledTimes(1);
    release({ success: true });
    await Promise.all([first, second]);
  });

  // Breaks: a refused edit (main says the account keeps its server) still
  // writes the vault, the account list or the pointer.
  it('writes nothing when main refuses the connect', async () => {
    const api = makeApi();
    api.imap.connect.mockResolvedValue({ success: false, error: 'These settings name a different incoming mail server than this account uses.' } as never);
    const { state } = await loadConnectionSlice(storeStubs(), api);

    await expect(state.connect({ ...ME.imapConfig, host: 'imap.new.example', password: 'pw' }, { accountId: 'acct-me' }))
      .rejects.toThrow('different incoming mail server');
    expect(api.secureCreds.set).not.toHaveBeenCalled();
    expect(api.accounts.save).not.toHaveBeenCalled();
    expect(state.accounts.map((a: { id: string }) => a.id)).toEqual(['acct-me']);
  });

  // Breaks: every other caller (startup, a switch, the add flow) loses the
  // address + server lookup and connects under the wrong id.
  it('without an account named, still resolves the id from the address and server', async () => {
    const api = makeApi();
    const { state } = await loadConnectionSlice(storeStubs(), api);
    await state.connect({ host: 'imap.example.com', port: 993, username: 'me@example.com', password: 'pw' });
    expect(api.imap.connect).toHaveBeenCalledWith(expect.anything(), 'acct-me');
  });
});
