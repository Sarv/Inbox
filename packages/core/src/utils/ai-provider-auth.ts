import { isLoopbackHost } from './loopback';

/** Shared by onboarding, renderer AI and main-process categorization. */
export function buildAIAuthHeaders(
  provider: { type: string; authMethod?: string; resolveBearer?: unknown },
  bearer: unknown,
): Record<string, string> {
  if (typeof bearer === 'string' && bearer.trim()) return { Authorization: `Bearer ${bearer.trim()}` };
  // Selecting no authentication is supported only by Custom services. An
  // empty OAuth token must always remain an error, even for a custom endpoint.
  if (provider.type === 'custom' && provider.authMethod !== 'oauth' && !provider.resolveBearer
    && (bearer === '' || bearer === undefined || bearer === null)) return {};
  throw new Error(`empty bearer token for AI provider '${provider.type}': API key or OAuth token is missing.`);
}

/** Options for Chat Completions, restricted to each provider's supported fields. */
export function buildAIChatRequestOptions(
  provider: { type: string; model?: string },
): Record<string, unknown> {
  // Sarv's vLLM-backed models use this extension to avoid spending a
  // structured-output budget on inline thinking. OpenAI rejects the extension.
  if (provider.type === 'sarv') {
    return {
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: 'minimal',
    };
  }
  // Reasoning support varies by model, including within the OpenAI families.
  // Leave those providers' defaults intact rather than guessing from a name.
  // The Responses API's `reasoning` object is not a Chat Completions parameter.
  return {};
}

/**
 * The endpoint each provider type uses when none is configured. The single
 * source for the renderer's provider presets, both main-process categorizers
 * and the stored-key binding (which must bind to the URL a request actually
 * goes to). Sarv and Custom have none: their base URL is always configured.
 */
export const AI_DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

/** The base URL a provider's requests go to: its own, else its type's default. */
export function effectiveAIBaseUrl(provider: { type: string; baseUrl?: string }): string | undefined {
  return provider.baseUrl || AI_DEFAULT_BASE_URLS[provider.type];
}

/**
 * The origin of a provider type's published endpoint (`AI_DEFAULT_BASE_URLS`),
 * or null for a type that has none (Sarv, Custom, anything unknown). The one
 * address a saved key with no recorded address may still be bound to: it is
 * the vendor's own, never one a request can choose.
 */
export function defaultAIEndpointOrigin(type: string | undefined | null): string | null {
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(AI_DEFAULT_BASE_URLS, type)) return null;
  return aiEndpointOrigin(AI_DEFAULT_BASE_URLS[type]);
}

/** Why an AI provider address was refused. */
export type AIEndpointRefusal = 'invalid' | 'insecure' | 'credentials';

/** What the user is told about each refusal. */
export const AI_ENDPOINT_REFUSALS: Readonly<Record<AIEndpointRefusal, string>> = {
  invalid: 'AI provider address is missing or is not a web address.',
  insecure: 'AI provider address must use HTTPS. Plain HTTP is allowed only for a model server on this computer.',
  credentials: 'AI provider address must not include a username or password.',
};

/**
 * What the user is told when main refuses a saved API key that was stored
 * before keys were bound to one address, at an address other than its
 * provider's own published endpoint (`defaultAIEndpointOrigin`).
 */
export const AI_KEY_REENTRY_MESSAGE =
  'Your saved API key for this AI provider was stored before keys were tied to one address. Enter it again in AI → Providers.';

/**
 * What the user is told when main refuses a saved API key at an address other
 * than the one it was saved for. Fixed words: the addresses are not repeated
 * back to the window.
 */
export const AI_KEY_ORIGIN_MISMATCH_MESSAGE =
  'Your saved API key for this AI provider was saved for a different address. Enter it again in AI → Providers to use this address.';

/**
 * What the user is told when the saved API keys cannot be read right now (the
 * system keychain is locked or not ready yet). Nothing is sent meanwhile: a
 * request without its key would still carry the mail.
 */
export const AI_KEY_UNAVAILABLE_MESSAGE =
  'Sarv Inbox cannot read your saved AI keys right now, so nothing was sent to the AI provider. Unlock your keychain, or try again in a moment.';

export type AIEndpointCheck =
  | { ok: true; url: URL; origin: string }
  | { ok: false; reason: AIEndpointRefusal; message: string };

/**
 * The transport rule for every address an AI provider request goes to — the
 * renderer's endpoint field, main's key binding and proxy, and the background
 * categorizers all apply this one check:
 *  - HTTPS to any host;
 *  - plain HTTP only to this computer (`isLoopbackHost`), where a local model
 *    server runs and nothing crosses a network — mail text and API keys never
 *    travel unencrypted;
 *  - never a username or password in the URL.
 */
export function checkAIEndpoint(url: string | undefined | null): AIEndpointCheck {
  const refuse = (reason: AIEndpointRefusal): AIEndpointCheck => ({ ok: false, reason, message: AI_ENDPOINT_REFUSALS[reason] });
  if (typeof url !== 'string' || !url.trim()) return refuse('invalid');
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return refuse('invalid');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    return refuse('insecure');
  }
  if (parsed.username || parsed.password) return refuse('credentials');
  return { ok: true, url: parsed, origin: parsed.origin };
}

/**
 * A model server on this computer reached over plain HTTP (Ollama, LM Studio). The page's
 * content security policy keeps the window off every http address, so these requests are
 * made by main (`proxyAiProviderFetch`), a typed key or no key included.
 */
export function isLocalAIEndpoint(url: string | undefined | null): boolean {
  const check = checkAIEndpoint(url);
  return check.ok && check.url.protocol === 'http:';
}

/** A model server on this computer, over http or https: when it does not answer, the internet connection is not why. */
export function isAIOnThisComputer(url: string | undefined | null): boolean {
  const check = checkAIEndpoint(url);
  return check.ok && isLoopbackHost(check.url.hostname);
}

export const AI_ON_THIS_COMPUTER_UNREACHABLE = 'Could not reach the AI provider on this computer. Check that it is running, then try again.';

/**
 * `host[:port]` of an AI provider address, whether or not it may be called —
 * for telling the user (or the log) where mail would go. Null when unparseable.
 */
export function aiEndpointHost(url: string | undefined | null): string | null {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url.trim()).host || null;
  } catch {
    return null;
  }
}

/**
 * `scheme://host[:port]` of an AI endpoint main may call, or null when it may
 * not (`checkAIEndpoint`): not a URL, plain HTTP to another computer, or
 * credentials in the URL. Main's proxy and the stored-key binding refuse on null.
 */
export function aiEndpointOrigin(url: string | undefined | null): string | null {
  const check = checkAIEndpoint(url);
  return check.ok ? check.origin : null;
}

/**
 * The header that carries an API key for a provider type. Gemini takes it in
 * `x-goog-api-key` — never in the `?key=` query string, which ends up in logs
 * and error messages; everything else is an OpenAI-style Bearer token.
 */
export function aiApiKeyHeaders(type: string, apiKey: string): Record<string, string> {
  return type === 'gemini' ? { 'x-goog-api-key': apiKey } : { Authorization: `Bearer ${apiKey}` };
}
