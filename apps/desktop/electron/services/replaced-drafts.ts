/**
 * Older versions of a draft whose newer version is not on the mail server yet.
 *
 * Every save of a draft writes a new message and removes the one before it.
 * While the account is offline, or the server refuses the new one, the older
 * version is the only copy the server has: it is deleted there once the new one
 * has arrived, not before. What is still to be deleted is written down in the
 * account's own database, so a restart in between changes nothing.
 *
 * Every read throws when the table cannot be read: "nothing is waiting" and "it
 * cannot be read" must never look the same to a caller that deletes.
 */
import { usableUidValidity } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

const TABLE = 'local_replaced_drafts';

/** A server copy to delete later: its Message-ID, and its number in Drafts with the numbering that belongs to. */
export interface ReplacedDraft {
  messageId: string;
  /** 0: no number known, it is found by its Message-ID. */
  uid: number;
  uidValidity: number | null;
}

function exists(db: Database.Database): boolean {
  return !!db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', TABLE);
}

/**
 * `draft` was replaced by the draft `replacedBy`. What `draft` itself had
 * replaced waits for the newest one from now on. `onServer` false: `draft` was
 * never handed to the server, so of itself there is nothing to delete.
 */
export function rememberReplacedDraft(db: Database.Database, draft: ReplacedDraft, replacedBy: string, onServer = true): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (message_id TEXT PRIMARY KEY, uid INTEGER NOT NULL, uid_validity INTEGER, replaced_by TEXT NOT NULL)`);
  db.transaction(() => {
    db.prepare(`UPDATE ${TABLE} SET replaced_by = ? WHERE replaced_by = ?`).run(replacedBy, draft.messageId);
    if (onServer) db.prepare(`INSERT INTO ${TABLE}(message_id, uid, uid_validity, replaced_by) VALUES (?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET uid = excluded.uid, uid_validity = excluded.uid_validity, replaced_by = excluded.replaced_by`)
      .run(draft.messageId, draft.uid, draft.uidValidity, replacedBy);
  })();
}

/** The older versions of these drafts that the server may still hold. */
export function draftsReplacedBy(db: Database.Database, messageIds: readonly string[]): ReplacedDraft[] {
  if (messageIds.length === 0 || !exists(db)) return [];
  const read = db.prepare(`SELECT uid, uid_validity AS uidValidity, message_id AS messageId FROM ${TABLE} WHERE replaced_by = ?`);
  return messageIds.flatMap((messageId) => (read.all(messageId) as ReplacedDraft[])
    .map((row) => ({ ...row, uidValidity: usableUidValidity(row.uidValidity) })));
}

/** The Message-IDs of the drafts whose older versions wait. */
export function awaitedReplacements(db: Database.Database): string[] {
  if (!exists(db)) return [];
  return (db.prepare(`SELECT DISTINCT replaced_by AS id FROM ${TABLE}`).all() as Array<{ id: string }>).map((row) => row.id);
}

/** The server copies of what `messageIds` had replaced are deleted, or their deletion is stored. */
export function forgetReplacedBy(db: Database.Database, messageIds: readonly string[]): void {
  if (messageIds.length === 0 || !exists(db)) return;
  const remove = db.prepare(`DELETE FROM ${TABLE} WHERE replaced_by = ?`);
  db.transaction(() => { for (const messageId of messageIds) remove.run(messageId); })();
}
