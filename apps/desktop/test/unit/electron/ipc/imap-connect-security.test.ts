import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  // The real transport rules (pure): which relaxations a config asks for and may have.
  ...(await import('@sarvinbox/core/connection-security')),
  // The real certificate rules (pure): which failures are an untrusted certificate, and the pin options.
  ...(await import('../../../../../../packages/core/src/utils/tls')),
  withTimeout: (p: Promise<unknown>) => p,
  accountIdFor: (user: string, host?: string) => (host ? `acct-${user}--${host}` : `acct-${user}`),
  ImapFlowClient: class {},
  isAuthError: () => false,
  isQuotaError: () => false,
  isStartTlsUnavailableError: (e: { code?: string } | undefined) => e?.code === 'STARTTLS_UNAVAILABLE',
  STARTTLS_UNAVAILABLE: 'STARTTLS_UNAVAILABLE',
  isTerminalOAuthError: () => false,
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  LogAggregator: class { note() { /* no-op */ } },
  planFolderDrift: () => ({}),
  applyFolderDrift: async () => ({}),
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => [] }));
vi.mock('../../../../electron/services/quota-backoff', () => ({
  createQuotaBackoff: () => ({ remainingMs: () => 0, park: vi.fn(), clear: vi.fn(), parkOnError: () => ({ reason: null }) }),
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => null,
  requireStorage: () => ({}),
  getStorageFor: () => null,
  getSyncEngine: () => (h.noActiveEngine ? null : h.active ?? h.engine),
  getSyncEngineFor: () => h.engine,
  requireSyncEngine: () => h.engine,
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (channel: string, payload?: unknown, code?: unknown) => h.sent.push(code === undefined ? [channel, payload] : [channel, payload, code]) } }),
  sendToWindow: vi.fn(),
  getCurrentAccountId: () => 'acct-active',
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
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn() }));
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

import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { resetFakeCoreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { ensureAccountRuntime } from '../../../../electron/services/accounts-runtime';
import { setAccountSecrets } from '../../../../electron/services/secure-credential-store';
import { setCurrentAccount } from '../../../../electron/shared';

const NONE_ACCOUNT = {
  host: 'mail.example.org', port: 143, secure: false, security: 'none', allowInsecureTLS: true,
  username: 'me@x.com', password: 'pw', authMethod: 'password',
};
const connect = (config: Record<string, unknown>) => h.handlers.get('imap:connect')!({}, config, 'acct-a');

beforeEach(() => {
  h.handlers.clear();
  // Not h.listeners: sync-handlers bridges each engine's events ONCE per
  // process (disconnectBridged), so they stay registered across tests.
  h.sent.length = 0;
  h.saveImapAccount.mockClear();
  h.clearImapAccount.mockClear();
  h.forgetImapAccountFor.mockClear();
  h.active = null;
  h.noActiveEngine = false;
  h.dbExists = false;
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
  it('saves the connection security that was used, not the one the request asked for', async () => {
    resetFakeCoreDb();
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
    expect(await connect({ ...NONE_ACCOUNT, security: 'starttls' })).toEqual({
      success: false, error: refusal.message, retryable: false, code: 'STARTTLS_UNAVAILABLE',
    });
    expect(h.clearImapAccount).not.toHaveBeenCalled();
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
    expect(h.sent).toContainEqual(['imap:security-error', 'The incoming mail server … did not agree to encrypt', 'STARTTLS_UNAVAILABLE']);
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });

  // CASA 4.1.2. Breaks: a reconnect refused over a changed certificate reaches
  // the window as a STARTTLS problem ("set security to None" — wrong advice),
  // or forgets the account as if the password had been rejected.
  it('tells the window when a reconnect meets a certificate the account does not trust', async () => {
    await connect(NONE_ACCOUNT);
    h.listeners.get('security-error')!(Object.assign(new Error('… presented a certificate Sarv Inbox does not trust …'), { code: 'CERTIFICATE_UNTRUSTED' }));
    expect(h.sent).toContainEqual(['imap:security-error', '… presented a certificate Sarv Inbox does not trust …', 'CERTIFICATE_UNTRUSTED']);
    expect(h.clearImapAccount).not.toHaveBeenCalled();
  });
});

describe('imap:connect — a rejected sign-in, with several accounts', () => {
  // The account's kind does not matter here: a revoked OAuth grant and a rejected
  // password reach this same event.
  const ACCOUNT = { ...NONE_ACCOUNT, host: 'imap.mine.example' };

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
  // account as it was then, and miss the one saved since a change of user or server.
  it('forgets the account as it last connected, not as it first did', async () => {
    expect(await connect(ACCOUNT)).toMatchObject({ success: true });
    expect(await connect({ ...ACCOUNT, username: 'renamed@x.com' })).toMatchObject({ success: true });
    h.listeners.get('auth-error')!(new Error('invalid_grant'));

    expect(h.forgetImapAccountFor).toHaveBeenLastCalledWith(expect.objectContaining({ username: 'renamed@x.com' }));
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
