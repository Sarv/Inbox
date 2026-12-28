/**
 * Whose details a signature holds.
 *
 * A signature found in someone's mail is usually theirs, and sometimes is not:
 * a reply carries the signature of the person it answers, and a quote header is
 * not always written in a way the quote splitter knows. What it costs when that
 * goes wrong is a contact card (and every AI answer built on it) that gives an
 * outside person the user's own company, office number and website.
 *
 * These are the rules that decide it, for a block of text and for facts already
 * taken from one. Each errs towards knowing less: a missing company comes back
 * with the next mail, a wrong one stays until somebody notices.
 */
import { getDomain, getDomainWithoutSuffix } from 'tldts';

import type { ContactEnrichment } from '../types/models';
import { COMPANY_WORD } from '../utils/company-word';
import { foldText } from '../utils/fold-text';
import { isRoleAddress } from '../utils/role-address';

import { contactLinkKind, normalizeContactUrl } from './contact-links';
import { isPublicMailDomain } from './public-domains';
import { looksLikeTitleLine } from './titles';

/** What is known around a signature. Everything is optional; what is missing is not used. */
export interface SignatureContext {
  /** The sender's display name; one line for each when they go by several. */
  senderName?: string | null;
  /** The user's own company domains: {@link companyDomainsOf} their addresses. */
  ownDomains?: readonly string[];
  /** The other people on the message. */
  others?: ReadonlyArray<{ address?: string | null; name?: string | null }>;
}

const hostOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1).toLowerCase().trim();

/** The company domain behind a host or an address, or null for a free provider. */
function companyDomain(hostOrAddress: string): string | null {
  const host = hostOf(hostOrAddress);
  if (!host || isPublicMailDomain(host)) return null;
  const domain = getDomain(host) ?? (host.includes('.') ? host : null);
  return domain && !isPublicMailDomain(domain) ? domain : null;
}

/** The company domains behind a set of addresses; a free provider is nobody's company. */
export function companyDomainsOf(addresses: Iterable<string>): string[] {
  const domains = new Set<string>();
  for (const address of addresses) {
    const domain = companyDomain(address);
    if (domain) domains.add(domain);
  }
  return [...domains];
}

/** `domain` standing on its own in the text: in an address, a link or bare. */
function mentionsDomain(lowerText: string, domain: string): boolean {
  for (let at = lowerText.indexOf(domain); at >= 0; at = lowerText.indexOf(domain, at + 1)) {
    const before = lowerText[at - 1] ?? ' ';
    const after = lowerText.slice(at + domain.length, at + domain.length + 2);
    if (!/[a-z0-9-]/.test(before) && !/^(?:[a-z0-9-]|\.[a-z0-9])/.test(after)) return true;
  }
  return false;
}

/** Does `text` name the company called `root` ("sarv": "Sarv", "Sarv Webs Pvt Ltd")? */
function isCompanyNamed(text: string, root: string): boolean {
  let joined = '';
  for (const word of text.toLowerCase().split(/\s+/)) {
    joined += word.replace(/[^\p{L}\p{N}]/gu, '');
    if (joined.length > root.length) return false;
    if (joined === root) break;
  }
  if (joined !== root) return false;
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') === root || COMPANY_WORD.test(text);
}

/** Does this text show the company behind `domain`, by its address, its site or its name? */
function showsCompany(text: string, domain: string): boolean {
  if (mentionsDomain(text.toLowerCase(), domain)) return true;
  const root = (getDomainWithoutSuffix(domain) ?? '').replace(/[^\p{L}\p{N}]/gu, '');
  if (root.length < 3) return false;
  return text.split(/\r?\n/).some((line) => {
    if (line.length > 120) return false;
    // "Product Specialist, Sarv": the employer after a title. Elsewhere a comma
    // separates other things ("Pune, India"), so only a title line is cut there.
    const parts = looksLikeTitleLine(line) ? line.split(/[,|•·@()]|\s[-–—]\s|\s+at\s+/i) : line.split(/[|•·]|\s[-–—]\s/);
    return parts.some((part) => isCompanyNamed(part.trim(), root));
  });
}

/** The words of a text, whatever their case and accents. The vowels of a Hindi word are marks, and part of it. */
const wordsOf = (text: string): string[] =>
  foldText(text).normalize('NFC').split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => /[\p{L}\p{N}]/u.test(word));

/** Where a converted HTML signature lost its spaces: "RegardsBindu YagnikSales Manager". */
const GLUED = /\p{Ll}(?=\p{Lu})|\p{L}(?=\d)/gu;
/** The words of a text as written, and as they were before they were glued together. */
const readingsOf = (text: string): string[][] => [wordsOf(text), wordsOf(text.replace(GLUED, '$& '))];

/** Do whole words of one of these readings, one after another, spell `wanted`? */
const spells = (readings: string[][], wanted: string): boolean => wanted !== '' && readings.some((words) => words.some((_, from) => {
  let joined = '';
  for (let at = from; at < words.length && joined.length < wanted.length; at += 1) joined += words[at];
  return joined === wanted;
}));

/**
 * Do these words stand in the text one after another, however they are spaced,
 * punctuated or accented? Never as a part of another word: "CTO" is not in
 * "October", nor "Bo Li" in "Bo Lindgren".
 */
export function holdsWords(text: string, value: string): boolean {
  return spells(readingsOf(text), wordsOf(value).join(''));
}

/** Writing in which two characters are a whole name: 王伟, 田中, 민수. */
const SHORT_NAMES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Long enough to be told from an ordinary short word. */
const isTelling = (word: string, letters: number): boolean => word.length >= (SHORT_NAMES.test(word) ? 2 : letters) && !/^\d+$/.test(word);

/** Does this text show a whole name whose words are too short to tell anything one by one ("Bo Li", 田中 太郎)? */
function holdsWholeName(text: string, readings: string[][], name: string): boolean {
  const words = wordsOf(name);
  // A name of one short word stands on a line of its own, or it is just a word.
  if (words.length === 1) return words[0]!.length > 1 && text.split(/\r?\n/).some((line) => wordsOf(line).join('') === words[0]);
  return isTelling(words.join(''), 3) && (spells(readings, words.join('')) || spells(readings, words.reverse().join('')));
}

/** Does this text hold the sender's own address, a word of their own name, or the whole of it? */
export function holdsSender(text: string, address: string, name?: string | null): boolean {
  const self = address.toLowerCase().trim();
  if (self && text.toLowerCase().includes(self)) return true;
  // A shared mailbox's name ("sales") is a word, not a person's name.
  const local = isRoleAddress(self) ? '' : self.split('@')[0] ?? '';
  const readings = readingsOf(text);
  const words = new Set(readings.flat());
  if (wordsOf(`${name ?? ''} ${local}`).some((word) => isTelling(word, 3) && words.has(word))) return true;
  if ((name ?? '').split('\n').some((one) => holdsWholeName(text, readings, one))) return true;
  // boli88@ and bo.li@ are Bo Li, written as one word.
  const together = wordsOf(local.replace(/\d+/g, ' ')).join('');
  return isTelling(together, 4) && spells(readings, together);
}

/** Another person on the message, named in this text by their address or full name. */
function holdsSomeoneElse(text: string, address: string, others: SignatureContext['others']): boolean {
  const self = address.toLowerCase().trim();
  const lower = text.toLowerCase();
  const flat = ` ${wordsOf(text).join(' ')} `;
  return (others ?? []).some((other) => {
    const theirs = (other.address ?? '').toLowerCase().trim();
    if (theirs === self) return false;
    if (theirs && lower.includes(theirs)) return true;
    const name = wordsOf(other.name ?? '');
    return name.length >= 2 && flat.includes(` ${name.join(' ')} `);
  });
}

/** The sites of companies this text shows, as company domains. */
function companySitesIn(text: string): string[] {
  const sites = new Set<string>();
  for (const word of text.split(/[\s<>()[\]"',|]+/)) {
    if (!word.includes('.') || word.includes('@') || word.length > 300 || !/^(?:https?:\/\/|www\.)/i.test(word)) continue;
    const url = normalizeContactUrl(word);
    const domain = url && contactLinkKind(url) === 'website' ? companyDomain(new URL(url).hostname) : null;
    if (domain) sites.add(domain);
  }
  return [...sites];
}

/**
 * Is this signature, found in mail from `address`, somebody else's?
 *
 * It is when it shows the user's own company although the sender is from
 * outside, when it belongs to another person on the message, or when a company
 * sender's text shows only another company's site. For a sender at a free mail
 * provider nothing else speaks for it, so it has to hold their own address or
 * name: a forwarded signature names somebody who is not on the message at all.
 * All but the first give way to the sender's own address or name in it; the
 * first does not, because a reply glues the signature it answers onto the
 * sender's.
 */
export function isSomeoneElsesSignature(text: string, address: string, context: SignatureContext = {}): boolean {
  const sender = companyDomain(address);
  const own = context.ownDomains ?? [];
  if (!own.includes(sender ?? '') && own.some((domain) => showsCompany(text, domain))) return true;
  if (holdsSender(text, address, context.senderName)) return false;
  if (holdsSomeoneElse(text, address, context.others)) return true;
  if (!sender) return true;
  if (mentionsDomain(text.toLowerCase(), sender)) return false;
  return companySitesIn(text).length > 0;
}

/**
 * May a company be read from this signature? A company sender's address already
 * says who employs them. A free mailbox says nothing, so there the text has to
 * hold the sender's own address or name.
 */
export function mayNameCompany(text: string, address: string, context: SignatureContext = {}): boolean {
  return companyDomain(address) !== null || holdsSender(text, address, context.senderName);
}

/** May this site stand as the website or domain of a contact at `address`? */
export function isSiteOf(urlOrHost: string, address: string): boolean {
  const sender = companyDomain(address);
  if (!sender) return true; // a free mailbox says nothing about its owner's company
  let host = urlOrHost;
  try { if (/^https?:/i.test(urlOrHost)) host = new URL(urlOrHost).hostname; } catch { return false; }
  return companyDomain(host) === sender;
}

/** Facts that say where somebody works. */
const COMPANY_FACTS = ['companyName', 'companyDomain', 'companyWebsite', 'companyAddress', 'companyLinkedinUrl'] as const;
/** What else comes from the same signature when that signature was a colleague's of the user. */
const JOB_FACTS = ['designation', 'department', 'companyPhone', 'whatsappNumber'] as const;
/** A shared mailbox (support@, info@) has no job title and no direct line. */
const ONE_PERSONS_FACTS = ['designation', 'personalPhone', 'whatsappNumber'] as const;

/** Do these facts say the contact works at one of the user's own companies? */
export function claimsOwnCompany(facts: ContactEnrichment, ownDomains: readonly string[]): boolean {
  return ownDomains.some((domain) => {
    const root = (getDomainWithoutSuffix(domain) ?? '').replace(/[^\p{L}\p{N}]/gu, '');
    return (!!facts.companyName && root.length >= 3 && isCompanyNamed(facts.companyName, root))
      || [facts.companyDomain, facts.companyWebsite].some((value) => !!value && mentionsDomain(value.toLowerCase(), domain));
  });
}

/**
 * The same facts without the ones that cannot be this contact's. Pure, and
 * running it twice changes nothing more.
 *
 * `ownDomains` are the user's own company domains; null when they could not be
 * read, and then no employer is accepted at all: "unknown" is not "none".
 */
export function withoutForeignFacts(
  facts: ContactEnrichment,
  owner: { address: string; ownDomains: readonly string[] | null },
): ContactEnrichment {
  const { address, ownDomains } = owner;
  const kept: ContactEnrichment = { ...facts };
  const drop = (keys: ReadonlyArray<keyof ContactEnrichment>) => {
    for (const key of keys) if (kept[key] != null) kept[key] = null as never;
  };
  if (isRoleAddress(address)) drop(ONE_PERSONS_FACTS);
  const sender = companyDomain(address);
  if (ownDomains === null) drop(COMPANY_FACTS);
  else if (!ownDomains.includes(sender ?? '') && claimsOwnCompany(facts, ownDomains)) drop([...COMPANY_FACTS, ...JOB_FACTS]);
  if (kept.companyDomain && !isSiteOf(kept.companyDomain, address)) drop(['companyDomain']);
  if (kept.companyWebsite && !isSiteOf(kept.companyWebsite, address)) drop(['companyWebsite']);
  // An address at a free provider may be this person's own second one; one at
  // another company is somebody else's.
  if (sender && kept.personalEmail && companyDomain(kept.personalEmail) !== null && companyDomain(kept.personalEmail) !== sender) {
    drop(['personalEmail']);
  }
  return kept;
}
