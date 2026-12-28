import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EMPTY_BODY, type EmailRecord, type FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { createMigrationManager, emailEmptyBodyAndAutoReply } from '../../src/migrations';
import { SQLiteStorage } from '../../src/sqlite-storage';
import { newMigratedDb } from '../../src/test-support/test-db';

/**
 * Storage side of v109: `body_empty` (the message was read and has no text) and
 * `auto_reply` (a program sent it).
 *
 * What this protects: an attachment-only mail has to look downloaded to every
 * queue that asks "whose body is missing?", or it is fetched from the server
 * again on every tick for ever; and the reader needs the fact itself to say
 * "This message has no text".
 */
const T0 = 1_760_000_000;

const email = (over: Partial<EmailRecord> & { id: string }): EmailRecord => ({
  messageId: `<${over.id}@example.test>`, threadId: `thread-${over.id}`, folderId: 'f-inbox', uid: 1, tags: '|INBOX|',
  subject: 'S', fromAddress: 'ann@brand.example', fromName: null, toAddress: 'me@example.test', toNames: null,
  ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null, date: T0, receivedDate: T0,
  cleanBody: '', rawBody: '', contentType: 'text', contentHash: `hash-${over.id}`, inReplyTo: null, references: null,
  priority: null, hasAttachments: false, attachmentCount: 0, attachmentNames: null, attachmentSizes: null,
  hasEmbedding: false, embeddingLastGenerated: null, createdAt: T0, updatedAt: T0, ...over,
});

describe('SQLiteStorage round-trips the v109 columns', () => {
  let dir: string;
  let storage: SQLiteStorage;
  const inbox: FolderRecord = {
    id: 'f-inbox', name: 'INBOX', path: 'INBOX', parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
    totalCount: 0, unreadCount: 0, specialUse: '\\Inbox', subscribed: true, createdAt: T0, updatedAt: T0,
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sarv-empty-body-'));
    storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
    await storage.initialize();
    await storage.syncFolders([inbox]);
  });

  afterEach(async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Breaks: the reader cannot tell an empty message from one still to be
  // downloaded, on the open message or on the list row behind it.
  it('keeps both facts through insert, update, the full row and the list row', async () => {
    await storage.insertEmail(email({ id: 'bounce', autoReply: true }));
    await storage.insertEmail(email({ id: 'person', autoReply: false }));
    await storage.insertEmail(email({ id: 'old' })); // an older caller sends neither
    await storage.updateEmail('bounce', { rawBody: EMPTY_BODY, cleanBody: '', bodyEmpty: true });

    expect(await storage.getEmail('bounce')).toMatchObject({ bodyEmpty: true, autoReply: true, hasBody: true });
    expect(await storage.getEmail('person')).toMatchObject({ bodyEmpty: false, autoReply: false });
    expect(await storage.getEmail('old')).toMatchObject({ bodyEmpty: false, autoReply: null });
    const rows = await storage.getEmailsByFolder('f-inbox', { limit: 10, offset: 0 });
    expect(rows.find((row) => row.id === 'bounce')).toMatchObject({ bodyEmpty: true, hasBody: true });

    await storage.updateEmail('bounce', { rawBody: 'text', cleanBody: 'text', bodyEmpty: false, autoReply: false });
    expect(await storage.getEmail('bounce')).toMatchObject({ bodyEmpty: false, autoReply: false });
  });

  // Breaks: every scan and photo in the mailbox is downloaded again on every
  // prefetch tick, and "N mails still to download" never reaches zero.
  it('does not queue a read-and-empty message for download, unlike one never fetched', async () => {
    await storage.insertEmail(email({ id: 'empty' }));
    await storage.insertEmail(email({ id: 'never' }));
    await storage.updateEmail('empty', { rawBody: EMPTY_BODY, cleanBody: '', bodyEmpty: true });

    expect(storage.getEmailIdsWithoutBody()).toEqual(['never']);
    expect(storage.countEmailsWithoutBody()).toBe(1);
  });

  // Breaks: all empty mails share one content hash, so anything that treats the
  // hash as "same content" takes one scan for another.
  it('does not give empty messages a shared content hash', async () => {
    await storage.insertEmail(email({ id: 'a' }));
    await storage.insertEmail(email({ id: 'b' }));
    for (const id of ['a', 'b']) await storage.updateEmail(id, { rawBody: EMPTY_BODY, cleanBody: '', bodyEmpty: true });
    expect((await storage.getEmail('a'))?.contentHash).toBe('hash-a');
    expect((await storage.getEmail('b'))?.contentHash).toBe('hash-b');
  });
});

describe('v109 on a mailbox that already has mail', () => {
  let db: Database.Database;
  let newest: number;
  afterEach(() => db.close());

  /** A v108 mailbox with `count` messages, bodies included. */
  const mailboxAt108 = (count: number): void => {
    db = newMigratedDb();
    newest = createMigrationManager(db).getCurrentVersion();
    db.exec('ALTER TABLE emails DROP COLUMN body_empty; ALTER TABLE emails DROP COLUMN auto_reply; DELETE FROM schema_version WHERE version >= 109;');
    db.exec("INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES ('t', 's', '<0@x>', '<0@x>', 1)");
    db.exec("INSERT INTO folders (id, name, path) VALUES ('f', 'INBOX', 'INBOX')");
    db.transaction(() => {
      const row = db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, from_address, date, clean_body, raw_body, content_type, content_hash)
        VALUES (?, ?, 't', 'f', ?, '|INBOX|', 'ann@brand.example', ?, '', '', 'text', ?)`);
      const body = db.prepare('INSERT INTO email_bodies (email_id, clean_body, raw_body) VALUES (?, ?, ?)');
      for (let i = 0; i < count; i++) {
        row.run(`e${i}`, `<${i}@x>`, i + 1, T0 + i, `h${i}`);
        body.run(`e${i}`, `body ${i}`, i % 3 === 0 ? '' : `body ${i}`);
      }
    })();
  };
  const everything = () => db.prepare(`SELECT COUNT(*) AS n, SUM(body_empty) AS empty, COUNT(auto_reply) AS known,
    SUM(uid) AS uids, SUM(date) AS dates, COUNT(DISTINCT message_id) AS ids FROM emails`).get();
  const bodies = () => db.prepare('SELECT COUNT(*) AS n, SUM(LENGTH(clean_body)) AS clean, SUM(LENGTH(raw_body)) AS raw FROM email_bodies').get();

  // Breaks: the update stops half way on a big mailbox, or a second launch
  // changes mail the first one had already moved over.
  it('runs on a large mailbox, twice, with the same result', () => {
    mailboxAt108(20_000);
    const before = bodies();

    createMigrationManager(db).migrate();
    const first = everything();
    expect(first).toMatchObject({ n: 20_000, empty: 0, known: 0, ids: 20_000 });

    createMigrationManager(db).migrate();
    emailEmptyBodyAndAutoReply.up(db); // and the step itself, as after a crash before it was recorded
    expect(everything()).toEqual(first);
    expect(bodies()).toEqual(before);
    expect(createMigrationManager(db).getCurrentVersion()).toBe(newest);
  }, heavyTestTimeout(1_500));

  const recheck = () => db.prepare("SELECT key, value FROM email_body_metrics_state WHERE key LIKE '%_recheck' ORDER BY key").all();

  // Breaks: old scans and unlisted PDFs are never looked at again, or a new
  // account (or a second launch) walks the whole mailbox for nothing.
  it('asks for the one-time look only where old mail is, and never restarts it', () => {
    db = newMigratedDb();
    emailEmptyBodyAndAutoReply.up(db);
    expect(recheck()).toEqual([]);
    db.close();

    mailboxAt108(3);
    createMigrationManager(db).migrate();
    expect(recheck()).toEqual([{ key: 'inline_files_recheck', value: '' }, { key: 'source_bodies_recheck', value: '' }]);

    db.exec("UPDATE email_body_metrics_state SET value = 'done' WHERE key = 'inline_files_recheck'");
    emailEmptyBodyAndAutoReply.up(db);
    expect(recheck()).toEqual([{ key: 'inline_files_recheck', value: 'done' }, { key: 'source_bodies_recheck', value: '' }]);
  });

  // Breaks: going back a version leaves facts an older build would keep but never
  // update, and coming forward again shows them as true.
  it('goes back and forward without losing a message', () => {
    mailboxAt108(3);
    const manager = createMigrationManager(db);
    manager.migrate();
    db.exec("UPDATE emails SET body_empty = 1, auto_reply = 1 WHERE id = 'e1'");

    manager.rollback(108);
    expect(everything()).toMatchObject({ n: 3, empty: 0, known: 0 });
    manager.migrate();
    expect(everything()).toMatchObject({ n: 3, empty: 0, known: 0 });
  });
});
