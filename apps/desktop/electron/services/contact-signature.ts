/**
 * What main knows about whose signature a contact's mail can hold: the text a
 * signature is read from, and the people and companies it must not be taken
 * for. One place for the scan, the enrichment IPC and the stored-facts repair,
 * so they cannot judge the same mail differently.
 */
import { companyDomainsOf, htmlMiningWindow, htmlToPlainText, parseAddressList, startsAsHtmlPage, type SignatureContext } from '@sarvinbox/core';

import { readOwnAddressNames } from './accounts-registry';

/**
 * How much of a raw body is converted for mining. html-to-text is CPU-bound and
 * synchronous: converting 64KB x 120 emails x every contact froze the main
 * process for the length of a scan (the spinning cursor). The budget is spent
 * on BOTH ENDS of the body (htmlMiningWindow) rather than the tail alone, so a
 * top-posted reply's signature -- which sits above the quoted chain, not below
 * it -- is inside the window. 12KB comfortably covers two signature blocks.
 */
export const MAX_CONVERT_CHARS = 12 * 1024;

/** Nobody signs for more people than this; a mailing's recipient list can be thousands. */
const MAX_OTHERS = 50;

/** The parts of a raw `emails` row these rules read. */
export interface SignedMailRow {
  from_name?: string | null;
  to_address?: string | null;
  cc_address?: string | null;
  raw_body?: string | null;
  content_type?: string | null;
}

export interface OwnSignatures {
  /** The user's own company domains. */
  domains: string[];
  /** The user, under each of their addresses. */
  people: Array<{ address: string; name: string | null }>;
}

/** THROWS when the accounts cannot be read: without them, the user's own signature reads as a contact's. */
export function readOwnSignatures(): OwnSignatures {
  const own = readOwnAddressNames();
  return {
    domains: companyDomainsOf(own.keys()),
    people: [...own].map(([address, name]) => ({ address, name })),
  };
}

/** Who else a signature in these messages from one contact could belong to. */
export function signatureContextOf(
  rows: readonly SignedMailRow[],
  contactName: string | null | undefined,
  own: OwnSignatures,
): SignatureContext {
  const others = new Map(own.people.map((person) => [person.address, person]));
  for (const row of rows) {
    for (const list of [row.to_address, row.cc_address]) {
      if (others.size >= MAX_OTHERS) break;
      for (const { address, name } of parseAddressList(list)) {
        const key = address.toLowerCase();
        if (!others.get(key)?.name) others.set(key, { address: key, name: name || null });
      }
    }
  }
  // The name on the mail and the one the contact goes by: either proves a signature theirs.
  const names = new Set([contactName, ...rows.map((row) => row.from_name)].filter((name): name is string => !!name));
  return { senderName: [...names].join('\n') || null, ownDomains: own.domains, others: [...others.values()].slice(0, MAX_OTHERS) };
}

/** A tag, and not the `<name@host>` that plain text writes around an address. */
const HTML_TAG = /<(?:!doctype|\/?[a-z][a-z0-9]*)(?:\s[^<>@]*)?\/?>/i;

/** Is the raw body HTML? What was recorded when the message was read decides; the text itself only when nothing was. */
export function isHtmlBody(row: SignedMailRow): boolean {
  if (row.content_type === 'html') return true;
  const start = (row.raw_body ?? '').slice(0, MAX_CONVERT_CHARS);
  return row.content_type === 'text' ? startsAsHtmlPage(start) : HTML_TAG.test(start);
}

/**
 * The text of a message that signatures are read from: the raw body, because
 * `clean_body` is stored with the signature removed. An HTML body is converted,
 * with its link targets kept; a profile often shows only through an icon's
 * address. A plain text body is already text: converted, all its lines become
 * one, and the name, title and company in it can no longer be told apart.
 */
export function signatureText(row: SignedMailRow): string | null {
  if (!row.raw_body) return null;
  const body = htmlMiningWindow(row.raw_body, MAX_CONVERT_CHARS);
  return isHtmlBody(row) ? htmlToPlainText(body, { keepLinkHrefs: true }) : body;
}
