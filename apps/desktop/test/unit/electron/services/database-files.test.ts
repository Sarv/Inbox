import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the app offers to rebuild a mailbox that is whole
// (the key was wrong), says nothing about one that is damaged, or loses the mail that
// was still in the write-ahead log while it moves a file away.

const h = vi.hoisted(() => ({ refuse: null as string | null }));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (h.refuse && from.endsWith(h.refuse)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      real.renameSync(from, to);
    },
  };
});

import { applyDbKey } from '../../../../../../packages/storage-node/src/db-encryption';
import { asideName, flushFile, probeDatabase, setDatabaseAside } from '../../../../electron/services/database-files';

const KEY = 'a'.repeat(64);
let dir: string;
let path: string;

function create(key: string | null = KEY): InstanceType<typeof Database> {
  const db = new Database(path);
  if (key) applyDbKey(db, key);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE mail (id INTEGER PRIMARY KEY, body TEXT)');
  const add = db.prepare('INSERT INTO mail (body) VALUES (?)');
  db.transaction(() => { for (let i = 0; i < 300; i += 1) add.run('x'.repeat(500)); })();
  return db;
}
function overwrite(from: number, to: number): void {
  const bytes = readFileSync(path);
  bytes.fill(0x5a, from, to);
  writeFileSync(path, bytes);
}

beforeEach(() => {
  h.refuse = null;
  dir = mkdtempSync(join(tmpdir(), 'database-files-'));
  path = join(dir, 'one.db');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('probeDatabase', () => {
  it('tells apart no file, a file of no bytes, and a database', () => {
    expect(probeDatabase(path, KEY)).toBe('absent');
    writeFileSync(path, '');
    expect(probeDatabase(path, KEY)).toBe('empty'); // SQLite itself would say: fine, and empty
    rmSync(path);
    create().close();
    expect(probeDatabase(path, KEY, { check: true })).toBe('ok');
  });

  // Breaks: a wrong key is taken for damage, and a whole mailbox is thrown away.
  it('never calls a wrong key damage', () => {
    create().close();
    const before = readFileSync(path);
    expect(probeDatabase(path, 'b'.repeat(64), { check: true })).toBe('not-with-this-key');
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('sees damage in the header whatever the key, and inside the file with the key', () => {
    create().close();
    const whole = readFileSync(path);
    overwrite(16, 24);
    expect(probeDatabase(path, KEY)).toBe('damaged');
    writeFileSync(path, whole);
    overwrite(4096 * 10, 4096 * 20);
    expect(probeDatabase(path, KEY)).toBe('ok'); // the list of tables still reads
    expect(probeDatabase(path, KEY, { check: true })).toBe('damaged');
  });

  it('counts what its reader throws as a failed read', () => {
    create().close();
    expect(probeDatabase(path, KEY, { read: (db) => { db.prepare('SELECT * FROM missing').get(); } })).toBe('unavailable');
  });

  // Breaks: after a crash the last changes are only in the log, and reading the file
  // without it answers with the state before them.
  it('reads what is still in the write-ahead log of a crash', () => {
    const db = create();
    for (const suffix of ['', '-wal']) writeFileSync(join(dir, `crashed.db${suffix}`), readFileSync(path + suffix));
    db.close();
    let count = 0;
    const read = (copy: InstanceType<typeof Database>): void => { count = copy.prepare('SELECT COUNT(*) FROM mail').pluck().get() as number; };
    expect(probeDatabase(join(dir, 'crashed.db'), KEY, { read })).toBe('ok');
    expect(count).toBe(300);
  });

  it('opens a mailbox from before encryption without a key', () => {
    create(null).close();
    expect(probeDatabase(path, KEY)).toBe('ok');
  });

  it('answers "could not find out" for something that is not a file it may read', () => {
    expect(probeDatabase(dir, KEY)).toBe('unavailable');
    expect(probeDatabase(join(dir, `${'n'.repeat(400)}.db`), KEY)).toBe('unavailable');
  });
});

describe('setDatabaseAside', () => {
  const NOW = new Date('2026-12-24T09:30:00Z');

  // Breaks: the log stays under the old name and SQLite replays it into the new file.
  it('takes the write-ahead log along, and the moved database still opens whole', () => {
    const db = create();
    for (const suffix of ['', '-wal']) writeFileSync(join(dir, `crashed.db${suffix}`), readFileSync(path + suffix));
    db.close();
    const from = join(dir, 'crashed.db');
    const target = asideName(from, NOW);
    expect(target).toBe(`${from}.damaged-2026-12-24-09-30-00`);
    setDatabaseAside(from, target);
    expect(['', '-wal', '-shm'].filter((suffix) => existsSync(from + suffix))).toEqual([]);
    let count = 0;
    expect(probeDatabase(target, KEY, { read: (copy) => { count = copy.prepare('SELECT COUNT(*) FROM mail').pluck().get() as number; } })).toBe('ok');
    expect(count).toBe(300);
  });

  // Breaks: on Windows, where another program can hold the file, the mailbox is left
  // without the changes that were only in its log.
  it('puts the log back when the file itself cannot be moved', () => {
    create().close();
    writeFileSync(`${path}-wal`, 'the log');
    h.refuse = 'one.db';
    expect(() => setDatabaseAside(path, asideName(path, NOW))).toThrow('EBUSY');
    expect(readFileSync(`${path}-wal`, 'utf8')).toBe('the log');
    expect(existsSync(path)).toBe(true);
  });

  it('moves nothing when the log cannot be moved', () => {
    create().close();
    writeFileSync(`${path}-wal`, 'the log');
    h.refuse = '-wal';
    expect(() => setDatabaseAside(path, asideName(path, NOW))).toThrow('EBUSY');
    expect(existsSync(path)).toBe(true);
  });

  it('never takes a name that is in use', () => {
    create().close();
    writeFileSync(asideName(path, NOW), 'an earlier one');
    const second = asideName(path, NOW);
    expect(second).toMatch(/-2$/);
    renameSync(path, second);
    expect(asideName(path, NOW)).toMatch(/-3$/);
  });

  it('flushes a file without changing it', () => {
    writeFileSync(path, 'as it was');
    flushFile(path);
    expect(readFileSync(path, 'utf8')).toBe('as it was');
  });
});
