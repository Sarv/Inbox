/**
 * The "Alice .. Bob (3)" line above an opened conversation.
 *
 * Pure and separate from `EmailDetail` because the COUNT in it is a correctness
 * question, not a layout one: the list row's "(N)" is a `COUNT(*)` of the
 * thread's rows in SQLite, while the detail pane renders the
 * duplicate-COLLAPSED list (see `collapseDuplicateMessages`). Building the label
 * from the rows it renders made the two disagree — the list promised (3), the
 * opened thread said (2) — which reads as mail that quietly went missing. The
 * fold is render-only, so the label counts every real copy and the `N copies`
 * badge on the folded row accounts for the shorter card list.
 */
export interface ThreadHeaderSender {
  date: number;
  fromName?: string | null;
  fromAddress?: string | null;
  subject?: string | null;
}

/** "Fwd:" and what other mail programs write for it (German, Spanish, French, Portuguese, Dutch). */
const FORWARD_PREFIX = /^\s*(?:fwd?|wg|rv|tr|enc|doorst)\s*(?:\[\d+\]\s*)?:/i;

/** The sender's display name, falling back to the local part of their address. */
function senderLabel(email: ThreadHeaderSender | undefined): string {
  return email?.fromName || email?.fromAddress?.split('@')[0] || '';
}

/**
 * @param visibleEmails the messages actually rendered as cards — the collapsed
 *   list, which is what names the first and last participant on screen.
 * @param totalMessageCount every real message in the conversation, copies
 *   included. This is the number shown, so it matches the list row.
 */
export function threadHeaderLabel(
  visibleEmails: ThreadHeaderSender[],
  totalMessageCount: number,
): string {
  const sorted = [...visibleEmails].sort((a, b) => a.date - b.date);
  const first = senderLabel(sorted[0]);
  const last = senderLabel(sorted[sorted.length - 1]);

  // One message whose body holds the rest of the conversation: a chain somebody
  // forwarded, or an ordinary reply with the earlier mail quoted under it. Its
  // subject tells them apart; "(1)" would deny the messages the body shows.
  if (visibleEmails.length === 1 && totalMessageCount <= 1) {
    return FORWARD_PREFIX.test(sorted[0]!.subject || '') ? `${first} forwarded a conversation` : first;
  }

  return `${first === last ? first : `${first} .. ${last}`} (${totalMessageCount})`;
}
