import { readFileSync } from 'node:fs';

import { classifyAIError, providerErrorBody } from '@sarvinbox/core/ai-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addProvider, aiProviderFetch, aiProvidersUsingSignIn, endUncheckedSarvSignIn, endUncheckedSignIn, getDefaultProvider, loadAISettings, makeAICompletion, pruneOrphanedOAuthProviders, pruneOrphanedOAuthProvidersAtStartup, removeOAuthProvidersForAccount, removeProvider, removeProviderAndEndSignIn, SarvLLMError, syncAIProviderToMain } from '../../../../src/services/ai-service';

// removeOAuthProvidersForAccount is the fix for the "delete account → app
// beachballs" bug: the Sarv account is BOTH mailbox AND LLM provider, so when the
// mail account is deleted its OAuth token vanishes but the AI provider entry used
// to linger — getDefaultProvider() kept returning it and the extraction /
// body-rewrite loop retried against a dead session forever ("No OAuth account for
// sarv"), spinning the event loop until the UI locked up. Pruning the provider on
// account removal is what stops the loop; these tests pin that contract.

const installEnv = () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  };
  // saveAISettings/removeProvider push keys to the vault via window.electronAPI;
  // stub it so removal doesn't reach for real IPC.
  // A saved key's requests go through main (aiProxy) — the renderer never holds it.
  (globalThis as any).window = {
    electronAPI: {
      aiSecrets: { set: vi.fn(), delete: vi.fn() },
      aiProxy: { fetch: vi.fn(), abort: vi.fn() },
    },
  };
};

beforeEach(installEnv);
afterEach(() => {
  delete (globalThis as any).localStorage;
  delete (globalThis as any).window;
  vi.restoreAllMocks();
});

describe('Gemini HTTP failures carry their status', () => {
  // The provider has a saved key, so the request is made by main.
  const failWith = (status: number) =>
    (globalThis as any).window.electronAPI.aiProxy.fetch.mockResolvedValue(
      { ok: true, status, statusText: '', contentType: 'text/plain', body: 'nope' },
    );
  const errorOf = async () => {
    try {
      await makeAICompletion({ systemPrompt: 's', userPrompt: 'u' });
    } catch (error) {
      return error;
    }
    throw new Error('expected makeAICompletion to reject');
  };

  // Breaks: a bad Gemini key (401/403) classified as `unknown` — retried as a
  // transient per-thread failure up to five times per thread, instead of
  // reported once as the provider's (auth) problem.
  it('classifies a 401 and a 403 as auth', async () => {
    addProvider('gemini', 'key-123', 'gemini-model');
    for (const status of [401, 403]) {
      failWith(status);
      const error = await errorOf();
      expect((error as { status?: number }).status).toBe(status);
      expect(classifyAIError(error).kind).toBe('auth');
    }
  });

  // Breaks: a request Gemini will keep rejecting (400) is retried forever as
  // `unknown` rather than recorded as a client failure.
  it('classifies another 4xx as client', async () => {
    addProvider('gemini', 'key-123', 'gemini-model');
    failWith(400);
    expect(classifyAIError(await errorOf()).kind).toBe('client');
  });

  // Breaks: the saved Gemini key is read back into the renderer, or sent in
  // the URL's query string (where it lands in logs and error messages).
  it('asks main to make the request by provider id, with no key in the URL or headers', async () => {
    const provider = addProvider('gemini', 'key-123', 'gemini-model');
    failWith(500);
    await errorOf();
    const request = (globalThis as any).window.electronAPI.aiProxy.fetch.mock.calls[0][0];
    expect(request).toMatchObject({ providerId: provider.id, type: 'gemini', method: 'POST' });
    expect(request.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-model:generateContent');
    expect(JSON.stringify(request)).not.toContain('key-123');
    expect(provider.apiKey).toBe('');
  });
});

describe('a refusal without a Sarv code', () => {
  // Breaks: Polish says "Sarv wallet balance too low" when the user's own provider is out of credit or down.
  it.each([[401, /API key/], [402, /provider reports no credit/], [502, /AI provider/], [503, /AI provider/], [504, /AI provider/]])('names no other provider: %d', (status, words) => {
    const { message } = new SarvLLMError(status, '');
    expect(message).toMatch(words);
    expect(message).not.toMatch(/sarv/i);
  });

  it('still names Sarv when Sarv said so', () => {
    expect(new SarvLLMError(402, JSON.stringify({ error: 'insufficient_balance' })).message).toContain('Sarv wallet');
  });

  // Breaks: a provider that is not Sarv answers with a code Sarv uses too (OpenAI's
  // rate_limit_exceeded, any OAuth server's invalid_token), and the user is told about
  // a Sarv session, wallet or role they do not have.
  it.each([
    [429, 'rate_limit_exceeded'], [401, 'invalid_token'], [403, 'insufficient_scope'], [403, 'insufficient_role'],
    [403, 'cai_account_required'], [403, 'model_not_allowed'], [403, 'app_access_revoked'], [402, 'insufficient_balance'],
  ])('never names Sarv for another provider: %d %s', (status, code) => {
    const error = new SarvLLMError(status, providerErrorBody(status, JSON.stringify({ error: code }), false, 'custom'), 'custom');
    expect(error.message).not.toMatch(/sarv/i);
    expect(classifyAIError(error).reason).not.toMatch(/sarv/i);
    expect(error.code).toBe(code);
  });

  // Breaks: Polish says that Sarv limited the request, or that it is still retrying,
  // when it has given up and offers Try Again.
  it('says what a 429 that stayed a 429 is, for every provider', async () => {
    addProvider('custom', 'key-123', 'm', { baseUrl: 'https://ai.example/v1' });
    const { fetch } = (globalThis as any).window.electronAPI.aiProxy;
    fetch.mockImplementation(async () => ({ ok: true, status: 429, statusText: '', contentType: 'application/json', headers: { 'retry-after': '0' }, body: '{"error":"rate_limit_exceeded"}' }));
    await expect(makeAICompletion({ systemPrompt: 's', userPrompt: 'u' })).rejects.toThrow('Rate limited — please retry shortly.');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new SarvLLMError(429, '{"error":"rate_limit_exceeded"}').message).toBe('Rate limited — please retry shortly.');
  });

  // Breaks: the request forgets whom it asked, so the refusal of the user's own provider
  // reads as Sarv's: through main (a saved key), and from the window (a key just typed).
  it('words a refusal by the provider that was asked', async () => {
    const provider = addProvider('custom', 'key-123', 'm', { baseUrl: 'https://ai.example/v1' });
    const { fetch } = (globalThis as any).window.electronAPI.aiProxy;
    fetch.mockResolvedValue({ ok: true, status: 402, statusText: '', contentType: 'application/json', headers: {}, body: '{"error":"insufficient_balance"}' });
    await expect(makeAICompletion({ systemPrompt: 's', userPrompt: 'u' })).rejects.toThrow('Your provider reports no credit left.');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"insufficient_scope"}', { status: 403 })));
    try {
      const refused = await aiProviderFetch({ ...provider, hasStoredKey: false, apiKey: 'typed' }, 'https://ai.example/v1/chat/completions', {});
      expect((await refused.json()).error_description).toMatch(/^AI authentication failed/);
    } finally { vi.unstubAllGlobals(); }
  });

  // Breaks: an OpenAI account without credit (sent as a 429) is told to retry shortly, forever.
  it('says that the credit is used up when a 429 means that', () => {
    const error = new SarvLLMError(429, '{"error":"insufficient_quota"}', 'openai');
    expect(error.message).toMatch(/no credit left/);
    expect(error.action).toBe('topup');
  });
});

describe('syncAIProviderToMain', () => {
  const stubMain = (over: Record<string, unknown> = {}) => {
    const api = {
      ai: { setProviderConfigured: vi.fn().mockResolvedValue({ success: true }), ...over },
      agent: { setAIConfig: vi.fn().mockResolvedValue({ success: true }), clearAIConfig: vi.fn().mockResolvedValue({ success: true }) },
    };
    Object.assign((globalThis as any).window.electronAPI, api);
    return api;
  };

  // Breaks: main keeps using the removed provider until the next restart.
  it('tells main to forget when no provider is left', async () => {
    const api = stubMain();
    await syncAIProviderToMain();
    expect(api.ai.setProviderConfigured).toHaveBeenCalledWith(false);
    expect(api.agent.clearAIConfig).toHaveBeenCalledOnce();
    expect(api.agent.setAIConfig).not.toHaveBeenCalled();
  });

  // Breaks: a provider that exists has its copy dropped on an ordinary sync.
  it('pushes the default provider, and forgets nothing, when there is one', async () => {
    addProvider('sarv', '', 'sarv-model', { authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: 'me@sarv.com' });
    const api = stubMain();
    await syncAIProviderToMain();
    expect(api.agent.setAIConfig).toHaveBeenCalledWith(expect.objectContaining({ oauthEmail: 'me@sarv.com' }));
    expect(api.agent.clearAIConfig).not.toHaveBeenCalled();
  });

  // Breaks: a provider removed during the first await is pushed back to main.
  it('reads the provider after the wait, not before it', async () => {
    const provider = addProvider('sarv', '', 'sarv-model', { authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: 'me@sarv.com' });
    const api = stubMain({ setProviderConfigured: vi.fn(async () => { removeProvider(provider.id); return { success: true }; }) });
    await syncAIProviderToMain();
    expect(api.agent.setAIConfig).not.toHaveBeenCalled();
    expect(api.agent.clearAIConfig).toHaveBeenCalledOnce();
  });
});

describe('aiProvidersUsingSignIn', () => {
  // Breaks: the remove dialog warns about the wrong sign-in, or misses a case variant.
  it('finds the OAuth providers on exactly this sign-in, whatever the case', () => {
    addProvider('sarv', '', 'one', { authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: 'Me@Sarv.com' });
    addProvider('sarv', '', 'two', { authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: 'other@sarv.com' });
    addProvider('gemini', 'k', 'three');
    expect(aiProvidersUsingSignIn('sarv', 'me@sarv.com').map((p) => p.model)).toEqual(['one']);
    expect(aiProvidersUsingSignIn('', 'me@sarv.com')).toEqual([]);
    expect(aiProvidersUsingSignIn('sarv', '')).toEqual([]);
  });
});

describe('removeOAuthProvidersForAccount', () => {
  it('removes the OAuth provider backed by the deleted account and returns the count', () => {
    // If this ever regresses, deleting the Sarv account leaves its LLM provider
    // behind and the retry loop that beachballs the app comes back.
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'advik.d@sarv.com',
    });

    const removed = removeOAuthProvidersForAccount('sarv', 'advik.d@sarv.com');

    expect(removed).toBe(1);
    expect(loadAISettings().providers).toHaveLength(0);
    expect(getDefaultProvider()).toBeNull();
  });

  it('matches the account email case-insensitively', () => {
    // The registry stores addresses with the user's casing; a case mismatch must
    // NOT leave the dead provider (and its loop) alive.
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'Advik.D@Sarv.com',
    });

    expect(removeOAuthProvidersForAccount('sarv', 'advik.d@sarv.com')).toBe(1);
    expect(loadAISettings().providers).toHaveLength(0);
  });

  it('leaves an unrelated API-key provider and a different OAuth email intact', () => {
    // Removing one account must never nuke a working provider belonging to a
    // different account or an API-key provider.
    addProvider('gemini', 'key-123', 'gemini-model'); // apiKey provider, first → default
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'someone.else@sarv.com',
    });

    expect(removeOAuthProvidersForAccount('sarv', 'advik.d@sarv.com')).toBe(0);
    expect(loadAISettings().providers).toHaveLength(2);
  });

  it('promotes a remaining provider to default when the removed one was default', () => {
    // The deleted OAuth provider was the default; a surviving provider must take
    // over so AI keeps working for the remaining account.
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'advik.d@sarv.com',
    }); // first → default
    addProvider('gemini', 'key-123', 'gemini-model');

    expect(removeOAuthProvidersForAccount('sarv', 'advik.d@sarv.com')).toBe(1);
    const remaining = loadAISettings().providers;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].type).toBe('gemini');
    expect(getDefaultProvider()?.type).toBe('gemini');
  });

  it('is a no-op (returns 0) for missing provider/email args', () => {
    // Non-OAuth mail accounts pass no oauthProvider; the prune must simply skip.
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'advik.d@sarv.com',
    });

    expect(removeOAuthProvidersForAccount('', 'advik.d@sarv.com')).toBe(0);
    expect(removeOAuthProvidersForAccount('sarv', '')).toBe(0);
    expect(loadAISettings().providers).toHaveLength(1);
  });
});

describe('pruneOrphanedOAuthProviders (startup self-heal)', () => {
  it('removes an OAuth provider whose backing account is gone', () => {
    // The exact state the user is stuck in: the account was deleted by an older
    // build, so the provider is orphaned and the loop beachballs on next launch.
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'advik.d@sarv.com',
    });

    const removed = pruneOrphanedOAuthProviders([]); // no accounts left

    expect(removed).toBe(1);
    expect(loadAISettings().providers).toHaveLength(0);
  });

  it('keeps an OAuth provider whose backing account still exists', () => {
    // A provider for a live account must survive startup untouched.
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'advik.d@sarv.com',
    });

    const removed = pruneOrphanedOAuthProviders([
      { email: 'advik.d@sarv.com', imapConfig: { oauthProvider: 'sarv' } },
    ]);

    expect(removed).toBe(0);
    expect(loadAISettings().providers).toHaveLength(1);
  });

  it('matches the backing account case-insensitively and never touches API-key providers', () => {
    addProvider('gemini', 'key-123', 'gemini-model'); // apiKey provider — must survive
    addProvider('sarv', '', 'sarv-model', {
      authMethod: 'oauth',
      oauthProvider: 'sarv',
      oauthEmail: 'Advik.D@Sarv.com',
    });

    const removed = pruneOrphanedOAuthProviders([
      { email: 'advik.d@sarv.com', imapConfig: { oauthProvider: 'sarv' } },
    ]);

    expect(removed).toBe(0);
    expect(loadAISettings().providers).toHaveLength(2);
  });

  it('spells the provider/email map-key separator as a \\u0000 escape, never a raw NUL byte', () => {
    // The prune keys are `${provider}\u0000${email}` — NUL can't occur in either
    // half, so the pair is unambiguous. It used to be a RAW 0x00 byte pasted into
    // the template string: same runtime value, but `file`, git and GitHub then
    // classify this 90 KB module as BINARY — diffs collapse to "Binary files
    // differ", secret scanners skip it, and nobody reviews changes to it.
    const src = readFileSync(new URL('../../../../src/services/ai-service.ts', import.meta.url));
    expect(src.includes(0)).toBe(false);
    expect(src.toString('utf8')).toContain('\\u0000${');
  });
});


// CASA 2.2.1: a Sarv sign-in used only for AI had no sign-out — removing its AI
// provider left the tokens stored and the grant live. The Remove button now asks
// main to end the sign-in once no AI provider uses it (main keeps a grant a Sarv
// mailbox still signs in with). What breaks if this block fails: the sign-in is
// left behind, it is ended while another AI provider still runs on it, an API-key
// provider or a second click sends a sign-out, or a sign-out that could not be
// asked reads as done.
/** The OAuth bridge the two blocks below stub (installEnv installs `window` untyped). */
type OAuthBridge = { signOut: ReturnType<typeof vi.fn>; listAccounts?: ReturnType<typeof vi.fn> } | undefined;
const bridge = () => (globalThis as unknown as { window: { electronAPI: { oauth: OAuthBridge } } }).window.electronAPI;

describe('removeProviderAndEndSignIn (Settings → AI providers → Remove)', () => {
  const sarvAI = (email: string) => addProvider('sarv', '', 'sarv-model', { authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: email });
  const oauthApi = () => bridge().oauth!;
  beforeEach(() => {
    bridge().oauth = { signOut: vi.fn(async () => ({ success: true, data: { revocation: 'revoked' } })) };
  });

  it('removes the provider at once, then ends the Sarv sign-in it ran on', async () => {
    const provider = sarvAI('ai@sarv.com');
    let answer!: (value: unknown) => void;
    oauthApi().signOut.mockReturnValueOnce(new Promise((done) => { answer = done; }));
    const ending = removeProviderAndEndSignIn(provider.id);
    // Gone before main answers: the list and the main pipeline update at once.
    expect(loadAISettings().providers).toEqual([]);
    expect(oauthApi().signOut).toHaveBeenCalledExactlyOnceWith('sarv', 'ai@sarv.com');
    answer({ success: true, data: { revocation: 'revoked' } });
    await expect(ending).resolves.toEqual({ email: 'ai@sarv.com', revocation: 'revoked' });
  });

  it.each(['failed', 'skipped', 'unsupported', 'unchecked'] as const)('hands back what main said (%s)', async (revocation) => {
    const provider = sarvAI('ai@sarv.com');
    oauthApi().signOut.mockResolvedValueOnce({ success: true, data: { revocation } });
    await expect(removeProviderAndEndSignIn(provider.id)).resolves.toEqual({ email: 'ai@sarv.com', revocation });
  });

  // The notice's "End sign-in" after an 'unchecked'
  // answer. Breaks: the retry cannot reach main, ends a sign-in an AI provider
  // was added back onto meanwhile, or reads a failed call as done.
  describe('endUncheckedSarvSignIn', () => {
    it('asks main again and hands back its answer', async () => {
      oauthApi().signOut.mockResolvedValueOnce({ success: true, data: { revocation: 'revoked' } });
      await expect(endUncheckedSarvSignIn(' ai@sarv.com ')).resolves.toBe('revoked');
      expect(oauthApi().signOut).toHaveBeenCalledExactlyOnceWith('sarv', 'ai@sarv.com');
    });

    it('ends nothing once an AI provider runs on that sign-in again', async () => {
      sarvAI('AI@sarv.com');
      await expect(endUncheckedSarvSignIn('ai@sarv.com')).resolves.toBeNull();
      expect(oauthApi().signOut).not.toHaveBeenCalled();
    });

    it('reads a call that fails as failed, never as done', async () => {
      oauthApi().signOut.mockRejectedValueOnce(new Error('IPC down'));
      await expect(endUncheckedSarvSignIn('ai@sarv.com')).resolves.toBe('failed');
    });

    it('asks nothing for an empty address', async () => {
      await expect(endUncheckedSarvSignIn('  ')).resolves.toBeNull();
      expect(oauthApi().signOut).not.toHaveBeenCalled();
    });

    // R4 follow-up (4a): a removed mailbox's "End sign-in" names its own
    // provider. Breaks: a Google mailbox's retry ends a Sarv sign-in of the
    // same address, or nothing at all.
    it('ends the named provider\'s sign-in for a removed mailbox', async () => {
      oauthApi().signOut.mockResolvedValueOnce({ success: true, data: { revocation: 'revoked' } });
      await expect(endUncheckedSignIn('gmail', 'me@gmail.com')).resolves.toBe('revoked');
      expect(oauthApi().signOut).toHaveBeenCalledExactlyOnceWith('gmail', 'me@gmail.com');
    });

    // An AI provider on the SAME address but another provider is not that sign-in.
    it('is held back only by an AI provider on that same provider', async () => {
      sarvAI('me@gmail.com');
      oauthApi().signOut.mockResolvedValueOnce({ success: true, data: { revocation: 'revoked' } });
      await expect(endUncheckedSignIn('gmail', 'me@gmail.com')).resolves.toBe('revoked');
      await expect(endUncheckedSignIn('sarv', 'me@gmail.com')).resolves.toBeNull();
      expect(oauthApi().signOut).toHaveBeenCalledTimes(1);
    });
  });

  // Multi-provider: the sign-in ends with the LAST provider on it, not the first.
  it('keeps the sign-in while another AI provider runs on it (any case)', async () => {
    const first = sarvAI('ai@sarv.com');
    const second = sarvAI('AI@Sarv.com');
    await expect(removeProviderAndEndSignIn(first.id)).resolves.toBeNull();
    expect(oauthApi().signOut).not.toHaveBeenCalled();
    await expect(removeProviderAndEndSignIn(second.id)).resolves.toEqual({ email: 'AI@Sarv.com', revocation: 'revoked' });
    expect(oauthApi().signOut).toHaveBeenCalledExactlyOnceWith('sarv', 'AI@Sarv.com');
  });

  // Another sign-in's provider does not keep this one.
  it('ends the sign-in when the other AI provider is on a different Sarv address', async () => {
    const mine = sarvAI('ai@sarv.com');
    sarvAI('someone.else@sarv.com');
    await expect(removeProviderAndEndSignIn(mine.id)).resolves.toMatchObject({ email: 'ai@sarv.com' });
    expect(loadAISettings().providers).toHaveLength(1);
  });

  it('asks nothing for an API-key provider', async () => {
    const provider = addProvider('gemini', 'key-123', 'gemini-model');
    await expect(removeProviderAndEndSignIn(provider.id)).resolves.toBeNull();
    expect(loadAISettings().providers).toEqual([]);
    expect(oauthApi().signOut).not.toHaveBeenCalled();
  });

  // Idempotent re-run: a second click finds nothing and sends nothing.
  it('asks nothing for a provider that is already gone', async () => {
    const provider = sarvAI('ai@sarv.com');
    await removeProviderAndEndSignIn(provider.id);
    await expect(removeProviderAndEndSignIn(provider.id)).resolves.toBeNull();
    expect(oauthApi().signOut).toHaveBeenCalledOnce();
  });

  // Nothing confirms the sign-in ended, so the user must be told.
  it.each([
    ['main refuses', () => { oauthApi().signOut.mockResolvedValueOnce({ success: false, error: 'Unknown sign-in.' }); }],
    ['the call fails', () => { oauthApi().signOut.mockRejectedValueOnce(new Error('IPC down')); }],
    ['there is no bridge', () => { bridge().oauth = undefined; }],
  ])('reads as failed when %s', async (_label, arrange) => {
    const provider = sarvAI('ai@sarv.com');
    arrange();
    await expect(removeProviderAndEndSignIn(provider.id)).resolves.toEqual({ email: 'ai@sarv.com', revocation: 'failed' });
    expect(loadAISettings().providers).toEqual([]);
  });

  // Account removal ends its grant in main itself: pruning its AI providers must not ask again.
  it('is not what account removal uses', () => {
    sarvAI('ai@sarv.com');
    expect(removeOAuthProvidersForAccount('sarv', 'ai@sarv.com')).toBe(1);
    expect(oauthApi().signOut).not.toHaveBeenCalled();
  });
});

// CASA 2.2.1: the startup self-heal removed an AI provider whose sign-in had no
// MAILBOX — every Sarv sign-in made only for AI, at every launch — leaving its
// tokens behind with nothing in Settings to sign them out. What breaks if this
// block fails: that provider vanishes again, a truly orphaned one survives, the
// self-heal deletes on a list it could not read, or it revokes anything.
describe('pruneOrphanedOAuthProviders with the sign-ins main holds', () => {
  const sarvAI = (email: string) => addProvider('sarv', '', 'sarv-model', { authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: email });
  const signOut = vi.fn();
  const listAccounts = vi.fn();
  beforeEach(() => {
    signOut.mockReset();
    listAccounts.mockReset();
    bridge().oauth = { signOut, listAccounts };
  });

  it('keeps an AI-only Sarv provider whose sign-in main still holds (any case)', () => {
    sarvAI('AI@Sarv.com');
    expect(pruneOrphanedOAuthProviders([], [{ provider: 'sarv', email: 'ai@sarv.com' }])).toBe(0);
    expect(loadAISettings().providers).toHaveLength(1);
  });

  it('still removes a provider with neither a mailbox nor a sign-in', () => {
    sarvAI('gone@sarv.com');
    sarvAI('ai@sarv.com');
    expect(pruneOrphanedOAuthProviders([], [{ provider: 'sarv', email: 'ai@sarv.com' }, { provider: 'gmail', email: 'gone@sarv.com' }])).toBe(1);
    expect(loadAISettings().providers.map((p) => p.oauthEmail)).toEqual(['ai@sarv.com']);
  });

  it('at startup: asks main, keeps the AI-only sign-in, and revokes nothing', async () => {
    sarvAI('ai@sarv.com');
    sarvAI('gone@sarv.com');
    listAccounts.mockResolvedValue({ success: true, data: [{ provider: 'sarv', email: 'ai@sarv.com', scopes: [], createdAt: 1, updatedAt: 1 }] });
    await expect(pruneOrphanedOAuthProvidersAtStartup([])).resolves.toBe(1);
    expect(loadAISettings().providers.map((p) => p.oauthEmail)).toEqual(['ai@sarv.com']);
    expect(signOut).not.toHaveBeenCalled();
  });

  // Unreadable ≠ empty: a list main could not give must not decide what to delete.
  it.each([
    ['answers an error', () => listAccounts.mockResolvedValue({ success: false, error: 'locked' })],
    ['answers no list', () => listAccounts.mockResolvedValue({ success: true })],
    ['fails', () => listAccounts.mockRejectedValue(new Error('IPC down'))],
    ['is not there', () => { bridge().oauth = undefined; }],
  ])('at startup: prunes nothing when main\'s list %s', async (_label, arrange) => {
    sarvAI('gone@sarv.com');
    arrange();
    await expect(pruneOrphanedOAuthProvidersAtStartup([])).resolves.toBe(0);
    expect(loadAISettings().providers).toHaveLength(1);
  });
});

// A reasoning model can spend its whole token budget thinking and return no
// text (finish_reason "length"). Contact enrichment asked for 1000 tokens and
// got nothing back, every time, from such a model. What breaks if this goes
// red: those calls fail again, or the empty-reply log writes the model's
// reasoning (which quotes the mail it was given) to app.log.
describe('an empty reply at the token limit', () => {
  const reply = (content: string, finish: string, extra: Record<string, unknown> = {}) => ({
    ok: true, status: 200, statusText: '', contentType: 'application/json',
    body: JSON.stringify({ choices: [{ message: { content, ...extra }, finish_reason: finish }], usage: { completion_tokens: 1000 } }),
  });
  const proxy = () => (globalThis as any).window.electronAPI.aiProxy.fetch as ReturnType<typeof vi.fn>;
  const budgets = () => proxy().mock.calls.map(call => JSON.parse(call[0].body).max_completion_tokens);

  it('is retried once with twice the budget, and the answer used', async () => {
    addProvider('openai', 'key-123', 'reasoning-model');
    proxy().mockResolvedValueOnce(reply('', 'length', { reasoning_content: 'the secret invoice says 4,000' })).mockResolvedValueOnce(reply('{"ok":true}', 'stop'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await makeAICompletion({ systemPrompt: 's', userPrompt: 'u', maxTokens: 1000 })).toBe('{"ok":true}');
    expect(budgets()).toEqual([1000, 2000]);
    const written = [...warn.mock.calls, ...error.mock.calls, ...log.mock.calls].flat().join('\n');
    expect(written).not.toContain('secret invoice');
  });

  it('is retried only once, and never for an empty reply that did not hit the limit', async () => {
    addProvider('openai', 'key-123', 'reasoning-model');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    proxy().mockResolvedValue(reply('', 'length', { reasoning_content: 'private thoughts' }));
    expect(await makeAICompletion({ systemPrompt: 's', userPrompt: 'u', maxTokens: 1000 })).toBe('');
    expect(budgets()).toEqual([1000, 2000]);
    proxy().mockReset().mockResolvedValue(reply('', 'stop'));
    expect(await makeAICompletion({ systemPrompt: 's', userPrompt: 'u', maxTokens: 1000 })).toBe('');
    expect(budgets()).toEqual([1000]);
    // A budget already at the ceiling is not grown.
    proxy().mockReset().mockResolvedValue(reply('', 'length'));
    await makeAICompletion({ systemPrompt: 's', userPrompt: 'u', maxTokens: 32_000 });
    expect(budgets()).toEqual([32_000]);
  });
});
