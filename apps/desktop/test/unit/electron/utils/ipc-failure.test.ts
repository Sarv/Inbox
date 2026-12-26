import {
  AttachmentSizeLimitError,
  FAILURE_CODES,
  getLogLevel,
  PLAINTEXT_NOT_ALLOWED_MESSAGE,
  setLogLevel,
  setLogSink,
  TimeoutError,
  UserFacingError,
} from '@sarvinbox/core';
import { PGP_FAILURE_MESSAGE, PgpOpenError } from '@sarvinbox/core/pgp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { UserFacingError as SourceUserFacingError } from '../../../../../../packages/core/src/utils/user-facing-error';
import {
  ACCOUNT_FORM_MESSAGES,
  accountFormFailureAnswer,
  FAILURE_MESSAGES,
  IPC_GENERIC_FAILURE_MESSAGE,
  ipcFailure,
  ipcFailureAnswer,
  logIpcFailure,
  publicErrorMessage,
  publicFailure,
} from '../../../../electron/utils/ipc-failure';

// CASA 6.2.1: an IPC answer never carries a caught error's message. What
// breaks if this file fails: a handler's failure shows the window (and the
// user) a server's reply, a file path or a host name again; or a sentence
// our code wrote for the user is lost behind a generic one; or the code the
// renderer branches on changes; or the error's text reaches app.log.

/** Planted in every error's message: it must never come out of the helper. */
const SENTINEL = 'sentinel-imap.private-host.test:/Users/sentinel/Mail/secret.eml NO [ALERT] sentinel-reply';
const FALLBACK = 'Could not load your filters.';

const coded = (code: string, extra: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(`${SENTINEL} ${code}`), { code, ...extra });

let logs: CapturedLogs;
beforeEach(() => { logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }); });
afterEach(() => logs.stop());

describe('publicFailure — what a failure may tell the window', () => {
  // Breaks: a sentence written for the user ("Type the exact
  // confirmation…") is replaced by the generic fallback, or its code is lost.
  it('shows a UserFacingError as written, with its code', () => {
    const error = new UserFacingError('Type the exact confirmation.', { code: FAILURE_CODES.ALREADY_IN_PROGRESS });
    expect(publicFailure(error, FALLBACK)).toEqual({
      message: 'Type the exact confirmation.', code: 'ALREADY_IN_PROGRESS', source: 'user-facing',
    });
    expect(publicFailure(new UserFacingError('No code.'), FALLBACK)).toEqual({ message: 'No code.', source: 'user-facing' });
  });

  // Breaks: a UserFacingError built by core's SOURCE (a test, a second
  // bundle) is not recognised by main's copy and loses its sentence.
  it('recognises a UserFacingError from another copy of core', () => {
    expect(publicErrorMessage(new SourceUserFacingError('From the other copy.'), FALLBACK)).toBe('From the other copy.');
  });

  // Breaks: a subclass whose `code` field was overwritten with prose passes
  // the prose to the window as a "code".
  it('passes only an identifier as the code', () => {
    const error = new UserFacingError('Sentence.');
    Object.defineProperty(error, 'code', { value: 'not an identifier at all' });
    expect(publicFailure(error, FALLBACK)).toEqual({ message: 'Sentence.', source: 'user-facing' });
  });

  // Breaks (CASA 4.1.4): an OpenPGP failure reads differently from the one
  // fixed sentence, or its cause (`bad-data`, `no-key`) reaches the window.
  it('keeps the one OpenPGP sentence and never its cause', () => {
    expect(publicFailure(new PgpOpenError('bad-data'), FALLBACK)).toEqual({ message: PGP_FAILURE_MESSAGE, source: 'user-facing' });
  });

  // One row per recognised failure: the fixed sentence and the stable code.
  // Breaks: a failure the user can act on (sign in again, check the network,
  // approve a certificate) reads as the vague fallback — or reads as the
  // wrong kind, the transient/permanent mix-up most real bugs here were.
  it.each([
    ['plaintext refused', coded('PLAINTEXT_NOT_ALLOWED'), 'PLAINTEXT_NOT_ALLOWED'],
    ['certificate untrusted (our refusal)', coded('CERTIFICATE_UNTRUSTED'), 'CERTIFICATE_UNTRUSTED'],
    ['certificate untrusted (raw handshake, on the cause)', Object.assign(new Error(SENTINEL), { code: 'ESOCKET', cause: coded('DEPTH_ZERO_SELF_SIGNED_CERT') }), 'CERTIFICATE_UNTRUSTED'],
    ['STARTTLS refused (IMAP)', coded('STARTTLS_UNAVAILABLE'), 'STARTTLS_UNAVAILABLE'],
    ['STARTTLS refused (SMTP, nodemailer)', Object.assign(new Error(SENTINEL), { starttlsRefused: true }), 'STARTTLS_UNAVAILABLE'],
    ['sign-in refused', Object.assign(new Error(SENTINEL), { textCode: 'AUTHENTICATIONFAILED' }), 'AUTH_REFUSED'],
    // Nothing was contacted: not "the server did not accept the sign-in", which
    // sends the user to sign in again for an address that will be refused again.
    ['OAuth sign-in kept from a server not its provider\'s', coded('TOKEN_DESTINATION_REFUSED'), 'TOKEN_DESTINATION_REFUSED'],
    ['the same, wrapped by a connect', Object.assign(new Error(SENTINEL), { code: 'OAUTH_REFRESH_FAILED', cause: coded('TOKEN_DESTINATION_REFUSED') }), 'TOKEN_DESTINATION_REFUSED'],
    // A sending server's refused login (nodemailer), which IMAP's test does not know.
    ['sign-in refused (SMTP, nodemailer EAUTH)', coded('EAUTH'), 'AUTH_REFUSED'],
    ['sign-in refused (SMTP 535)', Object.assign(new Error(SENTINEL), { responseCode: 535 }), 'AUTH_REFUSED'],
    ['attachment over the limit', new AttachmentSizeLimitError(SENTINEL), 'ATTACHMENT_SIZE_LIMIT'],
    ['throttled', coded('ETHROTTLE'), 'RATE_LIMITED'],
    ['connection cap', new Error(`${SENTINEL} Too many simultaneous connections`), 'RATE_LIMITED'],
    ['our own timeout', new TimeoutError(SENTINEL), 'NETWORK_TIMEOUT'],
    ['a socket timeout', coded('ETIMEDOUT'), 'NETWORK_TIMEOUT'],
    ['ImapFlow connect timeout', coded('CONNECT_TIMEOUT'), 'NETWORK_TIMEOUT'],
    ['connection refused', coded('ECONNREFUSED'), 'CONNECTION_REFUSED'],
    ['host not found', coded('ENOTFOUND'), 'NETWORK_UNREACHABLE'],
    ['a dropped connection', new Error(`${SENTINEL} Connection not available`), 'NETWORK_UNREACHABLE'],
    ['Chromium offline (net.fetch)', new Error('net::ERR_INTERNET_DISCONNECTED'), 'NETWORK_UNREACHABLE'],
  ] as const)('%s → a fixed sentence and %s', (_label, error, code) => {
    const failure = publicFailure(error, FALLBACK);
    expect(failure).toEqual({ message: FAILURE_MESSAGES[code], code, source: 'classified' });
    expect(failure.message).not.toContain('sentinel');
  });

  // Breaks: the plaintext refusal reads differently from the account form's
  // own sentence for the same refusal.
  it('words the plaintext refusal exactly as core does', () => {
    expect(FAILURE_MESSAGES.PLAINTEXT_NOT_ALLOWED).toBe(PLAINTEXT_NOT_ALLOWED_MESSAGE);
  });

  // Breaks: a security refusal is reworded as "check your connection" (the
  // certificate handshake can mention the socket) — the user retries forever
  // instead of reviewing the certificate.
  it('tells a security refusal apart before the network', () => {
    const tlsWithSocketWords = Object.assign(new Error('socket hang up: self-signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    expect(publicFailure(tlsWithSocketWords, FALLBACK).code).toBe('CERTIFICATE_UNTRUSTED');
    const quotaWithTimeoutWords = new Error('Too many simultaneous connections, timeout');
    expect(publicFailure(quotaWithTimeoutWords, FALLBACK).code).toBe('RATE_LIMITED');
  });

  // Breaks: a refresh cut short by the network reads "the server did not
  // accept the sign-in" because its wrapper's words match the SMTP phrasing:
  // an OAuth token failure is isAuthError's to judge, transient or terminal.
  it('leaves a transient OAuth refresh failure to the network rows', () => {
    const transient = Object.assign(new Error('OAuth token refresh failed: token expired, fetch failed'), {
      code: 'OAUTH_REFRESH_FAILED',
      cause: coded('TOKEN_EXCHANGE_NETWORK_ERROR'),
    });
    expect(publicFailure(transient, FALLBACK).code).not.toBe('AUTH_REFUSED');
  });

  // Breaks: an unexpected failure (a storage error naming its table, a
  // parse error quoting the text) reaches the window as written.
  it.each([
    ['a plain Error', new Error(SENTINEL)],
    ['an error with a code no rule knows', coded('SQLITE_CONSTRAINT')],
    ['a thrown string', SENTINEL],
    ['a thrown object', { message: SENTINEL }],
    ['nothing at all', undefined],
  ])('answers %s with the caller\'s fallback and no code', (_label, error) => {
    expect(publicFailure(error, FALLBACK)).toEqual({ message: FALLBACK, source: 'fallback' });
    expect(publicErrorMessage(error, FALLBACK)).toBe(FALLBACK);
  });
});

describe('ipcFailure — the answer and its one log line', () => {
  // Breaks: the answer's shape the renderer reads (`success`, `error`,
  // `code`) changes, or the handler's extra fields are dropped.
  it('answers { success: false, error, code } with the extra fields', () => {
    expect(ipcFailure('filters:list', coded('ECONNREFUSED'), FALLBACK, { retryable: true })).toEqual({
      success: false, error: FAILURE_MESSAGES.CONNECTION_REFUSED, code: 'CONNECTION_REFUSED', retryable: true,
    });
    expect(ipcFailure('filters:list', new Error(SENTINEL), FALLBACK)).toEqual({ success: false, error: FALLBACK });
  });

  // Breaks: a failure is logged twice (or not at all), or the line says
  // nothing about what failed.
  it('logs exactly one line: the context, the code, and the error\'s class and code', () => {
    ipcFailure('filters:update', coded('ECONNREFUSED'), FALLBACK);
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toMatch(/^\[WARN\] \[IPC\] filters:update failed \(CONNECTION_REFUSED\) /);
    expect(logs.lines[0]).toContain("name: 'Error'");
    expect(logs.lines[0]).toContain("code: 'ECONNREFUSED'");
  });

  // Breaks: an unexpected failure is logged as a routine warning and nobody
  // looks at it; a routine one (offline, a validation sentence) as an error.
  it('logs an unexpected failure as an error, a recognised or user-facing one as a warning', () => {
    ipcFailure('filters:list', new Error(SENTINEL), FALLBACK);
    ipcFailure('filters:list', new UserFacingError('Sentence.'), FALLBACK);
    expect(logs.lines.map((line) => line.slice(0, 7))).toEqual(['[ERROR]', '[WARN] ']);
  });

  // The sentinel test CLAUDE.md asks for. Breaks: the error's message (a
  // server reply, a path, a host) reaches app.log or the answer by any route.
  it('never puts the error\'s message in the answer or the log', () => {
    const errors: unknown[] = [
      new Error(SENTINEL), coded('ECONNREFUSED'), coded('SQLITE_ERROR'), new TimeoutError(SENTINEL),
      Object.assign(new Error(SENTINEL), { textCode: 'AUTHENTICATIONFAILED' }), SENTINEL, { message: SENTINEL },
    ];
    for (const error of errors) {
      expect(JSON.stringify(ipcFailure('filters:list', error, FALLBACK))).not.toContain('sentinel');
      expect(JSON.stringify(ipcFailureAnswer(error, FALLBACK))).not.toContain('sentinel');
      logIpcFailure('filters:list', error);
    }
    expect(logs.lines.length).toBe(errors.length * 2);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: a catch that already wrote its line (logPgpFailure) logs twice.
  it('ipcFailureAnswer builds the same answer without logging', () => {
    expect(ipcFailureAnswer(coded('ENOTFOUND'), FALLBACK, { alreadyRunning: false })).toEqual({
      success: false, error: FAILURE_MESSAGES.NETWORK_UNREACHABLE, code: 'NETWORK_UNREACHABLE', alreadyRunning: false,
    });
    expect(logs.lines).toEqual([]);
  });
});

// Breaks: the safety net's own sentence turns into something that names a
// cause, or stops being a sentence.
it('the generic sentence is fixed words', () => {
  expect(IPC_GENERIC_FAILURE_MESSAGE).toBe('Sarv Inbox could not complete that request. Please try again.');
});

describe('accountFormFailureAnswer — a connect with settings the user just typed', () => {
  const FORM_FALLBACK = 'Could not sign in with these settings.';
  const answer = (error: unknown, offline = false) => accountFormFailureAnswer(error, FORM_FALLBACK, offline);
  const failed = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);

  // Breaks: a typing mistake in the server name, a wrong port or the wrong
  // security reads "Check your internet connection" (or the password), and the
  // user looks for the fault in the wrong place.
  it.each([
    ['a name no server has (IMAP)', failed('getaddrinfo ENOTFOUND imap.typo.test', { code: 'CONNECTION_ERROR' }), ACCOUNT_FORM_MESSAGES.nameNotFound, 'NETWORK_UNREACHABLE'],
    ['a name no server has (SMTP)', failed('getaddrinfo ENOTFOUND smtp.typo.test', { code: 'EDNS' }), ACCOUNT_FORM_MESSAGES.nameNotFound, 'NETWORK_UNREACHABLE'],
    ['a port nothing answers on (IMAP)', failed('Failed to establish connection in required time', { code: 'CONNECTION_ERROR' }), ACCOUNT_FORM_MESSAGES.noAnswer, 'NETWORK_TIMEOUT'],
    ['a port nothing answers on (SMTP)', failed('Connection timeout', { code: 'ETIMEDOUT', timeoutType: 'CONNECT_TIMEOUT' }), ACCOUNT_FORM_MESSAGES.noAnswer, 'NETWORK_TIMEOUT'],
    ['a port that never greets (IMAP)', failed('Failed to receive greeting from server in required time. Maybe should use TLS?', { code: 'CONNECTION_ERROR' }), ACCOUNT_FORM_MESSAGES.noGreeting, 'NETWORK_TIMEOUT'],
    ['a port that never greets (SMTP)', failed('Greeting never received', { code: 'ETIMEDOUT', timeoutType: 'GREETING_TIMEOUT' }), ACCOUNT_FORM_MESSAGES.noGreeting, 'NETWORK_TIMEOUT'],
  ])('names the setting to check: %s', (_name, error, message, code) => {
    expect(answer(error)).toEqual({ success: false, error: message, code });
  });

  // Breaks: SSL/TLS on a plain port says "Check the server, port and password",
  // with no word about the security that is wrong.
  it.each([
    'write EPROTO 80C2:error:0A00010B:SSL routines:ssl3_get_record:wrong version number:../deps/openssl/openssl/ssl/record/ssl3_record.c:354:',
    'write EPROTO 429:error:100000f7:SSL routines:OPENSSL_internal:WRONG_VERSION_NUMBER:../../third_party/boringssl/src/ssl/tls_record.cc:127:',
  ])('says the port has no SSL/TLS, whichever TLS library speaks', (message) => {
    expect(answer(failed(message, { code: 'ESOCKET' }))).toEqual({ success: false, error: ACCOUNT_FORM_MESSAGES.notTls });
    expect(answer(failed(message, { code: 'ESOCKET' }), true).error).toBe(ACCOUNT_FORM_MESSAGES.notTls);
  });

  // Breaks: with the network off a right server name is called wrong.
  it('blames the connection, not the settings, while the computer is offline', () => {
    expect(answer(failed('getaddrinfo ENOTFOUND imap.right.test'), true)).toEqual({ success: false, error: FAILURE_MESSAGES.NETWORK_UNREACHABLE, code: 'NETWORK_UNREACHABLE' });
    expect(answer(failed('Failed to establish connection in required time'), true).error).toBe(FAILURE_MESSAGES.NETWORK_TIMEOUT);
  });

  // Breaks: a wrong password, a certificate or a refused port is told as a wrong
  // name; a sign-in that takes long is told as a wrong port.
  it('leaves every other failure its own sentence and code', () => {
    expect(answer(failed('Invalid login: ENOTFOUND', { code: 'EAUTH' })).code).toBe('AUTH_REFUSED');
    expect(answer(failed('connect ECONNREFUSED 127.0.0.1:1'))).toEqual({ success: false, error: FAILURE_MESSAGES.CONNECTION_REFUSED, code: 'CONNECTION_REFUSED' });
    expect(answer(new TimeoutError('IMAP connect timed out')).error).toBe(FAILURE_MESSAGES.NETWORK_TIMEOUT);
    expect(answer(failed('Failed to upgrade connection in required time')).error).toBe(FAILURE_MESSAGES.NETWORK_TIMEOUT);
    expect(answer(failed('getaddrinfo EAI_AGAIN imap.x.test')).error).toBe(FAILURE_MESSAGES.NETWORK_UNREACHABLE);
    expect(answer(new UserFacingError('Our own words about ENOTFOUND.')).error).toBe('Our own words about ENOTFOUND.');
    expect(answer('not an error').error).toBe(FORM_FALLBACK);
  });

  // Breaks: the answer loses what the window acts on (`settingsKept`), or shows
  // the server's name or reply (CASA 6.2.1).
  it('keeps the extra fields and never the error text', () => {
    const planted = accountFormFailureAnswer(failed(`getaddrinfo ENOTFOUND ${SENTINEL}`), FORM_FALLBACK, false, { settingsKept: true });
    expect(planted).toEqual({ success: false, error: ACCOUNT_FORM_MESSAGES.nameNotFound, code: 'NETWORK_UNREACHABLE', settingsKept: true });
    expect(JSON.stringify(planted)).not.toContain('sentinel');
  });
});

// Breaks: a sending server that accepts the connection and never greets (a
// firewall, SSL expected) reads as an unknown failure instead of a timeout.
describe('nodemailer timeouts', () => {
  it('are recognised by their code when the words do not say so', () => {
    expect(publicFailure(Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }), FALLBACK))
      .toEqual({ message: FAILURE_MESSAGES.NETWORK_TIMEOUT, code: 'NETWORK_TIMEOUT', source: 'classified' });
  });
});
