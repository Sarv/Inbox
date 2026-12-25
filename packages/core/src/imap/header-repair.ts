// The repair of header text stored from a damaged ENVELOPE (see
// preferRawHeader): what one stored row should say, now that its message was
// read again. Pure; the desktop app's header backfill drives it.

import type { IMAPMessage } from '../types/imap';

import { mapEnvelopeFields, type EnvelopeFields } from './envelope-mapper';
import { isStoredAs } from './mail-identity';

/** The columns a header repair may rewrite. Addresses are never among them. */
export type HeaderText = Pick<EnvelopeFields, 'subject' | 'fromName' | 'toNames' | 'ccNames' | 'bccNames' | 'replyTo'>;

/** A stored row as the repair reads it. */
export type StoredHeader = EnvelopeFields & { messageId: string };

const sameAddresses = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * The header text the row should hold, or null when nothing in it changes: the
 * message is another one, or the row is right already. A name list is taken only
 * beside the very addresses the row has, and nothing readable is ever replaced
 * by nothing.
 */
export function repairedHeader(stored: StoredHeader, message: IMAPMessage): HeaderText | null {
  // The row was asked for by UID, and a server that renumbered the folder answers
  // with another message, whose subject would then stand on this row.
  if (!isStoredAs(message, stored.messageId)) return null;
  const read = mapEnvelopeFields(message.envelope);
  const names = (address: 'fromAddress' | 'toAddress' | 'ccAddress' | 'bccAddress', name: 'fromName' | 'toNames' | 'ccNames' | 'bccNames') =>
    (sameAddresses(read[address], stored[address]) && read[name]) || stored[name];
  const next: HeaderText = {
    subject: read.subject || stored.subject,
    fromName: names('fromAddress', 'fromName'),
    toNames: names('toAddress', 'toNames'),
    ccNames: names('ccAddress', 'ccNames'),
    bccNames: names('bccAddress', 'bccNames'),
    replyTo: read.replyTo ?? stored.replyTo,
  };
  const changed = (Object.keys(next) as Array<keyof HeaderText>).some((key) => next[key] !== stored[key]);
  return changed ? next : null;
}
