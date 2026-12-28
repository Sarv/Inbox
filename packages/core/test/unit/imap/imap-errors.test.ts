import { describe, it, expect } from 'vitest';

import {
  describeNetworkError,
  extractOpFailureDetail,
  getSuggestedBackoffMs,
  isAuthError,
  isConnectionError,
  isConnectionRefusedError,
  isConnectTimeoutError,
  isNetworkTimeoutError,
  isQuotaError,
  isRateLimited,
  isUpstreamError,
  isSecurityRefusalError,
  isMailboxMissing,
  isServerRefusal,
  isStartTlsUnavailableError,
  isTransientFailure,
  STARTTLS_UNAVAILABLE,
} from '../../../src/imap/imap-errors';
import { TimeoutError } from '../../../src/utils/timeout';
import { CERTIFICATE_UNTRUSTED } from '../../../src/utils/tls';

// These classifiers decide whether a failure is RETRIED, RECONNECTED, BACKED OFF
// or dead-lettered — every past misclassification here turned into either a
// reconnect storm or a pile of "Failed actions" for perfectly valid ops. So each
// test pins both what MUST match and what must NOT.

/** An error shaped like a real ImapFlow/undici rejection. */
function err(message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), extra);
}

describe('isConnectionError', () => {
  // A dead socket must be reconnected, so every shape ImapFlow/Node use for one
  // has to be recognised — including the wrapper ImapFlow uses mid-command.
  it.each([
    'Connection ended unexpectedly',
    'Connection closed by server',
    'Not connected to IMAP server',
    'Connection not available', // ImapFlow NoConnection mid-command
    'socket hang up',
    'write EPIPE',
    'read ECONNRESET',
    'connect ECONNREFUSED 1.2.3.4:993',
    'connect ETIMEDOUT',
    'getaddrinfo ENOTFOUND imap.gmail.com',
    'getaddrinfo EAI_AGAIN imap.gmail.com',
    'connect EHOSTUNREACH',
    'connect ENETUNREACH',
    'ENETDOWN',
    'ENOTCONN',
    'fetch failed',
  ])('treats %s as a connection error', (message) => {
    expect(isConnectionError(err(message))).toBe(true);
  });

  // Our own withTimeout messages: a hung command means the CONNECTION is wedged,
  // so the op-queue must RE-QUEUE it instead of dead-lettering a valid move/read.
  it('treats our own op/connect timeouts as connection errors (re-queue, not dead-letter)', () => {
    expect(isConnectionError(err('IMAP STORE 3085 +FLAGS timed out after 60000ms'))).toBe(true);
    expect(isConnectionError(err('Health-check NOOP timeout'))).toBe(true);
  });

  // Regression: ImapFlow's connect-phase timeout ("... in required time") matched
  // NONE of the substrings below and no isTimeout flag, so it classified as
  // nothing — the pool's shared quota gate never engaged and the backfill drain
  // re-hammered the saturated Gmail cap. It IS a connection-establishment failure.
  it('treats ImapFlow connect-phase timeouts (post-toImapError, code rewritten) as connection errors', () => {
    // Shape after toImapError: code rewritten to CONNECTION_ERROR, message kept.
    expect(isConnectionError(err('Failed to establish connection in required time', { code: 'CONNECTION_ERROR' }))).toBe(true);
    // Raw ImapFlow shape (before wrapping), matched by code.
    expect(isConnectionError(err('Failed to upgrade connection in required time', { code: 'UPGRADE_TIMEOUT' }))).toBe(true);
    expect(isConnectionError(err('Failed to receive greeting from server in required time', { code: 'GREETING_TIMEOUT' }))).toBe(true);
  });

  // undici hides the real reason on .cause — without unwrapping it, every HTTP
  // network failure read as "unknown" and was retried with the wrong policy.
  it('unwraps error.cause (undici "fetch failed") to find the real network reason', () => {
    const cause = Object.assign(new Error('some inner failure'), { code: 'ECONNREFUSED' });
    // Neither the message nor the cause MESSAGE says ECONNREFUSED — only cause.code does.
    expect(isConnectionError(err('request to server failed', { cause }))).toBe(true);
    expect(isConnectionError(err('outer', { cause: 'read ECONNRESET' }))).toBe(true);
  });

  // A server NO/BAD is a COMMAND-level rejection: the socket is healthy. Poisoning
  // / reconnecting on these churns sockets in a tight retry loop.
  it.each([
    "Mailbox doesn't exist: Archive",
    'NO [TRYCREATE] no such mailbox',
    'Invalid credentials (Failure)',
    'Sync already in progress',
    'Too many simultaneous connections',
    'Command is not valid in this state',
  ])('does NOT treat %s as a connection error', (message) => {
    expect(isConnectionError(err(message))).toBe(false);
  });

  it('returns false for non-Error values', () => {
    expect(isConnectionError('Connection ended')).toBe(false);
    expect(isConnectionError(undefined)).toBe(false);
    expect(isConnectionError(null)).toBe(false);
  });
});

// THE fault (LT-115). A server that hangs up before its greeting (the wrong security
// for the port, or one that is restarting). Breaks: the window gets no code for it:
// app.log says "SMTP connect failed: Error" and the user reads a general sentence.
describe('a server that closed before its greeting', () => {
  it.each([
    [err('Unexpected close')],
    [err('x', { code: 'ClosedAfterConnectTLS' })],
    [err('x', { code: 'ClosedAfterConnectText' })],
    [err('outer', { cause: err('Unexpected close') })],
  ])('is one that could not be reached (%s)', (error) => {
    expect(isConnectionError(error)).toBe(true);
  });
  // A refusal is an answer: tried again as if the network were down, it would lock the mailbox.
  it('is no other code', () => {
    expect(isConnectionError(err('x', { code: 'AfterConnect' }))).toBe(false);
    expect(isConnectionError(err('x', { code: 7 }))).toBe(false);
  });
});

describe('isConnectTimeoutError', () => {
  // This is the classifier the pool's shared quota back-off checks: if it doesn't
  // recognise ImapFlow's connect-phase timeout, parkOnError returns NOT_PARKED,
  // the connect gate never closes, and the drain re-hammers the cap.
  it.each([
    ['CONNECT_TIMEOUT', 'Failed to establish connection in required time'],
    ['UPGRADE_TIMEOUT', 'Failed to upgrade connection in required time'],
    ['GREETING_TIMEOUT', 'Failed to receive greeting from server in required time'],
  ])('matches ImapFlow %s by code', (code, message) => {
    expect(isConnectTimeoutError(err(message, { code }))).toBe(true);
  });

  it('matches by the surviving "in required time" message when toImapError has rewritten the code', () => {
    // toImapError sets code=CONNECTION_ERROR and drops CONNECT_TIMEOUT; only the
    // message survives, so the message match is what actually fires in production.
    expect(isConnectTimeoutError(err('Failed to establish connection in required time', { code: 'CONNECTION_ERROR' }))).toBe(true);
  });

  it('does NOT match ordinary command/quota/blip failures', () => {
    // A quota rejection or a plain socket blip must NOT be treated as a connect
    // timeout — they have their own (escalating vs reconnect) handling.
    expect(isConnectTimeoutError(err('Too many simultaneous connections'))).toBe(false);
    expect(isConnectTimeoutError(err('read ECONNRESET'))).toBe(false);
    expect(isConnectTimeoutError(err('IMAP STORE timed out after 60000ms'))).toBe(false);
  });

  it('returns false for non-Error values', () => {
    expect(isConnectTimeoutError('in required time')).toBe(false);
    expect(isConnectTimeoutError(undefined)).toBe(false);
    expect(isConnectTimeoutError(null)).toBe(false);
  });
});

// The two kinds of connection failure a user is told apart (CASA 6.2.1: the
// IPC answer is a fixed sentence chosen by kind, never the error's text).
// Breaks: "check the server name and port" is said for a dead network, or
// "check your connection" for a server that refused the port.
describe('isConnectionRefusedError', () => {
  it.each([
    ['the code in the message', err('connect ECONNREFUSED 127.0.0.1:993')],
    ['the code on undici\'s cause', err('fetch failed', { cause: Object.assign(new Error('inner'), { code: 'ECONNREFUSED' }) })],
  ])('matches %s', (_label, error) => {
    expect(isConnectionRefusedError(error)).toBe(true);
    // Still one kind of connection error: the retry decisions are unchanged.
    expect(isConnectionError(error)).toBe(true);
  });

  it.each([
    err('getaddrinfo ENOTFOUND imap.example.test'),
    err('read ECONNRESET'),
    err('Invalid credentials (Failure)'),
  ])('does not match %s', (error) => {
    expect(isConnectionRefusedError(error)).toBe(false);
  });

  it('returns false for non-Error values', () => {
    expect(isConnectionRefusedError('ECONNREFUSED')).toBe(false);
    expect(isConnectionRefusedError(null)).toBe(false);
  });
});

describe('isNetworkTimeoutError', () => {
  it.each([
    ['our withTimeout, even without timeout words', new TimeoutError('Sync took too long')],
    ['ImapFlow\'s connect-phase timeout', err('Failed to establish connection in required time', { code: 'CONNECT_TIMEOUT' })],
    ['a socket ETIMEDOUT', err('connect ETIMEDOUT 10.0.0.1:993')],
    ['a command that timed out', err('IMAP STORE timed out after 60000ms')],
    ['undici\'s cause', err('fetch failed', { cause: Object.assign(new Error('inner'), { code: 'ETIMEDOUT' }) })],
    // Breaks (W29): a sending server that never says a word reads "could not be sent", with no reason.
    ['a sending server that never greeted', err('Greeting never received', { code: 'ETIMEDOUT' })],
  ])('matches %s', (_label, error) => {
    expect(isNetworkTimeoutError(error)).toBe(true);
  });

  it.each([
    err('connect ECONNREFUSED 127.0.0.1:993'),
    err('getaddrinfo ENOTFOUND imap.example.test'),
    err('Sync already in progress'),
  ])('does not match %s', (error) => {
    expect(isNetworkTimeoutError(error)).toBe(false);
  });

  it('returns false for non-Error values', () => {
    expect(isNetworkTimeoutError('timed out')).toBe(false);
    expect(isNetworkTimeoutError(undefined)).toBe(false);
  });
});

describe('isUpstreamError', () => {
  // The HTTP round-trip SUCCEEDED — a gateway just couldn't reach the backend.
  // Retry next cycle; do not treat as a dead socket.
  it('classifies 502/503/504 from the attached status', () => {
    expect(isUpstreamError(err('Bad Gateway', { status: 502 }))).toBe(true);
    expect(isUpstreamError(err('Service Unavailable', { status: 503 }))).toBe(true);
    expect(isUpstreamError(err('Gateway Timeout', { status: 504 }))).toBe(true);
  });

  it('falls back to the message/body when no status was attached', () => {
    expect(isUpstreamError(err('upstream said 503'))).toBe(true);
    expect(isUpstreamError(err('bad gateway'))).toBe(true);
    expect(isUpstreamError(err('boom', { responseText: 'Service Unavailable' }))).toBe(true);
  });

  it('does not fire on unrelated failures or non-Errors', () => {
    expect(isUpstreamError(err('Unauthorized', { status: 401 }))).toBe(false);
    expect(isUpstreamError(err('connect ECONNREFUSED'))).toBe(false);
    expect(isUpstreamError('503')).toBe(false);
  });
});

describe('isAuthError', () => {
  // Terminal: retrying re-hammers the server's brute-force lockout, which then
  // rejects even a CORRECT password. Must be recognised from every shape.
  it('classifies structured ImapFlow auth rejections', () => {
    expect(isAuthError(err('nope', { textCode: 'AUTHENTICATIONFAILED' }))).toBe(true);
    expect(isAuthError(err('nope', { source: 'authentication' }))).toBe(true);
  });

  it.each([
    'Invalid credentials (Failure)',
    'Authentication failed',
    'NO [AUTHENTICATIONFAILED] Invalid login',
    'LOGIN failed',
    'bad credentials',
    'Application-specific password required: use an App Password',
    // No agreeable SASL mechanism is just as terminal — retrying re-runs the
    // identical capability check, so the ladder must stop, not spin.
    'Unsupported authentication mechanism',
  ])('classifies %s as an auth error', (message) => {
    expect(isAuthError(err(message))).toBe(true);
  });

  // These are the misclassifications that mattered: a network blip or a quota
  // response must NOT latch "credentials rejected" and demand re-authentication.
  it.each([
    'Connection ended unexpectedly',
    'Too many simultaneous connections',
    'socket hang up',
    'Throttled, try again later',
  ])('does NOT classify %s as an auth error', (message) => {
    expect(isAuthError(err(message))).toBe(false);
  });

  it('returns false for non-Error values', () => {
    expect(isAuthError({ textCode: 'AUTHENTICATIONFAILED' })).toBe(false);
  });

  // ImapFlow's shape for a LOGIN / AUTHENTICATE the server answered NO/BAD:
  // the bland "Command failed", the reply's text, and its own markers. Before
  // toImapError kept the markers, only the words decided — and the window,
  // which now reads main's AUTH_REFUSED instead of its old text match, lost
  // the re-authentication prompt for wordings outside the list.
  const signInReply = (responseText: string, extra: Record<string, unknown> = {}) =>
    err(`Command failed: NO ${responseText} (cmd: A2 AUTHENTICATE XOAUTH2 "(* value hidden *)")`, {
      authenticationFailed: true, responseStatus: 'NO', responseText, ...extra,
    });

  // Breaks: a Microsoft 365 mailbox whose token is minted fine but refused
  // ("NO AUTHENTICATE failed." — IMAP off for the mailbox, a missing scope)
  // gets no ReauthBanner, its rejected saved config is kept, the connection
  // manager's latch never fires and the ladder redials it silently.
  it.each([
    ['Microsoft 365, refused bearer', 'AUTHENTICATE failed.'],
    ['a host wording no list knows', 'Sorry, that did not work'],
  ])('classifies a sign-in the server answered NO by ImapFlow\'s marker (%s)', (_label, text) => {
    expect(isAuthError(signInReply(text))).toBe(true);
    expect(isAuthError(signInReply(text, { responseStatus: 'BAD' }))).toBe(true);
  });

  // The verdict in the bracketed code, which is not in the reply's text.
  // Breaks: a server answering "[AUTHENTICATIONFAILED] Nope" is taken for
  // anything but a refused sign-in.
  it.each(['AUTHENTICATIONFAILED', 'authorizationfailed', 'EXPIRED'])('classifies response code %s as a refused sign-in', (code) => {
    expect(isAuthError(err('Command failed: NO nope', { serverResponseCode: code }))).toBe(true);
  });

  // Turned away for now, not refused. Breaks (the costlier way): a server
  // whose auth backend is briefly down (Dovecot "[UNAVAILABLE] Temporary
  // authentication failure"), a connection cap or throttling at LOGIN latches
  // a healthy account into "sign in again", and it stops syncing until the
  // user re-enters a password that was right all along.
  it.each([
    ['[UNAVAILABLE] Temporary authentication failure', 'UNAVAILABLE'],
    ['[UNAVAILABLE] Login failed: backend down', 'UNAVAILABLE'],
    ['[INUSE] Mailbox in use', 'INUSE'],
    ['[LIMIT] Too many connections', 'LIMIT'],
    ['[SERVERBUG] Internal error occurred', 'SERVERBUG'],
    ['[THROTTLED] Slow down', 'THROTTLED'],
    ['[PRIVACYREQUIRED] Use TLS', 'PRIVACYREQUIRED'],
  ])('does NOT classify a sign-in turned away for now (%s) as refused', (text, code) => {
    expect(isAuthError(signInReply(text, { serverResponseCode: code }))).toBe(false);
  });

  it.each([
    // Gmail's connection cap answers the AUTHENTICATE itself, under [ALERT].
    'Too many simultaneous connections. (Failure)',
    'Rate limit exceeded, try again later',
  ])('does NOT classify a flagged sign-in reply that reads as a cap or throttling (%s) as refused', (text) => {
    expect(isAuthError(signInReply(text, { serverResponseCode: 'ALERT' }))).toBe(false);
  });

  // ImapFlow sets the same marker on its own AuthenticationFailure when a
  // connect we force-closed (our connect timeout) reaches the sign-in step.
  // Breaks: a timeout latches the account into "sign in again".
  it('does NOT classify ImapFlow\'s own "Already logged out" (no server reply) as refused', () => {
    expect(isAuthError(err('Already logged out', { authenticationFailed: true }))).toBe(false);
    expect(isAuthError(err('No password configured', { authenticationFailed: true }))).toBe(false);
  });

  // The wordings the window's old text match caught (auth…fail, invalid
  // login, unauthorized), for an error that lost ImapFlow's marker (a pooled
  // or wrapped one). Breaks: those refusals stop flagging re-authentication.
  it.each([
    'NO AUTHENTICATE failed.',
    'Invalid login or password',
    'Unauthorized',
    'Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)',
    '535-5.7.8 Username and Password not accepted',
  ])('classifies %s as an auth error without the marker', (message) => {
    expect(isAuthError(err(message))).toBe(true);
  });

  // The looser words never outrank throttling or a cap. Breaks: a throttled
  // or capped reply that happens to say one of them latches a healthy account.
  it.each([
    'Unauthorized: rate limit exceeded, try again later',
    'invalid login attempt — too many simultaneous connections',
  ])('does NOT take a looser word in a throttled or capped reply (%s) for a refusal', (message) => {
    expect(isAuthError(err(message))).toBe(false);
  });

  // THE reconnect storm (2026-09-08). A connect that cannot MINT a bearer
  // because the OAuth session is revoked never reaches the server, so none of
  // the substrings above appear — and the ladder, seeing no auth error, dialled
  // forever, replaying a dead refresh token at the token endpoint hundreds of
  // times a minute. It is terminal in exactly the sense this latch exists for.
  it('classifies a revoked OAuth session as an auth error', () => {
    const revoked = Object.assign(
      new Error('Token refresh failed (400): {"detail":"Refresh token reuse detected. This session has been revoked for security; the user must sign in again."}'),
      { code: 'TOKEN_REFRESH_FAILED' },
    );
    expect(isAuthError(revoked)).toBe(true);
    expect(isAuthError(Object.assign(new Error('needs sign-in'), { code: 'REAUTH_REQUIRED' }))).toBe(true);
  });

  // The other half of the same rule, and the one that costs more if it breaks:
  // a refresh cut short by a closing lid or a network blip says NOTHING about
  // the credentials. Latching here would stop a sleeping laptop from ever
  // reconnecting until the user signed in again.
  it.each([
    'REFRESH_DEFERRED_SUSPENDED',
    'TOKEN_REFRESH_ABORTED',
    'TOKEN_REFRESH_TIMEOUT',
    'TOKEN_REFRESH_NETWORK_ERROR',
  ])('does NOT latch on a transient token failure (%s)', (code) => {
    expect(isAuthError(Object.assign(new Error('refresh did not complete'), { code }))).toBe(false);
  });

  // The OAuth branch consults a classifier that falls back to matching "(400)"
  // in the message. Non-OAuth errors must never reach it, or an IMAP command
  // failure carrying those digits would stop the ladder for good.
  it('does not read an unrelated error through the OAuth classifier', () => {
    expect(isAuthError(err('Command failed (400) BAD invalid arguments'))).toBe(false);
    expect(isAuthError(err('invalid_grant', { code: 'ETHROTTLE' }))).toBe(false);
  });

  // The IMAP client re-throws a failed bearer resolve under its OWN code
  // (OAUTH_REFRESH_FAILED), with the token layer's error on `cause`. The cause
  // is what carries the verdict. Breaks: after a password change the provider
  // revokes the grant, the envelope hides that, and the reconnect ladder keeps
  // POSTing the dead refresh token (found by code reading, 2026-11-03).
  const refreshFailed = (cause: unknown) => err(
    `OAuth token refresh failed: ${(cause as Error | undefined)?.message}`,
    { code: 'OAUTH_REFRESH_FAILED', cause },
  );

  it('classifies a revoked OAuth session wrapped by the IMAP client by its cause', () => {
    expect(isAuthError(refreshFailed(err('Token refresh failed (400): {"error":"invalid_grant"}', { code: 'TOKEN_REFRESH_FAILED' })))).toBe(true);
    expect(isAuthError(refreshFailed(err('needs sign-in', { code: 'REAUTH_REQUIRED' })))).toBe(true);
    expect(isAuthError(refreshFailed(err('refused for host', { code: 'TOKEN_DESTINATION_REFUSED' })))).toBe(true);
  });

  // The added words must never reach a token failure: the OAuth branch
  // decides those by code, first. Breaks: a refresh cut short by the network
  // whose message says "Unauthorized" or "invalid login" signs a healthy
  // account out.
  it.each([
    ['TOKEN_REFRESH_NETWORK_ERROR', 'Cannot reach OAuth server: proxy said 401 Unauthorized'],
    ['TOKEN_REFRESH_TIMEOUT', 'token request timed out after an invalid login page'],
  ])('does NOT latch a transient token failure whose words read as a refusal (%s)', (code, message) => {
    expect(isAuthError(err(message, { code }))).toBe(false);
    expect(isAuthError(refreshFailed(err(message, { code })))).toBe(false);
  });

  // Breaks: a wrapped blip latches the account into "sign in again".
  it.each([
    ['REFRESH_DEFERRED_SUSPENDED', 'refresh did not complete'],
    ['TOKEN_REFRESH_ABORTED', 'refresh did not complete'],
    ['TOKEN_REFRESH_TIMEOUT', 'refresh did not complete'],
    ['TOKEN_REFRESH_NETWORK_ERROR', 'Cannot reach OAuth server [ENOTFOUND]'],
    // Same code as a revoked grant, but the provider was only busy.
    ['TOKEN_REFRESH_FAILED', 'Token refresh failed (503): Service Unavailable'],
  ])('does NOT latch on a wrapped transient token failure (%s: %s)', (code, message) => {
    expect(isAuthError(refreshFailed(err(message, { code })))).toBe(false);
  });

  // Only a cause FROM the token layer is read through the OAuth classifier.
  // Breaks: a wrapped non-OAuth failure carrying "(400)" stops the ladder.
  it("does not read a wrapper's non-OAuth cause through the OAuth classifier", () => {
    expect(isAuthError(refreshFailed(err('Command failed (400) BAD invalid arguments')))).toBe(false);
    expect(isAuthError(refreshFailed(undefined))).toBe(false);
  });
});

describe('isQuotaError', () => {
  // The worst possible reaction is an immediate retry (another connect against a
  // saturated cap), so this must win over the generic connection classifier.
  it.each([
    'Too many simultaneous connections',
    'Maximum number of connections from user+IP exceeded',
    'connection limit exceeded',
    'NO [OVERQUOTA] mailbox is full',
  ])('classifies %s as a quota error', (message) => {
    expect(isQuotaError(err(message))).toBe(true);
  });

  it('is DISJOINT from isConnectionError for the Gmail cap message (order-of-checks safety)', () => {
    const capped = err('Too many simultaneous connections');
    expect(isQuotaError(capped)).toBe(true);
    // If this ever became true, a quota response would be "reconnected" instead
    // of backed off — the exact loop that kept Gmail accounts locked out.
    expect(isConnectionError(capped)).toBe(false);
  });

  it('does not fire on a dropped socket or a non-Error', () => {
    expect(isQuotaError(err('Connection not available'))).toBe(false);
    expect(isQuotaError('too many simultaneous connections')).toBe(false);
  });
});

describe('isRateLimited / getSuggestedBackoffMs', () => {
  // ImapFlow rejects with ETHROTTLE + throttleReset; we honor the server's delay
  // instead of retrying blindly.
  it('classifies the ETHROTTLE code and throttle wording', () => {
    expect(isRateLimited(err('slow down', { code: 'ETHROTTLE' }))).toBe(true);
    expect(isRateLimited(err('Request throttled'))).toBe(true);
    expect(isRateLimited(err('please backoff'))).toBe(true);
    expect(isRateLimited(err('rate limit exceeded'))).toBe(true);
    expect(isRateLimited(err('Try again later'))).toBe(true);
  });

  it('does not fire on auth or plain socket failures', () => {
    expect(isRateLimited(err('Invalid credentials'))).toBe(false);
    expect(isRateLimited(err('socket hang up'))).toBe(false);
    expect(isRateLimited('throttled')).toBe(false);
  });

  it('reads the server-suggested backoff only when it is a positive number', () => {
    expect(getSuggestedBackoffMs(err('t', { throttleReset: 4500 }))).toBe(4500);
    expect(getSuggestedBackoffMs(err('t', { throttleReset: 0 }))).toBeNull();
    expect(getSuggestedBackoffMs(err('t', { throttleReset: -1 }))).toBeNull();
    expect(getSuggestedBackoffMs(err('t', { throttleReset: '5000' }))).toBeNull();
    expect(getSuggestedBackoffMs(err('t'))).toBeNull();
    expect(getSuggestedBackoffMs('t')).toBeNull();
  });
});

describe('extractOpFailureDetail', () => {
  // Powers the Outbox "Failed actions" list: message + the command WE sent + the
  // SERVER's reply. A connection failure has no command/reply — those must stay
  // undefined so the UI falls back to describing the op.
  it('splits a server NO/BAD into message, attempted command and server response', () => {
    const detail = extractOpFailureDetail(err('Command failed', {
      executedCommand: 'UID STORE 3085 +FLAGS (\\Seen)',
      responseStatus: 'NO',
      responseText: "[TRYCREATE] Mailbox doesn't exist",
    }));

    expect(detail).toEqual({
      message: 'Command failed',
      attemptedCommand: 'UID STORE 3085 +FLAGS (\\Seen)',
      serverResponse: "NO [TRYCREATE] Mailbox doesn't exist",
    });
  });

  it('leaves command/response undefined for a pure connection failure', () => {
    expect(extractOpFailureDetail(err('Connection not available'))).toEqual({
      message: 'Connection not available',
      attemptedCommand: undefined,
      serverResponse: undefined,
    });
  });

  it('falls back to serverResponse and stringifies non-Errors', () => {
    expect(extractOpFailureDetail(err('x', { serverResponse: 'BAD syntax' })).serverResponse).toBe('BAD syntax');
    expect(extractOpFailureDetail('kaput').message).toBe('kaput');
    expect(extractOpFailureDetail(undefined).message).toBe('undefined');
  });
});

describe('describeNetworkError', () => {
  // A bare "fetch failed" is undiagnosable; the reason lives on .cause.
  it('appends the underlying code + cause message', () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' });
    expect(describeNetworkError(err('fetch failed', { cause })))
      .toBe('fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:443)');
  });

  it('uses the error\'s own code when there is no cause', () => {
    expect(describeNetworkError(err('boom', { code: 'ETIMEDOUT' }))).toBe('boom (ETIMEDOUT)');
  });

  it('does not duplicate the message when the detail IS the message', () => {
    expect(describeNetworkError(err('ENOTFOUND', { code: 'ENOTFOUND' }))).toBe('ENOTFOUND');
    expect(describeNetworkError(err('plain failure'))).toBe('plain failure');
  });

  it('stringifies non-Error values', () => {
    expect(describeNetworkError('nope')).toBe('nope');
  });
});

describe('isStartTlsUnavailableError (CASA M-5)', () => {
  // Breaks: a STARTTLS refusal is retried forever, or (worse) handled as a
  // rejected password, which forgets the saved account.
  it('matches the client\'s refusal code and ImapFlow\'s own shape', () => {
    expect(isStartTlsUnavailableError(Object.assign(new Error('x'), { code: STARTTLS_UNAVAILABLE }))).toBe(true);
    expect(isStartTlsUnavailableError(Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true }))).toBe(true);
  });

  // None of these is "the server would not encrypt": switching to None would
  // not fix a certificate, an injection attempt or a slow upgrade.
  it('does not match other TLS failures, auth, plain errors or non-errors', () => {
    expect(isStartTlsUnavailableError(Object.assign(new Error('possible plaintext-injection attack'), { tlsFailed: true, code: 'STARTTLS_INJECTION' }))).toBe(false);
    expect(isStartTlsUnavailableError(Object.assign(new Error('self-signed certificate'), { tlsFailed: true }))).toBe(false);
    expect(isStartTlsUnavailableError(Object.assign(new Error('Failed to upgrade connection in required time'), { code: 'UPGRADE_TIMEOUT' }))).toBe(false);
    expect(isStartTlsUnavailableError(new Error('Server does not support STARTTLS'))).toBe(false);
    expect(isStartTlsUnavailableError('Server does not support STARTTLS')).toBe(false);
  });

  it('is not an auth, connection or quota error', () => {
    const refusal = Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true });
    expect(isAuthError(refusal)).toBe(false);
    expect(isConnectionError(refusal)).toBe(false);
    expect(isQuotaError(refusal)).toBe(false);
  });
});

describe('isSecurityRefusalError (CASA M-5 + 4.1.2)', () => {
  // Breaks: an untrusted certificate is re-dialled by the reconnect ladder and
  // the pool (one refused handshake per queued item) instead of being latched
  // until the user approves a certificate, exactly as a STARTTLS refusal is.
  it('matches a STARTTLS refusal and an untrusted certificate, raw or re-worded', () => {
    expect(isSecurityRefusalError(Object.assign(new Error('x'), { code: STARTTLS_UNAVAILABLE }))).toBe(true);
    expect(isSecurityRefusalError(Object.assign(new Error('x'), { code: CERTIFICATE_UNTRUSTED }))).toBe(true);
    expect(isSecurityRefusalError(Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))).toBe(true);
  });

  // Breaks: a network blip or a rejected password latches the account as refused.
  it('does not match a blip, an auth failure or a non-error', () => {
    expect(isSecurityRefusalError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(false);
    expect(isSecurityRefusalError(new Error('Invalid credentials'))).toBe(false);
    expect(isSecurityRefusalError(undefined)).toBe(false);
  });
});

describe('isMailboxMissing', () => {
  // Breaks: a folder that may not be opened, or a dropped line, is taken for a deleted folder, and its mail leaves the app.
  it('is yes only when the server says it has no such folder', () => {
    expect(isMailboxMissing(err('Command failed', { responseStatus: 'NO', mailboxMissing: true }))).toBe(true);
    expect(isMailboxMissing(err('Command failed', { responseStatus: 'NO', serverResponseCode: 'NONEXISTENT' }))).toBe(true);
    expect(isMailboxMissing(err('Command failed', { responseStatus: 'NO', serverResponseCode: 'NOPERM' }))).toBe(false);
    expect(isMailboxMissing(err('Command failed', { responseStatus: 'NO' }))).toBe(false);
    expect(isMailboxMissing(err('Connection not available', { mailboxMissing: true }))).toBe(false);
    expect(isMailboxMissing('no such folder')).toBe(false);
  });
});

describe('isServerRefusal', () => {
  // Breaks: a server that is busy, throttling or asking for a new sign-in is
  // taken to have answered about the folder, and its mail is passed over.
  it('is the server saying no for good, and nothing else', () => {
    expect(isServerRefusal(err('Command failed', { responseStatus: 'NO', responseText: 'Mailbox does not exist' }))).toBe(true);
    expect(isServerRefusal(err('Command failed', { responseStatus: 'BAD' }))).toBe(true);
    expect(isServerRefusal(err('Command failed'))).toBe(false);
    expect(isServerRefusal('NO')).toBe(false);
    for (const passes of [
      { serverResponseCode: 'inuse' }, { serverResponseCode: 'LIMIT' }, { responseText: 'Request is throttled' },
      { responseText: 'Too many simultaneous connections' }, { serverResponseCode: 'AUTHENTICATIONFAILED' }, { responseText: 'Socket closed' },
    ]) expect(isServerRefusal(err('Command failed', { responseStatus: 'NO', ...passes })), JSON.stringify(passes)).toBe(false);
  });
});

describe('isTransientFailure', () => {
  // Breaks: an action is given up on because the server was busy for a minute, or one it refuses for good is sent for ever.
  it('is "not now", whichever way the server or the network says it', () => {
    for (const message of ['Connection not available', 'IMAP SEARCH timed out after 60000ms', 'Request is throttled', 'Too many simultaneous connections']) {
      expect(isTransientFailure(err(message)), message).toBe(true);
    }
    for (const error of [err('The server refused IMAP MOVE', { code: 'MOVE_FAILED' }), err('database is locked'), 'NO', undefined]) {
      expect(isTransientFailure(error)).toBe(false);
    }
  });
});
