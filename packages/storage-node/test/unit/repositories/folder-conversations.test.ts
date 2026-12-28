/**
 * A folder as the window lists it: pages of conversations, each with its
 * messages in that folder.
 *
 * What breaks if this file goes red: "1-25 of 5" over 25 rows, one conversation
 * on two pages, mail in no page at all, or an action on a Trash row that reaches
 * the copy in the Inbox.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ReadModelMaintainer } from '../../../src/read-model-maintainer';
import { EmailRepository, folderConversationsSql, newestInFolder } from '../../../src/repositories/email-repository';
import { newMigratedDb } from '../../../src/test-support/test-db';

let db: Database.Database;
let repo: EmailRepository;
let uid = 0;

/** One message: its conversation, its tags and its date. */
function add(id: string, thread: string, tags: string, date: number): void {
  db.prepare(`INSERT OR IGNORE INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES (?, 'T', '<a>', '<a>', 0)`).run(thread);
  db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, subject, from_address, from_name, to_address, date, received_date,
      clean_body, raw_body, content_type, content_hash)
    VALUES (?, ?, ?, 'f-projects', ?, ?, 'S', 'a@example.test', 'A', 'me@example.test', ?, ?, 'body', 'body', 'text', ?)`)
    .run(id, `<${id}@example.test>`, thread, ++uid, tags, date, date, `h-${id}`);
}

const build = () => new ReadModelMaintainer(() => db).backfillNow();
const page = (folder: string, limit: number, offset = 0) => repo.getFolderConversations(folder, { limit, offset }).map((row) => row.id);

beforeEach(() => {
  db = newMigratedDb();
  const folder = db.prepare('INSERT INTO folders (id, name, path) VALUES (?, ?, ?)');
  for (const path of ['INBOX', 'Projects', 'Projects/Alpha', 'Trash', 'Sent']) folder.run(`f-${path.toLowerCase()}`, path, path);
  repo = new EmailRepository(() => db);
});
afterEach(() => { delete process.env.SARVINBOX_READMODEL_READS; db.close(); });

// Both ways of reading must show the same mail: the second one serves a mailbox
// whose read model is still being built.
describe.each([['from the read model', undefined], ['before the read model is ready', '0']])('a folder read %s', (_name, reads) => {
  beforeEach(() => { if (reads) process.env.SARVINBOX_READMODEL_READS = reads; });

  // Breaks: R-26 / SET-D15. A page is 25 mails and 10 rows, and the conversation
  // at its end is on the next page again.
  it('is cut and counted by conversation, and no conversation is on two pages', () => {
    for (let i = 0; i < 6; i++) {
      add(`t${i}-a`, `t${i}`, '|Projects|', 1000 - i * 10);
      add(`t${i}-b`, `t${i}`, '|Projects|read|', 999 - i * 10);
    }
    add('other', 't-other', '|INBOX|', 5000);
    build();

    expect(repo.countFolderConversations('Projects')).toBe(6);
    expect(page('Projects', 2)).toEqual(['t0-a', 't0-b', 't1-a', 't1-b']);
    expect(page('Projects', 2, 2)).toEqual(['t2-a', 't2-b', 't3-a', 't3-b']);
    expect(page('Projects', 2, 4)).toEqual(['t4-a', 't4-b', 't5-a', 't5-b']);
    expect(page('Projects', 2, 6)).toEqual([]);
  });

  // Breaks: "Delete forever" on a Trash row takes the message still in the Inbox
  // with it, and the row in Projects shows a reply that is in Sent.
  it('gives the messages in the folder only', () => {
    add('kept', 't1', '|INBOX|', 300);
    add('thrown', 't1', '|Trash|', 200);
    add('filed', 't2', '|Projects|', 100);
    add('reply', 't2', '|Sent|', 400);
    add('gone', 't2', '|Projects|Trash|', 450);
    build();

    expect(page('Trash', 10)).toEqual(['gone', 'thrown']);
    expect(page('Projects', 10)).toEqual(['filed']);
    expect(repo.countFolderConversations('Trash')).toBe(2);
    expect(repo.countFolderConversations('Projects')).toBe(1);
  });

  // Breaks: a page is cut by the newest message anywhere and shown by the newest
  // one here, so page 2 holds newer mail than page 1.
  it('is in the order of the date its rows show', () => {
    // Answered yesterday, filed last year.
    add('old', 't-old', '|Projects|', 100);
    add('old-reply', 't-old', '|Sent|', 900);
    add('new', 't-new', '|Projects|', 500);
    add('mid', 't-mid', '|Projects|', 300);
    // Two of the same second: the order must still be the same on every read.
    add('same-1', 't-same-1', '|Projects|', 200);
    add('same-2', 't-same-2', '|Projects|', 200);
    build();

    const all = page('Projects', 10);
    expect(all).toEqual(['new', 'mid', 'same-2', 'same-1', 'old']);
    expect([0, 1, 2, 3, 4].flatMap((offset) => page('Projects', 1, offset))).toEqual(all);
  });

  // Breaks: a snoozed mail stays in its folder (or counts there) until its time, or
  // comes back three weeks down the list, where nobody sees that it did.
  it('leaves out mail that is snoozed, and puts it on top when it is back', () => {
    const snoozed = db.prepare("UPDATE emails SET tags = tags || 'snoozed|', snooze_until = 5000, snooze_original_tags = tags WHERE id = ?");
    add('asleep', 't1', '|Projects|', 900);
    add('asleep-too', 't2', '|Projects|', 800);
    add('awake', 't2', '|Projects|', 100);
    add('back', 't3', '|Projects|was_snoozed|', 50);
    add('other', 't4', '|Projects|', 700);
    snoozed.run('asleep');
    snoozed.run('asleep-too');
    db.prepare("UPDATE emails SET snooze_until = 4000 WHERE id = 'back'").run();
    build();

    expect(page('Projects', 10)).toEqual(['back', 'other', 'awake']);
    expect(repo.countFolderConversations('Projects')).toBe(3);
    expect([0, 1, 2].flatMap((offset) => page('Projects', 1, offset))).toEqual(['back', 'other', 'awake']);
  });

  // Breaks: on a server with its own names for Trash and Spam, deleted mail stays in the
  // folder it was deleted from, and Trash shows only a part of it.
  it("knows the account's own Trash and Spam", () => {
    const folder = db.prepare('INSERT INTO folders (id, name, path) VALUES (?, ?, ?)');
    folder.run('f-own-trash', 'Trash', 'INBOX.Trash');
    folder.run('f-own-spam', 'spam', 'INBOX.spam');
    add('kept', 't1', '|Projects|', 100);
    add('deleted', 't2', '|Projects|INBOX.Trash|', 200);
    add('junk', 't3', '|Projects|INBOX.spam|', 300);
    build();

    expect(page('Projects', 10)).toEqual(['kept']);
    expect(repo.countFolderConversations('Projects')).toBe(1);
    expect(page('INBOX.Trash', 10)).toEqual(['deleted']);
    expect(page('INBOX.spam', 10)).toEqual(['junk']);
    expect([repo.countFolderConversations('INBOX.Trash'), repo.countFolderConversations('INBOX.spam')]).toEqual([1, 1]);
  });

  // Breaks: a folder lists the mail of the folder inside it.
  it('is this folder, not one whose name begins the same', () => {
    add('a', 't1', '|Projects/Alpha|', 100);
    build();
    expect(page('Projects', 10)).toEqual([]);
    expect(repo.countFolderConversations('Projects')).toBe(0);
    expect(page('Projects/Alpha', 10)).toEqual(['a']);
    expect(page('Nowhere', 10)).toEqual([]);
    expect(repo.countFolderConversations('Nowhere')).toBe(0);
  });
});

// Breaks (LT-033): the Trash row of a deleted reply names somebody else and counts the living
// mail, and opening it shows that living mail beside "Delete forever", never the deleted one.
describe.each([
  ['Trash', 'Trash', 'f-trash'], ['INBOX.Trash', 'Trash', 'f-own'], ['Papierkorb', 'Papierkorb', 'f-own'], ['INBOX.spam', 'spam', 'f-own'],
])('a conversation of which %s holds a part', (path, name, id) => {
  const by = (email: string, sender: string) => db.prepare('UPDATE emails SET from_name = ? WHERE id = ?').run(sender, email);
  const opened = async (thread: string, from?: string) => (await repo.getByThread(thread, from)).map((row) => row.id);
  beforeEach(() => {
    if (id === 'f-own') {
      db.prepare('INSERT INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)')
        .run(id, name, path, name === 'spam' ? '\\Junk' : '\\Trash');
    }
    add('first', 't1', '|INBOX|', 100);
    add('second', 't1', `|${path}|`, 200);
    add('third', 't1', '|INBOX|', 300);
    add('own', 't1', '|Sent|', 400);
    by('first', 'Mei'); by('second', 'Tom'); by('third', 'Mei'); by('own', 'Asha');
    build();
  });

  it('is opened there as what is there, and anywhere else without it', async () => {
    expect(await opened('t1', path)).toEqual(['second']);
    expect(await opened('t1')).toEqual(['first', 'third', 'own']);
    // Another folder has no say: only Trash and Spam hold mail that is hidden elsewhere.
    expect(await opened('t1', 'INBOX')).toEqual(['first', 'third', 'own']);
    // Restored a moment ago: the conversation, not nothing.
    db.prepare("UPDATE emails SET tags = '|INBOX|' WHERE id = 'second'").run();
    expect(await opened('t1', path)).toEqual(['first', 'second', 'third', 'own']);
  });

  it('lists it there without the count and the names of the rest', () => {
    const [row] = repo.getFolderConversations(path, { limit: 10, offset: 0 });
    expect(row).toMatchObject({ id: 'second', fromName: 'Tom' });
    expect([row.threadMessageCount, row.threadFirstSender, row.threadLastSender]).toEqual([undefined, undefined, undefined]);
    // In the Inbox the row speaks for the whole conversation, as before.
    expect(repo.getFolderConversations('INBOX', { limit: 10, offset: 0 })[0])
      .toMatchObject({ threadMessageCount: 3, threadFirstSender: 'Mei', threadLastSender: 'Asha' });
  });

  it('is whole when all of it is there, in the order it was written', async () => {
    add('b', 't2', `|${path}|`, 60);
    add('a', 't2', `|${path}|`, 50);
    build();
    expect(await opened('t2', path)).toEqual(['a', 'b']);
    expect(await opened('t2')).toEqual(['a', 'b']);
  });
});

describe('newestInFolder', () => {
  const rows = (...list: Array<[string, number | null, number]>) =>
    list.map(([thread_id, own_date, last_message_date]) => ({ thread_id, own_date, last_message_date }));

  // Breaks: opening a folder of 50,000 conversations reads every one of them,
  // and the window stands still.
  it('stops as soon as no later conversation can be on the page', () => {
    let read = 0;
    function* folder() {
      for (let i = 0; i < 50_000; i++) { read++; yield { thread_id: `t${i}`, own_date: 100_000 - i, last_message_date: 100_000 - i }; }
    }
    expect(newestInFolder(folder(), 3)).toEqual(['t0', 't1', 't2']);
    expect(read).toBeLessThan(10);
  });

  // Breaks: a conversation whose newest message is elsewhere pushes one out that
  // belongs on the page, because the reading stopped too early.
  it('reads on while a later conversation can still be newer here', () => {
    expect(newestInFolder(rows(['a', 10, 100], ['b', 20, 90], ['c', 80, 80], ['d', 70, 70], ['e', 5, 60]), 2)).toEqual(['c', 'd']);
    expect(newestInFolder(rows(['a', 50, 50], ['b', 50, 50], ['c', 50, 50]), 2)).toEqual(['c', 'b']);
  });

  // Breaks: a conversation that left the folder a moment ago takes a place on the page.
  it('leaves out a conversation the folder no longer lists', () => {
    expect(newestInFolder(rows(['gone', null, 100], ['a', 50, 50]), 2)).toEqual(['a']);
  });
});

// Breaks: every folder that is opened reads the whole mailbox, on the thread the
// window waits for.
it('finds a folder page through the indexes, never by reading every email', () => {
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${folderConversationsSql('Projects')}`).all('|Projects|', 'f-projects') as Array<{ detail: string }>)
    .map((row) => row.detail).join(' | ');
  expect(plan).toMatch(/SEARCH tf USING (COVERING )?INDEX idx_tf_list/);
  expect(plan).toMatch(/SEARCH m USING INDEX idx_emails_thread/);
  expect(plan).not.toMatch(/SCAN m\b|TEMP B-TREE/);
});
