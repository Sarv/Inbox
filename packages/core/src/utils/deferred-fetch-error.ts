/**
 * The "ask me again later" error for body fetching.
 *
 * There are exactly two kinds of answer a body fetch can give, and conflating
 * them is what makes mail permanently body-less:
 *
 *   VERDICT   — the server was asked and had nothing for us (no message at that
 *               UID, a message with no body part). Evidence about the MESSAGE.
 *               Only a verdict may ever accrue a strike toward `|nobody|`.
 *   DEFERRED  — we never asked, or never got an answer: the folder wouldn't
 *               SELECT right now, the email has tripped the engine's retry cap,
 *               the socket blipped, we timed out. Evidence about the CONNECTION.
 *
 * The engine used to signal several DEFERRED conditions by resolving `null` —
 * the same value it uses for a verdict. The prefetch scheduler, which is careful
 * to never strike on a throw, then struck on those nulls and tagged good mail
 * `|nobody|` three ticks later. One transient `NO SELECT INBOX` laundered this
 * way marked 505 emails un-fetchable in a single day.
 *
 * So a deferred condition THROWS this, and callers treat any throw as transient.
 *
 * Callers branch on the CODE (`isDeferredFetchError`,
 * `isRetryableBodyFetchFailure`), never the words: since 1.5.4 the desktop's
 * emails:fetchBody tells the window `retryable` / `maybeGone` as flags and
 * never sends this text. The wording still keeps clear of "not found" /
 * "deleted" / "moved" / "no such message" / "invalid uid", which an older
 * reader took to mean "gone from the server".
 */

export const BODY_FETCH_DEFERRED = 'BODY_FETCH_DEFERRED';

export type DeferredFetchError = Error & { code: string };

/**
 * Build the deferred-fetch error. `reason` is operator-facing detail for the
 * log; it is appended to a fixed, keyword-safe prefix.
 */
export function createDeferredFetchError(reason: string): DeferredFetchError {
  const err = new Error(`Body fetch deferred (${reason}) — will retry`) as DeferredFetchError;
  err.code = BODY_FETCH_DEFERRED;
  return err;
}

/** True when `err` is a deferred-fetch signal — i.e. retry, never a strike. */
export function isDeferredFetchError(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === BODY_FETCH_DEFERRED;
}

/**
 * The code of the error a waiting body fetch gets when the engine drops it from
 * a full queue to make room for a newer, user-started one.
 */
export const BODY_FETCH_QUEUE_FULL = 'BODY_FETCH_QUEUE_FULL';

/** The "dropped from a full queue" error: nothing was asked of the server. */
export function createQueueFullError(): Error & { code: string } {
  return Object.assign(new Error('Queue full'), { code: BODY_FETCH_QUEUE_FULL });
}

/**
 * True when a body fetch got NO answer about the message — deferred, or dropped
 * from a full queue — so the caller asks again instead of remembering a failure.
 * The IPC answer carries this as a flag (`retryable`), so the window decides
 * from it rather than from the error's words.
 *
 * Kept apart from {@link isDeferredFetchError} on purpose: the body re-heal
 * scheduler puts a deferral straight back on its queue, which must not loop on
 * a queue that stays full.
 */
export function isRetryableBodyFetchFailure(err: unknown): boolean {
  return isDeferredFetchError(err) || (err as { code?: string } | null)?.code === BODY_FETCH_QUEUE_FULL;
}
