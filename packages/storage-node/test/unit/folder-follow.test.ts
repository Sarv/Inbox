import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FolderSyncer, OperationQueue, type FolderRecord, type IIMAPClient, type IMAPFolder } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeImapServer } from '../../../core/src/test-support/fake-imap-server';
import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { SQLiteStorage } from '../../src/sqlite-storage';

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));

// A folder that another mail program renames or deletes, on the real schema and
// through the real folder sync. What breaks if this file goes red: the folder is
// listed twice or under its old name, its mail is lost or in no list, or an
// action, a filter or a snooze still names the folder that is gone.

vi.setConfig({ testTimeout: heavyTestTimeout(800), hookTimeout: heavyTestTimeout(800) });

const T0 = 1_700_000_000;
let dir: string;
let storage: SQLiteStorage;
let db: Database.Database;
let server: FakeImapServer;
let syncer: FolderSyncer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'folder-follow-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await storage.initialize();
  ({ db } = storage as unknown as { db: Database.Database });
  server = new FakeImapServer();
  await server.connect();
  server.addFolder('INBOX');
  syncer = new FolderSyncer();
});
afterEach(async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

const client = () => server as unknown as IIMAPClient;
const asListed = (path: string): IMAPFolder => ({
  name: path.split('/').pop()!, path, delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [],
});
/** One sync of the account: the list, then every folder on it. */
const sync = async () => {
  const listed = (await server.listFolders()).map((folder) => asListed(folder.path));
  await syncer.syncFolderList(listed, storage as never, client());
  for (const folder of listed) expect((await syncer.syncFolder(client(), folder, storage as never)).error).toBeUndefined();
};
const deliver = (path: string, name: string) => server.addMessage(path, { messageId: `<${name}@follow.test>`, subject: name, date: new Date(T0 * 1000) });
const folder = (path: string) => storage.getFolderByPath(path) as Promise<FolderRecord>;
const folderPaths = async () => (await storage.getFolders()).map((one) => one.path).sort();
/** What a folder's list shows, newest rows of the read model included. */
const shown = async (path: string) => {
  const { id } = await folder(path);
  return (await storage.getEmailsByFolder(id, { limit: 100, offset: 0 })).map((row) => row.subject).sort();
};
const rowOf = (name: string) => db.prepare('SELECT id, folder_id, uid, tags, snooze_original_tags FROM emails WHERE message_id = ?')
  .get(`<${name}@follow.test>`) as { id: string; folder_id: string; uid: number | null; tags: string; snooze_original_tags: string | null } | undefined;

describe('a folder whose name changes in capitals only', () => {
  // Breaks: the old name stays, new mail never arrives, and every action on the folder fails: a folder table with an id made of small letters.
  it('shows the new name, takes new mail and keeps the old', async () => {
    server.addFolder('Kunden & Co', { uidValidity: 7 });
    deliver('Kunden & Co', 'old');
    await sync();
    const { id } = await folder('Kunden & Co');
    await server.renameMailbox('Kunden & Co', 'kunden & co');
    deliver('kunden & co', 'new');
    await sync();
    expect(await folderPaths()).toEqual(['INBOX', 'kunden & co']);
    expect((await folder('kunden & co')).id).toBe(id);
    expect(await shown('kunden & co')).toEqual(['new', 'old']);
    expect(rowOf('old')?.tags).toBe('|kunden & co|');
  });

  // Breaks: of "Projects" and "projects" one is shown nowhere and its mail never arrives; or a restart mixes them up.
  it('is its own folder beside one with the same letters, for good', async () => {
    server.addFolder('Projects', { uidValidity: 7 });
    server.addFolder('projects', { uidValidity: 8 });
    deliver('Projects', 'big');
    deliver('projects', 'small');
    await sync();
    const ids = [(await folder('Projects')).id, (await folder('projects')).id];
    expect(new Set(ids).size).toBe(2);
    syncer = new FolderSyncer();
    await sync();
    expect([await shown('Projects'), await shown('projects')]).toEqual([['big'], ['small']]);
    await server.deleteMailbox('Projects');
    await sync();
    await sync();
    expect([(await folder('projects')).id, await shown('projects'), await folderPaths()]).toEqual([ids[1], ['small'], ['INBOX', 'projects']]);
  });
});

describe('a folder renamed by another program', () => {
  // Breaks: both folders are listed with the same mail, and labels, snooze and stars hang on the one that is gone.
  it('is the same folder, with its settings, its labels and its waiting actions', async () => {
    server.addFolder('Projects', { uidValidity: 7 });
    deliver('Projects', 'one');
    deliver('Projects', 'two');
    await sync();
    const before = await folder('Projects');
    db.prepare('UPDATE folders SET sync_mode = ?, keep_days = ? WHERE id = ?').run('headers', 30, before.id);
    db.prepare("UPDATE emails SET tags = '|snoozed|', snooze_original_tags = '|Projects|Azul|', snooze_until = ? WHERE id = ?").run(T0 + 9_999_999_999, rowOf('one')!.id);
    db.prepare("UPDATE emails SET tags = '|Projects|Azul|' WHERE id = ?").run(rowOf('two')!.id);
    await storage.savePendingOperation({ type: 'markStarred', folderPath: 'Projects', uid: 2, retryCount: 0, uidValidity: 7, messageId: '<two@follow.test>' });
    await server.renameMailbox('Projects', 'Vorhaben');
    await sync();

    expect(await folderPaths()).toEqual(['INBOX', 'Vorhaben']);
    expect(await folder('Vorhaben')).toMatchObject({ id: before.id, uidValidity: 7, syncMode: 'headers', keepDays: 30 });
    expect(rowOf('one')).toMatchObject({ uid: 1, snooze_original_tags: '|Vorhaben|Azul|' });
    expect(rowOf('two')).toMatchObject({ uid: 2, tags: '|Vorhaben|Azul|' });

    const queue = new OperationQueue();
    queue.initialize({ client: client(), storage: storage as never, isConnected: () => true, isSyncing: () => false });
    await queue.loadFromStorage();
    expect(await queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(server.flagsOf('Vorhaben', 2)).toEqual(['\\Flagged']);
    queue.clear();
  });

  // Breaks: a mailbox that an older version left with both folders stays that way after the update, and its actions go on failing.
  it('is put right where an older version kept both', async () => {
    server.addFolder('Projects', { uidValidity: 7 });
    deliver('Projects', 'both');
    deliver('Projects', 'old only');
    await sync();
    await server.renameMailbox('Projects', 'Vorhaben');
    const { id } = await folder('Projects');
    // As the older version stored it: the new folder, and its name on the mail it had read there.
    await storage.syncFolders([...await storage.getFolders(), { ...await folder('Projects'), id: 'f-new', path: 'Vorhaben', name: 'Vorhaben', lastSyncUid: 2 }]);
    db.prepare("UPDATE emails SET tags = '|Projects|Vorhaben|Azul|' WHERE id = ?").run(rowOf('both')!.id);
    db.prepare("UPDATE emails SET tags = '|Projects|Azul|' WHERE id = ?").run(rowOf('old only')!.id);
    await sync();
    await sync();
    expect(await folderPaths()).toEqual(['INBOX', 'Vorhaben']);
    expect(await storage.getFolder(id)).toBeNull();
    for (const name of ['both', 'old only']) {
      const row = rowOf(name)!;
      expect([row.folder_id, row.tags.split('|').filter(Boolean).sort()], name).toEqual(['f-new', ['Azul', 'Vorhaben']]);
    }
    expect([rowOf('both')?.uid, rowOf('old only')?.uid]).toEqual([1, 2]);
    expect(await shown('Vorhaben')).toEqual(['both', 'old only']);
  });
});

describe('a folder deleted by another program', () => {
  // Breaks: its mail stays in the app for ever; or mail that is still in the account goes with it.
  it('goes with its mail, and mail filed elsewhere meanwhile stays', async () => {
    server.addFolder('Fresh', { uidValidity: 7 });
    server.addFolder('Archive', { uidValidity: 8 });
    deliver('Fresh', 'gone');
    deliver('Fresh', 'filed');
    deliver('INBOX', 'inbox');
    await sync();
    await server.deleteMailbox('Fresh');
    deliver('Archive', 'filed');
    await sync();
    expect(await folderPaths()).toEqual(['Archive', 'Fresh', 'INBOX']); // one list is not proof
    await sync();
    expect(await folderPaths()).toEqual(['Archive', 'INBOX']);
    expect([rowOf('gone'), rowOf('filed')?.uid, rowOf('inbox')?.uid]).toEqual([undefined, 1, 1]);
    expect(await shown('Archive')).toEqual(['filed']);
  });
});

describe('renameFolder', () => {
  const seed = async () => {
    server.addFolder('Projects', { uidValidity: 7 });
    server.addFolder('Other', { uidValidity: 8 });
    for (const name of ['a', 'b']) deliver('Projects', name);
    await sync();
    return (await folder('Projects')).id;
  };

  // Breaks: filters go on moving mail to a folder that is gone, and a waiting move does too.
  it('changes the name in filters and in waiting actions, and nothing else in them', async () => {
    const id = await seed();
    const rule = await storage.createFilterRule({
      name: 'r', enabled: true, conditions: [], actions: [{ type: 'star' }, { type: 'moveToFolder', value: 'Projects' }, { type: 'applyLabel', value: 'Projects' }],
    });
    const other = await storage.createFilterRule({ name: 'o', enabled: true, conditions: [], actions: [{ type: 'moveToFolder', value: 'Other' }] });
    db.prepare("INSERT INTO filter_rules (id, name, actions) VALUES ('broken', 'b', '[{moveToFolder')").run();
    const op = (type: string, folderPath: string, uid: number, data?: unknown) => storage.savePendingOperation({ type, folderPath, uid, data, retryCount: 0 });
    // The mark is what the queue noted of "Projects" before it copied mail there: lost, the mail is copied a second time.
    await op('move', 'INBOX', 1, { destPath: 'Projects', keep: 1, destinationBefore: { path: 'Projects', uidNext: 7, uidValidity: 1 } });
    await op('move', 'INBOX', 4, { destPath: 'Other', destinationBefore: { path: 'Other', uidNext: 2, uidValidity: 1 } });
    await op('setLabel', 'INBOX', 2, { label: 'Projects' });
    await op('move', 'Projects', 3, { destPath: 'Other' });

    expect(await storage.renameFolder(id, { path: 'Vorhaben', name: 'Vorhaben' })).toBe(true);
    const actionsOf = async (ruleId: string) => (await storage.getFilterRules()).find((one) => one.id === ruleId)?.actions;
    expect(await actionsOf(rule.id)).toEqual([{ type: 'star' }, { type: 'moveToFolder', value: 'Vorhaben' }, { type: 'applyLabel', value: 'Projects' }]);
    expect(await actionsOf(other.id)).toEqual([{ type: 'moveToFolder', value: 'Other' }]);
    expect((await storage.getPendingOperations()).map((one) => [one.folderPath, one.data])).toEqual([
      ['INBOX', { destPath: 'Vorhaben', keep: 1, destinationBefore: { path: 'Vorhaben', uidNext: 7, uidValidity: 1 } }],
      ['INBOX', { destPath: 'Other', destinationBefore: { path: 'Other', uidNext: 2, uidValidity: 1 } }],
      ['INBOX', { label: 'Vorhaben' }], ['Vorhaben', { destPath: 'Other' }],
    ]);
  });

  // Breaks: after a restart, mail that was copied to Archive, Trash or Spam before the folder got its new name is copied
  // there once more. These actions name no folder in their data, only in what the queue noted of it.
  it('takes over the note of an action that names no folder', async () => {
    const id = await seed();
    const noted = (path: string) => ({ destinationBefore: { path, uidNext: 7, uidValidity: 1 } });
    for (const type of ['archive', 'moveToTrash', 'moveToSpam']) await storage.savePendingOperation({ type, folderPath: 'INBOX', uid: 1, data: noted('Projects'), retryCount: 0 });
    await storage.savePendingOperation({ type: 'archive', folderPath: 'INBOX', uid: 2, data: noted('Other'), retryCount: 0 });
    await storage.savePendingOperation({ type: 'archive', folderPath: 'INBOX', uid: 3, data: { destinationBefore: null }, retryCount: 0 });
    await storage.renameFolder(id, { path: 'Vorhaben', name: 'Vorhaben' });
    expect((await storage.getPendingOperations()).map((one) => one.data)).toEqual([
      ...Array(3).fill(noted('Vorhaben')), noted('Other'), { destinationBefore: null },
    ]);
  });
  it('does not archive a mail twice when the archive is renamed and the app started anew', async () => {
    server.addFolder('Archive', { uidValidity: 7 });
    server.addMessage('Archive', { messageId: '<older@follow.test>' });
    const uid = deliver('INBOX', 'a');
    await sync();
    const special = (path: string) => { db.prepare("UPDATE folders SET special_use = '\\Archive' WHERE path = ?").run(path); vi.spyOn(server, 'listFolders').mockResolvedValue([{ ...asListed('INBOX') }, { ...asListed(path), specialUse: '\\Archive' }] as never); };
    special('Archive');
    const { uidValidity } = await folder('INBOX');
    await storage.savePendingOperation({ type: 'archive', folderPath: 'INBOX', uid, retryCount: 0, messageId: '<a@follow.test>', uidValidity });
    const run = async () => {
      const queue = new OperationQueue();
      queue.initialize({ client: client(), storage: storage as never, isConnected: () => true, isSyncing: () => false });
      await queue.loadFromStorage();
      await queue.processQueue();
      queue.clear();
    };
    // A server without MOVE: the copy is made, and the line drops before the original goes.
    const move = vi.spyOn(server, 'moveMessages').mockImplementationOnce(async (uids, dest) => {
      await server.copyMessages(uids, dest);
      throw Object.assign(new Error('Connection closed'), { code: 'ECONNRESET' });
    });
    vi.spyOn(server, 'hasCapability').mockImplementation((name: string) => name !== 'MOVE');
    await run();
    expect(move).toHaveBeenCalledTimes(1);
    await server.renameMailbox('Archive', 'Ablage');
    await storage.renameFolder((await folder('Archive')).id, { path: 'Ablage', name: 'Ablage' });
    special('Ablage');
    await run();
    expect(server.messageIdsIn('Ablage')).toEqual(['<older@follow.test>', '<a@follow.test>']);
    expect(server.messageIdsIn('INBOX')).toEqual([]);
  });

  // Breaks: the label "Projects" the user made is taken off his mail because a folder of that name was renamed.
  it('leaves a label, a category or a flag of the same name on the mail', async () => {
    const id = await seed();
    await storage.createLabel({ name: 'Mine' });
    db.prepare("UPDATE labels SET name = 'Projects'").run();
    db.prepare("UPDATE emails SET tags = '|Projects|Vorhaben|' WHERE id = ?").run(rowOf('b')!.id);
    await storage.renameFolder(id, { path: 'Vorhaben', name: 'Vorhaben' });
    expect([rowOf('a')?.tags, rowOf('b')?.tags]).toEqual(['|Projects|Vorhaben|', '|Projects|Vorhaben|']);
  });
  it.each([['clients', 'an AI category of the user'], ['starred', 'the star']])('leaves "%s" on the mail, which is %s as well', async (name) => {
    server.addFolder(name, { uidValidity: 9 });
    deliver(name, 'c');
    await sync();
    db.prepare("INSERT INTO ai_category_definitions (slug, name, description, prompt, icon, color, sort_order, is_system, is_enabled) VALUES ('clients', 'Clients', '', '', 'tag', '#000', 99, 0, 1)").run();
    await storage.renameFolder((await folder(name)).id, { path: 'Vorhaben', name: 'Vorhaben' });
    expect(rowOf('c')?.tags).toBe(`|${name}|Vorhaben|`);
  });

  // Breaks: the same action waits under both names (an older version kept both folders), and the rename fails on every sync.
  it('keeps one of two waiting actions that are the same now', async () => {
    const id = await seed();
    for (const path of ['Projects', 'Vorhaben']) await storage.savePendingOperation({ type: 'markRead', folderPath: path, uid: 1, retryCount: 0 });
    expect(await storage.renameFolder(id, { path: 'Vorhaben', name: 'Vorhaben' })).toBe(true);
    expect((await storage.getPendingOperations()).map((one) => one.folderPath)).toEqual(['Vorhaben']);
  });

  // Breaks: a mail that has both names already carries the new one twice, and never leaves the folder.
  it('puts the new name on once', async () => {
    const id = await seed();
    db.prepare("UPDATE emails SET tags = '|Vorhaben|read|Projects|', snooze_until = 5, snooze_original_tags = '|Projects|Vorhaben|' WHERE id = ?").run(rowOf('a')!.id);
    await storage.renameFolder(id, { path: 'Vorhaben', name: 'Vorhaben' });
    expect(rowOf('a')).toMatchObject({ tags: '|Vorhaben|read|', snooze_original_tags: '|Vorhaben|' });
    expect(rowOf('b')?.tags).toBe('|Vorhaben|');
  });

  // Breaks: two folders end up as one, or a folder is half renamed and its mail is in no list.
  it('changes nothing when the name is taken, the folder unknown, or the database fails', async () => {
    const id = await seed();
    const all = () => JSON.stringify([db.prepare('SELECT id, path, name FROM folders ORDER BY id').all(), db.prepare('SELECT id, tags FROM emails ORDER BY id').all()]);
    const before = all();
    expect(await storage.renameFolder(id, { path: 'Other', name: 'Other' })).toBe(false);
    expect(await storage.renameFolder('nobody', { path: 'New', name: 'New' })).toBe(false);
    db.exec("CREATE TRIGGER no_rule BEFORE UPDATE ON pending_operations BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await storage.savePendingOperation({ type: 'markRead', folderPath: 'Projects', uid: 1, retryCount: 0 });
    await expect(storage.renameFolder(id, { path: 'New', name: 'New' })).rejects.toThrow('disk full');
    expect(all()).toBe(before);
  });

  // Breaks: a name with a "|" (kept as "_" on the mail) takes the folder off its mail; or only its display name changes and the mail is touched.
  it('knows a name the mail carries in another spelling', async () => {
    const id = await seed();
    await storage.renameFolder(id, { path: 'A|B', name: 'A|B' });
    await storage.renameFolder(id, { path: 'A_B', name: 'A_B' });
    await storage.renameFolder(id, { path: 'A_B', name: 'Shown' });
    expect([rowOf('a')?.tags, (await storage.getFolder(id))?.name]).toEqual(['|A_B|', 'Shown']);
  });
});
