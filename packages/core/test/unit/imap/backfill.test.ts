import { describe, it, expect, vi } from 'vitest';

import { BACKFILL_UID_SPAN } from '../../../src/config/sync';
import { FolderSyncer } from '../../../src/imap/folder-syncer';

// Unit tests for FolderSyncer.backfillChunk — the downward UID paging that the
// background historical backfill drives. Pure logic: a mock IMAP client + mock
// storage + a spy MessageProcessor. No network, no DB, no real account.

const PROCESS_RESULT = { inserted: 0, updated: 0, skipped: 0, errors: 0, maxUid: 0, insertedIds: [] as string[], relinkedFromFolders: [] as string[], erroredUids: [] as number[] };

function makeSyncer(inserted = 0) {
  const fs = new FolderSyncer();
  const processBatch = vi.fn(async () => ({ ...PROCESS_RESULT, inserted }));
  (fs as any).messageProcessor = { processBatch };
  return { fs, processBatch };
}

function makeStorage(oldestUid: number | null) {
  return {
    getOldestUidInFolder: vi.fn(async () => oldestUid),
    updateFolder: vi.fn(async () => {}),
  };
}

function makeClient(messages: any[] = []) {
  return {
    selectFolder: vi.fn(async () => ({})),
    fetchMessagesByUidRange: vi.fn(async () => messages),
  };
}

const folder = (over: Record<string, any> = {}) => ({
  id: 'f1',
  path: 'INBOX',
  backfillOldestUid: null,
  backfillComplete: false,
  serverMessageCount: 5000,
  lastSyncTime: 123,
  lastSyncUid: 4999,
  ...over,
});

describe('FolderSyncer.backfillChunk', () => {
  it('first chunk pages down from the oldest local UID by SPAN', async () => {
    const { fs, processBatch } = makeSyncer();
    const storage = makeStorage(10000);
    const client = makeClient([]);

    const r = await (fs as any).backfillChunk(client, folder(), storage);

    expect(storage.getOldestUidInFolder).toHaveBeenCalledWith('f1');
    expect(r.hiUid).toBe(9999);
    expect(r.loUid).toBe(10000 - BACKFILL_UID_SPAN); // 9999 - SPAN + 1
    expect(r.done).toBe(false);
    expect(client.fetchMessagesByUidRange).toHaveBeenCalledWith(r.loUid, 9999, expect.objectContaining({ fetchBody: false }));
    expect(storage.updateFolder).toHaveBeenCalledWith('f1', { backfillOldestUid: r.loUid });
    expect(processBatch).not.toHaveBeenCalled(); // no messages fetched
  });

  it('advances the persisted floor even across an EMPTY (gap) range', async () => {
    const { fs } = makeSyncer();
    const storage = makeStorage(null);
    const client = makeClient([]); // UID gap: range holds no messages

    const r = await (fs as any).backfillChunk(client, folder({ backfillOldestUid: 5000 }), storage);

    expect(r.hiUid).toBe(4999);
    expect(r.loUid).toBe(5000 - BACKFILL_UID_SPAN);
    expect(r.fetched).toBe(0);
    expect(r.done).toBe(false);
    // Floor advanced despite zero messages — this is what guarantees termination.
    expect(storage.updateFolder).toHaveBeenCalledWith('f1', { backfillOldestUid: r.loUid });
  });

  it('marks COMPLETE when the floor reaches UID 1', async () => {
    const { fs } = makeSyncer();
    const storage = makeStorage(null);
    const client = makeClient([]);

    const r = await (fs as any).backfillChunk(client, folder({ backfillOldestUid: 300 }), storage);

    expect(r.loUid).toBe(1);
    expect(r.hiUid).toBe(299);
    expect(r.done).toBe(true);
    expect(storage.updateFolder).toHaveBeenCalledWith('f1', { backfillOldestUid: 1, backfillComplete: true });
  });

  it('completes immediately (no fetch) when the anchor is already at the bottom', async () => {
    const { fs } = makeSyncer();
    const storage = makeStorage(null);
    const client = makeClient([]);

    const r = await (fs as any).backfillChunk(client, folder({ backfillOldestUid: 1 }), storage);

    expect(r.done).toBe(true);
    expect(client.fetchMessagesByUidRange).not.toHaveBeenCalled();
    expect(storage.updateFolder).toHaveBeenCalledWith('f1', { backfillOldestUid: 1, backfillComplete: true });
  });

  it('inserts fetched messages QUIETLY (no pipeline/categorization)', async () => {
    const { fs, processBatch } = makeSyncer(2);
    const storage = makeStorage(null);
    const client = makeClient([{ uid: 900 }, { uid: 800 }]);

    const r = await (fs as any).backfillChunk(client, folder({ backfillOldestUid: 1000 }), storage);

    expect(r.fetched).toBe(2);
    expect(r.inserted).toBe(2);
    // The 5th arg MUST be quiet — that's what suppresses categorisation
    // + the prefetch wake for historical mail.
    expect(processBatch).toHaveBeenCalledWith(
      expect.any(Array), expect.any(Object), storage, undefined, { quiet: true, client },
    );
  });

  // CHANGED on purpose: a never-read folder used to answer "not done" until a
  // sync had read it. For a folder nobody opens that never came, so the scheduler
  // asked every few seconds without end and new mail of a background account came
  // up to 160 s late (its Inbox watch shares the connection).
  const neverRead = (over = {}) => folder({ backfillOldestUid: null, lastSyncTime: null, lastSyncUid: null, serverMessageCount: 0, ...over });

  it('is done with an empty folder that was never read, after asking the server once', async () => {
    const { fs } = makeSyncer();
    const storage = makeStorage(null);
    const client = { ...makeClient([]), getFolderStatus: vi.fn(async () => ({ messages: 0, uidNext: 1 })) };

    const r = await (fs as any).backfillChunk(client, neverRead(), storage);

    expect(r.done).toBe(true);
    expect(storage.updateFolder).toHaveBeenCalledWith('f1', { backfillComplete: true });
    expect(client.selectFolder).not.toHaveBeenCalled();
  });

  // Breaks: the history of a folder nobody has opened is never downloaded, so search does not find it.
  it('reads a never-read folder that has mail, from the newest down', async () => {
    const { fs, processBatch } = makeSyncer(1);
    const storage = makeStorage(null);
    const client = { ...makeClient([{ uid: 700 }]), getFolderStatus: vi.fn(async () => ({ messages: 1, uidNext: 701 })) };

    const r = await (fs as any).backfillChunk(client, neverRead(), storage);

    expect(client.fetchMessagesByUidRange).toHaveBeenCalledWith(Math.max(1, 701 - BACKFILL_UID_SPAN), 700, expect.any(Object));
    expect(r).toMatchObject({ fetched: 1, inserted: 1 });
    expect(processBatch.mock.calls[0]).toContainEqual({ quiet: true, client });
  });

  // Breaks: a server that could not say how much mail there is counts as an empty folder, and its history never comes.
  it('does not take a missing answer for an empty folder', async () => {
    const { fs } = makeSyncer();
    const storage = makeStorage(null);
    const failing = { ...makeClient([]), getFolderStatus: vi.fn(async () => { throw new Error('timeout'); }) };
    await expect((fs as any).backfillChunk(failing, neverRead(), storage)).rejects.toThrow('timeout');

    const unnumbered = { ...makeClient([]), getFolderStatus: vi.fn(async () => ({ messages: 5, uidNext: 0 })) };
    expect((await (fs as any).backfillChunk(unnumbered, neverRead(), storage)).done).toBe(false);
    expect(storage.updateFolder).not.toHaveBeenCalled();
  });

  it('completes a synced-but-empty folder', async () => {
    const { fs } = makeSyncer();
    const storage = makeStorage(null);
    const client = makeClient([]);

    const r = await (fs as any).backfillChunk(
      client,
      folder({ backfillOldestUid: null, lastSyncTime: 123, serverMessageCount: 0 }),
      storage,
    );

    expect(r.done).toBe(true);
    expect(storage.updateFolder).toHaveBeenCalledWith('f1', { backfillComplete: true });
  });

  it('completes (does not spin) when the client cannot page by UID range', async () => {
    const { fs } = makeSyncer();
    const storage = makeStorage(5000);
    const client = { selectFolder: vi.fn() } as any; // no fetchMessagesByUidRange

    const r = await (fs as any).backfillChunk(client, folder(), storage);

    expect(r.done).toBe(true);
    expect(storage.updateFolder).toHaveBeenCalledWith('f1', { backfillComplete: true });
  });
});
