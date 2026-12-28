import {
  conversationFoldersOf, filtersActOn, readsBody, storedEmailMatches,
  type EmailRecord, type FilterCondition, type FilterRule, type FolderRecord,
} from '@sarvinbox/core';
import { cleanBodyExpression } from '@sarvinbox/storage-node';

/**
 * Which stored emails a filter rule matches: the "N matching emails" preview,
 * "apply to existing", and the Inbox Agent's own filters and sender blocks all
 * read the same scan, so they cannot disagree about what a rule covers.
 *
 * The scan reads received mail only (filtersActOn), all of it, newest first. It
 * goes page by page and lets the app breathe in between: a mailbox can hold
 * hundreds of thousands of messages, and this is the main thread.
 */

/** Rows read at once. Fewer when their text is read too: that is unpacked row by row. */
const PAGE_SIZE = 1000;
const PAGE_SIZE_WITH_TEXT = 200;
/** Fewer still for a mere list or count, which runs while the user types. (A page that is acted on is one server command per folder.) */
const LIST_PAGE_SIZE_WITH_TEXT = 50;

/** How a scan reads: stop between two pages when `signal` says so, and how many rows at once. */
interface ScanOptions { signal?: AbortSignal; pageSize?: number }

/** The fields filter conditions read, for one stored email, and what names it on the server. */
export type FilterScanRow = Pick<EmailRecord, 'id' | 'folderId' | 'uid' | 'messageId' | 'tags' | 'subject' | 'fromAddress' | 'fromName' | 'toAddress' | 'ccAddress' | 'cleanBody' | 'bodyEmpty'>;

type Database = { prepare(sql: string): { all(...params: unknown[]): unknown[] } };
interface ScannedStorage { db?: Database; getFolders(): Promise<FolderRecord[]> }

/** Pages of the account's stored received mail, newest first. None when the store has no database. Throws the signal's reason when it is stopped. */
export async function* scanEmailsForFilter(
  storage: unknown, { withText, fromAddress, signal, pageSize }: { withText: boolean; fromAddress?: string } & ScanOptions,
): AsyncGenerator<FilterScanRow[]> {
  const { db } = storage as ScannedStorage;
  if (!db?.prepare) return;
  const folders = await (storage as ScannedStorage).getFolders();
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const members = conversationFoldersOf(folders);
  const limit = pageSize ?? (withText ? PAGE_SIZE_WITH_TEXT : PAGE_SIZE);
  const page = db.prepare(`
    SELECT id, folder_id AS folderId, uid, message_id AS messageId, tags, subject, date,
           from_address AS fromAddress, from_name AS fromName,
           to_address AS toAddress, cc_address AS ccAddress, body_empty AS bodyEmpty,
           -- Through email_bodies, never the inline column: migration 73 empties
           -- it, and a filter rule matching on body text would silently stop
           -- matching anything.
           ${withText ? cleanBodyExpression() : 'NULL'} AS cleanBody
    FROM emails
    WHERE (date, id) < (@date, @id)
      ${fromAddress === undefined ? '' : 'AND LOWER(from_address) = @from'}
    ORDER BY date DESC, id DESC
    LIMIT ${limit}
  `);
  // The page after a row starts below that row, so a message the caller moves
  // meanwhile is neither skipped nor read twice. No id sorts above '\uffff'.
  let last: { date: number; id: string } | null = { date: Number.MAX_SAFE_INTEGER, id: '\uffff' };
  while (last) {
    signal?.throwIfAborted();
    const rows = page.all({ date: last.date, id: last.id, ...(fromAddress === undefined ? {} : { from: fromAddress.trim().toLowerCase() }) }) as Array<Omit<FilterScanRow, 'bodyEmpty'> & { bodyEmpty: number; date: number }>;
    const received = rows.filter((row) => filtersActOn(row, folderById.get(row.folderId), members))
      .map((row) => ({ ...row, bodyEmpty: row.bodyEmpty === 1 }));
    if (received.length > 0) yield received;
    last = rows.length === limit ? rows[rows.length - 1] : null;
    if (last) await new Promise((resolve) => setImmediate(resolve));
  }
}

/** An unsaved rule's conditions as a rule the matcher accepts. */
export function previewRule(input: { matchType: 'all' | 'any'; conditions: FilterCondition[] }): FilterRule {
  return {
    id: '', name: '', enabled: true, priority: 0,
    matchType: input.matchType, conditions: input.conditions, actions: [],
    stopProcessing: false, createdAt: 0, updatedAt: 0,
  };
}

/** Pages of the stored emails a rule's conditions match. */
export async function* pagesMatchingRule(storage: unknown, input: { matchType: 'all' | 'any'; conditions: FilterCondition[] }, options: ScanOptions = {}): AsyncGenerator<FilterScanRow[]> {
  const rule = previewRule(input);
  for await (const rows of scanEmailsForFilter(storage, { withText: readsBody(rule), ...options })) {
    const matching = rows.filter((row) => storedEmailMatches(row as EmailRecord, rule));
    if (matching.length > 0) yield matching;
  }
}

/** The ids of the stored emails a rule's conditions match, newest first. */
export async function emailsMatchingRule(
  storage: unknown, input: { matchType: 'all' | 'any'; conditions: FilterCondition[] }, { signal }: { signal?: AbortSignal } = {},
): Promise<string[]> {
  const ids: string[] = [];
  const pageSize = readsBody(previewRule(input)) ? LIST_PAGE_SIZE_WITH_TEXT : PAGE_SIZE;
  for await (const rows of pagesMatchingRule(storage, input, { signal, pageSize })) ids.push(...rows.map((row) => row.id));
  return ids;
}

/** The ids of the stored emails from exactly this sender address (a filter's "from" also matches the display name), newest first. */
export async function emailsFromSender(storage: unknown, address: string): Promise<string[]> {
  const ids: string[] = [];
  for await (const rows of scanEmailsForFilter(storage, { withText: false, fromAddress: address })) ids.push(...rows.map((row) => row.id));
  return ids;
}
