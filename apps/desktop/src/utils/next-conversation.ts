import type { EmailThread } from './thread-utils';

type Row = Pick<EmailThread, 'threadId' | 'emails'>;

/**
 * The conversation to stand on once `removed` have left the list: the one after
 * the removed conversation the user was on (`anchorId`), or after the last
 * removed one when they were on none of them. At the end of the list it is the
 * one before, unless `forwardOnly`.
 *
 * A conversation leaves as soon as ONE of its messages does: the Sent copies
 * and drafts an archive leaves alone are not a row of their own, and landing
 * on them would put the next key press on mail the user thinks is gone.
 */
export function nextConversation<T extends Row>(
  threads: readonly T[],
  removed: ReadonlySet<string>,
  anchorId?: string | null,
  { forwardOnly = false }: { forwardOnly?: boolean } = {},
): T | null {
  const leaves = threads.map((thread) => thread.emails.some((email) => removed.has(email.id)));
  const anchor = threads.findIndex((thread, i) => leaves[i] && thread.emails.some((email) => email.id === anchorId));
  const from = anchor >= 0 ? anchor : leaves.lastIndexOf(true);
  if (from < 0) return null;
  for (let i = from + 1; i < threads.length; i++) if (!leaves[i]) return threads[i];
  if (forwardOnly) return null;
  for (let i = from - 1; i >= 0; i--) if (!leaves[i]) return threads[i];
  return null;
}
