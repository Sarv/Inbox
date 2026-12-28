import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addProvider, aiProviderFetch, hydrateAiSecrets, loadAISettings, makeAICompletion, removeProvider } from '../../../../src/services/ai-service';

// The renderer also renders untrusted email HTML, so it never holds a SAVED AI
// key (CASA H-1) or a Sarv access token (CASA I-2 — that token is also the Sarv
// mailbox's XOAUTH2 credential). A request that needs either goes through main;
// only a key the user is typing right now is used directly. What breaks if this
// file fails: saved keys or the Sarv token are read back into the renderer;
// requests that need them stop working; a cancelled request isn't cancelled in
// main; or the 429 back-off loses the server's retry-after.

const proxyFetch = vi.fn();
const proxyAbort = vi.fn();
const fetchMock = vi.fn();

beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  (globalThis as any).window = {
    electronAPI: {
      aiSecrets: { set: vi.fn(async () => ({ success: true, encrypted: true })), delete: vi.fn(), list: vi.fn(async () => ({ success: true, data: [] })) },
      aiProxy: { fetch: proxyFetch, abort: proxyAbort },
      // Changed deliberately (CASA I-2): no `oauth.getAccessToken` — the
      // bridge no longer exists, so nothing here can hand the renderer a token.
      oauth: {},
    },
  };
  // Changed deliberately (CASA I-2): main's result now carries the forwarded
  // response headers (`headers`), so the default stand-in does too.
  proxyFetch.mockReset().mockResolvedValue({ ok: true, status: 200, statusText: 'OK', contentType: 'application/json', headers: {}, body: '{"a":1}' });
  proxyAbort.mockReset();
  fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as any).localStorage;
  delete (globalThis as any).window;
});

const saved = { id: 'p1', type: 'openai' as const, name: 'OpenAI', apiKey: '', hasStoredKey: true };

describe('aiProviderFetch — saved keys go through main', () => {
  it('asks main to make the request by provider id, and returns a normal Response', async () => {
    const res = await aiProviderFetch(saved, 'https://api.openai.com/v1/models', { method: 'GET', headers: { Accept: 'application/json' } });
    expect(proxyFetch).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'p1', type: 'openai', url: 'https://api.openai.com/v1/models', method: 'GET', headers: { Accept: 'application/json' },
    }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    await expect(res.json()).resolves.toEqual({ a: 1 });
  });

  // Breaks: callers' 4xx/5xx handling (auth classification, retries) stops working.
  it('passes HTTP error statuses through, including null-body ones', async () => {
    proxyFetch.mockResolvedValueOnce({ ok: true, status: 401, statusText: 'Unauthorized', contentType: null, body: 'no' });
    expect((await aiProviderFetch(saved, 'https://api.openai.com/v1/x', {})).status).toBe(401);
    proxyFetch.mockResolvedValueOnce({ ok: true, status: 204, statusText: '', contentType: null, body: '' });
    expect((await aiProviderFetch(saved, 'https://api.openai.com/v1/x', {})).status).toBe(204);
  });

  // Breaks: callers' retry-on-network-error and abort handling misfire.
  it('mirrors fetch failure shapes: network → TypeError, aborted → AbortError, refusals → Error', async () => {
    proxyFetch.mockResolvedValueOnce({ ok: false, reason: 'network', error: 'fetch failed' });
    await expect(aiProviderFetch(saved, 'https://api.openai.com/v1/x', {})).rejects.toBeInstanceOf(TypeError);
    proxyFetch.mockResolvedValueOnce({ ok: false, reason: 'aborted', error: 'cancelled' });
    await expect(aiProviderFetch(saved, 'https://api.openai.com/v1/x', {})).rejects.toMatchObject({ name: 'AbortError' });
    proxyFetch.mockResolvedValueOnce({ ok: false, reason: 'origin-mismatch', error: 'Your saved API key is for https://a. Re-enter your API key to use https://b.' });
    await expect(aiProviderFetch(saved, 'https://b/v1/x', {})).rejects.toThrow('Re-enter your API key');
  });

  // Breaks: a cancelled request (timeout, user navigated away) keeps running in main.
  it('forwards an abort to main, and refuses to start when already aborted', async () => {
    let settle!: (v: unknown) => void;
    proxyFetch.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    const controller = new AbortController();
    const pending = aiProviderFetch(saved, 'https://api.openai.com/v1/x', { signal: controller.signal });
    controller.abort();
    const requestId = proxyFetch.mock.calls[0][0].requestId;
    expect(proxyAbort).toHaveBeenCalledWith(requestId);
    settle({ ok: false, reason: 'aborted', error: 'cancelled' });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(aiProviderFetch(saved, 'https://api.openai.com/v1/x', { signal: controller.signal })).rejects.toBeTruthy();
    expect(proxyFetch).toHaveBeenCalledTimes(1);
  });
});

describe('aiProviderFetch — direct requests', () => {
  // A key being typed (onboarding / Settings test) isn't saved yet: the renderer has it.
  it('sends a typed key directly, Bearer or x-goog-api-key by type, never via main', async () => {
    await aiProviderFetch({ ...saved, apiKey: 'typed', hasStoredKey: false }, 'https://api.openai.com/v1/x', { headers: { A: '1' } });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error', headers: { A: '1', Authorization: 'Bearer typed' } });
    await aiProviderFetch({ ...saved, type: 'gemini', apiKey: 'g-typed', hasStoredKey: false }, 'https://generativelanguage.googleapis.com/v1beta/x', {});
    expect(fetchMock.mock.calls[1][1].headers).toEqual({ 'x-goog-api-key': 'g-typed' });
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  // Keyless Custom services are supported; any other keyless provider is a clear error.
  it('sends no auth for a keyless Custom service and refuses a keyless OpenAI one', async () => {
    // Over https: plain http to this computer goes through main (next test).
    await aiProviderFetch({ id: 'c', type: 'custom', name: 'Ours', apiKey: '' }, 'https://models.ours.example/v1/x', {});
    expect(fetchMock.mock.calls[0][1].headers).toEqual({});
    await expect(aiProviderFetch({ id: 'o', type: 'openai', name: 'OpenAI', apiKey: '' }, 'https://api.openai.com/v1/x', {})).rejects.toThrow(/missing/);
  });
});

describe('aiProviderFetch — a model server on this computer', () => {
  // Breaks: the released app cannot use Ollama or LM Studio at all: its page policy lets
  // the window reach no http address (test/unit/vite/app-csp.test.ts), and a dev build has
  // no policy, so nobody sees it there.
  it.each([
    ['a typed key', { apiKey: 'typed' }, 'http://127.0.0.1:1234/v1/models'],
    ['no key', { apiKey: '' }, 'http://localhost:11434/v1/chat/completions'],
    ['the IPv6 address', { apiKey: '' }, 'http://[::1]:11434/v1/models'],
  ])('is asked through main with %s, never by the window', async (_what, key, url) => {
    const res = await aiProviderFetch({ id: 'onboarding-test', type: 'custom', name: 'Local', ...key }, url, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(proxyFetch).toHaveBeenCalledWith(expect.objectContaining({ url, method: 'GET', local: key }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks: a saved key is typed out to main as "local" (it is main's), or a provider that
  // needs a key is sent without one.
  it('leaves saved keys to main and still refuses a missing key', async () => {
    await aiProviderFetch({ ...saved, type: 'custom' }, 'http://127.0.0.1:1234/v1/models', { method: 'GET' });
    expect(proxyFetch.mock.calls[0]![0]).not.toHaveProperty('local');
    await expect(aiProviderFetch({ id: 'o', type: 'openai', name: 'OpenAI', apiKey: '' }, 'http://127.0.0.1:1234/v1/models', {})).rejects.toThrow(/missing/);
    expect(proxyFetch).toHaveBeenCalledTimes(1);
  });
});

/**
 * CASA 6.2.1: a direct request (a keyless Custom server, a key just typed) used to
 * hand the server's own error body, the browser's error text or the JSON parser's
 * message to the caller, which shows it. Main already stops these for a saved key.
 */
describe('aiProviderFetch — direct requests keep the server\'s words out', () => {
  const custom = { id: 'c', type: 'custom' as const, name: 'Ours', apiKey: '' };
  const SENTINEL = 'SENTINEL: prompt "Dear Neha" at 10.1.2.3';
  const direct = () => aiProviderFetch(custom, 'https://models.ours.example/v1/x', {});

  // Breaks: an AI server's own reply (it can quote the mail that was sent) is
  // shown in the composer or the AI settings, or the status and the wait time the
  // retry rules read are lost.
  it.each([
    [500, JSON.stringify({ message: SENTINEL }), {}, 'server err'],
    [403, JSON.stringify({ error: { message: SENTINEL, code: SENTINEL } }), {}, 'API key'],
    [429, SENTINEL, { 'retry-after': '7' }, 'rate'],
    [402, JSON.stringify({ error: 'insufficient_balance', message: SENTINEL }), {}, 'credit'],
  ])('answers a %i with a fixed sentence, its status and headers', async (status, body, headers, words) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status, headers: headers as Record<string, string> }));
    const res = await direct();
    expect(res.status).toBe(status);
    expect(res.headers.get('retry-after')).toBe((headers as Record<string, string>)['retry-after'] ?? null);
    expect(res.headers.get('content-type')).toBe('application/json');
    const text = await res.text();
    expect(text).not.toContain('SENTINEL');
    const answer = JSON.parse(text) as { error?: string; error_description: string };
    expect(answer.error_description.toLowerCase()).toContain(words.toLowerCase());
    expect(answer.error).toBe(status === 402 ? 'insufficient_balance' : undefined);
  });

  // Breaks: a body that breaks off mid-read turns a refused request into an
  // unexplained error, or a 304 (which may carry no body) throws.
  it('copes with an error body that cannot be read, and passes a 304 through', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, headers: new Headers(), text: async () => { throw new Error(SENTINEL); } });
    const broken = await direct();
    expect(broken.status).toBe(503);
    expect(await broken.text()).toContain('temporarily unavailable');
    const notModified = new Response(null, { status: 304 });
    fetchMock.mockResolvedValueOnce(notModified);
    expect(await direct()).toBe(notModified);
  });

  // Breaks: the browser's own error text is shown ("Failed to fetch"), a
  // cancelled request is reported as a broken connection, or the retry on a
  // network failure (it looks for a TypeError) stops working.
  it('says one sentence when the server cannot be reached, and leaves a cancel alone', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError(SENTINEL));
    const failure = await direct().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as Error).message).toBe('Could not reach the AI provider. Check your connection and try again.');
    const cancelled = Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
    fetchMock.mockRejectedValueOnce(cancelled);
    await expect(direct()).rejects.toBe(cancelled);
  });

  const UNREADABLE = 'The AI provider sent an answer that could not be read. Check its address and model in AI → Providers.';
  const complete = (type: 'custom' | 'gemini', answer: () => Response) => {
    fetchMock.mockImplementation(async () => answer());
    localStorage.setItem('sarvinbox-ai-settings', JSON.stringify({ providers: [
      type === 'gemini'
        ? { id: 'g', type, name: 'G', apiKey: 'synthetic-key', model: 'm', isDefault: true }
        : { id: 'c', type, name: 'L', apiKey: '', model: 'm', baseUrl: 'https://models.ours.example/v1', isDefault: true },
    ] }));
    return makeAICompletion({ systemPrompt: 's', userPrompt: 'u' });
  };
  // Breaks: an "OK" answer that is not a completion (a login page, another
  // API's JSON) shows the parser's message, which quotes the page, or a crash.
  it.each([
    ['custom', '<html>SENTINEL</html>'], ['custom', '{"detail":"SENTINEL"}'], ['custom', 'null'], ['gemini', '<html>SENTINEL</html>'],
  ] as const)('says a %s answer could not be read: %s', async (type, body) => {
    await expect(complete(type, () => new Response(body, { status: 200 }))).rejects.toThrow(UNREADABLE);
  });

  // Some models (reasoning ones) send the text as a list of parts.
  // Breaks: the composer or an extension is told "….trim is not a function".
  it.each([
    ['custom', { choices: [{ message: { content: [{ type: 'text', text: 'SENTINEL' }] } }] }],
    ['gemini', { candidates: [{ content: { parts: [{ text: { value: 'SENTINEL' } }] } }] }],
  ] as const)('says a %s answer that is not text could not be read', async (type, body) => {
    await expect(complete(type, () => new Response(JSON.stringify(body), { status: 200 }))).rejects.toThrow(UNREADABLE);
  });

  // Breaks: a connection that drops halfway through the answer is blamed on the
  // provider's address and model, so the user changes settings that are right.
  it.each(['custom', 'gemini'] as const)('says a %s answer that broke off is the connection, not the settings', async (type) => {
    const cutOff = () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"SENTINEL')); },
      pull(c) { c.error(new TypeError(SENTINEL)); },
    }), { status: 200 });
    const failure = await complete(type, cutOff).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as Error).message).toBe('Could not reach the AI provider. Check your connection and try again.');
  });

  // Breaks: a refusal that quotes the user's own draft tells them their AI
  // provider is out of credits, only because the draft says "billing".
  it.each([
    ['custom', 422, 'The AI provider rejected the request (HTTP 422). Check your provider settings.'],
    ['gemini', 400, 'The AI provider rejected the request (HTTP 400). Check your provider settings.'],
  ] as const)('does not read a %s refusal\'s sentence out of the quoted draft', async (type, status, sentence) => {
    const quoting = JSON.stringify({ error: { message: 'Invalid input: "please update our billing address and top up"' } });
    await expect(complete(type, () => new Response(quoting, { status }))).rejects.toThrow(sentence);
  });

  // Breaks: a server or a proxy that answers with a number outside HTTP's own
  // range (999) shows "Failed to construct 'Response'…", also to an extension.
  it('takes a status no Response can carry for a server error', async () => {
    const odd = { ok: false, status: 999, headers: new Headers(), text: async () => SENTINEL } as unknown as Response;
    fetchMock.mockResolvedValueOnce(odd);
    expect((await direct()).status).toBe(500);
    await expect(complete('custom', () => odd)).rejects.toThrow('The AI provider returned a server error.');
  });

  // Breaks: a request cancelled while its answer is being read is reported as a
  // bad answer, so "Cancel" shows an error.
  it('leaves a cancel during the answer a cancel', async () => {
    const cancelled = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await expect(complete('custom', () => ({ ok: true, status: 200, headers: new Headers(), json: async () => { throw cancelled; } }) as unknown as Response))
      .rejects.toThrow(/abort|cancel|timed out/i);
  });
});

describe('saved-key bookkeeping', () => {
  // Breaks: a saved key comes back into the renderer, or is stored unbound.
  it('saves a typed key to the vault bound to its endpoint, and keeps only a flag', () => {
    const provider = addProvider('openai', 'sk-typed', 'gpt');
    expect((globalThis as any).window.electronAPI.aiSecrets.set).toHaveBeenCalledWith(provider.id, 'sk-typed', 'https://api.openai.com/v1');
    expect(provider).toMatchObject({ apiKey: '', hasStoredKey: true });
    expect(loadAISettings().providers[0]).toMatchObject({ apiKey: '', hasStoredKey: true });
    expect(localStorage.getItem('sarvinbox-ai-settings')).not.toContain('sk-typed');
    expect(localStorage.getItem('sarvinbox-ai-settings')).not.toContain('hasStoredKey');
    removeProvider(provider.id);
    expect((globalThis as any).window.electronAPI.aiSecrets.delete).toHaveBeenCalledWith(provider.id);
  });

  // Startup: learns which providers have keys; migrates legacy plaintext keys.
  it('hydrates key presence from main and migrates a legacy plaintext key, bound', async () => {
    localStorage.setItem('sarvinbox-ai-settings', JSON.stringify({ providers: [
      { id: 'legacy', type: 'gemini', name: 'G', apiKey: 'old-plain', model: 'm', isDefault: true },
      { id: 'vaulted', type: 'openai', name: 'O', apiKey: '', model: 'm', isDefault: false },
    ] }));
    (globalThis as any).window.electronAPI.aiSecrets.list.mockResolvedValue({ success: true, data: ['vaulted'], encrypted: true });
    await hydrateAiSecrets();
    expect((globalThis as any).window.electronAPI.aiSecrets.set).toHaveBeenCalledWith('legacy', 'old-plain', 'https://generativelanguage.googleapis.com/v1beta');
    expect(localStorage.getItem('sarvinbox-ai-settings')).not.toContain('old-plain');
    expect(loadAISettings().providers.map((p) => [p.id, p.hasStoredKey, p.apiKey])).toEqual([['legacy', true, ''], ['vaulted', true, '']]);
  });
});

describe('aiProviderFetch — Sarv sign-in requests go through main', () => {
  const sarv = { id: 's', type: 'sarv' as const, name: 'Sarv', apiKey: '', authMethod: 'oauth' as const, oauthProvider: 'sarv' as const, oauthEmail: 'a@sarv.com' };
  const EDGE = 'https://jpr1-ai-edge.sarv.com/edge/v1/llm/chat/completions';

  // Changed deliberately (CASA I-2): this replaces "uses a fresh Sarv OAuth
  // bearer for OAuth providers", which asserted the renderer's own fetch
  // carried `Authorization: Bearer sarv-token`. THE regression now: breaks if
  // the renderer fetches with a Sarv bearer again, or sends main a token.
  it('names the account to main and never sends a bearer itself', async () => {
    const res = await aiProviderFetch(sarv, EDGE, { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer forged' }, body: '{}' });
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    const [request] = proxyFetch.mock.calls[0];
    expect(request).toMatchObject({ providerId: 's', type: 'sarv', url: EDGE, method: 'POST', body: '{}', oauth: { provider: 'sarv', email: 'a@sarv.com' } });
    // No token anywhere in what crosses to main (main strips the forged header).
    expect(JSON.stringify(request)).not.toContain('sarv-token');
  });

  // Breaks: the 429 back-off falls back to blind exponential waits because the
  // rebuilt Response lost the server's retry-after (and the request id).
  it('rebuilds the Response with the forwarded retry-after and x-request-id', async () => {
    proxyFetch.mockResolvedValueOnce({
      ok: true, status: 429, statusText: 'Too Many Requests', contentType: 'application/json',
      headers: { 'retry-after': '7', 'x-request-id': 'req-123' }, body: '{"error":"rate_limit_exceeded"}',
    });
    const res = await aiProviderFetch(sarv, EDGE, {});
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('7');
    expect(res.headers.get('x-request-id')).toBe('req-123');
    expect(res.headers.get('content-type')).toBe('application/json');
  });

  // Breaks: the renderer's sign-in-needed vs transient behaviour changes. Both
  // surface as a plain Error carrying main's message — exactly what the old
  // renderer-side token fetch threw — not as a network TypeError or an abort.
  it.each([
    ['sign-in-required', 'Token refresh failed (400): invalid_grant'],
    ['token-unavailable', 'Cannot reach OAuth server [ENOTFOUND] at https://oauth.sarv.com/api/oauth/token'],
    ['oauth-refused', 'Only a Sarv sign-in can authenticate AI requests, and only to Sarv AI — not https://evil.example.'],
  ])('reports %s as a plain Error with main\'s message', async (reason, error) => {
    proxyFetch.mockResolvedValueOnce({ ok: false, reason, error });
    const err = await aiProviderFetch(sarv, EDGE, {}).catch((e) => e);
    expect(err.constructor).toBe(Error);
    expect(err.message).toBe(error);
  });

  // Breaks: an OAuth provider missing its account is sent to main half-formed.
  it('refuses an OAuth provider with no account before asking main', async () => {
    await expect(aiProviderFetch({ ...sarv, oauthEmail: undefined }, EDGE, {})).rejects.toThrow('oauthProvider/oauthEmail missing');
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  // Breaks: a cancelled Sarv request keeps running (and spending) in main.
  it('forwards an abort to main for a Sarv request too', async () => {
    let settle!: (v: unknown) => void;
    proxyFetch.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    const controller = new AbortController();
    const pending = aiProviderFetch(sarv, EDGE, { signal: controller.signal });
    controller.abort();
    expect(proxyAbort).toHaveBeenCalledWith(proxyFetch.mock.calls[0][0].requestId);
    settle({ ok: false, reason: 'aborted', error: 'cancelled' });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
