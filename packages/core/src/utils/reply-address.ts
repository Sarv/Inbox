// Who an answer to a message goes to. The one rule for every reply: the reply
// boxes (renderer: `@sarvinbox/core/reply-address`) and the AI's own drafts.
//
// Reply-To is where the writer asked for answers, and mail that carries it often
// cannot be answered any other way: a ticket system's From is a no-reply box, a
// web form writes From the site's own address with the visitor in Reply-To.

import { getDomain } from 'tldts';

import { parseAddresses } from './email-address';
import { isValidEmail } from './validators';

/** The address fields of the message being answered, as stored on its row. */
export interface AnsweredMessage {
  fromAddress: string;
  /** Every Reply-To address, as an address list. */
  replyTo?: string | null;
  toAddress?: string | null;
  ccAddress?: string | null;
}

const lower = (address: string): string => address.toLowerCase();

/** `addresses` without repeats and without any in `except` (lowercase), first spelling kept. */
export function otherAddresses(addresses: readonly string[], except: Iterable<string>): string[] {
  const seen = new Set(except);
  return addresses.filter((address) => {
    const key = lower(address);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The sender's own address. */
export function senderAddressOf(message: AnsweredMessage): string {
  return parseAddresses(message.fromAddress)[0] || message.fromAddress.trim();
}

/**
 * The addresses an answer to `message` goes to; `ownAddresses` are the user's.
 *
 * - Someone else's message: every Reply-To address that is not the user's own,
 *   else the sender.
 * - The user's own sent message (a follow-up): the people it was written to,
 *   whatever its Reply-To says. When it went to nobody but the user (a web form
 *   that writes From the site owner's address), its Reply-To.
 *
 * Empty when there is nobody to answer but the user.
 */
export function replyAddresses(message: AnsweredMessage, ownAddresses: Iterable<string> = []): string[] {
  const own = new Set([...ownAddresses].map(lower));
  // A Reply-To no server would accept (an empty or broken header) is no Reply-To.
  const askedFor = otherAddresses(parseAddresses(message.replyTo).filter(isValidEmail), own);
  const from = senderAddressOf(message);
  if (!own.has(lower(from))) return askedFor.length ? askedFor : [from];

  const to = otherAddresses(parseAddresses(message.toAddress), own);
  if (to.length) return to;
  const cc = otherAddresses(parseAddresses(message.ccAddress), own);
  return cc.length ? cc : askedFor;
}

/**
 * Those of `addresses` that `message` itself names in its Reply-To and that are
 * not its sender: the answer goes there because whoever wrote the message said
 * so. The user is told, and nothing is sent there without them (the AI's
 * automatic replies answer the sender's own address only).
 */
export function askedForElsewhere(message: AnsweredMessage, addresses: readonly string[]): string[] {
  const asked = new Set(parseAddresses(message.replyTo).map(lower));
  return otherAddresses(addresses, [lower(senderAddressOf(message))]).filter((address) => asked.has(lower(address)));
}

/** The organisation's domain of an address (`mail.acme.co.uk` → `acme.co.uk`), or the domain as written. */
function siteOf(address: string): string {
  const domain = lower(address.slice(address.lastIndexOf('@') + 1));
  return getDomain(domain, { allowPrivateDomains: true }) ?? domain;
}

/**
 * Whether an answer to `addresses` leaves the sender's organisation. A reason to
 * warn, never one to trust: at a mail provider (gmail.com) two strangers share
 * the domain, so `false` does not mean the same person reads the answer.
 */
export function answersAnotherDomain(message: AnsweredMessage, addresses: readonly string[]): boolean {
  const sender = siteOf(senderAddressOf(message));
  return addresses.some((address) => siteOf(address) !== sender);
}
