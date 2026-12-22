// Outbox — crash-safe, persist-first retry queue for SMTP sends.
//
// Mirrors the IMAP OperationQueue: every send is written to pending_sends BEFORE
// the SMTP submit, so an offline or failed send is never lost. On success the row
// is deleted; on a transient failure it is rescheduled with exponential backoff;
// after maxRetries (or on a permanent failure) it becomes a 'failed' dead-letter
// the user can see and retry manually.
//
// The queue is transport-agnostic: it is given a `sendFn` (the main process wires
// this to sendEmailFromMain) and an `isConnected` probe, so it stays pure and
// unit-testable with no Electron/SMTP dependency.

import type { SendEmailOptions, SendResult } from '../types/smtp';
import type { IEmailStorage, PendingSendRecord } from '../types/storage';
import { failureCause } from '../utils/error-diagnostic';
import { logger } from '../utils/logger';

export type SendFn = (payload: SendEmailOptions) => Promise<SendResult>;

/**
 * What an Outbox row says when the send function itself threw (it is not
 * expected to): the error's message can quote anything, so a fixed sentence
 * (CASA 6.2.1). The send is kept and retried.
 */
export const SEND_ATTEMPT_FAILED_MESSAGE = 'This message could not be sent. Sarv Inbox will try again.';

/**
 * What an Outbox row says while a sent message's copy in the Sent folder is
 * still owed: the IMAP failure's message can quote the server, so a fixed
 * sentence (CASA 6.2.1).
 */
export const SENT_COPY_PENDING_MESSAGE = 'Sent. Its copy in the Sent folder could not be saved yet; Sarv Inbox will try again.';

/**
 * What an Outbox row says for a send that failed for a reason not recognised,
 * with no server reply code to name (the desktop's outboxSendFailure). Also
 * what a send given up on under 1.5.3 or earlier says once storage migration
 * v108 has replaced the server's words it kept (CASA 6.2.1).
 */
export const SEND_NOT_SENT_MESSAGE = 'This message could not be sent.';

/**
 * What an Outbox row says once the queue has given up on a send that kept
 * failing for a passing reason (the retry cap): nothing retries it now until
 * the user does, so never "will try again". No count either: a manual Retry
 * keeps the row's retry count, so a number here would undercount.
 */
export const SEND_GAVE_UP_MESSAGE = 'This message could not be sent after repeated attempts.';

/**
 * Uploads a copy of an already-sent message into the IMAP Sent folder and
 * reconciles the local Sent row's UID by Message-ID. Injected by the main
 * process (it needs the IMAP connection), so the queue stays transport-agnostic.
 * Must be idempotent: it may be called again after a crash, so it should dedupe
 * by Message-ID before appending. Throws if the append could not be completed
 * (e.g. IMAP offline) so the marker is kept and retried.
 */
export type AppendSentFn = (rawMime: string, messageId: string, payload: SendEmailOptions) => Promise<void>;

export interface SendQueueConfig {
  maxRetries: number;
  baseRetryDelayMs: number;
  maxRetryDelayMs: number;
}

/**
 * How many sent ids a queue remembers for {@link SendQueue.commitHeld}. A
 * commit follows its send within the undo window (seconds), so this only has
 * to outlast the sends of one busy window; the cap keeps a long session flat.
 */
const SENT_IDS_KEPT = 256;

const DEFAULT_CONFIG: SendQueueConfig = {
  maxRetries: 5,
  baseRetryDelayMs: 15_000, // 15s, doubling each attempt
  maxRetryDelayMs: 15 * 60_000, // capped at 15m
};

export type SendQueueStatus = 'success' | 'queued' | 'failed';

export interface SendQueueResult {
  status: SendQueueStatus;
  messageId?: string;
  error?: string;
}

/**
 * What became of ONE held send after {@link SendQueue.commitHeld}:
 *   * `sent`      — SMTP took it (the row is gone, or only its Sent copy is
 *                   owed) — whether this commit sent it or an earlier drain of
 *                   this queue did (the hold ran out before the commit came);
 *   * `queued`    — still in the outbox, due: offline, retrying, or being sent now;
 *   * `failed`    — refused for good; it waits in the Outbox as failed;
 *   * `deferred`  — in the outbox, but releasing the hold failed: the hold runs
 *                   out on its own and the next drain sends it;
 *   * `not-found` — no such send in this outbox, and none this queue sent:
 *                   nothing was released (it was discarded, or never existed).
 */
export type HeldCommitOutcome = 'sent' | 'queued' | 'failed' | 'deferred' | 'not-found';

export interface HeldCommitResult {
  outcome: HeldCommitOutcome;
  /** The stored reason, for `failed`. Shown to the user, never logged: it can quote recipients. */
  error?: string;
  /** The whole drain this commit ran (every due send, not just this one). */
  sent: number;
  queued: number;
  failed: number;
}

export class SendQueue {
  private config: SendQueueConfig;
  private storage: IEmailStorage | null = null;
  private sendFn: SendFn | null = null;
  private appendSentFn: AppendSentFn | null = null;
  private isConnected: () => boolean = () => false;
  /** This queue's drain lock: one drain of its outbox at a time. */
  private processing = false;
  /** Sends this queue is attempting right now (claimed, not yet settled). */
  private readonly inFlight = new Set<number>();
  /** Crash recovery has run for this outbox (once per queue — see loadFromStorage). */
  private recovered = false;
  /**
   * The ids of sends SMTP accepted through this queue, oldest first, capped at
   * {@link SENT_IDS_KEPT}. A held send whose hold runs out before the window's
   * commit arrives is sent by the drain and its row deleted, so the row alone
   * cannot tell "sent a moment ago" from "discarded": this can. Row ids are
   * AUTOINCREMENT (never reused), and there is one queue per outbox for the
   * life of the process, so an id here is that send and no other.
   */
  private readonly sentIds = new Set<number>();

  constructor(config: Partial<SendQueueConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /** Whether {@link initialize} has wired this queue to an account's storage and send path. */
  isInitialized(): boolean {
    return !!this.storage && !!this.sendFn;
  }

  /**
   * Wire this queue to ONE account's outbox. It can be wired again (a new send
   * path, a new connectivity probe) but never to a different database: the
   * drain lock and the in-flight set describe the rows of the outbox it was
   * created for, and a queue moved to another database mid-drain would write
   * one account's row ids into the other's. One queue per database, always —
   * the main process keeps exactly one per account's storage.
   */
  initialize(deps: {
    storage: IEmailStorage;
    sendFn: SendFn;
    isConnected: () => boolean;
    /** Optional Sent-folder APPEND (durable Sent copy). When omitted, sends are
     *  submitted as before with no Sent APPEND. */
    appendSentFn?: AppendSentFn;
  }): void {
    if (this.storage && this.storage !== deps.storage) {
      throw new Error('A send queue belongs to one outbox; it cannot be re-pointed at another');
    }
    this.storage = deps.storage;
    this.sendFn = deps.sendFn;
    this.appendSentFn = deps.appendSentFn ?? null;
    this.isConnected = deps.isConnected;
  }

  /**
   * Exponential backoff (in ms) for the delay BEFORE the next attempt, given the
   * number of attempts already made. Capped; no jitter needed since a single
   * client drains serially.
   */
  private backoffMs(attemptsMade: number): number {
    const delay = this.config.baseRetryDelayMs * 2 ** attemptsMade;
    return Math.min(delay, this.config.maxRetryDelayMs);
  }

  /**
   * Persist-first enqueue + immediate attempt. This is the smtp:send path:
   * - always persisted first (never lost)
   * - if offline, left pending (due now) to drain on reconnect → 'queued'
   * - otherwise sent immediately → 'success' | 'queued' (retry) | 'failed'
   */
  async enqueueAndSend(payload: SendEmailOptions): Promise<SendQueueResult> {
    if (!this.storage || !this.sendFn) {
      throw new Error('SendQueue not initialized');
    }

    const id = await this.storage.savePendingSend(payload);

    if (!this.isConnected()) {
      logger.info(`[Outbox] Offline — send ${id} queued`);
      return { status: 'queued' };
    }

    return this.attempt(id, payload, 0);
  }

  /**
   * Persist a send but HOLD its transmission for `holdMs` (the undo window). The
   * mail is durable in the outbox immediately — a crash during the hold can only
   * DELAY delivery (the next drain after `holdMs` sends it), never lose it. This
   * replaces the old renderer-memory-only 5s delay where a quit/crash lost the
   * whole email. Returns the persisted rowid so the caller can commit or cancel.
   */
  async enqueueHeld(payload: SendEmailOptions, holdMs: number): Promise<{ id: number }> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    // The second the hold ENDS, rounded up: never before now + holdMs. Rounding
    // the start down instead (floor(now) + ceil(hold)) ended the hold up to a
    // second early, so the drain sent the mail while Undo was still on screen.
    // No hold at all is due at once.
    const endsAtMs = Date.now() + holdMs;
    const nextRetryAt = holdMs > 0 ? Math.ceil(endsAtMs / 1000) : Math.floor(endsAtMs / 1000);
    const id = await this.storage.savePendingSend(payload, nextRetryAt);
    logger.info(`[Outbox] Send ${id} persisted, held ${holdMs}ms for undo`);
    return { id };
  }

  /**
   * The undo window elapsed: release the hold and drain now so the held send is
   * transmitted immediately. Reuses the normal drain (attempt + Sent-append +
   * dead-letter), so held sends get every crash-safety guarantee.
   *
   * Reports what became of THIS send ({@link HeldCommitOutcome}), read back
   * from the outbox — an id that names no send is `not-found`, never a success,
   * unless this queue itself saw SMTP accept it: the hold can run out a beat
   * before the window's commit timer fires, and then the drain has already
   * sent it and deleted its row. A failure to read the outbox at all throws:
   * then nothing true can be said.
   */
  async commitHeld(id: number): Promise<HeldCommitResult> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    const counts = { sent: 0, queued: 0, failed: 0 };
    if (!(await this.findSend(id))) {
      if (this.sentIds.has(id)) {
        logger.info(`[Outbox] Commit of send ${id}: already sent by an earlier drain`);
        return { outcome: 'sent', ...counts };
      }
      logger.warn(`[Outbox] Commit of send ${id} ignored: no such send`);
      return { outcome: 'not-found', ...counts };
    }
    let after: PendingSendRecord | undefined;
    try {
      await this.storage.clearSendHold(id);
      Object.assign(counts, await this.processQueue());
      after = await this.findSend(id);
    } catch (error) {
      // The send is in the outbox, and its hold runs out on its own: the next
      // drain sends it. The kind of failure only — never its message.
      logger.warn(`[Outbox] Commit of send ${id} deferred (${failureCause(error)})`);
      return { outcome: 'deferred', ...counts };
    }
    if (!after || after.smtpAccepted || after.status === 'append_pending') return { outcome: 'sent', ...counts };
    if (after.status === 'failed') return { outcome: 'failed', error: after.lastError ?? undefined, ...counts };
    return { outcome: 'queued', ...counts };
  }

  /** Remember that SMTP accepted send `id` (see {@link sentIds}); the oldest is forgotten past the cap. */
  private noteSent(id: number): void {
    this.sentIds.add(id);
    if (this.sentIds.size > SENT_IDS_KEPT) {
      const oldest = this.sentIds.values().next().value;
      if (oldest !== undefined) this.sentIds.delete(oldest);
    }
  }

  /** One send of this outbox by id, or undefined. Throws when the outbox cannot be read. */
  private async findSend(id: number): Promise<PendingSendRecord | undefined> {
    return (await this.storage!.getAllSends()).find((send) => send.id === id);
  }

  /**
   * User pressed Undo within the window: drop the still-held send. Returns false
   * when it was already committed/executing (too late to unsend) — the caller
   * then leaves the optimistic UI as sent.
   */
  async cancelHeld(id: number): Promise<boolean> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    const cancelled = await this.storage.cancelHeldSend(id);
    logger.info(`[Outbox] Undo send ${id}: ${cancelled ? 'cancelled (was held)' : 'too late (already committed)'}`);
    return cancelled;
  }

  /**
   * Persist a send the user asked to deliver LATER. Same durability as the undo
   * hold — the row exists before this resolves — but it also records the intent
   * in `scheduled_at`, so a 30-second schedule can still be told apart from a
   * 30-second undo window (both are just "a future next_retry_at" otherwise).
   *
   * `sendAt` is a UTC epoch in SECONDS. A time already in the past is not an
   * error: the drain picks it up on the next pass and the mail goes now, which
   * is what "send it at 9am" means when it is already 10am.
   */
  async scheduleSend(payload: SendEmailOptions, sendAt: number): Promise<{ id: number }> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    const id = await this.storage.scheduleSend(payload, Math.floor(sendAt));
    logger.info(`[Outbox] Send ${id} scheduled for ${new Date(sendAt * 1000).toISOString()}`);
    return { id };
  }

  /**
   * Move a still-waiting scheduled send to a new time. Returns false when the
   * drain already has it — at that point the mail is on its way and a new
   * delivery time would be a lie.
   */
  async rescheduleSend(id: number, sendAt: number): Promise<boolean> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    const moved = await this.storage.rescheduleSend(id, Math.floor(sendAt));
    logger.info(
      moved
        ? `[Outbox] Send ${id} rescheduled for ${new Date(sendAt * 1000).toISOString()}`
        : `[Outbox] Reschedule of send ${id} ignored: no longer waiting`,
    );
    return moved;
  }

  /**
   * Claim a send for one attempt (see IEmailStorage.claimPendingSend): true
   * only for the ONE caller that moved it from due 'pending' to 'executing'.
   * A store without the compare-and-set (a test stand-in) is claimed by a
   * plain status write, as before.
   */
  private async claim(id: number): Promise<boolean> {
    if (typeof this.storage!.claimPendingSend === 'function') {
      return this.storage!.claimPendingSend(id, Math.floor(Date.now() / 1000));
    }
    await this.storage!.updatePendingSendStatus(id, 'executing');
    return true;
  }

  /**
   * Execute one attempt for a persisted send and update its row accordingly.
   * Only after claiming it: a send another drain (or an immediate send) has
   * already claimed, or one cancelled or moved since it was read, is left
   * alone and reported as still queued — never transmitted a second time.
   */
  private async attempt(id: number, payload: SendEmailOptions, attemptsMade: number): Promise<SendQueueResult> {
    // In flight from BEFORE the claim, so there is no moment at which this
    // process holds the row 'executing' and crash recovery could mistake it
    // for a crash leftover.
    if (this.inFlight.has(id)) return { status: 'queued' };
    this.inFlight.add(id);
    try {
      let claimed: boolean;
      try {
        claimed = await this.claim(id);
      } catch (error) {
        // Nothing was claimed, so nothing was sent: retried on the next drain.
        logger.warn(`[Outbox] Could not claim send ${id} (${failureCause(error)}); it stays queued`);
        return { status: 'queued' };
      }
      if (!claimed) {
        logger.info(`[Outbox] Send ${id} not attempted: it is no longer waiting (another attempt has it, or it was cancelled or moved)`);
        return { status: 'queued' };
      }
      return await this.attemptClaimed(id, payload, attemptsMade);
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** One attempt of a send this queue has claimed ('executing'). */
  private async attemptClaimed(id: number, payload: SendEmailOptions, attemptsMade: number): Promise<SendQueueResult> {
    try {
      const result = await this.sendFn!(payload);

      if (result.success) {
        // SMTP has it, whatever happens to the row from here.
        this.noteSent(id);
        // Durable Sent-folder APPEND. SMTP has accepted the message, so we must
        // NOT re-send it — only upload the Sent copy. Persist the raw MIME + a
        // marker BEFORE deleting the row: a crash between here and the APPEND
        // leaves smtp_accepted=1 + sent_append_pending=1, and the copy is
        // completed on the next drain/restart (never re-sent). Providers that
        // auto-file to Sent (Gmail) set needsSentAppend=false → plain delete.
        if (this.appendSentFn && result.needsSentAppend && result.rawMessage) {
          const messageId = result.messageId ?? '';
          await this.storage!.markSendAppendPending(id, result.rawMessage, messageId);
          try {
            await this.appendSentFn(result.rawMessage, messageId, payload);
            await this.storage!.deletePendingSend(id);
          } catch (appendErr) {
            // The SEND fully succeeded — report success. The append marker stays
            // so processQueue/restart completes the Sent copy later, on the same
            // backoff as every other deferred append.
            await this.deferAppend(id, 0, appendErr);
          }
          logger.info(`[Outbox] Send ${id} succeeded (messageId=${messageId || 'n/a'})`);
          return { status: 'success', messageId: result.messageId };
        }

        await this.storage!.deletePendingSend(id);
        logger.info(`[Outbox] Send ${id} succeeded (messageId=${result.messageId ?? 'n/a'})`);
        return { status: 'success', messageId: result.messageId };
      }

      return this.handleFailure(id, attemptsMade, result.error ?? 'Unknown send error', result.transient ?? false, result.failure);
    } catch (error) {
      // sendFn is not expected to throw, but if it does treat it as transient so
      // the send is retried rather than lost. The row says so in fixed words.
      return this.handleFailure(id, attemptsMade, SEND_ATTEMPT_FAILED_MESSAGE, true, failureCause(error));
    }
  }

  /**
   * Decide, after a failed attempt, whether to reschedule (transient, under the
   * retry cap) or dead-letter (permanent, or cap reached).
   *
   * `error` is stored on the row for the Outbox UI and returned to the caller,
   * never logged: it can be the server's reply, which can quote the
   * recipients ("550 <bob@…>: no such user"). The log lines carry `failure`,
   * the kind of failure, instead. Once the retry cap is reached the row (and
   * the answer) say SEND_GAVE_UP_MESSAGE instead: the last attempt's words
   * can promise a retry that will not come (SEND_ATTEMPT_FAILED_MESSAGE).
   */
  private async handleFailure(id: number, attemptsMade: number, error: string, transient: boolean, failure = 'unknown'): Promise<SendQueueResult> {
    if (!transient) {
      await this.storage!.markPendingSendFailed(id, error);
      logger.warn(`[Outbox] Send ${id} permanently failed (${failure})`);
      return { status: 'failed', error };
    }

    const nextAttempt = attemptsMade + 1;
    if (nextAttempt > this.config.maxRetries) {
      await this.storage!.markPendingSendFailed(id, SEND_GAVE_UP_MESSAGE);
      logger.warn(`[Outbox] Send ${id} dead-lettered after ${this.config.maxRetries} retries (${failure})`);
      return { status: 'failed', error: SEND_GAVE_UP_MESSAGE };
    }

    const nextRetryAt = Math.floor(Date.now() / 1000) + Math.floor(this.backoffMs(attemptsMade) / 1000);
    await this.storage!.updatePendingSendAttempt(id, nextAttempt, error, nextRetryAt);
    logger.info(`[Outbox] Send ${id} scheduled for retry ${nextAttempt}/${this.config.maxRetries} (${failure})`);
    return { status: 'queued', error };
  }

  /**
   * Drain all sends that are due now. Called on (re)connect and on a periodic
   * timer. Guarded so overlapping calls don't double-send.
   */
  async processQueue(): Promise<{ sent: number; queued: number; failed: number }> {
    const result = { sent: 0, queued: 0, failed: 0 };
    if (this.processing || !this.storage || !this.sendFn || !this.isConnected()) {
      return result;
    }

    this.processing = true;
    try {
      // First, finish any Sent-folder APPENDs left pending by a crash between
      // SMTP-accept and the upload. These already reached the server — they are
      // ONLY appended here, never re-sent.
      await this.drainAppendPending();

      const now = Math.floor(Date.now() / 1000);
      const due = await this.storage.getDueSends(now);
      if (due.length === 0) return result;

      logger.info(`[Outbox] Draining ${due.length} due send(s)`);
      for (const send of due) {
        // Connection can drop mid-drain — stop attempting and leave the rest due.
        if (!this.isConnected()) {
          result.queued++;
          continue;
        }
        const r = await this.attempt(send.id, send.payload as SendEmailOptions, send.retryCount);
        if (r.status === 'success') result.sent++;
        else if (r.status === 'failed') result.failed++;
        else result.queued++;
      }
      logger.info(`[Outbox] Drain complete: ${result.sent} sent, ${result.queued} queued, ${result.failed} failed`);
    } finally {
      this.processing = false;
    }

    return result;
  }

  /**
   * Complete every send whose SMTP submission already succeeded but whose Sent
   * APPEND is still pending (crash between accept and upload, or a prior append
   * that failed because IMAP was offline). Append-only — these are NEVER
   * re-sent (smtp_accepted is set). Best-effort per row; a failure leaves the
   * marker so a later drain retries it.
   *
   * A failure also BACKS OFF, on the same doubling curve as a send retry. An
   * append that fails for a standing reason fails again a minute later, and one
   * that fails by wedging an IMAP command costs a connection each time it is
   * tried — which is how a single undeliverable Sent copy came to recycle the
   * account's IMAP connection every 60 seconds for as long as the app was open.
   * Retrying more slowly finishes the copy just as surely and stops the rest of
   * the app paying for it.
   */
  private async drainAppendPending(): Promise<void> {
    if (!this.storage || !this.appendSentFn || !this.isConnected()) return;
    let pending;
    try {
      pending = await this.storage.getAppendPendingSends(Math.floor(Date.now() / 1000));
    } catch (e) {
      logger.error('[Outbox] Failed to load append-pending sends:', e);
      return;
    }
    if (pending.length === 0) return;
    logger.info(`[Outbox] Completing ${pending.length} pending Sent APPEND(s)`);
    for (const row of pending) {
      if (!this.isConnected()) break;
      const rawMime = row.rawMime;
      if (!rawMime) {
        // No MIME to append — nothing recoverable; drop the marker so it doesn't
        // loop forever. (Shouldn't happen: the marker is only set with the MIME.)
        await this.storage.deletePendingSend(row.id);
        continue;
      }
      try {
        await this.appendSentFn(rawMime, row.messageId ?? '', row.payload as SendEmailOptions);
        await this.storage.deletePendingSend(row.id);
        logger.info(`[Outbox] Completed deferred Sent APPEND for send ${row.id}`);
      } catch (e) {
        await this.deferAppend(row.id, row.retryCount ?? 0, e);
      }
    }
  }

  /**
   * One deferral rule for both append sites: log it, and park the row until the
   * backoff has elapsed so the next drain skips it. `attemptsMade` is the row's
   * retry count, which a send-accepted row no longer uses for anything else.
   *
   * Never throws and never drops the marker: whatever happens here, the Sent
   * copy stays owed. A store that cannot park it (no deferAppendPending) simply
   * retries on the next drain, as before.
   */
  private async deferAppend(id: number, attemptsMade: number, error: unknown): Promise<void> {
    const backoff = this.backoffMs(attemptsMade);
    // The kind of failure only: the IMAP error's message can quote the server.
    logger.warn(`[Outbox] Sent APPEND for send ${id} deferred ${Math.round(backoff / 1000)}s (${failureCause(error)})`);
    if (typeof this.storage?.deferAppendPending !== 'function') return;
    try {
      const nextRetryAt = Math.floor(Date.now() / 1000) + Math.floor(backoff / 1000);
      await this.storage.deferAppendPending(id, nextRetryAt, attemptsMade + 1, SENT_COPY_PENDING_MESSAGE);
    } catch (e) {
      logger.warn(`[Outbox] Could not park the deferred Sent APPEND for send ${id} (${failureCause(e)})`);
    }
  }

  /**
   * On startup, reset any send stuck in 'executing' (crashed mid-send) back to
   * 'pending' so it is retried. NOTE: this is at-least-once — a send that
   * actually reached the server just before a crash could be re-sent. Matches
   * the IMAP OperationQueue's crash-recovery choice (losing a send is worse than
   * a rare duplicate).
   *
   * The reset runs ONCE per queue, i.e. once per outbox per process: only then
   * is an 'executing' row a crash. Later calls (an account switch back, every
   * SMTP reconnect) would otherwise put back to 'pending' a send THIS process
   * is transmitting right now, for the next drain to transmit again. A send
   * this queue has in flight is never reset either way.
   */
  async loadFromStorage(): Promise<void> {
    if (!this.storage) return;
    try {
      const all = await this.storage.getAllSends();
      let reset = 0;
      if (!this.recovered) {
        for (const s of all) {
          if (s.status === 'executing' && !this.inFlight.has(s.id)) {
            await this.storage.updatePendingSendStatus(s.id, 'pending');
            reset++;
          }
        }
        // Only once every leftover is back: a pass that failed half-way is
        // tried again by the next load (the in-flight check keeps it safe).
        this.recovered = true;
      }
      const pending = all.filter(s => s.status !== 'failed').length;
      if (pending > 0) {
        logger.info(`[Outbox] Loaded ${pending} pending send(s) from storage${reset ? ` (reset ${reset} crashed mid-send)` : ''}`);
      }
    } catch (error) {
      logger.error('[Outbox] Failed to load pending sends from storage:', error);
    }
  }
}
