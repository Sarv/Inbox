import { AlertTriangle, LogIn, RefreshCw, Settings, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useReauthSessions } from '../hooks/useReauthSessions';
import { useSignInAgain } from '../hooks/useSignInAgain';
import { useEmailStore } from '../store/email-store';
import { browserSignInOf, PASSWORD_REJECTED, SIGN_IN_AGAIN } from '../utils/background-security';
import { findReauthSession } from '../utils/reauth-sessions';

import { BannerBar } from './BannerBar';

const PRIMARY = 'flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-destructive/15 hover:bg-destructive/25 font-medium transition-colors flex-shrink-0';
const SECONDARY = 'flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-destructive/15 font-medium transition-colors flex-shrink-0';

/**
 * Non-blocking banner shown when the ACTIVE account's IMAP login was rejected
 * (needsReauth). Deliberately NOT a full-screen dialog: the local mailbox stays
 * readable, other accounts stay switchable, and the user fixes credentials on
 * their own time — new mail simply won't sync until they do.
 *
 * "Reconnect" opens the on-demand ConnectionDialog to re-enter the password;
 * "Account settings" deep-links to Settings → Accounts. An account that signs
 * in through the browser has no password to enter: it gets that sign-in. When
 * its session itself has expired, OAuthSessionBanner already asks for exactly
 * that, and this one stays away: one account, one banner.
 */
export function ReauthBanner({ onReconnect, onFix }: { onReconnect: () => void; onFix: () => void }) {
  const needsReauth = useEmailStore((s) => s.needsReauth);
  const connected = useEmailStore((s) => s.connected);
  const activeAccountId = useEmailStore((s) => s.activeAccountId);
  const accounts = useEmailStore((s) => s.accounts);
  const expiredSessions = useReauthSessions();
  const { pending, problem, signInAgain, cancel } = useSignInAgain();
  const [dismissed, setDismissed] = useState(false);

  // A successful reconnect clears needsReauth; reset dismissed so a FUTURE
  // rejection shows the banner again, and so does another account's.
  useEffect(() => { if (!needsReauth || connected) setDismissed(false); }, [needsReauth, connected]);
  useEffect(() => { setDismissed(false); }, [activeAccountId]);

  if (!needsReauth || connected || dismissed) return null;

  const account = accounts.find((a) => a.id === activeAccountId);
  const label = account?.email || 'this account';
  const provider = browserSignInOf(account);
  if (account && provider && findReauthSession(expiredSessions, { provider, email: account.email })) return null;

  return (
    <BannerBar
      tone="danger"
      icon={<AlertTriangle className="h-4 w-4" />}
      dismissTitle="Dismiss (account stays unsynced until reconnected)"
      onDismiss={() => setDismissed(true)}
      actions={
        <>
          {account && provider ? (
            <button onClick={() => void signInAgain({ id: account.id, email: account.email, provider })} className={PRIMARY}>
              <LogIn className="h-3.5 w-3.5" />
              {pending ? 'Opening…' : SIGN_IN_AGAIN}
            </button>
          ) : (
            <button onClick={onReconnect} className={PRIMARY}>
              <RefreshCw className="h-3.5 w-3.5" />
              Reconnect
            </button>
          )}
          {provider && pending && (
            <button onClick={cancel} aria-label="Cancel sign-in" className={SECONDARY}>
              <XCircle className="h-3.5 w-3.5" />
              Cancel
            </button>
          )}
          <button onClick={onFix} className={SECONDARY}>
            <Settings className="h-3.5 w-3.5" />
            Account settings
          </button>
        </>
      }
    >
      <span className="font-semibold">{provider ? `${SIGN_IN_AGAIN} to ${label}.` : `${PASSWORD_REJECTED} for ${label}.`}</span>{' '}
      <span className="opacity-90">
        {problem ?? (provider
          ? "The mail server did not accept the saved sign-in, so new mail won't sync. Your existing mail is still available."
          : "New mail won't sync until you reconnect with the current password. Your existing mail is still available.")}
      </span>
    </BannerBar>
  );
}
