import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Contact enrichment scheduler. It gates real LLM spend, so the locking and
 * rotation rules are the contract:
 *   - ONE batch in flight at a time, and the lock is claimed BEFORE the first
 *     await (a manual trigger racing the interval must not double-dispatch),
 *   - every early-return path releases the lock (a missing window, a failed
 *     candidate query, no eligible contacts) — otherwise the queue starves,
 *   - a renderer that never acks is unblocked by the 1h stale-lock timeout,
 *   - accounts are served ROUND-ROBIN, one per tick, with a quick follow-up
 *     after each ack, and each batch is tagged with its accountId,
 *   - new mail / body-ready fire a DEBOUNCED tick (one per burst),
 *   - stop() cancels the initial, debounce, follow-up and interval timers.
 */

const INITIAL_DELAY_MS = 60_000;
const TICK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const STALE_BATCH_TIMEOUT_MS = 60 * 60 * 1000;
const NEW_MAIL_DEBOUNCE_MS = 60_000;
const FOLLOWUP_DELAY_MS = 3_000;
const BATCH_SIZE = 50;
const MIN_AGE_DAYS = 90;

const h = vi.hoisted(() => ({
  activeStorage: null as unknown,
  runtimes: [] as Array<[string, { storage: unknown; syncEngine: unknown; smtpClient: null }]>,
  window: null as { sent: Array<{ channel: string; payload: unknown }> } | null,
  bus: { synced: [] as Array<(e: unknown) => void>, bodyReady: [] as Array<(e: unknown) => void> },
  busThrows: false,
  unsubThrows: false,
  unsubCalls: 0,
}));

vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.activeStorage,
  getAllAccountRuntimes: () => h.runtimes,
  getMainWindow: () =>
    h.window
      ? { webContents: { send: (channel: string, payload: unknown) => h.window!.sent.push({ channel, payload }) } }
      : null,
}));

const numbers = vi.hoisted(() => ({ mine: vi.fn(), updated: vi.fn() }));
vi.mock('../../../../electron/services/contact-phone-mining', () => ({ mineContactPhones: numbers.mine }));
vi.mock('../../../../electron/services/contacts-updated', () => ({ notifyContactsUpdated: numbers.updated }));

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('@sarvinbox/core', async () => ({
  // The real log helpers (see the helper): product log lines go through them.
  ...(await import('../../../helpers/core-log-helpers')),
  createLogger: () => {
    const record = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); };
    return { info: record, warn: record, error: record, debug: record, trace: record };
  },
  getEventBus: () => ({
    on: (event: string, cb: (e: unknown) => void) => {
      if (h.busThrows) throw new Error('bus unavailable');
      (event === 'email:body-ready' ? h.bus.bodyReady : h.bus.synced).push(cb);
      return () => {
        h.unsubCalls += 1;
        if (h.unsubThrows) throw new Error('unsub failed');
      };
    },
  }),
}));

type Scheduler = typeof import('../../../../electron/services/contact-enrichment-scheduler');

/** Fresh module — the lock, cursor and timers are module state. */
const load = async (ready = true): Promise<Scheduler> => {
  vi.resetModules();
  const service = await import('../../../../electron/services/contact-enrichment-scheduler');
  if (ready) service.setEnrichmentRendererReady(true);
  return service;
};

interface AccountState {
  candidates: string[];
  calls: Array<{ minAgeDays: number; limit: number; excludeContactIds?: string[] }>;
  throws: boolean;
}

const makeAccount = (candidates: string[], over: Partial<AccountState> = {}) => {
  const state: AccountState = { candidates, calls: [], throws: false, ...over };
  const storage = {
    getContact: async (id: string) => (id.startsWith('gone') ? null : { id, email: `${id}@client.test` }),
    getContactEnrichmentCandidates: async (opts: { minAgeDays: number; limit: number; excludeContactIds?: string[] }) => {
      state.calls.push(opts);
      if (state.throws) throw new Error('query failed');
      return state.candidates.filter(id => !opts.excludeContactIds?.includes(id)).slice(0, opts.limit).map((id) => ({ id, email: `${id}@Client.test` }));
    },
  };
  return { state, storage };
};

const runtime = (storage: unknown) => ({ storage, syncEngine: {}, smtpClient: null });
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const dispatched = () => h.window!.sent.filter((s) => s.channel === 'contact-enrichment:run-batch');

beforeEach(() => {
  numbers.mine.mockReset().mockResolvedValue({ classified: 0, numbersAdded: 0 });
  numbers.updated.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 5, 15, 12, 0, 0));
  h.activeStorage = null;
  h.runtimes = [];
  h.window = { sent: [] };
  h.bus.synced = [];
  h.bus.bodyReady = [];
  h.busThrows = false;
  h.unsubThrows = false;
  h.unsubCalls = 0;
});

afterEach(() => { vi.useRealTimers(); });

describe('phone numbers after a batch', () => {
  const batchOf = async (candidates: string[], accountId?: string) => {
    const account = makeAccount(candidates);
    if (accountId) h.runtimes = [['acct-other', runtime(makeAccount([]).storage)], [accountId, runtime(account.storage)]];
    else h.activeStorage = account.storage;
    const svc = await load();
    await svc.runEnrichmentTickForTest();
    const { batchId } = dispatched().at(-1)!.payload as { batchId: string };
    return { svc, batchId, storage: account.storage };
  };

  // Breaks (LT-052): the page promises that phone numbers come by themselves, and only Scan ever finds one.
  it('are looked for once, among the contacts of the batch and in the account it was for', async () => {
    numbers.mine.mockResolvedValue({ classified: 1, numbersAdded: 1 });
    const { svc, batchId, storage } = await batchOf(['c1', 'gone', 'c2'], 'acct-b');
    expect(numbers.mine).not.toHaveBeenCalled();
    svc.reportBatchDone({ batchId });
    svc.reportBatchDone({ batchId });
    await advance(0);
    expect(numbers.mine).toHaveBeenCalledExactlyOnceWith(storage, [{ id: 'c1', email: 'c1@client.test' }, { id: 'c2', email: 'c2@client.test' }]);
    // The open page shows them without a click.
    expect(numbers.updated).toHaveBeenCalledTimes(1);
  });

  // Breaks: the page reloads after every batch for nothing; or a failure stops the next batch.
  it('say nothing when none was found, and cost the next batch nothing when the search fails', async () => {
    const { svc, batchId } = await batchOf(['c1']);
    svc.reportBatchDone({ batchId });
    await advance(0);
    expect(numbers.mine).toHaveBeenCalledTimes(1);
    expect(numbers.updated).not.toHaveBeenCalled();
    numbers.mine.mockRejectedValue(new Error('sentinel'));
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()).toHaveLength(2);
    svc.reportBatchDone();
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()).toHaveLength(3);
    expect(logLines.join('\n')).not.toContain('sentinel');
  });

  // Breaks: an account that was closed while its batch ran has another account's contacts read in its place.
  it('are left alone when the account is gone, or everybody in the batch', async () => {
    const { svc, batchId } = await batchOf(['c1'], 'acct-b');
    h.runtimes = [];
    h.activeStorage = makeAccount(['x']).storage;
    svc.reportBatchDone({ batchId });
    await advance(0);
    const empty = await batchOf(['gone-1']);
    empty.svc.reportBatchDone({ batchId: empty.batchId });
    await advance(0);
    expect(numbers.mine).not.toHaveBeenCalled();
  });
});

describe('start / stop', () => {
  it('dispatches its first batch a minute after start, then every 6 hours', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();

    svc.startContactEnrichmentScheduler();
    await advance(INITIAL_DELAY_MS - 1);
    expect(dispatched()).toHaveLength(0);

    await advance(1);
    expect(dispatched()).toHaveLength(1);

    // While that batch is in flight nothing else dispatches.
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);
    expect(dispatched()).toHaveLength(1);

    // Ack with nothing left -> the follow-up finds no work and goes idle.
    a.state.candidates = [];
    svc.reportBatchDone();
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()).toHaveLength(1);

    // The 6h interval keeps ticking.
    a.state.candidates = ['c2'];
    await advance(TICK_INTERVAL_MS);
    expect(dispatched()).toHaveLength(2);
    svc.stopContactEnrichmentScheduler();
  });

  it('is idempotent', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    svc.startContactEnrichmentScheduler();
    await advance(INITIAL_DELAY_MS);
    expect(dispatched()).toHaveLength(1);
    svc.stopContactEnrichmentScheduler();
  });

  it('stop() cancels the pending FIRST tick (fast quit)', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    svc.stopContactEnrichmentScheduler();
    await advance(INITIAL_DELAY_MS + TICK_INTERVAL_MS);
    expect(dispatched()).toHaveLength(0);
    // Both event subscriptions (email:synced + email:body-ready) are released.
    expect(h.unsubCalls).toBe(2);
  });

  it('stop() cancels a pending debounce and follow-up too', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();

    h.bus.synced[0]({ isNew: true });      // arms the debounce
    await advance(INITIAL_DELAY_MS);        // first dispatch
    svc.reportBatchDone();                  // arms the follow-up
    svc.stopContactEnrichmentScheduler();

    const before = dispatched().length;
    await advance(NEW_MAIL_DEBOUNCE_MS + FOLLOWUP_DELAY_MS + TICK_INTERVAL_MS);
    expect(dispatched()).toHaveLength(before);
  });

  it('starts even when the event bus refuses the subscription', async () => {
    h.busThrows = true;
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    expect(() => svc.startContactEnrichmentScheduler()).not.toThrow();
    await advance(INITIAL_DELAY_MS);
    expect(dispatched()).toHaveLength(1);
    svc.stopContactEnrichmentScheduler();
  });

  it('tolerates unsubscribers that throw, and a double stop', async () => {
    h.unsubThrows = true;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    expect(() => svc.stopContactEnrichmentScheduler()).not.toThrow();
    expect(() => svc.stopContactEnrichmentScheduler()).not.toThrow();
  });
});

describe('the dispatched batch', () => {
  it('asks for 50 candidates on the 90-day cadence and sends their ids', async () => {
    const a = makeAccount(['c1', 'c2', 'c3']);
    h.activeStorage = a.storage;
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(3);

    expect(a.state.calls[0]).toEqual({ minAgeDays: MIN_AGE_DAYS, limit: BATCH_SIZE });
    expect(dispatched()[0].payload).toEqual({ contactIds: ['c1', 'c2', 'c3'], accountId: undefined, batchId: expect.any(String) });
  });

  it('tags the batch with the owning accountId for a multi-account install', async () => {
    const a = makeAccount([]);
    const b = makeAccount(['b1']);
    h.runtimes = [['acct-a', runtime(a.storage)], ['acct-b', runtime(b.storage)]];
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
    expect(dispatched()[0].payload).toEqual({ contactIds: ['b1'], accountId: 'acct-b', batchId: expect.any(String) });
  });
});

describe('the single-batch lock', () => {
  it('a second tick while a batch is in flight dispatches nothing', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);
    expect(dispatched()).toHaveLength(1);
  });

  it('overlapping ticks cannot BOTH dispatch (the lock is claimed before the first await)', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    const [first, second] = await Promise.all([svc.runEnrichmentTickForTest(), svc.runEnrichmentTickForTest()]);
    expect([first, second].sort()).toEqual([0, 1]);
    expect(dispatched()).toHaveLength(1);
  });

  it('the ack releases the lock', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    await svc.runEnrichmentTickForTest();
    svc.reportBatchDone();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
  });

  it('an ack with no batch in flight is ignored (no stray follow-up)', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.reportBatchDone();
    await advance(FOLLOWUP_DELAY_MS * 2);
    expect(dispatched()).toHaveLength(0);
  });

  it('a crashed renderer is unblocked by the 1h stale-lock timeout', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    await svc.runEnrichmentTickForTest();

    vi.setSystemTime(Date.now() + STALE_BATCH_TIMEOUT_MS - 1);
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);

    vi.setSystemTime(Date.now() + 2);
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
    expect(dispatched()).toHaveLength(2);
  });

  it('RELEASES the lock when there is no window to dispatch to', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    h.window = null;
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);

    // Not stuck: once the window exists the next tick dispatches.
    h.window = { sent: [] };
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
  });

  it('RELEASES the lock when no account has eligible contacts', async () => {
    const a = makeAccount([]);
    h.activeStorage = a.storage;
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);

    a.state.candidates = ['c1'];
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
  });

  it('RELEASES the lock when there is no storage at all', async () => {
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
  });

  it('skips (and does not wedge on) an account whose candidate query fails', async () => {
    const broken = makeAccount(['x'], { throws: true });
    const ok = makeAccount(['c1']);
    h.runtimes = [['acct-broken', runtime(broken.storage)], ['acct-ok', runtime(ok.storage)]];
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
    expect(dispatched()[0].payload).toMatchObject({ accountId: 'acct-ok' });
  });

  // Regression: '(acct=<id>)' on the dispatch and failure lines wrote the
  // account id, which spells out the owner's address, every six hours.
  it('names each account by its label in the log, while the batch keeps the real id', async () => {
    const { accountLogLabel } = await import('../../../helpers/core-log-helpers');
    const brokenId = 'acct-owner-sentinel-example-com--imap-example-com';
    const okId = 'acct-other-sentinel-example-org--imap-example-org';
    h.runtimes = [[brokenId, runtime(makeAccount(['x'], { throws: true }).storage)], [okId, runtime(makeAccount(['c1']).storage)]];
    logLines.length = 0;
    const svc = await load();

    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);

    expect(dispatched()[0].payload).toMatchObject({ accountId: okId });
    expect(logLines.filter((l) => l.includes('sentinel'))).toEqual([]);
    expect(logLines.some((l) => l.includes(`list candidates failed (acct=${accountLogLabel(brokenId)})`))).toBe(true);
    expect(logLines.some((l) => l.includes(`dispatching batch of 1 contacts (acct=${accountLogLabel(okId)})`))).toBe(true);
  });

  it('skips a runtime with no storage', async () => {
    const ok = makeAccount(['c1']);
    h.runtimes = [['acct-empty', runtime(null)], ['acct-ok', runtime(ok.storage)]];
    const svc = await load();
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
  });
});

describe('round-robin rotation', () => {
  it('serves ONE account per tick and advances the cursor', async () => {
    const a = makeAccount(['a1']);
    const b = makeAccount(['b1']);
    const c = makeAccount(['c1']);
    h.runtimes = [['acct-a', runtime(a.storage)], ['acct-b', runtime(b.storage)], ['acct-c', runtime(c.storage)]];
    const svc = await load();

    for (const expected of ['acct-a', 'acct-b', 'acct-c', 'acct-a']) {
      await svc.runEnrichmentTickForTest();
      expect(dispatched()[dispatched().length - 1].payload).toMatchObject({ accountId: expected });
      svc.reportBatchDone();
    }
  });

  it('a batch ack quickly serves the NEXT account with work', async () => {
    const a = makeAccount(['a1']);
    const b = makeAccount(['b1']);
    h.runtimes = [['acct-a', runtime(a.storage)], ['acct-b', runtime(b.storage)]];
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    await advance(INITIAL_DELAY_MS);
    expect(dispatched()[0].payload).toMatchObject({ accountId: 'acct-a' });

    svc.reportBatchDone();
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()[1].payload).toMatchObject({ accountId: 'acct-b' });

    // Nothing left -> the follow-up chain converges to idle.
    a.state.candidates = [];
    b.state.candidates = [];
    svc.reportBatchDone();
    await advance(FOLLOWUP_DELAY_MS * 5);
    expect(dispatched()).toHaveLength(2);
    svc.stopContactEnrichmentScheduler();
  });

  it('only ONE follow-up is armed at a time', async () => {
    const a = makeAccount(['a1']);
    h.activeStorage = a.storage;
    const svc = await load();
    await svc.runEnrichmentTickForTest();
    svc.reportBatchDone();
    svc.reportBatchDone(); // no batch in flight -> ignored
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()).toHaveLength(2);
  });
});

describe('the new-mail trigger', () => {
  it('debounces a burst of arriving mail into ONE tick', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();

    for (let i = 0; i < 20; i += 1) h.bus.synced[0]({ isNew: true });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(1);
    svc.stopContactEnrichmentScheduler();
  });

  it('ignores a sync event that is not new mail', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    h.bus.synced[0]({ isNew: false });
    h.bus.synced[0](undefined);
    await advance(NEW_MAIL_DEBOUNCE_MS - 1);
    expect(dispatched()).toHaveLength(0);
    svc.stopContactEnrichmentScheduler();
  });

  it('also triggers when a BODY lands (the signature only exists then)', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    h.bus.bodyReady[0]({ emailId: 'e1' });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(1);
    svc.stopContactEnrichmentScheduler();
  });

  it('does not arm the debounce while a batch is in flight', async () => {
    const a = makeAccount(['c1']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    await svc.runEnrichmentTickForTest();          // batch in flight

    h.bus.synced[0]({ isNew: true });
    await advance(NEW_MAIL_DEBOUNCE_MS * 2);
    expect(dispatched()).toHaveLength(1);
    svc.stopContactEnrichmentScheduler();
  });
});

describe('reportContactEnrichmentProgress', () => {
  it('accepts both an ok and a skipped contact without throwing', async () => {
    const svc = await load();
    expect(() => svc.reportContactEnrichmentProgress({ contactId: 'c1', ok: true })).not.toThrow();
    expect(() => svc.reportContactEnrichmentProgress({ contactId: 'c2', ok: false, reason: 'no signals' })).not.toThrow();
    expect(() => svc.reportContactEnrichmentProgress({ contactId: 'c3', ok: false })).not.toThrow();
  });
});

describe('a contact with nothing new to read', () => {
  const HOURS_6 = 6 * 60 * 60_000;
  /** Answer the newest batch as the window does: one report per contact, then done. */
  const answer = (svc: Scheduler, reason: string) => {
    const batch = dispatched().at(-1)!.payload as { batchId: string; contactIds: string[] };
    for (const contactId of batch.contactIds) svc.reportContactEnrichmentProgress({ batchId: batch.batchId, contactId, ok: false, reason });
    svc.reportBatchDone({ batchId: batch.batchId });
  };
  const idle = async (reason: string) => {
    h.activeStorage = makeAccount(['quiet']).storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    await svc.runEnrichmentTickForTest();
    answer(svc, reason);
    return svc;
  };

  // Regression: the window answered "unchanged_signature", the query still
  // called the contact due, and the same contact was sent every 3 seconds, all
  // day (live notes 3, 69 and 79).
  it.each(['unchanged_signature', 'no_signals', 'cadence_not_due', 'own_address', 'unverified_mail', 'kept_from_ai'])('is left alone for six hours after %s', async (reason) => {
    const svc = await idle(reason);
    await advance(HOURS_6 - 1_000);
    expect(dispatched()).toHaveLength(1);
    await advance(1_000 + FOLLOWUP_DELAY_MS);
    expect(dispatched()).toHaveLength(2);
    svc.stopContactEnrichmentScheduler();
  });

  // Breaks: a new signature is read six hours late, or mail from somebody else
  // starts the loop again.
  it('is read again when they write, and once more when that body arrives', async () => {
    const svc = await idle('unchanged_signature');
    h.bus.synced[0]({ isNew: true, email: { id: 'e1', fromAddress: 'someone@else.test' } });
    h.bus.synced[0]({ isNew: true, email: { id: 'e2' } });
    h.bus.bodyReady[0]({ emailId: 'e1' });
    h.bus.bodyReady[0](undefined);
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(1);

    h.bus.synced[0]({ isNew: true, email: { id: 'e3', fromAddress: 'Quiet@client.test ' } });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(2);
    answer(svc, 'unchanged_signature'); // the body was not there yet
    h.bus.bodyReady[0]({ emailId: 'e3' });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(3);
    answer(svc, 'unchanged_signature');
    h.bus.bodyReady[0]({ emailId: 'e3' });
    await advance(HOURS_6 - NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(3);
    svc.stopContactEnrichmentScheduler();
  });

  // Breaks: a first sync of thousands of messages grows this list without bound.
  it('remembers only the latest mail still waiting for its body', async () => {
    const svc = await idle('unchanged_signature');
    h.bus.synced[0]({ isNew: true, email: { id: 'oldest', fromAddress: 'quiet@client.test' } });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    answer(svc, 'unchanged_signature');
    for (let i = 0; i < 500; i += 1) h.bus.synced[0]({ isNew: true, email: { id: `m${i}`, fromAddress: 'other@client.test' } });
    h.bus.bodyReady[0]({ emailId: 'oldest' });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(2);
    svc.stopContactEnrichmentScheduler();
  });

  // Breaks: mail whose body never arrives has its sender looked at every 15
  // minutes for ever.
  it('waits longer each time the same thing is missing, and at once when a body arrives', async () => {
    const svc = await idle('awaiting_body');
    await advance(15 * 60_000);
    expect(dispatched()).toHaveLength(2);
    answer(svc, 'awaiting_body');
    await advance(59 * 60_000);
    expect(dispatched()).toHaveLength(2);
    await advance(60_000);
    expect(dispatched()).toHaveLength(3);
    answer(svc, 'awaiting_body');
    h.bus.bodyReady[0]({ emailId: 'x' });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(4);
    // Another reason starts its own count.
    answer(svc, 'llm_failed');
    await advance(15 * 60_000 + FOLLOWUP_DELAY_MS);
    expect(dispatched()).toHaveLength(5);
    svc.stopContactEnrichmentScheduler();
  });

  // Breaks: app.log fills with one line per contact, or a line quotes text the
  // window sent.
  it('writes one line for a whole batch, with counts only', async () => {
    h.activeStorage = makeAccount(['a', 'b', 'c', 'd']).storage;
    const svc = await load();
    await svc.runEnrichmentTickForTest();
    logLines.length = 0;
    const { batchId } = dispatched()[0].payload as { batchId: string };
    const report = (contactId: string, over: { ok?: boolean; reason?: string }) => svc.reportContactEnrichmentProgress({ batchId, contactId, ok: false, ...over });
    report('a', { ok: true });
    report('b', { reason: 'no_signals' });
    report('c', { reason: 'no_signals' });
    report('d', { reason: 'SENTINEL words from a mail' });
    report('not-in-batch', { reason: 'no_signals' });
    svc.reportBatchDone({ batchId });
    expect(logLines).toEqual(['[EnrichmentScheduler] batch of 4 done (acct=active): updated 1, no_signals 2, other 1']);
    svc.stopContactEnrichmentScheduler();
  });
});

describe('automatic readiness and bounded retries', () => {
  it('a deliberate provider change clears failed-call pacing while ordinary ready checks keep it', async () => {
    h.activeStorage = makeAccount(['failed']).storage;
    const svc = await load(false);
    svc.setEnrichmentRendererReady(true, 'renderer', 'provider-a');
    await svc.runEnrichmentTickForTest();
    const first = dispatched()[0].payload as { batchId: string };
    svc.reportContactEnrichmentProgress({ ...first, contactId: 'failed', ok: false, reason: 'llm_failed' });
    svc.reportBatchDone({ batchId: first.batchId });
    svc.setEnrichmentRendererReady(true, 'renderer', 'provider-a');
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);
    svc.setEnrichmentRendererReady(true, 'renderer', 'provider-b');
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(1);
    svc.stopContactEnrichmentScheduler();
  });
  it('waits for the installed renderer and resumes an existing eligible backlog', async () => {
    const a = makeAccount(['existing-contact']);
    h.activeStorage = a.storage;
    const svc = await load(false);
    svc.startContactEnrichmentScheduler();
    await advance(INITIAL_DELAY_MS);
    expect(a.state.calls).toHaveLength(0);
    svc.setEnrichmentRendererReady(true, 'renderer-a');
    await advance(NEW_MAIL_DEBOUNCE_MS);
    expect(dispatched()).toHaveLength(1);
    svc.stopContactEnrichmentScheduler();
  });

  it('does not loop skipped batches while the renderer is paused', async () => {
    h.activeStorage = makeAccount(['contact']).storage;
    const svc = await load();
    await svc.runEnrichmentTickForTest();
    svc.setEnrichmentRendererReady(false);
    svc.reportBatchDone({ continue: false });
    await advance(FOLLOWUP_DELAY_MS * 10);
    expect(dispatched()).toHaveLength(1);
  });

  it('temporarily excludes failed contacts so the next batch can reach older eligible contacts', async () => {
    const a = makeAccount(Array.from({ length: 51 }, (_, i) => `c${i}`));
    h.activeStorage = a.storage;
    const svc = await load();
    await svc.runEnrichmentTickForTest();
    const first = dispatched()[0].payload as { batchId: string; contactIds: string[] };
    for (const contactId of first.contactIds) svc.reportContactEnrichmentProgress({ batchId: first.batchId, contactId, ok: false, reason: 'llm_failed' });
    svc.reportBatchDone({ batchId: first.batchId });
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()[1].payload).toMatchObject({ contactIds: ['c50'] });
    expect(a.state.calls[1].excludeContactIds).toHaveLength(50);
    // Ack without a watermark as another temporary failure. No contact is
    // retried before the cooldown, then the scheduler wakes without new mail.
    const second = dispatched()[1].payload as { batchId: string };
    svc.reportContactEnrichmentProgress({ batchId: second.batchId, contactId: 'c50', ok: false, reason: 'llm_failed' });
    svc.reportBatchDone({ batchId: second.batchId });
    await advance(15 * 60_000 - FOLLOWUP_DELAY_MS - 1);
    expect(dispatched()).toHaveLength(2);
    await advance(1);
    expect(dispatched()).toHaveLength(3);
    svc.stopContactEnrichmentScheduler();
  });

  it('body arrival clears only missing-body cooldowns, preserving provider-failure pacing', async () => {
    h.activeStorage = makeAccount(['waiting-body', 'failed-provider']).storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    await svc.runEnrichmentTickForTest();
    const first = dispatched()[0].payload as { batchId: string };
    svc.reportContactEnrichmentProgress({ ...first, contactId: 'waiting-body', ok: false, reason: 'no_inbound_mail' });
    svc.reportContactEnrichmentProgress({ ...first, contactId: 'failed-provider', ok: false, reason: 'llm_failed' });
    svc.reportBatchDone({ batchId: first.batchId });
    h.bus.bodyReady[0]({ emailId: 'new-body' });
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()[1].payload).toMatchObject({ contactIds: ['waiting-body'] });
    svc.stopContactEnrichmentScheduler();
  });

  it('drains fresh backlog promptly even when an older failed contact has a long retry timer', async () => {
    const a = makeAccount(['failed']);
    h.activeStorage = a.storage;
    const svc = await load();
    svc.startContactEnrichmentScheduler();
    await svc.runEnrichmentTickForTest();
    const first = dispatched()[0].payload as { batchId: string };
    svc.reportContactEnrichmentProgress({ ...first, contactId: 'failed', ok: false, reason: 'llm_failed' });
    svc.reportBatchDone({ batchId: first.batchId });
    await advance(FOLLOWUP_DELAY_MS); // Arms the long retry timer.
    a.state.candidates = ['failed', ...Array.from({ length: 51 }, (_, i) => `fresh-${i}`)];
    h.bus.synced[0]({ isNew: true });
    await advance(NEW_MAIL_DEBOUNCE_MS);
    const fresh = dispatched()[1].payload as { batchId: string; contactIds: string[] };
    expect(fresh.contactIds).toHaveLength(50);
    a.state.candidates = ['failed', 'fresh-50'];
    svc.reportBatchDone({ batchId: fresh.batchId });
    await advance(FOLLOWUP_DELAY_MS);
    expect(dispatched()[2].payload).toMatchObject({ contactIds: ['fresh-50'] });
    svc.stopContactEnrichmentScheduler();
  });

  it('a reloaded renderer can resume without an old acknowledgement releasing its batch', async () => {
    h.activeStorage = makeAccount(['contact']).storage;
    const svc = await load(false);
    svc.setEnrichmentRendererReady(true, 'old-window');
    await svc.runEnrichmentTickForTest();
    const old = dispatched()[0].payload as { batchId: string };
    svc.setEnrichmentRendererReady(true, 'new-window');
    await svc.runEnrichmentTickForTest();
    expect(dispatched()).toHaveLength(2);
    svc.reportBatchDone({ batchId: old.batchId });
    await expect(svc.runEnrichmentTickForTest()).resolves.toBe(0);
    expect(dispatched()).toHaveLength(2);
    svc.stopContactEnrichmentScheduler();
  });

  it('does not dispatch a candidate read which resolved after stop or a readiness change', async () => {
    let resolve!: (rows: { id: string }[]) => void;
    h.activeStorage = { getContactEnrichmentCandidates: () => new Promise(done => { resolve = done; }) };
    const svc = await load();
    const tick = svc.runEnrichmentTickForTest();
    svc.stopContactEnrichmentScheduler();
    resolve([{ id: 'stale-contact' }]);
    await expect(tick).resolves.toBe(0);
    expect(dispatched()).toHaveLength(0);
  });
});
