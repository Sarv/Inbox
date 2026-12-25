/**
 * The one-time second look at bodies an OLDER build stored (v109).
 *
 * Two things were stored wrongly and only show once a message is looked at
 * again: a message with no text had its whole SOURCE stored as its body, and a
 * file placed inside the text (Apple Mail's inline PDF) was never listed. This
 * module says which messages to look at; `body-reheal-scheduler.ts` in the
 * desktop app does the looking, in the background, and records here how far it
 * got, so a restart continues and a finished mailbox is never walked again.
 *
 * Migration v109 marks a database that already held mail. A database without the
 * marks (a new account) stored everything with the new rules and has nothing to
 * look at again.
 */
import { HEADER_BLOCK_CHARS } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { areBodyLengthsReady, rawBodyLengthExpression } from './body-metrics';
import { BODY_METRICS_STATE_TABLE, cleanBodyExpression, rawBodyExpression } from './body-storage';

/** Stored bodies that are really a message's source. */
export const SOURCE_BODIES_KEY = 'source_bodies_recheck';
/** Files inside the text that were never listed. */
export const INLINE_FILES_KEY = 'inline_files_recheck';

export type RecheckKey = typeof SOURCE_BODIES_KEY | typeof INLINE_FILES_KEY;

const DONE = 'done';

/** Where the newest-first walk is: everything newer than this has been looked at. */
export interface RecheckCursor {
  date: number;
  id: string;
}

export interface RecheckState {
  /** False once finished, and in a database that never needed it. */
  pending: boolean;
  /** Null at the start of the walk. */
  cursor: RecheckCursor | null;
}

/** THROWS when the state cannot be read: "unknown" must not start the walk over. */
export function readRecheckState(db: Database.Database, key: RecheckKey): RecheckState {
  const row = db.prepare(`SELECT value FROM ${BODY_METRICS_STATE_TABLE} WHERE key = ?`).get(key) as { value: string } | undefined;
  if (!row || row.value === DONE) return { pending: false, cursor: null };
  // `<date> <id>`; '' is the start.
  const at = row.value.indexOf(' ');
  const date = Number(row.value.slice(0, at));
  return { pending: true, cursor: at > 0 && Number.isFinite(date) ? { date, id: row.value.slice(at + 1) } : null };
}

/** Record how far the walk is, or that it is finished. */
export function writeRecheckState(db: Database.Database, key: RecheckKey, at: RecheckCursor | 'done'): void {
  db.prepare(
    `INSERT INTO ${BODY_METRICS_STATE_TABLE}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, at === 'done' ? DONE : `${at.date} ${at.id}`);
}

const NEWEST_FIRST = `FROM emails JOIN folders f ON f.id = emails.folder_id
  WHERE emails.date <= @date AND (emails.date < @date OR emails.id < @id)
  ORDER BY emails.date DESC, emails.id DESC LIMIT @limit`;

/** The key right above the newest message. */
const START: RecheckCursor = { date: Number.MAX_SAFE_INTEGER, id: '' };

const from = (cursor: RecheckCursor | null, limit: number) => ({ ...(cursor ?? START), limit });

export interface SourceBodyRow extends RecheckCursor {
  messageId: string | null;
  /**
   * The start of a text body, for `looksLikeMessageSource`; null for any other
   * body, and for a message the server never numbered: what is stored here is
   * then its only copy, and nothing could download it again.
   */
  head: string | null;
}

/** The next messages to test for a stored source, newest first. Bounded: never a whole body. */
export function nextSourceBodyRows(db: Database.Database, cursor: RecheckCursor | null, limit: number): SourceBodyRow[] {
  // The old rule stored the source in both columns, as text; the first line of a
  // source is a header field. The last character read tells a cut text from a whole one.
  const raw = rawBodyExpression('emails');
  return db.prepare(
    `SELECT emails.id, emails.date, emails.message_id AS messageId,
            CASE WHEN emails.uid > 0 AND emails.content_type = 'text' AND substr(${raw}, 1, 80) GLOB '[A-Za-z]*:*'
                  AND substr(${raw}, 1, 80) = substr(${cleanBodyExpression('emails')}, 1, 80)
                 THEN substr(${raw}, 1, ${HEADER_BLOCK_CHARS + 1}) END AS head
     ${NEWEST_FIRST}`,
  ).all(from(cursor, limit)) as SourceBodyRow[];
}

export interface InlineFileRow extends RecheckCursor {
  uid: number;
  folderPath: string;
  threadId: string | null;
  attachmentCount: number;
  /** Whether the body was downloaded; one that was not will be read with the new rule anyway. */
  hasBody: number;
}

/** The next messages whose structure to compare with what was stored, newest first. */
export function nextInlineFileRows(db: Database.Database, cursor: RecheckCursor | null, limit: number): InlineFileRow[] {
  return db.prepare(
    `SELECT emails.id, emails.date, COALESCE(emails.uid, 0) AS uid, f.path AS folderPath, emails.thread_id AS threadId,
            COALESCE(emails.attachment_count, 0) AS attachmentCount,
            COALESCE(${rawBodyLengthExpression('emails', areBodyLengthsReady(db))}, 0) > 0 AS hasBody
     ${NEWEST_FIRST}`,
  ).all(from(cursor, limit)) as InlineFileRow[];
}
