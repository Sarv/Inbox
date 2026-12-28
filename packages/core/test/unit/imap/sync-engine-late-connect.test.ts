import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, type FakeConnectOutcome } from '../../../src/test-support/fake-imap-server';

const connectScript: FakeConnectOutcome[] = [];

vi.mock('../../../src/imap/imapflow-client', () => ({
  ImapFlowClient: class {
    constructor() {
      const client = new FakeImapServer({ events: true });
      const connect = client.connect.bind(client);
      client.connect = async (config?: any) => {
        const outcome = connectScript.shift();
        if (outcome) client.scriptConnect(outcome);
        return connect(config);
      };
      return client as unknown as never;
    }
  },
}));

const CONFIG = { host: 'imap.test.local', port: 993, username: 'me@test.local', password: 'pw' } as never;

beforeEach(() => {
  connectScript.length = 0;
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (const level of ['debug', 'log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The app starts (or wakes) while the server is down, and the engine gets in a
// few seconds later by itself.
describe('SyncEngine — a connection the ladder brings up after a failed connect', () => {
  function engineWith() {
    const engine = new SyncEngine(new FakeEmailStorage().asStorage());
    const loads = vi.spyOn((engine as any).operationQueue, 'loadFromStorage').mockResolvedValue(true);
    return { engine, loads, stopped: () => (engine as any).bodyFetchStopped as boolean };
  }

  // Breaks: actions left from the last run are never sent, and after a sleep no
  // message body downloads on demand, until the next restart.
  it('finishes what connect() would have done, once', async () => {
    const { engine, loads, stopped } = engineWith();
    await engine.connect(CONFIG);
    await engine.disconnect(); // sleep: body downloads stop
    expect(stopped()).toBe(true);
    loads.mockClear();

    connectScript.push(new Error('connect ECONNREFUSED 1.2.3.4:993'));
    await expect(engine.connect(CONFIG)).rejects.toThrow();
    expect(loads).not.toHaveBeenCalled();
    expect(engine.keepReconnecting({ fresh: true })).toBe(true);
    expect(engine.isReconnecting()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(engine.isConnected()).toBe(true);
    expect(loads).toHaveBeenCalledTimes(1);
    expect(stopped()).toBe(false);

    // A later drop and recovery is an ordinary one: nothing to finish.
    (engine.getClient() as unknown as FakeImapServer).emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(engine.isConnected()).toBe(true);
    expect(loads).toHaveBeenCalledTimes(1);
  });

  // The server stopped answering: the app itself closed that connection, which
  // reports no drop, and a pause of two minutes comes before the next try.
  // Breaks: the status bar says "Live" for all of it.
  it('is announced while it waits for the account\'s back-off, and at each try', async () => {
    const { engine } = engineWith();
    await engine.connect(CONFIG);
    const told = vi.fn();
    engine.onReconnecting(told);
    connectScript.push(new Error('IMAP connect timed out'));
    await expect(engine.forceReconnect()).rejects.toThrow();
    expect(told).not.toHaveBeenCalled();

    let parkedMs = 120_000;
    engine.keepReconnecting({ fresh: true, connectGate: () => parkedMs });
    await vi.advanceTimersByTimeAsync(0);
    expect(told).toHaveBeenCalledTimes(1);
    parkedMs = 0;
    await vi.advanceTimersByTimeAsync(120_500);
    expect(told).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(engine.isConnected()).toBe(true);
  });

  // The server freezes: the connection stays open and nothing answers any more, so
  // no socket ever reports a drop (x-writing-4). Breaks: nobody notices, and the
  // status bar says "Live" while no mail arrives; or it is told only once, and the
  // tries that follow, each as unanswered, look like nothing is done.
  it('notices a server that stopped answering, and announces every try after it', async () => {
    const { engine } = engineWith();
    const told: string[] = [];
    engine.onDisconnect(() => told.push('dropped'));
    engine.onReconnecting(() => told.push('trying'));
    engine.onReconnect(() => told.push('back'));
    await engine.connect(CONFIG);
    const server = engine.getClient() as unknown as FakeImapServer;
    server.setNoop('alive');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(server.callCount('noop')).toBe(1);

    server.setNoop('hang');
    server.setDisconnectBehavior('hang');
    connectScript.push(new Error('IMAP connect timed out')); // how the client ends a dial nobody answers
    // One or two unanswered questions can be a busy server; the third is not.
    await vi.advanceTimersByTimeAsync(2 * 180_000 + 30_000);
    expect(engine.isConnected()).toBe(true);
    expect(told).toEqual([]);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(engine.isConnected()).toBe(false);
    expect(told).toEqual(['dropped', 'trying']);

    // The next dial is not answered either; the one after it is.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told).toEqual(['dropped', 'trying', 'trying', 'back']);
    expect(engine.isConnected()).toBe(true);
    await engine.disconnect();
  });

  // Breaks: an account that never got in ignores its shared back-off, and keeps
  // dialling a server that has asked for a pause.
  it('hands the account\'s back-off to the ladder', async () => {
    const { engine } = engineWith();
    connectScript.push(new Error('connect ECONNREFUSED 1.2.3.4:993'));
    await expect(engine.connect(CONFIG)).rejects.toThrow();

    let parkedMs = 10_000;
    const onConnectError = vi.fn();
    engine.keepReconnecting({ fresh: true, connectGate: () => parkedMs, onConnectError });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.isConnected()).toBe(false);
    parkedMs = 0;
    connectScript.push(new Error('connect ECONNREFUSED 1.2.3.4:993'));
    await vi.advanceTimersByTimeAsync(5_500 + 2_000);
    expect(onConnectError).toHaveBeenCalledTimes(1);
    await engine.disconnect();
  });
});
