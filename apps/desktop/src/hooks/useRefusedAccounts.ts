import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useEmailStore } from '../store/email-store';
import { browserSignInOf, refusedAccounts, signInRefusalLabel, type RefusedBackgroundAccount } from '../utils/background-security';

/**
 * The accounts whose connection their server refused, by id: the ones not on
 * screen (marked by their background sync) and the one that is, while its own
 * sign-in stands refused. One answer for the account switcher and Settings →
 * Accounts, so the two never disagree about an account.
 */
export function useRefusedAccounts(): ReadonlyMap<string, RefusedBackgroundAccount> {
  const { accounts, activeAccountId, marks, activeRefused } = useEmailStore(
    useShallow((s) => ({
      accounts: s.accounts,
      activeAccountId: s.activeAccountId,
      marks: s.backgroundSecurityRefusals,
      activeRefused: s.needsReauth && !s.connected,
    })),
  );
  return useMemo(() => refusedAccounts(accounts, activeAccountId, marks, activeRefused), [accounts, activeAccountId, marks, activeRefused]);
}

/** What is wrong with the sign-in of the account on screen ('Password rejected', 'Sign in again'), or null. */
export function useActiveSignInRefusal(): string | null {
  return useEmailStore((s) => (s.needsReauth && !s.connected
    ? signInRefusalLabel({ code: 'AUTH_REFUSED', provider: browserSignInOf(s.accounts.find((a) => a.id === s.activeAccountId)) })
    : null));
}
