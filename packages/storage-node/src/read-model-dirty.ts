import type Database from 'better-sqlite3';

import { EMAIL_TAGS_TABLE } from './repositories/tag-membership';

/**
 * Queue every thread that has an email tagged `|tag|` for a read-model rebuild.
 *
 * A change to the category DEFINITIONS (one added, deleted, or seeded by a
 * migration) changes what a thread's `has_category` rollup derives to without
 * writing any `emails` row, so the emails triggers that normally fill
 * `read_model_dirty` never fire. This is how such a change reaches the read
 * model. Returns how many threads were newly queued.
 */
export function enqueueThreadsTaggedWith(db: Database.Database, tag: string): number {
  if (!tag) return 0;
  return db
    .prepare(
      "INSERT OR IGNORE INTO read_model_dirty(thread_id) SELECT DISTINCT thread_id FROM emails WHERE instr(tags, '|' || ? || '|') > 0",
    )
    .run(tag).changes;
}

/**
 * Queue every thread with mail in the folder `path`, for a change to the folder
 * list that decides where that mail is shown (the folder became the account's
 * Trash). Reads the tag index, not the mail. Returns how many were newly queued.
 */
export function enqueueThreadsInFolder(db: Database.Database, path: string): number {
  // Asked first: a new account has no mail yet, and this runs with every folder sync.
  const tagged = db.prepare(`SELECT 1 FROM ${EMAIL_TAGS_TABLE} WHERE tag = ? LIMIT 1`).get(path);
  if (!tagged) return 0;
  return db
    .prepare(
      `INSERT OR IGNORE INTO read_model_dirty(thread_id)
       SELECT DISTINCT e.thread_id FROM ${EMAIL_TAGS_TABLE} t JOIN emails e ON e.id = t.email_id WHERE t.tag = ?`,
    )
    .run(path).changes;
}
