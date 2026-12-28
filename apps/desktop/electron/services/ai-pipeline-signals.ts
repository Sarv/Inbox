/**
 * What other parts of the app tell the background pipeline. A module of its own: the
 * pipeline imports half the app, and those who have something to tell must not.
 */

/** Which provider a request went to: its id, or for a sign-in the account behind it. */
export interface AskedProvider {
  providerId?: string;
  oauthProvider?: string;
  oauthEmail?: string;
}

interface PipelineSignals {
  /** The provider answered a request the pipeline did not make. */
  providerAnswered(provider: AskedProvider): void;
  /** The user asked for the waiting mail to be sorted now. */
  sortWaitingMail(): void;
}

let listener: PipelineSignals | null = null;

/** The pipeline, once it runs; null when it stops. */
export function setPipelineSignals(next: PipelineSignals | null): void {
  listener = next;
}

/**
 * A "Process More" run, Polish, a summary: any answer shows that the provider works
 * again, so mail that waits out a failure of it need not wait any longer.
 */
export const tellProviderAnswered = (provider: AskedProvider): void => listener?.providerAnswered(provider);

export const askForWaitingMail = (): void => listener?.sortWaitingMail();

/** Whether two requests went to the same provider. Unknown is never the same. */
export function isSameProvider(a: AskedProvider, b: AskedProvider): boolean {
  if (a.oauthEmail || b.oauthEmail) {
    return !!a.oauthEmail && a.oauthProvider === b.oauthProvider && a.oauthEmail.trim().toLowerCase() === b.oauthEmail?.trim().toLowerCase();
  }
  return !!a.providerId && a.providerId === b.providerId;
}
