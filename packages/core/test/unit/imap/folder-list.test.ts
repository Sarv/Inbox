import { beforeEach, describe, expect, it, vi } from 'vitest';

import { folderIdsFor } from '../../../src/imap/folder-list';
import { FolderSyncer } from '../../../src/imap/folder-syncer';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';
import { captureLogs } from '../../../src/test-support/log-capture';
import { IMAPError, type IMAPFolder } from '../../../src/types/imap';
import { generateExactFolderId, generateFolderId } from '../../../src/utils/id';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

// Folders another mail program renamed or deleted. The app knew a folder by its
// name in small letters and never let a vanished one go: after a rename the old
// one stayed with all the mail, and no archive, star or delete on it ever reached
// the server again. The same on a real database: storage-node, folder-follow.test.ts.

const INBOX = 'INBOX';
const lost = () => new Error('Connection not available');

let server: FakeImapServer;
let db: FakeEmailStorage;
let syncer: FolderSyncer;
const renamed: string[][] = [];

beforeEach(async () => {
  resetFakeMessageIds();
  resetFakeStorageIds();
  vi.restoreAllMocks();
  renamed.length = 0;
  server = new FakeImapServer();
  await server.connect();
  db = new FakeEmailStorage();
  syncer = newSyncer();
});

const newSyncer = () => {
  const made = new FolderSyncer();
  made.setOnFolderRenamed((from, to) => { renamed.push([from, to]); });
  return made;
};
const asListed = (path: string, over: Partial<IMAPFolder> = {}): IMAPFolder => ({
  name: path.split('/').pop()!, path, delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [], ...over,
});
/** The folder list step of a sync. */
const list = async (folders?: IMAPFolder[]) =>
  syncer.syncFolderList(folders ?? (await server.listFolders()).map((folder) => asListed(folder.path)), db.asStorage(), server);
/** A folder with mail, the same on the server and here. */
const both = (path: string, mails = 1, uidValidity = 100 + path.length) => {
  server.addFolder(path, { uidValidity });
  const { id } = db.addFolder(path, { id: generateFolderId(path), uidValidity, lastSyncUid: mails });
  for (let i = 1; i <= mails; i++) {
    const messageId = `<${path.replace(/\W/g, '-')}-${i}@folders.test>`;
    const uid = server.addMessage(path, { messageId });
    db.seedEmail({ id: `${path}#${i}`, folderId: id, uid, messageId, tags: `|${path}|read|` });
  }
  return id;
};
const paths = async () => (await db.getFolders()).map((folder) => folder.path).sort();
const row = (id: string) => db.allRows().find((email) => email.id === id);

describe('folderIdsFor', () => {
  // Breaks: a server's second folder of the same letters ("projects" beside "Projects") is shown nowhere and its mail never arrives.
  it('gives two folders that differ in capitals an id each, and the same ones every time', () => {
    const first = folderIdsFor(['Projects', 'projects'], []);
    expect([...first.values()]).toEqual([generateFolderId('Projects'), generateExactFolderId('projects')]);
    const known = [...first].map(([path, id]) => ({ path, id }));
    expect(folderIdsFor(['projects', 'Projects', 'PROJECTS'], known)).toEqual(new Map([...first, ['PROJECTS', generateExactFolderId('PROJECTS')]]));
    expect(new Set([...first.values(), generateFolderId('PROJECTS'), generateExactFolderId('PROJECTS')]).size).toBe(3);
  });

  // Breaks: an Inbox stored by an older version as "Inbox" gets a second, empty Inbox beside it.
  it('knows the Inbox in any capitals', () => {
    expect(folderIdsFor(['INBOX'], [{ id: 'mine', path: 'Inbox' }]).get('INBOX')).toBe('mine');
  });
});

describe('a folder renamed on the server', () => {
  beforeEach(() => { both(INBOX); });

  // Breaks: "Kunden" renamed to "kunden" stops working for good: new mail never arrives, every action on its mail fails.
  it('takes its new capitals, and keeps its id and its mail', async () => {
    const id = both('Kunden & Co', 2);
    await server.renameMailbox('Kunden & Co', 'kunden & co');
    await list();
    expect(await paths()).toEqual([INBOX, 'kunden & co']);
    expect(await db.getFolderByPath('kunden & co')).toMatchObject({ id, uidValidity: 111, lastSyncUid: 2, name: 'kunden & co' });
    expect(row('Kunden & Co#1')).toMatchObject({ folderId: id, uid: 1, tags: '|read|kunden & co|' });
    expect(renamed).toEqual([['Kunden & Co', 'kunden & co']]);
  });

  // Breaks: without a connection at hand (or on a server that is slow to answer) the capitals would have to wait.
  it('needs nothing but the list for that', async () => {
    both('Kunden');
    await syncer.syncFolderList([asListed(INBOX), asListed('KUNDEN')], db.asStorage());
    expect(await paths()).toEqual([INBOX, 'KUNDEN']);
  });

  // Breaks: "Projects" and "projects" swap their mail, because either is taken for the other in new capitals.
  it('does not guess when two folders share the letters', async () => {
    both('Projects', 1, 7);
    server.addFolder('projects', { uidValidity: 8 });
    server.addFolder('PROJECTS', { uidValidity: 9 });
    await server.deleteMailbox('Projects');
    await list();
    expect(renamed).toEqual([]);
    expect(await paths()).toEqual([INBOX, 'PROJECTS', 'Projects', 'projects']);
    expect(row('Projects#1')?.tags).toBe('|Projects|read|');
  });

  // Breaks: after a rename in webmail both folders are listed with the same mail, and archive, star and delete fail in both.
  it('is recognised by its mail under another name', async () => {
    const id = both('Projects', 12);
    server.addFolder('Unrelated', { uidValidity: 5 });
    await server.renameMailbox('Projects', 'Vorhaben');
    server.expungeOnServer('Vorhaben', 12); // deleted meanwhile: says nothing about the others
    await list();
    expect(await paths()).toEqual([INBOX, 'Unrelated', 'Vorhaben']);
    expect(await db.getFolderByPath('Vorhaben')).toMatchObject({ id });
    expect(row('Projects#3')).toMatchObject({ folderId: id, uid: 3, tags: '|read|Vorhaben|' });
    expect(server.callCount('getFolderStatus')).toBe(2);
  });

  // Breaks: a renamed parent leaves the folders under it behind, or mixes them up.
  it('is followed with the folders under it', async () => {
    const ids = ['Work', 'Work/A', 'Work/B'].map((path) => both(path, 2, 1)); // a server that numbers all folders the same
    for (const path of ['Work', 'Work/A', 'Work/B']) await server.renameMailbox(path, path.replace('Work', 'Arbeit'));
    await list();
    expect(await Promise.all(['Arbeit', 'Arbeit/A', 'Arbeit/B'].map(async (path) => (await db.getFolderByPath(path))?.id))).toEqual(ids);
  });

  // Breaks: a new folder that happens to have the same numbering takes over the mail of a deleted one.
  it('is not mistaken for a new folder with other mail', async () => {
    both('Projects', 2);
    await server.deleteMailbox('Projects');
    server.addFolder('New', { uidValidity: 108 });
    server.addFolder('Empty', { uidValidity: 108 });
    server.addMessage('New', { messageId: '<Projects-1@folders.test>' });
    server.addMessage('New', { messageId: '<another@folders.test>' });
    await list();
    expect(renamed).toEqual([]);
    expect(row('Projects#1')?.tags).toBe('|Projects|read|');
  });

  // Breaks: most folders are filled by the background download, which stores no numbering: renamed, its mail leaves and is downloaded again.
  it('is recognised without a numbering by all of its mail, the last one too', async () => {
    const id = both('Projects', 30);
    db.folder('Projects').uidValidity = null;
    await server.renameMailbox('Projects', 'Vorhaben');
    await list();
    expect(await db.getFolderByPath('Vorhaben')).toMatchObject({ id });
  });

  // Breaks: mail copied one by one to a new folder has other numbers there, and an action on one reaches another.
  it.each([['no numbering', null, 29], ['no numbering', null, 12], ['the numbering of the new one', 7, 12]])('is not taken for a copy that numbers its mail anew, with %s (%s, without mail %i)', async (_name, uidValidity, without) => {
    both('Projects', 30, 7);
    await db.deleteEmail(`Projects#${without}`);
    db.folder('Projects').uidValidity = uidValidity;
    server.addFolder('Copy', { uidValidity: 7 });
    for (let i = 1; i <= 30; i++) if (i !== without) server.addMessage('Copy', { messageId: `<Projects-${i}@folders.test>` });
    await server.deleteMailbox('Projects');
    await list();
    expect(renamed).toEqual([]);
  });

  // Breaks: a folder whose rows hold no number of the server is compared by nothing, and the first new folder wins.
  it.each([
    ['only mail the server never had', { uid: 0 }],
    ['only mail without a Message-ID', { messageId: '<missing-0a@sarvinbox.local>' }],
  ])('cannot be recognised when it holds %s', async (_name, mail) => {
    const id = both('Projects');
    Object.assign(row('Projects#1')!, mail);
    await server.renameMailbox('Projects', 'Vorhaben');
    await list();
    expect(renamed).toEqual([]);
    expect((await db.getFolderByPath('Projects'))?.id).toBe(id);
  });

  // Breaks: an account with hundreds of new folders of one numbering (some servers have just the one) opens each of them on every sync.
  it('is looked for in a few new folders only', async () => {
    both('Projects', 1, 1);
    await server.deleteMailbox('Projects');
    for (let i = 0; i < 9; i++) server.addFolder(`New ${i}`, { uidValidity: 1 });
    await list();
    expect(server.callCount('selectFolder')).toBe(5);
  });

  // Breaks: a renamed parent of many folders (all of one numbering) leaves most of them behind, for their number.
  it('is looked for first where its own name is the same', async () => {
    both('Work/Clients', 1, 1);
    for (let i = 0; i < 9; i++) server.addFolder(`Arbeit/A ${i}`, { uidValidity: 1 });
    await server.renameMailbox('Work/Clients', 'Arbeit/Clients');
    await list();
    expect(renamed).toEqual([['Work/Clients', 'Arbeit/Clients']]);
    expect(server.callCount('selectFolder')).toBe(1);
  });

  // Breaks: mail copied to a folder with a numbering of its own is taken for the old folder, and actions reach the wrong mail there.
  it('is not a copy with its own numbering', async () => {
    both('Projects', 1, 7);
    await server.deleteMailbox('Projects');
    server.addFolder('Copy', { uidValidity: 8 });
    server.addMessage('Copy', { messageId: '<Projects-1@folders.test>' });
    await list();
    expect([renamed, server.callCount('selectFolder')]).toEqual([[], 0]);
  });

  // Breaks: a server that writes "Inbox" one time and "INBOX" the next has every mail of it filed anew each time, or taken away.
  it('is never the Inbox, whatever its capitals', async () => {
    db.folder(INBOX).path = 'Inbox';
    for (let i = 0; i < 3; i++) await list();
    expect([renamed, (await db.getFolders()).length, row(`${INBOX}#1`)?.uid]).toEqual([[], 1, 1]);
  });

  // Breaks: a new folder the server does not let the app read keeps the account from syncing.
  it('is still found when another new folder cannot be opened', async () => {
    both('Projects', 1, 1);
    server.addFolder('A closed one', { uidValidity: 1 });
    server.refuseToOpen('A closed one');
    await server.renameMailbox('Projects', 'Vorhaben');
    await list();
    expect(renamed).toEqual([['Projects', 'Vorhaben']]);
  });

  // Breaks: a line that drops at the wrong moment makes the renamed folder a second one for good.
  it('waits for the next list when the line drops, and does not wait for ever', async () => {
    both('Projects');
    await server.renameMailbox('Projects', 'Vorhaben');
    const status = vi.spyOn(server, 'getFolderStatus').mockRejectedValue(lost());
    await expect(list()).rejects.toThrow('Connection not available');
    expect(await paths()).toEqual([INBOX, 'Projects']);

    await list(); // a server that never answers this must not stop the account
    expect(await paths()).toEqual([INBOX, 'Projects', 'Vorhaben']);

    status.mockRestore();
    db = new FakeEmailStorage();
    syncer = newSyncer();
    both('Drafts 2');
    db.addFolder(INBOX, { id: generateFolderId(INBOX) });
    await server.renameMailbox('Drafts 2', 'Entwürfe 2');
    vi.spyOn(server, 'getFolderStatus').mockRejectedValueOnce(lost());
    await expect(list()).rejects.toThrow();
    await list();
    expect(renamed).toEqual([['Drafts 2', 'Entwürfe 2']]);
  });

  // Breaks: a database that has the new name already (or cannot rename) loses the folder from the list.
  it('stays a folder of its own when the database cannot rename it', async () => {
    both('Projects');
    await server.renameMailbox('Projects', 'Vorhaben');
    vi.spyOn(db, 'renameFolder').mockResolvedValue(false);
    await list();
    expect(await paths()).toEqual([INBOX, 'Projects', 'Vorhaben']);
    expect(renamed).toEqual([]);
  });
});

describe('a folder that is gone from the server', () => {
  beforeEach(() => { both(INBOX); });

  // Breaks: a folder deleted in webmail stays in the app with its mail for good, and every action on that mail fails.
  it('lets go of its mail at the second list, to where that is now or away', async () => {
    const gone = both('Projects', 3);
    const kept = both('Vorhaben');
    db.folder('Vorhaben').lastSyncUid = 9;
    Object.assign(db.folder('Vorhaben'), { lastKnownUidnext: 10 });
    row('Projects#1')!.tags = '|Projects|Vorhaben|read|'; // read there before: both names on one mail
    row('Projects#2')!.uid = null;
    await server.deleteMailbox('Projects');

    await list();
    expect(row('Projects#1')?.folderId).toBe(gone);
    await list();
    expect(row('Projects#1')).toMatchObject({ folderId: kept, uid: null, tags: '|Vorhaben|read|' });
    expect([row('Projects#2'), row('Projects#3')]).toEqual([undefined, undefined]);
    expect(row(`${INBOX}#1`)).toBeDefined();
    expect(await db.getFolderByPath('Vorhaben')).toMatchObject({ lastKnownUidnext: null, totalCount: 2 });
  });

  // Breaks: a server that is being repaired, a dropped line or a refused folder deletes the user's mail here.
  it.each<[string, () => void]>([
    ['is missing from one list only', () => { server.addFolder('Projects', { uidValidity: 108 }); }],
    ['can be opened all the same', () => { vi.spyOn(server, 'withFolder').mockResolvedValue(undefined); }],
    ['cannot be asked about', () => { vi.spyOn(server, 'withFolder').mockRejectedValue(lost()); }],
    ['is refused for another reason', () => { vi.spyOn(server, 'withFolder').mockRejectedValue(new IMAPError('no', 'SELECT_FOLDER_ERROR', 'Permission denied', undefined, 'NO')); }],
  ])('keeps its mail when it %s', async (_name, happens) => {
    both('Projects');
    await server.deleteMailbox('Projects');
    await list();
    happens();
    await list();
    expect(row('Projects#1')).toBeDefined();
  });

  // Breaks: two single misses, days apart, count as two in a row.
  it('starts counting again when a list has the folder', async () => {
    both('Projects');
    const all = (await server.listFolders()).map((folder) => asListed(folder.path));
    await server.deleteMailbox('Projects');
    await list([asListed(INBOX)]);
    await list(all);
    await list([asListed(INBOX)]);
    expect(row('Projects#1')).toBeDefined();
    await list([asListed(INBOX)]);
    expect(row('Projects#1')).toBeUndefined();
  });

  // Breaks: a list cut short by the server (no Inbox in it), or an empty one, empties the account.
  it.each([[[]], [[asListed('Other')]]])('is not gone because of a list without an Inbox', async (short: IMAPFolder[]) => {
    both('Projects');
    await server.deleteMailbox('Projects');
    for (let i = 0; i < 3; i++) await list(short);
    expect([row('Projects#1'), row(`${INBOX}#1`)].every(Boolean)).toBe(true);
  });

  // Breaks: drafts and sent copies that exist on this computer alone are deleted with the folder; or a mail on its way into it is.
  it('keeps what the server never had, and what an action still moves there', async () => {
    both('Projects', 3);
    row('Projects#1')!.uid = 0;
    row('Projects#2')!.uid = null;
    Object.assign(db, { getPendingOperationMessageIds: async () => ['<projects-2@FOLDERS.test>'] });
    await server.deleteMailbox('Projects');
    await list();
    await list();
    expect(db.allRows().map((email) => email.id).sort()).toEqual([`${INBOX}#1`, 'Projects#1', 'Projects#2']);
  });

  // Breaks: a folder deleted in webmail that has folders under it lives on there as a mere container, and its mail here for ever.
  it('is gone, too, when only the folders under it are left', async () => {
    both('Projects');
    both('Projects/A');
    server.refuseToOpen('Projects');
    const listed = [asListed(INBOX), asListed('Projects', { selectable: false, children: [asListed('Projects/A')] })];
    await list(listed);
    await list(listed);
    expect([row('Projects#1'), row('Projects/A#1')?.uid]).toEqual([undefined, 1]);
    expect(await paths()).toEqual([INBOX, 'Projects', 'Projects/A']);
  });

  // Breaks: a database that fails half way ends the sync of the whole account.
  it('is tried again at the next list when the database fails', async () => {
    both('Projects');
    await server.deleteMailbox('Projects');
    await list();
    vi.spyOn(db, 'unlinkOrDeleteEmailsFromFolder').mockRejectedValueOnce(new Error('database is locked'));
    await list();
    expect(row('Projects#1')).toBeDefined();
    await list();
    expect(row('Projects#1')).toBeUndefined();
  });
});

describe('the folder list step', () => {
  // Breaks: a database that cannot be read for a moment is taken for one without folders, and every folder is filed anew.
  it('stores nothing when the folders here cannot be read', async () => {
    both(INBOX);
    vi.spyOn(db, 'getFolders').mockRejectedValueOnce(new Error('database is locked'));
    await list([asListed(INBOX), asListed('New')]);
    expect(await paths()).toEqual([INBOX]);
  });

  // Breaks: the names of the user's folders are in the log file he sends with a report.
  it('writes no folder name to the log', async () => {
    const logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
    both(INBOX);
    both('Secret plans', 1);
    both('Secret divorce', 1);
    await server.renameMailbox('Secret plans', 'Secret takeover');
    await server.deleteMailbox('Secret divorce');
    vi.spyOn(server, 'getFolderStatus').mockRejectedValueOnce(lost());
    await expect(list()).rejects.toThrow();
    await list();
    await list();
    logs.stop();
    expect(row('Secret divorce#1')).toBeUndefined();
    expect(logs.lines.length).toBeGreaterThan(3);
    expect(logs.lines.join()).not.toMatch(/secret/i);
  });
});
