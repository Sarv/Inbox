import { describe, expect, it, vi } from 'vitest';

import { SyncEngine } from '../../../src/imap/sync-engine';
import { isDeferredFetchError } from '../../../src/utils/deferred-fetch-error';
import { TimeoutError } from '../../../src/utils/timeout';

/** `fetchHeaderMessages`: the header backfill's read, and the one-time check for files that were never listed. */
function fixture() {
  const client = {
    selectFolder: vi.fn(async () => undefined),
    fetchMessagesByUID: vi.fn(async (uids: number[], _options: Record<string, boolean>) => uids.map((uid) => ({ uid }))),
  };
  const engine = new SyncEngine({} as never);
  vi.spyOn(engine, 'isConnected').mockReturnValue(true);
  const pool = { isInitialized: () => true, withConnection: vi.fn(async (run: (c: typeof client) => Promise<unknown>) => run(client)) };
  Object.assign(engine as unknown as Record<string, unknown>, {
    connectionPool: pool,
    connectionManager: { client, isConnectionError: () => true },
  });
  return { engine, client, pool };
}

describe('SyncEngine.fetchHeaderMessages', () => {
  // Breaks: the search for unlisted files gets no structure and finds nothing, or
  // the header backfill starts paying for a structure it never reads.
  it('asks for the MIME structure only when told to, and never for a body', async () => {
    const { engine, client } = fixture();
    await engine.fetchHeaderMessages('INBOX', [1, 2]);
    const found = await engine.fetchHeaderMessages('INBOX', [1, 2], { bodyStructure: true });
    expect(client.fetchMessagesByUID.mock.calls.map((call) => call[1])).toEqual([
      { fetchHeaders: true, fetchBody: false, fetchBodyStructure: false },
      { fetchHeaders: true, fetchBody: false, fetchBodyStructure: true },
    ]);
    expect([...found.keys()]).toEqual([1, 2]);
  });

  // Breaks: a dropped connection throws into a background pass instead of "ask later".
  it('answers with an empty map when the connection drops', async () => {
    const { engine, pool } = fixture();
    pool.withConnection.mockRejectedValue(new Error('Connection not available'));
    expect((await engine.fetchHeaderMessages('INBOX', [1], { bodyStructure: true })).size).toBe(0);
  });

  // Breaks: a caller that remembers "nothing there" remembers it for a dropped
  // line, a slow server or a pool that is not open yet, and never asks again.
  it.each([
    ['the connection drops', new Error('Connection not available')],
    ['the fetch times out', new TimeoutError('FETCH stalled')],
    ['the server is busy', Object.assign(new Error('Command failed'), { responseStatus: 'NO', serverResponseCode: 'UNAVAILABLE' })],
    ['the server throttles', Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'Rate limit reached' })],
    ['the mailbox changed under it', new Error('Mailbox mismatch')],
  ])('says "ask later" to a caller that wants to know when %s', async (_when, failure) => {
    const { engine, pool } = fixture();
    pool.withConnection.mockRejectedValue(failure);
    await expect(engine.fetchHeaderMessages('INBOX', [1], { throwOnFailure: true })).rejects.toSatisfy(isDeferredFetchError);
  });

  it('says "ask later" without a pooled connection, and still answers plainly to one that does not', async () => {
    const { engine, pool } = fixture();
    pool.isInitialized = () => false;
    await expect(engine.fetchHeaderMessages('INBOX', [1], { throwOnFailure: true })).rejects.toSatisfy(isDeferredFetchError);
    expect((await engine.fetchHeaderMessages('INBOX', [1])).size).toBe(0);
    expect((await engine.fetchHeaderMessages('INBOX', [], { throwOnFailure: true })).size).toBe(0);
  });

  // Breaks: a folder the server will never open is asked for on every tick, for ever.
  it('passes the refusal of the server on as it came', async () => {
    const { engine, pool } = fixture();
    const refusal = Object.assign(new Error('Command failed'), { responseStatus: 'NO', serverResponseCode: 'NONEXISTENT' });
    pool.withConnection.mockRejectedValue(refusal);
    await expect(engine.fetchHeaderMessages('Old', [1], { throwOnFailure: true })).rejects.toBe(refusal);
  });
});
