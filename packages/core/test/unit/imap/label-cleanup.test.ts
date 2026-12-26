import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveLabelStrategy } from '../../../src/imap/label-strategy';
import { OperationQueue } from '../../../src/imap/operation-queue';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, type FakeImapServerOptions } from '../../../src/test-support/fake-imap-server';
import { captureLogs } from '../../../src/test-support/log-capture';
import { IMAPError } from '../../../src/types/imap';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

// "Remove labels and stop mirroring" deletes folders on the user's own mail
// server, and IMAP's DELETE destroys whatever is in them. With "move out of the
// Inbox" chosen, a category folder holds the ONLY copy of a message. What breaks
// if this suite goes red: mail is lost for good, with no Trash to look in.
//
// Every test drives the real queue method against the in-memory IMAP server, so
// "still on the server" is asserted from the server's own state.

setLogLevel('error');

const INVOICES = 'Sarv Inbox/Invoices';
const TRAVEL = 'Sarv Inbox/Travel';
const connectionLost = () => new Error('Connection not available');

type Op = { id: number; type: string; folderPath: string; uid: number; data?: unknown; status?: string };

/** The mailbox database, plus the pending-operation table the queue also reads. */
function makeStorage(ops: Op[] = []) {
  const db = new FakeEmailStorage();
  const storage = Object.assign(db, {
    ops,
    getPendingOperations: async () => ops.filter((op) => op.status !== 'failed'),
    getFailedOperations: async () => ops.filter((op) => op.status === 'failed'),
    deletePendingOperationsBatch: async (ids: number[]) => {
      for (const id of ids) ops.splice(ops.findIndex((op) => op.id === id), 1);
    },
  });
  return storage;
}

async function makeServer(options: FakeImapServerOptions = {}) {
  const server = new FakeImapServer({ capabilities: ['IMAP4rev1', 'UIDPLUS'], ...options });
  await server.connect();
  server.addFolder('INBOX');
  server.addFolder('Trash', { specialUse: '\\Trash' });
  server.addFolder('Sent', { specialUse: '\\Sent' });
  server.addFolder('Projects');
  server.addFolder('Sarv Inbox');
  server.addFolder(INVOICES);
  return server;
}

function makeQueue(server: FakeImapServer, storage = makeStorage()) {
  const queue = new OperationQueue();
  const onConnectionFree = vi.fn();
  queue.initialize({
    client: server as never, storage: storage as never,
    isConnected: () => server.isConnected(), isSyncing: () => false, onConnectionFree,
  });
  return { queue, storage, onConnectionFree };
}

/** Message-IDs in a folder, or null when the folder is gone. */
async function idsIn(server: FakeImapServer, path: string): Promise<string[] | null> {
  if (!(await server.listMailboxPaths()).includes(path)) return null;
  await server.selectFolder(path);
  return (await server.fetchMessages('1:*')).map((message) => message.envelope.messageId).sort();
}

/** Every Message-ID that is anywhere on the server outside Trash. */
async function idsAnywhere(server: FakeImapServer): Promise<Set<string>> {
  const all = new Set<string>();
  for (const path of await server.listMailboxPaths()) {
    if (path !== 'Trash') for (const id of (await idsIn(server, path))!) all.add(id);
  }
  return all;
}

const DAY = new Date(Date.UTC(2026, 0, 5, 10, 0, 0));
const mail = (id: string, extra = {}) => ({ messageId: `<${id}@test>`, subject: `About ${id}`, date: DAY, ...extra });

beforeEach(() => resetFakeStorageIds());

describe('removeSarvInboxLabels on a server with folders', () => {
  // Breaks if a message filed out of the Inbox is destroyed with its folder.
  it('puts a message that exists only in our folder back in the Inbox, then removes the folder', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('only-copy', { flags: ['\\Seen'] }));
    const { queue, onConnectionFree } = makeQueue(server);

    expect(await queue.removeSarvInboxLabels()).toEqual({ kind: 'folder', removed: 2, movedToInbox: 1, kept: [] });
    expect(onConnectionFree).toHaveBeenCalled(); // it read other folders over the connection that waits for new mail

    expect(await idsIn(server, 'INBOX')).toEqual(['<only-copy@test>']);
    expect(server.flagsOf('INBOX', 1)).toEqual(['\\Seen']); // and it is not new mail again
    expect(await server.listMailboxPaths()).toEqual(['INBOX', 'Trash', 'Sent', 'Projects']);
  });

  // Breaks if everything that was copied (not moved) into our folders comes back
  // to the Inbox a second time, or if a copy in another folder is overlooked.
  it('leaves a message alone when it also exists in the Inbox or in one of the user\'s folders', async () => {
    const server = await makeServer();
    for (const path of ['INBOX', INVOICES]) server.addMessage(path, mail('in-inbox'));
    for (const path of ['Projects', INVOICES]) server.addMessage(path, mail('filed-by-user'));
    const { queue } = makeQueue(server);

    expect(await queue.removeSarvInboxLabels()).toEqual({ kind: 'folder', removed: 2, movedToInbox: 0, kept: [] });
    expect(await idsIn(server, 'INBOX')).toEqual(['<in-inbox@test>']);
    expect(await idsIn(server, 'Projects')).toEqual(['<filed-by-user@test>']);
  });

  // Breaks if a copy in Trash (emptied by the server on its own) counts as safe.
  it('does not count a copy in Trash', async () => {
    const server = await makeServer();
    for (const path of ['Trash', INVOICES]) server.addMessage(path, mail('trashed-too'));
    const { queue } = makeQueue(server);

    expect((await queue.removeSarvInboxLabels()).movedToInbox).toBe(1);
    expect(await idsIn(server, 'INBOX')).toEqual(['<trashed-too@test>']);
  });

  // Breaks if, on a server that marks no Trash folder, a folder that is really
  // the bin under another name is taken for a safe place.
  it('counts only folders with a known role when no Trash folder is known', async () => {
    const server = await makeServer();
    await server.deleteMailbox('Trash');
    server.addFolder('Papierkorb');
    for (const path of ['Papierkorb', INVOICES]) server.addMessage(path, mail('maybe-trashed'));
    const { queue } = makeQueue(server);

    expect((await queue.removeSarvInboxLabels()).movedToInbox).toBe(1);
    expect(await idsIn(server, 'INBOX')).toEqual(['<maybe-trashed@test>']);
  });

  // Breaks if a view the server computes (every mail, flagged mail) counts as a
  // second copy: it only shows the message that is in our folder.
  it.each([
    ['Everything', '\\All'], ['Marked', '\\Flagged'], ['virtual/Unread', undefined], ['All Mail', undefined],
  ])('does not count the computed view "%s"', async (path, specialUse) => {
    const server = await makeServer();
    server.addFolder(path, { specialUse });
    for (const at of [path, INVOICES]) server.addMessage(at, mail('viewed'));
    const { queue } = makeQueue(server);

    expect((await queue.removeSarvInboxLabels()).movedToInbox).toBe(1);
    expect(await idsIn(server, 'INBOX')).toEqual(['<viewed@test>']);
  });

  // Breaks if two different mails that share a Message-ID (broken senders do
  // this) are taken for one, and the only copy of the second is removed.
  it('does not take another mail with the same Message-ID for a copy', async () => {
    const server = await makeServer();
    server.addMessage('INBOX', { ...mail('reused'), subject: 'Statement for May' });
    server.addMessage(INVOICES, { ...mail('reused'), subject: 'Statement for June' });
    const { queue } = makeQueue(server);

    expect((await queue.removeSarvInboxLabels()).movedToInbox).toBe(1);
    await server.selectFolder('INBOX');
    expect((await server.fetchMessages('1:*')).map((m) => m.envelope.subject)).toEqual(['Statement for May', 'Statement for June']);
  });

  // Breaks if the mail you sent to yourself is lost from the Inbox because the
  // copy in Sent (another message, without the delivery headers) passed for it.
  it('counts a copy in Sent only when it is the very same message', async () => {
    const server = await makeServer();
    server.addMessage('Sent', mail('to-myself', { body: 'short' }));
    server.addMessage(INVOICES, mail('to-myself', { body: 'Received: by the server\r\nlonger' }));
    for (const path of ['Sent', INVOICES]) server.addMessage(path, mail('sent-copy', { body: 'same' }));
    const { queue } = makeQueue(server);

    expect((await queue.removeSarvInboxLabels()).movedToInbox).toBe(1);
    expect(await idsIn(server, 'INBOX')).toEqual(['<to-myself@test>']);
  });

  // Breaks if mail with no Message-ID is dropped, or matched with other such mail.
  it('moves messages that have no Message-ID', async () => {
    const server = await makeServer();
    server.addMessage('INBOX', { ...mail('x'), messageId: '', subject: 'one', body: 'one' });
    server.addMessage(INVOICES, { ...mail('x'), messageId: '', subject: 'two', body: 'two' });
    server.addMessage(INVOICES, { ...mail('x'), messageId: '', subject: 'three', body: 'three' });
    const { queue } = makeQueue(server);

    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 2, kept: [] });
    await server.selectFolder('INBOX');
    expect((await server.fetchMessages('1:*')).map((m) => m.envelope.subject)).toEqual(['one', 'two', 'three']);
  });

  // Breaks if a mail filed under two categories comes back twice, or if the
  // copy in one of our folders is taken for the safe one of the other.
  it('puts a message that is in two of our folders back once', async () => {
    const server = await makeServer();
    server.addFolder(TRAVEL);
    for (const path of [INVOICES, TRAVEL, TRAVEL]) server.addMessage(path, mail('two-categories'));
    const { queue } = makeQueue(server);

    expect(await queue.removeSarvInboxLabels()).toEqual({ kind: 'folder', removed: 3, movedToInbox: 1, kept: [] });
    expect(await idsIn(server, 'INBOX')).toEqual(['<two-categories@test>']);
  });

  // Breaks if a folder with more messages than one round loses the rest.
  it('works through a folder larger than one batch', async () => {
    const server = await makeServer();
    for (let i = 0; i < 230; i++) server.addMessage(INVOICES, mail(`m${i}`));
    for (let i = 0; i < 40; i++) server.addMessage('INBOX', mail(`m${i}`));
    const { queue } = makeQueue(server);

    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 190, kept: [] });
    expect(new Set(await idsIn(server, 'INBOX')).size).toBe(230);
    expect(server.messageCount('INBOX')).toBe(230);
  });

  // Breaks if a large Inbox is listed message by message for one message, or if
  // the search is trusted on a server that answers every search with "nothing"
  // (each message would then come back to the Inbox a second time).
  it('asks a large folder by search only when the server\'s search works', async () => {
    const run = async (searchWorks: boolean) => {
      const server = await makeServer();
      server.addMessages('INBOX', 300);
      for (const path of ['INBOX', INVOICES]) server.addMessage(path, mail('in-both'));
      if (!searchWorks) server.search = async () => [];
      const listed = vi.spyOn(server, 'fetchAllUIDs');
      const report = await makeQueue(server).queue.removeSarvInboxLabels();
      return { report, listedInbox: listed.mock.calls.some(([path]) => path === 'INBOX'), inbox: server.messageCount('INBOX') };
    };
    expect(await run(true)).toMatchObject({ report: { movedToInbox: 0, removed: 2 }, listedInbox: false, inbox: 301 });
    expect(await run(false)).toMatchObject({ report: { movedToInbox: 0, removed: 2 }, listedInbox: true, inbox: 301 });
  });

  // Same, for a server that refuses the search instead of answering it.
  it('lists the folder when the search is refused', async () => {
    const server = await makeServer();
    server.addMessages('INBOX', 300);
    for (const path of ['INBOX', INVOICES]) server.addMessage(path, mail('in-both'));
    server.search = async () => { throw new IMAPError('The server refused IMAP SEARCH', 'SEARCH_FAILED'); };

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ movedToInbox: 0, removed: 2 });
  });

  // Breaks if a user's folder that cannot be read counts as "the copy is there".
  it('puts a message back when the folder that may hold its copy cannot be read', async () => {
    const server = await makeServer();
    for (const path of ['Projects', INVOICES]) server.addMessage(path, mail('unsure'));
    const status = server.getFolderStatus.bind(server);
    server.getFolderStatus = async (path) => {
      if (path === 'Projects') throw new IMAPError('NO permission denied', 'STATUS_ERROR');
      return status(path);
    };

    expect((await makeQueue(server).queue.removeSarvInboxLabels()).movedToInbox).toBe(1);
    expect(await idsIn(server, 'INBOX')).toEqual(['<unsure@test>']);
  });

  // Breaks if our folders are not recognised on servers that keep everything
  // under INBOX: the button would do nothing and report success.
  it('finds our folders under INBOX, with the server\'s own delimiter', async () => {
    const server = new FakeImapServer({ hierarchyDelimiter: '.', capabilities: ['IMAP4rev1', 'UIDPLUS'] });
    await server.connect();
    for (const path of ['INBOX', 'INBOX.Trash', 'INBOX.Sarv Inbox', 'INBOX.Sarv Inbox.Invoices', 'INBOX.Sarv Inbox notes']) server.addFolder(path);
    server.addMessage('INBOX.Sarv Inbox.Invoices', mail('nested'));

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 1, kept: [] });
    expect(await server.listMailboxPaths()).toEqual(['INBOX', 'INBOX.Trash', 'INBOX.Sarv Inbox notes']);
  });

  // Breaks if a parent the server lists as a name only can never be removed.
  it('removes a parent that cannot be opened, once nothing is left under it', async () => {
    const server = await makeServer();
    const list = server.listFolders.bind(server);
    server.listFolders = async () => (await list()).map((f) => ({ ...f, selectable: f.path !== 'Sarv Inbox', children: [] }));
    const status = server.getFolderStatus.bind(server);
    server.getFolderStatus = async (path) => {
      if (path === 'Sarv Inbox') throw new IMAPError('NO not selectable', 'STATUS_ERROR');
      return status(path);
    };
    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, kept: [] });
  });
});

describe('removeSarvInboxLabels when something is in doubt', () => {
  // Breaks if a folder that could not be read is deleted, or left without a word.
  it('keeps and names a folder that cannot be read, and still does the others', async () => {
    const server = await makeServer();
    server.addFolder(TRAVEL);
    server.addMessage(INVOICES, mail('unreadable'));
    server.addMessage(TRAVEL, mail('readable'));
    const fetchAll = server.fetchAllUIDs.bind(server);
    server.fetchAllUIDs = async (path) => {
      if (path === INVOICES) throw new IMAPError('The server refused IMAP SEARCH', 'SEARCH_FAILED');
      return fetchAll(path);
    };

    expect(await makeQueue(server).queue.removeSarvInboxLabels())
      .toEqual({ kind: 'folder', removed: 1, movedToInbox: 1, kept: [INVOICES] });
    expect(await idsIn(server, INVOICES)).toEqual(['<unreadable@test>']);
    // The parent still has a child, so it stays too, without being named.
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox');
  });

  // Breaks if a list that is short of messages passes for the whole folder.
  it('keeps the folder when the server does not show every message in it', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('a'));
    server.addMessage(INVOICES, mail('b'));
    const fetch = server.fetchMessagesByUID.bind(server);
    server.fetchMessagesByUID = async (uids, options) => (await fetch(uids, options)).slice(0, 1);

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, movedToInbox: 0, kept: [INVOICES] });
    expect(server.messageCount(INVOICES)).toBe(2);
  });

  // Breaks if mail that arrives in the folder during the clean-up is destroyed.
  it('keeps the folder when mail arrived in it meanwhile', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('first'));
    const expunge = server.expungeUids.bind(server);
    server.expungeUids = async (uids) => { await expunge(uids); server.addMessage(INVOICES, mail('late')); };

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, movedToInbox: 1, kept: [INVOICES] });
    expect(await idsIn(server, INVOICES)).toEqual(['<late@test>']);
  });

  // Breaks if a COPY the server accepted but did not perform is believed.
  it('removes nothing when the copy does not show up in the Inbox', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('not-copied'));
    server.copyMessages = async () => undefined;

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, movedToInbox: 0, kept: [INVOICES] });
    expect(await idsIn(server, INVOICES)).toEqual(['<not-copied@test>']);
  });

  // Breaks if the other copy is deleted by the user (or another program) while
  // the clean-up runs, and ours is removed on the strength of the earlier look.
  it('looks at the other copy again before removing ours', async () => {
    const server = await makeServer();
    for (const path of ['INBOX', INVOICES]) server.addMessage(path, mail('racing'));
    const fetch = server.fetchMessagesByUID.bind(server);
    let inboxReads = 0;
    server.fetchMessagesByUID = async (uids, options) => {
      const rows = await fetch(uids, options);
      if (server.getCurrentFolder() === 'INBOX' && ++inboxReads === 1) server.expungeOnServer('INBOX', 1);
      return rows;
    };

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, kept: [INVOICES] });
    expect(await idsIn(server, INVOICES)).toEqual(['<racing@test>']);
  });

  // Breaks if the numbers of a rebuilt mailbox are used to remove other mail.
  it('stops when the folder is rebuilt on the server in between', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('rebuilt'));
    const copy = server.copyMessages.bind(server);
    server.copyMessages = async (uids, to) => { await copy(uids, to); server.bumpUidValidity(INVOICES); };

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, kept: [INVOICES] });
    expect(server.messageCount(INVOICES)).toBe(1);
  });

  // Breaks if a message the user archived offline from that folder is pulled
  // from under the waiting action.
  it('leaves a folder alone while an action in it is still waiting', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('waiting'));
    const storage = makeStorage([{ id: 1, type: 'archive', folderPath: INVOICES, uid: 1 }]);

    expect(await makeQueue(server, storage).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, kept: [INVOICES] });
    expect(storage.ops).toHaveLength(1);
  });

  // Breaks if an account whose Inbox cannot be found loses mail instead.
  it('touches nothing when the server lists no Inbox', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('homeless'));
    const list = server.listFolders.bind(server);
    server.listFolders = async () => (await list()).filter((f) => f.path !== 'INBOX');

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, movedToInbox: 0, kept: [INVOICES, 'Sarv Inbox'] });
    expect(server.messageCount(INVOICES)).toBe(1);
  });

  // Breaks if the server does not say where the copies will land and the
  // clean-up guesses.
  it('copies nothing when the Inbox reports no next UID', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('unplaceable'));
    const status = server.getFolderStatus.bind(server);
    server.getFolderStatus = async (path) => ({ ...await status(path), ...(path === 'INBOX' ? { uidNext: 0 } : {}) });

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, movedToInbox: 0, kept: [INVOICES] });
    expect(server.callCount('copyMessages')).toBe(0);
  });
});

// Broken senders and small devices (printers, routers, UPS boxes) leave out the
// Message-ID or the Date, or write one that cannot be read. What breaks if this
// block goes red: their mail is lost with the folder, or every press of the
// button puts one more copy of it (and of its neighbours) in the Inbox.
describe('removeSarvInboxLabels and mail that is hard to recognise', () => {
  /** A Date header that cannot be parsed. */
  const UNREADABLE = new Date('yesterday, more or less');
  const received = (second: number) => new Date(Date.UTC(2026, 0, 5, 10, 0, second));
  /** An alert as a device sends it: no Message-ID, no Date, always the same subject. */
  const alert = (second: number, body: string) =>
    ({ messageId: '', subject: 'Alert', date: UNREADABLE, internalDate: received(second), body });
  const bodiesIn = async (server: FakeImapServer, path: string): Promise<string[]> => {
    await server.selectFolder(path);
    return (await server.fetchMessages('1:*', { fetchBody: true })).map((message) => message.body as string);
  };
  /** Let the server do every COPY, and hide what `hidden` matches from the look at what arrived. */
  const hideArrivals = (server: FakeImapServer, hidden: (messageId: string) => boolean) => {
    const read = server.getNewMessages.bind(server);
    server.getNewMessages = async (since, options) => (await read(since, options)).filter((m) => !hidden(m.envelope.messageId));
  };

  // Regression: a Date that cannot be read is not equal to itself, so such a mail
  // was never recognised as its own copy: up to 50 mails were copied to the Inbox
  // at each try, none was removed, and the folder could never go.
  it('recognises a mail whose Date header cannot be read, and finishes its neighbours', async () => {
    const server = await makeServer();
    const bad = mail('bad', { date: UNREADABLE, internalDate: received(1) });
    for (const path of ['INBOX', INVOICES]) server.addMessage(path, bad);
    server.addMessage(INVOICES, mail('bad-single', { date: UNREADABLE, internalDate: received(2) }));
    server.addMessage(INVOICES, mail('good'));

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toEqual({ kind: 'folder', removed: 2, movedToInbox: 2, kept: [] });
    expect(await idsIn(server, 'INBOX')).toEqual(['<bad-single@test>', '<bad@test>', '<good@test>']);
  });

  // Breaks if a mail with a reused Message-ID and no readable Date passes for the
  // different one in the Inbox: the only copy of it would be removed.
  it.each([['size', { body: 'disk 9% full' }], ['arrival', { internalDate: received(30) }]])(
    'does not take such a mail for a copy when its %s differs', async (_what, other) => {
      const server = await makeServer();
      const report = mail('reused', { date: UNREADABLE, internalDate: received(1), body: 'disk 82% full' });
      server.addMessage('INBOX', report);
      server.addMessage(INVOICES, { ...report, ...other });
      expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 1 });
      expect(server.messageCount('INBOX')).toBe(2);
    });

  // Breaks if two alerts of a device, alike to the second and the byte, are
  // taken for one mail filed twice: one of them would be gone.
  it('puts back every one of several mails that look the same', async () => {
    const server = await makeServer();
    server.addFolder(TRAVEL);
    for (const body of ['port 1 down', 'port 2 down']) server.addMessage(INVOICES, alert(1, body));
    server.addMessage(TRAVEL, alert(1, 'port 3 down'));

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toEqual({ kind: 'folder', removed: 3, movedToInbox: 3, kept: [] });
    expect((await bodiesIn(server, 'INBOX')).sort()).toEqual(['port 1 down', 'port 2 down', 'port 3 down']);
  });

  // Breaks if, of mails that look the same, the one the server did not copy is
  // removed because the copy of the other passed for it.
  it('removes none of them when fewer arrived than were sent', async () => {
    const server = await makeServer();
    for (const body of ['port 1 down', 'port 2 down']) server.addMessage(INVOICES, alert(1, body));
    server.addMessage(INVOICES, mail('other'));
    const copy = server.copyMessages.bind(server);
    server.copyMessages = async (uids, to) => copy(uids.slice(1), to); // says OK, leaves the first one out

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toEqual({ kind: 'folder', removed: 0, movedToInbox: 1, kept: [INVOICES] });
    expect(await bodiesIn(server, INVOICES)).toEqual(['port 1 down', 'port 2 down']);
  });

  // Breaks if a server that reports another size for the same message in another
  // folder (Exchange estimates it) can never be cleaned up, or mixes mails up.
  it('recognises copies by what arrived where the sizes do not match', async () => {
    const server = await makeServer();
    for (const body of ['port 1 down', 'port 2 is down']) server.addMessage(INVOICES, alert(1, body));
    server.addMessage(INVOICES, mail('no-date', { date: UNREADABLE }));
    const read = server.getNewMessages.bind(server);
    server.getNewMessages = async (since, options) => (await read(since, options)).map((m) => ({ ...m, size: m.size + 7 }));

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 3, kept: [] });
    expect(server.messageCount('INBOX')).toBe(3);
  });

  // Breaks if one mail whose copy the server does not show keeps all the others
  // in the folder, or comes to the Inbox once more at every try.
  it('finishes the others and does not copy the same mail again at the next try', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, alert(1, 'never shown'));
    for (let i = 0; i < 60; i++) server.addMessage(INVOICES, mail(`m${i}`));
    // The whole first round is in the Inbox already, but for the one that is never shown.
    for (let i = 0; i < 49; i++) server.addMessage('INBOX', mail(`m${i}`));
    hideArrivals(server, (id) => id === '');
    const { queue } = makeQueue(server);

    expect(await queue.removeSarvInboxLabels()).toEqual({ kind: 'folder', removed: 0, movedToInbox: 11, kept: [INVOICES] });
    expect(await bodiesIn(server, INVOICES)).toEqual(['never shown']);
    expect(server.messageCount('INBOX')).toBe(61);

    server.addMessage(INVOICES, mail('filed-later'));
    expect(await queue.removeSarvInboxLabels()).toMatchObject({ movedToInbox: 1, kept: [INVOICES] });
    expect(await bodiesIn(server, INVOICES)).toEqual(['never shown']);
    expect(server.messageCount('INBOX')).toBe(62);
  });

  // Breaks if a folder still holding such a mail is deleted because the server,
  // wrongly, counts no message in it.
  it('keeps the folder even when the server then calls it empty', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('never-shown'));
    hideArrivals(server, () => true);
    const status = server.getFolderStatus.bind(server);
    server.getFolderStatus = async (path) => ({ ...await status(path), ...(path === INVOICES ? { messages: 0 } : {}) });

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, kept: [INVOICES] });
    expect(await idsIn(server, INVOICES)).toEqual(['<never-shown@test>']);
  });

  // Breaks if the number of the copy is trusted without a look at the mail under
  // it: a rebuilt Inbox gives that number to another one.
  it('does not take another mail under the same number for the copy', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('only-copy'));
    const read = server.getNewMessages.bind(server);
    server.getNewMessages = async (since, options) => {
      const rows = await read(since, options);
      server.expungeOnServer('INBOX', 1);
      server.addMessage('INBOX', mail('another', { uid: 1 }));
      return rows;
    };

    expect(await makeQueue(server).queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, kept: [INVOICES] });
    expect(await idsIn(server, INVOICES)).toEqual(['<only-copy@test>']);
  });

  // Breaks if the list opens one alert and shows another: each local row must
  // follow its own copy, also when the server files them in another order.
  it('gives each of several look-alikes its own copy', async () => {
    const server = await makeServer();
    for (const body of ['port 1 down', 'port 22 down']) server.addMessage(INVOICES, alert(1, body));
    const copy = server.copyMessages.bind(server);
    server.copyMessages = async (uids, to) => { for (const uid of [...uids].reverse()) await copy([uid], to); };
    const storage = makeStorage();
    for (const path of ['INBOX', INVOICES]) storage.addFolder(path, { uidValidity: 1 });
    const rows = [1, 2].map((uid) => storage.seedEmail({ folderId: storage.folderId(INVOICES), uid, messageId: `<made-up-${uid}>`, tags: `|${INVOICES}|` }));

    await makeQueue(server, storage).queue.removeSarvInboxLabels();
    expect(await bodiesIn(server, 'INBOX')).toEqual(['port 22 down', 'port 1 down']);
    expect(rows.map((row) => storage.row(row.id)!.uid)).toEqual([2, 1]);
  });

  // Breaks if a copy that was only slow to show up keeps the folder for good.
  it('finishes at the next try when the copy shows up later', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('slow'));
    const read = server.getNewMessages.bind(server);
    hideArrivals(server, () => true);
    const { queue } = makeQueue(server);
    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, movedToInbox: 0, kept: [INVOICES] });

    server.getNewMessages = read;
    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, kept: [] });
    expect(await idsIn(server, 'INBOX')).toEqual(['<slow@test>']);
  });

  // Breaks if a server that shows none of the copies gets the whole folder into
  // the Inbox, round after round, while nothing leaves the folder.
  it('gives up early when no copy arrives at all', async () => {
    const server = await makeServer();
    server.addMessages(INVOICES, 180);
    hideArrivals(server, () => true);
    const { queue } = makeQueue(server);

    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, movedToInbox: 0, kept: [INVOICES] });
    expect(server.messageCount('INBOX')).toBe(50);
    expect(server.messageCount(INVOICES)).toBe(180);
  });

  // Breaks if a folder the server lets us read but not delete from sends the
  // same mail to the Inbox at every try.
  it('copies a mail once when the server refuses to remove the original, and finishes when it does', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, alert(1, 'port 1 down'));
    const expunge = server.expungeUids.bind(server);
    server.expungeUids = async () => { throw new IMAPError('NO permission denied', 'EXPUNGE_FAILED'); };
    const { queue } = makeQueue(server);
    for (let press = 0; press < 3; press++) {
      expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, kept: [INVOICES] });
      expect(server.messageCount('INBOX')).toBe(1);
    }

    server.expungeUids = expunge;
    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 0, kept: [] });
    expect(await bodiesIn(server, 'INBOX')).toEqual(['port 1 down']);
  });

  // Breaks if a copy the user threw away meanwhile still counts: the mail would
  // go with the folder, or could never be put back.
  it('makes a new copy when the earlier one is gone', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, alert(1, 'port 1 down'));
    const expunge = server.expungeUids.bind(server);
    server.expungeUids = async () => { throw new IMAPError('NO permission denied', 'EXPUNGE_FAILED'); };
    const { queue } = makeQueue(server);
    await queue.removeSarvInboxLabels();
    server.expungeOnServer('INBOX', 1);

    server.expungeUids = expunge;
    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 0, kept: [INVOICES] });
    expect(server.messageCount(INVOICES)).toBe(1);
    expect(await queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 1, kept: [] });
    expect(await bodiesIn(server, 'INBOX')).toEqual(['port 1 down']);
  });
});

describe('removeSarvInboxLabels with the connection lost in the middle', () => {
  /** Every command the clean-up sends, so the drop can be placed after any of them. */
  const COMMANDS = [
    'selectFolder', 'fetchAllUIDs', 'fetchMessagesByUID', 'getFolderStatus', 'search',
    'copyMessages', 'getNewMessages', 'expungeUids', 'listFolders', 'listMailboxPaths', 'deleteMailbox',
  ] as const;

  /** Let `after` commands through, run the last one, and lose the connection before its answer. */
  function dropAfter(server: FakeImapServer, after: number) {
    const target = server as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const originals = COMMANDS.map((name) => [name, target[name].bind(server)] as const);
    let sent = 0;
    for (const [name, original] of originals) {
      target[name] = async (...args) => {
        if (sent > after) throw connectionLost();
        const answer = await original(...args);
        if (sent++ === after) throw connectionLost();
        return answer;
      };
    }
    return {
      sent: () => sent,
      reconnect: () => { for (const [name, original] of originals) target[name] = original; },
    };
  }

  async function fill() {
    const server = await makeServer();
    server.addFolder(TRAVEL);
    for (const path of ['INBOX', INVOICES]) server.addMessage(path, mail('in-both'));
    server.addMessage(INVOICES, mail('only-invoice'));
    server.addMessage(TRAVEL, mail('only-travel'));
    server.addMessage(TRAVEL, mail('bad-date', { date: new Date('no date'), internalDate: DAY }));
    for (const path of [INVOICES, TRAVEL]) server.addMessage(path, mail('in-two-of-ours'));
    return server;
  }

  // Breaks if a drop at ANY command loses a message, or if the next run cannot
  // finish: it is the promise the dialog makes.
  it('never loses a message, wherever it is cut off, and the next run finishes the job', async () => {
    let commands = 0;
    for (let cut = 0; ; cut++) {
      const server = await fill();
      const before = await idsAnywhere(server);
      const line = dropAfter(server, cut);
      const { queue } = makeQueue(server);
      const report = await queue.removeSarvInboxLabels().catch(() => null); // the very first LIST may fail
      const finished = line.sent() <= cut;
      line.reconnect();

      expect(await idsAnywhere(server), `cut after command ${cut}`).toEqual(before);
      if (finished) { commands = cut; break; }
      if (report) expect(report.kept.length, `cut after command ${cut}`).toBeGreaterThan(0);

      expect((await queue.removeSarvInboxLabels()).kept).toEqual([]);
      expect(await idsIn(server, 'INBOX'), `rerun after command ${cut}`).toEqual(
        ['<bad-date@test>', '<in-both@test>', '<in-two-of-ours@test>', '<only-invoice@test>', '<only-travel@test>'],
      );
      expect(await server.listMailboxPaths()).toEqual(['INBOX', 'Trash', 'Sent', 'Projects']);
    }
    expect(commands).toBeGreaterThan(25); // the cuts really covered the whole run
  });
});

describe('removeSarvInboxLabels and the local mailbox', () => {
  function localRows(uidValidity = 1) {
    const storage = makeStorage();
    storage.addFolder('INBOX', { uidValidity: 1 });
    storage.addFolder('Sarv Inbox', { uidValidity: 1 });
    storage.addFolder(INVOICES, { uidValidity });
    return storage;
  }

  // Breaks if the list keeps a message under a folder that no longer exists:
  // opening, archiving or deleting it then fails for good.
  it('re-files the local rows and drops the folder from the sidebar', async () => {
    const server = await makeServer();
    server.addMessage('INBOX', mail('older'));
    server.addMessage(INVOICES, mail('only-copy'));
    for (const path of ['INBOX', INVOICES]) server.addMessage(path, mail('in-both'));
    const storage = localRows();
    const inbox = storage.folderId('INBOX');
    const only = storage.seedEmail({ folderId: storage.folderId(INVOICES), uid: 1, messageId: '<only-copy@test>', tags: `|read|${INVOICES}|` });
    const both = storage.seedEmail({ folderId: inbox, uid: 2, messageId: '<in-both@test>', tags: `|INBOX|${INVOICES}|` });

    await makeQueue(server, storage).queue.removeSarvInboxLabels();

    expect(storage.row(only.id)).toMatchObject({ folderId: inbox, uid: 3 });
    expect(storage.tagsOf(only.id).sort()).toEqual(['INBOX', 'read']);
    expect(storage.row(both.id)).toMatchObject({ folderId: inbox, uid: 2 });
    expect(storage.tagsOf(both.id)).toEqual(['INBOX']);
    expect((await storage.getFolders()).map((f) => f.path)).toEqual(['INBOX']);
    expect(storage.folder('INBOX').totalCount).toBe(2); // the badge follows
  });

  // Breaks if a database that cannot be written makes the app forget the mail:
  // a row that did not follow its message is not a row whose message is gone.
  it('keeps the local rows when they could not be re-filed', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('only-copy'));
    const storage = localRows();
    const row = storage.seedEmail({ folderId: storage.folderId(INVOICES), uid: 1, messageId: '<only-copy@test>', tags: `|${INVOICES}|` });
    storage.updateEmail = async () => { throw new Error('database is locked'); };

    expect(await makeQueue(server, storage).queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, movedToInbox: 1 });
    expect(storage.row(row.id)).toBeDefined();
    expect((await storage.getFolders()).map((f) => f.path)).toContain(INVOICES);
  });

  // Breaks if a failing folder clean-up in the database turns a clean-up that
  // worked on the server into an error.
  it('reports the server\'s result when the local folder cannot be dropped', async () => {
    const server = await makeServer();
    const storage = localRows();
    storage.getEmailUidsInFolder = async () => { throw new Error('database is locked'); };
    expect(await makeQueue(server, storage).queue.removeSarvInboxLabels()).toMatchObject({ removed: 2, kept: [] });
  });

  // Breaks if a row numbered in an older UID space is moved for another message.
  it('does not re-file rows of an older UID space', async () => {
    const server = await makeServer();
    server.addMessage(INVOICES, mail('only-copy'));
    const storage = localRows(99);
    storage.seedEmail({ id: 'other', folderId: storage.folderId(INVOICES), uid: 1, messageId: '<other@test>', tags: `|INBOX|${INVOICES}|` });

    await makeQueue(server, storage).queue.removeSarvInboxLabels();
    expect(storage.row('other')).toMatchObject({ folderId: storage.folderId('INBOX'), uid: null }); // unlinked, never given the copy's UID
  });
});

describe('removeSarvInboxLabels and mirrors that wait to be sent', () => {
  // Breaks if a mirror queued before the clean-up creates the folder again.
  it('drops waiting and failed mirrors, and nothing else', async () => {
    const server = await makeServer();
    const storage = makeStorage([
      { id: 1, type: 'applyCategoryLabel', folderPath: 'INBOX', uid: 1 },
      { id: 2, type: 'applyCategoryLabel', folderPath: 'INBOX', uid: 2, status: 'failed' },
      { id: 3, type: 'markRead', folderPath: 'INBOX', uid: 3 },
      { id: 4, type: 'archive', folderPath: 'INBOX', uid: 4, status: 'failed' },
    ]);
    const { queue } = makeQueue(server, storage);
    await queue.loadFromStorage();
    vi.spyOn(queue, 'processQueue').mockResolvedValue({ success: 0, failed: 0 });

    await queue.removeSarvInboxLabels();
    expect(storage.ops.map((op) => op.id)).toEqual([3, 4]);
    expect(queue.length).toBe(1);
  });

  // Breaks if a queue that cannot be read is taken for an empty one, and the
  // folder is then deleted under an action still waiting in it.
  it('does nothing when the waiting actions cannot be read', async () => {
    const server = await makeServer();
    const storage = makeStorage();
    storage.getPendingOperations = async () => { throw new Error('database is locked'); };
    await expect(makeQueue(server, storage).queue.removeSarvInboxLabels()).rejects.toThrow('database is locked');
    expect(await server.listMailboxPaths()).toContain(INVOICES);
  });
});

describe('filing mail again after the labels were removed', () => {
  // Breaks if the app still takes the removed folder for there: mirroring turned
  // on again files nothing, and every attempt fails.
  it('creates the category folder again', async () => {
    const server = await makeServer();
    server.addMessage('INBOX', mail('filed'));
    const label = async () => (await resolveLabelStrategy(server as never, server.host!, 'copy'))
      .apply('INBOX', [1], { slug: 'invoices', name: 'Invoices' });
    await label();
    await makeQueue(server).queue.removeSarvInboxLabels();
    expect(await idsIn(server, INVOICES)).toBeNull();

    await label();
    expect(await idsIn(server, INVOICES)).toEqual(['<filed@test>']);
  });
});

describe('removeSarvInboxLabels in app.log', () => {
  // Breaks if the log names the user's mail or the folders the user named.
  it('names no folder, subject or address', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const server = await makeServer();
      server.addFolder('Sarv Inbox/Divorce lawyer');
      server.addMessage('Sarv Inbox/Divorce lawyer', mail('secret', { subject: 'Settlement draft', from: 'lawyer@test.local' }));
      server.fetchAllUIDs = async () => { throw new Error('NO "Sarv Inbox/Divorce lawyer" refused for lawyer@test.local'); };
      await makeQueue(server).queue.removeSarvInboxLabels();
    } finally {
      logs.stop();
    }
    expect(logs.containing('[LabelCleanup] kept')).toHaveLength(3);
    expect(logs.lines.join('\n')).not.toMatch(/Divorce|Settlement|lawyer@/);
  });
});
