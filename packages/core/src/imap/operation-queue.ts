// Operation Queue - Crash-safe persist-first batched pipeline for all IMAP operations

import { createHash } from 'node:crypto';

import { findFolderByType, isAllMailSuperset, isDraftsFolder, isSentFolder, isSpamFolder, isTrashFolder, type ClassifiableFolder } from '../config/folder-mapping';
import { IMAPError, type IIMAPClient, type IMAPFolder } from '../types/imap';
import type { IEmailStorage, PendingOperationRecord, RowIdentity } from '../types/storage';
import { existingCategoryClassification } from '../utils/category-authority';
import { errorDiagnostic, failureCause } from '../utils/error-diagnostic';
import { refreshCountsForFolders } from '../utils/folder-counts';
import { categorySlugFromLabel, GMAIL_CLASSIFICATION_CATEGORY_SLUGS, type KnownCategory } from '../utils/gmail-labels';
import { originalMessageId } from '../utils/id';
import { categoryLogLabel, folderLogLabel, labelLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdKey, messageIdSearchValue } from '../utils/message-id';
import { isSpamProtectedEmail } from '../utils/spam-protection';
import { addTag, hasTag, removeTag } from '../utils/tags';
import { usableUidValidity } from '../utils/uid-validity';

import { expungeExactly } from './expunge-exactly';
import { flattenFolders } from './flatten-folders';
import { isMailboxMissing, isMessageGoneError, isTransientFailure, extractOpFailureDetail } from './imap-errors';
import { cleanUpLabelFolders, type LabelCleanupReport, type MadeCopies, type RemovedCopy } from './label-cleanup';
import { forgetLabelMailboxes, isSarvLabelPath, resolveLabelStrategy, SARV_LABEL_PARENT, type CategoryFiling, type FolderLabelMode } from './label-strategy';
import { isStoredAs } from './mail-identity';
import { ActionNotPlacedError, ENVELOPE_ONLY, findMessages, isFindableId, isServerMessageId, leaveOutOtherMail, uidsByMessageId, uidsByStoredId, uidsOfStoredMail, type Lookup, type LookupFolder, type ServerFolders } from './message-lookup';
import { withFolderSelected } from './with-folder';

/**
 * Operation types
 */
export type OperationType =
  | 'markRead'
  | 'markUnread'
  | 'markStarred'
  | 'markUnstarred'
  | 'markAnswered'
  | 'markForwarded'
  | 'setImportance'
  | 'move'
  | 'copy'
  | 'moveToTrash'
  | 'moveToSpam'
  | 'archive'
  | 'delete'
  | 'setLabel'
  | 'removeLabel'
  | 'applyCategoryLabel'
  | 'removeCategoryLabel'
  | 'setCategorySelection'
  | 'removeGmailLabels'
  | 'readBack';

/**
 * Queued operation — uses numeric SQLite rowid as ID
 */
export interface QueuedOperation {
  id: number;
  type: OperationType;
  folderPath: string;
  uid: number;
  data?: any;
  retryCount: number;
  queuedAt: number;
  /** See {@link UidSpace.uidValidity}. */
  uidValidity: number | null;
  /** Unix seconds the row was persisted (a stored row's `created_at`). */
  createdAt?: number;
  /** The message's Message-ID when it was queued; null = not known. */
  messageId?: string | null;
  /** Unix seconds before which the server must not be told (the user's Undo
   *  time); null once it may run. See {@link OperationQueue.hold}. */
  notBefore?: number | null;
}

/** One server change for {@link OperationQueue.hold}. `emailId` names the local
 *  row it is for, `messageId` the message itself when there is no row. */
export interface HeldOperation {
  type: OperationType;
  folderPath: string;
  /** Its UID; 0 for a message known only by `messageId` (a move of it is still
   *  on its way), which is then found by that when the change runs. */
  uid: number;
  data?: Record<string, unknown> | null;
  emailId?: string;
  messageId?: string;
}

/**
 * Who an action is for, beyond its UID: the local row (a caller that has
 * already re-filed the row passes its id, as its UID is cleared by then), or
 * the Message-ID itself when no row is left (a discarded draft).
 */
export interface OperationTarget {
  emailId?: string;
  messageId?: string;
}

/** What a caller wants done around an action, beside the action itself. */
export interface ActionHooks {
  /**
   * Make the change on this computer. Runs once the action is on disk and before
   * the server hears of it, so a quit at any moment leaves the two in agreement:
   * nothing has happened yet, or the server is told at the next start. When it
   * fails the action is taken back and the caller gets the error. Not run when
   * there was nothing to store, as none of the messages can be named to the server.
   */
  file?: () => Promise<void>;
  /**
   * The caller undoes the change here when the server refuses it at once, and
   * tells the user. Nothing of it stays among the failed actions then: a change
   * the user was told did not happen must not be made by a later "Retry all".
   */
  takesBack?: boolean;
}

/**
 * The UID space an operation's UIDs were read in.
 *
 * A UID names a message only under its folder's UIDVALIDITY. When a server
 * resets a folder (a rebuilt mailbox, a provider migration) the same numbers
 * are handed to other messages, and the queue replays right after connect —
 * before the folder sync has noticed. Every UID-addressed command therefore
 * checks the live mailbox's UIDVALIDITY against this first.
 */
export interface UidSpace {
  /**
   * The folder's stored UIDVALIDITY when the operation was queued. 0 = the
   * folder had none (its server never gave a usable one — nothing to check);
   * null = not recorded (a row from before v107, or written by an older build),
   * so the UID is re-resolved by Message-ID before use.
   */
  uidValidity: number | null;
  /** Unix seconds each UID's operation was queued (its row's `created_at`).
   *  For an operation with no recorded space, compared with the folder's
   *  `rekeyedAt`: the UID still means what it meant only if the folder took no
   *  new UID space at or after that. */
  queuedAtByUid?: Record<number, number>;
  /** The Message-ID recorded for each UID when it was queued. */
  messageIdByUid?: Record<number, string>;
  /** The row of each UID's operation. */
  operationIdByUid?: Record<number, number>;
}

/** UIDs an operation may act on after the UID-space check, and the Message-ID
 *  of each one when it is known (or the row ids the operation carried). */
interface VerifiedUids {
  uids: number[];
  emailIdsByUid?: Record<string, string>;
  messageIdByUid?: Record<number, string>;
  /** What each UID was queued under, where that is another number (or a Message-ID key). */
  queuedAs?: Record<number, number>;
  /** Queued, and not to be acted on in the folder: no message there carries their Message-ID, or several do. */
  absent?: MissingMessage[];
}

/** A message an operation is for that is not in its folder on the server any more. */
interface MissingMessage {
  /** What the operation was queued under. A number (> 0) also proves that the server had it. */
  queuedUid: number;
  /** Null when nothing says which message it was: it cannot be looked for then. */
  messageId: string | null;
}

/** An action that is done, except for the messages queued under `uids`: `cause` kept it from them. */
class ActionUnfinishedError extends Error {
  constructor(readonly uids: number[], readonly cause: unknown) {
    super('The action is not done for every message');
    this.name = 'ActionUnfinishedError';
  }
}

/** Why an action failed, and for which UIDs of its batch: all, unless the error names the ones it is about. */
function failureOf(error: unknown): { reason: unknown; isAbout: (uid: number) => boolean } {
  const named = error instanceof ActionUnfinishedError || error instanceof ActionNotPlacedError ? new Set(error.uids) : null;
  return {
    reason: error instanceof ActionUnfinishedError ? error.cause : error,
    isAbout: (uid) => named?.has(uid) ?? true,
  };
}

/** A command on messages of the selected mailbox; answers the UIDs it found nothing for. */
type MessageCommand = (uids: number[], target: VerifiedUids) => Promise<number[] | void>;

/**
 * A folder as it was before the first COPY into it for an action: what has this
 * number there, or a higher one, came after that.
 */
interface DestinationMark { path: string; uidNext: number; uidValidity: number }

/** Where a {@link DestinationMark} is kept in an action's stored data. It names a folder, so a renamed one is written there too. */
export const DESTINATION_MARK_KEY = 'destinationBefore';

/** Messages found again: their UIDs there, which messages they are, and what each was queued under. */
interface FoundMessages extends VerifiedUids {
  messageIdByUid: Record<number, string>;
  queuedAs: Record<number, number>;
}
const newTarget = (): FoundMessages => ({ uids: [], messageIdByUid: {}, queuedAs: {} });

/** What the action on this message was queued under. */
const queuedUid = (target: Pick<VerifiedUids, 'queuedAs'>, uid: number): number => target.queuedAs?.[uid] ?? uid;

/**
 * The key a delete addressed by its Message-ID alone is queued under, in place
 * of a UID: a Gmail draft filed under All Mail (its row holds All Mail's
 * number, not a Drafts one), a draft whose server copy this database never saw.
 * Negative, so it can never be taken for a server UID: every UID is > 0, the
 * pending-UID guards count only those, and the queue finds anything else by
 * its Message-ID before a command is sent (`verifyUidSpace`). Derived from the
 * Message-ID, so discarding the same draft twice queues one delete (pending
 * operations are unique on type + folder + uid); 48 bits, so two drafts do not
 * share one.
 */
export function messageIdOperationKey(messageId: string): number {
  return -(createHash('sha256').update(messageIdKey(messageId)).digest().readUIntBE(0, 6) + 1);
}

/** What names the message of a queued operation: its number in the folder, and
 *  its Message-ID, which also names it in the folder an earlier one moves it to. */
function messageNames(op: Pick<QueuedOperation, 'folderPath' | 'uid' | 'messageId'>): string[] {
  return [`${op.folderPath}|${op.uid}`, ...(op.messageId ? [op.messageId] : [])];
}

/** An action on its way to the server. A later one on the same message is saved
 *  after it and sent after it. Neither promise ever rejects. */
interface ActionTurn {
  saved: Promise<void>;
  settled: Promise<void>;
}

/** Whether this is a category the app writes to the server by itself: nobody asked for it, so nobody waits for its answer. */
const isCategoryMirror = (op: { type: string }): boolean => op.type === 'applyCategoryLabel';

/** What a sent reply or forward leaves on the message it is about. Other mail
 *  apps show it; the user did not ask for it by itself and never hears of it. */
const ANSWER_MARKS: { readonly [type in OperationType]?: string } = { markAnswered: '\\Answered', markForwarded: '$Forwarded' };

/** What an action changes about a message on this computer, as far as the server can answer for it. */
type Aspect = 'place' | 'read' | 'star';

/** A change of mail that is discarded is put right here by asking the server about this. A category stays the user's own choice. */
const ASPECT_OF: { readonly [type in OperationType]?: Aspect } = {
  move: 'place', copy: 'place', moveToTrash: 'place', moveToSpam: 'place', archive: 'place', delete: 'place', setLabel: 'place',
  markRead: 'read', markUnread: 'read', markStarred: 'star', markUnstarred: 'star',
};

/** The data of a `readBack`: what to ask about, and where the message may be beside its old folder. */
interface ReadBack {
  aspect: Aspect;
  destPath?: string;
  /** For mail without a Message-ID: its number in the old folder, and its row. */
  uid?: number;
  emailId?: string;
}

/** A message on the server, as one of its folders shows it. */
interface ServerCopy { uid: number; flags: string[] }

/** One message, in the UID space its mirror was asked for in. */
const mirrorKey = (folderPath: string, uid: number, data: { uidValidity?: number } | null): string => `${data?.uidValidity}|${uid}|${folderPath}`;

/** An operation's UID for a log line: a key derived from a Message-ID is not
 *  one, and is not written (it is mail metadata, hashed). */
function uidForLog(uid: number): string {
  return uid > 0 ? `UID ${uid}` : 'a message queued by Message-ID';
}

/**
 * Whether `folder` took a UID space (the sync's re-key, or the first
 * UIDVALIDITY it stored) at or after `unixSeconds`. The same second counts:
 * the clock cannot order the two. Anything but a clean earlier time is a yes —
 * this answers whether a UID read before then may still be trusted.
 */
function rekeyedSince(folder: { rekeyedAt?: number | null }, unixSeconds: number): boolean {
  const at = folder.rekeyedAt;
  if (at === null || at === undefined) return false;
  return !(typeof at === 'number' && at < unixSeconds);
}

/**
 * Operation result
 */
export type OperationResult = 'success' | 'queued' | 'failed';

/**
 * Queue configuration
 */
export interface QueueConfig {
  maxRetries: number;
  retryDelayMs: number;
}

const DEFAULT_CONFIG: QueueConfig = {
  maxRetries: 3,
  retryDelayMs: 1000,
};

/**
 * Special folder types
 */
type SpecialFolderType = 'trash' | 'spam' | 'archive' | 'sent' | 'drafts';

/**
 * Folder name mappings by type
 */
const FOLDER_MAPPINGS: Record<SpecialFolderType, { names: string[]; specialUse: string[] }> = {
  trash: {
    names: ['[Gmail]/Trash', 'Trash', 'Deleted Items', 'Deleted', '[Gmail]/Bin'],
    specialUse: ['\\Trash'],
  },
  spam: {
    names: ['[Gmail]/Spam', 'Spam', 'Junk', 'Junk Email', 'Junk E-mail'],
    specialUse: ['\\Junk'],
  },
  archive: {
    names: ['[Gmail]/All Mail', 'Archive', 'Archives'],
    specialUse: ['\\All', '\\Archive'],
  },
  sent: {
    names: ['[Gmail]/Sent Mail', 'Sent', 'Sent Items', 'Sent Messages'],
    specialUse: ['\\Sent'],
  },
  drafts: {
    names: ['[Gmail]/Drafts', 'Drafts', 'Draft'],
    specialUse: ['\\Drafts'],
  },
};

/**
 * Operations of one type, folder and payload. Those are read from the first
 * of them when it runs: a folder can get another name while the queue is at work.
 */
interface OperationBatch {
  type: OperationType;
  ops: QueuedOperation[];
}

/** A leased pool connection: the client to run commands on, plus release (return
 *  it healthy) and poison (discard it — a command may be mid-flight). */
type ConnectionLease = { client: IIMAPClient; release: () => void; poison: () => void };

/**
 * Operation Queue
 *
 * Crash-safe, persist-first, batched pipeline for ALL IMAP operations:
 * - Every operation persists to SQLite BEFORE execution
 * - On success: DELETE from SQLite
 * - On crash: status='executing' rows are retried on next startup
 * - Batch execution: groups ops by (type, folder, dest) into single IMAP calls
 * - No queue size limit (soft warning at 1000+)
 */
export class OperationQueue {
  private config: QueueConfig;
  private queue: QueuedOperation[] = [];
  private processing = false;

  // Dependencies
  private client: IIMAPClient | null = null;
  private storage: IEmailStorage | null = null;
  private isConnected: () => boolean = () => false;
  private isSyncing: () => boolean = () => false;
  // Optional: lease a SEPARATE (pool) connection so latency-sensitive FLAG ops
  // (read/star) reach the server IMMEDIATELY without waiting for the shared sync
  // connection to be free (the primary is command-serialized, so those ops are
  // otherwise deferred behind `!isSyncing()`). Returns null when no pool exists
  // (e.g. a background account) — the primary path is used as the fallback.
  private acquireConnection: (() => Promise<ConnectionLease | null>) | null = null;
  private onConnectionFree: (() => void) | null = null;
  /** How many jobs of the queue run on `client` now. */
  private onOwnConnection = 0;

  // Folder cache
  private folderCache: Map<SpecialFolderType, IMAPFolder> = new Map();

  // Wakes the queue when the next held action's Undo time is over.
  private heldTimer: ReturnType<typeof setTimeout> | null = null;

  /** The read of the saved actions that is under way. */
  private loading: Promise<boolean> | null = null;

  /** Per message (its number in a folder, or its row): the last action taken on it that is not finished. */
  private readonly turns = new Map<string, ActionTurn>();
  /** Rows of the actions among those. */
  private readonly running = new Set<number>();
  /** What a drain has taken out of the queue and not done yet. */
  private readonly draining = new Set<QueuedOperation>();
  /** An action was queued behind one of those: drain once more. */
  private drainAgain = false;
  /** Per action, by its row: its destination as it was before the first COPY. */
  private readonly marks = new Map<number, DestinationMark>();

  constructor(config: Partial<QueueConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Give the queue its database before there is any connection. An action taken
   * while the account has not connected in this session (offline since the
   * start, a background account still waiting its turn) must be written down
   * then and there; without this it was refused before anything was stored.
   */
  attachStorage(storage: IEmailStorage): void {
    this.storage = storage;
  }

  /**
   * Initialize with dependencies
   */
  initialize(deps: {
    client: IIMAPClient;
    storage: IEmailStorage;
    isConnected: () => boolean;
    isSyncing: () => boolean;
    acquireConnection?: () => Promise<ConnectionLease | null>;
    /** Told when nothing of the queue runs on `client` any more. */
    onConnectionFree?: () => void;
  }): void {
    this.client = deps.client;
    this.storage = deps.storage;
    this.isConnected = deps.isConnected;
    this.isSyncing = deps.isSyncing;
    this.acquireConnection = deps.acquireConnection ?? null;
    this.onConnectionFree = deps.onConnectionFree ?? null;
    // WIP: a pooled connection lets latency-sensitive flag ops (read/star) reach
    // the server without waiting behind the sync connection. The leasing path
    // that consumes `acquireConnection` isn't wired yet — this read documents
    // availability and keeps the field from tripping noUnusedLocals meanwhile.
    if (this.acquireConnection) {
      logger.debug('[OperationQueue] pooled connection available for flag ops (leasing not yet wired)');
    }
  }

  /**
   * Get queue length
   */
  get length(): number {
    return this.queue.length;
  }

  /**
   * Check if queue is empty
   */
  get isEmpty(): boolean {
    return this.queue.length === 0;
  }

  /**
   * UIDs in `folderPath` that have a pending (not-yet-round-tripped) operation.
   * Flag reconciliation (syncFlags) must NOT overwrite these — the local change
   * hasn't reached the server yet, so a server-wins pass would revert the user's
   * action (e.g. an email read locally springs back to unread).
   *
   * Unions two sources:
   * - the in-memory queue (fast path), and
   * - the persisted pending_operations rows (durable backstop) with status
   *   pending/executing/failed. The backstop covers the windows where the
   *   in-memory queue is empty but the op is still un-round-tripped: a
   *   dead-lettered ('failed') op, or a mid-drain where `processQueue` has
   *   cleared `this.queue` for the batch it is executing.
   */
  async getPendingUids(folderPath: string): Promise<Set<number>> {
    const uids = new Set<number>();
    const queued = this.queue.filter((op) => op.folderPath === folderPath && op.uid > 0);
    // An op from an older UID space no longer protects its number: after the
    // re-key that number belongs to another message, whose server flags (and
    // relink) it must not hold back. Unreadable store → protect everything.
    const current = queued.some((op) => op.uidValidity)
      ? await this.storedUidValidity(folderPath).catch(() => null)
      : null;
    for (const op of queued) {
      if (op.uidValidity && current && op.uidValidity !== current) continue;
      uids.add(op.uid);
    }
    if (this.storage) {
      try {
        const persisted = await this.storage.getPendingOperationUidsByFolder(folderPath);
        for (const uid of persisted) uids.add(uid);
      } catch (error) {
        // Never fail reconciliation because the backstop query errored — the
        // in-memory set is still a valid (if narrower) guard.
        logger.warn(`getPendingUids: durable backstop query failed for ${folderLogLabel(folderPath)}`, errorDiagnostic(error));
      }
    }
    return uids;
  }

  private onActionFailed?: () => void;

  /** Wire who hears that an action has just joined the failed ones (the Outbox and its number). */
  setOnActionFailed(fn: () => void): void {
    this.onActionFailed = fn;
  }

  private onFolderChanged?: (folderPath: string) => void;

  /** Wire who hears that a folder's list has to be read again (see SyncEngine). */
  setOnFolderChanged(fn: (folderPath: string) => void): void {
    this.onFolderChanged = fn;
  }

  /**
   * The messages with an operation still on its way, by Message-ID: what
   * {@link getPendingUids} cannot name once the server has numbered a folder anew
   * (the waiting archive's UID is from the old numbering, the message it is for
   * is not). With a folder, the operations out of that folder. Without one, all
   * of them, and then an unreadable store throws: that answer decides whether a
   * row may be removed, so "could not read" must never look like "none".
   */
  async getPendingMessageIds(folderPath?: string): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const op of this.queue) {
      if (op.messageId && (folderPath === undefined || op.folderPath === folderPath)) ids.add(op.messageId);
    }
    try {
      for (const id of await this.storage?.getPendingOperationMessageIds?.(folderPath) ?? []) ids.add(id);
    } catch (error) {
      if (folderPath === undefined) throw error;
      logger.warn(`getPendingMessageIds: durable backstop query failed for ${folderLogLabel(folderPath)}`, errorDiagnostic(error));
    }
    return ids;
  }

  // ========== Single Operations (persist-first) ==========

  // `emailId` names the local row; with a UID of 0 (not known here) the message
  // is found by that row's Message-ID (see `keyed`).

  async markAsRead(folderPath: string, uid: number, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('markRead', folderPath, uid, null, { emailId });
  }

  async markAsUnread(folderPath: string, uid: number, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('markUnread', folderPath, uid, null, { emailId });
  }

  async star(folderPath: string, uid: number, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('markStarred', folderPath, uid, null, { emailId });
  }

  async unstar(folderPath: string, uid: number, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('markUnstarred', folderPath, uid, null, { emailId });
  }

  /** Mark a message the user has just replied to, or passed on, as other mail apps do. */
  async markAnswered(folderPath: string, uid: number, how: 'replied' | 'forwarded'): Promise<OperationResult> {
    return this.persistAndExecute(how === 'forwarded' ? 'markForwarded' : 'markAnswered', folderPath, uid, null);
  }

  /** Persist mailbox identity with the action; offline replay must never flag a reused UID. */
  async markImportant(folderPath: string, uid: number, important: boolean): Promise<OperationResult> {
    const folder = await this.storage!.getFolderByPath(folderPath);
    const uidValidity = folder?.uidValidity;
    if (!Number.isSafeInteger(uidValidity) || !uidValidity || uidValidity <= 0) {
      throw new IMAPError('Sync this folder before changing importance', 'UIDVALIDITY_UNKNOWN');
    }
    return this.persistAndExecute('setImportance', folderPath, uid, { uidValidity, important });
  }

  // Moves: a caller that re-files the local row BEFORE queuing (every UI
  // handler does — the row's UID is cleared then) passes the row's id, so the
  // queue can record which message this is and find it again if the folder's
  // UIDVALIDITY changes before the move runs.
  async move(sourcePath: string, uid: number, destPath: string, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    const data = emailId === undefined ? { destPath } : { destPath, emailIdsByUid: { [uid]: emailId } };
    return this.persistAndExecute('move', sourcePath, uid, data, { emailId }, hooks);
  }

  // COPY, not move: the message stays in sourcePath AND appears in destPath. On a
  // folder server this is IMAP COPY; on Gmail, copying into a label mailbox adds
  // that label (the message lives in both). Source UID is unchanged, so — unlike
  // move — there is no UID remap.
  async copy(sourcePath: string, uid: number, destPath: string, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecute('copy', sourcePath, uid, { destPath }, { emailId }, hooks);
  }

  async moveToTrash(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecute('moveToTrash', folderPath, uid, null, { emailId }, hooks);
  }

  async moveToSpam(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecute('moveToSpam', folderPath, uid, null, { emailId }, hooks);
  }

  async archive(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecute('archive', folderPath, uid, null, { emailId }, hooks);
  }

  /** `messageId` names the message when its local row is already gone (a
   *  discarded draft); otherwise the row at `uid` is read for it. With no UID
   *  known in this folder (`uid` 0) the delete is addressed by the Message-ID
   *  alone (see {@link messageIdOperationKey}) and found by it when it runs. */
  async delete(folderPath: string, uid: number, messageId?: string): Promise<OperationResult> {
    const key = uid > 0 || !messageId ? uid : messageIdOperationKey(messageId);
    return this.persistAndExecute('delete', folderPath, key, null, { messageId });
  }

  async setLabel(folderPath: string, uid: number, label: string): Promise<OperationResult> {
    return this.persistAndExecute('setLabel', folderPath, uid, { label });
  }

  /**
   * The messages a category mirror did not find on the server. Asked for again,
   * they are refused at once, so whoever asks (the pipeline, for a mirror that
   * was still waiting when it was called) learns that this one is over.
   */
  private readonly goneMirrors = new Set<string>();

  /**
   * A category mirror of a message the server no longer has is over: there is
   * nothing to repeat, and nothing the Outbox could offer to repeat. The same
   * one used to be asked for, and dead-lettered, every 30 seconds for hours.
   */
  private async dropMirrorOfGone(op: { id: number; type: string; folderPath: string; uid: number; data?: any }, error: unknown): Promise<boolean> {
    if (!isCategoryMirror(op) || !isMessageGoneError(error)) return false;
    this.goneMirrors.add(mirrorKey(op.folderPath, op.uid, op.data));
    await this.cleanupAcceptedOperations([op.id], false);
    logger.info(`Category label for ${uidForLog(op.uid)} dropped: the server no longer has the message`);
    return true;
  }

  /**
   * An answer mark the server will not take (no $Forwarded there, a read-only
   * folder, a message that is gone) is over: the mail itself was sent, and a
   * "failed action" in the Outbox would only make the user doubt that.
   */
  private async dropRefusedMarks(ops: Array<{ id: number; type: OperationType }>, error: unknown): Promise<boolean> {
    if (isTransientFailure(error) || ops.some((op) => !ANSWER_MARKS[op.type])) return false;
    await this.cleanupAcceptedOperations(ops.map((op) => op.id), true);
    logger.info(`${ops[0]!.type} for ${ops.length} message(s) dropped: ${failureCause(error)}`);
    return true;
  }

  /**
   * A look at the server that it refuses is over: the action behind it was
   * discarded, and the folder's next sync looks again.
   */
  private async dropRefusedLook(ops: Array<{ id: number; type: OperationType }>, error: unknown): Promise<boolean> {
    if (isTransientFailure(error) || ops[0].type !== 'readBack') return false;
    await this.cleanupAcceptedOperations(ops.map((op) => op.id), true);
    logger.warn(`Could not read back ${ops.length} message(s) of discarded actions: ${failureCause(error)}`);
    return true;
  }

  /**
   * Mirror an AI category onto the server (keyword / Gmail label / folder — the
   * mechanism is resolved from live capabilities at execute time). Persist-first
   * so it survives offline/crash and retries. `host` selects the provider
   * strategy; `mode` is the move-vs-copy choice for the folder fallback.
   */
  async applyCategoryLabels(
    folderPath: string,
    uid: number,
    data: { categories: Array<{ slug: string; name: string }>; host: string; mode: FolderLabelMode },
  ): Promise<OperationResult> {
    const identity = await this.categoryIdentity(folderPath, data);
    if (this.goneMirrors.has(mirrorKey(folderPath, uid, identity))) {
      throw new IMAPError('The selected message no longer exists', 'MESSAGE_NOT_FOUND');
    }
    return this.persistAndExecute('applyCategoryLabel', folderPath, uid, identity);
  }

  async removeCategoryLabels(
    folderPath: string,
    uid: number,
    data: { categories: Array<{ slug: string; name: string }>; host: string; mode: FolderLabelMode },
  ): Promise<OperationResult> {
    return this.persistAndExecute('removeCategoryLabel', folderPath, uid, await this.categoryIdentity(folderPath, data));
  }

  /** A complete manual selection is one durable intent, never two independently persisted halves. */
  async setCategorySelection(folderPath: string, uid: number,
    data: { apply: Array<{ slug: string; name: string }>; remove: Array<{ slug: string; name: string }>; host: string; mode: CategoryFiling },
  ): Promise<OperationResult> {
    const identity = await this.categoryIdentity(folderPath, data);
    if (data.apply.some((category) => data.remove.some((other) => other.slug === category.slug))) {
      throw new IMAPError('Category selection contains conflicting changes', 'CATEGORY_SELECTION_INVALID');
    }
    if (this.client?.supportsGmailLabels?.() && !this.client.canModifyGmailCategories?.()) {
      throw new IMAPError('Sign in with Gmail OAuth to sync categories', 'GMAIL_CATEGORY_OAUTH_REQUIRED');
    }
    return this.persistAndExecute('setCategorySelection', folderPath, uid, identity);
  }

  private async categoryIdentity<T>(folderPath: string, data: T): Promise<T & { uidValidity: number }> {
    const folder = await this.storage!.getFolderByPath(folderPath);
    const uidValidity = folder?.uidValidity;
    if (!Number.isSafeInteger(uidValidity) || !uidValidity || uidValidity <= 0) {
      throw new IMAPError('Sync this folder before changing categories', 'UIDVALIDITY_UNKNOWN');
    }
    return { ...data, uidValidity };
  }

  /** Strip stale Gmail category labels from ONE message in a single
   *  STORE -X-GM-LABELS command (persist-first, offline-safe). Gmail-only;
   *  removing a label the message doesn't have is a no-op server-side. */
  async removeGmailLabels(
    folderPath: string,
    uid: number,
    labels: string[],
  ): Promise<OperationResult> {
    return this.persistAndExecute('removeGmailLabels', folderPath, uid, await this.categoryIdentity(folderPath, { labels }));
  }

  /** True when this account's server speaks the Gmail IMAP extension — the
   *  reliable per-account "is Gmail?" signal (independent of folder sync), used
   *  to gate Gmail-API colouring. */
  isGmailCapable(): boolean {
    return !!this.client?.supportsGmailLabels?.();
  }

  /** Rename a category's label in place (name change). No-op on keyword
   *  providers. Returns false if it couldn't rename. */
  async renameCategoryLabel(
    oldCat: { slug: string; name: string },
    newCat: { slug: string; name: string },
    mode: FolderLabelMode,
  ): Promise<boolean> {
    if (!this.client) return false;
    const strategy = await resolveLabelStrategy(this.client, this.client.host ?? '', mode);
    if (strategy.kind === 'keyword') return false;
    try {
      await strategy.rename(oldCat, newCat);
      return true;
    } catch (e) {
      logger.debug(`rename label failed: ${failureCause(e)}`);
      return false;
    }
  }

  /** The Inbox copies the label clean-up made of mail it could not take out of our folders yet. */
  private readonly labelCopies: MadeCopies = new Map();

  /**
   * Take the `Sarv Inbox` labels away from this account's server.
   *
   *  - Our own server: nothing to do. A category there is a mark on the message.
   *  - Gmail: the labels are deleted. A label is not a place, so no mail goes with it.
   *  - Everywhere else they are real folders, and DELETE destroys what is in
   *    one: each is emptied first, with every message shown to exist elsewhere
   *    before it leaves (see label-cleanup.ts). What cannot be read or
   *    emptied is left alone and named in the report.
   *
   * The caller turns mirroring off first. A mirror queued before that is dropped
   * here, or it would create the folder again right after.
   */
  async removeSarvInboxLabels(): Promise<LabelCleanupReport> {
    const nothing = { removed: 0, movedToInbox: 0, kept: [] };
    const client = this.client;
    if (!client?.listMailboxPaths || !client.deleteMailbox) return { kind: 'unavailable', ...nothing };
    // The mode only says how mail is FILED: it plays no part in taking the labels away.
    const strategy = await resolveLabelStrategy(client, client.host ?? '', 'copy');
    if (strategy.kind === 'keyword') return { kind: 'keyword', ...nothing };
    await this.dropQueuedCategoryMirrors();
    // What the user already did in these folders goes to the server first; a
    // folder with an action that could not be sent yet is left alone.
    await this.processQueue();
    const waiting = await this.storage!.getPendingOperations();
    try {
      if (client.supportsGmailLabels?.()) return { kind: 'gmail', ...nothing, ...await this.deleteLabelMailboxes(client) };
      const touched = new Set<string>();
      let rowsFollowed = true;
      const report = await this.usingOwnConnection(() => cleanUpLabelFolders(client, {
        isBusy: async (path) => waiting.some((op) => op.folderPath === path || op.data?.destPath === path),
        onRemoved: async (path, uidValidity, removed) => {
          for (const { copy } of removed) touched.add(copy.path);
          if (!await this.followRemovedCopies(path, uidValidity, removed)) rowsFollowed = false;
        },
        // A row that could not follow its message must not be taken for gone.
        onFolderDeleted: async (path) => { if (rowsFollowed) await this.dropLocalLabelFolder(path); },
      }, this.labelCopies));
      if (touched.size > 0) await this.storage!.recalculateFolderCounts([...touched]);
      return { kind: 'folder', ...report };
    } finally {
      forgetLabelMailboxes(client);
    }
  }

  /** Gmail without its API: the label mailboxes, deepest first. The mail stays in All Mail and wherever else it is. */
  private async deleteLabelMailboxes(client: IIMAPClient): Promise<{ removed: number; kept: string[] }> {
    const targets = (await client.listMailboxPaths!()).filter(isSarvLabelPath).sort((a, b) => b.length - a.length);
    const kept: string[] = [];
    for (const path of targets) {
      try {
        await client.deleteMailbox!(path);
      } catch (e) {
        kept.push(path);
        logger.warn(`delete ${folderLogLabel(path)} failed: ${failureCause(e)}`);
      }
    }
    return { removed: targets.length - kept.length, kept };
  }

  /** Forget category mirrors that wait to be sent. */
  private async dropQueuedCategoryMirrors(): Promise<void> {
    const waiting = [...await this.storage!.getPendingOperations(), ...await this.storage!.getFailedOperations()];
    const mirrors = waiting.filter(isCategoryMirror).map((op) => op.id);
    if (mirrors.length > 0) {
      await this.storage!.deletePendingOperationsBatch(mirrors);
      logger.info(`Dropped ${mirrors.length} category mirror(s) that were waiting to be sent`);
    }
    this.queue = this.queue.filter((op) => !isCategoryMirror(op));
  }

  /**
   * A message left one of our folders: its local row goes to the copy that
   * stays, with that copy's UID, so opening or archiving it keeps working.
   * Returns false when the rows could not be read or written.
   */
  private async followRemovedCopies(path: string, uidValidity: number, removed: RemovedCopy[]): Promise<boolean> {
    try {
      const source = await this.storage!.getFolderByPath(path);
      if (!source || usableUidValidity(source.uidValidity) !== uidValidity) return true; // never synced under these UIDs
      for (const { uid, copy } of removed) {
        const row = await this.storage!.getEmailByFolderAndUid(source.id, uid);
        const dest = row ? await this.storage!.getFolderByPath(copy.path) : null;
        if (!row || !dest) continue;
        await this.storage!.updateEmail(row.id, {
          folderId: dest.id, uid: copy.uid, tags: addTag(removeTag(row.tags || '||', path), dest.path),
        });
      }
      return true;
    } catch (error) {
      logger.warn(`Could not re-file ${removed.length} local row(s) from ${folderLogLabel(path)}: ${failureCause(error)}`);
      return false;
    }
  }

  /** The server deleted one of our folders, empty: take it off the local rows and the folder list. */
  private async dropLocalLabelFolder(path: string): Promise<void> {
    const storage = this.storage!;
    try {
      const folder = await storage.getFolderByPath(path);
      if (!folder || !storage.getEmailUidsInFolder || !storage.getFolderMembersOutsideUidSpace || !storage.countEmailsFiledIn) return;
      const members = [
        ...await storage.getEmailUidsInFolder(folder.id),
        ...await storage.getFolderMembersOutsideUidSpace(folder.id, path),
      ];
      // Drops only this folder's membership of a row that lives elsewhere too.
      if (members.length > 0) await storage.unlinkOrDeleteEmailsFromFolder(members.map((row) => row.id), folder.id);
      if (await storage.countEmailsFiledIn(folder.id) === 0) await storage.deleteFolder(folder.id);
    } catch (error) {
      logger.warn(`Could not drop the local folder ${folderLogLabel(path)}: ${failureCause(error)}`);
    }
  }

  /** The paths of our label mailboxes that exist on this account's server now. */
  async existingLabelPaths(): Promise<string[]> {
    return ((await this.client?.listMailboxPaths?.()) ?? []).filter(isSarvLabelPath);
  }

  /**
   * One-time cleanup of an older label scheme (the "Sarv Inbox/<Category>"
   * folders we used to create on our own server, removed only where the server
   * says they are empty). Creates nothing on any server: a category's mailbox is
   * created with the first mail filed into it. A failure here is only logged.
   */
  async migrateOldCategoryLabels(categories: Array<{ slug: string; name: string }>): Promise<void> {
    if (!this.client) return;
    const strategy = await resolveLabelStrategy(this.client, this.client.host ?? '', 'copy');
    for (const { slug, name } of categories) {
      try {
        await strategy.migrate?.({ slug, name });
      } catch (e) {
        logger.debug(`migrate label failed for ${categoryLogLabel(slug, false)}: ${failureCause(e)}`);
      }
    }
  }

  /**
   * CREATE a folder for a USER label (the opt-in "sync to server" from the label
   * dialog) so it shows in the provider's webmail. A label's parents are written
   * with '/', whatever the server puts between a folder and its parent: "A/B" is
   * the folder B in A there too, and a character that means "folder in a folder"
   * to the server is replaced inside a name. Without that "Q1.2026" was made as
   * a folder "2026" in "Q1" on a server that separates with '.'.
   * Returns true if the folder now exists (created or already present), false if
   * there's no live connection or the server rejected it.
   */
  async createServerLabel(name: string): Promise<boolean> {
    if (!this.client) return false;
    const label = (name || '').trim();
    if (!label) return false;
    try {
      const separator = await this.client.getHierarchyDelimiter?.() || '/';
      const path = label.split('/').map((part) => (separator === '/' ? part : part.split(separator).join('-'))).join(separator);
      await this.client.createMailbox(path);
      logger.info(`[labels] user label synced to server — CREATE "${labelLogLabel(label)}"`);
      return true;
    } catch (e) {
      const msg = ((e as Error).message || '').toLowerCase();
      if (msg.includes('exist')) {
        logger.info(`[labels] user label "${labelLogLabel(label)}" already exists on server`);
        return true; // already there is success
      }
      logger.warn(`[labels] createServerLabel "${labelLogLabel(label)}" failed: ${failureCause(e)}`);
      return false;
    }
  }

  // ========== Bulk Operations (persist-first, batch execute) ==========

  // `emailIds` names each UID's local row. It is what an action on a message
  // whose number is not known here (UID 0) is found by: see `keyed`.

  async bulkMarkAsRead(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markRead', folderPath, uids, null, emailIds, hooks);
  }

  async bulkMarkAsUnread(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markUnread', folderPath, uids, null, emailIds, hooks);
  }

  async bulkStar(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markStarred', folderPath, uids, null, emailIds, hooks);
  }

  async bulkUnstar(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markUnstarred', folderPath, uids, null, emailIds, hooks);
  }

  async bulkMoveToTrash(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    if (emailIds !== undefined && emailIds.length !== uids.length) {
      throw new Error('bulkMoveToTrash: each source UID requires its email id');
    }
    ({ uids, emailIds } = await this.keyed(uids, emailIds));
    // Persist the same complete mapping on each row so a queued batch stays
    // batched, including after an app restart. Destination UIDs cannot safely
    // identify the moved local rows: each mailbox has its own UID namespace.
    const data = emailIds === undefined ? null : {
      emailIdsByUid: Object.fromEntries(uids.map((uid, index) => [uid, emailIds![index]])),
    };
    return this.persistAndExecuteBulk('moveToTrash', folderPath, uids, data, emailIds, hooks);
  }

  async bulkMoveToSpam(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('moveToSpam', folderPath, uids, null, emailIds, hooks);
  }

  async bulkArchive(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('archive', folderPath, uids, null, emailIds, hooks);
  }

  // Move MANY messages to an arbitrary destination in ONE IMAP command (e.g.
  // whole-thread "not spam" → Inbox). The bulk executor's `move` case issues a
  // single moveMessages(uids, destPath); doing individual move() calls instead
  // drains them ~1/sec and lets a mid-move folder resync re-show the stragglers.
  async bulkMove(sourcePath: string, uids: number[], destPath: string, emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('move', sourcePath, uids, { destPath }, emailIds, hooks);
  }

  // Bulk COPY — one IMAP COPY of many UIDs into destPath; source copies remain.
  async bulkCopy(sourcePath: string, uids: number[], destPath: string, emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('copy', sourcePath, uids, { destPath }, emailIds, hooks);
  }

  async bulkDelete(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.persistAndExecuteBulk('delete', folderPath, uids, null, emailIds, hooks);
  }

  /**
   * The numbers to queue an action under. A message whose UID is not known here
   * (0: a move of it still waits, or its folder was just numbered anew) goes by
   * the key of its Message-ID, read from its row. One with neither can never be
   * found on the server; it is left out.
   */
  private async keyed(uids: number[], emailIds: string[] | undefined): Promise<{ uids: number[]; emailIds: string[] | undefined }> {
    if (!emailIds || !uids.includes(0)) return { uids, emailIds };
    if (!this.storage?.getRowIdentities) throw new Error('OperationQueue not initialized');
    const rows = await this.storage.getRowIdentities({ ids: emailIds.filter((_id, i) => uids[i] === 0) });
    const messageIdOf = new Map(rows.map((row) => [row.id, row.messageId]));
    const targets = uids.flatMap((uid, i) => {
      if (uid !== 0) return [{ uid, emailId: emailIds[i] }];
      const messageId = messageIdOf.get(emailIds[i]);
      return isFindableId(messageId) ? [{ uid: messageIdOperationKey(messageId), emailId: emailIds[i] }] : [];
    });
    if (targets.length < uids.length) {
      logger.warn(`[OperationQueue] ${uids.length - targets.length} message(s) have neither a number nor a Message-ID; the server cannot be told about them`);
    }
    return { uids: targets.map((target) => target.uid), emailIds: targets.map((target) => target.emailId) };
  }

  // ========== One message, one order ==========

  /**
   * Take the next turn on these messages: whatever the user, a filter or the
   * spam filter did to a message LAST has to reach the server last. A read mark
   * waits for a pooled connection while a move runs at once on the main one, so
   * a filter's "mark read, then move" used to set the mark on a number that was
   * gone. Called before the first await, so the order is the order of the calls.
   */
  private takeTurn(folderPath: string, uids: number[], emailIds: Array<string | undefined> = []) {
    const names = [...new Set([
      ...uids.filter((uid) => uid !== 0).map((uid) => `${folderPath}|${uid}`),
      ...emailIds.flatMap((id) => (id ? [`row|${id}`] : [])),
    ])];
    const earlier = this.turnsOf(names);
    const ids: number[] = [];
    let saved = () => {};
    let settled = () => {};
    const turn: ActionTurn = {
      saved: new Promise((resolve) => { saved = resolve; }),
      settled: new Promise((resolve) => { settled = resolve; }),
    };
    for (const name of names) this.turns.set(name, turn);
    return {
      /** The earlier ones are on disk: ours comes after them there too. */
      toSave: async () => { await Promise.all(earlier.map((one) => one.saved)); },
      /** On disk: a read of the stored actions leaves these to us. */
      stored: (rowIds: number[]) => {
        for (const id of rowIds) { ids.push(id); this.running.add(id); }
      },
      saved: () => saved(),
      /** The earlier ones are done, have failed, or wait in the queue. */
      toSend: async () => { await Promise.all(earlier.map((one) => one.settled)); },
      end: () => {
        saved();
        settled();
        for (const id of ids) this.running.delete(id);
        for (const name of names) if (this.turns.get(name) === turn) this.turns.delete(name);
      },
    };
  }

  private turnsOf(names: string[]): ActionTurn[] {
    return [...new Set(names.flatMap((name) => this.turns.get(name) ?? []))];
  }

  /**
   * Whether an earlier action on one of these messages waits in the queue, or is
   * being sent from it: the new one goes behind it. Not behind one whose Undo
   * time is running (that one is last), nor a category mirror (nobody waits for
   * it), nor a read mark or a star behind a move (it finds the message anyway).
   */
  private waitsBehind(type: OperationType, folderPath: string, uids: number[], space: UidSpace): boolean {
    if (this.queue.length === 0 && this.draining.size === 0) return false;
    const names = new Set(uids.flatMap((uid) => messageNames({ folderPath, uid, messageId: space.messageIdByUid?.[uid] ?? null })));
    const now = Math.floor(Date.now() / 1000);
    const isFlag = OperationQueue.FLAG_OP_TYPES.has(type);
    return [...this.queue, ...this.draining].some((op) => !OperationQueue.isWaiting(op, now)
      && !isCategoryMirror(op)
      && (!isFlag || OperationQueue.FLAG_OP_TYPES.has(op.type))
      && messageNames(op).some((name) => names.has(name)));
  }

  /** Send what waits, now or as soon as the running drain is through. */
  private drainSoon(): void {
    if (!this.isConnected() || this.isSyncing()) return; // the reconnect or the end of the sync drains
    if (this.processing) { this.drainAgain = true; return; }
    this.processQueue().catch((error) => logger.warn(`Sending queued operations failed (will retry): ${failureCause(error)}`));
  }

  // ========== Core Persist-First Pipeline ==========

  /**
   * Universal persist-first pipeline for single operations:
   * 1. Persist to SQLite → get numeric ID, then let the caller make the change here
   * 2. If connected & not syncing: mark executing → execute → delete on success
   * 3. If not connected: stays in SQLite + in-memory queue for later
   */
  private async persistAndExecute(
    type: OperationType,
    folderPath: string,
    uid: number,
    data: any,
    target: OperationTarget = {},
    hooks: ActionHooks = {},
  ): Promise<OperationResult> {
    // Only the database is needed to accept an action; the server is told once
    // there is a connection.
    if (!this.storage) {
      throw new Error('OperationQueue not initialized');
    }
    const turn = this.takeTurn(folderPath, [uid], [target.emailId]);
    try {
      return await this.saveAndSend(turn, type, folderPath, uid, data, target, hooks);
    } finally {
      turn.end();
    }
  }

  private async saveAndSend(
    turn: ReturnType<OperationQueue['takeTurn']>,
    type: OperationType,
    folderPath: string,
    uid: number,
    data: any,
    target: OperationTarget,
    hooks: ActionHooks,
  ): Promise<OperationResult> {
    if (uid === 0 && target.emailId) {
      const { uids: [key] } = await this.keyed([uid], [target.emailId]);
      if (key === undefined) throw new ActionNotPlacedError([uid]);
      uid = key;
      if (data?.emailIdsByUid) data = { ...data, emailIdsByUid: { [key]: target.emailId } };
    }

    // 1. Always persist first, with the UID space this uid was read in and the
    // message it names.
    const space = await this.spaceForNewOperation(folderPath, [uid], [target]);
    await turn.toSave();
    const id = await this.persistOperation(type, folderPath, uid, data, space.uidValidity, space.messageIdByUid?.[uid] ?? null);
    space.operationIdByUid = { [uid]: id };
    await this.fileStored(turn, [id], hooks);
    if (this.isConnected()) await turn.toSend();
    if (this.waitsBehind(type, folderPath, [uid], space)) {
      this.addToMemoryQueue(id, type, folderPath, uid, data, space);
      this.drainSoon();
      return 'queued';
    }

    // 2a. FLAG ops (read/star) → run on a SEPARATE pool connection so they reach
    // the server IMMEDIATELY, even while a sync is mid-flight on the primary
    // (which is command-serialized, so the primary path below must wait for
    // !isSyncing). This is what fixes "read in the app, but webmail stays unread
    // until you navigate". No pool (background account) → fall through to primary.
    if (this.isConnected() && this.acquireConnection && OperationQueue.FLAG_OP_TYPES.has(type)) {
      const acqStart = Date.now();
      const lease = await this.acquireConnection().catch(() => null);
      if (lease) {
        const acquireMs = Date.now() - acqStart;
        let execMs = 0;
        try {
          if (!(await this.claimForExecution([id])).has(id)) {
            // Replaced by a newer identical action (or discarded) since it was
            // written a moment ago: that one carries it.
            lease.release();
            return 'queued';
          }
          const execStart = Date.now();
          await this.runFlagOp(lease.client, type, folderPath, [uid], data, space);
          execMs = Date.now() - execStart;
        } catch (thrown) {
          const error = failureOf(thrown).reason;
          // Its command may still be in flight: never reuse it. The slot goes back
          // either way, or four refused changes would hold the whole pool for
          // minutes and every sync would wait for a connection.
          if (!(error instanceof ActionNotPlacedError)) lease.poison();
          lease.release();
          if (isTransientFailure(error)) {
            await this.storage!.updatePendingOperationStatus(id, 'pending');
            this.addToMemoryQueue(id, type, folderPath, uid, data, space);
            return 'queued';
          }
          if (await this.dropRefusedMarks([{ id, type }], error)) return 'failed';
          await this.giveUp([id], error, hooks);
          logger.error(`Operation ${type} on ${uidForLog(uid)}: failed (${hooks.takesBack ? 'taken back' : 'dead-lettered'})`, errorDiagnostic(error));
          throw error;
        }
        lease.release();
        await this.cleanupAcceptedOperations([id], false);
        // acquire = pool-contention cost; exec = SELECT+STORE round-trips (what
        // the ensureFolderSelected fast-path trims). Split so we can tell which
        // dominates the residual latency.
        logger.info(`Operation ${type} on ${uidForLog(uid)}: success (pool, acquire ${acquireMs}ms, exec ${execMs}ms)`);
        return 'success';
      }
      // No free pool connection right now — fall through to the primary path.
    }

    // 2b. Try to execute immediately on the PRIMARY if connected and idle.
    if (this.isConnected() && !this.isSyncing()) {
      try {
        if (!(await this.claimForExecution([id])).has(id)) return 'queued'; // superseded, as above
        await this.usingOwnConnection(() => this.executeSingleOperation(type, folderPath, uid, data, space));
      } catch (thrown) {
        const error = failureOf(thrown).reason;
        if (isTransientFailure(error)) {
          await this.storage!.updatePendingOperationStatus(id, 'pending');
          this.addToMemoryQueue(id, type, folderPath, uid, data, space);
          return 'queued';
        }
        if (await this.dropMirrorOfGone({ id, type, folderPath, uid, data }, error)) throw error;
        if (await this.dropRefusedMarks([{ id, type }], error)) return 'failed';
        await this.giveUp([id], error, hooks);
        logger.error(`Operation ${type} on ${uidForLog(uid)}: failed (${hooks.takesBack ? 'taken back' : 'dead-lettered'})`, errorDiagnostic(error));
        throw error;
      }
      await this.cleanupAcceptedOperations([id], false);
      logger.info(`Operation ${type} on ${uidForLog(uid)}: success`);
      return 'success';
    }

    // 3. Not connected — add to in-memory queue for later
    this.addToMemoryQueue(id, type, folderPath, uid, data, space);
    return 'queued';
  }

  /**
   * Universal persist-first pipeline for bulk operations:
   * Persist all → batch execute if connected → queue remainder
   */
  private async persistAndExecuteBulk(
    type: OperationType,
    folderPath: string,
    uids: number[],
    data: any,
    emailIds?: string[],
    hooks: ActionHooks = {},
  ): Promise<OperationResult> {
    // Only the database is needed to accept an action; the server is told once
    // there is a connection.
    if (!this.storage) {
      throw new Error('OperationQueue not initialized');
    }
    const turn = this.takeTurn(folderPath, uids, emailIds);
    try {
      return await this.saveAndSendBulk(turn, type, folderPath, uids, data, emailIds, hooks);
    } finally {
      turn.end();
    }
  }

  private async saveAndSendBulk(
    turn: ReturnType<OperationQueue['takeTurn']>,
    type: OperationType,
    folderPath: string,
    uids: number[],
    data: any,
    emailIds: string[] | undefined,
    hooks: ActionHooks,
  ): Promise<OperationResult> {
    ({ uids, emailIds } = await this.keyed(uids, emailIds));
    if (uids.length === 0) return 'success';

    // 1. Persist all operations in a single transaction, each with the UID
    // space its uid was read in.
    const space = await this.spaceForNewOperation(folderPath, uids, emailIds?.map((emailId) => ({ emailId })));
    const ops = uids.map(uid => ({
      type,
      folderPath,
      uid,
      data,
      retryCount: 0,
      uidValidity: space.uidValidity,
      messageId: space.messageIdByUid?.[uid] ?? null,
    }));
    await turn.toSave();
    const ids = await this.storage!.savePendingOperationsBatch(ops);
    space.operationIdByUid = Object.fromEntries(uids.map((uid, i) => [uid, ids[i]]));
    await this.fileStored(turn, ids, hooks);
    if (this.isConnected()) await turn.toSend();
    const behind = this.waitsBehind(type, folderPath, uids, space);

    // 2. Try to execute batch if connected
    if (!behind && this.isConnected() && !this.isSyncing()) {
      // Only rows still pending run (compare-and-set); a newer identical action
      // that replaced one carries it.
      let claimedIds = ids;
      let claimedUids = uids;
      try {
        const claimed = await this.claimForExecution(ids);
        const keep = ids.map((_id, i) => i).filter((i) => claimed.has(ids[i]));
        claimedIds = keep.map((i) => ids[i]);
        claimedUids = keep.map((i) => uids[i]);
        if (claimedIds.length === 0) return 'queued';

        // Execute as single IMAP batch
        await this.usingOwnConnection(() => this.executeBatchedOperation(type, folderPath, claimedUids, data, space));

      } catch (thrown) {
        // Of a batch in which only some messages failed, the others are done.
        const { reason: error, isAbout } = failureOf(thrown);
        if (isTransientFailure(error)) {
          for (let i = 0; i < claimedIds.length; i++) {
            if (!isAbout(claimedUids[i])) continue;
            await this.storage!.updatePendingOperationStatus(claimedIds[i], 'pending');
            this.addToMemoryQueue(claimedIds[i], type, folderPath, claimedUids[i], data, space);
          }
          const doneIds = claimedIds.filter((_id, i) => !isAbout(claimedUids[i]));
          if (doneIds.length > 0) await this.cleanupAcceptedOperations(doneIds, true);
          return 'queued';
        }
        // Refused for good. The caller hears only of a change refused as a
        // whole: what is left over of one that went through stays in the Outbox.
        const failedIds = claimedIds.filter((_id, i) => isAbout(claimedUids[i]));
        const isWhole = failedIds.length === claimedIds.length;
        const takesBack = isWhole && hooks.takesBack === true;
        await this.giveUp(failedIds, error, { takesBack });
        logger.error(`Bulk ${type} failed (${takesBack ? 'taken back' : 'dead-lettered'} ${failedIds.length} of ${claimedIds.length})`, errorDiagnostic(error));
        if (isWhole) throw error;
        claimedIds = claimedIds.filter((_id, i) => !isAbout(claimedUids[i]));
      }
      await this.cleanupAcceptedOperations(claimedIds, true);
      logger.info(`Bulk ${type} on ${claimedUids.length} UIDs in ${folderLogLabel(folderPath)}: success`);
      return 'success';
    }

    // 3. Not connected — queue all
    for (let i = 0; i < ids.length; i++) {
      this.addToMemoryQueue(ids[i], type, folderPath, uids[i], data, space);
    }
    logger.info(`Bulk ${type}: ${uids.length} ops queued (${behind ? 'behind earlier ones' : 'offline'})`);
    if (behind) this.drainSoon();
    return 'queued';
  }

  /**
   * The action is on disk: now the change is made here. One that cannot be made
   * here is not wanted from the server either.
   */
  private async fileStored(turn: ReturnType<OperationQueue['takeTurn']>, ids: number[], { file }: ActionHooks): Promise<void> {
    turn.stored(ids);
    try {
      await file?.();
    } catch (error) {
      await this.forget(ids);
      throw error;
    }
    turn.saved();
  }

  /** Take operations off the disk. Answers whether that worked. */
  private async forget(ids: number[]): Promise<boolean> {
    try {
      await this.storage!.deletePendingOperationsBatch(ids);
      for (const id of ids) this.marks.delete(id);
      return true;
    } catch (error) {
      logger.warn(`Could not take back ${ids.length} operation(s)`, errorDiagnostic(error));
      return false;
    }
  }

  /**
   * The server refused these for good. They are kept as 'failed', with the
   * command we sent and the server's reply, for the Outbox to show and repeat;
   * nothing is kept of a change its caller takes back.
   */
  private async giveUp(ids: number[], error: unknown, hooks: ActionHooks = {}): Promise<void> {
    if (hooks.takesBack && await this.forget(ids)) return;
    const detail = extractOpFailureDetail(error);
    for (const id of ids) await this.storage!.markPendingOperationFailed(id, detail.message, detail);
    this.onActionFailed?.();
  }

  /**
   * Write server changes down NOW and send them only once `holdMs` has passed:
   * the user's Undo time. The rows are durable at once, so quitting, a crash or
   * a closed window in between changes nothing — the change is sent at the next
   * connect — and {@link cancelHeld} takes them back while they still wait.
   * Works offline and before the account's first connect. Answers the row ids,
   * in the order given.
   */
  async hold(operations: HeldOperation[], holdMs: number): Promise<number[]> {
    if (!this.storage) {
      throw new Error('OperationQueue not initialized');
    }
    if (operations.length === 0) return [];
    operations = operations.map((op) => (op.uid > 0 || !op.messageId ? op : { ...op, uid: messageIdOperationKey(op.messageId) }));
    // Rounded up: the user gets at least the whole time they were promised.
    const notBefore = Math.ceil((Date.now() + Math.max(0, holdMs)) / 1000);

    const byFolder = new Map<string, HeldOperation[]>();
    for (const op of operations) byFolder.set(op.folderPath, [...(byFolder.get(op.folderPath) ?? []), op]);
    const spaces = new Map<string, UidSpace>();
    for (const [folderPath, ops] of byFolder) {
      spaces.set(folderPath, await this.spaceForNewOperation(
        folderPath,
        ops.map((op) => op.uid),
        ops.map((op) => ({ emailId: op.emailId, messageId: op.messageId })),
      ));
    }

    const rows = operations.map((op) => {
      const space = spaces.get(op.folderPath)!;
      return {
        type: op.type, folderPath: op.folderPath, uid: op.uid, data: op.data ?? null, retryCount: 0,
        uidValidity: space.uidValidity, messageId: space.messageIdByUid?.[op.uid] ?? null, notBefore,
      };
    });
    const ids = await this.storage.savePendingOperationsBatch(rows);
    rows.forEach((row, i) => {
      this.addToMemoryQueue(ids[i], row.type, row.folderPath, row.uid, row.data, row);
    });
    this.armHeldTimer();
    logger.info(`Held ${ids.length} operation(s) for the Undo time`);
    return ids;
  }

  /**
   * Undo: take back held changes. Answers the ids that were taken back; an id
   * that is missing has already been handed to the server (or replaced), and
   * its change stands.
   */
  async cancelHeld(ids: number[]): Promise<number[]> {
    if (!this.storage) {
      throw new Error('OperationQueue not initialized');
    }
    if (typeof this.storage.cancelHeldOperations !== 'function') return [];
    // The row first: it alone decides. A drain that has already taken the
    // action out of memory still has to claim the row, and finds it gone.
    const cancelled = await this.storage.cancelHeldOperations(ids);
    const gone = new Set(cancelled);
    this.queue = this.queue.filter((op) => !gone.has(op.id));
    this.armHeldTimer();
    return cancelled;
  }

  /** Whether an action's Undo time is still running at `nowSeconds`. */
  private static isWaiting(op: QueuedOperation, nowSeconds: number): boolean {
    return typeof op.notBefore === 'number' && op.notBefore > nowSeconds;
  }

  /**
   * Wake up when the next held action may be sent. One whose time ran out while
   * the account was offline needs no timer: every connect and reconnect drains
   * the queue. While connected, one can only still be here because a drain was
   * running when its time came, so it gets the next one.
   */
  private armHeldTimer(): void {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    let next = Number.POSITIVE_INFINITY;
    for (const op of this.queue) if (typeof op.notBefore === 'number') next = Math.min(next, op.notBefore);
    if (next === Number.POSITIVE_INFINITY) return;
    const waitMs = next * 1000 - Date.now();
    if (waitMs <= 0 && !this.isConnected()) return;
    // Capped: a longer wait simply looks again (setTimeout overflows at 24.8 days).
    this.heldTimer = setTimeout(() => {
      this.heldTimer = null;
      this.processQueue()
        .catch((error) => logger.warn(`Sending held operations failed (will retry): ${failureCause(error)}`))
        // Nothing was due yet, or another drain was running: look again.
        .finally(() => { if (!this.heldTimer && !this.processing) this.armHeldTimer(); });
    }, Math.min(Math.max(waitMs, 0), 60 * 60 * 1000));
    // Never what keeps the app alive on quit: the row is on disk.
    (this.heldTimer as { unref?: () => void }).unref?.();
  }

  /** The server has accepted these operations. A local cleanup failure must
   * not tell the caller to roll back a completed MOVE, dead-letter it, or retry
   * it immediately. Retain the durable executing rows for startup recovery. */
  private async cleanupAcceptedOperations(ids: number[], bulk: boolean): Promise<void> {
    try {
      if (bulk) await this.storage!.deletePendingOperationsBatch(ids);
      else await this.storage!.deletePendingOperation(ids[0]);
      for (const id of ids) this.marks.delete(id);
    } catch (error) {
      logger.warn(`Accepted ${ids.length} operation(s), but pending-row cleanup failed; retained for startup recovery`, errorDiagnostic(error));
    }
  }

  // ========== Queue Management ==========

  /**
   * Add operation to in-memory queue (deduplicating by type+folder+uid)
   */
  private addToMemoryQueue(
    id: number,
    type: OperationType,
    folderPath: string,
    uid: number,
    data: any,
    space: { uidValidity: number | null; createdAt?: number; messageId?: string | null; messageIdByUid?: Record<number, string>; notBefore?: number | null },
  ): void {
    const createdAt = space.createdAt ?? Math.floor(Date.now() / 1000);
    const messageId = space.messageId ?? space.messageIdByUid?.[uid] ?? null;
    // Deduplicate
    const existing = this.queue.findIndex(
      op => op.type === type && op.folderPath === folderPath && op.uid === uid
    );
    if (existing >= 0) {
      // Move the replacement to the TAIL, don't overwrite the old slot. Keeping
      // the original position made the user's LAST action lose: offline
      // read → unread → read deduped the second `read` into slot 0, so the drain
      // ran [markRead, markUnread] and the message ended UNREAD — the opposite of
      // what was asked for.
      this.queue.splice(existing, 1);
    }

    this.putInOrder([{
      id, type, folderPath, uid, data, retryCount: 0, queuedAt: Date.now(),
      uidValidity: space.uidValidity,
      createdAt,
      messageId,
      ...(typeof space.notBefore === 'number' ? { notBefore: space.notBefore } : {}),
    }]);

    // Soft warning at 1000+
    if (this.queue.length === 1000) {
      logger.warn('Operation queue has 1000+ pending operations');
    }
  }

  /**
   * Put operations among those waiting, at the place the user's order gives
   * them: by row id, which only ever grows. Rows left by an earlier session run
   * before what was done since the start, and a command that is repeated before
   * what was done while it was on its way: whatever the user did LAST has to
   * reach the server last. `ops` come oldest first.
   */
  private putInOrder(ops: QueuedOperation[]): void {
    const waiting = this.queue;
    const last = waiting[waiting.length - 1];
    // The usual case: a new action, after everything else.
    if (ops.length === 1 && !(last && last.id > ops[0].id)) { waiting.push(ops[0]); return; }
    const merged: QueuedOperation[] = [];
    let next = 0;
    for (const op of ops) {
      while (next < waiting.length && waiting[next].id < op.id) merged.push(waiting[next++]);
      merged.push(op);
    }
    this.queue = merged.concat(waiting.slice(next));
  }

  /**
   * Process all queued operations in batches
   */
  async processQueue(): Promise<{ success: number; failed: number }> {
    if (this.processing || this.queue.length === 0) {
      return { success: 0, failed: 0 };
    }

    if (!this.isConnected()) {
      return { success: 0, failed: 0 };
    }

    // An action whose Undo time is still running stays where it is.
    const now = Math.floor(Date.now() / 1000);
    const toProcess = this.queue
      .filter((op) => !OperationQueue.isWaiting(op, now))
      // From here on it is an ordinary action: a retry is not held again.
      .map((op) => ({ ...op, notBefore: null }));
    if (toProcess.length === 0) {
      return { success: 0, failed: 0 };
    }
    return this.usingOwnConnection(() => this.sendWaiting(toProcess, now));
  }

  private async sendWaiting(toProcess: QueuedOperation[], now: number): Promise<{ success: number; failed: number }> {
    this.processing = true;
    const result = { success: 0, failed: 0 };

    logger.info(`Processing ${toProcess.length} queued operations`);

    try {
      this.queue = this.queue.filter((op) => OperationQueue.isWaiting(op, now));
      for (const op of toProcess) this.draining.add(op);

      // Group into batches by (type, folderPath, destPath)
      const batches = this.groupIntoBatches(toProcess);

      // Messages whose earlier action has to be repeated: what the user did to
      // them after it waits with it, or it would be overtaken by the repeat.
      const repeated = new Set<string>();
      const repeatLater = (ops: QueuedOperation[]) => {
        this.putInOrder(ops);
        for (const op of ops) this.draining.delete(op);
        for (const op of ops) for (const name of messageNames(op)) repeated.add(name);
      };

      for (const batch of batches) {
        if (repeated.size > 0) {
          const behind = new Set(batch.ops.filter((op) => messageNames(op).some((name) => repeated.has(name))));
          repeatLater([...behind]);
          batch.ops = batch.ops.filter((op) => !behind.has(op));
          if (batch.ops.length === 0) continue;
        }
        const inBatch = batch.ops;
        let split = false;
        try {
          // A read mark that is on its way on another connection comes first.
          await Promise.all(this.turnsOf(inBatch.map((op) => `${op.folderPath}|${op.uid}`)).map((turn) => turn.settled));

          // Claim before executing (compare-and-set): an op whose row was
          // discarded from the Outbox, dead-lettered or replaced by a newer
          // identical action since it was queued in memory must not run.
          const claimed = await this.claimForExecution(batch.ops.map(op => op.id));
          const stale = batch.ops.length - claimed.size;
          if (stale > 0) {
            logger.info(`Skipped ${stale} queued ${batch.type} operation(s) no longer pending (discarded or replaced)`);
            batch.ops = batch.ops.filter(op => claimed.has(op.id));
            if (batch.ops.length === 0) continue;
          }

          // Execute batch
          const uids = batch.ops.map(op => op.uid);
          await this.executeBatchedOperation(batch.type, batch.ops[0].folderPath, uids, batch.ops[0].data, this.spaceOf(batch.ops));

        } catch (thrown) {
          const { reason: error, isAbout } = failureOf(thrown);
          const done = batch.ops.filter((op) => !isAbout(op.uid));
          if (done.length > 0) {
            // The rest of the batch went through.
            await this.cleanupAcceptedOperations(done.map((op) => op.id), true);
            result.success += done.length;
            batch.ops = batch.ops.filter((op) => isAbout(op.uid));
          } else if (batch.ops.length > 1 && !(error instanceof ActionNotPlacedError) && isMessageGoneError(error)) {
            // One of these messages is gone and the answer does not say which:
            // each on its own, so the others still get their change.
            for (const op of batch.ops) {
              try {
                await this.storage!.updatePendingOperationStatus(op.id, 'pending');
              } catch { /* not claimed again then: left for the next start */ }
            }
            batches.splice(batches.indexOf(batch) + 1, 0, ...batch.ops.map((op) => ({ ...batch, ops: [op] })));
            split = true;
            continue;
          }
          result.failed += batch.ops.length;
          if (await this.dropMirrorOfGone(batch.ops[0], error)) continue;
          if (await this.dropRefusedMarks(batch.ops, error)) continue;
          if (await this.dropRefusedLook(batch.ops, error)) continue;
          const dead: number[] = [];
          // Transient failures (network down, throttle, quota) mean the change
          // is valid but the connection isn't — do NOT burn a retry or drop the
          // op, or a just-read email loses its \Seen and springs back to unread
          // when syncFlags reconciles. Re-queue for the next cycle instead.
          const transient = isTransientFailure(error);
          logger.warn(`Batch op ${batch.type} (${batch.ops.length} uid(s)) failed${transient ? ' [transient — will retry]' : ''}: ${failureCause(error)}`);

          repeatLater(batch.ops.filter((op) => transient || op.retryCount + 1 < this.config.maxRetries));
          for (const op of batch.ops) {
            if (transient) {
              try {
                await this.storage!.updatePendingOperationStatus(op.id, 'pending');
              } catch { /* ignore */ }
              continue;
            }
            op.retryCount++;
            if (op.retryCount < this.config.maxRetries) {
              try {
                await this.storage!.updatePendingOperationStatus(op.id, 'pending');
                await this.storage!.updatePendingOperationRetry(op.id, op.retryCount);
              } catch { /* ignore */ }
            } else {
              logger.warn(`Dead-lettering operation ${op.type} for ${uidForLog(op.uid)} after ${this.config.maxRetries} retries: ${failureCause(error)}`);
              dead.push(op.id);
            }
          }
          if (dead.length > 0) {
            await this.giveUp(dead, error).catch((failure) => logger.warn('Could not keep a refused operation for the Outbox', errorDiagnostic(failure)));
          }
          continue;
        } finally {
          if (!split) for (const op of inBatch) this.draining.delete(op);
        }
        await this.cleanupAcceptedOperations(batch.ops.map(op => op.id), true);
        result.success += batch.ops.length;
      }
    } finally {
      this.processing = false;
      this.draining.clear();
      this.armHeldTimer();
      if (this.drainAgain) {
        this.drainAgain = false;
        this.drainSoon();
      }
    }

    logger.info(`Queue processed: ${result.success} success, ${result.failed} failed`);
    return result;
  }

  /**
   * Group operations into batches by (type, folderPath, and the ENTIRE payload).
   *
   * The batch executes with `batch.ops[0].data`, so every op in a batch must
   * carry the same payload. Keying on `destPath ?? label` alone ignored the
   * category/labels payload, so two messages queued with DIFFERENT categories
   * collapsed into one batch and both got the FIRST one's label — the second
   * label was never applied, its mailbox never created, and both rows were
   * deleted as "success". Silent wrong-label plus data loss; same hazard for
   * removeCategoryLabel / removeGmailLabels with differing label lists.
   *
   * An op never joins a batch that runs before another op on the same message:
   * star A, unstar B, star B would else become star A+B, unstar B, and B would
   * end without the star the user gave it last.
   */
  private groupIntoBatches(ops: QueuedOperation[]): OperationBatch[] {
    const batches: OperationBatch[] = [];
    const openBatch = new Map<string, number>(); // key → index of the batch that takes more
    const lastBatchOf = new Map<string, number>(); // message → index of the last batch that names it

    for (const op of ops) {
      const destPath = op.data?.destPath || op.data?.label || '';
      // Stable serialisation of the payload (key order can vary between ops).
      const payload = op.data
        ? JSON.stringify(Object.entries(op.data as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
        : '';
      // Ops from different UID spaces never share a command: each batch is
      // checked against ONE recorded UIDVALIDITY.
      const key = `${op.type}|${op.folderPath}|${destPath}|${payload}|${op.uidValidity ?? 'unrecorded'}`;

      const names = messageNames(op);
      const after = Math.max(...names.map((name) => lastBatchOf.get(name) ?? -1));
      let index = openBatch.get(key);
      if (index === undefined || index < after) {
        index = batches.length;
        batches.push({ type: op.type, ops: [] });
        openBatch.set(key, index);
      }
      batches[index].ops.push(op);
      for (const name of names) lastBatchOf.set(name, index);
    }

    return batches;
  }

  // ========== IMAP Execution ==========

  /**
   * Run a job on the queue's own connection. It is also the one that waits for new
   * mail, and an action in another folder leaves it there: whoever owns it is told
   * when the last job has ended, whatever came of it.
   */
  private async usingOwnConnection<T>(work: () => Promise<T>): Promise<T> {
    this.onOwnConnection += 1;
    try {
      return await work();
    } finally {
      this.onOwnConnection -= 1;
      if (this.onOwnConnection === 0) this.onConnectionFree?.();
    }
  }

  /** Flag ops are just a SELECT + STORE — cheap and safe to run on a transient
   *  pool connection, so a read/star reaches the server immediately even while a
   *  sync is mid-flight on the primary. Moves/deletes/labels stay on the primary
   *  (multi-step, uid-remap — not worth the extra plumbing). */
  private static readonly FLAG_OP_TYPES: ReadonlySet<OperationType> =
    new Set<OperationType>(['markRead', 'markUnread', 'markStarred', 'markUnstarred', 'markAnswered', 'markForwarded']);

  /** Operations with a destination that leave the message where it is. */
  private static readonly COPY_OP_TYPES: ReadonlySet<OperationType> = new Set<OperationType>(['copy', 'setLabel']);

  /** Run a flag op on an arbitrary (leased) connection. */
  private async runFlagOp(client: IIMAPClient, type: OperationType, folderPath: string, uids: number[], data: { uidValidity?: number; important?: boolean } | undefined, space: UidSpace): Promise<void> {
    if (!OperationQueue.FLAG_OP_TYPES.has(type) && type !== 'setImportance') throw new Error(`runFlagOp: ${type} is not a flag op`);
    // Held for the STORE, not merely set before it: these UIDs mean one thing in
    // this mailbox and something else in the next, so a re-select landing between
    // the select and the STORE flags somebody else's mail. The section still uses
    // the cheapest select available (no STATUS round-trip — a flag op never needs
    // the unseen count).
    if (type === 'setImportance') {
      // Carries its own mailbox identity, checked by setImportance itself.
      await withFolderSelected(client, folderPath, async () => {
        if (!client.setImportance) throw new IMAPError('This client does not support importance sync', 'IMPORTANCE_NOT_SUPPORTED');
        if (!data?.uidValidity) throw new IMAPError('Pending importance operation has no mailbox identity', 'UIDVALIDITY_UNKNOWN');
        await client.setImportance(uids, data.important === true, data.uidValidity);
      });
      return;
    }
    await this.runOnMessages(client, type, folderPath, uids, space, null, async (targets) => {
      switch (type) {
        case 'markRead': return client.addFlags(targets, ['\\Seen']);
        case 'markUnread': return client.removeFlags(targets, ['\\Seen']);
        case 'markStarred': return client.addFlags(targets, ['\\Flagged']);
        case 'markAnswered':
        case 'markForwarded': return client.addFlags(targets, [ANSWER_MARKS[type]!]);
        default: return client.removeFlags(targets, ['\\Flagged']); // markUnstarred
      }
    });
  }

  /**
   * Execute a single operation via IMAP
   */
  private async executeSingleOperation(
    type: OperationType,
    folderPath: string,
    uid: number,
    data: any,
    space: UidSpace,
  ): Promise<void> {
    await this.executeBatchedOperation(type, folderPath, [uid], data, space);
  }

  /**
   * Execute a batched operation — single IMAP call for N UIDs.
   *
   * Every command that names messages by UID runs through `onVerifiedUids`,
   * which checks the UIDs still belong to the UID space they were queued in
   * (the category/importance ops carry and check their own `data.uidValidity`).
   */
  private async executeBatchedOperation(
    type: OperationType,
    folderPath: string,
    uids: number[],
    data: any,
    space: UidSpace,
    authorityChecked = false,
  ): Promise<void> {
    const client = this.client!;
    switch (type) {
      case 'markRead': {
        await this.runOnMessages(client, type, folderPath, uids, space, null, async (targets) => {
          // Explicit IMAP-command log so the mail server / IMAP team can confirm we
          // ALWAYS issue a STORE for reads. Single read = INFO (visible by default);
          // bulk = DEBUG (a select-all mark-read would otherwise flood INFO).
          const seenDetail = `folder="${folderLogLabel(folderPath)}" ${targets.length === 1 ? `UID ${targets[0]}` : `${targets.length} UIDs [${targets.slice(0, 20).join(',')}${targets.length > 20 ? ',…' : ''}]`}`;
          if (targets.length > 1) logger.debug(`IMAP STORE +FLAGS (\\Seen) — bulk mark-read ${seenDetail}`);
          else logger.info(`IMAP STORE +FLAGS (\\Seen) — mark-read ${seenDetail}`);
          return client.addFlags(targets, ['\\Seen']);
        });
        break;
      }

      case 'markUnread':
        await this.runOnMessages(client, type, folderPath, uids, space, null, (targets) => client.removeFlags(targets, ['\\Seen']));
        break;

      case 'markStarred':
        await this.runOnMessages(client, type, folderPath, uids, space, null, (targets) => client.addFlags(targets, ['\\Flagged']));
        break;

      case 'markUnstarred':
        await this.runOnMessages(client, type, folderPath, uids, space, null, (targets) => client.removeFlags(targets, ['\\Flagged']));
        break;

      case 'setImportance':
      case 'markAnswered':
      case 'markForwarded':
        await this.runFlagOp(client, type, folderPath, uids, data, space);
        break;

      case 'move':
        await this.moveVerified(type, folderPath, uids, space, data.destPath, data?.emailIdsByUid);
        break;

      case 'copy': {
        // COPY leaves the source copies in place, so — unlike move — there is no
        // UID remap for the source rows (their UIDs don't change). The dest copies
        // get their own new UIDs, picked up by the destination folder's next sync.
        await this.runOnMessages(client, type, folderPath, uids, space, data.destPath, await this.copyCommand(client, uids, space, data.destPath));
        break;
      }

      case 'moveToTrash': {
        const trashFolder = await this.findSpecialFolder('trash');
        await this.moveVerified(type, folderPath, uids, space, trashFolder.path, data?.emailIdsByUid);
        break;
      }

      case 'moveToSpam': {
        const spamFolder = await this.findSpecialFolder('spam');
        await this.moveVerified(type, folderPath, uids, space, spamFolder.path, undefined);
        break;
      }

      case 'archive': {
        const archiveFolder = await this.findSpecialFolder('archive');
        await this.moveVerified(type, folderPath, uids, space, archiveFolder.path, undefined);
        break;
      }

      case 'delete':
        // STORE \\Deleted and EXPUNGE are ONE section. Split, a re-select between
        // them expunges the deleted messages of whatever mailbox landed in the
        // gap — the worst outcome this whole lock exists to prevent. A message
        // that is not here any more is not looked for (see followMissing).
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, (targets) =>
          expungeExactly(client, targets, folderPath));
        break;

      case 'setLabel':
        await this.runOnMessages(client, type, folderPath, uids, space, data.label, await this.copyCommand(client, uids, space, data.label));
        break;

      case 'setCategorySelection': {
        // Both halves stay protected by the same persisted row and mailbox lock.
        // A transient partial execution retries this idempotent complete snapshot.
        await withFolderSelected(this.client!, folderPath, async () => {
          if (!Number.isSafeInteger(data.uidValidity) || data.uidValidity <= 0) throw new IMAPError('Pending category selection has no mailbox identity', 'UIDVALIDITY_UNKNOWN');
          if (this.client!.getCurrentMailboxState?.()?.uidValidity !== data.uidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed', 'UIDVALIDITY_MISMATCH');
          if (this.client!.supportsGmailLabels?.() && !this.client!.canModifyGmailCategories?.()) throw new IMAPError('Sign in with Gmail OAuth to sync categories', 'GMAIL_CATEGORY_OAUTH_REQUIRED');
          await this.executeBatchedOperation('removeCategoryLabel', folderPath, uids, { ...data, categories: data.remove ?? [] }, space, true);
          await this.executeBatchedOperation('applyCategoryLabel', folderPath, uids, { ...data, categories: data.apply ?? [] }, space, true);
        });
        break;
      }

      case 'applyCategoryLabel':
      case 'removeCategoryLabel': {
        const strategy = await resolveLabelStrategy(this.client!, this.client!.host ?? data.host ?? '', (data.mode as CategoryFiling) || 'copy');
        await withFolderSelected(this.client!, folderPath, async () => {
          if (!Number.isSafeInteger(data.uidValidity) || data.uidValidity <= 0) throw new IMAPError('Pending category operation has no mailbox identity', 'UIDVALIDITY_UNKNOWN');
          if (this.client!.getCurrentMailboxState?.()?.uidValidity !== data.uidValidity) {
            throw new IMAPError('Mailbox UIDVALIDITY changed; sync this folder before changing categories', 'UIDVALIDITY_MISMATCH');
          }
          if (!authorityChecked) {
            const groups = await this.constrainLegacyClassification(type, folderPath, uids, data);
            for (const group of groups) await this.executeBatchedOperation(type, folderPath, group.uids, group.data, space, true);
            return;
          }
          const native = this.client!.supportsGmailLabels?.()
            ? (data.categories ?? []).filter((category: { slug: string }) => (GMAIL_CLASSIFICATION_CATEGORY_SLUGS as readonly string[]).includes(category.slug)) : [];
          if (native.length > 0) {
            if (!this.client!.modifyGmailCategories) throw new IMAPError('Connect Gmail with OAuth to change native categories', 'GMAIL_CATEGORY_OAUTH_REQUIRED');
            const slugs = native.map((category: { slug: string }) => category.slug);
            await this.client!.modifyGmailCategories(uids, type === 'applyCategoryLabel' ? slugs : [], type === 'removeCategoryLabel' ? slugs : [], data.uidValidity);
          }
          for (const category of (data.categories ?? [])) {
            if (native.some((entry: { slug: string }) => entry.slug === category.slug)) {
              // Native removal must also clear an older Sarv Inbox mirror, or ingestion restores the category.
              if (type === 'removeCategoryLabel') await strategy.remove(folderPath, uids, { slug: category.slug, name: category.name });
              else await this.removeLegacyNativeMirrors(folderPath, uids, category, data.uidValidity);
              continue;
            }
            if (category.slug === 'important') {
              if (!data.uidValidity || !this.client!.setImportance) throw new IMAPError('Importance sync is not supported', 'IMPORTANCE_NOT_SUPPORTED');
              await this.client!.setImportance(uids, type === 'applyCategoryLabel', data.uidValidity);
            } else if (type === 'applyCategoryLabel') {
              await strategy.apply(folderPath, uids, { slug: category.slug, name: category.name });
            } else {
              await strategy.remove(folderPath, uids, { slug: category.slug, name: category.name });
            }
          }
        });
        break;
      }

      case 'removeGmailLabels': {
        // Strip stale Gmail labels in place (STORE -X-GM-LABELS) — no delete.
        if (!this.client!.removeGmailLabels) break;
        const labels: string[] = data.labels ?? [];
        if (labels.length === 0) break;
        await withFolderSelected(this.client!, folderPath, async () => {
          if (!Number.isSafeInteger(data.uidValidity) || data.uidValidity <= 0) throw new IMAPError('Pending label cleanup has no mailbox identity', 'UIDVALIDITY_UNKNOWN');
          if (this.client!.getCurrentMailboxState?.()?.uidValidity !== data.uidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed', 'UIDVALIDITY_MISMATCH');
          const groups = await this.constrainLegacyClassification(type, folderPath, uids, data);
          for (const group of groups) if (group.data.labels.length) await this.client!.removeGmailLabels!(group.uids, group.data.labels);
        });
        break;
      }

      case 'readBack':
        await this.showAsOnServer(client, folderPath, uids, data as ReadBack, space);
        break;

      default:
        throw new Error(`Unknown operation type: ${type}`);
    }
  }

  // ========== Discarded actions ==========

  private onMailMissing?: (folderPath: string, messageId: string) => void;

  /** Wire who downloads a message the server has in a folder and this computer has not (see SyncEngine). */
  setOnMailMissing(fn: (folderPath: string, messageId: string) => void): void {
    this.onMailMissing = fn;
  }

  /**
   * Discard failed actions: all, or the one with this id. The server never made
   * the change and the list shows it as made, so each leaves a question behind:
   * where is the message, is it read, is it starred? It waits in the queue like
   * any action, also offline and across a restart, and the row is set to the
   * answer. Answers how many were discarded.
   */
  async discardFailed(only?: number): Promise<number> {
    const { storage } = this;
    if (!storage) throw new Error('OperationQueue not initialized');
    let discarded = 0;
    for (;;) {
      const failed = await storage.getFailedOperations(); // the newest of them only
      let removed = 0;
      for (const op of failed) {
        if ((only === undefined || op.id === only) && await this.discardOne(storage, op)) removed += 1;
      }
      discarded += removed;
      if (only !== undefined || removed === 0) break;
    }
    if (discarded > 0) logger.info(`Discarded ${discarded} failed operation(s)`);
    this.drainSoon();
    return discarded;
  }

  private async discardOne(storage: IEmailStorage, op: PendingOperationRecord): Promise<boolean> {
    const question = this.questionFor(op);
    // Stored first: a quit in between asks once too often, never not at all.
    const id = question && await storage.savePendingOperation(question);
    const isGone = await storage.deleteFailedOperation(op.id);
    if (!question || id === null) return isGone;
    if (!isGone) {
      // Repeated a moment ago: that change is on its way to the server again.
      await storage.deletePendingOperation(id);
      return false;
    }
    this.marks.delete(op.id);
    this.addToMemoryQueue(id, 'readBack', question.folderPath, question.uid, question.data, question);
    return true;
  }

  /** What to ask the server once `op` is discarded, or null when it changed nothing here that the server can answer for. */
  private questionFor(op: PendingOperationRecord) {
    const aspect = ASPECT_OF[op.type as OperationType];
    const isNamed = originalMessageId(op.messageId) !== null;
    if (!aspect || (!isNamed && !(op.uid > 0))) return null;
    const stored = op.data as { destPath?: string; label?: string; emailIdsByUid?: Record<string, string> } | null;
    const destPath = stored?.destPath ?? stored?.label;
    const emailId = stored?.emailIdsByUid?.[op.uid];
    const data: ReadBack = {
      aspect, ...(destPath ? { destPath } : {}), ...(isNamed ? {} : { uid: op.uid, ...(emailId ? { emailId } : {}) }),
    };
    // One each: two discarded actions on one message ask different things.
    return {
      type: 'readBack' as const, folderPath: op.folderPath, uid: -op.id, data, retryCount: 0,
      uidValidity: op.uidValidity ?? null, messageId: isNamed ? op.messageId! : null,
    };
  }

  /**
   * Show the messages of discarded actions as the server has them. Every folder
   * that may hold one is read: the one it was in, the one it was to go to, and
   * the one its row is in here. A message in none of them is looked for in the
   * others. What another action of the user on the message is still to change is
   * left alone, and so is everything when the server gives no clear answer: two
   * mails can have one Message-ID, and nothing may tell them apart.
   */
  private async showAsOnServer(client: IIMAPClient, folderPath: string, keys: number[], data: ReadBack, space: UidSpace): Promise<void> {
    const storage = this.storage!;
    const messageIds = [...new Set(keys.flatMap((key) => space.messageIdByUid?.[key] ?? []))];
    if (messageIds.length === 0) return this.showByNumber(client, folderPath, data, space);
    if (typeof storage.getRowIdentities !== 'function') return;

    const pathOf = new Map((await storage.getFolders()).map((folder) => [folder.id, folder.path]));
    const rows = new Map((await storage.getRowIdentities({ messageIds })).map((row) => [messageIdKey(row.messageId), row]));
    const here = [...rows.values()].flatMap((row) => pathOf.get(row.folderId) ?? []);
    const seen = new Map<string, Map<string, ServerCopy>>();
    const unclear = new Set<string>();
    const flagsOf = async (path: string, found: Map<string, number[]>) => this.withFlags(client, path, await this.oneEach(client, path, found, rows, unclear));
    for (const path of new Set([folderPath, ...(data.destPath ? [data.destPath] : []), ...here])) {
      const copies = await this.copiesIn(client, path, messageIds, flagsOf);
      if (copies) seen.set(path, copies);
    }

    const elsewhere = messageIds.filter((messageId) => ![...seen.values()].some((copies) => copies.has(messageIdKey(messageId))));
    let gone: RowIdentity[] = [];
    if (elsewhere.length > 0) {
      const wanted = new Set(elsewhere.map(messageIdKey));
      const { folders, serverFolders } = await this.foldersToSearch(client, folderPath, data.destPath ?? null, rows);
      const lookup = await findMessages(client, elsewhere, folders, async (path, found) => {
        seen.set(path, new Map([...(seen.get(path) ?? []), ...await flagsOf(path, found)]));
      }, serverFolders, storage);
      // Uid 0: this computer's own copy, which the server was never known to have.
      gone = [...lookup.gone].flatMap((key) => (wanted.has(key) && rows.get(key) && rows.get(key)!.uid !== 0 ? [rows.get(key)!] : []));
    }
    for (const messageId of messageIds) {
      const key = messageIdKey(messageId);
      if (unclear.has(key)) continue;
      const copies = new Map([...seen].map(([path, there]) => [path, there.get(key)]));
      const row = rows.get(key);
      if (row) await this.showCopies(row.id, folderPath, data.aspect, copies);
      else {
        const at = [...copies].find(([, copy]) => copy)?.[0];
        if (at) this.onMailMissing?.(at, messageId);
      }
    }
    if (data.aspect === 'place') await this.dropGoneRows('readBack', folderPath, gone);
  }

  /** {@link showAsOnServer} for mail without a Message-ID: its old number says where it is, while that folder counts as it did. */
  private async showByNumber(client: IIMAPClient, folderPath: string, { aspect, uid, emailId }: ReadBack, space: UidSpace): Promise<void> {
    const copies = await withFolderSelected(client, folderPath, async () => {
      const live = usableUidValidity(client.getCurrentMailboxState?.()?.uidValidity);
      return uid && live !== null && live === space.uidValidity ? this.withFlags(client, folderPath, new Map([['', [uid]]])) : null;
    });
    const copy = copies?.get('');
    const folder = copy && !emailId ? await this.storage!.getFolderByPath(folderPath) : null;
    const rowId = emailId ?? (folder ? (await this.storage!.getEmailByFolderAndUid(folder.id, uid!))?.id : undefined);
    if (copy && rowId) await this.showCopies(rowId, folderPath, aspect, new Map([[folderPath, copy]]));
  }

  /** The messages `path` holds, by the key of the id each is stored under; null when it cannot be read. */
  private async copiesIn(
    client: IIMAPClient, path: string, messageIds: string[],
    flagsOf: (path: string, found: Map<string, number[]>) => Promise<Map<string, ServerCopy>>,
  ): Promise<Map<string, ServerCopy> | null> {
    const alreadyOpen = client.getCurrentFolder?.() === path;
    try {
      return await withFolderSelected(client, path, async () => {
        if (alreadyOpen) await client.noop?.();
        return flagsOf(path, await uidsByStoredId(client, this.storage!, path, messageIds));
      });
    } catch (error) {
      if (isTransientFailure(error)) throw error;
      logger.info(`[OperationQueue] ${folderLogLabel(path)} could not be read: ${failureCause(error)}`);
      return null;
    }
  }

  /**
   * `found` in the selected folder, with the numbers its own row can have. A mail
   * that nothing tells from another one with its Message-ID is noted as `unclear`.
   */
  private async oneEach(
    client: IIMAPClient, path: string, found: Map<string, number[]>, rows: Map<string, RowIdentity>, unclear: Set<string>,
  ): Promise<Map<string, number[]>> {
    const own = new Map(found);
    for (const [key, uids] of found) {
      const row = uids.length > 1 && rows.has(key) ? await this.storage!.getEmail(rows.get(key)!.id) : null;
      if (!row) continue;
      const { uids: left } = await uidsOfStoredMail(client, this.storage!, path, row, uids);
      if (left.length > 1) unclear.add(key);
      if (left.length > 0) own.set(key, left);
      else own.delete(key);
    }
    return own;
  }

  /** Messages found in the selected folder, with their flags. The newest copy, where one is there more than once. */
  private async withFlags(client: IIMAPClient, path: string, found: Map<string, number[]>): Promise<Map<string, ServerCopy>> {
    const uids = [...found.values()].flat();
    const flagsOf = new Map(uids.length > 0 ? (await client.fetchFlagsOnly(uids, undefined, path)).map((row) => [row.uid, row.flags]) : []);
    return new Map([...found].flatMap(([key, numbers]) => {
      const uid = Math.max(...numbers.filter((number) => flagsOf.has(number)));
      return uid > 0 ? [[key, { uid, flags: flagsOf.get(uid)! }] as [string, ServerCopy]] : [];
    }));
  }

  /** Set one row to what the folders that were read say about its message (undefined: it is not in that one). */
  private async showCopies(emailId: string, folderPath: string, aspect: Aspect, copies: Map<string, ServerCopy | undefined>): Promise<void> {
    const storage = this.storage!;
    const row = await storage.getEmail(emailId);
    if (!row || await this.isStillToChange(aspect, row.messageId)) return;
    const pathOf = new Map((await storage.getFolders()).map((folder) => [folder.id, folder.path]));
    const filedIn = pathOf.get(row.folderId);
    // Where it is here, if the server has it there too: a mail can be in several folders.
    const home = [filedIn, folderPath, ...copies.keys()].find((path) => path !== undefined && copies.get(path));
    if (!home) return;
    const copy = copies.get(home)!;
    const before = row.tags || '||';
    let tags = before;
    let place = {};
    if (aspect === 'place') {
      const folder = await storage.getFolderByPath(home);
      if (!folder) return; // not listed here yet: the next sync brings the folder, and the mail with it
      for (const [path, there] of copies) tags = (there ? addTag : removeTag)(tags, path);
      place = folder.id === row.folderId && row.uid === copy.uid ? {} : { folderId: folder.id, uid: copy.uid };
    } else if (aspect === 'star') {
      tags = (copy.flags.includes('\\Flagged') ? addTag : removeTag)(tags, 'starred');
    } else if (!hasTag(tags, 'snoozed')) { // a snoozed one is unread by the user's own wish
      tags = (copy.flags.includes('\\Seen') ? addTag : removeTag)(tags, 'read');
    }
    if (tags === before && Object.keys(place).length === 0) return;
    await storage.updateEmail(emailId, { ...place, tags });
    await this.announce(new Set([home, ...(filedIn ? [filedIn] : []), ...copies.keys()]), 'reading back a discarded action');
  }

  /** Whether another action, waiting or failed, is about the same thing of this message: the list shows that one. */
  private async isStillToChange(aspect: Aspect, messageId: string): Promise<boolean> {
    const key = messageIdKey(messageId);
    const stored = [...await this.storage!.getPendingOperations(), ...await this.storage!.getFailedOperations()];
    return stored.some((op) => ASPECT_OF[op.type as OperationType] === aspect && !!op.messageId && messageIdKey(op.messageId) === key);
  }

  /** Native category assignment retires only this app's old mirrors, preserving native labels. */
  private async removeLegacyNativeMirrors(folderPath: string, uids: number[], category: { slug: string; name: string }, uidValidity: number): Promise<void> {
    const requested = new Set(uids);
    const rows = (await this.client!.fetchFlagsOnly(uids, undefined, folderPath)).filter((row) => requested.has(row.uid));
    if (this.client!.getCurrentMailboxState?.()?.uidValidity !== uidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed during native mirror cleanup', 'UIDVALIDITY_MISMATCH');
    if (new Set(rows.map((row) => row.uid)).size !== requested.size) throw new IMAPError('The selected message no longer exists', 'MESSAGE_NOT_FOUND');
    for (const row of rows) {
      const labels = (row.labels ?? []).filter((label) => isSarvLabelPath(label) &&
        (categorySlugFromLabel(label, SARV_LABEL_PARENT, [category]) ?? categorySlugFromLabel(label, SARV_LABEL_PARENT)) === category.slug);
      if (!labels.length) continue;
      if (!this.client!.removeGmailLabels) throw new IMAPError('This client cannot clean up legacy category mirrors', 'GMAIL_LABELS_NOT_SUPPORTED');
      await this.client!.removeGmailLabels([row.uid], labels);
    }
  }

  /** Older AI/backfill rows may replay only changes compatible with the latest authority. */
  private async constrainLegacyClassification(
    type: 'applyCategoryLabel' | 'removeCategoryLabel' | 'removeGmailLabels',
    folderPath: string, uids: number[], data: any,
  ): Promise<Array<{ uids: number[]; data: any }>> {
    const folder = await this.storage!.getFolderByPath(folderPath);
    if (!folder || folder.uidValidity !== data.uidValidity) throw new IMAPError('Stored mailbox identity changed', 'UIDVALIDITY_MISMATCH');
    const [pending, failed] = await Promise.all([this.storage!.getPendingOperations(), this.storage!.getFailedOperations()]);
    const manualOps = [...pending, ...failed].filter((op) => op.folderPath === folderPath && ['setImportance', 'setCategorySelection'].includes(op.type))
      .sort((a, b) => a.id - b.id);
    const definitions = await (this.storage as unknown as { getCategoryDefinitions?: () => KnownCategory[] | Promise<KnownCategory[]> }).getCategoryDefinitions?.();
    const groups = new Map<string, { uids: number[]; data: any }>();
    const folders = await this.storage!.getFolders?.();
    for (const uid of uids) {
      const email = await this.storage!.getEmailByFolderAndUid(folder.id, uid);
      // Unknown native discovery cannot authorize an older AI classification.
      if (email?.gmailCategoriesPending || (email && isSpamProtectedEmail(email, folder, folders))) continue;
      const selection = email ? existingCategoryClassification(email)?.categories ?? null : null;
      let desired = selection === null ? null : new Set(selection.filter((slug) => slug !== 'important'));
      // Gmail's native/manual marker is independent of category authority.
      // A native false is still eligible for AI; an explicit manual false is not.
      let important: boolean | null = email?.manualImportant ?? (email?.gmailImportant === true ? true
        : email?.gmailImportant != null ? null : selection === null ? null : selection.includes('important'));
      // Persisted manual intent protects the interval before its local projection
      // commits, including restart replay and explicitly retried failed actions.
      for (const op of manualOps) {
        if (op.uid !== uid) continue;
        const intent = op.data as { uidValidity?: number; important?: boolean; apply?: Array<{ slug: string }>; remove?: Array<{ slug: string }> };
        if (intent?.uidValidity !== data.uidValidity) continue;
        if (op.type === 'setImportance') important = intent.important === true;
        else {
          desired = new Set((intent.apply ?? []).filter((category) => category.slug !== 'important').map((category) => category.slug));
          if (intent.apply?.some((category) => category.slug === 'important')) important = true;
          if (intent.remove?.some((category) => category.slug === 'important')) important = false;
        }
      }
      const allowed = (slug: string): boolean => {
        const selected = slug === 'important' ? important : desired?.has(slug) ?? null;
        return selected === null || (type === 'applyCategoryLabel' ? selected : !selected);
      };
      const next = type === 'removeGmailLabels' ? {
        ...data,
        labels: (data.labels ?? []).filter((label: string) => {
          // Only this app's category mirrors are stale AI cleanup. Ordinary
          // user labels retain the explicit operation's existing semantics.
          if (!isSarvLabelPath(label)) return true;
          const slug = categorySlugFromLabel(label, SARV_LABEL_PARENT, definitions)
            ?? categorySlugFromLabel(label, SARV_LABEL_PARENT);
          // Old app Important mirrors are unrelated to the native Important flag.
          return !slug || slug === 'important' || (GMAIL_CLASSIFICATION_CATEGORY_SLUGS as readonly string[]).includes(slug) || allowed(slug);
        }),
      } : { ...data, categories: (data.categories ?? []).filter((category: { slug: string }) => allowed(category.slug)) };
      const payload = JSON.stringify(next);
      const group = groups.get(payload);
      if (group) group.uids.push(uid);
      else groups.set(payload, { uids: [uid], data: next });
    }
    return [...groups.values()];
  }

  // ========== UID-space verification ==========

  /**
   * Run `command` on an operation's UIDs inside ONE folder section, once they
   * are known to name the messages the user acted on (see {@link UidSpace}).
   * The check and the command share the section: a re-select between them
   * would make the check about another mailbox. Nothing runs when no UID
   * survives the check. Answers what was sent, and the messages that turned out
   * not to be there (see {@link followMissing}): all of them, when the server has
   * no such folder any more. Not for a permanent delete, which is not followed.
   */
  private async onVerifiedUids(
    client: IIMAPClient,
    type: OperationType,
    folderPath: string,
    uids: number[],
    space: UidSpace | undefined,
    emailIdsByUid: Record<string, string> | undefined,
    command: MessageCommand,
  ): Promise<{ target: VerifiedUids; missing: MissingMessage[] }> {
    const queuedIn = space ?? { uidValidity: null };
    let isOpen = false;
    try {
      return await withFolderSelected(client, folderPath, async () => {
        isOpen = true;
        const target = await this.verifyUidSpace(client, type, folderPath, uids, queuedIn, emailIdsByUid);
        const notFound = target.uids.length > 0 ? await command(target.uids, target) : [];
        return { target, missing: [...(target.absent ?? []), ...this.missingOf(target, notFound ?? [])] };
      });
    } catch (error) {
      if (isOpen || type === 'delete' || !isMailboxMissing(error)) throw error;
      const folder = await this.storage!.getFolderByPath(folderPath);
      const missing: MissingMessage[] = [];
      for (const queuedUid of new Set(uids)) missing.push({ queuedUid, messageId: await this.queuedMessageId(folder, queuedUid, queuedIn, emailIdsByUid) });
      return { target: newTarget(), missing };
    }
  }

  /** The messages behind UIDs a command found nothing for. */
  private missingOf(target: VerifiedUids, uids: number[]): MissingMessage[] {
    return uids.map((uid) => ({ queuedUid: queuedUid(target, uid), messageId: target.messageIdByUid?.[uid] ?? null }));
  }

  /** Run a flag or copy command on an operation's messages, wherever they are now. */
  private async runOnMessages(
    client: IIMAPClient,
    type: OperationType,
    folderPath: string,
    uids: number[],
    space: UidSpace | undefined,
    destPath: string | null,
    command: MessageCommand,
  ): Promise<void> {
    const { missing } = await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, command);
    await this.followMissing(client, type, folderPath, destPath, missing, async (_path, target) =>
      this.missingOf(target, await command(target.uids, target) ?? []));
  }

  /**
   * COPY, answering the UIDs that were not there to copy. Which those are is
   * asked first, as not every server says it afterwards: were it asked after the
   * COPY and the line dropped, the action would be repeated and the mail be
   * there twice. A repeat leaves out what an earlier try has copied.
   */
  private async copyCommand(client: IIMAPClient, queued: number[], space: UidSpace, destPath: string): Promise<MessageCommand> {
    const made = await this.copiesMadeBefore(client, queued, space, destPath);
    return async (uids, target) => {
      const isMade = (uid: number) => made.has(queuedUid(target, uid));
      const there = await this.uidsThere(client, uids);
      const present = uids.filter((uid) => there.has(uid) && !isMade(uid));
      if (present.length > 0) await this.markDestination(client, present.map((uid) => queuedUid(target, uid)), space, destPath);
      const uidMap = present.length > 0 ? await client.copyMessages(present, destPath) : null;
      // A server that names the copies names one for every message it copied.
      const isCopied = (uid: number) => isMade(uid) || (there.has(uid) && (!uidMap || uidMap.size === 0 || uidMap.has(uid)));
      return uids.filter((uid) => !isCopied(uid));
    };
  }

  // ========== A repeated COPY ==========

  /**
   * Note what number the next message in `destPath` will get, before the first
   * COPY of these actions. A line that drops after the COPY leaves the action to
   * be repeated, and a second COPY would put the mail there twice. The note is
   * kept with the stored action, so it holds across a restart. Without one (the
   * server does not say) the action is repeated whole, as it was before.
   */
  private async markDestination(client: IIMAPClient, queued: number[], space: UidSpace, destPath: string): Promise<void> {
    const ids = queued.flatMap((uid) => space.operationIdByUid?.[uid] ?? []).filter((id) => this.marks.get(id)?.path !== destPath);
    if (ids.length === 0) return;
    let mark: DestinationMark;
    try {
      const { uidNext, uidValidity } = await client.getFolderStatus(destPath);
      if (!(uidNext > 0) || usableUidValidity(uidValidity) === null) return;
      mark = { path: destPath, uidNext, uidValidity };
    } catch (error) {
      if (isTransientFailure(error)) throw error;
      return; // the COPY that follows says what is wrong with the folder
    }
    for (const id of ids) this.marks.set(id, mark);
    try {
      await this.storage!.notePendingOperations?.(ids, { [DESTINATION_MARK_KEY]: mark });
    } catch (error) {
      logger.warn(`[OperationQueue] a note on ${ids.length} operation(s) holds for this session only: ${failureCause(error)}`);
    }
  }

  /** What an earlier try of these actions has copied to `destPath`: per queued UID, the copy's number there. */
  private async copiesMadeBefore(client: IIMAPClient, queued: number[], space: UidSpace, destPath: string): Promise<Map<number, number>> {
    const made = new Map<number, number>();
    const tried = queued.flatMap((uid) => {
      const mark = this.marks.get(space.operationIdByUid?.[uid] ?? -1);
      const messageId = space.messageIdByUid?.[uid];
      const onServer = originalMessageId(messageId);
      return mark?.path === destPath && messageId && onServer ? [{ uid, mark, messageId, onServer }] : [];
    });
    if (tried.length === 0) return made;
    const alreadyOpen = client.getCurrentFolder?.() === destPath;
    try {
      await withFolderSelected(client, destPath, async () => {
        if (alreadyOpen) await client.noop?.();
        const uidValidity = usableUidValidity(client.getCurrentMailboxState?.()?.uidValidity);
        const there = await uidsByMessageId(client, tried.map((message) => message.onServer));
        const taken = new Set<number>();
        for (const { uid, mark, messageId, onServer } of tried) {
          // An older one is the user's own, and one copy stands for one action.
          const since = (there.get(messageIdKey(onServer)) ?? []).filter((number) => number >= mark.uidNext && !taken.has(number));
          if (since.length === 0 || uidValidity !== mark.uidValidity) continue;
          // Another mail with this Message-ID may have come there meanwhile. Were it
          // taken for the copy, the mail itself would be deleted next.
          const [row] = await this.storage!.getEmailsByMessageIds([messageId]);
          const [copy, ...others] = row ? (await uidsOfStoredMail(client, this.storage!, destPath, row, since)).uids : [];
          if (copy === undefined || others.length > 0) continue;
          taken.add(copy);
          made.set(uid, copy);
        }
      });
    } catch (error) {
      if (isTransientFailure(error)) throw error;
      logger.warn(`[OperationQueue] ${folderLogLabel(destPath)} could not be asked for earlier copies: ${failureCause(error)}`);
    }
    if (made.size > 0) logger.info(`[OperationQueue] ${made.size} of ${tried.length} message(s) had already been copied to ${folderLogLabel(destPath)}`);
    return made;
  }

  /**
   * MOVE. A server without that command is sent a COPY and then a delete, and
   * for a message whose COPY an earlier try has made (`made`) the delete is all
   * that is left to do.
   */
  private async moveOrFinish(
    client: IIMAPClient, folderPath: string, target: VerifiedUids, made: Map<number, number>, space: UidSpace, destPath: string,
  ): Promise<Map<number, number> | null> {
    if (client.hasCapability('MOVE')) return client.moveMessages(target.uids, destPath);
    const isMade = (uid: number) => made.has(queuedUid(target, uid));
    const toCopy = target.uids.filter((uid) => !isMade(uid));
    const toDelete = target.uids.filter(isMade);
    let uidMap: Map<number, number> | null = new Map();
    if (toCopy.length > 0) {
      await this.markDestination(client, toCopy.map((uid) => queuedUid(target, uid)), space, destPath);
      uidMap = await client.moveMessages(toCopy, destPath);
    }
    await expungeExactly(client, toDelete, folderPath);
    // Only a full answer may be taken for one: who is not in it counts as not moved.
    if (toCopy.length > 0 && !uidMap?.size) return null;
    return new Map([...uidMap!, ...toDelete.map((uid): [number, number] => [uid, made.get(queuedUid(target, uid))!])]);
  }

  /** Those of `uids` the selected mailbox holds; all, when the server will not say. */
  private async uidsThere(client: IIMAPClient, uids: number[]): Promise<Set<number>> {
    try {
      return new Set(await client.search({ uid: uids }));
    } catch (error) {
      if (isTransientFailure(error)) throw error;
      return new Set(uids);
    }
  }

  // ========== Messages another client moved ==========

  /**
   * Finish an action whose messages are not in their folder any more: another
   * device moved them, or a server rule did. The server answers OK to a command
   * that names no message, so this used to count as done: the list showed the
   * mail archived, deleted or starred, and the server never heard of it.
   *
   * Each message is looked for by its Message-ID, the likely folders first. Where
   * it is found the action is carried out there and the row follows it. One that
   * is nowhere on the server any more takes its row with it, as it would at the
   * next sync; only a message the server is known to have had (it was queued by a
   * number), so a copy that exists on this computer alone is never removed. When
   * neither can be said the action fails, and the Outbox shows it.
   *
   * A move never takes the user's own copy of the message along (the one in Sent
   * of mail to oneself). When only that one is left, the row is shown there.
   *
   * A permanent delete is not followed: whoever moved the message out of Trash
   * meanwhile wanted to keep it.
   */
  private async followMissing(
    client: IIMAPClient,
    type: OperationType,
    folderPath: string,
    destPath: string | null,
    missing: MissingMessage[],
    act: (path: string, target: VerifiedUids) => Promise<MissingMessage[]>,
  ): Promise<void> {
    if (missing.length === 0 || typeof this.storage!.getRowIdentities !== 'function') return;
    const open = new Map(missing.map((message) => [message.queuedUid, message]));
    try {
      await this.actWhereFound(client, type, folderPath, destPath, open, act);
    } catch (error) {
      if (error instanceof ActionNotPlacedError || error instanceof ActionUnfinishedError) throw error;
      // The others of the batch are done: made again, a copy would be there twice.
      throw new ActionUnfinishedError([...open.keys()], error);
    }
  }

  /** The work of {@link followMissing}. A message that is dealt with leaves `open`. */
  private async actWhereFound(
    client: IIMAPClient,
    type: OperationType,
    folderPath: string,
    destPath: string | null,
    open: Map<number, MissingMessage>,
    act: (path: string, target: VerifiedUids) => Promise<MissingMessage[]>,
  ): Promise<void> {
    const storage = this.storage!;
    const missing = [...open.values()];
    const named = missing.filter((message): message is MissingMessage & { messageId: string } => isFindableId(message.messageId));
    // A read mark is mostly set by itself, on opening: not worth an alarm for a
    // message that nothing here can name any more.
    const isReadMark = type === 'markRead' || type === 'markUnread';
    const notPlaced = isReadMark ? [] : missing.filter((message) => !isFindableId(message.messageId));
    const refused: MissingMessage[] = [];
    let refusal: unknown;
    const rows = new Map((await storage.getRowIdentities!({ messageIds: named.map((message) => message.messageId) }))
      .map((row) => [messageIdKey(row.messageId), row]));
    const wanted = new Map(named
      // Uid 0: this computer's own copy, which the server was never known to have.
      .filter((message) => message.queuedUid > 0 || rows.get(messageIdKey(message.messageId))?.uid !== 0)
      .map((message) => [messageIdKey(message.messageId), message]));
    // Nothing is done, and nothing said, about the ones in neither list.
    const isMeant = new Set<MissingMessage>([...wanted.values(), ...notPlaced]);
    for (const message of missing) if (!isMeant.has(message)) open.delete(message.queuedUid);

    if (wanted.size > 0) {
      const isMove = destPath !== null && !OperationQueue.COPY_OP_TYPES.has(type);
      const { folders, ownMail, serverFolders } = await this.foldersToSearch(client, folderPath, destPath, rows);
      const openBefore = client.getCurrentFolder?.();
      const lookup = await findMessages(client, [...wanted.values()].map((message) => message.messageId), folders, async (path, found, notIn) => {
        const target = newTarget();
        for (const [key, uids] of found) {
          const message = wanted.get(key)!;
          // Two messages with one Message-ID: nothing says which of them is meant.
          if (uids.length !== 1) {
            if (!isReadMark) notPlaced.push(message);
            continue;
          }
          target.uids.push(uids[0]);
          target.messageIdByUid[uids[0]] = message.messageId;
          target.queuedAs[uids[0]] = message.queuedUid;
        }
        if (target.uids.length === 0) return;
        const isLeftAlone = isMove && ownMail.has(path);
        let notMade: MissingMessage[] = [];
        try {
          // Found in the destination, the other device did the same: only the number is missing here.
          if (isMove && path === destPath) await this.settleMove(folderPath, path, target, new Map(target.uids.map((uid) => [uid, uid])), undefined);
          else if (path !== destPath && !isLeftAlone) notMade = await act(path, target);
        } catch (error) {
          if (isTransientFailure(error)) throw error;
          // Refused in this folder: that is about these messages only, and the
          // server's own answer is what is kept of it.
          refusal ??= error;
          refused.push(...this.missingOf(target, target.uids));
          return;
        }
        for (const { queuedUid } of this.missingOf(target, target.uids)) open.delete(queuedUid);
        for (const message of notMade) open.set(message.queuedUid, message);
        notPlaced.push(...notMade);
        if (!isMove || isLeftAlone) await this.followRows(type, folderPath, path, target, rows, notIn);
      }, serverFolders, storage);
      // The action is done by now: a folder that does not open again (it may be the one that is gone) does not make it a failed one.
      if (openBefore && client.getCurrentFolder?.() !== openBefore) {
        await client.ensureFolderSelected?.(openBefore).catch((error: unknown) => logger.info(`[OperationQueue] ${folderLogLabel(openBefore)} could not be opened again: ${failureCause(error)}`));
      }

      const lost = [...lookup.gone].map((key) => wanted.get(key)!).filter((message) => message.queuedUid > 0);
      const removed = await this.dropGoneRows(type, folderPath, lost.flatMap((message) => rows.get(messageIdKey(message.messageId)) ?? []));
      logger.info(`[OperationQueue] ${type} in ${folderLogLabel(folderPath)}: ${wanted.size} message(s) were no longer there; `
        + `${wanted.size - lookup.gone.size - lookup.unknown.size} found elsewhere, ${lookup.gone.size} gone from the server (${removed} removed here), ${lookup.unknown.size} not found`);
      notPlaced.push(...[...lookup.unknown].map((key) => wanted.get(key)!));
    }
    const uidsOf = (messages: MissingMessage[]) => messages.map((message) => message.queuedUid);
    if (refused.length > 0) throw new ActionUnfinishedError(uidsOf([...refused, ...notPlaced]), refusal);
    if (notPlaced.length > 0) throw new ActionNotPlacedError(uidsOf(notPlaced));
  }

  /**
   * The folders a message may be in, the likely ones first (on Gmail three of
   * them hold everything, unless the user keeps All Mail from mail programs),
   * and Sent and Drafts among them, which come last: a message the action was
   * not on there has its own copy in them. `serverFolders` answers the ones the
   * server has now, for what is in none of these.
   */
  private async foldersToSearch(
    client: IIMAPClient, folderPath: string, destPath: string | null, rows: Map<string, RowIdentity>,
  ): Promise<{ folders: LookupFolder[]; ownMail: Set<string>; serverFolders: () => Promise<ServerFolders> }> {
    const stored = await this.storage!.getFolders();
    const isGmail = client.supportsGmailLabels?.() === true;
    const thoseWithAllMail = <F extends ClassifiableFolder>(folders: F[]): F[] => (isGmail && folders.some(isAllMailSuperset)
      ? folders.filter((folder) => isAllMailSuperset(folder) || isTrashFolder(folder) || isSpamFolder(folder))
      : folders);
    const ownMail = new Set<string>();
    const noteOwnMail = (folders: ClassifiableFolder[]) => {
      for (const folder of folders) {
        if (folder.path !== folderPath && folder.path !== destPath && (isSentFolder(folder) || isDraftsFolder(folder))) ownMail.add(folder.path);
      }
    };
    const inOrder = (paths: string[]) => [...new Set([...paths.filter((path) => !ownMail.has(path)), ...paths])];

    noteOwnMail(stored);
    const rowFolders = new Set([...rows.values()].map((row) => row.folderId));
    const likely = [
      folderPath, ...(destPath === null ? [] : [destPath]),
      ...stored.filter((folder) => rowFolders.has(folder.id)).map((folder) => folder.path),
      ...(['inbox', 'archive', 'trash', 'spam'] as const).flatMap((role) => findFolderByType(stored, role)?.path ?? []),
      ...thoseWithAllMail(stored).map((folder) => folder.path),
    ];
    const synced = new Set(stored.filter((folder) => usableUidValidity(folder.uidValidity) !== null).map((folder) => folder.path));

    const serverFolders = async (): Promise<ServerFolders> => {
      try {
        const listed = flattenFolders(await client.listFolders()).filter((folder) => folder.selectable !== false);
        noteOwnMail(listed);
        return {
          paths: inOrder(thoseWithAllMail(listed).map((folder) => folder.path)),
          // Mail archived in Gmail is in All Mail alone: with that one hidden it is nowhere to be seen.
          all: listed.length > 0 && (!isGmail || listed.some(isAllMailSuperset)),
        };
      } catch (error) {
        if (isTransientFailure(error)) throw error;
        logger.warn(`[OperationQueue] could not list the server's folders: ${failureCause(error)}`);
        return { paths: [], all: false };
      }
    };
    return {
      folders: inOrder(likely).map((path) => ({ path, knownToOpen: path === folderPath || synced.has(path) })),
      ownMail,
      serverFolders,
    };
  }

  /** Whether something else the user did to a message still waits for the server: its row is that action's then. */
  private async waitingFor(type: OperationType, folderPath: string): Promise<(messageId: string) => boolean> {
    const others = [...await this.storage!.getPendingOperations(), ...this.queue]
      .filter((op) => op.messageId && !(op.type === type && op.folderPath === folderPath));
    const waiting = new Set(others.map((op) => messageIdKey(op.messageId)));
    return (messageId) => waiting.has(messageIdKey(messageId));
  }

  /**
   * The rows of messages found in `path` go there, out of a folder that is shown
   * not to hold them. The server has the action by then: a database that fails
   * here leaves the rows to the next sync, and nothing is reported or repeated.
   */
  private async followRows(
    type: OperationType,
    folderPath: string,
    path: string,
    target: Pick<VerifiedUids, 'uids' | 'messageIdByUid'>,
    rows: Map<string, RowIdentity>,
    notIn: Lookup['notIn'],
  ): Promise<void> {
    const storage = this.storage!;
    const changed = new Set<string>();
    try {
      const folder = await storage.getFolderByPath(path);
      if (!folder) return; // not listed here yet: the next sync brings the folder, and the mail with it
      const isWaiting = await this.waitingFor(type, folderPath);
      const pathOf = new Map((await storage.getFolders()).map((stored) => [stored.id, stored.path]));
      for (const uid of target.uids) {
        const messageId = target.messageIdByUid![uid];
        const row = rows.get(messageIdKey(messageId));
        if (!row || isWaiting(messageId)) continue;
        if (row.folderId === folder.id) {
          if (row.uid !== uid) await storage.updateEmail(row.id, { uid });
          continue;
        }
        const from = pathOf.get(row.folderId);
        if (!from || !notIn.get(from)?.has(messageIdKey(messageId))) continue;
        const email = await storage.getEmail(row.id);
        if (!email) continue;
        await storage.updateEmail(row.id, { folderId: folder.id, uid, tags: addTag(removeTag(email.tags || '||', from), path) });
        changed.add(from).add(path);
      }
    } catch (error) {
      logger.warn(`[OperationQueue] could not follow moved mail to ${folderLogLabel(path)}: ${failureCause(error)}`);
    }
    await this.announce(changed, 'following moved mail');
  }

  /** Remove the rows of messages the server had and has no more. Answers how many went; the next sync does it when the database cannot. */
  private async dropGoneRows(type: OperationType, folderPath: string, rows: RowIdentity[]): Promise<number> {
    if (rows.length === 0) return 0;
    const storage = this.storage!;
    try {
      const isWaiting = await this.waitingFor(type, folderPath);
      const gone = rows.filter((row) => !isWaiting(row.messageId));
      const pathOf = new Map((await storage.getFolders()).map((stored) => [stored.id, stored.path]));
      if (gone.length > 0) await storage.deleteEmails(gone.map((row) => row.id));
      await this.announce(new Set(gone.flatMap((row) => pathOf.get(row.folderId) ?? [])), 'removing mail that is gone from the server');
      return gone.length;
    } catch (error) {
      logger.warn(`[OperationQueue] could not remove ${rows.length} message(s) that are gone from the server: ${failureCause(error)}`);
      return 0;
    }
  }

  /** Count folders again and have their open lists read again. */
  private async announce(paths: Set<string>, context: string): Promise<void> {
    await refreshCountsForFolders(this.storage!, paths, context);
    for (const path of paths) this.onFolderChanged?.(path);
  }

  /**
   * The UIDs to send. Unchanged when the live mailbox reports the UIDVALIDITY
   * the operation was queued under (or the folder never had one to record);
   * otherwise every UID is found again by Message-ID, and one that cannot be
   * found exactly once is dropped — never sent as a bare number into a UID
   * space where it names some other message. A dropped action is logged; the
   * folder's re-sync then shows the message as the server has it.
   *
   * An operation queued by Message-ID alone (no UID known, see
   * {@link messageIdOperationKey}) — and any number that is not a UID — is
   * always found by its Message-ID, whatever the UID space.
   */
  private async verifyUidSpace(
    client: IIMAPClient,
    type: OperationType,
    folderPath: string,
    uids: number[],
    space: UidSpace,
    emailIdsByUid: Record<string, string> | undefined,
  ): Promise<VerifiedUids> {
    const byNumber = uids.filter((uid) => uid > 0);
    const byMessageId = uids.filter((uid) => !(uid > 0));
    const numbered = byNumber.length > 0
      ? await this.verifyNumberedUids(client, type, folderPath, byNumber, space, emailIdsByUid)
      : { uids: [] };
    if (byMessageId.length === 0) return numbered;
    const found = await this.resolveByMessageId(client, folderPath, byMessageId, space, undefined);
    logger.info(`[OperationQueue] ${type} in ${folderLogLabel(folderPath)}: ${found.uids.length} of ${byMessageId.length} message(s) queued by Message-ID found`);
    return this.withFound(numbered, found, emailIdsByUid);
  }

  /** Verified UIDs, and the messages found again beside them. */
  private withFound(numbered: VerifiedUids, found: VerifiedUids, emailIdsByUid: Record<string, string> | undefined): VerifiedUids {
    const seen = new Set(numbered.uids);
    // The rows a mixed batch names by the key each was queued under.
    const rowOf = Object.fromEntries(Object.entries(found.queuedAs ?? {})
      .flatMap(([uid, key]) => (emailIdsByUid?.[key] ? [[uid, emailIdsByUid[key]]] : [])));
    return {
      ...numbered,
      uids: [...numbered.uids, ...found.uids.filter((uid) => !seen.has(uid))],
      messageIdByUid: { ...numbered.messageIdByUid, ...found.messageIdByUid },
      ...(numbered.emailIdsByUid ? { emailIdsByUid: { ...numbered.emailIdsByUid, ...rowOf } } : {}),
      queuedAs: { ...numbered.queuedAs, ...found.queuedAs },
      absent: [...(numbered.absent ?? []), ...(found.absent ?? [])],
    };
  }

  /** {@link verifyUidSpace} for real UIDs (> 0). */
  private async verifyNumberedUids(
    client: IIMAPClient,
    type: OperationType,
    folderPath: string,
    uids: number[],
    space: UidSpace,
    emailIdsByUid: Record<string, string> | undefined,
  ): Promise<VerifiedUids> {
    const recorded = space.uidValidity;
    const live = usableUidValidity(client.getCurrentMailboxState?.()?.uidValidity);
    const asQueued: VerifiedUids = {
      uids,
      ...(emailIdsByUid ? { emailIdsByUid } : {}),
      ...(space.messageIdByUid ? { messageIdByUid: space.messageIdByUid } : {}),
    };
    if (recorded === 0 || (recorded !== null && (live === null || live === recorded))
      || (recorded === null && live !== null && await this.legacySpaceIsCurrent(folderPath, uids, live, space))) {
      return this.withoutWrongNumbers(client, type, folderPath, asQueued, space, recorded === 0 && live !== null);
    }
    const found = await this.resolveByMessageId(client, folderPath, uids, space, emailIdsByUid);
    const why = recorded === null ? 'queued before its UID space was recorded' : `mailbox UIDVALIDITY changed (${recorded} -> ${live ?? 'unknown'})`;
    logger.warn(
      `[OperationQueue] ${type} in ${folderLogLabel(folderPath)}: ${why}; `
      + `${found.uids.length} of ${uids.length} message(s) found again by Message-ID, ${uids.length - found.uids.length} dropped`,
    );
    return found;
  }

  /**
   * A number can be another message's in a folder that still counts as it did.
   * Either nothing was known of the folder's numbering when the action was queued
   * (`isUnproven`), so that it may be another folder by now, made under the name
   * of the one the user saw. Or the row holds a wrong number, which an earlier
   * move, done by an older version, wrote there: the user's own moves and copies,
   * of any number of messages, are looked at in one question for that. A number
   * counts as long as its own message is under it; where it names other mail the
   * message is found by its Message-ID. One that names nothing there is left to
   * the command, which reports it.
   */
  private async withoutWrongNumbers(
    client: IIMAPClient, type: OperationType, folderPath: string, asQueued: VerifiedUids, space: UidSpace, isUnproven: boolean,
  ): Promise<VerifiedUids> {
    if (!isUnproven && type !== 'move' && type !== 'copy') return asQueued;
    const idOf = new Map(asQueued.uids.flatMap((uid) => {
      const messageId = asQueued.messageIdByUid?.[uid];
      return messageId ? [[uid, messageId] as [number, string]] : [];
    }));
    if (idOf.size === 0) return asQueued;
    let wrong: Set<number>;
    try {
      wrong = new Set((await client.fetchMessagesByUID([...idOf.keys()], ENVELOPE_ONLY))
        .filter((message) => idOf.has(message.uid) && isServerMessageId(message.envelope?.messageId) && !isStoredAs(message, idOf.get(message.uid)!))
        .map((message) => message.uid));
    } catch (error) {
      if (isUnproven || isTransientFailure(error)) throw error;
      logger.warn(`[OperationQueue] ${type} in ${folderLogLabel(folderPath)}: the numbers could not be checked: ${failureCause(error)}`);
      return asQueued;
    }
    if (wrong.size === 0) return asQueued;
    const found = await this.resolveByMessageId(client, folderPath, [...wrong], space, asQueued.emailIdsByUid);
    logger.warn(`[OperationQueue] ${type} in ${folderLogLabel(folderPath)}: ${wrong.size} of ${asQueued.uids.length} number(s) name other mail; ${found.uids.length} message(s) found again by Message-ID`);
    return this.withFound({ ...asQueued, uids: asQueued.uids.filter((uid) => !wrong.has(uid)) }, found, asQueued.emailIdsByUid);
  }

  /**
   * Whether operations queued by a build that recorded no UID space (1.5.2 and
   * older) can still be trusted by UID: the folder's stored UIDVALIDITY is the
   * live one (no reset pending), and the folder took no new UID space (a re-key,
   * recorded in `rekeyedAt`) at or after the oldest of them was queued. Then the
   * UIDs are numbered as they were when the user acted, whatever the folder
   * holds now — an offline archive of the whole Inbox, a Not-spam of the whole
   * Spam folder or an emptied Trash queued just before the upgrade has already
   * re-filed or deleted every local row it was about, and still runs.
   *
   * Never by the folder's rows: a re-key keeps rows that had no UID (a local
   * draft, a move in flight) and the re-sync gives them a UID in the NEW space
   * while they keep their old `created_at`, so a row older than the operation
   * proves nothing about the space it was queued in.
   *
   * Anything short of that (a missing queue time, an unreadable store) means "no".
   */
  private async legacySpaceIsCurrent(folderPath: string, uids: number[], live: number, space: UidSpace): Promise<boolean> {
    const queuedAt = uids.map((uid) => space.queuedAtByUid?.[uid]);
    if (queuedAt.length === 0 || queuedAt.some((at) => typeof at !== 'number')) return false;
    try {
      const folder = await this.storage!.getFolderByPath(folderPath);
      if (!folder || usableUidValidity(folder.uidValidity) !== live) return false;
      return !rekeyedSince(folder, Math.min(...(queuedAt as number[])));
    } catch (error) {
      logger.warn(`[OperationQueue] could not check the UID space of ${folderLogLabel(folderPath)}: ${failureCause(error)}`);
      return false;
    }
  }

  /**
   * Find each queued message's UID in the selected mailbox by its Message-ID —
   * the one recorded when it was queued, or else read from the local row it was
   * queued against (see `queuedRow`). SEARCH HEADER is a substring match, so a
   * hit must be the only one and its envelope must carry exactly that Message-ID.
   */
  private async resolveByMessageId(
    client: IIMAPClient,
    folderPath: string,
    uids: number[],
    space: UidSpace,
    emailIdsByUid: Record<string, string> | undefined,
  ): Promise<VerifiedUids> {
    const folder = await this.storage!.getFolderByPath(folderPath);
    const wanted: Array<{ queuedUid: number; messageId: string }> = [];
    for (const queuedUid of new Set(uids)) {
      const messageId = await this.queuedMessageId(folder, queuedUid, space, emailIdsByUid);
      if (messageId && messageIdSearchValue(messageId)) wanted.push({ queuedUid, messageId });
    }
    const found = await uidsByStoredId(client, this.storage!, folderPath, wanted.map((message) => message.messageId));
    const result = { ...newTarget(), absent: [] as MissingMessage[] };
    for (const { queuedUid, messageId } of wanted) {
      const there = found.get(messageIdKey(messageId)) ?? [];
      if (there.length !== 1) result.absent.push({ queuedUid, messageId });
      if (there.length !== 1 || result.uids.includes(there[0])) continue;
      result.uids.push(there[0]);
      result.messageIdByUid[there[0]] = messageId;
      result.queuedAs[there[0]] = queuedUid;
    }
    return result;
  }

  /** The Message-ID recorded when it was queued, or that of the row it was queued against. */
  private async queuedMessageId(
    folder: Awaited<ReturnType<IEmailStorage['getFolderByPath']>>,
    uid: number,
    space: UidSpace,
    emailIdsByUid: Record<string, string> | undefined,
  ): Promise<string | null> {
    return space.messageIdByUid?.[uid] ?? (await this.queuedRow(folder, uid, space, emailIdsByUid))?.messageId ?? null;
  }

  /**
   * The local row a queued UID was read from, or null when that can no longer
   * be known:
   *  - an explicit row id the operation carries (moves) names it wherever it lives;
   *  - otherwise the folder's row at that UID, but only while the folder's stored
   *    UIDVALIDITY is still the one recorded — a re-key since then deleted the
   *    rows of that space and the same number now belongs to a re-synced one;
   *  - for an operation with no recorded space, only while the folder has taken
   *    no new UID space since the operation was queued (`rekeyedAt`) — after
   *    one, the number belongs to a re-synced row, or to a kept row the re-sync
   *    re-keyed, whatever that row's age.
   */
  private async queuedRow(
    folder: { id: string; uidValidity: number | null; rekeyedAt?: number | null } | null,
    uid: number,
    space: UidSpace,
    emailIdsByUid: Record<string, string> | undefined,
  ): Promise<{ id: string; messageId: string } | null> {
    const explicit = emailIdsByUid?.[uid];
    if (explicit) return this.storage!.getEmail(explicit);
    if (!folder || !(uid > 0)) return null;
    if (space.uidValidity === null) {
      const queuedAt = space.queuedAtByUid?.[uid];
      if (queuedAt === undefined || rekeyedSince(folder, queuedAt)) return null;
      return this.storage!.getEmailByFolderAndUid(folder.id, uid);
    }
    if (folder.uidValidity !== space.uidValidity) return null;
    return this.storage!.getEmailByFolderAndUid(folder.id, uid);
  }

  /** MOVE after the UID-space check, then write the destination UIDs back. */
  private async moveVerified(
    type: OperationType,
    folderPath: string,
    uids: number[],
    space: UidSpace,
    destPath: string,
    emailIdsByUid: Record<string, string> | undefined,
  ): Promise<void> {
    const client = this.client!;
    let uidMap: Map<number, number> | null = null;
    const made = await this.copiesMadeBefore(client, uids, space, destPath);
    const { target, missing } = await this.onVerifiedUids(client, type, folderPath, uids, space, emailIdsByUid, async (_uids, verified) => {
      uidMap = await this.moveOrFinish(client, folderPath, verified, made, space, destPath);
    });
    if (target.uids.length > 0) missing.push(...await this.settleMove(folderPath, destPath, target, uidMap, space));
    await this.followMissing(client, type, folderPath, destPath, missing, async (path, found) => {
      const notMoved = await this.settleMove(path, destPath, found, await this.moveOrFinish(client, path, found, new Map(), space, destPath), undefined);
      // A re-sync may have put the folder it was in before back on its row, too.
      await this.dropSourceMembership(folderPath, destPath, Object.values(await this.rowIdsByUid(found.messageIdByUid) ?? {}));
      return notMoved;
    });
  }

  /**
   * After a MOVE: the new UIDs onto the rows, and the rows out of the folder the
   * messages came from. Answers the messages that were not there to move.
   */
  private async settleMove(
    folderPath: string,
    destPath: string,
    target: VerifiedUids,
    uidMap: Map<number, number> | null,
    space: UidSpace | undefined,
  ): Promise<MissingMessage[]> {
    // The rows to write the new UIDs onto: the ids the operation carried, else
    // the rows holding the recorded Message-IDs (exact — never the legacy
    // lookup of the source UID in the destination, where it names another row).
    // An operation queued by a build that recorded nothing (1.5.2) names no row
    // either, and its rows were re-filed with their UID cleared before it was
    // queued: a destination row holding the SOURCE number can only be another
    // message. Those rows get no writeback at all (an empty map); the
    // destination's sync links each one by its Message-ID.
    const rowIds = target.emailIdsByUid
      ?? await this.rowIdsByUid(target.messageIdByUid)
      ?? (space?.uidValidity === null ? {} : undefined);
    const notMoved = await this.remapMovedUids(destPath, target.uids, uidMap, rowIds, target.messageIdByUid);
    await this.fileWhatWasNot(folderPath, destPath, target.uids.filter((uid) => !notMoved.includes(uid)), target, uidMap, rowIds);
    await this.dropSourceMembership(folderPath, destPath, Object.values(rowIds ?? {}));
    return this.missingOf(target, notMoved);
  }

  /**
   * The app was closed after a move was stored and before all of its rows were
   * filed: the server has moved those messages now, so their rows follow. One
   * still to be filed is the one that has its old number yet; a row that was
   * filed, or that the user has moved again since, has none or another.
   */
  private async fileWhatWasNot(
    folderPath: string, destPath: string, uids: number[], target: VerifiedUids, uidMap: Map<number, number> | null, rowIds: Record<string, string> | undefined,
  ): Promise<void> {
    const storage = this.storage!;
    const uidOf = new Map(uids.flatMap((uid) => (rowIds?.[uid] ? [[rowIds[uid], uid] as [string, number]] : [])));
    if (uidOf.size === 0 || folderPath === destPath || typeof storage.getRowIdentities !== 'function') return;
    try {
      const [source, dest] = await Promise.all([storage.getFolderByPath(folderPath), storage.getFolderByPath(destPath)]);
      if (!source || !dest) return;
      const left = (await storage.getRowIdentities({ ids: [...uidOf.keys()] }))
        .filter((row) => row.folderId === source.id && row.uid === queuedUid(target, uidOf.get(row.id)!));
      for (const { id } of left) {
        const email = await storage.getEmail(id);
        if (!email) continue;
        await storage.updateEmail(id, {
          folderId: dest.id, uid: (uidMap?.get(uidOf.get(id)!) ?? null) as number, tags: addTag(removeTag(email.tags || '||', folderPath), destPath),
        });
      }
      if (left.length === 0) return;
      logger.info(`[OperationQueue] ${left.length} row(s) of an interrupted move filed in ${folderLogLabel(destPath)}`);
      await this.announce(new Set([folderPath, destPath]), 'finishing an interrupted move');
    } catch (error) {
      logger.warn(`[OperationQueue] could not file moved mail in ${folderLogLabel(destPath)}: ${failureCause(error)}`);
    }
  }

  /**
   * After a move the message is out of its old folder. The caller took that
   * folder's tag off its row when it queued the move, but a re-sync of the folder
   * that ran in between (the server had just numbered it anew, say) still saw the
   * message there and put the tag back. Nothing removes it later: the row is filed
   * elsewhere, so the folder's own reconcile does not look at it.
   */
  private async dropSourceMembership(sourcePath: string, destPath: string, rowIds: string[]): Promise<void> {
    const storage = this.storage;
    if (rowIds.length === 0 || sourcePath === destPath || !storage?.getFolderMembersOutsideUidSpace) return;
    try {
      const [source, dest] = await Promise.all([storage.getFolderByPath(sourcePath), storage.getFolderByPath(destPath)]);
      if (!source || !dest) return;
      const moved = new Set(rowIds);
      const stale = (await storage.getFolderMembersOutsideUidSpace(source.id, sourcePath))
        .filter((row) => row.folderId === dest.id && moved.has(row.id));
      if (stale.length === 0) return;
      for (const row of stale) await storage.unlinkEmailFromFolder?.(row.id, source.id);
      await this.announce(new Set([sourcePath]), `move out of ${folderLogLabel(sourcePath)}`);
    } catch (error) {
      // The move itself went through; the folder's next sweep looks again.
      logger.warn(`[OperationQueue] could not take ${rowIds.length} moved message(s) out of ${folderLogLabel(sourcePath)}: ${failureCause(error)}`);
    }
  }

  /** uid → local row id for recorded Message-IDs; undefined when none are known. */
  private async rowIdsByUid(messageIdByUid: Record<number, string> | undefined): Promise<Record<string, string> | undefined> {
    const entries = Object.entries(messageIdByUid ?? {});
    if (entries.length === 0) return undefined;
    try {
      const rows = typeof this.storage!.getRowIdentities === 'function'
        ? await this.storage!.getRowIdentities({ messageIds: entries.map(([, mid]) => mid) })
        : await this.storage!.getEmailsByMessageIds(entries.map(([, mid]) => mid));
      const idByMessageId = new Map(rows.map((r) => [r.messageId, r.id]));
      return Object.fromEntries(entries.flatMap(([uid, mid]) => (idByMessageId.has(mid) ? [[uid, idByMessageId.get(mid)!]] : [])));
    } catch (error) {
      logger.warn(`[OperationQueue] could not read the moved rows for the UID writeback: ${failureCause(error)}`);
      return {};
    }
  }

  /**
   * The UID space of an operation queued now: the folder's stored UIDVALIDITY
   * (the space its local UIDs are numbered in), or 0 when it has none, and the
   * Message-ID of each message — from the row a caller names (one it has
   * already re-filed), else from the folder's row at that UID. An unreadable
   * store does not refuse the user's action and does not pass for "nothing to
   * check" either: it records null, so the UIDs are re-resolved by Message-ID
   * before any command uses them. `uids` are vouched as queued now, which is
   * what that re-resolution checks a local row against.
   */
  private async spaceForNewOperation(folderPath: string, uids: number[], targets?: OperationTarget[]): Promise<UidSpace> {
    const queuedAt = Math.floor(Date.now() / 1000);
    let space: UidSpace;
    let folderId: string | null = null;
    try {
      const folder = await this.storage!.getFolderByPath(folderPath);
      folderId = folder?.id ?? null;
      space = { uidValidity: usableUidValidity(folder?.uidValidity) ?? 0 };
    } catch (error) {
      logger.warn(`[OperationQueue] could not read the UID space of ${folderLogLabel(folderPath)}; the action will be matched by Message-ID: ${failureCause(error)}`);
      space = { uidValidity: null, queuedAtByUid: Object.fromEntries(uids.map((uid) => [uid, queuedAt])) };
    }
    const messageIdByUid = await this.messageIdsFor(folderId, space.uidValidity !== null, uids, targets);
    return Object.keys(messageIdByUid).length > 0 ? { ...space, messageIdByUid } : space;
  }

  /**
   * The Message-ID of each message an action is queued for. Best effort: a
   * failed read records none (the action then cannot be placed after a reset,
   * and is dropped rather than guessed). The folder's row at a UID is read
   * only when the folder's space was read too: that is the space the caller's
   * UIDs come from.
   */
  private async messageIdsFor(
    folderId: string | null,
    folderRead: boolean,
    uids: number[],
    targets: OperationTarget[] | undefined,
  ): Promise<Record<number, string>> {
    const byUid: Record<number, string> = {};
    const named = new Map<number, string>(); // uid → row id
    uids.forEach((uid, i) => {
      const target = targets?.[i];
      if (target?.messageId) byUid[uid] = target.messageId;
      else if (target?.emailId) named.set(uid, target.emailId);
    });
    if (typeof this.storage!.getRowIdentities !== 'function') return byUid;
    try {
      if (named.size > 0) {
        const rows = await this.storage!.getRowIdentities({ ids: [...new Set(named.values())] });
        const messageIdOf = new Map(rows.map((r) => [r.id, r.messageId]));
        for (const [uid, id] of named) if (messageIdOf.get(id)) byUid[uid] = messageIdOf.get(id)!;
      }
      // A caller that named a row has said which message it means: never
      // second-guess it with whatever row now holds the number.
      const rest = uids.filter((uid) => !(uid in byUid) && !named.has(uid) && uid > 0);
      if (rest.length > 0 && folderId && folderRead) {
        const rows = await this.storage!.getRowIdentities({ folderId, uids: rest });
        for (const r of rows) if (r.uid !== null && r.messageId && !(r.uid in byUid)) byUid[r.uid] = r.messageId;
      }
    } catch (error) {
      logger.warn(`[OperationQueue] could not record which message an action is for: ${failureCause(error)}`);
    }
    return byUid;
  }

  private async storedUidValidity(folderPath: string): Promise<number | null> {
    const folder = await this.storage!.getFolderByPath(folderPath);
    return usableUidValidity(folder?.uidValidity);
  }

  /** The UID space of a batch (grouped by it): its recorded UIDVALIDITY, the
   *  Message-IDs recorded with its ops, and when to vouch a local row for an
   *  op that has no space. */
  private spaceOf(ops: QueuedOperation[]): UidSpace {
    const uidValidity = ops[0]?.uidValidity ?? null;
    const messageIdByUid: Record<number, string> = {};
    for (const op of ops) if (op.messageId) messageIdByUid[op.uid] = op.messageId;
    const space: UidSpace = {
      uidValidity, operationIdByUid: Object.fromEntries(ops.map((op) => [op.uid, op.id])),
      ...(Object.keys(messageIdByUid).length > 0 ? { messageIdByUid } : {}),
    };
    if (uidValidity !== null) return space;
    const queuedAtByUid: Record<number, number> = {};
    for (const op of ops) if (typeof op.createdAt === 'number') queuedAtByUid[op.uid] = op.createdAt;
    return { ...space, queuedAtByUid };
  }

  /**
   * Compare-and-set claim before a command is sent: the ids still pending,
   * now marked executing. A storage without the atomic claim gets the plain
   * status writes this queue used before (every id treated as claimed).
   */
  private async claimForExecution(ids: number[]): Promise<Set<number>> {
    if (typeof this.storage!.claimPendingOperations === 'function') {
      return new Set(await this.storage!.claimPendingOperations(ids));
    }
    for (const id of ids) {
      try {
        await this.storage!.updatePendingOperationStatus(id, 'executing');
      } catch { /* may already be deleted */ }
    }
    return new Set(ids);
  }

  /**
   * After a MOVE the server said OK to: write the messages' new UIDs onto their
   * rows, which are in the destination already with a null or stale one, so that
   * reconciliation and flag operations use that folder's UID space. New callers
   * identify rows explicitly; legacy operations without ids retain the
   * source-UID lookup.
   *
   * Answers the source UIDs that were not moved, because the source no longer
   * held them: a server says OK to a MOVE of messages that are not there.
   *  - UIDPLUS servers (Gmail and most modern IMAPs) return `uidMap`
   *    (sourceUID -> destUID), and name one for every message they moved.
   *  - Without it the destination is asked for each message (see
   *    {@link uidsAfterMove}); throws when it can only not be asked now. The
   *    action then waits: made again, it finds the mail where it belongs.
   *
   * The rows themselves are best-effort and idempotent: the move is made, and a
   * database that fails here must never undo or repeat it. An explicitly named
   * row outside the destination is skipped, and a matching UID is a no-op.
   */
  private async remapMovedUids(
    destPath: string,
    sourceUids: number[],
    uidMap: Map<number, number> | null,
    emailIdsByUid?: Record<string, string>,
    messageIdByUid?: Record<number, string>,
  ): Promise<number[]> {
    if (uidMap && uidMap.size > 0) {
      await this.withMovedRows(destPath, async (destFolderId) => {
        for (const [srcUid, destUid] of uidMap) await this.persistDestUid(destFolderId, srcUid, destUid, emailIdsByUid);
      });
      return sourceUids.filter((uid) => !uidMap.has(uid));
    }

    const moved = sourceUids.map((uid) => ({ uid, rowId: '', messageId: messageIdByUid?.[uid] ?? null }));
    await this.withMovedRows(destPath, async (destFolderId) => {
      for (const message of moved) {
        const row = await this.getMovedEmail(destFolderId, message.uid, emailIdsByUid);
        message.rowId = row?.id ?? '';
        message.messageId ??= row?.messageId ?? null;
      }
    });
    // Mail that came without a Message-ID cannot be asked for: the server's OK has to do.
    const named = moved.filter((message): message is typeof message & { messageId: string } => originalMessageId(message.messageId) !== null);
    const uidsOf = named.length > 0 ? await this.uidsAfterMove(destPath, named) : null;
    if (!uidsOf) return [];
    const taken = [...uidsOf.values()].flat();
    await this.withMovedRows(destPath, async (destFolderId) => {
      for (const { rowId, messageId } of named) {
        const [destUid, ...others] = uidsOf.get(messageIdKey(messageId)) ?? [];
        // It is there under one of several, or two of them can be the one that is
        // there, and nothing says which: the next sync finds out.
        if (!rowId || destUid === undefined || others.length > 0 || taken.indexOf(destUid) !== taken.lastIndexOf(destUid)) continue;
        // The question may have waited on the network; the user may have moved this
        // row again meanwhile. Its new folder must not receive this folder's UID.
        const row = await this.storage!.getEmail(rowId);
        if (row?.folderId === destFolderId && row.uid !== destUid) await this.storage!.updateEmail(rowId, { uid: destUid });
      }
    });
    return named.filter((message) => !uidsOf.has(messageIdKey(message.messageId))).map((message) => message.uid);
  }

  /** Work on the rows of moved mail in its new folder. A failure is logged and no more: the next full sync gives them their UIDs. */
  private async withMovedRows(destPath: string, work: (destFolderId: string) => Promise<void>): Promise<void> {
    try {
      const destFolder = await this.storage!.getFolderByPath(destPath);
      if (destFolder) await work(destFolder.id);
      else logger.warn(`remapMovedUids: destination folder not found for "${folderLogLabel(destPath)}"; skipping uid writeback`);
    } catch (error) {
      logger.warn(`remapMovedUids: failed to persist destination uids for "${folderLogLabel(destPath)}"`, errorDiagnostic(error));
    }
  }

  /**
   * The UIDs each mail just moved to `destPath` can have there, by the key of the
   * id it is stored under: none when it is there and its number is not known;
   * what is not in the answer is not there. Null when the server refuses to say,
   * which is no reason to doubt its OK to the move. Throws when it cannot say now
   * (the line dropped, it asked for a pause): that is no answer, and the move may
   * have moved nothing.
   */
  private async uidsAfterMove(destPath: string, moved: Array<{ rowId: string; messageId: string }>): Promise<Map<string, number[]> | null> {
    const client = this.client!;
    if (!this.isConnected()) throw new IMAPError('Connection not available: a move could not be checked', 'NOT_CONNECTED');
    let uidsOf = new Map<string, number[]>();
    let isAnswered = false;
    const ask = async (question: () => Promise<void>) => {
      try {
        await question();
        isAnswered = true;
      } catch (error) {
        if (isTransientFailure(error)) throw error;
        logger.warn(`[OperationQueue] ${folderLogLabel(destPath)} could not be asked for moved mail: ${failureCause(error)}`);
      }
    };
    try {
      await withFolderSelected(client, destPath, async () => {
        // What has just been moved is among the newest messages there. One short
        // list answers for all of them, where a search of a large folder may take
        // longer than the connection is given, and some servers' finds nothing.
        const { fetchMessageIdToUidsMap } = client;
        if (fetchMessageIdToUidsMap) await ask(async () => {
          const newest = await fetchMessageIdToUidsMap.call(client, destPath, { recent: moved.length + 50 });
          for (const { messageId } of moved) {
            const uids = newest.get(messageIdKey(originalMessageId(messageId)));
            if (uids) uidsOf.set(messageIdKey(messageId), uids);
          }
        });
        const others = moved.filter(({ messageId }) => !uidsOf.has(messageIdKey(messageId)));
        await ask(async () => {
          for (const { messageId } of others) {
            const hits = await client.search({ header: [{ name: 'Message-ID', value: messageIdSearchValue(originalMessageId(messageId)) }] });
            if (hits.length > 0) uidsOf.set(messageIdKey(messageId), hits);
          }
        });
        uidsOf = await this.withoutOtherMail(client, destPath, moved, uidsOf);
      });
    } catch (error) {
      if (isTransientFailure(error)) throw error;
      logger.warn(`[OperationQueue] ${folderLogLabel(destPath)} could not be looked through for moved mail: ${failureCause(error)}`);
      return null;
    }
    return isAnswered ? uidsOf : null;
  }

  /** `uidsOf` ({@link uidsAfterMove}) without the messages there that are another mail with the same Message-ID. */
  private async withoutOtherMail(
    client: IIMAPClient, destPath: string, moved: Array<{ rowId: string; messageId: string }>, uidsOf: Map<string, number[]>,
  ): Promise<Map<string, number[]>> {
    const own = await leaveOutOtherMail(client, this.storage!, destPath, uidsOf);
    // The Message-IDs that a second one of the moved mails came with.
    const isShared = new Set(moved.filter(({ messageId }) => !isServerMessageId(messageId)).map(({ messageId }) => messageIdKey(originalMessageId(messageId))));
    for (const { rowId, messageId } of moved) {
      const key = messageIdKey(messageId);
      const uids = own.get(key);
      // One message, and one mail it can be: nothing to ask the server for.
      if (!uids || (uids.length === 1 && isServerMessageId(messageId) && !isShared.has(key))) continue;
      const row = rowId ? await this.storage!.getEmail(rowId) : null;
      const left = row ? await uidsOfStoredMail(client, this.storage!, destPath, row, uids) : { uids, unread: 0 };
      // One that the server names and does not show is there, without a number: "not moved" is said on proof.
      if (left.uids.length > 0 || left.unread > 0) own.set(key, left.uids);
      else own.delete(key);
    }
    return own;
  }

  /**
   * Persist a single moved message's destination UID onto its local row.
   * No-op for a row outside the destination or one already carrying destUid.
   * Legacy operations also skip equal source/destination UIDs.
   */
  private async persistDestUid(
    destFolderId: string,
    srcUid: number,
    destUid: number,
    emailIdsByUid?: Record<string, string>,
  ): Promise<void> {
    if (emailIdsByUid === undefined && srcUid === destUid) return;
    const row = await this.getMovedEmail(destFolderId, srcUid, emailIdsByUid);
    if (row && row.uid !== destUid) {
      await this.storage!.updateEmail(row.id, { uid: destUid });
    }
  }

  /** Explicit row ids must never fall back to a destination UID lookup. An
   * unrelated destination message may already have the source mailbox's UID,
   * or an earlier row in this batch may just have been assigned it. */
  private async getMovedEmail(
    destFolderId: string,
    srcUid: number,
    emailIdsByUid?: Record<string, string>,
  ) {
    if (emailIdsByUid !== undefined) {
      const emailId = emailIdsByUid[srcUid];
      if (!emailId) return null;
      const row = await this.storage!.getEmail(emailId);
      return row?.folderId === destFolderId ? row : null;
    }
    return this.storage!.getEmailByFolderAndUid(destFolderId, srcUid);
  }

  // ========== Persistence ==========

  /**
   * Persist a single operation to SQLite (INSERT OR REPLACE)
   */
  private async persistOperation(
    type: OperationType,
    folderPath: string,
    uid: number,
    data: any,
    uidValidity: number | null,
    messageId: string | null,
  ): Promise<number> {
    if (!this.storage) {
      throw new Error('Storage not available');
    }

    return this.storage.savePendingOperation({
      type,
      folderPath,
      uid,
      data,
      retryCount: 0,
      uidValidity,
      messageId,
    });
  }

  /**
   * Load operations from storage on startup
   * Resets any status='executing' back to 'pending' (crashed mid-flight)
   */
  async loadFromStorage(): Promise<boolean> {
    // One at a time: two reads of the same rows would queue them twice.
    this.loading ??= this.readSavedOperations().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async readSavedOperations(): Promise<boolean> {
    if (!this.storage) return false;

    try {
      const stored = await this.storage.getPendingOperations();
      // An action taken before this connect is already waiting in memory, or on
      // its way to the server; its row must not be queued a second time.
      const inHand = new Set([...this.queue, ...this.draining].map((op) => op.id).concat([...this.running]));
      const ops = stored.filter((op) => !inHand.has(op.id));
      const loaded: QueuedOperation[] = [];

      for (const op of ops) {
        // Reset crashed operations
        if (op.status === 'executing') {
          await this.storage.updatePendingOperationStatus(op.id, 'pending');
        }

        loaded.push({
          id: op.id,
          type: op.type as OperationType,
          folderPath: op.folderPath,
          uid: op.uid,
          data: this.withoutMark(op),
          retryCount: op.retryCount,
          queuedAt: Date.now(),
          // Not recorded (a pre-v107 row): re-resolved by Message-ID on replay.
          uidValidity: op.uidValidity ?? null,
          messageId: op.messageId ?? null,
          ...(typeof op.createdAt === 'number' ? { createdAt: op.createdAt } : {}),
          ...(typeof op.notBefore === 'number' ? { notBefore: op.notBefore } : {}),
        });
      }
      this.putInOrder(loaded.sort((a, b) => a.id - b.id));
      // One held when the app was closed: due by now, or in a moment.
      this.armHeldTimer();

      if (ops.length > 0) {
        logger.info(`Loaded ${ops.length} pending operations from storage (including crashed ops reset to pending)`);
      }
      return true;
    } catch (error) {
      logger.error('Failed to load operations from storage:', errorDiagnostic(error));
      return false;
    }
  }

  /** A stored action's data, with the mark it carried (see {@link markDestination}) put where the queue looks for it. */
  private withoutMark(op: { id: number; data?: any }): any {
    const mark = op.data?.[DESTINATION_MARK_KEY] as DestinationMark | undefined;
    if (!mark) return op.data;
    this.marks.set(op.id, mark);
    const { [DESTINATION_MARK_KEY]: _mark, ...data } = op.data;
    return Object.keys(data).length > 0 ? data : null;
  }

  /**
   * Re-arm all dead-lettered ('failed') operations: reset them to 'pending' and
   * add them back to the in-memory queue. The caller should then processQueue().
   * Returns the number of operations re-armed.
   */
  async retryFailed(): Promise<number> {
    if (!this.storage) return 0;
    const failed = await this.storage.getFailedOperations();
    return this.rearmFailed(failed);
  }

  /**
   * Re-arm a single dead-lettered operation by id. Returns false if the id is
   * not among the currently-failed operations (already retried/discarded).
   */
  async retryFailedOne(id: number): Promise<boolean> {
    if (!this.storage) return false;
    const failed = await this.storage.getFailedOperations();
    const op = failed.find((o) => o.id === id);
    if (!op) return false;
    await this.rearmFailed([op]);
    return true;
  }

  /**
   * Reset the given dead-lettered ops back to 'pending' and re-add them to the
   * in-memory queue so the next drain picks them up. Shared by retryFailed()
   * (all) and retryFailedOne() (single).
   */
  private async rearmFailed(
    failed: Array<{ id: number; type: string; folderPath: string; uid: number; data: any; uidValidity?: number | null; messageId?: string | null; createdAt?: number }>,
  ): Promise<number> {
    if (!this.storage) return 0;
    for (const op of failed) {
      await this.storage.resetFailedOperation(op.id);
      this.addToMemoryQueue(op.id, op.type as OperationType, op.folderPath, op.uid, this.withoutMark(op), {
        uidValidity: op.uidValidity ?? null,
        messageId: op.messageId ?? null,
        ...(typeof op.createdAt === 'number' ? { createdAt: op.createdAt } : {}),
      });
    }
    if (failed.length > 0) {
      logger.info(`Re-armed ${failed.length} dead-lettered operation(s) for retry`);
    }
    return failed.length;
  }

  // ========== Helper Methods ==========

  /**
   * Find special folder by type
   */
  private async findSpecialFolder(type: SpecialFolderType): Promise<IMAPFolder> {
    const cached = this.folderCache.get(type);
    if (cached) {
      return cached;
    }

    const folders = await this.client!.listFolders();
    const flatFolders = flattenFolders(folders);

    const mapping = FOLDER_MAPPINGS[type];
    const folder = flatFolders.find(f =>
      mapping.names.some(name => f.path.toLowerCase() === name.toLowerCase()) ||
      mapping.specialUse.some(use => f.specialUse === use)
    );

    if (!folder) {
      throw new Error(`${type} folder not found`);
    }

    this.folderCache.set(type, folder);
    return folder;
  }

  /**
   * A folder has another name on the server: what waits here follows it, and what
   * the queue is at work on, which reads its folder when its turn comes (or is
   * put back to wait). The stored actions did with the folder.
   */
  followFolderRename(from: string, to: string): void {
    this.folderCache.clear();
    for (const op of [...this.queue, ...this.draining]) {
      if (op.folderPath === from) op.folderPath = to;
      for (const field of ['destPath', 'label']) if (op.data?.[field] === from) op.data = { ...op.data, [field]: to };
    }
    // Copies that were made there before are still found (see markDestination).
    for (const [id, mark] of this.marks) if (mark.path === from) this.marks.set(id, { ...mark, path: to });
  }

  /**
   * Clear the queue
   */
  clear(): void {
    this.queue = [];
    this.armHeldTimer();
    this.folderCache.clear();
  }
}
