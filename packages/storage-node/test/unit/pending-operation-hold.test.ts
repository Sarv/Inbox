import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SQLiteStorage } from '../../src/sqlite-storage';

vi.mock('better-sqlite3', async () => ({
  default: (await import('../../src/test-support/test-db')).TestDatabaseCtor,
}));

// `next_retry_at` of a pending operation is "not before": the time the user has
// to press Undo. These run against the real SQL, because the promise is made
// there: the row is on disk at once, a drain cannot take it early, and Undo and
// a drain can never both win.

const NOW = 1_800_000_000;
const op = (uid: number, notBefore?: number | null) => ({
  type: 'moveToTrash', folderPath: 'INBOX', uid, retryCount: 0, uidValidity: 7, messageId: `<${uid}@x>`,
  ...(notBefore === undefined ? {} : { notBefore }),
});

let storage: SQLiteStorage;
beforeEach(async () => {
  storage = new SQLiteStorage({ dbPath: ':memory:' });
  await storage.initialize();
});
afterEach(async () => { await storage.close(); });

describe('pending operations held for the Undo time', () => {
  // Breaks: a held delete reloaded at the next start has lost its time, or a
  // plain action has gained one and waits.
  it('stores the time on both write paths and reads it back', async () => {
    const single = await storage.savePendingOperation(op(1, NOW + 5));
    const [a, b] = await storage.savePendingOperationsBatch([op(2, NOW + 6), op(3)]);
    const read = await storage.getPendingOperations();
    expect(read.map((r) => [r.id, r.notBefore])).toEqual([[single, NOW + 5], [a, NOW + 6], [b, null]]);
  });

  // Breaks: the mail is deleted on the server while the Undo button is showing.
  it('cannot be claimed before its time, and can from that second on', async () => {
    const [held, plain] = await storage.savePendingOperationsBatch([op(1, NOW + 5), op(2)]);
    expect(await storage.claimPendingOperations([held, plain], NOW + 4)).toEqual([plain]);
    expect(await storage.claimPendingOperations([held], NOW + 5)).toEqual([held]);
    // Default clock: long past.
    const [old] = await storage.savePendingOperationsBatch([op(3, 1)]);
    expect(await storage.claimPendingOperations([old])).toEqual([old]);
  });

  // Breaks: Undo reports success and the server deletes the mail, or the other
  // way round.
  it('is taken back while it waits, once, and never after a claim', async () => {
    const [a, b, plain] = await storage.savePendingOperationsBatch([op(1, NOW + 5), op(2, NOW + 5), op(3)]);
    expect(await storage.cancelHeldOperations([a, plain, 999])).toEqual([a]);
    expect(await storage.cancelHeldOperations([a])).toEqual([]);
    expect(await storage.claimPendingOperations([a, b], NOW + 9)).toEqual([b]);
    expect(await storage.cancelHeldOperations([b])).toEqual([]);
    // A dropped connection puts the claimed row back to 'pending': the server
    // may have carried it out, so it stays out of Undo's reach.
    await storage.updatePendingOperationStatus(b, 'pending');
    expect(await storage.cancelHeldOperations([b])).toEqual([]);
    expect((await storage.getPendingOperations()).map((r) => r.id)).toEqual([b, plain]);
    expect(await storage.cancelHeldOperations([])).toEqual([]);
  });

  // Breaks: the same action done again at once is still held by the older
  // row's time (the two share one row).
  it('an identical action written later replaces the time too', async () => {
    const held = await storage.savePendingOperation(op(1, NOW + 5));
    const again = await storage.savePendingOperation(op(1));
    expect(again).not.toBe(held);
    expect(await storage.claimPendingOperations([again], NOW)).toEqual([again]);
  });

  // Breaks: a server-side flag refresh overwrites a message whose delete waits.
  it('protects its UID like any waiting action', async () => {
    await storage.savePendingOperation(op(1, NOW + 5));
    expect(await storage.getPendingOperationUidsByFolder('INBOX')).toEqual([1]);
  });

  // Breaks: "Retry" on a failed action waits for an old time.
  it('a failed action retried by hand has no time left', async () => {
    const id = await storage.savePendingOperation(op(1, NOW + 5));
    await storage.markPendingOperationFailed(id, 'NO');
    expect(await storage.cancelHeldOperations([id])).toEqual([]);
    await storage.resetFailedOperation(id);
    expect(await storage.claimPendingOperations([id], NOW)).toEqual([id]);
  });

  // Breaks: two actions of the same second are replayed in a random order.
  it('reads actions of one second in the order they were taken', async () => {
    const ids: number[] = [];
    for (const uid of [9, 3, 7]) ids.push(await storage.savePendingOperation(op(uid)));
    expect((await storage.getPendingOperations()).map((r) => r.id)).toEqual(ids);
  });
});

describe('the messages an action is still on its way for', () => {
  // Breaks: a folder numbered anew puts a mail back whose archive waits, or removes the row of one whose retry the user may still press.
  it('are named by Message-ID, per folder without the dead ones, for the whole account with them', async () => {
    const [waiting, , failedMove, failedCategory] = await storage.savePendingOperationsBatch([
      op(1), { ...op(2), folderPath: 'Archive' }, op(3), { ...op(4), type: 'setCategorySelection' }, { ...op(5), messageId: null },
    ]);
    await storage.markPendingOperationFailed(failedMove, 'refused');
    await storage.markPendingOperationFailed(failedCategory, 'refused');
    await storage.updatePendingOperationStatus(waiting, 'executing');

    expect((await storage.getPendingOperationMessageIds('INBOX')).sort()).toEqual(['<1@x>', '<4@x>']);
    expect(await storage.getPendingOperationMessageIds('Archive')).toEqual(['<2@x>']);
    expect((await storage.getPendingOperationMessageIds()).sort()).toEqual(['<1@x>', '<2@x>', '<3@x>', '<4@x>']);
  });

  // Breaks: a mail whose action was discarded is left alone by the sync, as if
  // the user still wanted something of it, until the server has been asked.
  it('are not those the app only wants to read back', async () => {
    await storage.savePendingOperationsBatch([op(1), { ...op(-7), type: 'readBack', messageId: '<7@x>' }]);
    expect(await storage.getPendingOperationMessageIds('INBOX')).toEqual(['<1@x>']);
    expect(await storage.getPendingOperationMessageIds()).toEqual(['<1@x>']);
  });
});

describe('a note kept with a stored action', () => {
  // Breaks: after a line that was cut and a restart, the server copies the mail a second time.
  it('stands beside what the action holds, on every row that is named', async () => {
    const [plain, move, other] = await storage.savePendingOperationsBatch([
      op(1), { ...op(2), type: 'move', data: { destPath: 'Work', emailIdsByUid: { 2: 'e2' } } }, op(3),
    ]);
    const note = { destinationBefore: { path: 'Work', uidNext: 5, uidValidity: 7 } };
    await storage.notePendingOperations([plain, move, 999], note);
    const data = new Map((await storage.getPendingOperations()).map((row) => [row.id, row.data]));
    expect(data.get(plain)).toEqual(note);
    expect(data.get(move)).toEqual({ destPath: 'Work', emailIdsByUid: { 2: 'e2' }, ...note });
    expect(data.get(other) ?? null).toBeNull();
  });
});

describe('the title of the mail a failed action is about', () => {
  // Breaks: the Outbox says "UID 4711" where it should name the mail.
  it('is read for the rows that are still there', async () => {
    await storage.syncFolders([{ id: 'f', name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0, subscribed: true, createdAt: NOW, updatedAt: NOW }] as FolderRecord[]);
    const mail = (id: string, over: Partial<EmailRecord>) => ({
      id, messageId: `<${id}@x>`, threadId: `t-${id}`, folderId: 'f', uid: 1, tags: '|INBOX|', toAddress: 'me@x.test', date: NOW, receivedDate: NOW,
      cleanBody: 'hi', rawBody: 'hi', contentType: 'text', contentHash: id, hasAttachments: false, attachmentCount: 0, createdAt: NOW, updatedAt: NOW, ...over,
    } as EmailRecord);
    await storage.insertEmailBatch([
      mail('a', { subject: 'Quote', fromName: 'Asha', fromAddress: 'asha@x.test' }), mail('b', { uid: 2, subject: '', fromName: null, fromAddress: 'ben@x.test' }),
    ]);
    expect(await storage.getEmailTitles(['b', 'gone', 'a'])).toEqual([
      { id: 'b', subject: '', fromName: null, fromAddress: 'ben@x.test' },
      { id: 'a', subject: 'Quote', fromName: 'Asha', fromAddress: 'asha@x.test' },
    ]);
    expect(await storage.getEmailTitles([])).toEqual([]);
  });
});
