import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IMAPConnectionPool } from '../../../src/imap/connection-pool';
import { ownMailId } from '../../../src/imap/mail-identity';
import { messageIdOperationKey, OperationQueue } from '../../../src/imap/operation-queue';
import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeImapServer, type FakeImapServerOptions } from '../../../src/test-support/fake-imap-server';
import { captureLogs } from '../../../src/test-support/log-capture';
import { IMAPError } from '../../../src/types/imap';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';


// The operation queue is the at-least-once pipeline behind EVERY user action
// (read/unread/star/move/archive/delete/label). A regression here silently loses
// a user's action or applies it twice, so this suite pins the load-bearing
// invariants rather than the implementation details:
//
//   - persist-first: the row exists in SQLite BEFORE the IMAP command is sent,
//     and is deleted only after the server accepted it
//   - batching: N UIDs of the same kind become ONE server command, and a failing
//     batch never swallows the batches behind it
//   - at-least-once + idempotence: a transient failure re-queues WITHOUT burning
//     a retry; a permanent one dead-letters after maxRetries instead of looping
//   - offline: ops queue (never throw) and drain in issue order once connected
//   - concurrency: two drains can't overlap; a mid-sync op defers off the
//     command-serialized primary connection instead of interleaving
//   - flag/move/delete mapping: the right IMAP flags, the destination UID from
//     the server's UID map, \Deleted + EXPUNGE for a hard delete
//
// Everything runs against the shared FakeImapServer, so "one command" claims are
// asserted from its call log instead of a hand-rolled client double.

setLogLevel('error'); // the queue logs an INFO line per op; keep test output readable

// ── errors ────────────────────────────────────────────────────────────────
// Classification (imap-errors) is what decides re-queue vs dead-letter, so use
// messages that really match each branch.

/** Socket-level: isConnectionError → re-queue, no retry burned. */
const connErr = () => new Error('Connection not available');
/** Command-level rejection: no classifier matches → retry ladder → dead-letter. */
const permErr = (msg = 'NO Invalid mailbox name') => new Error(msg);

// ── fake storage ──────────────────────────────────────────────────────────

interface OpRow {
  id: number;
  type: string;
  folderPath: string;
  uid: number;
  data: unknown;
  status: string;
  retryCount: number;
  lastError: string | null;
  attemptedCommand: string | null;
  serverResponse: string | null;
  createdAt: number;
  /** As the real column (v107): the folder's UIDVALIDITY when queued, 0 = none, null = not recorded. */
  uidValidity: number | null;
  /** v107: the message's Message-ID when queued. */
  messageId: string | null;
  /** next_retry_at: unix seconds before which the row must not be claimed. */
  notBefore: number | null;
}

interface EmailRow { id: string; folderId: string; uid: number | null; messageId: string | null; createdAt?: number; manualCategories?: string[] | null; serverCategories?: string[] | null; gmailCategoriesPending?: boolean; gmailImportant?: boolean | null; manualImportant?: boolean | null; tags?: string; spamUserVerdict?: 'spam' | 'ham' | null }

/**
 * In-memory stand-in for the pending_operations / folders / emails methods the
 * queue touches. Faithful to the SQL that matters:
 *   - savePendingOperation is INSERT OR REPLACE on the (type, folder_path, uid)
 *     UNIQUE index → the old row is dropped and the new one gets a FRESH rowid
 *   - getPendingOperations excludes dead-lettered rows and orders by created_at
 *   - getPendingOperationUidsByFolder only reports pending/executing (a 'failed'
 *     op no longer protects the local optimistic value)
 */
function makeFakeStorage() {
  const ops = new Map<number, OpRow>();
  const folders = new Map<string, { id: string; path: string; specialUse?: string; uidValidity?: number | null; rekeyedAt?: number | null }>();
  const emails: EmailRow[] = [];
  let seq = 0;
  let createdSeq = 0;

  const uniqueKey = (o: { type: string; folderPath: string; uid: number }) =>
    `${o.type}|${o.folderPath}|${o.uid}`;

  const insertOrReplace = (op: { type: string; folderPath: string; uid: number; data?: unknown; retryCount: number; uidValidity?: number | null; messageId?: string | null; notBefore?: number | null }) => {
    for (const [id, row] of ops) if (uniqueKey(row) === uniqueKey(op)) ops.delete(id);
    const id = ++seq;
    ops.set(id, {
      id,
      type: op.type,
      folderPath: op.folderPath,
      uid: op.uid,
      data: op.data ?? null,
      status: 'pending',
      retryCount: op.retryCount ?? 0,
      lastError: null,
      attemptedCommand: null,
      serverResponse: null,
      createdAt: ++createdSeq,
      uidValidity: op.uidValidity ?? null,
      messageId: op.messageId ?? null,
      notBefore: op.notBefore ?? null,
    });
    return id;
  };

  return {
    ops,
    folders,
    emails,

    // ---- test-side helpers
    addFolder(path: string, init: { uidValidity?: number | null; rekeyedAt?: number | null } = {}) {
      folders.set(path, { id: `f-${path}`, path, ...init });
      return `f-${path}`;
    },
    addEmail(row: EmailRow) {
      emails.push(row);
      return row;
    },
    /** Rows still on disk, oldest first — "did we really persist / clean up?" */
    rows() {
      return [...ops.values()].sort((a, b) => a.createdAt - b.createdAt);
    },
    statuses() {
      return this.rows().map((r) => r.status);
    },

    // ---- IEmailStorage subset
    async savePendingOperation(op: { type: string; folderPath: string; uid: number; data?: unknown; retryCount: number; uidValidity?: number | null; messageId?: string | null }) {
      return insertOrReplace(op);
    },
    async savePendingOperationsBatch(list: Array<{ type: string; folderPath: string; uid: number; data?: unknown; retryCount: number; uidValidity?: number | null; messageId?: string | null }>) {
      return list.map((op) => insertOrReplace(op));
    },
    /** Compare-and-set, as the real UPDATE … WHERE status = 'pending' and the hold is over. */
    async claimPendingOperations(ids: number[], now = Math.floor(Date.now() / 1000)) {
      return ids.filter((id) => {
        const row = ops.get(id);
        if (!row || row.status !== 'pending' || (row.notBefore !== null && row.notBefore > now)) return false;
        row.status = 'executing';
        row.notBefore = null;
        return true;
      });
    },
    /** As the real DELETE: only a row still held, never one a drain claimed once. */
    async cancelHeldOperations(ids: number[]) {
      return ids.filter((id) => {
        const row = ops.get(id);
        if (!row || row.status !== 'pending' || row.notBefore === null) return false;
        return ops.delete(id);
      });
    },
    async getPendingOperations() {
      return [...ops.values()]
        .filter((r) => r.status !== 'failed')
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((r) => ({ ...r }));
    },
    // As the real SQL: only rows from the folder's CURRENT UID space (or with
    // none recorded) protect a UID.
    getPendingOperationUidsByFolder: vi.fn(async (folderPath: string) => {
      const current = (folders.get(folderPath) as { uidValidity?: number | null } | undefined)?.uidValidity ?? null;
      return [
        ...new Set(
          [...ops.values()]
            .filter((r) => r.folderPath === folderPath && r.uid > 0 && (r.status === 'pending' || r.status === 'executing'))
            .filter((r) => !r.uidValidity || current === null || r.uidValidity === current)
            .map((r) => r.uid),
        ),
      ];
    }),
    async updatePendingOperationStatus(id: number, status: string) {
      const row = ops.get(id);
      if (row) row.status = status;
    },
    async updatePendingOperationRetry(id: number, retryCount: number) {
      const row = ops.get(id);
      if (row) row.retryCount = retryCount;
    },
    async deletePendingOperation(id: number) {
      ops.delete(id);
    },
    async deletePendingOperationsBatch(ids: number[]) {
      for (const id of ids) ops.delete(id);
    },
    async markPendingOperationFailed(
      id: number,
      lastError: string,
      detail?: { attemptedCommand?: string; serverResponse?: string },
    ) {
      const row = ops.get(id);
      if (!row) return;
      row.status = 'failed';
      row.lastError = lastError;
      row.attemptedCommand = detail?.attemptedCommand ?? null;
      row.serverResponse = detail?.serverResponse ?? null;
    },
    /** As the real one: only a failed row is thrown away, and it says whether it was there. */
    async deleteFailedOperation(id: number) {
      return ops.get(id)?.status === 'failed' && ops.delete(id);
    },
    /** As the real json_patch: the note beside what the row holds. */
    notePendingOperations: vi.fn(async (ids: number[], note: Record<string, unknown>) => {
      for (const id of ids) {
        const row = ops.get(id);
        if (row) row.data = { ...(row.data as object | null), ...note };
      }
    }),
    async getFailedOperations() {
      return [...ops.values()].filter((r) => r.status === 'failed').map((r) => ({ ...r }));
    },
    async resetFailedOperation(id: number) {
      const row = ops.get(id);
      if (row) {
        row.status = 'pending';
        row.retryCount = 0;
        row.notBefore = null;
      }
    },
    async getFolders() { return [...folders.values()]; },
    async getFolderByPath(path: string) {
      return folders.get(path) ?? null;
    },
    async getEmailByFolderAndUid(folderId: string, uid: number) {
      return emails.find((e) => e.folderId === folderId && e.uid === uid) ?? null;
    },
    async getEmail(id: string) {
      return emails.find((e) => e.id === id) ?? null;
    },
    /** As the real light lookup: id, folder, uid and Message-ID of rows. */
    async getEmailsByMessageIds(messageIds: string[]) { return emails.filter((email) => email.messageId !== null && messageIds.includes(email.messageId)); },
    async getRowIdentities(query: { ids: string[] } | { messageIds: string[] } | { folderId: string; uids: number[] }) {
      const match = 'ids' in query ? (e: EmailRow) => query.ids.includes(e.id)
        : 'messageIds' in query ? (e: EmailRow) => !!e.messageId && query.messageIds.includes(e.messageId)
          : (e: EmailRow) => e.folderId === query.folderId && e.uid !== null && query.uids.includes(e.uid);
      return emails.filter(match).filter((e) => e.messageId).map((e) => ({ id: e.id, folderId: e.folderId, uid: e.uid, messageId: e.messageId! }));
    },
    updateEmail: vi.fn(async (id: string, updates: { uid?: number; folderId?: string; tags?: string }) => {
      const row = emails.find((e) => e.id === id);
      if (row && typeof updates.uid === 'number') row.uid = updates.uid;
      if (row && updates.folderId) row.folderId = updates.folderId;
      if (row && updates.tags) row.tags = updates.tags;
    }),
    async deleteEmails(ids: string[]) {
      for (const id of ids) emails.splice(emails.findIndex((e) => e.id === id), 1);
    },
  };
}

type FakeStorage = ReturnType<typeof makeFakeStorage>;

// ── harness ───────────────────────────────────────────────────────────────

/** A mailbox with the special-use folders the move/archive/trash paths resolve. */
async function makeServer(options: FakeImapServerOptions = {}) {
  const server = new FakeImapServer(options);
  await server.connect();
  server.addFolder('INBOX');
  server.addFolder('Trash', { specialUse: '\\Trash' });
  server.addFolder('Junk', { specialUse: '\\Junk' });
  server.addFolder('Archive', { specialUse: '\\Archive' });
  server.addMessages('INBOX', 3); // UIDs 1..3
  server.addMessages('Trash', 5); // so a moved message gets a DIFFERENT dest UID
  return server;
}

interface Harness {
  queue: OperationQueue;
  server: FakeImapServer;
  storage: FakeStorage;
  state: { connected: boolean; syncing: boolean };
}

async function makeHarness(opts: {
  server?: FakeImapServer;
  maxRetries?: number;
  acquireConnection?: () => Promise<{ client: any; release: () => void; poison: () => void } | null>;
  onConnectionFree?: () => void;
} = {}): Promise<Harness> {
  const server = opts.server ?? (await makeServer());
  const storage = makeFakeStorage();
  storage.folders.set('INBOX', { id: 'f-INBOX', path: 'INBOX', uidValidity: 1 } as never);
  const state = { connected: true, syncing: false };
  const queue = new OperationQueue(opts.maxRetries === undefined ? {} : { maxRetries: opts.maxRetries });
  queue.initialize({
    client: server as any,
    storage: storage as any,
    isConnected: () => state.connected,
    isSyncing: () => state.syncing,
    ...(opts.acquireConnection ? { acquireConnection: opts.acquireConnection } : {}),
    onConnectionFree: opts.onConnectionFree,
  });
  return { queue, server, storage, state };
}

/**
 * Make `method` reject for its first `times` invocations, then behave normally.
 * Returns an attempt counter — a rejected call never reaches the server's own
 * call log, so this is how "we stopped retrying" is asserted.
 */
function failFirst(target: any, method: string, error: Error, times = Number.POSITIVE_INFINITY): () => number {
  const original = target[method].bind(target);
  let seen = 0;
  target[method] = async (...args: unknown[]) => {
    if (seen++ < times) throw error;
    return original(...args);
  };
  return () => seen;
}

/** Apply the change on the server and THEN reject — a lost ACK, the classic
 *  double-apply trap: the server has it, we don't know that. */
function applyThenFail(target: any, method: string, error: Error, times = 1): void {
  const original = target[method].bind(target);
  let seen = 0;
  target[method] = async (...args: unknown[]) => {
    const result = await original(...args);
    if (seen++ < times) throw error;
    return result;
  };
}

/** Suspend `method` until the returned release() is called. */
function gate(target: any, method: string): () => void {
  const original = target[method].bind(target);
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  target[method] = async (...args: unknown[]) => {
    await opened;
    return original(...args);
  };
  return () => release();
}

// ══════════════════════════════════════════════════════════════════════════

describe('OperationQueue — flag ops map to the right IMAP flags', () => {
  let h: Harness;
  beforeEach(async () => { h = await makeHarness(); });

  it('markAsRead adds \\Seen (one SELECT + one STORE)', async () => {
    expect(await h.queue.markAsRead('INBOX', 1)).toBe('success');
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
    expect(h.server.callCount('addFlags')).toBe(1);
    expect(h.server.callCount('removeFlags')).toBe(0);
  });

  it('markAsUnread removes \\Seen', async () => {
    h.server.setFlagsOnServer('INBOX', 1, ['\\Seen']);
    expect(await h.queue.markAsUnread('INBOX', 1)).toBe('success');
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
  });

  it('star / unstar map to \\Flagged and never touch \\Seen', async () => {
    h.server.setFlagsOnServer('INBOX', 2, ['\\Seen']);
    await h.queue.star('INBOX', 2);
    expect(h.server.flagsOf('INBOX', 2)).toEqual(['\\Flagged', '\\Seen']);
    await h.queue.unstar('INBOX', 2);
    expect(h.server.flagsOf('INBOX', 2)).toEqual(['\\Seen']);
  });

  it('a bulk mark-read of many UIDs is ONE STORE command, not one per message', async () => {
    const uids = [1, 2, 3];
    expect(await h.queue.bulkMarkAsRead('INBOX', uids)).toBe('success');
    expect(h.server.callCount('addFlags')).toBe(1);   // batched
    expect(h.server.callCount('selectFolder')).toBe(1);
    for (const uid of uids) expect(h.server.flagsOf('INBOX', uid)).toEqual(['\\Seen']);
  });

  it('a bulk op with no UIDs short-circuits: no persistence, no server round trip', async () => {
    expect(await h.queue.bulkMarkAsRead('INBOX', [])).toBe('success');
    expect(h.storage.rows()).toHaveLength(0);
    expect(h.server.callCount('addFlags')).toBe(0);
  });

  it('an unknown operation type throws instead of silently succeeding', async () => {
    await expect((h.queue as any).executeBatchedOperation('nonsense', 'INBOX', [1], null))
      .rejects.toThrow(/Unknown operation type/);
  });

  it('the flag fast-path refuses a non-flag op rather than quietly doing nothing', async () => {
    await expect((h.queue as any).runFlagOp(h.server, 'move', 'INBOX', [1]))
      .rejects.toThrow(/not a flag op/);
    expect(h.server.callCount('moveMessages')).toBe(0);
  });

  it('refuses to run before initialize() — no silent drop of the action', async () => {
    const bare = new OperationQueue();
    await expect(bare.markAsRead('INBOX', 1)).rejects.toThrow(/not initialized/);
    await expect(bare.bulkMarkAsRead('INBOX', [1])).rejects.toThrow(/not initialized/);
  });
});

describe('OperationQueue — what a sent reply leaves on the message it answers', () => {
  const failed = (h: Harness) => h.storage.rows().filter((row) => row.status === 'failed');

  // Breaks (W27): the webmail and the phone show a mail answered here as never answered.
  it('marks it as answered, or as forwarded', async () => {
    const h = await makeHarness();
    expect(await h.queue.markAnswered('INBOX', 1, 'replied')).toBe('success');
    expect(await h.queue.markAnswered('INBOX', 2, 'forwarded')).toBe('success');
    expect([h.server.flagsOf('INBOX', 1), h.server.flagsOf('INBOX', 2)]).toEqual([['\\Answered'], ['$Forwarded']]);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: a mail answered offline is never marked, or marked only after a restart.
  it('waits for the connection, and goes out once there is one', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    expect(await h.queue.markAnswered('INBOX', 1, 'replied')).toBe('queued');
    h.state.connected = true;
    await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Answered']);
  });

  // Breaks: a "failed action" in the Outbox for something the user never asked
  // for, about a mail that was sent: a server without $Forwarded gives one each time.
  it.each(['primary', 'leased', 'queued'])('is dropped without a word when the server refuses it (%s connection)', async (path) => {
    const pool = await makeServer();
    const h = await makeHarness(path === 'leased' ? { acquireConnection: async () => ({ client: pool as any, release: () => {}, poison: () => {} }) } : {});
    const tries = failFirst(path === 'leased' ? pool : h.server, 'addFlags', permErr('NO Flag not permitted'));
    h.state.connected = path !== 'queued';
    expect(await h.queue.markAnswered('INBOX', 1, 'forwarded')).toBe(path === 'queued' ? 'queued' : 'failed');
    await h.queue.markAnswered('INBOX', 2, 'forwarded');
    h.state.connected = true;
    await h.queue.processQueue();
    expect(h.storage.rows()).toEqual([]);
    expect(h.queue.length).toBe(0);
    expect(tries()).toBe(path === 'queued' ? 1 : 2);
  });

  // Breaks: a busy server for one second, and the mark is gone for good or reported as a failure.
  it.each(['Connection not available', 'NO [THROTTLED] Too many requests'])('stays for the next try after "%s"', async (words) => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', new Error(words), 1);
    expect(await h.queue.markAnswered('INBOX', 1, 'replied')).toBe('queued');
    expect(h.storage.statuses()).toEqual(['pending']);
    await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Answered']);
    expect(failed(h)).toEqual([]);
  });

  // Breaks: a refused star is dropped like a mark, and the user never learns that it did not reach the server.
  it('leaves what the user asked for to the Outbox', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', permErr());
    await expect(h.queue.star('INBOX', 1)).rejects.toThrow();
    expect(failed(h)).toHaveLength(1);
  });
});

describe('OperationQueue — persist-first', () => {
  it('the row is on disk BEFORE the IMAP command is issued, and gone after it succeeds', async () => {
    const h = await makeHarness();
    const seenDuringCommand: Array<{ status: string; type: string }> = [];
    const original = h.server.addFlags.bind(h.server);
    (h.server as any).addFlags = async (...args: unknown[]) => {
      seenDuringCommand.push(...h.storage.rows().map((r) => ({ status: r.status, type: r.type })));
      return (original as any)(...args);
    };

    await h.queue.markAsRead('INBOX', 1);

    // Durable, and flagged as in-flight, at the moment we hit the wire.
    expect(seenDuringCommand).toEqual([{ status: 'executing', type: 'markRead' }]);
    // Cleaned up only after the server accepted it.
    expect(h.storage.rows()).toHaveLength(0);
  });

  it('a permanent failure keeps the op as a dead-letter row (never dropped) and rethrows', async () => {
    const h = await makeHarness();
    const err = Object.assign(permErr('NO [CANNOT] invalid mailbox'), {
      executedCommand: 'UID STORE 1 +FLAGS (\\Seen)',
      responseStatus: 'NO',
      responseText: '[CANNOT] invalid mailbox',
    });
    failFirst(h.server, 'addFlags', err);

    await expect(h.queue.markAsRead('INBOX', 1)).rejects.toThrow(/invalid mailbox/);

    const [row] = h.storage.rows();
    expect(row.status).toBe('failed');
    // The Outbox shows the command we sent AND the server's reply — both captured.
    expect(row.attemptedCommand).toBe('UID STORE 1 +FLAGS (\\Seen)');
    expect(row.serverResponse).toBe('NO [CANNOT] invalid mailbox');
    expect(h.queue.isEmpty).toBe(true); // dead-lettered, not spinning in memory
  });

  it('a bulk permanent failure dead-letters EVERY op in the batch', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', permErr());
    await expect(h.queue.bulkMarkAsRead('INBOX', [1, 2, 3])).rejects.toThrow();
    expect(h.storage.statuses()).toEqual(['failed', 'failed', 'failed']);
  });
});

describe('OperationQueue — accepted server operations survive cleanup failures', () => {
  it.each([permErr('database cleanup failed'), connErr()])('returns success for a completed single MOVE when cleanup fails: %s', async (error) => {
    const h = await makeHarness();
    failFirst(h.storage, 'deletePendingOperation', error);

    expect(await h.queue.move('INBOX', 1, 'Trash')).toBe('success');

    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
    expect(h.server.messageCount('Trash')).toBe(6);
    expect(h.storage.statuses()).toEqual(['executing']);
    expect(h.storage.rows()[0].retryCount).toBe(0);
    expect(h.queue.isEmpty).toBe(true);
  });

  it.each([permErr('database cleanup failed'), connErr()])('returns success for a completed bulk MOVE when cleanup fails: %s', async (error) => {
    const h = await makeHarness();
    failFirst(h.storage, 'deletePendingOperationsBatch', error);

    expect(await h.queue.bulkMoveToTrash('INBOX', [1, 2])).toBe('success');

    expect(h.server.uidsIn('INBOX')).toEqual([3]);
    expect(h.server.messageCount('Trash')).toBe(7);
    expect(h.storage.statuses()).toEqual(['executing', 'executing']);
    expect(h.storage.rows().map((row) => row.retryCount)).toEqual([0, 0]);
    expect(h.queue.isEmpty).toBe(true);
  });

  it.each([permErr('database cleanup failed'), connErr()])('releases a successful pooled STORE without poisoning or requeueing after cleanup fails: %s', async (error) => {
    const pool = await makeServer();
    const release = vi.fn();
    const poison = vi.fn();
    const h = await makeHarness({ acquireConnection: async () => ({ client: pool as any, release, poison }) });
    failFirst(h.storage, 'deletePendingOperation', error);

    expect(await h.queue.markAsRead('INBOX', 1)).toBe('success');

    expect(pool.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
    expect(release).toHaveBeenCalledTimes(1);
    expect(poison).not.toHaveBeenCalled();
    expect(h.storage.statuses()).toEqual(['executing']);
    expect(h.storage.rows()[0].retryCount).toBe(0);
    expect(h.queue.isEmpty).toBe(true);
  });

  it.each([permErr('database cleanup failed'), connErr()])('counts an accepted queued batch as success without immediate replay when cleanup fails: %s', async (error) => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.bulkMoveToTrash('INBOX', [1, 2]);
    h.state.connected = true;
    failFirst(h.storage, 'deletePendingOperationsBatch', error);

    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });

    expect(h.storage.statuses()).toEqual(['executing', 'executing']);
    expect(h.storage.rows().map((row) => row.retryCount)).toEqual([0, 0]);
    expect(h.queue.isEmpty).toBe(true);
    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 0 });
    expect(h.server.callCount('moveMessages')).toBe(1);
  });
});

describe('OperationQueue — offline behaviour', () => {
  it('queues instead of throwing when disconnected, and touches no connection', async () => {
    const h = await makeHarness();
    h.state.connected = false;

    expect(await h.queue.markAsRead('INBOX', 1)).toBe('queued');
    expect(await h.queue.bulkStar('INBOX', [2, 3])).toBe('queued');

    expect(h.queue.length).toBe(3);
    expect(h.server.callCount('addFlags')).toBe(0);
    expect(h.storage.statuses()).toEqual(['pending', 'pending', 'pending']);
  });

  it('a connection that drops MID-command re-queues the op instead of failing it', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', connErr(), 1);

    expect(await h.queue.markAsRead('INBOX', 1)).toBe('queued'); // not 'failed', not a throw

    expect(h.queue.length).toBe(1);
    expect(h.storage.statuses()).toEqual(['pending']);
  });

  it('a bulk op that hits a dropped connection re-queues EVERY UID', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', connErr(), 1);

    expect(await h.queue.bulkMarkAsRead('INBOX', [1, 2, 3])).toBe('queued');

    expect(h.queue.length).toBe(3);
    expect(h.storage.statuses()).toEqual(['pending', 'pending', 'pending']);
    expect(await h.queue.processQueue()).toEqual({ success: 3, failed: 0 }); // nothing lost
  });

  it('drains queued ops once connected, batching each kind into ONE command', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.bulkMarkAsRead('INBOX', [1, 2]);
    await h.queue.star('INBOX', 3);

    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 3, failed: 0 });

    expect(h.server.callCount('addFlags')).toBe(2); // one \Seen STORE + one \Flagged STORE
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Flagged']);
    expect(h.queue.isEmpty).toBe(true);
    expect(h.storage.rows()).toHaveLength(0); // durable rows cleared on success
  });

  it('drains in the order the ops were issued (read then unread ends UNREAD)', async () => {
    const h = await makeHarness();
    h.server.setFlagsOnServer('INBOX', 1, []);
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    await h.queue.markAsUnread('INBOX', 1);

    h.state.connected = true;
    await h.queue.processQueue();

    expect(h.server.calls.indexOf('addFlags')).toBeLessThan(h.server.calls.indexOf('removeFlags'));
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]); // last action wins
  });

  it('re-queuing the SAME op while offline dedupes to one row and one command', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    await h.queue.markAsRead('INBOX', 1);

    expect(h.queue.length).toBe(1);
    expect(h.storage.rows()).toHaveLength(1); // INSERT OR REPLACE on (type, folder, uid)

    h.state.connected = true;
    await h.queue.processQueue();
    expect(h.server.callCount('addFlags')).toBe(1);
  });

  // The user's LAST action must win. addToMemoryQueue dedupes by
  // (type, folder, uid); writing the replacement back into the OLD SLOT meant a
  // re-issued action kept its original position, so offline
  // read → unread → read drained as [markRead, markUnread] and the message ended
  // UNREAD — the opposite of what was asked. The replacement now moves to the tail.
  it('applies the user\'s LAST action when one is re-issued (read → unread → read)', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    await h.queue.markAsUnread('INBOX', 1);
    await h.queue.markAsRead('INBOX', 1); // the user's LAST action

    h.state.connected = true;
    await h.queue.processQueue();

    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
  });

  it('a queued op whose message vanished server-side does not kill the drain', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.bulkMarkAsRead('INBOX', [1, 2]);
    h.state.connected = true;
    h.server.expungeOnServer('INBOX', 2); // another client deleted it meanwhile

    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']); // survivor still applied
    expect(h.storage.rows()).toHaveLength(0);
  });

  it('a batch that fails does NOT swallow the batches behind it', async () => {
    const h = await makeHarness({ maxRetries: 3 });
    h.server.setFlagsOnServer('INBOX', 3, ['\\Seen']);
    h.state.connected = false;
    await h.queue.bulkMarkAsRead('INBOX', [1, 2]); // batch 1 — will fail
    await h.queue.markAsUnread('INBOX', 3);        // batch 2 — must still run
    h.state.connected = true;
    failFirst(h.server, 'addFlags', permErr());

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 2 });

    expect(h.server.flagsOf('INBOX', 3)).toEqual([]);   // batch 2 applied
    expect(h.queue.length).toBe(2);                      // batch 1 kept for retry
    expect(h.storage.rows().map((r) => [r.uid, r.retryCount])).toEqual([[1, 1], [2, 1]]);
  });

  it('a folder the server will not open fails that batch only, and the drain continues', async () => {
    const h = await makeHarness();
    h.server.addFolder('Closed');
    h.server.refuseToOpen('Closed');
    h.state.connected = false;
    await h.queue.markAsRead('Closed', 9);
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 1 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
  });

  it('a bookkeeping hiccup in SQLite during a drain still lands the action on the server', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;
    // Every status/retry write fails (e.g. the row was already cleaned up, or a
    // transient DB error). The IMAP side must still go through.
    (h.storage as any).updatePendingOperationStatus = async () => { throw new Error('db locked'); };
    (h.storage as any).updatePendingOperationRetry = async () => { throw new Error('db locked'); };

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
  });

  it('a drain whose bookkeeping AND command both fail still dead-letters without throwing', async () => {
    const h = await makeHarness({ maxRetries: 1 });
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;
    failFirst(h.server, 'addFlags', permErr());
    (h.storage as any).updatePendingOperationStatus = async () => { throw new Error('db locked'); };
    (h.storage as any).markPendingOperationFailed = async () => { throw new Error('db locked'); };

    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 });
    expect(h.queue.isEmpty).toBe(true); // gave up cleanly instead of spinning
  });

  it('processQueue is a no-op while disconnected — the ops stay queued, not failed', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);

    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 0 });
    expect(h.queue.length).toBe(1);
    expect(h.storage.statuses()).toEqual(['pending']);
  });

  it('processQueue on an empty queue is a no-op', async () => {
    const h = await makeHarness();
    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 0 });
  });
});

describe('OperationQueue — at-least-once and idempotence', () => {
  it('a transient failure re-queues WITHOUT burning a retry, and the next drain applies it', async () => {
    const h = await makeHarness({ maxRetries: 3 });
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;
    failFirst(h.server, 'addFlags', connErr(), 1);

    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 });
    expect(h.queue.length).toBe(1);
    expect(h.storage.rows()[0].retryCount).toBe(0); // transient ≠ a burned attempt
    expect(h.storage.rows()[0].status).toBe('pending');

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
  });

  it('a retry after a LOST ACK does not double-apply (the change is idempotent)', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;
    applyThenFail(h.server, 'addFlags', connErr(), 1); // server got it; we never heard back

    await h.queue.processQueue(); // re-queued
    await h.queue.processQueue(); // applied again

    expect(h.server.callCount('addFlags')).toBe(2);            // at-least-once, as designed
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);  // …but the state is unchanged
    expect(h.storage.rows()).toHaveLength(0);                  // and the row is cleaned up once
  });

  it('a rate-limit / quota rejection is transient too — never a burned retry', async () => {
    for (const error of [new Error('Request is throttled. try again later'), new Error('Too many simultaneous connections')]) {
      const h = await makeHarness();
      h.state.connected = false;
      await h.queue.markAsRead('INBOX', 1);
      h.state.connected = true;
      failFirst(h.server, 'addFlags', error, 1);

      await h.queue.processQueue();
      expect(h.storage.rows()[0].retryCount).toBe(0);
      expect(h.storage.rows()[0].status).toBe('pending');
    }
  });

  it('a permanent failure stops after maxRetries and dead-letters — it never loops forever', async () => {
    const h = await makeHarness({ maxRetries: 2 });
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;
    const attempts = failFirst(h.server, 'addFlags', permErr('NO [AUTHENTICATIONFAILED] invalid credentials'));

    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 }); // attempt 1
    expect(h.storage.rows()[0].retryCount).toBe(1);
    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 }); // attempt 2 → cap
    expect(attempts()).toBe(2);

    expect(h.queue.isEmpty).toBe(true);
    expect(h.storage.rows()[0].status).toBe('failed');
    // Further drains do NOT re-attempt it — no infinite retry storm.
    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 0 });
    expect(attempts()).toBe(2);
  });

  it('retryFailed() re-arms every dead-letter, and the next drain lands it', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', permErr(), 1);
    await expect(h.queue.markAsRead('INBOX', 1)).rejects.toThrow();
    expect(h.storage.rows()[0].status).toBe('failed');

    expect(await h.queue.retryFailed()).toBe(1);
    expect(h.storage.rows()[0].status).toBe('pending');
    expect(h.queue.length).toBe(1);

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
  });

  it('retryFailedOne re-arms just that op, and reports false for an unknown id', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', permErr(), 2);
    await expect(h.queue.markAsRead('INBOX', 1)).rejects.toThrow();
    await expect(h.queue.star('INBOX', 2)).rejects.toThrow();
    const [first] = h.storage.rows();

    expect(await h.queue.retryFailedOne(first.id)).toBe(true);
    expect(await h.queue.retryFailedOne(9999)).toBe(false);

    expect(h.queue.length).toBe(1);
    expect(h.storage.rows().map((r) => r.status)).toEqual(['pending', 'failed']);
  });
});

describe('OperationQueue — crash recovery (loadFromStorage)', () => {
  it('reloads persisted ops and resets a crashed executing row back to pending', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    await h.queue.star('INBOX', 2);
    // Simulate a crash mid-flight + a fresh process: one row was left 'executing'.
    const [first] = h.storage.rows();
    first.status = 'executing';
    const fresh = new OperationQueue();
    fresh.initialize({
      client: h.server as any,
      storage: h.storage as any,
      isConnected: () => true,
      isSyncing: () => false,
    });

    await fresh.loadFromStorage();

    expect(fresh.length).toBe(2);
    expect(h.storage.statuses()).toEqual(['pending', 'pending']);
    expect(await fresh.processQueue()).toEqual({ success: 2, failed: 0 });
  });

  it('a storage failure during load is swallowed — startup never dies on the queue', async () => {
    const h = await makeHarness();
    (h.storage as any).getPendingOperations = async () => { throw new Error('db locked'); };
    await expect(h.queue.loadFromStorage()).resolves.toBe(false);
    expect(h.queue.isEmpty).toBe(true);
  });
});

// The Undo time lives in the queue row, never in a timer of the window: a
// delete is on disk the moment the user asks for it, waits its few seconds
// there, and Undo removes the row.
describe('OperationQueue — held for the Undo time', () => {
  const trash = (uid: number, emailId?: string) => ({
    type: 'moveToTrash' as const, folderPath: 'INBOX', uid,
    ...(emailId ? { emailId, data: { emailIdsByUid: { [uid]: emailId } } } : {}),
  });
  /** The same database after the app was closed and opened again. */
  const reopened = (h: Harness, isConnected = () => true) => {
    const queue = new OperationQueue();
    queue.initialize({ client: h.server as any, storage: h.storage as any, isConnected, isSyncing: () => false });
    return queue;
  };

  beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-23T10:00:00.200Z') }); });
  afterEach(() => { vi.useRealTimers(); });

  // Breaks: the delete lives in memory until the Undo time is over, and closing
  // the app in those seconds brings the mail back (mail-list-4).
  it('writes the row at once, sends nothing before the time is over, then sends it by itself', async () => {
    const h = await makeHarness();
    const [id] = await h.queue.hold([trash(1)], 5000);

    expect(h.storage.rows()).toMatchObject([{ id, type: 'moveToTrash', folderPath: 'INBOX', uid: 1, status: 'pending', uidValidity: 1 }]);
    await h.queue.processQueue(); // a drain for some other reason must not take it early
    await vi.advanceTimersByTimeAsync(4900);
    expect(h.server.callCount('moveMessages')).toBe(0);

    await vi.advanceTimersByTimeAsync(1100);
    expect(h.server.callCount('moveMessages')).toBe(1);
    expect(h.storage.rows()).toEqual([]);
    expect(h.queue.isEmpty).toBe(true);
  });

  // Breaks: quitting within the Undo time loses the delete on the server.
  it('is sent at the next start when the app was closed within the Undo time', async () => {
    const h = await makeHarness();
    await h.queue.hold([trash(1)], 5000);
    h.state.connected = false; // the old process is gone; its timer must not run anything
    const next = reopened(h);
    await next.loadFromStorage();

    expect(h.server.callCount('moveMessages')).toBe(0); // still inside the window
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.server.callCount('moveMessages')).toBe(1);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: after a restart long after the Undo time, the row waits for some
  // other action to wake the queue.
  it('a hold that ended while the app was closed is sent right after the connect', async () => {
    const h = await makeHarness();
    await h.queue.hold([trash(1)], 5000);
    h.state.connected = false;
    vi.setSystemTime(new Date('2026-12-24T08:00:00Z'));
    const next = reopened(h);
    await next.loadFromStorage();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.server.callCount('moveMessages')).toBe(1);
  });

  // Breaks: Undo leaves the row, and the mail is deleted on the server anyway.
  it('Undo removes the row and nothing is ever sent, also after a restart', async () => {
    const h = await makeHarness();
    const ids = await h.queue.hold([trash(1), trash(2)], 5000);
    expect(await h.queue.cancelHeld([ids[0]])).toEqual([ids[0]]);

    await vi.advanceTimersByTimeAsync(6000);
    expect(h.server.uidsIn('INBOX')).toEqual([1, 3]);
    const next = reopened(h);
    await next.loadFromStorage();
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.server.callCount('moveMessages')).toBe(1);
  });

  // Breaks: Undo claims success for a mail the server has already moved.
  it('says the truth when Undo comes too late', async () => {
    const h = await makeHarness();
    const [id] = await h.queue.hold([trash(1)], 5000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await h.queue.cancelHeld([id])).toEqual([]);
  });

  // Breaks: a command that was sent and lost its answer is "undone" locally
  // while the server has carried it out.
  it('an action handed to the server once can no longer be undone, even when it is queued again', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'moveMessages', connErr(), 1);
    const [id] = await h.queue.hold([trash(1)], 5000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.storage.statuses()).toEqual(['pending']);
    expect(await h.queue.cancelHeld([id])).toEqual([]);
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
  });

  // Breaks: offline, Undo refuses because "the time is over", though nothing
  // has left the computer.
  it('offline, Undo still works after the time is over, and the timer does not spin', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    const [id, other] = await h.queue.hold([trash(1), trash(2)], 5000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(await h.queue.cancelHeld([id])).toEqual([id]);

    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.storage.ops.has(other)).toBe(false);
  });

  // Breaks: held rows stop other actions from being sent, or go out with them.
  it('lets other actions through while one waits', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.hold([trash(1)], 5000);
    await h.queue.markAsRead('INBOX', 2);
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.callCount('addFlags')).toBe(1);
    expect(h.server.callCount('moveMessages')).toBe(0);
    expect(h.queue.length).toBe(1);
  });

  // Breaks: a hold that ends while another drain is running is forgotten until
  // the next user action.
  it('sends a hold that ended during another drain', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    await h.queue.hold([trash(1)], 1000);
    h.state.connected = true;
    const open = gate(h.server, 'addFlags');
    const drain = h.queue.processQueue();
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.server.callCount('moveMessages')).toBe(0);
    open();
    await drain;
    await vi.advanceTimersByTimeAsync(10);
    expect(h.server.callCount('moveMessages')).toBe(1);
  });

  // Breaks: the new Trash number is written to another row, or the message
  // cannot be found again after the folder was rebuilt on the server.
  it('records which message each held action is for', async () => {
    const h = await makeHarness();
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: null, messageId: '<e1@x>' });
    h.storage.addFolder('Trash');
    await h.queue.hold([trash(1, 'e1')], 0);
    expect(h.storage.rows()).toMatchObject([{ messageId: '<e1@x>', data: { emailIdsByUid: { 1: 'e1' } } }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.storage.emails[0].uid).toBe(6); // Trash held 5 messages
  });

  // Breaks: a mail whose own move has not finished yet (it has no number in its
  // new folder) is deleted on this computer only, and comes back.
  it('finds a message known only by its Message-ID when the time is over', async () => {
    const h = await makeHarness();
    h.server.addMessage('INBOX', { messageId: '<moved-here@x>' });
    const [id] = await h.queue.hold([{ type: 'moveToTrash', folderPath: 'INBOX', uid: 0, messageId: '<moved-here@x>' }], 5000);
    expect(h.storage.ops.get(id)!.uid).toBe(messageIdOperationKey('<moved-here@x>'));
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.server.uidsIn('INBOX')).toEqual([1, 2, 3]);
    expect(h.server.uidsIn('Trash')).toHaveLength(6);
  });

  // Breaks: an identical action done at once is still held back, or Undo of the
  // replaced row takes the new one away.
  it('an identical action done at once replaces the held one', async () => {
    const h = await makeHarness();
    const [held] = await h.queue.hold([trash(1)], 5000);
    expect(await h.queue.moveToTrash('INBOX', 1)).toBe('success');
    expect(await h.queue.cancelHeld([held])).toEqual([]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.server.callCount('moveMessages')).toBe(1);
  });

  // Breaks: "Retry" on a failed action waits instead of starting.
  it('a failed action retried by hand starts at once', async () => {
    const h = await makeHarness({ maxRetries: 1 });
    failFirst(h.server, 'moveMessages', permErr(), 1);
    const [id] = await h.queue.hold([trash(1)], 5000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.storage.statuses()).toEqual(['failed']);
    expect(await h.queue.retryFailedOne(id)).toBe(true);
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
  });

  it('does nothing for an empty list, and refuses without a database', async () => {
    const h = await makeHarness();
    expect(await h.queue.hold([], 5000)).toEqual([]);
    expect(h.storage.rows()).toEqual([]);
    const bare = new OperationQueue();
    await expect(bare.hold([trash(1)], 5000)).rejects.toThrow(/not initialized/);
    await expect(bare.cancelHeld([1])).rejects.toThrow(/not initialized/);
  });

  // Breaks: Undo reports success on a store that cannot take a row back.
  it('takes nothing back on a storage without the cancel', async () => {
    const h = await makeHarness();
    const ids = await h.queue.hold([trash(1)], 5000);
    (h.storage as any).cancelHeldOperations = undefined;
    expect(await h.queue.cancelHeld(ids)).toEqual([]);
    expect(h.storage.rows()).toHaveLength(1);
  });

  it('clear() stops the timer; the row stays for the next start', async () => {
    const h = await makeHarness();
    await h.queue.hold([trash(1)], 5000);
    h.queue.clear();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.storage.rows()).toHaveLength(1);
  });
});

// An account that has not connected in this session (offline since the start,
// or a background account still waiting) has a database but no connection. An
// action on it used to be refused with "not initialized" before anything was
// stored, so the row changed on screen and never on the server.
describe('OperationQueue — before the account\'s first connect', () => {
  const neverConnected = async () => {
    const h = await makeHarness();
    const queue = new OperationQueue();
    queue.attachStorage(h.storage as any);
    const connect = () => queue.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => false });
    return { h, queue, connect };
  };

  it('keeps single, bulk and held actions and runs each exactly once after the connect', async () => {
    const { h, queue, connect } = await neverConnected();
    expect(await queue.markAsRead('INBOX', 1)).toBe('queued');
    expect(await queue.bulkArchive('INBOX', [2])).toBe('queued');
    await queue.hold([{ type: 'moveToTrash', folderPath: 'INBOX', uid: 3 }], 0);
    expect(h.storage.rows()).toHaveLength(3);
    expect(h.server.callCount('selectFolder')).toBe(0);

    connect();
    await queue.loadFromStorage(); // as SyncEngine.connect does: must not queue them twice
    expect(queue.length).toBe(3);
    await vi.waitFor(async () => {
      await queue.processQueue();
      expect(h.storage.rows()).toEqual([]);
    }, { timeout: 3000 });
    expect(h.server.callCount('addFlags')).toBe(1);
    expect(h.server.callCount('moveMessages')).toBe(2);
  });

  it('Undo works before the first connect too', async () => {
    const { h, queue, connect } = await neverConnected();
    const ids = await queue.hold([{ type: 'moveToTrash', folderPath: 'INBOX', uid: 3 }], 5000);
    expect(await queue.cancelHeld(ids)).toEqual(ids);
    connect();
    await queue.loadFromStorage();
    expect(queue.isEmpty).toBe(true);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: SyncEngine builds its queue without the database again, and every
  // action taken before the first connect is refused.
  it('SyncEngine hands its queue the database at construction', async () => {
    const h = await makeHarness();
    const engine = new SyncEngine(h.storage as any);
    expect(await engine.bulkMarkAsRead('INBOX', [1, 2])).toBe('queued');
    expect(await engine.markAnswered('INBOX', 3, 'replied')).toBe('queued');
    expect(h.storage.rows().map((row) => row.type)).toEqual(['markRead', 'markRead', 'markAnswered']);
  });
});

// The server must hear the user's actions in the order they were taken: the one
// taken last is what they want. Rows of an earlier session, a command that has
// to be repeated and commands that share a batch each used to break that order.
describe('OperationQueue — the last action wins', () => {
  // Only the clock, so that held actions are due when a test says so.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const aMinuteLater = () => vi.setSystemTime(Date.now() + 60_000);

  /** The app was closed with these actions waiting, and is open again without a connection. */
  const nextSession = async (before: (h: Harness) => Promise<unknown>) => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addFolder('Archive');
    h.state.connected = false;
    await before(h);
    const queue = new OperationQueue();
    queue.attachStorage(h.storage as any);
    const connect = async () => {
      queue.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => false });
      await queue.loadFromStorage();
    };
    return { h, queue, connect };
  };

  // Breaks: star a mail offline, quit, start, take the star off before the
  // account has connected: the mail ends starred.
  it('an action before the first connect runs after those of the session before', async () => {
    const { h, queue, connect } = await nextSession((old) => old.queue.star('INBOX', 1));
    await queue.unstar('INBOX', 1);
    await connect();
    expect(await queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
  });

  // Breaks: archive a mail offline, quit, start, delete it: it ends in Archive
  // on the server while the app shows it in Trash.
  it('also when the later one only makes sense after the earlier one', async () => {
    const mail = '<both@x>';
    const { h, queue, connect } = await nextSession(async (old) => {
      const uid = old.server.addMessage('INBOX', { messageId: mail });
      old.storage.addEmail({ id: 'e1', folderId: 'f-Archive', uid: null, messageId: mail });
      await old.queue.archive('INBOX', uid, 'e1');
    });
    await queue.hold([{ type: 'moveToTrash', folderPath: 'Archive', uid: 0, emailId: 'e1', messageId: mail }], 5000);
    aMinuteLater();
    await connect();
    expect(await queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.messageIdsIn('Archive')).toEqual([]);
    expect(h.server.messageIdsIn('Trash')).toContain(mail);
  });

  // Breaks: a second connect in one session, or "Retry" on an action that
  // failed, puts an older action behind a newer one on the same mail.
  it('a stored action and a retried one take the place they had', async () => {
    const h = await makeHarness({ maxRetries: 1 });
    failFirst(h.server, 'addFlags', permErr(), 1);
    await expect(h.queue.star('INBOX', 3)).rejects.toThrow(); // id 1, dead-lettered
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1); // id 2
    const [other] = await h.storage.savePendingOperationsBatch([{ type: 'markRead', folderPath: 'INBOX', uid: 2, retryCount: 0, uidValidity: 1 }]); // id 3, not in memory
    await h.queue.unstar('INBOX', 3); // id 4
    await h.queue.retryFailed(); // id 1 again
    await h.queue.loadFromStorage();
    expect((h.queue as any).queue.map((op: { id: number }) => op.id)).toEqual([1, 2, other, 4]);
  });

  // Breaks: the connection is already dead, a star hangs, the user takes it off
  // again, and the star that timed out is queued last.
  it('nor does one that was sent at once and lost its connection', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', connErr(), 1);
    const open = gate(h.server, 'addFlags');
    const star = h.queue.star('INBOX', 1);
    await vi.waitFor(() => expect(h.storage.statuses()).toEqual(['executing']));
    h.state.connected = false;
    expect(await h.queue.unstar('INBOX', 1)).toBe('queued');
    open();
    expect(await star).toBe('queued');
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
  });

  // Breaks: the connection drops while a star is being sent, the user takes the
  // star off meanwhile, and the repeated star is sent last.
  it('a command that has to be repeated keeps its place', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.star('INBOX', 1);
    h.state.connected = true;
    failFirst(h.server, 'addFlags', connErr(), 1);
    const open = gate(h.server, 'addFlags');
    const drain = h.queue.processQueue();
    h.state.syncing = true; // the next action waits its turn
    await h.queue.unstar('INBOX', 1);
    open();
    expect(await drain).toEqual({ success: 0, failed: 1 });
    h.state.syncing = false;
    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
  });

  // Breaks: the server is busy for one moment: the star it refused is sent
  // again after "remove star" went through, and the mail ends starred.
  it('what came after a refused command waits with it, and nothing else does', async () => {
    const h = await makeHarness({ maxRetries: 2 });
    h.state.connected = false;
    await h.queue.star('INBOX', 1);
    await h.queue.unstar('INBOX', 1);
    await h.queue.unstar('INBOX', 2);
    h.server.setFlagsOnServer('INBOX', 2, ['\\Flagged']);
    h.state.connected = true;
    failFirst(h.server, 'addFlags', permErr(), 1);
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 1 });
    expect(h.server.flagsOf('INBOX', 2)).toEqual([]);
    expect(h.storage.statuses()).toEqual(['pending', 'pending']);
    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
  });

  // Breaks: star one mail, then change your mind twice about another: they
  // share a command with the first, so the second one ends without its star.
  it('an action does not join an earlier command past another one on the same mail', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.star('INBOX', 2);
    await h.queue.unstar('INBOX', 1);
    await h.queue.star('INBOX', 1);
    await h.queue.star('INBOX', 3);
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 4, failed: 0 });
    expect([1, 2, 3].map((uid) => h.server.flagsOf('INBOX', uid))).toEqual([['\\Flagged'], ['\\Flagged'], ['\\Flagged']]);
    // Only what must be apart is: 2 and then 1, and 3 with either of them.
    expect(h.server.callCount('addFlags')).toBe(2);
  });

  // Breaks: a mail thrown away and taken back from Trash offline, beside
  // another one taken back before it, stays in Trash on the server.
  it('nor past one on the same mail in another folder', async () => {
    const h = await makeHarness();
    h.server.addMessage('INBOX', { uid: 11, messageId: '<a@x>' });
    h.server.addMessage('Trash', { uid: 12, messageId: '<b@x>' });
    h.state.connected = false;
    const back = (messageId: string) => ({ type: 'move' as const, folderPath: 'Trash', uid: 0, messageId, data: { destPath: 'INBOX' } });
    await h.queue.hold([back('<b@x>')], 5000);
    await h.queue.hold([{ type: 'moveToTrash', folderPath: 'INBOX', uid: 11, messageId: '<a@x>' }], 5000);
    await h.queue.hold([back('<a@x>')], 5000);
    aMinuteLater();
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 3, failed: 0 });
    expect(h.server.messageIdsIn('INBOX')).toEqual(expect.arrayContaining(['<a@x>', '<b@x>']));
  });
});

describe('OperationQueue — concurrency', () => {
  it('never runs two drains at once (the second call is a no-op while one is in flight)', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.bulkMarkAsRead('INBOX', [1, 2]);
    h.state.connected = true;
    const open = gate(h.server, 'addFlags');

    const first = h.queue.processQueue();
    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 0 }); // refused, not re-run
    open();

    expect(await first).toEqual({ success: 2, failed: 0 });
    expect(h.server.callCount('addFlags')).toBe(1); // exactly one STORE, never doubled
  });

  it('a mid-sync action defers off the command-serialized primary instead of interleaving', async () => {
    const h = await makeHarness();
    h.state.syncing = true;

    expect(await h.queue.markAsRead('INBOX', 1)).toBe('queued');
    expect(h.server.callCount('addFlags')).toBe(0); // nothing sent while the sync holds the link
    expect(h.storage.statuses()).toEqual(['pending']);

    h.state.syncing = false;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
  });

  it('a drain still runs while isSyncing() is true — a stuck sync flag cannot strand the queue', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;
    h.state.syncing = true;

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
  });
});

describe('OperationQueue — leased (pool) connection for flag ops', () => {
  it('runs the flag op on the LEASED connection and releases it — even mid-sync', async () => {
    const pool = await makeServer();
    const release = vi.fn();
    const poison = vi.fn();
    const h = await makeHarness({ acquireConnection: async () => ({ client: pool as any, release, poison }) });
    h.state.syncing = true; // the primary is busy; the lease is the whole point

    expect(await h.queue.markAsRead('INBOX', 1)).toBe('success');

    expect(pool.flagsOf('INBOX', 1)).toEqual(['\\Seen']);
    expect(h.server.callCount('addFlags')).toBe(0); // primary untouched
    expect(release).toHaveBeenCalledTimes(1);
    expect(poison).not.toHaveBeenCalled();
    expect(h.storage.rows()).toHaveLength(0);
  });

  it('reuses the already-selected mailbox on the lease: no redundant SELECT round trip', async () => {
    const pool = await makeServer();
    const h = await makeHarness({
      acquireConnection: async () => ({ client: pool as any, release: () => {}, poison: () => {} }),
    });

    await h.queue.markAsRead('INBOX', 1);
    await h.queue.star('INBOX', 2);

    expect(pool.callCount('selectFolder')).toBe(1); // ensureFolderSelected fast path
    expect(pool.callCount('addFlags')).toBe(2);
  });

  it('falls back to selectFolder on a lease without the ensureFolderSelected fast path', async () => {
    const pool = await makeServer();
    (pool as any).ensureFolderSelected = undefined;
    const h = await makeHarness({
      acquireConnection: async () => ({ client: pool as any, release: () => {}, poison: () => {} }),
    });

    await h.queue.markAsRead('INBOX', 1);
    await h.queue.star('INBOX', 1);

    expect(pool.callCount('selectFolder')).toBe(2);
    expect(pool.flagsOf('INBOX', 1)).toEqual(['\\Flagged', '\\Seen']);
  });

  it('poisons the lease and re-queues on a connection error (never reuses a mid-flight socket)', async () => {
    const pool = await makeServer();
    const release = vi.fn();
    const poison = vi.fn();
    failFirst(pool, 'addFlags', connErr());
    const h = await makeHarness({ acquireConnection: async () => ({ client: pool as any, release, poison }) });

    expect(await h.queue.markAsRead('INBOX', 1)).toBe('queued');

    // Marked first and then handed back: the pool closes a marked connection only
    // when it is returned, and holds its slot until then.
    expect(poison).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(poison.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]);
    expect(h.queue.length).toBe(1);
    expect(h.storage.statuses()).toEqual(['pending']);
  });

  it('poisons the lease and dead-letters on a permanent error', async () => {
    const pool = await makeServer();
    const poison = vi.fn();
    failFirst(pool, 'addFlags', permErr());
    const h = await makeHarness({
      acquireConnection: async () => ({ client: pool as any, release: () => {}, poison }),
    });

    await expect(h.queue.markAsRead('INBOX', 1)).rejects.toThrow();
    expect(poison).toHaveBeenCalledTimes(1);
    expect(h.storage.rows()[0].status).toBe('failed');
  });

  // Each refused star or read mark kept its connection for five minutes: after four of
  // them every sync waited for a connection and failed, and no new mail came in.
  it.each([['refused', permErr], ['cut off', connErr]])('gives the connection of a %s change back to the pool', async (_how, failure) => {
    const pool = new IMAPConnectionPool({ maxConnections: 2, connectionTimeout: 1000, idleTimeout: 60000 });
    const opened: FakeImapServer[] = [];
    Object.assign(pool, {
      imapConfig: {},
      createConnection: async () => {
        const client = await makeServer();
        failFirst(client, 'addFlags', failure());
        opened.push(client);
        return { client, inUse: false, lastUsed: Date.now(), acquiredAt: Date.now(), id: opened.length, poisoned: false };
      },
    });
    const h = await makeHarness({ acquireConnection: () => pool.acquire() });

    for (const uid of [1, 2, 3]) await h.queue.markAsRead('INBOX', uid).catch(() => {});

    expect(opened).toHaveLength(3); // no lease was refused, and none was used twice
    expect(pool.getStats()).toEqual({ total: 0, inUse: 0, available: 0 });
  });

  it('falls through to the primary when the pool has nothing to lend (or the lease throws)', async () => {
    for (const acquireConnection of [async () => null, async () => { throw new Error('pool exhausted'); }]) {
      const h = await makeHarness({ acquireConnection: acquireConnection as any });
      expect(await h.queue.markAsRead('INBOX', 1)).toBe('success');
      expect(h.server.callCount('addFlags')).toBe(1); // primary did the work
    }
  });

  it('maps every flag op correctly on the lease, not just mark-read', async () => {
    const pool = await makeServer();
    pool.setFlagsOnServer('INBOX', 1, ['\\Seen', '\\Flagged']);
    const h = await makeHarness({
      acquireConnection: async () => ({ client: pool as any, release: () => {}, poison: () => {} }),
    });

    await h.queue.markAsUnread('INBOX', 1);
    await h.queue.unstar('INBOX', 1);

    expect(pool.flagsOf('INBOX', 1)).toEqual([]);
    expect(pool.callCount('removeFlags')).toBe(2);
  });

  it('does NOT lease for non-flag ops — moves/deletes stay on the primary', async () => {
    const pool = await makeServer();
    const acquire = vi.fn(async () => ({ client: pool as any, release: () => {}, poison: () => {} }));
    const h = await makeHarness({ acquireConnection: acquire });

    await h.queue.moveToTrash('INBOX', 1);

    expect(acquire).not.toHaveBeenCalled();
    expect(h.server.callCount('moveMessages')).toBe(1);
  });
});

describe('OperationQueue — moves, archive and delete', () => {
  // CHANGED: the move names its row, as every caller does. The row used to be looked up by the source UID in the destination.
  it('moveToTrash resolves the \\Trash folder and writes back the destination UID', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: 1, messageId: '<a@x>' });

    expect(await h.queue.moveToTrash('INBOX', 1, 'e1')).toBe('success');

    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
    expect(h.server.uidsIn('Trash')).toEqual([1, 2, 3, 4, 5, 6]); // landed as UID 6
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { uid: 6 });
    expect(h.storage.emails[0].uid).toBe(6); // local row now matches its folder
  });

  it('caches the special folder: a second trash move issues no second LIST', async () => {
    const h = await makeHarness();
    await h.queue.moveToTrash('INBOX', 1);
    await h.queue.moveToTrash('INBOX', 2);
    expect(h.server.callCount('listFolders')).toBe(1);

    h.queue.clear(); // clear() drops the cache too
    await h.queue.moveToTrash('INBOX', 3);
    expect(h.server.callCount('listFolders')).toBe(2);
  });

  it('moveToSpam and archive resolve \\Junk and \\Archive respectively', async () => {
    const h = await makeHarness();
    await h.queue.moveToSpam('INBOX', 1);
    await h.queue.archive('INBOX', 2);
    expect(h.server.uidsIn('Junk')).toEqual([1]);
    expect(h.server.uidsIn('Archive')).toEqual([1]);
    expect(h.server.uidsIn('INBOX')).toEqual([3]);
  });

  it('a missing special folder dead-letters the op instead of losing the mail', async () => {
    const server = new FakeImapServer();
    await server.connect();
    server.addFolder('INBOX');
    server.addMessages('INBOX', 1);
    const h = await makeHarness({ server });

    await expect(h.queue.moveToTrash('INBOX', 1)).rejects.toThrow(/trash folder not found/);
    expect(h.storage.rows()[0].status).toBe('failed');
    expect(h.server.uidsIn('INBOX')).toEqual([1]); // still there, nothing silently dropped
  });

  it('bulkMove sends ONE move command for all UIDs to the given destination', async () => {
    const h = await makeHarness();
    expect(await h.queue.bulkMove('INBOX', [1, 2, 3], 'Archive')).toBe('success');
    expect(h.server.callCount('moveMessages')).toBe(1);
    expect(h.server.uidsIn('Archive')).toEqual([1, 2, 3]);
    expect(h.server.messageCount('INBOX')).toBe(0);
  });

  // Copy is NOT move: the message must stay in the source AND appear in the dest.
  // If a regression turned this into a move (or dropped the source), the user
  // would lose the original — the exact data-loss this guards.
  it('copy adds the message to the destination and LEAVES the source in place', async () => {
    const h = await makeHarness();
    expect(await h.queue.copy('INBOX', 1, 'Archive')).toBe('success');
    expect(h.server.callCount('copyMessages')).toBe(1);
    expect(h.server.callCount('moveMessages')).toBe(0); // must never move on a copy
    expect(h.server.uidsIn('Archive').length).toBe(1);  // a copy landed in the dest
    expect(h.server.messageCount('INBOX')).toBe(3);     // …and the original stayed
  });

  it('bulkCopy sends ONE copy command for all UIDs and keeps every original', async () => {
    const h = await makeHarness();
    expect(await h.queue.bulkCopy('INBOX', [1, 2, 3], 'Archive')).toBe('success');
    expect(h.server.callCount('copyMessages')).toBe(1);
    expect(h.server.callCount('moveMessages')).toBe(0);
    expect(h.server.uidsIn('Archive').length).toBe(3);
    expect(h.server.messageCount('INBOX')).toBe(3);     // originals all retained
  });

  it('an offline copy queues and replays on reconnect (persist-first)', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.copy('INBOX', 1, 'Archive');
    expect(h.server.callCount('copyMessages')).toBe(0); // nothing hit the server yet
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.callCount('copyMessages')).toBe(1);
    expect(h.server.messageCount('INBOX')).toBe(3);     // still not a move
  });

  it('moves to DIFFERENT destinations are not merged into one batch', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.move('INBOX', 1, 'Archive');
    await h.queue.move('INBOX', 2, 'Junk');
    h.state.connected = true;

    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.callCount('moveMessages')).toBe(2);
    expect(h.server.uidsIn('Archive')).toEqual([1]);
    expect(h.server.uidsIn('Junk')).toEqual([1]);
  });

  it('bulk unread / unstar each collapse into one \\Seen / \\Flagged removal', async () => {
    const h = await makeHarness();
    h.server.setFlagsOnServer('INBOX', 1, ['\\Seen', '\\Flagged']);
    h.server.setFlagsOnServer('INBOX', 2, ['\\Seen', '\\Flagged']);

    expect(await h.queue.bulkMarkAsUnread('INBOX', [1, 2])).toBe('success');
    expect(await h.queue.bulkUnstar('INBOX', [1, 2])).toBe('success');

    expect(h.server.callCount('removeFlags')).toBe(2);
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
    expect(h.server.flagsOf('INBOX', 2)).toEqual([]);
  });

  it('bulk trash / spam / archive each issue ONE move to the right special folder', async () => {
    const h = await makeHarness();
    h.server.addMessages('INBOX', 3); // UIDs 4..6

    expect(await h.queue.bulkMoveToTrash('INBOX', [1, 2])).toBe('success');
    expect(await h.queue.bulkMoveToSpam('INBOX', [3, 4])).toBe('success');
    expect(await h.queue.bulkArchive('INBOX', [5, 6])).toBe('success');

    expect(h.server.callCount('moveMessages')).toBe(3);
    expect(h.server.messageCount('Trash')).toBe(7); // the 5 that were there + 2
    expect(h.server.messageCount('Junk')).toBe(2);
    expect(h.server.messageCount('Archive')).toBe(2);
    expect(h.server.messageCount('INBOX')).toBe(0);
  });

  it('a large bulk stays a single STORE (the log truncates, the command does not)', async () => {
    const h = await makeHarness();
    const uids = h.server.addMessages('INBOX', 25);

    expect(await h.queue.bulkMarkAsRead('INBOX', uids)).toBe('success');

    expect(h.server.callCount('addFlags')).toBe(1);
    for (const uid of uids) expect(h.server.flagsOf('INBOX', uid)).toEqual(['\\Seen']);
  });

  it('finds a special folder nested inside a parent (e.g. [Gmail]/Trash)', async () => {
    const h = await makeHarness();
    h.server.addFolder('[Gmail]/Trash');
    (h.server as any).listFolders = async () => [
      { path: 'INBOX', children: [] },
      { path: '[Gmail]', children: [{ path: '[Gmail]/Trash', specialUse: '\\Trash' }] },
    ];

    expect(await h.queue.moveToTrash('INBOX', 1)).toBe('success');
    expect(h.server.messageCount('[Gmail]/Trash')).toBe(1);
  });

  it('delete uses \\Deleted then EXPUNGE, in that order', async () => {
    const h = await makeHarness();
    expect(await h.queue.delete('INBOX', 2)).toBe('success');

    expect(h.server.calls.indexOf('deleteMessages')).toBeLessThan(h.server.calls.indexOf('expunge'));
    expect(h.server.callCount('deleteMessages')).toBe(1);
    expect(h.server.callCount('expunge')).toBe(1);
    expect(h.server.uidsIn('INBOX')).toEqual([1, 3]);
  });

  it('bulkDelete expunges every UID with a single \\Deleted STORE', async () => {
    const h = await makeHarness();
    expect(await h.queue.bulkDelete('INBOX', [1, 2, 3])).toBe('success');
    expect(h.server.callCount('deleteMessages')).toBe(1);
    expect(h.server.messageCount('INBOX')).toBe(0);
  });
});

describe('OperationQueue — destination UID remap after a move', () => {
  it('remaps explicit bulk row ids despite existing Trash UIDs and overlapping source/destination UIDs', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    const existing = h.storage.addEmail({ id: 'existing', folderId: 'f-Trash', uid: 1, messageId: '<existing@x>' });
    const first = h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: 1, messageId: '<a@x>' });
    const second = h.storage.addEmail({ id: 'e2', folderId: 'f-Trash', uid: 2, messageId: '<b@x>' });
    vi.spyOn(h.server, 'moveMessages').mockResolvedValue(new Map([[1, 2], [2, 3]]));

    await h.queue.bulkMoveToTrash('INBOX', [1, 2], ['e1', 'e2']);

    expect(existing.uid).toBe(1);
    expect(first.uid).toBe(2);
    expect(second.uid).toBe(3);
    expect(h.storage.updateEmail.mock.calls).toEqual([
      ['e1', { uid: 2 }], ['e2', { uid: 3 }],
    ]);
  });

  it('persists bulk row ids and replays one batch onto rows whose destination UIDs are null', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'existing', folderId: 'f-Trash', uid: 1, messageId: '<existing@x>' });
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: null, messageId: '<a@x>' });
    h.storage.addEmail({ id: 'e2', folderId: 'f-Trash', uid: null, messageId: '<b@x>' });
    h.state.connected = false;

    expect(await h.queue.bulkMoveToTrash('INBOX', [1, 2], ['e1', 'e2'])).toBe('queued');
    expect(h.storage.rows().map((row) => row.data)).toEqual([
      { emailIdsByUid: { 1: 'e1', 2: 'e2' } },
      { emailIdsByUid: { 1: 'e1', 2: 'e2' } },
    ]);
    const fresh = new OperationQueue();
    fresh.initialize({
      client: h.server as any, storage: h.storage as any,
      isConnected: () => true, isSyncing: () => false,
    });
    await fresh.loadFromStorage();

    expect(await fresh.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.callCount('moveMessages')).toBe(1);
    expect(h.storage.updateEmail.mock.calls).toEqual([
      ['e1', { uid: 6 }], ['e2', { uid: 7 }],
    ]);
    expect(h.storage.emails[0].uid).toBe(1);
  });

  it('writes an explicit moved row even when source and destination UIDs are equal', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Archive');
    // The message the server has under that number: a move of another one's is not sent.
    h.storage.addEmail({ id: 'e1', folderId: 'f-Archive', uid: null, messageId: h.server.messageIdsIn('INBOX')[0] });

    await h.queue.move('INBOX', 1, 'Archive', 'e1');

    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { uid: 1 });
  });

  it('never falls back to UID lookup for an absent explicit row or a row moved elsewhere', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'existing1', folderId: 'f-Trash', uid: 1, messageId: '<existing1@x>' });
    h.storage.addEmail({ id: 'existing2', folderId: 'f-Trash', uid: 2, messageId: '<existing2@x>' });
    h.storage.addEmail({ id: 'elsewhere', folderId: 'f-INBOX', uid: null, messageId: '<a@x>' });

    await h.queue.bulkMoveToTrash('INBOX', [1, 2], ['missing', 'elsewhere']);

    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  // Breaks: which message the archive is for could not be read when it was queued (a
  // locked database, say), and the mail that has the SAME number in Archive gets the
  // moved one's new number: it is then read, flagged and deleted as another mail.
  it.each([
    ['names the new numbers', new Map([[1, 50]])],
    ['names none', new Map<number, number>()],
  ])('leaves other mail of the destination alone when nothing recorded which message it was, and the server %s', async (_server, uidMap) => {
    const h = await makeHarness();
    h.storage.addFolder('Archive');
    const other = h.storage.addEmail({ id: 'other', folderId: 'f-Archive', uid: 1, messageId: '<other@x>' });
    h.storage.addEmail({ id: 'e1', folderId: 'f-Archive', uid: null, messageId: '<a@x>' });
    (h.storage as any).getRowIdentities = async () => { throw new Error('database is locked'); };
    vi.spyOn(h.server, 'moveMessages').mockResolvedValue(uidMap);
    const search = vi.spyOn(h.server, 'search').mockResolvedValue([50]);

    expect(await h.queue.archive('INBOX', 1, 'e1')).toBe('success');

    expect(other.uid).toBe(1);
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled(); // it would ask for the other mail
  });

  it('uses the explicit row Message-ID for servers without UIDPLUS', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'existing', folderId: 'f-Trash', uid: 1, messageId: '<existing@x>' });
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: null, messageId: '<a@x>' });
    vi.spyOn(h.server, 'moveMessages').mockResolvedValue(new Map());
    const search = vi.spyOn(h.server, 'search').mockResolvedValue([42]);

    await h.queue.bulkMoveToTrash('INBOX', [1], ['e1']);

    expect(search).toHaveBeenCalledWith({ header: [{ name: 'Message-ID', value: 'a@x' }] });
    expect(h.storage.updateEmail.mock.calls).toEqual([['e1', { uid: 42 }]]);
  });

  it('does not write a destination UID when the row moves elsewhere during SEARCH', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    const row = h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: null, messageId: '<a@x>' });
    vi.spyOn(h.server, 'moveMessages').mockResolvedValue(new Map());
    vi.spyOn(h.server, 'search').mockImplementation(async () => {
      row.folderId = 'f-INBOX';
      return [42];
    });

    await h.queue.bulkMoveToTrash('INBOX', [1], ['e1']);

    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  it('rejects an incomplete UID to row-id mapping before sending a move', async () => {
    const h = await makeHarness();
    await expect(h.queue.bulkMoveToTrash('INBOX', [1, 2], ['e1'])).rejects.toThrow(/each source UID/);
    expect(h.server.callCount('moveMessages')).toBe(0);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // CHANGED: the move names its row, as every caller does. The row used to be looked up by the source UID in the destination.
  it('falls back to a Message-ID SEARCH when the server returns no UIDPLUS map', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: 1, messageId: '<a@x>' });
    const move = h.server.moveMessages.bind(h.server);
    (h.server as any).moveMessages = async (uids: number[], dest: string) => {
      await move(uids, dest);
      return new Map<number, number>(); // no UIDPLUS
    };
    (h.server as any).search = async () => [42];

    await h.queue.moveToTrash('INBOX', 1, 'e1');

    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { uid: 42 });
  });

  // CHANGED: the move names its row, as every caller does. The row used to be looked up by the source UID in the destination.
  it('does not rewrite the UID when the search already agrees with the local row', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: 7, messageId: '<a@x>' });
    (h.server as any).moveMessages = async () => new Map<number, number>();
    (h.server as any).search = async () => [7];

    await h.queue.moveToTrash('INBOX', 1, 'e1');
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  // CHANGED: the move names its row, as every caller does. The row used to be looked up by the source UID in the destination.
  it('is idempotent: re-running the same move does not rewrite an already-remapped row', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Archive');
    h.storage.addEmail({ id: 'e1', folderId: 'f-Archive', uid: 1, messageId: h.server.messageIdsIn('INBOX')[0] });

    await h.queue.move('INBOX', 1, 'Archive', 'e1');
    expect(h.storage.updateEmail).toHaveBeenCalledTimes(0); // dest UID 1 == source UID 1 → no write

    h.storage.emails[0].uid = 1;
    await h.queue.move('INBOX', 2, 'Archive'); // UID 2 → dest UID 2, no row carries source UID 2
    expect(h.storage.updateEmail).toHaveBeenCalledTimes(0);
  });

  // CHANGED: a server that names no new UIDs says OK to a move of nothing, too, so
  // a link that drops before that could be checked no longer counts as done.
  // Breaks: an archive the server never made is shown as made, and nothing waits.
  // CHANGED: the move names its row, as every caller does. The row used to be looked up by the source UID in the destination.
  it('waits, and is confirmed after the reconnect, if the link drops right after the move', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: 1, messageId: '<a@x>' });
    const move = h.server.moveMessages.bind(h.server);
    (h.server as any).moveMessages = async (uids: number[], dest: string) => {
      await move(uids, dest);
      h.state.connected = false; // socket died between the MOVE and the writeback
      return new Map<number, number>();
    };

    expect(await h.queue.moveToTrash('INBOX', 1, 'e1')).toBe('queued');
    expect(h.server.callCount('search')).toBe(0);                  // no doomed SEARCH attempt
    expect(h.storage.updateEmail).not.toHaveBeenCalled();

    // Made again it finds nothing left to move, and the mail where it belongs.
    h.server.moveMessages = move;
    h.server.addMessage('Trash', { uid: 60, messageId: '<a@x>' });
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.storage.updateEmail.mock.calls).toEqual([['e1', { uid: 60 }]]);
  });

  // CHANGED: the move names its row, as every caller does. The row used to be looked up by the source UID in the destination.
  it('skips the SEARCH fallback for a row with no Message-ID to match on', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    h.storage.addEmail({ id: 'e1', folderId: 'f-Trash', uid: 1, messageId: null });
    (h.server as any).moveMessages = async () => new Map<number, number>();

    expect(await h.queue.moveToTrash('INBOX', 1, 'e1')).toBe('success');
    expect(h.server.callCount('search')).toBe(0);
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  it('an unknown destination folder never fails the move that already succeeded', async () => {
    const h = await makeHarness(); // storage knows no folders at all
    expect(await h.queue.moveToTrash('INBOX', 1)).toBe('success');
    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  it('a storage error during the UID writeback never rolls back the move', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Trash');
    // CHANGED (UIDVALIDITY fix): the queue now also reads the SOURCE folder to
    // record and check its UID space, so only the writeback's lookup of the
    // destination fails here — which is what this test is about.
    const realGetFolderByPath = h.storage.getFolderByPath.bind(h.storage);
    (h.storage as any).getFolderByPath = async (path: string) => {
      if (path === 'Trash') throw new Error('db locked');
      return realGetFolderByPath(path);
    };

    expect(await h.queue.moveToTrash('INBOX', 1)).toBe('success');
    expect(h.storage.rows()).toHaveLength(0);
  });
});

describe('OperationQueue — pending-UID guard for flag reconciliation', () => {
  it('unions the in-memory queue with the durable rows, scoped to the folder', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    await h.queue.star('Archive', 5);

    expect([...(await h.queue.getPendingUids('INBOX'))]).toEqual([1]);
    expect([...(await h.queue.getPendingUids('Archive'))]).toEqual([5]);
    expect([...(await h.queue.getPendingUids('Junk'))]).toEqual([]);
  });

  it('still guards mid-drain, when the in-memory queue has been emptied for the batch', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.state.connected = true;

    let midDrain: number[] = [];
    const original = h.server.addFlags.bind(h.server);
    (h.server as any).addFlags = async (...args: unknown[]) => {
      midDrain = [...(await h.queue.getPendingUids('INBOX'))]; // queue is empty here
      return (original as any)(...args);
    };
    await h.queue.processQueue();

    expect(midDrain).toEqual([1]); // the durable backstop covered the window
  });

  it('a dead-lettered op stops guarding (its optimistic value never reached the server)', async () => {
    const h = await makeHarness();
    failFirst(h.server, 'addFlags', permErr(), 1);
    await expect(h.queue.markAsRead('INBOX', 1)).rejects.toThrow();
    expect([...(await h.queue.getPendingUids('INBOX'))]).toEqual([]);
  });

  it('survives a failing backstop query by falling back to the in-memory set', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    h.storage.getPendingOperationUidsByFolder.mockRejectedValueOnce(new Error('db locked'));

    expect([...(await h.queue.getPendingUids('INBOX'))]).toEqual([1]);
  });
});

describe('OperationQueue — category / user labels', () => {
  it('mirrors ALL of an email\'s categories in a single queued op (Gmail: copy = add label)', async () => {
    const server = await makeServer({ gmailLabels: true });
    const h = await makeHarness({ server });

    expect(await h.queue.applyCategoryLabels('INBOX', 1, {
      categories: [{ slug: 'finance', name: 'Finance' }, { slug: 'travel', name: 'Travel' }],
      host: 'imap.gmail.com',
      mode: 'copy',
    })).toBe('success');

    expect(h.storage.rows()).toHaveLength(0);              // one op, cleanly retired
    expect(server.callCount('copyMessages')).toBe(2);      // one COPY per label
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1);
    expect(server.messageCount('Sarv Inbox/Travel')).toBe(1);
    expect(server.messageCount('INBOX')).toBe(3);          // Gmail: no duplicate, stays in INBOX
  });

  // Each queued op must apply ITS OWN payload. groupIntoBatches keyed on
  // `type|folderPath|destPath??label??''` — the category payload was NOT part of
  // the key — and the batch then executed with `batch.ops[0].data`. Two messages
  // tagged with DIFFERENT categories collapsed into one batch, both got the
  // first's category, the second was never applied (its mailbox never created),
  // and BOTH rows were deleted as "success": silent wrong label plus data loss.
  it('applies each op\'s own category when a drain carries several', async () => {
    const server = await makeServer({ gmailLabels: true });
    const h = await makeHarness({ server });
    h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, { categories: [{ slug: 'finance', name: 'Finance' }], host: 'imap.gmail.com', mode: 'copy' });
    await h.queue.applyCategoryLabels('INBOX', 2, { categories: [{ slug: 'travel', name: 'Travel' }], host: 'imap.gmail.com', mode: 'copy' });
    h.state.connected = true;

    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });

    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1);
    expect(server.messageCount('Sarv Inbox/Travel')).toBe(1);
  });

  // Ops that DO share a payload must still batch into one command — the fix must
  // not cost the batching it was built for.
  it('still batches ops that share the same category payload', async () => {
    const server = await makeServer({ gmailLabels: true });
    const h = await makeHarness({ server });
    const cats = { categories: [{ slug: 'finance', name: 'Finance' }], host: 'imap.gmail.com', mode: 'copy' as const };
    h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, cats);
    await h.queue.applyCategoryLabels('INBOX', 2, cats);
    h.state.connected = true;

    await h.queue.processQueue();

    expect(server.callCount('copyMessages')).toBe(1);   // one COPY for both UIDs
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(2);
  });

  it('removeCategoryLabels strips the Gmail label in place (no delete)', async () => {
    const server = await makeServer({ gmailLabels: true });
    const h = await makeHarness({ server });
    const cats = { categories: [{ slug: 'finance', name: 'Finance' }], host: 'imap.gmail.com', mode: 'copy' as const };

    await h.queue.applyCategoryLabels('INBOX', 1, cats);
    expect(await h.queue.removeCategoryLabels('INBOX', 1, cats)).toBe('success');

    expect(server.callCount('removeGmailLabels')).toBe(1);
    expect(server.messageCount('INBOX')).toBe(3); // the message itself is untouched
  });

  // Breaks: our own server starts receiving `Sarv Inbox/Needs Response`
  // mailboxes instead of the bare keyword its webmail renders as a category.
  it('applies the category as a bare in-place keyword on OUR OWN host', async () => {
    const h = await makeHarness({ server: await makeServer({ host: 'imap.sarv.com' }) });
    expect(await h.queue.applyCategoryLabels('INBOX', 1, {
      categories: [{ slug: 'needs_response', name: 'Needs Response' }],
      host: 'imap.sarv.com',
      mode: 'copy',
    })).toBe('success');

    expect(h.server.flagsOf('INBOX', 1)).toEqual(['needs_response']); // no prefix
    expect(h.server.callCount('createMailbox')).toBe(0);
    expect(h.server.callCount('copyMessages')).toBe(0); // in place: no copy, no move
    expect(h.server.callCount('moveMessages')).toBe(0);
  });

  // Breaks: a third-party account gets a bare keyword nobody named. Keyword
  // CAPABILITY is not enough — only our own webmail creates the categories a
  // keyword stands for, so every other host gets the prefixed mailbox.
  it('prefixes the category on a keyword-capable host that is NOT ours', async () => {
    const h = await makeHarness(); // FakeImapServer supports keywords by default
    expect(await h.queue.applyCategoryLabels('INBOX', 1, {
      categories: [{ slug: 'needs_response', name: 'Needs Response' }],
      host: 'imap.test.local',
      mode: 'copy',
    })).toBe('success');

    expect(h.server.flagsOf('INBOX', 1)).toEqual([]); // no keyword written
    expect(h.server.messageCount('Sarv Inbox/Needs Response')).toBe(1);
  });

  it('removeGmailLabels sends ONE STORE -X-GM-LABELS, and no-ops for an empty label list', async () => {
    const server = await makeServer({ gmailLabels: true });
    server.addMessage('INBOX', { labels: ['Sarv Inbox/Stale'] });
    const h = await makeHarness({ server });

    expect(await h.queue.removeGmailLabels('INBOX', 4, ['Sarv Inbox/Stale'])).toBe('success');
    expect(server.callCount('removeGmailLabels')).toBe(1);

    expect(await h.queue.removeGmailLabels('INBOX', 4, [])).toBe('success');
    expect(server.callCount('removeGmailLabels')).toBe(1); // nothing sent for an empty list
  });

  it('removeGmailLabels is a no-op on a client without Gmail-label support', async () => {
    const h = await makeHarness();
    (h.server as any).removeGmailLabels = undefined;
    expect(await h.queue.removeGmailLabels('INBOX', 1, ['Sarv Inbox/Stale'])).toBe('success');
    expect(h.server.callCount('selectFolder')).toBe(0);
  });

  it('setLabel copies the message into the label mailbox', async () => {
    const h = await makeHarness();
    h.server.addFolder('Later');
    expect(await h.queue.setLabel('INBOX', 1, 'Later')).toBe('success');
    expect(h.server.messageCount('Later')).toBe(1);
  });

  it('createServerLabel: created, already-existing (still success), rejected, and blank', async () => {
    const h = await makeHarness();
    expect(await h.queue.createServerLabel('Receipts')).toBe(true);
    expect(await h.queue.createServerLabel('  ')).toBe(false);

    failFirst(h.server, 'createMailbox', new Error('ALREADYEXISTS Mailbox exists'), 1);
    expect(await h.queue.createServerLabel('Receipts')).toBe(true); // already there == success

    failFirst(h.server, 'createMailbox', new Error('NO permission denied'));
    expect(await h.queue.createServerLabel('Nope')).toBe(false);
  });

  // Breaks: on a server that separates folders with '.', the label "Q1.2026" is
  // made as a folder "2026" inside "Q1", and "Work/Travel" as one odd name.
  it.each([
    ['.', 'Q1.2026', 'Q1-2026'],
    ['.', 'Work/Travel', 'Work.Travel'],
    ['.', 'Work/v1.0/Notes', 'Work.v1-0.Notes'],
    ['/', 'Q1.2026', 'Q1.2026'],
    ['/', 'Work/Travel', 'Work/Travel'],
  ])('createServerLabel writes a label the way the server names folders (%s: %s)', async (hierarchyDelimiter, label, path) => {
    const h = await makeHarness({ server: await makeServer({ hierarchyDelimiter }) });
    const made = vi.spyOn(h.server, 'createMailbox');
    expect(await h.queue.createServerLabel(label)).toBe(true);
    expect(made).toHaveBeenCalledExactlyOnceWith(path);
  });

  // Breaks: a mail server that does not say how it separates folders gets no labels at all.
  it.each([[''], [undefined]])('createServerLabel takes "/" when the server does not say (%j)', async (answer) => {
    const h = await makeHarness();
    vi.spyOn(h.server, 'getHierarchyDelimiter').mockResolvedValue(answer as string);
    const made = vi.spyOn(h.server, 'createMailbox');
    await h.queue.createServerLabel('Work/v1.0');
    expect(made).toHaveBeenCalledExactlyOnceWith('Work/v1.0');
  });

  // Breaks: connecting an account manufactures a folder per category on the
  // user's mail server again, before any mail is filed. The on-connect pass may
  // only clear out the folders an old version made on our own server.
  it.each([
    ['our server', { keywords: true, host: 'imap.sarv.com' }, []],
    ['Gmail', { gmailLabels: true }, ['Sarv Inbox', 'Sarv Inbox/Finance']],
    ['a folder server', { host: 'imap.somewhere.test' }, ['Sarv Inbox', 'Sarv Inbox/Finance']],
  ])('migrateOldCategoryLabels creates nothing, and prunes empty old folders on ours only (%s)', async (_name, options, left) => {
    const server = await makeServer(options);
    server.addFolder('Sarv Inbox');
    server.addFolder('Sarv Inbox/Finance');
    const h = await makeHarness({ server });

    await h.queue.migrateOldCategoryLabels([{ slug: 'finance', name: 'Finance' }, { slug: 'needs_response', name: 'Needs Response' }]);

    expect(server.callCount('createMailbox')).toBe(0);
    expect(await h.queue.existingLabelPaths()).toEqual(left);
    expect(await server.listMailboxPaths()).not.toContain('finance'); // and no flat folder took its place
  });

  // Breaks: an old folder the server will not describe is destroyed, or stops
  // the clean-up of the others.
  it('migrateOldCategoryLabels leaves a folder it cannot read and goes on', async () => {
    const server = await makeServer({ keywords: true, host: 'sarv.com' });
    server.addFolder('Sarv Inbox/Finance');
    server.addFolder('Sarv Inbox/Travel');
    const status = server.getFolderStatus.bind(server);
    server.getFolderStatus = async (path) => {
      if (path === 'Sarv Inbox/Finance') throw new Error('NO [SERVERBUG] try later');
      return status(path);
    };
    const h = await makeHarness({ server });

    await h.queue.migrateOldCategoryLabels([{ slug: 'finance', name: 'Finance' }, { slug: 'travel', name: 'Travel' }]);
    expect(await h.queue.existingLabelPaths()).toEqual(['Sarv Inbox/Finance']);
  });

  it('renameCategoryLabel renames the label mailbox, and is a no-op on a keyword server', async () => {
    const gmail = await makeServer({ gmailLabels: true });
    const gmailHarness = await makeHarness({ server: gmail });
    gmail.addFolder('Sarv Inbox/Finance');

    expect(await gmailHarness.queue.renameCategoryLabel(
      { slug: 'finance', name: 'Finance' },
      { slug: 'finance', name: 'Money' },
      'copy',
    )).toBe(true);
    expect(await gmail.listMailboxPaths()).toContain('Sarv Inbox/Money');

    const keyword = await makeHarness(); // keywords supported → keyword strategy
    expect(await keyword.queue.renameCategoryLabel(
      { slug: 'finance', name: 'Finance' },
      { slug: 'finance', name: 'Money' },
      'copy',
    )).toBe(false);
  });

  it('removeSarvInboxLabels deletes the whole subtree, deepest first, leaving other folders alone', async () => {
    const server = await makeServer({ gmailLabels: true });
    server.addFolder('Sarv Inbox');
    server.addFolder('Sarv Inbox/Finance');
    server.addFolder('Sarv Inbox/Travel');
    const h = await makeHarness({ server });
    const deleted: string[] = [];
    const original = server.deleteMailbox.bind(server);
    (server as any).deleteMailbox = async (path: string) => { deleted.push(path); return original(path); };

    expect(await h.queue.removeSarvInboxLabels()).toEqual({ kind: 'gmail', removed: 3, movedToInbox: 0, kept: [] });

    expect(deleted[deleted.length - 1]).toBe('Sarv Inbox'); // children before the parent
    expect(await server.listMailboxPaths()).toEqual(expect.arrayContaining(['INBOX', 'Trash']));
    expect(await server.listMailboxPaths()).not.toContain('Sarv Inbox/Finance');
  });

  it('removeSarvInboxLabels is a no-op on OUR OWN host and tolerates a refused DELETE', async () => {
    // Our host never received a `Sarv Inbox/*` tree from the current scheme, so
    // the cleanup action has nothing to remove there — only `migrate()` prunes
    // the interim scheme's leftovers, and only what the server confirms is empty.
    const keyword = await makeHarness({ server: await makeServer({ host: 'imap.sarv.com' }) });
    keyword.server.addFolder('Sarv Inbox');
    expect(await keyword.queue.removeSarvInboxLabels()).toEqual({ kind: 'keyword', removed: 0, movedToInbox: 0, kept: [] });
    expect(await keyword.server.listMailboxPaths()).toContain('Sarv Inbox');

    const server = await makeServer({ gmailLabels: true });
    server.addFolder('Sarv Inbox');
    const h = await makeHarness({ server });
    failFirst(server, 'deleteMailbox', new Error('NO mailbox has children'));
    // Counted only what really went, and what stayed is named.
    expect(await h.queue.removeSarvInboxLabels()).toEqual({ kind: 'gmail', removed: 0, movedToInbox: 0, kept: ['Sarv Inbox'] });
  });

  it('falls back to the op payload\'s host when the client reports none (offline replay)', async () => {
    // A queued label op can drain on a client whose `host` is null; the persisted
    // payload carries the provider so the strategy is still resolved correctly.
    const server = new FakeImapServer({ keywords: false }); // deliberately NOT connected → host === null
    server.addFolder('INBOX');
    server.addMessages('INBOX', 1);
    const h = await makeHarness({ server });

    // `mode` omitted too — the executor defaults it to 'copy'.
    expect(await h.queue.applyCategoryLabels('INBOX', 1, {
      categories: [{ slug: 'finance', name: 'Finance' }],
      host: 'imap.gmail.com',
    } as any)).toBe('success');

    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1);
    expect(server.messageCount('INBOX')).toBe(1); // gmail path: label, not a move
  });

  it('renameCategoryLabel reports false when the server refuses the rename', async () => {
    const server = await makeServer({ gmailLabels: true });
    const h = await makeHarness({ server });
    failFirst(server, 'renameMailbox', new Error('NO cannot rename'));

    expect(await h.queue.renameCategoryLabel(
      { slug: 'finance', name: 'Finance' },
      { slug: 'finance', name: 'Money' },
      'copy',
    )).toBe(false);
  });

  it('removeSarvInboxLabels is a no-op on a client that cannot list or delete mailboxes', async () => {
    const server = await makeServer({ gmailLabels: true });
    server.addFolder('Sarv Inbox');
    const h = await makeHarness({ server });
    (server as any).listMailboxPaths = undefined;

    expect((await h.queue.removeSarvInboxLabels()).kind).toBe('unavailable');
  });

  it('every label helper degrades safely (no throw) before there is a client', async () => {
    const bare = new OperationQueue();
    expect(bare.isGmailCapable()).toBe(false);
    expect(await bare.createServerLabel('Receipts')).toBe(false);
    await expect(bare.migrateOldCategoryLabels([{ slug: 'finance', name: 'Finance' }])).resolves.toBeUndefined();
    expect(await bare.existingLabelPaths()).toEqual([]);
    expect((await bare.removeSarvInboxLabels()).kind).toBe('unavailable');
    expect(await bare.renameCategoryLabel(
      { slug: 'finance', name: 'Finance' },
      { slug: 'finance', name: 'Money' },
      'copy',
    )).toBe(false);
  });

  it('isGmailCapable reflects the live server capability, not the account name', async () => {
    expect((await makeHarness({ server: await makeServer({ gmailLabels: true }) })).queue.isGmailCapable()).toBe(true);
    expect((await makeHarness()).queue.isGmailCapable()).toBe(false);
  });
});

describe('OperationQueue — bookkeeping', () => {
  it('clear() empties the in-memory queue (the durable rows are the source of truth)', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    expect(h.queue.isEmpty).toBe(false);

    h.queue.clear();

    expect(h.queue.isEmpty).toBe(true);
    expect(h.queue.length).toBe(0);
    expect(h.storage.rows()).toHaveLength(1); // still recoverable via loadFromStorage
  });
});


describe('importance — durable provider flag synchronization', () => {
  async function importanceHarness() {
    const h = await makeHarness({ server: await makeServer({ host: 'imap.sarv.com' }) });
    h.storage.folders.set('INBOX', { id: 'f-INBOX', path: 'INBOX', uidValidity: 1 } as never);
    return h;
  }

  // Offline correction is durable and the last toggle wins across messages/restart.
  it('persists the latest desired state and replays after reconnect', async () => {
    const h = await importanceHarness();
    h.state.connected = false;
    await h.queue.markImportant('INBOX', 2, true);
    await h.queue.markImportant('INBOX', 1, false);
    await h.queue.markImportant('INBOX', 1, true);
    expect(h.storage.rows()).toHaveLength(2);
    expect(h.storage.rows().find((row) => row.uid === 1)?.data).toEqual({ uidValidity: 1, important: true });
    h.queue.clear();
    await h.queue.loadFromStorage();
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toContain('Important');
    expect(h.server.flagsOf('INBOX', 2)).toContain('Important');
    expect(h.storage.rows()).toHaveLength(0);
  });

  // A mailbox reset while offline must not apply the old UID to another message.
  it('retains a failed operation and never STOREs after UIDVALIDITY changes', async () => {
    const h = await importanceHarness();
    h.state.connected = false;
    await h.queue.markImportant('INBOX', 1, true);
    h.server.bumpUidValidity('INBOX', 2);
    h.state.connected = true;
    expect((await h.queue.processQueue()).failed).toBe(1);
    expect(h.server.flagsOf('INBOX', 1)).not.toContain('Important');
    expect(h.storage.rows()).toHaveLength(1);
  });

  // Missing folder identity fails safely, and a transient network failure queues.
  it('requires synced mailbox identity and queues a transient STORE failure', async () => {
    const h = await importanceHarness();
    await expect(h.queue.markImportant('Ghost', 1, true)).rejects.toMatchObject({ code: 'UIDVALIDITY_UNKNOWN' });
    vi.spyOn(h.server, 'setImportance').mockRejectedValueOnce(connErr());
    expect(await h.queue.markImportant('INBOX', 1, true)).toBe('queued');
    expect(h.storage.statuses()).toEqual(['pending']);
    expect((await h.queue.getPendingUids('INBOX')).has(1)).toBe(true);
    await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).toContain('Important');
  });

  // AI-category Important uses the same native flag path as an explicit click.
  it('routes an Important category through canonical importance, preserving Promotions', async () => {
    const h = await importanceHarness();
    expect(await h.queue.applyCategoryLabels('INBOX', 1, { host: 'imap.sarv.com', mode: 'copy', categories: [{ slug: 'important', name: 'Important' }, { slug: 'promotions', name: 'Promotions' }] })).toBe('success');
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['Important', 'promotions']);
    expect(await h.queue.removeCategoryLabels('INBOX', 1, { host: 'imap.sarv.com', mode: 'copy', categories: [{ slug: 'important', name: 'Important' }] })).toBe('success');
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['promotions']);
  });
});


describe('category operations — UID identity safety', () => {
  // Every new category action needs the UID namespace the local row was synced under.
  it('rejects unknown/zero UIDVALIDITY before persisting or copying', async () => {
    const h = await makeHarness();
    const payload = { categories: [{ slug: 'finance', name: 'Finance' }], host: 'imap.gmail.com', mode: 'copy' as const };
    h.storage.folders.clear();
    await expect(h.queue.applyCategoryLabels('INBOX', 1, payload)).rejects.toMatchObject({ code: 'UIDVALIDITY_UNKNOWN' });
    h.storage.folders.set('INBOX', { id: 'f-INBOX', path: 'INBOX', uidValidity: 0 } as never);
    await expect(h.queue.removeCategoryLabels('INBOX', 1, payload)).rejects.toMatchObject({ code: 'UIDVALIDITY_UNKNOWN' });
    expect(h.server.callCount('copyMessages')).toBe(0);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Replay may not treat a recycled UID as the original mail, including legacy queue rows.
  it('dead-letters reset or legacy identity-less category operations without STORE/COPY', async () => {
    for (const legacy of [false, true]) {
      const h = await makeHarness({ maxRetries: 1 });
      h.state.connected = false;
      const payload = { categories: [{ slug: 'finance', name: 'Finance' }], host: 'imap.gmail.com', mode: 'copy' as const };
      if (legacy) {
        await h.storage.savePendingOperation({ type: 'applyCategoryLabel', folderPath: 'INBOX', uid: 1, data: payload, retryCount: 0 });
        await h.queue.loadFromStorage();
      } else {
        await h.queue.applyCategoryLabels('INBOX', 1, payload);
        h.server.bumpUidValidity('INBOX', 2);
      }
      h.state.connected = true;
      expect((await h.queue.processQueue()).failed).toBe(1);
      expect(h.storage.statuses()).toEqual(['failed']);
      expect(h.server.callCount('copyMessages')).toBe(0);
      expect(h.server.callCount('addFlags')).toBe(0);
    }
  });
});


describe('complete category selection — one durable intent', () => {
  const importanceHarness = async () => makeHarness({ server: await makeServer({ host: 'imap.sarv.com' }) });
  const finance = { slug: 'finance', name: 'Finance' };
  const promotions = { slug: 'promotions', name: 'Promotions' };
  const selection = (apply: Array<{ slug: string; name: string }>, remove: Array<{ slug: string; name: string }>) => ({ apply, remove, host: 'imap.sarv.com', mode: 'copy' as const });

  // A later offline correction replaces the ENTIRE previous selection, including opposite removals.
  it('coalesces and replays the full last selection after restart', async () => {
    const h = await importanceHarness(); h.state.connected = false;
    await h.queue.setCategorySelection('INBOX', 1, selection([finance], [promotions]));
    await h.queue.setCategorySelection('INBOX', 1, selection([promotions], [finance]));
    expect(h.storage.rows()).toHaveLength(1);
    expect(h.storage.rows()[0].type).toBe('setCategorySelection');
    h.queue.clear(); await h.queue.loadFromStorage(); h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['promotions']);
  });

  // Persist failure is before BOTH server mutations, with no destructive accepted half.
  it('performs no server category command when saving the full intent fails', async () => {
    const h = await importanceHarness();
    vi.spyOn(h.storage, 'savePendingOperation').mockRejectedValueOnce(new Error('disk full'));
    await expect(h.queue.setCategorySelection('INBOX', 1, selection([finance], [promotions]))).rejects.toThrow('disk full');
    expect(h.server.callCount('removeFlags')).toBe(0); expect(h.server.callCount('addFlags')).toBe(0);
  });

  // A lost connection between remove and add leaves one durable snapshot, protecting optimistic UI state.
  it('retries a transient partial selection idempotently without discarding intent', async () => {
    const h = await importanceHarness();
    h.server.setFlagsOnServer('INBOX', 1, ['promotions']);
    vi.spyOn(h.server, 'addFlags').mockRejectedValueOnce(connErr());
    expect(await h.queue.setCategorySelection('INBOX', 1, selection([finance], [promotions]))).toBe('queued');
    expect(h.storage.rows()).toHaveLength(1);
    expect((await h.queue.getPendingUids('INBOX')).has(1)).toBe(true);
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['finance']);
  });

  // Conflicting snapshots and reused UID namespaces must never reach the server.
  it('rejects conflicting intent and refuses replay after a mailbox reset', async () => {
    const h = await importanceHarness();
    await expect(h.queue.setCategorySelection('INBOX', 1, selection([finance], [finance]))).rejects.toMatchObject({ code: 'CATEGORY_SELECTION_INVALID' });
    h.state.connected = false; await h.queue.setCategorySelection('INBOX', 1, selection([finance], [promotions]));
    h.server.bumpUidValidity('INBOX', 2); h.state.connected = true;
    expect((await h.queue.processQueue()).failed).toBe(1);
    expect(h.server.callCount('removeFlags')).toBe(0); expect(h.server.callCount('addFlags')).toBe(0);
  });
});


describe('Gmail native selection and legacy mirror cleanup', () => {
  // Regression: app categories cannot clear or reassign ignored Gmail native tabs.
  it('mirrors remaining app categories while leaving ignored native labels unchanged', async () => {
    const server = await makeServer({ gmailLabels: true }); const h = await makeHarness({ server });
    const modify = vi.fn(async () => undefined);
    Object.assign(server, { canModifyGmailCategories: () => true, modifyGmailCategories: modify });
    const uid = server.addMessage('INBOX', { labels: ['\\CategoryUpdates'] });
    await server.selectFolder('INBOX');
    await h.queue.setCategorySelection('INBOX', uid, { apply: [{ slug: 'social', name: 'Social' }], remove: [{ slug: 'updates', name: 'Updates' }, { slug: 'forums', name: 'Forums' }], host: 'imap.gmail.com', mode: 'copy' });
    expect(modify).not.toHaveBeenCalled();
    const row = (await server.fetchFlagsOnly([uid]))[0];
    expect(row.labels).toEqual(['\\CategoryUpdates']);
    expect(server.messageCount('Sarv Inbox/Social')).toBe(1);
    expect(server.messageCount('INBOX')).toBe(4);
  });

  // Native tab removal alone must not leave a legacy Sarv Inbox mirror that reintroduces the category.
  it('routes native tab mutations through OAuth API and clears the old mirror on removal', async () => {
    const server = await makeServer({ gmailLabels: true }); const h = await makeHarness({ server });
    const modify = vi.fn(async () => undefined);
    Object.assign(server, { canModifyGmailCategories: () => true, modifyGmailCategories: modify });
    server.addFolder('Sarv Inbox/Promotions'); await server.selectFolder('INBOX');
    await server.copyMessages([1], 'Sarv Inbox/Promotions');
    const removeLabels = vi.spyOn(server, 'removeGmailLabels');
    expect(await h.queue.setCategorySelection('INBOX', 1, { apply: [{ slug: 'social', name: 'Social' }], remove: [{ slug: 'promotions', name: 'Promotions' }], host: 'imap.gmail.com', mode: 'copy' })).toBe('success');
    expect(modify).toHaveBeenCalledWith([1], [], ['promotions'], 1);
    expect(modify).toHaveBeenCalledTimes(1);
    expect(server.messageCount('Sarv Inbox/Social')).toBe(1);
    expect(removeLabels).toHaveBeenCalledWith([1], ['Sarv Inbox/Promotions']);
  });

  // Even a custom category's full snapshot can modify native tabs, so OAuth is required before persistence.
  it('rejects all Gmail manual selections with app passwords before saving', async () => {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }) });
    await expect(h.queue.setCategorySelection('INBOX', 1, { apply: [{ slug: 'finance', name: 'Finance' }], remove: [], host: 'imap.gmail.com', mode: 'copy' })).rejects.toMatchObject({ code: 'GMAIL_CATEGORY_OAUTH_REQUIRED' });
    expect(h.storage.rows()).toHaveLength(0);
  });
});


describe('category and importance legacy replay failure boundaries', () => {
  // Old or damaged queue rows without a UID namespace must dead-letter without any message mutation.
  it('rejects legacy importance and complete selections without mailbox identity', async () => {
    for (const type of ['setImportance', 'setCategorySelection']) {
      const h = await makeHarness({ maxRetries: 1 }); h.state.connected = false;
      await h.storage.savePendingOperation({ type, folderPath: 'INBOX', uid: 1, data: { important: true, apply: [], remove: [] }, retryCount: 0 });
      await h.queue.loadFromStorage(); h.state.connected = true;
      expect((await h.queue.processQueue()).failed).toBe(1);
      expect(h.storage.statuses()).toEqual(['failed']);
      expect(h.server.callCount('addFlags')).toBe(0);
    }
  });

  // Clients without native importance support must retain a visible failed action instead of inventing a folder.
  it('rejects unsupported importance in direct and category operation replay', async () => {
    for (const category of [false, true]) {
      const h = await makeHarness({ maxRetries: 1 }); h.state.connected = false;
      Object.assign(h.server, { setImportance: undefined });
      if (category) await h.queue.applyCategoryLabels('INBOX', 1, { host: 'imap.sarv.com', mode: 'copy', categories: [{ slug: 'important', name: 'Important' }] });
      else await h.queue.markImportant('INBOX', 1);
      h.state.connected = true; expect((await h.queue.processQueue()).failed).toBe(1);
      expect(h.server.callCount('copyMessages')).toBe(0);
    }
  });

  // Replay after credentials lose OAuth capability cannot retire a manual category selection as success.
  it('fails a queued Gmail complete selection if OAuth native capability was removed', async () => {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }), maxRetries: 1 });
    Object.assign(h.server, { canModifyGmailCategories: () => true }); h.state.connected = false;
    await h.queue.setCategorySelection('INBOX', 1, { apply: [], remove: [], host: 'imap.gmail.com', mode: 'copy' });
    Object.assign(h.server, { canModifyGmailCategories: () => false }); h.state.connected = true;
    expect((await h.queue.processQueue()).failed).toBe(1); expect(h.storage.statuses()).toEqual(['failed']);
  });

  // Older clients exposing Gmail labels alone may not claim native tab changes succeeded.
  it('retains native category operations when the client cannot call the Gmail API', async () => {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }), maxRetries: 1 });
    await expect(h.queue.applyCategoryLabels('INBOX', 1, { categories: [{ slug: 'promotions', name: 'Promotions' }], host: 'imap.gmail.com', mode: 'copy' })).rejects.toMatchObject({ code: 'GMAIL_CATEGORY_OAUTH_REQUIRED' });
    expect(h.storage.statuses()).toEqual(['failed']); expect(h.server.callCount('copyMessages')).toBe(0);
  });
});


describe('legacy mirrors cannot override later classification authority', () => {
  const important = { slug: 'important', name: 'Important' };
  const finance = { slug: 'finance', name: 'Finance' };
  const promotions = { slug: 'promotions', name: 'Promotions' };
  const payload = (categories: Array<{ slug: string; name: string }>) => ({ categories, host: 'imap.sarv.com', mode: 'copy' as const });
  async function setupAuthority() {
    const h = await makeHarness({ server: await makeServer({ host: 'imap.sarv.com' }) });
    const row = h.storage.addEmail({ id: 'mail', folderId: 'f-INBOX', uid: 1, messageId: '<mail>' });
    return { ...h, row };
  }

  // Regression: an explicit Gmail flag clear blocks stale AI without creating a manual category snapshot.
  it('protects an independent manual Gmail importance clear from an old AI add', async () => {
    const h = await setupAuthority(); h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([important]));
    h.row.gmailImportant = false; h.row.manualImportant = false;
    h.state.connected = true;
    await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).not.toContain('Important');
  });

  // Regression: a native Gmail Important flag survives a stale AI category cleanup.
  it('preserves native Gmail importance independently of category selection', async () => {
    const h = await setupAuthority();
    await h.queue.markImportant('INBOX', 1, true);
    h.row.gmailImportant = true; h.row.serverCategories = ['promotions'];
    await h.queue.removeCategoryLabels('INBOX', 1, payload([important]));
    expect(h.server.flagsOf('INBOX', 1)).toContain('Important');
  });

  // Regression: Gmail native false does not stop the app assigning an AI Important category.
  it('allows AI importance when the Gmail marker has no manual override', async () => {
    const h = await setupAuthority(); h.row.gmailImportant = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([important]));
    expect(h.server.flagsOf('INBOX', 1)).toContain('Important');
  });

  // Regression: a queued automatic mirror cannot relabel mail after it becomes Spam.
  it('drops stale automatic categories for newly protected Spam', async () => {
    const h = await setupAuthority(); h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([important, promotions]));
    h.row.tags = '|spam|'; h.state.connected = true;
    await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).not.toContain('Important');
    expect(h.server.flagsOf('INBOX', 1)).not.toContain('promotions');
  });

  // Regression: a localized linked Junk label protects a Gmail row whose primary mailbox is still INBOX.
  it('protects linked localized provider Spam even with an old ham verdict', async () => {
    const h = await setupAuthority(); h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([important]));
    h.storage.folders.set('Junk role', { id: 'junk', path: '[Gmail]/Correo no deseado', specialUse: '\\Junk' });
    h.row.tags = '|INBOX|[Gmail]/Correo no deseado|spam|'; h.row.spamUserVerdict = 'ham';
    h.state.connected = true; await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).not.toContain('Important');
  });

  // Regression: old ignored native metadata cannot block app mirrors before a cache repair runs.
  it('treats stale ignored Gmail categories as eligible for an app classification', async () => {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }) });
    h.storage.addEmail({ id: 'cached', folderId: 'f-INBOX', uid: 1, messageId: '<cached>', gmailImportant: false, serverCategories: ['social'] });
    await h.queue.applyCategoryLabels('INBOX', 1, { categories: [finance], host: 'imap.gmail.com', mode: 'copy' });
    expect(h.server.messageCount('Sarv Inbox/Finance')).toBe(1);
  });

  // Different queued types still refer to one classification; the newer manual flag wins.
  it('filters an older Important add after a newer online manual clear', async () => {
    const h = await setupAuthority(); h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([important]));
    h.state.connected = true; await h.queue.markImportant('INBOX', 1, false); h.row.manualCategories = [];
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).not.toContain('Important');
  });

  // A queued promotional mirror cannot restore a category the user replaced with Finance.
  it('keeps a newer complete manual Finance selection after the old Promotions row drains', async () => {
    const h = await setupAuthority(); h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([promotions]));
    h.state.connected = true;
    await h.queue.setCategorySelection('INBOX', 1, { apply: [finance], remove: [promotions], host: 'imap.sarv.com', mode: 'copy' });
    h.row.manualCategories = ['finance'];
    await h.queue.processQueue(); expect(h.server.flagsOf('INBOX', 1)).toEqual(['finance']);
  });

  // Re-arming an old failed AI row must apply the same current-authority guard as a normal drain.
  it('does not restore Important when an older failed AI write is explicitly retried', async () => {
    const h = await setupAuthority();
    vi.spyOn(h.server, 'setImportance').mockRejectedValueOnce(permErr());
    await expect(h.queue.applyCategoryLabels('INBOX', 1, payload([important]))).rejects.toThrow();
    const failedId = h.storage.rows()[0].id;
    await h.queue.markImportant('INBOX', 1, false); h.row.manualCategories = [];
    expect(await h.queue.retryFailedOne(failedId)).toBe(true);
    await h.queue.processQueue(); expect(h.server.flagsOf('INBOX', 1)).not.toContain('Important');
  });

  // Explicit backfill of the user's CURRENT selection remains useful and compatible.
  it('retains matching backfill and only applies compatible items within a mixed payload', async () => {
    for (const provider of [false, true]) {
      const h = await setupAuthority();
      if (provider) h.row.serverCategories = ['finance']; else h.row.manualCategories = ['finance'];
      await h.queue.applyCategoryLabels('INBOX', 1, payload([finance, promotions, important]));
      expect(h.server.flagsOf('INBOX', 1)).toEqual(['finance']);
      await h.queue.removeCategoryLabels('INBOX', 1, payload([finance, promotions]));
      expect(h.server.flagsOf('INBOX', 1)).toEqual(['finance']);
    }
  });

  // New manual snapshots must execute before their local projection is saved, even against an older provider state.
  it('overlays pending manual intents before local metadata exists and bypasses the manual inner writes', async () => {
    const h = await setupAuthority(); h.row.serverCategories = ['promotions']; h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([promotions, important]));
    await h.queue.setCategorySelection('INBOX', 1, { apply: [finance], remove: [promotions], host: 'imap.sarv.com', mode: 'copy' });
    await h.queue.markImportant('INBOX', 1, false);
    h.state.connected = true; await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['finance']);
  });

  // A failed manual action still owns its desired flag until retry/discard; an older automatic row cannot reverse it.
  it('also honors a newer failed manual intent awaiting retry', async () => {
    const h = await setupAuthority(); h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([important]));
    h.state.connected = true;
    const store = vi.spyOn(h.server, 'setImportance').mockRejectedValueOnce(permErr());
    await expect(h.queue.markImportant('INBOX', 1, false)).rejects.toThrow();
    await h.queue.processQueue();
    expect(store).toHaveBeenCalledTimes(1); expect(store).toHaveBeenCalledWith([1], false, 1);
    expect(h.storage.statuses()).toEqual(['failed']);
  });

  // A primary AI command already on the wire completes before the primary manual command, even with a flag pool configured.
  it('serializes a manual Important clear after an already-running legacy Important add', async () => {
    const server = await makeServer({ host: 'imap.sarv.com' });
    const acquire = vi.fn(async () => ({ client: server, release: vi.fn(), poison: vi.fn() }));
    const h = await makeHarness({ server, acquireConnection: acquire }); h.state.connected = false;
    await h.queue.applyCategoryLabels('INBOX', 1, payload([important])); h.state.connected = true;
    const original = server.setImportance.bind(server); let entered!: () => void; let release!: () => void;
    const onEnter = new Promise<void>((resolve) => { entered = resolve; }); const barrier = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(server, 'setImportance').mockImplementation(async (uids, on, validity) => { if (on) { entered(); await barrier; } await original(uids, on, validity); });
    const draining = h.queue.processQueue(); await onEnter;
    const manual = h.queue.markImportant('INBOX', 1, false); await Promise.resolve();
    expect(acquire).not.toHaveBeenCalled(); release(); await Promise.all([draining, manual]);
    expect(server.flagsOf('INBOX', 1)).not.toContain('Important');
  });

  // Multiple messages with one payload may have different authorities, so batching must split by filtered intent.
  it('keeps account and UID authority isolated while batching compatible snapshots', async () => {
    const h = await setupAuthority(); h.row.manualCategories = ['finance'];
    h.storage.addEmail({ id: 'second', folderId: 'f-INBOX', uid: 2, messageId: '<second>', manualCategories: ['promotions'] });
    h.storage.addEmail({ id: 'third', folderId: 'f-INBOX', uid: 3, messageId: '<third>', manualCategories: ['finance'] });
    h.state.connected = false;
    for (const uid of [1, 2, 3]) await h.queue.applyCategoryLabels('INBOX', uid, payload([finance, promotions]));
    h.state.connected = true; await h.queue.processQueue();
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['finance']); expect(h.server.flagsOf('INBOX', 2)).toEqual(['promotions']); expect(h.server.flagsOf('INBOX', 3)).toEqual(['finance']);
    const other = await setupAuthority();
    await other.queue.applyCategoryLabels('INBOX', 1, payload([promotions]));
    expect(other.server.flagsOf('INBOX', 1)).toEqual(['promotions']);
  });
});

describe('stale Gmail mirror cleanup authority and identity', () => {
  async function fixture() {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }) });
    const row = h.storage.addEmail({ id: 'gmail', folderId: 'f-INBOX', uid: 1, messageId: '<gmail>' });
    h.server.addFolder('Sarv Inbox/Finance'); await h.server.selectFolder('INBOX'); await h.server.copyMessages([1], 'Sarv Inbox/Finance');
    const remove = vi.spyOn(h.server, 'removeGmailLabels');
    return { ...h, row, remove };
  }

  // The stale cleanup was computed before the user selected Finance; it may no longer strip that mirror.
  it('preserves a mirror in the newer selection while retaining explicit ordinary-label removal', async () => {
    const h = await fixture(); h.state.connected = false;
    await h.queue.removeGmailLabels('INBOX', 1, ['Sarv Inbox/Finance', 'ordinary-user-label']);
    h.row.manualCategories = ['finance']; h.state.connected = true; await h.queue.processQueue();
    expect(h.remove).toHaveBeenCalledWith([1], ['ordinary-user-label']);
  });

  // Removing an unselected app mirror remains compatible with the current user/provider assignment.
  it('permits stale unselected mirror cleanup and skips all automatic writes when discovery is unknown', async () => {
    const h = await fixture(); h.row.manualCategories = [];
    await h.queue.removeGmailLabels('INBOX', 1, ['Sarv Inbox/Finance']);
    expect(h.remove).toHaveBeenCalledWith([1], ['Sarv Inbox/Finance']); h.remove.mockClear();
    h.row.gmailCategoriesPending = true;
    await h.queue.removeGmailLabels('INBOX', 1, ['Sarv Inbox/Finance']);
    await h.queue.applyCategoryLabels('INBOX', 1, { categories: [{ slug: 'finance', name: 'Finance' }], host: 'imap.gmail.com', mode: 'copy' });
    expect(h.remove).not.toHaveBeenCalled();
  });

  // A cleanup's UID cannot be reused after mailbox reset, including an old identity-less cleanup row.
  it('rejects reset, missing and stale stored identities before label cleanup', async () => {
    for (const phase of ['reset', 'legacy', 'stored']) {
      const h = await fixture(); h.state.connected = false;
      if (phase === 'legacy') {
        await h.storage.savePendingOperation({ type: 'removeGmailLabels', folderPath: 'INBOX', uid: 1, data: { labels: ['Sarv Inbox/Finance'] }, retryCount: 0 }); await h.queue.loadFromStorage();
      } else await h.queue.removeGmailLabels('INBOX', 1, ['Sarv Inbox/Finance']);
      if (phase === 'reset') h.server.bumpUidValidity('INBOX', 2);
      if (phase === 'stored') h.storage.folders.set('INBOX', { id: 'f-INBOX', path: 'INBOX', uidValidity: 2 } as never);
      h.state.connected = true; expect((await h.queue.processQueue()).failed).toBe(1); expect(h.remove).not.toHaveBeenCalled();
    }
  });
});


// Native Important must not protect an obsolete app-created Important mirror from cleanup.
it('cleans a legacy Important mirror without clearing Gmail native Important', async () => {
  const h = await makeHarness({ server: await makeServer({ gmailLabels: true }) });
  h.storage.addEmail({ id: 'gmail-important', folderId: 'f-INBOX', uid: 1, messageId: '<gmail-important>', manualCategories: ['important'] });
  h.server.addFolder('Sarv Inbox/Important'); await h.server.selectFolder('INBOX');
  await h.server.copyMessages([1], 'Sarv Inbox/Important'); await h.server.setImportance([1], true, 1);
  await h.queue.removeGmailLabels('INBOX', 1, ['Sarv Inbox/Important']);
  const labels = (await h.server.fetchFlagsOnly([1]))[0].labels;
  expect(labels).toContain('Important'); expect(labels).not.toContain('Sarv Inbox/Important');
});


describe('native Gmail assignments retire obsolete app mirrors', () => {
  // Native CATEGORY_* state must be editable in Gmail without an old app mirror restoring it.
  it('removes a selected native-category app mirror while preserving custom category mirrors', async () => {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }) });
    h.storage.addEmail({ id: 'native', folderId: 'f-INBOX', uid: 1, messageId: '<native>', manualCategories: ['promotions', 'finance'] });
    const remove = vi.spyOn(h.server, 'removeGmailLabels');
    await h.queue.removeGmailLabels('INBOX', 1, ['Sarv Inbox/Promotions', 'Sarv Inbox/Finance']);
    expect(remove).toHaveBeenCalledWith([1], ['Sarv Inbox/Promotions']);
  });

  // After native APPLY, cleanup must remove only Sarv Inbox mirrors, never bare/backslash native labels.
  it('cleans native app mirrors after API apply without undoing native labels or touching other UIDs', async () => {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }) });
    const modify = vi.fn(async () => undefined); Object.assign(h.server, { canModifyGmailCategories: () => true, modifyGmailCategories: modify });
    vi.spyOn(h.server, 'fetchFlagsOnly').mockResolvedValue([
      { uid: 1, flags: [], labels: ['Sarv Inbox/Promotions', 'Promotions', '\\Promotions', 'Sarv Inbox/Finance'] },
      { uid: 2, flags: [], labels: ['Sarv Inbox/Promotions'] },
    ]);
    const remove = vi.spyOn(h.server, 'removeGmailLabels');
    await h.queue.applyCategoryLabels('INBOX', 1, { categories: [{ slug: 'promotions', name: 'Promotions' }], host: 'imap.gmail.com', mode: 'copy' });
    expect(modify).toHaveBeenCalledWith([1], ['promotions'], [], 1);
    expect(remove).toHaveBeenCalledOnce(); expect(remove).toHaveBeenCalledWith([1], ['Sarv Inbox/Promotions']);
  });

  // Lost or recycled UIDs must never receive legacy mirror cleanup after a native API request.
  it('fails safely on missing identities or UID reset during native mirror cleanup', async () => {
    for (const phase of ['missing', 'reset', 'unsupported']) {
      const h = await makeHarness({ server: await makeServer({ gmailLabels: true }) });
      Object.assign(h.server, { canModifyGmailCategories: () => true, modifyGmailCategories: vi.fn(async () => undefined) });
      vi.spyOn(h.server, 'fetchFlagsOnly').mockImplementation(async () => {
        if (phase === 'reset') h.server.bumpUidValidity('INBOX', 2);
        return phase === 'missing' ? [] : [{ uid: 1, flags: [], labels: ['Sarv Inbox/Promotions'] }];
      });
      if (phase === 'unsupported') Object.assign(h.server, { removeGmailLabels: undefined });
      await expect(h.queue.applyCategoryLabels('INBOX', 1, { categories: [{ slug: 'promotions', name: 'Promotions' }], host: 'imap.gmail.com', mode: 'copy' })).rejects.toMatchObject({ code: phase === 'missing' ? 'MESSAGE_NOT_FOUND' : phase === 'reset' ? 'UIDVALIDITY_MISMATCH' : 'GMAIL_LABELS_NOT_SUPPORTED' });
    }
  });
});


// Breaks: with "Show categories on my mail server" off, a category picked by hand makes folders there and a second copy of the message.
it('a category picked by hand leaves no folder on the server when none is wanted', async () => {
  const h = await makeHarness();
  const pick = (uid: number, mode: 'copy' | 'none') => h.queue.setCategorySelection('INBOX', uid, { apply: [{ slug: 'finance', name: 'Finance' }], remove: [], host: '', mode });
  expect(await pick(1, 'none')).toBe('success');
  expect(h.server.callCount('createMailbox') + h.server.callCount('copyMessages')).toBe(0);
  expect(await pick(2, 'copy')).toBe('success');
  expect(h.server.messageCount('Sarv Inbox/Finance')).toBe(1);
});

// Seen in a released app: the same message was asked for every 30 seconds for more
// than five hours, and dead-lettered every time.
describe('a category mirror of a message the server no longer has', () => {
  const label = (uid: number) => ['INBOX', uid, { categories: [{ slug: 'finance', name: 'Finance' }], host: '', mode: 'copy' as const }] as const;
  const gmail = async () => {
    const h = await makeHarness({ server: await makeServer({ gmailLabels: true }), maxRetries: 2 });
    return { ...h, fetch: vi.spyOn(h.server, 'fetchFlagsOnly'), rows: async () => [...await h.storage.getPendingOperations(), ...await h.storage.getFailedOperations()] };
  };

  // Breaks: the Outbox offers to repeat an action that can never work, and each new try asks the server again.
  it('is over at once: nothing in the Outbox, and the server is not asked again', async () => {
    const h = await gmail();
    await expect(h.queue.applyCategoryLabels(...label(99))).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(await h.rows()).toEqual([]);
    const asked = h.fetch.mock.calls.length;
    h.state.connected = false;
    await expect(h.queue.applyCategoryLabels(...label(99))).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(await h.rows()).toEqual([]);
    expect(h.fetch).toHaveBeenCalledTimes(asked);
    // The number names another message once the folder was numbered anew.
    h.storage.folders.get('INBOX')!.uidValidity = 2;
    expect(await h.queue.applyCategoryLabels(...label(99))).toBe('queued');
  });

  // Breaks: one message deleted on the phone takes the labels of all others waiting with it.
  it('does not take the others of its batch with it, and the next ask for it is refused', async () => {
    const h = await gmail();
    const copied = vi.spyOn(h.server, 'copyMessages');
    h.state.syncing = true;
    for (const uid of [1, 99, 2]) expect(await h.queue.applyCategoryLabels(...label(uid))).toBe('queued');
    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 1 });
    expect(copied.mock.calls).toEqual([[[1], 'Sarv Inbox/Finance'], [[2], 'Sarv Inbox/Finance']]);
    expect(await h.rows()).toEqual([]);
    await expect(h.queue.applyCategoryLabels(...label(99))).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  });

  // Breaks: a row that could not be set back for a moment is run without its claim, or stops the whole drain.
  it('leaves what it could not set back for the next start', async () => {
    const h = await gmail();
    h.state.syncing = true;
    for (const uid of [1, 99]) await h.queue.applyCategoryLabels(...label(uid));
    failFirst(h.storage, 'updatePendingOperationStatus', new Error('database is locked'), 2);
    await expect(h.queue.processQueue()).resolves.toBeDefined();
  });

  // Breaks: the user's own choice for such a message vanishes without a word.
  it('keeps a category the user picked by hand in the Outbox', async () => {
    const h = await gmail();
    Object.assign(h.server, { canModifyGmailCategories: () => true });
    await expect(h.queue.setCategorySelection('INBOX', 99, { apply: [{ slug: 'finance', name: 'Finance' }], remove: [], host: '', mode: 'copy' }))
      .rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect((await h.storage.getFailedOperations()).map((op) => op.type)).toEqual(['setCategorySelection']);
  });
});


// ══════════════════════════════════════════════════════════════════════════
// UID space (UIDVALIDITY) safety
// ══════════════════════════════════════════════════════════════════════════
//
// A queued operation names its messages by UID, and a UID names a message only
// under its folder's UIDVALIDITY. When a server resets a folder, the same
// numbers go to OTHER messages — and the queue replays right after connect,
// before the folder sync notices. Each scenario below is built so the old UID
// lands on a DIFFERENT message in the new space: message `a` is expunged, then
// the space is re-issued, so `b` moves from UID 2 to 1 and `c` from 3 to 2.
// Replaying "UID 2" blindly would hit `c` instead of `b`.

const A = '<a@uidv.test>';
const B = '<b@uidv.test>';
const C = '<c@uidv.test>';

/** INBOX = a(1) b(2) c(3) under UIDVALIDITY 1, plus the special folders. */
async function makeResetServer(options: FakeImapServerOptions = {}) {
  const server = new FakeImapServer(options);
  await server.connect();
  server.addFolder('INBOX', { uidValidity: 1 });
  server.addFolder('Trash', { specialUse: '\\Trash', uidValidity: 1 });
  server.addFolder('Archive', { specialUse: '\\Archive', uidValidity: 1 });
  server.addMessage('INBOX', { messageId: A });
  server.addMessage('INBOX', { messageId: B });
  server.addMessage('INBOX', { messageId: C });
  server.addMessages('Trash', 4); // a moved message gets a DIFFERENT dest UID
  return server;
}

/** The server rebuilt INBOX: `a` gone, b → UID 1, c → UID 2. */
function resetInbox(server: FakeImapServer, validity = 2): void {
  server.expungeOnServer('INBOX', 1);
  server.bumpUidValidity('INBOX', validity);
}

/** The server's UID for a Message-ID in a folder (test-side lookup). */
async function uidOf(server: FakeImapServer, path: string, messageId: string): Promise<number | undefined> {
  await server.selectFolder(path);
  const map = await server.fetchMessageIdToUidMap(path);
  return map.get(messageId.replace(/[<>]/g, '').toLowerCase());
}

/** A harness whose local rows mirror INBOX in UID space 1 (rows a/b/c). */
async function makeResetHarness(options: FakeImapServerOptions = {}) {
  const h = await makeHarness({ server: await makeResetServer(options) });
  h.storage.addEmail({ id: 'a', folderId: 'f-INBOX', uid: 1, messageId: A, createdAt: 0 });
  h.storage.addEmail({ id: 'b', folderId: 'f-INBOX', uid: 2, messageId: B, createdAt: 0 });
  h.storage.addEmail({ id: 'c', folderId: 'f-INBOX', uid: 3, messageId: C, createdAt: 0 });
  return h;
}

describe('OperationQueue — UID space: queued operations across a UIDVALIDITY change', () => {
  // Regression: an offline mark-read replayed by bare UID after the server
  // reset flagged a DIFFERENT message (c) and left the intended one (b) unread.
  it('a queued mark-read lands on the message it was queued for, found by Message-ID', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    expect(await h.queue.markAsRead('INBOX', 2)).toBe('queued');
    expect(h.storage.rows()[0].uidValidity).toBe(1); // the space is recorded with the row

    resetInbox(h.server);
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });

    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', C))!)).toEqual([]); // never touched
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Regression (data loss): a queued permanent delete replayed by bare UID
  // expunged a different message after the reset.
  it('a queued delete expunges the intended message only', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.delete('INBOX', 2);

    resetInbox(h.server);
    h.state.connected = true;
    await h.queue.processQueue();

    expect(await uidOf(h.server, 'INBOX', B)).toBeUndefined(); // b deleted
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);           // c survived
  });

  // Regression: a queued move-to-Trash replayed by bare UID trashed another
  // message; with the row id it carries it must move the right one and write
  // the destination UID back onto the right row.
  it('a queued move that carries its row ids moves the intended message and remaps that row', async () => {
    const h = await makeResetHarness();
    h.storage.addFolder('Trash');
    const row = h.storage.emails.find((e) => e.id === 'b')!;
    row.folderId = 'f-Trash'; row.uid = null; // the IPC moves the row first, uid cleared
    h.state.connected = false;
    await h.queue.bulkMoveToTrash('INBOX', [2], ['b']);

    resetInbox(h.server);
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });

    expect(await uidOf(h.server, 'INBOX', B)).toBeUndefined();
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);           // c stayed in INBOX
    const trashUid = await uidOf(h.server, 'Trash', B);
    expect(trashUid).toBeDefined();
    expect(row.uid).toBe(trashUid);                              // b's row, b's new UID
    expect(h.storage.emails.find((e) => e.id === 'c')!.uid).toBe(3); // c's row untouched
  });

  // A caller that re-files the row (clearing its uid) and does NOT pass its id
  // leaves nothing to search for. Safe outcome: nothing moves, the row is
  // dropped with a log line, and the next sync shows the message where the
  // server has it. (Every caller in the app passes the id; this is the net.)
  it('a queued archive with no way to identify its message is dropped, never sent by bare UID', async () => {
    const h = await makeResetHarness();
    const row = h.storage.emails.find((e) => e.id === 'b')!;
    row.folderId = 'f-Archive'; row.uid = null; // re-filed locally: the storage clears the uid
    h.state.connected = false;
    await h.queue.bulkArchive('INBOX', [2]);

    resetInbox(h.server);
    h.state.connected = true;
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
      expect(logs.containing('UIDVALIDITY changed (1 -> 2)')).toHaveLength(1);
      expect(logs.containing('0 of 1 message(s) found again by Message-ID, 1 dropped')).toHaveLength(1);
    } finally {
      logs.stop();
    }
    expect(h.server.callCount('moveMessages')).toBe(0);
    expect(h.server.uidsIn('Archive')).toEqual([]);
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);
    expect(h.storage.rows()).toHaveLength(0); // dropped, not left to retry forever
  });

  // Once the folder has been re-keyed locally, the local row at the old number
  // belongs to the NEW space (here: c). The Message-ID recorded at queue time
  // still finds b; the re-keyed rows are never consulted.
  it('after the local re-key, the recorded Message-ID still finds the message; the re-keyed rows are not trusted', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    expect(h.storage.rows()[0].messageId).toBe(B); // recorded from the row at queue time

    resetInbox(h.server);
    // The folder sync ran first: stored space 2, rows re-keyed (c now holds UID 2).
    (h.storage.folders.get('INBOX') as unknown as { uidValidity: number }).uidValidity = 2;
    h.storage.emails.splice(0, h.storage.emails.length,
      { id: 'b2', folderId: 'f-INBOX', uid: 1, messageId: B, createdAt: 0 },
      { id: 'c2', folderId: 'f-INBOX', uid: 2, messageId: C, createdAt: 0 });
    h.state.connected = true;
    await h.queue.processQueue();

    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Seen']); // b
    expect(h.server.flagsOf('INBOX', 2)).toEqual([]);         // c NOT flagged
    expect(h.storage.rows()).toHaveLength(0);
  });

  // The same, for an op with no recorded Message-ID (its row had none): the
  // re-keyed row at the old number must be refused, never trusted.
  it('after the local re-key, an op with nothing recorded is not resolved through the re-keyed rows', async () => {
    const h = await makeResetHarness();
    h.storage.emails.find((e) => e.id === 'b')!.messageId = null;
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    expect(h.storage.rows()[0].messageId).toBeNull();

    resetInbox(h.server);
    (h.storage.folders.get('INBOX') as unknown as { uidValidity: number }).uidValidity = 2;
    h.storage.emails.splice(0, h.storage.emails.length,
      { id: 'b2', folderId: 'f-INBOX', uid: 1, messageId: B, createdAt: 0 },
      { id: 'c2', folderId: 'f-INBOX', uid: 2, messageId: C, createdAt: 0 });
    h.state.connected = true;
    await h.queue.processQueue();

    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
    expect(h.server.flagsOf('INBOX', 2)).toEqual([]); // c NOT flagged
    expect(h.storage.rows()).toHaveLength(0);
  });

  // SEARCH HEADER is a substring match. A hit whose envelope carries another
  // Message-ID (here one containing ours) must not be acted on.
  it('a search hit whose Message-ID only CONTAINS the wanted one is not acted on', async () => {
    const server = new FakeImapServer();
    await server.connect();
    server.addFolder('INBOX', { uidValidity: 1 });
    server.addMessage('INBOX', { messageId: '<x-b@uidv.test>' });
    const h = await makeHarness({ server });
    h.storage.addEmail({ id: 'b', folderId: 'f-INBOX', uid: 7, messageId: '<b@uidv.test>', createdAt: 0 });
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 7);
    server.bumpUidValidity('INBOX', 2);
    h.state.connected = true;
    await h.queue.processQueue();

    expect(server.flagsOf('INBOX', 1)).toEqual([]);
    // Looked for, found nowhere: the message itself is gone from the server.
    expect(server.callCount('search')).toBeGreaterThan(0);
    expect(h.storage.emails).toEqual([]);
  });

  it('two messages carrying the same Message-ID are ambiguous: neither is touched', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    resetInbox(h.server);
    h.server.addMessage('INBOX', { messageId: B }); // a duplicate copy
    h.state.connected = true;
    await h.queue.processQueue();

    for (const uid of h.server.uidsIn('INBOX')) expect(h.server.flagsOf('INBOX', uid)).toEqual([]);
  });

  // The common case must cost nothing extra: same space → no SEARCH, no FETCH.
  it('when the UID space is unchanged the UIDs are used as they are (no lookup)', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    h.state.connected = true;
    await h.queue.processQueue();

    expect(h.server.flagsOf('INBOX', 2)).toEqual(['\\Seen']);
    expect(h.server.callCount('search')).toBe(0);
    expect(h.server.callCount('fetchMessagesByUID')).toBe(0);
  });

  // An immediate (online) action whose folder the server reset since the last
  // sync is checked the same way as a replay.
  it('an immediate action is checked too: online mark-read after an unseen reset', async () => {
    const h = await makeResetHarness();
    resetInbox(h.server);
    expect(await h.queue.markAsRead('INBOX', 2)).toBe('success');
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', C))!)).toEqual([]);
  });

  it('a pooled (leased) flag op is checked on its own connection', async () => {
    const h = await makeResetHarness();
    resetInbox(h.server);
    const pooled = { client: h.server, release: vi.fn(), poison: vi.fn() };
    const q = new OperationQueue();
    q.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => true, acquireConnection: async () => pooled });

    expect(await q.markAsRead('INBOX', 2)).toBe('success');
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', C))!)).toEqual([]);
    expect(pooled.release).toHaveBeenCalledOnce();
  });

  // Transient vs permanent: a connection blip while looking the message up must
  // re-queue the op (no retry burned, nothing dropped), not lose it.
  it('a connection error during the lookup re-queues the op; the next drain applies it once', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    resetInbox(h.server);
    h.state.connected = true;
    failFirst(h.server, 'search', connErr(), 1);

    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 });
    expect(h.storage.rows()[0]).toMatchObject({ status: 'pending', retryCount: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', C))!)).toEqual([]);
  });

  it('a permanent lookup failure takes the retry ladder and dead-letters, still touching nothing', async () => {
    const h = await makeHarness({ server: await makeResetServer(), maxRetries: 2 });
    h.storage.addEmail({ id: 'b', folderId: 'f-INBOX', uid: 2, messageId: B, createdAt: 0 });
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    resetInbox(h.server);
    h.state.connected = true;
    failFirst(h.server, 'search', permErr('NO SEARCH not allowed'));

    await h.queue.processQueue();
    await h.queue.processQueue();
    expect(h.storage.rows()[0].status).toBe('failed');
    for (const uid of h.server.uidsIn('INBOX')) expect(h.server.flagsOf('INBOX', uid)).toEqual([]);
  });

  // Partial run: one op of a batch can be identified, the other cannot.
  it('a batch applies what it can identify and drops only the rest', async () => {
    const h = await makeResetHarness();
    h.storage.emails.find((e) => e.id === 'c')!.messageId = null; // nothing to identify c by
    h.state.connected = false;
    await h.queue.bulkMarkAsRead('INBOX', [2, 3]);
    resetInbox(h.server);
    h.state.connected = true;
    await h.queue.processQueue();

    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', C))!)).toEqual([]);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Crash mid-replay: the row was claimed ('executing') when the app died. The
  // restart resets it, re-checks the UID space and applies it ONCE; a second
  // drain is a no-op.
  it('a crash mid-replay resumes after restart, checked, exactly once', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.delete('INBOX', 2);
    h.storage.rows()[0].status = 'executing'; // claimed, then the process died
    resetInbox(h.server);

    const restarted = new OperationQueue();
    restarted.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => false });
    await restarted.loadFromStorage();
    expect(h.storage.rows()[0].status).toBe('pending');
    expect(await restarted.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(await restarted.processQueue()).toEqual({ success: 0, failed: 0 });

    expect(await uidOf(h.server, 'INBOX', B)).toBeUndefined();
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);
  });

  // Lost ACK: the server applied the delete but the row survived (cleanup
  // failed). The re-run after the reset finds no such message and must not
  // pick another one.
  it('an idempotent re-run of an already-applied delete touches nothing else', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.delete('INBOX', 2);
    h.state.connected = true;
    failFirst(h.storage, 'deletePendingOperationsBatch', new Error('database is locked'), 1);
    await h.queue.processQueue();          // b expunged under space 1, row retained
    expect(h.storage.rows()).toHaveLength(1);
    resetInbox(h.server);                    // a gone too; c → UID 1

    const restarted = new OperationQueue();
    restarted.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => false });
    await restarted.loadFromStorage();
    await restarted.processQueue();

    expect(await uidOf(h.server, 'INBOX', C)).toBe(1); // still there
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Multi-account: each queue checks against its OWN account's store and server.
  it('a reset on one account does not change how another account replays', async () => {
    const one = await makeResetHarness();
    const two = await makeResetHarness();
    one.state.connected = false; two.state.connected = false;
    await one.queue.markAsRead('INBOX', 2);
    await two.queue.markAsRead('INBOX', 2);
    resetInbox(one.server);                // only account one's server reset
    one.state.connected = true; two.state.connected = true;
    await one.queue.processQueue();
    await two.queue.processQueue();

    expect(one.server.flagsOf('INBOX', (await uidOf(one.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(two.server.flagsOf('INBOX', 2)).toEqual(['\\Seen']); // B at its unchanged UID
    expect(two.server.callCount('search')).toBe(0);
  });

  // An unreadable store at queue time must neither refuse the action nor pass
  // for "nothing to check": the op is matched by Message-ID before it runs.
  it('an unreadable folder record at queue time is matched by Message-ID before anything runs', async () => {
    const h = await makeResetHarness();
    const real = h.storage.getFolderByPath.bind(h.storage);
    let failures = 1;
    (h.storage as any).getFolderByPath = async (path: string) => {
      if (failures-- > 0) throw new Error('database is locked');
      return real(path);
    };
    h.state.connected = false;
    expect(await h.queue.markAsRead('INBOX', 2)).toBe('queued');
    expect(h.storage.rows()[0].uidValidity).toBeNull();
    resetInbox(h.server);
    h.state.connected = true;
    await h.queue.processQueue();

    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', C))!)).toEqual([]);
  });

  // Never log mail text: the lookup line carries counts and UIDVALIDITYs only.
  it('the lookup never writes a Message-ID to the log', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    resetInbox(h.server);
    h.state.connected = true;
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await h.queue.processQueue();
      expect(logs.lines.length).toBeGreaterThan(0);
      expect(logs.containing('uidv.test')).toEqual([]);
    } finally {
      logs.stop();
    }
  });
});

describe('OperationQueue — the messages an action is still on its way for', () => {
  // Breaks: an archive made this second, or one from the last run, is not seen, and the re-sync undoes it.
  it('counts the queue in memory and the stored rows, for one folder or all', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    h.storage.addEmail({ id: 'b', folderId: 'f-INBOX', uid: 2, messageId: '<b@x>' });
    await h.queue.archive('INBOX', 2, 'b');
    const stored = vi.fn(async (path?: string) => (path === 'Work' ? [] : ['<stored@x>']));
    (h.storage as unknown as Record<string, unknown>).getPendingOperationMessageIds = stored;

    expect([...await h.queue.getPendingMessageIds('INBOX')].sort()).toEqual(['<b@x>', '<stored@x>']);
    expect([...await h.queue.getPendingMessageIds()].sort()).toEqual(['<b@x>', '<stored@x>']);
    expect([...await h.queue.getPendingMessageIds('Work')]).toEqual([]);
  });

  // Breaks: a store that cannot be read counts as "nothing waits", and rows are removed on that word.
  it('refuses to answer for the whole account when the stored actions cannot be read', async () => {
    const h = await makeHarness();
    (h.storage as unknown as Record<string, unknown>).getPendingOperationMessageIds = async () => { throw new Error('database is locked'); };
    await expect(h.queue.getPendingMessageIds()).rejects.toThrow();
    expect([...await h.queue.getPendingMessageIds('INBOX')]).toEqual([]); // one folder: a pass that only skips
  });
});

describe('OperationQueue — UID space: moves carry the row they are for', () => {
  // Every UI path re-files the local row BEFORE queuing the server move, and
  // the storage clears the row's uid when its folder changes. The row's id is
  // then the only way to know which message the move is for; the queue turns
  // it into the Message-ID it records, so after a reset the move finds the
  // message again instead of being dropped (or, before the fix, moving
  // whatever the old number names).
  const refile = (h: Harness, id: string, folderId: string) => {
    const row = h.storage.emails.find((e) => e.id === id)!;
    row.folderId = folderId; row.uid = null;
  };

  const cases: Array<{ name: string; dest: string; queue: (h: Harness) => Promise<unknown> }> = [
    { name: 'archive', dest: 'Archive', queue: (h) => h.queue.archive('INBOX', 2, 'b') },
    { name: 'bulk archive', dest: 'Archive', queue: (h) => h.queue.bulkArchive('INBOX', [2], ['b']) },
    { name: 'spam', dest: 'Junk', queue: (h) => h.queue.moveToSpam('INBOX', 2, 'b') },
    { name: 'bulk spam', dest: 'Junk', queue: (h) => h.queue.bulkMoveToSpam('INBOX', [2], ['b']) },
    { name: 'trash', dest: 'Trash', queue: (h) => h.queue.moveToTrash('INBOX', 2, 'b') },
    { name: 'move to a folder', dest: 'Work', queue: (h) => h.queue.move('INBOX', 2, 'Work', 'b') },
    { name: 'bulk move (not spam)', dest: 'Work', queue: (h) => h.queue.bulkMove('INBOX', [2], 'Work', ['b']) },
  ];

  it.each(cases)('a $name queued offline lands on the right message after a reset', async ({ dest, queue }) => {
    const h = await makeResetHarness();
    h.server.addFolder('Junk', { specialUse: '\\Junk', uidValidity: 1 });
    h.server.addFolder('Work', { uidValidity: 1 });
    h.storage.addFolder(dest);
    refile(h, 'b', `f-${dest}`);
    h.state.connected = false;
    await queue(h);
    expect(h.storage.rows()[0].messageId).toBe(B);

    resetInbox(h.server);
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });

    expect(await uidOf(h.server, 'INBOX', B)).toBeUndefined();
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);           // c stayed
    const destUid = await uidOf(h.server, dest, B);
    expect(destUid).toBeDefined();
    expect(h.storage.emails.find((e) => e.id === 'b')!.uid).toBe(destUid); // written back onto b
    expect(h.storage.emails.find((e) => e.id === 'c')!.uid).toBe(3);       // c's row untouched
  });

  it('a copy queued offline copies the right message after a reset', async () => {
    const h = await makeResetHarness();
    h.server.addFolder('Work', { uidValidity: 1 });
    h.state.connected = false;
    await h.queue.copy('INBOX', 2, 'Work', 'b');
    resetInbox(h.server);
    h.state.connected = true;
    await h.queue.processQueue();
    expect(await uidOf(h.server, 'Work', B)).toBeDefined();
    expect(await uidOf(h.server, 'Work', C)).toBeUndefined();
  });

  // A discarded draft: its local row is gone before the delete is queued, so
  // the handler passes the Message-ID itself.
  it('a delete queued with its Message-ID (row already gone) expunges the right message after a reset', async () => {
    const h = await makeResetHarness();
    h.storage.emails.splice(h.storage.emails.findIndex((e) => e.id === 'b'), 1);
    h.state.connected = false;
    await h.queue.delete('INBOX', 2, B);
    resetInbox(h.server);
    h.state.connected = true;
    await h.queue.processQueue();
    expect(await uidOf(h.server, 'INBOX', B)).toBeUndefined();
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);
  });

  // A row id names the message; the queue must never swap it for whatever row
  // holds the number (the caller's uid can come from a live search).
  it('a named row wins over the row that holds the number locally', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.move('INBOX', 3, 'Trash', 'b'); // uid 3 is c's locally, but b is meant
    expect(h.storage.rows()[0].messageId).toBe(B);
  });

  // Rows still in place need no id from the caller: the queue reads theirs.
  it('records the Message-ID of a row still at its UID, without the caller naming it', async () => {
    const h = await makeResetHarness();
    h.state.connected = false;
    await h.queue.bulkMarkAsRead('INBOX', [1, 3]);
    expect(h.storage.rows().map((r) => r.messageId)).toEqual([A, C]);
  });

  // Recording identity must not cost the batching: single archives queued
  // offline still go out as ONE command.
  it('single moves carrying ids still replay as one batched command', async () => {
    const h = await makeResetHarness();
    h.storage.addFolder('Archive');
    refile(h, 'a', 'f-Archive'); refile(h, 'b', 'f-Archive');
    h.state.connected = false;
    await h.queue.archive('INBOX', 1, 'a');
    await h.queue.archive('INBOX', 2, 'b');
    h.state.connected = true;
    await h.queue.processQueue();
    expect(h.server.callCount('moveMessages')).toBe(1);
    expect(h.server.uidsIn('INBOX')).toEqual([3]);
  });

  // An unreadable store while recording must not refuse the user's action.
  it('a failed identity read still queues the action (with nothing recorded)', async () => {
    const h = await makeResetHarness();
    (h.storage as any).getRowIdentities = async () => { throw new Error('database is locked'); };
    h.state.connected = false;
    expect(await h.queue.archive('INBOX', 2, 'b')).toBe('queued');
    expect(h.storage.rows()[0].messageId).toBeNull();
  });
});

describe('OperationQueue — UID space: operations queued before the space was recorded', () => {
  /** A row as v1.5.2 wrote it: no uid_validity, a created_at, reloaded on restart. */
  async function legacyQueue(h: Harness, type: string, uid: number, queuedAt: number, data: unknown = null, folderPath = 'INBOX') {
    return (await legacyQueueAll(h, [{ type, folderPath, uid, data }], queuedAt)).q;
  }

  /** Several such rows, then a restart that loads them (as the first 1.5.3 launch). */
  async function legacyQueueAll(h: Harness, ops: Array<{ type: string; folderPath: string; uid: number; data?: unknown }>, queuedAt: number) {
    for (const op of ops) {
      const id = await h.storage.savePendingOperation({ ...op, data: op.data ?? null, retryCount: 0 });
      h.storage.ops.get(id)!.createdAt = queuedAt;
    }
    const q = new OperationQueue();
    q.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => false });
    await q.loadFromStorage();
    return { q };
  }

  /** The folder sync's re-key: the stored space becomes the server's, stamped `at`. */
  function rekey(h: Harness, path: string, uidValidity: number, at: number) {
    Object.assign(h.storage.folders.get(path)!, { uidValidity, rekeyedAt: at });
  }

  // Regression: an offline action queued by the previous version, replayed after
  // a reset, must still reach the message it was queued for.
  it('is re-resolved by Message-ID through the local row it was queued against', async () => {
    const h = await makeResetHarness();
    const q = await legacyQueue(h, 'markRead', 2, 100);
    resetInbox(h.server);
    await q.processQueue();

    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', B))!)).toEqual(['\\Seen']);
    expect(h.server.flagsOf('INBOX', (await uidOf(h.server, 'INBOX', C))!)).toEqual([]);
  });

  // CHANGED: the re-key is now known from the folder's recorded `rekeyedAt`,
  // not inferred from the age of its rows. The folder was re-keyed (space 2)
  // after the op was queued: its number names another message now (c), so the
  // op is dropped, never sent by UID or resolved through the re-synced row.
  it('is dropped when the folder was re-keyed after it was queued', async () => {
    const h = await makeResetHarness();
    const q = await legacyQueue(h, 'delete', 2, 100);
    resetInbox(h.server);
    rekey(h, 'INBOX', 2, 500);
    h.storage.emails.splice(0, h.storage.emails.length,
      { id: 'b2', folderId: 'f-INBOX', uid: 1, messageId: B, createdAt: 500 },
      { id: 'c2', folderId: 'f-INBOX', uid: 2, messageId: C, createdAt: 500 });
    await q.processQueue();

    expect(await uidOf(h.server, 'INBOX', B)).toBe(1);
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2); // the message now at UID 2 survived
    expect(h.storage.rows()).toHaveLength(0);
  });

  // No reset pending and no re-key recorded since the op (an earlier one is
  // fine): the UID means what it meant, so the op runs by UID as 1.5.2 would
  // have — no lookup.
  it('runs by UID when the folder has not been re-keyed since', async () => {
    const h = await makeResetHarness();
    h.storage.folders.get('INBOX')!.rekeyedAt = 50; // before the op
    const q = await legacyQueue(h, 'markStarred', 3, 100);
    await q.processQueue();
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Flagged']);
    expect(h.server.callCount('search')).toBe(0);
  });

  // THE upgrade case: an offline archive queued by 1.5.2, whose row the
  // handler had already re-filed (uid cleared, no row id recorded). With no
  // reset and the folder unchanged since, it must still run — not be dropped
  // for want of a Message-ID.
  it('an offline archive from 1.5.2 with its row already re-filed still archives the right message', async () => {
    const h = await makeResetHarness();
    const b = h.storage.emails.find((e) => e.id === 'b')!;
    b.folderId = 'f-Archive'; b.uid = null;
    const q = await legacyQueue(h, 'archive', 2, 100);
    expect(await q.processQueue()).toEqual({ success: 1, failed: 0 });

    expect(await uidOf(h.server, 'INBOX', B)).toBeUndefined();
    expect(await uidOf(h.server, 'Archive', B)).toBeDefined();
    expect(await uidOf(h.server, 'INBOX', C)).toBe(3);
  });

  // Regression (the user's offline actions silently undone by the upgrade):
  // 1.5.2 re-filed or deleted EVERY local row these actions were about, so the
  // source folder holds no row older than them. That proves nothing about a
  // re-key: they must still run by UID, not be dropped and the mail come back.
  it('inbox zero: archiving everything offline in 1.5.2 still archives it all after the upgrade', async () => {
    const h = await makeResetHarness();
    for (const row of h.storage.emails) { row.folderId = 'f-Archive'; row.uid = null; }
    const { q } = await legacyQueueAll(h, [1, 2, 3].map((uid) => ({ type: 'archive', folderPath: 'INBOX', uid })), 100);

    expect(await q.processQueue()).toEqual({ success: 3, failed: 0 });
    expect(h.server.uidsIn('INBOX')).toEqual([]);
    for (const id of [A, B, C]) expect(await uidOf(h.server, 'Archive', id)).toBeDefined();
    expect(h.storage.rows()).toHaveLength(0);
  });

  it('Not spam on the whole Spam folder offline in 1.5.2 still moves it all to the Inbox', async () => {
    const h = await makeResetHarness();
    h.server.addFolder('Junk', { specialUse: '\\Junk', uidValidity: 7 });
    const d = h.server.addMessage('Junk', { messageId: '<d@uidv.test>' });
    const e = h.server.addMessage('Junk', { messageId: '<e@uidv.test>' });
    h.storage.addFolder('Junk', { uidValidity: 7 });
    // 1.5.2 re-filed both rows to INBOX (uid cleared) before queuing the moves.
    h.storage.addEmail({ id: 'd', folderId: 'f-INBOX', uid: null, messageId: '<d@uidv.test>', createdAt: 0 });
    h.storage.addEmail({ id: 'e', folderId: 'f-INBOX', uid: null, messageId: '<e@uidv.test>', createdAt: 0 });
    const { q } = await legacyQueueAll(h, [d, e].map((uid) => ({ type: 'move', folderPath: 'Junk', uid, data: { destPath: 'INBOX' } })), 100);

    expect(await q.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.uidsIn('Junk')).toEqual([]);
    expect(await uidOf(h.server, 'INBOX', '<d@uidv.test>')).toBeDefined();
    expect(await uidOf(h.server, 'INBOX', '<e@uidv.test>')).toBeDefined();
    // The op names no row: the INBOX rows that happen to hold the Junk numbers
    // (a = 1, b = 2) are other messages and get no destination UID written.
    expect(h.storage.emails.find((r) => r.id === 'a')!.uid).toBe(1);
    expect(h.storage.emails.find((r) => r.id === 'b')!.uid).toBe(2);
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
  });

  it('emptying Trash offline in 1.5.2 still deletes it all after the upgrade', async () => {
    const h = await makeResetHarness(); // Trash holds UIDs 1..4, space 1
    h.storage.addFolder('Trash', { uidValidity: 1 }); // 1.5.2 deleted the rows themselves
    const { q } = await legacyQueueAll(h, [1, 2, 3, 4].map((uid) => ({ type: 'delete', folderPath: 'Trash', uid })), 100);

    expect(await q.processQueue()).toEqual({ success: 4, failed: 0 });
    expect(h.server.uidsIn('Trash')).toEqual([]);
    expect(h.server.uidsIn('INBOX')).toEqual([1, 2, 3]); // nothing else touched
  });

  // Regression (the reverse): a re-key KEEPS a row that had no UID (here k, a
  // message moved into INBOX whose UID had not been written back), and the
  // re-sync gives it a UID in the NEW space while it keeps its old created_at.
  // The first drain after the upgrade fails on a connection blip; the sync then
  // re-keys; the second drain must not run the old op by bare UID — 3 named c
  // when it was queued and names k now — nor resolve it through k's row.
  it('a re-key between two drains: the old op is never sent by bare UID into the new space', async () => {
    const h = await makeResetHarness();
    const K = '<k@uidv.test>';
    h.storage.addEmail({ id: 'k', folderId: 'f-INBOX', uid: null, messageId: K, createdAt: 0 });
    const q = await legacyQueue(h, 'archive', 3, 100);
    failFirst(h.server, 'moveMessages', connErr(), 1);
    expect(await q.processQueue()).toEqual({ success: 0, failed: 1 }); // re-queued
    expect(h.storage.rows()[0]).toMatchObject({ status: 'pending', retryCount: 0 });

    // The server rebuilt INBOX (a gone, b → 1, c → 2) and k arrived as 3; the
    // folder sync re-keyed: c's old row went, k was kept and re-linked at 3.
    resetInbox(h.server);
    expect(h.server.addMessage('INBOX', { messageId: K })).toBe(3);
    rekey(h, 'INBOX', 2, 500);
    h.storage.emails.splice(h.storage.emails.findIndex((e) => e.id === 'c'), 1);
    h.storage.emails.find((e) => e.id === 'k')!.uid = 3;

    await q.processQueue();

    expect(h.server.uidsIn('Archive')).toEqual([]);           // nothing archived
    expect(await uidOf(h.server, 'INBOX', K)).toBe(3);         // k untouched
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);
    expect(h.storage.rows()).toHaveLength(0);                  // dropped, not retried forever
  });

  // What remains: the same op when the server HAS reset the folder. Nothing
  // records which message it was, the old number names another one now, and
  // the row no longer carries a UID — so it is dropped, never guessed.
  it('the same archive after a reset is dropped (nothing identifies it), never sent by bare UID', async () => {
    const h = await makeResetHarness();
    const b = h.storage.emails.find((e) => e.id === 'b')!;
    b.folderId = 'f-Archive'; b.uid = null;
    const q = await legacyQueue(h, 'archive', 2, 100);
    resetInbox(h.server);
    await q.processQueue();

    expect(h.server.callCount('moveMessages')).toBe(0);
    expect(await uidOf(h.server, 'INBOX', C)).toBe(2);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // A row that does not say when it was queued cannot be checked against the
  // folder's re-key time: it is never trusted by UID (and, with nothing else
  // to identify it, dropped).
  it('a row with no queue time is never trusted by UID', async () => {
    const h = await makeResetHarness();
    const id = await h.storage.savePendingOperation({ type: 'delete', folderPath: 'INBOX', uid: 2, data: null, retryCount: 0 });
    (h.storage.ops.get(id) as { createdAt?: number }).createdAt = undefined;
    const q = new OperationQueue();
    q.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => false });
    await q.loadFromStorage();
    await q.processQueue();
    expect(h.server.uidsIn('INBOX')).toEqual([1, 2, 3]);
    expect(h.server.callCount('expunge')).toBe(0);
  });

  // CHANGED (setup only): the unreadable read is now the folder record the
  // re-key time comes from. A failed read is not proof: verify instead.
  it('an unreadable store is not proof the folder is unchanged', async () => {
    const h = await makeResetHarness();
    const real = h.storage.getFolderByPath.bind(h.storage);
    let failures = 1;
    (h.storage as any).getFolderByPath = async (path: string) => {
      if (failures-- > 0) throw new Error('database is locked');
      return real(path);
    };
    const q = await legacyQueue(h, 'markStarred', 3, 100);
    await q.processQueue();
    expect(h.server.callCount('search')).toBe(1);               // looked it up instead
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Flagged']); // and found it
  });
});

describe('OperationQueue — a delete addressed by Message-ID alone (no UID known)', () => {
  // A Gmail draft filed under All Mail has no Drafts UID locally; an offline
  // discard of it queued nothing, so its server copy re-synced: "the draft
  // came back". It is now queued by its Message-ID and found in Drafts when it
  // runs.
  const G = '<gmail-draft@uidv.test>';
  const H = '<other-draft@uidv.test>';

  async function draftsHarness() {
    const h = await makeResetHarness();
    h.server.addFolder('Drafts', { specialUse: '\\Drafts', uidValidity: 4 });
    h.server.addMessage('Drafts', { messageId: H }); // 1: another draft
    h.server.addMessage('Drafts', { messageId: G }); // 2: the discarded one
    h.storage.addFolder('Drafts', { uidValidity: 4 });
    return h;
  }

  it('an offline discard queues a delete that finds the draft by its Message-ID and removes only it', async () => {
    const h = await draftsHarness();
    h.state.connected = false;
    expect(await h.queue.delete('Drafts', 0, G)).toBe('queued');
    const [row] = h.storage.rows();
    expect(row.uid).toBeLessThan(0);              // never a server UID
    expect(row.messageId).toBe(G);
    expect([...await h.queue.getPendingUids('Drafts')]).toEqual([]); // protects no real UID

    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(await uidOf(h.server, 'Drafts', G)).toBeUndefined();
    expect(await uidOf(h.server, 'Drafts', H)).toBe(1);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Each discarded draft is its own operation (the table is unique on
  // type + folder + uid: a shared "uid 0" made the second replace the first),
  // and discarding the same draft twice is one.
  it('two drafts queue two deletes; the same draft twice queues one', async () => {
    const h = await draftsHarness();
    h.state.connected = false;
    await h.queue.delete('Drafts', 0, G);
    await h.queue.delete('Drafts', 0, H);
    await h.queue.delete('Drafts', 0, G);
    expect(h.storage.rows().map((r) => r.messageId).sort()).toEqual([H, G].sort());

    h.state.connected = true;
    await h.queue.processQueue();
    expect(h.server.uidsIn('Drafts')).toEqual([]);
  });

  // Online, and batched with a delete by UID in the same folder.
  it('runs at once when online, alongside deletes by UID', async () => {
    const h = await draftsHarness();
    h.server.addMessage('Drafts', { messageId: '<third@uidv.test>' }); // 3
    expect(await h.queue.delete('Drafts', 0, G)).toBe('success');
    expect(await h.queue.delete('Drafts', 3)).toBe('success');
    expect(h.server.uidsIn('Drafts')).toEqual([1]);
  });

  // Still the right draft after Drafts was renumbered before it ran.
  it('finds the draft after a UIDVALIDITY reset of Drafts', async () => {
    const h = await draftsHarness();
    h.state.connected = false;
    await h.queue.delete('Drafts', 0, G);
    h.server.bumpUidValidity('Drafts', 9); // H → 1, G → 2 again, new space
    h.state.connected = true;
    await h.queue.processQueue();
    expect(await uidOf(h.server, 'Drafts', G)).toBeUndefined();
    expect(await uidOf(h.server, 'Drafts', H)).toBe(1);
  });

  // A draft that never reached the server: nothing to find, nothing deleted,
  // and the op is done — never dead-lettered, never retried forever.
  it('a Message-ID the folder does not hold deletes nothing and is not retried', async () => {
    const h = await draftsHarness();
    h.state.connected = false;
    await h.queue.delete('Drafts', 0, '<never-uploaded@uidv.test>');
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.uidsIn('Drafts')).toEqual([1, 2]);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Transient: the lookup's connection drops; the op is kept (no retry burned)
  // and the next drain deletes the draft once.
  it('a connection error during the lookup re-queues it; the next drain deletes it once', async () => {
    const h = await draftsHarness();
    h.state.connected = false;
    await h.queue.delete('Drafts', 0, G);
    h.state.connected = true;
    failFirst(h.server, 'search', connErr(), 1);
    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 });
    expect(h.storage.rows()[0]).toMatchObject({ status: 'pending', retryCount: 0 });
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.uidsIn('Drafts')).toEqual([1]);
  });

  // Never mail text in the log: not the Message-ID, not the key derived from it.
  it('logs neither the Message-ID nor its key', async () => {
    const h = await draftsHarness();
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await h.queue.delete('Drafts', 0, G);
      expect(logs.containing('gmail-draft')).toEqual([]);
      expect(logs.containing(String(messageIdOperationKey(G)))).toEqual([]);
      expect(logs.containing('queued by Message-ID').length).toBeGreaterThan(0);
    } finally {
      logs.stop();
    }
  });

  // Neither a UID nor a Message-ID: nothing identifies the message, so
  // nothing is sent — never "UID 0" (or any non-UID number) to the server.
  it('a delete with neither a UID nor a Message-ID sends nothing', async () => {
    const h = await draftsHarness();
    h.server.setFlagsOnServer('Drafts', 1, ['\\Deleted']); // another app's, kept
    expect(await h.queue.delete('Drafts', 0)).toBe('success');
    expect(h.server.callCount('deleteMessages')).toBe(0);
    expect(h.server.callCount('expunge')).toBe(0);
    expect(h.server.uidsIn('Drafts')).toEqual([1, 2]);
  });

  it('the key is negative, stable, and the same for any spelling of the Message-ID', () => {
    const key = messageIdOperationKey(G);
    expect(key).toBeLessThan(0);
    expect(Number.isSafeInteger(key)).toBe(true);
    expect(messageIdOperationKey('GMAIL-DRAFT@uidv.test')).toBe(key);
    expect(messageIdOperationKey(H)).not.toBe(key);
  });
});

describe('OperationQueue — permanent delete expunges only its own messages', () => {
  // Regression (data loss): the delete op sent STORE \Deleted then a plain
  // EXPUNGE, which removes EVERY \Deleted message in the folder — including
  // mail another client marked deleted and kept.
  it('with UIDPLUS: UID EXPUNGE of exactly the target; other \\Deleted mail stays', async () => {
    const h = await makeHarness({ server: await makeServer({ capabilities: ['IMAP4rev1', 'UIDPLUS'] }) });
    h.server.setFlagsOnServer('INBOX', 3, ['\\Deleted']); // another client's, kept
    expect(await h.queue.delete('INBOX', 1)).toBe('success');

    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
    expect(h.server.callCount('expungeUids')).toBe(1);
    expect(h.server.callCount('expunge')).toBe(0);
  });

  // Without UIDPLUS the only EXPUNGE is mailbox-wide: other \Deleted mail is
  // unmarked for it and marked again, so only the target goes.
  it('without UIDPLUS: other \\Deleted mail is kept out of the EXPUNGE and marked deleted again', async () => {
    const h = await makeHarness(); // the default fake has no UIDPLUS
    h.server.setFlagsOnServer('INBOX', 3, ['\\Deleted']);
    expect(await h.queue.delete('INBOX', 1)).toBe('success');

    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Deleted']); // still marked, as its client left it
    expect(h.server.callCount('expunge')).toBe(1);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Interrupted run: the EXPUNGE fails mid-way. The other mail is marked again,
  // nothing is lost, and the op stays queued for the next drain.
  it('without UIDPLUS: a failed EXPUNGE still re-marks the other mail and re-queues the delete', async () => {
    const h = await makeHarness();
    h.server.setFlagsOnServer('INBOX', 3, ['\\Deleted']);
    failFirst(h.server, 'expunge', connErr(), 1);
    expect(await h.queue.delete('INBOX', 1)).toBe('queued');
    expect(h.server.uidsIn('INBOX')).toEqual([1, 2, 3]);
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Deleted']);

    await h.queue.processQueue();
    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Deleted']);
  });

  // The delete went through; a failure to re-mark the others must not report
  // the user's delete as failed (it would show as a failed action that happened).
  it('without UIDPLUS: a failure to re-mark the other mail does not fail the delete', async () => {
    const h = await makeHarness();
    h.server.setFlagsOnServer('INBOX', 3, ['\\Deleted']);
    const realAdd = h.server.addFlags.bind(h.server);
    let adds = 0;
    (h.server as any).addFlags = async (uids: number[], flags: string[]) => {
      if (adds++ === 1) throw connErr(); // the 1st is the target's \Deleted, the 2nd the re-mark
      return realAdd(uids, flags);
    };
    expect(await h.queue.delete('INBOX', 1)).toBe('success');
    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
    expect(h.storage.rows()).toHaveLength(0);
  });

  // Regression (data loss): another client marks a message deleted while ours
  // is being set up. The plain EXPUNGE would take it; the check before it
  // stops instead, nothing is reported done, and the retry deletes only ours.
  it('without UIDPLUS: mail marked deleted by someone else meanwhile stops the EXPUNGE; the retry deletes only ours', async () => {
    const h = await makeHarness();
    h.server.setFlagsOnServer('INBOX', 3, ['\\Deleted']);
    const realRemove = h.server.removeFlags.bind(h.server);
    let raced = false;
    (h.server as any).removeFlags = async (uids: number[], flags: string[]) => {
      await realRemove(uids, flags);
      if (!raced) { raced = true; h.server.setFlagsOnServer('INBOX', 2, ['\\Deleted']); } // another app, right now
    };
    h.state.connected = false;
    await h.queue.delete('INBOX', 1);
    h.state.connected = true;

    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 });
    expect(h.server.uidsIn('INBOX')).toEqual([1, 2, 3]);           // nothing purged
    expect(h.server.callCount('expunge')).toBe(0);
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Deleted']);  // marked again
    expect(h.storage.rows()[0]).toMatchObject({ status: 'pending', retryCount: 1 });

    await h.queue.processQueue();
    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);              // only ours went
    expect(h.server.flagsOf('INBOX', 2)).toEqual(['\\Deleted']);
    expect(h.server.flagsOf('INBOX', 3)).toEqual(['\\Deleted']);
    expect(h.storage.rows()).toHaveLength(0);
  });

  it('without UIDPLUS: a plain EXPUNGE when the targets are the only \\Deleted mail', async () => {
    const h = await makeHarness();
    expect(await h.queue.bulkDelete('INBOX', [1, 2])).toBe('success');
    expect(h.server.uidsIn('INBOX')).toEqual([3]);
    expect(h.server.callCount('expunge')).toBe(1);
  });
});

describe('OperationQueue — claim before execution (compare-and-set)', () => {
  // Regression: an op discarded from the Outbox (row deleted) while still in the
  // in-memory queue was executed anyway on the next drain.
  it('an op whose row was discarded is not executed', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 1);
    await h.storage.deletePendingOperation(h.storage.rows()[0].id);
    h.state.connected = true;

    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
    expect(h.server.callCount('addFlags')).toBe(0);
  });

  it('only the claimed ops of a batch run; the rest of the batch still does', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.bulkMarkAsRead('INBOX', [1, 2]);
    await h.storage.markPendingOperationFailed(h.storage.rows()[0].id, 'discarded elsewhere');
    h.state.connected = true;

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('INBOX', 1)).toEqual([]);
    expect(h.server.flagsOf('INBOX', 2)).toEqual(['\\Seen']);
  });

  it('an immediate op replaced before its claim reports queued and sends nothing', async () => {
    const h = await makeHarness();
    const realClaim = h.storage.claimPendingOperations.bind(h.storage);
    (h.storage as any).claimPendingOperations = async (ids: number[]) => {
      for (const id of ids) await h.storage.deletePendingOperation(id); // replaced meanwhile
      return realClaim(ids);
    };
    expect(await h.queue.markAsRead('INBOX', 1)).toBe('queued');
    expect(await h.queue.bulkMarkAsRead('INBOX', [2])).toBe('queued');
    expect(h.server.callCount('addFlags')).toBe(0);
  });
});

describe('OperationQueue — pending-UID guard across a UID space change', () => {
  // Regression: after the re-key, an old-space op kept "protecting" its number,
  // so the sync held back the server flags of the different message holding it.
  it('an op from an older UID space no longer protects its number', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    expect([...await h.queue.getPendingUids('INBOX')]).toEqual([2]);

    (h.storage.folders.get('INBOX') as unknown as { uidValidity: number }).uidValidity = 9; // re-keyed
    expect([...await h.queue.getPendingUids('INBOX')]).toEqual([]);
  });

  it('an unreadable store keeps protecting (never reverts the user\'s change on a guess)', async () => {
    const h = await makeHarness();
    h.state.connected = false;
    await h.queue.markAsRead('INBOX', 2);
    (h.storage as any).getFolderByPath = async () => { throw new Error('database is locked'); };
    expect([...await h.queue.getPendingUids('INBOX')]).toContain(2);
  });
});

// Another device was quicker: the message is not in its folder any more. What the
// user then has, row and server, is tested with a real database in the desktop
// app (server-actions.test.ts); here is what depends on the connection.
describe('OperationQueue — a message that is not in its folder any more', () => {
  const MOVED = '<moved@queue.test>';
  const movedHarness = async (path: string | null, opts: Parameters<typeof makeHarness>[0] = {}, serverOptions: FakeImapServerOptions = {}) => {
    const h = await makeHarness({ server: await makeServer(serverOptions), ...opts });
    for (const folder of ['Trash', 'Junk', 'Archive']) h.storage.addFolder(folder, { uidValidity: 1 });
    h.storage.addEmail({ id: 'm', folderId: 'f-INBOX', uid: 40, messageId: MOVED, tags: '|INBOX|' });
    const uid = path ? h.server.addMessage(path, { messageId: MOVED }) : 0;
    return { ...h, uid };
  };

  /** Mail in "Projects", which another program called "Vorhaben" (or deleted) after the folders were last listed. */
  const renamedHarness = async (to: string | null) => {
    const h = await movedHarness(null);
    h.server.addFolder('Projects');
    h.storage.addFolder('Projects', { uidValidity: 1 });
    h.storage.addEmail({ id: 'p', folderId: 'f-Projects', uid: 1, messageId: '<p@queue.test>', tags: '|Projects|' });
    h.server.addMessage('Projects', { messageId: '<p@queue.test>' });
    if (to) await h.server.renameMailbox('Projects', to);
    else await h.server.deleteMailbox('Projects');
    return h;
  };

  // Breaks: after a rename in webmail star, read and archive fail in the old folder for good, and "Retry all" cannot help.
  it('is found when its whole folder has another name now', async () => {
    const h = await renamedHarness('Vorhaben');
    expect(await h.queue.star('Projects', 1, 'p')).toBe('success');
    expect(h.server.flagsOf('Vorhaben', 1)).toEqual(['\\Flagged']);
    expect(await h.queue.archive('Projects', 1, 'p')).toBe('success');
    expect(h.server.messageIdsIn('Archive')).toEqual(['<p@queue.test>']);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: a star that is on the server is reported as failed, and taken off again here, because its connection had the old folder open.
  it('counts as done when the folder that was open is the one that is gone', async () => {
    const h = await renamedHarness('Vorhaben');
    h.server.addFolder('Projects/A');
    await h.server.selectFolder('Projects/A');
    await h.server.renameMailbox('Projects/A', 'Vorhaben/A');
    expect(await h.queue.star('Projects', 1, 'p')).toBe('success');
    expect(h.server.flagsOf('Vorhaben', 1)).toEqual(['\\Flagged']);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: a mailbox an older version left with both names keeps the mail under the one that is gone.
  it('takes its row along when the new name is known here', async () => {
    const h = await renamedHarness('Vorhaben');
    h.storage.addFolder('Vorhaben', { uidValidity: 1 });
    await h.queue.star('Projects', 1, 'p');
    expect(h.storage.emails.find((email) => email.id === 'p')).toMatchObject({ folderId: 'f-Vorhaben', uid: 1, tags: '|Vorhaben|' });
  });

  // Breaks: an archive of mail whose folder another device deleted is reported as failed for ever, about mail that exists nowhere.
  it('goes when its folder was deleted with it, and the rest of the account was read', async () => {
    const h = await renamedHarness(null);
    expect(await h.queue.archive('Projects', 1, 'p')).toBe('success');
    expect(h.storage.emails.map((email) => email.id)).toEqual(['m']);
  });

  // Breaks: mail that is not named anywhere any more is counted as archived; or a delete for good reaches mail someone moved out of Trash.
  it('is reported when nothing names it, and never deleted for good elsewhere', async () => {
    const h = await renamedHarness('Vorhaben');
    await expect(h.queue.archive('Projects', 7)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    await expect(h.queue.delete('Projects', 1)).rejects.toMatchObject({ code: 'SELECT_FOLDER_ERROR' });
    expect(h.server.messageIdsIn('Vorhaben')).toEqual(['<p@queue.test>']);
  });

  // Breaks: a folder is renamed while actions wait (offline, or in their Undo time), and they go to the name that is gone.
  it('takes a renamed folder over to what waits', async () => {
    const h = await renamedHarness('Vorhaben');
    h.state.connected = false;
    await h.queue.star('Projects', 1, 'p');
    await h.queue.bulkMove('INBOX', [1, 2], 'Projects');
    await h.queue.setLabel('INBOX', 3, 'Projects');
    h.queue.followFolderRename('Projects', 'Vorhaben');
    const search = vi.spyOn(h.server, 'search');
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 4, failed: 0 });
    expect(h.server.flagsOf('Vorhaben', 1)).toEqual(['\\Flagged']);
    expect([h.server.messageIdsIn('Vorhaben').length, search.mock.calls.flat().some((criteria) => 'header' in criteria)]).toEqual([4, false]);
  });

  // Breaks: another device renames a folder while the app is offline. On reconnect the queue starts at the same moment the
  // new name is read: what it had taken out to run went to the old name on every try, and ended as failed in the Outbox.
  it('takes a renamed folder over to what the queue is at work on', async () => {
    const h = await renamedHarness('Vorhaben');
    h.state.connected = false;
    await h.queue.bulkArchive('INBOX', [1]);
    await h.queue.bulkMove('INBOX', [2], 'Projects');
    await h.queue.setLabel('INBOX', 3, 'Projects');
    await h.queue.star('Projects', 1, 'p');
    h.state.connected = true;
    const search = vi.spyOn(h.server, 'search');
    const move = h.server.moveMessages.bind(h.server);
    const moved = vi.spyOn(h.server, 'moveMessages').mockImplementationOnce(async (uids, dest) => {
      h.queue.followFolderRename('Projects', 'Vorhaben'); // the folder list has come in
      return move(uids, dest);
    });
    expect(await h.queue.processQueue()).toEqual({ success: 4, failed: 0 });
    expect(moved.mock.calls.map(([, dest]) => dest)).toEqual(['Archive', 'Vorhaben']);
    expect([h.server.messageIdsIn('Vorhaben').length, h.server.flagsOf('Vorhaben', 1)]).toEqual([3, ['\\Flagged']]);
    expect(search.mock.calls.flat().some((criteria) => 'header' in criteria)).toBe(false); // nothing had to be looked for
  });
  // Breaks: the one command that was already on its way to the old name is repeated under the old name until it is given up.
  it('repeats under the new name what failed under the old one', async () => {
    const h = await renamedHarness('Vorhaben');
    h.state.connected = false;
    await h.queue.bulkMove('INBOX', [2], 'Projects');
    h.state.connected = true;
    const moved = vi.spyOn(h.server, 'moveMessages').mockImplementationOnce(async () => {
      h.queue.followFolderRename('Projects', 'Vorhaben');
      throw permErr('NO [TRYCREATE] no such mailbox');
    });
    expect(await h.queue.processQueue()).toEqual({ success: 0, failed: 1 });
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(moved.mock.calls.map(([, dest]) => dest)).toEqual(['Projects', 'Vorhaben']);
    expect(h.server.messageIdsIn('Vorhaben')).toHaveLength(2);
  });

  // Breaks: one star on moved mail throws away the pooled connection, and the next click waits for a new sign-in.
  it('is starred over the pooled connection, which stays in use', async () => {
    const lease = { release: vi.fn(), poison: vi.fn() };
    const server = await makeServer();
    const h = await movedHarness(null, { server, acquireConnection: async () => ({ client: server, ...lease }) });
    const uid = server.addMessage('Archive', { messageId: MOVED });

    expect(await h.queue.star('INBOX', 40, 'm')).toBe('success');
    expect(server.flagsOf('Archive', uid)).toEqual(['\\Flagged']);

    server.expungeOnServer('Archive', uid);
    for (let one = 1; one <= 3; one++) server.expungeOnServer('INBOX', one);
    for (const one of server.uidsIn('Trash')) server.expungeOnServer('Trash', one);
    await expect(h.queue.star('Archive', uid, 'm')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect([lease.release.mock.calls.length, lease.poison.mock.calls.length]).toEqual([2, 0]);
  });

  // Breaks: a queue that runs after an offline stretch leaves its mailbox open on the last folder searched, and new mail is not announced.
  it('leaves the folder open that was open before', async () => {
    const h = await movedHarness('Archive');
    await h.server.selectFolder('INBOX');
    await h.queue.star('INBOX', 40, 'm');
    expect(h.server.getCurrentFolder()).toBe('INBOX');
  });

  // Breaks: one message that cannot be found keeps the rest of an offline batch from being counted as done, or they are sent again and again.
  it('is retried alone, and reported after the last try', async () => {
    const h = await movedHarness(null, { maxRetries: 2 });
    h.storage.addFolder('Locked', { uidValidity: 1 }); // known here, and the server refuses to open it
    h.server.addFolder('Locked');
    h.server.refuseToOpen('Locked');
    h.state.connected = false;
    await h.queue.bulkArchive('INBOX', [1, 40]);
    h.state.connected = true;

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 1 });
    expect(h.storage.rows().map((r) => [r.uid, r.status, r.retryCount])).toEqual([[40, 'pending', 1]]);
    await h.queue.processQueue();
    expect(h.storage.rows().map((r) => [r.uid, r.status])).toEqual([[40, 'failed']]);
    expect(h.storage.emails.map((e) => e.id)).toEqual(['m']);
  });

  // Breaks: a connection lost during the look-up drops the action, or reports it as failed.
  it('waits for the next connection when this one drops', async () => {
    const h = await movedHarness('Archive');
    failFirst(h.server, 'search', connErr(), 1);
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('queued');
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('Archive', h.uid)).toEqual(['\\Flagged']);
  });

  // Breaks: on Gmail a label per folder means dozens of mailboxes are opened for one star.
  it('looks only where Gmail keeps everything', async () => {
    const h = await movedHarness(null, {}, { gmailLabels: true });
    h.server.addFolder('[Gmail]/All Mail', { specialUse: '\\All' });
    h.storage.folders.set('[Gmail]/All Mail', { id: 'f-all', path: '[Gmail]/All Mail', specialUse: '\\All', uidValidity: 1 });
    h.storage.addFolder('Label', { uidValidity: 1 });
    h.server.addFolder('Label');
    const uid = h.server.addMessage('[Gmail]/All Mail', { messageId: MOVED });
    const select = vi.spyOn(h.server, 'selectFolder');
    await h.queue.star('INBOX', 40, 'm');
    expect(h.server.flagsOf('[Gmail]/All Mail', uid)).toEqual(['\\Flagged']);
    expect(select.mock.calls.map(([path]) => path)).not.toContain('Label');
  });

  // Breaks: a label (a copy on most servers) set on such mail is never made there.
  it('is copied from where it is now, or found to be there already', async () => {
    const h = await movedHarness('Archive');
    h.server.addFolder('Label');
    h.storage.addFolder('Label', { uidValidity: 1 });
    expect(await h.queue.copy('INBOX', 40, 'Label', 'm')).toBe('success');
    expect(h.server.messageIdsIn('Label')).toEqual([MOVED]);
    expect(h.storage.emails[0]).toMatchObject({ folderId: 'f-Archive', uid: h.uid });

    // A server that names no copies: asked which messages it held.
    vi.spyOn(h.server, 'copyMessages').mockResolvedValue(null as never);
    h.storage.emails[0].uid = 41;
    expect(await h.queue.setLabel('Archive', 41, 'Label')).toBe('success');
    expect(h.server.messageIdsIn('Label')).toEqual([MOVED]);
  });

  // Breaks: two messages with one Message-ID, and the wrong one is archived.
  it('is reported when two messages carry its Message-ID', async () => {
    const h = await movedHarness('Archive');
    h.server.addMessage('Archive', { messageId: MOVED });
    await expect(h.queue.star('INBOX', 40, 'm')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(await h.queue.markAsRead('INBOX', 40, 'm')).toBe('success'); // not worth an alarm
    for (const uid of h.server.uidsIn('Archive')) expect(h.server.flagsOf('Archive', uid)).toEqual([]);
  });

  // Breaks: a server that answers a MOVE without the new numbers, and whose search finds nothing by Message-ID, has every archive reported as failed.
  it('is not called missing when the server moved it and its search is no use', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Archive', { uidValidity: 1 });
    h.storage.addEmail({ id: 'one', folderId: 'f-Archive', uid: null, messageId: h.server.messageIdsIn('INBOX')[0] });
    const move = h.server.moveMessages.bind(h.server);
    vi.spyOn(h.server, 'moveMessages').mockImplementation(async (uids, dest) => { await move(uids, dest); return null; });
    vi.spyOn(h.server, 'search').mockResolvedValue([]);
    expect(await h.queue.archive('INBOX', 1, 'one')).toBe('success');
    expect(h.storage.emails[0].uid).toBe(1);
  });

  // Breaks: a star on mail that was just moved, or whose folder was just numbered anew, is never sent, or is sent for another message.
  it('is found by its Message-ID when its number is not known here', async () => {
    const h = await movedHarness('INBOX');
    h.storage.emails[0].uid = null;
    expect(await h.queue.star('INBOX', 0, 'm')).toBe('success');
    expect(await h.queue.bulkMarkAsRead('INBOX', [1, 0], ['known', 'm'])).toBe('success');
    expect([1, 2, 3, h.uid].map((uid) => h.server.flagsOf('INBOX', uid))).toEqual([['\\Seen'], [], [], ['\\Flagged', '\\Seen']]);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: the same while offline: the archive is lost at the next start, or the row it moves is not told its new number.
  it('is found that way after an offline stretch too, and its row gets the new number', async () => {
    const h = await movedHarness('INBOX');
    Object.assign(h.storage.emails[0], { folderId: 'f-Archive', uid: null, tags: '|Archive|' });
    h.state.connected = false;
    expect(await h.queue.archive('INBOX', 0, 'm')).toBe('queued');
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.messageIdsIn('Archive')).toEqual([MOVED]);
    expect(h.storage.emails[0].uid).toBe(h.server.uidsIn('Archive')[0]);
  });

  // Breaks: a message nothing can name counts as done, or takes the others of its batch down with it.
  it('is reported when nothing can name it, and left out of a batch', async () => {
    const h = await movedHarness('INBOX');
    h.storage.addEmail({ id: 'nameless', folderId: 'f-INBOX', uid: null, messageId: null });
    h.storage.addEmail({ id: 'made-up', folderId: 'f-INBOX', uid: null, messageId: '<missing-1@local>' });
    await expect(h.queue.star('INBOX', 0, 'nameless')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(await h.queue.bulkStar('INBOX', [0, 2, 0], ['nameless', 'two', 'made-up'])).toBe('success');
    expect([1, 2, 3].map((uid) => h.server.flagsOf('INBOX', uid))).toEqual([[], ['\\Flagged'], []]);
    expect(h.storage.rows()).toEqual([]);
  });

  /** So many messages that are in the Inbox here, and that another device has archived. */
  const archivedElsewhere = async (count: number) => {
    const h = await movedHarness(null);
    const ids = Array.from({ length: count }, (_, i) => `<away${i}@queue.test>`);
    ids.forEach((messageId, i) => {
      h.storage.addEmail({ id: `away${i}`, folderId: 'f-INBOX', uid: 100 + i, messageId, tags: '|INBOX|' });
      h.server.addMessage('Archive', { messageId });
    });
    return { ...h, ids, uids: ids.map((_, i) => 100 + i), rowIds: ids.map((_, i) => `away${i}`) };
  };

  // Breaks: on a server whose search finds nothing, starring a selection the phone
  // archived deletes all of it from this computer, with its snooze, category and
  // text, and says it worked. 21 and not 20: from there on small folders are listed.
  it.each([20, 21])('is never removed on the word of a search that finds nothing (%i messages)', async (count) => {
    const h = await archivedElsewhere(count);
    const state = h.server.getCurrentMailboxState.bind(h.server);
    vi.spyOn(h.server, 'getCurrentMailboxState').mockImplementation(() => (
      h.server.getCurrentFolder() === 'Archive' ? { ...state(), exists: 5_001 } as never : state()));
    const search = h.server.search.bind(h.server);
    vi.spyOn(h.server, 'search').mockImplementation(async (criteria) => (criteria.header ? [] : search(criteria)));

    await expect(h.queue.bulkStar('INBOX', h.uids, h.rowIds)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(h.storage.emails.filter((email) => email.id.startsWith('away'))).toHaveLength(count);
    expect(h.storage.rows().map((row) => row.status)).toEqual(Array(count).fill('failed'));
  });

  // Breaks: with many messages selected, a second mail with the same Message-ID goes to Trash in place of the one meant.
  it.each([20, 21])('is left alone and reported when two carry its id, in a batch of %i too', async (count) => {
    const h = await archivedElsewhere(count);
    const second = h.server.addMessage('Archive', { messageId: h.ids[0] });
    expect(await h.queue.bulkMoveToTrash('INBOX', h.uids, h.rowIds)).toBe('success');
    expect(h.server.uidsIn('Archive')).toEqual([1, second]);
    expect(h.server.messageIdsIn('Trash').filter((id) => id === h.ids[0])).toEqual([]);
    expect(h.storage.rows().map((row) => [row.uid, row.status])).toEqual([[100, 'failed']]);
  });

  // Breaks: one message that cannot be placed has the whole selection reported as failed.
  it('is the only one reported of a selection', async () => {
    const h = await movedHarness('Archive');
    h.server.addMessage('Archive', { messageId: MOVED }); // twice: nothing says which is meant
    expect(await h.queue.bulkStar('INBOX', [1, 40], ['one', 'm'])).toBe('success');
    expect(h.server.flagsOf('INBOX', 1)).toEqual(['\\Flagged']);
    expect(h.storage.rows().map((r) => [r.uid, r.status])).toEqual([[40, 'failed']]);
  });

  // Breaks: a re-sync that ran before the move went out leaves the mail in its old folder's list for good.
  it('leaves its old folder\'s list when a re-sync had put it back there', async () => {
    const h = await movedHarness('INBOX');
    Object.assign(h.storage.emails[0], { folderId: 'f-Archive', uid: null, tags: '|Archive|INBOX|' });
    const unlink = vi.fn(async () => {});
    const members = vi.fn(async () => h.storage.emails.map((e) => ({ id: e.id, messageId: e.messageId!, folderId: e.folderId, uid: e.uid })));
    Object.assign(h.storage, { getFolderMembersOutsideUidSpace: members, unlinkEmailFromFolder: unlink });
    const changed: string[] = [];
    h.queue.setOnFolderChanged((path) => changed.push(path));

    expect(await h.queue.archive('INBOX', h.uid, 'm')).toBe('success');
    expect(unlink.mock.calls).toEqual([['m', 'f-INBOX']]);
    expect(changed).toEqual(['INBOX']);

    // The move itself stands when only this clean-up fails.
    members.mockRejectedValueOnce(new Error('database is locked'));
    expect(await h.queue.archive('INBOX', 2, 'm')).toBe('success');
    expect(h.server.messageIdsIn('Archive')).toHaveLength(2);
  });

  // Breaks: a star undoes a move the user made meanwhile: the row jumps back to where the message still is.
  it('does not pull its row away from an action that still waits', async () => {
    const h = await movedHarness('Archive');
    await h.storage.savePendingOperation({ type: 'moveToTrash', folderPath: 'Archive', uid: h.uid, retryCount: 0, messageId: MOVED });
    Object.assign(h.storage.emails[0], { folderId: 'f-Trash', uid: null, tags: '|Trash|' });
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('success');
    expect(h.server.flagsOf('Archive', h.uid)).toEqual(['\\Flagged']);
    expect(h.storage.emails[0]).toMatchObject({ folderId: 'f-Trash', uid: null, tags: '|Trash|' });
  });
});

/** A server without UIDPLUS: it moves (and copies) what is there, and never says where to. */
function namesNoUids(server: FakeImapServer): void {
  for (const method of ['moveMessages', 'copyMessages'] as const) {
    const original = server[method].bind(server);
    vi.spyOn(server, method).mockImplementation(async (uids, dest) => { await original(uids, dest); return null as never; });
  }
}
const throttled = () => new Error('Request is throttled. try again later');

// What the server said OK to is not always what it did, and an answer that did
// not come is not one. Item 3 of the review: these actions were lost in silence.
describe('OperationQueue — an action the server cannot confirm, or not now', () => {
  const MOVED = '<moved@queue.test>';
  /** Mail that is in the Inbox here, and that another device has put into Projects. */
  const harness = async (path: string | null = 'Projects', serverOptions: FakeImapServerOptions = {}, opts: Parameters<typeof makeHarness>[0] = {}) => {
    const server = await makeServer(serverOptions);
    server.addFolder('Projects');
    const h = await makeHarness({ server, ...opts });
    for (const folder of ['Trash', 'Junk', 'Archive', 'Projects']) h.storage.addFolder(folder, { uidValidity: 1 });
    h.storage.addEmail({ id: 'm', folderId: 'f-Archive', uid: null, messageId: MOVED, tags: '|Archive|' });
    const uid = path ? server.addMessage(path, { messageId: MOVED }) : 0;
    return { ...h, uid };
  };

  // Breaks: the app shows the mail in Archive, the server keeps it in Projects, and nothing waits or is reported.
  it.each([['the line drops', connErr], ['the server asks for a pause', throttled]])('waits when, after the move, %s', async (_what, error) => {
    const h = await harness();
    namesNoUids(h.server);
    failFirst(h.server, 'fetchMessageIdToUidsMap', error(), 1);
    expect(await h.queue.archive('INBOX', 40, 'm')).toBe('queued');
    expect(h.storage.rows()).toMatchObject([{ status: 'pending', retryCount: 0 }]);

    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect([h.server.messageIdsIn('Archive'), h.server.messageIdsIn('Projects')]).toEqual([[MOVED], []]);
    expect(h.storage.emails[0].uid).toBe(1);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: the same for what was archived offline: dropped at the reconnect, or given up on while the server is only busy.
  it('waits as long as the server is busy, and is then made once', async () => {
    const h = await harness();
    namesNoUids(h.server);
    h.storage.addEmail({ id: 'one', folderId: 'f-Archive', uid: null, messageId: h.server.messageIdsIn('INBOX')[0] });
    h.state.connected = false;
    await h.queue.bulkArchive('INBOX', [1, 40], ['one', 'm']);
    h.state.connected = true;
    failFirst(h.server, 'fetchMessageIdToUidsMap', throttled(), 5);
    for (let run = 0; run < 5; run++) await h.queue.processQueue();
    expect(h.storage.rows().map((r) => [r.status, r.retryCount])).toEqual([['pending', 0], ['pending', 0]]);

    expect(await h.queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(h.server.messageCount('Archive')).toBe(2);
    expect(h.server.messageIdsIn('Archive')).toContain(MOVED);
  });

  // Breaks: every archive is reported as failed on a server that will not list or search the folder it moved the mail to.
  it('is taken at its word by a server that refuses to be asked', async () => {
    const refusals: Array<(server: FakeImapServer) => void> = [
      (server) => { failFirst(server, 'fetchMessageIdToUidsMap', permErr()); failFirst(server, 'search', permErr()); },
      (server) => {
        const select = server.selectFolder.bind(server);
        vi.spyOn(server, 'selectFolder').mockImplementation(async (path) => { if (path === 'Archive') throw permErr(); return select(path); });
      },
    ];
    for (const refuse of refusals) {
      const h = await harness();
      namesNoUids(h.server);
      refuse(h.server);
      h.storage.emails[0].messageId = h.server.messageIdsIn('INBOX')[0];
      expect(await h.queue.archive('INBOX', 1, 'm')).toBe('success');
      expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
      expect(h.storage.rows()).toEqual([]);
    }
  });

  // Breaks: a search of a large archive runs into the time limit after every move, and the archive is never done.
  it('asks for the newest mail there first, and searches only for what that does not show', async () => {
    const h = await harness();
    namesNoUids(h.server);
    h.storage.emails[0].messageId = h.server.messageIdsIn('INBOX')[0];
    const list = vi.spyOn(h.server, 'fetchMessageIdToUidsMap');
    expect(await h.queue.archive('INBOX', 1, 'm')).toBe('success');
    expect(list.mock.calls).toEqual([['Archive', { recent: 51 }]]);
    expect(h.server.callCount('search')).toBe(0);
    expect(h.storage.emails[0].uid).toBe(1);
  });

  // Breaks: mail that came without a Message-ID is moved, and then listed as an action that failed.
  it('does not ask for mail by an id this app made up', async () => {
    const h = await harness(null);
    namesNoUids(h.server);
    h.storage.emails[0].messageId = '<missing-0123@sarvinbox.local>';
    expect(await h.queue.archive('INBOX', 1, 'm')).toBe('success');
    expect(h.server.messageCount('Archive')).toBe(1);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: the line drops after a copy was made, the action is repeated, and the mail is in the folder twice.
  it('copies once, and asks the server nothing after the copy', async () => {
    const h = await harness();
    const copy = h.server.copyMessages.bind(h.server);
    vi.spyOn(h.server, 'copyMessages').mockImplementation(async (uids, dest) => {
      await copy(uids, dest);
      vi.spyOn(h.server, 'search').mockRejectedValue(connErr());
      return null as never; // no UIDPLUS
    });
    expect(await h.queue.copy('INBOX', 1, 'Projects')).toBe('success');
    expect(h.storage.rows()).toEqual([]);
    expect(h.server.messageCount('Projects')).toBe(2); // the one that was there, and the copy
  });

  // Breaks: a server that will not search has every copy reported as failed; one that is only busy has it forgotten.
  it('copies all when the server will not say what it holds, and waits when it cannot say now', async () => {
    const h = await harness();
    failFirst(h.server, 'search', throttled(), 1);
    expect(await h.queue.copy('INBOX', 1, 'Projects')).toBe('queued');
    expect(h.server.callCount('copyMessages')).toBe(0);
    failFirst(h.server, 'search', permErr());
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.messageCount('Projects')).toBe(2);
  });

  // Breaks: a copy the server made of two of three messages counts as done for the third.
  it('looks for a message the server names no copy of', async () => {
    const h = await harness('INBOX');
    Object.assign(h.storage.emails[0], { folderId: 'f-INBOX', uid: h.uid });
    const copy = h.server.copyMessages.bind(h.server);
    vi.spyOn(h.server, 'copyMessages').mockImplementationOnce(async (uids, dest) => copy(uids.filter((uid) => uid !== h.uid), dest));
    expect(await h.queue.bulkCopy('INBOX', [1, h.uid], 'Projects')).toBe('success');
    expect(h.server.messageIdsIn('Projects')).toContain(MOVED);
    expect(h.server.messageCount('Projects')).toBe(2);
  });

  // Breaks: a star made offline is given up on, with "could not be found", because the server was busy where the mail is now.
  it('waits when the server is busy in the folder the mail is in now', async () => {
    const h = await harness('Projects', {}, { maxRetries: 2 });
    h.state.connected = false;
    await h.queue.bulkStar('INBOX', [1, 40], ['other', 'm']);
    h.state.connected = true;
    const add = h.server.addFlags.bind(h.server);
    let busy = true;
    vi.spyOn(h.server, 'addFlags').mockImplementation(async (uids, flags) => {
      if (busy && h.server.getCurrentFolder() === 'Projects') throw throttled();
      return add(uids, flags);
    });
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 1 }); // the other one is done
    for (let run = 0; run < 3; run++) await h.queue.processQueue();
    expect(h.storage.rows().map((r) => [r.uid, r.status, r.retryCount])).toEqual([[40, 'pending', 0]]);
    busy = false;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.flagsOf('Projects', h.uid)).toEqual(['\\Flagged']);
  });

  // Breaks: the mail is found, the server refuses the change, and the user reads that it could not be found; or the others of the selection fail with it.
  it('keeps the server\'s own answer when it refuses the change there, and for that message alone', async () => {
    const h = await harness();
    const move = h.server.moveMessages.bind(h.server);
    const refusal = new IMAPError('The server refused IMAP MOVE', 'MOVE_FAILED', '[NOPERM] read-only', 'UID MOVE', 'NO');
    vi.spyOn(h.server, 'moveMessages').mockImplementation(async (uids, dest) => {
      if (h.server.getCurrentFolder() === 'Projects') throw refusal;
      return move(uids, dest);
    });
    expect(await h.queue.bulkArchive('INBOX', [1, 40], ['one', 'm'])).toBe('success');
    expect(h.storage.rows()).toMatchObject([{ uid: 40, status: 'failed', lastError: 'The server refused IMAP MOVE' }]);
    expect(h.server.messageCount('Archive')).toBe(1);

    await expect(h.queue.archive('INBOX', 40, 'm')).rejects.toBe(refusal);
  });

  // Breaks: one message of a selection is refused, the server is busy with another, and that one is given up on too.
  it.each(['Projects', 'Reise'])('does not give up on one message for the refusal of another (in %s)', async (refusing) => {
    const h = await harness();
    h.server.addFolder('Reise');
    h.storage.addFolder('Reise', { uidValidity: 1 });
    h.storage.addEmail({ id: 'n', folderId: 'f-Archive', uid: null, messageId: '<other@queue.test>' });
    h.server.addMessage('Reise', { messageId: '<other@queue.test>' });
    const move = h.server.moveMessages.bind(h.server);
    let busy = true;
    vi.spyOn(h.server, 'moveMessages').mockImplementation(async (uids, dest) => {
      if (h.server.getCurrentFolder() === refusing) throw permErr();
      if (busy && h.server.getCurrentFolder() !== 'INBOX') throw throttled();
      return move(uids, dest);
    });
    expect(await h.queue.bulkArchive('INBOX', [40, 41], ['m', 'n'])).toBe('queued');
    expect(h.storage.rows().map((r) => r.status)).toEqual(['pending', 'pending']);
    busy = false;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 1 });
    expect(h.storage.rows()).toMatchObject([{ uid: refusing === 'Projects' ? 40 : 41, retryCount: 1 }]);
    expect(h.server.messageIdsIn('Archive')).toEqual([refusing === 'Projects' ? '<other@queue.test>' : MOVED]);
  });

  // Breaks: a selection is copied, one of its messages has to wait, and the others are there twice after the next try.
  it('is repeated only for the messages that are not done', async () => {
    const h = await harness();
    h.server.addFolder('Label');
    Object.assign(h.storage.emails[0], { folderId: 'f-INBOX', uid: 40 });
    const copy = h.server.copyMessages.bind(h.server);
    let busy = true;
    vi.spyOn(h.server, 'copyMessages').mockImplementation(async (uids, dest) => {
      if (busy && h.server.getCurrentFolder() === 'Projects') throw connErr();
      return copy(uids, dest);
    });
    expect(await h.queue.bulkCopy('INBOX', [1, 40], 'Label')).toBe('queued');
    expect(h.storage.rows().map((r) => [r.uid, r.status])).toEqual([[40, 'pending']]);
    expect(h.queue.length).toBe(1);
    busy = false;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.messageCount('Label')).toBe(2);
  });

  // Breaks: with All Mail hidden from mail programs, mail filed under a label is removed here and its star is lost.
  it('is looked for in every Gmail label when All Mail is hidden, and never taken for gone', async () => {
    const h = await harness('Projects', { gmailLabels: true });
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('success');
    expect(h.server.flagsOf('Projects', h.uid)).toEqual(['\\Flagged']);

    // Archived there it is in no folder at all.
    h.server.expungeOnServer('Projects', h.uid);
    await expect(h.queue.star('INBOX', 40, 'm')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(h.storage.emails.map((e) => e.id)).toEqual(['m']);
  });

  // Breaks: a Gmail account whose All Mail was hidden since the last sync loses the mail it can still find under a label.
  it('is looked for in every Gmail label when the stored All Mail does not open any more', async () => {
    const h = await harness('Projects', { gmailLabels: true });
    h.storage.folders.set('[Gmail]/All Mail', { id: 'f-all', path: '[Gmail]/All Mail', specialUse: '\\All', uidValidity: 1 });
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('success');
    expect(h.server.flagsOf('Projects', h.uid)).toEqual(['\\Flagged']);
  });

  // Breaks: mail the phone filed in a folder it has just made vanishes here, and the star is lost.
  it('is looked for in folders the server has and this app has not listed yet', async () => {
    const h = await harness(null);
    h.server.addFolder('Reise');
    const uid = h.server.addMessage('Reise', { messageId: MOVED });
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('success');
    expect(h.server.flagsOf('Reise', uid)).toEqual(['\\Flagged']);
    expect(h.storage.emails.map((e) => e.id)).toEqual(['m']);

    h.state.connected = false;
    await h.queue.archive('INBOX', 40, 'm');
    h.state.connected = true;
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.server.messageIdsIn('Archive')).toEqual([MOVED]);
  });

  // Breaks: deleting mail to oneself takes along the copy in a Sent folder this app has not listed yet.
  it('leaves the own copy alone in a Sent folder that is new here', async () => {
    const h = await harness(null);
    h.server.addFolder('Gesendet', { specialUse: '\\Sent' });
    h.server.addMessage('Gesendet', { messageId: MOVED });
    expect(await h.queue.moveToTrash('INBOX', 40, 'm')).toBe('success');
    expect(h.server.messageIdsIn('Gesendet')).toEqual([MOVED]);
    expect(h.storage.emails.map((e) => e.id)).toEqual(['m']);
  });

  // Breaks: a folder list that did not come is taken for "nothing there", and the mail is removed here.
  it('is not taken for gone when the server does not list its folders', async () => {
    const h = await harness(null);
    const list = vi.spyOn(h.server, 'listFolders').mockRejectedValueOnce(connErr());
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('queued');
    expect(h.storage.emails.map((e) => e.id)).toEqual(['m']);
    // Asked again it does list them, and the mail is in none.
    expect(await h.queue.processQueue()).toEqual({ success: 1, failed: 0 });
    expect(h.storage.emails).toEqual([]);

    h.storage.addEmail({ id: 'm', folderId: 'f-Archive', uid: null, messageId: MOVED });
    for (const answer of [() => list.mockRejectedValueOnce(permErr()), () => list.mockResolvedValueOnce([])]) {
      answer();
      await expect(h.queue.star('INBOX', 40, 'm')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    }
    expect(h.storage.emails.map((e) => e.id)).toEqual(['m']);
  });

  // Breaks: a star the server has is reported as failed, or set again and again, because the database was busy when the row was to follow it.
  it('is done when only this computer\'s own copy could not follow', async () => {
    const h = await harness();
    Object.assign(h.storage.emails[0], { folderId: 'f-INBOX', uid: 40, tags: '|INBOX|' });
    h.storage.updateEmail.mockRejectedValueOnce(new Error('database is locked'));
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('success');
    expect(h.server.flagsOf('Projects', h.uid)).toEqual(['\\Flagged']);

    h.server.expungeOnServer('Projects', h.uid);
    const remove = vi.spyOn(h.storage, 'deleteEmails').mockRejectedValueOnce(new Error('database is locked'));
    expect(await h.queue.star('INBOX', 40, 'm')).toBe('success');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: a busy server has a click on "read", "archive" or a selection undone and reported as failed, though the queue would have sent it a minute later.
  it('waits when the server is busy at the first try, too', async () => {
    const h = await harness();
    const lease = { release: vi.fn(), poison: vi.fn() };
    const pooled = await harness('Projects', {}, { acquireConnection: async () => ({ client: pooled.server, ...lease }) });
    failFirst(pooled.server, 'addFlags', throttled(), 1);
    expect(await pooled.queue.markAsRead('INBOX', 1)).toBe('queued');
    expect(lease.poison).toHaveBeenCalledTimes(1);

    failFirst(h.server, 'moveMessages', throttled(), 2);
    expect([await h.queue.archive('INBOX', 1), await h.queue.bulkMoveToTrash('INBOX', [2, 3])]).toEqual(['queued', 'queued']);
    expect(h.storage.rows().map((r) => r.status)).toEqual(['pending', 'pending', 'pending']);
    expect(await h.queue.processQueue()).toEqual({ success: 3, failed: 0 });
  });
});

// A read mark and a star wait for a connection of their own; a move runs at once
// on the main one. Whatever was done to a message last has to arrive last.
describe('OperationQueue — several actions on one message at once', () => {
  /** Connections of their own are handed out only when `open` is called. */
  const lateHarness = async () => {
    const server = await makeServer();
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    const sent: string[] = [];
    for (const method of ['addFlags', 'removeFlags', 'moveMessages'] as const) {
      const original = (server[method] as (...args: unknown[]) => Promise<unknown>).bind(server);
      (server as unknown as Record<string, unknown>)[method] = async (uids: number[], what: string[] | string) => {
        sent.push(`${method} ${uids.join(',')} ${String(what)}`);
        return original(uids, what);
      };
    }
    const h = await makeHarness({ server, acquireConnection: async () => { await opened; return { client: server, release: () => {}, poison: () => {} }; } });
    for (const path of ['Archive', 'Trash', 'Junk']) h.storage.addFolder(path, { uidValidity: 1 });
    return { ...h, open, sent };
  };
  const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });

  // THE regression: "mark read, star and move to Projects" moved the mail first
  // and set both marks on a number that was gone: unread and unstarred there.
  it('a filter\'s read mark and star arrive before its move', async () => {
    const h = await lateHarness();
    const byPath = h.storage.getFolderByPath;
    let first = true;
    (h.storage as any).getFolderByPath = async (path: string) => { // the database is slow for the first one
      if (first) { first = false; await tick(); }
      return byPath(path);
    };
    const all = [h.queue.markAsRead('INBOX', 1), h.queue.star('INBOX', 1), h.queue.archive('INBOX', 1)];
    await tick(); await tick();
    expect(h.sent).toEqual([]);
    // On disk in the order they were done, should the app end now.
    expect(h.storage.rows().map((r) => r.type)).toEqual(['markRead', 'markStarred', 'archive']);
    h.open();
    expect(await Promise.all(all)).toEqual(['success', 'success', 'success']);
    expect(h.sent).toEqual(['addFlags 1 \\Seen', 'addFlags 1 \\Flagged', 'moveMessages 1 Archive']);
    expect(h.server.flagsOf('Archive', 1)?.sort()).toEqual(['\\Flagged', '\\Seen']);
  });

  // Breaks: the same for several messages, and for a user who marks one of them read and clears them all.
  it('holds for a move of several messages, and only for those', async () => {
    const h = await lateHarness();
    const read = h.queue.markAsRead('INBOX', 2);
    expect(await h.queue.archive('INBOX', 3)).toBe('success'); // another message does not wait
    const move = h.queue.bulkMoveToTrash('INBOX', [1, 2]);
    await tick();
    expect(h.sent).toEqual(['moveMessages 3 Archive']);
    h.open();
    await Promise.all([read, move]);
    expect(h.sent.slice(1)).toEqual(['addFlags 2 \\Seen', 'moveMessages 1,2 Trash']);
  });

  // Breaks: read, then unread, on two connections: the mail ends read on the server.
  it('read and then unread ends unread', async () => {
    const h = await lateHarness();
    const both = [h.queue.markAsRead('INBOX', 1), h.queue.bulkMarkAsUnread('INBOX', [1])];
    h.open();
    await Promise.all(both);
    expect(h.sent).toEqual(['addFlags 1 \\Seen', 'removeFlags 1 \\Seen']);
  });

  // Breaks: one refused read mark keeps the mail in the Inbox for good.
  it('moves although the read mark was refused', async () => {
    const h = await lateHarness();
    failFirst(h.server, 'addFlags', permErr());
    const read = h.queue.markAsRead('INBOX', 1).catch((error: Error) => error);
    const move = h.queue.archive('INBOX', 1);
    h.open();
    expect(await read).toBeInstanceOf(Error);
    expect(await move).toBe('success');
  });

  // Breaks: the connection drops under the star, the archive overtakes it, and the star waits for a message that is gone from there.
  it('goes behind an action that has to be repeated', async () => {
    const h = await lateHarness();
    failFirst(h.server, 'addFlags', connErr(), 1);
    const star = h.queue.star('INBOX', 1);
    const move = h.queue.archive('INBOX', 1);
    h.open();
    expect([await star, await move]).toEqual(['queued', 'queued']);
    await vi.waitFor(() => expect(h.storage.rows()).toEqual([]));
    expect(h.sent).toEqual(['addFlags 1 \\Flagged', 'moveMessages 1 Archive']);
  });

  // Breaks: what the user does while the queue is being sent overtakes what is still in it.
  it('goes behind one that is being sent from the queue', async () => {
    const h = await lateHarness();
    h.open();
    h.state.connected = false;
    await h.queue.star('INBOX', 1);
    const openStore = gate(h.server, 'addFlags');
    h.state.connected = true;
    const drain = h.queue.processQueue();
    await tick();
    expect(await h.queue.bulkArchive('INBOX', [1, 2])).toBe('queued');
    openStore();
    await drain;
    await vi.waitFor(() => expect(h.storage.rows()).toEqual([]));
    expect(h.sent).toEqual(['addFlags 1 \\Flagged', 'moveMessages 1,2 Archive']);
  });

  // Breaks: a delete whose Undo time ends just now overtakes a read mark that is on its way.
  it('lets the queue wait for an action that is on its way', async () => {
    const h = await lateHarness();
    const read = h.queue.markAsRead('INBOX', 1);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    await h.queue.hold([{ type: 'moveToTrash', folderPath: 'INBOX', uid: 1 }], 0);
    now.mockRestore(); // the Undo time is over
    const drain = h.queue.processQueue();
    await tick();
    expect(h.sent).toEqual([]);
    h.open();
    await Promise.all([read, drain]);
    await vi.waitFor(() => expect(h.sent).toEqual(['addFlags 1 \\Seen', 'moveMessages 1 Trash']));
  });

  // Breaks: mail archived during a long sync stays unread on the phone until the sync is over.
  it('sends a read mark at once although a move waits for the sync', async () => {
    const h = await lateHarness();
    h.open();
    h.state.syncing = true;
    expect(await h.queue.archive('INBOX', 1)).toBe('queued');
    expect(await h.queue.markAsRead('INBOX', 1)).toBe('success');
    expect(h.sent).toEqual(['addFlags 1 \\Seen']);
  });

  // Breaks: without a connection the window waits for one before it shows the archive.
  it('does not wait while there is no connection', async () => {
    const h = await lateHarness();
    void h.queue.markAsRead('INBOX', 1).catch(() => undefined);
    await tick();
    h.state.connected = false;
    expect(await h.queue.archive('INBOX', 1)).toBe('queued');
  });

  // Breaks: a reconnect reads the saved actions while one is on its way, and it is sent twice.
  it('is not read from disk again while it is on its way', async () => {
    const h = await lateHarness();
    const read = h.queue.markAsRead('INBOX', 1);
    await tick();
    expect(await Promise.all([h.queue.loadFromStorage(), h.queue.loadFromStorage()])).toEqual([true, true]);
    expect(h.queue.isEmpty).toBe(true);
    h.open();
    await read;
    // One nobody has in hand, left half done by a crash, is read, and once.
    const id = await h.storage.savePendingOperation({ type: 'markStarred', folderPath: 'INBOX', uid: 1, data: null, retryCount: 0, uidValidity: 1 });
    await h.storage.updatePendingOperationStatus(id, 'executing');
    await Promise.all([h.queue.loadFromStorage(), h.queue.loadFromStorage()]);
    expect(h.queue.length).toBe(1);
  });
});

// Two different mails with one Message-ID (see mail-identity), and a folder
// whose name was given to another one: the number alone does not say whose it is.
describe('OperationQueue — the message that is meant, and no other', () => {
  const ID = '<same@broken.example>';
  const at = (second: number) => new Date(Date.UTC(2026, 4, 1, 9, 0, second));
  /** FIRST and SECOND in the Inbox, seconds apart, as the sync stores them, already filed under Archive here. */
  const twins = async () => {
    const h = await makeHarness();
    namesNoUids(h.server);
    h.storage.addFolder('Archive', { uidValidity: 1 });
    const uids = [0, 20].map((second) => h.server.addMessage('INBOX', { messageId: ID, subject: 'Alarm', from: 'monitor@broken.example', date: at(second) }));
    await h.server.selectFolder('INBOX');
    const [first, second] = await h.server.fetchMessagesByUID(uids);
    const row = { folderId: 'f-Archive', uid: null, tags: '|Archive|', subject: 'Alarm', fromAddress: 'monitor@broken.example' };
    h.storage.addEmail({ ...row, id: 'first', messageId: ID, date: at(0).getTime() / 1000 } as EmailRow);
    h.storage.addEmail({ ...row, id: 'second', messageId: ownMailId(second), date: at(20).getTime() / 1000 } as EmailRow);
    expect(first.envelope.messageId).toBe(ID);
    return { ...h, uids };
  };
  const placed = (h: Harness) => Object.fromEntries(h.storage.emails.map((email) => [email.id, email.uid]));

  // Breaks: both rows take one number, and the next action on the first mail reaches the second.
  it('gives two such mails moved together a number each', async () => {
    const h = await twins();
    expect(await h.queue.bulkArchive('INBOX', h.uids, ['first', 'second'])).toBe('success');
    expect(placed(h)).toEqual({ first: 1, second: 2 });
  });

  // Breaks: the one mail that was moved is given the number of the other, which was there before.
  it.each([['first', 0], ['second', 1]])('knows the %s by itself beside the other one, which was there already', async (id, which) => {
    const h = await twins();
    const other = h.storage.emails.find((email) => email.id !== id)!;
    await h.server.selectFolder('INBOX');
    await h.server.moveMessages([h.uids[1 - which]], 'Archive');
    expect(await h.queue.archive('INBOX', h.uids[which], id)).toBe('success');
    expect(placed(h)).toEqual({ [id]: 2, [other.id]: null });
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: a mail is reported as moved, with the other one's number, although only that one is in the folder.
  it.each([['first', 0, 'second'], ['second', 1, 'first']])('does not take the other one for the %s when that was not moved', async (id, which, other) => {
    const h = await twins();
    await h.server.selectFolder('INBOX');
    await h.server.moveMessages([h.uids[1 - which]], 'Archive');
    h.storage.emails.find((email) => email.id === other)!.uid = 1;
    h.server.expungeOnServer('INBOX', h.uids[which]);
    await h.queue.archive('INBOX', h.uids[which], id).catch(() => undefined);
    expect(placed(h)).toMatchObject({ [other]: 1 });
    expect(placed(h)[id] ?? null).toBeNull();
  });

  // Breaks: of two moved together one had left the folder before, and its row takes the number of the other.
  it('gives the one that was moved its number when the other one was gone', async () => {
    const h = await twins();
    h.server.expungeOnServer('INBOX', h.uids[0]);
    await h.queue.bulkArchive('INBOX', h.uids, ['first', 'second']).catch(() => undefined);
    expect(placed(h)).toEqual({ second: 1 }); // the first is gone, and so is its row
  });

  // Breaks: the other way round both rows take the one number there is, and an action on either reaches the same mail.
  it('gives a number that two of them can have to neither', async () => {
    const h = await twins();
    h.server.expungeOnServer('INBOX', h.uids[1]);
    await h.queue.bulkArchive('INBOX', h.uids, ['first', 'second']).catch(() => undefined);
    expect(Object.values(placed(h)).filter((uid) => uid !== null)).toEqual([]);
  });

  // Breaks: a star on a mail the phone filed away lands on the other mail that is still in the Inbox.
  it('is followed to its new folder past the other one', async () => {
    const h = await twins();
    h.server.addFolder('Projects');
    h.storage.addFolder('Projects', { uidValidity: 1 });
    Object.assign(h.storage.emails[0], { folderId: 'f-INBOX', uid: h.uids[0], tags: '|INBOX|' });
    Object.assign(h.storage.emails[1], { folderId: 'f-INBOX', uid: h.uids[1], tags: '|INBOX|' });
    await h.server.selectFolder('INBOX');
    await h.server.moveMessages([h.uids[0]], 'Projects');
    expect(await h.queue.star('INBOX', h.uids[0], 'first')).toBe('success');
    expect([h.server.flagsOf('INBOX', h.uids[1]), h.server.flagsOf('Projects', 1)]).toEqual([[], ['\\Flagged']]);
  });

  // Breaks: nothing tells the two apart, and the move is reported as failed, or the row gets either number.
  it('leaves the number open when nothing tells them apart, and the move is done', async () => {
    const h = await twins();
    Object.assign(h.storage.emails.find((email) => email.id === 'first')!, { date: at(10).getTime() / 1000 });
    h.storage.emails.splice(h.storage.emails.findIndex((email) => email.id === 'second'), 1);
    await h.server.selectFolder('INBOX');
    await h.server.moveMessages([h.uids[1]], 'Archive');
    expect(await h.queue.archive('INBOX', h.uids[0], 'first')).toBe('success');
    expect(placed(h)).toEqual({ first: null });
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: a server that lists the two and does not show them for a moment has both rows removed as gone.
  it('takes them for moved, without a number, when the server names them and does not show them', async () => {
    const h = await twins();
    const read = h.server.fetchMessagesByUID.bind(h.server);
    vi.spyOn(h.server, 'fetchMessagesByUID').mockImplementation(async (...args) => (h.server.getCurrentFolder() === 'Archive' ? [] : read(...args)));
    expect(await h.queue.bulkArchive('INBOX', h.uids, ['first', 'second'])).toBe('success');
    expect(placed(h)).toEqual({ first: null, second: null });
  });

  // Breaks: a database that is busy for a moment has a move that was made reported as failed, or made again.
  it('takes the move for made when the database cannot be asked, and waits when the line drops', async () => {
    const h = await twins();
    const folders = h.storage.getFolders.bind(h.storage);
    vi.spyOn(h.storage, 'getFolders').mockImplementation(async () => {
      if (h.server.getCurrentFolder() === 'Archive') throw new Error('database is locked');
      return folders();
    });
    expect(await h.queue.bulkArchive('INBOX', h.uids, ['first', 'second'])).toBe('success');
    expect([h.server.messageCount('Archive'), h.storage.rows()]).toEqual([2, []]);

    const again = await twins();
    failFirst(again.server, 'fetchMessagesByUID', connErr(), 1);
    expect(await again.queue.bulkArchive('INBOX', again.uids, ['first', 'second'])).toBe('queued');
  });

  // Breaks: after the server numbered the folder anew, an action on the second mail is lost, or lands on the first.
  it.each([['first', 0], ['second', 1]])('finds the %s again after a change of UIDVALIDITY', async (id, which) => {
    const h = await twins();
    h.state.connected = false;
    await h.queue.bulkStar('INBOX', [h.uids[which]], [id]);
    h.state.connected = true;
    h.server.bumpUidValidity('INBOX');
    for (const uid of [1, 2]) h.server.expungeOnServer('INBOX', uid); // the numbers of old name other mail
    h.storage.folders.get('INBOX')!.uidValidity = 2;
    // The second is known by itself; the first by what the row of the second says.
    if (which === 0) Object.assign(h.storage.emails.find((email) => email.id !== id)!, { folderId: 'f-INBOX', uid: 5 });
    await h.queue.processQueue();
    expect(h.server.callCount('search')).toBe(1);
    expect([4, 5].map((uid) => h.server.flagsOf('INBOX', uid))).toEqual(which === 0 ? [['\\Flagged'], []] : [[], ['\\Flagged']]);
  });

  /** An older version downloaded "Invoices" and noted no numbering; since then its name was given to a new folder. */
  const reused = async () => {
    const h = await makeHarness();
    h.server.addFolder('Invoices', { uidValidity: 7 });
    h.storage.addFolder('Invoices', { uidValidity: null });
    h.storage.addFolder('Archive', { uidValidity: 1 });
    for (const id of ['a', 'b']) {
      const uid = h.server.addMessage('Invoices', { messageId: `<${id}@queue.test>` });
      h.storage.addEmail({ id, folderId: 'f-Invoices', uid, messageId: `<${id}@queue.test>`, tags: '|Invoices|' });
    }
    await h.server.renameMailbox('Invoices', 'Invoices 2025');
    h.server.addFolder('Invoices', { uidValidity: 8 });
    h.server.addMessage('Invoices', { messageId: '<new@queue.test>' });
    return h;
  };

  // THE regression: archiving an old invoice archived the first one of the new folder, unseen.
  it('is looked for where the folder went when its name was used again', async () => {
    const h = await reused();
    expect(await h.queue.bulkArchive('Invoices', [1, 2], ['a', 'b'])).toBe('success');
    expect(h.server.messageIdsIn('Invoices')).toEqual(['<new@queue.test>']);
    expect(h.server.messageIdsIn('Archive').sort()).toEqual(['<a@queue.test>', '<b@queue.test>']);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: the same action waits for a question that the folder's own mail, or a server without UIDVALIDITY, has no need of.
  it('is acted on by its number while that is its own', async () => {
    const h = await reused();
    await h.server.renameMailbox('Invoices 2025', 'Invoices');
    expect(await h.queue.star('Invoices', 1, 'a')).toBe('success');
    expect(h.server.flagsOf('Invoices', 1)).toEqual(['\\Flagged']);
    expect(h.server.callCount('search')).toBe(0);

    const ask = vi.spyOn(h.server, 'fetchMessagesByUID');
    vi.spyOn(h.server, 'getCurrentMailboxState').mockReturnValue(null);
    expect(await h.queue.star('Invoices', 2, 'b')).toBe('success');
    expect(ask).not.toHaveBeenCalled();
  });

  // Breaks: an action whose message nobody recorded is dropped, in a folder without a noted numbering.
  it('goes by the number when nothing says which message it was', async () => {
    const h = await reused();
    h.storage.emails.length = 0;
    expect(await h.queue.star('Invoices', 1)).toBe('success');
    expect(h.server.flagsOf('Invoices', 1)).toEqual(['\\Flagged']);
  });
});

// The change on this computer is made by the queue: once the action is on disk,
// and before the server hears of it. Made before, a quit in between left mail
// moved here only; made after, the list waited for the server.
describe('OperationQueue — the change here, between the stored action and the server', () => {
  const FILE_FAILED = new Error('database is locked');
  const setUp = async () => {
    const h = await makeHarness();
    const heard = vi.fn();
    h.queue.setOnActionFailed(heard);
    return { ...h, heard };
  };

  // Breaks: a quit right after an action leaves the change here only, or on the server only.
  it.each([
    ['one', (h: Harness, file: () => void) => h.queue.archive('INBOX', 1, undefined, { file })],
    ['many', (h: Harness, file: () => void) => h.queue.bulkArchive('INBOX', [1, 2], undefined, { file })],
  ])('is made once the action is on disk and before the server is told (%s)', async (name, act) => {
    const h = await setUp();
    const seen: Array<[number, number]> = []; // actions on disk, moves the server has heard of
    const file = vi.fn(() => { seen.push([h.storage.rows().length, h.server.callCount('moveMessages')]); });
    expect(await act(h, file)).toBe('success');
    const count = name === 'many' ? 2 : 1;
    expect(seen).toEqual([[count, 0]]);
    expect(h.server.callCount('moveMessages')).toBe(1);
    // Offline just the same.
    h.state.connected = false;
    expect(await act(h, file)).toBe('queued');
    expect(seen).toEqual([[count, 0], [count, 1]]);
  });

  // Breaks: a change that could not be made here is made on the server, and the
  // list shows the mail where it no longer is.
  it.each([
    ['one', (h: Harness, file: () => Promise<void>) => h.queue.moveToTrash('INBOX', 1, undefined, { file })],
    ['many', (h: Harness, file: () => Promise<void>) => h.queue.bulkMoveToTrash('INBOX', [1, 2], undefined, { file })],
  ])('when it cannot be made, the server is not told either (%s)', async (_name, act) => {
    const h = await setUp();
    await expect(act(h, async () => { throw FILE_FAILED; })).rejects.toBe(FILE_FAILED);
    expect(h.storage.rows()).toEqual([]);
    expect(h.server.callCount('moveMessages')).toBe(0);
    // The next action on the message does not wait for one that is over.
    expect(await h.queue.star('INBOX', 1)).toBe('success');
  });

  // Breaks: the user is told that a change did not work and sees it taken back,
  // and "Retry all" in the Outbox makes it days later.
  it.each([
    ['one', (h: Harness) => h.queue.archive('INBOX', 1, undefined, { takesBack: true })],
    ['many', (h: Harness) => h.queue.bulkArchive('INBOX', [1, 2], undefined, { takesBack: true })],
  ])('nothing is kept of a refused change that its caller takes back (%s)', async (_name, act) => {
    const h = await setUp();
    failFirst(h.server, 'moveMessages', permErr());
    await expect(act(h)).rejects.toThrow();
    expect(h.storage.rows()).toEqual([]);
    expect(h.heard).not.toHaveBeenCalled();
  });

  // Breaks: a refused change that cannot be struck off the disk is made at the
  // next start, with nothing in the Outbox that says so.
  it('is kept as a failed action when it cannot be taken back', async () => {
    const h = await setUp();
    failFirst(h.server, 'moveMessages', permErr());
    h.storage.deletePendingOperationsBatch = async () => { throw new Error('database is locked'); };
    await expect(h.queue.archive('INBOX', 1, undefined, { takesBack: true })).rejects.toThrow();
    expect(h.storage.statuses()).toEqual(['failed']);
    expect(h.heard).toHaveBeenCalledTimes(1);
  });

  // Breaks: of a bulk change that went through for most, the rest is lost without a word.
  it('keeps what is left over of a change that went through', async () => {
    const h = await setUp();
    h.storage.addFolder('Archive');
    for (const uid of [1, 2]) h.storage.addEmail({ id: `e${uid}`, folderId: 'f-INBOX', uid, messageId: null });
    h.server.expungeOnServer('INBOX', 2);
    expect(await h.queue.bulkMove('INBOX', [1, 2], 'Archive', ['e1', 'e2'], { takesBack: true })).toBe('success');
    expect(h.storage.rows().map((row) => [row.uid, row.status])).toEqual([[2, 'failed']]);
    expect(h.heard).toHaveBeenCalledTimes(1);
  });

  // Breaks: the window hears that an action failed only when it is opened anew,
  // and the number by the Outbox stays at zero.
  it('says that an action has joined the failed ones, once for a batch and not before', async () => {
    const h = await setUp();
    h.state.connected = false;
    await h.queue.bulkStar('INBOX', [1, 2, 3]);
    h.state.connected = true;
    failFirst(h.server, 'addFlags', connErr(), 1);
    await h.queue.processQueue();
    expect(h.heard).not.toHaveBeenCalled(); // the line was gone: nothing has failed
    failFirst(h.server, 'addFlags', permErr());
    for (let i = 0; i < 6; i++) await h.queue.processQueue();
    expect(h.storage.statuses()).toEqual(['failed', 'failed', 'failed']);
    expect(h.heard).toHaveBeenCalledTimes(1);
    // And one that is refused while the user waits.
    await expect(h.queue.unstar('INBOX', 1)).resolves.toBe('success');
    await expect(h.queue.star('INBOX', 2)).rejects.toThrow();
    expect(h.heard).toHaveBeenCalledTimes(2);
  });

  // Breaks: the sync engine does not pass it on, and nothing in the app hears it.
  it('reaches those who listen to the sync engine', async () => {
    const engine = new SyncEngine(makeFakeStorage() as any);
    const heard = vi.fn();
    engine.on('action-failed', heard);
    await (engine as unknown as { operationQueue: { giveUp: (ids: number[], error: unknown) => Promise<void> } }).operationQueue.giveUp([1], permErr());
    expect(heard).toHaveBeenCalledTimes(1);
  });

  // Breaks: one kind of change is stored for the server and never shown here, because the engine lost the caller's half.
  it.each([
    ['move', 'Archive'], ['copy', 'Archive'], ['moveToTrash'], ['moveToSpam'], ['archive'],
    ['bulkMove', 'Archive'], ['bulkCopy', 'Archive'], ['bulkMoveToTrash'], ['bulkMoveToSpam'], ['bulkArchive'],
    ['bulkMarkAsRead'], ['bulkMarkAsUnread'], ['bulkStar'], ['bulkUnstar'], ['bulkDelete'],
  ])('comes with %s through the sync engine', async (method, ...dest) => {
    const storage = makeFakeStorage();
    const isBulk = method.startsWith('bulk');
    const file = vi.fn(async () => {});
    const engine = new SyncEngine(storage as any) as any;
    engine.operationQueue.attachStorage(storage);
    await expect(engine[method]('INBOX', isBulk ? [1] : 1, ...dest, isBulk ? ['e1'] : 'e1', { file })).resolves.toBe('queued');
    expect(file).toHaveBeenCalledTimes(1);
  });
});

// Discarded: the server never made the change, and the list showed it as made
// for good. The app's side of this is discarded-actions.test.ts in the desktop app.
describe('OperationQueue — a discarded action is read back from the server', () => {
  const setUp = async (row: Partial<EmailRow> = {}) => {
    const h = await makeHarness();
    h.storage.addFolder('Archive', { uidValidity: 1 });
    h.storage.addFolder('Trash', { uidValidity: 1 });
    const messageId = (await h.server.withFolder('INBOX', () => h.server.fetchMessage(1)))!.envelope.messageId;
    h.storage.addEmail({ id: 'e1', folderId: 'f-INBOX', uid: 1, messageId, tags: '|INBOX|', ...row });
    const missing = vi.fn();
    h.queue.setOnMailMissing(missing);
    /** Refused until it is a failed action, then the server is itself again. */
    const refused = async (method: string, act: () => Promise<unknown>) => {
      const spy = vi.spyOn(h.server, method as 'addFlags').mockRejectedValue(permErr());
      await expect(act()).rejects.toThrow();
      spy.mockRestore();
      expect(h.storage.statuses()).toEqual(['failed']);
    };
    const discard = async (only?: number) => {
      const count = await h.queue.discardFailed(only);
      await vi.waitFor(() => expect(h.storage.rows()).toEqual([]));
      return count;
    };
    return { ...h, messageId, missing, refused, discard, email: () => h.storage.emails.find((one) => one.id === 'e1') };
  };

  // Breaks: a refused archive that is discarded stays in the Archive here, while the server has it in the Inbox.
  it('files the mail where the server has it', async () => {
    const h = await setUp();
    await h.refused('moveMessages', () => h.queue.archive('INBOX', 1, 'e1', {
      file: async () => { await h.storage.updateEmail('e1', { folderId: 'f-Archive', tags: '|Archive|' }); h.email()!.uid = null; },
    }));
    expect(await h.discard()).toBe(1);
    expect(h.email()).toMatchObject({ folderId: 'f-INBOX', uid: 1, tags: '|INBOX|' });
  });

  // Breaks: the star or read mark the server refused stays here for good.
  it.each([
    ['star', 'addFlags', '|INBOX|starred|', '|INBOX|'],
    ['markAsRead', 'addFlags', '|INBOX|read|', '|INBOX|'],
  ] as const)('takes the mark off the server does not have (%s)', async (method, command, tags, after) => {
    const h = await setUp({ tags });
    await h.refused(command, () => h.queue[method]('INBOX', 1, 'e1'));
    await h.discard();
    expect(h.email()!.tags).toBe(after);
  });

  // Breaks: mail deleted forever here, which the server kept, stays away until the folder is read anew.
  it('has a mail brought back that is gone here', async () => {
    const h = await setUp();
    await h.refused('addFlags', () => h.queue.delete('INBOX', 1));
    await h.storage.deleteEmails(['e1']);
    await h.discard();
    expect(h.missing).toHaveBeenCalledExactlyOnceWith('INBOX', h.messageId);
  });

  // Breaks: nobody fetches that mail, or a database that is busy at that moment ends the app's main process.
  it('has the sync engine fetch it, and outlives a database that is busy', async () => {
    const storage = makeFakeStorage();
    const engine = new SyncEngine(storage as any);
    const { onMailMissing } = (engine as any).operationQueue as { onMailMissing: (path: string, messageId: string) => void };
    const search = vi.spyOn(engine, 'serverSearch').mockResolvedValueOnce({ matched: 1, alreadyLocal: 0, inserted: 1 })
      .mockResolvedValueOnce({ matched: 1, alreadyLocal: 1, inserted: 0 }).mockRejectedValueOnce(new Error('busy'));
    const logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
    const warned = () => logs.containing('Could not bring back a message');
    for (let i = 0; i < 3; i++) onMailMissing('INBOX', '<m@x>');
    await vi.waitFor(() => expect(warned()).toHaveLength(1));
    logs.stop();
    expect(search).toHaveBeenCalledWith('INBOX', { header: [{ name: 'Message-ID', value: 'm@x' }] }, { maxFetch: 5 });
    expect(await engine.discardFailedOperations()).toBe(0);
  });

  // Breaks: what was never about a mail in a folder (a category) is asked about, or a queue without a database answers "done".
  it('asks nothing about an action the server cannot answer for', async () => {
    const h = await setUp();
    const id = await h.storage.savePendingOperation({ type: 'createCategoryFolder', folderPath: 'INBOX', uid: 0, retryCount: 0 });
    await h.storage.markPendingOperationFailed(id, 'refused');
    h.state.connected = false;
    expect(await h.queue.discardFailed(id)).toBe(1);
    expect(h.storage.rows()).toEqual([]);
    expect(await h.queue.discardFailed(id)).toBe(0);
    await expect(new OperationQueue().discardFailed()).rejects.toThrow('not initialized');
  });

  // Breaks: a folder the server lost is taken for an empty one, and its mail is thrown away here.
  it('leaves the mail as it is while a folder that may hold it cannot be read', async () => {
    const h = await setUp();
    await h.refused('moveMessages', () => h.queue.bulkMove('INBOX', [1], 'Archive', ['e1'], {
      file: async () => { await h.storage.updateEmail('e1', { folderId: 'f-Archive', tags: '|Archive|' }); },
    }));
    const select = h.server.selectFolder.bind(h.server);
    await select('Archive');
    vi.spyOn(h.server, 'selectFolder').mockImplementation(async (path) => {
      if (path === 'INBOX') throw permErr('NO [SERVERBUG] cannot open');
      return select(path);
    });
    await h.discard();
    expect(h.email()).toMatchObject({ folderId: 'f-Archive', tags: '|Archive|' });
  });

  // Breaks: another device filed the mail since, and Discard shows it where it no longer is.
  it('looks in the other folders for a mail that is in none of the likely ones', async () => {
    const h = await setUp();
    h.storage.addFolder('Projects', { uidValidity: 1 });
    h.server.addFolder('Projects');
    await h.refused('moveMessages', () => h.queue.archive('INBOX', 1, 'e1', {
      file: async () => { await h.storage.updateEmail('e1', { folderId: 'f-Archive', tags: '|Archive|' }); },
    }));
    h.server.expungeOnServer('INBOX', 1);
    const uid = h.server.addMessage('Projects', { messageId: h.messageId });
    await h.discard();
    expect(h.email()).toMatchObject({ folderId: 'f-Projects', uid, tags: '|Projects|' });
  });

  // Breaks: mail the server has nowhere stays in the list for good; or this
  // computer's own copy, which the server never had, is thrown away.
  it.each([[9, 0], [0, 1]])('takes away a mail the server has nowhere, and only that (number here: %s)', async (uid, left) => {
    const h = await setUp();
    await h.refused('moveMessages', () => h.queue.archive('INBOX', 1, 'e1', {
      file: async () => { await h.storage.updateEmail('e1', { folderId: 'f-Archive', uid, tags: '|Archive|' }); },
    }));
    h.server.expungeOnServer('INBOX', 1);
    await h.discard();
    expect(h.storage.emails).toHaveLength(left);
  });

  // Breaks: mail without a Message-ID keeps the refused change for good, or gets
  // the marks of another mail once its folder is numbered anew.
  it.each([
    ['by its row', true, false, '|INBOX|'],
    ['by its old number', false, false, '|INBOX|'],
    ['not once the folder is numbered anew', true, true, '|INBOX|starred|'],
  ])('finds mail without a Message-ID %s', async (_name, namesRow, isRenumbered, tags) => {
    const h = await setUp({ messageId: null, tags: '|INBOX|starred|' });
    const id = await h.storage.savePendingOperation({
      type: 'markStarred', folderPath: 'INBOX', uid: 1, data: namesRow ? { emailIdsByUid: { 1: 'e1' } } : null, retryCount: 0, uidValidity: 1,
    });
    await h.storage.markPendingOperationFailed(id, 'refused');
    if (isRenumbered) h.server.bumpUidValidity('INBOX');
    await h.discard();
    expect(h.email()!.tags).toBe(tags);
  });

  // Breaks: a snoozed mail turns read; a star that another action is about flickers.
  it('leaves alone what is the user\'s wish or another action\'s', async () => {
    const h = await setUp({ tags: '|INBOX|snoozed|' });
    h.server.setFlagsOnServer('INBOX', 1, ['\\Seen', '\\Flagged']);
    await h.refused('removeFlags', () => h.queue.markAsUnread('INBOX', 1, 'e1'));
    await h.discard();
    expect(h.email()!.tags).toBe('|INBOX|snoozed|');

    // Two refused changes of one star: the one that is left is what the list shows.
    const spy = vi.spyOn(h.server, 'removeFlags').mockRejectedValue(permErr());
    await expect(h.queue.unstar('INBOX', 1, 'e1')).rejects.toThrow();
    spy.mockRestore();
    const other = await h.storage.savePendingOperation({ type: 'markStarred', folderPath: 'INBOX', uid: 1, retryCount: 0, uidValidity: 1, messageId: h.messageId });
    await h.storage.markPendingOperationFailed(other, 'refused');
    await h.queue.discardFailed(other);
    await vi.waitFor(() => expect(h.storage.statuses()).toEqual(['failed']));
    expect(h.email()!.tags).toBe('|INBOX|snoozed|');
  });

  // Breaks: Discard and Retry pressed in one moment lose the change.
  it('does not discard one that is being repeated', async () => {
    const h = await setUp();
    await h.refused('addFlags', () => h.queue.star('INBOX', 1, 'e1'));
    h.state.connected = false;
    const [{ id }] = h.storage.rows();
    const list = h.storage.getFailedOperations.bind(h.storage);
    h.storage.getFailedOperations = async () => { const rows = await list(); await h.storage.resetFailedOperation(id); return rows; };
    expect(await h.queue.discardFailed(id)).toBe(0);
    expect(h.storage.rows().map((row) => row.type)).toEqual(['markStarred']);
  });

  // Breaks: a question the server refuses comes back as a failed action the user never made.
  it('lets go of a question the server will not answer, and repeats one that got no answer', async () => {
    const h = await setUp({ tags: '|INBOX|starred|' });
    await h.refused('addFlags', () => h.queue.star('INBOX', 1, 'e1'));
    h.state.connected = false;
    await h.queue.discardFailed();
    h.state.connected = true;
    const lookup = vi.spyOn(h.server, 'fetchFlagsOnly').mockRejectedValueOnce(connErr());
    await h.queue.processQueue();
    expect(h.storage.rows().map((row) => row.type)).toEqual(['readBack']);
    lookup.mockRestore();
    // This storage cannot list rows (an older one): nothing can be shown, and nothing is left behind.
    const { getRowIdentities } = h.storage;
    h.storage.getRowIdentities = undefined as never;
    await h.queue.processQueue();
    expect(h.storage.rows()).toEqual([]);
    expect(h.email()!.tags).toBe('|INBOX|starred|');
    h.storage.getRowIdentities = getRowIdentities;

    await h.refused('addFlags', () => h.queue.star('INBOX', 1, 'e1'));
    h.storage.getFolders = async () => { throw permErr('cannot read'); };
    await h.queue.discardFailed();
    await vi.waitFor(() => expect(h.storage.rows()).toEqual([]));
  });
});

// A server without the MOVE command is sent a COPY and then a delete.
describe('OperationQueue — a move whose line is cut half way', () => {
  const setUp = async () => {
    const h = await makeHarness();
    h.storage.addFolder('Archive', { uidValidity: 1 });
    const messageIds: string[] = [];
    for (const uid of [1, 2]) {
      const messageId = (await h.server.withFolder('INBOX', () => h.server.fetchMessage(uid)))!.envelope.messageId;
      messageIds.push(messageId);
      h.storage.addEmail({ id: `e${uid}`, folderId: 'f-INBOX', uid, messageId, tags: '|INBOX|' });
    }
    return { ...h, messageIds };
  };
  const cutAfterCopy = (h: Harness) => vi.spyOn(h.server, 'moveMessages').mockImplementationOnce(async (uids, dest) => {
    await h.server.copyMessages(uids, dest);
    throw connErr();
  });

  // Breaks: archived over a bad line, the mail is in the archive twice.
  it.each([[[1]], [[1, 2]]])('is finished, not made again (%j)', async (uids) => {
    const h = await setUp();
    cutAfterCopy(h);
    expect(await h.queue.bulkArchive('INBOX', uids, uids.map((uid) => `e${uid}`))).toBe('queued');
    await h.queue.processQueue();
    expect(h.server.messageIdsIn('Archive')).toEqual(h.messageIds.slice(0, uids.length));
    expect(h.server.uidsIn('INBOX')).toEqual([1, 2, 3].filter((uid) => !uids.includes(uid)));
    expect(h.storage.rows()).toEqual([]);
    expect(h.storage.emails.slice(0, uids.length).map((email) => email.uid)).toEqual(h.server.uidsIn('Archive'));
  });

  // Breaks: only some of the mails were copied before the cut, and the others are deleted without a copy.
  it('copies the ones the first try did not get to', async () => {
    const h = await setUp();
    vi.spyOn(h.server, 'moveMessages').mockImplementationOnce(async (_uids, dest) => {
      await h.server.copyMessages([1], dest);
      throw connErr();
    });
    await h.queue.bulkArchive('INBOX', [1, 2], ['e1', 'e2']);
    await h.queue.processQueue();
    expect([...h.server.messageIdsIn('Archive')].sort()).toEqual([...h.messageIds].sort());
    expect(h.server.uidsIn('INBOX')).toEqual([3]);
  });

  // Breaks: a note that cannot be kept on disk stops the move.
  it('holds the note for this session when the disk refuses it', async () => {
    const h = await setUp();
    h.storage.notePendingOperations.mockRejectedValue(new Error('database is locked'));
    cutAfterCopy(h);
    await h.queue.bulkArchive('INBOX', [1], ['e1']);
    await h.queue.processQueue();
    expect(h.server.messageCount('Archive')).toBe(1);
  });

  // Breaks: the app is closed after the cut, or the action is repeated from the
  // Outbox later, and the mail is there twice after all: what the first try noted
  // is on the disk, and has to be read from there.
  it.each<[string, 'pending' | 'failed', 'loadFromStorage' | 'retryFailed', 'bulkArchive' | 'bulkCopy', number[]]>([
    ['a move at the next start', 'pending', 'loadFromStorage', 'bulkArchive', [3]],
    ['a copy at the next start', 'pending', 'loadFromStorage', 'bulkCopy', [1, 2, 3]],
    ['a move by Retry, after a start', 'failed', 'retryFailed', 'bulkArchive', [3]],
  ])('is finished, not made again: %s', async (_when, status, goOn, act, leftInInbox) => {
    const h = await setUp();
    const cut = act === 'bulkCopy' ? 'copyMessages' : 'moveMessages';
    const copy = h.server.copyMessages.bind(h.server);
    vi.spyOn(h.server, cut).mockImplementationOnce(async (uids, dest) => { await copy(uids, dest); throw connErr(); });
    const outcome = act === 'bulkCopy'
      ? h.queue.bulkCopy('INBOX', [1, 2], 'Archive', ['e1', 'e2']) : h.queue.bulkArchive('INBOX', [1, 2], ['e1', 'e2']);
    expect(await outcome).toBe('queued');
    for (const row of h.storage.rows()) row.status = status;

    const fresh = new OperationQueue();
    fresh.initialize({ client: h.server as any, storage: h.storage as any, isConnected: () => true, isSyncing: () => false });
    await fresh[goOn]();
    await fresh.processQueue();

    expect(h.server.messageIdsIn('Archive')).toEqual(h.messageIds);
    expect(h.server.uidsIn('INBOX')).toEqual(leftInInbox);
    expect(h.storage.rows()).toEqual([]);
  });

  // Breaks: a server that gives no usable number, or none at all, gets no moves;
  // or a line that is cut at this question makes the action a failed one.
  it('moves without the note when the server cannot give one, and waits when the line is cut', async () => {
    const h = await setUp();
    const status = vi.spyOn(h.server, 'getFolderStatus').mockResolvedValueOnce({ uidNext: 0, messages: 0, uidValidity: 0, unseen: 0 });
    expect(await h.queue.bulkArchive('INBOX', [1], ['e1'])).toBe('success');
    status.mockRejectedValueOnce(permErr());
    expect(await h.queue.bulkArchive('INBOX', [2], ['e2'])).toBe('success');
    expect(h.storage.notePendingOperations).not.toHaveBeenCalled();
    status.mockRejectedValueOnce(connErr());
    expect(await h.queue.bulkArchive('INBOX', [3])).toBe('queued');
    expect(h.server.messageCount('INBOX')).toBe(1);
  });

  // Breaks: the archive cannot be searched for the earlier copy, and the move fails for good or never ends.
  it('is made whole when the folder cannot be asked for an earlier copy, and waits when the line is cut there', async () => {
    const h = await setUp();
    cutAfterCopy(h);
    await h.queue.bulkArchive('INBOX', [1], ['e1']);
    const search = vi.spyOn(h.server, 'search').mockRejectedValueOnce(connErr());
    await h.queue.processQueue();
    expect(h.storage.statuses()).toEqual(['pending']);
    search.mockRejectedValueOnce(permErr());
    await h.queue.processQueue();
    expect(h.storage.rows()).toEqual([]);
    expect(h.server.uidsIn('INBOX')).toEqual([2, 3]);
  });
});

// A row can hold a number that names another mail now: an older version wrote it.
describe('OperationQueue — a remembered number that is another mail\'s', () => {
  const setUp = async () => {
    const h = await makeHarness();
    h.storage.addFolder('Archive', { uidValidity: 1 });
    const fetched = await h.server.withFolder('INBOX', () => h.server.fetchMessage(3));
    // The row of message 3 says it is number 1.
    h.storage.addEmail({ id: 'e3', folderId: 'f-INBOX', uid: 1, messageId: fetched!.envelope.messageId, tags: '|INBOX|' });
    return { ...h, messageId: fetched!.envelope.messageId };
  };

  // Breaks: "Move to folder" moves a mail the user did not choose.
  it('moves the mail that was chosen', async () => {
    const h = await setUp();
    expect(await h.queue.bulkMove('INBOX', [1], 'Archive', ['e3'])).toBe('success');
    expect(h.server.messageIdsIn('Archive')).toEqual([h.messageId]);
    expect(h.server.uidsIn('INBOX')).toEqual([1, 2]);
    expect(h.storage.emails[0]).toMatchObject({ uid: h.server.uidsIn('Archive')[0] });
  });

  // Breaks: a server that will not list the mails gets no moves; one line that is cut makes a failed action.
  it('goes by the number when the server will not say, and waits when the line is cut', async () => {
    const h = await setUp();
    h.storage.emails[0]!.uid = 3;
    const ask = vi.spyOn(h.server, 'fetchMessagesByUID').mockRejectedValueOnce(connErr());
    expect(await h.queue.bulkMove('INBOX', [3], 'Archive', ['e3'])).toBe('queued');
    ask.mockRejectedValueOnce(permErr());
    await h.queue.processQueue();
    expect(h.server.messageIdsIn('Archive')).toEqual([h.messageId]);
  });
});

// The app was closed after a move was stored and before every row was filed.
describe('OperationQueue — the rows of an interrupted move', () => {
  // Breaks: after the start the mail is in the new folder on the server and still in the old one here.
  it.each([
    ['still has its old number', { uid: 1 }, { folderId: 'f-Archive', tags: '|Archive|' }],
    ['was filed elsewhere by the user since', { uid: null, folderId: 'f-Trash', tags: '|Trash|' }, { folderId: 'f-Trash', tags: '|Trash|' }],
  ])('follow the server when the row %s', async (_name, row, after) => {
    const h = await makeHarness();
    h.storage.addFolder('Archive', { uidValidity: 1 });
    h.storage.addFolder('Trash', { uidValidity: 1 });
    const messageId = (await h.server.withFolder('INBOX', () => h.server.fetchMessage(1)))!.envelope.messageId;
    h.storage.addEmail({ id: 'e1', folderId: 'f-INBOX', messageId, tags: '|INBOX|', ...row } as EmailRow);
    await h.storage.savePendingOperation({ type: 'move', folderPath: 'INBOX', uid: 1, data: { destPath: 'Archive', emailIdsByUid: { 1: 'e1' } }, retryCount: 0, uidValidity: 1, messageId });
    const changed: string[] = [];
    h.queue.setOnFolderChanged((path) => changed.push(path));
    await h.queue.loadFromStorage();
    await h.queue.processQueue();
    expect(h.server.messageIdsIn('Archive')).toEqual([messageId]);
    expect(h.storage.emails[0]).toMatchObject(after);
    if (row.uid) expect(changed).toEqual(expect.arrayContaining(['INBOX', 'Archive']));
  });

  // Breaks: a database that is busy at that moment turns a move that was made into a failed one.
  it('do not make a failed action of a move that was made', async () => {
    const h = await makeHarness();
    h.storage.addFolder('Archive', { uidValidity: 1 });
    h.storage.addEmail({ id: 'e1', folderId: 'f-INBOX', uid: 1, messageId: null, tags: '|INBOX|' });
    await h.storage.savePendingOperation({ type: 'move', folderPath: 'INBOX', uid: 1, data: { destPath: 'Archive', emailIdsByUid: { 1: 'e1' } }, retryCount: 0, uidValidity: 1 });
    await h.queue.loadFromStorage();
    h.storage.getRowIdentities = async () => { throw new Error('database is locked'); };
    await h.queue.processQueue();
    expect(h.server.messageCount('Archive')).toBe(1);
    expect(h.storage.rows()).toEqual([]);
  });
});

// Breaks: the queue sends over the connection that waits for new mail, and an action in
// another folder leaves it there. Nobody is told, and new mail stays unseen until the next sync.
describe('the connection that waits for new mail is given back', () => {
  const running = async (acquireConnection?: () => Promise<{ client: any; release: () => void; poison: () => void } | null>) => {
    const free = vi.fn();
    return { ...await makeHarness({ onConnectionFree: free, acquireConnection }), free };
  };

  it('after an action, after several at once, and after what waited', async () => {
    const { queue, state, free } = await running();
    await queue.move('INBOX', 1, 'Archive');
    expect(free).toHaveBeenCalledTimes(1);
    await queue.bulkMarkAsRead('INBOX', [2, 3]);
    expect(free).toHaveBeenCalledTimes(2);
    state.connected = false;
    await queue.bulkStar('INBOX', [2]);
    await queue.bulkMarkAsUnread('INBOX', [3]);
    expect(free).toHaveBeenCalledTimes(2);
    state.connected = true;
    expect(await queue.processQueue()).toEqual({ success: 2, failed: 0 });
    expect(free).toHaveBeenCalledTimes(3); // once, not after every action
  });

  it('after an action the server refused', async () => {
    const { queue, server, free } = await running();
    failFirst(server, 'addFlags', new Error('NO not permitted'));
    await queue.bulkMarkAsRead('INBOX', [2, 3]).catch(() => undefined);
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('only when the last of two actions is done', async () => {
    const { queue, server, free } = await running();
    const release = gate(server, 'addFlags');
    const release2 = gate(server, 'removeFlags');
    const both = [queue.bulkMarkAsRead('INBOX', [2]), queue.bulkMarkAsUnread('INBOX', [3])];
    release();
    await both[0];
    expect(free).not.toHaveBeenCalled();
    release2();
    await both[1];
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('and is left alone by a read mark that went over a spare one', async () => {
    const spare = await makeServer();
    const { queue, free } = await running(async () => ({ client: spare, release: () => {}, poison: () => {} }));
    await queue.markAsRead('INBOX', 2);
    expect(free).not.toHaveBeenCalled();
  });
});
