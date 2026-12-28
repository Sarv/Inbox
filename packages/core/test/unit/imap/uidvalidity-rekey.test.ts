import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FolderSyncer } from '../../../src/imap/folder-syncer';
import { FakeEmailStorage, resetFakeStorageIds, type StoredEmail } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds, type FakeMessageInit } from '../../../src/test-support/fake-imap-server';
import type { FilterRule } from '../../../src/types/filters';
import type { IMAPFolder } from '../../../src/types/imap';

// The server numbers a folder anew (UIDVALIDITY changes: a provider move, a
// restore, a rebuilt mailbox). The mail is the same, only its numbers are not.
// The app used to delete the folder's rows and fetch everything again as new
// mail: labels, snooze times and verdicts were gone, blocked senders' OLD mail
// moved to Spam on the server, filters ran again, a waiting archive was undone
// and the open list stood short or empty. These tests drive the real
// FolderSyncer and MessageProcessor against the in-memory server and database.

const INBOX = 'INBOX';
const ARCHIVE = 'Archive';
const SPAM = 'Spam';
const LAST_SYNC = 1_800_000_000;
const OLD = new Date((LAST_SYNC - 30 * 86_400) * 1000);
const JUST_NOW = new Date((LAST_SYNC + 60) * 1000);

const imapFolder = (path: string): IMAPFolder => ({
  name: path, path, delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [],
});

function setup() {
  resetFakeMessageIds();
  resetFakeStorageIds();
  const server = new FakeImapServer();
  const db = new FakeEmailStorage();
  for (const path of [INBOX, ARCHIVE, SPAM]) {
    server.addFolder(path, { uidValidity: 1 });
    db.addFolder(path, { uidValidity: 1 });
  }
  const fs = new FolderSyncer();
  const arrivals: string[] = [];
  const deleted: string[] = [];
  const changed: string[] = [];
  const actions = {
    moveToSpam: vi.fn(async () => undefined),
    moveToTrash: vi.fn(async () => undefined),
    archive: vi.fn(async () => undefined),
    move: vi.fn(async () => undefined),
    markRead: vi.fn(async () => undefined),
    star: vi.fn(async () => undefined),
  };
  fs.setServerActions(actions);
  fs.setOnNewEmail((id) => arrivals.push(id));
  fs.setOnEmailDeleted((id) => deleted.push(id));
  fs.setOnFolderChanged((path) => changed.push(path));
  return { server, db, fs, arrivals, deleted, changed, actions };
}
type Ctx = ReturnType<typeof setup>;

const sync = (ctx: Ctx, options: Record<string, unknown> = {}) =>
  ctx.fs.syncFolder(ctx.server, imapFolder(INBOX), ctx.db.asStorage(), options);

/** `count` old messages, synced, with the events of that first sync forgotten. */
async function syncedInbox(count: number, init: FakeMessageInit = {}): Promise<Ctx & { rows: StoredEmail[] }> {
  const ctx = setup();
  ctx.server.addMessages(INBOX, count, { date: OLD, internalDate: OLD, ...init } as FakeMessageInit);
  await sync(ctx, { maxMessages: 1000 });
  await ctx.db.updateFolder(ctx.db.folderId(INBOX), { lastSyncTime: LAST_SYNC });
  ctx.arrivals.length = 0;
  ctx.changed.length = 0;
  return { ...ctx, rows: ctx.db.rowsPrimaryIn(INBOX) };
}

const moveEverythingRule = (): FilterRule => ({
  id: 'r1', name: 'Rule', enabled: true, order: 0, matchMode: 'all',
  conditions: [{ field: 'from', operator: 'contains', value: '@' }],
  actions: [{ type: 'archive' }],
} as unknown as FilterRule);

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('a folder numbered anew keeps its mail', () => {
  // Breaks: labels, snooze times, categories and spam verdicts, which exist on this computer only, are lost.
  it('gives every row its new UID and changes nothing else about it', async () => {
    const ctx = await syncedInbox(4);
    const marked = ctx.rows[1];
    await ctx.db.updateEmail(marked.id, {
      tags: '|INBOX|Fern|', snoozeUntil: LAST_SYNC + 9_000, snoozeOriginalTags: '|INBOX|Fern|', spamUserVerdict: 'ham',
    } as Partial<StoredEmail> as never);
    ctx.server.expungeOnServer(INBOX, 1); // so the new numbers differ from the old ones
    const survivors = ctx.rows.filter((row) => row.uid !== 1);
    ctx.server.bumpUidValidity(INBOX, 42);

    const result = await sync(ctx);

    expect(result.uidValidityChanged).toBe(true);
    expect(ctx.db.folder(INBOX).uidValidity).toBe(42);
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.id).sort()).toEqual(survivors.map((row) => row.id).sort());
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.uid).sort()).toEqual([1, 2, 3]);
    expect(ctx.db.row(marked.id)).toMatchObject({
      tags: '|INBOX|Fern|', snoozeUntil: LAST_SYNC + 9_000, snoozeOriginalTags: '|INBOX|Fern|', spamUserVerdict: 'ham',
    });
  });

  // Breaks: Finance, set by hand, is gone from every mail of a folder the server numbered anew.
  it('keeps the categories chosen by hand, which an ordinary server has no room for', async () => {
    const ctx = await syncedInbox(2);
    ctx.db.setServerKeepsCategories(() => false);
    const [chosen, both] = ctx.rows;
    await ctx.db.updateEmail(chosen.id, { tags: '|INBOX|finance|', manualCategories: ['finance'] } as Partial<StoredEmail> as never);
    await ctx.db.updateEmail(both.id, { tags: '|INBOX|finance|important|', manualCategories: ['finance', 'important'] } as Partial<StoredEmail> as never);
    ctx.server.setFlagsOnServer(INBOX, both.uid!, ['$Important']);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    expect(ctx.db.row(chosen.id)).toMatchObject({ tags: '|INBOX|finance|', manualCategories: ['finance'] });
    expect(ctx.db.row(both.id)).toMatchObject({ tags: '|INBOX|finance|important|', manualCategories: ['finance', 'important'] });
  });

  // Breaks: the open list stands empty or short while the folder is fetched again.
  it('never shows the folder shorter than it is, not even while it is fetched again', async () => {
    const ctx = await syncedInbox(6);
    ctx.server.bumpUidValidity(INBOX, 42);
    const seen: number[] = [];
    const real = ctx.server.fetchMessages.bind(ctx.server);
    vi.spyOn(ctx.server, 'fetchMessages').mockImplementation(async (range, options) => {
      seen.push(ctx.db.rowsTaggedWith(INBOX).length);
      return real(range, options);
    });

    await sync(ctx);

    expect(seen).toEqual([6]);
    expect(ctx.db.rowsTaggedWith(INBOX)).toHaveLength(6);
  });

  // Breaks: 40 old mails of blocked senders move to Spam on the server at once, and the user's rules run over old mail.
  it('judges and filters nothing it already had, and announces no arrivals', async () => {
    const ctx = await syncedInbox(5, { from: 'ivo@test.local' });
    ctx.db.markSpammer('ivo@test.local');
    ctx.db.setFilterRules([moveEverythingRule()]);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    for (const action of Object.values(ctx.actions)) expect(action).not.toHaveBeenCalled();
    expect(ctx.arrivals).toEqual([]);
    expect(ctx.db.rowsPrimaryIn(INBOX)).toHaveLength(5);
  });

  // Breaks: an old message this computer never had is treated as one that has just arrived.
  it('stores a stray old message quietly, but treats mail that came since the last sync as new', async () => {
    const ctx = await syncedInbox(2);
    ctx.server.addMessage(INBOX, { from: 'ivo@test.local', messageId: '<stray@test.local>', date: OLD, internalDate: OLD } as FakeMessageInit);
    ctx.server.addMessage(INBOX, { from: 'ivo@test.local', messageId: '<fresh@test.local>', date: JUST_NOW, internalDate: JUST_NOW } as FakeMessageInit);
    ctx.db.setFilterRules([moveEverythingRule()]);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    const [stray, fresh] = await Promise.all(['<stray@test.local>', '<fresh@test.local>'].map((id) => ctx.db.getEmailByMessageId(id)));
    expect(stray?.folderId).toBe(ctx.db.folderId(INBOX));
    expect(ctx.arrivals).toEqual([fresh?.id]);
    expect(ctx.actions.archive).toHaveBeenCalledTimes(1);
  });

  // Breaks: a restored mailbox where the drafts not yet uploaded and the sent copies vanish from this computer.
  it('never removes a row that was never on the server', async () => {
    const ctx = await syncedInbox(2);
    const inbox = ctx.db.folderId(INBOX);
    const draft = ctx.db.seedEmail({ folderId: inbox, uid: 0, tags: '|INBOX|draft|', messageId: '<draft@test.local>' });
    const inFlight = ctx.db.seedEmail({ folderId: inbox, uid: null, tags: '|INBOX|', messageId: '<in-flight@test.local>' });
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);
    await sync(ctx);
    await sync(ctx);

    expect(ctx.db.row(draft.id)).toMatchObject({ uid: 0, tags: '|INBOX|draft|' });
    expect(ctx.db.row(inFlight.id)).toMatchObject({ tags: '|INBOX|' });
  });
});

describe('mail the server lost together with the old numbers', () => {
  // Breaks: mail deleted elsewhere stays in the list for good, because its row has no number to compare.
  it('is removed once every message the server lists has its own row', async () => {
    const ctx = await syncedInbox(4);
    const gone = ctx.rows.find((row) => row.uid === 2)!;
    ctx.server.expungeOnServer(INBOX, 2);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    expect(ctx.db.row(gone.id)).toBeUndefined();
    expect(ctx.deleted).toEqual([gone.id]);
    expect(ctx.db.rowsPrimaryIn(INBOX)).toHaveLength(3);
  });

  // Breaks: a message that also lives under a label disappears from there too.
  it('only leaves this folder when it still belongs to another one', async () => {
    const ctx = await syncedInbox(2);
    const gone = ctx.rows.find((row) => row.uid === 1)!;
    await ctx.db.linkEmailToFolder(gone.id, ctx.db.folderId(ARCHIVE));
    ctx.server.expungeOnServer(INBOX, 1);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    expect(ctx.db.tagsOf(gone.id)).toEqual([ARCHIVE]);
    expect(ctx.db.row(gone.id)!.folderId).toBe(ctx.db.folderId(ARCHIVE));
  });

  // Breaks: a server that answers "empty" once, while it is being restored, wipes the folder.
  it('is kept after one empty answer and removed after the second', async () => {
    const ctx = await syncedInbox(7);
    for (const uid of ctx.server.uidsIn(INBOX)) ctx.server.expungeOnServer(INBOX, uid);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);
    expect(ctx.db.rowsPrimaryIn(INBOX)).toHaveLength(7);

    await ctx.fs.reconcileDeletionsFull(ctx.server, ctx.db.folder(INBOX), ctx.db.asStorage());
    expect(ctx.db.rowsPrimaryIn(INBOX)).toHaveLength(0);
  });

  // Breaks: a duplicate on the server hides that another message is gone, or a message that is there is dropped.
  it('is looked up by Message-ID when the server lists messages no row can be told for', async () => {
    const ctx = await syncedInbox(3);
    // The server holds the first message twice: one row, two numbers.
    ctx.server.addMessage(INBOX, { messageId: ctx.rows.find((row) => row.uid === 1)!.messageId, subject: 'Message 1', date: OLD, internalDate: OLD } as FakeMessageInit);
    const gone = ctx.rows.find((row) => row.uid === 3)!;
    ctx.server.expungeOnServer(INBOX, 3);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);
    await sync(ctx);

    expect(ctx.db.row(gone.id)).toBeUndefined();
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.messageId).sort())
      .toEqual(ctx.rows.filter((row) => row.id !== gone.id).map((row) => row.messageId).sort());
  });

  // Breaks: a search that fails (a dropped connection) counts as "not there" and deletes mail.
  it('is kept while the server cannot be asked', async () => {
    const ctx = await syncedInbox(3);
    ctx.server.addMessage(INBOX, { messageId: ctx.rows.find((row) => row.uid === 1)!.messageId, subject: 'Message 1', date: OLD, internalDate: OLD } as FakeMessageInit);
    ctx.server.expungeOnServer(INBOX, 3);
    ctx.server.bumpUidValidity(INBOX, 42);
    vi.spyOn(ctx.server, 'search').mockRejectedValue(new Error('Connection lost'));

    await sync(ctx);
    await sync(ctx);

    expect(ctx.db.rowsPrimaryIn(INBOX)).toHaveLength(3);
    expect(ctx.deleted).toEqual([]);
  });
});

describe('a re-key that does not go through at once', () => {
  // Breaks: a connection that drops in the middle leaves the folder empty, or its mail without numbers for good.
  it('keeps the mail when the re-fetch fails and finishes at the next sync', async () => {
    const ctx = await syncedInbox(5);
    ctx.server.bumpUidValidity(INBOX, 42);
    vi.spyOn(ctx.server, 'fetchMessages').mockRejectedValueOnce(new Error('IMAP FETCH timed out'));
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockRejectedValueOnce(new Error('IMAP FETCH timed out'));

    await sync(ctx);
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.id).sort()).toEqual(ctx.rows.map((row) => row.id).sort());

    await sync(ctx);
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.uid).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(ctx.arrivals).toEqual([]);
  });

  // Breaks: mail older than the newest window never gets its new number, so nothing done to it reaches the server.
  it('numbers the mail below the fetched window as well', async () => {
    const ctx = await syncedInbox(6);
    ctx.server.expungeOnServer(INBOX, 1);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx, { maxMessages: 2 });

    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.uid).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  // Breaks: a second change of numbering turns the waiting rows into "local only" ones, and mail deleted meanwhile never leaves.
  it('survives a second change of numbering before the first is through', async () => {
    const ctx = await syncedInbox(4);
    ctx.server.bumpUidValidity(INBOX, 42);
    const failing = vi.spyOn(ctx.server, 'fetchMessages').mockRejectedValue(new Error('IMAP FETCH timed out'));
    const failingByUid = vi.spyOn(ctx.server, 'fetchMessagesByUID').mockRejectedValue(new Error('IMAP FETCH timed out'));
    await sync(ctx);
    failing.mockRestore();
    failingByUid.mockRestore();
    ctx.server.expungeOnServer(INBOX, 2);
    ctx.server.bumpUidValidity(INBOX, 43);

    await sync(ctx);

    expect(ctx.db.folder(INBOX).uidValidity).toBe(43);
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.uid).sort()).toEqual([1, 2, 3]);
    expect(ctx.db.rowsPrimaryIn(INBOX).every((row) => ctx.rows.some((before) => before.id === row.id))).toBe(true);
  });

  // Breaks: older mail still without its new number looks finished, so the next sync skips the folder and nothing says so.
  it('says it is not finished while the older mail could not be numbered', async () => {
    const ctx = await syncedInbox(6);
    ctx.server.expungeOnServer(INBOX, 1);
    ctx.server.bumpUidValidity(INBOX, 42);
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockRejectedValueOnce(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }));

    expect(await sync(ctx, { maxMessages: 2 })).toMatchObject({ success: true, incomplete: true });
    expect(ctx.db.folder(INBOX).lastKnownUidnext ?? null).toBeNull();
    expect((await sync(ctx)).incomplete ?? false).toBe(false);
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.uid).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  // Breaks: the follow-up reconcile takes the whole folder sync down with it, or the next sync skips the folder.
  it('counts as synced, and not as finished, when only the follow-up reconcile failed', async () => {
    const ctx = await syncedInbox(2);
    ctx.server.bumpUidValidity(INBOX, 42);
    const real = ctx.db.getFolderByPath.bind(ctx.db);
    let reads = 0;
    vi.spyOn(ctx.db, 'getFolderByPath').mockImplementation(async (path) => {
      reads += 1;
      if (reads === 2) throw new Error('database is locked');
      return real(path);
    });

    const result = await sync(ctx);

    expect(result).toMatchObject({ success: true, incomplete: true });
    expect(ctx.db.rowsPrimaryIn(INBOX).map((row) => row.uid).sort()).toEqual([1, 2]);
  });
});

describe('actions still on their way when the folder is numbered anew', () => {
  // Breaks: mail archived offline is back in the Inbox after the server was restored.
  it('does not put an archived message back while its archive waits', async () => {
    const ctx = await syncedInbox(3);
    const archived = ctx.rows[0];
    await ctx.db.updateEmail(archived.id, { folderId: ctx.db.folderId(ARCHIVE), tags: '|Archive|' });
    ctx.fs.setPendingMessageIdsProvider(async () => new Set([archived.messageId]));
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    expect(ctx.db.tagsOf(archived.id)).toEqual([ARCHIVE]);
    expect(ctx.db.rowsTaggedWith(INBOX)).toHaveLength(2);
  });

  // Breaks: mail deleted for good comes back as new mail before the server was told.
  it('does not fetch a message again whose delete waits', async () => {
    const ctx = await syncedInbox(3);
    const deleted = ctx.rows[0];
    await ctx.db.deleteEmails([deleted.id]);
    ctx.fs.setPendingMessageIdsProvider(async () => new Set([deleted.messageId]));
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    expect(await ctx.db.getEmailByMessageId(deleted.messageId)).toBeNull();
    expect(ctx.arrivals).toEqual([]);
  });

  // Breaks: a row is removed while an action for it waits, or because the list of actions could not be read.
  it.each([
    ['an action for it is still waiting', async (id: string) => new Set([id])],
    ['the waiting actions cannot be read', async () => { throw new Error('database is locked'); }],
  ])('keeps a row the server no longer lists while %s', async (_name, all) => {
    const ctx = await syncedInbox(3);
    const gone = ctx.rows[0];
    ctx.fs.setPendingMessageIdsProvider(async (folderPath) => (folderPath === undefined ? all(gone.messageId) : new Set<string>()));
    ctx.server.expungeOnServer(INBOX, gone.uid!);
    ctx.server.bumpUidValidity(INBOX, 42);

    await sync(ctx);

    expect(ctx.db.row(gone.id)).toBeDefined();
  });
});

describe('a list that has to be read again', () => {
  // Breaks: the mail is back in the database and the open list stays short until the user goes to another folder.
  it('is announced when the reconcile fills a gap, after the counts are right', async () => {
    const ctx = await syncedInbox(5);
    await ctx.db.deleteEmails([ctx.rows[1].id, ctx.rows[2].id]);
    const order: string[] = [];
    ctx.fs.setOnFolderChanged((path) => order.push(`changed ${path}`));
    vi.spyOn(ctx.db, 'recalculateFolderCounts').mockImplementation(async (paths) => { order.push(`recount ${paths?.join()}`); });

    await sync(ctx);

    expect(ctx.db.rowsPrimaryIn(INBOX)).toHaveLength(5);
    expect(order).toEqual(['recount INBOX', 'changed INBOX']);
  });

  // Breaks: mail another device moved back into the Inbox does not show up in the open Inbox.
  it('is announced when another client moves mail into the folder', async () => {
    const ctx = await syncedInbox(2);
    const moved = ctx.db.seedEmail({ folderId: ctx.db.folderId(ARCHIVE), uid: 9, tags: '|Archive|', messageId: '<back@test.local>', subject: 'Back again', date: OLD.getTime() / 1000 });
    ctx.server.addMessage(INBOX, { messageId: '<back@test.local>', subject: 'Back again', date: OLD, internalDate: OLD } as FakeMessageInit);

    await sync(ctx);

    expect(ctx.db.tagsOf(moved.id)).toContain(INBOX);
    expect(ctx.changed).toEqual([INBOX]);
  });

  // Breaks: every quiet sync makes the open list load again.
  it('is not announced when nothing came in', async () => {
    const ctx = await syncedInbox(3);
    await sync(ctx);
    expect(ctx.changed).toEqual([]);
  });

  // Breaks: a row without a server number (restored or moved here) never gets one, so nothing done to it reaches the server.
  it('gives a row filed here without a UID its number when the server lists the message', async () => {
    const ctx = await syncedInbox(4);
    const row = ctx.rows[1];
    const uid = row.uid;
    await ctx.db.updateEmail(row.id, { uid: null } as never);

    await sync(ctx);

    expect(ctx.db.row(row.id)!.uid).toBe(uid);
  });
});
