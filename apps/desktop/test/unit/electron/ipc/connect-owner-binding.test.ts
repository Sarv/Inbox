import { accountIdFor, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA 3.1.4: whose saved sign-in a mail connection may use, through main's
 * REAL connect handlers (imap:connect, accounts:backgroundSync, smtp:connect,
 * smtp:connectFor), the REAL vault over the fake core DB and the REAL rules in
 * connect-owner.ts. The account registry, the token store, the IMAP engine and
 * the SMTP client are stand-ins.
 *
 * What breaks if this file fails: the window — which renders untrusted mail —
 * names another configured mailbox Y in a connect config, and main connects
 * account X's runtime to Y with Y's saved password or OAuth token, so Y's mail
 * is written into X's database or X's sends leave through Y. Or a legitimate
 * flow stops working: an account connecting with its own settings, adding an
 * account, changing an account's server in Settings, a legacy account whose
 * password older versions saved under another id, sending as a non-active
 * account, signing in with OAuth to an account's own address.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  current: null as string | null,
  primary: null as string | null,
  noEngine: false,
  registry: [] as Array<Record<string, unknown>>,
  registryUnreadable: false,
  getToken: vi.fn(async (_provider: string, email: string, _protocol: string, _host: string) => `token-for-${email}`),
  /** The try-out connection of settings the user changed: the server takes them. */
  probeConnect: vi.fn(async (_cfg: Record<string, unknown>) => {}),
  smtpConnect: vi.fn(async (_cfg: Record<string, unknown>) => {}),
  smtpClient: null as unknown,
  smtpClients: new Map<string, unknown>(),
  engine: {
    isConnected: vi.fn(() => false),
    connect: vi.fn(async (_cfg: Record<string, unknown>) => {}),
    isConnectedWith: vi.fn((_cfg: unknown) => false),
    isRealTimeActive: vi.fn(() => false),
    initializePool: vi.fn(async () => {}),
    isConnecting: vi.fn(() => false),
    isForceReconnecting: vi.fn(() => false),
    forceReconnect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    processPendingOps: vi.fn(async () => {}),
    stopRealTime: vi.fn(async () => {}),
    startRealTime: vi.fn(async () => 'idle'),
    syncAll: vi.fn(async () => ({})),
    onDisconnect: vi.fn(), onReconnect: vi.fn(), onReconnecting: vi.fn(), onReconnectFailed: vi.fn(), onAuthError: vi.fn(), onSecurityError: vi.fn(),
    on: vi.fn(), removeListener: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  app: { getPath: () => '/tmp/sarvinbox-connect-owner-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'))![1],
  },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
}));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  // The try-out connection changed settings get first (and the credential probe): the server takes them.
  ImapFlowClient: class {
    setShuttingDown() { /* no-op */ }
    on() { /* no-op */ }
    connect = h.probeConnect;
    disconnect = async () => {};
  },
  SMTPClient: class {
    connect = h.smtpConnect;
    isConnected = () => false;
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => {
    if (h.registryUnreadable) throw new Error('SQLITE_NOTADB: file is not a database');
    return h.registry;
  },
  registryAccountEmail: () => '',
}));
vi.mock('../../../../electron/services/quota-backoff', () => ({
  createQuotaBackoff: () => ({ remainingMs: () => 0, forgetTimeout: vi.fn(), networkChanged: vi.fn(), park: vi.fn(), clear: vi.fn(), parkOnError: () => ({ reason: null }) }),
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => null,
  requireStorage: () => ({}),
  getStorageFor: () => null,
  getSyncEngine: () => (h.noEngine ? null : h.engine),
  getSyncEngineFor: () => h.engine,
  requireSyncEngine: () => h.engine,
  getMainWindow: () => null,
  sendToWindow: vi.fn(),
  getCurrentAccountId: () => h.current,
  setCurrentAccount: vi.fn(),
  getIsQuitting: () => false,
  getSystemSuspended: () => false,
  getSmtpClient: () => h.smtpClient,
  setSmtpClient: (client: unknown) => { h.smtpClient = client; },
  getSmtpClientFor: (id: string) => h.smtpClients.get(id) ?? null,
  setSmtpClientFor: (id: string, client: unknown) => { h.smtpClients.set(id, client); },
  getAccountIdForStorage: () => null,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: { getFolders: async () => [] }, syncEngine: h.engine, smtpClient: null })),
  accountInboxUnread: vi.fn(() => 0),
  accountDbExists: () => false,
  loadPrimaryAccountId: () => h.primary,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: h.getToken, attachImapBearer: (c: unknown) => c }));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: vi.fn() }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: vi.fn(async () => {}), loadImapAccount: vi.fn(), clearImapAccount: vi.fn(), forgetImapAccountFor: vi.fn(),
}));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => 'someone@example.org', setPipelineUserProfile: vi.fn(), provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(), getPipelineUserName: vi.fn(() => 'Me'),
}));
vi.mock('../../../../electron/services/outbox-service', () => ({
  wakeOutboxOf: vi.fn(async () => {}),
  getOutboxQueue: vi.fn(), drainOutbox: vi.fn(async () => {}), getOutboxQueueForAccount: vi.fn(),
  drainOutboxForAccount: vi.fn(async () => {}), notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn() }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerSmtpHandlers } from '../../../../electron/ipc/smtp-handlers';
import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import { ACCOUNT_LIST_UNREADABLE, OTHER_INCOMING_SERVER, OTHER_USER } from '../../../../electron/services/connect-owner';
import { setAccountSecrets } from '../../../../electron/services/secure-credential-store';
import { captureRegistryForLegacyBinding } from '../../../../electron/services/vault-credentials';

/** One configured password mailbox: its registry row, connect configs and saved passwords. */
function passwordAccount(user: string, imapHost: string, smtpHost: string) {
  const imap = { host: imapHost, port: 993, secure: true, security: 'ssl', username: user, authMethod: 'password' };
  const smtp = { host: smtpHost, port: 465, secure: true, security: 'ssl', username: user, authMethod: 'password' };
  const id = accountIdFor(user, imapHost);
  const passwords = { imap: `imap-pw-of-${user}`, smtp: `smtp-pw-of-${user}` };
  return {
    id, imap, smtp, passwords,
    row: { id, email: user, imapConfig: imap, smtpConfig: smtp, smtpConfigured: true },
    vault: () => setAccountSecrets(id, {
      imap: { password: passwords.imap, host: imapHost, allowPlaintext: false },
      smtp: { password: passwords.smtp, host: smtpHost, allowPlaintext: false },
    }),
  };
}

/** One configured Gmail account signed in with OAuth. */
function gmailAccount(user: string) {
  const imap = { host: 'imap.gmail.com', port: 993, secure: true, username: user, authMethod: 'oauth2', oauthProvider: 'gmail' };
  const smtp = { host: 'smtp.gmail.com', port: 465, secure: true, username: user, authMethod: 'oauth2', oauthProvider: 'gmail' };
  const id = accountIdFor(user, 'imap.gmail.com');
  return { id, imap, smtp, row: { id, email: user, imapConfig: imap, smtpConfig: smtp, smtpConfigured: true } };
}

const X = passwordAccount('x@x.example', 'imap.x.example', 'smtp.x.example');
/** One server for receiving and sending, as many providers have. */
const Y = passwordAccount('y@y.example', 'mail.y.example', 'mail.y.example');
/** Another user on X's own servers. */
const X2 = passwordAccount('x2@x.example', 'imap.x.example', 'smtp.x.example');
const G = gmailAccount('g@gmail.com');
const GH = gmailAccount('h@gmail.com');

const imapConnect = (config: Record<string, unknown>, accountId?: string) => h.handlers.get('imap:connect')!({}, config, accountId);
const backgroundSync = (accountId: string, config: Record<string, unknown>) => h.handlers.get('accounts:backgroundSync')!({}, { accountId, config });
const smtpConnect = (config: Record<string, unknown>, accountId?: string) => h.handlers.get('smtp:connect')!({}, config, accountId);
const smtpConnectFor = (accountId: string, config: Record<string, unknown>) => h.handlers.get('smtp:connectFor')!({}, accountId, config);

/** Every password any IMAP dial or SMTP connect carried. */
const passwordsSent = () => [...h.engine.connect.mock.calls, ...h.smtpConnect.mock.calls].map(([cfg]) => (cfg as { password?: string }).password);

let logs: CapturedLogs;

beforeEach(async () => {
  resetFakeCoreDb();
  h.handlers.clear();
  h.current = X.id;
  h.primary = null;
  h.noEngine = false;
  h.registryUnreadable = false;
  h.registry = [X.row, Y.row, X2.row, G.row, GH.row];
  // The startup snapshot the legacy binding reads (nothing older than this run).
  captureRegistryForLegacyBinding();
  h.getToken.mockClear();
  h.smtpConnect.mockReset().mockResolvedValue(undefined);
  h.smtpClient = null;
  h.smtpClients.clear();
  h.engine.connect.mockReset().mockResolvedValue(undefined);
  h.engine.isConnected.mockReset().mockReturnValue(false);
  h.engine.isConnectedWith.mockReset().mockImplementation((cfg) => h.engine.connect.mock.calls.some(([c]) => c === cfg));
  await X.vault();
  await Y.vault();
  await X2.vault();
  registerSyncHandlers();
  registerSmtpHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});

afterEach(() => {
  logs.stop();
  // No password reaches the log on any path below, and a refusal names the
  // account by its label, never the other mailbox's address.
  for (const account of [X, Y, X2]) {
    expect(logs.containing(account.passwords.imap)).toEqual([]);
    expect(logs.containing(account.passwords.smtp)).toEqual([]);
  }
  expect(logs.lines.filter((line) => line.includes('[connect-owner]') && /@|\.example/.test(line))).toEqual([]);
});

describe('imap:connect fills the ACTIVE account: only its own saved password', () => {
  // Breaks: a saved account can no longer reconnect with its own settings.
  it('connects the active account with its own saved password', async () => {
    expect(await imapConnect(X.imap, X.id)).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ username: X.imap.username, password: X.passwords.imap }));
  });

  // THE gap. Breaks: the window names mailbox Y, and Y's saved password signs
  // the active account's engine in to Y — Y's mail lands in X's database.
  it('gives the active account no other account\'s password when the window names that account', async () => {
    const res = await imapConnect(Y.imap, Y.id);
    expect(res).toEqual({ success: false, error: expect.stringContaining('Re-enter your password'), retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(passwordsSent()).not.toContain(Y.passwords.imap);
    // Said in app.log by account label and which part differed (afterEach: no address).
    expect(logs.containing('[connect-owner]')).toEqual([expect.stringContaining('the settings name another user')]);
  });

  // Breaks: naming the active account but sending another mailbox's settings
  // still found that mailbox's password under the id derived from them.
  it('gives it no other account\'s password when the window names the active account with another mailbox\'s settings', async () => {
    const res = await imapConnect(Y.imap, X.id);
    expect(res).toMatchObject({ success: false, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: another user on the same server is signed in to with the active
  // account's password (a lockout on that user, and the wrong mailbox if the
  // passwords match).
  it('does not send its own password as another user on the same server', async () => {
    const res = await imapConnect(X2.imap, X.id);
    expect(res).toEqual({
      success: false,
      error: 'These settings sign in as a different user than the one your saved mailbox password belongs to, so it was not sent. Re-enter your password to connect.',
      retryable: false,
    });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Changed deliberately (1.5.3): this used to pin that a password typed with
  // a NEW server was used as given — "changing the server in Settings". That
  // dialled the other server into the account's database (whose UIDs, folder
  // state and queued changes are its old server's), while the window saved the
  // account again under the new server's id: a second account with an empty
  // database after restart. An account no longer moves servers in place; a
  // typed password still signs in to its own server (below).
  // Breaks: a typed password fills the active account's database with another
  // server's mailbox.
  it('refuses a typed password for another incoming server, without dialling', async () => {
    const edited = { ...X.imap, host: 'imap.new.example', password: 'typed-in-the-form' };
    const res = await imapConnect(edited, accountIdFor(X.imap.username, 'imap.new.example'));
    expect(res).toEqual({ success: false, error: OTHER_INCOMING_SERVER, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
    // The account the edit named does not matter: the active one is filled.
    expect(await imapConnect(edited, X.id)).toEqual({ success: false, error: OTHER_INCOMING_SERVER, retryable: false });
    expect(logs.containing('[connect-owner]')).toEqual([
      expect.stringContaining('with a typed password: the settings name another server'),
      expect.stringContaining('with a typed password: the settings name another server'),
    ]);
  });

  // Breaks: a typed password signs the active account in as another user (on
  // its own server or another) and that mailbox is synced into its database.
  it('refuses a typed password for another user, without dialling', async () => {
    expect(await imapConnect({ ...X2.imap, password: 'typed' }, X.id)).toEqual({ success: false, error: OTHER_USER, retryable: false });
    expect(await imapConnect({ ...Y.imap, password: 'typed' }, Y.id)).toEqual({ success: false, error: OTHER_USER, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: re-entering the password (Settings, the reconnect dialog) stops
  // working, or a changed port / connection security / host spelling with it.
  it('uses a typed password for the account\'s own user on its own server, port and security as given', async () => {
    const typed = { ...X.imap, host: 'IMAP.X.Example.', username: 'X@x.example', port: 143, secure: false, security: 'starttls', password: 'typed-in-the-form' };
    expect(await imapConnect(typed, X.id)).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ port: 143, security: 'starttls', password: 'typed-in-the-form' }));
  });

  // Changed deliberately (1.5.3): the message used to ask to re-enter the
  // password for the new server — which is now refused too, so it says what
  // to do instead. Breaks: a new server without a typed password waits 10 s
  // and then says "Credentials not ready — will retry" for good.
  it('says at once that the server cannot change, when the server changed and none was typed', async () => {
    const res = await imapConnect({ ...X.imap, host: 'imap.new.example' }, accountIdFor(X.imap.username, 'imap.new.example'));
    expect(res).toEqual({ success: false, error: OTHER_INCOMING_SERVER, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: changing the port or connection security in Settings asks for
  // the password again.
  it('keeps using the saved password when only the port or connection security changed', async () => {
    expect(await imapConnect({ ...X.imap, port: 143, secure: false, security: 'starttls' }, X.id)).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ port: 143, security: 'starttls', password: X.passwords.imap }));
  });

  // Breaks: adding an account (activated before its registry row exists)
  // cannot connect with the password typed in the add form.
  it('connects an account being added with the password typed for it', async () => {
    const added = { ...X.imap, host: 'imap.added.example', username: 'new@added.example', password: 'typed-new' };
    h.current = accountIdFor('new@added.example', 'imap.added.example');
    expect(await imapConnect(added, h.current)).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'typed-new' }));
  });

  // Breaks: an account being added (its database fresh, its id minted from
  // its address and server) is filled with another mailbox through a typed password.
  it('refuses a typed password for another mailbox than the account being added', async () => {
    h.current = accountIdFor('new@added.example', 'imap.added.example');
    const other = { ...X.imap, host: 'imap.elsewhere.example', username: 'new@added.example', password: 'typed-new' };
    expect(await imapConnect(other, h.current)).toEqual({
      success: false,
      error: 'These settings are for a different mailbox than the account being added, so Sarv Inbox did not connect.',
      retryable: false,
    });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: an account being added is filled with another account's mail,
  // signed in with that account's saved password.
  it('gives an account being added no other account\'s saved password', async () => {
    h.current = accountIdFor('new@added.example', 'imap.added.example');
    const res = await imapConnect(Y.imap, h.current);
    expect(res).toEqual({
      success: false,
      error: 'These settings are for a different mailbox than the account being added, so Sarv Inbox did not use a saved password or sign-in.',
      retryable: false,
    });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: before any account is active (the legacy startup database, which
  // is the primary account's), the window's id chose whose password was used.
  it('before any account is active, uses only the recorded primary account\'s password', async () => {
    h.current = null;
    h.primary = X.id;
    expect(await imapConnect(Y.imap, Y.id)).toMatchObject({ success: false, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(await imapConnect(X.imap, X.id)).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: X.passwords.imap }));
  });

  // Breaks: "I could not read the account list" is taken as "no record" and a
  // password goes out regardless.
  it('refuses, explicitly and without dialling, while the account list cannot be read', async () => {
    h.registryUnreadable = true;
    expect(await imapConnect(X.imap, X.id)).toMatchObject({ success: false, error: ACCOUNT_LIST_UNREADABLE });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });
});

describe('legacy accounts: the ids older versions saved a password under', () => {
  const LEGACY_ID = accountIdFor('l@l.example');
  const legacy = { host: 'imap.l.example', port: 993, secure: true, username: 'l@l.example', authMethod: 'password' };

  // Breaks: an account whose id predates host-keying, with its password saved
  // under the host-derived id (a rekey that moved the vault only), can no
  // longer connect.
  it('still finds a legacy account\'s password under the ids derived from its own startup record', async () => {
    h.registry = [...h.registry, { id: LEGACY_ID, email: 'l@l.example', imapConfig: legacy, smtpConfig: null, smtpConfigured: false }];
    captureRegistryForLegacyBinding();
    await setAccountSecrets(accountIdFor('l@l.example', 'imap.l.example'), { imap: { password: 'legacy-pw', host: 'imap.l.example', allowPlaintext: false } });
    h.current = LEGACY_ID;
    expect(await imapConnect(legacy, LEGACY_ID)).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'legacy-pw' }));
  });

  // Defence in depth: the window also writes the registry (accounts:save).
  // Breaks: rewriting X's row to Y's address and server makes X's lookup
  // derive Y's id and find Y's password.
  it('never takes a password from another configured account\'s id, even when X\'s row names Y', async () => {
    const poisoned = { ...X.row, email: Y.imap.username, imapConfig: Y.imap };
    h.registry = [poisoned, Y.row];
    captureRegistryForLegacyBinding();
    const res = await imapConnect(Y.imap, X.id);
    expect(res).toEqual({
      success: false,
      error: 'Your saved mailbox password is for imap.x.example. Re-enter your password to connect to mail.y.example.',
      retryable: false,
    });
    expect(passwordsSent()).not.toContain(Y.passwords.imap);
  });
});

describe('accounts:backgroundSync fills the account it names: only that account\'s password', () => {
  beforeEach(() => { h.current = G.id; });

  // Breaks: a non-active account stops syncing in the background.
  it('connects each account with its own saved password', async () => {
    expect(await backgroundSync(X.id, X.imap)).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: X.passwords.imap }));
  });

  // THE gap on the background path. Breaks: X's runtime is connected to Y
  // with Y's password and Y's INBOX is synced into X's database.
  it('never connects one account\'s runtime to another mailbox with that mailbox\'s password', async () => {
    const res = await backgroundSync(X.id, Y.imap);
    expect(res).toMatchObject({ success: false, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(passwordsSent()).not.toContain(Y.passwords.imap);
  });

  // Breaks: a typed password in a background sync config fills the named
  // account's database with another server's or user's mailbox.
  it('refuses a typed password for another server or user, and uses one for its own mailbox', async () => {
    expect(await backgroundSync(X.id, { ...X.imap, host: 'imap.new.example', password: 'typed' }))
      .toEqual({ success: false, error: OTHER_INCOMING_SERVER, retryable: false });
    expect(await backgroundSync(X.id, { ...X2.imap, password: 'typed' })).toEqual({ success: false, error: OTHER_USER, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(await backgroundSync(X.id, { ...X.imap, password: 'typed' })).toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'typed' }));
  });
});

describe('smtp:connect and smtp:connectFor: only the sending account\'s own password', () => {
  // Breaks: the active account can no longer send.
  it('connects the active account\'s sending with its own saved password', async () => {
    expect(await smtpConnect(X.smtp, X.id)).toEqual({ success: true });
    expect(h.smtpConnect).toHaveBeenCalledWith(expect.objectContaining({ password: X.passwords.smtp }));
  });

  // THE gap on the shared sending slot. Breaks: X's sends leave through Y,
  // signed in with Y's saved password.
  it('gives the active account\'s sending slot no other account\'s password', async () => {
    const res = await smtpConnect(Y.smtp, Y.id);
    expect(res).toMatchObject({ success: false, error: expect.stringContaining('Re-enter your password') });
    expect(h.smtpConnect).not.toHaveBeenCalled();
  });

  // Breaks: setting up sending (the password typed in the form) stops working.
  it('uses a sending password typed with the config as given', async () => {
    expect(await smtpConnect({ ...X.smtp, host: 'smtp.relay.example', password: 'typed-smtp' }, X.id)).toEqual({ success: true });
    expect(h.smtpConnect).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.relay.example', password: 'typed-smtp' }));
  });

  // Breaks: sending as a non-active account (a reply from "All Inboxes", its
  // outbox drain) stops working.
  it('connects send-as for a non-active account with that account\'s own password', async () => {
    expect(await smtpConnectFor(Y.id, Y.smtp)).toEqual({ success: true });
    expect(h.smtpConnect).toHaveBeenCalledWith(expect.objectContaining({ username: Y.smtp.username, password: Y.passwords.smtp }));
  });

  // THE gap on send-as. Breaks: X's slot is connected as Y with Y's password.
  it('never connects one account\'s send-as slot with another account\'s password', async () => {
    const res = await smtpConnectFor(X.id, Y.smtp);
    expect(res).toMatchObject({ success: false });
    expect(h.smtpConnect).not.toHaveBeenCalled();
    expect(h.smtpClients.get(X.id)).toBeUndefined();
  });
});

describe('OAuth: only the account\'s own sign-in', () => {
  beforeEach(() => { h.current = G.id; });

  // Breaks: a Gmail account can no longer connect or send.
  it('mints the active OAuth account\'s own token', async () => {
    expect(await imapConnect(G.imap, G.id)).toMatchObject({ success: true });
    expect(h.getToken).toHaveBeenCalledWith('gmail', G.imap.username, 'imap', 'imap.gmail.com');
    expect(await smtpConnect(G.smtp, G.id)).toEqual({ success: true });
    expect(h.getToken).toHaveBeenCalledWith('gmail', G.smtp.username, 'smtp', 'smtp.gmail.com');
  });

  // A transient failure. Breaks: a keychain that is not readable yet (cold
  // start) — read only to look for a password to fall back to — stops an
  // OAuth account connecting with its own token.
  it('connects with its own token while the vault cannot be read', async () => {
    dbState.fail.add('blob-read');
    try {
      expect(await imapConnect(G.imap, G.id)).toMatchObject({ success: true });
    } finally {
      dbState.fail.delete('blob-read');
    }
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ accessToken: `token-for-${G.imap.username}` }));
  });

  // THE gap with tokens. Breaks: the active Gmail account's engine signs in
  // to another Gmail account with that account's token.
  it('reads no other account\'s token for the active account, and never dials', async () => {
    const res = await imapConnect(GH.imap, GH.id);
    expect(res).toEqual({
      success: false,
      error: 'This sign-in belongs to a different mailbox than the account being connected, so Sarv Inbox did not use it. Sign in again with this account\'s own address.',
      retryable: false,
    });
    expect(h.getToken).not.toHaveBeenCalled();
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  it('reads no other account\'s token on the background, sending or send-as paths', async () => {
    expect(await backgroundSync(X.id, GH.imap)).toMatchObject({ success: false, retryable: false });
    expect(await smtpConnect(GH.smtp, GH.id)).toMatchObject({ success: false });
    expect(await smtpConnectFor(G.id, GH.smtp)).toMatchObject({ success: false });
    expect(h.getToken).not.toHaveBeenCalled();
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(h.smtpConnect).not.toHaveBeenCalled();
  });

  // Defence in depth: the window also writes the registry (accounts:save).
  // Breaks: rewriting G's row to another Gmail address makes that address's
  // token G's, and G's database is filled with the other mailbox.
  it('reads no other address\'s token even when the account\'s registry row names it', async () => {
    h.registry = [{ ...G.row, email: GH.imap.username, imapConfig: GH.imap }, GH.row];
    const res = await imapConnect(GH.imap, G.id);
    expect(res).toMatchObject({ success: false, retryable: false });
    expect(h.getToken).not.toHaveBeenCalled();
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: replacing an app-password account with a browser sign-in for the
  // SAME address and server (EmailSetupStep "Replace") is refused.
  it('lets a password account switch to its own address\'s OAuth sign-in', async () => {
    const appPassword = { ...G.imap, username: 'p@gmail.com', authMethod: 'password', oauthProvider: undefined };
    const P = { id: accountIdFor('p@gmail.com', 'imap.gmail.com'), email: 'p@gmail.com', imapConfig: appPassword, smtpConfig: null, smtpConfigured: false };
    h.registry = [...h.registry, P];
    h.current = P.id;
    expect(await imapConnect({ ...G.imap, username: 'p@gmail.com' }, P.id)).toMatchObject({ success: true });
    expect(h.getToken).toHaveBeenCalledWith('gmail', 'p@gmail.com', 'imap', 'imap.gmail.com');
  });

  // Breaks: adding a Gmail account (OAuth, activated before its registry row
  // exists) cannot connect.
  it('connects an OAuth account being added with its own sign-in, and no other', async () => {
    h.current = accountIdFor('new@gmail.com', 'imap.gmail.com');
    expect(await imapConnect({ ...G.imap, username: 'new@gmail.com' }, h.current)).toMatchObject({ success: true });
    expect(h.getToken).toHaveBeenCalledWith('gmail', 'new@gmail.com', 'imap', 'imap.gmail.com');
    h.getToken.mockClear();
    h.engine.connect.mockClear();
    expect(await imapConnect(GH.imap, h.current)).toMatchObject({ success: false, retryable: false });
    expect(h.getToken).not.toHaveBeenCalled();
  });
});
