import { UserPlus } from 'lucide-react';
import { useState } from 'react';

import { ADD_AGAIN, openAddAccount } from '../store/accounts-to-add';
import { useEmailStore } from '../store/email-store';

import { BannerBar } from './BannerBar';

/**
 * Says that accounts are gone from the app after its saved data was restored or
 * started anew (store/accounts-to-add.ts), and what brings them back. Nothing
 * else on the Mail screen would: the other accounts work, and the missing one's
 * mail just does not arrive. Dismissed, it is back at the next start, while the
 * account switcher and Settings → Accounts go on listing them.
 */
export function AccountsToAddBanner() {
  const accounts = useEmailStore((s) => s.accountsToAdd);
  const [dismissedIds, setDismissedIds] = useState<readonly string[]>([]);
  if (!accounts?.length || accounts.every((account) => dismissedIds.includes(account.id))) return null;

  const only = accounts.length === 1 ? accounts[0] : undefined;
  return (
    <BannerBar
      tone="warning"
      icon={<UserPlus className="h-4 w-4" />}
      dismissTitle="Dismiss (Settings, Accounts goes on listing them)"
      onDismiss={() => setDismissedIds(accounts.map((account) => account.id))}
      actions={only ? (
        <button
          type="button"
          onClick={() => openAddAccount(only.id)}
          className="px-2.5 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 font-medium transition-colors flex-shrink-0"
        >
          {ADD_AGAIN}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => document.dispatchEvent(new CustomEvent('sarvinbox:open-settings', { detail: { tab: 'accounts' } }))}
          className="px-2.5 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 font-medium transition-colors flex-shrink-0"
        >
          Add them again
        </button>
      )}
    >
      <span className="font-semibold">{accounts.map((account) => account.email).join(', ')}</span>{' '}
      <span className="opacity-90">
        {only ? 'is' : 'are'} no longer set up in Sarv Inbox. Add {only ? 'it' : 'them'} again to receive and send mail; {only ? 'its' : 'their'} mail on this computer comes back.
      </span>
    </BannerBar>
  );
}
