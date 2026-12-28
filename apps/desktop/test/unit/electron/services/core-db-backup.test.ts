import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the one backup of the account list is overwritten
// with a broken copy, or a removed account comes back with it.

const h = vi.hoisted(() => ({ dir: '', key: 'a'.repeat(64), warnings: [] as string[], copyFails: false, copyDamage: false }));
vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: () => h.key }));
vi.mock('@sarvinbox/core', async () => ({
  ...(await import('../../../helpers/core-log-helpers')),
  createLogger: () => ({ info: () => {}, debug: () => {}, error: () => {}, warn: (...args: unknown[]) => { h.warnings.push(args.map(String).join(' ')); } }),
}));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    copyFileSync: (from: string, to: string) => {
      if (h.copyFails) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      real.copyFileSync(from, to);
      if (h.copyDamage) {
        const bytes = real.readFileSync(to);
        bytes.fill(0x5a, 4096 * 3, 4096 * 6);
        real.writeFileSync(to, bytes);
      }
    },
  };
});

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { applyDbKey } from '../../../../../../packages/storage-node/src/db-encryption';
import { backupCoreDb, backupCoreDbSoon, closeCoreDb, getCoreDb, getMeta, writeMeta } from '../../../../electron/services/core-db';
import { probeDatabase } from '../../../../electron/services/database-files';

// Real files, and a key derived for each connection: slow on a busy machine.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

const DAY = 24 * 60 * 60 * 1000;
const at = (name: string): string => join(h.dir, name);
const BAK = 'sarvinbox-core.db.bak';
const OLD = 'sarvinbox-core.db.bak.old';
/** A value as one of the copies has it. */
function valueIn(file: string, key: string): string | null {
  const db = new Database(at(file), { readonly: true });
  try {
    applyDbKey(db, h.key);
    return (db.prepare('SELECT value FROM registry_meta WHERE key = ?').pluck().get(key) as string | undefined) ?? null;
  } finally { db.close(); }
}
const accountsIn = (file: string): string[] => {
  const db = new Database(at(file), { readonly: true });
  try {
    applyDbKey(db, h.key);
    return db.prepare('SELECT id FROM account_registry').pluck().all() as string[];
  } finally { db.close(); }
};
const age = (file: string, ms: number): void => { const then = new Date(Date.now() - ms); utimesSync(at(file), then, then); };
const addAccount = (id: string): void => { getCoreDb().prepare('INSERT INTO account_registry (id, email) VALUES (?, ?)').run(id, 'ada@example.test'); };
/** One start of the app, on a day of this name. */
const start = (day: string): void => { writeMeta('day', day); backupCoreDb(); };
/** The day each copy is from: the last one, and the older one. */
const copies = (): Array<string | null> => [valueIn(BAK, 'day'), valueIn(OLD, 'day')];
/** The clock goes on by this much. */
const passes = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.assign(h, { dir: mkdtempSync(join(tmpdir(), 'core-db-backup-')), warnings: [], copyFails: false, copyDamage: false });
});
afterEach(() => {
  vi.useRealTimers();
  closeCoreDb();
  rmSync(h.dir, { recursive: true, force: true });
});

describe('backupCoreDb', () => {
  it('makes one whole file that opens with nothing beside it', () => {
    writeMeta('day', '1');
    expect(backupCoreDb()).toBe(true);
    expect(valueIn(BAK, 'day')).toBe('1');
    expect(probeDatabase(at(BAK), h.key, { check: true })).toBe('ok');
    expect(readdirSync(h.dir).filter((name) => name.includes('.bak')).sort()).toEqual([BAK]);
  });

  it('makes none, and no core DB either, when there is no core DB', () => {
    expect(backupCoreDb()).toBe(false);
    expect(readdirSync(h.dir)).toEqual([]);
  });

  // Breaks: starting the app a few times after some trouble replaces both copies. The
  // app often runs for days, so both can look old by their dates at the first of them.
  it('keeps an earlier copy for a day, however old it and the last one are', () => {
    addAccount('acct-a');
    start('1');
    start('2'); // no older one yet, so the first becomes it
    expect(copies()).toEqual(['2', '1']);
    for (const file of [BAK, OLD]) age(file, 5 * DAY);
    start('3, in trouble');
    start('4, in trouble');
    expect(copies()).toEqual(['4, in trouble', '1']);
    passes(DAY + 1000);
    start('5');
    expect(copies()).toEqual(['5', '4, in trouble']);
    for (const file of [BAK, OLD]) age(file, 5 * DAY);
    start('6');
    expect(copies()).toEqual(['6', '4, in trouble']);
  });

  // The named regression: the account list was emptied by a fault while the file stayed
  // readable. Two starts then left two copies without a single account.
  it('never puts a copy without accounts, or one that broke, in the place of the older one', () => {
    addAccount('acct-a');
    start('good');
    start('good, later');
    getCoreDb().exec('DELETE FROM account_registry');
    for (let i = 0; i < 4; i += 1) {
      passes(2 * DAY);
      start('emptied');
    }
    expect(copies()).toEqual(['emptied', 'good, later']);
    expect(accountsIn(OLD)).toEqual(['acct-a']);
    // With accounts again, the emptied copy is not taken for an older one of those either.
    addAccount('acct-b');
    passes(2 * DAY);
    start('added again');
    expect(copies()).toEqual(['added again', 'good, later']);
    writeFileSync(at(BAK), 'z'.repeat(8192)); // broke on the disk since
    passes(2 * DAY);
    start('after that');
    expect(copies()).toEqual(['after that', 'good, later']);
    passes(2 * DAY);
    start('and on');
    expect(copies()).toEqual(['and on', 'after that']);
  });

  // Breaks: accounts added on the first day stand in one copy only. The older one, made
  // before the first of them, keeps its place for a day; the file damaged with its
  // latest copy then costs the user every account, saved sign-in and setting.
  it('gives the place of an older copy without accounts to the first that has some', () => {
    start('new install');
    addAccount('acct-a');
    start('one account');
    expect(copies()).toEqual(['one account', 'new install']);
    addAccount('acct-b');
    start('two accounts');
    expect(copies()).toEqual(['two accounts', 'one account']);
    // From here on the older one stays for its day.
    start('two accounts, later');
    expect(copies()).toEqual(['two accounts, later', 'one account']);
  });

  it('renews the older copy when it is not known, or not true, since when it is there', () => {
    addAccount('acct-a');
    start('0');
    start('1');
    const notes = [null, 'no date', String(Date.now() + 400 * DAY)];
    notes.forEach((since, i) => {
      writeMeta('older_core_backup_since', since);
      start(String(i + 2));
      expect(copies()).toEqual([String(i + 2), String(i + 1)]);
    });
  });

  // Breaks: a value that could not be written costs the user the backup that was just made.
  it('has both copies in place when it cannot note since when the older is there', () => {
    addAccount('acct-a');
    start('1');
    getCoreDb().exec(`CREATE TRIGGER refuse BEFORE INSERT ON registry_meta WHEN new.key = 'older_core_backup_since' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    start('2');
    expect(copies()).toEqual(['2', '1']);
    expect(h.warnings).toHaveLength(1);
  });

  // Breaks: the copy misses the latest changes, or is made of a file in two states.
  it('is skipped, and the last one kept, while something else holds the log', () => {
    writeMeta('day', '1');
    backupCoreDb();
    const reader = new Database(at('sarvinbox-core.db'));
    applyDbKey(reader, h.key);
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) FROM registry_meta').get();
    getCoreDb().pragma('busy_timeout = 1');
    writeMeta('day', '2');
    expect(backupCoreDb()).toBe(false);
    reader.exec('COMMIT');
    reader.close();
    expect(valueIn(BAK, 'day')).toBe('1');
    expect(h.warnings.join()).toContain('backup skipped');
    expect(backupCoreDb()).toBe(true);
    expect(valueIn(BAK, 'day')).toBe('2');
  });

  // Breaks: a damaged core DB, or a disk that is full, takes the good backup with it.
  it('never puts a copy that cannot be read back in the place of a good one', () => {
    for (let i = 0; i < 200; i += 1) writeMeta(`filler ${i}`, 'x'.repeat(200));
    writeMeta('day', '1');
    backupCoreDb();
    writeMeta('day', '2');
    h.copyDamage = true;
    expect(backupCoreDb()).toBe(false);
    h.copyDamage = false;
    h.copyFails = true;
    expect(backupCoreDb()).toBe(false);
    expect(valueIn(BAK, 'day')).toBe('1');
    expect(existsSync(at(`${BAK}.new`))).toBe(false);
    expect(h.warnings.join()).not.toContain(h.dir);
  });

  it('starts over what a backup that was cut off left behind', () => {
    writeMeta('day', '1');
    writeFileSync(at(`${BAK}.new`), 'half a copy');
    writeFileSync(at(`${BAK}.new-journal`), 'half a journal');
    expect(backupCoreDb()).toBe(true);
    expect(valueIn(BAK, 'day')).toBe('1');
    expect(readdirSync(h.dir).filter((name) => name.includes('.new'))).toEqual([]);
  });

  // Breaks: the older copy still lists an account the user removed, with its sign-in.
  it('drops the older copy when an account was removed, at once or as soon as it can', () => {
    writeMeta('day', '1');
    backupCoreDb();
    writeMeta('day', '2');
    backupCoreDb();
    expect(existsSync(at(OLD))).toBe(true);
    writeMeta('day', 'account removed');
    h.copyFails = true;
    expect(backupCoreDb({ forgetOlder: true })).toBe(false);
    expect(existsSync(at(OLD))).toBe(true); // still a backup, while there is no better one
    h.copyFails = false;
    expect(backupCoreDb()).toBe(true); // the next start of the app
    expect(existsSync(at(OLD))).toBe(false);
    expect(valueIn(BAK, 'day')).toBe('account removed');
    expect(getMeta('drop_older_core_backup')).toBeNull();
    // And from then on it is kept again.
    backupCoreDb();
    expect(existsSync(at(OLD))).toBe(true);
  });
});

describe('getCoreDb', () => {
  // Breaks: on Windows a core DB that failed to open stays locked, and the restore
  // that would repair it cannot move it.
  it('lets go of a file it could not open, and opens the next one', () => {
    writeMeta('day', '1');
    closeCoreDb();
    copyFileSync(at('sarvinbox-core.db'), at('whole'));
    writeFileSync(at('sarvinbox-core.db'), 'z'.repeat(8192));
    expect(() => getCoreDb()).toThrow();
    copyFileSync(at('whole'), at('sarvinbox-core.db'));
    expect(getMeta('day')).toBe('1');
    expect(statSync(at('sarvinbox-core.db')).size).toBe(readFileSync(at('whole')).length);
  });
});

describe('backupCoreDbSoon', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });

  // Breaks: the copy is made between two steps of adding an account, and has only the first.
  it('makes one copy, after the last of several steps', () => {
    writeMeta('day', 'first step');
    backupCoreDbSoon();
    vi.advanceTimersByTime(900);
    writeMeta('day', 'second step');
    backupCoreDbSoon();
    vi.advanceTimersByTime(900);
    expect(existsSync(at(BAK))).toBe(false);
    vi.advanceTimersByTime(100);
    expect(valueIn(BAK, 'day')).toBe('second step');
    writeMeta('day', 'later');
    vi.advanceTimersByTime(60_000);
    expect(valueIn(BAK, 'day')).toBe('second step'); // once, not again and again
  });

  // Breaks: the file was let go to be moved or restored, and a copy opens it again under that.
  it('makes none any more once the file was let go', () => {
    writeMeta('day', '1');
    backupCoreDbSoon();
    closeCoreDb();
    vi.advanceTimersByTime(60_000);
    expect(existsSync(at(BAK))).toBe(false);
  });
});
