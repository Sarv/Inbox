import { foldText } from '@sarvinbox/core/fold-text';

/** A contact as the lists that suggest people show it. */
export interface ContactSuggestion {
  id: string;
  email: string;
  name: string | null;
  displayName: string | null;
  emailCount: number;
}

/** Letters to type before the contacts are searched: one letter is in nearly every name. */
export const MIN_CONTACT_SEARCH = 2;
/** How long the typing has to rest before they are. */
export const CONTACT_SEARCH_DELAY_MS = 150;
/** How many people a list shows. */
export const MAX_SUGGESTIONS = 10;

/** Capitalize each word written all in one case; "McDonald" is already as its owner writes it. */
export const capitalizeWords = (text: string): string => text
  .split(/[\s]+/)
  .map((word) => (word === word.toLowerCase() || word === word.toUpperCase()
    ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    : word))
  .join(' ');

/** A contact's name: as the user typed it, else the one from mail with its words capitalized. */
export const contactName = (contact: Pick<ContactSuggestion, 'name' | 'displayName'>): string | null =>
  contact.displayName || (contact.name ? capitalizeWords(contact.name) : null);

/** What a list calls the contact: its name, else the part of its address before the @. */
export const contactLabel = (contact: Pick<ContactSuggestion, 'name' | 'displayName' | 'email'>): string =>
  contactName(contact) ?? capitalizeWords(contact.email.split('@')[0]!);

/** The contact's address, or a word of its name, starts with what was typed; with `whole`, what was typed also ends with a word. */
export function startsWithTyped(contact: Pick<ContactSuggestion, 'name' | 'displayName' | 'email'>, typed: string, whole = false): boolean {
  const end = whole ? ' ' : '';
  return [contact.email, contact.name, contact.displayName].some((text) => !!text && ` ${foldText(text)}${end}`.includes(` ${foldText(typed)}${end}`));
}

/**
 * How far a contact is from what was typed; the lower goes first. The contact
 * whose address it is, then one whose name starts with it, then one whose address does.
 */
function distance(contact: ContactSuggestion, typed: string): number {
  const email = contact.email.toLowerCase();
  const text = typed.toLowerCase();
  const nameStarts = foldText(contact.displayName || contact.name || '').startsWith(foldText(typed));
  return (email === text ? 0 : 4) + (nameStarts ? 0 : 2) + (email.startsWith(text) ? 0 : 1);
}

/**
 * The contacts a typed text can mean, the likeliest first. The one order of every
 * list that suggests people (To, Cc and Bcc, an "@" in the text): the contact
 * directory ranks by how much mail went back and forth and how recently, mail the
 * user sent counting most; people whose name or address starts with the typed text
 * go before that. Rejects when the contacts could not be read, which is not "nobody".
 */
export async function searchContactSuggestions(typed: string): Promise<ContactSuggestion[]> {
  const result = await window.electronAPI.contacts.list({
    limit: 15,
    offset: 0,
    search: typed,
    sortBy: 'relevance',
    sortOrder: 'desc',
  });
  if (!result.success) throw new Error('The contacts could not be read');
  const contacts: ContactSuggestion[] = result.data?.contacts ?? [];
  // A stable sort: contacts equally far keep the directory's order.
  return [...contacts].sort((a, b) => distance(a, typed) - distance(b, typed));
}
