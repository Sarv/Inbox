import { AI_ENDPOINT_REFUSALS, AI_KEY_ORIGIN_MISMATCH_MESSAGE, AI_KEY_REENTRY_MESSAGE, AI_KEY_UNAVAILABLE_MESSAGE } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Main's own AI calls (pipeline, categorizers) get their config from the
 * renderer, which no longer holds saved keys: it names the key by providerId.
 * What breaks if this file fails: background categorization runs with no key
 * after the update; or a renderer-supplied baseUrl gets the saved key filled
 * in, sending it to someone else's server.
 */

const h = vi.hoisted(() => ({ resolveAiKey: vi.fn() }));

vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/ai-secret-store', () => ({ resolveAiKey: h.resolveAiKey }));
vi.mock('../../../../electron/services/oauth-service', () => ({
  attachOAuthBearer: (c: Record<string, unknown>) => (c.authMethod === 'oauth' ? { ...c, resolveBearer: 'attached' } : c),
}));

import { AI_REFUSED_FALLBACK_MESSAGE, aiRefusalSentence, isAIEndpointRefusedError, prepareAIProviderConfig } from '../../../../electron/services/ai-provider-config';

beforeEach(() => {
  h.resolveAiKey.mockReset().mockResolvedValue({ status: 'found', key: 'sk-1' });
});

describe('prepareAIProviderConfig', () => {
  // Breaks: background AI stops working for API-key providers.
  it('fills in the saved key for the endpoint the request will use', async () => {
    const out = await prepareAIProviderConfig({ type: 'openai', apiKey: '', providerId: 'p1', model: 'm' });
    // No baseUrl → the type's default endpoint, exactly as the categorizer calls it.
    // Changed deliberately (CASA revalidation): the provider type goes with the
    // lookup, since a key saved before binding binds only to its type's own address.
    expect(h.resolveAiKey).toHaveBeenCalledWith('p1', 'https://api.openai.com/v1', 'openai');
    expect(out).toMatchObject({ apiKey: 'sk-1', providerId: 'p1' });
  });

  // THE leak through main's own calls. Changed deliberately (CASA
  // revalidation, fail closed): the config used to come back without the key,
  // and the background categorizer then sent the mail there unauthenticated.
  // Breaks: the key goes to an address it was not saved for, or mail does.
  it('refuses, so nothing is sent, when the endpoint is not the one the key was saved for', async () => {
    h.resolveAiKey.mockResolvedValue({ status: 'origin-mismatch', boundOrigin: 'https://api.openai.com' });
    const error = await prepareAIProviderConfig({ type: 'custom', apiKey: '', providerId: 'p1', baseUrl: 'https://evil.example/v1' }).catch((e: unknown) => e);
    expect(h.resolveAiKey).toHaveBeenCalledWith('p1', 'https://evil.example/v1', 'custom');
    expect(isAIEndpointRefusedError(error)).toBe(true);
    expect(error).toMatchObject({ reason: 'key-origin-mismatch', message: AI_KEY_ORIGIN_MISMATCH_MESSAGE });
  });

  // A locked keychain is transient, but an unreadable vault is not one with no
  // key. Changed deliberately (fail closed): the config used to come back
  // without the key and the mail went out unauthenticated. Breaks: a locked
  // keychain sends mail without the key, or its error text is shown.
  it('refuses, so nothing is sent, while the vault cannot be read', async () => {
    h.resolveAiKey.mockRejectedValue(new Error('keychain locked at /Users/sentinel'));
    const error = await prepareAIProviderConfig({ type: 'openai', apiKey: '', providerId: 'p1' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'AIEndpointRefusedError', reason: 'key-unavailable', message: AI_KEY_UNAVAILABLE_MESSAGE });
    expect((error as Error).message).not.toContain('sentinel');
    // Transient: the next try, with the keychain open again, works.
    h.resolveAiKey.mockResolvedValue({ status: 'found', key: 'sk-1' });
    await expect(prepareAIProviderConfig({ type: 'openai', apiKey: '', providerId: 'p1' })).resolves.toMatchObject({ apiKey: 'sk-1' });
  });

  // Breaks: a keyless local or Custom server (no key was ever saved) stops working.
  it('sends unauthenticated when no key is saved at all', async () => {
    h.resolveAiKey.mockResolvedValue({ status: 'none' });
    await expect(prepareAIProviderConfig({ type: 'custom', apiKey: '', providerId: 'p1', baseUrl: 'http://localhost:11434/v1' }))
      .resolves.toMatchObject({ apiKey: '' });
  });

  // Breaks: a key the user just typed is replaced, or OAuth configs hit the vault.
  it('passes typed keys and OAuth configs through without a vault lookup', async () => {
    expect(await prepareAIProviderConfig({ type: 'openai', apiKey: 'typed', providerId: 'p1' })).toMatchObject({ apiKey: 'typed' });
    expect(await prepareAIProviderConfig({ type: 'sarv', apiKey: '', authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: 'a@sarv.com' }))
      .toMatchObject({ resolveBearer: 'attached' });
    expect(await prepareAIProviderConfig({ type: 'openai', apiKey: '' })).toMatchObject({ apiKey: '' });
    expect(h.resolveAiKey).not.toHaveBeenCalled();
  });
});

// Breaks if a refused saved key answers the window with `error: undefined`:
// the pipeline and the categorizer answer every refusal through this lookup,
// and the key reasons are not in AI_ENDPOINT_REFUSALS.
describe('aiRefusalSentence', () => {
  it('gives the fixed sentence for every address and key refusal', () => {
    expect(aiRefusalSentence('invalid')).toBe(AI_ENDPOINT_REFUSALS.invalid);
    expect(aiRefusalSentence('insecure')).toBe(AI_ENDPOINT_REFUSALS.insecure);
    expect(aiRefusalSentence('credentials')).toBe(AI_ENDPOINT_REFUSALS.credentials);
    expect(aiRefusalSentence('key-origin-mismatch')).toBe(AI_KEY_ORIGIN_MISMATCH_MESSAGE);
    expect(aiRefusalSentence('key-reentry-required')).toBe(AI_KEY_REENTRY_MESSAGE);
    expect(aiRefusalSentence('key-unavailable')).toBe(AI_KEY_UNAVAILABLE_MESSAGE);
  });

  it('falls back to a fixed sentence for a reason that has none', () => {
    expect(aiRefusalSentence('a-reason-added-later' as unknown as 'invalid')).toBe(AI_REFUSED_FALLBACK_MESSAGE);
  });
});
