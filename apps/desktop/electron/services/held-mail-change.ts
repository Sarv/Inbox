/**
 * A mail change the user can still take back.
 *
 * The change is made at once: the local row is where the user put it, and the
 * server command stands in the account's durable operation queue, marked "not
 * before now + the Undo time". So nothing depends on the window staying open —
 * quit, crash or reload in those seconds and the server is told at the next
 * connect. Undo removes the queue row and puts the local row back.
 *
 * What is kept here, in memory, is only what Undo needs: which queue rows to
 * cancel and where each email was. It is gone after the Undo time (or a
 * restart), and then there is nothing left to undo.
 */
import { randomUUID } from 'crypto';

import { addTag, createLogger, errorDiagnostic, failureCause, hasTag, isFindableId, removeTag, usableUidValidity, UserFacingError, type EmailRecord, type FolderRecord, type HeldOperation, type IEmailStorage } from '@sarvinbox/core';

import { keepInInbox } from './late-spam-filing';
import { withSnoozeBack } from './snooze-back';

const logger = createLogger('held-mail-change');

/** How long the user can press Undo. The window shows its message for the same time. */
export const UNDO_WINDOW_MS = 5000;

/** Main forgets the change a moment later, so a click in the last instant still finds it. */
const FORGET_GRACE_MS = 250;

/** What Undo answers when the change has already been handed to the server. */
export const UNDO_TOO_LATE_MESSAGE = 'It is too late to undo this. If the email is in Trash, you can still move it back from there.';

/** What Undo answers when the email has been moved again since. Nothing is taken back. */
export const MOVED_ON_MESSAGE = 'This email has been moved again since, so there is nothing left to undo.';

/** What a move is answered when the mail server is deleting the email right now. */
export const BEING_DELETED_MESSAGE = 'It is too late to move this email. The mail server is already deleting it.';

/** What a move is answered when the email cannot be found again after the one that still waits. */
export const STILL_MOVING_MESSAGE = 'This email is still being moved. Try again in a moment.';

/** What the user is told when a change could not be written down. Nothing was changed. */
export const CHANGE_NOT_STORED_MESSAGE = 'This account is not ready for changes yet. Try again in a moment.';

/** The storage a held change touches — structural, so tests can fake it. */
export interface HeldChangeStorage {
  getEmail(id: string): Promise<EmailRecord | null>;
  getFolder(id: string): Promise<FolderRecord | null>;
  updateEmail(id: string, updates: Partial<EmailRecord>): Promise<void>;
  recalculateFolderCounts(folderPaths?: string[]): Promise<void>;
}

/** The storage that knows what still waits for the server. */
export type WaitingChangeStorage = Pick<IEmailStorage, 'getPendingOperations'>;

/** The two calls of the account's OperationQueue it needs. */
export interface HeldChangeQueue {
  hold(operations: HeldOperation[], holdMs: number): Promise<number[]>;
  cancelHeld(ids: number[]): Promise<number[]>;
}

/** Where one email was before the change, and the queue row that tells the server about it. */
export interface PreviousPlace {
  emailId: string;
  folderId: string;
  /** Null when its folder row is gone: only the folder id is put back. */
  folderPath: string | null;
  /** Whether it carried its folder's own tag (a Gmail row need not). */
  tagged: boolean;
  /** Whether it already carried the tag of the folder it was moved to. */
  hadDestinationTag: boolean;
  uid: number | null;
  /** The UID space that number belongs to. */
  uidValidity: number | null;
  /** The snooze it had: the move to Trash ends it. */
  snooze: Pick<EmailRecord, 'tags' | 'snoozeUntil' | 'snoozeOriginalTags'>;
}

/** One email of a change: where it was, and what the server is to be told. */
interface HeldRow extends PreviousPlace {
  /** Null: a row the server was never told about. */
  operationId: number | null;
  /** What `operationId` says, to say it again when an Undo gets stuck half way. */
  operation?: HeldOperation | null;
}

interface HeldMailChange {
  storage: HeldChangeStorage;
  queue: HeldChangeQueue | null;
  /** The folder the emails were re-filed to; null when the rows were left as they were. */
  filedIn: { id: string; path: string } | null;
  rows: HeldRow[];
  /**
   * What may only happen once the user has kept the change, for the emails it
   * stands for: runs when the Undo time is over, or at once for the part of a
   * change that Undo came too late for.
   */
  settle: (emailIds: string[]) => Promise<void>;
}

const held = new Map<string, { change: HeldMailChange; timer: ReturnType<typeof setTimeout> }>();

/** Where `email` is now, for Undo. `destinationPath` is the folder it is about to go to. */
export function previousPlace(
  email: Pick<EmailRecord, 'id' | 'folderId' | 'tags' | 'snoozeUntil' | 'snoozeOriginalTags'> & { uid?: number | null },
  folder: Pick<FolderRecord, 'path' | 'uidValidity'> | null,
  destinationPath?: string,
): PreviousPlace {
  return {
    emailId: email.id,
    folderId: email.folderId,
    folderPath: folder?.path ?? null,
    tagged: !!folder && hasTag(email.tags, folder.path),
    hadDestinationTag: !!destinationPath && hasTag(email.tags, destinationPath),
    uid: email.uid && email.uid > 0 ? email.uid : null,
    uidValidity: usableUidValidity(folder?.uidValidity),
    snooze: { tags: email.tags, snoozeUntil: email.snoozeUntil, snoozeOriginalTags: email.snoozeOriginalTags },
  };
}

/**
 * Whether the server can be told about this email: it has a number in its
 * folder, or an id the queue can find it by (a move of it that has not finished
 * yet leaves it without a number for a while). A mail that shares its Message-ID
 * with another one is found too, by the mail itself.
 */
export function hasServerIdentity(email: { uid?: number | null; messageId?: string | null }): boolean {
  return !!(email.uid && email.uid > 0) || isFindableId(email.messageId);
}

/**
 * Write a server change down, then make it here. When the second half fails
 * the first is taken back, so neither ever stands alone. Answers the queue row.
 */
export async function storeThenFile(queue: HeldChangeQueue, operation: HeldOperation, file: () => Promise<void>): Promise<number> {
  const [operationId] = await queue.hold([operation], UNDO_WINDOW_MS);
  try {
    await file();
  } catch (error) {
    await queue.cancelHeld([operationId]);
    throw error;
  }
  return operationId;
}

/** Whether an earlier change of this email still waits for the server, so that it is not there yet where its row is. */
export async function waitsForServer(storage: WaitingChangeStorage, email: Pick<EmailRecord, 'id' | 'messageId'>): Promise<boolean> {
  return (await storage.getPendingOperations()).some((op) =>
    (!!op.messageId && op.messageId === email.messageId)
    || Object.values((op.data as { emailIdsByUid?: Record<string, string> } | null)?.emailIdsByUid ?? {}).includes(email.id));
}

/**
 * Those of `emails` that cannot be moved now: an earlier move of them still
 * waits, and they have no Message-ID, so the next one could not find them after
 * it. Moved here alone, the list would say one thing for good and the server another.
 */
export async function stillBeingMoved(
  storage: WaitingChangeStorage, emails: ReadonlyArray<Pick<EmailRecord, 'id' | 'messageId'> & { uid?: number | null }>,
): Promise<Set<string>> {
  const waiting = new Set<string>();
  for (const email of emails) if (!hasServerIdentity(email) && await waitsForServer(storage, email)) waiting.add(email.id);
  return waiting;
}

/**
 * The user moves or copies an email out of Trash while its "delete forever"
 * still waits: what they did last counts, so the delete is taken back first.
 * Works from the stored queue, so also after a restart. Throws a sentence for
 * the user when the server has already been told.
 */
export async function withdrawDeleteForever(
  storage: WaitingChangeStorage,
  queue: HeldChangeQueue,
  email: Pick<EmailRecord, 'messageId'> & { uid?: number | null },
  folderPath: string,
): Promise<void> {
  const waiting = (await storage.getPendingOperations())
    .filter((op) => op.type === 'delete' && op.folderPath === folderPath && typeof op.notBefore === 'number'
      && (op.messageId ? op.messageId === email.messageId : op.uid === email.uid))
    .map((op) => op.id);
  if (waiting.length === 0) return;
  const cancelled = new Set(await queue.cancelHeld(waiting));
  // Nothing of it is left to finish here either: the local copy stays.
  for (const { change } of held.values()) {
    change.rows = change.rows.filter((row) => row.operationId === null || !cancelled.has(row.operationId));
  }
  if (cancelled.size < waiting.length) throw new UserFacingError(BEING_DELETED_MESSAGE);
}

/** Finish a change for the emails that are still where it put them: one the user has moved again since is not its any more. */
async function settle(change: HeldMailChange, rows: HeldRow[]): Promise<void> {
  try {
    const emailIds: string[] = [];
    for (const row of rows) {
      const email = await change.storage.getEmail(row.emailId);
      if (!email || email.folderId === (change.filedIn?.id ?? row.folderId)) emailIds.push(row.emailId);
    }
    if (emailIds.length > 0) await change.settle(emailIds);
  } catch (error) {
    logger.error('[HeldChange] could not finish a change:', errorDiagnostic(error));
  }
}

/** Remember a change that has been made, for as long as it can be undone. Answers the id Undo is asked with. */
export function rememberHeldChange(change: HeldMailChange): string {
  const undoId = randomUUID();
  const timer = setTimeout(() => {
    held.delete(undoId);
    void settle(change, change.rows);
  }, UNDO_WINDOW_MS + FORGET_GRACE_MS);
  // Never what keeps the app alive on quit: the server change is on disk.
  timer.unref?.();
  held.set(undoId, { change, timer });
  return undoId;
}

/** Put one email back where it was, snoozed if it was: only that, flags changed since (read, starred) stay. */
async function putBack(storage: HeldChangeStorage, filedIn: { id: string; path: string }, place: HeldRow): Promise<void> {
  const row = await storage.getEmail(place.emailId);
  if (!row || row.folderId !== filedIn.id) return;
  let tags = row.tags || '||';
  if (!place.hadDestinationTag) tags = removeTag(tags, filedIn.path);
  if (place.tagged && place.folderPath) tags = addTag(tags, place.folderPath);
  await storage.updateEmail(place.emailId, {
    folderId: place.folderId, ...withSnoozeBack(place.snooze, tags), uid: await sameNumbers(storage, place) ? place.uid : null,
  } as Partial<EmailRecord>);
}

/** Whether the email's folder still counts the way it did: only then is its old number good. */
async function sameNumbers(storage: HeldChangeStorage, place: HeldRow): Promise<boolean> {
  const folder = await storage.getFolder(place.folderId);
  return !!folder && usableUidValidity(folder.uidValidity) === place.uidValidity;
}

/**
 * An email whose row could not be put back, although its server change was
 * already taken back: here it is still deleted, so the server is told so after
 * all. Without that the two would disagree with nothing left to settle it.
 */
async function sendAgain({ storage, queue }: HeldMailChange, place: HeldRow): Promise<void> {
  if (!place.operation || !queue) return;
  try {
    const byNumber = await sameNumbers(storage, place).catch(() => false);
    // An old number may name another email by now; the Message-ID never does.
    await queue.hold([byNumber ? place.operation : { ...place.operation, uid: 0, data: null }], 0);
  } catch (error) {
    logger.error('[HeldChange] a change that could not be undone could not be stored again:', errorDiagnostic(error));
  }
}

/**
 * Undo. Takes the server changes back first — the queue alone decides which of
 * them still can be — and then puts those emails where they were. A row that
 * has moved on meanwhile (another action, a sync) keeps its new place, and its
 * server change: the later move counts on that one having run. Throws a
 * sentence for the user when nothing could be undone.
 */
export async function undoHeldChange(undoId: string): Promise<{ undoneIds: string[]; keptIds: string[] }> {
  const entry = held.get(undoId);
  if (!entry) throw new UserFacingError(UNDO_TOO_LATE_MESSAGE);
  // Out of the map before anything is awaited: neither a second click nor the
  // timer can act on it any more.
  held.delete(undoId);
  clearTimeout(entry.timer);
  const { change } = entry;
  const { storage, filedIn, queue } = change;

  const here: HeldRow[] = [];
  const undone: HeldRow[] = [];
  let movedOn = change.rows.length === 0; // taken out by a later move
  let cancelled: Set<number>;
  try {
    for (const row of change.rows) {
      const email = filedIn ? await storage.getEmail(row.emailId) : null;
      if (!email || email.folderId === filedIn!.id) here.push(row);
      else if (email.folderId === row.folderId) undone.push(row); // back already
      else movedOn = true;
    }
    const operationIds = here.flatMap((row) => (row.operationId === null ? [] : [row.operationId]));
    cancelled = new Set(operationIds.length > 0 && queue ? await queue.cancelHeld(operationIds) : []);
  } catch (error) {
    // The store could not be asked: the queue rows are still there and will
    // run, so the change stands. Never put a row back that the server is about
    // to move.
    await settle(change, change.rows);
    throw error;
  }

  // Already on its way to the server: there the user's change stands.
  const stands = here.filter((row) => row.operationId !== null && !cancelled.has(row.operationId));
  let failure: unknown = null;
  for (const place of here) {
    if (stands.includes(place)) continue;
    try {
      // Once more when the first try fails: a busy database is soon free.
      if (filedIn) await putBack(storage, filedIn, place).catch(() => putBack(storage, filedIn, place));
      undone.push(place);
    } catch (error) {
      failure = error;
      await sendAgain(change, place);
      stands.push(place);
    }
  }
  await settle(change, stands);
  if (undone.length === 0) throw failure ?? new UserFacingError(movedOn ? MOVED_ON_MESSAGE : UNDO_TOO_LATE_MESSAGE);

  try {
    await storage.recalculateFolderCounts();
  } catch (error) {
    logger.warn(`[HeldChange] folder recount after Undo failed: ${failureCause(error)}`);
  }
  const undoneIds = undone.map((row) => row.emailId);
  await keepInInbox(storage, undoneIds);
  return { undoneIds, keptIds: change.rows.map((row) => row.emailId).filter((id) => !undoneIds.includes(id)) };
}
