// A background account has ONE connection: the watch on its Inbox (IDLE) and the
// download of old mail share it. What breaks if these fail: new mail in every
// account that is not open comes up to minutes late.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';

beforeEach(() => { resetFakeMessageIds(); resetFakeStorageIds(); });

async function setup() {
  const server = new FakeImapServer();
  const db = new FakeEmailStorage();
  for (const path of ['INBOX', 'Reisen']) {
    server.addFolder(path, { uidValidity: 1 });
    db.addFolder(path, { uidValidity: 1 });
  }
  const engine = new SyncEngine(db.asStorage());
  const internals = engine as unknown as {
    connectionManager: { _client: unknown; isConnected: () => boolean };
    realtimeManager: { getMonitoredFolder: () => string; getMode: () => string };
  };
  internals.connectionManager._client = server;
  internals.connectionManager.isConnected = () => true;
  internals.realtimeManager.getMonitoredFolder = () => 'INBOX';
  internals.realtimeManager.getMode = () => 'idle';
  await server.selectFolder('INBOX');
  return { server, db, engine, select: vi.spyOn(server, 'selectFolder') };
}

describe('old mail and the watch on the Inbox on one connection', () => {
  it('is done with an empty folder at once, and leaves the open Inbox alone', async () => {
    const { server, db, engine, select } = await setup();
    expect(await engine.backfillOlderChunk('Reisen')).toEqual({ fetched: 0, inserted: 0, done: true });
    expect(db.folder('Reisen').backfillComplete).toBe(true);
    expect(select).not.toHaveBeenCalled();

    // Asked again, it does not even talk to the server.
    const status = vi.spyOn(server, 'getFolderStatus');
    expect(await engine.backfillOlderChunk('Reisen')).toMatchObject({ done: true });
    expect(status).not.toHaveBeenCalled();
  });

  it('goes back to the Inbox after it has read another folder', async () => {
    const { server, engine } = await setup();
    server.addMessages('Reisen', 3);
    expect(await engine.backfillOlderChunk('Reisen')).toEqual({ fetched: 3, inserted: 3, done: true });
    expect(server.getCurrentFolder()).toBe('INBOX');
  });

  // Breaks: new mail that comes while older mail of another folder is being fetched is never
  // announced (the server counts it as known when the Inbox is opened again), and waits minutes.
  it('looks for what came to the Inbox meanwhile', async () => {
    const { server, engine } = await setup();
    const watch = (engine as unknown as { realtimeManager: { noticeUnannouncedMail: () => Promise<void> } }).realtimeManager;
    const look = vi.spyOn(watch, 'noticeUnannouncedMail').mockImplementation(async () => {
      expect(server.getCurrentFolder()).toBe('INBOX');
    });
    server.addMessages('Reisen', 3);
    await engine.backfillOlderChunk('Reisen');
    expect(look).toHaveBeenCalledOnce();
  });
});

// Breaks: new mail stays unseen while the account says "Live". Without spare
// connections every job runs over the one that waits for new mail, and a job
// that leaves it in another folder leaves nobody waiting in the Inbox.
describe('every job on the one connection goes back to the Inbox', () => {
  const raw = [
    'From: a@x.test', 'To: b@x.test', 'Subject: s', 'Message-ID: <doc@x.test>', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="q"', '', '--q', 'Content-Type: text/plain', '', 'hello',
    '--q', 'Content-Type: text/plain; name="a.txt"', 'Content-Disposition: attachment; filename="a.txt"', '', 'file', '--q--', '',
  ].join('\r\n');

  async function oneMailElsewhere() {
    const parts = await setup();
    const uid = parts.server.addMessage('Reisen', { messageId: '<doc@x.test>', subject: 's', body: raw });
    await parts.engine.backfillOlderChunk('Reisen');
    const [row] = parts.db.allRows();
    vi.spyOn((parts.engine as unknown as { realtimeManager: { noticeUnannouncedMail: () => Promise<void> } }).realtimeManager, 'noticeUnannouncedMail').mockResolvedValue();
    return { ...parts, uid, row };
  }
  type Mail = Awaited<ReturnType<typeof oneMailElsewhere>>;
  // Whoever waits for a text is answered before the connection is put back.
  const backInTheInbox = ({ server }: Mail) => vi.waitFor(() => expect(server.getCurrentFolder()).toBe('INBOX'));
  const jobs: Record<string, (mail: Mail) => Promise<unknown>> = {
    'the repair of a mail without a To': async ({ engine, db, row }) => {
      await db.updateEmail(row.id, { toAddress: '' });
      return engine.repairIncompleteEmails();
    },
    'the text of a mail': ({ engine, row, uid }) => engine.fetchBody(row.id, 'Reisen', uid),
    'the source of a mail': ({ engine, row, uid }) => engine.getRawSource(row.id, 'Reisen', uid),
    'an attachment': ({ engine, row, uid }) => engine.fetchAttachment(row.id, 'Reisen', uid, 'a.txt'),
    'one part of an attachment': ({ engine, server, row, uid }) => {
      Object.assign(server, { downloadPart: async () => Buffer.from('file') });
      return engine.fetchAttachmentPart(row.id, 'Reisen', uid, 'a.txt');
    },
    'the number of a mail': ({ engine }) => engine.fetchUidByMessageId('Reisen', '<doc@x.test>'),
    'the flags of a folder': ({ engine }) => engine.refreshFolderFlags('Reisen'),
    'old mail that is missing': ({ engine, server }) => { server.addMessage('Reisen'); return engine.drainFolderChunk('Reisen'); },
    'a search on the server': ({ engine }) => engine.serverSearch('Reisen', { subject: 's' }),
    'the check for deleted mail': ({ engine }) => engine.reconcileFolderDeletionsFull('Reisen'),
  };

  it.each(Object.keys(jobs))('after %s', async (name) => {
    const mail = await oneMailElsewhere();
    mail.select.mockClear();
    await jobs[name](mail);
    expect(mail.select.mock.calls[0]).toEqual(['Reisen']); // it did leave the Inbox
    await backInTheInbox(mail);
  });

  it.each(Object.keys(jobs))('after %s that failed', async (name) => {
    const mail = await oneMailElsewhere();
    const broken = () => Promise.reject(new Error('Server says no'));
    for (const call of ['fetchMessagesByUID', 'fetchAllUIDs', 'search', 'fetchMessageIdToUidMap', 'fetchMessageIdToUidsMap', 'fetchAllFlags', 'fetchFlagsOnly', 'fetchUidsSince'] as const) {
      vi.spyOn(mail.server, call).mockImplementation(broken);
    }
    await jobs[name](mail).catch(() => undefined);
    await backInTheInbox(mail);
  });

  // What the user does to a mail goes over this connection too, also with spare ones for
  // everything else. A sync that runs there is in a folder of its own and goes back itself.
  it('after the actions of the user, but not in the middle of a sync', async () => {
    const { engine, server } = await setup();
    const parts = engine as unknown as {
      operationQueue: { initialize: (deps: { onConnectionFree?: () => void }) => void };
      initializeComponents: () => void;
      isSyncing: () => boolean;
    };
    const handedOver = vi.spyOn(parts.operationQueue, 'initialize');
    parts.initializeComponents();
    const { onConnectionFree } = handedOver.mock.calls[0]![0];
    await server.selectFolder('Reisen');
    parts.isSyncing = () => true;
    onConnectionFree!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.getCurrentFolder()).toBe('Reisen');
    parts.isSyncing = () => false;
    onConnectionFree!();
    await vi.waitFor(() => expect(server.getCurrentFolder()).toBe('INBOX'));
  });

  it('after a sync of all folders that broke off', async () => {
    const { engine, db, server } = await oneMailElsewhere();
    server.addMessage('Reisen');
    const folders = await server.listFolders();
    vi.spyOn(server, 'listFolders').mockResolvedValue(folders.map((folder) => ({ ...folder, selectable: true })));
    vi.spyOn(db, 'recalculateFolderCounts').mockRejectedValue(new Error('disk full'));
    await expect(engine.syncAll({ folders: ['Reisen'] })).rejects.toThrow('disk full');
    await vi.waitFor(() => expect(server.getCurrentFolder()).toBe('INBOX'));
  });

  // Breaks: after every sync the app asks the server again for each mail that simply has no To.
  it('asks once for a mail that has no To on the server either', async () => {
    const { engine, db, server, row } = await oneMailElsewhere();
    await db.updateEmail(row.id, { toAddress: '' });
    const whole = server.fetchMessagesByUID.bind(server);
    const fetch = vi.spyOn(server, 'fetchMessagesByUID').mockImplementation(async (uids, options) =>
      (await whole(uids, options)).map((m) => ({ ...m, envelope: { ...m.envelope, to: [] } })));
    await engine.repairIncompleteEmails();
    await engine.repairIncompleteEmails();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // Breaks: a mail whose header came back empty once (a bad connection) keeps its blank sender until a restart.
  it('asks again when the answer was not whole', async () => {
    const { engine, db, server, row } = await oneMailElsewhere();
    await db.updateEmail(row.id, { toAddress: '', fromAddress: '' });
    const fetch = vi.spyOn(server, 'fetchMessagesByUID').mockResolvedValueOnce([]);
    expect(await engine.repairIncompleteEmails()).toBe(0);
    expect(await engine.repairIncompleteEmails()).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(db.allRows()[0]).toMatchObject({ fromAddress: 'sender@test.local', toAddress: 'me@test.local' });
  });
});
