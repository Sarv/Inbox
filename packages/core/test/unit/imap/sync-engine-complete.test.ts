import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IMAPConnectionPool } from '../../../src/imap/connection-pool';
import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';
import { IMAPError, type IMAPFolder } from '../../../src/types/imap';

/**
 * What a sync says about itself: `complete: false` when mail the server has was
 * left out. The window shows "Sync issue" by it, so a wrong `true` reads as
 * "you have all your mail" while a folder was never fetched, and a wrong `false`
 * is an alarm that never goes away. The real engine over one fake server, over
 * its one connection and over the pool.
 */

const FOLDER = 'Projects';
const SENT = 'Sent';
const imapFolder = (path: string): IMAPFolder => ({
  name: path, path, delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [],
});
const timeout = () => Object.assign(new Error('IMAP FETCH timed out'), { code: 'ETIMEDOUT' });
const refused = () => new IMAPError('Command failed: NO not permitted', 'FETCH_ERROR', 'not permitted', 'UID FETCH', 'NO');

beforeEach(() => {
  resetFakeMessageIds();
  resetFakeStorageIds();
  for (const level of ['debug', 'log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function account() {
  const server = new FakeImapServer({ condstore: true });
  const db = new FakeEmailStorage();
  for (const path of ['INBOX', FOLDER, SENT]) {
    server.addFolder(path, { uidValidity: 7 });
    db.addFolder(path, { uidValidity: 7 });
  }
  const engine = new SyncEngine(db.asStorage());
  vi.spyOn(engine, 'isConnected').mockReturnValue(true);
  const internals = engine as unknown as {
    connectionManager: { _client: unknown; ensureConnection: () => Promise<boolean> };
    connectionPool: unknown;
    folderSyncer: { syncFolder: (client: unknown, folder: IMAPFolder, ...rest: unknown[]) => Promise<unknown> };
    reselectMonitoredFolder: () => Promise<void>;
  };
  internals.connectionManager._client = server;
  internals.connectionManager.ensureConnection = async () => true;
  internals.reselectMonitoredFolder = async () => {};
  vi.spyOn(server, 'listFolders').mockResolvedValue(['INBOX', FOLDER, SENT].map(imapFolder));

  /** The real pool's `parallel`, with `connect` in place of its connections. */
  const usePool = (connect: () => FakeImapServer = () => server, parkMs = () => 0) => {
    const pool = new IMAPConnectionPool({ connectGate: parkMs });
    vi.spyOn(pool, 'isInitialized').mockReturnValue(true);
    vi.spyOn(pool, 'withConnection').mockImplementation(async (run) => run(connect(), () => undefined));
    internals.connectionPool = pool;
    return pool;
  };
  const add = (count: number, folder = FOLDER) =>
    server.addMessages(folder, count, { subject: 'Status', from: 'sender@example.org', to: ['me@example.com'] });
  const rows = (folder = FOLDER) => db.rowsTaggedWith(folder).length;
  return { server, db, engine, internals, usePool, add, rows };
}

/** `method` of the server fails with `error` while `folder` is the open one, until the returned undo. */
function failsIn(server: FakeImapServer, folder: string, error: () => Error) {
  const real = server.selectFolder.bind(server);
  const spy = vi.spyOn(server, 'selectFolder').mockImplementation(async (path, ...rest) => {
    if (path === folder) throw error();
    return real(path, ...rest);
  });
  return () => spy.mockRestore();
}

describe.each([['over one connection', false], ['over the pool', true]] as const)('SyncEngine.syncAll %s', (_name, parallelSync) => {
  const open = () => {
    const a = account();
    if (parallelSync) a.usePool();
    return { ...a, sync: () => a.engine.syncAll({ parallelSync }) };
  };

  // Breaks: "Sync issue" is shown after a sync that got everything, or for good after one that did not.
  it('says it got everything when it did, also with nothing new', async () => {
    const a = open();
    a.add(3);
    expect(await a.sync()).toEqual({ complete: true });
    expect(await a.sync()).toEqual({ complete: true });
    expect(a.rows()).toBe(3);
  });

  // THE regression: a whole folder's sync timed out, its new mail stayed on the server, and the bar said "Live".
  it('says it left mail out when a whole folder failed, and that it is over once the folder is in', async () => {
    const a = open();
    a.add(2);
    await a.sync();
    a.add(2);
    const back = failsIn(a.server, FOLDER, timeout);
    expect(await a.sync()).toEqual({ complete: false });
    expect(a.rows()).toBe(2);
    back();
    expect(await a.sync()).toEqual({ complete: true });
    expect(a.rows()).toBe(4);
  });

  // Breaks: a folder whose sync broke off on this computer's side (the database was locked) counts as synced.
  it('says it left mail out when a folder\'s sync broke off', async () => {
    const a = open();
    const real = a.internals.folderSyncer.syncFolder.bind(a.internals.folderSyncer);
    const spy = vi.spyOn(a.internals.folderSyncer, 'syncFolder').mockImplementation(async (client, folder, ...rest) => {
      if (folder.path === FOLDER) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return real(client, folder, ...rest);
    });
    a.add(1);
    a.add(1, 'INBOX');
    expect(await a.sync()).toEqual({ complete: false });
    expect(a.rows('INBOX')).toBe(1);
    spy.mockRestore();
    expect(await a.sync()).toEqual({ complete: true });
  });

  // Breaks: one folder the server never lets this app read shows "Sync issue" on the account for ever.
  it('says nothing about a folder the server refuses for good', async () => {
    const a = open();
    a.add(1);
    failsIn(a.server, FOLDER, refused);
    expect(await a.sync()).toEqual({ complete: true });
  });

  // Breaks: an Inbox the server refuses to open looks like an Inbox without new mail.
  it('says so when it is the Inbox that is refused', async () => {
    const a = open();
    a.add(1, 'INBOX');
    failsIn(a.server, 'INBOX', refused);
    expect(await a.sync()).toEqual({ complete: false });
  });

  // Breaks: a first sync whose newest messages failed to arrive says it is done.
  it('says it left mail out when a batch of a first sync failed', async () => {
    const a = open();
    a.add(3);
    const fetch = a.server.fetchMessages.bind(a.server);
    let failed = false;
    vi.spyOn(a.server, 'fetchMessages').mockImplementation(async (...args) => {
      if (!failed) { failed = true; throw timeout(); }
      return fetch(...args);
    });
    expect(await a.sync()).toEqual({ complete: false });
    expect(await a.sync()).toEqual({ complete: true });
    expect(a.rows()).toBe(3);
  });

  // Breaks: new mail of which only the newest part arrived counts as all of it.
  it('says it left mail out when new mail was cut off between two parts', async () => {
    const a = open();
    a.add(2);
    await a.sync();
    // More than one part apart, with few messages on the server (see skip-unchanged-after-failure.test.ts).
    const uids = a.add(100);
    for (const uid of uids.slice(9, 91)) a.server.expungeOnServer(FOLDER, uid);
    const real = a.server.fetchMessagesByUidRange.bind(a.server);
    let calls = 0;
    vi.spyOn(a.server, 'fetchMessagesByUidRange').mockImplementation(async (lo, hi, options) => {
      calls += 1;
      if (calls === 2) throw timeout();
      return real(lo, hi, options);
    });
    expect(await a.sync()).toEqual({ complete: false });
    expect(await a.sync()).toEqual({ complete: true });
    expect(a.rows()).toBe(20);
  });

  describe('older mail that is missing here', () => {
    /** A folder in sync but for its second message, which never got here. */
    const withGap = async (folder = FOLDER) => {
      const a = open();
      a.add(5, folder);
      await a.sync();
      const gone = a.db.rowsTaggedWith(folder).find((row) => row.uid === 2)!;
      await a.db.asStorage().deleteEmail(gone.id);
      expect(a.rows(folder)).toBe(4);
      const fill = vi.spyOn(a.server, 'fetchMessagesByUID');
      return { ...a, fill, sync: () => a.engine.syncAll({ parallelSync, skipUnchanged: false }) };
    };

    // THE regression: a gap the app knew about and could not fill was reported as a sync that got everything.
    it('says so for as long as it cannot be fetched, and not after', async () => {
      const a = await withGap();
      a.fill.mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout());
      expect(await a.sync()).toEqual({ complete: false });
      expect(await a.sync()).toEqual({ complete: false });
      expect(await a.sync()).toEqual({ complete: true });
      expect(a.rows()).toBe(5);
    });

    // Breaks: the folder counts as unchanged after a failed fill, and the gap stays until other mail comes in.
    it('is looked for by the next ordinary sync, with no new mail in between', async () => {
      const a = await withGap();
      a.fill.mockRejectedValueOnce(timeout());
      await a.sync();
      expect(await a.engine.syncAll({ parallelSync })).toEqual({ complete: true });
      expect(a.rows()).toBe(5);
    });

    // Breaks: the failed fill is forgotten when the folder also had news for this app, which turns out to be gone already.
    it.each([FOLDER, SENT])('says so when the newest message of %s was removed again', async (folder) => {
      const a = await withGap(folder);
      a.fill.mockRejectedValueOnce(timeout());
      const [uid] = a.add(1, folder);
      a.server.expungeOnServer(folder, uid);
      expect(await a.sync()).toEqual({ complete: false });
    });

    // Breaks: with new mail beside the gap, the failed fill is forgotten.
    it('says so also when new mail came in the same sync', async () => {
      const a = await withGap();
      a.fill.mockRejectedValueOnce(timeout());
      a.add(1);
      expect(await a.sync()).toEqual({ complete: false });
      expect(a.rows()).toBe(5);
    });

    // Breaks: one damaged message the server will not hand out shows "Sync issue" for ever.
    it('says nothing about a message the server refuses to hand out', async () => {
      const a = await withGap();
      a.fill.mockRejectedValue(refused());
      expect(await a.sync()).toEqual({ complete: true });
    });

    // Breaks: a sync that only looks at flags hides that it could not fill the gap.
    it('says so in a sync of the flags only', async () => {
      const a = await withGap();
      a.fill.mockRejectedValueOnce(timeout());
      expect(await a.engine.syncAll({ parallelSync, skipUnchanged: false, flagsOnly: true })).toEqual({ complete: false });
    });
  });
});

describe('SyncEngine.syncAll and folders that got no connection', () => {
  const noConnection = () => Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
  /** The folder list comes in; the folders after `lets` ones get no connection. */
  const withFew = (lets: number, parkMs = () => 0) => {
    const a = account();
    a.add(2);
    let asked = 0;
    const pool = a.usePool(() => {
      asked += 1;
      if (asked > 1 + lets) throw noConnection();
      return a.server;
    }, parkMs);
    return { ...a, pool };
  };

  // Breaks: folders that were never synced, because no connection could be opened for them, count as synced.
  it('says it left mail out', async () => {
    const a = withFew(1);
    expect(await a.engine.syncAll({ parallelSync: true })).toEqual({ complete: false });
  });

  // Breaks: every planned pause at the server's connection limit is shown as trouble with the mail server.
  it('says nothing about the planned pause at the connection limit', async () => {
    let parked = 0;
    const a = withFew(1, () => parked);
    const parallel = a.pool.parallel.bind(a.pool);
    vi.spyOn(a.pool, 'parallel').mockImplementation(async (...args) => { const done = await parallel(...args); parked = 95_000; return done; });
    expect(await a.engine.syncAll({ parallelSync: true })).toEqual({ complete: true });
  });

  // Breaks: closing an account while it syncs reports trouble, or throws, for an account that is gone.
  it('says nothing when the account was closed meanwhile', async () => {
    const a = withFew(1);
    const parallel = a.pool.parallel.bind(a.pool);
    vi.spyOn(a.pool, 'parallel').mockImplementation(async (...args) => { const done = await parallel(...args); a.internals.connectionPool = null; return done; });
    expect(await a.engine.syncAll({ parallelSync: true })).toEqual({ complete: true });
  });
});

// Breaks: one account's failed folder puts "Sync issue" on another account that is fine.
it('one account that left mail out says nothing about another', async () => {
  const a = account();
  const b = account();
  a.add(1);
  b.add(1);
  failsIn(a.server, FOLDER, timeout);
  expect(await Promise.all([a.engine.syncAll(), b.engine.syncAll()])).toEqual([{ complete: false }, { complete: true }]);
});

describe.each([['over one connection', false], ['over the pool', true]] as const)('SyncEngine.syncAll and a folder with a new name, %s', (_name, parallelSync) => {
  // Breaks: the folder list is stored without asking the server, so a rename in webmail leaves the old folder beside the new one,
  // or the actions that wait (offline, or in their Undo time) go to the name that is gone.
  it('follows it, with what waits for the server', async () => {
    const a = account();
    if (parallelSync) a.usePool();
    const [uid] = a.add(1);
    await a.engine.syncAll({ parallelSync });
    const { operationQueue } = a.engine as unknown as { operationQueue: { followFolderRename: (from: string, to: string) => void } };
    const follow = vi.spyOn(operationQueue, 'followFolderRename');

    await a.server.renameMailbox(FOLDER, 'Vorhaben');
    vi.mocked(a.server.listFolders).mockResolvedValue(['INBOX', 'Vorhaben', SENT].map(imapFolder));
    a.add(1, 'Vorhaben');
    expect(await a.engine.syncAll({ parallelSync })).toEqual({ complete: true });

    expect((await a.db.getFolders()).map((folder) => folder.path).sort()).toEqual(['INBOX', SENT, 'Vorhaben']);
    expect(a.db.rowsTaggedWith('Vorhaben').map((row) => row.uid).sort()).toEqual([uid, uid + 1]);
    expect(a.rows()).toBe(0);
    expect(follow.mock.calls).toEqual([[FOLDER, 'Vorhaben']]);
  });
});
