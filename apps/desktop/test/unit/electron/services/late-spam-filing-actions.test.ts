// Mail that only its text gives away as spam, and what the user does with it: the real mail
// handlers, the real body stage, a real account database, the real durable queue and a fake
// server. The rules by themselves are in late-spam-filing.test.ts. Every test says what the
// user loses when it fails.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MessageProcessor, type EmailRecord } from '@sarvinbox/core';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  account: null as any,
  meta: new Map<string, string>(),
  coreDb: null as unknown,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => tmpdir() },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.account.storage,
  requireSyncEngine: () => h.account.engine(),
  getSyncEngine: () => h.account.engine(),
  getStorageFor: (id: string) => (id === 'acct-a' ? h.account.storage : null),
  getSyncEngineFor: (id: string) => (id === 'acct-a' ? h.account.engine() : null),
  getAllAccountRuntimes: () => new Map([['acct-a', { storage: h.account.storage, syncEngine: h.account.queueEngine }]]),
  findStorageForEmail: () => h.account.storage,
  getAccountIdForStorage: () => 'acct-a',
  getCurrentAccountId: () => 'acct-a',
  getMainWindow: () => null,
  sendToWindow: () => true,
}));
vi.mock('../../../../electron/services/core-db', () => ({
  getCoreDb: () => h.coreDb,
  readAppSetting: () => null,
  readMeta: (key: string) => h.meta.get(key) ?? null,
  writeMeta: (key: string, value: string) => { h.meta.set(key, value); },
}));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: async () => { throw new Error('no network in tests'); } }));
vi.mock('../../../../electron/services/oauth-service', () => ({ listSignedInAccounts: async () => [], getValidAccessToken: async () => null }));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => null) }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: vi.fn(async () => undefined) }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [{ id: 'acct-a' }],
  isRegisteredAccountId: (id: string) => id === 'acct-a',
  readOwnAddresses: () => new Set(['me@company.test']),
  resolveAccountIdentity: () => ({ email: 'me@company.test', name: '', aliases: ['me@company.test'], sendAs: [] }),
}));

import { registerEmailHandlers } from '../../../../electron/ipc/email-handlers';
import { ACCOUNT_RUN_MARKS } from '../../../../electron/services/account-run-marks';
import { revertAgentSpamVerdicts } from '../../../../electron/services/inbox-agent-mail-actions';
import { FILE_AFTER_BODY_MS, startSpamReputationScheduler, stopSpamReputationScheduler } from '../../../../electron/services/spam-reputation-service';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

const call = async (channel: string, ...args: unknown[]) => {
  const answer = await h.handlers.get(channel)!({}, ...args);
  expect(answer).toMatchObject({ success: true });
  return answer;
};
/** A link that shows one bank and goes to another place: enough, on top of what the headers said. */
const phishing = (messageId: string): string => [
  `Message-ID: ${messageId}`, 'Subject: Your account', 'From: service@bank.example', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '',
  '<p>Confirm below.</p><a href="https://evil.example/x">https://yourbank.example</a>', '',
].join('\r\n');

let dir: string;
let a: MailActionAccount;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'late-spam-'));
  a = await openMailActionAccount(dir, 'a', [['Spam', '\\Junk'], ['Work', null]]);
  h.account = a;
  h.meta.clear();
  h.coreDb = new Database(':memory:');
  // The engine hands moveToSpam on to its queue, as in the app.
  (a as any).queueEngine = { moveToSpam: (path: string, uid: number, id?: string, hooks?: any) => a.engine().operationQueue.moveToSpam(path, uid, id, hooks) };
  registerEmailHandlers();
  await a.connect();
  // Only the timers: the clock moves with them, SQLite and the fake server run for real.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  startSpamReputationScheduler();
});
afterEach(async () => {
  stopSpamReputationScheduler();
  vi.useRealTimers();
  await a.close();
  rmSync(dir, { recursive: true, force: true });
});

const row = async (id: string) => (await a.storage.getEmail(id))!;
/** One message, suspicious by its headers but under the line, its text not here yet. */
const receive = async (path: string, over: Partial<EmailRecord> = {}): Promise<string> => {
  const id = over.id ?? `m-${Math.random().toString(36).slice(2)}`;
  const messageId = over.messageId ?? `<${id}@bank.example>`;
  const uid = a.server.addMessage(path, { messageId, body: phishing(messageId) });
  const folder = (await a.storage.getFolders()).find((f) => f.path === path)!;
  await a.account.add(`thread-${id}`, {
    id, messageId, uid, folderId: folder.id, tags: `|${path}|`, fromAddress: 'service@bank.example', date: Math.floor(Date.now() / 1000),
    rawBody: '', cleanBody: '',
    spamScore: 3, spamReasons: JSON.stringify([{ id: 'auth-failed', points: 3, detail: 'x' }]), ...over,
  });
  return id;
};
/** What the user did reached the server, and the next sync gave the row its number there. */
const synced = async (id: string) => {
  await vi.advanceTimersByTimeAsync(6_000); // the time of an Undo
  await a.engine().operationQueue.processQueue();
  const { messageId } = await row(id);
  const uid = await a.engine().fetchUidByMessageId((await a.folderOf(id))!, messageId);
  expect(uid).toBeGreaterThan(0);
  await a.storage.updateEmail(id, { uid: uid! });
};
/** The background downloads the text. */
const bodyArrives = async (id: string) => {
  const { uid } = await row(id);
  await new MessageProcessor().fetchBody(a.server as never, (await a.folderOf(id))!, uid, a.storage as never, id);
};
const waiting = () => JSON.parse(h.meta.get(`${ACCOUNT_RUN_MARKS.spamWaiting}acct-a`) ?? '[]') as string[];
/** The pass after a body has run to its end, and what it queued has reached the server. */
const passRuns = async () => {
  await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS + 10);
  for (let turn = 0; turn < 500 && waiting().length > 0; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(waiting()).toEqual([]);
  await a.engine().operationQueue.processQueue();
};
/** Another message sets the next one going. */
const anotherPass = async () => {
  await bodyArrives(await receive('INBOX'));
  await passRuns();
};
/** It stands in the Inbox, here and on the server, and is marked: the body did take it over the line. */
const expectKept = async (id: string) => {
  expect(await a.folderOf(id)).toBe('INBOX');
  const { messageId, tags } = await row(id);
  expect(tags).toContain('|spam|');
  expect(a.onServer('INBOX')).toContain(messageId);
  expect(a.onServer('Spam')).not.toContain(messageId);
};
const folderId = async (path: string) => (await a.storage.getFolders()).find((f) => f.path === path)!.id;

describe('mail that only its text gives away', () => {
  // Breaks: the finding itself. Phishing stands in the Inbox for good, on every device.
  it('is in Spam shortly after its text is here, and on the server', async () => {
    const id = await receive('INBOX');
    await bodyArrives(id);
    expect(await a.folderOf(id)).toBe('INBOX'); // whoever is reading it keeps it
    await passRuns();

    expect(await a.folderOf(id)).toBe('Spam');
    expect(a.onServer('Spam')).toHaveLength(1);
    expect(a.onServer('INBOX')).toEqual([]);
  });

  // Breaks: mail the user has just put into the Inbox is taken away again seconds later, when
  // its text arrives. Every way to put it there, because each is another handler.
  it.each<[string, string, (id: string) => Promise<unknown>]>([
    ['moved out of Spam', 'Spam', async (id) => call('emails:moveToFolder', id, await folderId('INBOX'))],
    ['moved out of Spam with others', 'Spam', async (id) => call('emails:bulkMoveToFolder', [id], await folderId('INBOX'))],
    ['restored from Trash', 'Trash', (id) => call('emails:restoreFromTrash', [id])],
    ['deleted and taken back with Undo', 'INBOX', async (id) => call('emails:undoDelete', (await call('emails:moveToTrash', id)).undoId)],
    ['reported by the Inbox Agent and taken back with Undo', 'Spam', async (id) => {
      const deps = { storage: a.storage, queue: a.engine().operationQueue } as never;
      const before = { emailId: id, folderId: await folderId('INBOX'), tags: '|INBOX|', verdict: null };
      const receipt = await revertAgentSpamVerdicts({ storage: a.storage, assertCurrent: async () => {} }, deps, [before]);
      expect(receipt).toMatchObject({ appliedIds: [id] });
    }],
  ])('stays in the Inbox once it was %s', async (_case, from, act) => {
    const id = await receive(from);
    await act(id);
    await synced(id);
    await bodyArrives(id);
    await passRuns();
    await expectKept(id);
  });

  // Breaks: the app files a message, the user takes it back, and the app files it again.
  it.each<[string, (id: string) => Promise<unknown>]>([
    ['by itself', async (id) => call('emails:moveToFolder', id, await folderId('INBOX'))],
    ['with others', async (id) => call('emails:bulkMoveToFolder', [id], await folderId('INBOX'))],
  ])('stays when the user takes it back out of Spam %s', async (_case, takeBack) => {
    const id = await receive('INBOX');
    await bodyArrives(id);
    await passRuns();
    await synced(id);
    await takeBack(id);
    await synced(id);

    await anotherPass();
    await expectKept(id);
  });

  // Breaks: taken back in webmail or on the phone, the message is a new row here when the
  // Spam folder is synced first. Known by its row alone it is filed again, every time.
  it('stays when it was taken back in another mail program', async () => {
    const id = await receive('INBOX');
    await bodyArrives(id);
    await passRuns();
    const { messageId } = await row(id);

    a.server.expungeOnServer('Spam', a.server.uidsIn('Spam')[0]!);
    await a.reconcile('Spam');
    expect(await a.storage.getEmail(id)).toBeNull();
    const again = await receive('INBOX', { messageId });
    await bodyArrives(again);
    await passRuns();
    await expectKept(again);
  });

  // Breaks: mail put aside to act on later is gone from the Inbox when it comes back: neither
  // the end of a snooze nor "Mark as unread" leaves a trace that looks like the user.
  it.each<[string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>]>([
    ['snoozed, and came back', (id) => a.storage.snoozeEmail(id, Math.floor(Date.now() / 1000) + 60), (id) => a.storage.unsnoozeEmail(id, true)],
    ['snoozed, and came back before the pass', async (id) => {
      await a.storage.snoozeEmail(id, Math.floor(Date.now() / 1000) + 60);
      await a.storage.unsnoozeEmail(id, true);
    }, async () => {}],
    ['read, and marked unread later', (id) => call('emails:markRead', id, true), (id) => call('emails:markRead', id, false)],
    ['opened, and marked unread at once', async (id) => {
      await call('emails:thread', (await row(id)).threadId);
      await call('emails:markRead', id, true);
      await call('emails:markRead', id, false);
    }, async () => {}],
  ])('stays when it was %s', async (_case, before, after) => {
    const id = await receive('INBOX');
    await bodyArrives(id);
    await before(id);
    await passRuns();
    await after(id);
    await anotherPass();
    await expectKept(id);
    expect((await row(id)).tags).not.toContain('|read|');
  });
});
