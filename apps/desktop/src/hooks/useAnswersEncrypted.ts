import { useRef } from 'react';

import { useEmailStore } from '../store/email-store';
import { answersEncryptedConversation } from '../utils/reply-source';

/**
 * Whether the message being answered or forwarded belongs to an encrypted
 * conversation (answersEncryptedConversation), so the composer starts with
 * encryption on. It stays so while the composer is open: a popup outlives the
 * conversation in the reading pane, and must not fall back to plain text when
 * another one is opened.
 */
export function useAnswersEncrypted(answered: Parameters<typeof answersEncryptedConversation>[0] | null | undefined): boolean {
  const seen = useRef(false);
  const now = useEmailStore((state) => !!answered && answersEncryptedConversation(answered, state.threadEmails));
  seen.current ||= now;
  return seen.current;
}
