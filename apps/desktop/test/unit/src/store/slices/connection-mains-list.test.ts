import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

/**
 * The window's accounts against main's own list of them. The app's saved data can
 * come back from an older backup, or be started anew, and the window's own storage
 * can be lost. What breaks if this file fails: an account main does not have shows
 * another account's mail under its name (LT-007), or an account whose settings the
 * window lost is there and never connected (LT-044).
 */
const cfg = (id: string) => ({ host: `imap.${id}`, username: `${id}@example.com`, port: 993, security: 'ssl' });
const row = (id: string, over: Record<string, unknown> = {}) => account(id, { imapConfig: cfg(id), ...over });
const listOf = (...ids: string[]) => ({ success: true, data: ids.map((id) => ({ id, email: `${id}@example.com`, imapConfig: cfg(id), smtpConfig: null, smtpConfigured: false })) });
const TO_ADD = 'sarvinbox-accounts-to-add';
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

async function open(list: unknown, over: Record<string, unknown> = {}, accounts: Record<string, unknown> = {}) {
  const api = {
    accounts: {
      list: vi.fn(async () => list), save: vi.fn(async (_rows: any[]): Promise<unknown> => ({ success: true })),
      getActive: vi.fn(async (): Promise<unknown> => ({ success: true, data: null })),
      setActive: vi.fn(async (_id: string): Promise<unknown> => ({ success: true })), remove: vi.fn(async (): Promise<unknown> => ({ success: true })), ...accounts,
    },
    imap: {
      isConnected: vi.fn(async () => ({ success: true, data: false })), connect: vi.fn(async (): Promise<unknown> => ({ success: true })),
      removeSyncProgressListener: vi.fn(), onSyncProgress: vi.fn(), disconnect: vi.fn(async () => {}),
    },
    oauth: { listAccounts: vi.fn(async () => ({ success: true, data: [{ provider: 'gmail', email: 'z@example.com' }] })) },
    secureCreds: { set: vi.fn(async () => ({ success: true })), get: vi.fn(async () => null) },
  };
  const { state } = await loadConnectionSlice({
    accounts: [row('a'), row('b')], activeAccountId: 'a', imapConfig: cfg('a'), connected: false, connectionStatus: 'disconnected', checkingConnection: true,
    folders: [{ id: 'a:INBOX' }], emails: [{ id: 'mail of a' }], backgroundSecurityRefusals: {},
    loadFolders: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}), loadQuota: vi.fn(), syncEmails: vi.fn(async () => {}), startIdle: vi.fn(async () => {}), syncSingleFolder: vi.fn(async () => {}),
    ...over,
  }, api);
  const notices = async () => (await import('../../../../../src/store/action-notice')).useActionNoticeStore.getState().notice?.text;
  return { state, api, notices };
}

beforeAll(async () => { await import('../../../../../src/store/slices/connection-slice'); }, 60_000);
beforeEach(() => { vi.useFakeTimers(); for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {}); });
afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers(); teardownStoreEnv(); vi.restoreAllMocks(); });

describe('an account main does not have', () => {
  // THE fault (LT-007). Breaks: after a backup without account a came back, the
  // window stands on a and shows b's folders and mail as a's.
  it('is set aside at the start, and an account main has is shown', async () => {
    const { state, api } = await open(listOf('b'));
    await state.hydrateAccountsFromDb();
    expect(ids(state.accounts)).toEqual(['b']);
    expect(ids(state.accountsToAdd)).toEqual(['a']);
    expect(state).toMatchObject({ activeAccountId: 'b', imapConfig: cfg('b'), folders: [], emails: [] });
    // Main is on it before anything is read; the start connects it right after this.
    expect(api.accounts.setActive).toHaveBeenCalledExactlyOnceWith('b');
    expect(api.imap.connect).not.toHaveBeenCalled();
    // Kept for the next start too.
    expect(ids(JSON.parse(localStorage.getItem(TO_ADD)!))).toEqual(['a']);
    expect(ids(JSON.parse(localStorage.getItem('sarvinbox-accounts')!))).toEqual(['b']);
  });

  // Breaks: an app that lost all its accounts shows an old mailbox that nothing fills any more.
  it('leaves an empty window when main has none at all', async () => {
    const { state, api } = await open(listOf());
    await state.hydrateAccountsFromDb();
    expect(state).toMatchObject({ accounts: [], activeAccountId: null, imapConfig: null, folders: [], emails: [] });
    expect(ids(state.accountsToAdd)).toEqual(['a', 'b']);
    expect(api.accounts.setActive).not.toHaveBeenCalled();
  });

  // Unreadable and empty are different facts. Breaks: one failed read of the
  // account list takes every account out of the window.
  it.each([
    ['could not be read', { success: false, error: 'x' }],
    ['is not a list', { success: true }],
  ])('is not set aside by a list that %s', async (_name, answer) => {
    const { state, api } = await open(answer);
    await state.hydrateAccountsFromDb();
    expect(ids(state.accounts)).toEqual(['a', 'b']);
    expect(state.accountsToAdd).toEqual([]);
    expect(state.activeAccountId).toBe('a');
    expect(api.accounts.save).not.toHaveBeenCalled();
    expect(localStorage.getItem(TO_ADD)).toBeNull();
  });
  it('is not set aside by a call that fails', async () => {
    const { state } = await open(null, {}, { list: vi.fn(async () => { throw new Error('gone'); }) });
    await state.hydrateAccountsFromDb();
    expect(ids(state.accounts)).toEqual(['a', 'b']);
  });

  // Breaks: the one that is on screen and receiving, or is just being removed, is taken away under the user.
  it('stays while it works on screen or is being removed', async () => {
    const { state } = await open(listOf(), { connected: true, connectionStatus: 'connected', deletingAccountIds: ['b'] });
    await state.hydrateAccountsFromDb();
    expect(ids(state.accounts)).toEqual(['a', 'b']);
    expect(state.accountsToAdd).toEqual([]);
  });

  // Breaks: an account whose first sign-in is under way is asked for again beside its own form.
  it('stays while it is being connected', async () => {
    const { state, api } = await open(listOf('b'), { checkingConnection: false });
    let answer!: (value: unknown) => void;
    api.imap.connect.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const connecting = state.connect(cfg('a'), { accountId: 'a' }).catch(() => {});
    await flush();
    await state.hydrateAccountsFromDb();
    expect(ids(state.accounts)).toEqual(['a', 'b']);
    answer({ success: true });
    await connecting;
  });

  // Breaks: later on nothing connects the account that takes the place of the lost
  // one, which stands on "Disconnected" with an empty list.
  it('found out later is a switch like the user’s own', async () => {
    const { state, api } = await open(listOf('b'), { checkingConnection: false });
    await state.hydrateAccountsFromDb();
    await flush();
    expect(state).toMatchObject({ activeAccountId: 'b', connected: true });
    expect(api.imap.connect).toHaveBeenCalledExactlyOnceWith(cfg('b'), 'b', { automatic: true });
  });

  // Breaks: that switch, refused as well, waits for itself and every later one hangs.
  it('does not wait for itself when the next one is refused too', async () => {
    const { state, api } = await open(listOf('b'), { checkingConnection: false });
    api.accounts.setActive.mockResolvedValue({ success: false, error: 'x' });
    await state.hydrateAccountsFromDb();
    expect(state.activeAccountId).toBeNull();
    expect(ids(state.accounts)).toEqual(['b']);
  });

  // Breaks: the one account in All Inboxes is gone and All Inboxes stays empty for good.
  it('hands its place in All Inboxes on', async () => {
    const { state } = await open(listOf('b'), { accounts: [row('a'), row('b', { includeInUnified: false })] });
    await state.hydrateAccountsFromDb();
    expect(state.accounts[0]).toMatchObject({ id: 'b', includeInUnified: true });
  });

  // Breaks: choosing an account main just refused changes nothing on screen, again and again.
  it('is set aside when main refuses the switch to it', async () => {
    const { state, api } = await open(listOf('a'), { checkingConnection: false });
    api.accounts.setActive.mockResolvedValue({ success: false, error: 'x' });
    expect(await state.selectAccount('b')).toBe(false);
    expect(ids(state.accounts)).toEqual(['a']);
    expect(ids(state.accountsToAdd)).toEqual(['b']);
    expect(state.activeAccountId).toBe('a');
  });

  // Breaks: an account main does not take over stays in the window until the next start.
  it('is set aside when main leaves it out of the list it was sent', async () => {
    const { state, api } = await open(listOf('a'));
    api.accounts.save.mockResolvedValueOnce({ success: false, refused: ['b'] });
    state.updateAccount('a', { color: '#22aa22' });
    await flush();
    expect(ids(state.accountsToAdd)).toEqual(['b']);
    expect(state.accounts).toMatchObject([{ id: 'a', color: '#22aa22' }]);
  });
  it('asks for no list over an id the window does not have either', async () => {
    const { state, api } = await open(listOf('a', 'b'));
    api.accounts.save.mockResolvedValueOnce({ success: false, refused: ['gone'] });
    state.updateAccount('a', { color: '#22aa22' });
    await flush();
    expect(api.accounts.list).not.toHaveBeenCalled();
  });

  // Breaks: a sign-in left over from a removed account brings that account back at every start.
  it('is not built again from a sign-in once main’s list was read', async () => {
    const read = await open(listOf('a', 'b'));
    await read.state.hydrateAccountsFromDb();
    await read.state.reconcileOAuthAccounts();
    expect(read.api.oauth.listAccounts).not.toHaveBeenCalled();
    // The list could not be read: then the sign-ins are what there is to go by.
    const unread = await open({ success: false });
    await unread.state.hydrateAccountsFromDb();
    await unread.state.reconcileOAuthAccounts();
    expect(unread.api.oauth.listAccounts).toHaveBeenCalledOnce();
  });
});

describe('the account on screen', () => {
  // Breaks: at a start where main and the window name different accounts, the window
  // leaves the one the user had open.
  it('stays the window’s own while main has it, whichever main has open', async () => {
    const { state, api } = await open(listOf('a', 'b', 'c'), {}, { getActive: vi.fn(async () => ({ success: true, data: 'b' })) });
    await state.hydrateAccountsFromDb(); // c is new to the window, so the list does change
    expect(ids(state.accounts)).toEqual(['a', 'b', 'c']);
    expect(state).toMatchObject({ activeAccountId: 'a', imapConfig: cfg('a'), folders: [{ id: 'a:INBOX' }] });
    expect(api.accounts.setActive).not.toHaveBeenCalled();
  });
});

describe('an account only main has', () => {
  // THE fault (LT-044). Breaks: the window lost its storage; its accounts come back
  // and none is shown with its settings, so nothing connects and Reconnect is dead.
  it('comes back with its settings, on the account main has open', async () => {
    const { state } = await open(listOf('a', 'b'), { accounts: [], activeAccountId: null, imapConfig: null }, { getActive: vi.fn(async () => ({ success: true, data: 'b' })) });
    await state.hydrateAccountsFromDb();
    expect(ids(state.accounts)).toEqual(['a', 'b']);
    expect(state).toMatchObject({ activeAccountId: 'b', imapConfig: cfg('b') });
  });

  it('is the first one when main does not say which is open', async () => {
    const { state } = await open(listOf('a', 'b'), { accounts: [], activeAccountId: null, imapConfig: null }, { getActive: vi.fn(async () => { throw new Error('x'); }) });
    await state.hydrateAccountsFromDb();
    expect(state.activeAccountId).toBe('a');
  });

  // Breaks: an account that is back in main's list is still asked for.
  it('is no longer to be added', async () => {
    const { state } = await open(listOf('a', 'b'), { accounts: [row('a')], accountsToAdd: [row('b')] });
    await state.hydrateAccountsFromDb();
    expect(state.accountsToAdd).toEqual([]);
    expect(ids(state.accounts)).toEqual(['a', 'b']);
  });
});

describe('adding it again, or for good leaving it out', () => {
  // Breaks: it stays listed as lost beside itself, or comes back without its name, colour and aliases.
  it('takes it off the list with the user’s choices', async () => {
    const { state } = await open(listOf('a'), { accounts: [row('a')], accountsToAdd: [row('b', { name: 'Asha', color: '#123456', identities: ['b@example.com', 'sales@example.com'] })], checkingConnection: false });
    localStorage.setItem(TO_ADD, '[]');
    await state.connect(cfg('b'), { accountId: 'b' });
    expect(state.accounts.find((a: any) => a.id === 'b')).toMatchObject({ name: 'Asha', color: '#123456', identities: ['b@example.com', 'sales@example.com'] });
    expect(state.accountsToAdd).toEqual([]);
    expect(localStorage.getItem(TO_ADD)).toBeNull();
  });

  it('deletes what is left of it here, once main did', async () => {
    const { state, api } = await open(listOf('a'), { accounts: [row('a')], accountsToAdd: [row('b'), row('c')] });
    await state.removeAccountToAdd('b');
    expect(api.accounts.remove).toHaveBeenCalledExactlyOnceWith('b');
    expect(ids(state.accountsToAdd)).toEqual(['c']);
  });

  // Breaks: an account whose files could not be deleted is off the list, and its mail stays on the disk unseen.
  it.each([[{ success: false, error: 'In use.' }, 'In use.'], [{ success: false }, 'could not be removed']])('goes on listing it when main could not', async (answer, words) => {
    const { state, api } = await open(listOf('a'), { accountsToAdd: [row('b')] });
    api.accounts.remove.mockResolvedValueOnce(answer);
    await expect(state.removeAccountToAdd('b')).rejects.toThrow(words);
    expect(ids(state.accountsToAdd)).toEqual(['b']);
  });
});

describe('Reconnect without the current settings', () => {
  // THE fault (LT-044). Breaks: the button does nothing, and says nothing.
  it('connects with the settings of the account on screen', async () => {
    const { state, api } = await open(listOf('a', 'b'), { imapConfig: null, checkingConnection: false });
    await state.reconnect();
    expect(state.imapConfig).toEqual(cfg('a'));
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ connected: true, activeAccountId: 'a' });
  });
  it('says that there is no account to connect', async () => {
    const { state, api, notices } = await open(listOf(), { accounts: [], activeAccountId: null, imapConfig: null, checkingConnection: false });
    await state.reconnect();
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(await notices()).toBe('There is no account to connect. Add an account first.');
  });
});
