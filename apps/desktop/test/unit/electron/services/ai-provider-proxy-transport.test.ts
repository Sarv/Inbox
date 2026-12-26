import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA audit I-7, at main's AI proxy (the only path a SAVED key takes). The
 * renderer chooses the URL; main must refuse plain HTTP to another computer
 * before it even looks the key up, because aiEndpointOrigin — the proxy's
 * gate and the key binding's — now applies the shared transport rule.
 *
 * What breaks if this file fails: the user's saved OpenAI/Gemini/custom key is
 * sent unencrypted across a network, or a local model server stops working
 * with a saved key.
 */

const h = vi.hoisted(() => ({ resolveAiKey: vi.fn(), fetch: vi.fn() }));

vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/ai-secret-store', () => ({ resolveAiKey: h.resolveAiKey }));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: h.fetch }));

import { isSameProvider, setPipelineSignals } from '../../../../electron/services/ai-pipeline-signals';
import { proxyAiProviderFetch } from '../../../../electron/services/ai-provider-proxy';

const request = (url: string) => ({
  requestId: 'r1', providerId: 'p1', type: 'custom', url, method: 'POST' as const,
  headers: { 'Content-Type': 'application/json' }, body: '{}',
});

beforeEach(() => {
  h.resolveAiKey.mockReset().mockResolvedValue({ status: 'found', key: 'sk-1' });
  h.fetch.mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
});

describe('proxyAiProviderFetch — transport rule', () => {
  it.each([
    'http://models.lan.example/v1/chat/completions',
    'http://localhost.evil.example/v1/chat/completions',
    'http://127.0.0.1.nip.io/v1/chat/completions',
    'https://user:pw@models.example/v1/chat/completions',
  ])('refuses %s before looking up the key or sending anything', async (url) => {
    await expect(proxyAiProviderFetch(request(url))).resolves.toEqual({
      ok: false, reason: 'invalid-request', error: 'Invalid AI provider request.',
    });
    expect(h.resolveAiKey).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('still sends to a model server on this computer, with redirects refused', async () => {
    const url = 'http://localhost:11434/v1/chat/completions';
    await expect(proxyAiProviderFetch(request(url))).resolves.toMatchObject({ ok: true, status: 200 });
    expect(h.fetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'error' }));
  });
});

describe('proxyAiProviderFetch — what the background pipeline hears', () => {
  const answered = vi.fn();
  beforeEach(() => { answered.mockReset(); setPipelineSignals({ providerAnswered: answered, sortWaitingMail: vi.fn() }); });
  afterEach(() => setPipelineSignals(null));
  const url = 'https://models.example/v1/chat/completions';

  // Breaks: Polish works again after an outage, but the mail that waits is not sorted for up
  // to ten more minutes; or a refusal, or the free list of models, counts as "works again".
  it('says which provider answered, and nothing for a refusal or a list of models', async () => {
    await proxyAiProviderFetch(request(url));
    expect(answered.mock.calls).toEqual([[{ providerId: 'p1', oauthProvider: undefined, oauthEmail: undefined }]]);
    h.fetch.mockResolvedValue(new Response('{}', { status: 402 }));
    await proxyAiProviderFetch(request(url));
    h.fetch.mockResolvedValue(new Response('{}', { status: 200 }));
    await proxyAiProviderFetch({ ...request('https://models.example/v1/models'), method: 'GET', body: undefined });
    h.fetch.mockRejectedValue(new Error('net::ERR_FAILED'));
    await proxyAiProviderFetch(request(url));
    expect(answered).toHaveBeenCalledTimes(1);
  });
});

describe('isSameProvider', () => {
  // Breaks: an answer of one provider or account ends the wait for another, or two requests
  // that name no provider at all count as the same one.
  it.each([
    [{ providerId: 'a' }, { providerId: 'a' }, true],
    [{ providerId: 'a' }, { providerId: 'b' }, false],
    [{}, {}, false],
    [{ oauthProvider: 'sarv', oauthEmail: 'Asha@acme.example ' }, { providerId: 'a', oauthProvider: 'sarv', oauthEmail: 'asha@acme.example' }, true],
    [{ oauthProvider: 'sarv', oauthEmail: 'asha@acme.example' }, { oauthProvider: 'other', oauthEmail: 'asha@acme.example' }, false],
    [{ providerId: 'a', oauthProvider: 'sarv', oauthEmail: 'asha@acme.example' }, { providerId: 'a' }, false],
  ])('%j and %j: %s', (a, b, same) => {
    expect(isSameProvider(a, b)).toBe(same);
    expect(isSameProvider(b, a)).toBe(same);
  });
});

// A model server on this computer, asked with the key being typed or with none: the one
// kind of request main makes for the window without a credential of its own. What breaks if
// this block fails: Ollama and LM Studio cannot be connected in a released app, or a window
// taken over by a hostile mail may use main to reach anything else on this computer or network.
describe('proxyAiProviderFetch — a model server on this computer', () => {
  const local = (url: string, over: Record<string, unknown> = {}) => ({ ...request(url), providerId: 'onboarding-test', local: { apiKey: '' }, ...over });

  it.each([
    ['its models, no key', 'http://127.0.0.1:11434/v1/models', { method: 'GET' }, {}],
    ['its models, a typed key', 'http://localhost:1234/v1/models', { method: 'GET', local: { apiKey: 'typed' } }, { Authorization: 'Bearer typed' }],
    ['an answer', 'http://[::1]:11434/v1/chat/completions', {}, {}],
    ['an answer of a Gemini-style server', 'http://127.0.0.1:9/v1beta/models/m:generateContent', { type: 'gemini', local: { apiKey: 'g' } }, { 'x-goog-api-key': 'g' }],
  ])('asks for %s, and never looks at the saved keys', async (_what, url, over, auth) => {
    await expect(proxyAiProviderFetch(local(url, over))).resolves.toMatchObject({ ok: true, status: 200 });
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ redirect: 'error', headers: { 'Content-Type': 'application/json', ...auth } }));
    expect(h.resolveAiKey).not.toHaveBeenCalled();
  });

  it.each([
    ['another computer', 'http://models.lan.example/v1/models', { method: 'GET' }],
    ['a name that only starts like this computer', 'http://localhost.evil.example/v1/models', { method: 'GET' }],
    ['https, which the window sends itself', 'https://models.example/v1/models', { method: 'GET' }],
    ['another page of a server on this computer', 'http://127.0.0.1:8080/admin', { method: 'GET' }],
    ['a page that only holds the name', 'http://127.0.0.1:8080/models/delete', { method: 'GET' }],
    ['a page named in the query', 'http://127.0.0.1:8080/admin?x=/models', { method: 'GET' }],
    ['a change to the model list', 'http://127.0.0.1:11434/v1/models', { method: 'POST' }],
    ['a sign-in beside it', 'http://127.0.0.1:11434/v1/chat/completions', { oauth: { provider: 'sarv', email: 'a@b.example' } }],
    ['no key field at all', 'http://127.0.0.1:11434/v1/chat/completions', { local: {} }],
    ['a user name in the address', 'http://user:pw@127.0.0.1:11434/v1/models', { method: 'GET' }],
  ])('refuses %s, and sends nothing', async (_what, url, over) => {
    await expect(proxyAiProviderFetch(local(url, over))).resolves.toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.resolveAiKey).not.toHaveBeenCalled();
  });

  // Breaks: a refusal that quotes the user's own draft tells them their AI provider is out of
  // credits, only because the draft says "billing" — for a server on their own computer; or the
  // server's words reach the window.
  it.each([
    ['no key', { local: { apiKey: '' } }],
    ['a saved key', { local: undefined }],
  ])('words a refusal by its status and code, never by the draft it quotes (%s)', async (_what, over) => {
    h.fetch.mockImplementation(async () => new Response(JSON.stringify({ error: { message: 'Invalid input: "please update our billing address and top up"' } }), { status: 422 }));
    await expect(proxyAiProviderFetch(local('http://127.0.0.1:11434/v1/chat/completions', over))).resolves.toMatchObject({
      ok: true, status: 422, body: JSON.stringify({ error_description: 'The AI provider rejected the request (HTTP 422). Check your provider settings.' }),
    });
    h.fetch.mockImplementation(async () => new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'x' } }), { status: 429 }));
    const { body } = await proxyAiProviderFetch(local('http://127.0.0.1:11434/v1/chat/completions', over)) as { body: string };
    expect(JSON.parse(body)).toMatchObject({ error: 'insufficient_quota', error_description: expect.stringContaining('out of credits') });
  });

  // Breaks: a server that is not running reads as a wrong key or a lost internet connection, or
  // its error text reaches the window.
  it('answers in fixed words when the server does not run', async () => {
    h.fetch.mockRejectedValue(Object.assign(new Error('net::ERR_CONNECTION_REFUSED'), { code: 'ERR_CONNECTION_REFUSED' }));
    const answer = await proxyAiProviderFetch(local('http://127.0.0.1:11434/v1/models', { method: 'GET' }));
    expect(answer).toEqual({ ok: false, reason: 'network', error: 'Could not reach the AI provider on this computer. Check that it is running, then try again.' });
  });
});
