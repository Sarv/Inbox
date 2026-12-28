import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { FolderRepository } from '../../../src/repositories/folder-repository';
import { openTestDb } from '../../../src/test-support/test-db';

// A folder whose server numbering changed keeps its rows: only their UIDs are
// taken off, and they get the new ones by Message-ID. `uid` then says what is
// known about a row: a number, NULL (it was on the server, its number is not
// known now) or 0 (it never had one: a draft here, a sent copy). Only a NULL row
// of a re-keyed folder may later be removed as gone from the server.

function newDb(): Database.Database {
  const db = openTestDb();
  db.exec(`
    CREATE TABLE folders (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL);
    CREATE TABLE emails (id TEXT PRIMARY KEY, message_id TEXT, folder_id TEXT NOT NULL, uid INTEGER, tags TEXT NOT NULL DEFAULT '||');
    CREATE TABLE labels (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE read_model_state (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO folders (id, path) VALUES ('f-inbox','INBOX'), ('f-label','Work');
  `);
  return db;
}
const add = (db: Database.Database, id: string, folderId: string, uid: number | null, tags: string) =>
  db.prepare('INSERT INTO emails (id, message_id, folder_id, uid, tags) VALUES (?,?,?,?,?)').run(id, `<${id}@x>`, folderId, uid, `|${tags}|`);
const rows = (db: Database.Database) =>
  Object.fromEntries((db.prepare('SELECT id, uid, tags FROM emails').all() as Array<{ id: string; uid: number | null; tags: string }>)
    .map((row) => [row.id, [row.uid, row.tags]]));

describe('releaseFolderUids and rowsAwaitingUid', () => {
  let db: Database.Database;
  let repo: FolderRepository;
  beforeEach(() => { db = newDb(); repo = new FolderRepository(() => db); });

  // Breaks: a server-side renumbering deletes mail together with its labels, or a draft that exists only here is taken for server mail.
  it('takes the numbers off and keeps the rows, their tags and other folders', async () => {
    add(db, 'known', 'f-inbox', 10, 'INBOX|Fern|starred');
    add(db, 'draft', 'f-inbox', 0, 'INBOX|draft');
    add(db, 'inflight', 'f-inbox', null, 'INBOX');
    add(db, 'other', 'f-label', 10, 'Work|INBOX');

    expect(await repo.releaseFolderUids('f-inbox')).toEqual({ released: 1 });

    expect(rows(db)).toEqual({
      known: [null, '|INBOX|Fern|starred|'], draft: [0, '|INBOX|draft|'], inflight: [0, '|INBOX|'], other: [10, '|Work|INBOX|'],
    });
    expect(await repo.rowsAwaitingUid('f-inbox')).toEqual([{ id: 'known', messageId: '<known@x>' }]);
  });

  // Breaks: a second renumbering before the first is through marks the waiting rows as local only, and mail gone from the server stays for good.
  it('keeps the waiting rows waiting through a second change of numbering', async () => {
    add(db, 'a', 'f-inbox', 1, 'INBOX');
    add(db, 'b', 'f-inbox', 2, 'INBOX');
    await repo.releaseFolderUids('f-inbox');
    db.prepare("UPDATE emails SET uid = 7 WHERE id = 'a'").run();

    expect(await repo.releaseFolderUids('f-inbox')).toEqual({ released: 1 });

    expect((await repo.rowsAwaitingUid('f-inbox')).map((row) => row.id).sort()).toEqual(['a', 'b']);
  });

  // Breaks: a restore made long after the renumbering is taken for a row the server lost, and removed.
  it('is over once every row has its number: a later row without one is an ordinary local move', async () => {
    add(db, 'a', 'f-inbox', 1, 'INBOX');
    await repo.releaseFolderUids('f-inbox');
    db.prepare("UPDATE emails SET uid = 7 WHERE id = 'a'").run();
    expect(await repo.rowsAwaitingUid('f-inbox')).toEqual([]);

    add(db, 'restored', 'f-inbox', null, 'INBOX');
    expect(await repo.rowsAwaitingUid('f-inbox')).toEqual([]);
  });

  // Breaks: every folder's moved mail counts as waiting, though the server never renumbered it.
  it('has nothing waiting in a folder that was never renumbered', async () => {
    add(db, 'moved', 'f-inbox', null, 'INBOX');
    expect(await repo.rowsAwaitingUid('f-inbox')).toEqual([]);
  });

  // Breaks: mail another device filed elsewhere stays in this folder's list for good, beside the folder it is really in.
  it('asks about a row without a number that is in a further folder too, and about no other', async () => {
    add(db, 'both', 'f-inbox', null, 'INBOX|Work');
    add(db, 'labelled', 'f-inbox', null, 'INBOX|Workshop|read');
    add(db, 'numbered', 'f-inbox', 4, 'INBOX|Work');
    add(db, 'local', 'f-inbox', 0, 'INBOX|Work');
    expect(await repo.rowsAwaitingUid('f-inbox')).toEqual([{ id: 'both', messageId: '<both@x>' }]);
  });
});
