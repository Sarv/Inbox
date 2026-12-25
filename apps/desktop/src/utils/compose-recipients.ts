import { addressOfEntry, formatRecipient, readRecipientText, recipientEntries } from './recipient-text';

/**
 * The addresses a recipient field will actually send to: the committed chips
 * plus whatever is still typed in the box, when it looks like an address.
 * Each address once, order kept. Whether all of it can be sent to is
 * `findSendProblem` (send-check.ts).
 *
 * The one copy of this rule — the composers send with it, and the OpenPGP
 * toggles resolve keys for exactly the same list, so the lock never promises
 * encryption to a set of recipients that differs from the one the mail goes to.
 */
export const mergeRecipientEmails = (committed: string, pending: string): string[] => {
  const { recipients, rest } = readRecipientText(pending);
  const seen = new Set<string>();
  return [
    ...recipientEntries(committed),
    ...recipients.map(({ name, address }) => formatRecipient(name, address)),
    ...recipientEntries(rest).filter((entry) => entry.includes('@')),
  ].filter((entry) => {
    const address = addressOfEntry(entry);
    if (seen.has(address)) return false;
    seen.add(address);
    return true;
  });
};
