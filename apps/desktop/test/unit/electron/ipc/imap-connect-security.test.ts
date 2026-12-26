import { accountLogLabel } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA M-5 in main's imap:connect. What breaks if this file fails:
// - the last-good config is saved without the account's connection security,
//   so a recovered "None" account dials as STARTTLS-required and fails after a
//   restart (or it records the retired "allow self-signed" switch, or a pin);
// - a STARTTLS refusal is retried as a blip, or — worse — handled like a
//   rejected password, which forgets the saved account;
// - an account that is already connected reconnects with its OLD settings
//   after the user saved new ones (e.g. stays unencrypted after switching to
//   STARTTLS);
// - a mid-session refusal never reaches the window, so the user is not told.
// The harness follows imap-vault-password.test.ts, with an engine fake that
// lets the handler run to the end.

const h = vi.hoisted(() => {
  const listeners = new Map<string, (...a: any[]) => void>();
  const on = (name: string) => vi.fn((cb: (...a: any[]) => void) => { listeners.set(name, cb); });
  return {
    handlers: new Map<string, (...a: any[]) => any>(),
    listeners,
    sent: [] as Array<[string, unknown] | [string, unknown, unknown]>,
    saveImapAccount: vi.fn(async () => {}),
    clearImapAccount: vi.fn(async () => {}),
    forgetImapAccountFor: vi.fn(async (_account: Record<string, unknown>) => true),
    /** The engine on screen, when it is not `engine`: makes `engine` a background account. */
    active: null as object | null,
    /** No active runtime yet (the renderer booted without its pointer): drives self-activation. */
    noActiveEngine: false,
    /** Whether the named account's database file is on disk. */
    dbExists: false,
    /** Main's active account: the one whose engine imap:connect fills. */
    current: 'acct-active',
    /** Main's account registry. */
    registry: [] as Array<Record<string, unknown>>,
    /** The quota back-off still running for the account (ms), and what parking a failure answers. */
    quotaRemainingMs: 0,
    parked: { reason: null } as { reason: 'quota' | 'timeout' | null; backoffMs?: number; attempt?: number },
    engine: {
      isConnected: vi.fn(() => false),
      connect: vi.fn(async (_cfg: Record<string, unknown>) => {}),
      isConnectedWith: vi.fn((_cfg: unknown) => false),
      isRealTimeActive: vi.fn(() => false),
      initializePool: vi.fn(async () => {}),
      isConnecting: vi.fn(() => false),
      isForceReconnecting: vi.fn(() => false),
      forceReconnect: vi.fn(async (_cfg?: Record<string, unknown>) => {}),
      disconnect: vi.fn(async () => {}),
      processPendingOps: vi.fn(async () => {}),
      onDisconnect: on('disconnect'),
      onReconnect: on('reconnect'),
      onReconnecting: on('reconnecting'),
      onReconnectFailed: on('reconnect-failed'),
      onAuthError: on('auth-error'),
      on: vi.fn(),
      onSecurityError: on('security-error'),
    },
  };
});

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  app: { getPath: () => '/tmp/sarvinbox-imap-security-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`v11${s}`), decryptString: (b: Buffer) => b.subarray(3).toString(),
  },
}));
vi.mock('@sarvinbox/core', async () => ({
  // The real log helpers (account labels, errorDiagnostic), as app.log gets them.
  ...(await import('../../../helpers/core-log-helpers')),
  // The real transport rules (pure): which relaxations a config asks for and may have.
  ...(await import('@sarvinbox/core/connection-security')),
  // The real certificate rules (pure): which failures are an untrusted certificate, and the pin options.
  ...(await import('../../../../../../packages/core/src/utils/tls')),
  withTimeout: (p: Promise<unknown>) => p,
  accountIdFor: (user: string, host?: string) => (host ? `acct-${user}--${host}` : `acct-${user}`),
  // The try-out connection changed settings get first (and the credential probe): the server takes them.
  ImapFlowClient: class {
    setShuttingDown() { /* no-op */ }
    on() { /* no-op */ }
    connect = async () => {};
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
  // The real logger: what the handlers log is captured as app.log gets it (captureLogs).
  createLogger: (await import('../../../../../../packages/core/src/utils/logger')).createLogger,
  LogAggregator: class { note() { /* no-op */ } },
  planFolderDrift: () => ({}),
  applyFolderDrift: async () => ({}),
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => h.registry }));
vi.mock('../../../../electron/services/quota-backoff', () => ({
  createQuotaBackoff: () => ({ remainingMs: () => h.quotaRemainingMs, forgetTimeout: vi.fn(), networkChanged: vi.fn(), park: vi.fn(), clear: vi.fn(), parkOnError: () => h.parked }),
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => null,
  requireStorage: () => ({}),
  getStorageFor: () => null,
  getSyncEngine: () => (h.noActiveEngine ? null : h.active ?? h.engine),
  getSyncEngineFor: () => h.engine,
  requireSyncEngine: () => h.engine,
  getMainWindow: () => null,
  sendToWindow: (channel: string, payload?: unknown, code?: unknown) => { h.sent.push(code === undefined ? [channel, payload] : [channel, payload, code]); return true; },
  getCurrentAccountId: () => h.current,
  setCurrentAccount: vi.fn(),
  getIsQuitting: () => false,
  getSystemSuspended: () => false,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: { getFolders: async () => [] }, syncEngine: h.engine })),
  accountInboxUnread: vi.fn(() => 0),
  accountDbExists: () => h.dbExists,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getValidAccessToken: vi.fn(), attachImapBearer: (c: unknown) => c }));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: vi.fn() }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: h.saveImapAccount, loadImapAccount: vi.fn(), clearImapAccount: h.clearImapAccount,
  forgetImapAccountFor: h.forgetImapAccountFor,
}));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => 'me@x.com',
  setPipelineUserProfile: vi.fn(),
  provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { getLogLevel, setLogLevel, setLogSink } from '../../../../../../packages/core/src/utils/logger';
import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { resetFakeCoreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { ensureAccountRuntime } from '../../../../electron/services/accounts-runtime';
import { setAccountSecrets } from '../../../../electron/services/secure-credential-store';
import { setCurrentAccount } from '../../../../electron/shared';
import { FAILURE_MESSAGES } from '../../../../electron/utils/ipc-failure';

const NONE_ACCOUNT = {
  host: 'mail.example.org', port: 143, secure: false, security: 'none', allowInsecureTLS: true,
  username: 'me@x.com', password: 'pw', authMethod: 'password',
};
const connect = (config: Record<string, unknown>) => h.handlers.get('imap:connect')!({}, config, 'acct-a');
/** The active account's registry row, its incoming server `host`. */
const activeRow = (host: string) => ({ id: 'acct-active', email: 'me@x.com', imapConfig: { host, username: 'me@x.com' }, smtpConfig: null, smtpConfigured: false });

let logs: CapturedLogs;
beforeEach(() => { logs = captureLogs({ getLogLevel, setLogLevel, setLogSink }); });
afterEach(() => { logs.stop(); });

beforeEach(() => {
  h.handlers.clear();
  // Not h.listeners: sync-handlers bridges each engine's events ONCE per
  // process (connectionBridged), so they stay registered across tests.
  h.sent.length = 0;
  h.quotaRemainingMs = 0;
  h.parked = { reason: null };
  h.saveImapAccount.mockClear();
  h.clearImapAccount.mockClear();
  h.forgetImapAccountFor.mockClear();
  h.active = null;
  h.noActiveEngine = false;
  h.dbExists = false;
  h.current = 'acct-active';
  // The active account is configured, as in the app: a typed password fills
  // only its own user name on its own incoming server (CASA 3.1.4,
  // connect-owner.ts typedPasswordRefusal).
  h.registry = [activeRow(NONE_ACCOUNT.host)];
  vi.mocked(setCurrentAccount).mockClear();
  vi.mocked(ensureAccountRuntime).mockClear();
  h.engine.connect.mockReset().mockResolvedValue(undefined);
  h.engine.forceReconnect.mockReset().mockResolvedValue(undefined);
  // Connected with a config = connect() or forceReconnect() dialled that very object.
  h.engine.isConnectedWith.mockReset().mockImplementation((cfg) =>
    [...h.engine.connect.mock.calls, ...h.engine.forceReconnect.mock.calls].some(([c]) => c === cfg));
  h.engine.isConnected.mockReset().mockReturnValue(false);
  h.engine.isForceReconnecting.mockReset().mockReturnValue(false);
  registerSyncHandlers();
});

describe('imap:connect — connection security (CASA M-5)', () => {
  // Changed deliberately (certificate pinning, CASA 4.1.2): this also used to
  // pin that the "allow self-signed" choice was saved with the last-good
  // config. The switch is retired; recovery reconnects through imap:connect,
  // where main applies the account's approved certificate itself.
  it('saves the account\'s connection security with the last-good config, and never the retired switch or a pin', async () => {
    expect(await connect({ ...NONE_ACCOUNT, certificatePin: { sha256: 'AB', pem: 'FROM-THE-WINDOW' } })).toMatchObject({ success: true });
    expect(h.saveImapAccount).toHaveBeenCalledWith(expect.objectContaining({ security: 'none' }));
    const saved = (h.saveImapAccount.mock.calls.at(-1) as unknown[])[0];
    expect(saved).not.toHaveProperty('allowInsecureTLS');
    expect(saved).not.toHaveProperty('certificatePin');
  });

  // The last-good config feeds startup recovery (imap:getSavedConfig). Breaks:
  // it records the relaxation the request asked for rather than the one the
  // saved password was actually sent with, and recovery asks for it again.
  // Changed deliberately (certificate pinning): this used to exercise the
  // retired self-signed switch; it now exercises connection security.
  //
  // Changed deliberately (CASA 3.1.4, connect-owner.ts): the saved password is
  // now only the password of the account whose engine the connect fills (the
  // active one) and only for its own user name and server as the registry
  // records them, so acct-a is the active, registered account here.
  it('saves the connection security that was used, not the one the request asked for', async () => {
    resetFakeCoreDb();
    h.current = 'acct-a';
    h.registry = [{ id: 'acct-a', email: 'me@x.com', imapConfig: { host: 'mail.example.org', port: 143, username: 'me@x.com' }, smtpConfig: null, smtpConfigured: false }];
    await setAccountSecrets('acct-a', { imap: { password: 'pw', host: 'mail.example.org', allowPlaintext: false } });
    const { password: _typed, ...savedAccount } = NONE_ACCOUNT;
    // Asked for 'none', saved without it: refused, nothing saved.
    expect(await connect(savedAccount)).toMatchObject({ success: false, retryable: false });
    expect(h.saveImapAccount).not.toHaveBeenCalled();
    expect(await connect({ ...savedAccount, security: 'starttls' })).toMatchObject({ success: true });
    expect(h.saveImapAccount).toHaveBeenLastCalledWith(expect.objectContaining({ security: 'starttls' }));
  });

  it('reports a STARTTLS refusal with its code, not retryable, and keeps the saved account', async () => {
    const refusal = Object.assign(new Error('The incoming mail server mail.example.org did not agree to encrypt this session (STARTTLS)'), { code: 'STARTTLS_UNAVAILABLE' });
    h.engine.connect.mockRejectedValue(refusal);
    // Changed deliberately (CASA 6.2.1): this used to return the error's message
    // (it names the server); the code's fixed sentence now.
    expect(await connect({ ...NONE_ACCOUNT, security: 'starttls' })).toEqual({
      success: false, error: FAILURE_MESSAGES.STARTTLS_UNAVAILABLE, retryable: false, code: 'STARTTLS_UNAVAILABLE',
    });
    expect(h.clearImapAccount).not.toHaveBeenCalled();
    expect(h.saveImapAccount).not.toHaveBeenCalled();
  });

  // CASA 4.1.2 (1.5.3): None for a remote server, refused in core before any
  // socket opened. Breaks: the window's reconnect paths retry it as a blip
  // (no banner, a silent loop), or main forgets the saved account as if the
  // password had been rejected.
  it('reports a refused None for a remote server with its code, not retryable, and keeps the saved account', async () => {
    const refusal = Object.assign(new Error("Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings."), { code: 'PLAINTEXT_NOT_ALLOWED' });
    h.engine.connect.mockRejectedValue(refusal);
    expect(await connect(NONE_ACCOUNT)).toEqual({
      success: false, error: refusal.message, retryable: false, code: 'PLAINTEXT_NOT_ALLOWED',
    });
    expect(h.clearImapAccount).not.toHaveBeenCalled();
    expect(h.forgetImapAccountFor).not.toHaveBeenCalled();
    expect(h.saveImapAccount).not.toHaveBeenCalled();
  });

  it('reconnects an already-connected account with the settings it was just given', async () => {
    h.engine.isConnected.mockReturnValue(true);
    await connect({ ...NONE_ACCOUNT, security: 'starttls' });
    expect(h.engine.forceReconnect).toHaveBeenCalledWith(expect.objectContaining({ security: 'starttls' }));
  });

  // Breaks: saving new settings while a focus/online reset is mid-reconnect
  // (not connected, not idle) reaches a plain connect() that meets the run's
  // 'connecting' state and returns without dialling them — success reported,
  // the old (e.g. unencrypted) settings live on.
  it('hands new settings to a reconnect that is already running instead of a plain connect', async () => {
    h.engine.isForceReconnecting.mockReturnValue(true);
    h.engine.forceReconnect.mockImplementation(async () => { h.engine.isConnected.mockReturnValue(true); });
    await connect({ ...NONE_ACCOUNT, security: 'starttls' });
    expect(h.engine.forceReconnect).toHaveBeenCalledWith(expect.objectContaining({ security: 'starttls' }));
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // Changed deliberately (certificate pinning): the event now carries which
  // refusal it is, so the banner can say "would not encrypt" or "certificate
  // not trusted".
  it('tells the window when the server stops encrypting mid-session, without forgetting the account', async () => {
    await connect(NONE_ACCOUNT);
    h.listeners.get('security-error')!(Object.assign(new Error('The incoming mail server … did not agree to encrypt'), { code: 'STARTTLS_UNAVAILABLE' }));
    // Changed deliberately (CASA 6.2.1): the event used to carry the error's message.
    expect(h.sent).toContainEqual(['imap:security-error', FAILURE_MESSAGES.STARTTLS_UNAVAILABLE, 'STARTTLS_UNAVAILABLE']);
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });

  // CASA 4.1.2 (1.5.3). Breaks: a latched None refusal reaches the window as
  // a STARTTLS problem (wrong headline), or forgets the account.
  it('tells the window when a reconnect is refused for None to a remote server', async () => {
    await connect({ ...NONE_ACCOUNT, security: 'starttls' });
    h.listeners.get('security-error')!(Object.assign(new Error("Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings."), { code: 'PLAINTEXT_NOT_ALLOWED' }));
    expect(h.sent).toContainEqual(['imap:security-error', "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings.", 'PLAINTEXT_NOT_ALLOWED']);
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });

  // CASA 4.1.2. Breaks: a reconnect refused over a changed certificate reaches
  // the window as a STARTTLS problem ("set security to None" — wrong advice),
  // or forgets the account as if the password had been rejected.
  it('tells the window when a reconnect meets a certificate the account does not trust', async () => {
    await connect(NONE_ACCOUNT);
    h.listeners.get('security-error')!(Object.assign(new Error('… presented a certificate Sarv Inbox does not trust …'), { code: 'CERTIFICATE_UNTRUSTED' }));
    // Changed deliberately (CASA 6.2.1): the event used to carry the error's message.
    expect(h.sent).toContainEqual(['imap:security-error', FAILURE_MESSAGES.CERTIFICATE_UNTRUSTED, 'CERTIFICATE_UNTRUSTED']);
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });
});

describe('imap:connect — a rejected sign-in, with several accounts', () => {
  // The account's kind does not matter here: a revoked OAuth grant and a rejected
  // password reach this same event.
  const ACCOUNT = { ...NONE_ACCOUNT, host: 'imap.mine.example' };
  beforeEach(() => { h.registry = [activeRow(ACCOUNT.host)]; });

  // Breaks: the account on screen is rejected and nobody is asked to sign in again,
  // or its dead config survives to be dialled at the next launch.
  it('forgets the account on screen and asks the window to sign in again', async () => {
    expect(await connect(ACCOUNT)).toMatchObject({ success: true });
    h.listeners.get('auth-error')!(new Error('invalid_grant'));

    expect(h.forgetImapAccountFor).toHaveBeenCalledWith(expect.objectContaining({ host: 'imap.mine.example', username: 'me@x.com' }));
    expect(h.sent).toContainEqual(['imap:auth-error', undefined]);
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });

  // Breaks: a background account's revoked grant deletes the saved config of
  // whichever account connected last and puts the sign-in prompt over the active one.
  it('keeps a background account\'s rejection to that account', async () => {
    expect(await connect(ACCOUNT)).toMatchObject({ success: true });
    h.active = { another: 'engine' };
    h.listeners.get('auth-error')!(new Error('invalid_grant'));

    expect(h.forgetImapAccountFor).toHaveBeenCalledWith(expect.objectContaining({ host: 'imap.mine.example', username: 'me@x.com' }));
    expect(h.sent.map(([channel]) => channel)).not.toContain('imap:auth-error');
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });

  // Breaks: the bridge is set up on an engine's first connect, so it would forget the
  // account as it was then, and miss the settings saved since. Changed
  // deliberately (1.5.3): the later connect used to change the user name — an
  // account no longer changes its user or server in place (connect-owner.ts),
  // so it changes the port and connection security, which still may change.
  it('forgets the account as it last connected, not as it first did', async () => {
    expect(await connect(ACCOUNT)).toMatchObject({ success: true });
    expect(await connect({ ...ACCOUNT, port: 993, secure: true, security: 'ssl' })).toMatchObject({ success: true });
    h.listeners.get('auth-error')!(new Error('invalid_grant'));

    expect(h.forgetImapAccountFor).toHaveBeenLastCalledWith(expect.objectContaining({ port: 993, security: 'ssl' }));
  });
});

// imap:connect adopts the named account's existing database when the renderer
// booted without its active-account pointer (no active engine yet). What breaks
// if this fails: an id the registry does not list (refused inside
// ensureAccountRuntime) still moved main's active pointer — onto an empty slot,
// so every following call failed "Storage not initialized" — or a configured
// account was no longer adopted at all.
describe('imap:connect — self-activation of an existing account database', () => {
  // Breaks: a renderer that lost its pointer can no longer bring its own
  // (configured) account up — the app stays "Storage not initialized".
  it('adopts a configured account whose database is on disk, then points at it', async () => {
    h.noActiveEngine = true;
    h.dbExists = true;
    await connect(NONE_ACCOUNT);
    expect(ensureAccountRuntime).toHaveBeenCalledWith('acct-a');
    expect(setCurrentAccount).toHaveBeenCalledExactlyOnceWith('acct-a');
  });

  // Breaks (CASA 3.1.3): the refusal was ignored and the pointer moved anyway.
  it('leaves the active pointer alone when the account cannot be opened', async () => {
    h.noActiveEngine = true;
    h.dbExists = true;
    vi.mocked(ensureAccountRuntime).mockResolvedValueOnce(null);
    await connect(NONE_ACCOUNT);
    expect(ensureAccountRuntime).toHaveBeenCalledWith('acct-a');
    expect(setCurrentAccount).not.toHaveBeenCalled();
  });

  // Breaks: a blank mailbox is spun up for an id whose data is not on disk.
  it('never opens anything when the database is not on disk', async () => {
    h.noActiveEngine = true;
    await connect(NONE_ACCOUNT);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
    expect(setCurrentAccount).not.toHaveBeenCalled();
  });
});

describe('imap:connect — the quota back-off lines name the account by its label', () => {
  // An account id spells out its owner's address (`acct-<local part>-<domain>--<host>`).
  const ID = 'acct-jane-sentinel-example-org--imap-example-org';
  const connectAs = () => h.handlers.get('imap:connect')!({}, { ...NONE_ACCOUNT, security: 'ssl', secure: true, port: 993 }, ID);
  const expectLabelOnly = (needle: string) => {
    expect(logs.containing('sentinel')).toEqual([]);
    expect(logs.containing(needle).filter((line) => line.includes(accountLogLabel(ID)))).toHaveLength(1);
  };

  // Breaks: the skip line of a parked account writes the account id, on every
  // focus, online and periodic reconnect while the server's cap holds.
  it('in the skip line while the account is parked', async () => {
    h.quotaRemainingMs = 30_000;
    await expect(connectAs()).resolves.toMatchObject({ success: false, retryable: true });
    expectLabelOnly('quota back-off active');
  });

  // Breaks: the lines that park a failed connect write the account id.
  it.each([
    ['quota', 'quota hit for', { reason: 'quota' as const, backoffMs: 45_000, attempt: 1 }],
    ['timeout', 'timed out for', { reason: 'timeout' as const, backoffMs: 120_000, attempt: 2 }],
  ])('in the %s line that parks a failed connect', async (_kind, needle, parked) => {
    h.parked = parked;
    h.engine.connect.mockRejectedValue(new Error('NO [LIMIT] too many connections'));
    await expect(connectAs()).resolves.toMatchObject({ success: false, retryable: true });
    expectLabelOnly(needle);
  });
});

describe('imap:connect — a failed connect is logged by what it was, never by what it says', () => {
  // What breaks if this fails: the generic connect-failure line wrote the raw
  // error. An IMAP server's refusal quotes the sign-in (ImapFlow keeps the
  // server's `responseText` and the `executedCommand`, LOGIN and its user name,
  // on the error), so the user's address — and whatever the server said — went
  // into app.log, which the user attaches to bug reports (CLAUDE.md, Logging).
  it('writes the error\'s class and code, not its message or the server\'s reply', async () => {
    const refusal = Object.assign(new Error('Command failed for jane.sentinel@example.org'), {
      code: 'ECONNRESET',
      responseText: 'Account jane.sentinel@example.org is locked SENTINEL-server-text',
      executedCommand: 'A1 LOGIN "jane.sentinel@example.org" "SENTINEL-password"',
    });
    h.engine.connect.mockRejectedValue(refusal);
    await expect(connect(NONE_ACCOUNT)).resolves.toMatchObject({ success: false });
    expect(logs.containing('sentinel')).toEqual([]);
    expect(logs.containing('SENTINEL')).toEqual([]);
    const line = logs.containing('IMAP connect error');
    expect(line).toHaveLength(1);
    expect(line[0]).toContain('ECONNRESET');
  });
});

describe('accounts:backgroundSync — a security refusal for an account not on screen', () => {
  const backgroundSync = () => h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config: NONE_ACCOUNT });
  beforeEach(() => {
    // acct-a is a configured account in the background (acct-active is on screen).
    h.registry = [activeRow('imap.other.example'), { id: 'acct-a', email: 'me@x.com', imapConfig: { host: NONE_ACCOUNT.host, port: 143, username: 'me@x.com' }, smtpConfig: null, smtpConfigured: false }];
  });

  // THE 1.5.3 review finding. Breaks: a background account set to None for a
  // remote server (or whose server would not do STARTTLS, or presents an
  // untrusted certificate) fails with an untagged error the window only logs:
  // its unread badge freezes and nothing says why until the user switches to
  // it. Each refusal comes back tagged and not retryable, and the saved
  // account is kept (the password was never sent, let alone rejected).
  it.each([
    ['PLAINTEXT_NOT_ALLOWED', "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings."],
    ['STARTTLS_UNAVAILABLE', 'The incoming mail server mail.example.org did not agree to encrypt this session (STARTTLS)'],
    ['CERTIFICATE_UNTRUSTED', 'mail.example.org presented a certificate Sarv Inbox does not trust'],
  ])('reports %s with its code, not retryable, and keeps the account', async (code, message) => {
    h.engine.connect.mockRejectedValue(Object.assign(new Error(message), { code }));
    // Changed deliberately (CASA 6.2.1): this used to return the error's message;
    // the code's fixed sentence now (the same words for PLAINTEXT_NOT_ALLOWED).
    expect(await backgroundSync()).toEqual({ success: false, error: FAILURE_MESSAGES[code as keyof typeof FAILURE_MESSAGES], retryable: false, code });
    expect(h.engine.connect).toHaveBeenCalledTimes(1);
    expect(h.forgetImapAccountFor).not.toHaveBeenCalled();
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });

  // Breaks: a connection blip is reported as a security refusal, and the
  // window marks a healthy account as unable to connect securely.
  // Changed deliberately (CASA 6.2.1): the answer used to carry the error's
  // message and no code; it says what it was now — a network failure, with
  // its own code, which is not one of the security refusals the window marks.
  it('leaves a transient failure untagged as a security refusal', async () => {
    h.engine.connect.mockRejectedValue(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    const res = await backgroundSync();
    expect(res).toEqual({ success: false, error: FAILURE_MESSAGES.NETWORK_UNREACHABLE, code: 'NETWORK_UNREACHABLE' });
    expect(['STARTTLS_UNAVAILABLE', 'CERTIFICATE_UNTRUSTED', 'PLAINTEXT_NOT_ALLOWED']).not.toContain(res.code);
    expect(res).not.toHaveProperty('retryable');
  });
});
