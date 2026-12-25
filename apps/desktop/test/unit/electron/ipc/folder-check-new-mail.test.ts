// The check of all folders in main, every five minutes: the real handler module's
// timer, a real account database, the real sync engine and a fake server.
//
// What breaks if this file goes red (MOVED-MAIL-MISSING-UNTIL-FOLDER-OPENED): mail
// that another device or a rule on the server put into a folder is in no list and
// no search until somebody opens the folder; or every check downloads it again.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SyncEngine } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ handlers: new Map<string, unknown>(), account: null as any, sent: [] as unknown[][] }));

vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: unknown) => h.handlers.set(name, fn) }, app: { getPath: () => tmpdir(), getName: () => 'Test' }, safeStorage: {} }));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.account.storage,
  getSyncEngine: () => h.account.engine,
  getCurrentAccountId: () => h.account.id,
  getMainWindow: () => null,
  sendToWindow: (...args: unknown[]) => { h.sent.push(args); return true; },
  getIsQuitting: () => false,
  getSystemSuspended: () => false,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({}));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({}));
vi.mock('../../../../electron/services/oauth-service', () => ({}));
vi.mock('../../../../electron/sentry', () => ({}));

import { FakeImapServer } from '../../../../../../packages/core/src/test-support/fake-imap-server';
import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { openTestAccount, TEST_ACCOUNT_FOLDERS, type TestAccount } from '../../../helpers/account-storage';

vi.setConfig({ testTimeout: heavyTestTimeout(400), hookTimeout: heavyTestTimeout(400) });

const PATHS: Array<[string, string | null]> = [['INBOX', '\\Inbox'], ['Projects', null], ['Spam', '\\Junk'], ['Off', null]];
const idOf = (path: string) => `f-${path.toLowerCase()}`;
interface Account { id: string; storage: TestAccount['storage']; server: FakeImapServer; engine: SyncEngine; close: () => Promise<void> }

let dir: string;
const accounts: Account[] = [];

/** Of its own in every test: what was asked for is remembered for as long as the app runs. */
let accountNo = 0;

async function openAccount(): Promise<Account> {
  const id = `account-${++accountNo}`;
  const { storage, close } = await openTestAccount(dir, id);
  await storage.syncFolders(PATHS.map(([path, specialUse]) => ({ ...TEST_ACCOUNT_FOLDERS[0], id: idOf(path), name: path, path, specialUse, uidValidity: 7 })));
  await storage.updateFolder(idOf('Off'), { syncEnabled: false } as never);
  const server = new FakeImapServer();
  for (const [path, specialUse] of PATHS) server.addFolder(path, { uidValidity: 7, specialUse: specialUse ?? undefined });
  await server.connect();
  await server.selectFolder('INBOX');
  const listed = await server.listFolders();
  vi.spyOn(server, 'listFolders').mockResolvedValue(listed.map((folder) => ({ ...folder, selectable: true })));
  const engine = new SyncEngine(storage as never);
  const internals = engine as unknown as { connectionManager: { _client: unknown; isConnected: () => boolean }; realtimeManager: { getMonitoredFolder: () => string; getMode: () => string } };
  internals.connectionManager._client = server;
  internals.connectionManager.isConnected = () => true;
  internals.realtimeManager.getMonitoredFolder = () => 'INBOX';
  internals.realtimeManager.getMode = () => 'idle';
  const account = { id, storage, server, engine, close };
  accounts.push(account);
  return account;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'folder-check-'));
  h.sent.length = 0;
  h.account = await openAccount();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  registerSyncHandlers();
});
afterEach(async () => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const account of accounts.splice(0)) await account.close();
  rmSync(dir, { recursive: true, force: true });
});

const settle = async () => { for (let i = 0; i < 400; i++) { await new Promise((resolve) => setImmediate(resolve)); if (i % 10 === 9) await vi.advanceTimersByTimeAsync(1); } };
/** The first check comes a minute after the start, then one every five minutes. */
const check = async (ms = 300_000) => { await vi.advanceTimersByTimeAsync(ms); await settle(); };
const inFolder = async (path: string, account: Account = h.account) =>
  (await account.storage.getEmailsByFolder(idOf(path), { limit: 500, offset: 0 })).map((email) => email.uid).sort((a, b) => a! - b!);
const fetches = (account: Account = h.account) => account.server.callCount('fetchMessagesByUidRange');
const toldOf = () => h.sent.filter(([channel]) => channel === 'folders:updated').map(([, payload]) => (payload as { folderPath: string }).folderPath);

describe('mail that another device moved into a folder', () => {
  it('is here after the next check, the window is told, and it is fetched once', async () => {
    h.account.server.addMessages('Projects', 2);
    await check(60_000);
    expect(await inFolder('Projects')).toEqual([1, 2]);
    expect(toldOf()).toContain('Projects');
    // In All Email and the search as well.
    expect((await h.account.storage.searchEmails({ query: '', tags: ['Projects'] }))).toHaveLength(2);
    // Nobody is called for it: it did not come into the Inbox.
    expect(h.sent.map(([channel]) => channel)).not.toContain('new-email');

    const before = fetches();
    await check();
    await check();
    expect(fetches()).toBe(before);
    h.account.server.addMessages('Projects', 1);
    await check();
    expect(fetches()).toBe(before + 1);
    expect(await inFolder('Projects')).toEqual([1, 2, 3]);
  });

  // Breaks: the check downloads Spam, a folder the user switched off, or the Inbox beside its own watch, which tells the user of new mail.
  it('is not looked for in the Inbox, in Spam or in a folder that is switched off', async () => {
    for (const path of ['INBOX', 'Spam', 'Off']) h.account.server.addMessages(path, 1);
    await check(60_000);
    expect(fetches()).toBe(0);
  });

  // Breaks: a line that drops for a moment loses the mail until the folder is opened, or ends the check for the folders after it.
  it('is asked for again after a failure, and after the folder was numbered anew', async () => {
    h.account.server.addMessages('Projects', 1);
    vi.spyOn(h.account.engine, 'fetchNewMail').mockRejectedValueOnce(new Error('Connection closed')).mockResolvedValueOnce(null);
    await check(60_000);
    await check();
    expect(await inFolder('Projects')).toEqual([]);
    await check();
    expect(await inFolder('Projects')).toEqual([1]);

    h.account.server.bumpUidValidity('Projects');
    h.account.server.addMessages('Projects', 1);
    await check();
    await check();
    expect(await inFolder('Projects')).toHaveLength(2);
  });

  // Breaks: what one account has seen of its "Projects" counts for the other account's folder of that name.
  it('is looked for in each account by itself', async () => {
    const [first, second] = [h.account as Account, await openAccount()];
    first.server.addMessages('Projects', 5);
    await check(60_000);
    h.account = second;
    second.server.addMessages('Projects', 2);
    await check();
    expect([await inFolder('Projects', first), await inFolder('Projects', second)]).toEqual([[1, 2, 3, 4, 5], [1, 2]]);
  });
});

describe('a label that is a folder on the server', () => {
  // Breaks: an account with labels syncs each of their folders at every check, for ever; or mail
  // that was deleted on the phone stays under the label.
  it('is synced only when mail filed in its folder is gone', async () => {
    const { storage, server, engine } = h.account as Account;
    server.addMessages('INBOX', 1);
    await engine.syncAll({ folders: ['INBOX'], maxMessages: 50, parallelSync: false });
    await storage.createLabel({ name: 'Projects' }, true);
    const [{ id }] = await storage.getEmailsByFolder(idOf('INBOX'), { limit: 1, offset: 0 });
    await storage.updateEmail(id, { tags: '|INBOX|read|Projects|' });
    await storage.recalculateFolderCounts(['Projects']);
    const sync = vi.spyOn(engine, 'syncAll');
    await check(60_000);
    await check();
    expect(sync).not.toHaveBeenCalled();
    expect((await storage.getEmail(id))!.tags).toBe('|INBOX|read|Projects|');

    server.expungeOnServer('INBOX', 1);
    await engine.syncAll({ folders: ['INBOX'], maxMessages: 50, parallelSync: false });
    await check();
    expect(await storage.getEmail(id)).toBeNull();
  });

  // Breaks: mail that has a label and was deleted on the phone stays in All Email and under the label
  // until the label is opened: nothing changed in the label's folder, so its sync is skipped. A folder
  // that got its first mail since then takes one check more: the check compares numbers first.
  it.each([[0, true, 1], [1, true, 1], [1, false, 2]])('lets go of mail deleted on the phone (%i in its folder, looked at before: %s, checks: %i)', async (filed, isKnown, checks) => {
    const { storage, server, engine } = h.account as Account;
    const sync = (path: string) => engine.syncAll({ folders: [path], maxMessages: 50, parallelSync: false, skipUnchanged: false });
    // Read on both sides: by the counts of unread mail nothing changed.
    server.addMessage('INBOX', { flags: ['\\Seen'] });
    if (filed > 0) server.addMessage('Projects', { flags: ['\\Seen'] });
    await sync('INBOX');
    await storage.createLabel({ name: 'Projects' }, true);
    if (isKnown) await sync('Projects');
    const [{ id }] = await storage.getEmailsByFolder(idOf('INBOX'), { limit: 1, offset: 0 });
    await storage.updateEmail(id, { tags: '|INBOX|read|Projects|' });
    server.expungeOnServer('INBOX', 1);
    await sync('INBOX');
    expect((await storage.getEmail(id))!.folderId).toBe(idOf('Projects'));

    for (let i = 0; i < checks; i++) await check();
    expect(await storage.getEmail(id)).toBeNull();
    expect(await storage.countEmailsFiledIn(idOf('Projects'))).toBe(filed);
  });
});
