import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { labelFolderPaths, type EmailRecord, type FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { SQLiteStorage } from '../../src/sqlite-storage';

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));

// A label with "Show in webmail" is a folder on the mail server too, and the two
// can share one tag. On the real schema: which mail is under the label, and what
// a sync may do to its tag. What breaks if this file goes red: mail filed in the
// label's folder is in no list at all, or the user's labels come off by themselves.

// Every test opens a real mailbox database.
vi.setConfig({ testTimeout: heavyTestTimeout(800), hookTimeout: heavyTestTimeout(800) });

const T0 = 1_700_000_000;
const folder = (path: string): FolderRecord => ({
  id: `f:${path}`, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0,
  specialUse: null, subscribed: true, createdAt: T0, updatedAt: T0,
});

let dir: string;
let storage: SQLiteStorage;
let db: Database.Database;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'webmail-labels-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await storage.initialize();
  ({ db } = storage as unknown as { db: Database.Database });
});
afterEach(async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

let nextUid = 1;
const record = (id: string, inFolder: string, tags: string, uid: number | null = nextUid++): EmailRecord => ({
  id, messageId: `<${id}@example.test>`, threadId: id, folderId: `f:${inFolder}`, uid, tags, subject: 'S', fromAddress: 'a@example.test',
  toAddress: 'me@example.test', date: T0, receivedDate: T0, cleanBody: 'text', rawBody: '<p>text</p>', contentType: 'html', contentHash: id, hasAttachments: false, attachmentCount: 0, hasEmbedding: false,
} as unknown as EmailRecord);
const mail = async (...args: Parameters<typeof record>) => {
  const [id] = args;
  db.prepare('INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES (?, ?, ?, ?, ?)').run(id, 'S', id, id, T0);
  await storage.getRepositories().email.insert(record(...args));
};
const row = (id: string) => db.prepare('SELECT folder_id AS folder, uid, tags FROM emails WHERE id = ?').get(id) as { folder: string; uid: number | null; tags: string } | undefined;
const shown = async (name: string) => (await storage.getEmailsByDynamicCategory(name, { limit: 100 })).map((each) => each.id).sort();
const gone = (inFolder: string, ...ids: string[]) => storage.unlinkOrDeleteEmailsFromFolder(ids, `f:${inFolder}`);
const setUp = async (paths: string[], ...labels: string[]) => {
  await storage.syncFolders(['INBOX', 'Projects', ...paths].map(folder));
  for (const name of labels) await storage.createLabel({ name }, true);
};

describe('the mail under a label that is a folder on the server', () => {
  // Breaks (WEBMAIL-LABEL-EMPTY-ON-INBOX-ROOT): mail moved into the label's folder
  // is neither under the label nor under FOLDERS, where that folder is not shown.
  it.each([
    ['INBOX. before every folder', ['INBOX.Members', 'INBOX.Members.2026', 'INBOX.Trash'], ['Members', 'Members/2026']],
    ['a dot between names', ['Members', 'Members.2026', 'Trash'], ['Members', 'Members/2026']],
    ['a slash between names', ['Members', 'Members/2026', 'Trash'], ['Members', 'Members/2026']],
    ['a slash, below INBOX', ['INBOX/Members', 'INBOX/Members/2026', 'INBOX/Trash'], ['Members', 'Members/2026']],
    ['another spelling on the server', ['INBOX.members', 'INBOX.v1-2'], ['Members', 'v1.2']],
  ])('is listed and counted, whatever the server calls the folder: %s', async (_server, paths, labels) => {
    await setUp(paths, ...labels);
    for (const path of ['INBOX', 'Projects', ...paths]) await mail(`in ${path}`, path, `|${path}|`);
    await mail('labelled', 'INBOX', `|INBOX|${labels[0]}|`);

    const listed = new Map<string, string[]>();
    for (const name of labels) listed.set(name, await shown(name));
    expect(listed.get(labels[0])).toEqual([`in ${paths[0]}`, 'labelled'].sort());
    expect(listed.get(labels[1])).toEqual([`in ${paths[1]}`]);
    expect(labels.map((name) => storage.countEmailsByDynamicCategory(name))).toEqual([2, 1]);

    // Whatever the sidebar takes out of FOLDERS is in the list of a label.
    const hidden = labelFolderPaths((await storage.getFolders()), labels);
    expect([...hidden].sort()).toEqual([paths[0], paths[1]].sort());
    for (const path of hidden) expect([...listed.values()].flat()).toContain(`in ${path}`);
  });

  // Breaks: a mail is listed twice, or a page or the number above the list is off.
  it('is listed once and in pages when it has both the name and the folder', async () => {
    await setUp(['INBOX.Members'], 'Members');
    for (const id of ['a', 'b', 'c']) await mail(id, 'INBOX.Members', '|INBOX.Members|Members|');
    expect(await shown('Members')).toEqual(['a', 'b', 'c']);
    expect(storage.countEmailsByDynamicCategory('Members')).toBe(3);
    expect(await storage.getEmailsByDynamicCategory('Members', { limit: 2, offset: 2 })).toHaveLength(1);
  });

  // Breaks: the window cannot tell which folder a label is, or shows the user's own
  // folder of a like name as the label's.
  it('is found by the folders that every label names', async () => {
    await setUp(['INBOX.Members', 'INBOX.Taxes'], 'Members', 'Suppliers');
    await storage.createLabel({ name: 'Taxes' });
    await storage.createLabel({ name: 'Later' });
    await storage.syncFolders(['INBOX', 'INBOX.Members', 'INBOX.Taxes', 'Later'].map(folder));
    const labels = await storage.getLabels();
    expect(Object.fromEntries(labels.map((label) => [label.name, label.serverFolders]))).toEqual({
      Members: [{ id: 'f:INBOX.Members', path: 'INBOX.Members' }],
      // Not made on the server, and one that is only in this app.
      Suppliers: undefined, Taxes: undefined,
      // A folder with the label's own tag, made by another device later on.
      Later: [{ id: 'f:Later', path: 'Later' }],
    });
    expect(await shown('no such label')).toEqual([]);
  });

  // Breaks (RENAMED-LABEL-LEAVES-FOLDER-TAG): after a rename the mail in the folder is
  // not under the label any more, or a deleted label takes it out of its folder.
  it('keeps its folder when the label is renamed or deleted', async () => {
    await setUp(['INBOX.Members'], 'Members');
    await mail('filed', 'INBOX.Members', '|INBOX.Members|read|');
    await mail('labelled', 'INBOX', '|INBOX|Members|');
    const [{ id }] = await storage.getLabels();
    expect(await storage.updateLabel(id, { name: 'Guests' })).toMatchObject({ syncedToServer: false });
    expect([row('filed')!.tags, row('labelled')!.tags]).toEqual(['|INBOX.Members|read|Guests|', '|INBOX|Guests|']);
    expect(await shown('Guests')).toEqual(['filed', 'labelled']);
    await storage.deleteLabel(id);
    expect([row('filed')!.tags, row('labelled')!.tags]).toEqual(['|INBOX.Members|read|', '|INBOX|']);
  });

  // Breaks: on Gmail a message is in many folders and is filed in one of them here; a
  // rename would take it out of the label's folder although the server has it there.
  it('keeps the old tag everywhere on Gmail', async () => {
    await setUp(['[Gmail]/All Mail', 'Members'], 'Members');
    await mail('labelled', 'INBOX', '|INBOX|Members|');
    const [{ id }] = await storage.getLabels();
    await storage.updateLabel(id, { name: 'Guests' });
    expect(row('labelled')!.tags).toBe('|INBOX|Members|Guests|');
  });
});

describe('a sync and the label of a mail', () => {
  // Breaks (WEBMAIL-LABEL-WIPED-BY-SYNC): the label's folder does not hold the Inbox mail
  // the user labelled, and says so; the label comes off by itself, for good.
  it('stays when the label\'s folder does not have the mail', async () => {
    await setUp(['Clients'], 'Clients');
    await mail('labelled', 'INBOX', '|INBOX|Clients|read|');
    await mail('in a folder', 'INBOX', '|INBOX|Projects|');
    expect(await gone('Clients', 'labelled')).toEqual({ unlinked: 0, deleted: 0 });
    expect(row('labelled')).toMatchObject({ folder: 'f:INBOX', tags: '|INBOX|Clients|read|' });
    // The same when that folder is numbered anew.
    await storage.invalidateFolderMembership('f:Clients');
    expect(row('labelled')!.tags).toBe('|INBOX|Clients|read|');
    // An ordinary folder is still cleaned.
    expect(await gone('Projects', 'in a folder')).toEqual({ unlinked: 1, deleted: 0 });
    expect(row('in a folder')!.tags).toBe('|INBOX|');
  });

  // Breaks: mail deleted on the phone out of the label's folder stays in the label for ever.
  it('goes with mail that did lie in the label\'s folder', async () => {
    await setUp(['Clients'], 'Clients');
    await mail('filed', 'Clients', '|Clients|');
    await mail('also in Projects', 'Clients', '|Clients|Projects|');
    expect(await gone('Clients', 'filed', 'also in Projects')).toEqual({ unlinked: 1, deleted: 1 });
    expect(row('filed')).toBeUndefined();
    expect(row('also in Projects')).toMatchObject({ folder: 'f:Projects', uid: null, tags: '|Projects|' });
  });

  // Breaks: a folder that no longer has a mail deletes it although it is filed in another,
  // because the tag of that other folder had come off it.
  it('does not delete mail that is filed in another folder', async () => {
    await setUp([]);
    await mail('filed in the Inbox', 'INBOX', '|Projects|');
    expect(await gone('Projects', 'filed in the Inbox')).toEqual({ unlinked: 1, deleted: 0 });
    expect(row('filed in the Inbox')).toMatchObject({ folder: 'f:INBOX', tags: '||' });
  });

  // Breaks: labelled mail that left the Inbox on another device is gone from its label
  // until its new folder is read; or, deleted there, it stays under the label for ever.
  it('is where mail goes that left its folder, until the label\'s folder says it is not there', async () => {
    await setUp(['Akten', 'Clients'], 'Akten', 'Clients');
    await mail('labelled', 'INBOX', '|INBOX|Clients|Akten|read|');
    await mail('in a folder too', 'INBOX', '|INBOX|Akten|Projects|');
    expect(await gone('INBOX', 'labelled', 'in a folder too')).toEqual({ unlinked: 2, deleted: 0 });
    // A real folder first, then the labels' in the order of their names.
    expect(row('in a folder too')).toMatchObject({ folder: 'f:Projects', uid: null });
    expect(row('labelled')).toEqual({ folder: 'f:Akten', uid: null, tags: '|Clients|Akten|read|' });
    expect(await storage.rowsAwaitingUid('f:Akten')).toEqual([{ id: 'labelled', messageId: '<labelled@example.test>' }]);
    // Each label's folder is asked once, never the first one again.
    await gone('Akten', 'labelled');
    expect(row('labelled')).toEqual({ folder: 'f:Clients', uid: null, tags: '|Clients|Akten|read|' });
    expect(await gone('Clients', 'labelled')).toEqual({ unlinked: 0, deleted: 1 });

    // It turns up in the folder it was moved to, with its labels.
    await storage.insertEmailBatch([record('labelled', 'Projects', '|Projects|read|')]);
    expect(row('labelled')!.tags).toBe('|Projects|read|Clients|Akten|');
  });

  // Breaks: a mail alone in an ordinary folder without a number, which may exist only here, is up for removal.
  it('asks about mail without a number only in a label\'s folder', async () => {
    await setUp(['Akten'], 'Akten');
    await mail('moved here', 'Projects', '|Projects|', null);
    expect(await storage.rowsAwaitingUid('f:Projects')).toEqual([]);
    expect(await storage.rowsAwaitingUid('f:no such folder')).toEqual([]);
  });

  // Breaks: labels that cannot be read count as "no labels", and the user's labels come off.
  it('is not touched while the labels cannot be read', async () => {
    await setUp(['Clients'], 'Clients');
    await mail('labelled', 'INBOX', '|INBOX|Clients|');
    db.exec('ALTER TABLE labels RENAME TO labels_away');
    await expect(gone('Clients', 'labelled')).rejects.toThrow();
    expect(row('labelled')!.tags).toBe('|INBOX|Clients|');
    db.exec('ALTER TABLE labels_away RENAME TO labels');
  });
});

describe('the highest number stored for a folder', () => {
  // Breaks (MOVED-MAIL-MISSING-UNTIL-FOLDER-OPENED): the folder check asks for mail that is
  // here, at every start, or for none.
  it('is that of the mail filed in it', async () => {
    await setUp([]);
    expect(await storage.getHighestUidInFolder('f:Projects')).toBeNull();
    await mail('a', 'Projects', '|Projects|', 7);
    await mail('b', 'Projects', '|Projects|', 12);
    await mail('waiting', 'Projects', '|Projects|', null);
    await mail('elsewhere', 'INBOX', '|INBOX|Projects|', 90);
    expect(await storage.getHighestUidInFolder('f:Projects')).toBe(12);
  });
});
