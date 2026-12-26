import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncEngine } from '../../../src/imap/sync-engine';
import { getEventBus } from '../../../src/pipeline/event-bus';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';

// Mail that another device, or a rule on the server, put into a folder nobody
// watches: `fetchNewMail`, which the folder check calls when the folder's UIDNEXT
// went up. What breaks if this file goes red (MOVED-MAIL-MISSING-UNTIL-FOLDER-OPENED):
// such mail is in no list and no search until the folder is opened, or every check
// downloads it again.

beforeEach(() => { resetFakeMessageIds(); resetFakeStorageIds(); });
afterEach(() => { vi.restoreAllMocks(); });

/** What tells a mail from another one with its Message-ID. */
const SAME = { subject: 'Offer', date: Date.UTC(2026, 0, 1) / 1000 };

async function setup({ pool = false } = {}) {
  const server = new FakeImapServer();
  const db = new FakeEmailStorage();
  for (const path of ['INBOX', 'Projects']) {
    server.addFolder(path, { uidValidity: 1 });
    db.addFolder(path, { uidValidity: 1 });
  }
  const engine = new SyncEngine(db.asStorage());
  const state = { connected: true, syncing: false };
  const internals = engine as unknown as Record<string, unknown> & { connectionManager: { _client: unknown; isConnected: () => boolean }; realtimeManager: { getMonitoredFolder: () => string; getMode: () => string } };
  internals.connectionManager._client = server;
  internals.connectionManager.isConnected = () => state.connected;
  internals.realtimeManager.getMonitoredFolder = () => 'INBOX';
  internals.realtimeManager.getMode = () => 'idle';
  internals.isSyncing = () => state.syncing;
  const spare = new FakeImapServer();
  if (pool) {
    spare.addFolder('Projects', { uidValidity: 1 });
    internals.connectionPool = { isInitialized: () => true, withConnection: (run: (client: unknown) => unknown) => run(spare) };
  }
  await server.selectFolder('INBOX');
  return { server, spare, db, engine, state };
}

describe('a label made on the server', () => {
  const make = async (engine: SyncEngine, server: FakeImapServer, name: string) => {
    (engine as unknown as { operationQueue: { client: unknown } }).operationQueue.client = server;
    return engine.createServerLabel(name);
  };

  // Breaks (WEBMAIL-LABEL-LATE): a new label opens without a look at its folder, and mail another
  // device put there is missing until something else happens to read the list of folders.
  it('is a folder the app knows at once', async () => {
    const { server, db, engine } = await setup();
    expect(await make(engine, server, 'Clients')).toBe(true);
    expect(await db.getFolderByPath('Clients')).not.toBeNull();
    server.addMessages('Clients', 1);
    expect(await engine.fetchNewMail('Clients', 1, 2)).toEqual({ stored: 1, nextUid: 2 });
  });

  // Breaks: a list that does not come loses the label in webmail, or a refused label reads the list for nothing.
  it('is made also when the list of folders cannot be read, and a refused one reads no list', async () => {
    const { server, db, engine } = await setup();
    const list = vi.spyOn(server, 'listFolders').mockRejectedValueOnce(new Error('Connection closed'));
    expect(await make(engine, server, 'Clients')).toBe(true);
    expect(await db.getFolderByPath('Clients')).toBeNull();
    vi.spyOn(server, 'createMailbox').mockRejectedValueOnce(new Error('no permission'));
    expect(await make(engine, server, 'Suppliers')).toBe(false);
    expect(list).toHaveBeenCalledOnce();
  });
});

describe('the new mail of a folder', () => {
  it('comes in once, with its number in the folder, and the Inbox is watched again', async () => {
    const { server, db, engine } = await setup();
    server.addMessages('Projects', 3);
    const fetch = vi.spyOn(server, 'fetchMessagesByUidRange');
    expect(await engine.fetchNewMail('Projects', 2, 4)).toEqual({ stored: 2, nextUid: 4 });
    // Only what is new, and only the headers: no list of the folder, no flags, no deletions.
    expect(fetch.mock.calls).toEqual([[2, 3, { fetchHeaders: true, fetchBody: false, fetchBodyStructure: true }]]);
    expect(server.callCount('fetchAllUIDs') + server.callCount('fetchAllFlags')).toBe(0);
    expect(db.rowsPrimaryIn('Projects').map((email) => email.uid)).toEqual([2, 3]);
    expect(db.callCount('recalculateFolderCounts')).toBe(1);
    expect(server.getCurrentFolder()).toBe('INBOX');
  });

  // Breaks: sorting mail on the phone rings on the computer for every mail that was moved.
  it('is not announced as mail that has just arrived', async () => {
    const { server, engine } = await setup();
    server.addMessages('Projects', 1);
    const synced = vi.fn();
    const stop = getEventBus().on('email:synced', synced);
    await engine.fetchNewMail('Projects', 1, 2);
    if (typeof stop === 'function') stop();
    expect(synced).not.toHaveBeenCalled();
  });

  // Breaks: 5,000 mails moved at once hold the connection, and the Inbox check with it, for minutes.
  it('comes in at most 100 at a time, and the next call goes on there', async () => {
    const { server, db, engine } = await setup();
    server.addMessages('Projects', 150);
    expect(await engine.fetchNewMail('Projects', 1, 151)).toEqual({ stored: 100, nextUid: 101 });
    expect(await engine.fetchNewMail('Projects', 101, 151)).toEqual({ stored: 50, nextUid: 151 });
    expect(db.rowsPrimaryIn('Projects')).toHaveLength(150);
  });

  // Breaks: mail the app knows from another folder is stored a second time, or is not listed in the new one.
  it('is the mail that is here already when it only moved', async () => {
    const { server, db, engine } = await setup();
    const known = db.seedEmail({ folderId: db.folderId('INBOX'), uid: 9, messageId: '<moved@t>', tags: '|INBOX|Azul|', ...SAME });
    server.addMessage('Projects', { messageId: '<moved@t>', subject: SAME.subject, date: new Date(SAME.date * 1000) });
    expect(await engine.fetchNewMail('Projects', 1, 2)).toEqual({ stored: 1, nextUid: 2 });
    expect(db.tagsOf(known.id).sort()).toEqual(['Azul', 'INBOX', 'Projects']);
  });

  // Breaks: one mail that could not be stored for a moment is never asked for again.
  it('is asked for again from the first one that failed', async () => {
    const { server, db, engine } = await setup();
    server.addMessage('Projects');
    server.addMessage('Projects', { messageId: '<second@t>', subject: SAME.subject, date: new Date(SAME.date * 1000) });
    server.addMessage('Projects');
    const second = db.seedEmail({ folderId: db.folderId('INBOX'), uid: 9, messageId: '<second@t>', tags: '|INBOX|', ...SAME });
    vi.spyOn(db, 'linkEmailToFolder').mockRejectedValueOnce(new Error('database is locked'));
    expect(await engine.fetchNewMail('Projects', 1, 4)).toEqual({ stored: 2, nextUid: 2 });
    expect(await engine.fetchNewMail('Projects', 2, 4)).toMatchObject({ nextUid: 4 });
    expect(db.tagsOf(second.id).sort()).toEqual(['INBOX', 'Projects']);
    // A whole batch that could not be stored counts as not asked for.
    server.addMessages('Projects', 1);
    vi.spyOn(db, 'insertEmailBatch').mockRejectedValueOnce(new Error('disk full'));
    await expect(engine.fetchNewMail('Projects', 4, 5)).rejects.toThrow('disk full');
  });

  // Breaks: after the server numbered the folder anew, the UIDs name other mail.
  it('is left for the next check when the folder was numbered anew', async () => {
    const { server, db, engine } = await setup();
    server.addMessages('Projects', 2);
    server.bumpUidValidity('Projects');
    expect(await engine.fetchNewMail('Projects', 1, 3)).toBeNull();
    expect(db.rowsPrimaryIn('Projects')).toEqual([]);
  });

  // Breaks: a check without a connection counts the mail as asked for; or takes the only one from a sync.
  it('is not asked for without a connection to spare, or in a folder that is gone', async () => {
    const { server, engine, state } = await setup();
    server.addMessages('Projects', 1);
    const fetch = vi.spyOn(server, 'fetchMessagesByUidRange');
    expect(await engine.fetchNewMail('Gone', 1, 2)).toBeNull();
    state.syncing = true;
    expect(await engine.fetchNewMail('Projects', 1, 2)).toBeNull();
    state.syncing = false;
    state.connected = false;
    expect(await engine.fetchNewMail('Projects', 1, 2)).toBeNull();
    state.connected = true;
    Object.assign(server, { fetchMessagesByUidRange: undefined });
    expect(await engine.fetchNewMail('Projects', 1, 2)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  // Breaks: a line that drops is taken for "nothing new", or leaves the Inbox unwatched.
  it('says so when the server does not answer', async () => {
    const { server, engine } = await setup();
    server.addMessages('Projects', 1);
    vi.spyOn(server, 'fetchMessagesByUidRange').mockRejectedValueOnce(new Error('Connection closed'));
    await expect(engine.fetchNewMail('Projects', 1, 2)).rejects.toThrow('Connection closed');
    expect(server.getCurrentFolder()).toBe('INBOX');
  });

  // Breaks: the check waits for a sync although there is a second connection, or does not use it.
  it('comes over a spare connection while a sync runs, and a failed recount loses nothing', async () => {
    const { server, spare, db, engine, state } = await setup({ pool: true });
    state.syncing = true;
    spare.addMessages('Projects', 1);
    vi.spyOn(db, 'recalculateFolderCounts').mockRejectedValueOnce(new Error('database is locked'));
    const select = vi.spyOn(server, 'selectFolder');
    expect(await engine.fetchNewMail('Projects', 1, 2)).toEqual({ stored: 1, nextUid: 2 });
    expect(select).not.toHaveBeenCalled();
  });
});
