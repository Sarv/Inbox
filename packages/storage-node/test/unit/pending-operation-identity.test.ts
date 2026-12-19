import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { MigrationManager, pendingOperationIdentity } from '../../src/migrations';
import { newMigratedDb, openTestDb } from '../../src/test-support/test-db';

// v107 adds pending_operations.uid_validity and .message_id: the UID space each
// queued IMAP operation was read in and the message it is for, so a replay after
// a server-side UIDVALIDITY reset can tell that its UIDs now name other messages
// and find the right one again. What must hold on upgrade:
//   - the user's queued actions survive untouched (payload, status, retries);
//   - rows queued by the previous version read back as NULL ("not recorded"),
//     never stamped with today's folder value — nothing on disk says which UID
//     space they were queued in, and a guess would replay them by bare UID;
//   - re-running and rolling back are safe (an interrupted upgrade retries).
// And folders.rekeyed_at: when a folder last took a UID space. Every folder
// reads NULL on upgrade ("no re-key since"), which is what lets the previous
// version's queued actions still run by UID when nothing changed since.

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

/** A v106-era database with the user's queued actions in it. */
function v106Db(): Database.Database {
  const db = openTestDb();
  databases.push(db);
  db.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
    INSERT INTO schema_version VALUES (106);
    CREATE TABLE folders (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, uid_validity INTEGER);
    INSERT INTO folders VALUES ('f-inbox', 'INBOX', 555);
    CREATE TABLE pending_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL, folder_path TEXT NOT NULL, uid INTEGER NOT NULL, data TEXT,
      status TEXT NOT NULL DEFAULT 'pending', retry_count INTEGER DEFAULT 0, last_error TEXT,
      attempted_command TEXT, server_response TEXT, next_retry_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE UNIQUE INDEX idx_pending_ops_unique ON pending_operations(type, folder_path, uid);
    INSERT INTO pending_operations (type, folder_path, uid, data, status, retry_count, created_at) VALUES
      ('archive', 'INBOX', 12, NULL, 'pending', 1, 1000),
      ('move', 'INBOX', 13, '{"destPath":"Work"}', 'executing', 0, 1001),
      ('delete', 'INBOX', 14, NULL, 'failed', 3, 1002);
  `);
  return db;
}

const manager = (db: Database.Database): MigrationManager => {
  const m = new MigrationManager(db);
  m.register(pendingOperationIdentity);
  return m;
};

const opRows = (db: Database.Database) =>
  db.prepare('SELECT type, folder_path, uid, data, status, retry_count, created_at, uid_validity, message_id FROM pending_operations ORDER BY uid').all();

describe('v107 pending_operations.uid_validity / message_id', () => {
  // Regression: a migration that rewrote or dropped queued rows would silently
  // lose actions the user took offline before updating.
  it('adds the columns on a populated database and leaves every queued action as it was, with no identity', () => {
    const db = v106Db();

    manager(db).migrate();

    expect(manager(db).getCurrentVersion()).toBe(107);
    expect(opRows(db)).toEqual([
      { type: 'archive', folder_path: 'INBOX', uid: 12, data: null, status: 'pending', retry_count: 1, created_at: 1000, uid_validity: null, message_id: null },
      { type: 'move', folder_path: 'INBOX', uid: 13, data: '{"destPath":"Work"}', status: 'executing', retry_count: 0, created_at: 1001, uid_validity: null, message_id: null },
      { type: 'delete', folder_path: 'INBOX', uid: 14, data: null, status: 'failed', retry_count: 3, created_at: 1002, uid_validity: null, message_id: null },
    ]);
    // The upgrade path can now write the columns.
    db.prepare("INSERT INTO pending_operations (type, folder_path, uid, uid_validity, message_id) VALUES ('markRead', 'INBOX', 15, 555, '<m@x>')").run();
    expect(db.prepare('SELECT uid_validity, message_id FROM pending_operations WHERE uid = 15').get()).toEqual({ uid_validity: 555, message_id: '<m@x>' });
    // Folders keep their space and read "no re-key since".
    expect(db.prepare('SELECT uid_validity, rekeyed_at FROM folders').all()).toEqual([{ uid_validity: 555, rekeyed_at: null }]);
    db.prepare("UPDATE folders SET rekeyed_at = 1700000000 WHERE id = 'f-inbox'").run();
    expect((db.prepare('SELECT rekeyed_at FROM folders').get() as { rekeyed_at: number }).rekeyed_at).toBe(1700000000);
  });

  // Regression: a crash after the ALTER but before schema_version was stamped
  // re-runs the step on the next launch; it must not fail on the column it added.
  it('re-running the step over a database that already has the column changes nothing', () => {
    const db = v106Db();
    manager(db).migrate();
    db.prepare("UPDATE pending_operations SET uid_validity = 555 WHERE uid = 12").run();
    db.prepare('UPDATE folders SET rekeyed_at = 1700000000').run();

    expect(() => pendingOperationIdentity.up(db, {})).not.toThrow();
    expect((db.prepare('SELECT uid_validity FROM pending_operations WHERE uid = 12').get() as { uid_validity: number }).uid_validity).toBe(555);
    expect((db.prepare('SELECT rekeyed_at FROM folders').get() as { rekeyed_at: number }).rekeyed_at).toBe(1700000000);
  });

  // Rolling back leaves what an older build writes: no recorded space, which the
  // queue treats as "re-resolve by Message-ID", never as a match.
  it('rolls back to "not recorded" and re-applies cleanly', () => {
    const db = v106Db();
    manager(db).migrate();
    db.prepare("UPDATE pending_operations SET uid_validity = 555, message_id = '<m@x>'").run();
    db.prepare('UPDATE folders SET rekeyed_at = 1700000000').run();

    manager(db).rollback(106);
    expect(manager(db).getCurrentVersion()).toBe(106);
    expect((opRows(db) as Array<{ uid_validity: number | null; message_id: string | null }>).map((r) => [r.uid_validity, r.message_id]))
      .toEqual([[null, null], [null, null], [null, null]]);
    expect(db.prepare('SELECT uid_validity, rekeyed_at FROM folders').all()).toEqual([{ uid_validity: 555, rekeyed_at: null }]);

    manager(db).migrate();
    expect(manager(db).getCurrentVersion()).toBe(107);
  });

  // schema.sql and the chain are two definitions of one table: a fresh install
  // must have the column too, or every queued action fails to persist.
  it('a fresh install has the columns', () => {
    const db = newMigratedDb();
    databases.push(db);
    const cols = (db.prepare('PRAGMA table_info(pending_operations)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('uid_validity');
    expect(cols).toContain('message_id');
    const folderCols = (db.prepare('PRAGMA table_info(folders)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(folderCols).toContain('rekeyed_at');
  });
});
