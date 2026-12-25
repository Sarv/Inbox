// Moves of many mails that something interrupts, end to end in main: the real
// IPC handlers, a real account database, the real durable queue and a fake
// server. The list showed every mail moved while only the first few had been
// noted for the server, and a line cut at the wrong moment left a mail twice.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  account: null as any,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => tmpdir() },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.account.storage,
  requireSyncEngine: () => h.account.engine(),
  getSyncEngine: () => h.account.engine(),
  getStorageFor: () => h.account.storage,
  getSyncEngineFor: () => h.account.engine(),
  getAllAccountRuntimes: () => [],
  getAccountIdForStorage: () => 'acct-a',
  getCurrentAccountId: () => 'acct-a',
  getMainWindow: () => null,
  sendToWindow: () => true,
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => null) }));
vi.mock('../../../../electron/services/reputation-service', () => ({ reportSenderVerdict: vi.fn() }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: vi.fn(async () => undefined) }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [{ id: 'acct-a' }],
  isRegisteredAccountId: (id: string) => id === 'acct-a',
  readOwnAddresses: () => new Set(['me@company.test']),
}));

import { ownMailId } from '../../../../../../packages/core/src/imap/mail-identity';
import { CHANGE_REFUSED_MESSAGE, registerEmailHandlers } from '../../../../electron/ipc/email-handlers';
import { setEmailLabel } from '../../../../electron/services/email-labels';
import { CHANGE_NOT_STORED_MESSAGE } from '../../../../electron/services/held-mail-change';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);

let dir: string;
let a: MailActionAccount;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'interrupted-moves-'));
  a = await openMailActionAccount(dir, 'a', [['Spam', '\\Junk'], ['Archive', '\\Archive'], ['Projects', null], ['Other', null]]);
  h.account = a;
  registerEmailHandlers();
});
afterEach(async () => {
  await a.close();
  rmSync(dir, { recursive: true, force: true });
});

const row = async (id: string) => (await a.storage.getEmail(id))!;
const folderId = async (path: string) => (await a.storage.getFolderByPath(path))!.id;
const receiveMany = async (count: number, path = 'INBOX') => {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await a.receive(path));
  return ids;
};
const messageIds = async (ids: string[]) => (await Promise.all(ids.map(row))).map((email) => email.messageId).sort();
const settled = async () => {
  expect(await a.storage.getPendingOperations()).toEqual([]);
  expect(await a.storage.getFailedOperations()).toEqual([]);
};

/** The app ends in the middle of the `nth` call of `method`: it and everything after it never happen. */
async function quitDuring(target: object, method: string, nth: number, act: () => Promise<unknown>): Promise<void> {
  const real = (target as any)[method].bind(target);
  let calls = 0;
  let reached!: () => void;
  const quit = new Promise<void>((resolve) => { reached = resolve; });
  const spy = vi.spyOn(target as any, method).mockImplementation((...args: unknown[]) => {
    calls += 1;
    if (calls < nth) return real(...args);
    reached();
    return new Promise(() => {});
  });
  void act();
  await quit;
  a.restart();
  spy.mockRestore();
}

/** Every message is once in `path` on the server and here, with the number it has there. */
async function expectAllIn(path: string, ids: string[]): Promise<void> {
  expect([...a.onServer(path)].sort()).toEqual(await messageIds(ids));
  const filed = await folderId(path);
  const rows = await Promise.all(ids.map(row));
  expect(new Set(rows.map((email) => email.folderId))).toEqual(new Set([filed]));
  expect(rows.every((email) => email.tags.includes(`|${path}|`) && !email.tags.includes('|INBOX|'))).toBe(true);
  expect(new Set(rows.map((email) => email.uid)).size).toBe(ids.length);
  expect(rows.map((email) => email.uid).sort((x, y) => x! - y!)).toEqual(a.server.uidsIn(path));
}

describe('the app is closed while many mails are moved', () => {
  // Breaks: 200 mails leave the list, the app is closed a second later, and
  // after the start all but the first few are back in the Inbox without a word.
  it.each([
    ['before the first row is filed', 1],
    ['after the first of them', 2],
    ['half way', 101],
    ['at the last one', 200],
  ] as const)('all 200 arrive (%s)', async (_when, nth) => {
    const ids = await receiveMany(200);
    const stays = await a.receive('INBOX');
    await a.connect();
    await quitDuring(a.storage, 'updateEmail', nth, () => call('emails:bulkMoveToFolder', ids, 'f-projects'));
    expect(await a.storage.getPendingOperations()).toHaveLength(200);

    await a.connect();

    await expectAllIn('Projects', ids);
    expect(a.onServer('INBOX')).toEqual([(await row(stays)).messageId]);
    expect((await a.storage.getFolderByPath('INBOX'))!.totalCount).toBe(1);
    expect((await a.storage.getFolderByPath('Projects'))!.totalCount).toBe(200);
    await settled();
  }, 60_000);

  // Breaks: a move that was never noted leaves rows filed in a folder where the server has nothing.
  it('nothing has moved when the app ends before the move is noted', async () => {
    const ids = await receiveMany(5);
    await a.connect();
    await quitDuring(a.storage, 'savePendingOperationsBatch', 1, () => call('emails:bulkMoveToFolder', ids, 'f-projects'));
    await a.connect();
    expect(await Promise.all(ids.map(a.folderOf))).toEqual(ids.map(() => 'INBOX'));
    expect(a.onServer('INBOX')).toHaveLength(5);
    await settled();
  });

  // Breaks: the server had moved the mail, the app never heard so, and the next start fails the move or doubles the mail.
  it('is done once when only the server\'s answer was missed', async () => {
    const ids = await receiveMany(12);
    await a.connect();
    await quitDuring(a.storage, 'deletePendingOperationsBatch', 1, () => call('emails:bulkMoveToFolder', ids, 'f-projects'));
    expect(a.onServer('Projects')).toHaveLength(12);
    await a.connect();
    await expectAllIn('Projects', ids);
    await settled();
  });

  // Breaks: the same for the other ways to move many mails at once.
  it.each([['archive', 'Archive'], ['spam', 'Spam'], ['delete', 'Trash']])('also with the bulk action %s', async (action, path) => {
    const ids = await receiveMany(10);
    await a.connect();
    await quitDuring(a.storage, 'updateEmail', 4, () => call('emails:bulkAction', ids, action));
    await a.connect();
    await expectAllIn(path, ids);
    await settled();
  });

  // Breaks: mail of several folders goes in one step here, and the mail of the second folder is lost to the move.
  it('takes the mail of each folder as one change', async () => {
    const [fromInbox, fromOther] = [await receiveMany(4), await receiveMany(3, 'Other')];
    await a.connect();
    // Its first folder is done; the app ends while the second is filed.
    await quitDuring(a.storage, 'updateEmail', 10, () => call('emails:bulkMoveToFolder', [...fromInbox, ...fromOther], 'f-projects'));
    await a.connect();
    expect([...a.onServer('Projects')].sort()).toEqual(await messageIds([...fromInbox, ...fromOther]));
    expect(a.onServer('Other')).toEqual([]);
    await settled();
  });

  // Breaks: a selection from several folders leaves the list, the app is closed while
  // the server still works on the first folder, and the mail of the others was never
  // moved: it is back after the start without a word.
  it.each([
    ['moved', 'Projects', (ids: string[]) => call('emails:bulkMoveToFolder', ids, 'f-projects')],
    ['archived', 'Archive', (ids: string[]) => call('emails:bulkAction', ids, 'archive')],
    ['reported', 'Spam', (ids: string[]) => call('emails:bulkAction', ids, 'spam')],
    ['deleted', 'Trash', (ids: string[]) => call('emails:bulkAction', ids, 'delete')],
  ] as const)('the mail of every folder is %s when the server was still busy with the first', async (_what, path, act) => {
    const ids = [...await receiveMany(3), ...await receiveMany(2, 'Other')];
    await a.connect();
    const busy = vi.spyOn(a.server, 'moveMessages').mockImplementation(() => new Promise(() => {}));
    const inFolder = vi.spyOn(a.server, 'withFolder').mockImplementation(async (folder, run) => { await a.server.selectFolder(folder); return run(); });
    void act(ids);
    await vi.waitFor(async () => expect(await Promise.all(ids.map(a.folderOf))).toEqual(ids.map(() => path)));
    a.restart();
    busy.mockRestore();
    inFolder.mockRestore();
    await a.connect();
    expect([...a.onServer(path)].sort()).toEqual(await messageIds(ids));
    expect(a.onServer('Other')).toEqual([]);
    await settled();
  });

  // Breaks: the same for stars and read marks of a selection from several folders.
  it('stars the mail of every folder when the server was still busy with the first', async () => {
    const ids = [...await receiveMany(2), ...await receiveMany(2, 'Other')];
    await a.connect();
    const busy = vi.spyOn(a.server, 'addFlags').mockImplementation(() => new Promise(() => {}));
    const inFolder = vi.spyOn(a.server, 'withFolder').mockImplementation(async (folder, run) => { await a.server.selectFolder(folder); return run(); });
    void call('emails:bulkAction', ids, 'star');
    await vi.waitFor(async () => expect((await Promise.all(ids.map(row))).every((email) => email.tags.includes('|starred|'))).toBe(true));
    a.restart();
    busy.mockRestore();
    inFolder.mockRestore();
    await a.connect();
    for (const path of ['INBOX', 'Other']) {
      for (const uid of a.server.uidsIn(path)) expect(a.server.flagsOf(path, uid)).toContain('\\Flagged');
    }
    await settled();
  });

  // Breaks: a copy that was interrupted is made for some of the mails only, or twice.
  it('copies each mail once, and leaves it where it was', async () => {
    const ids = await receiveMany(8);
    await a.connect();
    await quitDuring(a.storage, 'updateEmail', 3, () => call('emails:bulkCopyToFolder', ids, 'f-projects'));
    await a.connect();
    expect([...a.onServer('Projects')].sort()).toEqual(await messageIds(ids));
    expect(a.onServer('INBOX')).toHaveLength(8);
    expect(await Promise.all(ids.map(a.folderOf))).toEqual(ids.map(() => 'INBOX'));
    await settled();
  });

  // Breaks: moved offline and the app closed: the mails come back at the next start.
  it('sends a move made offline at the next start', async () => {
    const ids = await receiveMany(30);
    expect(await call('emails:bulkMoveToFolder', ids, 'f-projects')).toMatchObject({ success: true, data: { processedIds: ids, failedIds: [] } });
    a.restart();
    await a.connect();
    await expectAllIn('Projects', ids);
    await settled();
  });

  // Breaks: a mail moved on by the user before the first move went out is put back where that one wanted it.
  it('does not re-file a mail the user has moved again since', async () => {
    const [id] = await receiveMany(1);
    await quitDuring(a.storage, 'updateEmail', 1, () => call('emails:bulkMoveToFolder', [id], 'f-projects'));
    await a.storage.updateEmail(id, { folderId: await folderId('Other'), tags: '|Other|', uid: null as never });
    await a.connect();
    expect(await a.folderOf(id)).toBe('Other');
  });
});

describe('a move of many mails that is not made', () => {
  // Breaks: a disk that is full moves the mails here only.
  it('changes nothing when it cannot be noted', async () => {
    const ids = await receiveMany(3);
    vi.spyOn(a.storage, 'savePendingOperationsBatch').mockRejectedValueOnce(new Error('disk full'));
    expect(await call('emails:bulkMoveToFolder', ids, 'f-projects')).toMatchObject({ success: false, data: { processedIds: [], failedIds: ids } });
    expect(await Promise.all(ids.map(a.folderOf))).toEqual(ids.map(() => 'INBOX'));
  });

  // Breaks: a row that could not be written leaves half of the mails in the new
  // folder, and the server is told to move all of them.
  it('puts every row back and tells the server nothing when a row cannot be written', async () => {
    const ids = await receiveMany(4);
    const before = await Promise.all(ids.map(row));
    await a.connect();
    const real = a.storage.updateEmail.bind(a.storage);
    let calls = 0;
    vi.spyOn(a.storage, 'updateEmail').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 3) throw new Error('database is locked');
      return real(...args);
    });
    expect(await call('emails:bulkMoveToFolder', ids, 'f-projects')).toMatchObject({ success: false, data: { failedIds: ids } });
    const after = await Promise.all(ids.map(row));
    expect(after.map(({ folderId: f, tags, uid }) => ({ f, tags, uid }))).toEqual(before.map(({ folderId: f, tags, uid }) => ({ f, tags, uid })));
    expect(a.server.callCount('moveMessages')).toBe(0);
    await settled();
  });

  // Breaks: the user is told that a change did not work, the mail is put back,
  // and "Retry all" in the Outbox makes the change days later (LT-058).
  it.each([
    ['emails:bulkMoveToFolder', ['f-projects'], 'moveMessages'],
    ['emails:bulkCopyToFolder', ['f-projects'], 'copyMessages'],
    ['emails:bulkAction', ['archive'], 'moveMessages'],
    ['emails:bulkAction', ['star'], 'addFlags'],
    ['emails:bulkAction', ['markRead'], 'addFlags'],
  ] as const)('is taken back whole when the server refuses it: %s %s', async (channel, args, command) => {
    const ids = await receiveMany(3);
    const before = await Promise.all(ids.map(row));
    await a.connect();
    const spy = vi.spyOn(a.server, command).mockRejectedValue(new Error('NO [NOPERM] not permitted'));

    const answer = await call(channel, ids, ...args);

    expect(answer.success).toBe(false);
    expect([...answer.data.failedIds].sort()).toEqual([...ids].sort());
    const after = await Promise.all(ids.map(row));
    expect(after.map(({ folderId: f, tags, uid }) => ({ f, tags, uid }))).toEqual(before.map(({ folderId: f, tags, uid }) => ({ f, tags, uid })));
    await settled();
    spy.mockRestore();
    await a.engine().operationQueue.retryFailed();
    await a.engine().operationQueue.processQueue();
    expect(a.onServer('INBOX')).toHaveLength(3);
    expect(a.server.flagsOf('INBOX', before[0].uid!)).toEqual([]);
  });

  // Breaks: "the change did not work" without a reason, where the server gave one.
  it('says that it was the mail server', async () => {
    const ids = await receiveMany(2);
    await a.connect();
    vi.spyOn(a.server, 'moveMessages').mockRejectedValue(new Error('NO [NOPERM] not permitted'));
    expect(await call('emails:bulkMoveToFolder', ids, 'f-projects')).toMatchObject({ success: false, error: CHANGE_REFUSED_MESSAGE });
  });

  // Breaks: "Delete forever" is refused by the server, and the mail is gone here only, or the reason is not said.
  it('keeps mail in Trash that the server would not delete forever', async () => {
    const ids = await receiveMany(2, 'Trash');
    await a.connect();
    vi.spyOn(a.server, 'addFlags').mockRejectedValue(new Error('NO [NOPERM] not permitted'));
    const answer = await call('emails:bulkAction', ids, 'delete', undefined, true);
    expect(answer).toMatchObject({ success: false, error: CHANGE_REFUSED_MESSAGE });
    expect(await Promise.all(ids.map(a.folderOf))).toEqual(['Trash', 'Trash']);
    expect(a.onServer('Trash')).toHaveLength(2);
    await settled();
  });

  // Breaks: an account that is only just being opened shows the mail as moved, and no server is ever told.
  it.each([
    ['emails:archive', []], ['emails:moveToFolder', ['f-projects']], ['emails:copyToFolder', ['f-projects']],
  ] as const)('changes nothing while the account has no queue: %s', async (channel, args) => {
    const [id] = await receiveMany(1);
    const before = await row(id);
    h.account = { ...a, engine: () => null };
    expect(await call(channel, id, ...args)).toMatchObject({ success: false, error: CHANGE_NOT_STORED_MESSAGE });
    expect(await row(id)).toEqual(before);
  });

  // Breaks: a mail the server cannot be asked about (no number, no Message-ID) cannot be put away at all.
  it('moves a mail that is known here only on this computer', async () => {
    const place = { folderId: await folderId('INBOX'), tags: '|INBOX|', uid: null as never };
    await a.account.add('t-1', { id: 'one', messageId: '<missing-1>', ...place });
    await a.account.add('t-2', { id: 'two', messageId: '<missing-2>', ...place });
    await a.connect();
    expect(await call('emails:archive', 'one')).toMatchObject({ success: true });
    expect(await call('emails:bulkAction', ['two'], 'archive')).toMatchObject({ success: true, data: { processedIds: ['two'], queuedIds: [] } });
    expect(await Promise.all(['one', 'two'].map(a.folderOf))).toEqual(['Archive', 'Archive']);
    await settled();
  });
});

/** The next `command` waits, and then does what `end` is told: refuse, or work as ever. */
function slowServer(command: 'moveMessages' | 'copyMessages' | 'addFlags' | 'removeFlags') {
  const real = (a.server as any)[command].bind(a.server);
  let end!: (how: 'refused' | 'done') => void;
  const decided = new Promise<'refused' | 'done'>((resolve) => { end = resolve; });
  const spy = vi.spyOn(a.server, command).mockImplementation(async (...args: any[]) => {
    if (await decided === 'refused') throw new Error('NO [NOPERM] not permitted');
    return real(...args);
  });
  return { end, isAsked: () => vi.waitFor(() => expect(spy).toHaveBeenCalled()) };
}

// The answer to a change of several mails comes when the server has followed. By
// then the user has gone on working.
describe('while the server is slow', () => {
  const total = async (path: string) => (await a.storage.getFolderByPath(path))!.totalCount;
  /** The call as the window makes it: what is sent to it meanwhile, and the answer. */
  const ask = (channel: string, ...args: unknown[]) => {
    const send = vi.fn();
    const answer = h.handlers.get(channel)!({ sender: { send } }, ...args) as Promise<any>;
    let isAnswered = false;
    void answer.then(() => { isAnswered = true; });
    return { send, answer, isAnswered: () => isAnswered };
  };

  // THE regression: the window heard nothing until the server was through, and
  // showed an empty page where more mail was waiting.
  it.each([
    ['emails:bulkMoveToFolder', 'move', 'moveMessages', 0], ['emails:bulkCopyToFolder', 'copy', 'copyMessages', 3],
  ] as const)('tells the window once that the mail of all folders stands in the new one: %s', async (channel, action, command, left) => {
    const ids = [...await receiveMany(3), ...await receiveMany(2, 'Other')];
    await a.connect();
    const server = slowServer(command);
    const { send, answer, isAnswered } = ask(channel, ids, 'f-projects', 'acct-a', 'request-1');
    let counted: unknown;
    send.mockImplementation(() => { counted = Promise.all([total('INBOX'), total('Projects')]); });

    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const [name, progress] = send.mock.calls[0];
    expect(name).toBe('emails:bulkActionProgress');
    expect(progress).toMatchObject({ requestId: 'request-1', action, accountId: 'acct-a' });
    expect([...progress.emailIds].sort()).toEqual([...ids].sort());
    expect(await counted).toEqual([left, 5]); // the numbers beside the folders are right by then
    expect(isAnswered()).toBe(false);

    server.end('done');
    expect(await answer).toMatchObject({ success: true, data: { failedIds: [] } });
    expect(send).toHaveBeenCalledOnce();
    expect([await total('INBOX'), await total('Projects')]).toEqual([left, 5]);
    expect(a.onServer('Projects')).toHaveLength(5);
  });

  // Breaks: archiving or reporting a whole page leaves it empty until the server is through.
  it.each(['archive', 'spam', 'delete'])('tells the window that the mail is filed: bulk action %s', async (action) => {
    const ids = await receiveMany(2);
    await a.connect();
    const server = slowServer('moveMessages');
    const { send, answer, isAnswered } = ask('emails:bulkAction', ids, action, undefined, false, 'request-1');
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith('emails:bulkActionProgress', { requestId: 'request-1', action, accountId: undefined, emailIds: ids }));
    expect(isAnswered()).toBe(false);
    server.end('done');
    expect((await answer).success).toBe(true);
  });

  // Breaks: a move is answered as failed because the window was closed, or a
  // caller that did not ask is sent something.
  it('moves the mail all the same when nobody listens', async () => {
    const [first, second, third, fourth] = await receiveMany(4);
    await a.connect();
    const closed = { sender: { send: vi.fn(() => { throw new Error('Object has been destroyed'); }) } };
    expect(await h.handlers.get('emails:bulkMoveToFolder')!(closed, [first, second], 'f-projects', undefined, 'request-1')).toMatchObject({ success: true });
    const { send, answer } = ask('emails:bulkMoveToFolder', [third, fourth], 'f-projects');
    expect(await answer).toMatchObject({ success: true });
    expect(send).not.toHaveBeenCalled();
    expect(a.onServer('Projects')).toHaveLength(4);
  });

  // Breaks: one folder's mail that could not be noted keeps the whole page empty until the server is through with the rest.
  it('tells of the mail that was filed when another folder\'s could not be', async () => {
    const [filed, other] = [await receiveMany(2), await receiveMany(2, 'Other')];
    await a.connect();
    const server = slowServer('moveMessages');
    const real = a.storage.savePendingOperationsBatch.bind(a.storage);
    vi.spyOn(a.storage, 'savePendingOperationsBatch').mockImplementation(async (ops) => {
      if (ops[0].folderPath === 'Other') throw new Error('disk full');
      return real(ops);
    });
    const { send, answer } = ask('emails:bulkMoveToFolder', [...filed, ...other], 'f-projects', undefined, 'request-1');
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith('emails:bulkActionProgress', expect.objectContaining({ emailIds: filed })));
    server.end('done');
    expect((await answer).data).toEqual({ processedIds: filed, failedIds: other });
    expect([await total('Other'), await total('Projects')]).toEqual([2, 2]);
  });

  /** What the user does to a mail while the server still works on it. */
  const meanwhile = async (id: string) => {
    await setEmailLabel(a.storage, id, 'Clients', true);
    expect(await call('emails:markStarred', id, true)).toMatchObject({ success: true });
  };

  // THE regression: the label was gone for good when the refusal came, and the
  // star until the next sync.
  it.each([
    ['emails:bulkCopyToFolder', ['f-projects'], 'copyMessages'],
    ['emails:bulkMoveToFolder', ['f-projects'], 'moveMessages'],
    ['emails:bulkAction', ['archive'], 'moveMessages'],
    ['emails:bulkAction', ['spam'], 'moveMessages'],
    ['emails:bulkAction', ['delete'], 'moveMessages'],
  ] as const)('a refusal takes back only its own change: %s %s', async (channel, args, command) => {
    const ids = await receiveMany(2);
    const [before, untouched] = await Promise.all(ids.map(row));
    await a.connect();
    const server = slowServer(command);
    const { answer } = ask(channel, ids, ...args);
    await server.isAsked();
    const busy = meanwhile(ids[0]);
    await vi.waitFor(async () => expect((await row(ids[0])).tags).toMatch(/\|Clients\|.*starred|starred.*\|Clients\|/));
    server.end('refused');
    expect((await answer).data.failedIds.sort()).toEqual([...ids].sort());
    await busy;

    const after = await row(ids[0]);
    expect(after).toMatchObject({ folderId: before.folderId, uid: before.uid, spamUserVerdict: before.spamUserVerdict });
    expect(after.tags.split('|').filter(Boolean).sort()).toEqual(['Clients', 'INBOX', 'starred']);
    expect(await row(ids[1])).toMatchObject({ folderId: untouched.folderId, uid: untouched.uid, tags: untouched.tags });
    // The numbers beside the folders come back with the mail.
    expect(await Promise.all(['INBOX', 'Projects', 'Archive', 'Spam', 'Trash'].map(total))).toEqual([2, 0, 0, 0, 0]);
  });

  // Breaks: the same for a refused star or read mark.
  it.each([
    ['star', 'addFlags', '|INBOX|', '|INBOX|Clients|'],
    ['unstar', 'removeFlags', '|INBOX|starred|', '|INBOX|Clients|starred|'],
    ['markRead', 'addFlags', '|INBOX|', '|INBOX|Clients|'],
    ['markUnread', 'removeFlags', '|INBOX|read|', '|INBOX|Clients|read|'],
  ] as const)('a refused mark is taken back alone: %s', async (action, command, tags, after) => {
    const ids = [await a.receive('INBOX', { tags }), await a.receive('INBOX', { tags })];
    await a.connect();
    const server = slowServer(command);
    const { answer } = ask('emails:bulkAction', ids, action);
    await server.isAsked();
    await setEmailLabel(a.storage, ids[0], 'Clients', true);
    server.end('refused');
    expect(await answer).toMatchObject({ success: false, error: CHANGE_REFUSED_MESSAGE, data: { failedIds: ids } });
    expect((await row(ids[0])).tags.split('|').sort()).toEqual(after.split('|').sort());
    expect((await row(ids[1])).tags).toBe(tags);
  });

  // Breaks: a mail the user has moved on since is pulled back to where the
  // refused move had found it, with a number it does not have there.
  it('leaves a mail alone that was moved on, or deleted here, since', async () => {
    const [movedOn, gone, stays] = await receiveMany(3);
    await a.connect();
    const server = slowServer('moveMessages');
    const { answer } = ask('emails:bulkMoveToFolder', [movedOn, gone, stays], 'f-projects');
    await server.isAsked();
    await a.storage.updateEmail(movedOn, { folderId: await folderId('Other'), tags: '|Other|', uid: null as never });
    await a.storage.deleteEmails([gone]);
    server.end('refused');
    expect((await answer).success).toBe(false);
    expect(await row(movedOn)).toMatchObject({ folderId: await folderId('Other'), tags: '|Other|', uid: null });
    expect(await a.storage.getEmail(gone)).toBeNull();
    expect(await a.folderOf(stays)).toBe('INBOX');
  });

  // Breaks: "Not spam" by the user, said while a report still waited, is forgotten when the report is refused.
  it('keeps a verdict given since', async () => {
    const [judged, stays] = await receiveMany(2);
    await a.connect();
    const server = slowServer('moveMessages');
    const { answer } = ask('emails:bulkAction', [judged, stays], 'spam');
    await server.isAsked();
    await a.storage.updateEmail(judged, { folderId: await folderId('INBOX'), tags: '|INBOX|', uid: null as never });
    await a.storage.setSpamUserVerdict(judged, 'ham');
    server.end('refused');
    await answer;
    expect((await row(judged)).spamUserVerdict).toBe('ham');
    expect((await row(stays)).spamUserVerdict ?? null).toBeNull();
  });
});

// A server without the MOVE command is sent a COPY and then a delete.
describe('the line is cut between the copy and the delete', () => {
  /** The server copies, marks the source as deleted or not, and the line is gone. */
  function cutAfter(step: 'copy' | 'mark'): void {
    vi.spyOn(a.server, 'moveMessages').mockImplementationOnce(async (uids, dest) => {
      await a.server.copyMessages(uids, dest);
      if (step === 'mark') await a.server.addFlags(uids, ['\\Deleted']);
      throw new Error('Connection not available');
    });
  }
  const goOn = async () => { await a.engine().operationQueue.processQueue(); };
  /** What a folder holds on the server: each mail's number, by its subject. */
  const bySubject = async (path: string) => new Map((await a.server.withFolder(path, () => a.server.fetchMessagesByUID(a.server.uidsIn(path))))
    .map((message) => [message.envelope.subject, message.uid]));

  // Breaks: archived over a bad line, the mail stands in the archive twice.
  it.each([
    ['copy', 'emails:bulkAction', 'archive', 'Archive'],
    ['mark', 'emails:bulkAction', 'archive', 'Archive'],
    ['copy', 'emails:bulkAction', 'delete', 'Trash'],
    ['copy', 'emails:bulkMoveToFolder', 'f-projects', 'Projects'],
  ] as const)('after the %s, %s %s: the mail is once in the folder', async (step, channel, arg, path) => {
    const ids = await receiveMany(3);
    await a.connect();
    cutAfter(step);
    await call(channel, ids, arg);
    expect(a.onServer(path)).toHaveLength(3); // the copies of the first try
    await goOn();
    await expectAllIn(path, ids);
    expect(a.onServer('INBOX')).toEqual([]);
    for (const uid of a.server.uidsIn(path)) expect(a.server.flagsOf(path, uid)).toEqual([]);
    await settled();
  });

  // Breaks: the same when the app is closed before the line is back.
  it('also when the app was closed in between', async () => {
    const [id] = await receiveMany(1);
    await a.connect();
    cutAfter('copy');
    await call('emails:bulkMoveToFolder', [id], 'f-projects');
    a.restart();
    await a.connect();
    await expectAllIn('Projects', [id]);
    expect(a.onServer('INBOX')).toEqual([]);
    await settled();
  });

  // Breaks: the app ends right after the server's copy, before it hears that the line is gone.
  it('also when the app ended before the server answered', async () => {
    const [id] = await receiveMany(1);
    await a.connect();
    const real = a.server.copyMessages.bind(a.server);
    let copied!: () => void;
    const isCopied = new Promise<void>((resolve) => { copied = resolve; });
    vi.spyOn(a.server, 'moveMessages').mockImplementationOnce(async (uids, dest) => {
      await real(uids, dest);
      copied();
      return new Promise(() => {});
    });
    // The connection that hangs dies with the app: its lock on the folder does not outlive it.
    const inFolder = vi.spyOn(a.server, 'withFolder').mockImplementation(async (path, act) => { await a.server.selectFolder(path); return act(); });
    void call('emails:moveToFolder', id, 'f-projects');
    await isCopied;
    a.restart();
    await a.connect();
    inFolder.mockRestore();
    await expectAllIn('Projects', [id]);
    expect(a.onServer('INBOX')).toEqual([]);
    await settled();
  });

  // Breaks: a copy the user keeps there is taken for the app's own, and the only
  // other one is deleted.
  it('does not take an older copy of the user for its own', async () => {
    const [id] = await receiveMany(1);
    const { messageId } = await row(id);
    const older = a.server.addMessage('Projects', { messageId });
    await a.connect();
    // This time the line goes before anything is copied.
    vi.spyOn(a.server, 'moveMessages').mockImplementationOnce(async () => { throw new Error('Connection not available'); });
    await call('emails:bulkMoveToFolder', [id], 'f-projects');
    await goOn();
    expect(a.onServer('Projects')).toEqual([messageId, messageId]);
    expect(a.server.uidsIn('Projects')).toContain(older);
    expect(a.onServer('INBOX')).toEqual([]);
    expect((await row(id)).uid).toBe(Math.max(...a.server.uidsIn('Projects')));
  });

  // Breaks: another mail with the same Message-ID arrives in the folder meanwhile, is
  // taken for the copy, and the only copy of the mail itself is deleted.
  it('does not take another mail with its Message-ID for its own copy', async () => {
    const [id] = await receiveMany(1);
    const { messageId, subject } = await row(id);
    await a.connect();
    vi.spyOn(a.server, 'moveMessages').mockImplementationOnce(async () => {
      a.server.addMessage('Projects', { messageId, subject: 'Somebody else wrote this', from: 'other@test.example' });
      throw new Error('Connection not available');
    });
    await call('emails:bulkMoveToFolder', [id], 'f-projects');
    await goOn();
    const there = await bySubject('Projects');
    expect([...there.keys()].sort()).toEqual([subject, 'Somebody else wrote this'].sort());
    expect(a.onServer('INBOX')).toEqual([]);
    expect(await row(id)).toMatchObject({ folderId: await folderId('Projects'), uid: there.get(subject!) });
    await settled();
  });

  // Breaks: a mail stored under an id of its own, because another one has its
  // Message-ID, stands in the folder twice, or the other one is moved for it.
  it('finishes the move of a mail whose Message-ID another mail has', async () => {
    const first = await a.receive('INBOX');
    const { messageId } = await row(first);
    const uid = a.server.addMessage('INBOX', { messageId, subject: 'The second one', from: 'other@test.example' });
    const own = ownMailId((await a.server.withFolder('INBOX', () => a.server.fetchMessage(uid)))!);
    await a.account.add('t-second', { id: 'second', messageId: own, uid, folderId: 'f-inbox', tags: '|INBOX|', subject: 'The second one', fromAddress: 'other@test.example' });
    await a.connect();
    cutAfter('copy');
    await call('emails:bulkMoveToFolder', ['second'], 'f-projects');
    await goOn();
    expect(a.onServer('Projects')).toHaveLength(1);
    expect([...(await bySubject('Projects')).keys()]).toEqual(['The second one']);
    expect(a.server.uidsIn('INBOX')).toEqual([(await row(first)).uid]);
    expect(await row('second')).toMatchObject({ messageId: own, uid: a.server.uidsIn('Projects')[0] });
    expect(await a.folderOf(first)).toBe('INBOX');
    await settled();
  });

  // Breaks: the folder is renamed in webmail before the line is back, what was noted
  // of it is lost, and the mail is copied there a second time.
  it.each([['while the app runs', false], ['and the app is started anew', true]])('finds its copy in a folder that was renamed since, %s', async (_when, isRestarted) => {
    const ids = await receiveMany(2);
    await a.connect();
    cutAfter('copy');
    await call('emails:bulkMoveToFolder', ids, 'f-projects');
    // As the server has it after a rename: the same mail under the same numbers.
    a.server.addFolder('Vorhaben', { uidValidity: 1 });
    for (const email of await Promise.all(ids.map(row))) a.server.addMessage('Vorhaben', { messageId: email.messageId, subject: email.subject!, from: email.fromAddress });
    await a.server.deleteMailbox('Projects');
    expect(await a.storage.renameFolder('f-projects', { path: 'Vorhaben', name: 'Vorhaben' })).toBe(true);
    a.engine().operationQueue.followFolderRename('Projects', 'Vorhaben');
    if (isRestarted) { a.restart(); await a.connect(); } else await goOn();
    await expectAllIn('Vorhaben', ids);
    expect(a.onServer('INBOX')).toEqual([]);
    await settled();
  });

  // Breaks: a folder numbered anew in between makes a stranger's number look like the copy.
  it('copies again when the folder was numbered anew since', async () => {
    const [id] = await receiveMany(1);
    const { messageId } = await row(id);
    await a.connect();
    vi.spyOn(a.server, 'moveMessages').mockImplementationOnce(async () => {
      a.server.addMessage('Projects', { messageId }); // the user's own, by another device
      a.server.bumpUidValidity('Projects');
      throw new Error('Connection not available');
    });
    await call('emails:bulkMoveToFolder', [id], 'f-projects');
    await goOn();
    expect(a.onServer('Projects')).toEqual([messageId, messageId]);
    expect(a.onServer('INBOX')).toEqual([]);
  });

  // Breaks: a server that will not say its next number gets no moves at all.
  it('still moves the mail when the server does not tell its next number', async () => {
    const [id] = await receiveMany(1);
    await a.connect();
    vi.spyOn(a.server, 'getFolderStatus').mockRejectedValue(new Error('NO STATUS not supported'));
    expect(await call('emails:bulkMoveToFolder', [id], 'f-projects')).toMatchObject({ success: true });
    await expectAllIn('Projects', [id]);
  });

  // Breaks: a copied mail is there twice after a dropped line.
  it('makes a copy once', async () => {
    const ids = await receiveMany(2);
    await a.connect();
    const real = a.server.copyMessages.bind(a.server);
    vi.spyOn(a.server, 'copyMessages').mockImplementationOnce(async (uids, dest) => {
      await real(uids, dest);
      throw new Error('Connection not available');
    });
    await call('emails:bulkCopyToFolder', ids, 'f-projects');
    await goOn();
    expect([...a.onServer('Projects')].sort()).toEqual(await messageIds(ids));
    expect(a.onServer('INBOX')).toHaveLength(2);
    await settled();
  });
});
