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
