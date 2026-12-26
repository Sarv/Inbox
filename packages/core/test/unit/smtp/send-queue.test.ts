import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { SEND_ATTEMPT_FAILED_MESSAGE, SEND_GAVE_UP_MESSAGE, SEND_NO_CONNECTION_MESSAGE, SEND_NO_SERVER_MESSAGE, SEND_OTHERS_HAVE_IT_MESSAGE, SEND_PARTLY_REFUSED_MESSAGE, SEND_WAITING_FOR_SERVER_MESSAGE, SENT_COPY_PENDING_MESSAGE, SendQueue } from '../../../src/smtp/send-queue';
import { HANDED_OVER_STATUS, SEND_MAYBE_SENT_MESSAGE } from '../../../src/smtp/send-status';
import { captureLogs, type CapturedLogs } from '../../../src/test-support/log-capture';
import type { SendEmailOptions, SendHooks } from '../../../src/types/smtp';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

// Regression for the "quit within the undo window loses the whole email" bug.
// The old path deleted the draft immediately and kept the outgoing mail ONLY in
// renderer memory for the 5s undo window; a crash/quit in that window destroyed
// it. The fix persists the send to the outbox FIRST, held for the undo window,
// and commits (transmits) only when the window elapses. These tests prove the
// mail is durable the entire time: never transmitted early, never lost, and
// drained on the next pass once the hold expires (crash recovery).

interface Row {
  id: number;
  payload: unknown;
  status: string;
  retry_count: number;
  next_retry_at: number | null;
  scheduled_at?: number | null;
  last_error?: string | null;
  smtp_accepted?: boolean;
  sent_append_pending?: boolean;
  raw_mime?: string | null;
  message_id?: string | null;
  created_at?: number;
}

// Minimal, faithful in-memory stand-in for the pending_sends methods SendQueue
// uses — the due-time filter mirrors the SQL (`next_retry_at IS NULL OR <= now`),
// and the append-pending marker mirrors the smtp_accepted + sent_append_pending
// columns (a row carrying those must never be re-sent, only appended).
function makeFakeStorage() {
  const rows = new Map<number, Row>();
  let seq = 0;
  const now = () => Math.floor(Date.now() / 1000);
  const toRecord = (r: Row) => ({
    id: r.id,
    payload: r.payload,
    status: r.status,
    retryCount: r.retry_count,
    lastError: r.last_error ?? null,
    nextRetryAt: r.next_retry_at,
    scheduledAt: r.scheduled_at ?? null,
    createdAt: r.created_at ?? 0,
    updatedAt: 0,
    smtpAccepted: r.smtp_accepted ?? false,
    sentAppendPending: r.sent_append_pending ?? false,
    rawMime: r.raw_mime ?? null,
    messageId: r.message_id ?? null,
  });
  return {
    rows,
    async savePendingSend(payload: unknown, nextRetryAt?: number) {
      const id = ++seq;
      rows.set(id, { id, payload, status: 'pending', retry_count: 0, next_retry_at: nextRetryAt ?? null });
      return id;
    },
    async getDueSends(nowSec: number) {
      return [...rows.values()]
        .filter((r) => r.status === 'pending' && (r.next_retry_at == null || r.next_retry_at <= nowSec))
        .map(toRecord);
    },
    async getAppendPendingSends(nowSec?: number) {
      return [...rows.values()]
        .filter((r) => r.sent_append_pending)
        // Mirrors the real SQL's due filter: a parked append is not offered
        // again until its backoff has elapsed.
        .filter((r) => nowSec === undefined || r.next_retry_at == null || r.next_retry_at <= nowSec)
        .map(toRecord);
    },
    async deferAppendPending(id: number, nextRetryAt: number, attempt: number, lastError: string) {
      // Mirrors the real SQL: ONLY the retry bookkeeping moves. The status must
      // stay 'append_pending' — a row put back to 'pending' is one getDueSends
      // would hand back for SENDING, and this message already went out.
      const r = rows.get(id);
      if (r?.sent_append_pending) {
        r.retry_count = attempt;
        r.next_retry_at = nextRetryAt;
        r.last_error = lastError;
      }
    },
    async markSendAppendPending(id: number, rawMime: string, messageId: string) {
      // Mirrors the real SQL: status flips to 'append_pending', which keeps the
      // row out of getDueSends AND out of the executing→pending crash reset, so
      // an SMTP-accepted message can only ever be appended, never re-sent.
      const r = rows.get(id);
      if (r) { r.smtp_accepted = true; r.sent_append_pending = true; r.raw_mime = rawMime; r.message_id = messageId; r.status = 'append_pending'; }
    },
    async getAllSends() { return [...rows.values()].map(toRecord); },
    async updatePendingSendStatus(id: number, status: string) { const r = rows.get(id); if (r) r.status = status; },
    // Mirrors the real SQL compare-and-set: only a send still 'pending' and due
    // is claimed, and only once (the check and the write are one step here, as
    // they are one UPDATE there).
    async claimPendingSend(id: number, nowSec: number) {
      const r = rows.get(id);
      if (!r || r.status !== 'pending' || (r.next_retry_at != null && r.next_retry_at > nowSec)) return false;
      r.status = 'executing';
      return true;
    },
    async updatePendingSendAttempt(id: number, retryCount: number, err: string, nextRetryAt: number) {
      const r = rows.get(id); if (r) { r.status = 'pending'; r.retry_count = retryCount; r.next_retry_at = nextRetryAt; r.last_error = err; }
    },
    async markPendingSendFailed(id: number, lastError?: string) {
      const r = rows.get(id); if (r) { r.status = 'failed'; r.last_error = lastError ?? null; }
    },
    async deletePendingSend(id: number) { rows.delete(id); },
    async discardPendingSend(id: number) {
      if (rows.get(id)?.status !== 'executing') rows.delete(id);
      return !rows.has(id);
    },
    async cancelHeldSend(id: number) {
      const r = rows.get(id);
      if (r && r.status === 'pending' && r.next_retry_at != null && r.next_retry_at > now()) { rows.delete(id); return true; }
      return false;
    },
    async clearSendHold(id: number) {
      const r = rows.get(id);
      // Mirrors the real SQL: releasing the wait also drops the scheduled
      // marker, so a later retry backoff is not mistaken for a new schedule.
      if (r && r.status === 'pending') { r.next_retry_at = null; r.scheduled_at = null; }
    },
    async scheduleSend(payload: unknown, sendAt: number) {
      const id = ++seq;
      rows.set(id, { id, payload, status: 'pending', retry_count: 0, next_retry_at: sendAt, scheduled_at: sendAt });
      return id;
    },
    async rescheduleSend(id: number, sendAt: number) {
      const r = rows.get(id);
      if (r && r.status === 'pending' && r.next_retry_at != null && r.next_retry_at > now()) {
        r.next_retry_at = sendAt;
        r.scheduled_at = sendAt;
        return true;
      }
      return false;
    },
  };
}

const PAYLOAD = { to: ['a@b.com'], subject: 'hi', body: 'x' } as unknown as SendEmailOptions;

describe('SendQueue undo-send hold — persist-first, crash-safe', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let sendFn: Mock<any[], any>;
  let queue: SendQueue;

  beforeEach(() => {
    storage = makeFakeStorage();
    sendFn = vi.fn(async () => ({ success: true, messageId: '<m@x>', needsSentAppend: false }));
    queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });
  });

  it('enqueueHeld persists the send but does NOT transmit it', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
    expect(storage.rows.has(id)).toBe(true);          // durable immediately
    expect(storage.rows.get(id)!.next_retry_at).toBeGreaterThan(Math.floor(Date.now() / 1000)); // held
    expect(sendFn).not.toHaveBeenCalled();            // not sent yet
  });

  // Breaks: the mail leaves while Undo is still on screen. The hold used to
  // end at floor(now) + ceil(hold) — up to a second before now + hold — so a
  // send made at x.9 s with a 5 s window was due at x+5, and the wake-up drain
  // at x+5.5 sent it 0.4 s before the window's own timer.
  it('never ends the hold before the undo window does', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const sentAt = Date.parse('2026-12-05T09:00:00.900Z');
      vi.setSystemTime(sentAt);
      const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
      expect(storage.rows.get(id)!.next_retry_at! * 1000).toBeGreaterThanOrEqual(sentAt + 5000);

      vi.setSystemTime(sentAt + 4600);                     // the wake-up drain, 0.5 s after x+5
      await queue.processQueue();
      expect(sendFn).not.toHaveBeenCalled();               // Undo is still on screen

      vi.setSystemTime(sentAt + 5600);                     // the hold is over
      await queue.processQueue();
      expect(sendFn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a drain during the hold window (a crash-and-restart) does NOT send early, and does NOT lose it', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    await queue.processQueue();                        // simulates a restart drain mid-window
    expect(sendFn).not.toHaveBeenCalled();             // still held → not transmitted early
    expect(storage.rows.has(id)).toBe(true);           // still safely in the outbox
  });

  it('commitHeld releases the hold and transmits exactly once', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    await queue.commitHeld(id);
    expect(sendFn).toHaveBeenCalledTimes(1);           // sent
    expect(storage.rows.has(id)).toBe(false);          // removed on success
  });

  it('cancelHeld (undo) removes the held send so it is never transmitted', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    const cancelled = await queue.cancelHeld(id);
    expect(cancelled).toBe(true);
    await queue.processQueue();
    expect(sendFn).not.toHaveBeenCalled();
    expect(storage.rows.has(id)).toBe(false);
  });

  it('cancelHeld returns false once already committed (too late to unsend, never lost)', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    await queue.commitHeld(id);                        // committed + sent + deleted
    const cancelled = await queue.cancelHeld(id);
    expect(cancelled).toBe(false);                     // undo is a no-op after commit
  });

  it('after the hold elapses, a plain drain transmits it (crash-recovery: restart sends the persisted mail)', async () => {
    // holdMs=0 → next_retry_at = now, i.e. the window has already elapsed.
    await queue.enqueueHeld(PAYLOAD, 0);
    await queue.processQueue();                        // the drain that runs on reconnect/restart
    expect(sendFn).toHaveBeenCalledTimes(1);           // the mail is delivered, not lost
  });

  it('committing AFTER an undo sends nothing (the row is gone — cancel wins)', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    expect(await queue.cancelHeld(id)).toBe(true);
    await queue.commitHeld(id);                        // e.g. the undo-window timer still fires
    expect(sendFn).not.toHaveBeenCalled();             // must NOT resurrect a cancelled send
    expect(storage.rows.size).toBe(0);
  });

  it('a double commit transmits exactly once (no duplicate mail)', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    await queue.commitHeld(id);
    await queue.commitHeld(id);                        // re-entrant timer / double IPC
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it('every held-send entry point refuses to run before initialize (no silent data loss)', async () => {
    const bare = new SendQueue();
    await expect(bare.enqueueHeld(PAYLOAD, 1000)).rejects.toThrow(/not initialized/);
    await expect(bare.commitHeld(1)).rejects.toThrow(/not initialized/);
    await expect(bare.cancelHeld(1)).rejects.toThrow(/not initialized/);
    await expect(bare.enqueueAndSend(PAYLOAD)).rejects.toThrow(/not initialized/);
  });
});

// commitHeld answers for THE send it released. smtp:commitSend passes that
// answer to the window, which shows "Sent" (or "Message sent.") from it: a
// commit of an id that names no send used to answer success, and a commit
// whose message failed for good looked the same as one that went out.
describe('SendQueue.commitHeld — what became of that send', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let sendFn: Mock<any[], any>;
  let connected: boolean;
  let queue: SendQueue;

  beforeEach(() => {
    storage = makeFakeStorage();
    sendFn = vi.fn(async () => ({ success: true, messageId: '<m@x>', needsSentAppend: false }));
    connected = true;
    queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => connected });
  });

  // Breaks: an undo-window commit reports anything but `sent` for mail that went out.
  it('reports sent for a held send it transmitted', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'sent', sent: 1 });
  });

  // Breaks: THE regression — an id that names no send (never existed, or
  // already gone) is answered as committed, and nothing else is sent for it.
  it('reports not-found for an id that names no send, and sends nothing', async () => {
    expect(await queue.commitHeld(4242)).toEqual({ outcome: 'not-found', sent: 0, queued: 0, failed: 0 });
    expect(sendFn).not.toHaveBeenCalled();
  });

  // Breaks: the second commit of a double-fired timer claims a send of its own.
  // The mail went with the first; the second finds nothing to release.
  // Changed deliberately (1.5.3): the second commit now answers `sent` — it
  // is, and this queue saw it go — where it used to answer `not-found`. What
  // matters is unchanged: nothing is transmitted a second time.
  it('reports sent on a second commit of the same send, and sends nothing more', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    await queue.commitHeld(id);
    expect(await queue.commitHeld(id)).toEqual({ outcome: 'sent', sent: 0, queued: 0, failed: 0 });
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  // Breaks: THE regression (1.5.3 review). The hold ran out a beat before the
  // window's commit timer, the wake-up drain sent the mail and deleted its row,
  // and the commit then found no row: the composer showed nothing for a mail
  // the recipient already had. A send this queue saw SMTP accept is `sent`.
  it('reports sent when the drain already sent the held send before the commit came', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);      // the hold has run out
    await queue.processQueue();                              // the wake-up drain sends it
    expect(storage.rows.has(id)).toBe(false);

    expect(await queue.commitHeld(id)).toEqual({ outcome: 'sent', sent: 0, queued: 0, failed: 0 });
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  // Breaks: a send that never went — discarded from the Outbox, or a row this
  // queue never sent — is claimed as sent because its row is gone.
  it('reports not-found for a held send that was discarded, never sent', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    await storage.deletePendingSend(id);                     // Outbox → Discard

    expect((await queue.commitHeld(id)).outcome).toBe('not-found');
    expect(sendFn).not.toHaveBeenCalled();
  });

  // Breaks: a send that failed for good before the commit came is not `sent`:
  // its row stays in the outbox as failed, and the commit reports that.
  it('reports failed when the drain already refused the held send for good', async () => {
    sendFn.mockResolvedValueOnce({ success: false, error: '550 no such user', transient: false });
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);
    await queue.processQueue();

    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'failed', error: '550 no such user' });
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  // Multi-account: the record is per queue, and there is one queue per outbox.
  // Row 1 of another account's outbox is not "sent" because this one's row 1 was.
  it('answers only for its own outbox: another queue\'s sent id is not-found here', async () => {
    const other = new SendQueue();
    other.initialize({ storage: makeFakeStorage() as any, sendFn: sendFn as any, isConnected: () => true });
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);
    await queue.processQueue();

    expect((await other.commitHeld(id)).outcome).toBe('not-found');
  });

  // Breaks: a long session grows the record without bound. Only the newest
  // sends are kept — a commit follows its send within seconds.
  it('remembers only the newest sends', async () => {
    const first = await queue.enqueueAndSend(PAYLOAD);
    expect(first.status).toBe('success');
    for (let i = 0; i < 256; i++) await queue.enqueueAndSend(PAYLOAD);

    expect((await queue.commitHeld(1)).outcome).toBe('not-found');
    expect((await queue.commitHeld(257)).outcome).toBe('sent');
  });

  // Transient: offline, the send stays durable in the outbox — queued, not sent.
  it('reports queued while offline, leaving the send in the outbox', async () => {
    connected = false;
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    expect((await queue.commitHeld(id)).outcome).toBe('queued');
    expect(storage.rows.get(id)).toMatchObject({ status: 'pending', next_retry_at: null });
    expect(sendFn).not.toHaveBeenCalled();
  });

  // Transient: a connection blip on the attempt re-queues it with a backoff.
  it('reports queued after a transient failure', async () => {
    sendFn.mockResolvedValueOnce({ success: false, error: '451 later', transient: true });
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    expect((await queue.commitHeld(id)).outcome).toBe('queued');
  });

  // Permanent: refused for good, with the stored reason for the window.
  it('reports failed with the reason when the server refuses it for good', async () => {
    sendFn.mockResolvedValueOnce({ success: false, error: '550 no such user', transient: false });
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'failed', error: '550 no such user', failed: 1 });
    expect(storage.rows.get(id)!.status).toBe('failed');
  });

  // A send SMTP accepted whose Sent copy could not be appended yet is delivered.
  it('reports sent when only the Sent copy is still owed', async () => {
    sendFn.mockResolvedValueOnce({ success: true, messageId: '<m@x>', needsSentAppend: true, rawMessage: 'raw' });
    const appendSentFn = vi.fn(async () => { throw new Error('IMAP offline'); });
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true, appendSentFn });
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    expect((await queue.commitHeld(id)).outcome).toBe('sent');
    expect(storage.rows.get(id)!.status).toBe('append_pending');
  });

  // Partial run: the release itself fails. The send is still in the outbox and
  // its hold runs out on its own, so the next drain sends it — deferred, not lost.
  it('reports deferred when releasing the hold fails, keeping the send', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 60_000);
    storage.clearSendHold = async () => { throw new Error('SQLITE_BUSY: database is locked'); };
    expect((await queue.commitHeld(id)).outcome).toBe('deferred');
    expect(storage.rows.has(id)).toBe(true);
    expect(sendFn).not.toHaveBeenCalled();
  });

  // Breaks: an unreadable outbox is answered with a guess. Nothing true can
  // be said about the send then, so the caller gets the failure.
  it('throws when the outbox cannot be read', async () => {
    storage.getAllSends = async () => { throw new Error('database disk image is malformed'); };
    await expect(queue.commitHeld(1)).rejects.toThrow(/malformed/);
    expect(sendFn).not.toHaveBeenCalled();
  });

  // Breaks: smtp:commitSend cannot tell an account whose outbox is not open
  // (nothing it could release) from one that is.
  it('says whether it is wired to an account', () => {
    expect(new SendQueue().isInitialized()).toBe(false);
    expect(queue.isInitialized()).toBe(true);
  });
});

// enqueueAndSend is the smtp:send path. The contract that matters is ordering:
// the row is durable (and marked 'executing') BEFORE the socket is touched, so a
// crash mid-send can only duplicate — never lose — the mail.
describe('SendQueue.enqueueAndSend — persist-first ordering', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let queue: SendQueue;

  beforeEach(() => {
    storage = makeFakeStorage();
    queue = new SendQueue();
  });

  it('persists the send and marks it executing BEFORE calling the transport', async () => {
    let snapshot: Row | undefined;
    const sendFn = vi.fn(async () => {
      // Observed from inside the "socket" call: the row must already exist.
      snapshot = { ...[...storage.rows.values()][0] };
      return { success: true, messageId: '<m@x>' };
    });
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    const result = await queue.enqueueAndSend(PAYLOAD);
    expect(snapshot).toBeDefined();
    expect(snapshot!.status).toBe('executing');     // durable + claimed before the wire
    expect(result).toEqual({ status: 'success', messageId: '<m@x>' });
    expect(storage.rows.size).toBe(0);              // cleared only after success
  });

  it('when offline, persists as due-now and reports queued without touching the transport', async () => {
    const sendFn = vi.fn();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => false });

    const result = await queue.enqueueAndSend(PAYLOAD);
    expect(result).toEqual({ status: 'queued' });
    expect(sendFn).not.toHaveBeenCalled();
    const row = [...storage.rows.values()][0];
    expect(row.status).toBe('pending');
    expect(row.next_retry_at).toBeNull();           // due immediately on reconnect
  });
});

describe('SendQueue retry policy — transient retries, permanent dead-letters', () => {
  let storage: ReturnType<typeof makeFakeStorage>;

  const transientFail = () => ({ success: false, error: 'ETIMEDOUT socket hang up', transient: true });
  const permanentFail = () => ({ success: false, error: '550 Mailbox not found', transient: false });

  beforeEach(() => {
    storage = makeFakeStorage();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-19T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reschedules a transient (4.x.x) failure with exponential backoff and never sends it early', async () => {
    const sendFn = vi.fn(async () => transientFail());
    const queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    const t0 = Math.floor(Date.now() / 1000);
    expect(await queue.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'queued' });
    const row = [...storage.rows.values()][0];
    expect(row.status).toBe('pending');
    expect(row.retry_count).toBe(1);
    expect(row.next_retry_at).toBe(t0 + 15);         // baseRetryDelayMs = 15s

    // A drain BEFORE it is due must not re-attempt (that is how a 15s backoff
    // turns into a hot loop hammering the server).
    await vi.advanceTimersByTimeAsync(14_000);
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(1);

    // Once due, the next attempt doubles the delay: 15s → 30s.
    await vi.advanceTimersByTimeAsync(1_000);
    const t1 = Math.floor(Date.now() / 1000);
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(2);
    expect([...storage.rows.values()][0].retry_count).toBe(2);
    expect([...storage.rows.values()][0].next_retry_at).toBe(t1 + 30);
  });

  it('caps the backoff at maxRetryDelayMs', async () => {
    const sendFn = vi.fn(async () => transientFail());
    const queue = new SendQueue({ baseRetryDelayMs: 60_000, maxRetryDelayMs: 90_000 });
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    await queue.enqueueAndSend(PAYLOAD);             // attempt 1 → 60s
    await vi.advanceTimersByTimeAsync(60_000);
    const t = Math.floor(Date.now() / 1000);
    await queue.processQueue();                       // attempt 2 → 120s, capped to 90s
    expect([...storage.rows.values()][0].next_retry_at).toBe(t + 90);
  });

  it('dead-letters a permanent (5.x.x) failure immediately — one attempt, no retry', async () => {
    const sendFn = vi.fn(async () => permanentFail());
    const queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    const result = await queue.enqueueAndSend(PAYLOAD);
    expect(result).toMatchObject({ status: 'failed', error: '550 Mailbox not found' });
    const row = [...storage.rows.values()][0];
    expect(row.status).toBe('failed');               // visible dead-letter, not deleted
    expect(row.last_error).toContain('550');

    // A 'failed' row is never picked up again by a drain.
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it('treats a failure with no transient flag as permanent (conservative default)', async () => {
    const sendFn = vi.fn(async () => ({ success: false }));
    const queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    const result = await queue.enqueueAndSend(PAYLOAD);
    expect(result).toEqual({ status: 'failed', error: 'Unknown send error' });
  });

  it('treats a THROWN sendFn as transient so the mail is retried rather than lost', async () => {
    const sendFn = vi.fn(async () => { throw new Error('boom in the transport layer'); });
    const queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    const result = await queue.enqueueAndSend(PAYLOAD);
    // Changed deliberately (CASA 6.2.1): the thrown error's message was the
    // row's text, which the Outbox shows; a fixed sentence now.
    expect(result).toMatchObject({ status: 'queued', error: SEND_ATTEMPT_FAILED_MESSAGE });
    expect([...storage.rows.values()][0].status).toBe('pending');
    expect([...storage.rows.values()][0].last_error).toBe(SEND_ATTEMPT_FAILED_MESSAGE);
  });

  it('handles a sendFn that throws a non-Error value (bad IPC payload)', async () => {
    const sendFn = vi.fn(async () => { throw 'plain string failure'; });
    const queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    const result = await queue.enqueueAndSend(PAYLOAD);
    // Changed deliberately (CASA 6.2.1), as above.
    expect(result).toMatchObject({ status: 'queued', error: SEND_ATTEMPT_FAILED_MESSAGE });
  });

  it('gives up after maxRetries and dead-letters with the gave-up sentence', async () => {
    const sendFn = vi.fn(async () => transientFail());
    const queue = new SendQueue({ maxRetries: 2, baseRetryDelayMs: 1_000 });
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    await queue.enqueueAndSend(PAYLOAD);              // attempt 1 → retry 1
    await vi.advanceTimersByTimeAsync(2_000);
    await queue.processQueue();                        // attempt 2 → retry 2
    await vi.advanceTimersByTimeAsync(5_000);
    const drain = await queue.processQueue();          // attempt 3 → over the cap

    expect(sendFn).toHaveBeenCalledTimes(3);
    expect(drain).toEqual({ sent: 0, queued: 0, failed: 1 });
    const row = [...storage.rows.values()][0];
    expect(row.status).toBe('failed');
    // Changed deliberately: the row said "<last error> (gave up after 2
    // retries)", which is not a sentence and, when the last error was
    // SEND_ATTEMPT_FAILED_MESSAGE, promised a retry that never comes.
    expect(row.last_error).toBe(SEND_GAVE_UP_MESSAGE);
  });

  // Breaks: a send the queue has given up on reads "Sarv Inbox will try again"
  // in the Outbox (beside its Failed badge and Retry button) — or, the other
  // way, a send still due for a retry stops saying that it will be retried.
  it('says it will try again until the last retry, and that it gave up after it', async () => {
    const sendFn = vi.fn(async () => { throw new Error('boom in the transport layer'); });
    const queue = new SendQueue({ maxRetries: 1, baseRetryDelayMs: 1_000 });
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    const first = await queue.enqueueAndSend(PAYLOAD);  // attempt 1 → retry 1 (not final)
    expect(first).toEqual({ status: 'queued', error: SEND_ATTEMPT_FAILED_MESSAGE });
    expect([...storage.rows.values()][0]).toMatchObject({ status: 'pending', last_error: SEND_ATTEMPT_FAILED_MESSAGE });

    await vi.advanceTimersByTimeAsync(2_000);
    const drain = await queue.processQueue();          // attempt 2 → over the cap (final)

    expect(sendFn).toHaveBeenCalledTimes(2);
    expect(drain).toEqual({ sent: 0, queued: 0, failed: 1 });
    const row = [...storage.rows.values()][0];
    expect(row).toMatchObject({ status: 'failed', last_error: SEND_GAVE_UP_MESSAGE });
    expect(row.last_error).not.toContain('try again');
  });

  // Breaks: an immediate send that hits the cap answers its caller with the
  // last attempt's "will try again" while the row says it gave up.
  it('answers the caller with the gave-up sentence when the cap is reached on that attempt', async () => {
    const sendFn = vi.fn(async () => { throw new Error('boom in the transport layer'); });
    const queue = new SendQueue({ maxRetries: 0 });
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });

    expect(await queue.enqueueAndSend(PAYLOAD)).toEqual({ status: 'failed', error: SEND_GAVE_UP_MESSAGE });
    expect([...storage.rows.values()][0].last_error).toBe(SEND_GAVE_UP_MESSAGE);
  });
});

// What breaks if this block fails: the outbox writes the recipients to app.log.
// A failed send's `error` is the server's reply ("550 <bob@…>: no such user",
// a greylisting 450 quoting the recipient) or our own refusal ("No encryption
// key for …", "Invalid recipient address(es): Jane Doe <…>"), and the
// permanent, dead-letter and retry lines each logged it. They now log the
// kind of failure; the text stays on the row, where the Outbox shows it.
describe('SendQueue failure lines — the kind of failure, never the text', () => {
  const ADDRESS = 'sentinel-rcpt@example.org';
  const NAME = 'Jane SENTINEL-Payroll';
  let storage: ReturnType<typeof makeFakeStorage>;
  let logs: CapturedLogs;

  beforeEach(() => {
    storage = makeFakeStorage();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-19T00:00:00Z'));
    logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  });
  afterEach(() => {
    logs.stop();
    vi.useRealTimers();
  });

  const queueWith = (sendFn: () => Promise<unknown>, config = {}) => {
    const queue = new SendQueue(config);
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });
    return queue;
  };

  // Breaks: "[Outbox] Send 1 permanently failed: No encryption key for <addr>".
  it('logs a permanent failure by kind and keeps the text on the row', async () => {
    const queue = queueWith(async () => ({
      success: false, transient: false, failure: 'OutgoingMimeError',
      error: `No encryption key for ${ADDRESS}, ${NAME} — import their key or send unencrypted`,
    }));

    expect(await queue.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'failed', error: expect.stringContaining(ADDRESS) });
    expect([...storage.rows.values()][0].last_error).toContain(ADDRESS);
    expect(logs.containing(ADDRESS)).toEqual([]);
    expect(logs.containing(NAME)).toEqual([]);
    expect(logs.containing('[Outbox] Send 1 permanently failed (OutgoingMimeError)')).toHaveLength(1);
  });

  // Breaks: the retry line and the dead-letter line quote a greylisting
  // reply that names the recipient, on every attempt.
  it('logs retries and the dead-letter by kind', async () => {
    const queue = queueWith(async () => ({
      success: false, transient: true, failure: 'EENVELOPE',
      error: `450 4.2.0 <${ADDRESS}>: Recipient address rejected: Greylisted`,
    }), { maxRetries: 1, baseRetryDelayMs: 1_000 });

    await queue.enqueueAndSend(PAYLOAD);
    await vi.advanceTimersByTimeAsync(2_000);
    await queue.processQueue();

    expect(logs.containing(ADDRESS)).toEqual([]);
    expect(logs.containing('[Outbox] Send 1 scheduled for retry 1/1 (EENVELOPE)')).toHaveLength(1);
    expect(logs.containing('[Outbox] Send 1 dead-lettered after 1 retries (EENVELOPE)')).toHaveLength(1);
  });

  // Breaks: a sendFn that throws has its message logged on the retry line.
  it('logs a thrown send by its class, and a result with no kind as unknown', async () => {
    const thrown = queueWith(async () => { throw new TypeError(`cannot read recipient ${ADDRESS}`); });
    expect(await thrown.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'queued' });

    const bare = queueWith(async () => ({ success: false, transient: false, error: `Invalid recipient address(es): ${NAME} <x>` }));
    expect(await bare.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'failed' });

    expect(logs.containing(ADDRESS)).toEqual([]);
    expect(logs.containing(NAME)).toEqual([]);
    expect(logs.containing('[Outbox] Send 1 scheduled for retry 1/5 (TypeError)')).toHaveLength(1);
    expect(logs.containing('[Outbox] Send 2 permanently failed (unknown)')).toHaveLength(1);
  });
});

describe('SendQueue.processQueue — a drain never sends the same mail twice', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let sendFn: Mock<any[], any>;
  let connected: boolean;
  let queue: SendQueue;

  beforeEach(() => {
    storage = makeFakeStorage();
    connected = true;
    sendFn = vi.fn(async () => ({ success: true, messageId: '<m@x>' }));
    queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => connected });
  });

  it('sends each due row exactly once and reports the tally', async () => {
    await queue.enqueueHeld(PAYLOAD, 0);
    await queue.enqueueHeld(PAYLOAD, 0);
    const result = await queue.processQueue();
    expect(result).toEqual({ sent: 2, queued: 0, failed: 0 });
    expect(sendFn).toHaveBeenCalledTimes(2);

    await queue.processQueue();                        // second drain: nothing left
    expect(sendFn).toHaveBeenCalledTimes(2);
  });

  // The reconnect drain and the periodic-timer drain can overlap; without the
  // guard both would pick up the same due row and send it twice.
  it('overlapping drains are serialized by the processing guard (no double send)', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    sendFn.mockImplementation(async () => { await gate; return { success: true, messageId: '<m@x>' }; });
    await queue.enqueueHeld(PAYLOAD, 0);

    const first = queue.processQueue();
    const second = await queue.processQueue();         // rejected by the guard, immediately
    expect(second).toEqual({ sent: 0, queued: 0, failed: 0 });
    release();
    expect(await first).toEqual({ sent: 1, queued: 0, failed: 0 });
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it('does nothing while offline (the mail stays queued for reconnect)', async () => {
    await queue.enqueueHeld(PAYLOAD, 0);
    connected = false;
    expect(await queue.processQueue()).toEqual({ sent: 0, queued: 0, failed: 0 });
    expect(sendFn).not.toHaveBeenCalled();
    expect(storage.rows.size).toBe(1);
  });

  it('stops attempting when the connection drops mid-drain and leaves the rest due', async () => {
    await queue.enqueueHeld(PAYLOAD, 0);
    await queue.enqueueHeld(PAYLOAD, 0);
    sendFn.mockImplementation(async () => { connected = false; return { success: true, messageId: '<m@x>' }; });

    const result = await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(1);           // the second row is not attempted
    expect(result).toEqual({ sent: 1, queued: 1, failed: 0 });
    expect(storage.rows.size).toBe(1);                 // still safely persisted
  });

  it('returns a zero tally when the queue is empty', async () => {
    expect(await queue.processQueue()).toEqual({ sent: 0, queued: 0, failed: 0 });
  });

  it('is inert (never throws) before initialize', async () => {
    expect(await new SendQueue().processQueue()).toEqual({ sent: 0, queued: 0, failed: 0 });
  });
});

// The Sent copy is the other half of "sent exactly once": SMTP has already
// accepted the message, so a retry here must APPEND only — never re-transmit —
// and providers that file the copy themselves (Gmail) must not get a duplicate.
describe('SendQueue Sent-folder APPEND', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let sendFn: Mock<any[], any>;
  let appendSentFn: Mock<any[], any>;
  let connected: boolean;

  const RAW = 'Message-ID: <m@x>\r\n\r\nbody';

  const makeQueue = (needsSentAppend: boolean, opts: { rawMessage?: string } = { rawMessage: RAW }) => {
    sendFn = vi.fn(async () => ({ success: true, messageId: '<m@x>', rawMessage: opts.rawMessage, needsSentAppend }));
    const queue = new SendQueue();
    queue.initialize({
      storage: storage as any,
      sendFn: sendFn as any,
      isConnected: () => connected,
      appendSentFn: appendSentFn as any,
    });
    return queue;
  };

  beforeEach(() => {
    storage = makeFakeStorage();
    connected = true;
    appendSentFn = vi.fn(async () => {});
    // Date only: a failed append is now parked in wall-clock seconds, so the
    // retry tests have to be able to arrive after the backoff.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-27T09:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Arrive past the longest append backoff, so a parked retry is due again. */
  const afterTheBackoff = () => vi.setSystemTime(Date.now() + 16 * 60_000);

  const onlyRow = () => [...storage.rows.values()][0];

  it('appends the exact submitted MIME + Message-ID, marking the row BEFORE the upload', async () => {
    let markedBeforeAppend: { accepted?: boolean; pending?: boolean } = {};
    appendSentFn.mockImplementation(async () => {
      const row = [...storage.rows.values()][0];
      markedBeforeAppend = { accepted: row?.smtp_accepted, pending: row?.sent_append_pending };
    });

    const result = await makeQueue(true).enqueueAndSend(PAYLOAD);
    expect(result.status).toBe('success');
    // Crash-safety: the marker exists while the append runs, so a crash here
    // resumes as append-only instead of re-sending.
    expect(markedBeforeAppend).toEqual({ accepted: true, pending: true });
    expect(appendSentFn).toHaveBeenCalledWith(RAW, '<m@x>', expect.objectContaining(PAYLOAD));
    expect(storage.rows.size).toBe(0);                 // completed → row gone
  });

  // Gmail files SMTP submissions into Sent itself; appending would show the user
  // two copies of every sent mail.
  it('does NOT append for providers that auto-file to Sent (needsSentAppend=false)', async () => {
    const result = await makeQueue(false).enqueueAndSend(PAYLOAD);
    expect(result.status).toBe('success');
    expect(appendSentFn).not.toHaveBeenCalled();
    expect(storage.rows.size).toBe(0);
  });

  it('skips the append when the raw MIME is missing (nothing to upload)', async () => {
    const result = await makeQueue(true, {}).enqueueAndSend(PAYLOAD);
    expect(result.status).toBe('success');
    expect(appendSentFn).not.toHaveBeenCalled();
    expect(storage.rows.size).toBe(0);
  });

  it('appends with an empty Message-ID rather than skipping when the send did not return one', async () => {
    sendFn = vi.fn(async () => ({ success: true, rawMessage: RAW, needsSentAppend: true }));
    const queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => connected, appendSentFn: appendSentFn as any });
    await queue.enqueueAndSend(PAYLOAD);
    expect(appendSentFn).toHaveBeenCalledWith(RAW, '', expect.objectContaining(PAYLOAD));
  });

  it('reports success when the append fails, keeps the marker, and completes it later WITHOUT re-sending', async () => {
    appendSentFn.mockRejectedValueOnce(new Error('IMAP offline'));
    const queue = makeQueue(true);

    const result = await queue.enqueueAndSend(PAYLOAD);
    expect(result.status).toBe('success');             // the SEND did succeed
    const row = [...storage.rows.values()][0];
    expect(row.sent_append_pending).toBe(true);        // marker retained for retry
    expect(row.smtp_accepted).toBe(true);

    afterTheBackoff();                                 // BEHAVIOUR CHANGE: the
    await queue.processQueue();                        // retry now waits out a backoff
    expect(appendSentFn).toHaveBeenCalledTimes(2);
    expect(sendFn).toHaveBeenCalledTimes(1);           // NEVER re-transmitted
    expect(storage.rows.size).toBe(0);
  });

  it('keeps retrying a deferred append while it keeps failing (marker survives)', async () => {
    appendSentFn.mockRejectedValue('IMAP offline');   // non-Error rejection too

    const queue = makeQueue(true);
    await queue.enqueueAndSend(PAYLOAD);
    await queue.processQueue();
    expect(storage.rows.size).toBe(1);
    expect([...storage.rows.values()][0].sent_append_pending).toBe(true);
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it('drops an append marker that has no MIME so it cannot loop forever', async () => {
    const id = await storage.savePendingSend(PAYLOAD);
    const row = storage.rows.get(id)!;
    row.smtp_accepted = true;
    row.sent_append_pending = true;
    row.raw_mime = null;
    row.status = 'append_pending';                     // not due → cannot be re-sent

    const queue = makeQueue(true);
    await queue.processQueue();
    expect(appendSentFn).not.toHaveBeenCalled();
    expect(storage.rows.size).toBe(0);
  });

  it('stops the append drain when the connection drops between rows', async () => {
    for (const _ of [0, 1]) {
      const id = await storage.savePendingSend(PAYLOAD);
      const row = storage.rows.get(id)!;
      row.smtp_accepted = true;
      row.sent_append_pending = true;
      row.raw_mime = RAW;
      row.status = 'append_pending';
    }
    appendSentFn.mockImplementation(async () => { connected = false; });

    await makeQueue(true).processQueue();
    expect(appendSentFn).toHaveBeenCalledTimes(1);
    expect(storage.rows.size).toBe(1);                 // the other marker is kept
  });

  // The crash window: SMTP accepted the message but the Sent copy never went up.
  // A restart must complete the APPEND and must NOT re-transmit the mail.
  it('a restart completes the Sent copy without re-sending the message', async () => {
    appendSentFn.mockRejectedValueOnce(new Error('IMAP offline'));
    const queue = makeQueue(true);
    await queue.enqueueAndSend(PAYLOAD);
    expect([...storage.rows.values()][0].status).toBe('append_pending');

    await queue.loadFromStorage();                     // startup crash-recovery
    expect([...storage.rows.values()][0].status).toBe('append_pending'); // NOT reset to pending
    afterTheBackoff();                                 // the deferred copy is due again
    await queue.processQueue();                        // the drain after restart

    expect(sendFn).toHaveBeenCalledTimes(1);           // never re-sent
    expect(appendSentFn).toHaveBeenCalledTimes(2);     // appended on the retry
    expect(storage.rows.size).toBe(0);
  });

  it('survives a storage failure while loading append-pending rows', async () => {
    const queue = makeQueue(true);
    storage.getAppendPendingSends = vi.fn(async () => { throw new Error('db locked'); }) as any;
    await expect(queue.processQueue()).resolves.toEqual({ sent: 0, queued: 0, failed: 0 });
  });

  // What breaks if these fail: ONE undeliverable Sent copy costs the whole app
  // an IMAP connection every single minute, for as long as it stays open.
  //
  // The live failure: the dedupe scan ahead of the APPEND wedged a 60s IMAP
  // command, the client recycled the connection as wedged, the APPEND on that
  // dead socket failed with "Not connected", and the marker survived — so the
  // next 60s drain did it all again. The append must back off like every other
  // retry, and must never come back as something that can be re-SENT.
  // CASA 6.2.1 / log privacy. Breaks: the IMAP failure's text (which can
  // quote the server, a folder the user named) becomes the row's text, which
  // the Outbox shows, or a log line.
  // Breaks: the Outbox's line for every mail sent names the user's mail domain.
  it.each([true, false])('names a sent message without its domain (Sent copy owed: %s)', async (needsSentAppend) => {
    const queue = makeQueue(needsSentAppend);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      sendFn.mockResolvedValue({ success: true, messageId: '<unique-1@sentinel.example>', rawMessage: 'raw', needsSentAppend });
      await queue.enqueueAndSend(PAYLOAD);
      expect(logs.containing('succeeded (messageId=unique-1)')).toHaveLength(1);
      expect(logs.containing('sentinel')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  it('stores a fixed sentence for a deferred Sent copy and logs only its kind', async () => {
    appendSentFn.mockRejectedValue(Object.assign(new Error('NO [TRYCREATE] sentinel-folder does not exist'), { code: 'TRYCREATE' }));
    const queue = makeQueue(true);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await queue.enqueueAndSend(PAYLOAD);
      afterTheBackoff();
      await queue.processQueue();

      expect(onlyRow().last_error).toBe(SENT_COPY_PENDING_MESSAGE);
      expect(logs.containing('sentinel')).toEqual([]);
      expect(logs.containing('(TRYCREATE)').length).toBeGreaterThanOrEqual(2);
    } finally {
      logs.stop();
    }
  });

  it('parks a failed append instead of retrying it on the very next drain', async () => {
    appendSentFn.mockRejectedValue(new Error('Not connected to IMAP server'));
    const queue = makeQueue(true);

    await queue.enqueueAndSend(PAYLOAD);
    expect(appendSentFn).toHaveBeenCalledTimes(1);

    await queue.processQueue();                        // a drain inside the backoff
    expect(appendSentFn).toHaveBeenCalledTimes(1);     // not tried again
    expect(onlyRow().next_retry_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(onlyRow().sent_append_pending).toBe(true);  // still owed
  });

  it('waits longer after each failure instead of hammering a fixed minute', async () => {
    appendSentFn.mockRejectedValue(new Error('Not connected to IMAP server'));
    const queue = makeQueue(true);

    await queue.enqueueAndSend(PAYLOAD);
    const firstWait = onlyRow().next_retry_at! - Math.floor(Date.now() / 1000);

    afterTheBackoff();
    await queue.processQueue();
    const secondWait = onlyRow().next_retry_at! - Math.floor(Date.now() / 1000);

    expect(appendSentFn).toHaveBeenCalledTimes(2);
    expect(secondWait).toBeGreaterThan(firstWait);
  });

  // The parking must not be mistaken for a send retry. `updatePendingSendAttempt`
  // sets status='pending', which is precisely what getDueSends hands back for
  // TRANSMISSION — using it here would re-send a message the server already has.
  it('never parks an append where the send drain could pick it up', async () => {
    appendSentFn.mockRejectedValue(new Error('Not connected to IMAP server'));
    const queue = makeQueue(true);

    await queue.enqueueAndSend(PAYLOAD);
    afterTheBackoff();
    await queue.processQueue();

    expect(onlyRow().status).toBe('append_pending');
    expect(sendFn).toHaveBeenCalledTimes(1);           // never re-transmitted
  });

  // The backoff is an optimisation, not a dependency: an older store that cannot
  // park a row must still finish the copy, the way it always did.
  it('still retries on the next drain when the store cannot park the append', async () => {
    appendSentFn.mockRejectedValueOnce(new Error('IMAP offline'));
    delete (storage as { deferAppendPending?: unknown }).deferAppendPending;
    const queue = makeQueue(true);

    await queue.enqueueAndSend(PAYLOAD);
    await queue.processQueue();                        // no parking → due at once

    expect(appendSentFn).toHaveBeenCalledTimes(2);
    expect(storage.rows.size).toBe(0);                 // the copy went up
  });

  // A store that throws while parking must not lose the copy: the marker is the
  // only record that one is still owed.
  it('keeps the marker when parking the append itself fails', async () => {
    appendSentFn.mockRejectedValue(new Error('IMAP offline'));
    storage.deferAppendPending = vi.fn(async () => { throw new Error('db locked'); }) as never;
    const queue = makeQueue(true);

    await expect(queue.enqueueAndSend(PAYLOAD)).resolves.toMatchObject({ status: 'success' });
    expect(onlyRow().sent_append_pending).toBe(true);
  });

  it('does not attempt any append when no appendSentFn is wired', async () => {
    const queue = new SendQueue();
    sendFn = vi.fn(async () => ({ success: true, messageId: '<m@x>', rawMessage: RAW, needsSentAppend: true }));
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });
    const result = await queue.enqueueAndSend(PAYLOAD);
    expect(result.status).toBe('success');
    expect(appendSentFn).not.toHaveBeenCalled();
    expect(storage.rows.size).toBe(0);
  });
});

describe('SendQueue.loadFromStorage — crash recovery', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let queue: SendQueue;

  beforeEach(() => {
    storage = makeFakeStorage();
    queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: vi.fn() as any, isConnected: () => true });
  });

  // A send stuck in 'executing' is one the app died in the middle of: it must be
  // retried (at-least-once), never left invisible in the outbox forever.
  it('resets sends stranded in executing back to pending, leaving failed ones alone', async () => {
    const stranded = await storage.savePendingSend(PAYLOAD);
    storage.rows.get(stranded)!.status = 'executing';
    const dead = await storage.savePendingSend(PAYLOAD);
    storage.rows.get(dead)!.status = 'failed';

    await queue.loadFromStorage();
    expect(storage.rows.get(stranded)!.status).toBe('pending');
    expect(storage.rows.get(dead)!.status).toBe('failed');
  });

  it('leaves an already-pending send exactly as it is', async () => {
    const pending = await storage.savePendingSend(PAYLOAD);
    await queue.loadFromStorage();
    expect(storage.rows.get(pending)!.status).toBe('pending');
  });

  it('never throws when the outbox table cannot be read', async () => {
    storage.getAllSends = vi.fn(async () => { throw new Error('db corrupt'); }) as any;
    await expect(queue.loadFromStorage()).resolves.toBeUndefined();
  });

  it('is a no-op before initialize', async () => {
    await expect(new SendQueue().loadFromStorage()).resolves.toBeUndefined();
  });
});

// What breaks if this suite goes red: "send later". Either the mail leaves
// immediately (a message the user deliberately delayed arriving at 2am), or it
// never leaves at all and sits in the outbox past its time with nothing saying
// so. Both are silent — nobody sees a scheduled mail not arrive until the
// recipient asks about it.
describe('SendQueue scheduled send', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let sendFn: Mock<any[], any>;
  let queue: SendQueue;
  const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;

  beforeEach(() => {
    storage = makeFakeStorage();
    sendFn = vi.fn(async () => ({ success: true, messageId: '<m@x>', needsSentAppend: false }));
    queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true });
  });

  it('persists the send immediately and transmits nothing', async () => {
    const at = inAnHour();
    const { id } = await queue.scheduleSend(PAYLOAD, at);
    expect(storage.rows.get(id)!.next_retry_at).toBe(at);
    expect(storage.rows.get(id)!.scheduled_at).toBe(at);   // the INTENT, not just a wait
    expect(sendFn).not.toHaveBeenCalled();
  });

  // Regression: the whole point. A drain (or ten, or an app restart) before the
  // chosen time must leave the mail exactly where it is.
  it('survives drains before its time without sending early', async () => {
    const { id } = await queue.scheduleSend(PAYLOAD, inAnHour());
    await queue.processQueue();
    await queue.processQueue();
    expect(sendFn).not.toHaveBeenCalled();
    expect(storage.rows.has(id)).toBe(true);
  });

  it('is transmitted by the first drain after its time', async () => {
    const at = Math.floor(Date.now() / 1000) + 60;
    const { id } = await queue.scheduleSend(PAYLOAD, at);
    await queue.processQueue();
    expect(sendFn).not.toHaveBeenCalled();

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((at + 1) * 1000);
    await queue.processQueue();
    vi.useRealTimers();

    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(storage.rows.has(id)).toBe(false);
  });

  // A time already past is not an error: "send at 9am" asked for at 10am means
  // send it. Rejecting it would strand the mail; holding it a day is worse.
  it('sends a past time on the next drain rather than rejecting it', async () => {
    await queue.scheduleSend(PAYLOAD, Math.floor(Date.now() / 1000) - 60);
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it('rescheduleSend moves a waiting send to the new time', async () => {
    const { id } = await queue.scheduleSend(PAYLOAD, inAnHour());
    const later = inAnHour() + 3600;
    expect(await queue.rescheduleSend(id, later)).toBe(true);
    expect(storage.rows.get(id)!.next_retry_at).toBe(later);
    expect(storage.rows.get(id)!.scheduled_at).toBe(later);
  });

  // Regression: showing a new delivery time for a mail that has already gone
  // out is a lie the user acts on ("I moved it to tomorrow" — it arrived now).
  it('rescheduleSend refuses once the send is no longer waiting', async () => {
    const { id } = await queue.scheduleSend(PAYLOAD, inAnHour());
    storage.rows.get(id)!.status = 'executing';
    expect(await queue.rescheduleSend(id, inAnHour() + 60)).toBe(false);
  });

  it('cancelHeld cancels a scheduled send outright', async () => {
    const { id } = await queue.scheduleSend(PAYLOAD, inAnHour());
    expect(await queue.cancelHeld(id)).toBe(true);
    await queue.processQueue();
    expect(sendFn).not.toHaveBeenCalled();
    expect(storage.rows.has(id)).toBe(false);
  });

  it('commitHeld is "send now": it drops the wait and transmits once', async () => {
    const { id } = await queue.scheduleSend(PAYLOAD, inAnHour());
    await queue.commitHeld(id);
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(storage.rows.has(id)).toBe(false);
  });

  // Transient vs permanent, at the moment a schedule fires: a blip must not
  // consume the message, and the retry must NOT look like a fresh schedule.
  it('retries a transient failure at its time and stops calling it scheduled', async () => {
    const at = Math.floor(Date.now() / 1000) + 60;
    const { id } = await queue.scheduleSend(PAYLOAD, at);
    sendFn.mockImplementationOnce(async () => { throw new Error('ECONNRESET socket hang up'); });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((at + 1) * 1000);
    await queue.commitHeld(id);
    vi.useRealTimers();

    const row = storage.rows.get(id)!;
    expect(row.status).toBe('pending');            // still queued, not consumed
    expect(row.retry_count).toBe(1);
    expect(row.scheduled_at).toBeNull();           // a backoff, not a schedule
  });

  // Idempotent re-run: a second drain must not transmit the same mail twice.
  it('does not send twice when the drain runs again after the schedule fired', async () => {
    const { id } = await queue.scheduleSend(PAYLOAD, Math.floor(Date.now() / 1000) - 1);
    await queue.processQueue();
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(storage.rows.has(id)).toBe(false);
  });

  it('refuses to schedule before initialize rather than dropping the mail silently', async () => {
    await expect(new SendQueue().scheduleSend(PAYLOAD, inAnHour())).rejects.toThrow('not initialized');
    await expect(new SendQueue().rescheduleSend(1, inAnHour())).rejects.toThrow('not initialized');
  });
});

// What breaks if this suite goes red: one message delivered twice. Two drains
// of one outbox (two queue instances on one database, or an immediate send
// racing the drain timer) both read the same row as due, both marked it
// 'executing' with a plain write, and both handed it to SMTP. A send is now
// CLAIMED with a compare-and-set before it is attempted, so exactly one
// attempt transmits it; and crash recovery only ever resets a send this
// process is not transmitting, so no mail is lost and none is doubled.
describe('SendQueue — one transmission per send', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  /** Every message SMTP was handed, in order. */
  let transmitted: unknown[];
  /** Holds each transmission open until released, so attempts overlap. */
  let release: () => void;
  let gate: Promise<void>;
  const slowSend = vi.fn(async (payload: unknown) => {
    transmitted.push(payload);
    await gate;
    return { success: true, messageId: '<m@x>', needsSentAppend: false };
  });
  const queueOver = (store = storage) => {
    const q = new SendQueue();
    q.initialize({ storage: store as any, sendFn: slowSend as any, isConnected: () => true });
    return q;
  };

  beforeEach(() => {
    storage = makeFakeStorage();
    transmitted = [];
    gate = new Promise((resolve) => { release = resolve; });
    slowSend.mockClear();
  });

  // Breaks: THE regression — two queues draining one outbox at once.
  it('sends each row exactly once when two queues drain one outbox at the same time', async () => {
    const ids = [await storage.savePendingSend({ ...PAYLOAD, subject: 'one' }), await storage.savePendingSend({ ...PAYLOAD, subject: 'two' })];
    const first = queueOver();
    const second = queueOver();

    const drains = Promise.all([first.processQueue(), second.processQueue()]);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const [a, b] = await drains;

    expect(transmitted).toHaveLength(2);
    expect(new Set(transmitted.map((p: any) => p.subject))).toEqual(new Set(['one', 'two']));
    expect(a.sent + b.sent).toBe(2);
    for (const id of ids) expect(storage.rows.has(id)).toBe(false);
  });

  /**
   * Hold the FIRST attempt to mark a send 'executing' until a drain has read
   * the due rows — the overlap an immediate send and the drain timer can have:
   * the drain reads the new row as due before the immediate send has marked it.
   */
  function markAfterTheDrainReads(store: ReturnType<typeof makeFakeStorage>): void {
    let dueRead!: () => void;
    const read = new Promise<void>((resolve) => { dueRead = resolve; });
    let first = true;
    const holdFirst = async () => { if (first) { first = false; await read; } };
    const due = store.getDueSends.bind(store);
    store.getDueSends = async (now: number) => { const rows = await due(now); dueRead(); return rows; };
    const claim = store.claimPendingSend.bind(store);
    store.claimPendingSend = async (id: number, now: number) => { await holdFirst(); return claim(id, now); };
    const mark = store.updatePendingSendStatus.bind(store);
    store.updatePendingSendStatus = async (id: number, status: string) => { if (status === 'executing') await holdFirst(); return mark(id, status); };
  }

  // Breaks: an immediate send (smtp:send, an unsubscribe mail, an RSVP) and
  // the drain timer both pick up the new row — it is due the moment it is saved.
  it('sends an immediate send once when a drain runs at the same moment', async () => {
    markAfterTheDrainReads(storage);
    const queue = queueOver();
    const sent = queue.enqueueAndSend(PAYLOAD);
    const drained = queue.processQueue();
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await Promise.all([sent, drained]);

    expect(transmitted).toHaveLength(1);
    expect(storage.rows.size).toBe(0);
  });

  // Same, across two queues: the claim alone decides.
  it('sends an immediate send once when another queue drains the outbox meanwhile', async () => {
    markAfterTheDrainReads(storage);
    const sent = queueOver().enqueueAndSend(PAYLOAD);
    const drained = queueOver().processQueue();
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await Promise.all([sent, drained]);

    expect(transmitted).toHaveLength(1);
  });

  // A send cancelled (Undo) or moved after the drain read it is not claimed.
  it('does not transmit a send that stopped waiting after it was read', async () => {
    const id = await storage.savePendingSend(PAYLOAD);
    const realDue = storage.getDueSends.bind(storage);
    storage.getDueSends = async (now: number) => {
      const due = await realDue(now);
      storage.rows.get(id)!.next_retry_at = Math.floor(Date.now() / 1000) + 3600; // moved to later
      return due;
    };
    release();

    const result = await queueOver().processQueue();

    expect(transmitted).toHaveLength(0);
    expect(result).toEqual({ sent: 0, queued: 1, failed: 0 });
    expect(storage.rows.get(id)!.status).toBe('pending');
  });

  // Breaks: reconnecting (drainOutboxForAccount) or switching back to an
  // account re-ran the crash reset WHILE a send of this process was being
  // transmitted: the row went back to 'pending' and the next drain sent it again.
  it('never resets a send it is transmitting, however often the outbox is reloaded', async () => {
    const queue = queueOver();
    await queue.loadFromStorage();                       // start-up recovery
    const id = await storage.savePendingSend(PAYLOAD);
    const drained = queue.processQueue();
    await new Promise((resolve) => setImmediate(resolve));
    expect(storage.rows.get(id)!.status).toBe('executing');

    await queue.loadFromStorage();                       // a reconnect, mid-send
    expect(storage.rows.get(id)!.status).toBe('executing');
    release();
    await drained;
    await queue.processQueue();                          // the next drain finds nothing

    expect(transmitted).toHaveLength(1);
  });

  // Even the first load of a queue leaves its own in-flight send alone.
  it('leaves an in-flight send alone even on the queue\'s first load', async () => {
    const queue = queueOver();
    const id = await storage.savePendingSend(PAYLOAD);
    const drained = queue.processQueue();
    await new Promise((resolve) => setImmediate(resolve));

    await queue.loadFromStorage();
    expect(storage.rows.get(id)!.status).toBe('executing');
    release();
    await drained;
    expect(transmitted).toHaveLength(1);
  });

  // No lost mail: a send the app died in the middle of (still 'executing' in
  // the database at start-up) is reset once and transmitted.
  it('still retries a send left executing by a crash', async () => {
    const id = await storage.savePendingSend(PAYLOAD);
    storage.rows.get(id)!.status = 'executing';
    release();
    const queue = queueOver();

    await queue.loadFromStorage();
    await queue.processQueue();

    expect(transmitted).toHaveLength(1);
    expect(storage.rows.has(id)).toBe(false);
  });

  // A failure to claim is a failure to start, not to send: retried later.
  it('leaves a send queued when the claim itself fails', async () => {
    const id = await storage.savePendingSend(PAYLOAD);
    storage.claimPendingSend = async () => { throw new Error('SQLITE_BUSY'); };
    release();

    expect(await queueOver().processQueue()).toEqual({ sent: 0, queued: 1, failed: 0 });
    expect(transmitted).toHaveLength(0);
    expect(storage.rows.get(id)!.status).toBe('pending');
  });

  // A store without the compare-and-set (an older stand-in) still sends.
  it('claims by a plain status write on a store without the compare-and-set', async () => {
    const { claimPendingSend: _omit, ...plain } = storage;
    const id = await storage.savePendingSend(PAYLOAD);
    release();

    await queueOver(plain as typeof storage).processQueue();

    expect(transmitted).toHaveLength(1);
    expect(storage.rows.has(id)).toBe(false);
  });

  // Breaks: a queue moved to another account's database — its lock and its
  // in-flight sends then describe the wrong outbox.
  it('refuses to be re-pointed at another outbox, and may be re-wired to its own', () => {
    const queue = queueOver();
    expect(() => queue.initialize({ storage: storage as any, sendFn: slowSend as any, isConnected: () => false })).not.toThrow();
    expect(() => queue.initialize({ storage: makeFakeStorage() as any, sendFn: slowSend as any, isConnected: () => true }))
      .toThrow(/cannot be re-pointed/);
  });
});

// What breaks if this block fails: a message written on a train, or while the
// office server is down, is given up on after a few minutes; or one the server
// may already have taken is sent again without end.
describe('SendQueue — a server that cannot be reached', () => {
  const MINUTE = 60;
  const DAY = 24 * 60 * MINUTE;
  let storage: ReturnType<typeof makeFakeStorage>;
  let sendFn: Mock;
  let givenUp: Mock<() => void>;
  let queue: SendQueue;
  let connected: boolean;

  const unreached = { success: false, transient: true, failure: 'no-connection', error: 'connect ECONNREFUSED' };
  const nowSec = () => Math.floor(Date.now() / 1000);
  const row = (id: number) => storage.rows.get(id)!;
  /** A message in the outbox since now. */
  const add = async (): Promise<number> => {
    const id = await storage.savePendingSend(PAYLOAD);
    row(id).created_at = nowSec();
    return id;
  };
  /** Let time pass with the app's own drain running, once a minute. */
  const run = async (seconds: number) => {
    for (let passed = 0; passed < seconds; passed += MINUTE) {
      vi.setSystemTime(Date.now() + MINUTE * 1000);
      await queue.processQueue();
    }
  };
  const wire = () => {
    const made = new SendQueue();
    made.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => connected, onGivenUp: givenUp });
    return made;
  };

  beforeEach(() => {
    storage = makeFakeStorage();
    connected = true;
    sendFn = vi.fn(async () => unreached);
    givenUp = vi.fn<() => void>();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-19T00:00:00Z'));
    queue = wire();
  });
  afterEach(() => { vi.useRealTimers(); });

  // Regression (workflow-tools-1): five tries, all used up within eight minutes
  // of no network, and the message was marked as failed for good.
  it('keeps a message waiting through an hour with no network, then sends it once', async () => {
    const id = await add();
    await run(60 * MINUTE);
    expect(row(id)).toMatchObject({ status: 'pending', retry_count: 0, last_error: SEND_WAITING_FOR_SERVER_MESSAGE });

    sendFn.mockImplementation(async () => ({ success: true }));
    const before = sendFn.mock.calls.length;
    await run(60 * MINUTE);
    expect(sendFn.mock.calls.length).toBe(before + 1);
    expect(storage.rows.size).toBe(0);
    expect(givenUp).not.toHaveBeenCalled();
  });

  it.each(['not-connected', 'not-initialized'])('does not count a try made with no sending connection (%s)', async (failure) => {
    sendFn.mockImplementation(async () => ({ ...unreached, failure }));
    const id = await add();
    await run(60 * MINUTE);
    expect(row(id)).toMatchObject({ status: 'pending', retry_count: 0 });
  });

  // Breaks: the waits grow to hours, and mail leaves long after the network is back.
  it('never waits more than 15 minutes between two tries', async () => {
    const id = await add();
    let longest = 0;
    for (let i = 0; i < 200; i++) {
      vi.setSystemTime(Math.max(Date.now(), (row(id).next_retry_at ?? 0) * 1000));
      await queue.processQueue();
      longest = Math.max(longest, row(id).next_retry_at! - nowSec());
    }
    expect(longest).toBe(15 * MINUTE);
  });

  // Breaks: a message no server will ever take waits in silence for ever.
  it('stops after three days, says why, and tells the user', async () => {
    const id = await add();
    await run(3 * DAY - 30 * MINUTE);
    expect(row(id).status).toBe('pending');
    expect(givenUp).not.toHaveBeenCalled();
    await run(60 * MINUTE);
    expect(row(id)).toMatchObject({ status: 'failed', last_error: SEND_NO_SERVER_MESSAGE });
    expect(givenUp).toHaveBeenCalledTimes(1);
  });

  // Breaks: a laptop closed from Friday to Tuesday gives up on the first try of
  // Tuesday morning, before its Wi-Fi is up.
  it('does not give up on the first tries after days asleep, or after a restart', async () => {
    const id = await add();
    await run(60 * MINUTE); // an hour offline, then the lid is closed
    vi.setSystemTime(Date.now() + 4 * DAY * 1000);
    await queue.processQueue();
    expect(row(id).status).toBe('pending');
    queue = wire();
    await run(2 * MINUTE);
    expect(row(id).status).toBe('pending');
    await run(30 * MINUTE); // awake, and still nothing answers
    expect(row(id).status).toBe('failed');
  });

  // Breaks: a message scheduled for next week has "waited" a week when its time comes.
  it('counts the three days from the time a scheduled message was due', async () => {
    const id = await storage.scheduleSend(PAYLOAD, nowSec() + 7 * DAY);
    row(id).created_at = nowSec();
    vi.setSystemTime(Date.now() + 7 * DAY * 1000);
    await run(2 * DAY);
    expect(row(id).status).toBe('pending');
    await run(DAY + 30 * MINUTE);
    expect(row(id).status).toBe('failed');
    expect(givenUp).toHaveBeenCalledTimes(1);
  });

  it('keeps a message waiting when its age cannot be read', async () => {
    const id = await add();
    await run(3 * DAY - 30 * MINUTE);
    storage.getAllSends = async () => { throw new Error('database is locked'); };
    await run(60 * MINUTE);
    expect(row(id).status).toBe('pending');
  });

  // THE safety rule: a connection lost after the message was handed over keeps
  // the five-try limit, or the recipient gets a copy for every try of three days.
  it('still gives up after the retry limit when a connection was made', async () => {
    sendFn.mockImplementation(async () => ({ success: false, transient: true, failure: 'ESOCKET', error: 'read ECONNRESET' }));
    const id = await add();
    await run(DAY);
    expect(sendFn).toHaveBeenCalledTimes(6); // the first try and five retries
    expect(row(id)).toMatchObject({ status: 'failed', last_error: SEND_GAVE_UP_MESSAGE });
    expect(givenUp).toHaveBeenCalledTimes(1);
  });

  // Breaks: tries that never left this computer, between two that did, hide the
  // limit or reset it.
  it('keeps the count of real failures across tries that never connected', async () => {
    const lost = { success: false, transient: true, failure: 'ESOCKET', error: 'x' };
    const id = await add();
    sendFn.mockResolvedValueOnce(lost).mockResolvedValueOnce(lost);
    await run(60 * MINUTE);
    expect(row(id)).toMatchObject({ status: 'pending', retry_count: 2 });
  });

  // Breaks: ten waiting messages each wait out a two-minute connect timeout, one
  // after another, on every drain.
  it('stops a drain at the first message that cannot reach the server', async () => {
    await add(); await add(); await add();
    vi.setSystemTime(Date.now() + 1000);
    expect(await queue.processQueue()).toEqual({ sent: 0, queued: 3, failed: 0 });
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  // Breaks: back online, and the message still waits out the rest of its 15 minutes.
  it('makes only the messages that waited for the server due when it is back', async () => {
    const id = await add();
    await run(60 * MINUTE);
    const scheduled = await storage.scheduleSend(PAYLOAD, nowSec() + DAY);
    const held = await storage.savePendingSend(PAYLOAD, nowSec() + 20);
    const moved = await add(); // failed once, then moved to a time the user chose
    Object.assign(row(moved), { last_error: SEND_WAITING_FOR_SERVER_MESSAGE, scheduled_at: nowSec() + DAY, next_retry_at: nowSec() + DAY });
    const greylisted = await add();
    Object.assign(row(greylisted), { last_error: '450 later', retry_count: 1, next_retry_at: nowSec() + 300 });

    await queue.wakeUnreached();
    expect((await storage.getDueSends(nowSec())).map((send) => send.id)).toEqual([id]);
    expect(row(scheduled).next_retry_at).toBe(nowSec() + DAY);
    expect(row(held).next_retry_at).toBe(nowSec() + 20);

    // And the waits start short again.
    await queue.processQueue();
    expect(row(id).next_retry_at! - nowSec()).toBe(15);
  });

  it('waking never throws: not before it is wired, nor when the outbox cannot be read', async () => {
    await expect(new SendQueue().wakeUnreached()).resolves.toBeUndefined();
    storage.getAllSends = async () => { throw new Error('locked'); };
    await expect(queue.wakeUnreached()).resolves.toBeUndefined();
  });

  // Breaks: a notice for a failure the composer is already showing the user.
  it('tells the user only about a message nobody was watching', async () => {
    sendFn.mockImplementation(async () => ({ success: false, transient: false, failure: 'EENVELOPE', error: 'refused' }));
    const retried = await add(); // the user pressed Retry on a failed one
    row(retried).last_error = SEND_GAVE_UP_MESSAGE;
    await queue.processQueue();
    expect(givenUp).not.toHaveBeenCalled();

    await storage.scheduleSend(PAYLOAD, nowSec() + 10);
    await run(MINUTE);
    expect(givenUp).toHaveBeenCalledTimes(1);
  });

  // The app was started with no network, or the server refused the sign-in: no
  // connection was ever opened, so nothing is tried. These messages waited without
  // end, with no reason in the Outbox and no word to the user.
  describe('with no sending connection', () => {
    beforeEach(() => { connected = false; });

    it('says why a message waits, tries nothing, and sends it once connected', async () => {
      const id = await add();
      await run(2 * MINUTE);
      expect(row(id)).toMatchObject({ status: 'pending', retry_count: 0, last_error: SEND_NO_CONNECTION_MESSAGE });
      const written = vi.spyOn(storage, 'updatePendingSendAttempt');
      await run(60 * MINUTE);
      expect(written).not.toHaveBeenCalled(); // once, not at every look
      expect(sendFn).not.toHaveBeenCalled();

      connected = true;
      sendFn.mockImplementation(async () => ({ success: true }));
      await run(MINUTE);
      expect(sendFn).toHaveBeenCalledTimes(1);
      expect(storage.rows.size).toBe(0);
    });

    // Breaks: every start of the app calls the messages in the Outbox stuck for a
    // moment, before the window had the time to connect.
    it('leaves the rows alone in the first moments, and reports nothing', async () => {
      const id = await add();
      expect(await queue.processQueue()).toEqual({ sent: 0, queued: 0, failed: 0 });
      vi.setSystemTime(Date.now() + 10_000);
      expect(await queue.processQueue()).toEqual({ sent: 0, queued: 0, failed: 0 });
      expect(row(id).last_error ?? null).toBeNull();
      // A connection in between starts the wait anew.
      vi.setSystemTime(Date.now() + 10_000);
      connected = true;
      sendFn.mockImplementation(async () => ({ success: true }));
      await queue.processQueue();
      connected = false;
      const next = await add();
      await queue.processQueue();
      expect(row(next).last_error ?? null).toBeNull();
    });

    it('stops after three days, says why, and tells the user once', async () => {
      const ids = [await add(), await add()];
      await run(3 * DAY - 30 * MINUTE);
      expect(ids.map((id) => row(id).status)).toEqual(['pending', 'pending']);
      expect(givenUp).not.toHaveBeenCalled();
      await run(60 * MINUTE);
      for (const id of ids) expect(row(id)).toMatchObject({ status: 'failed', last_error: SEND_NO_SERVER_MESSAGE });
      expect(givenUp).toHaveBeenCalledTimes(1);
      expect(sendFn).not.toHaveBeenCalled();
    });

    // Breaks: a laptop opened on Tuesday gives up on Friday's mail before its Wi-Fi is up.
    it('does not give up in the first minutes after days asleep, or after a restart', async () => {
      const id = await add();
      await run(60 * MINUTE);
      vi.setSystemTime(Date.now() + 4 * DAY * 1000);
      await run(10 * MINUTE);
      expect(row(id).status).toBe('pending');
      queue = wire();
      await run(10 * MINUTE);
      expect(row(id).status).toBe('pending');
      await run(10 * MINUTE); // awake for a quarter of an hour, and still no connection
      expect(row(id).status).toBe('failed');
    });

    // Breaks: Undo, or the time the user chose, is lost to a message about the server.
    it('touches no message that is held for Undo, scheduled, or being sent', async () => {
      const scheduled = await storage.scheduleSend(PAYLOAD, nowSec() + 5 * DAY);
      const sending = await add();
      row(sending).status = 'executing';
      const copyOwed = await add();
      await storage.markSendAppendPending(copyOwed, 'mime', '<m@x>');
      await run(4 * DAY);
      const held = await storage.savePendingSend(PAYLOAD, nowSec() + 90);
      await run(MINUTE);
      expect(row(scheduled)).toMatchObject({ status: 'pending', next_retry_at: row(scheduled).scheduled_at });
      expect(row(held)).toMatchObject({ status: 'pending' });
      expect(row(sending).status).toBe('executing');
      expect(row(copyOwed).status).toBe('append_pending');
      for (const id of [scheduled, held, sending, copyOwed]) expect(row(id).last_error ?? null).toBeNull();
    });

    // Its three days start when it was due, not when it was written.
    it('counts from the time a scheduled message was due, and keeps the count of real failures', async () => {
      const id = await storage.scheduleSend(PAYLOAD, nowSec() + 7 * DAY);
      Object.assign(row(id), { created_at: nowSec(), retry_count: 2 });
      vi.setSystemTime(Date.now() + 7 * DAY * 1000);
      await run(2 * DAY);
      expect(row(id)).toMatchObject({ status: 'pending', retry_count: 2, last_error: SEND_NO_CONNECTION_MESSAGE });
    });

    // Breaks: an outbox that cannot be read is taken for one with nothing in it, or changed.
    it('changes nothing when the outbox cannot be read, and looks again', async () => {
      const id = await add();
      await run(MINUTE);
      const read = vi.spyOn(storage, 'getDueSends').mockRejectedValueOnce(new Error('database is locked'));
      await expect(run(MINUTE)).rejects.toThrow('database is locked');
      expect(row(id).status).toBe('pending');
      read.mockRestore();
      await run(MINUTE);
      expect(row(id).last_error).toBe(SEND_NO_CONNECTION_MESSAGE);
    });

    // Breaks: one failed write, and the message is taken for one being sent: no
    // drain picks it up again before the next start of the app.
    it.each([['the reason', 'updatePendingSendAttempt', MINUTE], ['the end of the wait', 'markPendingSendFailed', 3 * DAY]] as const)(
      'keeps a message waiting when %s cannot be written, and writes it later', async (_what, write, waited) => {
        const id = await add();
        vi.spyOn(storage, write).mockRejectedValueOnce(new Error('disk full'));
        await expect(run(waited + MINUTE)).rejects.toThrow('disk full');
        expect(row(id).status).toBe('pending');
        await run(MINUTE);
        expect(row(id).last_error).toBe(write === 'markPendingSendFailed' ? SEND_NO_SERVER_MESSAGE : SEND_NO_CONNECTION_MESSAGE);
      });

    // Two drains, or a cancel, between the read and the write.
    it('leaves a message alone that somebody else took first', async () => {
      const id = await add();
      await run(MINUTE);
      vi.spyOn(storage, 'claimPendingSend').mockResolvedValue(false);
      await run(4 * DAY);
      expect(row(id)).toMatchObject({ status: 'pending' });
      expect(givenUp).not.toHaveBeenCalled();
    });

    // Breaks: it waited for days, was refused at last, and nobody is told.
    it('tells the user when the message is refused after such a wait', async () => {
      await add();
      await run(5 * MINUTE);
      connected = true;
      sendFn.mockImplementation(async () => ({ success: false, transient: false, failure: 'EENVELOPE', error: 'refused' }));
      await run(MINUTE);
      expect(givenUp).toHaveBeenCalledTimes(1);
    });
  });
});

describe('SendQueue — what a message is called and who gets it', () => {
  type Sent = SendEmailOptions & { queued: NonNullable<SendEmailOptions['queued']> };
  const REFUSED = ['gone@x.example'];
  const partly = () => ({ success: true, messageId: '<m@x>', needsSentAppend: false, refused: REFUSED });
  let storage: ReturnType<typeof makeFakeStorage>;
  let sendFn: Mock<any[], any>;
  const told = { givenUp: vi.fn(), refused: vi.fn(), started: vi.fn() };
  const wire = (over: Record<string, unknown> = {}) => {
    const queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn: sendFn as any, isConnected: () => true,
      onGivenUp: told.givenUp, onPartlyRefused: told.refused, onAttemptStarted: told.started, ...over });
    return queue;
  };
  const rows = () => [...storage.rows.values()];
  const sentAs = () => sendFn.mock.calls.map(([payload]) => (payload as Sent).queued);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-24T09:00:00Z'));
    storage = makeFakeStorage();
    sendFn = vi.fn(async () => ({ success: true, messageId: '<m@x>', needsSentAppend: false }));
  });
  afterEach(() => vi.useRealTimers());

  // Breaks (W8): THE regression. The app ends after the server took the message
  // and before the row was marked: the recipient gets it twice, as two messages.
  it('sends a message again after a crash under the name it had', async () => {
    let crash = () => { /* set below */ };
    sendFn.mockImplementationOnce(() => new Promise((_resolve, reject) => { crash = () => reject(new Error('ended')); }));
    const { messageId } = await wire().enqueueHeld(PAYLOAD, 0);
    void wire().processQueue();
    await vi.waitFor(() => expect(rows()[0]!.status).toBe('executing'));

    const afterRestart = wire();
    await afterRestart.loadFromStorage();
    await afterRestart.processQueue();
    expect(sentAs().map((queued) => queued.messageId)).toEqual([messageId, messageId]);
    crash();
  });

  // Breaks: two messages share a name, and the second is dropped as a copy; or
  // the window decides what a message is called and who gets it.
  it('names every message itself, on every way into the Outbox', async () => {
    const queue = wire({ newMessageId: (() => { let n = 0; return () => `<${++n}@own.example>`; })() });
    const forged = { ...PAYLOAD, queued: { messageId: '<forged@x>', at: 5, dateMs: 5, onlyTo: ['a@b.com'] } };
    await queue.enqueueAndSend(forged);
    await queue.enqueueHeld(forged, 5000);
    await queue.scheduleSend(forged, Date.now() / 1000 + 60);
    const at = Date.now() / 1000;
    expect(sentAs()).toEqual([{ messageId: '<1@own.example>', at }]);
    expect(rows().map((row) => (row.payload as Sent).queued)).toEqual([{ messageId: '<2@own.example>', at }, { messageId: '<3@own.example>', at }]);
    expect((await wire().enqueueHeld({ ...PAYLOAD, from: 'Me <me@mine.example>' }, 5000)).messageId).toMatch(/^<\d+\.\w+@mine\.example>$/);
  });

  // Breaks (W1): THE regression. The message counts as sent and leaves the
  // Outbox, and the person it did not reach is never heard of.
  it.each([[false], [true]])('keeps the message for the people the server refused (Sent copy owed: %s)', async (needsSentAppend) => {
    sendFn.mockResolvedValueOnce({ ...partly(), needsSentAppend, rawMessage: 'raw' });
    const queue = wire({ appendSentFn: async () => {} });
    const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'sent', refused: REFUSED, sent: 1, failed: 0 });

    expect(rows()).toMatchObject([{ status: 'failed', last_error: SEND_PARTLY_REFUSED_MESSAGE }]);
    expect((rows()[0]!.payload as Sent)).toMatchObject({ ...PAYLOAD, queued: { messageId: '<m@x>', at: Date.now() / 1000, dateMs: Date.now(), onlyTo: REFUSED } });
    // Nothing is sent again by itself.
    vi.setSystemTime(Date.now() + 86_400_000);
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(1);
    // The window was open and has the answer; nobody else is told.
    expect(told.refused).not.toHaveBeenCalled();
  });

  // "Retry" of the copy that is kept for the people the server refused.
  describe('a kept copy that is sent again and fails', () => {
    const MINUTE = 60_000;
    /** The copy as the Outbox has it after the first send, with Retry pressed. */
    const retried = async (over: Record<string, unknown> = {}) => {
      sendFn.mockResolvedValueOnce(partly());
      const queue = wire(over);
      const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
      await queue.commitHeld(id);
      const [copy] = rows();
      Object.assign(copy!, { status: 'pending', retry_count: 0, next_retry_at: null, created_at: Date.now() / 1000 });
      return { queue, copy: copy! };
    };

    // Breaks: THE regression. The row says that the server did not accept the
    // message, as if nobody had it, and the user writes it to everybody anew.
    it('says again that everyone else has it when they are refused again', async () => {
      const { queue, copy } = await retried();
      sendFn.mockResolvedValueOnce({ success: false, transient: false, failure: 'EENVELOPE', error: 'The server did not accept a recipient.', refused: REFUSED });
      await queue.processQueue();
      expect(rows()).toMatchObject([{ id: copy.id, status: 'failed', last_error: SEND_PARTLY_REFUSED_MESSAGE }]);
      expect((rows()[0]!.payload as Sent).queued.onlyTo).toEqual(REFUSED);
    });

    // Breaks: another reason (the sign-in, the size) is reported as wrong addresses, or without the word about the others.
    it('names another reason, and that the others have it', async () => {
      const { queue } = await retried();
      sendFn.mockResolvedValueOnce({ success: false, transient: false, failure: 'EAUTH', error: 'The server refused the sign-in.' });
      await queue.processQueue();
      expect(rows()).toMatchObject([{ status: 'failed', last_error: `The server refused the sign-in. ${SEND_OTHERS_HAVE_IT_MESSAGE}` }]);
    });

    // Breaks: the same after the last of its tries, and after one that threw.
    it('says so as well while it is tried again, and when it is given up', async () => {
      const { queue } = await retried();
      sendFn.mockRejectedValue(new Error('unexpected'));
      await queue.processQueue();
      expect(rows()).toMatchObject([{ status: 'pending', last_error: `${SEND_ATTEMPT_FAILED_MESSAGE} ${SEND_OTHERS_HAVE_IT_MESSAGE}` }]);
      for (let i = 0; i < 20 && rows()[0]!.status !== 'failed'; i++) {
        vi.setSystemTime(Date.now() + 60 * MINUTE);
        await queue.processQueue();
      }
      expect(rows()).toMatchObject([{ status: 'failed', last_error: `${SEND_GAVE_UP_MESSAGE} ${SEND_OTHERS_HAVE_IT_MESSAGE}` }]);
    });

    // Breaks: and after three days without the server, with a sending connection or without one.
    it.each([[true], [false]])('says so when the server was not reached for days (connected: %s)', async (connected) => {
      let isUp = true;
      const { queue } = await retried({ isConnected: () => isUp });
      isUp = connected;
      sendFn.mockResolvedValue({ success: false, transient: true, failure: 'no-connection', error: 'connect ECONNREFUSED' });
      for (let i = 0; i < 3 * 24 * 12 + 12 && rows()[0]!.status !== 'failed'; i++) {
        vi.setSystemTime(Date.now() + 5 * MINUTE);
        await queue.processQueue();
      }
      expect(rows()).toMatchObject([{ status: 'failed', last_error: `${SEND_NO_SERVER_MESSAGE} ${SEND_OTHERS_HAVE_IT_MESSAGE}` }]);
    });

    // Breaks: an ordinary message that nobody got claims that somebody has it.
    it('says nothing of others about a message nobody got', async () => {
      const refusal = 'The server did not accept a recipient.';
      sendFn.mockResolvedValueOnce({ success: false, transient: false, failure: 'EENVELOPE', error: refusal, refused: REFUSED });
      expect(await wire().enqueueAndSend(PAYLOAD)).toEqual({ status: 'failed', error: refusal });
      expect(rows()).toMatchObject([{ status: 'failed', last_error: refusal }]);
    });
  });

  // Breaks: the commit that comes after an earlier drain sent it says only "sent".
  it('names them to a commit that comes late', async () => {
    sendFn.mockResolvedValueOnce(partly());
    const queue = wire();
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);
    await queue.processQueue();
    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'sent', refused: REFUSED });
  });

  // Breaks: a message scheduled for the night reaches two of three people and nobody is told.
  it('tells the user about one nobody was watching', async () => {
    sendFn.mockResolvedValueOnce(partly());
    const queue = wire();
    await queue.scheduleSend(PAYLOAD, Date.now() / 1000 + 60);
    vi.setSystemTime(Date.now() + 61_000);
    await queue.processQueue();
    expect(told.refused).toHaveBeenCalledTimes(1);
    expect(told.givenUp).not.toHaveBeenCalled();
  });

  // Breaks: a full disk at that moment turns a message that went out into one that is sent again.
  it('still reports a sent message when that copy cannot be kept', async () => {
    sendFn.mockResolvedValueOnce(partly());
    const queue = wire();
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);
    storage.savePendingSend = async () => { throw new Error('disk full'); };
    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'sent', refused: REFUSED });
    expect(rows()).toEqual([]);
  });

  // Breaks (W20): THE regression. "Discard" on a message that is being sent
  // answers that it will not go, and it arrives.
  it('does not discard a message that is being sent, and does one that waits', async () => {
    let finish = () => { /* set below */ };
    sendFn.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ success: true, messageId: '<m@x>' }); }));
    const queue = wire();
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);
    const drain = queue.processQueue();
    await vi.waitFor(() => expect(told.started).toHaveBeenCalledTimes(1));
    expect(await queue.discard(id)).toBe(false);
    expect(storage.rows.has(id)).toBe(true);
    finish();
    await drain;

    const waiting = await queue.enqueueHeld(PAYLOAD, 5000);
    expect(await queue.discard(waiting.id)).toBe(true);
    expect(rows()).toEqual([]);
    // Sent by another run of the app: not this queue's, and still not to be thrown away.
    const elsewhere = await queue.enqueueHeld(PAYLOAD, 0);
    storage.rows.get(elsewhere.id)!.status = 'executing';
    expect(await queue.discard(elsewhere.id)).toBe(false);
    await expect(new SendQueue().discard(1)).rejects.toThrow();
  });

  // Breaks: "Discard" on a message the recipient already has, while its copy is
  // being put into Sent, answers that it was not sent.
  it('does not discard one the server has taken while its Sent copy is uploaded', async () => {
    sendFn.mockResolvedValueOnce({ success: true, messageId: '<m@x>', needsSentAppend: true, rawMessage: 'raw' });
    let uploaded = () => { /* set below */ };
    const queue = wire({ appendSentFn: () => new Promise<void>((resolve) => { uploaded = resolve; }) });
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);
    const drain = queue.processQueue();
    await vi.waitFor(() => expect(rows()[0]!.status).toBe('append_pending'));
    expect(await queue.discard(id)).toBe(false);
    expect(storage.rows.has(id)).toBe(true);
    uploaded();
    await drain;
    expect(rows()).toEqual([]);
  });

  describe('a message nobody waits for any more', () => {
    const refusedForGood = () => ({ success: false, transient: false, failure: 'EENVELOPE', error: 'no' });
    const outcomes = [['refused for good', refusedForGood, 1, 0], ['refused for some', partly, 0, 1]] as const;

    // Breaks: THE regression. The window says that the message goes out by
    // itself, the drain already running sends it, the server refuses it, and
    // the user, whose draft is gone, is never told.
    it.each(outcomes)('is announced when a drain that was already running sends it (%s)', async (_name, answer, givenUp, refused) => {
      let finish = () => { /* set below */ };
      sendFn.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ success: true, messageId: '<a@x>' }); }));
      sendFn.mockResolvedValueOnce(answer());
      const queue = wire();
      await queue.enqueueHeld(PAYLOAD, 0);
      const drain = queue.processQueue();
      await vi.waitFor(() => expect(sendFn).toHaveBeenCalledTimes(1));
      const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
      expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'queued' });
      finish();
      await drain;
      expect(sendFn).toHaveBeenCalledTimes(2);
      expect([told.givenUp.mock.calls.length, told.refused.mock.calls.length]).toEqual([givenUp, refused]);
    });

    // Breaks: the app is closed within the Undo time and sends the message at
    // the next start; that it was refused then is only a number by the Outbox.
    it.each(outcomes)('is announced when it is from before this start of the app (%s)', async (_name, answer, givenUp, refused) => {
      await wire().enqueueHeld(PAYLOAD, 5000);
      vi.setSystemTime(Date.now() + 60_000);
      sendFn.mockResolvedValueOnce(answer());
      const afterRestart = wire();
      await afterRestart.loadFromStorage();
      await afterRestart.processQueue();
      expect([told.givenUp.mock.calls.length, told.refused.mock.calls.length]).toEqual([givenUp, refused]);
    });

    // Breaks: the window is closed right after Send (on a Mac the app goes on);
    // the message goes out when its Undo time is over, is refused, and that is told to nobody.
    it.each(outcomes)('is announced when its window was closed meanwhile (%s)', async (_name, answer, givenUp, refused) => {
      sendFn.mockResolvedValueOnce(answer());
      const queue = wire();
      await queue.enqueueHeld(PAYLOAD, 5000);
      queue.windowGone();
      vi.setSystemTime(Date.now() + 6000);
      await queue.processQueue();
      expect([told.givenUp.mock.calls.length, told.refused.mock.calls.length]).toEqual([givenUp, refused]);
    });

    // Breaks: the Outbox could not be written when the message was released, or
    // a calendar answer was given offline: "it will be sent", and then silence.
    it('is announced after a release that failed, and after an answer given offline', async () => {
      sendFn.mockResolvedValue(refusedForGood());
      let connected = true;
      const queue = wire({ isConnected: () => connected });
      const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
      const release = storage.clearSendHold;
      storage.clearSendHold = async () => { throw new Error('locked'); };
      expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'deferred' });
      storage.clearSendHold = release;
      vi.setSystemTime(Date.now() + 6000);
      await queue.processQueue();
      expect(told.givenUp).toHaveBeenCalledTimes(1);

      connected = false;
      expect(await queue.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'queued' });
      connected = true;
      await queue.processQueue();
      expect(told.givenUp).toHaveBeenCalledTimes(2);
    });

    // Breaks: what the window has just said comes a second time as a notice of
    // the system, for a message it still waits for or one retried by hand.
    it('is not one the window has the answer for', async () => {
      sendFn.mockResolvedValue(refusedForGood());
      const queue = wire();
      const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
      // Another account's outbox is first looked at after a message was put into it.
      await queue.loadFromStorage();
      expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'failed' });
      queue.windowGone();
      Object.assign(storage.rows.get(id)!, { status: 'pending', next_retry_at: null });
      await queue.processQueue();
      expect(sendFn).toHaveBeenCalledTimes(2);
      expect(told.givenUp).not.toHaveBeenCalled();

      // Nor one that was announced already, and is retried by hand from the Outbox.
      const afterRestart = wire();
      const old = storage.rows.get(id)!;
      Object.assign(old, { status: 'pending', next_retry_at: null });
      await afterRestart.loadFromStorage();
      await afterRestart.processQueue();
      expect(told.givenUp).toHaveBeenCalledTimes(1);
      Object.assign(old, { status: 'pending', next_retry_at: null, last_error: null });
      await afterRestart.processQueue();
      expect(sendFn).toHaveBeenCalledTimes(4);
      expect(told.givenUp).toHaveBeenCalledTimes(1);
    });
  });

  // Breaks (W21): the connection is back, a new message goes out at once, and the
  // one that timed out before it sits in the Outbox for another quarter of an hour.
  it('sends what waited for an answer as soon as another message goes through', async () => {
    const timedOut = { success: false, transient: true, failure: 'ETIMEDOUT', error: 'silent' };
    const greylisted = { success: false, transient: true, failure: 'EENVELOPE', error: 'reply code 450' };
    const queue = wire();
    sendFn.mockResolvedValueOnce(timedOut).mockResolvedValueOnce(greylisted);
    const first = await queue.enqueueHeld(PAYLOAD, 0);
    const second = await queue.enqueueHeld(PAYLOAD, 0);
    await queue.processQueue();
    expect(rows().map((row) => row.retry_count)).toEqual([1, 1]);

    vi.setSystemTime(Date.now() + 2000); // long before the next try
    await queue.enqueueHeld(PAYLOAD, 0);
    expect(await queue.processQueue()).toMatchObject({ sent: 2 });
    // The one the server asked to wait keeps waiting.
    expect(storage.rows.has(first.id)).toBe(false);
    expect(storage.rows.get(second.id)).toMatchObject({ status: 'pending', retry_count: 1 });
  });

  it('makes one that timed out due when the connection is opened again', async () => {
    sendFn.mockResolvedValueOnce({ success: false, transient: true, failure: 'ESOCKET', error: 'lost' });
    const queue = wire();
    const { id } = await queue.enqueueHeld(PAYLOAD, 0);
    await queue.processQueue();
    await queue.wakeUnreached();
    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'sent' });
  });

  // Breaks: a message too large for the line uses up its five tries at once,
  // because the small ones around it go through.
  it('lets a message that failed in this drain keep its wait', async () => {
    const queue = wire();
    sendFn.mockResolvedValueOnce({ success: false, transient: true, failure: 'ETIMEDOUT', error: 'silent' });
    const large = await queue.enqueueHeld(PAYLOAD, 0);
    await queue.enqueueHeld(PAYLOAD, 0);
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(2);
    expect(storage.rows.get(large.id)!.next_retry_at).toBe(Date.now() / 1000 + 15);
  });

  describe('one that keeps timing out while others go out', () => {
    const silent = { success: false, transient: true, failure: 'ETIMEDOUT', error: 'silent' };
    const LARGE = { ...PAYLOAD, subject: 'large' };
    const triesOfLarge = () => sendFn.mock.calls.filter(([payload]) => (payload as SendEmailOptions).subject === 'large').length;
    const sendSmall = async (queue: SendQueue) => { await queue.enqueueHeld(PAYLOAD, 0); await queue.processQueue(); };

    // Breaks: a message with a large file is given up for good within a minute,
    // because every small one that goes out uses up one of its five tries.
    it('is tried early once, and that try does not count', async () => {
      sendFn.mockImplementation(async (payload: SendEmailOptions) => (payload.subject === 'large' ? silent : { success: true, messageId: '<m@x>' }));
      const queue = wire();
      const { id } = await queue.enqueueHeld(LARGE, 0);
      await queue.processQueue();
      const turn = Date.now() / 1000 + 15;
      for (let n = 0; n < 5; n++) { vi.setSystemTime(Date.now() + 2000); await sendSmall(queue); }
      expect(triesOfLarge()).toBe(2);
      // Its turn is where it was: put off with every early try, it would never come.
      expect(storage.rows.get(id)).toMatchObject({ status: 'pending', retry_count: 1, next_retry_at: turn });

      // Then it is tried as ever, and that counts.
      vi.setSystemTime(turn * 1000);
      await sendSmall(queue);
      expect(triesOfLarge()).toBe(3);
      expect(storage.rows.get(id)).toMatchObject({ status: 'pending', retry_count: 2 });

      // The connection was opened again: that is news for it, too.
      const next = Date.now() / 1000 + 30;
      vi.setSystemTime(Date.now() + 4000);
      await queue.wakeUnreached();
      await queue.processQueue();
      expect(triesOfLarge()).toBe(4);
      expect(storage.rows.get(id)).toMatchObject({ status: 'pending', retry_count: 2, next_retry_at: next });

      // An early try that is still silent when its turn has come is that turn.
      await queue.wakeUnreached();
      sendFn.mockImplementationOnce(async () => { vi.setSystemTime(next * 1000); return silent; });
      await queue.processQueue();
      expect(storage.rows.get(id)).toMatchObject({ status: 'pending', retry_count: 3, next_retry_at: next + 60 });
    });

    // Breaks: after two timeouts of a server that hung, the first message that
    // goes through again no longer takes the waiting one with it.
    it('goes with the first that goes through, however often it timed out before', async () => {
      sendFn.mockResolvedValueOnce(silent).mockResolvedValueOnce(silent);
      const queue = wire();
      const { id } = await queue.enqueueHeld(LARGE, 0);
      await queue.processQueue();
      vi.setSystemTime(Date.now() + 15_000);
      await queue.processQueue();
      expect(storage.rows.get(id)).toMatchObject({ retry_count: 2 });
      await sendSmall(queue);
      expect(storage.rows.has(id)).toBe(false);
    });

    // Breaks: a Retry by hand of one that was due early waits for less than the
    // first of its five waits, and does not count as a try.
    it('counts a try by hand from the start', async () => {
      sendFn.mockResolvedValue(silent);
      const queue = wire();
      const { id } = await queue.enqueueHeld(LARGE, 0);
      await queue.processQueue();
      await queue.wakeUnreached();
      Object.assign(storage.rows.get(id)!, { retry_count: 0 });
      await queue.processQueue();
      expect(storage.rows.get(id)).toMatchObject({ status: 'pending', retry_count: 1, next_retry_at: Date.now() / 1000 + 15 });
    });

    // Breaks: a message that can never go is tried for ever.
    it('is still given up after its five tries', async () => {
      sendFn.mockImplementation(async (payload: SendEmailOptions) => (payload.subject === 'large' ? silent : { success: true, messageId: '<m@x>' }));
      const queue = wire();
      const { id } = await queue.enqueueHeld(LARGE, 0);
      for (let minute = 0; minute < 30; minute++) { await sendSmall(queue); vi.setSystemTime(Date.now() + 60_000); }
      expect(storage.rows.get(id)).toMatchObject({ status: 'failed', last_error: SEND_GAVE_UP_MESSAGE });
      expect(told.givenUp).toHaveBeenCalledTimes(1);
      expect(triesOfLarge()).toBe(7);
    });
  });
});

// The app ends, or the connection breaks, after the mail server got the whole
// message and before its answer came. The mail may have been delivered, and
// nothing here can find out: sending it again by itself wrote to people twice.
describe('SendQueue — a message that was handed over and never confirmed', () => {
  let storage: ReturnType<typeof makeFakeStorage>;
  let queue: SendQueue;
  let answer: (payload: SendEmailOptions, hooks: SendHooks) => Promise<any>;
  const sendFn = vi.fn((payload: SendEmailOptions, hooks: SendHooks) => answer(payload, hooks));
  const onMaybeSent = vi.fn();
  const onGivenUp = vi.fn();
  const lost = async (_payload: SendEmailOptions, { onHandedOver }: SendHooks) => {
    onHandedOver?.();
    return { success: false, maybeSent: true, transient: false, failure: 'ECONNECTION', error: 'socket closed' };
  };
  const startApp = () => {
    queue = new SendQueue();
    queue.initialize({ storage: storage as any, sendFn, isConnected: () => true, onMaybeSent, onGivenUp });
  };
  const row = (id = 1) => storage.rows.get(id)!;

  beforeEach(() => {
    storage = makeFakeStorage();
    answer = lost;
    for (const fn of [sendFn, onMaybeSent, onGivenUp]) fn.mockClear();
    setLogSink({ write: () => {} });
    startApp();
  });
  afterEach(() => setLogSink(null));

  // Breaks (LV84-2): the row says 'executing' while the server has the mail, so
  // the next start takes it for one that never left and sends it a second time.
  it('is marked in the moment itself, before the server has answered', async () => {
    let atHandOver = '';
    answer = async (_payload, hooks) => {
      expect(row().status).toBe('executing');
      hooks.onHandedOver?.();
      atHandOver = row().status;
      return { success: true, messageId: '<m@x>' };
    };
    expect(await queue.enqueueAndSend(PAYLOAD)).toEqual({ status: 'success', messageId: '<m@x>' });
    expect(atHandOver).toBe(HANDED_OVER_STATUS);
    expect(storage.rows.size).toBe(0); // confirmed: nothing is left to wonder about
  });

  // Breaks (LV84-2): the app is ended in that moment and the next start sends the
  // mail again by itself; or it stays "sending" for ever and nobody is told.
  it('waits for the user after a restart, and they are told', async () => {
    await queue.enqueueHeld(PAYLOAD, 0);
    await storage.updatePendingSendStatus(1, HANDED_OVER_STATUS);
    await storage.savePendingSend(PAYLOAD);
    await storage.updatePendingSendStatus(2, 'executing');
    startApp();
    answer = async () => ({ success: true });
    await queue.loadFromStorage();
    await queue.processQueue();
    expect(row()).toMatchObject({ status: 'failed', last_error: SEND_MAYBE_SENT_MESSAGE });
    expect(onMaybeSent).toHaveBeenCalledOnce();
    // The other one was stopped earlier, so nobody has it: it must still leave.
    expect(sendFn).toHaveBeenCalledOnce();
    expect(storage.rows.has(2)).toBe(false);
    // Said once, not at every reconnect.
    await queue.loadFromStorage();
    expect(onMaybeSent).toHaveBeenCalledOnce();
  });

  // Breaks (EX89-2): only the server's "OK" is lost, and the queue sends the same
  // mail again a few seconds later, up to five times.
  it('is not sent again by itself when the answer got lost', async () => {
    const result = await queue.enqueueAndSend(PAYLOAD);
    expect(result).toEqual({ status: 'failed', error: SEND_MAYBE_SENT_MESSAGE, maybeSent: true });
    expect(row()).toMatchObject({ status: 'failed', last_error: SEND_MAYBE_SENT_MESSAGE, retry_count: 0 });
    await queue.wakeUnreached();
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledOnce();
  });

  // Breaks: a send that breaks before the hand-over is held back too, and mail
  // written on a bad connection never leaves.
  it('is retried as before when the connection broke earlier', async () => {
    answer = async () => ({ success: false, transient: true, failure: 'ECONNECTION', error: 'socket closed' });
    expect(await queue.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'queued' });
    expect(row()).toMatchObject({ status: 'pending', retry_count: 1 });
  });

  // Breaks: a server that answers "try later" to the whole message is not
  // believed, and greylisted mail stops leaving.
  it('is retried as before when the server answered that it did not take it', async () => {
    answer = async (_payload, { onHandedOver }) => {
      onHandedOver?.();
      return { success: false, transient: true, failure: 'EMESSAGE', error: '451 later' };
    };
    expect(await queue.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'queued' });
    expect(row()).toMatchObject({ status: 'pending', retry_count: 1 });
  });

  // Breaks: the user is told "this message was not sent" about one that people
  // may have, or, with the window closed, nothing at all.
  it('is announced as what it is when nobody was watching', async () => {
    await queue.scheduleSend(PAYLOAD, Math.floor(Date.now() / 1000) - 1);
    await queue.processQueue();
    expect(onMaybeSent).toHaveBeenCalledOnce();
    expect(onGivenUp).not.toHaveBeenCalled();
  });

  // Breaks: the window reads only "failed" and tells the user to send it again.
  it('is told to the window that sent it, which needs no notice', async () => {
    const { id } = await queue.enqueueHeld(PAYLOAD, 5000);
    expect(await queue.commitHeld(id)).toMatchObject({ outcome: 'failed', maybeSent: true, error: SEND_MAYBE_SENT_MESSAGE, failed: 1 });
    expect(onMaybeSent).not.toHaveBeenCalled();
    // One that was refused is not.
    answer = async () => ({ success: false, transient: false, error: 'no' });
    const refused = await queue.enqueueHeld(PAYLOAD, 5000);
    expect((await queue.commitHeld(refused.id)).maybeSent).toBeUndefined();
  });

  // Breaks: the user's own Retry or Discard no longer works on such a message.
  it('goes out again, or away, when the user says so', async () => {
    await queue.enqueueAndSend(PAYLOAD);
    answer = async () => ({ success: true });
    await storage.updatePendingSendStatus(1, 'pending'); // what Retry does
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledTimes(2);
    expect(sendFn.mock.calls[1]![0].queued?.messageId).toBe(sendFn.mock.calls[0]![0].queued?.messageId);
    expect(storage.rows.size).toBe(0);

    answer = lost;
    await queue.enqueueAndSend(PAYLOAD);
    expect(await queue.discard(2)).toBe(true);
    expect(storage.rows.size).toBe(0);
  });

  // Breaks: it can be thrown out of the Outbox while it is on its way, and the
  // user is told that it will not be sent.
  it('cannot be discarded while the server still has to answer', async () => {
    let discarded: boolean | undefined;
    answer = async (_payload, { onHandedOver }) => {
      onHandedOver?.();
      discarded = await queue.discard(1);
      return { success: true };
    };
    await queue.enqueueAndSend(PAYLOAD);
    expect(discarded).toBe(false);
  });

  // Breaks: a send function that throws after the hand-over is taken for one that
  // sent nothing, and the mail goes out twice.
  it('is kept the same way when the send function throws after it', async () => {
    answer = async (_payload, { onHandedOver }) => { onHandedOver?.(); throw new Error('unexpected'); };
    expect(await queue.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'failed', maybeSent: true });
  });

  // Breaks: the copy kept for refused recipients no longer says that the others
  // have the message, and the user writes to them again.
  it('says that the others have it when only some were still to get it', async () => {
    await storage.savePendingSend({ ...PAYLOAD, queued: { messageId: '<m@x>', at: 1, onlyTo: ['b@x'] } });
    await queue.processQueue();
    expect(row().last_error).toBe(`${SEND_MAYBE_SENT_MESSAGE} ${SEND_OTHERS_HAVE_IT_MESSAGE}`);
  });

  // Breaks: the note cannot be written (disk full, database closed) and the send
  // itself is stopped, or the app ends with an error nobody caught.
  it.each([
    ['answers with an error', async () => { throw new Error('disk full'); }],
    ['throws at once', () => { throw new Error('closed'); }],
  ])('is sent all the same when the store %s', async (_how, broken) => {
    answer = async (_payload, { onHandedOver }) => {
      const write = storage.updatePendingSendStatus;
      storage.updatePendingSendStatus = broken as typeof write;
      onHandedOver?.();
      storage.updatePendingSendStatus = write;
      return { success: true };
    };
    expect(await queue.enqueueAndSend(PAYLOAD)).toMatchObject({ status: 'success' });
  });

  // Breaks: the server took the mail, its row could not be removed, and the mail
  // is put back in the queue as "not sent" and goes out twice.
  it('counts as sent when only its row could not be brought up to date', async () => {
    answer = async (_payload, { onHandedOver }) => { onHandedOver?.(); return { success: true, messageId: '<m@x>' }; };
    storage.deletePendingSend = async () => { throw new Error('disk full'); };
    expect(await queue.enqueueAndSend(PAYLOAD)).toEqual({ status: 'success', messageId: '<m@x>' });
    expect(row().status).toBe(HANDED_OVER_STATUS);
    await queue.processQueue();
    expect(sendFn).toHaveBeenCalledOnce();
  });
});
