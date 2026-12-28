// What the app alone knows about a message whose row had to go, kept for a while.
//
// When another mail program moves a message, its old folder says "gone" and its
// new folder says "here", in either order and maybe hours apart. Told "gone"
// first, the app removes the row, and with it the label, the snooze and all the
// AI did; the message then came back as if it had just arrived, and the filters
// and the spam list acted on mail the user had filed by hand. So the row's own
// values wait here, by Message-ID, and go back on the same message.

import {
  buildTags,
  classifyFolder,
  createLogger,
  errorDiagnostic,
  FLAG_TAG_NAMES,
  hasTag,
  isDeletedOrJunkCopy,
  parseTags,
  removeTag,
  SNOOZED_TAG,
  type EmailRecord,
} from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { prepared } from '../statement-cache';

import { conversationFoldersIn } from './thread-sql';

const log = createLogger('DepartedMail');

export const DEPARTED_MAIL_TABLE = 'departed_mail_state';

/** How long a message may be on its way from one folder to the next. */
export const DEPARTED_MAIL_KEPT_S = 7 * 86_400;

/**
 * How far apart (seconds) the arrival times of one message may be. A move keeps
 * the server's arrival time; only a copy stored here at send time is a little
 * off. A second mail under a used Message-ID arrives at another time, and must
 * pass the spam filter like any other.
 */
const SAME_ARRIVAL_S = 60;

/** The columns no server holds, and the provider's last word, which the caller refreshes. */
const KEPT_COLUMNS = [
  'snooze_until',
  'server_categories', 'manual_categories', 'gmail_important', 'manual_important', 'importance_score', 'importance_source',
  'ai_processed_at', 'ai_confidence', 'ai_reasoning', 'ai_categories', 'ai_actions', 'ai_parse_failure_count', 'ai_agent_failure_count',
  'agent_status', 'agent_at', 'label_status', 'extraction_status', 'extraction_at',
  'priority_score', 'priority_tier', 'priority_reasoning', 'recommended_action',
  'calendar_added',
  'spam_score', 'spam_reasons', 'spam_user_verdict', 'reputation_checked_at', 'link_reputation_checked_at',
] as const;

type KeptColumns = Partial<Record<(typeof KEPT_COLUMNS)[number], string | number | null>>;

interface KeptState {
  /** Its labels, categories and marks: no folder, no flag, both of which the server says again. */
  tags: string[];
  /** It lay in the Spam folder: whoever takes it out says that it is no spam. */
  wasInSpam?: boolean;
  columns: KeptColumns;
}

export function createDepartedMailTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${DEPARTED_MAIL_TABLE} (
      message_id TEXT PRIMARY KEY,
      date INTEGER NOT NULL,
      left_at INTEGER NOT NULL,
      state TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_departed_mail_left_at ON ${DEPARTED_MAIL_TABLE}(left_at);
  `);
}

/** Forget what nobody came back for. */
export function forgetLongDeparted(db: Database.Database, nowS: number): void {
  prepared(db, `DELETE FROM ${DEPARTED_MAIL_TABLE} WHERE left_at < ?`).run(nowS - DEPARTED_MAIL_KEPT_S);
}

/**
 * This row is about to be removed because the server says the message left
 * `folder`, its last one. `isFolderTag`: the tags that only say where it lay.
 */
export function rememberDeparted(
  db: Database.Database, emailId: string, folder: { path: string }, isFolderTag: (tag: string) => boolean, nowS: number,
): void {
  const row = prepared(db, `SELECT message_id, date, tags, ${KEPT_COLUMNS.join(', ')} FROM emails WHERE id = ?`)
    .get(emailId) as ({ message_id: string; date: number; tags: string } & KeptColumns) | undefined;
  if (!row || hasTag(row.tags, 'draft')) return;
  const columns: KeptColumns = {};
  for (const name of KEPT_COLUMNS) if (row[name] != null) columns[name] = row[name];
  const state: KeptState = {
    tags: parseTags(row.tags).filter((tag) => !isFolderTag(tag) && !(FLAG_TAG_NAMES as readonly string[]).includes(tag)),
    ...(classifyFolder(folder) === 'spam' ? { wasInSpam: true } : {}),
    columns,
  };
  prepared(db, `INSERT OR REPLACE INTO ${DEPARTED_MAIL_TABLE} (message_id, date, left_at, state) VALUES (?, ?, ?, ?)`)
    .run(row.message_id, row.date, nowS, JSON.stringify(state));
}

/**
 * `email` was stored a moment ago. When it is mail that left another folder, its
 * labels, snooze, verdicts and AI marks go back on it, as if the row had moved;
 * answers whether it was. The record is brought up to date with the row. Never
 * throws: what cannot be given back must not keep the mail itself away.
 */
export function giveBackDeparted(db: Database.Database, email: EmailRecord): boolean {
  const kept = prepared(db, `SELECT date, state FROM ${DEPARTED_MAIL_TABLE} WHERE message_id = ?`)
    .get(email.messageId) as { date: number; state: string } | undefined;
  if (!kept || Math.abs(kept.date - email.date) > SAME_ARRIVAL_S) return false;
  prepared(db, `DELETE FROM ${DEPARTED_MAIL_TABLE} WHERE message_id = ?`).run(email.messageId);
  try {
    putBack(db, email, JSON.parse(kept.state) as KeptState);
    return true;
  } catch (error) {
    log.warn('what was kept of a moved message could not be given back; it counts as new:', errorDiagnostic(error));
    return false;
  }
}

function putBack(db: Database.Database, email: EmailRecord, { tags: marks, wasInSpam, columns }: KeptState): void {
  const folders = conversationFoldersIn(db);
  const deleted = isDeletedOrJunkCopy(email.tags, folders);
  let tags = buildTags([...new Set([...parseTags(email.tags), ...marks])]);
  // In its new folder it is spam only if it was called that where it lay. Judged anew,
  // it would be: the sender may have been reported since.
  if (!deleted && (wasInSpam || !marks.includes('spam'))) tags = removeTag(tags, 'spam');
  const asleep = hasTag(tags, SNOOZED_TAG);
  // As every other move there: mail in Trash or Spam does not sleep.
  if (asleep && deleted) {
    tags = removeTag(tags, SNOOZED_TAG);
    columns.snooze_until = null;
  }
  const originalTags = asleep && !deleted ? removeTag(tags, SNOOZED_TAG) : null;

  prepared(db, `UPDATE emails SET tags = @tags, snooze_original_tags = @originalTags, ${KEPT_COLUMNS.map((name) => `${name} = @${name}`).join(', ')} WHERE id = @id`)
    .run({ ...Object.fromEntries(KEPT_COLUMNS.map((name) => [name, columns[name] ?? null])), id: email.id, tags, originalTags });
  Object.assign(email, {
    tags,
    snoozeUntil: columns.snooze_until ?? null,
    snoozeOriginalTags: originalTags,
    spamScore: columns.spam_score ?? null,
    spamUserVerdict: columns.spam_user_verdict ?? null,
  });
}
