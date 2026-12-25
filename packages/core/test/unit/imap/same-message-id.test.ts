import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FolderSyncer } from '../../../src/imap/folder-syncer';
import { repairedHeader } from '../../../src/imap/header-repair';
import { createMailMatcher, isAnotherMail, ownMailId, thoseThatCanBe, type StoredMail } from '../../../src/imap/mail-identity';
import { isExpectedMessage, MessageProcessor } from '../../../src/imap/message-processor';
import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, type FakeMessageInit } from '../../../src/test-support/fake-imap-server';
import type { IMAPFolder, IMAPMessage } from '../../../src/types/imap';
import { isDeferredFetchError } from '../../../src/utils/deferred-fetch-error';

// Two different mails with one Message-ID. The sender chooses that id: broken
// programs give every mail the same one, and anybody can copy one. One row for
// both hid the second mail, let an action on the first reach the second on the
// server, and let a stranger make a genuine mail disappear.
//
// The other side is as important: ONE mail that is met twice (in two folders,
// after a move, through a list) has to stay one row.

const INBOX = 'INBOX';
const ARCHIVE = 'Archive';
const SENT = 'Sent';
const ID = '<same@broken.example>';
const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 4, 1, 9, minute, second));

let server: FakeImapServer;
let db: FakeEmailStorage;
let syncer: FolderSyncer;

beforeEach(() => {
  resetFakeStorageIds();
  server = new FakeImapServer();
  db = new FakeEmailStorage();
  for (const path of [INBOX, ARCHIVE, SENT]) {
    server.addFolder(path, { uidValidity: 1 });
    db.addFolder(path, { uidValidity: 1, specialUse: path === SENT ? '\\Sent' : null });
  }
  syncer = new FolderSyncer();
});

const deliver = (path: string, init: FakeMessageInit = {}) =>
  server.addMessage(path, { messageId: ID, subject: 'Report', from: 'robot@broken.example', date: at(0), ...init });
const sync = (path = INBOX) => syncer.syncFolder(server, {
  name: path, path, delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [],
} as unknown as IMAPFolder, db.asStorage(), {});
const connectedEngine = () => {
  const engine = new SyncEngine(db.asStorage());
  vi.spyOn(engine, 'isConnected').mockReturnValue(true);
  (engine as unknown as { connectionManager: { _client: unknown } }).connectionManager._client = server;
  return engine;
};
const shown = (path = INBOX) => db.rowsTaggedWith(path).map((row) => [row.uid, row.subject, row.fromAddress]);

describe('two mails with one Message-ID', () => {
  // Breaks: the second mail is shown nowhere (LT-002), whether it comes later or in one go with the first.
  it.each([['one after the other', true], ['together', false]])('are both stored: %s', async (_when, isApart) => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    if (isApart) await sync();
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    await sync();
    expect(shown().sort()).toEqual([[1, 'Twin FIRST', 'robot@broken.example'], [2, 'Twin SECOND', 'robot@broken.example']]);
  });

  // Breaks: a stranger who copies the Message-ID of a genuine mail makes one of the two disappear.
  it.each([[0, 1], [1, 0]])('are both stored when only the sender differs (order %i, %i)', async (...order) => {
    const mails = [{ from: 'priya@bank.example', subject: 'New bank details' }, { from: 'stranger@evil.example', subject: 'New bank details' }];
    for (const n of order) deliver(INBOX, mails[n]);
    await sync();
    expect(shown().map(([, , from]) => from).sort()).toEqual(['priya@bank.example', 'stranger@evil.example']);
  });

  // Breaks: of a program's hourly mail with a fixed Message-ID and subject only the first is ever shown.
  it('are both stored when only their dates differ', async () => {
    deliver(INBOX);
    await sync();
    deliver(INBOX, { date: at(5) });
    deliver(INBOX, { date: at(10) });
    await sync();
    expect(shown().map(([uid]) => uid).sort()).toEqual([1, 2, 3]);
  });

  // Breaks: two that differ by seconds only are told apart in one go, and lose each other's number at the next look.
  it('stay apart when a second look at one of them alone could not tell', async () => {
    deliver(INBOX);
    deliver(INBOX, { date: new Date(at(0).getTime() + 5_000) });
    await sync();
    const ids = db.allRows().map(({ id, uid }) => [id, uid]);
    expect(ids).toHaveLength(2);
    for (const uid of [1, 2]) {
      await server.selectFolder(INBOX);
      await syncer.getMessageProcessor().processBatch(await server.fetchMessagesByUID([uid]), db.folder(INBOX), db.asStorage());
      expect(db.allRows().map(({ id, uid: now }) => [id, now])).toEqual(ids);
    }
  });

  // Breaks: every sync stores the second mail once more, or gives one mail's number to the other.
  it('stay as they are when the folder is read again', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    await sync();
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    await sync();
    const before = db.allRows().map((row) => ({ ...row }));
    server.bumpUidValidity(INBOX); // read in full, under new numbers
    await sync();
    await sync();
    expect(db.allRows().map(({ id, uid, messageId }) => [id, uid, messageId])).toEqual(before.map(({ id, uid, messageId }) => [id, uid, messageId]));
  });

  // Breaks: a mail stored by an older version under the other one's number keeps it, and the hidden one stays hidden.
  it('come apart in a mailbox an older version filled', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    const row = db.seedEmail({ folderId: db.folderId(INBOX), uid: 2, tags: '|INBOX|', messageId: ID, subject: 'Twin FIRST', fromAddress: 'robot@broken.example', date: at(0).getTime() / 1000 });
    await db.updateFolder(db.folderId(INBOX), { lastSyncUid: 2 });
    const processor = syncer.getMessageProcessor();
    for (let i = 0; i < 2; i++) {
      await server.selectFolder(INBOX);
      await processor.syncFlags(server, db.folder(INBOX), db.asStorage());
    }
    expect(db.row(row.id)).toMatchObject({ uid: 1, subject: 'Twin FIRST' });
    expect(shown().sort()).toEqual([[1, 'Twin FIRST', 'robot@broken.example'], [2, 'Twin SECOND', 'robot@broken.example']]);
  });

  // Breaks: the second mail of the Sent folder is taken for known and never shown.
  it.each([['Offer A', 'Offer B', 60], ['Offer', 'Offer', 20]])('are both stored in Sent (%s and %s, %i seconds apart)', async (first, second, apart) => {
    deliver(SENT, { subject: first });
    await sync(SENT);
    deliver(SENT, { subject: second, date: at(0, apart) });
    // Its number has been passed already, and the server lists none: only the look at the newest sent mail can find it.
    server.expungeOnServer(SENT, server.addMessage(SENT));
    await db.updateFolder(db.folderId(SENT), { lastSyncUid: 2 });
    vi.spyOn(server, 'fetchAllFlags').mockRejectedValue(new Error('Command failed'));
    vi.spyOn(server, 'fetchAllUIDs').mockRejectedValue(new Error('Command failed'));
    await sync(SENT);
    expect(shown(SENT).map(([, subject]) => subject).sort()).toEqual([first, second]);
  });

  // Breaks: a stranger's copy joins the conversation of the mail whose id it carries.
  it('are two conversations', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    deliver(INBOX, { subject: 'Hello 88', from: 'stranger@evil.example', date: at(1) });
    await sync();
    expect(new Set(db.allRows().map((row) => row.threadId)).size).toBe(2);
  });

  // Breaks: the text of the second mail is never downloaded, or it shows the text of the first.
  it('each get their own text', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    await sync();
    for (const row of db.allRows()) await new MessageProcessor().fetchBody(server, INBOX, row.uid!, db.asStorage(), row.id);
    for (const row of db.allRows()) expect(row.cleanBody.trim()).toBe(`Body of ${row.subject}`);
  });

  // THE regression: a connection the server had not told of the mail yet found
  // nothing under its number, the search named the other mail, and the mail
  // showed that one's text under its own sender, and was acted on in its place.
  it('keep their own text and number when a connection has not heard of the mail yet', async () => {
    for (const from of ['one@broken.example', 'two@broken.example']) {
      deliver(INBOX, { from, body: `Message-ID: ${ID}\r\nFrom: ${from}\r\nSubject: Report\r\n\r\nText of ${from}\r\n` });
      await sync();
    }
    for (const row of db.allRows()) {
      vi.spyOn(server, 'fetchMessagesByUID').mockResolvedValueOnce([]);
      await new MessageProcessor().fetchBody(server, INBOX, row.uid!, db.asStorage(), row.id);
    }
    expect(db.allRows().map((row) => [row.uid, row.fromAddress, row.cleanBody.trim()])).toEqual([
      [1, 'one@broken.example', 'Text of one@broken.example'], [2, 'two@broken.example', 'Text of two@broken.example'],
    ]);
  });

  // Breaks: a mail whose number is not known here shows the text of the other one, or no text for good.
  it('are told apart when one has lost its number', async () => {
    deliver(INBOX);
    deliver(INBOX, { date: at(0, 30) });
    await sync();
    const numbers = db.allRows().map(({ id, uid }) => [id, uid]);
    for (const [id, uid] of numbers) {
      await db.releaseFolderUids(db.folderId(INBOX)); // neither number says whose it is
      await new MessageProcessor().fetchBody(server, INBOX, 0, db.asStorage(), id as string);
      expect(db.row(id as string)!.uid).toBe(uid);
    }
  });

  // Breaks: nothing says which of the two it is, and it is shown with the text of either.
  it('leave the text open while nothing tells them apart', async () => {
    deliver(INBOX);
    deliver(INBOX, { date: at(0, 30) });
    const row = db.seedEmail({ folderId: db.folderId(INBOX), uid: 0, tags: '|INBOX|', messageId: ID, subject: 'Report', fromAddress: 'robot@broken.example', date: at(0, 10).getTime() / 1000 });
    const error = await new MessageProcessor().fetchBody(server, INBOX, 0, db.asStorage(), row.id).catch((failure: unknown) => failure);
    expect(isDeferredFetchError(error)).toBe(true);
    expect(db.row(row.id)).toMatchObject({ uid: 0, cleanBody: '' });

    // Once the other one is known here, this one is what is left.
    db.seedEmail({ folderId: db.folderId(INBOX), uid: 2, tags: '|INBOX|', messageId: '<missing-shared-2-same@broken.example>' });
    await new MessageProcessor().fetchBody(server, INBOX, 0, db.asStorage(), row.id);
    expect(db.row(row.id)!.uid).toBe(1);
  });

  // Breaks: whoever asks for "the" number of a mail by its Message-ID (the Inbox Agent does) is given the other one's.
  it('are told apart by the look-up of a number', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    await sync();
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    await sync();
    server.expungeOnServer(INBOX, 1);
    expect(await connectedEngine().fetchUidByMessageId(INBOX, ID)).toBeNull();
    const again = deliver(INBOX, { subject: 'Twin FIRST' });
    expect(await connectedEngine().fetchUidByMessageId(INBOX, ID)).toBe(again);
  });

  // Breaks: a mail that has left the folder shows the text of the one that is still there, or is asked for without end.
  it('are not each other\u2019s stand-in: the one that is gone has no text', async () => {
    deliver(INBOX, { subject: 'Twin SECOND' });
    const row = db.seedEmail({ folderId: db.folderId(INBOX), uid: 7, tags: '|INBOX|', messageId: ID, subject: 'Twin FIRST', fromAddress: 'robot@broken.example', date: at(0).getTime() / 1000 });
    expect(await new MessageProcessor().fetchBody(server, INBOX, 7, db.asStorage(), row.id)).toBeNull();
    expect(db.row(row.id)).toMatchObject({ uid: 7, cleanBody: '' });
  });

  // Breaks: a mail without a Message-ID is searched for by the id this app made up, which finds nothing and may cost a full scan.
  it('need no search when the mail never had a Message-ID', async () => {
    const row = db.seedEmail({ folderId: db.folderId(INBOX), uid: 7, tags: '|INBOX|', messageId: ownMailId(read({ messageId: '' })) });
    expect(await new MessageProcessor().fetchBody(server, INBOX, 7, db.asStorage(), row.id)).toBeNull();
    expect(server.callCount('search')).toBe(0);
  });

  // Breaks: of a monitor's alarms seconds apart only the first is ever shown.
  it.each([1, 30, 59])('are both stored when they came %i seconds apart, one after the other', async (seconds) => {
    for (const second of [0, seconds]) {
      deliver(INBOX, { date: at(0, second) });
      await sync();
    }
    await sync();
    expect(db.allRows().map(({ uid, date }) => [uid, date])).toEqual([[1, at(0).getTime() / 1000], [2, at(0, seconds).getTime() / 1000]]);
  });

  // Breaks: with new mail reported by the server (no sync) the second alarm takes the first one's number.
  it('are both stored when the new one is read alone', async () => {
    deliver(INBOX);
    await sync();
    deliver(INBOX, { date: at(0, 20) });
    await server.selectFolder(INBOX);
    const [, second] = await server.fetchMessages('1:*');
    const processor = syncer.getMessageProcessor();
    await processor.processBatch([second], db.folder(INBOX), db.asStorage(), undefined, { client: server });
    expect(db.allRows().map(({ uid }) => uid)).toEqual([1, 2]);
  });

  // Breaks: the line drops while the server is asked about the first alarm, and the second one is taken for it.
  it('wait for the next sync when the server cannot say now what it holds', async () => {
    deliver(INBOX);
    await sync();
    deliver(INBOX, { date: at(0, 20) });
    await server.selectFolder(INBOX);
    const [, second] = await server.fetchMessages('1:*');
    const batch = () => syncer.getMessageProcessor().processBatch([second], db.folder(INBOX), db.asStorage(), undefined, { client: server });
    vi.spyOn(server, 'fetchMessagesByUID').mockRejectedValueOnce(new Error('Connection not available'));
    await expect(batch()).rejects.toThrow('Connection not available');
    expect(db.allRows().map(({ uid }) => uid)).toEqual([1]);
    await batch();
    expect(db.allRows().map(({ uid }) => uid)).toEqual([1, 2]);
  });

  // Breaks: a server that refuses the question keeps every new mail of the folder out.
  it('do not stop the sync on a server that refuses to say', async () => {
    deliver(INBOX);
    await sync();
    deliver(INBOX, { date: at(0, 20) });
    deliver(INBOX, { messageId: '<other@broken.example>', subject: 'Other' });
    await server.selectFolder(INBOX);
    const news = (await server.fetchMessages('1:*')).slice(1);
    vi.spyOn(server, 'fetchMessagesByUID').mockRejectedValue(new Error('Command failed'));
    await syncer.getMessageProcessor().processBatch(news, db.folder(INBOX), db.asStorage(), undefined, { client: server });
    expect(shown().map(([, subject]) => subject)).toContain('Other');
  });

  // Breaks: two alarms of one minute that an older version kept as one row stay one, or the row takes the other's number.
  it('come apart in a mailbox an older version filled, when only the seconds differ', async () => {
    deliver(INBOX);
    deliver(INBOX, { date: at(0, 40) });
    const row = db.seedEmail({ folderId: db.folderId(INBOX), uid: 2, tags: '|INBOX|', messageId: ID, subject: 'Report', fromAddress: 'robot@broken.example', date: at(0).getTime() / 1000 });
    await db.updateFolder(db.folderId(INBOX), { lastSyncUid: 2 });
    for (let i = 0; i < 2; i++) {
      await server.selectFolder(INBOX);
      await syncer.getMessageProcessor().syncFlags(server, db.folder(INBOX), db.asStorage());
    }
    expect(db.row(row.id)).toMatchObject({ uid: 1 });
    expect(shown().map(([uid]) => uid).sort()).toEqual([1, 2]);
  });

  // Breaks: each sync downloads up to 200 of these mails again and takes the turn of mail that does need its header repaired.
  it('are not taken for mail with a damaged header', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    server.addMessage(INBOX, { messageId: '<real@broken.example>', subject: 'Whole again' });
    await sync();
    await db.updateEmail(db.allRows().find((row) => row.uid === 3)!.id, { messageId: '<missing-0a1b@sarvinbox.local>', subject: '' });
    const fetched = vi.spyOn(server, 'fetchMessagesByUID');
    expect(await connectedEngine().repairIncompleteEmails()).toBe(1);
    expect(fetched.mock.calls.map(([uids]) => uids)).toEqual([[3]]);
    expect(db.allRows().find((row) => row.uid === 3)).toMatchObject({ messageId: '<real@broken.example>', subject: 'Whole again' });
  });

  // Breaks: a missing Message-ID counts against a mail that has one, so a genuine twin is called spam for it.
  it('keep the Message-ID they came with for the spam check', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    await sync();
    const scores = db.allRows().map((row) => row.spamReasons);
    expect(scores[0]).toBe(scores[1]);
  });

  // Breaks: "Deleted here a moment ago" of one mail hides the other one that is still there.
  it('do not share a waiting delete', async () => {
    deliver(INBOX, { subject: 'Twin FIRST' });
    await sync();
    deliver(INBOX, { subject: 'Twin SECOND', date: at(1) });
    syncer.getMessageProcessor().setPendingMessageIdsProvider(async () => new Set([ID]));
    await sync();
    expect(shown().map(([, subject]) => subject).sort()).toEqual(['Twin FIRST', 'Twin SECOND']);
  });
});

describe('one mail that is met twice', () => {
  // Breaks: mail another program moved out and back again (or a server gave a new number) is there twice.
  it('stays one row when it has another number now', async () => {
    deliver(INBOX);
    await sync();
    server.expungeOnServer(INBOX, 1);
    deliver(INBOX);
    await sync();
    expect(db.allRows().map(({ uid }) => uid)).toEqual([2]);
  });

  // Breaks: of two copies in one folder the row stands for a different one after every sync, and an action hits either.
  it('keeps the number of its copy that is still there', async () => {
    deliver(INBOX);
    await sync();
    deliver(INBOX);
    for (let i = 0; i < 3; i++) {
      await sync();
      expect(db.allRows().map(({ uid }) => uid)).toEqual([1]);
    }
    server.expungeOnServer(INBOX, 1);
    await sync();
    await sync();
    expect(db.allRows().map(({ uid }) => uid)).toEqual([2]);
  });

  /** What the app itself put into Sent when the user wrote as another address of theirs. */
  const localCopy = () => db.seedEmail({
    folderId: db.folderId(SENT), uid: 0, tags: `|${SENT}|read|`, messageId: ID, subject: 'Offer', fromAddress: 'sales@acme.example', date: at(0).getTime() / 1000,
  });

  // Breaks: mail written as another address of the user is in Sent twice, because the server files it with the account's own.
  it('stays one row in Sent when the server wrote the account\u2019s address into it', async () => {
    localCopy();
    deliver(SENT, { subject: 'Offer', from: 'asha@acme.example' });
    await sync(SENT);
    expect(db.allRows().map(({ uid, fromAddress }) => [uid, fromAddress])).toEqual([[1, 'sales@acme.example']]);
  });

  // Breaks: the same where the server keeps a copy of its own beside the one the app uploads.
  it('stays one row when Sent holds the app\u2019s copy and the server\u2019s', async () => {
    deliver(SENT, { subject: 'Offer', from: 'sales@acme.example' });
    deliver(SENT, { subject: 'Offer', from: 'asha@acme.example' });
    await sync(SENT);
    expect(db.allRows()).toHaveLength(1);
  });

  // Breaks: a stranger who sends the user's own mail back, with its id, is shown as the user's own sent mail and nowhere else.
  it('is not a stranger\u2019s copy of sent mail', async () => {
    localCopy();
    deliver(INBOX, { subject: 'Offer', from: 'stranger@evil.example' });
    await sync();
    expect(shown().map(([, , sender]) => sender)).toEqual(['stranger@evil.example']);
    expect(db.allRows()).toHaveLength(2);
  });

  // Breaks: mail in two folders is shown twice, and mail another device moved is a new mail.
  it('stays one row in two folders, in either order and with another arrival time', async () => {
    deliver(INBOX);
    deliver(ARCHIVE, { date: at(0), internalDate: new Date(Date.UTC(2026, 6, 1)) });
    await sync();
    await sync(ARCHIVE);
    expect(db.allRows()).toHaveLength(1);
    expect(db.tagsOf(db.allRows()[0].id)).toEqual(expect.arrayContaining([INBOX, ARCHIVE]));
  });

  // Breaks: a mail delivered twice (to the address and to an alias of it) is shown twice.
  it('stays one row when the folder holds two copies', async () => {
    deliver(INBOX);
    deliver(INBOX, { internalDate: at(2) });
    await sync();
    expect(db.allRows()).toHaveLength(1);
  });

  // Breaks: a mail without a Message-ID is stored again each time it is met.
  it('stays one row without any Message-ID', async () => {
    deliver(INBOX, { messageId: '' });
    deliver(ARCHIVE, { messageId: '' });
    server.addMessage(SENT, { messageId: '', subject: 'Report', from: 'robot@broken.example', date: at(0) });
    for (const path of [INBOX, ARCHIVE, SENT, SENT, INBOX]) await sync(path);
    expect(db.allRows()).toHaveLength(1);
  });
});

/** The stored mail everything below is compared with. */
const stored = (over: Partial<StoredMail> = {}): StoredMail => ({
  subject: 'Quarterly numbers', fromAddress: 'Priya@work.example', replyTo: null, ccAddress: null,
  date: at(1).getTime() / 1000, tags: '|INBOX|', folderId: 'inbox', uid: 40, ...over,
});
const read = (envelope: object = {}, over: object = {}): IMAPMessage => ({
  uid: 41, flags: [], size: 900, date: at(1),
  envelope: {
    messageId: ID, subject: 'Quarterly numbers', from: [{ name: 'Priya', address: 'priya@work.example' }],
    to: [{ name: '', address: 'me@work.example' }], cc: [], bcc: [], replyTo: [], references: [], inReplyTo: null, date: at(0), ...envelope,
  },
  ...over,
}) as unknown as IMAPMessage;
const from = (address: string) => ({ from: [{ name: '', address }] });

describe('isAnotherMail', () => {
  // Breaks: one mail becomes two, because a list, a mail gateway or an older version of this app wrote its header another way.
  it.each<[string, IMAPMessage, Partial<StoredMail>?]>([
    ['the very same', read()],
    ['a list or gateway put a mark before the subject', read({ subject: '[EXTERNAL] Quarterly  numbers' })],
    ['the subject was stored without its odd letters', read({ subject: 'Priya\u2019s numbers', serverSubject: 'Priya\u0019s numbers' }), { subject: 'Priyas numbers' }],
    ['the server cuts letters, as it did when the mail was stored', read({ subject: '\u0928\u092E', serverSubject: '(.' }), { subject: '(.' }],
    ['the stored subject was damaged', read({ subject: 'caf\u00E9' }), { subject: 'caf\uFFFD!' }],
    ['the stored subject was never decoded', read({ subject: 'caf\u00E9' }), { subject: '=?x-odd?Q?caf=E9?=' }],
    ['the stored one has no subject and no sender yet', read(), { subject: '', fromAddress: '' }],
    ['the message shows no sender', read({ from: [] })],
    ['it has the very number of the stored one', read({ subject: 'Something else' }, { uid: 40 })],
    ['it is a draft that was changed', read({ subject: 'Next try', date: at(90) }, { flags: ['\\Draft'], date: at(90) })],
    ['it was sent from a draft that is still here', read({ subject: 'Next try', date: at(90) }, { date: at(90) }), { tags: '|Drafts|draft|' }],
    ['the copy arrived later', read({}, { date: at(59) })],
    ['the sender\u2019s clock is ahead', read({ date: at(50) }, { date: at(2) })],
    ['nothing is known of its dates', read({ date: null }, { date: undefined })],
    ['its dates cannot be read', read({ date: new Date(NaN) }, { date: new Date(NaN) })],
    ['the stored one has no date', read({ date: at(90) }, { date: at(90) }), { date: 0 }],
    ['it was written within the hour, in another folder', read({ date: at(30) }, { date: at(30) }), { folderId: 'archive' }],
  ])('is no: %s', (_what, message, over = {}) => {
    expect(isAnotherMail(message, stored(over), { folderId: 'inbox', sentPath: 'Sent' })).toBe(false);
  });

  // Breaks: the second of two mails is stored nowhere.
  it.each<[string, IMAPMessage, Partial<StoredMail>?]>([
    ['another subject', read({ subject: 'Hello 88' })],
    ['another sender', read(from('stranger@evil.example'))],
    ['a stranger who names the genuine sender for replies', read({ ...from('stranger@evil.example'), replyTo: [{ name: '', address: 'priya@work.example' }] })],
    ['written after the stored one arrived', read({ date: at(4) }, { date: at(4) })],
    ['written much later, met in another folder', read({ date: at(120) }, { date: at(120) }), { folderId: 'archive' }],
    ['there before the stored one, and much older', read({ date: at(-600) }, { uid: 12, date: at(-600) })],
  ])('is yes: %s', (_what, message, over = {}) => {
    expect(isAnotherMail(message, stored(over), { folderId: 'inbox', sentPath: 'Sent' })).toBe(true);
  });

  // Breaks: what the user writes to a list comes back as a new mail from the list, next to their own.
  it('takes the user\u2019s own mail back from a list that writes itself into From', () => {
    const list = { ...from('team@lists.example'), subject: '[team] Quarterly numbers' };
    const mine = { tags: '|Sent|read|' };
    expect(isAnotherMail(read({ ...list, replyTo: [{ name: '', address: 'priya@work.example' }] }), stored(mine), { sentPath: 'Sent' })).toBe(false);
    expect(isAnotherMail(read({ ...list, cc: [{ name: '', address: 'priya@work.example' }] }), stored(mine), { sentPath: 'Sent' })).toBe(false);
    expect(isAnotherMail(read(list), stored(mine), { sentPath: 'Sent' })).toBe(true);
    // The list's copy came first, then the one in Sent.
    expect(isAnotherMail(read(), stored({ fromAddress: 'team@lists.example', replyTo: 'x@y.example, priya@work.example' }), { sentPath: 'Sent' })).toBe(false);
  });
});

describe('thoseThatCanBe', () => {
  const uidsOf = (messages: IMAPMessage[], over: Partial<StoredMail & { messageId: string }> = {}) =>
    thoseThatCanBe(messages, { messageId: ID, ...stored(over) }, { path: INBOX }).map((message) => message.uid);
  const second = read({ date: at(0, 30) }, { uid: 42, date: at(1, 30) });

  // Breaks: a mail with no number of its own takes that of the mail that came seconds later.
  it('goes by the second it arrived, or by its Date once its header was repaired', () => {
    expect(uidsOf([read(), second])).toEqual([41]);
    expect(uidsOf([read(), second], { date: at(1, 30).getTime() / 1000 })).toEqual([42]);
    expect(uidsOf([read(), second], { date: at(0, 30).getTime() / 1000 })).toEqual([42]);
  });

  // Breaks: one is picked where nothing says which is meant.
  it('is all of them when nothing tells them apart, the newer of two copies, and none that is another mail', () => {
    expect(uidsOf([read(), second], { date: at(1, 10).getTime() / 1000 })).toEqual([41, 42]);
    expect(uidsOf([read(), read({}, { uid: 42 })])).toEqual([42]);
    expect(uidsOf([read({ subject: 'Hello 88' })])).toEqual([]);
  });

  // Breaks: the second of two mails, which is stored under an id of its own, is not found by it.
  it('knows a mail by its own id first', () => {
    expect(uidsOf([read(), second], { messageId: ownMailId(second), date: 0 })).toEqual([42]);
  });
});

describe('createMailMatcher', () => {
  /** What `message` (uid 41) is, when the server holds `there` under the number of the row. */
  const matched = async (there: IMAPMessage[], over: Partial<StoredMail> = {}) => {
    const row = db.seedEmail({ ...stored(over), messageId: ID } as never);
    const message = read({ date: at(0, 20) }, { date: at(1, 20) });
    const matcher = createMailMatcher({ folderId: 'inbox', path: INBOX }, async () => there);
    await matcher.read([message], db.asStorage());
    return matcher.match(message).row?.id === row.id ? 'the stored one' : 'another';
  };

  // Breaks: a row whose number names other mail by now never gets its own back, and its mail is there twice.
  it('takes the number from a row whose own mail is not under it any more', async () => {
    expect(await matched([read({}, { uid: 40 })])).toBe('another');
    expect(await matched([])).toBe('the stored one');
    expect(await matched([read({ messageId: '<x@y.example>' }, { uid: 40 })])).toBe('the stored one');
    expect(await matched([read({ subject: 'Hello 88' }, { uid: 40 })])).toBe('the stored one');
  });

  // Breaks: a draft that was saved again (same id, new number) becomes a second mail each time.
  it('does not ask about a draft', async () => {
    const row = db.seedEmail({ folderId: 'drafts', uid: 40, tags: '|Drafts|draft|', messageId: ID, subject: 'First try' });
    const ask = vi.fn(async () => []);
    const matcher = createMailMatcher({ folderId: 'drafts', path: 'Drafts' }, ask);
    const draft = read({ subject: 'Next try', date: at(90) }, { flags: ['\\Draft'], date: at(90) });
    await matcher.read([draft], db.asStorage());
    expect([ask.mock.calls, matcher.match(draft).row?.id]).toEqual([[], row.id]);
  });
});

describe('a mail stored under an id of its own', () => {
  // Breaks: the text and "Show original" of the second mail are refused as another message's.
  it('is the expected message, and no other mail with that Message-ID is', () => {
    expect(isExpectedMessage(read(), ownMailId(read()))).toBe(true);
    expect(isExpectedMessage(read({ subject: 'Hello 88' }), ownMailId(read()))).toBe(false);
  });

  // Breaks: its damaged subject is never mended, or it gets the subject of the other one.
  it('has its header text repaired from itself only', () => {
    const row = {
      messageId: ownMailId(read()), subject: 'Quarterly n', fromAddress: 'priya@work.example', fromName: 'Priya', toAddress: 'me@work.example',
      toNames: 'me@work.example', ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null,
    };
    expect(repairedHeader(row, read())?.subject).toBe('Quarterly numbers');
    expect(repairedHeader(row, read({ subject: 'Hello 88' }))).toBeNull();
  });
});
