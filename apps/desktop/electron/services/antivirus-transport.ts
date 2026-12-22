import { createHash } from 'node:crypto';

import { failureCause, FAILURE_CODES, isBareOrigin, isCertificateUntrustedError, isLoopbackHost, UserFacingError } from '@sarvinbox/core';

import type { ScanFailureReason } from '../../src/utils/attachment-scan-failures';

export interface ScannerCapabilities {
  protocolVersion: 1;
  engine: { name: 'ClamAV'; version: string; signatureVersion: string; signaturesUpdatedAt: string; scanPolicyVersion: string };
  operator: { name: string; region: string; privacyPolicyUrl: string; privacyTermsVersion: string };
  maxItemBytes: number;
  maxTotalBytes: number;
  maxItems: number;
  contentLifetimeSeconds: number;
  resultLifetimeSeconds: number;
  contentStorage: { mode: 'ephemeral'; noPersistentRetention: true };
  authenticationRetentionSeconds?: number;
}

/**
 * The innermost cause of a failure (a fetch error inside a scanner error), as
 * one log token: its code, Chromium's `net::ERR_*` name, its HTTP status or its
 * class (`failureCause`), never its message.
 */
export function underlyingCause(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 4; depth++) {
    if (current instanceof ScannerError && current.underlying) return current.underlying;
    const next = current instanceof Error ? (current as { cause?: unknown }).cause : undefined;
    if (next === undefined || next === null) break;
    current = next;
  }
  return failureCause(current);
}

/**
 * A scanner failure that knows why it happened. The message is a fixed
 * sentence written here for the user, which the setup dialog and the
 * extension panel show (a `UserFacingError`, CASA 6.2.1); `reason` is what the
 * download path turns into its own message, and `status` the HTTP status the
 * scanner answered (read by `errorDiagnostic` for the log line). Anything else
 * thrown on the way to a verdict is classified as `scanner-error`.
 *
 * Like every UserFacingError it keeps no `cause`: what failed underneath (a
 * fetch error, whose message can name the host) is reduced to one log token,
 * `underlying`, when it is built.
 */
export class ScannerError extends UserFacingError {
  readonly status?: number;
  /** What failed underneath, as one log token (`underlyingCause`), for the log line only. */
  readonly underlying?: string;
  constructor(message: string, readonly reason: ScanFailureReason, options: { status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'ScannerError';
    if (options.status !== undefined) this.status = options.status;
    if (options.cause !== undefined) this.underlying = underlyingCause(options.cause);
  }
}

/** The reason a scan step failed: a `ScannerError`'s own, else the scanner's answer could not be used. */
export function scanFailureReason(error: unknown): ScanFailureReason {
  return error instanceof ScannerError ? error.reason : 'scanner-error';
}

/**
 * Statuses the scanner protocol names (docs/antivirus/scan-api.openapi.json),
 * with the message and reason each one carries. Only 401 says the credential
 * itself is bad; 403 is an accepted credential that operator policy refuses.
 */
const STATUS_FAILURES: Record<number, [string, ScanFailureReason]> = {
  401: ['Scanner credential is invalid or expired.', 'sign-in-rejected'],
  403: ['Scanner permission denied.', 'forbidden-by-policy'],
  404: ['Scan ticket expired or is unavailable.', 'scanner-error'],
  408: ['Scanner upload timed out.', 'unreachable'],
  410: ['Scan ticket expired.', 'scanner-error'],
  413: ['Selected content exceeds the scanner limit.', 'too-large'],
  429: ['Scanner quota reached. Try again later.', 'scanner-unavailable'],
  // A gateway in front of the scanner answering for it: the scanner is down or overloaded.
  502: ['Scanner is busy or unavailable.', 'scanner-unavailable'],
  503: ['Scanner is busy or unavailable.', 'scanner-unavailable'],
  504: ['Scanner is busy or unavailable.', 'scanner-unavailable'],
};

export function scannerOrigin(value: string, allowDevelopmentLoopback = false): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new UserFacingError('Enter a valid scanner HTTPS URL.'); }
  if (url.protocol !== 'https:' && !(allowDevelopmentLoopback && isLoopbackHost(url.hostname) && url.protocol === 'http:')) {
    throw new UserFacingError('Scanner connections require HTTPS. HTTP loopback is available only in the development app.');
  }
  // The scanner is reached by origin, which would drop credentials, a path, a
  // query or a fragment silently: refused instead (core `isBareOrigin`).
  if (!isBareOrigin(url)) {
    throw new UserFacingError('Use the scanner origin without credentials, a path, query, or fragment.');
  }
  return url.origin;
}

export function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserFacingError('The scanner returned an invalid response.');
  return value as Record<string, any>;
}

export function hasControlCharacters(value: string): boolean {
  return Array.from(value).some(character => { const code = character.charCodeAt(0); return code < 32 || code === 127; });
}

function text(value: unknown, max = 128): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || hasControlCharacters(value)) {
    throw new UserFacingError('The scanner returned invalid metadata.');
  }
  return value;
}

function positive(value: unknown, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw new UserFacingError('The scanner declared unsupported limits.');
  }
  return value as number;
}

export function timestamp(value: unknown): number {
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) {
    throw new UserFacingError('The scanner returned an invalid deadline.');
  }
  return Date.parse(value);
}

export function validateEngine(value: unknown, policy?: string, now = Date.now()): ScannerCapabilities['engine'] {
  const engine = object(value);
  if (engine.name !== 'ClamAV') throw new UserFacingError('This extension requires a ClamAV scanner.');
  const result = { name: 'ClamAV' as const, version: text(engine.version, 64), signatureVersion: text(engine.signatureVersion, 64),
    signaturesUpdatedAt: text(engine.signaturesUpdatedAt, 40), scanPolicyVersion: text(engine.scanPolicyVersion) };
  const updated = timestamp(result.signaturesUpdatedAt);
  if (updated > now + 300_000 || now - updated > 48 * 60 * 60 * 1000) {
    throw new ScannerError('Scanner definitions are stale or their update time is invalid.', 'outdated-definitions');
  }
  if (policy && result.scanPolicyVersion !== policy) throw new ScannerError('The scan policy changed. Review scanner setup again.', 'policy-changed');
  return result;
}

export function validateCapabilities(value: unknown, now = Date.now()): ScannerCapabilities {
  const input = object(value);
  if (input.protocolVersion !== 1) throw new UserFacingError('The scanner ticket protocol is not supported.');
  const operator = object(input.operator);
  const privacyPolicyUrl = text(operator.privacyPolicyUrl, 2048);
  const privacy = new URL(privacyPolicyUrl);
  if (privacy.protocol !== 'https:' || privacy.username || privacy.password) throw new UserFacingError('The scanner must disclose an HTTPS privacy policy.');
  const storage = object(input.contentStorage);
  if (storage.mode !== 'ephemeral' || storage.noPersistentRetention !== true) {
    throw new UserFacingError('The scanner does not declare memory based temporary content storage.');
  }
  return {
    protocolVersion: 1, engine: validateEngine(input.engine, undefined, now),
    operator: { name: text(operator.name, 160), region: text(operator.region, 128), privacyPolicyUrl,
      privacyTermsVersion: text(operator.privacyTermsVersion) },
    maxItemBytes: positive(input.maxItemBytes, 25 * 1024 * 1024), maxTotalBytes: positive(input.maxTotalBytes, 50 * 1024 * 1024),
    maxItems: positive(input.maxItems, 10), contentLifetimeSeconds: positive(input.contentLifetimeSeconds, 300),
    resultLifetimeSeconds: positive(input.resultLifetimeSeconds, 900), contentStorage: { mode: 'ephemeral', noPersistentRetention: true },
    authenticationRetentionSeconds: input.authenticationRetentionSeconds === undefined ? undefined :
      positive(input.authenticationRetentionSeconds, 365 * 86400),
  };
}

export function consentFingerprint(cap: ScannerCapabilities): string {
  return createHash('sha256').update(JSON.stringify({ operator: cap.operator, policy: cap.engine.scanPolicyVersion,
    maxItemBytes: cap.maxItemBytes, maxTotalBytes: cap.maxTotalBytes, maxItems: cap.maxItems,
    contentLifetimeSeconds: cap.contentLifetimeSeconds, resultLifetimeSeconds: cap.resultLifetimeSeconds,
    contentStorage: cap.contentStorage, authenticationRetentionSeconds: cap.authenticationRetentionSeconds })).digest('hex');
}

export function opaqueId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) throw new UserFacingError('The scanner returned an invalid ticket identifier.');
  return value;
}

/**
 * No redirects, custom TLS bypass, arbitrary returned URLs, or unbounded responses.
 * A redirect is never followed (`redirect: 'manual'`): it is refused as an
 * untrusted answer, which `redirect: 'error'` could only report as an
 * undifferentiated network failure.
 */
export class ScannerTransport {
  constructor(readonly origin: string, private credential: string, private requestFetch: typeof fetch = fetch) {
    if (!credential || credential.length > 8192 || /\s/.test(credential) || hasControlCharacters(credential)) throw new UserFacingError('Enter a valid scanner API credential.');
  }

  async request(path: string, method = 'GET', body?: string | Uint8Array, signal?: AbortSignal,
    accepted: number[] = [200], timeoutMs = 15_000, idempotencyKey?: string): Promise<any> {
    if (!/^\/v1\/(scanner-capabilities|scan-tickets(?:\/[A-Za-z0-9_-]{32,128}(?:\/(?:submit|items\/[A-Za-z0-9_-]{32,128}))?)?)$/.test(path)) {
      throw new UserFacingError('The scanner returned an unsafe request path.');
    }
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, 90_000)));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.requestFetch(this.origin + path, { method, body: body as BodyInit | undefined,
        headers: { Authorization: 'Bearer ' + this.credential,
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
          ...(body === undefined ? {} : { 'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream' }) },
        redirect: 'manual', signal: combined, cache: 'no-store' });
    } catch (error) {
      if (signal?.aborted) throw new UserFacingError('Scan cancelled.', { code: FAILURE_CODES.CANCELLED });
      // A certificate that fails verification is settled and security-relevant,
      // not a blip: told apart by its code (Node's, in the cause chain).
      if (isCertificateUntrustedError(error)) {
        throw new ScannerError('The scanner certificate could not be verified.', 'untrusted-connection', { cause: error });
      }
      // The cause is reduced to the log's one-word diagnosis (ECONNREFUSED, a
      // timeout); its message never reaches the user.
      throw new ScannerError('The scanner connection failed or timed out.', 'unreachable', { cause: error });
    }
    // A browser-style fetch reports a manual redirect as `opaqueredirect`; Node's as the 3xx itself.
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {});
      throw new ScannerError('The scanner answered with a redirect, which is never followed.', 'untrusted-connection', { status: response.status });
    }
    if (!accepted.includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      const [message, reason] = STATUS_FAILURES[response.status] ?? ['The scanner could not complete this request.', 'scanner-error'];
      throw new ScannerError(message, reason, { status: response.status });
    }
    if (response.status === 204) return null;
    const reader = response.body?.getReader();
    if (!reader) throw new UserFacingError('The scanner returned no result.');
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.length;
        if (size > 256 * 1024) { await reader.cancel(); throw new UserFacingError('The scanner response exceeded the limit.'); }
        chunks.push(part.value);
      }
    } catch (error) {
      if (signal?.aborted) throw new UserFacingError('Scan cancelled.', { code: FAILURE_CODES.CANCELLED });
      // A body that stopped arriving before the deadline is the connection's
      // fault; one that was too large or broken is the scanner's.
      throw new ScannerError('The scanner response was incomplete or exceeded the limit.', timeout.aborted ? 'unreachable' : 'scanner-error', { cause: error });
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new UserFacingError('The scanner returned no usable result.'); }
  }

  async capabilities(signal?: AbortSignal): Promise<ScannerCapabilities> {
    return validateCapabilities(await this.request('/v1/scanner-capabilities', 'GET', undefined, signal));
  }
}
