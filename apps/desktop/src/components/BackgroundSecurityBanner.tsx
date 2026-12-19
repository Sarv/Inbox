import { Settings, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useEmailStore } from '../store/email-store';
import { describeRefusedBackgroundAccounts, refusedBackgroundAccounts } from '../utils/background-security';

import { BannerBar } from './BannerBar';

/**
 * Non-blocking notice for an account NOT on screen whose background sync was
 * refused before any credential was sent: its server presents a certificate
 * it has not approved, would not encrypt a STARTTLS session, or is a remote
 * server the account is set to reach without encryption (CASA M-5 / 4.1.2).
 * ConnectionSecurityBanner speaks for the account on screen; without this, the
 * other account just stopped receiving mail, its unread badge frozen, until
 * the user happened to switch to it.
 *
 * Names the account and links to Settings → Accounts, where opening it shows
 * its own banner and its connection security. Dismissing hides it until
 * another account is refused; the account switcher keeps marking each one.
 */
export function BackgroundSecurityBanner({ onFix }: { onFix: () => void }) {
  const { accounts, activeAccountId, marks } = useEmailStore(
    useShallow((s) => ({ accounts: s.accounts, activeAccountId: s.activeAccountId, marks: s.backgroundSecurityRefusals })),
  );
  const [dismissedIds, setDismissedIds] = useState<readonly string[]>([]);
  const refused = refusedBackgroundAccounts(accounts, activeAccountId, marks);

  if (refused.length === 0 || refused.every((account) => dismissedIds.includes(account.id))) return null;

  return (
    <BannerBar
      tone="danger"
      icon={<ShieldAlert className="h-4 w-4" />}
      dismissTitle="Dismiss (the account stays unsynced until it can connect securely)"
      onDismiss={() => setDismissedIds(refused.map((account) => account.id))}
      actions={
        <button
          onClick={onFix}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-destructive/15 font-medium transition-colors flex-shrink-0"
        >
          <Settings className="h-3.5 w-3.5" />
          Account settings
        </button>
      }
    >
      <span className="font-semibold">{describeRefusedBackgroundAccounts(refused)}</span>{' '}
      <span className="opacity-90">{refused.length === 1 ? 'Its' : 'Their'} existing mail is still available.</span>
    </BannerBar>
  );
}
