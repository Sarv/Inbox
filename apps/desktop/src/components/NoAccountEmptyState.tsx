import { Mail, Plus, UserPlus } from 'lucide-react';

import { ADD_AGAIN, openAddAccount } from '../store/accounts-to-add';
import { useEmailStore } from '../store/email-store';

/**
 * Shown where a page needs an account and there is none (e.g. the user removed
 * their last one): the mailbox area, Contacts. Replaces the old blocking
 * "Connect to IMAP" dialog: it's non-blocking (the sidebar + Settings stay
 * reachable) and offers the 3-step add-account wizard directly. Accounts the
 * app lost (store/accounts-to-add.ts) are listed by name, each with its own form.
 */
export function NoAccountEmptyState({ purpose = 'Add a mailbox to start reading and sending mail.' }: { /** What an account is needed for on this page. */ purpose?: string }) {
  const accountsToAdd = useEmailStore((s) => s.accountsToAdd);
  return (
    <div className="flex-1 flex items-center justify-center bg-background p-8">
      <div className="text-center max-w-sm">
        <Mail className="h-14 w-14 mx-auto mb-4 text-muted-foreground opacity-30" />
        <h2 className="text-lg font-semibold mb-1">No account connected</h2>
        <p className="text-sm text-muted-foreground mb-5">
          {purpose}
        </p>
        {accountsToAdd?.map((account) => (
          <button
            key={account.id}
            type="button"
            onClick={() => openAddAccount(account.id)}
            className="w-full mb-2 flex items-center gap-2 px-3 py-2 text-sm text-left border border-border rounded-md hover:bg-accent transition-colors"
          >
            <UserPlus className="h-4 w-4 shrink-0 text-primary" />
            <span className="flex-1 min-w-0">
              <span className="block truncate">{account.email}</span>
              <span className="block text-[11px] text-muted-foreground">{ADD_AGAIN}</span>
            </span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => openAddAccount()}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors"
        >
          <Plus className="h-4 w-4" /> Add account
        </button>
        <p className="text-xs text-muted-foreground mt-4">
          You can also manage accounts in Settings → Accounts.
        </p>
      </div>
    </div>
  );
}
