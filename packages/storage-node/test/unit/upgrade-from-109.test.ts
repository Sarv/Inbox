// The update of a mailbox that version 109 wrote, on a file as the app opens it.
//
// What breaks if this file goes red: after the update a user's mail, labels,
// snoozed conversations, waiting actions or filters are gone or changed; or an
// update that was cut off (power, a full disk) leaves a mailbox that no longer
// opens.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { MigrationManager, createMigrationManager, type Migration } from '../../src/migrations';
import { SHARED_SCHEMA, attachSharedContacts } from '../../src/shared-contacts';
import { SQLiteStorage } from '../../src/sqlite-storage';
import { openTestDb } from '../../src/test-support/test-db';

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));
vi.setConfig({ testTimeout: heavyTestTimeout(1500), hookTimeout: heavyTestTimeout(1500) });

const FROM = 109;
const T0 = 1_770_000_000;
const LATER = 4_000_000_000; // a snooze that is not over while this test exists

const chain = (() => {
  const probe = openTestDb();
  try {
    return [...(createMigrationManager(probe) as unknown as { migrations: Migration[] }).migrations];
  } finally {
    probe.close();
  }
})();
const NEWEST = Math.max(...chain.map((migration) => migration.version));

let dir: string;
let open: Database.Database[];
const files = () => ({ mail: join(dir, 'mail.db'), contacts: join(dir, 'contacts.db') });

function connect(): Database.Database {
  const db = openTestDb(files().mail);
  open.push(db);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  attachSharedContacts(db, files().contacts);
  return db;
}
const managerOf = (db: Database.Database, migrations: Migration[]) => {
  const manager = new MigrationManager(db);
  migrations.forEach((migration) => manager.register(migration));
  return manager;
};

/** Every table of a schema with all its rows, and the version apart. */
function contentsOf(db: Database.Database, schema = 'main'): Map<string, string[]> {
  const tables = db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_version'`)
    .all() as Array<{ name: string }>;
  return new Map(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM ${schema}."${name}"`).all().map((row) => JSON.stringify(row)).sort()]));
}
const versionOf = (db: Database.Database) => managerOf(db, chain).getCurrentVersion();

/** A mailbox of version 109: mail in several folders, labels, snoozed mail, a waiting action, a filter and a contact. */
function writeMailboxOf109(): void {
  const db = connect();
  managerOf(db, chain.filter((migration) => migration.version <= FROM)).migrate();
  const run = (sql: string, ...values: unknown[]) => db.prepare(sql).run(...values);
  for (const [id, path, use] of [['f-in', 'INBOX', '\\Inbox'], ['f-work', 'Work/Clients', null], ['f-trash', 'Papierkorb', '\\Trash'], ['f-spam', 'Junk', '\\Junk']]) {
    run('INSERT INTO folders (id, name, path, special_use, uid_validity, last_sync_uid) VALUES (?, ?, ?, ?, 7, 40)', id, path, path, use);
  }
  for (const name of ['Important client', 'Reise/Köln']) run('INSERT INTO labels (id, name, color) VALUES (?, ?, ?)', `l-${name}`, name, '#ff0000');
  const mail = (n: number, folder: string, tags: string, extra: { until?: number; before?: string } = {}) => {
    run(`INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES (?, ?, ?, ?, ?)`, `t-${n}`, `Mail ${n}`, `m-${n}`, `m-${n}`, T0 + n);
    run(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, subject, from_address, from_name, date, clean_body, raw_body, content_type, content_hash, snooze_until, snooze_original_tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'priya@partner.test', 'Priya', ?, ?, ?, 'html', ?, ?, ?)`,
    `m-${n}`, `<${n}@partner.test>`, `t-${n}`, folder, n, tags, `Mail ${n} für Köln`, T0 + n, `text ${n}`, `<p>text ${n}</p>`, `h-${n}`, extra.until ?? null, extra.before ?? null);
  };
  mail(1, 'f-in', '|INBOX|Important_client|starred|');
  mail(2, 'f-in', '|INBOX|read|Reise/Köln|important|');
  mail(3, 'f-work', '|Work/Clients|read|Important_client|');
  mail(4, 'f-in', '|snoozed|INBOX|', { until: LATER, before: '|INBOX|read|' });
  mail(5, 'f-in', '|snoozed|INBOX|Important_client|', { until: LATER, before: '|INBOX|Important_client|' });
  mail(6, 'f-trash', '|Papierkorb|read|');
  mail(7, 'f-spam', '|Junk|spam|');
  run("INSERT INTO pending_operations (type, folder_path, uid, data, created_at) VALUES ('move', 'INBOX', 1, ?, 1770000000)", JSON.stringify({ destPath: 'Work/Clients' }));
  run('INSERT INTO filter_rules (id, name, actions) VALUES (?, ?, ?)', 'r-1', 'Clients', JSON.stringify([{ type: 'moveToFolder', value: 'Work/Clients' }]));
  run(`INSERT INTO ${SHARED_SCHEMA}.contacts (id, email, name, first_seen, last_seen, updated_at, phones_mined_through, phones_mined) VALUES ('c-1', 'priya@partner.test', 'Priya', ?, ?, ?, ?, '{"+919414500123":3}')`, T0, T0, T0, T0);
  expect(versionOf(db)).toBe(FROM);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'upgrade-109-'));
  open = [];
  writeMailboxOf109();
});
afterEach(() => {
  for (const db of open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const closeAll = () => { for (const db of open.splice(0)) db.close(); };

describe('a mailbox of version 109', () => {
  // Breaks: mail, a label, a snooze, a filter or a waiting action does not come through the update.
  it('comes through with every row as it was', () => {
    const db = connect();
    const before = { mail: contentsOf(db), contacts: contentsOf(db, SHARED_SCHEMA) };
    expect(before.mail.get('emails')).toHaveLength(7);
    expect(before.mail.get('labels')).toHaveLength(2);

    createMigrationManager(db).migrate();

    expect(versionOf(db)).toBe(NEWEST);
    const after = contentsOf(db);
    expect([...after].filter(([table]) => before.mail.has(table))).toEqual([...before.mail]);
    // What is new starts empty: nothing of the old mail is guessed at.
    expect([...after].filter(([table]) => !before.mail.has(table))).toEqual([['departed_mail_state', []], ['trashed_spam', []]]);
    // Of the contacts only the note "their mail was read for numbers" goes, never a number.
    // That is a write, so the table's trigger sets `updated_at` to the clock. The row was
    // written with T0 there, so what the clock says never decides this test: these two
    // columns may differ, and every other one must be as it was.
    const contacts = contentsOf(db, SHARED_SCHEMA);
    const updated = contacts.get('contacts')!.map((row) => JSON.parse(row) as Record<string, unknown>);
    expect(updated).toEqual([expect.objectContaining({ phones_mined_through: null, updated_at: expect.any(Number) })]);
    contacts.set('contacts', updated.map((row) => JSON.stringify({ ...row, phones_mined_through: T0, updated_at: T0 })));
    expect([...contacts]).toEqual([...before.contacts]);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  // Breaks: the app opens the mailbox after the update and shows no mail, no labels or nothing under Snoozed.
  it('is shown by the app as before, and a second start changes nothing', async () => {
    closeAll();
    const started = async () => {
      const storage = new SQLiteStorage({ dbPath: files().mail, sharedContactsPath: files().contacts });
      await storage.initialize();
      try {
        const { db } = storage as unknown as { db: Database.Database };
        return {
          version: versionOf(db),
          inbox: (await storage.getEmailsByFolder('f-in', { limit: 50, offset: 0 })).map((email) => email.id).sort(),
          work: (await storage.getEmailsByFolder('f-work', { limit: 50, offset: 0 })).map((email) => email.tags),
          snoozed: (await storage.getSnoozedEmailRecords()).map((email) => email.id).sort(),
          snoozedCount: await storage.getSnoozedCount(),
          labels: (await storage.getLabels()).map((label: { name: string }) => label.name).sort(),
          text: (await storage.getEmail('m-1'))?.rawBody,
          actions: (await storage.getPendingOperations()).map((op) => [op.type, op.folderPath, op.data]),
          filters: (await storage.getFilterRules()).map((rule) => rule.actions),
          rows: [...contentsOf(db)].filter(([table]) => ['emails', 'labels', 'email_tags', 'pending_operations', 'filter_rules', 'departed_mail_state', 'trashed_spam'].includes(table)),
        };
      } finally {
        await storage.close();
      }
    };
    const first = await started();
    expect(first).toMatchObject({
      version: NEWEST, inbox: ['m-1', 'm-2'], work: ['|Work/Clients|read|Important_client|'], snoozed: ['m-4', 'm-5'], snoozedCount: 2,
      labels: ['Important client', 'Reise/Köln'], text: '<p>text 1</p>',
      actions: [['move', 'INBOX', { destPath: 'Work/Clients' }]], filters: [[{ type: 'moveToFolder', value: 'Work/Clients' }]],
    });
    expect(await started()).toEqual(first);
  });

  // Breaks: a second run empties what was noted since: the labels of mail on its way to another folder, or which mail in Trash was spam.
  it('keeps what was noted since when a step is run again', () => {
    const db = connect();
    createMigrationManager(db).migrate();
    db.prepare("INSERT INTO departed_mail_state (message_id, date, left_at, state) VALUES ('<9@partner.test>', ?, ?, '{}')").run(T0, T0);
    db.prepare("INSERT INTO trashed_spam VALUES ('<7@partner.test>')").run();
    const before = contentsOf(db);
    createMigrationManager(db).migrate();
    for (const migration of chain.filter(({ version }) => version > FROM)) migration.up(db, {});
    expect(contentsOf(db)).toEqual(before);
  });

  // Breaks: the update stops half way (a full disk, the computer goes off) and the
  // mailbox cannot be opened any more, or lost something. Cut at every statement.
  it('is whole after an update that was cut off anywhere, and the next start finishes it', () => {
    const db = connect();
    const before = contentsOf(db);
    const cutAt = (statement: number): boolean => {
      let left = statement;
      const spend = () => { if (left-- === 0) throw new Error('database or disk is full'); };
      const real = { exec: db.exec, prepare: db.prepare };
      const cut = chain.map((migration): Migration => ({ ...migration, up: (on, context) => {
        db.exec = function exec(sql) { spend(); real.exec.call(db, sql); spend(); return db; };
        db.prepare = function prepare(sql: string) { spend(); return real.prepare.call(db, sql); } as typeof db.prepare;
        try { migration.up(on, context); spend(); } finally { Object.assign(db, real); }
      } }));
      try {
        managerOf(db, cut).migrate();
        return false;
      } catch (error) {
        expect((error as Error).message).toBe('database or disk is full');
        return true;
      }
    };

    const stoppedAt = new Set<number>();
    let statement = 0;
    while (cutAt(statement++)) {
      stoppedAt.add(versionOf(db));
      const now = contentsOf(db);
      for (const [table, rows] of before) expect(now.get(table), table).toEqual(rows);
      // A step is there whole or not at all.
      expect(now.has('departed_mail_state')).toBe(versionOf(db) >= 110);
      expect(now.has('trashed_spam')).toBe(false);
      // Each try starts from what version 109 wrote.
      managerOf(db, chain).rollback(FROM);
    }

    expect([...stoppedAt].sort()).toEqual([109, 110]);
    expect(versionOf(db)).toBe(NEWEST);
    expect([...contentsOf(db)].filter(([table]) => before.has(table))).toEqual([...before]);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  });
});
