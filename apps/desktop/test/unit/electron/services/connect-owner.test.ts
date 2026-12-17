import { accountIdFor, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The rules for whose saved sign-in a mail connection may use (CASA 3.1.4,
 * connect-owner.ts), one by one. The handlers that apply them are driven end
 * to end in connect-owner-binding.test.ts.
 *
 * What breaks if this file fails: a connect that fills account X's runtime is
 * given another configured mailbox's saved password or OAuth token because the
 * window's config named that mailbox; or one of X's own legitimate configs
 * (its address in another case, a recorded sending user name, a documented
 * provider alias, an account being added, a password account switching to its
 * own OAuth sign-in) is refused.
 */

const h = vi.hoisted(() => ({
  current: null as string | null,
  primary: null as string | null,
  registry: [] as Array<Record<string, unknown>>,
  registryThrows: false,
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/sarvinbox-connect-owner-unit', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/shared', () => ({ getCurrentAccountId: () => h.current }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ loadPrimaryAccountId: () => h.primary }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => {
    if (h.registryThrows) throw new Error('SQLITE_CORRUPT at /Users/someone/Library/sarvinbox-core.db');
    return h.registry;
  },
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import {
  ACCOUNT_LIST_UNREADABLE,
  NO_CONNECT_OWNER,
  OTHER_INCOMING_SERVER,
  OTHER_USER,
  activeConnectOwnerId,
  connectOwner,
  isOwnMailbox,
  ownMailboxRefusal,
  resolveConnectOwner,
  typedPasswordRefusal,
  type ConnectOwner,
} from '../../../../electron/services/connect-owner';
import { hostMismatchMessage } from '../../../../electron/services/vault-credentials';

const PASSWORD_ROW = {
  id: 'acct-x', email: 'X@Corp.example',
  imapConfig: { host: 'imap.corp.example', username: 'x-login', authMethod: 'password' },
  smtpConfig: { host: 'smtp.corp.example', username: 'x-relay' },
  smtpConfigured: true,
};
const GMAIL_ROW = {
  id: accountIdFor('g@gmail.com', 'imap.gmail.com'), email: 'g@gmail.com',
  imapConfig: { host: 'imap.gmail.com', username: 'g@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' },
  smtpConfig: null, smtpConfigured: false,
};
const owned = (row: { id: string } & Record<string, unknown>): ConnectOwner => ({ id: row.id, account: row as never });
const adding = (id: string): ConnectOwner => ({ id, account: null });

let logs: CapturedLogs;
beforeEach(() => {
  h.current = null;
  h.primary = null;
  h.registry = [PASSWORD_ROW, GMAIL_ROW];
  h.registryThrows = false;
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => {
  logs.stop();
  // A refusal names the account by its label and the part that differed:
  // never an address, a user name or a server.
  expect(logs.lines.filter((line) => /@|corp\.example|gmail\.com|x-login|\/Users\//.test(line))).toEqual([]);
});

describe('activeConnectOwnerId: the account imap:connect and smtp:connect fill', () => {
  // Breaks: the window's id (not the active account) decides whose password
  // the active account's engine is connected with.
  it('is the active account, whatever the window names', () => {
    h.current = 'acct-active';
    h.primary = 'acct-primary';
    expect(activeConnectOwnerId('acct-named')).toBe('acct-active');
  });

  // Breaks: before any account is active, the legacy startup database (the
  // primary's) is filled with the mail of whichever account the window names.
  it('before any account is active, is the recorded primary, then the named account, then none', () => {
    h.primary = 'acct-primary';
    expect(activeConnectOwnerId('acct-named')).toBe('acct-primary');
    h.primary = null;
    expect(activeConnectOwnerId('acct-named')).toBe('acct-named');
    expect(activeConnectOwnerId('')).toBeNull();
    expect(activeConnectOwnerId(undefined)).toBeNull();
  });
});

describe('connectOwner', () => {
  // Breaks: an account being added (no registry row yet) is mistaken for a
  // configured one, or a configured one for an account being added.
  it('carries the registry row of a configured account, and none for one being added', () => {
    expect(connectOwner('acct-x')).toEqual({ id: 'acct-x', account: PASSWORD_ROW });
    expect(connectOwner('acct-new')).toEqual({ id: 'acct-new', account: null });
    expect(connectOwner(null)).toBeNull();
    expect(connectOwner('')).toBeNull();
  });

  // Breaks: an unreadable registry reads as "being added" (or as "no other
  // account"), and a saved secret is released on a guess; or the database's
  // error text (a path under the home folder) reaches the user or the log.
  it('throws a fixed message when the registry cannot be read', () => {
    h.registryThrows = true;
    expect(() => connectOwner('acct-x')).toThrow(ACCOUNT_LIST_UNREADABLE);
    expect(logs.lines).toEqual([expect.stringContaining('account registry unreadable')]);
  });
});

describe('ownMailboxRefusal — a configured password account', () => {
  const owner = owned(PASSWORD_ROW);

  // Breaks: an account connecting with its own settings is refused — in
  // another case, with a trailing root dot, or by its address instead of its
  // login name.
  it('accepts the account\'s own user names and server', () => {
    expect(ownMailboxRefusal(owner, 'imap', 'password', { username: 'x-login', host: 'imap.corp.example' })).toBeNull();
    expect(ownMailboxRefusal(owner, 'imap', 'password', { username: ' x@corp.EXAMPLE ', host: 'IMAP.corp.example.' })).toBeNull();
    expect(ownMailboxRefusal(owner, 'smtp', 'password', { username: 'x-relay', host: 'smtp.corp.example' })).toBeNull();
    expect(logs.lines).toEqual([]);
  });

  // THE gap. Breaks: another user name (another mailbox, on the same server
  // or elsewhere) gets the account's saved password.
  it('refuses another user name', () => {
    const message = ownMailboxRefusal(owner, 'imap', 'password', { username: 'y@corp.example', host: 'imap.corp.example' });
    expect(message).toBe('These settings sign in as a different user than the one your saved mailbox password belongs to, so it was not sent. Re-enter your password to connect.');
    expect(ownMailboxRefusal(owner, 'smtp', 'password', { username: 'y@corp.example', host: 'smtp.corp.example' })).toContain('saved sending password');
    // The IMAP login is not the sending relay's user name, nor the other way round.
    expect(ownMailboxRefusal(owner, 'imap', 'password', { username: 'x-relay', host: 'imap.corp.example' })).not.toBeNull();
    expect(logs.lines).toEqual(expect.arrayContaining([expect.stringContaining('the settings name another user')]));
  });

  // Breaks: a config naming another server gets the password (the vault
  // binding catches it too; this is the registry's own record). Changed
  // deliberately (1.5.3): for the incoming server the message used to ask to
  // re-enter the password — a typed password for another incoming server is
  // refused now too (typedPasswordRefusal), so it says what to do instead.
  it('refuses another server than the one the registry records, saying what to do', () => {
    expect(ownMailboxRefusal(owner, 'imap', 'password', { username: 'x-login', host: 'imap.other.example' }))
      .toBe(OTHER_INCOMING_SERVER);
    expect(ownMailboxRefusal(owner, 'smtp', 'password', { username: 'x-relay', host: 'smtp.other.example' }))
      .toBe(hostMismatchMessage('smtp', 'smtp.other.example', 'smtp.corp.example'));
  });

  // Breaks: a legacy account whose sending server was never recorded can no
  // longer send with the password the vault bound to that server.
  it('leaves an unrecorded sending server to the vault\'s own binding', () => {
    const noSmtp = owned({ ...PASSWORD_ROW, smtpConfig: null });
    expect(ownMailboxRefusal(noSmtp, 'smtp', 'password', { username: 'x-login', host: 'smtp.derived.example' })).toBeNull();
    expect(ownMailboxRefusal(noSmtp, 'smtp', 'password', { username: 'someone-else', host: 'smtp.derived.example' })).not.toBeNull();
  });

  // Breaks: a registry row with no server is treated as "any server".
  it('refuses when the registry records no incoming server for the account', () => {
    const noServer = owned({ ...PASSWORD_ROW, imapConfig: { username: 'x-login' } });
    expect(ownMailboxRefusal(noServer, 'imap', 'password', { username: 'x-login', host: 'imap.corp.example' })).toContain('no record of this account\'s mail server');
    expect(ownMailboxRefusal(owned({ ...PASSWORD_ROW, imapConfig: null }), 'smtp', 'oauth', { username: 'x-login', oauthProvider: 'gmail' })).not.toBeNull();
  });
});

describe('ownMailboxRefusal — OAuth', () => {
  const NOT_OWN = 'This sign-in belongs to a different mailbox than the account being connected, so Sarv Inbox did not use it. Sign in again with this account\'s own address.';

  // Breaks: a Gmail account can no longer connect or send with its own token.
  it('accepts the account\'s own address at its own provider, for incoming and sending', () => {
    const owner = owned(GMAIL_ROW);
    expect(ownMailboxRefusal(owner, 'imap', 'oauth', { username: 'G@gmail.com', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBeNull();
    expect(ownMailboxRefusal(owner, 'smtp', 'oauth', { username: 'g@gmail.com', host: 'smtp.gmail.com', oauthProvider: 'gmail' })).toBeNull();
  });

  // THE gap with tokens. Breaks: the account is connected with another
  // address's token, or with a token from another provider for its address.
  it('refuses another address, and another provider', () => {
    const owner = owned(GMAIL_ROW);
    expect(ownMailboxRefusal(owner, 'imap', 'oauth', { username: 'h@gmail.com', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBe(NOT_OWN);
    expect(ownMailboxRefusal(owner, 'smtp', 'oauth', { username: 'g@gmail.com', host: 'smtp.office365.com', oauthProvider: 'microsoft' })).toBe(NOT_OWN);
    expect(logs.lines).toEqual(expect.arrayContaining([
      expect.stringContaining('the settings name another user'),
      expect.stringContaining('the settings name another provider'),
    ]));
  });

  // Breaks: replacing an app-password account with a browser sign-in for the
  // same address and server is refused; or a password account on its own
  // server is connected with a token for the same address at another provider
  // (a different mailbox).
  it('lets a password account use its own address\'s sign-in only at its own server\'s provider', () => {
    const atGmail = owned({ ...GMAIL_ROW, imapConfig: { host: 'imap.gmail.com', username: 'g@gmail.com', authMethod: 'password' } });
    expect(ownMailboxRefusal(atGmail, 'imap', 'oauth', { username: 'g@gmail.com', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBeNull();
    expect(ownMailboxRefusal(owned(PASSWORD_ROW), 'imap', 'oauth', { username: 'x@corp.example', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBe(NOT_OWN);
  });

  // The window writes the registry too (accounts:save). Breaks: rewriting an
  // OAuth account's row to another address makes that address's token the
  // account's — its database filled with the other mailbox.
  it('needs the address the account\'s id was made from, whatever its registry row says', () => {
    const rewritten = owned({ ...GMAIL_ROW, email: 'h@gmail.com', imapConfig: { ...GMAIL_ROW.imapConfig, username: 'h@gmail.com' } });
    expect(ownMailboxRefusal(rewritten, 'imap', 'oauth', { username: 'h@gmail.com', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBe(NOT_OWN);
    expect(logs.lines).toEqual([expect.stringContaining('the settings name another account')]);
  });

  // Breaks: an OAuth account whose id predates host-keying (acct-<address>)
  // can no longer connect, or one made at a provider's documented alias server.
  it('accepts an id from before host-keying, and one made at a provider\'s alias server', () => {
    const legacy = owned({ ...GMAIL_ROW, id: accountIdFor('g@gmail.com') });
    expect(ownMailboxRefusal(legacy, 'imap', 'oauth', { username: 'g@gmail.com', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBeNull();
    const alias = owned({ ...GMAIL_ROW, id: accountIdFor('g@gmail.com', 'imap.googlemail.com'), imapConfig: { ...GMAIL_ROW.imapConfig, host: 'imap.googlemail.com' } });
    expect(ownMailboxRefusal(alias, 'smtp', 'oauth', { username: 'g@gmail.com', host: 'smtp.gmail.com', oauthProvider: 'gmail' })).toBeNull();
  });
});

describe('ownMailboxRefusal — an account being added (no registry row)', () => {
  const id = accountIdFor('new@new.example', 'imap.new.example');

  // Breaks: adding an account cannot use the sign-in made for it.
  it('accepts the settings its id was minted from', () => {
    expect(ownMailboxRefusal(adding(id), 'imap', 'password', { username: 'new@new.example', host: 'imap.new.example' })).toBeNull();
    const gmailId = accountIdFor('n@gmail.com', 'imap.gmail.com');
    expect(ownMailboxRefusal(adding(gmailId), 'imap', 'oauth', { username: 'n@gmail.com', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBeNull();
    // Sending names no incoming server: the provider's own incoming servers stand in.
    expect(ownMailboxRefusal(adding(gmailId), 'smtp', 'oauth', { username: 'n@gmail.com', host: 'smtp.gmail.com', oauthProvider: 'gmail' })).toBeNull();
    // A sending password has no record to compare with; only its own vault id is searched.
    expect(ownMailboxRefusal(adding(id), 'smtp', 'password', { username: 'anyone', host: 'smtp.anywhere.example' })).toBeNull();
  });

  // Breaks: an account being added is filled with another mailbox's mail,
  // signed in with that mailbox's saved password or token.
  it('refuses settings for another mailbox', () => {
    const refusal = 'These settings are for a different mailbox than the account being added, so Sarv Inbox did not use a saved password or sign-in.';
    expect(ownMailboxRefusal(adding(id), 'imap', 'password', { username: 'y@y.example', host: 'imap.y.example' })).toBe(refusal);
    expect(ownMailboxRefusal(adding(id), 'imap', 'oauth', { username: 'h@gmail.com', host: 'imap.gmail.com', oauthProvider: 'gmail' })).toBe(refusal);
    expect(ownMailboxRefusal(adding(id), 'smtp', 'oauth', { username: 'h@gmail.com', host: 'smtp.gmail.com', oauthProvider: 'gmail' })).toBe(refusal);
    expect(ownMailboxRefusal(adding(id), 'imap', 'password', { host: 'imap.new.example' })).toBe(refusal);
  });
});

describe('no owner, and the helpers built on the rule', () => {
  // Breaks: a connect nobody owns gets a saved secret.
  it('refuses a connection no account owns', () => {
    expect(ownMailboxRefusal(null, 'imap', 'password', { username: 'x-login', host: 'imap.corp.example' })).toBe(NO_CONNECT_OWNER);
  });

  it('resolveConnectOwner answers the owner, or the refusal', () => {
    expect(resolveConnectOwner('acct-x', 'imap', 'password', { username: 'x-login', host: 'imap.corp.example' })).toEqual({ owner: { id: 'acct-x', account: PASSWORD_ROW } });
    expect(resolveConnectOwner('acct-x', 'imap', 'password', { username: 'other', host: 'imap.corp.example' })).toEqual({ refusal: expect.stringContaining('different user') });
    expect(resolveConnectOwner(null, 'smtp', 'oauth', {})).toEqual({ refusal: NO_CONNECT_OWNER });
  });

  // Breaks: the self-heal's quiet check fills app.log with refusals for
  // connects that were never refused.
  it('isOwnMailbox answers without logging', () => {
    expect(isOwnMailbox(owned(PASSWORD_ROW), 'imap', 'password', { username: 'x-login', host: 'imap.corp.example' })).toBe(true);
    expect(isOwnMailbox(owned(PASSWORD_ROW), 'imap', 'password', { username: 'other', host: 'imap.corp.example' })).toBe(false);
    expect(isOwnMailbox(null, 'imap', 'password', {})).toBe(false);
    expect(logs.lines).toEqual([]);
  });
});

// What breaks if this block fails (1.5.3): a password TYPED into a connect
// config fills the active account's database with whatever mailbox it signs in
// to — another user's, or the same address on another server (Settings used to
// change an account's server this way, dialling a second server's mailbox into
// a database that holds the first one's UIDs and queued changes). Or the
// account's own re-entered password stops working.
describe('typedPasswordRefusal — the mailbox a typed password may fill', () => {
  const owner = owned(PASSWORD_ROW);

  // Breaks: re-entering the password, or changing the port or security, fails.
  it('accepts the account\'s own user names on its own incoming server, in any case or spelling', () => {
    expect(typedPasswordRefusal(owner, { username: 'x-login', host: 'imap.corp.example' })).toBeNull();
    expect(typedPasswordRefusal(owner, { username: ' x@corp.EXAMPLE ', host: 'IMAP.corp.example.' })).toBeNull();
    expect(logs.lines).toEqual([]);
  });

  // THE flow. Breaks: another incoming server is dialled into the account.
  it('refuses another incoming server, and says what to do instead', () => {
    expect(typedPasswordRefusal(owner, { username: 'x-login', host: 'imap.new.example' })).toBe(OTHER_INCOMING_SERVER);
    // The sending server is not the incoming one.
    expect(typedPasswordRefusal(owner, { username: 'x-login', host: 'smtp.corp.example' })).toBe(OTHER_INCOMING_SERVER);
    expect(logs.lines).toEqual([
      expect.stringContaining('with a typed password: the settings name another server'),
      expect.stringContaining('with a typed password: the settings name another server'),
    ]);
  });

  // Breaks: another user's mailbox (on the same server or elsewhere) is synced
  // into the account. The sending relay's user name is not an IMAP login.
  it('refuses another user', () => {
    expect(typedPasswordRefusal(owner, { username: 'someone-else', host: 'imap.corp.example' })).toBe(OTHER_USER);
    expect(typedPasswordRefusal(owner, { username: 'x-relay', host: 'imap.corp.example' })).toBe(OTHER_USER);
    expect(typedPasswordRefusal(owner, { username: undefined, host: 'imap.corp.example' })).toBe(OTHER_USER);
  });

  // Breaks: an account whose record names no incoming server can never be
  // reconnected with its password (it has no saved one it may use either).
  it('has nothing to compare when the account records no incoming server', () => {
    const noServer = owned({ ...PASSWORD_ROW, imapConfig: { username: 'x-login' } });
    expect(typedPasswordRefusal(noServer, { username: 'x-login', host: 'imap.anywhere.example' })).toBeNull();
    expect(typedPasswordRefusal(noServer, { username: 'someone-else', host: 'imap.anywhere.example' })).toBe(OTHER_USER);
  });

  // Breaks: adding an account cannot connect with the password typed for it,
  // or a fresh account is filled with another mailbox.
  it('for an account being added, accepts exactly the mailbox its id was minted from', () => {
    const id = accountIdFor('new@added.example', 'imap.added.example');
    expect(typedPasswordRefusal(adding(id), { username: 'New@Added.example', host: 'imap.added.example' })).toBeNull();
    expect(typedPasswordRefusal(adding(id), { username: 'new@added.example', host: 'imap.elsewhere.example' }))
      .toBe('These settings are for a different mailbox than the account being added, so Sarv Inbox did not connect.');
    expect(typedPasswordRefusal(adding(id), { username: 'other@added.example', host: 'imap.added.example' })).not.toBeNull();
  });

  // Breaks: a connection no account owns is dialled into whatever is open.
  it('refuses a connection no account owns', () => {
    expect(typedPasswordRefusal(null, { username: 'x-login', host: 'imap.corp.example' }))
      .toBe('Sarv Inbox could not tell which account these settings are for, so it did not connect.');
    expect(logs.lines).toEqual([expect.stringContaining('a connection with no account')]);
  });
});
