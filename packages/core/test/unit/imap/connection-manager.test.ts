import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ConnectionManager, type ConnectionManagerConfig } from '../../../src/imap/connection-manager';
import {
  FakeImapServer,
  type FakeConnectOutcome,
  type FakeImapServerOptions,
} from '../../../src/test-support/fake-imap-server';
import { captureLogs } from '../../../src/test-support/log-capture';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

// The ConnectionManager owns the reconnect ladder, so its bugs are always the
// same shape: MORE connections than intended (parallel ladders, stacked
// listeners, zombie sockets reused) or a ladder that never stops (auth/quota
// retried forever). Every test below pins one of those rules, the state machine,
// or one of the wake-from-sleep races where _imapConfig is momentarily null.

// ImapFlowClient is constructed INSIDE the manager (constructor, reconnect
// ladder and forceReconnect each build one), so tests substitute the class:
// every `new ImapFlowClient()` yields a FakeImapServer, recorded in `clients`,
// consuming the next entry of `connectScript` for its connect() outcome.
const clients: FakeImapServer[] = [];
const connectScript: FakeConnectOutcome[] = [];
let clientOptions: FakeImapServerOptions = {};
/** Every config a client was asked to connect with, in order. */
const connectedWith: unknown[] = [];
/** Run at the start of the next dial(s), while it is in flight. */
const duringDial: Array<() => void> = [];

vi.mock('../../../src/imap/imapflow-client', () => ({
  ImapFlowClient: class {
    constructor() {
      const client = new FakeImapServer({ events: true, ...clientOptions });
      // Outcomes are consumed per CONNECT ATTEMPT, not per client — the manager
      // reuses its constructor-built client for the very first connect.
      const connect = client.connect.bind(client);
      client.connect = async (config?: any) => {
        connectedWith.push(config);
        duringDial.shift()?.();
        const outcome = connectScript.shift();
        if (outcome) client.scriptConnect(outcome);
        return connect(config);
      };
      clients.push(client);
      return client as unknown as never;
    }
  },
}));

const CONFIG = { host: 'imap.test.local', port: 993, user: 'me@test.local', password: 'pw', tls: true } as any;
const GMAIL_CONFIG = { ...CONFIG, host: 'imap.gmail.com' };

const EVENT_NAMES = [
  'state-change', 'connected', 'disconnected', 'reconnecting', 'reconnected',
  'error', 'max-attempts-reached', 'quota-exceeded', 'auth-error', 'security-error',
] as const;

type Recorded = Array<[string, ...unknown[]]>;

function makeManager(config: Partial<ConnectionManagerConfig> = {}, opts: { withErrorListener?: boolean } = {}) {
  const manager = new ConnectionManager({
    maxReconnectAttempts: 3,
    reconnectDelay: 1000,
    reconnectBackoffMultiplier: 2,
    maxReconnectDelay: 3000,
    healthCheckInterval: 10_000_000, // effectively off unless a test overrides it
    connectionTimeout: 30_000,
    ...config,
  });
  const events: Recorded = [];
  for (const name of EVENT_NAMES) {
    if (name === 'error' && opts.withErrorListener === false) continue;
    manager.on(name as any, (...args: unknown[]) => events.push([name, ...args]));
  }
  return { manager, events };
}

const countOf = (events: Recorded, name: string) => events.filter(([e]) => e === name).length;
const namesOf = (events: Recorded) => events.filter(([e]) => e !== 'state-change').map(([e]) => e);
const argsOf = (events: Recorded, name: string) => events.filter(([e]) => e === name).map(([, ...rest]) => rest);
const lastClient = () => clients[clients.length - 1];

/** Auth / quota / socket errors in the exact shapes the classifiers key off. */
const authError = () => Object.assign(new Error('Invalid credentials (Failure)'), { textCode: 'AUTHENTICATIONFAILED' });
const quotaError = () => new Error('Too many simultaneous connections');
const socketError = () => new Error('connect ECONNREFUSED 1.2.3.4:993');
/** The IMAP client's refusal of a required STARTTLS (code STARTTLS_UNAVAILABLE). */
const starttlsError = () => Object.assign(new Error('The incoming mail server did not agree to encrypt this session (STARTTLS)'), { code: 'STARTTLS_UNAVAILABLE' });

beforeEach(() => {
  clients.length = 0;
  connectScript.length = 0;
  connectedWith.length = 0;
  duringDial.length = 0;
  clientOptions = {};
  vi.useFakeTimers();
  // Jitter is ±25% of the backoff; pin it to exactly 1.0 so delays are assertable.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (const level of ['debug', 'log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ConnectionManager — connect / disconnect', () => {
  it('walks disconnected -> connecting -> connected, emitting each transition once', async () => {
    const { manager, events } = makeManager();

    await manager.connect(CONFIG);

    expect(events.filter(([e]) => e === 'state-change').map(([, state, prev]) => [prev, state])).toEqual([
      ['disconnected', 'connecting'],
      ['connecting', 'connected'],
    ]);
    expect(countOf(events, 'connected')).toBe(1);
    expect(manager.state).toBe('connected');
    expect(manager.isConnected()).toBe(true);
    expect(manager.isReconnecting()).toBe(false);
    expect(manager.provider).toBe('generic');
    expect(manager.imapConfig).toBe(CONFIG);
    expect(clients).toHaveLength(1);
  });

  // Main switches a saved password's relaxation off only once a stricter
  // connection works (vault-credentials narrowSavedTransport). Breaks: a
  // connect() that met an in-flight one — and so never dialled its settings —
  // reads as "these settings work", and a saved choice is dropped untested.
  it('isConnectedWith is true only for the config object that was actually dialled', async () => {
    const { manager } = makeManager();
    const other = { ...CONFIG };
    let late: Promise<void> | undefined;
    duringDial.push(() => { late = manager.connect(other); });
    await manager.connect(CONFIG);
    await late;
    expect(connectedWith).toEqual([CONFIG]);
    expect(manager.isConnectedWith(CONFIG)).toBe(true);
    expect(manager.isConnectedWith(other)).toBe(false);

    await manager.forceReconnect(30_000, other);
    expect(manager.isConnectedWith(other)).toBe(true);
    expect(manager.isConnectedWith(CONFIG)).toBe(false);

    await manager.disconnect();
    expect(manager.isConnectedWith(other)).toBe(false);
  });

  it('detects the provider from the host', async () => {
    const { manager } = makeManager();
    await manager.connect(GMAIL_CONFIG);
    expect(manager.provider).toBe('gmail');
  });

  it('is a no-op when already connected (no second socket)', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);

    await manager.connect(CONFIG);

    expect(clients).toHaveLength(1);
    expect(countOf(events, 'connected')).toBe(1);
  });

  it('surfaces a failed connect: error state, error event, and it throws', async () => {
    const { manager, events } = makeManager();
    connectScript.push(socketError());

    await expect(manager.connect(CONFIG)).rejects.toThrow('ECONNREFUSED');

    expect(manager.state).toBe('error');
    expect(namesOf(events)).toEqual(['error']);
    expect(manager.authFailed).toBe(false);
  });

  it('latches authFailed (and its cooldown) when the server rejects the credentials', async () => {
    const { manager, events } = makeManager();
    connectScript.push(authError());

    await expect(manager.connect(CONFIG)).rejects.toThrow('Invalid credentials');

    expect(namesOf(events)).toEqual(['auth-error', 'error']);
    expect(manager.authFailed).toBe(true);
    expect(manager.isInAuthCooldown()).toBe(true);
    expect(await manager.ensureConnection()).toBe(false); // must not retry a bad password
  });

  it('disconnect() tears down once and is idempotent', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    const client = clients[0];

    await manager.disconnect();
    await manager.disconnect();

    expect(client.callCount('disconnect')).toBe(1);
    expect(countOf(events, 'disconnected')).toBe(1);
    expect(manager.state).toBe('disconnected');
    expect(manager.imapConfig).toBeNull();
  });

  it('swallows a failing disconnect during shutdown', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    clients[0].setDisconnectBehavior('throw');

    await expect(manager.disconnect()).resolves.toBeUndefined();
    expect(manager.state).toBe('disconnected');
  });

  it('reset() disconnects and clears provider + attempt bookkeeping', async () => {
    const { manager } = makeManager();
    await manager.connect(GMAIL_CONFIG);

    await manager.reset();

    expect(manager.state).toBe('disconnected');
    expect(manager.provider).toBe('generic');
    expect(manager.isInQuotaCooldown()).toBe(false);
  });

  // ImapFlow clients are single-use: reconnecting the same instance throws
  // "Unexpected close". A stale client must also be CLOSED (an abandoned socket
  // counts against Gmail's 15-per-account cap) and stripped of listeners.
  it('rebuilds a fresh client on re-connect and detaches the stale one completely', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    const stale = clients[0];
    await manager.disconnect();

    await manager.connect(CONFIG);

    expect(clients).toHaveLength(2);
    expect(manager.client).toBe(clients[1]);
    expect(stale.socketListenerCount('end')).toBe(0);
    expect(stale.callCount('disconnect')).toBeGreaterThanOrEqual(1);

    // The zombie's socket events must not reach the manager any more.
    const before = events.length;
    stale.emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(5000);
    expect(events.length).toBe(before);
    expect(manager.state).toBe('connected');
  });
});

describe('ConnectionManager — exactly one reconnect ladder', () => {
  // A single socket drop makes ImapFlow fire BOTH 'error' and 'end'. Each was
  // routed to handleDisconnect, and the second one reset the state so the
  // re-entry guard missed — producing "attempt 1/10" immediately followed by
  // "attempt 2/10" and two racing connects.
  it('collapses a socket drop that fires error AND end into ONE ladder', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    const dropped = clients[0];

    dropped.emitSocketEvent('error', new Error('Connection ended unexpectedly'));
    dropped.emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0);

    expect(countOf(events, 'reconnecting')).toBe(1);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 3]]);
    expect(countOf(events, 'disconnected')).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(2); // exactly one replacement socket
    expect(countOf(events, 'reconnected')).toBe(1);
    expect(manager.state).toBe('connected');
  });

  it('ignores further drop events while a ladder is already in flight', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(socketError());
    const dropped = clients[0];

    dropped.emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) dropped.emitSocketEvent('end'); // duplicate/flapping events
    await vi.advanceTimersByTimeAsync(1000);

    // Attempt numbering is driven by the ladder alone — not inflated by events.
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 3], [2, 3]]);
  });

  // Stacked listeners are the other amplifier: N stale clients each translating
  // one drop into a handleDisconnect call.
  it('never stacks socket listeners — the live client holds exactly one set', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(1000); // ladder swapped in a new client

    expect(clients).toHaveLength(2);
    expect(clients[0].socketListenerCount('end')).toBe(0);
    expect(clients[0].socketListenerCount('error')).toBe(0);
    expect(lastClient().socketListenerCount('end')).toBe(1);
    expect(lastClient().socketListenerCount('error')).toBe(1);
  });

  // The pending connect() is authoritative (it has its own timeout); a ladder
  // started here would race a second client against it on the same manager.
  it('defers to an in-flight connect() instead of starting a ladder', async () => {
    const { manager, events } = makeManager();
    connectScript.push('hang');
    void manager.connect(CONFIG).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.state).toBe('connecting');

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(5000);

    expect(countOf(events, 'reconnecting')).toBe(0);
    expect(clients).toHaveLength(1);
    expect(manager.state).toBe('connecting');
  });
});

describe('ConnectionManager — backoff ladder', () => {
  it('grows the delay exponentially, caps it, and stops at maxReconnectAttempts', async () => {
    const { manager, events } = makeManager({ maxReconnectAttempts: 3, reconnectDelay: 1000, reconnectBackoffMultiplier: 2, maxReconnectDelay: 3000 });
    await manager.connect(CONFIG);
    connectScript.push(socketError(), socketError(), socketError());

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0);

    // Attempt 1 waits 1000ms…
    await vi.advanceTimersByTimeAsync(999);
    expect(clients).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(clients).toHaveLength(2);

    // …attempt 2 waits 2000ms…
    await vi.advanceTimersByTimeAsync(1999);
    expect(clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(clients).toHaveLength(3);

    // …attempt 3 would be 4000ms but is capped at maxReconnectDelay (3000).
    await vi.advanceTimersByTimeAsync(2999);
    expect(clients).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(clients).toHaveLength(4);

    await vi.advanceTimersByTimeAsync(10);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(countOf(events, 'max-attempts-reached')).toBe(1);
    expect(manager.state).toBe('error');

    // The ladder must not resume during its cooldown.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(clients).toHaveLength(4);
  });

  // Gmail counts connections PER ACCOUNT and releases dropped sockets slowly;
  // reconnecting ~2s after a drop races its reaper into "Too many simultaneous
  // connections". The floor intentionally overrides the normal (smaller) backoff.
  it('applies the ~25s Gmail floor instead of the configured 1s backoff', async () => {
    const { manager } = makeManager({ reconnectDelay: 1000 });
    await manager.connect(GMAIL_CONFIG);

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(24_999);
    expect(clients).toHaveLength(1); // NOT reconnected after 1s

    await vi.advanceTimersByTimeAsync(1);
    expect(clients).toHaveLength(2);
  });

  it('reaching max attempts with NO error listener neither throws nor rejects', async () => {
    const { manager, events } = makeManager({ maxReconnectAttempts: 1 }, { withErrorListener: false });
    await manager.connect(CONFIG);
    connectScript.push(socketError());

    // Neither the synchronous emit nor the ladder may produce an unhandled
    // 'error' (Node's EventEmitter throws when nothing is listening).
    expect(() => clients[0].emitSocketEvent('end')).not.toThrow();
    await vi.advanceTimersByTimeAsync(5000);

    expect(countOf(events, 'max-attempts-reached')).toBe(1);
    expect(manager.state).toBe('error');
  });

  it('honors the cooldown after max attempts, then restarts from attempt 1', async () => {
    const { manager, events } = makeManager({ maxReconnectAttempts: 1 });
    await manager.connect(CONFIG);
    connectScript.push(socketError());
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);
    expect(countOf(events, 'max-attempts-reached')).toBe(1);

    // Still inside the 60s cooldown: a new drop must NOT open a new ladder.
    lastClient().emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(5000);
    expect(countOf(events, 'reconnecting')).toBe(1);
    expect(countOf(events, 'max-attempts-reached')).toBe(2);

    // After the cooldown the attempt counter resets and mail can flow again.
    await vi.advanceTimersByTimeAsync(60_000);
    lastClient().emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 1], [1, 1]]);
    expect(countOf(events, 'reconnected')).toBe(1);
  });

  it('resetReconnectAttempts() clears a plain network cooldown immediately', async () => {
    const { manager, events } = makeManager({ maxReconnectAttempts: 1 });
    await manager.connect(CONFIG);
    connectScript.push(socketError());
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    manager.resetReconnectAttempts(); // renderer does this on online/resume/unlock
    lastClient().emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    expect(countOf(events, 'reconnected')).toBe(1);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 1], [1, 1]]);
  });
});

// A server that is down for longer than one ladder (about two and a half
// minutes) used to leave the account on screen disconnected until the user
// focused the window: no new mail and no notifications, all night.
describe('ConnectionManager — starting the ladder again after it gave up', () => {
  /** A manager whose connection dropped and whose first ladder has failed. */
  async function afterFailedLadder(errors: FakeConnectOutcome[] = [socketError()]) {
    const setup = makeManager({ maxReconnectAttempts: 1, reconnectDelay: 1000 });
    await setup.manager.connect(CONFIG);
    connectScript.push(...errors);
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(1000);
    return setup;
  }

  // Pinned jitter (0.5 of +25%) makes every pause exactly 1.125 times its step.
  it('reconnects by itself once the server is back', async () => {
    const { manager, events } = await afterFailedLadder();
    expect(manager.state).toBe('error');

    await vi.advanceTimersByTimeAsync(67_499);
    expect(clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1 + 1000);

    expect(clients).toHaveLength(3);
    expect(countOf(events, 'reconnected')).toBe(1);
    expect(manager.isConnected()).toBe(true);
    // Up again, so nothing may tear it down or dial a second socket later.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(clients).toHaveLength(3);
  });

  // Too often would hammer a server that is down for hours; never again is the bug.
  it('doubles the pause each time, up to about a quarter of an hour, and never stops', async () => {
    const { manager } = await afterFailedLadder(Array.from({ length: 12 }, socketError));

    const pauses: number[] = [];
    let last = Date.now();
    for (let i = 0; i < 7; i++) {
      const before = clients.length;
      while (clients.length === before) await vi.advanceTimersByTimeAsync(500);
      pauses.push(Math.round((Date.now() - last - 1000) / 1000));
      last = Date.now();
    }

    expect(pauses).toEqual([68, 135, 270, 540, 1013, 1013, 1013]);
    expect(manager.state).toBe('error');
  });

  it('starts from the short pause again after a success', async () => {
    const { manager } = await afterFailedLadder([socketError(), socketError()]);
    await vi.advanceTimersByTimeAsync(67_500 + 1000); // second ladder fails too
    await vi.advanceTimersByTimeAsync(135_000 + 1000); // third one connects
    expect(manager.isConnected()).toBe(true);

    connectScript.push(socketError());
    lastClient().emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.state).toBe('error');
    await vi.advanceTimersByTimeAsync(67_500 + 1000);
    expect(manager.isConnected()).toBe(true);
  });

  // Asking "are you connected?" during the pause must not stack up timers, each
  // of which would open its own ladder.
  it('keeps one timer, however often something asks for the connection meanwhile', async () => {
    const { manager, events } = await afterFailedLadder([socketError(), socketError()]);
    for (let i = 0; i < 5; i++) {
      expect(await manager.ensureConnection()).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(clients).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(67_500 - 25_000 + 1000);
    expect(clients).toHaveLength(3);
    expect(countOf(events, 'reconnecting')).toBe(2);

    // That one failed as well: the next is one doubled pause away, not sooner.
    await vi.advanceTimersByTimeAsync(134_000);
    expect(clients).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(clients).toHaveLength(4);
  });

  // The user (or the network coming back) was faster than the timer.
  it('stands down when something else reconnected first', async () => {
    const { manager } = await afterFailedLadder();
    manager.resetReconnectAttempts();
    await manager.forceReconnect();
    expect(manager.isConnected()).toBe(true);
    const dialled = clients.length;

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(clients).toHaveLength(dialled);

    const again = await afterFailedLadder();
    (again.manager as any)._state = 'connecting'; // a dial of its own is under way
    const before = clients.length;
    await vi.advanceTimersByTimeAsync(70_000);
    expect(clients).toHaveLength(before);
  });

  // An account that was switched away from or removed must stay closed.
  it('is cancelled by disconnect()', async () => {
    const { manager } = await afterFailedLadder();
    await manager.disconnect();
    expect((manager as any)._restartTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(clients).toHaveLength(2);
    expect(manager.state).toBe('disconnected');
  });

  // Retrying a refused password keeps the server's lockout alive, and a server
  // that will not encrypt must not be dialled again on its own.
  it('never restarts after a refused sign-in or a security refusal', async () => {
    for (const refusal of [authError(), starttlsError()]) {
      const { manager } = await afterFailedLadder([refusal]);
      const dialled = clients.length;
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(clients).toHaveLength(dialled);
      expect(manager.state).toBe('error');
      clients.length = 0;
    }
  });

  it('stands down when the account was refused while it waited', async () => {
    const { manager } = await afterFailedLadder();
    (manager as any)._authFailed = true;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(clients).toHaveLength(2);
  });
});

// A connect somebody asked for (Cmd/Ctrl+R, an account switch, the background
// cycle) stops the ladder and dials once. Breaks: when that dial fails, nothing
// is tried for up to two minutes although the server is back within seconds.
describe('ConnectionManager — going on after a connect that failed', () => {
  it('starts the ladder again after a forced reconnect that failed', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(socketError(), socketError());
    clients[0].emitSocketEvent('end'); // the outage begins, the ladder runs
    await vi.advanceTimersByTimeAsync(500);
    await expect(manager.forceReconnect()).rejects.toThrow('ECONNREFUSED');
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const alone = clients.length;
    expect(manager.isConnected()).toBe(false); // on its own it stays down

    expect(manager.keepReconnecting({ fresh: true })).toBe(true);
    expect(manager.isReconnecting()).toBe(true);
    await vi.advanceTimersByTimeAsync(1000 + 2000); // first try fails, the second gets in
    expect(clients.length).toBe(alone + 2);
    expect(manager.isConnected()).toBe(true);
    expect(countOf(events, 'reconnected')).toBe(1);
  });

  // The very first connect of a run: settings are held, no connection ever stood.
  it('goes on after a first connect that failed, and runs one ladder only', async () => {
    const { manager } = makeManager();
    connectScript.push(socketError());
    await expect(manager.connect(CONFIG)).rejects.toThrow('ECONNREFUSED');

    expect(manager.keepReconnecting()).toBe(true);
    expect(manager.keepReconnecting({ fresh: true })).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.isConnected()).toBe(true);
    expect(clients).toHaveLength(2);
    // Up: there is nothing to go on with.
    expect(manager.keepReconnecting({ fresh: true })).toBe(false);
  });

  // The app asks by itself every two minutes. Breaks: each of those checks
  // starts a new ladder, and a server that is down for hours is dialled every
  // half minute instead of after ever longer pauses.
  it('leaves the pause a failed ladder has earned as it was, unless the user asked', async () => {
    const pausedManager = async () => {
      const { manager } = makeManager({ maxReconnectAttempts: 1 });
      await manager.connect(CONFIG);
      connectScript.push(...Array.from({ length: 9 }, socketError));
      lastClient().emitSocketEvent('end');
      await vi.advanceTimersByTimeAsync(1000); // the ladder has given up
      await vi.advanceTimersByTimeAsync(30_000); // ... 37.5 s of its pause left
      await expect(manager.forceReconnect()).rejects.toThrow('ECONNREFUSED');
      return manager;
    };

    const checked = await pausedManager();
    let before = clients.length;
    expect(checked.keepReconnecting()).toBe(true);
    expect(checked.isReconnecting()).toBe(false);
    await vi.advanceTimersByTimeAsync(37_400);
    expect(clients).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(100 + 1000);
    expect(clients).toHaveLength(before + 1);
    // ... and the next pause is the doubled one, as if nobody had asked.
    await vi.advanceTimersByTimeAsync(134_000);
    expect(clients).toHaveLength(before + 1);
    await checked.disconnect();

    connectScript.length = 0;
    const asked = await pausedManager();
    before = clients.length;
    expect(asked.keepReconnecting({ fresh: true })).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(before + 1);
    await asked.disconnect();
  });

  // Each of these waits for the user or for the server. Breaks: a refused
  // password is sent again and again (a locked mailbox), or an account that was
  // removed connects once more.
  it('does not go on after a refusal, a connection limit, or a disconnect', async () => {
    for (const refusal of [authError(), starttlsError()]) {
      const { manager } = makeManager();
      connectScript.push(refusal);
      await expect(manager.connect(CONFIG)).rejects.toThrow();
      expect(manager.keepReconnecting({ fresh: true })).toBe(false);
    }

    const capped = makeManager();
    await capped.manager.connect(CONFIG);
    connectScript.push(quotaError());
    lastClient().emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(1000);
    expect(capped.manager.isInQuotaCooldown()).toBe(true);
    expect(capped.manager.keepReconnecting({ fresh: true })).toBe(false);
    await capped.manager.disconnect();

    const closed = makeManager();
    expect(closed.manager.keepReconnecting()).toBe(false); // nothing to dial yet
    await closed.manager.connect(CONFIG);
    await closed.manager.disconnect();
    expect(closed.manager.keepReconnecting({ fresh: true })).toBe(false);
  });
});

// Settings → Accounts: a changed port, security or password that does not work.
// Breaks: every later reconnect dials the rejected settings, so the account stays
// disconnected and receives no mail although its saved settings still work.
describe('ConnectionManager — a failed change of settings', () => {
  const wrongPort = { ...CONFIG, port: 10199 };

  it('goes back to the settings that worked, and reconnects with them', async () => {
    for (const [changed, error] of [
      [wrongPort, socketError()],
      [{ ...CONFIG, security: 'starttls' }, starttlsError()],
      [{ ...CONFIG, password: 'mistyped' }, authError()],
    ] as const) {
      const { manager } = makeManager();
      await manager.connect(CONFIG);
      connectScript.push(error);
      await expect(manager.forceReconnect(undefined, changed)).rejects.toThrow();

      expect(manager.imapConfig).toBe(CONFIG);
      // The refusal was of the dropped settings: it must not hold back these.
      expect(manager.authFailed).toBe(false);
      expect(manager.securityFailed).toBe(false);
      await manager.forceReconnect();
      expect(connectedWith[connectedWith.length - 1]).toBe(CONFIG);
      expect(manager.isConnected()).toBe(true);
      await manager.disconnect();
    }
  });

  // The old password had been refused already: a mistyped new one must not make
  // the app send the old one again by itself.
  it('keeps the refusal the old settings had earned', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(authError());
    lastClient().emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.isInAuthCooldown()).toBe(true);

    connectScript.push(authError());
    await expect(manager.forceReconnect(undefined, { ...CONFIG, password: 'mistyped' })).rejects.toThrow();
    expect(manager.isInAuthCooldown()).toBe(true);
    const dialled = clients.length;
    await manager.forceReconnect();
    expect(clients).toHaveLength(dialled);
  });

  // What main asks before it lets changed settings replace a connection. Breaks:
  // a reconnect with the saved settings is taken for a change (a second sign-in
  // each time), or a new password for none.
  it('tells a change from the settings that worked', async () => {
    const { manager } = makeManager();
    expect(manager.hasWorkedWith(CONFIG)).toBeNull();
    await manager.connect(CONFIG);
    expect(manager.hasWorkedWith({ ...CONFIG })).toBe(true);
    expect(manager.hasWorkedWith(wrongPort)).toBe(false);
    expect(manager.hasWorkedWith({ ...CONFIG, password: 'another' })).toBe(false);
    expect(manager.hasWorkedWith({ ...CONFIG, password: undefined })).toBe(false);
  });

  // Settings that work are the ones to go back to from then on; and an outage
  // with unchanged settings, or a first connect, has nothing to go back to.
  it('follows a change that worked, and leaves a plain outage alone', async () => {
    const { manager } = makeManager();
    connectScript.push(socketError());
    await expect(manager.connect(wrongPort)).rejects.toThrow();
    expect(manager.imapConfig).toBe(wrongPort);

    const moved = { ...CONFIG, port: 1993 };
    await manager.connect(moved);
    connectScript.push(socketError());
    const same = { ...moved };
    await expect(manager.forceReconnect(undefined, same)).rejects.toThrow();
    expect(manager.imapConfig).toBe(same);
    connectScript.push(socketError());
    await expect(manager.connect(wrongPort)).rejects.toThrow();
    expect(manager.imapConfig).toBe(moved);
  });

  // The ladder is a connection that stood as well.
  it('counts settings the ladder reconnected with as working', async () => {
    const { manager } = makeManager();
    connectScript.push(socketError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();
    manager.keepReconnecting();
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.isConnected()).toBe(true);
    connectScript.push(socketError());
    await expect(manager.forceReconnect(undefined, wrongPort)).rejects.toThrow();
    expect(manager.imapConfig).toBe(CONFIG);
  });
});

describe('ConnectionManager — shared connection-cap back-off (reconnect deadlock guard)', () => {
  // Regression: the reconnect ladder was the LAST connect path that ignored the
  // shared per-account cap back-off the pool honours. So while the pool waited out
  // a 120s park, the primary kept reconnecting every ~30s — each attempt opening a
  // socket against a saturated Gmail cap, timing out, and re-saturating it. The
  // primary prevented its own recovery ("Failed to establish connection in
  // required time", attempt N/10 forever). These pin the fix: honour the gate
  // (wait WITHOUT burning an attempt) and feed failures back into the shared park.

  it('waits out an active park BEFORE attempting, and does not consume an attempt', async () => {
    // Breaks if the gate is ignored: the ladder would emit 'reconnecting' on the
    // first tick (as the un-gated ladder does) instead of holding for the window.
    const gate = vi.fn<[], number>();
    gate.mockReturnValueOnce(5000).mockReturnValue(0); // parked once, then clear
    const { manager, events } = makeManager();
    manager.setConnectBackoffHooks(gate, () => {});
    await manager.connect(CONFIG);

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0);
    // Still parked: no attempt scheduled, no replacement socket.
    expect(countOf(events, 'reconnecting')).toBe(0);
    expect(clients).toHaveLength(1);

    // Park window (5000 + 500 guard) elapses → the ladder proceeds to attempt 1.
    await vi.advanceTimersByTimeAsync(5500);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 3]]); // attempt 1, not inflated

    await vi.advanceTimersByTimeAsync(1000); // attempt-1 backoff → connect succeeds
    expect(countOf(events, 'reconnected')).toBe(1);
    expect(clients).toHaveLength(2);
  });

  it('feeds a failed reconnect into the shared back-off, which the next iteration waits out', async () => {
    // Breaks if onConnectError is not called (the pool + primary drift out of
    // lockstep) or if the ladder ignores the park it just set (the hammering
    // returns): attempt 2 would fire on the ~2s backoff instead of after the park.
    let parkMs = 0;
    const gate = () => parkMs;
    const onConnectError = vi.fn(() => { parkMs = 60_000; }); // parkOnError-style
    const { manager, events } = makeManager();
    manager.setConnectBackoffHooks(gate, onConnectError);
    await manager.connect(CONFIG);
    connectScript.push(socketError()); // attempt 1 fails → parks; attempt 2 succeeds

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0);       // attempt 1 scheduled (gate still 0)
    await vi.advanceTimersByTimeAsync(1000);    // attempt 1 runs and fails
    expect(onConnectError).toHaveBeenCalledTimes(1);
    expect(onConnectError.mock.calls[0][0]).toBeInstanceOf(Error);

    // The park it set now holds the ladder: no attempt 2 on the normal backoff.
    await vi.advanceTimersByTimeAsync(5000);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 3]]); // still only attempt 1
    expect(clients).toHaveLength(2); // client0 + the failed attempt-1 client

    // Window elapses (park scheduled for 60_000+500 from wait-start); clear it so
    // the next gate poll reopens, then let the wait fire → attempt 2 succeeds.
    parkMs = 0;
    await vi.advanceTimersByTimeAsync(60_500);
    await vi.advanceTimersByTimeAsync(1000);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 3], [2, 3]]);
    expect(countOf(events, 'reconnected')).toBe(1);
  });

  it('is a no-op ladder-wise when the gate reports no park (unchanged behaviour)', async () => {
    // Guards the inverse: a gate that always returns 0 must NOT block the ladder —
    // reconnect fires on the normal schedule, exactly as with no hooks at all.
    const { manager, events } = makeManager();
    manager.setConnectBackoffHooks(() => 0, () => {});
    await manager.connect(CONFIG);

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0);
    expect(argsOf(events, 'reconnecting')).toEqual([[1, 3]]); // fires immediately
    await vi.advanceTimersByTimeAsync(1000);
    expect(countOf(events, 'reconnected')).toBe(1);
  });

  it('aborts a park wait on disconnect() so shutdown never hangs', async () => {
    // Breaks if the park wait is not abortable: disconnect() during the window
    // would leave the ladder pending and the timer live past teardown.
    const gate = () => 120_000; // permanently parked for the duration of the test
    const { manager, events } = makeManager();
    manager.setConnectBackoffHooks(gate, () => {});
    await manager.connect(CONFIG);

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0); // enters the park wait
    expect(countOf(events, 'reconnecting')).toBe(0);

    await manager.disconnect();            // must settle the ladder and clear timers
    await vi.advanceTimersByTimeAsync(200_000);
    expect(countOf(events, 'reconnecting')).toBe(0); // never resumed
    expect(clients).toHaveLength(1);                 // no new socket opened
  });
});

describe('ConnectionManager — terminal failures', () => {
  // Terminal: retrying the same rejected credentials is what kept the server's
  // brute-force lockout alive (so even a correct password got rejected).
  it('stops the ladder dead on an auth failure and refuses every automatic retry', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(authError());

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    expect(countOf(events, 'auth-error')).toBe(1);
    expect(manager.state).toBe('error');
    expect(manager.authFailed).toBe(true);
    expect(manager.isInAuthCooldown()).toBe(true);

    // No further attempts, from any trigger.
    await vi.advanceTimersByTimeAsync(300_000);
    lastClient().emitSocketEvent('end');
    await manager.forceReconnect();
    expect(await manager.ensureConnection()).toBe(false);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(clients).toHaveLength(2);
    expect(countOf(events, 'reconnecting')).toBe(1); // just the one that failed
  });

  it('keeps the auth cooldown even when the renderer resets reconnect attempts', async () => {
    const { manager } = makeManager();
    connectScript.push(authError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();

    manager.resetReconnectAttempts();

    expect(manager.isInAuthCooldown()).toBe(true);
    await manager.forceReconnect();
    expect(clients).toHaveLength(1); // forceReconnect refused: no new socket
  });

  it('clears the auth latch when connect() supplies fresh credentials', async () => {
    const { manager } = makeManager();
    connectScript.push(authError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();

    await manager.connect(CONFIG); // re-auth path

    expect(manager.authFailed).toBe(false);
    expect(manager.isInAuthCooldown()).toBe(false);
    expect(manager.state).toBe('connected');
  });

  // Retrying a connection-cap rejection just adds another connect against an
  // already saturated cap; the pool has to be torn down and the slots left to
  // time out server-side.
  it('pauses on a quota error, signals upstream, and keeps the 5-minute cooldown', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(quotaError());

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    expect(countOf(events, 'quota-exceeded')).toBe(1);
    expect(manager.isInQuotaCooldown()).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(clients).toHaveLength(2); // ladder really stopped

    // A network blip / alt-tab must NOT clear a server-side cap back-off.
    manager.resetReconnectAttempts();
    expect(manager.isInQuotaCooldown()).toBe(true);

    // …but it does expire by itself.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(manager.isInQuotaCooldown()).toBe(false);
  });

  // Without the error state and the event the window kept showing
  // "Reconnecting…" for the whole pause, with nothing going on and no button.
  it('says it gave up on a quota error, and comes back after the pause, not before', async () => {
    const { manager, events } = makeManager({ maxReconnectAttempts: 3, reconnectDelay: 1000 });
    await manager.connect(CONFIG);
    connectScript.push(quotaError());
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    expect(manager.state).toBe('error');
    expect(manager.isReconnecting()).toBe(false);
    expect(countOf(events, 'max-attempts-reached')).toBe(1);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(clients).toHaveLength(3);
    expect(manager.isConnected()).toBe(true);
    expect(manager.isInQuotaCooldown()).toBe(false);
  });
});

describe('ConnectionManager — a connect that gets in during a quota pause', () => {
  // The user pressed Reconnect and the server let them in: it has a free slot.
  // Breaks: the pause outlives it, so a laptop that sleeps and wakes a minute
  // later stays disconnected until the five minutes are over.
  it('ends the pause; one that is refused again does not', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(quotaError());
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);
    expect(manager.isInQuotaCooldown()).toBe(true);

    connectScript.push(quotaError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();
    expect(manager.isInQuotaCooldown()).toBe(true);

    await manager.connect(CONFIG);
    expect(manager.isConnected()).toBe(true);
    expect(manager.isInQuotaCooldown()).toBe(false);
  });
});

describe('ConnectionManager — a required STARTTLS the server will not do (CASA M-5)', () => {
  // Terminal like auth: every retry is refused identically. Breaks: the ladder
  // re-dials forever (10 attempts, a cooldown, again) and the periodic
  // reconnects keep hitting a server that will never encrypt.
  it('stops the ladder on a STARTTLS refusal and refuses every automatic retry', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(starttlsError());

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    expect(countOf(events, 'security-error')).toBe(1);
    expect(manager.state).toBe('error');
    expect(manager.securityFailed).toBe(true);
    expect(manager.isInSecurityCooldown()).toBe(true);

    await vi.advanceTimersByTimeAsync(300_000);
    lastClient().emitSocketEvent('end');
    await manager.forceReconnect();
    expect(await manager.ensureConnection()).toBe(false);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(clients).toHaveLength(2);
  });

  // Not an auth failure: the password was never sent. Breaks: the renderer is
  // told the password was rejected, and main forgets the saved account.
  it('never reports it as an auth failure', async () => {
    const { manager, events } = makeManager();
    connectScript.push(starttlsError());
    await expect(manager.connect(CONFIG)).rejects.toThrow('did not agree to encrypt');

    expect(countOf(events, 'security-error')).toBe(1);
    expect(countOf(events, 'auth-error')).toBe(0);
    expect(manager.authFailed).toBe(false);
    expect(manager.securityFailed).toBe(true);
  });

  // CASA 4.1.2 (1.5.3): Connection security None for a remote server is
  // refused in the client before any socket opens. Breaks: the ladder re-dials
  // it as a blip (a retry loop the user cannot see), or it is reported as a
  // rejected password and the saved account is forgotten.
  it('latches a refused None for a remote server the same way, and never re-dials it', async () => {
    const { manager, events } = makeManager();
    connectScript.push(Object.assign(new Error("Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings."), { code: 'PLAINTEXT_NOT_ALLOWED' }));
    await expect(manager.connect(CONFIG)).rejects.toMatchObject({ code: 'PLAINTEXT_NOT_ALLOWED' });

    expect(countOf(events, 'security-error')).toBe(1);
    expect(countOf(events, 'auth-error')).toBe(0);
    expect(manager.authFailed).toBe(false);
    expect(manager.securityFailed).toBe(true);
    await manager.forceReconnect();
    expect(await manager.ensureConnection()).toBe(false);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(clients).toHaveLength(1);
  });

  // The way out: the user changes the account's security (or moves to a
  // trustworthy network, where the renderer reconnects) — an explicit
  // connect() clears the latch and dials again.
  it('clears the latch on an explicit connect(), which then succeeds', async () => {
    const { manager } = makeManager();
    connectScript.push(starttlsError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();
    await manager.forceReconnect();
    expect(clients).toHaveLength(1);

    await manager.connect({ ...CONFIG, security: 'none' } as never);
    expect(manager.securityFailed).toBe(false);
    expect(manager.isInSecurityCooldown()).toBe(false);
    expect(manager.state).toBe('connected');
  });

  // After the window, one automatic retry is allowed (the network may have
  // changed); it re-latches if refused again.
  it('allows an automatic retry once the cooldown has passed', async () => {
    const { manager } = makeManager();
    connectScript.push(starttlsError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
    expect(manager.isInSecurityCooldown()).toBe(false);
    await manager.forceReconnect();
    expect(clients).toHaveLength(2);
  });
});

describe('ConnectionManager — forceReconnect with saved settings', () => {
  // The user saved new settings for an account that is already connected
  // (imap:connect → forceReconnect). Breaks: the reconnect dials with the OLD
  // latched settings — e.g. keeps an unencrypted session after the user
  // switched the account to STARTTLS — until the app restarts.
  it('dials with the config it is given, and keeps it for later reconnects', async () => {
    const { manager } = makeManager();
    await manager.connect({ ...CONFIG, security: 'none' } as never);
    await manager.forceReconnect(undefined, { ...CONFIG, security: 'starttls' } as never);

    expect(connectedWith.at(-1)).toMatchObject({ security: 'starttls' });
    expect(manager.imapConfig).toMatchObject({ security: 'starttls' });
  });

  // A focus/online reset (no config) is still tearing down when the user saves
  // new settings. Breaks: the save is coalesced onto the run dialling the OLD
  // settings, imap:connect reports success, and the old (e.g. unencrypted)
  // session stays live until the next restart.
  it('does not fold new settings into a reconnect that is already running', async () => {
    const { manager } = makeManager();
    await manager.connect({ ...CONFIG, security: 'none' } as never);
    clients[0].setDisconnectBehavior('hang');        // the reset sits in its 3s teardown

    const reset = manager.forceReconnect();
    expect(manager.isForceReconnecting()).toBe(true);
    const save = manager.forceReconnect(undefined, { ...CONFIG, security: 'starttls' } as never);
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([reset, save]);

    expect(connectedWith.map((c) => (c as { security?: string }).security)).toEqual(['none', 'none', 'starttls']);
    expect(manager.imapConfig).toMatchObject({ security: 'starttls' });
    expect(manager.isConnected()).toBe(true);
    expect(manager.isForceReconnecting()).toBe(false);
  });

  // Breaks: switching a refused STARTTLS account to None while it is latched
  // is skipped as "a security change is required" — the very change made.
  it('dials explicit settings even while the old ones are latched as refused', async () => {
    const { manager } = makeManager();
    connectScript.push(starttlsError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();
    expect(manager.isInSecurityCooldown()).toBe(true);

    await manager.forceReconnect(undefined, { ...CONFIG, security: 'none' } as never);

    expect(manager.isConnected()).toBe(true);
    expect(manager.securityFailed).toBe(false);
  });

  // Same for rejected credentials: the explicit settings carry the new password.
  it('dials explicit settings even while the old credentials are latched as rejected', async () => {
    const { manager } = makeManager();
    connectScript.push(authError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();
    expect(manager.isInAuthCooldown()).toBe(true);

    await manager.forceReconnect(undefined, { ...CONFIG, password: 'new' } as never);

    expect(manager.isConnected()).toBe(true);
    expect(connectedWith.at(-1)).toMatchObject({ password: 'new' });
  });
});

describe('ConnectionManager — a pooled socket refused STARTTLS (CASA M-5)', () => {
  // The primary's older TLS session survives while new sockets are stripped.
  // Breaks: the account stays "connected" while every body fetch fails, and
  // the user is never shown why.
  it('treats the account as refused: closes the primary, says so once, and stops reconnecting', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    const primary = clients[0];

    manager.reportSecurityFailure(starttlsError());
    manager.reportSecurityFailure(starttlsError());     // a second pooled refusal

    expect(countOf(events, 'security-error')).toBe(1);
    expect(countOf(events, 'disconnected')).toBe(1);
    expect(manager.state).toBe('error');
    expect(manager.securityFailed).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(primary.callCount('disconnect')).toBe(1);

    // The closed socket's own 'end' must not start a ladder or re-emit.
    primary.emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(clients).toHaveLength(1);
    expect(countOf(events, 'disconnected')).toBe(1);
  });

  // Breaks: the account can never connect again in this session.
  it('lets an explicit connect() dial a fresh client afterwards', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    manager.reportSecurityFailure(starttlsError());

    await manager.connect(CONFIG);

    expect(clients).toHaveLength(2);
    expect(manager.isConnected()).toBe(true);
    expect(manager.securityFailed).toBe(false);
  });

  // Nothing up and nothing dialling: latch and tell, nothing to close.
  it('only latches when the primary is not up', async () => {
    const { manager, events } = makeManager();
    manager.reportSecurityFailure(starttlsError());
    expect(countOf(events, 'security-error')).toBe(1);
    expect(countOf(events, 'disconnected')).toBe(0);
    expect(manager.securityFailed).toBe(true);
  });

  // The refusal lands while the reconnect ladder is dialling (one backend
  // behind a load balancer has no STARTTLS). Breaks: the dial still lands as
  // "reconnected" — the renderer clears the banner — while the account stays
  // latched and the pool keeps refusing every new socket, so bodies stop
  // downloading on an account shown as connected.
  it('fails the reconnect ladder\'s dial that was in flight', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    duringDial.push(() => manager.reportSecurityFailure(starttlsError()));

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    expect(countOf(events, 'reconnected')).toBe(0);
    expect(countOf(events, 'security-error')).toBe(1);
    expect(manager.state).toBe('error');
    expect(manager.isConnected()).toBe(false);
    expect(lastClient().callCount('disconnect')).toBe(1);   // the session it got is closed
    await vi.advanceTimersByTimeAsync(300_000);
    expect(clients).toHaveLength(2);                          // and nothing re-dials
  });

  // Breaks: the stopped ladder goes round again after an unrelated dial
  // failure, re-dialling (and re-emitting 'reconnecting') on a refused account.
  it('stops the ladder when its in-flight dial fails for another reason', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    duringDial.push(() => manager.reportSecurityFailure(starttlsError()));
    connectScript.push(socketError());

    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(300_000);

    expect(manager.state).toBe('error');
    expect(clients).toHaveLength(2);
    expect(countOf(events, 'reconnecting')).toBe(1);
  });

  // The same during an explicit connect (the renderer's reconnect, or
  // forceReconnect's own dial). Breaks: connect() reports success on a latched
  // account, so imap:connect says "connected" and the banner is cleared.
  it('fails an explicit connect whose dial was in flight, with the refusal', async () => {
    const { manager, events } = makeManager();
    duringDial.push(() => manager.reportSecurityFailure(starttlsError()));

    await expect(manager.connect(CONFIG)).rejects.toMatchObject({ code: 'STARTTLS_UNAVAILABLE' });

    expect(countOf(events, 'connected')).toBe(0);
    expect(countOf(events, 'security-error')).toBe(1);
    expect(manager.state).toBe('error');
    expect(clients[0].callCount('disconnect')).toBe(1);
  });

  // Reported in the ladder's back-off wait (no dial yet). Breaks: the ladder
  // is stopped but the state stays 'reconnecting' for good.
  it('ends a reconnect that has not dialled yet', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(10);
    expect(manager.state).toBe('reconnecting');

    manager.reportSecurityFailure(starttlsError());
    await vi.advanceTimersByTimeAsync(300_000);

    expect(manager.state).toBe('error');
    expect(clients).toHaveLength(1);
    expect(countOf(events, 'reconnected')).toBe(0);
  });
});

describe('ConnectionManager — ensureConnection / withConnection', () => {
  it('short-circuits when already connected', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    expect(await manager.ensureConnection()).toBe(true);
    expect(clients).toHaveLength(1);
  });

  // Wake-from-sleep race: the sleep-time disconnect() nulled _imapConfig and the
  // re-hydrating connect() hasn't run yet. A no-op, not an error.
  it('reports not-connected (never throws) when there is no config yet', async () => {
    const { manager } = makeManager();
    await expect(manager.ensureConnection()).resolves.toBe(false);
  });

  // An IPC call arriving on a dead-but-configured connection has to drive its own
  // ladder (nothing else will) and report the real outcome.
  it('starts a ladder itself when the connection is down and none is running', async () => {
    const { manager, events } = makeManager();
    connectScript.push(socketError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();

    const [connected] = await Promise.all([
      manager.ensureConnection(),
      vi.advanceTimersByTimeAsync(2000),
    ]);

    expect(connected).toBe(true);
    expect(countOf(events, 'reconnecting')).toBe(1);
    expect(manager.state).toBe('connected');
  });

  it('joins the in-flight ladder instead of starting a second one', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    await manager.disconnect();
    await manager.connect(CONFIG);
    lastClient().emitSocketEvent('end'); // ladder starts, waiting out its backoff

    const [a, b] = await Promise.all([
      manager.ensureConnection(),
      manager.ensureConnection(),
      vi.advanceTimersByTimeAsync(2000),
    ]);

    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(countOf(events, 'reconnecting')).toBe(1); // one ladder shared by both
  });

  // Regression: stopReconnect() has to SETTLE the ladder promise, or every
  // ensureConnection() awaiter (IPC calls) hangs forever.
  it('unblocks awaiters when the ladder is cancelled by a disconnect', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push('hang');
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0);

    const pending = manager.ensureConnection();
    await manager.disconnect();

    await expect(pending).resolves.toBe(false);
  });

  it('withConnection runs the op on the live client and reconnects on a socket error', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);

    const host = await manager.withConnection(async (client) => client.host);
    expect(host).toBe('imap.test.local');

    await expect(manager.withConnection(async () => { throw new Error('Connection not available'); }))
      .rejects.toThrow('Connection not available');
    await vi.advanceTimersByTimeAsync(0);
    expect(countOf(events, 'reconnecting')).toBe(1);
  });

  it('withConnection does NOT reconnect on a command-level rejection', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);

    await expect(manager.withConnection(async () => { throw new Error("NO Mailbox doesn't exist"); }))
      .rejects.toThrow('Mailbox');
    await vi.advanceTimersByTimeAsync(0);

    expect(countOf(events, 'reconnecting')).toBe(0);
    expect(manager.state).toBe('connected');
  });

  // The manager re-exports the shared classifiers so callers (sync-engine, the
  // op-queue) never re-implement them with a divergent substring list.
  it('exposes the shared error classifiers', () => {
    const { manager } = makeManager();
    expect(manager.isConnectionError(new Error('Connection ended'))).toBe(true);
    expect(manager.isQuotaError(quotaError())).toBe(true);
    expect(manager.isAuthError(authError())).toBe(true);
    expect(manager.isRateLimited(Object.assign(new Error('slow down'), { code: 'ETHROTTLE' }))).toBe(true);
    expect(manager.isRateLimited(new Error("NO Mailbox doesn't exist"))).toBe(false);
  });

  it('withConnection refuses to run when the connection cannot be established', async () => {
    const { manager } = makeManager();
    const op = vi.fn();
    await expect(manager.withConnection(op)).rejects.toThrow('Not connected to IMAP server');
    expect(op).not.toHaveBeenCalled();
  });
});

describe('ConnectionManager — waitUntilConnected', () => {
  it('resolves true immediately when already connected', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    expect(await manager.waitUntilConnected()).toBe(true);
  });

  it('resolves on the next connected/reconnected event', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    clients[0].emitSocketEvent('end');

    const waiting = manager.waitUntilConnected(20_000);
    await vi.advanceTimersByTimeAsync(2000);

    expect(await waiting).toBe(true);
  });

  it('resolves false on timeout without leaving listeners behind', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push('hang');
    clients[0].emitSocketEvent('end');

    const waiting = manager.waitUntilConnected(5000);
    await vi.advanceTimersByTimeAsync(6000);

    expect(await waiting).toBe(false);
    expect(manager.listenerCount('connected')).toBe(1); // only the test's recorder
    expect(manager.listenerCount('state-change')).toBe(1); // ditto — the fail-fast watcher is detached
  });

  it('does not wait at all on a latched/dead connection', async () => {
    const { manager } = makeManager();
    connectScript.push(authError());
    await expect(manager.connect(CONFIG)).rejects.toThrow();
    expect(await manager.waitUntilConnected()).toBe(false); // authFailed + error state

    const { manager: other } = makeManager();
    await other.connect(CONFIG);
    await other.disconnect();
    expect(await other.waitUntilConnected()).toBe(false); // shutting down
  });
});

// A connect() that is still shaking hands is neither connected nor dead, and
// nothing else in the manager occupies the 'connecting' state (the ladder stays
// in 'reconnecting'). Every caller that asks "is this connection healthy?" gets
// `false` for it, and the ones that read false as "zombie" then tear down the
// socket that was about to succeed — the cold-start race where the window-focus
// reconnect killed the mount connect. These pin the third state and the two
// callers that have to honour it.
describe('ConnectionManager — an in-flight connect is not a dead connection', () => {
  // If isConnecting() stops distinguishing a handshake from a dead socket, the
  // focus-driven resetAndReconnect goes back to force-reconnecting a live dial.
  it('reports isConnecting() only while the handshake is in flight', async () => {
    const { manager } = makeManager();
    expect(manager.isConnecting()).toBe(false);

    connectScript.push('hang');
    void manager.connect(CONFIG);

    // The three probes a caller might reach for, on a connection that is fine:
    // only isConnecting() tells the truth about it.
    expect(manager.isConnecting()).toBe(true);
    expect(manager.isConnected()).toBe(false);
    expect(await manager.verifyConnection()).toBe(false);
  });

  it('clears isConnecting() once the handshake lands', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    expect(manager.isConnecting()).toBe(false);
  });

  // The ladder must keep to 'reconnecting'. waitUntilConnected's fail-fast path
  // below is armed only for 'connecting', and it relies on that separation.
  it('is not "connecting" while the reconnect ladder runs', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push('hang');
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(2000);

    expect(manager.isReconnecting()).toBe(true);
    expect(manager.isConnecting()).toBe(false);
  });

  // Regression: ensureConnection() arriving mid-handshake fell through to the
  // ladder, which builds a SECOND client and clobbers the socket the first
  // connect was about to hand over.
  it('ensureConnection waits for an in-flight connect instead of racing it', async () => {
    const { manager, events } = makeManager();
    const connecting = manager.connect(CONFIG);
    const ensuring = manager.ensureConnection(); // fires mid-handshake

    await connecting;

    expect(await ensuring).toBe(true);
    expect(clients).toHaveLength(1); // no competing socket
    expect(countOf(events, 'reconnecting')).toBe(0);
    expect(countOf(events, 'connected')).toBe(1);
  });

  // The failure path must not hold the caller for the full 20s wait: no timer is
  // advanced here, so this can only resolve via the leave-'connecting' shortcut.
  it('ensureConnection reports an in-flight connect that fails, without waiting out the timeout', async () => {
    const { manager } = makeManager();
    connectScript.push(socketError());
    const connecting = manager.connect(CONFIG).catch(() => { /* owned by its caller */ });
    const ensuring = manager.ensureConnection();

    await connecting;

    expect(await ensuring).toBe(false);
    expect(clients).toHaveLength(1);
  });

  // Same shortcut, straight through waitUntilConnected — this is what the
  // resetAndReconnect IPC awaits, and it must answer as soon as the connect it
  // is waiting on has failed.
  it('waitUntilConnected resolves false the moment an in-flight connect fails', async () => {
    const { manager } = makeManager();
    connectScript.push(socketError());
    const connecting = manager.connect(CONFIG).catch(() => { /* owned by its caller */ });

    const waiting = manager.waitUntilConnected(20_000);
    await connecting;

    expect(await waiting).toBe(false);
  });

  // ...but a LADDER keeps trying on its own, so the shortcut must not fire for
  // it: giving up on a failed rung would report "not connected" while the next
  // rung is about to succeed.
  it('waitUntilConnected keeps waiting through a failed ladder rung', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push(socketError()); // rung 1 fails; rung 2 connects
    clients[0].emitSocketEvent('end');

    const waiting = manager.waitUntilConnected(20_000);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await waiting).toBe(true);
  });
});

describe('ConnectionManager — health check', () => {
  it('keeps a healthy connection alive without reconnecting', async () => {
    clientOptions = { noop: 'alive' };
    const { manager, events } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);

    await vi.advanceTimersByTimeAsync(5000);

    expect(clients[0].callCount('noop')).toBe(5);
    expect(countOf(events, 'reconnecting')).toBe(0);
    expect(manager.state).toBe('connected');
  });

  // A single NOOP can queue behind a slow op on the shared IDLE socket; treating
  // that as death re-armed the timers and flapped connected<->reconnecting.
  it('needs THREE consecutive failed probes before it declares the socket dead', async () => {
    clientOptions = { noop: 'throw' };
    const { manager, events } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);

    await vi.advanceTimersByTimeAsync(2000);
    expect(countOf(events, 'reconnecting')).toBe(0); // 2 failures: not yet

    await vi.advanceTimersByTimeAsync(1000);
    expect(countOf(events, 'disconnected')).toBe(1);
    expect(countOf(events, 'reconnecting')).toBe(1);
  });

  it('resets the failure streak as soon as one probe succeeds', async () => {
    clientOptions = { noop: 'throw' };
    const { manager, events } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);

    await vi.advanceTimersByTimeAsync(2000);      // 2 failures
    clients[0].setNoop('alive');
    await vi.advanceTimersByTimeAsync(1000);      // healthy → streak cleared
    clients[0].setNoop('throw');
    await vi.advanceTimersByTimeAsync(2000);      // 2 more failures only

    expect(countOf(events, 'reconnecting')).toBe(0);
  });

  it('counts a NOOP that answers "not alive" as a failed probe', async () => {
    clientOptions = { noop: 'dead' };
    const { manager, events } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);

    await vi.advanceTimersByTimeAsync(3000);

    expect(countOf(events, 'reconnecting')).toBe(1);
  });

  // Overlapping probes pile up on the one socket; a slow NOOP must make the next
  // tick SKIP, not add another in-flight command.
  it('never overlaps probes while one is still in flight', async () => {
    clientOptions = { noop: 'hang' };
    const { manager } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(clients[0].callCount('noop')).toBe(1);
  });

  it('does nothing when the client has no NOOP at all', async () => {
    const { manager, events } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(countOf(events, 'reconnecting')).toBe(0);
  });

  it('stops probing after disconnect()', async () => {
    clientOptions = { noop: 'alive' };
    const { manager } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);
    await vi.advanceTimersByTimeAsync(1000);
    await manager.disconnect();

    await vi.advanceTimersByTimeAsync(10_000);

    expect(clients[0].callCount('noop')).toBe(1);
  });

  it('skips the probe while the manager is not connected', async () => {
    clientOptions = { noop: 'alive' };
    const { manager } = makeManager({ healthCheckInterval: 1000 });
    await manager.connect(CONFIG);
    connectScript.push('hang');
    clients[0].emitSocketEvent('end'); // state leaves 'connected'

    await vi.advanceTimersByTimeAsync(5000);

    expect(clients[0].callCount('noop')).toBe(0);
  });
});

describe('ConnectionManager — verifyConnection', () => {
  it('answers from the NOOP without ever triggering the reconnect ladder', async () => {
    clientOptions = { noop: 'alive' };
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);

    expect(await manager.verifyConnection()).toBe(true);

    clients[0].setNoop('dead');
    expect(await manager.verifyConnection()).toBe(false);
    clients[0].setNoop('throw');
    expect(await manager.verifyConnection()).toBe(false);
    expect(countOf(events, 'reconnecting')).toBe(0); // probe only — never tears down
  });

  it('reports false for a zombie socket that never answers', async () => {
    clientOptions = { noop: 'hang' };
    const { manager } = makeManager();
    await manager.connect(CONFIG);

    const probe = manager.verifyConnection(10_000);
    await vi.advanceTimersByTimeAsync(10_001);

    expect(await probe).toBe(false);
  });

  it('falls back to the socket state when the client has no NOOP, and is false when down', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    expect(await manager.verifyConnection()).toBe(true);

    await manager.disconnect();
    expect(await manager.verifyConnection()).toBe(false);
  });
});

describe('ConnectionManager — forceReconnect', () => {
  // Zombie recovery: the socket looks open but the server dropped it long ago,
  // so the old client must be replaced, not reused, and the UI must be told
  // (the renderer only reacts to 'reconnected').
  it('builds a FRESH client, drops the zombie, and emits reconnected', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    const zombie = clients[0];

    await manager.forceReconnect();

    expect(clients).toHaveLength(2);
    expect(manager.client).toBe(clients[1]);
    expect(manager.client).not.toBe(zombie);
    expect(zombie.callCount('disconnect')).toBe(1);
    expect(zombie.socketListenerCount('end')).toBe(0);
    expect(countOf(events, 'reconnected')).toBe(1);
    expect(manager.state).toBe('connected');

    // The fresh client is unused, so connect() must NOT have discarded it again.
    expect(clients).toHaveLength(2);
  });

  it('is a harmless no-op during the wake race when config is not hydrated yet', async () => {
    const { manager, events } = makeManager();

    await expect(manager.forceReconnect()).resolves.toBeUndefined();

    expect(clients).toHaveLength(1); // only the constructor's client
    expect(events).toEqual([]);
  });

  it('does not wait forever on a zombie whose disconnect never returns', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    clients[0].setDisconnectBehavior('hang');

    const forced = manager.forceReconnect();
    await vi.advanceTimersByTimeAsync(3000); // the 3s cap on the old socket

    await expect(forced).resolves.toBeUndefined();
    expect(manager.state).toBe('connected');
  });

  it('proceeds when the zombie\'s disconnect throws (the socket is unreliable by definition)', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    clients[0].setDisconnectBehavior('throw');

    await expect(manager.forceReconnect()).resolves.toBeUndefined();
    expect(manager.state).toBe('connected');
    expect(clients).toHaveLength(2);
  });

  it('times out (and reports) when the replacement connect also hangs', async () => {
    const { manager } = makeManager();
    await manager.connect(CONFIG);
    connectScript.push('hang');

    const forced = manager.forceReconnect(5000);
    const assertion = expect(forced).rejects.toThrow('forceReconnect: connect timed out');
    await vi.advanceTimersByTimeAsync(5001);
    await assertion;
  });

  it('cancels an in-flight ladder so it cannot clobber the fresh connection', async () => {
    const { manager, events } = makeManager();
    await manager.connect(CONFIG);
    clients[0].emitSocketEvent('end');
    await vi.advanceTimersByTimeAsync(0); // ladder armed, still waiting out its backoff
    expect(manager.isReconnecting()).toBe(true);

    await manager.forceReconnect();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(manager.state).toBe('connected');
    expect(countOf(events, 'reconnected')).toBe(1);
    expect(clients).toHaveLength(2); // ladder never got to build its own client
  });
});

// app.log is attached to bug reports. Breaks: every dropped connection, failed
// reconnect, health check or teardown writes the server's own words there, which
// can name the account, the host or a folder the user made.
describe('ConnectionManager — what a failure writes to the log', () => {
  const worded = (code: string) => Object.assign(new Error(`NO SELECT "Clients/Sentinel" for me@test.local (${code})`), { code });

  it('names a failure by its class and code only', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    const { manager } = makeManager({ healthCheckInterval: 1000, reconnectDelay: 100 });
    try {
      await manager.connect(CONFIG);
      // Health checks that fail until the connection is given up...
      Object.assign(lastClient(), { noop: async () => { throw worded('EHEALTH'); } });
      connectScript.push(worded('ERECONNECT'));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(manager.isConnected()).toBe(true); // ...and the second reconnect got in.
      // A forced reconnect whose teardown fails, a socket error, a failed goodbye.
      Object.assign(lastClient(), { disconnect: async () => { throw worded('EZOMBIE'); } });
      await manager.forceReconnect();
      lastClient().emitSocketEvent('error', worded('ESOCKET'));
      Object.assign(lastClient(), { disconnect: async () => { throw worded('ECLOSE'); } });
      await manager.disconnect();
    } finally {
      logs.stop();
    }
    expect(logs.containing('Sentinel')).toEqual([]);
    expect(logs.containing('me@test.local')).toEqual([]);
    // Not vacuous: each line is there, with the code.
    for (const [line, code] of [
      ['Health check probe failed', 'EHEALTH'], ['Reconnect failed:', 'ERECONNECT'], ['Connection error:', 'ESOCKET'],
      ['forceReconnect: disconnect error', 'EZOMBIE'], ['Disconnect error (ignored)', 'ECLOSE'],
    ]) expect(logs.containing(line).some((written) => written.includes(code)), line).toBe(true);
  });
});
