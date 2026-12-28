import { afterEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

/**
 * An account's name and send-as addresses, on their way from the window to main.
 *
 * What breaks if this file fails: a name the user typed is not in the From of
 * their mail, an alias they set years ago is unknown to main (which then takes
 * their own mail for a stranger's), or a window that lost its copy wipes main's.
 */
const apiWith = (rows: unknown) => ({
  accounts: {
    save: vi.fn(async (_rows: any[]) => ({ success: true })),
    list: vi.fn(async () => rows),
    getActive: vi.fn(async () => ({ success: true, data: 'a' })),
    setActive: vi.fn(async () => ({ success: true })),
  },
});
/** The last list main was sent, by account id. */
const sent = (api: ReturnType<typeof apiWith>, id: string) => api.accounts.save.mock.lastCall![0].find((row) => row.id === id);
const listed = (id: string, over: Record<string, unknown> = {}) => ({ id, email: `${id}@example.com`, imapConfig: {}, ...over });

afterEach(teardownStoreEnv);

describe('the name of an account', () => {
  it('trims, saves and sends the name, and an empty one as a choice', async () => {
    const api = apiWith(null);
    const { state } = await loadConnectionSlice({ accounts: [account('a'), account('b')] }, api);

    state.updateAccount('a', { name: '  Asha Rao ' });
    expect(state.accounts.map((a: any) => a.name)).toEqual(['Asha Rao', undefined]);
    expect(sent(api, 'a').name).toBe('Asha Rao');
    expect(JSON.parse(localStorage.getItem('sarvinbox-accounts')!)[0].name).toBe('Asha Rao');

    state.updateAccount('a', { name: ' ' });
    expect(sent(api, 'a').name).toBe('');

    api.accounts.save.mockClear();
    state.updateAccount('gone', { name: 'X' });
    expect(api.accounts.save).not.toHaveBeenCalled();
  });
});

describe('send-as addresses', () => {
  // Breaks: removing the last alias in Settings leaves it "the user's own" in main.
  it('are sent when set, and as an empty list when the last one is removed', async () => {
    const api = apiWith(null);
    const { state } = await loadConnectionSlice({ accounts: [account('a'), account('b')] }, api);
    state.updateAccount('a', { identities: ['sales@example.com'] });
    expect(sent(api, 'a').identities).toEqual(['a@example.com', 'sales@example.com']);
    state.updateAccount('a', { identities: [] });
    expect(sent(api, 'a').identities).toEqual(['a@example.com']);
    // The other account was not edited, so nothing is said about it.
    expect(sent(api, 'b').identities).toBeUndefined();
  });
});

describe('color, All Inboxes and notifications', () => {
  // Breaks: a choice made in Settings is gone after a restart, or lands on
  // another account, or takes the name and the aliases with it.
  it('are saved at once, each alone, on that account', async () => {
    const api = apiWith(null);
    const mine = account('a', { name: 'Asha', identities: ['a@example.com', 'sales@example.com'], color: '#111111' });
    const { state } = await loadConnectionSlice({ accounts: [mine, account('b')] }, api);
    state.updateAccount('a', { color: '#22aa22' });
    state.updateAccount('a', { includeInUnified: false });
    state.updateAccount('a', { notify: false });
    const now = { name: 'Asha', color: '#22aa22', includeInUnified: false, notify: false, identities: ['a@example.com', 'sales@example.com'] };
    expect(state.accounts[0]).toMatchObject(now);
    expect(JSON.parse(localStorage.getItem('sarvinbox-accounts')!)[0]).toMatchObject(now);
    expect(sent(api, 'a')).toMatchObject({ color: '#22aa22', includeInUnified: false, notify: false });
    expect(state.accounts[1].includeInUnified).not.toBe(false);
    state.updateAccount('a', { includeInUnified: true, notify: true });
    expect(sent(api, 'a')).toMatchObject({ includeInUnified: true, notify: true });
  });
});

describe('at startup', () => {
  // THE upgrade: aliases were kept in the window only until now.
  it('sends main the names and aliases it does not have, once', async () => {
    const mine = account('a', { name: 'Asha', identities: ['a@example.com', 'sales@example.com'] });
    const before = apiWith({ success: true, data: [listed('a', { identities: [] })] });
    const first = await loadConnectionSlice({ accounts: [mine], activeAccountId: 'a' }, before);
    await first.state.hydrateAccountsFromDb();
    expect(sent(before, 'a')).toMatchObject({ name: 'Asha', identities: ['a@example.com', 'sales@example.com'] });

    const after = apiWith({ success: true, data: [listed('a', { name: 'Asha', identities: ['sales@example.com'] })] });
    const second = await loadConnectionSlice({ accounts: [mine], activeAccountId: 'a' }, after);
    await second.state.hydrateAccountsFromDb();
    expect(after.accounts.save).not.toHaveBeenCalled();
  });

  it('gets both back from main when the window lost its copy', async () => {
    const api = apiWith({ success: true, data: [listed('a', { name: 'Asha', identities: ['sales@example.com'] }), listed('b', { name: 'B', identities: ['hr@example.com'] })] });
    // `a` was added again without them; `b` is missing altogether.
    const { state } = await loadConnectionSlice({ accounts: [account('a')], activeAccountId: 'a' }, api);
    await state.hydrateAccountsFromDb();
    expect(state.accounts.map((a: any) => [a.name, a.identities])).toEqual([
      ['Asha', ['a@example.com', 'sales@example.com']],
      ['B', ['b@example.com', 'hr@example.com']],
    ]);
  });

  // Unreadable is not "has none": main keeps what it has.
  it('sends no empty list for an account whose aliases main could not read', async () => {
    const api = apiWith({ success: true, data: [listed('a')] });
    const { state } = await loadConnectionSlice({}, api);
    await state.hydrateAccountsFromDb();
    expect(sent(api, 'a').identities).toBeUndefined();
  });

  it('changes nothing when main does not answer', async () => {
    const api = apiWith({ success: false });
    const { state } = await loadConnectionSlice({ accounts: [account('a', { name: 'Asha' })], activeAccountId: 'a' }, api);
    await state.hydrateAccountsFromDb();
    expect(state.accounts[0].name).toBe('Asha');
    expect(api.accounts.save).not.toHaveBeenCalled();
  });
});
