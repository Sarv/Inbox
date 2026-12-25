import type { EmailRecord } from '@sarvinbox/core';
import { compareConversationOrder } from '@sarvinbox/core/conversation-membership';
import { Lock } from 'lucide-react';

import { isOptimisticSentId, type JustSent } from '../../utils/optimistic-sent';

import { JustSentEncrypted, PgpMessageView } from './PgpMessageView';

/**
 * The encrypted message the chat opens by itself: the newest, which the list
 * view opens too. Not one sent a moment ago, whose text is in its bubble:
 * answering would close the message that was being read.
 */
export function newestEncryptedId(emails: readonly EmailRecord[]): string | null {
  return emails.filter((email) => email.pgpStatus === 'encrypted' && !isOptimisticSentId(email.id)).sort(compareConversationOrder).at(-1)?.id ?? null;
}

/**
 * An OpenPGP message in its chat bubble. The bubble's own text is only the
 * stored placeholder, so the message is opened under it, on paper of its own:
 * the bubble may be a coloured one.
 *
 * Opened on request, except the newest. Each message is fetched and decrypted on
 * its own, and a locked key would put a passphrase form in every bubble.
 *
 * One sent a moment ago has its text in the bubble itself; only its mark and
 * its files are missing there.
 */
export function ChatPgpMessage({ email, paneAccountId, open, onOpen }: {
  email: EmailRecord & JustSent;
  paneAccountId: string | null;
  open: boolean;
  onOpen: () => void;
}) {
  if (email.pgpStatus !== 'encrypted') return null;
  if (isOptimisticSentId(email.id)) {
    return (
      <div className="mt-1.5 w-fit max-w-full rounded-md border border-border bg-card p-1.5 text-foreground">
        <JustSentEncrypted sentFiles={email.sentFiles} />
      </div>
    );
  }
  if (!open) {
    return (
      <button
        type="button"
        onClick={onOpen}
        className="mt-1.5 inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
      >
        <Lock className="h-3.5 w-3.5" />
        Show message
      </button>
    );
  }
  return (
    <div className="mt-1.5 w-[32rem] max-w-full rounded-md border border-border bg-card p-3 text-foreground">
      <PgpMessageView email={email} paneAccountId={paneAccountId}>{null}</PgpMessageView>
    </div>
  );
}
