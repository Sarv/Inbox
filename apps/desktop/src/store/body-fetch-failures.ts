/**
 * Renderer-side bookkeeping for body fetches that came back without a body.
 *
 * Pure on purpose: an email parked in `failedBodies` is skipped by every later
 * fetch attempt, so getting these decisions wrong shows the user "Unable to
 * load email content" until the app restarts. Main makes them, where the
 * error is, and sends them as flags; these read the flags.
 */

/** Cap on remembered failures, so a long session can't grow the set forever. */
export const MAX_FAILED_BODIES = 500;

/** The part of a failed emails:fetchBody answer the decisions below read. */
export interface BodyFetchFailureAnswer {
  retryable?: boolean;
  maybeGone?: boolean;
}

/**
 * True when main says it got NO answer about this message (`retryable`) — as
 * opposed to a verdict about the message itself. Retryable failures must NOT
 * be remembered: the next attempt is expected to succeed.
 *
 * Main sets it for the engine's deferral (the folder would not open, the email
 * is cooling down after timeouts, the mailbox shifted mid-fetch), for a fetch
 * shed from a full queue to make room for a user-started one, and for a row
 * still waiting for its server UID after a move. A flag, not the error's words
 * (CASA 6.2.1: the answer never carries them; see body-fetch-answer.ts).
 */
export function isRetryableBodyFetchAnswer(answer?: BodyFetchFailureAnswer | null): boolean {
  return answer?.retryable === true;
}

/**
 * True when main says the message may no longer be where we think it is
 * (`maybeGone`: the local row is gone, or the server's reply read that way).
 * Only ever a HINT: it labels a log line and asks the guarded folder sync to
 * reconcile — never a delete on its own (a MOVE reads the same way, and
 * `emails.delete()` here once expunged live mail). Never true for a retryable
 * answer.
 */
export function mayBeGoneFromServer(answer?: BodyFetchFailureAnswer | null): boolean {
  return answer?.maybeGone === true && !isRetryableBodyFetchAnswer(answer);
}

/**
 * Remember `emailId` as body-less, evicting the older half once the cap is hit.
 * Returns a NEW set (zustand needs a fresh reference to re-render).
 */
export function withFailedBody(existing: Set<string>, emailId: string): Set<string> {
  let next = new Set(existing);
  if (next.size >= MAX_FAILED_BODIES) {
    const entries = Array.from(next);
    next = new Set(entries.slice(Math.floor(entries.length / 2)));
  }
  next.add(emailId);
  return next;
}
