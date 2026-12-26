import { useEmailStore } from '../store/email-store';
import { belongsToOpenConversation } from '../store/slices/compose-slice';
import type { EmailStore, RestoreDraft } from '../store/types';

import { openMailScreen } from './open-mail-screen';

/**
 * Whether the reader shows the conversation an inline reply or forward was
 * written in. Its box stands under the message it answers: handed to any other
 * conversation the text was in no box, and nowhere else either.
 */
export function showsConversationOf(state: EmailStore, { replyToEmail, accountId }: RestoreDraft): boolean {
  const { selectedEmailId, threadEmails } = state;
  if (!selectedEmailId || !replyToEmail) return false;
  // Just opened for it: its messages may still be loading.
  if (selectedEmailId === replyToEmail.id) return true;
  return threadEmails.some(({ id }) => id === selectedEmailId)
    && belongsToOpenConversation(state, replyToEmail, accountId ?? state.activeAccountId ?? null);
}

/**
 * A reply or forward came back (Undo, a refused send) and no reader took it, for
 * the user has left its conversation: open that again. The popup needs none.
 */
export function openConversationOf(draft: RestoreDraft | null): void {
  if (!draft?.replyToEmail || draft.isInline === false || useEmailStore.getState().restoreDraft !== draft) return;
  const { replyToEmail: { id, threadId }, accountId } = draft;
  openMailScreen(() => useEmailStore.getState().openThread(id, threadId ?? id, accountId));
}
