import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FolderSyncer } from '../../../src/imap/folder-syncer';
import { getEventBus } from '../../../src/pipeline/event-bus';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, type FakeMessageInit } from '../../../src/test-support/fake-imap-server';
import type { FilterRule } from '../../../src/types/filters';
import type { IMAPFolder } from '../../../src/types/imap';

// Mail that did not arrive but was moved, by the user, in another mail program.
// The old folder says "gone" before the new one says "here", so its row goes and
// a new one comes. Taken for new mail, it was judged again: older mail of a
// sender reported since went from the user's own folder to Spam, and filters
// filed it a second time. What only the app knew is given back by the database
// (storage-node, departed-mail.test.ts); this is what the sync does with it.

const INBOX = 'INBOX';
const PROJECTS = 'Projects';
const SPAMMER = 'offers@reported.example';
const FOLDERS: Array<[string, string | null]> = [
  [INBOX, '\\Inbox'], ['Archive', '\\Archive'], [PROJECTS, null], ['Spam', '\\Junk'],
  ['Papierkorb', '\\Trash'], ['Gesendet', '\\Sent'], ['Entwürfe', '\\Drafts'],
];

let server: FakeImapServer;
let db: FakeEmailStorage;
let syncer: FolderSyncer;
const moveToSpam = vi.fn(async (_folder: string, _uid: number, _emailId?: string) => undefined);
const move = vi.fn(async (_folder: string, _uid: number, _to: string, _emailId?: string) => undefined);
const announced: string[] = [];
const arrived: string[] = [];
const changed: string[] = [];

beforeEach(() => {
  resetFakeStorageIds();
  vi.restoreAllMocks();
  moveToSpam.mockClear();
  move.mockClear();
  for (const list of [announced, arrived, changed]) list.length = 0;
  server = new FakeImapServer();
  db = new FakeEmailStorage();
  for (const [path, specialUse] of FOLDERS) {
    server.addFolder(path, { uidValidity: 1 });
    db.addFolder(path, { uidValidity: 1, specialUse });
  }
  syncer = new FolderSyncer();
  syncer.setServerActions({ moveToSpam, move });
  syncer.setOnNewEmail((id) => { announced.push(id); });
  syncer.getMessageProcessor().setOnFolderChanged((path) => { changed.push(path); });
  vi.spyOn(getEventBus(), 'emit').mockImplementation((event) => {
    if (event.type === 'email:synced' || event.type === 'email:sent-copy') arrived.push(event.type);
  });
});

const sync = (path: string) => syncer.syncFolder(server, {
  name: path, path, delimiter: '/', specialUse: FOLDERS.find(([name]) => name === path)![1], subscribed: true, selectable: true, children: [],
} as unknown as IMAPFolder, db.asStorage(), {});
const deliver = (path: string, init: FakeMessageInit = {}) =>
  server.addMessage(path, { messageId: '<offer@reported.example>', subject: 'Offer', from: SPAMMER, date: new Date(Date.UTC(2026, 4, 1, 9)), ...init });
const report = () => vi.spyOn(db, 'isSpammer').mockImplementation(async (address) => address === SPAMMER);
const where = () => db.allRows().map((row) => FOLDERS.map(([path]) => path).find((path) => db.folderId(path) === row.folderId));
/** Known in the Inbox, and then moved by another mail program, whose new folder is read last. */
const movedElsewhere = async (from: string, to: string, init: FakeMessageInit = {}) => {
  const uid = deliver(from, init);
  await sync(from);
  for (const list of [announced, arrived, changed]) list.length = 0;
  server.expungeOnServer(from, uid);
  deliver(to, init);
  await sync(from);
  expect(db.allRows()).toEqual([]);
};
const rule: FilterRule = {
  id: 'r', name: 'Offers', enabled: true, priority: 0, matchType: 'all', stopProcessing: false, createdAt: 0, updatedAt: 0,
  conditions: [{ field: 'from', operator: 'contains', value: 'reported.example' }], actions: [{ type: 'moveToFolder', value: 'Archive' }],
} as unknown as FilterRule;

describe('mail that another mail program moved', () => {
  // Breaks: older mail of a sender goes to Spam as soon as the user files it in a folder of their own (LT-020).
  it('is not filed as spam because its sender was reported since', async () => {
    await movedElsewhere(INBOX, PROJECTS);
    report();
    await sync(PROJECTS);
    expect(where()).toEqual([PROJECTS]);
    expect(moveToSpam).not.toHaveBeenCalled();
  });

  // Breaks: mail the user takes out of Spam on the phone goes back there at the next look.
  it('is not filed as spam again when it was taken out of Spam', async () => {
    report();
    await movedElsewhere('Spam', PROJECTS);
    await sync(PROJECTS);
    expect(where()).toEqual([PROJECTS]);
    expect(moveToSpam).not.toHaveBeenCalled();
  });

  // Breaks: a filter moves it out of the folder the user has just put it into.
  it('is not filed by a filter again', async () => {
    await movedElsewhere(INBOX, PROJECTS);
    db.setFilterRules([rule]);
    await sync(PROJECTS);
    expect(where()).toEqual([PROJECTS]);
    expect(move).not.toHaveBeenCalled();
  });

  // Breaks: a notification for old mail, the AI and the extensions run on it again; or the open list does not show it.
  it('is no new mail to anybody, and the open list shows it', async () => {
    await movedElsewhere(INBOX, PROJECTS);
    await sync(PROJECTS);
    expect([announced, arrived]).toEqual([[], []]);
    expect(changed).toContain(PROJECTS);
  });

  // Breaks: extensions are told of the same sent mail twice, once for every folder it is moved to.
  it('is no newly sent mail when its folder is filled in quietly', async () => {
    await movedElsewhere(INBOX, 'Gesendet');
    const messages = await (await server.selectFolder('Gesendet'), server.fetchMessagesByUID([1]));
    await syncer.getMessageProcessor().processBatch(messages, db.folder('Gesendet'), db.asStorage(), undefined, { quiet: true });
    expect(where()).toEqual(['Gesendet']);
    expect([arrived, changed]).toEqual([[], []]);
  });

  // Breaks: the category the server gives it now is not taken over, or one the server took off stays.
  it('takes the categories the server names now', async () => {
    await movedElsewhere(INBOX, PROJECTS);
    const refreshed = vi.spyOn(db, 'setServerCategories');
    await sync(PROJECTS);
    expect(refreshed).toHaveBeenCalledWith(db.allRows()[0].id, [], null);
  });

  // Breaks: a second mail under a used Message-ID gets past the list of reported senders.
  it('is told from new mail that only has the same Message-ID', async () => {
    await movedElsewhere(INBOX, PROJECTS);
    report();
    server.expungeOnServer(PROJECTS, 1);
    deliver(PROJECTS, { date: new Date(Date.UTC(2026, 4, 2, 9)) });
    await sync(PROJECTS);
    expect(where()).toEqual(['Spam']);
    expect(announced).toHaveLength(1);
  });
});

describe('new mail of a reported sender', () => {
  // Breaks: reporting a sender has no effect where a filter on the server files their mail before the app sees it.
  it.each([INBOX, 'Archive', PROJECTS])('goes from %s to Spam', async (path) => {
    report();
    deliver(path);
    await sync(path);
    expect(where()).toEqual(['Spam']);
    expect(moveToSpam).toHaveBeenCalledWith(path, 1, db.allRows()[0].id);
  });

  // Breaks: what the user deleted, wrote or sent is moved to Spam, here and on the server (LT-057).
  it.each(['Papierkorb', 'Gesendet', 'Entwürfe', 'Spam'])('stays in %s', async (path) => {
    report();
    deliver(path);
    await sync(path);
    expect(where()).toEqual([path]);
    expect(moveToSpam).not.toHaveBeenCalled();
  });
});
