/**
 * Move several messages of one folder to another, here and on the server, so
 * that the two agree whatever happens. The bulk actions of the list and
 * "apply to existing" of a filter both go through it.
 */
import { addTag, createLogger, errorDiagnostic, removeTag, undoTagChange, type ActionHooks, type EmailRecord } from '@sarvinbox/core';

import { hasServerIdentity } from './held-mail-change';
import { withSnoozeBack } from './snooze-back';

const logger = createLogger('refile-messages');

/** What the re-filing writes. `uid: null` drops a number that names the message in its old folder only. */
export interface RefileStorage {
  getEmail(id: string): Promise<Pick<EmailRecord, 'folderId' | 'tags'> | null>;
  updateEmail(id: string, updates: { folderId?: string; uid?: number | null } & Partial<Pick<EmailRecord, 'tags' | 'snoozeUntil' | 'snoozeOriginalTags'>>): Promise<void>;
}

/**
 * The server UIDs of the rows a bulk move sends, with each row's id beside it.
 * Moves re-file the local rows first (which clears their UIDs), so the row id
 * is how the queue learns which message each UID is: after a server-side
 * UIDVALIDITY reset it finds the message again by its Message-ID instead of
 * moving whatever the old number names now. A row whose number is not known here
 * (an earlier move of it still waits, or its folder was just numbered anew) goes
 * as 0 with its id: the queue finds it by its Message-ID as well. Only a row with
 * neither has nothing to send.
 */
export function serverTargets(
  items: ReadonlyArray<{ id: string; uid?: number | null; email?: { messageId?: string | null } }>,
): { uids: number[]; ids: string[] } {
  const sendable = items.filter((item) => hasServerIdentity({ uid: item.uid, messageId: item.email?.messageId }));
  return { uids: sendable.map((item) => (item.uid && item.uid > 0 ? item.uid : 0)), ids: sendable.map((item) => item.id) };
}

/** One selected message of a bulk action, with the folder it is filed in. */
export interface BulkItem {
  id: string;
  uid?: number;
  folderId: string;
  folderPath: string;
  /** The stored row as it was before the action. */
  email: Partial<EmailRecord> & Pick<EmailRecord, 'folderId'>;
}

export interface RefileHooks {
  /** The row's own tags as the action wants them, before the folder change. */
  tagsOf?: (tags: string, item: BulkItem) => string;
  /** The messages stay where they are and are in the new folder as well. */
  isCopy?: boolean;
  /** Run once the rows stand in the new folder, before the server hears of it. */
  onPlaced?: () => void | Promise<void>;
  /** Run when the move was refused, with the messages that are back where they were. */
  onPutBack?: (items: BulkItem[]) => Promise<void>;
  /** Run as well when it was the mail server that refused. */
  onRefused?: () => void;
}

/**
 * Take the change back from one row, and nothing else. A slow server refuses
 * long after the click, and what the user did to the mail in between (a label, a
 * star) stays. So does another move of it: that one says where the mail is now.
 * `written` are the tags the change gave the row, `filedIn` the folder it was
 * filed in (null: a copy, which leaves it where it is). Answers whether the row
 * is as it was before the change.
 */
async function putBack(storage: RefileStorage, { id, email }: BulkItem, written: string, filedIn: string | null): Promise<boolean> {
  const now = await storage.getEmail(id);
  if (!now || (filedIn !== null && now.folderId !== filedIn)) return false;
  const tags = undoTagChange(now.tags || '||', email.tags || '||', written);
  await storage.updateEmail(id, filedIn === null
    ? { tags } : { folderId: email.folderId, ...withSnoozeBack(email, tags), uid: email.uid ?? null });
  return true;
}

/**
 * Re-file messages of ONE folder and queue their server move, so that the list
 * and the server agree afterwards whatever happens. The moves of all of them
 * are stored first, the rows follow, and only then is the server told: a quit
 * at any moment leaves everything as it was, or a move that goes on at the next
 * start. A move that could not be stored changes nothing. One that the queue
 * refused (or a row that could not be written) puts every row back where it
 * was, and only that: see {@link putBack}. Both are answered `failed`.
 *
 * The rows' own server number is dropped: a source UID means nothing in the
 * destination. The queue writes the new one back by row id.
 */
export async function refileGroup(
  storage: RefileStorage,
  items: BulkItem[],
  dest: { id: string; path: string },
  enqueue: (uids: number[], ids: string[], hooks: ActionHooks) => Promise<unknown> | undefined,
  { tagsOf = (tags) => tags, isCopy = false, onPlaced, onPutBack, onRefused }: RefileHooks = {},
): Promise<'success' | 'queued' | 'failed'> {
  /** The rows filed so far, each with the tags it was given. */
  const placed: Array<{ item: BulkItem; tags: string }> = [];
  let step = 'storing' as 'storing' | 'filing' | 'sending';
  const file = async () => {
    step = 'filing';
    for (const item of items) {
      const own = tagsOf(item.email.tags || '||', item);
      const tags = addTag(isCopy ? own : removeTag(own, item.folderPath), dest.path);
      await storage.updateEmail(item.id, isCopy ? { tags } : { folderId: dest.id, tags, uid: null });
      placed.push({ item, tags });
    }
    await onPlaced?.();
    step = 'sending';
  };
  try {
    // Handed over whatever the connection state: the queue stores the move and
    // replays it on reconnect.
    const target = serverTargets(items);
    const outcome = target.uids.length > 0 ? await enqueue(target.uids, target.ids, { file, takesBack: true }) : 'success';
    if (outcome === undefined || outcome === 'failed') throw new Error('the move was not accepted');
    // Nothing the server can be asked about: moved here only.
    if (step === 'storing') await file();
    return outcome === 'queued' ? 'queued' : 'success';
  } catch (error) {
    logger.error(`Bulk move of ${items.length} message(s) failed while ${step}:`, errorDiagnostic(error));
    const back: BulkItem[] = [];
    for (const { item, tags } of placed) {
      try {
        if (await putBack(storage, item, tags, isCopy ? null : dest.id)) back.push(item);
      } catch (rollbackError) {
        logger.error('Bulk move rollback failed:', errorDiagnostic(rollbackError));
      }
    }
    if (step !== 'storing') await onPutBack?.(back);
    if (step === 'sending') onRefused?.();
    return 'failed';
  }
}
