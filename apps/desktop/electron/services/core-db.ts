/**
 * Core app DB (`sarvinbox-core.db`) — the single, durable, encrypted store the
 * MAIN process owns for ALL app-level state that used to be scattered across
 * renderer localStorage and a handful of JSON files:
 *
 *   - account_registry   configured mail accounts (non-secret config)      [accounts-registry.ts]
 *   - app_settings        global settings mirror (signatures, prefs, …)
 *   - registry_meta       small internal key/values (active/primary id, flags)
 *   - core_blobs          opaque encrypted BLOBs (OAuth tokens, credential
 *                         vault, last-good IMAP config, pipeline state) — each
 *                         stored EXACTLY as its owning store already serialized
 *                         it (safeStorage ENC1:/PLAIN1:), so the encryption model
 *                         is unchanged; only the container moved from a file to
 *                         a DB row (defense-in-depth: the DB is also encrypted).
 *
 * This module is DEPENDENCY-FREE (imports nothing from the other stores) so it
 * can be the shared foundation every store builds on without import cycles.
 *
 * Irreducible companion file: `db-key.bin` — the database key (ChaCha20-Poly1305
 * passphrase, see db-key-store.ts) that unlocks THIS DB. It can't live inside the DB it encrypts, so it stays a separate file
 * (itself safeStorage-encrypted). Losing `db-key.bin` makes every DB unreadable;
 * losing `core.db` loses accounts/settings/secrets but NOT the per-account mail
 * DBs (those are re-adopted on re-add via the deterministic id hash).
 */
import { copyFileSync, existsSync, renameSync, rmSync } from 'fs';
import { join } from 'path';

import { createLogger, errorDiagnostic } from '@sarvinbox/core';
import { applyDbKey } from '@sarvinbox/storage-node/db-encryption';
import Database from 'better-sqlite3';
import { app } from 'electron';

import { logPath } from '../utils/log-path';

import { flushFile, probeDatabase } from './database-files';
import { getDbEncryptionKey } from './db-key-store';

const logger = createLogger('core-db');

export const CORE_DB_FILE = 'sarvinbox-core.db';
/** The latest checked copy of the core DB, and an earlier one. */
export const CORE_DB_BACKUP_FILE = `${CORE_DB_FILE}.bak`;
export const CORE_DB_OLDER_BACKUP_FILE = `${CORE_DB_BACKUP_FILE}.old`;

let db: Database.Database | null = null;

/** Lazily open + initialize the core DB (encrypted with the shared DB key). */
export function getCoreDb(): Database.Database {
  if (db) return db;
  const dbPath = join(app.getPath('userData'), CORE_DB_FILE);
  const handle = new Database(dbPath);
  try {
    prepareCoreDb(handle);
  } catch (error) {
    // Not left open: Windows refuses to move or replace a file that is.
    handle.close();
    throw error;
  }
  db = handle;
  logger.info('[CoreDB] opened', logPath(dbPath));
  return db;
}

/** Let go of the file, so that it can be moved. The next read opens it again. */
export function closeCoreDb(): void {
  if (backupDue) clearTimeout(backupDue);
  backupDue = null;
  db?.close();
  db = null;
}

function prepareCoreDb(handle: Database.Database): void {
  // Encrypt at rest with the same key and settings the per-account DBs use. This
  // file is new in this version, so there is never a legacy-plaintext DB to rekey;
  // the key goes on before any other pragma.
  const key = getDbEncryptionKey();
  if (key) applyDbKey(handle, key);
  handle.pragma('journal_mode = WAL');
  handle.exec(`
    CREATE TABLE IF NOT EXISTS account_registry (
      id               TEXT PRIMARY KEY,
      email            TEXT NOT NULL,
      name             TEXT,
      imap_config      TEXT,
      smtp_config      TEXT,
      smtp_configured  INTEGER NOT NULL DEFAULT 0,
      auth_method      TEXT,
      oauth_provider   TEXT,
      color            TEXT,
      include_in_unified INTEGER NOT NULL DEFAULT 1,
      background_sync    INTEGER NOT NULL DEFAULT 1,
      notify             INTEGER NOT NULL DEFAULT 1,
      created_at       INTEGER,
      updated_at       INTEGER
    );
    CREATE TABLE IF NOT EXISTS registry_meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS core_blobs (
      key        TEXT PRIMARY KEY,
      data       BLOB,
      updated_at INTEGER
    );
  `);
}

/** True once the core DB file exists on disk. */
export function coreDbExists(): boolean {
  return existsSync(join(app.getPath('userData'), CORE_DB_FILE));
}

/** The older copy stays this long once it is there, however often the app is started after some trouble. */
const OLDER_BACKUP_KEPT_MS = 24 * 60 * 60 * 1000;
/** When it was put there. Not the file's own date, which is that of the copy: days ago when the app ran for days. */
const OLDER_BACKUP_SINCE_KEY = 'older_core_backup_since';
/** Set when an account was removed and the copies that still name it could not be renewed. */
const DROP_OLDER_BACKUP_KEY = 'drop_older_core_backup';

/**
 * Keep a checked copy of the core DB beside it (`.bak`), and an earlier one
 * (`.bak.old`), for core-db-recovery.ts to offer when the core DB cannot be read.
 *
 * Never a copy of a file that is not whole: it is skipped when the write-ahead log
 * could not be folded in (the copy would miss what is only there), and the copy
 * itself is read through before it takes the place of the last good one. True when
 * a new copy was made. Never throws.
 *
 * `forgetOlder`: an account was removed, so no copy may bring it back. The older
 * copy goes with the renewed one, now or as soon as one can be made.
 */
export function backupCoreDb({ forgetOlder = false }: { forgetOlder?: boolean } = {}): boolean {
  try {
    return coreDbExists() && copyCoreDb(forgetOlder);
  } catch (e) {
    logger.warn('[CoreDB] backup failed; the last good one is kept:', errorDiagnostic(e));
    return false;
  }
}

/** Long enough for all that one step of the user stores: a password, then the settings it is for. */
const BACKUP_SOON_MS = 1_000;
let backupDue: ReturnType<typeof setTimeout> | null = null;

/**
 * `backupCoreDb`, once what is being stored now is all there. An account is stored
 * in several steps, and a copy made between two of them brings back an account
 * without its password, or one that cannot send.
 */
export function backupCoreDbSoon(): void {
  if (backupDue) clearTimeout(backupDue);
  backupDue = setTimeout(() => {
    backupDue = null;
    backupCoreDb();
  }, BACKUP_SOON_MS);
}

function copyCoreDb(forgetOlder: boolean): boolean {
  const live = join(app.getPath('userData'), CORE_DB_FILE);
  const latest = join(app.getPath('userData'), CORE_DB_BACKUP_FILE);
  const older = join(app.getPath('userData'), CORE_DB_OLDER_BACKUP_FILE);
  const fresh = `${latest}.new`;
  const clearFresh = (): void => { for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(fresh + suffix, { force: true }); };

  if (forgetOlder) writeMeta(DROP_OLDER_BACKUP_KEY, '1');
  const dropOlder = readMeta(DROP_OLDER_BACKUP_KEY) === '1';
  const [folded] = getCoreDb().pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
  if (folded?.busy !== 0) {
    logger.warn('[CoreDB] backup skipped: the latest changes could not be written into the file');
    return false;
  }
  clearFresh(); // left by a backup that was cut off
  try {
    copyFileSync(live, fresh);
    const key = getDbEncryptionKey();
    const copy = new Database(fresh);
    try {
      applyDbKey(copy, key);
      // One file that opens with nothing beside it.
      copy.pragma('journal_mode = DELETE');
    } finally {
      copy.close();
    }
    const state = probeDatabase(fresh, key, { check: true });
    if (state !== 'ok') {
      logger.warn(`[CoreDB] backup skipped: the copy could not be read back (${state}); the last good one is kept`);
      return false;
    }
    flushFile(fresh);
    if (dropOlder) rmSync(older, { force: true });
    const renewOlder = !dropOlder && existsSync(latest)
      && (!existsSync(older) || (listsAccounts(latest, key) && (olderIsDue() || !listsAccounts(older, key))));
    if (renewOlder) renameSync(latest, older);
    renameSync(fresh, latest);
    if (renewOlder) writeMeta(OLDER_BACKUP_SINCE_KEY, String(Date.now()));
  } finally {
    clearFresh();
  }
  if (dropOlder) writeMeta(DROP_OLDER_BACKUP_KEY, null);
  return true;
}

/** Whether the older copy has been there long enough. Also when nothing says how long, or a clock that was wrong does. */
function olderIsDue(): boolean {
  const since = Number(readMeta(OLDER_BACKUP_SINCE_KEY));
  return !(Math.abs(Date.now() - since) < OLDER_BACKUP_KEPT_MS);
}

/** Whether a copy names an account. One that names none, or cannot be read, never replaces an older one that may. */
function listsAccounts(path: string, key: string): boolean {
  let accounts = false;
  probeDatabase(path, key, { read: (copy) => { accounts = copy.prepare('SELECT 1 FROM account_registry LIMIT 1').get() !== undefined; } });
  return accounts;
}

// ===== registry_meta (small internal key/values) ===========================

/**
 * One internal value, or null when none is stored. THROWS when the store cannot
 * be read, where `getMeta` answers null: for a reader that decides where data
 * lives or what to move (an account-id change reads the primary pointer).
 */
export function readMeta(key: string): string | null {
  const row = getCoreDb().prepare('SELECT value FROM registry_meta WHERE key = ?').get(key) as any;
  return row?.value ?? null;
}

export function getMeta(key: string): string | null {
  try {
    return readMeta(key);
  } catch {
    return null;
  }
}

/**
 * Store (or, for null, delete) one internal value. THROWS when the store cannot
 * be written, which `setMeta` only logs: a writer whose caller is told the value
 * was saved (the window's active-account pointer) writes with this.
 */
export function writeMeta(key: string, value: string | null): void {
  if (!key) throw new Error('A stored value needs a key');
  if (value == null) {
    getCoreDb().prepare('DELETE FROM registry_meta WHERE key = ?').run(key);
    return;
  }
  getCoreDb()
    .prepare('INSERT INTO registry_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

export function setMeta(key: string, value: string | null): void {
  try {
    writeMeta(key, value);
  } catch (e) {
    logger.error('[CoreDB] setMeta failed:', key, errorDiagnostic(e));
  }
}

// ===== One-time migration flags ============================================

export function isMigrationDone(flag: string): boolean {
  return getMeta(flag) === '1';
}

export function markMigrationDone(flag: string): void {
  setMeta(flag, '1');
}

// ===== Global app settings (durable mirror of localStorage) =================
// Stores the raw localStorage VALUE (a JSON string) verbatim under its
// localStorage key, so the renderer restores it byte-for-byte on boot.

export function getAllAppSettings(): Record<string, string> {
  try {
    const rows = getCoreDb().prepare('SELECT key, value FROM app_settings').all() as Array<{ key: string; value: string | null }>;
    const out: Record<string, string> = {};
    for (const r of rows) if (r.value != null) out[r.key] = r.value;
    return out;
  } catch (e) {
    logger.error('[CoreDB] getAllAppSettings failed:', e);
    return {};
  }
}

/**
 * One setting's stored value — null when it was never written — and a THROW
 * when the store cannot be read. `getAllAppSettings` answers `{}` for both,
 * which is right for the boot restore and wrong for a caller whose default is
 * "ask a third party": an unreadable store and an empty one are the same value
 * and opposite facts, so a reader deciding what may leave the machine uses this.
 */
export function readAppSetting(key: string): string | null {
  const row = getCoreDb().prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string | null }
    | undefined;
  return row?.value ?? null;
}

/**
 * Store one setting, or delete it for null. THROWS when the store cannot be
 * written (or the key is empty), which `setAppSetting` / `deleteAppSetting` only
 * log: the window's settings mirror (appSettings:set / appSettings:delete) is
 * answered with this, so a failed write is reported, not believed.
 */
export function writeAppSetting(key: string, value: string | null): void {
  if (!key) throw new Error('A setting needs a key');
  if (value == null) {
    getCoreDb().prepare('DELETE FROM app_settings WHERE key = ?').run(key);
    return;
  }
  getCoreDb()
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, Date.now());
}

export function setAppSetting(key: string, value: string): void {
  if (!key) return;
  try {
    writeAppSetting(key, value);
  } catch (e) {
    logger.error('[CoreDB] setAppSetting failed:', key, errorDiagnostic(e));
  }
}

export function deleteAppSetting(key: string): void {
  if (!key) return;
  try {
    writeAppSetting(key, null);
  } catch (e) {
    logger.error('[CoreDB] deleteAppSetting failed:', key, errorDiagnostic(e));
  }
}

// ===== Opaque encrypted BLOBs ==============================================
// Each store hands us the SAME serialized buffer it used to write to its file
// (safeStorage ENC1:/PLAIN1:). We just persist it as a DB row. The store owns
// (de)serialization + the encryption; core-db is only the container.

/**
 * A blob, or null when there is none. THROWS when the store cannot be read,
 * which `getBlob` reports as "no blob". An unreadable store and an empty one are
 * the same value and opposite facts, so a store whose readers decide what is
 * gone (or what to overwrite) reads with this.
 */
export function readBlob(key: string): Buffer | null {
  const row = getCoreDb().prepare('SELECT data FROM core_blobs WHERE key = ?').get(key) as any;
  const data = row?.data;
  if (data == null) return null;
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

export function getBlob(key: string): Buffer | null {
  try {
    return readBlob(key);
  } catch (e) {
    logger.error('[CoreDB] getBlob failed:', key, e);
    return null;
  }
}

/**
 * Store a blob. THROWS when the store cannot be written, which `setBlob` only
 * logs. A writer that tells the user something was saved (an approved
 * certificate) writes with this, so a failed write is reported, not believed.
 */
export function writeBlob(key: string, data: Buffer): void {
  if (!key) throw new Error('A blob needs a key');
  getCoreDb()
    .prepare(
      `INSERT INTO core_blobs (key, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    )
    .run(key, data, Date.now());
}

export function setBlob(key: string, data: Buffer): void {
  if (!key) return;
  try {
    writeBlob(key, data);
  } catch (e) {
    logger.error('[CoreDB] setBlob failed:', key, e);
  }
}

export function deleteBlob(key: string): void {
  if (!key) return;
  try {
    getCoreDb().prepare('DELETE FROM core_blobs WHERE key = ?').run(key);
  } catch (e) {
    logger.error('[CoreDB] deleteBlob failed:', key, e);
  }
}

export function hasBlob(key: string): boolean {
  try {
    return !!getCoreDb().prepare('SELECT 1 FROM core_blobs WHERE key = ?').get(key);
  } catch {
    return false;
  }
}
