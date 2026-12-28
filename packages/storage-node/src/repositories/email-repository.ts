// Email Repository — Unified Tags System (v2)
// All queries use instr(tags, '|tag|') — zero JOINs

import {
  type EmailRecord,
  type SearchQuery,
  type PaginationOptions,
  type ViewFilter,
  addTag,
  removeTag,
  parseTags,
  hasTag,
  tagsToImapFlags,
  bodyContentHash,
  createLogger,
  folderLogLabel,
  hasInlineImageRefs,
  compareConversationOrder,
  conversationMembers,
  firstSplitKeyFor,
  hasNewerMember as coreHasNewerMember,
  hasLiveUserDraftAmong,
  isDraftRow,
  parseAiActions,
  parseCategorySelection,
  partialServerCategoryChange,
  withServerImportance,
  NATIVE_PROVIDER_CATEGORY_SLUGS,
  providerCategorySelection,
  awaitingScoreSince,
  compareThreadRank,
  deletedOrJunkPaths,
  isDeletedOrJunkCopy,
  isReceivedCopy,
  isSnoozedCopy,
  isSpamProtectedEmail,
  messageIdKey,
  SNOOZED_TAG,
  WAS_SNOOZED_TAG,
  sectionMembership,
  threadRankOf,
  type ConversationFolders,
  type FirstSplitKey,
  type SectionFlag,
  type SectionMembership,
  type ThreadOrderMessage,
  type ThreadRank,
} from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { prepared } from '../statement-cache';
import { writeThreadKey } from '../thread-keys';

import { BaseRepository, type DatabaseAccessor } from './base-repository';
import { areBodyLengthsReady, bodyLengthSetClauses, rawBodyLengthExpression } from './body-metrics';
import {
  UPSERT_BODY_SQL,
  upsertBodyPatchSql,
  cleanBodyExpression,
  rawBodyExpression,
  cleanBodySnippetColumn,
} from './body-storage';
import {
  inflateInlineImages,
  rawBodyForStorage,
  relocateBodyForInsert,
  writeImageLinks,
} from './inline-image-store';
import { EMAIL_TAGS_TABLE, hasTagClause } from './tag-membership';
import {
  awakeConversationSql,
  conversationFoldersIn,
  threadFolderExclusion,
  threadTagExists,
  threadMetaSharedSql,
  listDateSql,
  listingExclusion,
  notSnoozedSql,
  otherSpecialFoldersExclusion,
  ownFoldersExclusion,
  LISTING_EXCLUDED_FOLDERS,
  readModelComplete,
  returnedAtOf,
  sqlStringLiteral,
  threadLastDateSql,
  unreadCandidatePredicate,
} from './thread-sql';

const log = createLogger('EmailRepo');

/**
 * The ONLY fields {@link EmailRepository.update} hands to the generic SET
 * builder — the keys become SQL column names (CASA 3.1.4; see
 * `buildUpdateClauses`). Every EmailRecord field that IS an `emails` column,
 * minus `id`. Absent on purpose:
 * - `cleanBody` / `rawBody`: `update` routes them to `email_bodies` itself; the
 *   builder must never write a body inline (that is the write amplification
 *   migration 73 removed).
 * - the read-side fields with no column (`accountId`, `hasBody`, `flags`,
 *   `labels`, `isImportant`, `isStarred`, `thread*`): writing one was already
 *   an SQL error, now it is a named one.
 * - the pipeline columns (`agent_status`, `priority_tier`, …): their own
 *   repositories write them with fixed SQL, never through this patch path.
 */
export const EMAIL_UPDATE_FIELDS: ReadonlySet<string> = new Set<keyof EmailRecord>([
  'messageId', 'threadId', 'folderId', 'uid', 'tags',
  'serverCategories', 'manualCategories', 'gmailCategoriesPending', 'gmailImportant', 'manualImportant',
  'subject', 'fromAddress', 'fromName', 'toAddress', 'toNames',
  'ccAddress', 'ccNames', 'bccAddress', 'bccNames', 'replyTo',
  'date', 'receivedDate', 'contentType', 'contentHash', 'inReplyTo', 'references', 'priority',
  'hasAttachments', 'attachmentCount', 'attachmentNames', 'attachmentSizes',
  'calendarIcs', 'calendarAdded', 'hasEmbedding', 'embeddingLastGenerated',
  'importanceScore', 'importanceSource', 'authStatus',
  'spamScore', 'spamReasons', 'originIp', 'listUnsubscribe', 'listUnsubscribePost',
  'pgpStatus', 'spamUserVerdict', 'bodyEmpty', 'autoReply',
  'aiProcessedAt', 'aiConfidence', 'aiReasoning', 'priorityScore',
  'snoozeUntil', 'snoozeOriginalTags',
  'createdAt', 'updatedAt',
]);

/**
 * One thread row with only what the conversation-membership predicate reads —
 * no bodies. The input to core's `conversationMembers` and friends.
 */
export interface ConversationLightRow {
  id: string;
  messageId: string;
  tags: string;
  /** Unix seconds, as stored. */
  date: number;
  /** With `uid`, the order of mail that came in the same second. */
  inReplyTo: string | null;
  references: string | null;
  uid: number | null;
  fromAddress: string;
  fromName: string | null;
}

// ========== Tag Helpers ==========
// Single source of truth lives in @sarvinbox/core; re-exported here so existing
// `import { buildTags, ... } from './email-repository'` sites keep working.
export {
  buildTags,
  parseTags,
  hasTag,
  addTag,
  removeTag,
  imapFlagsToTags,
  tagsToImapFlags,
  FLAG_TAG_NAMES,
} from '@sarvinbox/core';

/**
 * WHERE fragment selecting the rows whose PRIMARY folder is `?` and that carry a
 * real server UID. Single source of truth shared by the UID-only and the
 * tags-only folder scans so the two row sets can never drift apart.
 * Served by the `idx_emails_folder_uid` (folder_id, uid) index.
 */
export const PRIMARY_FOLDER_WITH_UID_SQL = 'folder_id = ? AND uid IS NOT NULL AND uid > 0';

/**
 * Rows read per keyset page by the folder-wide UID/tag scans, and the yield
 * boundary between pages. Big enough that a normal mailbox folder is a single
 * query, small enough that one page never stalls the event loop.
 */
const FOLDER_SCAN_PAGE_SIZE = 5000;

/** Sent-folder paths across providers (standard IMAP, Outlook/Exchange, Gmail) */
export const SENT_FOLDER_PATHS = ['Sent', 'Sent Items', '[Gmail]/Sent Mail'];

/** Check if a tags string contains a sent-folder tag (case-insensitive path segment match) */
export function hasSentFolderTag(tags: string): boolean {
  const lowered = (tags || '').toLowerCase();
  return SENT_FOLDER_PATHS.some(p => lowered.includes('|' + p.toLowerCase() + '|'));
}

/** SQL condition matching the same sent-folder tags as hasSentFolderTag */
const SENT_FOLDER_TAG_SQL = SENT_FOLDER_PATHS
  .map(p => `instr(lower(tags), '|${p.toLowerCase()}|') > 0`)
  .join(' OR ');

/**
 * SQL leaving out what is NOT "all mail": the discard piles (Trash/Spam), the
 * user's own outgoing/unsent piles (Sent/Drafts), under every name the servers
 * publish them as (the standard ones and, from `folders`, this account's own).
 *
 * "All Email" has two implementations: the read-model one excludes these folders
 * by ID off `thread_folders` ({@link EmailRepository.nonMailFolderIds}), this
 * one by tag off `emails`. Both are built from the lists in thread-sql, or the
 * paginator would promise pages the list cannot show.
 */
const excludeNonMailSql = (folders: ConversationFolders): string =>
  `${otherSpecialFoldersExclusion()} ${ownFoldersExclusion('tags', folders)}`;

/** The highest AI score of a conversation, over the same mail as {@link threadLastDateSql}. */
const threadMaxPrioritySql = (threadId: string, folders: ConversationFolders): string => `COALESCE(
    (SELECT MAX(COALESCE(tpl.priority_score, 0)) FROM emails tpl WHERE tpl.thread_id = ${threadId} ${threadFolderExclusion('tpl', folders)}),
    (SELECT MAX(COALESCE(tpa.priority_score, 0)) FROM emails tpa WHERE tpa.thread_id = ${threadId}))`;

/**
 * The two folder-less views whose membership is a conversation-wide LIVE flag
 * rather than a folder: Starred and Important. Both page and count by THREAD.
 */
type FlagView = 'starred' | 'important';

/**
 * Per-view SQL knobs. Unlike a folder or section listing there is no
 * `folderPath` to key `thread_folders` by, so the read-model path reads the
 * conversation-wide LIVE flags straight off `threads` — exactly the semantics
 * the old per-message query was reaching for (a starred message in Trash does
 * not make the thread starred).
 */
const FLAG_VIEWS = {
  starred: { tag: 'starred', column: 'has_flagged' },
  important: { tag: 'important', column: 'has_important' },
} as const;

/** How a flag view is cut into pages: newest first, or by AI score ("Sort by: Priority"). */
const FLAG_VIEW_ORDER = {
  newest: { fast: 't.last_message_date DESC, t.id DESC', legacy: 'last_date DESC, tid DESC' },
  priority: { fast: 't.max_priority_score DESC, t.last_message_date DESC, t.id DESC', legacy: 'max_priority DESC, last_date DESC, tid DESC' },
} as const;
type FlagViewOrder = keyof typeof FLAG_VIEW_ORDER;

/** The read-model page query for a flag view (binds limit, offset). Exported so
 *  the query-plan test asserts the REAL SQL against the real partial index —
 *  without one, every page is a full scan of `threads` plus a sort. */
export const flagViewPageSql = (view: FlagView, order: FlagViewOrder = 'newest'): string => `
  SELECT t.id FROM threads t
  WHERE t.${FLAG_VIEWS[view].column} = 1
  ORDER BY ${FLAG_VIEW_ORDER[order].fast}
  LIMIT ? OFFSET ?
`;

/** Legacy (pre-read-model) thread ids for a flag view: GROUP BY conversation
 *  over the LIVE copies only, keeping any conversation with >= 1 tagged
 *  message, unless it is asleep (`ThreadRollup.asleep`). Selected
 *  columns carry the sort keys so ORDER BY can name them. */
const flagViewLegacySql = (view: FlagView, tail: string, folders: ConversationFolders): string => `
  SELECT COALESCE(e.thread_id, e.id) AS tid,
         MAX(${listDateSql('e')}) AS last_date,
         MAX(COALESCE(e.priority_score, 0)) AS max_priority
  FROM emails e
  WHERE 1 = 1
    ${threadFolderExclusion('e', folders)}
  GROUP BY tid
  HAVING SUM(CASE WHEN instr(e.tags, '|${FLAG_VIEWS[view].tag}|') > 0 THEN 1 ELSE 0 END) > 0
     AND ${awakeConversationSql('e', folders)}
  ${tail}
`;

/**
 * "All Email" membership, at THREAD grain: the conversation lists in at least
 * one folder that isn't a discard/outgoing pile. `thread_folders` already holds
 * exactly that — the rollup writes a row per (folder, thread) only for copies
 * the folder's own listing would show — so the test is an EXISTS over the
 * non-excluded folder ids rather than a re-derivation from tags.
 *
 * The excluded ids are BOUND, not interpolated: they come from the folders
 * table, not from this file's literals.
 */
const allMailExistsSql = (excludedFolderIdCount: number): string => {
  const notExcluded = excludedFolderIdCount > 0
    ? `AND tf.folder_id NOT IN (${new Array(excludedFolderIdCount).fill('?').join(', ')})`
    : '';
  return `EXISTS (
    SELECT 1 FROM thread_folders tf
    WHERE tf.thread_id = t.id ${notExcluded}
  )`;
};

/** The read-model page query for "All Email" (binds the excluded folder ids,
 *  then limit, offset). Exported so the query-plan test asserts the REAL SQL:
 *  without idx_tf_thread the EXISTS scans the whole projection per candidate,
 *  and without the composite date index the ORDER BY builds a temp b-tree over
 *  every conversation in the mailbox. */
export const allMailPageSql = (excludedFolderIdCount: number): string => `
  SELECT t.id FROM threads t
  WHERE ${allMailExistsSql(excludedFolderIdCount)}
  ORDER BY t.last_message_date DESC, t.id DESC
  LIMIT ? OFFSET ?
`;

/** The read-model "of N" for "All Email" — same predicate, no order/window. */
export const allMailCountSql = (excludedFolderIdCount: number): string => `
  SELECT COUNT(*) as count FROM threads t
  WHERE ${allMailExistsSql(excludedFolderIdCount)}
`;

/** Legacy (pre-read-model) thread ids for "All Email": GROUP BY conversation
 *  over the listable copies only. No HAVING — surviving the WHERE is itself the
 *  membership test. Its date is the conversation's, as in the read model. */
const allMailLegacySql = (tail: string, folders: ConversationFolders): string => `
  SELECT g.tid AS tid, ${threadLastDateSql('g.tid', folders)} AS last_date
  FROM (
    SELECT thread_id AS tid FROM emails
    WHERE 1 = 1
      ${excludeNonMailSql(folders)}
      AND ${notSnoozedSql()}
    GROUP BY thread_id
  ) g
  ${tail}
`;

/**
 * Snoozed, at THREAD grain: one row per conversation that has mail coming back,
 * ordered by whichever of its messages returns SOONEST, and newest first among
 * those that come back together (the renderer breaks ties the same way).
 *
 * Both halves of the predicate are required and always travel together. A row
 * tagged `|snoozed|` with no `snooze_until` has no time to come back at, so it
 * can never appear in the list — counting it (as the count alone used to) makes
 * the header promise mail the view cannot show.
 *
 * No read-model fast path, deliberately: `threads` carries no snooze column, and
 * adding one would mean a rollup change plus a full re-backfill for a view whose
 * whole population is already covered by the partial index
 * `idx_emails_snooze (snooze_until) WHERE snooze_until IS NOT NULL` — the
 * unindexable instr() is then a residual filter over a handful of rows, not a
 * scan of the mailbox.
 *
 * Mail that was thrown away while snoozed is not coming back, so it is not here.
 */
const snoozedThreadsSql = (tail: string, folders?: ConversationFolders): string => `
  SELECT COALESCE(e.thread_id, e.id) AS tid,
         MIN(e.snooze_until) AS wake
  FROM emails e
  WHERE instr(e.tags, '|snoozed|') > 0
    AND e.snooze_until IS NOT NULL
    ${threadFolderExclusion('e', folders)}
  GROUP BY tid
  ${tail}
`;

/** The page query for the Snoozed view (binds limit, offset). Exported so the
 *  query-plan test asserts the REAL SQL against the real partial index. */
export const snoozedThreadsPageSql = (folders?: ConversationFolders): string =>
  snoozedThreadsSql('ORDER BY wake ASC, MAX(e.date) DESC, tid ASC LIMIT ? OFFSET ?', folders);

/**
 * `WHERE` condition for "the messages of these conversations", for the queries
 * that load a page's rows (binds the thread ids).
 *
 * On the bare column: `emails.thread_id` is NOT NULL, and wrapping it
 * (`COALESCE(thread_id, id)`) hid it from its index, so loading one page of 50
 * conversations read every email in the mailbox. Pinned by a query-plan test.
 */
export const threadsIn = (count: number): string =>
  `thread_id IN (${new Array(count).fill('?').join(',')})`;

/** A conversation in a folder's list: its newest message THERE, and its newest message anywhere. */
interface FolderConversationRow {
  thread_id: string;
  /** Null when the read model names a conversation the folder no longer lists. */
  own_date: number | null;
  last_message_date: number;
}

/**
 * A folder's conversations from the read model, newest activity first (binds the
 * folder's tag, then its id). `own_date` is the time the row shows: the newest
 * message that is in the folder, or the moment it came back from a snooze. Exported for the query-plan test: this must
 * walk `idx_tf_list` and look each conversation up by its thread.
 */
export const folderConversationsSql = (folderPath: string, folders?: ConversationFolders): string => `
  SELECT tf.thread_id, tf.last_message_date,
         (SELECT MAX(${listDateSql('m')}) FROM emails m
           WHERE m.thread_id = tf.thread_id AND instr(m.tags, ?) > 0 ${listingExclusion(folderPath, 'm.tags', folders)}) AS own_date
  FROM thread_folders tf
  WHERE tf.folder_id = ?
  ORDER BY tf.last_message_date DESC, tf.thread_id DESC
`;

/** The same conversations before the read model is ready (binds the folder's path). */
const folderConversationsLegacySql = (folderPath: string, folders: ConversationFolders, columns: string, tail = ''): string => `
  SELECT ${columns} FROM emails m
  WHERE ${hasTagClause('m')} ${listingExclusion(folderPath, 'm.tags', folders)}
  ${tail}
`;

/**
 * The `need` conversations with the newest message in the folder, newest first.
 *
 * The rows come by the conversation's newest message ANYWHERE, which is never
 * older than its newest one here: once `need` of them are newer than the next
 * row can be, no later one belongs among them. So a page of a large folder reads
 * about a page of it, not the whole folder.
 */
export function newestInFolder(rows: Iterable<FolderConversationRow>, need: number): string[] {
  const top: Array<{ id: string; date: number }> = [];
  const before = (a: { id: string; date: number }, b: { id: string; date: number }): boolean =>
    a.date > b.date || (a.date === b.date && a.id > b.id);
  for (const row of rows) {
    if (top.length === need && row.last_message_date < top[need - 1].date) break;
    if (row.own_date === null) continue;
    const entry = { id: row.thread_id, date: row.own_date };
    // Nearly in order already, so its place is near the end.
    let at = top.length;
    while (at > 0 && before(entry, top[at - 1])) at--;
    if (at < need) top.splice(at, 0, entry);
    if (top.length > need) top.pop();
  }
  return top.map((entry) => entry.id);
}

/**
 * Put hydrated messages back in the order their THREADS were selected in.
 *
 * Every thread-grained listing picks its page as thread ids in the order the
 * view wants (priority, wake time, date), then hydrates the messages with a
 * single IN (...) query whose ORDER BY can only sort WITHIN a thread — across
 * threads it interleaves, which silently throws the view's ranking away. The
 * sort is stable, so the within-thread order the hydration query established
 * survives untouched.
 */
const orderByThreadRank = (records: EmailRecord[], threadIds: string[]): EmailRecord[] => {
  const rank = new Map(threadIds.map((id, index) => [id, index]));
  const rankOf = (record: EmailRecord): number =>
    rank.get(record.threadId || record.id) ?? Number.MAX_SAFE_INTEGER;
  return [...records].sort((a, b) => rankOf(a) - rankOf(b));
};

// ========== Thread-Level Tag Predicates ==========
// One shared semantics for "thread is starred/important": ANY email in
// the thread has the tag, with Trash/Spam copies excluded. Used by both
// THREAD_META (list-view star icon) and the section queries so the two
// can never disagree. instr() (not LIKE) so a folder literally named
// "Starred" doesn't match the |starred| flag tag case-insensitively.

/** Columns callers may sort emails by — anything else falls back to date */
const EMAIL_SORT_COLUMNS = new Set([
  'date', 'received_date', 'subject', 'from_address',
  'importance_score', 'priority_score', 'created_at', 'updated_at',
]);

const threadHasStarred = (folders: ConversationFolders): string =>
  threadTagExists('ts1', `instr(ts1.tags, '|starred|') > 0`, folders);
const threadHasImportant = (folders: ConversationFolders): string =>
  threadTagExists('ti1', `instr(ti1.tags, '|important|') > 0`, folders);
/** Unread mail among the grouped rows, which are the ones the list shows, as in the read model. */
const LISTED_UNREAD = `SUM(CASE WHEN ${unreadCandidatePredicate()} THEN 1 ELSE 0 END)`;
/** Over the grouped rows, which are the ones the list shows: one of them is important AND unread, as in the
 *  read model. (Asked of the whole conversation, an archived copy put its thread in the INBOX's section.) */
const LISTED_IMPORTANT_UNREAD = `SUM(CASE WHEN instr(tags, '|important|') > 0 AND instr(tags, '|read|') = 0 THEN 1 ELSE 0 END) > 0`;

/** What puts a conversation in an inbox section, asked of the read model... */
const SECTION_FLAG_COLUMN: Record<SectionFlag, string> = {
  important_unread: 'tf.has_important_unread',
  starred: 'tf.has_flagged',
  important: 'tf.has_important',
  unread: 'tf.has_unread',
};
/** ...and of the grouped `emails` before it is ready: one twin per flag. */
const SECTION_FLAG_HAVING: Record<SectionFlag, (folders: ConversationFolders) => string> = {
  important_unread: () => LISTED_IMPORTANT_UNREAD,
  starred: threadHasStarred,
  important: threadHasImportant,
  unread: () => `${LISTED_UNREAD} > 0`,
};

const sectionColumnsSql = ({ has, without }: SectionMembership): string => [
  ...(has ? [`AND ${SECTION_FLAG_COLUMN[has]} = 1`] : []),
  ...without.map((flag) => `AND ${SECTION_FLAG_COLUMN[flag]} = 0`),
].join(' ');

const sectionHavingSql = ({ has, without }: SectionMembership, folders: ConversationFolders): string => [
  ...(has ? [SECTION_FLAG_HAVING[has](folders)] : []),
  ...without.map((flag) => `NOT (${SECTION_FLAG_HAVING[flag](folders)})`),
].join(' AND ') || '1 = 1';

/**
 * The conversations of a list, as `<source> tf WHERE …`: the read model, or the
 * grouped `emails` it replaces. Both give `tf.thread_id`, `tf.last_message_date`
 * and `tf.max_priority_score`, so ONE piece of code cuts the page from either.
 */
interface ThreadSource {
  sql: string;
  params: unknown[];
}

interface ThreadPageOptions {
  limit: number;
  offset: number;
  priorityFirst?: boolean;
}

/** One page of an inbox section: `folderPath` omitted is the whole mailbox. */
export interface SectionPageOptions {
  limit: number;
  offset: number;
  folderPath?: string;
  viewFilter?: ViewFilter;
}


/**
 * Repository for email operations — tags-based, zero JOINs
 */
export class EmailRepository extends BaseRepository {
  constructor(getDb: DatabaseAccessor) {
    super(getDb);
  }

  /** Log a query method call with its parameters — TRACE. Fires on EVERY repo
   *  query, so it's dropped even in debug mode; set the log level to 'trace' to
   *  see it. The `levelEnabled` guard inside `trace` skips the string build's
   *  cost (the param join below only runs when trace is actually on). */
  private logQuery(method: string, params: Record<string, any> = {}): void {
    if (!log.isLevelEnabled('trace')) return;
    const paramStr = Object.entries(params)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    log.trace(`${method}(${paramStr})`);
  }

  /**
   * Column set for LIST views. Every real column EXCEPT the two heavy body
   * columns: `clean_body` is replaced by a bounded SNIPPET (a list row renders
   * only a line or two of preview) and `raw_body` by a `has_body` presence flag (so
   * the renderer can gate body-prefetch without materialising the full MIME).
   *
   * This is the list-query weight fix: the list views used `SELECT *`, pulling
   * BOTH full bodies into JS for every row on every page load. Detail / thread /
   * open use `SELECT *` (getById / getByThreadId) and are unaffected — and
   * `emails:fetchBody` is DB-first, so opening a snippet row loads its full body
   * from the DB cheaply (no IMAP). Built once from the LIVE schema so it stays
   * correct across migrations.
   */
  private _listSelect: string | null = null;
  /** Which has_body form `_listSelect` was built with, so the cache re-builds
   *  once the backfill completes mid-session instead of pinning the slow form
   *  until the next launch. */
  private _listSelectLengthsReady = false;
  private listSelect(): string {
    const lengthsReady = areBodyLengthsReady(this.db);
    if (this._listSelect && this._listSelectLengthsReady === lengthsReady) return this._listSelect;
    this._listSelectLengthsReady = lengthsReady;
    const cols = (this.db.prepare('PRAGMA table_info(emails)').all() as Array<{ name: string }>)
      .map((c) => c.name)
      .filter((n) => n !== 'clean_body' && n !== 'raw_body');
    this._listSelect =
      // Double-quote every column: some (e.g. `references`) are SQLite reserved
      // words and break the SELECT unquoted. Quoting is harmless for normal names
      // and the output column name stays the bare identifier, so row.references etc.
      // still resolve in rowToRecord.
      cols.map((c) => `"${c}"`).join(', ') +
      // Read through `email_bodies`; the inline column is NULL on a relocated row,
      // and a NULL preview here is not a visible error — every list row just
      // renders a blank second line.
      // Qualified with `emails` (every list query is `FROM emails`, unaliased) so
      // the correlated lookup can never resolve its `id` against a table someone
      // joins in later — that would silently return another row's body.
      `, ${cleanBodySnippetColumn()}` +
      // `has_body` used to be `LENGTH(raw_body) > 0`, which reads the WHOLE value:
      // SQLite's length-without-reading shortcut applies to BLOBs, not TEXT, so
      // every list row paid a walk of its overflow chain just to answer a yes/no.
      // `raw_body_len` answers it from an integer. The legacy form stays as the
      // fallback until this DB's backfill has proven no NULL remains — a NULL read
      // as 0 would tell the renderer a downloaded body is missing and re-trigger
      // prefetch for it forever.
      `, (${rawBodyLengthExpression('', lengthsReady)} > 0) AS has_body`;
    return this._listSelect;
  }

  /**
   * The thread-metadata columns for a list or search SELECT, built for THIS
   * database's own special folders, so the list row's "(N)" excludes a
   * provider-path draft (`INBOX.Drafts`) or deleted mail (`Deleted Messages`)
   * and keeps a provider Sent copy exactly as the thread view does. The
   * statement text only changes when those folders change.
   */
  private threadMeta(folders: ConversationFolders = conversationFoldersIn(this.db), folderPath?: string): string {
    return threadMetaSharedSql(folders, folderPath);
  }

  /**
   * Insert a single email.
   *
   * Thin async wrapper over `insertSync` — kept for the many `await`ing callers.
   * Anything running INSIDE a `db.transaction()` callback must call `insertSync`
   * directly: better-sqlite3 transactions are synchronous, so an un-awaited
   * promise there turns a constraint failure into an unhandled rejection, the
   * transaction commits anyway, and the caller is told the mail was stored when
   * that row is missing (sync then advances its UID watermark past it).
   */
  async insert(email: EmailRecord): Promise<void> {
    this.insertSync(email);
  }

  /** Synchronous insert — safe inside a `db.transaction()` callback. */
  insertSync(email: EmailRecord): void {
    const db = this.db;
    // The header row, the body row and the thread key are ONE unit of work.
    // Without the transaction a crash between them leaves a row whose
    // `clean_body_len` says it has a body (the lengths are computed from the
    // bound parameters) while `email_bodies` has nothing — so the row is AI
    // eligible, reads as empty, and nothing ever repairs it. better-sqlite3
    // transactions nest as SAVEPOINTs, so this is safe inside the batch
    // transactions sync already wraps around thousands of these.
    this.insertUnitOfWork(db)(email);
  }

  /** Memoized per database handle: `db.transaction()` compiles its own SQL. */
  private _insertUnitOfWork: {
    db: Database.Database;
    run: (email: EmailRecord) => void;
  } | null = null;

  private insertUnitOfWork(db: Database.Database): (email: EmailRecord) => void {
    if (this._insertUnitOfWork?.db === db) return this._insertUnitOfWork.run;
    const run = db.transaction((email: EmailRecord) => this.insertRows(db, email));
    this._insertUnitOfWork = { db, run };
    return run;
  }

  private insertRows(db: Database.Database, email: EmailRecord): void {
    // Inline images out of the body and into the blob table BEFORE anything is
    // written, because `raw_body_len` below is computed from the bound parameter
    // and has to describe what actually gets stored. mailparser hands us
    // `parsed.html` with every `cid:` part already expanded to a base64 `data:`
    // URI, and that is 94.6% of all body bytes on the measured mailbox — so this
    // is where the multi-gigabyte growth is stopped, at the moment of first
    // write. The edges go in after the header row exists (FK). See
    // `inline-image-store.ts`.
    const { rawBody, hashes: imageHashes } = relocateBodyForInsert(db, email.rawBody);

    // Compiled ONCE per database handle, not once per row: a first sync inserts
    // tens of thousands of rows and `db.prepare()` re-parses the SQL on every
    // call — visible as `sqlite3RunParser` in a CPU profile of the main thread.
    const stmt = prepared(db, `
      INSERT INTO emails (
        id, message_id, thread_id, folder_id, uid, tags,
        subject, from_address, from_name, to_address, to_names,
        cc_address, cc_names, bcc_address, bcc_names, reply_to,
        date, received_date,
        clean_body, raw_body, clean_body_len, raw_body_len, content_type, content_hash,
        in_reply_to, "references",
        priority,
        has_attachments, attachment_count, attachment_names, attachment_sizes,
        calendar_ics, calendar_added,
        importance_score, importance_source, server_categories, manual_categories, gmail_categories_pending, gmail_important, manual_important,
        ai_processed_at, ai_confidence, ai_reasoning,
        snooze_until, snooze_original_tags,
        has_embedding, embedding_last_generated,
        auth_status,
        spam_score, spam_reasons, origin_ip,
        list_unsubscribe, list_unsubscribe_post,
        spam_user_verdict,
        pgp_status, body_empty, auto_reply
      ) VALUES (
        @id, @messageId, @threadId, @folderId, @uid, @tags,
        @subject, @fromAddress, @fromName, @toAddress, @toNames,
        @ccAddress, @ccNames, @bccAddress, @bccNames, @replyTo,
        @date, @receivedDate,
        -- The bodies go to email_bodies, not here. Two copies of a body is
        -- exactly the write amplification this replaces, and a stale inline copy
        -- would be indistinguishable from a current one. Empty string rather than
        -- NULL: it is the same zero bytes on disk, but it keeps the COALESCE in
        -- body-storage.ts total, so a body-less row reads back as '' exactly as
        -- it did before the move and no LIKE / length() predicate goes
        -- three-valued behind a caller's back.
        '', '',
        -- Computed in SQL, never in JS: SQLite's one-argument TRIM() strips
        -- U+0020 only while JS .trim() strips all whitespace, and LENGTH()
        -- counts characters while JS .length counts UTF-16 units. Deriving it
        -- here is the only way the stored integer cannot disagree with the
        -- LENGTH(TRIM(...)) expression it replaces. See body-metrics.ts.
        LENGTH(TRIM(@cleanBody)), LENGTH(TRIM(@rawBody)),
        @contentType, @contentHash,
        @inReplyTo, @references,
        @priority,
        @hasAttachments, @attachmentCount, @attachmentNames, @attachmentSizes,
        @calendarIcs, @calendarAdded,
        @importanceScore, @importanceSource, @serverCategories, @manualCategories, @gmailCategoriesPending, @gmailImportant, @manualImportant,
        @aiProcessedAt, @aiConfidence, @aiReasoning,
        @snoozeUntil, @snoozeOriginalTags,
        @hasEmbedding, @embeddingLastGenerated,
        @authStatus,
        @spamScore, @spamReasons, @originIp,
        @listUnsubscribe, @listUnsubscribePost,
        @spamUserVerdict,
        @pgpStatus, @bodyEmpty, @autoReply
      )
    `);

    stmt.run({
      id: email.id,
      messageId: email.messageId,
      threadId: email.threadId,
      folderId: email.folderId,
      uid: email.uid,
      tags: email.tags || '||',
      subject: email.subject,
      fromAddress: email.fromAddress,
      fromName: email.fromName,
      toAddress: email.toAddress,
      toNames: email.toNames,
      ccAddress: email.ccAddress,
      ccNames: email.ccNames,
      bccAddress: email.bccAddress,
      bccNames: email.bccNames,
      replyTo: email.replyTo,
      date: email.date,
      receivedDate: email.receivedDate,
      cleanBody: email.cleanBody,
      rawBody,
      contentType: email.contentType,
      contentHash: email.contentHash,
      inReplyTo: email.inReplyTo,
      references: email.references,
      priority: email.priority,
      hasAttachments: email.hasAttachments ? 1 : 0,
      attachmentCount: email.attachmentCount,
      attachmentNames: email.attachmentNames,
      attachmentSizes: email.attachmentSizes ?? null,
      calendarIcs: email.calendarIcs ?? null,
      calendarAdded: email.calendarAdded ? 1 : 0,
      importanceScore: email.importanceScore || 0,
      importanceSource: email.importanceSource || 'none',
      serverCategories: email.serverCategories == null ? null : JSON.stringify(email.serverCategories),
      manualCategories: email.manualCategories == null ? null : JSON.stringify(email.manualCategories),
      gmailCategoriesPending: email.gmailCategoriesPending ? 1 : 0,
      gmailImportant: email.gmailImportant == null ? null : Number(email.gmailImportant),
      manualImportant: email.manualImportant == null ? null : Number(email.manualImportant),
      aiProcessedAt: email.aiProcessedAt || null,
      aiConfidence: email.aiConfidence || 0,
      aiReasoning: email.aiReasoning || null,
      snoozeUntil: email.snoozeUntil || email.returnedAt || null,
      snoozeOriginalTags: email.snoozeOriginalTags || null,
      hasEmbedding: email.hasEmbedding ? 1 : 0,
      embeddingLastGenerated: email.embeddingLastGenerated,
      authStatus: email.authStatus ?? null,
      spamScore: email.spamScore ?? null,
      spamReasons: email.spamReasons ?? null,
      originIp: email.originIp ?? null,
      // Verbatim, unparsed — see core utils/unsubscribe.
      listUnsubscribe: email.listUnsubscribe ?? null,
      listUnsubscribePost: email.listUnsubscribePost ?? null,
      // Set at ingest only for a trusted sender's authenticated mail — the
      // standing form of the user's "Not spam". Null otherwise.
      spamUserVerdict: email.spamUserVerdict ?? null,
      pgpStatus: email.pgpStatus ?? null,
      bodyEmpty: email.bodyEmpty ? 1 : 0,
      autoReply: email.autoReply == null ? null : Number(email.autoReply),
    });

    // The body itself, in the side table. Must follow the `emails` insert: the
    // foreign key points that way, and the FTS trigger on this table reads the
    // header columns back out of `emails`.
    prepared(db, UPSERT_BODY_SQL).run({
      id: email.id,
      cleanBody: email.cleanBody ?? null,
      rawBody: rawBody ?? null,
    });

    // Now that the header row exists, the edges can point at it. Written even
    // when the list is empty: an insert cannot have stale edges, but going
    // through the same helper as every other site is what keeps the "edges are
    // rebuilt from the body" invariant one rule instead of two.
    writeImageLinks(db, email.id, imageHashes);

    // Written here, never derived at read time: the thread resolver's subject
    // fallback SEEKS on this key. A missing key row silently drops the email out
    // of that lookup, so its replies start new threads instead of joining it.
    writeThreadKey(db, email);
  }

  /**
   * Update an email
   */
  async update(id: string, updates: Partial<EmailRecord>): Promise<void> {
    // A row's server UID is scoped to its PRIMARY folder. When an update repoints
    // the primary folder (folder_id changes) but doesn't supply the destination
    // folder's UID, the old UID is meaningless there — and leaving it makes the
    // destination folder's deletion reconcile treat the stale UID as a server-side
    // deletion and destroy the row. That is the "restored mail vanishes from Inbox"
    // bug: a Trash->Inbox move kept the Trash UID, INBOX's next reconcile diffed it
    // against INBOX's server UIDs, found it absent, and deleted the row (only rows
    // re-synced first survived — "4 restored, 1 shows"). Clear the UID so the
    // destination's next sync stamps the correct one via linkEmail (which sets it
    // only when that folder is the row's primary). Mirrors the repoint in
    // unlinkOrDeleteFromFolder, which also nulls the UID on a primary change.
    const patch: Partial<EmailRecord> = { ...updates };
    // Mail that goes to Trash or Spam is not snoozed any more, whoever moved it.
    if (updates.tags !== undefined && hasTag(updates.tags, SNOOZED_TAG) && isDeletedOrJunkCopy(updates.tags, conversationFoldersIn(this.db))) {
      Object.assign(patch, { tags: removeTag(updates.tags, SNOOZED_TAG), snoozeUntil: null, snoozeOriginalTags: null });
    }
    // Selection arrays are JSON columns, not native SQLite bindable values.
    for (const key of ['serverCategories', 'manualCategories'] as const) {
      if (patch[key] !== undefined && patch[key] !== null) {
        (patch as Record<string, unknown>)[key] = JSON.stringify(patch[key]);
      }
    }
    for (const key of ['gmailImportant', 'manualImportant', 'autoReply'] as const) {
      if (typeof patch[key] === 'boolean') (patch as Record<string, unknown>)[key] = Number(patch[key]);
    }
    if (updates.folderId !== undefined && updates.uid == null) {
      const cur = this.db
        .prepare('SELECT folder_id, uid FROM emails WHERE id = ?')
        .get(id) as { folder_id?: string; uid?: number | null } | undefined;
      if (cur && (updates.uid === null || cur.folder_id !== updates.folderId)) {
        // 0 stays 0 (see UID_AFTER_MOVE_SQL): a row that never was on the server
        // must not start to look like one whose number got lost.
        (patch as { uid?: number | null }).uid = cur.uid === 0 ? 0 : null;
      }
    }
    // The bodies live in `email_bodies` (migration 73), so take them out of the
    // `emails` patch before the generic builder can write them there. What lands
    // inline is the empty sentinel, unconditionally: the value goes to the side
    // table, and two copies of a body is exactly the write amplification that
    // move removed.
    const { cleanBody, rawBody, ...headerPatch } = patch;
    const { setClauses, params } = this.buildUpdateClauses(headerPatch, {
      allowedFields: EMAIL_UPDATE_FIELDS,
      boolFields: ['hasAttachments', 'hasEmbedding', 'calendarAdded', 'gmailCategoriesPending', 'bodyEmpty'],
    });
    if (cleanBody !== undefined) {
      setClauses.push("clean_body = ''");
      params.cleanBody = cleanBody;
    }
    if (rawBody !== undefined) {
      setClauses.push("raw_body = ''");
      params.rawBody = rawBody;
    }

    // Keep the length columns in step with any body write. This is the ONLY
    // update path that writes a body (the body prefetch/reheal both land here via
    // MessageProcessor.fetchBody -> storage.updateEmail), so a stale length can
    // only arise from a body written outside the repository — which would break
    // AI eligibility silently, since a wrong length means the row is judged to
    // have no body and quietly leaves the pipeline.
    //
    // These clauses are also what BINDS `@cleanBody`/`@rawBody`: better-sqlite3
    // rejects a named parameter the statement never mentions, so the conditions
    // here and above must stay identical (both test `!== undefined`).
    setClauses.push(...bodyLengthSetClauses(patch));

    // A body write is also the moment this row's content hash becomes knowable.
    // Ingest can only stamp the no-body marker (headers-first sync has no body
    // yet), so WITHOUT this the column stayed body-blind for the entire mailbox
    // — every "same hash means same content" reader was comparing subjects.
    // Hashed from the patch's body as FETCHED, before the inline-image
    // relocation below rewrites the raw part: the fetched form is what stays
    // identical across re-fetches, while the rewritten form depends on which
    // blobs the image store already had.
    //
    // Recomputed only when the patch actually carries body TEXT. An empty body
    // patch (a reheal that came back with nothing) leaves the existing value
    // alone rather than costing an extra read for the identity the no-body
    // marker is keyed on — and a row that already has a real hash must not be
    // downgraded to a marker by a failed fetch.
    const bodyHash = bodyContentHash(patch);
    if (bodyHash) {
      setClauses.push('content_hash = @contentHash');
      params.contentHash = bodyHash;
    }

    if (setClauses.length === 0) return;

    params.id = id;
    const updateSql = `
      UPDATE emails
      SET ${setClauses.join(', ')}
      WHERE id = @id
    `;

    // A body patch is TWO writes — the side row gets the value, the inline column
    // gets emptied — and they have to land together. Split across transactions, a
    // crash between them leaves a row whose inline body is gone and whose side
    // row was never written: `clean_body_len` says the body exists, so the reheal
    // scheduler never queues it, and it renders empty forever.
    const bodyUpsertSql = upsertBodyPatchSql(patch);
    if (!bodyUpsertSql) {
      prepared(this.db, updateSql).run(params);
    } else {
      const bodyParams: Record<string, unknown> = { id };
      if (cleanBody !== undefined) bodyParams.cleanBody = cleanBody;
      if (rawBody !== undefined) bodyParams.rawBody = rawBody;
      const db = this.db;
      db.transaction(() => {
        // Relocate inside the transaction, and bind the SAME rewritten string to
        // both statements: `raw_body_len` on the header row is computed from
        // `@rawBody`, so binding the original there and the ref form to the side
        // table would leave a length column that disagrees with the body it
        // describes — the exact stale-length failure the comment above warns
        // about, where a wrong length silently drops the email out of the AI
        // pipeline. The edges are rewritten here too, so a body that stopped
        // using an image stops pinning it.
        if (rawBody !== undefined) {
          const stored = rawBodyForStorage(db, id, rawBody);
          bodyParams.rawBody = stored;
          params.rawBody = stored;
        }

        // Body row FIRST, header second, and the order is a correctness detail
        // rather than taste: the FTS trigger on `emails` re-indexes a changed
        // `clean_body` only while no side row exists. Emptying the inline column
        // before the side row lands would satisfy that guard, re-tokenize the
        // email with an EMPTY body, and only then let the body trigger fix it —
        // two full tokenizations of the same body per fetched message, on the
        // path that runs for every message in the mailbox.
        prepared(db, bodyUpsertSql).run(bodyParams);
        prepared(db, updateSql).run(params);
      })();
    }

    // Keep the resolver's lookup key in step with `subject`/`date`. The
    // incomplete-envelope repair pass (getIncomplete -> update) rewrites both on
    // rows that were stored without them, and a stale key there is invisible:
    // the email stays findable only under its OLD key, so the resolver finds
    // nothing and the thread silently splits. Re-read from the row (rather than
    // trusting the patch) so a partial patch can never write a mismatched pair.
    if (patch.subject !== undefined || patch.date !== undefined) {
      const row = this.db
        .prepare('SELECT id, subject, date FROM emails WHERE id = ?')
        .get(id) as { id: string; subject: string | null; date: number } | undefined;
      if (row) writeThreadKey(this.db, row);
    }
  }

  /**
   * Get email by ID
   */
  async get(id: string): Promise<EmailRecord | null> {
    const row = this.db
      .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE id = ?`)
      .get(id) as any;
    return row ? this.rowToRecord(row) : null;
  }

  /**
   * Get email by Message-ID header
   */
  async getByMessageId(messageId: string): Promise<EmailRecord | null> {
    const row = this.db
      .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE message_id = ?`)
      .get(messageId) as any;
    return row ? this.rowToRecord(row) : null;
  }

  /**
   * Batch existence lookup — one query for many Message-IDs instead of a SELECT
   * per message (kills the sync N+1). Chunked to stay under SQLite's bound-
   * parameter limit.
   */
  async getByMessageIds(messageIds: string[]): Promise<EmailRecord[]> {
    if (messageIds.length === 0) return [];
    const results: EmailRecord[] = [];
    for (let i = 0; i < messageIds.length; i += 500) {
      const chunk = messageIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE message_id IN (${placeholders})`)
        .all(...chunk) as any[];
      for (const row of rows) results.push(this.rowToRecord(row));
    }
    return results;
  }

  /**
   * Batch fetch by primary id — one chunked `WHERE id IN (...)` query instead
   * of a SELECT per id (kills the N+1 when hydrating a set of ids). Chunked to
   * stay under SQLite's bound-parameter limit. Order is not guaranteed.
   */
  async getByIds(ids: string[]): Promise<EmailRecord[]> {
    return this.getByIdsSync(ids);
  }

  /** Synchronous {@link getByIds} — for callers that must not yield. */
  getByIdsSync(ids: readonly string[]): EmailRecord[] {
    if (ids.length === 0) return [];
    const results: EmailRecord[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE id IN (${placeholders})`)
        .all(...chunk) as any[];
      for (const row of rows) results.push(this.rowToRecord(row));
    }
    return results;
  }

  /**
   * Live engagement counts for a sender, computed straight from the mailbox so
   * they are always self-consistent — `read` and `deleted` are subsets of
   * `received`, so a ratio can never exceed 100%. Preferred over the running
   * sender_stats delta counters, which drift (read_count can overshoot).
   */
  async getSenderEngagement(email: string): Promise<{ received: number; read: number; deleted: number }> {
    const trash = new Set(['Trash', '[Gmail]/Trash', 'Deleted Items', ...(conversationFoldersIn(this.db).trashPaths ?? [])]);
    const inTrash = [...trash].map((path) => `instr(tags, ${sqlStringLiteral(`|${path}|`)}) > 0`).join(' OR ');
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS received,
        SUM(CASE WHEN instr(tags, '|read|') > 0 THEN 1 ELSE 0 END) AS read,
        SUM(CASE WHEN ${inTrash} THEN 1 ELSE 0 END) AS deleted
      FROM emails
      WHERE LOWER(from_address) = ?
    `).get(email.toLowerCase().trim()) as { received: number; read: number; deleted: number } | undefined;
    return { received: row?.received || 0, read: row?.read || 0, deleted: row?.deleted || 0 };
  }

  /**
   * Get email by folder and UID
   */
  async getByFolderAndUid(folderId: string, uid: number): Promise<EmailRecord | null> {
    const row = this.db
      .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE folder_id = ? AND uid = ?`)
      .get(folderId, uid) as any;
    return row ? this.rowToRecord(row) : null;
  }

  /**
   * Batched (id, uid) resolve for a set of UIDs in one folder — the QRESYNC VANISHED
   * reconcile can hand thousands of UIDs, so this is one `IN (...)` query per chunk
   * (the caller keeps `uids.length` well under SQLite's 999-variable limit) rather
   * than a point lookup each. Selects only id/uid (no full row hydrate needed).
   */
  async getIdsByFolderAndUids(folderId: string, uids: number[]): Promise<Array<{ id: string; uid: number }>> {
    if (uids.length === 0) return [];
    const placeholders = uids.map(() => '?').join(',');
    return this.db
      .prepare(`SELECT id, uid FROM emails WHERE folder_id = ? AND uid IN (${placeholders})`)
      .all(folderId, ...uids) as Array<{ id: string; uid: number }>;
  }

  /**
   * Read a projection of EVERY row whose primary folder is `folderId`, in
   * keyset (not OFFSET) pages ordered by `uid`, yielding the event loop between
   * pages.
   *
   * Why keyset: `LIMIT ? OFFSET ?` makes page k re-walk k*pageSize qualifying
   * rows, so a full folder sweep is quadratic. `uid > lastUid` is a seek into
   * `idx_emails_folder_uid`, so every page costs the same. `(folder_id, uid)` is
   * unique (IMAP UIDs are unique within a mailbox), so the cursor can never skip
   * a row.
   *
   * Why not `stmt.iterate()` + yield: better-sqlite3 marks the connection busy
   * for the lifetime of an open iterator, so awaiting mid-iteration would make
   * any concurrent query throw "database connection is busy".
   *
   * `columns` is interpolated into the SQL — callers must pass a hardcoded
   * column list, never user input.
   */
  private async scanFolderByUid<T extends { uid: number }>(
    label: string,
    columns: string,
    folderId: string,
  ): Promise<T[]> {
    const stmt = this.db.prepare(`
      SELECT ${columns}
      FROM emails
      WHERE ${PRIMARY_FOLDER_WITH_UID_SQL} AND uid > ?
      ORDER BY uid ASC
      LIMIT ?
    `);

    const rows: T[] = [];
    let cursor = 0;
    for (;;) {
      const page = this.timed(
        label,
        () => stmt.all(folderId, cursor, FOLDER_SCAN_PAGE_SIZE) as T[],
        { folderId, cursor },
      );
      rows.push(...page);
      if (page.length < FOLDER_SCAN_PAGE_SIZE) break;
      cursor = page[page.length - 1].uid;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return rows;
  }

  /**
   * Lightweight `{id, uid}` for every email whose PRIMARY folder is `folderId`.
   * Used by non-CONDSTORE deletion detection to diff the whole folder's local
   * UIDs against the server's UID set.
   */
  async getUidsInFolder(folderId: string): Promise<Array<{ id: string; uid: number }>> {
    return this.scanFolderByUid<{ id: string; uid: number }>(
      'getUidsInFolder',
      'id, uid',
      folderId,
    );
  }

  /**
   * Lightweight `{id, uid, tags}` for every email whose PRIMARY folder is
   * `folderId` — the cheap counterpart to `getByFolder` for IMAP flag
   * reconciliation, which only ever reads those three fields.
   *
   * `getByFolder` is the wrong tool for that job: it adds ~6 correlated
   * THREAD_META subqueries per row, materialises `clean_body` + `raw_body` into
   * JS strings, filters with a non-sargable `instr(tags, ...)` full-table scan,
   * and paginates with OFFSET. This runs an index range scan over
   * `idx_emails_folder_uid` and reads three small columns — all of which sit
   * ahead of the body columns in the row, so SQLite never touches the body
   * overflow pages.
   */
  async getTagsInFolder(folderId: string): Promise<Array<{ id: string; uid: number; tags: string; serverCategories?: string[] | null; manualCategories?: string[] | null; gmailCategoriesPending?: boolean; gmailImportant?: boolean | null; manualImportant?: boolean | null }>> {
    const rows = await this.scanFolderByUid<{ id: string; uid: number; tags: string; server_categories: string | null; manual_categories: string | null; gmail_categories_pending: number; gmail_important: number | null; manual_important: number | null }>(
      'getTagsInFolder',
      'id, uid, tags, server_categories, manual_categories, gmail_categories_pending, gmail_important, manual_important',
      folderId,
    );
    return rows.map(({ id, uid, tags, server_categories, manual_categories, gmail_categories_pending, gmail_important, manual_important }) => ({
      id, uid, tags, serverCategories: parseCategorySelection(server_categories), manualCategories: parseCategorySelection(manual_categories),
      gmailCategoriesPending: gmail_categories_pending === 1,
      gmailImportant: gmail_important == null ? null : gmail_important === 1,
      manualImportant: manual_important == null ? null : manual_important === 1,
    }));
  }

  /**
   * Count every email carrying `folderPath` as a folder-membership tag — the same
   * `instr(tags, '|path|')` membership the folder view renders, so it includes
   * cross-folder messages whose PRIMARY folder is elsewhere. The addition reconcile
   * uses this to tell a genuinely-absent server message from one that merely lives
   * primarily in another folder (already tag-linked and visible here).
   */
  countByFolderTag(folderPath: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM emails WHERE ${hasTagClause()}`)
      .get(folderPath) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /**
   * Rows FILED in this folder — primary `folder_id`, one row per message.
   * Unlike the tag count above it never counts a message twice under two names
   * for the same mailbox. (Both are indexed now — the tag count seeks
   * `idx_email_tags_tag`; see repositories/tag-membership.)
   */
  countByPrimaryFolder(folderId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as count FROM emails WHERE folder_id = ?')
      .get(folderId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /**
   * Tag-members of `folderPath` whose PRIMARY folder is another folder. See
   * IEmailStorage.getFolderMembersOutsideUidSpace.
   */
  getMembersOutsideUidSpace(
    folderId: string,
    folderPath: string,
  ): Array<{ id: string; messageId: string; folderId: string; uid: number | null }> {
    // Driven off idx_email_tags_tag, NOT a scan of `emails`: the tag set is
    // tiny and `folder_id != ?` (a negation, unindexable on its own) is then
    // applied to just those rows. Measured on a 2.46 GB mailbox, one pass over
    // all 22 folders: 1,922 ms as `instr(tags, ...)`, 119 ms as this, same rows.
    const rows = this.db
      .prepare(
        `SELECT e.id, e.message_id, e.folder_id, e.uid
         FROM ${EMAIL_TAGS_TABLE} t JOIN emails e ON e.id = t.email_id
         WHERE t.tag = ? AND e.folder_id != ?`,
      )
      .all(folderPath, folderId) as Array<{ id: string; message_id: string; folder_id: string; uid: number | null }>;
    return rows.map((r) => ({ id: r.id, messageId: r.message_id, folderId: r.folder_id, uid: r.uid }));
  }

  /**
   * The LOWEST server UID among emails whose PRIMARY folder is `folderId`
   * (`null` when the folder holds no UID-bearing mail yet). The historical
   * backfill uses this as its starting floor — it pages older mail DOWNWARD from
   * the oldest UID we already have. Cheap: a MIN over the `(folder_id, uid)`
   * index, no row materialisation.
   */
  async getMinUidInFolder(folderId: string): Promise<number | null> {
    const row = this.db
      .prepare(`SELECT MIN(uid) AS minUid FROM emails WHERE ${PRIMARY_FOLDER_WITH_UID_SQL}`)
      .get(folderId) as { minUid: number | null } | undefined;
    return row?.minUid ?? null;
  }

  /**
   * Emails stored with an incomplete envelope — blank sender/subject or a
   * synthesized "<missing-...>" Message-ID (an empty ENVELOPE at ingest, e.g.
   * a partial/interrupted fetch). Used by the repair pass to re-fetch and
   * correct them, since incremental sync skips UIDs already in the DB. Mail with
   * an id of ours because another one has its Message-ID is complete: there is
   * nothing to correct, and it would be fetched again at every sync.
   */
  async getIncomplete(limit: number): Promise<EmailRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT ${this.emailSelect()} FROM emails
         WHERE from_address IS NULL OR from_address = ''
            OR to_address IS NULL OR to_address = ''
            OR subject IS NULL OR subject = ''
            OR (message_id LIKE '<missing-%' AND message_id NOT LIKE '<missing-shared-%')
         ORDER BY date DESC
         LIMIT ?`,
      )
      .all(limit) as any[];
    return rows.map((r) => this.rowToRecord(r));
  }

  /**
   * Delete email by ID
   */
  async delete(id: string): Promise<void> {
    this.db.prepare('DELETE FROM emails WHERE id = ?').run(id);
  }

  /**
   * Delete multiple emails
   */
  async deleteMany(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const stmt = this.db.prepare('DELETE FROM emails WHERE id = ?');
    const deleteChunk = this.db.transaction((chunk: string[]) => {
      for (const id of chunk) stmt.run(id);
    });
    // Chunk + yield so a select-all permanent delete on a big mailbox doesn't
    // hold the synchronous main-process event loop in one long transaction.
    const CHUNK_SIZE = 500;
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      deleteChunk(ids.slice(i, i + CHUNK_SIZE));
      if (i + CHUNK_SIZE < ids.length) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  /**
   * Hard-delete emails that belong to this folder and NOTHING else.
   *
   * A message can carry several folder tags (Gmail labels, a reply in both Inbox
   * and Sent). This used to `DELETE WHERE instr(tags, '|path|') > 0`, which
   * destroyed every one of those rows outright — the message vanished from the
   * OTHER folders too, with no server event to bring it back. Rows with another
   * folder tag are left entirely alone here; dropping just this folder's
   * membership is `FolderRepository.invalidateFolderMembership`, which is what
   * `SqliteStorage.deleteEmailsByFolder` calls.
   *
   * Returns the number of rows actually deleted.
   */
  async deleteByFolder(folderId: string): Promise<number> {
    // Get folder path for tag matching
    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
    if (!folder) return 0;

    // `tags` is `|a|b|c|`, so a row that belongs ONLY to this folder has exactly
    // this path between the delimiters and nothing else — modulo the non-folder
    // tags (read/starred/AI categories), which is why membership is compared
    // against the folders table rather than by counting tags.
    const candidates = this.db
      .prepare(`SELECT id, tags FROM emails WHERE instr(tags, '|' || ? || '|') > 0`)
      .all(folder.path) as Array<{ id: string; tags: string }>;
    if (candidates.length === 0) return 0;

    const folderPaths = new Set(
      (this.db.prepare('SELECT path FROM folders').all() as Array<{ path: string }>).map((f) => f.path),
    );
    const orphanIds = candidates
      .filter(({ tags }) => parseTags(tags || '||')
        .filter((tag) => folderPaths.has(tag))
        .every((tag) => tag === folder.path))
      .map(({ id }) => id);
    if (orphanIds.length === 0) return 0;

    const stmt = this.db.prepare('DELETE FROM emails WHERE id = ?');
    const deleteChunk = this.db.transaction((chunk: string[]) => {
      for (const id of chunk) stmt.run(id);
    });
    const CHUNK_SIZE = 500;
    for (let i = 0; i < orphanIds.length; i += CHUNK_SIZE) {
      deleteChunk(orphanIds.slice(i, i + CHUNK_SIZE));
      if (i + CHUNK_SIZE < orphanIds.length) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    return orphanIds.length;
  }

  // ========== Query Methods — Zero JOINs ==========

  /**
   * Build the SQL for an active view filter (unread/starred/attachment) plus an
   * optional AI-category tag, ANDed onto a per-email list query. Shared by the
   * folder list and the unified All-Inboxes list so both honor an active filter.
   */
  private viewFilterSql(filter?: ViewFilter, categoryTag?: string): { sql: string; params: any[] } {
    const parts: string[] = [];
    const params: any[] = [];
    if (filter?.isUnread === true) parts.push("AND instr(tags, '|read|') = 0");
    else if (filter?.isUnread === false) parts.push("AND instr(tags, '|read|') > 0");
    if (filter?.isFlagged) parts.push("AND instr(tags, '|starred|') > 0");
    if (filter?.hasAttachments) parts.push('AND has_attachments = 1');
    if (categoryTag) { parts.push('AND instr(tags, ?) > 0'); params.push(`|${categoryTag}|`); }
    // "Unlabelled": exclude every enabled AI category (same slugs the chips use),
    // so only mail carrying none of them remains.
    if (filter?.noCategory) {
      // Exclude EVERY defined category slug (see search() — disabled-but-tagged
      // categories still render a badge, so they count as "labelled").
      const slugs = (this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[]).map((r) => r.slug);
      for (const slug of slugs) { parts.push("AND instr(tags, '|' || ? || '|') = 0"); params.push(slug); }
    }
    return { sql: parts.join(' '), params };
  }

  /**
   * Get emails by folder (via tags)
   */
  /** Called after pending local operations are protected; mirror acknowledged server state locally. */
  setServerCategories(emailId: string, categories: string[], gmailImportant?: boolean | null, serverKeepsCategories = true): void {
    this.setCategoryAuthority(emailId, categories, 'server', gmailImportant, serverKeepsCategories);
  }

  /** Null releases the override; [] is an explicit choice to leave this mail unlabelled. */
  setManualCategories(emailId: string, categories: string[] | null): void {
    this.setCategoryAuthority(emailId, categories, 'manual');
  }

  /** Independent Gmail flag choice must not turn into a category override or another label-drain writer. */
  setManualImportance(emailId: string, important: boolean): void {
    const row = this.db.prepare('SELECT tags FROM emails WHERE id = ?').get(emailId) as { tags: string } | undefined;
    if (!row) return;
    const tags = important ? addTag(row.tags, 'important') : removeTag(row.tags, 'important');
    this.db.prepare(`UPDATE emails SET manual_important = ?, tags = ?, importance_source = 'user', updated_at = ? WHERE id = ?`)
      .run(Number(important), tags, Math.floor(Date.now() / 1000), emailId);
  }

  private setCategoryAuthority(emailId: string, categories: string[] | null, source: 'server' | 'manual', gmailImportant?: boolean | null, serverKeepsCategories = true): void {
    this.db.transaction(() => {
      const row = this.db.prepare(`
        SELECT tags, server_categories, manual_categories, importance_source, gmail_important, manual_important, ai_categories FROM emails WHERE id = ?
      `).get(emailId) as { tags: string; server_categories: string | null; manual_categories: string | null; importance_source: string;
        gmail_important: number | null; manual_important: number | null; ai_categories: string | null } | undefined;
      if (!row) return;
      const native = gmailImportant === undefined ? row.gmail_important : gmailImportant === null ? null : Number(gmailImportant);
      // Core protects queued operations before reconciliation. Once acknowledged,
      // a later webmail change updates the independent manual flag snapshot too.
      const manualImportant = source === 'server' && typeof gmailImportant === 'boolean' && row.manual_important !== null
        ? Number(gmailImportant) : row.manual_important;
      const definitions = this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[];
      const known = new Set([...definitions.map((d) => d.slug), ...NATIVE_PROVIDER_CATEGORY_SLUGS]);
      const accepted = categories === null ? null : [...new Set(categories)].filter((slug) => known.has(slug));
      const selection = source === 'server' && accepted !== null
        ? providerCategorySelection(accepted, native === null ? null : native === 1) : accepted;
      const previousServer = parseCategorySelection(row.server_categories);
      const previousManual = parseCategorySelection(row.manual_categories);
      const server = source === 'server' ? selection : previousServer;
      const partial = source === 'server' && server !== null && native === null
        ? partialServerCategoryChange(previousServer, server, { serverKeepsCategories, held: previousManual ?? parseTags(row.ai_categories || '||') })
        : null;
      const manual = source === 'manual' ? selection : previousManual === null ? null
        : partial ? withServerImportance(previousManual, partial) : server;
      const encodedServer = server === null ? null : JSON.stringify(server);
      const encodedManual = manual === null ? null : JSON.stringify(manual);
      if (row.server_categories === encodedServer && row.manual_categories === encodedManual &&
          row.gmail_important === native && row.manual_important === manualImportant) return;
      const categoriesChanged = row.server_categories !== encodedServer || row.manual_categories !== encodedManual;
      const ordinaryRefresh = source === 'server' && previousManual === null &&
        (previousServer?.length ?? 0) === 0 && (server?.length ?? 0) === 0;
      const selected = manual ?? server ?? [];
      let tags = row.tags || '||';
      if (partial) {
        for (const slug of partial.removed) tags = removeTag(tags, slug);
        for (const slug of partial.added) tags = addTag(tags, slug);
      } else if (categoriesChanged && !ordinaryRefresh) {
        for (const slug of known) tags = removeTag(tags, slug);
        for (const slug of selected) tags = addTag(tags, slug);
      }
      let importanceSource = row.importance_source;
      if (native !== null) {
        const important = manualImportant !== null ? manualImportant === 1
          : native === 1 || selected.includes('important') || (ordinaryRefresh && hasTag(row.ai_categories || '||', 'important'));
        tags = important ? addTag(tags, 'important') : removeTag(tags, 'important');
        importanceSource = manualImportant !== null || (manual !== null && selected.includes('important')) ? 'user'
          : native === 1 ? 'provider' : important ? 'ai' : 'none';
      } else if (partial) {
        // The mark the AI or the user set, coming back from the server, is still theirs.
        if (partial.removed.includes('important')) importanceSource = 'none';
        else if (partial.added.includes('important') && !hasTag(row.tags || '||', 'important')) importanceSource = manual !== null ? 'user' : 'provider';
      } else if (categoriesChanged && !ordinaryRefresh) {
        importanceSource = selected.includes('important') ? (manual !== null ? 'user' : 'provider') : 'none';
      }
      const authoritative = manual !== null || (server?.length ?? 0) > 0;
      // A mail that has categories keeps them, and the AI's answer with them.
      const keepsVerdict = partial !== null && (manual !== null || row.ai_categories !== null
        || [...known].some((slug) => slug !== 'important' && hasTag(row.tags || '||', slug)));
      const resetsAI = categoriesChanged && !ordinaryRefresh && !keepsVerdict;
      const aiCategories = partial?.removed.includes('important') && row.ai_categories ? removeTag(row.ai_categories, 'important') : row.ai_categories;
      this.db.prepare(`
        UPDATE emails SET server_categories = ?, manual_categories = ?, gmail_important = ?, manual_important = ?, tags = ?, importance_source = ?,
          agent_status = CASE WHEN ? THEN 'pending' ELSE agent_status END,
          ai_categories = ?,
          ai_processed_at = CASE WHEN ? THEN NULL ELSE ai_processed_at END,
          ai_confidence = CASE WHEN ? THEN 0 ELSE ai_confidence END,
          ai_reasoning = CASE WHEN ? THEN NULL ELSE ai_reasoning END,
          ai_parse_failure_count = CASE WHEN ? THEN 0 ELSE ai_parse_failure_count END,
          ai_agent_failure_count = CASE WHEN ? THEN 0 ELSE ai_agent_failure_count END,
          label_status = CASE WHEN ? THEN ? ELSE label_status END, updated_at = ? WHERE id = ?
      `).run(encodedServer, encodedManual, native, manualImportant, tags, importanceSource,
        Number(resetsAI), resetsAI ? null : aiCategories, Number(resetsAI), Number(resetsAI), Number(resetsAI), Number(resetsAI), Number(resetsAI),
        Number(resetsAI), authoritative ? 'done' : null, Math.floor(Date.now() / 1000), emailId);
    })();
  }

  async getByFolder(folderId: string, options: PaginationOptions & { categoryTag?: string; collapseThreads?: boolean }): Promise<EmailRecord[]> {
    // Whitelist sort inputs — they're interpolated into the SQL
    let sortCol = this.camelToSnake(options.sortBy || 'date');
    if (!EMAIL_SORT_COLUMNS.has(sortCol)) sortCol = 'date';
    const sortDir = (options.sortOrder || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    // Get folder path for tag matching
    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
    this.logQuery('getByFolder', { folderId, folderPath: folder?.path, limit: options.limit, offset: options.offset, sortBy: sortCol, sortOrder: sortDir });
    if (!folder) return [];

    // Read-model fast path: pull the folder's threads from the indexed
    // thread_folders projection (O(log n) keyset over the covering index)
    // instead of an unindexed instr(tags) full-table scan — the fix for the
    // per-folder scan storms on large mailboxes. Only when the CALLER opted into
    // thread-collapsed pages (the interactive view; bulk per-message callers
    // must not get cross-folder hydrated rows), the read-model is ready, AND the
    // query maps cleanly onto it: default date-descending order (the index's
    // order) and no per-category-slug filter (thread_folders has no per-slug
    // column). Anything else falls through to the legacy scan.
    if (options.collapseThreads && this.readModelReadsEnabled() && !options.categoryTag && sortCol === 'date' && sortDir === 'DESC') {
      return this.listFolderFast(folderId, { limit: options.limit, offset: options.offset, viewFilter: options.filter });
    }

    const folders = conversationFoldersIn(this.db);
    const excludeSpecial = listingExclusion(folder.path, 'tags', folders);
    const { sql: filterSql, params: filterParams } = this.viewFilterSql(options.filter, options.categoryTag);
    const rows = this.timed('getByFolder', () => this.db
      .prepare(`
        SELECT ${this.listSelect()}, ${this.threadMeta(folders)}
        FROM emails
        WHERE instr(tags, '|' || ? || '|') > 0
        ${excludeSpecial}
        ${filterSql}
        ORDER BY ${sortCol} ${sortDir}
        LIMIT ? OFFSET ?
      `)
      .all(folder.path, ...filterParams, options.limit, options.offset) as any[],
      { folder: folder.path, filter: options.filter },
    );

    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * How many messages `getByFolder` would return for this folder under the same
   * view filter / category — the "of N" for a per-message folder listing.
   *
   * Shares `getByFolder`'s WHERE (folder tag + special-folder exclusions + the
   * view filter), so the count and the list can't disagree. Message-level, like
   * the list it heads — it does NOT collapse threads.
   */
  async countByFolder(folderId: string, options: { filter?: ViewFilter; categoryTag?: string } = {}): Promise<number> {
    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
    if (!folder) return 0;
    const excludeSpecial = listingExclusion(folder.path, 'tags', conversationFoldersIn(this.db));
    const { sql: filterSql, params: filterParams } = this.viewFilterSql(options.filter, options.categoryTag);
    const result = this.timed('countByFolder', () => this.db
      .prepare(`
        SELECT COUNT(*) as count
        FROM emails
        WHERE instr(tags, '|' || ? || '|') > 0
        ${excludeSpecial}
        ${filterSql}
      `)
      .get(folder.path, ...filterParams) as { count: number },
      { folder: folder.path, filter: options.filter },
    );
    return result?.count ?? 0;
  }

  /**
   * "All Email" (Trash/Spam/Drafts/Sent excluded) — paged by CONVERSATION.
   *
   * The list renders one row per conversation, so the page window has to be
   * conversations too: a message-grained LIMIT 100 collapsed to however many
   * rows those 100 messages happened to belong to, and split a thread across
   * the page boundary. See {@link getStarred} — same bug, same shape.
   */
  async getAll(options: { limit?: number; offset?: number } = {}): Promise<EmailRecord[]> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;
    this.logQuery('getAll', { limit, offset });
    return this.listAllMailThreads(limit, offset);
  }

  /**
   * Get starred emails (excluding Trash/Spam) — paged by CONVERSATION.
   *
   * The list renders one row per conversation, so the page window has to be
   * conversations too: a message-grained LIMIT 50 collapsed to 15 visible rows
   * and split a thread across the page boundary.
   */
  async getStarred(options: { limit?: number; offset?: number } = {}): Promise<EmailRecord[]> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;
    this.logQuery('getStarred', { limit, offset });
    return this.listFlagViewThreads('starred', limit, offset);
  }

  /**
   * Get important emails (excluding Trash/Spam) — paged by CONVERSATION, see
   * {@link getStarred}. Newest first, or by AI score with `priorityFirst`: the
   * order the list is shown in, or a page holds the wrong conversations.
   */
  async getImportant(options: { limit?: number; offset?: number; priorityFirst?: boolean } = {}): Promise<EmailRecord[]> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;
    this.logQuery('getImportant', { limit, offset });
    return this.listFlagViewThreads('important', limit, offset, options.priorityFirst ? 'priority' : 'newest');
  }

  /**
   * The Snoozed view — paged by CONVERSATION, soonest back first.
   *
   * The list renders one row per conversation, so the window and the "of N"
   * have to be conversations too; see {@link getStarred} for the same bug in
   * the other folder-less views.
   *
   * Unlike those, this hydrates only the SNOOZED messages of the page's
   * conversations rather than every message they hold: the view exists to show
   * what is coming back and when, so mail that already arrived is not part of
   * it. It also keeps the guarantee every caller relies on — each returned row
   * carries a `snoozeUntil`, which is what makes a snooze record out of it.
   */
  async getSnoozed(options: { limit?: number; offset?: number } = {}): Promise<EmailRecord[]> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;
    this.logQuery('getSnoozed', { limit, offset });

    const folders = conversationFoldersIn(this.db);
    const tids = this.timed('listSnoozed', () => this.db
      .prepare(snoozedThreadsPageSql(folders))
      .all(limit, offset) as { tid: string }[], { limit, offset });
    if (tids.length === 0) return [];

    const threadIds = tids.map((t) => t.tid);
    const rows = this.db
      .prepare(`
        SELECT ${this.listSelect()}, ${this.threadMeta(folders)} FROM emails
        WHERE instr(tags, '|snoozed|') > 0
          AND snooze_until IS NOT NULL
          ${threadFolderExclusion('emails', folders)}
          AND ${threadsIn(threadIds.length)}
        ORDER BY snooze_until ASC
      `)
      .all(...threadIds) as any[];

    return orderByThreadRank(rows.map(row => this.rowToRecord(row)), threadIds);
  }

  /**
   * Get due snoozed emails (snooze_until <= now). Not mail in Trash or Spam:
   * the user is done with it, and waking it made Trash show it as unread.
   */
  async getDueSnoozed(): Promise<EmailRecord[]> {
    const now = this.now();
    const rows = this.db
      .prepare(`
        SELECT ${this.emailSelect()} FROM emails
        WHERE instr(tags, '|snoozed|') > 0
          AND snooze_until IS NOT NULL
          AND snooze_until <= ?
          ${threadFolderExclusion('emails', conversationFoldersIn(this.db))}
      `)
      .all(now) as any[];

    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * End the snooze of mail that is in Trash or Spam now, whichever way it got
   * there ({@link update} does it for the moves made here). Returns how many.
   */
  clearSnoozesOfDeletedMail(): number {
    // By its own small index: this runs every minute.
    const snoozed = prepared(this.db, `SELECT id, tags FROM emails WHERE snooze_until IS NOT NULL AND instr(tags, '|snoozed|') > 0`)
      .all() as { id: string; tags: string }[];
    if (snoozed.length === 0) return 0;
    const folders = conversationFoldersIn(this.db);
    return this.clearSnooze(snoozed.filter((row) => isDeletedOrJunkCopy(row.tags, folders))).length;
  }

  /** Take the snooze off these rows, in one step, and nothing else. Answers those it was on. */
  private clearSnooze(rows: ReadonlyArray<{ id: string; tags: string }>): string[] {
    const clear = prepared(this.db, 'UPDATE emails SET tags = ?, snooze_until = NULL, snooze_original_tags = NULL WHERE id = ? AND tags = ?');
    return this.db.transaction(() => rows
      .filter((row) => clear.run(removeTag(row.tags, SNOOZED_TAG), row.id, row.tags).changes > 0)
      .map((row) => row.id))();
  }

  /** The rows of the conversation one message is in, as the snooze questions need them. Empty when it is gone. */
  private conversationRowsOf(emailId: string): Array<{ id: string; tags: string; date: number; snoozeUntil: number | null }> {
    return prepared(this.db, `SELECT id, tags, date, snooze_until AS snoozeUntil FROM emails
      WHERE thread_id = (SELECT thread_id FROM emails WHERE id = ?)`).all(emailId) as ReturnType<EmailRepository['conversationRowsOf']>;
  }

  /**
   * Snooze the whole conversation of one message (Unix seconds), in one step:
   * every message in it (core `conversationMembers`), not only those a search
   * or a category tab has loaded, or the others would stay awake in the Inbox.
   * A row that is no message of it, a draft, is snoozed alone. Answers the ids;
   * none when the message is not here any more.
   */
  snoozeConversation(emailId: string, until: number): string[] {
    const rows = this.conversationRowsOf(emailId);
    const members = conversationMembers(rows, conversationFoldersIn(this.db));
    const chosen = members.some((row) => row.id === emailId) ? members : rows.filter((row) => row.id === emailId);
    const snooze = prepared(this.db, 'UPDATE emails SET tags = ?, snooze_until = ?, snooze_original_tags = ?, updated_at = ? WHERE id = ?');
    this.db.transaction(() => chosen.forEach((row) => snooze.run(
      addTag(removeTag(row.tags, WAS_SNOOZED_TAG), SNOOZED_TAG), until, row.tags, this.now(), row.id)))();
    return chosen.map((row) => row.id);
  }

  /**
   * End the snooze of the whole conversation of one message, because the user
   * says so: all of it is as it was. Null when the message is not here any more.
   */
  unsnoozeConversation(emailId: string): string[] | null {
    const rows = this.conversationRowsOf(emailId);
    return rows.length === 0 ? null : this.clearSnooze(rows.filter(isSnoozedCopy));
  }

  /**
   * Somebody wrote in a conversation that sleeps: the new message is what the
   * user waited for, so the older ones wake with it, read or unread as they
   * were. Left asleep, they came back a second time, unread and announced, at
   * the time the snooze was for. Answers the ids of what woke.
   *
   * Not for the user's own reply, a draft, mail that went to Trash or Spam, or
   * a message older than what sleeps, which was only stored late.
   */
  wakeAnsweredConversation(newEmailId: string): string[] {
    // By the snooze's own small index: asked for every new message.
    const asleep = prepared(this.db, `SELECT id, tags, date FROM emails
      WHERE snooze_until IS NOT NULL AND instr(tags, '|snoozed|') > 0
        AND thread_id = (SELECT thread_id FROM emails WHERE id = @id) AND id <> @id`)
      .all({ id: newEmailId }) as { id: string; tags: string; date: number }[];
    if (asleep.length === 0) return [];
    const reply = prepared(this.db, 'SELECT tags, date FROM emails WHERE id = ?').get(newEmailId) as { tags: string; date: number };
    const folders = conversationFoldersIn(this.db);
    const answers = !isDraftRow(reply.tags, folders) && !isDeletedOrJunkCopy(reply.tags, folders) && isReceivedCopy(reply.tags, folders)
      && asleep.every((row) => row.date <= reply.date);
    return answers ? this.clearSnooze(asleep) : [];
  }

  /**
   * Get emails by thread — what the thread view opens (`emails:thread`):
   * every conversation row plus the thread's live drafts (the compose box
   * needs them), with Trash/Spam/Junk copies left out.
   *
   * Opened from Trash or Spam (`openFolderPath`), it is what that folder holds of the
   * conversation instead. A deleted reply could not be read at all while the rest of
   * its conversation lived on: Trash opened the living mail, beside "Delete forever"
   * for the one that was not on screen.
   */
  async getByThread(threadId: string, openFolderPath?: string): Promise<EmailRecord[]> {
    this.logQuery('getByThread', { threadId });
    // Exclude Trash/Spam/Junk copies — a message the user deleted (moved to
    // Trash) must not reappear in the conversation. Without this, a trashed
    // draft kept getting reattached to its thread by subject+participants and
    // showing up again after every delete (matches Gmail: trashing a message
    // removes it from the conversation view).
    const folders = conversationFoldersIn(this.db);
    // SQL leaves mail of the same second in any order: a reply above the mail it answers.
    const inOrder = (found: any[]): EmailRecord[] =>
      found.map((row) => this.rowToRecord(row)).sort((a, b) => a.date - b.date || compareConversationOrder(a, b));
    if (openFolderPath && deletedOrJunkPaths(folders).includes(openFolderPath)) {
      const filed = this.db
        .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE thread_id = ? AND instr(tags, ?) > 0`)
        .all(threadId, `|${openFolderPath}|`) as any[];
      // Nothing of it is there any more (just restored): the conversation as anywhere else.
      if (filed.length > 0) return inOrder(filed);
    }
    const excludeTrash = threadFolderExclusion('emails', folders);
    let rows = this.db
      .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE thread_id = ? ${excludeTrash} ORDER BY date ASC`)
      .all(threadId) as any[];

    // If the exclusion leaves no MESSAGE, the whole conversation lives in
    // Trash/Spam/Junk (e.g. the user is viewing the Junk folder). The exclusion
    // is only meant to hide trashed/spam copies from an otherwise-normal
    // conversation — it shouldn't make an all-junk thread un-openable. Fall
    // back to the unfiltered thread, exactly when core's conversationMembers
    // falls back to the excluded copies (and the list row's "(N)" counts them).
    //
    // "No message", not "no row": a live draft reply is a row but never a
    // message. Checking only for an empty result let a Junk thread with a
    // draft open as that draft alone — every real message hidden while the
    // list row said (2). A thread that is nothing but drafts keeps its
    // filtered rows: falling back would only add trashed drafts.
    const isMessage = (row: { tags: string }): boolean => !isDraftRow(row.tags, folders);
    if (!rows.some(isMessage)) {
      const all = this.db
        .prepare(`SELECT ${this.emailSelect()} FROM emails WHERE thread_id = ? ORDER BY date ASC`)
        .all(threadId) as any[];
      if (rows.length === 0 || all.some(isMessage)) rows = all;
    }

    return inOrder(rows);
  }

  // ========== Conversation membership ==========
  // Main's questions about a conversation — which rows are in it, which is
  // first, is there anything after this email — answered by core's ONE
  // membership predicate over light rows, never by SQL of its own. The
  // renderer asks the same questions with the same functions, so the two
  // processes cannot disagree about drafts, Trash copies or order (see
  // core `utils/conversation-membership.ts`).

  /** Every row of a thread (drafts and Trash copies included), light columns only. */
  getThreadLightRowsSync(threadId: string): ConversationLightRow[] {
    const rows = prepared(
      this.db,
      'SELECT id, message_id, tags, date, in_reply_to, "references", uid, from_address, from_name FROM emails WHERE thread_id = ?',
    ).all(threadId) as Array<{
      id: string; message_id: string; tags: string; date: number; in_reply_to: string | null; references: string | null; uid: number | null;
      from_address: string; from_name: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      messageId: row.message_id,
      tags: row.tags,
      date: row.date,
      inReplyTo: row.in_reply_to,
      references: row.references,
      uid: row.uid,
      fromAddress: row.from_address,
      fromName: row.from_name,
    }));
  }

  /**
   * Whether this email has left the user's mail: it is no longer stored, sits in Trash or
   * Spam, or is judged spam. Read now, in the caller's own tick, for whoever is about to
   * act on it by itself. Throws when it cannot be read: that is not "still there".
   */
  isGoneSync(emailId: string): boolean {
    const row = prepared(this.db, 'SELECT tags, spam_user_verdict AS spamUserVerdict FROM emails WHERE id = ?')
      .get(emailId) as { tags: string; spamUserVerdict: 'spam' | 'ham' | null } | undefined;
    return !row || isDeletedOrJunkCopy(row.tags, conversationFoldersIn(this.db)) || isSpamProtectedEmail(row);
  }

  /**
   * Whether an answer the user has written to this email, or in its conversation, still waits
   * in the Outbox: held for Undo, scheduled, offline or refused. It is theirs already, though
   * no Sent copy and no draft says so. A forward answers nobody. Throws when it cannot be read.
   */
  hasUnsentAnswerSync(email: { id: string; threadId?: string | null }): boolean {
    const waiting = prepared(this.db, `
      SELECT json_extract(payload, '$.inReplyTo') AS answered FROM pending_sends
       WHERE COALESCE(smtp_accepted, 0) = 0 AND COALESCE(json_extract(payload, '$.kind'), '') <> 'forward'
    `).all() as Array<{ answered: string | null }>;
    const answered = new Set(waiting.map((send) => messageIdKey(send.answered)).filter(Boolean));
    if (answered.size === 0) return false;
    return (prepared(this.db, 'SELECT message_id AS messageId FROM emails WHERE id = @id OR thread_id = @threadId')
      .all({ id: email.id, threadId: email.threadId ?? null }) as Array<{ messageId: string | null }>)
      .some(({ messageId }) => answered.has(messageIdKey(messageId)));
  }

  /** The conversation's members as light rows, in conversation order. */
  getConversationMemberRowsSync(threadId: string): ConversationLightRow[] {
    return conversationMembers(this.getThreadLightRowsSync(threadId), conversationFoldersIn(this.db));
  }

  /**
   * The conversation's members as full records (bodies included, inline images
   * inflated), in conversation order. Unlike {@link getByThread} it never
   * returns a draft, and it orders by core's total order rather than SQL's
   * `ORDER BY date` (which leaves same-second ties unspecified). Only the
   * members' bodies are read.
   */
  getConversationMembers(threadId: string): EmailRecord[] {
    const members = this.getConversationMemberRowsSync(threadId);
    if (members.length === 0) return [];
    const byId = new Map(this.getByIdsSync(members.map((m) => m.id)).map((record) => [record.id, record]));
    return members
      .map((member) => byId.get(member.id))
      .filter((record): record is EmailRecord => record !== undefined);
  }

  /**
   * The key of the thread's FIRST member for the first-email split cache — its
   * Message-ID key and the fingerprint of its STORED raw body — or null when
   * the thread has no member.
   *
   * The stored form, deliberately: `raw_body` keeps inline images as
   * `sarv-inline:` refs, while every record handed out (`rowToRecord`) has them
   * inflated back to base64, and a body streamed from IMAP keeps its own
   * whitespace. A fingerprint of either would never match this one, so only
   * main computes it, from here.
   */
  firstMemberKeySync(threadId: string): FirstSplitKey | null {
    const first = this.getConversationMemberRowsSync(threadId)[0];
    if (!first) return null;
    const row = prepared(
      this.db,
      `SELECT ${rawBodyExpression('emails')} AS raw_body FROM emails WHERE id = ?`,
    ).get(first.id) as { raw_body: string | null } | undefined;
    // No row means it vanished between the two reads: no key, rather than a
    // key for an empty body that a split could then be saved against.
    if (!row) return null;
    return firstSplitKeyFor(threadId, first, row.raw_body);
  }

  /**
   * Does `emailId`'s conversation hold a member AFTER it (core
   * `hasNewerMember`)? Newer drafts and newer Trash copies do not count, nor —
   * for a dated email — do rows with an unreadable date; for an UNDATED email
   * any other member counts, since doubt must read as "already answered".
   * False when the email does not exist.
   */
  hasNewerMember(threadId: string, emailId: string): boolean {
    const rows = this.getThreadLightRowsSync(threadId);
    const email = rows.find((row) => row.id === emailId)
      ?? (prepared(this.db, 'SELECT id, date, in_reply_to AS inReplyTo, "references", uid FROM emails WHERE id = ?').get(emailId) as
        Pick<ConversationLightRow, 'id' | 'date' | 'inReplyTo' | 'references' | 'uid'> | undefined);
    if (!email) return false;
    return coreHasNewerMember(rows, email, conversationFoldersIn(this.db));
  }

  /**
   * Does the thread hold a LIVE draft the user is writing (core
   * `hasLiveUserDraftAmong`)? Any live draft counts, not only the newest row;
   * drafts in Trash, `\Deleted` ones and Sent copies do not; the agent's own
   * drafts are excluded by `agentDraftKeys` (Message-ID keys).
   */
  hasLiveUserDraftSync(threadId: string, agentDraftKeys: Iterable<string>): boolean {
    return hasLiveUserDraftAmong(this.getThreadLightRowsSync(threadId), conversationFoldersIn(this.db), agentDraftKeys);
  }

  /**
   * Get emails by AI category tag (e.g., 'important', 'needs_response')
   */
  async getByCategory(
    categorySlug: string,
    options: { limit?: number; offset?: number; folderId?: string; filter?: ViewFilter } = {}
  ): Promise<EmailRecord[]> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;
    this.logQuery('getByCategory', { categorySlug, limit, offset, folderId: options.folderId });

    // An active view filter (unread/starred/attachment) is literal SQL with no
    // bound params, so category tabs honor it without disturbing param order.
    const { sql: filterSql } = this.viewFilterSql(options.filter);

    let sql: string;
    const params: any[] = [categorySlug];

    if (options.folderId) {
      const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(options.folderId) as any;
      if (!folder) return [];
      sql = `
        SELECT ${this.emailSelect()} FROM emails
        WHERE instr(tags, '|' || ? || '|') > 0
          AND instr(tags, '|' || ? || '|') > 0
          ${filterSql}
        ORDER BY date DESC
        LIMIT ? OFFSET ?
      `;
      params.push(folder.path, limit, offset);
    } else {
      sql = `
        SELECT ${this.emailSelect()} FROM emails
        WHERE instr(tags, '|' || ? || '|') > 0
          ${filterSql}
        ORDER BY date DESC
        LIMIT ? OFFSET ?
      `;
      params.push(limit, offset);
    }

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * Get uncategorized emails (AI processed but no category tags)
   */
  async getUncategorized(
    categorySlugs: string[],
    options: { limit?: number; offset?: number; folderId?: string } = {}
  ): Promise<EmailRecord[]> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;
    this.logQuery('getUncategorized', { excludeSlugs: categorySlugs.length, limit, offset, folderId: options.folderId });

    // Build conditions to exclude all known categories
    const excludeConditions = categorySlugs
      .map(() => `AND instr(tags, '|' || ? || '|') = 0`)
      .join('\n        ');

    const params: any[] = [...categorySlugs];

    let folderCondition = '';
    if (options.folderId) {
      const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(options.folderId) as any;
      if (!folder) return [];
      folderCondition = `AND instr(tags, '|' || ? || '|') > 0`;
      params.push(folder.path);
    }

    params.push(limit, offset);

    const rows = this.db.prepare(`
      SELECT ${this.emailSelect()} FROM emails
      WHERE ai_processed_at IS NOT NULL
        AND instr(tags, '|spam|') = 0
        ${excludeConditions}
        ${folderCondition}
      ORDER BY date DESC
      LIMIT ? OFFSET ?
    `).all(...params) as any[];

    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * Search emails with filters
   */
  async search(query: SearchQuery): Promise<EmailRecord[]> {
    this.logQuery('search', { folderPath: query.folderPath, scope: query.scope, aiCategory: query.aiCategory, from: query.from, to: query.to, subject: query.subject, isUnread: query.isUnread, isFlagged: query.isFlagged, hasAttachments: query.hasAttachments, limit: query.limit });
    let sql = `SELECT ${this.listSelect()}, ${this.threadMeta()} FROM emails WHERE 1=1`;
    const params: any[] = [];

    // Folder scoping: specific folder or "all" (excludes special folders)
    if (query.folderPath) {
      sql += ` AND instr(tags, '|' || ? || '|') > 0`;
      params.push(query.folderPath);
      // Exclude emails that are also in Trash/Spam (unless searching IN Trash/Spam)
      sql += ` ${otherSpecialFoldersExclusion(query.folderPath, 'tags', conversationFoldersIn(this.db))}`;
    } else if (query.scope === 'all' || (!query.folderPath && !query.folderIds?.length)) {
      // "All Email" scope: the same exclusions the All Email list uses, so a
      // search across everything covers exactly what that list shows.
      sql += `
          ${excludeNonMailSql(conversationFoldersIn(this.db))}`;
    }

    // Legacy folderIds support
    if (query.folderIds && query.folderIds.length > 0) {
      for (const folderId of query.folderIds) {
        const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
        if (folder) {
          sql += ` AND instr(tags, '|' || ? || '|') > 0`;
          params.push(folder.path);
        }
      }
    }

    // AI category filter
    if (query.aiCategory) {
      sql += ` AND instr(tags, '|' || ? || '|') > 0`;
      params.push(query.aiCategory);
    }

    // "Unlabelled" filter — mail carrying NONE of the enabled AI categories.
    // Excludes every enabled category slug (same slugs the category chips use),
    // so a mail with any category drops out.
    if (query.noCategory) {
      // Exclude EVERY defined category slug (not just is_enabled=1) — a mail can
      // carry a tag for a category that's since been disabled, and it still shows
      // a badge (badges read all slugs), so it must count as "labelled".
      const slugs = (this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[]).map((r) => r.slug);
      for (const slug of slugs) {
        sql += ` AND instr(tags, '|' || ? || '|') = 0`;
        params.push(slug);
      }
    }

    if (query.threadIds && query.threadIds.length > 0) {
      sql += ` AND thread_id IN (${query.threadIds.map(() => '?').join(',')})`;
      params.push(...query.threadIds);
    }

    if (query.from) {
      sql += ` AND from_address LIKE ? ESCAPE '\\'`;
      params.push(this.likeContains(query.from));
    }

    if (query.to) {
      sql += ` AND to_address LIKE ? ESCAPE '\\'`;
      params.push(this.likeContains(query.to));
    }

    if (query.subject) {
      sql += ` AND subject LIKE ? ESCAPE '\\'`;
      params.push(this.likeContains(query.subject));
    }

    if (query.hasAttachments !== undefined) {
      sql += ` AND has_attachments = ?`;
      params.push(query.hasAttachments ? 1 : 0);
    }

    if (query.isUnread !== undefined) {
      sql += query.isUnread
        ? ` AND instr(tags, '|read|') = 0`
        : ` AND instr(tags, '|read|') > 0`;
    }

    if (query.isFlagged !== undefined) {
      sql += query.isFlagged
        ? ` AND instr(tags, '|starred|') > 0`
        : ` AND instr(tags, '|starred|') = 0`;
    }

    if (query.dateFrom) {
      sql += ` AND date >= ?`;
      params.push(query.dateFrom);
    }

    if (query.dateTo) {
      sql += ` AND date <= ?`;
      params.push(query.dateTo);
    }

    // Text search (subject + body)
    if (query.query?.trim()) {
      sql += ` AND (subject LIKE ? ESCAPE '\\' OR ${cleanBodyExpression()} LIKE ? ESCAPE '\\'`
        + ` OR ${rawBodyExpression()} LIKE ? ESCAPE '\\')`;
      const q = this.likeContains(query.query.trim());
      params.push(q, q, q);
    }

    // Whitelist sort inputs — they're interpolated into the SQL
    let sortCol = this.camelToSnake(query.sortBy || 'date');
    if (!EMAIL_SORT_COLUMNS.has(sortCol)) sortCol = 'date';
    const sortDir = (query.sortOrder || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    sql += ` ORDER BY ${sortCol} ${sortDir}`;

    if (query.limit) {
      sql += ` LIMIT ?`;
      params.push(query.limit);
    }

    if (query.offset) {
      sql += ` OFFSET ?`;
      params.push(query.offset);
    }

    const rows = this.timed('search', () => this.db.prepare(sql).all(...params) as any[],
      { folder: query.folderPath, scope: query.scope });
    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * Full text search using LIKE
   */
  async fullTextSearch(query: string, options?: SearchQuery): Promise<EmailRecord[]> {
    this.logQuery('fullTextSearch', { query, limit: options?.limit, folderIds: options?.folderIds?.length });
    const searchTerm = this.likeContains(query);

    let sql = `
      SELECT ${this.emailSelect()} FROM emails
      WHERE (
        subject LIKE ? ESCAPE '\\' OR
        from_address LIKE ? ESCAPE '\\' OR
        from_name LIKE ? ESCAPE '\\' OR
        to_address LIKE ? ESCAPE '\\' OR
        ${cleanBodyExpression()} LIKE ? ESCAPE '\\'
      )
    `;

    const params: any[] = [searchTerm, searchTerm, searchTerm, searchTerm, searchTerm];

    if (options?.folderIds && options.folderIds.length > 0) {
      for (const folderId of options.folderIds) {
        const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
        if (folder) {
          sql += ` AND instr(tags, '|' || ? || '|') > 0`;
          params.push(folder.path);
        }
      }
    }

    sql += ` ORDER BY date DESC`;

    if (options?.limit) {
      sql += ` LIMIT ?`;
      params.push(options.limit);
    } else {
      sql += ` LIMIT 100`;
    }

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * Get recently synced emails
   */
  async getRecent(options: { sinceTimestamp: number; limit?: number }): Promise<EmailRecord[]> {
    const limit = options.limit || 50;
    this.logQuery('getRecent', { sinceTimestamp: options.sinceTimestamp, limit });

    const rows = this.db
      .prepare(`
        SELECT ${this.emailSelect()} FROM emails
        WHERE received_date >= ? OR date >= ?
        ORDER BY received_date DESC
        LIMIT ?
      `)
      .all(options.sinceTimestamp, options.sinceTimestamp, limit) as any[];

    return rows.map(row => this.rowToRecord(row));
  }

  // ========== Count Methods ==========

  /**
   * How many CONVERSATIONS the "All Email" list holds — the "of N" that heads
   * it, in the same unit {@link getAll} pages by, so the denominator can never
   * promise a page the list doesn't have (or hide one it does).
   */
  async getAllCount(): Promise<number> {
    return this.countAllMailThreads();
  }

  /** The "of N" heading the Important view — CONVERSATIONS, the same unit
   *  {@link getImportant} pages by, so the denominator can never promise pages
   *  the list cannot show. */
  async getImportantCount(): Promise<number> {
    return this.countFlagViewThreads('important');
  }

  /** The "of N" heading the Starred view — CONVERSATIONS, see
   *  {@link getImportantCount}. */
  async getStarredCount(): Promise<number> {
    return this.countFlagViewThreads('starred');
  }

  async getUnreadImportantCount(): Promise<number> {
    const result = this.db
      .prepare(`
        SELECT COUNT(*) as count FROM emails
        WHERE instr(tags, '|important|') > 0
          AND instr(tags, '|read|') = 0
      `)
      .get() as { count: number };
    return result.count;
  }

  /** The "of N" heading the Snoozed view, and the sidebar's snoozed badge —
   *  CONVERSATIONS, the unit {@link getSnoozed} pages by, under exactly the same
   *  predicate. It used to count the TAG alone: a row tagged `|snoozed|` with no
   *  `snooze_until` was counted but could never be listed, so the badge and the
   *  header both promised mail that did not exist. */
  async getSnoozedCount(): Promise<number> {
    const row = this.timed('countSnoozed', () => this.db
      .prepare(`SELECT COUNT(*) as count FROM (${snoozedThreadsSql('', conversationFoldersIn(this.db))})`)
      .get() as { count: number });
    return row.count;
  }

  /**
   * Mark all sent folder emails as read
   */
  async markSentAsRead(): Promise<number> {
    // Find emails with sent folder tags that aren't read
    const unreadSent = this.db
      .prepare(`
        SELECT id, tags FROM emails
        WHERE (${SENT_FOLDER_TAG_SQL})
          AND instr(tags, '|read|') = 0
      `)
      .all() as { id: string; tags: string }[];

    if (unreadSent.length === 0) return 0;

    const updateStmt = this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?');
    let updated = 0;

    for (const email of unreadSent) {
      const newTags = addTag(email.tags, 'read');
      updateStmt.run(newTags, email.id);
      updated++;
    }

    return updated;
  }

  // ========== Section Queries (per-section independent pagination) ==========

  /** SQL fragment to scope to a folder path (if provided) */
  private folderScope(folderPath?: string): { sql: string; params: any[] } {
    if (!folderPath) return { sql: '', params: [] };
    return { sql: `AND instr(tags, '|' || ? || '|') > 0`, params: [folderPath] };
  }

  /**
   * A section's conversations before the read model is ready. Membership is a
   * HAVING over the grouped conversation, not a WHERE on each email, so a thread
   * cannot fit two sections: unread is asked of the rows this list shows, a star
   * and "important" of the whole conversation, as in the read model
   * (thread-rollup). Its date and score are the conversation's too, so both cut
   * the same pages.
   */
  private legacySectionSource(membership: SectionMembership, folderPath?: string, viewFilter?: ViewFilter): ThreadSource {
    const folder = this.folderScope(folderPath);
    const folders = conversationFoldersIn(this.db);
    // Trash and Spam load every copy of a conversation, the other lists all but
    // those two's (hydrateThreads), and its place in the list is taken from them.
    const [lastDate, maxPriority] = folderPath && deletedOrJunkPaths(folders).includes(folderPath)
      ? [`(SELECT MAX(${listDateSql('m')}) FROM emails m WHERE m.thread_id = g.thread_id)`,
        '(SELECT MAX(COALESCE(m.priority_score, 0)) FROM emails m WHERE m.thread_id = g.thread_id)']
      : [threadLastDateSql('g.thread_id', folders), threadMaxPrioritySql('g.thread_id', folders)];
    // A quick-filter (unread/read/starred/attachment/unlabelled) is a THREAD-level
    // condition ANDed into the section's HAVING — NOT a per-email WHERE. Applied
    // per-email it would keep a thread that merely CONTAINS one matching mail (e.g.
    // one uncategorized reply) and the outer query would then still show the whole
    // thread, including its labelled mail. Thread-level (e.g. "no email in the
    // thread is categorized") matches how the sections themselves are defined.
    const vf = this.viewFilterThreadHaving(viewFilter, folders);
    return {
      sql: `(
        SELECT g.thread_id,
               ${lastDate} AS last_message_date,
               ${maxPriority} AS max_priority_score
        FROM (
          SELECT thread_id FROM emails
          WHERE 1=1
            ${listingExclusion(folderPath, 'tags', folders)}
            ${folder.sql}
          GROUP BY thread_id
          HAVING ${sectionHavingSql(membership, folders)}
            ${vf.sql}
        ) g
      ) tf WHERE 1 = 1`,
      params: [...folder.params, ...vf.params],
    };
  }

  /** The same conversations from the read model: a flat indexed scan of `thread_folders`. */
  private sectionSource(membership: SectionMembership, folderId: string, viewFilter?: ViewFilter): ThreadSource {
    return {
      sql: `thread_folders tf WHERE tf.folder_id = ? ${sectionColumnsSql(membership)} ${this.viewFilterFlagSql(viewFilter)}`,
      params: [folderId],
    };
  }

  /**
   * One page of a list, as the conversations' places in the order the window
   * shows them (core `compareThreadRank`): newest first, or new mail still
   * waiting for its score, then score, then date when the reader asked for
   * priority order. A page picked in any other order holds the wrong
   * conversations.
   */
  private threadPage(source: ThreadSource, page: ThreadPageOptions): ThreadRank[] {
    const read = (where: string, ...params: unknown[]): ThreadRank[] => (this.db
      .prepare(`SELECT tf.thread_id, tf.last_message_date, tf.max_priority_score FROM ${source.sql} ${where}`)
      .all(...source.params, ...params) as { thread_id: string; last_message_date: number; max_priority_score: number }[])
      .map((row) => ({ threadId: row.thread_id, accountId: '', date: row.last_message_date, score: row.max_priority_score, awaiting: false }));
    if (!page.priorityFirst) {
      return read('ORDER BY tf.last_message_date DESC, tf.thread_id DESC LIMIT ? OFFSET ?', page.limit, page.offset);
    }

    // Mail can only be waiting for its score while it is new, so only the last
    // day's conversations are looked at to find it.
    const since = awaitingScoreSince();
    const waiting = this.threadsAwaitingScore(read('AND tf.last_message_date > ?', since), since);
    const first = waiting.slice(page.offset, page.offset + page.limit);
    if (first.length === page.limit) return first;
    return [...first, ...read(
      `AND tf.thread_id NOT IN (SELECT value FROM json_each(?))
        ORDER BY tf.max_priority_score DESC, tf.last_message_date DESC, tf.thread_id DESC LIMIT ? OFFSET ?`,
      JSON.stringify(waiting.map((rank) => rank.threadId)), page.limit - first.length, Math.max(0, page.offset - waiting.length),
    )];
  }

  /** Of these conversations, the ones whose newest message is not scored yet, in list order. */
  private threadsAwaitingScore(recent: ThreadRank[], since: number): ThreadRank[] {
    if (recent.length === 0) return [];
    const rows = this.db.prepare(`
      SELECT id, thread_id AS threadId, tags, date, priority_score AS priorityScore, ai_processed_at AS aiProcessedAt,
             snooze_until, snooze_original_tags
      FROM emails WHERE thread_id IN (SELECT value FROM json_each(?))
      ORDER BY date DESC
    `).all(JSON.stringify(recent.map((rank) => rank.threadId))) as Array<ThreadOrderMessage & {
      tags: string; snooze_until: number | null; snooze_original_tags: string | null;
    }>;
    const folders = conversationFoldersIn(this.db);
    const threads = new Map<string, ThreadOrderMessage[]>();
    for (const row of rows) {
      // The rows the list loads for it, as in hydrateThreads.
      if (isDeletedOrJunkCopy(row.tags, folders)) continue;
      row.returnedAt = returnedAtOf(row);
      const members = threads.get(row.threadId!);
      if (members) members.push(row);
      else threads.set(row.threadId!, [row]);
    }
    return [...threads.values()]
      .map((members) => threadRankOf(members, since))
      .filter((rank) => rank.awaiting)
      .sort((a, b) => compareThreadRank(a, b, true));
  }

  private threadCount(source: ThreadSource): number {
    return (this.db.prepare(`SELECT COUNT(*) as count FROM ${source.sql}`).get(...source.params) as { count: number }).count;
  }

  /**
   * Thread-level HAVING conditions for a quick-filter, ANDed into a section's
   * own HAVING. Every condition is asked as the sections ask it (`SECTION_FLAG_HAVING`)
   * so a filtered section shows the same threads the sections themselves would.
   * Returns '' + [] when no filter is active.
   * - isUnread true/false  -> thread has unread mail in this list / has none
   * - isFlagged            -> thread has a starred mail
   * - hasAttachments       -> thread has a mail with an attachment
   * - noCategory           -> thread has NO categorized mail (true "unlabelled")
   */
  private viewFilterThreadHaving(filter: ViewFilter | undefined, folders: ConversationFolders): { sql: string; params: any[] } {
    if (!filter) return { sql: '', params: [] };
    const parts: string[] = [];
    const params: any[] = [];
    if (filter.isUnread === true) parts.push(`${LISTED_UNREAD} > 0`);
    else if (filter.isUnread === false) parts.push(`${LISTED_UNREAD} = 0`);
    if (filter.isFlagged) parts.push(threadHasStarred(folders));
    if (filter.hasAttachments) parts.push(threadTagExists('vha', 'vha.has_attachments = 1', folders));
    if (filter.noCategory) {
      // A thread is "unlabelled" only if NONE of its mail carries ANY defined AI
      // category slug (disabled-but-tagged categories still render a badge, so
      // they count as labelled — same rule as search()/viewFilterSql).
      const slugs = (this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[]).map((r) => r.slug);
      if (slugs.length > 0) {
        const cond = slugs.map(() => "instr(vcat.tags, '|' || ? || '|') > 0").join(' OR ');
        parts.push(`NOT ${threadTagExists('vcat', `(${cond})`, folders)}`);
        params.push(...slugs);
      }
    }
    if (parts.length === 0) return { sql: '', params: [] };
    return { sql: 'AND ' + parts.join(' AND '), params };
  }

  /** Where a section's conversations are read from: the read model once it is
   *  complete, the grouped `emails` until then. `null`: `filter` is no section. */
  private sectionThreads(filter: string, folderPath?: string, viewFilter?: ViewFilter): ThreadSource | null {
    const membership = sectionMembership(filter, viewFilter?.sections);
    if (!membership) return null;
    const folderId = this.readModelReadsEnabled() ? this.folderIdForPath(folderPath) : null;
    return folderId
      ? this.sectionSource(membership, folderId, viewFilter)
      : this.legacySectionSource(membership, folderPath, viewFilter);
  }

  /**
   * One page of an inbox section, as the conversations' places in the list,
   * without their messages: what merging the sections of several accounts needs
   * ({@link getConversationRows} then loads only the rows of the merged page).
   * `filter` is a section name (core `sectionMembership`); any other name lists
   * nothing.
   */
  sectionRanks(filter: string, options: SectionPageOptions): ThreadRank[] {
    this.logQuery('sectionRanks', { filter, limit: options.limit, offset: options.offset, folderPath: options.folderPath });
    const source = this.sectionThreads(filter, options.folderPath, options.viewFilter);
    if (!source) return [];
    return this.timed('sectionRanks', () => this.threadPage(source, {
      limit: options.limit, offset: options.offset, priorityFirst: options.viewFilter?.priorityFirst,
    }), { filter, folder: options.folderPath });
  }

  /**
   * The list rows of these conversations, newest first: every message of each
   * that the list of `folderPath` shows ({@link hydrateThreads}).
   */
  getConversationRows(threadIds: string[], folderPath?: string): EmailRecord[] {
    return this.hydrateThreads(threadIds, { folderPath });
  }

  // ========== Read-model cutover (docs/READ_MODEL_PLAN.md) ==========
  // When the backfill is complete, section reads are served from thread_folders
  // (a flat indexed scan) instead of the legacy GROUP BY + correlated EXISTS.
  // ON by default once status='complete'. KILL-SWITCH: SARVINBOX_READMODEL_READS=0
  // forces the legacy path (instant rollback, no redeploy) — any other value /
  // unset means default-on-when-ready. Gated on 'complete' so it never serves a
  // half-built model.

  /** True when reads should use the materialized read-model. Default ON once the
   *  backfill is complete; SARVINBOX_READMODEL_READS=0 is the kill-switch. */
  readModelReadsEnabled(): boolean {
    return readModelComplete(this.db);
  }

  /** Resolve a folder path to its id (the read-model is folder-id keyed). */
  folderIdForPath(folderPath?: string): string | null {
    if (!folderPath) return null;
    const row = this.db.prepare('SELECT id FROM folders WHERE path = ?').get(folderPath) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** A quick-filter -> boolean predicate over thread_folders (tf.) columns. */
  private viewFilterFlagSql(filter?: ViewFilter): string {
    if (!filter) return '';
    const parts: string[] = [];
    if (filter.isUnread === true) parts.push('AND tf.has_unread = 1');
    else if (filter.isUnread === false) parts.push('AND tf.has_unread = 0');
    if (filter.isFlagged) parts.push('AND tf.has_flagged = 1');
    if (filter.hasAttachments) parts.push('AND tf.has_attachment = 1');
    if (filter.noCategory) parts.push('AND tf.has_category = 0');
    return parts.join(' ');
  }

  /**
   * Hydrate a page of thread ids into list rows: the emails of those threads,
   * newest-first (or in the page's thread order), with THREAD_META.
   *
   * Without the copies in Trash and Spam, as {@link getByThread} opens the
   * conversation. The window builds the row from what it is given, so a reply
   * the user had deleted gave its conversation its text, its time and its place
   * in the list; and the window cannot know every account's own Trash. They
   * come along only in the lists of those folders, and for a conversation that
   * has nothing else.
   */
  private hydrateThreads(
    threadIds: string[],
    { inThreadOrder = false, folderPath }: { inThreadOrder?: boolean; folderPath?: string } = {},
  ): EmailRecord[] {
    if (threadIds.length === 0) return [];
    const folders = conversationFoldersIn(this.db);
    const all = this.db.prepare(`
      SELECT ${this.listSelect()}, ${this.threadMeta(folders)} FROM emails
      WHERE ${threadsIn(threadIds.length)}
      ORDER BY date DESC
    `).all(...threadIds) as any[];
    let rows = all;
    if (!folderPath || !deletedOrJunkPaths(folders).includes(folderPath)) {
      const live = all.filter((row) => !isDeletedOrJunkCopy(row.tags, folders));
      const withLive = new Set(live.map((row) => row.thread_id));
      rows = live.length === all.length ? all : all.filter((row) => !withLive.has(row.thread_id) || !isDeletedOrJunkCopy(row.tags, folders));
    }
    const records = rows.map((row) => this.rowToRecord(row));
    return inThreadOrder ? orderByThreadRank(records, threadIds) : records;
  }

  /** Read-model folder listing: every thread in a folder, newest-first, via the
   *  indexed thread_folders projection (the plain-folder analogue of
   *  sectionRanks — no section flag predicate). Replaces getByFolder's
   *  unindexed instr(tags) full-table scan. Caller guarantees
   *  readModelReadsEnabled() + a date-descending sort (the covering index's
   *  order). Thread-grained pagination — LIMIT/OFFSET count threads, then
   *  hydrateThreads expands each to its messages (same shape as the section
   *  path, so a thread never splits across a page boundary). */
  async listFolderFast(folderId: string, options: { limit: number; offset: number; viewFilter?: ViewFilter }): Promise<EmailRecord[]> {
    const vfSql = this.viewFilterFlagSql(options.viewFilter);
    const tids = this.timed('listFolderFast', () => this.db.prepare(`
      SELECT tf.thread_id FROM thread_folders tf
      WHERE tf.folder_id = ? ${vfSql}
      ORDER BY tf.last_message_date DESC, tf.thread_id DESC
      LIMIT ? OFFSET ?
    `).all(folderId, options.limit, options.offset) as { thread_id: string }[],
      { folderId });
    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as { path: string } | undefined;
    return this.hydrateThreads(tids.map((t) => t.thread_id), { folderPath: folder?.path });
  }

  /** Read-model folder count: a flat COUNT over thread_folders for the folder
   *  (thread-grained — the pagination unit listFolderFast uses, so it's the
   *  correct "of N" denominator for a folder view). */
  countFolderFast(folderId: string, viewFilter?: ViewFilter): number {
    const vfSql = this.viewFilterFlagSql(viewFilter);
    const row = this.timed('countFolderFast', () => this.db.prepare(`
      SELECT COUNT(*) as count FROM thread_folders tf
      WHERE tf.folder_id = ? ${vfSql}
    `).get(folderId) as { count: number },
      { folderId });
    return row.count;
  }

  /**
   * One page of a folder as the window lists it: a page of CONVERSATIONS, each
   * with its messages in this folder and no others. The window makes one row of
   * a conversation, so a page of messages showed fewer rows than its numbers
   * said and one conversation on two pages. Not every message of it, as the
   * inbox gets: an action on a row of Trash or Spam must never reach a copy that
   * is somewhere else.
   *
   * Ordered by the newest message in the folder, which is the date the row shows.
   */
  getFolderConversations(folderPath: string, { limit, offset }: { limit: number; offset: number }): EmailRecord[] {
    this.logQuery('getFolderConversations', { limit, offset });
    const threadIds = this.timed('getFolderConversations', () => this.folderConversationPage(folderPath, limit, offset), { folder: folderLogLabel(folderPath) });
    if (threadIds.length === 0) return [];
    const folders = conversationFoldersIn(this.db);
    const rows = this.db.prepare(`
      SELECT ${this.listSelect()}, ${this.threadMeta(folders, folderPath)} FROM emails
      WHERE ${threadsIn(threadIds.length)} AND instr(tags, ?) > 0 ${listingExclusion(folderPath, 'tags', folders)}
      ORDER BY date DESC
    `).all(...threadIds, `|${folderPath}|`) as any[];
    return orderByThreadRank(rows.map((row) => this.rowToRecord(row)), threadIds);
  }

  private folderConversationPage(folderPath: string, limit: number, offset: number): string[] {
    const folders = conversationFoldersIn(this.db);
    const folderId = this.readModelReadsEnabled() ? this.folderIdForPath(folderPath) : null;
    if (folderId) {
      const rows = this.db.prepare(folderConversationsSql(folderPath, folders)).iterate(`|${folderPath}|`, folderId);
      return newestInFolder(rows as Iterable<FolderConversationRow>, offset + limit).slice(offset);
    }
    const page = this.db.prepare(folderConversationsLegacySql(folderPath, folders, `m.thread_id AS thread_id, MAX(${listDateSql('m')}) AS own_date`,
      'GROUP BY m.thread_id ORDER BY own_date DESC, thread_id DESC LIMIT ? OFFSET ?')).all(folderPath, limit, offset);
    return (page as Array<{ thread_id: string }>).map((row) => row.thread_id);
  }

  /** How many conversations {@link getFolderConversations} pages through. */
  countFolderConversations(folderPath: string): number {
    const folderId = this.readModelReadsEnabled() ? this.folderIdForPath(folderPath) : null;
    if (folderId) return this.countFolderFast(folderId);
    const row = this.timed('countFolderConversations', () => this.db
      .prepare(folderConversationsLegacySql(folderPath, conversationFoldersIn(this.db), 'COUNT(DISTINCT m.thread_id) AS count'))
      .get(folderPath) as { count: number }, { folder: folderLogLabel(folderPath) });
    return row.count;
  }

  /**
   * The folder-LESS flag views (Starred, Important). Unlike a folder or section
   * listing there is no `folderPath` to key `thread_folders` by, so these read
   * the conversation-wide LIVE flags straight off `threads` — which is exactly
   * the semantics the old per-message query was reaching for (a starred message
   * in Trash doesn't make the thread starred).
   *
   * `tag` drives the legacy fallback's HAVING; `column` the read-model scan.
   */
  /** One page of a flag view, THREAD-grained: pick the page's conversations,
   *  then hydrate each to all of its messages (the same shape the section and
   *  folder fast paths return, so a thread never straddles a page boundary). */
  private listFlagViewThreads(view: FlagView, limit: number, offset: number, order: FlagViewOrder = 'newest'): EmailRecord[] {
    if (this.readModelReadsEnabled()) {
      const tids = this.timed(`listFlagView:${view}`, () => this.db
        .prepare(flagViewPageSql(view, order))
        .all(limit, offset) as { id: string }[], { view });
      return this.hydrateThreads(tids.map((t) => t.id), { inThreadOrder: true });
    }

    const rows = this.timed(`listFlagViewLegacy:${view}`, () => this.db
      .prepare(flagViewLegacySql(view, `ORDER BY ${FLAG_VIEW_ORDER[order].legacy} LIMIT ? OFFSET ?`, conversationFoldersIn(this.db)))
      .all(limit, offset) as { tid: string }[], { view });
    return this.hydrateThreads(rows.map((r) => r.tid), { inThreadOrder: true });
  }

  /** How many CONVERSATIONS a flag view holds — the pagination unit
   *  {@link listFlagViewThreads} uses, so list and "of N" agree. */
  private countFlagViewThreads(view: FlagView): number {
    if (this.readModelReadsEnabled()) {
      const row = this.timed(`countFlagView:${view}`, () => this.db
        .prepare(`SELECT COUNT(*) as count FROM threads t WHERE t.${FLAG_VIEWS[view].column} = 1`)
        .get() as { count: number }, { view });
      return row.count;
    }

    const row = this.timed(`countFlagViewLegacy:${view}`, () => this.db
      .prepare(`SELECT COUNT(*) as count FROM (${flagViewLegacySql(view, '', conversationFoldersIn(this.db))})`)
      .get() as { count: number }, { view });
    return row.count;
  }

  /** Ids of the folders "All Email" hides (Trash/Spam/Drafts/Sent, under every
   *  name the servers publish them as and this account's own) — resolved in ONE
   *  indexed lookup, and only for the folders this mailbox actually has. */
  private nonMailFolderIds(): string[] {
    const folders = conversationFoldersIn(this.db);
    const paths = [...new Set([
      ...LISTING_EXCLUDED_FOLDERS, ...deletedOrJunkPaths(folders), ...folders.draftPaths, ...folders.sentPaths,
    ])];
    const rows = this.db
      .prepare(`SELECT id FROM folders WHERE path IN (${paths.map(() => '?').join(', ')})`)
      .all(...paths) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** One page of "All Email", THREAD-grained: pick the page's conversations,
   *  then hydrate each to all of its messages — the same shape the folder,
   *  section and flag-view fast paths return, so a thread never straddles a
   *  page boundary. */
  private listAllMailThreads(limit: number, offset: number): EmailRecord[] {
    if (this.readModelReadsEnabled()) {
      const excluded = this.nonMailFolderIds();
      const tids = this.timed('listAllMail', () => this.db
        .prepare(allMailPageSql(excluded.length))
        .all(...excluded, limit, offset) as { id: string }[], { excluded: excluded.length });
      return this.hydrateThreads(tids.map((t) => t.id), { inThreadOrder: true });
    }

    const rows = this.timed('listAllMailLegacy', () => this.db
      .prepare(allMailLegacySql('ORDER BY last_date DESC, tid DESC LIMIT ? OFFSET ?', conversationFoldersIn(this.db)))
      .all(limit, offset) as { tid: string }[]);
    return this.hydrateThreads(rows.map((r) => r.tid), { inThreadOrder: true });
  }

  /** How many CONVERSATIONS "All Email" holds — the pagination unit
   *  {@link listAllMailThreads} uses, so list and "of N" agree. */
  private countAllMailThreads(): number {
    if (this.readModelReadsEnabled()) {
      const excluded = this.nonMailFolderIds();
      const row = this.timed('countAllMail', () => this.db
        .prepare(allMailCountSql(excluded.length))
        .get(...excluded) as { count: number }, { excluded: excluded.length });
      return row.count;
    }

    const row = this.timed('countAllMailLegacy', () => this.db
      .prepare(`SELECT COUNT(*) as count FROM (${allMailLegacySql('', conversationFoldersIn(this.db))})`)
      .get() as { count: number });
    return row.count;
  }

  /**
   * How many conversations a section holds: the unit its pages are cut in.
   */
  async getSectionCount(filter: string, folderPath?: string, viewFilter?: ViewFilter): Promise<number> {
    this.logQuery('getSectionCount', { filter, folderPath });
    const source = this.sectionThreads(filter, folderPath, viewFilter);
    return source ? this.timed('getSectionCount', () => this.threadCount(source), { filter, folder: folderPath }) : 0;
  }

  // ========== Tag Manipulation ==========

  /**
   * Add a tag to an email
   */
  async addTag(emailId: string, tag: string): Promise<void> {
    const email = this.db.prepare('SELECT tags FROM emails WHERE id = ?').get(emailId) as any;
    if (!email) return;
    const newTags = addTag(email.tags, tag);
    if (newTags !== email.tags) {
      this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run(newTags, emailId);
    }
  }

  /**
   * Remove a tag from an email
   */
  async removeTag(emailId: string, tag: string): Promise<void> {
    const email = this.db.prepare('SELECT tags FROM emails WHERE id = ?').get(emailId) as any;
    if (!email) return;
    const newTags = removeTag(email.tags, tag);
    if (newTags !== email.tags) {
      this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run(newTags, emailId);
    }
  }

  /**
   * Replace all tags on an email
   */
  async setTags(emailId: string, tags: string): Promise<void> {
    this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run(tags, emailId);
  }

  /**
   * Convert database row to EmailRecord
   */
  rowToRecord(row: any): EmailRecord {
    const tags = row.tags || '||';
    const tagList = parseTags(tags);
    const returnedAt = returnedAtOf(row);

    const record: EmailRecord = {
      id: row.id,
      messageId: row.message_id,
      threadId: row.thread_id,
      folderId: row.folder_id,
      uid: row.uid,
      tags: tags,
      subject: row.subject,
      fromAddress: row.from_address,
      fromName: row.from_name,
      toAddress: row.to_address,
      toNames: row.to_names,
      ccAddress: row.cc_address,
      ccNames: row.cc_names,
      bccAddress: row.bcc_address,
      bccNames: row.bcc_names,
      replyTo: row.reply_to,
      date: row.date,
      receivedDate: row.received_date,
      cleanBody: row.clean_body,
      // Images come back here, at the single choke point every read passes
      // through, so no consumer can be given a body full of `sarv-inline:` refs
      // it does not understand. Guarded by an `indexOf` (see
      // `hasInlineImageRefs`), so a plain-text body, a list row with no
      // `raw_body` at all, and every mail written before this change cost one
      // substring search and nothing more.
      //
      // Inflating universally rather than only on the render path is the
      // deliberate first cut: over-inflating costs memory and a base64 encode,
      // which is exactly what the pre-change code already paid on every read, so
      // this is never worse than today; under-inflating would put a broken image
      // in front of the user. Giving the ref form to the readers that cannot use
      // image bytes anyway (the AI pipeline, the reheal scanner, the phishing
      // check, contact mining) is a follow-up optimization, listed in
      // `inline-image-store.ts`, and it can be made per-caller safely once the
      // storage side is proven.
      rawBody: typeof row.raw_body === 'string' && hasInlineImageRefs(row.raw_body)
        ? inflateInlineImages(this.db, row.raw_body)
        : row.raw_body,
      // LIST queries return a `has_body` flag (raw_body is excluded for weight, so
      // `rawBody` is undefined on a list row). Full queries (SELECT *) have no
      // has_body column → derive presence from raw_body. Lets the renderer tell
      // "body is in the DB, open will load it" from "body genuinely missing".
      hasBody: row.has_body != null
        ? row.has_body === 1
        : (row.raw_body != null && row.raw_body !== ''),
      contentType: row.content_type,
      contentHash: row.content_hash,
      inReplyTo: row.in_reply_to,
      references: row.references,
      priority: row.priority,
      hasAttachments: row.has_attachments === 1,
      attachmentCount: row.attachment_count,
      attachmentNames: row.attachment_names,
      attachmentSizes: row.attachment_sizes ?? null,
      calendarIcs: row.calendar_ics ?? null,
      calendarAdded: row.calendar_added === 1,
      hasEmbedding: row.has_embedding === 1,
      embeddingLastGenerated: row.embedding_last_generated,
      createdAt: row.created_at,
      updatedAt: row.updated_at,

      // Importance
      importanceScore: row.importance_score,
      importanceSource: row.importance_source,
      serverCategories: parseCategorySelection(row.server_categories),
      manualCategories: parseCategorySelection(row.manual_categories),
      gmailCategoriesPending: row.gmail_categories_pending === 1,
      gmailImportant: row.gmail_important == null ? null : row.gmail_important === 1,
      manualImportant: row.manual_important == null ? null : row.manual_important === 1,
      authStatus: row.auth_status,

      // Spam filter (header stage) + origin IP for the reputation stage
      spamScore: row.spam_score ?? null,
      spamReasons: row.spam_reasons ?? null,
      originIp: row.origin_ip ?? null,
      spamUserVerdict: row.spam_user_verdict ?? null,

      // Unsubscribe headers, verbatim; parsed at display time.
      listUnsubscribe: row.list_unsubscribe ?? null,
      listUnsubscribePost: row.list_unsubscribe_post ?? null,
      pgpStatus: row.pgp_status ?? null,
      bodyEmpty: row.body_empty === 1,
      autoReply: row.auto_reply == null ? null : row.auto_reply === 1,

      // AI metadata
      aiProcessedAt: row.ai_processed_at,
      aiConfidence: row.ai_confidence,
      aiReasoning: row.ai_reasoning,
      // Only rows the AI changed carry it; a list of thousands parses nothing else.
      ...(row.ai_actions ? { aiActions: parseAiActions(row.ai_actions) } : {}),

      // Agent priority score. 0 is a score (the least important mail), not "none".
      priorityScore: row.priority_score ?? undefined,

      // Snooze
      snoozeUntil: returnedAt == null ? row.snooze_until : null,
      snoozeOriginalTags: row.snooze_original_tags,
      ...(returnedAt == null ? {} : { returnedAt }),

      // Computed from tags for backward compatibility
      flags: tagsToImapFlags(tagList),
      labels: tagList.filter(t => !['read', 'starred', 'answered', 'draft', 'deleted'].includes(t)),
      isImportant: hasTag(tags, 'important'),
      isStarred: hasTag(tags, 'starred'),
    };

    // Include thread metadata if available (from subqueries)
    if (row.thread_message_count !== undefined && row.thread_message_count !== null) {
      record.threadMessageCount = row.thread_message_count;
    }
    if (row.thread_first_sender) {
      record.threadFirstSender = row.thread_first_sender;
    }
    if (row.thread_last_sender) {
      record.threadLastSender = row.thread_last_sender;
    }
    // Thread-wide starred / important flags. SQLite returns 0/1 for
    // EXISTS — coerce to boolean. We use these in buildThreads to
    // override the loaded-subset computation when the thread has
    // starred/important emails in folders not in the current view.
    if (row.thread_is_starred !== undefined && row.thread_is_starred !== null) {
      (record as any).threadIsStarred = !!row.thread_is_starred;
    }
    if (row.thread_is_important !== undefined && row.thread_is_important !== null) {
      (record as any).threadIsImportant = !!row.thread_is_important;
    }
    if (row.thread_has_draft !== undefined && row.thread_has_draft !== null) {
      (record as any).threadHasDraft = !!row.thread_has_draft;
    }

    return record;
  }
}
