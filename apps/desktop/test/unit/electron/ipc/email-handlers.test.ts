import { createDeferredFetchError, createQueueFullError, getLogLevel, setLogLevel, setLogSink, TimeoutError } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// emails:fetchBodiesBatch prefetches bodies for the visible rows. The behaviour
// under test: when the connection drops MID-BATCH, it must not spray one ERROR
// per email (that flood stalled the main thread) — it short-circuits and emits a
// SINGLE aggregated warn carrying the real reason. Bodies that did load are
// returned + streamed to the renderer; the rest simply load later on open.
//
// We capture the ipcMain handler at registration and drive it with immediate
// mocks (so ordering is deterministic), mocking only the module's own edges.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  logUserAction: vi.fn(),
  storage: {
    getEmail: vi.fn(),
    getFolder: vi.fn(),
    getFolders: vi.fn(),
    getEmailsByIds: vi.fn(),
    updateEmail: vi.fn(),
    getPendingOperations: vi.fn(async () => []),
    bulkUpdateTags: vi.fn(),
    recalculateFolderCounts: vi.fn(),
    searchEmails: vi.fn(),
    getEmailsByFolder: vi.fn(),
    getFolderConversations: vi.fn(),
    getStarredEmails: vi.fn(),
    getStarredCount: vi.fn(),
    upsertSenderStats: vi.fn(),
    deleteEmails: vi.fn(),
    deleteEmail: vi.fn(),
  },
  syncEngine: {
    isConnected: vi.fn(() => true),
    fetchBody: vi.fn(),
    bulkMarkAsRead: vi.fn(),
    bulkMarkAsUnread: vi.fn(),
    bulkStar: vi.fn(),
    bulkUnstar: vi.fn(),
    fetchUidByMessageId: vi.fn(),
    move: vi.fn(),
    bulkMoveToTrash: vi.fn(),
    bulkDelete: vi.fn(),
    bulkArchive: vi.fn(),
    bulkMoveToSpam: vi.fn(),
    bulkMove: vi.fn(),
    markAsRead: vi.fn(),
    markAsUnread: vi.fn(),
    markAsStarred: vi.fn(),
    operationQueue: { hold: vi.fn(), cancelHeld: vi.fn(), archive: vi.fn() },
  },
  activeStorage: null as unknown,
  namedStorage: null as unknown,
  /** false ⇒ getSyncEngine() returns null (account still initialising). */
  engineAvailable: true,
  mainWindow: { webContents: { send: vi.fn() } } as any,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => '/tmp' },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.activeStorage ?? h.storage,
  requireSyncEngine: () => h.syncEngine,
  getMainWindow: () => h.mainWindow,
  getSyncEngine: () => (h.engineAvailable ? h.syncEngine : null),
  getStorageFor: () => h.namedStorage,
  getSyncEngineFor: () => h.syncEngine,
  getCurrentAccountId: () => 'active-account',
  sendToWindow: vi.fn(() => true),
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: h.logUserAction }));
vi.mock('../../../../electron/services/accounts-registry', () => {
  const readRegistryAccounts = () => [{ id: 'active-account' }, { id: 'other-account' }];
  return {
    readRegistryAccounts, isRegisteredAccountId: (id: string) => readRegistryAccounts().some((a) => a.id === id),
    readOwnAddresses: () => new Set(['me@company.test']),
    resolveAccountEmail: () => 'me@work.example',
    resolveAccountIdentity: () => ({ email: 'me@work.example', name: '', aliases: [], sendAs: [] }),
  };
});

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import {
  bulkActionForLog,
  CID_REPAIR_MEMORY,
  BODY_AWAITING_UID_MESSAGE,
  isPermanentDeleteSource,
  BODY_FETCH_FAILED_MESSAGE,
  claimCidRepairAttempt,
  DELETE_FOLDER_UNKNOWN_MESSAGE,
  PERMANENT_DELETE_UNCONFIRMED_MESSAGE,
  registerEmailHandlers,
  SEARCH_FOLDER_UNAVAILABLE_MESSAGE,
  SERVER_SEARCH_OFFLINE_MESSAGE,
  restoreEmailsFromTrash,
} from '../../../../electron/ipc/email-handlers';
import { ACCOUNT_UNAVAILABLE_MESSAGE } from '../../../../electron/services/account-target';
import { ensureAccountRuntime } from '../../../../electron/services/accounts-runtime';
import { UNDO_WINDOW_MS } from '../../../../electron/services/held-mail-change';
import { isRetryableBodyFetchAnswer, mayBeGoneFromServer } from '../../../../src/store/body-fetch-failures';
import { queueAnswers } from '../../../helpers/queue-answers';

/** What goes with an action the caller takes back itself when the server refuses it. */
const TAKES_BACK = { file: expect.any(Function), takesBack: true };

const fetchBodiesBatch = () => h.handlers.get('emails:fetchBodiesBatch')!;
const fetchBody = () => h.handlers.get('emails:fetchBody')!;
const spyConsoleWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
let warnSpy: ReturnType<typeof spyConsoleWarn>;
const batchWarns = () =>
  warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('fetchBodiesBatch'));

beforeEach(() => {
  h.handlers.clear();
  h.activeStorage = null;
  h.namedStorage = null;
  h.logUserAction.mockReset().mockResolvedValue(undefined);
  h.storage.getEmail.mockReset();
  h.storage.getFolder.mockReset().mockResolvedValue({ path: 'INBOX' });
  h.storage.getFolders.mockReset().mockResolvedValue([]);
  h.storage.getEmailsByIds.mockReset().mockResolvedValue([]);
  h.storage.updateEmail.mockReset().mockResolvedValue(undefined);
  h.storage.bulkUpdateTags.mockReset().mockResolvedValue(undefined);
  h.storage.recalculateFolderCounts.mockReset().mockResolvedValue(undefined);
  h.storage.searchEmails.mockReset().mockResolvedValue([]);
  h.storage.getEmailsByFolder.mockReset().mockResolvedValue([]);
  h.storage.getFolderConversations.mockReset().mockResolvedValue({ emails: [], total: 0 });
  h.storage.getStarredEmails.mockReset().mockResolvedValue([]);
  h.storage.getStarredCount.mockReset().mockResolvedValue(0);
  h.storage.upsertSenderStats.mockReset().mockResolvedValue(undefined);
  h.storage.deleteEmails.mockReset().mockResolvedValue(undefined);
  h.storage.deleteEmail.mockReset().mockResolvedValue(undefined);
  h.syncEngine.isConnected.mockReset().mockReturnValue(true);
  h.syncEngine.fetchBody.mockReset();
  h.syncEngine.fetchUidByMessageId.mockReset().mockResolvedValue(null);
  h.syncEngine.move.mockReset().mockImplementation(queueAnswers());
  h.syncEngine.bulkMoveToTrash.mockReset().mockImplementation(queueAnswers());
  h.syncEngine.bulkDelete.mockReset().mockImplementation(queueAnswers());
  h.syncEngine.bulkMoveToSpam.mockReset().mockImplementation(queueAnswers());
  h.syncEngine.bulkMove.mockReset().mockImplementation(queueAnswers());
  for (const method of ['bulkMarkAsRead', 'bulkMarkAsUnread', 'bulkStar', 'bulkUnstar', 'bulkArchive', 'markAsRead', 'markAsUnread', 'markAsStarred'] as const) {
    h.syncEngine[method].mockReset().mockResolvedValue(undefined);
  }
  h.syncEngine.operationQueue.archive.mockReset().mockImplementation(queueAnswers());
  h.syncEngine.operationQueue.hold.mockReset().mockResolvedValue([1]);
  h.syncEngine.operationQueue.cancelHeld.mockReset().mockResolvedValue([1]);
  h.engineAvailable = true;
  h.mainWindow.webContents.send.mockReset();
  warnSpy = spyConsoleWarn();
  registerEmailHandlers();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('emails:list — one page of a folder, by conversation', () => {
  const list = (folderId: string, limit = 50, offset = 0) => h.handlers.get('emails:list')!({}, folderId, limit, offset);
  const OWN = [{ id: 'own-mail' }];
  const FLAGGED = [{ id: 'flagged-mail' }];

  beforeEach(() => {
    // The background star pass in this branch is not what is being tested.
    h.syncEngine.isConnected.mockReturnValue(false);
    h.storage.getFolderConversations.mockResolvedValue({ emails: OWN, total: 37 });
    h.storage.getStarredEmails.mockResolvedValue(FLAGGED);
    h.storage.getStarredCount.mockResolvedValue(12);
  });

  // Breaks: SET-D15. The pages and the number above a folder count messages, and
  // the rows are conversations: "1-25 of 5", and Older off with mail behind it.
  it('answers a page of conversations and how many there are', async () => {
    h.storage.getFolder.mockResolvedValue({ id: 'f1', path: 'Projects', specialUse: null });

    expect(await list('f1', 25, 50)).toEqual({ success: true, data: OWN, total: 37 });
    expect(h.storage.getFolderConversations).toHaveBeenCalledWith('Projects', { limit: 25, offset: 50 });
    expect(h.storage.getEmailsByFolder).not.toHaveBeenCalled();
  });

  // Breaks: a folder whose name merely contains "star" opens as the Starred list,
  // and the mail filed in it cannot be seen there.
  it.each(['Startups', 'Restart', 'Mustard', 'Projects/Stardust', 'INBOX.Starters', 'Clients/Starred Leads'])(
    'lists the mail filed in %s, not the starred mail',
    async (path) => {
      h.storage.getFolder.mockResolvedValue({ id: 'f1', path, specialUse: null });

      expect(await list('f1')).toEqual({ success: true, data: OWN, total: 37 });
      expect(h.storage.getFolderConversations).toHaveBeenCalledWith(path, { limit: 50, offset: 0 });
      expect(h.storage.getStarredEmails).not.toHaveBeenCalled();
    }
  );

  // Breaks: the provider's own Starred mailbox stops listing the starred mail, or
  // counts other mail than the Starred view does.
  it.each([
    { path: '[Gmail]/Starred', specialUse: null },
    { path: 'Starred', specialUse: null },
    { path: 'Flagged', specialUse: null },
    { path: 'Lists/Favourites', specialUse: '\\Flagged' },
  ])('lists the starred mail for a Starred mailbox ($path)', async (folder) => {
    h.storage.getFolder.mockResolvedValue({ id: 'f2', ...folder });

    expect(await list('f2')).toEqual({ success: true, data: FLAGGED, total: 12 });
    expect(h.storage.getStarredEmails).toHaveBeenCalledWith({ limit: 50, offset: 0 });
    expect(h.storage.getFolderConversations).not.toHaveBeenCalled();
  });

  // Breaks: a folder id the store no longer knows is treated as a Starred view.
  it('lists nothing for a folder that is gone', async () => {
    h.storage.getFolder.mockResolvedValue(null);

    expect(await list('gone')).toEqual({ success: true, data: [], total: 0 });
    expect(h.storage.getStarredEmails).not.toHaveBeenCalled();
  });

  // Breaks: with several accounts, a folder is judged by another account's record,
  // or its mail is read from another account's store.
  it('decides from, and reads, the active account\'s own store', async () => {
    const other = {
      ...h.storage, getFolder: vi.fn().mockResolvedValue({ id: 'f3', path: 'Startups', specialUse: null }),
      getFolderConversations: vi.fn().mockResolvedValue({ emails: [{ id: 'other-account-mail' }], total: 1 }), getStarredEmails: vi.fn(),
    };
    h.activeStorage = other;

    expect(await list('f3')).toEqual({ success: true, data: [{ id: 'other-account-mail' }], total: 1 });
    expect(other.getStarredEmails).not.toHaveBeenCalled();
    expect(h.storage.getFolder).not.toHaveBeenCalled();
  });
});

describe('restoreEmailsFromTrash', () => {
  const folders = [
    { id: 'inbox', path: 'INBOX', name: 'Inbox' },
    { id: 'all', path: '[Gmail]/All Mail', name: 'All Mail' },
    { id: 'trash', path: '[Gmail]/Trash', name: 'Trash', specialUse: '\\Trash' },
  ];

  it('moves a secondary Trash copy using its Trash UID and removes the hiding tag', async () => {
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getEmail.mockResolvedValue({
      id: 'e1', folderId: 'all', uid: 77 as number | null, messageId: '<e1@example.com>',
      tags: '|[Gmail]/All Mail|[Gmail]/Trash|promotions|',
    });
    h.syncEngine.fetchUidByMessageId.mockResolvedValue(55);

    const result = await restoreEmailsFromTrash(h.storage as never, h.syncEngine as never, ['e1']);

    expect(result).toEqual({ restoredIds: ['e1'], failedIds: [] });
    expect(h.syncEngine.fetchUidByMessageId).toHaveBeenCalledWith('[Gmail]/Trash', '<e1@example.com>');
    expect(h.syncEngine.move).toHaveBeenCalledWith('[Gmail]/Trash', 55, 'INBOX', 'e1', TAKES_BACK);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', {
      folderId: 'inbox', tags: '|[Gmail]/All Mail|promotions|INBOX|', uid: null,
    });
  });

  it('has the row ready for the queue to remap and keeps the destination UID after success', async () => {
    h.storage.getFolders.mockResolvedValue(folders);
    const row = {
      id: 'e1', folderId: 'all', uid: 77 as number | null, messageId: '<e1@example.com>',
      tags: '|[Gmail]/All Mail|[Gmail]/Trash|',
    };
    h.storage.getEmail.mockImplementation(async () => ({ ...row }));
    h.storage.updateEmail.mockImplementation(async (_id: string, patch: any) => {
      // Folder changes leave UID NULL until the queue remaps by row identity.
      if (patch.folderId && patch.folderId !== row.folderId && patch.uid === undefined) row.uid = null;
      Object.assign(row, patch);
    });
    h.syncEngine.fetchUidByMessageId.mockResolvedValue(55);
    h.syncEngine.move.mockImplementation(queueAnswers((_src: string, _sourceUid: number, _dest: string, emailId: string) => {
      if (row.folderId === 'inbox' && row.id === emailId) row.uid = 900;
      return 'success';
    }));

    expect(await restoreEmailsFromTrash(h.storage as never, h.syncEngine as never, ['e1']))
      .toEqual({ restoredIds: ['e1'], failedIds: [] });
    expect(row.folderId).toBe('inbox');
    expect(row.uid).toBe(900); // queue's remap survived; no later patch overwrote it
    expect(row.tags).toBe('|[Gmail]/All Mail|INBOX|');
  });

  it('keeps a secondary Trash row in place when offline (its primary UID is not a Trash UID)', async () => {
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getEmail.mockResolvedValue({
      id: 'e1', folderId: 'all', uid: 77, messageId: '<e1@example.com>',
      tags: '|[Gmail]/All Mail|[Gmail]/Trash|',
    });
    h.syncEngine.isConnected.mockReturnValue(false);

    expect(await restoreEmailsFromTrash(h.storage as never, h.syncEngine as never, ['e1']))
      .toEqual({ restoredIds: [], failedIds: ['e1'] });
    expect(h.syncEngine.move).not.toHaveBeenCalled();
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  it('restores only Trash members and leaves a live sibling untouched', async () => {
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getEmail.mockImplementation(async (id: string) => id === 'trash-mail'
      ? { id, folderId: 'trash', uid: 9, tags: '|[Gmail]/Trash|' }
      : { id, folderId: 'inbox', uid: 10, tags: '|INBOX|' });

    expect(await restoreEmailsFromTrash(h.storage as never, h.syncEngine as never, ['trash-mail', 'live-mail']))
      .toEqual({ restoredIds: ['trash-mail'], failedIds: ['live-mail'] });
    expect(h.syncEngine.move).toHaveBeenCalledTimes(1);
    expect(h.syncEngine.move).toHaveBeenCalledWith('[Gmail]/Trash', 9, 'INBOX', 'trash-mail', TAKES_BACK);
    expect(h.storage.updateEmail).toHaveBeenCalledTimes(1);
  });

  it('restores the exact Trash placement when the server move fails', async () => {
    h.storage.getFolders.mockResolvedValue(folders);
    const row = { id: 'e1', folderId: 'trash', uid: 9, tags: '|[Gmail]/Trash|' };
    h.storage.getEmail.mockImplementation(async () => ({ ...row }));
    h.storage.updateEmail.mockImplementation(async (_id: string, patch: any) => { Object.assign(row, patch); });
    h.syncEngine.move.mockImplementation(queueAnswers(() => { throw new Error('NO permission'); }));

    expect(await restoreEmailsFromTrash(h.storage as never, h.syncEngine as never, ['e1']))
      .toEqual({ restoredIds: [], failedIds: ['e1'] });
    expect(h.storage.updateEmail).toHaveBeenCalledTimes(2); // local placement, then rollback
    expect(row).toEqual({ id: 'e1', folderId: 'trash', uid: 9, tags: '|[Gmail]/Trash|' });
  });

  it('keeps a queued restore in Inbox with no foreign Trash UID', async () => {
    h.storage.getFolders.mockResolvedValue(folders);
    const row = { id: 'e1', folderId: 'trash', uid: 9 as number | null, tags: '|[Gmail]/Trash|' };
    h.storage.getEmail.mockImplementation(async () => ({ ...row }));
    h.storage.updateEmail.mockImplementation(async (_id: string, patch: any) => { Object.assign(row, patch); });
    h.syncEngine.isConnected.mockReturnValue(false);
    h.syncEngine.move.mockImplementation(queueAnswers('queued'));

    expect(await restoreEmailsFromTrash(h.storage as never, h.syncEngine as never, ['e1']))
      .toEqual({ restoredIds: ['e1'], failedIds: [] });
    expect(h.syncEngine.move).toHaveBeenCalledWith('[Gmail]/Trash', 9, 'INBOX', 'e1', TAKES_BACK);
    expect(row).toEqual({ id: 'e1', folderId: 'inbox', uid: null, tags: '|INBOX|' });
  });

  it.each([true, false])('does not locally restore a queued delete whose Trash UID is unresolved (connected=%s)', async (connected) => {
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getEmail.mockResolvedValue({
      id: 'queued-delete', folderId: 'trash', uid: null,
      messageId: '<pending@example.com>', tags: '|[Gmail]/Trash|',
    });
    h.syncEngine.isConnected.mockReturnValue(connected);
    h.syncEngine.fetchUidByMessageId.mockResolvedValue(null);

    expect(await restoreEmailsFromTrash(h.storage as never, h.syncEngine as never, ['queued-delete']))
      .toEqual({ restoredIds: [], failedIds: ['queued-delete'] });
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
    expect(h.syncEngine.move).not.toHaveBeenCalled();
  });
});

describe('emails:fetchBodiesBatch', () => {
  it('bails early when the connection is down', async () => {
    h.syncEngine.isConnected.mockReturnValue(false);
    await expect(fetchBodiesBatch()(null, ['a'])).resolves.toEqual({ success: false, error: 'Not connected to IMAP' });
    expect(h.syncEngine.fetchBody).not.toHaveBeenCalled();
  });

  it('fetches, streams body:fetched, and returns the fetched ids', async () => {
    h.storage.getEmail.mockImplementation(async (id: string) => ({ id, rawBody: null, folderId: 'f', uid: 1 }));
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: 'r', cleanBody: 'c', contentType: 'text/html' });

    const res = await fetchBodiesBatch()(null, ['a', 'b']);
    expect(res.success).toBe(true);
    expect([...res.data].sort()).toEqual(['a', 'b']);
    expect(h.mainWindow.webContents.send).toHaveBeenCalledTimes(2);
    expect(h.mainWindow.webContents.send).toHaveBeenCalledWith('body:fetched', expect.objectContaining({ id: 'a' }));
  });

  // Breaks: the window keeps the sync's guess ("no file"), and the paperclip of a mail with a
  // file in it is missing until the list is read again.
  it.each([
    ['emails:fetchBodiesBatch', ['a']],
    ['emails:downloadBodies', 10],
  ])('%s tells the window which files the body had', async (channel, argument) => {
    const files = { hasAttachments: true, attachmentCount: 1, attachmentNames: '["Report.pdf"]', attachmentSizes: '[9]' };
    h.storage.getEmail.mockResolvedValue({ id: 'a', rawBody: null, folderId: 'f', uid: 1, hasAttachments: false, attachmentCount: 0, attachmentNames: null, attachmentSizes: null });
    Object.assign(h.storage, { getEmailIdsWithoutBody: () => ['a'] });
    Object.assign(h.mainWindow, { isDestroyed: () => false });
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: 'r', cleanBody: 'c', contentType: 'html', source: 's', files });
    await h.handlers.get(channel)!(null, argument);
    expect(h.mainWindow.webContents.send).toHaveBeenCalledWith('body:fetched', { id: 'a', folderId: 'f', uid: 1, rawBody: 'r', cleanBody: 'c', contentType: 'html', bodyEmpty: false, ...files });
  });

  // Breaks: a mail that is only a scan, downloaded with the list or by the
  // background download, opens as a blank page until the app is started again.
  it.each([
    ['emails:fetchBodiesBatch', [['a']]],
    ['emails:downloadBodies', [10]],
  ])('%s tells the window that a message has no text', async (channel, args) => {
    Object.assign(h.storage, { getEmailIdsWithoutBody: () => ['a'] });
    Object.assign(h.mainWindow, { isDestroyed: () => false });
    h.storage.getEmail.mockResolvedValue({ id: 'a', rawBody: null, folderId: 'f', uid: 1 });
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: '\n', cleanBody: '', contentType: 'html', bodyEmpty: true });

    expect(await h.handlers.get(channel)!(null, ...args)).toMatchObject({ success: true });
    expect(h.mainWindow.webContents.send).toHaveBeenCalledWith('body:fetched', expect.objectContaining({ id: 'a', rawBody: '\n', bodyEmpty: true }));
  });

  it('reuses an already-downloaded body without hitting the server', async () => {
    h.storage.getEmail.mockResolvedValue({ id: 'a', rawBody: 'already-here' });
    const res = await fetchBodiesBatch()(null, ['a']);
    expect(res.data).toEqual(['a']);
    expect(h.syncEngine.fetchBody).not.toHaveBeenCalled();
  });

  // Breaks (LT-039): the background download was faster than the list, whose rows then stay
  // without a preview line: the answer names ids only, and the text is never sent.
  it('sends the window a text that is stored already', async () => {
    h.storage.getEmail.mockResolvedValue({ id: 'a', rawBody: '<p>here</p>', cleanBody: 'here', contentType: 'html', subject: 'not needed', hasAttachments: true, attachmentNames: '["a.pdf"]' });
    await fetchBodiesBatch()(null, ['a']);
    expect(h.mainWindow.webContents.send.mock.calls).toEqual([
      ['body:fetched', { id: 'a', rawBody: '<p>here</p>', cleanBody: 'here', contentType: 'html', bodyEmpty: false, hasAttachments: true, attachmentNames: '["a.pdf"]' }],
    ]);
  });

  it('on a mid-batch connection drop: no bodies returned, ONE aggregated warn naming the cause', async () => {
    h.storage.getEmail.mockImplementation(async (id: string) => ({ id, rawBody: null, folderId: 'f', uid: 1 }));
    h.syncEngine.fetchBody.mockRejectedValue(new Error('Connection not available'));

    const res = await fetchBodiesBatch()(null, ['a', 'b', 'c']);
    expect(res.success).toBe(true);
    expect(res.data).toEqual([]); // nothing succeeded
    const warns = batchWarns();
    expect(warns).toHaveLength(1); // one aggregated line, NOT one per email
    expect(warns[0]).toContain('connection lost mid-batch');
    expect(warns[0]).toMatch(/3\/3/); // count surfaced
  });

  it('a non-connection failure aggregates too, but is NOT flagged as a connection drop', async () => {
    h.storage.getEmail.mockImplementation(async (id: string) => ({ id, rawBody: null, folderId: 'f', uid: 1 }));
    h.syncEngine.fetchBody.mockRejectedValue(new Error('parse failed'));

    const res = await fetchBodiesBatch()(null, ['a', 'b']);
    expect(res.data).toEqual([]);
    const warns = batchWarns();
    expect(warns).toHaveLength(1);
    expect(warns[0]).not.toContain('connection lost');
    // Changed deliberately (log privacy): the first reason is surfaced as its
    // cause (code or class), never its message, which can quote the server.
    expect(warns[0]).not.toContain('parse failed');
    expect(warns[0]).toContain(': Error');
  });

  it('no warn at all when every body fetches cleanly', async () => {
    h.storage.getEmail.mockImplementation(async (id: string) => ({ id, rawBody: null, folderId: 'f', uid: 1 }));
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: 'r', cleanBody: 'c', contentType: 'text/html' });
    await fetchBodiesBatch()(null, ['a', 'b']);
    expect(batchWarns()).toHaveLength(0);
  });
});

describe('emails:bulkAction — deletion acknowledgements', () => {
  const bulkAction = () => h.handlers.get('emails:bulkAction')!;
  const folders = [
    { id: 'inbox', path: 'INBOX' },
    { id: 'all', path: '[Gmail]/All Mail' },
    { id: 'promotions', path: 'Sarv Inbox/Promotions' },
    { id: 'trash', path: '[Gmail]/Trash', specialUse: '\\Trash' },
  ];
  /** Answers the stored rows, as the writes of the action leave them: a refused one is taken back from what stands there. */
  const seed = (rows: any[]) => {
    const stored = new Map(rows.map((row) => [row.id, { ...row }]));
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getEmailsByIds.mockResolvedValue(rows);
    h.storage.getEmail.mockImplementation(async (id: string) => stored.get(id));
    h.storage.updateEmail.mockImplementation(async (id: string, patch: any) => { Object.assign(stored.get(id)!, patch); });
    return stored;
  };

  it('acknowledges all 25 across immediate and queued source groups', async () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, folderId: 'all', uid: i + 1, tags: '|[Gmail]/All Mail|' })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `b${i}`, folderId: 'inbox', uid: i + 1, tags: '|INBOX|' })),
      ...Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, folderId: 'promotions', uid: i + 1, tags: '|Sarv Inbox/Promotions|' })),
    ];
    seed(rows);
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers((path: string) => path === '[Gmail]/All Mail' ? 'success' : 'queued'));

    const result = await bulkAction()(null, rows.map((e) => e.id), 'delete');

    expect(result.success).toBe(true);
    expect(result.data.processedIds).toEqual(rows.map((e) => e.id));
    expect(result.data.queuedIds).toEqual(rows.slice(10).map((e) => e.id));
    expect(result.data.failedIds).toEqual([]);
    expect(h.syncEngine.bulkMoveToTrash).toHaveBeenCalledTimes(3);
    for (const row of rows.slice(10)) {
      expect(h.storage.updateEmail).toHaveBeenCalledWith(row.id, expect.objectContaining({ folderId: 'trash', uid: null }));
    }
  });

  it('reports missing, UID-less and unknown-folder rows instead of hiding them', async () => {
    seed([
      { id: 'ok', folderId: 'inbox', uid: 1, tags: '|INBOX|' },
      { id: 'no-uid', folderId: 'inbox', uid: null, tags: '|INBOX|' },
      { id: 'no-folder', folderId: 'gone', uid: 2, tags: '|gone|' },
    ]);
    const result = await bulkAction()(null, ['ok', 'no-uid', 'no-folder', 'missing'], 'delete');

    expect(result.success).toBe(false);
    expect(result.data.processedIds).toEqual(['ok']);
    expect(result.data.failedIds).toEqual(expect.arrayContaining(['missing', 'no-folder', 'no-uid']));
    expect(result.data.failedIds).toHaveLength(3);
    expect(h.syncEngine.bulkMoveToTrash).toHaveBeenCalledWith('INBOX', [1], ['ok'], TAKES_BACK);
    expect(h.storage.updateEmail).toHaveBeenCalledTimes(1);
  });

  it('rolls back only the failed source group and continues the remaining group', async () => {
    const row = { id: 'failed', folderId: 'inbox', uid: 9, tags: '|INBOX|promotions|' };
    seed([row, { id: 'ok', folderId: 'all', uid: 10, tags: '|[Gmail]/All Mail|' }]);
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers((path: string) => {
      if (path === 'INBOX') throw new Error('NO refused');
      return 'success';
    }));

    const result = await bulkAction()(null, ['failed', 'ok'], 'delete');

    expect(result.data).toEqual({ processedIds: ['ok'], queuedIds: [], failedIds: ['failed'] });
    expect(h.storage.updateEmail).toHaveBeenCalledWith('failed', {
      folderId: 'inbox', uid: 9, tags: '|INBOX|promotions|',
    });
  });

  // Breaks: a delete that could not be written down moves the mail here alone,
  // and the next sync brings it back; or the server is blamed for a full disk.
  it('changes nothing when the move could not be stored', async () => {
    seed([{ id: 'e1', folderId: 'inbox', uid: 9, tags: '|INBOX|' }]);
    h.syncEngine.bulkMoveToTrash.mockRejectedValue(new Error('queue write failed'));

    const result = await bulkAction()(null, ['e1'], 'delete');

    expect(result).toEqual({ success: false, data: { processedIds: [], queuedIds: [], failedIds: ['e1'] } });
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  it('keeps the destination UID remapped by the queue', async () => {
    const row = { id: 'e1', folderId: 'inbox', uid: 9 as number | null, tags: '|INBOX|' };
    seed([row]);
    h.storage.updateEmail.mockImplementation(async (_id: string, patch: any) => { Object.assign(row, patch); });
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers((_path: string, _uids: number[], emailIds: string[]) => {
      if (row.folderId === 'trash' && row.id === emailIds[0]) row.uid = 500;
      return 'success';
    }));

    expect((await bulkAction()(null, ['e1'], 'delete')).data.processedIds).toEqual(['e1']);
    expect(row).toEqual({ id: 'e1', folderId: 'trash', uid: 500, tags: '|[Gmail]/Trash|' });
  });

  it.each(['no engine', 'no trash folder'])('leaves rows in place with %s', async (condition) => {
    seed([{ id: 'e1', folderId: 'inbox', uid: 9, tags: '|INBOX|' }]);
    if (condition === 'no engine') h.engineAvailable = false;
    else h.storage.getFolders.mockResolvedValue(folders.filter((f) => f.id !== 'trash'));

    const result = await bulkAction()(null, ['e1'], 'delete');

    expect(result.data).toEqual({ processedIds: [], queuedIds: [], failedIds: ['e1'] });
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
    expect(h.syncEngine.bulkMoveToTrash).not.toHaveBeenCalled();
  });

  it('leaves Trash intact when a confirmed permanent-delete enqueue fails', async () => {
    seed([{ id: 'e1', folderId: 'trash', uid: 9, tags: '|[Gmail]/Trash|' }]);
    h.syncEngine.bulkDelete.mockRejectedValue(new Error('queue write failed'));

    const result = await bulkAction()(null, ['e1'], 'delete', undefined, true);

    expect(result.data.failedIds).toEqual(['e1']);
    expect(h.storage.deleteEmails).not.toHaveBeenCalled();
  });

  it('keeps an accepted permanent delete acknowledged if local cleanup fails', async () => {
    seed([{ id: 'e1', folderId: 'trash', uid: 9, tags: '|[Gmail]/Trash|' }]);
    h.syncEngine.bulkDelete.mockResolvedValue('queued');
    h.storage.deleteEmails.mockRejectedValue(new Error('local write failed'));

    const result = await bulkAction()(null, ['e1'], 'delete', undefined, true);

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ processedIds: ['e1'], queuedIds: ['e1'], failedIds: [] });
  });

  it('does not do fallible UID cleanup after a queued trash request is accepted', async () => {
    seed([{ id: 'e1', folderId: 'inbox', uid: 9, tags: '|INBOX|' }]);
    h.syncEngine.bulkMoveToTrash.mockResolvedValue('queued');
    // A second write would have failed and rolled back a move already persisted.
    h.storage.updateEmail.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('later write failed'));

    const result = await bulkAction()(null, ['e1'], 'delete');

    expect(result.data).toEqual({ processedIds: ['e1'], queuedIds: ['e1'], failedIds: [] });
    expect(h.storage.updateEmail).toHaveBeenCalledTimes(1);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', {
      folderId: 'trash', tags: '|[Gmail]/Trash|', uid: null,
    });
  });

  it('does not acknowledge a delete before its queue operation completes', async () => {
    seed([{ id: 'e1', folderId: 'inbox', uid: 9, tags: '|INBOX|' }]);
    let complete!: (result: string) => void;
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers(() => new Promise((resolve) => { complete = resolve; })));
    let acknowledged = false;
    const pending = bulkAction()(null, ['e1', 'e1'], 'delete').then((result: any) => {
      acknowledged = true;
      return result;
    });
    await vi.waitFor(() => expect(h.syncEngine.bulkMoveToTrash).toHaveBeenCalled());
    expect(acknowledged).toBe(false);
    complete('queued');
    expect((await pending).data).toEqual({ processedIds: ['e1'], queuedIds: ['e1'], failedIds: [] });
  });

  it('reports all 25 local placements before the slow server move acknowledges them', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `e${index}`, folderId: 'inbox', uid: index + 1, tags: '|INBOX|promotions|',
    }));
    seed(rows);
    let complete!: (result: string) => void;
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers(() => new Promise((resolve) => { complete = resolve; })));
    let progressWrites: Array<[string, any]> = [];
    let answeredAtProgress = false;
    const send = vi.fn(() => {
      progressWrites = h.storage.updateEmail.mock.calls.map(([id, patch]) => [id, { ...patch }]);
      answeredAtProgress = complete !== undefined;
    });
    let acknowledged = false;
    const pending = bulkAction()({ sender: { send } }, rows.map((row) => row.id), 'delete', undefined, false, 'bulk-25')
      .then((result: any) => {
        acknowledged = true;
        return result;
      });

    await vi.waitFor(() => expect(h.syncEngine.bulkMoveToTrash).toHaveBeenCalled());
    expect(send).toHaveBeenCalledExactlyOnceWith('emails:bulkActionProgress', {
      requestId: 'bulk-25', action: 'delete', accountId: undefined, emailIds: rows.map((row) => row.id),
    });
    expect(progressWrites).toEqual(rows.map((row) => [row.id, {
      folderId: 'trash', uid: null, tags: '|promotions|[Gmail]/Trash|',
    }]));
    expect(answeredAtProgress).toBe(false); // the server had not even been told
    expect(acknowledged).toBe(false);
    complete('queued');
    expect((await pending).data).toEqual({
      processedIds: rows.map((row) => row.id), queuedIds: rows.map((row) => row.id), failedIds: [],
    });
  });

  it('restores local rows when the server move fails after progress was reported', async () => {
    const originals = [
      { id: 'e1', folderId: 'inbox', uid: 9, tags: '|INBOX|promotions|' },
      { id: 'e2', folderId: 'inbox', uid: 10, tags: '|INBOX|promotions|' },
    ];
    const localRows = seed(originals);
    let complete!: (result: string) => void;
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers(() => new Promise((resolve) => { complete = resolve; })));
    const send = vi.fn();
    const pending = bulkAction()({ sender: { send } }, ['e1', 'e2'], 'delete', undefined, false, 'bulk-failed');

    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect([...localRows.values()].map((row) => row.folderId)).toEqual(['trash', 'trash']);
    complete('failed');
    expect((await pending).data).toEqual({ processedIds: [], queuedIds: [], failedIds: ['e1', 'e2'] });
    expect([...localRows.values()]).toEqual(originals);
  });

  it('keeps an accepted move when the requesting renderer closes before progress delivery', async () => {
    seed([{ id: 'e1', folderId: 'inbox', uid: 9, tags: '|INBOX|promotions|' }]);
    const send = vi.fn(() => { throw new Error('WebContents was destroyed'); });

    const result = await bulkAction()({ sender: { send } }, ['e1'], 'delete', undefined, false, 'bulk-closed');

    expect(send).toHaveBeenCalledOnce();
    expect(result.data).toEqual({ processedIds: ['e1'], queuedIds: [], failedIds: [] });
    expect(h.syncEngine.bulkMoveToTrash).toHaveBeenCalledWith('INBOX', [9], ['e1'], TAKES_BACK);
    expect(h.storage.updateEmail).toHaveBeenCalledTimes(1);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', {
      folderId: 'trash', uid: null, tags: '|promotions|[Gmail]/Trash|',
    });
  });

  it('only reports progress for a request that opts in and has a sender', async () => {
    seed([{ id: 'e1', folderId: 'inbox', uid: 9, tags: '|INBOX|' }]);
    const send = vi.fn();

    expect((await bulkAction()({ sender: { send } }, ['e1'], 'delete')).data.processedIds).toEqual(['e1']);
    expect(send).not.toHaveBeenCalled();
    expect((await bulkAction()(null, ['e1'], 'delete', undefined, false, 'bulk-no-sender')).data.processedIds).toEqual(['e1']);
  });
});

/**
 * emails:bulkAction — the FLAG ops (markRead / markUnread / star / unstar).
 *
 * What breaks if this block fails, REPORTED FROM THE FIELD: "I apply the unread
 * filter, mark 20+ mails as read, and when I come back many of them are unread
 * again."
 *
 * The four flag branches used to wrap their IMAP call in
 * `if (syncEngine?.isConnected())`. When that read false the local rows were
 * still marked read but NO `pending_operations` row was written, and that costs
 * twice over:
 *
 *   1. the flag never reaches the server, and
 *   2. syncFlags' pending-UID guard — the ONLY thing that protects a local flag
 *      from the server-wins CONDSTORE reconcile — never covers those UIDs.
 *
 * So the next reconcile authoritatively flipped all of them back to unread,
 * with no error and no log line anywhere. The queue already handles the offline
 * case itself (it persists the op and replays it on reconnect), so the gate
 * bought nothing. Every non-flag branch was fixed earlier; these four were
 * missed.
 */
describe('emails:bulkAction — flag ops must reach the operation queue', () => {
  const bulkAction = () => h.handlers.get('emails:bulkAction')!;

  const seed = (tags: string) => {
    let rows = [
      { id: 'e1', uid: 11, folderId: 'f1', tags, fromAddress: 'a@x.com' },
      { id: 'e2', uid: 12, folderId: 'f1', tags, fromAddress: 'b@x.com' },
    ];
    h.storage.getFolders.mockResolvedValue([{ id: 'f1', path: 'INBOX' }]);
    h.storage.getEmailsByIds.mockImplementation(async (ids: string[]) => rows.filter((row) => ids.includes(row.id)));
    h.storage.bulkUpdateTags.mockImplementation(async (updates: Array<{ id: string; tags: string }>) => {
      rows = rows.map((row) => ({ ...row, tags: updates.find((update) => update.id === row.id)?.tags ?? row.tags }));
    });
  };

  const cases = [
    { action: 'markRead', tags: '|INBOX|', engineMethod: 'bulkMarkAsRead' as const },
    { action: 'markUnread', tags: '|INBOX|read|', engineMethod: 'bulkMarkAsUnread' as const },
    { action: 'star', tags: '|INBOX|', engineMethod: 'bulkStar' as const },
    { action: 'unstar', tags: '|INBOX|starred|', engineMethod: 'bulkUnstar' as const },
  ];

  for (const { action, tags, engineMethod } of cases) {
    // Breaks: this action is applied locally and then silently reverted by the
    // next server reconcile — for star/unstar exactly as for read.
    it(`${action} enqueues the IMAP op even while DISCONNECTED`, async () => {
      seed(tags);
      h.syncEngine.isConnected.mockReturnValue(false);

      const res = await bulkAction()(null, ['e1', 'e2'], action);

      expect(res.success).toBe(true);
      expect(h.storage.bulkUpdateTags).toHaveBeenCalledTimes(1);      // local change applied
      expect(h.syncEngine[engineMethod]).toHaveBeenCalledWith('INBOX', [11, 12], ['e1', 'e2'], TAKES_BACK);
    });

    // Breaks: the online path regresses while fixing the offline one.
    it(`${action} still enqueues the IMAP op while connected`, async () => {
      seed(tags);
      h.syncEngine.isConnected.mockReturnValue(true);

      await bulkAction()(null, ['e1', 'e2'], action);

      expect(h.syncEngine[engineMethod]).toHaveBeenCalledWith('INBOX', [11, 12], ['e1', 'e2'], TAKES_BACK);
    });
  }

  // CHANGED (mail-list-3): a queue that could not store the flag used to be
  // answered as success. The server never hears of it and the next sync flips
  // the rows back days later. Breaks: that silence returns, the rows keep a
  // state the server does not have, the sender keeps a "read" that was taken
  // back, or the user's choice is learned from.
  it.each([
    ['could not be stored', () => h.syncEngine.bulkMarkAsRead.mockRejectedValue(new Error('queue write failed'))],
    ['was refused by the server', () => h.syncEngine.bulkMarkAsRead.mockResolvedValue('failed' as never)],
  ])('a flag change that %s is put back and answered as failed', async (_what, refuse) => {
    seed('|INBOX|');
    h.syncEngine.isConnected.mockReturnValue(false);
    refuse();

    const res = await bulkAction()(null, ['e1', 'e2'], 'markRead');

    expect(res).toMatchObject({ success: false, data: { processedIds: [], failedIds: ['e1', 'e2'] } });
    expect(h.storage.bulkUpdateTags).toHaveBeenLastCalledWith([
      { id: 'e1', tags: '|INBOX|', fromAddress: 'a@x.com', wasRead: true, nowRead: false },
      { id: 'e2', tags: '|INBOX|', fromAddress: 'b@x.com', wasRead: true, nowRead: false },
    ]);
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  // Breaks: with no engine at all (account still initialising) the handler
  // throws instead of at least applying the local change.
  it('applies the local change when there is no sync engine to enqueue onto', async () => {
    seed('|INBOX|');
    h.engineAvailable = false;

    const res = await bulkAction()(null, ['e1', 'e2'], 'markRead');

    expect(res.success).toBe(true);
    expect(h.storage.bulkUpdateTags).toHaveBeenCalledTimes(1);
  });
});

describe('manual mail actions teach from the captured mailbox and successful changes', () => {
  const bulk = () => h.handlers.get('emails:bulkAction')!;
  const folders = [
    { id: 'inbox', path: 'INBOX' }, { id: 'other', path: 'Other' },
    { id: 'archive', path: 'Archive', specialUse: '\\Archive' },
    { id: 'trash', path: 'Trash', specialUse: '\\Trash' },
  ];
  const row = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, uid: 11, folderId: 'inbox', tags: '|INBOX|', threadId: `thread-${id}`, fromAddress: 'offers@example.test', ...overrides,
  });
  const seed = (rows: ReturnType<typeof row>[]) => {
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getFolder.mockImplementation(async (id: string) => folders.find(folder => folder.id === id));
    h.storage.getEmailsByIds.mockResolvedValue(rows);
    h.storage.getEmail.mockImplementation(async (id: string) => rows.find(email => email.id === id));
  };

  it('logs each accepted bulk trash row once and skips missing, UID-less and failed groups', async () => {
    seed([row('ok'), row('queued', { folderId: 'other', tags: '|Other|' }), row('failed', { folderId: 'archive' }), row('no-uid', { uid: null })]);
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers((folder: string) => folder === 'Archive' ? 'failed' : folder === 'Other' ? 'queued' : 'success'));
    await bulk()(null, ['ok', 'ok', 'queued', 'failed', 'no-uid', 'missing'], 'delete');
    expect(h.logUserAction.mock.calls.map(call => call.slice(0, 2))).toEqual([['ok', 'delete'], ['queued', 'delete']]);
    for (const call of h.logUserAction.mock.calls) {
      expect(call[2]).toMatchObject({ source: 'user', senderAddress: 'offers@example.test', actionValue: JSON.stringify({ destination: 'Trash' }) });
      expect(call[3]).toBe(h.storage);
    }
    // The central logger owns this aggregate. Updating it again here doubles
    // deletion counts and makes categorization learn from inflated evidence.
    expect(h.storage.upsertSenderStats).not.toHaveBeenCalled();
  });

  it('does not record a bulk delete before the server or durable queue accepts it', async () => {
    seed([row('e1')]);
    let accept!: (outcome: string) => void;
    h.syncEngine.bulkMoveToTrash.mockImplementation(queueAnswers(() => new Promise(resolve => { accept = resolve; })));
    const pending = bulk()(null, ['e1'], 'delete');
    await vi.waitFor(() => expect(h.syncEngine.bulkMoveToTrash).toHaveBeenCalled());
    expect(h.logUserAction).not.toHaveBeenCalled();
    accept('queued');
    await pending;
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('e1', 'delete', expect.objectContaining({ source: 'user' }), h.storage);
  });

  it('records an accepted permanent deletion before removing its source metadata', async () => {
    seed([row('e1', { folderId: 'trash', tags: '|Trash|' })]);
    await bulk()(null, ['e1', 'e1'], 'delete', undefined, true);
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('e1', 'delete', expect.objectContaining({ actionValue: JSON.stringify({ permanent: true, destination: 'Trash' }) }), h.storage);
    expect(h.logUserAction.mock.invocationCallOrder[0]).toBeLessThan(h.storage.deleteEmails.mock.invocationCallOrder[0]);
    expect(h.storage.upsertSenderStats).not.toHaveBeenCalled();
  });

  it('does not record a permanent deletion whose enqueue failed', async () => {
    seed([row('e1', { folderId: 'trash', tags: '|Trash|' })]);
    h.syncEngine.bulkDelete.mockRejectedValue(new Error('queue unavailable'));
    await bulk()(null, ['e1'], 'delete', undefined, true);
    expect(h.logUserAction).not.toHaveBeenCalled();
    expect(h.storage.deleteEmails).not.toHaveBeenCalled();
  });

  it('logs a real bulk archive in its named account even if the user switches during the queue request', async () => {
    seed([row('changed'), row('already-archived', { folderId: 'archive', tags: '|Archive|' })]);
    h.namedStorage = h.storage;
    let accept!: (outcome: string) => void;
    h.syncEngine.bulkArchive.mockImplementation(queueAnswers(() => new Promise(resolve => { accept = resolve; })));
    const pending = bulk()(null, ['changed', 'already-archived'], 'archive', 'other-account');
    await vi.waitFor(() => expect(h.syncEngine.bulkArchive).toHaveBeenCalled());
    h.activeStorage = { wrongMailbox: true };
    accept('queued');
    await pending;
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('changed', 'archive', expect.objectContaining({ source: 'user', actionValue: JSON.stringify({ destination: 'Archive' }) }), h.storage);
    expect(h.syncEngine.bulkArchive).toHaveBeenCalledOnce();
  });

  it.each(['failed enqueue', 'failed local update', 'missing destination'])('does not learn an archive with %s', async cause => {
    seed([row('e1')]);
    if (cause === 'failed enqueue') h.syncEngine.bulkArchive.mockResolvedValue('failed');
    if (cause === 'failed local update') h.storage.updateEmail.mockRejectedValue(new Error('write failed'));
    if (cause === 'missing destination') h.storage.getFolders.mockResolvedValue(folders.filter(folder => folder.id !== 'archive'));
    await bulk()(null, ['e1'], 'archive');
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'markRead', type: 'read', changed: '|INBOX|', unchanged: '|INBOX|read|', queue: 'bulkMarkAsRead' as const },
    { action: 'markUnread', type: 'unread', changed: '|INBOX|read|', unchanged: '|INBOX|', queue: 'bulkMarkAsUnread' as const },
    { action: 'star', type: 'star', changed: '|INBOX|', unchanged: '|INBOX|starred|', queue: 'bulkStar' as const },
    { action: 'unstar', type: 'unstar', changed: '|INBOX|starred|', unchanged: '|INBOX|', queue: 'bulkUnstar' as const },
  ])('logs only changed bulk $action rows and sends only their UIDs', async ({ action, type, changed, unchanged, queue }) => {
    seed([row('changed', { uid: 12, tags: changed }), row('unchanged', { uid: 13, tags: unchanged })]);
    await bulk()(null, ['changed', 'changed', 'unchanged'], action);
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('changed', type, expect.objectContaining({ source: 'user' }), h.storage);
    expect(h.syncEngine[queue]).toHaveBeenCalledExactlyOnceWith('INBOX', [12], ['changed'], TAKES_BACK);
  });

  it.each(['local update', 'queue rejection', 'failed queue receipt'])('does not learn a read action after a failed %s', async cause => {
    seed([row('e1')]);
    if (cause === 'local update') h.storage.bulkUpdateTags.mockRejectedValue(new Error('write failed'));
    if (cause === 'queue rejection') h.syncEngine.bulkMarkAsRead.mockRejectedValue(new Error('queue failed'));
    if (cause === 'failed queue receipt') h.syncEngine.bulkMarkAsRead.mockResolvedValue('failed');
    await bulk()(null, ['e1'], 'markRead');
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  it('captures the correct mailbox for individual read actions while the active account changes', async () => {
    seed([row('e1')]);
    h.namedStorage = h.storage;
    let accept!: (outcome: string) => void;
    h.syncEngine.markAsRead.mockReturnValue(new Promise(resolve => { accept = resolve; }));
    const pending = h.handlers.get('emails:markRead')!(null, 'e1', true, 'other-account');
    await vi.waitFor(() => expect(h.syncEngine.markAsRead).toHaveBeenCalled());
    h.activeStorage = { wrongMailbox: true };
    accept('queued');
    await pending;
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('e1', 'read', expect.objectContaining({ senderAddress: 'offers@example.test' }), h.storage);
  });

  it.each([
    { channel: 'emails:markRead', tags: '|INBOX|read|' },
    { channel: 'emails:markStarred', tags: '|INBOX|starred|' },
  ])('does not learn a no-op from $channel', async ({ channel, tags }) => {
    seed([row('e1', { tags })]);
    await h.handlers.get(channel)!(null, 'e1', true);
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  it('logs a direct Trash action once, when its Undo time is over, without a separate aggregate increment', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const mail = row('e1');
    seed([mail]);
    h.storage.updateEmail.mockImplementation(async (_id: string, patch: object) => { Object.assign(mail, patch); });
    await h.handlers.get('emails:moveToTrash')!(null, 'e1');
    // Not yet: an undone delete must not teach that the sender is unwanted.
    expect(h.logUserAction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1000);
    vi.useRealTimers();
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('e1', 'delete', expect.objectContaining({ actionValue: JSON.stringify({ destination: 'Trash' }) }), h.storage);
    expect(h.storage.upsertSenderStats).not.toHaveBeenCalled();
  });

  it('refuses to teach or remove a directly deleted message when its queue request is rejected', async () => {
    seed([row('e1', { folderId: 'trash', tags: '|Trash|' })]);
    h.syncEngine.operationQueue.hold.mockRejectedValue(new Error('disk full'));
    const result = await h.handlers.get('emails:delete')!(null, 'e1', undefined, true);
    expect(result.success).toBe(false);
    expect(h.syncEngine.operationQueue.hold).toHaveBeenCalledOnce(); // it got as far as the queue
    expect(h.logUserAction).not.toHaveBeenCalled();
    expect(h.storage.deleteEmail).not.toHaveBeenCalled();
  });
});

/**
 * emails:delete — a permanent delete needs Trash AND the user's confirmation.
 *
 * This channel used to expunge any row it was named, in any folder, with no
 * confirmation flag at all: one renderer bug (or a stale `inTrash`) away from
 * destroying live mail with no Undo. It now matches the bulk path: the row's
 * own folder must BE Trash, and `allowPermanent` must say the user confirmed.
 */
describe('emails:delete — only from Trash, only when confirmed', () => {
  const folders = [
    { id: 'inbox', path: 'INBOX' },
    { id: 'trash', path: 'Trash', specialUse: '\\Trash' },
  ];
  const seed = (email: Record<string, unknown> | undefined) => {
    h.storage.getFolder.mockImplementation(async (id: string) => folders.find((folder) => folder.id === id));
    h.storage.getEmail.mockResolvedValue(email);
  };
  const del = (...args: unknown[]) => h.handlers.get('emails:delete')!(null, ...args);
  const expectNothingDeleted = () => {
    expect(h.syncEngine.operationQueue.hold).not.toHaveBeenCalled();
    expect(h.storage.deleteEmail).not.toHaveBeenCalled();
    expect(h.logUserAction).not.toHaveBeenCalled();
  };

  // Breaks: a caller that forgets (or never had) the user's confirmation
  // expunges mail — the old behaviour of this channel.
  it.each([[undefined], [false], ['true'], [1]])('refuses without an explicit allowPermanent === true (%s)', async (flag) => {
    seed({ id: 'e1', uid: 5, folderId: 'trash', tags: '|Trash|' });
    expect(await del('e1', undefined, flag)).toEqual({ success: false, error: PERMANENT_DELETE_UNCONFIRMED_MESSAGE });
    expectNothingDeleted();
  });

  /**
   * A confirmed "delete forever" of a row whose own folder is not Trash. The
   * renderer asks it for every row it SHOWS in Trash: a Trash conversation's
   * message still filed in Inbox or Sent (the Trash view lists whole threads),
   * and a Gmail row tagged Trash by another client before sync re-points its
   * folder. Behaviour changed (R3 review): this used to be refused, and the
   * window had already taken the row off the screen, so it vanished and came
   * back on the next reload with nothing said. Now it gets the bulk path's
   * outcome for the same row: moved to Trash, never expunged from its folder.
   */
  describe('a confirmed row filed outside Trash is moved to Trash instead', () => {
    const withTrash = () => h.storage.getFolders.mockResolvedValue(folders);
    const expectMovedNotExpunged = (tags: string) => {
      expect(h.storage.deleteEmail).not.toHaveBeenCalled();
      expect(h.storage.updateEmail).toHaveBeenCalledExactlyOnceWith('e1', { folderId: 'trash', tags });
      expect(h.syncEngine.operationQueue.hold).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ type: 'moveToTrash', folderPath: 'INBOX', uid: 5, emailId: 'e1' })], UNDO_WINDOW_MS,
      );
    };

    // Breaks: deleting an Inbox sibling from an open Trash conversation expunges
    // it from Inbox (1.5.3) or silently does nothing (the refusal).
    it('a Trash conversation\'s sibling still filed in Inbox', async () => {
      seed({ id: 'e1', uid: 5, folderId: 'inbox', tags: '|INBOX|' });
      withTrash();
      expect(await del('e1', undefined, true)).toEqual({ success: true, movedToTrash: true, undoId: expect.any(String) });
      expectMovedNotExpunged('|Trash|');
    });

    // Breaks: a Gmail row another client trashed (Trash tag first, folder
    // re-pointed later) is expunged from INBOX, or refused with nothing said.
    it('a Gmail row tagged Trash before its folder is re-pointed', async () => {
      seed({ id: 'e1', uid: 5, folderId: 'inbox', tags: '|INBOX|Trash|' });
      withTrash();
      expect(await del('e1', undefined, true)).toEqual({ success: true, movedToTrash: true, undoId: expect.any(String) });
      expectMovedNotExpunged('|Trash|');
    });

    // Breaks: the fallback reports success when the account has no Trash to
    // move to, so the window tells the user it was moved when nothing changed.
    it('passes the move\'s own refusal through when the account has no Trash', async () => {
      seed({ id: 'e1', uid: 5, folderId: 'inbox', tags: '|INBOX|' });
      h.storage.getFolders.mockResolvedValue([folders[0]]);
      expect(await del('e1', undefined, true)).toEqual({ success: false, error: 'Trash folder not found' });
      expect(h.storage.updateEmail).not.toHaveBeenCalled();
      expectNothingDeleted();
    });
  });

  // Breaks: an id sync removed meanwhile is answered like any refusal, and the
  // window puts a row the mailbox no longer holds back on screen.
  it.each(['emails:delete', 'emails:moveToTrash'])('%s answers `gone` for an email the mailbox no longer holds', async (channel) => {
    seed(undefined);
    expect(await h.handlers.get(channel)!(null, 'e1', undefined, true)).toEqual({ success: false, error: 'Email not found', gone: true });
    expectNothingDeleted();
  });

  // Breaks: a row whose folder row is gone is treated as deletable, or the
  // user is told to move to Trash an email that cannot be moved either.
  it('refuses a row whose folder is unknown, and says to refresh', async () => {
    seed({ id: 'e1', uid: 5, folderId: 'vanished', tags: '' });
    expect(await del('e1', undefined, true)).toEqual({ success: false, error: DELETE_FOLDER_UNKNOWN_MESSAGE });
    expect(DELETE_FOLDER_UNKNOWN_MESSAGE).toBe("This email's folder is not known yet. Refresh the folder and try again.");
    expectNothingDeleted();
  });

  // Breaks: emptying one message from Trash stops working at all.
  it('deletes a confirmed row in Trash through the operation queue, and locally when the Undo time is over', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seed({ id: 'e1', uid: 5, folderId: 'trash', tags: '|Trash|', threadId: 't1', fromAddress: 'a@example.test' });
    expect(await del('e1', undefined, true)).toEqual({ success: true, undoId: expect.any(String) });
    expect(h.syncEngine.operationQueue.hold).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ type: 'delete', folderPath: 'Trash', uid: 5 })], UNDO_WINDOW_MS,
    );
    expect(h.storage.deleteEmail).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1000);
    vi.useRealTimers();
    expect(h.storage.deleteEmail).toHaveBeenCalledWith('e1');
    expect(h.logUserAction).toHaveBeenCalledOnce();
  });

  // Breaks: a uid-less Trash row (never reached the server) can no longer be
  // removed — it has nothing to expunge, so only the local row goes.
  it('removes a confirmed uid-less Trash row locally without a server request', async () => {
    seed({ id: 'e1', uid: null, folderId: 'trash', tags: '|Trash|' });
    expect(await del('e1', undefined, true)).toEqual({ success: true });
    expect(h.syncEngine.operationQueue.hold).not.toHaveBeenCalled();
    expect(h.storage.deleteEmail).toHaveBeenCalledWith('e1');
  });

  // MULTI-ACCOUNT. Breaks: the confirmation check runs before the account is
  // resolved and a named-but-unavailable account reads the active mailbox.
  it('refuses an unavailable named account before reading any mailbox, flag or not', async () => {
    for (const flag of [true, undefined]) {
      const res = await del('e1', 'other-account', flag);
      expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
    }
    expect(h.storage.getEmail).not.toHaveBeenCalled();
    expectNothingDeleted();
  });
});

/**
 * emails:fetchBody — repairing a stored body whose `cid:` images never resolved.
 *
 * A body was parsed and stored by code that couldn't resolve some `cid:` image
 * (see packages/core/src/utils/cid-images.ts). The raw source is not kept, so
 * the substitution can only happen on a fresh parse — re-fetching is the only
 * repair there is. The two ways to get this wrong are both bad: never repair
 * (the image stays broken forever), or repair unconditionally (a reference that
 * names no part in the message can NEVER resolve, so the mail re-downloads its
 * entire source from IMAP every single time it is opened).
 */
describe('emails:fetchBody — cid: repair', () => {
  const stored = (over: Record<string, unknown> = {}) => ({
    id: 'e1', rawBody: '<p>hello</p>', folderId: 'f', uid: 7, hasAttachments: false, ...over,
  });

  // Breaks: every mail with a cached body re-downloads its source on open.
  it('returns a cached body untouched when it holds no cid reference', async () => {
    h.storage.getEmail.mockResolvedValue(stored({ id: 'clean-1' }));

    const res = await fetchBody()(null, 'clean-1');

    expect(res).toEqual({ success: true, data: expect.objectContaining({ id: 'clean-1' }) });
    expect(h.syncEngine.fetchBody).not.toHaveBeenCalled();
  });

  // Breaks: the reported broken image is permanent for every mail already in the
  // database — the fix would only ever help mail that arrives after it.
  it('re-fetches a stored body that still carries a cid reference, and returns the repaired row', async () => {
    h.storage.getEmail
      .mockResolvedValueOnce(stored({ id: 'broken-1', rawBody: '<img src="cid:avatar@x">' }))
      .mockResolvedValueOnce(stored({ id: 'broken-1', rawBody: '<img src="data:image/png;base64,AAA">' }));
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: 'r', cleanBody: 'c', contentType: 'text/html' });

    const res = await fetchBody()(null, 'broken-1');

    expect(h.syncEngine.fetchBody).toHaveBeenCalledWith('broken-1', 'INBOX', 7);
    expect(res.data.rawBody).toContain('data:image/png');
  });

  // Breaks: a sender's unresolvable reference (a part that simply isn't in the
  // message) turns every open of that mail into a full source download, forever.
  it('tries exactly once per email per session', async () => {
    const unfixable = stored({ id: 'broken-2', rawBody: '<img src="cid:gone@x">' });
    h.storage.getEmail.mockResolvedValue(unfixable);
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: 'r', cleanBody: 'c', contentType: 'text/html' });

    await fetchBody()(null, 'broken-2');
    await fetchBody()(null, 'broken-2');
    await fetchBody()(null, 'broken-2');

    expect(h.syncEngine.fetchBody).toHaveBeenCalledTimes(1);
  });

  // Breaks: opening an old mail OFFLINE shows an error where the body used to
  // be. The repair is cosmetic — it must never cost the user a body they have.
  it('falls back to the stored body when the repair cannot run', async () => {
    h.storage.getEmail.mockResolvedValue(stored({ id: 'broken-3', rawBody: '<img src="cid:x@y">' }));
    h.syncEngine.isConnected.mockReturnValue(false);

    const res = await fetchBody()(null, 'broken-3');

    expect(res).toEqual({ success: true, data: expect.objectContaining({ id: 'broken-3' }) });
    expect(h.syncEngine.fetchBody).not.toHaveBeenCalled();
  });

  // Breaks: same, for the two other ways the re-fetch can come up empty — a row
  // with no UID, and a fetch that returns nothing.
  it('falls back to the stored body when the fetch yields nothing', async () => {
    h.storage.getEmail.mockResolvedValue(stored({ id: 'broken-4', rawBody: '<img src="cid:x@y">' }));
    h.syncEngine.fetchBody.mockResolvedValue(null);

    const res = await fetchBody()(null, 'broken-4');

    expect(res.success).toBe(true);
    expect(res.data.rawBody).toBe('<img src="cid:x@y">');
  });

  // Breaks: an email with no body at all stops reporting real failures, because
  // the cid fallback swallows them. Only a repair may degrade to success.
  it('still reports a real failure when there is no body to fall back on', async () => {
    h.storage.getEmail.mockResolvedValue(stored({ id: 'empty-1', rawBody: null }));
    h.syncEngine.isConnected.mockReturnValue(false);

    await expect(fetchBody()(null, 'empty-1')).resolves.toEqual({
      success: false, error: 'Not connected to IMAP',
    });
  });
});

/**
 * emails:fetchBody — a row with no UID.
 *
 * A local-first move (the spam filter or a rule at ingest, or a user move)
 * repoints the row and clears its UID until the destination folder's next sync
 * stamps the new one. The realtime path fetches the body of every arrival
 * straight away, so a mail the spam filter just filed hits this window every
 * time. Answering with a plain failure parked it in the renderer's failedBodies:
 * opening it later showed "Unable to load email content" until restart.
 */
describe('emails:fetchBody — row awaiting its UID after a move', () => {
  const moved = (over: Record<string, unknown> = {}) => ({
    id: 'moved-1', rawBody: null, folderId: 'junk', uid: null, hasAttachments: false, ...over,
  });

  // Breaks: a just-filed spam mail can never be opened this session.
  it('answers with a retryable deferred error the renderer will not memoise', async () => {
    h.storage.getEmail.mockResolvedValue(moved());

    const res = await fetchBody()(null, 'moved-1');

    expect(res.success).toBe(false);
    expect(isRetryableBodyFetchAnswer(res)).toBe(true);
    expect(h.syncEngine.fetchBody).not.toHaveBeenCalled();
  });

  // Breaks: the renderer reads the answer as "gone from server" and asks the
  // guarded deletion reconcile to look at live mail. (Was a check on the words;
  // the window now decides from main's flags, CASA 6.2.1.)
  it('never flags the deferral as gone from the server', async () => {
    h.storage.getEmail.mockResolvedValue(moved());

    const res = await fetchBody()(null, 'moved-1');

    expect(mayBeGoneFromServer(res)).toBe(false);
  });

  // Breaks: a folder row that genuinely vanished gets retried forever instead
  // of reported — only the missing UID is transient.
  it('still fails outright when the folder itself is unknown', async () => {
    h.storage.getEmail.mockResolvedValue(moved({ uid: 5 }));
    h.storage.getFolder.mockResolvedValue(null);

    const res = await fetchBody()(null, 'moved-1');

    expect(res).toEqual({ success: false, error: 'Cannot determine folder/UID' });
    expect(isRetryableBodyFetchAnswer(res)).toBe(false);
  });

  // Breaks: once the destination sync stamps the UID the body still never loads.
  it('fetches normally from the destination once the UID is stamped', async () => {
    h.storage.getEmail.mockResolvedValue(moved({ uid: 41 }));
    h.storage.getFolder.mockResolvedValue({ path: 'Junk' });
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: 'r', cleanBody: 'c', contentType: 'text/html' });

    const res = await fetchBody()(null, 'moved-1');

    expect(h.syncEngine.fetchBody).toHaveBeenCalledWith('moved-1', 'Junk', 41);
    expect(res.success).toBe(true);
  });

  // Breaks: an image-repair re-fetch on a moved row takes away the body the
  // user already has.
  it('keeps the stored body when a cid repair meets a missing UID', async () => {
    h.storage.getEmail.mockResolvedValue(moved({ id: 'moved-2', rawBody: '<img src="cid:a@b">' }));

    const res = await fetchBody()(null, 'moved-2');

    expect(res).toEqual({ success: true, data: expect.objectContaining({ id: 'moved-2' }) });
  });
});

describe('emails:fetchBody — legacy sent attachment metadata', () => {
  it.each([0, 212])('reparses a cached local Sent mirror with previously missing attachments at UID %i', async (uid) => {
    const legacy = {
      id: 'sent@example.test', messageId: '<sent@example.test>', folderId: 'sent-folder', uid,
      tags: '|Sent|read|', rawBody: '<p>Forwarded message.</p>',
      hasAttachments: false, attachmentNames: '', attachmentSizes: null,
    };
    const repaired = {
      ...legacy, uid: 42, hasAttachments: true,
      attachmentNames: '["report.docx"]', attachmentSizes: '[14336]',
    };
    h.storage.getEmail.mockResolvedValueOnce(legacy).mockResolvedValue(repaired);
    h.storage.getFolder.mockResolvedValue({ path: 'Sent' });
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: repaired.rawBody });

    const result = await fetchBody()(null, legacy.id);

    expect(h.syncEngine.fetchBody).toHaveBeenCalledWith(legacy.id, 'Sent', uid);
    expect(result).toEqual({ success: true, data: repaired });
  });

  it('reparses a paperclip whose attachment names and truthy size array are empty', async () => {
    const incomplete = {
      id: 'server-row', messageId: '<server@example.test>', folderId: 'sent-folder', uid: 42,
      tags: '|Sent|read|', rawBody: '<p>Forwarded message.</p>',
      hasAttachments: true, attachmentNames: '', attachmentSizes: '[]',
    };
    h.storage.getEmail.mockResolvedValue(incomplete);
    h.storage.getFolder.mockResolvedValue({ path: 'Sent' });
    h.syncEngine.fetchBody.mockResolvedValue({ rawBody: incomplete.rawBody });

    await fetchBody()(null, incomplete.id);

    expect(h.syncEngine.fetchBody).toHaveBeenCalledWith(incomplete.id, 'Sent', 42);
  });
});

describe('claimCidRepairAttempt', () => {
  // Breaks: the once-only rule either never fires (repeat downloads) or fires
  // for bodies that need nothing (a download per open of every mail).
  it('claims a body with a reference once and never again', () => {
    const attempted = new Set<string>();
    expect(claimCidRepairAttempt('<img src="cid:a@b">', 'e1', attempted)).toBe(true);
    expect(claimCidRepairAttempt('<img src="cid:a@b">', 'e1', attempted)).toBe(false);
    // A different email is judged on its own.
    expect(claimCidRepairAttempt('<img src="cid:a@b">', 'e2', attempted)).toBe(true);
  });

  // Breaks: a body with nothing to repair is claimed, so the set fills with ids
  // that never needed an attempt and every mail re-downloads once.
  it('claims nothing for a body with no reference', () => {
    const attempted = new Set<string>();
    expect(claimCidRepairAttempt('<p>plain</p>', 'e1', attempted)).toBe(false);
    expect(claimCidRepairAttempt(null, 'e2', attempted)).toBe(false);
    expect(claimCidRepairAttempt(undefined, 'e3', attempted)).toBe(false);
    expect(attempted.size).toBe(0);
  });

  // Breaks: a long-running session grows this set without bound — a slow leak in
  // the main process, which is the one that must never be restarted under the user.
  it('forgets everything once it reaches the cap', () => {
    const attempted = new Set<string>();
    for (let i = 0; i < CID_REPAIR_MEMORY; i++) claimCidRepairAttempt('<img src="cid:a@b">', `e${i}`, attempted);
    expect(attempted.size).toBe(CID_REPAIR_MEMORY);

    claimCidRepairAttempt('<img src="cid:a@b">', 'one-more', attempted);

    expect(attempted.size).toBe(1);
    expect(attempted.has('one-more')).toBe(true);
  });
});


// `emails:search` is the FALLBACK route — the renderer uses it when the AI-parsed
// search path throws. It has its own operator parser, so a tag: query that works
// in the main path and not here degrades into "the search that came back empty
// the one time everything else had already failed".
describe('emails:search — tag: operator', () => {
  const search = () => h.handlers.get('emails:search')!;
  const lastQuery = () => h.storage.searchEmails.mock.calls.at(-1)![0];

  it('passes a tag: term through to storage and strips it from the free text', async () => {
    await search()(null, 'tag:receipt netflix');
    expect(lastQuery()).toMatchObject({ tags: ['receipt'], query: 'netflix' });
  });

  // Two tags AND in the SQL layer; keeping only the first would widen the search
  // back to everything carrying the other one.
  it('collects EVERY tag:, not just the first', async () => {
    await search()(null, 'tag:receipt tag:subscription');
    expect(lastQuery().tags).toEqual(['receipt', 'subscription']);
  });

  it('accepts a quoted tag name with spaces', async () => {
    await search()(null, 'tag:"needs review"');
    expect(lastQuery().tags).toEqual(['needs review']);
    expect(lastQuery().query).toBe('');
  });

  // Tag matching is a literal comparison against the stored string.
  it('preserves the case the reader typed', async () => {
    await search()(null, 'tag:Work/Clients');
    expect(lastQuery().tags).toEqual(['Work/Clients']);
  });

  it('leaves tags unset when no tag: is present, so the filter cannot narrow by accident', async () => {
    await search()(null, 'is:unread invoice');
    expect(lastQuery().tags).toBeUndefined();
    expect(lastQuery()).toMatchObject({ isUnread: true, query: 'invoice' });
  });
});

describe('Starred folder — server stars are the folder sync\'s job, not an IPC handler\'s', () => {
  // Both handlers used to run their own add-only star sync: SEARCH the starred
  // folder, then write `{ flags: [...] }` to the matched rows. `flags` is not a
  // column (stars are the `|starred|` tag), so the write failed on the first
  // unstarred row and the loop died. "Fixing" the field would have been worse:
  // that pass ignores pending local ops, so a star the user had just removed
  // (op still queued) flipped back on. syncFlags owns server→local stars and
  // honours that guard; opening the folder already runs it via syncSingleFolder.
  const list = () => h.handlers.get('emails:list')!;
  const client = { search: vi.fn(), fetchMessagesByUID: vi.fn(), getSelectedFolder: vi.fn(), selectFolder: vi.fn() };
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    Object.assign(h.syncEngine, { client });
    client.search.mockReset().mockResolvedValue([7]);
    client.fetchMessagesByUID.mockReset().mockResolvedValue([{ uid: 7, envelope: { messageId: '<s@x>' } }]);
    client.getSelectedFolder.mockReset().mockReturnValue('[Gmail]/Starred');
    client.selectFolder.mockReset().mockResolvedValue(undefined);
    h.storage.getFolder.mockResolvedValue({ id: 'f-starred', path: '[Gmail]/Starred' });
    h.storage.getFolders.mockResolvedValue([{ id: 'f-starred', path: '[Gmail]/Starred' }, { id: 'f-inbox', path: 'INBOX' }]);
  });
  afterEach(() => {
    Reflect.deleteProperty(h.syncEngine, 'client');
  });

  // Breaks if the handler stops listing local stars: the Starred folder opens empty.
  it('lists the locally starred mail', async () => {
    const starred = [{ id: 'e1', tags: '|INBOX|starred|' }];
    h.storage.getStarredEmails.mockResolvedValue(starred);
    h.storage.getStarredCount.mockResolvedValue(1);

    const result = await list()(null, 'f-starred', 50, 0);

    expect(result).toEqual({ success: true, data: starred, total: 1 });
    expect(h.storage.getStarredEmails).toHaveBeenCalledWith({ limit: 50, offset: 0 });
  });

  // Breaks if a second, unguarded star sync comes back into the handler: it would
  // re-star mail whose unstar is still queued, and race the folder sync for the
  // primary connection's selected mailbox.
  it('runs no IMAP pass and writes no row of its own, even while connected', async () => {
    await list()(null, 'f-starred', 50, 0);
    await flush(); await flush();

    expect(client.search).not.toHaveBeenCalled();
    expect(client.fetchMessagesByUID).not.toHaveBeenCalled();
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  // Breaks if the never-called emails:syncStarred handler (and its `flags` write)
  // is re-registered; a manual "sync stars" must go through syncFlags.
  it('no longer registers emails:syncStarred', () => {
    expect(h.handlers.has('emails:syncStarred')).toBe(false);
  });
});

describe('emails:search — what reaches the log', () => {
  // Breaks: 'Search emails error: <error>' prints the error whole, and an FTS
  // error quotes the token it choked on: the words the user searched for. The
  // renderer re-runs the same query here right after a failed AI search.
  it('logs a failed search by the error class and code only, and still answers a failure', async () => {
    const SENTINEL = 'SENTINEL-salary-revision-Jane';
    h.storage.searchEmails.mockRejectedValue(Object.assign(new Error(`fts5: syntax error near "${SENTINEL}"`), { code: 'SQLITE_ERROR' }));
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const result = await h.handlers.get('emails:search')!(null, `${SENTINEL} from:jane@example.com`);

      expect(result.success).toBe(false);
      expect(logs.containing(SENTINEL)).toEqual([]);
      expect(logs.containing('Search emails error:')).toEqual([
        "[ERROR] [email-handlers] Search emails error: { name: 'Error', code: 'SQLITE_ERROR' }",
      ]);
    } finally {
      logs.stop();
    }
  });
});

// These handlers used the LENIENT resolver: a named account that could not be
// resolved (removed, or held for a compaction) silently became the ACTIVE
// account. For an email id that only turned into "Email not found", but
// account:getQuota showed the active mailbox's usage under the other
// account's name, and emails:searchServer ran the user's search on the active
// account's server and filed the results in its database. What breaks if
// this fails: one of them falls back to the active account again.
describe('row actions on a named account that cannot be resolved — an error, never the active account', () => {
  beforeEach(() => {
    registerEmailHandlers();
    h.namedStorage = null; // no open runtime for the named account
    vi.mocked(ensureAccountRuntime).mockReset().mockResolvedValue(null); // and it cannot be opened (held)
  });

  // Breaks: the reader asks whether a mail of another account is stored as read, and is
  // answered from the active account's mailbox.
  it('emails:get reads the named account, and refuses one it cannot open', async () => {
    h.storage.getEmail.mockResolvedValue({ id: 'e1', rawBody: 'x', tags: '|INBOX|' });
    expect(await h.handlers.get('emails:get')!({}, 'e1', 'other-account')).toMatchObject({ success: false, code: 'ACCOUNT_UNAVAILABLE' });
    vi.mocked(ensureAccountRuntime).mockResolvedValue({ storage: { getEmail: async () => ({ id: 'e1', rawBody: 'y', tags: '|INBOX|read|' }) }, syncEngine: null, smtpClient: null } as never);
    expect(await h.handlers.get('emails:get')!({}, 'e1', 'other-account')).toMatchObject({ success: true, data: { tags: '|INBOX|read|' } });
    expect(await h.handlers.get('emails:get')!({}, 'e1')).toMatchObject({ success: true, data: { tags: '|INBOX|' } });
  });

  // Changed deliberately (1.5.3): the refusal is fixed words
  // (ACCOUNT_UNAVAILABLE_MESSAGE, an AccountUnavailableError). It used to be
  // "Account <id> is not available", and an id spells its owner's address —
  // shown in the window and written to app.log by every caller that logged it.
  // Breaks: the storage bar shows the active account's quota for another account.
  it("account:getQuota does not answer with the active account's quota", async () => {
    const getQuota = vi.fn(async () => ({ used: 1, limit: 2 }));
    (h.syncEngine as unknown as { getQuota: typeof getQuota }).getQuota = getQuota;
    const res = await h.handlers.get('account:getQuota')!({}, 'other-account');
    // Changed deliberately (CASA 6.2.1): ipcFailure adds the refusal's code.
    expect(res).toEqual({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
    expect(getQuota).not.toHaveBeenCalled();
    // The single-account path still works.
    expect(await h.handlers.get('account:getQuota')!({}, undefined)).toEqual({ success: true, data: { used: 1, limit: 2 } });
  });

  // Breaks: a server search meant for account B runs on the active account's
  // server and lands in its database.
  it("emails:searchServer does not run on the active account's engine", async () => {
    const serverSearch = vi.fn(async () => []);
    (h.syncEngine as unknown as { serverSearch: typeof serverSearch }).serverSearch = serverSearch;
    const res = await h.handlers.get('emails:searchServer')!({}, { query: { text: 'x' }, accountId: 'other-account' });
    expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(serverSearch).not.toHaveBeenCalled();
  });

  // Breaks: a mark-read for another account's row reads the active database.
  it.each([
    ['emails:get', ['e1']],
    ['emails:markRead', ['e1', true]],
    ['emails:markStarred', ['e1', true]],
    ['emails:moveToTrash', ['e1']],
    ['emails:archive', ['e1']],
    ['emails:delete', ['e1']],
    ['emails:setCalendarAdded', ['e1', true]],
  ])('%s refuses instead of looking in the active account', async (channel, args) => {
    const res = await h.handlers.get(channel)!({}, ...args, 'other-account');
    expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(h.storage.getEmail).not.toHaveBeenCalled();
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  // Breaks: a row of All Inboxes is read again from the active account, which has
  // no such mail: a change made on the phone is not shown, or the row loses its account.
  it('emails:get reads the named account, and the active one when none is named', async () => {
    const getEmail = vi.fn(async (id: string) => ({ id, rawBody: 'x', subject: 'theirs' }));
    h.namedStorage = { getEmail };
    expect(await h.handlers.get('emails:get')!({}, 'e1', 'other-account')).toEqual({ success: true, data: { id: 'e1', rawBody: 'x', subject: 'theirs' } });
    expect(h.storage.getEmail).not.toHaveBeenCalled();
    h.storage.getEmail.mockResolvedValue({ id: 'e1', rawBody: 'x', subject: 'mine' });
    expect(await h.handlers.get('emails:get')!({}, 'e1')).toMatchObject({ data: { subject: 'mine' } });
    expect(getEmail).toHaveBeenCalledOnce();
  });

  // Breaks: an account that is not configured at all gets a runtime opened
  // (production would create a blank database for it).
  it('never tries to open an account the registry does not list', async () => {
    const res = await h.handlers.get('emails:markRead')!({}, 'e1', true, 'gone-account');
    expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
  });
});


// What breaks if this fails: after a server renumbers a folder (UIDVALIDITY),
// a move queued offline is dropped — or, before the queue checked, lands on a
// DIFFERENT message. Every move re-files its local rows first, which clears
// their UIDs, so the row ids sent with the UIDs are the only way the queue can
// know which messages they are.
describe('emails:bulkAction — moves send each row id with its server UID', () => {
  const bulk = () => h.handlers.get('emails:bulkAction')!;
  const folders = [
    { id: 'inbox', path: 'INBOX' },
    { id: 'archive', path: 'Archive', specialUse: '\\Archive' },
    { id: 'spam', path: 'Spam', specialUse: '\\Junk' },
  ];
  const row = (id: string, uid: number | null, folderId = 'inbox', tags = '|INBOX|') => ({
    id, uid, folderId, tags, threadId: `thread-${id}`, fromAddress: 'someone@example.test',
  });
  const seed = (rows: ReturnType<typeof row>[]) => {
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getFolder.mockImplementation(async (id: string) => folders.find((folder) => folder.id === id));
    h.storage.getEmailsByIds.mockResolvedValue(rows);
    h.storage.getEmail.mockImplementation(async (id: string) => rows.find((email) => email.id === id));
    // The spam / not-spam paths also record the verdict and the sender lists.
    Object.assign(h.storage, {
      setSpamUserVerdict: vi.fn(async () => {}), addSpammer: vi.fn(async () => {}), removeSpammer: vi.fn(async () => {}), untrustSender: vi.fn(async () => {}),
    });
  };

  it('archive: the ids line up with the UIDs, and a UID-less row is sent neither', async () => {
    seed([row('a', 21), row('local-only', null), row('b', 22)]);
    await bulk()(null, ['a', 'local-only', 'b'], 'archive');
    expect(h.syncEngine.bulkArchive).toHaveBeenCalledExactlyOnceWith('INBOX', [21, 22], ['a', 'b'], TAKES_BACK);
  });

  it('spam: the ids line up with the UIDs', async () => {
    seed([row('a', 21), row('b', 22)]);
    await bulk()(null, ['a', 'b'], 'spam');
    expect(h.syncEngine.bulkMoveToSpam).toHaveBeenCalledExactlyOnceWith('INBOX', [21, 22], ['a', 'b'], TAKES_BACK);
  });

  it('not spam: the move back to INBOX carries the ids too', async () => {
    seed([row('a', 31, 'spam', '|Spam|spam|'), row('local-only', null, 'spam', '|Spam|spam|'), row('b', 32, 'spam', '|Spam|spam|')]);
    await bulk()(null, ['a', 'local-only', 'b'], 'notspam');
    await vi.waitFor(() => expect(h.syncEngine.bulkMove).toHaveBeenCalled());
    expect(h.syncEngine.bulkMove).toHaveBeenCalledExactlyOnceWith('Spam', [31, 32], 'INBOX', ['a', 'b'], TAKES_BACK);
  });
});

/**
 * One rule for what may be deleted forever (owner decision, 1.5.4): emails:delete
 * and emails:bulkAction both ask isPermanentDeleteSource of the email's own
 * folder. What breaks if this fails: one path expunges a row the other refuses
 * (a Gmail message whose Trash is only a label, filed in INBOX).
 */
describe('a permanent delete: the one Trash rule both paths share', () => {
  const folders = [
    { id: 'inbox', path: 'INBOX' },
    { id: 'trash', path: '[Gmail]/Trash', specialUse: '\\Trash' },
  ];

  it('is Trash by the folder\'s own classification, never a label or a missing folder', () => {
    expect(isPermanentDeleteSource(folders[1] as never)).toBe(true);
    expect(isPermanentDeleteSource(folders[0] as never)).toBe(false);
    expect(isPermanentDeleteSource(undefined)).toBe(false);
    expect(isPermanentDeleteSource(null)).toBe(false);
  });

  // Breaks: the bulk path expunges a Gmail row filed in INBOX whose Trash is a
  // label, which emails:delete moves to Trash (its test above): so does bulk.
  it('bulk: moves a row with only a Trash label instead of expunging it', async () => {
    const rows = [{ id: 'g1', uid: 7, folderId: 'inbox', tags: '|INBOX|[Gmail]/Trash|', threadId: 't', fromAddress: 'a@example.test' }];
    h.storage.getFolders.mockResolvedValue(folders);
    h.storage.getFolder.mockImplementation(async (id: string) => folders.find((folder) => folder.id === id));
    h.storage.getEmailsByIds.mockResolvedValue(rows);

    await h.handlers.get('emails:bulkAction')!(null, ['g1'], 'delete', undefined, true);

    expect(h.syncEngine.bulkDelete).not.toHaveBeenCalled();
  });

  // Log privacy. Breaks: whatever string the window sent as the action is
  // written to app.log verbatim (it is text from the window, not ours).
  it('logs a known action by name and anything else as a fixed word', () => {
    expect(bulkActionForLog('markRead')).toBe('markRead');
    expect(bulkActionForLog('delete')).toBe('delete');
    expect(bulkActionForLog('sentinel\nFAKE LOG LINE')).toBe('unknown-action');
    expect(bulkActionForLog(undefined)).toBe('unknown-action');
  });
});

/**
 * emails:searchServer — a named folder this account does not have.
 *
 * It used to run the search on the account's INBOX instead, and pull INBOX
 * matches into the local database as if they answered a search of the folder
 * the user was looking at (a stale folder id, or another account's).
 */
describe('emails:searchServer — the folder it searches', () => {
  const search = (params: Record<string, unknown>) => h.handlers.get('emails:searchServer')!({}, { query: { textQuery: 'invoice' }, ...params });
  let serverSearch: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    serverSearch = vi.fn(async () => ({ matched: 1, alreadyLocal: 0, inserted: 1, uids: [7] }));
    (h.syncEngine as unknown as { serverSearch: typeof serverSearch }).serverSearch = serverSearch;
    Object.assign(h.storage, {
      getFolderByPath: vi.fn(async (path: string) => ({ id: `id-of-${path}`, path })),
      serverMatchedEmailIds: vi.fn((_folderId: string, uids: number[]) => uids.map((uid) => `e${uid}`)),
    });
  });

  // Breaks: a stale or foreign folder id is searched as INBOX.
  it.each([['an unknown id', 'gone-folder'], ['an empty id', '']])('refuses %s without searching', async (_label, folderId) => {
    h.storage.getFolder.mockResolvedValue(undefined);
    expect(await search({ folderId })).toEqual({ success: false, error: SEARCH_FOLDER_UNAVAILABLE_MESSAGE });
    expect(serverSearch).not.toHaveBeenCalled();
  });

  // Breaks: the documented default (no folder named → INBOX) stops working.
  it('searches INBOX when no folder is named', async () => {
    const res = await search({});
    // Changed deliberately: the matches themselves are asked for (`withUids`).
    expect(serverSearch).toHaveBeenCalledWith('INBOX', { text: 'invoice' }, { maxFetch: undefined, withUids: true });
    expect(res).toMatchObject({ success: true, data: { folderPath: 'INBOX', inserted: 1 } });
  });

  // Breaks: a known folder is searched somewhere else.
  it("searches a known folder at its own path", async () => {
    h.storage.getFolder.mockResolvedValue({ path: 'Receipts' });
    await search({ folderId: 'f-receipts' });
    expect(serverSearch).toHaveBeenCalledWith('Receipts', { text: 'invoice' }, { maxFetch: undefined, withUids: true });
  });

  // Breaks: an email the server found by its text is downloaded without it, and
  // the list cannot show it because nobody says which email it was.
  it('names the matches the local search cannot find by itself, looked up in the folder searched', async () => {
    h.storage.getFolder.mockResolvedValue({ path: 'Receipts' });
    serverSearch.mockResolvedValue({ matched: 3, alreadyLocal: 1, inserted: 1, uids: [9, 8] });
    const res = await search({ folderId: 'f-receipts', maxFetch: 2 });
    expect(serverSearch).toHaveBeenCalledWith('Receipts', { text: 'invoice' }, { maxFetch: 2, withUids: true });
    expect((h.storage as unknown as { serverMatchedEmailIds: unknown }).serverMatchedEmailIds).toHaveBeenCalledWith('id-of-Receipts', [9, 8], 'invoice');
    // The third match is older than what was looked at.
    expect(res).toEqual({ success: true, data: {
      skipped: false, matched: 3, alreadyLocal: 1, inserted: 1, folderPath: 'Receipts', emailIds: ['e9', 'e8'], more: true,
    } });
    serverSearch.mockResolvedValue({ matched: 0, alreadyLocal: 0, inserted: 0, uids: [] });
    expect(await search({})).toMatchObject({ data: { emailIds: [], more: false } });
  });

  // CASA 6.2.1. Breaks: the server's reply (it can quote the query) reaches the window.
  it('answers a failed search with the fixed sentence', async () => {
    serverSearch.mockRejectedValue(new Error('BAD [CLIENTBUG] SEARCH TEXT "sentinel words" too long'));
    const res = await search({});
    expect(res).toEqual({ success: false, error: 'Could not search the mail server. Try again.' });
    expect(JSON.stringify(res)).not.toContain('sentinel');
  });

  // Breaks: a server that is offline, or an account that is not connected yet,
  // answers with words for developers, or with "nothing found".
  it('says the server could not be searched when there is no connection', async () => {
    serverSearch.mockResolvedValue(null);
    expect(await search({})).toEqual({ success: false, error: SERVER_SEARCH_OFFLINE_MESSAGE });
    (h.syncEngine as unknown as { serverSearch: unknown }).serverSearch = undefined;
    expect(await search({})).toEqual({ success: false, error: SERVER_SEARCH_OFFLINE_MESSAGE });
    h.engineAvailable = false;
    expect(await search({})).toEqual({ success: false, error: SERVER_SEARCH_OFFLINE_MESSAGE });
    h.engineAvailable = true;
  });

  // Breaks: "from me" asks the server for the letters "me", which match other people.
  it("asks for the account's own address when the search says me", async () => {
    await search({ query: { textQuery: 'invoice', from: 'me' } });
    expect(serverSearch).toHaveBeenCalledWith('INBOX', { text: 'invoice', from: 'me@work.example' }, { maxFetch: undefined, withUids: true });
  });

  // Breaks: a search the server cannot do is sent as "everything" and downloads the folder.
  it('does not ask the server for a search with nothing it can look for', async () => {
    expect(await search({ query: {} })).toMatchObject({ success: true, data: { skipped: true, inserted: 0, emailIds: [], more: false } });
    expect(serverSearch).not.toHaveBeenCalled();
  });
});

/**
 * emails:fetchBody — the window's retry-vs-gone decision, carried as flags.
 *
 * The renderer used to decide from the error's words whether to ask again and
 * whether the message might be gone, which meant sending the server's reply to
 * the window (CASA 6.2.1). Main decides now; these pin each case.
 */
describe('emails:fetchBody — transient vs permanent failures', () => {
  const email = { id: 'e1', rawBody: null, folderId: 'f', uid: 7, hasAttachments: false };
  beforeEach(() => { h.storage.getEmail.mockResolvedValue(email); });
  const fetchWithLogs = async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      return { res: await fetchBody()(null, 'e1'), lines: logs.lines, containing: (text: string) => logs.containing(text) };
    } finally {
      logs.stop();
    }
  };

  // TRANSIENT. Breaks: a folder that would not open, or an email cooling down,
  // parks the email as body-less until restart. No log line: it repeats per open.
  it('flags an engine deferral retryable, with the fixed sentence and no log line', async () => {
    h.syncEngine.fetchBody.mockRejectedValue(createDeferredFetchError('folder "sentinel-folder" would not open'));
    const { res, containing } = await fetchWithLogs();
    expect(res).toEqual({ success: false, error: BODY_FETCH_FAILED_MESSAGE, retryable: true });
    expect(JSON.stringify(res)).not.toContain('sentinel');
    expect(containing('emails:fetchBody')).toEqual([]);
  });

  // TRANSIENT. Breaks: a fetch the engine shed for a user-started one is parked.
  it('flags a fetch shed from a full queue retryable', async () => {
    h.syncEngine.fetchBody.mockRejectedValue(createQueueFullError());
    expect((await fetchWithLogs()).res).toEqual({ success: false, error: BODY_FETCH_FAILED_MESSAGE, retryable: true });
  });

  // TRANSIENT, the move window. Breaks: a mail the spam filter just filed can't be opened.
  it('answers a row awaiting its UID with its own sentence, retryable', async () => {
    h.storage.getEmail.mockResolvedValue({ ...email, uid: null });
    expect(await fetchBody()(null, 'e1')).toEqual({ success: false, error: BODY_AWAITING_UID_MESSAGE, retryable: true });
  });

  // PERMANENT-looking. Breaks: a message deleted on the server is never
  // reconciled, or the server's reply (folder, UID) reaches the window.
  it('flags a reply that reads like the message left the folder as maybe gone, logging one line without it', async () => {
    h.syncEngine.fetchBody.mockRejectedValue(Object.assign(new Error('Message not found: UID 7 in sentinel-folder'), { code: 'NOTFOUND' }));
    const { res, containing } = await fetchWithLogs();
    expect(res).toEqual({ success: false, error: BODY_FETCH_FAILED_MESSAGE, maybeGone: true });
    expect(JSON.stringify(res)).not.toContain('sentinel');
    expect(containing('[IPC] emails:fetchBody failed')).toHaveLength(1);
    expect(containing('sentinel')).toEqual([]);
  });

  // PERMANENT. Breaks: a local row that no longer exists stops asking for a reconcile.
  it('flags a missing local row as maybe gone', async () => {
    h.storage.getEmail.mockResolvedValue(undefined);
    expect(await fetchBody()(null, 'e1')).toEqual({ success: false, error: 'Email not found', maybeGone: true });
  });

  // A network timeout is recognised (its own sentence and code) but carries no
  // flag: as before, the window parks it for the session.
  it('answers a timeout with the classified sentence and no flags', async () => {
    h.syncEngine.fetchBody.mockRejectedValue(new TimeoutError('Body fetch timeout after 30000ms'));
    const res = (await fetchWithLogs()).res;
    expect(res).toMatchObject({ success: false, code: 'NETWORK_TIMEOUT' });
    expect(res).not.toHaveProperty('retryable');
    expect(res).not.toHaveProperty('maybeGone');
  });

  // MULTI-ACCOUNT. Breaks: another account's body fetch reads the active
  // mailbox, or its refusal reads as retryable and loops.
  it('refuses an unavailable named account without flags', async () => {
    const res = await fetchBody()(null, 'e1', 'other-account');
    expect(res).toEqual({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
    expect(h.storage.getEmail).not.toHaveBeenCalled();
  });

  // IDEMPOTENT RE-RUN. Breaks: a retry after a deferral double-applies or
  // never succeeds once the engine answers.
  it('succeeds on the next attempt after a deferral', async () => {
    h.syncEngine.fetchBody
      .mockRejectedValueOnce(createDeferredFetchError('3 consecutive timeouts'))
      .mockResolvedValueOnce({ rawBody: 'r', cleanBody: 'c', contentType: 'text/html' });
    expect((await fetchBody()(null, 'e1')).retryable).toBe(true);
    h.storage.getEmail.mockResolvedValueOnce(email).mockResolvedValueOnce({ ...email, rawBody: 'r' });
    expect(await fetchBody()(null, 'e1')).toEqual({ success: true, data: { ...email, rawBody: 'r' } });
    expect(h.syncEngine.fetchBody).toHaveBeenCalledTimes(2);
  });
});

// emails:fetchBodiesBatch. Breaks: one slow body's deadline is read as a dead
// connection and skips the rest of the batch (they would all have loaded).
describe('emails:fetchBodiesBatch — a timeout is not a dead connection', () => {
  it('keeps fetching the rest after one body times out', async () => {
    h.storage.getEmail.mockImplementation(async (id: string) => ({ id, rawBody: null, folderId: 'f', uid: 1 }));
    h.syncEngine.fetchBody
      .mockRejectedValueOnce(new TimeoutError('timed out after 30000ms'))
      .mockResolvedValue({ rawBody: 'r', cleanBody: 'c', contentType: 'text/html' });
    const res = await fetchBodiesBatch()(null, ['a', 'b']);
    expect(res.data).toEqual(['b']);
    expect(batchWarns()[0]).not.toContain('connection lost');
  });
});

// Removed (CASA revalidation): `threads:rebuild` had no caller in the window.
// Breaks: it is registered again, or a preload binding names it again (a
// binding for a channel main no longer registers fails only when clicked).
describe('removed channels', () => {
  it('registers no threads:rebuild handler and the preload names none', async () => {
    expect(h.handlers.has('threads:rebuild')).toBe(false);
    expect(h.handlers.has('threads:repair')).toBe(true); // the walk is real
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    expect(readFileSync(join(__dirname, '../../../../electron/preload.ts'), 'utf8')).not.toContain("'threads:rebuild'");
  });
});

// CASA 6.2.1: a sample of the converted catch blocks, each with a sentinel
// (a path + a server reply) in the thrown error. Breaks: a handler goes back
// to `(error as Error).message`, or logs the error object whole.
describe('email handlers answer a fixed sentence, never the error text', () => {
  const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_emails in /Users/sentinel/Library/sarvinbox-1.db';
  const broken = () => Promise.reject(Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }));
  it.each([
    ['emails:list', () => { h.storage.getFolderConversations.mockImplementation(broken); }, ['f1'], 'Could not load the emails in this folder.'],
    ['emails:get', () => { h.storage.getEmail.mockImplementation(broken); }, ['e1'], 'Could not load this email.'],
    ['emails:markRead', () => { h.storage.getEmail.mockImplementation(broken); }, ['e1', true], 'Could not change the read state of this email.'],
    ['emails:delete', () => { h.storage.getEmail.mockImplementation(broken); }, ['e1', undefined, true], 'Could not delete the email.'],
    ['emails:bulkAction', () => { h.storage.getEmailsByIds.mockImplementation(broken); }, [['e1'], 'markRead'], 'Could not apply that action to the selected emails.'],
  ] as const)('%s', async (channel, arrange, args, sentence) => {
    arrange();
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    let res: unknown;
    try {
      res = await h.handlers.get(channel)!(null, ...args);
    } finally {
      logs.stop();
    }
    // A bulk action also names the rows it did not do, so the window puts them back.
    const data = channel === 'emails:bulkAction' ? { data: { processedIds: [], queuedIds: [], failedIds: ['e1'] } } : {};
    expect(res).toEqual({ success: false, error: sentence, ...data });
    expect(JSON.stringify(res)).not.toContain('sentinel');
    expect(logs.containing(`[IPC] ${channel} failed`)).toHaveLength(1);
    expect(logs.containing("code: 'SQLITE_ERROR'").length).toBeGreaterThan(0);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Search keeps its own log line (it names no query words) and adds no second one.
  it('emails:search answers its sentence and logs its one line', async () => {
    h.storage.searchEmails.mockImplementation(broken);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    let res: unknown;
    try {
      res = await h.handlers.get('emails:search')!(null, 'invoice');
    } finally {
      logs.stop();
    }
    expect(res).toEqual({ success: false, error: 'Could not search your emails.' });
    expect(logs.lines).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});
