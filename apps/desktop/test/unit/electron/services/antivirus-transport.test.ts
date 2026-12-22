import { isUserFacingError } from '@sarvinbox/core';
import { describe, expect, it, vi } from 'vitest';

import { ScannerError, ScannerTransport, consentFingerprint, scanFailureReason, scannerOrigin, underlyingCause, validateCapabilities, validateEngine } from '../../../../electron/services/antivirus-transport';

const now = Date.now();
const capabilities = () => ({
  protocolVersion: 1,
  engine: { name: 'ClamAV', version: '1.5.4', signatureVersion: '123', signaturesUpdatedAt: new Date(now).toISOString(), scanPolicyVersion: 'policy-1' },
  operator: { name: 'Synthetic test scanner', region: 'Local machine', privacyPolicyUrl: 'https://scanner.test/privacy', privacyTermsVersion: 'privacy-1' },
  maxItemBytes: 25 * 1024 * 1024, maxTotalBytes: 50 * 1024 * 1024, maxItems: 10,
  contentLifetimeSeconds: 300, resultLifetimeSeconds: 900,
  contentStorage: { mode: 'ephemeral', noPersistentRetention: true }, authenticationRetentionSeconds: 86400,
});

describe('scanner endpoint and disclosure validation', () => {
  it('permits HTTP loopback only when the development host opts in', () => {
    expect(scannerOrigin('http://127.0.0.1:8080', true)).toBe('http://127.0.0.1:8080');
    expect(scannerOrigin('http://[::1]:8080/', true)).toBe('http://[::1]:8080');
    expect(() => scannerOrigin('http://127.0.0.1:8080')).toThrow(/HTTPS/);
    expect(() => scannerOrigin('http://scanner.test', true)).toThrow(/HTTPS/);
    expect(scannerOrigin('https://scanner.test/')).toBe('https://scanner.test');
  });

  it.each(['https://user:secret@scanner.test', 'https://scanner.test/v1', 'https://scanner.test/?key=x', 'https://scanner.test/#x'])('rejects embedded credentials and arbitrary address components: %s', endpoint => {
    expect(() => scannerOrigin(endpoint)).toThrow(/origin/);
  });

  it('requires explicit ephemeral storage, bounded limits, current definitions, and an HTTPS privacy policy', () => {
    expect(validateCapabilities(capabilities(), now).contentStorage.noPersistentRetention).toBe(true);
    expect(() => validateCapabilities({ ...capabilities(), contentStorage: { mode: 'disk', noPersistentRetention: false } }, now)).toThrow(/storage/);
    expect(() => validateCapabilities({ ...capabilities(), maxItemBytes: 25 * 1024 * 1024 + 1 }, now)).toThrow(/limits/);
    expect(() => validateCapabilities({ ...capabilities(), operator: { ...capabilities().operator, privacyPolicyUrl: 'http://scanner.test/privacy' } }, now)).toThrow(/HTTPS/);
    expect(() => validateEngine({ ...capabilities().engine, signaturesUpdatedAt: new Date(now - 49 * 3600_000).toISOString() }, undefined, now)).toThrow(/stale/);
    expect(() => validateEngine({ ...capabilities().engine, scanPolicyVersion: 'changed' }, 'policy-1', now)).toThrow(/policy/);
  });

  it('refreshing definitions preserves consent, while privacy, retention, and policy changes invalidate it', () => {
    const initial = validateCapabilities(capabilities(), now);
    expect(consentFingerprint({ ...initial, engine: { ...initial.engine, signatureVersion: '124' } })).toBe(consentFingerprint(initial));
    expect(consentFingerprint({ ...initial, authenticationRetentionSeconds: 172800 })).not.toBe(consentFingerprint(initial));
    expect(consentFingerprint({ ...initial, operator: { ...initial.operator, privacyTermsVersion: 'privacy-2' } })).not.toBe(consentFingerprint(initial));
    expect(consentFingerprint({ ...initial, engine: { ...initial.engine, scanPolicyVersion: 'policy-2' } })).not.toBe(consentFingerprint(initial));
  });
});

describe('scanner transport', () => {
  it('keeps the credential in the authorization header and rejects redirects', async () => {
    const request = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ okay: true })));
    const transport = new ScannerTransport('https://scanner.test', 'synthetic-test-key', request as typeof fetch);
    await expect(transport.request('/v1/scanner-capabilities')).resolves.toEqual({ okay: true });
    // Redirects are refused by the transport itself ('manual', never followed) so a refusal can be told
    // apart from a network failure; it was 'error', which Node reports as a bare "fetch failed".
    expect(request).toHaveBeenCalledWith('https://scanner.test/v1/scanner-capabilities', expect.objectContaining({
      redirect: 'manual', cache: 'no-store', headers: { Authorization: 'Bearer synthetic-test-key' },
    }));
    expect(request.mock.calls[0]?.[0]).not.toContain('synthetic-test-key');
    await expect(transport.request('https://elsewhere.test/upload')).rejects.toThrow(/unsafe/);
    await expect(transport.request('/v1/scan-tickets/../secret')).rejects.toThrow(/unsafe/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('never exposes server error bodies or underlying request details', async () => {
    const transport = new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async () => new Response('private body and token', { status: 401 })) as typeof fetch);
    await expect(transport.request('/v1/scanner-capabilities')).rejects.toThrow('Scanner credential is invalid or expired.');
    const failing = new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async () => { throw new Error('authorization synthetic-test-key'); }) as typeof fetch);
    await expect(failing.request('/v1/scanner-capabilities')).rejects.toThrow('The scanner connection failed or timed out.');
  });

  it('rejects oversized or truncated JSON and accepts a bodyless 204', async () => {
    const large = new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async () => new Response('x'.repeat(256 * 1024 + 1))) as typeof fetch);
    await expect(large.request('/v1/scanner-capabilities')).rejects.toThrow(/exceeded/);
    const invalid = new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async () => new Response('{')) as typeof fetch);
    await expect(invalid.request('/v1/scanner-capabilities')).rejects.toThrow(/usable/);
    const empty = new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async () => new Response(null, { status: 204 })) as typeof fetch);
    await expect(empty.request('/v1/scanner-capabilities', 'DELETE', undefined, undefined, [204])).resolves.toBeNull();
  });
});

// Breaks: the download path can only string-match messages to tell a refused sign-in from a dead
// connection, so it falls back to one generic "scanning failed" for every cause.
describe('scanner failure reasons', () => {
  const failing = (answer: () => Response | Promise<Response>) =>
    new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async () => answer()) as typeof fetch);
  const caught = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a failure'); }, (error: unknown) => error);

  it.each([
    [401, 'sign-in-rejected', 'Scanner credential is invalid or expired.'],
    // 403 is an accepted credential refused by operator policy (scan-api.openapi.json), not a bad sign-in.
    [403, 'forbidden-by-policy', 'Scanner permission denied.'],
    [404, 'scanner-error', 'Scan ticket expired or is unavailable.'],
    [408, 'unreachable', 'Scanner upload timed out.'],
    [410, 'scanner-error', 'Scan ticket expired.'],
    [413, 'too-large', 'Selected content exceeds the scanner limit.'],
    [429, 'scanner-unavailable', 'Scanner quota reached. Try again later.'],
    [500, 'scanner-error', 'The scanner could not complete this request.'],
    [502, 'scanner-unavailable', 'Scanner is busy or unavailable.'],
    [503, 'scanner-unavailable', 'Scanner is busy or unavailable.'],
    [504, 'scanner-unavailable', 'Scanner is busy or unavailable.'],
  ] as const)('answers %i as %s, keeping the message setup already shows', async (code, reason, message) => {
    const error = await caught(failing(() => new Response('private body', { status: code })).request('/v1/scanner-capabilities'));
    expect(error).toBeInstanceOf(ScannerError);
    expect(error).toMatchObject({ reason, status: code, message });
    expect(scanFailureReason(error)).toBe(reason);
  });

  it('keeps a connection failure’s cause for the log, never in the message', async () => {
    const cause = Object.assign(new TypeError('fetch failed for synthetic-test-key'), { code: 'ECONNREFUSED' });
    const error = await caught(failing(() => { throw cause; }).request('/v1/scanner-capabilities'));
    // Changed deliberately (CASA 6.2.1): a ScannerError is now a UserFacingError,
    // which carries no `cause` object (its message could name the host); the
    // cause is kept as the one log token the scan log used it for.
    expect(error).toMatchObject({ reason: 'unreachable', message: 'The scanner connection failed or timed out.', underlying: 'ECONNREFUSED' });
    expect((error as { cause?: unknown }).cause).toBeUndefined();
    expect(isUserFacingError(error)).toBe(true);
    expect(JSON.stringify(error)).not.toContain('synthetic-test-key');
    expect((error as ScannerError).status).toBeUndefined();
  });

  // The log token of a nested cause (fetch failed → ECONNREFUSED), of a
  // ScannerError wrapping another, and of a cause with no code (its class).
  it('reduces a cause to one log token, never its message', () => {
    const nested = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect sentinel'), { code: 'ECONNREFUSED' }) });
    expect(underlyingCause(nested)).toBe('ECONNREFUSED');
    expect(underlyingCause(new ScannerError('x', 'unreachable', { cause: nested }))).toBe('ECONNREFUSED');
    expect(underlyingCause(new RangeError('sentinel'))).toBe('RangeError');
    expect(new ScannerError('x', 'scanner-error').underlying).toBeUndefined();
  });

  // Breaks: a certificate that fails verification, or a scanner that redirects the credential-bearing
  // request elsewhere, reads as a transient network blip to retry instead of an untrusted scanner.
  it.each(['DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'])('refuses a certificate failing verification (%s) as untrusted', async code => {
    const cause = Object.assign(new Error('certificate text'), { code });
    const error = await caught(failing(() => { throw Object.assign(new TypeError('fetch failed'), { cause }); }).request('/v1/scanner-capabilities'));
    expect(error).toMatchObject({ reason: 'untrusted-connection', message: 'The scanner certificate could not be verified.' });
    expect(scanFailureReason(error)).toBe('untrusted-connection');
  });

  it.each([
    ['a 3xx answer', () => new Response(null, { status: 307, headers: { Location: 'https://elsewhere.test/collect' } })],
    ['an opaque redirect', () => Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' })],
  ])('refuses %s without following it', async (_name, answer) => {
    const request = vi.fn(async () => answer());
    const transport = new ScannerTransport('https://scanner.test', 'synthetic-test-key', request as typeof fetch);
    expect(await caught(transport.request('/v1/scanner-capabilities'))).toMatchObject({ reason: 'untrusted-connection' });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]).toEqual(['https://scanner.test/v1/scanner-capabilities', expect.objectContaining({ redirect: 'manual' })]);
  });

  it('calls a cancelled request cancelled, not a failure', async () => {
    const abort = new AbortController(); abort.abort();
    const error = await caught(failing(() => { throw new DOMException('aborted', 'AbortError'); }).request('/v1/scanner-capabilities', 'GET', undefined, abort.signal));
    expect(error).not.toBeInstanceOf(ScannerError);
    expect((error as Error).message).toBe('Scan cancelled.');
  });

  it('calls a request cancelled while its answer was arriving cancelled', async () => {
    const abort = new AbortController();
    const transport = new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async (_url: string, init?: RequestInit) =>
      new Response(new ReadableStream({ start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        queueMicrotask(() => abort.abort());
      } }))) as typeof fetch);
    const error = await caught(transport.request('/v1/scanner-capabilities', 'GET', undefined, abort.signal));
    expect(error).not.toBeInstanceOf(ScannerError);
    expect((error as Error).message).toBe('Scan cancelled.');
  });

  it('tells a response that stopped arriving before the deadline from one that was broken', async () => {
    const stalled = new ScannerTransport('https://scanner.test', 'synthetic-test-key', vi.fn(async (_url: string, init?: RequestInit) =>
      new Response(new ReadableStream({ start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
      } }))) as typeof fetch);
    expect(await caught(stalled.request('/v1/scanner-capabilities', 'GET', undefined, undefined, [200], 5))).toMatchObject({ reason: 'unreachable' });
    const oversized = failing(() => new Response('x'.repeat(256 * 1024 + 1)));
    expect(await caught(oversized.request('/v1/scanner-capabilities'))).toMatchObject({ reason: 'scanner-error' });
    expect(scanFailureReason(await caught(failing(() => new Response('{')).request('/v1/scanner-capabilities')))).toBe('scanner-error');
  });

  it('says stale definitions and a changed scan policy apart from other invalid metadata', () => {
    const thrown = (run: () => unknown): unknown => { try { run(); return null; } catch (error) { return error; } };
    expect(thrown(() => validateEngine({ ...capabilities().engine, signaturesUpdatedAt: new Date(now - 49 * 3600_000).toISOString() }, undefined, now)))
      .toMatchObject({ reason: 'outdated-definitions' });
    expect(thrown(() => validateEngine({ ...capabilities().engine, scanPolicyVersion: 'changed' }, 'policy-1', now))).toMatchObject({ reason: 'policy-changed' });
    expect(scanFailureReason(thrown(() => validateEngine({ ...capabilities().engine, version: '' }, undefined, now)))).toBe('scanner-error');
  });
});
