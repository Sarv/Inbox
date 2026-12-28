import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from '../store/slices/connection-slice-harness';

/**
 * "Still connected?" for the account on screen, with the real connection slice
 * and a stand-in for main. What breaks if this file fails: after a sleep or a
 * network change one failed try leaves the account disconnected until the user
 * clicks something, a network that blocks google.com never connects, or a
 * refresh does nothing and says nothing.
 */

const OFFLINE = { success: false, error: 'The mail server could not be reached.', code: 'NETWORK_UNREACHABLE' };
const REFUSED = { success: false, error: 'The mail server did not accept the sign-in.', code: 'AUTH_REFUSED' };
const TIMED_OUT = { success: false, error: 'The mail server took too long to answer.', code: 'NETWORK_TIMEOUT' };
const cfg = (id: string) => ({ host: `imap.${id}`, username: `${id}@example.com`, port: 993, security: 'ssl' });

/** Main: the connection it holds, whether it still has settings for it, and what its next connects answer. */
const main = {
  connected: true,
  hasConfig: true,
  answers: [] as unknown[],
  onSuspend: () => {}, onResume: () => {}, onUnlock: () => {},
};
let stop: () => void = () => {};
let online = true;
const fetchSpy = vi.fn(async () => { throw new Error('blocked'); });

async function setup(over: Record<string, unknown> = {}) {
  const api = {
    imap: {
      isConnected: vi.fn(async () => ({ success: true, data: main.connected })),
      resetAndReconnect: vi.fn(async (_options?: unknown): Promise<any> => ({ success: true, data: { connected: main.connected } })),
      connect: vi.fn(async (..._args: unknown[]): Promise<any> => {
        const answer = (main.answers.length > 0 ? main.answers.shift() : { success: true }) as { success: boolean };
        if (answer instanceof Error) throw answer;
        main.connected = answer.success;
        return answer;
      }),
      removeSyncProgressListener: vi.fn(), onSyncProgress: vi.fn(),
    },
    accounts: { setActive: vi.fn(async () => ({ success: true })) },
    secureCreds: { set: vi.fn(async () => ({ success: true })) },
    system: {
      onSuspend: (cb: () => void) => { main.onSuspend = cb; },
      onResume: (cb: () => void) => { main.onResume = cb; },
      onUnlock: (cb: () => void) => { main.onUnlock = cb; },
      removeAllListeners: vi.fn(),
    },
  };
  const { state } = await loadConnectionSlice({
    accounts: [account('acct-a', { imapConfig: cfg('acct-a') }), account('acct-b', { imapConfig: cfg('acct-b') })],
    activeAccountId: 'acct-a', imapConfig: cfg('acct-a'),
    connected: true, connectionStatus: 'connected', idleActive: true, idleFolder: 'INBOX',
    syncing: false, syncFailStreak: 0, syncTrouble: false, backgroundSecurityRefusals: {},
    loadFolders: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}), loadQuota: vi.fn(),
    // What the real sync ends with: the push for new mail is running again.
    syncEmails: vi.fn(async () => { state.idleActive = true; }),
    startIdle: vi.fn(async () => { state.idleActive = true; }),
    ensureConnectionAndSync: vi.fn(async () => {}), runBackgroundSyncCycle: vi.fn(async () => {}),
    ...over,
  }, api);
  // The harness's `window` is a bare object; this file needs its events.
  (globalThis as any).window = Object.assign(new EventTarget(), { electronAPI: api });
  const { createConnectionCheck } = await import('../../../../src/services/connection-check');
  const check = createConnectionCheck({
    store: { getState: () => state, setState: (patch: object) => { Object.assign(state, patch); } },
    api: () => api as any,
  });
  stop = check.start();
  return { state, api, check };
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Sleep as main does it: every engine is disconnected and forgets its settings. */
const sleep = () => { main.connected = false; main.hasConfig = false; main.onSuspend(); };
const key = (init: Record<string, unknown>) => {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'r', metaKey: false, ctrlKey: false, ...init });
  document.dispatchEvent(event);
  return event;
};

/** The short notice on screen, if there is one. */
const notice = async () => (await import('../../../../src/store/action-notice')).useActionNoticeStore.getState().notice?.text;

// Compiling the store takes seconds on a busy machine: not on the first test's time.
beforeAll(async () => {
  await import('../../../../src/store/slices/connection-slice');
  await import('../../../../src/services/connection-check');
}, 60_000);
beforeEach(() => {
  vi.useFakeTimers();
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  Object.assign(main, { connected: true, hasConfig: true, answers: [] });
  online = true;
  vi.stubGlobal('navigator', { get onLine() { return online; } });
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('fetch', fetchSpy);
  fetchSpy.mockClear();
});
afterEach(() => { stop(); stop = () => {}; vi.useRealTimers(); teardownStoreEnv(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('after the computer slept', () => {
  // THE fault (sync-4, lifecycle-3, cross-platform-2). Breaks: the first try goes
  // out before the Wi-Fi is up, fails, and nothing tries again.
  it('is connected again within a minute although the first connects fail, and the mail is fetched', async () => {
    const { state, api } = await setup();
    sleep();
    expect(state).toMatchObject({ connected: false, connectionStatus: 'waiting', idleActive: false });
    await tick(3 * 60 * 60_000); // asleep: nothing is dialled in a dark wake
    expect(api.imap.connect).not.toHaveBeenCalled();

    main.answers = [OFFLINE, OFFLINE, TIMED_OUT];
    main.onResume();
    await tick(2_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(1);
    expect(state.connectionStatus).toBe('waiting');
    await tick(3_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(2);
    await tick(10_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(3);
    expect(state.connectionStatus).toBe('waiting');
    await tick(44_999);
    expect(api.imap.connect).toHaveBeenCalledTimes(3);
    await tick(1);
    expect(api.imap.connect).toHaveBeenCalledTimes(4);
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected', idleActive: true });
    expect(state.syncEmails).toHaveBeenCalledOnce();
    // The other accounts are fetched now too, not at their next turn.
    expect(state.runBackgroundSyncCycle).toHaveBeenCalledOnce();
    // The app started these itself, and main is told why they come so soon.
    expect(api.imap.connect.mock.calls[0]).toEqual([cfg('acct-a'), 'acct-a', { automatic: true }]);
    expect(api.imap.resetAndReconnect.mock.calls[0]).toEqual([{ networkChanged: true }]);
  });

  // THE other half. Breaks: a network that blocks google.com keeps the app offline for good.
  it('asks nobody but the account\'s own mail server', async () => {
    const { state } = await setup();
    sleep();
    main.onResume();
    await tick(2_000);
    expect(state.connected).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Breaks: a server that is down for hours is asked every few seconds, or never again.
  it('goes on more slowly when the server stays unreachable', async () => {
    const { state, api } = await setup();
    sleep();
    main.answers = Array.from({ length: 60 }, () => OFFLINE);
    main.onResume();
    await tick(60_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(4);
    await tick(10 * 60_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(9);
    // An earlier timeout's pause is respected again from here on.
    expect(api.imap.resetAndReconnect.mock.calls.at(-1)).toEqual([{}]);
    expect(state.connectionStatus).toBe('waiting');
  });

  // A connect can hang for half a minute on a network that is not up yet. Breaks:
  // the tries missed meanwhile are made up for in one burst.
  it('skips the moments that passed during a slow try', async () => {
    const { state, api } = await setup();
    sleep();
    api.imap.connect.mockImplementationOnce(() => new Promise((resolve) => { setTimeout(() => resolve(TIMED_OUT), 25_000); }));
    main.onResume();
    await tick(59_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(1);
    await tick(1_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(2);
    expect(state.connected).toBe(true);
  });

  // Breaks: a wrong password is dialled four times in a minute after every wake.
  it('stops at a refused sign-in', async () => {
    const { state, api } = await setup();
    sleep();
    main.answers = [REFUSED];
    main.onResume();
    await tick(60_000);
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ needsReauth: true, connectionStatus: 'disconnected' });
    expect(state.runBackgroundSyncCycle).not.toHaveBeenCalled();
  });

  // Breaks: "unlock" arrives while main is still closing the slept connections; the
  // connect it caused is closed again, and the resume that follows is ignored.
  it('starts over at the next wake signal, even while a try is running', async () => {
    const { state, api } = await setup();
    sleep();
    main.onUnlock();
    let finish!: (answer: unknown) => void;
    api.imap.resetAndReconnect.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await tick(2_000);
    main.onResume();
    finish({ success: true, data: { connected: true } });
    main.connected = false;
    main.answers = [OFFLINE];
    await tick(2_000);
    expect(api.imap.connect).toHaveBeenCalledOnce();
    await tick(3_000);
    expect(api.imap.connect).toHaveBeenCalledTimes(2);
    expect(state.connected).toBe(true);
  });

  // Breaks: two tries run at once and close each other's connection.
  it('never runs two tries at once', async () => {
    const { api } = await setup();
    sleep();
    let finish!: (answer: unknown) => void;
    api.imap.resetAndReconnect.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    main.onResume();
    await tick(2_000);
    key({ metaKey: true });
    await tick(1_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledOnce();
    finish(OFFLINE);
    await tick(0);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledTimes(2);
    // The user's refresh replaced the plan: no further try after it got in.
    await tick(60_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledTimes(2);
  });

  it('has nothing left to try once the user\'s refresh got in first', async () => {
    const { api } = await setup();
    sleep();
    main.onResume();
    key({ metaKey: true });
    await tick(60_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledOnce();
  });

  // The connection survived (the screen was only locked). Breaks: every unlock reconnects.
  it('leaves a live connection alone and only looks for new mail', async () => {
    const { state, api } = await setup();
    main.onUnlock();
    await tick(2_000);
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(state.ensureConnectionAndSync).toHaveBeenCalledOnce();
    expect(state.showConnectedMessage).toBe(false);
  });

  // accounts-1: main reconnected by itself. Breaks: the window goes on saying "Disconnected".
  it('shows a connection main already has', async () => {
    const { state } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.onUnlock();
    await tick(2_000);
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
    expect(state.startIdle).toHaveBeenCalledWith('INBOX');
  });

  it('does nothing without an account', async () => {
    const { api } = await setup({ imapConfig: null, accounts: [], activeAccountId: null, connected: false });
    sleep();
    main.onResume();
    window.dispatchEvent(new Event('focus'));
    await tick(5 * 60_000);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
  });
});

describe('when the network changes', () => {
  // "Offline" is a hint, wrong behind some VPNs. Breaks: such a user never connects.
  it('says it waits, still tries now and then, and hurries once the network is back', async () => {
    const { state, api } = await setup();
    online = false;
    main.connected = false;
    main.answers = [OFFLINE];
    window.dispatchEvent(new Event('offline'));
    expect(state.connectionStatus).toBe('waiting');
    await tick(60_000);
    expect(api.imap.connect).not.toHaveBeenCalled();
    await tick(60_000);
    expect(api.imap.connect).toHaveBeenCalledOnce();
    online = true;
    window.dispatchEvent(new Event('online'));
    await tick(2_000);
    expect(state.connected).toBe(true);
  });

  // Breaks: a try planned before the computer slept again goes out in a dark wake.
  it('plans nothing for a computer that went back to sleep', async () => {
    const { api } = await setup();
    sleep();
    main.onResume();
    sleep();
    await tick(10 * 60_000);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
  });

  // Breaks: Power Nap brings the Wi-Fi up, the app connects, and the machine
  // sleeps again with a dead connection counted against the server's limit.
  it('waits for the user while the computer is only half awake', async () => {
    const { api } = await setup();
    sleep();
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await tick(10 * 60_000);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
  });

  // Breaks: the account the user switched to is never tried, or takes the other's result.
  it.each([
    ['refused', REFUSED],
    ['connected', { success: true, data: { connected: true } }],
  ])('goes on with the account on screen when the user switches meanwhile (%s)', async (_name, answer) => {
    const { state, api } = await setup();
    sleep();
    api.imap.resetAndReconnect.mockImplementationOnce(async () => {
      Object.assign(state, { activeAccountId: 'acct-b', imapConfig: cfg('acct-b') });
      return answer;
    });
    main.onResume();
    await tick(2_000);
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(state).toMatchObject({ needsReauth: false, connected: false });
    await tick(3_000);
    expect(api.imap.connect).toHaveBeenCalledExactlyOnceWith(cfg('acct-b'), 'acct-b', { automatic: true });
  });

  it('leaves the screen alone when the switch happens during the connect', async () => {
    const { state, api } = await setup();
    sleep();
    api.imap.connect.mockImplementationOnce(async () => {
      Object.assign(state, { activeAccountId: 'acct-b', imapConfig: cfg('acct-b'), connected: true, connectionStatus: 'connected' });
      return OFFLINE;
    });
    main.onResume();
    await tick(2_000);
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
  });
});

describe('why there is no connection', () => {
  it.each([
    ['the network is down', OFFLINE, 'waiting'],
    ['main is holding it back (no reason given)', { success: false, error: 'Connection paused' }, 'waiting'],
    ['the server answers and says no', { success: false, error: 'x', code: 'RATE_LIMITED' }, 'disconnected'],
    ['the call to main itself failed', new Error('no handler'), 'waiting'],
  ])('%s', async (_name, answer, shown) => {
    const { state } = await setup();
    sleep();
    main.answers = [answer];
    main.onResume();
    await tick(2_000);
    expect(state.connectionStatus).toBe(shown);
  });

  // Main tried on the connection it has and failed. Breaks: it is dialled twice each time.
  it('does not dial again when main has just tried', async () => {
    const { state, api } = await setup();
    api.imap.resetAndReconnect.mockResolvedValue(TIMED_OUT);
    main.connected = false;
    main.onUnlock();
    await tick(2_000);
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(state.connectionStatus).toBe('waiting');
  });
});

describe('the regular check', () => {
  // Breaks: with ONE account nothing ever asked again; a drop nobody noticed lasts for hours.
  it('reconnects a single account that lost its connection unnoticed', async () => {
    const { state, api } = await setup();
    state.accounts = [state.accounts[0]];
    main.connected = false;
    await tick(2 * 60_000 - 1);
    expect(api.imap.connect).not.toHaveBeenCalled();
    await tick(1);
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state.connected).toBe(true);
    // Its own turn: an earlier timeout's pause is respected.
    expect(api.imap.resetAndReconnect).toHaveBeenCalledExactlyOnceWith({});
  });

  it('costs a healthy account nothing but the question', async () => {
    const { state, api } = await setup();
    await tick(10 * 60_000);
    expect(api.imap.isConnected).toHaveBeenCalledTimes(5);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
    expect(state.ensureConnectionAndSync).not.toHaveBeenCalled();
  });

  it('shows a connection the window did not know of', async () => {
    const { state } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    await tick(2 * 60_000);
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
    expect(state.ensureConnectionAndSync).toHaveBeenCalledOnce();
  });

  // Breaks: listening for new mail failed to start once, and no mail comes until a restart.
  it('fetches mail and listens again when nothing announces new mail', async () => {
    const { state } = await setup({ idleActive: false });
    await tick(2 * 60_000);
    expect(state.ensureConnectionAndSync).toHaveBeenCalledOnce();
    expect(state.startIdle).toHaveBeenCalledExactlyOnceWith('INBOX');
  });

  // After main's pause for a refused sign-in has passed, somebody has to ask again.
  it('asks again for a refused sign-in, and leaves the rest to main\'s pause', async () => {
    const { state, api } = await setup({ connected: false, connectionStatus: 'disconnected', needsReauth: true });
    main.connected = false;
    main.answers = [REFUSED];
    await tick(2 * 60_000);
    expect(api.imap.connect.mock.calls).toEqual([[cfg('acct-a'), 'acct-a', { automatic: true }]]);
    expect(state.needsReauth).toBe(true);
    await tick(2 * 60_000);
    expect(state).toMatchObject({ connected: true, needsReauth: false });
  });

  // CASA: a refused certificate stays refused until the user changes a setting.
  it.each([
    ['a security refusal stands', { connectionSecurityIssue: 'not trusted', connected: false }],
    ['a sync is running', { syncing: true }],
  ])('stays out of the way while %s', async (_name, over) => {
    const { api } = await setup(over);
    main.connected = false;
    await tick(10 * 60_000);
    expect(api.imap.isConnected).not.toHaveBeenCalled();
    expect(api.imap.connect).not.toHaveBeenCalled();
  });

  it('drops its answer when the user switched while main was asked', async () => {
    const { state, api } = await setup({ connected: false, connectionStatus: 'reconnecting' });
    api.imap.isConnected.mockImplementationOnce(async () => { state.activeAccountId = 'acct-b'; return { success: true, data: true }; });
    await tick(2 * 60_000);
    expect(state.connectionStatus).toBe('reconnecting');
  });

  // Main's own tries are seconds apart at first. Breaks: the check puts a single
  // dial in their place, and after a short outage nothing is tried for two minutes.
  it('leaves main to it while main is reconnecting', async () => {
    const { state, api } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    api.imap.resetAndReconnect.mockResolvedValue({ success: true, data: { connected: false, reconnecting: true } });
    await tick(2 * 60_000);
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(state.connectionStatus).toBe('reconnecting');
    state.handleDisconnection(true); // no network: that is still the reason
    await tick(2 * 60_000);
    expect(state.connectionStatus).toBe('waiting');
  });

  // Main cannot be asked: that is no proof of a connection.
  it('tries when main does not answer', async () => {
    const { api } = await setup();
    api.imap.isConnected.mockRejectedValue(new Error('gone'));
    await tick(2 * 60_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledOnce();
  });
});

describe('coming back to the window', () => {
  // Breaks: every alt-tab probes (and briefly breaks) the live connection.
  it('leaves a proven-alive connection alone', async () => {
    const { api } = await setup();
    window.dispatchEvent(new Event('focus'));
    await tick(5_000);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
  });

  it('checks a doubtful one, once per 30 seconds, for focus and tab changes together', async () => {
    const { api } = await setup({ idleActive: false });
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(2_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledExactlyOnceWith({});
    window.dispatchEvent(new Event('focus'));
    await tick(10_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledOnce();
    await tick(20_000);
    // A tab going out of sight is not somebody coming back.
    Object.assign(document, { visibilityState: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(2_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('focus'));
    await tick(2_000);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledTimes(2);
  });
});

describe('a manual refresh', () => {
  // Breaks: Cmd/Ctrl+R while disconnected is swallowed by a pause or a probe, with nothing shown.
  it.each([['metaKey'], ['ctrlKey']])('really tries at once and shows that it connected (%s)', async (modifier) => {
    const { state, api } = await setup({ connected: false, connectionStatus: 'waiting', idleActive: false });
    main.connected = false;
    const event = key({ [modifier]: true });
    expect(event.defaultPrevented).toBe(true);
    expect(state.connectionStatus).toBe('reconnecting');
    await tick(0);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledExactlyOnceWith({ manual: true });
    // The user's own try: main does not hold it back for an earlier refusal.
    expect(api.imap.connect.mock.calls).toEqual([[cfg('acct-a'), 'acct-a']]);
    expect(state.connectionStatus).toBe('connected');
  });

  it('shows that it did not connect', async () => {
    const { state } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    main.answers = [REFUSED, { success: false, error: 'paused' }, OFFLINE];
    key({ metaKey: true });
    await tick(0);
    expect(state).toMatchObject({ connectionStatus: 'disconnected', needsReauth: true });
    key({ metaKey: true });
    await tick(0);
    expect(state.connectionStatus).toBe('disconnected');
    key({ metaKey: true });
    await tick(0);
    expect(state.connectionStatus).toBe('waiting');
  });

  // Breaks: the connection is up, the sync the user asked for fails, and nothing says so.
  it('shows a sync that failed on a live connection', async () => {
    const { state } = await setup();
    state.ensureConnectionAndSync.mockImplementation(async () => { state.syncFailStreak += 1; });
    key({ ctrlKey: true });
    await tick(0);
    expect(state.syncTrouble).toBe(true);
  });

  it('says nothing about trouble when it worked', async () => {
    const { state } = await setup({ syncFailStreak: 1 });
    key({ ctrlKey: true });
    await tick(0);
    expect(state.syncTrouble).toBe(false);
  });

  // Every key event was one more sign-in. Breaks: Cmd/Ctrl+R held for two seconds
  // sends a password the server refuses 46 times, and the mailbox is locked.
  it('is one try however long the key is held', async () => {
    const { state, api } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    main.answers = Array.from({ length: 60 }, () => REFUSED);
    key({ metaKey: true });
    for (let i = 0; i < 45; i++) {
      await tick(33);
      // Still ours to swallow: the window must not reload.
      expect(key({ metaKey: true, repeat: true }).defaultPrevented).toBe(true);
    }
    await tick(1_000);
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state.needsReauth).toBe(true);
  });

  // Breaks: five impatient presses reconnect and sync five times, one after another.
  it('is one try for presses that come while it runs, and a new one after it', async () => {
    const { state, api, check } = await setup();
    let finish!: (answer: unknown) => void;
    api.imap.resetAndReconnect.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    for (let i = 0; i < 5; i++) key({ ctrlKey: true });
    const joined = check.refresh();
    await tick(500);
    finish({ success: true, data: { connected: true } });
    await joined;
    expect(api.imap.resetAndReconnect).toHaveBeenCalledOnce();
    expect(state.ensureConnectionAndSync).toHaveBeenCalledOnce();
    key({ ctrlKey: true });
    await tick(0);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledTimes(2);
  });

  // Breaks: the refresh of the account the user has just opened is swallowed by the
  // one still running for the account before it.
  it('is a try of its own for another account', async () => {
    const { state, api } = await setup();
    let finish!: (answer: unknown) => void;
    api.imap.resetAndReconnect.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    key({ ctrlKey: true });
    await tick(0);
    Object.assign(state, { activeAccountId: 'acct-b', imapConfig: cfg('acct-b') });
    key({ ctrlKey: true });
    finish(TIMED_OUT);
    await tick(0);
    expect(api.imap.resetAndReconnect).toHaveBeenCalledTimes(2);
    expect(state.ensureConnectionAndSync).toHaveBeenCalledOnce();
  });

  // THE fault (LT-103). Breaks: Cmd/Ctrl+R with the server down shows nothing at all:
  // no notice, and an old list that looks fresh.
  it('says that nothing new was fetched when the server cannot be reached', async () => {
    const { check } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    main.answers = [OFFLINE];
    await check.refresh();
    expect(await notice()).toBe('Not connected to the mail server, so nothing new was fetched.');
  });

  // Breaks: a notice about the network over a rejected password, or over mail that has just arrived.
  it.each([['it worked', [{ success: true }]], ['the password was refused', [REFUSED]]])('says no such thing when %s', async (_name, answers) => {
    const { check } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    main.answers = [...answers];
    await check.refresh();
    expect(await notice()).toBeUndefined();
  });

  // Breaks: the account the user has just opened is told that it is not connected.
  it('says no such thing over another account', async () => {
    const { state, api, check } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    api.imap.connect.mockImplementationOnce(async () => { Object.assign(state, { activeAccountId: 'acct-b' }); return OFFLINE; });
    await check.refresh();
    expect(await notice()).toBeUndefined();
  });

  // THE fault (LT-044). Breaks: after the window lost its saved data the key does
  // nothing, because only the account's own row has its settings.
  it('uses the settings of the account on screen when the current ones are missing', async () => {
    const { state, api, check } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false, imapConfig: null });
    main.connected = false;
    await check.refresh();
    expect(api.imap.connect.mock.calls).toEqual([[cfg('acct-a'), 'acct-a']]);
    expect(state).toMatchObject({ connected: true, imapConfig: cfg('acct-a') });
  });

  it('says that there is no account to connect', async () => {
    const { api, check } = await setup({ accounts: [], activeAccountId: null, imapConfig: null, connected: false, connectionStatus: 'disconnected' });
    await check.refresh();
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
    expect(await notice()).toBe('There is no account to connect. Add an account first.');
  });

  it('is only that key', async () => {
    const { api } = await setup({ accounts: [], activeAccountId: null, imapConfig: null });
    expect(key({}).defaultPrevented).toBe(false);
    expect(key({ metaKey: true, key: 'e' }).defaultPrevented).toBe(false);
    key({ metaKey: true });
    await tick(0);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
  });
});

// An automatic try leaves "Disconnected" and its Reconnect button on screen while
// it dials, for up to 25 seconds against a server that does not answer.
describe('Reconnect while an automatic try is dialling', () => {
  const dialling = async () => {
    const made = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    let answer!: (value: unknown) => void;
    made.api.imap.connect.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await tick(2 * 60_000);
    expect(made.api.imap.connect).toHaveBeenCalledOnce();
    expect(made.state.connectionStatus).toBe('disconnected');
    const clicked = made.state.reconnect() as Promise<void>;
    expect(made.state.connectionStatus).toBe('reconnecting');
    await tick(5_000);
    // THE fault: a second dial at once, which main answered "success" to without a connection.
    expect(made.api.imap.connect).toHaveBeenCalledOnce();
    return { ...made, clicked, answer };
  };

  it('tries once more for the user when that one fails, and says "Reconnecting" until it knows', async () => {
    const { state, api, clicked, answer } = await dialling();
    let second!: (value: unknown) => void;
    api.imap.connect.mockImplementationOnce(() => new Promise((resolve) => { second = resolve; }));
    answer(TIMED_OUT);
    await tick(1);
    expect(api.imap.connect).toHaveBeenCalledTimes(2);
    expect(api.imap.connect.mock.calls[1]).toEqual([cfg('acct-a'), 'acct-a']);
    expect(state).toMatchObject({ connected: false, connectionStatus: 'reconnecting' });
    second({ success: true });
    await clicked;
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
  });

  it('is done when that one gets in', async () => {
    const { state, api, clicked, answer } = await dialling();
    main.connected = true;
    answer({ success: true });
    await clicked;
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
  });

  it.each([['fails', TIMED_OUT], ['gets in', { success: true }]])('leaves the account the user opened meanwhile alone when it %s', async (_name, outcome) => {
    const { state, api, clicked, answer } = await dialling();
    Object.assign(state, { activeAccountId: 'acct-b', imapConfig: cfg('acct-b'), connected: false, connectionStatus: 'waiting' });
    answer(outcome);
    await tick(1);
    await clicked;
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ activeAccountId: 'acct-b', connected: false, connectionStatus: 'waiting' });
  });

  // The same when the switch lands just before the second try. Breaks: the account
  // just opened says "Reconnecting" for a try with the other one's sign-in.
  it('does not go on to its own try for an account no longer on screen', async () => {
    const { state, api, clicked, answer } = await dialling();
    answer(TIMED_OUT);
    // No timer runs yet: the click's own try waits for the next one.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(state.connectionStatus).toBe('disconnected'); // how the automatic one ended
    Object.assign(state, { activeAccountId: 'acct-b', imapConfig: cfg('acct-b'), connected: true, connectionStatus: 'connected' });
    await tick(1);
    await clicked;
    expect(api.imap.connect).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
  });
});

describe('what App reports to it', () => {
  // Breaks: the drop at sleep is shown seconds after the wake already reconnected.
  it('shows a drop only while main has no connection', async () => {
    const { state, check } = await setup();
    await check.confirmDrop(false, 'acct-a');
    await check.confirmDrop(true, 'acct-a');
    expect(state.connectionStatus).toBe('connected');
    main.connected = false;
    await check.confirmDrop(true, 'acct-a');
    expect(state.connectionStatus).toBe('reconnecting');
    await check.confirmDrop(false, 'acct-a');
    expect(state).toMatchObject({ connectionStatus: 'disconnected', connected: false });
    state.handleDisconnection(true);
    await check.confirmDrop(true, 'acct-a');
    await check.confirmDrop(false, 'acct-a');
    expect(state.connectionStatus).toBe('waiting');
  });

  // A drop waits eight seconds before it is shown. Breaks: the account opened in
  // that time, still connecting, is shown as "Disconnected" for the other one's drop.
  it('says nothing of a drop once another account is on screen', async () => {
    const { state, api, check } = await setup({ activeAccountId: 'acct-b', connected: false, connectionStatus: 'reconnecting' });
    main.connected = false;
    await check.confirmDrop(false, 'acct-a');
    expect(state.connectionStatus).toBe('reconnecting');
    // The same when the switch lands while main is being asked.
    api.imap.isConnected.mockImplementationOnce(async () => { state.activeAccountId = 'acct-a'; return { success: true, data: false }; });
    await check.confirmDrop(false, 'acct-b');
    expect(state.connectionStatus).toBe('reconnecting');
  });

  // THE faults of the status bar (S7-17, R-36). Breaks: every failed try starts
  // the eight seconds again, and the bar says "Live" for half a minute after
  // the server has gone.
  it('shows a drop eight seconds after the first report, however many follow', async () => {
    const { state, check } = await setup();
    main.connected = false;
    check.dropped(false);
    for (let i = 0; i < 3; i++) {
      check.dropped(true);
      await tick(2_500);
    }
    expect(state.connectionStatus).toBe('connected');
    await tick(500);
    expect(state.connectionStatus).toBe('reconnecting'); // the newest report
    check.dropped(false); // main has given up for now
    await tick(8_000);
    expect(state).toMatchObject({ connectionStatus: 'disconnected', connected: false });
  });

  // Breaks: a flapping server makes the bar blink; or main's own recovery after
  // an outage (or a start without a server) shows "Live" over an old list.
  it('shows nothing of a blip, and fetches the mail after a real outage', async () => {
    const { state, api, check } = await setup();
    main.connected = false;
    check.dropped(true);
    await tick(7_000);
    check.recovered();
    await tick(10_000);
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
    expect(state.ensureConnectionAndSync).not.toHaveBeenCalled();

    check.dropped(true);
    await tick(8_000);
    expect(state.connectionStatus).toBe('reconnecting');
    main.connected = true;
    check.recovered();
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected' });
    expect(state.ensureConnectionAndSync).toHaveBeenCalledOnce();
    // Its progress is heard: no connect of the window's own may have asked for it.
    expect(api.imap.onSyncProgress).toHaveBeenCalledTimes(2);
  });

  // S7-04. Breaks: "Password rejected" turns into "Reconnecting…" eight seconds
  // after the drop and stays so, although nothing is being tried.
  it('says a refusal at once, and keeps saying it', async () => {
    for (const why of [{ needsReauth: true }, { connectionSecurityIssue: 'not trusted', connectionSecurityCode: 'CERTIFICATE_UNTRUSTED' }]) {
      const { state, check } = await setup();
      main.connected = false;
      check.dropped(true);
      await tick(2_000);
      check.refused(why as never);
      expect(state).toMatchObject({ connected: false, connectionStatus: 'disconnected', ...why });
      check.dropped(true); // a late report
      await tick(20_000);
      expect(state.connectionStatus).toBe('disconnected');
      stop();
    }
  });

  // Breaks: the wait of the drop that ended in a refusal goes on, and the first
  // blip after the user has signed in again is shown at once.
  it('starts the wait over after a refusal', async () => {
    const { state, check } = await setup();
    main.connected = false;
    check.dropped(true);
    await tick(2_000);
    check.refused({ needsReauth: true });
    Object.assign(state, { needsReauth: false, connected: true, connectionStatus: 'connected' }); // signed in again
    await tick(3_000);
    check.dropped(true);
    await tick(7_000);
    expect(state.connectionStatus).toBe('connected');
    await tick(1_000);
    expect(state.connectionStatus).toBe('reconnecting');
  });

  // Breaks: the drop of the account the user left is counted for the one just opened.
  it('starts the wait over for another account', async () => {
    const { state, check } = await setup();
    main.connected = false;
    check.dropped(true);
    await tick(5_000);
    Object.assign(state, { activeAccountId: 'acct-b', imapConfig: cfg('acct-b') });
    check.dropped(true);
    await tick(5_000);
    expect(state.connectionStatus).toBe('connected');
    await tick(3_000);
    expect(state.connectionStatus).toBe('reconnecting');
    check.dropped(true);
    stop();
    main.connected = true;
    state.connectionStatus = 'connected';
    main.connected = false;
    await tick(20_000);
    expect(state.connectionStatus).toBe('connected'); // the window is gone
  });

  // Breaks: started at login before the Wi-Fi, the app stays disconnected for minutes.
  it('keeps trying after a start without a network, not after a refusal', async () => {
    const { state, api, check } = await setup({ connected: false, connectionStatus: 'disconnected', idleActive: false });
    main.connected = false;
    check.startFailed(Object.assign(new Error('x'), { code: 'AUTH_REFUSED' }), 'acct-a');
    check.startFailed(Object.assign(new Error('x'), { code: 'RATE_LIMITED' }), 'acct-a');
    await tick(30_000);
    expect(api.imap.connect).not.toHaveBeenCalled();
    expect(state.connectionStatus).toBe('disconnected');
    check.startFailed(Object.assign(new Error('x'), { code: 'NETWORK_UNREACHABLE' }), 'acct-a');
    expect(state.connectionStatus).toBe('waiting');
    await tick(2_000);
    expect(state.connected).toBe(true);
  });

  // The start-up connect can take 25 seconds to fail. Breaks: the account the user
  // opened meanwhile, connected and well, is shown as "Disconnected" for two minutes.
  it('says nothing of a start that failed for an account no longer on screen', async () => {
    const { state, api, check } = await setup({ activeAccountId: 'acct-b', imapConfig: cfg('acct-b') });
    for (const code of ['NETWORK_TIMEOUT', 'NETWORK_UNREACHABLE']) check.startFailed(Object.assign(new Error('x'), { code }), 'acct-a');
    expect(state).toMatchObject({ connected: true, connectionStatus: 'connected', idleActive: true });
    await tick(60_000);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
  });

  // Breaks: the user signed in again in the browser and mail still waits for the next check.
  describe('an account that signed in again in the browser', () => {
    const browser = (id: string) => account(id, { imapConfig: { ...cfg(id), authMethod: 'oauth2', oauthProvider: 'gmail' } });
    const setupBrowser = async (over: Record<string, unknown> = {}) => {
      const made = await setup({
        accounts: [browser('acct-a'), browser('acct-b')], deletingAccountIds: [],
        connected: false, connectionStatus: 'disconnected', needsReauth: true, ...over,
      });
      main.connected = false;
      const again = async (id: string, provider = 'gmail') => {
        const { email } = made.state.accounts.find((a: { id: string }) => a.id === id);
        made.check.signedInAgain({ provider, email: email.toUpperCase() });
        await tick(0);
      };
      return { ...made, again };
    };

    it('connects at once when it is on screen', async () => {
      const { state, again } = await setupBrowser();
      await again('acct-a');
      expect(state).toMatchObject({ connected: true, needsReauth: false });
      expect(state.runBackgroundSyncCycle).not.toHaveBeenCalled();
    });

    it('is fetched at once when it is not, and leaves the one on screen alone', async () => {
      const { state, api, again } = await setupBrowser();
      await again('acct-b');
      expect(state.runBackgroundSyncCycle).toHaveBeenCalledOnce();
      expect(api.imap.connect).not.toHaveBeenCalled();
      expect(state.needsReauth).toBe(true);
    });

    // Breaks: removing a mailbox, which ends its session, connects it once more.
    it('does nothing while it is being removed, connected, or not one of ours', async () => {
      const removing = await setupBrowser({ deletingAccountIds: ['acct-a'] });
      await removing.again('acct-a');
      await removing.again('acct-b', 'microsoft');
      expect(removing.api.imap.connect).not.toHaveBeenCalled();
      expect(removing.state.runBackgroundSyncCycle).not.toHaveBeenCalled();
      stop();
      const fine = await setupBrowser({ needsReauth: false });
      await fine.again('acct-a');
      expect(fine.api.imap.connect).not.toHaveBeenCalled();
    });
  });

  // Breaks: app.log says "no connection yet: object" for every failure, so a bug
  // report does not tell an outage from a refused password.
  it('logs which failure it was', async () => {
    const { api } = await setup();
    const lines = () => vi.mocked(console.log).mock.calls.map((call) => String(call[0])).filter((line) => line.includes('no connection yet'));
    api.imap.resetAndReconnect.mockResolvedValueOnce(TIMED_OUT).mockResolvedValueOnce({ success: false, error: 'Something else.' }).mockRejectedValueOnce(Object.assign(new Error('the bridge is gone, imap.acct-a'), { code: 'EPIPE' }));
    main.connected = false;
    main.onResume();
    await tick(20_000);
    expect(lines().map((line) => line.replace(/^.*no connection yet: /, ''))).toEqual(['NETWORK_TIMEOUT', 'no code given', 'EPIPE']);
  });

  it('stops everything when the window goes away', async () => {
    const { api } = await setup({ idleActive: false });
    window.dispatchEvent(new Event('focus'));
    main.onUnlock();
    stop();
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    key({ metaKey: true });
    await tick(10 * 60_000);
    expect(api.imap.resetAndReconnect).not.toHaveBeenCalled();
    expect(api.imap.isConnected).not.toHaveBeenCalled();
    expect(api.system.removeAllListeners).toHaveBeenCalledOnce();
  });
});
