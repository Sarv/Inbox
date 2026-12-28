// Two different mails with one Message-ID, from the server to the actions of
// the user: the real sync, real account database, real queue and the real IPC
// handlers against a fake server. Deleting the mail that was shown used to put
// the other one, never seen, into Trash.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FolderSyncer, SyncEngine } from '@sarvinbox/core';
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
  getSyncEngineForStorage: () => h.account.engine(),
  getAllAccountRuntimes: () => [],
  getAccountIdForStorage: () => 'acct-a',
  getCurrentAccountId: () => 'acct-a',
  getMainWindow: () => null,
  sendToWindow: () => true,
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => null) }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: vi.fn(async () => undefined) }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [{ id: 'acct-a' }],
  isRegisteredAccountId: () => true,
  readOwnAddresses: () => new Set(['asha@acme.example']),
  resolveAccountIdentity: () => ({ email: 'asha@acme.example', name: '', aliases: [], sendAs: [] }),
}));

import { registerEmailHandlers, restoreEmailsFromTrash } from '../../../../electron/ipc/email-handlers';
import { changeAssistantMailLocation } from '../../../../electron/services/assistant-mail-moves';
import { pushFlagToServer } from '../../../../electron/services/flag-push';
import { STILL_MOVING_MESSAGE } from '../../../../electron/services/held-mail-change';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

const ID = '<same@broken.example>';
let dir: string;
let a: MailActionAccount;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'same-id-'));
  a = await openMailActionAccount(dir, 'a', [['Projects', null], ['Archive', '\\Archive'], ['Spam', '\\Junk']]);
  h.account = a;
  registerEmailHandlers();
});
afterEach(async () => {
  await a.close();
  rmSync(dir, { recursive: true, force: true });
});

const sync = async (path = 'INBOX') => {
  const result = await new FolderSyncer().syncFolder(a.server as never, { name: path, path, delimiter: '/', subscribed: true, selectable: true, children: [] } as never, a.storage as never, {});
  expect(result.success).toBe(true);
};
const deliver = (subject: string, minute: number, path = 'INBOX') =>
  a.server.addMessage(path, { messageId: ID, subject, from: 'robot@broken.example', date: new Date(Date.UTC(2026, 4, 1, 9, minute)) });
/** FIRST and SECOND, as the Inbox shows them: their row ids. */
const twins = async () => {
  deliver('FIRST', 0);
  await sync();
  deliver('SECOND', 1);
  await sync();
  return Promise.all([1, 2].map(async (uid) => (await a.storage.getEmailByFolderAndUid('f-inbox', uid))!.id));
};
const subjectsOn = async (path: string) => {
  await a.server.selectFolder(path);
  return (await a.server.fetchMessages('1:*')).map((message) => message.envelope.subject).sort();
};
const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };

describe('two mails with one Message-ID', () => {
  // Breaks: the database takes only one row per Message-ID, and the second mail is nowhere.
  it('are both in the database, also after a second look', async () => {
    await twins();
    await sync();
    const rows = await a.storage.getEmailsByFolder('f-inbox', { limit: 10, offset: 0 } as never);
    expect(rows.map((row) => row.subject).sort()).toEqual(['FIRST', 'SECOND']);
  });

  // Breaks: an action on the one that is shown reaches the other one on the server.
  it('are deleted, each by itself', async () => {
    const [first, second] = await twins();
    await a.connect();
    await a.engine().bulkMoveToTrash('INBOX', [1], [first]);
    expect([await subjectsOn('INBOX'), await subjectsOn('Trash')]).toEqual([['SECOND'], ['FIRST']]);
    await a.engine().markAsRead('INBOX', 2, true, second);
    expect(a.server.flagsOf('INBOX', 2)).toEqual(['\\Seen']);
  });

  // THE danger that is left with two rows: FIRST is gone from the Inbox, and what is found there by its id is SECOND.
  it('are never taken for each other when one was moved by another device', async () => {
    const [first] = await twins();
    await a.connect();
    a.server.expungeOnServer('INBOX', 1);
    deliver('FIRST', 0, 'Projects');
    await a.engine().bulkMoveToTrash('INBOX', [1], [first]);
    expect([await subjectsOn('INBOX'), await subjectsOn('Projects'), await subjectsOn('Trash')]).toEqual([['SECOND'], [], ['FIRST']]);
  });

  // Breaks: dragging one of them to a folder moves the other one there.
  it.each([[0, 'FIRST', 'SECOND'], [1, 'SECOND', 'FIRST']])('are moved to a folder, each by itself (%i)', async (which, moved, left) => {
    const ids = await twins();
    await a.connect();
    await call('emails:moveToFolder', ids[which], 'f-projects');
    await settle();
    expect([await subjectsOn('INBOX'), await subjectsOn('Projects')]).toEqual([[left], [moved]]);
  });

  // Breaks: a row with an old number moves the other mail, the only one the server finds by that id.
  it('are not moved for each other when the number here is out of date', async () => {
    const [first] = await twins();
    await a.connect();
    a.server.expungeOnServer('INBOX', 1);
    await call('emails:moveToFolder', first, 'f-projects');
    await settle();
    expect(await subjectsOn('INBOX')).toEqual(['SECOND']);
  });

  // Breaks: dragging a mail moves another one with its Message-ID, which came in on another device and is not known here yet.
  it('are not moved for each other when only one is known here', async () => {
    deliver('SECOND', 1);
    const uid = deliver('FIRST', 0);
    await a.account.add('thread-first', { id: 'first', messageId: ID, uid, folderId: 'f-inbox', tags: '|INBOX|', subject: 'FIRST' });
    await a.connect();
    await call('emails:moveToFolder', 'first', 'f-projects');
    await settle();
    expect([await subjectsOn('INBOX'), await subjectsOn('Projects')]).toEqual([['SECOND'], ['FIRST']]);
  });

  // Breaks: an action that has to go by the Message-ID (the number is not known here) lands on the other mail.
  it('are told apart by an action that knows no number', async () => {
    const [first] = await twins();
    await a.connect();
    a.server.expungeOnServer('INBOX', 1);
    deliver('FIRST', 0, 'Projects');
    await a.engine().bulkMoveToTrash('INBOX', [0], [first]);
    expect([await subjectsOn('INBOX'), await subjectsOn('Projects'), await subjectsOn('Trash')]).toEqual([['SECOND'], [], ['FIRST']]);
  });

  // Breaks: "Restore" takes out another mail, which was put into Trash on another device a moment ago.
  it('are restored by the number that is known here', async () => {
    deliver('SECOND', 1, 'Trash');
    deliver('FIRST', 0, 'Trash');
    await a.account.add('thread-first', { id: 'first', messageId: ID, uid: 2, folderId: 'f-trash', tags: '|Trash|', subject: 'FIRST' });
    await a.connect();
    expect((await restoreEmailsFromTrash(a.storage as never, a.engine() as never, ['first'])).restoredIds).toEqual(['first']);
    expect(await subjectsOn('INBOX')).toEqual(['FIRST']);
  });

  // Breaks: "Restore" takes the other one out of Trash.
  it('are taken out of Trash, each by itself', async () => {
    deliver('FIRST', 0, 'Trash');
    deliver('SECOND', 1, 'Trash');
    await sync('Trash');
    await a.connect();
    const second = (await a.storage.getEmailByFolderAndUid('f-trash', 2))!;
    const first = (await a.storage.getEmailByFolderAndUid('f-trash', 1))!;
    expect(await restoreEmailsFromTrash(a.storage as never, a.engine() as never, [first.id])).toEqual({ restoredIds: [first.id], failedIds: [] });
    expect([await subjectsOn('Trash'), await subjectsOn('INBOX')]).toEqual([['SECOND'], ['FIRST']]);
    expect(await restoreEmailsFromTrash(a.storage as never, a.engine() as never, [second.id])).toEqual({ restoredIds: [second.id], failedIds: [] });
    expect(await subjectsOn('INBOX')).toEqual(['FIRST', 'SECOND']);
  });

  // Breaks: the Inbox Agent files the other mail, whose number it looked up by the shared id.
  it('are told apart by the sync engine\u2019s own look-up', async () => {
    await twins();
    a.server.expungeOnServer('INBOX', 1);
    const engine = new SyncEngine(a.storage as never);
    vi.spyOn(engine, 'isConnected').mockReturnValue(true);
    (engine as unknown as { connectionManager: { _client: unknown } }).connectionManager._client = a.server;
    expect(await engine.fetchUidByMessageId('INBOX', ID)).toBeNull();
    const again = deliver('FIRST', 0);
    expect(await engine.fetchUidByMessageId('INBOX', ID)).toBe(again);
    vi.spyOn(a.server, 'search').mockRejectedValue(new Error('gone'));
    expect(await engine.fetchUidByMessageId('INBOX', ID)).toBeNull();
  });
});

// The second of two such mails is stored under an id of its own, and has no number
// here from the moment it is moved until the server has moved it too.
describe('the second mail with a Message-ID, while a move of it waits', () => {
  const inSpam = (id: string) => a.storage.getEmail(id).then((email) => email!.tags.includes('|spam|'));

  // Breaks: archived without a connection and then reported as spam, it stands in Spam here and in Archive on the server
  // for good, and the user is told that the report went through.
  it('is reported as spam, and the report reaches the server', async () => {
    const [, second] = await twins();
    expect(await call('emails:bulkAction', [second], 'archive')).toMatchObject({ success: true, data: { queuedIds: [second] } });
    expect(await a.folderOf(second)).toBe('Archive');
    expect(await call('emails:bulkAction', [second], 'spam')).toMatchObject({ success: true, data: { queuedIds: [second], failedIds: [] } });
    await a.connect();
    expect([await subjectsOn('INBOX'), await subjectsOn('Archive'), await subjectsOn('Spam')]).toEqual([['FIRST'], [], ['SECOND']]);
    expect([await a.folderOf(second), await inSpam(second), (await a.storage.getEmail(second))!.uid]).toEqual(['Spam', true, a.server.uidsIn('Spam')[0]]);
  });

  // Breaks: read marks and stars of such a mail stay on this computer, and the next sync takes them off again.
  it('gets its read mark and its star on the server', async () => {
    const [, second] = await twins();
    await call('emails:bulkAction', [second], 'archive');
    await call('emails:bulkAction', [second], 'markRead');
    await pushFlagToServer(a.storage, (await a.storage.getEmail(second))!, { tag: 'starred', value: true });
    await a.connect();
    expect(await subjectsOn('Archive')).toEqual(['SECOND']);
    expect([...a.server.flagsOf('Archive', a.server.uidsIn('Archive')[0])!].sort()).toEqual(['\\Flagged', '\\Seen']);
    expect(a.server.flagsOf('INBOX', 1)).toEqual([]);
  });

  // Breaks: a folder renamed in webmail meanwhile: both mails are there, and both archives fail as "could not be found".
  it('is archived out of a folder that has another name now, and the first one with it', async () => {
    const ids = await twins();
    a.server.addFolder('Work');
    await call('emails:bulkAction', ids, 'archive');
    await a.server.renameMailbox('INBOX', 'Work/Inbox'); // not known here yet
    a.server.addFolder('INBOX', { uidValidity: 5 });
    await a.connect();
    expect([await subjectsOn('Work/Inbox'), await subjectsOn('Archive')]).toEqual([[], ['FIRST', 'SECOND']]);
    expect(await a.storage.getFailedOperations()).toEqual([]);
    const numbers = new Map(await Promise.all(ids.map(async (id) => { const email = (await a.storage.getEmail(id))!; return [email.subject, email.uid] as const; })));
    await a.server.selectFolder('Archive');
    for (const message of await a.server.fetchMessages('1:*')) expect(numbers.get(message.envelope.subject)).toBe(message.uid);
  });

  // Breaks: "Restore" says it failed for a mail that is in Trash on the server.
  it('is taken out of Trash without a number here', async () => {
    const [, second] = await twins();
    await call('emails:bulkAction', [second], 'delete');
    await a.connect();
    await a.storage.updateEmail(second, { uid: null } as never);
    expect((await restoreEmailsFromTrash(a.storage as never, a.engine() as never, [second])).restoredIds).toEqual([second]);
    expect([await subjectsOn('INBOX'), await subjectsOn('Trash')]).toEqual([['FIRST', 'SECOND'], []]);
  });

  // Breaks: the Inbox Agent cannot move it, or moves the first one.
  it('is moved by the Inbox Agent without a number here', async () => {
    const [, second] = await twins();
    await a.connect();
    await a.storage.updateEmail(second, { uid: null } as never);
    const receipt = await changeAssistantMailLocation({ storage: a.storage as never, engine: a.engine() as never, assertCurrent: async () => {} }, [second], { folderId: 'f-projects' });
    expect(receipt).toMatchObject({ appliedIds: [second], failedIds: [] });
    expect([await subjectsOn('INBOX'), await subjectsOn('Projects')]).toEqual([['FIRST'], ['SECOND']]);
  });
});

describe('mail without a Message-ID, while a move of it waits', () => {
  // Breaks: nothing can find it after the first move, so a second one was made here only, and counted as done.
  it.each(['spam', 'archive', 'delete'])('is refused a second one (%s) with the reason, and the rest is done', async (action) => {
    const uid = a.server.addMessage('INBOX', { messageId: '', subject: 'NAMELESS' });
    await a.account.add('t-nameless', { id: 'nameless', messageId: '<missing-0123456789abcdef0123456789abcdef@sarvinbox.local>', uid, folderId: 'f-inbox', tags: '|INBOX|', subject: 'NAMELESS' });
    const other = await a.receive('INBOX');
    await call('emails:bulkMoveToFolder', ['nameless'], 'f-projects');
    expect(await call('emails:bulkAction', ['nameless', other], action)).toMatchObject({
      success: false, error: STILL_MOVING_MESSAGE, data: { failedIds: ['nameless'], processedIds: [other] },
    });
    await a.connect();
    expect([await a.folderOf('nameless'), await subjectsOn('Projects')]).toEqual(['Projects', ['NAMELESS']]);
    // Moved there, it has its number again.
    expect(await call('emails:bulkAction', ['nameless'], action)).toMatchObject({ success: (await a.storage.getEmail('nameless'))!.uid > 0 });
  });
});
