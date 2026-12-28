import { accountLogLabel, folderLogLabel, getLogLevel, OAuthError, setLogLevel, setLogSink, SyncEngine, TimeoutError, type SyncStatus } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1 in sync-handlers.ts: a failed connect, probe or sync answers what
// it WAS (a fixed sentence and a stable code: the server refused the sign-in,
// the network is down, the certificate is not trusted) or the channel's own
// sentence, never the caught error's text — ImapFlow keeps the server's reply
// and the LOGIN it ran on its errors, a resolver names the host. Changed
// deliberately: these handlers used to return `(error as Error).message`.
// What breaks if this file fails: server or account text reaches the window
// again; the account form can no longer tell a wrong password from a dead
// network (the classified sentences are how it says so now); the window's
// re-authentication prompt stops firing (it reads AUTH_REFUSED); or a failure
// leaves no line in app.log, or one that quotes the server.
//
// The harness follows imap-connect-security.test.ts, with the REAL core
// classifiers (that file stubs isAuthError), so the codes here are the ones a
// release computes.

const h = vi.hoisted(() => {
  const on = () => vi.fn();
  return {
    handlers: new Map<string, (...a: any[]) => any>(),
    current: 'acct-active',
    registry: [] as Array<Record<string, unknown>>,
    /** Set: the engine behind imap:sync is this real one. */
    realEngine: null as unknown,
    sent: [] as unknown[][],
    /** Set: reading the account registry fails (the core DB locked). */
    registryError: null as Error | null,
    parked: { reason: null } as { reason: 'quota' | 'timeout' | null; backoffMs?: number; attempt?: number },
    probeConnect: vi.fn(async (_cfg: unknown) => {}),
    loadImapAccount: vi.fn(async () => null as unknown),
    clearImapAccount: vi.fn(async () => {}),
    getAccessTokenForMailHost: vi.fn(async () => 'token'),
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
      ensureConnection: vi.fn(async () => true),
      syncAll: vi.fn(async (_opts: unknown) => {}),
      stopSync: vi.fn(async () => {}),
      backfillOlderChunk: vi.fn(async (_path: string) => null),
      startRealTime: vi.fn(async (_path: string) => 'idle'),
      stopRealTime: vi.fn(async () => {}),
      repairIncompleteEmails: vi.fn(async () => {}),
      // The IDLE event bridges.
      on: vi.fn(),
      removeListener: vi.fn(),
      processPendingOps: vi.fn(async () => {}),
      onDisconnect: on(),
      onReconnect: on(),
      onReconnecting: on(),
      onReconnectFailed: on(),
      onAuthError: on(),
      onSecurityError: on(),
    },
  };
});

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  app: { getPath: () => '/tmp/sarvinbox-sync-failures-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`v11${s}`), decryptString: (b: Buffer) => b.subarray(3).toString(),
  },
}));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  // The probe's throwaway client: connect() resolves or rejects as the test says.
  ImapFlowClient: class {
    setShuttingDown() { /* no-op */ }
    on() { return this; }
    connect(cfg: unknown) { return h.probeConnect(cfg); }
    async disconnect() { /* no-op */ }
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => { if (h.registryError) throw h.registryError; return h.registry; },
}));
vi.mock('../../../../electron/services/quota-backoff', () => ({
  createQuotaBackoff: () => ({ remainingMs: () => 0, forgetTimeout: vi.fn(), networkChanged: vi.fn(), park: vi.fn(), clear: vi.fn(), parkOnError: () => h.parked }),
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => null,
  requireStorage: () => ({}),
  getStorageFor: () => null,
  getSyncEngine: () => h.engine,
  getSyncEngineFor: () => h.engine,
  requireSyncEngine: () => h.realEngine ?? h.engine,
  getMainWindow: () => null,
  sendToWindow: (...args: unknown[]) => { h.sent.push(args); return true; },
  getCurrentAccountId: () => h.current,
  setCurrentAccount: vi.fn(),
  getIsQuitting: () => false,
  getSystemSuspended: () => false,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: { getFolders: async () => [] }, syncEngine: h.engine })),
  accountInboxUnread: vi.fn(() => 0),
  accountDbExists: () => true,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({
  getValidAccessToken: vi.fn(),
  getAccessTokenForMailHost: h.getAccessTokenForMailHost,
  attachImapBearer: (c: unknown) => c,
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: vi.fn() }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: vi.fn(async () => {}), loadImapAccount: h.loadImapAccount, clearImapAccount: h.clearImapAccount,
  forgetImapAccountFor: vi.fn(async () => true),
}));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => 'me@x.com',
  setPipelineUserProfile: vi.fn(),
  provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(),
}));

import { FakeEmailStorage } from '../../../../../../packages/core/src/test-support/fake-email-storage';
import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import {
  BACKGROUND_SYNC_FAILED_MESSAGE, IMAP_CONNECT_FAILED_MESSAGE, IMAP_PROBE_FAILED_MESSAGE, IMAP_SIGN_IN_AGAIN_MESSAGE, registerSyncHandlers,
} from '../../../../electron/ipc/sync-handlers';
import { resetFakeCoreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { setAccountSecrets } from '../../../../electron/services/secure-credential-store';
import { ACCOUNT_FORM_MESSAGES, FAILURE_MESSAGES } from '../../../../electron/utils/ipc-failure';

/** Text a server, a resolver or the account put in an error: none may reach the window or app.log. */
const SENTINEL = 'sentinel';
const ACCOUNT = {
  host: 'mail.example.org', port: 993, secure: true, security: 'ssl',
  username: 'me@x.com', password: 'pw', authMethod: 'password',
};
const activeRow = { id: 'acct-active', email: 'me@x.com', imapConfig: { host: ACCOUNT.host, username: 'me@x.com' }, smtpConfig: null, smtpConfigured: false };

/** ImapFlow's refused LOGIN: the server's reply and the command it ran ride on the error. */
const authRefusal = () => Object.assign(new Error('Command failed'), {
  authenticationFailed: true,
  textCode: 'AUTHENTICATIONFAILED',
  responseText: `Invalid credentials for jane.${SENTINEL}@example.org`,
  executedCommand: `A1 LOGIN "jane.${SENTINEL}@example.org" "${SENTINEL}-password"`,
});
const networkFailure = () => Object.assign(new Error(`getaddrinfo ENOTFOUND imap.${SENTINEL}.example`), { code: 'ENOTFOUND' });
const certificateRefusal = () => Object.assign(new Error(`imap.${SENTINEL}.example presented a certificate Sarv Inbox does not trust`), { code: 'CERTIFICATE_UNTRUSTED' });
const oddFailure = () => Object.assign(new Error(`Unexpected ${SENTINEL} state in /Users/${SENTINEL}/db`), { code: 'EODD' });

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args) as Promise<Record<string, unknown>>;

function expectNothingQuoted(answer: unknown, logs: CapturedLogs): void {
  expect(JSON.stringify(answer).toLowerCase()).not.toContain(SENTINEL);
  expect(logs.lines.filter((line) => line.toLowerCase().includes(SENTINEL))).toEqual([]);
}

let logs: CapturedLogs;
beforeEach(() => {
  resetFakeCoreDb();
  h.handlers.clear();
  h.current = 'acct-active';
  h.registry = [activeRow];
  h.registryError = null;
  h.realEngine = null;
  h.sent.length = 0;
  h.parked = { reason: null };
  vi.clearAllMocks();
  h.engine.isConnected.mockReturnValue(false);
  h.engine.connect.mockResolvedValue(undefined);
  h.engine.isConnectedWith.mockImplementation((cfg) => h.engine.connect.mock.calls.some(([c]) => c === cfg));
  h.probeConnect.mockResolvedValue(undefined);
  h.getAccessTokenForMailHost.mockResolvedValue('token');
  delete (h.engine as Record<string, unknown>).isInQuotaCooldown;
  registerSyncHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('imap:probeCredentials — the account form is told what went wrong, in fixed words', () => {
  it.each([
    ['a refused password', authRefusal, { error: FAILURE_MESSAGES.AUTH_REFUSED, code: 'AUTH_REFUSED' }],
    // Changed on purpose: it read "Check your internet connection", for a typing
    // mistake in the server name.
    ['a server name nobody has', networkFailure, { error: ACCOUNT_FORM_MESSAGES.nameNotFound, code: 'NETWORK_UNREACHABLE' }],
    ['an untrusted certificate', certificateRefusal, { error: FAILURE_MESSAGES.CERTIFICATE_UNTRUSTED, code: 'CERTIFICATE_UNTRUSTED' }],
    ['anything else', oddFailure, { error: IMAP_PROBE_FAILED_MESSAGE }],
  ] as const)('answers %s with its sentence and code, quoting nothing', async (_label, failure, expected) => {
    h.probeConnect.mockRejectedValueOnce(failure());

    const answer = await call('imap:probeCredentials', ACCOUNT, 'acct-new');

    expect(answer).toEqual({ success: false, ...expected });
    expectNothingQuoted(answer, logs);
    // The one line about it (info: a wrong password is an expected outcome).
    expect(logs.containing('probeCredentials rejected')).toHaveLength(1);
  });

  // Breaks: a sign-in that cannot mint a token (a revoked grant) answers the
  // provider's text, or reads as anything but a refused sign-in.
  it('answers a dead OAuth sign-in as AUTH_REFUSED, with one log line', async () => {
    h.getAccessTokenForMailHost.mockRejectedValueOnce(new OAuthError(`Token refresh failed (400): invalid_grant for ${SENTINEL}`, 'REAUTH_REQUIRED'));

    const answer = await call('imap:probeCredentials', { ...ACCOUNT, authMethod: 'oauth2', oauthProvider: 'gmail', password: '' });

    expect(answer).toEqual({ success: false, error: FAILURE_MESSAGES.AUTH_REFUSED, code: 'AUTH_REFUSED' });
    expectNothingQuoted(answer, logs);
    expect(logs.containing('[IPC] imap:probeCredentials failed (AUTH_REFUSED)')).toHaveLength(1);
  });

  // The ordinary case is unchanged.
  it('answers success as before', async () => {
    expect(await call('imap:probeCredentials', ACCOUNT, 'acct-new')).toEqual({ success: true });
  });
});

describe('imap:connect — a failed connect says what it was', () => {
  // Breaks: a refused password reads as "could not connect" (the window would
  // not raise re-authentication), or the reply is quoted.
  it('answers a refused password as AUTH_REFUSED, not retryable', async () => {
    h.engine.connect.mockRejectedValueOnce(authRefusal());

    const answer = await call('imap:connect', ACCOUNT, 'acct-active');

    expect(answer).toEqual({ success: false, error: FAILURE_MESSAGES.AUTH_REFUSED, code: 'AUTH_REFUSED', retryable: false });
    expectNothingQuoted(answer, logs);
    expect(logs.containing('IMAP connect error')).toHaveLength(1);
  });

  // Breaks: a revoked OAuth session (settled until the user signs in) is
  // answered with the provider's text, or without the code the window's
  // re-authentication prompt keys on.
  it('answers a dead OAuth session as AUTH_REFUSED, never retryable', async () => {
    h.engine.connect.mockRejectedValueOnce(new OAuthError(`Token refresh failed (400): invalid_grant ${SENTINEL}`, 'REAUTH_REQUIRED'));

    const answer = await call('imap:connect', ACCOUNT, 'acct-active');

    expect(answer).toMatchObject({ success: false, code: 'AUTH_REFUSED', retryable: false });
    expect([FAILURE_MESSAGES.AUTH_REFUSED, IMAP_SIGN_IN_AGAIN_MESSAGE]).toContain(answer.error);
    expectNothingQuoted(answer, logs);
  });

  // A bearer refused for the host it was about to go to is terminal too, but
  // signing in again cannot change the address. Breaks: it is answered as
  // AUTH_REFUSED again, so the window raises the re-authentication prompt
  // (which cannot fix a host) and its recovery connect deletes main's saved
  // last-good config (App.tsx clears it on isSignInRefused, which reads only
  // AUTH_REFUSED) — for a server-name problem.
  it.each([
    ['thrown by the token layer itself', () => new OAuthError(`Refusing to send the gmail token to imap.${SENTINEL}.example`, 'TOKEN_DESTINATION_REFUSED')],
    ['wrapped by the IMAP client (OAUTH_REFRESH_FAILED, the refusal on cause)', () => Object.assign(
      new Error(`OAuth token refresh failed: Refusing to send the gmail token to imap.${SENTINEL}.example`),
      { code: 'OAUTH_REFRESH_FAILED', cause: new OAuthError(`Refusing to send the gmail token to imap.${SENTINEL}.example`, 'TOKEN_DESTINATION_REFUSED') },
    )],
  ])('answers a token kept from a server not its provider\'s as TOKEN_DESTINATION_REFUSED (%s), never AUTH_REFUSED', async (_label, make) => {
    h.engine.connect.mockRejectedValueOnce(make());

    const answer = await call('imap:connect', ACCOUNT, 'acct-active');

    expect(answer).toEqual({
      success: false, error: FAILURE_MESSAGES.TOKEN_DESTINATION_REFUSED, code: 'TOKEN_DESTINATION_REFUSED', retryable: false,
    });
    expect(logs.containing('the sign-in may not be sent to this server')).toHaveLength(1);
    expect(logs.containing('only an interactive sign-in can fix this')).toEqual([]);
    expectNothingQuoted(answer, logs);
  });

  // Breaks: a new account's wrong server name (a password typed in) blames the
  // internet connection, or an account that worked is told that its right server
  // name is wrong while the server is down (no password is typed then).
  it('names the setting to check only for a password typed into a form', async () => {
    h.engine.connect.mockRejectedValueOnce(networkFailure());
    expect(await call('imap:connect', ACCOUNT, 'acct-active')).toMatchObject({ success: false, error: ACCOUNT_FORM_MESSAGES.nameNotFound, code: 'NETWORK_UNREACHABLE' });

    await setAccountSecrets('acct-active', { imap: { password: 'pw', host: ACCOUNT.host } });
    h.engine.connect.mockRejectedValueOnce(networkFailure());
    expect(await call('imap:connect', { ...ACCOUNT, password: '' }, 'acct-active'))
      .toMatchObject({ success: false, error: FAILURE_MESSAGES.NETWORK_UNREACHABLE, code: 'NETWORK_UNREACHABLE' });
  });

  // Breaks: a browser sign-in, whose addresses the user never typed, is told to
  // check the server name.
  it('names no setting for a browser sign-in that is being checked', async () => {
    h.probeConnect.mockRejectedValueOnce(networkFailure());
    expect(await call('imap:probeCredentials', { ...ACCOUNT, password: '', authMethod: 'oauth2', oauthProvider: 'gmail' }))
      .toMatchObject({ success: false, error: FAILURE_MESSAGES.NETWORK_UNREACHABLE });
  });

  // Transient vs permanent: a parked failure (quota, timeout) is retryable,
  // anything else is not — and neither quotes the error.
  it('answers an unrecognised failure with the fixed sentence, retryable only when parked', async () => {
    h.engine.connect.mockRejectedValueOnce(oddFailure());
    expect(await call('imap:connect', ACCOUNT, 'acct-active')).toEqual({ success: false, error: IMAP_CONNECT_FAILED_MESSAGE, retryable: false });

    h.parked = { reason: 'quota', backoffMs: 45_000, attempt: 1 };
    h.engine.connect.mockRejectedValueOnce(Object.assign(new Error(`NO [LIMIT] too many connections for ${SENTINEL}`), { code: 'EODD' }));
    const parked = await call('imap:connect', ACCOUNT, 'acct-active');
    expect(parked).toMatchObject({ success: false, retryable: true });
    expectNothingQuoted(parked, logs);
  });

  // Breaks: an unreadable account list (the core DB locked) is answered with
  // the generic sentence instead of saying so, and the user cannot tell a
  // transient refusal from a broken account.
  it('says the account list could not be read, without dialling', async () => {
    const { ACCOUNT_LIST_UNREADABLE } = await import('../../../../electron/services/connect-owner');
    h.registryError = new Error(`core DB unreadable: /Users/${SENTINEL}`);

    const answer = await call('imap:connect', ACCOUNT, 'acct-active');

    expect(answer).toMatchObject({ success: false, error: ACCOUNT_LIST_UNREADABLE });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expectNothingQuoted(answer, logs);
  });
});

describe('accounts:backgroundSync — a background account\'s failure', () => {
  const backgroundSync = () => call('accounts:backgroundSync', { accountId: 'acct-a', config: ACCOUNT });
  beforeEach(() => {
    h.registry = [activeRow, { id: 'acct-a', email: 'me@x.com', imapConfig: { host: ACCOUNT.host, port: 993, username: 'me@x.com' }, smtpConfig: null, smtpConfigured: false }];
  });

  // Multi-account: the sidebar badge path. Breaks: a background account's
  // refused password or odd failure is answered with the server's text.
  it.each([
    ['a refused password', authRefusal, { error: FAILURE_MESSAGES.AUTH_REFUSED, code: 'AUTH_REFUSED' }],
    ['anything else', oddFailure, { error: BACKGROUND_SYNC_FAILED_MESSAGE }],
  ] as const)('answers %s in fixed words', async (_label, failure, expected) => {
    h.engine.connect.mockRejectedValueOnce(failure());
    const answer = await backgroundSync();
    expect(answer).toMatchObject({ success: false, ...expected });
    expectNothingQuoted(answer, logs);
  });
});

describe('the other imap:* channels — a failure answers the channel\'s sentence', () => {
  const boom = () => { throw oddFailure(); };
  it.each([
    ['imap:disconnect', [], () => h.engine.disconnect.mockImplementationOnce(async () => boom()), 'Could not disconnect from the mail server.'],
    ['imap:getSavedConfig', [], () => h.loadImapAccount.mockImplementationOnce(async () => boom()), 'Could not read the saved account settings.'],
    ['imap:clearSavedConfig', [], () => h.clearImapAccount.mockImplementationOnce(async () => boom()), 'Could not forget the saved account settings.'],
    ['imap:resetAndReconnect', [], () => { (h.engine as Record<string, unknown>).isInQuotaCooldown = () => boom(); }, 'Could not reconnect to the mail server.'],
    ['imap:ensureConnection', [], () => h.engine.ensureConnection.mockImplementationOnce(async () => boom()), 'Could not reconnect to the mail server.'],
    ['imap:sync', [{ folders: ['INBOX'] }], () => h.engine.syncAll.mockImplementationOnce(async () => boom()), 'Could not sync your mail.'],
    ['imap:backfillChunk', ['INBOX'], () => h.engine.backfillOlderChunk.mockImplementationOnce(async () => boom()), 'Could not load older mail.'],
    ['imap:stopSync', [], () => h.engine.stopSync.mockImplementationOnce(async () => boom()), 'Could not stop the sync.'],
    ['imap:isConnected', [], () => h.engine.isConnected.mockImplementationOnce(() => boom()), 'Could not check the connection to the mail server.'],
    ['imap:startIdle', ['INBOX'], () => h.engine.startRealTime.mockImplementationOnce(async () => boom()), 'Could not start receiving new mail as it arrives.'],
    ['imap:stopIdle', [], () => h.engine.stopRealTime.mockImplementationOnce(async () => boom()), 'Could not stop receiving new mail as it arrives.'],
  ] as const)('%s answers its sentence and logs one line without the message', async (channel, args, arrange, sentence) => {
    arrange();

    const answer = await call(channel, ...args);

    expect(answer).toEqual({ success: false, error: sentence });
    expectNothingQuoted(answer, logs);
    const failed = logs.containing(`[IPC] ${channel} failed`);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("code: 'EODD'");
  });

  // Breaks: a hung sync is told by its words ("Sync timed out") rather than
  // its class, so a wait inside the sync that ran out is reported as an
  // ordinary failure, and the engine is left wedged for the 5-min watchdog.
  it('imap:sync answers a timed-out sync as timedOut, resets the engine, and quotes nothing', async () => {
    h.engine.syncAll.mockImplementationOnce(async () => { throw new TimeoutError(`Fetch timed out on ${SENTINEL}`); });

    const answer = await call('imap:sync', { folders: ['INBOX'] });

    expect(answer).toMatchObject({ success: false, timedOut: true, code: 'NETWORK_TIMEOUT' });
    expect(answer.error).toBe(FAILURE_MESSAGES.NETWORK_TIMEOUT);
    expect(h.engine.stopSync).toHaveBeenCalled();
    expect(h.engine.forceReconnect).toHaveBeenCalled();
    expectNothingQuoted(answer, logs);
  });

  // The words alone are not our timeout any more: an error that merely says
  // "Sync timed out" does not reset the engine (it reads as the network
  // timeout the classifier makes of it).
  it('imap:sync does not take the words "Sync timed out" for its own timeout', async () => {
    h.engine.syncAll.mockImplementationOnce(async () => { throw new Error('Sync timed out'); });
    const answer = await call('imap:sync', { folders: ['INBOX'] });
    expect(answer).not.toHaveProperty('timedOut');
    expect(h.engine.stopSync).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ success: false, code: 'NETWORK_TIMEOUT' });
  });
});

describe('imap:sync — a long sync', () => {
  type Progress = { messagesProcessed: number; foldersCompleted: number };
  const running = () => {
    let finish!: (outcome: unknown) => void;
    let report!: (status: Progress) => void;
    h.engine.syncAll.mockImplementationOnce(((options: { onProgress: (status: Progress) => void }) => {
      report = options.onProgress;
      return new Promise((resolve) => { finish = resolve; });
    }) as never);
    const answer = call('imap:sync', { folders: ['INBOX'] });
    return { answer, finish: (outcome?: unknown) => finish(outcome), stored: (messages: number) => report({ messagesProcessed: messages, foldersCompleted: 0 }) };
  };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // THE regression: the first sync of a large mailbox was stopped after two
  // minutes with 280 of the newest 1,000 mails stored, and the rest had holes.
  it('goes on for as long as it stores mail', async () => {
    const sync = running();
    for (let stored = 10; stored <= 50; stored += 10) {
      await vi.advanceTimersByTimeAsync(110_000);
      sync.stored(stored);
    }
    expect(h.engine.stopSync).not.toHaveBeenCalled();
    sync.finish({ complete: true });
    expect(await sync.answer).toEqual({ success: true });
  });

  // Breaks: a dead connection keeps the folder on "Syncing" for good.
  it('is stopped two minutes after the last mail, and after half an hour at the latest', async () => {
    const hung = running();
    await vi.advanceTimersByTimeAsync(60_000);
    hung.stored(10);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(await hung.answer).toMatchObject({ success: false, timedOut: true });
    expect(h.engine.stopSync).toHaveBeenCalledOnce();

    const endless = running();
    for (let minute = 1; minute <= 31; minute += 1) {
      endless.stored(minute);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(await endless.answer).toMatchObject({ success: false, timedOut: true });
  });

  // Breaks: the window says "Live" although a part of the newest mail could not be fetched.
  it('says when some of the newest mail is missing', async () => {
    const sync = running();
    await vi.advanceTimersByTimeAsync(0);
    sync.finish({ complete: false });
    expect(await sync.answer).toEqual({ success: true, incomplete: true });
  });
});

describe('imap:sync — what it says about the sync', () => {
  // Breaks: a failed sync hands the window the server's own reply (and a stack
  // with install paths) in the last progress event. Run with the real engine, as
  // the event after a failure is the engine's own doing.
  it('never sends the error of a failed sync with its progress', async () => {
    const engine = new SyncEngine(new FakeEmailStorage().asStorage());
    const seen: SyncStatus[] = [];
    const syncAll = engine.syncAll.bind(engine);
    vi.spyOn(engine, 'syncAll').mockImplementation((options) => syncAll({
      ...options, onProgress: (status) => { seen.push(status); options?.onProgress?.(status); },
    }));
    const internals = engine as unknown as { connectionManager: { ensureConnection: () => Promise<boolean> } };
    internals.connectionManager.ensureConnection = async () => { throw oddFailure(); };
    h.realEngine = engine;

    const answer = await call('imap:sync', {});

    expect(answer).toMatchObject({ success: false });
    // Not vacuous: the engine did report a failed state, with its error.
    expect(seen.at(-1)).toMatchObject({ state: 'error', lastError: expect.any(Error) });
    const progress = h.sent.filter(([channel]) => channel === 'sync:progress').map(([, status]) => status);
    expect(progress).toHaveLength(seen.length);
    expect(progress.at(-1)).toMatchObject({ state: 'error', percentComplete: 0 });
    for (const status of progress) expect(status).not.toHaveProperty('lastError');
    expectNothingQuoted(progress, logs);
  });

  // Breaks: opening a folder writes the name the user gave it (a client, an
  // illness) to app.log, which they attach to a bug report.
  it('names the folders it syncs by their labels', async () => {
    await call('imap:sync', { folders: ['INBOX', `Clients/${SENTINEL} Ltd`] });
    expect(logs.containing('Starting sync')[0]).toContain(folderLogLabel(`Clients/${SENTINEL} Ltd`));
    expect(logs.containing('Starting sync')[0]).toContain('INBOX');
    expectNothingQuoted(null, logs);
    // The engine still gets the names themselves.
    expect(h.engine.syncAll).toHaveBeenCalledWith(expect.objectContaining({ folders: ['INBOX', `Clients/${SENTINEL} Ltd`] }));
  });
});

describe('a folder whose list changed without a per-message event', () => {
  // Breaks: a gap in the folder is filled, or another device moves mail back, and
  // the open list stays short until the user goes to another folder and back.
  it('is named to the window together with its account', async () => {
    h.current = 'acct-a';
    h.engine.isConnected.mockReturnValue(true);
    await call('imap:startIdle', 'INBOX');
    const onFolderChanged = h.engine.on.mock.calls.find(([event]) => event === 'folder-changed')?.[1] as (path: string) => void;
    expect(onFolderChanged).toBeDefined();
    h.sent.length = 0;
    onFolderChanged('Projects');
    expect(h.sent).toEqual([['folders:updated', { accountId: 'acct-a', folderPath: 'Projects' }]]);
  });
});

describe('the summary of mail events the server pushed', () => {
  // Breaks: every new mail, flag change and deletion writes the account's id
  // (it spells out the owner's address) and the name the user gave the folder
  // to app.log again. The line is built in a counter, so the guard that reads
  // log calls (mail-text-log-guard.test.ts) cannot see it.
  it('names the account and the folder by their labels, and still tells the window which they are', async () => {
    const id = `acct-jane-${SENTINEL}-example-org--mail-example-org`;
    const folder = `Clients/${SENTINEL} Ltd`;
    h.current = id;
    h.engine.isConnected.mockReturnValue(true);
    vi.useFakeTimers();
    try {
      await call('imap:startIdle', 'INBOX');
      const onNewEmail = h.engine.on.mock.calls.find(([event]) => event === 'new-email')?.[1] as (emailId: string, path: string) => void;
      expect(onNewEmail).toBeDefined();
      onNewEmail('e1', folder);
      onNewEmail('e2', 'INBOX');
      vi.advanceTimersByTime(1_000);
    } finally {
      vi.useRealTimers();
    }

    const summary = logs.containing('[IDLE] events:');
    expect(summary).toHaveLength(1);
    expect(summary[0]).toContain(`account=${accountLogLabel(id)}`);
    expect(summary[0]).toContain(`folder=${folderLogLabel(folder)}`);
    expect(summary[0]).toContain('folder=INBOX');
    expectNothingQuoted(null, logs);
  });
});
