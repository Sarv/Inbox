/**
 * Draft IPC Handlers
 *
 * Handles saving, deleting, and managing drafts on the IMAP server.
 */

import { basename } from 'path';

import { folderLogLabel, emailContentHash, errorDiagnostic, resolveStandardFolder, createLogger, messageIdForLog, messageIdKey, withFolderSelected, expungeExactly, composeMime, outgoingPartProblem, replyHeaders, usableUidValidity, UNSAVABLE_DRAFT_PART_MESSAGE, UserFacingError } from '@sarvinbox/core';
import { PGP_ENCRYPTED_PLACEHOLDER, PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp';
import { UPSERT_BODY_SQL, accountDraftRowSql, bodyLengthFromParam, cleanBodyExpression, inflateInlineImages, rawBodyExpression, rawBodyForStorage, relocateBodyForInsert, writeImageLinks, writeThreadKey } from '@sarvinbox/storage-node';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import pLimit from 'p-limit';

import type { LocalCalendarAvailability } from '../../src/types/local-calendar';
import type { OpenedUnsentMessage, UnsentMessage } from '../../src/types/unsent-message';
import { requireAccountStorage, requireNamedOrActiveStorage, requireTargetAccountId, resolveNamedOrActiveAccountTarget } from '../services/account-target';
import { readAccountAliases, registryAccountEmail, resolveAccountEmail, resolveAccountIdentity } from '../services/accounts-registry';
import { seedAttachmentCache } from '../services/attachment-cache';
import { forgetUnsentMessage, keepUnsentMessage, listUnsentMessages, openUnsentMessage } from '../services/compose-journal';
import { deleteDraftCalendarAvailability, readDraftCalendarAvailability, saveDraftCalendarAvailability, validateDraftCalendarAvailability } from '../services/draft-calendar-metadata';
import { logPgpFailure } from '../services/pgp-failure';
import { encryptDraftMime } from '../services/pgp-outgoing';
import { getPgpKeyring } from '../services/pgp-service';
import { pokeReadModel } from '../services/read-model-poke';
import { draftsReplacedBy, forgetReplacedBy, rememberReplacedDraft } from '../services/replaced-drafts';
import { requireStorage, getCurrentAccountId, getMainWindow, sendToWindow } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

import { decodeDraftAttachments, draftAttachmentColumns, draftMimeAttachments, type DecodedDraftAttachment, type DraftAttachment } from './draft-attachments';
const logger = createLogger('draft-handlers');

/** What a draft save / meeting-data read from anything but the main window's own frame is told. */
export const CALENDAR_METADATA_WINDOW_ONLY_MESSAGE = 'Meeting draft data is available only to the main Sarv Inbox window.';

function authorizeCalendarMetadata(event: IpcMainInvokeEvent): void {
  const window = getMainWindow();
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new UserFacingError(CALENDAR_METADATA_WINDOW_ONLY_MESSAGE);
}

function removeCalendarMetadata(db: any, owner: string | null, messageIds: string[]): void {
  try { deleteDraftCalendarAvailability(db, owner, messageIds); }
  catch (error) { logger.warn('[Drafts] Could not remove local meeting draft metadata:', errorDiagnostic(error)); }
}

/**
 * What a draft save answers (still `success: true`: the local copy is kept)
 * when the server refused the APPEND. Fixed words, never the error's text: an
 * ImapFlow command error carries the command it ran and the server's reply.
 */
export const DRAFT_SERVER_SAVE_FAILED_MESSAGE = 'The draft was saved on this computer, but not on the server yet.';

/**
 * What a draft save answers when nothing was stored anywhere. The composer then
 * still counts the text as unsaved, and says so before it is closed.
 */
export const DRAFT_NOT_SAVED_MESSAGE = 'The draft could not be saved.';

/**
 * What a draft discard answers (still `success: true`: the local rows are
 * gone) when the server copy could not be deleted now; it is queued for retry
 * when it can be.
 */
export const DRAFT_SERVER_DELETE_FAILED_MESSAGE = 'The draft was deleted on this computer, but its server copy could not be deleted yet.';

/** A value a draft diagnostic line may carry: never text the user typed or mail held. */
type DraftLogValue = string | number | boolean | null | undefined;

// Draft diagnostic log (from the "immortal draft" investigation). DEBUG, which
// the release log level drops: it is for a developer chasing a draft that
// would not go away, not for every user's app.log. Callers pass explicit
// scalars (ids' presence, counts, booleans, error class) — never an options
// object, whose subject and recipients the user typed.
function draftLog(event: string, data: Record<string, DraftLogValue | ReturnType<typeof errorDiagnostic>>): void {
  logger.debug('[DraftDebug]', event, data);
}
/** The account database's file name, never its path (which names the OS user's home folder). */
function dbFileOf(storage: unknown): string {
  try {
    const name = (storage as any)?.db?.name;
    return typeof name === 'string' && name ? basename(name) : 'unknown';
  } catch { return 'error'; }
}

/**
 * What the renderer's `drafts:debug` events may put in the log, per event: the
 * booleans and counts named here as they are, and the ids named here only as
 * present or absent (and, for account ids, whether they name the same account).
 * Anything else the renderer sends is dropped, and so is an event not listed.
 */
const RENDERER_DRAFT_DEBUG_FIELDS: Record<string, {
  flags: readonly string[];
  counts: readonly string[];
  present: readonly string[];
  sameAccount: ReadonlyArray<readonly [string, string]>;
}> = {
  'InlineReply.handleDismiss': {
    flags: ['isUnifiedView'],
    counts: [],
    present: ['messageId', 'draftMessageId', 'threadId', 'replyAccountId', 'viewAccountId', 'activeAccountId'],
    sameAccount: [['replyAccountId', 'activeAccountId'], ['viewAccountId', 'activeAccountId']],
  },
  'store.discardDraft': {
    flags: ['snapshotFound'],
    counts: ['removedCount'],
    present: ['messageId', 'threadId', 'passedAccountId', 'resolvedAcct'],
    sameAccount: [['passedAccountId', 'resolvedAcct']],
  },
};

/** The renderer's debug payload reduced to the allowlisted scalars of its event. Exported for tests. */
export function rendererDraftDebugFields(event: unknown, data: unknown): { event: string; fields: Record<string, DraftLogValue> } {
  const spec = typeof event === 'string' && Object.prototype.hasOwnProperty.call(RENDERER_DRAFT_DEBUG_FIELDS, event) ? RENDERER_DRAFT_DEBUG_FIELDS[event] : undefined;
  if (!spec) return { event: 'unlisted', fields: {} };
  const source: Record<string, unknown> = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  const fields: Record<string, DraftLogValue> = {};
  for (const key of spec.flags) if (typeof source[key] === 'boolean') fields[key] = source[key] as boolean;
  for (const key of spec.counts) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) fields[key] = value;
  }
  for (const key of spec.present) fields[`has_${key}`] = typeof source[key] === 'string' && source[key] !== '';
  for (const [a, b] of spec.sameAccount) {
    if (typeof source[a] === 'string' && typeof source[b] === 'string') fields[`${a}_is_${b}`] = source[a] === source[b];
  }
  return { event: event as string, fields };
}

/**
 * The server UIDs a set of draft rows can be deleted by.
 *
 * Only a row with a real UID is known to have a copy on the server — the UID is
 * written when the draft is APPENDed, and synced drafts always carry one. A row
 * with uid 0 is never queued BY UID: it may have no server copy at all (offline
 * save, failed append), or one this row holds no Drafts number for (a Gmail
 * draft filed under All Mail). Those go to the queue by Message-ID instead
 * (`messageIdOnlyRows`), which finds the Drafts copy when there is one and
 * drops the delete when there is none — one SEARCH, never a dead-letter.
 *
 * Exported for tests: this is the gate between "the local row is gone" and "the
 * server copy is gone too", and getting it wrong in either direction is a bug
 * users see — too strict leaves drafts to re-sync, too loose queues junk
 * operations that dead-letter.
 */
export function serverDeletableUids(rows: ReadonlyArray<{ uid?: number | null }>): number[] {
  const uids = new Set<number>();
  for (const row of rows ?? []) {
    const uid = Number(row?.uid ?? 0);
    if (Number.isInteger(uid) && uid > 0) uids.add(uid);
  }
  return [...uids];
}

/**
 * The Message-IDs of the rows with no UID known in Drafts (a Gmail draft filed
 * under All Mail, a draft-tagged row filed elsewhere, a server-only draft's
 * stand-in). Queued for the server delete by Message-ID alone — the queue
 * finds each in Drafts when it runs — so an offline discard of one is not
 * forgotten while the server copy stays and re-syncs.
 */
export function messageIdOnlyRows(rows: ReadonlyArray<{ message_id?: string | null; uid?: number | null }>): string[] {
  const ids = new Set<string>();
  for (const row of rows ?? []) {
    const uid = Number(row?.uid ?? 0);
    if (!(Number.isInteger(uid) && uid > 0) && row?.message_id) ids.add(row.message_id);
  }
  return [...ids];
}

/**
 * The Drafts folder's stored UIDVALIDITY: the UID space the rows' stored
 * Drafts UIDs are numbered in. Read with the same synchronous handle, just
 * BEFORE the rows, so a re-key landing in between can only make the rows newer
 * than the value (which `draftRowsForLiveSpace` then refuses), never older.
 * Null when it is unknown or cannot be read.
 */
function storedDraftsUidValidity(db: any, draftsPath: string | null): number | null {
  if (!draftsPath || !db?.prepare) return null;
  try {
    const row = db.prepare('SELECT uid_validity FROM folders WHERE path = ?').get(draftsPath) as { uid_validity?: unknown } | undefined;
    return usableUidValidity(row?.uid_validity);
  } catch {
    return null;
  }
}

/**
 * The draft rows a delete on `conn` (Drafts selected) may address by their
 * stored Drafts UID.
 *
 * A stored UID names a message only inside the UIDVALIDITY it was stored
 * under. When the server has reset Drafts since (a rebuilt mailbox, a provider
 * migration) and the sync has not re-keyed it yet, the same number names
 * ANOTHER draft — expunging it deleted that one. So unless the live mailbox
 * reports the value the rows were stored under, every stored UID is cleared
 * and `resolveDraftServerUids` finds each draft by its Message-ID instead. A
 * stored value that is not known clears them too (nothing vouches for them);
 * a server that reports none leaves nothing to compare.
 *
 * Exported for tests.
 */
export function draftRowsForLiveSpace<T extends { uid?: number | null }>(
  conn: { getCurrentMailboxState?: () => { uidValidity?: number } | null },
  rows: T[],
  storedUidValidity: number | null,
): { rows: T[]; uidSpaceChanged: boolean } {
  const live = usableUidValidity(conn?.getCurrentMailboxState?.()?.uidValidity);
  if (live === null || live === storedUidValidity) return { rows, uidSpaceChanged: false };
  return { rows: rows.map((row) => ({ ...row, uid: 0 })), uidSpaceChanged: true };
}

/**
 * Permanently delete exactly these Drafts UIDs on `conn`, whose Drafts folder
 * the caller holds selected. The connection's own delete when it has one (the
 * real client's is exact), else the shared `expungeExactly`. Never a plain
 * STORE + mailbox-wide EXPUNGE: that also removed every message another email
 * app had marked deleted in Drafts and kept. Throws when the server refuses.
 */
export async function deleteDraftUids(conn: any, uids: number[], folderPath: string): Promise<void> {
  if (uids.length === 0) return;
  if (typeof conn.deleteAndExpunge === 'function') await conn.deleteAndExpunge(uids);
  else await expungeExactly(conn, uids, folderPath);
}

/**
 * How far back a Drafts Message-ID scan looks before it widens to the whole
 * mailbox, in messages.
 *
 * A full `1:*` envelope fetch costs one envelope per message in the folder, and
 * past roughly a thousand it runs out the IMAP client's 60s op timeout — which
 * recycles the connection as wedged and takes the EXPUNGE that was about to run
 * on it down with it, so the draft survives and re-syncs. Nearly every draft we
 * have to locate this way is one just appended, i.e. the newest message in the
 * mailbox, so the window answers the question in bounded time.
 *
 * Generous on purpose: cheap enough to always pay, wide enough that the widen
 * below stays the rare path.
 */
export const DRAFT_SCAN_WINDOW = 200;

/**
 * The server UIDs to delete for a set of local draft rows, in the mailbox the
 * connection already has selected.
 *
 * A row that carries a UID needs no lookup. A row without one (never synced, or
 * appended by a server that gave us no UIDPLUS answer) can only be found by its
 * Message-ID, and on servers whose HEADER MESSAGE-ID SEARCH returns nothing
 * (sarv.com) that means fetching envelopes.
 *
 * So: scan the newest `DRAFT_SCAN_WINDOW` first, and widen to the whole mailbox
 * ONLY if a row is still unaccounted for. Unlike the Sent dedupe — where a miss
 * costs a duplicate — a miss here costs a draft that comes back, so the scan
 * must not end up silently partial. The widen keeps the old behaviour available
 * for the genuinely old draft while the common case never pays for it; a folder
 * smaller than the window is one scan either way, because the client sends
 * `1:*` when the mailbox is smaller than the window it was asked for.
 *
 * Exported for tests: the returned set is what gets EXPUNGEd, and `unresolved`
 * is what tells the caller a removal did NOT complete.
 */
export async function resolveDraftServerUids(
  conn: { fetchMessageIdToUidMap?: (path?: string, options?: { recent?: number }) => Promise<Map<string, number>> },
  rows: ReadonlyArray<{ message_id?: string | null; uid?: number | null }>,
): Promise<{ uids: number[]; scanned: boolean; widened: boolean; unresolved: number }> {
  const uids = new Set<number>(serverDeletableUids(rows));
  const missing = (rows ?? []).filter((row) => !(Number(row?.uid ?? 0) > 0) && !!row?.message_id);
  if (missing.length === 0 || typeof conn.fetchMessageIdToUidMap !== 'function') {
    return { uids: [...uids], scanned: false, widened: false, unresolved: missing.length };
  }

  const take = (map: Map<string, number>): number => {
    let found = 0;
    for (const row of missing) {
      const uid = map.get(messageIdKey(row.message_id));
      if (uid) { uids.add(uid); found++; }
    }
    return found;
  };

  const windowed = await conn.fetchMessageIdToUidMap(undefined, { recent: DRAFT_SCAN_WINDOW });
  let found = take(windowed);
  let widened = false;
  if (found < missing.length) {
    widened = true;
    found = take(await conn.fetchMessageIdToUidMap());
  }
  return { uids: [...uids], scanned: true, widened, unresolved: missing.length - found };
}

/** A draft row a delete removes: its Message-ID, and its UID in the Drafts folder (0: none known there). */
type DraftDeleteRow = { message_id: string; uid: number };

/**
 * The columns every draft delete reads its rows with: the Message-ID, and the
 * stored UID only when the row is FILED in the Drafts folder, whose path is the
 * statement's first `?`.
 *
 * A row's `uid` numbers it in the folder it is filed in (`folder_id`), not in
 * every folder its tags name. A draft-tagged row filed elsewhere — a Trash copy
 * of a discarded draft, a Gmail label mirror, an Inbox message — carries that
 * folder's number, and the same number in Drafts names some other message:
 * expunging it there deleted an unrelated draft. Such a row reads uid 0, so the
 * delete finds its Drafts copy by Message-ID instead
 * ({@link resolveDraftServerUids}), or not at all. With no Drafts folder (a
 * null path) no row has a Drafts UID.
 */
const DRAFT_ROW_COLUMNS =
  'message_id, CASE WHEN folder_id IN (SELECT id FROM folders WHERE path = ?) THEN COALESCE(uid,0) ELSE 0 END as uid';

/**
 * The rows a draft delete by Message-ID removes, from the account's own
 * database `db`. `draftSql` is the ONE draft predicate (`accountDraftRowSql`),
 * read once by the caller so the select and the delete agree.
 *
 *   * that account's DRAFT row with this Message-ID, when there is one;
 *   * nothing, when the Message-ID names only rows that are not drafts — an
 *     Inbox message, a Sent copy: `drafts:delete` is not a way to delete mail,
 *     here or on the server;
 *   * when no row at all has it, a stand-in with no UID: a draft that reached
 *     the server but not this database, found in Drafts by its Message-ID.
 *
 * Exported for tests.
 */
export function draftRowsByMessageId(db: any, draftSql: string, draftsPath: string | null, messageId: string): DraftDeleteRow[] {
  const draft = db.prepare(`SELECT ${DRAFT_ROW_COLUMNS} FROM emails WHERE message_id = ? AND ${draftSql}`).get(draftsPath, messageId) as DraftDeleteRow | undefined;
  if (draft) return [draft];
  if (db.prepare('SELECT 1 AS found FROM emails WHERE message_id = ? LIMIT 1').get(messageId)) {
    draftLog('delete:notADraft', { hasMessageId: true });
    return [];
  }
  return [{ message_id: messageId, uid: 0 }];
}

/**
 * Delete the local rows of `messageIds` that are drafts (`draftSql`). The
 * predicate again, not just the ids: a Message-ID with no local row is kept
 * as a stand-in for its server copy, and a sync can file an ordinary message
 * under that id before this runs — a discard must not take it.
 */
function deleteLocalDraftRows(db: any, draftSql: string, messageIds: string[]): { changes: number } {
  const ph = messageIds.map(() => '?').join(',');
  return db.prepare(`DELETE FROM emails WHERE message_id IN (${ph}) AND ${draftSql}`).run(...messageIds);
}

// Serialize ALL draft IMAP work (append/select/search/delete/expunge) so it runs
// one-at-a-time. ImapFlow allows only ONE operation at a time per connection —
// firing draft deletes/saves concurrently (or overlapping the sync engine's
// folder use) yields "Connection not available" and the server copies survive to
// be re-synced. Backed by p-limit(1) (the standard concurrency limiter, matching
// write-queue/unified-pipeline) instead of a hand-rolled promise chain; a
// rejected op never wedges the queue.
const imapDraftLimit = pLimit(1);
function serializeDraftImap<T>(fn: () => Promise<T>): Promise<T> {
  return imapDraftLimit(fn);
}

/**
 * Find the Drafts folder path using the unified provider-agnostic resolver
 * (IMAP \Drafts special-use → known path → name heuristic). Takes the storage
 * for the TARGET account so multi-account drafts resolve their own Drafts
 * folder, not the active account's.
 */
export async function findDraftsFolderPath(storage = requireStorage()): Promise<string | null> {
  try {
    const drafts = await resolveStandardFolder(storage as any, 'drafts');
    return drafts?.path || null;
  } catch {
    return null;
  }
}

/**
 * A fresh Message-ID for a draft, on the account address's domain. Unique per
 * call; the IMAP copy (after sync) is deduped against the local mirror row by
 * it. Exported so a caller that must KNOW the id before the save (the
 * auto-drafter records it on its decision first) mints it the same way.
 */
export function newDraftMessageId(accountEmail?: string | null): string {
  const domain = (accountEmail || '').split('@')[1] || 'sarvinbox.local';
  return `<draft-${Date.now()}-${Math.random().toString(36).slice(2, 10)}@${domain}>`;
}

/** What a draft's message is built from: the fields of a save, or of the row an earlier save wrote. */
interface DraftContent {
  messageId: string;
  accountEmail?: string;
  accountName?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string;
  attachments: DecodedDraftAttachment[];
  date: Date;
}

/**
 * The message a draft is on the server. The save uses it, and so does the
 * later upload of a draft that was saved while the server was away.
 */
export async function buildDraftMime(draft: DraftContent): Promise<Buffer> {
  const mailOptions: any = {
    from: draft.accountName
      ? `${draft.accountName} <${draft.accountEmail || ''}>`
      : (draft.accountEmail || ''),
    to: draft.to || '',
    subject: draft.subject || '',
    messageId: draft.messageId,
  };
  if (draft.cc) mailOptions.cc = draft.cc;
  if (draft.bcc) mailOptions.bcc = draft.bcc;
  // Threading: In-Reply-To + References must both be set in proper Message-ID
  // form (`<id@host>`) for Gmail/Outlook to group the draft under the original
  // conversation. Skip if we don't have a well-formed value — using the
  // internal row id here would break threading worse than omitting.
  const wrap = (id: string) => (id.startsWith('<') ? id : `<${id}>`);
  const looksLikeMessageId = (id: string | undefined) =>
    !!id && /@/.test(id) && !/\s/.test(id);
  Object.assign(mailOptions, replyHeaders(
    looksLikeMessageId(draft.inReplyTo) ? wrap(draft.inReplyTo!) : null,
    // Caller-supplied References chain (whitespace-separated IDs); without one, just the parent.
    (draft.references ?? '').split(/\s+/).filter(looksLikeMessageId).map(wrap),
  ));
  if (draft.htmlBody) {
    mailOptions.html = draft.htmlBody;
    if (draft.body) mailOptions.text = draft.body;
  } else if (draft.body) {
    mailOptions.text = draft.body;
  }
  mailOptions.date = draft.date;
  if (draft.attachments.length > 0) mailOptions.attachments = draftMimeAttachments(draft.attachments);

  // Never a file or a URL for a part (outgoing-mime.ts): the body comes from
  // the window, and a `{ path }` body would be read and appended to the server.
  return composeMime(mailOptions, 'draft');
}

/**
 * What this session knows about the server copy of a draft it saved, by the key
 * of its Message-ID: `uploaded` (the server took it, also when it gave no
 * number for it) or `local` (never handed over). Not in here: not known.
 */
const serverCopies = new Map<string, 'uploaded' | 'local'>();

/** The drafts a save is writing right now, by Message-ID: from before the local row until the server has answered. */
const draftsBeingSaved = new Set<string>();

/** Whether the save of this draft still runs: it uploads the draft itself, so nobody else may. */
export const isDraftBeingSaved = (messageId: string): boolean => draftsBeingSaved.has(messageId);

/** A draft row's UID says it is on the server; null is "there, number not known", 0 "never was". */
export function isDraftOnServer(db: any, messageId: string): boolean {
  if (serverCopies.get(messageIdKey(messageId)) === 'uploaded') return true;
  const row = db.prepare('SELECT uid FROM emails WHERE message_id = ?').get(messageId) as { uid: number | null } | undefined;
  return !!row && row.uid !== 0;
}

/**
 * Run `work` with a spare connection of the account, one draft operation at a
 * time. An account without one lends the connection that waits for new mail,
 * and the engine puts that one back on the Inbox (`onSpareConnection`).
 */
export function withDraftConnection<T>(syncEngine: any, work: (conn: any) => Promise<T>): Promise<T> {
  return serializeDraftImap(() => syncEngine.onSpareConnection(work));
}

/** Hand a draft to the server's Drafts folder and keep the number it got, on the row that holds it. */
export async function appendDraft(conn: any, db: any, folderPath: string, messageId: string, rawMessage: Buffer): Promise<number | null> {
  const uid = await conn.appendMessage(folderPath, rawMessage, ['\\Draft', '\\Seen']);
  noteDraftOnServer(db, folderPath, messageId, uid);
  return uid;
}

/**
 * The server has this draft, under `uid` when it said so. Kept on the local row,
 * so a later discard can delete the SERVER copy directly — without waiting for a
 * sync to backfill the UID or relying on a Message-ID scan (which misses a
 * just-appended message and let the server copy re-sync back, re-opening the
 * draft = churn).
 */
export function noteDraftOnServer(db: any, folderPath: string, messageId: string, uid: number | null | undefined): void {
  serverCopies.set(messageIdKey(messageId), 'uploaded');
  if (!uid || uid <= 0) return;
  try {
    // Only while the row is filed in Drafts: a number means nothing outside its folder.
    db?.prepare?.('UPDATE emails SET uid = ? WHERE message_id = ? AND folder_id IN (SELECT id FROM folders WHERE path = ?)').run(uid, messageId, folderPath);
  } catch (e) {
    draftLog('save:uid-update:error', { error: errorDiagnostic(e) });
  }
}

/** A draft to save, as its writer (a composer, the auto-drafter) hands it over. */
interface DraftToSave {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  htmlBody?: string;
  inReplyTo?: string;
  /** Full References header value (space- or whitespace-delimited list of
   *  Message-IDs in chronological order). Required for Gmail/Outlook to
   *  group the draft under the original conversation; without it, drafts
   *  appear as standalone "new" emails in the Drafts folder. */
  references?: string;
  accountEmail?: string;
  accountName?: string;
  /** The composer that writes it, so the window knows whose draft the new row is. */
  composeId?: string;
  threadId?: string; // if caller knows the thread this draft belongs to
  /** Account that OWNS this draft. Without it, save/delete hit the active
   *  account's DB — so a draft opened from All Inboxes (or any non-active
   *  account) was written to / deleted from the WRONG database, which made
   *  drafts undeletable and accumulate ("immortal drafts"). */
  accountId?: string;
  /** Files attached in the composer — kept in the draft so reopening it brings them back. */
  attachments?: DraftAttachment[];
  /**
   * A draft of an encrypted message is encrypted too — to the sender's own key,
   * before it reaches the local DB or the server's Drafts folder.
   */
  pgp?: { encrypt?: boolean };
  /** Local-only scheduling evidence; never included in the IMAP MIME. */
  calendarAvailability?: LocalCalendarAvailability;
}

interface DraftSaved { success: boolean; folderPath?: string; messageId?: string; error?: string }

/**
 * Save a draft to the IMAP Drafts folder AND write an immediate mirror row
 * to the local emails table so the draft is visible instantly (without
 * waiting for the next IMAP sync round-trip). When sync later pulls the
 * server's copy, it dedupes on the Message-ID we stamped below.
 *
 * Shared by the user's inline reply autosave (via IPC) and the AI agent's
 * auto-draft pipeline step.
 *
 * `options.messageId` — a main-process caller's own id from
 * {@link newDraftMessageId}. Deliberately NOT a field of `draft`: the IPC
 * handler passes the renderer's payload through as `draft`, and a
 * renderer-chosen Message-ID could name an existing row, which the local
 * mirror write would then overwrite.
 */
export async function saveDraftToIMAP(draft: DraftToSave, options: { messageId?: string } = {}): Promise<DraftSaved> {
  // A stable Message-ID so the IMAP copy (after sync) can be deduped against
  // the local row written below — the caller's own, when it minted one.
  const messageId = options.messageId || newDraftMessageId(draft.accountEmail);
  draftsBeingSaved.add(messageId);
  try {
    return await storeDraft(draft, messageId);
  } finally {
    draftsBeingSaved.delete(messageId);
  }
}

async function storeDraft(draft: DraftToSave, messageId: string): Promise<DraftSaved> {
  // Resolve the TARGET account's storage + sync engine: the active account when
  // no accountId is given; a named one strictly. A draft is keyed by its
  // thread id and In-Reply-To, which exist in every account's database, so an
  // unavailable named account is an error — never a draft written into (or
  // replacing a draft of) the active mailbox's copy of the same conversation.
  const proposal = draft.calendarAvailability === undefined ? undefined : validateDraftCalendarAvailability(draft.calendarAvailability);
  const strictOwner = proposal ? requireTargetAccountId(draft.accountId) : undefined;
  const { storage, syncEngine, accountId: owner } = strictOwner
    ? { ...await resolveNamedOrActiveAccountTarget(strictOwner), accountId: strictOwner }
    : await resolveNamedOrActiveAccountTarget(draft.accountId);
  if (!syncEngine) {
    return { success: false, error: 'No sync engine for account' };
  }
  const folderPath = await findDraftsFolderPath(storage);
  if (!folderPath) {
    return { success: false, error: 'Drafts folder not found' };
  }

  const attachments = decodeDraftAttachments(draft.attachments);
  const builtMessage = await buildDraftMime({ ...draft, messageId, attachments, date: new Date() });

  // An encrypted draft that cannot be encrypted is not saved at all: the only
  // other thing to save is the plaintext, which is what the user turned off.
  // Whatever failed (no key for the address, the keyring, openpgp.js), the
  // answer is the one OpenPGP sentence and the log the error's class and code.
  const encrypted = draft.pgp?.encrypt === true;
  let rawMessage = builtMessage;
  if (encrypted) {
    try {
      rawMessage = await encryptDraftMime(builtMessage, draft.accountEmail || '', getPgpKeyring());
    } catch (err) {
      logPgpFailure(logger, '[Drafts] Encrypted draft not saved', err);
      return { success: false, error: PGP_FAILURE_MESSAGE };
    }
  }

  // Persist evidence before publishing the local row or appending remotely. A
  // failure must leave the old draft intact, rather than save meeting claims
  // that would reopen without their mandatory availability check.
  if (proposal) saveDraftCalendarAvailability((storage as any).db, owner!, messageId, proposal);

  // 1. Write to local DB first — instant visibility in the Drafts folder.
  let keptLocally = false;
  try {
    const localRowId = await writeLocalDraftRow(storage, {
      messageId,
      folderPath,
      to: draft.to || '',
      cc: draft.cc || '',
      bcc: draft.bcc || '',
      subject: draft.subject || '',
      // Encrypted: the row's text is the placeholder and its raw body the
      // ciphertext (the source it reopens from offline). No file names either —
      // they are indexed for search, and they are part of what was encrypted.
      bodyText: encrypted ? PGP_ENCRYPTED_PLACEHOLDER : draft.body || '',
      bodyHtml: encrypted ? '' : draft.htmlBody || '',
      inReplyTo: draft.inReplyTo || '',
      fromAddress: draft.accountEmail || '',
      fromName: draft.accountName || '',
      threadId: draft.threadId,
      rawMessage: rawMessage.toString('utf-8'),
      attachments: encrypted ? [] : attachments,
      pgpStatus: encrypted ? 'encrypted' : null,
    });
    keptLocally = localRowId !== undefined;
    await recountDrafts(storage, folderPath);
    // The row has no UID until the append below lands (never, if offline), so
    // its files are seeded where the attachment path looks first. Not for an
    // encrypted draft: its files come back from the ciphertext, never from disk.
    if (localRowId && attachments.length > 0 && !encrypted) {
      try {
        await seedAttachmentCache(owner, localRowId, attachments);
      } catch (err) {
        logger.warn('[Drafts] Could not cache draft attachments locally:', errorDiagnostic(err));
      }
    }
    // Tell the renderer NOW, not when the IMAP append resolves (~seconds) or the
    // next sync lands: without this a just-closed compose's draft was missing
    // from the Drafts list until a later sync happened to reload it.
    try { sendToWindow('drafts:saved', { messageId, threadId: draft.threadId, composeId: draft.composeId }); } catch { /* no window */ }
  } catch (err) {
    logger.error('[Drafts] Local mirror write failed:', errorDiagnostic(err));
    // Non-fatal — IMAP save is still attempted below.
  }

  // 2. APPEND to IMAP Drafts — serialized on the shared draft IMAP lock so it
  //    can't overlap a concurrent draft delete/scan on the same connection.
  if (!syncEngine.isConnected()) {
    if (!keptLocally) return { success: false, error: DRAFT_NOT_SAVED_MESSAGE };
    serverCopies.set(messageIdKey(messageId), 'local');
    logger.warn('[Drafts] IMAP not connected — draft saved locally only, uploaded once it is back');
    return { success: true, folderPath, messageId, error: 'IMAP offline (local-only)' };
  }
  try {
    const appendedUid = await withDraftConnection(syncEngine, (conn) =>
      appendDraft(conn, (storage as any).db, folderPath, messageId, rawMessage));
    logger.info('[Drafts] Draft saved to IMAP', folderLogLabel(folderPath), messageIdForLog(messageId), 'uid', appendedUid);
  } catch (err: any) {
    // A refused APPEND (or one lost with the connection) is a failure here,
    // never a save: the local draft stays (uid 0, protected from the deletion
    // reconcile), it is uploaded later (waiting-draft-upload.ts), and the error
    // says the server copy is missing. Logged as what it was, not its message: an
    // ImapFlow command error can carry the command it ran.
    logger.error(`[Drafts] IMAP append failed (local copy ${keptLocally ? 'kept' : 'not written either'}):`, errorDiagnostic(err));
    if (!keptLocally) return { success: false, error: DRAFT_NOT_SAVED_MESSAGE };
    return { success: true, folderPath, messageId, error: DRAFT_SERVER_SAVE_FAILED_MESSAGE };
  }

  return { success: true, folderPath, messageId };
}

/**
 * Count the Drafts folder again after its rows changed here, before the window
 * is told: it reads the numbers when it is, and showed "1-4 of 3" until some
 * later sync. A count that fails never fails what was saved or discarded.
 */
async function recountDrafts(storage: ReturnType<typeof requireStorage>, folderPath: string | null): Promise<void> {
  if (!folderPath) return;
  try {
    await storage.recalculateFolderCounts([folderPath]);
  } catch (error) {
    logger.warn('[Drafts] The Drafts folder could not be counted again:', errorDiagnostic(error));
  }
}

/**
 * Insert (or replace) a local emails-table row representing a draft so the UI
 * sees it immediately. Uses the same schema as IMAP-synced emails.
 *
 * Exported for tests: this writes an `emails` row by hand rather than through
 * EmailRepository, so every column contract the repository maintains (body
 * lengths, the thread key, `content_hash`) has to be re-honoured here — and the
 * only way to prove it still is, is to drive this function against a real
 * schema. It is not part of the IPC surface.
 */
export async function writeLocalDraftRow(storage: ReturnType<typeof requireStorage>, row: {
  messageId: string;
  folderPath: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  bodyText: string;
  bodyHtml: string;
  inReplyTo: string;
  fromAddress: string;
  fromName?: string;
  threadId?: string;
  rawMessage: string;
  attachments?: DecodedDraftAttachment[];
  /** 'encrypted' for a draft stored as ciphertext — the reader opens it on view. */
  pgpStatus?: 'encrypted' | null;
}): Promise<string | undefined> {
  const db = (storage as any).db;
  if (!db?.prepare) return undefined;
  const attachmentColumns = draftAttachmentColumns(row.attachments ?? []);

  // Resolve folder id by path
  const folder = db.prepare('SELECT id FROM folders WHERE path = ?').get(row.folderPath) as any;
  if (!folder?.id) {
    logger.warn('[Drafts] No local folder row for', folderLogLabel(row.folderPath));
    return undefined;
  }

  // Tag the row with BOTH the folder-path (so getByFolder finds it via the
  // `instr(tags, '|<path>|')` filter used for normal emails) and our synthetic
  // `|draft|` marker (used elsewhere to distinguish locally-written drafts).
  // `read`, as the server copy is stored (\\Seen): nobody has to read their own
  // draft, and without it every saved draft counted as unread mail.
  const draftTags = `|${row.folderPath}|draft|read|`;

  // If a draft with this message-id already exists, replace it (new version)
  const existing = db.prepare('SELECT id FROM emails WHERE message_id = ?').get(row.messageId) as any;
  if (existing?.id) {
    const params = {
      id: existing.id,
      cleanBody: row.bodyText,
      rawBody: row.bodyHtml || row.rawMessage,
      // Recomputed on every re-save, from the body as typed — before the
      // relocation below rewrites the raw part — so a revised draft stops
      // claiming the content of its previous revision.
      contentHash: emailContentHash({
        cleanBody: row.bodyText,
        rawBody: row.bodyHtml || row.rawMessage,
        messageId: row.messageId,
      }),
      subject: row.subject,
      toAddress: row.to,
      ccAddress: row.cc,
      bccAddress: row.bcc,
      contentType: row.bodyHtml ? 'html' : 'text',
      date: Math.floor(Date.now() / 1000),
      tags: draftTags,
      pgpStatus: row.pgpStatus ?? null,
      ...attachmentColumns,
    };
    // Body row first, header second — the same ordering EmailRepository.update
    // uses, and for the same reason: the FTS trigger on `emails` re-indexes a
    // changed clean_body only while no side row exists, so emptying the inline
    // column first would tokenize the draft twice. The lengths are refreshed
    // here too; the previous version rewrote the body without them, leaving a
    // re-saved draft carrying the length of a body it no longer had.
    db.transaction(() => {
      // A pasted or dragged image reaches the composer as a base64 `data:` URI,
      // so a draft bloats the same way a received mail does — and worse, a draft
      // is re-saved on every autosave, rewriting those megabytes each time.
      // Relocating here means one blob and a 41-character ref per save. Mutating
      // `params` covers BOTH statements, which is what keeps `raw_body_len` in
      // agreement with the body actually stored.
      params.rawBody = rawBodyForStorage(db, existing.id, params.rawBody);
      db.prepare(UPSERT_BODY_SQL).run(params);
      db.prepare(`
        UPDATE emails SET
          clean_body = '', raw_body = '',
          clean_body_len = ${bodyLengthFromParam('@cleanBody')},
          raw_body_len = ${bodyLengthFromParam('@rawBody')},
          content_hash = @contentHash,
          subject = @subject, to_address = @toAddress, cc_address = @ccAddress,
          bcc_address = @bccAddress, content_type = @contentType,
          date = @date, tags = @tags, pgp_status = @pgpStatus,
          has_attachments = @hasAttachments, attachment_count = @attachmentCount,
          attachment_names = @attachmentNames, attachment_sizes = @attachmentSizes
         WHERE id = @id
      `).run(params);
    })();
    // The badge counts drafts; this row was written on the raw handle, so
    // nothing else tells the projection it moved.
    pokeReadModel(storage);
    return existing.id;
  }

  // Derive a local id — use the message-id (without brackets) for stability
  const id = row.messageId.replace(/[<>]/g, '');
  const now = Math.floor(Date.now() / 1000);
  // Group into the same thread as the email we're replying to (if provided)
  const threadId = row.threadId || id;

  // Ensure the thread row exists before inserting — emails.thread_id has a
  // FOREIGN KEY to threads(id). For replies the thread row already exists
  // (the parent email created it), but for a new compose or when the caller
  // passed a made-up threadId, we need to insert a placeholder thread first
  // or the INSERT below fails with SQLITE_CONSTRAINT_FOREIGNKEY.
  try {
    db.prepare(`
      INSERT OR IGNORE INTO threads
        (id, subject, first_message_id, last_message_id, last_message_date, message_count, participants, has_unread, has_flagged, labels)
      VALUES
        (?, ?, ?, ?, ?, 1, '[]', 0, 0, '[]')
    `).run(threadId, row.subject || '', row.messageId, row.messageId, now);
  } catch (err) {
    logger.warn('[Drafts] Thread upsert failed, insert may still succeed if row exists:', errorDiagnostic(err));
  }

  const insertDraftRow = db.prepare(`
    INSERT INTO emails (
      id, message_id, thread_id, folder_id, uid, tags,
      subject, from_address, from_name, to_address, to_names,
      cc_address, cc_names, bcc_address, bcc_names, reply_to,
      date, received_date,
      clean_body, raw_body, clean_body_len, raw_body_len, content_type, content_hash,
      in_reply_to, "references",
      priority,
      has_attachments, attachment_count, attachment_names, attachment_sizes,
      importance_score, importance_source, pgp_status,
      extraction_status, agent_status
    ) VALUES (
      @id, @messageId, @threadId, @folderId, @uid, @tags,
      @subject, @fromAddress, @fromName, @toAddress, @toNames,
      @ccAddress, @ccNames, @bccAddress, @bccNames, @replyTo,
      @date, @receivedDate,
      -- The bodies go to the email_bodies side table (migration 73), written
      -- right after this insert; '' rather than NULL keeps the read-side
      -- COALESCE total so a body-less draft reads back exactly as before.
      '', '',
      -- Body lengths are maintained by EVERY writer, not just the repository:
      -- a row that arrives with NULL lengths is invisible to the fast has-body
      -- test, so one forgetful insert path is enough to hide mail from the AI
      -- pipeline and the search size filter. Computed in SQL via the shared
      -- helper so this can never disagree with what the repository stores.
      ${bodyLengthFromParam('@cleanBody')}, ${bodyLengthFromParam('@rawBody')},
      @contentType, @contentHash,
      @inReplyTo, @refs,
      @priority,
      @hasAttachments, @attachmentCount, @attachmentNames, @attachmentSizes,
      @importanceScore, @importanceSource, @pgpStatus,
      'done', 'done'
    )
  `);
  const insertParams = {
    id,
    messageId: row.messageId,
    threadId,
    folderId: folder.id,
    uid: 0, // local-only until IMAP assigns a real UID on sync
    tags: draftTags,
    subject: row.subject,
    fromAddress: row.fromAddress,
    fromName: row.fromName || '',
    toAddress: row.to,
    toNames: '',
    ccAddress: row.cc,
    ccNames: '',
    bccAddress: row.bcc,
    bccNames: '',
    replyTo: '',
    date: now,
    receivedDate: now,
    cleanBody: row.bodyText,
    rawBody: row.bodyHtml || row.rawMessage,
    contentType: row.bodyHtml ? 'html' : 'text',
    // Through the shared rule, like every other writer of a body. A draft is
    // re-saved on every keystroke pause, so '' here meant every revision of
    // every draft carried the same "content" as all the others.
    contentHash: emailContentHash({
      cleanBody: row.bodyText,
      rawBody: row.bodyHtml || row.rawMessage,
      messageId: row.messageId,
    }),
    inReplyTo: row.inReplyTo,
    refs: '',
    priority: 'normal',
    ...attachmentColumns,
    importanceScore: 0,
    importanceSource: 'none',
    pgpStatus: row.pgpStatus ?? null,
  };

  // Header row, body row and thread key in ONE transaction: a torn write here
  // leaves a draft the user can see but whose text is gone, which reads as the
  // app having eaten their reply. Header before body, as everywhere else, so the
  // FTS trigger on `emails` sees the side row already in place and does not
  // tokenize the draft twice.
  //
  // Inserted directly, not through EmailRepository — so the thread resolver's
  // lookup key has to be written here too, or the draft is invisible to the
  // subject fallback and the conversation it belongs to splits around it.
  db.transaction(() => {
    // Blobs first (they have no dependency on the draft row), the rewritten body
    // bound to the insert so its `raw_body_len` describes what is stored, and the
    // edges last because they reference `emails(id)`. Same three-step order as
    // EmailRepository.insertRows — see `inline-image-store.ts`.
    const { rawBody, hashes } = relocateBodyForInsert(db, insertParams.rawBody);
    insertDraftRow.run({ ...insertParams, rawBody });
    db.prepare(UPSERT_BODY_SQL).run({
      id,
      cleanBody: insertParams.cleanBody,
      rawBody,
    });
    writeImageLinks(db, id, hashes);
    writeThreadKey(db, { id, subject: row.subject, date: now });
  })();

  logger.info('[Drafts] Local draft row inserted', messageIdForLog(id), 'folder=', folderLogLabel(row.folderPath));
  // A new draft raises the Drafts badge; same raw-write gap as the update above.
  pokeReadModel(storage);
  return id;
}

/**
 * Of a conversation, the drafts the AI wrote by itself: those whose Message-ID
 * it recorded with its decision. One the user changed was saved again under an
 * id of its own, so it is theirs.
 *
 * The only drafts "the drafts of this conversation" may ever mean. It used to be
 * every draft there, and sending one short reply deleted the long one the user
 * had saved beside it, here and on the server. Throws when what the AI wrote
 * cannot be read: then nothing says whose the drafts are.
 */
function agentDraftRowsOfThread(storage: any, draftSql: string, draftsPath: string | null, threadId: string): DraftDeleteRow[] {
  const written = new Set<string>(storage.getRepositories().agent.agentDraftKeysForThread(threadId));
  if (written.size === 0) return [];
  return (storage.db.prepare(`SELECT ${DRAFT_ROW_COLUMNS} FROM emails WHERE thread_id = ? AND ${draftSql}`)
    .all(draftsPath, threadId) as DraftDeleteRow[])
    .filter((row) => written.has(messageIdKey(row.message_id)));
}

/**
 * Delete the AI's own drafts (local `emails` row + IMAP server copy) of a thread.
 * Called by the send path so a lingering auto-draft is removed once a reply to
 * that thread is actually sent — whether the user replied fresh, the agent
 * auto-sent, or the outbox drained it. A draft the user wrote or changed stays
 * ({@link agentDraftRowsOfThread}); the one that was sent is deleted by name
 * ({@link deleteDraft}). The local copy goes at once; the server copy on a pooled
 * connection, or through the operation queue once there is one.
 *
 * The account is resolved STRICTLY: the same thread id exists in every
 * account's database, so an account that cannot be resolved throws (the send
 * path logs it) rather than deleting the ACTIVE account's drafts of that
 * conversation.
 */
export async function deleteDraftsForThread(accountId: string | null | undefined, threadId: string): Promise<void> {
  if (!threadId) return;
  const target = await draftTarget(accountId);
  if (!target.db?.prepare) return;
  let draftSql: string;
  let rows: DraftDeleteRow[];
  try {
    // The ONE draft predicate: a Sent copy with a stale `|draft|` tag is the
    // reply just sent, not a draft to clean up.
    draftSql = accountDraftRowSql(target.db, 'emails');
    rows = agentDraftRowsOfThread(target.storage, draftSql, target.folderPath, threadId);
  } catch (e) {
    draftLog('sendCleanup:collect:error', { error: errorDiagnostic(e) });
    return;
  }
  if (rows.length === 0) return;
  draftLog('sendCleanup:start', { count: rows.length });
  await removeDraftRows(target, { rows, draftSql, threadId });
}

/**
 * A message is stored for sending, or saved as a draft: take it out of the
 * journal of unsent ones. Never a reason to fail what was just stored; an entry
 * left behind is offered once too often, not lost.
 */
export function settleUnsentMessage(composeId: string, savedRev?: number): void {
  try {
    forgetUnsentMessage(composeId, savedRev);
  } catch (error) {
    logger.warn('[Drafts] Could not take a stored message out of the unsent journal:', errorDiagnostic(error));
  }
}

/** The saved draft an unsent message was kept beside: its files are there. Without it the message still opens, and the files are asked for again. */
async function savedDraftOf(message: UnsentMessage): Promise<OpenedUnsentMessage['savedDraft']> {
  if (!message.draftMessageId || message.attachments.length === 0) return undefined;
  try {
    const row = await (await requireNamedOrActiveStorage(message.accountId)).getEmailByMessageId(message.draftMessageId);
    if (!row) return undefined;
    const { id, hasAttachments, attachmentNames, attachmentSizes, pgpStatus } = row;
    return { id, hasAttachments, attachmentNames, attachmentSizes, pgpStatus };
  } catch (error) {
    logger.warn('[Drafts] Could not look up the draft of an unsent message:', errorDiagnostic(error));
    return undefined;
  }
}

/**
 * The draft each composer in the window saved last, and whether it is saving
 * one right now. A message can be sent while its draft is still being uploaded:
 * the window has then closed the composer and cannot name the draft yet, so the
 * delete names the composer, and a copy that lands later is removed as it does.
 */
const composerDrafts = new Map<string, { messageId?: string; saving: number; gone?: boolean }>();

/**
 * The address a composer's draft is From: the send-as alias picked there, when
 * main knows it as the user's own and as no other account's, else the owning
 * account's. Never an address the window names for the account: that used to be
 * the active one's, and the draft of a work mail then showed the private
 * address, was filed under its domain and encrypted to its key.
 *
 * '' when it cannot be read: the text is worth keeping without it.
 */
function draftSender(accountId: string | undefined, alias: unknown): string {
  const owner = accountId || getCurrentAccountId();
  const own = owner ? registryAccountEmail(owner) : resolveAccountEmail();
  const chosen = typeof alias === 'string' ? alias.trim() : '';
  if (!chosen) return own;
  try {
    const aliases = owner ? readAccountAliases(owner) : resolveAccountIdentity().sendAs ?? [];
    if (aliases.some((address) => address.trim().toLowerCase() === chosen.toLowerCase())) return chosen;
  } catch (error) {
    logger.warn('[Drafts] The chosen sender could not be checked; the draft names its account:', errorDiagnostic(error));
  }
  return own;
}

/** A draft as a composer hands it over: who it is from is main's to say ({@link draftSender}). */
type ComposerDraft = Omit<DraftToSave, 'accountEmail' | 'accountName'> & {
  /** The send-as alias chosen in the composer; left out for the account's own address. */
  from?: string;
};

async function saveComposerDraft(given: ComposerDraft, composeId: unknown, journalRev?: number): Promise<DraftSaved> {
  const draft = { ...given, accountEmail: draftSender(given.accountId, given.from), accountName: undefined };
  if (typeof composeId !== 'string' || !composeId) return saveDraftToIMAP(draft);
  const composer: { messageId?: string; saving: number; gone?: boolean } = composerDrafts.get(composeId) ?? { saving: 0 };
  composerDrafts.set(composeId, composer);
  composer.saving += 1;
  try {
    const saved = await saveDraftToIMAP(draft);
    if (saved.success) {
      composer.messageId = saved.messageId;
      // Safe in Drafts now. Without a revision nothing says what was saved.
      if (Number.isSafeInteger(journalRev)) settleUnsentMessage(composeId, journalRev);
    }
    return saved;
  } finally {
    composer.saving -= 1;
    if (composer.gone && composer.saving === 0) await deleteDraft({ composeId, accountId: draft.accountId });
  }
}

/** What `drafts:delete` is told: the draft of a composer, of a Message-ID, or the AI's own drafts of a conversation. */
interface DraftToDelete {
  messageId?: string;
  /**
   * The newer version of `messageId`, saved just before. The server copy of
   * `messageId` then goes only once the newer one is on the server too.
   */
  replacedBy?: string;
  /** The composer that wrote it: its last saved draft, and one it is still saving. */
  composeId?: string;
  subject?: string;
  to?: string;
  threadId?: string;
  accountId?: string;
  savedAt?: number;
}

/** The account whose drafts are deleted, and its Drafts folder as it is known now. */
interface DraftTarget {
  storage: Awaited<ReturnType<typeof resolveNamedOrActiveAccountTarget>>['storage'];
  syncEngine: Awaited<ReturnType<typeof resolveNamedOrActiveAccountTarget>>['syncEngine'];
  owner: string | null;
  db: any;
  /** Null when the account has none yet. */
  folderPath: string | null;
  draftsUidValidity: number | null;
}

/** The parts of a delete that only the caller knows. */
interface DraftRemoval {
  rows: DraftDeleteRow[];
  /** Null when the drafts could not be told from the rest of the mail: no row is deleted then. */
  draftSql: string | null;
  /** The subject-only cleanup: used when nothing else named a draft. */
  bySubject?: { subject: string; to?: string };
  threadId?: string;
}

/**
 * Delete a draft from IMAP AND from the local emails-table mirror. Works for
 * autosaved drafts (their composer or Message-ID) and for the AI's own drafts of
 * a conversation (threadId), so "discard" truly removes them. Also what the send
 * path calls once the message is out.
 */
export async function deleteDraft(options: DraftToDelete) {
  // Never `options` whole: on the subject-only cleanup path it carries the
  // draft's subject and recipient, as the user typed them.
  draftLog('delete:start', {
    hasMessageId: !!options.messageId,
    hasThreadId: !!options.threadId,
    isReplaced: !!options.replacedBy,
    bySubject: !!(options.subject && options.to),
    namedAccount: !!options.accountId,
    namedAccountIsActive: options.accountId ? options.accountId === getCurrentAccountId() : null,
  });
  // Resolve the draft's OWNING account (the active one when none is named).
  // Without this the delete ran against the active account's DB/engine — the
  // wrong ones when the draft belongs to another account (e.g. opened from All
  // Inboxes) — so it removed 0 rows and the draft was undeletable ("immortal
  // draft"). STRICT: a discard is keyed by thread id or Message-ID, which
  // exist in every account, so an unavailable named account is refused rather
  // than deleting the active account's drafts of the same conversation.
  let target: DraftTarget;
  try {
    target = await draftTarget(options.accountId);
  } catch (error) {
    // An unavailable account keeps its own sentence (and code).
    return ipcFailure('drafts:delete', error, 'Could not discard the draft.');
  }
  const { storage, syncEngine, db, folderPath } = target;
  draftLog('delete:resolved', {
    dbFile: dbFileOf(storage),
    hasSyncEngine: !!syncEngine,
    imapConnected: (() => { try { return !!syncEngine?.isConnected?.(); } catch { return 'err'; } })(),
  });

  // Every draft named: the one the window knew, and the composer's latest.
  const composer = options.composeId ? composerDrafts.get(options.composeId) : undefined;
  if (composer?.saving) composer.gone = true;
  else if (options.composeId) composerDrafts.delete(options.composeId);
  const namedIds = [...new Set([options.messageId, composer?.messageId])].filter((id): id is string => !!id);
  const named = !!(options.threadId || options.composeId || namedIds.length);

  // Build the set of draft rows (message_id + server uid in Drafts) to remove:
  // the drafts named, and of a conversation only what the AI wrote itself. Any
  // other draft there is one the user saved and will want back. Either way only
  // DRAFT rows: a Message-ID also names the account's real mail, which a discard
  // must never touch.
  const rows: DraftDeleteRow[] = [];
  let looked = false;
  let draftSql: string | null = null;
  try {
    if (db?.prepare) {
      // The ONE draft predicate: a Sent copy with a stale `|draft|` tag
      // is the reader's reply and must survive a discard.
      draftSql = accountDraftRowSql(db, 'emails');
      for (const id of namedIds) rows.push(...draftRowsByMessageId(db, draftSql, folderPath, id));
      looked = true;
    }
  } catch (e) {
    draftLog('delete:collect:error', { error: errorDiagnostic(e) });
  }
  if (options.threadId && draftSql) {
    try {
      const known = new Set(rows.map((row) => row.message_id));
      rows.push(...agentDraftRowsOfThread(storage, draftSql, folderPath, options.threadId).filter((row) => !known.has(row.message_id)));
    } catch (e) {
      logger.warn('[Drafts] Of a conversation only the named draft is deleted: whose the others are could not be read:', errorDiagnostic(e));
    }
  }
  // A message sent before it was ever saved, a conversation without a draft:
  // nothing to remove, so no connection is taken to open Drafts for it.
  if (named && looked && rows.length === 0) return { success: true, imap: false, queued: 0, reason: 'no draft' };

  if (options.replacedBy && draftSql) {
    let kept: string | null;
    try {
      kept = await keepUntilReplaced(target, draftSql, rows, options.replacedBy);
    } catch (error) {
      // Not written down, so not deleted either: two versions of a draft, never none.
      return ipcFailure('drafts:delete', error, 'Could not replace the draft.');
    }
    if (kept) return { success: true, imap: false, queued: 0, reason: kept };
  }

  return removeDraftRows(target, {
    rows, draftSql, threadId: options.threadId,
    bySubject: !named && options.subject ? { subject: options.subject, to: options.to } : undefined,
  });
}

/** The account a draft delete names (the active one when none is): refused when it cannot be opened. */
async function draftTarget(accountId: string | null | undefined): Promise<DraftTarget> {
  const { storage, syncEngine, accountId: owner } = await resolveNamedOrActiveAccountTarget(accountId);
  const db = (storage as any).db;
  // Resolved BEFORE the rows: a row's stored UID is only used where it is a
  // UID in this folder (DRAFT_ROW_COLUMNS). It reads the local folders table,
  // so it works offline and gives the durable queue a target.
  const folderPath = await findDraftsFolderPath(storage);
  return { storage, syncEngine, owner, db, folderPath, draftsUidValidity: storedDraftsUidValidity(db, folderPath) };
}

/**
 * `rows` were saved again as `replacedBy`. While that one is not on the server,
 * what is there of `rows` is the only copy other devices have, so it is only
 * noted for later ({@link removeReplacedDrafts}); here the older version goes at
 * once. Answers why the server was left alone, or null when it need not be.
 */
async function keepUntilReplaced(target: DraftTarget, draftSql: string, rows: DraftDeleteRow[], replacedBy: string): Promise<string | null> {
  const { db, draftsUidValidity } = target;
  if (isDraftOnServer(db, replacedBy)) return null;
  // Not saved anywhere after all: then the older version is the draft.
  if (!db.prepare('SELECT 1 AS found FROM emails WHERE message_id = ?').get(replacedBy)) return 'the newer version is not there';
  for (const row of rows) {
    const older = { messageId: row.message_id, uid: row.uid, uidValidity: draftsUidValidity };
    rememberReplacedDraft(db, older, replacedBy, serverCopies.get(messageIdKey(row.message_id)) !== 'local');
  }
  const messageIds = rows.map((row) => row.message_id);
  deleteDraftRowsHere(target, draftSql, messageIds);
  await tellDraftsRemoved(target, messageIds);
  return 'the newer version is not on the server yet';
}

/** Take drafts out of this database and out of every open view. */
function deleteDraftRowsHere(target: DraftTarget, draftSql: string, messageIds: string[]): void {
  if (messageIds.length === 0) return;
  const result = deleteLocalDraftRows(target.db, draftSql, messageIds);
  removeCalendarMetadata(target.db, target.owner, messageIds);
  for (const messageId of messageIds) serverCopies.delete(messageIdKey(messageId));
  draftLog('delete:local', { count: messageIds.length, changes: result.changes });
}

/**
 * The older versions of these drafts that are still on the server. One that a
 * sync has brought back here since is a row again, and goes by that.
 */
function olderVersionsOf(target: DraftTarget, draftSql: string, messageIds: string[]): DraftDeleteRow[] {
  const { db, folderPath, draftsUidValidity } = target;
  return draftsReplacedBy(db, messageIds).flatMap((older) =>
    draftRowsByMessageId(db, draftSql, folderPath, older.messageId).map((row) => ({
      message_id: row.message_id,
      // Its number counts only in the numbering it was noted under.
      uid: row.uid || (older.uidValidity !== null && older.uidValidity === draftsUidValidity ? older.uid : 0),
    })));
}

/**
 * The draft `messageId` is on the server now: delete the older versions it
 * replaced there. False when that could be neither done nor stored for later.
 */
export async function removeReplacedDrafts(accountId: string, messageId: string): Promise<boolean> {
  const target = await draftTarget(accountId);
  const draftSql = accountDraftRowSql(target.db, 'emails');
  const rows = olderVersionsOf(target, draftSql, [messageId]);
  const removed = rows.length === 0 ? null : await removeDraftRows(target, { rows, draftSql });
  if (removed && !isSettled(removed)) return false;
  forgetReplacedBy(target.db, [messageId]);
  return true;
}

/** Whether a removal is done on the server, or stored for the next connect. */
const isSettled = (removal: { imap: boolean; queued?: number }): boolean => removal.imap || (removal.queued ?? 0) > 0;

/** Delete these drafts here, and with them on the server every older version they had replaced. */
async function removeDraftRows(target: DraftTarget, { rows, draftSql, bySubject, threadId }: DraftRemoval) {
  const { syncEngine, owner, db, folderPath, draftsUidValidity } = target;
  const messageIds = rows.map((r) => r.message_id).filter(Boolean);
  // Discarded or sent, the draft is gone in all its versions.
  let draftRows = rows;
  try {
    if (draftSql) draftRows = [...rows, ...olderVersionsOf(target, draftSql, messageIds)];
  } catch (error) {
    logger.warn('[Drafts] Older versions of a deleted draft could not be looked up; the server keeps them:', errorDiagnostic(error));
  }
  const allIds = draftRows.map((r) => r.message_id).filter(Boolean);
  draftLog('delete:preLocal', { rows: draftRows.length, rowsWithUid: serverDeletableUids(draftRows).length });

  // 1. Local delete FIRST (instant UI truth, works even if IMAP is offline).
  try {
    if (allIds.length > 0 && draftSql) deleteDraftRowsHere(target, draftSql, allIds);
    else if (db?.prepare && bySubject?.to) {
      let removedMessageIds: string[] = [];
      try {
        removedMessageIds = db.prepare(`SELECT message_id FROM emails WHERE subject = ? AND to_address = ? AND instr(tags, '|draft|') > 0 AND ${accountDraftRowSql(db, 'emails')}`)
          .all(bySubject.subject, bySubject.to).map((row: { message_id: string }) => row.message_id);
      } catch { /* The existing ordinary draft cleanup remains available. */ }
      const result = db
        // A Sent copy of the same subject and recipient can keep a stale
        // |draft| tag; the ONE draft predicate keeps the sent reply.
        .prepare(`DELETE FROM emails WHERE subject = ? AND to_address = ? AND instr(tags, '|draft|') > 0 AND ${accountDraftRowSql(db, 'emails')}`)
        .run(bySubject.subject, bySubject.to);
      removeCalendarMetadata(db, owner, removedMessageIds);
      draftLog('delete:local', { by: 'subject', changes: result.changes });
    }
  } catch (err) {
    logger.error('[Drafts] Local draft cleanup failed:', errorDiagnostic(err));
    draftLog('delete:local:error', { error: errorDiagnostic(err) });
  }
  await tellDraftsRemoved(target, allIds, threadId);

  const removal = await removeFromServer({ syncEngine, folderPath, draftRows, draftsUidValidity, subject: bySubject?.subject });
  if (isSettled(removal)) {
    try { forgetReplacedBy(db, messageIds); }
    catch (error) { logger.warn('[Drafts] Older versions of a deleted draft are looked for once more:', errorDiagnostic(error)); }
  }
  return removal;
}

/** After drafts were deleted here: the badge, the folder's count, and every open view. */
async function tellDraftsRemoved(target: DraftTarget, messageIds: string[], threadId?: string): Promise<void> {
  // Discarding a draft is the case the user sees: without this the row went
  // at once and the Drafts badge kept the old number for up to five seconds.
  pokeReadModel(target.storage);
  await recountDrafts(target.storage, target.folderPath);
  // Drop the rows from open views. The autosave's replace-in-place deletes the
  // superseded draft here; without the event it lingered beside its
  // replacement in the Drafts list as a duplicate until the next sync.
  if (messageIds.length > 0) {
    try { sendToWindow('drafts:removed', { threadId: threadId ?? '', messageIds }); } catch { /* no window */ }
  }
}

/**
 * Delete drafts from IMAP on the TARGET account's engine — using a POOLED
 * connection (NOT the primary one that runs IDLE/sync). Selecting the Drafts
 * folder + scanning + deleting on the primary connection collided with IDLE →
 * "Connection not available", leaving server copies behind to be re-synced. The
 * pool gives us a dedicated connection, exactly like the app's normal
 * move/delete does. Still serialized so drafts don't fan out. `subject`: the
 * legacy cleanup, given only when nothing else named a draft.
 */
function removeFromServer({ syncEngine, folderPath, draftRows, draftsUidValidity, subject }: Pick<DraftTarget, 'syncEngine' | 'folderPath' | 'draftsUidValidity'> & { draftRows: DraftDeleteRow[]; subject?: string }) {
  return serializeDraftImap(async () => {
  // Persist-first fallback for every path that cannot reach the server NOW.
  // Deleting only the local row while the server copy survives is not a
  // deletion at all: the next Drafts sync pulls that copy straight back in as
  // a fresh row, which then auto-opens in the composer. That is the "the draft
  // came back" half of the draft complaints. Hand the UIDs to the operation
  // queue instead — it persists them in pending_operations and drains on
  // reconnect with the same retry/dead-letter handling as every other IMAP
  // mutation, so the removal survives an offline discard, a crash, or a quit.
  const queueServerDelete = async (reason: string): Promise<number> => {
    const uids = serverDeletableUids(draftRows);
    // A row with no Drafts UID (a Gmail draft filed under All Mail) is
    // queued by its Message-ID alone; the queue finds it in Drafts when it
    // runs. Without this the offline discard queued nothing, reported
    // success, and the server copy re-synced as the draft "coming back".
    const byMessageId = messageIdOnlyRows(draftRows);
    if (!folderPath || (uids.length === 0 && byMessageId.length === 0) || typeof syncEngine?.deleteEmail !== 'function') {
      draftLog('delete:queue:skip', { reason, hasFolder: !!folderPath, uids: uids.length, byMessageId: byMessageId.length, hasEngine: !!syncEngine });
      return 0;
    }
    // The Message-ID goes with each UID: the local rows are already gone, and
    // it is how the queue finds the draft again if Drafts is renumbered
    // (UIDVALIDITY) before the delete runs.
    const messageIdByUid = new Map(draftRows.map((row) => [Number(row?.uid ?? 0), row?.message_id]));
    let queued = 0;
    for (const uid of uids) {
      try {
        await syncEngine.deleteEmail(folderPath, uid, messageIdByUid.get(uid) || undefined);
        queued += 1;
      } catch (e) {
        draftLog('delete:queue:error', { uid, error: errorDiagnostic(e) });
      }
    }
    for (const messageId of byMessageId) {
      try {
        await syncEngine.deleteEmail(folderPath, 0, messageId);
        queued += 1;
      } catch (e) {
        draftLog('delete:queue:error', { byMessageId: true, error: errorDiagnostic(e) });
      }
    }
    draftLog('delete:queued', { reason, uids: uids.length, byMessageId: byMessageId.length, queued });
    return queued;
  };

  if (!syncEngine || !syncEngine.isConnected()) {
    const queued = await queueServerDelete('offline or no engine');
    draftLog('delete:imap:skip', { reason: 'offline or no engine', queued });
    return { success: true, imap: false, queued, reason: 'offline (queued for retry)' };
  }
  if (!folderPath) {
    draftLog('delete:imap:skip', { reason: 'no drafts folder' });
    return { success: true, imap: false, reason: 'Drafts folder not found' };
  }
  // Select + Message-ID scan + EXPUNGE must not be interleaved with another
  // SELECT on this connection, or the expunge lands in the wrong mailbox.
  const runDelete = async (conn: any) => withFolderSelected(conn, folderPath, async () => {
    // Resolve the server UIDs to delete: stored uid on the row (set at append
    // time) while Drafts still has the UID space it was stored in, else a
    // full-folder Message-ID→UID scan (the only reliable locator when HEADER
    // MESSAGE-ID SEARCH is unsupported, e.g. sarv.com).
    const live = draftRowsForLiveSpace(conn, draftRows, draftsUidValidity);
    const resolved = await resolveDraftServerUids(conn, live.rows);
    const uidsToDelete = new Set<number>(resolved.uids);

    // Legacy subject-only fallback, only when NOTHING else was named: a
    // SUBJECT search matches part of a subject, so for a draft that is simply
    // gone already it deleted every other draft about the same thing.
    if (uidsToDelete.size === 0 && subject) {
      const uids = await conn.search({ draft: true, subject });
      uids.forEach((u: number) => uidsToDelete.add(u));
    }

    draftLog('delete:imap:resolve', {
      storedUids: serverDeletableUids(draftRows).length,
      uidSpaceChanged: live.uidSpaceChanged,
      scanned: resolved.scanned,
      widened: resolved.widened,
      unresolved: resolved.unresolved,
      uidsToDelete: uidsToDelete.size,
    });

    let totalDeleted = 0;
    if (uidsToDelete.size > 0) {
      // \Deleted+EXPUNGE back to back (no race window that leaves orphan
      // |deleted| rows), of exactly these UIDs.
      await deleteDraftUids(conn, [...uidsToDelete], folderPath);
      totalDeleted = uidsToDelete.size;
    }
    // A row we could not resolve to any server UID is only safe to report as
    // deleted when it never had a server copy to begin with (uid 0). If it had
    // one and the scan still found nothing, say so — the caller must not treat
    // that as a completed removal.
    const unscannable = !resolved.scanned && resolved.unresolved > 0;
    draftLog('delete:imap:done', { deletedUids: totalDeleted, unscannable });
    return { success: true, imap: true, deleted: totalDeleted, unscannable };
  });
  try {
    // withConnection poisons a timed-out/broken connection instead of returning
    // it dirty to the pool (which otherwise scrambles the next op's pipeline).
    // Without a pool the engine puts the watching connection back on the Inbox.
    return await syncEngine.onSpareConnection(runDelete);
  } catch (error) {
    // The error's class and code only: an ImapFlow command error carries the
    // command it ran, and the subject-only fallback's SEARCH names the
    // draft's subject.
    logger.error('[Drafts] Failed to delete draft from IMAP:', errorDiagnostic(error));
    // The connection died mid-delete. Local rows are already gone, so without
    // a durable retry the server copy would re-sync as a brand-new draft.
    const queued = await queueServerDelete('imap delete failed');
    draftLog('delete:imap:error', { error: errorDiagnostic(error), queued });
    return { success: true, imap: false, queued, error: DRAFT_SERVER_DELETE_FAILED_MESSAGE };
  }
  });
}

export function registerDraftHandlers(): void {
  ipcMain.handle('drafts:get-calendar-availability', async (event, messageId: string, accountId?: string) => {
    try {
      authorizeCalendarMetadata(event);
      const owner = requireTargetAccountId(accountId);
      const storage = await requireAccountStorage(owner);
      return { success: true, data: readDraftCalendarAvailability((storage as any).db, owner, messageId) };
    } catch (error) {
      // The window-only and unavailable-account refusals keep their own
      // sentences; anything else reads the fixed one (CASA 6.2.1).
      return ipcFailure('drafts:get-calendar-availability', error, 'The saved meeting draft could not be read.');
    }
  });

  // Save a draft to IMAP Drafts folder
  ipcMain.handle('drafts:save', async (_event, draft: {
    to?: string;
    cc?: string;
    bcc?: string;
    subject?: string;
    body?: string;
    htmlBody?: string;
    inReplyTo?: string;
    threadId?: string;
    accountId?: string;
    /** The send-as alias chosen in the composer, checked against main's own records. */
    from?: string;
    attachments?: DraftAttachment[];
    pgp?: { encrypt?: boolean };
    calendarAvailability?: LocalCalendarAvailability;
    composeId?: string;
    /** Which state of the message this is, in the journal of unsent ones. */
    journalRev?: number;
  }) => {
    try {
      // Every part plain content, or no save (CASA 3.1.4): a body or file that
      // names a path or a URL is an instruction to read it, not something the
      // user typed or attached. Checked before anything is written.
      const unsavable = outgoingPartProblem(draft);
      if (unsavable) {
        logger.warn(`[Drafts] Refused a draft save: its ${unsavable} is not text or a file's bytes`);
        return { success: false, error: UNSAVABLE_DRAFT_PART_MESSAGE };
      }
      if (draft.calendarAvailability !== undefined) authorizeCalendarMetadata(_event);
      return await saveComposerDraft(draft, draft.composeId, draft.journalRev);
    } catch (error) {
      return ipcFailure('drafts:save', error, 'Could not save the draft.');
    }
  });

  // Find a locally-stored draft (manual or AI-saved) whose in_reply_to
  // header matches any message_id in the provided list (i.e. a draft reply
  // to any email in the current thread). Returns the most recent match.
  ipcMain.handle('drafts:find-for-thread', async (_event, messageIds: string[], accountId?: string) => {
    try {
      if (!Array.isArray(messageIds) || messageIds.length === 0) {
        return { success: true, data: null };
      }
      // Strict: Message-IDs exist in every account that got the thread, so a
      // fallback would reopen ANOTHER mailbox's draft in this composer.
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      const db = (storage as any).db;
      if (!db?.prepare) return { success: true, data: null };
      const placeholders = messageIds.map(() => '?').join(',');
      const row = db.prepare(`
        SELECT id, message_id as messageId, thread_id as threadId,
               subject, from_address as fromAddress, to_address as toAddress,
               cc_address as ccAddress, bcc_address as bccAddress,
               to_names as toNames, cc_names as ccNames, bcc_names as bccNames, date,
               -- Through email_bodies (migration 73 empties the inline
               -- columns): this row is what the composer reopens, so reading
               -- the inline column would silently hand the user a blank draft.
               ${cleanBodyExpression()} as cleanBody,
               ${rawBodyExpression()} as rawBody, in_reply_to as inReplyTo, tags,
               -- An HTML draft reopens from its HTML; a text one's raw body is
               -- the message source.
               content_type as contentType,
               -- So the reopened draft can load its own files back.
               attachment_names as attachmentNames, attachment_sizes as attachmentSizes,
               -- An encrypted draft reopens through the OpenPGP reader.
               pgp_status as pgpStatus
          FROM emails
         WHERE instr(tags, '|draft|') > 0
           -- Our local draft only, and never a Sent copy that kept a stale
           -- |draft| tag: reopening that would load the SENT reply as a draft.
           AND ${accountDraftRowSql(db, 'emails')}
           AND in_reply_to IN (${placeholders})
         ORDER BY date DESC
         LIMIT 1
      `).get(...messageIds) as { rawBody: string } | undefined;
      // Pasted pictures are stored apart from the body; put them back, or the
      // draft reopens (and is sent) with broken ones.
      return { success: true, data: row ? { ...row, rawBody: inflateInlineImages(db, row.rawBody) } : null };
    } catch (error) {
      return ipcFailure('drafts:find-for-thread', error, 'Could not open the saved draft.');
    }
  });

  ipcMain.handle('drafts:delete', (_event, options: DraftToDelete) => deleteDraft(options));

  // The journal of messages being written (compose-journal.ts). A refusal here
  // is told to the user: until it works, only a saved draft keeps the text.
  ipcMain.handle('composeJournal:keep', async (_event, message: unknown) => {
    try {
      keepUnsentMessage(message);
      return { success: true };
    } catch (error) {
      return ipcFailure('composeJournal:keep', error, 'Your message is not being kept on this computer while you write.');
    }
  });
  ipcMain.handle('composeJournal:forget', async (_event, composeId: string) => {
    try {
      forgetUnsentMessage(composeId);
      return { success: true };
    } catch (error) {
      return ipcFailure('composeJournal:forget', error, 'Could not discard the unsent message.');
    }
  });
  ipcMain.handle('composeJournal:list', async () => {
    try {
      return { success: true, data: listUnsentMessages() };
    } catch (error) {
      return ipcFailure('composeJournal:list', error, 'Could not read your unsent messages.');
    }
  });
  ipcMain.handle('composeJournal:open', async (_event, composeId: string) => {
    try {
      const message = openUnsentMessage(composeId);
      return { success: true, data: { ...message, savedDraft: await savedDraftOf(message) } };
    } catch (error) {
      return ipcFailure('composeJournal:open', error, 'Could not open the unsent message.');
    }
  });

  // TEMP: let the renderer append to the same debug log so one file captures the
  // whole discard flow (renderer args + main-process delete result). Only the
  // allowlisted scalars of a listed event reach the line (see
  // rendererDraftDebugFields), whatever the renderer sends.
  ipcMain.handle('drafts:debug', async (_event, event: unknown, data?: unknown) => {
    const reduced = rendererDraftDebugFields(event, data);
    draftLog('renderer:' + reduced.event, reduced.fields);
    return { success: true };
  });

  logger.info('[IPC] Draft handlers registered');
}
