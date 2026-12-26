import { AI_KEY_ORIGIN_MISMATCH_MESSAGE, AI_KEY_REENTRY_MESSAGE, AI_KEY_UNAVAILABLE_MESSAGE } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Requests that need a SAVED AI key are made by main: the renderer (which also
 * renders untrusted email HTML) names the provider and the URL, and main
 * attaches the key — only for the origin it was saved for. What breaks if this
 * file fails: a saved key is sent to a renderer-chosen server, a renderer-set
 * Authorization header overrides main's, the key rides a redirect elsewhere,
 * or AI requests that use a saved key stop working at all.
 */

const h = vi.hoisted(() => ({
  resolveAiKey: vi.fn(),
  fetch: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: () => ({ info: vi.fn(), warn: h.warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/ai-secret-store', () => ({ resolveAiKey: h.resolveAiKey }));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: h.fetch }));

import { abortAiProviderFetch, AI_PROXY_NETWORK_MESSAGE, providerErrorBody, proxyAiProviderFetch } from '../../../../electron/services/ai-provider-proxy';

const URL_OK = 'https://api.openai.com/v1/chat/completions';
const request = (over: Record<string, unknown> = {}) => ({
  requestId: 'r1', providerId: 'p1', type: 'openai', url: URL_OK, method: 'POST' as const,
  headers: { 'Content-Type': 'application/json' }, body: '{"x":1}', ...over,
});

beforeEach(() => {
  h.resolveAiKey.mockReset().mockResolvedValue({ status: 'found', key: 'sk-1' });
  h.fetch.mockReset().mockResolvedValue(new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
});

describe('proxyAiProviderFetch', () => {
  // Breaks: AI features that use a saved key stop working.
  it('attaches the saved key for its own origin and returns the response', async () => {
    const res = await proxyAiProviderFetch(request());
    // Changed deliberately (CASA revalidation): the provider type goes with the
    // lookup, since a key saved before binding binds only to its type's own address.
    expect(h.resolveAiKey).toHaveBeenCalledWith('p1', URL_OK, 'openai');
    // Changed deliberately (CASA I-2): the result now also carries the
    // forwarded response headers (none here).
    expect(res).toEqual({ ok: true, status: 200, statusText: '', contentType: 'application/json', headers: {}, body: '{"ok":true}' });
    const [url, init] = h.fetch.mock.calls[0];
    expect(url).toBe(URL_OK);
    expect(init).toMatchObject({ method: 'POST', body: '{"x":1}', redirect: 'error' });
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer sk-1' });
  });

  // Breaks: the Gemini key goes in the wrong header (or the URL).
  it('uses x-goog-api-key for Gemini', async () => {
    await proxyAiProviderFetch(request({ type: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent' }));
    expect(h.fetch.mock.calls[0][1].headers).toEqual({ 'Content-Type': 'application/json', 'x-goog-api-key': 'sk-1' });
  });

  // Breaks: a renderer-supplied credential header survives or replaces main's.
  it('drops credential headers the renderer tries to set', async () => {
    await proxyAiProviderFetch(request({ headers: { Authorization: 'Bearer fake', 'X-Goog-Api-Key': 'g', Cookie: 'c', Accept: 'application/json' } }));
    expect(h.fetch.mock.calls[0][1].headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer sk-1' });
  });

  // THE leak: the key is saved for another endpoint.
  it('refuses a mismatched origin with a re-enter message, without any request', async () => {
    h.resolveAiKey.mockResolvedValue({ status: 'origin-mismatch', boundOrigin: 'https://api.openai.com' });
    const res = await proxyAiProviderFetch(request({ url: 'https://evil.example/v1/chat/completions' }));
    // Changed deliberately (CASA 6.2.1): the sentence used to name both
    // addresses; it is fixed words now, and the addresses stay in main.
    expect(res).toEqual({ ok: false, reason: 'origin-mismatch', error: AI_KEY_ORIGIN_MISMATCH_MESSAGE });
    expect(JSON.stringify(res)).not.toContain('evil.example');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  // Fail closed: an unreadable vault is not "no key". Breaks: a locked
  // keychain sends the request (and the mail in it) without the key, or the
  // keychain's error text reaches the window.
  it('refuses, without any request, when the saved keys cannot be read', async () => {
    h.resolveAiKey.mockRejectedValue(new Error('AI secrets are encrypted but safeStorage is unavailable /Users/sentinel'));
    const res = await proxyAiProviderFetch(request());
    expect(res).toEqual({ ok: false, reason: 'key-unavailable', error: AI_KEY_UNAVAILABLE_MESSAGE });
    expect(JSON.stringify(res)).not.toContain('sentinel');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  // CASA revalidation. Breaks: a key saved before keys were bound to an
  // address is sent to whatever address the request names, or the refusal
  // reads as "no key saved" and the user is never told to enter it again.
  it('refuses a pre-binding key away from its provider with a re-enter message, without any request', async () => {
    h.resolveAiKey.mockResolvedValue({ status: 'reentry-required' });
    const res = await proxyAiProviderFetch(request({ type: 'custom', url: 'https://attacker.example/v1/chat/completions' }));
    expect(h.resolveAiKey).toHaveBeenCalledWith('p1', 'https://attacker.example/v1/chat/completions', 'custom');
    expect(res).toEqual({ ok: false, reason: 'key-reentry-required', error: AI_KEY_REENTRY_MESSAGE });
    expect(res).toMatchObject({ error: expect.stringContaining('Enter it again in AI → Providers') });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('reports no saved key without any request', async () => {
    h.resolveAiKey.mockResolvedValue({ status: 'none' });
    expect(await proxyAiProviderFetch(request())).toMatchObject({ ok: false, reason: 'no-key' });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  // Breaks: a non-HTTP URL, an unsupported method or a missing id reaches the vault.
  it.each([
    [{ url: 'file:///etc/passwd' }],
    [{ url: 'not a url' }],
    [{ method: 'DELETE' }],
    [{ providerId: '' }],
    [{ requestId: '' }],
  ])('rejects an invalid request %j before touching the vault', async (over) => {
    expect(await proxyAiProviderFetch(request(over))).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(h.resolveAiKey).not.toHaveBeenCalled();
  });

  // Breaks: the renderer's 429 back-off falls back to blind exponential waits
  // because retry-after (and the provider's request id) never left main.
  it('forwards retry-after and x-request-id, and only those', async () => {
    h.fetch.mockResolvedValue(new Response('{}', {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '12', 'x-request-id': 'req-9', 'set-cookie': 'a=b', server: 'x' },
    }));
    const res = await proxyAiProviderFetch(request());
    // Changed deliberately (CASA 6.2.1): an error response's body used to be
    // the provider's own; it is the classified sentence now (see below).
    expect(res).toEqual({
      ok: true, status: 429, statusText: '', contentType: 'application/json',
      headers: { 'retry-after': '12', 'x-request-id': 'req-9' },
      body: JSON.stringify({ error_description: 'The AI provider is rate-limiting requests.' }),
    });
  });

  // CASA 6.2.1. Breaks: a provider's error text (which can quote the request,
  // the key's prefix, the account) reaches the window; or the window loses
  // the code its Sarv CAI guidance and the credit verdict are read from.
  it('passes on an error response as a known code and a fixed sentence, never the provider text', async () => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'Incorrect API key provided: sk-SENTINEL. You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' },
    }), { status: 429, statusText: 'Too Many SENTINEL', headers: { 'content-type': 'application/json; charset=utf-8' } }));
    const res = await proxyAiProviderFetch(request());
    expect(res).toMatchObject({ ok: true, status: 429, statusText: '', contentType: 'application/json' });
    expect(JSON.parse((res as { body: string }).body)).toEqual({
      error: 'insufficient_quota',
      error_description: 'AI provider is out of credits (or billing needs attention). Add credits / update billing, then re-test the provider.',
    });
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
  });

  it('keeps a successful body as the provider sent it', async () => {
    h.fetch.mockResolvedValue(new Response('{"choices":[{"message":{"content":"Hi SENTINEL"}}]}', { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' } }));
    expect(await proxyAiProviderFetch(request())).toMatchObject({ ok: true, status: 200, statusText: 'OK', body: '{"choices":[{"message":{"content":"Hi SENTINEL"}}]}' });
  });

  // Breaks: a saved-key request is sent with a Sarv sign-in, or a request that
  // names no provider for its saved key reaches the vault.
  it('needs a provider id for a saved-key request', async () => {
    expect(await proxyAiProviderFetch(request({ providerId: '' }))).toMatchObject({ reason: 'invalid-request' });
    expect(h.resolveAiKey).not.toHaveBeenCalled();
  });

  it('sends no body with GET', async () => {
    await proxyAiProviderFetch(request({ method: 'GET', url: 'https://api.openai.com/v1/models' }));
    expect(h.fetch.mock.calls[0][1]).toMatchObject({ method: 'GET', body: undefined });
  });

  // Transient: the renderer's retry logic must see a fetch-style failure.
  // Breaks: a fetch error quoting renderer text (an invalid header value with
  // a CR/LF in it) is written to app.log as separate, forged lines.
  // Changed deliberately (CASA 6.2.1): the line used to quote the error's
  // message (made one line); it carries the class and code only now.
  it('logs a failed request on one line, without what the error quotes', async () => {
    h.fetch.mockRejectedValueOnce(new TypeError('Headers.append: "v\r\n[2026-10-12T10:00:00.000Z] [INFO] [main] forged" is an invalid header value.'));
    const res = await proxyAiProviderFetch(request());
    const call = h.warn.mock.calls.at(-1) ?? [];
    expect(String(call[0])).toBe('[AiProxy] request to https://api.openai.com failed');
    expect(JSON.stringify(call)).not.toContain('forged');
    expect(JSON.stringify(res)).not.toContain('forged');
  });

  // Changed deliberately (CASA 6.2.1): this used to return the fetch error's message.
  it('reports a network failure as such, in fixed words', async () => {
    h.fetch.mockRejectedValue(new TypeError('getaddrinfo ENOTFOUND sentinel.internal'));
    const res = await proxyAiProviderFetch(request());
    // It names the AI provider: "the server" and "your internet connection" sent the user the wrong way.
    expect(res).toEqual({ ok: false, reason: 'network', error: 'Could not reach the AI provider (network issue). Check your connection and try again.' });
    expect(JSON.stringify(res)).not.toContain('sentinel');
    h.fetch.mockRejectedValue(new TypeError('Failed to parse URL'));
    expect(await proxyAiProviderFetch(request())).toEqual({ ok: false, reason: 'network', error: AI_PROXY_NETWORK_MESSAGE });
  });

  // Breaks: a huge hostile error body is scanned whole, or a known code past
  // the scanned window turns into prose.
  it('builds the error body from a bounded scan', () => {
    const body = providerErrorBody(500, `{"pad":"${'x'.repeat(200_000)}","error":"insufficient_balance"}`);
    // Not JSON once cut, so no code; the status still classifies.
    expect(JSON.parse(body)).toEqual({ error_description: 'The AI provider returned a server error.' });
    expect(JSON.parse(providerErrorBody(402, '{"error":"insufficient_balance","message":"Top up SENTINEL"}'))).toEqual({
      error: 'insufficient_balance',
      error_description: 'AI provider is out of credits (or billing needs attention). Add credits / update billing, then re-test the provider.',
    });
  });

  // Breaks: main words the refusal of a server that is not Sarv's as "Your Sarv account
  // lacks the required LLM access".
  it('names Sarv only when Sarv refused', async () => {
    h.fetch.mockImplementation(async () => new Response('{"error":"insufficient_scope"}', { status: 403 }));
    const sentence = async (type: string) => JSON.parse((await proxyAiProviderFetch(request({ type })) as { body: string }).body).error_description;
    expect(await sentence('openai')).toMatch(/^AI authentication failed/);
    expect(await sentence('sarv')).toMatch(/^Your Sarv account/);
  });

  // Breaks: a cancelled request keeps running (and spending) in main.
  it('aborts an in-flight request when the renderer gives up', async () => {
    h.fetch.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const pending = proxyAiProviderFetch(request({ requestId: 'r-abort' }));
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalled());
    abortAiProviderFetch('r-abort');
    expect(await pending).toEqual({ ok: false, reason: 'aborted', error: 'The AI request was cancelled.' });
    abortAiProviderFetch('r-abort'); // settled: a later abort is a no-op
  });
});
