import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';

// The app is started while the mail server is away, and gets in later. The real
// engine, connection manager and pool, over one fake server.

const h = vi.hoisted(() => ({ primary: null as unknown, pooled: [] as unknown[], makePooled: (): unknown => null }));
vi.mock('../../../src/imap/imapflow-client', () => ({
  ImapFlowClient: class {
    constructor(options?: { role?: string }) {
      if (options?.role !== 'background') return h.primary as never;
      const client = h.makePooled();
      h.pooled.push(client);
      return client as never;
    }
  },
}));

const CONFIG = { host: 'imap.test.local', port: 993, username: 'me@test.local', password: 'pw' } as never;
const POOL = { maxConnections: 3, connectionTimeout: 1_000, idleTimeout: 60_000, connectGate: () => 0, onConnectError: vi.fn() };
const down = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

let server: FakeImapServer;
let db: FakeEmailStorage;
let engine: SyncEngine;
const mailIn = (path: string) => server.messageIdsIn(path);

beforeEach(() => {
  resetFakeMessageIds();
  resetFakeStorageIds();
  for (const level of ['debug', 'log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  server = new FakeImapServer({ events: true });
  h.primary = server;
  h.pooled = [];
  h.makePooled = () => new FakeImapServer({ events: true });
  for (const path of ['INBOX', 'Archive', 'Trash']) server.addFolder(path);
  server.addMessages('INBOX', 3, {});
  db = new FakeEmailStorage();
  for (const path of ['INBOX', 'Archive', 'Trash']) db.addFolder(path, { uidValidity: 1 });
  withPendingRows(db);
  engine = new SyncEngine(db.asStorage());
});
afterEach(async () => {
  await engine.disconnect();
  vi.restoreAllMocks();
});

/** The table of waiting actions, which the shared fake does not have. */
function withPendingRows(storage: object): void {
  type Row = Record<string, unknown> & { id: number; status: string };
  let rows: Row[] = [];
  let nextId = 1;
  const save = (op: Record<string, unknown>) => { rows.push({ ...op, id: nextId, status: 'pending' }); return nextId++; };
  const remove = (ids: number[]) => { rows = rows.filter((row) => !ids.includes(row.id)); };
  Object.assign(storage, {
    savePendingOperation: async (op: Record<string, unknown>) => save(op),
    savePendingOperationsBatch: async (ops: Array<Record<string, unknown>>) => ops.map(save),
    getPendingOperations: async () => rows.map((row) => ({ ...row })),
    getFailedOperations: async () => [],
    claimPendingOperations: async (ids: number[]) => rows.filter((row) => ids.includes(row.id) && row.status === 'pending').map((row) => { row.status = 'executing'; return row.id; }),
    updatePendingOperationStatus: async (id: number, status: string) => { for (const row of rows) if (row.id === id) row.status = status; },
    deletePendingOperation: async (id: number) => remove([id]),
    deletePendingOperationsBatch: async (ids: number[]) => remove(ids),
  });
}

/** What an earlier run of the app left on disk. */
const leftFromLastRun = (type: string, uid: number) => db.asStorage().savePendingOperation({ type, folderPath: 'INBOX', uid, data: null, retryCount: 0, uidValidity: 1 });
const startWhileDown = async () => {
  server.scriptConnect(down());
  engine.planPool(POOL);
  await expect(engine.connect(CONFIG)).rejects.toThrow('ECONNREFUSED');
};
const waiting = () => db.asStorage().getPendingOperations();

// Every way the app asks for a change, on a message whose number is not known
// here and that is in Archive by now: only the row's id says which one is meant.
describe('an action on a message that is not where this app thinks', () => {
  const MOVED = '<moved@away.test>';
  type Ask = (uid: number, id: string) => Promise<unknown>;
  // Breaks: one of these forgets the row's id, and that action on such mail is lost while the others work.
  it.each<[string, Ask, string[]]>([
    ['read', (uid, id) => engine.markAsRead('INBOX', uid, true, id), ['\\Flagged', '\\Seen']],
    ['unread', (uid, id) => engine.markAsRead('INBOX', uid, false, id), ['\\Flagged']],
    ['star', (uid, id) => engine.markAsStarred('INBOX', uid, true, id), ['\\Flagged', '\\Seen']],
    ['unstar', (uid, id) => engine.markAsStarred('INBOX', uid, false, id), ['\\Seen']],
    ['read, several', (uid, id) => engine.bulkMarkAsRead('INBOX', [uid], [id]), ['\\Flagged', '\\Seen']],
    ['unread, several', (uid, id) => engine.bulkMarkAsUnread('INBOX', [uid], [id]), ['\\Flagged']],
    ['star, several', (uid, id) => engine.bulkStar('INBOX', [uid], [id]), ['\\Flagged', '\\Seen']],
    ['unstar, several', (uid, id) => engine.bulkUnstar('INBOX', [uid], [id]), ['\\Seen']],
  ])('%s reaches it', async (name, ask, flags) => {
    const before = /^un/.test(name) ? ['\\Seen', '\\Flagged'] : [name.startsWith('read') ? '\\Flagged' : '\\Seen'];
    const uid = server.addMessage('Archive', { messageId: MOVED, flags: before });
    const row = db.seedEmail({ messageId: MOVED, folderId: db.folderId('INBOX'), uid: null, tags: '|INBOX|' });
    await engine.connect(CONFIG);
    expect(await ask(0, row.id)).toBe('success');
    expect(server.flagsOf('Archive', uid)).toEqual(flags);
    expect(db.row(row.id)).toMatchObject({ folderId: db.folderId('Archive'), uid });
  });

  // Breaks: mail deleted forever by its number stays on the server, or a delete of moved mail removes what someone kept.
  it('a permanent delete takes the message in this folder and no other', async () => {
    const [first] = mailIn('INBOX');
    server.addMessage('Archive', { messageId: MOVED });
    await engine.connect(CONFIG);
    expect(await engine.bulkDelete('INBOX', [1])).toBe('success');
    expect(mailIn('INBOX')).not.toContain(first);
    expect(mailIn('Archive')).toEqual([MOVED]);
  });
});

describe('an account whose first connection came late', () => {
  // THE regression: archived, deleted and unstarred mail of the last run was never sent while the app stayed open.
  it('sends what the last run left, once', async () => {
    const [first, second] = mailIn('INBOX');
    await leftFromLastRun('archive', 1);
    await leftFromLastRun('moveToTrash', 2);
    await startWhileDown();
    expect(await waiting()).toHaveLength(2);

    await engine.forceReconnect();

    await vi.waitFor(async () => expect(await waiting()).toEqual([]));
    expect([mailIn('Archive'), mailIn('Trash')]).toEqual([[first], [second]]);
    expect(server.callCount('moveMessages')).toBe(2);
    await engine.forceReconnect();
    expect(server.callCount('moveMessages')).toBe(2);
  });

  // Breaks: actions taken in this run, before the server came back, are sent twice.
  it('sends what was done meanwhile once as well', async () => {
    await leftFromLastRun('archive', 1);
    await startWhileDown();
    await engine.moveToTrash('INBOX', 3);
    await engine.forceReconnect();
    await vi.waitFor(async () => expect(await waiting()).toEqual([]));
    expect(server.callCount('moveMessages')).toBe(2);
    expect(mailIn('INBOX')).toHaveLength(1);
  });

  // Breaks: a database that was busy at that moment keeps the actions back until the app is started again.
  it('reads them at the next connection when it could not read them now', async () => {
    await leftFromLastRun('archive', 1);
    await startWhileDown();
    vi.spyOn(db.asStorage(), 'getPendingOperations').mockRejectedValueOnce(new Error('database is locked'));
    await engine.forceReconnect();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(mailIn('Archive')).toEqual([]);
    await engine.forceReconnect();
    await vi.waitFor(() => expect(mailIn('Archive')).toHaveLength(1));
  });

  // THE regression: the account then worked with one connection until the next start: opening mail waited for every sync.
  it('gets its other connections too, with the account\'s own limits', async () => {
    await startWhileDown();
    const hooks = vi.spyOn((engine as unknown as { connectionManager: { setConnectBackoffHooks: (...args: unknown[]) => void } }).connectionManager, 'setConnectBackoffHooks');
    await engine.forceReconnect();
    await vi.waitFor(() => expect(h.pooled).toHaveLength(1));
    expect(hooks).toHaveBeenLastCalledWith(POOL.connectGate, POOL.onConnectError);

    // A later reconnect replaces them once, with the same limits.
    await engine.forceReconnect();
    await vi.waitFor(() => expect(h.pooled).toHaveLength(2));
    expect(hooks).toHaveBeenLastCalledWith(POOL.connectGate, POOL.onConnectError);
  });

  // Breaks: every background account opens a pool of its own, and the server's limit on connections is reached.
  it('stays on one connection when none were asked for, or no longer', async () => {
    server.scriptConnect(down());
    await expect(engine.connect(CONFIG)).rejects.toThrow('ECONNREFUSED');
    await engine.forceReconnect();
    engine.planPool(POOL);
    await engine.disconnect();
    await engine.connect(CONFIG);
    await engine.forceReconnect();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(h.pooled).toHaveLength(0);
  });

  // Breaks: other connections that cannot be opened end the app's work on the first one.
  it('works on when the other connections are refused', async () => {
    await leftFromLastRun('archive', 1);
    await startWhileDown();
    h.makePooled = () => { throw down(); };
    await engine.forceReconnect();
    await vi.waitFor(() => expect(mailIn('Archive')).toHaveLength(1));
    expect(engine.isConnected()).toBe(true);
  });
});
