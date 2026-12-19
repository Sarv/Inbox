// Operation Queue - Crash-safe persist-first batched pipeline for all IMAP operations

import { createHash } from 'node:crypto';

import { IMAPError, type IIMAPClient, type IMAPFolder } from '../types/imap';
import type { IEmailStorage } from '../types/storage';
import { existingCategoryClassification } from '../utils/category-authority';
import { errorDiagnostic, failureCause } from '../utils/error-diagnostic';
import { categorySlugFromLabel, GMAIL_CLASSIFICATION_CATEGORY_SLUGS, type KnownCategory } from '../utils/gmail-labels';
import { categoryLogLabel, folderLogLabel, labelLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdKey, messageIdSearchValue } from '../utils/message-id';
import { isSpamProtectedEmail } from '../utils/spam-protection';
import { usableUidValidity } from '../utils/uid-validity';

import { expungeExactly } from './expunge-exactly';
import { isConnectionError, isRateLimited, isQuotaError, extractOpFailureDetail } from './imap-errors';
import { isSarvLabelPath, resolveLabelStrategy, SARV_LABEL_PARENT, type FolderLabelMode } from './label-strategy';
import { withFolderSelected } from './with-folder';

/**
 * Operation types
 */
export type OperationType =
  | 'markRead'
  | 'markUnread'
  | 'markStarred'
  | 'markUnstarred'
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
  | 'removeGmailLabels';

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
}

/** UIDs an operation may act on after the UID-space check, and the Message-ID
 *  of each one when it is known (or the row ids the operation carried). */
interface VerifiedUids {
  uids: number[];
  emailIdsByUid?: Record<string, string>;
  messageIdByUid?: Record<number, string>;
}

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
 * A batch of operations grouped by (type, folderPath, destPath)
 */
interface OperationBatch {
  type: OperationType;
  folderPath: string;
  destPath?: string;  // for move/setLabel operations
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

  // Folder cache
  private folderCache: Map<SpecialFolderType, IMAPFolder> = new Map();

  constructor(config: Partial<QueueConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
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
  }): void {
    this.client = deps.client;
    this.storage = deps.storage;
    this.isConnected = deps.isConnected;
    this.isSyncing = deps.isSyncing;
    this.acquireConnection = deps.acquireConnection ?? null;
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
        logger.warn(`getPendingUids: durable backstop query failed for ${folderLogLabel(folderPath)}`, error);
      }
    }
    return uids;
  }

  // ========== Single Operations (persist-first) ==========

  async markAsRead(folderPath: string, uid: number): Promise<OperationResult> {
    return this.persistAndExecute('markRead', folderPath, uid, null);
  }

  async markAsUnread(folderPath: string, uid: number): Promise<OperationResult> {
    return this.persistAndExecute('markUnread', folderPath, uid, null);
  }

  async star(folderPath: string, uid: number): Promise<OperationResult> {
    return this.persistAndExecute('markStarred', folderPath, uid, null);
  }

  async unstar(folderPath: string, uid: number): Promise<OperationResult> {
    return this.persistAndExecute('markUnstarred', folderPath, uid, null);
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
  async move(sourcePath: string, uid: number, destPath: string, emailId?: string): Promise<OperationResult> {
    const data = emailId === undefined ? { destPath } : { destPath, emailIdsByUid: { [uid]: emailId } };
    return this.persistAndExecute('move', sourcePath, uid, data, { emailId });
  }

  // COPY, not move: the message stays in sourcePath AND appears in destPath. On a
  // folder server this is IMAP COPY; on Gmail, copying into a label mailbox adds
  // that label (the message lives in both). Source UID is unchanged, so — unlike
  // move — there is no UID remap.
  async copy(sourcePath: string, uid: number, destPath: string, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('copy', sourcePath, uid, { destPath }, { emailId });
  }

  async moveToTrash(folderPath: string, uid: number, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('moveToTrash', folderPath, uid, null, { emailId });
  }

  async moveToSpam(folderPath: string, uid: number, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('moveToSpam', folderPath, uid, null, { emailId });
  }

  async archive(folderPath: string, uid: number, emailId?: string): Promise<OperationResult> {
    return this.persistAndExecute('archive', folderPath, uid, null, { emailId });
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
    return this.persistAndExecute('applyCategoryLabel', folderPath, uid, await this.categoryIdentity(folderPath, data));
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
    data: { apply: Array<{ slug: string; name: string }>; remove: Array<{ slug: string; name: string }>; host: string; mode: FolderLabelMode },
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

  /**
   * Pre-create the (empty) category labels/folders on providers that support
   * blank labels (Gmail, folder-based) — i.e. every host but our own. No-op on
   * the KEYWORD strategy (sarv.com only) — a keyword can't exist before it's on
   * a message. Direct (not persist-first):
   * a failure just defers to lazy creation on first tag. Returns how many were
   * ensured (0 on keyword providers).
   */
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

  /** Delete the entire `Sarv Inbox` label/folder subtree (the cleanup action).
   *  No-op on keyword providers (keywords aren't bulk-removable here). Returns
   *  the count of mailboxes deleted. */
  async removeSarvInboxLabels(mode: FolderLabelMode): Promise<number> {
    if (!this.client?.listMailboxPaths || !this.client?.deleteMailbox) return 0;
    const strategy = await resolveLabelStrategy(this.client, this.client.host ?? '', mode);
    if (strategy.kind === 'keyword') return 0;
    const paths = await this.client.listMailboxPaths();
    // Match the parent and anything nested under it (any delimiter follows the name).
    const targets = paths.filter(isSarvLabelPath);
    // Deepest first so children are removed before their parent.
    targets.sort((a, b) => b.length - a.length);
    let n = 0;
    for (const p of targets) {
      try { await this.client.deleteMailbox(p); n++; } catch (e) { logger.debug(`delete ${folderLogLabel(p)} failed: ${failureCause(e)}`); }
    }
    return n;
  }

  async ensureCategoryLabelsExist(
    categories: Array<{ slug: string; name: string }>,
    mode: FolderLabelMode,
  ): Promise<number> {
    if (!this.client) return 0;
    const strategy = await resolveLabelStrategy(this.client, this.client.host ?? '', mode);
    // Provision (register) each label up front. For folder/Gmail this CREATEs the
    // `Sarv Inbox/<Category>` mailbox — which is EVERY host but our own. For the
    // keyword strategy (sarv.com only) `ensure()` is a no-op: the keyword IS the
    // label, so there is nothing to create — we flag the mail and the sarv
    // webmail renders it. The loop still runs so every strategy answers for
    // itself.
    //
    // `migrate()` runs HERE and not on the apply path: it is the one-time
    // cleanup of an older scheme (the "Sarv Inbox/<Category>" folders we used to
    // create on our own host), so it may cost round-trips that tagging a message
    // must not. A failure to clean up is never a failure to provision.
    logger.info(`[LabelStrategy] label mechanism = "${strategy.kind}" (${categories.length} categories)`);
    let n = 0;
    for (const c of categories) {
      try {
        await strategy.ensure({ slug: c.slug, name: c.name });
        n++;
      } catch (e) {
        logger.warn(`ensure label failed for ${categoryLogLabel(c.slug, false)}: ${failureCause(e)}`);
      }
      try {
        await strategy.migrate?.({ slug: c.slug, name: c.name });
      } catch (e) {
        logger.debug(`migrate label failed for ${categoryLogLabel(c.slug, false)}: ${failureCause(e)}`);
      }
    }
    return n;
  }

  /**
   * CREATE a plain top-level folder for a USER label (the opt-in "sync to
   * server" from the label dialog) so it shows in the provider's webmail. Unlike
   * category labels this uses no strategy and no nesting — just the label name
   * as a mailbox, which every provider renders (Sarv folder, Gmail label, …).
   * Returns true if the folder now exists (created or already present), false if
   * there's no live connection or the server rejected it.
   */
  async createServerLabel(name: string): Promise<boolean> {
    if (!this.client) return false;
    const path = (name || '').trim();
    if (!path) return false;
    try {
      await this.client.createMailbox(path);
      logger.info(`[labels] user label synced to server — CREATE "${labelLogLabel(path)}"`);
      return true;
    } catch (e) {
      const msg = ((e as Error).message || '').toLowerCase();
      if (msg.includes('exist')) {
        logger.info(`[labels] user label "${labelLogLabel(path)}" already exists on server`);
        return true; // already there is success
      }
      logger.warn(`[labels] createServerLabel "${labelLogLabel(path)}" failed: ${failureCause(e)}`);
      return false;
    }
  }

  // ========== Bulk Operations (persist-first, batch execute) ==========

  async bulkMarkAsRead(folderPath: string, uids: number[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markRead', folderPath, uids, null);
  }

  async bulkMarkAsUnread(folderPath: string, uids: number[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markUnread', folderPath, uids, null);
  }

  async bulkStar(folderPath: string, uids: number[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markStarred', folderPath, uids, null);
  }

  async bulkUnstar(folderPath: string, uids: number[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('markUnstarred', folderPath, uids, null);
  }

  async bulkMoveToTrash(folderPath: string, uids: number[], emailIds?: string[]): Promise<OperationResult> {
    if (emailIds !== undefined && emailIds.length !== uids.length) {
      throw new Error('bulkMoveToTrash: each source UID requires its email id');
    }
    // Persist the same complete mapping on each row so a queued batch stays
    // batched, including after an app restart. Destination UIDs cannot safely
    // identify the moved local rows: each mailbox has its own UID namespace.
    const data = emailIds === undefined ? null : {
      emailIdsByUid: Object.fromEntries(uids.map((uid, index) => [uid, emailIds[index]])),
    };
    return this.persistAndExecuteBulk('moveToTrash', folderPath, uids, data, emailIds);
  }

  async bulkMoveToSpam(folderPath: string, uids: number[], emailIds?: string[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('moveToSpam', folderPath, uids, null, emailIds);
  }

  async bulkArchive(folderPath: string, uids: number[], emailIds?: string[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('archive', folderPath, uids, null, emailIds);
  }

  // Move MANY messages to an arbitrary destination in ONE IMAP command (e.g.
  // whole-thread "not spam" → Inbox). The bulk executor's `move` case issues a
  // single moveMessages(uids, destPath); doing individual move() calls instead
  // drains them ~1/sec and lets a mid-move folder resync re-show the stragglers.
  async bulkMove(sourcePath: string, uids: number[], destPath: string, emailIds?: string[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('move', sourcePath, uids, { destPath }, emailIds);
  }

  // Bulk COPY — one IMAP COPY of many UIDs into destPath; source copies remain.
  async bulkCopy(sourcePath: string, uids: number[], destPath: string): Promise<OperationResult> {
    return this.persistAndExecuteBulk('copy', sourcePath, uids, { destPath });
  }

  async bulkDelete(folderPath: string, uids: number[]): Promise<OperationResult> {
    return this.persistAndExecuteBulk('delete', folderPath, uids, null);
  }

  // ========== Core Persist-First Pipeline ==========

  /**
   * Universal persist-first pipeline for single operations:
   * 1. Persist to SQLite → get numeric ID
   * 2. If connected & not syncing: mark executing → execute → delete on success
   * 3. If not connected: stays in SQLite + in-memory queue for later
   */
  private async persistAndExecute(
    type: OperationType,
    folderPath: string,
    uid: number,
    data: any,
    target: OperationTarget = {},
  ): Promise<OperationResult> {
    if (!this.client) {
      throw new Error('OperationQueue not initialized');
    }

    // 1. Always persist first, with the UID space this uid was read in and the
    // message it names.
    const space = await this.spaceForNewOperation(folderPath, [uid], [target]);
    const id = await this.persistOperation(type, folderPath, uid, data, space.uidValidity, space.messageIdByUid?.[uid] ?? null);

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
        } catch (error) {
          lease.poison(); // its command may still be in-flight — never reuse it
          if (this.isConnectionError(error)) {
            await this.storage!.updatePendingOperationStatus(id, 'pending');
            this.addToMemoryQueue(id, type, folderPath, uid, data, space);
            return 'queued';
          }
          const detail = extractOpFailureDetail(error);
          await this.storage!.markPendingOperationFailed(id, detail.message, detail);
          logger.error(`Operation ${type} on ${uidForLog(uid)}: failed (dead-lettered)`, errorDiagnostic(error));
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
        await this.executeSingleOperation(type, folderPath, uid, data, space);
      } catch (error) {
        if (this.isConnectionError(error)) {
          await this.storage!.updatePendingOperationStatus(id, 'pending');
          this.addToMemoryQueue(id, type, folderPath, uid, data, space);
          return 'queued';
        }
        // Non-connection error: dead-letter it (keep as status='failed' for
        // visibility + manual retry) instead of silently dropping. Capture the
        // command we sent + the server's reply so the Outbox can show both.
        const detail = extractOpFailureDetail(error);
        await this.storage!.markPendingOperationFailed(id, detail.message, detail);
        logger.error(`Operation ${type} on ${uidForLog(uid)}: failed (dead-lettered)`, errorDiagnostic(error));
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
  ): Promise<OperationResult> {
    if (!this.client) {
      throw new Error('OperationQueue not initialized');
    }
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
    const ids = await this.storage!.savePendingOperationsBatch(ops);

    // 2. Try to execute batch if connected
    if (this.isConnected() && !this.isSyncing()) {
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
        await this.executeBatchedOperation(type, folderPath, claimedUids, data, space);

      } catch (error) {
        if (this.isConnectionError(error)) {
          // Reset all to pending, add to memory queue
          for (let i = 0; i < claimedIds.length; i++) {
            await this.storage!.updatePendingOperationStatus(claimedIds[i], 'pending');
            this.addToMemoryQueue(claimedIds[i], type, folderPath, claimedUids[i], data, space);
          }
          return 'queued';
        }
        // Non-connection error: dead-letter all instead of dropping.
        const detail = extractOpFailureDetail(error);
        for (const failedId of claimedIds) {
          await this.storage!.markPendingOperationFailed(failedId, detail.message, detail);
        }
        logger.error(`Bulk ${type} failed (dead-lettered ${claimedIds.length})`, errorDiagnostic(error));
        throw error;
      }
      await this.cleanupAcceptedOperations(claimedIds, true);
      logger.info(`Bulk ${type} on ${claimedUids.length} UIDs in ${folderLogLabel(folderPath)}: success`);
      return 'success';
    }

    // 3. Not connected — queue all
    for (let i = 0; i < ids.length; i++) {
      this.addToMemoryQueue(ids[i], type, folderPath, uids[i], data, space);
    }
    logger.info(`Bulk ${type}: ${uids.length} ops queued (offline)`);
    return 'queued';
  }

  /** The server has accepted these operations. A local cleanup failure must
   * not tell the caller to roll back a completed MOVE, dead-letter it, or retry
   * it immediately. Retain the durable executing rows for startup recovery. */
  private async cleanupAcceptedOperations(ids: number[], bulk: boolean): Promise<void> {
    try {
      if (bulk) await this.storage!.deletePendingOperationsBatch(ids);
      else await this.storage!.deletePendingOperation(ids[0]);
    } catch (error) {
      logger.warn(`Accepted ${ids.length} operation(s), but pending-row cleanup failed; retained for startup recovery`, error);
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
    space: { uidValidity: number | null; createdAt?: number; messageId?: string | null; messageIdByUid?: Record<number, string> },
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

    this.queue.push({
      id, type, folderPath, uid, data, retryCount: 0, queuedAt: Date.now(),
      uidValidity: space.uidValidity,
      createdAt,
      messageId,
    });

    // Soft warning at 1000+
    if (this.queue.length === 1000) {
      logger.warn('Operation queue has 1000+ pending operations');
    }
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

    this.processing = true;
    const result = { success: 0, failed: 0 };

    logger.info(`Processing ${this.queue.length} queued operations`);

    try {
      // Take all queued ops
      const toProcess = [...this.queue];
      this.queue = [];

      // Group into batches by (type, folderPath, destPath)
      const batches = this.groupIntoBatches(toProcess);

      for (const batch of batches) {
        try {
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
          await this.executeBatchedOperation(batch.type, batch.folderPath, uids, batch.ops[0].data, this.spaceOf(batch.ops));

        } catch (error) {
          result.failed += batch.ops.length;
          const msg = (error as Error)?.message ?? String(error);
          // Transient failures (network down, throttle, quota) mean the change
          // is valid but the connection isn't — do NOT burn a retry or drop the
          // op, or a just-read email loses its \Seen and springs back to unread
          // when syncFlags reconciles. Re-queue for the next cycle instead.
          const transient = isConnectionError(error) || isRateLimited(error) || isQuotaError(error);
          logger.warn(`Batch op ${batch.type} (${batch.ops.length} uid(s)) failed${transient ? ' [transient — will retry]' : ''}: ${failureCause(error)}`);

          for (const op of batch.ops) {
            if (transient) {
              this.queue.push(op);
              try {
                await this.storage!.updatePendingOperationStatus(op.id, 'pending');
              } catch { /* ignore */ }
              continue;
            }
            op.retryCount++;
            if (op.retryCount < this.config.maxRetries) {
              this.queue.push(op);
              try {
                await this.storage!.updatePendingOperationStatus(op.id, 'pending');
                await this.storage!.updatePendingOperationRetry(op.id, op.retryCount);
              } catch { /* ignore */ }
            } else {
              logger.warn(`Dead-lettering operation ${op.type} for ${uidForLog(op.uid)} after ${this.config.maxRetries} retries: ${failureCause(error)}`);
              try {
                await this.storage!.markPendingOperationFailed(op.id, msg);
              } catch { /* ignore */ }
            }
          }
          continue;
        }
        await this.cleanupAcceptedOperations(batch.ops.map(op => op.id), true);
        result.success += batch.ops.length;
      }
    } finally {
      this.processing = false;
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
   */
  private groupIntoBatches(ops: QueuedOperation[]): OperationBatch[] {
    const map = new Map<string, OperationBatch>();

    for (const op of ops) {
      const destPath = op.data?.destPath || op.data?.label || '';
      // Stable serialisation of the payload (key order can vary between ops).
      const payload = op.data
        ? JSON.stringify(Object.entries(op.data as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
        : '';
      // Ops from different UID spaces never share a command: each batch is
      // checked against ONE recorded UIDVALIDITY.
      const key = `${op.type}|${op.folderPath}|${destPath}|${payload}|${op.uidValidity ?? 'unrecorded'}`;

      if (!map.has(key)) {
        map.set(key, {
          type: op.type,
          folderPath: op.folderPath,
          destPath: destPath || undefined,
          ops: [],
        });
      }
      map.get(key)!.ops.push(op);
    }

    return Array.from(map.values());
  }

  // ========== IMAP Execution ==========

  /** Flag ops are just a SELECT + STORE — cheap and safe to run on a transient
   *  pool connection, so a read/star reaches the server immediately even while a
   *  sync is mid-flight on the primary. Moves/deletes/labels stay on the primary
   *  (multi-step, uid-remap — not worth the extra plumbing). */
  private static readonly FLAG_OP_TYPES: ReadonlySet<OperationType> =
    new Set<OperationType>(['markRead', 'markUnread', 'markStarred', 'markUnstarred']);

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
    await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, async ({ uids: targets }) => {
      switch (type) {
        case 'markRead': await client.addFlags(targets, ['\\Seen']); break;
        case 'markUnread': await client.removeFlags(targets, ['\\Seen']); break;
        case 'markStarred': await client.addFlags(targets, ['\\Flagged']); break;
        default: await client.removeFlags(targets, ['\\Flagged']); break; // markUnstarred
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
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, async ({ uids: targets }) => {
          // Explicit IMAP-command log so the mail server / IMAP team can confirm we
          // ALWAYS issue a STORE for reads. Single read = INFO (visible by default);
          // bulk = DEBUG (a select-all mark-read would otherwise flood INFO).
          const seenDetail = `folder="${folderLogLabel(folderPath)}" ${targets.length === 1 ? `UID ${targets[0]}` : `${targets.length} UIDs [${targets.slice(0, 20).join(',')}${targets.length > 20 ? ',…' : ''}]`}`;
          if (targets.length > 1) logger.debug(`IMAP STORE +FLAGS (\\Seen) — bulk mark-read ${seenDetail}`);
          else logger.info(`IMAP STORE +FLAGS (\\Seen) — mark-read ${seenDetail}`);
          await client.addFlags(targets, ['\\Seen']);
        });
        break;
      }

      case 'markUnread':
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, ({ uids: targets }) => client.removeFlags(targets, ['\\Seen']));
        break;

      case 'markStarred':
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, ({ uids: targets }) => client.addFlags(targets, ['\\Flagged']));
        break;

      case 'markUnstarred':
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, ({ uids: targets }) => client.removeFlags(targets, ['\\Flagged']));
        break;

      case 'setImportance':
        await this.runFlagOp(client, type, folderPath, uids, data, space);
        break;

      case 'move':
        await this.moveVerified(type, folderPath, uids, space, data.destPath, data?.emailIdsByUid);
        break;

      case 'copy': {
        // COPY leaves the source copies in place, so — unlike move — there is no
        // UID remap for the source rows (their UIDs don't change). The dest copies
        // get their own new UIDs, picked up by the destination folder's next sync.
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, ({ uids: targets }) => client.copyMessages(targets, data.destPath));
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
        // gap — the worst outcome this whole lock exists to prevent.
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, ({ uids: targets }) =>
          expungeExactly(client, targets, folderPath));
        break;

      case 'setLabel':
        await this.onVerifiedUids(client, type, folderPath, uids, space, undefined, ({ uids: targets }) => client.copyMessages(targets, data.label));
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
        const strategy = await resolveLabelStrategy(this.client!, this.client!.host ?? data.host ?? '', (data.mode as FolderLabelMode) || 'copy');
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

      default:
        throw new Error(`Unknown operation type: ${type}`);
    }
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
   * survives the check.
   */
  private async onVerifiedUids(
    client: IIMAPClient,
    type: OperationType,
    folderPath: string,
    uids: number[],
    space: UidSpace | undefined,
    emailIdsByUid: Record<string, string> | undefined,
    command: (target: VerifiedUids) => Promise<unknown>,
  ): Promise<void> {
    await withFolderSelected(client, folderPath, async () => {
      const target = await this.verifyUidSpace(client, type, folderPath, uids, space ?? { uidValidity: null }, emailIdsByUid);
      if (target.uids.length > 0) await command(target);
    });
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
    const seen = new Set(numbered.uids);
    return {
      ...numbered,
      uids: [...numbered.uids, ...found.uids.filter((uid) => !seen.has(uid))],
      messageIdByUid: { ...numbered.messageIdByUid, ...found.messageIdByUid },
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
    if (recorded === 0 || (recorded !== null && (live === null || live === recorded))) return asQueued;
    if (recorded === null && live !== null && await this.legacySpaceIsCurrent(folderPath, uids, live, space)) return asQueued;
    const found = await this.resolveByMessageId(client, folderPath, uids, space, emailIdsByUid);
    const why = recorded === null ? 'queued before its UID space was recorded' : `mailbox UIDVALIDITY changed (${recorded} -> ${live ?? 'unknown'})`;
    logger.warn(
      `[OperationQueue] ${type} in ${folderLogLabel(folderPath)}: ${why}; `
      + `${found.uids.length} of ${uids.length} message(s) found again by Message-ID, ${uids.length - found.uids.length} dropped`,
    );
    return found;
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
    const candidates: Array<{ uid: number; messageId: string; key: string }> = [];
    for (const uid of new Set(uids)) {
      const messageId = space.messageIdByUid?.[uid] ?? (await this.queuedRow(folder, uid, space, emailIdsByUid))?.messageId;
      const value = messageIdSearchValue(messageId);
      if (!messageId || !value) continue;
      const hits = await client.search({ header: [{ name: 'Message-ID', value }] });
      if (hits.length === 1) candidates.push({ uid: hits[0], messageId, key: messageIdKey(value) });
    }
    if (candidates.length === 0) return { uids: [] };
    const fetched = await client.fetchMessagesByUID(candidates.map((c) => c.uid), { fetchBodyStructure: false, discoverCategories: false });
    const keyByUid = new Map(fetched.map((m) => [m.uid, messageIdKey(m.envelope?.messageId)]));
    const seen = new Set<number>();
    const confirmed = candidates.filter((c) => {
      if (seen.has(c.uid) || keyByUid.get(c.uid) !== c.key) return false;
      seen.add(c.uid);
      return true;
    });
    return {
      uids: confirmed.map((c) => c.uid),
      messageIdByUid: Object.fromEntries(confirmed.map((c) => [c.uid, c.messageId])),
    };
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
    let moved: { target: VerifiedUids; uidMap: Map<number, number> | null } | null = null;
    await this.onVerifiedUids(client, type, folderPath, uids, space, emailIdsByUid, async (target) => {
      moved = { target, uidMap: await client.moveMessages(target.uids, destPath) };
    });
    if (!moved) return;
    const { target, uidMap } = moved as { target: VerifiedUids; uidMap: Map<number, number> | null };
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
      ?? (space.uidValidity === null ? {} : undefined);
    await this.remapMovedUids(destPath, target.uids, uidMap, rowIds);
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
    const space: UidSpace = { uidValidity, ...(Object.keys(messageIdByUid).length > 0 ? { messageIdByUid } : {}) };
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
   * Re-home moved rows' UIDs after a server MOVE succeeds.
   *
   * The local row is already in the destination, with a null or stale UID.
   * Resolve its real destination UID so reconciliation and flag operations use
   * that folder's UID namespace. New callers identify rows explicitly; legacy
   * operations without ids retain the source-UID lookup.
   *
   * Two resolution paths:
   *  - UIDPLUS servers (Gmail and most modern IMAPs) return `uidMap`
   *    (sourceUID -> destUID) — the common, exact path.
   *  - Servers without UIDPLUS return no map; fall back to a Message-ID SEARCH in
   *    the destination folder for each moved row.
   *
   * Best-effort and idempotent: the enclosing move already succeeded on the
   * server, so a failure here must never throw or roll it back. An explicitly
   * named row outside the destination is skipped, and a matching UID is a no-op.
   */
  private async remapMovedUids(
    destPath: string,
    sourceUids: number[],
    uidMap: Map<number, number> | null,
    emailIdsByUid?: Record<string, string>,
  ): Promise<void> {
    if (!this.storage) return;
    try {
      const destFolder = await this.storage.getFolderByPath(destPath);
      if (!destFolder) {
        logger.warn(`remapMovedUids: destination folder not found for "${folderLogLabel(destPath)}"; skipping uid writeback`);
        return;
      }

      // Exact path: server gave us source->dest UIDs.
      if (uidMap && uidMap.size > 0) {
        for (const [srcUid, destUid] of uidMap) {
          await this.persistDestUid(destFolder.id, srcUid, destUid, emailIdsByUid);
        }
        return;
      }

      // Fallback (no UIDPLUS): resolve each dest UID by Message-ID SEARCH in the
      // destination folder. We're here right after a successful move, so the
      // client is connected; guard anyway to avoid throwing if it dropped.
      if (!this.isConnected()) {
        logger.warn(`remapMovedUids: no uidMap and client not connected for "${folderLogLabel(destPath)}"; local uids left stale (will self-heal on next full sync)`);
        return;
      }
      for (const srcUid of sourceUids) {
        const row = await this.getMovedEmail(destFolder.id, srcUid, emailIdsByUid);
        const msgId = messageIdSearchValue(row?.messageId);
        if (!row || !msgId) continue;
        // Per-search section rather than one select up front: the UID this
        // writes back is only correct if the SEARCH ran in destPath, and the
        // storage round-trips between iterations are ample room for a re-select.
        const hits = await withFolderSelected(this.client!, destPath, () =>
          this.client!.search({ header: [{ name: 'Message-ID', value: msgId }] }));
        if (hits.length > 0) {
          // SEARCH can wait on the network; the user may have moved this row
          // again meanwhile. Its new folder must not receive this folder's UID.
          const current = await this.storage.getEmail(row.id);
          if (current?.folderId === destFolder.id && hits[0] !== current.uid) {
            await this.storage.updateEmail(row.id, { uid: hits[0] });
          }
        }
      }
    } catch (error) {
      // The move itself succeeded; never fail it because the uid writeback did.
      logger.warn(`remapMovedUids: failed to persist destination uids for "${folderLogLabel(destPath)}"`, errorDiagnostic(error));
    }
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
  async loadFromStorage(): Promise<void> {
    if (!this.storage) return;

    try {
      const ops = await this.storage.getPendingOperations();

      for (const op of ops) {
        // Reset crashed operations
        if (op.status === 'executing') {
          await this.storage.updatePendingOperationStatus(op.id, 'pending');
        }

        this.queue.push({
          id: op.id,
          type: op.type as OperationType,
          folderPath: op.folderPath,
          uid: op.uid,
          data: op.data,
          retryCount: op.retryCount,
          queuedAt: Date.now(),
          // Not recorded (a pre-v107 row): re-resolved by Message-ID on replay.
          uidValidity: op.uidValidity ?? null,
          messageId: op.messageId ?? null,
          ...(typeof op.createdAt === 'number' ? { createdAt: op.createdAt } : {}),
        });
      }

      if (ops.length > 0) {
        logger.info(`Loaded ${ops.length} pending operations from storage (including crashed ops reset to pending)`);
      }
    } catch (error) {
      logger.error('Failed to load operations from storage:', error);
    }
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
      this.addToMemoryQueue(op.id, op.type as OperationType, op.folderPath, op.uid, op.data, {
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
    const flatFolders = this.flattenFolders(folders);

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
   * Flatten nested folders
   */
  private flattenFolders(folders: IMAPFolder[]): IMAPFolder[] {
    const result: IMAPFolder[] = [];
    const flatten = (folder: IMAPFolder) => {
      result.push(folder);
      folder.children?.forEach(flatten);
    };
    folders.forEach(flatten);
    return result;
  }

  /**
   * Check if error is connection-related
   */
  private isConnectionError(error: unknown): boolean {
    return isConnectionError(error);
  }

  /**
   * Clear the queue
   */
  clear(): void {
    this.queue = [];
    this.folderCache.clear();
  }
}
