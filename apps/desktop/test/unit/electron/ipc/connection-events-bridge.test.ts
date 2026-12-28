import { EventEmitter } from 'events';

import { FAILURE_CODES } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What the window is told about each account's connection (bridgeConnectionEvents
// in sync-handlers.ts). The bridge used to be set up only after a SUCCESSFUL
// imap:connect, so an account first connected in the background never reported
// anything once the user switched to it. What breaks if this file fails:
// - a dropped account stays on "Live", or a recovered one on "Disconnected",
//   until the user reconnects by hand;
// - a changed password raises no prompt and no mark;
// - a background account's retries flicker the status of the one on screen;
// - one real drop is reported (and counted as instability) several times.

/** The engine as the handlers use it: real events, scripted connects. */
class FakeEngine extends EventEmitter {
  live = false;
  idle = false;
  connect = vi.fn(async (_config: Record<string, unknown>) => { this.live = true; });
  isConnected = vi.fn(() => this.live);
  isConnectedWith = vi.fn(() => this.live);
  isRealTimeActive = vi.fn(() => this.idle);
  isForceReconnecting = vi.fn(() => false);
  dialling = false;
  isConnecting = vi.fn(() => this.dialling);
  waitUntilConnected = vi.fn(async (_timeoutMs?: number) => this.live);
  initializePool = vi.fn(async () => {});
  planPool = vi.fn((_config: Record<string, unknown>) => {});
  disconnect = vi.fn(async () => { this.live = false; });
  processPendingOps = vi.fn(async () => {});
  stopRealTime = vi.fn(async () => {});
  startRealTime = vi.fn(async () => 'idle');
  syncAll = vi.fn(async (_options?: unknown) => {});
  repairIncompleteEmails = vi.fn(async () => {});
  isInQuotaCooldown = vi.fn(() => false);
  isInAuthCooldown = vi.fn(() => false);
  resetReconnectAttempts = vi.fn();
  verifyConnection = vi.fn(async () => this.live);
  forceReconnect = vi.fn(async (_config?: Record<string, unknown>) => {});
  /** The settings that last worked, when a test cares (null: none has stood yet). */
  worked: Record<string, unknown> | null = null;
  hasWorkedWith = vi.fn((config: Record<string, unknown>) => (this.worked
    ? this.worked.port === config.port && this.worked.password === config.password : null));
  retrying = false;
  isReconnecting = vi.fn(() => this.retrying);
  keepReconnecting = vi.fn((_options?: { fresh?: boolean; connectGate?: () => number; onConnectError?: (error: unknown) => void }) => true);
  stopSync = vi.fn();
  onDisconnect = (cb: () => void) => { this.on('drop', cb); };
  onReconnect = (cb: () => void) => { this.on('recovered', cb); };
  onReconnecting = (cb: () => void) => { this.on('retrying', cb); };
  onReconnectFailed = (cb: () => void) => { this.on('gave-up', cb); };
  onAuthError = (cb: (error: Error) => void) => { this.on('auth', cb); };
  onSecurityError = (cb: (error: Error) => void) => { this.on('security', cb); };
}

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  sent: [] as unknown[][],
  engines: new Map<string, any>(),
  current: 'acct-one' as string | null,
  cleared: [] as unknown[],
  unstable: [] as unknown[],
  forgotten: [] as Array<Record<string, unknown>>,
  registered: ['acct-one', 'acct-two'],
  registryUnreadable: false,
  /** The server port each account has on record (none: an account from before it was saved). */
  ports: new Map<string, number>(),
  /** The try-out connection changed settings get first. */
  probe: vi.fn(async (_config: Record<string, unknown>) => {}),
  storage: { getFolders: async () => [] },
  /** The open mailboxes by account, when a test cares which one is meant. */
  stores: new Map<string, unknown>(),
  suspended: false,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
}));
vi.mock('@sarvinbox/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sarvinbox/core')>();
  return {
    ...actual,
    planFolderDrift: () => ({}),
    applyFolderDrift: async () => ({}),
    ImapFlowClient: class {
      setShuttingDown() { /* no-op */ }
      on() { /* no-op */ }
      connect = h.probe;
      disconnect = async () => {};
    },
  };
});
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => h.registered.map((id) => ({
    id,
    email: `${id}@example.org`,
    imapConfig: { host: 'mail.example.org', username: `${id}@example.org`, ...(h.ports.has(id) ? { port: h.ports.get(id), security: 'ssl' } : {}) },
    smtpConfig: null,
    smtpConfigured: false,
  })),
  isRegisteredAccountId: (id: string) => {
    if (h.registryUnreadable) throw new Error('SQLITE_NOTADB');
    return h.registered.includes(id);
  },
}));
// The real back-off, with a note of who was freed.
vi.mock('../../../../electron/services/quota-backoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../electron/services/quota-backoff')>();
  return {
    ...actual,
    createQuotaBackoff: () => {
      const real = actual.createQuotaBackoff();
      return { ...real, clear: (id: string | null) => { h.cleared.push(id); real.clear(id); } };
    },
  };
});
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.stores.get(h.current ?? '') ?? null,
  getStorageFor: (id: string) => h.stores.get(id) ?? null,
  getSyncEngine: () => h.engines.get(h.current ?? '') ?? null,
  getSyncEngineFor: (id: string) => h.engines.get(id) ?? null,
  requireSyncEngine: () => h.engines.get(h.current ?? ''),
  sendToWindow: (...args: unknown[]) => { h.sent.push(args); return true; },
  getMainWindow: () => ({ webContents: { send: (...args: unknown[]) => { h.sent.push(args); } } }),
  getAllAccountRuntimes: () => new Map(),
  getCurrentAccountId: () => h.current,
  setCurrentAccount: vi.fn(),
  getIsQuitting: () => false,
  getSystemSuspended: () => h.suspended,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async (id: string) => ({ storage: h.storage, syncEngine: h.engines.get(id) })),
  accountInboxUnread: () => 0,
  accountDbExists: () => false,
  loadPrimaryAccountId: () => null,
}));
vi.mock('../../../../electron/services/certificate-trust', () => ({
  applyCertificatePin: async (config: unknown) => config,
  requestingWindow: () => null,
  withCertificateApproval: (attempt: () => unknown) => attempt(),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: vi.fn(), attachImapBearer: (c: unknown) => c }));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/outbox-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../electron/services/outbox-service')>()),
  wakeOutboxOf: vi.fn(async () => {}),
}));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: (engine: unknown) => { h.unstable.push(engine); } }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: vi.fn(async () => {}), loadImapAccount: vi.fn(), clearImapAccount: vi.fn(),
  forgetImapAccountFor: async (account: Record<string, unknown>) => { h.forgotten.push(account); return true; },
}));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => 'me@example.org',
  setPipelineUserProfile: vi.fn(),
  provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(),
}));

import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { kickBackfillScheduler, wakeBackfillIfBehind } from '../../../../electron/services/backfill-scheduler';
import { wakeOutboxOf } from '../../../../electron/services/outbox-service';
import { FAILURE_MESSAGES } from '../../../../electron/utils/ipc-failure';

const configOf = (id: string, password = 'typed') => ({ host: 'mail.example.org', port: 993, secure: true, username: `${id}@example.org`, password, authMethod: 'password' });
const connect = (id: string, options?: { automatic?: boolean }, password?: string) => h.handlers.get('imap:connect')!({}, configOf(id, password), id, options);
const backgroundSync = (id: string, password?: string) => h.handlers.get('accounts:backgroundSync')!({}, { accountId: id, config: configOf(id, password) });
const refusal = () => Object.assign(new Error('no'), { textCode: 'AUTHENTICATIONFAILED' });
/** A first dial of `engine` with this password that got in and dropped again. */
const connectOnce = async (engine: FakeEngine, id: string, password: string) => {
  engine.dialling = false;
  await connect(id, undefined, password);
  engine.live = false;
};

let one: FakeEngine;
let two: FakeEngine;

beforeEach(() => {
  h.handlers.clear();
  h.sent.length = 0;
  h.cleared.length = 0;
  h.unstable.length = 0;
  h.forgotten.length = 0;
  h.current = 'acct-one';
  h.registryUnreadable = false;
  h.suspended = false;
  h.ports.clear();
  h.probe.mockReset().mockResolvedValue(undefined);
  one = new FakeEngine();
  two = new FakeEngine();
  h.engines.clear();
  h.engines.set('acct-one', one);
  h.engines.set('acct-two', two);
  h.stores.clear();
  vi.mocked(kickBackfillScheduler).mockClear();
  vi.mocked(wakeBackfillIfBehind).mockClear();
  vi.mocked(wakeOutboxOf).mockClear();
  registerSyncHandlers();
});
afterEach(() => { vi.useRealTimers(); });

describe('an account first connected in the background, then opened', () => {
  // Breaks: after sleep or a network drop the account the user switched to
  // stays on "Live" (or "Disconnected") for the rest of the run.
  it('reports its drops, retries and recoveries like any other', async () => {
    expect(await backgroundSync('acct-two')).toMatchObject({ success: true });
    h.current = 'acct-two'; // the user switches; the window adopts the live engine
    h.sent.length = 0;

    two.emit('drop');
    two.emit('retrying');
    two.emit('gave-up');
    two.emit('recovered');

    expect(h.sent).toEqual([['imap:disconnected'], ['imap:reconnecting'], ['imap:disconnected'], ['imap:reconnected']]);
    expect(kickBackfillScheduler).toHaveBeenCalledOnce();
  });

  // Breaks: its password is changed elsewhere and nothing ever asks for the new one.
  it('raises the sign-in prompt when its password is refused', async () => {
    await backgroundSync('acct-two');
    h.current = 'acct-two';
    h.sent.length = 0;

    two.emit('auth', refusal());

    expect(h.sent).toEqual([['imap:auth-error']]);
    expect(h.forgotten).toEqual([expect.objectContaining({ username: 'acct-two@example.org' })]);
  });

  // Breaks: an engine the Inbox Agent connected (no imap:connect, no background
  // connect of ours) stays silent after the switch.
  it('is bridged too when something else had already connected it', async () => {
    two.live = true;
    two.idle = true;
    expect(await backgroundSync('acct-two')).toMatchObject({ success: true, data: { live: true } });
    h.current = 'acct-two';
    two.emit('drop');
    expect(h.sent).toContainEqual(['imap:disconnected']);
  });

  // Breaks: the same, for an account that has no background sync at all: the
  // switch only starts IDLE on the engine it found connected.
  it('is bridged when the window adopts a connected engine', async () => {
    h.current = 'acct-two';
    two.live = true;
    await h.handlers.get('imap:startIdle')!({}, 'INBOX');
    h.sent.length = 0;
    two.emit('drop');
    expect(h.sent).toEqual([['imap:disconnected']]);
  });
});

describe('an action the mail server refused for good', () => {
  // Breaks (LT-059): THE regression. The Outbox still says "No failed actions"
  // for up to 30 seconds, and its number is a minute late, for the account on
  // screen or for one in the background.
  it('reaches the Outbox at once, once, whichever account it is of', async () => {
    await connect('acct-one');
    await connect('acct-one'); // connected again: still one listener
    await backgroundSync('acct-two');
    h.sent.length = 0;
    one.emit('action-failed');
    expect(h.sent).toEqual([['outbox:changed']]);
    two.emit('action-failed');
    expect(h.sent).toEqual([['outbox:changed'], ['outbox:changed']]);
  });
});

describe('a refusal of the very first connect', () => {
  // Breaks: only a connect that had once succeeded reported a refused password,
  // so an account that never got in showed nothing.
  it('reaches the window for the account on screen', async () => {
    one.connect.mockImplementationOnce(async () => { one.emit('auth', refusal()); throw refusal(); });
    expect(await connect('acct-one')).toMatchObject({ success: false, code: FAILURE_CODES.AUTH_REFUSED });
    expect(h.sent).toContainEqual(['imap:auth-error']);
  });

  // Breaks: a background account's wrong password is a mail stop nobody sees,
  // or it raises the sign-in prompt over the account on screen.
  it('names the account when it is not the one on screen', async () => {
    two.connect.mockImplementationOnce(async () => { two.emit('auth', refusal()); throw refusal(); });
    // Its own password: an earlier test's refusal still holds 'typed' back.
    expect(await backgroundSync('acct-two', 'wrong')).toMatchObject({ success: false, code: FAILURE_CODES.AUTH_REFUSED });
    expect(h.sent).toEqual([['accounts:connectionRefused', { accountId: 'acct-two', code: FAILURE_CODES.AUTH_REFUSED }]]);
  });
});

describe('a background account while another is on screen', () => {
  beforeEach(async () => {
    await backgroundSync('acct-two');
    h.sent.length = 0;
  });

  // Breaks: the sidebar of the account on screen flickers "Reconnecting…" for
  // somebody else's connection.
  it('keeps its drops and retries off the shared status, but counts them as instability', () => {
    two.emit('drop');
    two.emit('retrying');
    two.emit('gave-up');
    expect(h.sent).toEqual([]);
    // Changed on purpose: the drop and its own retry were counted as two
    // incidents, which is "churning": one short drop held downloads for 90 s.
    expect(h.unstable).toEqual([two]);
  });

  // Breaks: an outage with many retries pauses the download after it is over; or
  // a connection that really flaps (up, down, up, down) is not held back at all.
  it('counts an outage once, however many retries it takes, and the next one again', () => {
    two.emit('drop');
    two.emit('retrying');
    two.emit('retrying');
    expect(h.unstable).toEqual([two]);
    two.emit('recovered');
    two.emit('drop');
    two.emit('retrying');
    expect(h.unstable).toEqual([two, two]);
    two.emit('recovered');
    two.emit('retrying');
    expect(h.unstable).toEqual([two, two, two]);
  });

  // Breaks: a connection that is lost while it is being made is never counted.
  it('counts an outage that starts with a retry', () => {
    two.emit('retrying');
    two.emit('retrying');
    expect(h.unstable).toEqual([two]);
  });

  // Breaks: a drop after a recovery nobody announced (an explicit connect) is
  // taken for the old outage.
  it('counts every drop', () => {
    two.emit('drop');
    two.emit('drop');
    expect(h.unstable).toEqual([two, two]);
  });

  // Breaks: the account keeps its "not receiving mail" mark after it is back,
  // or stays parked by failures from before the recovery.
  it('says when it is back, and frees its own back-off', () => {
    h.cleared.length = 0;
    two.emit('recovered');
    expect(h.sent).toEqual([['accounts:connectionRefused', { accountId: 'acct-two', code: null }]]);
    expect(h.cleared).toEqual(['acct-two']);
    expect(kickBackfillScheduler).not.toHaveBeenCalled();
  });

  // Breaks: a certificate or encryption refusal of a background account is told
  // as a problem of the account on screen, or not at all (CASA M-5 / 4.1.2).
  it('names the account and the reason of a security refusal', () => {
    two.emit('security', Object.assign(new Error('x'), { code: 'CERTIFICATE_UNTRUSTED' }));
    expect(h.sent).toEqual([['accounts:connectionRefused', { accountId: 'acct-two', code: 'CERTIFICATE_UNTRUSTED' }]]);
  });
});

// Breaks: an account added when the others are complete has its newest mail only; the
// rest, and every other folder, comes up to 30 minutes later.
describe('older mail that is still missing', () => {
  const boxOne = { box: 'one' }; const boxTwo = { box: 'two' };
  beforeEach(() => { h.stores.set('acct-one', boxOne); h.stores.set('acct-two', boxTwo); });

  it('is asked for once the first sync has stored the newest, and not at the connect', async () => {
    await connect('acct-one');
    expect(wakeBackfillIfBehind).not.toHaveBeenCalled();
    // The user goes on to another account while this one is still being read.
    one.syncAll.mockImplementationOnce(async () => { h.current = 'acct-two'; });
    expect(await h.handlers.get('imap:sync')!({}, {})).toMatchObject({ success: true });
    expect(vi.mocked(wakeBackfillIfBehind).mock.calls).toEqual([[boxOne]]);
  });

  it('is not asked for after a sync that failed', async () => {
    await connect('acct-one');
    one.syncAll.mockRejectedValueOnce(new Error('dropped'));
    expect(await h.handlers.get('imap:sync')!({}, {})).toMatchObject({ success: false });
    expect(wakeBackfillIfBehind).not.toHaveBeenCalled();
  });

  it('is asked for when a background account is first connected, and when it is back', async () => {
    await backgroundSync('acct-two');
    expect(vi.mocked(wakeBackfillIfBehind).mock.calls).toEqual([[h.storage]]);
    vi.mocked(wakeBackfillIfBehind).mockClear();
    two.emit('recovered');
    expect(vi.mocked(wakeBackfillIfBehind).mock.calls).toEqual([[boxTwo]]);
    // The sync that asked goes on when the download cannot be woken.
    vi.mocked(wakeBackfillIfBehind).mockImplementationOnce(() => { throw new Error('x'); });
    expect(() => two.emit('recovered')).not.toThrow();
  });
});

// Breaks: mail in the Outbox waits up to 15 minutes after the server is back, beside a
// footer that says "Live", for the account on screen and for every other one.
describe('mail that waits in the Outbox', () => {
  it('goes out when that account is connected again, on screen or not', async () => {
    await connect('acct-one');
    await backgroundSync('acct-two');
    vi.mocked(wakeOutboxOf).mockClear();
    two.emit('recovered');
    expect(vi.mocked(wakeOutboxOf).mock.calls).toEqual([['acct-two']]);
    one.emit('recovered');
    expect(vi.mocked(wakeOutboxOf).mock.calls).toEqual([['acct-two'], ['acct-one']]);
    expect(h.sent.map(([channel]) => channel)).toContain('imap:reconnected');
  });

  // Breaks: the server was away for longer than the account's own tries go on, the
  // two-minute check is what gets in, and the mail stays for up to 15 minutes more.
  it('goes out when the regular check connects a background account, before its catch-up', async () => {
    two.connect.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    two.keepReconnecting.mockReturnValue(false);
    await backgroundSync('acct-two');
    expect(wakeOutboxOf).not.toHaveBeenCalled(); // still away: its own waits go on

    let wokenBefore = 0;
    two.syncAll.mockImplementationOnce(async () => { wokenBefore = vi.mocked(wakeOutboxOf).mock.calls.length; });
    await backgroundSync('acct-two');
    expect(wokenBefore).toBe(1);
    expect(vi.mocked(wakeOutboxOf).mock.calls).toEqual([['acct-two']]);

    // Live, and live without a push: nothing was away, so nothing is tried early.
    two.idle = true;
    await backgroundSync('acct-two');
    two.idle = false;
    await backgroundSync('acct-two');
    expect(wakeOutboxOf).toHaveBeenCalledTimes(1);
  });
});

describe('several connects of one engine', () => {
  // Breaks: listeners stack on every reconnect, one drop becomes many, and each
  // counts as instability, which backs bulk downloads off for no reason.
  it('bridge it once', async () => {
    await connect('acct-one');
    await connect('acct-one');
    h.current = 'acct-two';
    await backgroundSync('acct-one');
    h.current = 'acct-one';
    h.sent.length = 0;
    h.unstable.length = 0;
    one.emit('drop');
    expect(h.sent).toEqual([['imap:disconnected']]);
    expect(h.unstable).toHaveLength(1);
  });

  // Breaks: a security refusal of the account on screen loses its sentence or its code.
  it('tell a security refusal of the account on screen with its fixed sentence', async () => {
    await connect('acct-one');
    h.sent.length = 0;
    one.emit('security', Object.assign(new Error('a server name'), { code: 'STARTTLS_UNAVAILABLE' }));
    expect(h.sent).toEqual([['imap:security-error', FAILURE_MESSAGES.STARTTLS_UNAVAILABLE, 'STARTTLS_UNAVAILABLE']]);
  });
});

// A refused sign-in is not sent again and again (sign-in-hold.ts). The account ids
// here are fresh per test: the hold lives as long as main does.
describe('a sign-in the server refused', () => {
  const HELD = { success: false, error: FAILURE_MESSAGES.AUTH_REFUSED, code: FAILURE_CODES.AUTH_REFUSED, retryable: false };
  let account: string;
  let engine: FakeEngine;
  let nth = 0;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    account = `acct-held-${nth += 1}`;
    engine = new FakeEngine();
    h.registered.push(account);
    h.engines.set(account, engine);
    engine.connect.mockImplementation(async (config) => {
      if (config.password === 'right') { engine.live = true; return; }
      engine.emit('auth', refusal());
      throw refusal();
    });
  });

  // Breaks: the app sends the old password every two minutes, up to 720 times a
  // day, and the server locks the mailbox.
  it('is not tried again by the two-minute check until the wait is over', async () => {
    expect(await backgroundSync(account, 'old')).toMatchObject({ success: false, code: FAILURE_CODES.AUTH_REFUSED });
    for (let minute = 2; minute < 15; minute += 2) {
      vi.setSystemTime(Date.UTC(2026, 0, 1, 0, minute));
      expect(await backgroundSync(account, 'old')).toEqual(HELD);
    }
    expect(engine.connect).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 15));
    await backgroundSync(account, 'old'); // one try, then an hour
    vi.setSystemTime(Date.UTC(2026, 0, 1, 1, 14));
    expect(await backgroundSync(account, 'old')).toEqual(HELD);
    expect(engine.connect).toHaveBeenCalledTimes(2);
  });

  // Breaks: the user saves the right password and the account stays stopped.
  it('connects at once with a changed password', async () => {
    await backgroundSync(account, 'old');
    expect(await backgroundSync(account, 'right')).toMatchObject({ success: true });
    engine.live = false;
    // ...and the wait is forgotten with the success.
    engine.connect.mockResolvedValue(undefined);
    expect(await backgroundSync(account, 'old')).toMatchObject({ success: true });
  });

  // Breaks: opening the account, a wake or a timer sends the refused password
  // again; or the user's own Reconnect does nothing.
  it('holds what the app starts by itself, never what the user starts', async () => {
    await backgroundSync(account, 'old');
    h.current = account;
    expect(await connect(account, { automatic: true }, 'old')).toEqual(HELD);
    expect(engine.connect).toHaveBeenCalledTimes(1);
    expect(await connect(account, undefined, 'old')).toMatchObject({ success: false, code: FAILURE_CODES.AUTH_REFUSED });
    expect(engine.connect).toHaveBeenCalledTimes(2);
  });

  // Breaks: focusing the window re-sends the refused password every 15 minutes
  // (the engine's own flat cooldown), which keeps a lockout alive.
  it('holds the focus and wake check too', async () => {
    h.current = account;
    await connect(account, undefined, 'old');
    const reset = h.handlers.get('imap:resetAndReconnect')!;
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 14)); // and the engine's own cooldown says it is over
    expect(await reset({})).toEqual({ success: true, data: { connected: false } });
    expect(engine.resetReconnectAttempts).not.toHaveBeenCalled();
  });

  // Breaks: a dropped connection that comes back keeps the account waiting.
  it('is forgotten when the account comes back on its own', async () => {
    await backgroundSync(account, 'old');
    engine.emit('recovered');
    engine.connect.mockResolvedValue(undefined);
    expect(await backgroundSync(account, 'old')).toMatchObject({ success: true });
  });

  // Breaks: the server was wrong once, the user's Reconnect gets in, and the next
  // drop still waits for hours because of the old refusal.
  it('is forgotten when the user gets in with the same password', async () => {
    h.current = account;
    await connect(account, undefined, 'old');
    engine.connect.mockResolvedValue(undefined);
    expect(await connect(account, undefined, 'old')).toMatchObject({ success: true });
    expect(await connect(account, { automatic: true }, 'old')).toMatchObject({ success: true });
  });

  // Breaks: a server that is down, or a network blip, is taken for a wrong
  // password and mail stops for a quarter of an hour.
  it('is only what the server refused: a failed connection is tried on the next cycle', async () => {
    engine.connect.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    await backgroundSync(account, 'old');
    await backgroundSync(account, 'old');
    expect(engine.connect).toHaveBeenCalledTimes(2);
  });
});

// A connect that hangs parks the account for two minutes, then four, then eight.
// Right for a server that throttles, wrong for a laptop that has just woken up.
describe('the pause after a connect that timed out', () => {
  const timedOut = () => Object.assign(new Error('IMAP connect timed out'), { isTimeout: true });
  const reset = (options?: unknown) => h.handlers.get('imap:resetAndReconnect')!({}, options);
  let account: string;
  let engine: FakeEngine;
  let nth = 0;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2027, 0, 1, nth += 1));
    account = `acct-slow-${nth}`;
    engine = new FakeEngine();
    h.registered.push(account);
    h.engines.set(account, engine);
    h.current = account;
    engine.connect.mockRejectedValueOnce(timedOut());
    await connect(account, { automatic: true });
    engine.connect.mockClear();
  });

  // Not vacuous: this is the pause the next ones lift.
  it('holds what the app starts by itself', async () => {
    expect(await connect(account, { automatic: true })).toMatchObject({ success: false });
    expect(await reset({})).toEqual({ success: true, data: { connected: false } });
    expect(engine.connect).not.toHaveBeenCalled();
    expect(engine.verifyConnection).not.toHaveBeenCalled();
  });

  // THE wake fault, main's half. Breaks: the first connect after a sleep hangs, and
  // the tries at 5, 15 and 60 seconds are all turned away here.
  it('ends with a wake or a network change', async () => {
    await reset({ networkChanged: true });
    expect(await connect(account, { automatic: true })).toMatchObject({ success: true });
  });

  // Breaks: the user presses refresh or Reconnect, and nothing is sent to the server.
  it('does not hold the user', async () => {
    expect(await connect(account)).toMatchObject({ success: true });
    engine.live = false;
    engine.connect.mockRejectedValueOnce(timedOut());
    await connect(account, { automatic: true });
    await reset({ manual: true });
    expect(engine.verifyConnection).toHaveBeenCalled();
  });

  // The server said "too many connections". Breaks: every wake and every click
  // opens one more, and the mailbox stays locked out for longer.
  it('is not the pause the server itself asked for, which holds everybody', async () => {
    engine.connect.mockRejectedValueOnce(new Error('Command failed: NO Too many simultaneous connections. (Failure)'));
    await connect(account);
    engine.connect.mockClear();
    await reset({ networkChanged: true });
    await reset({ manual: true });
    expect(await connect(account)).toMatchObject({ success: false });
    expect(engine.connect).not.toHaveBeenCalled();
    expect(engine.verifyConnection).not.toHaveBeenCalled();
  });
});

// "Too many connections" makes the engine rest for five minutes, longer than the
// shared back-off's first pause. The window's regular check asks both handlers,
// one after the other, every two minutes.
describe('the engine\'s rest after "too many connections"', () => {
  let nth = 0;
  let account: string;
  let engine: FakeEngine;
  const regularCheck = async () => {
    const answer = await h.handlers.get('imap:resetAndReconnect')!({}, {});
    return answer.data.connected ? answer : connect(account, { automatic: true });
  };
  beforeEach(() => {
    account = `acct-full-${nth += 1}`;
    engine = new FakeEngine();
    engine.isInQuotaCooldown.mockReturnValue(true);
    h.registered.push(account);
    h.engines.set(account, engine);
    h.current = account;
  });

  // Breaks: the app dials again after one or two minutes, and once more before the
  // rest is over, and the server never gets to free the account's connections.
  it('is kept by the regular check, which then connects once it is over', async () => {
    expect(await regularCheck()).toMatchObject({ success: false, retryable: true });
    expect(engine.connect).not.toHaveBeenCalled();
    expect(engine.forceReconnect).not.toHaveBeenCalled();
    engine.isInQuotaCooldown.mockReturnValue(false);
    expect(await regularCheck()).toMatchObject({ success: true });
    expect(engine.connect).toHaveBeenCalledOnce();
  });

  // Breaks: the user closed the other mail program, presses Reconnect, and nothing is sent.
  it('does not hold the user', async () => {
    expect(await connect(account)).toMatchObject({ success: true });
    expect(engine.connect).toHaveBeenCalledOnce();
  });
});

// ConnectionManager.connect() returns without dialling while another connect is
// in flight. imap:connect answered "success" from that. What breaks: the window
// says "Connected" for an account that has no connection, for up to two minutes.
describe('a connect that meets one already in flight', () => {
  let nth = 0;
  let account: string;
  let engine: FakeEngine;
  let land: (outcome: 'connected' | 'failed' | 'refused' | 'still dialling') => void;
  beforeEach(() => {
    account = `acct-busy-${nth += 1}`;
    engine = new FakeEngine();
    engine.dialling = true;
    engine.connect.mockImplementation(async () => { if (!engine.dialling) engine.live = true; });
    engine.waitUntilConnected.mockImplementation(() => new Promise((resolve) => {
      land = (outcome) => {
        engine.dialling = outcome === 'still dialling';
        engine.live = outcome === 'connected';
        resolve(engine.live);
        if (outcome === 'refused') engine.emit('auth', refusal());
      };
    }));
    h.registered.push(account);
    h.engines.set(account, engine);
    h.current = account;
  });
  /** Ask, and let the one in flight end `outcome`. */
  const ask = async (outcome: Parameters<typeof land>[0], options?: { automatic?: boolean }, password?: string) => {
    const answer = connect(account, options, password);
    await vi.waitFor(() => { expect(engine.waitUntilConnected).toHaveBeenCalled(); });
    land(outcome);
    return answer;
  };

  it('waits for it, and the app takes the connection it brought', async () => {
    expect(await ask('connected', { automatic: true })).toMatchObject({ success: true });
    // Not a second dial, and the new connection is not torn down for a fresh one.
    expect(engine.connect).not.toHaveBeenCalled();
    expect(engine.forceReconnect).not.toHaveBeenCalled();
    expect(engine.initializePool).toHaveBeenCalledOnce();
  });

  it('says so when it failed, and leaves the next try to the next check', async () => {
    expect(await ask('failed', { automatic: true })).toEqual({ success: false, error: 'Could not connect to the incoming mail server.', retryable: true });
    expect(engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: the refused password goes out a second time in the same second.
  it('says the password was rejected when that is how it ended', async () => {
    await connectOnce(engine, account, 'old');
    engine.dialling = true;
    expect(await ask('refused', { automatic: true }, 'old')).toMatchObject({ success: false, code: FAILURE_CODES.AUTH_REFUSED });
    expect(engine.connect).toHaveBeenCalledOnce();
  });

  it('dials for the user when it failed', async () => {
    expect(await ask('failed')).toMatchObject({ success: true });
    expect(engine.connect).toHaveBeenCalledOnce();
  });

  // Breaks: settings the user just saved are never used, because the attempt with
  // the old ones happened to get in.
  it('still uses the settings the user connects with when it got in', async () => {
    expect(await ask('connected', undefined, 'new')).toMatchObject({ success: true });
    expect(engine.forceReconnect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ password: 'new' }));
  });

  it('never says "connected" while it is still dialling', async () => {
    expect(await ask('still dialling')).toMatchObject({ success: false, error: 'Could not connect to the incoming mail server.' });
    expect(engine.initializePool).not.toHaveBeenCalled();
  });
});

describe('a first connection that fails', () => {
  // Breaks: the account that was opened while the server was away works with one
  // connection until the next start, whichever way it gets in later.
  it('has told the engine which other connections the account is to have', async () => {
    const account = 'acct-pool';
    const engine = new FakeEngine();
    h.registered.push(account);
    h.engines.set(account, engine);
    h.current = account;
    engine.connect.mockImplementationOnce(async () => {
      expect(engine.planPool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxConnections: 4, connectGate: expect.any(Function), onConnectError: expect.any(Function) }));
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    });
    expect(await connect(account)).toMatchObject({ success: false });
    expect(engine.connect).toHaveBeenCalledOnce();
    expect(engine.initializePool).not.toHaveBeenCalled();
  });
});

describe('a connection the app finds already there', () => {
  // Breaks: main's own retry got in a moment before the window's, and the window
  // tears the new connection down to open another.
  it('is taken as it is, unless the user asked for a new one', async () => {
    one.live = true;
    expect(await connect('acct-one', { automatic: true })).toMatchObject({ success: true });
    expect(one.forceReconnect).not.toHaveBeenCalled();
    expect(await connect('acct-one')).toMatchObject({ success: true });
    expect(one.forceReconnect).toHaveBeenCalledOnce();
  });
});

// Settings → Accounts: the user changes the port, the security or the password.
describe('settings the user changes', () => {
  const configWith = (id: string, change: Record<string, unknown>) => ({ ...configOf(id), ...change });
  const connectWith = (id: string, change: Record<string, unknown>, options?: { automatic?: boolean }) => (
    h.handlers.get('imap:connect')!({}, configWith(id, change), id, options));
  const unreachable = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

  // THE fault (SET-D03, S7-05). Breaks: one wrong port closes the connection that
  // works, every later reconnect uses the wrong one, and the account receives no
  // mail until the app is restarted.
  it('that do not work leave the connection, its settings and its waits alone', async () => {
    h.ports.set('acct-one', 993);
    one.live = true;
    h.probe.mockRejectedValueOnce(unreachable());
    expect(await connectWith('acct-one', { port: 10199 })).toEqual({
      success: false, error: FAILURE_MESSAGES.CONNECTION_REFUSED, code: FAILURE_CODES.CONNECTION_REFUSED, retryable: false, settingsKept: true,
    });
    expect(h.probe).toHaveBeenCalledWith(expect.objectContaining({ port: 10199 }));
    expect(one.disconnect).not.toHaveBeenCalled();
    expect(one.forceReconnect).not.toHaveBeenCalled();
    expect(one.connect).not.toHaveBeenCalled();
    expect(one.keepReconnecting).not.toHaveBeenCalled(); // it is connected
    expect(h.sent).toEqual([]);
  });

  // Breaks: a mistyped new password is taken for the server having refused the
  // account: the reconnect prompt comes up over a mailbox that works.
  it('are tried first against the ones that last worked, a password too', async () => {
    one.live = true;
    one.worked = configWith('acct-one', { password: 'right' });
    h.probe.mockRejectedValueOnce(refusal());
    expect(await connectWith('acct-one', { password: 'mistyped' })).toMatchObject({ code: FAILURE_CODES.AUTH_REFUSED, settingsKept: true });
    expect(h.sent).toEqual([]);
    // The account's own next check is not held back by that refusal.
    one.live = false;
    expect(await connectWith('acct-one', { password: 'right' }, { automatic: true })).toMatchObject({ success: true });
  });

  // Not connected at that moment (an outage): the settings it has go on being tried.
  it('that do not work while it is down let it go on with the ones it has', async () => {
    one.worked = configWith('acct-one', {});
    h.probe.mockRejectedValueOnce(unreachable());
    expect(await connectWith('acct-one', { port: 10199 })).toMatchObject({ settingsKept: true });
    expect(one.keepReconnecting).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fresh: true }));
  });

  // Breaks: a change that is right is never used.
  it('that work are used', async () => {
    h.ports.set('acct-one', 993);
    one.live = true;
    expect(await connectWith('acct-one', { port: 1993 })).toMatchObject({ success: true });
    expect(one.forceReconnect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ port: 1993 }));
  });

  // Breaks: every Reconnect, start and account switch signs in twice.
  it('are the only ones tried first', async () => {
    h.ports.set('acct-one', 993);
    await connectWith('acct-one', {}); // as saved (nothing in the vault to compare with)
    one.live = false;
    await connectWith('acct-one', { port: 1993 }, { automatic: true }); // the app by itself
    one.worked = configWith('acct-one', { port: 1993 });
    await connectWith('acct-one', { port: 1993 });
    h.registered.push('acct-new'); // no port on record: nothing to compare with
    h.engines.set('acct-new', new FakeEngine());
    h.current = 'acct-new';
    await connect('acct-new');
    h.registered.pop();
    expect(h.probe).not.toHaveBeenCalled();
  });
});

// A connect stops the engine's own reconnect tries and dials once. When that one
// fails, nothing tried again before the window's next check, up to two minutes
// later, although the server was back within seconds.
describe('a connect that failed goes on by itself', () => {
  const down = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const reset = (options?: unknown) => h.handlers.get('imap:resetAndReconnect')!({}, options);
  let nth = 0;
  let account: string;
  let engine: FakeEngine;
  beforeEach(() => {
    account = `acct-outage-${nth += 1}`;
    engine = new FakeEngine();
    h.registered.push(account);
    h.engines.set(account, engine);
    h.current = account;
  });

  // Breaks: an account opened (or the app started) during an outage stays
  // "Disconnected" for minutes after the server is back; or it comes back
  // without its connection pool, and mail bodies download one at a time.
  it('for the account on screen, and is set up in full once it is in', async () => {
    engine.connect.mockRejectedValueOnce(down());
    expect(await connect(account, { automatic: true })).toMatchObject({ success: false, code: FAILURE_CODES.CONNECTION_REFUSED });
    expect(engine.keepReconnecting).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fresh: true }));
    // Told before it dialled which pool the account is to have: the engine opens it
    // itself when it gets in. A second one from here would close and replace that one.
    expect(engine.planPool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxConnections: 4 }));
    expect(engine.planPool.mock.invocationCallOrder[0]).toBeLessThan(engine.connect.mock.invocationCallOrder[0]!);
    expect(engine.processPendingOps).not.toHaveBeenCalled();

    engine.live = true;
    engine.emit('recovered');
    await vi.waitFor(() => { expect(engine.processPendingOps).toHaveBeenCalledOnce(); });
    // Once: the next drop and recovery is an ordinary one.
    engine.emit('recovered');
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(engine.processPendingOps).toHaveBeenCalledOnce();
    expect(engine.initializePool).not.toHaveBeenCalled();
  });

  // Breaks: the late recovery of an account the user has left sets up the pool
  // of a background account; or a later connect is set up twice.
  it('does not set it up when it is no longer on screen, or another connect took over', async () => {
    engine.connect.mockRejectedValueOnce(down());
    await connect(account);
    h.current = 'acct-one';
    engine.emit('recovered');
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(engine.processPendingOps).not.toHaveBeenCalled();

    h.current = account;
    engine.connect.mockRejectedValueOnce(down());
    await connect(account);
    expect(await connect(account)).toMatchObject({ success: true });
    engine.emit('recovered');
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(engine.processPendingOps).toHaveBeenCalledOnce();
    expect(engine.initializePool).toHaveBeenCalledOnce();
  });

  // Breaks: an account in the background that failed one check gets no new mail
  // before the next cycle, and its own tries are torn down with its sockets.
  it('for a background account, which then catches up and listens', async () => {
    h.current = 'acct-one';
    engine.connect.mockRejectedValueOnce(down());
    expect(await backgroundSync(account)).toMatchObject({ success: false });
    expect(engine.keepReconnecting).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fresh: false }));
    expect(engine.disconnect).not.toHaveBeenCalled();

    engine.live = true;
    engine.emit('recovered');
    await vi.waitFor(() => { expect(engine.startRealTime).toHaveBeenCalledOnce(); });
    expect(engine.syncAll).toHaveBeenCalledOnce();
  });

  // Breaks: the two-minute cycle puts one dial in the place of a try that is
  // seconds away, and the account waits for the next cycle after all.
  it('and is left at it by the regular checks', async () => {
    engine.retrying = true;
    expect(await reset({})).toEqual({ success: true, data: { connected: false, reconnecting: true } });
    h.current = 'acct-one';
    expect(await backgroundSync(account)).toEqual({ success: true, data: { skipped: true, reconnecting: true } });
    expect(engine.verifyConnection).not.toHaveBeenCalled();
    expect(engine.connect).not.toHaveBeenCalled();
  });

  // Breaks: Cmd/Ctrl+R during an outage ends the tries that were running.
  it('after a refresh or a wake that found it down', async () => {
    engine.retrying = true;
    for (const [options, fresh] of [[{ manual: true }, true], [{ networkChanged: true }, true]] as const) {
      engine.forceReconnect.mockRejectedValueOnce(down());
      expect(await reset(options)).toMatchObject({ success: false });
      expect(engine.keepReconnecting).toHaveBeenLastCalledWith(expect.objectContaining({ fresh }));
    }
    engine.retrying = false;
    engine.forceReconnect.mockRejectedValueOnce(down());
    await reset({});
    expect(engine.keepReconnecting).toHaveBeenLastCalledWith(expect.objectContaining({ fresh: false }));
  });

  // The server froze: a sync ran into its limit, and so may the reconnect.
  it('after a sync that hung', async () => {
    engine.live = true;
    engine.syncAll.mockRejectedValueOnce(Object.assign(new Error('Sync timed out'), { name: 'TimeoutError', isTimeout: true }));
    engine.forceReconnect.mockRejectedValueOnce(down());
    const answer = await h.handlers.get('imap:sync')!({}, {});
    expect(answer).toMatchObject({ success: false, timedOut: true });
    await vi.waitFor(() => { expect(engine.keepReconnecting).toHaveBeenCalledOnce(); });
    expect(engine.stopSync).toHaveBeenCalledOnce();
  });

  // Breaks: "3/5 folders" of the account the user has left stands under the next one.
  it('(and a running sync reports only while its account is on screen)', async () => {
    engine.syncAll.mockImplementationOnce(async (options?: any) => {
      options.onProgress({ foldersCompleted: 1, lastError: 'server text' });
      h.current = 'acct-one';
      options.onProgress({ foldersCompleted: 2 });
    });
    await h.handlers.get('imap:sync')!({}, {});
    expect(h.sent).toEqual([['sync:progress', { foldersCompleted: 1 }]]);
  });

  // Breaks: the engine ignores the pause the server (or a timeout) earned, and
  // dials straight into it.
  it('with the account\'s shared back-off', async () => {
    engine.connect.mockRejectedValueOnce(Object.assign(new Error('timed out'), { isTimeout: true }));
    await connect(account, { automatic: true });
    const [{ connectGate, onConnectError }] = engine.keepReconnecting.mock.calls[0] as [{ connectGate: () => number; onConnectError: (e: unknown) => void }];
    const parked = connectGate();
    expect(parked).toBeGreaterThan(0);
    engine.emit('recovered');
    expect(connectGate()).toBe(0);
    onConnectError(new Error('NO Too many simultaneous connections'));
    expect(connectGate()).toBeGreaterThan(0);
  });

  // Breaks: a refused password is sent on a timer (a locked mailbox); a full
  // server is never left in peace; an account whose adding was undone, or that
  // was removed, connects again; the app dials while the computer sleeps.
  it('but not after a refusal, a connection limit, a removal or a sleep', async () => {
    const failures = [refusal(), Object.assign(new Error('x'), { code: 'STARTTLS_UNAVAILABLE' }), new Error('NO Too many simultaneous connections')];
    for (const failure of failures) {
      engine.connect.mockRejectedValueOnce(failure);
      await connect(account);
    }
    h.registryUnreadable = true;
    engine.connect.mockRejectedValueOnce(down());
    // Parked for the limit above; the user's own connect waits too.
    engine.emit('recovered');
    await connect(account);
    h.registryUnreadable = false;
    h.suspended = true;
    engine.connect.mockRejectedValueOnce(down());
    await connect(account);
    h.suspended = false;
    h.registered.splice(h.registered.indexOf(account), 1);
    engine.connect.mockRejectedValueOnce(down());
    await connect(account);
    expect(engine.keepReconnecting).not.toHaveBeenCalled();
  });

  // Breaks: a background check whose engine will not go on leaks its socket
  // against the server's connection limit.
  it('and a background account that does not go on gives its sockets back', async () => {
    h.current = 'acct-one';
    engine.keepReconnecting.mockReturnValue(false);
    engine.connect.mockRejectedValueOnce(down());
    await backgroundSync(account);
    expect(engine.disconnect).toHaveBeenCalledOnce();
  });
});
