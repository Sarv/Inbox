import { createEvent, getEventBus, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { startSnoozeChecker, stopSnoozeChecker } from '../../../../electron/services/snooze-checker';

/**
 * Snooze checker. It must fan out over EVERY initialized account (a mail snoozed
 * in a background account still has to wake), isolate one account's failure, and
 * report one aggregated wakeup to the renderer, and one notification to the user.
 */

interface FakeStorage {
  due: Array<{ emailId: string }>;
  unsnoozed: Array<[string, boolean]>;
  /** Mail this account holds beside what a test snoozes; `null` is gone. */
  mail: Record<string, Record<string, unknown> | null>;
  /** Mail that was read until its snooze ended. */
  read: string[];
  cleared: number;
  throwOnGet: boolean;
  throwOnUnsnooze: boolean;
  getDueSnoozedEmails: () => Promise<Array<{ emailId: string }>>;
  unsnoozeEmail: (id: string, cameBack: boolean) => Promise<{ markedUnread: boolean; received: boolean } | undefined>;
  getEmail: (id: string) => Promise<unknown>;
  clearSnoozesOfDeletedMail: () => Promise<number>;
  /** What sleeps in the conversation of a new mail, by that mail's id. */
  asleepWith: Record<string, string[]>;
  wakeAnsweredConversation: (id: string) => Promise<string[]>;
}

const h = vi.hoisted(() => ({
  accountIds: [] as string[],
  storages: new Map<string, unknown>(),
  activeStorage: null as unknown,
  window: null as { sent: Array<{ channel: string; payload: unknown }> } | null,
  notified: [] as Array<Array<Record<string, unknown>>>,
  pushed: [] as Array<{ storage: unknown; id: string; change: unknown }>,
}));

vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.activeStorage,
  getStorageFor: (id: string) => h.storages.get(id) ?? null,
  getAllAccountIds: () => h.accountIds,
  // The account whose database holds the mail, whichever account is on screen.
  findStorageForEmail: (id: string) => [...h.storages.values()].find((storage) => id in (storage as FakeStorage).asleepWith) ?? null,
  getMainWindow: () => (h.window ? { webContents: { send: (channel: string, payload: unknown) => h.window!.sent.push({ channel, payload }) } } : null),
}));

vi.mock('../../../../electron/services/notification-service', () => ({
  notifySnoozeReturned: (returned: Array<Record<string, unknown>>) => h.notified.push(returned),
}));
vi.mock('../../../../electron/services/flag-push', () => ({
  pushFlagToServer: async (storage: unknown, email: { id: string }, change: unknown) => { h.pushed.push({ storage, id: email.id, change }); },
}));

const makeStorage = (due: string[] = [], opts: Partial<FakeStorage> = {}): FakeStorage => {
  const storage: FakeStorage = {
    due: due.map((emailId) => ({ emailId })),
    unsnoozed: [],
    mail: {},
    read: [],
    cleared: 0,
    throwOnGet: false,
    throwOnUnsnooze: false,
    getDueSnoozedEmails: async () => {
      if (storage.throwOnGet) throw new Error('db read failed');
      return storage.due;
    },
    unsnoozeEmail: async (id: string, cameBack: boolean) => {
      if (storage.throwOnUnsnooze) throw new Error('unsnooze failed');
      if (storage.mail[id] === null) return undefined;
      storage.unsnoozed.push([id, cameBack]);
      return { markedUnread: storage.read.includes(id), received: storage.mail[id]?.received !== false };
    },
    getEmail: async (id: string) => (storage.mail[id] === null ? null
      : { id, threadId: `t-${id}`, fromName: 'Erika', fromAddress: 'erika@example.test', subject: `Subject ${id}`, date: 1, ...storage.mail[id] }),
    clearSnoozesOfDeletedMail: async () => { storage.cleared += 1; return 0; },
    asleepWith: {},
    wakeAnsweredConversation: async (id) => storage.asleepWith[id].splice(0),
    ...opts,
  };
  return storage;
};

let logs: CapturedLogs;
beforeEach(() => {
  vi.useFakeTimers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  h.notified = [];
  h.pushed = [];
  h.accountIds = [];
  h.storages.clear();
  h.activeStorage = null;
  h.window = { sent: [] };
});

afterEach(() => {
  stopSnoozeChecker();
  logs.stop();
  vi.useRealTimers();
});

describe('startSnoozeChecker', () => {
  it('checks immediately, then once a minute', async () => {
    const storage = makeStorage(['e1']);
    h.accountIds = ['acct-a'];
    h.storages.set('acct-a', storage);

    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.unsnoozed).toEqual([['e1', true]]);

    storage.due = [{ emailId: 'e2' }];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(storage.unsnoozed).toEqual([['e1', true], ['e2', true]]);
  });

  it('is idempotent — a second start does not double the cadence', async () => {
    const storage = makeStorage();
    h.accountIds = ['acct-a'];
    h.storages.set('acct-a', storage);
    startSnoozeChecker();
    startSnoozeChecker();
    storage.due = [{ emailId: 'e1' }];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(storage.unsnoozed).toEqual([['e1', true]]);
  });

  it('fans out across accounts and reports ONE aggregated wakeup', async () => {
    const a = makeStorage(['a1', 'a2']);
    const b = makeStorage(['b1']);
    h.accountIds = ['acct-a', 'acct-b', 'acct-missing'];
    h.storages.set('acct-a', a);
    h.storages.set('acct-b', b);

    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);

    expect(a.unsnoozed.map(([id]) => id)).toEqual(['a1', 'a2']);
    expect(b.unsnoozed.map(([id]) => id)).toEqual(['b1']);
    expect(h.window!.sent).toEqual([
      { channel: 'snooze:wakeup', payload: { count: 3, emailIds: ['a1', 'a2', 'b1'] } },
    ]);
  });

  it('falls back to the ACTIVE storage before any account runtime is registered', async () => {
    const active = makeStorage(['only']);
    h.activeStorage = active;
    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(active.unsnoozed).toEqual([['only', true]]);
  });

  it('does nothing (and notifies nothing) with no storage at all', async () => {
    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.window!.sent).toEqual([]);
  });

  it('stays silent when nothing is due', async () => {
    h.accountIds = ['acct-a'];
    h.storages.set('acct-a', makeStorage([]));
    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.window!.sent).toEqual([]);
  });

  it('isolates one account failure — the others still wake', async () => {
    const broken = makeStorage(['x']);
    broken.throwOnGet = true;
    const ok = makeStorage(['good']);
    h.accountIds = ['broken', 'ok'];
    h.storages.set('broken', broken);
    h.storages.set('ok', ok);

    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(ok.unsnoozed).toEqual([['good', true]]);
    expect(h.window!.sent[0].payload).toEqual({ count: 1, emailIds: ['good'] });
  });

  it('reports nothing for an account whose unsnooze write fails', async () => {
    const storage = makeStorage(['e1']);
    storage.throwOnUnsnooze = true;
    h.accountIds = ['acct-a'];
    h.storages.set('acct-a', storage);
    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.window!.sent).toEqual([]);
  });

  it('survives a missing window (headless / window closed) and still unsnoozes', async () => {
    h.window = null;
    const storage = makeStorage(['e1']);
    h.accountIds = ['acct-a'];
    h.storages.set('acct-a', storage);
    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.unsnoozed).toEqual([['e1', true]]);
  });
});

const pass = async () => {
  startSnoozeChecker();
  await vi.advanceTimersByTimeAsync(0);
};
const open = (accounts: Record<string, FakeStorage>) => {
  h.accountIds = Object.keys(accounts);
  for (const [id, storage] of Object.entries(accounts)) h.storages.set(id, storage);
};

describe('mail that comes back', () => {
  // Breaks: the mail is unread here and read on the server, so the next sync
  // makes it read again, and the phone never shows it as new.
  it('is made unread on its own server, and only when it was read', async () => {
    const work = makeStorage(['w1', 'w2'], { read: ['w1'] });
    const home = makeStorage(['h1'], { read: ['h1'] });
    open({ work, home });
    await pass();
    expect(h.pushed.map(({ storage, id, change }) => [storage === work ? 'work' : 'home', id, change])).toEqual([
      ['work', 'w1', { tag: 'read', value: false }], ['home', 'h1', { tag: 'read', value: false }],
    ]);
  });

  // Breaks: ten notifications at nine in the morning, or none; or a
  // conversation is announced by the user's own reply in it.
  it('gives one notification for every account, where the last mail of a conversation is its newest received one', async () => {
    const work = makeStorage(['reply', 'new', 'old'], { mail: {
      old: { threadId: 't', date: 10 }, new: { threadId: 't', date: 20, fromName: null }, reply: { threadId: 't', date: 30, received: false },
    } });
    open({ work, home: makeStorage(['h1'], { mail: { h1: { date: 15, threadId: null, subject: null } } }) });
    await pass();
    expect(h.notified).toHaveLength(1);
    expect(h.notified[0]).toEqual([
      expect.objectContaining({ emailId: 'reply', accountId: 'work' }),
      expect.objectContaining({ emailId: 'old', threadId: 't' }),
      expect.objectContaining({ emailId: 'h1', accountId: 'home', threadId: null, subject: '' }),
      expect.objectContaining({ emailId: 'new', sender: 'erika@example.test', subject: 'Subject new' }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.window!.sent).toHaveLength(1);
  });

  // Breaks: one mail that cannot be written takes the notification of every
  // other mail of the account with it; or it is never tried again.
  it('does not stop at a mail that fails, and tries it again a minute later', async () => {
    let locked = true;
    const storage = makeStorage(['bad', 'good']);
    const { unsnoozeEmail } = storage;
    storage.unsnoozeEmail = async (id, cameBack) => {
      if (id === 'bad' && locked) throw new Error('database is locked: Subject bad erika@example.test');
      return unsnoozeEmail(id, cameBack);
    };
    open({ 'acct-erika-example.test': storage });
    await pass();
    expect(h.window!.sent.map(({ payload }) => payload)).toEqual([{ count: 1, emailIds: ['good'] }]);
    // The line says which account and what kind of failure, and nothing of the mail.
    expect(logs.containing('could not bring back')).toHaveLength(1);
    expect(logs.containing('erika')).toEqual([]);

    locked = false;
    storage.due = [{ emailId: 'bad' }];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.window!.sent[1].payload).toEqual({ count: 1, emailIds: ['bad'] });
  });

  // Breaks: a mail deleted for good meanwhile is announced as back.
  it('says nothing about mail that is gone', async () => {
    open({ work: makeStorage(['gone'], { mail: { gone: null } }) });
    await pass();
    expect(h.notified).toEqual([]);
    expect(h.window!.sent).toEqual([]);
  });

  // Breaks: a slow pass is joined by the next one, and both announce the same mail.
  it('runs one pass at a time', async () => {
    let release!: () => void;
    const storage = makeStorage(['e1']);
    storage.getDueSnoozedEmails = vi.fn(() => new Promise<Array<{ emailId: string }>>((resolve) => { release = () => resolve([{ emailId: 'e1' }]); }));
    open({ work: storage });
    await pass();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(storage.getDueSnoozedEmails).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.notified).toHaveLength(1);
    storage.getDueSnoozedEmails = vi.fn(async () => []);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(storage.getDueSnoozedEmails).toHaveBeenCalledTimes(1);
  });

  // Breaks: the window closes while the pass answers, and no mail is ever checked again.
  it('goes on after a pass that failed as a whole', async () => {
    open({ work: makeStorage(['e1']) });
    h.window = { sent: { push: () => { throw new Error('Object has been destroyed'); } } as never };
    await pass();
    expect(logs.containing('pass failed')).toHaveLength(1);
    h.window = { sent: [] };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.window.sent).toHaveLength(1);
  });

  // Breaks (gaps-15): mail that a filter or a phone put in Trash while it was
  // snoozed keeps its snooze and comes back from the dead.
  it('ends the snooze of mail that was deleted, in every account, every minute', async () => {
    const work = makeStorage();
    const home = makeStorage();
    open({ work, home });
    await pass();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([work.cleared, home.cleared]).toEqual([2, 2]);
  });
});

describe('a snoozed conversation that is answered', () => {
  const arrives = (id: string, isNew = true) => getEventBus().emit(createEvent.emailSynced({ id }, 'INBOX', isNew));

  // Breaks: the reply is in the Inbox, its conversation stays in Snoozed and
  // comes back a second time; or every mail of a batch reloads the list.
  it('wakes in the account it is in, and tells the window once', async () => {
    const work = makeStorage([], { asleepWith: { r1: ['a', 'b'], other: [] } });
    const home = makeStorage([], { asleepWith: { r2: ['c'] } });
    open({ work, home });
    await pass();
    for (const id of ['r1', 'other', 'r2', 'in no mailbox']) arrives(id);
    await vi.advanceTimersByTimeAsync(299);
    expect(h.window!.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.window!.sent).toEqual([{ channel: 'snooze:wakeup', payload: { count: 3, emailIds: ['a', 'b', 'c'] } }]);
    // The reply has a notification of its own, and nothing is made unread for it.
    expect([h.notified, h.pushed]).toEqual([[], []]);
    arrives('r1');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.window!.sent).toHaveLength(1);
  });

  // Breaks: mail the app has long had wakes a conversation again whenever it is synced.
  it('is not woken by mail that is not new', async () => {
    const work = makeStorage([], { asleepWith: { r1: ['a'] } });
    open({ work });
    await pass();
    arrives('r1', false);
    await vi.advanceTimersByTimeAsync(1000);
    expect([work.asleepWith.r1, h.window!.sent]).toEqual([['a'], []]);
  });

  // Breaks: one database that is locked keeps every other answered conversation
  // asleep, or writes the mail into the log.
  it('goes on after one that failed, which comes back at its time', async () => {
    const work = makeStorage([], { asleepWith: { r1: ['a'] }, wakeAnsweredConversation: async () => { throw new Error('SENTINEL database is locked'); } });
    const home = makeStorage([], { asleepWith: { r2: ['c'] } });
    open({ work, home });
    await pass();
    arrives('r1');
    arrives('r2');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.window!.sent.map(({ payload }) => payload)).toEqual([{ count: 1, emailIds: ['c'] }]);
    expect(logs.containing('could not wake')).toHaveLength(1);
    expect(logs.containing('SENTINEL')).toEqual([]);
  });

  // Breaks: the app quits or changes accounts, and new mail still writes to a
  // database that is closed, or tells a window that is gone.
  it('is left alone once the checker stopped', async () => {
    const work = makeStorage([], { asleepWith: { r1: ['a'], r2: ['b'] } });
    open({ work });
    await pass();
    arrives('r1');
    await vi.advanceTimersByTimeAsync(0);
    stopSnoozeChecker();
    arrives('r2');
    await vi.advanceTimersByTimeAsync(1000);
    expect([work.asleepWith.r2, h.window!.sent]).toEqual([['b'], []]);
  });
});

describe('stopSnoozeChecker', () => {
  it('cancels the interval so nothing fires afterwards', async () => {
    const storage = makeStorage();
    h.accountIds = ['acct-a'];
    h.storages.set('acct-a', storage);
    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);

    stopSnoozeChecker();
    storage.due = [{ emailId: 'late' }];
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(storage.unsnoozed).toEqual([]);
  });

  it('is safe to call when never started', () => {
    expect(() => { stopSnoozeChecker(); stopSnoozeChecker(); }).not.toThrow();
  });

  it('can be restarted after a stop', async () => {
    const storage = makeStorage(['again']);
    h.accountIds = ['acct-a'];
    h.storages.set('acct-a', storage);
    startSnoozeChecker();
    stopSnoozeChecker();
    startSnoozeChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.unsnoozed.length).toBeGreaterThan(0);
  });
});
