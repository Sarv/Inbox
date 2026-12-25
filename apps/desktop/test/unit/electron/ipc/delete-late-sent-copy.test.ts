// A conversation deleted while a reply to it, sent from a phone, was not here
// yet: real IPC handlers, databases, ingest and queue, and a fake server. When
// this file fails, that reply stays in Sent although its conversation is gone,
// or mail the user kept goes to Trash with it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getEventBus, getLogLevel, MessageProcessor, setLogLevel, setLogSink, withFolderSelected } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  sent: [] as Array<[string, any]>,
  accounts: new Map<string, any>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => tmpdir() },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.accounts.get('acct-a').storage,
  requireSyncEngine: () => h.accounts.get('acct-a').engine(),
  getSyncEngine: () => h.accounts.get('acct-a').engine(),
  getStorageFor: (id: string) => h.accounts.get(id)?.storage ?? null,
  getSyncEngineFor: (id: string) => h.accounts.get(id)?.engine() ?? null,
  getAllAccountRuntimes: () => [...h.accounts].map(([accountId, { storage }]) => ({ accountId, storage })),
  getCurrentAccountId: () => 'acct-a',
  getMainWindow: () => null,
  sendToWindow: (channel: string, payload: unknown) => { h.sent.push([channel, payload]); return true; },
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => null) }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: vi.fn(async () => undefined) }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [{ id: 'acct-a' }, { id: 'acct-b' }],
  isRegisteredAccountId: (id: string) => id === 'acct-a' || id === 'acct-b',
  readOwnAddresses: () => ['asha@acme.example'],
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerEmailHandlers } from '../../../../electron/ipc/email-handlers';
import { UNDO_WINDOW_MS } from '../../../../electron/services/held-mail-change';
import { REMEMBER_DELETED_MS } from '../../../../electron/services/late-sent-copies';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);
const MINUTE = 60_000;

let dir: string;
let a: MailActionAccount;
let b: MailActionAccount;
let logs: CapturedLogs;
/** The deleted mail; a new one in every test, because the app remembers it. */
let quay = '';
let number = 0;

beforeEach(async () => {
  quay = `<quay-${++number}@x>`;
  dir = mkdtempSync(join(tmpdir(), 'late-sent-copy-'));
  a = await openMailActionAccount(dir, 'a', [['Spam', '\\Junk']]);
  b = await openMailActionAccount(dir, 'b');
  h.accounts.set('acct-a', a).set('acct-b', b);
  h.sent.length = 0;
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
  registerEmailHandlers();
  // Only the timers: the clock moves with them, SQLite and the fake server run for real.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(async () => {
  vi.useRealTimers();
  logs.stop();
  await a.close();
  await b.close();
  rmSync(dir, { recursive: true, force: true });
});

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** The Sent folder is read, and holds these replies this computer did not know. */
const sentIsRead = async (account: MailActionAccount, replies: Array<{ messageId: string; inReplyTo: string; at: number; references?: string[] }>, quiet = true) => {
  const uids = replies.map(({ at, ...reply }) => account.server.addMessage('Sent', { ...reply, subject: 'Re: Quay one', from: 'asha@acme.example', date: new Date(at) }));
  const fetched = await withFolderSelected(account.server as never, 'Sent', () => account.server.fetchMessagesByUID(uids));
  const sent = (await account.storage.getFolders()).find((folder) => folder.path === 'Sent')!;
  await new MessageProcessor().processBatch(fetched, sent, account.storage as never, undefined, { quiet });
  await settle();
};
const placeOf = async (account: MailActionAccount, messageId: string) => {
  const row = await account.storage.getEmailByMessageId(messageId);
  return row && account.folderOf(row.id);
};

describe('a reply from another device that comes in after its conversation was deleted', () => {
  // THE regression: "Quay one" was deleted right after it arrived, and the
  // answer written on the phone stayed in Sent, alone.
  it.each([
    ['one mail', (id: string) => call('emails:moveToTrash', id), true],
    ['a ticked conversation', (id: string) => call('emails:bulkAction', [id], 'delete'), true],
    ['one mail, Sent being the watched folder', (id: string) => call('emails:moveToTrash', id), false],
  ] as const)('goes to Trash too, here and on the server: %s', async (_name, remove, quiet) => {
    const id = await a.receive('INBOX', { messageId: quay });
    await a.connect();
    const repliedAt = Date.now();
    vi.setSystemTime(repliedAt + MINUTE);
    expect(await remove(id)).toMatchObject({ success: true });
    vi.setSystemTime(repliedAt + 5 * MINUTE);
    await sentIsRead(a, [{ messageId: '<reply@x>', inReplyTo: quay, at: repliedAt }], quiet);

    expect(await placeOf(a, '<reply@x>')).toBe('Trash');
    expect(h.sent).toContainEqual(['folders:updated', { accountId: 'acct-a', folderPath: 'Sent' }]);
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1500);
    await settle();
    expect([a.onServer('Sent'), a.onServer('Trash').sort()]).toEqual([[], [quay, '<reply@x>']]);
  });

  // Breaks: of two answers written on the phone only one goes, or none, because each still sees the other.
  it('all of several replies go', async () => {
    const id = await a.receive('INBOX', { messageId: quay });
    const at = Date.now();
    vi.setSystemTime(at + MINUTE);
    await call('emails:moveToTrash', id);
    await sentIsRead(a, [
      { messageId: '<r1@x>', inReplyTo: quay, at },
      { messageId: '<r2@x>', inReplyTo: '<r1@x>', references: [quay, '<r1@x>'], at: at + 1000 },
    ]);
    expect([await placeOf(a, '<r1@x>'), await placeOf(a, '<r2@x>')]).toEqual(['Trash', 'Trash']);
  });
});

describe('a reply that stays in Sent', () => {
  const deleted = async (account = a, accountId = 'acct-a') => {
    const id = await account.receive('INBOX', { messageId: quay });
    const at = Date.now();
    vi.setSystemTime(at + MINUTE);
    const { undoId } = await call('emails:moveToTrash', id, accountId);
    return { id, at, undoId };
  };

  // Breaks: an answer the user writes after deleting the mail vanishes into Trash.
  it('one sent after the delete', async () => {
    const { at } = await deleted();
    vi.setSystemTime(at + 3 * MINUTE);
    await sentIsRead(a, [{ messageId: '<reply@x>', inReplyTo: quay, at: at + 2 * MINUTE }]);
    expect(await placeOf(a, '<reply@x>')).toBe('Sent');
  });

  // Breaks: Undo brings the mail back and the answer to it is thrown away.
  it('one to mail whose delete was undone', async () => {
    const { at, undoId } = await deleted();
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });
    await sentIsRead(a, [{ messageId: '<reply@x>', inReplyTo: quay, at }]);
    expect(await placeOf(a, '<reply@x>')).toBe('Sent');
  });

  // Breaks: the same when the mail was then filed where the conversation does not show it.
  it('one to mail that was brought back and put in Spam', async () => {
    const { id, at, undoId } = await deleted();
    await call('emails:undoDelete', undoId);
    await a.storage.updateEmail(id, { folderId: 'f-spam', tags: '|Spam|' });
    await sentIsRead(a, [{ messageId: '<reply@x>', inReplyTo: quay, at }]);
    expect(await placeOf(a, '<reply@x>')).toBe('Sent');
  });

  // Breaks: deleting one mail of a conversation the user keeps takes an answer with it.
  it('one in a conversation of which only a part was deleted', async () => {
    const kept = await a.receive('INBOX', { messageId: '<kept@x>', threadId: 'quay' });
    const id = await a.receive('INBOX', { messageId: quay, threadId: 'quay' });
    const at = Date.now();
    vi.setSystemTime(at + MINUTE);
    await call('emails:moveToTrash', id);
    await sentIsRead(a, [{ messageId: '<reply@x>', inReplyTo: quay, at }]);
    expect((await a.storage.getEmailByMessageId('<reply@x>'))?.threadId).toBe('quay');
    expect([await a.folderOf(kept), await placeOf(a, '<reply@x>')]).toEqual(['INBOX', 'Sent']);
  });

  // Breaks: deleting only the received card, and keeping the answer that was here, takes the next answer.
  it('one beside an answer the user kept', async () => {
    const id = await a.receive('INBOX', { messageId: quay, threadId: 'quay' });
    const at = Date.now();
    await a.receive('Sent', { messageId: '<r0@x>', inReplyTo: quay, threadId: 'quay', date: Math.floor(at / 1000), receivedDate: Math.floor(at / 1000) });
    vi.setSystemTime(at + MINUTE);
    await call('emails:moveToTrash', id);
    await sentIsRead(a, [{ messageId: '<reply@x>', inReplyTo: quay, at }]);
    expect(await placeOf(a, '<reply@x>')).toBe('Sent');
  });

  // Breaks: a Message-ID both accounts have, deleted in one, takes the answer in the other.
  it('one in another account', async () => {
    const other = await b.receive('INBOX', { messageId: quay });
    const { at } = await deleted();
    await sentIsRead(b, [{ messageId: '<reply@x>', inReplyTo: quay, at }]);
    expect([await b.folderOf(other), await placeOf(b, '<reply@x>')]).toEqual(['INBOX', 'Sent']);
  });

  // Breaks: an old answer that is loaded hours later turns up in Trash, long after the delete.
  it('one that comes in long after the delete', async () => {
    const { at } = await deleted();
    vi.setSystemTime(at + MINUTE + REMEMBER_DELETED_MS + 2000);
    await sentIsRead(a, [{ messageId: '<reply@x>', inReplyTo: quay, at }]);
    expect(await placeOf(a, '<reply@x>')).toBe('Sent');
  });

  // Breaks: mail somebody else sent about a deleted mail goes to Trash unread.
  it('and received mail stays in the Inbox', async () => {
    const { at } = await deleted();
    const id = await a.receive('INBOX', { messageId: '<other@x>', inReplyTo: quay, receivedDate: Math.floor(at / 1000), date: Math.floor(at / 1000) });
    getEventBus().emit({ type: 'email:synced', email: (await a.storage.getEmail(id))!, folder: 'INBOX', isNew: true, timestamp: Date.now() });
    await settle();
    expect(await a.folderOf(id)).toBe('INBOX');
  });

  // Breaks: an account that cannot be read stops this for good, or its mail text lands in the log.
  it('one whose mailbox cannot be read just then; the next one goes', async () => {
    const { at } = await deleted();
    vi.spyOn(a.storage, 'getEmailsByThread').mockRejectedValueOnce(new Error('SENTINEL subject'));
    await sentIsRead(a, [{ messageId: '<r1@x>', inReplyTo: quay, at }]);
    expect(await placeOf(a, '<r1@x>')).toBe('Sent');
    expect(logs.containing('stays in Sent')).toHaveLength(1);
    expect(logs.containing('SENTINEL')).toEqual([]);
    await sentIsRead(a, [{ messageId: '<r2@x>', inReplyTo: quay, at }]);
    expect(await placeOf(a, '<r2@x>')).toBe('Trash');
  });
});
