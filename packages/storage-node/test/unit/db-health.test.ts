import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { applyDbKey } from '../../src/db-encryption';
import { isDatabaseDamage, isDbHeaderBroken, isFileRefused, provesKey, readDbHeader, watchForDamage } from '../../src/db-health';
import { openTestDb } from '../../src/test-support/test-db';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(1_200) });

// What breaks if this file fails: a mailbox that is damaged looks like one that is
// merely locked (nobody is told), or one that is merely locked, or opened with the
// wrong key, looks damaged (the user is offered to replace a mailbox that is fine).
// Real files, because which code SQLite answers with IS the question.

const KEY = 'a'.repeat(64);
const PAGE = 4096;
let dir: string;
let path: string;
const open: Database.Database[] = [];

function openKeyed(key = KEY, file = path): Database.Database {
  const db = openTestDb(file);
  open.push(db);
  applyDbKey(db, key);
  return db;
}

/** The error a read of `path` fails with, or null when it can be read. */
function readFailure(key = KEY): unknown {
  const db = openKeyed(key);
  try {
    db.prepare('SELECT COUNT(*) FROM t WHERE v LIKE ?').get('%x%');
    return null;
  } catch (error) {
    return error;
  } finally {
    db.close();
  }
}

/** Overwrite the bytes at `at` with ones that were never written there. */
function damage(at: number, length = 64): void {
  const bytes = readFileSync(path);
  bytes.fill(0x5a, at, at + length);
  writeFileSync(path, bytes);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'db-health-'));
  path = join(dir, 'mail.db');
  const db = openKeyed();
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
  for (let i = 0; i < 400; i += 1) insert.run('x'.repeat(200));
  db.close();
});

afterEach(() => {
  for (const db of open.splice(0)) if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('isDatabaseDamage and provesKey', () => {
  it('calls a file whole when it is', () => {
    expect(readFailure()).toBeNull();
    expect(isDbHeaderBroken(path)).toBe(false);
  });

  // Breaks: a mailbox with one bad page, the most common damage, is not recognised.
  it('sees damage past the first page, and that the key was right', () => {
    damage(10 * PAGE + 100);
    const error = readFailure();
    expect((error as { code: string }).code).toBe('SQLITE_CORRUPT');
    expect(isDatabaseDamage(error)).toBe(true);
    expect(provesKey(error)).toBe(true);
  });

  it('sees a file cut short', () => {
    truncateSync(path, 6 * PAGE);
    expect(isDatabaseDamage(readFailure())).toBe(true);
  });

  // Breaks: a wrong key is taken for damage, and a healthy mailbox is replaced.
  it('cannot tell a wrong key from a damaged first page by the error, and says so', () => {
    const wrongKey = readFailure('b'.repeat(64));
    damage(200);
    const broken = readFailure();
    for (const error of [wrongKey, broken]) {
      expect((error as { code: string }).code).toBe('SQLITE_NOTADB');
      expect(isDatabaseDamage(error)).toBe(true);
      expect(provesKey(error)).toBe(false);
    }
  });

  // Breaks: a disk that is full or a file another process holds costs a mailbox.
  it.each(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED', 'SQLITE_IOERR', 'SQLITE_IOERR_READ', 'SQLITE_FULL', 'SQLITE_CANTOPEN', 'SQLITE_READONLY', 'SQLITE_CONSTRAINT', 'ENOENT'])(
    'never calls %s damage',
    (code) => {
      expect(isDatabaseDamage(Object.assign(new Error('x'), { code }))).toBe(false);
    },
  );

  // Breaks: a search index that disagrees with the mail costs the mail.
  it('does not call a search index mismatch damage', () => {
    expect(isDatabaseDamage({ code: 'SQLITE_CORRUPT_VTAB' })).toBe(false);
    expect(isDatabaseDamage({ code: 'SQLITE_CORRUPT_INDEX' })).toBe(true);
  });

  it.each([null, undefined, 'SQLITE_CORRUPT', new Error('database disk image is malformed'), { code: 11 }])(
    'takes no guess at %s',
    (error) => { expect(isDatabaseDamage(error)).toBe(false); },
  );
});

// Breaks (LT-113): a file the user has no rights to is told as "locked", or its
// mailbox is offered to be rebuilt, though nothing in it is wrong.
describe('isFileRefused', () => {
  // One test each: every test of this file writes a database first.
  it('goes by the code', () => {
    const refused = (code: string) => isFileRefused(Object.assign(new Error('x'), { code }));
    for (const code of ['SQLITE_CANTOPEN', 'SQLITE_CANTOPEN_ISDIR', 'SQLITE_CANTOPEN_FULLPATH', 'SQLITE_READONLY', 'SQLITE_READONLY_DBMOVED', 'SQLITE_READONLY_DIRECTORY', 'SQLITE_PERM']) {
      expect(refused(code), code).toBe(true);
    }
    // What passes by itself, or is about the contents, is something else.
    for (const code of ['SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_NOTADB', 'SQLITE_CORRUPT', 'SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_CANTOPENX', 'EACCES']) {
      expect(refused(code), code).toBe(false);
    }
    for (const error of [null, undefined, 'SQLITE_CANTOPEN', new Error('unable to open database file')]) expect(isFileRefused(error)).toBe(false);
  });

  // Which code SQLite answers with is the question: a real file, and a folder in its place.
  it('knows a real one', () => {
    const inItsPlace = join(dir, 'folder.db');
    mkdirSync(inItsPlace);
    let error: unknown;
    try { openKeyed(KEY, inItsPlace).prepare('SELECT 1 FROM t').get(); } catch (e) { error = e; }
    expect(isFileRefused(error)).toBe(true);
    expect(isDatabaseDamage(error)).toBe(false);
  });
  // Windows keeps rights elsewhere, and root may open everything.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('knows a file without rights', () => {
    chmodSync(path, 0o000);
    let error: unknown;
    try { openKeyed().prepare('SELECT 1 FROM t').get(); } catch (e) { error = e; }
    chmodSync(path, 0o600);
    expect(isFileRefused(error)).toBe(true);
    expect(readFailure()).toBeNull();
  });
});

describe('isDbHeaderBroken', () => {
  // Breaks: a mailbox whose first page was overwritten can never be offered a repair,
  // because its error is also the one a wrong key gives.
  it('knows a first page that no key could open', () => {
    damage(0, 100);
    expect(isDbHeaderBroken(path)).toBe(true);
    const zeros = join(dir, 'zeros.db');
    writeFileSync(zeros, Buffer.alloc(PAGE));
    expect(isDbHeaderBroken(zeros)).toBe(true);
    writeFileSync(zeros, 'short');
    expect(isDbHeaderBroken(zeros)).toBe(true);
  });

  // Breaks: a header read fails and a healthy file is called broken.
  it('says nothing about a file it cannot read, a folder, or an empty one', () => {
    expect(isDbHeaderBroken(join(dir, 'absent.db'))).toBe(false);
    mkdirSync(join(dir, 'folder.db'));
    expect(isDbHeaderBroken(join(dir, 'folder.db'))).toBe(false);
    writeFileSync(join(dir, 'empty.db'), '');
    expect(isDbHeaderBroken(join(dir, 'empty.db'))).toBe(false);
  });

  // Breaks: a mailbox with 64 KB pages, or one from before encryption, is called broken.
  it('accepts every page size SQLite writes, and a plain file', () => {
    for (const pageSize of [512, 65536]) {
      const file = join(dir, `p${pageSize}.db`);
      const db = openTestDb(file);
      db.pragma(`page_size = ${pageSize}`);
      db.exec('CREATE TABLE t (a)');
      db.close();
      expect(isDbHeaderBroken(file)).toBe(false);
    }
  });

  // Breaks: a request to set one mailbox file aside is applied to the file that replaced it.
  it('names a file by its first bytes, the same before and after writes', () => {
    const before = readDbHeader(path, 16)!;
    const db = openKeyed();
    db.prepare('INSERT INTO t (v) VALUES (?)').run('more');
    db.close();
    expect(readDbHeader(path, 16)!.equals(before)).toBe(true);
    const other = openKeyed(KEY, join(dir, 'other.db'));
    other.exec('CREATE TABLE t (a)');
    other.close();
    expect(readDbHeader(join(dir, 'other.db'), 16)!.equals(before)).toBe(false);
  });
});

describe('watchForDamage', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  // Breaks: a list that swallows its error keeps showing "no mail" and nobody is told.
  it('reports the first damaged read once, and still throws each one', async () => {
    damage(10 * PAGE + 100);
    const db = openKeyed();
    const onDamage = vi.fn();
    watchForDamage(db, onDamage);
    const read = () => db.prepare('SELECT COUNT(*) FROM t WHERE v LIKE ?').get('%x%');
    expect(read).toThrow(/malformed/);
    expect(onDamage).not.toHaveBeenCalled(); // later: the handler may close this connection
    expect(read).toThrow(/malformed/);
    await tick();
    expect(onDamage).toHaveBeenCalledTimes(1);
    expect(isDatabaseDamage(onDamage.mock.calls[0][0])).toBe(true);
  });

  // Every way a query is run, or damage found that way goes unreported.
  it.each<[string, (db: Database.Database) => void]>([
    ['all', (db) => { db.prepare('SELECT * FROM t').all(); }],
    ['iterate', (db) => { for (const _row of db.prepare('SELECT * FROM t').iterate()) { /* read on */ } }],
    ['run', (db) => { db.prepare("UPDATE t SET v = v || 'y'").run(); }],
    ['exec', (db) => { db.exec("UPDATE t SET v = v || 'y'"); }],
    ['a transaction', (db) => { db.transaction(() => db.prepare('SELECT * FROM t').all())(); }],
  ])('reports damage found by %s', async (_name, query) => {
    damage(10 * PAGE + 100);
    const db = openKeyed();
    const onDamage = vi.fn();
    watchForDamage(db, onDamage);
    expect(() => query(db)).toThrow();
    await tick();
    expect(onDamage).toHaveBeenCalledTimes(1);
  });

  it('reports a statement that cannot even be prepared', async () => {
    const db = openKeyed('b'.repeat(64));
    const onDamage = vi.fn();
    watchForDamage(db, onDamage);
    expect(() => db.prepare('SELECT 1 FROM t')).toThrow();
    await tick();
    expect(onDamage).toHaveBeenCalledTimes(1);
  });

  // Breaks: watching changes what a statement answers, for every query in the app.
  it('leaves working statements as they were, and an ordinary failure unreported', async () => {
    const db = openKeyed();
    const onDamage = vi.fn();
    watchForDamage(db, onDamage);
    expect(db.prepare('SELECT COUNT(*) FROM t').pluck().get()).toBe(400);
    expect(db.prepare('SELECT id FROM t WHERE id < ?').bind(3).all()).toEqual([{ id: 1 }, { id: 2 }]);
    expect([...db.prepare('SELECT id FROM t WHERE id < 3').raw().iterate()]).toEqual([[1], [2]]);
    expect(db.prepare('INSERT INTO t (v) VALUES (@v)').run({ v: 'z' }).changes).toBe(1);
    db.exec('CREATE TABLE u (a UNIQUE)');
    db.prepare('INSERT INTO u VALUES (1)').run();
    expect(() => db.prepare('INSERT INTO u VALUES (1)').run()).toThrow(/UNIQUE/);
    expect(() => db.prepare('SELECT nope FROM t')).toThrow(/no such column/);
    await tick();
    expect(onDamage).not.toHaveBeenCalled();
  });
});
