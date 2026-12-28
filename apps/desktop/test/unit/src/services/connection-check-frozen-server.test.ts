import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncEngine } from '../../../../../../packages/core/src/imap/sync-engine';
import { FakeEmailStorage } from '../../../../../../packages/core/src/test-support/fake-email-storage';
import { FakeImapServer, type FakeConnectOutcome } from '../../../../../../packages/core/src/test-support/fake-imap-server';
import { account, loadConnectionSlice, teardownStoreEnv } from '../store/slices/connection-slice-harness';

/**
 * A mail server that freezes (x-writing-4): the connection stays open, nothing is
 * answered, and no socket says so. The real engine of the main process on one
 * side, the real connection check and store of the window on the other; only the
 * messages between them are passed on here by hand (connection-events-bridge and
 * connection-check-wiring test those). What breaks if this fails: the status bar
 * goes on saying "Live" while no mail arrives.
 */

const connectScript: FakeConnectOutcome[] = [];
vi.mock('../../../../../../packages/core/src/imap/imapflow-client', () => ({
  ImapFlowClient: class {
    constructor() {
      const client = new FakeImapServer({ events: true, noop: 'alive' });
      const outcome = connectScript.shift();
      if (outcome) client.scriptConnect(outcome);
      return client as unknown as never;
    }
  },
}));

const SERVER = { host: 'imap.test.local', port: 993, username: 'me@test.local', security: 'ssl' };
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let stop: () => void = () => {};

// Compiling the store takes seconds on a busy machine: not on the test's time.
beforeAll(async () => {
  await import('../../../../src/store/slices/connection-slice');
  await import('../../../../src/services/connection-check');
}, 60_000);
beforeEach(() => {
  connectScript.length = 0;
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
});
afterEach(() => { stop(); stop = () => {}; vi.useRealTimers(); teardownStoreEnv(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a mail server that stops answering', () => {
  it('is shown as "Reconnecting…", and as "Live" once it answers again', async () => {
    const engine = new SyncEngine(new FakeEmailStorage().asStorage());
    await engine.connect({ ...SERVER, password: 'pw' } as never);
    const api = {
      imap: {
        isConnected: async () => ({ success: true, data: engine.isConnected() }),
        resetAndReconnect: async () => ({ success: true, data: { connected: engine.isConnected(), reconnecting: engine.isReconnecting() } }),
        removeSyncProgressListener: vi.fn(), onSyncProgress: vi.fn(),
      },
      accounts: { setActive: async () => ({ success: true }) },
    };
    const { state } = await loadConnectionSlice({
      accounts: [account('acct-a', { imapConfig: SERVER })], activeAccountId: 'acct-a', imapConfig: SERVER,
      connected: true, connectionStatus: 'connected', idleActive: true, syncing: false, syncFailStreak: 0, backgroundSecurityRefusals: {},
      ensureConnectionAndSync: vi.fn(async () => {}), loadFolders: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}), loadQuota: vi.fn(), startIdle: vi.fn(async () => {}),
    }, api);
    (globalThis as any).window = Object.assign(new EventTarget(), { electronAPI: api });
    const { createConnectionCheck } = await import('../../../../src/services/connection-check');
    const check = createConnectionCheck({
      store: { getState: () => state, setState: (patch: object) => { Object.assign(state, patch); } },
      api: () => api as any,
    });
    stop = check.start();
    engine.onDisconnect(() => check.dropped(false));
    engine.onReconnecting(() => check.dropped(true));
    engine.onReconnect(() => check.recovered());

    const server = engine.getClient() as unknown as FakeImapServer;
    server.setNoop('hang');
    server.setDisconnectBehavior('hang');
    connectScript.push(...Array.from({ length: 4 }, () => new Error('IMAP connect timed out')));
    // Main finds out by itself: three questions, three minutes apart, unanswered.
    for (let seconds = 0; seconds < 600 && engine.isConnected(); seconds++) await tick(1_000);
    expect(engine.isConnected()).toBe(false);
    expect(state.connectionStatus).toBe('connected'); // for eight seconds: it may be a blip
    await tick(8_000);
    expect(engine.isConnected()).toBe(false);
    expect(state.connectionStatus).toBe('reconnecting');

    for (let seconds = 0; seconds < 600 && !engine.isConnected(); seconds++) await tick(1_000);
    expect(engine.isConnected()).toBe(true);
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
    // What came while nothing was answered is fetched.
    expect(state.ensureConnectionAndSync).toHaveBeenCalled();
    await engine.disconnect();
  });
});
