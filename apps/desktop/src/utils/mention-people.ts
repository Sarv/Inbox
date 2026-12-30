import { foldText } from '@sarvinbox/core/fold-text';

import { contactLabel, MAX_SUGGESTIONS, MIN_CONTACT_SEARCH, startsWithTyped, type ContactSuggestion } from './contact-suggestions';
import { linkAddressFrom } from './link-address';
import { addressOfEntry, recipientName } from './recipient-text';

/** The recipient field a person is in already. */
export type RecipientField = 'To' | 'Cc' | 'Bcc';

/** One person an "@" in the text can mean. Without a `field` they do not get this message yet. */
export type MentionPerson = Pick<ContactSuggestion, 'email' | 'name' | 'displayName'> & { field?: RecipientField };

/** What a composer tells its text about the people it can mention. */
export interface Mentions {
  /** Who gets the message already, in the order of its fields, then who else is on the message it answers. */
  people: MentionPerson[];
  /** Somebody was mentioned; the composer makes sure they get the message. */
  onMention: (person: MentionPerson) => void;
  /** Undo took that back; so does the composer. Answers whether they were to get the message until then. */
  onMentionUndone: (person: MentionPerson) => boolean;
}

/** The people in a composer's fields, each once, where they stand first, with the first name given to them. Without a field: the message it answers. */
export function peopleInFields(fields: ReadonlyArray<readonly [RecipientField | undefined, readonly string[]]>): MentionPerson[] {
  const people = new Map<string, MentionPerson>();
  for (const [field, entries] of fields) {
    for (const entry of entries) {
      const email = addressOfEntry(entry);
      const known = people.get(email);
      if (known) known.displayName ??= recipientName(entry);
      else if (email) people.set(email, { email, name: null, displayName: recipientName(entry), field });
    }
  }
  return [...people.values()];
}

/**
 * Every typed word is in the person's name or address, as in the contact search.
 * The part after the "@" counts only for a typed address: "sa" is in the address
 * of everybody at sarv.example.
 */
const matches = (person: MentionPerson, typed: string): boolean => {
  const address = typed.includes('@') ? person.email : person.email.split('@')[0]!;
  const text = foldText(`${address}\n${person.name ?? ''}\n${person.displayName ?? ''}`);
  return foldText(typed).split(/\s+/).every((word) => text.includes(word));
};

/**
 * Who "@typed" can mean. `contacts` are the contacts found for it in the order of
 * every people list (`searchContactSuggestions`), and that order is kept. The
 * `people` of the message are offered however far down they stand among the
 * contacts; those who are no contact come after them, and take at most half of a
 * list the contacts could fill. Before there is enough text to search the
 * contacts, the list is the people of the message alone, and nobody in Bcc: the
 * others would read that name.
 */
export function mentionCandidates(typed: string, contacts: readonly ContactSuggestion[], people: readonly MentionPerson[]): MentionPerson[] {
  if (typed.length < MIN_CONTACT_SEARCH) {
    return people.filter((person) => person.field !== 'Bcc' && (!typed || startsWithTyped(person, typed))).slice(0, MAX_SUGGESTIONS);
  }
  const inMessage = new Map(people.map((person) => [person.email, person]));
  const known = new Set(contacts.map((contact) => contact.email.toLowerCase()));
  const others = people.filter((person) => !known.has(person.email) && matches(person, typed))
    .slice(0, Math.max(MAX_SUGGESTIONS / 2, MAX_SUGGESTIONS - contacts.length));
  const isOnMessage = ({ email }: ContactSuggestion) => inMessage.has(email.toLowerCase());
  let room = MAX_SUGGESTIONS - others.length - contacts.filter(isOnMessage).length;
  const found = contacts.filter((contact) => isOnMessage(contact) || room-- > 0)
    .map(({ email, name, displayName }) => ({ email, name, displayName, field: inMessage.get(email.toLowerCase())?.field }));
  return [...found, ...others].slice(0, MAX_SUGGESTIONS);
}

/** Where a mention leads: always to a mail address, also one a stranger wrote like a web address. */
export function mentionLink(address: string): string {
  const link = linkAddressFrom(address);
  if (link?.startsWith('mailto:')) return link;
  const at = address.lastIndexOf('@');
  return `mailto:${encodeURIComponent(address.slice(0, at))}@${encodeURIComponent(address.slice(at + 1))}`;
}

/** A mention as it stands in the message: "@" and the name as the list shows it, a link to the address, as other mail programs write it. */
export const mentionText = (person: MentionPerson): { text: string; href: string } =>
  ({ text: `@${contactLabel(person)}`, href: mentionLink(person.email) });

/** The recipient entries whose person is mentioned in the text. An address that is only written there names nobody: its link does not begin with "@". */
export function mentionedEntries(entries: readonly string[], html: string): string[] {
  const links = [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('a[href]')];
  const mentioned = new Set(links.filter((link) => link.textContent.startsWith('@')).map((link) => link.getAttribute('href')!.toLowerCase()));
  return entries.filter((entry) => mentioned.has(mentionLink(addressOfEntry(entry)).toLowerCase()));
}
