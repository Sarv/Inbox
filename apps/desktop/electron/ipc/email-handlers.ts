/**
 * Email IPC Handlers
 *
 * Handles email operations: listing, getting, searching, marking, moving, deleting.
 */

import path from 'path';

import { addressTokens, bodyFieldsOf, fileFieldsOf, classifyFolder, FAILURE_CODES, UserFacingError, folderLogLabel, errorDiagnostic, failureCause, isConnectionError, isNetworkTimeoutError, fetchBodyQueued, withFolderSelected, sanitizeIcsText, createLogger, setEmailReadFlag, applyReadFlagCountDelta, hasCidRefs, isTrashFolder, isStarredFolder, findFolderByType, resolveStandardFolder, withFiledCounts, buildImapSearchCriteria, hasServerSearchableCriteria, addTag, removeTag, hasTag, isLocalSentMirror, needsAttachmentMetadata, isFindableId, messageIdKey, uidsByStoredId, safeAttachmentFilename, isUserFacingError, hasAuthenticationVerdict, type EmailRecord, type HeldOperation, type OperationQueue, type ParsedSearchQuery, type UserActionType } from '@sarvinbox/core';
import { app, ipcMain, dialog, shell, type IpcMainInvokeEvent } from 'electron';
import ICAL from 'ical.js';

import { resolveNamedOrActiveAccountTarget, requireTargetAccountId } from '../services/account-target';
import { readOwnAddresses, resolveAccountIdentity, savedImapServer } from '../services/accounts-registry';
import { getAntivirusScanService } from '../services/antivirus-scan-service';
import { MAX_ATTACHMENT_BYTES, readCachedAttachment, resolveAttachmentFile } from '../services/attachment-cache';
import { AttachmentDownloadProtection, setAttachmentOperationProtection, writeProtectedAttachment } from '../services/attachment-download-protection';
import { AttachmentPreviewProtection, setAttachmentPreviewProtection } from '../services/attachment-preview-protection';
import { AttachmentSavedFiles } from '../services/attachment-saved-files';
import { confirmUnscannedAttachment } from '../services/attachment-unscanned-warning';
import { bodyFetchFailureFlags } from '../services/body-fetch-answer';
import {
  deferBodyPrefetch,
  startManualBodyDownload,
  stopManualBodyDownload,
  getManualBodyDownloadState,
} from '../services/body-prefetch-scheduler';
import { changeEmailCategory } from '../services/classification-actions';
import { fileThenSend } from '../services/file-then-send';
import { getHeaderBackfillState, kickHeaderBackfill } from '../services/header-backfill';
import {
  CHANGE_NOT_STORED_MESSAGE, hasServerIdentity, previousPlace, rememberHeldChange, STILL_MOVING_MESSAGE, stillBeingMoved, storeThenFile, undoHeldChange, UNDO_WINDOW_MS,
  waitsForServer, withdrawDeleteForever, type HeldChangeQueue,
} from '../services/held-mail-change';
import { LateSentCopies } from '../services/late-sent-copies';
import { keepInInbox } from '../services/late-spam-filing';
import { noteMailOpened } from '../services/opened-mail';
import { refileGroup, serverTargets, type BulkItem, type RefileHooks, type RefileStorage } from '../services/refile-messages';
import { scannersInUse } from '../services/scanners-in-use';
import { serverSearchWords } from '../services/search-place';
import {
  applyUserSpamVerdict, NO_SPAM_FOLDER_MESSAGE, OWN_MAIL_NOT_SPAM_MESSAGE, planReport, settleSenders, storeVerdict,
} from '../services/spam-verdict-actions';
import { getSyncEngine, getMainWindow, getAccountIdForStorage, requireStorage, requireSyncEngine, sendToWindow } from '../shared';
import { ipcFailure, ipcFailureAnswer, publicErrorMessage } from '../utils/ipc-failure';

import { logUserAction } from './agent-handlers';
import { verdictDepsOf } from './spam-handlers';

const logger = createLogger('email-handlers');

/** emails:fetchBody's answer for a body fetch that threw (the error's words stay in main). */
export const BODY_FETCH_FAILED_MESSAGE = "Could not load this message's content.";

/** emails:searchServer's answer for a named folder this account does not have. */
export const SEARCH_FOLDER_UNAVAILABLE_MESSAGE = 'This folder is not available for a server search.';
/** What a server search that could not run is answered with: no connection, or a sync holds it. */
export const SERVER_SEARCH_OFFLINE_MESSAGE = 'The mail server could not be searched. It may be offline or busy. Try again.';

/**
 * The attachment handlers' answer for a failure nothing more specific
 * explains. A sentence our code wrote (an AttachmentError, a scan refusal, a
 * cancel) is shown as written; anything else gets this, never its text.
 */
export const ATTACHMENT_FAILURE_MESSAGE = 'Attachment could not be read';

/** emails:openCalendarInvite's answer (with `noHandler`) when no app opens a calendar file. */
export const NO_CALENDAR_APP_MESSAGE = 'No app on this computer can open calendar files.';

/** emails:delete's refusal when the renderer did not say the user confirmed deleting forever. */
export const PERMANENT_DELETE_UNCONFIRMED_MESSAGE = 'Deleting an email forever needs your confirmation. Try again.';

/**
 * emails:delete's and emails:moveToTrash's answer for an id this mailbox no
 * longer holds (sync removed it meanwhile): `gone` tells the window there is
 * no row to put back on screen — the email is already gone.
 */
export const EMAIL_GONE_ANSWER = Object.freeze({ success: false as const, error: 'Email not found', gone: true as const });

/**
 * emails:delete's refusal for a row whose folder this account no longer lists:
 * nothing is deleted or moved, because the server mailbox it sits in is
 * unknown. A refresh of the folder list (or of the folder) files it again.
 */
export const DELETE_FOLDER_UNKNOWN_MESSAGE = "This email's folder is not known yet. Refresh the folder and try again.";

/**
 * Whether a permanent delete may expunge an email filed in `folder`: the folder
 * IS Trash (`isTrashFolder`, exact classification). The one rule emails:delete
 * and emails:bulkAction share, so a row one of them deletes forever the other
 * would too. Only the email's own folder counts: a Trash label on a Gmail
 * message filed elsewhere does not, in either path — both move such a row to
 * Trash instead (emails:delete answers `movedToTrash: true`).
 */
export function isPermanentDeleteSource(folder: Parameters<typeof isTrashFolder>[0] | null | undefined): boolean {
  return folder != null && isTrashFolder(folder);
}

/** The actions emails:bulkAction carries out; anything else does nothing. */
const BULK_ACTIONS: ReadonlySet<string> = new Set(['delete', 'archive', 'spam', 'notspam', 'markRead', 'markUnread', 'star', 'unstar']);

/** A bulk action for a log line: one of {@link BULK_ACTIONS}, or a fixed word for whatever else the window sent. */
export function bulkActionForLog(action: unknown): string {
  return typeof action === 'string' && BULK_ACTIONS.has(action) ? action : 'unknown-action';
}

/** emails:fetchBody's answer for a row whose server UID a move has not stamped yet (`retryable`). */
export const BODY_AWAITING_UID_MESSAGE = 'This message is still being moved. Try again in a moment.';

/**
 * Emails whose body was re-fetched this session to repair a `cid:` image.
 *
 * A `cid:` reference that survives a parse is usually unresolvable — the sender
 * referenced a part that isn't in the message — so without this the mail would
 * re-download its full source on EVERY open, forever, and never look different.
 * Session-scoped on purpose: a new launch runs new parsing code, which is the
 * only thing that could change the outcome.
 */
const cidRepairAttempts = new Set<string>();

/** Cap on the set above; a long session must not accumulate ids without bound. */
export const CID_REPAIR_MEMORY = 500;

/**
 * Decide whether this stored body is worth re-fetching to resolve a `cid:`
 * image, RECORDING the attempt so it is only ever made once per email.
 *
 * Mutates `attempted` — that bookkeeping is the point. Exported (with the set
 * passed in) so the once-only rule can be tested without a module singleton.
 */
export function claimCidRepairAttempt(
  rawBody: string | null | undefined,
  emailId: string,
  attempted: Set<string>,
): boolean {
  if (!hasCidRefs(rawBody)) return false;
  if (attempted.has(emailId)) return false;
  // Simplest bound that cannot leak: at the cap, forget everything. The cost of
  // being wrong is one extra re-fetch of a mail opened 500 opens ago.
  if (attempted.size >= CID_REPAIR_MEMORY) attempted.clear();
  attempted.add(emailId);
  return true;
}

// Sentinel stored in `emails.calendar_ics` meaning "inspected for a calendar
// invite, found none" — so a non-invite email is checked once, never refetched.
// A real invite stores its ICS text; null means "not yet checked".
const CALENDAR_CHECKED_NONE = '';

/**
 * Rewrite a meeting-invitation ICS into a PLAIN personal event for "Add to
 * calendar", so the OS calendar adds it directly (like Google) instead of
 * prompting Accept/Maybe/Decline.
 *
 * Three things make macOS Calendar treat this as an RSVP invitation (and NOT a
 * plain event), so we neutralize all three:
 *  1. METHOD:REQUEST — an invitation awaiting a reply. → set METHOD:PUBLISH.
 *  2. The user appearing in the ATTENDEE list ("an invite to ME"). This forces
 *     the Accept/Maybe/Decline prompt even with METHOD:PUBLISH. → drop the
 *     ORGANIZER and ATTENDEE properties, leaving a plain event (SUMMARY, times,
 *     location, description, UID) that imports silently.
 *  3. The UID matching an invitation Calendar ALREADY holds. Calendar keys
 *     events by UID and merges by it — so if you'd previously declined this
 *     invite, re-importing under the same UID just re-shows that greyed/declined
 *     event ("nothing was added"). → give the plain copy a distinct, STABLE UID
 *     (fixed prefix) so it lands as a fresh event, yet re-adds map to the same
 *     copy (no duplicates).
 *
 * Uses ical.js (isomorphic, already a dep) to parse → mutate → re-serialize,
 * rather than line regex + manual iCalendar unfolding: property removal is a
 * one-liner on the parsed tree, and toString() re-emits spec-correct CRLF-folded
 * output. Falls back to the original text if the ICS can't be parsed (so the OS
 * still gets something rather than nothing).
 */
function toPlainEventIcs(ics: string): string {
  try {
    const comp = new ICAL.Component(ICAL.parse(ics));
    // 1. Published event, not an RSVP request.
    comp.updatePropertyWithValue('method', 'PUBLISH');
    for (const vevent of comp.getAllSubcomponents('vevent')) {
      // 2. Drop the invitation participants so Calendar doesn't treat this as
      //    "an invite to me" and force the Accept/Maybe/Decline prompt.
      vevent.removeAllProperties('attendee');
      vevent.removeAllProperties('organizer');
      // 3. Distinct, STABLE uid so it never merges into a declined invitation
      //    Calendar already holds under the original uid (yet re-adds map to the
      //    same copy — no duplicates).
      const uidProp = vevent.getFirstProperty('uid');
      const uid = uidProp?.getFirstValue();
      if (uidProp && typeof uid === 'string' && !uid.startsWith('sarvinbox-')) {
        uidProp.setValue(`sarvinbox-${uid}`);
      }
    }
    return comp.toString();
  } catch {
    // Unparseable ICS — hand the original to the OS rather than nothing.
    return ics;
  }
}

// Reject a single attachment larger than this before writing it to disk. Guards
// against a malicious/oversized attachment exhausting disk (the 500 MB cache cap
// below only prunes AFTER the fact). Most providers cap sending well under this.
/**
 * The virtual lists that head themselves with an "of N", and the storage
 * counter behind each. One map so the IPC, its callers and the storage can't
 * drift on which count belongs to which view.
 */
const VIRTUAL_FOLDER_COUNTERS = {
  all: 'getAllCount',
  starred: 'getStarredCount',
  important: 'getImportantCount',
  snoozed: 'getSnoozedCount',
} as const;

type VirtualFolderCountKey = keyof typeof VIRTUAL_FOLDER_COUNTERS;

/**
 * Parse search operators from query string
 */
function parseSearchOperators(query: string): {
  from?: string;
  to?: string;
  subject?: string;
  hasAttachments?: boolean;
  isUnread?: boolean;
  isFlagged?: boolean;
  folderIds?: string[];
  tags?: string[];
  dateFrom?: number;
  dateTo?: number;
  sizeMin?: number;
  sizeMax?: number;
  doesntHave?: string;
  textQuery: string;
} {
  const result: ReturnType<typeof parseSearchOperators> = { textQuery: '' };
  let remaining = query;

  // Parse from:
  const fromMatch = remaining.match(/from:(?:"([^"]+)"|(\S+))/i);
  if (fromMatch) {
    result.from = fromMatch[1] || fromMatch[2];
    remaining = remaining.replace(fromMatch[0], '');
  }

  // Parse to:
  const toMatch = remaining.match(/to:(?:"([^"]+)"|(\S+))/i);
  if (toMatch) {
    result.to = toMatch[1] || toMatch[2];
    remaining = remaining.replace(toMatch[0], '');
  }

  // Parse subject:
  const subjectMatch = remaining.match(/subject:(?:"([^"]+)"|(\S+))/i);
  if (subjectMatch) {
    result.subject = subjectMatch[1] || subjectMatch[2];
    remaining = remaining.replace(subjectMatch[0], '');
  }

  // Parse has:attachment
  if (/has:attachment/i.test(remaining)) {
    result.hasAttachments = true;
    remaining = remaining.replace(/has:attachment/gi, '');
  }

  // Parse is:unread / is:read
  if (/is:unread/i.test(remaining)) {
    result.isUnread = true;
    remaining = remaining.replace(/is:unread/gi, '');
  }
  if (/is:read/i.test(remaining)) {
    result.isUnread = false;
    remaining = remaining.replace(/is:read/gi, '');
  }

  // Parse is:starred / is:flagged
  if (/is:starred/i.test(remaining) || /is:flagged/i.test(remaining)) {
    result.isFlagged = true;
    remaining = remaining.replace(/is:starred/gi, '').replace(/is:flagged/gi, '');
  }

  // Parse in:/label: (folder filter)
  const labelMatch = remaining.match(/(?:in:|label:)(?:"([^"]+)"|(\S+))/i);
  if (labelMatch) {
    const label = (labelMatch[1] || labelMatch[2]).toLowerCase();
    if (label === 'inbox') {
      result.folderIds = ['INBOX'];
    } else if (label === 'sent') {
      result.folderIds = ['Sent', '[Gmail]/Sent Mail', 'Sent Items'];
    } else if (label === 'starred') {
      result.isFlagged = true;
    } else if (label === 'unread') {
      result.isUnread = true;
    }
    remaining = remaining.replace(labelMatch[0], '');
  }

  // Parse tag: — arbitrary tag names (`tag:vip`, `tag:receipt`). ALL occurrences
  // are collected, not just the first, because two tags AND in the SQL layer and
  // stopping at one would silently widen the search.
  //
  // Case is preserved: tag matching is a literal `instr` on the stored string,
  // and a Gmail label carried into tags keeps its own case.
  const tags: string[] = [];
  remaining = remaining.replace(/tag:(?:"([^"]+)"|(\S+))/gi, (_match, quoted, bare) => {
    const tag = (quoted || bare || '').trim();
    if (tag) tags.push(tag);
    return '';
  });
  if (tags.length > 0) result.tags = tags;

  // Parse after:/before: (date filters)
  const afterMatch = remaining.match(/after:(\d{4}-\d{2}-\d{2})/i);
  if (afterMatch) {
    result.dateFrom = Math.floor(new Date(afterMatch[1]).getTime() / 1000);
    remaining = remaining.replace(afterMatch[0], '');
  }

  const beforeMatch = remaining.match(/before:(\d{4}-\d{2}-\d{2})/i);
  if (beforeMatch) {
    result.dateTo = Math.floor(new Date(beforeMatch[1]).getTime() / 1000);
    remaining = remaining.replace(beforeMatch[0], '');
  }

  // Parse larger:/smaller: (size filters)
  const largerMatch = remaining.match(/larger:(\d+)([mk]?)/i);
  if (largerMatch) {
    let bytes = parseInt(largerMatch[1]);
    const unit = largerMatch[2]?.toLowerCase();
    if (unit === 'm') bytes *= 1024 * 1024;
    else if (unit === 'k') bytes *= 1024;
    result.sizeMin = bytes;
    remaining = remaining.replace(largerMatch[0], '');
  }

  const smallerMatch = remaining.match(/smaller:(\d+)([mk]?)/i);
  if (smallerMatch) {
    let bytes = parseInt(smallerMatch[1]);
    const unit = smallerMatch[2]?.toLowerCase();
    if (unit === 'm') bytes *= 1024 * 1024;
    else if (unit === 'k') bytes *= 1024;
    result.sizeMax = bytes;
    remaining = remaining.replace(smallerMatch[0], '');
  }

  // Parse negated terms (-word) as doesntHave
  const negatedTerms: string[] = [];
  remaining = remaining.replace(/-(\S+)/g, (_match, word) => {
    negatedTerms.push(word);
    return '';
  });
  if (negatedTerms.length > 0) {
    (result as any).doesntHave = negatedTerms.join(' ');
  }

  result.textQuery = remaining.replace(/\s+/g, ' ').trim();

  return result;
}

/**
 * Shared core for user-initiated Move / Copy to an ARBITRARY folder (the toolbar
 * and bulk-bar pickers). Single source of truth so move and copy — and their
 * single vs bulk callers — can't drift apart on the delicate tag/UID handling.
 *
 * - MOVE removes the source-folder tag and repoints `folderId` to the destination.
 * - COPY leaves the source untouched and just ADDS the destination tag, so the
 *   message ends up in BOTH folders (on Gmail this is "also apply this label").
 *
 * The change is stored for the server first, then made here (instant UI), then
 * sent; this resolves once it is made here. Caller is responsible for recounting
 * folders once at the end.
 */
async function placeEmailInFolder(
  storage: ReturnType<typeof requireStorage>,
  syncEngine: ReturnType<typeof getSyncEngine>,
  email: any,
  sourceFolder: any,
  destFolder: any,
  mode: 'move' | 'copy',
): Promise<void> {
  const own = email.tags || '||';
  const tags = addTag(mode === 'move' && sourceFolder?.path ? removeTag(own, sourceFolder.path) : own, destFolder.path);
  const patch: any = { tags };
  if (mode === 'move') patch.folderId = destFolder.id; // copy KEEPS the source placement
  if (sourceFolder && !(email.uid > 0)) {
    await placeUnnumbered(storage, syncEngine, email, sourceFolder, destFolder, mode, patch);
    return;
  }
  const file = () => storage.updateEmail(email.id, patch);
  if (!sourceFolder) return file();
  const queue = (syncEngine as any)?.operationQueue as Pick<OperationQueue, 'move' | 'copy'> | undefined;
  if (!queue) throw new UserFacingError(CHANGE_NOT_STORED_MESSAGE);
  // Whatever the connection state: the queue stores the change and replays it on
  // reconnect. The row's id goes with it, and with that its Message-ID: a number
  // that has become another message's by the time the change runs is not used.
  await fileThenSend((hooks) => queue[mode](sourceFolder.path, email.uid, destFolder.path, email.id, hooks), file);
}

/**
 * Move or copy a row that has no number in its folder: most often an earlier
 * move or delete of it still waits for the server, so it is not there yet
 * either. The change is queued by Message-ID, behind the one that waits, and
 * finds the message once that one has run. It used to be answered as done with
 * nothing queued: mail taken back out of Trash was in Trash again after the
 * next connect.
 */
async function placeUnnumbered(
  storage: ReturnType<typeof requireStorage>,
  syncEngine: ReturnType<typeof getSyncEngine>,
  email: any,
  sourceFolder: any,
  destFolder: any,
  mode: 'move' | 'copy',
  patch: Partial<EmailRecord>,
): Promise<void> {
  const file = () => storage.updateEmail(email.id, patch);
  if (!hasServerIdentity(email)) {
    // Only this copy exists — unless a move of it, by its old number, waits:
    // then nothing could find it again afterwards.
    if (await waitsForServer(storage, email)) throw new UserFacingError(STILL_MOVING_MESSAGE);
    await file();
    return;
  }
  const queue = heldQueueOf(syncEngine);
  if (!queue) throw new UserFacingError(CHANGE_NOT_STORED_MESSAGE);
  await storeThenFile(queue, {
    type: mode, folderPath: sourceFolder.path, uid: 0, emailId: email.id, messageId: email.messageId, data: { destPath: destFolder.path },
  }, file);
}

/** The bulk actions that only change one flag: its tag, its direction, and what they are called elsewhere. */
const FLAG_ACTIONS = {
  markRead: { tag: 'read', on: true, learnAs: 'read', queue: 'bulkMarkAsRead' },
  markUnread: { tag: 'read', on: false, learnAs: 'unread', queue: 'bulkMarkAsUnread' },
  star: { tag: 'starred', on: true, learnAs: 'star', queue: 'bulkStar' },
  unstar: { tag: 'starred', on: false, learnAs: 'unstar', queue: 'bulkUnstar' },
} as const;

/** Resolve + validate an email and a destination folder, then place it (move/copy). */
/**
 * Move or copy one message, local row and server both.
 *
 * Exported so the extension mail backend runs the SAME move an IPC-driven move
 * runs: the folder tag rewrite, the Gmail label semantics and the queued IMAP
 * operation are non-obvious enough that a second implementation would be a
 * second set of bugs.
 */
export async function moveOrCopyOne(
  storage: ReturnType<typeof requireStorage>,
  syncEngine: ReturnType<typeof getSyncEngine>,
  emailId: string,
  destinationFolderId: string,
  mode: 'move' | 'copy',
): Promise<{ ok: true } | { ok: false; error: string }> {
  const email = await storage.getEmail(emailId);
  if (!email) return { ok: false, error: 'Email not found' };
  const destFolder = await storage.getFolder(destinationFolderId);
  if (!destFolder) return { ok: false, error: 'Destination folder not found' };
  const sourceFolder = await storage.getFolder(email.folderId);
  if (mode === 'move' && email.folderId === destFolder.id) return { ok: true }; // it is there already
  const queue = heldQueueOf(syncEngine);
  if (queue && sourceFolder && isPermanentDeleteSource(sourceFolder)) await withdrawDeleteForever(storage, queue, email, sourceFolder.path);
  await placeEmailInFolder(storage, syncEngine, email, sourceFolder, destFolder, mode);
  if (mode === 'move' && classifyFolder(destFolder) === 'inbox') await keepInInbox(storage, [emailId]);
  return { ok: true };
}

type RestorableEmail = Pick<EmailRecord, 'tags' | 'fromAddress' | 'toAddress' | 'ccAddress' | 'authStatus' | 'originIp' | 'spamScore'>;
type FilingFolder = { id: string; path: string };

/**
 * Which folder an email out of Trash belongs in: a draft in Drafts, mail this
 * account sent in Sent, everything else (and what has no such folder) in the
 * Inbox. Anyone can write the user's address into a From line, so that alone
 * is not "sent": a received copy carries the mail server's sender check, or a
 * spam score (mail stored from Sent has none) together with the machine it came
 * from or the user's own address as its recipient (a scanner in the office that
 * sends as the user). The score alone says nothing: sent mail gets one as well
 * when it is first read in Trash.
 */
async function restoreTargetFinder(
  storage: ReturnType<typeof requireStorage>, inbox: FilingFolder,
): Promise<(email: RestorableEmail) => FilingFolder> {
  const [drafts, sent] = await Promise.all([resolveStandardFolder(storage as any, 'drafts'), resolveStandardFolder(storage as any, 'sent')]);
  const me = resolveAccountIdentity(storage);
  const own = new Set([me.email, ...(me.sendAs ?? [])].filter(Boolean).map((address) => address.toLowerCase()));
  const isOwn = (address: string) => own.has(address.toLowerCase());
  return (email) => {
    if (hasTag(email.tags || '||', 'draft')) return drafts ?? inbox;
    const isToOwn = () => addressTokens(`${email.toAddress || ''} ${email.ccAddress || ''}`).some(isOwn);
    const received = hasAuthenticationVerdict(email.authStatus) || (email.spamScore != null && (!!email.originIp || isToOwn()));
    const sentHere = !received && isOwn(email.fromAddress || '');
    return (sentHere && sent) || inbox;
  };
}

/**
 * Restore only rows that actually belong to Trash. Folder lists are tag-based,
 * while `folderId` names just one primary copy; a Gmail message can have a
 * primary All Mail UID and a secondary Trash membership. In that case moving
 * from `folderId` leaves the Trash tag behind (which hides it from Inbox) and
 * sends the server the wrong source mailbox/UID.
 *
 * Resolve the UID in the tagged Trash mailbox before changing local state. A
 * secondary Trash UID cannot be inferred from the primary folder's UID while
 * offline, so leave that row in place and report it as a failure for retry.
 */
export async function restoreEmailsFromTrash(
  storage: ReturnType<typeof requireStorage>,
  syncEngine: ReturnType<typeof getSyncEngine>,
  emailIds: string[],
): Promise<{ restoredIds: string[]; failedIds: string[] }> {
  const folders = await storage.getFolders();
  const inbox = folders.find((f: any) => f.path === 'INBOX') ?? findFolderByType(folders as any, 'inbox');
  if (!inbox) return { restoredIds: [], failedIds: [...emailIds] };

  const targetOf = await restoreTargetFinder(storage, inbox as FilingFolder);
  const trashFolders = folders.filter((f: any) => isTrashFolder(f));
  const restoredIds: string[] = [];
  const failedIds: string[] = [];

  for (const id of [...new Set(emailIds)]) {
    try {
      const email = await storage.getEmail(id);
      const trash = email && trashFolders.find((f: any) => hasTag(email.tags || '||', f.path));
      if (!email || !trash) {
        failedIds.push(id);
        continue;
      }

      const primaryIsTrash = email.folderId === trash.id;
      const queue = heldQueueOf(syncEngine);
      if (primaryIsTrash && queue) await withdrawDeleteForever(storage, queue, email, trash.path);
      let trashUid: number | null = null;
      // A Message-ID SEARCH is necessary when Trash is secondary: its UID is
      // in a different mailbox from `email.uid`. It also corrects a stale
      // primary Trash UID after an earlier server-side move.
      const canBeFound = isFindableId(email.messageId);
      if (syncEngine?.isConnected() && canBeFound) {
        const pool = (syncEngine as any).connectionPool;
        if (pool) {
          const { client, release } = await pool.acquire();
          try {
            const uids = await withFolderSelected<number[]>(client, trash.path, async () =>
              (await uidsByStoredId(client, storage, trash.path, [email.messageId])).get(messageIdKey(email.messageId)) ?? []);
            trashUid = (primaryIsTrash ? uids.find((uid) => uid === email.uid) : undefined) ?? uids[0] ?? null;
          } finally {
            release();
          }
        } else {
          trashUid = await syncEngine.fetchUidByMessageId(trash.path, email.messageId);
        }
      } else if (primaryIsTrash && typeof email.uid === 'number' && email.uid > 0) {
        trashUid = email.uid;
      }

      const target = targetOf(email);
      const restoredRow = { folderId: target.id, tags: addTag(removeTag(email.tags || '||', trash.path), target.path), uid: null };
      // The delete itself still waits in the queue: the restore goes behind it,
      // and finds the message in Trash by its Message-ID.
      if (trashUid == null && primaryIsTrash && !(email.uid > 0) && canBeFound && queue && await waitsForServer(storage, email)) {
        await storeThenFile(queue, {
          type: 'move', folderPath: trash.path, uid: 0, emailId: id, messageId: email.messageId, data: { destPath: target.path },
        }, () => storage.updateEmail(id, restoredRow as any));
        restoredIds.push(id);
        continue;
      }

      // A primary UID from All Mail/Inbox must never be used as a Trash UID.
      // If a connected SEARCH says the server copy is absent, do not report a
      // successful restore while leaving it in Trash on the server.
      // A local-only restore of a row without a Trash number would leave the
      // server copy there. Wait until it is addressable.
      if (trashUid == null || !syncEngine) {
        failedIds.push(id);
        continue;
      }

      // By the row's id the queue gives it the number it has in its new folder: a
      // Trash UID can collide with unrelated mail there. A refused restore leaves
      // the email in Trash, here as on the server.
      const outcome = await refileGroup(storage as unknown as RefileStorage,
        [{ id, uid: trashUid, folderId: trash.id, folderPath: trash.path, email }], target,
        ([uid], _ids, hooks) => syncEngine.move(trash.path, uid, target.path, id, hooks));
      if (outcome === 'failed') {
        failedIds.push(id);
        continue;
      }
      restoredIds.push(id);
    } catch (error) {
      logger.error(`[Main] Restore from Trash failed for ${id}:`, errorDiagnostic(error));
      failedIds.push(id);
    }
  }

  if (restoredIds.length > 0) {
    await keepInInbox(storage, restoredIds);
    try { await storage.recalculateFolderCounts(); }
    catch (error) { logger.error('[Main] Restore folder recount failed:', errorDiagnostic(error)); }
  }
  return { restoredIds, failedIds };
}

/** The account has no folder the action could file the mail in. Nothing was changed. */
export const NO_ARCHIVE_FOLDER_MESSAGE =
  'This account has no Archive folder, so nothing was archived. Create a folder named Archive, for example in your webmail, and try again.';

/** The mail server said no to a change, and the change was taken back here. */
export const CHANGE_REFUSED_MESSAGE = 'The mail server did not accept this change.';

/** A move to Trash of mail that is there already (the window's list was out of date). */
export const ALREADY_IN_TRASH_MESSAGE = 'This email is already in Trash. Open Trash to delete it forever.';

/** Recount after an action. Awaited, so the window's follow-up loadFolders()
 *  reads fresh counts; a recount hiccup never fails the action itself. */
async function recountFolders(storage: ReturnType<typeof requireStorage>): Promise<void> {
  try {
    await storage.recalculateFolderCounts();
  } catch (err) {
    logger.error('[email-handlers] recalculateFolderCounts failed:', errorDiagnostic(err));
  }
}

/**
 * Tell the window which rows of a request stand in their new folder. A slow
 * server follows much later, and the next page can be read here meanwhile. This
 * is no answer: rows the server refuses come back.
 */
function tellPlaced(event: IpcMainInvokeEvent | undefined, progress: { requestId?: string; action: string; accountId?: string; emailIds: string[] }): void {
  if (!progress.requestId || !event?.sender || progress.emailIds.length === 0) return;
  try {
    event.sender.send('emails:bulkActionProgress', progress);
  } catch (error) {
    // Closing the renderer must not turn a successful local placement into a
    // failed mail operation.
    logger.warn('[Main] Bulk action progress delivery failed:', errorDiagnostic(error));
  }
}

/** An account's operation queue, as the held changes use it. */
const heldQueueOf = (syncEngine: ReturnType<typeof getSyncEngine>): HeldChangeQueue | null =>
  (syncEngine as unknown as { operationQueue?: HeldChangeQueue } | null)?.operationQueue ?? null;

/**
 * Move one stored email to Trash, with Undo: the server move is written to the
 * account's durable queue first (held for the Undo time, see
 * held-mail-change.ts), then the row is re-filed, so the delete survives a quit
 * a second later and works offline. A delete that cannot be written down
 * changes nothing. The action is recorded for learning once the Undo time is
 * over. emails:moveToTrash runs it, and so does emails:delete for a confirmed
 * "delete forever" of a row whose own folder is not Trash (a thread sibling
 * shown in the Trash view, a Gmail row tagged Trash before its folder was
 * re-pointed) — the same outcome the bulk path gives that row.
 */
async function moveEmailToTrash(
  storage: ReturnType<typeof requireStorage>,
  syncEngine: ReturnType<typeof getSyncEngine>,
  email: NonNullable<Awaited<ReturnType<ReturnType<typeof requireStorage>['getEmail']>>>,
): Promise<{ success: true; undoId?: string } | { success: false; error: string }> {
  // Find trash folder (exact classification, not a path substring) — through
  // the shared resolver, so a server publishing two names for one Trash
  // files the message under the one the app actually shows.
  const trashFolder = await resolveStandardFolder(storage as any, 'trash') as any;

  if (!trashFolder) {
    return { success: false, error: 'Trash folder not found' };
  }
  if (email.folderId === trashFolder.id) return { success: false, error: ALREADY_IN_TRASH_MESSAGE };

  const sourceFolder = await storage.getFolder(email.folderId);
  const place = previousPlace(email, sourceFolder, trashFolder.path);
  const queue = heldQueueOf(syncEngine);
  const tags = addTag(sourceFolder ? removeTag(email.tags || '||', sourceFolder.path) : email.tags || '||', trashFolder.path);
  const file = () => storage.updateEmail(email.id, { folderId: trashFolder.id, tags });
  let operation: HeldOperation | null = null;
  let operationId: number | null = null;
  if (sourceFolder && hasServerIdentity(email)) {
    if (!queue) return { success: false, error: CHANGE_NOT_STORED_MESSAGE };
    const uid = email.uid > 0 ? email.uid : 0;
    operation = {
      type: 'moveToTrash', folderPath: sourceFolder.path, uid, emailId: email.id, messageId: email.messageId,
      // Which row gets the number the mail has in Trash.
      ...(uid ? { data: { emailIdsByUid: { [uid]: email.id } } } : {}),
    };
    // Shown as deleted only when stored, and stored only when shown as deleted.
    operationId = await storeThenFile(queue, operation, file);
  } else {
    await file();
  }
  await recountFolders(storage);

  const undoId = rememberHeldChange({
    storage, queue,
    filedIn: { id: trashFolder.id, path: trashFolder.path },
    rows: [{ ...place, operationId, operation }],
    settle: async () => {
      await logUserAction(email.id, 'delete', {
        threadId: email.threadId, senderAddress: email.fromAddress,
        actionValue: JSON.stringify({ destination: trashFolder.path }),
      }, storage);
    },
  });
  return { success: true, undoId };
}

/** A sealed cache entry's plaintext, for a read that can be cancelled. */
async function readCachedAttachmentFor(source: string, signal: AbortSignal, maxBytes?: number): Promise<Buffer> {
  signal.throwIfAborted();
  const content = await readCachedAttachment(source, maxBytes);
  if (signal.aborted) {
    content.fill(0);
    signal.throwIfAborted();
  }
  return content;
}

/** The replies a delete could not take along yet: see late-sent-copies.ts. */
const lateSentCopies = new LateSentCopies({
  resolve: (accountId: string) => resolveNamedOrActiveAccountTarget(accountId),
  moveToTrash: moveEmailToTrash,
  onMoved: (accountId, folderPath) => { sendToWindow('folders:updated', { accountId, folderPath }); },
});

export function registerEmailHandlers(): void {
  const requireDownloadCaller = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new UserFacingError('Attachment downloads must be requested from Sarv Inbox.');
    }
  };
  const savedFiles = new AttachmentSavedFiles({
    downloadsDirectory: () => app.getPath('downloads'),
    openPath: filePath => shell.openPath(filePath),
    revealPath: filePath => shell.showItemInFolder(filePath),
  });
  const downloadDependencies = {
    scanners: scannersInUse,
    checkSetup: (extensionId, accountId) => getAntivirusScanService().getAttachmentSetupRequirement(extensionId, accountId),
    confirmUnscanned: confirmUnscannedAttachment,
    scan: (extensionId, messageId, accountId, filename, options) =>
      getAntivirusScanService().scanAttachmentForDownload(extensionId, messageId, accountId, filename, options),
    openSetup: extensionId => getAntivirusScanService().openSetup(extensionId),
    resolveLegacy: async (emailId, filename, accountId) =>
      (await resolveAttachmentFile({ emailId, filename, accountId })).filePath,
    chooseSavePath: async filename => {
      const window = getMainWindow();
      const options: Electron.SaveDialogOptions = {
        // The name a save starts from, cleaned and cut as every file written
        // from an attachment is (safeAttachmentFilename): never its extension.
        defaultPath: safeAttachmentFilename(filename),
        filters: [{ name: 'All Files', extensions: ['*'] }],
      };
      const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    writeContent: writeProtectedAttachment,
    // The cache is sealed (attachment-cache.ts): every read decrypts. This one
    // is only the warning-approved unscanned save, a bounded snapshot.
    readLegacy: (source, signal) => readCachedAttachmentFor(source, signal, MAX_ATTACHMENT_BYTES),
    copyLegacy: async (source, destination) => {
      const content = await readCachedAttachment(source);
      try {
        await writeProtectedAttachment(destination, content, new AbortController().signal, async () => {});
      } finally {
        content.fill(0);
      }
    },
    progress: (requestId, phase, bytes) => getMainWindow()?.webContents.send('emails:attachmentDownloadProgress', { requestId, phase, ...bytes }),
  } satisfies import('../services/attachment-download-protection').AttachmentDownloadDependencies;
  const downloads = new AttachmentDownloadProtection(downloadDependencies);
  const automaticDownloads = new AttachmentDownloadProtection({
    ...downloadDependencies,
    chooseSavePath: filename => savedFiles.chooseDownloadPath(filename),
    releaseSavePath: filePath => savedFiles.releaseDownloadPath(filePath),
    writeContent: (destination, content, signal, beforeCommit) => writeProtectedAttachment(destination, content, signal, beforeCommit, true),
    copyLegacy: async (source, destination) => {
      const content = await readCachedAttachment(source);
      try { await writeProtectedAttachment(destination, content, new AbortController().signal, async () => {}, true); }
      finally { content.fill(0); }
    },
  }, downloads.operations);
  setAttachmentOperationProtection(downloads.operations);
  const previews = new AttachmentPreviewProtection({
    operations: downloads.operations,
    resolveLegacy: async (emailId, filename, accountId) =>
      (await resolveAttachmentFile({ emailId, filename, accountId })).filePath,
    readLegacy: (source, signal, maxBytes) => readCachedAttachmentFor(source, signal, maxBytes),
    openPath: filePath => shell.openPath(filePath),
    temporaryRoot: () => path.join(app.getPath('userData'), 'attachment-previews'),
  });
  setAttachmentPreviewProtection(previews);
  // The remote-image allowlist lives in image-trust-handlers.ts (per account).

  // Link trust/block rules (per active account) — the security indicator and
  // the phishing banner consult these; the Security page lists and revokes them.
  ipcMain.handle('security:listLinkRules', async () => {
    try { return { success: true, data: await requireStorage().listLinkDomainRules() }; }
    catch (error) { return ipcFailure('security:listLinkRules', error, 'Could not load your link rules.'); }
  });
  ipcMain.handle('security:addLinkRule', async (_event, rule: { senderDomain: string; shownDomain: string; actualDomain: string; verdict: 'trust' | 'block' }) => {
    try {
      if (rule?.verdict !== 'trust' && rule?.verdict !== 'block') return { success: false, error: 'verdict must be trust or block' };
      await requireStorage().addLinkDomainRule(rule);
      return { success: true };
    } catch (error) { return ipcFailure('security:addLinkRule', error, 'Could not save the link rule.'); }
  });
  // Auth-header backfill: progress for the Security page, and a manual kick.
  ipcMain.handle('security:getHeaderBackfillState', async () => {
    try { return { success: true, data: getHeaderBackfillState() }; }
    catch (error) { return ipcFailure('security:getHeaderBackfillState', error, 'Could not read the progress of the sender checks.'); }
  });
  ipcMain.handle('security:kickHeaderBackfill', async () => {
    try { kickHeaderBackfill(); return { success: true, data: getHeaderBackfillState() }; }
    catch (error) { return ipcFailure('security:kickHeaderBackfill', error, 'Could not start the sender checks.'); }
  });
  ipcMain.handle('security:removeLinkRule', async (_event, id: number) => {
    try { await requireStorage().removeLinkDomainRule(Number(id)); return { success: true }; }
    catch (error) { return ipcFailure('security:removeLinkRule', error, 'Could not remove the link rule.'); }
  });

  /**
   * One page of a folder, and how many conversations it holds. The window makes
   * one row of a conversation, so it is what a page is cut by and what "of N"
   * counts: by message, the folder said "1-25 of 5", listed one conversation on
   * two pages, and Older led nowhere.
   */
  ipcMain.handle('emails:list', async (_event, folderId: string, limit = 100, offset = 0) => {
    try {
      const storage = requireStorage();

      const folder = await storage.getFolder(folderId);
      if (!folder) return { success: true, data: [], total: 0 };

      // A provider's Starred mailbox (Gmail's [Gmail]/Starred, a "Flagged" folder)
      // lists the flagged mail. Decided by the folder's role, by the one rule the
      // rest of the app uses (special-use \Flagged, then the known paths, then the
      // folder's own name), never by a substring of its path: "star" anywhere opened
      // "Startups", "Restart" and "Mustard" as Starred instead of their own mail.
      // Server stars reach these rows through the folder sync's syncFlags (\Flagged
      // ⇄ the `starred` tag, with pending local ops left alone), which opening the
      // folder already runs — so no second, hand-rolled star pass belongs here.
      if (isStarredFolder(folder)) {
        const [data, total] = await Promise.all([storage.getStarredEmails({ limit, offset }), storage.getStarredCount()]);
        return { success: true, data, total };
      }

      const { emails, total } = await storage.getFolderConversations(folder.path, { limit, offset });
      return { success: true, data: emails, total };
    } catch (error) {
      return ipcFailure('emails:list', error, 'Could not load the emails in this folder.');
    }
  });

  /**
   * Get email by ID
   */
  ipcMain.handle('emails:get', async (_event, emailId: string, accountId?: string) => {
    try {
      // The account the row is of: All Inboxes shows the mail of every one.
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);

      let email = await storage.getEmail(emailId);

      // Fetch body from IMAP if empty
      if (email && !email.rawBody && syncEngine?.isConnected()) {
        try {
          const folder = await storage.getFolder(email.folderId);
          if (folder && email.uid) {
            await syncEngine.fetchBody(emailId, folder.path, email.uid);
            email = await storage.getEmail(emailId);
          }
        } catch (fetchError) {
          logger.error('[Main] Failed to fetch body from IMAP:', errorDiagnostic(fetchError));
        }
      }

      return { success: true, data: email };
    } catch (error) {
      return ipcFailure('emails:get', error, 'Could not load this email.');
    }
  });

  /**
   * Start a manual body download over the unread backlog.
   *
   * The background prefetch already drains this queue, but at a cadence built
   * for not disturbing anyone — 200 bodies a minute when there is a backlog,
   * and a ten-minute sleep once it thinks it is done. A user looking at
   * "Unread + no body yet: 757" wants those bodies NOW so the AI can work on
   * them, and had no way to say so.
   *
   * `target` is a budget, not a promise: the run stops early if the backlog
   * drains, and a throttled server still backs the scheduler off.
   */
  ipcMain.handle('emails:startBodyDownload', async (_event, target: number) => {
    try {
      const state = startManualBodyDownload(target);
      if (!state.active) {
        // The scheduler is not running — almost always "no account connected
        // yet". Saying so beats a button that silently does nothing.
        return { success: false, error: 'Body download is not available yet — no connected account.' };
      }
      logger.info(`[Bodies] manual download started: target ${state.target}`);
      return { success: true, data: state };
    } catch (error) {
      return ipcFailure('emails:startBodyDownload', error, 'Could not start downloading message bodies.');
    }
  });

  /** Cancel a manual body download. Background prefetch continues as normal. */
  ipcMain.handle('emails:stopBodyDownload', async () => {
    try {
      return { success: true, data: stopManualBodyDownload() };
    } catch (error) {
      return ipcFailure('emails:stopBodyDownload', error, 'Could not stop downloading message bodies.');
    }
  });

  /** Progress of a manual body download, for a renderer that just mounted. */
  ipcMain.handle('emails:getBodyDownloadState', async () => {
    try {
      return { success: true, data: getManualBodyDownloadState() };
    } catch (error) {
      return ipcFailure('emails:getBodyDownloadState', error, 'Could not read the download progress.');
    }
  });

  /**
   * Fetch email body on-demand
   */
  ipcMain.handle('emails:fetchBody', async (_event, emailId: string, accountId?: string) => {
    // Every failure answer is a fixed sentence plus the flags the window decides
    // from (`retryable`, `maybeGone`; body-fetch-answer.ts), never the error's
    // words — the server's reply used to reach the window this way.
    try {
      // User is actively opening/reading this email — pause background body
      // prefetch briefly so its download gets IMAP connection priority.
      deferBodyPrefetch();

      // Unified view: read/fetch from the email's own account (DB + engine).
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);

      const email = await storage.getEmail(emailId);
      if (!email) {
        return { success: false, error: 'Email not found', maybeGone: true };
      }

      // Reparse incomplete attachment metadata and legacy local Sent mirrors
      // even when their body is cached and their old attachment flag is false.
      const needsAttachmentMeta = needsAttachmentMetadata(email);

      // A stored body still carrying `cid:` references was parsed before cid
      // resolution existed, or by a mailparser that declined the part (see
      // cid-images.ts). The raw source is not kept, so the substitution can only
      // happen on a fresh parse — which means a re-fetch is the only repair.
      const repairingCid =
        !!email.rawBody &&
        !needsAttachmentMeta &&
        claimCidRepairAttempt(email.rawBody, emailId, cidRepairAttempts);

      if (email.rawBody && !needsAttachmentMeta && !repairingCid) {
        return { success: true, data: email };
      }

      // When the re-fetch exists ONLY to repair an image, its failure must never
      // take away a body the user already has: fall back to the stored one, with
      // one broken image, rather than an error where the mail used to be.
      const failed = <T extends object>(answer: T) =>
        repairingCid ? { success: true, data: email } : answer;

      if (!syncEngine || !syncEngine.isConnected()) {
        return failed({ success: false, error: 'Not connected to IMAP' });
      }

      const folder = await storage.getFolder(email.folderId);
      if (!folder) {
        return failed({ success: false, error: 'Cannot determine folder/UID' });
      }
      // No UID yet: a local-first move (the spam filter or a rule at ingest, or a
      // user move) repointed the row and cleared its UID, and the destination
      // folder's next sync stamps the new one. That is "ask again later", not a
      // verdict — answering with a plain failure parked the mail in the
      // renderer's failedBodies, so opening it showed "Unable to load email
      // content" until restart.
      // A local Sent mirror can resolve its own exact Message-ID in Sent via
      // the core fetcher, so it need not wait for a sync to discover its UID.
      if (!email.uid && !isLocalSentMirror(email)) {
        return failed({ success: false, error: BODY_AWAITING_UID_MESSAGE, retryable: true });
      }

      const fetchResult = await syncEngine.fetchBody(emailId, folder.path, email.uid || 0);
      if (fetchResult === null) {
        // Not `maybeGone`: a null result could be a transient fetch issue, not
        // necessarily a deletion, and a gone hint asks the folder sync to
        // reconcile the row.
        return failed({ success: false, error: 'Body fetch returned empty result' });
      }

      const updatedEmail = await storage.getEmail(emailId);
      return { success: true, data: updatedEmail };
    } catch (error) {
      const flags = bodyFetchFailureFlags(error);
      // A deferral is "ask again", not a failure: no line here. It repeats for
      // every opened email while a folder cools down, and the engine logs its
      // own deferrals where they start.
      if (flags.retryable) return ipcFailureAnswer(error, BODY_FETCH_FAILED_MESSAGE, flags);
      return ipcFailure('emails:fetchBody', error, BODY_FETCH_FAILED_MESSAGE, flags);
    }
  });

  /**
   * Fetch bodies for multiple emails in batch
   * Fires all fetches concurrently and sends progressive IPC updates
   */
  // `accountId`: whose mail it is, for the rows of All Inboxes. Another account's
  // ids are in no other database, so without it their bodies never came.
  ipcMain.handle('emails:fetchBodiesBatch', async (_event, emailIds: string[], accountId?: string) => {
    try {
      const { storage, syncEngine } = accountId
        ? await resolveNamedOrActiveAccountTarget(accountId)
        : { storage: requireStorage(), syncEngine: requireSyncEngine() };
      const mainWindow = getMainWindow();

      if (!syncEngine?.isConnected()) {
        return { success: false, error: 'Not connected to IMAP' };
      }

      // When the connection drops mid-batch (a reconnect during a heavy sync),
      // EVERY in-flight fetchBody rejects at the same instant. Without a guard
      // that produced hundreds of identical ERROR lines and swallowed the reason.
      // Once we see a connection-level failure, short-circuit the rest of the
      // batch (they'd all fail too) and surface ONE aggregated reason. The
      // skipped bodies stay header-only and are re-fetched lazily on open.
      // The connection test is core's, minus a timeout: one slow body's
      // deadline says nothing about the socket, and must not skip the rest.
      // Each failure is kept as its cause (a code or class), never its message,
      // which can quote the server's reply.
      let connectionLost = false;
      const failures: string[] = [];
      const isDeadConnection = (err: unknown): boolean => isConnectionError(err) && !isNetworkTimeoutError(err);

      // Prepare all fetch promises concurrently
      const fetchPromises = emailIds.map(async (emailId) => {
        try {
          if (connectionLost) return null;
          const email = await storage.getEmail(emailId);
          if (!email) return null;
          if (email.rawBody) {
            // Stored by the background download meanwhile: the row that asks has no text yet.
            mainWindow?.webContents.send('body:fetched', { id: email.id, ...bodyFieldsOf(email), ...fileFieldsOf(email) });
            return email;
          }

          const folder = await storage.getFolder(email.folderId);
          if (!folder || !email.uid) return null;

          if (connectionLost) return null;
          // fetchBody resolves with the parsed body fields; reuse them instead
          // of re-reading the full row from the DB right after persisting it.
          // Queue-aware deadline (see `fetchBodyQueued`): this is a BATCH, so a
          // flat timeout from enqueue expires the tail while the head downloads
          // — every thread open past the first few bodies logged "N/N failed:
          // Timeout" on a slow server even though the fetches were fine.
          const fetchResult = await fetchBodyQueued(syncEngine, emailId, folder.path, email.uid);
          if (!fetchResult) return null;

          const updatedEmail = {
            ...email,
            ...bodyFieldsOf(fetchResult),
            ...fetchResult.files,
          };

          // Send progressive update to renderer immediately
          if (mainWindow) {
            mainWindow.webContents.send('body:fetched', updatedEmail);
          }

          return updatedEmail;
        } catch (err) {
          if (isDeadConnection(err)) connectionLost = true;
          failures.push(failureCause(err));
          return null;
        }
      });

      // Wait for all to settle. The renderer applies bodies from the streamed
      // `body:fetched` events above — it only reads `.length` off this reply —
      // so return ids/count instead of re-serializing every full HTML body a
      // second time.
      const results = await Promise.allSettled(fetchPromises);
      // One aggregated line per batch instead of N per-item ERRORs. A connection
      // drop mid-download is transient (a reconnect follows), so it's a WARN, not
      // an ERROR — the bodies just load on open.
      if (failures.length > 0) {
        const [firstReason] = failures;
        logger.warn(
          `[Main] fetchBodiesBatch: ${failures.length}/${emailIds.length} body fetch(es) failed` +
          `${connectionLost ? ' (connection lost mid-batch — remaining skipped, will load on open)' : ''}: ${firstReason}`
        );
      }
      const fetchedIds = results
        .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled' && r.value !== null)
        .map(r => r.value.id);

      return { success: true, data: fetchedIds };
    } catch (error) {
      return ipcFailure('emails:fetchBodiesBatch', error, 'Could not download these messages.');
    }
  });

  /**
   * Download bodies for latest N emails that are missing bodies (background, latest first)
   */
  ipcMain.handle('emails:downloadBodies', async (_event, limit: number = 500, opts?: { unreadOnly?: boolean }) => {
    try {
      const storage = requireStorage();
      const syncEngine = requireSyncEngine();
      const mainWindow = getMainWindow();

      if (!syncEngine.isConnected()) {
        return { success: false, error: 'Not connected to IMAP' };
      }

      const unreadOnly = opts?.unreadOnly === true;
      const ids = unreadOnly
        ? (storage as any).getUnreadEmailIdsWithoutBody(limit)
        : storage.getEmailIdsWithoutBody(limit);
      if (ids.length === 0) {
        return { success: true, data: { downloaded: 0 } };
      }

      logger.info(`[Main] Background body download: ${ids.length} emails (limit=${limit})`);

      // Process in batches of 50 to avoid overwhelming IMAP
      const BATCH = 50;
      let downloaded = 0;

      for (let i = 0; i < ids.length; i += BATCH) {
        const batch: string[] = ids.slice(i, i + BATCH);

        const promises = batch.map(async (emailId: string) => {
          try {
            const email = await storage.getEmail(emailId);
            if (!email || email.rawBody) return null;

            const folder = await storage.getFolder(email.folderId);
            if (!folder || !email.uid) return null;

            // Same queue-aware deadline as the batch above — this path submits
            // 50 at a time, so it is the worst offender for enqueue-time clocks.
            const fetchResult = await fetchBodyQueued(syncEngine, emailId, folder.path, email.uid);
            if (!fetchResult) return null;

            // Reuse the freshly-parsed body fields rather than re-reading the
            // full row we just wrote.
            const updated = {
              ...email,
              ...bodyFieldsOf(fetchResult),
              ...fetchResult.files,
            };
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('body:fetched', updated);
            }
            return updated;
          } catch {
            return null;
          }
        });

        const results = await Promise.allSettled(promises);
        downloaded += results.filter(r => r.status === 'fulfilled' && r.value !== null).length;
      }

      logger.info(`[Main] Background body download complete: ${downloaded}/${ids.length}`);
      return { success: true, data: { downloaded } };
    } catch (error) {
      return ipcFailure('emails:downloadBodies', error, 'Could not download message bodies.');
    }
  });

  /**
   * Get thread emails. `openFolderPath`: the folder they are opened from, which
   * counts only when it is this account's Trash or Spam (see getByThread).
   */
  ipcMain.handle('emails:thread', async (_event, threadId: string, accountId?: string, openFolderPath?: string) => {
    try {
      // A citation can open a thread outside the active mailbox. A named
      // account must never fall back to another account with the same IDs.
      if (accountId !== undefined) requireTargetAccountId(accountId);
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      let emails = await (typeof openFolderPath === 'string'
        ? storage.getEmailsByThread(threadId, openFolderPath) : storage.getEmailsByThread(threadId));
      // Older messages may have no thread ID. Source links use their message
      // ID as the conversation key, still resolved inside this same mailbox.
      if (!emails.length) {
        const single = await storage.getEmail(threadId);
        if (single && !single.threadId) emails = [single];
      }
      if (accountId !== undefined) {
        requireTargetAccountId(accountId);
        if ((await resolveNamedOrActiveAccountTarget(accountId)).storage !== storage) throw new UserFacingError('The thread account changed while loading.');
      }
      noteMailOpened(emails.map((email) => email.id));
      return { success: true, data: emails };
    } catch (error) {
      return ipcFailure('emails:thread', error, 'Could not load this conversation.');
    }
  });

  /**
   * Repair broken thread_ids by walking in_reply_to / references chains
   * and falling back to subject + participant + time-window matching
   * (Gmail-style). Pass { dryRun: true } to see the diff without
   * touching data.
   */
  ipcMain.handle('threads:repair', async (_event, options: { dryRun?: boolean } = {}) => {
    try {
      const storage = requireStorage();
      const result = await storage.repairThreading({ dryRun: options.dryRun !== false });
      return { success: true, data: result };
    } catch (error) {
      return ipcFailure('threads:repair', error, 'Could not repair conversation threading.');
    }
  });

  /**
   * Get all emails
   */
  ipcMain.handle('emails:getAll', async (_event, limit = 100, offset = 0) => {
    try {
      const storage = requireStorage();
      const emails = await storage.getAllEmails({ limit, offset });
      return { success: true, data: emails };
    } catch (error) {
      return ipcFailure('emails:getAll', error, 'Could not load your emails.');
    }
  });

  /**
   * Get important emails
   */
  ipcMain.handle('emails:getImportant', async (_event, limit = 100, offset = 0, priorityFirst?: boolean) => {
    try {
      const storage = requireStorage();
      const emails = await storage.getImportantEmails({ limit, offset, priorityFirst: priorityFirst === true });
      return { success: true, data: emails };
    } catch (error) {
      return ipcFailure('emails:getImportant', error, 'Could not load your important emails.');
    }
  });

  /**
   * Get starred emails
   */
  ipcMain.handle('emails:getStarred', async (_event, limit = 100, offset = 0) => {
    try {
      const storage = requireStorage();
      const emails = await storage.getStarredEmails({ limit, offset });
      return { success: true, data: emails };
    } catch (error) {
      return ipcFailure('emails:getStarred', error, 'Could not load your starred emails.');
    }
  });

  /**
   * Get virtual folder counts
   */
  ipcMain.handle('emails:getVirtualFolderCounts', async (_event, keys?: VirtualFolderCountKey[]) => {
    try {
      const storage = requireStorage() as any;
      // COUNT(*) instead of materializing up to 1000 rows each just to read
      // `.length` (which also silently capped the counts at 1000).
      // `all` and `snoozed` are the "of N" denominators for the All Email and
      // Snoozed listings, which otherwise page with no total at all.
      //
      // `keys` narrows the work: each of these is an unindexable instr(tags)
      // scan, and a paginator asking for ONE total must not pay for four. Omit
      // it (the sidebar) to get them all.
      const wanted = keys?.length ? keys : (Object.keys(VIRTUAL_FOLDER_COUNTERS) as VirtualFolderCountKey[]);
      const counted = await Promise.all(
        wanted.map(async (key) => [key, await storage[VIRTUAL_FOLDER_COUNTERS[key]]()] as const),
      );
      return {
        success: true,
        data: Object.fromEntries(counted) as Partial<Record<VirtualFolderCountKey, number>>,
      };
    } catch (error) {
      return ipcFailure('emails:getVirtualFolderCounts', error, 'Could not count the emails in this view.');
    }
  });

  /**
   * Get emails by section filter (per-section independent pagination)
   */
  ipcMain.handle('emails:listBySection', async (_event, filter: string, limit: number, offset: number, folderPath?: string, viewFilter?: any) => {
    try {
      const storage = requireStorage() as any;
      const emails = await storage.getEmailsBySection(filter, { limit, offset, folderPath, viewFilter });
      return { success: true, data: emails };
    } catch (error) {
      return ipcFailure('emails:listBySection', error, 'Could not load this part of your inbox.');
    }
  });

  /**
   * Get counts for multiple section filters
   */
  ipcMain.handle('emails:sectionCounts', async (_event, filters: string[], folderPath?: string, viewFilter?: any) => {
    try {
      const storage = requireStorage() as any;
      const counts = await storage.getSectionCounts(filters, folderPath, viewFilter);
      return { success: true, data: counts };
    } catch (error) {
      return ipcFailure('emails:sectionCounts', error, 'Could not count the emails in your inbox sections.');
    }
  });

  // Thread-grained "of N" total for a plain folder view — matches getByFolder's
  // read-model (thread) pagination. data is null when the read-model isn't ready
  // (getByFolder then paginates by message, so the renderer keeps the legacy
  // message-count total).
  ipcMain.handle('emails:folderThreadCount', async (_event, folderPath?: string, viewFilter?: any) => {
    try {
      const storage = requireStorage() as any;
      const count = await storage.getFolderThreadCount(folderPath, viewFilter);
      return { success: true, data: count };
    } catch (error) {
      return ipcFailure('emails:folderThreadCount', error, 'Could not count the conversations in this folder.');
    }
  });

  /**
   * Search emails
   */
  ipcMain.handle('emails:search', async (_event, query: string) => {
    try {
      const storage = requireStorage();
      const parsed = parseSearchOperators(query);

      const emails = await storage.searchEmails({
        query: parsed.textQuery,
        collapseThreads: true,
        from: parsed.from,
        to: parsed.to,
        subject: parsed.subject,
        hasAttachments: parsed.hasAttachments,
        isUnread: parsed.isUnread,
        isFlagged: parsed.isFlagged,
        dateFrom: parsed.dateFrom,
        dateTo: parsed.dateTo,
        doesntHave: parsed.doesntHave,
        tags: parsed.tags,
        sizeMin: parsed.sizeMin,
        sizeMax: parsed.sizeMax,
        limit: 100,
        offset: 0,
        sortBy: parsed.textQuery ? 'relevance' : 'date',
        sortOrder: 'desc',
      });

      return { success: true, data: emails };
    } catch (error) {
      // A search error is described by its class and code, never its text,
      // which can name the query's words (the renderer retries this same query
      // here right after a failed AI search).
      logger.error('Search emails error:', errorDiagnostic(error));
      return ipcFailureAnswer(error, 'Could not search your emails.');
    }
  });

  /**
   * Server-side search escalation. The renderer searches the LOCAL index first;
   * when that's thin (or the user explicitly asks), it calls here to run an IMAP
   * UID SEARCH on the server and pull the newest missing matches into the local
   * DB — after which the renderer just re-runs its normal local search and the
   * new rows appear. Returns a summary so the UI can report what turned up, and
   * the matches that search has to take on the server's word (`emailIds`, for
   * `SearchQuery.serverMatchIds`): mail matched by a text that is not here.
   *
   * Scoped to one folder (INBOX when none is named): imapflow's SEARCH acts on
   * the selected mailbox. A named folder this account does not have is refused,
   * never searched as INBOX: the renderer's folder id can be stale (a folder
   * deleted or renamed elsewhere) or another account's, and the user would get
   * INBOX matches pulled into the local DB as if they were that folder's.
   * `skipped:true` means the query had nothing the server can act on (e.g. a
   * pure has:attachment / category filter) — no round-trip made.
   */
  ipcMain.handle(
    'emails:searchServer',
    async (
      _event,
      params: { query: ParsedSearchQuery; folderId?: string; accountId?: string; maxFetch?: number },
    ) => {
      try {
        const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(params.accountId);
        if (typeof (syncEngine as any)?.serverSearch !== 'function') {
          return { success: false, error: SERVER_SEARCH_OFFLINE_MESSAGE };
        }

        let folderPath = 'INBOX';
        if (params.folderId !== undefined) {
          const folder = params.folderId ? await storage.getFolder(params.folderId) : null;
          if (!folder?.path) return { success: false, error: SEARCH_FOLDER_UNAVAILABLE_MESSAGE };
          folderPath = folder.path;
        }

        const criteria = buildImapSearchCriteria(serverSearchWords(params.query ?? {}, storage));
        if (!hasServerSearchableCriteria(criteria)) {
          return { success: true, data: { skipped: true, matched: 0, alreadyLocal: 0, inserted: 0, folderPath, emailIds: [], more: false } };
        }

        const result = await (syncEngine as any).serverSearch(folderPath, criteria, { maxFetch: params.maxFetch, withUids: true });
        if (!result) {
          return { success: false, error: SERVER_SEARCH_OFFLINE_MESSAGE };
        }
        const { uids = [], ...counts } = result as { matched: number; alreadyLocal: number; inserted: number; uids?: number[] };
        const folder = await storage.getFolderByPath(folderPath);
        return {
          success: true,
          data: {
            skipped: false, ...counts, folderPath,
            // Matches whose text is not here: the local search cannot find them by itself.
            emailIds: folder ? storage.serverMatchedEmailIds(folder.id, uids, params.query?.textQuery) : [],
            // `uids` are the newest matches only.
            more: counts.matched > uids.length,
          },
        };
      } catch (error) {
        return ipcFailure('emails:searchServer', error, 'Could not search the mail server. Try again.');
      }
    },
  );

  /**
   * Mark email as read/unread
   */
  ipcMain.handle('emails:markRead', async (_event, emailId: string, read: boolean, accountId?: string) => {
    try {
      // Route to the row's own account (unified view) or the active one.
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);

      const email = await storage.getEmail(emailId);
      if (!email) {
        return { success: false, error: 'Email not found' };
      }

      // Flip the tag AND maintain the folder unread badge in one shared step: a
      // read toggle only moves this email's thread in/out of the unread set of
      // the folders it's tagged in, and never changes a message count, so the
      // helper adjusts just those folders' unread_count by +/-1 (indexed,
      // thread-scoped) instead of a full-table recount — and only when the flag
      // actually flipped. Awaited so the renderer's follow-up loadFolders()
      // reads the fresh counts. The full recount on sync stays the backstop.
      const changed = await setEmailReadFlag(storage, emailId, read, 'markRead IPC');
      let accepted = true;

      // Sync to IMAP via the operation queue. Enqueue REGARDLESS of connection
      // state — the queue persists the op (savePendingOperation) and executes it
      // on reconnect. Gating on isConnected() silently dropped read/unread
      // changes made while offline, so the flag never reached the server
      // (matching the markStarred path below).
      if (syncEngine) {
        try {
          const folder = await storage.getFolder(email.folderId);
          // Without a number here (0) the queue goes by the Message-ID.
          if (folder && hasServerIdentity(email)) {
            accepted = await syncEngine.markAsRead(folder.path, email.uid || 0, read, emailId) !== 'failed';
          }
        } catch (syncError) {
          accepted = false;
          logger.error('[Main] Failed to queue read state:', errorDiagnostic(syncError));
        }
      }

      if (changed && accepted) await logUserAction(emailId, read ? 'read' : 'unread', {
        threadId: email.threadId, senderAddress: email.fromAddress,
      }, storage);

      return { success: true };
    } catch (error) {
      return ipcFailure('emails:markRead', error, 'Could not change the read state of this email.');
    }
  });

  /**
   * Mark email as starred/unstarred
   */
  ipcMain.handle('emails:markStarred', async (_event, emailId: string, starred: boolean, accountId?: string) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);

      const email = await storage.getEmail(emailId);
      if (!email) {
        return { success: false, error: 'Email not found' };
      }

      const tags = email.tags || '||';
      const isCurrentlyStarred = tags.includes('|starred|');

      if (starred && !isCurrentlyStarred) {
        const tagList = tags.split('|').filter((t: string) => t.length > 0);
        tagList.push('starred');
        await storage.updateEmail(emailId, { tags: '|' + tagList.join('|') + '|' });
      } else if (!starred && isCurrentlyStarred) {
        const tagList = tags.split('|').filter((t: string) => t.length > 0 && t !== 'starred');
        await storage.updateEmail(emailId, { tags: tagList.length > 0 ? '|' + tagList.join('|') + '|' : '||' });
      }

      // Sync to IMAP via the operation queue. NOTE: enqueue REGARDLESS of
      // connection state — the queue persists the op (savePendingOperation)
      // and executes it on reconnect. Gating on isConnected() silently
      // dropped star/unstar changes made while offline (or during the brief
      // reconnect windows), so the flag never reached the server.
      let accepted = true;
      if (syncEngine) {
        try {
          const folder = await storage.getFolder(email.folderId);
          if (folder && hasServerIdentity(email)) {
            accepted = await syncEngine.markAsStarred(folder.path, email.uid || 0, starred, emailId) !== 'failed';
          }
        } catch (syncError) {
          accepted = false;
          logger.error('[Main] Failed to queue starred state:', errorDiagnostic(syncError));
        }
      }

      if (starred !== isCurrentlyStarred && accepted) await logUserAction(emailId, starred ? 'star' : 'unstar', {
        threadId: email.threadId, senderAddress: email.fromAddress,
      }, storage);

      return { success: true };
    } catch (error) {
      return ipcFailure('emails:markStarred', error, 'Could not change the star on this email.');
    }
  });

  /** Mark importance locally and queue the native provider flag durably. */
  ipcMain.handle('emails:markImportant', async (_event, emailId: string, important: boolean, accountId?: string) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const previous = await storage.getEmail(emailId);
      const wasImportant = previous ? hasTag(previous.tags || '||', 'important') : important;
      const result = await changeEmailCategory(storage, syncEngine, emailId, 'important', important);
      const email = await storage.getEmail(emailId);
      if (previous && wasImportant !== important) await logUserAction(emailId, important ? 'important' : 'unimportant', {
        threadId: email?.threadId,
        senderAddress: email?.fromAddress,
      }, storage);
      if (email) getMainWindow()?.webContents.send('emails:tags-updated', { emailId, tags: email.tags, accountId: getAccountIdForStorage(storage) });
      return { success: true, data: result.categories, syncStatus: result.syncStatus };
    } catch (error) {
      return ipcFailure('emails:markImportant', error, 'Could not change whether this email is important.');
    }
  });

  ipcMain.handle('emails:setCategory', async (_event, emailId: string, slug: string, on: boolean, accountId?: string) => {
    try {
      const { storage, syncEngine, accountId: owner } = await resolveNamedOrActiveAccountTarget(accountId);
      const previous = slug === 'important' ? await storage.getEmail(emailId) : null;
      const wasImportant = previous ? hasTag(previous.tags || '||', 'important') : on;
      const result = await changeEmailCategory(storage, syncEngine, emailId, slug, on, savedImapServer(owner));
      const email = await storage.getEmail(emailId);
      if (previous && wasImportant !== on) await logUserAction(emailId, on ? 'important' : 'unimportant', {
        threadId: email?.threadId, senderAddress: email?.fromAddress,
      }, storage);
      if (email) getMainWindow()?.webContents.send('emails:tags-updated', { emailId, tags: email.tags, accountId: getAccountIdForStorage(storage) });
      return { success: true, data: result.categories, syncStatus: result.syncStatus };
    } catch (error) {
      return ipcFailure('emails:setCategory', error, 'Could not change the category of this email.');
    }
  });

  /**
   * Move email to folder
   * Local-first: update DB immediately for instant UI, then queue IMAP in background.
   */
  ipcMain.handle('emails:moveToFolder', async (_event, emailId: string, destinationFolderId: string, accountId?: string) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const res = await moveOrCopyOne(storage, syncEngine, emailId, destinationFolderId, 'move');
      if (!res.ok) return { success: false, error: res.error };
      // Recount once. Await so the renderer's follow-up loadFolders() reads fresh
      // counts instead of racing this recompute; errors swallowed (a recount
      // hiccup must never fail the operation).
      try { await storage.recalculateFolderCounts(); } catch (err) { logger.error('[email-handlers] recalculateFolderCounts failed:', errorDiagnostic(err)); }
      return { success: true };
    } catch (error) {
      return ipcFailure('emails:moveToFolder', error, 'Could not move the email.');
    }
  });

  /** Restore tagged Trash members to Inbox, including rows whose primary copy is elsewhere. */
  ipcMain.handle('emails:restoreFromTrash', async (_event, emailIds: string[], accountId?: string) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const data = await restoreEmailsFromTrash(storage, syncEngine, emailIds);
      return { success: data.failedIds.length === 0, data };
    } catch (error) {
      return ipcFailure('emails:restoreFromTrash', error, 'Could not restore the email from Trash.');
    }
  });

  /**
   * Copy email to an arbitrary folder — the message stays in its current folder
   * AND appears in the destination (on Gmail: also applies that label).
   */
  ipcMain.handle('emails:copyToFolder', async (_event, emailId: string, destinationFolderId: string, accountId?: string) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const res = await moveOrCopyOne(storage, syncEngine, emailId, destinationFolderId, 'copy');
      if (!res.ok) return { success: false, error: res.error };
      try { await storage.recalculateFolderCounts(); } catch (err) { logger.error('[email-handlers] recalculateFolderCounts failed:', errorDiagnostic(err)); }
      return { success: true };
    } catch (error) {
      return ipcFailure('emails:copyToFolder', error, 'Could not copy the email.');
    }
  });

  /**
   * Bulk Move / Copy many emails to one destination folder (toolbar/bulk-bar
   * picker). Answers which ones it could not place, so the window puts exactly
   * those rows back instead of reading "success" as "all of them". The answer
   * waits for the mail server; that the mail stands in the folder here is told
   * before (`tellPlaced`).
   */
  const placeMany = async (
    event: IpcMainInvokeEvent, emailIds: string[], destinationFolderId: string, accountId: string | undefined, mode: 'move' | 'copy', requestId?: string,
  ) => {
    const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
    const processedIds: string[] = [];
    const failedIds: string[] = [];
    let error: string | undefined;
    const fail = (ids: string[], caught: unknown) => {
      failedIds.push(...ids);
      // A sentence written for the user (the email is still on its way, say) is the reason to show.
      if (isUserFacingError(caught)) error = publicErrorMessage(caught, '');
      logger.error(`[email-handlers] bulk ${mode} failed for ${ids.length} message(s):`, errorDiagnostic(caught));
    };

    const queue = heldQueueOf(syncEngine);
    const folderById = new Map((await storage.getFolders()).map((folder) => [folder.id, folder]));
    const dest = folderById.get(destinationFolderId);
    const groups = new Map<string, BulkItem[]>();
    for (const id of new Set(emailIds)) {
      try {
        const email = await storage.getEmail(id);
        const source = email && folderById.get(email.folderId);
        if (!queue || !dest || !source || !(email.uid > 0) || (mode === 'move' && source.id === dest.id)) {
          // Alone: nothing the server can be told by number together with others.
          const res = await moveOrCopyOne(storage, syncEngine, id, destinationFolderId, mode);
          if (res.ok) processedIds.push(id);
          else { failedIds.push(id); error = res.error; }
          continue;
        }
        if (isPermanentDeleteSource(source)) await withdrawDeleteForever(storage, queue, email, source.path);
        const items = groups.get(source.path) ?? [];
        items.push({ id, uid: email.uid, folderId: source.id, folderPath: source.path, email });
        groups.set(source.path, items);
      } catch (caught) {
        fail([id], caught);
      }
    }
    // Counted and told once, when the mail of every folder stands in its new place.
    const waiting = new Set(groups.keys());
    const placedIds = [...processedIds];
    let counted: Promise<void> | undefined;
    const notePlaced = (path: string, ids: string[]) => {
      if (!waiting.delete(path)) return;
      placedIds.push(...ids);
      if (waiting.size === 0) counted = recountFolders(storage).then(() => tellPlaced(event, { requestId, action: mode, accountId, emailIds: placedIds }));
    };
    // The mail of one folder goes as ONE change, stored whole before the first
    // row moves, and the folders go side by side, so that none waits to be stored
    // until the server is through with another. One by one, a quit half way left
    // the rest moved here only, or not at all, and nothing said so.
    await Promise.all([...groups].map(async ([path, items]) => {
      const ids = items.map((item) => item.id);
      const outcome = await refileGroup(storage as unknown as RefileStorage, items, dest!,
        (uids, rowIds, hooks) => (mode === 'move'
          ? syncEngine!.bulkMove(path, uids, dest!.path, rowIds, hooks)
          : syncEngine!.bulkCopy(path, uids, dest!.path, rowIds, hooks)),
        {
          isCopy: mode === 'copy',
          onPlaced: async () => {
            if (mode === 'move' && classifyFolder(dest!) === 'inbox') await keepInInbox(storage, ids);
            notePlaced(path, ids);
          },
          onRefused: () => { error = CHANGE_REFUSED_MESSAGE; },
        });
      notePlaced(path, []); // one that could not be stored holds up no other
      (outcome === 'failed' ? failedIds : processedIds).push(...ids);
    }));
    await counted;
    if (!counted || failedIds.length > 0) await recountFolders(storage);
    return { success: failedIds.length === 0, data: { processedIds, failedIds }, ...(error ? { error } : {}) };
  };
  ipcMain.handle('emails:bulkMoveToFolder', async (event, emailIds: string[], destinationFolderId: string, accountId?: string, requestId?: string) => {
    try {
      return await placeMany(event, emailIds, destinationFolderId, accountId, 'move', requestId);
    } catch (error) {
      return ipcFailure('emails:bulkMoveToFolder', error, 'Could not move the emails.');
    }
  });

  ipcMain.handle('emails:bulkCopyToFolder', async (event, emailIds: string[], destinationFolderId: string, accountId?: string, requestId?: string) => {
    try {
      return await placeMany(event, emailIds, destinationFolderId, accountId, 'copy', requestId);
    } catch (error) {
      return ipcFailure('emails:bulkCopyToFolder', error, 'Could not copy the emails.');
    }
  });

  /** Mailbox storage quota (bytes) for the account, or null when unavailable. */
  ipcMain.handle('account:getQuota', async (_event, accountId?: string) => {
    try {
      const { syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const quota = syncEngine ? await syncEngine.getQuota() : null;
      return { success: true, data: quota };
    } catch (error) {
      return ipcFailure('account:getQuota', error, 'Could not read how much mailbox storage is used.');
    }
  });

  /**
   * Move email to trash
   */
  ipcMain.handle('emails:moveToTrash', async (_event, emailId: string, accountId?: string) => {
    try {
      const { storage, syncEngine, accountId: owner } = await resolveNamedOrActiveAccountTarget(accountId);

      const email = await storage.getEmail(emailId);
      if (!email) {
        return { ...EMAIL_GONE_ANSWER };
      }
      const moved = await moveEmailToTrash(storage, syncEngine, email);
      if (moved.success) lateSentCopies.noteDeleted(owner, [email]);
      return moved;
    } catch (error) {
      return ipcFailure('emails:moveToTrash', error, 'Could not move the email to Trash.');
    }
  });

  /**
   * Move email to spam — the user's verdict. The local re-file, the queued
   * server move, the spammer list, the stored verdict and the (opt-in) report
   * all live in applyUserSpamVerdict, shared with Not spam and the Spam tab.
   * `wholeConversation`: the message is all there is on screen of the
   * conversation that was reported, not one picked out of it.
   */
  ipcMain.handle('emails:moveToSpam', async (_event, emailId: string, accountId?: string, wholeConversation?: boolean) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const outcome = await applyUserSpamVerdict(verdictDepsOf(storage as any, syncEngine), emailId, 'spam', { wholeConversation: wholeConversation === true });
      if (!outcome.success || !outcome.email) return outcome.gone ? { ...EMAIL_GONE_ANSWER } : { success: false, error: outcome.error };

      // Log action for agent learning
      await logUserAction(emailId, 'spam', {
        threadId: outcome.email.threadId,
        senderAddress: outcome.email.fromAddress,
      }, storage);
      return { success: true };
    } catch (error) {
      return ipcFailure('emails:moveToSpam', error, 'Could not mark the email as spam.');
    }
  });

  /**
   * Move email from spam back to inbox — "Not spam". Same shared action; the
   * stored 'ham' verdict keeps the filter from ever filing it again.
   */
  ipcMain.handle('emails:moveFromSpam', async (_event, emailId: string, accountId?: string) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const outcome = await applyUserSpamVerdict(verdictDepsOf(storage as any, syncEngine), emailId, 'ham');
      if (outcome.success) return { success: true };
      return outcome.gone ? { ...EMAIL_GONE_ANSWER } : { success: false, error: outcome.error };
    } catch (error) {
      return ipcFailure('emails:moveFromSpam', error, 'Could not move the email out of Spam.');
    }
  });

  /**
   * Archive email
   */
  ipcMain.handle('emails:archive', async (_event, emailId: string, accountId?: string) => {
    try {
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);

      const email = await storage.getEmail(emailId);
      if (!email) {
        return { ...EMAIL_GONE_ANSWER };
      }

      const archiveFolder = await resolveStandardFolder(storage as any, 'archive') as any;

      if (!archiveFolder) {
        return { success: false, error: NO_ARCHIVE_FOLDER_MESSAGE };
      }
      if (email.folderId === archiveFolder.id) return { success: true };

      const srcFolder = await storage.getFolder(email.folderId);
      const own = email.tags || '||';
      const tags = addTag(srcFolder ? removeTag(own, srcFolder.path) : own, archiveFolder.path);
      const file = () => storage.updateEmail(emailId, { folderId: archiveFolder.id, tags });

      // Stored for the server first, whatever the connection state (the queue
      // replays it on reconnect), then made here, then sent.
      let accepted: Promise<boolean> | true = true;
      if (hasServerIdentity(email) && srcFolder) {
        const queue = (syncEngine as any)?.operationQueue as Pick<OperationQueue, 'archive'> | undefined;
        if (!queue) return { success: false, error: CHANGE_NOT_STORED_MESSAGE };
        ({ accepted } = await fileThenSend((hooks) => queue.archive(srcFolder.path, email.uid || 0, emailId, hooks), file));
      } else {
        await file();
      }

      // Recount folder unread (thread-based)
      // Await so the renderer's follow-up loadFolders() reads the fresh counts
      // instead of racing this recompute (fire-and-forget could be read stale,
      // stranding the sidebar badge). Errors are swallowed — a recount hiccup
      // must never fail the operation itself.
      try {
        await storage.recalculateFolderCounts();
      } catch (err) {
        logger.error('[email-handlers] recalculateFolderCounts failed:', errorDiagnostic(err));
      }

      if (await accepted) await logUserAction(emailId, 'archive', {
        threadId: email.threadId, senderAddress: email.fromAddress,
      }, storage);

      return { success: true };
    } catch (error) {
      return ipcFailure('emails:archive', error, 'Could not archive the email.');
    }
  });

  /**
   * Permanently delete one email — only a row whose own folder IS Trash (exact
   * classification, as the bulk path), and only when the renderer says the
   * user confirmed a permanent delete (`allowPermanent`, after its "delete
   * forever" prompt). Without the confirmation, or for a row whose folder is
   * unknown, nothing happens: this channel used to expunge any row it was
   * named, in any folder, with no confirmation at all.
   *
   * A confirmed row whose own folder is NOT Trash is moved to Trash instead,
   * exactly as emails:bulkAction does, and the answer says so
   * (`movedToTrash: true`) for the window to tell the user. The renderer asks
   * "delete forever" for any row it SHOWS in Trash, which includes a Trash
   * conversation's siblings still filed in Inbox or Sent and a Gmail row tagged
   * Trash before sync re-points its folder; a bare refusal there made the row
   * vanish from the screen and come back on the next reload.
   */
  ipcMain.handle('emails:delete', async (_event, emailId: string, accountId?: string, allowPermanent?: boolean) => {
    try {
      const { storage, syncEngine, accountId: targetAccountId } = await resolveNamedOrActiveAccountTarget(accountId);

      if (allowPermanent !== true) {
        logger.warn('[email-handlers] emails:delete refused: permanent delete not confirmed by the renderer');
        return { success: false, error: PERMANENT_DELETE_UNCONFIRMED_MESSAGE };
      }

      const email = await storage.getEmail(emailId);
      if (!email) {
        return { ...EMAIL_GONE_ANSWER };
      }

      const folder = await storage.getFolder(email.folderId);
      if (!folder) {
        logger.warn('[email-handlers] emails:delete refused: the row\'s folder is unknown');
        return { success: false, error: DELETE_FOLDER_UNKNOWN_MESSAGE };
      }
      if (!isPermanentDeleteSource(folder)) {
        logger.info(`[email-handlers] emails:delete: row is filed in ${folderLogLabel(folder.path)}, not Trash — moving it to Trash instead`);
        const moved = await moveEmailToTrash(storage, syncEngine, email);
        return moved.success ? { ...moved, movedToTrash: true } : moved;
      }

      const finish = async () => {
        await logUserAction(emailId, 'delete', {
          threadId: email.threadId, senderAddress: email.fromAddress,
          actionValue: JSON.stringify({ permanent: true }),
        }, storage);
        await storage.deleteEmail(emailId);
        await recountFolders(storage);
      };
      // Never on the server and nothing to find it by: only this copy exists,
      // so there is no server change to hold and to take back.
      if (!hasServerIdentity(email)) {
        await finish();
        return { success: true };
      }
      const queue = heldQueueOf(syncEngine);
      if (!queue) return { success: false, error: CHANGE_NOT_STORED_MESSAGE };
      // The server delete is on disk from here on (and only from this Trash
      // folder), held for the Undo time. The local copy goes when that time is
      // over; the window hides it until then. After a quit in between, the
      // server deletes it at the next connect and Trash follows on its sync.
      const [operationId] = await queue.hold([{
        type: 'delete', folderPath: folder.path, uid: email.uid > 0 ? email.uid : 0, emailId, messageId: email.messageId,
      }], UNDO_WINDOW_MS);
      const undoId = rememberHeldChange({
        storage, queue, filedIn: null,
        rows: [{ ...previousPlace(email, folder), operationId }],
        settle: async () => {
          await finish();
          // The list may have been read again meanwhile, with the row in it.
          sendToWindow('folders:updated', { accountId: targetAccountId ?? undefined, folderPath: folder.path });
        },
      });
      return { success: true, undoId };
    } catch (error) {
      return ipcFailure('emails:delete', error, 'Could not delete the email.');
    }
  });

  /**
   * Undo of a delete: the id is the one emails:moveToTrash or emails:delete
   * answered, and names its own account, email and queue row (held-mail-change.ts).
   */
  ipcMain.handle('emails:undoDelete', async (_event, undoId: string) => {
    try {
      await undoHeldChange(undoId);
      return { success: true };
    } catch (error) {
      return ipcFailure('emails:undoDelete', error, 'Could not undo this. If the email is in Trash, you can move it back from there.');
    }
  });

  /**
   * Get recent emails (for signature detection)
   */
  ipcMain.handle('emails:getRecent', async (_event, options: { minutes?: number; limit?: number } = {}) => {
    try {
      const storage = requireStorage();
      const minutes = options.minutes || 60;
      const limit = options.limit || 50;
      const sinceTimestamp = Math.floor(Date.now() / 1000) - minutes * 60;

      const emails = await storage.getRecentEmails({ sinceTimestamp, limit });
      return { success: true, data: emails };
    } catch (error) {
      return ipcFailure('emails:getRecent', error, 'Could not load your recent emails.');
    }
  });

  /**
   * Download an attachment. An enabled scanner gates the destination write.
   */
  const handleAttachmentDownload = (automatic: boolean) =>
    async (event: IpcMainInvokeEvent, emailId: string, filename: string, accountId?: string, requestId?: string) => {
      try {
        requireDownloadCaller(event);
        const targetAccountId = requireTargetAccountId(accountId);
        let notScanned = false;
        const filePath = await (automatic ? automaticDownloads : downloads).download(emailId, targetAccountId, filename, requestId, () => { notScanned = true; });
        return filePath
          ? { success: true, filePath, ...await savedFiles.remember(filePath, filename), ...(notScanned ? { notScanned: true } : {}) }
          : { success: false, error: 'Save cancelled', code: FAILURE_CODES.CANCELLED };
      } catch (error) {
        logger.error('[Main] Download attachment error:', errorDiagnostic(error));
        return ipcFailureAnswer(error, ATTACHMENT_FAILURE_MESSAGE);
      }
    };
  ipcMain.handle('emails:downloadAttachment', handleAttachmentDownload(false));
  ipcMain.handle('emails:downloadAttachmentToDownloads', handleAttachmentDownload(true));

  for (const [channel, action] of [
    ['emails:openSavedAttachment', (id: string) => savedFiles.open(id)],
    ['emails:revealSavedAttachment', (id: string) => savedFiles.reveal(id)],
  ] as const) {
    ipcMain.handle(channel, async (event, savedFileId: string) => {
      try {
        requireDownloadCaller(event);
        await action(savedFileId);
        return { success: true };
      } catch (error) { return ipcFailure(channel, error, ATTACHMENT_FAILURE_MESSAGE); }
    });
  }

  ipcMain.handle('emails:cancelAttachmentDownload', async (event, requestId: string) => {
    try {
      requireDownloadCaller(event);
      return { success: true, data: { cancelled: downloads.cancel(requestId) } };
    } catch (error) {
      return ipcFailure('emails:cancelAttachmentDownload', error, ATTACHMENT_FAILURE_MESSAGE);
    }
  });

  /**
   * Get attachment as base64 string for forwarding
   */
  ipcMain.handle(
    'emails:getAttachmentBase64',
    async (_event, emailId: string, filename: string, accountId?: string) => {
      try {
        const { filePath } = await resolveAttachmentFile({ emailId, filename, accountId });
        const buffer = await readCachedAttachment(filePath);
        try {
          return { success: true, base64: buffer.toString('base64') };
        } finally {
          buffer.fill(0);
        }
      } catch (error) {
        logger.error('Get attachment base64 error:', errorDiagnostic(error));
        return ipcFailureAnswer(error, ATTACHMENT_FAILURE_MESSAGE);
      }
    },
  );

  /**
   * Get the raw iCalendar (.ics) text for an email's calendar invite, so the
   * detail view can render a Gmail-style event card.
   *
   * Fast path: the invite is already captured on the email row (populated at
   * body-fetch) — return it straight from the DB, no IMAP. Fallback (legacy mail
   * whose body was cached before this feature): re-fetch the named `.ics`
   * attachment from IMAP, sanity-check, and backfill the row so subsequent opens
   * are offline. Returns `{ ics: null }` (not an error) when the email has no
   * invite.
   */
  ipcMain.handle('emails:getCalendarInvite', async (_event, emailId: string, accountId?: string) => {
    try {
      if (typeof emailId !== 'string' || !emailId) {
        return { success: false, error: 'Invalid emailId' };
      }
      // Route to the email's OWNING account (the active one when none is named;
      // a named one that cannot be resolved is an error). In All
      // Inboxes the opened mail can belong to a non-active account, so
      // requireStorage() (active account) missed it → "Email not found".
      const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
      const email = await storage.getEmail(emailId);
      if (!email) return { success: false, error: 'Email not found' };

      // Already captured — parse from DB (no IMAP round-trip, works offline).
      const stored = sanitizeIcsText(email.calendarIcs);
      if (stored) return { success: true, ics: stored };

      // Empty-string sentinel = "already checked, no invite". Set below so a
      // non-invite email is inspected once and never re-fetched.
      if (email.calendarIcs === CALENDAR_CHECKED_NONE) return { success: true, ics: null };

      // Legacy fallback (mail synced before capture landed): extract the calendar
      // part from the message SOURCE. This catches both a named .ics AND the
      // unnamed inline text/calendar part (which has no filename, so an
      // attachment-name/flag check misses it entirely). Source is served from the
      // raw-source cache when the email is on screen. Then persist the result —
      // the real ICS on a hit, the sentinel on a miss — so the next open needs no
      // fetch either way.
      const folder = await storage.getFolder(email.folderId);
      if (!folder || !email.uid || !syncEngine) return { success: true, ics: null };

      const ics = sanitizeIcsText(await syncEngine.getCalendarIcs(emailId, folder.path, email.uid));
      try {
        await storage.updateEmail(emailId, { calendarIcs: ics ?? CALENDAR_CHECKED_NONE });
      } catch (err) {
        logger.warn('[Main] getCalendarInvite: backfill failed (non-fatal):', errorDiagnostic(err));
      }
      return { success: true, ics: ics ?? null };
    } catch (error) {
      return ipcFailure('emails:getCalendarInvite', error, 'Could not read the calendar invitation.');
    }
  });

  /**
   * "Add to calendar": hand the invite's .ics to the OS default calendar app via
   * shell.openPath. Prefers a real named .ics attachment (cached file); falls
   * back to writing the captured ICS text to a temp .ics in the attachment cache.
   *
   * shell.openPath resolves with '' on success, or an error string when the OS
   * has no handler registered for .ics (common on headless/minimal Linux, and
   * possible on Windows without a calendar app). That is surfaced as
   * `{ success: false, noHandler: true }` so the renderer can offer to save the
   * .ics instead — never assume the macOS "Calendar.app always present" path.
   */
  ipcMain.handle('emails:openCalendarInvite', async (event, emailId: string, accountId?: string) => {
    try {
      requireDownloadCaller(event);
      if (typeof emailId !== 'string' || !emailId) {
        return { success: false, error: 'Invalid emailId' };
      }
      const targetAccountId = requireTargetAccountId(accountId);
      return await downloads.operations.run(emailId, targetAccountId, 'calendar-event.ics', async operation => {
        // Owning-account routing — otherwise "Add to calendar" on an All-Inboxes
        // mail from a non-active account failed with "Email not found".
        const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(targetAccountId);
        await operation.assertCurrent();
        const email = await storage.getEmail(emailId);
        await operation.assertCurrent();
        if (!email) return { success: false, error: 'Email not found' };

        // Write the SAME validated ICS text the banner renders from — never the
        // re-fetched attachment bytes. Re-fetching a named .ics can return a
        // corrupt/partial blob (seen: a 207-byte binary garbage invite during a
        // connection drop), and getOrCacheAttachment then serves that garbage from
        // cache on every click → macOS Calendar "can't read this calendar file".
        let ics = sanitizeIcsText(email.calendarIcs);
        if (!ics) {
          // Not captured on the row — extract from the message source (+ backfill).
          const folder = await storage.getFolder(email.folderId);
          await operation.assertCurrent();
          if (folder && email.uid && syncEngine) {
            ics = sanitizeIcsText(await syncEngine.getCalendarIcs(emailId, folder.path, email.uid));
            await operation.assertCurrent();
            if (ics) {
              try {
                await storage.updateEmail(emailId, { calendarIcs: ics });
              } catch {
                /* backfill is best-effort */
              }
            }
          }
        }
        if (!ics) return { success: false, error: 'No calendar invite found for this email' };

        // Import as a plain event, not an RSVP invitation (see toPlainEventIcs),
        // then normalize line endings to CRLF with a trailing CRLF. RFC 5545
        // mandates CRLF; strict importers (macOS Calendar) reject bare-LF files
        // and rely on CRLF for line unfolding of long (folded) properties.
        const published = toPlainEventIcs(ics);
        const crlf = published.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
        const body = crlf.endsWith('\r\n') ? crlf : `${crlf}\r\n`;

        // A short-lived private copy for the calendar app, like any attachment
        // opened elsewhere — never a file left in the attachment cache (CASA M-7).
        // openPath's answer is OS text that can quote the path: only whether it
        // failed leaves main.
        if (await previews.openTemporaryCopy('calendar-event.ics', Buffer.from(body, 'utf8'), operation)) {
          return { success: false, error: NO_CALENDAR_APP_MESSAGE, noHandler: true };
        }
        return { success: true, ...(operation.notScanned ? { notScanned: true } : {}) };
      }, undefined, 'Calendar import blocked: save or open the calendar attachment after scanning it.', 'calendar');
    } catch (error) {
      // Never the error itself: the private-copy sweep's fs.rm (EBUSY/EPERM on
      // Windows while an app holds a copy) quotes a path ending in an
      // attachment's own name.
      logger.error('[Main] openCalendarInvite error:', errorDiagnostic(error));
      return ipcFailureAnswer(error, 'Could not open the calendar invitation.');
    }
  });

  /**
   * Persist whether the user has added this email's invite to their calendar.
   * Drives the banner's "Added to calendar" state across reopens / restarts.
   * (This is our own marker — it does NOT add to or remove from the OS calendar,
   * which we can't control; clearing it just resets the button.)
   */
  ipcMain.handle('emails:setCalendarAdded', async (_event, emailId: string, added: boolean, accountId?: string) => {
    try {
      if (typeof emailId !== 'string' || !emailId) {
        return { success: false, error: 'Invalid emailId' };
      }
      // Owning-account routing so the persisted flag lands in the RIGHT DB.
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      await storage.updateEmail(emailId, { calendarAdded: Boolean(added) });
      return { success: true };
    } catch (error) {
      return ipcFailure('emails:setCalendarAdded', error, 'Could not save that this event was added to your calendar.');
    }
  });

  /**
   * Bulk action on multiple emails
   * Groups emails by source folder, updates local DB in batch, fires single bulk IMAP call per folder group
   */
  ipcMain.handle('emails:bulkAction', async (_event, emailIds: string[], action: string, accountId?: string, allowPermanent?: boolean, requestId?: string) => {
    emailIds = [...new Set(emailIds)];
    const processedIds: string[] = [];
    const queuedIds: string[] = [];
    const failedIds: string[] = [];
    /** Chosen, but not what the action is for (the user's own replies in a spam report). */
    const skippedIds: string[] = [];
    /** Causes the user can do something about, each said once. */
    const reasons = new Set<string>();
    const answer = () => {
      const failed = [...new Set(failedIds)];
      /** In the order the user's selection has: the folder groups end in any order. */
      const inOrder = (ids: string[]) => { const wanted = new Set(ids); return emailIds.filter((id) => wanted.has(id)); };
      return {
        success: failed.length === 0,
        data: {
          processedIds: inOrder(processedIds).filter((id) => !failed.includes(id)), queuedIds: inOrder(queuedIds), failedIds: failed,
          ...(skippedIds.length > 0 ? { skippedIds } : {}),
        },
        ...(reasons.size > 0 ? { error: [...reasons].join(' ') } : {}),
      };
    };
    try {
      // Route to the rows' OWNING account (unified "All Inboxes" groups its
      // selection by account and calls this once per account) so cross-account
      // bulk actions actually hit the right DB + IMAP engine, instead of only
      // ever the active account (which silently skipped other accounts' rows).
      const { storage, syncEngine, accountId: owner } = await resolveNamedOrActiveAccountTarget(accountId);

      if (emailIds.length === 0) return answer();

      // Load the folder list ONCE and reuse it for every lookup below (per-email
      // folder resolution + the trash/archive/spam target lookups) instead of
      // refetching the whole folders table per email and per action group.
      // Filed counts attached once for the whole bulk pass: the trash/archive/
      // spam lookups below all resolve a role a server can publish twice, and
      // the bare list resolves those to the name the app collapses away.
      const allFolders = await withFiledCounts(storage as any, await storage.getFolders());
      const folderById = new Map<string, any>(allFolders.map((f: any) => [f.id, f]));

      // Load all emails and group by source folder. Fetch every email in ONE
      // batched query indexed by id instead of a sequential getEmail per id
      // (N+1). Iterate emailIds so grouping order is preserved.
      const emailsByFolder = new Map<string, BulkItem[]>();

      const emails = await storage.getEmailsByIds(emailIds);
      const emailById = new Map(emails.map((e) => [e.id, e]));
      // Learn only from accepted, changed rows of this captured mailbox. A
      // single bulk click must teach the same facts as individual actions.
      // Agent/system callers use their own action services and provenance.
      const learn = async (ids: string[], actionType: UserActionType, details?: Record<string, string | boolean>) => {
        for (const id of new Set(ids)) {
          const email = emailById.get(id);
          if (!email) continue;
          await logUserAction(id, actionType, {
            source: 'user', threadId: email.threadId, senderAddress: email.fromAddress,
            ...(details ? { actionValue: JSON.stringify(details) } : {}),
          }, storage);
        }
      };
      // A selected row may have vanished during sync. Report it as unprocessed
      // rather than acknowledging a successful operation on another mailbox.
      const missingIds = emailIds.filter((id) => !emailById.has(id));
      failedIds.push(...missingIds);
      if (missingIds.length > 0) {
        logger.warn(`[bulkAction] ${bulkActionForLog(action)}: ${missingIds.length} of ${emailIds.length} selected rows unavailable in the owning account`);
      }

      // A report of a whole conversation includes the user's own replies. They
      // are not spam and stay where they are; when nothing else was chosen, say so.
      const report = action === 'spam' ? planReport({ ownAddresses: readOwnAddresses }, emails, allFolders) : null;
      if (report && report.ownIds.size > 0) {
        if (report.ownIds.size < emails.length) skippedIds.push(...report.ownIds);
        else { failedIds.push(...report.ownIds); reasons.add(OWN_MAIL_NOT_SPAM_MESSAGE); }
      }

      const MOVE_ACTIONS = new Set(['delete', 'archive', 'spam', 'notspam']);
      const notNow = MOVE_ACTIONS.has(action) ? await stillBeingMoved(storage, emails) : new Set<string>();
      if (notNow.size > 0) { failedIds.push(...notNow); reasons.add(STILL_MOVING_MESSAGE); }

      for (const emailId of emailIds) {
        if (report?.ownIds.has(emailId) || notNow.has(emailId)) continue;
        const email = emailById.get(emailId);
        // Do NOT skip rows without a server UID. Their LOCAL state (read/star/
        // folder tag) must still change — otherwise a bulk action silently
        // no-ops on them and they linger (e.g. "mark all read" leaving uid-less
        // rows unread forever, which then keep inflating the folder's recomputed
        // unread count). The per-folder IMAP op below finds one that has a
        // Message-ID by that, as the single-email markRead handler does.
        if (!email) continue;

        const folder = folderById.get(email.folderId);
        if (!folder) {
          failedIds.push(emailId);
          continue;
        }

        const key = folder.path;
        if (!emailsByFolder.has(key)) {
          emailsByFolder.set(key, []);
        }
        emailsByFolder.get(key)!.push({
          id: email.id,
          uid: email.uid,
          folderId: email.folderId,
          folderPath: folder.path,
          email,
        });
      }

      // Emails whose read flag actually FLIPPED this call (markRead/markUnread
      // only) — fed to the scan-free unread delta after the loop instead of a
      // full-table recount.
      const flippedReadIds: string[] = [];

      /** Move rows of one folder to `dest`, and note for the answer what became of
       *  them. `selected` are the rows the user chose there, already moved or not. */
      const moveOut = async (
        moving: BulkItem[], selected: BulkItem[], dest: { id: string; path: string },
        enqueue: Parameters<typeof refileGroup>[3], learnAs: UserActionType | null,
        hooks?: RefileHooks,
      ): Promise<boolean> => {
        const movingIds = moving.map((item) => item.id);
        const outcome = moving.length > 0 ? await refileGroup(storage as unknown as RefileStorage, moving, dest, enqueue, {
          ...hooks,
          onPlaced: async () => {
            await hooks?.onPlaced?.();
            tellPlaced(_event, { requestId, action, accountId, emailIds: movingIds });
          },
          onRefused,
        }) : 'success';
        if (outcome === 'failed') failedIds.push(...movingIds);
        processedIds.push(...selected.map((item) => item.id));
        if (outcome === 'queued') queuedIds.push(...movingIds);
        if (outcome !== 'failed' && learnAs) await learn(movingIds, learnAs, { destination: dest.path });
        return outcome !== 'failed';
      };

      const onRefused = () => { reasons.add(CHANGE_REFUSED_MESSAGE); };

      // Reported mail whose verdict held: its senders are settled together below.
      const judged: any[] = [];

      // The folder groups run side by side: every one is stored at once, and only
      // then do they wait for the server, in turn. One after another, a quit while
      // the server worked on the first left the others undone, though the list
      // had shown them as done.
      await Promise.all([...emailsByFolder].map(async ([folderPath, items]) => {
        // Local ops below run over ALL items; the IMAP ops take those the server
        // can be asked about (serverTargets), by number or by Message-ID. The
        // rest is updated locally only.

        // Update local DB based on action
        try {
        switch (action) {
          case 'delete': {
            // Only rows the server can be told about are deleted: by number, or
            // by Message-ID when the number is not known here (a move that still
            // waits, a folder just numbered anew). Removing one with neither
            // locally while its server copy survives would be the "delete did
            // nothing on the server" mismatch, so it is left in place for the
            // sync to settle. The local change is driven by the SAME set as the
            // IMAP op.
            const { uids, ids: targetIds } = serverTargets(items);
            const tellable = new Set(targetIds);
            const deletable = items.filter((i) => tellable.has(i.id));
            failedIds.push(...items.filter((i) => !deletable.includes(i)).map((i) => i.id));
            if (deletable.length < items.length) {
              logger.warn(`[bulkAction] ${folderLogLabel(folderPath)}: ${items.length - deletable.length} row(s) left in place for delete (neither a server UID nor a Message-ID — avoids a local/server mismatch)`);
            }
            // Permanent expunge ONLY when the source folder truly IS Trash (exact
            // classification, never a `path.includes('trash')` substring that
            // mis-classifies a "Trash Pandas" label) AND the renderer explicitly
            // confirmed a permanent delete. Without that confirmed flag we move to
            // Trash instead — so a mis-detected row can never be silently expunged.
            // The group's folder is a row of allFolders (grouping skips a row
            // whose folder is unknown), so this is the same rule emails:delete
            // uses. The old "no folder row, path 'Deleted Items'" fallback could
            // not be reached and is gone.
            const isTrash = isPermanentDeleteSource(allFolders.find((f: any) => f.path === folderPath));
            if (deletable.length === 0) break;
            if (!syncEngine) {
              failedIds.push(...deletable.map((i) => i.id));
              break;
            }
            if (isTrash && allowPermanent === true) {
              let outcome: string;
              let isStored = false;
              try {
                // Acknowledge only after the server accepts or the durable queue
                // persists the request. A rejected enqueue must leave Trash intact.
                outcome = await syncEngine.bulkDelete(folderPath, uids, targetIds, { file: async () => { isStored = true; }, takesBack: true });
                if (outcome === 'failed') throw new Error('IMAP delete failed');
              } catch (error) {
                if (isStored) onRefused();
                failedIds.push(...deletable.map((i) => i.id));
                logger.error('[Main] Bulk IMAP delete failed:', errorDiagnostic(error));
                break;
              }
              processedIds.push(...deletable.map((i) => i.id));
              if (outcome === 'queued') queuedIds.push(...deletable.map((i) => i.id));
              await learn(deletable.map(item => item.id), 'delete', { permanent: true, destination: folderPath });
              try { await storage.deleteEmails(deletable.map((i) => i.id)); }
              catch (error) { logger.error('[Main] Accepted bulk delete local cleanup failed:', errorDiagnostic(error)); }
            } else {
              if (isTrash && allowPermanent !== true) {
                logger.warn(`[bulkAction] delete in ${folderLogLabel(folderPath)}: permanent expunge NOT confirmed by renderer — moving to Trash instead (no silent data loss)`);
              }
              // Find trash folder for local DB update (exact classification).
              const trashFolder = findFolderByType(allFolders as any, 'trash') as any;
              if (!trashFolder) {
                failedIds.push(...deletable.map((i) => i.id));
                break;
              }
              const changedIds = deletable.filter(item => item.folderId !== trashFolder.id).map(item => item.id);
              const outcome = await refileGroup(storage as unknown as RefileStorage, deletable, trashFolder,
                (movedUids, ids, hooks) => syncEngine.bulkMoveToTrash(folderPath, movedUids, ids, hooks), {
                  onRefused,
                  onPlaced: () => tellPlaced(_event, { requestId, action, accountId, emailIds: deletable.map((item) => item.id) }),
                });
              if (outcome === 'failed') {
                failedIds.push(...deletable.map((i) => i.id));
                break;
              }
              processedIds.push(...deletable.map((i) => i.id));
              if (outcome === 'queued') queuedIds.push(...deletable.map((i) => i.id));
              lateSentCopies.noteDeleted(owner, deletable.map((item) => item.email));
              await learn(changedIds, 'delete', { destination: trashFolder.path });
            }
            break;
          }

          case 'archive': {
            const archiveFolder = findFolderByType(allFolders as any, 'archive') as any;
            if (!archiveFolder) {
              failedIds.push(...items.map((item) => item.id));
              reasons.add(NO_ARCHIVE_FOLDER_MESSAGE);
              break;
            }
            await moveOut(items.filter(item => item.folderId !== archiveFolder.id), items, archiveFolder,
              (movedUids, ids, hooks) => syncEngine?.bulkArchive(folderPath, movedUids, ids, hooks), 'archive');
            break;
          }

          case 'spam':
          case 'notspam': {
            // Report spam / Not spam: what each does to a message, and to its
            // sender, is spam-verdict-actions'. The whole group moves with ONE
            // bulk server move: per-message moves drain about one a second and
            // let a Spam resync show again what has not moved yet.
            const verdict = action === 'spam' ? 'spam' : 'ham';
            const dest = findFolderByType(allFolders as any, action === 'spam' ? 'spam' : 'inbox') as any;
            if (!dest) {
              failedIds.push(...items.map((item) => item.id));
              if (action === 'spam') reasons.add(NO_SPAM_FOLDER_MESSAGE);
              break;
            }
            const inSpam = classifyFolder(folderById.get(items[0].folderId)) === 'spam';
            // "Not spam" takes mail out of Spam only; elsewhere it just clears the tag.
            const moving = inSpam === (action === 'notspam') ? items : [];
            const tagsOf = (tags: string) => (action === 'spam' ? addTag : removeTag)(tags, 'spam');
            const storeVerdicts = async () => { for (const item of items) await storeVerdict(storage, item.id, verdict); };
            const accepted = await moveOut(moving, items, dest, (movedUids, ids, hooks) => (action === 'spam'
              ? syncEngine?.bulkMoveToSpam(folderPath, movedUids, ids, hooks)
              : syncEngine?.bulkMove(folderPath, movedUids, dest.path, ids, hooks)), action === 'spam' ? 'spam' : null, {
              tagsOf,
              onPlaced: storeVerdicts,
              onPutBack: async (back) => { for (const item of back) await storeVerdict(storage, item.id, item.email.spamUserVerdict ?? null); },
            });
            if (moving.length === 0) {
              for (const item of items) {
                const tags = tagsOf(item.email.tags || '||');
                if (tags !== (item.email.tags || '||')) await storage.updateEmail(item.id, { tags });
              }
              await storeVerdicts();
            }
            if (accepted) judged.push(...items.map((item) => item.email));
            break;
          }

          case 'markRead':
          case 'markUnread':
          case 'star':
          case 'unstar': {
            const { tag, on, learnAs, queue } = FLAG_ACTIONS[action];
            const changed = items.filter((item) => hasTag(item.email.tags || '||', tag) !== on);
            const updates = changed.map((item) => ({
              id: item.id, tags: (on ? addTag : removeTag)(item.email.tags || '||', tag),
              ...(tag === 'read' ? { fromAddress: item.email.fromAddress, wasRead: !on, nowRead: on } : {}),
            }));
            await storage.bulkUpdateTags(updates);
            // Handed over whatever the connection state: the queue stores the
            // flag and replays it on reconnect. Without a stored op the next
            // sync, where the server wins, flips every one of these rows back.
            const flagTargets = serverTargets(changed);
            let accepted = true;
            let isStored = false;
            if (flagTargets.uids.length > 0) {
              try {
                // No engine yet (the account is still starting): the local change stands.
                const outcome = await (syncEngine?.[queue](folderPath, flagTargets.uids, flagTargets.ids, { file: async () => { isStored = true; }, takesBack: true }) as Promise<unknown> | undefined);
                accepted = outcome !== 'failed';
                if (outcome === 'queued') queuedIds.push(...changed.map((item) => item.id));
              } catch (error) {
                accepted = false;
                logger.error(`[Main] Bulk IMAP ${bulkActionForLog(action)} failed:`, errorDiagnostic(error));
              }
            }
            if (!accepted) {
              // The server will not have it, so neither may the list: take the
              // mark back from the rows it was told about, and only the mark. What
              // the user did to them since stays. The others were only ever changed here.
              if (isStored) onRefused();
              failedIds.push(...flagTargets.ids);
              const marked = (await storage.getEmailsByIds(flagTargets.ids)).filter((email) => hasTag(email.tags || '||', tag) === on);
              await storage.bulkUpdateTags(marked.map((email) => ({
                id: email.id, tags: (on ? removeTag : addTag)(email.tags || '||', tag),
                ...(tag === 'read' ? { fromAddress: email.fromAddress, wasRead: on, nowRead: !on } : {}),
              })));
            }
            processedIds.push(...items.map((item) => item.id));
            // A rejected change must not become evidence of a preference.
            const kept = changed.filter((item) => !failedIds.includes(item.id)).map((item) => item.id);
            if (tag === 'read') flippedReadIds.push(...kept);
            await learn(kept, learnAs);
            break;
          }
        }
        } catch (error) {
          // One folder's failure is that folder's: the rest of the selection
          // still gets its action.
          failedIds.push(...items.map((item) => item.id).filter((id) => !processedIds.includes(id)));
          logger.error(`[Main] Bulk ${bulkActionForLog(action)} in ${folderLogLabel(folderPath)} failed:`, errorDiagnostic(error));
        }
      }));

      if (judged.length > 0) {
        await settleSenders(verdictDepsOf(storage as any, syncEngine), judged, action === 'spam' ? 'spam' : 'ham', report?.ownAddresses, { wholeConversations: true });
      }

      // Diagnostic: rows the server cannot be asked about (neither a UID nor a
      // Message-ID) are handled locally only (no IMAP op). Historically these
      // were skipped entirely, so "mark all read" left them unread forever and
      // the folder badge never dropped.
      const localOnlyCount = [...emailsByFolder.values()].reduce((n, items) => n + items.length - serverTargets(items).ids.length, 0);
      if (localOnlyCount > 0 && action !== 'delete') {
        logger.info(`[bulkAction] ${bulkActionForLog(action)}: ${localOnlyCount} row(s) had neither a server UID nor a Message-ID — updated locally only`);
      }

      // Fix folder unread counts.
      // Await so the renderer's follow-up loadFolders() reads the fresh counts
      // instead of racing this recompute (fire-and-forget could be read stale,
      // stranding the sidebar badge). Errors are swallowed — a recount hiccup
      // must never fail the operation itself.
      const isReadAction = action === 'markRead' || action === 'markUnread';
      try {
        if (isReadAction && flippedReadIds.length > 0) {
          // Read flips change only unread_count (never a message count) — apply a
          // precise, scan-free ±1 delta per affected folder instead of a
          // full-table recount. Same shared helper the single-email path uses, so
          // there is one place that decides delta-vs-recount; the batch method
          // itself falls back to a full recount above its threshold.
          const nowRead = action === 'markRead';
          await applyReadFlagCountDelta(
            storage,
            flippedReadIds.map((emailId) => ({ emailId, nowRead })),
            'bulk markRead',
          );
        } else if (isReadAction && flippedReadIds.length === 0) {
          // Nothing actually flipped → no count change; skip the recount.
        } else {
          // Star (no unread change, but cheap + harmless to recount its folders)
          // and move actions (source + target folders) → full recount. Move
          // touches two folders, so recount everything for them.
          const affectedPaths = MOVE_ACTIONS.has(action) ? undefined : [...emailsByFolder.keys()];
          await storage.recalculateFolderCounts(affectedPaths);
        }
      } catch (err) {
        logger.error('[email-handlers] folder unread recount failed:', errorDiagnostic(err));
      }

      const result = answer();
      logger.info(`[bulkAction] ${bulkActionForLog(action)}: selected=${emailIds.length}, accepted=${result.data.processedIds.length}, queued=${queuedIds.length}, failed=${result.data.failedIds.length}`);
      return result;
    } catch (error) {
      return ipcFailure('emails:bulkAction', error, 'Could not apply that action to the selected emails.', {
        data: { processedIds, queuedIds, failedIds: emailIds.filter((id) => !processedIds.includes(id)) },
      });
    }
  });

  /** Prepare a viewer URL only after its exact bytes pass the configured scanner. */
  ipcMain.handle('emails:prepareAttachmentPreview', async (event, emailId: string, filename: string, accountId?: string, requestId?: string) => {
    try {
      requireDownloadCaller(event);
      let notScanned = false;
      const url = await previews.preparePreview(emailId, requireTargetAccountId(accountId), filename, requestId, () => { notScanned = true; });
      return { success: true, url, ...(notScanned ? { notScanned: true } : {}) };
    } catch (error) {
      logger.error('[Main] Prepare attachment preview error:', errorDiagnostic(error));
      return ipcFailureAnswer(error, ATTACHMENT_FAILURE_MESSAGE);
    }
  });

  ipcMain.handle('emails:releaseAttachmentPreview', async (event, url: string) => {
    try {
      requireDownloadCaller(event);
      previews.releasePreview(url);
      return { success: true };
    } catch (error) { return ipcFailure('emails:releaseAttachmentPreview', error, ATTACHMENT_FAILURE_MESSAGE); }
  });

  /** System viewers receive only the same clean bytes that passed the scanner. */
  ipcMain.handle('emails:previewAttachment', async (event, emailId: string, filename: string, accountId?: string, requestId?: string) => {
    try {
      requireDownloadCaller(event);
      let notScanned = false;
      await previews.openPreview(emailId, requireTargetAccountId(accountId), filename, requestId, () => { notScanned = true; });
      return { success: true, ...(notScanned ? { notScanned: true } : {}) };
    } catch (error) {
      logger.error('[Main] Preview attachment error:', errorDiagnostic(error));
      return ipcFailureAnswer(error, ATTACHMENT_FAILURE_MESSAGE);
    }
  });

}
