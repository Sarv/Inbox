import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { captureLogs } from '../../../core/src/test-support/log-capture';
import { applyDbKey, isDatabaseDamage, provesKey } from '../../src/db-encryption';
import { MigrationManager } from '../../src/migrations';
import { FolderRepository } from '../../src/repositories/folder-repository';
import { SQLiteStorage, type SQLiteStorageConfig } from '../../src/sqlite-storage';
import { addMailRow, openTestDb, TestDatabaseCtor } from '../../src/test-support/test-db';

// Real files, and a key derived for each connection: slow on a busy machine.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

// What breaks if this file fails: a damaged mailbox shows as one with no mail, a
// mailbox that cannot be read is upgraded from the beginning, or an upgrade runs
// with nothing on screen to say so.

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));

const KEY = 'a'.repeat(64);
const PAGE = 4096;
let dir: string;
let dbPath: string;
const open: SQLiteStorage[] = [];

function storage(config: Partial<SQLiteStorageConfig> = {}): SQLiteStorage {
  const created = new SQLiteStorage({ dbPath, key: KEY, ...config });
  open.push(created);
  return created;
}
function raw() {
  const db = openTestDb(dbPath);
  applyDbKey(db, KEY);
  return db;
}
function overwrite(from: number, to: number): void {
  const bytes = readFileSync(dbPath);
  bytes.fill(0x5a, from, Math.min(to, bytes.length));
  writeFileSync(dbPath, bytes);
}
const failure = async (run: () => Promise<unknown>): Promise<unknown> => {
  try { await run(); return null; } catch (error) { return error; }
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'storage-damage-'));
  dbPath = join(dir, 'acct.db');
  const first = storage();
  await first.initialize();
  await first.close();
});
afterEach(async () => {
  for (const opened of open.splice(0)) await opened.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a mailbox that cannot be opened', () => {
  // Breaks: on Windows the damaged file stays locked by its half-open connection and
  // cannot be set aside; everywhere the next query runs on a mailbox that never opened.
  it('is closed again, and says why', async () => {
    overwrite(PAGE * 3, PAGE * 60);
    const damaged = storage();
    const opened = vi.spyOn(TestDatabaseCtor.prototype, 'pragma');
    const error = await failure(() => damaged.initialize());
    const connection = opened.mock.contexts[0] as { open: boolean };
    opened.mockRestore();
    expect(connection.open).toBe(false);
    expect(isDatabaseDamage(error)).toBe(true);
    expect(provesKey(error)).toBe(true);
    expect(damaged.isInitialized()).toBe(false);
    expect((damaged as unknown as { db: unknown }).db).toBeNull();
    renameSync(dbPath, `${dbPath}.aside`);
  });

  it('answers a wrong key with damage that proves nothing about the key', async () => {
    const error = await failure(() => storage({ key: 'b'.repeat(64) }).initialize());
    expect(isDatabaseDamage(error)).toBe(true);
    expect(provesKey(error)).toBe(false);
  });

  // Breaks: one failed open leaves a storage that can never be opened again.
  it('can be opened by a later try once the cause is gone', async () => {
    const whole = readFileSync(dbPath);
    overwrite(PAGE * 3, PAGE * 60);
    const again = storage();
    expect(await failure(() => again.initialize())).not.toBeNull();
    writeFileSync(dbPath, whole);
    await again.initialize();
    expect(again.isInitialized()).toBe(true);
  });
});

describe('the version of a mailbox', () => {
  // Breaks: a damaged or locked file answers "version 0", and every migration since
  // the beginning runs again over a mailbox that has them all.
  it('is never "new" because it could not be read', () => {
    const db = raw();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (/FROM main\.schema_version/.test(sql)) throw Object.assign(new Error('x'), { code: 'SQLITE_CORRUPT' });
      return prepare(sql);
    }) as never);
    const manager = new MigrationManager(db);
    const up = vi.fn();
    manager.register({ version: 1, name: 'would run again', up });
    expect(() => manager.getCurrentVersion()).toThrow();
    expect(() => manager.migrate()).toThrow();
    expect(up).not.toHaveBeenCalled();
    db.close();
  });

  it('is 0 for a database with nothing in it, which is not an upgrade', () => {
    const db = openTestDb();
    const manager = new MigrationManager(db);
    manager.register({ version: 1, name: 'first', up: () => undefined });
    expect(manager.getCurrentVersion()).toBe(0);
    expect(manager.needsUpgrade()).toBe(false);
    db.exec('CREATE TABLE schema_version (version INTEGER)');
    expect(manager.getCurrentVersion()).toBe(0);
    db.exec('INSERT INTO schema_version VALUES (0), (1)');
    expect(manager.needsUpgrade()).toBe(false);
    manager.register({ version: 2, name: 'second', up: () => undefined });
    expect(manager.needsUpgrade()).toBe(true);
    db.close();
  });
});

describe('damage found while the mailbox is open', () => {
  // Breaks: the lists of a damaged mailbox are simply empty and nobody is told.
  it('is reported once', async () => {
    const onDamage = vi.fn();
    const opened = storage({ onDamage });
    await opened.initialize();
    const db = (opened as unknown as { db: { exec: (sql: string) => void; prepare: (sql: string) => { all: () => unknown } } }).db;
    const damaged = Object.assign(new Error('malformed'), { code: 'SQLITE_CORRUPT' });
    (db as unknown as { function: (name: string, fn: () => never) => void }).function('fail_damaged', () => { throw damaged; });
    for (let i = 0; i < 3; i += 1) expect(() => db.prepare('SELECT fail_damaged()').all()).toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(onDamage).toHaveBeenCalledTimes(1);
  });
});

describe('an upgrade', () => {
  /** Make the stored mailbox one version behind. */
  function oneVersionBehind(): void {
    const db = raw();
    db.prepare('DELETE FROM schema_version WHERE version = (SELECT MAX(version) FROM schema_version)').run();
    db.close();
  }
  const versionNow = () => { const db = raw(); const v = db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(); db.close(); return v; };

  // Breaks: the window that says the mailbox is being updated comes after the update.
  it('waits for what must be on screen first, and says when it is over', async () => {
    const target = versionNow();
    oneVersionBehind();
    const before = versionNow(); // not always one less: a number can be left out
    const steps: string[] = [];
    await storage({
      beforeUpgrade: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        steps.push(`before, at ${String(versionNow())}`);
      },
      afterUpgrade: () => { steps.push(`after, at ${String(versionNow())}`); },
    }).initialize();
    expect(steps).toEqual([`before, at ${String(before)}`, `after, at ${String(target)}`]);
  });

  // Breaks: every start of an up-to-date app flashes an "updating" window.
  it('is not announced for a mailbox that is up to date, or new', async () => {
    const beforeUpgrade = vi.fn();
    const afterUpgrade = vi.fn();
    await storage({ beforeUpgrade, afterUpgrade }).initialize();
    await storage({ dbPath: join(dir, 'new.db'), beforeUpgrade, afterUpgrade }).initialize();
    expect(beforeUpgrade).not.toHaveBeenCalled();
    expect(afterUpgrade).not.toHaveBeenCalled();
  });

  /** Two drafts in a Drafts folder whose stored numbers are wrong, as an older version could leave them. */
  function wrongNumbers(): void {
    const db = raw();
    db.prepare("INSERT INTO folders (id, path, name, total_count, unread_count) VALUES ('f-d', 'Drafts', 'Drafts', 1, 9)").run();
    for (const uid of [1, 2]) addMailRow(db, `d${String(uid)}`, 'f-d', uid, '|Drafts|read|');
    db.close();
  }
  const numbers = () => { const db = raw(); const n = db.prepare("SELECT total_count, unread_count FROM folders WHERE id = 'f-d'").get(); db.close(); return n; };

  // Breaks: after an update the sidebar says 1 beside a list of 2 drafts, until something in that folder changes.
  it('counts the folders again, whose numbers the older version may have left wrong', async () => {
    wrongNumbers();
    oneVersionBehind();
    const upgraded = storage();
    await upgraded.initialize();
    expect(numbers()).toEqual({ total_count: 2, unread_count: 0 });
  });

  // Breaks: every start counts every folder of a large mailbox before anything is on screen.
  it('is the only start that does so', async () => {
    wrongNumbers();
    const count = vi.spyOn(FolderRepository.prototype, 'recalculateFolderCounts');
    await storage().initialize();
    expect(count).not.toHaveBeenCalled();
    count.mockRestore();
  });

  // Breaks: a mailbox that was upgraded does not open because its folders could not be counted.
  it('opens the mailbox also when the folders cannot be counted', async () => {
    oneVersionBehind();
    const count = vi.spyOn(FolderRepository.prototype, 'recalculateFolderCounts').mockRejectedValue(new Error('SENTINEL Drafts'));
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    const upgraded = storage();
    await upgraded.initialize();
    expect(upgraded.isInitialized()).toBe(true);
    expect(count).toHaveBeenCalledTimes(1);
    expect(logs.lines.join('\n')).toContain('could not be counted');
    expect(logs.lines.join('\n')).not.toContain('SENTINEL');
    logs.stop();
    count.mockRestore();
  });

  // Breaks: a failed upgrade leaves the "updating" mark on, and the app looks busy for good.
  it('is over also when it failed', async () => {
    oneVersionBehind();
    const afterUpgrade = vi.fn();
    const failed = await failure(() => storage({
      beforeUpgrade: () => { throw new Error('no window'); }, afterUpgrade,
    }).initialize());
    expect((failed as Error).message).toBe('no window');
    expect(afterUpgrade).toHaveBeenCalledTimes(1);
  });

  // Encrypting a mailbox from before encryption rewrites every page of it: also an upgrade.
  it('covers the first encryption of an old mailbox, once', async () => {
    dbPath = join(mkdtempSync(join(dir, 'plain-')), 'plain.db'); // with a contact list of its own
    const plain = storage({ key: undefined });
    await plain.initialize();
    await plain.close();
    const beforeUpgrade = vi.fn(() => Promise.resolve());
    await storage({ beforeUpgrade }).initialize();
    expect(beforeUpgrade).toHaveBeenCalledTimes(1);
    expect(versionNow()).toBeGreaterThan(100);
  });
});
