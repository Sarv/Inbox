/**
 * Accounts this window still knows and the app does not have any more: its saved
 * data was restored from a backup made before they were added, or started anew.
 *
 * They are kept in a list of their own, never in `accounts`. Main opens no mailbox
 * for one, so left among the others it showed another account's mail under its
 * name, and nothing said what to do. Here it is an address with "Add again":
 * adding it brings back its mail on this computer, and the choices kept below.
 *
 * Main's list decides, and only one that was READ does: a list that could not be
 * read changes nothing.
 */
import { createLogger } from '@sarvinbox/core/logger';

import { findAccountByEmailHost, stripSecrets } from './helpers';
import type { StoredAccount } from './types';

const log = createLogger('accounts-to-add');

/** What every place that lists such an account says about it. */
export const ADD_AGAIN = 'Add this account again';

const STORAGE_KEY = 'sarvinbox-accounts-to-add';

export function loadAccountsToAdd(): StoredAccount[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((row): row is StoredAccount => typeof row?.id === 'string' && typeof row.email === 'string') : [];
  } catch {
    return [];
  }
}

/** Without passwords: the add form asks for them, and one typed there is the one that is used. */
const withoutSecrets = (row: StoredAccount): StoredAccount => ({
  ...row,
  imapConfig: stripSecrets(row.imapConfig),
  smtpConfig: stripSecrets(row.smtpConfig),
  ...(row.smtpDraft ? { smtpDraft: stripSecrets(row.smtpDraft) } : {}),
});

export function saveAccountsToAdd(rows: readonly StoredAccount[]): void {
  try {
    if (rows.length) localStorage.setItem(STORAGE_KEY, JSON.stringify(rows));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    log.warn('The accounts to add again could not be saved; they are listed until the app closes');
  }
}

/** What a list of main's says about an account: enough to tell which mailbox it is. */
type ListedAccount = Pick<StoredAccount, 'id' | 'email' | 'imapConfig'>;

const isListed = (listed: readonly ListedAccount[], row: StoredAccount): boolean =>
  listed.some((account) => account.id === row.id)
  || findAccountByEmailHost(listed as StoredAccount[], row.email, row.imapConfig?.host) !== undefined;

/**
 * The window's accounts after main's list was read: the ones main has, and the
 * ones to add again. An account main has under another id leaves too, and is not
 * to be added: main's own row of it takes its place. `spared` are left as they
 * are: an account that is being added, or removed, is not on main's list yet, or
 * any more.
 */
export function sortByMainsList(
  current: { accounts: StoredAccount[]; accountsToAdd: StoredAccount[] },
  listed: readonly ListedAccount[],
  spared: (accountId: string) => boolean,
): { accounts: StoredAccount[]; accountsToAdd: StoredAccount[]; moved: string[] } {
  const ids = new Set(listed.map((account) => account.id));
  const gone = current.accounts.filter((account) => !ids.has(account.id) && !spared(account.id));
  const moved = gone.map((account) => account.id);
  const accountsToAdd = [
    ...current.accountsToAdd.filter((row) => !isListed(listed, row) && !moved.includes(row.id)),
    ...gone.filter((account) => !isListed(listed, account)).map(withoutSecrets),
  ];
  return { accounts: current.accounts.filter((account) => !moved.includes(account.id)), accountsToAdd, moved };
}

/** What an account added again gets back from before: the user's own choices about it, nothing about its servers. */
export function choicesOf(row: StoredAccount | undefined): Partial<StoredAccount> {
  if (!row) return {};
  const { name, color, includeInUnified, backgroundSync, notify, identities } = row;
  return { name, color, includeInUnified, backgroundSync, notify, identities };
}

/** Open the form that adds an account; with `accountId`, filled in for one of these. */
export function openAddAccount(accountId?: string): void {
  document.dispatchEvent(new CustomEvent('sarvinbox:add-account', { detail: { accountId } }));
}
