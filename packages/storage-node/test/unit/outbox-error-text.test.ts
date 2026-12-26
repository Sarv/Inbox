import {
  getLogLevel,
  SEND_ATTEMPT_FAILED_MESSAGE,
  SEND_NOT_SENT_MESSAGE,
  SENT_COPY_PENDING_MESSAGE,
  setLogLevel,
  setLogSink,
} from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../core/src/test-support/log-capture';
import { createMigrationManager, MigrationManager, outboxErrorText } from '../../src/migrations';
import { newMigratedDb, openTestDb } from '../../src/test-support/test-db';

// v108 replaces the text a failed send kept on its Outbox row under 1.5.3 and
// earlier (the SMTP client's or the server's own words, which can name a
// rejected recipient or quote the server) with the fixed sentence today's send
// queue writes for that row's state (CASA 6.2.1). What breaks if this file
// fails: an upgraded user's Outbox keeps showing a server's reply — a
// recipient's address, a host name — until each old row is retried or
// discarded; or a delivered message reads as failed; or the upgrade touches
// rows it has no business with (the IMAP queue, a send that never failed).

/** A server's refusal as 1.5.3 stored it: names the recipient. */
const RECIPIENT = 'bob.sentinel@example.org';
const RAW_REFUSAL = `Message failed: 550 5.1.1 <${RECIPIENT}>: Recipient address rejected: User unknown`;
const RAW_TIMEOUT = 'Connection timeout to smtp.sentinel-host.example:587';
const RAW_APPEND = 'Command failed: NO [OVERQUOTA] Mailbox "Sent" of sentinel@example.org is over quota';

const databases: Database.Database[] = [];
let logs: CapturedLogs;

beforeEach(() => {
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});

afterEach(() => {
  logs.stop();
  for (const db of databases.splice(0)) db.close();
});

/**
 * A v107-era database with the user's Outbox in it: pending_sends as v49, v55
 * and v92 built it, and the IMAP queue's table beside it.
 */
function v107Db(): Database.Database {
  const db = openTestDb();
  databases.push(db);
  db.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
    INSERT INTO schema_version VALUES (107);
    CREATE TABLE pending_sends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      retry_count INTEGER DEFAULT 0,
      last_error TEXT,
      next_retry_at INTEGER,
      scheduled_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch()),
      updated_at INTEGER DEFAULT (unixepoch()),
      smtp_accepted INTEGER DEFAULT 0,
      sent_append_pending INTEGER DEFAULT 0,
      raw_mime TEXT,
      sent_message_id TEXT
    );
    CREATE TABLE pending_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL, folder_path TEXT NOT NULL, uid INTEGER NOT NULL, data TEXT,
      status TEXT NOT NULL DEFAULT 'pending', retry_count INTEGER DEFAULT 0, last_error TEXT,
      attempted_command TEXT, server_response TEXT, next_retry_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch())
    );
    INSERT INTO pending_operations (type, folder_path, uid, status, retry_count, last_error, attempted_command, server_response, created_at)
      VALUES ('move', 'INBOX', 12, 'failed', 3, '${RAW_REFUSAL}', 'UID MOVE 12 "Clients"', 'NO [TRYCREATE] no such mailbox', 1000);
  `);
  const insert = db.prepare(`
    INSERT INTO pending_sends (id, payload, status, retry_count, last_error, next_retry_at, scheduled_at,
      created_at, updated_at, smtp_accepted, sent_append_pending, raw_mime, sent_message_id)
    VALUES (@id, @payload, @status, @retry, @error, @next, NULL, 1000, 2000, @accepted, @appendPending, @mime, @mid)
  `);
  const row = (id: number, status: string, error: string | null, over: Partial<Record<string, unknown>> = {}) =>
    insert.run({
      id, status, error, payload: `{"to":["${RECIPIENT}"],"subject":"s${id}"}`, retry: id, next: 3000 + id,
      accepted: 0, appendPending: 0, mime: null, mid: null, ...over,
    });
  row(1, 'failed', RAW_REFUSAL);
  row(2, 'pending', RAW_TIMEOUT);
  // Crashed mid-send: the queue puts it back to 'pending' when it loads.
  row(3, 'executing', RAW_TIMEOUT);
  row(4, 'append_pending', RAW_APPEND, { accepted: 1, appendPending: 1, mime: 'MIME', mid: '<m4@x>' });
  // Delivered but marked failed by some older path: still delivered.
  row(5, 'failed', RAW_APPEND, { accepted: 1, appendPending: 1, mime: 'MIME', mid: '<m5@x>' });
  row(6, 'pending', null);
  row(7, 'failed', '');
  row(8, 'pending', SEND_ATTEMPT_FAILED_MESSAGE);
  return db;
}

const manager = (db: Database.Database): MigrationManager => {
  const m = new MigrationManager(db);
  m.register(outboxErrorText);
  return m;
};

const errors = (db: Database.Database): Array<[number, string | null]> =>
  (db.prepare('SELECT id, last_error FROM pending_sends ORDER BY id').all() as Array<{ id: number; last_error: string | null }>)
    .map((r) => [r.id, r.last_error]);

/** Every column of every send but its error: what the migration must leave alone. */
const everythingElse = (db: Database.Database): unknown[] =>
  db.prepare(`SELECT id, payload, status, retry_count, next_retry_at, scheduled_at, created_at, updated_at,
    smtp_accepted, sent_append_pending, raw_mime, sent_message_id FROM pending_sends ORDER BY id`).all();

const operations = (db: Database.Database): unknown[] => db.prepare('SELECT * FROM pending_operations ORDER BY id').all();

const rewordLines = () => logs.containing('Outbox error text (v108)');

describe('v108 outbox error text', () => {
  // Breaks: an upgraded Outbox still shows the server's reply (the rejected
  // recipient, the host), or a sentence that does not match the row's state —
  // "will try again" on a send given up on, "could not be sent" on one delivered.
  it("replaces each stored text with today's sentence for the row's state", () => {
    const db = v107Db();
    const before = everythingElse(db);

    manager(db).migrate();

    expect(manager(db).getCurrentVersion()).toBe(108);
    expect(errors(db)).toEqual([
      [1, SEND_NOT_SENT_MESSAGE],
      [2, SEND_ATTEMPT_FAILED_MESSAGE],
      [3, SEND_ATTEMPT_FAILED_MESSAGE],
      [4, SENT_COPY_PENDING_MESSAGE],
      [5, SENT_COPY_PENDING_MESSAGE],
      // Never failed: nothing to say, and nothing is invented.
      [6, null],
      [7, ''],
      [8, SEND_ATTEMPT_FAILED_MESSAGE],
    ]);
    // Only the text moved: no send is re-armed, re-timed or re-sent by the upgrade.
    expect(everythingElse(db)).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pending_sends WHERE last_error LIKE ?').get(`%${RECIPIENT}%`)).toEqual({ n: 0 });
  });

  // Breaks: the upgrade rewrites the IMAP queue's rows, whose stored detail the
  // Failed actions list words at read time (failedActionText) and the queue needs.
  it('leaves the IMAP operation queue as it was', () => {
    const db = v107Db();
    const before = operations(db);

    manager(db).migrate();

    expect(operations(db)).toEqual(before);
  });

  // Breaks: the log line that reports the upgrade quotes the text it replaced —
  // a release app.log is attached to bug reports.
  it('logs how many rows it reworded and none of their old text', () => {
    manager(v107Db()).migrate();

    expect(rewordLines()).toEqual([expect.stringContaining('5 row(s) reworded')]);
    expect(logs.containing('sentinel')).toEqual([]);
    expect(logs.containing('550')).toEqual([]);
  });

  // Breaks: a step re-run after an interrupted upgrade (or after a rollback)
  // fails, or rewrites rows that already say their sentence.
  it('re-running the step changes nothing', () => {
    const db = v107Db();
    manager(db).migrate();
    const after = errors(db);
    const lines = rewordLines().length;

    expect(() => outboxErrorText.up(db, {})).not.toThrow();

    expect(errors(db)).toEqual(after);
    expect(rewordLines()).toHaveLength(lines);
  });

  // The old text is gone on purpose: rolling back keeps the sentences (an older
  // build shows them as it would any error text), and the step re-applies.
  it('rolls back without restoring anything and re-applies cleanly', () => {
    const db = v107Db();
    manager(db).migrate();
    const after = errors(db);

    manager(db).rollback(107);
    expect(manager(db).getCurrentVersion()).toBe(107);
    expect(errors(db)).toEqual(after);

    manager(db).migrate();
    expect(manager(db).getCurrentVersion()).toBe(108);
    expect(errors(db)).toEqual(after);
  });

  // Breaks: a fresh install fails the chain or logs a reword it did not do; or
  // the step runs again later over text today's code wrote.
  it('a fresh install reaches v108 with nothing reworded, and later rows keep their text', () => {
    const db = newMigratedDb();
    databases.push(db);

    // The whole chain runs here, so later migrations (v109 on) move past 108.
    expect(createMigrationManager(db).getCurrentVersion()).toBeGreaterThanOrEqual(108);
    expect(rewordLines()).toEqual([]);

    const specific = 'The server did not accept this message (reply code 550).';
    db.prepare("INSERT INTO pending_sends (payload, status, last_error) VALUES ('{}', 'failed', ?)").run(specific);
    createMigrationManager(db).migrate();
    expect(errors(db)).toEqual([[1, specific]]);
  });

  // Breaks: a database without an outbox, or one whose outbox predates the
  // v55 delivery markers, stops the whole chain on "no such table/column" —
  // and a stopped chain strands every later migration for good.
  it('runs on a database with no outbox, and on an outbox without the delivery markers', () => {
    const empty = openTestDb();
    databases.push(empty);
    expect(() => outboxErrorText.up(empty, {})).not.toThrow();

    const old = openTestDb();
    databases.push(old);
    old.exec(`
      CREATE TABLE pending_sends (id INTEGER PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL, last_error TEXT);
      INSERT INTO pending_sends VALUES (1, '{}', 'append_pending', '${RAW_APPEND}'), (2, '{}', 'failed', '${RAW_REFUSAL}'), (3, '{}', 'pending', '${RAW_TIMEOUT}');
    `);
    outboxErrorText.up(old, {});
    expect(errors(old)).toEqual([[1, SENT_COPY_PENDING_MESSAGE], [2, SEND_NOT_SENT_MESSAGE], [3, SEND_ATTEMPT_FAILED_MESSAGE]]);
  });
});
