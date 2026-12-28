import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it } from 'vitest';

import { ImapFlowClient } from '../../../src/imap/imapflow-client';

/**
 * A server answers OK to a STORE that names no message. What breaks if this file
 * fails: a star or a read mark on mail another device moved, or on mail this
 * connection has not been told about yet, counts as done and is lost.
 */

/** ImapFlow over one mailbox: `known` is what this session has been told of; a NOOP brings `arriving` in. */
class FakeFlow extends EventEmitter {
  usable = true;
  mailbox = { path: 'INBOX', exists: 3, uidValidity: 1 };
  capabilities = new Map([['IMAP4rev1', true]]);
  known = new Set([1, 2]);
  arriving: number[] = [];
  /** UIDs whose change the server does not report back. */
  silent = new Set<number>();
  refuseStores = false;
  sent: string[] = [];
  flagged = new Set<number>();
  search_: () => unknown = () => null;
  stats() { return { sent: 0, received: 0 }; }
  close() {}
  private store(uids: number[], on: boolean) {
    this.sent.push(`STORE ${on ? '+' : '-'} ${uids.join(',')}`);
    if (this.refuseStores) return false;
    for (const uid of uids.filter((one) => this.known.has(one))) {
      if (on) this.flagged.add(uid); else this.flagged.delete(uid);
      if (!this.silent.has(uid)) this.emit('flags', { path: 'INBOX', seq: uid, uid, flags: new Set() });
    }
    return true;
  }
  async messageFlagsAdd(uids: number[]) { return this.store(uids, true); }
  async messageFlagsRemove(uids: number[]) { return this.store(uids, false); }
  async noop() { this.sent.push('NOOP'); for (const uid of this.arriving) this.known.add(uid); }
  async search(query: { uid: string }) {
    this.sent.push(`SEARCH ${query.uid}`);
    const other = this.search_();
    if (other !== null) return other;
    return query.uid.split(',').map(Number).filter((uid) => this.known.has(uid));
  }
}

let flow: FakeFlow;
let client: ImapFlowClient;
beforeEach(() => {
  flow = new FakeFlow();
  client = new ImapFlowClient();
  Object.assign(client as unknown as Record<string, unknown>, { client: flow, connectionState: 'selected', currentFolder: 'INBOX' });
});

describe('a flag STORE says which messages it did not find', () => {
  // Breaks: every read mark costs extra round trips.
  it('costs nothing more when the server names every message', async () => {
    expect(await client.addFlags([1, 2], ['\\Seen'])).toEqual([]);
    expect(flow.sent).toEqual(['STORE + 1,2']);
    expect(flow.listenerCount('flags')).toBe(0);
  });

  // Breaks: a message the server left unnamed (its flag was set already) is taken for moved away.
  // Changed deliberately: the STORE goes out once more for it, as the server gives no
  // sign whether it knew the message when it answered.
  it('asks once about a message it was not told about, and says it again', async () => {
    flow.silent.add(2);
    expect(await client.addFlags([1, 2], ['\\Seen'])).toEqual([]);
    expect(flow.sent).toEqual(['STORE + 1,2', 'SEARCH 2', 'STORE + 2']);
  });

  // THE regression: a mail and its reply come together, the conversation is opened at once, and
  // the reply stays unread on the server and on every other device. This connection hears of the
  // reply only while it looks for it, so the first STORE changed nothing.
  it.each([['+', 'addFlags'], ['-', 'removeFlags']] as const)('sets a mark on mail this connection hears of only while looking for it (%s)', async (sign, change) => {
    if (change === 'removeFlags') flow.flagged.add(3);
    flow.search_ = () => { flow.known.add(3); return null; };
    expect(await client[change]([1, 3], ['\\Seen'])).toEqual([]);
    expect(flow.sent).toEqual([`STORE ${sign} 1,3`, 'SEARCH 3', `STORE ${sign} 3`]);
    expect(flow.flagged.has(3)).toBe(change === 'addFlags');
  });

  // Breaks: a star on mail that another device moved is reported as set.
  it('answers the ones that are not there', async () => {
    expect(await client.addFlags([1, 7], ['\\Flagged'])).toEqual([7]);
    expect(await client.removeFlags([8], ['\\Flagged'])).toEqual([8]);
    expect([...flow.flagged]).toEqual([1]);
  });

  // Breaks: mail opened the moment it arrives stays unread on the server.
  it('marks a message that this connection only now hears of', async () => {
    flow.arriving = [3];
    expect(await client.addFlags([1, 3, 9], ['\\Seen'])).toEqual([9]);
    expect(flow.sent).toEqual(['STORE + 1,3,9', 'SEARCH 3,9', 'NOOP', 'SEARCH 3,9', 'STORE + 3']);
    expect([...flow.flagged].sort()).toEqual([1, 3]);
  });

  // Breaks: a server that refuses the question makes every flag change fail, or sends the app looking for the mail.
  it('calls nothing missing when the server will not say', async () => {
    flow.search_ = () => false;
    expect(await client.addFlags([7], ['\\Seen'])).toEqual([]);
  });

  // Breaks: a lost connection counts as a flag that was set.
  it('passes a lost connection on', async () => {
    flow.search_ = () => { throw Object.assign(new Error('Connection not available'), { code: 'NoConnection' }); };
    await expect(client.addFlags([7], ['\\Seen'])).rejects.toThrow('Connection not available');
    expect(flow.listenerCount('flags')).toBe(0);
  });

  // Breaks: a refused change is reported as made, on the first try or on the one after the NOOP.
  it('fails when a STORE is refused, the repeated one too', async () => {
    flow.refuseStores = true;
    await expect(client.addFlags([1], ['\\Seen'])).rejects.toMatchObject({ code: 'STORE_FAILED' });
    flow.refuseStores = false;
    flow.noop = async () => { flow.known.add(3); flow.refuseStores = true; };
    await expect(client.removeFlags([3], ['\\Seen'])).rejects.toMatchObject({ code: 'STORE_FAILED' });
  });
});
