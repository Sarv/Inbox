/**
 * What emails:fetchBody tells the window when no body came back (CASA 6.2.1).
 *
 * The window decides two things from a failed body fetch
 * (`src/store/body-fetch-failures.ts`): whether to ask again (`retryable` — the
 * email is never remembered as body-less) and whether the message may be gone
 * from the server (`maybeGone` — the guarded folder sync is asked to
 * reconcile, never a delete on its own). It used to read both from the
 * error's words, which meant sending the server's own reply to the window.
 * Main decides here, where the error is, and the answer carries two flags
 * beside a fixed sentence.
 */
import { isRetryableBodyFetchFailure } from '@sarvinbox/core';

/** The flags a failed body fetch's answer may carry. Absent means false. */
export type BodyFetchFailureFlags = {
  /** No answer about the message yet (deferred, shed from a full queue, awaiting its UID): ask again. */
  retryable?: true;
  /** The local row is gone, or the server's reply reads like the message left this folder. A hint only. */
  maybeGone?: true;
};

/**
 * Words in a fetch error that suggest the message is no longer where we think
 * it is. The same words the window matched before 1.5.4 (a MOVE reads the same
 * way as a delete, which is why this only ever asks for a reconcile).
 */
const GONE_HINTS = ['not found', 'deleted', 'moved', 'no such message', 'invalid uid'] as const;

/** Whether a fetch error's text suggests the message left this folder. Main only: the text never leaves. */
export function fetchErrorLooksGone(error: unknown): boolean {
  const text = (error as { message?: unknown } | null)?.message;
  if (typeof text !== 'string') return false;
  const lower = text.toLowerCase();
  return GONE_HINTS.some((hint) => lower.includes(hint));
}

/**
 * The flags for a body fetch that threw. "Ask again" wins: a deferral says
 * nothing about whether the message exists, so it is never also a gone hint.
 */
export function bodyFetchFailureFlags(error: unknown): BodyFetchFailureFlags {
  if (isRetryableBodyFetchFailure(error)) return { retryable: true };
  return fetchErrorLooksGone(error) ? { maybeGone: true } : {};
}
