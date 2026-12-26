/**
 * The mail the AI marked as read by itself and that is still read, so the user can
 * check it (the AI dashboard's "Show the N mails AI marked as read").
 *
 * Read from each email's own record of what the AI did (`emails.ai_actions`, since
 * 1.5.0): an email the user marked unread again, or an undone action, is not in it.
 * A change the user approved on a card is theirs and is not listed.
 */

import { conversationFoldersIn, notSnoozedSql, threadFolderExclusion } from '@sarvinbox/storage-node';

type MailboxDb = Parameters<typeof conversationFoldersIn>[0];

export interface AiMarkedReadEmail {
  id: string;
  subject: string;
  fromName: string;
  fromAddress: string;
  /** When the AI marked it, unix seconds. */
  markedAt: number;
}

/**
 * Mail that is out of sight on purpose is not waiting to be read: what lies in the
 * account's Trash or Spam, whatever they are called there, and what is snoozed.
 */
const markedIn = (db: MailboxDb): string => `
  FROM emails e, json_each(e.ai_actions) AS item
  WHERE e.ai_actions IS NOT NULL AND json_valid(e.ai_actions)
    AND json_extract(item.value, '$.kind') = 'read' AND json_extract(item.value, '$.auto') = 1
    AND instr(e.tags, '|read|') > 0
    ${threadFolderExclusion('e', conversationFoldersIn(db))} AND ${notSnoozedSql('e.tags')}`;

/** How many there are, and the newest `limit` of them. Throws when they cannot be read: "none" would be a false answer. */
export function aiMarkedReadMail(storage: { db?: MailboxDb }, limit = 200): { total: number; emails: AiMarkedReadEmail[] } {
  const db = storage.db;
  if (!db) throw new Error('No mailbox database');
  const marked = markedIn(db);
  const total = (db.prepare(`SELECT COUNT(DISTINCT e.id) AS n ${marked}`).get() as { n: number }).n;
  const emails = db.prepare(`
    SELECT e.id, COALESCE(e.subject, '') AS subject, COALESCE(e.from_name, '') AS fromName, COALESCE(e.from_address, '') AS fromAddress,
      MAX(json_extract(item.value, '$.at')) AS markedAt
    ${marked}
    GROUP BY e.id ORDER BY markedAt DESC LIMIT ?`).all(limit) as AiMarkedReadEmail[];
  return { total, emails };
}
