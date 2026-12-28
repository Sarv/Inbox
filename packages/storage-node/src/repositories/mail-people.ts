// Who a stored message counts for, and in which direction. One rule for the
// counting done as mail arrives and for a recount of the whole mailbox: when
// the two disagreed, a contact's numbers depended on which of them ran last.

import {
  classifyFolder,
  contactNameForAddress,
  failedAuthentication,
  hasTag,
  isSentMailFolder,
  parseAddressList,
  parseTags,
} from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { hasSentFolderTag } from './email-repository';

/** Mail the user sent, or mail they received. */
export type MailDirection = 'sent' | 'received';

/** Somebody a message counts for: the lowercased address, and the name the message gives it. */
export interface MailPerson {
  email: string;
  name: string | null;
}

/** The header fields that say who a message is from and to. */
export interface MailPeopleFields {
  fromAddress?: string | null;
  fromName?: string | null;
  toAddress?: string | null;
  ccAddress?: string | null;
  authStatus?: string | null;
}

/** Which of a mailbox's folders hold sent mail, which are Trash, and which are Spam. */
export interface MailRoles {
  isSent(tags: string | null | undefined, folderId?: string | null): boolean;
  isTrash(tags: string | null | undefined, folderId?: string | null): boolean;
  /**
   * In a Spam folder, or marked as spam by the filter and not yet filed there.
   * With a `messageId` also in Trash, when it came there from Spam: deleting
   * spam does not make it ordinary mail (`trashed_spam`, see judgeRefiledMail).
   */
  isSpam(tags: string | null | undefined, folderId?: string | null, messageId?: string | null): boolean;
}

/** Undeliverable system addresses are never contacts. */
export function isExcludedContactAddress(address: string): boolean {
  const lowered = (address ?? '').trim().toLowerCase();
  return !lowered.includes('@') || lowered.includes('mailer-daemon') || lowered.includes('postmaster');
}

/**
 * The people a message counts for, each ONCE. Somebody in both To and Cc, or
 * listed twice in To, still got one message.
 *
 * A received message counts for its sender; a sent one for everyone it went to.
 * A From that failed authentication may be someone else's: it counts as mail
 * from that address, and does not get to name it. A machine mailbox is named by
 * `contactNameForAddress`, never by whoever the message happens to be about.
 */
export function peopleInMail(mail: MailPeopleFields, direction: MailDirection): MailPerson[] {
  const found: Array<{ address: string; name: string | null }> = [];
  if (direction === 'received') {
    if (mail.fromAddress) {
      found.push({ address: mail.fromAddress, name: failedAuthentication(mail.authStatus) ? null : mail.fromName ?? null });
    }
  } else {
    // Names come only from parseAddressList: `to_names` is one comma-joined
    // string, and a name may itself hold a comma ("VIP, Client").
    for (const list of [mail.toAddress, mail.ccAddress]) {
      for (const { address, name } of parseAddressList(list)) if (address) found.push({ address, name: name || null });
    }
  }
  const people = new Map<string, MailPerson>();
  for (const { address, name } of found) {
    if (isExcludedContactAddress(address)) continue;
    const email = address.trim().toLowerCase();
    const known = people.get(email);
    if (known?.name) continue;
    people.set(email, { email, name: contactNameForAddress(address, name) });
  }
  return [...people.values()];
}

/**
 * Read which folders are Sent, Trash and Spam, by role: a Sent folder is
 * "Gesendet" or "INBOX.Sent" on some servers, and mail in it goes TO people.
 * Counted as received, it credited the user's own address and nobody else.
 */
export function readMailRoles(db: Database.Database): MailRoles {
  const rows = db.prepare('SELECT id, path, name, special_use FROM folders').all() as Array<{
    id: string; path: string | null; name: string | null; special_use: string | null;
  }>;
  const sent = { ids: new Set<string>(), paths: new Set<string>() };
  const trash = { ids: new Set<string>(), paths: new Set<string>() };
  const spam = { ids: new Set<string>(), paths: new Set<string>() };
  for (const row of rows) {
    const folder = { path: row.path ?? '', name: row.name ?? undefined, specialUse: row.special_use };
    const lowered = folder.path.toLowerCase();
    if (isSentMailFolder(folder)) {
      sent.ids.add(row.id);
      sent.paths.add(lowered);
    } else if (classifyFolder(folder) === 'spam') {
      spam.ids.add(row.id);
      spam.paths.add(lowered);
    } else if (classifyFolder(folder) === 'trash' || lowered.includes('trash') || lowered.includes('deleted')) {
      trash.ids.add(row.id);
      trash.paths.add(lowered);
    }
  }
  const inRole = (role: typeof sent, tags: string | null | undefined, folderId?: string | null): boolean =>
    (!!folderId && role.ids.has(folderId)) || parseTags(tags ?? '').some((tag) => role.paths.has(tag.toLowerCase()));
  const isTrash = (tags: string | null | undefined, folderId?: string | null): boolean => {
    const lowered = (tags ?? '').toLowerCase();
    return lowered.includes('|trash|') || lowered.includes('|deleted') || inRole(trash, tags, folderId);
  };
  let fromSpam: Database.Statement<[string]> | null = null;
  const cameFromSpam = (messageId: string): boolean => {
    fromSpam ??= db.prepare<[string]>('SELECT 1 FROM trashed_spam WHERE message_id = ?');
    return fromSpam.get(messageId) !== undefined;
  };
  return {
    isSent: (tags, folderId) => hasSentFolderTag(tags ?? '') || inRole(sent, tags, folderId),
    isTrash,
    isSpam: (tags, folderId, messageId) => hasTag(tags ?? '', 'spam') || inRole(spam, tags, folderId)
      || (!!messageId && isTrash(tags, folderId) && cameFromSpam(messageId)),
  };
}
