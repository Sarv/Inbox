import { Trash2, UserPlus } from 'lucide-react';
import { useState } from 'react';

import { ADD_AGAIN } from '../../store/accounts-to-add';
import { requestConfirm } from '../../store/confirm-service';
import { useEmailStore } from '../../store/email-store';
import type { StoredAccount } from '../../store/types';
import { Tooltip } from '../Tooltip';

/**
 * Settings → Accounts: the accounts the app lost with its saved data
 * (store/accounts-to-add.ts). Each opens the add form filled in for it, or is
 * dropped for good, which deletes the copy of its mail that is still here.
 */
export function AccountsToAdd({ onAddAgain }: { onAddAgain: (account: StoredAccount) => void }) {
  const accounts = useEmailStore((s) => s.accountsToAdd);
  const removeAccountToAdd = useEmailStore((s) => s.removeAccountToAdd);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [notRemovedId, setNotRemovedId] = useState<string | null>(null);

  if (!accounts?.length) return null;

  const remove = async ({ id, email }: StoredAccount) => {
    const agreed = await requestConfirm({
      title: 'Remove this account for good?',
      message: `This deletes the copy of the mail of ${email} on this computer, with its labels, filters and other local data. The mail on its server stays.`,
      confirmLabel: 'Remove',
      cancelLabel: 'Cancel',
    });
    if (!agreed) return;
    setNotRemovedId(null);
    setRemovingId(id);
    await removeAccountToAdd(id).catch(() => setNotRemovedId(id));
    setRemovingId(null);
  };

  return (
    <section aria-label="Accounts to add again" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 space-y-3">
      <div>
        <h3 className="text-sm font-semibold">Accounts to add again</h3>
        <p className="text-sm text-muted-foreground">
          Sarv Inbox lost these accounts when its saved data was restored or started anew. Add them again to go on: their mail on this computer comes back with them.
        </p>
      </div>
      <ul className="space-y-1">
        {accounts.map((account) => (
          <li key={account.id} className="flex items-center gap-2">
            <span className="flex-1 min-w-0">
              <span className="block truncate text-sm">{account.email}</span>
              {notRemovedId === account.id && <span role="alert" className="block text-[11px] text-destructive">The account could not be removed. Try again.</span>}
            </span>
            <button
              type="button"
              onClick={() => onAddAgain(account)}
              disabled={removingId === account.id}
              className="flex items-center gap-1.5 px-2.5 py-1 text-sm rounded-md text-primary hover:bg-primary/10 disabled:opacity-50"
            >
              <UserPlus className="h-4 w-4" /> {ADD_AGAIN}
            </button>
            <Tooltip content="Remove for good" delayMs={40}>
              <button
                type="button"
                onClick={() => void remove(account)}
                disabled={removingId === account.id}
                aria-label={`Remove ${account.email} for good`}
                className="p-1.5 rounded-md text-destructive hover:bg-destructive/10 disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </Tooltip>
          </li>
        ))}
      </ul>
    </section>
  );
}
