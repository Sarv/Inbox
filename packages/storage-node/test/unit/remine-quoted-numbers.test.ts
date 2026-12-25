// Migration 111: the mail of all contacts is read for numbers once more (LT-022).
//
// A Scan before the texts were downloaded noted "read, nothing found", and the
// contact was skipped until they wrote again: on a first sync, most contacts.
// And what mail says about the people it quotes was not kept, so a second Scan
// took their numbers away. It also adds the list of spam that was put in Trash.

import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  MigrationManager,
  createMigrationManager,
  remineQuotedNumbers,
  type Migration,
} from '../../src/migrations';
import { SHARED_SCHEMA, attachSharedContacts } from '../../src/shared-contacts';
import { openTestDb } from '../../src/test-support/test-db';

type ManagerInternals = { migrations: Migration[] };

/** The registered chain, read once so a test can run a PREFIX of it. */
const CHAIN: Migration[] = (() => {
  const probe = openTestDb();
  try {
    return [...(createMigrationManager(probe) as unknown as ManagerInternals).migrations];
  } finally {
    probe.close();
  }
})();

const BEFORE = remineQuotedNumbers.version - 1;
const NOW = 1_770_000_000;

const open: Database.Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) {
    try { db.close(); } catch { /* already closed */ }
  }
});

/** A mailbox migrated up to the version just before this one. */
function mailboxBefore(): Database.Database {
  const db = openTestDb();
  open.push(db);
  attachSharedContacts(db, '');
  const manager = new MigrationManager(db);
  CHAIN.filter((m) => m.version <= BEFORE).forEach((m) => manager.register(m));
  manager.migrate();
  return db;
}

function seedMinedContact(db: Database.Database, email: string, phones: string | null): void {
  db.prepare(
    `INSERT INTO ${SHARED_SCHEMA}.contacts
       (id, email, first_seen, last_seen, phones_mined_through, phones_mined)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(`c-${email}`, email, NOW, NOW, NOW, phones);
}

const watermark = (db: Database.Database, email: string) =>
  db.prepare(
    `SELECT phones_mined_through AS through, phones_mined AS phones
       FROM ${SHARED_SCHEMA}.contacts WHERE email = ?`,
  ).get(email) as { through: number | null; phones: string | null };

describe('migration 111: read every contact again', () => {
  // Breaks: whoever was missed before this version never gets a number, unless they write again; or
  // whoever is known only from a quoted signature loses the number on the next Scan. Or the numbers
  // that were found are gone until then.
  it('takes the mark off, and keeps what was found', () => {
    const db = mailboxBefore();
    seedMinedContact(db, 'missed@acme.test', '{}');
    seedMinedContact(db, 'old@acme.test', null);
    seedMinedContact(db, 'found@acme.test', '{"+919414500123":49}');
    createMigrationManager(db).migrate();
    expect(watermark(db, 'missed@acme.test')).toEqual({ through: null, phones: '{}' });
    expect(watermark(db, 'old@acme.test').through).toBeNull();
    expect(watermark(db, 'found@acme.test')).toEqual({ through: null, phones: '{"+919414500123":49}' });
  });

  const hasList = (db: Database.Database) => db.prepare("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE name = 'trashed_spam'").get();

  // Breaks: a second account that opens the same directory, or a repair without one, fails to open;
  // or a repeated run forgets which mail in Trash was spam, and its senders become contacts.
  it('runs again and without a directory without harm, and rolls back', () => {
    const db = mailboxBefore();
    seedMinedContact(db, 'found@acme.test', '{"+919414500123":49}');
    const manager = createMigrationManager(db);
    manager.migrate();
    db.prepare("INSERT INTO trashed_spam VALUES ('<a@evil.test>')").run();
    remineQuotedNumbers.up(db, {});
    expect(db.prepare('SELECT message_id FROM trashed_spam').all()).toEqual([{ message_id: '<a@evil.test>' }]);
    manager.rollback(BEFORE);
    expect(manager.getCurrentVersion()).toBeLessThanOrEqual(BEFORE);
    expect(hasList(db)).toEqual({ n: 0 });
    manager.migrate();
    expect(hasList(db)).toEqual({ n: 1 });
    const bare = openTestDb();
    open.push(bare);
    expect(() => remineQuotedNumbers.up(bare, {})).not.toThrow();
  });
});
