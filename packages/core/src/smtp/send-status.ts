/**
 * What a row in the outbox MEANS, as one pure function.
 *
 * Three different things park a send with a future `next_retry_at`: the undo
 * window, a user-chosen delivery time, and the retry backoff after a failure.
 * The row alone can't tell them apart, so the main process and the renderer
 * would each have to guess — and the moment their guesses differ, the Outbox
 * shows "Scheduled for 9am" for a mail that is really retrying, or hides a
 * scheduled mail in a "Queued" list with no way to cancel it.
 *
 * So: one classifier, imported by both sides. Pure, no Date.now() of its own —
 * the caller passes the clock so tests can pin it.
 */

/** The shape every outbox surface shares; extra fields are ignored. */
export interface SendRowLike {
  status: string;
  /** UTC epoch SECONDS the user asked for, or null when this was never scheduled. */
  scheduledAt?: number | null;
  /** UTC epoch SECONDS before which the drain must not touch this row. */
  nextRetryAt?: number | null;
  retryCount?: number;
  /** What the last attempt left behind; set, the send has been attempted. */
  lastError?: string | null;
  /** True once SMTP accepted the message — it is with the server for good. */
  smtpAccepted?: boolean;
}

/**
 * The row's status from the moment the server has the whole message until its
 * answer has come. Written in that moment, so an app that ends in it still knows
 * at the next start that this message may have been delivered: it is never sent
 * again by itself, where a send stopped any earlier ('executing') is.
 */
export const HANDED_OVER_STATUS = 'handed_over';

/** Whether this send is being transmitted right now: too late to change it, or to take it back. */
export function isBeingSent(send: Pick<SendRowLike, 'status'>): boolean {
  return send.status === 'executing' || send.status === HANDED_OVER_STATUS;
}

/**
 * What an Outbox row says for a message the server has got and never answered
 * for: the connection broke, or the app ended, in that moment. Also how such a
 * row is known again ({@link mayHaveBeenSent}), so change it only with that.
 */
export const SEND_MAYBE_SENT_MESSAGE = 'This message may already have been sent: the mail server got it but did not confirm it. Retry sends it again. Discard only removes it from the Outbox.';

/**
 * Whether this failed send may have reached its recipients. Only the user may
 * send it again, and only one at a time: they can look in Sent, or ask.
 */
export function mayHaveBeenSent(send: Pick<SendRowLike, 'status' | 'lastError'>): boolean {
  return send.status === 'failed' && !!send.lastError?.startsWith(SEND_MAYBE_SENT_MESSAGE);
}

export type SendKind =
  /** Delivered: SMTP took it. Only the Sent-folder copy may still be outstanding. */
  | 'sent'
  /** Waiting for a delivery time the user picked. Cancellable, movable. */
  | 'scheduled'
  /** Held for the undo window, or backing off after a transient failure. */
  | 'waiting'
  /** The drain has it, mid-transmission. */
  | 'sending'
  /** Dead-lettered. Nothing will happen to it without the user. */
  | 'failed'
  /** Due now, waiting only on the next drain. */
  | 'queued';

/**
 * @param nowSeconds UTC epoch seconds (`Math.floor(Date.now() / 1000)`).
 */
export function classifySend(send: SendRowLike, nowSeconds: number): SendKind {
  // SMTP has accepted it: the mail is on its way to the recipient and the local
  // Sent copy was already written. What keeps the row alive is the Sent-folder
  // APPEND, which retries on its own. This outranks every other reading —
  // calling such a row "queued" (or "failed") describes the copy, not the mail,
  // and tells the user a message they have already received hasn't gone out.
  if (send.smtpAccepted || send.status === 'append_pending') return 'sent';
  if (send.status === 'failed') return 'failed';
  if (isBeingSent(send)) return 'sending';

  const waitsUntil = send.nextRetryAt ?? null;
  if (waitsUntil === null || waitsUntil <= nowSeconds) return 'queued';

  // A scheduled send that has started retrying is no longer "scheduled": its
  // delivery time passed and the wait is now the backoff. clearSendHold drops
  // scheduled_at at release for exactly this reason; the check here is for a
  // send the timer took at its time. The count alone does not say it: a try
  // that never reached the server leaves an error and no count.
  return send.scheduledAt != null && !send.retryCount && !send.lastError ? 'scheduled' : 'waiting';
}

/** True when the user can still cancel or move this send's delivery time. */
export function isScheduled(send: SendRowLike, nowSeconds: number): boolean {
  return classifySend(send, nowSeconds) === 'scheduled';
}

/**
 * When this send will be transmitted, as UTC epoch MILLISECONDS — for rendering
 * in the reader's own zone. Null when there is no meaningful future time (due
 * now, in flight, or dead-lettered).
 */
export function sendDeliveryTimeMs(send: SendRowLike, nowSeconds: number): number | null {
  const kind = classifySend(send, nowSeconds);
  if (kind !== 'scheduled' && kind !== 'waiting') return null;
  return (send.nextRetryAt ?? 0) * 1000;
}

export interface NextDrainOptions {
  /** Cap, so an outbox holding only far-future sends still ticks over. */
  maxDelayMs?: number;
  /** Fire a beat AFTER the due second — a timer landing a millisecond early
   *  finds nothing due and would then wait out the whole backstop interval. */
  slackMs?: number;
}

/**
 * How long until the outbox next has something to do, in MILLISECONDS — the
 * delay for a one-shot wake-up timer.
 *
 * A fixed drain interval makes a send the user asked for at 13:08 leave at
 * 13:08:59, which reads as the schedule simply not working. So: wake ON the
 * earliest future due time instead, and keep the interval only as a backstop.
 *
 * Rows that are already due are deliberately ignored — they are the current
 * drain's business, and waking at 0ms for a row the drain cannot clear (SMTP
 * offline, a deferred Sent APPEND) would spin. So the result is always > 0.
 */
export function nextDrainDelayMs(
  sends: SendRowLike[],
  nowMs: number,
  { maxDelayMs = 60_000, slackMs = 500 }: NextDrainOptions = {},
): number {
  const nowSeconds = Math.floor(nowMs / 1000);
  const delays = sends
    .map((send) => sendDeliveryTimeMs(send, nowSeconds))
    .filter((dueMs): dueMs is number => dueMs !== null && dueMs > nowMs)
    .map((dueMs) => dueMs - nowMs);
  if (delays.length === 0) return maxDelayMs;
  return Math.min(maxDelayMs, Math.min(...delays) + slackMs);
}
