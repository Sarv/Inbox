// Database migration system — Simplified for v2 tags schema
// Fresh start: just load schema.sql, no incremental migrations

import { readFileSync } from 'fs';
import { basename, join } from 'path';

import {
  logger,
  accountLogLabel,
  isRoleAddress,
  isNoReplyAddress,
  contactNameForAddress,
  normalizeSubject,
  parseSpamReasons,
  addTag, removeTag, hasTag, parseCategorySelection, detectProvider,
  GMAIL_NON_AUTHORITATIVE_CATEGORY_SLUGS,
  SEND_ATTEMPT_FAILED_MESSAGE, SEND_NOT_SENT_MESSAGE, SENT_COPY_PENDING_MESSAGE,
} from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { applyFtsSchema, FTS_REBUILD_SQL, FTS_TRIGGERS } from './fts-schema';
import { enqueueThreadsTaggedWith } from './read-model-dirty';
import { rawBodyExpression } from './repositories/body-storage';
import { createDepartedMailTable, DEPARTED_MAIL_TABLE } from './repositories/departed-mail';
import { clearInlineImageCache, inflateInlineImages } from './repositories/inline-image-store';
import { EMAIL_TAGS_TABLE, EMAIL_TAGS_TAG_INDEX, tagSplitRowsSql } from './repositories/tag-membership';
import { hasSharedContacts, SHARED } from './shared-contacts';

/**
 * Facts a migration cannot read off the connection it is handed.
 *
 * Only the adoption pass (v77) needs one so far: folding a mailbox's contacts
 * into the shared directory has to record WHICH mailbox they came from, and
 * the account id lives in the storage config, not in the database.
 *
 * Every field is optional and every migration must work without it — the
 * seeding script, the test fixtures and any direct `new SQLiteStorage(...)`
 * all open databases with no account behind them.
 */
export interface MigrationContext {
  /** Stable id of the account this database belongs to, when one is known. */
  accountId?: string;
  providerHost?: string;
}

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database, context: MigrationContext) => void;
  down?: (db: Database.Database, context: MigrationContext) => void;
}

/**
 * Does THIS mailbox still own a local `contacts` table?
 *
 * Contacts moved to the shared directory (`shared.contacts`, see
 * shared-contacts.ts), so every migration that was written to evolve a
 * per-account contacts table now has nothing to evolve on a database created
 * after the move — and must not try.
 *
 * Two different failures make this a hard guard rather than a tidy-up:
 *  - `PRAGMA table_info(contacts)` and `ALTER TABLE contacts` both resolve
 *    THROUGH the attached schema, so an unguarded migration would quietly
 *    alter the shared directory on behalf of one account.
 *  - `CREATE INDEX … ON contacts(…)` does NOT: an unqualified index is created
 *    in `main`, where the table no longer exists, so it throws `no such table:
 *    main.contacts` — and because migrations abort on the first throw, that one
 *    error would strand the database on a stale schema forever.
 *
 * Scoped to `main` on purpose (`sqlite_master`, not `sqlite_schema` across
 * schemas): the question is whether the table is HERE, not whether it is
 * reachable.
 */
export function hasLocalContactsTable(db: Database.Database): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM main.sqlite_master WHERE type = 'table' AND name = 'contacts'")
    .get() as { present: number } | undefined;
  return !!row;
}

/**
 * `ALTER TABLE <table> ADD COLUMN <column> <definition>`, skipped when the
 * column is already present.
 *
 * A bare ADD COLUMN throws `duplicate column name` — and because migrations run
 * in order and abort on the first throw, that ONE error blocks every later
 * migration for good: the app comes up on a stale schema and every feature
 * added since fails at the SQL layer. The column can legitimately be there
 * already: `schema.sql` for a fresh install carries the current shape, a
 * migration may have been partially applied before a crash, and a DB restored
 * from a newer build is downgraded then re-upgraded.
 *
 * Use this for every ADD COLUMN in a migration instead of a bare `db.exec`.
 */
export function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  definition: string,
  schema = 'main',
): boolean {
  // Both statements name the schema. Every table these migrations widen is a
  // per-account one, but the shared contact directory is ATTACHed to the same
  // connection and an unqualified name resolves THROUGH it once `main` has no
  // table of that name — which would silently alter one account's directory on
  // everyone's behalf. Note the two different placements SQLite requires:
  // `PRAGMA <schema>.table_info(<table>)`, but `ALTER TABLE <schema>.<table>`.
  const cols = db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${schema}.${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

/**
 * Migration manager
 */
export class MigrationManager {
  private migrations: Migration[] = [];

  constructor(private db: Database.Database, private context: MigrationContext = {}) {}

  register(migration: Migration): void {
    this.migrations.push(migration);
    this.migrations.sort((a, b) => a.version - b.version);
  }

  /**
   * 0 is a NEW database, and nothing else: a version that cannot be read THROWS.
   * It used to answer 0 for a damaged or locked file too, and every migration
   * then ran again on a mailbox that had them all.
   */
  getCurrentVersion(): number {
    const known = this.db
      .prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'schema_version'")
      .get();
    if (!known) return 0;
    const row = this.db
      .prepare('SELECT MAX(version) as version FROM main.schema_version')
      .get() as { version: number | null };
    return row.version || 0;
  }

  /** Whether this database exists already and has migrations still to run. */
  needsUpgrade(): boolean {
    const currentVersion = this.getCurrentVersion();
    return currentVersion > 0 && this.migrations.some((m) => m.version > currentVersion);
  }

  migrate(): void {
    const currentVersion = this.getCurrentVersion();
    const pendingMigrations = this.migrations.filter(m => m.version > currentVersion);

    if (pendingMigrations.length === 0) {
      logger.info('No pending migrations');
      return;
    }

    logger.info(`Running ${pendingMigrations.length} migrations`);

    for (const migration of pendingMigrations) {
      this.runMigration(migration);
    }

    logger.info('All migrations completed');
  }

  private runMigration(migration: Migration): void {
    logger.info(`Running migration ${migration.version}: ${migration.name}`);

    const transaction = this.db.transaction(() => {
      migration.up(this.db, this.context);
      this.db
        .prepare('INSERT OR IGNORE INTO schema_version (version) VALUES (?)')
        .run(migration.version);
    });

    try {
      transaction();
      logger.info(`Migration ${migration.version} completed`);
    } catch (error) {
      logger.error(`Migration ${migration.version} failed:`, error);
      throw error;
    }
  }

  rollback(targetVersion: number): void {
    const currentVersion = this.getCurrentVersion();
    if (targetVersion >= currentVersion) {
      logger.info('Nothing to rollback');
      return;
    }

    const migrationsToRollback = this.migrations
      .filter(m => m.version > targetVersion && m.version <= currentVersion)
      .reverse();

    // Check the WHOLE ladder before touching the database. Most migrations here
    // have no `down` (SQLite can't drop columns), and throwing part-way through
    // left the schema half-rolled-back with schema_version already decremented
    // for the steps that did run — a state no later `migrate()` can repair.
    // Refusing up front leaves the DB exactly as it was.
    const undoable = migrationsToRollback.filter((m) => !m.down);
    if (undoable.length > 0) {
      throw new Error(
        `Cannot roll back to ${targetVersion}: migration(s) ${undoable.map((m) => m.version).join(', ')} have no down function`,
      );
    }

    for (const migration of migrationsToRollback) {
      const transaction = this.db.transaction(() => {
        migration.down!(this.db, this.context);
        this.db
          .prepare('DELETE FROM schema_version WHERE version = ?')
          .run(migration.version);
      });

      try {
        transaction();
        logger.info(`Migration ${migration.version} rolled back`);
      } catch (error) {
        logger.error(`Rollback of migration ${migration.version} failed:`, error);
        throw error;
      }
    }
  }
}

/**
 * v24: Fresh start with unified tags schema
 * Loads schema.sql which creates all tables, indexes, triggers, and seed data
 */
export const initialTagsSchema: Migration = {
  version: 24,
  name: 'initial_tags_schema',
  up: (db) => {
    const schemaPath = join(__dirname, 'schema.sql');
    const schema = readFileSync(schemaPath, 'utf-8');
    db.exec(schema);
  },
  down: (db) => {
    db.exec(`
      DROP TABLE IF EXISTS conversation_extractions;
      DROP TABLE IF EXISTS ai_processing_queue;
      DROP TABLE IF EXISTS thread_summaries;
      DROP TABLE IF EXISTS pending_operations;
      DROP TABLE IF EXISTS signature_patterns;
      DROP TABLE IF EXISTS spammers;
      DROP TABLE IF EXISTS sender_stats;
      -- main-qualified on purpose. The shared contact directory is ATTACHed as
      -- schema "shared", and an unqualified DROP resolves through it once main
      -- has no such table -- so rolling ONE mailbox back would delete the
      -- address book of EVERY account. The main. prefix keeps the rollback
      -- local, and IF EXISTS makes it a no-op once this mailbox has adopted
      -- the directory and no longer owns a local contacts table.
      DROP TABLE IF EXISTS main.contacts;
      DROP TABLE IF EXISTS ai_category_definitions;
      DROP TABLE IF EXISTS embedding_metadata;
      DROP TABLE IF EXISTS attachments;
      DROP TABLE IF EXISTS emails;
      DROP TABLE IF EXISTS threads;
      DROP TABLE IF EXISTS folders;
      DROP TABLE IF EXISTS accounts;
      DROP TABLE IF EXISTS schema_version;
    `);
  },
};

/**
 * v25: Add chat extraction tracking columns to threads table
 */
export const chatExtractionTracking: Migration = {
  version: 25,
  name: 'chat_extraction_tracking',
  up: (db) => {
    // Add columns for tracking background conversation extraction
    // Check if columns already exist (schema.sql from migration 24 may have created them)
    const cols = db.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
    const colNames = new Set(cols.map(c => c.name));
    if (!colNames.has('chat_extracted_at')) {
      db.exec(`ALTER TABLE threads ADD COLUMN chat_extracted_at INTEGER DEFAULT NULL;`);
    }
    if (!colNames.has('chat_email_count')) {
      db.exec(`ALTER TABLE threads ADD COLUMN chat_email_count INTEGER DEFAULT 0;`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_threads_chat_extraction ON threads(chat_extracted_at, chat_email_count, message_count);`);
  },
  down: (db) => {
    db.exec(`
      DROP INDEX IF EXISTS idx_threads_chat_extraction;
    `);
    // SQLite doesn't support DROP COLUMN before 3.35.0, but we can leave the columns
  },
};

/**
 * v26: Add status column and unique index to pending_operations for crash-safe batched pipeline
 */
export const pendingOperationsUpgrade: Migration = {
  version: 26,
  name: 'pending_operations_status_and_unique_index',
  up: (db) => {
    const cols = db.prepare("PRAGMA table_info(pending_operations)").all() as { name: string }[];
    const colNames = new Set(cols.map(c => c.name));
    if (!colNames.has('status')) {
      db.exec(`ALTER TABLE pending_operations ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';`);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_ops_unique ON pending_operations(type, folder_path, uid);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_pending_ops_status ON pending_operations(status);`);
  },
  down: (db) => {
    db.exec(`DROP INDEX IF EXISTS idx_pending_ops_unique;`);
    db.exec(`DROP INDEX IF EXISTS idx_pending_ops_status;`);
  },
};

/**
 * v27: Add FTS5 full-text search index
 */
export const fts5SearchIndex: Migration = {
  version: 27,
  name: 'fts5_search_index',
  up: (db) => {
    // Create FTS5 virtual table
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS emails_fts USING fts5(
        email_id UNINDEXED,
        subject,
        from_address,
        from_name,
        to_address,
        cc_address,
        attachment_names,
        clean_body,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    // Triggers to keep FTS in sync
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS emails_fts_insert AFTER INSERT ON emails BEGIN
        INSERT INTO emails_fts(email_id, subject, from_address, from_name, to_address, cc_address, attachment_names, clean_body)
        VALUES (new.id, new.subject, new.from_address, new.from_name, new.to_address, new.cc_address, new.attachment_names, new.clean_body);
      END;
    `);

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS emails_fts_delete AFTER DELETE ON emails BEGIN
        DELETE FROM emails_fts WHERE email_id = old.id;
      END;
    `);

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS emails_fts_update AFTER UPDATE ON emails BEGIN
        DELETE FROM emails_fts WHERE email_id = old.id;
        INSERT INTO emails_fts(email_id, subject, from_address, from_name, to_address, cc_address, attachment_names, clean_body)
        VALUES (new.id, new.subject, new.from_address, new.from_name, new.to_address, new.cc_address, new.attachment_names, new.clean_body);
      END;
    `);

    // Backfill FTS from existing emails.
    //
    // Only rows NOT already indexed. The table is created with IF NOT EXISTS and
    // may already be populated — schema.sql builds it for a fresh install, and
    // the insert trigger above indexes every row written since. A blind
    // `INSERT ... SELECT FROM emails` then indexed every message a SECOND time,
    // so search returned each hit twice and the "no results" gap could not be
    // told apart from a duplicate.
    logger.info('Backfilling FTS5 index from existing emails...');
    db.exec(`
      INSERT INTO emails_fts(email_id, subject, from_address, from_name, to_address, cc_address, attachment_names, clean_body)
      SELECT id, subject, from_address, from_name, to_address, cc_address, attachment_names, clean_body
      FROM emails
      WHERE NOT EXISTS (SELECT 1 FROM emails_fts WHERE emails_fts.email_id = emails.id);
    `);
    const count = (db.prepare('SELECT COUNT(*) as cnt FROM emails_fts').get() as any).cnt;
    logger.info(`FTS5 index backfilled with ${count} entries`);
  },
  down: (db) => {
    db.exec(`DROP TRIGGER IF EXISTS emails_fts_insert;`);
    db.exec(`DROP TRIGGER IF EXISTS emails_fts_delete;`);
    db.exec(`DROP TRIGGER IF EXISTS emails_fts_update;`);
    db.exec(`DROP TABLE IF EXISTS emails_fts;`);
  },
};

/**
 * v28: Email Agent — behavior tracking, agent decisions, sender metrics, pipeline events
 */
export const emailAgentSchema: Migration = {
  version: 28,
  name: 'email_agent_behavior_tracking',
  up: (db) => {
    // ============================================================
    // User Action Log — every user action on email for learning
    // ============================================================
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_action_log (
        id TEXT PRIMARY KEY,
        email_id TEXT NOT NULL,
        thread_id TEXT,
        action_type TEXT NOT NULL,
        action_value TEXT,
        source TEXT NOT NULL DEFAULT 'user',
        sender_address TEXT,
        timestamp INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        FOREIGN KEY (email_id) REFERENCES emails(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_action_log_email ON user_action_log(email_id);
      CREATE INDEX IF NOT EXISTS idx_action_log_type_time ON user_action_log(action_type, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_action_log_sender ON user_action_log(sender_address, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_action_log_timestamp ON user_action_log(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_action_log_source ON user_action_log(source);
      CREATE INDEX IF NOT EXISTS idx_action_log_thread ON user_action_log(thread_id);
    `);

    // ============================================================
    // Agent Decisions — what agent proposed vs what happened
    // ============================================================
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_decisions (
        id TEXT PRIMARY KEY,
        email_id TEXT NOT NULL,
        thread_id TEXT,
        sender_address TEXT,
        proposed_action TEXT NOT NULL,
        proposed_value TEXT,
        confidence REAL NOT NULL DEFAULT 0,
        reasoning TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        actual_action TEXT,
        user_feedback TEXT,
        proposed_at INTEGER NOT NULL,
        resolved_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        FOREIGN KEY (email_id) REFERENCES emails(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_agent_decisions_status ON agent_decisions(status);
      CREATE INDEX IF NOT EXISTS idx_agent_decisions_email ON agent_decisions(email_id);
      CREATE INDEX IF NOT EXISTS idx_agent_decisions_proposed_at ON agent_decisions(proposed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_decisions_confidence ON agent_decisions(confidence DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_decisions_sender ON agent_decisions(sender_address);
    `);

    // ============================================================
    // Sender Daily Metrics — time-series engagement data
    // ============================================================
    db.exec(`
      CREATE TABLE IF NOT EXISTS sender_daily_metrics (
        id TEXT PRIMARY KEY,
        sender_email TEXT NOT NULL,
        date INTEGER NOT NULL,
        received_count INTEGER NOT NULL DEFAULT 0,
        read_count INTEGER NOT NULL DEFAULT 0,
        replied_count INTEGER NOT NULL DEFAULT 0,
        deleted_count INTEGER NOT NULL DEFAULT 0,
        archived_count INTEGER NOT NULL DEFAULT 0,
        avg_response_time_sec INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE(sender_email, date)
      );

      CREATE INDEX IF NOT EXISTS idx_sender_daily_email_date ON sender_daily_metrics(sender_email, date DESC);
      CREATE INDEX IF NOT EXISTS idx_sender_daily_date ON sender_daily_metrics(date DESC);
    `);

    // ============================================================
    // Pipeline Event Log — persisted events for analysis
    // ============================================================
    db.exec(`
      CREATE TABLE IF NOT EXISTS pipeline_event_log (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        email_id TEXT,
        thread_id TEXT,
        data TEXT,
        timestamp INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE INDEX IF NOT EXISTS idx_pipeline_events_type_time ON pipeline_event_log(event_type, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_pipeline_events_email ON pipeline_event_log(email_id);
      CREATE INDEX IF NOT EXISTS idx_pipeline_events_timestamp ON pipeline_event_log(timestamp DESC);
    `);

    // ============================================================
    // Missing indexes on emails table for agent queries
    // ============================================================
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_emails_to_address ON emails(to_address);
      CREATE INDEX IF NOT EXISTS idx_emails_updated_at ON emails(updated_at DESC);
    `);

    logger.info('Email Agent schema (v28) applied successfully');
  },
  down: (db) => {
    db.exec(`
      DROP TABLE IF EXISTS pipeline_event_log;
      DROP TABLE IF EXISTS sender_daily_metrics;
      DROP TABLE IF EXISTS agent_decisions;
      DROP TABLE IF EXISTS user_action_log;
      DROP INDEX IF EXISTS idx_emails_to_address;
      DROP INDEX IF EXISTS idx_emails_updated_at;
    `);
  },
};

/**
 * v29: Contact classification — customer/prospect/vendor/colleague identification
 */
export const contactClassification: Migration = {
  version: 29,
  name: 'contact_classification',
  up: (db) => {
    // sender_stats is PER-ACCOUNT and stays that way — it counts what this user
    // did to a sender in this mailbox. It is widened on every database,
    // including one created after contacts moved out, so it must sit OUTSIDE
    // the directory guard below.
    addColumnIfMissing(db, 'sender_stats', 'contact_type', "TEXT DEFAULT 'unknown'");

    // The contacts half. Contacts live in the shared directory now, which is
    // created already carrying these columns; only a mailbox that still owns a
    // local table has anything to widen. See hasLocalContactsTable for why an
    // unguarded run would both alter the wrong table and then throw.
    if (!hasLocalContactsTable(db)) {
      logger.info('Contact classification (v29): contacts live in the shared directory — sender_stats only');
      return;
    }

    for (const [column, definition] of [
      ['contact_type', "TEXT DEFAULT 'unknown'"],
      ['contact_type_confidence', 'REAL DEFAULT 0'],
      ['contact_type_source', "TEXT DEFAULT 'unset'"],
      ['company', 'TEXT'],
      ['last_inbound_at', 'INTEGER'],
      ['last_outbound_at', 'INTEGER'],
      ['avg_response_time_sec', 'INTEGER'],
      ['thread_count', 'INTEGER DEFAULT 0'],
      ['needs_response', 'INTEGER DEFAULT 0'],
    ]) {
      addColumnIfMissing(db, 'contacts', column, definition);
    }

    // Index for classification queries. Schema-qualified on both sides: the
    // index name says which database it lands in, and SQLite then looks for the
    // table in that same schema.
    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_type ON contacts(contact_type);`);
    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_needs_response ON contacts(needs_response) WHERE needs_response = 1;`);
    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_last_inbound ON contacts(last_inbound_at DESC);`);

    logger.info('Contact classification schema (v29) applied');
  },
  down: (db) => {
    // main-qualified: unqualified names resolve through the attached shared
    // directory, so an unqualified rollback of ONE mailbox would drop the
    // directory's indexes for every account.
    db.exec(`DROP INDEX IF EXISTS main.idx_contacts_type;`);
    db.exec(`DROP INDEX IF EXISTS main.idx_contacts_needs_response;`);
    db.exec(`DROP INDEX IF EXISTS main.idx_contacts_last_inbound;`);
    // SQLite <3.35 can't DROP COLUMN, columns remain
  },
};

/**
 * v30: Behavior Intelligence — indexes for multi-signal analysis + sender memory
 */
export const behaviorIntelligence: Migration = {
  version: 30,
  name: 'behavior_intelligence_indexes_and_sender_memory',
  up: (db) => {
    // Indexes for action-sequence queries (read→delete timing)
    db.exec(`CREATE INDEX IF NOT EXISTS idx_action_log_email_time ON user_action_log(email_id, timestamp ASC);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_action_log_sender_time_asc ON user_action_log(sender_address, timestamp ASC);`);

    // Thread participation queries
    db.exec(`CREATE INDEX IF NOT EXISTS idx_emails_thread_from ON emails(thread_id, from_address, date ASC);`);

    // Sender memory columns on sender_stats (compact: 1 value per field)
    const cols = db.prepare("PRAGMA table_info(sender_stats)").all() as { name: string }[];
    const colNames = new Set(cols.map(c => c.name));

    if (!colNames.has('greeting')) {
      db.exec(`ALTER TABLE sender_stats ADD COLUMN greeting TEXT;`);
    }
    if (!colNames.has('closing')) {
      db.exec(`ALTER TABLE sender_stats ADD COLUMN closing TEXT;`);
    }
    if (!colNames.has('tone')) {
      db.exec(`ALTER TABLE sender_stats ADD COLUMN tone TEXT;`);
    }
    if (!colNames.has('key_context')) {
      db.exec(`ALTER TABLE sender_stats ADD COLUMN key_context TEXT;`);
    }
    if (!colNames.has('memory_updated_at')) {
      db.exec(`ALTER TABLE sender_stats ADD COLUMN memory_updated_at INTEGER;`);
    }

    logger.info('Behavior Intelligence schema (v30) applied');
  },
  down: (db) => {
    db.exec(`DROP INDEX IF EXISTS idx_action_log_email_time;`);
    db.exec(`DROP INDEX IF EXISTS idx_action_log_sender_time_asc;`);
    db.exec(`DROP INDEX IF EXISTS idx_emails_thread_from;`);
  },
};

/**
 * v31: Pipeline processing status tracking on emails
 * Tracks where each email is in the two-pipeline flow:
 *   Pipeline 1: conversation extraction (extraction_status)
 *   Pipeline 2: AI agent intelligence (agent_status)
 */
export const pipelineStatusTracking: Migration = {
  version: 31,
  name: 'pipeline_status_tracking',
  up: (db) => {
    const cols = db.prepare("PRAGMA table_info(emails)").all() as { name: string }[];
    const colNames = new Set(cols.map(c => c.name));

    // Pipeline 1 status: conversation extraction
    if (!colNames.has('extraction_status')) {
      db.exec(`ALTER TABLE emails ADD COLUMN extraction_status TEXT DEFAULT 'pending';`);
    }
    if (!colNames.has('extraction_at')) {
      db.exec(`ALTER TABLE emails ADD COLUMN extraction_at INTEGER;`);
    }

    // Pipeline 2 status: AI agent (categorization + priority + relationship + memory)
    if (!colNames.has('agent_status')) {
      db.exec(`ALTER TABLE emails ADD COLUMN agent_status TEXT DEFAULT 'pending';`);
    }
    if (!colNames.has('agent_at')) {
      db.exec(`ALTER TABLE emails ADD COLUMN agent_at INTEGER;`);
    }
    if (!colNames.has('priority_score')) {
      db.exec(`ALTER TABLE emails ADD COLUMN priority_score INTEGER;`);
    }
    if (!colNames.has('priority_tier')) {
      db.exec(`ALTER TABLE emails ADD COLUMN priority_tier TEXT;`);
    }
    if (!colNames.has('priority_reasoning')) {
      db.exec(`ALTER TABLE emails ADD COLUMN priority_reasoning TEXT;`);
    }
    if (!colNames.has('recommended_action')) {
      db.exec(`ALTER TABLE emails ADD COLUMN recommended_action TEXT;`);
    }

    // Indexes for pipeline queries
    db.exec(`CREATE INDEX IF NOT EXISTS idx_emails_extraction_status ON emails(extraction_status) WHERE extraction_status = 'pending';`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_emails_agent_status ON emails(agent_status) WHERE agent_status = 'pending';`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_emails_priority_score ON emails(priority_score DESC) WHERE priority_score IS NOT NULL;`);

    // Mark existing AI-processed emails as done for both pipelines
    db.exec(`UPDATE emails SET agent_status = 'done', agent_at = ai_processed_at WHERE ai_processed_at IS NOT NULL;`);

    // Mark emails with existing thread extractions as extraction done.
    // Guarded: schema.sql no longer declares conversation_extractions (v98
    // retired it), so on a fresh install the table does not exist here — and
    // an unguarded read would throw, aborting the chain at v31.
    if (hasLocalTable(db, 'conversation_extractions')) {
      db.exec(`
        UPDATE emails SET extraction_status = 'done'
        WHERE thread_id IN (SELECT thread_id FROM conversation_extractions)
      `);
    }

    logger.info('Pipeline status tracking (v31) applied');
  },
  down: (db) => {
    db.exec(`DROP INDEX IF EXISTS idx_emails_extraction_status;`);
    db.exec(`DROP INDEX IF EXISTS idx_emails_agent_status;`);
    db.exec(`DROP INDEX IF EXISTS idx_emails_priority_score;`);
  },
};

/**
 * v32: Contact Knowledge Base — per-contact notes extracted by LLM
 */
export const contactKnowledgeBase: Migration = {
  version: 32,
  name: 'contact_knowledge_base',
  up: (db) => {
    // contact_notes belongs to the shared directory, which creates it itself.
    if (!hasLocalContactsTable(db)) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS main.contact_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL,
        note TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        source_email_id TEXT,
        confidence REAL DEFAULT 0.8,
        created_at INTEGER DEFAULT (unixepoch()),
        updated_at INTEGER DEFAULT (unixepoch()),
        is_active INTEGER DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS main.idx_contact_notes_email ON contact_notes(email);
      CREATE INDEX IF NOT EXISTS main.idx_contact_notes_category ON contact_notes(email, category);
      CREATE INDEX IF NOT EXISTS main.idx_contact_notes_active ON contact_notes(email, is_active) WHERE is_active = 1;
    `);
    logger.info('Contact Knowledge Base (v32) applied');
  },
  down: (db) => {
    // main-qualified: notes live in the shared directory now, and an unqualified
    // DROP would resolve through it and delete every account's notes.
    db.exec('DROP TABLE IF EXISTS main.contact_notes;');
  },
};

/**
 * v33: Add Finance category + refine Invoice category
 */
export const financeCategory: Migration = {
  version: 33,
  name: 'finance_category',
  up: (db) => {
    // Add Finance category
    db.prepare(`
      INSERT OR IGNORE INTO ai_category_definitions (slug, name, description, prompt, icon, color, sort_order, is_system, is_enabled) VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'finance', 'Finance', 'Credit cards, bank alerts, payments, expenses',
      `TRUE if the email is about personal/business finances:
  * Credit card statements, alerts, or transactions
  * Bank account notifications (debit, credit, balance)
  * Payment confirmations (UPI, NEFT, RTGS, card payments)
  * Expense reports or reimbursements
  * EMI reminders or loan updates
  * Insurance premium notices
  * Tax-related communications (TDS, GST, ITR)
  * Salary credits or payslip notifications
  * Subscription charges (Netflix, AWS, etc.)
  * Wallet/UPI app notifications (PhonePe, GPay, Paytm)
NOT finance:
  * Invoices from vendors (that is "invoice" category)
  * Marketing emails about credit card offers
  * Spam about crypto/forex`,
      'CreditCard', 'emerald', 7, 1, 1,
    );

    // Refine Invoice to exclude general finance
    db.prepare(`
      UPDATE ai_category_definitions SET prompt = ?, description = ? WHERE slug = 'invoice'
    `).run(
      `TRUE if the email IS an invoice, bill, or receipt for products/services:
  * Invoices from vendors or service providers
  * Bills for services rendered
  * Purchase receipts and order confirmations
  * Subscription renewal invoices
  * Billing statements for services used
NOT invoice (these belong in "finance" category):
  * Credit card transactions or bank alerts
  * Payment confirmations for your own expenses
  * Salary or payslip notifications`,
      'Invoices and bills from vendors',
    );

    logger.info('Finance category (v33) applied');
  },
  down: (db) => {
    db.exec("DELETE FROM ai_category_definitions WHERE slug = 'finance'");
  },
};

/**
 * v34: Add draft_body to agent_decisions for auto-drafted replies
 */
export const agentAutoDraft: Migration = {
  version: 34,
  name: 'agent_auto_draft',
  up: (db) => {
    addColumnIfMissing(db, 'agent_decisions', 'draft_body', 'TEXT');
    addColumnIfMissing(db, 'agent_decisions', 'draft_subject', 'TEXT');
    addColumnIfMissing(db, 'agent_decisions', 'draft_reasoning', 'TEXT');
  },
  down: (_db) => {
    // SQLite can't drop columns easily — recreate would be needed, skip for down
  },
};

/**
 * v35: Remove the `waiting_reply` AI category — it overlaps with `needs_response`.
 */
export const removeWaitingReplyCategory: Migration = {
  version: 35,
  name: 'remove_waiting_reply_category',
  up: (db) => {
    db.exec("DELETE FROM ai_category_definitions WHERE slug = 'waiting_reply'");
    logger.info('Removed waiting_reply category (v35)');
  },
  down: (_db) => {
    // No rollback — tag is considered redundant.
  },
};

// Preserve the exact v36 defaults so later migrations can recognize untouched built-in prompts.
export const LEGACY_NEEDS_RESPONSE_PROMPT = `TRUE only when the sender genuinely needs something back from the user AND
is part of an existing relationship or a transaction the user is already in.
A question in the email is NOT enough on its own — cold sales pitches also
end with questions.

TRUE when:
  * Direct question or request from a known/ongoing contact (colleague,
    existing customer, vendor the user already works with, friend, family)
  * Task, review, decision, or information request tied to work the user
    is actively doing
  * User is in the "To" field AND the email continues a conversation the
    user initiated or is actively part of
  * Personal / human message (not a template) where a reply is expected

FALSE when:
  * User is only CC'd (informational copy, almost never needs a reply)
  * Automated / no-reply senders (noreply@, donotreply@, do-not-reply@,
    notifications@, alerts@, mailer@, bounces@, support-bot@, system@)
  * Newsletters, product announcements, release notes, marketing blasts
    (these go in "promotions" category)
  * COLD SALES / PROMOTIONAL OUTREACH — even when it is personalized, even
    when it ends with a question. The question is a sales prompt, not a
    real ask. These go in the "promotions" category, NOT here.
    Strong signals (any combination = promotional):
      - Sender role is Sales / BD / Account Manager / Growth / Partner /
        Channel / Reseller / SDR / BDR / Outbound / Marketing
      - Sender company has no prior two-way correspondence with the user
      - Classic pitch structure: intro → benefits list → ask for a meeting
      - Promotional language: "special offer", "best rates", "limited time",
        "save X%", "free trial", "exclusive pricing", "discount", "promo"
      - Generic openers: "I hope this email finds you well", "hope your
        [month/week] is going great", "I wanted to reach out", "quick
        question for you"
      - Unsolicited follow-up / nag: "just following up on my previous
        email", "circling back", "bumping this", "did you get a chance to…"
      - Vague/generic ask: "Would you have 10-15 minutes?", "Open to a
        brief chat/demo?", "Are you the right person for this?", "Can I
        share a short deck?"
      - Pitches a product/service/partnership the user never requested
      - Bulk/template content (same body to many recipients, variables
        like "{firstname}" or obvious mail-merge phrasing)
  * Drip / cadence emails — if the user never replied and the sender keeps
    sending follow-ups of their own pitch, still promotional, not needs_response
  * Surveys, feedback requests, and NPS emails from vendors
  * Event / webinar / conference invitations from vendors
  * Recruiter / cold-hiring outreach unless the user is actively job hunting
  * Partnership / guest-post / link-exchange / SEO pitches`;

export const LEGACY_PROMOTIONS_PROMPT = `TRUE for any email whose primary purpose is to sell, market, or promote —
including personalized outreach that looks like a real message but is really
a pitch. Do NOT be fooled by a question at the end; cold sales always asks
for a meeting or demo.

TRUE for:
  * Cold sales outreach / prospecting — unsolicited intro from a vendor the
    user has no prior relationship with, pitching a product, service, or
    partnership
  * Follow-up / drip / cadence emails chasing a prior pitch ("just
    following up", "circling back", "bumping this", "did you get a chance")
  * Newsletters, product announcements, release notes, blog digests
  * Webinar / conference / event invitations from vendors
  * Surveys, feedback requests, NPS from vendors
  * Discount / promo / deal emails ("X% off", "limited time", "best rates")
  * Recruiter / cold-hiring outreach (unless the user is actively job hunting)
  * Partnership / guest-post / link-exchange / SEO / backlink pitches
  * Template / mass-send emails (variables, mail-merge phrasing, identical
    body sent to many recipients)
  * "Are you the right person for this?" / "Who handles X at your company?"
    type discovery emails

Strong signals (any combination → promotions):
  * Sender role: Sales / BD / Account Manager / Growth / SDR / BDR /
    Partner Manager / Channel / Reseller / Marketing
  * Pitch structure: intro → benefits list → CTA (meeting/demo/call)
  * Generic openers: "I hope this email finds you well", "hope your
    [month/week] is going great", "I wanted to reach out", "quick question"
  * Vague ask: "Would you have 10-15 minutes?", "Open to a brief chat?",
    "Can I share a short deck?"
  * Promotional phrases: "special offer", "exclusive pricing", "free trial",
    "save X%", "limited time"
  * Sender domain has no prior two-way email history with the user

FALSE for:
  * Emails from ongoing vendors about orders/invoices/support the user
    has actually transacted with (those go in invoice / needs_response)
  * Personal messages from known contacts even if they mention a product
  * Transactional confirmations (order, shipping, receipt — those are
    invoice or finance)`;

/**
 * v36: Add "promotions" category and tighten "needs_response" so cold sales
 * pitches (personalized outreach with a fake CTA question) stop being
 * misclassified as needing a reply.
 */
export const promotionsCategory: Migration = {
  version: 36,
  name: 'promotions_category',
  up: (db) => {
    // Tighten existing needs_response prompt
    db.prepare(
      'UPDATE ai_category_definitions SET prompt = ?, updated_at = unixepoch() WHERE slug = ?'
    ).run(LEGACY_NEEDS_RESPONSE_PROMPT, 'needs_response');

    // Insert promotions (ignore if it already exists, e.g. from a fresh
    // schema.sql seed on a clean install that ran before migrations)
    db.prepare(
      `INSERT OR IGNORE INTO ai_category_definitions
         (slug, name, description, prompt, icon, color, sort_order, is_system, is_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`
    ).run(
      'promotions',
      'Promotions',
      'Sales outreach, newsletters, product marketing',
      LEGACY_PROMOTIONS_PROMPT,
      'Megaphone',
      'pink',
      8,
    );

    logger.info('Added promotions category + tightened needs_response prompt (v36)');
  },
  down: (db) => {
    db.exec("DELETE FROM ai_category_definitions WHERE slug = 'promotions'");
  },
};

/**
 * User-editable prompt templates for the AI agent.
 * Moves the categorization system prompt, reply-drafter plan prompt, and
 * reply-drafter draft prompt out of code and into the database so users
 * can tune them in Settings without a rebuild. Uses {{placeholders}} for
 * runtime variables (userName, userEmail, aliases, memory fields, etc.)
 * which are substituted by the prompt-loader at call time.
 */
export const agentPromptTemplates: Migration = {
  version: 38,
  name: 'agent_prompt_templates',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_prompt_templates (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        description TEXT,
        content TEXT NOT NULL,
        default_content TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
  },
  down: (db) => {
    db.exec(`DROP TABLE IF EXISTS agent_prompt_templates;`);
  },
};

/**
 * User-authored categorization rules ("smart rules" in the Settings page).
 * Captured when the user gives a natural-language instruction about a
 * specific email ("don't mark this sender as important"). Rules are scoped
 * to a sender / domain / subject-pattern and injected into the AI
 * categorization prompt at classification time so the model respects them.
 */
export const userCategorizationRules: Migration = {
  version: 37,
  name: 'user_categorization_rules',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_categorization_rules (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('sender', 'domain', 'subject', 'thread')),
        scope_value TEXT NOT NULL,
        sender_address TEXT,
        sender_name TEXT,
        subject TEXT,
        instruction TEXT NOT NULL,
        summary TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_rules_scope_value ON user_categorization_rules(scope, scope_value) WHERE active = 1;
    `);
  },
  down: (db) => {
    db.exec(`
      DROP INDEX IF EXISTS idx_rules_scope_value;
      DROP TABLE IF EXISTS user_categorization_rules;
    `);
  },
};

/**
 * v39: Contact enrichment — LinkedIn/social/phone data mined from signatures,
 * individual↔company linking, and a history table for job-switch tracking.
 *
 * Design choices:
 *   - `kind` distinguishes individuals from auto-synthesized company rows.
 *   - `person_id` groups multiple contact rows (different emails, different
 *     employers over time) that the enrichment pipeline decided are the
 *     same human. Identity merge is driven by mobile_e164 overlap.
 *   - `enrichment` is a JSON blob (LinkedIn, phones, designation, socials,
 *     etc.) so we can add fields without a migration each time.
 *   - `enriched_through_email_at` is the max(email.date) scanned in the
 *     last run. Next eligibility check compares against this, NOT
 *     Date.now() — re-enrich is data-driven, not clock-driven.
 */
export const contactEnrichment: Migration = {
  version: 39,
  name: 'contact_enrichment',
  up: (db) => {
    if (!hasLocalContactsTable(db)) return; // shared directory already has these

    for (const [column, definition] of [
      ['kind', "TEXT NOT NULL DEFAULT 'individual'"],
      ['person_id', 'TEXT'],
      ['company_contact_id', 'TEXT'],
      ['mobile_e164', 'TEXT'],
      ['enrichment', 'TEXT'],
      ['enriched_through_email_at', 'INTEGER'],
      ['enrichment_source', 'TEXT'],
    ]) {
      addColumnIfMissing(db, 'contacts', column, definition);
    }

    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_kind ON contacts(kind);`);
    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_person_id ON contacts(person_id) WHERE person_id IS NOT NULL;`);
    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_company_id ON contacts(company_contact_id) WHERE company_contact_id IS NOT NULL;`);
    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_mobile ON contacts(mobile_e164) WHERE mobile_e164 IS NOT NULL;`);
    db.exec(`CREATE INDEX IF NOT EXISTS main.idx_contacts_enriched_through ON contacts(enriched_through_email_at);`);

    // Audit trail: one row per detected enrichment change. Closed rows
    // (effective_to set) are the historical record when a person moves
    // jobs; the open row is the current state.
    db.exec(`
      CREATE TABLE IF NOT EXISTS main.contact_enrichment_history (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL,
        person_id TEXT,
        enrichment TEXT NOT NULL,
        company_contact_id TEXT,
        designation TEXT,
        organization TEXT,
        effective_from INTEGER NOT NULL,
        effective_to INTEGER,
        source TEXT NOT NULL DEFAULT 'llm',
        source_email_id TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS main.idx_enrichment_history_contact ON contact_enrichment_history(contact_id, effective_from DESC);
      CREATE INDEX IF NOT EXISTS main.idx_enrichment_history_person ON contact_enrichment_history(person_id) WHERE person_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS main.idx_enrichment_history_open ON contact_enrichment_history(contact_id) WHERE effective_to IS NULL;
    `);

    logger.info('Contact enrichment schema (v39) applied');
  },
  down: (db) => {
    // main-qualified: see v29/v32 -- rolling one mailbox back must never reach
    // through the ATTACHed shared directory and delete it for the others.
    db.exec('DROP TABLE IF EXISTS main.contact_enrichment_history;');
    db.exec('DROP INDEX IF EXISTS main.idx_contacts_kind;');
    db.exec('DROP INDEX IF EXISTS main.idx_contacts_person_id;');
    db.exec('DROP INDEX IF EXISTS main.idx_contacts_company_id;');
    db.exec('DROP INDEX IF EXISTS main.idx_contacts_mobile;');
    db.exec('DROP INDEX IF EXISTS main.idx_contacts_enriched_through;');
    // SQLite can't DROP COLUMN cleanly; columns stay.
  },
};

/**
 * v40 — track per-email categorization parse failures so the AI
 * service can RETRY emails the LLM dropped or returned malformed JSON
 * for. Without persistence, the in-memory retry counter resets every
 * app restart and we'd never give up on a stuck email. With it, we
 * can also surface "X emails will retry / Y gave up" in the UI.
 */
export const aiParseFailureCount: Migration = {
  version: 40,
  name: 'ai_parse_failure_count',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(emails)').all() as { name: string }[];
    const has = (n: string) => cols.some((c) => c.name === n);
    if (!has('ai_parse_failure_count')) {
      db.exec(`ALTER TABLE emails ADD COLUMN ai_parse_failure_count INTEGER NOT NULL DEFAULT 0;`);
    }
  },
};

/**
 * v41: per-sender signature markers cache.
 *
 * Chat-view's marker-based extractor (Phase 2) asks the LLM for the
 * exact text where a signature starts. We cache that text per sender
 * so subsequent emails from the same address skip the LLM call —
 * signatures are stable per sender, and a busy user with 50 frequent
 * correspondents typically drops Phase 2 LLM calls by 80%+ after the
 * first week.
 *
 * Stored on sender_stats (already keyed by email) instead of a new
 * table — keeps related per-sender knowledge in one place.
 *
 * Columns:
 *   signature_marker   the exact substring where the signature starts
 *                      (≤200 chars, plain text — we match it against
 *                      the email's plain-text projection, then cut
 *                      the HTML at the DOM element containing it).
 *   signature_marker_updated_at  when the marker was last refreshed,
 *                      so we can re-validate stale markers later.
 */
export const senderSignatureMarker: Migration = {
  version: 41,
  name: 'sender_signature_marker',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(sender_stats)').all() as { name: string }[];
    const has = (n: string) => cols.some((c) => c.name === n);
    if (!has('signature_marker')) {
      db.exec(`ALTER TABLE sender_stats ADD COLUMN signature_marker TEXT;`);
    }
    if (!has('signature_marker_updated_at')) {
      db.exec(`ALTER TABLE sender_stats ADD COLUMN signature_marker_updated_at INTEGER;`);
    }
  },
};

/**
 * Reclassify role/generic mailboxes (info@, no-reply@, sales@, hr@,
 * accounts@…) as automated and strip any PERSON identity they wrongly
 * acquired before role detection existed: a person_id (shared-phone
 * merge) and a mobile_e164 that was really a company switchboard.
 *
 * Detection uses the same isRoleAddress() the runtime now uses, so the
 * repair and prevention stay in lockstep. Never overrides a user/agent
 * contact_type; only touches NULL/'unknown'.
 */
const contactRoleReclassification: Migration = {
  version: 42,
  name: 'contact_role_reclassification',
  up: (db) => {
    // A repair pass over THIS mailbox's own contact rows. Once contacts live in
    // the shared directory every account would re-run it over the same rows, and
    // the strip is destructive (person_id and mobile_e164 to NULL) -- so it runs
    // only while the mailbox still owns the table it was written for.
    if (!hasLocalContactsTable(db)) return;
    // Guard: skip cleanly if the enrichment columns aren't present yet
    // (they arrive in v39 — which always runs first, but be defensive).
    const cols = db.prepare('PRAGMA main.table_info(contacts)').all() as { name: string }[];
    const has = (n: string) => cols.some((c) => c.name === n);
    if (!has('person_id') || !has('contact_type')) return;

    const rows = db.prepare(
      'SELECT id, email, person_id, mobile_e164, contact_type FROM main.contacts'
    ).all() as Array<{
      id: string; email: string; person_id: string | null;
      mobile_e164: string | null; contact_type: string | null;
    }>;

    const stripIdentity = db.prepare(
      'UPDATE main.contacts SET person_id = NULL, mobile_e164 = NULL, updated_at = unixepoch() WHERE id = ?'
    );
    const setAutomated = db.prepare(
      "UPDATE main.contacts SET contact_type = 'automated', contact_type_source = 'heuristic', updated_at = unixepoch() WHERE id = ?"
    );

    let stripped = 0;
    let typed = 0;
    for (const r of rows) {
      if (!isRoleAddress(r.email)) continue;
      if (r.person_id || r.mobile_e164) { stripIdentity.run(r.id); stripped++; }
      if (r.contact_type == null || r.contact_type === 'unknown') { setAutomated.run(r.id); typed++; }
    }
    logger.info(`[migration v42] role mailboxes: ${typed} typed automated, ${stripped} stripped of person identity`);
  },
};

/**
 * Re-queue emails that were tagged `needs_response` while the agent was
 * disabled (or before needs_response⟺draft were coupled) and therefore
 * never got a reply decision/draft. Resetting agent_status to 'pending'
 * lets the now-enabled pipeline draft them on its next tick. Scoped to
 * needs_response emails with no existing reply decision, so it can't
 * re-queue the whole mailbox.
 */
const requeueNeedsResponseForDrafting: Migration = {
  version: 43,
  name: 'requeue_needs_response_for_drafting',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(emails)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'agent_status')) return;
    const hasDecisions = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='agent_decisions'"
    ).get();
    if (!hasDecisions) return;

    const res = db.prepare(`
      UPDATE emails
         SET agent_status = 'pending'
       WHERE tags LIKE '%|needs_response|%'
         AND agent_status = 'done'
         AND id NOT IN (
           SELECT email_id FROM agent_decisions
            WHERE proposed_action IN ('reply', 'reply_all')
         )
    `).run();
    logger.info(`[migration v43] re-queued ${res.changes} needs_response emails for drafting`);
  },
};

/**
 * Second pass of the needs_response re-queue (see v43). v43 ran once, but
 * emails synced afterwards in a session where the pipeline had no AI
 * provider (hasAI=false — e.g. a disconnected start before the startup
 * provider-push fix) were marked agent_status='done' with no reply
 * decision and so never drafted. Re-queue those once more now that the
 * pipeline is configured at startup. Idempotent and tightly scoped:
 * only needs_response + done + no reply decision.
 */
const requeueNeedsResponseForDraftingV2: Migration = {
  version: 44,
  name: 'requeue_needs_response_for_drafting_v2',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(emails)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'agent_status')) return;
    const hasDecisions = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='agent_decisions'"
    ).get();
    if (!hasDecisions) return;

    const res = db.prepare(`
      UPDATE emails
         SET agent_status = 'pending'
       WHERE tags LIKE '%|needs_response|%'
         AND agent_status = 'done'
         AND id NOT IN (
           SELECT email_id FROM agent_decisions
            WHERE proposed_action IN ('reply', 'reply_all')
         )
    `).run();
    logger.info(`[migration v44] re-queued ${res.changes} needs_response emails for drafting`);
  },
};

/**
 * Index emails.in_reply_to. reattachOrphans runs
 *   SELECT DISTINCT thread_id FROM emails WHERE in_reply_to = ? AND thread_id != ?
 * once PER inserted email inside the insertEmailBatch transaction. With no
 * index on in_reply_to that's a full 11K-row scan per email (~28ms each →
 * ~2.8s per 100 new emails), all synchronous on the main process — a
 * sync-start freeze contributor. The index turns it into an index probe.
 */
const inReplyToIndex: Migration = {
  version: 45,
  name: 'in_reply_to_index',
  up: (db) => {
    db.exec('CREATE INDEX IF NOT EXISTS idx_emails_in_reply_to ON emails(in_reply_to);');
  },
};

/**
 * Attachment sizes. attachment_names historically stored just filenames (and a
 * parser bug stored the literal "SIZE"); we now also record each attachment's
 * byte size so the chat bubble can show "report.pdf · 1.4 MB". Names + sizes
 * are re-derived from the message source (mailparser) on body fetch.
 */
const attachmentSizes: Migration = {
  version: 46,
  name: 'attachment_sizes',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'attachment_sizes', 'TEXT DEFAULT NULL');
  },
};

/**
 * Clear the bogus "SIZE" filenames an earlier parser stored (values that are
 * nothing but "SIZE"/"SIZE, SIZE"). Correct names + sizes are re-derived from
 * the message source on the next body fetch. This is a SEPARATE migration from
 * attachment_sizes because that one may already have been applied (column added)
 * before this cleanup existed — a new version guarantees the cleanup runs.
 */
const clearBogusAttachmentNames: Migration = {
  version: 47,
  name: 'clear_bogus_attachment_names',
  up: (db) => {
    db.exec(`
      UPDATE emails SET attachment_names = NULL
      WHERE attachment_names IS NOT NULL
        AND REPLACE(REPLACE(attachment_names, 'SIZE', ''), ', ', '') = '';
    `);
  },
};

/**
 * Force a one-shot re-fetch of emails whose attachment filename came back as
 * the generic placeholder "attachment" (mailparser left `filename` empty). The
 * improved extractor (resolveAttachmentName) recovers the real name from the
 * part headers on the next body fetch, so clear attachment_sizes to trip the
 * `hasAttachments && !attachmentSizes` re-fetch gate. Sizes are re-derived on
 * that fetch, so it self-heals in one pass without looping.
 */
const refetchGenericAttachmentNames: Migration = {
  version: 48,
  name: 'refetch_generic_attachment_names',
  up: (db) => {
    db.exec(`
      UPDATE emails SET attachment_sizes = NULL
      WHERE attachment_names LIKE '%"attachment"%';
    `);
  },
};

/**
 * Outbox / SMTP retry queue. A send is persisted here BEFORE the SMTP submit so
 * an offline or failed send is never lost (mirrors pending_operations for IMAP).
 * Deleted on success; kept as status='failed' after maxRetries as a dead-letter.
 */
const outboxQueue: Migration = {
  version: 49,
  name: 'outbox_queue',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_sends (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        retry_count INTEGER DEFAULT 0,
        last_error TEXT,
        next_retry_at INTEGER,
        created_at INTEGER DEFAULT (unixepoch()),
        updated_at INTEGER DEFAULT (unixepoch())
      );
    `);
  },
};

/**
 * Dead-letter support for the IMAP operation queue: previously a non-transient
 * op was hard-deleted after maxRetries (silently dropped). These columns let the
 * queue keep it as status='failed' with the error + a backoff timestamp so it
 * can be surfaced and retried instead of vanishing.
 */
const pendingOperationsDeadLetter: Migration = {
  version: 50,
  name: 'pending_operations_dead_letter',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(pending_operations)').all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    if (!names.has('last_error')) {
      db.exec('ALTER TABLE pending_operations ADD COLUMN last_error TEXT');
    }
    if (!names.has('next_retry_at')) {
      db.exec('ALTER TABLE pending_operations ADD COLUMN next_retry_at INTEGER');
    }
  },
};

/**
 * User-defined inbox filter rules ("if from X → move to Y / mark read / label").
 * conditions/actions stored as JSON arrays; evaluated at ingest.
 */
const filterRules: Migration = {
  version: 51,
  name: 'filter_rules',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS filter_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER DEFAULT 1,
        priority INTEGER DEFAULT 0,
        match_type TEXT NOT NULL DEFAULT 'all',
        conditions TEXT NOT NULL DEFAULT '[]',
        actions TEXT NOT NULL DEFAULT '[]',
        stop_processing INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (unixepoch()),
        updated_at INTEGER DEFAULT (unixepoch())
      );
    `);
  },
};

/**
 * User-defined labels (name + color). A label is applied by adding its name as
 * a tag on an email; this table is the registry of label names and colors.
 */
const labels: Migration = {
  version: 52,
  name: 'labels',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS labels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#2563eb',
        created_at INTEGER DEFAULT (unixepoch()),
        updated_at INTEGER DEFAULT (unixepoch())
      );
    `);
  },
};

/**
 * Calendar invite (iCalendar / .ics) raw text. When an email carries a
 * `text/calendar` part or a `.ics` attachment, the invite's raw ICS is captured
 * on body-fetch and stored here so the detail view can render a Gmail-style
 * "event card" (time/title/location/organizer) without re-downloading or
 * re-fetching from IMAP. Small by nature (a few KB); null for non-invite mail.
 */
const calendarIcs: Migration = {
  version: 53,
  name: 'calendar_ics',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'calendar_ics', 'TEXT DEFAULT NULL');
  },
};

/**
 * Marks that the user added this email's calendar invite to their OS calendar
 * (clicked "Add to calendar"). Persisted per-account so the banner's "Added"
 * state survives reopening the mail and app restarts. 0 = not added, 1 = added.
 */
const calendarAdded: Migration = {
  version: 54,
  name: 'calendar_added',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'calendar_added', 'INTEGER DEFAULT 0');
  },
};

/**
 * v55: Durable Sent-folder APPEND markers on the outbox row.
 *
 * After SMTP accepts a message we must upload a copy to the IMAP Sent folder —
 * generic IMAP/SMTP servers (e.g. sarv.com) do NOT auto-file SMTP submissions
 * the way Gmail does, so without this the sent message exists only as a local
 * SQLite row and is lost on reinstall / another device. To survive a crash
 * between SMTP-accept and the APPEND, we persist the raw MIME + a marker on the
 * pending_sends row BEFORE deleting it on send success:
 *   smtp_accepted        1 once SMTP accepted → a restart must NOT re-send.
 *   sent_append_pending  1 while a Sent APPEND still needs to run.
 *   raw_mime             the exact MIME submitted to SMTP (reused for the APPEND
 *                        so the Message-ID matches — no rebuild/drift).
 *   sent_message_id      the message's Message-ID (for reconcile + dedupe).
 * All columns are nullable / defaulted, so the ALTERs are safe on existing rows.
 */
const sentAppendDurability: Migration = {
  version: 55,
  name: 'sent_append_durability',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(pending_sends)').all() as Array<{ name: string }>;
    const has = (n: string) => cols.some((c) => c.name === n);
    if (!has('smtp_accepted')) db.exec('ALTER TABLE pending_sends ADD COLUMN smtp_accepted INTEGER DEFAULT 0;');
    if (!has('sent_append_pending')) db.exec('ALTER TABLE pending_sends ADD COLUMN sent_append_pending INTEGER DEFAULT 0;');
    if (!has('raw_mime')) db.exec('ALTER TABLE pending_sends ADD COLUMN raw_mime TEXT;');
    if (!has('sent_message_id')) db.exec('ALTER TABLE pending_sends ADD COLUMN sent_message_id TEXT;');
  },
};

/**
 * v56: Guarantee the CONDSTORE sync-state columns exist on the folders table.
 *
 * `uid_validity` and `highest_modseq` live in the current schema.sql (fresh
 * installs get them), but a DB created before those columns were added to the
 * schema would lack them. The folder-list sync UPSERT now writes BOTH as named
 * columns, so a missing column would throw "no such column" on every sync for
 * such an upgrader. This idempotent guard adds whichever is absent and is a
 * no-op on any DB that already has them (fresh installs, restructured DBs).
 * Both are nullable INTEGERs, so the ALTERs are safe on existing rows.
 */
const folderCondstoreColumns: Migration = {
  version: 56,
  name: 'folder_condstore_columns',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(folders)').all() as Array<{ name: string }>;
    const has = (n: string) => cols.some((c) => c.name === n);
    if (!has('uid_validity')) db.exec('ALTER TABLE folders ADD COLUMN uid_validity INTEGER;');
    if (!has('highest_modseq')) db.exec('ALTER TABLE folders ADD COLUMN highest_modseq INTEGER;');
  },
};

/**
 * Gate the FTS5 re-index trigger so it only fires when a search-relevant column
 * actually changes. The original `emails_fts_update` (migration 27) fired on
 * EVERY row update and re-tokenized the whole `clean_body` into FTS5 — so a
 * tags-only change (mark read/unread, star, move) paid a full-body re-index per
 * row. Recreate it with a WHEN guard on the indexed columns (`IS NOT` handles
 * NULLs), so flag flips skip FTS entirely. This is the dominant per-row cost of
 * bulk mark-read.
 */
const ftsUpdateTriggerGate: Migration = {
  version: 57,
  name: 'gate_fts_update_trigger_to_content_changes',
  up: (db) => {
    // Only meaningful if the FTS table/trigger exist (they do from migration 27).
    const hasFts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='emails_fts'")
      .get();
    if (!hasFts) return;
    db.exec('DROP TRIGGER IF EXISTS emails_fts_update;');
    db.exec(`
      CREATE TRIGGER emails_fts_update AFTER UPDATE ON emails
      WHEN new.subject IS NOT old.subject
        OR new.from_address IS NOT old.from_address
        OR new.from_name IS NOT old.from_name
        OR new.to_address IS NOT old.to_address
        OR new.cc_address IS NOT old.cc_address
        OR new.attachment_names IS NOT old.attachment_names
        OR new.clean_body IS NOT old.clean_body
      BEGIN
        DELETE FROM emails_fts WHERE email_id = old.id;
        INSERT INTO emails_fts(email_id, subject, from_address, from_name, to_address, cc_address, attachment_names, clean_body)
        VALUES (new.id, new.subject, new.from_address, new.from_name, new.to_address, new.cc_address, new.attachment_names, new.clean_body);
      END;
    `);
  },
};


/**
 * Watermark for the deterministic phone scan.
 *
 * Without it every scan re-reads every contact's mail from scratch — the whole
 * cost is paid again to rediscover numbers that have not changed. Storing the
 * newest email date the miner has already seen lets a later scan skip any
 * contact with no newer mail, which is nearly all of them after the first run.
 *
 * Deliberately NOT `updated_at`: that is touched by enrichment and by the scan's
 * own contact extraction, so by the time mining runs it always reads as "just
 * now" and would skip everything, including on a first scan.
 */
const contactPhonesMinedWatermark: Migration = {
  version: 58,
  name: 'contact_phones_mined_watermark',
  up: (db) => {
    if (!hasLocalContactsTable(db)) return; // shared directory already has these
    addColumnIfMissing(db, 'contacts', 'phones_mined_through', 'INTEGER');
    // The mined result itself, as JSON {e164: count}. Skipping a contact saves
    // the CPU of re-reading their mail, but the classifier still needs their
    // numbers to judge the DOMAIN — a switchboard is only identifiable by how
    // many colleagues carry it. Without this, an incremental scan would compute
    // org lines from whichever handful of contacts happened to change.
    addColumnIfMissing(db, 'contacts', 'phones_mined', 'TEXT');
  },
};

/**
 * Historical-backfill progress columns on `folders`.
 *
 * The background backfill pages older mail DOWNWARD by UID; it persists the
 * lowest UID reached (`backfill_oldest_uid`, the exclusive floor for the next
 * chunk) so it resumes across restarts, and flips `backfill_complete` once paging
 * reaches the bottom. Guarded PRAGMA check so it's a no-op on fresh installs that
 * already have the columns from schema.sql.
 */
const folderBackfillColumns: Migration = {
  version: 59,
  name: 'folder_backfill_columns',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(folders)').all() as Array<{ name: string }>;
    const has = (n: string) => cols.some((c) => c.name === n);
    if (!has('backfill_oldest_uid')) {
      db.exec('ALTER TABLE folders ADD COLUMN backfill_oldest_uid INTEGER;');
    }
    if (!has('backfill_complete')) {
      db.exec('ALTER TABLE folders ADD COLUMN backfill_complete INTEGER NOT NULL DEFAULT 0;');
    }
  },
};

/**
 * Per-email tracking of whether the AI category has been mirrored to the
 * connected account as a LABEL. Categorization used to fire label-mirroring as a
 * fire-and-forget side-effect; if the account's engine was disconnected at that
 * instant (background account / restart burst) the label was silently dropped
 * and — because the mail was then stamped agent_status='done' — never retried.
 * `label_status` records the intent durably so the pipeline poll can drain it:
 *   NULL      = legacy / untracked (only the recent INBOX window is caught up)
 *   'pending' = categorized, connected-account label not yet applied
 *   'done'    = label durably enqueued/applied
 */
export const emailLabelStatus: Migration = {
  version: 60,
  name: 'email_label_status',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(emails)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'label_status')) {
      db.exec('ALTER TABLE emails ADD COLUMN label_status TEXT;');
    }
    // Partial index: the steady-state drain query only ever looks for 'pending'.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_emails_label_status ON emails(label_status) WHERE label_status = 'pending';`);
    logger.info('Email label_status tracking (v60) applied');
  },
  down: (db) => {
    db.exec('DROP INDEX IF EXISTS idx_emails_label_status;');
  },
};

/**
 * Store per-op failure diagnostics so the Outbox "Failed actions" list can show
 * the user WHAT command we sent and WHAT the server replied — not just a
 * flattened error string. `attempted_command` = the IMAP command we issued;
 * `server_response` = the tagged NO/BAD reply text (both NULL for a pure
 * connection failure, where the message alone tells the story).
 */
export const pendingOperationFailureDetail: Migration = {
  version: 61,
  name: 'pending_operation_failure_detail',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(pending_operations)').all() as Array<{ name: string }>;
    const has = (n: string) => cols.some((c) => c.name === n);
    if (!has('attempted_command')) db.exec('ALTER TABLE pending_operations ADD COLUMN attempted_command TEXT;');
    if (!has('server_response')) db.exec('ALTER TABLE pending_operations ADD COLUMN server_response TEXT;');
  },
  down: () => { /* columns are additive; nothing to undo */ },
};

/**
 * One-time drift repair. Before category-label mirroring reconciled REMOVALS and
 * covered the bulk/propagation write paths, the connected account's labels drifted
 * from the app's categories — stale "Sarv Inbox/*" labels lingered after a category
 * was removed, and bulk/propagated mail was often never labeled at all. Re-mark the
 * most-recent categorized window 'pending' so the Phase-3 label drain reconciles
 * them ONCE (apply current + strip stale). Bounded to the recent window (NOT all
 * history) for Gmail-rate safety; the drain is idempotent, so re-touching an
 * already-correct mail is a cheap no-op. No effect on a fresh DB (nothing
 * categorized yet at migration time).
 */
export const reconcileLabelDrift: Migration = {
  version: 62,
  name: 'reconcile_label_drift',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(emails)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'label_status')) return; // needs v60
    db.exec(`
      UPDATE emails SET label_status = 'pending'
      WHERE agent_status = 'done'
        AND id IN (SELECT id FROM emails WHERE agent_status = 'done' ORDER BY date DESC LIMIT 500);
    `);
    logger.info('Label-drift reconcile (v62): re-marked recent categorized mail pending for one-time re-mirror');
  },
  down: () => { /* data-only repair; nothing to undo */ },
};

/**
 * v63 — confirm-gated contact avatars. `avatar_url` (existing) holds the cached
 * photo (a data: URI); `avatar_status` gates whether it's shown:
 *   null/absent → never checked · 'pending' → a candidate awaits user review
 *   'confirmed' → user approved, show it · 'rejected' → user declined, keep initials.
 * `avatar_checked_at` throttles the background discovery so we don't refetch.
 */
export const contactAvatarConfirmation: Migration = {
  version: 63,
  name: 'contact_avatar_confirmation',
  up: (db) => {
    if (!hasLocalContactsTable(db)) return; // shared directory already has these
    addColumnIfMissing(db, 'contacts', 'avatar_status', 'TEXT');
    addColumnIfMissing(db, 'contacts', 'avatar_checked_at', 'INTEGER');
  },
  down: () => { /* additive columns; nothing to undo */ },
};

/**
 * v64 — read-model foundation (see docs/READ_MODEL_PLAN.md). Adds the
 * denormalized thread state columns + the per-(folder,thread) materialized index
 * and per-category membership tables so list queries become flat indexed scans
 * instead of GROUP BY + correlated EXISTS. Purely additive: no data is written
 * here — the chunked backfill (a separate runner) populates these, and reads keep
 * using the legacy path until backfill marks `read_model_state.status='complete'`.
 */
export const readModelFoundation: Migration = {
  version: 64,
  name: 'read_model_foundation',
  up: (db) => {
    const cols = db.prepare('PRAGMA table_info(threads)').all() as { name: string }[];
    const have = new Set(cols.map((c) => c.name));
    const add = (name: string, ddl: string) => {
      if (!have.has(name)) db.exec(`ALTER TABLE threads ADD COLUMN ${ddl};`);
    };
    // ADD COLUMN is O(1) metadata in SQLite — no table rewrite even on huge DBs.
    add('has_important', 'has_important INTEGER NOT NULL DEFAULT 0');
    add('has_important_unread', 'has_important_unread INTEGER NOT NULL DEFAULT 0');
    add('has_attachment', 'has_attachment INTEGER NOT NULL DEFAULT 0');
    add('has_draft', 'has_draft INTEGER NOT NULL DEFAULT 0');
    add('has_category', 'has_category INTEGER NOT NULL DEFAULT 0');
    add('max_priority_score', 'max_priority_score INTEGER NOT NULL DEFAULT 0');
    add('first_sender', 'first_sender TEXT');
    add('last_sender', 'last_sender TEXT');
    add('live_message_count', 'live_message_count INTEGER NOT NULL DEFAULT 0');
    add('state_version', 'state_version INTEGER NOT NULL DEFAULT 0');

    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_folders (
        folder_id            TEXT    NOT NULL,
        thread_id            TEXT    NOT NULL,
        last_message_date    INTEGER NOT NULL,
        max_priority_score   INTEGER NOT NULL DEFAULT 0,
        has_unread           INTEGER NOT NULL DEFAULT 0,
        has_important        INTEGER NOT NULL DEFAULT 0,
        has_important_unread INTEGER NOT NULL DEFAULT 0,
        has_flagged          INTEGER NOT NULL DEFAULT 0,
        has_attachment       INTEGER NOT NULL DEFAULT 0,
        has_draft            INTEGER NOT NULL DEFAULT 0,
        has_category         INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (folder_id, thread_id)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS thread_categories (
        thread_id TEXT NOT NULL,
        slug      TEXT NOT NULL,
        PRIMARY KEY (thread_id, slug)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS read_model_state (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tf_list
        ON thread_folders(folder_id, last_message_date DESC, thread_id DESC);
      CREATE INDEX IF NOT EXISTS idx_tf_priority
        ON thread_folders(folder_id, max_priority_score DESC, last_message_date DESC, thread_id DESC);
      CREATE INDEX IF NOT EXISTS idx_tf_unread
        ON thread_folders(folder_id, last_message_date DESC, thread_id DESC) WHERE has_unread = 1;
      CREATE INDEX IF NOT EXISTS idx_tf_unlabelled
        ON thread_folders(folder_id, last_message_date DESC, thread_id DESC) WHERE has_category = 0;
      CREATE INDEX IF NOT EXISTS idx_tc_slug ON thread_categories(slug, thread_id);
    `);

    // Signal the backfill runner that this DB needs populating (unless a prior
    // run already finished). Reads stay on the legacy path until 'complete'.
    const row = db.prepare(`SELECT value FROM read_model_state WHERE key = 'status'`).get() as { value: string } | undefined;
    if (row?.value !== 'complete') {
      db.prepare(`INSERT INTO read_model_state (key, value) VALUES ('status', 'pending')
                  ON CONFLICT(key) DO UPDATE SET value = 'pending'`).run();
    }
    logger.info('Read-model foundation (v64): thread rollup columns + thread_folders/thread_categories ready; backfill pending');
  },
  down: () => { /* additive schema; nothing to undo */ },
};

/**
 * v65 — read-model dirty queue + triggers (see docs/READ_MODEL_PLAN.md). Any
 * write to `emails` records the affected thread_id in read_model_dirty; the TS
 * ReadModelMaintainer drains it. Trigger-based so EVERY write path is captured
 * (repo methods AND ad-hoc `UPDATE emails SET tags`) with no derivation in SQL.
 * The queue doubles as the resumable backfill cursor.
 */
export const readModelDirtyQueue: Migration = {
  version: 65,
  name: 'read_model_dirty_queue',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS read_model_dirty (
        thread_id TEXT PRIMARY KEY
      ) WITHOUT ROWID;

      CREATE TRIGGER IF NOT EXISTS trg_emails_rm_dirty_insert
      AFTER INSERT ON emails BEGIN
        INSERT OR IGNORE INTO read_model_dirty(thread_id) VALUES (NEW.thread_id);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_emails_rm_dirty_update
      AFTER UPDATE OF tags, folder_id, has_attachments, priority_score, date, thread_id ON emails BEGIN
        INSERT OR IGNORE INTO read_model_dirty(thread_id) VALUES (NEW.thread_id);
        INSERT OR IGNORE INTO read_model_dirty(thread_id) VALUES (OLD.thread_id);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_emails_rm_dirty_delete
      AFTER DELETE ON emails BEGIN
        INSERT OR IGNORE INTO read_model_dirty(thread_id) VALUES (OLD.thread_id);
      END;
    `);
    logger.info('Read-model dirty queue (v65): triggers installed; maintainer will seed + drain');
  },
  down: () => { /* additive; nothing to undo */ },
};

/**
 * v66 — user labels can be mirrored to the mail server (opt-in per label), so
 * add a `synced_to_server` flag to the labels table.
 */
export const userLabelServerSync: Migration = {
  version: 66,
  name: 'user_label_server_sync',
  up: (db) => {
    const cols = new Set((db.prepare('PRAGMA table_info(labels)').all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols.has('synced_to_server')) {
      db.exec('ALTER TABLE labels ADD COLUMN synced_to_server INTEGER NOT NULL DEFAULT 0;');
    }
    logger.info('User-label server sync (v66): labels.synced_to_server added');
  },
  down: () => { /* additive; nothing to undo */ },
};

/**
 * v67 — per-account "always load images from this sender" allowlist. Populated
 * when the user clicks "Load images" on a blocked message.
 */
export const imageAllowedSenders: Migration = {
  version: 67,
  name: 'image_allowed_senders',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS image_allowed_senders (
        email TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    logger.info('Image-allowed senders (v67): image_allowed_senders table created');
  },
  down: () => { /* additive; nothing to undo */ },
};

/**
 * v68 — per-folder sync policy. `sync_enabled` (default on) lets the user stop
 * syncing a folder entirely — the key lever for heavy accounts. `sync_mode`
 * (NULL = use the global setting; 'full' | 'headers') overrides body-download per
 * folder. `keep_days` (NULL = unlimited) is reserved for a future retention prune.
 */
export const folderSyncPolicy: Migration = {
  version: 68,
  name: 'folder_sync_policy',
  up: (db) => {
    addColumnIfMissing(db, 'folders', 'sync_enabled', 'INTEGER NOT NULL DEFAULT 1');
    addColumnIfMissing(db, 'folders', 'sync_mode', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'folders', 'keep_days', 'INTEGER DEFAULT NULL');
    logger.info('Folder sync policy (v68): folders.sync_enabled/sync_mode/keep_days added');
  },
  down: () => { /* additive; nothing to undo */ },
};

/**
 * v69: per-email counter of ATTEMPTED-and-failed categorizations.
 *
 * Distinct from `ai_parse_failure_count`, which counts "the LLM answered but
 * this email's entry was unusable". This one counts "the call itself threw" —
 * the path that had no give-up at all, so a permanently doomed email (a body
 * the provider always rejects, a message that always trips a content filter)
 * stayed agent_status='pending' forever and held the progress bar below 100%.
 *
 * Persisted rather than in-memory for the same reason as the parse counter: an
 * in-memory count resets on every restart, and the app restarts often enough
 * that a doomed email would never accumulate enough strikes to be given up on.
 */
export const aiAgentFailureCount: Migration = {
  version: 69,
  name: 'ai_agent_failure_count',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'ai_agent_failure_count', 'INTEGER NOT NULL DEFAULT 0');
    logger.info('Agent failure counter (v69): emails.ai_agent_failure_count added');
  },
  down: () => { /* additive; nothing to undo */ },
};

/**
 * v70: `email_thread_keys` — the index that turns the thread-resolver's subject
 * fallback from a full table scan into a SEEK.
 *
 * This is the single worst query in the app. `resolveThreadId`'s Path 3 looked
 * for same-subject candidates with:
 *
 *   WHERE id != ? AND ABS(date - ?) <= ? AND LOWER(subject) LIKE '%norm%'
 *   ORDER BY ABS(date - ?) LIMIT 50
 *
 * Every clause defeats indexing — a function on the column, a leading wildcard,
 * an expression comparison, and an expression sort — and there was no index on
 * `subject` at all. So it scanned EVERY row, and it runs once per email: at
 * insert time (making a first sync O(n^2)) and once per email per iteration of
 * `repairThreading`. Profiled 2026-08-26 on a 26,184-email mailbox: 94.5% of
 * all main-thread JS time was this one statement, ~685M row visits per repair
 * iteration, producing a 25-second UI freeze every 30 seconds for as long as
 * the repair ran — and starving the IMAP sockets enough to look like body-fetch
 * timeouts and connection-pool corruption.
 *
 * The key is `normalizeSubject(subject)` — the same value the resolver already
 * compared in JS after the scan ("Re: Foo", "AW: Foo" and "Foo" all normalise
 * to "foo"). Stored in its OWN narrow table rather than as a column on `emails`,
 * because `emails` holds the bodies inline: adding a column there and
 * backfilling it rewrites every spilled record. Measured on the same mailbox —
 * still running after 5 minutes at 100% CPU with a 700 MB WAL and growing, i.e.
 * a worse freeze than the one being fixed. Writing 26k narrow rows instead takes
 * a moment. See src/thread-keys.ts for the whole argument.
 *
 * `created_at` is backfilled as 0 deliberately: it drives the incremental repair
 * window, and every row that exists at migration time is by definition older
 * than any future window. Copying the real `emails.created_at` would mean
 * reading a late-ALTER column that lives out in the overflow pages — the
 * multi-GB read this migration exists to avoid.
 */
export const emailThreadKeys: Migration = {
  version: 70,
  name: 'email_thread_keys',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_thread_keys (
        email_id TEXT PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
        subject_norm TEXT NOT NULL,
        date INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    // Equality column first, then date: the resolver looks up one normalised
    // subject and narrows by a date window, so the same index serves both.
    db.exec('CREATE INDEX IF NOT EXISTS idx_email_thread_keys_lookup ON email_thread_keys(subject_norm, date);');
    // Lets the incremental repair ask "anything stored since the last pass?" —
    // by far the most common case, every 10 minutes forever — without a scan.
    db.exec('CREATE INDEX IF NOT EXISTS idx_email_thread_keys_created_at ON email_thread_keys(created_at);');

    // Only `subject` and `date` are read, and both sit BEFORE the bodies in the
    // record, so this walks the table's leaf pages without following any
    // overflow chain. The LEFT JOIN makes it resumable: a launch interrupted
    // part-way picks up exactly where it stopped instead of starting over.
    const pending = db
      .prepare(`SELECT e.id, e.subject, e.date
                FROM emails e
                LEFT JOIN email_thread_keys k ON k.email_id = e.id
                WHERE k.email_id IS NULL`)
      .all() as Array<{ id: string; subject: string | null; date: number }>;
    if (pending.length > 0) {
      const insert = db.prepare(
        'INSERT INTO email_thread_keys (email_id, subject_norm, date, created_at) VALUES (?, ?, ?, 0)',
      );
      db.transaction(() => {
        for (const row of pending) {
          insert.run(row.id, normalizeSubject(row.subject || ''), row.date);
        }
      })();
    }

    logger.info(`Thread keys (v70): email_thread_keys created, ${pending.length} row(s) backfilled`);
  },
  down: (db) => {
    db.exec('DROP TABLE IF EXISTS email_thread_keys;');
  },
};

/**
 * v71: an expression index on `LOWER(from_address)` — the second-worst query in
 * the app, and the one left standing after v70.
 *
 * Every sender lookup in the codebase is case-folded, because addresses arrive
 * in whatever case the sending server used:
 *
 *   INNER JOIN emails e ON LOWER(e.from_address) = LOWER(c.email)
 *   WHERE LOWER(from_address) = LOWER(?)
 *
 * `idx_emails_from_address` cannot serve either — a function on the column
 * defeats it — so the contact-enrichment candidate join fell back to scanning
 * every email once per contact. Profiled 2026-08-26 on a 26,184-email mailbox:
 * 2,222.9ms of blocked main thread per call, and the enrichment scheduler
 * re-runs it 3 seconds after every batch ack, so a rotation meant a 2-second
 * freeze every few seconds. With the index available the same query measured
 * 3.4ms.
 *
 * `date` is the second column so "newest mail from this sender" (the enrichment
 * join's `MAX(e.date)`, the contact activity queries) stays index-only. That
 * matters more than it looks: `emails` carries the bodies inline, so any query
 * that has to visit the row walks the overflow chain.
 *
 * Building it reads only `from_address`, which sits BEFORE the bodies in the
 * record — the index build stays on the table's leaf pages, unlike the
 * late-ALTER-column rewrite v70's header describes.
 */
export const emailsFromAddressLowerIndex: Migration = {
  version: 71,
  name: 'emails_from_address_lower_index',
  up: (db) => {
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_emails_from_lower_date ON emails(LOWER(from_address), date);',
    );
    logger.info('Sender index (v71): idx_emails_from_lower_date created');
  },
  down: (db) => {
    db.exec('DROP INDEX IF EXISTS idx_emails_from_lower_date;');
  },
};

/**
 * v72: Body-length columns + covering indexes for the AI pipeline.
 *
 * `clean_body`/`raw_body` are stored inline in `emails` and average ~330 KB on a
 * real mailbox, so every column added by a later `ALTER TABLE` — which is all of
 * `extraction_status`, `agent_status`, `label_status`, `ai_parse_failure_count` —
 * sits BEHIND the bodies in the record and can only be reached by walking that
 * row's overflow chain. Measured 2026-08-27 against this schema's column order at
 * the live mailbox's body sizes: a `COUNT(*)` on `extraction_status` cost 426 ms
 * where the same predicate on `uid` (ahead of the bodies) cost 4 ms, and the full
 * eligibility clause cost 474 ms. See `body-metrics.ts` for the full numbers.
 *
 * Two integers plus indexes that CONTAIN them let those queries be answered
 * without visiting the row at all: 426 ms -> under 1 ms, `SEARCH … USING
 * COVERING INDEX`, with zero data movement.
 *
 * That covering win lands on the COUNTERS — the poll's backlog figures and
 * `getPipelineStats`, which is what the profiler named, and which now plans as
 * `SCAN emails USING COVERING INDEX idx_emails_agent_pipeline`. The row
 * SELECTORS still open records: they project `id`/`uid`/`folder_id`, which no
 * index here carries, so they pay the overflow walk for the length columns too —
 * just a two-integer read instead of materializing and TRIM-ing two multi-KB
 * strings, and only for the LIMIT-bounded batch they actually return. Verified
 * with EXPLAIN QUERY PLAN both on an empty DB and on 4k rows after ANALYZE.
 * Moving the bodies out of `emails` (phase 2) is the categorical fix; this
 * migration deliberately moves no data.
 *
 * The columns are left NULL here ON PURPOSE. Computing them requires reading
 * every body, which on an 8.3 GB table is minutes of blocking work — never
 * acceptable on the startup path a migration runs on. `BodyStorageBackfill`
 * fills them in the background on a time budget, and until it proves no NULL
 * remains, `hasBodyClause` keeps emitting the original body-reading expression.
 * A NULL must never read as "no body": that would drop the row out of AI
 * eligibility, and mail that quietly stops being categorized is invisible for
 * days.
 */
export const emailBodyLengthColumns: Migration = {
  version: 72,
  name: 'email_body_length_columns',
  up: (db) => {
    const colNames = new Set(
      (db.prepare('PRAGMA table_info(emails)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!colNames.has('clean_body_len')) {
      db.exec('ALTER TABLE emails ADD COLUMN clean_body_len INTEGER;');
    }
    if (!colNames.has('raw_body_len')) {
      db.exec('ALTER TABLE emails ADD COLUMN raw_body_len INTEGER;');
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS email_body_metrics_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    // '0', not absent: an absent key and a '0' key mean the same thing to
    // areBodyLengthsReady, but seeding it makes the state visible to anyone
    // inspecting the DB.
    db.prepare(
      "INSERT INTO email_body_metrics_state(key, value) VALUES ('lengths_backfilled', '0') " +
        'ON CONFLICT(key) DO NOTHING',
    ).run();

    // Drains to empty as the backfill progresses, so it costs nothing in steady
    // state — and makes both "give me the next batch" and "is anything left?"
    // index seeks instead of scans of a multi-GB table.
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_emails_body_len_pending ON emails(id) WHERE clean_body_len IS NULL;',
    );

    // Covering indexes for the two pipeline gates. Every column either clause
    // mentions has to be IN the index: SQLite decides coverage from the columns
    // a query mentions, not the ones it ends up reading, so one stray reference
    // to a body column would put the overflow walk straight back.
    //
    // `date` sits at position 2, ahead of `extraction_status`, and that order is
    // load-bearing for a query this index does NOT serve: the legacy
    // label-backlog drain filters `agent_status = 'done' AND date >= ?` and
    // orders by date, never mentioning extraction_status. Once this index
    // exists SQLite prefers it over idx_emails_date — and with
    // extraction_status in between, the date range and the ORDER BY both become
    // unusable (a TEMP B-TREE over every done row, records visited, which is the
    // overflow walk the profiler already caught once). With date second, that
    // drain gets an equality+range seek with free ordering, and the eligibility
    // clauses still get a fully covering seek: they bind agent_status and date,
    // and extraction_status is filtered from the index entry either way.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_emails_agent_pipeline
        ON emails(agent_status, date, extraction_status, clean_body_len, raw_body_len, tags);
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_emails_extraction_pipeline
        ON emails(extraction_status, date, clean_body_len, raw_body_len);
    `);

    // Widening idx_emails_agent_pipeline has a second victim, and this one the
    // planner walks into on its own: the deferred label drain
    // (`label_status = 'pending' AND agent_status = 'done' ORDER BY date DESC`)
    // used to seek the tiny partial index below, which is EMPTY in steady state.
    // With `date` reachable through the new index, SQLite prefers it to avoid a
    // sort — and then has to open every `agent_status='done'` record to read
    // `label_status`, because that column is not in it. Teaching the partial
    // index the other two columns makes it strictly better on every count
    // (drained-empty seek, equality on agent_status, ordering for free), so the
    // planner picks it again. Recreated rather than IF-NOT-EXISTS'd: v60 already
    // made the single-column version.
    db.exec('DROP INDEX IF EXISTS idx_emails_label_status;');
    db.exec(
      "CREATE INDEX idx_emails_label_status ON emails(label_status, agent_status, date) " +
        "WHERE label_status = 'pending';",
    );

    logger.info('Body metrics (v72): length columns + covering indexes created (backfill runs in background)');
  },
  down: (db) => {
    db.exec('DROP INDEX IF EXISTS idx_emails_extraction_pipeline;');
    db.exec('DROP INDEX IF EXISTS idx_emails_agent_pipeline;');
    db.exec('DROP INDEX IF EXISTS idx_emails_body_len_pending;');
    // Put the label partial index back in its v60 shape, so a down/up cycle
    // lands on the same schema either way round.
    db.exec('DROP INDEX IF EXISTS idx_emails_label_status;');
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_emails_label_status ON emails(label_status) " +
        "WHERE label_status = 'pending';",
    );
    db.exec('DROP TABLE IF EXISTS email_body_metrics_state;');
    // The columns themselves are left in place: SQLite's DROP COLUMN rewrites
    // the whole table, which is the multi-GB operation this migration exists to
    // avoid, and two spare integers cost nothing.
  },
};

/**
 * v73: move the bodies out of `emails` into the `email_bodies` side table.
 *
 * The reasoning, the measurements and the read/write contract are all in
 * `repositories/body-storage.ts` — read that first. This migration only builds
 * the destination and re-points the search index at it; NO body is moved here.
 * Moving 8.3 GB is minutes of blocking work, and a migration runs on the startup
 * path, so `BodyStorageBackfill` does it in background slices.
 *
 * ## The trigger relocation is the dangerous part
 *
 * FTS5 is maintained by triggers that read `new.clean_body` ON emails. Once the
 * body stops arriving through that column those triggers still fire, still
 * succeed, and index an empty body — so mail keeps arriving, keeps listing,
 * keeps opening, and quietly stops being FINDABLE. Nobody notices for days, and
 * the only repair is a full re-index. So the triggers are recreated here to read
 * through `email_bodies`, and three more are added ON email_bodies so a body
 * written or changed after its header row still re-indexes.
 *
 * ## Why the triggers carry WHEN guards
 *
 * Relocating a row does not change its body — it changes where the body is
 * stored. Without guards the relocation pass would re-tokenize the whole
 * mailbox TWICE (once when the side row appears, once when the inline column is
 * nulled), which on a 26k-mailbox is far more work than the move itself. Each
 * guard therefore tests whether the EFFECTIVE body changed:
 *
 *  - ON emails: only when no side row exists yet, because if one does it is
 *    already the effective body and nulling the inline column changes nothing.
 *  - ON email_bodies INSERT: only when the arriving body differs from the inline
 *    column it is replacing, which is false for every relocated row and true for
 *    every genuinely new body.
 */
export const emailBodiesSideTable: Migration = {
  version: 73,
  name: 'email_bodies_side_table',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_bodies (
        email_id TEXT PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
        clean_body TEXT,
        raw_body TEXT
      );
    `);

    // '0', not absent, for the same reason as the length key: it makes the state
    // visible to anyone inspecting the DB.
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_body_metrics_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO email_body_metrics_state(key, value) VALUES ('bodies_relocated', '0') " +
        'ON CONFLICT(key) DO NOTHING',
    ).run();

    // The relocation cursor: rows that still hold an inline body worth moving.
    // Drains to empty as the backfill progresses, so "give me the next batch" and
    // "is anything left?" are both seeks of an eventually-empty index rather than
    // scans of a multi-GB table.
    //
    // Non-empty, not merely non-NULL. A header-only row — synced but whose body
    // has not been fetched yet — carries `''` in both columns, and there are a lot
    // of them: relocating those would write a side row per email holding two
    // empty strings, which is pure overhead and would keep the cursor churning
    // over rows that have nothing to move. `''` occupies no overflow page, so
    // leaving it inline costs nothing and reads back identically through the
    // COALESCE in body-storage.ts.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_emails_body_inline_pending ON emails(id)
        WHERE (clean_body IS NOT NULL AND clean_body <> '')
           OR (raw_body IS NOT NULL AND raw_body <> '');
    `);

    const hasFts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='emails_fts'")
      .get();
    if (!hasFts) {
      logger.info('Email bodies (v73): side table created (no FTS table on this DB)');
      return;
    }

    // Every trigger comes from fts-schema.ts, which SearchRepository also uses,
    // so the runtime bootstrap can never recreate an older shape behind this
    // migration's back.
    applyFtsSchema(db);

    logger.info('Email bodies (v73): side table + relocated FTS triggers created (move runs in background)');
  },
  down: (db) => {
    for (const [name] of FTS_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name};`);
    db.exec('DROP INDEX IF EXISTS idx_emails_body_inline_pending;');

    // Put every body back inline before the table goes, or the down migration is
    // data loss. Rows whose body was never relocated already have it inline and
    // must not be overwritten with the side table's copy.
    const hasBodies = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_bodies'")
      .get();
    if (hasBodies) {
      db.exec(`
        UPDATE emails SET
          clean_body = COALESCE((SELECT b.clean_body FROM email_bodies b WHERE b.email_id = emails.id), clean_body),
          raw_body = COALESCE((SELECT b.raw_body FROM email_bodies b WHERE b.email_id = emails.id), raw_body)
        WHERE EXISTS (SELECT 1 FROM email_bodies b WHERE b.email_id = emails.id);
      `);
      db.exec('DROP TABLE IF EXISTS email_bodies;');
    }

    // Restore the v57 shape of the emails triggers.
    const hasFts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='emails_fts'")
      .get();
    if (!hasFts) return;
    db.exec('DROP TRIGGER IF EXISTS emails_fts_insert;');
    db.exec(`
      CREATE TRIGGER emails_fts_insert AFTER INSERT ON emails BEGIN
        INSERT INTO emails_fts(email_id, subject, from_address, from_name, to_address, cc_address, attachment_names, clean_body)
        VALUES (new.id, new.subject, new.from_address, new.from_name, new.to_address, new.cc_address, new.attachment_names, new.clean_body);
      END;
    `);
    db.exec('DROP TRIGGER IF EXISTS emails_fts_delete;');
    db.exec(`
      CREATE TRIGGER emails_fts_delete AFTER DELETE ON emails BEGIN
        DELETE FROM emails_fts WHERE email_id = old.id;
      END;
    `);
    db.exec('DROP TRIGGER IF EXISTS emails_fts_update;');
    db.exec(`
      CREATE TRIGGER emails_fts_update AFTER UPDATE ON emails
      WHEN new.subject IS NOT old.subject
        OR new.from_address IS NOT old.from_address
        OR new.from_name IS NOT old.from_name
        OR new.to_address IS NOT old.to_address
        OR new.cc_address IS NOT old.cc_address
        OR new.attachment_names IS NOT old.attachment_names
        OR new.clean_body IS NOT old.clean_body
      BEGIN
        DELETE FROM emails_fts WHERE email_id = old.id;
        INSERT INTO emails_fts(email_id, subject, from_address, from_name, to_address, cc_address, attachment_names, clean_body)
        VALUES (new.id, new.subject, new.from_address, new.from_name, new.to_address, new.cc_address, new.attachment_names, new.clean_body);
      END;
    `);
  },
};

/**
 * v74: move inline `data:` images out of `raw_body` into the `inline_images`
 * blob table.
 *
 * The measurements and the storage contract are in
 * `repositories/inline-image-store.ts` — read that first. The headline: 94.6% of
 * all body bytes are base64 image URIs, and 12,392 occurrences of them resolve
 * to 1,086 distinct images. This migration builds the destination only; no body
 * is rewritten here, because rewriting 8.83 GB on the startup path would hang
 * the app for minutes. `InlineImageBackfill` does it in background slices.
 *
 * ## Why there is no FTS work in this one
 *
 * Unlike v73, this migration cannot disturb the search index, and that is worth
 * stating so nobody goes looking. FTS5 indexes `clean_body`, which is plain text
 * derived after the markup is stripped; it has never contained a `data:` URI and
 * this change does not touch it. Only `raw_body` is rewritten, and `raw_body` is
 * deliberately not indexed (it is HTML plus base64 — tokenizing it would fill
 * the index with garbage). So the triggers, their WHEN guards and the rebuild
 * statements all keep working untouched.
 *
 * ## The delete trigger is the load-bearing part
 *
 * An image survives in the blob table for as long as ANY email references it,
 * which at a 10.7x dedup factor is usually thousands of them. Deleting a mail
 * must therefore drop its EDGES, never the bytes. The trigger below does exactly
 * that, and is written explicitly rather than left to `ON DELETE CASCADE` for
 * the same reason the FTS delete trigger is: `PRAGMA foreign_keys` is
 * per-connection and defaults to OFF, so any tool or future code path that opens
 * this database without setting it would leak an edge row per deleted email.
 * Reclaiming the bytes is a separate, explicit sweep
 * (`collectUnreferencedImages`) — never a trigger, because a body rewrite
 * momentarily has zero edges and a trigger would eat the image mid-write.
 */
export const inlineImageBlobTable: Migration = {
  version: 74,
  name: 'inline_image_blob_table',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS inline_images (
        hash TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        bytes BLOB NOT NULL,
        byte_length INTEGER NOT NULL,
        first_seen INTEGER NOT NULL
      );
    `);

    // Composite primary key, so re-recording an edge the body already had is a
    // no-op instead of a duplicate row.
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_inline_images (
        email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
        hash TEXT NOT NULL,
        PRIMARY KEY (email_id, hash)
      );
    `);

    // The reverse direction of the composite key: "does any email still
    // reference this image?" is the question the reclaim sweep asks once per
    // candidate blob, and without this index it is a full scan of the edge table
    // per blob.
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_email_inline_images_hash ON email_inline_images(hash);',
    );

    db.exec('DROP TRIGGER IF EXISTS emails_inline_images_delete;');
    db.exec(`
      CREATE TRIGGER emails_inline_images_delete AFTER DELETE ON emails BEGIN
        DELETE FROM email_inline_images WHERE email_id = old.id;
      END;
    `);

    // The extraction cursor: bodies that still hold base64 image data. Drains to
    // empty as the backfill progresses, so both "next batch" and "anything
    // left?" are seeks of an eventually-empty index rather than scans of a
    // multi-gigabyte table.
    //
    // `LIKE` is unindexable as a predicate, but this is a PARTIAL index: the
    // expression is evaluated once per row when the index is built and when a row
    // changes, not per query. That build is the one unavoidable cost of this
    // migration — a single pass over the bodies — and it is what buys every
    // subsequent batch its seek.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_email_bodies_image_pending ON email_bodies(email_id)
        WHERE raw_body LIKE '%;base64,%';
    `);

    db.prepare(
      "INSERT INTO email_body_metrics_state(key, value) VALUES ('inline_images_extracted', '0') " +
        'ON CONFLICT(key) DO NOTHING',
    ).run();

    logger.info('Inline images (v74): blob table created (extraction runs in background)');
  },
  down: (db) => {
    db.exec('DROP TRIGGER IF EXISTS emails_inline_images_delete;');
    db.exec('DROP INDEX IF EXISTS idx_email_bodies_image_pending;');

    // Put every image back inline before the tables go, or this is data loss:
    // the base64 the bodies came from was discarded when the refs were written,
    // so these blobs are the ONLY copy. Done in JS rather than SQL because
    // reassembling `data:<mime>;base64,<bytes>` needs base64 encoding, which
    // SQLite has no built-in for.
    const hasBlobs = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inline_images'")
      .get();
    if (hasBlobs) {
      restoreInlineImagesToBodies(db);
      db.exec('DROP TABLE IF EXISTS email_inline_images;');
      db.exec('DROP TABLE IF EXISTS inline_images;');
    }
    db.prepare("DELETE FROM email_body_metrics_state WHERE key = 'inline_images_extracted'").run();
  },
};

/**
 * A covering index over the inline images' SIZES, so totalling them never reads
 * the blobs.
 *
 * `inlineImageStats` asks `SELECT COUNT(*), SUM(byte_length) FROM inline_images`.
 * That looks like an integer aggregate over a thousand rows, and it is not:
 * `byte_length` sits AFTER the `bytes` BLOB in the record, so reaching it means
 * walking every row's overflow pages — the whole image store, decrypted through
 * the page cipher on the way. Measured in the running app as one 2613 ms main-thread
 * block, logged by the event-loop monitor at the exact moment the extraction pass
 * finished and logged its summary; measured again on plain SQLite with 1024
 * blobs of 640 KB at 70.7 ms, against 0.0 ms with this index.
 *
 * Same lesson as the extraction cursor's select list, one table over: a column
 * that a query needs and an index does not carry is a full read of the row.
 */
export const inlineImageSizeIndex: Migration = {
  version: 75,
  name: 'inline_image_size_index',
  up: (db) => {
    // Not `WHERE` anything: this index must answer for EVERY row, since the
    // question is a total. It costs one integer per image — a few kilobytes for
    // the measured mailbox's 1024 images.
    //
    // Building it pays the overflow-page walk described above ONCE, here, on the
    // upgrade path, and it is the last time that walk is ever paid. Measured on
    // the 10.5 GB account at 4137 ms — a fresh install builds it over an empty
    // table for nothing, and only a database that already ran the extraction pass
    // pays anything at all. Cheap next to v74's own index build, which is a LIKE
    // over every body in the mailbox.
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_inline_images_byte_length ON inline_images(byte_length);',
    );
    logger.info('Inline image sizes (v75): idx_inline_images_byte_length created');
  },
  down: (db) => {
    db.exec('DROP INDEX IF EXISTS idx_inline_images_byte_length;');
  },
};

/**
 * The AI's own category verdict, recorded per email.
 *
 * Until now the tag string WAS the record of what the AI decided, and the label
 * mirror read its categories back out of it. But the tag string is a shared
 * bucket: Gmail's `\Important` label, the rule-based importance scorer and the
 * user's manual mark all write into it too, and `important` is simultaneously a
 * real AI category slug. So a message Gmail had guessed at came back out of the
 * tag string looking exactly like an AI verdict, and the mirror wrote our own
 * `Sarv Inbox/Important` label onto it in the user's real mailbox — which the
 * label→category recovery then read back as a category, closing the loop.
 *
 * This column is that missing record: written ONLY by the pipeline, from the
 * categorizer's own answer. NULL means "no verdict recorded", which the mirror
 * treats as "do nothing" — never as "the AI returned no categories", because
 * that would strip correct labels off every pre-existing row. An empty string is
 * the distinct, meaningful "the AI ran and chose nothing".
 *
 * Deliberately NOT backfilled from tags: seeding it from the very string the
 * contamination lives in would launder Gmail's guess into a recorded AI verdict
 * and make the bug permanent and untraceable.
 */
export const emailAiCategories: Migration = {
  version: 76,
  name: 'email_ai_categories',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'ai_categories', 'TEXT DEFAULT NULL');
    logger.info('AI categories (v76): emails.ai_categories added (not backfilled — see migration note)');
  },
  down: (db) => {
    // Clear the values rather than DROP COLUMN: SQLite's DROP COLUMN rewrites
    // the entire table, a multi-GB operation on a real mailbox, and one spare
    // NULL column costs nothing. Nulling it restores the pre-v76 meaning
    // exactly — every row reads as "no verdict recorded".
    db.exec('UPDATE emails SET ai_categories = NULL WHERE ai_categories IS NOT NULL;');
  },
};

/**
 * Inflate every ref in every body back to a `data:` URI. The rollback half of
 * v74, kept out of the migration body so it can be tested directly.
 *
 * Streams one body at a time: the whole point is that these bodies sum to
 * gigabytes, so materialising them all would defeat the purpose of a careful
 * rollback by running the process out of memory.
 */
function restoreInlineImagesToBodies(db: Database.Database): void {
  const update = db.prepare('UPDATE email_bodies SET raw_body = ? WHERE email_id = ?');
  const readBody = db.prepare('SELECT raw_body FROM email_bodies WHERE email_id = ?');
  // The length column describes the stored body, so putting the base64 back has
  // to put the old length back with it — otherwise a rolled-back database reads
  // as though every image-bearing mail were a fortieth of its size.
  const settleLength = db.prepare(
    `UPDATE emails SET raw_body_len = LENGTH(TRIM(${rawBodyExpression('emails')})) WHERE id = ?`,
  );

  // IDs first, bodies one at a time. Selecting the bodies alongside the ids
  // would hold every ref-form body in memory at once, and inflating them
  // in-flight would hold the base64 versions too — which is the multi-gigabyte
  // total this whole change exists to avoid. IDs are 40-odd bytes each.
  //
  // Materialising the id list also decouples the read from the writes below: the
  // UPDATEs change the very column the cursor's LIKE is testing, and iterating a
  // statement while rewriting its rows is not something to rely on.
  const ids = (
    db
      .prepare("SELECT email_id FROM email_bodies WHERE raw_body LIKE '%sarv-inline:%'")
      .all() as Array<{ email_id: string }>
  ).map((row) => row.email_id);

  let restored = 0;
  for (const id of ids) {
    const row = readBody.get(id) as { raw_body: string | null } | undefined;
    if (!row || typeof row.raw_body !== 'string') continue;
    const inflated = inflateInlineImages(db, row.raw_body);
    if (inflated !== row.raw_body) {
      update.run(inflated, id);
      settleLength.run(id);
      restored += 1;
    }
  }
  // The resolved-image LRU is keyed by hash and knows nothing about the tables
  // being dropped out from under it. Left populated, it would answer for images
  // that no longer exist anywhere.
  clearInlineImageCache();
  logger.info(`Inline images (v74 down): ${restored} bodies restored to inline base64`);
}

/**
 * v77 — adopt this mailbox's contacts into the SHARED directory.
 *
 * Contacts used to be per-account, so the same person who emailed two of the
 * user's addresses existed as two rows that never learnt anything from each
 * other. They now live once, in `sarvinbox-contacts.db`, ATTACHed as `shared`
 * (see shared-contacts.ts). This is the one-time pass that folds each existing
 * mailbox in — it runs once per account database, and the SECOND account to run
 * it merges into what the first one left.
 *
 * Three properties it has to have, and how each is obtained:
 *
 *  - **It only ever adds.** Nothing here deletes a directory row. An account
 *    that arrives with an empty or unreadable `contacts` table contributes
 *    nothing rather than emptying the address book — an unreadable store and an
 *    empty store are the same value and opposite facts.
 *  - **It is re-runnable.** A transaction that spans `main` and an attached
 *    database is NOT atomic under WAL, so this can be interrupted with one side
 *    committed. Every statement is therefore idempotent, and counts are
 *    RECOMPUTED from `contact_accounts` rather than accumulated — running it
 *    twice cannot double anyone's email count.
 *  - **It does not destroy the source.** The local tables are renamed aside,
 *    not dropped, so the half-committed case above leaves the mailbox's own
 *    copy intact and recoverable. (They can be dropped by a later release once
 *    the directory has proven itself in the field.)
 *
 * The rename is also what makes the move take effect: SQLite resolves an
 * unqualified `contacts` against `main` first, so while a local table of that
 * name exists it SHADOWS the directory for any statement that forgot to
 * qualify. After this migration `main` has no such table, and
 * {@link hasLocalContactsTable} turns the earlier contact migrations into
 * no-ops for good.
 *
 * Known limitation, deliberately not papered over: `person_id` groups rows that
 * enrichment decided are the same human, and two accounts generated those ids
 * independently. Merging does not attempt to reconcile them, so one person
 * reached at two addresses may stay two groups until enrichment next runs and
 * re-links them by phone. Reconciling here would mean guessing.
 */
export const unifiedContactDirectory: Migration = {
  version: 77,
  name: 'unified_contact_directory',
  up: (db, context) => {
    // No local table means a database created after the move: the directory is
    // already this mailbox's address book and there is nothing to fold in.
    if (!hasLocalContactsTable(db)) return;

    // Never drop a mailbox's contacts into a directory that is not there. The
    // attach is supposed to have happened before migrations run (see
    // SQLiteStorage.initialize); if it did not, stopping leaves the local table
    // exactly where it is, which is the only recoverable outcome.
    if (!hasSharedContacts(db)) {
      throw new Error(
        'unified_contact_directory: the shared contact directory is not attached — ' +
        'refusing to adopt contacts into a schema that does not exist',
      );
    }

    const accountKey = migrationAccountKey(db, context);
    const localCount = (
      db.prepare('SELECT COUNT(*) AS n FROM main.contacts').get() as { n: number }
    ).n;

    // 1. Provenance first, so the directory's totals always have parts to be
    //    derived from. REPLACE rather than accumulate: this account's whole
    //    contribution IS its local table, which makes the write idempotent.
    db.exec(`
      INSERT OR REPLACE INTO ${SHARED('contact_accounts')}
        (email, account_id, first_seen, last_seen, email_count, sent_count, received_count, updated_at)
      SELECT LOWER(email), '${accountKey.replace(/'/g, "''")}',
             first_seen, last_seen,
             COALESCE(email_count, 0), COALESCE(sent_count, 0), COALESCE(received_count, 0),
             unixepoch()
      FROM main.contacts
    `);

    // 2. Addresses the directory has never seen. OR IGNORE covers both the
    //    re-run and the (vanishingly unlikely) case of two accounts having
    //    generated the same row id.
    db.exec(`
      INSERT OR IGNORE INTO ${SHARED('contacts')} (
        id, email, name, display_name, avatar_url, organization, title, phone,
        first_seen, last_seen, email_count, sent_count, received_count,
        is_favorite, notes, tags, metadata, created_at, updated_at,
        contact_type, contact_type_confidence, contact_type_source, company,
        last_inbound_at, last_outbound_at, avg_response_time_sec, thread_count, needs_response,
        kind, person_id, company_contact_id, mobile_e164, enrichment,
        enriched_through_email_at, enrichment_source,
        phones_mined_through, phones_mined, avatar_status, avatar_checked_at
      )
      SELECT
        id, LOWER(email), name, display_name, avatar_url, organization, title, phone,
        first_seen, last_seen, email_count, sent_count, received_count,
        is_favorite, notes, tags, metadata, created_at, updated_at,
        contact_type, contact_type_confidence, contact_type_source, company,
        last_inbound_at, last_outbound_at, avg_response_time_sec, thread_count, needs_response,
        kind, person_id, company_contact_id, mobile_e164, enrichment,
        enriched_through_email_at, enrichment_source,
        phones_mined_through, phones_mined, avatar_status, avatar_checked_at
      FROM main.contacts
    `);

    // 3. Addresses another account already contributed. COALESCE fills gaps
    //    without overwriting: a name, an avatar or an enrichment the directory
    //    already holds was paid for once and stays. The activity window widens
    //    to cover both mailboxes, and the flags are a union — a contact
    //    favourited on one account is favourited everywhere, which is the whole
    //    point of unifying.
    db.exec(`
      UPDATE ${SHARED('contacts')} AS d SET
        name                      = COALESCE(d.name, l.name),
        display_name              = COALESCE(d.display_name, l.display_name),
        avatar_url                = COALESCE(d.avatar_url, l.avatar_url),
        avatar_status             = COALESCE(d.avatar_status, l.avatar_status),
        avatar_checked_at         = COALESCE(d.avatar_checked_at, l.avatar_checked_at),
        organization              = COALESCE(d.organization, l.organization),
        title                     = COALESCE(d.title, l.title),
        phone                     = COALESCE(d.phone, l.phone),
        notes                     = COALESCE(d.notes, l.notes),
        company                   = COALESCE(d.company, l.company),
        person_id                 = COALESCE(d.person_id, l.person_id),
        company_contact_id        = COALESCE(d.company_contact_id, l.company_contact_id),
        mobile_e164               = COALESCE(d.mobile_e164, l.mobile_e164),
        enrichment                = COALESCE(d.enrichment, l.enrichment),
        enrichment_source         = COALESCE(d.enrichment_source, l.enrichment_source),
        enriched_through_email_at = MAX(COALESCE(d.enriched_through_email_at, 0),
                                        COALESCE(l.enriched_through_email_at, 0)),
        phones_mined              = COALESCE(d.phones_mined, l.phones_mined),
        phones_mined_through      = COALESCE(d.phones_mined_through, l.phones_mined_through),
        first_seen                = MIN(d.first_seen, l.first_seen),
        last_seen                 = MAX(d.last_seen, l.last_seen),
        last_inbound_at           = MAX(COALESCE(d.last_inbound_at, 0), COALESCE(l.last_inbound_at, 0)),
        last_outbound_at          = MAX(COALESCE(d.last_outbound_at, 0), COALESCE(l.last_outbound_at, 0)),
        thread_count              = MAX(COALESCE(d.thread_count, 0), COALESCE(l.thread_count, 0)),
        is_favorite               = MAX(COALESCE(d.is_favorite, 0), COALESCE(l.is_favorite, 0)),
        needs_response            = MAX(COALESCE(d.needs_response, 0), COALESCE(l.needs_response, 0)),
        contact_type              = CASE WHEN d.contact_type IS NULL OR d.contact_type = 'unknown'
                                         THEN l.contact_type ELSE d.contact_type END,
        contact_type_source       = CASE WHEN d.contact_type IS NULL OR d.contact_type = 'unknown'
                                         THEN l.contact_type_source ELSE d.contact_type_source END,
        contact_type_confidence   = MAX(COALESCE(d.contact_type_confidence, 0),
                                        COALESCE(l.contact_type_confidence, 0)),
        updated_at                = unixepoch()
      FROM main.contacts AS l
      WHERE d.email = LOWER(l.email) AND d.id != l.id
    `);

    // 4. Counts are the SUM of the parts, never a running total. This is what
    //    makes step 1-3 safe to repeat, and it is also how removing an account
    //    will later be able to subtract exactly what that account contributed.
    db.exec(`
      UPDATE ${SHARED('contacts')} AS d SET
        email_count    = agg.email_count,
        sent_count     = agg.sent_count,
        received_count = agg.received_count
      FROM (
        SELECT email,
               SUM(COALESCE(email_count, 0))    AS email_count,
               SUM(COALESCE(sent_count, 0))     AS sent_count,
               SUM(COALESCE(received_count, 0)) AS received_count
        FROM ${SHARED('contact_accounts')}
        GROUP BY email
      ) AS agg
      WHERE d.email = agg.email
        AND d.email IN (SELECT LOWER(email) FROM main.contacts)
    `);

    // 5. Notes. The id is an AUTOINCREMENT integer, so it cannot carry across —
    //    dedupe on (email, note), the same identity the runtime already uses
    //    when it decides a note is already known.
    if (hasLocalTable(db, 'contact_notes')) {
      db.exec(`
        INSERT INTO ${SHARED('contact_notes')}
          (email, note, category, source_email_id, confidence, created_at, updated_at, is_active)
        SELECT LOWER(l.email), l.note, l.category, l.source_email_id, l.confidence,
               l.created_at, l.updated_at, l.is_active
        FROM main.contact_notes AS l
        WHERE NOT EXISTS (
          SELECT 1 FROM ${SHARED('contact_notes')} AS d
          WHERE d.email = LOWER(l.email) AND d.note = l.note
        )
      `);
    }

    // 6. Enrichment history, with contact_id REMAPPED. The directory may
    //    already hold this address under the id another account generated, and
    //    a history row pointing at an id that no longer exists is a row nothing
    //    can ever read back.
    if (hasLocalTable(db, 'contact_enrichment_history')) {
      db.exec(`
        INSERT OR IGNORE INTO ${SHARED('contact_enrichment_history')} (
          id, contact_id, person_id, enrichment, company_contact_id, designation,
          organization, effective_from, effective_to, source, source_email_id, created_at
        )
        SELECT h.id, COALESCE(d.id, h.contact_id), h.person_id, h.enrichment,
               h.company_contact_id, h.designation, h.organization,
               h.effective_from, h.effective_to, h.source, h.source_email_id, h.created_at
        FROM main.contact_enrichment_history AS h
        LEFT JOIN main.contacts AS l ON l.id = h.contact_id
        LEFT JOIN ${SHARED('contacts')} AS d ON d.email = LOWER(l.email)
      `);
    }

    // 7. Move the originals out of the way. Renamed, not dropped: see the note
    //    above about cross-database commits. The local trigger and indexes go,
    //    because they only cost writes on a table nothing reads any more.
    db.exec('DROP TRIGGER IF EXISTS main.contacts_update_timestamp');
    for (const index of [
      'idx_contacts_email', 'idx_contacts_name', 'idx_contacts_last_seen',
      'idx_contacts_type', 'idx_contacts_needs_response', 'idx_contacts_last_inbound',
      'idx_contacts_kind', 'idx_contacts_person_id', 'idx_contacts_company_id',
      'idx_contacts_mobile', 'idx_contacts_enriched_through',
      'idx_contact_notes_email', 'idx_contact_notes_category', 'idx_contact_notes_active',
      'idx_enrichment_history_contact', 'idx_enrichment_history_person',
      'idx_enrichment_history_open',
    ]) {
      db.exec(`DROP INDEX IF EXISTS main.${index}`);
    }
    renameLocalTableAside(db, 'contacts');
    renameLocalTableAside(db, 'contact_notes');
    renameLocalTableAside(db, 'contact_enrichment_history');

    const directoryCount = (
      db.prepare(`SELECT COUNT(*) AS n FROM ${SHARED('contacts')}`).get() as { n: number }
    ).n;
    logger.info(
      `Unified contact directory (v77): adopted ${localCount} contacts from account ` +
      `${accountLogLabel(accountKey)}; directory now holds ${directoryCount}`,
    );
  },

  /**
   * Put this mailbox's own address book back where it was.
   *
   * This is an UNDO of the move, not of the merge: the directory rows stay.
   * They have to — once two accounts have contributed to a row there is no
   * record of which half came from where beyond `contact_accounts`, and the
   * older build this rollback exists to serve reads the local table anyway, so
   * leaving the directory populated costs it nothing. The only thing an old
   * build cannot survive is its `contacts` table having vanished, and that is
   * exactly what the rename parked rather than destroyed.
   *
   * A mailbox that never had a local table (any install created after the
   * unification) has nothing parked, and correctly gets nothing back.
   */
  down: (db) => {
    for (const name of DIRECTORY_TABLE_NAMES) {
      // Never overwrite a live table with the parked copy: if one exists, it is
      // newer than what was parked and the parked copy is the stale one.
      if (hasLocalTable(db, `pre_directory_${name}`) && hasLocalTable(db, name)) {
        db.exec(`DROP TABLE IF EXISTS main.pre_directory_${name}`);
      }
    }
    unparkDirectoryTables(db);
  },
};

/**
 * Forget where phone mining last stopped, so every contact is re-read under
 * the current rules on the next scan.
 *
 * Shared by every migration that corrects the extractor or the scorer: mining
 * only ever looks at mail NEWER than this mark, so a fix to how a signature is
 * read reaches nobody until each contact happens to write again — and never at
 * all for one who has gone quiet. Clearing it costs one extra pass over mail
 * already on disk; the mined numbers themselves are kept, and still feed the
 * domain-wide switchboard test on the next scan before re-mining replaces them.
 */
function clearPhoneMiningWatermarks(db: Database.Database, tag: string): void {
  // The watermark lives in the shared directory. No directory attached means
  // no contacts to re-mine, and forcing one open here would be the wrong place
  // to do it — skip, exactly as a fresh install would.
  if (!hasSharedContacts(db)) return;
  const cleared = db
    .prepare(`UPDATE ${SHARED('contacts')} SET phones_mined_through = NULL WHERE phones_mined_through IS NOT NULL`)
    .run().changes;
  if (cleared > 0) logger.info(`Re-mine contact phones (${tag}): cleared the watermark on ${cleared} contacts`);
}

/**
 * v78 — re-mine every contact's signatures once.
 *
 * Phone mining is incremental: `phones_mined_through` records the newest mail a
 * contact had when mining last read them, and a later scan skips anyone with
 * nothing newer. That watermark says "we already looked", which is only a safe
 * thing to believe while the looking itself does not change.
 *
 * It just changed. Mining now converts BOTH ends of a long body instead of the
 * tail alone (a reply is top-posted, so the sender's own signature sits above
 * the quoted chain and a tail-only window never saw it) and no longer reads the
 * `tel:` of a click-to-call href as an "office" label. Contacts whose number
 * was missed for either reason are exactly the ones whose watermark now bars
 * them from being re-read: without this they stay wrong until they happen to
 * send new mail, and a contact who has gone quiet stays wrong forever.
 *
 * Clearing the watermark costs one extra pass over mail already on disk. The
 * mined numbers themselves are kept — they still feed the domain-wide
 * switchboard test on the next scan, before re-mining replaces them.
 */
export const remineContactPhones: Migration = {
  version: 78,
  name: 'remine_contact_phones',
  up: (db) => clearPhoneMiningWatermarks(db, 'v78'),

  /**
   * Nothing to undo. The watermark is a cache of "when we last looked", so the
   * only effect of this migration is one extra scan; restoring the old values
   * is impossible (they were overwritten) and pointless (an older build
   * re-mines and re-sets them itself).
   */
  down: () => {},
};

/**
 * Take colleagues' names off the robot mailboxes that were wearing them.
 *
 * Notification services put the human who triggered the event in the From
 * display name while sending from a machine address, so the directory had
 * entries like "Devendra Rathore <pullrequests-reply@bitbucket.org>" and
 * "Bhupesh Chugh <notifications@atlassian.net>" — a real person's name on an
 * address that is not theirs. Searching for that colleague returned mostly
 * robots. Two things let it happen: the no-reply detector only matched the
 * marker as a PREFIX (so `*-reply@`/`*-noreply@` read as people), and the
 * upsert only ever fills a name when the row has none, so a wrong one written
 * once is never corrected by a later scan. This repairs the rows already
 * stored; contactNameForAddress prevents new ones.
 *
 * Idempotent: it rewrites a name to a value derived from the address, so a
 * re-run computes the same answer and changes nothing.
 */
export const machineMailboxNames: Migration = {
  version: 79,
  name: 'machine_mailbox_names',
  up: (db) => {
    // Contacts live in the shared directory now. No directory attached means
    // there is nothing to repair — exactly as on a fresh install.
    if (!hasSharedContacts(db)) return;

    const rows = db.prepare(
      `SELECT id, email, name, contact_type FROM ${SHARED('contacts')}`
    ).all() as Array<{ id: string; email: string; name: string | null; contact_type: string | null }>;

    const rename = db.prepare(
      `UPDATE ${SHARED('contacts')} SET name = ?, updated_at = unixepoch() WHERE id = ?`
    );
    // Never override a type a user or the agent chose; only fill in the ones
    // that were never classified, mirroring v42.
    const setAutomated = db.prepare(
      `UPDATE ${SHARED('contacts')} SET contact_type = 'automated', contact_type_source = 'heuristic', updated_at = unixepoch() WHERE id = ?`
    );

    let renamed = 0;
    let typed = 0;
    for (const row of rows) {
      if (!isNoReplyAddress(row.email)) continue;
      const service = contactNameForAddress(row.email, row.name);
      if (service && row.name !== service) { rename.run(service, row.id); renamed += 1; }
      if (row.contact_type == null || row.contact_type === 'unknown') { setAutomated.run(row.id); typed += 1; }
    }
    if (renamed > 0 || typed > 0) {
      logger.info(`Machine mailbox names (v79): renamed ${renamed}, typed ${typed} automated`);
    }
  },

  /**
   * Nothing to undo. The names being replaced were the wrong person's, and the
   * originals are not recoverable from the row — an older build simply leaves
   * the service name in place, which is still accurate.
   */
  down: () => {},
};

/**
 * v80 — re-mine every contact's signatures again, under the corrected scorer.
 *
 * Same reasoning as v78, for a different correction: the scorer was reading a
 * job title on the line ABOVE a number as an office label ("VP Support" docked
 * a personal mobile), and ranking ignored how often a number had been seen, so
 * one tidy forwarded signature could outrank a contact's own number. Both
 * verdicts are computed at mining time and stored, so the fix only reaches a
 * contact whose signatures are read again — and v78 has already run on installs
 * that took the previous build, leaving their watermarks set.
 */
export const remineContactPhonesAfterLabelFix: Migration = {
  version: 80,
  name: 'remine_contact_phones_label_fix',
  up: (db) => clearPhoneMiningWatermarks(db, 'v80'),

  /** Nothing to undo — see v78. */
  down: () => {},
};

/** Does `main` still hold a table of this name? (See hasLocalContactsTable.) */
function hasLocalTable(db: Database.Database, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM main.sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { present: number } | undefined;
  return !!row;
}

/**
 * v81 — put the address book back when the startup sweep deleted it.
 *
 * `sarvinbox-contacts.db` is the shared directory, not an account database,
 * but the orphan-DB sweep matched it as a raw-named legacy per-account file
 * and deleted it — with its sidecars — on the first boot after the directory
 * shipped. The next boot recreated it empty, so the user's whole address book
 * (names, favourites, notes, paid-for enrichment) was simply gone from the UI.
 * The sweep no longer touches it (see cleanupOrphanedAccountDbs), but that
 * only stops the NEXT loss; this repairs the one already taken.
 *
 * Recovery is possible because v77 PARKED each mailbox's contacts as
 * `pre_directory_*` rather than dropping them — exactly the "rename, never
 * drop" rule that migration was written under. Bringing them back under their
 * live names lets v77's own adoption run again, unchanged, and re-park them.
 *
 * Deliberately narrow, and per MAILBOX rather than per directory. The test is
 * "the directory has lost this account's contribution": it holds provenance for
 * fewer than half the rows this mailbox parked. With two accounts connected,
 * only the first one to run would see an EMPTY directory — the second would
 * find the first's 954 rows, call the directory healthy, and leave its own 895
 * parked forever.
 *
 * Half, rather than "any row missing", because deleting a contact removes its
 * provenance too: an exact test would resurrect the handful of contacts a user
 * has deliberately deleted since the move. Wholesale loss and a few deletions
 * are not the same shape, and only the first one is worth repairing.
 */
/**
 * v82 — partial indexes for the folder-less flag views (Starred / Important).
 *
 * Those two views page and count by CONVERSATION off `threads.has_flagged` /
 * `has_important`, which had no index: every page was a full scan of `threads`
 * plus a sort. Partial (`WHERE flag = 1`) so the index holds only the flagged
 * conversations — a few hundred rows in a mailbox of hundreds of thousands —
 * and its column order matches the queries' ORDER BY, so the page is a plain
 * range scan with no sort step at all.
 */
export const flagViewThreadIndexes: Migration = {
  version: 82,
  name: 'flag_view_thread_indexes',
  up: (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_threads_flagged
        ON threads(last_message_date DESC, id DESC) WHERE has_flagged = 1;
      CREATE INDEX IF NOT EXISTS idx_threads_important
        ON threads(max_priority_score DESC, last_message_date DESC, id DESC) WHERE has_important = 1;
    `);
    logger.info('Flag views (v82): idx_threads_flagged + idx_threads_important created');
  },
  down: (db) => {
    db.exec(`
      DROP INDEX IF EXISTS idx_threads_flagged;
      DROP INDEX IF EXISTS idx_threads_important;
    `);
  },
};

/**
 * v83 — indexes for the folder-less "All Email" view, now paged by CONVERSATION.
 *
 * Membership is "the conversation lists in at least one non-special folder",
 * asked as an EXISTS over `thread_folders`. That table is WITHOUT ROWID keyed
 * (folder_id, thread_id), so the by-thread direction had no seekable key and
 * every page scanned the whole projection; idx_tf_thread supplies it. The
 * `threads` date index gains `id` so the page's ORDER BY
 * (last_message_date DESC, id DESC) is served entirely by the index instead of
 * a temp b-tree over every conversation in the mailbox.
 */
export const allMailThreadIndexes: Migration = {
  version: 83,
  name: 'all_mail_thread_indexes',
  up: (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tf_thread ON thread_folders(thread_id, folder_id);
      DROP INDEX IF EXISTS idx_threads_last_message_date;
      CREATE INDEX IF NOT EXISTS idx_threads_last_message_date ON threads(last_message_date DESC, id DESC);
    `);
    logger.info('All Email (v83): idx_tf_thread + composite idx_threads_last_message_date created');
  },
  down: (db) => {
    db.exec(`
      DROP INDEX IF EXISTS idx_tf_thread;
      DROP INDEX IF EXISTS idx_threads_last_message_date;
      CREATE INDEX IF NOT EXISTS idx_threads_last_message_date ON threads(last_message_date DESC);
    `);
  },
};

/**
 * v85 — the user's trust/block rules for deceptive-looking links.
 *
 * The phishing check flags an anchor whose text names one domain while its
 * href goes to another. Legitimate senders do this constantly (a bank's
 * "paypal.com" text behind a tracking redirect), and until now the only way
 * to stop the warning was to stop reading the warning. One row records a
 * verdict on one (sender domain, shown domain, actual domain) triple.
 *
 * Scoped to the SENDER on purpose. Trusting "x.com → y.com" for everyone
 * would let any sender use that redirect unflagged, and a compromised
 * familiar account is the usual way phishing arrives from a known name.
 */
export const linkDomainRules: Migration = {
  version: 85,
  name: 'link_domain_rules',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS link_domain_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender_domain TEXT NOT NULL,
        shown_domain TEXT NOT NULL,
        actual_domain TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK(verdict IN ('trust', 'block')),
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE(sender_domain, shown_domain, actual_domain)
      );
    `);
    logger.info('link_domain_rules (v85): table created');
  },
  down: (db) => {
    db.exec('DROP TABLE IF EXISTS link_domain_rules;');
  },
};

/**
 * v86 — the spam filter's header-stage verdict and the connecting IP.
 *
 * `spam_score` / `spam_reasons` are written once at ingest by the processor
 * (core utils/spam-signals) and read by the shield to say WHY a message was
 * filed. `origin_ip` is the address that handed the message to the recipient's
 * mail system, recorded now so the reputation stage (blocklists, reverse DNS)
 * has something to look up without re-fetching headers. All three are NULL on
 * rows synced before this version — "not scored", which is distinct from a
 * score of 0 and is what a later backfill selects on. ADD COLUMN is O(1)
 * metadata in SQLite; no rewrite of the mail table.
 */
export const emailSpamColumns: Migration = {
  version: 86,
  name: 'email_spam_columns',
  up: (db) => {
    const colNames = new Set(
      (db.prepare('PRAGMA table_info(emails)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!colNames.has('spam_score')) db.exec('ALTER TABLE emails ADD COLUMN spam_score REAL;');
    if (!colNames.has('spam_reasons')) db.exec('ALTER TABLE emails ADD COLUMN spam_reasons TEXT;');
    if (!colNames.has('origin_ip')) db.exec('ALTER TABLE emails ADD COLUMN origin_ip TEXT;');
    logger.info('email spam columns (v86): spam_score, spam_reasons, origin_ip ready');
  },
  down: () => {
    // Dropping columns rewrites the table on older SQLite builds; the columns
    // are harmless when unused, so leave them.
  },
};

/**
 * The two partial indexes the reputation stages are read through, and the
 * predicates that define them.
 *
 * Same contract as the header-stage pair below: ONE definition, shared by the
 * `CREATE INDEX` and by the queries in sqlite-storage, because SQLite only
 * uses a partial index when the query's WHERE *implies* the index's — and the
 * queries name it with `INDEXED BY` rather than leaving the choice to the
 * planner. Left to choose, the planner takes `idx_emails_uid` for the COUNT
 * halves, because `uid > 0` is a range it can seek while a partial index it
 * must scan whole looks more expensive than it is; that "seek" then visits
 * every row in the mailbox (measured: 12ms against 0.03ms on 26,700 synthetic
 * rows, and far worse on a real multi-gigabyte mailbox). `ANALYZE` does not
 * change the choice.
 *
 * The uid terms are NOT part of the index predicates: narrowing a published
 * index means a new version, and they exclude few rows. The callers AND them
 * on top instead — a query that adds terms to the index's predicate still
 * implies it, which is all the planner needs.
 */
export const REPUTATION_PENDING_INDEX = 'idx_emails_reputation_pending';
export const LINK_REPUTATION_PENDING_INDEX = 'idx_emails_link_reputation_pending';

/** Rows the SENDER reputation stage has not judged yet. */
export function reputationPending(prefix = ''): string {
  return `${prefix}reputation_checked_at IS NULL AND ${prefix}spam_score IS NOT NULL`;
}

/**
 * Rows the BODY stage has not judged yet. `raw_body_len > 0` is what makes it
 * the body stage: a NULL length means "unknown", left for the metrics
 * backfill, and zero means there is nothing to find links in.
 */
export function linkReputationPending(prefix = ''): string {
  return `${prefix}link_reputation_checked_at IS NULL AND ${prefix}spam_score IS NOT NULL`
    + ` AND ${prefix}raw_body_len > 0`;
}

/**
 * The uid terms both stages add on top of their index predicate.
 *
 * A row with no uid — NULL, or 0 for a locally-appended Sent or Drafts copy
 * the server never numbered — has no server-side identity to file or report
 * against, so judging it is work with nowhere to go.
 */
export function withServerUid(clause: string, prefix = ''): string {
  return `${clause} AND ${prefix}uid IS NOT NULL AND ${prefix}uid > 0`;
}

/**
 * v87 — the spam filter's reputation stage: when a row was last judged by the
 * network (blocklists, the Sarv reputation service).
 *
 * NULL means "not yet"; the stage's scheduler selects on it, newest first, and
 * stamps it whether or not anything was found, so a row is judged once. The
 * partial index is what keeps that selection cheap on a large mailbox: it
 * holds only the rows still waiting, and shrinks to nothing as they drain.
 */
export const emailReputationColumns: Migration = {
  version: 87,
  name: 'email_reputation_columns',
  up: (db) => {
    const colNames = new Set(
      (db.prepare('PRAGMA table_info(emails)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!colNames.has('reputation_checked_at')) db.exec('ALTER TABLE emails ADD COLUMN reputation_checked_at INTEGER;');
    db.exec(`
      CREATE INDEX IF NOT EXISTS ${REPUTATION_PENDING_INDEX}
        ON emails(date DESC)
        WHERE ${reputationPending()};
    `);
    logger.info('email reputation columns (v87): reputation_checked_at ready');
  },
  down: (db) => {
    db.exec(`DROP INDEX IF EXISTS ${REPUTATION_PENDING_INDEX};`);
  },
};

/**
 * v88 — the spam filter's body stage and the user's own verdict.
 *
 * `link_reputation_checked_at`: when the domains a message LINKS to were last
 * judged; NULL = not yet. The partial index holds only rows that have a body
 * and are still waiting, so the pass selects cheaply and the index drains.
 *
 * `spam_user_verdict`: 'ham' or 'spam', the user's word. It outranks every
 * score — a 'ham' row is never filed again however the reputation stages
 * later score it — and it is what the report loop sends to the Sarv service,
 * with the user's consent, as one more opinion on that sender.
 */
export const emailSpamVerdictColumns: Migration = {
  version: 88,
  name: 'email_spam_verdict_columns',
  up: (db) => {
    const colNames = new Set(
      (db.prepare('PRAGMA table_info(emails)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!colNames.has('link_reputation_checked_at')) db.exec('ALTER TABLE emails ADD COLUMN link_reputation_checked_at INTEGER;');
    if (!colNames.has('spam_user_verdict')) {
      db.exec("ALTER TABLE emails ADD COLUMN spam_user_verdict TEXT CHECK (spam_user_verdict IN ('spam', 'ham'));");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS ${LINK_REPUTATION_PENDING_INDEX}
        ON emails(date DESC)
        WHERE ${linkReputationPending()};
    `);
    logger.info('email spam verdict columns (v88): link_reputation_checked_at, spam_user_verdict ready');
  },
  down: (db) => {
    db.exec(`DROP INDEX IF EXISTS ${LINK_REPUTATION_PENDING_INDEX};`);
  },
};

/**
 * How many times the header-stage sweep may ask the server about one message
 * before it stops asking.
 *
 * A uid the server no longer has — expunged, or in a folder that will not open
 * — can never be satisfied, and the old backlog predicate had no way to say so:
 * the sweep re-selected the same rows every 1.5 seconds, wrote nothing, logged
 * nothing, and did it forever. Three tries distinguishes a connection blip
 * (transient, worth retrying) from a message that is gone (permanent).
 */
export const HEADER_STAGE_MAX_ATTEMPTS = 3;

/**
 * The two partial indexes the backlog halves are read through.
 *
 * The queries name them with `INDEXED BY` rather than leaving the choice to
 * the planner, which is not a micro-optimisation: for the COUNT halves the
 * planner prefers the pre-existing `idx_emails_uid` — `uid > 0` is a range it
 * can seek, while a partial index it must scan whole looks more expensive than
 * it is — and that "seek" visits every row in the mailbox, which is the stall
 * being removed (measured: 1.2ms vs 0.005ms on 26,700 synthetic rows, and far
 * worse on the real 2.3GB mailbox whose rows are not 80 bytes).
 *
 * `INDEXED BY` also upgrades the guarantee: if the index is missing, or a
 * clause drifts so the WHERE no longer implies the index's, SQLite raises
 * instead of quietly planning the full scan again.
 */
export const AUTH_PENDING_INDEX = 'idx_emails_auth_pending';
export const SPAM_PENDING_INDEX = 'idx_emails_spam_pending';

/**
 * The two halves of the header-stage backlog, as SQL.
 *
 * ONE definition, used by the partial indexes below AND by the queries in
 * sqlite-storage, because SQLite only uses a partial index when the query's
 * WHERE *implies* the index's. A second copy that drifted by a single term
 * would not fail — it would silently plan a full scan of the mail table again,
 * which is the 350ms main-process stall these indexes exist to remove.
 *
 * `prefix` is the table alias the caller uses ('e.'), empty in the index where
 * there is no alias to qualify.
 */
export function headerStageAuthPending(prefix = ''): string {
  return `${prefix}auth_status IS NULL AND ${prefix}uid IS NOT NULL AND ${prefix}uid > 0`
    + ` AND ${prefix}header_stage_attempts < ${HEADER_STAGE_MAX_ATTEMPTS}`;
}

export function headerStageSpamPending(prefix = ''): string {
  return `${prefix}spam_score IS NULL AND ${prefix}uid IS NOT NULL AND ${prefix}uid > 0`
    + ` AND ${prefix}header_stage_attempts < ${HEADER_STAGE_MAX_ATTEMPTS}`;
}

/**
 * v89 — make the header-stage backlog cheap to ask about, and finite.
 *
 * The backlog predicate was `(auth_status IS NULL OR (spam_score IS NULL AND
 * ...))`, and not one of the 36 indexes on `emails` covered either column, so
 * both the count and the slice full-scanned the mail table — and the slice
 * sorted every match by date on top. Measured on a 26,700-row mailbox with a
 * V8 profile of the main process: 8.9 seconds of synchronous SQLite in a
 * 70-second window with the app untouched, arriving as 300-500ms blocks of a
 * frozen UI every few seconds, every 1.5 seconds forever.
 *
 * An OR cannot be indexed, so the predicate is split into the two disjoint
 * halves the callers now query separately, each with its own partial index.
 * Partial is what makes it scale: the index holds only the rows still waiting,
 * so a drained mailbox pays nothing and the cost tracks the backlog, never the
 * size of the mailbox. The spam index carries `auth_status` and `folder_id` as
 * payload so its half stays index-only despite the extra filters.
 *
 * `header_stage_attempts` is what makes the backlog finite — see
 * HEADER_STAGE_MAX_ATTEMPTS. ADD COLUMN with a constant default is O(1)
 * metadata in SQLite; existing rows read 0 and stay eligible.
 */
export const headerStageBacklogIndexes: Migration = {
  version: 89,
  name: 'header_stage_backlog_indexes',
  up: (db) => {
    const colNames = new Set(
      (db.prepare('PRAGMA table_info(emails)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!colNames.has('header_stage_attempts')) {
      db.exec('ALTER TABLE emails ADD COLUMN header_stage_attempts INTEGER NOT NULL DEFAULT 0;');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS ${AUTH_PENDING_INDEX}
        ON emails(date DESC)
        WHERE ${headerStageAuthPending()};
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS ${SPAM_PENDING_INDEX}
        ON emails(date DESC, auth_status, folder_id)
        WHERE ${headerStageSpamPending()};
    `);
    logger.info('header-stage backlog (v89): attempts column + partial indexes ready');
  },
  down: (db) => {
    db.exec(`DROP INDEX IF EXISTS ${AUTH_PENDING_INDEX};`);
    db.exec(`DROP INDEX IF EXISTS ${SPAM_PENDING_INDEX};`);
  },
};

/**
 * v90 — re-run v88 on the databases that silently skipped it.
 *
 * Two branches landed a migration numbered 88 on the same day: this ladder's
 * `email_spam_verdict_columns`, and the header-stage backlog indexes above,
 * which was renumbered to 89 once the collision was spotted. Any database the
 * app opened while the header-stage step still called itself 88 recorded 88 in
 * `schema_version` for it — and `migrate()` runs only versions ABOVE the
 * recorded maximum, so v88's own work never ran there and never would.
 *
 * What that left behind is not cosmetic: `spam_user_verdict` and
 * `idx_emails_link_reputation_pending` were missing, so every reputation pass
 * failed at the SQL layer and judged nothing — the body stage, the user's own
 * spam/ham verdict and the Spam tab were all dead on those mailboxes, with
 * only a `[Reputation] … no such column: e.spam_user_verdict` warning to say
 * so.
 *
 * The repair re-runs v88's `up`, which is idempotent (it adds each column only
 * when absent and creates the index `IF NOT EXISTS`), so a database that DID
 * apply v88 gets a no-op.
 *
 * The lesson generalises: a version number is a claim about the WHOLE ladder,
 * not about one branch. Renumbering repairs the source; only a NEW version
 * repairs the databases that already recorded the old one.
 */
export const emailSpamVerdictColumnsRepair: Migration = {
  version: 90,
  name: 'email_spam_verdict_columns_repair',
  up: (db, context) => {
    emailSpamVerdictColumns.up(db, context);
  },
  // Deliberately empty, not absent. The columns and index belong to v88 and
  // are dropped by ITS down — undoing them here would strip a schema v88 still
  // claims to have. It exists because `rollback()` refuses the whole ladder
  // when any step in range has no `down` at all, so an absent one would block
  // rolling back past 90 to anywhere.
  down: () => {},
};

/**
 * v84 — re-key the search index by rowid so maintaining it stops scanning it.
 *
 * `emails_fts.email_id` is UNINDEXED and fts5 has no secondary indexes, so every
 * maintenance statement written as `WHERE email_id = ?` planned as a full scan
 * of the entire index to reach ONE row — on the DELETE path and, because the
 * update trigger deletes before re-inserting, on the UPDATE path too. Measured
 * on a 27k-message index: 410 deletes took 9,165ms by `email_id` and 44ms by
 * `rowid`, for the same resulting index. On a real mailbox it showed up as a
 * 194-second main-process freeze while a folder reconciled 410 deletions.
 *
 * The triggers now address rows by fts5's own `rowid`, holding it equal to the
 * `emails` rowid the entry mirrors (see the rowid contract in fts-schema.ts).
 * Existing indexes were built without that alignment, so their rowids are
 * arbitrary and the new statements would address the wrong row — the index has
 * to be rebuilt, not just re-triggered.
 *
 * The rebuild re-tokenizes every message, so it is not cheap on a large mailbox
 * (seconds, once, at startup). It runs inside the migration's transaction: a
 * half-rebuilt index would silently return partial search results, which is far
 * worse than a slower launch, and an interrupted run rolls back to the old index
 * and retries on the next boot.
 */
export const ftsRowidAlignment: Migration = {
  version: 84,
  name: 'fts_rowid_alignment',
  up: (db) => {
    const hasFts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='emails_fts'")
      .get();
    if (!hasFts) {
      logger.info('FTS rowid (v84): no FTS table on this DB — nothing to re-key');
      return;
    }

    // DROP rather than DELETE: this discards the old index wholesale, and
    // applyFtsSchema recreates the table (its DDL is IF NOT EXISTS) together
    // with every trigger in its current shape.
    db.exec('DROP TABLE IF EXISTS emails_fts;');
    applyFtsSchema(db);
    db.exec(FTS_REBUILD_SQL);

    const indexed = (db.prepare('SELECT COUNT(*) AS n FROM emails_fts').get() as { n: number }).n;
    logger.info(`FTS rowid (v84): search index re-keyed by rowid (${indexed} message(s) re-indexed)`);
  },
  down: (db) => {
    // The old shape is simply the same index without the rowid alignment; the
    // rebuild is what matters, so re-run it. Triggers are restored by whichever
    // earlier migration owns them.
    const hasFts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='emails_fts'")
      .get();
    if (!hasFts) return;
    db.exec('DROP TABLE IF EXISTS emails_fts;');
    applyFtsSchema(db);
    db.exec(FTS_REBUILD_SQL);
  },
};

export const restoreLostContactDirectory: Migration = {
  version: 81,
  name: 'restore_lost_contact_directory',
  up: (db, context) => {
    // No directory attached: nothing to compare against, nothing to adopt into.
    if (!hasSharedContacts(db)) return;
    // A live `contacts` table means v77 has not moved this mailbox yet; it will
    // adopt on its own, and unparking underneath it would fight that.
    if (hasLocalTable(db, 'contacts')) return;
    if (!hasLocalTable(db, 'pre_directory_contacts')) return;

    const parkedCount = (
      db.prepare('SELECT COUNT(*) AS n FROM main.pre_directory_contacts').get() as { n: number }
    ).n;
    if (parkedCount === 0) return;
    const accountKey = migrationAccountKey(db, context);
    const contributed = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM ${SHARED('contact_accounts')} WHERE account_id = ?`)
        .get(accountKey) as { n: number }
    ).n;
    if (contributed * 2 >= parkedCount) return;

    const restored = unparkDirectoryTables(db);
    if (!restored.includes('contacts')) return;
    logger.warn(
      `Restore contact directory (v81): the directory holds ${contributed} of this mailbox's ` +
      `${parkedCount} parked contacts — re-adopting them (${restored.join(', ')})`,
    );
    // v77's adoption, unchanged: it reads the live tables, folds them into the
    // directory and parks them again, so a second run finds nothing to do.
    unifiedContactDirectory.up(db, context);

    // The rows coming back are the ones v77 first adopted, so they predate the
    // two repairs above — and those are recorded as applied, so they will not
    // run again by themselves. Re-run them here, against the restored rows:
    // both are idempotent, and skipping them would hand the user back an
    // address book with the robot names and the stale mining marks they had
    // before.
    machineMailboxNames.up(db, context);
    clearPhoneMiningWatermarks(db, 'v81');
  },

  /**
   * Nothing to undo. The rows are back where v77 puts them and the parked
   * copies are parked again — the same state an install that never lost its
   * directory is in, which is what v77's own rollback expects to find.
   */
  down: () => {},
};

/** The three tables the directory owns, in adoption order. */
const DIRECTORY_TABLE_NAMES = ['contacts', 'contact_notes', 'contact_enrichment_history'] as const;

/**
 * Bring parked `pre_directory_*` tables back under their live names, and say
 * which ones moved.
 *
 * Only ever renames into a name that is FREE — a live table is this mailbox's
 * current truth and the parked copy is the stale one, so the caller decides
 * what to do about that before calling. Used both to undo the move (v77's
 * rollback) and to re-adopt from the parked copies when the directory itself
 * was lost (v81).
 */
function unparkDirectoryTables(db: Database.Database): string[] {
  const restored: string[] = [];
  for (const name of DIRECTORY_TABLE_NAMES) {
    const parked = `pre_directory_${name}`;
    if (!hasLocalTable(db, parked) || hasLocalTable(db, name)) continue;
    db.exec(`ALTER TABLE main.${parked} RENAME TO ${name}`);
    restored.push(name);
  }
  return restored;
}

/**
 * Park a per-account table under a `pre_directory_` name.
 *
 * Deliberately a rename and not a drop — the adopted rows are the user's own
 * address book and the commit that moved them into the directory spans two
 * database files, which WAL does not make atomic.
 */
function renameLocalTableAside(db: Database.Database, name: string): void {
  if (!hasLocalTable(db, name)) return;
  const parked = `pre_directory_${name}`;
  // A previous interrupted run may already have parked a copy; the live table
  // is the newer truth, so keep it and discard the older parking space.
  db.exec(`DROP TABLE IF EXISTS main.${parked}`);
  db.exec(`ALTER TABLE main.${name} RENAME TO ${parked}`);
}

/**
 * Which account is this database? Used only to record contact provenance.
 *
 * Falls back to the database's file name, which is derived from the account in
 * the first place (`sarvinbox-<hash>.db`), and finally to a constant — the
 * adoption must still run for a storage opened with no account behind it (the
 * seed script, the test fixtures), it just cannot say whose contacts these are.
 */
function migrationAccountKey(db: Database.Database, context: MigrationContext): string {
  if (context.accountId) return context.accountId;
  const rows = db.pragma('database_list') as Array<{ name: string; file: string }>;
  const file = rows.find((r) => r.name === 'main')?.file;
  return file ? basename(file) : 'unknown-account';
}

/**
 * v91 — `email_tags`: tag membership as INDEXED rows.
 *
 * `emails.tags` stays the source of truth; this is a derived index of it. The
 * membership test everything used, `instr(tags, '|' || ? || '|') > 0`, is a
 * function applied to a column, so no index could serve it and every such
 * query scanned all of `emails` — rows that carry the message bodies inline and
 * average ~88 KB each. Measured on a real 2.46 GB / 27,785-email mailbox, ONE
 * `syncFlags` pass spent 1,922 ms across 22 folders on those scans alone, on
 * the main thread, delaying the IPC reply for whatever had just been clicked.
 * The same pass over this table: 119 ms, identical rows.
 *
 * Maintained by TRIGGERS, exactly as the read-model dirty queue (v65) is, and
 * for the same reason: every write path is captured — repository methods and
 * ad-hoc `UPDATE emails SET tags = replace(tags, ...)` alike — with no
 * derivation in TypeScript that a future writer could forget to call.
 *
 * The INSERT trigger deletes before it inserts. `INSERT OR REPLACE INTO emails`
 * removes the conflicting row WITHOUT firing the DELETE trigger (SQLite only
 * fires those under `PRAGMA recursive_triggers`), so without the delete the
 * replaced row's old tags would survive as phantom memberships.
 */
export const emailTagsJoinTable: Migration = {
  version: 91,
  name: 'email_tags_join_table',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${EMAIL_TAGS_TABLE} (
        email_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (email_id, tag)
      ) WITHOUT ROWID;

      -- (tag, email_id) and not (tag): the second column makes it COVERING for
      -- "which emails carry this tag", so the seek never touches an emails
      -- page -- which is the whole point, those pages are the bodies.
      CREATE INDEX IF NOT EXISTS ${EMAIL_TAGS_TAG_INDEX}
        ON ${EMAIL_TAGS_TABLE}(tag, email_id);

      CREATE TRIGGER IF NOT EXISTS trg_email_tags_insert
      AFTER INSERT ON emails BEGIN
        DELETE FROM ${EMAIL_TAGS_TABLE} WHERE email_id = NEW.id;
        INSERT OR IGNORE INTO ${EMAIL_TAGS_TABLE}(email_id, tag)
        ${tagSplitRowsSql('NEW.id', 'NEW.tags')};
      END;

      CREATE TRIGGER IF NOT EXISTS trg_email_tags_update
      AFTER UPDATE OF tags ON emails BEGIN
        DELETE FROM ${EMAIL_TAGS_TABLE} WHERE email_id = OLD.id;
        INSERT OR IGNORE INTO ${EMAIL_TAGS_TABLE}(email_id, tag)
        ${tagSplitRowsSql('NEW.id', 'NEW.tags')};
      END;

      CREATE TRIGGER IF NOT EXISTS trg_email_tags_delete
      AFTER DELETE ON emails BEGIN
        DELETE FROM ${EMAIL_TAGS_TABLE} WHERE email_id = OLD.id;
      END;
    `);

    // Backfill. Set-based and single-statement, so it runs in C: 482 ms for
    // 27,785 emails -> 81,477 memberships on the mailbox measured above.
    //
    // Unconditional, and `INSERT OR IGNORE` rather than a guard on the table
    // being empty: an interrupted first run leaves a PARTIALLY populated table,
    // and a partial index of membership is the failure that looks like mail
    // vanishing from a folder. Re-deriving every row is idempotent and cheap
    // enough to simply always do.
    const inserted = db.prepare(`
      INSERT OR IGNORE INTO ${EMAIL_TAGS_TABLE}(email_id, tag)
      ${tagSplitRowsSql('id', 'tags', 'FROM emails')}
    `).run().changes;
    logger.info(`Email tag index (v91): ${EMAIL_TAGS_TABLE} ready; ${inserted} membership(s) backfilled`);
  },
  down: (db) => {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_email_tags_insert;
      DROP TRIGGER IF EXISTS trg_email_tags_update;
      DROP TRIGGER IF EXISTS trg_email_tags_delete;
      DROP TABLE IF EXISTS ${EMAIL_TAGS_TABLE};
    `);
  },
};

/**
 * v92 — `pending_sends.scheduled_at`: a send the USER chose to delay.
 *
 * The outbox already supports a send with a future `next_retry_at`: that is how
 * the undo window holds a message for a few seconds before transmitting it. A
 * scheduled send ("send tomorrow at 8am") is the same mechanism with a longer
 * hold, so nothing about the drain changes.
 *
 * What does need recording is the INTENT, and that is what this column is. A
 * future `next_retry_at` on its own is ambiguous — it means "held for undo",
 * "scheduled by the user" or "waiting out a retry backoff", three different
 * things to show and three different things to do. Inferring which from the
 * size of the delay would be a guess, and the guess is wrong exactly when it
 * matters: a mail scheduled 20 seconds out would read as an undo hold and
 * disappear from the Scheduled list.
 *
 * NULL = not scheduled (an immediate send, an undo hold, a retry). Non-null =
 * the delivery time the user picked, which survives a transient failure: the
 * backoff moves `next_retry_at`, never this, so the outbox can still say what
 * the user asked for.
 */
export const pendingSendsScheduledAt: Migration = {
  version: 92,
  name: 'pending_sends_scheduled_at',
  up: (db) => {
    addColumnIfMissing(db, 'pending_sends', 'scheduled_at', 'INTEGER DEFAULT NULL');
    logger.info('Scheduled send (v92): pending_sends.scheduled_at added');
  },
  down: (db) => {
    // Null it rather than DROP COLUMN (a whole-table rewrite in SQLite). Every
    // row then reads as "not scheduled", which is exactly the pre-v92 meaning;
    // the sends themselves still transmit at their `next_retry_at`.
    db.exec('UPDATE pending_sends SET scheduled_at = NULL WHERE scheduled_at IS NOT NULL;');
  },
};

/**
 * v93 — `emails.list_unsubscribe` / `list_unsubscribe_post`: how to leave a list.
 *
 * Both headers are already FETCHed (the bulk detector reads List-Unsubscribe to
 * stamp the `|bulk|` tag) and both were thrown away immediately afterwards, so
 * the client knew a message was a newsletter but not how to stop it.
 *
 * Stored VERBATIM, not parsed. The header is a list of URIs whose useful entry
 * depends on what the reader asks for (a one-click POST, a browser page, a
 * mailto), and a parser improved next month should improve every message
 * already in the mailbox — not only the ones that arrive after it. Parsing at
 * read time costs nothing next to the round trip it saves, and the column then
 * holds a fact about the message rather than a decision about it.
 *
 * Not backfilled: the values are not in the database to backfill from. Existing
 * rows fill in as their folders re-sync; a message with no stored header simply
 * shows no Unsubscribe action, which is the same thing the client did before.
 */
export const emailUnsubscribeColumns: Migration = {
  version: 93,
  name: 'email_unsubscribe_columns',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'list_unsubscribe', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'emails', 'list_unsubscribe_post', 'TEXT DEFAULT NULL');
    logger.info('Unsubscribe (v93): emails.list_unsubscribe(+_post) added');
  },
  down: (db) => {
    // As v76/v92: clear rather than DROP COLUMN — dropping rewrites a table
    // whose rows carry the message bodies (gigabytes on a real mailbox).
    db.exec('UPDATE emails SET list_unsubscribe = NULL, list_unsubscribe_post = NULL WHERE list_unsubscribe IS NOT NULL OR list_unsubscribe_post IS NOT NULL;');
  },
};

/**
 * v94 — `follow_ups`: "remind me if nobody replies".
 *
 * One row per sent message the user asked to be reminded about, keyed by the
 * RFC Message-ID the SMTP send stamped. That id is the only handle that
 * survives the local Sent mirror being replaced by the server's copy, so the
 * row references it rather than an `emails.id` that can change under it.
 *
 * `status` walks pending -> due (the time passed with no reply) and ends at
 * replied or dismissed; rows are kept after they end so a re-run of the same
 * send (an outbox retry after a crash) hits the UNIQUE message_id and does not
 * resurrect a reminder the user already dealt with.
 */
export const followUps: Migration = {
  version: 94,
  name: 'follow_ups',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS follow_ups (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        subject TEXT NOT NULL DEFAULT '',
        recipients TEXT NOT NULL DEFAULT '',
        from_address TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL,
        due_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'due', 'replied', 'dismissed')),
        resolved_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_follow_ups_status_due ON follow_ups(status, due_at);
    `);
    logger.info('Follow-ups (v94): follow_ups table added');
  },
  down: (db) => {
    // A small table of reminders, not mail: dropping it loses only the reminders.
    db.exec('DROP TABLE IF EXISTS follow_ups;');
  },
};

/**
 * v95 — `trusted_senders`: addresses the user vouched for with "Trust this
 * sender". Mail from one bypasses the spam filter at ingest (stored with the
 * `ham` verdict, never tagged or filed) — but only when it authenticated, which
 * the ingest path checks, not this table. Exact addresses, lowercased; per
 * account, like `spammers` and `image_allowed_senders`.
 */
export const trustedSenders: Migration = {
  version: 95,
  name: 'trusted_senders',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS trusted_senders (
        email TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    logger.info('Trusted senders (v95): trusted_senders table created');
  },
  down: (db) => {
    db.exec('DROP TABLE IF EXISTS trusted_senders;');
  },
};

/**
 * The table the main-process spam repair drains (`spam-verdict-repair.ts`).
 * One row per message whose stored verdict has to be re-derived with code a
 * migration cannot run: the body's content stage lives in core and the
 * library, and taking a message back out of the spam folder is an IMAP move.
 */
export const SPAM_REPAIR_QUEUE_TABLE = 'spam_repair_queue';

/**
 * v96 — undo the self-referencing In-Reply-To an IMAP server's ENVELOPE put on
 * nearly every message, and queue the verdicts that were built on it.
 *
 * The server repeated each message's Message-ID in the ENVELOPE's In-Reply-To
 * slot, and the client trusted the ENVELOPE over the raw header it had also
 * fetched (fixed in `imapflow-client.ts`). On the reporting mailbox 6,558 of
 * 6,587 rows claimed to answer themselves. The column now says what the
 * message says: NULL, because a message cannot be its own parent.
 *
 * Each of those rows was also charged `in-reply-to-self` (1–2 points, by
 * version) at ingest. The reason comes off and the score is re-summed from
 * what remains — the score IS that sum, every stage having capped its points
 * when it charged them. Rows whose reasons will not parse keep their score:
 * unreadable and clean are the same value and opposite facts (see
 * `rescoreWithBody`).
 *
 * A genuine self-reference — a phishing kit's, or a mailer that really does
 * write one — cannot be told from the server's without the headers, which are
 * not stored. It loses the point with the rest; new mail is judged on the
 * real header from now on.
 *
 * Queued for the main process, each with the score it had before this
 * migration (the score the filter filed on — the `spam` tag alone cannot say
 * whether the filter or the AI wrote it): every row whose score moved, and
 * every row carrying `link-display-mismatch`,
 * because mailguard 0.4.2 stopped reading numbers (`₹3.2`) as domains and
 * stopped charging the SendClean click tracker — verdicts only a re-run of
 * the content stage over the stored body can correct.
 *
 * Idempotent: a second run finds no self-reference and re-queues nothing new.
 */
export const inReplyToSelfRepair: Migration = {
  version: 96,
  name: 'in_reply_to_self_repair',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${SPAM_REPAIR_QUEUE_TABLE} (
        email_id TEXT PRIMARY KEY,
        score_before INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    // First write wins: a self-reply row is queued with the score it had
    // BEFORE the points came off, which is the score the filter filed on.
    const enqueue = db.prepare(
      `INSERT OR IGNORE INTO ${SPAM_REPAIR_QUEUE_TABLE} (email_id, score_before) VALUES (?, ?)`,
    );

    const selfReplies = db.prepare(`
      SELECT id, spam_score, spam_reasons FROM emails
      WHERE in_reply_to IS NOT NULL
        AND trim(in_reply_to) = '<' || trim(trim(message_id), '<>') || '>'
    `).all() as Array<{ id: string; spam_score: number | null; spam_reasons: string | null }>;
    const clear = db.prepare('UPDATE emails SET in_reply_to = NULL WHERE id = ?');
    const rescore = db.prepare('UPDATE emails SET spam_score = ?, spam_reasons = ? WHERE id = ?');
    let rescored = 0;
    for (const row of selfReplies) {
      clear.run(row.id);
      if (typeof row.spam_score !== 'number') continue;
      const reasons = parseSpamReasons(row.spam_reasons);
      if (!reasons.some((reason) => reason.id === 'in-reply-to-self')) continue;
      const kept = reasons.filter((reason) => reason.id !== 'in-reply-to-self');
      const score = kept.reduce((sum, reason) => sum + reason.points, 0);
      rescore.run(score, JSON.stringify(kept), row.id);
      enqueue.run(row.id, row.spam_score);
      rescored += 1;
    }

    const linkRows = db.prepare(`
      SELECT id, spam_score FROM emails
      WHERE spam_reasons LIKE '%"link-display-mismatch"%'
    `).all() as Array<{ id: string; spam_score: number | null }>;
    for (const row of linkRows) enqueue.run(row.id, row.spam_score);

    logger.info(
      `In-Reply-To self repair (v96): ${selfReplies.length} self-reference(s) cleared, ${rescored} verdict(s) re-summed, `
        + `${linkRows.length} link verdict(s) queued for the content stage`,
    );
  },
  down: (db) => {
    // The cleared In-Reply-To was the server's error, not data: nothing to put back.
    db.exec(`DROP TABLE IF EXISTS ${SPAM_REPAIR_QUEUE_TABLE};`);
  },
};

/** The first-email AI split cache (v97). One row per thread. */
export const FIRST_EMAIL_SPLITS_TABLE = 'first_email_splits';

/**
 * The cache's DDL — the same statement `schema.sql` declares for a fresh
 * install; `migrations.test.ts` holds the two to one column set.
 *
 *   * ONE row per thread (the primary key), and every write replaces the whole
 *     row: the cache cannot grow past the number of threads.
 *   * `ON DELETE CASCADE` from `threads`: every path that deletes a thread
 *     (the husk drop after a re-thread, the rebuild's orphan sweep, a plain
 *     delete) takes its split with it, so no orphan rows accumulate.
 *   * The CHECK ties `parts` to success: a failure can never carry parts, and
 *     a success can never be stored without them.
 *   * The partial index serves the scheduler's "transient and due" scan.
 */
const FIRST_EMAIL_SPLITS_DDL = `
  CREATE TABLE IF NOT EXISTS ${FIRST_EMAIL_SPLITS_TABLE} (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    first_key TEXT NOT NULL,
    first_email_id TEXT NOT NULL,
    source_fingerprint TEXT NOT NULL,
    split_version INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'skipped', 'transient', 'failed')),
    quote_count INTEGER,
    parts TEXT,
    error_kind TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER,
    model_used TEXT,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    CHECK ((status IN ('ok', 'partial')) = (parts IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_first_email_splits_retry
    ON ${FIRST_EMAIL_SPLITS_TABLE}(next_retry_at) WHERE status = 'transient';
`;

/**
 * v97 — the first-email split cache, and the agent's own draft Message-IDs.
 *
 * `first_email_splits` replaces the whole-thread `conversation_extractions`
 * cache for the chat view's AI mode: only the thread's FIRST email is split
 * (that is where a looped-in recipient's earlier conversation lives), keyed by
 * that email and the fingerprint of its stored body. The old table is dropped
 * by v98.
 *
 * `agent_decisions.draft_message_id` records the Message-ID key of each draft
 * the auto-drafter saved, so the "the user already has a draft in this thread"
 * gate can tell the agent's own draft from the user's. Rows written before
 * this migration have none, so an agent draft from before it counts as the
 * user's — the conservative direction (one skipped auto-draft).
 *
 * Idempotent: the table and index are IF NOT EXISTS, the column goes through
 * addColumnIfMissing. `agent_decisions` is created by v28; a database missing
 * it (a partial fixture) is left alone rather than failing the whole chain.
 */
export const firstEmailSplits: Migration = {
  version: 97,
  name: 'first_email_splits',
  up: (db) => {
    db.exec(FIRST_EMAIL_SPLITS_DDL);
    if (hasLocalTable(db, 'agent_decisions')) addColumnIfMissing(db, 'agent_decisions', 'draft_message_id', 'TEXT');
    logger.info('First-email splits (v97): first_email_splits table and agent_decisions.draft_message_id added');
  },
  down: (db) => {
    db.exec(`
      DROP INDEX IF EXISTS idx_first_email_splits_retry;
      DROP TABLE IF EXISTS ${FIRST_EMAIL_SPLITS_TABLE};
    `);
    // agent_decisions is small (one row per proposal), so unlike the body-
    // bearing tables it can take a real DROP COLUMN; nothing indexes it.
    const cols = db.prepare('PRAGMA main.table_info(agent_decisions)').all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === 'draft_message_id')) {
      db.exec('ALTER TABLE main.agent_decisions DROP COLUMN draft_message_id');
    }
  },
};

/** The retired whole-thread conversation cache — v98 drops it; its `down` restores this shape. */
const CONVERSATION_EXTRACTIONS_DDL = `
  CREATE TABLE IF NOT EXISTS main.conversation_extractions (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    messages TEXT NOT NULL,
    email_count INTEGER,
    processed_email_ids TEXT,
    processed_at INTEGER NOT NULL,
    model_used TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS main.idx_conversation_extractions_thread ON conversation_extractions(thread_id);
`;

/**
 * v98 — retire the whole-thread conversation cache.
 *
 * `conversation_extractions` held the old chat-view AI mode's output: one row
 * per thread, the WHOLE thread re-told by the model. Its rows are dropped, not
 * converted — they carry exactly what the redesign exists to stop showing:
 * draft bubbles, other accounts' messages (the old IPC wrote to the active
 * account), bubbles bound to the wrong email by a ±26 h date match, and bodies
 * the heuristic slicer had cut. The cost is one re-split per looped-in thread,
 * into `first_email_splits` (v97).
 *
 * Also dropped: `idx_threads_chat_extraction`, which served only the old
 * scheduler's "chat_email_count < message_count" scan. The `threads.chat_*`
 * columns it indexed stay (a column drop rewrites the table) and are inert —
 * nothing reads or writes them any more.
 *
 * `main.`-qualified: the shared contact directory is ATTACHed to the same
 * connection, and an unqualified DROP resolves through it once `main` has no
 * such object. Idempotent (IF EXISTS), and a no-op on a fresh install, whose
 * schema.sql no longer declares the table.
 */
export const retireConversationExtractions: Migration = {
  version: 98,
  name: 'retire_conversation_extractions',
  up: (db) => {
    const hadCache = hasLocalTable(db, 'conversation_extractions');
    db.exec(`
      DROP INDEX IF EXISTS main.idx_conversation_extractions_thread;
      DROP TABLE IF EXISTS main.conversation_extractions;
      DROP INDEX IF EXISTS main.idx_threads_chat_extraction;
    `);
    if (hadCache) logger.info('Conversation cache retired (v98): conversation_extractions dropped');
  },
  down: (db) => {
    // The old shape, empty: the rows are not recoverable, and an older build
    // simply re-extracts on open.
    db.exec(CONVERSATION_EXTRACTIONS_DDL);
    db.exec('CREATE INDEX IF NOT EXISTS main.idx_threads_chat_extraction ON threads(chat_extracted_at, chat_email_count, message_count);');
  },
};

/**
 * v99: Add the "social" category: notifications and digests from social
 * networks, forums and online communities.
 *
 * Seeded here only, not also in schema.sql: that file is the v24 baseline and
 * the migration chain runs on a fresh install too, so this is the one copy of
 * the prompt (a second copy would drift, as the two promotions texts can).
 *
 * It never replaces the user's own category. If they already have one with the
 * slug `social` (a "Social" made in the Categorization tab gets exactly that
 * slug) or one NAMED "Social" under another slug, nothing is added: theirs
 * stays, is_system 0 and all, and a second "Social" would mirror onto the same
 * `Sarv Inbox/Social` mailbox label as theirs.
 *
 * Adding a definition changes what `has_category` derives to for any thread
 * already carrying `|social|` without writing an `emails` row, so those threads
 * are queued for the read model, as a category edit in the app does.
 */
export const socialCategory: Migration = {
  version: 99,
  name: 'social_category',
  up: (db) => {
    // The platform is the sender, even when the activity is another person's:
    // that is the line against "promotions" (a company selling) and against a
    // person writing to the user directly.
    const socialPrompt = `TRUE if the email is sent by a social network, a forum or an online community
about activity there. The platform itself is the sender, even when the
activity is another person's.
TRUE for:
  * Social networks: LinkedIn, Instagram, Facebook, X (Twitter), Threads,
    YouTube, TikTok, Snapchat, Pinterest, Reddit, Quora
  * Activity on the user's account there: followers, connection or friend
    requests, likes, reactions, comments, replies, mentions, tags, shares,
    profile views, birthdays and work anniversaries
  * Messages the platform relays by email ("You have a new message from ...",
    LinkedIn InMail), including a recruiter's InMail
  * The platform's own digests and suggestions: top posts this week, people
    you may know, trending in your network, LinkedIn job alerts
  * Forums and communities: Discourse, Google Groups or mailing-list posts and
    digests, Stack Overflow / Stack Exchange activity, Meetup groups and their
    event announcements, community Discord or Slack digests
NOT social:
  * The platform selling to the user (Premium or ads offers, "upgrade", paid
    features, free trials): that is "promotions"
  * Newsletters, webinars and product news from companies: that is "promotions"
  * Account security from the platform (sign-in alerts, password resets,
    verification codes): not social, judge those on their own
  * A person writing to the user directly by email, even someone the user
    knows from a social network
  * Work tools (GitHub issues and pull requests, Jira, CI, a company's own
    Slack workspace): not social unless it is a public community forum`;

    const added = db.prepare(`
      INSERT INTO ai_category_definitions
        (slug, name, description, prompt, icon, color, sort_order, is_system, is_enabled)
      SELECT 'social', 'Social', ?, ?, 'Users', 'purple', 9, 1, 1
      WHERE NOT EXISTS (
        SELECT 1 FROM ai_category_definitions
        WHERE slug = 'social' OR lower(trim(name)) = 'social'
      )
    `).run('Social networks, forums and online communities', socialPrompt).changes;

    if (added > 0) {
      const queued = enqueueThreadsTaggedWith(db, 'social');
      logger.info(`Added social category (v99)${queued ? `; ${queued} thread(s) queued for the read model` : ''}`);
    } else {
      logger.info('Social category (v99): kept the user\'s own "Social" category');
    }
  },
  down: (db) => {
    // Only the row this migration seeded; a user's own Social is theirs.
    db.exec("DELETE FROM ai_category_definitions WHERE slug = 'social' AND is_system = 1");
  },
};

/**
 * v100 — `emails.pgp_status`: which rows are OpenPGP mail.
 *
 * Set when the body is parsed. For 'encrypted' it is also the only sign the
 * row's body is a placeholder: the ciphertext is never parsed into the body
 * columns (so nothing — FTS, snippets, AI — ever sees it or the plaintext),
 * and the reader decrypts from the message source on view. 'signed' mail
 * keeps its body; the reader verifies the signature from the source.
 *
 * Not backfilled: mail whose body was stored before v100 reads NULL until its
 * body is re-downloaded, and shows as ordinary mail — what it did before.
 */
export const emailPgpStatus: Migration = {
  version: 100,
  name: 'email_pgp_status',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'pgp_status', 'TEXT DEFAULT NULL');
    logger.info('OpenPGP (v100): emails.pgp_status added');
  },
  down: (db) => {
    // As v93: clear rather than DROP COLUMN (a rewrite of the bodies' table).
    db.exec('UPDATE emails SET pgp_status = NULL WHERE pgp_status IS NOT NULL;');
  },
};

/**
 * The queue v101 fills and the header backfill drains (`header-backfill.ts`):
 * one row per message whose stored SPF / DKIM / DMARC verdict must be read
 * again from the server's headers. `attempts` counts fetches that came back
 * without the message; at HEADER_STAGE_MAX_ATTEMPTS it stops being asked for.
 */
export const AUTH_REVERIFY_QUEUE_TABLE = 'auth_reverify_queue';

/** How far back v101 re-checks stored verdicts, in days of `emails.date`. */
export const AUTH_REVERIFY_WINDOW_DAYS = 90;

/** True when a stored `auth_status` records nothing but `unknown` — nothing a stricter parser could take back. */
function isAllUnknownAuth(authStatus: string): boolean {
  try {
    const parsed = JSON.parse(authStatus) as Record<string, unknown> | null;
    return !!parsed && ['spf', 'dkim', 'dmarc'].every((key) => parsed[key] === 'unknown');
  } catch {
    return false;
  }
}

/**
 * v101 — queue recent mail for a re-read of its authentication verdict.
 *
 * mailguard < 0.4.3 believed ANY `Authentication-Results` in a message: every
 * such header (and every ARC copy) was scanned for substrings, and
 * `dmarc=pass` was looked for before `dmarc=fail`. A sender who typed
 * `Authentication-Results: …; dmarc=pass` into their own message was believed
 * over the receiving server's failure — and the stored verdict decides whether
 * a trusted sender's mail skips the spam filter, whether a sender's images
 * load on their own, whether the verified tick shows and whether the phishing
 * banner warns. 0.4.3 believes only the receiving server's header.
 *
 * The headers themselves are not stored, so the correction cannot happen
 * here: this queues the rows, and the header backfill re-fetches their
 * headers (a headers-only FETCH) and re-derives the verdict with the fixed
 * parser, together with the one spam reason that rests on it (`auth-failed`).
 *
 * Which rows: the last AUTH_REVERIFY_WINDOW_DAYS days of mail that has a uid
 * to fetch by and a stored verdict that asserts something. An all-`unknown`
 * verdict is left out — the old reader found no verdict text anywhere in that
 * message, so the new one, which reads a subset of it, cannot find any either.
 * A verdict that will not parse IS queued: re-reading it can only help.
 *
 * Idempotent: INSERT OR IGNORE, so a second run queues nothing twice.
 */
export const authResultsReverify: Migration = {
  version: 101,
  name: 'auth_results_reverify',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${AUTH_REVERIFY_QUEUE_TABLE} (
        email_id TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    const since = Math.floor(Date.now() / 1000) - AUTH_REVERIFY_WINDOW_DAYS * 86_400;
    const rows = db.prepare(`
      SELECT id, auth_status FROM emails
      WHERE date >= ? AND uid IS NOT NULL AND uid > 0 AND auth_status IS NOT NULL
    `).all(since) as Array<{ id: string; auth_status: string }>;
    const enqueue = db.prepare(`INSERT OR IGNORE INTO ${AUTH_REVERIFY_QUEUE_TABLE} (email_id) VALUES (?)`);
    let queued = 0;
    for (const row of rows) {
      if (isAllUnknownAuth(row.auth_status)) continue;
      queued += enqueue.run(row.id).changes;
    }
    logger.info(
      `Authentication re-check (v101): ${queued} of ${rows.length} recent verdict(s) queued for a re-read`,
    );
  },
  down: (db) => {
    // The verdicts already re-read stay corrected; only the pending work goes.
    db.exec(`DROP TABLE IF EXISTS ${AUTH_REVERIFY_QUEUE_TABLE};`);
  },
};

/**
 * Create migration manager with the fresh schema
 */
const SEEDED_PROVIDER_CATEGORIES = [
      { slug: 'forums', name: 'Forums', icon: 'MessagesSquare', color: 'violet', order: 10,
        prompt: 'Discussion groups, mailing lists, forums and community conversations. Use Forums for these rather than Social; Social is activity on social networks.' },
      { slug: 'updates', name: 'Updates', icon: 'Bell', color: 'cyan', order: 11,
        prompt: 'Automatic service notifications, status updates and account activity. Exclude marketing (Promotions), bills and receipts (Invoice or Finance), and social network activity (Social).' },
      { slug: 'personal', name: 'Primary', icon: 'Mail', color: 'blue', order: 12,
        prompt: 'Personal correspondence or direct work conversations that do not belong to Promotions, Social, Forums, Updates, Finance or Invoice. Primary is descriptive, not an Important or Needs Response judgment.' },
];

export const serverCategoryAuthority: Migration = {
  version: 102,
  name: 'server_category_authority',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'server_categories', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'emails', 'manual_categories', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'emails', 'gmail_categories_pending', 'INTEGER NOT NULL DEFAULT 0');
    // Cached Gmail rows predate native category discovery. Their empty metadata
    // means unknown, so wait for the bounded IMAP query before spending on AI.
    // Folder provider metadata and Google's reserved namespace identify this
    // account without relying on a user's email address or a generic flag.
    db.exec(`UPDATE emails SET gmail_categories_pending = 1
      WHERE server_categories IS NULL AND manual_categories IS NULL AND EXISTS (
        SELECT 1 FROM folders WHERE lower(provider) = 'gmail'
          OR lower(path) = '[gmail]' OR lower(path) LIKE '[gmail]/%'
          OR lower(path) = '[googlemail]' OR lower(path) LIKE '[googlemail]/%'
      )`);
    const seed = db.prepare(`
      INSERT INTO ai_category_definitions (slug,name,description,prompt,icon,color,sort_order,is_system,is_enabled)
      SELECT ?,?,?,?,?,?,?,1,1 WHERE NOT EXISTS (
        SELECT 1 FROM ai_category_definitions WHERE slug = ? OR lower(trim(name)) = lower(?)
      )
    `);
    for (const category of SEEDED_PROVIDER_CATEGORIES) {
      if (seed.run(category.slug, category.name, 'Provider category', category.prompt, category.icon, category.color, category.order, category.slug, category.name).changes) {
        enqueueThreadsTaggedWith(db, category.slug);
      }
    }
  },
  down: (db) => {
    db.exec('UPDATE emails SET server_categories = NULL, manual_categories = NULL, gmail_categories_pending = 0;');
    db.exec("DELETE FROM ai_category_definitions WHERE slug IN ('forums', 'updates', 'personal') AND is_system = 1 AND description = 'Provider category';");
  },
};

/** Gmail native categories are hints except Promotions; Important remains an independent flag. */
export const gmailPromotionsOnly: Migration = {
  version: 103,
  name: 'gmail_promotions_only',
  up: (db, context = {}) => {
    addColumnIfMissing(db, 'emails', 'gmail_important', 'INTEGER DEFAULT NULL');
    addColumnIfMissing(db, 'emails', 'manual_important', 'INTEGER DEFAULT NULL');
    // Preserve customized taxonomy rows. Disabling pristine seeds hides the
    // added choices without deleting manual labels already attached to mail.
    const disableSeed = db.prepare(`UPDATE ai_category_definitions SET is_enabled = 0
      WHERE slug = ? AND name = ? AND description = 'Provider category' AND prompt = ?
        AND icon = ? AND color = ? AND sort_order = ? AND is_system = 1`);
    for (const category of SEEDED_PROVIDER_CATEGORIES) {
      disableSeed.run(category.slug, category.name, category.prompt, category.icon, category.color, category.order);
    }
    const gmail = context.providerHost !== undefined ? detectProvider(context.providerHost) === 'gmail'
      : !!db.prepare(`SELECT 1 FROM folders WHERE lower(provider) = 'gmail'
          OR lower(path) = '[gmail]' OR lower(path) LIKE '[gmail]/%'
          OR lower(path) = '[googlemail]' OR lower(path) LIKE '[googlemail]/%' LIMIT 1`).get();
    if (!gmail) return;
    const pendingMarker = db.prepare(`SELECT p.data FROM pending_operations p JOIN folders f ON f.path = p.folder_path
      WHERE f.id = ? AND p.uid = ? AND p.type = 'setImportance' ORDER BY p.id DESC LIMIT 1`);
    const competingChoice = db.prepare(`SELECT 1 FROM pending_operations p JOIN folders f ON f.path = p.folder_path
      WHERE f.id = ? AND p.uid = ? AND p.type IN ('setCategorySelection','applyCategoryLabel','removeCategoryLabel') LIMIT 1`);
    const update = db.prepare(`UPDATE emails SET server_categories = ?, manual_categories = ?, gmail_important = ?, manual_important = ?, tags = ?,
      gmail_categories_pending = CASE WHEN ? THEN 1 ELSE gmail_categories_pending END,
      agent_status = CASE WHEN ? THEN 'pending' ELSE agent_status END,
      ai_processed_at = CASE WHEN ? THEN NULL ELSE ai_processed_at END,
      ai_confidence = CASE WHEN ? THEN 0 ELSE ai_confidence END,
      ai_reasoning = CASE WHEN ? THEN NULL ELSE ai_reasoning END,
      label_status = CASE WHEN ? THEN NULL ELSE label_status END WHERE id = ?`);
    const ignored = new Set<string>(GMAIL_NON_AUTHORITATIVE_CATEGORY_SLUGS);
    const scan = db.prepare(`SELECT rowid AS rowid, id, folder_id, uid, tags, server_categories, manual_categories, ai_categories,
      importance_source, manual_important FROM emails WHERE gmail_important IS NULL AND rowid > ? ORDER BY rowid LIMIT 1000`);
    type CachedCategoryRow = {
      rowid: number; id: string; folder_id: string; uid: number; tags: string; server_categories: string | null; manual_categories: string | null;
      ai_categories: string | null; importance_source: string; manual_important: number | null;
    };
    let cursor = 0;
    let batch = scan.all(cursor) as CachedCategoryRow[];
    while (batch.length) {
      // Close each read before trigger-driven writes; bounded batches avoid body
      // reads and unbounded memory for a large cached mailbox.
      for (const row of batch) {
        cursor = row.rowid;
        const server = parseCategorySelection(row.server_categories);
        let manual = parseCategorySelection(row.manual_categories);
        let manualImportant = row.manual_important;
        // A persisted flag-only intent provides provenance an old category
        // snapshot alone cannot: ambiguous manual choices remain untouched.
        if (manual !== null && manual.every((slug) => slug === 'important') && row.importance_source === 'user' &&
            !competingChoice.get(row.folder_id, row.uid)) {
          const op = pendingMarker.get(row.folder_id, row.uid) as { data: string | null } | undefined;
          try {
            const data: unknown = op?.data ? JSON.parse(op.data) : null;
            if (data && typeof data === 'object' && 'important' in data && typeof data.important === 'boolean') {
              manualImportant = Number(data.important); manual = null;
            }
          } catch { /* Malformed old intent cannot prove a marker-only choice. */ }
        }
        const nativeImportant = server?.includes('important') === true ||
          (row.importance_source === 'provider' && hasTag(row.tags, 'important'));
        const retained = server === null ? null : server.filter((slug) => !ignored.has(slug));
        let tags = row.tags;
        for (const slug of server ?? []) {
          if (ignored.has(slug) && !manual?.includes(slug) && !hasTag(row.ai_categories || '||', slug)) tags = removeTag(tags, slug);
        }
        if (nativeImportant || manualImportant === 1) tags = addTag(tags, 'important');
        if (manualImportant === 0) tags = removeTag(tags, 'important');
        const requeue = (server?.length ?? 0) > 0 && (retained?.length ?? 0) === 0 && manual === null && row.ai_categories === null;
        update.run(retained === null ? null : JSON.stringify(retained), manual === null ? null : JSON.stringify(manual),
          Number(nativeImportant), manualImportant, tags, Number(requeue), Number(requeue), Number(requeue), Number(requeue), Number(requeue), Number(requeue), row.id);
      }
      batch = scan.all(cursor) as CachedCategoryRow[];
    }
  },
  // Provider provenance repair cannot be reversed without inventing the old
  // source. Retain nullable schema/markers and preserved user choices on rollback.
  down: () => {},
};

/** Reply obligations depend on the actual conversation, not commercial vocabulary or a sender's job title. */
export const NEEDS_RESPONSE_PROMPT = `TRUE when a person genuinely expects the user's reply, information, decision,
approval, or confirmation. Judge the actual request, who it is addressed to,
and the conversation context. A question mark or marketing call to action
alone does not establish a reply obligation.

TRUE for:
  * Customer or prospect asking a real product, service, availability,
    pricing, quotation, or support question, including a genuine first inquiry
  * Requested quotes, proposals, negotiations, order changes, or vendor
    discussions where the user owes a reply or decision
  * Internal approvals, project work, reviews, handoffs, or colleagues'
    questions addressed to the user
  * Active personal or business conversations with a concrete human request
  * A direct request naming the user in a CC'd conversation

FALSE for:
  * Newsletters, marketing announcements, discounts, or cold sales pitches
    whose only question is a meeting/demo CTA or an invitation to buy
  * Unsolicited follow-ups repeating a pitch with no actual engagement
  * Automated/no-reply alerts, receipts, billing reminders, surveys, and
    calendar notifications that expect a click or action rather than a reply
  * Team FYIs, requests addressed to someone else, or informational CC copies

Commercial language is not evidence against a genuine reply obligation:
"price", "quote", "product", "offer", "proposal", or "follow up" can be normal
business work. Sales/BD/Account Manager roles, company signatures, generic
greetings, or absent reply history are not sufficient to reject a real request.
Use the message's primary purpose and actual relationship/context, not those
isolated cues. Promotional content can coexist with a separate genuine human
request; evaluate that request instead of treating all commercial mail alike.`;

export const PROMOTIONS_PROMPT = `TRUE when the email's primary purpose is unsolicited marketing, promotion,
audience-building, or selling a product/service the user did not request.
Judge the actual message and conversation context, not isolated words,
the sender's job title, or their signature.

TRUE for:
  * Unsolicited cold sales pitches and outreach asking for a meeting/demo
    to sell something, rather than continuing actual business work
  * Drip/cadence follow-ups repeating an unengaged sales pitch
  * Newsletters, product launches, marketing announcements, and blog digests
  * Discount campaigns, deals, mass invitations, webinars, or promotional
    surveys intended to market a vendor or product
  * Unsolicited partnership, SEO, guest-post, or recruiting pitches unrelated
    to work or a conversation the user is actively participating in

FALSE when the primary purpose is genuine business or personal work:
  * A requested quote/proposal, pricing negotiation, purchase, order,
    invoice, renewal discussion, or service/support conversation
  * A customer/prospect asking a real product, pricing, availability, or
    support question, including a genuine first inquiry
  * Internal approvals, project work, operational coordination, or a
    colleague's request, even if it mentions a product, price, or offer
  * Personal messages, transaction confirmations, and financial notices

Sales/BD/Account Manager titles, commercial signatures, a generic greeting,
words such as "pricing", "quote", "offer", "product", "proposal", or "follow up",
and no recorded two-way history are NOT sufficient evidence of Promotions.
An existing contact can send a marketing blast; a new sender can ask a genuine
business question. Decide from primary purpose and the actual relationship.
For mixed content, choose only categories supported by distinct content;
do not turn an ongoing business request into Promotions merely because a
signature or quoted message contains advertising.`;

/** Upgrade only untouched built-in definitions; preserve customized taxonomy and every existing message choice. */
export const businessConversationCategories: Migration = {
  version: 104,
  name: 'business_conversation_categories',
  up: (db) => {
    const update = db.prepare(`UPDATE ai_category_definitions SET prompt = ?, updated_at = unixepoch()
      WHERE slug = ? AND prompt = ? AND name = ? AND description = ? AND icon = ?
        AND color = ? AND sort_order = ? AND is_system = 1`);
    update.run(NEEDS_RESPONSE_PROMPT, 'needs_response', LEGACY_NEEDS_RESPONSE_PROMPT,
      'Needs Response', 'Emails that require your reply', 'MessageCircle', 'orange', 2);
    update.run(PROMOTIONS_PROMPT, 'promotions', LEGACY_PROMOTIONS_PROMPT,
      'Promotions', 'Sales outreach, newsletters, product marketing', 'Megaphone', 'pink', 8);
  },
  // These defaults do not rewrite existing mail. A downgrade must not overwrite
  // prompts the user may have edited after the upgrade.
  down: () => {},
};

/**
 * v105: durable, content-free human behavior evidence for unread review.
 *
 * The timeline deliberately cascades with an email. Learning evidence must not:
 * permanently deleting a message must not erase the user's rejection of it.
 * Keep only mailbox-local sender/message identity, dates and real user actions.
 * Imported flags and agent/rule decisions are never human learning evidence.
 */
export const durableSenderBehavior: Migration = {
  version: 105,
  name: 'durable_sender_behavior',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sender_behavior_events (
        id TEXT PRIMARY KEY,
        sender_address TEXT NOT NULL,
        message_key TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        action_type TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sender_behavior_sender_time
        ON sender_behavior_events(sender_address, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_sender_behavior_timestamp
        ON sender_behavior_events(timestamp);
      CREATE INDEX IF NOT EXISTS idx_sender_behavior_message
        ON sender_behavior_events(sender_address, message_key, timestamp);

      INSERT OR IGNORE INTO sender_behavior_events
        (id, sender_address, message_key, received_at, action_type, timestamp)
      SELECT a.id, LOWER(TRIM(e.from_address)),
        CASE WHEN TRIM(REPLACE(REPLACE(e.message_id, '<', ''), '>', '')) != ''
          THEN 'mid:' || LOWER(TRIM(REPLACE(REPLACE(e.message_id, '<', ''), '>', '')))
          ELSE 'id:' || e.id END,
        e.date, a.action_type, a.timestamp
      FROM user_action_log a JOIN emails e ON e.id = a.email_id
      WHERE a.source = 'user'
        AND a.action_type IN ('open','read','delete','archive','reply','reply_all','unread','star','important')
        AND a.timestamp BETWEEN unixepoch() - 90 * 86400 AND unixepoch();

      CREATE TRIGGER IF NOT EXISTS sender_behavior_capture_user_action
      AFTER INSERT ON user_action_log
      WHEN NEW.source = 'user'
        AND NEW.action_type IN ('open','read','delete','archive','reply','reply_all','unread','star','important')
      BEGIN
        INSERT OR IGNORE INTO sender_behavior_events
          (id, sender_address, message_key, received_at, action_type, timestamp)
        SELECT NEW.id, LOWER(TRIM(e.from_address)),
          CASE WHEN TRIM(REPLACE(REPLACE(e.message_id, '<', ''), '>', '')) != ''
            THEN 'mid:' || LOWER(TRIM(REPLACE(REPLACE(e.message_id, '<', ''), '>', '')))
            ELSE 'id:' || e.id END,
          e.date, NEW.action_type, NEW.timestamp
        FROM emails e WHERE e.id = NEW.email_id;
        -- Use the event stream's latest timestamp, so an out-of-order write
        -- cannot resurrect evidence outside its bounded 90-day horizon.
        DELETE FROM sender_behavior_events
          WHERE timestamp < (SELECT MAX(timestamp) - 90 * 86400 FROM sender_behavior_events);
      END;
      DELETE FROM sender_behavior_events WHERE timestamp < unixepoch() - 90 * 86400;
    `);
  },
  down: (db) => {
    db.exec(`DROP TRIGGER IF EXISTS sender_behavior_capture_user_action;
      DROP TABLE IF EXISTS sender_behavior_events;`);
  },
};


/**
 * v106: what the AI did to each email, on the email's own row.
 *
 * `ai_actions` is a short JSON list ({ kind, at, auto }, newest last, at most
 * MAX_AI_ACTIONS_PER_EMAIL) written by the agent paths through
 * AgentRepository.recordAiActions. The email list reads it with the row it
 * already loads to draw the AI icon; the AI dashboard counts it. A column, not
 * a tag: a tag is shown as a label and can reach the server as a keyword.
 * The partial index keeps the count to the few rows the AI touched.
 */
export const emailAiActions: Migration = {
  version: 106,
  name: 'email_ai_actions',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'ai_actions', 'TEXT DEFAULT NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_emails_ai_actions ON emails(id) WHERE ai_actions IS NOT NULL;');
    logger.info('AI actions (v106): emails.ai_actions added');
  },
  down: (db) => {
    // As v100: clear rather than DROP COLUMN (a rewrite of the emails table).
    db.exec('DROP INDEX IF EXISTS idx_emails_ai_actions;');
    db.exec('UPDATE emails SET ai_actions = NULL WHERE ai_actions IS NOT NULL;');
  },
};

/**
 * v107: which message each queued IMAP operation is for, beyond its UID.
 *
 * A pending operation names its message by UID, and a UID names a message only
 * under the folder's UIDVALIDITY. The queue replays right after connect, before
 * the folder sync has noticed a reset, so a row from the old UID space used to
 * flag, move or expunge whatever message the NEW space had given that number.
 * Each row now also carries:
 *  - `uid_validity`: the folder's UIDVALIDITY when it was queued (0 = the
 *    folder had none yet; a valid one is never 0);
 *  - `message_id`: the message's Message-ID, read from its local row when it
 *    was queued, so the queue can find it again after a reset even when the
 *    local row has since been re-filed, deleted or re-keyed.
 * When the live mailbox reports another UIDVALIDITY, the queue finds the
 * message by its Message-ID instead of trusting the number (OperationQueue).
 *
 * Existing rows are left NULL on purpose: nothing on disk says which UID space
 * they were queued in, so the queue checks them at replay instead of guessing
 * from the folder's current value here.
 *
 * And each folder: `rekeyed_at`, when it last took a UID space (the sync's
 * re-key after a UIDVALIDITY change, or the first UIDVALIDITY it stored). That
 * is what an operation with no recorded space is checked against: its UIDs
 * still mean what they meant only if the folder took no new space at or after
 * it was queued. NULL (every folder on upgrade) = none since this version.
 */
export const pendingOperationIdentity: Migration = {
  version: 107,
  name: 'pending_operation_identity',
  up: (db) => {
    addColumnIfMissing(db, 'pending_operations', 'uid_validity', 'INTEGER DEFAULT NULL');
    addColumnIfMissing(db, 'pending_operations', 'message_id', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'folders', 'rekeyed_at', 'INTEGER DEFAULT NULL');
  },
  // As v106: clear rather than DROP COLUMN. NULL is exactly what an older build
  // writes, and what the queue treats as "identity not recorded" / "no re-key
  // recorded".
  down: (db) => {
    db.exec('UPDATE pending_operations SET uid_validity = NULL, message_id = NULL WHERE uid_validity IS NOT NULL OR message_id IS NOT NULL;');
    db.exec('UPDATE folders SET rekeyed_at = NULL WHERE rekeyed_at IS NOT NULL;');
  },
};

/**
 * v108: what an Outbox row says about its failure, in this version's words.
 *
 * Up to 1.5.3 a failed send kept the SMTP client's or the server's own text on
 * its pending_sends row ("550 5.1.1 <bob@…>: no such user", a connection error
 * naming the host, an IMAP reply about the Sent copy) and the Outbox showed it
 * as is. From 1.5.4 a row only ever holds a sentence our code wrote (CASA
 * 6.2.1), but a row that failed before the upgrade kept its old text until it
 * was retried or discarded. Each such text becomes the sentence for its row's
 * state, as the send queue words it today:
 *  - SMTP took the message and only its copy in Sent is owed (the v55
 *    markers, or the 'append_pending' status the same write sets):
 *    SENT_COPY_PENDING_MESSAGE. First, so a delivered message never reads as
 *    failed.
 *  - given up on ('failed', waiting for the user's Retry):
 *    SEND_NOT_SENT_MESSAGE, which promises no retry.
 *  - anything else is still waiting for its next attempt:
 *    SEND_ATTEMPT_FAILED_MESSAGE.
 * A row with no error (NULL or empty) is left as it is, and so is a row that
 * already says its sentence. Nothing else on the row moves (status, retries,
 * times, payload). The IMAP queue's rows (pending_operations) are not touched:
 * the window is told a fixed sentence for them at read time (failedActionText
 * in the desktop's queue-handlers), and the queue still uses what they hold.
 */
export const outboxErrorText: Migration = {
  version: 108,
  name: 'outbox_error_text',
  up: (db) => {
    const columns = new Set(
      (db.prepare('PRAGMA main.table_info(pending_sends)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    // No outbox in this database (one the chain did not build): nothing to reword.
    if (!columns.has('last_error')) return;
    // Read off the columns present, so a table without the v55 markers is still
    // reworded by its status instead of stopping the chain on "no such column".
    const delivered = ["status = 'append_pending'", ...['smtp_accepted', 'sent_append_pending']
      .filter((column) => columns.has(column))
      .map((column) => `COALESCE(${column}, 0) = 1`)].join(' OR ');
    const sentence = `CASE WHEN ${delivered} THEN @copyPending WHEN status = 'failed' THEN @notSent ELSE @willRetry END`;
    const { changes } = db.prepare(`
      UPDATE main.pending_sends SET last_error = ${sentence}
       WHERE last_error IS NOT NULL AND last_error <> '' AND last_error <> ${sentence}
    `).run({ copyPending: SENT_COPY_PENDING_MESSAGE, notSent: SEND_NOT_SENT_MESSAGE, willRetry: SEND_ATTEMPT_FAILED_MESSAGE });
    // The count only: the text it replaced is what must not be written anywhere.
    if (changes > 0) logger.info(`Outbox error text (v108): ${changes} row(s) reworded`);
  },
  // Nothing to undo: the old text is gone on purpose, and an older build shows
  // the fixed sentence as it would any other error text.
  down: () => {},
};

/**
 * v109: two facts about a message that had no column.
 *
 * `body_empty`: the message was read and has no text (a scan, a photo, a bare
 * invitation). Until now that looked the same as a body not downloaded yet, so
 * the reader could only show the message's source or a "could not load" text.
 * `auto_reply`: a program sent it (a vacation notice, a bounce). Set when mail
 * arrives; NULL on everything already here, because the headers it is read from
 * were not kept and "not known" must not read as "a person wrote it".
 *
 * Only the columns: stored bodies that are really the message source are found
 * by the background body check (`body-reheal-scheduler.ts`), because looking
 * for them here would read every body in the mailbox before the window opens.
 */
export const emailEmptyBodyAndAutoReply: Migration = {
  version: 109,
  name: 'email_empty_body_and_auto_reply',
  up: (db) => {
    addColumnIfMissing(db, 'emails', 'body_empty', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'emails', 'auto_reply', 'INTEGER');
    // Mail already here was stored by the old rules: have the background check
    // look at it once more (stored-body-recheck.ts). A second run keeps how far it got.
    db.exec(`INSERT INTO email_body_metrics_state(key, value)
             SELECT recheck.key, '' FROM (SELECT 'source_bodies_recheck' AS key UNION ALL SELECT 'inline_files_recheck') AS recheck
              WHERE EXISTS (SELECT 1 FROM emails)
             ON CONFLICT(key) DO NOTHING`);
  },
  // Cleared, not dropped: DROP COLUMN rewrites every row of the mailbox, and an
  // older build never reads either column.
  down: (db) => {
    db.exec('UPDATE emails SET body_empty = 0, auto_reply = NULL WHERE body_empty <> 0 OR auto_reply IS NOT NULL');
    db.exec("DELETE FROM email_body_metrics_state WHERE key IN ('source_bodies_recheck', 'inline_files_recheck')");
  },
};

/**
 * v110: what the app alone knows about mail that left a folder, kept for a week
 * by Message-ID, so that mail moved in another mail program gets its labels,
 * snooze and AI marks back instead of arriving as new (`departed-mail.ts`).
 */
export const departedMailState: Migration = {
  version: 110,
  name: 'departed_mail_state',
  up: (db) => createDepartedMailTable(db),
  down: (db) => {
    db.exec(`DROP TABLE IF EXISTS ${DEPARTED_MAIL_TABLE}`);
  },
};

/**
 * v111: read the mail of all contacts for phone numbers once more.
 *
 * A Scan that ran before a message's text was downloaded noted "read, nothing
 * found", and the contact was skipped until they wrote again. The mark is now
 * only set when every text was there ({@link clearPhoneMiningWatermarks} says
 * what it is). And what a contact's mail says about the people it quotes was
 * not kept, so the next Scan, which skips that mail, took their numbers away
 * again. It is kept now, but only from mail that is read with this version.
 *
 * And `trashed_spam`: which messages in Trash came there from Spam. In Trash
 * nothing else says so, and their senders must not become contacts by it.
 */
export const remineQuotedNumbers: Migration = {
  version: 111,
  name: 'remine_quoted_numbers',
  up: (db) => {
    clearPhoneMiningWatermarks(db, 'v111');
    db.exec('CREATE TABLE IF NOT EXISTS trashed_spam (message_id TEXT PRIMARY KEY) WITHOUT ROWID');
  },
  // The mark only says when we last looked (see v78).
  down: (db) => { db.exec('DROP TABLE IF EXISTS trashed_spam'); },
};

export function createMigrationManager(
  db: Database.Database,
  context: MigrationContext = {},
): MigrationManager {
  const manager = new MigrationManager(db, context);
  manager.register(initialTagsSchema);
  manager.register(chatExtractionTracking);
  manager.register(pendingOperationsUpgrade);
  manager.register(fts5SearchIndex);
  manager.register(emailAgentSchema);
  manager.register(contactClassification);
  manager.register(behaviorIntelligence);
  manager.register(pipelineStatusTracking);
  manager.register(contactKnowledgeBase);
  manager.register(financeCategory);
  manager.register(agentAutoDraft);
  manager.register(removeWaitingReplyCategory);
  manager.register(promotionsCategory);
  manager.register(userCategorizationRules);
  manager.register(agentPromptTemplates);
  manager.register(contactEnrichment);
  manager.register(aiParseFailureCount);
  manager.register(senderSignatureMarker);
  manager.register(contactRoleReclassification);
  manager.register(requeueNeedsResponseForDrafting);
  manager.register(requeueNeedsResponseForDraftingV2);
  manager.register(inReplyToIndex);
  manager.register(attachmentSizes);
  manager.register(clearBogusAttachmentNames);
  manager.register(refetchGenericAttachmentNames);
  manager.register(outboxQueue);
  manager.register(pendingOperationsDeadLetter);
  manager.register(filterRules);
  manager.register(labels);
  manager.register(calendarIcs);
  manager.register(calendarAdded);
  manager.register(sentAppendDurability);
  manager.register(folderCondstoreColumns);
  manager.register(ftsUpdateTriggerGate);
  manager.register(contactPhonesMinedWatermark);
  manager.register(folderBackfillColumns);
  manager.register(emailLabelStatus);
  manager.register(pendingOperationFailureDetail);
  manager.register(reconcileLabelDrift);
  manager.register(contactAvatarConfirmation);
  manager.register(readModelFoundation);
  manager.register(readModelDirtyQueue);
  manager.register(userLabelServerSync);
  manager.register(imageAllowedSenders);
  manager.register(folderSyncPolicy);
  manager.register(aiAgentFailureCount);
  manager.register(emailThreadKeys);
  manager.register(emailsFromAddressLowerIndex);
  manager.register(emailBodyLengthColumns);
  manager.register(emailBodiesSideTable);
  manager.register(inlineImageBlobTable);
  manager.register(inlineImageSizeIndex);
  manager.register(emailAiCategories);
  manager.register(unifiedContactDirectory);
  manager.register(remineContactPhones);
  manager.register(machineMailboxNames);
  manager.register(remineContactPhonesAfterLabelFix);
  manager.register(restoreLostContactDirectory);
  manager.register(flagViewThreadIndexes);
  manager.register(allMailThreadIndexes);
  manager.register(ftsRowidAlignment);
  manager.register(linkDomainRules);
  manager.register(emailSpamColumns);
  manager.register(emailReputationColumns);
  manager.register(emailSpamVerdictColumns);
  manager.register(headerStageBacklogIndexes);
  manager.register(emailSpamVerdictColumnsRepair);
  manager.register(emailTagsJoinTable);
  manager.register(pendingSendsScheduledAt);
  manager.register(emailUnsubscribeColumns);
  manager.register(followUps);
  manager.register(trustedSenders);
  manager.register(inReplyToSelfRepair);
  manager.register(firstEmailSplits);
  manager.register(retireConversationExtractions);
  manager.register(socialCategory);
  manager.register(emailPgpStatus);
  manager.register(authResultsReverify);
  manager.register(serverCategoryAuthority);
  manager.register(gmailPromotionsOnly);
  manager.register(businessConversationCategories);
  manager.register(durableSenderBehavior);
  manager.register(emailAiActions);
  manager.register(pendingOperationIdentity);
  manager.register(outboxErrorText);
  manager.register(emailEmptyBodyAndAutoReply);
  manager.register(departedMailState);
  manager.register(remineQuotedNumbers);
  return manager;
}
