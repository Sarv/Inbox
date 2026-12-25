// Read-model derivation & maintenance — the write-side of the fan-out-on-write
// design in docs/READ_MODEL_PLAN.md.
//
// Every list-mutating repository method funnels the affected thread ids through
// rebuildThread(s) so `threads` (denormalized flags) + `thread_folders` (the
// per-(folder,thread) materialized index) + `thread_categories` stay in sync,
// letting list reads be flat indexed scans instead of GROUP BY + correlated
// EXISTS. The derivation is deterministic from a thread's `emails` rows, so a
// rebuild is idempotent and safe to run any number of times (backfill, self-heal).
//
// Semantics are kept byte-for-byte compatible with the legacy query helpers in
// thread-sql.ts so the new path can never disagree with the old one during the
// fallback window:
//   - "LIVE" (flag scope) excludes Trash/Spam/Junk/Deleted copies (and |deleted|),
//     matching threadFolderExclusion / threadTagExists: the standard names and the
//     account's own Trash and Spam. This is the CONVERSATION-wide scope, written
//     to `threads`.
//   - Per-folder rows use the folder-local listing scope (the listingExclusion
//     set), matching getByFolder / the section inner query's per-email WHERE. That
//     governs which folders the thread lists in *and* their unread flags — see
//     the per-folder accumulation in deriveRollup.
//   - A snoozed copy lists in no folder but Trash and Spam (core `snoozeHidesIn`),
//     so a conversation leaves a folder's list and count while everything it has
//     there is snoozed, and a new reply brings it back.
//   - Their date and priority, which ORDER the list, are the CONVERSATION's:
//     the newest date and the highest score of the rows the list loads for it
//     (all but its Trash and Spam copies; all of them in those two folders),
//     because that is what the row shows and what the window sorts by (core
//     `thread-order.ts`). Folder-local values cut a page by one date and showed
//     it by another: a thread the user had just answered read "5:39 PM" on page 2.
//     A trashed reply does not count: it kept an old thread on top of the list.
//   - Every date is Unix SECONDS, emails.date or the moment the mail came back
//     from a snooze (core `listDateOf`).

// `fnv1a32` is core's shared hash (also the first-email split's source
// fingerprint). The stored `state_version` values depend on it,
// so it must stay ONE implementation — a copy that drifted would read every
// thread as changed and rebuild the mailbox.
import {
  createLogger, deletedOrJunkPaths, fnv1a32, isDraftRow, isReceivedCopy, isSnoozedCopy, listDateOf, snoozeHidesIn, unreadStateOf,
  type ConversationFolders, type UnreadState,
} from '@sarvinbox/core';
import type Database from 'better-sqlite3';


import { prepared } from '../statement-cache';

import { conversationFoldersIn, isShadowedInFolder, returnedAtOf } from './thread-sql';

const logger = createLogger('thread-rollup');

/** Flag tokens carried inside the pipe-delimited `emails.tags` column. */
const TAG_READ = 'read';
const TAG_STARRED = 'starred';
const TAG_IMPORTANT = 'important';
const TAG_DRAFT = 'draft';
/** Folder-path tokens that mark an unsent draft (draft tag + a Drafts folder). */
const DRAFTS_FOLDER_PATHS = ['Drafts', '[Gmail]/Drafts'];

/** Row shape read from `emails` for derivation. */
export interface RollupEmailRow {
  id: string;
  message_id: string;
  tags: string;
  date: number;            // unix seconds
  has_attachments: number; // 0 | 1
  priority_score: number | null;
  from_name: string | null;
  from_address: string;
  subject: string | null;
  updated_at: number;      // unix seconds
  snooze_until?: number | null;         // unix seconds
  snooze_original_tags?: string | null;
}

/** Per-(folder,thread) projection — one materialized `thread_folders` row. */
export interface ThreadFolderRollup {
  folderId: string;
  lastMessageDate: number;
  maxPriorityScore: number;
  hasUnread: boolean;
  hasImportant: boolean;
  hasImportantUnread: boolean;
  hasFlagged: boolean;
  hasAttachment: boolean;
  hasDraft: boolean;
  hasCategory: boolean;
}

/** The fully-derived state of ONE conversation. */
export interface ThreadRollup {
  threadId: string;
  hasEmails: boolean;         // false => the thread has no rows; caller clears read-model
  subject: string;
  firstMessageId: string;
  lastMessageId: string;
  lastMessageDate: number;    // unix seconds, its time in the lists: LIVE rows (fallback: any)
  liveMessageCount: number;
  firstSender: string | null;
  lastSender: string | null;
  maxPriorityScore: number;
  hasUnread: boolean;
  hasImportant: boolean;
  hasImportantUnread: boolean;
  hasFlagged: boolean;
  hasAttachment: boolean;
  hasDraft: boolean;
  /**
   * Starred and Important leave it out until it is back: all the mail the user
   * RECEIVED in it is snoozed. A reply they sent since does not wake it; what
   * they sent decides only where they received nothing.
   */
  asleep: boolean;
  categories: string[];       // => has_category = categories.length > 0
  folders: ThreadFolderRollup[];
  stateVersion: number;       // FNV-1a over (id, updated_at, flags) of all rows
}

/** Cached lookups shared across a rebuild batch (avoids re-querying per thread). */
export interface RollupContext {
  /** folder path -> folder id (only folders that exist locally are mappable). */
  folderPaths: Map<string, string>;
  /** every defined AI category slug (enabled or not — a disabled-but-tagged
   *  category still renders a badge, so it counts as "labelled"). */
  categorySlugs: Set<string>;
  /** The account's own Trash, Spam, Drafts and Sent paths. Omitted: the standard names only. */
  folders?: ConversationFolders;
}

/** Split a pipe-delimited tags string into its token set. */
function tokenize(tags: string): Set<string> {
  const out = new Set<string>();
  for (const t of tags.split('|')) if (t) out.add(t);
  return out;
}

const senderOf = (r: RollupEmailRow): string | null => r.from_name || r.from_address || null;

/**
 * True when this copy counts toward conversation-wide flag state. Matches the
 * legacy `threadTagExists` / `threadFolderExclusion` scope: excludes only the
 * Trash/Spam/Junk/Deleted-Items *folders*. It deliberately does NOT exclude the
 * bare `|deleted|` tag — legacy's starred/important EXISTS predicates ignore it,
 * and only the unread computation (`liveUnreadSum`) additionally drops `|deleted|`
 * (applied at the hasUnread site below). Getting this wrong hid starred mail that
 * carried a `|deleted|` tag (an un-expunged \Deleted copy).
 */
function isFolderLive(tokens: Set<string>, excluded: readonly string[]): boolean {
  return !excluded.some((folder) => tokens.has(folder));
}

/** Folder-local state accumulated across a thread's copies in ONE folder. */
const emptyFolderAcc = (): UnreadState => ({ unread: false, importantUnread: false });

/** True when this copy is a genuine UNSENT draft (draft tag + a Drafts folder). */
function isUnsentDraft(tokens: Set<string>): boolean {
  return tokens.has(TAG_DRAFT) && DRAFTS_FOLDER_PATHS.some((p) => tokens.has(p));
}

/**
 * Derive a thread's full rollup from its email rows. Pure — no I/O — so it's
 * directly unit-testable with synthetic rows. Rows may arrive in any order.
 */
export function deriveRollup(threadId: string, rows: RollupEmailRow[], ctx: RollupContext): ThreadRollup {
  if (rows.length === 0) {
    return {
      threadId, hasEmails: false, subject: '', firstMessageId: '', lastMessageId: '',
      lastMessageDate: 0, liveMessageCount: 0, firstSender: null, lastSender: null,
      maxPriorityScore: 0, hasUnread: false, hasImportant: false, hasImportantUnread: false,
      hasFlagged: false, hasAttachment: false, hasDraft: false, asleep: false, categories: [],
      folders: [], stateVersion: 0,
    };
  }

  // Conversation-wide LIVE flags + per-folder accumulation in one pass.
  let hasUnread = false, hasImportant = false, hasImportantUnread = false;
  let hasFlagged = false, hasAttachment = false, hasDraft = false;
  let liveMessageCount = 0;
  let anyMessage = false, anyAwake = false, anyReceived = false, receivedAwake = false;
  // Its place in a list, over the LIVE rows and over all of them.
  let liveListDate = -Infinity, listDate = -Infinity, liveScore = 0, score = 0;
  const excluded = deletedOrJunkPaths(ctx.folders);
  const categories = new Set<string>();
  // path -> accumulated folder-local state
  const folderAcc = new Map<string, UnreadState>();
  // sender bookkeeping over LIVE copies
  let firstSender: string | null = null, lastSender: string | null = null;
  let firstDate = Infinity, lastDate = -Infinity;

  // Stable hash inputs + subject/message-id extremes over ALL rows (any scope).
  const hashParts: string[] = [];
  let oldest: RollupEmailRow = rows[0];
  let newest: RollupEmailRow = rows[0];

  for (const r of rows) {
    const tokens = tokenize(r.tags);
    const read = tokens.has(TAG_READ);
    const starred = tokens.has(TAG_STARRED);
    const important = tokens.has(TAG_IMPORTANT);
    const draft = isUnsentDraft(tokens);
    const attachment = r.has_attachments === 1;
    const own = unreadStateOf((tag) => tokens.has(tag));
    const live = isFolderLive(tokens, excluded);
    const snoozed = isSnoozedCopy({ tags: r.tags, snoozeUntil: r.snooze_until });

    // stateVersion input: id + updated_at + a compact flag mask.
    const mask =
      (read ? 1 : 0) | (starred ? 2 : 0) | (important ? 4 : 0) |
      (draft ? 8 : 0) | (attachment ? 16 : 0) | (live ? 32 : 0);
    hashParts.push(`${r.id}:${r.updated_at}:${mask}`);

    if (r.date < oldest.date) oldest = r;
    if (r.date > newest.date) newest = r;
    const shownAt = listDateOf({ date: r.date, returnedAt: returnedAtOf(r) });
    listDate = Math.max(listDate, shownAt);
    score = Math.max(score, r.priority_score ?? 0);

    if (live) {
      // Unread mirrors liveUnreadSum, which ALSO drops |deleted|; the other flags
      // mirror threadTagExists, which does not.
      if (own.unread) hasUnread = true;
      if (important) hasImportant = true;
      if (own.importantUnread) hasImportantUnread = true;
      if (starred) hasFlagged = true;
      if (attachment) hasAttachment = true;
      for (const slug of ctx.categorySlugs) if (tokens.has(slug)) categories.add(slug);
      if (!draft) liveMessageCount++;
      liveListDate = Math.max(liveListDate, shownAt);
      liveScore = Math.max(liveScore, r.priority_score ?? 0);
      // A draft reply neither sleeps nor keeps its conversation awake.
      if (!isDraftRow(r.tags, ctx.folders)) {
        const received = isReceivedCopy(r.tags, ctx.folders);
        anyMessage = true;
        anyAwake ||= !snoozed;
        anyReceived ||= received;
        receivedAwake ||= received && !snoozed;
      }
      if (r.date < firstDate) { firstDate = r.date; firstSender = senderOf(r); }
      if (r.date > lastDate) { lastDate = r.date; lastSender = senderOf(r); }
    }
    if (draft) hasDraft = true;

    // Per-folder projection: for each folder this copy belongs to, if the copy is
    // "listable in that folder" (not shadowed by another special folder), the
    // conversation lists there. Only folders that exist locally are mappable.
    for (const token of tokens) {
      if (!ctx.folderPaths.has(token)) continue;           // not a known folder path
      if (isShadowedInFolder(tokens, token, ctx.folders)) continue; // hidden by another special folder
      if (snoozed && snoozeHidesIn(token, ctx.folders)) continue;   // in no list until its time
      const acc = folderAcc.get(token) ?? emptyFolderAcc();
      // Unread is folder-LOCAL, under this same listing scope — NOT the
      // conversation-wide LIVE flag. The LIVE scope drops every Trash/Spam/Junk
      // copy unconditionally, so a thread that lives only in Trash produced
      // has_unread = 0 on its own Trash row and the badge (which counts exactly
      // these rows) could never be anything but 0, while Trash's list showed the
      // messages as unread. Same flag rule as unreadInFolderPredicate — not read,
      // not \Deleted — so the read-model badge and the tags badge agree by
      // construction rather than by coincidence.
      if (own.unread) acc.unread = true;
      // The conversation-wide rule above (which ignores |deleted|), moved to
      // this scope. The window asks the same of its rows (core `unreadInList`),
      // and the grouped fallback does (LISTED_IMPORTANT_UNREAD).
      if (own.importantUnread) acc.importantUnread = true;
      folderAcc.set(token, acc);
    }
  }

  if (liveListDate === -Infinity) { liveListDate = listDate; liveScore = score; } // all of it is in Trash or Spam

  const folders: ThreadFolderRollup[] = [];
  for (const [path, acc] of folderAcc) {
    folders.push({
      folderId: ctx.folderPaths.get(path)!,
      // The conversation's, not this folder's: the row's own time and score.
      // Trash and Spam load every copy of it, the other lists all but those two's.
      ...(excluded.includes(path)
        ? { lastMessageDate: listDate, maxPriorityScore: score }
        : { lastMessageDate: liveListDate, maxPriorityScore: liveScore }),
      // Unread is folder-local (see the accumulation above) so a folder's badge
      // can never disagree with its own list. The remaining flags stay
      // conversation-wide LIVE — that is what the sectioned-inbox predicates
      // test, and none of them has a per-folder count behind it.
      hasUnread: acc.unread,
      hasImportantUnread: acc.importantUnread,
      hasImportant, hasFlagged, hasAttachment, hasDraft,
      hasCategory: categories.size > 0,
    });
  }

  hashParts.sort();

  return {
    threadId,
    hasEmails: true,
    subject: newest.subject ?? '',
    firstMessageId: oldest.message_id,
    lastMessageId: newest.message_id,
    lastMessageDate: liveListDate,
    liveMessageCount,
    firstSender,
    lastSender,
    maxPriorityScore: liveScore,
    hasUnread, hasImportant, hasImportantUnread, hasFlagged, hasAttachment, hasDraft,
    asleep: anyMessage && !receivedAwake && (anyReceived || !anyAwake),
    categories: [...categories],
    folders,
    stateVersion: fnv1a32(hashParts.join('\n')),
  };
}

// ---------------------------------------------------------------------------
// I/O layer
// ---------------------------------------------------------------------------

/** Build the shared lookup context once per rebuild batch. */
export function buildRollupContext(db: Database.Database): RollupContext {
  const folderPaths = new Map<string, string>();
  for (const f of db.prepare('SELECT id, path FROM folders').all() as { id: string; path: string }[]) {
    folderPaths.set(f.path, f.id);
  }
  const categorySlugs = new Set<string>();
  for (const c of db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[]) {
    categorySlugs.add(c.slug);
  }
  return { folderPaths, categorySlugs, folders: conversationFoldersIn(db) };
}

/** Read a thread's email rows and derive its rollup (no writes). */
export function computeThreadRollup(db: Database.Database, threadId: string, ctx?: RollupContext): ThreadRollup {
  const context = ctx ?? buildRollupContext(db);
  // Cached, not re-prepared: this runs once PER THREAD inside the drain loop, so
  // a fresh prepare() here is a parse+plan on every iteration of a backfill that
  // walks every thread in the database.
  const rows = prepared(
    db,
    `SELECT id, message_id, tags, date, has_attachments, priority_score,
            from_name, from_address, subject, updated_at, snooze_until, snooze_original_tags
       FROM emails WHERE thread_id = ?`,
  ).all(threadId) as RollupEmailRow[];
  return deriveRollup(threadId, rows, context);
}

/**
 * BEGIN IMMEDIATE — acquire the RESERVED lock up front so the sync writer never
 * deadlocks against a reader that opened a DEFERRED txn first. Nested calls run
 * as savepoints (better-sqlite3 ignores the mode when already in a txn), so this
 * composes with a caller that already wrapped a batch.
 */
export function withImmediateTxn<T>(db: Database.Database, fn: () => T): T {
  let result: T;
  const tx = db.transaction(() => { result = fn(); });
  tx.immediate();
  return result!;
}

/** Prepared writers bound to one connection, reused across a rebuild batch. */
function makeWriter(db: Database.Database) {
  const upsertThread = db.prepare(`
    INSERT INTO threads (
      id, subject, first_message_id, last_message_id, last_message_date, message_count,
      has_unread, has_flagged, has_important, has_important_unread, has_attachment,
      has_draft, has_category, max_priority_score, first_sender, last_sender,
      live_message_count, state_version
    ) VALUES (
      @id, @subject, @firstMessageId, @lastMessageId, @lastMessageDate, @liveMessageCount,
      @hasUnread, @hasFlagged, @hasImportant, @hasImportantUnread, @hasAttachment,
      @hasDraft, @hasCategory, @maxPriorityScore, @firstSender, @lastSender,
      @liveMessageCount, @stateVersion
    )
    ON CONFLICT(id) DO UPDATE SET
      -- Own only the read-model columns; subject/message-ids/message_count/
      -- participants stay owned by the thread-building path to avoid two writers
      -- fighting over the same column. last_message_date orders All Email, Starred
      -- and Important: every writer of it uses the same rule (threadLastDateSql).
      last_message_date = excluded.last_message_date,
      has_unread = excluded.has_unread,
      has_flagged = excluded.has_flagged,
      has_important = excluded.has_important,
      has_important_unread = excluded.has_important_unread,
      has_attachment = excluded.has_attachment,
      has_draft = excluded.has_draft,
      has_category = excluded.has_category,
      max_priority_score = excluded.max_priority_score,
      first_sender = excluded.first_sender,
      last_sender = excluded.last_sender,
      live_message_count = excluded.live_message_count,
      state_version = excluded.state_version
  `);
  // A conversation with no mail left is no conversation: its row kept the counts
  // of Starred and Important above their lists. Asked again in the statement,
  // because deleting a threads row deletes the mail that still points at it.
  const dropThread = db.prepare('DELETE FROM threads WHERE id = @id AND NOT EXISTS (SELECT 1 FROM emails WHERE thread_id = @id)');
  const clearFolders = db.prepare('DELETE FROM thread_folders WHERE thread_id = ?');
  const clearCategories = db.prepare('DELETE FROM thread_categories WHERE thread_id = ?');
  const insertFolder = db.prepare(`
    INSERT INTO thread_folders (
      folder_id, thread_id, last_message_date, max_priority_score,
      has_unread, has_important, has_important_unread, has_flagged,
      has_attachment, has_draft, has_category
    ) VALUES (
      @folderId, @threadId, @lastMessageDate, @maxPriorityScore,
      @hasUnread, @hasImportant, @hasImportantUnread, @hasFlagged,
      @hasAttachment, @hasDraft, @hasCategory
    )
  `);
  const insertCategory = db.prepare('INSERT INTO thread_categories (thread_id, slug) VALUES (?, ?)');

  const b = (v: boolean) => (v ? 1 : 0);

  return (r: ThreadRollup): void => {
    // A thread with no rows left (all deleted) — clear its read-model presence.
    clearFolders.run(r.threadId);
    clearCategories.run(r.threadId);
    if (!r.hasEmails) {
      dropThread.run({ id: r.threadId });
      return;
    }

    upsertThread.run({
      id: r.threadId,
      subject: r.subject,
      firstMessageId: r.firstMessageId,
      lastMessageId: r.lastMessageId,
      lastMessageDate: r.lastMessageDate,
      liveMessageCount: r.liveMessageCount,
      hasUnread: b(r.hasUnread),
      hasFlagged: b(r.hasFlagged && !r.asleep),
      hasImportant: b(r.hasImportant && !r.asleep),
      hasImportantUnread: b(r.hasImportantUnread && !r.asleep),
      hasAttachment: b(r.hasAttachment),
      hasDraft: b(r.hasDraft),
      hasCategory: b(r.categories.length > 0),
      maxPriorityScore: r.maxPriorityScore,
      firstSender: r.firstSender,
      lastSender: r.lastSender,
      stateVersion: r.stateVersion,
    });

    for (const f of r.folders) {
      insertFolder.run({
        folderId: f.folderId,
        threadId: r.threadId,
        lastMessageDate: f.lastMessageDate,
        maxPriorityScore: f.maxPriorityScore,
        hasUnread: b(f.hasUnread),
        hasImportant: b(f.hasImportant),
        hasImportantUnread: b(f.hasImportantUnread),
        hasFlagged: b(f.hasFlagged),
        hasAttachment: b(f.hasAttachment),
        hasDraft: b(f.hasDraft),
        hasCategory: b(f.hasCategory),
      });
    }
    for (const slug of r.categories) insertCategory.run(r.threadId, slug);
  };
}

/** Recompute & persist ONE thread's read-model rows. Idempotent. */
export function rebuildThread(db: Database.Database, threadId: string, ctx?: RollupContext): void {
  const context = ctx ?? buildRollupContext(db);
  const write = makeWriter(db);
  withImmediateTxn(db, () => write(computeThreadRollup(db, threadId, context)));
}

/**
 * Recompute & persist many threads in ONE transaction (batch ingest / backfill).
 *
 * `budgetMs` caps how long the synchronous loop may hold the thread: once the
 * budget is spent the loop stops early and returns HOW MANY it actually rebuilt,
 * leaving the rest for the caller's next pass. It is a TIME budget rather than a
 * row count on purpose — per-thread cost varies by orders of magnitude (a
 * two-message thread against a nine-hundred-message one), so "N threads" bounds
 * nothing about how long the event loop is held. Omit it for the unpaced,
 * run-to-completion behaviour (ingest, shutdown flush, tests).
 *
 * The deadline is only consulted AFTER a thread is written, so a budget of 0
 * still makes progress and can never livelock the queue.
 */
export function rebuildThreads(
  db: Database.Database,
  threadIds: Iterable<string>,
  ctx?: RollupContext,
  budgetMs?: number,
): number {
  const ids = [...new Set(threadIds)];
  if (ids.length === 0) return 0;
  const context = ctx ?? buildRollupContext(db);
  const write = makeWriter(db);
  const deadline = typeof budgetMs === 'number' && Number.isFinite(budgetMs) ? Date.now() + budgetMs : null;
  let built = 0;
  withImmediateTxn(db, () => {
    for (const id of ids) {
      write(computeThreadRollup(db, id, context));
      built++;
      if (deadline !== null && built < ids.length && Date.now() >= deadline) break;
    }
  });
  return built;
}

/**
 * Cheap drift check for lazy self-healing: recompute the thread's stateVersion +
 * live count and compare to what's stored. Returns true when they match (no
 * rebuild needed). A mismatch means a write path skipped the rollup — the caller
 * enqueues an async rebuild and serves the stored data in the meantime.
 */
export function verifyThread(db: Database.Database, threadId: string, ctx?: RollupContext): boolean {
  const stored = db.prepare(
    'SELECT state_version, live_message_count FROM threads WHERE id = ?',
  ).get(threadId) as { state_version: number; live_message_count: number } | undefined;
  const fresh = computeThreadRollup(db, threadId, ctx);
  if (!stored) return !fresh.hasEmails; // no thread row is correct only if there are no emails
  return stored.state_version === fresh.stateVersion
    && stored.live_message_count === fresh.liveMessageCount;
}

export { logger as threadRollupLogger };
