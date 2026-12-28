/**
 * Mail that only its BODY gave away as spam, filed once the body is here.
 *
 * Mail is scored as it arrives, from its headers alone, and what crosses the line then is
 * filed at once. A body comes later, mostly in the background, and what it holds (a link that
 * says one bank and goes to another place) can take the message over the line. The body stage
 * only tags it, because the same code runs when somebody OPENS a message, and mail must not
 * leave the folder a reader is looking at. Nothing filed it afterwards either: it stood in the
 * Inbox for good, while the Security page counted it as filed.
 *
 * This files it, in the background, and only what nobody has had a say in:
 * - only a message whose body took it over the line just now. The body stage says which one
 *   (`email:spam-by-body`), and its row waits here, on disk, for the next pass. Marked mail is
 *   never searched for in the Inbox: what stands there with the mark was mostly put there by
 *   somebody (taken out of Spam or Trash, back from a snooze, marked unread to be read again),
 *   or is from before this pass existed. The Security page offers to move it;
 * - each message is looked at ONCE. Opened, read, starred, snoozed, moved or judged by then,
 *   or from a sender the user trusts, it stays where it is, for good. Only a failure is tried
 *   again, and only for LATE_FILING_WINDOW_S: a Spam folder empties itself after a while;
 * - never one that was filed before or that the user put back into the Inbox. That is
 *   remembered by Message-ID, because mail moved in another mail program can come back as a
 *   new row. When that memory cannot be read, nothing is filed.
 */
import { createHash } from 'node:crypto';

import {
  accountLogLabel,
  addTag,
  classifyFolder,
  computeFilterActionResult,
  createLogger,
  createLoopYielder,
  errorDiagnostic,
  failedAuthentication,
  findFolderByType,
  hasTag,
  isSpamScore,
  type ActionHooks,
  type EmailRecord,
  type FolderRecord,
} from '@sarvinbox/core';

import { getAllAccountRuntimes } from '../shared';

import { ACCOUNT_RUN_MARKS } from './account-run-marks';
import { readMeta, writeMeta } from './core-db';
import { fileThenSend } from './file-then-send';
import { wasOpened } from './opened-mail';

const logger = createLogger('spam-filing');

/** Mail older than this is left where it is, marked. */
export const LATE_FILING_WINDOW_S = 30 * 86_400;
/** What was noted longer ago than the last this many is forgotten. */
export const FILING_REMEMBERED = 1_000;

export interface FilingStorage {
  getEmail(id: string): Promise<EmailRecord | null>;
  getFolders(): Promise<FolderRecord[]>;
  updateEmail(id: string, updates: { tags?: string; folderId?: string }): Promise<void>;
}

export interface LateFilingStorage extends FilingStorage {
  isTrustedSender(email: string): Promise<boolean>;
  recalculateFolderCounts(): Promise<void>;
}

/** The server half of a filing, through the account's durable queue. */
export interface FilingEngine {
  moveToSpam(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<unknown>;
}

/** A list of this account's. THROWS when it cannot be read, and for a value that is no list: neither is "nothing yet". */
function readList(mark: string, accountId: string): string[] {
  const stored: unknown = JSON.parse(readMeta(mark + accountId) ?? '[]');
  if (!Array.isArray(stored)) throw new TypeError('unreadable list');
  return stored.filter((entry): entry is string => typeof entry === 'string');
}

/** Take entries out of a list and put others at its end. THROWS when that cannot be stored. */
function changeList(mark: string, accountId: string, { out = [], add = [] }: { out?: string[]; add?: string[] }): void {
  const gone = new Set([...out, ...add]);
  const kept = readList(mark, accountId).filter((entry) => !gone.has(entry));
  writeMeta(mark + accountId, JSON.stringify([...kept, ...add].slice(-FILING_REMEMBERED)));
}

/** The body stage took this row over the line: the next pass looks at it. THROWS when that cannot be stored. */
export function awaitFiling(accountId: string, emailId: string): void {
  changeList(ACCOUNT_RUN_MARKS.spamWaiting, accountId, { add: [emailId] });
}

type Message = Pick<EmailRecord, 'id' | 'messageId'>;

/** What a message is remembered by: the same after it came back as a new row, and nothing to read in it. */
const markOf = (email: Message): string => createHash('sha256').update(email.messageId || email.id).digest('base64url').slice(0, 22);

/** Whether it was filed before, or put back into the Inbox by the user. THROWS when that cannot be read. */
export function isSettled(accountId: string, email: Message): boolean {
  return readList(ACCOUNT_RUN_MARKS.spamSettled, accountId).includes(markOf(email));
}

/** Never file these (again) in the background. THROWS when that cannot be stored. */
export function settle(accountId: string, emails: Message[]): void {
  changeList(ACCOUNT_RUN_MARKS.spamSettled, accountId, { add: emails.map(markOf) });
}

/** The user put these (back) into the Inbox: they stay there, whatever their text turns out to say. Never fails the move. */
export async function keepInInbox(storage: Pick<FilingStorage, 'getEmail'>, emailIds: string[]): Promise<void> {
  try {
    const accountId = [...getAllAccountRuntimes()].find(([, runtime]) => (runtime.storage as unknown) === storage)?.[0];
    if (accountId === undefined) return;
    const emails: Message[] = [];
    for (const id of emailIds) {
      const email = await storage.getEmail(id);
      if (email) emails.push(email);
    }
    if (emails.length > 0) settle(accountId, emails);
  } catch (error) {
    logger.warn('mail put back into the Inbox could not be noted:', errorDiagnostic(error));
  }
}

/** File one message: its tag, its folder here, and the same move on the server. */
export async function fileAsSpam(
  storage: FilingStorage, engine: FilingEngine | null,
  row: Pick<EmailRecord, 'id' | 'uid' | 'folderId' | 'tags'>, folders: FolderRecord[],
): Promise<void> {
  const tagged = hasTag(row.tags, 'spam') ? row.tags : addTag(row.tags, 'spam');
  const moved = computeFilterActionResult({ tags: tagged, folderId: row.folderId }, [{ type: 'moveToSpam' }], folders);
  const file = () => storage.updateEmail(row.id, { tags: moved.tags, folderId: moved.folderId });
  const from = folders.find((folder) => folder.id === row.folderId);
  if (moved.changed && engine && from) await fileThenSend((hooks) => engine.moveToSpam(from.path, row.uid, row.id, hooks), file);
  else await file();
}

/** What the user did with it, here or in another mail program. */
const TOUCHED = ['read', 'answered', 'starred', 'snoozed', 'was_snoozed'];

/** Whether it still stands in the Inbox as it arrived, marked, and nobody has had a say in it. */
async function isUntouchedSpam(storage: LateFilingStorage, email: EmailRecord, folders: FolderRecord[], nowSec: number): Promise<boolean> {
  const at = folders.find((folder) => folder.id === email.folderId);
  if (!at || classifyFolder(at) !== 'inbox' || !(email.uid > 0)) return false;
  if (!hasTag(email.tags, 'spam') || !isSpamScore(email.spamScore) || email.spamUserVerdict) return false;
  if (TOUCHED.some((tag) => hasTag(email.tags, tag)) || email.snoozeUntil || wasOpened(email.id)) return false;
  if (email.date < nowSec - LATE_FILING_WINDOW_S) return false;
  // As when mail arrives: trust is not for a message that failed its authentication.
  return failedAuthentication(email.authStatus) || !(await storage.isTrustedSender(email.fromAddress));
}

export interface LateFilingTarget {
  storage: LateFilingStorage;
  engine: FilingEngine | null;
  /** The account's id. */
  label: string;
}

/**
 * Look at one account's waiting mail and file it. Answers how many messages were filed; a
 * failure is logged and leaves the message where it is, to be tried again.
 */
export async function fileLateSpam(
  { storage, engine, label: accountId }: LateFilingTarget, nowSec: number, breathe: () => Promise<boolean> = createLoopYielder(),
): Promise<number> {
  let filed = 0;
  const failures: unknown[] = [];
  try {
    const waiting = readList(ACCOUNT_RUN_MARKS.spamWaiting, accountId);
    if (waiting.length === 0) return 0;
    const folders = await storage.getFolders();
    const hasSpamFolder = !!findFolderByType(folders, 'spam');
    const done: string[] = [];
    for (const id of waiting) {
      await breathe();
      try {
        // Read just before it is moved: a pass gives way to other work, and to the user.
        const email = await storage.getEmail(id);
        const fileIt = !!email && hasSpamFolder && await isUntouchedSpam(storage, email, folders, nowSec) && !isSettled(accountId, email);
        if (fileIt) {
          // Moved here alone, the next sync would bring it back without a word.
          if (!engine) continue;
          // Noted first: filed and forgotten, it would be filed again after the user took it back.
          settle(accountId, [email]);
          try {
            await fileAsSpam(storage, engine, email, folders);
          } catch (error) {
            changeList(ACCOUNT_RUN_MARKS.spamSettled, accountId, { out: [markOf(email)] });
            throw error;
          }
          filed += 1;
        }
        done.push(id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (done.length > 0) changeList(ACCOUNT_RUN_MARKS.spamWaiting, accountId, { out: done });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) {
    logger.warn(`${accountLogLabel(accountId)}: mail its text gave away as spam could not be filed (${failures.length} failure(s), tried again):`, errorDiagnostic(failures[0]));
  }
  if (filed > 0) {
    logger.info(`${accountLogLabel(accountId)}: filed ${filed} message(s) whose body was spam`);
    try { await storage.recalculateFolderCounts(); } catch { /* a recount hiccup is not a failed filing */ }
  }
  return filed;
}
