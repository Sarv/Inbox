// Maps a parsed IMAP envelope to the address/subject display fields of an
// EmailRecord. Single source of truth for the decode + address-join logic so
// the ingest path (message-processor) and the repair path (sync-engine) can't
// drift.

import { stripBidiControls } from '@sarv-in/mailguard/attachments';
import libmime from 'libmime';
import parseAddressHeader from 'nodemailer/lib/addressparser';

import type { EmailAddress, IMAPMessage } from '../types/imap';
import type { EmailRecord } from '../types/models';
import { joinNames } from '../utils/address-tokens';
import type { synthesizedMessageId } from '../utils/id';

export type EnvelopeFields = Pick<
  EmailRecord,
  | 'subject'
  | 'fromAddress'
  | 'fromName'
  | 'toAddress'
  | 'toNames'
  | 'ccAddress'
  | 'ccNames'
  | 'bccAddress'
  | 'bccNames'
  | 'replyTo'
>;

/**
 * A header's text as the user reads it: encoded words decoded, and none of the
 * characters that are invisible in a list but change it. A direction override
 * shows the rest of the line backwards (`moc.knab` as `bank.com`), and a
 * control character is what a server leaves when it mangles a letter.
 */
export function headerText(value: string): string {
  const decoded = stripBidiControls(libmime.decodeWords(value)).replace(/[\t\r\n\u2028\u2029]+/g, ' ');
  // eslint-disable-next-line no-control-regex -- control characters are what this removes
  return decoded.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

/** The bytes of a raw header were not UTF-8, so its text is lost where the server's reading may not be. */
const isUnreadable = (value: string): boolean => value.includes('\uFFFD');

/**
 * The raw header's text, or the ENVELOPE's when the header is absent, empty or
 * not readable as UTF-8. The raw header is what the message says; the ENVELOPE
 * is the server's reading of it, and the Sarv server's cuts every character to
 * one byte: a curly apostrophe becomes a control character, an emoji a "<" and
 * a broken byte, Hindi any letter at all — not something to recognise later.
 */
export function preferRawHeader(raw: string | null | undefined, envelope: string | null | undefined): string | null {
  const text = raw ? headerText(raw) : '';
  const fallback = envelope ? headerText(envelope) : '';
  const useEnvelope = !text || (isUnreadable(text) && !isUnreadable(fallback));
  return (useEnvelope && fallback) || text || null;
}

/**
 * The ENVELOPE's addresses with the names the raw header gives them. A name is
 * taken only for the very address it stands next to, so a header the two sides
 * read differently can never put one person's name on another's address; the
 * addresses themselves stay the ENVELOPE's.
 */
export function withHeaderNames(addrs: EmailAddress[], rawHeader: string | null): EmailAddress[] {
  if (!rawHeader) return addrs;
  const names = new Map<string, string[]>();
  for (const { name, address } of parseAddressHeader(rawHeader, { flatten: true })) {
    if (!name || !address) continue;
    const key = address.toLowerCase();
    const known = names.get(key);
    if (known) known.push(name);
    else names.set(key, [name]);
  }
  return addrs.map((addr) => {
    const known = names.get(addr.address.toLowerCase());
    if (!known) return addr;
    // Listed twice under two names: each keeps its own, in order.
    return { ...addr, name: preferRawHeader(known.length > 1 ? known.shift() : known[0], addr.name) };
  });
}

const joinAddresses = (addrs?: EmailAddress[]): string =>
  (addrs ?? []).map((a) => a.address).join(', ');

const namesOf = (addrs?: EmailAddress[]): string =>
  joinNames((addrs ?? []).map((a) => headerText(a.name || a.address)));

/**
 * Resolve the sender from the ENVELOPE `from` list.
 *
 * An UNQUOTED COMMA in a display name (RFC-violating, e.g.
 * `From: Google Cloud Platform, and APIs <CloudPlatform-noreply@google.com>`)
 * makes the IMAP ENVELOPE split one sender into several entries — a name-only
 * fragment (`Google Cloud Platform`) plus the addressed one (`and APIs <addr>`).
 * Reading only `from[0]` then showed a truncated name like "and APIs". So: the
 * real mailbox is the entry that HAS an address, and when at most one entry has
 * an address we treat the whole list as one sender and rejoin the name fragments
 * (in header order). A normal single-entry From is returned unchanged.
 */
function resolveFrom(from?: EmailAddress[]): { address: string; name: string | null } {
  const list = from ?? [];
  if (list.length === 0) return { address: '', name: null };
  const addressed = list.find((a) => a.address);
  const address = addressed?.address || list[0]?.address || '';
  const addressedCount = list.filter((a) => a.address).length;
  let name: string | null;
  if (list.length > 1 && addressedCount <= 1) {
    const parts = list.map((a) => a.name).filter(Boolean) as string[];
    name = parts.length ? parts.join(', ') : (addressed?.name ?? list[0]?.name ?? null);
  } else {
    name = addressed?.name ?? list[0]?.name ?? null;
  }
  return { address, name: name ? headerText(name) || null : null };
}

/**
 * What makes a message without a Message-ID itself: the parts its made-up id
 * is a hash over. The subject is the server's spelling, because rows stored
 * before the raw header was preferred carry an id made from that.
 */
export function messageIdentity(message: IMAPMessage): Parameters<typeof synthesizedMessageId>[0] {
  return {
    fromAddress: message.envelope.from?.[0]?.address,
    internalDate: message.date,
    subject: message.envelope.serverSubject ?? message.envelope.subject,
    toAddress: message.envelope.to?.map((addr) => addr.address).join(','),
    size: message.size,
  };
}

export function mapEnvelopeFields(envelope: IMAPMessage['envelope']): EnvelopeFields {
  const from = resolveFrom(envelope.from);
  return {
    subject: headerText(envelope.subject || ''),
    fromAddress: from.address,
    fromName: from.name,
    toAddress: joinAddresses(envelope.to),
    toNames: namesOf(envelope.to),
    ccAddress: envelope.cc?.length ? joinAddresses(envelope.cc) : null,
    ccNames: envelope.cc?.length ? namesOf(envelope.cc) : null,
    bccAddress: envelope.bcc?.length ? joinAddresses(envelope.bcc) : null,
    bccNames: envelope.bcc?.length ? namesOf(envelope.bcc) : null,
    // Every address asked for, not only the first: a reply goes to all of them.
    replyTo: joinAddresses(envelope.replyTo?.filter((a) => a.address)) || null,
  };
}
