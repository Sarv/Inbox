// Counting a whole mailbox again, each message once.
//
// Counts taken as mail arrives are additions, and an addition cannot correct
// itself: whatever was once counted twice stayed twice. This reads every stored
// message exactly once and states the totals, so it can run any number of times.

import { hasTag, parseAddresses, yieldToEventLoop } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import type { ContactRepository, MailCounts } from './contact-repository';
import { peopleInMail, readMailRoles } from './mail-people';

/** Rows read per step. The event loop gets a turn between steps. */
const PAGE_SIZE = 250;

/**
 * Remember, for as long as this database is open, which messages left it. When
 * another mail program moves a message it is deleted here and stored again from
 * its new folder, and a folder the server numbered anew is stored again whole.
 * Those messages were counted when they first came.
 *
 * `in_counts` turns 0 when the mailbox is counted again without the message;
 * `tags` and `folder_id` say where it was. A trigger, because mail is deleted in
 * many places; a TEMP one, because it is only needed until the next recount.
 */
export function watchDepartures(db: Database.Database): void {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS departed_mail (
      message_id TEXT PRIMARY KEY, in_counts INTEGER NOT NULL, tags TEXT, folder_id TEXT, sender TEXT
    ) WITHOUT ROWID;
    CREATE TEMP TRIGGER IF NOT EXISTS trg_departed_mail AFTER DELETE ON main.emails
    WHEN OLD.message_id IS NOT NULL AND instr(COALESCE(OLD.tags, ''), '|draft|') = 0
    BEGIN
      INSERT OR REPLACE INTO departed_mail (message_id, in_counts, tags, folder_id, sender)
      VALUES (OLD.message_id, 1, OLD.tags, OLD.folder_id, LOWER(TRIM(OLD.from_address)));
    END;
  `);
}

/** One message that changed place: its sender, and where it was and is. */
interface RefiledMail {
  id: number;
  message_id: string;
  sender: string;
  old_tags: string | null;
  old_folder_id: string | null;
  new_tags: string | null;
  new_folder_id: string | null;
}

/**
 * Remember which mail changed folder or lost or got the spam tag, until
 * {@link countRefiledMail} has looked at it. Mail in Spam makes nobody a
 * contact, so one that goes there or comes back changes its sender's numbers.
 */
export function watchRefiledMail(db: Database.Database): void {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS refiled_mail (
      id INTEGER PRIMARY KEY, message_id TEXT NOT NULL, sender TEXT NOT NULL,
      old_tags TEXT, old_folder_id TEXT, new_tags TEXT, new_folder_id TEXT, was_spam INTEGER, is_spam INTEGER
    );
    CREATE TEMP TRIGGER IF NOT EXISTS trg_refiled_mail AFTER UPDATE OF folder_id, tags ON main.emails
    WHEN OLD.from_address IS NOT NULL AND (OLD.folder_id IS NOT NEW.folder_id
      OR (instr(LOWER(COALESCE(OLD.tags, '')), 'spam') > 0) != (instr(LOWER(COALESCE(NEW.tags, '')), 'spam') > 0))
    BEGIN
      INSERT INTO refiled_mail (message_id, sender, old_tags, old_folder_id, new_tags, new_folder_id)
      VALUES (NEW.message_id, LOWER(TRIM(OLD.from_address)), OLD.tags, OLD.folder_id, NEW.tags, NEW.folder_id);
    END;
  `);
}

/** Is there mail {@link countRefiledMail} has not looked at yet? */
export const hasRefiledMail = (db: Database.Database): boolean =>
  db.prepare('SELECT 1 FROM temp.refiled_mail LIMIT 1').get() !== undefined;

/** Another program moved this mail: it left this mailbox and was stored again. The same work as a move made here. */
export function noteRefiledMail(
  db: Database.Database,
  sender: string,
  from: { tags: string | null; folder_id: string | null },
  to: { messageId: string; tags: string | null; folderId: string | null },
): void {
  db.prepare('INSERT INTO temp.refiled_mail (message_id, sender, old_tags, old_folder_id, new_tags, new_folder_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(to.messageId, sender.trim().toLowerCase(), from.tags, from.folder_id, to.tags, to.folderId);
}

/**
 * Say of each move not judged yet whether the mail was spam before and is after
 * it, and keep `trashed_spam`: mail that goes from Spam to Trash is still spam,
 * until it is taken out of Trash. Each move is judged once, in order, since the
 * answer depends on what the moves before it left behind.
 */
export function judgeRefiledMail(db: Database.Database): void {
  const moved = db.prepare('SELECT * FROM temp.refiled_mail WHERE was_spam IS NULL ORDER BY id').all() as RefiledMail[];
  if (moved.length === 0) return;
  const roles = readMailRoles(db);
  const remember = db.prepare('INSERT OR IGNORE INTO trashed_spam (message_id) VALUES (?)');
  const forget = db.prepare('DELETE FROM trashed_spam WHERE message_id = ?');
  const judge = db.prepare('UPDATE temp.refiled_mail SET was_spam = ?, is_spam = ? WHERE id = ?');
  db.transaction(() => {
    for (const mail of moved) {
      const was = roles.isSpam(mail.old_tags, mail.old_folder_id, mail.message_id);
      if (!roles.isTrash(mail.new_tags, mail.new_folder_id)) forget.run(mail.message_id);
      else if (was) remember.run(mail.message_id);
      judge.run(was ? 1 : 0, roles.isSpam(mail.new_tags, mail.new_folder_id, mail.message_id) ? 1 : 0, mail.id);
    }
  })();
}

/** Forget the spam in Trash that is gone for good: Trash was emptied, and no program is just moving it. */
export function forgetGoneTrashedSpam(db: Database.Database): void {
  db.prepare(`
    DELETE FROM trashed_spam WHERE message_id NOT IN (SELECT message_id FROM emails)
       AND message_id NOT IN (SELECT message_id FROM temp.departed_mail)
  `).run();
}

/**
 * Count the received mail again of everyone whose mail went into Spam or out of
 * it. Out of it also brings back, or makes, the contact: the user said this is
 * no spam. Deleting spam says no such thing. Totals, not additions, so doing it
 * twice changes nothing. `skip` as for {@link tallyMail}. What was not finished
 * is still noted, and done with the next move, or with the next recount of the
 * whole mailbox.
 */
export async function countRefiledMail(
  getDb: () => Database.Database,
  contacts: ContactRepository,
  skip: { has(id: string): boolean },
): Promise<void> {
  judgeRefiledMail(getDb());
  const done = getDb().prepare('SELECT MAX(id) FROM temp.refiled_mail').pluck().get() as number | null;
  if (done === null) return;
  /** Each sender whose mail changed sides, and whether some of it left Spam. */
  const senders = getDb().prepare(`
    SELECT sender, MAX(was_spam) AS create_contact FROM temp.refiled_mail
     WHERE id <= ? AND was_spam != is_spam GROUP BY sender ORDER BY MIN(id)
  `).all(done) as Array<{ sender: string; create_contact: number }>;
  for (const { sender, create_contact: create } of senders) {
    const tally = await tallyMail(getDb, { skip, full: true, sender });
    await contacts.restateReceived(sender, tally.contacts.get(sender), { create: create === 1, inSpam: tally.spamSenders.has(sender) });
    const counts = tally.senders.get(sender);
    if (counts) await contacts.correctReceivedCounts([{ email: sender, ...counts }]);
    // Counted without what has left the mailbox, so that is new when it comes back.
    getDb().prepare('UPDATE temp.departed_mail SET in_counts = 0 WHERE sender = ?').run(sender);
  }
  getDb().prepare('DELETE FROM temp.refiled_mail WHERE id <= ?').run(done);
}

/** What one mailbox's mail says about one address the user writes to or hears from. */
export interface SenderCounts {
  receivedCount: number;
  readCount: number;
  deletedCount: number;
  repliedCount: number;
  sentToCount: number;
}

export interface MailTally {
  scanned: number;
  contacts: Map<string, MailCounts>;
  senders: Map<string, SenderCounts>;
  /** Everyone some received mail in Spam, or deleted from there, is from. Such mail is in `senders`, not in `contacts`. */
  spamSenders: Set<string>;
}

interface TallyRow {
  rid: number;
  id: string;
  message_id: string;
  folder_id: string | null;
  tags: string | null;
  subject: string | null;
  from_address: string | null;
  from_name: string | null;
  to_address: string | null;
  cc_address: string | null;
  date: number | null;
  in_reply_to?: string | null;
  auth_status?: string | null;
}

/**
 * Every stored message, a page at a time, with a pause between pages. `full`
 * adds the columns that sit behind the message bodies and are slow to read.
 * `sender` (lowercased) reads only what came from that address, through its index.
 */
export async function* mailPages(getDb: () => Database.Database, full: boolean, sender?: string): AsyncGenerator<TallyRow[]> {
  let after = -1;
  for (;;) {
    const rows = getDb().prepare(`
      SELECT rowid AS rid, id, message_id, folder_id, tags, subject, from_address, from_name, to_address, cc_address, date
             ${full ? ', in_reply_to, auth_status' : ''}
        FROM emails WHERE ${sender === undefined ? 'rowid > ? ORDER BY rowid' : 'LOWER(from_address) = ? AND +rowid > ? ORDER BY +rowid'} LIMIT ${PAGE_SIZE}
    `).all(...(sender === undefined ? [after] : [sender, after])) as TallyRow[];
    yield rows;
    if (rows.length < PAGE_SIZE) return;
    after = rows[rows.length - 1].rid;
    await yieldToEventLoop();
  }
}

/**
 * Tally every stored message. `skip` holds the ids of mail still waiting to be
 * counted by its own arrival; it is read live, since mail can arrive between
 * two steps. `full` also reads the columns stored behind the message bodies
 * (whether it is a reply, whether its sender was authenticated), which only a
 * Scan needs: it names contacts and restates replies. `sender` counts only the
 * mail from one address.
 *
 * A failed read throws. A tally of half a mailbox is never returned, because
 * the caller writes it as the truth.
 */
export async function tallyMail(
  getDb: () => Database.Database,
  { skip, full, sender: only }: { skip: { has(id: string): boolean }; full: boolean; sender?: string },
): Promise<MailTally> {
  const tally: MailTally = { scanned: 0, contacts: new Map(), senders: new Map(), spamSenders: new Set() };
  const roles = readMailRoles(getDb());
  const nowSeconds = Math.floor(Date.now() / 1000);
  const sender = (address: string): SenderCounts => {
    const email = address.trim().toLowerCase();
    let counts = tally.senders.get(email);
    if (!counts) {
      counts = { receivedCount: 0, readCount: 0, deletedCount: 0, repliedCount: 0, sentToCount: 0 };
      tally.senders.set(email, counts);
    }
    return counts;
  };

  for await (const rows of mailPages(getDb, full, only)) {
    for (const row of rows) {
      if (skip.has(row.id)) continue;
      tally.scanned += 1;
      const tags = row.tags ?? '';
      const direction = roles.isSent(tags, row.folder_id) ? 'sent' : 'received';
      const date = row.date || nowSeconds;
      const people = peopleInMail({
        fromAddress: row.from_address, fromName: row.from_name, toAddress: row.to_address, ccAddress: row.cc_address,
        authStatus: row.auth_status,
      }, direction);
      const inSpam = direction === 'received' && roles.isSpam(tags, row.folder_id, row.message_id);
      for (const { email, name } of people) {
        if (inSpam) {
          tally.spamSenders.add(email);
          continue;
        }
        const known = tally.contacts.get(email);
        if (!known) {
          tally.contacts.set(email, { sent: 0, received: 0, firstSeen: date, lastSeen: date, name, [direction]: 1 });
          continue;
        }
        known[direction] += 1;
        known.firstSeen = Math.min(known.firstSeen, date);
        known.lastSeen = Math.max(known.lastSeen, date);
        known.name ??= name;
      }
      if (direction === 'sent') {
        const isReply = !!row.in_reply_to || /^Re:/i.test(row.subject || '');
        for (const address of new Set(parseAddresses(row.to_address).map((to) => to.trim().toLowerCase()))) {
          const counts = sender(address);
          counts.sentToCount += 1;
          if (isReply) counts.repliedCount += 1;
        }
      } else if (row.from_address) {
        const counts = sender(row.from_address);
        counts.receivedCount += 1;
        if (hasTag(tags, 'read')) counts.readCount += 1;
        if (roles.isTrash(tags, row.folder_id)) counts.deletedCount += 1;
      }
    }
  }
  return tally;
}
