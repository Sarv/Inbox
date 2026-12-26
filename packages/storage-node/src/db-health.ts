/**
 * Telling a DAMAGED database from every other reason a query can fail.
 *
 * SQLite says damage in two ways. `SQLITE_CORRUPT` means the first page was read
 * and decrypted, and something after it does not add up: the key is right and the
 * file is not. `SQLITE_NOTADB` means the first page made no sense, and for an
 * encrypted file that is the SAME answer a wrong key gives. So a caller may act on
 * `SQLITE_NOTADB` only once it has proved, some other way, that its key is the one
 * the file was written with ({@link provesKey}).
 *
 * Everything else (busy, disk full, an I/O error, a file that cannot be opened)
 * says nothing about the contents and must never be answered by moving a mailbox
 * out of the way.
 *
 * Imported by the desktop app through `@sarvinbox/storage-node/db-encryption`,
 * so like that module it depends on nothing but Node.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'fs';

import type Database from 'better-sqlite3';

function sqliteCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : '';
}

/**
 * Whether a failure says the FILE is damaged, or that its key is wrong
 * ({@link provesKey} tells the two apart).
 *
 * `SQLITE_CORRUPT_VTAB` is left out: it is the search index disagreeing with the
 * mail it was built from, in a file that is itself whole. The index is rebuilt
 * from the mail; losing the mail over it would be absurd.
 */
export function isDatabaseDamage(error: unknown): boolean {
  const code = sqliteCode(error);
  if (code === 'SQLITE_CORRUPT_VTAB') return false;
  return code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT' || code.startsWith('SQLITE_CORRUPT_');
}

/**
 * Whether the file could not be opened at all, or not for writing: its rights, a
 * folder that is gone, a disk that refuses. The contents may be whole. Busy is not
 * this: it passes by itself.
 */
export function isFileRefused(error: unknown): boolean {
  const code = sqliteCode(error);
  return code === 'SQLITE_PERM' || /^SQLITE_(CANTOPEN|READONLY)(_|$)/.test(code);
}

/** Whether this failure proves the key itself is right: the first page decrypted. */
export function provesKey(error: unknown): boolean {
  return isDatabaseDamage(error) && sqliteCode(error) !== 'SQLITE_NOTADB';
}

/**
 * The first bytes of a database file, or null when it cannot be read. For an
 * encrypted file bytes 0-15 are its random salt, written once: they name the file.
 */
export function readDbHeader(path: string, length = 32): Buffer | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0), 0o600);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buffer = Buffer.alloc(length);
      return buffer.subarray(0, readSync(fd, buffer, 0, length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Whether the first page is broken whatever the key is. SQLite3 Multiple Ciphers
 * leaves bytes 16-23 of an encrypted file readable (page size, format versions and
 * three constants), so a file where they are impossible was damaged. A header that
 * looks right proves nothing: a wrong key leaves it looking right too.
 *
 * False when the header cannot be read: not being able to look is not damage.
 */
export function isDbHeaderBroken(path: string): boolean {
  const header = readDbHeader(path);
  if (!header) return false;
  // A file that exists and holds less than a header. Zero bytes is a NEW database.
  if (header.length < 24) return header.length > 0;
  const pageSize = header.readUInt16BE(16);
  const powerOfTwo = pageSize === 1 || (pageSize >= 512 && (pageSize & (pageSize - 1)) === 0);
  const version = (value: number) => value === 1 || value === 2;
  return !(powerOfTwo && version(header[18]) && version(header[19])
    && header[21] === 64 && header[22] === 32 && header[23] === 32);
}

/**
 * Call `onDamage` the FIRST time a statement on this connection fails because the
 * file is damaged. The failure itself is passed on unchanged.
 *
 * Reads throughout the app answer a failure with an empty list, which is how a
 * damaged mailbox came to look like an empty one. This sits under all of them, so
 * none has to know. `onDamage` runs on a later tick: it may close the connection,
 * and must not do so under the statement that failed.
 */
export function watchForDamage(db: Database.Database, onDamage: (error: unknown) => void): void {
  let reported = false;
  const guard = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      if (!reported && isDatabaseDamage(error)) {
        reported = true;
        setImmediate(() => onDamage(error));
      }
      throw error;
    }
  };
  type Call = (...args: unknown[]) => unknown;
  const prepare = db.prepare.bind(db) as unknown as (sql: string) => Record<string, Call>;
  const guarded = db as unknown as { prepare: (sql: string) => unknown; exec: (sql: string) => unknown };
  guarded.prepare = (sql) => {
    const statement = guard(() => prepare(sql));
    for (const name of ['run', 'get', 'all'] as const) {
      const call = statement[name].bind(statement);
      statement[name] = (...args) => guard(() => call(...args));
    }
    const iterate = statement.iterate.bind(statement);
    statement.iterate = (...args) => {
      const rows = guard(() => iterate(...args)) as IterableIterator<unknown>;
      const next = rows.next.bind(rows);
      rows.next = () => guard(next);
      return rows;
    };
    return statement;
  };
  const exec = db.exec.bind(db);
  guarded.exec = (sql) => guard(() => exec(sql));
}
