import { describe, expect, it, vi } from 'vitest';

import { ImapFlowClient } from '../../../src/imap/imapflow-client';

/**
 * What breaks if this file fails: a permanent delete removes OTHER mail.
 *
 * ImapFlow's `messageDelete(uids, { uid: true })` sends `UID EXPUNGE <uids>`
 * only when the connection advertises UIDPLUS. Without it, it silently sends a
 * plain EXPUNGE, which purges every message marked \Deleted in the mailbox —
 * including ones another client marked and kept. And it reports a refused
 * command as `false`, not a throw, so a caller that ignores the result thinks
 * the delete happened. `expungeUids` is the strict form the operation queue
 * relies on: it refuses rather than fall back, and fails loudly.
 */

interface Internals {
  client: unknown;
  connectionState: string;
  currentFolder: string | null;
}

function makeClient(capabilities: string[], result: boolean | undefined = true, flaggedDeleted: number[] = []) {
  const client = new ImapFlowClient();
  const messageDelete = vi.fn(async (_uids: number[], _opts?: unknown) => result);
  const messageFlagsAdd = vi.fn(async () => true);
  const messageFlagsRemove = vi.fn(async () => true);
  // SEARCH DELETED answers what is marked: the given others plus whatever was flagged.
  const marked = new Set<number>(flaggedDeleted);
  messageFlagsAdd.mockImplementation(async (uids: number[], flags: string[]) => { if (flags.includes('\\Deleted')) uids.forEach((u) => marked.add(u)); return true; });
  messageFlagsRemove.mockImplementation(async (uids: number[], flags: string[]) => { if (flags.includes('\\Deleted')) uids.forEach((u) => marked.delete(u)); return true; });
  const search = vi.fn(async (query: { deleted?: boolean }) => (query.deleted ? [...marked] : []));
  const inner = {
    usable: true,
    mailbox: { path: 'INBOX', exists: 3 },
    capabilities: new Map(capabilities.map((c) => [c, true])),
    stats: () => ({ sent: 0, received: 0 }),
    messageDelete,
    messageFlagsAdd,
    messageFlagsRemove,
    search,
    close: vi.fn(),
  };
  (client as unknown as Internals).client = inner;
  (client as unknown as Internals).connectionState = 'selected';
  (client as unknown as Internals).currentFolder = 'INBOX';
  (client as unknown as { capabilities: string[] }).capabilities = capabilities.map((c) => c.toUpperCase());
  return { client, messageDelete, messageFlagsAdd, messageFlagsRemove };
}

describe('ImapFlowClient.expungeUids — exactly these UIDs, or nothing', () => {
  it('sends a UID-addressed delete of exactly the given UIDs when the server has UIDPLUS', async () => {
    const { client, messageDelete } = makeClient(['IMAP4rev1', 'UIDPLUS']);
    await client.expungeUids([4, 9]);
    expect(messageDelete).toHaveBeenCalledWith([4, 9], { uid: true });
  });

  // Without UIDPLUS the library would fall back to a mailbox-wide EXPUNGE.
  it('refuses without UIDPLUS and sends nothing', async () => {
    const { client, messageDelete } = makeClient(['IMAP4rev1']);
    await expect(client.expungeUids([4])).rejects.toMatchObject({ code: 'UIDPLUS_REQUIRED' });
    expect(messageDelete).not.toHaveBeenCalled();
  });

  // A refused STORE or EXPUNGE comes back as false: the queue must see a failure.
  it('throws when the server refused the delete', async () => {
    const { client } = makeClient(['UIDPLUS'], false);
    await expect(client.expungeUids([4])).rejects.toMatchObject({ code: 'EXPUNGE_FAILED' });
  });

  it('does nothing for an empty list', async () => {
    const { client, messageDelete } = makeClient(['UIDPLUS']);
    await client.expungeUids([]);
    expect(messageDelete).not.toHaveBeenCalled();
  });
});

// The drafts paths call deleteAndExpunge. It used ImapFlow's messageDelete
// directly: a plain mailbox-wide EXPUNGE without UIDPLUS, and `false` on a
// refusal that nobody checked — so a failed draft delete read as done.
describe('ImapFlowClient.deleteAndExpunge — exact, and loud on failure', () => {
  it('with UIDPLUS: one UID-addressed delete of exactly the given UIDs', async () => {
    const { client, messageDelete } = makeClient(['UIDPLUS']);
    await client.deleteAndExpunge([4]);
    expect(messageDelete).toHaveBeenCalledTimes(1);
    expect(messageDelete).toHaveBeenCalledWith([4], { uid: true });
  });

  it('reports a refused delete instead of returning as if it happened', async () => {
    const { client } = makeClient(['UIDPLUS'], false);
    await expect(client.deleteAndExpunge([4])).rejects.toMatchObject({ code: 'EXPUNGE_FAILED' });
  });

  // Without UIDPLUS the EXPUNGE is mailbox-wide: the message another client
  // marked deleted (9) is unmarked for it and marked again, so only 4 goes.
  it('without UIDPLUS: other \\Deleted mail is kept out of the EXPUNGE and marked again', async () => {
    const { client, messageDelete, messageFlagsAdd, messageFlagsRemove } = makeClient(['IMAP4rev1'], true, [9]);
    await client.deleteAndExpunge([4]);
    expect(messageFlagsRemove).toHaveBeenCalledWith([9], ['\\Deleted'], { uid: true });
    expect(messageDelete).toHaveBeenCalledTimes(1);
    expect(messageDelete).toHaveBeenCalledWith([4], { uid: true }); // only 4 was marked at EXPUNGE time
    expect(messageFlagsAdd).toHaveBeenLastCalledWith([9], ['\\Deleted'], { uid: true });
  });

  it('without UIDPLUS: a refused EXPUNGE is reported', async () => {
    const { client } = makeClient(['IMAP4rev1'], false);
    await expect(client.deleteAndExpunge([4])).rejects.toMatchObject({ code: 'EXPUNGE_FAILED' });
  });
});
