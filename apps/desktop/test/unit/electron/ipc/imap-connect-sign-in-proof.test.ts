import { accountIdFor } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails (CASA 3.1.4): a NEW id enters the account
// registry only on main's own proof that the account signed in
// (account-add-proof), and the only thing that records one is a successful
// `imap:probeCredentials` — the add flow's first step. `imap:connect` records
// none: it fills an account that is already configured (or one the add flow
// activated on its probe's proof), and it never moves an account to another
// server (connect-owner.ts, typedPasswordRefusal), so there is no new id for
// it to prove. It used to record one so that a server change in Settings,
// which was saved under the id of the new server, could be registered; that
// change is now refused before anything is dialled, and a proof recorded by
// every connect would be one more way for the window to register an id.
//
// Through the REAL handlers, the REAL connect-owner rules and vault over the
// fake core DB; the account registry, the token store and the engine are
// stand-ins. The account a connect fills (the active one) is configured here,
// as it is in the app: an active account with no registry row is an add.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  current: null as string | null,
  registry: [] as Array<Record<string, unknown>>,
  getToken: vi.fn(),
  probeConnect: vi.fn(async (_config: unknown) => {}),
  engine: {
    isConnected: vi.fn(() => false),
    isConnecting: vi.fn(() => false),
    isForceReconnecting: vi.fn(() => false),
    isConnectedWith: vi.fn((_config: unknown) => true),
    connect: vi.fn(async (_config: unknown) => {}),
    initializePool: vi.fn(async () => {}),
    processPendingOps: vi.fn(async () => {}),
    onDisconnect: vi.fn(), onReconnect: vi.fn(), onReconnecting: vi.fn(), onReconnectFailed: vi.fn(),
    onAuthError: vi.fn(), onSecurityError: vi.fn(), on: vi.fn(),
    isRealTimeActive: vi.fn(() => false),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
  app: { getPath: () => '/tmp/sarvinbox-sign-in-proof-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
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
  // A probe dials nothing real.
  ImapFlowClient: class {
    setShuttingDown() { /* no-op */ }
    on() { /* no-op */ }
    connect = h.probeConnect;
    logout = async () => {};
    disconnect = async () => {};
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => h.registry,
  registryAccountEmail: () => '',
}));
vi.mock('../../../../electron/services/quota-backoff', () => ({
  createQuotaBackoff: () => ({ remainingMs: () => 0, forgetTimeout: vi.fn(), networkChanged: vi.fn(), park: vi.fn(), clear: vi.fn(), parkOnError: () => ({ reason: null }) }),
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => null,
  requireStorage: () => ({}),
  getStorageFor: () => null,
  getSyncEngine: () => h.engine,
  getSyncEngineFor: () => h.engine,
  requireSyncEngine: () => h.engine,
  getMainWindow: () => null,
  sendToWindow: vi.fn(),
  getCurrentAccountId: () => h.current,
  setCurrentAccount: vi.fn(),
  getIsQuitting: () => false,
  getSystemSuspended: () => false,
  getAccountIdForStorage: () => null,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => null),
  accountInboxUnread: vi.fn(() => 0),
  accountDbExists: () => false,
  loadPrimaryAccountId: () => null,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({
  getAccessTokenForMailHost: h.getToken,
  attachImapBearer: (c: unknown) => c,
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: vi.fn() }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: vi.fn(async () => {}), loadImapAccount: vi.fn(), clearImapAccount: vi.fn(), forgetImapAccountFor: vi.fn(async () => {}),
}));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => 'me@example.org',
  setPipelineUserProfile: vi.fn(),
  provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(),
}));

import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { resetFakeCoreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { clearVerifiedAccounts, hasVerifiedAccount } from '../../../../electron/services/account-add-proof';
import { OTHER_INCOMING_SERVER } from '../../../../electron/services/connect-owner';
import { setAccountSecrets } from '../../../../electron/services/secure-credential-store';

/** A configured password account (Settings → Accounts edits this one). */
const ME = { host: 'imap.old-server.example', port: 993, secure: true, security: 'ssl', username: 'me@example.org', authMethod: 'password' };
const ME_ID = accountIdFor('me@example.org', 'imap.old-server.example');
const ME_ROW = { id: ME_ID, email: 'me@example.org', imapConfig: ME, smtpConfig: null, smtpConfigured: false };
/** The same address on another server: what a server change in Settings named. */
const MOVED_ID = accountIdFor('me@example.org', 'imap.new-server.example');
/** A configured Gmail account signed in with OAuth. */
const GMAIL = { host: 'imap.gmail.com', port: 993, secure: true, username: 'me@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' };
const GMAIL_ID = accountIdFor('me@gmail.com', 'imap.gmail.com');
const GMAIL_ROW = { id: GMAIL_ID, email: 'me@gmail.com', imapConfig: GMAIL, smtpConfig: null, smtpConfigured: false };

const connect = (config: unknown, accountId: string) => h.handlers.get('imap:connect')!({}, config, accountId);
const probe = (config: unknown, accountId: string) => h.handlers.get('imap:probeCredentials')!({ sender: {} }, config, accountId);

beforeEach(async () => {
  resetFakeCoreDb();
  h.handlers.clear();
  h.current = ME_ID;
  h.registry = [ME_ROW, GMAIL_ROW];
  h.getToken.mockReset().mockImplementation(async (_p: string, _u: string, _proto: string, host: string) => {
    if (host !== 'imap.gmail.com') throw new Error('A gmail sign-in can only be used with gmail\'s own mail servers');
    return 'gmail-token';
  });
  h.probeConnect.mockReset().mockResolvedValue(undefined);
  h.engine.isConnected.mockReset().mockReturnValue(false);
  h.engine.isConnectedWith.mockReset().mockReturnValue(true);
  h.engine.connect.mockReset().mockResolvedValue(undefined);
  await setAccountSecrets(ME_ID, { imap: { password: 'saved-pw', host: ME.host, allowPlaintext: false } });
  clearVerifiedAccounts();
  registerSyncHandlers();
});

describe('imap:connect records no sign-in proof', () => {
  // Breaks: a connect proves an id the window can then register (accounts:save).
  it('a connect with a typed password, to the account\'s own server', async () => {
    await expect(connect({ ...ME, password: 'typed-pw' }, ME_ID)).resolves.toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'typed-pw' }));
    expect(hasVerifiedAccount(ME_ID)).toBe(false);
  });

  // Breaks: an ordinary reconnect (main injects the saved password) stops
  // working, or proves an id.
  it('a reconnect with the saved password', async () => {
    await expect(connect(ME, ME_ID)).resolves.toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'saved-pw' }));
    expect(hasVerifiedAccount(ME_ID)).toBe(false);
  });

  // Breaks (OAuth): a Gmail reconnect stops working, or proves an id.
  it('an OAuth account on its provider\'s own server', async () => {
    h.current = GMAIL_ID;
    await expect(connect(GMAIL, GMAIL_ID)).resolves.toMatchObject({ success: true });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'gmail-token' }));
    expect(hasVerifiedAccount(GMAIL_ID)).toBe(false);
  });

  // THE flow this proof existed for. Breaks: changing an account's server is
  // dialled into the account's database, and the new server's id is proven, so
  // the window registers a second account with an empty database.
  it('a server change: refused before dialling, so the new server\'s id is never proven', async () => {
    const res = await connect({ ...ME, host: 'imap.new-server.example', password: 'typed-pw' }, MOVED_ID);
    expect(res).toEqual({ success: false, error: OTHER_INCOMING_SERVER, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(hasVerifiedAccount(MOVED_ID)).toBe(false);
  });

  // Breaks: a rejected password, a timeout or a refused token proves a sign-in.
  it('a connect that fails, or a token refused for that server', async () => {
    h.engine.connect.mockRejectedValueOnce(new Error('AUTHENTICATIONFAILED'));
    await expect(connect({ ...ME, password: 'wrong' }, ME_ID)).resolves.toMatchObject({ success: false });
    h.current = GMAIL_ID;
    await expect(connect({ ...GMAIL, host: 'imap.evil.example' }, GMAIL_ID)).resolves.toMatchObject({ success: false });
    expect(hasVerifiedAccount(ME_ID)).toBe(false);
    expect(hasVerifiedAccount(accountIdFor('me@gmail.com', 'imap.evil.example'))).toBe(false);
  });
});

describe('imap:probeCredentials still records the add flow\'s proof', () => {
  // Breaks: adding an account — its activation and first registry row need
  // the proof the probe records, for exactly the address and server it signed in with.
  it('for exactly the address and server that signed in, and only on success', async () => {
    const added = { host: 'imap.added.example', port: 993, secure: true, security: 'ssl', username: 'new@added.example', password: 'typed-new' };
    const addedId = accountIdFor('new@added.example', 'imap.added.example');
    h.probeConnect.mockRejectedValueOnce(new Error('AUTHENTICATIONFAILED'));
    await expect(probe(added, addedId)).resolves.toMatchObject({ success: false });
    expect(hasVerifiedAccount(addedId)).toBe(false);

    await expect(probe(added, addedId)).resolves.toMatchObject({ success: true });
    expect(hasVerifiedAccount(addedId)).toBe(true);
    expect(hasVerifiedAccount(accountIdFor('new@added.example', 'imap.other.example'))).toBe(false);
  });
});
