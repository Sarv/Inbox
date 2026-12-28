import addressparser from 'nodemailer/lib/addressparser';

import { isValidEmail } from '../utils/validators';

/** One person a message goes to. */
export interface OutgoingRecipient {
  /** The name written beside the address; '' when there is none. */
  name: string;
  address: string;
}

/**
 * Who the To/Cc/Bcc entries of an outgoing message name (`j@x.com`,
 * `Jane Doe <j@x.com>`), and the entries that name nobody who can be mailed.
 *
 * Read with the mail library's own parser, once: the check before a send, the
 * headers, the SMTP envelope and the keys an encrypted message needs then all
 * speak of the same people. The strict RFC 5322 parser (`parseAddresses`) must
 * not decide here. It stops at a name with a dot or a bracket that is not
 * quoted (`J. Doe <j@x.com>`), so a good recipient was refused as invalid, and
 * could have been left out of the encryption without a word.
 */
export function readRecipients(entries: readonly string[]): { recipients: OutgoingRecipient[]; invalid: string[] } {
  const recipients: OutgoingRecipient[] = [];
  const invalid: string[] = [];
  for (const entry of entries) {
    const people = addressparser(entry, { flatten: true });
    if (people.length > 0 && people.every((person) => isValidEmail(person.address))) {
      recipients.push(...people.map(({ name, address }) => ({ name, address })));
    } else {
      invalid.push(entry);
    }
  }
  return { recipients, invalid };
}
