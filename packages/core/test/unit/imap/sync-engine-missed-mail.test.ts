import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';
import type { IMAPFolder } from '../../../src/types/imap';

/**
 * The look for missed mail when IDLE starts (realtime-manager.test.ts covers it
 * by itself), here with the real engine: it is the engine that knows whether a
 * sync is running. After a launch and after a wake both start at the same moment.
 */

const INBOX: IMAPFolder = { name: 'INBOX', path: 'INBOX', delimiter: '/', specialUse: null, subscribed: true, selectable: true, children: [] };

beforeEach(() => {
  resetFakeMessageIds();
  resetFakeStorageIds();
  vi.useFakeTimers();
  for (const level of ['debug', 'log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('SyncEngine — the look for missed mail beside a sync', () => {
  // Breaks: the engine stops telling the live-mail part that it is syncing, both
  // fetch the same mail over one connection, and it is stored and announced twice.
  it('waits for the running sync, then finds what arrived after it', async () => {
    const server = new FakeImapServer({ condstore: true, idle: true });
    await server.connect({} as never);
    server.addFolder('INBOX', { uidValidity: 1 });
    const db = new FakeEmailStorage();
    db.addFolder('INBOX', { uidValidity: 1 });
    const engine = new SyncEngine(db.asStorage());
    vi.spyOn(engine, 'isConnected').mockReturnValue(true);
    const internals = engine as unknown as {
      connectionManager: { _client: unknown; ensureConnection: () => Promise<boolean>; isConnected: () => boolean };
      initializeComponents: () => void;
      folderSyncer: { syncFolder: (...args: unknown[]) => Promise<unknown> };
    };
    internals.connectionManager._client = server;
    internals.connectionManager.ensureConnection = async () => true;
    internals.connectionManager.isConnected = () => true;
    internals.initializeComponents();
    vi.spyOn(server, 'listFolders').mockResolvedValue([INBOX]);
    server.addMessages('INBOX', 2, { subject: 'Known', from: 'a@example.org', to: ['me@example.org'] });
    await engine.syncAll();
    expect(db.rowsTaggedWith('INBOX')).toHaveLength(2);

    // The next sync is busy with the folder while live mail starts.
    let finish!: (result: unknown) => void;
    vi.spyOn(internals.folderSyncer, 'syncFolder').mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const running = engine.syncAll({ skipUnchanged: false }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.isSyncing()).toBe(true);
    server.addMessages('INBOX', 1, { subject: 'Missed', from: 'a@example.org', to: ['me@example.org'] });
    expect(await engine.startRealTime('INBOX')).toBe('idle');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(db.rowsTaggedWith('INBOX')).toHaveLength(2);

    // It ends without the new message, which came after it had asked.
    finish({
      success: true, messagesProcessed: 0, messagesInserted: 0, messagesUpdated: 0,
      flagsUpdated: 0, deletedCount: 0, lastSyncUid: 2, uidValidityChanged: false,
    });
    await running;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(db.rowsTaggedWith('INBOX')).toHaveLength(3);
    await engine.stopRealTime();
  });
});
