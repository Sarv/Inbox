import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FolderSyncer } from '../../../src/imap/folder-syncer';
import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';

// Another mail program renames "Invoices" to "Invoices 2025" and makes a new
// "Invoices". Its messages are numbered from 1 again, so the numbers stored here
// name other mail. Only the folder's UIDVALIDITY says so, and a folder nobody
// opened (its mail came in through the background download) had none stored:
// archiving an old invoice archived the first one of the new folder.

const PATH = 'Invoices';
let server: FakeImapServer;
let db: FakeEmailStorage;
let engine: SyncEngine;

beforeEach(async () => {
  resetFakeMessageIds();
  resetFakeStorageIds();
  server = new FakeImapServer();
  await server.connect();
  server.addFolder('INBOX', { uidValidity: 1 });
  server.addFolder(PATH, { uidValidity: 7 });
  for (let i = 1; i <= 3; i++) server.addMessage(PATH, { messageId: `<old${i}@folders.test>`, subject: `Old ${i}` });
  db = new FakeEmailStorage();
  db.addFolder('INBOX', { uidValidity: 1 });
  db.addFolder(PATH);
  engine = new SyncEngine(db.asStorage());
  vi.spyOn(engine, 'isConnected').mockReturnValue(true);
  Object.assign(engine, { isSyncing: () => false, reselectMonitoredFolder: async () => undefined });
  (engine as unknown as { connectionManager: { _client: unknown } }).connectionManager._client = server;
});

/** The name is given to a new folder, with one mail under the number of an old one. */
const reuseName = async () => {
  await server.renameMailbox(PATH, 'Invoices 2025');
  server.addFolder(PATH, { uidValidity: 8 });
  server.addMessage(PATH, { messageId: '<new@folders.test>', subject: 'New' });
};
const downloads: Array<[string, () => Promise<unknown>]> = [
  ['the download of missing mail', () => engine.drainFolderChunk(PATH)],
  ['the download of older mail', () => engine.backfillOlderChunk(PATH)],
  ['a search on the server', () => engine.serverSearch(PATH, { subject: 'Old' })],
];
const numbers = () => db.rowsPrimaryIn(PATH).map((row) => [row.subject, row.uid]).sort();
const OLD = [['Old 1', 1], ['Old 2', 2], ['Old 3', 3]];

describe.each(downloads)('a folder first read by %s', (_what, download) => {
  // THE regression: nothing is noted about the folder, so nothing can tell later that its name was given to another one.
  it('has its numbering noted before its mail is stored', async () => {
    vi.spyOn(server, 'fetchMessagesByUID').mockImplementationOnce(async function (this: FakeImapServer, ...args) {
      expect(db.folder(PATH).uidValidity).toBe(7);
      return FakeImapServer.prototype.fetchMessagesByUID.apply(server, args);
    });
    await download();
    expect(db.folder(PATH).uidValidity).toBe(7);
    expect(numbers()).toEqual(OLD);
  });
});

describe.each(downloads.slice(0, 2))('%s in a folder whose name was used again', (_what, download) => {
  // Breaks: the new mail is stored beside the old numbers, and every action on an old mail hits the new one.
  it('forgets the old numbers first, and keeps the mail until it is found or proven gone', async () => {
    await download();
    await db.updateFolder(db.folderId(PATH), { backfillComplete: false, backfillOldestUid: 3 }); // it is still at it
    await reuseName();
    expect(await download()).toMatchObject({ inserted: 0, done: false });
    expect(numbers()).toEqual(OLD.map(([subject]) => [subject, null]));
    expect(db.folder(PATH)).toMatchObject({ uidValidity: 8, backfillComplete: false, lastSyncUid: null });
    await download();
    expect(numbers()).toEqual([['New', 1], ...OLD.map(([subject]) => [subject, null])]);
  });
});

describe('a folder filled by an older version, which noted no numbering', () => {
  beforeEach(async () => {
    await engine.drainFolderChunk(PATH);
    await db.updateFolder(db.folderId(PATH), { uidValidity: null });
  });

  // Breaks: the first look after the update takes the numbers of the old folder for those of the new one.
  it.each([['the background download', () => engine.drainFolderChunk(PATH)], ['a sync', () => new FolderSyncer().syncFolder(server, {
    name: PATH, path: PATH, delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [],
  } as never, db.asStorage(), {})]])('is compared by its mail in %s', async (_which, look) => {
    await reuseName();
    await look();
    expect(numbers()).not.toContainEqual(['Old 1', 1]);
    expect(db.folder(PATH).uidValidity).toBe(8);
  });

  // Breaks: every folder is downloaded again after the update.
  it('keeps its numbers when the mail is the same', async () => {
    server.expungeOnServer(PATH, 3); // gone meanwhile: says nothing about the others
    await engine.drainFolderChunk(PATH);
    expect(numbers()).toEqual(OLD);
    expect(db.folder(PATH).uidValidity).toBe(7);
  });

  // Breaks: the line drops during the comparison, the folder counts as compared, and the wrong numbers stay for good.
  it('is compared again after a failure, and trusted when the server refuses to answer', async () => {
    await reuseName();
    vi.spyOn(server, 'fetchMessagesByUID').mockRejectedValueOnce(new Error('Connection not available'));
    expect(await engine.drainFolderChunk(PATH)).toBeNull();
    expect(db.folder(PATH).uidValidity).toBeNull();
    vi.spyOn(server, 'fetchMessagesByUID').mockRejectedValueOnce(new Error('Command failed'));
    await engine.drainFolderChunk(PATH);
    expect(db.folder(PATH).uidValidity).toBe(8);
  });
});

describe('noteUidSpace', () => {
  // Breaks: a server that names no UIDVALIDITY, or a folder removed meanwhile, stops the download.
  it('leaves everything as it is when there is nothing to compare', async () => {
    const syncer = new FolderSyncer();
    await server.selectFolder(PATH);
    expect(await syncer.noteUidSpace(server, 'Nowhere', db.asStorage())).toBe(false);
    vi.spyOn(server, 'getCurrentMailboxState').mockReturnValue(null);
    expect(await syncer.noteUidSpace(server, PATH, db.asStorage())).toBe(false);
    expect(db.folder(PATH).uidValidity).toBeNull();
  });
});
