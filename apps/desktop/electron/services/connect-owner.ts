/**
 * Whose saved sign-in a mail connection may use (CASA 3.1.4).
 *
 * The connect handlers (`imap:connect`, `accounts:backgroundSync`,
 * `smtp:connect`, `smtp:connectFor`) take the server config — user name, host,
 * port, connection security — from the window, which also renders untrusted
 * mail. Main fills in the saved password or the OAuth token itself, and each of
 * those already goes only to its own server (vault-credentials.ts,
 * token-destinations.ts). What the config could still choose was WHOSE secret:
 * the vault was searched under ids derived from the config's user name and
 * host, and the token store by the config's user name. So account X's runtime —
 * its database, its sending slot — could be connected to another configured
 * mailbox Y with Y's saved secret: Y's mail written into X's database, X's
 * sends leaving through Y.
 *
 * Now every connect has an OWNER, decided by main: the account whose runtime the
 * connection fills.
 *   - `imap:connect` and `smtp:connect` fill the ACTIVE account's engine and
 *     sending slot, so the owner is the active account (`activeConnectOwnerId`),
 *     never the id the window names.
 *   - `accounts:backgroundSync` and `smtp:connectFor` fill the runtime of the
 *     account they name, which is opened only for a configured account, so the
 *     owner is that account.
 * Main releases a saved secret for a connect only when it is the owner's own:
 *   - a saved password is looked up only under the owner's own vault ids
 *     (`ownerVaultIds`), never under ids derived from the config;
 *   - the config must name the owner's own mailbox (`ownMailboxRefusal`): its
 *     user name, and for a password its server, as main's account registry
 *     records them; an OAuth token only for the owner's own address at the
 *     owner's own mail provider.
 * A refusal is settled — retrying cannot change it — and says so to the user.
 *
 * The registry is mirrored by the window too (`accounts:save`), which may change
 * an account's name and settings but never its address, user name or incoming
 * server (`upsertRegistryAccounts` keeps the recorded ones). A password is
 * protected without the registry anyway: only the owner's own vault entry is
 * used, and that entry goes only to the server it was saved for. A token is
 * keyed by address alone, so an OAuth connect must also name the address the
 * owner's id was made from — `accountIdFor(address, server)` with one of that
 * provider's incoming servers, or `accountIdFor(address)` for an id from before
 * host-keying. An account's id is its database's key, which the window cannot
 * change.
 *
 * A password TYPED into the config is the window's own, not a saved secret, so
 * no secret is at stake — but the owner's database is: whatever that sign-in
 * reaches is written into it. So a typed password, too, fills a configured
 * account's runtime only for that account's own user name on its own incoming
 * server (`typedPasswordRefusal`). An account does not change servers in place:
 * its database holds that server's UIDs, folder state and queued changes, and a
 * different server's mailbox replayed against them acts on the wrong messages.
 * Another server is another account (the add flow); the port and connection
 * security of the same server may change freely.
 *
 * An account being added has no registry row yet (the add flow activates it, on
 * main's own sign-in proof, before its first connect). It owns exactly the id
 * the add flow minted from its address and server, `accountIdFor(user, host)`,
 * so its config must map back to that id.
 *
 * Log lines name the account (`accountLogLabel`) and which part of the config
 * differed — never the user name or server it named.
 */
import { accountIdFor, accountLogLabel, createLogger, failureCause, isOAuthMailHostAllowed, oauthMailHostsFor, UserFacingError } from '@sarvinbox/core';

import { getCurrentAccountId } from '../shared';

import { readRegistryAccounts, type RegistryAccount } from './accounts-registry';
import { loadPrimaryAccountId } from './accounts-runtime';
import { hostMismatchMessage, normalizeHost, type VaultCredentialKind } from './vault-credentials';

const logger = createLogger('connect-owner');

/** The account a connection fills, as main's registry knows it. */
export interface ConnectOwner {
  id: string;
  /** Its registry record; null while it is being added (no row yet). */
  account: RegistryAccount | null;
}

/** The parts of a connect config that say which mailbox it signs in to. */
export interface ConnectIdentity {
  username?: unknown;
  host?: unknown;
  oauthProvider?: unknown;
}

/** Which saved secret a connect would be given. */
export type SavedSecretKind = 'password' | 'oauth';

/** The account registry could not be read: nothing can be said about whose a secret is. */
export const ACCOUNT_LIST_UNREADABLE = 'Sarv Inbox could not read its list of accounts, so it did not connect. Try again in a moment.';

/** No account owns the connection (nothing active, nothing named). */
export const NO_CONNECT_OWNER = 'Sarv Inbox could not tell which account this connection is for, so it did not use a saved password or sign-in.';

/**
 * The account `imap:connect` and `smtp:connect` fill: the active account. Before
 * any account is active, the startup database (the legacy `sarvinbox.db`) is the
 * recorded primary account's; with none recorded, the first account to activate
 * adopts it, which is the one the window names. Null when there is none of these.
 */
export function activeConnectOwnerId(named?: string | null): string | null {
  const active = getCurrentAccountId();
  if (active) return active;
  return loadPrimaryAccountId() ?? (typeof named === 'string' && named ? named : null);
}

/**
 * `id` with its registry record, read with the LOUD registry read: an unreadable
 * registry throws (with ACCOUNT_LIST_UNREADABLE), never "not configured". Null
 * when there is no id.
 */
export function connectOwner(id: string | null | undefined): ConnectOwner | null {
  if (typeof id !== 'string' || !id) return null;
  let accounts: RegistryAccount[];
  try {
    accounts = readRegistryAccounts();
  } catch (error) {
    logger.warn(`[Connect] account registry unreadable while resolving ${accountLogLabel(id)} (${failureCause(error)}); not connecting`);
    // A UserFacingError: the connect handlers answer its sentence, not their
    // generic fallback, now that they never pass an error's text (CASA 6.2.1).
    throw new UserFacingError(ACCOUNT_LIST_UNREADABLE);
  }
  return { id, account: accounts.find((account) => account.id === id) ?? null };
}

const userKey = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The names the owner signs in with for `kind`: its address and recorded user names. */
function ownUserNames(account: RegistryAccount, kind: VaultCredentialKind): Set<string> {
  const names = [account.imapConfig?.username, account.email];
  if (kind === 'smtp') names.push(account.smtpConfig?.username);
  return new Set(names.map(userKey).filter(Boolean));
}

const WHAT: Record<VaultCredentialKind, string> = { imap: 'mailbox', smtp: 'sending' };

const notOwnPasswordMessage = (kind: VaultCredentialKind): string =>
  `These settings sign in as a different user than the one your saved ${WHAT[kind]} password belongs to, so it was not sent. Re-enter your password to connect.`;

const NOT_OWN_SIGN_IN = 'This sign-in belongs to a different mailbox than the account being connected, so Sarv Inbox did not use it. Sign in again with this account\'s own address.';

const NOT_THE_ADDED_ACCOUNT = 'These settings are for a different mailbox than the account being added, so Sarv Inbox did not use a saved password or sign-in.';

const NO_SERVER_ON_RECORD = 'Sarv Inbox has no record of this account\'s mail server, so it did not use a saved password or sign-in. Remove the account and add it again.';

/** A configured account's incoming server does not change in place (see the header). */
export const OTHER_INCOMING_SERVER = 'These settings name a different incoming mail server than this account uses. To use another server, add the account again with the new server (Settings → Accounts → Add account); you can then remove this one.';

/** A typed password for another user than the account's own. */
export const OTHER_USER = 'These settings sign in as a different user than this account. To use another mailbox, add it as a new account.';

const NOT_THE_ADDED_MAILBOX = 'These settings are for a different mailbox than the account being added, so Sarv Inbox did not connect.';

const NO_ACCOUNT_TO_CONNECT = 'Sarv Inbox could not tell which account these settings are for, so it did not connect.';

/**
 * Whether `id` is the id an account with this address was given at one of
 * `incomingHosts` — or, with `hostless`, the id from before host-keying.
 */
function idMadeFrom(id: string, username: string, incomingHosts: readonly string[], hostless: boolean): boolean {
  if (!username) return false;
  if (hostless && accountIdFor(username) === id) return true;
  return incomingHosts.some((host) => !!host && accountIdFor(username, host) === id);
}

/** Which part of a config named another mailbox, and what to tell the user. */
interface Mismatch {
  differs: 'account' | 'user' | 'server' | 'provider';
  message: string;
}

function mismatch(owner: ConnectOwner | null, kind: VaultCredentialKind, secret: SavedSecretKind, config: ConnectIdentity): Mismatch | null {
  if (!owner) return { differs: 'account', message: NO_CONNECT_OWNER };
  const username = text(config.username);
  const provider = text(config.oauthProvider);

  const account = owner.account;
  if (!account) {
    // An SMTP password for an account being added: no record to compare with;
    // only the vault entry under its own id can be used (ownerVaultIds).
    if (secret === 'password' && kind === 'smtp') return null;
    // Sending names no incoming server: the provider's own incoming servers stand in.
    const hosts = secret === 'oauth' ? oauthMailHostsFor(provider, 'imap') : [text(config.host)];
    return idMadeFrom(owner.id, username, hosts, false) ? null : { differs: 'account', message: NOT_THE_ADDED_ACCOUNT };
  }

  const incomingHost = text(account.imapConfig?.host);
  if (!normalizeHost(incomingHost)) return { differs: 'server', message: NO_SERVER_ON_RECORD };

  if (secret === 'oauth') {
    if (!ownUserNames(account, 'imap').has(userKey(username))) return { differs: 'user', message: NOT_OWN_SIGN_IN };
    const signedInWith = account.imapConfig?.authMethod === 'oauth2' ? text(account.imapConfig?.oauthProvider) : '';
    if ((signedInWith && signedInWith !== provider) || !isOAuthMailHostAllowed(provider, 'imap', incomingHost)) {
      return { differs: 'provider', message: NOT_OWN_SIGN_IN };
    }
    // The registry row can be rewritten by the window; the id cannot.
    if (!idMadeFrom(owner.id, username, oauthMailHostsFor(provider, 'imap'), true)) return { differs: 'account', message: NOT_OWN_SIGN_IN };
    return null;
  }

  if (!ownUserNames(account, kind).has(userKey(username))) return { differs: 'user', message: notOwnPasswordMessage(kind) };
  const recordedHost = kind === 'imap' ? incomingHost : text(account.smtpConfig?.host);
  if (normalizeHost(recordedHost) && normalizeHost(text(config.host)) !== normalizeHost(recordedHost)) {
    // Re-entering the password would not help for the incoming server: it
    // does not change in place (typedPasswordRefusal). Sending may move.
    return { differs: 'server', message: kind === 'imap' ? OTHER_INCOMING_SERVER : hostMismatchMessage(kind, text(config.host), recordedHost) };
  }
  return null;
}

/** Why a typed password must not fill `owner`'s runtime (see typedPasswordRefusal). */
function typedMismatch(owner: ConnectOwner | null, config: ConnectIdentity): Mismatch | null {
  if (!owner) return { differs: 'account', message: NO_ACCOUNT_TO_CONNECT };
  const username = text(config.username);
  const account = owner.account;
  // Being added: exactly the mailbox its id was minted from.
  if (!account) {
    return idMadeFrom(owner.id, username, [text(config.host)], false) ? null : { differs: 'account', message: NOT_THE_ADDED_MAILBOX };
  }
  if (!ownUserNames(account, 'imap').has(userKey(username))) return { differs: 'user', message: OTHER_USER };
  const recordedHost = text(account.imapConfig?.host);
  if (normalizeHost(recordedHost) && normalizeHost(text(config.host)) !== normalizeHost(recordedHost)) {
    return { differs: 'server', message: OTHER_INCOMING_SERVER };
  }
  return null;
}

/**
 * Why a connect with a password TYPED into `config` must not fill `owner`'s
 * runtime (its database), or null when it may. The password is the window's
 * own, so no saved secret is at stake; the owner's database is:
 *
 *   - no owner: refused;
 *   - an account being added (no registry row): the config must map to its id,
 *     `accountIdFor(user, host)`;
 *   - a configured account: the user name must be one of its own and the host
 *     the incoming server its record carries (port and connection security
 *     may differ). An account with no server on record has nothing to compare.
 *
 * The IMAP rule only: a sending server may change with a typed password.
 * A refusal is logged (account label and which part differed, nothing else).
 */
export function typedPasswordRefusal(owner: ConnectOwner | null, config: ConnectIdentity): string | null {
  const found = typedMismatch(owner, config);
  if (!found) return null;
  logger.warn(`[Connect] not connecting ${owner ? accountLogLabel(owner.id) : 'a connection with no account'} with a typed password: the settings name another ${found.differs}`);
  return found.message;
}

/**
 * Why a connect that fills `owner`'s runtime must not be given the saved
 * `secret` for `config`, or null when the config names the owner's own mailbox:
 *
 *   - no owner: refused;
 *   - an account being added (no registry row): the config must map to its id,
 *     `accountIdFor(user, host)` — for OAuth, with the host one of that
 *     provider's incoming servers; a sending password has nothing to compare;
 *   - a configured account: the user name must be one of its own (its address,
 *     or a user name its registry record carries for this kind), and
 *       - a password: the host must be the one its record carries for this kind
 *         (an SMTP server that was never recorded is left to the vault's own
 *         binding of the password to its host);
 *       - OAuth: its recorded incoming server must be that provider's, an
 *         OAuth account's provider must be the one it signed in with, and the
 *         address must be the one the account's id was made from.
 *
 * A refusal is logged (account label and which part differed, nothing else).
 */
export function ownMailboxRefusal(
  owner: ConnectOwner | null,
  kind: VaultCredentialKind,
  secret: SavedSecretKind,
  config: ConnectIdentity,
): string | null {
  const found = mismatch(owner, kind, secret, config);
  if (!found) return null;
  logger.warn(`[Connect] not using the saved ${kind} ${secret === 'oauth' ? 'sign-in' : 'password'} for ${owner ? accountLogLabel(owner.id) : 'a connection with no account'}: the settings name another ${found.differs}`);
  return found.message;
}

/** Whether `config` names `owner`'s own mailbox for `secret` (no refusal, nothing logged). */
export function isOwnMailbox(owner: ConnectOwner | null, kind: VaultCredentialKind, secret: SavedSecretKind, config: ConnectIdentity): boolean {
  return mismatch(owner, kind, secret, config) === null;
}

/**
 * The owner `id` when `config` names its own mailbox for `secret`, else the
 * refusal to show. Throws like `connectOwner` when the registry cannot be read.
 */
export function resolveConnectOwner(
  id: string | null | undefined,
  kind: VaultCredentialKind,
  secret: SavedSecretKind,
  config: ConnectIdentity,
): { owner: ConnectOwner } | { refusal: string } {
  const owner = connectOwner(id);
  if (!owner) {
    ownMailboxRefusal(owner, kind, secret, config); // says so in the log
    return { refusal: NO_CONNECT_OWNER };
  }
  const refusal = ownMailboxRefusal(owner, kind, secret, config);
  return refusal === null ? { owner } : { refusal };
}
