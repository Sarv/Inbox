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

import type { QueuedSendDetails, SendEmailOptions, SendHooks, SendResult } from '../types/smtp';
import type { IEmailStorage, PendingSendRecord } from '../types/storage';
import { failureCause } from '../utils/error-diagnostic';
import { messageIdForLog } from '../utils/log-text';
import { logger } from '../utils/logger';

import { HANDED_OVER_STATUS, SEND_MAYBE_SENT_MESSAGE, mayHaveBeenSent } from './send-status';
import { generateMessageId } from './smtp-client';
import { gotNoAnswer, neverReachedServer } from './smtp-errors';

export type SendFn = (payload: SendEmailOptions, hooks: SendHooks) => Promise<SendResult>;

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
 * the user does, so never "will try again".
 */
export const SEND_GAVE_UP_MESSAGE = 'This message could not be sent after repeated attempts.';

/**
 * What an Outbox row says while the outgoing server cannot be reached at all.
 * Also how the queue knows such a row again ({@link SendQueue.wakeUnreached}),
 * so change it only together with that.
 */
export const SEND_WAITING_FOR_SERVER_MESSAGE = 'The outgoing mail server could not be reached. This message will be sent when it can be.';

/**
 * What an Outbox row says while the account has no sending connection at all: it
 * was not opened yet, was refused, or sending is not set up. Nothing can be tried.
 */
export const SEND_NO_CONNECTION_MESSAGE = 'Sarv Inbox is not connected to the outgoing mail server. This message will be sent once it is.';

/** Every text that says a send waits for its server, not for an answer from it. */
const WAITING_MESSAGES: readonly string[] = [SEND_WAITING_FOR_SERVER_MESSAGE, SEND_NO_CONNECTION_MESSAGE];

/** How long a send may wait for a server that cannot be reached, in seconds: 3 days. */
export const UNREACHED_LIMIT_SECONDS = 3 * 24 * 60 * 60;

/** What an Outbox row says once a send has waited that long. */
export const SEND_NO_SERVER_MESSAGE = 'This message was not sent: the outgoing mail server could not be reached for 3 days. Check your connection and the outgoing server settings, then choose Retry.';

/**
 * What an Outbox row says for the recipients the server refused while it took
 * the message for the others. The row is for them alone, and so is its Retry.
 */
export const SEND_PARTLY_REFUSED_MESSAGE = 'The server did not accept these recipients, so they did not get this message. Everyone else on it has it. Check the addresses; Retry sends it to these only.';

/** What such a row says besides, when it fails for another reason: read alone, that would say nobody got the message. */
export const SEND_OTHERS_HAVE_IT_MESSAGE = 'Everyone else on this message has it.';

const saidOf = (payload: SendEmailOptions, text: string): string =>
  (payload.queued?.onlyTo ? `${text} ${SEND_OTHERS_HAVE_IT_MESSAGE}` : text);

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
  /** On `success`: recipients the server refused. Their Outbox row says so ({@link SEND_PARTLY_REFUSED_MESSAGE}). */
  refused?: string[];
  /** On `failed`: the server has the message and did not confirm it, so it may have been delivered ({@link mayHaveBeenSent}). */
  maybeSent?: true;
}

/**
 * What became of ONE held send after {@link SendQueue.commitHeld}:
 *   * `sent`      — SMTP took it (the row is gone, or only its Sent copy is
 *                   owed) — whether this commit sent it or an earlier drain of
 *                   this queue did (the hold ran out before the commit came);
 *   * `queued`    — still in the outbox, due: offline, retrying, or being sent now;
 *   * `failed`    — refused for good, or handed over and never confirmed
 *                   (`maybeSent`); it waits in the Outbox as failed;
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
  /** For `failed`: it may have been delivered all the same ({@link mayHaveBeenSent}). */
  maybeSent?: true;
  /** For `sent`: the recipients the server refused while it took the message for the others. Never logged. */
  refused?: string[];
  /** The whole drain this commit ran (every due send, not just this one). */
  sent: number;
  queued: number;
  failed: number;
}

/**
 * How often in a row the server could not be reached. In memory only: it says
 * how long to wait before the next try, and a new run of the app, or a computer
 * that slept, may well be on another network and starts again with short waits.
 */
interface UnreachedRun {
  /** Tries in a row. */
  tries: number;
  /** Tries since the last sign of a working network ({@link SendQueue.wakeUnreached}); sets the wait. */
  step: number;
  /** When the last of them failed (ms). */
  lastAt: number;
}

export class SendQueue {
  private config: SendQueueConfig;
  private storage: IEmailStorage | null = null;
  private sendFn: SendFn | null = null;
  private appendSentFn: AppendSentFn | null = null;
  private isConnected: () => boolean = () => false;
  private onGivenUp: () => void = () => {};
  private onPartlyRefused: () => void = () => {};
  private onMaybeSent: () => void = () => {};
  private onAttemptStarted: () => void = () => {};
  private newMessageId: (payload: SendEmailOptions) => string = (payload) => generateMessageId(payload.from ?? '');
  /**
   * Sends whose last try got no answer from the server: they wait for a
   * connection, not for the server to change its mind. `turn`: made due before
   * it ({@link wake}), the unix second it really comes. `again`: such an early
   * try got no answer either, so other mail going out says nothing about this
   * one; only a connection opened again makes it due early once more.
   */
  private readonly unanswered = new Map<number, { again: boolean; turn?: number }>();
  /** Held for Undo, and the window that sent them has not been told yet what became of them. */
  private readonly watched = new Set<number>();
  /**
   * Sends no window waits for any more: it was told that they go out by
   * themselves, it was closed, or they are from an earlier run of the app. What
   * becomes of them is announced.
   */
  private readonly unwatched = new Set<number>();
  /** What the server refused of the sends in {@link sentIds}, for {@link commitHeld}. */
  private readonly refusedOf = new Map<number, string[]>();
  private unreached: UnreachedRun = { tries: 0, step: 0, lastAt: 0 };
  /** When this run of the app first, and last, looked for due sends without a sending connection (ms). */
  private unconnected = { since: 0, lastAt: 0 };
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
    /** Called when a drain gives up on a send that had been waiting (scheduled,
     *  retried, or said to go out by itself): nobody is looking at it, so the
     *  user must be told. */
    onGivenUp?: () => void;
    /** The same for such a send that reached some of its recipients only. */
    onPartlyRefused?: () => void;
    /** The same for such a send that may have been delivered: the server never
     *  confirmed it, or the app ended before it could. */
    onMaybeSent?: () => void;
    /** Called when a send starts to be transmitted: from here it can no longer be discarded. */
    onAttemptStarted?: () => void;
    /** Names a message put in the Outbox (its Message-ID). By default from the address it is sent as. */
    newMessageId?: (payload: SendEmailOptions) => string;
  }): void {
    if (this.storage && this.storage !== deps.storage) {
      throw new Error('A send queue belongs to one outbox; it cannot be re-pointed at another');
    }
    this.storage = deps.storage;
    this.sendFn = deps.sendFn;
    this.appendSentFn = deps.appendSentFn ?? null;
    this.isConnected = deps.isConnected;
    this.onGivenUp = deps.onGivenUp ?? (() => {});
    this.onPartlyRefused = deps.onPartlyRefused ?? (() => {});
    this.onMaybeSent = deps.onMaybeSent ?? (() => {});
    this.onAttemptStarted = deps.onAttemptStarted ?? (() => {});
    if (deps.newMessageId) this.newMessageId = deps.newMessageId;
  }

  /**
   * A message as the Outbox keeps it: with the Message-ID every attempt at it
   * carries. One was made up for each attempt, so a message that had gone out
   * just before the app ended arrived a second time as a different one. Never
   * the caller's own value: it comes from the window.
   */
  private named(payload: SendEmailOptions): SendEmailOptions & { queued: QueuedSendDetails } {
    return { ...payload, queued: { messageId: this.newMessageId(payload), at: Math.floor(Date.now() / 1000) } };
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
  async enqueueAndSend(message: SendEmailOptions): Promise<SendQueueResult> {
    if (!this.storage || !this.sendFn) {
      throw new Error('SendQueue not initialized');
    }
    const payload = this.named(message);

    const id = await this.storage.savePendingSend(payload);

    if (!this.isConnected()) {
      this.unwatched.add(id);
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
   * whole email. Returns the persisted rowid so the caller can commit or cancel,
   * and the Message-ID it will go out with, so a reply to it can name it already.
   */
  async enqueueHeld(message: SendEmailOptions, holdMs: number): Promise<{ id: number; messageId: string }> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    const payload = this.named(message);
    // The second the hold ENDS, rounded up: never before now + holdMs. Rounding
    // the start down instead (floor(now) + ceil(hold)) ended the hold up to a
    // second early, so the drain sent the mail while Undo was still on screen.
    // No hold at all is due at once.
    const endsAtMs = Date.now() + holdMs;
    const nextRetryAt = holdMs > 0 ? Math.ceil(endsAtMs / 1000) : Math.floor(endsAtMs / 1000);
    const id = await this.storage.savePendingSend(payload, nextRetryAt);
    this.watched.add(id);
    logger.info(`[Outbox] Send ${id} persisted, held ${holdMs}ms for undo`);
    return { id, messageId: payload.queued.messageId };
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
        return { ...this.sentOutcome(id), ...counts };
      }
      logger.warn(`[Outbox] Commit of send ${id} ignored: no such send`);
      return { outcome: 'not-found', ...counts };
    }
    let after: PendingSendRecord | undefined;
    try {
      await this.storage.clearSendHold(id);
      Object.assign(counts, await this.processQueue());
      // Before the row is read: another drain may be sending it at this moment,
      // and whatever it comes to after the reading has to be announced.
      this.unwatched.add(id);
      after = await this.findSend(id);
    } catch (error) {
      // The send is in the outbox, and its hold runs out on its own: the next
      // drain sends it. The kind of failure only — never its message.
      this.unwatched.add(id);
      logger.warn(`[Outbox] Commit of send ${id} deferred (${failureCause(error)})`);
      return { outcome: 'deferred', ...counts };
    }
    const sent = !after || after.smtpAccepted || after.status === 'append_pending';
    if (!sent && after?.status !== 'failed') return { outcome: 'queued', ...counts };
    this.forget(id);
    if (sent) return { ...this.sentOutcome(id), ...counts };
    return { outcome: 'failed', error: after?.lastError ?? undefined, ...(after && mayHaveBeenSent(after) ? { maybeSent: true as const } : {}), ...counts };
  }

  /** Remember that SMTP accepted send `id` (see {@link sentIds}); the oldest is forgotten past the cap. */
  private noteSent(id: number, refused?: string[]): void {
    this.sentIds.add(id);
    if (refused?.length) this.refusedOf.set(id, refused);
    this.unanswered.delete(id);
    if (this.sentIds.size > SENT_IDS_KEPT) {
      const oldest = this.sentIds.values().next().value;
      if (oldest !== undefined) {
        this.sentIds.delete(oldest);
        this.refusedOf.delete(oldest);
      }
    }
  }

  /** That send `id` went out, and whom the server refused. */
  private sentOutcome(id: number): Pick<HeldCommitResult, 'outcome' | 'refused'> {
    const refused = this.refusedOf.get(id);
    return refused ? { outcome: 'sent', refused } : { outcome: 'sent' };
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
    if (cancelled) this.forget(id);
    logger.info(`[Outbox] Undo send ${id}: ${cancelled ? 'cancelled (was held)' : 'too late (already committed)'}`);
    return cancelled;
  }

  /** The window was closed: nobody is told any more what becomes of the messages it was sending. */
  windowGone(): void {
    for (const id of this.watched) this.unwatched.add(id);
    this.watched.clear();
  }

  private forget(id: number): void {
    this.watched.delete(id);
    this.unwatched.delete(id);
    this.unanswered.delete(id);
  }

  /**
   * The user throws a message out of the Outbox. False when it is being
   * transmitted at this moment: it can no longer be held back, and answering
   * that it will not be sent would be untrue. One statement decides, so a send
   * that starts in between is either discarded or on its way, never both.
   */
  async discard(id: number): Promise<boolean> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    if (this.inFlight.has(id)) return false;
    const discarded = await this.storage.discardPendingSend(id);
    if (discarded) this.forget(id);
    logger.info(`[Outbox] Discard of send ${id}: ${discarded ? 'done' : 'too late, it is being sent'}`);
    return discarded;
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
  async scheduleSend(message: SendEmailOptions, sendAt: number): Promise<{ id: number }> {
    if (!this.storage) throw new Error('SendQueue not initialized');
    const id = await this.storage.scheduleSend(this.named(message), Math.floor(sendAt));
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
      this.onAttemptStarted();
      return await this.attemptClaimed(id, payload, attemptsMade);
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** One attempt of a send this queue has claimed ('executing'). */
  private async attemptClaimed(id: number, payload: SendEmailOptions, attemptsMade: number): Promise<SendQueueResult> {
    let handedOver = false;
    let sent: SendQueueResult | undefined;
    try {
      const result = await this.sendFn!(payload, {
        onHandedOver: () => {
          handedOver = true;
          this.noteHandedOver(id);
        },
      });

      if (result.success) {
        // SMTP has it, whatever happens to the row from here.
        const refused = result.refused?.length ? result.refused : undefined;
        sent = { status: 'success', messageId: result.messageId, ...(refused ? { refused } : {}) };
        this.noteSent(id, refused);
        this.unreached = { tries: 0, step: 0, lastAt: 0 };
        // Durable Sent-folder APPEND. SMTP has accepted the message, so we must
        // NOT re-send it — only upload the Sent copy. Persist the raw MIME + a
        // marker BEFORE deleting the row: a crash between here and the APPEND
        // leaves smtp_accepted=1 + sent_append_pending=1, and the copy is
        // completed on the next drain/restart (never re-sent). Providers that
        // auto-file to Sent (Gmail) set needsSentAppend=false → plain delete.
        if (this.appendSentFn && result.needsSentAppend && result.rawMessage) {
          const messageId = result.messageId ?? '';
          await this.storage!.markSendAppendPending(id, result.rawMessage, messageId);
          if (refused) await this.keepForRefused(payload, messageId, refused);
          try {
            await this.appendSentFn(result.rawMessage, messageId, payload);
            await this.storage!.deletePendingSend(id);
          } catch (appendErr) {
            // The SEND fully succeeded — report success. The append marker stays
            // so processQueue/restart completes the Sent copy later, on the same
            // backoff as every other deferred append.
            await this.deferAppend(id, 0, appendErr);
          }
          logger.info(`[Outbox] Send ${id} succeeded (messageId=${messageIdForLog(messageId)})`);
          return sent;
        }

        await this.storage!.deletePendingSend(id);
        if (refused) await this.keepForRefused(payload, result.messageId ?? '', refused);
        logger.info(`[Outbox] Send ${id} succeeded (messageId=${messageIdForLog(result.messageId)})`);
        return sent;
      }

      if (result.maybeSent) return this.keepAsMaybeSent(id, payload, result.failure);
      if (result.transient && neverReachedServer(result.failure)) return this.waitForServer(id, payload, attemptsMade);
      this.unreached = { tries: 0, step: 0, lastAt: 0 };
      const refusedAgain = !result.transient && payload.queued?.onlyTo && result.refused?.length;
      return this.handleFailure(id, payload, attemptsMade, refusedAgain ? SEND_PARTLY_REFUSED_MESSAGE : saidOf(payload, result.error ?? 'Unknown send error'), result.transient ?? false, result.failure);
    } catch (error) {
      if (sent) {
        // Only the row could not be brought up to date. It says that the message
        // was handed over, so not even the next start sends it again.
        logger.error(`[Outbox] Send ${id} succeeded, but its Outbox row could not be updated (${failureCause(error)})`);
        return sent;
      }
      // Whatever broke, the server had the whole message by then.
      if (handedOver) return this.keepAsMaybeSent(id, payload, failureCause(error));
      // sendFn is not expected to throw, but if it does treat it as transient so
      // the send is retried rather than lost. The row says so in fixed words.
      return this.handleFailure(id, payload, attemptsMade, saidOf(payload, SEND_ATTEMPT_FAILED_MESSAGE), true, failureCause(error));
    }
  }

  /**
   * The server has the whole message: say so on the row in this very moment, for
   * the start that follows if the app ends before the answer. Never throws; a
   * row that could not be marked is sent again after a crash, as one stopped
   * any earlier is.
   */
  private noteHandedOver(id: number): void {
    const failed = (error: unknown) => logger.warn(`[Outbox] Could not note that send ${id} was handed over (${failureCause(error)})`);
    try {
      this.storage!.updatePendingSendStatus(id, HANDED_OVER_STATUS).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  /**
   * The server has the message and never said whether it took it. Sending it
   * again by itself could deliver it twice, so it waits in the Outbox, says that,
   * and the user decides: Retry sends it once more, Discard takes it out.
   */
  private async keepAsMaybeSent(id: number, payload: SendEmailOptions, failure = 'unknown'): Promise<SendQueueResult> {
    this.unanswered.delete(id);
    this.unreached = { tries: 0, step: 0, lastAt: 0 };
    const said = saidOf(payload, SEND_MAYBE_SENT_MESSAGE);
    await this.storage!.markPendingSendFailed(id, said);
    logger.warn(`[Outbox] Send ${id} was handed over but not confirmed (${failure}); it waits for the user`);
    return { status: 'failed', error: said, maybeSent: true };
  }

  /**
   * The message once more in the Outbox, for the recipients the server refused:
   * they did not get it, and once the send is over nothing else says so. It
   * waits there as failed, so nothing is sent by itself, and its Retry goes to
   * them alone. Only after the send itself is marked as done: an app that ends
   * in between must not send it to everyone again. Never throws: the message is
   * out, and the caller still names them.
   */
  private async keepForRefused(payload: SendEmailOptions, messageId: string, refused: string[]): Promise<void> {
    const nowMs = Date.now();
    const at = payload.queued?.at ?? Math.floor(nowMs / 1000);
    try {
      const queued: QueuedSendDetails = { messageId, at, dateMs: payload.queued?.dateMs ?? nowMs, onlyTo: refused };
      // Held until it is marked as failed, so no drain in between takes it.
      const id = await this.storage!.savePendingSend({ ...payload, queued }, Math.floor(nowMs / 1000) + 3600);
      await this.storage!.markPendingSendFailed(id, SEND_PARTLY_REFUSED_MESSAGE);
      logger.warn(`[Outbox] Send ${id} kept for ${refused.length} recipient(s) the server refused`);
    } catch (error) {
      logger.error(`[Outbox] Could not keep the message for ${refused.length} refused recipient(s) (${failureCause(error)})`);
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
  private async handleFailure(id: number, payload: SendEmailOptions, attemptsMade: number, error: string, transient: boolean, failure = 'unknown'): Promise<SendQueueResult> {
    const before = this.unanswered.get(id);
    const turn = before?.turn;
    if (transient && gotNoAnswer(failure)) this.unanswered.set(id, { again: turn !== undefined || !!before?.again });
    else this.unanswered.delete(id);
    // Tried before its turn, and silence again: the try does not count, and the
    // turn stays. Every small message that went out used up one of the tries of
    // a large one that kept timing out.
    if (this.unanswered.has(id) && turn !== undefined && attemptsMade > 0 && turn > Date.now() / 1000) {
      await this.storage!.updatePendingSendAttempt(id, attemptsMade, error, turn);
      logger.info(`[Outbox] Send ${id} got no answer when tried early (${failure}); it waits for its turn as before`);
      return { status: 'queued', error };
    }
    if (!transient) {
      await this.storage!.markPendingSendFailed(id, error);
      logger.warn(`[Outbox] Send ${id} permanently failed (${failure})`);
      return { status: 'failed', error };
    }

    const nextAttempt = attemptsMade + 1;
    if (nextAttempt > this.config.maxRetries) {
      const said = saidOf(payload, SEND_GAVE_UP_MESSAGE);
      await this.storage!.markPendingSendFailed(id, said);
      logger.warn(`[Outbox] Send ${id} dead-lettered after ${this.config.maxRetries} retries (${failure})`);
      return { status: 'failed', error: said };
    }

    const nextRetryAt = Math.floor(Date.now() / 1000) + Math.floor(this.backoffMs(attemptsMade) / 1000);
    await this.storage!.updatePendingSendAttempt(id, nextAttempt, error, nextRetryAt);
    logger.info(`[Outbox] Send ${id} scheduled for retry ${nextAttempt}/${this.config.maxRetries} (${failure})`);
    return { status: 'queued', error };
  }

  /**
   * After a try that never reached the server: nothing was sent, so it does not
   * use up a retry. The send waits, 15 minutes at most, for the next try, and is
   * given up only once it has waited {@link UNREACHED_LIMIT_SECONDS}.
   */
  private async waitForServer(id: number, payload: SendEmailOptions, attemptsMade: number): Promise<SendQueueResult> {
    const nowMs = Date.now();
    // Tries are never this far apart unless the computer slept: a fresh start.
    const fresh = nowMs - this.unreached.lastAt > 2 * this.config.maxRetryDelayMs;
    const { tries, step } = fresh ? { tries: 0, step: 0 } : this.unreached;
    this.unreached = { tries: tries + 1, step: step + 1, lastAt: nowMs };

    const now = Math.floor(nowMs / 1000);
    // Enough tries of its own as well, so a message written before a long
    // weekend is not given up on the first try after the lid is opened.
    if (tries >= this.config.maxRetries && now - await this.waitingSince(id, now) >= UNREACHED_LIMIT_SECONDS) {
      const said = saidOf(payload, SEND_NO_SERVER_MESSAGE);
      await this.storage!.markPendingSendFailed(id, said);
      logger.warn(`[Outbox] Send ${id} given up: the server could not be reached for 3 days`);
      return { status: 'failed', error: said };
    }

    const waitSeconds = Math.floor(this.backoffMs(step) / 1000);
    await this.storage!.updatePendingSendAttempt(id, attemptsMade, SEND_WAITING_FOR_SERVER_MESSAGE, now + waitSeconds);
    logger.info(`[Outbox] Send ${id} waits ${waitSeconds}s: the server could not be reached`);
    return { status: 'queued', error: SEND_WAITING_FOR_SERVER_MESSAGE };
  }

  /**
   * A drain with no sending connection at all. Nothing can be tried, but no send
   * may wait in silence for ever: each due one says what it waits for, and one
   * that has waited {@link UNREACHED_LIMIT_SECONDS} is given up like any other.
   *
   * Not at once: the window opens the connection some seconds after the app has
   * started, and later still when the computer wakes. So the rows are left alone
   * for the first moments, and nothing is given up before the connection has been
   * missing for 15 minutes in a row with the app running.
   */
  private async noteNoConnection(result: { queued: number; failed: number }): Promise<void> {
    const nowMs = Date.now();
    // Looks are a minute apart unless the computer slept: a fresh start.
    const slept = nowMs - this.unconnected.lastAt > 2 * this.config.maxRetryDelayMs;
    this.unconnected = { since: slept ? nowMs : this.unconnected.since, lastAt: nowMs };
    const missingMs = nowMs - this.unconnected.since;
    if (missingMs < this.config.baseRetryDelayMs) return;

    const now = Math.floor(nowMs / 1000);
    for (const send of await this.storage!.getDueSends(now)) {
      const waited = now - Math.max(send.createdAt, send.scheduledAt ?? 0);
      const giveUp = missingMs >= this.config.maxRetryDelayMs && waited >= UNREACHED_LIMIT_SECONDS;
      // Written once, not at every look.
      if (!giveUp && send.lastError === SEND_NO_CONNECTION_MESSAGE) continue;
      // Claimed first: never the row of a send being transmitted, or cancelled meanwhile.
      if (!(await this.claim(send.id))) continue;
      try {
        // Still due when it is not given up, so it leaves with the first drain that has a connection.
        if (giveUp) await this.storage!.markPendingSendFailed(send.id, saidOf(send.payload as SendEmailOptions, SEND_NO_SERVER_MESSAGE));
        else await this.storage!.updatePendingSendAttempt(send.id, send.retryCount, SEND_NO_CONNECTION_MESSAGE, now);
      } catch (error) {
        // Left claimed, it would be taken for one being sent until the next start.
        await this.storage!.updatePendingSendStatus(send.id, 'pending');
        throw error;
      }
      if (giveUp) result.failed++;
      else result.queued++;
      logger.info(`[Outbox] Send ${send.id} ${giveUp ? 'given up: no connection to the server for 3 days' : 'waits: there is no sending connection'}`);
    }
    if (result.failed > 0) this.onGivenUp();
  }

  /** When this send was first meant to leave (unix seconds); `now` when that cannot be read. */
  private async waitingSince(id: number, now: number): Promise<number> {
    try {
      const send = await this.findSend(id);
      return send ? Math.max(send.createdAt, send.scheduledAt ?? 0) : now;
    } catch (error) {
      logger.warn(`[Outbox] Could not read how long send ${id} has waited (${failureCause(error)}); it keeps waiting`);
      return now;
    }
  }

  /**
   * The network, or the account's server, is back: every send that waits only
   * because the server could not be reached, or fell silent, is due now, for the
   * drain that follows. A send waiting for its chosen time, for Undo or after
   * an answer from the server is left alone. Never throws: those sends come due anyway.
   */
  async wakeUnreached(): Promise<void> {
    await this.wake();
  }

  /**
   * {@link wakeUnreached}; or, with `tried`, what follows a message that went
   * out in a drain: not for the sends tried in it, which keep their wait, nor
   * for one that has been silent in an early try already.
   */
  private async wake(tried?: ReadonlySet<number>): Promise<void> {
    if (!this.storage) return;
    this.unreached.step = 0;
    try {
      const now = Math.floor(Date.now() / 1000);
      const silent = (id: number) => (tried ? this.unanswered.get(id)?.again === false : this.unanswered.has(id));
      const waiting = (await this.storage.getAllSends()).filter((send) =>
        !tried?.has(send.id) && send.status === 'pending' && (send.nextRetryAt ?? 0) > now && (send.scheduledAt ?? 0) <= now &&
        (send.lastError === SEND_WAITING_FOR_SERVER_MESSAGE || silent(send.id)));
      for (const { id, nextRetryAt } of waiting) {
        // Changes only a row still waiting, so a send being transmitted is never put back.
        await this.storage.clearSendHold(id);
        const unanswered = this.unanswered.get(id);
        if (unanswered) unanswered.turn = nextRetryAt ?? undefined;
      }
    } catch (error) {
      logger.warn(`[Outbox] Could not wake the waiting sends (${failureCause(error)}); they stay due at their next try`);
    }
  }

  /**
   * Drain all sends that are due now. Called on (re)connect and on a periodic
   * timer. Guarded so overlapping calls don't double-send. With no sending
   * connection nothing is sent; see {@link noteNoConnection}.
   */
  async processQueue(): Promise<{ sent: number; queued: number; failed: number }> {
    const result = { sent: 0, queued: 0, failed: 0 };
    if (this.processing || !this.storage || !this.sendFn) return result;

    this.processing = true;
    try {
      if (!this.isConnected()) {
        await this.noteNoConnection(result);
        return result;
      }
      this.unconnected = { since: 0, lastAt: 0 };

      // First, finish any Sent-folder APPENDs left pending by a crash between
      // SMTP-accept and the upload. These already reached the server — they are
      // ONLY appended here, never re-sent.
      await this.drainAppendPending();

      let givenUp = false;
      let partlyRefused = false;
      let maybeSent = false;
      let reached = true;
      let serverIsThere = false;
      const tried = new Set<number>();
      const nextDue = async () => (await this.storage!.getDueSends(Math.floor(Date.now() / 1000))).filter((send) => !tried.has(send.id));
      let due = await nextDue();
      if (due.length === 0) return result;

      logger.info(`[Outbox] Draining ${due.length} due send(s)`);
      for (let i = 0; i < due.length; i++) {
        const send = due[i]!;
        tried.add(send.id);
        // Connection can drop mid-drain — stop attempting and leave the rest due.
        // So can the network: the others would only wait out the same failure.
        if (!reached || !this.isConnected()) {
          result.queued++;
          continue;
        }
        const r = await this.attempt(send.id, send.payload as SendEmailOptions, send.retryCount);
        reached = r.error !== SEND_WAITING_FOR_SERVER_MESSAGE;
        // (A manual Retry starts at no tries, and its outcome is on screen.)
        const hadWaited = this.unwatched.has(send.id) || send.scheduledAt != null || send.retryCount > 0 || WAITING_MESSAGES.includes(send.lastError ?? '');
        if (r.status !== 'queued') this.forget(send.id);
        if (r.status === 'success') {
          result.sent++;
          partlyRefused ||= hadWaited && !!r.refused;
          serverIsThere = true;
        } else if (r.status === 'failed') {
          result.failed++;
          givenUp ||= hadWaited && !r.maybeSent;
          maybeSent ||= hadWaited && !!r.maybeSent;
        } else result.queued++;
        // One went through, so the server is there: what only waited for it goes in this same drain.
        if (i === due.length - 1 && serverIsThere && reached) {
          serverIsThere = false;
          await this.wake(tried);
          due = [...due, ...await nextDue()];
        }
      }
      if (givenUp) this.onGivenUp();
      if (partlyRefused) this.onPartlyRefused();
      if (maybeSent) this.onMaybeSent();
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
   * 'pending' so it is retried: the server did not have the whole message, so
   * nobody got it. One that was handed over before the crash
   * ({@link HANDED_OVER_STATUS}) may have been delivered: it waits in the Outbox
   * and says so, and the user is told ({@link keepAsMaybeSent}).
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
      let maybeSent = 0;
      if (!this.recovered) {
        for (const s of all) {
          if (this.inFlight.has(s.id)) continue;
          if (s.status === HANDED_OVER_STATUS) {
            await this.keepAsMaybeSent(s.id, s.payload as SendEmailOptions, 'the app ended');
            s.status = 'failed';
            maybeSent++;
          }
          if (s.status !== 'pending' && s.status !== 'executing') continue;
          // From an earlier run of the app: its window is gone.
          if (!this.watched.has(s.id)) this.unwatched.add(s.id);
          if (s.status === 'executing') {
            await this.storage.updatePendingSendStatus(s.id, 'pending');
            reset++;
          }
        }
        // Only once every leftover is back: a pass that failed half-way is
        // tried again by the next load (the in-flight check keeps it safe).
        this.recovered = true;
        if (maybeSent > 0) this.onMaybeSent();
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
