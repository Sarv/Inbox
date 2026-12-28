// Sync Engine - Main orchestrator for IMAP sync

import { LRUCache } from 'lru-cache';

import { buildStandardFolderAliasMap, describeDuplicateRoles, duplicateRoleCandidates } from '../config/folder-mapping';
import { getEventBus, createEvent } from '../pipeline/event-bus';
import { IMAPError, type IMAPConfig, type IIMAPClient, type IMAPFolder, type IMAPMessage, type SearchCriteria } from '../types/imap';
import type { EmailRecord, FolderRecord } from '../types/models';
import type { IEmailStorage } from '../types/storage';
import { listedPartName } from '../utils/attachment-parts';
import { createDeferredFetchError, createQueueFullError } from '../utils/deferred-fetch-error';
import { errorDiagnostic, failureCause } from '../utils/error-diagnostic';
import {
  decideMidSyncRecount,
  refreshCountsForFolders,
  withFiledCounts,
  type MidSyncRecountGate,
} from '../utils/folder-counts';
import { originalMessageId, SYNTHESIZED_MESSAGE_ID_PREFIX } from '../utils/id';
import { isLabelTag } from '../utils/label-folders';
import { folderLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdKey, messageIdSearchValue } from '../utils/message-id';
import { parseMail } from '../utils/parse-mail';
import { detectProvider, type EmailProvider } from '../utils/provider';
import { withStallTimeout, isTimeoutError } from '../utils/timeout';
import { FAILURE_CODES, UserFacingError } from '../utils/user-facing-error';

import { attachmentScanNodes } from './attachment-scan-metadata';
import { AttachmentSizeLimitError } from './attachment-size-limit';
import {
  base64DecodeShort,
  countNonBase64Bytes,
  findAttachmentNodeByName,
  misdeclaredBase64,
} from './body-structure';
import { poolIdleTimeoutForHost } from './connection-budget';
import { ConnectionManager } from './connection-manager';
import { IMAPConnectionPool, PoolConnectionParkedError, type ConnectionPoolConfig } from './connection-pool';
import { mapEnvelopeFields } from './envelope-mapper';
import type { FetchedBody } from './fetch-body-queued';
import { flattenFolders } from './flatten-folders';
import { isFolderSyncEnabled, folderHeadersOnly } from './folder-sync-policy';
import { FolderSyncer, type FolderSyncResult } from './folder-syncer';
import type { AutocryptSink } from './header-stage';
import { getSuggestedBackoffMs, isSecurityRefusalError, isServerRefusal } from './imap-errors';
import { fetchPaceFor, fetchSizeAfterFailure, nextFetchSize, type FetchPace } from './incremental-fetch';
import { isSarvHost } from './label-strategy';
import { isServerMessageId, uidsByStoredId } from './message-lookup';
import { MessageProcessor, isExpectedMessage, rowsWithoutUid, type IngestServerActions } from './message-processor';
import { OperationQueue, type ActionHooks, type OperationResult } from './operation-queue';
import { applyQresyncVanished } from './qresync-reconcile';
import { attachmentBytesFromSource } from './raw-mime-part';
import { RealtimeManager, type RealtimeMode, type RealtimeEvent } from './realtime-manager';
import type { ReputationLookup } from './reputation-stage';
import { SyncStateManager, type SyncStatus, type SyncState } from './sync-state';
import { withFolderSelected } from './with-folder';

/** How a sync ended. `complete: false`: mail the server has could not be fetched
 *  (a batch, a gap, a whole folder), and the next sync looks for it. */
export interface SyncOutcome {
  complete: boolean;
}

/** An account's server and way of signing in as saved: all that is known of them before the first connection. */
export interface SavedMailServer {
  host: string;
  authMethod?: string;
}

/** What a category chosen by hand is refused with on Gmail with an app password: its category API takes a Google sign-in only. */
export const GMAIL_CATEGORIES_NEED_GOOGLE_MESSAGE =
  'Gmail lets the app change categories only for an account that signs in with Google. This account uses a password.';

/**
 * Sync engine options
 */
export interface SyncEngineOptions {
  fullSync?: boolean;
  maxMessages?: number;
  folders?: string[];
  skipRecentMinutes?: number;
  headersOnly?: boolean;
  flagsOnly?: boolean;
  skipUnchanged?: boolean;
  parallelSync?: boolean;
  parallelConnections?: number;
  onProgress?: (status: SyncStatus) => void;
}

const DEFAULT_OPTIONS: SyncEngineOptions = {
  fullSync: false,
  maxMessages: 50,
  headersOnly: true,
  flagsOnly: false,
  skipUnchanged: true,
  parallelSync: false,
  parallelConnections: 2,
};

// Fast dedicated drain (drainFolderChunk): download messages the server has but the DB
// lacks (count-capped initial sync, mid-range holes the downward backfill can't fill).
// MAX_PER_CALL bounds one call's work so a pooled connection isn't held too long; FETCH
// _BATCH keeps each UID FETCH well under the op timeout on a slow server (~250ms/header).
const DRAIN_MAX_PER_CALL = 300;
// Body-fetch budget. STALL is the "nothing has arrived for this long" cut-off —
// a dead socket still fails in 30s, exactly as it did under the old flat
// timeout. MAX is the ceiling for a transfer that IS progressing, so a large
// message on a slow link can finish (it never could before) without any one
// fetch being able to hold a pooled connection indefinitely.
const BODY_FETCH_STALL_TIMEOUT = 30_000;
const BODY_FETCH_MAX_TIMEOUT = 5 * 60_000;
const DRAIN_FETCH_BATCH = 100;
// Smallest drain sub-batch once a slow server has shrunk it (see drainPaces).
const DRAIN_MIN_FETCH_BATCH = 5;
// How long one drain call may keep fetching before it reports what it stored
// and hands its pooled connection back. On a slow server a full 300-message call
// ran for eight minutes with nothing logged and one of four connections held
// (observed 2026-11-12); the scheduler simply calls again for the rest.
const DRAIN_CALL_BUDGET_MS = 60_000;
// Server-search escalation: newest-first cap on how many missing matches one
// server search downloads, so a query hitting thousands of old mails stays
// bounded (header-only, in DRAIN_FETCH_BATCH sub-batches).
const SERVER_SEARCH_MAX_FETCH = 200;
// Per-folder cap on the drain's "already tried this session" set (see drainTriedUids).
const DRAIN_TRIED_CAP = 50000;
// How long a body-fetch failure ledger entry lives. Hitting the retry cap must be
// a COOL-DOWN, not a session-long blacklist: the strikes are mostly timeouts and
// connection errors, which are properties of the link at that moment. Before this
// TTL the only way back was a forceReconnect, so a bad ten minutes could hide mail
// for the rest of the session.
export const BODY_FETCH_FAILURE_TTL_MS = 15 * 60_000;
// How long a folder stays on the "won't SELECT" list. A `NO SELECT` is very often
// the server being momentarily busy, and this list is FOLDER-wide — leaving INBOX
// on it for a whole session stops every body in the mailbox from downloading.
export const UNSELECTABLE_FOLDER_TTL_MS = 10 * 60_000;

/**
 * Body fetch queue item — uses a listeners array instead of chaining closures
 * to prevent unbounded closure accumulation when multiple callers request the same email.
 */
interface BodyFetchItem {
  emailId: string;
  folderPath: string;
  uid: number;
  listeners: Array<{ resolve: (result: any) => void; reject: (error: any) => void }>;
  // Fired once, when the item leaves the queue and its FETCH actually starts.
  // Callers that impose their own deadline need this: time spent queued behind
  // other items says nothing about this message, and a caller that submits a
  // batch would otherwise time out its own tail before the drain reaches it.
  // Emptied on fire, so a re-queued retry doesn't re-signal (a caller's budget
  // must stay bounded — see `withStartGatedTimeout`).
  onStart: Array<() => void>;
}

/**
 * Sync Engine
 *
 * Clean, modular orchestrator for IMAP sync:
 * - Connection management via ConnectionManager
 * - State tracking via SyncStateManager
 * - Folder sync via FolderSyncer
 * - Real-time updates via RealtimeManager
 * - Email operations via OperationQueue
 */
export class SyncEngine {
  // Core components
  private connectionManager: ConnectionManager;
  private syncState: SyncStateManager;
  private folderSyncer: FolderSyncer;
  private messageProcessor: MessageProcessor;
  private realtimeManager: RealtimeManager;
  private operationQueue: OperationQueue;
  // Source folders of move-backs relinked during the current sync, drained +
  // reconciled by syncAll after the folder loop (see setOnReconcileFolders wiring).
  private pendingSourceReconcile = new Set<string>();

  // Connection pool for parallel sync
  private connectionPool: IMAPConnectionPool | null = null;
  /** The pool this account is to have, once there is a connection. Null: none
   *  (a background account). See planPool. */
  private poolPlan: Partial<ConnectionPoolConfig> | null = null;
  /** Whether the actions waiting on disk have been read since the app started. */
  private savedActionsLoaded = false;
  // In-flight pool init, shared by concurrent initializePool() callers so a
  // second call can't build (and leak) a second pool + socket.
  private poolInitInFlight: Promise<void> | null = null;

  // Storage
  private storage: IEmailStorage;
  /** Last duplicate-role report, so the line prints on change, not per sync. */
  private lastDuplicateRoleSummary: string | null = null;
  /** Folders whose local count was recounted because two names claim one role. */
  private readonly recountedContestedFolders = new Set<string>();

  // Body fetch queue. Items are tiny ({emailId, folderPath, uid, listeners})
  // and the drain rate is IMAP-bound regardless of size, so the cap exists
  // only to bound memory — keep it generous so bursts (opening a large
  // thread, fast scrolling, prefetch + visible-email fetches overlapping)
  // don't evict legitimate requests with "Queue full" and force renderer
  // retries. 50 was too small and produced frequent queue-full churn.
  private bodyFetchQueue: BodyFetchItem[] = [];
  // O(1) dedup index into bodyFetchQueue, keyed by emailId. Kept in lock-step
  // with the array on every enqueue/dequeue/clear so fetchBody() can look up an
  // in-flight request without an O(queue) scan. Deletes are identity-guarded
  // (only remove the key when it still points to THIS item) so a re-enqueued
  // duplicate never gets its live entry clobbered by a stale item's removal.
  private bodyFetchQueueIndex = new Map<string, BodyFetchItem>();
  private bodyFetchInProgress = false;
  private readonly MAX_BODY_FETCH_QUEUE = 300;
  // emailId -> failure count. LRU-capped so it can't grow unbounded, and TTL'd
  // so hitting the retry cap is a COOL-DOWN rather than a session-long
  // blacklist: a message that only failed because the server was slow for ten
  // minutes must get another chance without waiting for a forceReconnect.
  private bodyFetchFailures = new LRUCache<string, number>({
    max: 500,
    ttl: BODY_FETCH_FAILURE_TTL_MS,
  });
  // Body fetches that SUCCEEDED (or reached a server verdict) since the last
  // reconnect. A timeout is ambiguous — it can be the MESSAGE (large/slow) or a
  // ZOMBIE SOCKET where everything hangs. We only let a timeout accrue a give-up
  // strike once this is > 0: proof the pipe works, so a hang is that message's
  // fault, not the socket's. While it's 0 (nothing has come back since reconnect)
  // timeouts are retried WITHOUT counting, so a dead socket can't blacklist good
  // mail — the exact case the old blanket clear-on-reconnect protected, but
  // without resetting genuine poison pills to zero on every flap.
  private bodyFetchSuccessesSinceReconnect = 0;

  // Per-folder set of server UIDs the DRAIN has already fetched this session and
  // that made no folder_id-space progress (a message present in this folder by TAG
  // whose primary folder is elsewhere — Gmail's All-Mail superset). Like the
  // addition-reconcile's tried-set: without it the oldest-first drain re-fetched
  // the same no-op band every call, counted those relinks as "progress", and
  // declared the folder `done` prematurely — skipping it for the rest of the
  // session while genuinely-missing newer holes stayed undownloaded. Session-only,
  // size-capped, safe to lose.
  private drainTriedUids = new Map<string, Set<number>>();
  /** Incomplete rows whose message the server has shown whole this session (see repairIncompleteEmails). */
  private repairAsked = new Set<string>();
  /**
   * Per-folder size of the drain's header FETCH, following how long this
   * server took for the last one (incremental-fetch.ts). DRAIN_FETCH_BATCH was
   * sized for ~250ms a header; at a second a header it cannot finish, and a
   * batch that fails is retried whole — so a slow server stranded the folder.
   */
  private drainPaces = new Map<string, FetchPace>();
  // Did the current syncAll* pass actually mutate the emails table (insert new
  // mail, update flags, or delete)? Only then can folder counts have changed, so
  // only then is the end-of-sync recalculateFolderCounts() worth its full-table
  // scan. A quiet poll over N folders with nothing new used to fire N unconditional
  // ~120-230ms synchronous main-thread recounts (macOS beachball); this gates them.
  private syncDidMutateCounts = false;
  /** Whether the running sync has left out mail the server has. */
  private syncMissedMail = false;
  // Full raw RFC822 source per email, captured for free during the body fetch
  // (which downloads it anyway) so "Show Original" needs no second fetch.
  // Session-only, LRU-capped — least-recently-used eviction handled by lru-cache.
  private rawSourceCache = new LRUCache<string, string>({ max: 100 });
  private readonly MAX_BODY_FETCH_RETRIES = 5;
  // Folders whose SELECT the server rejects (e.g. an unsubscribed [Gmail]/*
  // duplicate that can't be opened). Once seen, skip all body fetches for that
  // folder instead of retrying every message on it forever and churning
  // connections. Cleared on forceReconnect in case it was transient — and now
  // ALSO self-expiring: `NO SELECT INBOX` from a momentarily busy server used to
  // sideline the whole mailbox until the next forced reconnect.
  private unselectableFolders = new LRUCache<string, true>({
    max: 100,
    ttl: UNSELECTABLE_FOLDER_TTL_MS,
  });
  // Debounced resume timer for when the server throttles / hits the connection
  // quota — we back off (honoring any server-suggested delay) instead of
  // retrying into the limit. One timer shared by the whole batch.
  private bodyFetchResumeTimer: ReturnType<typeof setTimeout> | null = null;
  // Latches true while the drain is paused waiting for the primary to reconnect,
  // so we log "waiting for reconnect" ONCE per disconnect episode instead of once
  // per processBodyFetchQueue() call. On a saturated/flapping account the pipeline
  // re-requests bodies constantly, and the per-call line flooded app.log (hundreds
  // of INFO lines) — a synchronous main-thread write each time, which stalls the
  // event loop and is the "logs stuck / slow startup" symptom. Cleared the moment
  // a drain actually proceeds (connected again).
  private bodyFetchWaitingForReconnect = false;
  // Set once the queue is torn down (disconnect/shutdown). An in-flight fetch
  // that was already dequeued can error on the closing socket AFTER the queue is
  // cleared and try to requeue itself — resurrecting the queue into a re-queue
  // loop that spammed logs and held teardown open (a stuck Ctrl+C on quit). While
  // stopped, requeue/process are no-ops; a fresh connect() clears it.
  private bodyFetchStopped = false;
  // A connect() was asked for and has not got through yet (see finishConnect).
  private connectUnfinished = false;
  // Set when IMAP auth fails (invalid credentials / expired app password).
  // Stops the body-fetch queue from hammering the server with retries that
  // will all fail until the user re-enters credentials. Cleared on a
  // successful reconnect/auth, or when the queue is explicitly resumed.
  private authPaused = false;

  // Progress callback
  private onProgressCallback: ((status: SyncStatus) => void) | null = null;

  constructor(storage: IEmailStorage) {
    this.storage = storage;

    // Initialize components
    this.connectionManager = new ConnectionManager();
    // Per-engine sync state (NOT a shared singleton). Each account has its own
    // SyncEngine, so its sync progress/status/isSyncing flag and new-email event
    // stream must be independent — otherwise a background account's sync (Tier B)
    // would block the active account's sync (shared isSyncing), pollute its
    // status/error, and its new-email events would leak into the active view.
    this.syncState = new SyncStateManager();
    this.folderSyncer = new FolderSyncer();
    this.messageProcessor = new MessageProcessor();
    this.realtimeManager = new RealtimeManager();
    this.operationQueue = new OperationQueue();
    // Before any connection, so an action taken offline from the start is kept.
    this.operationQueue.attachStorage(storage);
    storage.setServerKeepsCategories?.(() => this.serverKeepsCategories());

    // Make every syncFlags pass (full sync, incremental, IDLE poll, on-demand)
    // skip UIDs that have a pending local flag op, so the server-wins
    // reconciliation can't revert a just-made local change before it round-trips
    // (the "read email springs back to unread" bug, and the same for star).
    const pendingUids = (folderPath: string) => this.operationQueue.getPendingUids(folderPath);
    this.messageProcessor.setPendingUidsProvider(pendingUids);
    this.folderSyncer.setPendingUidsProvider(pendingUids);
    this.realtimeManager.setPendingUidsProvider(pendingUids);
    const pendingMessageIds = (folderPath?: string) => this.operationQueue.getPendingMessageIds(folderPath);
    this.messageProcessor.setPendingMessageIdsProvider(pendingMessageIds);
    this.folderSyncer.setPendingMessageIdsProvider(pendingMessageIds);
    this.realtimeManager.setPendingMessageIdsProvider(pendingMessageIds);
    // A folder's mail changed without a per-message event: the open list has to
    // be read again.
    const folderChanged = (folderPath: string) => this.syncState.emitFolderChanged(folderPath);
    this.messageProcessor.setOnFolderChanged(folderChanged);
    this.folderSyncer.setOnFolderChanged(folderChanged);
    this.realtimeManager.setOnFolderChanged(folderChanged);
    this.operationQueue.setOnFolderChanged(folderChanged);
    this.folderSyncer.setOnFolderRenamed((from, to) => this.operationQueue.followFolderRename(from, to));
    this.operationQueue.setOnActionFailed(() => this.syncState.emitActionFailed());
    this.operationQueue.setOnMailMissing((folderPath, messageId) => {
      this.downloadMessage(folderPath, messageId)
        .catch((error) => logger.warn('Could not bring back a message of a discarded action:', errorDiagnostic(error)));
    });

    // What ingest decides locally — the spam filter's re-file, a rule's move,
    // read or star — is mirrored on the server through the same persisted
    // queue every user action takes. Persisting first is what makes the UID
    // show up in `pendingUids` above, so the source folder's next reconcile
    // does not read the server's not-yet-moved copy as an external move-back
    // and relink it, and syncFlags does not read its still-unread copy as the
    // truth — a local-only re-file sprang back within one reconcile, a local
    // "mark read" on the next flag sync. Mid-sync the ops wait in the queue
    // and run when the sync finishes, exactly like a user action taken during
    // a sync.
    const ingestActions: IngestServerActions = {
      markRead: (folderPath, uid) => this.operationQueue.markAsRead(folderPath, uid),
      star: (folderPath, uid) => this.operationQueue.star(folderPath, uid),
      moveToSpam: (folderPath, uid, emailId) => this.operationQueue.moveToSpam(folderPath, uid, emailId),
      archive: (folderPath, uid, emailId) => this.operationQueue.archive(folderPath, uid, emailId),
      moveToTrash: (folderPath, uid, emailId) => this.operationQueue.moveToTrash(folderPath, uid, emailId),
      move: (sourcePath, uid, destPath, emailId) => this.operationQueue.move(sourcePath, uid, destPath, emailId),
    };
    this.messageProcessor.setServerActions(ingestActions);
    this.folderSyncer.setServerActions(ingestActions);
    this.realtimeManager.setServerActions(ingestActions);

    // The blocklist lookup is NOT wired here. It is a network call to a third
    // party about the user's correspondents, governed by the user's settings,
    // so it arrives from outside (see setReputationLookup) and the engine runs
    // perfectly without one.

    // Hook folder-sync inserts into the same event stream realtime
    // uses, so manual / periodic syncs that insert new emails get
    // surfaced to the renderer (otherwise the realtime polling that
    // runs after would dedup by messageId and skip — no per-email
    // event fires and the UI list stays stale until refresh).
    this.folderSyncer.setOnNewEmail((emailId, folderPath) => {
      this.syncState.emitNewEmail(emailId, folderPath);
    });
    this.folderSyncer.setOnEmailDeleted((emailId, _uid, folderPath) => {
      this.syncState.emitEmailDeleted(emailId, folderPath);
    });
    // A move-BACK relinked during a folder sync leaves the mail still tagged in its
    // SOURCE folder (e.g. Trash→Inbox leaves it in Trash). Collect those source
    // folders; syncAll drains + reconciles them AFTER the folder loop (not
    // re-entrantly — syncAll guards on isSyncing).
    this.folderSyncer.setOnReconcileFolders((folders) => {
      for (const f of folders) this.pendingSourceReconcile.add(f);
    });

    // Wire up event handlers
    this.setupEventHandlers();
  }

  /**
   * Setup event handlers between components
   */
  private setupEventHandlers(): void {
    // Connection events -> Sync state
    this.connectionManager.on('connected', () => {
      this.syncState.setConnected();
      // A successful connect implies auth succeeded — clear the
      // auth-pause flag so newly-queued body fetches can run.
      if (this.authPaused) {
        logger.info('Body fetch queue: auth-pause cleared after successful (re)connect');
        this.authPaused = false;
      }
    });

    this.connectionManager.on('disconnected', () => {
      this.syncState.setDisconnected();
      // Don't clear body fetch queue — items will be retried after reconnect
    });

    // Gmail "Too many simultaneous connections" was hit. The pool's
    // sockets are likely the culprit — they each count against the
    // 15-connection cap. Close the pool so the server-side reaper
    // has fewer holds to wait out, and so the next reconnect attempt
    // has room under the cap. The auto-ladder is already paused for
    // 5min (per ConnectionManager.attemptReconnect quota path) so we
    // give the server time to release the stale sockets.
    this.connectionManager.on('quota-exceeded', async () => {
      logger.warn('SyncEngine: quota-exceeded received — closing connection pool to release sockets');
      if (this.connectionPool) {
        try {
          await this.connectionPool.close();
        } catch (err) {
          logger.warn('Pool close after quota error failed (ignored):', errorDiagnostic(err));
        }
      }
    });

    // Defensive: subscribe to 'error' so EventEmitter doesn't throw
    // synchronously when the manager emits one (Node default). We
    // already have a non-emit branch via 'max-attempts-reached', but
    // some paths still emit 'error' (e.g. the connect() catch).
    this.connectionManager.on('error', (err) => {
      // Transient connection drops are handled by the reconnect ladder (which
      // logs its own attempts), so don't spam a WARN + stack for each one.
      // Non-connection errors (e.g. auth) stay visible.
      if (this.connectionManager.isConnectionError(err)) {
        logger.debug(`ConnectionManager connection error (reconnecting): ${failureCause(err)}`);
      } else {
        logger.warn('ConnectionManager error event:', errorDiagnostic(err));
      }
    });

    this.connectionManager.on('reconnected', async () => {
      // Re-initialize components with the new client
      this.initializeComponents();
      // The app may have been started while the server was away: then this is
      // the first connection, and what waits on disk was never read.
      if (this.connectUnfinished) await this.finishConnect();
      else if (!this.savedActionsLoaded) await this.loadSavedActions();

      // Restart realtime monitoring with the new client
      try {
        await this.realtimeManager.updateClient(this.connectionManager.client);
      } catch (error) {
        logger.error('Failed to restart realtime after reconnect:', errorDiagnostic(error));
      }

      // Process pending operations after reconnect. WRAPPED: this handler is an
      // async listener invoked by a synchronous emit('reconnected'), so nobody
      // awaits it — an unhandled throw here surfaces as a process-level
      // "Unhandled rejection: Connection not available" (a reconnect that
      // immediately re-drops makes processQueue throw). The queue has its own
      // retry, so log and move on rather than crash the tick.
      if (!this.operationQueue.isEmpty) {
        try {
          await this.operationQueue.processQueue();
        } catch (error) {
          logger.warn(`Post-reconnect operation-queue drain failed (will retry): ${failureCause(error)}`);
        }
      }

      // Do NOT blanket-clear the failure ledger here. On a FLAPPING account
      // (frequent reconnects) that reset the per-email timeout count to zero
      // every time, so a genuine poison-pill message never reached the give-up
      // cap and churned a fresh connection forever. Instead reset only the
      // "pipe proven healthy" signal: right after a reconnect we again give
      // timeouts the benefit of the doubt (not counted) until a fetch succeeds
      // and proves the new socket works — then message-specific hangs count
      // again. Sleep/wake bursts surface as connection errors (not counted),
      // not timeouts, so they still can't blacklist good mail.
      this.bodyFetchSuccessesSinceReconnect = 0;

      // Resume body fetch queue after reconnect
      if (this.bodyFetchQueue.length > 0) {
        logger.info(`Resuming ${this.bodyFetchQueue.length} pending body fetches after reconnect`);
        this.processBodyFetchQueue();
      }

      await this.openPlannedPool();
    });

    // Sync state events -> Progress callback
    this.syncState.on('state-change', () => {
      this.emitProgress();
    });

    this.syncState.on('folder-progress', () => {
      this.emitProgress();
    });

    // Realtime events -> Forward to listeners
    this.realtimeManager.on('event', (event) => {
      this.handleRealtimeEvent(event);
    });
  }

  /**
   * Initialize dependencies for sub-components
   */
  private initializeComponents(): void {
    const client = this.connectionManager.client;

    this.realtimeManager.initialize({
      client,
      storage: this.storage,
      onSyncRequest: async (folders) => { await this.syncAll({ folders }); },
      isSyncing: () => this.syncState.isSyncing(),
    });

    this.operationQueue.initialize({
      client,
      storage: this.storage,
      isConnected: () => this.connectionManager.isConnected(),
      isSyncing: () => this.syncState.isSyncing(),
      // Lease a transient pool connection so flag ops (read/star) go to the server
      // immediately, independent of the sync running on the primary. Null when no
      // pool exists (background account) → the queue uses the primary as fallback.
      acquireConnection: async () => {
        const pool = this.connectionPool;
        if (!pool) return null;
        try { return await pool.acquire(); } catch { return null; }
      },
      // Not awaited: an action is done when the server did it. A running sync puts the
      // connection back itself.
      onConnectionFree: () => { if (!this.isSyncing()) void this.reselectMonitoredFolder(); },
    });
  }

  /**
   * Hand the engine a blocklist lookup, or replace the one it has.
   *
   * Injected rather than constructed because the decision to ask a blocklist
   * operator about the user's mail is the user's, made in Security settings,
   * and because the cache and circuit breakers behind it are shared across
   * every account's engine — one process, one set of queries.
   */
  setReputationLookup(fn: ReputationLookup): void {
    this.messageProcessor.setReputationLookup(fn);
    this.folderSyncer.setReputationLookup(fn);
    this.realtimeManager.setReputationLookup(fn);
  }

  /**
   * Where the Autocrypt headers of incoming mail go — the OpenPGP keyring, in
   * the desktop app, which learns senders' keys from them. Every ingest path
   * gets the same sink, so a key is learned whichever path saw the message.
   */
  setAutocryptSink(fn: AutocryptSink): void {
    this.messageProcessor.setAutocryptSink(fn);
    this.folderSyncer.setAutocryptSink(fn);
    this.realtimeManager.setAutocryptSink(fn);
  }

  // ========== Connection ==========

  /**
   * Connect to IMAP server
   */
  async connect(config: IMAPConfig): Promise<void> {
    this.connectUnfinished = true;
    await this.connectionManager.connect(config);
    this.initializeComponents();
    await this.finishConnect();
  }

  /**
   * What a connect does once the connection stands. Also run when the reconnect
   * ladder brings up a connection whose own connect() had failed: until then the
   * actions waiting in storage were never loaded, and after a sleep no body was
   * fetched on demand.
   */
  private async finishConnect(): Promise<void> {
    this.connectUnfinished = false;
    // Fresh connection — lift the body-fetch stop latch set by a prior
    // disconnect so on-demand fetches resume (reconnect / account switch-back).
    this.bodyFetchStopped = false;
    await this.loadSavedActions();
  }

  /** Read the actions that wait on disk: taken offline, or left by the last run. */
  private async loadSavedActions(): Promise<void> {
    this.savedActionsLoaded = await this.operationQueue.loadFromStorage();
  }

  /**
   * The pool this account is to have. Said BEFORE connecting: when that first
   * connect fails, whichever reconnect succeeds later opens the pool, instead of
   * leaving the account on one connection until the next start. A background
   * account has no pool, so nothing is planned for it.
   */
  planPool(poolConfig: Partial<ConnectionPoolConfig>): void {
    this.poolPlan = poolConfig;
  }

  /** Open the planned pool if there is none yet. */
  private async openPlannedPool(): Promise<void> {
    const config = this.connectionManager.imapConfig;
    if (this.connectionPool || this.poolInitInFlight || !this.poolPlan || !config) return;
    try {
      await this.initializePool(config, this.poolPlan);
    } catch (err) {
      logger.warn('Reconnect: the pool could not be opened (one connection does the work):', errorDiagnostic(err));
    }
  }

  /**
   * CREATE a user label as a top-level folder on the server (opt-in "sync to
   * server" from the label dialog), so it shows in the provider's webmail.
   * Returns true if the folder exists after the call, false if not connected /
   * rejected. Best-effort — a false result leaves the label local-only.
   *
   * The folder is known here at once. Until some later sync read the list, the
   * label would open without a look at what other devices put into its folder.
   */
  async createServerLabel(name: string): Promise<boolean> {
    const isThere = await this.operationQueue.createServerLabel(name);
    if (isThere) {
      try {
        await this.onSpareConnection(async (client) => this.folderSyncer.syncFolderList(await client.listFolders(), this.storage, client));
      } catch (error) {
        logger.warn(`[labels] the folder list was not read after a label was made, the next sync does it: ${failureCause(error)}`);
      }
    }
    return isThere;
  }

  /**
   * Initialize connection pool for parallel sync
   */
  async initializePool(config: IMAPConfig, poolConfig?: Partial<ConnectionPoolConfig>): Promise<void> {
    // Coalesce concurrent callers. Without this, two overlapping imap:connect
    // calls (startup + a focus/online reconnect) both build a pool; the loser's
    // pool is reassigned away while it's mid-initialize(), orphaning its already-
    // opened socket + idle-check timer — a silent connection leak. One in-flight
    // init is shared by all callers.
    // Share the SAME connection-cap back-off the pool uses with the primary
    // reconnect ladder, so all connect paths (primary + pool) wait out one window
    // together instead of the primary hammering a saturated cap while the pool
    // waits. Set here (not just on the pool) because the reconnect ladder was the
    // last path that ignored the shared park — the "stuck reconnecting" deadlock.
    this.connectionManager.setConnectBackoffHooks(poolConfig?.connectGate, poolConfig?.onConnectError);
    if (poolConfig) this.poolPlan = poolConfig;

    if (this.poolInitInFlight) return this.poolInitInFlight;
    this.poolInitInFlight = (async () => {
      try {
        // Close the previous pool BEFORE building the new one, and only publish
        // the new pool once it's fully initialized — so a half-open pool is never
        // referenced and the old one's sockets are released first.
        if (this.connectionPool) {
          const old = this.connectionPool;
          this.connectionPool = null;
          await old.close();
        }
        const pool = new IMAPConnectionPool({
          maxConnections: poolConfig?.maxConnections || 4,
          connectionTimeout: poolConfig?.connectionTimeout || 30000,
          // Warm-connection lifetime is host-aware (single source in
          // connection-budget): a flat 60s re-opened pooled connections on nearly
          // every drip-fed prefetch/backfill pass, and that CHURN — not the live
          // count — is what trips Gmail's connect-rate throttle. Keep them warm
          // much longer (Gmail 5m, others 10m) so the socket is reused instead of
          // re-handshaken. An explicit poolConfig.idleTimeout still wins.
          idleTimeout: poolConfig?.idleTimeout || poolIdleTimeoutForHost(config.host),
          // Pass the shared connect gate through untouched so the pool honours the
          // SAME per-account back-off the other connect paths use (owned by the
          // desktop layer, which knows the accountId). Undefined here = no gate.
          connectGate: poolConfig?.connectGate,
          onConnectError: poolConfig?.onConnectError,
          // A pooled socket refused STARTTLS (CASA M-5): the whole account is
          // refused, not just that socket — see reportSecurityFailure.
          onSecurityError: (error) => this.connectionManager.reportSecurityFailure(error),
        });
        await pool.initialize(config);
        this.connectionPool = pool;
        logger.info('Connection pool initialized');
      } finally {
        this.poolInitInFlight = null;
      }
    })();
    return this.poolInitInFlight;
  }

  /**
   * Disconnect from IMAP server
   */
  async disconnect(): Promise<void> {
    // Stop realtime monitoring
    await this.realtimeManager.stop();

    // Clear body fetch queue
    this.clearBodyFetchQueue();

    // Close connection pool
    if (this.connectionPool) {
      await this.connectionPool.close();
      this.connectionPool = null;
    }
    this.poolPlan = null;

    // Disconnect main connection
    await this.connectionManager.disconnect();

    // Reset state
    this.syncState.reset();
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.connectionManager.isConnected();
  }

  /** See ConnectionManager.isConnectedWith. */
  isConnectedWith(config: IMAPConfig): boolean {
    return this.connectionManager.isConnectedWith(config);
  }

  /**
   * Mailbox storage quota (RFC 2087) in bytes, or null when unavailable
   * (disconnected, QUOTA not advertised, or no meaningful limit). Prefers the
   * pool so it never contends with the foreground/IDLE primary socket.
   */
  async getQuota(path = 'INBOX'): Promise<{ used: number; limit: number } | null> {
    if (!this.isConnected()) return null;
    try {
      if (this.connectionPool?.isInitialized()) {
        return await this.connectionPool.withConnection((client) => client.getQuota?.(path) ?? Promise.resolve(null));
      }
      return await (this.connectionManager.client.getQuota?.(path) ?? Promise.resolve(null));
    } catch {
      return null;
    }
  }

  /** Subscribe / unsubscribe a mailbox on the server (LSUB). Best-effort — a
   *  server that rejects it must not fail the local policy change. */
  async setMailboxSubscribed(path: string, subscribed: boolean): Promise<void> {
    if (!this.isConnected()) return;
    const run = async (client: IIMAPClient) => {
      if (subscribed) await client.subscribeMailbox?.(path);
      else await client.unsubscribeMailbox?.(path);
    };
    try {
      if (this.connectionPool?.isInitialized()) { await this.connectionPool.withConnection(run); return; }
      await run(this.connectionManager.client);
    } catch (err) {
      logger.warn(`setMailboxSubscribed(${folderLogLabel(path)}, ${subscribed}) failed: ${failureCause(err)}`);
    }
  }

  /**
   * Ensure connection is alive, reconnect if needed.
   * Returns true if connected (or reconnected), false if failed.
   */
  async ensureConnection(): Promise<boolean> {
    return this.connectionManager.ensureConnection();
  }

  /** Distinguish a fresh runtime from an existing connection that must honor its retry/auth state. */
  hasConnectionConfig(): boolean {
    return this.connectionManager.imapConfig !== null;
  }

  /**
   * Probe whether the current connection answers a NOOP (liveness), without
   * triggering the reconnect ladder. Callers use this to avoid a needless
   * hard teardown of a healthy connection.
   */
  async verifyConnection(): Promise<boolean> {
    return this.connectionManager.verifyConnection();
  }

  /**
   * True while a connect() handshake is in flight. A pending connect is NOT a
   * dead connection — `verifyConnection()` reports false for one because there
   * is no authenticated socket yet. See ConnectionManager.isConnecting.
   */
  isConnecting(): boolean {
    return this.connectionManager.isConnecting();
  }

  /** See ConnectionManager.hasWorkedWith. */
  hasWorkedWith(config: IMAPConfig): boolean | null {
    return this.connectionManager.hasWorkedWith(config);
  }

  /** See ConnectionManager.isReconnecting. */
  isReconnecting(): boolean {
    return this.connectionManager.isReconnecting();
  }

  /**
   * See ConnectionManager.keepReconnecting. `connectGate` / `onConnectError`:
   * the account's shared back-off (see initializePool), which a first connect
   * that failed has not handed over yet.
   */
  keepReconnecting({ fresh, connectGate, onConnectError }: { fresh?: boolean } & Pick<ConnectionPoolConfig, 'connectGate' | 'onConnectError'> = {}): boolean {
    if (connectGate) this.connectionManager.setConnectBackoffHooks(connectGate, onConnectError);
    return this.connectionManager.keepReconnecting({ fresh });
  }

  /** See ConnectionManager.isForceReconnecting. */
  isForceReconnecting(): boolean {
    return this.connectionManager.isForceReconnecting();
  }

  /**
   * Resolve once the connection is usable, or false on timeout. Never rejects.
   * Used to wait out an in-flight connect instead of racing it.
   */
  async waitUntilConnected(timeoutMs?: number): Promise<boolean> {
    return this.connectionManager.waitUntilConnected(timeoutMs);
  }

  /**
   * Get provider
   */
  getProvider(): EmailProvider {
    return this.connectionManager.provider;
  }

  /**
   * Reset reconnect attempts to allow fresh connection attempt
   * Call this when user wants to manually retry after max attempts reached
   */
  resetReconnectAttempts(): void {
    this.connectionManager.resetReconnectAttempts();
  }

  /** True while a "too many simultaneous connections" quota back-off is active —
   *  callers should not force a reconnect (it just re-hits the server's cap). */
  isInQuotaCooldown(): boolean {
    return this.connectionManager.isInQuotaCooldown();
  }

  /** True while an auth-failure back-off is active — callers must not force a
   *  reconnect (retrying rejected credentials prolongs the server lockout). */
  isInAuthCooldown(): boolean {
    return this.connectionManager.isInAuthCooldown();
  }

  /**
   * Force a hard disconnect + reconnect. Use when the connection is a
   * ZOMBIE (socket appears open but server has dropped it; every
   * request hangs until timeout). Plain `connect()` won't help — its
   * "already connected" guard short-circuits on the zombie state.
   * Also re-initializes the connection pool so parallel fetches use
   * fresh sockets. `config` (an explicit reconnect with saved settings) replaces
   * the latched one, for the primary and the rebuilt pool alike.
   */
  async forceReconnect(config?: IMAPConfig): Promise<void> {
    // Only a pool from before is dead; one the 'reconnected' handler opens is new.
    const oldPool = this.connectionPool;
    await this.connectionManager.forceReconnect(undefined, config);

    // Clear the body-fetch failure ledger. Emails that hit 5 timeouts
    // against the zombie connection were blacklisted ("Body fetch
    // skipped — failed 5 times previously") — but those failures were
    // all the dead socket, not the email itself. Without this clear,
    // those rows stay invisible forever even after the fresh socket
    // would happily fetch them.
    this.bodyFetchFailures.clear();
    this.bodyFetchSuccessesSinceReconnect = 0; // new socket: re-prove health before counting timeouts
    // Drop the unselectable-folder blacklist too — a fresh socket may open
    // folders that failed during the zombie window.
    this.unselectableFolders.clear();
    // Also drop the auth-pause flag (defensive — the 'connected' event
    // handler does this too, but a sync that ran during the zombie
    // window may have set it spuriously).
    this.authPaused = false;
    logger.info('forceReconnect: cleared body-fetch failure ledger + folder blacklist + auth-pause flag');

    // Pool's old connections are dead too — tear it down and let the
    // next sync rebuild it (or proactively rebuild here if the pool
    // is in use immediately by the caller).
    if (oldPool && oldPool === this.connectionPool && this.connectionManager.imapConfig) {
      try {
        await oldPool.close();
      } catch (err) {
        logger.debug('forceReconnect: pool close error (ignored):', errorDiagnostic(err));
      }
      try {
        // As it was asked for: the account's own size and its connection back-off.
        await this.initializePool(this.connectionManager.imapConfig, this.poolPlan ?? {
          maxConnections: 4,
          connectionTimeout: 60000,
          idleTimeout: 120000,
        });
      } catch (err) {
        logger.warn('forceReconnect: pool re-init failed (sync will fall back to single connection):', errorDiagnostic(err));
      }
    }
  }

  /**
   * Repair emails stored with an incomplete envelope — blank sender/subject or
   * a synthesized "<missing-...>" Message-ID, caused by an empty ENVELOPE at
   * ingest (e.g. a partial fetch during connection flapping). Incremental sync
   * skips these because their UID already exists, so they never self-heal.
   * This re-fetches each by UID and updates the display fields in place.
   * Returns the number of rows corrected. Best-effort: safe to fire-and-forget.
   */
  async repairIncompleteEmails(limit = 200): Promise<number> {
    if (!this.isConnected()) return 0;
    // A mail that has no To, no subject or no id on the server either stays
    // "incomplete" for good: once asked is enough for this session.
    const incomplete = (await this.storage.getIncompleteEmails(limit)).filter((email) => !this.repairAsked.has(email.id));
    if (incomplete.length === 0) return 0;

    const folders = await this.storage.getFolders();
    const pathById = new Map(folders.map((f) => [f.id, f.path]));

    // Group by folder so each folder is SELECTed once and its UIDs fetched in a
    // single batch.
    const byFolder = new Map<string, EmailRecord[]>();
    for (const email of incomplete) {
      const list = byFolder.get(email.folderId) ?? [];
      list.push(email);
      byFolder.set(email.folderId, list);
    }

    let repaired = 0;
    for (const [folderId, records] of byFolder) {
      const folderPath = pathById.get(folderId);
      if (!folderPath) continue;
      try {
        repaired += await this.repairFolderBatch(folderPath, records);
      } catch (error) {
        logger.warn(`Repair: folder ${folderLogLabel(folderPath)} failed: ${failureCause(error)}`);
      }
    }
    logger.info(`Repair: corrected ${repaired}/${incomplete.length} incomplete emails`);
    return repaired;
  }

  private async repairFolderBatch(folderPath: string, records: EmailRecord[]): Promise<number> {
    const uids = records.map((r) => r.uid).filter((u) => u > 0);
    if (uids.length === 0) return 0;
    const byUid = new Map(records.map((r) => [r.uid, r]));

    const fetchViaClient = async (client: IIMAPClient) =>
      withFolderSelected(client, folderPath, () => client.fetchMessagesByUID(uids, {
        fetchHeaders: true,
        fetchBody: false,
        fetchBodyStructure: false,
      }));

    const messages = await this.onSpareConnection(fetchViaClient);

    let repaired = 0;
    for (const msg of messages) {
      const record = byUid.get(msg.uid);
      if (!record) continue;

      // Same decode/join logic as ingest — apply only the fields we actually
      // recovered so a still-empty re-fetch never blanks existing good data.
      const fields = mapEnvelopeFields(msg.envelope);
      const updates: Partial<EmailRecord> = {};
      if (fields.fromAddress) {
        updates.fromAddress = fields.fromAddress;
        updates.fromName = fields.fromName;
      }
      if (fields.subject) updates.subject = fields.subject;
      if (fields.toAddress) {
        updates.toAddress = fields.toAddress;
        updates.toNames = fields.toNames;
      }
      if (fields.ccAddress) {
        updates.ccAddress = fields.ccAddress;
        updates.ccNames = fields.ccNames;
      }
      if (fields.bccAddress) {
        updates.bccAddress = fields.bccAddress;
        updates.bccNames = fields.bccNames;
      }
      if (fields.replyTo) updates.replyTo = fields.replyTo;
      if (msg.envelope.date) updates.date = Math.floor(msg.envelope.date.getTime() / 1000);
      // A whole answer (it names a sender and a date): what it lacks, the mail lacks.
      if (fields.fromAddress && msg.envelope.date) this.repairAsked.add(record.id);

      // Replace a synthesized id with the real Message-ID when the server now
      // provides one — but only if it doesn't collide with an existing row.
      if (
        record.messageId.startsWith(SYNTHESIZED_MESSAGE_ID_PREFIX) &&
        isServerMessageId(msg.envelope.messageId)
      ) {
        const clash = await this.storage.getEmailByMessageId(msg.envelope.messageId);
        if (!clash) updates.messageId = msg.envelope.messageId;
      }

      if (Object.keys(updates).length === 0) continue;
      await this.storage.updateEmail(record.id, updates);
      repaired++;
    }
    return repaired;
  }

  // ========== Sync ==========

  /**
   * Sync all folders
   */
  async syncAll(options: SyncEngineOptions = {}): Promise<SyncOutcome> {
    const opts = { ...DEFAULT_OPTIONS, ...options };

    // Check if already syncing. isSyncing() auto-recovers from a
    // stuck "syncing" state (5min watchdog), so by the time this
    // check returns true the sync is genuinely running. Throw rather
    // than return silently — the previous silent-return surfaced in
    // the UI as "sync shows done but didn't actually sync anything"
    // (IPC handler returned {success: true} regardless).
    //
    // Coded ALREADY_IN_PROGRESS so the window can tell this no-op from a
    // failure by the answer's code (it used to match the words). The words
    // stay as they were: the realtime manager's periodic tick still reads them.
    if (this.syncState.isSyncing()) {
      logger.warn('Sync already in progress — refusing duplicate request');
      throw new UserFacingError('Sync already in progress', { code: FAILURE_CODES.ALREADY_IN_PROGRESS });
    }

    // Store progress callback
    this.onProgressCallback = opts.onProgress || null;
    this.syncMissedMail = false;

    try {
      // Ensure connection
      if (!await this.connectionManager.ensureConnection()) {
        throw new Error('Failed to connect to IMAP server');
      }

      // Use parallel sync if enabled and pool available
      if (opts.parallelSync && this.connectionPool?.isInitialized()) {
        await this.syncAllParallel(opts);
      } else {
        await this.syncAllSequential(opts);
      }

      // Drain move-back source reconciles collected during this sync. A Trash→Inbox
      // move (done offline / picked up by this sync) relinks the mail into Inbox but
      // leaves it tagged in Trash; Trash isn't in the sync rotation or live-monitored,
      // so reconcile the source folder(s) NOW — after the loop, never re-entrantly
      // (syncAll guards on isSyncing). refreshFolderFlags runs the deletion reconcile
      // (dropping the stale source membership) and reselects the monitored folder.
      if (this.pendingSourceReconcile.size > 0) {
        const sources = [...this.pendingSourceReconcile];
        this.pendingSourceReconcile.clear();
        for (const src of sources) {
          try {
            logger.info(`[SyncEngine] move-back source reconcile: ${folderLogLabel(src)}`);
            await this.refreshFolderFlags(src);
          } catch (err) {
            logger.warn(`[SyncEngine] move-back source reconcile failed for ${folderLogLabel(src)}: ${failureCause(err)}`);
          }
        }
      }
      return { complete: !this.syncMissedMail };
    } catch (error) {
      this.syncState.setError(error as Error);
      void this.reselectMonitoredFolder(); // a pass that broke off may have left it in another folder
      throw error;
    }
  }

  /**
   * Sequential sync (single connection)
   */
  private async syncAllSequential(options: SyncEngineOptions): Promise<void> {
    const client = this.connectionManager.client;

    // Get folder list
    const folders = await client.listFolders();
    await this.folderSyncer.syncFolderList(folders, this.storage, client);

    // Get selectable folders
    let selectableFolders = this.getSelectableFolders(folders);

    // Drop the duplicate names for a mailbox we already sync under another one.
    const collapsed = await this.collapseDuplicateMailboxes(selectableFolders);
    selectableFolders = collapsed.folders;

    // Filter to requested folders — through the alias map, so a request naming
    // a dropped duplicate syncs the mailbox it stands for instead of nothing.
    if (options.folders && options.folders.length > 0) {
      selectableFolders = this.filterFolders(
        selectableFolders,
        options.folders.map((path) => collapsed.aliases.get(path) ?? path),
      );
    }

    // Sort by priority
    selectableFolders = this.folderSyncer.sortFoldersByPriority(selectableFolders);

    // Start sync
    this.syncState.startSync(selectableFolders.map(f => f.path));
    this.syncDidMutateCounts = false;
    this.emitProgress();

    logger.info(`Syncing ${selectableFolders.length} folders: ${selectableFolders.map(f => folderLogLabel(f.path)).join(', ')}`);

    const skipRecentMs = (options.skipRecentMinutes || 0) * 60 * 1000;

    for (const folder of selectableFolders) {
      // Check if sync was stopped
      if (!this.syncState.isSyncing()) {
        break;
      }

      // One folder lookup per iteration, reused by the policy + skip checks below.
      const storedFolder = await this.storage.getFolderByPath(folder.path);

      // Per-folder policy: a folder the user turned OFF is skipped entirely.
      if (!isFolderSyncEnabled(storedFolder)) {
        logger.info(`Skipping ${folderLogLabel(folder.path)} — sync disabled for this folder`);
        this.syncState.completeFolder(folder.path);
        continue;
      }

      // Skip recently synced
      if (skipRecentMs > 0 && storedFolder?.lastSyncTime) {
        const timeSinceSync = Date.now() - storedFolder.lastSyncTime * 1000;
        if (timeSinceSync < skipRecentMs) {
          logger.info(`Skipping ${folderLogLabel(folder.path)} - synced ${Math.round(timeSinceSync / 60000)} min ago`);
          this.syncState.completeFolder(folder.path);
          continue;
        }
      }

      // Skip unchanged
      if (options.skipUnchanged && storedFolder && !await this.folderSyncer.hasChanges(client, storedFolder)) {
        logger.info(`Skipping unchanged: ${folderLogLabel(folder.path)}`);
        this.syncState.completeFolder(folder.path);
        continue;
      }

      // Sync folder — a per-folder syncMode overrides the global headers-only.
      await this.syncFolder(folder, { ...options, headersOnly: folderHeadersOnly(storedFolder, options.headersOnly ?? true) });
    }

    // Recalculate folder counts from local DB — only if the pass actually
    // changed something. A quiet poll (no new mail, no flag/deletion changes)
    // can't have moved any count, so the full-table scan would be pure waste
    // and, repeated per folder, the main-thread stall behind the beachball.
    if (this.syncDidMutateCounts) {
      await this.storage.recalculateFolderCounts();
    }

    this.syncState.completeSync(true);
    this.emitProgress();

    logger.info('Sync completed', {
      messagesProcessed: this.syncState.getStatus().messagesProcessed,
    });

    // Process pending operations
    if (!this.operationQueue.isEmpty) {
      await this.operationQueue.processQueue();
    }

    // Sync left the main client SELECTed on the last folder — restore
    // the realtime-monitored folder so IDLE keeps watching it
    await this.reselectMonitoredFolder();
  }

  /**
   * Parallel sync using connection pool
   */
  private async syncAllParallel(options: SyncEngineOptions): Promise<void> {
    if (!this.connectionPool?.isInitialized()) {
      logger.warn('Connection pool not available, falling back to sequential');
      await this.syncAllSequential(options);
      return;
    }

    // Get folder list
    const folders = await this.connectionPool.withConnection(async (client) => {
      const listed = await client.listFolders();
      await this.folderSyncer.syncFolderList(listed, this.storage, client);
      return listed;
    });

    // Get selectable folders
    let selectableFolders = this.getSelectableFolders(folders);

    const collapsed = await this.collapseDuplicateMailboxes(selectableFolders);
    selectableFolders = collapsed.folders;

    if (options.folders && options.folders.length > 0) {
      selectableFolders = this.filterFolders(
        selectableFolders,
        options.folders.map((path) => collapsed.aliases.get(path) ?? path),
      );
    }

    selectableFolders = this.folderSyncer.sortFoldersByPriority(selectableFolders);

    // Start sync
    this.syncState.startSync(selectableFolders.map(f => f.path));
    this.syncDidMutateCounts = false;
    this.emitProgress();

    const concurrency = Math.min(options.parallelConnections || 2, 2);
    logger.info(`Parallel sync: ${selectableFolders.length} folders with ${concurrency} connections`);

    // Filter folders to sync
    const skipRecentMs = (options.skipRecentMinutes || 0) * 60 * 1000;
    const foldersToSync: IMAPFolder[] = [];

    for (const folder of selectableFolders) {
      const storedFolder = await this.storage.getFolderByPath(folder.path);
      // Per-folder policy: a folder the user turned OFF is skipped entirely.
      if (!isFolderSyncEnabled(storedFolder)) {
        this.syncState.completeFolder(folder.path);
        continue;
      }
      if (skipRecentMs > 0 && storedFolder?.lastSyncTime) {
        const timeSinceSync = Date.now() - storedFolder.lastSyncTime * 1000;
        if (timeSinceSync < skipRecentMs) {
          this.syncState.completeFolder(folder.path);
          continue;
        }
      }
      foldersToSync.push(folder);
    }

    // Create sync tasks
    const tasks = foldersToSync.map(folder => async (client: IIMAPClient, touch?: () => void) => {
      try {
        const storedFolder = await this.storage.getFolderByPath(folder.path);

        // Skip unchanged check
        if (options.skipUnchanged && storedFolder && !await this.folderSyncer.hasChanges(client, storedFolder)) {
          this.syncState.completeFolder(folder.path);
          return;
        }

        // Sync — a per-folder syncMode overrides the global headers-only. `touch`
        // is the pool's stuck-eviction heartbeat: a big folder's flag/deletion
        // reconcile can hold this pooled connection past the 120s stuck timeout,
        // so thread it through so a progressing sync isn't reclaimed mid-run.
        const result = await this.folderSyncer.syncFolder(
          client,
          folder,
          this.storage,
          {
            fullSync: options.fullSync || false,
            maxMessages: options.maxMessages || 50,
            headersOnly: folderHeadersOnly(storedFolder, options.headersOnly !== false),
            flagsOnly: options.flagsOnly || false,
          },
          (processed, total) => {
            this.syncState.updateFolderProgress(folder.path, processed, total);
            this.emitProgress();
          },
          touch,
        );

        if (result.success) {
          this.noteCountMutation(result);
          this.syncState.completeFolder(folder.path);
        } else {
          this.noteFolderFailed(folder.path, result.error || new Error('Sync failed'));
        }
      } catch (error) {
        logger.error(`Parallel sync error for ${folderLogLabel(folder.path)}:`, errorDiagnostic(error));
        this.noteFolderFailed(folder.path, error as Error);
      }
    });

    // Execute in parallel, counting the folders that got a connection at all.
    let started = 0;
    await this.connectionPool.parallel(
      tasks.map((task) => (client: IIMAPClient, touch?: () => void) => { started++; return task(client, touch); }),
      concurrency,
    );
    // A folder the pool could open no connection for was not synced. Not told as
    // trouble: the planned pause after the server's connection limit (the next
    // tick syncs it, and mail still arrives live), and a pool closed meanwhile.
    const pool = this.connectionPool;
    if (started < tasks.length && pool?.isInitialized() && pool.remainingParkMs() === 0) this.syncMissedMail = true;

    // Recalculate folder counts from local DB — only when the pass actually
    // changed something (see syncAllSequential for the rationale).
    if (this.syncDidMutateCounts) {
      await this.storage.recalculateFolderCounts();
    }

    this.syncState.completeSync(true);
    this.emitProgress();

    logger.info('Parallel sync completed');

    // Process pending operations after parallel sync
    if (!this.operationQueue.isEmpty) {
      await this.operationQueue.processQueue();
    }

    // Queued ops run on the main client and move its SELECTed folder
    await this.reselectMonitoredFolder();
  }

  /**
   * Sync a single folder
   */
  private async syncFolder(folder: IMAPFolder, options: SyncEngineOptions): Promise<void> {
    const client = this.connectionManager.client;

    this.syncState.startFolder(folder.path);
    this.emitProgress();

    // Keep this folder's STORED counts moving while it syncs instead of only
    // once the whole loop finishes. See decideMidSyncRecount for why a frozen
    // badge over a growing list reads as a stalled download. Per-folder state,
    // not per-engine: `processed` restarts at 0 for every folder.
    let recountGate: MidSyncRecountGate = { lastProcessed: 0, lastRecountAt: Date.now() };
    let recountInFlight = false;

    try {
      const result = await this.folderSyncer.syncFolder(
        client,
        folder,
        this.storage,
        {
          fullSync: options.fullSync || false,
          maxMessages: options.maxMessages || 50,
          headersOnly: options.headersOnly !== false,
          flagsOnly: options.flagsOnly || false,
        },
        (processed, total) => {
          this.syncState.updateFolderProgress(folder.path, processed, total);
          const decision = decideMidSyncRecount({ processed, inFlight: recountInFlight }, recountGate, Date.now());
          recountGate = decision.gate;
          if (decision.recount) {
            // Fire-and-forget: the badge is cosmetic and refreshCountsForFolders
            // never throws, so a slow or failing recount must not hold up the
            // batch that triggered it. The renderer re-reads the folder list on
            // its own progress gate and picks up whatever this wrote.
            recountInFlight = true;
            void refreshCountsForFolders(this.storage, [folder.path], `mid-sync ${folderLogLabel(folder.path)}`)
              .finally(() => { recountInFlight = false; });
          }
          this.emitProgress();
        }
      );

      if (result.success) {
        this.noteCountMutation(result);
        this.syncState.completeFolder(folder.path);
      } else {
        this.noteFolderFailed(folder.path, result.error || new Error('Sync failed'));
      }
    } catch (error) {
      if (this.connectionManager.isConnectionError(error)) {
        this.syncState.setError(new Error('Connection lost during sync'));
        throw error;
      }
      this.noteFolderFailed(folder.path, error as Error);
    }
  }

  /**
   * A folder's sync failed as a whole: its new mail is still on the server, so
   * this sync left mail out. Not so for a folder the server refuses for good (one
   * that may not be read): another try changes nothing, and the account would
   * show "Sync issue" for ever. The Inbox counts either way.
   */
  private noteFolderFailed(path: string, error: Error): void {
    this.syncState.setFolderError(path, error);
    if (path.toUpperCase() === 'INBOX' || !isServerRefusal(error)) this.syncMissedMail = true;
  }

  /**
   * Flip the per-sync dirty flag when a folder result shows the emails table
   * actually changed. Mirrors the realtime flag-sync gate: only inserts, flag
   * updates or deletions can move a folder count — a skipped/no-op batch cannot.
   */
  private noteCountMutation(result: Partial<FolderSyncResult>): void {
    if (result.incomplete) this.syncMissedMail = true;
    if (
      (result.messagesInserted ?? 0) > 0 ||
      (result.flagsUpdated ?? 0) > 0 ||
      (result.deletedCount ?? 0) > 0
    ) {
      this.syncDidMutateCounts = true;
    }
  }

  // ========== Historical backfill (Phase 2) ==========

  /**
   * Fetch ONE bounded chunk of older mail for `folderPath`, paging downward by
   * UID (see FolderSyncer.backfillChunk). Driven by the background scheduler.
   *
   * YIELDS to live mail: bails while a foreground sync is running so backfill
   * never competes with new-mail processing. Prefers an ISOLATED pool connection
   * (leaves the primary's IDLE folder untouched); falls back to the primary
   * connection and re-selects the monitored folder afterwards. Returns null when
   * it couldn't run this tick (disconnected / syncing / error) so the scheduler
   * simply retries later.
   */
  /**
   * Repair Gmail folder membership for `folderPath` (labels only, no message
   * re-download). Mail synced from the All Mail superset before labels were
   * fetched is filed under All Mail alone, so it never appears in INBOX, Starred
   * or the user's own labels. Runs on the POOL so it can't contend with a
   * foreground sync. Returns null when it couldn't run.
   */
  async repairGmailLabels(folderPath: string): Promise<{ scanned: number; updated: number } | null> {
    if (!this.isConnected()) return null;
    const folder = await this.storage.getFolderByPath(folderPath);
    if (!folder) return null;
    try {
      if (this.connectionPool?.isInitialized()) {
        return await this.connectionPool.withConnection((client) =>
          this.messageProcessor.repairGmailLabels(client, folder, this.storage),
        );
      }
      if (this.isSyncing()) return null;   // share the primary socket politely
      return await this.onWatchingConnection((client) => this.messageProcessor.repairGmailLabels(client, folder, this.storage));
    } catch (error) {
      logger.warn(`[GmailLabels] repair of ${folderLogLabel(folderPath)} failed (isolated): ${failureCause(error)}`);
      return null;
    }
  }

  async backfillOlderChunk(
    folderPath: string,
  ): Promise<{ fetched: number; inserted: number; done: boolean } | null> {
    if (!this.isConnected()) return null;
    const folder = await this.storage.getFolderByPath(folderPath);
    if (!folder) return null;
    if (folder.backfillComplete) return { fetched: 0, inserted: 0, done: true };

    try {
      // Prefer the POOL: it isolates the backfill on its own socket so it runs even
      // while a foreground sync owns the primary + drives IDLE. Previously this method
      // bailed on engine-wide isSyncing() BEFORE this branch, so the pool routing was
      // dead code whenever a sync was in flight — and a constantly-syncing active
      // account never downloaded its history. Running on the pool (max 4; foreground
      // parallel caps at 2, leaving headroom) is what lets the full mailbox download.
      if (this.connectionPool?.isInitialized()) {
        const r = await this.connectionPool.withConnection((client) =>
          this.folderSyncer.backfillChunk(client, folder, this.storage),
        );
        return { fetched: r.fetched, inserted: r.inserted, done: r.done };
      }
      // No pool (e.g. background accounts): the backfill shares the single PRIMARY
      // socket, so it MUST yield to a foreground sync to avoid contending it.
      if (this.isSyncing()) return null;
      const r = await this.onWatchingConnection((client) => this.folderSyncer.backfillChunk(client, folder, this.storage));
      return { fetched: r.fetched, inserted: r.inserted, done: r.done };
    } catch (error) {
      if (this.connectionManager.isConnectionError(error)) {
        logger.warn(`Backfill ${folderLogLabel(folderPath)}: connection lost — will retry next tick`);
      } else {
        logger.warn(`Backfill ${folderLogLabel(folderPath)} failed: ${failureCause(error)}`);
      }
      return null;
    }
  }

  /**
   * Run the deferred FULL whole-folder deletion reconcile for `folderPath` (the
   * sweep Phase 1 skips on large mailboxes in the hot path). Background-only;
   * mirrors backfill's connection handling. Returns null when it couldn't run.
   */
  async reconcileFolderDeletionsFull(
    folderPath: string,
  ): Promise<{ updated: number; deleted: number } | null> {
    if (!this.isConnected()) return null;
    const folder = await this.storage.getFolderByPath(folderPath);
    if (!folder) return null;

    try {
      // Pool-isolated so it runs alongside a foreground sync (see backfillOlderChunk).
      if (this.connectionPool?.isInitialized()) {
        // Pass the pool's `touch` heartbeat through: on a big folder ([Gmail]/All
        // Mail) this whole-mailbox reconcile out-lasts the 120s stuck-eviction, so
        // without the heartbeat the pool reclaimed the connection mid-reconcile —
        // poisoning the socket and cascading into the connect-timeout back-off
        // storm. Mirrors doDrain below, which already threads touch.
        return await this.connectionPool.withConnection((client, touch) =>
          this.folderSyncer.reconcileDeletionsFull(client, folder, this.storage, touch),
        );
      }
      // No pool → shared primary socket → yield to a foreground sync.
      if (this.isSyncing()) return null;
      return await this.onWatchingConnection((client) => this.folderSyncer.reconcileDeletionsFull(client, folder, this.storage));
    } catch (error) {
      if (!this.connectionManager.isConnectionError(error)) {
        logger.warn(`Background deletion reconcile ${folderLogLabel(folderPath)} failed: ${failureCause(error)}`);
      }
      return null;
    }
  }

  /**
   * Fast, pool-isolated drain of a folder's MISSING messages — the server holds UIDs the
   * DB lacks (count-capped initial sync, mid-range holes the downward-only backfill can't
   * fill, failed inserts). Computes the exact missing set ONCE per call (server UIDs −
   * local UIDs − in-flight ops), then fetches up to DRAIN_MAX_PER_CALL of them header-only
   * in DRAIN_FETCH_BATCH sub-batches (so no single FETCH times out on a slow server) and
   * inserts. Running on the POOL means it downloads back-to-back at server speed, not
   * throttled by the foreground sync cadence — the scheduler calls it repeatedly until
   * `remaining` hits 0. Returns null when it can't run (disconnected / no pool + syncing).
   */
  async drainFolderChunk(
    folderPath: string,
    maxPerCall = DRAIN_MAX_PER_CALL,
  ): Promise<{ inserted: number; remaining: number; done: boolean } | null> {
    if (!this.isConnected()) return null;
    const folder = await this.storage.getFolderByPath(folderPath);
    if (!folder) return null;
    if (typeof this.storage.getEmailUidsInFolder !== 'function') return null;
    // Per UID space: after a re-key the same numbers are other messages.
    const triedKey = `${folderPath}|${folder.uidValidity ?? ''}`;

    const doDrain = async (client: IIMAPClient, touch?: () => void): Promise<{ inserted: number; remaining: number; done: boolean }> => {
      if (typeof client.fetchAllUIDs !== 'function') return { inserted: 0, remaining: 0, done: true };
      const serverUids = await withFolderSelected(client, folderPath, async () =>
        (await this.folderSyncer.noteUidSpace(client, folderPath, this.storage) ? null : client.fetchAllUIDs!(folderPath)));
      // Numbered anew: every message is to be read again, by the next call, which knows the new numbering.
      if (!serverUids) return { inserted: 0, remaining: 1, done: false };
      if (serverUids.length === 0) return { inserted: 0, remaining: 0, done: true };
      const localRows = await this.storage.getEmailUidsInFolder!(folder.id);
      const localSet = new Set(localRows.map((r) => r.uid));
      const pending = await this.operationQueue.getPendingUids(folderPath).catch(() => new Set<number>());
      const missing = serverUids
        .filter((u) => !localSet.has(u) && !pending.has(u))
        .sort((a, b) => a - b); // OLDEST missing first — the foreground addition-reconcile
                                // takes newest-first, so the two streams work opposite ends
                                // of the gap with no overlap (≈2× combined throughput).
      if (missing.length === 0) { this.drainTriedUids.delete(triedKey); return { inserted: 0, remaining: 0, done: true }; }

      // Tag-aware convergence (crucial for Gmail): a message can belong to a folder by
      // TAG without its primary folder_id being this folder — Gmail's "All Mail" superset
      // holds messages already stored under INBOX/labels, so they look folder_id-"missing"
      // but are already downloaded. Fetching them just re-links and never reduces the
      // folder_id gap. Gate the DECISION on the tag-based count (what the view shows):
      // when the folder is fully covered by tags, there's genuinely nothing to download.
      const serverExists = serverUids.length;
      let genuinelyMissing = missing.length;
      if (typeof this.storage.countEmailsWithFolderTag === 'function') {
        const tagCount = await this.storage.countEmailsWithFolderTag(folderPath).catch(() => null);
        if (typeof tagCount === 'number') {
          // Rows filed here without a server UID count as present by their tag,
          // and still need their number (see the addition reconcile).
          const uidless = await rowsWithoutUid(this.storage, folder.id, localSet.size);
          // A label's tag is on mail of other folders too: every UID without a row
          // here is looked at once (see the addition reconcile).
          const byTag = client.supportsGmailLabels?.() || !await isLabelTag(this.storage, folderPath);
          genuinelyMissing = byTag ? Math.max(0, serverExists - tagCount, Math.min(uidless, missing.length)) : missing.length;
        }
      }
      if (genuinelyMissing === 0) { this.drainTriedUids.delete(triedKey); return { inserted: 0, remaining: 0, done: true }; }

      // Exclude UIDs already fetched this session that made no folder_id progress
      // (present-elsewhere no-ops). Without this the oldest-first drain re-fetched
      // the SAME 300 no-ops every call, and — because it counted those relinks as
      // "progress" — computed remaining=0 and marked the folder `done`, skipping it
      // for the whole session while genuinely-missing newer holes never downloaded.
      const tried = this.drainTriedUids.get(triedKey) ?? new Set<number>();
      const drainable = missing.filter((u) => !tried.has(u));
      if (drainable.length === 0) {
        // Every candidate tried this session; the residual gap is present-elsewhere
        // or unresolvable here — the always-on full reconcile is the backstop. Done.
        return { inserted: 0, remaining: 0, done: true };
      }

      const toFetch = drainable.slice(0, maxPerCall);
      let inserted = 0;
      const accounted = new Set<number>();
      const pace = fetchPaceFor(this.drainPaces, folderPath, DRAIN_FETCH_BATCH);
      const bounds = { min: DRAIN_MIN_FETCH_BATCH, max: DRAIN_FETCH_BATCH };
      const callStarted = Date.now();
      for (let i = 0; i < toFetch.length;) {
        // Checked before every batch but the first, so a call always attempts
        // something; the UIDs it did not reach stay untried and count as remaining.
        if (i > 0 && Date.now() - callStarted >= DRAIN_CALL_BUDGET_MS) break;
        const size = Math.max(bounds.min, Math.min(bounds.max, Math.round(pace.size)));
        const sub = toFetch.slice(i, i + size);
        const started = Date.now();
        // Re-asserted per batch rather than held across the whole loop: each
        // FETCH is its own critical section, so the processBatch/storage work
        // between batches doesn't keep the primary's mailbox pinned away from
        // the IDLE folder for the length of a drain.
        let fetched: IMAPMessage[];
        try {
          fetched = await withFolderSelected(client, folderPath, () => client.fetchMessagesByUID(sub, {
            fetchHeaders: true,
            fetchBody: false,          // header-only; bodies fetch lazily on open
            fetchBodyStructure: true,
          }));
        } catch (error) {
          // Ask for less next time, whatever happens to this call. One line per
          // failure (not per message): a drain that silently returned null on
          // every tick is how an INBOX stayed days behind with nothing logged.
          pace.size = fetchSizeAfterFailure(size, bounds.min);
          logger.warn(`Drain ${folderLogLabel(folderPath)}: a fetch of ${sub.length} header(s) failed (${failureCause(error)}); next batch ${pace.size}`);
          // Batches already stored this call are real progress: report them
          // (the unfetched UIDs stay untried and count as remaining) instead of
          // throwing the whole call away.
          if (i === 0) throw error;
          break;
        }
        pace.size = nextFetchSize(size, Date.now() - started, bounds);
        i += sub.length;
        if (fetched.length > 0) {
          const r = await this.messageProcessor.processBatch(fetched, folder, this.storage, undefined, { quiet: true, client });
          inserted += r.inserted;
          // Mark tried ONLY the UIDs the server RETURNED and we ACCOUNTED FOR
          // (stored/matched/permanently-unprocessable) — never a transiently-errored
          // one. A requested UID the server DROPPED isn't in `fetched` at all, so it
          // stays untried and gets retried. Mirrors the addition-reconcile.
          const errored = new Set(r.erroredUids);
          for (const m of fetched) if (!errored.has(m.uid)) { accounted.add(m.uid); tried.add(m.uid); }
        }
        touch?.(); // progress heartbeat — keep stuck-eviction from reclaiming this connection mid-drain
      }
      if (tried.size > DRAIN_TRIED_CAP) tried.clear();
      this.drainTriedUids.set(triedKey, tried);

      // remaining = UNtried candidates left + any requested UID this call that was
      // NOT accounted for (server dropped it from a partial response, or it errored
      // transiently). `done` only when remaining is truly 0 — so a dropped/errored
      // UID keeps the drain coming back for it instead of being stranded, and a
      // batch of already-present no-ops never fakes completion. Newly-inserted UIDs
      // leave `missing` on the next call (they become primary here).
      const droppedThisCall = toFetch.length - accounted.size;
      const remaining = (drainable.length - toFetch.length) + droppedThisCall;
      return { inserted, remaining, done: remaining === 0 };
    };

    try {
      let result: { inserted: number; remaining: number; done: boolean };
      if (this.connectionPool?.isInitialized()) {
        result = await this.connectionPool.withConnection(doDrain);
      } else {
        // No pool → shared primary socket → yield to a foreground sync.
        if (this.isSyncing()) return null;
        result = await this.onWatchingConnection((client) => doDrain(client));
      }
      if (result.inserted > 0) {
        try { await this.storage.recalculateFolderCounts([folderPath]); } catch { /* recount best-effort */ }
        logger.info(`Drain ${folderLogLabel(folderPath)}: +${result.inserted} downloaded (${result.remaining} still missing)`);
      }
      return result;
    } catch (error) {
      if (!this.connectionManager.isConnectionError(error)) {
        logger.warn(`Drain ${folderLogLabel(folderPath)} failed: ${failureCause(error)}`);
      }
      return null;
    }
  }

  /**
   * The mail the server put into a folder since somebody last asked: the UIDs
   * from `fromUid` up to `uidNext`, headers only, {@link DRAIN_FETCH_BATCH} of
   * them per call. For the folder check, which finds it by the folder's UIDNEXT,
   * so one FETCH does: no list of the folder's mail, no flags, no deletions.
   *
   * Quiet, like the drain: it was filed there on another device or by a rule on
   * the server. It did not come into the Inbox, so there is no notification.
   *
   * `stored`: the messages that are new here, or new in this folder. `nextUid`:
   * where the next call goes on. Null when nothing could be asked.
   */
  async fetchNewMail(folderPath: string, fromUid: number, uidNext: number): Promise<{ stored: number; nextUid: number } | null> {
    if (!this.isConnected()) return null;
    const folder = await this.storage.getFolderByPath(folderPath);
    // Without a pool there is one connection, and a sync that runs has it.
    if (!folder || (!this.connectionPool?.isInitialized() && this.isSyncing())) return null;
    const upTo = Math.min(uidNext, fromUid + DRAIN_FETCH_BATCH);
    const done = await this.onSpareConnection(async (client) => {
      if (typeof client.fetchMessagesByUidRange !== 'function') return null;
      const messages = await withFolderSelected(client, folderPath, async () =>
        // Numbered anew: these UIDs are other mail now, and the next check asks again.
        (await this.folderSyncer.noteUidSpace(client, folderPath, this.storage) ? null
          : client.fetchMessagesByUidRange!(fromUid, upTo - 1, { fetchHeaders: true, fetchBody: false, fetchBodyStructure: true })));
      if (!messages) return null;
      const fresh = messages.filter((message) => message.uid >= fromUid && message.uid < upTo);
      const result = await this.messageProcessor.processBatch(fresh, folder, this.storage, undefined, { quiet: true, client });
      // One that failed for the moment is asked for again.
      return { stored: result.inserted + result.updated, nextUid: Math.min(upTo, ...result.erroredUids) };
    });
    if (done && done.stored > 0) {
      try { await this.storage.recalculateFolderCounts([folderPath]); } catch { /* recount best-effort */ }
      logger.info(`Folder check ${folderLogLabel(folderPath)}: ${done.stored} new message(s)`);
    }
    return done;
  }

  /**
   * Server-side search — the escalation path behind the renderer's local-first
   * search. Runs an IMAP UID SEARCH in `folderPath`, then downloads (header-only)
   * the newest matches the local DB is MISSING, so the ordinary local search then
   * surfaces them. Returns a summary so the UI can say what it found.
   *
   * Deliberately reuses the drain's fetch→processBatch→recount path: message
   * mapping, persistence and FTS indexing are never re-implemented, and a re-run
   * is idempotent because processBatch upserts by message identity. Bounded on
   * purpose — at most `maxFetch` of the newest missing UIDs per call, fetched in
   * DRAIN_FETCH_BATCH sub-batches — so a query matching thousands of old mails
   * can't stall the event loop or hammer a slow server. Returns null when it
   * can't run (disconnected / no folder / no pool while a sync holds the socket).
   * `withUids` also returns the newest matching UIDs (at most `maxFetch`, already
   * local or not), for a caller that needs to know WHICH messages matched.
   */
  async serverSearch(
    folderPath: string,
    criteria: SearchCriteria,
    options: { maxFetch?: number; withUids?: boolean } = {},
  ): Promise<{ matched: number; alreadyLocal: number; inserted: number; uids?: number[] } | null> {
    if (!this.isConnected()) return null;
    const folder = await this.storage.getFolderByPath(folderPath);
    if (!folder) return null;

    const maxFetch = Math.max(1, options.maxFetch ?? SERVER_SEARCH_MAX_FETCH);

    const doSearch = async (
      client: IIMAPClient,
      touch?: () => void,
    ): Promise<{ matched: number; alreadyLocal: number; inserted: number; uids?: number[] }> => {
      const matchedUids = await withFolderSelected(client, folderPath, async () => {
        await this.folderSyncer.noteUidSpace(client, folderPath, this.storage);
        return client.search(criteria);
      });
      const newest = options.withUids
        ? { uids: [...matchedUids].sort((first, second) => second - first).slice(0, maxFetch) } : {};
      if (matchedUids.length === 0) return { matched: 0, alreadyLocal: 0, inserted: 0, ...newest };

      // UIDs the DB already holds are already searchable locally — never re-fetch
      // them; count them only so the UI can distinguish "found new mail" from
      // "everything matching was already here".
      let localSet = new Set<number>();
      if (typeof this.storage.getEmailUidsInFolder === 'function') {
        const localRows = await this.storage.getEmailUidsInFolder(folder.id).catch(() => []);
        localSet = new Set(localRows.map((r) => r.uid));
      }
      const alreadyLocal = matchedUids.filter((u) => localSet.has(u)).length;

      // Newest first (highest UID = the mail a user is most likely hunting for),
      // capped so a huge match set stays bounded.
      const missing = matchedUids
        .filter((u) => !localSet.has(u))
        .sort((first, second) => second - first)
        .slice(0, maxFetch);
      if (missing.length === 0) return { matched: matchedUids.length, alreadyLocal, inserted: 0, ...newest };

      let inserted = 0;
      for (let i = 0; i < missing.length; i += DRAIN_FETCH_BATCH) {
        const sub = missing.slice(i, i + DRAIN_FETCH_BATCH);
        // Re-asserted per batch (processBatch between batches is storage work
        // that must not pin the mailbox): these UIDs came from the SEARCH above
        // and mean something else entirely in any other folder.
        const fetched = await withFolderSelected(client, folderPath, () =>
          client.fetchMessagesByUID(sub, {
            fetchHeaders: true,
            fetchBody: false,          // header-only; bodies fetch lazily on open
            fetchBodyStructure: true,
          }));
        if (fetched.length > 0) {
          const result = await this.messageProcessor.processBatch(fetched, folder, this.storage, undefined, { quiet: true, client });
          inserted += result.inserted;
        }
        touch?.(); // heartbeat — keep stuck-eviction from reclaiming the connection mid-search
      }
      return { matched: matchedUids.length, alreadyLocal, inserted, ...newest };
    };

    try {
      let result: { matched: number; alreadyLocal: number; inserted: number; uids?: number[] };
      if (this.connectionPool?.isInitialized()) {
        result = await this.connectionPool.withConnection(doSearch);
      } else {
        // No pool → shared primary socket → yield to a foreground sync.
        if (this.isSyncing()) return null;
        result = await this.onWatchingConnection((client) => doSearch(client));
      }
      if (result.inserted > 0) {
        try { await this.storage.recalculateFolderCounts([folderPath]); } catch { /* recount best-effort */ }
        logger.info(`Server search ${folderLogLabel(folderPath)}: matched ${result.matched}, +${result.inserted} downloaded`);
      }
      return result;
    } catch (error) {
      if (!this.connectionManager.isConnectionError(error)) {
        logger.warn(`Server search ${folderLogLabel(folderPath)} failed: ${failureCause(error)}`);
      }
      return null;
    }
  }

  /** Bring one message the server has in `folderPath` here, so its list shows it again. */
  private async downloadMessage(folderPath: string, messageId: string): Promise<void> {
    const found = await this.serverSearch(folderPath, { header: [{ name: 'Message-ID', value: messageIdSearchValue(originalMessageId(messageId)) }] }, { maxFetch: 5 });
    if (found && found.inserted > 0) this.syncState.emitFolderChanged(folderPath);
  }

  /**
   * Header-only classify: of `uids` in `folderPath`, return the subset that are
   * bulk/list mail (List-Id / List-Unsubscribe / Precedence — computed at fetch by
   * the client's detectBulk). Powers the one-time bulk backfill that tags already-
   * stored mail so threading treats old and new mail identically. Runs ONLY on a
   * pool connection (isolated — no IDLE/selection race); when no pool is available
   * it returns empty so the caller retries later. Header-only, far cheaper than a
   * body fetch.
   */
  async classifyBulkUids(folderPath: string, uids: number[]): Promise<Set<number>> {
    const bulk = new Set<number>();
    if (!this.isConnected() || uids.length === 0) return bulk;
    if (!this.connectionPool?.isInitialized()) return bulk; // pool-only for safety
    const doFetch = async (client: IIMAPClient): Promise<Set<number>> => {
      const msgs = await withFolderSelected(client, folderPath, () => client.fetchMessagesByUID(uids, {
        fetchHeaders: true,
        fetchBody: false,
        fetchBodyStructure: false,
      }));
      const set = new Set<number>();
      for (const m of msgs) if (m.isBulk && typeof m.uid === 'number') set.add(m.uid);
      return set;
    };
    try {
      return await this.connectionPool.withConnection(doFetch);
    } catch (error) {
      if (!this.connectionManager.isConnectionError(error)) {
        logger.warn(`[BulkBackfill] classify ${folderLogLabel(folderPath)} failed: ${failureCause(error)}`);
      }
      return bulk;
    }
  }

  /**
   * Re-fetch the HEADERS of a set of UIDs in one folder — no body.
   *
   * Powers the header backfill. Two columns depend on it and both were added
   * after mail had already been synced: `auth_status` (a message with none
   * reads "Unverified" whatever the server actually recorded) and the spam
   * filter's `spam_score`. One fetch answers both, because a headers-only
   * FETCH already returns the envelope, the raw header block and INTERNALDATE
   * — every input `headerStage` needs. A few hundred bytes per message.
   *
   * Returns the whole message rather than one extracted field precisely so a
   * third column added later costs no new round-trip and no new method.
   * `bodyStructure` adds the MIME structure, for the one-time check for files
   * that older builds never listed (stored-body-recheck.ts).
   *
   * Same isolation rules as classifyBulkUids: runs ONLY on a pool connection
   * (no IDLE/selection race with the primary), and returns an empty map when no
   * pool is available so the caller simply retries later.
   *
   * With `throwOnFailure` an empty map means only that the server has none of
   * these messages. No connection, a timeout or "not now" throws a deferred
   * error (`isDeferredFetchError`); the server's refusal throws as it came.
   *
   * @returns uid → the fetched message. A uid ABSENT from the map was not
   *   returned by the server this time (connection trouble, or expunged) and
   *   must stay NULL for the next pass. A uid PRESENT whose `authHeaders` is
   *   undefined is a real answer: the server recorded no verdict.
   */
  async fetchHeaderMessages(folderPath: string, uids: number[], options: { bodyStructure?: boolean; throwOnFailure?: boolean } = {}): Promise<Map<number, IMAPMessage>> {
    const out = new Map<number, IMAPMessage>();
    if (uids.length === 0) return out;
    if (!this.isConnected() || !this.connectionPool?.isInitialized()) { // pool-only for safety
      if (options.throwOnFailure) throw createDeferredFetchError('no pooled connection');
      return out;
    }
    const doFetch = async (client: IIMAPClient): Promise<Map<number, IMAPMessage>> => {
      const msgs = await withFolderSelected(client, folderPath, () => client.fetchMessagesByUID(uids, {
        fetchHeaders: true,
        fetchBody: false,
        fetchBodyStructure: options.bodyStructure === true,
      }));
      const map = new Map<number, IMAPMessage>();
      for (const m of msgs) if (typeof m.uid === 'number') map.set(m.uid, m);
      return map;
    };
    try {
      return await this.connectionPool.withConnection(doFetch);
    } catch (error) {
      if (options.throwOnFailure) throw isServerRefusal(error) ? error : createDeferredFetchError(failureCause(error));
      if (!this.connectionManager.isConnectionError(error)) {
        logger.warn(`[HeaderBackfill] fetch ${folderLogLabel(folderPath)} failed: ${failureCause(error)}`);
      }
      return out;
    }
  }

  // ========== Real-time ==========

  /**
   * Start real-time monitoring
   */
  async startRealTime(folderPath: string = 'INBOX'): Promise<RealtimeMode> {
    // Wait for the connection to be usable before starting monitoring. At cold
    // start this is often called while connect() is still handshaking, and
    // issuing IDLE mid-handshake throws "Connection not available", dropping
    // realtime to 'none' with no reliable re-arm. Waiting lets the first start
    // succeed, so IDLE comes up on launch (and re-arms on later reconnects).
    if (!this.connectionManager.isConnected()) {
      const ready = await this.connectionManager.waitUntilConnected();
      if (!ready) {
        logger.warn('Realtime: connection not ready — monitoring not started');
        return 'none';
      }
    }
    return this.realtimeManager.start(folderPath);
  }

  /**
   * Stop real-time monitoring
   */
  async stopRealTime(): Promise<void> {
    await this.realtimeManager.stop();
  }

  /**
   * Lightweight per-folder STATUS (UNSEEN/UIDNEXT/…) — a count query, NOT a
   * message download. Used by the multi-account background sweep to detect unread
   * in non-inbox folders (skip-inbox filters/labels) without a full sync.
   */
  async getFolderStatus(folderPath: string): Promise<{ uidNext: number; messages: number; uidValidity: number; unseen: number; highestModseq?: number }> {
    return this.connectionManager.client.getFolderStatus(folderPath);
  }

  /**
   * Check if real-time is active
   */
  isRealTimeActive(): boolean {
    return this.realtimeManager.isActive();
  }

  /**
   * Get real-time mode
   */
  getRealTimeMode(): RealtimeMode {
    return this.realtimeManager.getMode();
  }

  /**
   * Re-select the realtime-monitored folder on the main client. Folder
   * operations (sequential sync, flag refresh, queued ops) leave the
   * connection SELECTed on the last folder they touched, which silently
   * breaks IDLE monitoring — IDLE only watches the selected mailbox.
   */
  private async reselectMonitoredFolder(): Promise<void> {
    const folder = this.realtimeManager.getMonitoredFolder();
    if (!folder || this.realtimeManager.getMode() !== 'idle') return;
    if (!this.connectionManager.isConnected()) return;
    const { client } = this.connectionManager;
    // Still open: a SELECT would only put off the next IDLE.
    if (client.getCurrentMailboxState?.()?.path === folder) return;
    try {
      await client.selectFolder(folder);
      // What came while another folder was open is not announced any more.
      void this.realtimeManager.noticeUnannouncedMail();
    } catch (err) {
      logger.debug('Re-select of monitored folder failed (ignored):', errorDiagnostic(err));
    }
  }

  /**
   * Run `work` on the PRIMARY connection, the one that waits for new mail, and
   * put it back on the folder it watches, whatever came of the work. The server
   * announces only what arrives in the folder that is open: left in another one,
   * the account says "Live" while its new mail stays unseen. Every job that uses
   * this connection for want of a pool goes through here; the operation queue, which
   * moves mail over it even where there is one, says so itself (`onConnectionFree`).
   */
  private async onWatchingConnection<T>(work: (client: IIMAPClient) => Promise<T>): Promise<T> {
    try {
      return await work(this.connectionManager.client);
    } finally {
      await this.reselectMonitoredFolder();
    }
  }

  /** Run `work` on a connection of the pool, or on the watching one where there is no pool. */
  onSpareConnection<T>(work: (client: IIMAPClient) => Promise<T>): Promise<T> {
    return this.connectionPool?.isInitialized()
      ? this.connectionPool.withConnection((client) => work(client))
      : this.onWatchingConnection(work);
  }

  /**
   * Handle realtime event
   */
  private handleRealtimeEvent(event: RealtimeEvent): void {
    switch (event.type) {
      case 'new':
        if (event.emailId) {
          this.syncState.emitNewEmail(event.emailId, event.folderPath);
        }
        break;
      case 'flagsChanged':
        if (event.emailId && event.flags) {
          this.syncState.emitEmailUpdated(event.emailId, event.folderPath, ['flags']);
        }
        break;
      case 'deleted':
        if (event.emailId) {
          this.syncState.emitEmailDeleted(event.emailId, event.folderPath);
        }
        break;
    }
  }

  // ========== Email Operations ==========

  /**
   * Re-arm all dead-lettered ('failed') IMAP operations and drain the queue.
   * Returns how many were re-armed. Used by the failure-surface retry action.
   */
  async retryFailedOperations(): Promise<number> {
    const count = await this.operationQueue.retryFailed();
    if (count > 0 && this.isConnected() && !this.operationQueue.isEmpty) {
      await this.operationQueue.processQueue();
    }
    return count;
  }

  /**
   * Re-arm a single dead-lettered operation and drain. Returns false if the id
   * was no longer among the failed operations.
   */
  async retryFailedOperation(id: number): Promise<boolean> {
    const ok = await this.operationQueue.retryFailedOne(id);
    if (ok && this.isConnected() && !this.operationQueue.isEmpty) {
      await this.operationQueue.processQueue();
    }
    return ok;
  }

  /**
   * Discard failed actions, all or the one with this id, and show their messages
   * as the server has them ({@link OperationQueue.discardFailed}). Answers how
   * many were discarded.
   */
  async discardFailedOperations(id?: number): Promise<number> {
    return this.operationQueue.discardFailed(id);
  }

  /**
   * Mark as read (with boolean toggle for compatibility)
   */
  async markAsRead(folderPath: string, uid: number, read: boolean = true, emailId?: string): Promise<OperationResult> {
    if (read) {
      return this.operationQueue.markAsRead(folderPath, uid, emailId);
    } else {
      return this.operationQueue.markAsUnread(folderPath, uid, emailId);
    }
  }

  /**
   * Mark as unread
   */
  async markAsUnread(folderPath: string, uid: number): Promise<OperationResult> {
    return this.operationQueue.markAsUnread(folderPath, uid);
  }

  /**
   * Mark as starred (with boolean toggle for compatibility)
   */
  async markAsStarred(folderPath: string, uid: number, starred: boolean = true, emailId?: string): Promise<OperationResult> {
    if (starred) {
      return this.operationQueue.star(folderPath, uid, emailId);
    } else {
      return this.operationQueue.unstar(folderPath, uid, emailId);
    }
  }

  private isGmailAccount(host: string): boolean {
    return detectProvider(host) === 'gmail' || !!this.connectionManager.client.supportsGmailLabels?.();
  }

  /**
   * Whether this account's server can keep a category chosen by hand on the
   * message itself. An ordinary IMAP server cannot (only a copy in a folder),
   * so the choice stays on this computer there. Before the first connection of
   * a run (offline, a sign-in that waits) the server is the one `saved` for the
   * account. False only when that is known: with neither it answers true and is
   * refused below.
   */
  serverKeepsCategories(saved?: SavedMailServer | null): boolean {
    const host = this.connectionManager.imapConfig?.host || saved?.host;
    return !host || isSarvHost(host) || this.isGmailAccount(host);
  }

  /** The mark a sent reply or forward leaves on the message it is about ({@link OperationQueue.markAnswered}). */
  async markAnswered(folderPath: string, uid: number, how: 'replied' | 'forwarded'): Promise<OperationResult> {
    return this.operationQueue.markAnswered(folderPath, uid, how);
  }

  /**
   * Capability preflight only; no token resolution or network request. A change
   * made before the first connection waits in the queue for it.
   */
  assertManualCategorySync(slug: string, saved?: SavedMailServer | null): void {
    if (slug === 'important') return;
    const config = this.connectionManager.imapConfig;
    const host = config?.host || saved?.host;
    if (!host) throw new IMAPError('Connect this email account before changing server categories', 'ACCOUNT_NOT_CONNECTED');
    if (this.isGmailAccount(host)) {
      const signsInWithGoogle = config ? config.authMethod === 'oauth2' && !!config.resolveBearer : saved?.authMethod === 'oauth2';
      if (!signsInWithGoogle) throw new UserFacingError(GMAIL_CATEGORIES_NEED_GOOGLE_MESSAGE, { code: 'GMAIL_CATEGORY_OAUTH_REQUIRED' });
      return;
    }
    if (!isSarvHost(host)) throw new IMAPError('This server cannot sync category changes in place', 'CATEGORY_SYNC_NOT_SUPPORTED');
  }

  /** Persist one complete manual selection before any server category mutation. */
  async setCategorySelection(folderPath: string, uid: number,
    data: Parameters<OperationQueue['setCategorySelection']>[2], saved?: SavedMailServer | null): Promise<OperationResult> {
    for (const category of [...data.apply, ...data.remove]) this.assertManualCategorySync(category.slug, saved);
    return this.operationQueue.setCategorySelection(folderPath, uid, data);
  }

  /** Mirror the full category selection through the durable server queue. */
  async applyCategoryLabels(folderPath: string, uid: number,
    data: Parameters<OperationQueue['applyCategoryLabels']>[2]): Promise<OperationResult> {
    return this.operationQueue.applyCategoryLabels(folderPath, uid, data);
  }

  async removeCategoryLabels(folderPath: string, uid: number,
    data: Parameters<OperationQueue['removeCategoryLabels']>[2]): Promise<OperationResult> {
    return this.operationQueue.removeCategoryLabels(folderPath, uid, data);
  }

  /** Synchronise the independent Important flag through the durable offline queue. */
  async markImportant(folderPath: string, uid: number, important: boolean = true): Promise<OperationResult> {
    return this.operationQueue.markImportant(folderPath, uid, important);
  }

  /**
   * Star email
   */
  async star(folderPath: string, uid: number): Promise<OperationResult> {
    return this.operationQueue.star(folderPath, uid);
  }

  /**
   * Unstar email
   */
  async unstar(folderPath: string, uid: number): Promise<OperationResult> {
    return this.operationQueue.unstar(folderPath, uid);
  }

  /**
   * Move to folder
   */
  async move(sourcePath: string, uid: number, destPath: string, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.move(sourcePath, uid, destPath, emailId, hooks);
  }

  /**
   * Copy to folder (source copy stays; message ends up in BOTH folders).
   */
  async copy(sourcePath: string, uid: number, destPath: string, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.copy(sourcePath, uid, destPath, emailId, hooks);
  }

  /** Bulk copy many UIDs to a destination folder in one IMAP COPY. */
  async bulkCopy(sourcePath: string, uids: number[], destPath: string, emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkCopy(sourcePath, uids, destPath, emailIds, hooks);
  }

  /**
   * Move to trash
   */
  async moveToTrash(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.moveToTrash(folderPath, uid, emailId, hooks);
  }

  /**
   * Move to spam
   */
  async moveToSpam(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.moveToSpam(folderPath, uid, emailId, hooks);
  }

  /**
   * Archive
   */
  async archive(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.archive(folderPath, uid, emailId, hooks);
  }

  /**
   * Delete permanently
   */
  async deleteEmail(folderPath: string, uid: number, messageId?: string): Promise<OperationResult> {
    return this.operationQueue.delete(folderPath, uid, messageId);
  }

  // ========== Bulk Operations ==========

  async bulkMarkAsRead(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkMarkAsRead(folderPath, uids, emailIds, hooks);
  }

  async bulkMarkAsUnread(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkMarkAsUnread(folderPath, uids, emailIds, hooks);
  }

  async bulkStar(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkStar(folderPath, uids, emailIds, hooks);
  }

  async bulkUnstar(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkUnstar(folderPath, uids, emailIds, hooks);
  }

  async bulkMoveToTrash(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkMoveToTrash(folderPath, uids, emailIds, hooks);
  }

  async bulkMoveToSpam(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkMoveToSpam(folderPath, uids, emailIds, hooks);
  }

  async bulkMove(sourcePath: string, uids: number[], destPath: string, emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkMove(sourcePath, uids, destPath, emailIds, hooks);
  }

  async bulkArchive(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkArchive(folderPath, uids, emailIds, hooks);
  }

  async bulkDelete(folderPath: string, uids: number[], emailIds?: string[], hooks?: ActionHooks): Promise<OperationResult> {
    return this.operationQueue.bulkDelete(folderPath, uids, emailIds, hooks);
  }

  // ========== Body Fetching ==========

  /**
   * Fetch email body on-demand
   */
  async fetchBody(
    emailId: string,
    folderPath: string,
    uid: number,
    opts?: { onStart?: () => void }
  ): Promise<FetchedBody | null> {
    // Skip emails that have failed too many times (e.g. persistent timeout).
    // DEFERRED, not a verdict: these strikes were counted for timeouts and
    // connection errors, which say nothing about whether the message exists.
    // Resolving null here told the scheduler "the server has no such message"
    // and got good mail tagged `|nobody|`. The ledger entry expires
    // (BODY_FETCH_FAILURE_TTL_MS), so the skip is a cool-down, not a blacklist.
    const failures = this.bodyFetchFailures.get(emailId) || 0;
    if (failures >= this.MAX_BODY_FETCH_RETRIES) {
      logger.warn(`Body fetch skipped for ${emailId} — failed ${failures} times previously, cooling down`);
      throw createDeferredFetchError(`${failures} prior failures`);
    }

    // Folder can't be SELECTed on this server (e.g. an unsubscribed [Gmail]/*
    // duplicate) — don't queue, it would just fail and churn connections. Also
    // DEFERRED: a `NO SELECT` is very often the server being busy, and this is
    // FOLDER-level, so resolving null marked every email in it un-fetchable.
    if (this.unselectableFolders.has(folderPath)) {
      throw createDeferredFetchError(`folder "${folderLogLabel(folderPath)}" would not open`);
    }

    // Auth-paused: credentials known bad. Don't queue — surface the
    // failure immediately so the caller / UI can show an auth banner
    // rather than spin forever waiting on a queue that will never run.
    if (this.authPaused) {
      const err = new Error('IMAP authentication failed — please re-enter your account credentials');
      (err as Error & { code?: string }).code = 'AUTH_PAUSED';
      throw err;
    }

    // Check for existing request — add listener so all callers get notified.
    // O(1) via the dedup index (mirrors the queue array).
    const existing = this.bodyFetchQueueIndex.get(emailId);
    if (existing) {
      return new Promise((resolve, reject) => {
        existing.listeners.push({ resolve, reject });
        // This caller is waiting on the SAME queued item, so it must be told
        // when that item starts too — otherwise a coalesced request keeps the
        // enqueue-time deadline the coalescing was supposed to spare it.
        if (opts?.onStart) existing.onStart.push(opts.onStart);
      });
    }

    // Enforce queue limit — drop from back (least recently added) to make room
    while (this.bodyFetchQueue.length >= this.MAX_BODY_FETCH_QUEUE) {
      const dropped = this.bodyFetchQueue.pop();
      if (dropped) {
        this.unindexBodyFetch(dropped);
        for (const l of dropped.listeners) l.reject(createQueueFullError());
        dropped.listeners.length = 0;
      }
    }

    return new Promise((resolve, reject) => {
      // Add to front of queue so user-initiated fetches get priority
      const item: BodyFetchItem = {
        emailId,
        folderPath,
        uid,
        listeners: [{ resolve, reject }],
        onStart: opts?.onStart ? [opts.onStart] : [],
      };
      this.bodyFetchQueue.unshift(item);
      this.indexBodyFetch(item);
      this.processBodyFetchQueue();
    });
  }

  /**
   * Process body fetch queue — fetches multiple bodies in parallel using pool connections
   */
  /**
   * Schedule a single deferred restart of the body-fetch drain after `delayMs`.
   * Shared by the throttle/quota back-off and the connection-cap park so both
   * back-off paths coalesce to ONE pending resume (a second call while a timer is
   * already armed is a no-op — the queue is drained once when it fires).
   */
  private scheduleBodyFetchResume(delayMs: number): void {
    if (this.bodyFetchResumeTimer) return;
    this.bodyFetchResumeTimer = setTimeout(() => {
      this.bodyFetchResumeTimer = null;
      this.processBodyFetchQueue();
    }, delayMs);
  }

  private async processBodyFetchQueue(): Promise<void> {
    if (this.bodyFetchInProgress || this.bodyFetchStopped) return;
    // Parked on the shared connection-cap back-off: draining now only refuses
    // every item against the closed gate (the log flood + wasted retry budget we
    // saw once the connect-timeout park started engaging). Skip SILENTLY — no
    // per-call log, so a burst of new requestBodyFetch() calls during the window
    // can't re-flood it. The resume timer restarts the drain when the window ends;
    // this live check also lets a new request resume the instant the gate reopens
    // (e.g. a successful connect on another path cleared the park early).
    if ((this.connectionPool?.remainingParkMs() ?? 0) > 0) return;

    // Disconnected: the reconnect handler resumes the queue (it fires the resume
    // path on 'connected'), so pause here. Log only on the TRANSITION into the
    // waiting state — not on every re-entry — or a re-requesting pipeline floods
    // the log with identical lines while the socket is down.
    if (!this.isConnected()) {
      if (!this.bodyFetchWaitingForReconnect) {
        this.bodyFetchWaitingForReconnect = true;
        logger.info(`Body fetch queue paused (${this.bodyFetchQueue.length} pending) - waiting for reconnect`);
      }
      return;
    }
    // Connected again — clear the latch so the next disconnect logs once more.
    this.bodyFetchWaitingForReconnect = false;

    this.bodyFetchInProgress = true;
    // Use up to 4 concurrent fetches when pool is available, otherwise 1
    const concurrency = this.connectionPool?.isInitialized() ? 4 : 1;

    try {
      while (this.bodyFetchQueue.length > 0) {
        // A disconnect can also land MID-drain (between batches). Stop silently —
        // the top-of-function latch already logged this episode, and the reconnect
        // handler will resume — so we don't re-log per batch.
        if (!this.isConnected()) {
          this.bodyFetchWaitingForReconnect = true;
          break;
        }

        // Take up to `concurrency` items from queue. They leave the array, so
        // drop them from the dedup index too — a request arriving while they're
        // in flight creates a fresh entry (matches the pre-index behavior).
        const batch = this.bodyFetchQueue.splice(0, concurrency);
        for (const item of batch) {
          this.unindexBodyFetch(item);
          this.signalBodyFetchStarted(item);
        }

        const promises = batch.map(async (item) => {
          try {
            let result: { rawBody: string; cleanBody: string; contentType: string; bodyEmpty?: boolean; source: string } | null;

            // A body fetch downloads a whole RFC822 message, so its duration is
            // a function of the message's SIZE — which means it cannot be given
            // a flat budget. The old fixed 30s one declared any message slower
            // than that broken, and since each retry restarted the download from
            // byte zero it failed at exactly the same point every time, burned a
            // poisoned pool connection per attempt, and after MAX_BODY_FETCH_RETRIES
            // retired perfectly good mail as un-fetchable. Time the STALL instead:
            // 30s with nothing arriving is still a dead socket, but a transfer
            // that keeps delivering bytes is allowed to finish, up to a hard
            // ceiling so nothing can hold a connection forever.
            const fetchWithStallTimeout = (client: IIMAPClient, touch?: () => void) =>
              withStallTimeout(
                this.messageProcessor.fetchBody(client, item.folderPath, item.uid, this.storage, item.emailId),
                {
                  stallMs: BODY_FETCH_STALL_TIMEOUT,
                  maxMs: BODY_FETCH_MAX_TIMEOUT,
                  // Per-CONNECTION byte counter. Exact on a pooled connection,
                  // which serves this fetch alone; on the shared primary client
                  // (no pool) other traffic on the same socket can also read as
                  // progress. That only ever delays a give-up, never causes a
                  // premature one, and maxMs still bounds it.
                  progress: () => client.bytesReceived?.() ?? Number.NaN,
                  // Refresh the pool's stuck-connection clock while bytes are
                  // arriving, or a download legitimately running past
                  // STUCK_CONNECTION_TIMEOUT would be evicted mid-transfer.
                  onProgress: touch,
                  message: 'Body fetch timeout',
                },
              );

            if (this.connectionPool?.isInitialized()) {
              // Use withConnection for automatic release (even on timeout/error)
              result = await this.connectionPool.withConnection(fetchWithStallTimeout);
            } else {
              result = await fetchWithStallTimeout(this.connectionManager.client);
            }

            // A null result is NOT success — fetchBody returns null when the
            // message could not be identified or carried no body. Logging it as
            // "completed" made a permanently-unloadable email look healthy in
            // the log while the UI sat on "Unable to load email content".
            if (result) {
              // Per-body routine detail — debug (off in release 'info'), so a
              // bulk body-prefetch drain doesn't fill app.log with one line each.
              logger.debug(`Body fetch completed: ${item.emailId}`);
              // Body is now in the DB — tell the pipeline to categorize NOW rather
              // than wait for the 30s poll. Best-effort; the poll is the fallback.
              try { getEventBus().emit(createEvent.emailBodyReady(item.emailId)); } catch { /* non-fatal */ }
            } else {
              logger.trace(`Body fetch returned no body: ${item.emailId} (UID ${item.uid} in ${folderLogLabel(item.folderPath)})`);
            }
            this.bodyFetchFailures.delete(item.emailId); // Clear failure count on success
            // The FETCH round-tripped (a body, or a definitive "no body" verdict)
            // — proof the socket is alive. From here a timeout is the message's
            // fault, so timeouts may start accruing give-up strikes.
            this.bodyFetchSuccessesSinceReconnect++;
            if (result?.source) this.setRawSourceCache(item.emailId, result.source);
            for (const l of item.listeners) l.resolve(result);
            item.listeners.length = 0; // Release listener references
          } catch (error) {
            // Auth failure: credentials are bad / expired. Retrying
            // just hammers Gmail and will get the IP rate-limited or
            // temporarily blocked. Mark ALL queued fetches as failed
            // immediately and pause the queue — caller / UI surface
            // surfaces the auth error so the user can re-enter creds.
            if (this.connectionManager.isAuthError(error)) {
              logger.error(`Body fetch auth failure for ${item.emailId} — pausing queue, all retries cancelled until credentials are re-entered`);
              this.authPaused = true;
              // Reject this item and every other pending item with the
              // same auth error so callers don't sit waiting forever.
              for (const l of item.listeners) l.reject(error);
              item.listeners.length = 0;
              const remaining = this.bodyFetchQueue.splice(0);
              for (const other of remaining) {
                this.unindexBodyFetch(other);
                for (const l of other.listeners) l.reject(error);
                other.listeners.length = 0;
              }
              return 'auth_error';
            }
            // Shared connection-cap back-off closed the gate mid-batch (a connect
            // just timed out / hit the cap and parked the account). This is NOT a
            // failure and NOT this message's fault: re-queue to the BACK with no
            // strike and signal the batch to pause. Must be caught BEFORE the
            // generic branch below — its "Connection pool parked" message matches
            // none of the classifiers, so it would otherwise be counted as a retry
            // and its listeners REJECTED, burning good mail's budget and logging
            // one WARN per item (the parked-drain log flood).
            if (error instanceof PoolConnectionParkedError) {
              this.requeueBodyFetch(item, true /* toBack */);
              return 'parked';
            }
            // Rate-limit / quota: the server is telling us to slow down (Gmail
            // connection cap, or a throttle carrying a suggested backoff). Do
            // NOT count toward per-email retries and do NOT keep hammering —
            // re-queue the item, pause the queue, and resume after the
            // server-suggested (or default) backoff, with jitter.
            if (this.connectionManager.isRateLimited(error) || this.connectionManager.isQuotaError(error)) {
              const base = Math.min(getSuggestedBackoffMs(error) ?? 60_000, 5 * 60_000);
              const backoff = Math.round(base * (0.75 + Math.random() * 0.5));
              logger.warn(`Body fetch throttled/quota for ${item.emailId} — backing off ${backoff}ms (not counted as failure): ${failureCause(error)}`);
              this.requeueBodyFetch(item);
              this.scheduleBodyFetchResume(backoff);
              return 'rate_limited';
            }
            // A per-operation body-fetch TIMEOUT is NOT a dead socket. The pool
            // has already poisoned & discarded the one stalled connection (see
            // ConnectionPool.withConnection), and a fresh one is available for
            // the next item. Crucially it must be handled BEFORE isConnectionError
            // — which also matches "timeout" in the message — because the old
            // path re-queued the item at the HEAD with NO retry increment and
            // BROKE the whole drain loop, so one poison-pill message (a large or
            // pipeline-corrupting body) blocked the queue head forever, poisoning
            // a fresh connection every tick and starving all 25k messages behind
            // it (the reported "bodies never download"). Instead: COUNT it toward
            // the retry cap, re-queue to the BACK so the rest keeps draining, and
            // after MAX give a VERDICT (resolve null) so the caller/scheduler can
            // move on and eventually tag it un-fetchable.
            if (isTimeoutError(error)) {
              // Only hold a timeout against the MESSAGE once the pipe has proven
              // healthy since the last reconnect. Until a fetch has come back,
              // this may be a zombie socket where everything hangs — retry
              // without a strike so a dead connection can't blacklist good mail.
              if (this.bodyFetchSuccessesSinceReconnect > 0) {
                const count = (this.bodyFetchFailures.get(item.emailId) || 0) + 1;
                this.bodyFetchFailures.set(item.emailId, count);
                if (count >= this.MAX_BODY_FETCH_RETRIES) {
                  // Stop retrying (the queue must not churn on a poison pill),
                  // but REJECT rather than resolve null. N timeouts is evidence
                  // about throughput, not about whether the message exists —
                  // resolving null here handed the scheduler a fake verdict and
                  // was one of the two paths that tagged live mail `|nobody|`.
                  logger.warn(`Body fetch timed out ${count}x for ${item.emailId} — deferring (UID ${item.uid} in ${folderLogLabel(item.folderPath)})`);
                  const deferred = createDeferredFetchError(`${count} consecutive timeouts`);
                  for (const l of item.listeners) l.reject(deferred);
                  item.listeners.length = 0;
                  return 'ok';
                }
                logger.warn(`Body fetch timeout for ${item.emailId} (attempt ${count}/${this.MAX_BODY_FETCH_RETRIES}) — re-queuing to back`);
              } else {
                logger.warn(`Body fetch timeout for ${item.emailId} — no successful fetch since reconnect yet, retrying without a strike`);
              }
              this.requeueBodyFetch(item, true /* toBack: don't block the queue head */);
              return 'ok'; // keep draining — the stalled connection was already discarded
            }
            if (this.connectionManager.isConnectionError(error)) {
              logger.warn(`Body fetch connection error for ${item.emailId}, re-queuing`);
              this.requeueBodyFetch(item);
              return 'connection_error';
            }
            // The server would not encrypt a new connection (CASA M-5), or its
            // certificate is not trusted (CASA 4.1.2). Not this message's fault:
            // no strike, keep it queued, and stop draining — the account is now
            // refused (no reconnects) until it connects again, which resumes the
            // queue like any reconnect.
            if (isSecurityRefusalError(error)) {
              this.requeueBodyFetch(item);
              return 'security_error';
            }
            // Folder-level SELECT rejection: the server won't open this folder
            // (e.g. an unselectable [Gmail]/* duplicate). Retrying every message
            // on it just churns. Blacklist the folder and drop all its queued
            // items so we stop hammering.
            if ((error as { code?: string })?.code === 'SELECT_FOLDER_ERROR') {
              if (!this.unselectableFolders.has(item.folderPath)) {
                this.unselectableFolders.set(item.folderPath, true);
                logger.warn(`Body fetch: folder "${folderLogLabel(item.folderPath)}" would not open — skipping its body fetches for ${UNSELECTABLE_FOLDER_TTL_MS / 60_000}m (${failureCause(error)})`);
              }
              // Everyone waiting on this folder is told DEFERRED, not handed the
              // raw server error: a `NO SELECT` says nothing about any single
              // message, and some servers word it in a way the renderer reads as
              // "gone from the server" ("mailbox not found"). One folder-level
              // hiccup must not be re-broadcast as a per-message verdict.
              const deferred = createDeferredFetchError(`folder "${folderLogLabel(item.folderPath)}" would not open`);
              for (const l of item.listeners) l.reject(deferred);
              item.listeners.length = 0;
              for (let i = this.bodyFetchQueue.length - 1; i >= 0; i--) {
                if (this.bodyFetchQueue[i].folderPath === item.folderPath) {
                  const [dropped] = this.bodyFetchQueue.splice(i, 1);
                  this.unindexBodyFetch(dropped);
                  for (const l of dropped.listeners) l.reject(deferred);
                  dropped.listeners.length = 0;
                }
              }
              return 'ok';
            }
            // Track failures for timeout/other errors
            const count = (this.bodyFetchFailures.get(item.emailId) || 0) + 1;
            // lru-cache caps size and evicts the least-recently-used entry.
            this.bodyFetchFailures.set(item.emailId, count);
            logger.warn(`Body fetch failed for ${item.emailId} (attempt ${count}/${this.MAX_BODY_FETCH_RETRIES}): ${failureCause(error)}`);
            for (const l of item.listeners) l.reject(error);
            item.listeners.length = 0; // Release listener references
          }
          return 'ok';
        });

        const results = await Promise.all(promises);

        // Parked on the connection-cap back-off: stop draining for the whole park
        // window (one summary line, not one per queued item) and let the resume
        // timer restart it. +1s so the gate is definitely open when we retry.
        if (results.includes('parked')) {
          const parkedMs = this.connectionPool?.remainingParkMs() ?? 0;
          logger.info(`Body fetch queue paused (${this.bodyFetchQueue.length} pending) — connection-cap back-off, resuming in ${Math.round(parkedMs / 1000)}s`);
          this.scheduleBodyFetchResume(parkedMs + 1000);
          break;
        }
        // Throttled/quota-limited: stop draining now; the resume timer will
        // restart the queue after the backoff window.
        if (results.includes('rate_limited')) {
          break;
        }
        // If any had connection errors, pause queue
        if (results.includes('connection_error') || results.includes('security_error')) {
          break;
        }
        // If auth failed, the queue has been drained + all listeners
        // rejected — exit the loop. Stays paused until the user
        // re-enters credentials (clears via resumeBodyFetchQueue()).
        if (results.includes('auth_error')) {
          break;
        }
      }
    } finally {
      this.bodyFetchInProgress = false;
      // Without a pool the bodies came over the watching connection.
      if (!this.connectionPool?.isInitialized()) await this.reselectMonitoredFolder();
    }
  }

  /**
   * Clear the auth-paused flag — call after the user re-enters
   * credentials and the connection re-authenticates successfully.
   * Re-trigger queue processing so any newly-queued fetches run.
   */
  resumeBodyFetchQueue(): void {
    if (!this.authPaused) return;
    logger.info('Body fetch queue: auth-pause cleared, resuming');
    this.authPaused = false;
    // Best-effort: kick the queue. Caller usually queued nothing while
    // paused (failures returned synchronously) so this is mostly a
    // safety net for any items that snuck in.
    if (this.bodyFetchQueue.length > 0) this.processBodyFetchQueue();
  }

  /** Register an item in the O(1) dedup index (last write wins for an emailId). */
  private indexBodyFetch(item: BodyFetchItem): void {
    this.bodyFetchQueueIndex.set(item.emailId, item);
  }

  /**
   * Re-queue an in-flight item after a retryable error. If a concurrent
   * request enqueued a FRESH item for the same emailId while this one was in
   * flight, merge this item's listeners into that live entry instead of adding
   * a second queue entry — otherwise both would be fetched, wasting one IMAP
   * round-trip. When there's no live duplicate, just put it back at the front.
   */
  private requeueBodyFetch(item: BodyFetchItem, toBack = false): void {
    // Queue torn down (disconnect/shutdown) — do NOT re-add (that resurrects a
    // just-cleared queue into a retry loop). Fail the waiters and stop.
    if (this.bodyFetchStopped) {
      for (const l of item.listeners) l.reject(new Error('Disconnected'));
      item.listeners.length = 0;
      return;
    }
    const existing = this.bodyFetchQueueIndex.get(item.emailId);
    if (existing && existing !== item) {
      existing.listeners.push(...item.listeners);
      existing.onStart.push(...item.onStart);
      item.listeners.length = 0;
      item.onStart.length = 0;
      return;
    }
    // Head by default (user-initiated retries keep priority); BACK for a
    // timed-out item so a slow/poison-pill body can't block everything queued
    // behind it — the rest drains first and the retry comes around after.
    if (toBack) this.bodyFetchQueue.push(item);
    else this.bodyFetchQueue.unshift(item);
    this.indexBodyFetch(item);
  }

  /**
   * Tell everyone waiting on this item that its FETCH is starting now. Fired at
   * the dequeue point so a caller's deadline covers the fetch, not the wait for
   * a turn. Callbacks are dropped after firing (one signal per item) and each is
   * isolated: a throwing listener must not abort the drain of the whole batch.
   */
  private signalBodyFetchStarted(item: BodyFetchItem): void {
    if (item.onStart.length === 0) return;
    const callbacks = item.onStart.splice(0, item.onStart.length);
    for (const cb of callbacks) {
      try { cb(); } catch { /* a caller's own bookkeeping must not break the drain */ }
    }
  }

  /**
   * Remove an item from the dedup index, but only if the index still points to
   * THIS exact item — a newer duplicate for the same emailId must keep its slot.
   */
  private unindexBodyFetch(item: BodyFetchItem): void {
    if (this.bodyFetchQueueIndex.get(item.emailId) === item) {
      this.bodyFetchQueueIndex.delete(item.emailId);
    }
  }

  /**
   * Clear body fetch queue
   */
  private clearBodyFetchQueue(): void {
    // Latch the queue closed so an in-flight fetch that errors after this (on the
    // socket we're about to close) can't requeue itself and resurrect the queue.
    this.bodyFetchStopped = true;
    const queue = this.bodyFetchQueue;
    this.bodyFetchQueue = [];
    this.bodyFetchQueueIndex.clear();
    for (const item of queue) {
      for (const l of item.listeners) l.reject(new Error('Disconnected'));
      item.listeners.length = 0;
    }
    // Clear failure tracking to prevent unbounded growth
    this.bodyFetchFailures.clear();
    // Cancel any pending backoff resume — the queue it would drain is now
    // empty, so leaving it armed just wakes up to process nothing.
    if (this.bodyFetchResumeTimer) {
      clearTimeout(this.bodyFetchResumeTimer);
      this.bodyFetchResumeTimer = null;
    }
  }

  // ========== Attachment Fetching ==========

  /**
   * Fetch a single attachment by filename from an email via IMAP
   * Fetches the full RFC822 message, parses it, and extracts the matching attachment.
   */
  async fetchAttachment(
    _emailId: string,
    folderPath: string,
    uid: number,
    filename: string
  ): Promise<{ filename: string; contentType: string; content: Buffer }> {
    // Select-then-fetch is ONE mailbox section: a UID only means anything against
    // the mailbox it was issued in.
    const doFetch = async (client: IIMAPClient) => withFolderSelected(client, folderPath, async () => {
      const messages = await client.fetchMessagesByUID([uid], { discoverCategories: false,
        fetchHeaders: false,
        fetchBody: true,
      });

      if (messages.length === 0) {
        throw new Error(`Message not found: UID ${uid} in ${folderLogLabel(folderPath)}`);
      }

      const message = messages[0];
      if (!message.body) {
        throw new Error('Message body is empty');
      }

      // message.body is the lossless latin1 raw source — reconstruct exact bytes
      // so mailparser decodes attachments in the message's own charset/CTE.
      const source = Buffer.from(message.body, 'latin1');
      const parsed = await parseMail(source);

      if (!parsed.attachments || parsed.attachments.length === 0) {
        throw new Error('No attachments found in message');
      }

      const attachment = parsed.attachments.find(a => a.filename === filename || listedPartName(a) === filename);
      if (!attachment) {
        // No file name: the name comes from the mail, and the attachment IPC
        // handlers write this error to app.log as it is.
        throw new Error('Attachment not found in message');
      }

      // The lying-encoding recovery, judged against the source we already hold.
      // This fallback is not the rare path it looks like: the per-part fetch bows
      // out whenever a sync holds the primary socket, so most opens during a sync
      // land here — and without this the collapsed 7-byte decode was what reached
      // the cache. The source, not the server's BODYSTRUCTURE: the mailbox that
      // produced this bug returns every BODYSTRUCTURE parameter with its value
      // missing, so there is no filename in it to match and no size to compare.
      return {
        filename: attachment.filename || filename,
        contentType: attachment.contentType || 'application/octet-stream',
        content: await attachmentBytesFromSource(source, filename, attachment.content),
      };
    });

    return this.onSpareConnection(doFetch);
  }

  /**
   * Fetch ONE attachment by fetching only its MIME part (BODY[part]) instead of
   * the whole message — the bandwidth win. Resolves the part number from a cheap
   * BODYSTRUCTURE fetch, then downloads just that part (already transfer-decoded
   * by ImapFlow). Returns null when the part can't be resolved or the client
   * doesn't support per-part download, so the caller falls back to the full
   * fetchAttachment path — never a silent failure.
   */
  async listAttachmentScanParts(folderPath: string, uid: number, signal?: AbortSignal): Promise<Array<{ partId: string; filename: string; byteLength: number | null }>> {
    if (!this.isConnected() || !uid) throw new Error('Connect this mailbox before scanning attachments');
    const run = async (client: IIMAPClient) => withFolderSelected(client, folderPath, async () => {
      if (signal?.aborted) throw new Error('Attachment scan cancelled');
      const rows = await client.fetchMessagesByUID([uid], { discoverCategories: false, fetchHeaders: false, fetchBody: false, fetchBodyStructure: true });
      if (signal?.aborted) throw new Error('Attachment scan cancelled');
      const nodes = await attachmentScanNodes(client, uid, rows[0]?.bodyStructure, signal);
      return nodes.map((node) => ({ partId: node.part!, filename: node.disposition?.params?.filename || node.params?.name || `Attachment ${node.part}`,
        byteLength: null })); // BODYSTRUCTURE sizes describe encoded bytes, not the bytes submitted.
    });
    if (this.connectionPool?.isInitialized()) return this.connectionPool.withConnection(run);
    if (this.isSyncing()) throw new Error('Mailbox is syncing. Try scanning again shortly');
    return this.onWatchingConnection(run);
  }

  async fetchAttachmentScanPart(folderPath: string, uid: number, partId: string, expectedName: string, maxBytes: number, signal?: AbortSignal, onProgress?: (transferredBytes: number) => void): Promise<Buffer> {
    if (!this.isConnected() || !uid || !/^\d+(\.\d+)*$/.test(partId) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new Error('This attachment cannot be scanned');
    }
    const run = async (client: IIMAPClient) => withFolderSelected(client, folderPath, async () => {
      if (signal?.aborted) throw new Error('Attachment scan cancelled');
      const rows = await client.fetchMessagesByUID([uid], { discoverCategories: false, fetchHeaders: false, fetchBody: false, fetchBodyStructure: true });
      if (signal?.aborted) throw new Error('Attachment scan cancelled');
      const node = (await attachmentScanNodes(client, uid, rows[0]?.bodyStructure, signal)).find(n => n.part === partId);
      const name = node?.disposition?.params?.filename || node?.params?.name || `Attachment ${partId}`;
      if (!node || name !== expectedName || !client.downloadPart) throw new Error('The selected MIME attachment changed or is unavailable');
      const content = await client.downloadPart(uid, partId, { maxBytes, signal, timeoutMs: 90_000, ...(onProgress ? { onProgress } : {}) });
      if (signal?.aborted) { content?.fill(0); throw new Error('Attachment scan cancelled'); }
      if (!content?.length) throw new Error('Attachment is empty');
      if (content.length > maxBytes) { content.fill(0); throw new AttachmentSizeLimitError('Attachment exceeds the scan limit'); }
      // A short decode may be text mislabelled base64, which the open path then
      // serves RAW — bytes this scan never saw. It cannot read the raw part to
      // tell (that would be a second, unbounded fetch), so it refuses the same
      // set the open path re-examines, and the user gets the unscanned warning.
      if (base64DecodeShort(node.encoding, node.size, content.length)) {
        content.fill(0);
        throw new Error('Attachment encoding cannot be fully inspected');
      }
      return content;
    });
    if (this.connectionPool?.isInitialized()) return this.connectionPool.withConnection(run);
    if (this.isSyncing()) throw new Error('Mailbox is syncing. Try scanning again shortly');
    return this.onWatchingConnection(run);
  }

  async fetchAttachmentPart(
    emailId: string,
    folderPath: string,
    uid: number,
    filename: string,
  ): Promise<{ filename: string; content: Buffer } | null> {
    if (!this.isConnected()) return null;
    const doFetch = async (client: IIMAPClient): Promise<{ filename: string; content: Buffer } | null> => {
      if (typeof client.downloadPart !== 'function') return null;
      // The structure FETCH and the part download are ONE section: the part
      // path it resolves is only meaningful against the mailbox it came from.
      return withFolderSelected(client, folderPath, async () => {
        const msgs = await client.fetchMessagesByUID([uid], { discoverCategories: false,
          fetchHeaders: false, fetchBody: false, fetchBodyStructure: true,
        });
        const node = findAttachmentNodeByName(msgs[0]?.bodyStructure, filename);
        if (!node?.part) return null; // unresolved → caller uses the whole-message path
        const content = await client.downloadPart!(uid, node.part);
        if (!content) return null;
        const part = { number: node.part, encoding: node.encoding, declaredSize: node.size ?? 0 };
        return { filename, content: await this.repairMisdeclaredBase64(client, uid, part, content) };
      });
    };
    try {
      if (this.connectionPool?.isInitialized()) return await this.connectionPool.withConnection(doFetch);
      if (this.isSyncing()) return null; // don't fight the primary/IDLE socket
      return await this.onWatchingConnection(doFetch);
    } catch (err) {
      // The email and UID, not the file name (it comes from the mail), and the
      // error's class and code, not its message (an IMAP error quotes the
      // command it ran).
      logger.warn(`fetchAttachmentPart failed for email ${emailId} uid ${uid} (falling back to full message)`, errorDiagnostic(err));
      return null;
    }
  }

  /**
   * Undo a part whose `Content-Transfer-Encoding` header lies.
   *
   * A part that declares `base64` but carries raw text decodes to junk: the
   * decoder keeps only alphabet characters, so a real message whose .txt
   * attachment held `<p><span style=…` HTML decoded to SEVEN bytes of binary
   * under libbase64 1.3.0 (which also stopped at the first `=`) and to just over
   * half its length under 1.3.1 — junk either way, and what got cached, opened
   * in the OS viewer, and stored as the attachment's size. A decode short of the
   * server's declared part size (`base64DecodeShort`) is the cue to re-fetch the
   * part undecoded; the raw bytes then decide (`misdeclaredBase64`), and only
   * text is served in place of the decode — the same content Gmail shows.
   */
  private async repairMisdeclaredBase64(
    client: IIMAPClient,
    uid: number,
    part: { number: string; encoding: string; declaredSize: number },
    decoded: Buffer,
  ): Promise<Buffer> {
    // One line per attachment open (user-initiated, never a hot path), because
    // the numbers this decision turns on are otherwise invisible: when the
    // recovery does not happen, "wrong bytes" and "a part that was fine" look
    // identical from outside.
    logger.info(
      `Attachment part ${part.number}: encoding=${part.encoding} ` +
        `declared=${part.declaredSize} decoded=${decoded.length}`,
    );
    if (!base64DecodeShort(part.encoding, part.declaredSize, decoded.length)) return decoded;

    // Past here the bytes are suspect, so EVERY exit says what it decided and
    // why. Silent early returns are what made this undiagnosable: the absence of
    // a log meant any of three different things.
    const context =
      `Part ${part.number} declares base64 but decoded to ${decoded.length} bytes of ~` +
      `${Math.round(part.declaredSize * 0.75)} expected`;

    if (typeof client.downloadPartRaw !== 'function') {
      logger.warn(`${context} — this client cannot fetch a part undecoded`);
      return decoded;
    }

    let raw: Buffer | null;
    try {
      raw = await client.downloadPartRaw(uid, part.number);
    } catch (error) {
      // A failed REPAIR must never fail the fetch: the decoded bytes are wrong,
      // but returning them still opens the attachment, and throwing here would
      // take down an open that used to work.
      logger.warn(`${context} — the undecoded re-fetch failed: ${failureCause(error)}`);
      return decoded;
    }

    if (!raw || raw.length <= decoded.length) {
      logger.warn(
        `${context} — the undecoded re-fetch returned ${raw?.length ?? 0} bytes, keeping the decode`,
      );
      return decoded;
    }
    const nonBase64Bytes = countNonBase64Bytes(raw);
    if (!misdeclaredBase64(part.encoding, raw.length, decoded.length, nonBase64Bytes)) {
      // A short decode of a part that IS base64 (a tiny file, an odd line
      // length): the decode is right, and the raw bytes are its base64 text.
      logger.info(
        `${context} — but the ${raw.length} undecoded bytes are base64 ` +
          `(${nonBase64Bytes} not base64), keeping the decode`,
      );
      return decoded;
    }
    logger.warn(`${context} — serving the ${raw.length} undecoded bytes (${nonBase64Bytes} not base64)`);
    return raw;
  }

  // Cache a raw source. lru-cache handles recency + eviction past the cap.
  private setRawSourceCache(emailId: string, source: string): void {
    this.rawSourceCache.set(emailId, source);
  }

  /**
   * Get the full raw RFC822 source of one message for "Show Original". The app
   * discards the true source at import (keeps only the HTML body), so it must
   * come from the server — but the body fetch every mail-open already runs
   * downloads it, so we cache it there and serve from cache here. On a miss we
   * REUSE the body-fetch path (which dedups against any in-flight fetch for the
   * same email and re-populates the cache) rather than opening a second,
   * competing connection. A direct fetch is the last-resort fallback.
   */
  async getRawSource(emailId: string, folderPath: string, uid: number): Promise<string> {
    const cached = this.rawSourceCache.get(emailId);
    if (cached) return cached;

    // Reuse (and dedup with) the body-fetch queue — it downloads the full
    // source and caches it via the completion path above.
    try {
      const result = await this.fetchBody(emailId, folderPath, uid);
      if (result?.source) {
        this.setRawSourceCache(emailId, result.source);
        return result.source;
      }
    } catch {
      // Fall through to a direct fetch below.
    }
    const afterFetch = this.rawSourceCache.get(emailId);
    if (afterFetch) return afterFetch;

    // Last resort: fetch the source directly (e.g. the body-fetch path returned
    // nothing usable). Still cached so a reopen is instant.
    // Same identity guard as the body-fetch path (see isExpectedMessage): this
    // caches the result under emailId, so a mailbox that changed underneath the
    // select would make "Show Original" display somebody else's message.
    const expectedMessageId = (await this.storage.getEmail(emailId))?.messageId;
    const doFetch = async (client: IIMAPClient) => {
      const messages = await withFolderSelected(client, folderPath, () => client.fetchMessagesByUID([uid], { discoverCategories: false,
        fetchHeaders: false,
        fetchBody: true,
        fetchBodyStructure: false,
      }));
      const message = messages[0];
      if (!message?.body) {
        throw new Error(`Raw source unavailable: UID ${uid} in ${folderLogLabel(folderPath)}`);
      }
      if (!isExpectedMessage(message, expectedMessageId)) {
        throw new Error(
          `Raw source identity mismatch for ${emailId} (UID ${uid} in ${folderPath}): `
          + `expected ${expectedMessageId}, server returned ${message.envelope?.messageId}`,
        );
      }
      return message.body;
    };
    const src = await this.onSpareConnection(doFetch);
    this.setRawSourceCache(emailId, src);
    return src;
  }

  /**
   * Extract the raw iCalendar (.ics) text from a message's calendar invite, if
   * any, by parsing the full RFC822 source. Reuses the raw-source cache (and the
   * deduped body-fetch path) so a viewed email — whose source is already cached —
   * resolves offline and instantly. Catches BOTH a named `.ics` attachment and
   * the unnamed inline `text/calendar` part that Google/Outlook ship (the latter
   * has no filename, so an attachment-name match alone would miss it). Returns
   * null when there is no calendar part or the source is unavailable.
   */
  async getCalendarIcs(emailId: string, folderPath: string, uid: number): Promise<string | null> {
    const source = await this.getRawSource(emailId, folderPath, uid);
    if (!source) return null;
    const parsed = await this.messageProcessor.parseBody(source);
    return parsed.calendarIcs;
  }

  // ========== Status ==========

  /**
   * Get current sync status
   */
  getStatus(): SyncStatus {
    return this.syncState.getStatus();
  }

  /**
   * Get sync state
   */
  getState(): SyncState {
    return this.syncState.state;
  }

  /**
   * Check if syncing
   */
  isSyncing(): boolean {
    return this.syncState.isSyncing();
  }

  /**
   * Stop current sync
   */
  stopSync(): void {
    if (this.syncState.isSyncing()) {
      this.syncState.completeSync(false);
      logger.info('Sync stopped by user');
    }
  }

  /**
   * Get pending operations count
   */
  getPendingOperationsCount(): number {
    return this.operationQueue.length;
  }

  /**
   * Subscribe to sync events
   */
  on(event: string, listener: (...args: any[]) => void): this {
    this.syncState.on(event as any, listener);
    return this;
  }

  /**
   * Unsubscribe from sync events
   */
  removeListener(event: string, listener: (...args: any[]) => void): this {
    this.syncState.removeListener(event as any, listener);
    return this;
  }

  /**
   * Register disconnect callback
   */
  onDisconnect(callback: () => void): void {
    this.connectionManager.on('disconnected', callback);
  }

  /**
   * Register reconnected callback. The reconnect ladder recovers in the
   * main process without renderer involvement, so the UI needs this
   * positive signal too — otherwise it shows "disconnected" forever
   * after a self-healed drop.
   */
  onReconnect(callback: () => void): void {
    this.connectionManager.on('reconnected', callback);
  }

  /**
   * Register reconnect-attempt callback. Fires on every attempt of the
   * backoff ladder BEFORE it succeeds, so the UI can show a distinct
   * "reconnecting" (retry) state instead of sitting on "disconnected"
   * for the whole self-healing window.
   */
  onReconnecting(callback: () => void): void {
    this.connectionManager.on('reconnecting', callback);
    this.connectionManager.on('reconnect-paused', callback);
  }

  /**
   * Register reconnect-exhausted callback. Fires when the ladder hits its
   * max-attempts cap (entering cooldown) — the UI should fall back from
   * "reconnecting" to a definitive "disconnected" until the ladder resumes.
   */
  onReconnectFailed(callback: () => void): void {
    this.connectionManager.on('max-attempts-reached', callback);
  }

  /**
   * Register auth-failure callback. Fired when the server rejects the
   * credentials (terminal — the renderer should prompt re-authentication).
   */
  onAuthError(callback: (error: Error) => void): void {
    this.connectionManager.on('auth-error', callback);
  }

  /**
   * Register the STARTTLS-refusal callback (CASA M-5): a STARTTLS account's
   * server would not encrypt, so reconnects stopped until its connection
   * security changes. Not an auth failure — the credentials are untouched.
   */
  onSecurityError(callback: (error: Error) => void): void {
    this.connectionManager.on('security-error', callback);
  }

  /**
   * Get the underlying IMAP client (for advanced operations)
   */
  getClient(): IIMAPClient {
    return this.connectionManager.client;
  }

  /** The UID a stored mail has in a folder, by the id it is stored under (see `uidsByStoredId`). */
  async fetchUidByMessageId(folderPath: string, messageId: string): Promise<number | null> {
    if (!this.isConnected()) {
      return null;
    }

    try {
      return await this.onWatchingConnection((client) => withFolderSelected(client, folderPath, async () =>
        (await uidsByStoredId(client, this.storage, folderPath, [messageId])).get(messageIdKey(messageId))?.[0] ?? null));
    } catch (error) {
      logger.error('Failed to fetch UID by message ID:', errorDiagnostic(error));
      return null;
    }
  }

  /**
   * Refresh flags for a folder (efficient flag-only sync)
   */
  async refreshFolderFlags(folderPath: string): Promise<number> {
    if (!this.isConnected()) {
      return 0;
    }

    const folder = await this.storage.getFolderByPath(folderPath);
    if (!folder) {
      return 0;
    }

    // QRESYNC fast-path for OFFLINE deletions: a resynchronising SELECT makes the
    // server report `VANISHED (EARLIER)` — messages expunged while we were away —
    // which we apply directly and authoritatively (no whole-folder UID diff). The
    // shared helper also serves as the folder's SELECT; it no-ops (and leaves the
    // folder unselected) when QRESYNC is unavailable, so fall back to a plain SELECT.
    // syncFlags still runs afterwards for flag reconciliation.
    // ONE critical section: the QRESYNC select, the fallback select and the whole
    // of syncFlags read the CURRENTLY selected mailbox, and syncFlags issues many
    // commands over a long window. Without the lock the realtime manager's own
    // re-select of the IDLE folder lands in the middle and the reconcile either
    // aborts (MAILBOX_MISMATCH) or, worse, applies another folder's flags.
    // `select: false` — applyQresyncVanished performs the specialised select itself.
    const result = await this.onWatchingConnection((client) => withFolderSelected(client, folderPath, async () => {
      const { selected } = await applyQresyncVanished(
        client, folder, this.storage,
        (id) => this.syncState.emitEmailDeleted(id, folderPath),
      );
      // syncFlags fetches flags from the CURRENTLY selected mailbox —
      // select the requested folder or we'd apply another folder's flags
      if (!selected) {
        await client.selectFolder(folderPath);
      }
      return this.messageProcessor.syncFlags(client, folder, this.storage);
    }, { select: false }));

    return result.updated;
  }

  /**
   * Process pending operations (called after reconnect)
   */
  async processPendingOps(): Promise<{ success: number; failed: number }> {
    return this.operationQueue.processQueue();
  }

  // ========== Helpers ==========

  /**
   * Get selectable folders from folder tree
   */
  private getSelectableFolders(folders: IMAPFolder[]): IMAPFolder[] {
    const result = flattenFolders(folders).filter((folder) => folder.selectable);

    // Prefer SUBSCRIBED folders only. Some servers (e.g. this one) expose an
    // unsubscribed `[Gmail]/*` compatibility namespace with duplicate special-
    // use folders — including a `[Gmail]/Sent Mail` whose SELECT the server
    // rejects. Syncing those dumps mail into unselectable duplicates whose
    // bodies can never be fetched. The native, subscribed folders (INBOX,
    // Sent Mail, …) are the real ones. Fall back to all selectable folders if
    // the server reports nothing subscribed (not all servers set the flag).
    const subscribed = result.filter(
      (f) => f.subscribed || f.path.toUpperCase() === 'INBOX',
    );
    return subscribed.length > 0 ? subscribed : result;
  }

  /**
   * Collapse a role the server published TWICE, and say which name replaced
   * which.
   *
   * Sarv lists both `Sent` and `Sent Mail` for one physical store — same
   * UIDVALIDITY, same UID range, same messages. Synced as two folders they each
   * keep their own sync state and counts, while the sidebar shows only one of
   * them: the other accumulates state nothing displays. Worse, dedup by
   * message-id means whichever name synced FIRST owns every row and the second
   * can never gain one, which is how Sent came to claim 1,719 messages, show
   * one, and offer a "next page" that was always blank.
   *
   * Which name wins is decided in `buildStandardFolderAliasMap`, and it needs
   * the sync state — local row count, UIDVALIDITY, server EXISTS — that a bare
   * LIST entry does not carry, so the stored record for each path is merged in
   * first. Without it the ranking alone picks, and on this account it picks the
   * empty one: Sarv puts SPECIAL-USE `\Sent` on the alias.
   *
   * If that read fails we collapse NOTHING. An unreadable store and a store
   * with no folders are the same value here and opposite facts, and the wrong
   * guess stops syncing a mailbox that holds mail.
   */
  private async collapseDuplicateMailboxes(
    folders: IMAPFolder[],
  ): Promise<{ folders: IMAPFolder[]; aliases: Map<string, string> }> {
    const unchanged = { folders, aliases: new Map<string, string>() };

    let stored: FolderRecord[];
    try {
      stored = await this.storage.getFolders();
    } catch (error) {
      logger.warn(
        `Could not read stored folders; not collapsing duplicate mailboxes: ${failureCause(error)}`,
      );
      return unchanged;
    }

    const attachSyncState = (records: FolderRecord[]) => {
      const byPath = new Map(records.map((f) => [f.path, f]));
      return folders.map((folder) => {
        const record = byPath.get(folder.path);
        return {
          ...folder,
          // The stored id, so the filed-count measurement below can address the
          // folder; '' for a mailbox the LIST just discovered, which has no
          // stored rows to count anyway.
          id: record?.id ?? '',
          uidValidity: record?.uidValidity ?? null,
          totalCount: record?.totalCount ?? 0,
          serverMessageCount: record?.serverMessageCount ?? null,
        };
      });
    };

    let withSyncState = attachSyncState(stored);

    // Refresh the stored tag counts for the contested folders once each. These
    // feed the totals the UI shows (they are only recomputed when a sync pass
    // changed something, so a quiet duplicate can sit indefinitely on a stale
    // value — and, until the polling fix, on the server's count written over
    // it). They do NOT decide which name wins: a tag count reads the whole
    // mailbox under both of its names, because a message belonging to two
    // folders is one row carrying both tags. That decision is made from the
    // filed counts attached below.
    const contested = duplicateRoleCandidates(withSyncState)
      .flatMap((role) => role.candidates.map((candidate) => candidate.path))
      .filter((path) => !this.recountedContestedFolders.has(path));
    if (contested.length > 0) {
      try {
        await this.storage.recalculateFolderCounts(contested);
        for (const path of contested) this.recountedContestedFolders.add(path);
        withSyncState = attachSyncState(await this.storage.getFolders());
      } catch (error) {
        // Deciding on a stale count is still better than not deciding.
        logger.warn(
          `Could not recount folders sharing a role (${contested.map((p) => folderLogLabel(p)).join(', ')}): ${failureCause(error)}`,
        );
      }
    }

    // Where is the mail actually filed? The only measurement that separates two
    // names for one store — `Sent` holds all 1,718 rows, its `Sent Mail` alias
    // holds the 1 that happened to arrive under that name.
    withSyncState = await withFiledCounts(this.storage, withSyncState);

    const aliases = buildStandardFolderAliasMap(withSyncState);

    // Report the decision AND its inputs, once per change. Which name kept the
    // mail is the whole question, and `Sent -> Sent Mail` on its own cannot be
    // checked against anything; a role that was NOT collapsed is just as worth
    // seeing, since "no duplicate", "no proof yet" and "two real mailboxes"
    // look identical from the outside and call for opposite responses.
    const roles = describeDuplicateRoles(withSyncState);
    if (roles) {
      const decision =
        aliases.size === 0
          ? 'collapsing none (the server has not proven any two are one mailbox)'
          : `skipping ${[...aliases.keys()].map((p) => folderLogLabel(p)).join(', ')}`;
      const summary = `${roles} — ${decision}`;
      if (summary !== this.lastDuplicateRoleSummary) {
        this.lastDuplicateRoleSummary = summary;
        logger.info(`Mailboxes sharing a role — ${summary}`);
      }
    }

    if (aliases.size === 0) return unchanged;

    // Rescue anything filed under a name we are about to stop syncing. Every
    // pass from here on reads the canonical mailbox only, so a local-only row
    // left under the alias — a sent copy mirrored before IMAP had it — would
    // never be read again by anything: not the sidebar, which resolves the role
    // to the other name, and not a sync, which no longer visits this one.
    await this.refileLocalRowsOutOfAliases(withSyncState, aliases);

    return { folders: folders.filter((f) => !aliases.has(f.path)), aliases };
  }

  /**
   * Move local-only rows from each alias onto the name that won the role.
   * Best effort: this rescues invisible mail, and failing a whole sync over it
   * would cost the user far more than the rows are worth.
   */
  private async refileLocalRowsOutOfAliases(
    folders: Array<{ path: string; id: string }>,
    aliases: Map<string, string>,
  ): Promise<void> {
    if (typeof this.storage.refileLocalRows !== 'function') return;
    const idByPath = new Map(folders.filter((f) => !!f.id).map((f) => [f.path, f.id]));
    for (const [aliasPath, canonicalPath] of aliases) {
      const from = idByPath.get(aliasPath);
      const to = idByPath.get(canonicalPath);
      if (!from || !to) continue;
      try {
        const moved = await this.storage.refileLocalRows(from, to);
        if (moved > 0) {
          logger.info(`Re-filed ${moved} local-only message(s) from ${folderLogLabel(aliasPath)} to ${folderLogLabel(canonicalPath)}`);
        }
      } catch (error) {
        logger.warn(
          `Could not re-file local rows from ${folderLogLabel(aliasPath)} to ${folderLogLabel(canonicalPath)}: ${failureCause(error)}`,
        );
      }
    }
  }

  /**
   * Filter folders by requested paths
   */
  private filterFolders(folders: IMAPFolder[], requested: string[]): IMAPFolder[] {
    const requestedLower = requested.map(f => f.toLowerCase());
    return folders.filter(f =>
      requestedLower.some(rf =>
        f.path.toLowerCase() === rf || f.path.toLowerCase().includes(rf)
      )
    );
  }

  /**
   * Emit progress update
   */
  private emitProgress(): void {
    if (this.onProgressCallback) {
      this.onProgressCallback(this.syncState.getStatus());
    }
  }
}
