/**
 * Turn an AI provider config from the renderer (or from disk) into one main can
 * call with. The renderer never holds a saved API key, so its configs name the
 * provider by `providerId` with an empty `apiKey`; main fills the key in from
 * the vault — only for the endpoint origin it was saved for (`resolveAiKey`) —
 * then attaches the OAuth bearer resolver for OAuth-backed providers.
 *
 * It is also where main refuses an address the transport rule forbids
 * (`checkAIEndpoint`: HTTPS, or plain HTTP only to this computer). The renderer
 * applies the same rule when the user types an address, but a config can also
 * come from a provider saved by an older build, from disk, or from a renderer
 * that has been tampered with, and every one of them would send new mail there.
 */
import {
  AI_ENDPOINT_REFUSALS,
  AI_KEY_ORIGIN_MISMATCH_MESSAGE,
  AI_KEY_REENTRY_MESSAGE,
  AI_KEY_UNAVAILABLE_MESSAGE,
  aiEndpointHost,
  checkAIEndpoint,
  createLogger,
  effectiveAIBaseUrl,
  failureCause,
  UserFacingError,
  type AIEndpointRefusal,
} from '@sarvinbox/core';

import { getMainWindow } from '../shared';

import { pinAiSecretOrigin, resolveAiKey } from './ai-secret-store';
import { attachOAuthBearer } from './oauth-service';

const logger = createLogger('ai-provider-config');

export interface AIProviderConfigInput {
  type: string;
  apiKey: string;
  baseUrl?: string;
  authMethod?: 'apiKey' | 'oauth';
  oauthProvider?: string;
  oauthEmail?: string;
  /** The renderer's provider id — names the saved key without carrying it. */
  providerId?: string;
}

/**
 * Why main refused the saved key for a provider config, so nothing is sent:
 * saved for another address, saved before keys were bound and asked for away
 * from its provider's own address, or the saved keys cannot be read right now.
 */
export type AIKeyRefusal = 'key-origin-mismatch' | 'key-reentry-required' | 'key-unavailable';

/**
 * Main will not send mail (or a key) with this provider config: its address
 * breaks the transport rule, or its saved key may not go there. Its message is
 * the user-facing reason ("AI provider address must use HTTPS…"), fixed words
 * written for the user, so it is a `UserFacingError` and an IPC answer shows it
 * as it is. Callers surface it through their own status/error channel rather
 * than letting it escape as a raw rejection.
 */
export class AIEndpointRefusedError extends UserFacingError {
  readonly reason: AIEndpointRefusal | AIKeyRefusal;
  constructor(reason: AIEndpointRefusal | AIKeyRefusal, message: string) {
    super(message);
    this.name = 'AIEndpointRefusedError';
    this.reason = reason;
  }
}

/** The sentence for each refused saved key. */
const KEY_REFUSALS: Readonly<Record<AIKeyRefusal, string>> = {
  'key-origin-mismatch': AI_KEY_ORIGIN_MISMATCH_MESSAGE,
  'key-reentry-required': AI_KEY_REENTRY_MESSAGE,
  'key-unavailable': AI_KEY_UNAVAILABLE_MESSAGE,
};

/**
 * The sentence the user is shown for a refused address or saved key: fixed
 * words from AI_ENDPOINT_REFUSALS or the key refusals, never the address.
 */
export function aiRefusalSentence(reason: AIEndpointRefusal | AIKeyRefusal): string {
  if (Object.prototype.hasOwnProperty.call(KEY_REFUSALS, reason)) return KEY_REFUSALS[reason as AIKeyRefusal];
  if (Object.prototype.hasOwnProperty.call(AI_ENDPOINT_REFUSALS, reason)) return AI_ENDPOINT_REFUSALS[reason as AIEndpointRefusal];
  return AI_REFUSED_FALLBACK_MESSAGE;
}

/** For a refusal reason added later without a sentence of its own. */
export const AI_REFUSED_FALLBACK_MESSAGE = 'Sarv Inbox cannot use this AI provider. Check it in AI → Providers.';

export function isAIEndpointRefusedError(error: unknown): error is AIEndpointRefusedError {
  return error instanceof AIEndpointRefusedError;
}

/**
 * Tell the renderer main refused the provider, on the channel its "AI inactive
 * / Fix" banner already listens to (terminal: retrying cannot fix an address).
 */
export function reportAIEndpointRefused(error: AIEndpointRefusedError): void {
  reportAIConfigRefused(error.message);
}

/** The same notice for any provider config main will not use. */
export function reportAIConfigRefused(reason: string): void {
  try {
    getMainWindow()?.webContents.send('ai-categorization:error', {
      message: reason, terminal: true, kind: 'client', reason,
    });
  } catch { /* window gone */ }
}

/**
 * @throws AIEndpointRefusedError when the provider's address is set but not one
 *   main may call, and when the config names a saved key that may not go to
 *   that address or cannot be read right now. Nothing is sent then: a request
 *   without its key still carries the mail (fail closed). A provider with no
 *   address at all (a Custom or Sarv config missing its URL) is left to the
 *   call sites, which refuse it themselves. A provider with no saved key at
 *   all (a keyless local or Custom server) goes on unauthenticated, as it is
 *   configured.
 */
export async function prepareAIProviderConfig<C extends AIProviderConfigInput>(config: C): Promise<C> {
  const endpoint = config ? effectiveAIBaseUrl(config) : undefined;
  if (endpoint) {
    const check = checkAIEndpoint(endpoint);
    if (!check.ok) {
      // The host only — never the full URL, which can carry a path token.
      logger.warn(`[AiConfig] refused the ${config.type} provider at ${aiEndpointHost(endpoint) ?? 'an unparseable address'}: ${check.reason}`);
      // A key saved before keys were bound to an address would otherwise stay
      // unbound for good (this address can no longer bind it by use) and go to
      // the first address anything else names. Pin it here instead — but only
      // to an address refused for its TRANSPORT, which main never calls. An
      // address refused for a username or password in it has an origin main
      // DOES call (`https://u:p@host` → `https://host`): pinning there would
      // hand the key to whoever named it (GAP-1). An unparseable one has none.
      if (check.reason === 'insecure' && config.authMethod !== 'oauth' && config.providerId) {
        await pinAiSecretOrigin(config.providerId, endpoint).catch((error: unknown) => {
          logger.warn(`[AiConfig] could not pin the saved key for ${config.providerId}: ${failureCause(error)}`);
        });
      }
      throw new AIEndpointRefusedError(check.reason, check.message);
    }
  }
  let prepared = config;
  if (config && config.authMethod !== 'oauth' && !config.apiKey && config.providerId) {
    const saved = await resolveAiKey(config.providerId, effectiveAIBaseUrl(config), config.type).catch((error: unknown) => {
      logger.warn(`[AiConfig] could not read the saved key for ${config.providerId}: ${failureCause(error)}`);
      return { status: 'unavailable' } as const;
    });
    if (saved.status === 'found') prepared = { ...config, apiKey: saved.key };
    else if (saved.status === 'none') logger.info(`[AiConfig] no saved key for ${config.providerId}; requests go unauthenticated, as configured`);
    else {
      // A key IS saved (or may be: the vault could not be read) and may not go
      // here. Sending without it would still send the mail, so nothing is sent.
      // Only the user can say which address the key belongs to: the callers
      // put this on the "AI inactive / Fix" banner, which asks them to enter it.
      const reason: AIKeyRefusal = saved.status === 'origin-mismatch' ? 'key-origin-mismatch'
        : saved.status === 'reentry-required' ? 'key-reentry-required' : 'key-unavailable';
      logger.warn(`[AiConfig] refused the ${config.type} provider ${config.providerId}: ${reason}; nothing is sent`);
      throw new AIEndpointRefusedError(reason, KEY_REFUSALS[reason]);
    }
  }
  return attachOAuthBearer(prepared as Parameters<typeof attachOAuthBearer>[0]) as C;
}
