import type { EmailStore } from '../store/types';
import type { InboxAssistantDraft } from '../types/inbox-assistant';

import { textToParagraphsHtml } from './saved-draft-content';

/** Open a reviewable draft through the same composer used by Mail. */
export function openInboxAssistantDraft(
  draft: InboxAssistantDraft,
  store: Pick<EmailStore, 'accounts' | 'compose' | 'editDraftInComposer'>,
): void {
  if (store.compose.isOpen) throw new Error('Close the current email draft before opening another.');
  if (!store.accounts.some(account => account.id === draft.accountId)) throw new Error('The sending account is no longer connected.');
  store.editDraftInComposer({
    accountId: draft.accountId,
    to: draft.to.join(', '), cc: draft.cc.join(', '), subject: draft.subject,
    htmlContent: textToParagraphsHtml(draft.body),
    attachments: [],
    ...(draft.calendarAvailability ? { calendarAvailability: draft.calendarAvailability } : {}),
  });
}
