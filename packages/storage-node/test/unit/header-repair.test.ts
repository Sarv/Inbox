// The header repair's storage side: which stored rows are read again, in what
// order, and what a repaired row changes. Real SQLite, full production schema.
//
// What breaks if a test here fails: a repair that skips mail, starts over at
// every launch, overwrites a draft the user is still writing, or fixes a
// subject in the mail while the conversation list and search keep the broken one.

/* eslint-disable import/order -- the facade import must come after the
   `Module._load` patch (see the note in sqlite-storage-emails.test.ts). */
import { mkdtempSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HEADER_REPAIR_START, type HeaderRepairState, type RepairedHeaderRow } from '../../src/header-repair';
import * as emailRepoModule from '../../src/repositories/email-repository';
import { TestDatabaseCtor } from '../../src/test-support/test-db';

vi.mock('better-sqlite3', () => ({ default: TestDatabaseCtor }));

const nodeModule = Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown };
const originalModuleLoad = nodeModule._load;
nodeModule._load = function (request, parent, isMain) {
  if (request === './repositories/email-repository') return emailRepoModule;
  return originalModuleLoad.call(this, request, parent, isMain);
};

// eslint-disable-next-line import/first
import { SQLiteStorage } from '../../src/sqlite-storage';
/* eslint-enable import/order */

const T0 = 1_700_000_000;
/** Later than every row stored in these tests: the "new version" starts here. */
const LATER = 4_000_000_000;

let dir = '';
let s: SQLiteStorage;
const db = (): Database.Database => (s as unknown as { db: Database.Database }).db;

const folder = (id: string, path: string, specialUse: string | null = null): FolderRecord => ({
  id, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
  totalCount: 0, unreadCount: 0, specialUse, subscribed: true, createdAt: T0, updatedAt: T0,
});

const email = (id: string, over: Partial<EmailRecord> = {}): EmailRecord => ({
  id, messageId: `<${id}@x.test>`, threadId: `t-${id}`, folderId: 'f-inbox', uid: 1, tags: '|INBOX|',
  subject: `Subject ${id}`, fromAddress: 'remi@x.test', fromName: 'Rmi', toAddress: 'me@x.test', toNames: 'Me',
  ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null, date: T0, receivedDate: T0,
  cleanBody: 'body', rawBody: 'body', contentType: 'text', contentHash: `h-${id}`, inReplyTo: null, references: null,
  priority: null, hasAttachments: false, attachmentCount: 0, attachmentNames: null, attachmentSizes: null,
  hasEmbedding: false, embeddingLastGenerated: null, createdAt: T0, updatedAt: T0, ...over,
});

const repaired = (id: string, over: Partial<RepairedHeaderRow> = {}): RepairedHeaderRow => ({
  id, subject: `Subject ${id}`, fromName: 'R\u00E9mi', toNames: 'Me', ccNames: null, bccNames: null, replyTo: null, ...over,
});

const ids = (state: HeaderRepairState & { done: false }, limit = 50, before = LATER) => {
  const { rows, next } = s.getHeaderRepairRows(state, before, limit);
  return { ids: rows.map((r) => r.id), next };
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'header-repair-'));
  s = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await s.initialize();
  await s.syncFolders([folder('f-inbox', 'INBOX', '\\Inbox'), folder('f-drafts', 'Entw\u00FCrfe', '\\Drafts'), folder('f-work', 'Work')]);
});
afterEach(async () => {
  // Contact extraction runs behind insertEmailBatch; let it end before the handle goes.
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('which rows come next', () => {
  it('walks every row once, newest first, also through rows of the same second', async () => {
    await s.insertEmailBatch([
      email('old', { uid: 1, date: T0 }), email('new', { uid: 2, date: T0 + 9, folderId: 'f-work', tags: '|Work|' }),
      email('same-a', { uid: 3, date: T0 + 5 }), email('same-b', { uid: 4, date: T0 + 5 }), email('same-c', { uid: 5, date: T0 + 5 }),
    ]);
    const seen: string[] = [];
    let state: HeaderRepairState = HEADER_REPAIR_START;
    for (let i = 0; i < 10 && !state.done; i++) {
      const step = ids(state, 2);
      seen.push(...step.ids);
      s.saveHeaderRepair([], step.next); // and continues from what was stored
      state = s.getHeaderRepairState()!;
    }
    expect(seen).toEqual(['new', 'same-c', 'same-b', 'same-a', 'old']);
    expect(state).toEqual({ done: true });
  });

  it('hands over what a row says today, with its folder and UID', async () => {
    await s.insertEmail(email('a', { uid: 7, folderId: 'f-work', tags: '|Work|', replyTo: 'desk@x.test' }));
    expect(s.getHeaderRepairRows(HEADER_REPAIR_START, LATER, 5).rows).toEqual([{
      id: 'a', uid: 7, folderPath: 'Work', messageId: '<a@x.test>', subject: 'Subject a', fromAddress: 'remi@x.test', fromName: 'Rmi',
      toAddress: 'me@x.test', toNames: 'Me', ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: 'desk@x.test',
    }]);
  });

  // A draft's subject is what the user typed, and can be newer here than on the
  // server; a row with no UID cannot be asked about; a row this version stored
  // was read rightly.
  it('leaves out drafts, rows the server never numbered, and new rows', async () => {
    await s.insertEmailBatch([
      email('draft-tag', { uid: 1, tags: '|INBOX|draft|' }), email('draft-folder', { uid: 2, folderId: 'f-drafts', tags: '|Entw\u00FCrfe|' }),
      email('local', { uid: 0 }), email('no-uid', { uid: null as unknown as number }), email('kept', { uid: 5 }),
    ]);
    expect(ids(HEADER_REPAIR_START).ids).toEqual(['kept']);
    expect(ids(HEADER_REPAIR_START, 50, T0).ids).toEqual([]);
  });

  // The position moves past rows with nothing to repair, a bounded number at a
  // time: thousands of them in one read would freeze the window.
  it('moves on through a long run of rows with nothing to do', async () => {
    const many = Array.from({ length: 510 }, (_, i) => email(`n${String(i).padStart(3, '0')}`, { uid: 0, date: T0 + 1000 - i }));
    await s.insertEmailBatch([...many, email('last', { uid: 5, date: T0 })]);
    const first = ids(HEADER_REPAIR_START);
    expect(first.ids).toEqual([]);
    expect(first.next).toEqual({ done: false, date: T0 + 501, id: 'n499', tries: 0 });
    const second = ids(first.next as HeaderRepairState & { done: false });
    expect(second).toEqual({ ids: ['last'], next: { done: true } });
  });
});

describe('what the state says', () => {
  it('starts as unknown, and is the done mark in the end', () => {
    expect(s.getHeaderRepairState()).toBeNull();
    expect(s.isHeaderRepairDone()).toBe(false);
    s.saveHeaderRepair([], { done: false, date: 5, id: 'x', tries: 2 });
    expect(s.getHeaderRepairState()).toEqual({ done: false, date: 5, id: 'x', tries: 2 });
    expect(s.isHeaderRepairDone()).toBe(false);
    s.saveHeaderRepair([], { done: true });
    expect(s.isHeaderRepairDone()).toBe(true);
  });

  // A value nobody can read means "start over", never "done": names would be
  // refreshed from rows that are still damaged.
  it.each(['not json', '{}', 'null', '{"done":"yes"}', '{"done":false,"date":"x","id":"a"}'])('starts over from %s', (value) => {
    db().prepare("INSERT INTO read_model_state(key, value) VALUES ('header_repair', ?)").run(value);
    expect(s.getHeaderRepairState()).toBeNull();
    expect(s.isHeaderRepairDone()).toBe(false);
  });

  // And a store that cannot be read is not an answer at all.
  it('throws when the database cannot be read', () => {
    db().exec('DROP TABLE read_model_state');
    expect(() => s.isHeaderRepairDone()).toThrow();
  });

  it('keeps a state without a count of tries', () => {
    db().prepare("INSERT INTO read_model_state(key, value) VALUES ('header_repair', ?)").run('{"done":false,"date":5,"id":"a"}');
    expect(s.getHeaderRepairState()).toEqual({ done: false, date: 5, id: 'a', tries: 0 });
  });
});

describe('evidence of the damage', () => {
  it('counts subjects with a cut-off letter, and only those', async () => {
    await s.insertEmailBatch([
      email('apostrophe', { subject: 'Season\u0019s Greetings' }), email('dash', { subject: 'ET \u0013 Times' }), email('emoji', { subject: '<\u0089 New year' }),
      email('plain', { subject: 'Hello' }), email('right', { subject: 'Season\u2019s \u{1F389} \u0928\u092E caf\u00E9' }), email('folded', { subject: 'a\tb' }),
    ]);
    expect(s.getHeaderRepairEvidence(LATER)).toEqual({ olderMail: true, damagedSubjects: 3 });
  });

  // An account added with this version has no old mail: nothing is read again.
  it('finds no older mail in an account of this version', async () => {
    await s.insertEmail(email('a', { subject: '\u0019' }));
    expect(s.getHeaderRepairEvidence(T0)).toEqual({ olderMail: false, damagedSubjects: 0 });
  });
});

describe('writing repaired rows', () => {
  it('fixes the row, its conversation, search and the key a reply finds it by', async () => {
    await s.insertEmail(email('a', { subject: 'Season\u0019s Greetings' }));
    await s.insertEmail(email('b', { subject: 'Re: Season\u0019s Greetings', threadId: 't-a', inReplyTo: '<a@x.test>', date: T0 + 60, fromName: 'Bob' }));
    const readModel = (s as unknown as { readModel: { catchUp: () => void } }).readModel;
    readModel.catchUp();
    const written = s.saveHeaderRepair([
      repaired('a', { subject: 'Season\u2019s Greetings \u0928\u092E\u0938\u094D\u0924\u0947', replyTo: 'x@x.test, y@x.test' }),
      repaired('b', { subject: 'Re: Season\u2019s Greetings', fromName: 'B\u00F6b' }),
    ], { done: true });
    expect(written).toBe(2);

    const row = (await s.getEmail('a'))!;
    expect(row).toMatchObject({ subject: 'Season\u2019s Greetings \u0928\u092E\u0938\u094D\u0924\u0947', fromName: 'R\u00E9mi', replyTo: 'x@x.test, y@x.test', fromAddress: 'remi@x.test' });
    expect(db().prepare('SELECT subject FROM threads WHERE id = ?').get(row.threadId)).toEqual({ subject: row.subject });
    expect((await s.searchEmails({ query: '\u0928\u092E\u0938\u094D\u0924\u0947' })).map((e) => e.id)).toEqual(['a']);
    expect(db().prepare("SELECT subject_norm FROM email_thread_keys WHERE email_id = 'b'").get()).toEqual({ subject_norm: 'season\u2019s greetings' });

    // The names a conversation is listed under follow with the read model.
    readModel.catchUp();
    expect(db().prepare('SELECT first_sender, last_sender FROM threads WHERE id = ?').get(row.threadId)).toEqual({ first_sender: 'R\u00E9mi', last_sender: 'B\u00F6b' });
  });

  // The key moves a message into the next thread repair's window; doing that
  // for every row read again would re-thread the whole mailbox.
  it('leaves the key of a row alone when only a name changed', async () => {
    await s.insertEmail(email('a'));
    db().prepare('UPDATE email_thread_keys SET created_at = 5').run();
    s.saveHeaderRepair([repaired('a')], { done: true });
    expect(db().prepare('SELECT created_at FROM email_thread_keys').get()).toEqual({ created_at: 5 });
  });

  it('passes over a row deleted meanwhile', () => {
    expect(s.saveHeaderRepair([repaired('gone')], { done: true })).toBe(0);
  });

  // Rows and position are one unit. A position stored without its rows would
  // skip that mail for good.
  it('writes nothing, and keeps the old position, when the write fails half way', async () => {
    await s.insertEmailBatch([email('a'), email('b')]);
    s.saveHeaderRepair([], { done: false, date: 9, id: 'before', tries: 0 });
    db().exec("CREATE TRIGGER disk_full BEFORE UPDATE OF from_name ON emails WHEN new.id = 'b' BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    expect(() => s.saveHeaderRepair([repaired('a'), repaired('b')], { done: true })).toThrow();
    expect((await s.getEmail('a'))!.fromName).toBe('Rmi');
    expect(s.getHeaderRepairState()).toMatchObject({ done: false, id: 'before' });
  });

  // Newest first through the date index: a sort of the whole mail table at
  // every step would block the window on a large mailbox.
  it('reads through the date index, never a sort of the whole table', () => {
    const asked: string[] = [];
    const prepare = db().prepare.bind(db());
    vi.spyOn(db(), 'prepare').mockImplementation((sql: string) => { asked.push(sql); return prepare(sql); });
    s.getHeaderRepairRows(HEADER_REPAIR_START, LATER, 5);
    const walk = asked.find((sql) => sql.includes('CROSS JOIN'))!;
    const plan = (prepare(`EXPLAIN QUERY PLAN ${walk}`).all({ date: 9, id: 'x' }) as Array<{ detail: string }>).map((r) => r.detail).join('\n');
    expect(plan).toContain('idx_emails_date');
    expect(plan).not.toMatch(/SCAN e\b(?! USING INDEX)/);
  });
});
