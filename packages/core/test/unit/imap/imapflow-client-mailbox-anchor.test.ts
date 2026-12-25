import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { ImapFlowClient } from '../../../src/imap/imapflow-client';

/**
 * A whole-mailbox enumeration answers with bare UIDs — there is no mailbox in the
 * reply. The caller decides which folder those UIDs belong to, and then DELETES
 * every local row missing from the set. So the only thing standing between a
 * re-selected connection and mass deletion is this client proving that the answer
 * came from the mailbox the caller asked about.
 *
 * On 2026-09-13 it did not. `ensureCurrentFolder()` checked only the client's own
 * `currentFolder` bookkeeping field, which a recycled pooled connection leaves
 * stale-but-non-null. A 917-message folder was enumerated as INBOX's 24,662 UIDs,
 * every completeness guard downstream passed (a wrong list that is LARGER than
 * the folder defeats all of them), and 410 live messages were deleted.
 *
 * These pin the anchor at all three instants it has to hold: before the command,
 * after the round-trip, and — for a chunked enumeration — between chunks.
 */

interface Internals {
  client: unknown;
  connectionState: string;
  currentFolder: string | null;
}

type FakeMailbox = { path: string; uidNext?: number; exists?: number };

/** A connected client whose live mailbox the test can move under it. */
function makeClient(mailbox: FakeMailbox | null, overrides: Record<string, unknown> = {}) {
  const client = new ImapFlowClient();
  const inner = {
    usable: true,
    mailbox,
    stats: () => ({ sent: 0, received: 0 }),
    search: vi.fn(async () => [1, 2, 3]),
    fetchAll: vi.fn(async () => [{ uid: 1, flags: new Set(['\\Seen']) }]),
    close: vi.fn(),
    ...overrides,
  };
  (client as unknown as Internals).client = inner;
  (client as unknown as Internals).connectionState = 'selected';
  (client as unknown as Internals).currentFolder = mailbox?.path ?? null;
  return { client, inner };
}

describe('ImapFlowClient — mailbox anchoring', () => {
  it('refuses to enumerate when the live mailbox is not the folder the caller named', () => {
    // THE bug, in one assertion: the caller believes it is reconciling "Interview";
    // the connection actually has INBOX open. Returning INBOX's UIDs here is what
    // deleted 410 messages.
    const { client } = makeClient({ path: 'INBOX' });
    return expect(client.fetchAllUIDs('Interview')).rejects.toThrow(/Mailbox mismatch/);
  });

  it('refuses when its own currentFolder is stale after a connection recycle', () => {
    // The recycle path: the class still thinks "Interview" is selected because
    // nothing told it otherwise, while the reused socket has INBOX open. No caller
    // passed an expected path here — the live mailbox alone must catch it.
    const { client } = makeClient({ path: 'INBOX' });
    (client as unknown as Internals).currentFolder = 'Interview';
    return expect(client.fetchAllUIDs()).rejects.toThrow(/Mailbox mismatch/);
  });

  it('refuses when no mailbox is open at all', () => {
    // A non-null currentFolder used to be accepted as proof a folder was selected.
    // An enumeration against no mailbox is not an empty folder — it is no answer.
    const { client } = makeClient(null);
    (client as unknown as Internals).currentFolder = 'Interview';
    return expect(client.fetchAllUIDs()).rejects.toThrow(/No folder selected/);
  });

  it('re-checks AFTER the round-trip, catching a re-select that lands mid-flight', async () => {
    // Checking only before the command guards the wrong instant: pooled
    // connections are recycled on op timeouts, which happens WHILE the search is
    // outstanding. The reply then describes a mailbox nobody asked about.
    const mailbox: FakeMailbox = { path: 'Interview' };
    const { client } = makeClient(mailbox, {
      search: vi.fn(async () => { mailbox.path = 'INBOX'; return [1, 2, 3]; }),
    });
    await expect(client.fetchAllUIDs('Interview')).rejects.toThrow(/Mailbox mismatch/);
  });

  it('re-checks between chunks of the fallback enumeration', async () => {
    // The chunked path splices many replies into one set. A re-select part-way
    // through would mix two mailboxes' UIDs into a single "complete" list — the
    // worst possible input to a deletion diff.
    const mailbox: FakeMailbox = { path: 'Interview', uidNext: 7000 };
    let calls = 0;
    const { client } = makeClient(mailbox, {
      search: vi.fn(async () => { throw new Error('SEARCH not supported'); }),
      fetchAll: vi.fn(async () => {
        calls += 1;
        if (calls === 2) mailbox.path = 'INBOX';
        return [{ uid: calls }];
      }),
    });
    await expect(client.fetchAllUIDs('Interview')).rejects.toThrow(/Mailbox mismatch/);
    expect(calls).toBe(2); // stopped at the chunk that moved, did not keep collecting
  });

  it('anchors the batched flag fetch too', async () => {
    // Flags are applied to local rows BY UID. Another mailbox's flags land on
    // whichever of this folder's messages happen to share a UID number — silently
    // flipping read/unread and starred on unrelated mail.
    const { client } = makeClient({ path: 'INBOX' });
    await expect(client.fetchFlagsOnly([1, 2, 3], undefined, 'Interview')).rejects.toThrow(/Mailbox mismatch/);
  });

  it('lets a matching mailbox through untouched', () => {
    // The guard must not become a reason the reconcile never runs: the ordinary
    // case still has to return the folder's UIDs.
    const { client } = makeClient({ path: 'Interview' });
    return expect(client.fetchAllUIDs('Interview')).resolves.toEqual([1, 2, 3]);
  });

  it('rejects an absent whole-mailbox SEARCH reply before deletion reconcile', async () => {
    // ImapFlow 2 can return undefined; treating it as [] would delete live mail.
    const { client } = makeClient({ path: 'Interview' }, {
      search: vi.fn(async () => undefined),
    });
    await expect(client.fetchAllUIDs('Interview')).rejects.toThrow(/returned no result/);
  });

  it('rejects an absent windowed SEARCH reply before deletion reconcile', async () => {
    // An absent window reply must leave local mail intact for the next cycle.
    const { client } = makeClient({ path: 'Interview' }, {
      search: vi.fn(async () => undefined),
    });
    await expect(client.fetchUidsSince(new Date('2026-09-01'), 'Interview')).rejects.toThrow(/returned no result/);
  });

  // ImapFlow answers a REFUSED search with false, and one with no hits with [].
  // Every test below breaks if "I could not list this mailbox" can pass for
  // "this mailbox is empty": the reconcile then deletes the user's local mail.
  it('lists the mailbox another way when SEARCH ALL is refused', async () => {
    const { client, inner } = makeClient({ path: 'Interview', uidNext: 7000, exists: 2 }, {
      search: vi.fn(async () => false),
      fetchAll: vi.fn(async (range: string) => (range.startsWith('1:') ? [{ uid: 4 }] : range.startsWith('6001:') ? [{ uid: 6500 }] : [])),
    });
    await expect(client.fetchAllUIDs('Interview')).resolves.toEqual([4, 6500]);
    expect(inner.fetchAll.mock.calls.map(([range]) => range)).toEqual(['1:3000', '3001:6000', '6001:6999']);
  });

  it('throws when the fallback is refused, or lists nothing either', async () => {
    const mailbox = { path: 'Interview', uidNext: 10, exists: 2 };
    const search = vi.fn(async () => false);
    const refused = makeClient(mailbox, { search, fetchAll: vi.fn(async () => false) });
    await expect(refused.client.fetchAllUIDs('Interview')).rejects.toMatchObject({ code: 'FETCH_UIDS_ERROR' });
    const failed = makeClient(mailbox, { search, fetchAll: vi.fn(async () => { throw new Error('NO') }) });
    await expect(failed.client.fetchAllUIDs('Interview')).rejects.toThrow();
    // One refused chunk among good ones: a partial set reads as deletions.
    const partial = makeClient({ ...mailbox, uidNext: 7000 }, { search, fetchAll: vi.fn(async (range: string) => (range.startsWith('3001') ? false : [{ uid: 4 }])) });
    await expect(partial.client.fetchAllUIDs('Interview')).rejects.toMatchObject({ code: 'FETCH_UIDS_ERROR' });
    const nothing = makeClient(mailbox, { search, fetchAll: vi.fn(async () => []) });
    await expect(nothing.client.fetchAllUIDs('Interview')).rejects.toThrow(/listed no messages/);
  });

  // A dropped connection also answers false: asking again on it is pointless,
  // and the caller has to hear that the connection is what failed.
  it('throws at once when the connection went away during SEARCH ALL', async () => {
    const { client, inner } = makeClient({ path: 'Interview', uidNext: 10, exists: 2 });
    inner.search.mockImplementation(async () => { inner.usable = false; return false as never; });
    await expect(client.fetchAllUIDs('Interview')).rejects.toThrow();
    expect(inner.fetchAll).not.toHaveBeenCalled();
  });

  it('believes an empty answer only when the mailbox itself reports 0 messages', async () => {
    const search = vi.fn(async () => []);
    const fetchAll = vi.fn(async () => []);
    const empty = makeClient({ path: 'Interview', uidNext: 10, exists: 0 }, { search, fetchAll });
    await expect(empty.client.fetchAllUIDs('Interview')).resolves.toEqual([]);
    expect(fetchAll).not.toHaveBeenCalled();
    // A refused search over an empty mailbox: the fallback's "none" is true too.
    const refused = makeClient({ path: 'Interview', uidNext: 1, exists: 0 }, { search: vi.fn(async () => false), fetchAll });
    await expect(refused.client.fetchAllUIDs('Interview')).resolves.toEqual([]);
    const full = makeClient({ path: 'Interview', uidNext: 10, exists: 5 }, { search, fetchAll });
    await expect(full.client.fetchAllUIDs('Interview')).rejects.toThrow(/listed no messages/);
    // No EXISTS from the server is no proof of an empty mailbox either.
    const unknown = makeClient({ path: 'Interview' }, { search, fetchAll });
    await expect(unknown.client.fetchAllUIDs('Interview')).rejects.toThrow(/listed no messages/);
  });

  // The fallback with no known upper bound is one more place the mailbox can
  // move under the answer.
  it('anchors the unbounded fallback to the mailbox it was asked for', async () => {
    const mailbox: FakeMailbox = { path: 'Interview', exists: 2 };
    const { client } = makeClient(mailbox, {
      search: vi.fn(async () => false),
      fetchAll: vi.fn(async () => { mailbox.path = 'INBOX'; return [{ uid: 99 }]; }),
    });
    await expect(client.fetchAllUIDs('Interview')).rejects.toThrow(/Mailbox mismatch/);
  });

  it('throws for a refused windowed SEARCH, and accepts a window with no mail in it', async () => {
    const since = new Date('2026-09-01');
    const refused = makeClient({ path: 'Interview', exists: 5 }, { search: vi.fn(async () => false) });
    await expect(refused.client.fetchUidsSince(since, 'Interview')).rejects.toMatchObject({ code: 'FETCH_UIDS_SINCE_ERROR' });
    const quiet = makeClient({ path: 'Interview', exists: 5 }, { search: vi.fn(async () => []) });
    await expect(quiet.client.fetchUidsSince(since, 'Interview')).resolves.toEqual([]);
  });

  // "Not in Sent yet" from this map uploads a second copy of a sent message.
  it('throws instead of an empty Message-ID map for a mailbox that has messages', async () => {
    const full = makeClient({ path: 'Sent', exists: 5 }, { fetchAll: vi.fn(async () => []) });
    await expect(full.client.fetchMessageIdToUidMap('Sent')).rejects.toThrow(/listed no messages/);
    const refused = makeClient({ path: 'Sent', exists: 5 }, { fetchAll: vi.fn(async () => undefined) });
    await expect(refused.client.fetchMessageIdToUidMap('Sent', { recent: 3 })).rejects.toMatchObject({ code: 'FETCH_UIDS_ERROR' });
    const empty = makeClient({ path: 'Sent', exists: 0 }, { fetchAll: vi.fn(async () => []) });
    await expect(empty.client.fetchMessageIdToUidMap('Sent')).resolves.toEqual(new Map());
    const found = makeClient({ path: 'Sent', exists: 1 }, { fetchAll: vi.fn(async () => [{ uid: 3, envelope: { messageId: '<A@x>' } }, { uid: 0 }]) });
    await expect(found.client.fetchMessageIdToUidMap('Sent')).resolves.toEqual(new Map([['a@x', 3]]));
    // The listing that decides whether mail is gone from the server: the same rule.
    await expect(full.client.fetchMessageIdToUidsMap('Sent')).rejects.toThrow(/listed no messages/);
  });

  it('rejects a STATUS command without mailbox data', async () => {
    // A missing STATUS response is not proof of an empty folder.
    const { client } = makeClient({ path: 'Interview' }, {
      status: vi.fn(async () => false),
    });
    await expect(client.getFolderStatus('Interview')).rejects.toThrow(/returned no mailbox data/);
  });

  it('reports uidNext in the live mailbox state', () => {
    // The downstream provenance guard needs it: nothing in a folder can carry a
    // UID at or above its own UIDNEXT.
    const { client } = makeClient({ path: 'Interview', uidNext: 986, exists: 917 });
    expect(client.getCurrentMailboxState()).toMatchObject({ path: 'Interview', uidNext: 986, exists: 917 });
  });
});

describe('ImapFlowClient — what the watch hears of other folders', () => {
  /** The watching connection of an account without a pool: it does the other jobs, too. */
  async function watchInbox() {
    const server = new EventEmitter();
    const { client } = makeClient({ path: 'INBOX' }, { on: server.on.bind(server) });
    (client as unknown as { capabilities: string[] }).capabilities = ['IDLE', 'QRESYNC'];
    const heard: unknown[] = [];
    await client.startIdle((event) => heard.push(event));
    return { server, heard };
  }

  // Breaks: a mail deleted in the Inbox on the phone stays in the list until the next sync.
  it('says which mail of the watched folder is gone', async () => {
    const { server, heard } = await watchInbox();
    server.emit('expunge', { path: 'INBOX', uid: 7, vanished: true });
    expect(heard).toEqual([{ type: 'expunge', seqNo: undefined, uid: 7 }]);
  });

  // Breaks: a draft thrown away, or mail deleted from a folder, takes the Inbox mail
  // that happens to have the same UID out of the list, on a server with QRESYNC.
  it('does not take the UID of a mail gone from another folder for one of its own', async () => {
    const { server, heard } = await watchInbox();
    server.emit('expunge', { path: 'Drafts', uid: 7, vanished: true });
    expect(heard).toEqual([{ type: 'expunge', seqNo: undefined, uid: undefined }]);
  });
});
