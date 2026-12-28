// Centralized IMAP error classification — the single source of truth for how to
// react to a failure. Previously duplicated (with divergent substring lists)
// across connection-manager, operation-queue, and realtime-manager, which let
// quota/throttle responses be misclassified as generic failures and retried
// into a storm.
//
// Ordering matters at call sites: check isRateLimited / isQuotaError BEFORE
// isConnectionError, since a quota/throttle error is not a socket failure and
// must be backed off, not reconnected.

import { isTerminalOAuthError, oauthTokenErrorOf } from '../oauth/oauth-errors';
import { isPlaintextNotAllowedError } from '../utils/connection-security';
import { isTimeoutError } from '../utils/timeout';
import { isCertificateUntrustedError } from '../utils/tls';

type AnyErr = Error & {
  code?: string;
  textCode?: string;
  source?: string;
  serverResponse?: string;
  responseText?: string;
  throttleReset?: number;
  /** ImapFlow: set on STARTTLS / TLS-upgrade failures. */
  tlsFailed?: boolean;
  /** ImapFlow: set on a failed LOGIN / AUTHENTICATE (kept by `toImapError`). */
  authenticationFailed?: boolean;
  /** ImapFlow: the bracketed response code of that reply, e.g. `AUTHENTICATIONFAILED`. */
  serverResponseCode?: string;
  /** ImapFlow: the refused folder is not in the server's list either (kept by `toImapError`). */
  mailboxMissing?: boolean;
  /** ImapFlow: 'NO' | 'BAD' — set only when the SERVER answered the command. */
  responseStatus?: string;
  status?: number;
  cause?: unknown;
};

/**
 * Lowercased haystack of all human-readable fields on the error — including
 * `error.cause`. undici's `fetch` rejects with a bland `TypeError: fetch failed`
 * and stashes the real reason (ECONNREFUSED / ENOTFOUND / ETIMEDOUT …) on
 * `.cause`, so classifiers must look there too or every network fetch failure
 * reads as "unknown".
 */
function haystack(error: unknown): string {
  if (!(error instanceof Error)) return '';
  const e = error as AnyErr;
  const causeText = e.cause instanceof Error
    ? e.cause.message
    : typeof e.cause === 'string'
      ? e.cause
      : '';
  const causeCode = e.cause instanceof Error ? (e.cause as AnyErr).code || '' : '';
  return [e.message, causeText, causeCode, e.serverResponse, e.responseText]
    .filter(Boolean).join(' ').toLowerCase();
}

/**
 * Split a failed IMAP op into the three things the Outbox "Failed actions" list
 * shows the user: the error message, the COMMAND we sent, and the SERVER's reply.
 *   - `attemptedCommand`: the literal IMAP command (ImapFlow `executedCommand`),
 *     e.g. "UID STORE 3085 +FLAGS (\Seen)". Undefined for connection errors — the
 *     op never reached the server — where the UI falls back to describing the op.
 *   - `serverResponse`: the tagged NO/BAD status + server text, e.g.
 *     "NO [TRYCREATE] Mailbox doesn't exist". Undefined when there was no reply
 *     (a pure connection failure) — then the message ("Connection not available")
 *     is the whole story.
 * Works on both our IMAPError and a raw ImapFlow error.
 */
export function extractOpFailureDetail(error: unknown): {
  message: string;
  attemptedCommand?: string;
  serverResponse?: string;
} {
  const e = error as (Error & {
    executedCommand?: string;
    responseStatus?: string;
    responseText?: string;
    serverResponse?: string;
  }) | undefined;
  const message = e?.message ?? String(error);
  const attemptedCommand = e?.executedCommand || undefined;
  const serverResponse = [e?.responseStatus, e?.responseText ?? e?.serverResponse]
    .filter(Boolean)
    .join(' ')
    .trim() || undefined;
  return { message, attemptedCommand, serverResponse };
}

/**
 * The server has no message under this UID (any more). Final for that message:
 * a UID is never given to another one, so asking again gets the same answer.
 */
export function isMessageGoneError(error: unknown): boolean {
  return error instanceof Error && (error as AnyErr).code === 'MESSAGE_NOT_FOUND';
}

/**
 * ImapFlow's connect-PHASE timeouts — the TCP/TLS connect, the STARTTLS upgrade,
 * or the server greeting failing to complete inside ImapFlow's OWN window (10s by
 * default here). ImapFlow raises these as plain `Error`s with `code` one of
 * CONNECT_TIMEOUT / UPGRADE_TIMEOUT / GREETING_TIMEOUT and a "... in required
 * time" message. Our `toImapError` rewrites that code to the generic
 * CONNECTION_ERROR but KEEPS the message verbatim, so we match on BOTH the raw
 * code (defense in depth for un-wrapped errors) and the surviving message.
 *
 * These slip past `isTimeoutError` (they are not our withTimeout `TimeoutError`
 * and carry no `isTimeout` flag) AND — because "required time" is neither "timed
 * out" nor "timeout" — past every substring in `isConnectionError` too, so with
 * nothing matching them they were classified as NOTHING. Near a saturated
 * per-account cap (Gmail ~15) a fresh connect just hangs until this fires, which
 * makes it the DOMINANT failure of the pool's backfill/drain: the shared quota
 * back-off never recognised it, so the pool re-hammered the cap indefinitely.
 * It must be treated as a connection error AND parked. */
export function isConnectTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as AnyErr).code;
  if (code === 'CONNECT_TIMEOUT' || code === 'UPGRADE_TIMEOUT' || code === 'GREETING_TIMEOUT') {
    return true;
  }
  return haystack(error).includes('in required time');
}

/**
 * The pool's own connection-cap back-off refusal (`PoolConnectionParkedError`):
 * a connect was declined because the shared per-account window is still parked.
 * It is NOT a socket failure and NOT the op's fault — the right response is to
 * retry after the window, exactly like a transient connection error — so it is
 * folded into `isConnectionError` below, which is what every re-queue / "don't
 * dead-letter" / "don't WARN-spam" guard already keys off. Matched by message
 * because the class lives in connection-pool.ts and importing it here would be a
 * circular dependency; the message is stable and distinctive.
 */
export function isConnectionParkedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return haystack(error).includes('connection pool parked');
}

/** The haystack words that say a wait ran out (ETIMEDOUT, "timed out after Nms", "Timeout"). */
const TIMEOUT_WORDS = ['etimedout', 'timed out', 'timeout'] as const;
const hasTimeoutWording = (haystackText: string): boolean => TIMEOUT_WORDS.some((word) => haystackText.includes(word));
/** The haystack word for a connection the far end refused. */
const CONNECTION_REFUSED_WORD = 'econnrefused';

/**
 * A connection the far end refused outright (ECONNREFUSED, on the error or
 * its `cause`): nothing is listening on that host and port, or a firewall
 * rejects it. One kind of {@link isConnectionError}, told apart so a user can
 * be told to check the server name and port rather than their network.
 */
export function isConnectionRefusedError(error: unknown): boolean {
  return error instanceof Error && haystack(error).includes(CONNECTION_REFUSED_WORD);
}

/**
 * A wait that ran out: ImapFlow's connect-phase timeouts, our own
 * `withTimeout` losing its race, or a socket / command reporting ETIMEDOUT or
 * "timed out". Says only what happened, not what to do: unlike
 * {@link isConnectionError} it includes a `withTimeout` whose message has no
 * timeout wording, so it must not stand in for that classifier's
 * re-queue / reconnect decisions.
 */
export function isNetworkTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // nodemailer's "Greeting never received" says so in its code only.
  return isTimeoutError(error) || isConnectTimeoutError(error) || (error as AnyErr).code === 'ETIMEDOUT' || hasTimeoutWording(haystack(error));
}

/**
 * Socket/network-level failure — reconnecting (IMAP) or retrying (HTTP) is the
 * correct response. Deliberately conservative (does NOT match a bare
 * "timeout"/"connection") so a command-level timeout isn't mistaken for a dead
 * socket and re-queued forever. Also covers undici `fetch failed` (host
 * unreachable / DNS / connection refused) so LLM HTTP calls can reuse this.
 */
export function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // ImapFlow's connect/upgrade/greeting timeouts are genuine connection-
  // establishment failures — reconnect/retry, don't dead-letter — but their
  // "in required time" wording matches none of the substrings below.
  if (isConnectTimeoutError(error)) return true;
  // A pool cap back-off refusal is "connection temporarily unavailable, retry
  // later" — the same handling as a transient connection error (re-queue, no
  // dead-letter, no error-level log).
  if (isConnectionParkedError(error)) return true;
  const m = haystack(error);
  return (
    m.includes('connection ended') ||
    m.includes('connection closed') ||
    m.includes('not connected') ||
    // ImapFlow raises "Connection not available" (code NoConnection) when the
    // socket drops mid-command — and our openFolder wraps it as
    // SELECT_FOLDER_ERROR with the same message. It means the CONNECTION died,
    // not that the op is invalid, so RE-QUEUE + retry after reconnect instead of
    // dead-lettering a valid op (the label-mirror ops that piled up as "failed"
    // on disconnect/shutdown).
    m.includes('connection not available') ||
    // ImapFlow's word for a server that hung up before its greeting (codes
    // ClosedAfterConnectTLS / ClosedAfterConnectText): the wrong security for
    // the port, or a server that is restarting.
    m.includes('unexpected close') ||
    String((error as AnyErr).code ?? '').startsWith('ClosedAfterConnect') ||
    m.includes('socket') ||
    m.includes('epipe') ||
    m.includes('econnreset') ||
    m.includes(CONNECTION_REFUSED_WORD) ||
    // Our own op/connect timeouts (withTimeout → "IMAP STORE … timed out after
    // 60000ms", "… timed out after Nms") mean the CONNECTION is hung, not that
    // the change is invalid. Treat as connection errors so the op-queue RE-QUEUES
    // and retries after reconnect instead of dead-lettering a valid read/move on
    // the first stall (the "Failed actions" pile-up on a flaky server).
    hasTimeoutWording(m) ||
    m.includes('enotconn') ||
    m.includes('enotfound') ||
    m.includes('eai_again') ||
    m.includes('ehostunreach') ||
    m.includes('enetunreach') ||
    m.includes('enetdown') ||
    m.includes('fetch failed')
  );
}

/**
 * Transient HTTP *upstream* failure — a valid response from a gateway/proxy
 * (nginx, Cloudflare, a load balancer) that couldn't reach the real backend:
 * 502 Bad Gateway, 503 Service Unavailable, 504 Gateway Timeout. Distinct from
 * isConnectionError (socket/DNS level) because the HTTP round-trip *succeeded*
 * — so retrying next cycle is the right response, just like a network blip.
 * Reads the `status` attached at the fetch throw site, with a message/body
 * fallback for callers that don't set it.
 */
export function isUpstreamError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as AnyErr).status;
  if (status === 502 || status === 503 || status === 504) return true;
  const m = haystack(error);
  return (
    m.includes('502') ||
    m.includes('503') ||
    m.includes('504') ||
    m.includes('bad gateway') ||
    m.includes('service unavailable') ||
    m.includes('gateway timeout')
  );
}

/**
 * RFC 5530 response codes on a sign-in reply that settle the credentials as
 * refused: wrong password or token (AUTHENTICATIONFAILED), an identity that
 * may not use this mailbox (AUTHORIZATIONFAILED), an expired password
 * (EXPIRED). Only the user can fix these.
 */
const REFUSED_SIGN_IN_CODES: ReadonlySet<string> = new Set(['AUTHENTICATIONFAILED', 'AUTHORIZATIONFAILED', 'EXPIRED']);

/**
 * Response codes on a sign-in reply that say it was turned away for a reason
 * that is NOT the credentials: one that passes on its own (RFC 5530
 * UNAVAILABLE — Dovecot's "Temporary authentication failure" — INUSE, LIMIT,
 * SERVERBUG, OVERQUOTA, and the common THROTTLED), or a security setting
 * (PRIVACYREQUIRED). Latching "sign in again" on one would stop a healthy
 * account until the user re-entered a password that was right all along.
 */
const NOT_A_CREDENTIAL_VERDICT_CODES: ReadonlySet<string> = new Set([
  'UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG', 'OVERQUOTA', 'THROTTLED', 'PRIVACYREQUIRED',
]);

/** A refused sign-in in the words servers use (matched against the lower-cased haystack). */
const REFUSED_SIGN_IN_WORDS = [
  'invalid credentials',
  'authentication failed',
  'authenticationfailed',
  'login failed',
  'bad credentials',
  'app password',
  // ImapFlow could not agree on ANY SASL mechanism: it has a token but the
  // server advertises no AUTH=XOAUTH2/OAUTHBEARER, or a password but no
  // AUTH=PLAIN/LOGIN. Terminal in exactly the same way — retrying re-runs the
  // identical capability check — so it must stop the reconnect ladder and
  // surface re-authentication rather than spin forever.
  'unsupported authentication mechanism',
] as const;

/**
 * More refusal wordings the window's old text match caught before main
 * answered codes (CASA 6.2.1): Microsoft 365's "NO AUTHENTICATE failed.",
 * "Invalid login or password", "Unauthorized", Gmail's "Application-specific
 * password required" and "Username and Password not accepted". Looser words,
 * so a reply that also reads as throttling or a connection cap is never
 * taken for one.
 */
const LOOSE_REFUSED_SIGN_IN_WORDS = [
  'authenticate failed',
  'invalid login',
  'unauthorized',
  'password not accepted',
  'application-specific password',
] as const;

/** Authentication failure — terminal until the user re-enters credentials. */
export function isAuthError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as AnyErr;
  if (e.textCode === 'AUTHENTICATIONFAILED') return true;
  if (e.source === 'authentication') return true;
  // A connect that could not MINT a bearer because the OAuth session is
  // revoked/expired never reaches the server, so none of the substrings below
  // appear — yet it is terminal in exactly the sense this latch exists for:
  // retrying re-runs the identical rejection. Without this, a revoked refresh
  // token left the reconnect ladder dialling forever, replaying a dead token at
  // the token endpoint hundreds of times a minute (observed 2026-09-08).
  //
  // Delegated to isTerminalOAuthError rather than matched on text, because the
  // distinction that matters is by ERROR CODE: a refresh cut short by a closing
  // laptop lid or a network blip must NOT latch this, or a sleeping machine
  // would stop reconnecting until the user signed in again.
  //
  // The IMAP client re-throws that failure under its own OAUTH_REFRESH_FAILED,
  // so the token layer's error is usually on `cause`, not the error itself.
  const tokenError = oauthTokenErrorOf(error);
  if (tokenError !== undefined) return isTerminalOAuthError(tokenError);
  // The server's own bracketed verdict (kept by toImapError; it is not in
  // the reply text) decides first, either way.
  const responseCode = typeof e.serverResponseCode === 'string' ? e.serverResponseCode.toUpperCase() : '';
  if (REFUSED_SIGN_IN_CODES.has(responseCode)) return true;
  if (NOT_A_CREDENTIAL_VERDICT_CODES.has(responseCode)) return false;
  const m = haystack(error);
  if (REFUSED_SIGN_IN_WORDS.some((word) => m.includes(word))) return true;
  // Throttling or a connection cap at LOGIN (Gmail's "[ALERT] Too many
  // simultaneous connections") is turned away for now, not refused.
  if (isRateLimited(error) || isQuotaError(error)) return false;
  // ImapFlow's marker on a LOGIN / AUTHENTICATE the SERVER answered NO or
  // BAD, whatever its wording. Only then: ImapFlow sets the same flag on its
  // own AuthenticationFailure("Already logged out"), raised when a connect we
  // force-closed (a timeout) reaches the sign-in step — a dead socket, not a
  // verdict on the credentials.
  if (e.authenticationFailed === true && (e.responseStatus === 'NO' || e.responseStatus === 'BAD')) return true;
  return LOOSE_REFUSED_SIGN_IN_WORDS.some((word) => m.includes(word));
}

/** IMAPError code: a STARTTLS account's server would not encrypt (CASA M-5). */
export const STARTTLS_UNAVAILABLE = 'STARTTLS_UNAVAILABLE';

/**
 * A STARTTLS account whose server would not do STARTTLS — not advertised,
 * refused, or stripped by someone on the network. Terminal until the user
 * changes the account's connection security: retrying re-runs the identical
 * refusal, so the reconnect ladder must stop. It is deliberately NOT an auth
 * error (the password was never sent, and must not be forgotten) and NOT a
 * connection error (it must not be re-queued as a blip).
 */
export function isStartTlsUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as AnyErr;
  if (e.code === STARTTLS_UNAVAILABLE) return true;
  // ImapFlow's own shape, should one escape untranslated.
  return e.tlsFailed === true && /does not support STARTTLS/i.test(error.message);
}

/**
 * A connect the account's security settings refused before any credential was
 * sent: a STARTTLS account whose server would not encrypt (CASA M-5), a server
 * whose certificate is not trusted (CASA 4.1.2 — no approved certificate, or
 * not the approved one), or connection security None for a server that is not
 * this computer (CASA 4.1.2, refused before any socket opens). All are
 * terminal until the user acts (changes the connection security, or approves a
 * certificate in main), so the reconnect ladder and the pool latch them
 * instead of dialling again; none is an auth error (the password must not be
 * forgotten).
 */
export function isSecurityRefusalError(error: unknown): boolean {
  return isStartTlsUnavailableError(error) || isCertificateUntrustedError(error) || isPlaintextNotAllowedError(error);
}

/**
 * Per-account connection-cap violation (e.g. Gmail's ~15 simultaneous
 * connections). Retrying immediately just adds another connect against a
 * saturated cap — the caller must back off and shrink concurrency instead.
 */
export function isQuotaError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const m = haystack(error);
  return (
    m.includes('too many simultaneous connections') ||
    m.includes('connection limit') ||
    m.includes('maximum number of connections') ||
    m.includes('overquota')
  );
}

/**
 * Server-requested throttling / rate limit. ImapFlow parses the throttle
 * response, waits out the server's suggested delay internally, then rejects
 * with `code === 'ETHROTTLE'` and `throttleReset` (ms). We honor that instead
 * of retrying blindly.
 */
export function isRateLimited(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as AnyErr;
  if (e.code === 'ETHROTTLE') return true;
  const m = haystack(error);
  return (
    m.includes('throttled') ||
    m.includes('throttle') ||
    m.includes('backoff') ||
    m.includes('rate limit') ||
    m.includes('try again later')
  );
}

/**
 * The SERVER answered this command NO or BAD and meant it: a folder that is
 * gone or may not be read. Not a connection failure (nothing was answered), not
 * a sign-in, and not a "not now" (throttling, a connection cap, a response code
 * that passes on its own), all of which are asked again.
 */
export function isServerRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as AnyErr;
  if (e.responseStatus !== 'NO' && e.responseStatus !== 'BAD') return false;
  if (NOT_A_CREDENTIAL_VERDICT_CODES.has(String(e.serverResponseCode ?? '').toUpperCase())) return false;
  return !isTransientFailure(error) && !isAuthError(error);
}

/** The server refused to open a folder because it has none by that name (any more). */
export function isMailboxMissing(error: unknown): boolean {
  if (!isServerRefusal(error)) return false;
  const { mailboxMissing, serverResponseCode } = error as AnyErr;
  return mailboxMissing === true || String(serverResponseCode ?? '').toUpperCase() === 'NONEXISTENT';
}

/**
 * "Not now": the line dropped, the server asked for a pause, or it has no
 * connection to spare. The same request is right and is asked again later,
 * which costs no try and is nothing to tell the user.
 */
export function isTransientFailure(error: unknown): boolean {
  return isConnectionError(error) || isRateLimited(error) || isQuotaError(error);
}

/**
 * Server-suggested backoff delay in ms from a rate-limit error, if provided
 * (ImapFlow's `throttleReset`). Callers should add jitter and apply a sane cap.
 */
export function getSuggestedBackoffMs(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const reset = (error as AnyErr).throttleReset;
  return typeof reset === 'number' && reset > 0 ? reset : null;
}

/**
 * Human-readable one-line description of a (possibly network) error, unwrapping
 * undici's `error.cause`. A bare "fetch failed" tells you nothing; this surfaces
 * the real reason — ENOTFOUND (DNS/VPN), ECONNREFUSED (nothing listening),
 * ETIMEDOUT (firewall/proxy), or a TLS cert error — so failures are diagnosable
 * instead of opaque.
 */
export function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const e = error as AnyErr;
  const cause = e.cause instanceof Error ? (e.cause as AnyErr) : undefined;
  const code = e.code || cause?.code || '';
  const causeMsg = cause?.message || '';
  const detail = [code, causeMsg].filter(Boolean).join(': ');
  return detail && detail !== e.message ? `${e.message} (${detail})` : e.message;
}
