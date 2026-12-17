import { createLogger } from '../utils/logger';

import { describeEndpointOrigin } from './token-destinations';
import type { OAuthProviderConfig, OAuthTokenResponse } from './types';
import { OAuthError } from './types';

const logger = createLogger('OAuth');

function encodeTokenBody(
  provider: OAuthProviderConfig,
  params: Record<string, string>,
): { headers: Record<string, string>; body: string } {
  if (provider.tokenBodyFormat === 'json') {
    return {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(params),
    };
  }
  return {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  };
}

/**
 * How long a single token-endpoint POST may run before it is ABORTED.
 *
 * This is a real `AbortSignal`, not a `Promise.race`, and the difference is the
 * entire point. `withTimeout` only rejects the CALLER — the HTTP request keeps
 * running with nobody listening. Against a provider that ROTATES refresh
 * tokens that is fatal: the server rotates and marks the presented token
 * consumed, no response ever reaches us so the new token is never persisted,
 * and the next refresh replays a spent token. A reuse detector cannot tell that
 * apart from a stolen token and revokes the whole session.
 *
 * Observed 2026-09-08: a refresh issued inside a 2-second macOS dark-wake was
 * orphaned when the machine slept; the next wake replayed the spent token and
 * Sarv revoked the session at 05:14 — every refresh for the following nine
 * hours returned 400 "Refresh token reuse detected".
 *
 * 8s is deliberately UNDER the IMAP connect path's outer bearer race (see
 * `RESOLVE_BEARER_TIMEOUT_MS`, derived from this constant) so this abort always
 * fires first and the request dies at a moment we chose.
 *
 * Aborting does NOT prove the server declined to commit the rotation — nothing
 * client-side can — so the resulting error says the token state is UNKNOWN
 * instead of pretending the refresh simply failed. The complete remedy is a
 * server-side grace window that briefly honours the previous token.
 */
export const TOKEN_REQUEST_TIMEOUT_MS = 8_000;

/**
 * The interactive code-for-token exchange gets a longer leash: a human is
 * waiting, it runs once, and there is no stored refresh token to lose if it is
 * cut short — a failed exchange just fails the sign-in.
 */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 20_000;

/** Error codes a token POST can fail with, per calling flow. */
interface TokenRequestCodes {
  network: string;
  timeout: string;
  aborted: string;
}

/** Caller-supplied cancellation for a token request. */
export interface TokenRequestControl {
  /**
   * Aborts the request from outside — e.g. the desktop app cancelling refreshes
   * as the machine suspends, so the socket closes at a known moment rather than
   * being frozen mid-flight by sleep. A string `reason` is surfaced in the error.
   */
  signal?: AbortSignal;
  /** Override the per-request abort deadline (defaults per flow). */
  timeoutMs?: number;
}

/**
 * Why a token POST ended, decided from the SIGNALS rather than the thrown
 * value. `fetch` rejects with the signal's `reason`, which may be a plain
 * string (not an Error) and differs across runtimes, so inspecting the signals
 * is the only stable classification.
 */
function abortCause(
  external: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): 'aborted' | 'timeout' | null {
  if (external?.aborted) return 'aborted';
  if (timeoutSignal.aborted) return 'timeout';
  return null;
}

/**
 * POST to the token endpoint and return the raw Response, surfacing any
 * network-level failure with enough context (URL, underlying cause code)
 * to diagnose "fetch failed" noise from Node's undici. Without this, an
 * ECONNREFUSED against a dev OAuth server bubbles up as a bare "fetch
 * failed" and the caller has no idea *which* host is unreachable.
 *
 * Every request is cancellable and self-limiting: it carries an AbortSignal
 * combining the caller's (if any) with its own deadline, so it can never
 * outlive the code that asked for it.
 */
async function postToTokenEndpoint(
  tokenEndpoint: string,
  init: { headers: Record<string, string>; body: string },
  codes: TokenRequestCodes,
  control: TokenRequestControl = {},
): Promise<Response> {
  const timeoutMs = control.timeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = control.signal
    ? AbortSignal.any([control.signal, timeoutSignal])
    : timeoutSignal;

  try {
    return await fetch(tokenEndpoint, {
      method: 'POST',
      headers: init.headers,
      body: init.body,
      signal,
      // Never followed: a 307/308 answer would make fetch POST the same body
      // (a refresh token, an authorization code and its verifier) again, to
      // wherever the Location names. Node reports it as a network failure,
      // classified below.
      redirect: 'error',
    });
  } catch (err) {
    // An abort is not a network fault, and above all not an auth fault: the
    // request may have been fully processed server-side. Say so, so no caller
    // treats it as "the refresh definitely did not happen".
    const cause = abortCause(control.signal, timeoutSignal);
    if (cause === 'aborted') {
      const why = typeof control.signal?.reason === 'string'
        ? control.signal.reason
        : 'cancelled by the caller';
      logger.warn('[OAuth] Token request cancelled', tokenEndpoint, `(${why})`);
      throw new OAuthError(
        `OAuth token request to ${tokenEndpoint} was cancelled (${why}) — the server may still have processed it, so the token state is unknown`,
        codes.aborted,
      );
    }
    if (cause === 'timeout') {
      logger.warn('[OAuth] Token request timed out', tokenEndpoint, `after ${timeoutMs}ms`);
      throw new OAuthError(
        `OAuth token request to ${tokenEndpoint} timed out after ${timeoutMs}ms — the server may still have processed it, so the token state is unknown`,
        codes.timeout,
      );
    }

    const e = err as Error & { cause?: { code?: string; message?: string } };
    // undici's word for a redirect refused by `redirect: 'error'`.
    if (e.cause?.message === 'unexpected redirect') {
      logger.error('[OAuth] Token endpoint answered with a redirect, not followed:', tokenEndpoint);
      throw new OAuthError(
        `OAuth server at ${tokenEndpoint} answered with a redirect, which is not followed (it would resend the request's credentials)`,
        codes.network,
      );
    }
    const causeCode = e.cause?.code ? ` [${e.cause.code}]` : '';
    const causeMsg = e.cause?.message ? `: ${e.cause.message}` : '';
    logger.error('[OAuth] Network error reaching', tokenEndpoint, e);
    throw new OAuthError(
      `Cannot reach OAuth server${causeCode} at ${tokenEndpoint}${causeMsg}`,
      codes.network,
    );
  }
}

/** A JSON object from `raw`, or null for anything else (not JSON, an array, `null`). */
function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// RFC 6749 §5.2 error codes are ASCII tokens (`invalid_grant`); anything else
// in `error` is not ours to write.
const OAUTH_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The OAuth `error` code a token endpoint's refusal names, or undefined. Only
 * that token: never `error_description` or anything else in the body, which is
 * prose the provider wrote (and, for Microsoft, a trace id and timestamp).
 */
export function oauthErrorCodeOf(raw: string): string | undefined {
  const error = parseJsonObject(raw)?.error;
  return typeof error === 'string' && OAUTH_ERROR_CODE.test(error) ? error : undefined;
}

// A token type is one word (`Bearer`, `DPoP`).
const TOKEN_TYPE = /^[A-Za-z0-9_.-]{1,32}$/;
// RFC 6749 §3.3 scope-token: printable ASCII without space, `"` or `\`.
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]{1,256}$/;
/** How many granted scope names one log line lists. */
const MAX_LOGGED_SCOPES = 32;

/** The granted scope names for a log line, quoted; only well-formed scope tokens. */
function scopesForLog(scope: unknown): string {
  if (typeof scope !== 'string') return '(not stated)';
  const names = scope.split(/\s+/).filter(Boolean);
  const shown = names.filter((name) => SCOPE_TOKEN.test(name)).slice(0, MAX_LOGGED_SCOPES);
  const left = names.length - shown.length;
  return `"${shown.join(' ')}"${left > 0 ? ` (+${left} not shown)` : ''}`;
}

/** `expires_in` for a log line: a whole number of seconds, or `(not stated)`. */
function lifetimeForLog(expiresIn: unknown): string {
  const seconds = typeof expiresIn === 'string' && /^\d{1,10}$/.test(expiresIn) ? Number(expiresIn) : expiresIn;
  return typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0 ? String(seconds) : '(not stated)';
}

/** One grant sent to the token endpoint, and how this module words and codes it. */
interface TokenGrant {
  provider: OAuthProviderConfig;
  grantType: 'authorization_code' | 'refresh_token';
  what: 'Token exchange' | 'Token refresh';
  codes: { failed: string; invalidResponse: string; emptyAccessToken: string };
}

/**
 * The ONE line every authorization-code exchange and every refresh writes when
 * the token endpoint answers (CASA 6.5.1: the request and the response of the
 * credential submission). The request: the provider, the endpoint's origin
 * (no path or query) and the grant type. The response: the HTTP status and,
 * on success, the token type, its lifetime and the granted scope names; on a
 * refusal, the OAuth error code. Never a code, verifier, client secret or
 * token, never the account's address, and nothing else of a body. Written at
 * info: a release keeps it, and it is one line per ~45 minutes per account.
 */
function logTokenAnswer(grant: TokenGrant, status: number, outcome: string): void {
  logger.info(
    `[OAuth] Token request provider=${grant.provider.id} endpoint=${describeEndpointOrigin(grant.provider.tokenEndpoint)} `
    + `grant_type=${grant.grantType} answered status=${status} ${outcome}`,
  );
}

// A media type is a token (`text/html`), not prose; anything else is not written.
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/;

/** A body for a log line: its content type (without parameters) and its length. */
function describeBody(res: Response, raw: string): string {
  const type = (res.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const kind = MEDIA_TYPE.test(type) ? type : 'unknown type';
  return raw.length === 0 ? `empty body, ${kind}` : `${raw.length} characters of ${kind}`;
}

/**
 * Read a token-endpoint response into a validated `OAuthTokenResponse`, writing
 * the one `logTokenAnswer` line for it whatever it says.
 *
 * A refusal (not 2xx) throws `codes.failed` with the HTTP status and the OAuth
 * error code only: in the message (`Token refresh failed (400): invalid_grant`,
 * which callers log and show), on `detail` (read by `isTerminalOAuthError`)
 * and on `httpStatus` / `oauthError`. The rest of the body —
 * `error_description`, a provider's trace — is dropped here, so no caller can
 * log it.
 *
 * Two failure modes of a 2xx are classified instead of leaking out raw:
 *
 *  1. NON-JSON 200 — a captive portal / corporate proxy / misrouted reverse
 *     proxy answers 200 with an HTML interstitial. `res.json()` then rejects
 *     with a bare `SyntaxError`, whose `code` is `undefined`, so callers that
 *     branch on `err.code` (see `isTerminalOAuthError` in the desktop
 *     oauth-service) can classify it neither as terminal nor as transient.
 *     The message and the log say what answered by its content type and size
 *     only: a body that is not JSON can still be a token response in another
 *     encoding (`access_token=…&refresh_token=…`), so not a character of it
 *     is written. The whole body stays on `detail`, which is read to classify
 *     the error and never logged.
 *
 *  2. EMPTY / WHITESPACE access_token on a 200 — some servers report a
 *     transient internal failure this way. Passing it through means the caller
 *     persists it and every later IMAP/SMTP connect sends
 *     `user=…\x01auth=Bearer \x01\x01`; the mail server answers
 *     AUTHENTICATIONFAILED, which is indistinguishable from a genuinely
 *     expired token and drives the app into a re-login loop. Rejecting it at
 *     the source gives it its own code so the caller can tell "the server gave
 *     us nothing usable" from "our token is dead".
 */
async function readTokenAnswer(res: Response, grant: TokenGrant): Promise<OAuthTokenResponse> {
  const { what, codes } = grant;
  const raw = await res.text().catch(() => '');

  if (!res.ok) {
    const oauthError = oauthErrorCodeOf(raw);
    logTokenAnswer(grant, res.status, `error=${oauthError ?? '(none)'}`);
    logger.error(`[OAuth] ${what} failed: status=${res.status} error=${oauthError ?? '(none)'}`);
    const error = new OAuthError(
      `${what} failed (${res.status}): ${oauthError ?? (raw ? 'no error code' : 'no body')}`,
      codes.failed,
      oauthError,
    );
    error.httpStatus = res.status;
    if (oauthError) error.oauthError = oauthError;
    throw error;
  }

  let parsed: OAuthTokenResponse;
  try {
    parsed = JSON.parse(raw) as OAuthTokenResponse;
  } catch {
    const shape = describeBody(res, raw);
    logTokenAnswer(grant, res.status, 'error=(not JSON)');
    logger.error(`[OAuth] ${what} returned a non-JSON body: ${shape}`);
    throw new OAuthError(
      `${what} returned a non-JSON body (${res.status}): ${shape}`,
      codes.invalidResponse,
      raw,
    );
  }

  if (typeof parsed?.access_token !== 'string' || parsed.access_token.trim() === '') {
    logTokenAnswer(grant, res.status, 'error=(no access_token)');
    logger.error(`[OAuth] ${what} succeeded but carried no usable access_token`);
    throw new OAuthError(
      `${what} succeeded (${res.status}) but returned an empty access_token`,
      codes.emptyAccessToken,
      raw,
    );
  }

  const tokenType = typeof parsed.token_type === 'string' && TOKEN_TYPE.test(parsed.token_type) ? parsed.token_type : '(not stated)';
  // token_type LAST: the release scrubber reads `Bearer <word>` as a bearer
  // credential and would blank the field after it.
  logTokenAnswer(grant, res.status, `expires_in=${lifetimeForLog(parsed.expires_in)} scope=${scopesForLog(parsed.scope)} token_type=${tokenType}`);
  return parsed;
}

/**
 * Exchange an authorization code (+ PKCE verifier) for access + refresh tokens.
 */
export async function exchangeCodeForTokens(opts: {
  provider: OAuthProviderConfig;
  code: string;
  codeVerifier: string;
  redirectUri: string;
} & TokenRequestControl): Promise<OAuthTokenResponse> {
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    client_id: opts.provider.clientId,
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
  };
  if (opts.provider.clientSecret) {
    params.client_secret = opts.provider.clientSecret;
  }

  const { headers, body } = encodeTokenBody(opts.provider, params);
  const res = await postToTokenEndpoint(
    opts.provider.tokenEndpoint,
    { headers, body },
    {
      network: 'TOKEN_EXCHANGE_NETWORK_ERROR',
      timeout: 'TOKEN_EXCHANGE_TIMEOUT',
      aborted: 'TOKEN_EXCHANGE_ABORTED',
    },
    { signal: opts.signal, timeoutMs: opts.timeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS },
  );

  // A refusal says why as its OAuth error code (`invalid_grant`,
  // `redirect_uri_mismatch`), which the message carries so the renderer shows
  // more than "400".
  return readTokenAnswer(res, {
    provider: opts.provider,
    grantType: 'authorization_code',
    what: 'Token exchange',
    codes: {
      failed: 'TOKEN_EXCHANGE_FAILED',
      invalidResponse: 'TOKEN_EXCHANGE_INVALID_RESPONSE',
      emptyAccessToken: 'TOKEN_EXCHANGE_EMPTY_ACCESS_TOKEN',
    },
  });
}

/**
 * Refresh an access token using a stored refresh token.
 * Note: Google may omit refresh_token in the response — keep the stored one.
 */
export async function refreshAccessToken(opts: {
  provider: OAuthProviderConfig;
  refreshToken: string;
} & TokenRequestControl): Promise<OAuthTokenResponse> {
  const params: Record<string, string> = {
    grant_type: 'refresh_token',
    client_id: opts.provider.clientId,
    refresh_token: opts.refreshToken,
  };
  if (opts.provider.clientSecret) {
    params.client_secret = opts.provider.clientSecret;
  }

  const { headers, body } = encodeTokenBody(opts.provider, params);
  const res = await postToTokenEndpoint(
    opts.provider.tokenEndpoint,
    { headers, body },
    {
      network: 'TOKEN_REFRESH_NETWORK_ERROR',
      timeout: 'TOKEN_REFRESH_TIMEOUT',
      aborted: 'TOKEN_REFRESH_ABORTED',
    },
    { signal: opts.signal, timeoutMs: opts.timeoutMs },
  );

  return readTokenAnswer(res, {
    provider: opts.provider,
    grantType: 'refresh_token',
    what: 'Token refresh',
    codes: {
      failed: 'TOKEN_REFRESH_FAILED',
      invalidResponse: 'TOKEN_REFRESH_INVALID_RESPONSE',
      emptyAccessToken: 'TOKEN_REFRESH_EMPTY_ACCESS_TOKEN',
    },
  });
}

/**
 * Outcome of a revocation attempt. Never thrown: sign-out must finish locally
 * whatever the provider says, so the caller only needs to know what to log.
 *  - revoked:     the provider confirmed (2xx)
 *  - already-invalid: the token was already revoked or expired, which is the
 *                 state we wanted — a 400 saying so, or a 2xx with `revoked: false`
 *  - unsupported: the provider has no revocation endpoint
 *  - failed:      network error, timeout, 5xx/429 or any other refusal, or a 2xx
 *                 that did not come from the provider — the grant may still be
 *                 live on the provider's side
 */
export type RevokeOutcome = 'revoked' | 'already-invalid' | 'unsupported' | 'failed';

/**
 * What a 2xx from a revocation endpoint means, from its body. Google answers
 * with an empty body or `{}`. Sarv answers `revoked: true`, or `revoked: false`
 * for a token it no longer knows ("Token not found or already revoked"): nothing
 * was revoked just now, so that must not read as `revoked`.
 *
 * Anything else confirms nothing, so the grant may still be live: a body that is
 * not a JSON object (a captive portal or a proxy answering 200 with its own
 * page), an `error`, or a `revoked` that is not a boolean.
 *
 * The body is never logged. A body that cannot be read at all rejects, which the
 * caller reports as `failed`.
 */
async function revokeOutcomeOf2xx(provider: OAuthProviderConfig, res: Response): Promise<RevokeOutcome> {
  const raw = await res.text();
  if (raw.trim() === '') return 'revoked';
  const body = parseJsonObject(raw);
  if (body?.revoked === false) return 'already-invalid';
  if (body && (body.revoked === true || (body.revoked === undefined && body.error === undefined))) return 'revoked';
  logger.warn(`[OAuth] ${provider.id} token revocation answered ${res.status} with a body that confirms nothing — not treated as revoked`);
  return 'failed';
}

/**
 * What a 400 from a revocation endpoint means. RFC 7009 keeps 400 for a request
 * the server refused, and Google uses `invalid_token` for one already revoked or
 * expired. Any other 400 says nothing about the grant.
 */
async function revokeOutcomeOf400(provider: OAuthProviderConfig, res: Response): Promise<RevokeOutcome> {
  const error = parseJsonObject(await res.text())?.error;
  if (error === 'invalid_token' || error === 'invalid_grant') return 'already-invalid';
  logger.warn(`[OAuth] ${provider.id} token revocation answered 400 without saying the token is invalid`);
  return 'failed';
}

/**
 * RFC 7009 token revocation. Pass the REFRESH token: revoking it ends the
 * whole grant (and, at Google, every access token issued from it).
 */
export async function revokeToken(opts: {
  provider: OAuthProviderConfig;
  token: string;
} & TokenRequestControl): Promise<RevokeOutcome> {
  if (!opts.provider.revokeEndpoint) return 'unsupported';
  const params: Record<string, string> = {
    token: opts.token,
    token_type_hint: 'refresh_token',
    client_id: opts.provider.clientId,
  };
  if (opts.provider.clientSecret) params.client_secret = opts.provider.clientSecret;
  const { headers, body } = encodeTokenBody(opts.provider, params);
  try {
    const res = await postToTokenEndpoint(
      opts.provider.revokeEndpoint,
      { headers, body },
      {
        network: 'TOKEN_REVOKE_NETWORK_ERROR',
        timeout: 'TOKEN_REVOKE_TIMEOUT',
        aborted: 'TOKEN_REVOKE_ABORTED',
      },
      { signal: opts.signal, timeoutMs: opts.timeoutMs },
    );
    if (res.ok) return await revokeOutcomeOf2xx(opts.provider, res);
    if (res.status === 400) return await revokeOutcomeOf400(opts.provider, res);
    logger.warn(`[OAuth] ${opts.provider.id} token revocation answered ${res.status}`);
    return 'failed';
  } catch (err) {
    logger.warn(`[OAuth] ${opts.provider.id} token revocation failed: ${(err as Error)?.message}`);
    return 'failed';
  }
}
