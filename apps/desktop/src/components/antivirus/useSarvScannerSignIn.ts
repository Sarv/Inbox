import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { useCallback, useEffect, useRef, useState } from 'react';

export const SARV_SCANNER_EXTENSION_ID = 'clamav-scan';
export const SARV_SCANNER_ORIGIN = 'https://av.sarv.com';

export type SarvScannerSignInBusy = 'connecting' | 'saving' | null;

export interface SarvScannerSignIn {
  /** Set once the browser sign-in came back and the scanner's terms are ready to review. */
  challenge: string | null;
  consent: boolean;
  setConsent(value: boolean): void;
  busy: SarvScannerSignInBusy;
  error: string;
  /** Open the browser sign-in for this mailbox. Answers the scanner's setup (its terms), or null. */
  connect(): Promise<AntivirusSetupStatus | null>;
  /** After consent: create the scanning credential and turn scanning on. Answers the saved setup, or null. */
  enable(): Promise<AntivirusSetupStatus | null>;
  /** Stop a sign-in in progress, saying so. */
  cancel(): void;
  /** Forget this sign-in (another mailbox, leaving the screen). */
  reset(): void;
}

/**
 * The Sarv scanner sign-in for one mailbox: browser OAuth, then the scanner's
 * privacy terms, then consent, then on. The one flow behind onboarding's
 * antivirus step and Security → Antivirus, so the two cannot drift apart.
 *
 * Every answer is checked against the mailbox it was asked for, and a reply
 * that arrives after the user moved on (another mailbox, cancel, leaving the
 * screen) is dropped. `skippable` is onboarding, whose messages offer to skip;
 * the Security tab has nothing to skip to.
 */
export function useSarvScannerSignIn(accountId: string | null, { skippable = false }: { skippable?: boolean } = {}): SarvScannerSignIn {
  const retry = skippable ? 'Retry or skip for now.' : 'Try again.';
  const retrySignIn = skippable ? 'Retry sign-in or skip for now.' : 'Sign in again.';
  const api = window.electronAPI?.antivirus;
  const [challenge, setChallenge] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<SarvScannerSignInBusy>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; void api?.cancelSarvOAuth?.().catch(() => {}); };
  }, [api]);

  const reset = useCallback(() => {
    generation.current += 1;
    setChallenge(null); setConsent(false); setBusy(null); setError('');
    void api?.cancelSarvOAuth?.().catch(() => {});
  }, [api]);

  // A sign-in belongs to the mailbox it was started for.
  useEffect(() => reset, [accountId, reset]);

  const live = (current: number) => current === generation.current && mounted.current;

  const connect = async (): Promise<AntivirusSetupStatus | null> => {
    if (!api?.connectSarvOAuth || busy || !accountId) return null;
    const current = ++generation.current;
    setBusy('connecting'); setChallenge(null); setConsent(false); setError('');
    try {
      const response = await api.connectSarvOAuth(accountId);
      if (!live(current)) return null;
      if (!response.success || !response.data) throw new Error(response.error || `Scanner sign-in failed. ${retry}`);
      if (response.data.setup.endpoint !== SARV_SCANNER_ORIGIN || !response.data.setup.accounts?.some(account => account.id === accountId)) {
        throw new Error(`Scanner access does not match this mailbox. ${retry}`);
      }
      setChallenge(response.data.challenge);
      return response.data.setup;
    } catch (failure) {
      if (live(current)) setError(failure instanceof Error ? failure.message : `Scanner sign-in failed. ${retry}`);
      return null;
    } finally {
      if (live(current)) setBusy(null);
    }
  };

  const enable = async (): Promise<AntivirusSetupStatus | null> => {
    if (!api?.completeSarvOAuth || busy || !challenge || !accountId || !consent) return null;
    const current = ++generation.current;
    setBusy('saving'); setError('');
    try {
      const response = await api.completeSarvOAuth({ challenge, accountId, attachmentConsent: true });
      if (!live(current)) return null;
      if (!response.success || !response.data) throw new Error(response.error || `Could not enable antivirus. ${retrySignIn}`);
      if (!response.data.configured || !response.data.enabled || !response.data.allowedAccountIds.includes(accountId)) {
        throw new Error(`Antivirus was not enabled for this mailbox. ${retrySignIn}`);
      }
      setChallenge(null); setConsent(false);
      return response.data;
    } catch (failure) {
      if (live(current)) {
        // A failed save spends the sign-in: the next try starts from the browser.
        setChallenge(null); setConsent(false);
        setError(failure instanceof Error ? failure.message : `Could not enable antivirus. ${retrySignIn}`);
      }
      return null;
    } finally {
      if (live(current)) setBusy(null);
    }
  };

  const cancel = () => {
    reset();
    setError(`Antivirus sign-in was cancelled. ${skippable ? 'You can retry or skip for now.' : 'You can sign in again.'}`);
  };

  return { challenge, consent, setConsent, busy, error, connect, enable, cancel, reset };
}
