// Finding the right name for a contact that was stored with a wrong one.
//
// The first name seen for an address is the one the directory keeps, so a name
// stored wrongly stays wrong until somebody reads the mail again.

import { contactNameForAddress, failedAuthentication, holdsDamage, isDamagedCopy, isNoReplyAddress, yieldToEventLoop } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { mailPages } from './contact-recount';
import { peopleInMail, readMailRoles } from './mail-people';

/**
 * Which names to correct: `service` for a machine mailbox shown as its bare
 * domain although it has a display name of its own, `damaged` for a name that
 * came from a damaged header.
 */
export type NameRepair = 'service' | 'damaged';

export interface NamedContact {
  id: string;
  email: string;
  name: string;
}

/** Messages of one sender looked at for a better name, newest first. */
const NEWEST = 20;
/** Lookups done before the event loop gets a turn. */
const LOOKUPS_PER_STEP = 25;

/**
 * The better name for each contact this mailbox has one for, by contact id. A
 * name comes from the newest message that gives a sound one: received mail
 * whose sender was not refused, else mail the user sent them.
 *
 * Contacts whose mail says nothing better are left out. A failed read throws.
 */
export async function findBetterNames(
  getDb: () => Database.Database,
  contacts: readonly NamedContact[],
  repair: NameRepair,
): Promise<Map<string, string>> {
  const better = new Map<string, string>();
  const heard = repair === 'damaged' ? await readNames(getDb) : null;
  const suspects = contacts.filter(({ email, name }) => heard
    ? holdsDamage(name) || heard.beyondLatin.has(email) || isDamagedCopy(name, heard.written.get(email)?.name ?? '')
    : isNoReplyAddress(email) && name === contactNameForAddress(email, null));

  for (const [index, { id, email, name: stored }] of suspects.entries()) {
    if (index > 0 && index % LOOKUPS_PER_STEP === 0) await yieldToEventLoop();
    const isBetter = (name: string | null | undefined): name is string => !!name && name !== stored && !holdsDamage(name)
      && (repair === 'service' || holdsDamage(stored) || isDamagedCopy(stored, name));
    const name = nameFromSender(getDb(), email, isBetter) ?? heard?.written.get(email)?.name;
    if (isBetter(name)) better.set(id, name);
  }
  return better;
}

/** The newest name an address gave itself that `accepts` takes, in mail that did not fail authentication. */
export type NameInMail = (address: string, accepts: (name: string) => boolean) => string | null;

/** {@link NameInMail} for one mailbox. */
export function nameFromSender(db: Database.Database, email: string, accepts: (name: string) => boolean): string | null {
  const rows = db.prepare(`
    SELECT rowid AS rid, from_name FROM emails
    WHERE LOWER(from_address) = ? ORDER BY date DESC LIMIT ${NEWEST}
  `).all(email) as Array<{ rid: number; from_name: string | null }>;
  const refused = db.prepare('SELECT auth_status FROM emails WHERE rowid = ?');
  for (const row of rows) {
    const name = contactNameForAddress(email, row.from_name?.trim());
    // The verdict is stored behind the message's body, so it is read only for a name worth having.
    if (name && accepts(name) && !failedAuthentication((refused.get(row.rid) as { auth_status: string | null }).auth_status)) return name;
  }
  return null;
}

/** The words of a name for comparing it: no case, accents, punctuation or order, and no lone initials. */
const wordsOfName = (name: string): string[] => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1).sort();

/** Are these two spellings of one person's full name? A first name alone is anybody's. */
export function isSameFullName(one: string, other: string): boolean {
  const words = wordsOfName(one);
  return words.length > 1 && words.join(' ') === wordsOfName(other).join(' ');
}

/** Is this address made of that full name: priya.rao@ or raopriya12@ for "Priya Rao"? */
export function isAddressOfName(address: string, fullName: string): boolean {
  const words = wordsOfName(fullName);
  const local = address.slice(0, Math.max(0, address.lastIndexOf('@'))).toLowerCase();
  return words.length > 1 && words.every((word) => local.includes(word));
}

/**
 * One pass over the mailbox: the senders whose name holds a character the
 * damage could have changed, and the newest name the user's own mail gives each
 * person it went to.
 */
async function readNames(getDb: () => Database.Database): Promise<{
  beyondLatin: Set<string>; written: Map<string, { name: string; date: number }>;
}> {
  const beyondLatin = new Set<string>();
  const written = new Map<string, { name: string; date: number }>();
  const roles = readMailRoles(getDb());
  for await (const rows of mailPages(getDb, false)) {
    for (const row of rows) {
      if (/[^\p{ASCII}]/u.test(row.from_name ?? '') && row.from_address) beyondLatin.add(row.from_address.trim().toLowerCase());
      if (!roles.isSent(row.tags, row.folder_id)) continue;
      for (const { email, name } of peopleInMail({ toAddress: row.to_address, ccAddress: row.cc_address }, 'sent')) {
        const date = row.date ?? 0;
        if (name && !holdsDamage(name) && date >= (written.get(email)?.date ?? 0)) written.set(email, { name, date });
      }
    }
  }
  return { beyondLatin, written };
}
