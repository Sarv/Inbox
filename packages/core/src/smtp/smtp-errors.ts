// Centralized SMTP send-error classification — the single signal the outbox
// (SendQueue) keys off to decide "retry later" vs "dead-letter now". Mirrors the
// role imap-errors.ts plays for the IMAP operation queue, and reuses its shared
// network/rate-limit classifiers so the two queues agree on what "transient"
// means at the socket level.

import { isConnectionError, isRateLimited } from '../imap/imap-errors';
import { UserFacingError } from '../utils/user-facing-error';

type NodemailerErr = Error & {
  code?: string;
  responseCode?: number;
  command?: string;
  response?: unknown;
  /** nodemailer: which of its timers fired. */
  timeoutType?: string;
  /** Node: the system call that failed (`connect`, `read`, `getaddrinfo`). */
  syscall?: string;
  /** Node (AggregateError): one failure per address tried. */
  errors?: unknown;
  /** Set on our own re-worded refusal (SMTPClient.connect), whose message no longer carries nodemailer's text. */
  starttlsRefused?: boolean;
};

/**
 * nodemailer's refusal of a REQUIRED STARTTLS (requireTLS, CASA M-5): the
 * server answered the STARTTLS command with an error (ETLS on STARTTLS, WITH a
 * server reply — the command is sent even when someone stripped it from the
 * EHLO list), or rejected EHLO when HELO cannot do STARTTLS. A TLS handshake
 * failure after an accepted STARTTLS (a bad certificate) carries no server
 * reply and is NOT this: switching to None would not help it.
 */
export function isStarttlsRefusedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as NodemailerErr;
  if (e.starttlsRefused === true) return true;
  if (e.code === 'ETLS' && e.command === 'STARTTLS' && typeof e.response === 'string') return true;
  return e.code === 'ECONNECTION' && /does not support required STARTTLS/i.test(error.message);
}

/**
 * A failure raised by an outgoing MIME transform (encryption, signing) that
 * states its own retry class: "recipient has no key" is permanent — retrying
 * cannot conjure a key — while "the key lookup timed out" may be transient.
 *
 * Its message is a sentence our code wrote for the user (the OpenPGP
 * sentences), so it is a UserFacingError: the Outbox shows it as written,
 * where a library's or a server's failure reads as a fixed sentence (CASA 6.2.1).
 * `code` is a machine code for the kind of refusal, when it is one the user can
 * act on (OpenPGP's `locked`); it becomes the send result's `failure` token.
 */
export class OutgoingMimeError extends UserFacingError {
  constructor(
    message: string,
    public readonly transient: boolean,
    code?: string,
  ) {
    super(message, { code });
    this.name = 'OutgoingMimeError';
  }
}

/**
 * True when a send failure is worth retrying (offline, dropped socket, timeout,
 * greylisting, transient 4xx) rather than permanent (auth failure, invalid
 * recipient, any 5xx). Deliberately conservative: an ambiguous/unknown failure
 * is treated as permanent so a genuinely bad message isn't retried forever — the
 * outbox also caps retries, so this is belt-and-suspenders.
 */
export function isTransientSendError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof OutgoingMimeError) return error.transient;
  const e = error as NodemailerErr;

  // A numeric SMTP reply code is authoritative: 4xx = transient (greylist /
  // try-later / mailbox busy), 5xx = permanent (rejected). EAUTH (535) and bad
  // recipient (550/553) are 5xx and correctly fall through as permanent.
  if (typeof e.responseCode === 'number') {
    return e.responseCode >= 400 && e.responseCode < 500;
  }

  // nodemailer transport-level codes with no server reply attached.
  if (e.code === 'ETIMEDOUT' || e.code === 'ECONNECTION' || e.code === 'ESOCKET' || e.code === 'EDNS') {
    return true;
  }

  // Fall back to the shared network-code classifier (ECONNRESET, ENOTFOUND,
  // "not connected", …) and rate-limit classifier (throttle / try again later).
  return isConnectionError(error) || isRateLimited(error);
}

/** The `failure` token of a send that never reached the server ({@link isNoConnectionError}). */
export const NO_CONNECTION_FAILURE = 'no-connection';

/**
 * True when the failure proves that no connection to the server was made: its
 * name was not found, it refused, there was no route to it, or it did not
 * answer the connect. Nothing was sent, so trying again can never deliver a
 * message twice, and such a try does not count against the outbox's limit.
 *
 * Only what the error itself proves. `command` proves nothing: nodemailer
 * writes 'CONN' on every socket error, close and idle timeout, those after the
 * message was handed over included. A timeout counts only as nodemailer's
 * CONNECT_TIMEOUT, a socket error only when the failing call was `connect`.
 */
export function isNoConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as NodemailerErr;
  if (typeof e.responseCode === 'number') return false; // the server answered
  if (e.code === 'EDNS' || e.syscall === 'getaddrinfo' || e.syscall === 'connect') return true;
  if (e.timeoutType === 'CONNECT_TIMEOUT') return true;
  // A host with several addresses: Node reports one failure for each of them.
  return Array.isArray(e.errors) && e.errors.length > 0 && e.errors.every(isNoConnectionError);
}

/**
 * Whether a failed send's `failure` token says that no connection was made:
 * the server could not be reached, or there was no sending connection to try.
 */
export function neverReachedServer(failure: string | undefined): boolean {
  return failure === NO_CONNECTION_FAILURE || failure === 'not-connected' || failure === 'not-initialized';
}

/** The codes of a connection that broke or fell silent once it was made. */
const NO_ANSWER_CODES: ReadonlySet<string> = new Set(['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ENOTCONN']);

/**
 * Whether a failed send's `failure` token says that the server fell silent,
 * rather than that it answered no: there is then nothing to wait for but the
 * connection, and a send that has just gone through proves that is back.
 */
export function gotNoAnswer(failure: string | undefined): boolean {
  return neverReachedServer(failure) || (failure !== undefined && NO_ANSWER_CODES.has(failure));
}

/**
 * Whether the message was turned away for its size: by nodemailer, from the
 * limit the server named, or by the server itself (5.3.4, RFC 3463). A 552
 * alone does not say so; a full mailbox gets the same number.
 */
export function isTooLargeError(error: unknown): boolean {
  const e = error as NodemailerErr | null | undefined;
  if (typeof e?.responseCode === 'number') return e.responseCode >= 500 && typeof e.response === 'string' && /\b5\.3\.4\b/.test(e.response);
  return e?.code === 'EMESSAGE' && /size larger than allowed/i.test(String(e.message));
}

/**
 * True when a send/auth failure is specifically an authentication / expired-token
 * error — the signal the OAuth send path uses to force a token refresh + reconnect
 * + retry (an OAuth access token expires ~hourly while the transporter caches the
 * one it connected with). Matches the SMTP EAUTH code (535), a `code: 'EAUTH'`,
 * and the common server phrasings (Sarv answers "500 invalid or expired token";
 * Gmail/others use "Invalid login" / "authentication failed" / "invalid
 * credentials"). Accepts an Error or a raw message string (the outbox carries the
 * failure as a string).
 */
export function isAuthTokenError(error: unknown): boolean {
  const e = error as NodemailerErr | undefined;
  if (e?.responseCode === 535 || e?.code === 'EAUTH') return true;
  const message = typeof error === 'string' ? error : e?.message;
  if (!message) return false;
  return /invalid or expired token|invalid login|authentication failed|authenticationfailed|invalid credentials|auth(?:entication)? (?:failed|error)|expired token|token (?:has )?expired/i.test(
    message,
  );
}
