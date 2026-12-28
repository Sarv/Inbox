import { useState } from 'react';

import { useEmailStore } from '../store/email-store';
import { listsAllInboxes } from '../store/inbox-scope';
import type { StoredAccount } from '../store/types';

interface SendingAccountInput {
  /** The answered/forwarded mail's own account, when its row carries one
   *  (merged All Inboxes rows do; rows loaded through a thread don't). */
  emailAccountId?: string;
  /** The account of the mail opened from All Inboxes; null for a normal
   *  account-inbox open. */
  viewAccountId: string | null;
  activeAccountId: string | null;
  isUnifiedView: boolean;
  accounts: StoredAccount[];
}

/**
 * Which account an inline reply/forward goes out from, and whether to say so.
 *
 *  - `accountId` — the mail's owner, so the message is sent (and drafted) from
 *    the mailbox it was received in; undefined = the active account.
 *  - `fromAccount` — set only in All Inboxes when that owner is NOT the active
 *    account: the one case the user could send from the wrong mailbox without
 *    noticing, so the composer shows a From bar.
 *  - `sendingEmail` — that account's address (the active one's when
 *    `accountId` is undefined); what OpenPGP looks the sender's key up by.
 */
export function resolveInlineSendingAccount(input: SendingAccountInput): {
  accountId: string | undefined;
  fromAccount: StoredAccount | null;
  sendingEmail: string | undefined;
} {
  const accountId = input.emailAccountId ?? input.viewAccountId ?? undefined;
  const fromAccount = input.isUnifiedView && accountId && accountId !== input.activeAccountId
    ? input.accounts.find((a) => a.id === accountId) ?? null
    : null;
  const sendingId = accountId ?? input.activeAccountId;
  const sendingEmail = input.accounts.find((a) => a.id === sendingId)?.email;
  return { accountId, fromAccount, sendingEmail };
}

/**
 * {@link resolveInlineSendingAccount} over the live store, with the account
 * fixed when the composer opens. Without that a reply in the ordinary inbox
 * named no account ("the active one"), and switching account closed it with its
 * text saved into, or sent from, the mailbox switched to.
 */
export function useInlineSendingAccount(email: { accountId?: string } | null | undefined) {
  const accounts = useEmailStore((s) => s.accounts);
  const activeAccountId = useEmailStore((s) => s.activeAccountId);
  const viewAccountId = useEmailStore((s) => s.viewAccountId);
  const isUnifiedView = useEmailStore(listsAllInboxes);
  const [openedAccountId] = useState(() => viewAccountId ?? activeAccountId);
  return {
    accounts,
    activeAccountId,
    viewAccountId,
    isUnifiedView,
    ...resolveInlineSendingAccount({
      emailAccountId: email?.accountId,
      viewAccountId: openedAccountId,
      activeAccountId,
      isUnifiedView,
      accounts,
    }),
  };
}
