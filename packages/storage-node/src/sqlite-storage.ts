// SQLite storage implementation for Node.js
// Refactored to use modular repositories for cleaner code organization

import { basename, dirname, join } from 'path';

import type {
  IEmailStorage,
  EmailRecord,
  FolderRecord,
  ThreadRecord,
  AttachmentRecord,
  ContactRecord,
  SearchQuery,
  ViewFilter,
  PaginationOptions,
  StorageStats,
  FilterRuleInput,
  FollowUp,
  FollowUpInput,
  FollowUpStatus,
  LabelInput,
  DatabasePageStats,
  FirstSplitClearCounts,
  FirstSplitKey,
  FirstSplitRow,
  FirstSplitSaveRequest,
  FirstSplitSaveResult,
  SpamReason,
  PendingOperationInput,
  EmailTitle,
  RowIdentity,
  RowIdentityQuery,
  ThreadRank,
} from '@sarvinbox/core';
import {
  bareSenderAddress,
  categoryLogLabel,
  parseAddresses,
  createLogger,
  errorDiagnostic,
  firstMemberKeyOf,
  hasTag,
  isSameFirstSplitKey,
  isReceivedCopy,
  isSpamScore,
  messageIdForLog,
  rescoreAuth,
  SNOOZED_TAG,
  WAS_SNOOZED_TAG,
  yieldToEventLoop,
} from '@sarvinbox/core';
import Database from 'better-sqlite3';

import { BodyStorageBackfill } from './body-storage-backfill';
import { applyDbKey, encryptPlaintextDb, isExistingPlaintextDb } from './db-encryption';
import { watchForDamage } from './db-health';
import {
  countDamagedSubjects, hasMailStoredBefore, nextHeaderRepairRows, readHeaderRepairState, writeHeaderRepair,
  type HeaderRepairRow, type HeaderRepairState, type RepairedHeaderRow,
} from './header-repair';
import { InlineImageBackfill } from './inline-image-backfill';
import { LeftoverSweep } from './leftover-sweep';
import {
  AUTH_PENDING_INDEX,
  AUTH_REVERIFY_QUEUE_TABLE,
  createMigrationManager,
  HEADER_STAGE_MAX_ATTEMPTS,
  headerStageAuthPending,
  headerStageSpamPending,
  LINK_REPUTATION_PENDING_INDEX,
  linkReputationPending,
  REPUTATION_PENDING_INDEX,
  reputationPending,
  SPAM_PENDING_INDEX,
  SPAM_REPAIR_QUEUE_TABLE,
  withServerUid,
} from './migrations';
import { enqueueThreadsTaggedWith } from './read-model-dirty';
import { ReadModelMaintainer } from './read-model-maintainer';
import {
  EmailRepository,
  FolderRepository,
  ThreadRepository,
  ContactRepository,
  AIRepository,
  SearchRepository,
  AgentRepository,
  PromptRepository,
  FilterRepository,
  FollowUpRepository,
  LabelRepository,
} from './repositories';
import { missingBodyClause } from './repositories/agent-eligibility';
import { areBodyLengthsReady } from './repositories/body-metrics';
import { rawBodyExpression } from './repositories/body-storage';
import { nameFromSender, type NameInMail, type NameRepair } from './repositories/contact-names';
import {
  countRefiledMail,
  forgetGoneTrashedSpam,
  hasRefiledMail,
  judgeRefiledMail,
  noteRefiledMail,
  tallyMail,
  watchDepartures,
  watchRefiledMail,
} from './repositories/contact-recount';
import { forgetLongDeparted, giveBackDeparted } from './repositories/departed-mail';
import type { ConversationLightRow, SectionPageOptions } from './repositories/email-repository';
import {
  FirstSplitRepository,
  validateFirstSplitSave,
  type FirstSplitCandidate,
  type FirstSplitCandidateOptions,
} from './repositories/first-split-repository';
import { readMailRoles } from './repositories/mail-people';
import { conversationFoldersIn, threadFolderExclusion } from './repositories/thread-sql';
import { attachSharedContacts, SHARED_CONTACTS_FILE } from './shared-contacts';
import { joinNamedThreads, recomputeThreadRow, resolveThreadId, reattachOrphans, repairThreading as repairThreadingImpl } from './thread-resolver';


const log = createLogger('Storage');

/**
 * SQLite storage configuration
 */
export interface SQLiteStorageConfig {
  dbPath: string;
  readonly?: boolean;
  verbose?: boolean;
  /**
   * At-rest encryption key (passphrase) for SQLite3 Multiple Ciphers (bundled by
   * better-sqlite3-multiple-ciphers), with the cipher pinned (DB_CIPHER_SETTINGS
   * in db-encryption.ts): ChaCha20-Poly1305 — NOT SQLCipher — with the page key
   * derived from this passphrase by PBKDF2-HMAC-SHA256 (64,007 iterations, a
   * random 16-byte salt per file) and a random 16-byte nonce plus a 16-byte
   * Poly1305 tag on every page. When set, the DB is opened with this key;
   * a legacy PLAINTEXT DB is transparently migrated in place (PRAGMA rekey) on
   * first open, and a new DB is created encrypted. Omit for no encryption.
   */
  key?: string;
  /**
   * Path to the SHARED contact directory (`sarvinbox-contacts.db`), attached to
   * this connection as the schema `shared`. Contacts are one directory for the
   * whole app, not one address book per mailbox — see `shared-contacts.ts`.
   *
   * Defaults to a sibling of `dbPath`, which is what makes this work without
   * every caller having to know: in the app all account databases live in the
   * same userData directory, so they all resolve to the SAME directory file,
   * while a test using its own temp directory gets its own isolated one.
   */
  sharedContactsPath?: string;
  /**
   * The account this database belongs to, recorded as provenance on each
   * directory row (`contact_accounts`) so the union of accounts can still be
   * broken back down into its parts. Omitted outside the multi-account runtime
   * (tests, tools), where provenance simply isn't tracked.
   */
  accountId?: string;
  /**
   * The addresses of EVERY configured account, lowercased: mail may never name
   * these contacts. Must THROW when they cannot be read, and then no contact is
   * named at all until they can. Omitted where there is no account registry
   * (tests, tools): no address is treated as the user's own.
   */
  ownAddresses?: () => ReadonlySet<string>;
  /** Provider host scopes provider-specific upgrades to this mailbox. */
  providerHost?: string;
  /**
   * SQLite page-cache size in KiB (applied as `PRAGMA cache_size = -<kb>`).
   * IMPORTANT: this is PER open connection, and every account opens its OWN
   * encrypted DB that stays open for the session — so with N accounts the total
   * is N × this. Keep it modest for background accounts; give only the primary/
   * active account a larger cache. Defaults to 8 MB when omitted.
   */
  cacheSizeKb?: number;
  /**
   * Called the first time a query on this open mailbox fails because the file is
   * damaged (see `isDatabaseDamage`), on a later tick. A mailbox that does not
   * even open throws from `initialize` instead.
   */
  onDamage?: (error: unknown) => void;
  /**
   * Called before a mailbox that already exists is upgraded, which holds the main
   * thread until it is done: seconds, or minutes on a very large one. Awaited
   * when it returns a promise, so the host can put a window on screen first.
   */
  beforeUpgrade?: () => void | Promise<void>;
  /** Called when that upgrade ended, also when it failed. */
  afterUpgrade?: () => void;
}

/**
 * Why a stored message is still to be counted. `new`: it came in. `back`: it was
 * here before, and was left out of the counts meanwhile. `sent`: the app sent it,
 * and what it answers is recorded elsewhere, as an action of the user's.
 */
type Uncounted = 'new' | 'back' | 'sent';

/** Page cache of a database opened without a size of its own, in KB. */
const DEFAULT_CACHE_KB = 8192;

/**
 * SQLite storage implementation
 * Uses modular repositories for organized code structure
 */
export class SQLiteStorage implements IEmailStorage {
  private db: Database.Database | null = null;
  private initialized = false;
  // The mailbox owner's own address(es), set by the main process. The thread
  // resolver excludes these from same-subject participant overlap so a mail that
  // shares just ONE real correspondent with a thread (owner not directly on it)
  // still merges, while unrelated mail sharing only the owner stays separate.
  private selfAddresses = new Set<string>();

  // Read-model (denormalized threads/thread_folders) upkeep + backfill. Drains
  // the trigger-populated dirty queue off the write path. See read-model-maintainer.ts.
  private readModel: ReadModelMaintainer | null = null;

  // One-time upkeep for rows that predate the current body layout: moves bodies
  // out to `email_bodies` (v73) and stamps clean_body_len/raw_body_len (v72), in
  // one pass. Inert once the DB is marked complete. See body-storage-backfill.ts.
  private bodyStorage: BodyStorageBackfill | null = null;
  private inlineImages: InlineImageBackfill | null = null;
  private leftovers: LeftoverSweep | null = null;

  /** Mail whose people are not counted yet, by id. */
  private readonly uncountedMail = new Map<string, Uncounted>();
  /** Counting people runs one job at a time: a recount must not interleave with new arrivals. */
  private contactWork: Promise<void> = Promise.resolve();

  // Repositories
  private _emailRepo: EmailRepository | null = null;
  private _folderRepo: FolderRepository | null = null;
  /** Notified when the read-model drain MOVES a folder's unread badge. Set by
   *  the host process (the Electron main process pushes it to the renderer);
   *  null in tests and in any host that polls instead. */
  private folderCountsListener: ((folderPaths: string[]) => void) | null = null;
  private _threadRepo: ThreadRepository | null = null;
  private _contactRepo: ContactRepository | null = null;
  private _aiRepo: AIRepository | null = null;
  private _searchRepo: SearchRepository | null = null;
  private _agentRepo: AgentRepository | null = null;
  private _promptRepo: PromptRepository | null = null;
  private _filterRepo: FilterRepository | null = null;
  private _followUpRepo: FollowUpRepository | null = null;
  private _labelRepo: LabelRepository | null = null;
  private _firstSplitRepo: FirstSplitRepository | null = null;

  constructor(private config: SQLiteStorageConfig) {}

  // Repository getters
  private get emailRepo(): EmailRepository {
    if (!this._emailRepo) {
      this._emailRepo = new EmailRepository(() => this.db!);
    }
    return this._emailRepo;
  }

  private get folderRepo(): FolderRepository {
    if (!this._folderRepo) {
      this._folderRepo = new FolderRepository(() => this.db!);
    }
    return this._folderRepo;
  }

  private get threadRepo(): ThreadRepository {
    if (!this._threadRepo) {
      this._threadRepo = new ThreadRepository(() => this.db!);
    }
    return this._threadRepo;
  }

  private get contactRepo(): ContactRepository {
    if (!this._contactRepo) {
      this._contactRepo = new ContactRepository(() => this.db!, () => this.accountKey(), this.config.ownAddresses);
    }
    return this._contactRepo;
  }

  private get aiRepo(): AIRepository {
    if (!this._aiRepo) {
      this._aiRepo = new AIRepository(() => this.db!, (row) => this.rowToEmailRecord(row));
    }
    return this._aiRepo;
  }

  private get searchRepo(): SearchRepository {
    if (!this._searchRepo) {
      this._searchRepo = new SearchRepository(() => this.db!, (row) => this.rowToEmailRecord(row));
    }
    return this._searchRepo;
  }

  private get agentRepo(): AgentRepository {
    if (!this._agentRepo) {
      this._agentRepo = new AgentRepository(() => this.db!);
    }
    return this._agentRepo;
  }

  private get promptRepo(): PromptRepository {
    if (!this._promptRepo) {
      this._promptRepo = new PromptRepository(() => this.db!);
    }
    return this._promptRepo;
  }

  private get filterRepo(): FilterRepository {
    if (!this._filterRepo) {
      this._filterRepo = new FilterRepository(() => this.db!);
    }
    return this._filterRepo;
  }

  private get followUpRepo(): FollowUpRepository {
    if (!this._followUpRepo) {
      this._followUpRepo = new FollowUpRepository(() => this.db!);
    }
    return this._followUpRepo;
  }

  private get labelRepo(): LabelRepository {
    if (!this._labelRepo) {
      this._labelRepo = new LabelRepository(() => this.db!);
    }
    return this._labelRepo;
  }

  private get firstSplitRepo(): FirstSplitRepository {
    if (!this._firstSplitRepo) {
      this._firstSplitRepo = new FirstSplitRepository(() => this.db!);
    }
    return this._firstSplitRepo;
  }

  // ========== Connection & Lifecycle ==========

  async initialize(): Promise<void> {
    if (this.initialized) return;
    let upgrading = false;
    // Awaited only when there is something to wait for: without a promise the
    // whole open stays one uninterrupted step, as its callers expect.
    const beforeUpgrade = (): void | Promise<void> => {
      if (upgrading) return;
      upgrading = true;
      return this.config.beforeUpgrade?.();
    };
    try {
      await this.open(beforeUpgrade);
    } catch (error) {
      // Half open is closed: a handle left behind keeps the file locked on
      // Windows, where a damaged one could then not be moved out of the way.
      try { this.db?.close(); } catch { /* the failure being reported matters more */ }
      this.db = null;
      throw error;
    } finally {
      if (upgrading) this.config.afterUpgrade?.();
    }
  }

  /**
   * Count every folder once after an upgrade: the stored numbers are the older
   * version's, which did not count again after each change (a new draft) and
   * counted some mail otherwise. They stayed wrong beside a right list until
   * something in the folder changed. Numbers alone never keep a mailbox closed.
   */
  private async recountAfterUpgrade(): Promise<void> {
    try {
      await this.folderRepo.recalculateFolderCounts();
    } catch (error) {
      log.warn('[SQLiteStorage] The folders could not be counted after the upgrade:', errorDiagnostic(error));
    }
  }

  private async open(beforeUpgrade: () => void | Promise<void>): Promise<void> {
    // Decide encrypt-vs-migrate BEFORE opening (opening a new/empty DB would make
    // the header look plaintext). A legacy plaintext DB → rekey in place.
    const legacyPlaintext = !!this.config.key && isExistingPlaintextDb(this.config.dbPath);

    // Only pass options we actually have a value for. better-sqlite3 validates
    // on KEY PRESENCE (`'readonly' in options`), not on value, so handing it
    // `{ readonly: undefined }` throws `Expected the "readonly" option to be a
    // boolean` — i.e. every caller that omits the OPTIONAL `readonly` config
    // would crash at DB open. Today's callers all pass `false` explicitly, which
    // is the only reason this never fired in the app.
    this.db = new Database(this.config.dbPath, {
      ...(typeof this.config.readonly === 'boolean' ? { readonly: this.config.readonly } : {}),
      ...(this.config.verbose ? { verbose: console.log } : {}),
    });

    // At-rest encryption MUST be applied before any read/write or journal pragma
    // (see db-encryption.ts for the settings, the escaping and why both are pinned
    // there). A plaintext DB is migrated in place, and WAL is re-enabled below on
    // the now-encrypted file.
    if (this.config.key) {
      if (legacyPlaintext) {
        const ready = beforeUpgrade();
        if (ready) await ready;
        encryptPlaintextDb(this.db, this.config.key);
        log.info(`[SQLiteStorage] Migrated plaintext DB to encrypted: ${basename(this.config.dbPath)}`);
      } else {
        applyDbKey(this.db, this.config.key);
      }
    }

    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    // synchronous = NORMAL is durable under WAL (only loses the very last
    // transaction on OS crash, never corrupts the DB) and skips an fsync per
    // commit — a standard 2-5x write win on sync-heavy workloads.
    this.db.pragma('synchronous = NORMAL');
    // Page cache. On an ENCRYPTED (ChaCha20-Poly1305) DB every page read is
    // decrypted + tag-verified, so the default ~2 MB cache means hot pages get re-decrypted
    // on every list scan / folder recount. A larger cache keeps the working set
    // decrypted in memory. This is PER connection and every account keeps its DB
    // open all session, so the total is (accounts × cacheSizeKb) — the caller
    // gives only the primary/active account a large cache and background
    // accounts a small one. Default 8 MB (still 4× SQLite's default).
    // Which account is active changes while they are open: see setCacheSize.
    this.db.pragma(`cache_size = -${this.config.cacheSizeKb ?? DEFAULT_CACHE_KB}`); // negative = KiB
    // Keep temp b-trees (ORDER BY / GROUP BY on the tags scans) in memory
    // instead of spilling decrypted pages to a temp file on disk.
    this.db.pragma('temp_store = MEMORY');

    // Attach the shared contact directory BEFORE migrating. The migration that
    // adopts this mailbox's old per-account `contacts` table has to be able to
    // read both sides at once, and every contact query from here on resolves
    // through `shared.` — so the schema has to exist before any of them runs.
    this.attachDirectory();

    const migrationManager = createMigrationManager(this.db, { accountId: this.config.accountId, providerHost: this.config.providerHost });
    const upgraded = migrationManager.needsUpgrade();
    if (upgraded) {
      const ready = beforeUpgrade();
      if (ready) await ready;
    }
    migrationManager.migrate();
    watchDepartures(this.db);
    forgetLongDeparted(this.db, Math.floor(Date.now() / 1000));
    watchRefiledMail(this.db);
    if (this.config.onDamage) watchForDamage(this.db, this.config.onDamage);
    if (upgraded) await this.recountAfterUpgrade();

    this.initialized = true;

    // Start read-model upkeep AFTER init completes. It seeds the one-time backfill
    // and drains the dirty queue on later ticks, so it never blocks startup. Inert
    // to reads until the cutover — safe to run now to keep the tables warm.
    // The drained hook is what makes the sidebar badges self-maintaining: the
    // `emails` triggers dirty a thread on every tag write, so draining the queue
    // is the one moment no read/unread change — from any code path, present or
    // future — can slip past. It no-ops until the backfill is complete.
    this.readModel = new ReadModelMaintainer(
      () => this.db,
      () => {
        const { changed } = this.folderRepo.refreshUnreadFromReadModel();
        if (changed.length > 0) this.emitFolderCountsChanged(changed);
      },
    );
    this.readModel.start();

    // Same deal for the body layout: a no-op on a fresh DB, and on an upgraded
    // one it moves bodies to `email_bodies` and stamps their lengths in
    // background slices rather than making startup wait on reading every body.
    // Both passes are labelled with the database file they work on. A
    // multi-account install runs one of each PER ACCOUNT, and their log lines are
    // otherwise identical and interleaved — with no way to tell whose mailbox a
    // warning is about, or whether two of them are the same pass twice.
    const dbLabel = basename(this.config.dbPath);
    this.bodyStorage = new BodyStorageBackfill(() => this.db, dbLabel);
    this.bodyStorage.start();

    // And the layer below that: take the base64 images out of the bodies
    // themselves. Started after the relocation pass on purpose — its cursor is a
    // partial index over `email_bodies`, so on an upgrading database there is
    // nothing for it to see until the bodies have arrived there. Its own start
    // delay is longer, which keeps the two from competing for the first minute.
    this.inlineImages = new InlineImageBackfill(() => this.db, dbLabel);
    this.inlineImages.start();

    // Last and slowest: what nothing reads any more (see leftover-sweep.ts).
    this.leftovers = new LeftoverSweep(() => this.db, dbLabel);
    this.leftovers.start();
  }

  /**
   * Where this connection's contact directory lives.
   *
   * A sibling of the account database by default. That single rule gives both
   * behaviours we need with no configuration: every account database in the
   * app's userData directory resolves to the SAME directory file (one address
   * book), while a test that builds its database in its own temp directory gets
   * a directory of its own (no cross-test bleed).
   *
   * An in-memory database has no directory to be a sibling of, so it attaches
   * an anonymous temporary database — private to the connection and deleted
   * when it closes, which is the right isolation for the throwaway case.
   */
  /**
   * Provenance id for this mailbox's contributions to the shared directory.
   *
   * Falls back to the database's file name, which is derived from the account
   * (`sarvinbox-<hash>.db`) — so even a storage opened without an explicit
   * `accountId` records something a human can trace back to a mailbox. The same
   * fallback as the adoption migration, deliberately: the two must agree or one
   * account's history would split into two provenance rows.
   */
  /**
   * Name this connection's mailbox for the contact directory's provenance table.
   *
   * The LEGACY primary database is opened at startup, before the account that
   * owns it is known, so it starts out identified by its file name and is
   * renamed here once an account claims it. Without this, that mailbox's
   * provenance rows would be filed under `sarvinbox.db` and removing the
   * account could not find — and so could not subtract — what it contributed.
   *
   * Only ever set to a REAL account id, and only while the id is still unknown:
   * re-pointing a live connection at a different account would split one
   * mailbox's contributions across two provenance keys.
   */
  adoptAccountId(accountId: string): void {
    if (!accountId || this.config.accountId) return;
    this.config.accountId = accountId;
  }

  private accountKey(): string {
    if (this.config.accountId) return this.config.accountId;
    const path = this.config.dbPath;
    return path && path !== ':memory:' ? basename(path) : 'unknown-account';
  }

  private sharedContactsPath(): string {
    if (this.config.sharedContactsPath) return this.config.sharedContactsPath;
    const path = this.config.dbPath;
    if (!path || path === ':memory:' || path.startsWith('file::memory:')) return '';
    return join(dirname(path), SHARED_CONTACTS_FILE);
  }

  /**
   * Open + attach the shared contact directory.
   *
   * Deliberately NOT wrapped in a try/catch that carries on. If the directory
   * cannot be opened, every contact read would answer "none" — indistinguishable
   * from a genuinely empty address book, and the enrichment schedulers would
   * start rebuilding one on top of the real one. Failing here, loudly, at open
   * time is the only version of this that can be diagnosed.
   */
  private attachDirectory(): void {
    attachSharedContacts(this.db!, this.sharedContactsPath(), this.config.key);
  }

  /**
   * Give this open database a larger or smaller page cache. A smaller one is
   * emptied down to its size at once. Remembered for a later re-open.
   */
  setCacheSize(kilobytes: number): void {
    if ((this.config.cacheSizeKb ?? DEFAULT_CACHE_KB) === kilobytes) return;
    this.db?.pragma(`cache_size = -${Math.trunc(kilobytes)}`);
    this.config.cacheSizeKb = kilobytes;
  }

  async close(): Promise<void> {
    if (this.db) {
      this.readModel?.stop();
      this.readModel = null;
      this.bodyStorage?.stop();
      this.bodyStorage = null;
      this.inlineImages?.stop();
      this.inlineImages = null;
      this.leftovers?.stop();
      this.leftovers = null;
      this.db.close();
      this.db = null;
      this.initialized = false;
      this._emailRepo = null;
      this._folderRepo = null;
      this._threadRepo = null;
      this._contactRepo = null;
      this._aiRepo = null;
      this._searchRepo = null;
      this._agentRepo = null;
      this._promptRepo = null;
      this._filterRepo = null;
      this._followUpRepo = null;
      this._labelRepo = null;
      this._firstSplitRepo = null;
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  getRepositories() {
    this.ensureInitialized();
    return {
      email: this.emailRepo,
      folder: this.folderRepo,
      thread: this.threadRepo,
      contact: this.contactRepo,
      ai: this.aiRepo,
      search: this.searchRepo,
      agent: this.agentRepo,
      prompts: this.promptRepo,
    };
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.db) {
      throw new Error('Storage not initialized');
    }
  }

  // ========== Email Operations ==========

  /**
   * Register the mailbox owner's own address(es) (the account email). The thread
   * resolver uses these to exclude "self" from same-subject participant overlap.
   * Idempotent; safe to call whenever the account identity is (re)resolved.
   */
  setSelfAddresses(addresses: string[]): void {
    this.selfAddresses = new Set(addresses.filter(Boolean).map((a) => a.toLowerCase()));
  }

  /**
   * Resolve the correct thread_id for an email by consulting the DB —
   * standard generateThreadId() in core hashes the FIRST entry of the
   * References header, but corporate webmail clients (sarv.com style)
   * often only put the immediate parent in References. The result is
   * one new thread per reply. resolveThreadId walks in_reply_to →
   * references chain → subject+participants fallback to find the
   * existing thread the email actually belongs to.
   *
   * Mutates `email.threadId` in place if a better match is found and
   * returns the email reference.
   */
  private resolveAndAttach(email: EmailRecord): EmailRecord {
    const result = resolveThreadId(this.db!, {
      id: email.id,
      messageId: email.messageId,
      threadId: email.threadId,
      subject: email.subject,
      fromAddress: email.fromAddress,
      toAddress: email.toAddress,
      ccAddress: email.ccAddress,
      date: email.date,
      inReplyTo: email.inReplyTo,
      references: (email as any).references ?? null,
      // Bulk/list mail (tagged at ingest) is excluded from the subject fallback.
      isBulk: (email.tags || '').includes('|bulk|'),
    }, { selfAddresses: this.selfAddresses });
    if (result.threadId !== email.threadId) {
      // Per-email reattach — TRACE (fires thousands of times on a large sync, so
      // it's dropped even in debug mode; set level=trace to see it).
      log.trace(`reattach ${email.id} ${messageIdForLog(email.threadId)} → ${messageIdForLog(result.threadId)} (via ${result.via})`);
      email.threadId = result.threadId;
    }
    return email;
  }

  /**
   * One conversation from all those the stored email names (see the resolver's
   * `joinNamedThreads`). Mutates `email.threadId`; returns the threads that
   * were emptied.
   */
  private joinNamedThreads(email: EmailRecord): string[] {
    const { threadId, previousThreadIds } = joinNamedThreads(this.db!, email);
    email.threadId = threadId;
    return previousThreadIds;
  }

  /**
   * Mirror the sync existing-email path for a duplicate message_id:
   * add the folder's path tag to the already-stored row.
   */
  private linkExistingEmailToFolder(existing: { id: string; tags: string }, folderId: string): void {
    const folder = this.db!.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as { path: string } | undefined;
    if (!folder) return;
    const { addTag } = require('./repositories/email-repository');
    const newTags = addTag(existing.tags || '||', folder.path);
    if (newTags !== existing.tags) {
      this.db!.prepare('UPDATE emails SET tags = ? WHERE id = ?').run(newTags, existing.id);
    }
  }

  async insertEmail(email: EmailRecord): Promise<void> {
    this.ensureInitialized();

    const insert = this.db!.transaction(() => {
      // Dedupe on message_id (smtp-handlers relies on this when the
      // IMAP copy of a locally-written sent row arrives later) — link
      // the existing row to the folder instead of throwing on UNIQUE.
      if (email.messageId) {
        const existing = this.db!.prepare('SELECT id, tags FROM emails WHERE message_id = ?')
          .get(email.messageId) as { id: string; tags: string } | undefined;
        if (existing) {
          this.linkExistingEmailToFolder(existing, email.folderId);
          return;
        }
      }

      this.resolveAndAttach(email);
      // Ensure the threads row exists BEFORE inserting the email
      // (foreign_keys = ON — a new-thread insert would throw FK).
      const existingThread = this.db!.prepare('SELECT id FROM threads WHERE id = ?').get(email.threadId);
      if (!existingThread) {
        this.db!.prepare(`
          INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date, message_count)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(email.threadId, email.subject || '(No Subject)', email.id, email.id, email.date, 1);
      }
      this.emailRepo.insertSync(email);

      // Out-of-order: any orphan whose in_reply_to == my message_id
      // gets pulled into my thread.
      if (email.messageId) {
        const merged = reattachOrphans(this.db!, email.messageId, email.threadId);
        if (merged.changes > 0) {
          log.trace(`reattached ${merged.changes} orphan(s) under ${messageIdForLog(email.threadId)}`);
          for (const prevId of merged.previousThreadIds) {
            recomputeThreadRow(this.db!, prevId);
          }
        }
      }
      for (const prevId of this.joinNamedThreads(email)) recomputeThreadRow(this.db!, prevId);
      recomputeThreadRow(this.db!, email.threadId);
    });

    insert();
    this.scheduleReadModelDrain();
  }

  /** Answers the ids of what is no new mail: it left another folder of this mailbox a while ago. */
  async insertEmailBatch(emails: EmailRecord[]): Promise<string[]> {
    this.ensureInitialized();

    // Sort by date (oldest first) so parents land before children.
    // resolveAndAttach does a DB lookup on each email — for an in-batch parent
    // to be findable by its child, the parent must already be inserted.
    // Inserting in chronological order means any reply has its predecessor in
    // the DB by the time we resolve its thread_id. Sorted ONCE up front so we
    // can commit in chunks below: an earlier chunk's parents are already durable
    // before a later chunk's children resolve against them.
    const sortedAll = [...emails].sort((a, b) => a.date - b.date);

    // better-sqlite3 is synchronous, so one transaction over the whole batch
    // blocks the event loop for its entire duration — bad on initial sync
    // (thousands of messages). Commit in bounded chunks (each its own
    // transaction) and yield between chunks so IMAP/IPC/UI keep running.
    // At-least-once ingest is idempotent (message_id dedup), so a partial batch
    // on error is safe/resumable rather than the old all-or-nothing rollback.
    const CHUNK_SIZE = 100;

    const roles = readMailRoles(this.db!);
    const wasHere = this.db!.prepare<[string], { in_counts: number; tags: string | null; folder_id: string | null }>(
      'DELETE FROM temp.departed_mail WHERE message_id = ? RETURNING in_counts, tags, folder_id',
    );
    const movedHere: string[] = [];
    const insertChunk = this.db!.transaction((chunk: EmailRecord[]) => {
      // Resolve + insert one email at a time, in order.
      const inserted: EmailRecord[] = [];
      const uncounted: Array<[EmailRecord, Uncounted]> = [];
      const orphanSourceThreads = new Set<string>();
      for (const email of chunk) {
        // Tolerate duplicate message_ids (re-delivered messages, or two
        // no-Message-ID emails defaulted to the same id upstream) — a
        // plain INSERT would roll back the WHOLE batch on UNIQUE. Link
        // the existing row to the folder like the sync existing-email
        // path and skip. Also catches in-batch dupes (the first copy is
        // visible to this SELECT inside the transaction).
        if (email.messageId) {
          const existing = this.db!.prepare('SELECT id, tags FROM emails WHERE message_id = ?')
            .get(email.messageId) as { id: string; tags: string } | undefined;
          if (existing) {
            this.linkExistingEmailToFolder(existing, email.folderId);
            continue;
          }
        }
        this.resolveAndAttach(email);
        // Ensure the threads row exists BEFORE inserting the email
        // (FK CASCADE means we need it on disk first).
        const existingThread = this.db!.prepare('SELECT id FROM threads WHERE id = ?').get(email.threadId);
        if (!existingThread) {
          this.db!.prepare(`
            INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date, message_count)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(email.threadId, email.subject || '(No Subject)', email.id, email.id, email.date, 1);
        }
        this.emailRepo.insertSync(email);
        if (giveBackDeparted(this.db!, email)) movedHere.push(email.id);
        inserted.push(email);
        // Stored again after it was moved or its folder renumbered: it is in
        // everyone's counts already, unless they were recounted without it.
        const before = email.messageId ? wasHere.get(email.messageId) : undefined;
        if (!before?.in_counts) uncounted.push([email, before ? 'back' : 'new']);
        // Moved to Trash in another program: the user deleted this sender's mail.
        if (before && email.fromAddress && roles.isTrash(email.tags, email.folderId) && !roles.isTrash(before.tags, before.folder_id)) {
          this.contactRepo.upsertSenderStatsSync({ email: email.fromAddress, deletedCount: 1, eventDate: email.date });
        }
        // Moved into Spam or out of it there: its sender is a contact no more, or again.
        if (before && email.fromAddress) noteRefiledMail(this.db!, email.fromAddress, before, email);
        // Pull any orphans (children whose in_reply_to == this.messageId
        // that landed earlier under their own standalone thread_id) and
        // remember which threads they came from so those get recomputed.
        if (email.messageId) {
          const merged = reattachOrphans(this.db!, email.messageId, email.threadId);
          for (const prevId of merged.previousThreadIds) {
            orphanSourceThreads.add(prevId);
          }
        }
        for (const prevId of this.joinNamedThreads(email)) orphanSourceThreads.add(prevId);
      }
      // Before the counting below reads it: mail that came to Trash from Spam is still spam.
      judgeRefiledMail(this.db!);

      // Recompute thread metadata for every thread_id touched —
      // including the threads orphans were pulled OUT of (husks with
      // zero emails left get deleted by recomputeThreadRow).
      const touchedThreads = new Set(inserted.map(e => e.threadId));
      for (const prevId of orphanSourceThreads) {
        touchedThreads.add(prevId);
      }
      const folders = conversationFoldersIn(this.db!);
      for (const threadId of touchedThreads) {
        recomputeThreadRow(this.db!, threadId, folders);
      }
      return uncounted;
    });

    // Only mail stored by THIS call: what the mailbox already had was counted
    // when it first arrived, and counting it again showed people who wrote once
    // as "2 emails".
    const stored: EmailRecord[] = [];
    try {
      for (let i = 0; i < sortedAll.length; i += CHUNK_SIZE) {
        const uncounted = insertChunk(sortedAll.slice(i, i + CHUNK_SIZE));
        for (const [email, why] of uncounted) this.uncountedMail.set(email.id, why);
        stored.push(...uncounted.map(([email]) => email));
        // Let the event loop breathe between chunks (skip the yield after the
        // last chunk — nothing waits on it).
        if (i + CHUNK_SIZE < sortedAll.length) {
          await yieldToEventLoop();
        }
      }

      // New mail dirties its thread like any tag write; settle the badge now,
      // not on the next safety pump.
      this.scheduleReadModelDrain();
    } finally {
      // Also when a later chunk failed: the chunks before it are stored, and the
      // retry finds them already known, so nobody else would ever count them.
      if (stored.length > 0) this.countLater(stored.map(({ id }) => id), async () => stored);
    }
    return movedHere;
  }

  /** Do this after any counting already under way. A failure is the caller's, and holds nothing up. */
  private afterContactWork<T>(work: () => Promise<T>): Promise<T> {
    const job = this.contactWork.then(work);
    this.contactWork = job.then(() => undefined, () => undefined);
    return job;
  }

  /** Count mail that is in `uncountedMail` for the people in it. Never throws, and nobody waits for it. */
  private countLater(ids: string[], load: () => Promise<EmailRecord[]>): void {
    void this.afterContactWork(async () => {
      try {
        await this.autoExtractContacts(await load());
      } catch (error) {
        log.error('[Storage] Failed to auto-extract contacts:', errorDiagnostic(error));
      } finally {
        for (const id of ids) this.uncountedMail.delete(id);
      }
    });
  }

  /**
   * Count the people of one message that was stored without insertEmailBatch:
   * the copy of a mail the app just sent. Its Sent-folder sync finds it already
   * known, so without this nobody the user writes to from the app is counted,
   * or becomes a contact. Call it once, right after the row was added.
   */
  countSentCopy(id: string): void {
    this.uncountedMail.set(id, 'sent');
    this.countLater([id], async () => {
      const email = await this.getEmail(id);
      return email ? [email] : [];
    });
  }

  /** Has mail left this mailbox that the counts still hold? Then they need a recount. */
  hasMailLeftCounts(): boolean {
    this.ensureInitialized();
    return this.db!.prepare('SELECT 1 FROM temp.departed_mail WHERE in_counts = 1 LIMIT 1').get() !== undefined;
  }

  /**
   * Count this mailbox's mail again, each stored message once, and write the
   * numbers as totals: this account's share of each contact, and the contact's
   * own numbers as the sum over all accounts. Running it again changes nothing.
   *
   * `create` is the user's Scan: it also adds the people the directory does not
   * have, and restates everything known about each sender. Without it, it is
   * the correction that runs by itself: it only touches contacts that exist, and
   * leaves replies and deletions alone, which also hold what the user did with
   * mail that is no longer stored.
   *
   * `formerKeys`: see ContactRepository.writeMailCounts.
   */
  async recountContacts(
    { create = false, formerKeys = [] }: { create?: boolean; formerKeys?: readonly string[] } = {},
  ): Promise<{ scanned: number; changed: number }> {
    this.ensureInitialized();
    return this.afterContactWork(async () => {
      // Gone before anything is read, so the new numbers are without them.
      const gone = this.db!.prepare('SELECT message_id FROM temp.departed_mail').pluck().all();
      // Moves whose counting failed count here too, as what they were: spam that was deleted.
      judgeRefiledMail(this.db!);
      forgetGoneTrashedSpam(this.db!);
      const tally = await tallyMail(() => this.db!, { skip: this.uncountedMail, full: create });
      // Scan restates everything, so mail that comes back later is new to it. The
      // correction keeps what the user did with mail that is gone (their
      // replies), so there it must not be added a second time.
      this.db!.prepare(`
        ${create ? 'DELETE FROM temp.departed_mail' : 'UPDATE temp.departed_mail SET in_counts = 0'}
         WHERE message_id IN (SELECT value FROM json_each(?))
      `).run(JSON.stringify(gone));
      try {
        const changed = await this.contactRepo.writeMailCounts(tally.contacts, {
          create,
          // Before the account was known, this database was filed under its file name.
          formerKeys: [...formerKeys, basename(this.config.dbPath)],
          spamSenders: tally.spamSenders,
        });
        const senders = [...tally.senders].map(([email, counts]) => ({ email, ...counts }));
        if (create) await this.contactRepo.setSenderStatsCounts(senders);
        else await this.contactRepo.correctReceivedCounts(senders);
        return { scanned: tally.scanned, changed };
      } catch (error) {
        // Not written, or half: the counts may still hold them, so ask for another recount.
        this.db!.prepare(`
          INSERT INTO temp.departed_mail (message_id, in_counts) SELECT value, 1 FROM json_each(?) WHERE true
          ON CONFLICT(message_id) DO UPDATE SET in_counts = 1
        `).run(JSON.stringify(gone));
        throw error;
      }
    });
  }

  private async autoExtractContacts(emails: EmailRecord[]): Promise<void> {
    const roles = readMailRoles(this.db!);

    // Wrap the entire extraction pass in ONE better-sqlite3 transaction so
    // it commits (and fsyncs) once instead of once per statement. A large
    // sync would otherwise fire 40-60K individually-durable SELECT+UPSERTs.
    // The callback must be synchronous, so it calls the repo's *Sync methods.
    const extract = this.db!.transaction((batch: EmailRecord[]) => {
      for (const email of batch) {
        const why = this.uncountedMail.get(email.id);
        const tags = email.tags || '||';
        const isSentFolder = roles.isSent(tags, email.folderId);
        // Mail in Spam makes nobody a contact. The sender's own statistics still count it.
        if (!isSentFolder && roles.isSpam(tags, email.folderId, email.messageId)) this.contactRepo.noteSpamSenderSync(email.fromAddress);
        else this.contactRepo.extractFromEmailSync(email, isSentFolder ? 'sent' : 'received');

        if (isSentFolder && email.toAddress) {
          if (why === 'back') continue;
          const isReply = why !== 'sent' && (!!email.inReplyTo || (email.subject || '').match(/^Re:/i) !== null);
          const recipients = new Set(parseAddresses(email.toAddress).map((to) => to.trim().toLowerCase()));
          for (const addr of recipients) {
            this.contactRepo.upsertSenderStatsSync({
              email: addr,
              sentToCount: 1,
              eventDate: email.date,
              ...(isReply ? { repliedCount: 1 } : {}),
            });
          }
        } else if (!isSentFolder && email.fromAddress) {
          const isRead = hasTag(tags, 'read');
          const isTrashFolder = why !== 'back' && roles.isTrash(tags, email.folderId);
          this.contactRepo.upsertSenderStatsSync({
            email: email.fromAddress,
            receivedCount: 1,
            eventDate: email.date,
            ...(isRead ? { readCount: 1 } : {}),
            ...(isTrashFolder ? { deletedCount: 1 } : {}),
          });
        }
      }
    });

    // Commit in chunks (each its own transaction) and yield between them, same
    // as insertEmailBatch — this is a second synchronous pass over the batch, so
    // over a large sync it would otherwise block the loop on its own.
    const CHUNK_SIZE = 100;
    for (let i = 0; i < emails.length; i += CHUNK_SIZE) {
      extract(emails.slice(i, i + CHUNK_SIZE));
      if (i + CHUNK_SIZE < emails.length) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  async updateEmail(id: string, updates: Partial<EmailRecord>): Promise<void> {
    this.ensureInitialized();

    // Track read tag transitions for sender_stats.read_count
    if (updates.tags) {
      const existing = await this.emailRepo.get(id);
      if (existing?.fromAddress) {
        const wasRead = hasTag(existing.tags, 'read');
        const nowRead = hasTag(updates.tags, 'read');
        if (nowRead && !wasRead) {
          this.contactRepo.upsertSenderStats({ email: existing.fromAddress, readCount: 1 }).catch(() => {});
        } else if (!nowRead && wasRead) {
          this.contactRepo.upsertSenderStats({ email: existing.fromAddress, readCount: -1 }).catch(() => {});
        }
      }
    }

    await this.emailRepo.update(id, updates);
    this.scheduleReadModelDrain();
  }

  /**
   * Batched tag-only update for many emails in ONE transaction (one WAL commit
   * instead of N). Used by the bulk mark-read/unread/star handler. Unlike
   * `updateEmail` this does NOT re-`SELECT` each row (the caller already has the
   * old tags), so bulk-marking N emails is N prepared UPDATEs inside a single
   * transaction rather than N × (SELECT + UPDATE + implicit commit).
   *
   * Read transitions (for sender read-count stats) are passed in by the caller —
   * we aggregate the net per-sender delta and apply it best-effort AFTER the
   * transaction, off the hot path.
   */
  async bulkUpdateTags(
    updates: Array<{ id: string; tags: string; fromAddress?: string; wasRead?: boolean; nowRead?: boolean }>,
  ): Promise<void> {
    this.ensureInitialized();
    if (updates.length === 0) return;
    const db = this.db!;
    const stmt = db.prepare('UPDATE emails SET tags = ? WHERE id = ?');
    const applyChunk = db.transaction((rows: typeof updates) => {
      for (const r of rows) stmt.run(r.tags, r.id);
    });
    // better-sqlite3 is synchronous, so one transaction over a huge selection
    // (e.g. "select all → mark read" on a big mailbox) blocks the main-process
    // event loop for its whole duration, stalling IMAP IDLE / other IPC. Commit
    // in bounded chunks and yield between them — mirrors insertEmailBatch. The
    // op is idempotent, so a partial apply on error is safe.
    const CHUNK_SIZE = 500;
    for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
      applyChunk(updates.slice(i, i + CHUNK_SIZE));
      if (i + CHUNK_SIZE < updates.length) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    this.scheduleReadModelDrain();

    // Aggregate net read-count deltas per sender (best-effort; never blocks).
    const deltas = new Map<string, number>();
    for (const r of updates) {
      if (!r.fromAddress || r.wasRead === undefined || r.nowRead === undefined) continue;
      if (r.nowRead && !r.wasRead) deltas.set(r.fromAddress, (deltas.get(r.fromAddress) || 0) + 1);
      else if (!r.nowRead && r.wasRead) deltas.set(r.fromAddress, (deltas.get(r.fromAddress) || 0) - 1);
    }
    for (const [email, delta] of deltas) {
      if (delta !== 0) this.contactRepo.upsertSenderStats({ email, readCount: delta }).catch(() => {});
    }
  }

  async getEmail(id: string): Promise<EmailRecord | null> {
    this.ensureInitialized();
    return this.emailRepo.get(id);
  }

  setServerCategories(emailId: string, categories: string[], gmailImportant?: boolean | null): void {
    this.ensureInitialized();
    this.emailRepo.setServerCategories(emailId, categories, gmailImportant, this.serverKeepsCategories());
    this.scheduleReadModelDrain();
  }

  private serverKeepsCategories: () => boolean = () => true;

  setServerKeepsCategories(keeps: () => boolean): void {
    this.serverKeepsCategories = keeps;
  }

  setEmailManualImportance(emailId: string, important: boolean): void {
    this.ensureInitialized();
    this.emailRepo.setManualImportance(emailId, important);
    this.scheduleReadModelDrain();
  }

  setEmailManualCategories(emailId: string, categories: string[] | null): void {
    this.ensureInitialized();
    this.emailRepo.setManualCategories(emailId, categories);
    this.scheduleReadModelDrain();
  }

  async getEmailByMessageId(messageId: string): Promise<EmailRecord | null> {
    this.ensureInitialized();
    return this.emailRepo.getByMessageId(messageId);
  }

  async getEmailByFolderAndUid(folderId: string, uid: number): Promise<EmailRecord | null> {
    this.ensureInitialized();
    return this.emailRepo.getByFolderAndUid(folderId, uid);
  }

  async getEmailIdsByFolderAndUids(folderId: string, uids: number[]): Promise<Array<{ id: string; uid: number }>> {
    this.ensureInitialized();
    return this.emailRepo.getIdsByFolderAndUids(folderId, uids);
  }

  async getEmailsByMessageIds(messageIds: string[]): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.emailRepo.getByMessageIds(messageIds);
  }

  async getEmailsByIds(ids: string[]): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.emailRepo.getByIds(ids);
  }

  async getIncompleteEmails(limit: number): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.emailRepo.getIncomplete(limit);
  }

  async deleteEmail(id: string): Promise<void> {
    this.ensureInitialized();
    await this.emailRepo.delete(id);
    this.scheduleReadModelDrain();
  }

  async deleteEmails(ids: string[]): Promise<void> {
    this.ensureInitialized();
    await this.emailRepo.deleteMany(ids);
    this.scheduleReadModelDrain();
  }

  /**
   * Drop every email's membership of `folderId`, returning how many rows were
   * affected.
   *
   * NOT a blind `DELETE ... WHERE instr(tags, '|path|')`: that also destroyed
   * multi-folder (Gmail-label) rows which still live in OTHER folders — one
   * UIDVALIDITY change on a mirror folder wiped mail out of every folder it
   * belonged to. Unlink-or-delete keeps rows that survive elsewhere (dropping
   * only this folder's tag, repointing the primary) and hard-deletes only rows
   * that belong to no other folder. Rows with no server UID (local drafts, sent
   * copies not yet on the server) are never touched — see
   * `FolderRepository.invalidateFolderMembership`.
   */
  async deleteEmailsByFolder(folderId: string): Promise<number> {
    this.ensureInitialized();
    const { unlinked, deleted } = await this.folderRepo.invalidateFolderMembership(folderId);
    return unlinked + deleted;
  }

  async markSentEmailsAsRead(): Promise<number> {
    this.ensureInitialized();
    return this.emailRepo.markSentAsRead();
  }

  async getAllEmails(options: { limit?: number; offset?: number } = {}): Promise<EmailRecord[]> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getAll(options);
  }

  async getImportantEmails(options: { limit?: number; offset?: number; priorityFirst?: boolean } = {}): Promise<EmailRecord[]> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getImportant(options);
  }

  async getStarredEmails(options: { limit?: number; offset?: number } = {}): Promise<EmailRecord[]> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getStarred(options);
  }

  /** The Snoozed view's rows, as EMAILS — the same shape every other listing
   *  hands the renderer, so the view does not have to fetch each message back
   *  one IPC call at a time. `limit`/`offset` count conversations. */
  async getSnoozedEmailRecords(options: { limit?: number; offset?: number } = {}): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.emailRepo.getSnoozed(options);
  }

  async getAllCount(): Promise<number> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getAllCount();
  }

  async countEmailsInFolder(folderId: string, options: { filter?: ViewFilter; categoryTag?: string } = {}): Promise<number> {
    this.ensureInitialized();
    return this.emailRepo.countByFolder(folderId, options);
  }

  async getImportantCount(): Promise<number> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getImportantCount();
  }

  async getStarredCount(): Promise<number> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getStarredCount();
  }

  async getUnreadImportantCount(): Promise<number> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getUnreadImportantCount();
  }

  // ========== Section Queries (per-section independent pagination) ==========

  async getEmailsBySection(filter: string, options: SectionPageOptions): Promise<EmailRecord[]> {
    return this.getConversationRows((await this.getSectionRanks(filter, options)).map((rank) => rank.threadId), options.folderPath);
  }

  /** A section page without its messages, for merging the pages of several accounts. */
  async getSectionRanks(filter: string, options: SectionPageOptions): Promise<ThreadRank[]> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.sectionRanks(filter, options);
  }

  /** The list rows of these conversations: every message of each, newest first. */
  async getConversationRows(threadIds: string[], folderPath?: string): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.emailRepo.getConversationRows(threadIds, folderPath);
  }

  async getSectionCount(filter: string, folderPath?: string, viewFilter?: ViewFilter): Promise<number> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getSectionCount(filter, folderPath, viewFilter);
  }

  async getSectionCounts(filters: string[], folderPath?: string, viewFilter?: ViewFilter): Promise<Record<string, number>> {
    this.ensureInitialized();
    this.catchUpReadModel();
    const counts: Record<string, number> = {};
    for (const filter of filters) {
      counts[filter] = await this.emailRepo.getSectionCount(filter, folderPath, viewFilter);
    }
    return counts;
  }

  async searchEmails(query: SearchQuery): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.searchRepo.search(query);
  }

  /** Total matching messages, or matching conversations with collapseThreads.
   * Ignores limit/offset so the paginator counts the same unit its page uses. */
  async searchEmailsCount(query: SearchQuery): Promise<number> {
    this.ensureInitialized();
    return this.searchRepo.count(query);
  }

  /** Of the UIDs a mail server matched in a folder, the emails to take on its word (SearchQuery.serverMatchIds). */
  serverMatchedEmailIds(folderId: string, uids: readonly number[], text?: string): string[] {
    this.ensureInitialized();
    return uids.length > 0 ? this.searchRepo.serverMatches(folderId, uids, text) : [];
  }

  async getEmailsByFolder(folderId: string, options: PaginationOptions & { categoryTag?: string; collapseThreads?: boolean }): Promise<EmailRecord[]> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return this.emailRepo.getByFolder(folderId, options);
  }

  /** One page of a folder's conversations, each with its messages in that folder, and how many there are. */
  async getFolderConversations(folderPath: string, options: { limit: number; offset: number }): Promise<{ emails: EmailRecord[]; total: number }> {
    this.ensureInitialized();
    this.catchUpReadModel();
    return {
      emails: this.emailRepo.getFolderConversations(folderPath, options),
      total: this.emailRepo.countFolderConversations(folderPath),
    };
  }

  /** Thread-grained "of N" denominator for a folder view, matching
   *  getByFolder's read-model (thread) pagination. Returns null when the
   *  read-model isn't ready (getByFolder then paginates by message, so the
   *  caller keeps the legacy message-count total). */
  async getFolderThreadCount(folderPath?: string, viewFilter?: ViewFilter): Promise<number | null> {
    this.ensureInitialized();
    this.catchUpReadModel();
    if (!this.emailRepo.readModelReadsEnabled()) return null;
    const folderId = this.emailRepo.folderIdForPath(folderPath);
    if (!folderId) return null;
    return this.emailRepo.countFolderFast(folderId, viewFilter);
  }

  async getEmailsByThread(threadId: string, openFolderPath?: string): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.emailRepo.getByThread(threadId, openFolderPath);
  }

  // ---- Conversation membership (core predicate; see EmailRepository) ----

  /** Every row of a thread, drafts and Trash copies included — light columns, no bodies. */
  getThreadLightRowsSync(threadId: string): ConversationLightRow[] {
    this.ensureInitialized();
    return this.emailRepo.getThreadLightRowsSync(threadId);
  }

  /** The conversation's members (never a draft) as light rows, in conversation order. */
  getConversationMemberRowsSync(threadId: string): ConversationLightRow[] {
    this.ensureInitialized();
    return this.emailRepo.getConversationMemberRowsSync(threadId);
  }

  /** The conversation's members as full records, in conversation order. */
  getConversationMembers(threadId: string): EmailRecord[] {
    this.ensureInitialized();
    return this.emailRepo.getConversationMembers(threadId);
  }

  /** The first-email split key: the first member and its STORED raw body's fingerprint. */
  firstMemberKeySync(threadId: string): FirstSplitKey | null {
    this.ensureInitialized();
    return this.emailRepo.firstMemberKeySync(threadId);
  }

  /** Does the email's conversation hold a (non-draft, non-Trash) member after it? Undated email: any other member. */
  hasNewerMember(threadId: string, emailId: string): boolean {
    this.ensureInitialized();
    return this.emailRepo.hasNewerMember(threadId, emailId);
  }

  /**
   * Does the thread hold a live draft the USER is writing? The agent's own
   * saved drafts (their Message-IDs recorded on the decision) do not count;
   * nor do drafts in Trash, `\Deleted` ones or Sent copies. The auto-drafter's
   * gate: it must not write a reply over one the user already started.
   */
  hasLiveUserDraft(threadId: string): boolean {
    this.ensureInitialized();
    return this.emailRepo.hasLiveUserDraftSync(threadId, this.agentRepo.agentDraftKeysForThread(threadId));
  }

  // ---- First-email split cache (v97; rules in core utils/first-split) ----

  /** The stored split row for a thread, whatever key it was computed for, or null. */
  getFirstSplitSync(threadId: string): FirstSplitRow | null {
    this.ensureInitialized();
    return this.firstSplitRepo.getSync(threadId);
  }

  /**
   * Store a run's result — in ONE immediate transaction that first recomputes
   * the thread's current key from the live rows:
   *
   *   * the first email, or its stored body, changed since the run read it →
   *     `{ applied: false, reason: 'stale' }`, nothing written (a raced or
   *     interrupted run must never cache a split of an email that is no longer
   *     first, nor one of a body since re-healed);
   *   * a malformed payload → `invalid`;
   *   * a failure or skip over a usable split for the same key → `kept`;
   *   * otherwise the whole row is replaced (see `FirstSplitRepository.saveSync`).
   *
   * The write uses the RECOMPUTED key, so the stored row id is the current one.
   */
  saveFirstSplit(request: FirstSplitSaveRequest, now: number = Math.floor(Date.now() / 1000)): FirstSplitSaveResult {
    this.ensureInitialized();
    const input = validateFirstSplitSave(request);
    if (!input || !request.key || typeof request.key.threadId !== 'string') {
      return { applied: false, reason: 'invalid' };
    }
    const save = this.db!.transaction((): FirstSplitSaveResult => {
      const current = this.emailRepo.firstMemberKeySync(request.key.threadId);
      if (!current || !isSameFirstSplitKey(current, request.key)) return { applied: false, reason: 'stale' };
      return this.firstSplitRepo.saveSync(current, input, now);
    });
    return save.immediate();
  }

  /** Drop one thread's split (e.g. its first email's body was re-healed). */
  deleteFirstSplit(threadId: string): boolean {
    this.ensureInitialized();
    return this.firstSplitRepo.deleteSync(threadId);
  }

  /**
   * Drop every row of this account's split cache. Returns how many rows went
   * and how many of them were saved splits (bookkeeping rows are not).
   */
  clearAllFirstSplits(): FirstSplitClearCounts {
    this.ensureInitialized();
    return this.firstSplitRepo.clearAll();
  }

  /**
   * Threads the background first-split job should look at (see
   * `FirstSplitRepository.listCandidates`): every pre-selected thread is
   * confirmed against the membership predicate, and only confirmed ones the
   * caller's `options.accept` takes count against `scanLimit`.
   */
  listFirstSplitCandidates(options: FirstSplitCandidateOptions): FirstSplitCandidate[] {
    this.ensureInitialized();
    return this.firstSplitRepo.listCandidates(options, (threadId) => {
      const first = this.emailRepo.getConversationMemberRowsSync(threadId)[0];
      return first ? { id: first.id, key: firstMemberKeyOf(first) } : null;
    });
  }

  /**
   * Record `skipped` (quote count unknown) for each thread under its CURRENT
   * key, in one immediate transaction, and return how many rows were written.
   * The scheduler's way to retire a candidate it will never nominate (no
   * reply/forward evidence): with a current row the thread leaves the
   * candidate scan for good, until its first email changes or the split
   * version moves on. An on-open run is unaffected (`skipped` may still run
   * when the chat rules say the email is eligible).
   *
   * The same guards as {@link saveFirstSplit}: a thread with no member (only
   * drafts, or gone) is left alone, and a usable split for the current key is
   * kept (core `shouldReplace`) — so a raced renderer split always wins.
   */
  skipFirstSplits(threadIds: readonly string[], now: number = Math.floor(Date.now() / 1000)): number {
    this.ensureInitialized();
    if (threadIds.length === 0) return 0;
    const skip = this.db!.transaction((): number => {
      let written = 0;
      for (const threadId of threadIds) {
        const current = this.emailRepo.firstMemberKeySync(threadId);
        if (!current) continue;
        const result = this.firstSplitRepo.saveSync(current, {
          status: 'skipped', parts: null, errorKind: null, quoteCount: null, modelUsed: null,
        }, now);
        if (result.applied) written += 1;
      }
      return written;
    });
    return skip.immediate();
  }

  async fullTextSearch(query: string, options?: SearchQuery): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.searchRepo.search({
      ...options,
      query,
      limit: options?.limit || 100,
    });
  }

  /** Rebuild the FTS5 search index */
  async rebuildSearchIndex(): Promise<void> {
    this.ensureInitialized();
    this.searchRepo.rebuildIndex();
  }

  /** Get search term suggestions */
  getSearchSuggestions(partial: string): string[] {
    this.ensureInitialized();
    return this.searchRepo.suggestTerms(partial);
  }

  async getRecentEmails(options: { sinceTimestamp: number; limit?: number }): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.emailRepo.getRecent(options);
  }

  // ========== Folder Operations ==========

  async syncFolders(folders: FolderRecord[]): Promise<void> {
    this.ensureInitialized();
    if (await this.folderRepo.sync(folders) > 0) this.scheduleReadModelDrain();
  }

  async getFolders(): Promise<FolderRecord[]> {
    this.ensureInitialized();
    return this.folderRepo.getAll();
  }

  async getFolder(id: string): Promise<FolderRecord | null> {
    this.ensureInitialized();
    return this.folderRepo.get(id);
  }

  async getFolderByPath(path: string): Promise<FolderRecord | null> {
    this.ensureInitialized();
    return this.folderRepo.getByPath(path);
  }

  async updateFolder(id: string, updates: Partial<FolderRecord>): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.update(id, updates);
  }

  async renameFolder(id: string, to: { path: string; name: string }): Promise<boolean> {
    this.ensureInitialized();
    const isRenamed = await this.folderRepo.rename(id, to);
    if (isRenamed) this.scheduleReadModelDrain();
    return isRenamed;
  }

  async deleteFolder(id: string): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.delete(id);
  }

  async linkEmailToFolder(emailId: string, folderId: string, uid?: number, flags?: string[]): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.linkEmail(emailId, folderId, uid, flags);
  }

  async refileLocalRows(fromFolderId: string, toFolderId: string): Promise<number> {
    this.ensureInitialized();
    return this.folderRepo.refileLocalRows(fromFolderId, toFolderId);
  }

  async unlinkEmailFromFolder(emailId: string, folderId: string): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.unlinkEmail(emailId, folderId);
  }

  async unlinkOrDeleteEmailsFromFolder(emailIds: string[], folderId: string): Promise<{ unlinked: number; deleted: number }> {
    this.ensureInitialized();
    return this.folderRepo.unlinkOrDeleteFromFolder(emailIds, folderId);
  }

  async invalidateFolderMembership(folderId: string): Promise<{ unlinked: number; deleted: number; kept: number }> {
    this.ensureInitialized();
    return this.folderRepo.invalidateFolderMembership(folderId);
  }

  async releaseFolderUids(folderId: string): Promise<{ released: number }> {
    this.ensureInitialized();
    return this.folderRepo.releaseFolderUids(folderId);
  }

  async rowsAwaitingUid(folderId: string): Promise<Array<{ id: string; messageId: string }>> {
    this.ensureInitialized();
    return this.folderRepo.rowsAwaitingUid(folderId);
  }


  async getEmailFolders(emailId: string): Promise<{ folderId: string; uid: number | null; flags: string[] }[]> {
    this.ensureInitialized();
    return this.folderRepo.getEmailFolders(emailId);
  }

  async getEmailWithFolders(messageId: string): Promise<{ email: EmailRecord; folders: string[] } | null> {
    this.ensureInitialized();
    const email = await this.getEmailByMessageId(messageId);
    if (!email) return null;
    const folderLinks = await this.getEmailFolders(email.id);
    return { email, folders: folderLinks.map(f => f.folderId) };
  }

  async updateEmailFolderFlags(emailId: string, folderId: string, flags: string[]): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.updateEmailFolderFlags(emailId, folderId, flags);
  }

  async getEmailsByFolderViaJunction(folderId: string, options: PaginationOptions): Promise<EmailRecord[]> {
    this.ensureInitialized();
    // Junction table removed — all queries are tags-based now
    return this.emailRepo.getByFolder(folderId, options);
  }

  /**
   * Lightweight {id, uid} for EVERY email whose PRIMARY folder is `folderId` and
   * that carries a server UID. Used by non-CONDSTORE deletion detection to diff
   * the WHOLE folder's local UIDs against the server's full UID set — the recent
   * (200) window missed server-side deletions of OLD mail (they orphaned locally
   * as ghost rows). Indexed by folder_id, so it's a cheap id+uid scan, not a
   * full-record load.
   */
  async getEmailUidsInFolder(folderId: string): Promise<Array<{ id: string; uid: number }>> {
    this.ensureInitialized();
    return this.emailRepo.getUidsInFolder(folderId);
  }

  /**
   * Lightweight `{id, uid, tags}` for EVERY email whose PRIMARY folder is
   * `folderId` — same row set as `getEmailUidsInFolder`, plus the tags string.
   *
   * This is what IMAP flag reconciliation should page through instead of
   * `getEmailsByFolder`: it reads three small columns off the
   * `(folder_id, uid)` index in keyset pages (never OFFSET), with no
   * THREAD_META subqueries and no body columns, and yields the event loop
   * between pages so a big folder can't stall the main process.
   */
  async getEmailTagsInFolder(folderId: string): Promise<Array<{ id: string; uid: number | null; tags: string; serverCategories?: string[] | null; manualCategories?: string[] | null; gmailCategoriesPending?: boolean; gmailImportant?: boolean | null; manualImportant?: boolean | null }>> {
    this.ensureInitialized();
    return this.emailRepo.getTagsInFolder(folderId);
  }

  /**
   * Count emails carrying `folderPath` as a membership tag — the tag-based
   * membership the folder view renders (includes cross-folder linked messages),
   * used by the addition reconcile to avoid re-fetching already-visible mail.
   */
  async countEmailsWithFolderTag(folderPath: string): Promise<number> {
    this.ensureInitialized();
    return this.emailRepo.countByFolderTag(folderPath);
  }

  /**
   * Count emails FILED in this folder (primary `folder_id`) — the count that
   * separates two names for one mailbox, where the tag count cannot.
   */
  async countEmailsFiledIn(folderId: string): Promise<number> {
    this.ensureInitialized();
    return this.emailRepo.countByPrimaryFolder(folderId);
  }

  async getFolderMembersOutsideUidSpace(
    folderId: string,
    folderPath: string,
  ): Promise<Array<{ id: string; messageId: string; folderId: string; uid: number | null }>> {
    this.ensureInitialized();
    return this.emailRepo.getMembersOutsideUidSpace(folderId, folderPath);
  }

  /**
   * Lowest server UID among emails whose primary folder is `folderId`, or null
   * when none. The historical backfill's starting floor — it pages older mail
   * downward from the oldest UID already stored.
   */
  async getOldestUidInFolder(folderId: string): Promise<number | null> {
    this.ensureInitialized();
    return this.emailRepo.getMinUidInFolder(folderId);
  }

  async getHighestUidInFolder(folderId: string): Promise<number | null> {
    this.ensureInitialized();
    return this.folderRepo.highestUid(folderId);
  }

  async recalculateFolderCounts(folderPaths?: string[]): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.recalculateFolderCounts(folderPaths);
  }

  /**
   * Subscribe to badge changes made by the read-model drain.
   *
   * The drain repairs `folders.unread_count` behind the app's back — that is the
   * point of it — so without a push the corrected number sits in the database
   * while the sidebar keeps showing the stale one until some unrelated action
   * happens to reload folders. This is the wire that closes that gap.
   *
   * One listener, replaceable; pass null to detach. The host decides what to do
   * with it (the Electron main process sends the renderer a badge refresh).
   */
  setFolderCountsListener(listener: ((folderPaths: string[]) => void) | null): void {
    this.folderCountsListener = listener;
  }

  /**
   * Ask the read model to catch up NOW instead of on the next safety pump.
   *
   * The triggers make the rebuild inevitable either way, but "inevitable" was up
   * to 5 SECONDS away: the pump is the only thing that noticed a write nobody
   * scheduled. That is the gap between marking mail read and the badge derived
   * from it settling, so every facade method that writes tags or removes rows
   * calls this. Cheap and idempotent — a drain already running or queued ignores
   * it (see ReadModelMaintainer.schedule).
   *
   * PUBLIC because not every write to `emails` comes through this facade: the
   * draft handlers write and delete their rows on the raw handle (`storage.db`)
   * to stay off the main thread's slow path, and the triggers dirty the thread
   * exactly the same way — but nothing schedules the drain, so the badge they
   * changed sat on the old number until the pump. Anything that writes through
   * `db` directly must call this afterwards.
   */
  scheduleReadModelDrain(): void {
    this.readModel?.schedule();
    this.countRefiledLater();
  }

  /** Whether {@link countRefiledLater} has work in the queue that has not started. */
  private refiledQueued = false;

  /** Mail went into Spam or out of it: put its senders' numbers right, after the counting under way. */
  private countRefiledLater(): void {
    if (this.refiledQueued || !this.db || !hasRefiledMail(this.db)) return;
    this.refiledQueued = true;
    this.afterContactWork(async () => {
      this.refiledQueued = false;
      if (this.db) await countRefiledMail(() => this.db!, this.contactRepo, this.uncountedMail);
    }).catch((error) => log.error('[Storage] Failed to count mail moved into or out of Spam:', errorDiagnostic(error)));
  }

  /**
   * Bring the read model up to date before a list/count read that queries it.
   * Every read the renderer's list is built from goes through this, so a reload
   * issued right after a write — a sync storing new mail, above all — sees that
   * write instead of the projection from before it. See
   * ReadModelMaintainer.catchUp for the bound and why it lives on the read side.
   *
   * Only while reads actually use the projection: before the backfill completes
   * they take the legacy path, which reads `emails` directly and is never stale,
   * so catching up there would only spend each read's budget on the backfill.
   */
  private catchUpReadModel(): void {
    if (this.emailRepo.readModelReadsEnabled()) this.readModel?.catchUp();
  }

  /** Fire the listener. Never allowed to escape: a host whose notification fails
   *  must not break the maintainer that keeps the read model itself correct. */
  private emitFolderCountsChanged(folderPaths: string[]): void {
    if (!this.folderCountsListener) return;
    try {
      this.folderCountsListener(folderPaths);
    } catch (error) {
      log.warn('Folder-counts listener threw:', error);
    }
  }

  /** Scan-free unread_count maintenance for a single read-flag flip (hot path).
   *  See FolderRepository.applyReadFlagDelta. */
  async applyReadFlagToFolderCounts(emailId: string, nowRead: boolean): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.applyReadFlagDelta(emailId, nowRead);
  }

  /** Scan-free unread_count maintenance for a BATCH of read-flag flips (bulk
   *  mark-read/unread, realtime flag sync). See
   *  FolderRepository.applyReadFlagDeltaBatch. */
  async applyReadFlagToFolderCountsBatch(flips: Array<{ emailId: string; nowRead: boolean }>): Promise<void> {
    this.ensureInitialized();
    return this.folderRepo.applyReadFlagDeltaBatch(flips);
  }

  async recalculateStarredCount(): Promise<number> {
    this.ensureInitialized();
    return this.folderRepo.recalculateStarredCount();
  }

  // ========== Thread Operations ==========

  async upsertThread(thread: ThreadRecord): Promise<void> {
    this.ensureInitialized();
    return this.threadRepo.upsert(thread);
  }

  async getThread(id: string): Promise<ThreadRecord | null> {
    this.ensureInitialized();
    return this.threadRepo.get(id);
  }

  async getThreads(options: PaginationOptions): Promise<ThreadRecord[]> {
    this.ensureInitialized();
    return this.threadRepo.getAll(options);
  }

  async rebuildThreads(): Promise<{ emailsUpdated: number; threadsCreated: number }> {
    this.ensureInitialized();
    return this.threadRepo.rebuild();
  }

  async updateThread(id: string, updates: Partial<ThreadRecord>): Promise<void> {
    this.ensureInitialized();
    return this.threadRepo.update(id, updates);
  }

  async deleteThread(id: string): Promise<void> {
    this.ensureInitialized();
    return this.threadRepo.delete(id);
  }

  async insertAttachment(attachment: AttachmentRecord): Promise<void> {
    this.ensureInitialized();
    return this.threadRepo.insertAttachment(attachment);
  }

  async getAttachments(emailId: string): Promise<AttachmentRecord[]> {
    this.ensureInitialized();
    return this.threadRepo.getAttachments(emailId);
  }

  async deleteAttachment(id: string): Promise<void> {
    this.ensureInitialized();
    return this.threadRepo.deleteAttachment(id);
  }

  // ========== Statistics & Maintenance ==========

  /**
   * File occupancy: how much of the database is real data and how much is
   * freelist — pages that hold nothing but are still in the file.
   *
   * SQLite never hands freed pages back to the OS (these DBs run
   * `auto_vacuum = 0`), so after a bulk one-off — the body-table migration, the
   * inline-image rewrite, a full-mailbox re-ingest — the file can be mostly
   * holes. This is the cheap read (three pragmas, no table access) behind the
   * "Compress database" estimate; the reclaim itself is a VACUUM, which runs on
   * a worker thread against a CLOSED handle.
   */
  getPageStats(): DatabasePageStats {
    this.ensureInitialized();
    const pragmaValue = (name: string): number =>
      Number(this.db!.pragma(name, { simple: true })) || 0;

    return {
      pageSize: pragmaValue('page_size'),
      pageCount: pragmaValue('page_count'),
      freelistCount: pragmaValue('freelist_count'),
    };
  }

  async getStats(): Promise<StorageStats> {
    this.ensureInitialized();

    const stats = this.db!.prepare(`
      SELECT
        (SELECT COUNT(*) FROM emails) as totalEmails,
        (SELECT COUNT(*) FROM threads) as totalThreads,
        (SELECT COUNT(*) FROM folders) as totalFolders,
        (SELECT COUNT(*) FROM attachments) as totalAttachments,
        (SELECT COUNT(*) FROM embedding_metadata) as totalEmbeddings
    `).get() as any;

    const dbSize = this.db!.prepare("SELECT page_count * page_size as size FROM pragma_page_count(), pragma_page_size()").get() as any;
    const lastSync = this.db!.prepare('SELECT MAX(last_sync_time) as lastSyncTime FROM folders').get() as any;

    return {
      totalEmails: stats.totalEmails,
      totalThreads: stats.totalThreads,
      totalFolders: stats.totalFolders,
      totalAttachments: stats.totalAttachments,
      totalEmbeddings: stats.totalEmbeddings,
      databaseSize: dbSize.size,
      attachmentsSize: 0,
      lastSyncTime: lastSync.lastSyncTime,
    };
  }

  async vacuum(): Promise<void> {
    this.ensureInitialized();
    this.db!.exec('VACUUM');
  }

  async checkIntegrity(): Promise<boolean> {
    this.ensureInitialized();
    const result = this.db!.prepare('PRAGMA integrity_check').get() as any;
    return result.integrity_check === 'ok';
  }

  // ========== Contact Operations ==========

  async upsertContact(contact: Partial<ContactRecord> & { email: string }): Promise<ContactRecord> {
    this.ensureInitialized();
    return this.contactRepo.upsert(contact);
  }

  async getContactByEmail(email: string): Promise<ContactRecord | null> {
    this.ensureInitialized();
    return this.contactRepo.getByEmail(email);
  }

  async getContact(id: string): Promise<ContactRecord | null> {
    this.ensureInitialized();
    return this.contactRepo.get(id);
  }

  async getContacts(options: PaginationOptions & { search?: string; contactType?: string }): Promise<ContactRecord[]> {
    this.ensureInitialized();
    return this.contactRepo.getAll(options);
  }

  async getContactsCount(search?: string, contactType?: string): Promise<number> {
    this.ensureInitialized();
    return this.contactRepo.getCount(search, contactType);
  }

  async updateContact(id: string, updates: Partial<ContactRecord>): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.update(id, updates);
  }

  async deleteContact(id: string): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.delete(id);
  }

  // ========== Contact Enrichment Operations (v39) ==========

  async getContactEnrichmentCandidates(opts: { minAgeDays?: number; limit?: number; excludeContactIds?: string[] } = {}) {
    this.ensureInitialized();
    return this.contactRepo.getEnrichmentCandidates(opts);
  }

  async applyContactEnrichment(input: import('./repositories/contact-repository').ApplyEnrichmentInput) {
    this.ensureInitialized();
    return this.contactRepo.applyEnrichment(input);
  }

  async applyPhoneClassification(email: string, officePhone: string | null, directPhone: string | null, linkedinUrl: string | null = null): Promise<boolean> {
    this.ensureInitialized();
    return this.contactRepo.applyPhoneClassification(email, officePhone, directPhone, linkedinUrl);
  }

  async applyPersonalUrls(email: string, urls: { twitter?: string | null; website?: string | null; socials?: string[] }): Promise<void> {
    this.ensureInitialized();
    this.contactRepo.applyPersonalUrls(email, urls);
  }

  async applyCompanyUrls(domain: string, urls: { twitter?: string | null; website?: string | null; socials?: string[] }): Promise<void> {
    this.ensureInitialized();
    this.contactRepo.applyCompanyUrls(domain, urls);
  }

  async applyLinkedInUrl(email: string, url: string): Promise<void> {
    this.ensureInitialized();
    this.contactRepo.applyLinkedInUrl(email, url);
  }

  async recordContactEnrichmentWatermark(contactId: string, throughEmailAt: number, review?: import('@sarvinbox/core').ContactEnrichmentReview): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.recordEnrichmentWatermark(contactId, throughEmailAt, review);
  }

  async setContactAvatarCandidate(contactId: string, dataUri: string): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.setAvatarCandidate(contactId, dataUri);
  }

  async confirmContactAvatar(contactId: string): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.confirmAvatar(contactId);
  }

  async markContactAvatarChecked(contactId: string): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.markAvatarChecked(contactId);
  }

  async rejectContactAvatar(contactId: string): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.rejectAvatar(contactId);
  }

  async getContactsNeedingAvatar(limit: number, staleBefore: number) {
    this.ensureInitialized();
    return this.contactRepo.getContactsNeedingAvatar(limit, staleBefore);
  }

  async getContactEnrichmentHistory(contactId: string) {
    this.ensureInitialized();
    return this.contactRepo.getEnrichmentHistory(contactId);
  }

  async getContactsRelatedByPerson(contactId: string) {
    this.ensureInitialized();
    return this.contactRepo.getRelatedByPerson(contactId);
  }

  async getRecentInboundEmailsForContact(email: string, limit = 20, bodyReadyOnly = false) {
    this.ensureInitialized();
    return this.contactRepo.getRecentInboundEmails(email, limit, bodyReadyOnly);
  }

  /** See ContactRepository.countInboundTexts. */
  countInboundTexts(email: string): { mails: number; texts: number } {
    this.ensureInitialized();
    return this.contactRepo.countInboundTexts(email);
  }

  /** Give the user's own addresses their own names in the shared directory; see the repository. */
  repairOwnContactNames(own: ReadonlyMap<string, string | null>): number {
    this.ensureInitialized();
    return this.contactRepo.repairOwnNames(own);
  }

  /** Correct names that mail once supplied wrongly; see the repository. */
  async correctContactNames(repair: NameRepair): Promise<number> {
    this.ensureInitialized();
    return this.contactRepo.correctNames(repair);
  }

  /** Take removed accounts out of everyone's counts; see the repository. */
  async keepContactCountsOf(accountIds: readonly string[]): Promise<number> {
    this.ensureInitialized();
    return this.afterContactWork(() => this.contactRepo.keepOnlySharesOf(accountIds));
  }

  /** Take back facts filed under the wrong person; see the repository. */
  async repairForeignContactFacts(ownDomains: readonly string[], nameInMail?: NameInMail): Promise<number> {
    this.ensureInitialized();
    return this.contactRepo.repairForeignFacts(ownDomains, nameInMail);
  }

  /** What an address calls itself in this mailbox; see NameInMail. */
  nameInMail(address: string, accepts: (name: string) => boolean): string | null {
    this.ensureInitialized();
    return nameFromSender(this.db!, address, accepts);
  }

  /** What contacts have from signatures; see the repository. */
  getSignatureFacts(): ReturnType<ContactRepository['getSignatureFacts']> {
    this.ensureInitialized();
    return this.contactRepo.getSignatureFacts();
  }

  /** See ContactRepository.correctSignatureFacts. */
  correctSignatureFacts(...args: Parameters<ContactRepository['correctSignatureFacts']>): boolean {
    this.ensureInitialized();
    return this.contactRepo.correctSignatureFacts(...args);
  }

  /** See ContactRepository.readFreeMailPhonesAgain. */
  readFreeMailPhonesAgain(): void {
    this.ensureInitialized();
    this.contactRepo.readFreeMailPhonesAgain();
  }

  async extractContactsFromEmail(email: EmailRecord, direction: 'sent' | 'received'): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.extractFromEmail(email, direction);
  }

  // ========== Sender Context ==========

  getSenderContextBatch(emails: string[]): Record<string, import('./repositories/contact-repository').SenderContext> {
    this.ensureInitialized();
    return this.contactRepo.getSenderContextBatch(emails);
  }

  /**
   * Get thread depths (message counts) for a batch of thread IDs.
   * Used by AI categorization to detect active conversations.
   */
  getThreadDepths(threadIds: string[]): Record<string, number> {
    this.ensureInitialized();
    if (threadIds.length === 0) return {};

    const placeholders = threadIds.map(() => '?').join(',');
    const rows = this.db!.prepare(`
      SELECT thread_id, COUNT(*) as depth
      FROM emails
      WHERE thread_id IN (${placeholders})
      GROUP BY thread_id
    `).all(...threadIds) as Array<{ thread_id: string; depth: number }>;

    const result: Record<string, number> = {};
    for (const row of rows) {
      result[row.thread_id] = row.depth;
    }
    return result;
  }

  /**
   * For a list of sender addresses, return same-subject counts and total email count.
   * Used by AI categorization to detect repetitive/automated senders.
   */
  getSenderRepetitionStats(fromAddresses: string[]): { sameSubject: Record<string, Record<string, number>>; totalEmails: number } {
    this.ensureInitialized();
    if (fromAddresses.length === 0) return { sameSubject: {}, totalEmails: 0 };

    const placeholders = fromAddresses.map(() => '?').join(',');
    const lowered = fromAddresses.map(e => e.toLowerCase());

    // Same-subject counts per sender+subject
    const rows = this.db!.prepare(`
      SELECT LOWER(from_address) as from_address, subject, COUNT(*) as cnt
      FROM emails
      WHERE LOWER(from_address) IN (${placeholders})
      GROUP BY LOWER(from_address), subject
    `).all(...lowered) as Array<{ from_address: string; subject: string; cnt: number }>;

    const sameSubject: Record<string, Record<string, number>> = {};
    for (const row of rows) {
      if (!sameSubject[row.from_address]) sameSubject[row.from_address] = {};
      sameSubject[row.from_address][row.subject || ''] = row.cnt;
    }

    // Total emails in DB for volume % calculation
    const total = this.db!.prepare('SELECT COUNT(*) as cnt FROM emails').get() as { cnt: number };

    return { sameSubject, totalEmails: total.cnt };
  }

  // ========== Sender Stats Operations ==========

  async getSenderStats(email: string): Promise<SenderStats | null> {
    this.ensureInitialized();
    return this.contactRepo.getSenderStats(email);
  }

  async getSenderEngagement(email: string): Promise<{ received: number; read: number; deleted: number }> {
    this.ensureInitialized();
    return this.emailRepo.getSenderEngagement(email);
  }

  async getSenderStatsByDomain(domain: string): Promise<SenderStats[]> {
    this.ensureInitialized();
    return this.contactRepo.getSenderStatsByDomain(domain);
  }

  /** Distinct sender domains, most recent first — see ContactRepository.getRecentSenderDomains. */
  async getRecentSenderDomains(limit: number): Promise<string[]> {
    this.ensureInitialized();
    return this.contactRepo.getRecentSenderDomains(limit);
  }

  async upsertSenderStats(stats: { email: string; receivedCount?: number; repliedCount?: number; sentToCount?: number; readCount?: number; deletedCount?: number; authPass?: boolean; eventDate?: number }): Promise<SenderStats> {
    this.ensureInitialized();
    return this.contactRepo.upsertSenderStats(stats);
  }

  /** Absolute (idempotent) counter write — see ContactRepository.setSenderStatsCounts. */
  async setSenderStatsCounts(
    entries: Array<{
      email: string;
      receivedCount: number; readCount: number; deletedCount: number;
      repliedCount: number; sentToCount: number;
    }>,
  ): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.setSenderStatsCounts(entries);
  }

  /** See ContactRepository.getContactTypeSync. */
  getContactType(email: string): string {
    this.ensureInitialized();
    return this.contactRepo.getContactTypeSync(email);
  }

  /** See ContactRepository.getPhoneMiningState. */
  getPhoneMiningState(): Map<string, { through: number; phones: Record<string, number> }> {
    this.ensureInitialized();
    return this.contactRepo.getPhoneMiningState();
  }

  /** See ContactRepository.getNewestEmailDateBySender. */
  getNewestEmailDateBySender(): Map<string, number> {
    this.ensureInitialized();
    return this.contactRepo.getNewestEmailDateBySender();
  }

  /** See ContactRepository.setPhoneMiningState. */
  setPhoneMiningState(email: string, through: number | null, phones: Record<string, number>): void {
    this.ensureInitialized();
    this.contactRepo.setPhoneMiningState(email, through, phones);
  }

  async setSenderVip(email: string, isVip: boolean): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.setSenderVip(email, isVip);
  }

  async setSenderBlocked(email: string, isBlocked: boolean): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.setSenderBlocked(email, isBlocked);
  }

  async getVipSenders(): Promise<SenderStats[]> {
    this.ensureInitialized();
    return this.contactRepo.getVipSenders();
  }

  async getBlockedSenders(): Promise<SenderStats[]> {
    this.ensureInitialized();
    return this.contactRepo.getBlockedSenders();
  }

  async updateEmailImportance(emailId: string, score: number, source: 'rule' | 'ai' | 'user'): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.updateImportance(emailId, score, source);
  }

  // ---- header backfill -----------------------------------------------------

  /**
   * Messages still missing a header-stage verdict AND fetchable (a uid).
   *
   * Two columns, two different predicates, one backlog:
   *
   *   * `auth_status` is missing on everything synced before the client kept
   *     `Authentication-Results` — INCLUDING the user's own Sent and Drafts,
   *     which have a verdict worth reading like any other message.
   *   * `spam_score` is missing on everything synced before v86, EXCEPT own
   *     mail, which is deliberately never scored (see `headerStage`). Own-mail
   *     rows must therefore be excluded from the spam half of the predicate,
   *     or they would sit in the backlog forever: the sweep would fetch them,
   *     decline to score them, write nothing, and select them again 1.5
   *     seconds later. Seven unfetchable rows already pinned a live mailbox's
   *     status line at "7 to go"; this would pin it at several thousand.
   *
   * The caller passes the own-mail folder ids because deciding which folder is
   * Sent or Drafts is `classifyFolder`'s job, not SQL's — the same function
   * ingest uses, so the two cannot disagree about which mail is the user's own.
   *
   * The predicate is split into two DISJOINT halves rather than one `OR`,
   * because SQLite cannot index an OR: as one clause both the count and the
   * slice full-scanned the mail table on every tick (v88 has the measurement).
   * Half A is every row whose auth verdict is missing; half B is every row
   * whose auth verdict is KNOWN and whose spam score is missing. Together they
   * are exactly the old predicate, with no row in both, so the two counts add
   * and the two slices concatenate without a dedupe.
   *
   * The clauses themselves come from migrations.ts, where the matching partial
   * indexes are declared — see the note there about why a second copy of the
   * text would quietly cost a full scan.
   */
  private notOwnMailClause(ownMailFolderIds: readonly string[]): string {
    return ownMailFolderIds.length > 0
      ? ` AND e.folder_id NOT IN (${ownMailFolderIds.map(() => '?').join(',')})`
      : '';
  }

  /** Half B: the spam score is missing, the auth verdict is not, and it is not own mail. */
  private spamHalfClause(ownMailFolderIds: readonly string[]): string {
    return `${headerStageSpamPending('e.')} AND e.auth_status IS NOT NULL${this.notOwnMailClause(ownMailFolderIds)}`;
  }

  countEmailsMissingHeaderStage(ownMailFolderIds: readonly string[] = []): number {
    this.ensureInitialized();
    const authHalf = (this.db!.prepare(
      `SELECT COUNT(*) AS n FROM emails e INDEXED BY ${AUTH_PENDING_INDEX} WHERE ${headerStageAuthPending('e.')}`,
    ).get() as { n: number }).n;
    const spamHalf = (this.db!.prepare(
      `SELECT COUNT(*) AS n FROM emails e INDEXED BY ${SPAM_PENDING_INDEX} WHERE ${this.spamHalfClause(ownMailFolderIds)}`,
    ).get(...ownMailFolderIds) as { n: number }).n;
    return authHalf + spamHalf;
  }

  /**
   * The next slice of the backfill backlog, newest first, with the folder path
   * the fetch needs. Rows with no uid — NULL, or 0 for a locally-appended Sent
   * or Drafts copy the server never numbered — cannot be fetched by uid, so
   * they are excluded rather than retried forever, and so are rows the sweep
   * has already asked about HEADER_STAGE_MAX_ATTEMPTS times.
   *
   * Each half is read newest-first through its own partial index, which is why
   * there is no sort step and the read stops after `limit` entries. Taking the
   * top `limit` of both halves and keeping the newest `limit` of those returns
   * exactly the top `limit` of the union, because the halves are disjoint and
   * each arrives ordered.
   */
  getEmailsMissingHeaderStage(
    limit: number,
    ownMailFolderIds: readonly string[] = [],
  ): Array<{ id: string; uid: number; folderPath: string; folderId: string }> {
    this.ensureInitialized();
    type Candidate = { id: string; uid: number; date: number; folderPath: string; folderId: string };
    const select = (index: string, where: string): string =>
      `SELECT e.id, e.uid, e.date AS date, f.path AS folderPath, e.folder_id AS folderId
         FROM emails e INDEXED BY ${index} JOIN folders f ON f.id = e.folder_id
        WHERE ${where}
        ORDER BY e.date DESC LIMIT ?`;
    const authRows = this.db!.prepare(select(AUTH_PENDING_INDEX, headerStageAuthPending('e.')))
      .all(limit) as Candidate[];
    const spamRows = this.db!.prepare(select(SPAM_PENDING_INDEX, this.spamHalfClause(ownMailFolderIds)))
      .all(...ownMailFolderIds, limit) as Candidate[];
    return [...authRows, ...spamRows]
      .sort((a, b) => b.date - a.date)
      .slice(0, limit)
      .map(({ id, uid, folderPath, folderId }) => ({ id, uid, folderPath, folderId }));
  }

  /**
   * Count one fruitless attempt against each of these messages.
   *
   * Called with the uids the sweep asked for and the server did not return. A
   * row that reaches HEADER_STAGE_MAX_ATTEMPTS leaves the backlog predicate —
   * the columns stay NULL, which remains the truth ("never checked"), and the
   * shield goes on reading Unverified. What ends is the asking: an expunged
   * message or an unopenable folder used to keep the sweep selecting, fetching
   * and writing nothing every 1.5 seconds for as long as the app ran.
   */
  recordHeaderStageMiss(ids: readonly string[]): number {
    this.ensureInitialized();
    if (ids.length === 0) return 0;
    const stmt = this.db!.prepare(
      'UPDATE emails SET header_stage_attempts = header_stage_attempts + 1 WHERE id = ?',
    );
    const run = this.db!.transaction((batch: readonly string[]) => {
      let changed = 0;
      for (const id of batch) changed += stmt.run(id).changes;
      return changed;
    });
    return run(ids);
  }

  /**
   * One transaction for a whole backfill batch — 200 rows, not 200 fsyncs.
   *
   * Every column is written through COALESCE, so a verdict already on the row
   * is never overwritten: a backfill sweep may only FILL a gap, never restate
   * what ingest decided. `spamScore` is null for own mail and stays null, which
   * is why the row has to have entered the backlog through the auth half of the
   * predicate for that to be safe.
   *
   * The WHERE guard keeps the returned count honest — without it SQLite reports
   * a row as changed for a no-op UPDATE, and the progress line would claim work
   * it did not do.
   */
  updateEmailHeaderStageBatch(
    rows: Array<{
      id: string;
      authStatus: string | null;
      spamScore: number | null;
      spamReasons: string | null;
      originIp: string | null;
    }>,
  ): number {
    this.ensureInitialized();
    if (rows.length === 0) return 0;
    const stmt = this.db!.prepare(
      `UPDATE emails SET
         auth_status  = COALESCE(auth_status, @authStatus),
         spam_score   = COALESCE(spam_score, @spamScore),
         spam_reasons = COALESCE(spam_reasons, @spamReasons),
         origin_ip    = COALESCE(origin_ip, @originIp)
       WHERE id = @id
         AND (auth_status IS NULL OR spam_score IS NULL OR origin_ip IS NULL)`,
    );
    const run = this.db!.transaction((batch: typeof rows) => {
      let n = 0;
      for (const r of batch) n += stmt.run(r).changes;
      return n;
    });
    return run(rows);
  }

  // ---- header repair (see header-repair.ts) --------------------------------

  /** Where this account's header repair stands; null when it never started. Throws when unreadable. */
  getHeaderRepairState(): HeaderRepairState | null {
    this.ensureInitialized();
    return readHeaderRepairState(this.db!);
  }

  /**
   * The "header repair done" mark: every subject and name stored from a damaged
   * ENVELOPE has been read again, or the account never had any. Until then a
   * name taken from this account's mail may still be a damaged one. Throws when
   * the database cannot be read.
   */
  isHeaderRepairDone(): boolean {
    return this.getHeaderRepairState()?.done === true;
  }

  /** Whether mail stored before `before` (unix seconds) exists, and how many new subjects show the damage. */
  getHeaderRepairEvidence(before: number): { olderMail: boolean; damagedSubjects: number } {
    this.ensureInitialized();
    const olderMail = hasMailStoredBefore(this.db!, before);
    return { olderMail, damagedSubjects: olderMail ? countDamagedSubjects(this.db!) : 0 };
  }

  /** The next rows to read again from the server, and the state to store with them. */
  getHeaderRepairRows(
    state: HeaderRepairState & { done: false },
    before: number,
    limit: number,
  ): { rows: HeaderRepairRow[]; next: HeaderRepairState } {
    this.ensureInitialized();
    return nextHeaderRepairRows(this.db!, state, before, limit);
  }

  /**
   * Write repaired headers with the position they bring the repair to: the
   * rows, their conversations and the search index, or none of it. Returns how
   * many rows were written.
   */
  saveHeaderRepair(rows: readonly RepairedHeaderRow[], state: HeaderRepairState): number {
    this.ensureInitialized();
    const changed = this.db!.transaction(() => {
      const written = writeHeaderRepair(this.db!, rows, state);
      for (const threadId of written.retitled) recomputeThreadRow(this.db!, threadId);
      return written.changed;
    })();
    if (changed > 0) this.scheduleReadModelDrain();
    return changed;
  }

  // ---- authentication re-check (v101) --------------------------------------

  /** The re-check predicate: queued, fetchable by uid, and not yet given up on. */
  private static readonly AUTH_REVERIFY_WHERE =
    `q.attempts < ${HEADER_STAGE_MAX_ATTEMPTS} AND e.uid IS NOT NULL AND e.uid > 0`;

  /**
   * The next slice of v101's queue — messages whose stored SPF / DKIM / DMARC
   * verdict must be read again from the server — newest first, with the folder
   * path the fetch needs. Empty once drained, and on a database without the
   * queue.
   */
  getAuthReverifyBatch(limit: number): Array<{ id: string; uid: number; folderPath: string; folderId: string }> {
    this.ensureInitialized();
    try {
      return this.db!.prepare(
        `SELECT e.id, e.uid, f.path AS folderPath, e.folder_id AS folderId
           FROM ${AUTH_REVERIFY_QUEUE_TABLE} q
           JOIN emails e ON e.id = q.email_id
           JOIN folders f ON f.id = e.folder_id
          WHERE ${SQLiteStorage.AUTH_REVERIFY_WHERE}
          ORDER BY e.date DESC LIMIT ?`,
      ).all(Math.max(1, limit)) as Array<{ id: string; uid: number; folderPath: string; folderId: string }>;
    } catch {
      return [];
    }
  }

  /** How many re-checks are still to do — part of the backfill's "remaining". */
  countAuthReverify(): number {
    this.ensureInitialized();
    try {
      return (this.db!.prepare(
        `SELECT COUNT(*) AS n FROM ${AUTH_REVERIFY_QUEUE_TABLE} q JOIN emails e ON e.id = q.email_id
          WHERE ${SQLiteStorage.AUTH_REVERIFY_WHERE}`,
      ).get() as { n: number }).n;
    } catch {
      return 0;
    }
  }

  /**
   * Count one fetch that came back without these messages. At
   * HEADER_STAGE_MAX_ATTEMPTS a row stops being asked for and keeps the verdict
   * it has — the same bound, for the same reason, as the backfill's own misses:
   * an expunged message must not be re-fetched every tick forever.
   */
  recordAuthReverifyMiss(ids: readonly string[]): number {
    this.ensureInitialized();
    if (ids.length === 0) return 0;
    const bump = this.db!.prepare(
      `UPDATE ${AUTH_REVERIFY_QUEUE_TABLE} SET attempts = attempts + 1 WHERE email_id = ?`,
    );
    return this.db!.transaction((batch: readonly string[]) => {
      let changed = 0;
      for (const id of batch) changed += bump.run(id).changes;
      return changed;
    })(ids);
  }

  /**
   * Write re-read verdicts and take the rows off the queue, in one transaction.
   *
   * `auth_status` is REPLACED — this is the one writer allowed to overwrite
   * it, because the value it replaces is the one a forged header wrote. The
   * spam verdict gets only its `auth-failed` reason re-decided (`rescoreAuth`),
   * read and written inside the same transaction so a body rescore landing
   * between the two cannot be overwritten with a stale copy.
   *
   * A row the correction takes back under the spam line is handed to the spam
   * repair (`spam_repair_queue`, with the score it was filed on), which takes
   * mail the filter filed back out of Spam exactly as it does for v96. A row
   * pushed OVER the line is not moved: the shield and the banner now say what
   * is wrong with it, and old mail vanishing from the inbox is a louder
   * surprise than the one being fixed.
   *
   * Returns how many rows changed and how many were handed to the repair.
   */
  applyAuthReverify(rows: ReadonlyArray<{ id: string; authStatus: string; authReasons: readonly SpamReason[] }>): {
    written: number;
    repairQueued: number;
  } {
    this.ensureInitialized();
    if (rows.length === 0) return { written: 0, repairQueued: 0 };
    const read = this.db!.prepare('SELECT auth_status, spam_score, spam_reasons FROM emails WHERE id = ?');
    const write = this.db!.prepare(
      'UPDATE emails SET auth_status = @authStatus, spam_score = @spamScore, spam_reasons = @spamReasons WHERE id = @id',
    );
    const repair = this.db!.prepare(
      `INSERT OR IGNORE INTO ${SPAM_REPAIR_QUEUE_TABLE} (email_id, score_before) VALUES (?, ?)`,
    );
    const done = this.db!.prepare(`DELETE FROM ${AUTH_REVERIFY_QUEUE_TABLE} WHERE email_id = ?`);
    return this.db!.transaction((batch: typeof rows) => {
      let written = 0;
      let repairQueued = 0;
      for (const row of batch) {
        done.run(row.id);
        const stored = read.get(row.id) as
          | { auth_status: string | null; spam_score: number | null; spam_reasons: string | null }
          | undefined;
        if (!stored) continue;
        const rescored = rescoreAuth({ spamScore: stored.spam_score, spamReasons: stored.spam_reasons }, row.authReasons);
        if (!rescored && stored.auth_status === row.authStatus) continue;
        write.run({
          id: row.id,
          authStatus: row.authStatus,
          spamScore: rescored ? rescored.score : stored.spam_score,
          spamReasons: rescored ? JSON.stringify(rescored.reasons) : stored.spam_reasons,
        });
        written += 1;
        if (rescored && isSpamScore(stored.spam_score) && !isSpamScore(rescored.score)) {
          repairQueued += repair.run(row.id, stored.spam_score).changes;
        }
      }
      return { written, repairQueued };
    })(rows);
  }

  // ---- Spam filter, reputation stage --------------------------------------

  /**
   * Rows the reputation stage has not judged yet, newest first — a row the
   * header stage scored (spam_score set) that still has no
   * reputation_checked_at. Only rows with a server uid: the re-file needs it.
   */
  getEmailsPendingReputation(limit: number): Array<{
    id: string; uid: number; folderId: string; folderPath: string; tags: string;
    fromAddress: string; replyTo: string | null; originIp: string | null;
    spamScore: number; spamReasons: string | null; spamUserVerdict: 'spam' | 'ham' | null;
  }> {
    this.ensureInitialized();
    return this.db!.prepare(
      `SELECT e.id, e.uid, e.folder_id AS folderId, f.path AS folderPath, e.tags,
              e.from_address AS fromAddress, e.reply_to AS replyTo, e.origin_ip AS originIp,
              e.spam_score AS spamScore, e.spam_reasons AS spamReasons, e.spam_user_verdict AS spamUserVerdict
       FROM emails e INDEXED BY ${REPUTATION_PENDING_INDEX} JOIN folders f ON f.id = e.folder_id
       WHERE ${withServerUid(reputationPending('e.'), 'e.')}
       ORDER BY e.date DESC LIMIT ?`,
    ).all(limit) as ReturnType<SQLiteStorage['getEmailsPendingReputation']>;
  }

  /**
   * How many rows still await the sender stage — the number the Security tab
   * shows and the scheduler sleeps on, so it runs on every pass.
   *
   * `INDEXED BY` is not decoration: a COUNT has no ORDER BY to steer the
   * planner, and left to choose it seeks `idx_emails_uid` on `uid > 0` and
   * visits the whole mailbox. See the note in migrations.ts.
   */
  countEmailsPendingReputation(): number {
    this.ensureInitialized();
    const row = this.db!.prepare(
      `SELECT COUNT(*) AS n FROM emails INDEXED BY ${REPUTATION_PENDING_INDEX}
       WHERE ${withServerUid(reputationPending())}`,
    ).get() as { n: number };
    return row.n;
  }

  /**
   * Stamp a batch as judged, writing the (possibly unchanged) score and
   * reasons — one transaction. Tag and folder changes are NOT written here:
   * they go through updateEmail so counts and the read model stay right.
   * `AND reputation_checked_at IS NULL` makes a re-run of the same batch a
   * no-op rather than a second set of points.
   */
  applyReputationBatch(rows: Array<{ id: string; spamScore: number; spamReasons: string }>, checkedAtSec: number): number {
    this.ensureInitialized();
    if (rows.length === 0) return 0;
    const stmt = this.db!.prepare(
      'UPDATE emails SET spam_score = ?, spam_reasons = ?, reputation_checked_at = ? WHERE id = ? AND reputation_checked_at IS NULL',
    );
    const run = this.db!.transaction((batch: typeof rows) => {
      let n = 0;
      for (const r of batch) n += stmt.run(r.spamScore, r.spamReasons, checkedAtSec, r.id).changes;
      return n;
    });
    return run(rows);
  }

  /**
   * Rows the BODY stage has not judged yet: header-scored, body downloaded
   * (raw_body_len > 0 — a NULL length is "unknown", left for the metrics
   * backfill), no link_reputation_checked_at. Newest first, with the body,
   * so the caller can extract link domains without a second read per row.
   */
  getEmailsPendingLinkReputation(limit: number): Array<{
    id: string; uid: number; folderId: string; folderPath: string; tags: string;
    fromAddress: string; spamScore: number; spamReasons: string | null;
    spamUserVerdict: 'spam' | 'ham' | null; rawBody: string | null; contentType: 'text' | 'html' | 'multipart';
  }> {
    this.ensureInitialized();
    return this.db!.prepare(
      `SELECT e.id, e.uid, e.folder_id AS folderId, f.path AS folderPath, e.tags,
              e.from_address AS fromAddress, e.spam_score AS spamScore, e.spam_reasons AS spamReasons,
              e.spam_user_verdict AS spamUserVerdict, ${rawBodyExpression('e')} AS rawBody, e.content_type AS contentType
       FROM emails e INDEXED BY ${LINK_REPUTATION_PENDING_INDEX} JOIN folders f ON f.id = e.folder_id
       WHERE ${withServerUid(linkReputationPending('e.'), 'e.')}
       ORDER BY e.date DESC LIMIT ?`,
    ).all(limit) as ReturnType<SQLiteStorage['getEmailsPendingLinkReputation']>;
  }

  /** How many rows still await the body stage. Pinned for the same reason. */
  countEmailsPendingLinkReputation(): number {
    this.ensureInitialized();
    const row = this.db!.prepare(
      `SELECT COUNT(*) AS n FROM emails INDEXED BY ${LINK_REPUTATION_PENDING_INDEX}
       WHERE ${withServerUid(linkReputationPending())}`,
    ).get() as { n: number };
    return row.n;
  }

  /** Stamp a body-stage batch as judged — same contract as applyReputationBatch. */
  applyLinkReputationBatch(rows: Array<{ id: string; spamScore: number; spamReasons: string }>, checkedAtSec: number): number {
    this.ensureInitialized();
    if (rows.length === 0) return 0;
    const stmt = this.db!.prepare(
      'UPDATE emails SET spam_score = ?, spam_reasons = ?, link_reputation_checked_at = ? WHERE id = ? AND link_reputation_checked_at IS NULL',
    );
    const run = this.db!.transaction((batch: typeof rows) => {
      let n = 0;
      for (const r of batch) n += stmt.run(r.spamScore, r.spamReasons, checkedAtSec, r.id).changes;
      return n;
    });
    return run(rows);
  }

  /** The user's own verdict on a message; null clears it. Outranks every score. */
  async setSpamUserVerdict(emailId: string, verdict: 'spam' | 'ham' | null): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare('UPDATE emails SET spam_user_verdict = ? WHERE id = ?').run(verdict, emailId);
  }

  /**
   * Messages whose stored spam verdict the main process has to re-derive
   * (v96 — see `spam-verdict-repair.ts`), oldest first. Empty once drained,
   * and on a database that predates the queue.
   */
  getSpamRepairQueue(limit: number): Array<{ emailId: string; scoreBefore: number | null }> {
    this.ensureInitialized();
    try {
      return (this.db!.prepare(
        `SELECT email_id, score_before FROM ${SPAM_REPAIR_QUEUE_TABLE} ORDER BY created_at, email_id LIMIT ?`,
      ).all(Math.max(1, limit)) as { email_id: string; score_before: number | null }[])
        .map((row) => ({ emailId: row.email_id, scoreBefore: row.score_before }));
    } catch {
      return [];
    }
  }

  /** Take repaired (or vanished) messages off the queue. */
  dequeueSpamRepair(emailIds: readonly string[]): void {
    this.ensureInitialized();
    if (emailIds.length === 0) return;
    const remove = this.db!.prepare(`DELETE FROM ${SPAM_REPAIR_QUEUE_TABLE} WHERE email_id = ?`);
    this.db!.transaction((ids: readonly string[]) => { for (const id of ids) remove.run(id); })(emailIds);
  }

  /**
   * What the spam filter has had an opinion on — filed, suspicious, or
   * overruled by the user — newest first, for the Security page's Spam tab.
   */
  getSpamJudgedEmails(limit: number, suspiciousFrom: number): Array<{
    id: string; subject: string | null; fromAddress: string; fromName: string | null; date: number;
    folderPath: string; tags: string; spamScore: number | null; spamReasons: string | null;
    spamUserVerdict: 'spam' | 'ham' | null;
  }> {
    this.ensureInitialized();
    return this.db!.prepare(
      `SELECT e.id, e.subject, e.from_address AS fromAddress, e.from_name AS fromName, e.date, f.path AS folderPath,
              e.tags, e.spam_score AS spamScore, e.spam_reasons AS spamReasons, e.spam_user_verdict AS spamUserVerdict
       FROM emails e JOIN folders f ON f.id = e.folder_id
       WHERE e.spam_score >= ? OR instr(e.tags, '|spam|') > 0 OR e.spam_user_verdict IS NOT NULL
       ORDER BY e.date DESC LIMIT ?`,
    ).all(suspiciousFrom, Math.max(1, limit)) as ReturnType<SQLiteStorage['getSpamJudgedEmails']>;
  }

  async updateEmailAuthStatus(emailId: string, authStatus: string): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.updateAuthStatus(emailId, authStatus);
  }

  async getEmailsNeedingProcessing(limit: number = 100): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.aiRepo.getEmailsNeedingProcessing(limit);
  }

  /**
   * "This email's body has not been downloaded", for the body-fetch schedulers.
   *
   * Was spelled `clean_body = '' AND raw_body = ''` inline at five call sites.
   * Two things were wrong with that once the bodies moved to `email_bodies`
   * (migration 73): the inline columns are NULL on a relocated row and `NULL = ''`
   * is NULL, so every one of these queries would have returned nothing and the
   * body prefetch would have gone permanently silent on a fully-synced mailbox —
   * bodies simply stop arriving, with no error. The shared clause also closes a
   * pre-existing gap in the same breath: `= ''` never matched a row whose body
   * column was NULL rather than empty, so those rows were never queued for
   * download either.
   */
  private missingBody(): string {
    return missingBodyClause('', areBodyLengthsReady(this.db!));
  }

  /** `AND …`: the mail a body is downloaded for: not in Trash or Spam, whatever this account calls them, and not given up on. */
  private worthABody(): string {
    return `${threadFolderExclusion('emails', conversationFoldersIn(this.db!))} AND instr(tags, '|nobody|') = 0`;
  }

  getEmailIdsWithoutBody(limit: number = 200): string[] {
    this.ensureInitialized();
    const rows = this.db!.prepare(
      `SELECT id FROM emails WHERE ${this.missingBody()} ORDER BY date DESC LIMIT ?`
    ).all(limit) as { id: string }[];
    return rows.map(r => r.id);
  }

  /**
   * Same as getEmailIdsWithoutBody but only unread, not-in-spam-or-trash
   * emails. Used by the background body-fetch scheduler — read emails
   * have already been triaged by the user, so spending bandwidth /
   * server time on their bodies has no payoff (categorization /
   * conversation extraction skip them anyway).
   */
  getUnreadEmailIdsWithoutBody(limit: number = 200): string[] {
    this.ensureInitialized();
    const rows = this.db!.prepare(`
      SELECT id FROM emails
      WHERE ${this.missingBody()}
        AND instr(tags, '|read|') = 0
        ${this.worthABody()}
      ORDER BY date DESC LIMIT ?
    `).all(limit) as { id: string }[];
    return rows.map(r => r.id);
  }

  /**
   * Count of unread emails missing a body — for telemetry / UI badges.
   */
  countUnreadEmailsWithoutBody(): number {
    this.ensureInitialized();
    const row = this.db!.prepare(`
      SELECT COUNT(*) AS n FROM emails
      WHERE ${this.missingBody()}
        AND instr(tags, '|read|') = 0
        ${this.worthABody()}
    `).get() as { n: number };
    return row?.n || 0;
  }

  /**
   * Count of ALL emails missing a body (read or unread), excluding
   * Trash/Spam/Junk. Used by the body-prefetch scheduler now that the
   * scope is per-thread instead of unread-only — when the user opens
   * an older thread we still need every message's body for conversation
   * extraction, even if the older messages are already read.
   */
  countEmailsWithoutBody(): number {
    this.ensureInitialized();
    const row = this.db!.prepare(`
      SELECT COUNT(*) AS n FROM emails
      WHERE ${this.missingBody()}
        ${this.worthABody()}
    `).get() as { n: number };
    return row?.n || 0;
  }

  /**
   * Seed query for the body-prefetch scheduler: newest emails of any
   * read state that are missing bodies, with Trash/Spam/Junk excluded.
   * The thread-sibling expansion in getThreadSiblingsWithoutBody fans
   * out from these seeds so the scheduler ends up draining the latest
   * N threads' worth of bodies, not just the unread tail.
   */
  /**
   * Mark emails as permanently un-fetchable (tag `|nobody|`) so the body
   * prefetch backlog queries above STOP re-seeding them. Used by the scheduler
   * after a body fetch fails repeatedly — e.g. a ghost row whose server UID was
   * expunged ("No message found for UID N"): without this the prefetcher retries
   * the same dead UIDs every 60s forever, churning IMAP connections and never
   * draining. Tags are pipe-delimited with a trailing '|', so appending
   * 'nobody|' yields a valid marker; idempotent via the instr() guard.
   */
  markBodiesUnfetchable(ids: string[]): void {
    this.ensureInitialized();
    if (ids.length === 0) return;
    const stmt = this.db!.prepare(
      "UPDATE emails SET tags = tags || 'nobody|' WHERE id = ? AND instr(tags, '|nobody|') = 0",
    );
    const txn = this.db!.transaction((rows: string[]) => {
      for (const id of rows) stmt.run(id);
    });
    txn(ids);
  }

  /**
   * Drop every `|nobody|` marker, putting those rows back in the prefetch
   * backlog. Called once per app start: the marker is a CACHED VERDICT, and a
   * verdict reached during a bad IMAP session (connection flapping, rate limit,
   * expired token) is simply wrong — the mail is on the server and its body
   * would download fine on a healthy connection. Without this reset a single bad
   * session left mail permanently body-less, with no way back short of editing
   * the DB. Genuinely-expunged UIDs just fail again and get re-marked, which
   * costs one attempt per launch.
   *
   * Returns how many rows were cleared, so the caller can log a real number.
   */
  clearBodiesUnfetchable(): number {
    this.ensureInitialized();
    const info = this.db!
      .prepare("UPDATE emails SET tags = replace(tags, '|nobody|', '|') WHERE instr(tags, '|nobody|') > 0")
      .run();
    return info.changes ?? 0;
  }

  /**
   * Newest emails still missing a body, skipping the first `offset` of them.
   *
   * The offset is what lets the prefetch scheduler get UNSTUCK. Seeds are
   * newest-first, so when the head of that list can't be downloaded (a server
   * throttling FETCH, a message that keeps timing out) an offset-less query
   * hands back the exact same rows every tick and the thousands behind them are
   * never even attempted. Rotating past a starved window keeps the backlog
   * draining while the head is retried later.
   */
  getSeedEmailIdsWithoutBody(limit: number = 200, offset: number = 0): string[] {
    this.ensureInitialized();
    const rows = this.db!.prepare(`
      SELECT id FROM emails
      WHERE ${this.missingBody()}
        ${this.worthABody()}
      ORDER BY date DESC
      LIMIT ? OFFSET ?
    `).all(limit, Math.max(0, offset)) as { id: string }[];
    return rows.map(r => r.id);
  }

  /**
   * Given a list of seed email IDs, return all OTHER emails in those
   * same threads that are still missing a body (regardless of read
   * state — older messages in a needs-response thread are usually
   * already read but still required for conversation extraction).
   *
   * Used by the body-prefetch scheduler so a thread with one fresh
   * unread + four older-read messages gets the WHOLE thread fetched,
   * not just the unread one. Without this, conversation Phase 1 sees
   * an empty body for older quoted messages and falls back to a
   * partial cache forever.
   *
   * Trash/Spam/Junk are still excluded — there's no point pulling a
   * thread's deleted siblings down. Returns an array deduped against
   * the seed set so the caller can concat without duplicates.
   */
  getThreadSiblingsWithoutBody(seedEmailIds: string[], limit: number = 200): string[] {
    this.ensureInitialized();
    if (seedEmailIds.length === 0) return [];
    const seedSet = new Set(seedEmailIds);

    // 1. Collect every thread_id the seeds belong to.
    const threadIdRows = this.db!.prepare(
      `SELECT DISTINCT thread_id FROM emails WHERE id IN (${seedEmailIds.map(() => '?').join(',')}) AND thread_id IS NOT NULL`
    ).all(...seedEmailIds) as { thread_id: string }[];
    const threadIds = threadIdRows.map(r => r.thread_id).filter(Boolean);
    if (threadIds.length === 0) return [];

    // 2. Pull every email in those threads that's missing a body and
    //    isn't in a Trash/Spam tag bucket.
    const placeholders = threadIds.map(() => '?').join(',');
    const rows = this.db!.prepare(`
      SELECT id FROM emails
      WHERE thread_id IN (${placeholders})
        AND ${this.missingBody()}
        ${this.worthABody()}
      ORDER BY date DESC
      LIMIT ?
    `).all(...threadIds, limit) as { id: string }[];

    // 3. Drop seeds — caller already has those.
    return rows.map(r => r.id).filter(id => !seedSet.has(id));
  }

  // ========== Signature Pattern Operations ==========

  async saveSignaturePattern(pattern: { email: string; htmlSelector: string; sampleHtml?: string; emailId?: string; confidence: 'high' | 'medium' | 'low' }): Promise<SignaturePattern> {
    this.ensureInitialized();
    return this.contactRepo.saveSignaturePattern(pattern);
  }

  async getSignaturePatternByEmail(email: string): Promise<SignaturePattern | null> {
    this.ensureInitialized();
    return this.contactRepo.getSignaturePatternByEmail(email);
  }

  async getSignaturePatternBySelector(selector: string): Promise<SignaturePattern | null> {
    this.ensureInitialized();
    const patterns = await this.contactRepo.getSignaturePatterns();
    return patterns.find(p => p.htmlSelector === selector) || null;
  }

  async getSignaturePatterns(options?: { limit?: number; offset?: number }): Promise<SignaturePattern[]> {
    this.ensureInitialized();
    return this.contactRepo.getSignaturePatterns(options);
  }

  async getSignaturePatternsCount(): Promise<number> {
    this.ensureInitialized();
    const patterns = await this.contactRepo.getSignaturePatterns();
    return patterns.length;
  }

  async deleteSignaturePattern(id: string): Promise<void> {
    this.ensureInitialized();
    return this.contactRepo.deleteSignaturePattern(id);
  }

  async deleteSignaturePatternByEmail(email: string): Promise<void> {
    this.ensureInitialized();
    const pattern = await this.contactRepo.getSignaturePatternByEmail(email);
    if (pattern) {
      return this.contactRepo.deleteSignaturePattern(pattern.id);
    }
  }

  async clearSignaturePatterns(): Promise<void> {
    this.ensureInitialized();
    this.db!.exec('DELETE FROM signature_patterns');
  }

  // ========== Snooze Operations (tags-based) ==========

  async snoozeEmail(emailId: string, snoozeUntil: number): Promise<SnoozedEmail> {
    this.ensureInitialized();
    const { addTag, removeTag } = require('./repositories/email-repository');
    const email = await this.getEmail(emailId);
    if (!email) throw new Error(`Email not found: ${emailId}`);

    const originalTags = email.tags;
    let newTags = addTag(email.tags, SNOOZED_TAG);
    newTags = removeTag(newTags, WAS_SNOOZED_TAG);

    await this.emailRepo.update(emailId, {
      tags: newTags,
      snoozeUntil,
      snoozeOriginalTags: originalTags,
    } as any);
    this.scheduleReadModelDrain();

    return {
      id: `snooze-${emailId}`,
      emailId,
      threadId: email.threadId,
      snoozeUntil,
      originalFolderId: email.folderId,
      originalTags: email.tags || '||',
      createdAt: Math.floor(Date.now() / 1000),
    };
  }

  /**
   * End a snooze. By default because its time came: the mail is unread again,
   * says that it was snoozed until it is opened, and stands in the lists at this
   * moment instead of the day it was sent (`snooze_until` keeps the moment, see
   * `returnedAtOf`). With `cameBack` false the user ended it, and the mail is as
   * it was. The user's own reply comes back with its conversation, but is never
   * unread mail. Answers whether the mail was read until now, which the server
   * still believes, and whether the user received it; undefined for mail that is
   * not here.
   */
  async unsnoozeEmail(emailId: string, cameBack: boolean = true): Promise<{ markedUnread: boolean; received: boolean } | undefined> {
    this.ensureInitialized();
    const { removeTag, addTag, hasTag } = require('./repositories/email-repository');
    const email = await this.getEmail(emailId);
    if (!email) return undefined;
    const received = isReceivedCopy(email.tags, conversationFoldersIn(this.db!));
    // Nothing to end: also not twice, when two passes met the same mail.
    if (!hasTag(email.tags, SNOOZED_TAG)) return { markedUnread: false, received };

    let tags = removeTag(email.tags, SNOOZED_TAG);
    if (cameBack) tags = addTag(tags, WAS_SNOOZED_TAG);
    if (cameBack && received) tags = removeTag(tags, 'read');

    await this.emailRepo.update(emailId, {
      tags,
      snoozeUntil: cameBack ? Math.floor(Date.now() / 1000) : null,
      snoozeOriginalTags: null,
    } as any);
    this.scheduleReadModelDrain();
    return { markedUnread: cameBack && received && hasTag(email.tags, 'read'), received };
  }

  /**
   * Snooze the whole conversation of one message, all of it or none
   * ({@link EmailRepository.snoozeConversation}). Answers the ids, none when the
   * message is gone. {@link snoozeEmail} is for one message of it.
   */
  async snoozeConversation(emailId: string, snoozeUntil: number): Promise<string[]> {
    this.ensureInitialized();
    const ids = this.emailRepo.snoozeConversation(emailId, snoozeUntil);
    this.scheduleReadModelDrain();
    return ids;
  }

  /** The user ended the snooze: the whole conversation is as it was. Null when the message is gone. */
  async unsnoozeConversation(emailId: string): Promise<string[] | null> {
    this.ensureInitialized();
    const ids = this.emailRepo.unsnoozeConversation(emailId);
    if (ids?.length) this.scheduleReadModelDrain();
    return ids;
  }

  /** New mail came into a conversation that sleeps ({@link EmailRepository.wakeAnsweredConversation}). */
  async wakeAnsweredConversation(newEmailId: string): Promise<string[]> {
    this.ensureInitialized();
    const ids = this.emailRepo.wakeAnsweredConversation(newEmailId);
    if (ids.length > 0) this.scheduleReadModelDrain();
    return ids;
  }

  /**
   * Take the snooze off mail that went to Trash or Spam since: by a filter, a
   * bulk action, or in another mail program. Left alone it came back as unread
   * in the Trash, or in the Inbox when it was restored. Returns how many.
   */
  async clearSnoozesOfDeletedMail(): Promise<number> {
    this.ensureInitialized();
    const cleared = this.emailRepo.clearSnoozesOfDeletedMail();
    if (cleared > 0) this.scheduleReadModelDrain();
    return cleared;
  }

  /** The mail was opened: its "was snoozed" mark has done its work. */
  async forgetWasSnoozed(emailId: string): Promise<void> {
    this.ensureInitialized();
    await this.emailRepo.removeTag(emailId, WAS_SNOOZED_TAG);
    this.scheduleReadModelDrain();
  }

  /**
   * The Snoozed listing, as snooze records — one per snoozed MESSAGE, but drawn
   * from a page of CONVERSATIONS (see {@link EmailRepository.getSnoozed}), so
   * `limit` is a number of conversations and matches what `getSnoozedCount`
   * returns. The caller used to take the repository's default silently, which
   * made an unpaginated view quietly stop at 100 messages.
   */
  async getSnoozedEmails(options: { limit?: number; offset?: number } = {}): Promise<SnoozedEmail[]> {
    this.ensureInitialized();
    const emails = await this.emailRepo.getSnoozed(options);
    return emails.map(e => ({
      id: `snooze-${e.id}`,
      emailId: e.id,
      threadId: e.threadId,
      snoozeUntil: e.snoozeUntil!,
      originalFolderId: e.folderId,
      originalTags: e.tags || '||',
      createdAt: e.createdAt,
    }));
  }

  async getDueSnoozedEmails(): Promise<SnoozedEmail[]> {
    this.ensureInitialized();
    const emails = await this.emailRepo.getDueSnoozed();
    return emails.map(e => ({
      id: `snooze-${e.id}`,
      emailId: e.id,
      threadId: e.threadId,
      snoozeUntil: e.snoozeUntil!,
      originalFolderId: e.folderId,
      originalTags: e.tags || '||',
      createdAt: e.createdAt,
    }));
  }

  async getSnoozeRecord(emailId: string): Promise<SnoozedEmail | null> {
    this.ensureInitialized();
    const email = await this.getEmail(emailId);
    if (!email || !email.snoozeUntil) return null;
    return {
      id: `snooze-${emailId}`,
      emailId,
      threadId: email.threadId,
      snoozeUntil: email.snoozeUntil,
      originalFolderId: email.folderId,
      originalTags: email.tags || '||',
      createdAt: email.createdAt,
    };
  }

  async getSnoozedCount(): Promise<number> {
    this.ensureInitialized();
    return this.emailRepo.getSnoozedCount();
  }

  // ========== AI Categories ==========

  async upsertEmailAICategory(category: EmailAICategory): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.upsertCategory(category);
  }

  async getEmailAICategory(emailId: string): Promise<EmailAICategory | null> {
    this.ensureInitialized();
    return this.aiRepo.getCategory(emailId);
  }

  async removeEmailAICategory(emailId: string): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.removeCategory(emailId);
  }

  async getEmailsByAICategory(categoryColumn: string, options: { limit?: number; offset?: number } = {}): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.aiRepo.getEmailsByCategory(categoryColumn, options);
  }

  async getAICategoryCounts(): Promise<AICategoryCounts> {
    this.ensureInitialized();
    return this.aiRepo.getCategoryCounts();
  }

  async getEmailsWithoutAICategory(limit: number = 100): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.aiRepo.getEmailsWithoutCategory(limit);
  }

  async deleteEmailAICategory(emailId: string): Promise<void> {
    return this.removeEmailAICategory(emailId);
  }

  // ========== Dynamic Category Definitions ==========

  getCategoryDefinitions(): CategoryDefinition[] {
    this.ensureInitialized();
    return this.aiRepo.getCategoryDefinitions();
  }

  getEnabledCategoryDefinitions(): CategoryDefinition[] {
    this.ensureInitialized();
    return this.aiRepo.getEnabledCategoryDefinitions();
  }

  upsertCategoryDefinition(def: Partial<CategoryDefinition> & { slug: string }): void {
    this.ensureInitialized();
    this.aiRepo.upsertCategoryDefinition(def);
    // Adding a category whose slug retroactively matches existing tags changes
    // has_category derivation without touching any email row (no trigger fires),
    // so enqueue affected threads explicitly.
    this.dirtyThreadsForCategorySlug(def.slug);
  }

  createCategoryDefinition(input: Parameters<AIRepository['createCategoryDefinition']>[0]): ReturnType<AIRepository['createCategoryDefinition']> {
    this.ensureInitialized();
    return this.aiRepo.createCategoryDefinition(input);
  }

  restoreCategoryDefinition(slug: string): CategoryDefinition | null {
    this.ensureInitialized();
    return this.aiRepo.restoreCategoryDefinition(slug);
  }

  deleteCategoryDefinition(slug: string): boolean {
    this.ensureInitialized();
    const result = this.aiRepo.deleteCategoryDefinition(slug);
    // The mail that loses the tag is queued by the emails triggers, but a tag that stays
    // (it is also a folder's or a label's) still stops counting as a category.
    this.dirtyThreadsForCategorySlug(slug);
    return result;
  }

  /**
   * Enqueue every thread carrying `|slug|` for a read-model rebuild. Category
   * definition edits change what `has_category` derives to (the rollup counts
   * ALL defined slugs) without changing any `emails` row, so the emails triggers
   * never see them — this closes that gap. Best-effort; the periodic drain still
   * converges if it throws.
   */
  private dirtyThreadsForCategorySlug(slug: string): void {
    if (!this.db || !slug) return;
    try {
      enqueueThreadsTaggedWith(this.db, slug);
      this.readModel?.schedule();
    } catch (error) {
      log.warn(`[Storage] Failed to enqueue threads for category ${categoryLogLabel(slug, false)}:`, errorDiagnostic(error));
    }
  }

  toggleCategoryDefinition(slug: string, enabled: boolean): void {
    this.ensureInitialized();
    return this.aiRepo.toggleCategoryDefinition(slug, enabled);
  }

  saveEmailCategories(
    emailId: string,
    categories: { slug: string; confidence: number }[],
    isSpam: boolean,
    reasoning: string,
    processedAt: number,
    confidence: number,
  ): void {
    this.ensureInitialized();
    return this.aiRepo.saveEmailCategories(emailId, categories, isSpam, reasoning, processedAt, confidence);
  }

  saveEmailCategoriesBatch(batch: Array<{
    emailId: string;
    categories: { slug: string; confidence: number }[];
    isSpam: boolean;
    reasoning: string;
    processedAt: number;
    confidence: number;
  }>): number {
    this.ensureInitialized();
    return this.aiRepo.saveEmailCategoriesBatch(batch);
  }

  async getEmailsByDynamicCategory(categorySlug: string, options: { limit?: number; offset?: number; folderId?: string } = {}): Promise<EmailRecord[]> {
    this.ensureInitialized();
    return this.aiRepo.getEmailsByDynamicCategory(categorySlug, { ...options, orTags: this.labelRepo.folderPathsOf(categorySlug) });
  }

  countEmailsByDynamicCategory(slug: string): number {
    this.ensureInitialized();
    return this.aiRepo.countEmailsByDynamicCategory(slug, this.labelRepo.folderPathsOf(slug));
  }

  getDynamicCategoryCounts(folderId?: string, mode: 'unread' | 'total' = 'unread'): DynamicCategoryCounts {
    this.ensureInitialized();
    return this.aiRepo.getDynamicCategoryCounts(folderId, mode);
  }

  getEmailCategoriesBatch(emailIds: string[]): Record<string, string[]> {
    this.ensureInitialized();
    return this.aiRepo.getEmailCategoriesBatch(emailIds);
  }

  // ========== Spammers Management ==========

  async addSpammer(spammer: SpammerRecord): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.addSpammer(spammer);
  }

  async removeSpammer(email: string): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.removeSpammer(email);
  }

  async isSpammer(email: string): Promise<boolean> {
    this.ensureInitialized();
    return this.aiRepo.isSpammer(email);
  }

  // ========== Remote-image sender allowlist ==========

  async allowSenderImages(email: string): Promise<void> {
    this.ensureInitialized();
    const addr = (email || '').trim().toLowerCase();
    if (!addr) return;
    this.db!.prepare('INSERT OR IGNORE INTO image_allowed_senders (email) VALUES (?)').run(addr);
  }

  // ========== Trusted senders (see migration v95) ==========

  /**
   * Vouch for a sender: their authenticated mail bypasses the spam filter from
   * now on. Idempotent. Exact address — "Name <addr>" is reduced to `addr`.
   */
  async trustSender(email: string): Promise<void> {
    this.ensureInitialized();
    const addr = bareSenderAddress(email);
    if (!addr) return;
    this.db!.prepare('INSERT OR IGNORE INTO trusted_senders (email) VALUES (?)').run(addr);
  }

  /** Withdraw trust (the Security page's remove, or a Report spam). */
  async untrustSender(email: string): Promise<void> {
    this.ensureInitialized();
    const addr = bareSenderAddress(email);
    if (!addr) return;
    this.db!.prepare('DELETE FROM trusted_senders WHERE email = ?').run(addr);
  }

  async isTrustedSender(email: string): Promise<boolean> {
    this.ensureInitialized();
    const addr = bareSenderAddress(email);
    if (!addr) return false;
    return !!this.db!.prepare('SELECT 1 FROM trusted_senders WHERE email = ?').get(addr);
  }

  /** Every trusted sender, newest first. */
  async getTrustedSenders(): Promise<Array<{ email: string; createdAt: number }>> {
    this.ensureInitialized();
    const rows = this.db!.prepare(
      'SELECT email, created_at FROM trusted_senders ORDER BY created_at DESC, email',
    ).all() as Array<{ email: string; created_at: number }>;
    return rows.map((r) => ({ email: r.email, createdAt: r.created_at }));
  }

  // ---- link trust/block rules (see migration v85) --------------------------

  /** Every rule, newest first. */
  async listLinkDomainRules(): Promise<Array<{ id: number; senderDomain: string; shownDomain: string; actualDomain: string; verdict: 'trust' | 'block'; createdAt: number }>> {
    this.ensureInitialized();
    const rows = this.db!.prepare(
      `SELECT id, sender_domain, shown_domain, actual_domain, verdict, created_at
       FROM link_domain_rules ORDER BY created_at DESC, id DESC`,
    ).all() as Array<{ id: number; sender_domain: string; shown_domain: string; actual_domain: string; verdict: 'trust' | 'block'; created_at: number }>;
    return rows.map((r) => ({
      id: r.id, senderDomain: r.sender_domain, shownDomain: r.shown_domain,
      actualDomain: r.actual_domain, verdict: r.verdict, createdAt: r.created_at,
    }));
  }

  /**
   * Record a verdict on one (sender, shown → actual) triple. Re-recording the
   * same triple REPLACES the verdict — trusting a pair you had blocked, or the
   * reverse, is a change of mind, not a second row.
   */
  async addLinkDomainRule(rule: { senderDomain: string; shownDomain: string; actualDomain: string; verdict: 'trust' | 'block' }): Promise<void> {
    this.ensureInitialized();
    const norm = (v: string) => (v || '').trim().toLowerCase();
    const sender = norm(rule.senderDomain);
    const shown = norm(rule.shownDomain);
    const actual = norm(rule.actualDomain);
    if (!shown || !actual) return;
    this.db!.prepare(
      `INSERT INTO link_domain_rules (sender_domain, shown_domain, actual_domain, verdict)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(sender_domain, shown_domain, actual_domain)
       DO UPDATE SET verdict = excluded.verdict, created_at = unixepoch()`,
    ).run(sender, shown, actual, rule.verdict);
  }

  async removeLinkDomainRule(id: number): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare('DELETE FROM link_domain_rules WHERE id = ?').run(id);
  }

  /** Forget a sender's remote-image allowance (the Security page's revoke). */
  async disallowSenderImages(email: string): Promise<void> {
    this.ensureInitialized();
    const addr = (email || '').trim().toLowerCase();
    if (!addr) return;
    this.db!.prepare('DELETE FROM image_allowed_senders WHERE email = ?').run(addr);
  }

  async getImageAllowedSenders(): Promise<string[]> {
    this.ensureInitialized();
    const rows = this.db!.prepare('SELECT email FROM image_allowed_senders').all() as Array<{ email: string }>;
    return rows.map((r) => r.email);
  }

  /**
   * Everyone the user has written to from this account — the "people you've
   * emailed" source for the remote-image 'trusted' mode.
   *
   * Read off `sender_stats`, which lives in THIS mailbox's database (unlike the
   * contact directory, which is shared by every account), so one account's
   * correspondents never vouch for mail arriving at another. Only
   * `sent_to_count`, which counts mail that actually went out (the ingest of
   * Sent-folder mail and the contact scan write it). NOT `replied_count`
   * alone: the ingest and the scan raise it together with `sent_to_count`, so a
   * row carrying only a reply count comes from a logged "reply" action — which
   * the AI agent logs when it merely SAVES a draft reply, never sent.
   */
  async getEmailedAddresses(): Promise<string[]> {
    this.ensureInitialized();
    const rows = this.db!.prepare(
      `SELECT DISTINCT LOWER(TRIM(email)) AS email FROM sender_stats
        WHERE COALESCE(sent_to_count, 0) > 0`,
    ).all() as Array<{ email: string | null }>;
    return rows.map((r) => r.email ?? '').filter((email) => email.includes('@'));
  }

  async isSpammerDomain(domain: string): Promise<boolean> {
    this.ensureInitialized();
    return this.aiRepo.isSpammerDomain(domain);
  }

  async getSpammers(options: { limit?: number; offset?: number; search?: string } = {}): Promise<SpammerRecord[]> {
    this.ensureInitialized();
    return this.aiRepo.getSpammers(options);
  }

  async getSpammerCount(search?: string): Promise<number> {
    this.ensureInitialized();
    return this.aiRepo.getSpammerCount(search);
  }

  // ========== Thread Summaries ==========

  async upsertThreadSummary(summary: ThreadSummaryRecord): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.upsertSummary(summary);
  }

  async getThreadSummary(threadId: string): Promise<ThreadSummaryRecord | null> {
    this.ensureInitialized();
    return this.aiRepo.getSummary(threadId);
  }

  async deleteThreadSummary(threadId: string): Promise<void> {
    this.ensureInitialized();
    return this.aiRepo.deleteSummary(threadId);
  }

  async getUnprocessedEmailCount(limit: number = 10000, skipRead: boolean = false): Promise<number> {
    this.ensureInitialized();
    return this.aiRepo.getUnprocessedEmailCount(limit, skipRead);
  }

  upsertCategoryBatch(categories: Array<{
    emailId: string;
    isImportant: boolean | number;
    isSpam: boolean | number;
    isReminder: boolean | number;
    isWaitingReply: boolean | number;
    isNeedsResponse: boolean | number;
    isMeetingRelated: boolean | number;
    isInvoiceBilling: boolean | number;
    reasoning?: string | null;
    confidence: number;
    processedAt: number;
  }>): number {
    this.ensureInitialized();
    return this.aiRepo.upsertCategoryBatch(categories);
  }

  getEligibleEmailsForAI(limit: number = 100, skipRead: boolean = true): import('@sarvinbox/core').EmailRecord[] {
    this.ensureInitialized();
    return this.aiRepo.getEligibleEmailsForAI(limit, skipRead);
  }

  incrementParseFailureCount(emailId: string): number {
    this.ensureInitialized();
    return this.aiRepo.incrementParseFailureCount(emailId);
  }

  resetParseFailureCount(emailId: string): void {
    this.ensureInitialized();
    this.aiRepo.resetParseFailureCount(emailId);
  }

  getParseFailureCounts(maxRetries: number): { pendingRetry: number; givenUp: number } {
    this.ensureInitialized();
    return this.aiRepo.getParseFailureCounts(maxRetries);
  }

  // ========== Pending Operations ==========

  async savePendingOperation(op: PendingOperationInput): Promise<number> {
    this.ensureInitialized();
    const result = this.db!.prepare(`
      INSERT OR REPLACE INTO pending_operations (type, folder_path, uid, data, status, retry_count, uid_validity, message_id, next_retry_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `).run(op.type, op.folderPath, op.uid, op.data ? JSON.stringify(op.data) : null, op.retryCount, op.uidValidity ?? null, op.messageId ?? null, op.notBefore ?? null);
    return Number(result.lastInsertRowid);
  }

  async savePendingOperationsBatch(ops: PendingOperationInput[]): Promise<number[]> {
    this.ensureInitialized();
    const ids: number[] = [];
    const insert = this.db!.prepare(`
      INSERT OR REPLACE INTO pending_operations (type, folder_path, uid, data, status, retry_count, uid_validity, message_id, next_retry_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `);
    const transaction = this.db!.transaction((items: PendingOperationInput[]) => {
      for (const op of items) {
        const result = insert.run(op.type, op.folderPath, op.uid, op.data ? JSON.stringify(op.data) : null, op.retryCount, op.uidValidity ?? null, op.messageId ?? null, op.notBefore ?? null);
        ids.push(Number(result.lastInsertRowid));
      }
    });
    transaction(ops);
    return ids;
  }

  async getPendingOperations(): Promise<Array<{ id: number; type: string; folderPath: string; uid: number; data: any; status: string; retryCount: number; createdAt: number; uidValidity: number | null; messageId: string | null; notBefore: number | null }>> {
    this.ensureInitialized();
    // Exclude dead-lettered ('failed') rows — those are surfaced/retried
    // explicitly and must not be auto-reloaded into the live queue on startup.
    // created_at has whole seconds, so the row id settles which came first.
    const rows = this.db!.prepare("SELECT * FROM pending_operations WHERE status != 'failed' ORDER BY created_at ASC, id ASC").all() as any[];
    return rows.map(row => ({
      id: row.id,
      type: row.type,
      folderPath: row.folder_path,
      uid: row.uid,
      data: row.data ? JSON.parse(row.data) : null,
      status: row.status || 'pending',
      retryCount: row.retry_count,
      createdAt: row.created_at,
      uidValidity: row.uid_validity ?? null,
      messageId: row.message_id ?? null,
      // An action held for its Undo time (the column doubles as "not before").
      notBefore: row.next_retry_at ?? null,
    }));
  }

  async getPendingOperationUidsByFolder(folderPath: string): Promise<number[]> {
    this.ensureInitialized();
    // Failed read/star operations revert to the actual server flag. A failed
    // classification operation retains the user's explicit choice until they
    // retry or discard it; otherwise a refresh could erase their choice and
    // send the message back to AI while the failed action remains in the queue.
    //
    // Only operations from the folder's CURRENT UID space protect a UID: once a
    // UIDVALIDITY change has been re-keyed, an older row's number belongs to a
    // different message, whose server flags it must not hold back. A row with
    // no recorded space (NULL, pre-v107) or none to record (0) still counts.
    const rows = this.db!.prepare(
      `SELECT DISTINCT uid FROM pending_operations WHERE folder_path = ? AND uid > 0 AND (
        status IN ('pending','executing') OR (status = 'failed' AND type IN (
          'setImportance','setCategorySelection','applyCategoryLabel','removeCategoryLabel'
        ))
      ) AND (
        COALESCE(uid_validity, 0) = 0
        OR uid_validity = COALESCE((SELECT f.uid_validity FROM folders f WHERE f.path = ?), uid_validity)
      )`
    ).all(folderPath, folderPath) as Array<{ uid: number }>;
    return rows.map(row => row.uid);
  }

  async getPendingOperationMessageIds(folderPath?: string): Promise<string[]> {
    this.ensureInitialized();
    // For one folder the rule of getPendingOperationUidsByFolder, minus the UID
    // space: a Message-ID still names the message after a re-key. For the whole
    // account every row counts, failed ones included: the user may retry them.
    // A 'readBack' only asks the server: it is no change of the user to protect.
    const rows = this.db!.prepare(
      `SELECT DISTINCT message_id AS messageId FROM pending_operations
       WHERE message_id IS NOT NULL AND message_id != '' AND type != 'readBack'${folderPath === undefined ? '' : ` AND folder_path = ? AND (
        status IN ('pending','executing') OR (status = 'failed' AND type IN (
          'setImportance','setCategorySelection','applyCategoryLabel','removeCategoryLabel'
        ))
      )`}`
    ).all(...(folderPath === undefined ? [] : [folderPath])) as Array<{ messageId: string }>;
    return rows.map(row => row.messageId);
  }

  async notePendingOperations(ids: number[], note: Record<string, unknown>): Promise<void> {
    this.ensureInitialized();
    const add = this.db!.prepare("UPDATE pending_operations SET data = json_patch(COALESCE(data, '{}'), ?) WHERE id = ?");
    this.db!.transaction((list: number[]) => {
      for (const id of list) add.run(JSON.stringify(note), id);
    })(ids);
  }

  async updatePendingOperationStatus(id: number, status: string): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare('UPDATE pending_operations SET status = ? WHERE id = ?').run(status, id);
  }

  async getRowIdentities(query: RowIdentityQuery): Promise<RowIdentity[]> {
    this.ensureInitialized();
    // Three small columns, never the bodies: the queue reads this for every
    // action it persists, a bulk one included.
    const found: RowIdentity[] = [];
    const run = (where: string, params: unknown[]) => {
      const rows = this.db!.prepare(`SELECT id, folder_id, uid, message_id FROM emails WHERE ${where}`).all(...params) as Array<{ id: string; folder_id: string; uid: number | null; message_id: string }>;
      for (const r of rows) found.push({ id: r.id, folderId: r.folder_id, uid: r.uid, messageId: r.message_id });
    };
    const chunks = <T>(list: T[]): T[][] => {
      const out: T[][] = [];
      for (let i = 0; i < list.length; i += 500) out.push(list.slice(i, i + 500));
      return out;
    };
    if ('ids' in query) {
      for (const c of chunks(query.ids)) run(`id IN (${c.map(() => '?').join(',')})`, c);
    } else if ('messageIds' in query) {
      for (const c of chunks(query.messageIds)) run(`message_id IN (${c.map(() => '?').join(',')})`, c);
    } else if (query.uids === undefined) {
      run('folder_id = ?', [query.folderId]);
    } else {
      for (const c of chunks(query.uids)) run(`folder_id = ? AND uid IN (${c.map(() => '?').join(',')})`, [query.folderId, ...c]);
    }
    return found;
  }

  async getEmailTitles(ids: string[]): Promise<EmailTitle[]> {
    this.ensureInitialized();
    const read = this.db!.prepare('SELECT id, subject, from_name AS fromName, from_address AS fromAddress FROM emails WHERE id = ?');
    return ids.flatMap((id) => (read.get(id) as EmailTitle | undefined) ?? []);
  }

  async claimPendingOperations(ids: number[], now: number = Math.floor(Date.now() / 1000)): Promise<number[]> {
    this.ensureInitialized();
    if (ids.length === 0) return [];
    // Compare-and-set, as claimPendingSend: only a row STILL waiting moves to
    // 'executing'. A row discarded from the Outbox, dead-lettered, or replaced
    // by a newer identical action since the queue read it changes nothing, and
    // the queue must not send its command. Neither may a row whose Undo time is
    // still running. A claim clears the hold: from here on the server may have
    // the change, so Undo must not take the row back (cancelHeldOperations).
    const claim = this.db!.prepare(`
      UPDATE pending_operations SET status = 'executing', next_retry_at = NULL
       WHERE id = ? AND status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
    `);
    const claimed: number[] = [];
    this.db!.transaction((list: number[]) => {
      for (const id of list) if (claim.run(id, now).changes > 0) claimed.push(id);
    })(ids);
    return claimed;
  }

  async cancelHeldOperations(ids: number[]): Promise<number[]> {
    this.ensureInitialized();
    if (ids.length === 0) return [];
    // One statement per row, so the check and the removal cannot be split by a
    // drain that claims it. Only a row still held counts: one that was claimed
    // once has lost its hold, even when a dropped connection put it back to
    // 'pending' — the server may already have carried it out.
    const cancel = this.db!.prepare("DELETE FROM pending_operations WHERE id = ? AND status = 'pending' AND next_retry_at IS NOT NULL");
    const cancelled: number[] = [];
    this.db!.transaction((list: number[]) => {
      for (const id of list) if (cancel.run(id).changes > 0) cancelled.push(id);
    })(ids);
    return cancelled;
  }

  async updatePendingOperationRetry(id: number, retryCount: number): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare('UPDATE pending_operations SET retry_count = ? WHERE id = ?').run(retryCount, id);
  }

  async deletePendingOperation(id: number): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare('DELETE FROM pending_operations WHERE id = ?').run(id);
  }

  async deletePendingOperationsBatch(ids: number[]): Promise<void> {
    this.ensureInitialized();
    if (ids.length === 0) return;
    const del = this.db!.prepare('DELETE FROM pending_operations WHERE id = ?');
    const transaction = this.db!.transaction((ids: number[]) => {
      for (const id of ids) {
        del.run(id);
      }
    });
    transaction(ids);
  }

  async deleteFailedOperations(): Promise<number> {
    this.ensureInitialized();
    const info = this.db!.prepare("DELETE FROM pending_operations WHERE status = 'failed'").run();
    return info.changes;
  }

  async deleteFailedOperation(id: number): Promise<boolean> {
    this.ensureInitialized();
    // One statement: the state is checked where the row is deleted, so a
    // retry that re-armed it a moment ago keeps it (a pending operation is
    // the user's change still on its way to the server).
    const info = this.db!.prepare("DELETE FROM pending_operations WHERE id = ? AND status = 'failed'").run(id);
    return info.changes > 0;
  }

  async clearPendingOperations(): Promise<void> {
    this.ensureInitialized();
    this.db!.exec('DELETE FROM pending_operations');
  }

  // ---- Dead-letter (failed) operations ----

  async markPendingOperationFailed(
    id: number,
    lastError: string,
    detail?: { attemptedCommand?: string; serverResponse?: string },
  ): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare(
      "UPDATE pending_operations SET status = 'failed', last_error = ?, attempted_command = ?, server_response = ? WHERE id = ?"
    ).run(lastError, detail?.attemptedCommand ?? null, detail?.serverResponse ?? null, id);
  }

  // Cap the dead-letter list so a pathological pile-up can't bloat the settings
  // pane / IPC payload. The true total is available via getQueueStats().failed.
  async getFailedOperations(limit = 200): Promise<Array<{ id: number; type: string; folderPath: string; uid: number; data: any; status: string; retryCount: number; lastError: string | null; attemptedCommand: string | null; serverResponse: string | null; nextRetryAt: number | null; createdAt: number; uidValidity: number | null; messageId: string | null }>> {
    this.ensureInitialized();
    const rows = this.db!.prepare("SELECT * FROM pending_operations WHERE status = 'failed' ORDER BY created_at DESC LIMIT ?").all(limit) as any[];
    return rows.map(row => ({
      id: row.id,
      type: row.type,
      folderPath: row.folder_path,
      uid: row.uid,
      data: row.data ? JSON.parse(row.data) : null,
      status: row.status,
      retryCount: row.retry_count,
      lastError: row.last_error ?? null,
      attemptedCommand: row.attempted_command ?? null,
      serverResponse: row.server_response ?? null,
      nextRetryAt: row.next_retry_at ?? null,
      createdAt: row.created_at,
      uidValidity: row.uid_validity ?? null,
      messageId: row.message_id ?? null,
    }));
  }

  async resetFailedOperation(id: number): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare(
      "UPDATE pending_operations SET status = 'pending', retry_count = 0, next_retry_at = NULL WHERE id = ?"
    ).run(id);
  }

  async getPendingOperationCounts(): Promise<{ pending: number; failed: number }> {
    this.ensureInitialized();
    const row = this.db!.prepare(`
      SELECT
        SUM(CASE WHEN status = 'failed' THEN 0 ELSE 1 END) AS pending,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM pending_operations
    `).get() as { pending: number | null; failed: number | null };
    return { pending: row.pending ?? 0, failed: row.failed ?? 0 };
  }

  // ========== Pending Sends (Outbox) ==========

  async savePendingSend(payload: unknown, nextRetryAt?: number): Promise<number> {
    this.ensureInitialized();
    const result = this.db!.prepare(`
      INSERT INTO pending_sends (payload, status, retry_count, next_retry_at)
      VALUES (?, 'pending', 0, ?)
    `).run(JSON.stringify(payload), nextRetryAt ?? null);
    return Number(result.lastInsertRowid);
  }

  async scheduleSend(payload: unknown, sendAt: number): Promise<number> {
    this.ensureInitialized();
    // next_retry_at AND scheduled_at: the first is what the drain reads, the
    // second is what the user asked for. A transient failure rewrites the
    // former (backoff) and must leave the latter alone, or the Outbox stops
    // being able to say when the message was meant to go.
    const result = this.db!.prepare(`
      INSERT INTO pending_sends (payload, status, retry_count, next_retry_at, scheduled_at)
      VALUES (?, 'pending', 0, ?, ?)
    `).run(JSON.stringify(payload), sendAt, sendAt);
    return Number(result.lastInsertRowid);
  }

  async rescheduleSend(id: number, sendAt: number): Promise<boolean> {
    this.ensureInitialized();
    const now = Math.floor(Date.now() / 1000);
    // Guarded exactly like cancelHeldSend: only a send still WAITING can move.
    // Once the drain has it (executing/append_pending/failed) the message is
    // already on its way, and pretending otherwise would show a delivery time
    // for mail that has been delivered.
    const res = this.db!.prepare(`
      UPDATE pending_sends
      SET next_retry_at = ?, scheduled_at = ?, updated_at = unixepoch()
      WHERE id = ? AND status = 'pending' AND next_retry_at IS NOT NULL AND next_retry_at > ?
    `).run(sendAt, sendAt, id, now);
    return res.changes > 0;
  }

  async cancelHeldSend(id: number): Promise<boolean> {
    this.ensureInitialized();
    const now = Math.floor(Date.now() / 1000);
    // Only delete a send that is STILL held for the undo window (pending + a
    // future next_retry_at). Once it's executing/failed/due, undo is too late and
    // we leave it — transmitting a mail the user tried to unsend beats losing it.
    const res = this.db!.prepare(
      `DELETE FROM pending_sends WHERE id = ? AND status = 'pending' AND next_retry_at IS NOT NULL AND next_retry_at > ?`,
    ).run(id, now);
    return res.changes > 0;
  }

  async clearSendHold(id: number): Promise<void> {
    this.ensureInitialized();
    // Release the undo-hold so the drain treats it as due now. Guarded to
    // pending+held rows so it can't disturb an executing/failed send.
    // scheduled_at is cleared with it: the wait is over, so from here this is an
    // ordinary outbox send. Leaving it set would make the first retry backoff
    // (which also parks next_retry_at in the future) read as "scheduled again",
    // and the message would reappear under Scheduled with a delivery time that
    // is really a retry time.
    // created_at becomes the time a SCHEDULED send was due (now, when it is sent
    // early): the outbox gives up on a send that has waited too long, and one
    // written last week for today has not waited for a week.
    this.db!.prepare(
      `UPDATE pending_sends SET next_retry_at = NULL,
         created_at = CASE WHEN scheduled_at IS NULL THEN created_at ELSE MAX(created_at, MIN(scheduled_at, unixepoch())) END,
         scheduled_at = NULL, updated_at = unixepoch() WHERE id = ? AND status = 'pending'`,
    ).run(id);
  }

  async getDueSends(now: number): Promise<Array<{ id: number; payload: any; status: string; retryCount: number; lastError: string | null; nextRetryAt: number | null; scheduledAt: number | null; createdAt: number; updatedAt: number }>> {
    this.ensureInitialized();
    const rows = this.db!.prepare(`
      SELECT * FROM pending_sends
      WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
      ORDER BY created_at ASC
    `).all(now) as any[];
    return rows.map(row => this.mapPendingSend(row));
  }

  // Return type inferred from mapPendingSend so the durability columns
  // (smtp_accepted, sent_append_pending) reach every caller: an explicit
  // narrower signature here is what hid "already delivered" from the Outbox.
  async getAllSends() {
    this.ensureInitialized();
    const rows = this.db!.prepare('SELECT * FROM pending_sends ORDER BY created_at ASC').all() as any[];
    return rows.map(row => this.mapPendingSend(row));
  }

  private mapPendingSend(row: any) {
    return {
      id: row.id,
      payload: row.payload ? JSON.parse(row.payload) : null,
      status: row.status || 'pending',
      retryCount: row.retry_count,
      lastError: row.last_error ?? null,
      nextRetryAt: row.next_retry_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      smtpAccepted: !!row.smtp_accepted,
      sentAppendPending: !!row.sent_append_pending,
      rawMime: row.raw_mime ?? null,
      messageId: row.sent_message_id ?? null,
      scheduledAt: row.scheduled_at ?? null,
    };
  }

  async markSendAppendPending(id: number, rawMime: string, messageId: string): Promise<void> {
    this.ensureInitialized();
    // Atomic single UPDATE: once this commits the row can never be re-sent
    // (smtp_accepted=1); it will only be appended. status='append_pending' keeps
    // it out of the normal send path (getDueSends) and the executing→pending
    // crash reset.
    this.db!.prepare(`
      UPDATE pending_sends
      SET smtp_accepted = 1,
          sent_append_pending = 1,
          raw_mime = ?,
          sent_message_id = ?,
          status = 'append_pending',
          updated_at = unixepoch()
      WHERE id = ?
    `).run(rawMime, messageId, id);
  }

  /**
   * The sends whose Sent copy still has to be uploaded. `now` (unix seconds)
   * excludes the ones parked by {@link deferAppendPending}; omitted, every
   * append-pending row comes back, due or not.
   */
  async getAppendPendingSends(now?: number): Promise<Array<{ id: number; payload: any; status: string; retryCount: number; lastError: string | null; nextRetryAt: number | null; createdAt: number; updatedAt: number; smtpAccepted?: boolean; sentAppendPending?: boolean; rawMime?: string | null; messageId?: string | null }>> {
    this.ensureInitialized();
    const rows = (now === undefined
      ? this.db!.prepare(
          "SELECT * FROM pending_sends WHERE sent_append_pending = 1 ORDER BY created_at ASC"
        ).all()
      : this.db!.prepare(
          `SELECT * FROM pending_sends
           WHERE sent_append_pending = 1 AND (next_retry_at IS NULL OR next_retry_at <= ?)
           ORDER BY created_at ASC`
        ).all(now)) as any[];
    return rows.map(row => this.mapPendingSend(row));
  }

  /**
   * Park a Sent APPEND that could not be completed, so the next drains skip it
   * until `nextRetryAt` instead of retrying every minute forever.
   *
   * Deliberately NOT updatePendingSendAttempt: that sets status='pending', and
   * 'pending' is exactly what getDueSends selects — this row's message has
   * already been accepted by SMTP, so putting it back there would SEND IT
   * AGAIN. Only the retry bookkeeping moves; sent_append_pending and the
   * 'append_pending' status stay as they are.
   */
  async deferAppendPending(id: number, nextRetryAt: number, attempt: number, lastError: string): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare(`
      UPDATE pending_sends
      SET retry_count = ?, last_error = ?, next_retry_at = ?, updated_at = unixepoch()
      WHERE id = ? AND sent_append_pending = 1
    `).run(attempt, lastError, nextRetryAt, id);
  }

  async updatePendingSendAttempt(id: number, retryCount: number, lastError: string, nextRetryAt: number): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare(`
      UPDATE pending_sends
      SET status = 'pending', retry_count = ?, last_error = ?, next_retry_at = ?, updated_at = unixepoch()
      WHERE id = ?
    `).run(retryCount, lastError, nextRetryAt, id);
  }

  async updatePendingSendStatus(id: number, status: string): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare('UPDATE pending_sends SET status = ?, updated_at = unixepoch() WHERE id = ?').run(status, id);
  }

  async claimPendingSend(id: number, now: number): Promise<boolean> {
    this.ensureInitialized();
    // ONE statement, so the check and the claim cannot be split by another
    // drain: only a send still waiting AND due moves to 'executing'. A second
    // claimant (another drain, an immediate send racing the timer) changes
    // nothing and is told so — it must not transmit.
    const res = this.db!.prepare(`
      UPDATE pending_sends SET status = 'executing', updated_at = unixepoch()
       WHERE id = ? AND status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
    `).run(id, now);
    return res.changes > 0;
  }

  async markPendingSendFailed(id: number, lastError: string): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare(
      "UPDATE pending_sends SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?"
    ).run(lastError, id);
  }

  async resetPendingSend(id: number): Promise<void> {
    this.ensureInitialized();
    // A fresh start: every try and the whole waiting time again (created_at is
    // where that time begins). Never for a send being transmitted or already
    // accepted by the server: put back to 'pending' it would go out twice.
    this.db!.prepare(`
      UPDATE pending_sends
      SET status = 'pending', retry_count = 0, next_retry_at = NULL, scheduled_at = NULL,
          created_at = unixepoch(), updated_at = unixepoch()
      WHERE id = ? AND status IN ('pending', 'failed') AND COALESCE(smtp_accepted, 0) = 0
    `).run(id);
  }

  async deletePendingSend(id: number): Promise<void> {
    this.ensureInitialized();
    this.db!.prepare('DELETE FROM pending_sends WHERE id = ?').run(id);
  }

  async discardPendingSend(id: number): Promise<boolean> {
    this.ensureInitialized();
    this.db!.prepare("DELETE FROM pending_sends WHERE id = ? AND status <> 'executing'").run(id);
    return !this.db!.prepare('SELECT 1 FROM pending_sends WHERE id = ?').get(id);
  }

  async deleteFailedSends(): Promise<number> {
    this.ensureInitialized();
    const info = this.db!.prepare("DELETE FROM pending_sends WHERE status = 'failed'").run();
    return info.changes;
  }

  async clearPendingSends(): Promise<void> {
    this.ensureInitialized();
    this.db!.exec('DELETE FROM pending_sends');
  }

  async getPendingSendCounts(): Promise<{ pending: number; failed: number }> {
    this.ensureInitialized();
    // A row SMTP has already accepted is NOT pending: the mail is delivered and
    // only its Sent-folder copy is outstanding. Counting it put a badge on the
    // Outbox for a message the user had already received.
    const row = this.db!.prepare(`
      SELECT
        SUM(CASE WHEN status = 'failed' OR COALESCE(smtp_accepted, 0) = 1 THEN 0 ELSE 1 END) AS pending,
        SUM(CASE WHEN status = 'failed' AND COALESCE(smtp_accepted, 0) = 0 THEN 1 ELSE 0 END) AS failed
      FROM pending_sends
    `).get() as { pending: number | null; failed: number | null };
    return { pending: row.pending ?? 0, failed: row.failed ?? 0 };
  }

  // ========== Filter Rules ==========

  async getFilterRules() {
    this.ensureInitialized();
    return this.filterRepo.list();
  }

  async getEnabledFilterRules() {
    this.ensureInitialized();
    return this.filterRepo.listEnabled();
  }

  async createFilterRule(input: FilterRuleInput) {
    this.ensureInitialized();
    return this.filterRepo.create(input);
  }

  async updateFilterRule(id: string, updates: Partial<FilterRuleInput>) {
    this.ensureInitialized();
    return this.filterRepo.update(id, updates);
  }

  async deleteFilterRule(id: string) {
    this.ensureInitialized();
    this.filterRepo.delete(id);
  }

  async reorderFilterRules(orderedIds: string[]) {
    this.ensureInitialized();
    this.filterRepo.reorder(orderedIds);
  }

  // ========== Follow-up reminders ==========

  async createFollowUp(input: FollowUpInput) {
    this.ensureInitialized();
    return this.followUpRepo.create(input);
  }

  async listOpenFollowUps(limit?: number) {
    this.ensureInitialized();
    return this.followUpRepo.listOpen(limit);
  }

  async followUpHasReply(followUp: Pick<FollowUp, 'messageId' | 'fromAddress' | 'sentAt'>) {
    this.ensureInitialized();
    return this.followUpRepo.hasReply(followUp);
  }

  async setFollowUpStatus(id: string, status: FollowUpStatus) {
    this.ensureInitialized();
    return this.followUpRepo.setStatus(id, status);
  }

  // ========== Labels ==========

  async getLabels() {
    this.ensureInitialized();
    return this.labelRepo.list();
  }

  /** Why a new label cannot have this name, as a sentence for the user, or undefined. */
  async labelNameProblem(name: string) {
    this.ensureInitialized();
    return this.labelRepo.nameProblem(name);
  }

  async createLabel(input: LabelInput, syncedToServer = false) {
    this.ensureInitialized();
    return this.labelRepo.create(input, syncedToServer);
  }

  async updateLabel(id: string, updates: Partial<LabelInput>) {
    this.ensureInitialized();
    const label = this.labelRepo.update(id, updates);
    // A new name is a new tag on every mail that has the label.
    this.scheduleReadModelDrain();
    return label;
  }

  async deleteLabel(id: string) {
    this.ensureInitialized();
    this.labelRepo.delete(id);
    // It is off the mail that had it.
    this.scheduleReadModelDrain();
  }

  // ========== Threading Repair ==========

  /**
   * Walk the entire emails table and reattach broken thread_ids using
   * the same resolver the insert path uses (parent lookup → references
   * chain → subject + participant fallback). Pass `dryRun: true` first
   * to see what WOULD change before committing.
   *
   * Apply path is destructive — it rewrites thread_id on affected
   * emails and rebuilds the threads table to match. Conversation
   * extraction caches keyed on the OLD thread_id will become orphans
   * (the next visit to those threads triggers re-extraction anyway).
   */
  async repairThreading(options: { dryRun: boolean } = { dryRun: true }) {
    this.ensureInitialized();
    return repairThreadingImpl(this.db!, { ...options, selfAddresses: this.selfAddresses });
  }

  // ========== Helper Methods ==========

  private rowToEmailRecord(row: any): EmailRecord {
    // Delegate to EmailRepository's rowToRecord
    return this.emailRepo.rowToRecord(row);
  }
}

// ========== Type Exports ==========

export interface SnoozedEmail {
  id: string;
  emailId: string;
  threadId: string | null;
  snoozeUntil: number;
  originalFolderId: string;
  originalTags: string;
  createdAt: number;
}

export interface SenderStats {
  id: string;
  email: string;
  domain: string;
  receivedCount: number;
  repliedCount: number;
  sentToCount: number;
  readCount: number;
  deletedCount: number;
  firstSeen: number;
  lastReceived: number | null;
  lastReplied: number | null;
  lastSentTo: number | null;
  reputationScore: number;
  isVip: boolean;
  isBlocked: boolean;
  authPassCount: number;
  authFailCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface SignaturePattern {
  id: string;
  email: string;
  htmlSelector: string;
  sampleHtml: string | null;
  emailIds: string[];
  confidence: 'high' | 'medium' | 'low';
  usageCount: number;
  lastUsed: number;
  createdAt: number;
}

export interface EmailAICategory {
  id?: string;
  emailId: string;
  threadId?: string | null;
  isImportant: boolean;
  isSpam: boolean;
  isReminder: boolean;
  isWaitingReply: boolean;
  isNeedsResponse: boolean;
  isMeetingRelated: boolean;
  isInvoiceBilling: boolean;
  reasoning?: string | null;
  confidence: number;
  processedAt: number;
  modelUsed?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface SpammerRecord {
  id?: string;
  email: string;
  domain?: string | null;
  name?: string | null;
  reason?: string | null;
  reportedCount?: number;
  firstReportedAt?: number;
  lastReportedAt?: number;
  createdAt?: number;
}

export interface ThreadSummaryRecord {
  id?: string;
  threadId: string;
  summary: string;
  keyPoints: string[];
  participants: string[];
  lastEmailDate: number;
  emailCount: number;
  processedAt: number;
  modelUsed?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface AICategoryCounts {
  important: number;
  reminders: number;
  waitingReply: number;
  needsResponse: number;
  meeting: number;
  invoice: number;
}

/** Dynamic category counts — keyed by slug */
export type DynamicCategoryCounts = Record<string, number>;

/** Category definition record from ai_category_definitions table */
export interface CategoryDefinition {
  slug: string;
  name: string;
  description: string | null;
  prompt: string;
  icon: string;
  color: string;
  sortOrder: number;
  isSystem: boolean;
  isEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}
