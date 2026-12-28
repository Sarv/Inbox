/**
 * Looking at a database file from outside, and moving one out of the way.
 *
 * Both recoveries (the core database, core-db-recovery.ts, and a mailbox,
 * mailbox-recovery.ts) ask the same two questions of a file the app could not
 * open: is it damaged, or is it only that this key does not open it? The answers
 * lead to opposite actions, and "could not find out" is a third one that leads to
 * none. Nothing here deletes, and the probe opens a file read-only.
 */
import { closeSync, existsSync, fsyncSync, openSync, renameSync, statSync } from 'fs';

import { applyDbKey, isDatabaseDamage, isDbHeaderBroken, isExistingPlaintextDb, provesKey } from '@sarvinbox/storage-node/db-encryption';
import Database from 'better-sqlite3';

/**
 * - `absent`: there is no file.
 * - `empty`: a file of no bytes. SQLite opens it as a new, empty database, so it
 *   must never be taken for one that held nothing.
 * - `ok`: opened with the key and read (and checked, when asked).
 * - `damaged`: the key opens it, or its unencrypted header is broken: the file is
 *   at fault, whatever the key.
 * - `not-with-this-key`: SQLite says "not a database". A wrong key and a damaged
 *   first page look the same from here; the caller needs another proof.
 * - `unavailable`: locked, refused, or a disk error. Says nothing about the file.
 */
export type DatabaseState = 'absent' | 'empty' | 'ok' | 'damaged' | 'not-with-this-key' | 'unavailable';

/** Which of these a failed open or read was. Never `ok`, `absent` or `empty`. */
export function stateOfFailure(error: unknown, path: string): Exclude<DatabaseState, 'ok' | 'absent' | 'empty'> {
  if (!isDatabaseDamage(error)) return 'unavailable';
  return provesKey(error) || isDbHeaderBroken(path) ? 'damaged' : 'not-with-this-key';
}

export interface ProbeOptions {
  /** Read every page (`PRAGMA quick_check`): about 0.1 s for 50 MB. */
  check?: boolean;
  /** Read something from the open database; what it throws counts as a failed read. */
  read?: (db: Database.Database) => void;
}

/** Look at the database at `path` through its own read-only connection. Never throws. */
export function probeDatabase(path: string, key: string, { check = false, read }: ProbeOptions = {}): DatabaseState {
  try {
    const file = statSync(path);
    if (!file.isFile()) return 'unavailable';
    if (file.size === 0) return 'empty';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unavailable';
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    // A mailbox from before encryption is a plain database until its next open.
    if (!isExistingPlaintextDb(path)) applyDbKey(db, key);
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    if (check && db.pragma('quick_check(1)', { simple: true }) !== 'ok') return 'damaged';
    read?.(db);
    return 'ok';
  } catch (error) {
    return stateOfFailure(error, path);
  } finally {
    db?.close();
  }
}

/** Force a file's bytes to the disk, so that a rename over the old one never leaves half of it. */
export function flushFile(path: string): void {
  const file = openSync(path, 'r+');
  try { fsyncSync(file); } finally { closeSync(file); }
}

const stamp = (now: Date): string => now.toISOString().slice(0, 19).replace(/[:T]/g, '-');

/** The name a damaged database gets beside its old one: `<file>.damaged-2026-12-24-09-30-00`. */
export function asideName(path: string, now = new Date()): string {
  const base = `${path}.damaged-${stamp(now)}`;
  let name = base;
  for (let n = 2; existsSync(name); n += 1) name = `${base}-${n}`;
  return name;
}

/**
 * Move a database out of the way under `target`. Never deletes, and never leaves
 * the write-ahead log behind under the old name: SQLite would replay it into
 * whatever is put there next. So the log goes first, and comes back when the file
 * itself cannot be moved. THROWS, with everything where it was, when the move is refused.
 */
export function setDatabaseAside(path: string, target: string): void {
  const moved: string[] = [];
  const move = (suffix: string): void => {
    try {
      renameSync(path + suffix, target + suffix);
      moved.push(suffix);
    } catch (error) {
      if (suffix && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  };
  try {
    for (const suffix of ['-wal', '-shm', '']) move(suffix);
  } catch (error) {
    for (const suffix of moved) {
      try { renameSync(target + suffix, path + suffix); } catch { /* it is kept, under the new name */ }
    }
    throw error;
  }
}
