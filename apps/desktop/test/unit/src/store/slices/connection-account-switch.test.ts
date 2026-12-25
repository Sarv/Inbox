import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

/**
 * Whose connection the window shows while accounts are switched. What breaks if
 * this file fails: the sidebar says "Live" for an account that receives nothing
 * (the state of the one shown before), a rejected password is asked for under
 * another account's name, or a slow connect that finishes after the user moved
 * on takes the screen back and shows one account's mail under the other's name.
 */

const REFUSED = { success: false, error: 'The mail server did not accept the sign-in.', code: 'AUTH_REFUSED' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const stubs = () => ({
  loadFolders: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}), loadQuota: vi.fn(), syncEmails: vi.fn(async () => {}),
  startIdle: vi.fn(async () => {}), syncSingleFolder: vi.fn(async () => {}),
});
const cfg = (id: string, over: Record<string, unknown> = {}) => ({ host: `imap.${id}`, username: `${id}@example.com`, port: 993, security: 'ssl', ...over });
const row = (id: string) => account(id, { imapConfig: cfg(id) });

/** Three accounts, acct-a on screen and live. */
async function open(imap: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const api = {
    accounts: { setActive: vi.fn(async () => ({ success: true })) },
    imap: {
      isConnected: vi.fn(async () => ({ success: true, data: false })), connect: vi.fn(),
      removeSyncProgressListener: vi.fn(), onSyncProgress: vi.fn(), ...imap,
    },
    secureCreds: { set: vi.fn(async () => ({ success: true })), get: vi.fn(async () => null) },
  };
  const { state } = await loadConnectionSlice({
    accounts: [row('acct-a'), row('acct-b'), row('acct-c')], activeAccountId: 'acct-a', imapConfig: cfg('acct-a'),
    connected: true, connectionStatus: 'connected', idleActive: true, idleFolder: 'INBOX', backgroundSecurityRefusals: {},
    ...stubs(), ...over,
  }, api);
  return { state, api: api as any };
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// Compiling the store takes seconds on a busy machine: not on the first test's time.
beforeAll(async () => {
  await import('../../../../../src/store/slices/connection-slice');
}, 60_000);
beforeEach(() => { vi.useFakeTimers(); for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {}); });
afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers(); teardownStoreEnv(); vi.restoreAllMocks(); });

describe('switching to an account that is not connected', () => {
  // Breaks: "Live" (green) for the new account while it is only being dialled.
  it('drops the state of the account shown before, then shows the connect that worked', async () => {
    const answer = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn(() => answer.promise) });
    await state.selectAccount('acct-b');
    expect(state).toMatchObject({ activeAccountId: 'acct-b', connected: false, connectionStatus: 'reconnecting', idleActive: false, idleFolder: null });
    // One the app started: main may hold back a sign-in the server refused.
    expect(api.imap.connect).toHaveBeenCalledExactlyOnceWith(cfg('acct-b'), 'acct-b', { automatic: true });
    answer.resolve({ success: true });
    await flush();
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected', needsReauth: false });
  });

  // Breaks: the bar stays on "Reconnecting…" for ever, with no Reconnect button.
  it('shows "Disconnected" when the server cannot be reached', async () => {
    const { state } = await open({ connect: vi.fn(async () => ({ success: false, error: 'x', code: 'NETWORK_UNREACHABLE' })) });
    await state.selectAccount('acct-b');
    await flush();
    expect(state).toMatchObject({ connected: false, connectionStatus: 'disconnected', needsReauth: false });
  });

  // Breaks: a wrong password looks like a server problem and nobody is asked for the new one.
  it('shows the rejected password when the server refused the sign-in', async () => {
    const { state } = await open({ connect: vi.fn(async () => REFUSED) });
    await state.selectAccount('acct-b');
    await flush();
    expect(state).toMatchObject({ connected: false, connectionStatus: 'disconnected', needsReauth: true });
  });

  it('shows why when its connection is not secure', async () => {
    const { state } = await open({ connect: vi.fn(async () => ({ success: false, error: 'not trusted', code: 'CERTIFICATE_UNTRUSTED' })) });
    await state.selectAccount('acct-b');
    await flush();
    expect(state).toMatchObject({ connected: false, connectionStatus: 'disconnected', needsReauth: false, connectionSecurityIssue: 'not trusted', connectionSecurityCode: 'CERTIFICATE_UNTRUSTED' });
  });

  // Breaks: acct-b's late refusal shows "Password rejected" over acct-c, which is fine.
  it.each([
    ['refused', REFUSED],
    ['failed', { success: false, error: 'x', code: 'TIMEOUT' }],
  ])('says nothing about it once the user moved on (%s)', async (_name, late) => {
    const answer = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn(() => answer.promise) });
    await state.selectAccount('acct-b');
    api.imap.isConnected.mockResolvedValue({ success: true, data: true });
    await state.selectAccount('acct-c');
    answer.resolve(late);
    await flush();
    expect(state).toMatchObject({ activeAccountId: 'acct-c', connected: true, connectionStatus: 'connected', needsReauth: false });
  });

  // Breaks: two quick clicks leave the second account with the first one's answer.
  it('stops where the user moved on before it was asked whether it is connected', async () => {
    const first = deferred<unknown>();
    const { state, api } = await open({ isConnected: vi.fn(() => first.promise), connect: vi.fn(async () => ({ success: true })) });
    const toB = state.selectAccount('acct-b');
    await flush();
    api.imap.isConnected.mockResolvedValue({ success: true, data: true });
    await state.selectAccount('acct-c');
    state.startIdle.mockClear();
    first.resolve({ success: true, data: false });
    expect(await toB).toBe(true);
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(state).toMatchObject({ activeAccountId: 'acct-c', connected: true, connectionStatus: 'connected' });
  });

  // Breaks: a healthy account flashes "Disconnected" on every switch.
  it('adopts a live connection without a gap, and forgets an old rejection', async () => {
    const { state, api } = await open({ isConnected: vi.fn(async () => ({ success: true, data: true })) }, { backgroundSecurityRefusals: { 'acct-b': 'AUTH_REFUSED' } });
    await state.selectAccount('acct-b');
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected', needsReauth: false });
    expect(api.imap.connect).not.toHaveBeenCalled();
  });
});

describe('a rejected password belongs to its account', () => {
  // Breaks: account A's "Password rejected" banner is shown over account B, or
  // A stops being marked the moment the user looks at another account.
  it('stays with the account when the user leaves it, and comes back with it', async () => {
    const { state, api } = await open({ isConnected: vi.fn(async () => ({ success: true, data: true })) }, { connected: false, connectionStatus: 'disconnected', needsReauth: true });
    await state.selectAccount('acct-b');
    expect(state.needsReauth).toBe(false);
    expect(state.backgroundSecurityRefusals).toEqual({ 'acct-a': 'AUTH_REFUSED' });

    const answer = deferred<unknown>();
    api.imap.isConnected.mockResolvedValue({ success: true, data: false });
    api.imap.connect.mockReturnValue(answer.promise);
    await state.selectAccount('acct-a');
    expect(state).toMatchObject({ needsReauth: true, connected: false });
    expect(state.backgroundSecurityRefusals).toEqual({});
    answer.resolve({ success: true });
    await flush();
    expect(state).toMatchObject({ needsReauth: false, connected: true });
  });

  // Breaks: a mark for an account that no longer exists.
  it('is dropped with an account that was removed', async () => {
    const { state } = await open({ isConnected: vi.fn(async () => ({ success: true, data: true })) }, { connected: false, needsReauth: true });
    state.accounts = state.accounts.filter((a: { id: string }) => a.id !== 'acct-a');
    await state.selectAccount('acct-b');
    expect(state.needsReauth).toBe(false);
    expect(state.backgroundSecurityRefusals).toEqual({});
  });
});

describe('a connect that answers after the user moved on', () => {
  // THE accounts-8 bug. Breaks: acct-a takes the screen, the saved pointer and
  // the sending settings back from acct-b, whose engine main is on.
  it('updates only its own row', async () => {
    const answer = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn(() => answer.promise) }, { smtpConfigured: true, smtpConfig: { host: 'smtp.a' } });
    const late = state.connect(cfg('acct-a', { password: 'typed' }), { accountId: 'acct-a' });
    api.imap.isConnected.mockResolvedValue({ success: true, data: true });
    await state.selectAccount('acct-b');
    const folders = state.loadFolders.mock.calls.length;
    answer.resolve({ success: true, healedAuthMethod: undefined });
    await late;
    expect(state).toMatchObject({ activeAccountId: 'acct-b', imapConfig: cfg('acct-b'), smtpConfigured: false, showConnectedMessage: false });
    expect(localStorage.getItem('sarvinbox-active-account')).toBe('acct-b');
    expect(state.accounts.map((a: { id: string }) => a.id)).toEqual(['acct-a', 'acct-b', 'acct-c']);
    expect(state.accounts[0].imapConfig).toMatchObject({ host: 'imap.acct-a', password: 'typed' });
    expect(api.secureCreds.set).toHaveBeenCalledWith('acct-a', { imap: expect.objectContaining({ password: 'typed' }) });
    expect(state.syncEmails).not.toHaveBeenCalled();
    expect(state.loadFolders.mock.calls.length).toBe(folders);
  });

  // The switch lands while the password is being saved: the second check.
  it('does so too when the switch happens during the save', async () => {
    const save = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn(async () => ({ success: true })), isConnected: vi.fn(async () => ({ success: true, data: true })) });
    api.secureCreds.set.mockReturnValue(save.promise);
    const late = state.connect(cfg('acct-a', { password: 'typed' }), { accountId: 'acct-a' });
    await flush();
    await state.selectAccount('acct-b');
    save.resolve({ success: true });
    await late;
    expect(state).toMatchObject({ activeAccountId: 'acct-b', imapConfig: cfg('acct-b') });
    expect(localStorage.getItem('sarvinbox-active-account')).toBe('acct-b');
    expect(state.syncEmails).not.toHaveBeenCalled();
  });

  // The switch lands while the folders load: the other account runs its own sync.
  it('starts no sync for it when the switch happens while its folders load', async () => {
    const folders = deferred<void>();
    const { state } = await open({ connect: vi.fn(async () => ({ success: true })), isConnected: vi.fn(async () => ({ success: true, data: true })) });
    state.loadFolders.mockReturnValueOnce(folders.promise);
    const late = state.connect(cfg('acct-a'), { accountId: 'acct-a' });
    await flush();
    await state.selectAccount('acct-b');
    folders.resolve();
    await late;
    expect(state.syncEmails).not.toHaveBeenCalled();
    expect(state.activeAccountId).toBe('acct-b');
  });

  // Breaks: an account removed while it was connecting comes back by itself.
  it('writes nothing back for an account removed meanwhile', async () => {
    const answer = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn(() => answer.promise) });
    const late = state.connect(cfg('acct-a', { password: 'typed' }), { accountId: 'acct-a' });
    Object.assign(state, { accounts: [], activeAccountId: null });
    answer.resolve({ success: true });
    await late;
    expect(state.accounts).toEqual([]);
    expect(state.activeAccountId).toBeNull();
    expect(api.secureCreds.set).not.toHaveBeenCalled();
  });

  // Breaks: the very first account never opens (nothing was active when it started).
  it('still opens an account that connects while none is active', async () => {
    const { state } = await open({ connect: vi.fn(async () => ({ success: true })) }, { accounts: [], activeAccountId: null, imapConfig: null, connected: false });
    await state.connect(cfg('acct-new', { password: 'typed' }));
    expect(state.connected).toBe(true);
    expect(state.activeAccountId).toBe(state.accounts[0].id);
  });
});

describe('Reconnect', () => {
  const down = { connected: false, connectionStatus: 'disconnected', idleActive: false };

  // Breaks: a form or the start-up connect gets the refusal and only that form knows.
  it('says so too for any other connect of the account on screen, not for another one', async () => {
    const { state } = await open({ connect: vi.fn(async () => REFUSED) });
    await expect(state.connect(cfg('acct-c'), { accountId: 'acct-c' })).rejects.toMatchObject({ code: 'AUTH_REFUSED' });
    expect(state).toMatchObject({ connected: true, needsReauth: false });
    await expect(state.connect(cfg('acct-a'), { accountId: 'acct-a' })).rejects.toMatchObject({ code: 'AUTH_REFUSED' });
    expect(state).toMatchObject({ connected: false, connectionStatus: 'disconnected', needsReauth: true });
  });

  // Breaks: the account the user moved to gets its new-mail push restarted by the old one's Reconnect.
  it('leaves the push alone when the user moves on while the folders load', async () => {
    const folders = deferred<void>();
    const { state, api } = await open({ connect: vi.fn(async () => ({ success: true })) }, down);
    state.loadFolders.mockReturnValueOnce(folders.promise);
    const pending = state.reconnect();
    await flush();
    api.imap.isConnected.mockResolvedValue({ success: true, data: true });
    await state.selectAccount('acct-b');
    state.startIdle.mockClear();
    folders.resolve();
    await pending;
    expect(state.startIdle).not.toHaveBeenCalled();
  });

  // Breaks: Reconnect with a rejected password only says "Disconnected", over and over.
  it('says the password was rejected', async () => {
    const { state } = await open({ connect: vi.fn(async () => REFUSED) }, down);
    await state.reconnect();
    expect(state).toMatchObject({ connectionStatus: 'disconnected', needsReauth: true });
  });

  // Breaks: a server that is down wipes the rejection, and the banner with it.
  it('keeps a rejection when the next try cannot reach the server', async () => {
    const { state } = await open({ connect: vi.fn(async () => { throw new Error('offline'); }) }, { ...down, needsReauth: true });
    await state.reconnect();
    expect(state).toMatchObject({ connectionStatus: 'disconnected', needsReauth: true });
  });

  it.each([
    ['success', { success: true }],
    ['a refusal', REFUSED],
  ])('changes nothing for the account the user moved to meanwhile (%s)', async (_name, late) => {
    const answer = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn(() => answer.promise) }, down);
    const pending = state.reconnect();
    api.imap.isConnected.mockResolvedValue({ success: true, data: true });
    await state.selectAccount('acct-b');
    state.startIdle.mockClear();
    Object.assign(state, { connectionStatus: 'reconnecting', connected: false });
    answer.resolve(late);
    await pending;
    expect(state).toMatchObject({ activeAccountId: 'acct-b', connectionStatus: 'reconnecting', connected: false, needsReauth: false });
    expect(state.startIdle).not.toHaveBeenCalled();
  });
});

// Settings → Accounts: a port, security or password that does not work. Main
// tried it apart from the account's connection, which goes on.
describe('settings the user changed that did not work', () => {
  const KEPT = { success: false, error: 'The mail server refused the connection.', code: 'CONNECTION_REFUSED', settingsKept: true };

  // THE fault (SET-D03). Breaks: the account is shown "Disconnected", or asks for
  // its password again, although it is connected and well.
  it.each([
    ['a wrong port', KEPT],
    ['a mistyped password', { ...REFUSED, settingsKept: true }],
    ['an untrusted certificate', { ...KEPT, code: 'CERTIFICATE_UNTRUSTED' }],
  ])('change nothing on screen (%s), and the form is told', async (_name, answer) => {
    const { state } = await open({ connect: vi.fn(async () => answer) });
    const before = { ...state };
    await expect(state.connect(cfg('acct-a', { port: 10199 }), { accountId: 'acct-a' })).rejects.toMatchObject({ code: answer.code, settingsKept: true });
    expect(state).toEqual(before);
  });

  // Breaks: Reconnect pressed at that moment takes the form's failure for its own
  // and says "Disconnected".
  it('are not the answer to a Reconnect pressed meanwhile', async () => {
    const typed = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn().mockReturnValueOnce(typed.promise).mockResolvedValue({ success: true }) });
    const form = state.connect(cfg('acct-a', { port: 10199 }), { accountId: 'acct-a' });
    const clicked = state.reconnect();
    typed.resolve(KEPT);
    await expect(form).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1);
    await clicked;
    expect(api.imap.connect.mock.calls[1]).toEqual([cfg('acct-a'), 'acct-a']);
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
  });
});

describe('Reconnect while main is reconnecting by itself', () => {
  // Main's own next try can be half a minute away. Breaks: the button (and the
  // refresh, which uses it) does nothing for as long as the bar says "Reconnecting…".
  it('is a real try, and one however often it is pressed', async () => {
    const { state, api } = await open({ connect: vi.fn(async () => ({ success: true })) }, { connected: false, connectionStatus: 'reconnecting', idleActive: false });
    await Promise.all([state.reconnect(), state.reconnect()]);
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
    await state.reconnect();
    expect(api.imap.connect).toHaveBeenCalledTimes(2);
  });

  it('is nothing without an account', async () => {
    const { state, api } = await open({}, { accounts: [], activeAccountId: null, imapConfig: null });
    await state.reconnect();
    expect(api.imap.connect).not.toHaveBeenCalled();
  });
});

describe('a sync still running when the user opens another account', () => {
  // Breaks: "1/1 folders" of the account left behind stands under the new one,
  // whose own sync is skipped as "already syncing".
  it('stays with the account it is for', async () => {
    const { state } = await open(
      { isConnected: vi.fn(async () => ({ success: true, data: true })) },
      { syncing: true, syncingFolders: new Map([['INBOX', 1]]), syncStatus: { foldersCompleted: 1, foldersTotal: 1 } },
    );
    await state.selectAccount('acct-b');
    expect(state).toMatchObject({ syncing: false, syncStatus: null });
    expect(state.syncingFolders.size).toBe(0);
    expect(state.syncSingleFolder).toHaveBeenCalledWith('INBOX');
  });
});

describe('Reconnect beside a connect already running', () => {
  const down = { connected: false, connectionStatus: 'disconnected', idleActive: false };

  // Breaks: a password just typed is refused, and Reconnect sends the saved one after it.
  it('takes the answer of a form\'s attempt', async () => {
    const answer = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn(() => answer.promise) }, down);
    const typed = state.connect(cfg('acct-a', { password: 'typed' }), { accountId: 'acct-a' });
    const clicked = state.reconnect();
    answer.resolve(REFUSED);
    await expect(typed).rejects.toMatchObject({ code: 'AUTH_REFUSED' });
    await clicked;
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ connectionStatus: 'disconnected', needsReauth: true });
  });

  // "Retry now" on the trouble banner, at the end of a connect that had already
  // shown its success. Breaks: the bar says "Reconnecting…" for ever.
  it('never stays on "Reconnecting" when that one had already got in', async () => {
    const folders = deferred<void>();
    const { state, api } = await open({ connect: vi.fn(async () => ({ success: true })) }, down);
    state.loadFolders.mockReturnValueOnce(folders.promise);
    const automatic = state.connect(cfg('acct-a'), { accountId: 'acct-a', automatic: true });
    await flush();
    expect(state.connectionStatus).toBe('connected');
    const clicked = state.reconnect();
    folders.resolve();
    await Promise.all([automatic, clicked]);
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
  });

  // Breaks: a new password is saved while Reconnect still tries the old one, and
  // the form is told the old one's refusal.
  it('does not answer for a password typed meanwhile', async () => {
    const first = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ success: true }) }, down);
    const clicked = state.reconnect();
    const typed = state.connect(cfg('acct-a', { password: 'new' }), { accountId: 'acct-a' });
    first.resolve(REFUSED);
    await clicked;
    await typed;
    expect(api.imap.connect.mock.calls[1]).toEqual([cfg('acct-a', { password: 'new' }), 'acct-a']);
    expect(state).toMatchObject({ connected: true, needsReauth: false });
  });
});

describe('a connect the user asks for while the app is trying by itself', () => {
  // Breaks: the new password is typed and saved, but the click joins an attempt
  // still running with the old one, and "Password rejected" comes straight back.
  it('waits for it, then sends the new password', async () => {
    const first = deferred<unknown>();
    const { state, api } = await open({ connect: vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ success: true }) });
    const automatic = state.connect(cfg('acct-a'), { accountId: 'acct-a', automatic: true });
    const typed = state.connect(cfg('acct-a', { password: 'new' }), { accountId: 'acct-a' });
    first.resolve(REFUSED);
    await expect(automatic).rejects.toThrow('did not accept');
    await typed;
    expect(api.imap.connect).toHaveBeenCalledTimes(2);
    expect(api.imap.connect.mock.calls[1]).toEqual([cfg('acct-a', { password: 'new' }), 'acct-a']);
    expect(state).toMatchObject({ connected: true, needsReauth: false });
  });

  // Breaks: every start with a click on Reconnect opens two connections.
  it('is done when that attempt got in and nothing new was typed', async () => {
    const { state, api } = await open({ connect: vi.fn(async () => ({ success: true })) });
    await Promise.all([state.connect(cfg('acct-a'), { accountId: 'acct-a', automatic: true }), state.connect(cfg('acct-a'), { accountId: 'acct-a' })]);
    expect(api.imap.connect).toHaveBeenCalledOnce();
  });

  it('joins one attempt when two are the app\'s own', async () => {
    const { state, api } = await open({ connect: vi.fn(async () => ({ success: true })) });
    const own = { accountId: 'acct-a', automatic: true };
    await Promise.all([state.connect(cfg('acct-a'), own), state.connect(cfg('acct-a'), own)]);
    expect(api.imap.connect).toHaveBeenCalledOnce();
  });
});
