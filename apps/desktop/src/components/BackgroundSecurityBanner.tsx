import { KeyRound, LogIn, Settings, ShieldAlert, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useReauthSessions } from '../hooks/useReauthSessions';
import { useSignInAgain } from '../hooks/useSignInAgain';
import { useEmailStore } from '../store/email-store';
import { describeRefusedBackgroundAccounts, refusedBackgroundAccounts } from '../utils/background-security';
import { findReauthSession } from '../utils/reauth-sessions';

import { BannerBar } from './BannerBar';

/**
 * Non-blocking notice for an account NOT on screen that its server refused: its
 * background sync was stopped before any credential was sent (its server
 * presents a certificate it has not approved, would not encrypt a STARTTLS
 * session, or is a remote server the account is set to reach without
 * encryption, CASA M-5 / 4.1.2), or the server did not accept its sign-in (a
 * password changed elsewhere). ConnectionSecurityBanner and ReauthBanner speak
 * for the account on screen; without this, the other account just stopped
 * receiving mail, its unread badge frozen, until the user happened to switch
 * to it.
 *
 * Names the account and links to Settings → Accounts, where opening it shows
 * its own banner, its password and its connection security. One that signs in
 * through the browser gets that sign-in here instead of a password form, unless
 * OAuthSessionBanner already asks for it. Dismissing hides it until another
 * account is refused; the account switcher keeps marking each one.
 */
export function BackgroundSecurityBanner({ onFix }: { onFix: () => void }) {
  const { accounts, activeAccountId, marks } = useEmailStore(
    useShallow((s) => ({ accounts: s.accounts, activeAccountId: s.activeAccountId, marks: s.backgroundSecurityRefusals })),
  );
  const expiredSessions = useReauthSessions();
  const { pending, problem, signInAgain, cancel } = useSignInAgain();
  const [dismissedIds, setDismissedIds] = useState<readonly string[]>([]);
  const refused = refusedBackgroundAccounts(accounts, activeAccountId, marks)
    .filter((account) => !(account.provider && findReauthSession(expiredSessions, { provider: account.provider, email: account.email })));

  // An account that works again and is refused later is news: forget that it was dismissed.
  const refusedIds = refused.map((account) => account.id).join('\n');
  useEffect(() => {
    setDismissedIds((ids) => {
      const still = ids.filter((id) => refusedIds.split('\n').includes(id));
      return still.length === ids.length ? ids : still;
    });
  }, [refusedIds]);

  if (refused.length === 0 || refused.every((account) => dismissedIds.includes(account.id))) return null;

  const only = refused.length === 1 ? refused[0] : undefined;
  const signsInThroughBrowser = only?.code === 'AUTH_REFUSED' ? only.provider : undefined;

  return (
    <BannerBar
      tone="danger"
      icon={refused.some((account) => account.code === 'AUTH_REFUSED') ? <KeyRound className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />}
      dismissTitle="Dismiss (the account stays unsynced until it can connect)"
      onDismiss={() => setDismissedIds(refused.map((account) => account.id))}
      actions={
        <>
          {only && signsInThroughBrowser && (
            <button
              onClick={() => void signInAgain({ id: only.id, email: only.email, provider: signsInThroughBrowser })}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-destructive/15 hover:bg-destructive/25 font-medium transition-colors flex-shrink-0"
            >
              <LogIn className="h-3.5 w-3.5" />
              {pending ? 'Opening…' : 'Sign in again'}
            </button>
          )}
          {only && signsInThroughBrowser && pending && (
            <button
              onClick={cancel}
              aria-label="Cancel sign-in"
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-destructive/15 font-medium transition-colors flex-shrink-0"
            >
              <XCircle className="h-3.5 w-3.5" />
              Cancel
            </button>
          )}
          <button
            onClick={onFix}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-destructive/15 font-medium transition-colors flex-shrink-0"
          >
            <Settings className="h-3.5 w-3.5" />
            Account settings
          </button>
        </>
      }
    >
      <span className="font-semibold">{describeRefusedBackgroundAccounts(refused)}</span>{' '}
      <span className="opacity-90">{problem ?? `${refused.length === 1 ? 'Its' : 'Their'} existing mail is still available.`}</span>
    </BannerBar>
  );
}
