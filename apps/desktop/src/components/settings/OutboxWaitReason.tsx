import { useState } from 'react';

import { useEmailStore } from '../../store/email-store';
import { effectiveSmtpConfig } from '../../store/helpers';

/**
 * Why a message is still in the Outbox: what its last try said, or, for an
 * account that has no sending settings at all, that they are missing and the
 * way to add them. "Not connected, it will be sent once it is" was a promise
 * nothing could keep there.
 */
export function OutboxWaitReason({ accountId, lastError, failed, nextTry = null }: {
  accountId: string | null;
  lastError: string | null;
  /** The queue has given up on it: what the last try said is the reason, whatever is set up now. */
  failed: boolean;
  /** When it is tried again. Not said without sending settings, where no try can succeed. */
  nextTry?: string | null;
}) {
  const account = useEmailStore((s) => s.accounts.find((row) => row.id === (accountId ?? s.activeAccountId)));
  const selectAccount = useEmailStore((s) => s.selectAccount);
  const [refused, setRefused] = useState(false);

  // The setup dialog is always the active account's, so its account is opened first.
  const setUpSending = async (id: string) => {
    setRefused(false);
    if (useEmailStore.getState().activeAccountId !== id) {
      await selectAccount(id).catch(() => false);
      if (useEmailStore.getState().activeAccountId !== id) { setRefused(true); return; }
    }
    document.dispatchEvent(new CustomEvent('sarvinbox:open-smtp-setup'));
  };

  if (account && !failed && !effectiveSmtpConfig(account)) {
    return (
      <p className="mt-1 text-xs text-destructive">
        Sending is not set up for this account.{' '}
        <button type="button" onClick={() => void setUpSending(account.id)} className="font-medium text-primary hover:underline">Set up sending</button>
        {refused && <span role="alert"> This mailbox could not be opened right now. Try again in a moment.</span>}
      </p>
    );
  }
  return (
    <>
      {lastError && <p className="text-xs text-destructive mt-1 break-words">{lastError}</p>}
      {nextTry && <p className="text-xs text-muted-foreground mt-1">{nextTry}</p>}
    </>
  );
}
