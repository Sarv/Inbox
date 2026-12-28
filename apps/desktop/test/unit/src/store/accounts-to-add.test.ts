// Accounts the app lost with its saved data: which ones they are, that they are
// remembered without a password, and what adding one again gives back.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { choicesOf, loadAccountsToAdd, openAddAccount, saveAccountsToAdd, sortByMainsList } from '../../../../src/store/accounts-to-add';
import { settingsOnScreen } from '../../../../src/store/settings-on-screen';
import type { StoredAccount } from '../../../../src/store/types';

import { installLocalStorage, teardownStoreEnv } from './slices/connection-slice-harness';

const KEY = 'sarvinbox-accounts-to-add';
const row = (id: string, over: Partial<StoredAccount> = {}): StoredAccount => ({
  id, email: `${id}@acme.example`, imapConfig: { host: `imap.${id}.example`, port: 993 }, smtpConfig: null, smtpConfigured: false, ...over,
});
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const none = () => false;

beforeEach(installLocalStorage);
afterEach(() => { vi.unstubAllGlobals(); teardownStoreEnv(); });

describe('which accounts are to be added again', () => {
  // THE fault (LT-007). Breaks: an account the app does not have stands in the
  // switcher like the others, and its mailbox shows another account's mail.
  it('sets aside the accounts main does not have', () => {
    const { accounts, accountsToAdd, moved } = sortByMainsList({ accounts: [row('a'), row('b'), row('c')], accountsToAdd: [] }, [row('a')], none);
    expect(ids(accounts)).toEqual(['a']);
    expect(ids(accountsToAdd)).toEqual(['b', 'c']);
    expect(moved).toEqual(['b', 'c']);
  });

  // Breaks: a password typed for the lost account stays readable in the window's own storage.
  it('keeps no password of one set aside', () => {
    const lost = row('b', {
      imapConfig: { host: 'imap.b.example', password: 'one' }, smtpConfig: { host: 'smtp.b.example', password: 'two' } as never,
      smtpDraft: { host: 'smtp.b.example', password: 'three' } as never,
    });
    const { accountsToAdd } = sortByMainsList({ accounts: [lost], accountsToAdd: [] }, [], none);
    expect(accountsToAdd[0].imapConfig.host).toBe('imap.b.example');
    expect(JSON.stringify(accountsToAdd)).not.toMatch(/one|two|three/);
  });

  // Breaks: an add or a removal under way is undone in the window by a list main wrote a moment before it.
  it('leaves the spared ones where they are', () => {
    const { accounts, accountsToAdd, moved } = sortByMainsList({ accounts: [row('a'), row('b')], accountsToAdd: [] }, [], (id) => id === 'b');
    expect(ids(accounts)).toEqual(['b']);
    expect(ids(accountsToAdd)).toEqual(['a']);
    expect(moved).toEqual(['a']);
  });

  // Breaks: an account that is back, or known to main under another id, is still asked for.
  it('drops one that main has, by its id or by its address and server', () => {
    const listed = [row('a'), row('new-id', { email: 'B@acme.example', imapConfig: { host: 'imap.b.example' } })];
    const { accounts, accountsToAdd, moved } = sortByMainsList({ accounts: [row('b')], accountsToAdd: [row('a'), row('c')] }, listed, none);
    expect(accounts).toEqual([]);
    expect(moved).toEqual(['b']);
    expect(ids(accountsToAdd)).toEqual(['c']);
  });

  // Breaks: one lost twice is listed twice.
  it('lists none twice', () => {
    const { accountsToAdd } = sortByMainsList({ accounts: [row('b')], accountsToAdd: [row('b', { name: 'old' })] }, [], none);
    expect(accountsToAdd).toEqual([row('b')]);
  });

  // Breaks: a window that agrees with main changes its lists, and redraws, at every start.
  it('changes nothing while both lists agree', () => {
    expect(sortByMainsList({ accounts: [row('a')], accountsToAdd: [] }, [row('a')], none)).toEqual({ accounts: [row('a')], accountsToAdd: [], moved: [] });
  });
});

describe('remembering them', () => {
  // Breaks: after the next start nothing says any more that an account is gone.
  it('reads back what it saved, and leaves nothing behind for none', () => {
    saveAccountsToAdd([row('b')]);
    expect(loadAccountsToAdd()).toEqual([row('b')]);
    saveAccountsToAdd([]);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(loadAccountsToAdd()).toEqual([]);
  });

  // Breaks: a damaged entry in the window's storage stops the whole app at start-up.
  it.each(['{', '"text"', '{"id":"a"}', 'null'])('reads %s as none', (saved) => {
    localStorage.setItem(KEY, saved);
    expect(loadAccountsToAdd()).toEqual([]);
  });

  it('leaves out rows that name no account', () => {
    localStorage.setItem(KEY, JSON.stringify([null, { id: 1, email: 'x' }, { id: 'a' }, row('b')]));
    expect(ids(loadAccountsToAdd())).toEqual(['b']);
  });

  // Breaks: a full disk turns the notice about a lost account into a failed start.
  it('goes on when they cannot be saved', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} });
    expect(() => saveAccountsToAdd([row('b')])).not.toThrow();
  });
});

describe('adding one again', () => {
  // Breaks: the name, colour, aliases and switches the user chose are gone, or the
  // old servers overrule the ones that were just checked.
  it('gives back the choices of the user and nothing about the servers', () => {
    const lost = row('b', { name: 'Asha', color: '#123456', includeInUnified: false, backgroundSync: false, notify: false, identities: [{ email: 'sales@acme.example' }] as never });
    expect(choicesOf(lost)).toEqual({ name: 'Asha', color: '#123456', includeInUnified: false, backgroundSync: false, notify: false, identities: [{ email: 'sales@acme.example' }] });
    expect(choicesOf(undefined)).toEqual({});
  });

  // Breaks: "Add this account again" opens the empty form of any other account.
  it('names the account the form is for', () => {
    const seen: unknown[] = [];
    vi.stubGlobal('document', { dispatchEvent: (event: CustomEvent) => { seen.push([event.type, event.detail]); return true; } });
    openAddAccount('b');
    openAddAccount();
    expect(seen).toEqual([['sarvinbox:add-account', { accountId: 'b' }], ['sarvinbox:add-account', { accountId: undefined }]]);
  });
});

// THE fault (LT-044). Breaks: after the window lost its saved data, Reconnect and
// Refresh do nothing at all, because only the account's own row has its settings.
describe('the mail server settings of the account on screen', () => {
  const state = { imapConfig: null, accounts: [row('a'), row('b')], activeAccountId: 'b' };
  it('come from its own row when the current ones are missing', () => {
    expect(settingsOnScreen(state)).toEqual(row('b').imapConfig);
    expect(settingsOnScreen({ ...state, imapConfig: { host: 'current.example' } })).toEqual({ host: 'current.example' });
  });
  it('are none without an account', () => {
    expect(settingsOnScreen({ ...state, activeAccountId: null })).toBeNull();
    expect(settingsOnScreen({ ...state, activeAccountId: 'gone' })).toBeNull();
  });
});
