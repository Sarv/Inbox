import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ownMailId } from '../../../src/imap/mail-identity';
import { findMessages, isFindableId, isServerMessageId, leaveOutOtherMail, messagesUnder, uidsByMessageId, uidsByStoredId } from '../../../src/imap/message-lookup';
import { withFolderSelected } from '../../../src/imap/with-folder';
import { FakeImapServer } from '../../../src/test-support/fake-imap-server';
import type { IIMAPClient } from '../../../src/types/imap';

// Finding a message on the server by its Message-ID when its number names
// nothing any more. "Gone" removes the mail here, so it is said only on proof.

const A = '<a@lookup.test>';
const B = '<b@lookup.test>';
let server: FakeImapServer;
const client = () => server as unknown as IIMAPClient;
const folders = (...paths: string[]) => paths.map((path) => ({ path, knownToOpen: true }));

beforeEach(async () => {
  server = new FakeImapServer();
  await server.connect();
  for (const path of ['INBOX', 'Archive', 'Projects']) server.addFolder(path);
  server.addMessage('INBOX', { messageId: '<other@lookup.test>' });
});

describe('isServerMessageId', () => {
  // Breaks: the server is searched for an id this app made up, and "not there" removes the mail.
  it('is no for an id the server cannot know', () => {
    expect([A, null, undefined, '', '<missing-0a1b@sarvinbox.local>'].map((id) => isServerMessageId(id))).toEqual([true, false, false, false, false]);
  });
});

describe('isFindableId', () => {
  // Breaks: mail that shares its Message-ID with another one is changed here only, and the server is never told.
  it('is yes for a mail that came with a Message-ID another mail has', () => {
    const shared = '<missing-shared-0123456789abcdef0123456789abcdef-a@lookup.test>';
    expect([A, shared, null, undefined, '', '<missing-0a1b@sarvinbox.local>'].map((id) => isFindableId(id))).toEqual([true, true, false, false, false, false]);
  });
});

describe('uidsByMessageId', () => {
  // Breaks: an action lands on another message whose id merely contains the one looked for.
  it('takes only the message whose own id is exactly the one asked for', async () => {
    const uid = server.addMessage('Projects', { messageId: A });
    server.addMessage('Projects', { messageId: '<xa@lookup.test>' });
    const found = await withFolderSelected(client(), 'Projects', () => uidsByMessageId(client(), ['a@lookup.test', A, B, '']));
    expect([...found.values()]).toEqual([[uid]]);
  });
});

describe('findMessages', () => {
  // Breaks: mail another device filed away is not found again, or folders are searched long after it was.
  it('hands over each find while its folder is open, and stops when all are found', async () => {
    const uid = server.addMessage('Archive', { messageId: A });
    const seen: unknown[] = [];
    const lookup = await findMessages(client(), [A], folders('INBOX', 'Archive', 'Projects'), async (path, found, notIn) => {
      seen.push([path, server.getCurrentFolder(), [...found.values()], [...notIn.keys()]]);
    });
    expect(seen).toEqual([['Archive', 'Archive', [[uid]], ['INBOX', 'Archive']]]);
    expect([lookup.gone.size, lookup.unknown.size, lookup.notIn.has('Projects')]).toEqual([0, 0, false]);
  });

  // Breaks: mail that is gone from the server stays here as a ghost for good.
  it('says gone when every folder was read and the search is known to work', async () => {
    const lookup = await findMessages(client(), [A], folders('INBOX', 'Archive', 'Projects'), vi.fn());
    expect([lookup.gone.size, lookup.unknown.size]).toEqual([1, 0]);
  });

  // Breaks: an account whose mailboxes answer "empty" (a restore is running) loses its mail here, one action at a time.
  it('never says gone for an account that shows no mail at all', async () => {
    server.expungeOnServer('INBOX', 1);
    const lookup = await findMessages(client(), [A], folders('INBOX', 'Archive', 'Projects'), vi.fn());
    expect([lookup.gone.size, lookup.unknown.size]).toEqual([0, 1]);
  });

  // Breaks: only mail this app gave a made-up id is there to try the search on, and that is taken for a working search.
  it('does not take mail without a Message-ID as proof that the search works', async () => {
    server.expungeOnServer('INBOX', 1);
    server.addMessage('INBOX', { messageId: '<missing-0a1b@sarvinbox.local>' });
    expect((await findMessages(client(), [A], folders('INBOX'), vi.fn())).gone.size).toBe(0);
  });

  // Breaks: one folder the server refuses to open removes mail that is in it; or, the reverse, a mere container on the server keeps every ghost alive.
  it('counts an unreadable folder only when it was open before', async () => {
    server.addFolder('Closed');
    server.refuseToOpen('Closed');
    const [known, container] = [{ path: 'Closed', knownToOpen: true }, { path: 'Closed', knownToOpen: false }];
    expect((await findMessages(client(), [A], [...folders('INBOX'), known], vi.fn())).unknown.size).toBe(1);
    expect((await findMessages(client(), [A], [...folders('INBOX'), container], vi.fn())).gone.size).toBe(1);
  });

  // Breaks: a folder another device deleted keeps every action on its mail failing for good: nothing is ever proven gone.
  it('takes a folder the server does not have for one that holds nothing', async () => {
    const lookup = await findMessages(client(), [A], folders('Deleted folder', 'INBOX'), vi.fn());
    expect([lookup.gone.size, lookup.unknown.size, lookup.notIn.get('Deleted folder')?.size]).toEqual([1, 0, 1]);
  });

  // Breaks: a connection that drops half way is taken for an answer.
  it('passes a lost connection on', async () => {
    vi.spyOn(server, 'search').mockRejectedValue(new Error('Connection not available'));
    await expect(findMessages(client(), [A], folders('INBOX'), vi.fn())).rejects.toThrow('Connection not available');
  });

  // Breaks: a server that asks for a pause has the action given up on, instead of sent a little later.
  it('passes a "not now" on, and takes a refusal for a folder that cannot be read', async () => {
    const search = vi.spyOn(server, 'search').mockRejectedValue(new Error('Request is throttled. try again later'));
    await expect(findMessages(client(), [A], folders('INBOX'), vi.fn())).rejects.toThrow('throttled');
    search.mockRejectedValue(new Error('NO not allowed'));
    expect((await findMessages(client(), [A], folders('INBOX'), vi.fn())).unknown.size).toBe(1);
  });

  // Breaks: a change the server refused where the mail was found is reported as "could not be found".
  it('passes on what the action itself runs into, as it is', async () => {
    server.addMessage('Archive', { messageId: A });
    const refusal = new Error('NO read-only');
    await expect(findMessages(client(), [A], folders('INBOX', 'Archive'), async () => { throw refusal; })).rejects.toBe(refusal);
  });

  // Breaks: mail in a folder the phone has just made is taken for gone and removed here.
  it('looks in the folders the server lists for what is in none of the known ones', async () => {
    const uid = server.addMessage('Projects', { messageId: A });
    const select = vi.spyOn(server, 'selectFolder');
    const list = vi.fn(async () => ({ paths: ['Archive', 'Projects', 'INBOX'], all: true }));
    const onFound = vi.fn(async () => {});
    const lookup = await findMessages(client(), [A], folders('INBOX', 'Archive'), onFound, list);
    expect(onFound.mock.calls[0].slice(0, 2)).toEqual(['Projects', new Map([['a@lookup.test', [uid]]])]);
    expect(select.mock.calls.map(([path]) => path)).toEqual(['INBOX', 'Archive', 'Projects']); // none twice
    expect(lookup.gone.size + lookup.unknown.size).toBe(0);

    // Found without it, the server is not asked for its folders.
    await findMessages(client(), [A], folders('Projects'), onFound, list);
    expect(list).toHaveBeenCalledTimes(1);
  });

  // Breaks: mail in a folder that was refused, or that the server does not show, is taken for gone.
  it('says gone only when the server\'s own list says that all was read', async () => {
    const select = server.selectFolder.bind(server);
    vi.spyOn(server, 'selectFolder').mockImplementation(async (path) => { if (path === 'Archive') throw new Error('NO not permitted'); return select(path); });
    const known = [...folders('INBOX'), { path: 'Archive', knownToOpen: false }];
    const ask = async (paths: string[], all = true) => (await findMessages(client(), [A], known, vi.fn(), async () => ({ paths, all }))).gone.size;
    expect(await ask(['INBOX'])).toBe(1); // not one that opens: a container
    expect(await ask(['INBOX', 'Archive'])).toBe(0);
    expect(await ask(['INBOX'], false)).toBe(0);
  });

  // Breaks: a cleared Inbox of hundreds of messages costs a search for each in every folder.
  it('lists a folder once instead of searching for many messages', async () => {
    const ids = many(30);
    for (const messageId of ids) server.addMessage('Archive', { messageId });
    let count = 0;
    const lookup = await findMessages(client(), ids, folders('INBOX', 'Archive'), async (_path, found) => { count += found.size; });
    expect(count).toBe(30);
    expect(lookup.gone.size + lookup.unknown.size).toBe(0);
    expect(server.callCount('search')).toBe(0);
  });

  const many = (count: number) => Array.from({ length: count }, (_, i) => `<m${i}@lookup.test>`);
  /** `path` counts as too large to list: only a search can answer for it. */
  const tooLargeToList = (path: string) => {
    const state = server.getCurrentMailboxState.bind(server);
    vi.spyOn(server, 'getCurrentMailboxState').mockImplementation(() => (
      server.getCurrentFolder() === path ? { ...state(), exists: 5_001 } as never : state()));
  };

  // Breaks: a server whose search never finds anything has all the mail of a large
  // folder declared gone, and it is deleted here, because a small folder before it was listed.
  it('does not take the listing of one folder as proof that the search of another works', async () => {
    const ids = many(21);
    server.addMessage('Archive', { messageId: '<old@lookup.test>' });
    for (const messageId of ids) server.addMessage('Archive', { messageId });
    tooLargeToList('Archive');
    const search = vi.spyOn(server, 'search').mockResolvedValue([]);
    const blind = await findMessages(client(), ids, folders('INBOX', 'Archive'), vi.fn());
    expect([blind.gone.size, blind.unknown.size]).toEqual([0, 21]);

    // A search that does find what is there is believed when it finds nothing of these.
    search.mockRestore();
    for (const uid of server.uidsIn('Archive').slice(1)) server.expungeOnServer('Archive', uid);
    const seeing = await findMessages(client(), ids, folders('INBOX', 'Archive'), vi.fn());
    expect([seeing.gone.size, seeing.unknown.size]).toEqual([21, 0]);
  });

  // Breaks: a cleared folder's ghosts stay here for good, because nothing had to be searched.
  it('says gone from listings alone, and of an account with no mail nothing', async () => {
    const ids = many(21);
    expect((await findMessages(client(), ids, folders('INBOX', 'Archive'), vi.fn())).gone.size).toBe(21);
    expect(server.callCount('search')).toBe(0);
    server.expungeOnServer('INBOX', 1);
    expect((await findMessages(client(), ids, folders('INBOX', 'Archive'), vi.fn())).unknown.size).toBe(21);
  });

  // Breaks: with many messages selected, one of two mails with the same id is acted on without the user knowing which.
  it('hands over every message that carries the id, however many are looked for', async () => {
    const ids = many(21);
    const [first] = ids.map((messageId) => server.addMessage('Archive', { messageId }));
    const second = server.addMessage('Archive', { messageId: ids[0] });
    const onFound = vi.fn(async () => {});
    await findMessages(client(), ids, folders('Archive'), onFound);
    expect(server.callCount('fetchMessageIdToUidsMap')).toBe(1);
    expect((onFound.mock.calls[0] as unknown as [string, Map<string, number[]>])[1].get('m0@lookup.test')).toEqual([first, second]);
  });

  // Breaks: one action keeps the connection busy with thousands of searches.
  it('gives up after a fixed number of searches and says so', async () => {
    const ids = many(21);
    vi.spyOn(server, 'getCurrentMailboxState').mockImplementation(() => ({ path: 'INBOX', exists: 90_000 }) as never);
    const boxes = Array.from({ length: 60 }, (_, i) => `Box${i}`);
    for (const path of boxes) server.addFolder(path);
    const lookup = await findMessages(client(), ids, folders('INBOX', ...boxes), vi.fn());
    expect(lookup.unknown.size).toBe(21);
    expect(server.callCount('search')).toBeLessThanOrEqual(1_001);
  });

  // Breaks: the folder that is already open is searched as it was before the other device's change.
  it('has the server bring an already open folder up to date first', async () => {
    const noop = vi.fn(async () => true);
    (server as unknown as { noop: unknown }).noop = noop;
    await server.selectFolder('INBOX');
    await findMessages(client(), [A], folders('INBOX', 'Archive'), vi.fn());
    expect(noop).toHaveBeenCalledTimes(1);
  });
});

describe('leaveOutOtherMail', () => {
  const holding = (rows: Array<{ uid: number; messageId: string }>, uidValidity: number | null = 1) => ({
    getFolderByPath: async (path: string) => (path === 'Nowhere' ? null : { id: `f-${path}`, uidValidity }) as never,
    getRowIdentities: vi.fn(async () => rows.map((row) => ({ id: `row-${row.uid}`, folderId: 'f-INBOX', ...row }))),
  });
  const found = () => new Map([['a@lookup.test', [4, 7]], ['b@lookup.test', [9]]]);

  // Breaks: deleting a mail that is gone deletes another one that carries the same Message-ID, unseen.
  it('drops the numbers of mail that is stored as another one', async () => {
    const storage = holding([{ uid: 4, messageId: '<missing-0a@sarvinbox.local>' }, { uid: 7, messageId: A }, { uid: 9, messageId: '<missing-0b@sarvinbox.local>' }]);
    expect([...await leaveOutOtherMail(client(), storage, 'INBOX', found())]).toEqual([['a@lookup.test', [7]]]);
  });

  // Breaks: after the server numbered a folder anew no mail is found in it, because old numbers are compared with new ones.
  it('says nothing about a folder that was numbered anew, is not known here, or of a storage that cannot tell', async () => {
    await server.selectFolder('INBOX');
    const rows = [{ uid: 4, messageId: '<missing-0a@sarvinbox.local>' }];
    vi.spyOn(server as unknown as IIMAPClient, 'getCurrentMailboxState' as never).mockReturnValue({ uidValidity: 2 } as never);
    expect(await leaveOutOtherMail(client(), holding(rows), 'INBOX', found())).toEqual(found());
    expect(await leaveOutOtherMail(client(), holding(rows), 'Nowhere', found())).toEqual(found());
    expect(await leaveOutOtherMail(client(), { getFolderByPath: vi.fn() }, 'INBOX', found())).toEqual(found());
    expect((await leaveOutOtherMail(client(), holding(rows, 2), 'INBOX', found())).get('a@lookup.test')).toEqual([7]);
  });

  // Breaks: the search ends at another mail with this Message-ID, and the one that was meant is not looked for any further.
  it('makes a look-up go on to the next folder', async () => {
    const twin = server.addMessage('INBOX', { messageId: A });
    const uid = server.addMessage('Projects', { messageId: A });
    const storage = holding([{ uid: twin, messageId: '<missing-0a@sarvinbox.local>' }]);
    const onFound = vi.fn();
    storage.getRowIdentities.mockImplementation(async (query?: unknown) => ((query as { folderId: string }).folderId === 'f-INBOX' ? [{ id: 'twin', folderId: 'f-INBOX', uid: twin, messageId: '<missing-0a@sarvinbox.local>' }] : []));
    await findMessages(client(), [A], folders('INBOX', 'Projects'), onFound, undefined, storage);
    expect(onFound.mock.calls.map(([path, hits]) => [path, [...hits.values()]])).toEqual([['Projects', [[uid]]]]);
  });
});

describe('mail stored under an id of its own, because another one has its Message-ID', () => {
  const idOf = async (path: string, uid: number) => ownMailId((await withFolderSelected(client(), path, () => server.fetchMessage(uid)))!);
  /** What is stored here, and under which number (null: a move of it waits). */
  const storing = (rows: Array<{ uid: number | null; messageId: string; folder?: string }>) => ({
    getFolderByPath: async (path: string) => ({ id: `f-${path}`, uidValidity: 1 }) as never,
    getRowIdentities: vi.fn(async (query: { messageIds?: string[]; folderId?: string; uids?: number[] }) => rows
      .map((row) => ({ id: row.messageId, folderId: `f-${row.folder ?? 'INBOX'}`, uid: row.uid, messageId: row.messageId }))
      .filter((row) => (query.messageIds ? query.messageIds.includes(row.messageId) : row.folderId === query.folderId && query.uids!.includes(row.uid!)))) as never,
  });
  const look = async (ids: string[], storage: ReturnType<typeof storing>, ...paths: string[]) => {
    const onFound = vi.fn();
    const lookup = await findMessages(client(), ids, folders(...paths), onFound, undefined, storage);
    return { found: onFound.mock.calls.map(([path, hits]) => [path, [...hits]]), gone: [...lookup.gone], unknown: [...lookup.unknown] };
  };
  const twins = async () => {
    const uids = [server.addMessage('Archive', { messageId: A, subject: 'FIRST' }), server.addMessage('Archive', { messageId: A, subject: 'SECOND' })];
    const second = await idOf('Archive', uids[1]);
    return { uids, second, key: second.replace(/[<>]/g, '').toLowerCase() };
  };

  // Breaks: an action on the second of two such mails fails as "not found" when it was moved elsewhere, or reaches the first one.
  it('is found where it is, each of the two by itself, also without a number here', async () => {
    const { uids, second, key } = await twins();
    const storage = storing([{ uid: null, messageId: A }, { uid: null, messageId: second }]);
    expect((await look([A, second], storage, 'INBOX', 'Archive')).found).toEqual([['Archive', [['a@lookup.test', [uids[0]]], [key, [uids[1]]]]]]);
    await server.selectFolder('Archive');
    expect([...await uidsByStoredId(client(), storage, 'Archive', [A, second])]).toEqual([['a@lookup.test', [uids[0]]], [key, [uids[1]]]]);
  });

  // Breaks: the same in a large offline batch, where the folder is listed and not searched: a list does not say which mail is which.
  it('is found in a folder that is listed', async () => {
    const { uids, second, key } = await twins();
    const many = Array.from({ length: 25 }, (_, i) => `<many-${i}@lookup.test>`);
    for (const messageId of many) server.addMessage('Archive', { messageId });
    const search = vi.spyOn(server, 'search');
    const { found, gone, unknown } = await look([A, second, ...many], storing([{ uid: null, messageId: A }, { uid: null, messageId: second }]), 'INBOX', 'Archive');
    expect(new Map(found[0][1] as Array<[string, number[]]>).size).toBe(27);
    expect((found[0][1] as Array<[string, number[]]>).filter(([one]) => [key, 'a@lookup.test'].includes(one)).sort()).toEqual([['a@lookup.test', [uids[0]]], [key, [uids[1]]]].sort());
    expect([gone, unknown, search.mock.calls.length]).toEqual([[], [], 0]);
  });

  // Breaks: the first of two mails is gone from the server, and an action on it lands on the second, whose own move still waits.
  it('is not taken for the other one while its row has no number', async () => {
    const uid = server.addMessage('Archive', { messageId: A, subject: 'SECOND' });
    const second = await idOf('Archive', uid);
    expect(await look([A], storing([{ uid: null, messageId: second }]), 'INBOX', 'Archive')).toEqual({ found: [], gone: ['a@lookup.test'], unknown: [] });
  });

  // Breaks: the mail is taken for deleted, and its row removed here, although the server has it with another arrival time; or it is never said gone.
  it('is gone only when every mail with its Message-ID is known to be another one', async () => {
    const { uids, second, key } = await twins();
    const [, mail] = await Promise.all(uids.map((uid) => idOf('Archive', uid)));
    expect(mail).toBe(second);
    await server.selectFolder('Archive');
    server.expungeOnServer('Archive', uids[1]);
    const firstStored = [{ uid: uids[0], messageId: A, folder: 'Archive' }, { uid: null, messageId: second }];
    expect(await look([second], storing(firstStored), 'INBOX', 'Archive')).toEqual({ found: [], gone: [key], unknown: [] });
    server.addMessage('Archive', { messageId: A, subject: 'SECOND', date: new Date(0) });
    expect(await look([second], storing(firstStored), 'INBOX', 'Archive')).toEqual({ found: [], gone: [], unknown: [key] });
  });
});

describe('messagesUnder', () => {
  // Breaks: after the server numbered a folder anew, the old number of a mail names a new one, which is taken for it.
  it('answers what is there, and nothing for numbers of an older count', async () => {
    const { uidValidity } = await server.getFolderStatus('INBOX');
    for (const known of [uidValidity, null]) expect((await messagesUnder(client(), { path: 'INBOX', uidValidity: known })([1])).map((message) => message.uid)).toEqual([1]);
    expect(await messagesUnder(client(), { path: 'INBOX', uidValidity: uidValidity + 1 })([1])).toEqual([]);
  });
});
