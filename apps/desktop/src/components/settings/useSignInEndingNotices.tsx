/**
 * What the user still needs to hear after a removal ended, or tried to end, an
 * OAuth sign-in (CASA I-6, 2.2.1): nothing once it ended (or a mailbox keeps
 * it, or the provider cannot revoke), a notice when Google or Sarv did not
 * confirm, and the "still active" notice with its "End sign-in" when main could
 * not read the account list ('unchecked').
 *
 * The one copy of that for both places a sign-in ends from Settings: Accounts
 * (a removed mailbox) and AI providers (the last AI provider on a Sarv
 * sign-in), so the two cannot drift.
 */
import { useState, type ReactNode } from 'react';

import type { AccountRevocation } from '../../../electron/services/account-revocation';
import type { SignInProviderId } from '../../services/ai-service';

import { OAUTH_PROVIDER_LABELS, RevokeFailedNotice, revokeFailureWorthNoticing, SignInStillActiveNotice } from './AccountRemovalNotes';

/** A sign-in a removal ended, or tried to end. */
export interface EndedSignIn {
  email: string;
  provider: SignInProviderId;
  /** What was removed, when it is not the account itself (an AI provider). */
  removed?: string;
}

/**
 * `endAgain` is the notice's "End sign-in": ask main again, answering what it
 * said, or null when nothing was asked (the sign-in is in use again).
 * `report` takes the outcome of a removal; `notices` renders what to say.
 */
export function useSignInEndingNotices(endAgain: (signIn: EndedSignIn) => Promise<AccountRevocation | null>): {
  report: (signIn: EndedSignIn, revocation: AccountRevocation | null | undefined) => void;
  notices: ReactNode;
} {
  const [revokeFailed, setRevokeFailed] = useState<(EndedSignIn & { provider: 'gmail' | 'sarv' }) | null>(null);
  const [stillActive, setStillActive] = useState<(EndedSignIn & { retrying: boolean }) | null>(null);

  const report = (signIn: EndedSignIn, revocation: AccountRevocation | null | undefined) => {
    setStillActive(revocation === 'unchecked' ? { ...signIn, retrying: false } : null);
    const { provider } = signIn;
    if (revocation === 'failed' && revokeFailureWorthNoticing(provider)) setRevokeFailed({ ...signIn, provider });
  };

  const retry = async () => {
    if (!stillActive || stillActive.retrying) return;
    const signIn: EndedSignIn = { email: stillActive.email, provider: stillActive.provider, removed: stillActive.removed };
    setStillActive({ ...signIn, retrying: true });
    report(signIn, await endAgain(signIn));
  };

  const notices = (
    <>
      {revokeFailed && (
        <RevokeFailedNotice
          email={revokeFailed.email}
          provider={revokeFailed.provider}
          removed={revokeFailed.removed}
          onDismiss={() => setRevokeFailed(null)}
        />
      )}
      {stillActive && (
        <SignInStillActiveNotice
          removed={stillActive.removed ?? stillActive.email}
          providerName={OAUTH_PROVIDER_LABELS[stillActive.provider] ?? stillActive.provider}
          retrying={stillActive.retrying}
          onRetry={() => { void retry(); }}
          onDismiss={() => setStillActive(null)}
        />
      )}
    </>
  );
  return { report, notices };
}
