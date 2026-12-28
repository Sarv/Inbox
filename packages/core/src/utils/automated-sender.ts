/**
 * Whether an answer to this sender would reach a person.
 *
 * The one check behind "Needs response" and drafted replies: the sorting pipeline
 * (core) and the drafter (desktop) each had a copy, and the two disagreed about
 * people the user has written with for years.
 *
 * Not the same question as `isRoleAddress` (role-address.ts), which decides whether
 * a mailbox is a PERSON for contacts and stored data. An info@ mailbox is not a
 * person, yet somebody reads it.
 */
import { registrableDomain } from '@sarv-in/mailguard';

import { addressTokens } from './address-tokens';

/** A program's own mailbox: nobody reads an answer, whatever the history says. */
const MACHINE_LOCAL = /(^|[.\-_])(noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster|bounces?)([.\-_+]|$)/i;

/** Usually a program, sometimes a small firm's only mailbox: history decides. */
const AUTOMATED_LOCAL =
  /(^|[.\-_])(notifications?|alerts?|mailer|automated|system|transactional|receipt|statement|billing|info|support-bot|hello)([.\-_]|$)/i;

/** The names bulk senders put in front of their own domain (`mail.vendor.com`). */
const SENDING_HOST =
  /^(mail|email|mailer|notify|notifications?|news|updates?|alerts?|marketing|reply|do-not-reply|bounce|bounces|receipts?|invoicing|billing|transactional|info|track|tracking|messages?|hello|comms?|relay|smtp\d*|em\d+|edm)$/i;

/** `mail.vendor.com`, but never `mail.com` or `mail.ru`: there the word IS the domain, and people have addresses at it. */
function isSendingHost(domain: string): boolean {
  const site = registrableDomain(domain);
  return !!site && domain.endsWith(`.${site}`) && SENDING_HOST.test(domain.slice(0, domain.indexOf('.')));
}

/** Not an address anybody could answer: a display name that leaked into the field, a missing part. */
export function isMalformedSender(address: string | null | undefined): boolean {
  const [local, domain] = split(address);
  return !local || !domain;
}

function split(address: string | null | undefined): [string, string] {
  const from = (address ?? '').trim().toLowerCase();
  const at = from.indexOf('@');
  return at > 0 ? [from.slice(0, at), from.slice(at + 1)] : ['', ''];
}

/**
 * True when the sender looks like a program. `twoWay` is whether the user has written
 * to this address themselves: such a sender is never a robot, except a mailbox that by
 * its own name takes no answers. A malformed address is one.
 */
export function isAutomatedSender(address: string | null | undefined, twoWay = false): boolean {
  const [local, domain] = split(address);
  if (!local || !domain || MACHINE_LOCAL.test(local)) return true;
  if (twoWay) return false;
  return AUTOMATED_LOCAL.test(local) || isSendingHost(domain);
}

const withoutPlusTag = (address: string): string => {
  const [local, domain] = split(address);
  const plus = local.indexOf('+');
  return plus > 0 ? `${local.slice(0, plus)}@${domain}` : `${local}@${domain}`;
};

/**
 * Whether a To or Cc header names one of these addresses. Whole addresses, never a
 * substring ("joann@" is not "ann@"), and `me+shop@` is `me@`.
 */
export function isAddressedTo(header: string | null | undefined, own: readonly string[]): boolean {
  const mine = new Set(own.filter((address) => !isMalformedSender(address)).map(withoutPlusTag));
  return mine.size > 0 && addressTokens(header ?? '').some((address) => mine.has(withoutPlusTag(address)));
}
