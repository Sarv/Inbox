import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FolderSyncer, SyncEngine, type IIMAPClient, type IMAPFolder } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeImapServer } from '../../../core/src/test-support/fake-imap-server';
import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { SQLiteStorage } from '../../src/sqlite-storage';

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));

// A label with "Show in webmail" through real syncs of a real mailbox database.
// The app keeps the label for itself, so its folder on the server never holds
// the mail the user labelled here. What breaks if this file goes red: labels come
// off by themselves, or mail another device filed in the label's folder is missing.

vi.setConfig({ testTimeout: heavyTestTimeout(800), hookTimeout: heavyTestTimeout(800) });

let dir: string;
let storage: SQLiteStorage;
let db: Database.Database;
let server: FakeImapServer;
let syncer: FolderSyncer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'webmail-label-sync-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await storage.initialize();
  ({ db } = storage as unknown as { db: Database.Database });
  server = new FakeImapServer();
  await server.connect();
  for (const path of ['INBOX', 'Archive', 'Clients']) server.addFolder(path, { uidValidity: 7 });
  syncer = new FolderSyncer();
});
afterEach(async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

const asListed = (path: string): IMAPFolder => ({
  name: path, path, delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [],
});
/** The app is started again and syncs the account: the list, then every folder on it. */
const sync = async () => {
  syncer = new FolderSyncer();
  const client = server as unknown as IIMAPClient;
  const listed = (await server.listFolders()).map((folder) => asListed(folder.path));
  await syncer.syncFolderList(listed, storage as never, client);
  for (const folder of listed) expect((await syncer.syncFolder(client, folder, storage as never)).error).toBeUndefined();
};
const deliver = (path: string, name: string) => server.addMessage(path, { messageId: `<${name}@label.test>`, subject: name, date: new Date(1_700_000_000_000) });
const row = (name: string) => db.prepare('SELECT id, uid, tags, (SELECT path FROM folders WHERE id = folder_id) AS folder FROM emails WHERE message_id = ?')
  .get(`<${name}@label.test>`) as { id: string; uid: number | null; tags: string; folder: string } | undefined;
const put = (name: string, label: string) => db.prepare('UPDATE emails SET tags = tags || ? WHERE id = ?').run(`${label}|`, row(name)!.id);
const shown = async (label: string) => (await storage.getEmailsByDynamicCategory(label, { limit: 500 })).map((email) => email.subject).sort();

describe('a label put on mail in the app', () => {
  // Breaks (WEBMAIL-LABEL-WIPED-BY-SYNC): "Clients" comes off all mail a few minutes later,
  // with the first sync that reads the label's empty folder, or one with other mail in it.
  it('stays through syncs, restarts and mail in the label\'s folder', async () => {
    deliver('INBOX', 'offer');
    deliver('Archive', 'contract');
    await sync();
    await storage.createLabel({ name: 'Clients' }, true);
    put('offer', 'Clients');
    put('contract', 'Clients');
    for (const arrives of [null, 'one', 'two', null]) {
      if (arrives) deliver('Clients', arrives);
      await sync();
    }
    expect([row('offer')!.tags, row('contract')!.tags]).toEqual(['|INBOX|Clients|', '|Archive|Clients|']);
    // What another device put into the folder is there as well.
    expect(await shown('Clients')).toEqual(['contract', 'offer', 'one', 'two']);
    // Deleted there, it goes here; the label on other mail does not.
    server.expungeOnServer('Clients', row('one')!.uid!);
    await sync();
    expect(await shown('Clients')).toEqual(['contract', 'offer', 'two']);
  });

  // Breaks: the tag of an ordinary folder stays on mail that another device moved out of it,
  // and that mail is listed in both folders for ever.
  it('is the only tag that is left alone', async () => {
    deliver('INBOX', 'moved');
    deliver('Archive', 'other');
    await sync();
    put('moved', 'Archive');
    await sync();
    expect(row('moved')!.tags).toBe('|INBOX|');
  });

  // Breaks: a database that is busy for a moment reads as "this user has no labels", and all come off.
  it('stays while the labels cannot be read', async () => {
    deliver('INBOX', 'offer');
    deliver('Clients', 'other');
    await sync();
    await storage.createLabel({ name: 'Clients' }, true);
    put('offer', 'Clients');
    const unreadable = vi.spyOn(storage, 'getLabels').mockRejectedValue(new Error('database is locked'));
    await sync();
    expect(unreadable).toHaveBeenCalled();
    unreadable.mockRestore();
    expect(row('offer')!.tags).toBe('|INBOX|Clients|');
  });

  // Breaks (WEBMAIL-LABEL-LATE): with more labels on Inbox mail than the folder has messages, the folder
  // counts as complete and its older mail never comes.
  it('does not stand for mail that is still to be fetched', async () => {
    for (let i = 0; i < 6; i++) deliver('INBOX', `labelled ${i}`);
    await sync();
    await storage.createLabel({ name: 'Clients' }, true);
    for (let i = 0; i < 6; i++) put(`labelled ${i}`, 'Clients');
    for (let i = 0; i < 4; i++) deliver('Clients', `filed ${i}`);

    const engine = new SyncEngine(storage as never);
    const wired = engine as unknown as { isConnected: () => boolean; isSyncing: () => boolean; connectionManager: { _client: unknown }; reselectMonitoredFolder: () => Promise<void> };
    wired.isConnected = () => true;
    wired.isSyncing = () => false;
    wired.connectionManager._client = server;
    wired.reselectMonitoredFolder = async () => {};
    expect(await engine.drainFolderChunk('Clients')).toMatchObject({ inserted: 4, done: true });
    expect(await shown('Clients')).toHaveLength(10);
    // Looked at once: nothing is fetched again at every check.
    const before = server.calls.length;
    expect(await engine.drainFolderChunk('Clients')).toMatchObject({ inserted: 0, done: true });
    expect(server.calls.slice(before).filter((call) => call.startsWith('fetchMessages'))).toEqual([]);
  });

  // Breaks: one mail of the label's folder that could not be stored for a moment never comes, because
  // labels on Inbox mail make up the number.
  it('does not hide that one mail of the folder is missing', async () => {
    for (let i = 0; i < 3; i++) { deliver('INBOX', `labelled ${i}`); deliver('Clients', `filed ${i}`); }
    await sync();
    await storage.createLabel({ name: 'Clients' }, true);
    for (let i = 0; i < 3; i++) put(`labelled ${i}`, 'Clients');
    db.prepare('DELETE FROM emails WHERE id = ?').run(row('filed 1')!.id);
    await sync();
    expect(row('filed 1')).toMatchObject({ folder: 'Clients', uid: 2 });
  });
});

describe('labelled mail that another device moves', () => {
  // Breaks: it is gone from its label and from All Email until somebody opens its new folder; then it has lost its label.
  it('keeps the label, first in the label\'s folder and then in its own', async () => {
    deliver('INBOX', 'offer');
    await sync();
    await storage.createLabel({ name: 'Clients' }, true);
    put('offer', 'Clients');
    await server.selectFolder('INBOX');
    await server.moveMessages([1], 'Archive');
    const client = server as unknown as IIMAPClient;
    expect((await syncer.syncFolder(client, asListed('INBOX'), storage as never)).error).toBeUndefined();
    expect(row('offer')).toMatchObject({ folder: 'Clients', uid: null, tags: '|Clients|' });
    await sync();
    await sync();
    expect(row('offer')).toMatchObject({ folder: 'Archive', uid: 1 });
    expect(row('offer')!.tags.split('|').filter(Boolean).sort()).toEqual(['Archive', 'Clients']);
    expect(await shown('Clients')).toEqual(['offer']);
  });

  // Breaks: mail deleted on the phone stays under its label for good, most of all when nothing lies in the label's folder.
  it.each([[0], [1]])('is gone with the label when it was deleted there (%i in the label\'s folder)', async (inFolder) => {
    deliver('INBOX', 'offer');
    if (inFolder > 0) deliver('Clients', 'other');
    await sync();
    await storage.createLabel({ name: 'Clients' }, true);
    put('offer', 'Clients');
    server.expungeOnServer('INBOX', 1);
    await sync();
    await sync();
    expect(row('offer')).toBeUndefined();
  });

  // Breaks: the label is opened for the first time since then, with mail another device filed there, and
  // the deleted mail is still in its list.
  it('is gone with the first sync of the label\'s folder, beside the mail that came into it', async () => {
    deliver('INBOX', 'offer');
    await sync();
    await storage.createLabel({ name: 'Clients' }, true);
    put('offer', 'Clients');
    server.expungeOnServer('INBOX', 1);
    deliver('Clients', 'other');
    await sync();
    expect(row('offer')).toBeUndefined();
    expect(await shown('Clients')).toEqual(['other']);
  });
});
