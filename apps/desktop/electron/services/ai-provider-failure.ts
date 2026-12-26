/**
 * What the user reads when a request got no usable answer from the AI provider. The
 * general sentences (`publicFailure`) speak of "the server" and the internet, which for
 * a model on this computer, or a provider that is down, sends the user the wrong way.
 */
import { AI_ON_THIS_COMPUTER_UNREACHABLE, classifyAIError, isAIOnThisComputer } from '@sarvinbox/core';

/** The errors of calls to the AI provider, told apart from those of a mailbox or a calendar, with the address called. */
const providerErrors = new WeakMap<object, string | undefined>();

/** Note, where the provider is called, that `error` came from that call to `address`. The error itself stays as it is. */
export function noteAIProviderError(error: unknown, address?: string): void {
  if (typeof error === 'object' && error !== null) providerErrors.set(error, address);
}

export const isAIProviderError = (error: unknown): boolean => typeof error === 'object' && error !== null && providerErrors.has(error);

/**
 * A fixed sentence that names the AI provider, never the error's own words nor its address
 * (by default the one the error was noted with). Null: not recognised.
 */
export function aiProviderFailureSentence(error: unknown, address?: string): string | null {
  const called = address ?? (isAIProviderError(error) ? providerErrors.get(error as object) : undefined);
  const { kind, reason } = classifyAIError(error);
  if (kind === 'unknown') return null;
  if (kind !== 'network') return reason;
  return isAIOnThisComputer(called) ? AI_ON_THIS_COMPUTER_UNREACHABLE : `${reason} Check your connection and try again.`;
}
