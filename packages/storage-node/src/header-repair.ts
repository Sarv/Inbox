/**
 * Storage side of the header repair: rows whose subject and names were stored
 * from a server's damaged ENVELOPE are read again from the raw headers, newest
 * first. This file says which rows are next, writes what was read, and keeps
 * the position, so the repair can stop at any moment and go on from there.
 *
 * The position lives in the account's own database (`read_model_state`, a small
 * key/value table), written in the same transaction as the rows: a position
 * without its rows would skip mail, rows without their position only cost a
 * second read. Once `done`, the state is the account's "header repair done"
 * mark: `SQLiteStorage.isHeaderRepairDone()`.
 */
import type { HeaderText, StoredHeader } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { accountDraftRowSql } from './repositories/thread-sql';
import { prepared } from './statement-cache';
import { writeThreadKey } from './thread-keys';

const STATE_KEY = 'header_repair';

/** Rows looked at in one read, so a long run of rows with nothing to repair never blocks. */
const SCAN_ROWS = 500;
/** Newest rows searched for the marks of the damage. */
const EVIDENCE_ROWS = 2000;
/**
 * Control characters other than tab and line breaks: what is left of a letter
 * whose first byte was cut off (a curly apostrophe becomes U+0019, a long dash
 * U+0013). No mail program writes them into a subject.
 */
const DAMAGED_GLOB = '*[\u0001-\u0008\u000e-\u001f\u007f-\u009f]*';

/** Where the repair stands: the last row it looked at, or that it is finished. */
export type HeaderRepairState =
  | { done: true }
  | { done: false; date: number; id: string; /** Times the rows after this one were asked for in vain. */ tries: number };

/** The state before the first row: every row is older than this one. */
export const HEADER_REPAIR_START: HeaderRepairState & { done: false } = { done: false, date: Number.MAX_SAFE_INTEGER, id: '', tries: 0 };

/** One row to ask the server about again, with what it says today. */
export type HeaderRepairRow = StoredHeader & { id: string; uid: number; folderPath: string };

/** What one step writes: a row's id and its new header text. */
export type RepairedHeaderRow = HeaderText & { id: string };

/**
 * The stored state, or null when the repair never started here. THROWS when the
 * database cannot be read; a value that makes no sense starts over, which costs
 * time and nothing else.
 */
export function readHeaderRepairState(db: Database.Database): HeaderRepairState | null {
  const row = prepared(db, 'SELECT value FROM read_model_state WHERE key = ?').get(STATE_KEY) as { value: string } | undefined;
  if (!row) return null;
  try {
    const state = JSON.parse(row.value) as { done?: unknown; date?: unknown; id?: unknown; tries?: unknown };
    if (state.done === true) return { done: true };
    if (Number.isFinite(state.date) && typeof state.id === 'string') {
      return { done: false, date: state.date as number, id: state.id, tries: Number.isFinite(state.tries) ? state.tries as number : 0 };
    }
  } catch { /* not ours any more: start over */ }
  return null;
}

/** Was anything stored before `before` (unix seconds)? Asked of the narrow key table, never of the mail itself. */
export function hasMailStoredBefore(db: Database.Database, before: number): boolean {
  return prepared(db, 'SELECT 1 FROM email_thread_keys WHERE created_at < ? LIMIT 1').get(before) !== undefined;
}

/** How many of the newest subjects show the marks of the damage. */
export function countDamagedSubjects(db: Database.Database): number {
  return (prepared(db, `
    SELECT COUNT(*) AS n FROM (SELECT subject FROM emails ORDER BY date DESC LIMIT ${EVIDENCE_ROWS})
     WHERE subject GLOB ?
  `).get(DAMAGED_GLOB) as { n: number }).n;
}

/**
 * The next rows to read again after `position`, newest first, at most `limit`,
 * and the state to store once they are written.
 *
 * Left out: rows with no server UID, rows stored since `before` (this version
 * wrote them, and reads headers rightly), and drafts, whose text is the user's
 * own and can be newer here than on the server.
 */
export function nextHeaderRepairRows(
  db: Database.Database,
  position: HeaderRepairState & { done: false },
  before: number,
  limit: number,
): { rows: HeaderRepairRow[]; next: HeaderRepairState } {
  const scanned = prepared(db, `
    SELECT e.id, e.uid, e.date, e.created_at AS createdAt, f.path AS folderPath,
           ${accountDraftRowSql(db, 'e')} AS isDraft,
           e.message_id AS messageId, e.subject, e.from_address AS fromAddress, e.from_name AS fromName,
           e.to_address AS toAddress, e.to_names AS toNames, e.cc_address AS ccAddress, e.cc_names AS ccNames,
           e.bcc_address AS bccAddress, e.bcc_names AS bccNames, e.reply_to AS replyTo
      FROM emails e CROSS JOIN folders f ON f.id = e.folder_id
     WHERE e.date <= @date AND (e.date < @date OR e.id < @id)
     ORDER BY e.date DESC, e.id DESC LIMIT ${SCAN_ROWS}
  `).all({ date: position.date, id: position.id }) as Array<HeaderRepairRow & { date: number; createdAt: number; isDraft: 0 | 1 | null }>;

  const rows: HeaderRepairRow[] = [];
  let last: { date: number; id: string } | null = null;
  for (const { date, createdAt, isDraft, ...row } of scanned) {
    if (rows.length === limit) return { rows, next: { done: false, ...last!, tries: 0 } };
    last = { date, id: row.id };
    if (row.uid > 0 && createdAt < before && !isDraft) rows.push(row);
  }
  if (scanned.length < SCAN_ROWS) return { rows, next: { done: true } };
  return { rows, next: { done: false, ...last!, tries: 0 } };
}

/**
 * Write repaired rows and the position they bring the repair to, as one unit.
 * Must run inside the caller's transaction, which also refreshes the threads in
 * `retitled`.
 *
 * The search index follows through its own trigger. The key a reply finds its
 * conversation by does not, nor does the sender a conversation is listed under,
 * so both are written here.
 */
export function writeHeaderRepair(
  db: Database.Database,
  rows: readonly RepairedHeaderRow[],
  state: HeaderRepairState,
): { changed: number; retitled: Set<string> } {
  const retitled = new Set<string>();
  let changed = 0;
  for (const row of rows) {
    const stored = prepared(db, 'SELECT thread_id AS threadId, subject, date FROM emails WHERE id = ?')
      .get(row.id) as { threadId: string; subject: string | null; date: number } | undefined;
    if (!stored) continue; // deleted while its headers were on the way
    prepared(db, `
      UPDATE emails SET subject = @subject, from_name = @fromName, to_names = @toNames,
             cc_names = @ccNames, bcc_names = @bccNames, reply_to = @replyTo
       WHERE id = @id
    `).run(row);
    prepared(db, 'INSERT OR IGNORE INTO read_model_dirty(thread_id) VALUES (?)').run(stored.threadId);
    if (stored.subject !== row.subject) {
      writeThreadKey(db, { id: row.id, subject: row.subject, date: stored.date });
      retitled.add(stored.threadId);
    }
    changed += 1;
  }
  prepared(db, `
    INSERT INTO read_model_state(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(STATE_KEY, JSON.stringify(state));
  return { changed, retitled };
}
