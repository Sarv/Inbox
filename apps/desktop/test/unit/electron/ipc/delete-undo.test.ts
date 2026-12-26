// Delete and Undo, end to end in main: the real IPC handlers, two real account
// databases, the real durable queue and a fake server. The window used to wait
// the 5 s of Undo itself and only then ask main, so quitting in between lost
// the delete. Every test says what the user loses when it fails.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  logUserAction: vi.fn(async () => undefined),
  sent: [] as Array<[string, any]>,
  accounts: new Map<string, any>(),
  /** The account's own send-as addresses; null when they could not be read. */
  sendAs: ['sales@acme.example'] as string[] | null,
  /** Accounts whose sync engine does not exist yet. */
  withoutEngine: new Set<string>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => tmpdir() },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.accounts.get('acct-a').storage,
  requireSyncEngine: () => h.accounts.get('acct-a').engine(),
  getSyncEngine: () => (h.withoutEngine.has('acct-a') ? null : h.accounts.get('acct-a').engine()),
  getStorageFor: (id: string) => h.accounts.get(id)?.storage ?? null,
  getSyncEngineFor: (id: string) => h.accounts.get(id)?.engine() ?? null,
  getAllAccountRuntimes: () => [],
  getAccountIdForStorage: () => 'acct-a',
  getCurrentAccountId: () => 'acct-a',
  getMainWindow: () => null,
  sendToWindow: (channel: string, payload: unknown) => { h.sent.push([channel, payload]); return true; },
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => null) }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: h.logUserAction }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [{ id: 'acct-a' }, { id: 'acct-b' }],
  isRegisteredAccountId: (id: string) => id === 'acct-a' || id === 'acct-b',
  resolveAccountIdentity: () => ({ email: 'Asha@acme.example', name: '', aliases: ['asha@acme.example', 'asha@other.example'], sendAs: h.sendAs }),
}));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { ALREADY_IN_TRASH_MESSAGE, registerEmailHandlers } from '../../../../electron/ipc/email-handlers';
import { verdictRows } from '../../../../electron/services/header-backfill';
import { BEING_DELETED_MESSAGE, CHANGE_NOT_STORED_MESSAGE, MOVED_ON_MESSAGE, STILL_MOVING_MESSAGE, UNDO_TOO_LATE_MESSAGE, UNDO_WINDOW_MS } from '../../../../electron/services/held-mail-change';
import { UNDO_DELETE_MS } from '../../../../src/store/slices/email-actions-slice';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(700) });

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);

let dir: string;
let a: MailActionAccount;
let b: MailActionAccount;
let logs: CapturedLogs;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'delete-undo-'));
  a = await openMailActionAccount(dir, 'a');
  b = await openMailActionAccount(dir, 'b');
  h.accounts.set('acct-a', a).set('acct-b', b);
  h.withoutEngine.clear();
  h.sent.length = 0;
  h.logUserAction.mockClear();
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

/** Let the Undo time run out, and what it starts finish. */
const undoTimeOver = async () => {
  await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1500);
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** Later: another day, another start of the app. */
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('a delete survives the app closing', () => {
  // THE regression: delete, quit within 5 s, start again: the mail was still
  // in the Inbox.
  it('is carried out at the next start when the app was closed in the Undo time', async () => {
    const id = await a.receive('INBOX', { messageId: '<gone@x>' });
    await a.connect();
    expect(await call('emails:moveToTrash', id)).toMatchObject({ success: true, undoId: expect.any(String) });
    expect(a.onServer('INBOX')).toEqual(['<gone@x>']); // still held

    a.restart();
    later(60_000);
    await a.connect();
    expect(a.onServer('INBOX')).toEqual([]);
    expect(a.onServer('Trash')).toEqual(['<gone@x>']);
    expect(await a.folderOf(id)).toBe('Trash');
  });

  // Breaks: the restart sends the change early, or a delete done just before
  // the quit never reaches the server because its time has not come yet.
  it('waits out the rest of its time when the app is back at once', async () => {
    const id = await a.receive('INBOX');
    await a.connect();
    await call('emails:moveToTrash', id);
    a.restart();
    await a.connect();
    expect(a.onServer('INBOX')).toHaveLength(1);
    await undoTimeOver();
    expect(a.onServer('INBOX')).toHaveLength(0);
  });

  // Breaks: "Delete forever" and quit: the mail stays in Trash on the server.
  it('also a delete forever, from Trash and nothing else', async () => {
    const id = await a.receive('Trash', { messageId: '<purge@x>' });
    const stays = await a.receive('Trash', { messageId: '<stays@x>' });
    await a.connect();
    expect(await call('emails:delete', id, undefined, true)).toMatchObject({ success: true, undoId: expect.any(String) });
    a.restart();
    later(60_000);
    await a.connect();
    expect(a.onServer('Trash')).toEqual(['<stays@x>']);
    // The window that would have removed the local copy is gone; the next sync
    // of Trash does it, and takes nothing else.
    await a.reconcile('Trash');
    expect(await a.storage.getEmail(id)).toBeNull();
    expect(await a.folderOf(stays)).toBe('Trash');
  });
});

describe('the Undo time', () => {
  // Breaks: the mail is deleted on the server while the Undo button is showing,
  // or never is.
  it('holds the server change until it is over, then sends it once', async () => {
    const id = await a.receive('INBOX');
    await a.connect();
    await call('emails:moveToTrash', id);
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS - 1);
    expect(a.onServer('INBOX')).toHaveLength(1);
    expect(h.logUserAction).not.toHaveBeenCalled();
    await undoTimeOver();
    expect(a.onServer('INBOX')).toHaveLength(0);
    expect(a.onServer('Trash')).toHaveLength(1);
    // The row follows the mail: it has its number in Trash now.
    expect((await a.storage.getEmail(id))!.uid).toBe(a.server.uidsIn('Trash')[0]);
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith(id, 'delete', expect.objectContaining({ actionValue: JSON.stringify({ destination: 'Trash' }) }), a.storage);
  });

  // Breaks: the window offers Undo for longer than main holds the change (Undo
  // fails), or hides it while the change still waits.
  it('is as long in the window as in main', () => {
    expect(UNDO_DELETE_MS).toBe(UNDO_WINDOW_MS);
  });

  // Breaks: Undo brings the row back here while the server deletes the mail
  // anyway, so it vanishes at the next sync.
  it('Undo keeps the mail here and on the server, as it was', async () => {
    const id = await a.receive('INBOX', { tags: '|INBOX|starred|' });
    const before = await a.storage.getEmail(id);
    await a.connect();
    const { undoId } = await call('emails:moveToTrash', id);
    expect(await a.folderOf(id)).toBe('Trash');
    // Marked read meanwhile: that is not part of the delete.
    await a.storage.updateEmail(id, { tags: `${(await a.storage.getEmail(id))!.tags}read|` });
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });
    await undoTimeOver();

    expect(a.onServer('INBOX')).toHaveLength(1);
    expect(a.onServer('Trash')).toEqual([]);
    const after = (await a.storage.getEmail(id))!;
    expect({ folderId: after.folderId, uid: after.uid }).toEqual({ folderId: before!.folderId, uid: before!.uid });
    expect(after.tags.split('|').filter(Boolean).sort()).toEqual(['INBOX', 'read', 'starred']);
    expect(await a.storage.getPendingOperations()).toEqual([]);
    // An undone delete is not a sign that the user dislikes the sender.
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  // Breaks: a snoozed mail is deleted by mistake, Undo is pressed, and it is
  // back in the Inbox at once instead of on the day it was snoozed to; or a mail
  // the user takes out of the Trash another day disappears into Snoozed.
  it('Undo gives a snoozed mail its snooze back, and only Undo does', async () => {
    const until = Math.floor(Date.now() / 1000) + 86_400;
    const id = await a.receive('INBOX', { tags: '|INBOX|starred|' });
    const other = await a.receive('INBOX');
    await a.storage.snoozeEmail(id, until);
    await a.storage.snoozeEmail(other, until);
    const before = await a.storage.getEmail(id);
    await a.connect();
    const { undoId } = await call('emails:moveToTrash', id);
    expect(await a.storage.getEmail(id)).toMatchObject({ snoozeUntil: null, snoozeOriginalTags: null });
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });

    const after = (await a.storage.getEmail(id))!;
    expect([after.snoozeUntil, after.snoozeOriginalTags, after.folderId]).toEqual([until, '|INBOX|starred|', before!.folderId]);
    expect(after.tags.split('|').filter(Boolean).sort()).toEqual(['INBOX', 'snoozed', 'starred']);

    await call('emails:moveToTrash', other);
    await undoTimeOver();
    expect(await call('emails:restoreFromTrash', [other])).toMatchObject({ success: true });
    expect(await a.storage.getEmail(other)).toMatchObject({ snoozeUntil: null, tags: '|INBOX|' });
    // The first one comes back at its time, like any snoozed mail.
    expect(await a.storage.getDueSnoozedEmails()).toEqual([]);
    later(86_400_000);
    expect((await a.storage.getDueSnoozedEmails()).map((due) => due.emailId)).toEqual([id]);
  });

  // Breaks: a delete forever that was undone still removes the mail when the
  // time is over.
  it('Undo of a delete forever keeps the mail in Trash', async () => {
    const id = await a.receive('Trash');
    await a.connect();
    const { undoId } = await call('emails:delete', id, undefined, true);
    expect(await a.folderOf(id)).toBe('Trash'); // kept until the time is over
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });
    await undoTimeOver();
    expect(await a.folderOf(id)).toBe('Trash');
    expect(a.onServer('Trash')).toHaveLength(1);
  });

  // Breaks: a mail deleted forever stays in the list until the folder is
  // opened again.
  it('a delete forever removes the row when the time is over, and tells the list', async () => {
    const id = await a.receive('Trash');
    await a.connect();
    await call('emails:delete', id, undefined, true);
    await undoTimeOver();
    expect(await a.storage.getEmail(id)).toBeNull();
    expect(a.onServer('Trash')).toEqual([]);
    expect(h.sent).toEqual([['folders:updated', { accountId: 'acct-a', folderPath: 'Trash' }]]);
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith(id, 'delete', expect.objectContaining({ actionValue: JSON.stringify({ permanent: true }) }), a.storage);
  });
});

describe('offline and before the first connect', () => {
  // Breaks: without network the delete is refused or forgotten, or Undo cannot
  // take it back.
  it('a delete is stored, and Undo takes it back, before the account has ever connected', async () => {
    const kept = await a.receive('INBOX', { messageId: '<kept@x>' });
    const deleted = await a.receive('INBOX', { messageId: '<deleted@x>' });
    const first = await call('emails:moveToTrash', kept);
    const second = await call('emails:moveToTrash', deleted);
    expect([first.success, second.success]).toEqual([true, true]);
    expect(await call('emails:undoDelete', first.undoId)).toEqual({ success: true });

    await undoTimeOver(); // the time runs out offline
    await a.connect();
    expect(a.onServer('INBOX')).toEqual(['<kept@x>']);
    expect(a.onServer('Trash')).toEqual(['<deleted@x>']);
    expect(await a.folderOf(kept)).toBe('INBOX');
  });

  // Breaks: a delete is shown as done although nothing could be written down.
  it('changes nothing when the account has no queue yet', async () => {
    const inbox = await a.receive('INBOX');
    const trash = await a.receive('Trash');
    h.withoutEngine.add('acct-a');
    expect(await call('emails:moveToTrash', inbox)).toEqual({ success: false, error: CHANGE_NOT_STORED_MESSAGE });
    expect(await call('emails:delete', trash, undefined, true)).toEqual({ success: false, error: CHANGE_NOT_STORED_MESSAGE });
    expect([await a.folderOf(inbox), await a.folderOf(trash)]).toEqual(['INBOX', 'Trash']);
  });

  // Breaks: the disk refuses the queue row and the mail is shown as deleted
  // anyway, or the row cannot be re-filed and the server deletes the mail.
  it('changes nothing when either half of the delete cannot be stored', async () => {
    const id = await a.receive('INBOX');
    const save = vi.spyOn(a.storage, 'savePendingOperationsBatch').mockRejectedValueOnce(new Error('disk full: sentinel-path'));
    expect(await call('emails:moveToTrash', id)).toMatchObject({ success: false });
    expect(await a.folderOf(id)).toBe('INBOX');
    save.mockRestore();

    vi.spyOn(a.storage, 'updateEmail').mockRejectedValueOnce(new Error('database is locked: sentinel-path'));
    expect(await call('emails:moveToTrash', id)).toMatchObject({ success: false });
    expect(await a.folderOf(id)).toBe('INBOX');
    expect(await a.storage.getPendingOperations()).toEqual([]);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});

describe('two accounts', () => {
  // Breaks: a delete in "All Inboxes", or its Undo, reaches the account on
  // screen instead of the one the mail is in.
  it('a delete and its Undo stay in the account the mail belongs to', async () => {
    const other = await b.receive('INBOX', { messageId: '<b1@x>' });
    await b.receive('INBOX', { messageId: '<b2@x>' });
    await a.receive('INBOX', { messageId: '<a1@x>' });
    await a.connect();
    await b.connect();
    const { undoId } = await call('emails:moveToTrash', other, 'acct-b');
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });
    await undoTimeOver();
    expect(await b.folderOf(other)).toBe('INBOX');

    await call('emails:moveToTrash', other, 'acct-b');
    await undoTimeOver();
    expect(b.onServer('Trash')).toEqual(['<b1@x>']);
    expect(b.onServer('INBOX')).toEqual(['<b2@x>']);
    expect(a.onServer('INBOX')).toEqual(['<a1@x>']);
  });
});

describe('Undo that comes too late, twice, or after something else', () => {
  // Breaks: Undo says "done" for mail the server has already deleted.
  it('says so once the time is over, and the second time', async () => {
    const id = await a.receive('INBOX');
    await a.connect();
    const { undoId } = await call('emails:moveToTrash', id);
    await undoTimeOver();
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: false, error: UNDO_TOO_LATE_MESSAGE });
    expect(await a.folderOf(id)).toBe('Trash');

    const again = await a.receive('INBOX');
    const second = await call('emails:moveToTrash', again);
    expect((await call('emails:undoDelete', second.undoId)).success).toBe(true);
    expect((await call('emails:undoDelete', second.undoId)).success).toBe(false);
    expect((await call('emails:undoDelete', 'never-given')).success).toBe(false);
  });

  // Breaks: the change is on its way to the server, Undo puts the row back
  // here, and the mail is gone at the next sync.
  it('leaves the delete standing when the queue has already handed it over', async () => {
    const id = await a.receive('INBOX');
    const { undoId } = await call('emails:moveToTrash', id);
    const [op] = await a.storage.getPendingOperations();
    await a.storage.claimPendingOperations([op.id], Math.floor(Date.now() / 1000) + 60);
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: false, error: UNDO_TOO_LATE_MESSAGE });
    expect(await a.folderOf(id)).toBe('Trash');
    expect(h.logUserAction).toHaveBeenCalledOnce(); // the delete counts after all
  });

  // Breaks: the queue cannot be read, and Undo reports success while the change
  // is still going to run.
  it('fails, and moves nothing back, when the queue cannot be asked', async () => {
    const id = await a.receive('INBOX');
    const { undoId } = await call('emails:moveToTrash', id);
    vi.spyOn(a.storage, 'cancelHeldOperations').mockRejectedValueOnce(new Error('database is locked: sentinel-path'));
    expect(await call('emails:undoDelete', undoId)).toMatchObject({ success: false });
    expect(await a.folderOf(id)).toBe('Trash');
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: Undo pulls a mail out of the folder the user has moved it to since,
  // or takes back the delete that move was waiting for: the mail then stays in
  // the Inbox on the server and in the other folder here.
  it('leaves a mail that has been moved on in its new folder, here and on the server', async () => {
    const id = await a.receive('INBOX', { messageId: '<moved@x>' });
    await a.connect();
    const { undoId } = await call('emails:moveToTrash', id);
    expect(await call('emails:moveToFolder', id, 'f-sent')).toEqual({ success: true });
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: false, error: MOVED_ON_MESSAGE });
    await undoTimeOver();
    expect(await a.folderOf(id)).toBe('Sent');
    expect(a.onServer('Sent')).toEqual(['<moved@x>']);
    expect(h.logUserAction).not.toHaveBeenCalled(); // not a mail the user wanted gone
  });

  // Breaks: Undo right after Restore says it failed, although the mail is back.
  it('has nothing left to do for a mail that is back where it was', async () => {
    const id = await a.receive('INBOX', { messageId: '<back@x>' });
    await a.connect();
    const { undoId } = await call('emails:moveToTrash', id);
    expect((await call('emails:restoreFromTrash', [id])).success).toBe(true);
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });
    await undoTimeOver();
    expect(await a.folderOf(id)).toBe('INBOX');
    expect([a.onServer('INBOX'), a.onServer('Trash')]).toEqual([['<back@x>'], []]);
  });

  // Breaks: the database is busy for a moment while Undo runs. The server was
  // already told to leave the mail where it is, so it stays in Trash here and in
  // the Inbox there, and Undo cannot be pressed again.
  it('tries again when the row cannot be put back at first', async () => {
    const id = await a.receive('INBOX', { messageId: '<busy@x>' });
    await a.connect();
    const { undoId } = await call('emails:moveToTrash', id);
    vi.spyOn(a.storage, 'updateEmail').mockRejectedValueOnce(new Error('database is locked: sentinel-path'));
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });
    await undoTimeOver();
    expect(await a.folderOf(id)).toBe('INBOX');
    expect(a.onServer('INBOX')).toEqual(['<busy@x>']);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: as above, when the row cannot be put back at all: the user reads
  // "could not undo", and here and there still disagree about the mail.
  it.each([
    ['its folder counts as before', 1],
    ['its folder was numbered anew by the server meanwhile', 99],
  ])('deletes the mail after all when the row cannot be put back (%s)', async (_case, uidValidity) => {
    const id = await a.receive('INBOX', { messageId: '<stuck@x>' });
    await a.receive('INBOX', { messageId: '<other@x>' });
    await a.connect();
    const { undoId } = await call('emails:moveToTrash', id);
    a.account.run('UPDATE folders SET uid_validity = ? WHERE path = ?', uidValidity, 'INBOX');
    const update = vi.spyOn(a.storage, 'updateEmail').mockRejectedValue(new Error('disk full: sentinel-path'));
    expect(await call('emails:undoDelete', undoId)).toMatchObject({ success: false });
    update.mockRestore();
    expect(await a.folderOf(id)).toBe('Trash');
    const [waiting] = await a.storage.getPendingOperations();
    // The old number may name another mail by now: then only the Message-ID.
    expect(waiting.uid > 0).toBe(uidValidity === 1);
    await undoTimeOver();
    expect([a.onServer('INBOX'), a.onServer('Trash')]).toEqual([['<other@x>'], ['<stuck@x>']]);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: nothing can be stored at all, and Undo reports success or hangs.
  it('says it failed when neither the row nor the delete can be stored again', async () => {
    const id = await a.receive('INBOX');
    const { undoId } = await call('emails:moveToTrash', id);
    vi.spyOn(a.storage, 'updateEmail').mockRejectedValue(new Error('disk full: sentinel-path'));
    vi.spyOn(a.storage, 'savePendingOperationsBatch').mockRejectedValue(new Error('disk full: sentinel-path'));
    expect(await call('emails:undoDelete', undoId)).toMatchObject({ success: false });
    expect(await a.folderOf(id)).toBe('Trash');
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: the folder was numbered anew by the server in those seconds and the
  // old number, put back, now names another mail.
  it('does not put back a number from an old numbering of the folder', async () => {
    const id = await a.receive('INBOX');
    const { undoId } = await call('emails:moveToTrash', id);
    a.account.run('UPDATE folders SET uid_validity = 99 WHERE path = ?', 'INBOX');
    await call('emails:undoDelete', undoId);
    expect(await a.folderOf(id)).toBe('INBOX');
    expect((await a.storage.getEmail(id))!.uid).toBeNull();
  });

  // Breaks: a failed recount turns a good Undo into an error message.
  it('is done even when the folder counts cannot be refreshed', async () => {
    const id = await a.receive('INBOX');
    const { undoId } = await call('emails:moveToTrash', id);
    vi.spyOn(a.storage, 'recalculateFolderCounts').mockRejectedValueOnce(new Error('busy'));
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: true });
    expect(await a.folderOf(id)).toBe('INBOX');
  });
});

describe('where a mail out of Trash goes back to', () => {
  // As the background header check really stores it: see `verdictRows`.
  const storedAsUnchecked = verdictRows(
    [{ id: 'sent', uid: 1, ownMail: true, knownSpammer: false }], new Map([[1, { uid: 1, envelope: {} } as never]]),
  )[0].authStatus!;
  const inTrash = async (over: Record<string, unknown>) => {
    const id = await a.receive('Trash', { messageId: '<m@x>', ...over } as never);
    expect((await call('emails:restoreFromTrash', [id])).success).toBe(true);
    await undoTimeOver();
    return { here: await a.folderOf(id), server: ['INBOX', 'Sent', 'INBOX.Drafts', 'Trash'].filter((path) => a.onServer(path).includes('<m@x>')) };
  };
  beforeEach(async () => { h.sendAs = ['sales@acme.example']; await a.connect(); });

  // THE regression: a restored draft was in the Inbox, where it cannot be opened
  // for writing, and mail the user had sent stood among the mail they received.
  it.each([
    ['a draft', { tags: '|Trash|draft|', fromAddress: 'asha@acme.example' }, 'INBOX.Drafts'],
    ['mail the account sent', { fromAddress: 'asha@acme.example' }, 'Sent'],
    ['mail sent under another address of this account', { fromAddress: 'Sales@acme.example' }, 'Sent'],
    ['sent mail whose copy names the sending computer (Gmail)', { fromAddress: 'asha@acme.example', originIp: '198.51.100.7' }, 'Sent'],
    // Breaks: sent mail that is not brand new is restored to the Inbox: the header check has read it by then.
    ['sent mail the header check has read, and found nothing on', { fromAddress: 'asha@acme.example', authStatus: storedAsUnchecked }, 'Sent'],
    ['any other mail', { fromAddress: 'ben@acme.example' }, 'INBOX'],
    // Breaks: mail the user RECEIVED disappears into Sent.
    ['mail from the user\'s other account', { fromAddress: 'asha@other.example' }, 'INBOX'],
    ['mail that only claims to be from the user', { fromAddress: 'asha@acme.example', authStatus: '{"spf":"fail"}' }, 'INBOX'],
    ['the same when only part of the check gave an answer', { fromAddress: 'asha@acme.example', authStatus: '{"spf":"unknown","dkim":"unknown","dmarc":"fail","overall":"fail"}' }, 'INBOX'],
    ['the same on a server that checks no sender', { fromAddress: 'asha@acme.example', originIp: '198.51.100.7', spamScore: 0 }, 'INBOX'],
    // Breaks: the scans of an office machine that mails under the user's own address, deleted by mistake, are looked for in vain in the Inbox.
    ['mail to the user from their own address, over the local network', {
      fromAddress: 'asha@acme.example', toAddress: 'Asha <Asha@acme.example>', authStatus: storedAsUnchecked, spamScore: 0,
    }, 'INBOX'],
    ['the same with the user in Cc, under another address of theirs', {
      fromAddress: 'asha@acme.example', toAddress: 'ben@acme.example', ccAddress: 'sales@acme.example', authStatus: storedAsUnchecked, spamScore: 0,
    }, 'INBOX'],
    // Breaks: sent mail that was first read when it was in Trash already (deleted by another device) goes to the Inbox.
    ['sent mail that got a score in Trash', {
      fromAddress: 'asha@acme.example', toAddress: 'ben@acme.example', ccAddress: null, authStatus: storedAsUnchecked, spamScore: 0,
    }, 'Sent'],
  ])('%s', async (_what, over, path) => {
    expect(await inTrash(over)).toEqual({ here: path, server: [path] });
  });

  // Breaks: a delete that still waits is undone into the wrong folder, or the mail comes back nowhere.
  it('also while the delete still waits, and when the send-as addresses cannot be read', async () => {
    h.sendAs = null;
    const id = await a.receive('Sent', { messageId: '<m@x>', fromAddress: 'asha@acme.example' });
    await call('emails:moveToTrash', id);
    expect((await call('emails:restoreFromTrash', [id])).success).toBe(true);
    await undoTimeOver();
    expect([await a.folderOf(id), a.onServer('Sent'), a.onServer('Trash')]).toEqual(['Sent', ['<m@x>'], []]);
  });

  it('goes to the Inbox when the account has no Drafts folder', async () => {
    const folders = await a.storage.getFolders();
    vi.spyOn(a.storage, 'getFolders').mockResolvedValue(folders.filter((folder) => !folder.path.includes('Drafts')));
    expect(await inTrash({ tags: '|Trash|draft|' })).toEqual({ here: 'INBOX', server: ['INBOX'] });
  });
});

describe('taking a mail back out of Trash while its delete still waits', () => {
  /** The mail is in `path` here and there, under the server's number, and nothing waits any more. */
  const settledIn = async (account: MailActionAccount, id: string, messageId: string, path: string) => {
    for (const folder of ['INBOX', 'Sent', 'Trash']) expect([folder, account.onServer(folder)]).toEqual([folder, folder === path ? [messageId] : []]);
    expect(await account.folderOf(id)).toBe(path);
    expect((await account.storage.getEmail(id))!.uid).toBe(account.server.uidsIn(path)[0]);
    expect(await account.storage.getPendingOperations()).toEqual([]);
    expect(await account.storage.getFailedOperations()).toEqual([]);
  };
  const ways: Array<[string, string, (id: string) => Promise<any>]> = [
    ['Move to another folder', 'Sent', (id) => call('emails:moveToFolder', id, 'f-sent')],
    ['Move to where it was', 'INBOX', (id) => call('emails:moveToFolder', id, 'f-inbox')],
    ['Move of several', 'Sent', (id) => call('emails:bulkMoveToFolder', [id], 'f-sent')],
    ['Restore from Trash', 'INBOX', (id) => call('emails:restoreFromTrash', [id])],
  ];

  // THE regression: the move was answered as done, nothing was queued, and the
  // waiting delete put the mail in Trash on the server while the app showed it
  // elsewhere. That is exactly what "you can still move it back" tells users to do.
  it.each(ways)('%s holds, while the account is connected', async (_way, path, act) => {
    const id = await a.receive('INBOX', { messageId: '<m@x>' });
    await a.connect();
    await call('emails:moveToTrash', id);
    expect(await act(id)).toMatchObject({ success: true });
    await undoTimeOver();
    await settledIn(a, id, '<m@x>', path);
    // A mail the user took back is not one whose sender they want less of.
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  it.each(ways)('%s holds, offline and long after the Undo time', async (_way, path, act) => {
    const id = await a.receive('INBOX', { messageId: '<m@x>' });
    const { undoId } = await call('emails:moveToTrash', id);
    await undoTimeOver();
    expect(await call('emails:undoDelete', undoId)).toEqual({ success: false, error: UNDO_TOO_LATE_MESSAGE });
    expect(await act(id)).toMatchObject({ success: true });
    await undoTimeOver();
    await a.connect();
    await settledIn(a, id, '<m@x>', path);
  });

  it.each(ways)('%s holds, after the app was closed in between', async (_way, path, act) => {
    const id = await a.receive('INBOX', { messageId: '<m@x>' });
    await call('emails:moveToTrash', id);
    a.restart();
    expect(await act(id)).toMatchObject({ success: true });
    a.restart();
    later(60_000);
    await a.connect();
    await settledIn(a, id, '<m@x>', path);
  });

  // Breaks: the move goes to the account on screen, which does not have the mail.
  it('holds in the account the mail belongs to', async () => {
    const id = await b.receive('INBOX', { messageId: '<b@x>' });
    await a.receive('INBOX', { messageId: '<a@x>' });
    await a.connect();
    await b.connect();
    await call('emails:moveToTrash', id, 'acct-b');
    expect(await call('emails:moveToFolder', id, 'f-sent', 'acct-b')).toEqual({ success: true });
    await undoTimeOver();
    await settledIn(b, id, '<b@x>', 'Sent');
    expect(a.onServer('INBOX')).toEqual(['<a@x>']);
  });

  // Breaks: a copy made out of Trash in that time never exists on the server.
  it('a copy is made too, and the original stays in Trash', async () => {
    const id = await a.receive('INBOX', { messageId: '<m@x>' });
    await a.connect();
    await call('emails:moveToTrash', id);
    expect(await call('emails:copyToFolder', id, 'f-sent')).toEqual({ success: true });
    await undoTimeOver();
    expect([a.onServer('Trash'), a.onServer('Sent')]).toEqual([['<m@x>'], ['<m@x>']]);
  });

  // Breaks: the move cannot be stored and is shown as done, or half of it is
  // kept: the mail is somewhere here where the server will never have it.
  it('changes nothing when either half of the move cannot be stored', async () => {
    const id = await a.receive('INBOX', { messageId: '<m@x>' });
    await call('emails:moveToTrash', id);
    for (const [method, error] of [['savePendingOperationsBatch', 'disk full'], ['updateEmail', 'database is locked'], ['getPendingOperations', 'busy']] as const) {
      const broken = vi.spyOn(a.storage, method).mockRejectedValue(new Error(`${error}: sentinel-path`));
      expect(await call('emails:moveToFolder', id, 'f-sent')).toMatchObject({ success: false });
      broken.mockRestore();
    }
    h.withoutEngine.add('acct-a');
    expect(await call('emails:moveToFolder', id, 'f-sent')).toEqual({ success: false, error: CHANGE_NOT_STORED_MESSAGE });
    expect(await a.folderOf(id)).toBe('Trash');
    await undoTimeOver();
    await a.connect();
    expect(a.onServer('Trash')).toEqual(['<m@x>']); // the delete stands
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: a mail without a Message-ID cannot be found again behind the delete
  // that waits, and its move is answered as done and lost.
  it('is refused for a mail that could not be found again, until it has arrived', async () => {
    const id = await a.receive('INBOX', { messageId: '<missing-7@local>' });
    await a.connect();
    await call('emails:moveToTrash', id);
    expect(await call('emails:bulkMoveToFolder', [id], 'f-sent')).toMatchObject({ success: false, error: STILL_MOVING_MESSAGE, data: { failedIds: [id] } });
    expect((await call('emails:restoreFromTrash', [id])).data.failedIds).toEqual([id]);
    await undoTimeOver();
    const uid = a.server.uidsIn('Trash')[0];
    expect((await a.storage.getEmail(id))!.uid).toBe(uid);
  });

  // Breaks: a mail that exists only here can no longer be moved at all.
  it('moves a mail the server never had, here', async () => {
    const id = await a.receive('INBOX', { messageId: '<missing-8@local>', uid: null as never });
    expect(await call('emails:moveToFolder', id, 'f-sent')).toEqual({ success: true });
    expect(await a.folderOf(id)).toBe('Sent');
    expect(await a.storage.getPendingOperations()).toEqual([]);
  });

  describe('after "Delete forever"', () => {
    // Breaks: the user takes the mail out of Trash in the last second and it is
    // deleted forever all the same, here or on the server.
    it.each(ways)('%s keeps the mail', async (_way, path, act) => {
      const id = await a.receive('Trash', { messageId: '<m@x>' });
      await a.receive('Trash', { messageId: '<purged@x>', id: 'purged' });
      await a.connect();
      const { undoId } = await call('emails:delete', id, undefined, true);
      await call('emails:delete', 'purged', undefined, true); // that one still goes
      expect(await act(id)).toMatchObject({ success: true });
      expect(await call('emails:undoDelete', undoId)).toEqual({ success: false, error: MOVED_ON_MESSAGE });
      await undoTimeOver();
      await settledIn(a, id, '<m@x>', path);
      expect(await a.storage.getEmail('purged')).toBeNull();
    });

    it('also after the app was closed in between', async () => {
      const id = await a.receive('Trash', { messageId: '<m@x>' });
      await call('emails:delete', id, undefined, true);
      a.restart();
      later(60_000);
      expect(await call('emails:moveToFolder', id, 'f-sent')).toEqual({ success: true });
      await undoTimeOver();
      await a.connect();
      await settledIn(a, id, '<m@x>', 'Sent');
    });

    // Breaks: the mail server is deleting the mail and the move says "done".
    it('is refused once the server has been told', async () => {
      const id = await a.receive('Trash');
      await call('emails:delete', id, undefined, true);
      vi.spyOn(a.storage, 'cancelHeldOperations').mockResolvedValueOnce([]);
      expect(await call('emails:moveToFolder', id, 'f-sent')).toEqual({ success: false, error: BEING_DELETED_MESSAGE });
      expect(await a.folderOf(id)).toBe('Trash');
    });
  });
});

describe('mail the server does not number yet', () => {
  // Breaks: a mail just moved (it has no number until the move is done) is
  // deleted here only, and is back after the next sync.
  it('is found on the server by its Message-ID', async () => {
    const id = await a.receive('INBOX', { messageId: '<no-number@x>', uid: null as never });
    await a.connect();
    expect((await call('emails:moveToTrash', id)).success).toBe(true);
    await undoTimeOver();
    expect(a.onServer('Trash')).toEqual(['<no-number@x>']);
  });

  // Breaks: "Delete forever" of a mail that was moved to Trash a moment ago
  // removes another mail, or only the row here.
  it('and deleted forever by it, alone', async () => {
    const id = await a.receive('Trash', { messageId: '<no-number@x>', uid: null as never });
    await a.receive('Trash', { messageId: '<stays@x>' });
    await a.connect();
    expect(await call('emails:delete', id, undefined, true)).toMatchObject({ success: true, undoId: expect.any(String) });
    await undoTimeOver();
    expect(a.onServer('Trash')).toEqual(['<stays@x>']);
    expect(await a.storage.getEmail(id)).toBeNull();
  });

  // Breaks: a mail that exists only here (never on a server) cannot be deleted,
  // or leaves a request in the queue that can never be carried out.
  it('is deleted here when the server never had it', async () => {
    const inbox = await a.receive('INBOX', { messageId: '<missing-1@local>', uid: null as never });
    const trash = await a.receive('Trash', { messageId: '<missing-2@local>', uid: null as never });
    const moved = await call('emails:moveToTrash', inbox);
    expect(await a.folderOf(inbox)).toBe('Trash');
    expect((await call('emails:undoDelete', moved.undoId)).success).toBe(true);
    expect(await a.folderOf(inbox)).toBe('INBOX');

    expect(await call('emails:delete', trash, undefined, true)).toEqual({ success: true });
    expect(await a.storage.getEmail(trash)).toBeNull();
    expect(await a.storage.getPendingOperations()).toEqual([]);
  });

  // Breaks: "Delete" on a mail that is in Trash already takes it off the
  // screen and does nothing.
  it('says when a mail is in Trash already', async () => {
    const id = await a.receive('Trash');
    expect(await call('emails:moveToTrash', id)).toEqual({ success: false, error: ALREADY_IN_TRASH_MESSAGE });
  });
});
