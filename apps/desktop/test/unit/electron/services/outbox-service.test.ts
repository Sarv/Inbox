import type { AppendSentFn, SendFn } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';


/**
 * Outbox wiring (the SendQueue itself lives in @sarvinbox/core). What this module
 * owns, and what is pinned here:
 *   - the singleton is bound to the ACTIVE account's storage + SMTP client, and
 *     recovers persisted sends (loadFromStorage) BEFORE the first drain,
 *   - a per-account queue tags every send/append with its accountId so a
 *     cross-account send persists and drains against the right DB/SMTP,
 *   - drains never throw at the caller (they log), and every drain pokes the
 *     renderer so the badge updates without polling,
 *   - a one-shot timer wakes ON the earliest due time, so a send scheduled for
 *     13:08 goes out at 13:08 rather than whenever the 60s interval next fires,
 *   - stopOutbox cancels both timers.
 */

const h = vi.hoisted(() => {
  interface QueueRecord {
    initCalls: Array<{
      storage: unknown;
      sendFn: (opts: Record<string, unknown>, hooks?: { onHandedOver: () => void }) => Promise<unknown>;
      appendSentFn?: (raw: unknown, mid: unknown, opts: Record<string, unknown>) => Promise<unknown>;
      isConnected: () => boolean;
      onGivenUp?: () => void;
      onPartlyRefused?: () => void;
      onMaybeSent?: () => void;
      onAttemptStarted?: () => void;
      newMessageId?: (opts: Record<string, unknown>) => string;
    }>;
    events: string[];
    /** `events.length` at each wake-up of the sends that waited for the server. */
    wokenAt: number[];
    /** How often it was told that the window is closed. */
    windowsGone: number;
    loadRejects: boolean;
    processRejects: boolean;
    result: { sent: number; queued: number; failed: number };
  }

  const queues: QueueRecord[] = [];
  const state = {
    storage: null as unknown,
    /** Rows the active storage reports, for the due-time wake-up timer. */
    sends: [] as Array<Record<string, unknown>>,
    sendsThrow: false,
    storageFor: new Map<string, unknown>(),
    /** The account the ACTIVE storage belongs to (null: the pre-account slot). */
    activeId: null as string | null,
    smtpConnected: false,
    smtpClient: true,
    smtpConnectedFor: new Map<string, boolean>(),
    window: null as { sent: string[]; sendThrows: boolean } | null,
    /** What Electron says of the network link; null: no such API. */
    online: null as boolean | null,
    /** System notices shown. */
    notices: [] as Array<{ title: string; body: string }>,
    noticesSupported: true,
    noticeThrows: false,
    noticeClick: null as (() => void) | null,
    told: [] as unknown[],
    sendCalls: [] as Array<Record<string, unknown>>,
    appendCalls: [] as Array<Record<string, unknown>>,
  };

  class FakeSendQueue {
    record: QueueRecord = {
      initCalls: [],
      events: [],
      wokenAt: [],
      windowsGone: 0,
      loadRejects: false,
      processRejects: false,
      result: { sent: 0, queued: 0, failed: 0 },
    };
    constructor() { queues.push(this.record); }
    initialize(opts: QueueRecord['initCalls'][number]): void {
      this.record.initCalls.push(opts);
      this.record.events.push('initialize');
    }
    isInitialized(): boolean {
      return this.record.initCalls.length > 0;
    }
    async loadFromStorage(): Promise<void> {
      this.record.events.push('load');
      if (this.record.loadRejects) throw new Error('load failed');
    }
    windowGone(): void { this.record.windowsGone += 1; }
    async wakeUnreached(): Promise<void> {
      this.record.wokenAt.push(this.record.events.length);
    }
    async processQueue(): Promise<{ sent: number; queued: number; failed: number }> {
      this.record.events.push('process');
      if (this.record.processRejects) throw new Error('drain failed');
      return this.record.result;
    }
  }

  return { queues, state, FakeSendQueue };
});

vi.mock('@sarvinbox/core', async () => ({
  // The real log helpers (see the helper): product log lines go through them.
  ...(await import('../../../helpers/core-log-helpers')),
  SendQueue: h.FakeSendQueue,
  // The REAL due-time helper: the wake-up timer's whole job is to honour it, so
  // a stub here would make these tests agree with themselves and nothing else.
  nextDrainDelayMs: (await import('@sarvinbox/core/send-status')).nextDrainDelayMs,
  createLogger: () => ({
    info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {},
  }),
}));

vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.state.storage,
  getStorageFor: (id: string) => h.state.storageFor.get(id) ?? null,
  // Every open account runtime (the outbox drains and wakes for each).
  getAllAccountRuntimes: () => [...h.state.storageFor.entries()].map(([id, storage]) => [id, { storage }]),
  getCurrentAccountId: () => h.state.activeId,
  getAccountIdForStorage: (storage: unknown) => {
    for (const [id, owned] of h.state.storageFor) if (owned === storage) return id;
    return storage === h.state.storage ? h.state.activeId : null;
  },
  getSmtpClient: () => (h.state.smtpClient ? { isConnected: () => h.state.smtpConnected } : null),
  getSmtpClientFor: (id: string) =>
    h.state.smtpConnectedFor.has(id)
      ? { isConnected: () => h.state.smtpConnectedFor.get(id)! }
      : null,
  sendToWindow: (channel: string, detail: unknown) => { h.state.window?.sent.push(channel); h.state.told.push(detail); return true; },
  getMainWindow: () =>
    h.state.window
      ? {
          webContents: {
            send: (channel: string) => {
              if (h.state.window!.sendThrows) throw new Error('window gone');
              h.state.window!.sent.push(channel);
            },
          },
        }
      : null,
}));

vi.mock('electron', () => ({
  net: { isOnline: () => h.state.online },
  Notification: class {
    static isSupported() { return h.state.noticesSupported; }
    constructor(private options: { title: string; body: string }) {
      if (h.state.noticeThrows) throw new Error('no notification server');
    }
    on(_event: 'click', clicked: () => void) { h.state.noticeClick = clicked; }
    show() { h.state.notices.push(this.options); }
  },
}));

const focusWindow = vi.hoisted(() => vi.fn());
vi.mock('../../../../electron/utils/window-focus', () => ({ restoreAndFocusWindow: focusWindow }));
vi.mock('../../../../electron/services/notification-service', () => ({ notificationShouldBeSilent: () => true }));

type Service = typeof import('../../../../electron/services/outbox-service');

/** Fresh module — the singleton queue and drain timer are module state. */
const load = async (): Promise<Service> => {
  vi.resetModules();
  return import('../../../../electron/services/outbox-service');
};

// Cast through `unknown`: the fakes only need the shape the service passes on,
// not the full SMTP payload types.
const sendFn = (async (opts: Record<string, unknown>) => {
  h.state.sendCalls.push(opts);
  return { messageId: 'mid-1' };
}) as unknown as SendFn;

const appendSentFn = (async (raw: unknown, mid: unknown, opts: Record<string, unknown>) => {
  h.state.appendCalls.push({ raw, mid, ...opts });
}) as unknown as AppendSentFn;

beforeEach(() => {
  vi.useFakeTimers();
  h.queues.length = 0;
  vi.setSystemTime(new Date('2026-09-27T12:00:00Z'));
  h.state.sends = [];
  h.state.sendsThrow = false;
  h.state.storage = {
    tag: 'active-db',
    getAllSends: async () => {
      if (h.state.sendsThrow) throw new Error('storage gone');
      return h.state.sends;
    },
  };
  h.state.storageFor.clear();
  h.state.activeId = null;
  h.state.smtpConnected = false;
  h.state.smtpClient = true;
  h.state.smtpConnectedFor.clear();
  h.state.window = { sent: [], sendThrows: false };
  h.state.told.length = 0;
  h.state.sendCalls.length = 0;
  h.state.appendCalls.length = 0;
  Object.assign(h.state, { online: null, notices: [], noticesSupported: true, noticeThrows: false, noticeClick: null });
  focusWindow.mockClear();
});

afterEach(() => { vi.useRealTimers(); });

describe('getOutboxQueue', () => {
  it('lazily creates exactly ONE queue and reuses it', async () => {
    const svc = await load();
    const first = svc.getOutboxQueue();
    expect(svc.getOutboxQueue()).toBe(first);
    expect(h.queues).toHaveLength(1);
  });
});

describe('initOutbox', () => {
  it('wires storage + SMTP, recovers persisted sends, then drains', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn, appendSentFn });
    await vi.advanceTimersByTimeAsync(0);

    const [q] = h.queues;
    expect(q.events).toEqual(['initialize', 'load', 'process']);
    expect(q.initCalls[0].storage).toBe(h.state.storage);
    // Changed deliberately: the active account's queue is that account's own
    // queue now, so its send path and Sent-append are wrapped to name the
    // account (see "TAGS …" below); before an account exists, nothing is added.
    await q.initCalls[0].appendSentFn!('raw', 'mid', { folder: 'Sent' });
    expect(h.state.appendCalls).toEqual([{ raw: 'raw', mid: 'mid', folder: 'Sent' }]);
  });

  it('reports SMTP connectivity live through the injected predicate', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    const { isConnected } = h.queues[0].initCalls[0];
    expect(isConnected()).toBe(false);
    h.state.smtpConnected = true;
    expect(isConnected()).toBe(true);
    h.state.smtpClient = false; // no client at all
    expect(isConnected()).toBe(false);
  });

  it('leaves appendSentFn undefined when none is injected', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    expect(h.queues[0].initCalls[0].appendSentFn).toBeUndefined();
  });

  // Changed deliberately (lifecycle-4): this used to pin that the TIMER was
  // skipped too, for the rest of the session.
  it('wires nothing, and drains nothing, while no mailbox is open', async () => {
    h.state.storage = null;
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.queues).toHaveLength(0);
  });

  // Regression (lifecycle-4): on the first run after an install no account
  // exists when the app starts. The timer never ran in that session, so a
  // message scheduled in it did not leave until the app was opened again.
  it('drains the first account added in this session, though none was open at start-up', async () => {
    const added = h.state.storage;
    h.state.storage = null;
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(30_000);

    h.state.storage = added; // the user adds the account
    h.state.activeId = 'acct-a';
    h.state.storageFor.set('acct-a', added);
    h.state.smtpConnected = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.queues[0]!.events).toContain('process');
    await h.queues[0]!.initCalls[0]!.sendFn({ to: 'x@y.com' });
    expect(h.state.sendCalls[0]).toEqual({ to: 'x@y.com', accountId: 'acct-a' });
  });

  it('drains periodically as a retry backstop', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const [q] = h.queues;
    const before = q.events.filter((e) => e === 'process').length;

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(q.events.filter((e) => e === 'process').length).toBe(before + 2);
  });

  it('a failed initial load/drain is logged, not thrown', async () => {
    const svc = await load();
    const q = svc.getOutboxQueue();
    (q as unknown as { record: { loadRejects: boolean } }).record.loadRejects = true;
    expect(() => svc.initOutbox({ sendFn })).not.toThrow();
    await expect(vi.advanceTimersByTimeAsync(0)).resolves.toBeDefined();
  });

  it('a failed PERIODIC drain is logged, not thrown', async () => {
    const svc = await load();
    const q = svc.getOutboxQueue();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    (q as unknown as { record: { processRejects: boolean } }).record.processRejects = true;
    await expect(vi.advanceTimersByTimeAsync(60_000)).resolves.toBeDefined();
  });

  it('re-initialising replaces the interval instead of stacking one', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const [q] = h.queues;
    const before = q.events.filter((e) => e === 'process').length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(q.events.filter((e) => e === 'process').length).toBe(before + 1);
  });
});

// What breaks if this block fails: the network is back and the messages that
// waited for it still sit out the rest of their quarter of an hour.
describe('sends that waited for the server', () => {
  it('are made due before the drain when the active account connects', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const [q] = h.queues;
    await svc.drainOutbox();
    expect(q!.wokenAt).toEqual([q!.events.length - 1]);
    expect(q!.events.at(-1)).toBe('process');
  });

  it('are made due before the drain when another account connects', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.storageFor.set('acct-b', { tag: 'b-db', getAllSends: async () => [] });
    await svc.drainOutboxForAccount('acct-b');
    const b = h.queues.at(-1)!;
    expect(b.events).toEqual(['initialize', 'load', 'process']);
    expect(b.wokenAt).toEqual([2]);
  });

  it('are made due once in every open outbox when the network comes back', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.storageFor.set('acct-b', { tag: 'b-db', getAllSends: async () => [] });
    h.state.online = true;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.queues.flatMap((q) => q.wokenAt)).toEqual([]); // never offline: nothing to wake

    h.state.online = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.queues.flatMap((q) => q.wokenAt)).toEqual([]);

    h.state.online = true;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.queues.map((q) => q.wokenAt.length)).toEqual([1, 1]);
  });
});

// Breaks: a scheduled or retried message is given up on and the only trace is a
// number beside the Outbox that nobody looks at.
describe('a message put in an outbox', () => {
  // Breaks (W8): a message has no name until it is sent, and one the app was
  // closed in the middle of goes out a second time under another name.
  it('is named at once, by the account it is sent from', async () => {
    h.state.activeId = 'acct-9';
    const svc = await load();
    const nameMessageFn = vi.fn(() => '<named@x.example>');
    svc.initOutbox({ sendFn, nameMessageFn });
    expect(h.queues[0]!.initCalls[0]!.newMessageId!({ subject: 'x' })).toBe('<named@x.example>');
    expect(nameMessageFn).toHaveBeenCalledWith({ subject: 'x', accountId: 'acct-9' });
  });

  // Breaks (LV84-2): the queue never hears that the server has the whole message, and
  // the next start sends one again that the app was closed on in that moment.
  it('hands the way to say "the server has it" on to the sender', async () => {
    const svc = await load();
    const sender = vi.fn(async () => ({ success: true }));
    svc.initOutbox({ sendFn: sender });
    const hooks = { onHandedOver: vi.fn() };
    await h.queues[0]!.initCalls[0]!.sendFn({ to: 'x@y.com' }, hooks);
    expect(sender).toHaveBeenCalledWith(expect.objectContaining({ to: 'x@y.com' }), hooks);
  });

  // Breaks (W20): the Outbox still offers a bin for a message that is being sent.
  it('tells the window the moment it is being sent', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    h.state.window!.sent.length = 0;
    h.queues[0]!.initCalls[0]!.onAttemptStarted!();
    expect(h.state.window!.sent).toEqual(['outbox:changed']);
  });
});

describe('a send that was given up on', () => {
  const giveUp = async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.queues[0]!.initCalls[0]!.onGivenUp!();
  };

  it('is told through the system, in fixed words, and a click opens the app', async () => {
    await giveUp();
    expect(h.state.notices).toEqual([{
      title: 'A message was not sent',
      body: 'Sarv Inbox has stopped trying to send it. Open the Outbox to see why and try again.',
      silent: true, // the user's quiet hours
    }]);
    h.state.noticeClick!();
    expect(focusWindow).toHaveBeenCalledTimes(1);
  });

  // Breaks (W1): a scheduled message went out while nobody looked, and nobody
  // learns that one of its recipients was refused.
  it('so is one that did not reach everybody, naming nobody', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.queues[0]!.initCalls[0]!.onPartlyRefused!();
    expect(h.state.notices).toEqual([{
      title: 'A message did not reach everyone',
      body: 'The server refused some of its recipients. Open the Outbox to see who did not get it.',
      silent: true,
    }]);
  });

  // Breaks: a message the server got and never confirmed waits in the Outbox, and nobody
  // is told; or it is told as "not sent", and the user writes it again.
  it('one that may have been sent says that, and what to do', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.queues[0]!.initCalls[0]!.onMaybeSent!();
    expect(h.state.notices).toEqual([{
      title: 'A message may already have been sent',
      body: 'The mail server did not confirm it. Open the Outbox to send it again or remove it.',
      silent: true,
    }]);
  });

  it('never disturbs the queue when the system shows no notices', async () => {
    h.state.noticesSupported = false;
    await giveUp();
    h.state.noticesSupported = true;
    h.state.noticeThrows = true;
    await expect(giveUp()).resolves.toBeUndefined();
    expect(h.state.notices).toEqual([]);
  });
});

// Breaks: a message whose window was closed right after Send, from whichever
// account, is refused by the server and nobody is told.
describe('a closed window', () => {
  it('is told to every open account\'s queue, and makes none', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.storageFor.set('acct-b', { tag: 'b-db', getAllSends: async () => [] });
    svc.noteOutboxWindowGone();
    expect(h.queues.map((q) => q.windowsGone)).toEqual([1]);
    svc.getOutboxQueueForAccount('acct-b');
    svc.noteOutboxWindowGone();
    expect(h.queues.map((q) => q.windowsGone)).toEqual([2, 1]);
  });
});

describe('rebindOutboxStorage', () => {
  // Changed deliberately (one queue per account database): this used to pin
  // that the switch re-pointed the SAME queue at the next account's storage.
  // That queue could be mid-drain on the previous account — its lock and its
  // in-flight sends then described the wrong outbox — and the previous
  // account, if it also had a per-account queue, was left with two drainers.
  // Breaks: a switch moves a queue between databases.
  it('makes the next account\'s own queue the active one and leaves the previous queue on its database', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const firstStorage = h.state.storage;

    const nextStorage = { tag: 'switched-db' };
    h.state.storage = nextStorage;
    svc.rebindOutboxStorage();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.queues).toHaveLength(2);
    expect(h.queues[0].initCalls.every((call) => call.storage === firstStorage)).toBe(true);
    expect(h.queues[1].initCalls.every((call) => call.storage === nextStorage)).toBe(true);
    expect(h.queues[1].events).toEqual(['initialize', 'load', 'process']);

    // Switching back returns to the FIRST account's queue — not a third one.
    h.state.storage = firstStorage;
    svc.rebindOutboxStorage();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.queues).toHaveLength(2);
  });

  it('is a no-op warning when storage went away', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const calls = h.queues[0].initCalls.length;

    h.state.storage = null;
    svc.rebindOutboxStorage();
    expect(h.queues[0].initCalls).toHaveLength(calls);
  });
});

describe('drainOutbox', () => {
  it('returns the queue result and pokes the renderer', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    const q = h.queues[0];
    q.result = { sent: 2, queued: 1, failed: 0 };

    await expect(svc.drainOutbox()).resolves.toEqual({ sent: 2, queued: 1, failed: 0 });
    expect(h.state.window!.sent).toContain('outbox:changed');
  });

  it('propagates a drain failure to the caller (it is an explicit request)', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.queues[0].processRejects = true;
    await expect(svc.drainOutbox()).rejects.toThrow('drain failed');
  });
});

describe('notifyOutboxChanged', () => {
  it('survives a missing window and a dead webContents', async () => {
    const svc = await load();
    h.state.window = null;
    expect(() => svc.notifyOutboxChanged()).not.toThrow();

    h.state.window = { sent: [], sendThrows: true };
    expect(() => svc.notifyOutboxChanged()).not.toThrow();
  });
});

// Breaks: one account's outbox drained by two queue instances at once — the
// active account's queue and a per-account queue for the same id (the
// calendar RSVP asks by id, a send-as resolves by id, an account switch makes
// an account with its own queue the active one). Each had its own drain lock,
// so one send could be attempted twice. There is exactly one queue per
// account database, whichever way it is asked for.
describe('one queue per account database', () => {
  it('is the same queue asked for as the active outbox or by the active account\'s id', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.activeId = 'acct-a';
    h.state.storageFor.set('acct-a', h.state.storage);

    expect(svc.getOutboxQueueForAccount('acct-a')).toBe(svc.getOutboxQueue());
  });

  it('is the same queue after switching to an account that already had its own', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    const bStorage = { tag: 'b-db' };
    h.state.storageFor.set('acct-b', bStorage);
    const sendAs = svc.getOutboxQueueForAccount('acct-b'); // a send as acct-b while acct-a is active

    h.state.storage = bStorage; // switch to acct-b
    svc.rebindOutboxStorage();

    expect(svc.getOutboxQueue()).toBe(sendAs);
    expect(svc.getOutboxQueueForAccount('acct-b')).toBe(sendAs);
  });

  // Before any database is open there is no outbox: a throwaway, unwired
  // queue (every call refuses) that nothing keeps.
  it('hands out an unwired, unkept queue while no database is open', async () => {
    h.state.storage = null;
    const svc = await load();
    svc.initOutbox({ sendFn });
    const first = svc.getOutboxQueue();
    expect(svc.getOutboxQueue()).not.toBe(first);
    expect(h.queues.every((record) => record.initCalls.length === 0)).toBe(true);
  });

  // The start-up slot's database becomes the primary account's when claimed.
  it('is the same queue once the start-up database is claimed by its account', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    const before = svc.getOutboxQueue();

    h.state.storageFor.set('acct-primary', h.state.storage); // claimDefaultRuntime
    expect(svc.getOutboxQueueForAccount('acct-primary')).toBe(before);
  });

  // The sends of the active account's queue name that account, so a switch
  // while one is in flight cannot send it through the newly active account.
  it('tags the active account\'s sends with that account', async () => {
    const svc = await load();
    h.state.activeId = 'acct-a';
    svc.initOutbox({ sendFn });
    await h.queues[0].initCalls[0].sendFn({ to: 'x@y.com' });
    expect(h.state.sendCalls[0]).toEqual({ to: 'x@y.com', accountId: 'acct-a' });
  });
});

describe('per-account outbox', () => {
  it('creates one queue per account and caches it', async () => {
    const svc = await load();
    h.state.storageFor.set('acct-a', { tag: 'a-db' });
    const q = svc.getOutboxQueueForAccount('acct-a');
    expect(svc.getOutboxQueueForAccount('acct-a')).toBe(q);
    expect(svc.getOutboxQueueForAccount('acct-b')).not.toBe(q);
  });

  it('TAGS the send and the Sent-append with the account id', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn, appendSentFn });
    h.state.storageFor.set('acct-b', { tag: 'b-db' });
    h.state.smtpConnectedFor.set('acct-b', true);

    svc.getOutboxQueueForAccount('acct-b');
    const init = h.queues[h.queues.length - 1].initCalls[0];
    await init.sendFn({ to: 'x@y.com' });
    await init.appendSentFn!('raw-bytes', 'mid-1', { folder: 'Sent' });

    expect(h.state.sendCalls[0]).toEqual({ to: 'x@y.com', accountId: 'acct-b' });
    expect(h.state.appendCalls[0]).toEqual({
      raw: 'raw-bytes', mid: 'mid-1', folder: 'Sent', accountId: 'acct-b',
    });
    expect(init.isConnected()).toBe(true);
  });

  it('omits the append hook when none was injected, and reads per-account connectivity', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.storageFor.set('acct-c', { tag: 'c-db' });
    svc.getOutboxQueueForAccount('acct-c');
    const init = h.queues[h.queues.length - 1].initCalls[0];
    expect(init.appendSentFn).toBeUndefined();
    expect(init.isConnected()).toBe(false); // no SMTP client for that account
  });

  it('hands back an UNINITIALISED queue when the account has no storage / no sendFn', async () => {
    const svc = await load();
    // No initOutbox -> no sendFn; and no storage registered for the account.
    const q = svc.getOutboxQueueForAccount('acct-x');
    expect(q).toBeTruthy();
    expect(h.queues[h.queues.length - 1].initCalls).toHaveLength(0);
  });

  // Breaks: any id the window names (an account that does not exist, one
  // removed since) got a queue kept for the life of the process — a map that
  // grows by one entry per made-up id. Only an account whose runtime is open
  // (and a runtime only opens for a registered account) keeps a queue.
  it('keeps no queue for an id with no open account', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    const first = svc.getOutboxQueueForAccount('acct-ghost');
    const second = svc.getOutboxQueueForAccount('acct-ghost');
    expect(second).not.toBe(first);
    expect(h.queues.slice(-2).every((record) => record.initCalls.length === 0)).toBe(true);
  });

  // Breaks: a removed (or closed) account keeps answering through a queue
  // bound to the database that was closed under it.
  it('forgets a queue once its account is no longer open', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.storageFor.set('acct-a', { tag: 'a-db' });
    const open = svc.getOutboxQueueForAccount('acct-a');
    h.state.storageFor.delete('acct-a');
    const closed = svc.getOutboxQueueForAccount('acct-a');
    expect(closed).not.toBe(open);
    h.state.storageFor.set('acct-a', { tag: 'a-db-reopened' });
    const reopened = svc.getOutboxQueueForAccount('acct-a');
    expect(reopened).not.toBe(open);
    expect(h.queues[h.queues.length - 1].initCalls[0].storage).toEqual({ tag: 'a-db-reopened' });
  });

  it('drainOutboxForAccount recovers then drains, and notifies once', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.storageFor.set('acct-a', { tag: 'a-db' });
    h.state.window!.sent.length = 0;

    await svc.drainOutboxForAccount('acct-a');
    const record = h.queues[h.queues.length - 1];
    expect(record.events).toEqual(['initialize', 'load', 'process']);
    expect(h.state.window!.sent).toEqual(['outbox:changed']);
  });

  it('drainOutboxForAccount swallows failures (background path)', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    h.state.storageFor.set('acct-a', { tag: 'a-db' });
    const q = svc.getOutboxQueueForAccount('acct-a');
    (q as unknown as { record: { processRejects: boolean } }).record.processRejects = true;

    await expect(svc.drainOutboxForAccount('acct-a')).resolves.toBeUndefined();
  });
});

describe('the due-time wake-up', () => {
  const NOW_SECONDS = Math.floor(Date.parse('2026-09-27T12:00:00Z') / 1000);
  /** A send the user asked to deliver `inSeconds` from now. */
  const scheduled = (inSeconds: number) => ({
    status: 'pending',
    nextRetryAt: NOW_SECONDS + inSeconds,
    scheduledAt: NOW_SECONDS + inSeconds,
  });
  const drains = () => h.queues[0].events.filter((e) => e === 'process').length;

  // THE regression: a send scheduled for 13:08 used to leave on the next 60s
  // tick — up to a minute late, which reads as the schedule not working.
  it('drains AT the scheduled time, not on the next interval tick', async () => {
    const svc = await load();
    h.state.sends = [scheduled(10)];
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const before = drains();

    await vi.advanceTimersByTimeAsync(9_000);
    expect(drains()).toBe(before); // not a moment early

    await vi.advanceTimersByTimeAsync(1_500);
    expect(drains()).toBe(before + 1);
  });

  // "Rendering is live": the drain that sends the mail must poke the renderer
  // itself, or the Outbox keeps showing "Scheduled" until its own 30s poll.
  it('tells the renderer as soon as the timed drain moves something', async () => {
    const svc = await load();
    h.state.sends = [scheduled(10)];
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    h.queues[0].result = { sent: 1, queued: 0, failed: 0 };
    h.state.window!.sent.length = 0;

    await vi.advanceTimersByTimeAsync(10_600);
    expect(h.state.window!.sent).toContain('outbox:changed');
  });

  it('stays quiet when the timed drain moved nothing', async () => {
    const svc = await load();
    h.state.sends = [scheduled(10)];
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    h.state.window!.sent.length = 0;

    await vi.advanceTimersByTimeAsync(10_600);
    expect(h.state.window!.sent).toEqual([]);
  });

  // A send scheduled while an earlier timer is armed has to win: every mutation
  // announces itself through notifyOutboxChanged, which re-arms.
  it('re-arms on the nearest due time when the outbox changes', async () => {
    const svc = await load();
    h.state.sends = [scheduled(50)];
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const before = drains();

    h.state.sends = [scheduled(5), scheduled(50)];
    svc.notifyOutboxChanged();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(5_600);
    expect(drains()).toBe(before + 1);
  });

  // Nothing waiting = nothing to wake for: the interval already covers that, and
  // a second timer on the same tick would drain the same rows twice.
  it('arms nothing when the soonest work is further off than the backstop', async () => {
    const svc = await load();
    h.state.sends = [scheduled(3 * 60 * 60)];
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const before = drains();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(drains()).toBe(before + 1); // the interval, and only the interval
  });

  // An unreadable store and an empty one are the same value: never conclude
  // "nothing is scheduled" from a failed read — just leave the backstop to it.
  it('survives a storage read failure and keeps the backstop drain', async () => {
    const svc = await load();
    h.state.sendsThrow = true;
    svc.initOutbox({ sendFn });
    await expect(vi.advanceTimersByTimeAsync(0)).resolves.toBeDefined();
    const before = drains();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(drains()).toBe(before + 1);
  });

  it('arms nothing before the outbox is wired', async () => {
    const svc = await load();
    h.state.sends = [scheduled(5)];
    svc.armOutboxWakeup(); // no initOutbox yet -> no sendFn
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.queues).toHaveLength(0);
  });
});

describe('stopOutbox', () => {
  it('cancels the periodic drain so nothing fires after quit', async () => {
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const [q] = h.queues;
    const before = q.events.filter((e) => e === 'process').length;

    svc.stopOutbox();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(q.events.filter((e) => e === 'process').length).toBe(before);
  });

  it('cancels an armed wake-up so a scheduled send cannot fire after quit', async () => {
    const svc = await load();
    const soon = Math.floor(Date.parse('2026-09-27T12:00:00Z') / 1000) + 10;
    h.state.sends = [{ status: 'pending', nextRetryAt: soon, scheduledAt: soon }];
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    const before = h.queues[0].events.filter((e) => e === 'process').length;

    svc.stopOutbox();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.queues[0].events.filter((e) => e === 'process').length).toBe(before);
  });

  it('is safe to call when never initialised, and twice', async () => {
    const svc = await load();
    expect(() => { svc.stopOutbox(); svc.stopOutbox(); }).not.toThrow();
  });
});

// Breaks: THE regression (1.5.3 review). The drain timers read only the ACTIVE
// account's outbox. A reply sent as acct-b while acct-a was active (All
// Inboxes) and scheduled for 9:00 — or held for Undo, or retrying after a
// blip — sat in acct-b's outbox and did not go at 9:00; after a restart acct-b's
// sending server was never even connected. Every open account's outbox is
// drained and woken for now, and acct-b's sending is connected from its own
// saved settings (connectSendingFn) when it has mail due.
describe('every open account\'s outbox', () => {
  const NOW_SECONDS = Math.floor(Date.parse('2026-09-27T12:00:00Z') / 1000);
  const due = { id: 1, status: 'pending', nextRetryAt: null, scheduledAt: null };
  const scheduled = (inSeconds: number) => ({ id: 2, status: 'pending', nextRetryAt: NOW_SECONDS + inSeconds, scheduledAt: NOW_SECONDS + inSeconds });

  /** An account's database: its rows, as the drain and the wake-up read them. */
  const outboxDb = (rows: { all?: Array<Record<string, unknown>>; due?: Array<Record<string, unknown>>; appendPending?: Array<Record<string, unknown>> }) => ({
    getAllSends: vi.fn(async () => rows.all ?? rows.due ?? []),
    getDueSends: vi.fn(async () => rows.due ?? []),
    getAppendPendingSends: vi.fn(async () => rows.appendPending ?? []),
  });

  type Record_ = { events: string[]; processRejects: boolean; result: { sent: number; queued: number; failed: number } };
  const recordOf = (svc: Service, accountId: string) =>
    (svc.getOutboxQueueForAccount(accountId) as unknown as { record: Record_ }).record;
  const processes = (record: Record_) => record.events.filter((e) => e === 'process').length;

  let connect: ReturnType<typeof vi.fn>;
  /** acct-a active (its own database), acct-b open in the background with `b`. */
  const twoAccounts = async (b: ReturnType<typeof outboxDb>) => {
    h.state.activeId = 'acct-a';
    h.state.storageFor.set('acct-a', h.state.storage);
    h.state.storageFor.set('acct-b', b);
    const svc = await load();
    svc.initOutbox({ sendFn, connectSendingFn: connect as never });
    await vi.advanceTimersByTimeAsync(0);
    return svc;
  };

  beforeEach(() => {
    // Connecting acct-b's sending makes its client connected.
    connect = vi.fn(async (accountId: string) => { h.state.smtpConnectedFor.set(accountId, true); return true; });
  });

  it('the periodic drain drains a non-active account\'s outbox too', async () => {
    const svc = await twoAccounts(outboxDb({ due: [due] }));
    const b = recordOf(svc, 'acct-b');
    const before = processes(b);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(processes(b)).toBe(before + 1);
  });

  it('wakes AT a non-active account\'s scheduled time, not on the next tick', async () => {
    const svc = await twoAccounts(outboxDb({ all: [scheduled(10)] }));
    const b = recordOf(svc, 'acct-b');
    const before = processes(b);

    await vi.advanceTimersByTimeAsync(9_000);
    expect(processes(b)).toBe(before);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(processes(b)).toBe(before + 1);
  });

  it('connects a non-active account\'s sending, as that account, before draining its due mail', async () => {
    const svc = await twoAccounts(outboxDb({ due: [due] }));
    const b = recordOf(svc, 'acct-b');
    connect.mockImplementation(async (accountId: string) => {
      b.events.push(`connect:${accountId}`);
      h.state.smtpConnectedFor.set(accountId, true);
      return true;
    });

    await vi.advanceTimersByTimeAsync(60_000);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(b.events.slice(-2)).toEqual(['connect:acct-b', 'process']);

    // Connected now: the next drain does not connect again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  // A Sent copy owed is work too: the queue completes it only while its
  // sending is connected.
  it('connects for a Sent copy still owed', async () => {
    await twoAccounts(outboxDb({ appendPending: [{ id: 3, status: 'append_pending' }] }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledWith('acct-b');
  });

  it('connects nothing for an outbox with nothing due', async () => {
    await twoAccounts(outboxDb({ all: [scheduled(3 * 60 * 60)] }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(connect).not.toHaveBeenCalled();
  });

  // THE regression: the sending server refused the sign-in once (its accounts were being changed over) and took it again
  // later. Mail of the account on screen stayed in the Outbox until the app was started again, and Retry did nothing.
  describe('the account on screen, refused once', () => {
    const onScreen = async () => {
      h.state.storage = { ...outboxDb({ due: [due] }), tag: 'active-db' };
      connect.mockRejectedValueOnce(Object.assign(new Error('535 auth failed'), { code: 'EAUTH' }));
      const svc = await twoAccounts(outboxDb({}));
      return { svc, a: recordOf(svc, 'acct-a') };
    };

    it('is connected again by itself, its mail leaves, and the window is told', async () => {
      const { a } = await onScreen();
      await vi.advanceTimersByTimeAsync(60_000); // refused
      expect([connect.mock.calls, h.state.window!.sent.includes('smtp:connected')]).toEqual([[['acct-a']], false]);
      a.result = { sent: 1, queued: 0, failed: 0 };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connect.mock.calls).toEqual([['acct-a'], ['acct-a']]);
      expect([a.events.at(-1), h.state.told]).toEqual(['process', [{ accountId: 'acct-a' }]]);
      expect(h.state.window!.sent).toEqual(expect.arrayContaining(['smtp:connected', 'outbox:changed']));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(connect).toHaveBeenCalledTimes(2);
    });

    it('is connected at once by Retry', async () => {
      const { svc } = await onScreen();
      await vi.advanceTimersByTimeAsync(60_000);
      await svc.retryOutboxOf({ accountId: 'acct-a', storage: h.state.storage as never });
      expect([connect.mock.calls.length, h.state.smtpConnectedFor.get('acct-a')]).toEqual([2, true]);
    });

    // Breaks: a server that goes on refusing is asked every minute, and locks the account; or, once the user has put it
    // right in Settings, the next blip waits as long as the refusals before it.
    it('is asked ever less often, until somebody else connects it', async () => {
      await onScreen();
      connect.mockRejectedValue(Object.assign(new Error('535 auth failed'), { code: 'EAUTH' }));
      await vi.advanceTimersByTimeAsync(7 * 60_000); // at 1, 2 and 4 minutes; the next at 8
      expect(connect).toHaveBeenCalledTimes(3);
      h.state.smtpConnectedFor.set('acct-a', true); // a new password in Settings
      await vi.advanceTimersByTimeAsync(60_000);
      h.state.smtpConnectedFor.set('acct-a', false);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(connect).toHaveBeenCalledTimes(5);
    });
  });

  // Breaks: a wrong saved password (or a server that is down) is tried against
  // the server every minute for as long as the app runs. After a failure the
  // next attempt waits 1, 2, 4 … minutes — a transient failure and a refusal alike.
  it('waits longer after each failed connect', async () => {
    connect.mockRejectedValue(Object.assign(new Error('535 auth failed'), { code: 'EAUTH' }));
    await twoAccounts(outboxDb({ due: [due] }));

    await vi.advanceTimersByTimeAsync(60_000);   // t=1m: tries (next no sooner than 2m)
    await vi.advanceTimersByTimeAsync(60_000);   // t=2m: tries (next no sooner than 4m)
    await vi.advanceTimersByTimeAsync(60_000);   // t=3m: waits
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);   // t=4m: tries
    expect(connect).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3 * 60_000); // t=5..7m: waits (next at 8m)
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('waits after finding no sending set up, too', async () => {
    connect.mockResolvedValue(false);
    await twoAccounts(outboxDb({ due: [due] }));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  // Recovered after the blip: the count is reset, so a later failure waits
  // 1 minute again, not the doubled wait of the earlier run of failures.
  it('a successful connect clears the wait', async () => {
    connect.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await twoAccounts(outboxDb({ due: [due] }));
    await vi.advanceTimersByTimeAsync(2 * 60_000);         // t=1m fails, t=2m connects
    expect(connect).toHaveBeenCalledTimes(2);
    expect(h.state.smtpConnectedFor.get('acct-b')).toBe(true);

    h.state.smtpConnectedFor.set('acct-b', false);          // the connection drops
    connect.mockRejectedValue(new Error('ETIMEDOUT'));
    await vi.advanceTimersByTimeAsync(60_000);              // t=3m fails: next at 4m
    await vi.advanceTimersByTimeAsync(60_000);              // t=4m tries
    expect(connect).toHaveBeenCalledTimes(4);
  });

  // The user pressed Retry: no wait, and the account's sending is tried now.
  it('Retry connects past the wait', async () => {
    connect.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    connect.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const b = outboxDb({ due: [due] });
    const svc = await twoAccounts(b);
    await vi.advanceTimersByTimeAsync(2 * 60_000); // two failures: next no sooner than 4m
    expect(connect).toHaveBeenCalledTimes(2);

    await svc.retryOutboxOf({ accountId: 'acct-b', storage: b as never });
    expect(connect).toHaveBeenCalledTimes(3);
    expect(h.state.window!.sent).toContain('outbox:changed');
  });

  // Idempotent: two drains of one account at once (the timer and Retry all)
  // make one connect attempt, not two logins.
  it('makes one connect attempt at a time per account', async () => {
    let finish: (value: boolean) => void = () => {};
    connect.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const svc = await twoAccounts(outboxDb({ due: [due] }));

    const first = svc.retryEveryOutbox();
    const second = svc.retryEveryOutbox();
    await vi.advanceTimersByTimeAsync(0);
    finish(true);
    await Promise.all([first, second]);

    expect(connect).toHaveBeenCalledTimes(1);
  });

  // An outbox that cannot be read is left alone (no connect, no throw).
  it('does not connect when the outbox cannot be read', async () => {
    const b = outboxDb({});
    b.getDueSends.mockRejectedValue(new Error('database is closed'));
    await twoAccounts(b);
    await expect(vi.advanceTimersByTimeAsync(60_000)).resolves.toBeDefined();
    expect(connect).not.toHaveBeenCalled();
  });

  // Multi-account: one account's failing drain does not stop another's.
  it('drains the other accounts when one account\'s drain fails', async () => {
    const svc = await twoAccounts(outboxDb({ due: [due] }));
    const a = recordOf(svc, 'acct-a');
    const b = recordOf(svc, 'acct-b');
    b.processRejects = true;
    const before = processes(a);

    await expect(vi.advanceTimersByTimeAsync(60_000)).resolves.toBeDefined();
    expect(processes(a)).toBe(before + 1);
  });

  it('Retry all drains every open outbox and adds up what moved', async () => {
    const svc = await twoAccounts(outboxDb({ due: [due] }));
    recordOf(svc, 'acct-a').result = { sent: 1, queued: 0, failed: 0 };
    recordOf(svc, 'acct-b').result = { sent: 2, queued: 1, failed: 1 };
    h.state.window!.sent.length = 0;

    await expect(svc.retryEveryOutbox()).resolves.toEqual({ sent: 3, queued: 1, failed: 1 });
    expect(h.state.window!.sent).toEqual(['outbox:changed']);
  });

  it('Retry all keeps going past an account whose drain fails', async () => {
    const svc = await twoAccounts(outboxDb({ due: [due] }));
    recordOf(svc, 'acct-a').result = { sent: 1, queued: 0, failed: 0 };
    recordOf(svc, 'acct-b').processRejects = true;
    await expect(svc.retryEveryOutbox()).resolves.toEqual({ sent: 1, queued: 0, failed: 0 });
  });

  // Crash recovery runs for a background account's outbox too — once.
  it('recovers a background account\'s outbox once, before its first drain', async () => {
    const svc = await twoAccounts(outboxDb({}));
    const b = recordOf(svc, 'acct-b');
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(b.events.filter((e) => e === 'load')).toHaveLength(1);
    expect(b.events.indexOf('load')).toBeLessThan(b.events.indexOf('process'));
  });

  // Breaks: a Retry before the outbox is wired marks an unwired queue as
  // recovered, so a send a crash left 'executing' is never put back.
  it('recovers a queue only once it is wired', async () => {
    const b = outboxDb({});
    h.state.storageFor.set('acct-b', b);
    const svc = await load();
    await svc.retryOutboxOf({ accountId: 'acct-b', storage: b as never }); // before initOutbox
    const record = h.queues[h.queues.length - 1];
    expect(record.events).not.toContain('load');

    h.state.activeId = 'acct-a';
    h.state.storageFor.set('acct-a', h.state.storage);
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(record.events.filter((e) => e === 'load')).toHaveLength(1);
  });

  it('lists each open outbox once, the active one first', async () => {
    const svc = await twoAccounts(outboxDb({}));
    expect(svc.openOutboxes().map((o) => o.accountId)).toEqual(['acct-a', 'acct-b']);
  });

  it('reads sending as connected per account', async () => {
    const svc = await load();
    h.state.smtpConnected = true;
    expect(svc.isSendingConnected(null)).toBe(true);
    expect(svc.isSendingConnected('acct-b')).toBe(false);
    h.state.smtpConnectedFor.set('acct-b', true);
    expect(svc.isSendingConnected('acct-b')).toBe(true);
  });

  // Unreadable sends of one account must not stop the wake-up for another.
  it('still wakes for one account when another\'s sends cannot be read', async () => {
    const b = outboxDb({ all: [scheduled(10)] });
    h.state.sendsThrow = true;
    const svc = await twoAccounts(b);
    const record = recordOf(svc, 'acct-b');
    const before = processes(record);
    await vi.advanceTimersByTimeAsync(10_600);
    expect(processes(record)).toBe(before + 1);
  });

  // Breaks: after an outage the mail that waited stays in the Outbox for up to 15 minutes
  // more, while the footer says "Live".
  describe('when incoming mail is connected again', () => {
    const refusedConnect = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' });

    it('sends what waited, for that account only, and tells the window', async () => {
      h.state.smtpConnectedFor.set('acct-b', true);
      const svc = await twoAccounts(outboxDb({ all: [scheduled(900)] }));
      const [a, b] = ['acct-a', 'acct-b'].map((id) => svc.getOutboxQueueForAccount(id) as unknown as { record: Record_ & { wokenAt: number[] } });
      const before = processes(a.record);
      h.state.window!.sent = [];

      await svc.wakeOutboxOf('acct-b');

      // Woken once, before its drain.
      expect(b.record.wokenAt).toHaveLength(1);
      expect(b.record.events.slice(b.record.wokenAt[0])).toContain('process');
      expect([a.record.wokenAt.length, processes(a.record)]).toEqual([0, before]);
      expect(h.state.window!.sent).toContain('outbox:changed');
      await svc.wakeOutboxOf('acct-a');
      expect(a.record.wokenAt).toHaveLength(1);
      expect(connect).not.toHaveBeenCalled();
    });

    it('connects sending at once when it had only been out of reach', async () => {
      connect.mockRejectedValueOnce(refusedConnect()).mockRejectedValueOnce(Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }));
      const svc = await twoAccounts(outboxDb({ due: [due] }));
      await vi.advanceTimersByTimeAsync(2 * 60_000); // two failures: the next try is 2 minutes away
      expect(connect).toHaveBeenCalledTimes(2);
      await svc.wakeOutboxOf('acct-b');
      expect(connect).toHaveBeenCalledTimes(3);
      expect(h.state.smtpConnectedFor.get('acct-b')).toBe(true);
    });

    // The try that began while the server was away must not set a new wait after the wake-up.
    it('waits for a try that is under way, then connects', async () => {
      let fail: (error: Error) => void = () => {};
      connect.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      const svc = await twoAccounts(outboxDb({ due: [due] }));
      await vi.advanceTimersByTimeAsync(60_000);
      const woken = svc.wakeOutboxOf('acct-b');
      fail(refusedConnect());
      await woken;
      expect(connect).toHaveBeenCalledTimes(2);
    });

    // Breaks: a wrong password for sending is tried at every reconnect, and the account is locked.
    it.each([
      ['a refused sign-in', () => connect.mockRejectedValue(Object.assign(new Error('535 auth failed'), { code: 'EAUTH', responseCode: 535 }))],
      ['no sending set up', () => connect.mockResolvedValue(false)],
    ])('leaves the wait after %s', async (_what, arrange) => {
      arrange();
      const svc = await twoAccounts(outboxDb({ due: [due] }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connect).toHaveBeenCalledTimes(1);
      await svc.wakeOutboxOf('acct-b');
      expect(connect).toHaveBeenCalledTimes(1);
    });

    // A reconnect has no one to catch an error, and an account may have been removed meanwhile.
    it('never throws', async () => {
      const svc = await twoAccounts(outboxDb({ due: [due] }));
      recordOf(svc, 'acct-b').processRejects = true;
      await expect(svc.wakeOutboxOf('acct-b')).resolves.toBeUndefined();
      await expect(svc.wakeOutboxOf('acct-gone')).resolves.toBeUndefined();
      // Not even while the open accounts themselves cannot be listed: its callers do not wait for it.
      const unlisted = vi.spyOn(h.state.storageFor, 'entries').mockImplementation(() => { throw new Error('closing'); });
      await expect(svc.wakeOutboxOf('acct-b')).resolves.toBeUndefined();
      expect(unlisted).toHaveBeenCalled();
      unlisted.mockRestore();
    });
  });
});
