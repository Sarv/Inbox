import type { SendFn } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: one message is delivered twice.
//
// One account's outbox used to be drainable by TWO queue instances at once:
// the active account's singleton and a per-account queue for the same id (the
// calendar RSVP asks for the queue by account id; a send-as creates one; an
// account switch makes such an account the active one). Each instance had its
// own drain lock, and a row moved to 'executing' with a plain write, so both
// read the row as due and both handed it to SMTP.
//
// Here the REAL outbox service drives the REAL SendQueue over one in-memory
// outbox per account. The outbox can be built without the database's atomic
// claim, so the "one queue per database" rule is proven on its own, and with
// it, so the two together are. SMTP is counted.

type Row = { id: number; payload: { subject: string }; status: string; retry_count: number; next_retry_at: number | null };

/** One account's outbox, mirroring the SQL the app runs. */
function outbox(options: { atomicClaim: boolean }) {
  const rows = new Map<number, Row>();
  let seq = 0;
  const record = (r: Row) => ({ id: r.id, payload: r.payload, status: r.status, retryCount: r.retry_count, nextRetryAt: r.next_retry_at, createdAt: 0, updatedAt: 0, smtpAccepted: false });
  const store: Record<string, unknown> = {
    rows,
    async savePendingSend(payload: Row['payload'], nextRetryAt?: number) { const id = ++seq; rows.set(id, { id, payload, status: 'pending', retry_count: 0, next_retry_at: nextRetryAt ?? null }); return id; },
    async getAllSends() { return [...rows.values()].map(record); },
    async getDueSends(at: number) { return [...rows.values()].filter((r) => r.status === 'pending' && (r.next_retry_at == null || r.next_retry_at <= at)).map(record); },
    async getAppendPendingSends() { return []; },
    async updatePendingSendStatus(id: number, status: string) { const r = rows.get(id); if (r) r.status = status; },
    async deletePendingSend(id: number) { rows.delete(id); },
    async markPendingSendFailed(id: number) { const r = rows.get(id); if (r) r.status = 'failed'; },
    async updatePendingSendAttempt(id: number, retryCount: number, _e: string, nextRetryAt: number) { const r = rows.get(id); if (r) Object.assign(r, { status: 'pending', retry_count: retryCount, next_retry_at: nextRetryAt }); },
    async clearSendHold(id: number) { const r = rows.get(id); if (r?.status === 'pending') r.next_retry_at = null; },
    async scheduleSend(payload: Row['payload'], sendAt: number) { const id = ++seq; rows.set(id, { id, payload, status: 'pending', retry_count: 0, next_retry_at: sendAt }); return id; },
  };
  if (options.atomicClaim) {
    store.claimPendingSend = async (id: number, at: number) => {
      const r = rows.get(id);
      if (!r || r.status !== 'pending' || (r.next_retry_at != null && r.next_retry_at > at)) return false;
      r.status = 'executing';
      return true;
    };
  }
  return store as typeof store & { rows: Map<number, Row> };
}

const h = vi.hoisted(() => ({
  /** Each account's database (its storage object), by account id. */
  storages: new Map<string, unknown>(),
  current: 'acct-a' as string | null,
}));

vi.mock('../../../../electron/shared', () => ({
  getStorage: () => (h.current ? h.storages.get(h.current) ?? null : null),
  getStorageFor: (id: string) => h.storages.get(id) ?? null,
  getAccountIdForStorage: (storage: unknown) => [...h.storages.entries()].find(([, s]) => s === storage)?.[0] ?? null,
  getAllAccountRuntimes: () => [...h.storages.entries()].map(([id, storage]) => [id, { storage }]),
  getCurrentAccountId: () => h.current,
  getSmtpClient: () => ({ isConnected: () => true }),
  getSmtpClientFor: () => ({ isConnected: () => true }),
  getMainWindow: () => null,
}));

type Service = typeof import('../../../../electron/services/outbox-service');
const load = async (): Promise<Service> => {
  vi.resetModules();
  return import('../../../../electron/services/outbox-service');
};

/** What SMTP was handed, as "account:subject"; each send held open until released. */
let transmitted: string[];
let release: () => void;
let gate: Promise<void>;
const sendFn = (async (payload: { subject: string; accountId?: string }) => {
  transmitted.push(`${payload.accountId ?? '?'}:${payload.subject}`);
  await gate;
  return { success: true, messageId: `<${payload.subject}@x>`, needsSentAppend: false };
}) as unknown as SendFn;

/** Let every drain started so far reach its first SMTP hand-off, then let them all finish. */
async function settle(drains: Array<Promise<unknown>>): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all(drains);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  transmitted = [];
  gate = new Promise((resolve) => { release = resolve; });
  h.storages.clear();
  h.current = 'acct-a';
});
afterEach(async () => { (await import('../../../../electron/services/outbox-service')).stopOutbox(); });

describe.each([
  ['with no atomic claim (one queue per database alone)', false],
  ['with the atomic claim too', true],
])('one outbox, one transmission per send — %s', (_label, atomicClaim) => {
  // THE regression: the calendar RSVP (getOutboxQueueForAccount(activeId))
  // and the active outbox's drain timer draining the same account at once.
  it('the active outbox and its account\'s queue (the calendar path) drain together: each row once', async () => {
    const a = outbox({ atomicClaim });
    h.storages.set('acct-a', a);
    for (const subject of ['one', 'two', 'three']) await (a as any).savePendingSend({ subject });
    const svc = await load();
    svc.initOutbox({ sendFn });                                   // start-up drain #1

    const drains = [
      svc.drainOutbox(),                                          // drain timer / reconnect #2
      svc.getOutboxQueueForAccount('acct-a').processQueue(),      // calendar path #3
    ];
    await settle(drains);

    expect(transmitted.sort()).toEqual(['acct-a:one', 'acct-a:three', 'acct-a:two']);
    expect(a.rows.size).toBe(0);
  });

  // THE regression, after a switch: acct-b had its own queue (a send-as
  // while acct-a was active), then became the active account.
  it('after switching to an account that had its own queue: each row once', async () => {
    const a = outbox({ atomicClaim });
    const b = outbox({ atomicClaim });
    h.storages.set('acct-a', a);
    h.storages.set('acct-b', b);
    const svc = await load();
    svc.initOutbox({ sendFn });
    const sendAs = svc.getOutboxQueueForAccount('acct-b');
    for (const subject of ['b1', 'b2']) await (b as any).savePendingSend({ subject });

    h.current = 'acct-b';
    svc.rebindOutboxStorage();                                    // switch: wires + drains acct-b
    const drains = [
      svc.drainOutbox(),                                          // acct-b is the active outbox now
      svc.drainOutboxForAccount('acct-b'),                        // its SMTP reconnects
      sendAs.processQueue(),                                      // the send-as queue from before
    ];
    await settle(drains);

    expect(transmitted.sort()).toEqual(['acct-b:b1', 'acct-b:b2']);
    expect(b.rows.size).toBe(0);
  });

  // No lost mail: a send the app died in the middle of is reset at start-up
  // and sent — once — and a reconnect while a send is in flight does not reset
  // that send for the next drain to send again.
  it('retries a send a crash left executing, once, and a reconnect mid-send doubles nothing', async () => {
    const a = outbox({ atomicClaim });
    h.storages.set('acct-a', a);
    const crashed = await (a as any).savePendingSend({ subject: 'crashed' });
    a.rows.get(crashed)!.status = 'executing';
    await (a as any).savePendingSend({ subject: 'fresh' });
    const svc = await load();

    svc.initOutbox({ sendFn });                                   // recovers, then drains
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    const reconnect = svc.drainOutboxForAccount('acct-a');        // reloads mid-send
    await settle([reconnect, svc.drainOutbox()]);

    expect(transmitted.sort()).toEqual(['acct-a:crashed', 'acct-a:fresh']);
    expect(a.rows.size).toBe(0);
  });
});

// Breaks: THE regression (1.5.3 review), end to end with the real queue. With
// acct-a active, a reply sent as acct-b and scheduled (or held for Undo) sat in
// acct-b's outbox: the timers read only the active account's, so it did not go
// at its time. And when the hold ran out a beat before the window's commit,
// the drain sent it and the commit found no row — the composer showed nothing
// for a mail the recipient already had.
describe('a non-active account\'s outbox, end to end', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-05T08:59:30Z'));
    release(); // SMTP answers at once here
  });
  afterEach(() => { vi.useRealTimers(); });

  const twoAccounts = async () => {
    const a = outbox({ atomicClaim: true });
    const b = outbox({ atomicClaim: true });
    h.storages.set('acct-a', a);
    h.storages.set('acct-b', b);
    h.current = 'acct-a';
    const svc = await load();
    svc.initOutbox({ sendFn });
    await vi.advanceTimersByTimeAsync(0);
    return { svc, a, b };
  };

  it('sends acct-b\'s scheduled mail at its time, through acct-b, once', async () => {
    const { svc, b } = await twoAccounts();
    await svc.getOutboxQueueForAccount('acct-b').scheduleSend({ subject: 'nine' } as never, Math.floor(Date.now() / 1000) + 30);
    svc.notifyOutboxChanged();

    await vi.advanceTimersByTimeAsync(29_000);
    expect(transmitted).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transmitted).toEqual(['acct-b:nine']);
    expect(b.rows.size).toBe(0);

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(transmitted).toEqual(['acct-b:nine']);
  });

  it('reports a held acct-b send the drain already sent as sent when the window commits', async () => {
    const { svc, b } = await twoAccounts();
    const queue = svc.getOutboxQueueForAccount('acct-b');
    const { id } = await queue.enqueueHeld({ subject: 'undo-window' } as never, 5_000);
    svc.notifyOutboxChanged();

    await vi.advanceTimersByTimeAsync(6_500);           // the hold ran out; the wake-up drain sent it
    expect(transmitted).toEqual(['acct-b:undo-window']);
    expect(b.rows.size).toBe(0);

    expect((await queue.commitHeld(id)).outcome).toBe('sent');
    expect(transmitted).toEqual(['acct-b:undo-window']);
  });
});
