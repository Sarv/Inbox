/**
 * What an IPC handler tells the app window when it fails (CASA 6.2.1: no
 * verbose error output in production).
 *
 * A caught error's message is never sent. ImapFlow and nodemailer quote the
 * server's reply, Node's file errors the path, a resolver the host name,
 * SQLite the table, a parse error the text it choked on — and the window may
 * show whatever it gets. So a failure answer carries exactly one of:
 *
 *   1. the message of a `UserFacingError` (`@sarvinbox/core`): a sentence our
 *      code wrote for the user, with its code;
 *   2. a fixed sentence for a failure recognised here (no network, timed
 *      out, refused, certificate, STARTTLS, plaintext, a sign-in kept from
 *      a server not its provider's, sign-in refused, throttled, too large),
 *      with a stable code from `FAILURE_CODES`;
 *   3. the handler's own fixed `fallback` ("Could not load your filters."),
 *      with no code.
 *
 * The error itself goes to app.log as ONE line: the handler's context and
 * `errorDiagnostic(error)` (class, code, status), never its message.
 *
 * The classifiers are core's own (imap-errors, smtp-errors, oauth-errors, tls,
 * connection-security, attachment-size-limit), in the order their own docs
 * require: the security refusals and the sign-in before the network (a
 * certificate failure can mention the socket), throttling before the network
 * (a quota reply is not a dead socket), a timeout before the generic
 * connection failure.
 */
import {
  createLogger,
  errorDiagnostic,
  isAttachmentSizeLimitError,
  isAuthError,
  isAuthTokenError,
  isCertificateUntrustedError,
  isChromiumNetError,
  isConnectTimeoutError,
  isConnectionError,
  isConnectionRefusedError,
  isNetworkTimeoutError,
  isPlaintextNotAllowedError,
  isQuotaError,
  isRateLimited,
  isStartTlsUnavailableError,
  isStarttlsRefusedError,
  isUserFacingError,
  oauthTokenErrorOf,
  PLAINTEXT_NOT_ALLOWED_MESSAGE,
  type FailureCode,
} from '@sarvinbox/core';
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp';

const logger = createLogger('IPC');

/**
 * What the safety net in `ipc-sender-guard.ts` answers for an exception that
 * escaped a handler and is none of the recognised kinds.
 */
export const IPC_GENERIC_FAILURE_MESSAGE = 'Sarv Inbox could not complete that request. Please try again.';

/** The codes chosen here; the others only ever come from a UserFacingError. */
type ClassifiedCode = Exclude<FailureCode, 'ACCOUNT_UNAVAILABLE' | 'ALREADY_IN_PROGRESS' | 'CANCELLED' | 'ATTACHMENT_CONTENT_MISMATCH' | 'SECURE_STORAGE_UNAVAILABLE'>;

/**
 * The fixed sentences for the recognised failures, by code. Exported for
 * tests and for wording reuse. A getter for the one sentence core owns, and
 * nothing read from core at import time below, so a test that mocks
 * `@sarvinbox/core` only needs these when it reaches a failure.
 */
export const FAILURE_MESSAGES: Readonly<Record<ClassifiedCode, string>> = Object.freeze({
  get PLAINTEXT_NOT_ALLOWED() { return PLAINTEXT_NOT_ALLOWED_MESSAGE; },
  CERTIFICATE_UNTRUSTED:
    "The server's certificate is not trusted, so Sarv Inbox stopped before sending anything. "
    + 'For a mail account, open Settings → Accounts and reconnect it to review the certificate.',
  STARTTLS_UNAVAILABLE:
    'The mail server did not agree to encrypt the connection (STARTTLS), so Sarv Inbox stopped before sending your password. '
    + 'Try another network, or choose SSL/TLS in the account settings if the server offers it.',
  TOKEN_DESTINATION_REFUSED:
    'Sarv Inbox stopped before contacting the server: this sign-in may only be sent to its provider\'s own mail servers, '
    + 'and this server address is not one of them. Check the server name in the account settings.',
  AUTH_REFUSED: 'The server did not accept the sign-in. Check the password, or sign in to the account again.',
  ATTACHMENT_SIZE_LIMIT: 'The attachment is too large for this action.',
  RATE_LIMITED: 'The server is limiting requests right now. Wait a few minutes, then try again.',
  NETWORK_TIMEOUT: 'The server took too long to answer. Check your internet connection, then try again.',
  CONNECTION_REFUSED: 'The server refused the connection. Check the server name and port, then try again.',
  NETWORK_UNREACHABLE: 'Sarv Inbox could not reach the server. Check your internet connection, then try again.',
});

/** An OAuth bearer refused for the host it was about to go to (`assertOAuthMailHost`), itself or as a cause. */
function isTokenDestinationRefused(error: unknown): boolean {
  return (oauthTokenErrorOf(error) as { code?: unknown } | undefined)?.code === 'TOKEN_DESTINATION_REFUSED';
}

/**
 * The recognised failures, in the order they are tried. The codes are
 * FAILURE_CODES' own strings (the type checks each against FailureCode).
 */
const CLASSIFIERS: ReadonlyArray<readonly [ClassifiedCode, (error: unknown) => boolean]> = [
  ['PLAINTEXT_NOT_ALLOWED', (error) => isPlaintextNotAllowedError(error)],
  ['CERTIFICATE_UNTRUSTED', (error) => isCertificateUntrustedError(error)],
  // IMAP's refusal (coded) and nodemailer's (SMTP) are told apart by different predicates.
  ['STARTTLS_UNAVAILABLE', (error) => isStartTlsUnavailableError(error) || isStarttlsRefusedError(error)],
  // Before AUTH_REFUSED, which would also match it (it is terminal): nothing
  // was contacted, and signing in again would not change the address.
  ['TOKEN_DESTINATION_REFUSED', (error) => isTokenDestinationRefused(error)],
  // IMAP's refusal, or a sending server's (nodemailer's EAUTH / 535, core's
  // isAuthTokenError). An OAuth token failure is left to isAuthError, which
  // tells a revoked grant from a refresh cut short by the network.
  ['AUTH_REFUSED', (error) => isAuthError(error) || (oauthTokenErrorOf(error) === undefined && isAuthTokenError(error))],
  ['ATTACHMENT_SIZE_LIMIT', (error) => isAttachmentSizeLimitError(error)],
  ['RATE_LIMITED', (error) => isRateLimited(error) || isQuotaError(error)],
  // nodemailer says ETIMEDOUT in the code alone ("Greeting never received").
  ['NETWORK_TIMEOUT', (error) => isNetworkTimeoutError(error) || errorDiagnostic(error).code === 'ETIMEDOUT'],
  ['CONNECTION_REFUSED', (error) => isConnectionRefusedError(error)],
  ['NETWORK_UNREACHABLE', (error) => isConnectionError(error) || isChromiumNetError(error)],
];

/** What a failure may tell the window: a sentence, and a stable code when there is one. */
export interface PublicFailure {
  message: string;
  code?: string;
  /**
   * How the sentence was chosen: `user-facing` (a `UserFacingError`, or the
   * OpenPGP sentence), `classified` (a recognised failure), or `fallback`
   * (the caller's sentence — an unexpected failure).
   */
  source: 'user-facing' | 'classified' | 'fallback';
}

/**
 * The sentence and code `error` may show the user. `fallback` is the
 * handler's own fixed sentence for anything not recognised: write it for
 * the action ("Could not save the filter."), never build it from the error.
 */
export function publicFailure(error: unknown, fallback: string): PublicFailure {
  if (isUserFacingError(error)) {
    // errorDiagnostic keeps a code only if it is an identifier, never prose.
    const { code } = errorDiagnostic(error);
    return { message: error.message, ...(code ? { code } : {}), source: 'user-facing' };
  }
  // CASA 4.1.4: every OpenPGP failure reads this one sentence, and its cause
  // (the error's code) is never told apart — so no code here. The flows that
  // may act on one (`locked`, `passphrase-required`) add `pgpFlowCode(error)`.
  if (error instanceof Error && error.message === PGP_FAILURE_MESSAGE) {
    return { message: PGP_FAILURE_MESSAGE, source: 'user-facing' };
  }
  for (const [code, matches] of CLASSIFIERS) {
    if (matches(error)) return { message: FAILURE_MESSAGES[code], code, source: 'classified' };
  }
  return { message: fallback, source: 'fallback' };
}

/** {@link publicFailure}'s sentence alone. */
export function publicErrorMessage(error: unknown, fallback: string): string {
  return publicFailure(error, fallback).message;
}

/** Extra fields a failure answer may carry. Never `success` or `error`: those are the helper's. */
export type IpcFailureExtra = Record<string, unknown> & { success?: never; error?: never };

/** A handler's failure answer. */
export type IpcFailureAnswer<E extends IpcFailureExtra = Record<never, never>> = {
  success: false;
  /** A sentence safe to show: never a caught error's message. */
  error: string;
  /** A stable code (`FAILURE_CODES`, or the UserFacingError's own) when there is one. */
  code?: string;
} & E;

/**
 * The failure answer `{ success: false, error, code?, ...extra }`, WITHOUT a
 * log line — for a catch that already writes its one line about this
 * failure with `errorDiagnostic` (or `logPgpFailure`) and keeps it. Anywhere
 * else use {@link ipcFailure}, which logs.
 */
export function ipcFailureAnswer<E extends IpcFailureExtra = Record<never, never>>(
  error: unknown,
  fallback: string,
  extra?: E,
): IpcFailureAnswer<E> {
  return answerFor(publicFailure(error, fallback), extra);
}

function answerFor<E extends IpcFailureExtra>({ message, code }: PublicFailure, extra?: E): IpcFailureAnswer<E> {
  return { success: false, error: message, ...(code ? { code } : {}), ...extra } as IpcFailureAnswer<E>;
}

/**
 * What a connect with settings the user has just typed says when the server
 * name, the port or the security is what is wrong: "check your internet
 * connection" (or the password) sent them looking in the wrong place.
 */
export const ACCOUNT_FORM_MESSAGES = Object.freeze({
  nameNotFound: 'No server has this name. Check the server name.',
  noAnswer: 'Nothing answered on this port. Check the port.',
  noGreeting: 'The server did not answer on this port. Check the port and the security setting.',
  notTls: 'This port does not use SSL/TLS. Try STARTTLS or another port.',
});

/** Which of {@link ACCOUNT_FORM_MESSAGES} says it, or null when none does. */
function accountFormMessage(error: unknown, offline: boolean): string | null {
  if (!(error instanceof Error)) return null;
  // Node's TLS client, given a plain-text greeting (OpenSSL and BoringSSL spell it differently).
  if (/wrong[ _]version[ _]number/i.test(error.message)) return ACCOUNT_FORM_MESSAGES.notTls;
  // With no network no name is found and nothing answers: that is not the form's fault.
  if (offline) return null;
  if (/\bENOTFOUND\b/.test(error.message)) return ACCOUNT_FORM_MESSAGES.nameNotFound;
  // The connect phase only (ImapFlow's and nodemailer's own timers): a sign-in
  // that takes too long was answered on that port.
  const timer = (error as { timeoutType?: unknown }).timeoutType;
  if (timer === 'GREETING_TIMEOUT') return ACCOUNT_FORM_MESSAGES.noGreeting;
  if (timer === 'CONNECT_TIMEOUT') return ACCOUNT_FORM_MESSAGES.noAnswer;
  if (!isConnectTimeoutError(error) || /upgrade/i.test(error.message)) return null;
  return /greeting/i.test(error.message) ? ACCOUNT_FORM_MESSAGES.noGreeting : ACCOUNT_FORM_MESSAGES.noAnswer;
}

/**
 * {@link ipcFailureAnswer} for a connect made with settings the user typed: the
 * same codes, with a sentence that names the setting to check. `offline` is
 * whether this computer has no network at all (`looksOffline`). Not for an
 * account that has worked with these settings: there the server is down.
 */
export function accountFormFailureAnswer<E extends IpcFailureExtra = Record<never, never>>(
  error: unknown,
  fallback: string,
  offline: boolean,
  extra?: E,
): IpcFailureAnswer<E> {
  const failure = publicFailure(error, fallback);
  // A refusal of our own, a certificate or a wrong password is never a wrong port.
  const settled = failure.source === 'user-facing' || (failure.source === 'classified' && !NETWORK_CODES.has(failure.code));
  const message = settled ? null : accountFormMessage(error, offline);
  return answerFor(message ? { ...failure, message } : failure, extra);
}

const NETWORK_CODES: ReadonlySet<string | undefined> = new Set<ClassifiedCode>(['NETWORK_TIMEOUT', 'NETWORK_UNREACHABLE']);

/**
 * Log a handler's failure (ONE line: `context` and `errorDiagnostic(error)`,
 * never the message) and return its answer, `{ success: false, error, code?,
 * ...extra }`.
 *
 * `context` is what was being done, for app.log: the channel, optionally
 * with ids or log labels (`filters:update`, `accounts:remove
 * ${accountLogLabel(id)}`) — never mail, names or the error's text. A
 * recognised or user-facing failure is a warning; one that fell back to the
 * handler's sentence is an error (nothing expected it).
 */
export function ipcFailure<E extends IpcFailureExtra = Record<never, never>>(
  context: string,
  error: unknown,
  fallback: string,
  extra?: E,
): IpcFailureAnswer<E> {
  const failure = publicFailure(error, fallback);
  writeFailureLine(context, error, failure);
  return answerFor(failure, extra);
}

/**
 * The one log line for a failure, without building an answer: for the
 * handler safety net, and for a catch that answers some other way (a
 * fixed result, a rethrow it cannot avoid).
 */
export function logIpcFailure(context: string, error: unknown): void {
  writeFailureLine(context, error, publicFailure(error, ''));
}

function writeFailureLine(context: string, error: unknown, { code, source }: PublicFailure): void {
  const line = `${context} failed${code ? ` (${code})` : ''}`;
  if (source === 'fallback') logger.error(line, errorDiagnostic(error));
  else logger.warn(line, errorDiagnostic(error));
}
