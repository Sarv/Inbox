import { angleBracketed, namesBeside } from '@sarvinbox/core/address-tokens';

import { parseAddressList, type ParsedAddress } from './email-address';
import { isValidEmail } from './validators';

/** What a piece of typed or pasted recipient text says. */
export interface RecipientText {
  /** Every complete address, in order, with the name written beside it. */
  recipients: ParsedAddress[];
  /** What could not be read as an address, word for word; '' when nothing is left. */
  rest: string;
}

/** Punctuation that surrounds an address in running text, never part of one. */
const WRAPPING = '<>()[]{}"\'.,;:';

/** The bare address in one word (`<a@x.com>,`, `mailto:a@x.com?subject=…`), or null. */
function addressIn(word: string): string | null {
  let start = 0;
  let end = word.length;
  while (start < end && WRAPPING.includes(word[start]!)) start++;
  while (end > start && WRAPPING.includes(word[end - 1]!)) end--;
  let address = word.slice(start, end);
  if (/^mailto:/i.test(address)) address = address.slice('mailto:'.length).split('?')[0]!;
  return isValidEmail(address) ? address : null;
}

/**
 * Where any of `chars` stands in `text`, but never inside "quoted text"
 * (`"Doe, Jane" <j@x.com>`). An odd number of quotes means a quote is only a
 * character there, so nothing is hidden behind it.
 */
function positionsOf(text: string, chars: string): number[] {
  const quoting = text.split('"').length % 2 === 1;
  const found: number[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '"' && quoting) quoted = !quoted;
    else if (!quoted && chars.includes(char)) found.push(i);
  }
  return found;
}

/** `text` cut at any of `separators`, and after each `>`, which ends a person. */
function splitEntries(text: string, separators: string): string[] {
  const entries: string[] = [];
  let from = 0;
  for (const at of positionsOf(text, `${separators}>`)) {
    entries.push(text.slice(from, text[at] === '>' ? at + 1 : at));
    from = at + 1;
  }
  entries.push(text.slice(from));
  return entries.map((entry) => entry.trim()).filter(Boolean);
}

/** The people a To/Cc/Bcc field holds, one entry each. */
export const recipientEntries = (field: string): string[] => splitEntries(field, ',');

/** The address in one entry of a field, for comparing; the entry itself when it holds none. */
export const addressOfEntry = (entry: string): string => (angleBracketed(entry) ?? entry).trim().toLowerCase();

/** One `Name <address>` entry, or null when it does not end in a complete `<address>`. */
function namedRecipient(entry: string): ParsedAddress | null {
  if (!entry.endsWith('>')) return null;
  const address = addressIn(angleBracketed(entry) ?? '');
  if (!address) return null;
  // The shared parser reads quotes, comments and encoded names. It stops at the
  // first thing it does not know ("J. Doe", "Jane @ Acme"), so its answer counts
  // only when it found THIS address; else the name is what stands before the "<".
  const parsed = parseAddressList(entry);
  const name = parsed.length === 1 && parsed[0]!.address.toLowerCase() === address.toLowerCase()
    ? parsed[0]!.name
    : entry.slice(0, entry.lastIndexOf('<')).trim();
  return { name: name || null, address };
}

/**
 * The addresses that stand before a person, each closed by a comma:
 * `raj@x.com, Doe, Jane <jane@x.com>`. Only the commas after them belong to the
 * name; taken for a part of it, raj would get nothing and nobody would be told.
 */
function leadingAddresses(person: string): { recipients: ParsedAddress[]; left: string } {
  const recipients: ParsedAddress[] = [];
  let from = 0;
  for (const at of positionsOf(person, ',')) {
    const words = person.slice(from, at).split(/\s+/).filter(Boolean);
    const addresses = words.map(addressIn);
    if (!addresses.every((address) => address !== null)) break;
    recipients.push(...addresses.map((address) => ({ name: null, address })));
    from = at + 1;
  }
  return { recipients, left: person.slice(from).trim() };
}

/**
 * Read recipients from text a person typed or pasted: `Jane Doe <jane@x.com>`,
 * a list from another mail program (commas or semicolons), a column of a sheet
 * (line breaks, tabs), or plain addresses with spaces between them. Nothing is
 * dropped: whatever is not a complete address comes back in `rest`.
 */
export function readRecipientText(text: string): RecipientText {
  const recipients: ParsedAddress[] = [];
  const rest: string[] = [];
  // Outlook separates people with semicolons and writes "Doe, Jane <jane@x.com>":
  // there a comma belongs to the name.
  const people = splitEntries(text, ';\r\n\t');
  const commasInNames = positionsOf(text, ';').length > 0;
  for (const part of people) {
    const { recipients: before, left: person } = commasInNames ? leadingAddresses(part) : { recipients: [], left: part };
    recipients.push(...before);
    const named = commasInNames ? namedRecipient(person) : null;
    if (named) { recipients.push(named); continue; }
    for (const entry of splitEntries(person, ',')) {
      const one = namedRecipient(entry);
      if (one) { recipients.push(one); continue; }
      const words: string[] = [];
      for (const word of entry.split(/\s+/)) {
        const address = addressIn(word);
        if (address) recipients.push({ name: null, address });
        else words.push(word);
      }
      if (words.length) rest.push(words.join(' '));
    }
  }
  return { recipients, rest: rest.join(', ') };
}

/**
 * Characters that need quotes around a name (RFC 5322): without them an address
 * parser stops at the "." of "J. Doe <j@x.com>" and finds no address at all, and
 * the comma of "Doe, Jane" makes two people of one.
 */
const NEEDS_QUOTES = /[.,:@()[\]]/;

/**
 * One recipient as the To/Cc field keeps it, the name as it was written. Only what
 * no quotes can hold is left out: a quote, a backslash or an angle bracket would
 * break the address beside it.
 */
export function formatRecipient(name: string | null | undefined, address: string): string {
  const clean = (name ?? '').replace(/[";<>\\\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!clean.replace(/,/g, '').trim() || clean.toLowerCase() === address.toLowerCase()) return address;
  return `${NEEDS_QUOTES.test(clean) ? `"${clean}"` : clean} <${address}>`;
}

/**
 * A stored To, Cc or Bcc as the field keeps it. A received mail's row has the
 * addresses in one list and their names in another. The names are put beside their
 * addresses only where the two lists match (`namesBeside`), and nobody is ever
 * given somebody else's.
 */
export function withStoredNames(addresses: string | null | undefined, names: string | null | undefined): string {
  const people = recipientEntries(addresses ?? '');
  const stored = namesBeside(people.length, names);
  if (!stored) return addresses ?? '';
  return people
    .map((person, at) => (isValidEmail(person) ? formatRecipient(stored[at], person) : person))
    .join(', ');
}

/** The name in one entry of a To/Cc field, without the quotes {@link formatRecipient} writes; null when there is none. */
export function recipientName(entry: string): string | null {
  const text = entry.trim();
  const open = text.endsWith('>') ? text.lastIndexOf('<') : -1;
  const name = open > 0 ? text.slice(0, open).trim() : '';
  return (name.length > 1 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name) || null;
}
