import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a saved password account can't connect now
// that the renderer no longer rehydrates passwords (main must inject them); or
// main injects the saved IMAP password for a renderer-chosen host — the user's
// real password logged in to someone else's server; or a host mismatch is
// reported as retryable and the reconnect loop hammers it forever.
//
// The vault and binding logic are REAL (over the fake core DB). The harness
// for the rest of sync-handlers follows reset-and-reconnect.test.ts.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  vaultLocked: false,
  /** The account whose engine imap:connect fills (main's active account). */
  current: 'acct-a',
  /** Main's account registry. */
  registry: [] as Array<Record<string, unknown>>,
  /** The try-out connection changed settings get first: the server takes them. */
  probe: vi.fn(async (_cfg: Record<string, unknown>) => {}),
  engine: {
    isConnected: vi.fn(() => false),
    connect: vi.fn(async (_cfg: Record<string, unknown>) => {}),
    // Connected with a config = connect() was dialled with that very object.
    isConnectedWith: vi.fn((_cfg: unknown) => false),
    isRealTimeActive: vi.fn(() => false),
    initializePool: vi.fn(async () => { throw new Error('stop here'); }),
    isConnecting: vi.fn(() => false),
    isForceReconnecting: vi.fn(() => false),
    keepReconnecting: vi.fn(() => true),
    forceReconnect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    // Bridged to the window before every connect (bridgeConnectionEvents).
    onDisconnect: vi.fn(),
    onReconnect: vi.fn(),
    onReconnecting: vi.fn(),
    onReconnectFailed: vi.fn(),
    onAuthError: vi.fn(),
    on: vi.fn(),
    onSecurityError: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  app: { getPath: () => '/tmp/sarvinbox-imap-vault-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => {
      if (h.vaultLocked) throw new Error('keychain locked');
      return /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'))![1];
    },
  },
}));
vi.mock('@sarvinbox/core', async () => ({
  // The real log helpers (see the helper): product log lines go through them.
  ...(await import('../../../helpers/core-log-helpers')),
  // The real transport rules (pure): which relaxations a config asks for and may have.
  ...(await import('@sarvinbox/core/connection-security')),
  // The real certificate rules (pure): which failures are an untrusted certificate, and the pin options.
  ...(await import('../../../../../../packages/core/src/utils/tls')),
  withTimeout: (p: Promise<unknown>) => p,
  accountIdFor: (user: string, host?: string) => (host ? `acct-${user}--${host}` : `acct-${user}`),
  ImapFlowClient: class {
    setShuttingDown() { /* no-op */ }
    on() { /* no-op */ }
    connect = h.probe;
    disconnect = async () => {};
  },
  isAuthError: () => false,
  isQuotaError: () => false,
  // The real rule (pure): which failures were refused before any credential was sent.
  isSecurityRefusalError: (await import('../../../../../../packages/core/src/imap/imap-errors')).isSecurityRefusalError,
  isConnectTimeoutError: (await import('../../../../../../packages/core/src/imap/imap-errors')).isConnectTimeoutError,
  isStartTlsUnavailableError: (e: { code?: string } | undefined) => e?.code === 'STARTTLS_UNAVAILABLE',
  STARTTLS_UNAVAILABLE: 'STARTTLS_UNAVAILABLE',
  isTerminalOAuthError: () => false,
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  LogAggregator: class { note() { /* no-op */ } },
  planFolderDrift: () => ({}),
  applyFolderDrift: async () => ({}),
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => h.registry }));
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
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: { getFolders: async () => [] }, syncEngine: h.engine })),
  accountInboxUnread: vi.fn(() => 0),
  accountDbExists: () => false,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({
  getValidAccessToken: vi.fn(),
  attachImapBearer: (c: unknown) => c,
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/outbox-service', () => ({ wakeOutboxOf: vi.fn(async () => {}), notifyOutboxChanged: vi.fn() }));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: vi.fn() }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: vi.fn(), loadImapAccount: vi.fn(), clearImapAccount: vi.fn(),
}));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => null,
  setPipelineUserProfile: vi.fn(),
  provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(),
}));

import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import { OTHER_INCOMING_SERVER } from '../../../../electron/services/connect-owner';
import { getAccountSecrets, setAccountSecrets } from '../../../../electron/services/secure-credential-store';
import { captureRegistryForLegacyBinding } from '../../../../electron/services/vault-credentials';

const SAVED = { host: 'imap.x.com', port: 993, secure: true, username: 'a@x.com', authMethod: 'password' };
/** The registry row of the account each connect below is for. */
const rowOf = (id: string) => ({ id, email: 'a@x.com', imapConfig: SAVED, smtpConfig: null, smtpConfigured: false });

// Changed deliberately (CASA 3.1.4, connect-owner.ts): these connects used to
// name 'acct-a' while main's active account was another one ('acct-active')
// with nothing in the registry, and main took acct-a's password because the
// window named it. That IS the gap: a saved password now goes only to the
// account whose engine the connect fills (the active one, or the one
// backgroundSync names), for its own user name and server as the registry
// records them. So the account connected here is active and registered.
beforeEach(async () => {
  resetFakeCoreDb();
  h.current = 'acct-a';
  h.registry = [rowOf('acct-a')];
  h.vaultLocked = false;
  h.handlers.clear();
  h.engine.connect.mockReset().mockResolvedValue(undefined);
  h.probe.mockReset().mockResolvedValue(undefined);
  h.engine.isConnectedWith.mockReset().mockImplementation((cfg) => h.engine.connect.mock.calls.some(([c]) => c === cfg));
  h.engine.isConnected.mockReset().mockReturnValue(false);
  registerSyncHandlers();
  await setAccountSecrets('acct-a', { imap: { password: 'imap-pw', host: 'imap.x.com' } });
});

// Breaks the user ever being asked. A refusal with nothing on record used to read as
// "not ready yet": the connect polled for 10 s, then said "Credentials not ready — will
// retry" for good, while the changelog says the app asks for the password again. The
// test timeout is shorter than that poll, so a connect that waits fails here too.
describe('a saved password nothing says the server of', () => {
  const NO_RECORD = 'Sarv Inbox has no record of which server your saved mailbox password is for, so it was not sent to imap.x.com. Re-enter your password to connect.';

  // An account configured after this run started (no startup record says
  // which server its old password is for).
  beforeEach(() => {
    dbState.blobs.set('secure-credentials', Buffer.from(`PLAIN1:${JSON.stringify({ 'acct-orphan': { imap: { password: 'old-pw' } } })}`));
    h.registry = [];
    captureRegistryForLegacyBinding();
    h.registry = [rowOf('acct-orphan')];
    h.current = 'acct-orphan';
  });

  it('asks for the password on imap:connect at once, non-retryably, and never dials', async () => {
    const res = await h.handlers.get('imap:connect')!({}, SAVED, 'acct-orphan');
    expect(res).toEqual({ success: false, error: NO_RECORD, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  it('asks for it on the background path too', async () => {
    h.current = 'acct-active'; // background sync never runs for the active account
    const res = await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-orphan', config: SAVED });
    expect(res).toEqual({ success: false, error: NO_RECORD, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });
});

describe('imap:connect', () => {
  // Breaks: a saved account can't reconnect after restart.
  it('injects the saved password for its own host', async () => {
    await h.handlers.get('imap:connect')!({}, SAVED, 'acct-a');
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'imap.x.com', password: 'imap-pw' }));
  });

  // THE leak, and the reconnect storm it would cause if called retryable.
  // Changed deliberately (1.5.3): the message used to ask to re-enter the
  // password for the other host; a typed password for another incoming server
  // is refused now too, so it says what to do instead.
  it('refuses another host with a non-retryable message, and never dials', async () => {
    const res = await h.handlers.get('imap:connect')!({}, { ...SAVED, host: 'imap.evil.example' }, 'acct-a');
    expect(res).toEqual({ success: false, error: OTHER_INCOMING_SERVER, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Changed deliberately (1.5.3): this used to pin that a typed password was
  // used "as-is, for any host" — how Settings changed an account's server. That
  // filled the account's database with another server's mailbox, while the
  // window saved it again as a second account. Breaks now: re-entering the
  // password for the account's own server fails, or one for another server is
  // dialled.
  it('uses a typed password for the account\'s own server, and refuses one for another server', async () => {
    await h.handlers.get('imap:connect')!({}, { ...SAVED, password: 'typed' }, 'acct-a');
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'imap.x.com', password: 'typed' }));
    h.engine.connect.mockClear();
    const res = await h.handlers.get('imap:connect')!({}, { ...SAVED, host: 'imap.new.com', password: 'typed' }, 'acct-a');
    expect(res).toEqual({ success: false, error: OTHER_INCOMING_SERVER, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // The app was started during an outage, so nothing has connected in this run,
  // and the user types a password. Breaks: a mistyped one goes straight to the
  // account's own connection: the saved one, which is right, is no longer tried,
  // and the account asks for its password once the server is back.
  it('tries a password other than the saved one on the side first, before anything has connected', async () => {
    h.probe.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));
    const res = await h.handlers.get('imap:connect')!({}, { ...SAVED, password: 'mistyped' }, 'acct-a');
    expect(res).toMatchObject({ success: false, settingsKept: true });
    expect(h.probe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ password: 'mistyped' }));
    expect(h.engine.connect).not.toHaveBeenCalled();
    // The saved one typed again changes nothing: one sign-in, not two.
    h.probe.mockClear();
    await h.handlers.get('imap:connect')!({}, { ...SAVED, password: 'imap-pw' }, 'acct-a');
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.engine.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ password: 'imap-pw' }));
  });

  // The keychain is locked: which password is saved cannot be told. Breaks: the
  // password the user has just typed is refused, or waits for the keychain.
  it('uses a typed password while the saved one cannot be read', async () => {
    h.vaultLocked = true;
    await h.handlers.get('imap:connect')!({}, { ...SAVED, password: 'typed' }, 'acct-a');
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.engine.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ password: 'typed' }));
  });

  // Cold start: the keychain isn't readable yet, so the vault read THROWS.
  // Breaks: the wait never settles (unhandled rejection) and the connect hangs.
  it('keeps waiting through a locked vault and connects once it unlocks', async () => {
    h.vaultLocked = true;
    setTimeout(() => { h.vaultLocked = false; }, 300);
    await h.handlers.get('imap:connect')!({}, SAVED, 'acct-a');
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'imap-pw' }));
  });
});

describe('accounts:backgroundSync (multi-account)', () => {
  // Background sync is for the accounts that are NOT on screen.
  beforeEach(() => { h.current = 'acct-active'; });

  // Breaks: non-active saved accounts stop syncing in the background.
  it('injects the saved password for that account\'s own host', async () => {
    await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config: SAVED });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'imap-pw' }));
  });

  // Breaks: the background path becomes the unguarded route to the password.
  it('refuses another host, non-retryably, and never dials', async () => {
    const res = await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config: { ...SAVED, host: 'imap.evil.example' } });
    expect(res).toMatchObject({ success: false, retryable: false });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });
});

// How the saved password is sent is the choice saved WITH it, not the
// config's (vault-credentials.ts). Breaks: a compromised window ticks "allow
// self-signed" (or picks 'none') for a saved account and main sends the real
// password to a man-in-the-middle; a self-signed account stops connecting; or
// unticking "allow self-signed" never sticks.
// Changed deliberately (certificate pinning, CASA 4.1.2): this block used to
// exercise the transport binding through "allow self-signed"
// (`allowInsecureTLS`). That switch is retired — certificates are approved per
// server in main (certificate-approval.test.ts) — so the binding is exercised
// through the remaining relaxation, security 'none', with the same intent, and
// the retired switch is checked to relax nothing.
const UNENCRYPTED = { ...SAVED, port: 143, secure: false, security: 'none' };

describe('imap:connect — the transport saved with the password', () => {
  const dialled = () => h.engine.connect.mock.calls[0][0];

  // Breaks: an old config's "allow self-signed" either refuses the saved
  // password ("re-enter it") or reaches the dialled config, where anything
  // still reading it would relax certificate checks.
  it('ignores the retired allowInsecureTLS switch: dials verified, without it', async () => {
    const res = await h.handlers.get('imap:connect')!({}, { ...SAVED, allowInsecureTLS: true }, 'acct-a');
    expect(res).not.toMatchObject({ error: expect.stringContaining('Re-enter') });
    expect(dialled()).toMatchObject({ password: 'imap-pw' });
    expect(dialled()).not.toHaveProperty('allowInsecureTLS');
  });

  it('refuses an unencrypted connection the password was not saved for, non-retryably, and never dials', async () => {
    const res = await h.handlers.get('imap:connect')!({}, UNENCRYPTED, 'acct-a');
    expect(res).toEqual({
      success: false,
      error: 'Your saved mailbox password was saved for an encrypted connection to imap.x.com. Re-enter your password to connect without encryption.',
      retryable: false,
    });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  it('dials with the relaxation the password was saved with', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'imap-pw', host: 'imap.x.com', allowPlaintext: true } });
    await h.handlers.get('imap:connect')!({}, UNENCRYPTED, 'acct-a');
    expect(dialled()).toMatchObject({ password: 'imap-pw', security: 'none' });
  });

  it('switches an unused relaxation off for good once the stricter connection works', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'imap-pw', host: 'imap.x.com', allowPlaintext: true } });
    await h.handlers.get('imap:connect')!({}, SAVED, 'acct-a');
    expect(dialled()).toMatchObject({ password: 'imap-pw' });
    expect((await getAccountSecrets('acct-a'))?.imap?.allowPlaintext).toBe(false);
  });

  // connect() returns without dialling when another connect is already in
  // flight (ConnectionManager's "Already connected or connecting"). Breaks: a
  // stricter config that was never dialled drops the saved choice, and the
  // account is refused "re-enter your password" though nothing stricter worked.
  it('keeps the relaxation when the connect did not dial this config', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'imap-pw', host: 'imap.x.com', allowPlaintext: true } });
    h.engine.isConnectedWith.mockReturnValue(false);
    await h.handlers.get('imap:connect')!({}, SAVED, 'acct-a');
    expect(h.engine.connect).toHaveBeenCalled();
    expect((await getAccountSecrets('acct-a'))?.imap?.allowPlaintext).toBe(true);

    h.current = 'acct-active';
    await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config: SAVED });
    expect(h.engine.connect).toHaveBeenCalledTimes(2);
    expect((await getAccountSecrets('acct-a'))?.imap?.allowPlaintext).toBe(true);
  });

  // Breaks: one connect from a config that forgot the choice costs an
  // unencrypted account its saved choice.
  it('keeps the relaxation when the stricter connection fails', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'imap-pw', host: 'imap.x.com', allowPlaintext: true } });
    h.engine.connect.mockRejectedValue(new Error('read ECONNRESET'));
    await h.handlers.get('imap:connect')!({}, SAVED, 'acct-a');
    expect((await getAccountSecrets('acct-a'))?.imap?.allowPlaintext).toBe(true);
  });

  // A password saved by an older build records no transport. With no record
  // of the account in the registry main captured at startup, it is bound
  // strict — never to what a connect asks for. Breaks: the first connect for
  // such a password (possibly a compromised window's, for an account the app
  // had not used yet) decides how it is sent.
  it('binds a legacy entry with no registry record strict, refusing a looser connect', async () => {
    h.registry = [];
    captureRegistryForLegacyBinding();
    h.registry = [rowOf('acct-a')];
    dbState.blobs.set('secure-credentials', Buffer.from(`PLAIN1:${JSON.stringify({ 'acct-a': { imap: { password: 'imap-pw', host: 'imap.x.com' } } })}`));
    const res = await h.handlers.get('imap:connect')!({}, UNENCRYPTED, 'acct-a');
    expect(res).toMatchObject({ success: false, error: expect.stringContaining('Re-enter your password') });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect((await getAccountSecrets('acct-a'))?.imap).toEqual({ password: 'imap-pw', host: 'imap.x.com', allowPlaintext: false });
  });

  // Typing the password IS the choice; the window already holds that secret.
  // The retired switch still relaxes nothing (CASA 4.1.2).
  it('dials a typed password however the config asks, without the retired switch', async () => {
    await h.handlers.get('imap:connect')!({}, { ...UNENCRYPTED, password: 'typed', allowInsecureTLS: true }, 'acct-a');
    expect(dialled()).toMatchObject({ password: 'typed', security: 'none' });
  });
});

describe('accounts:backgroundSync — the transport saved with the password', () => {
  beforeEach(() => { h.current = 'acct-active'; });

  // Breaks: the background path becomes the unguarded route to a loosened connection.
  it('refuses a relaxation the password was not saved with, non-retryably, and never dials', async () => {
    const res = await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config: UNENCRYPTED });
    expect(res).toMatchObject({ success: false, retryable: false, error: expect.stringContaining('Re-enter your password') });
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  it('switches an unused relaxation off once the connection works', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'imap-pw', host: 'imap.x.com', allowPlaintext: true } });
    await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config: SAVED });
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'imap-pw' }));
    expect((await getAccountSecrets('acct-a'))?.imap?.allowPlaintext).toBe(false);
  });
});

describe('imap:getSavedConfig', () => {
  // The last-good IMAP config is stored WITH its password. Breaks: the renderer
  // regains a path to the plaintext mailbox password (CASA H-1).
  it('returns the saved config without any secret', async () => {
    const { loadImapAccount } = await import('../../../../electron/services/imap-account-store');
    vi.mocked(loadImapAccount).mockResolvedValueOnce({ ...SAVED, password: 'imap-pw', accessToken: 'a', refreshToken: 'r' } as never);
    const res = await h.handlers.get('imap:getSavedConfig')!({});
    expect(res).toEqual({ success: true, data: SAVED });
  });

  it('passes "nothing saved" through', async () => {
    const { loadImapAccount } = await import('../../../../electron/services/imap-account-store');
    vi.mocked(loadImapAccount).mockResolvedValueOnce(null as never);
    expect(await h.handlers.get('imap:getSavedConfig')!({})).toEqual({ success: true, data: null });
  });
});
