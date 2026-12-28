import { describe, expect, it } from 'vitest';

import { isConnectionError, isMailboxMissing } from '../../../src/imap/imap-errors';
import { ImapFlowClient } from '../../../src/imap/imapflow-client';

/**
 * What breaks if this file fails: a user's move or delete that the server
 * refused is reported as done (the queue deletes it, the mail comes back on
 * the next sync), or a move/delete on a server without UIDPLUS also removes
 * mail ANOTHER email app had marked deleted and kept.
 *
 * ImapFlow answers a failed STORE, COPY, MOVE, EXPUNGE or SEARCH with `false`
 * instead of throwing — for a server NO and for a socket that died
 * mid-command alike. And without the MOVE extension its `messageMove` is COPY
 * plus its own `messageDelete`, whose EXPUNGE is mailbox-wide when the server
 * also lacks UIDPLUS. The stand-in below models exactly that library
 * behaviour over a small mailbox, so each test can say what the SERVER ends
 * up holding.
 */

type Refusable = 'store' | 'copy' | 'move' | 'search' | 'expunge' | 'append';

/** A minimal ImapFlow: INBOX + Archive, behaving as imapflow 2.x does. */
function makeServer(capabilities: string[]) {
  const boxes = new Map<string, Map<number, Set<string>>>([
    ['INBOX', new Map([[1, new Set<string>()], [2, new Set<string>()], [3, new Set(['\\Deleted'])]])], // 3: another app's, kept
    ['Archive', new Map()],
  ]);
  let nextUid = 100;
  const refuse = new Set<Refusable>();
  const sent: string[] = [];
  const caps = new Map(capabilities.map((c) => [c, true]));
  const inbox = () => boxes.get('INBOX')!;
  const toList = (range: unknown): number[] => (Array.isArray(range) ? range as number[] : String(range).split(',').map(Number));

  const inner = {
    usable: true,
    mailbox: { path: 'INBOX', exists: 3, uidValidity: 1 },
    capabilities: caps,
    stats: () => ({ sent: 0, received: 0 }),
    close: () => {},
    async messageFlagsAdd(range: unknown, flags: string[]) {
      sent.push(`STORE +${flags.join(' ')} ${toList(range).join(',')}`);
      if (refuse.has('store')) return false;
      for (const uid of toList(range)) for (const f of flags) inbox().get(uid)?.add(f);
      return true;
    },
    // As imapflow's append: a server NO throws; an APPEND it could not send
    // (the session no longer authenticated) answers false.
    async append(path: string, _content: unknown, flags?: string[]) {
      sent.push(`APPEND ${path}`);
      if (refuse.has('append')) return false;
      const uid = nextUid++;
      boxes.get(path)!.set(uid, new Set(flags ?? []));
      return { destination: path, ...(caps.has('UIDPLUS') ? { uid } : {}) };
    },
    async messageFlagsRemove(range: unknown, flags: string[]) {
      sent.push(`STORE -${flags.join(' ')} ${toList(range).join(',')}`);
      if (refuse.has('store')) return false;
      for (const uid of toList(range)) for (const f of flags) inbox().get(uid)?.delete(f);
      return true;
    },
    async search(query: { deleted?: boolean; uid?: string }) {
      sent.push('SEARCH');
      if (refuse.has('search')) return false;
      const wanted = query.uid ? new Set(toList(query.uid)) : null;
      return [...inbox()].filter(([uid, flags]) => {
        if (wanted && !wanted.has(uid)) return false;
        if (query.deleted === true && !flags.has('\\Deleted')) return false;
        if (query.deleted === false && flags.has('\\Deleted')) return false;
        return true;
      }).map(([uid]) => uid);
    },
    async messageCopy(range: unknown, destination: string) {
      sent.push(`COPY ${toList(range).join(',')}`);
      if (refuse.has('copy')) return false;
      const uidMap = new Map<number, number>();
      for (const uid of toList(range)) {
        const flags = inbox().get(uid);
        if (!flags) continue;
        const dest = nextUid++;
        boxes.get(destination)!.set(dest, new Set([...flags].filter((f) => f !== '\\Deleted')));
        uidMap.set(uid, dest);
      }
      return { path: 'INBOX', destination, ...(caps.has('UIDPLUS') ? { uidMap } : {}) };
    },
    // As imapflow's expunge command: STORE \Deleted, then UID EXPUNGE with
    // UIDPLUS, else a plain EXPUNGE of EVERY \Deleted message.
    async messageDelete(range: unknown) {
      if (!(await inner.messageFlagsAdd(range, ['\\Deleted']))) return false;
      sent.push(caps.has('UIDPLUS') ? 'UID EXPUNGE' : 'EXPUNGE');
      if (refuse.has('expunge')) return false;
      const only = caps.has('UIDPLUS') ? new Set(toList(range)) : null;
      for (const [uid, flags] of [...inbox()]) if (flags.has('\\Deleted') && (!only || only.has(uid))) inbox().delete(uid);
      return true;
    },
    // As imapflow's move command, fallback included.
    async messageMove(range: unknown, destination: string) {
      if (!caps.has('MOVE')) {
        const copied = await inner.messageCopy(range, destination);
        if (!copied) return copied;
        return (await inner.messageDelete(range)) ? copied : false;
      }
      sent.push(`MOVE ${toList(range).join(',')}`);
      if (refuse.has('move')) return false;
      const uidMap = new Map<number, number>();
      for (const uid of toList(range)) {
        const flags = inbox().get(uid);
        if (!flags) continue;
        inbox().delete(uid);
        const dest = nextUid++;
        boxes.get(destination)!.set(dest, flags);
        uidMap.set(uid, dest);
      }
      return { path: 'INBOX', destination, ...(caps.has('UIDPLUS') ? { uidMap } : {}) };
    },
  };

  const client = new ImapFlowClient();
  Object.assign(client as unknown as Record<string, unknown>, {
    client: inner,
    connectionState: 'selected',
    currentFolder: 'INBOX',
    capabilities: capabilities.map((c) => c.toUpperCase()),
  });
  return {
    client,
    inner,
    sent,
    refuse,
    uids: (box: string) => [...boxes.get(box)!.keys()].sort((a, b) => a - b),
    flagsOf: (uid: number) => [...(inbox().get(uid) ?? [])],
  };
}

describe('ImapFlowClient.moveMessages — exact, and loud when refused', () => {
  // Regression (data loss): without MOVE and UIDPLUS, the library's fallback
  // EXPUNGE removed message 3, which another app had marked deleted and kept.
  it('without MOVE and UIDPLUS: copies, then removes exactly the moved message', async () => {
    const s = makeServer(['IMAP4rev1']);
    await s.client.moveMessages([1], 'Archive');

    expect(s.uids('INBOX')).toEqual([2, 3]);            // 3 survived the move
    expect(s.flagsOf(3)).toEqual(['\\Deleted']);         // still marked, as its app left it
    expect(s.uids('Archive')).toHaveLength(1);
    expect(s.sent).not.toContain('UID EXPUNGE');
  });

  // With UIDPLUS the library's own fallback is exact (UID EXPUNGE): kept.
  it('without MOVE but with UIDPLUS: the library fallback, exact, with the UID map', async () => {
    const s = makeServer(['IMAP4rev1', 'UIDPLUS']);
    const map = await s.client.moveMessages([1], 'Archive');

    expect(s.uids('INBOX')).toEqual([2, 3]);
    expect(s.sent).toContain('UID EXPUNGE');
    expect(map?.get(1)).toBeDefined();
  });

  it('with MOVE: one MOVE command', async () => {
    const s = makeServer(['IMAP4rev1', 'MOVE', 'UIDPLUS']);
    const map = await s.client.moveMessages([1, 2], 'Archive');
    expect(s.uids('INBOX')).toEqual([3]);
    expect(s.sent).toEqual(['MOVE 1,2']);
    expect(map?.size).toBe(2);
  });

  // Regression: a refused MOVE returned null — "moved, no UID map" — so the
  // queue deleted the user's action and the message stayed where it was.
  it('a refused MOVE throws (permanent), the message stays', async () => {
    const s = makeServer(['IMAP4rev1', 'MOVE']);
    s.refuse.add('move');
    const error = await s.client.moveMessages([1], 'Archive').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'MOVE_FAILED' });
    expect(isConnectionError(error)).toBe(false);
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
  });

  // A socket that died mid-MOVE also comes back as false: that is a
  // connection error, re-queued without burning a retry.
  it('a MOVE lost with the connection throws a connection error', async () => {
    const s = makeServer(['IMAP4rev1', 'MOVE']);
    s.inner.messageMove = async () => { s.inner.usable = false; return false; }; // the socket died mid-command
    const error = await s.client.moveMessages([1], 'Archive').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(isConnectionError(error)).toBe(true);
  });

  // MOVE without UIDPLUS: moved, no COPYUID to map the new UIDs.
  it('with MOVE but no UIDPLUS: moved, with no UID map', async () => {
    const s = makeServer(['IMAP4rev1', 'MOVE']);
    expect(await s.client.moveMessages([1], 'Archive')).toBeNull();
    expect(s.uids('INBOX')).toEqual([2, 3]);
  });

  it('without MOVE and UIDPLUS: a refused COPY throws and nothing is deleted', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('copy');
    await expect(s.client.moveMessages([1], 'Archive')).rejects.toMatchObject({ code: 'COPY_FAILED' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
    expect(s.flagsOf(1)).toEqual([]);
  });

  // Partial run: copied, then the delete refused. The move fails (to be
  // retried); the source message is still there and nobody else's mail went.
  it('without MOVE and UIDPLUS: a refused delete after the COPY fails the move and purges nothing', async () => {
    const s = makeServer(['IMAP4rev1']);
    const realAdd = s.inner.messageFlagsAdd;
    s.inner.messageFlagsAdd = async (range: unknown, flags: string[]) => (flags.includes('\\Deleted') && String(range) === '1' ? false : realAdd(range, flags));
    await expect(s.client.moveMessages([1], 'Archive')).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
    expect(s.flagsOf(3)).toEqual(['\\Deleted']);
  });

  it('does nothing for an empty list', async () => {
    const s = makeServer(['IMAP4rev1']);
    expect(await s.client.moveMessages([], 'Archive')).toBeNull();
    expect(s.sent).toEqual([]);
  });
});

describe('ImapFlowClient — a refused STORE, COPY or SEARCH is a failure, not a result', () => {
  // Regression: a refused flag change (read, star) was reported as done; the
  // queue deleted it and the next sync flipped the flag back.
  it('addFlags / removeFlags throw when the STORE was refused', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('store');
    await expect(s.client.addFlags([1], ['\\Seen'])).rejects.toMatchObject({ code: 'STORE_FAILED' });
    await expect(s.client.removeFlags([1], ['\\Seen'])).rejects.toMatchObject({ code: 'STORE_FAILED' });
  });

  it('addFlags / removeFlags succeed quietly when the STORE went through', async () => {
    const s = makeServer(['IMAP4rev1']);
    await s.client.addFlags([1], ['\\Seen']);
    expect(s.flagsOf(1)).toEqual(['\\Seen']);
    await s.client.removeFlags([1], ['\\Seen']);
    expect(s.flagsOf(1)).toEqual([]);
    await s.client.addFlags([], ['\\Seen']); // nothing to send
    await s.client.removeFlags([], ['\\Seen']);
    expect(s.sent).toHaveLength(2);
  });

  it('copyMessages copies, and sends nothing for an empty list', async () => {
    const s = makeServer(['IMAP4rev1']);
    await s.client.copyMessages([1], 'Archive');
    await s.client.copyMessages([], 'Archive');
    expect(s.uids('Archive')).toHaveLength(1);
    expect(s.sent).toEqual(['COPY 1']);
  });

  it('copyMessages throws when the COPY was refused', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('copy');
    await expect(s.client.copyMessages([1], 'Archive')).rejects.toMatchObject({ code: 'COPY_FAILED' });
  });

  // Regression: a failed SEARCH read as "no matches" — the queue dropped an
  // action as "message not found", and the exact expunge saw "nothing else
  // marked deleted".
  it('search throws when the SEARCH failed, instead of answering no matches', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('search');
    await expect(s.client.search({ deleted: true })).rejects.toMatchObject({ code: 'SEARCH_FAILED' });
  });

  it('expunge throws when its SEARCH for the marked messages failed', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('search');
    await expect(s.client.expunge()).rejects.toMatchObject({ code: 'SEARCH_FAILED' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
  });
});

// Regression: an APPEND that never happened read as one that did — a draft
// "saved to the server" and a Sent copy "uploaded" that were never there, so
// the draft never reached other devices and the Sent copy's retry marker was
// cleared. And a refused label removal read as done, so the label stayed.
describe('ImapFlowClient.appendMessage / removeGmailLabels — a refused command is a failure', () => {
  it('appendMessage returns the new UID (or nothing without UIDPLUS) when the APPEND went through', async () => {
    const withUidplus = makeServer(['IMAP4rev1', 'UIDPLUS']);
    expect(await withUidplus.client.appendMessage('Archive', 'raw', ['\\Seen'])).toBe(100);
    const without = makeServer(['IMAP4rev1']);
    expect(await without.client.appendMessage('Archive', 'raw')).toBeUndefined();
    expect(without.uids('Archive')).toEqual([100]);
  });

  it('appendMessage throws a connection error when the APPEND was lost with the connection', async () => {
    const s = makeServer(['IMAP4rev1', 'UIDPLUS']);
    s.inner.append = async () => { s.inner.usable = false; return false; };
    const error = await s.client.appendMessage('Archive', 'raw').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(isConnectionError(error)).toBe(true);
  });

  it('appendMessage throws when the APPEND was not sent on a live connection', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('append');
    const error = await s.client.appendMessage('Archive', 'raw').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'APPEND_FAILED' });
    expect(isConnectionError(error)).toBe(false);
  });

  it('removeGmailLabels throws when the label STORE was refused, and sends nothing for nothing', async () => {
    const s = makeServer(['IMAP4rev1', 'X-GM-EXT-1']);
    await s.client.removeGmailLabels([1], ['Sarv Inbox/Old']);
    s.refuse.add('store');
    await expect(s.client.removeGmailLabels([1], ['Sarv Inbox/Old'])).rejects.toMatchObject({ code: 'STORE_FAILED' });
    await s.client.removeGmailLabels([], ['Sarv Inbox/Old']);
    expect(s.sent).toHaveLength(2);
  });
});

describe('ImapFlowClient.deleteMailbox — done only when the server was asked', () => {
  const withDelete = (mailboxDelete: () => Promise<unknown>) => {
    const s = makeServer(['IMAP4rev1']);
    Object.assign(s.inner, { mailboxDelete });
    return s.client.deleteMailbox('Sarv Inbox/Old');
  };

  // Regression: ImapFlow answers nothing, and throws nothing, when it could not
  // send the DELETE. A folder that is still on the server was reported as removed.
  it('throws when no DELETE was sent', async () => {
    await expect(withDelete(async () => undefined)).rejects.toMatchObject({ code: 'DELETE_FAILED' });
  });

  // Breaks if a folder that is gone already, or one the server refused to
  // delete, is reported as the other.
  it('takes "no such mailbox" for done, and a refusal for a failure', async () => {
    await expect(withDelete(async () => ({ path: 'Sarv Inbox/Old' }))).resolves.toBeUndefined();
    await expect(withDelete(async () => { throw new Error('NO Mailbox does not exist'); })).resolves.toBeUndefined();
    await expect(withDelete(async () => { throw new Error('NO permission denied'); })).rejects.toThrow();
  });
});

describe('ImapFlowClient.deleteAndExpunge without UIDPLUS — checked before the plain EXPUNGE', () => {
  // Regression: the \Deleted STORE was refused, the EXPUNGE then removed
  // nothing of ours, and the delete was reported done.
  it('a refused \\Deleted STORE fails the delete; nothing is expunged', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('store');
    await expect(s.client.deleteAndExpunge([1])).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
    expect(s.sent).not.toContain('EXPUNGE');
  });

  // Regression (data loss): the STORE that unmarks the other app's message
  // was refused, ignored, and the plain EXPUNGE purged that message.
  it('a refused unmark of the other mail fails the delete and purges nothing', async () => {
    const s = makeServer(['IMAP4rev1']);
    const realRemove = s.inner.messageFlagsRemove;
    s.inner.messageFlagsRemove = async (range: unknown, flags: string[]) => (String(range) === '3' ? false : realRemove(range, flags));
    await expect(s.client.deleteAndExpunge([1])).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
    expect(s.flagsOf(3)).toEqual(['\\Deleted']);
  });

  // Regression (data loss): a failed SEARCH for the other marked mail read as
  // "none", and the plain EXPUNGE purged it.
  it('a failed SEARCH for the other marked mail fails the delete and purges nothing', async () => {
    const s = makeServer(['IMAP4rev1']);
    s.refuse.add('search');
    await expect(s.client.deleteAndExpunge([1])).rejects.toMatchObject({ code: 'SEARCH_FAILED' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
  });

  // Another app marks a message deleted while ours is being set up: the check
  // before the EXPUNGE sees it and stops, with the other mail marked again.
  it('a message marked deleted by someone else meanwhile stops the EXPUNGE', async () => {
    const s = makeServer(['IMAP4rev1']);
    const realRemove = s.inner.messageFlagsRemove;
    s.inner.messageFlagsRemove = async (range: unknown, flags: string[]) => {
      const done = await realRemove(range, flags);
      await realAdd2(); // another app marks 2 right after our unmark
      return done;
    };
    const realAdd2 = () => s.inner.messageFlagsAdd([2], ['\\Deleted']);
    await expect(s.client.deleteAndExpunge([1])).rejects.toMatchObject({ code: 'EXPUNGE_NOT_EXACT' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
    expect(s.flagsOf(3)).toEqual(['\\Deleted']); // marked again
  });

  // A server that answers the \Deleted STORE with OK but does not keep the
  // mark: the EXPUNGE would remove nothing of ours, and must not be reported done.
  it('a \\Deleted mark the server did not keep fails the delete', async () => {
    const s = makeServer(['IMAP4rev1']);
    const realAdd = s.inner.messageFlagsAdd;
    s.inner.messageFlagsAdd = async (range: unknown, flags: string[]) => (String(range) === '1' ? true : realAdd(range, flags));
    await expect(s.client.deleteAndExpunge([1])).rejects.toMatchObject({ code: 'DELETE_NOT_APPLIED' });
    expect(s.uids('INBOX')).toEqual([1, 2, 3]);
    expect(s.flagsOf(3)).toEqual(['\\Deleted']);
  });

  it('the ordinary case removes exactly the message and re-marks the other', async () => {
    const s = makeServer(['IMAP4rev1']);
    await s.client.deleteAndExpunge([1]);
    expect(s.uids('INBOX')).toEqual([2, 3]);
    expect(s.flagsOf(3)).toEqual(['\\Deleted']);
  });

  // Idempotent re-run: the message is already gone; nothing else is touched.
  it('a re-run for a message already gone succeeds and touches nothing else', async () => {
    const s = makeServer(['IMAP4rev1']);
    await s.client.deleteAndExpunge([1]);
    await s.client.deleteAndExpunge([1]);
    expect(s.uids('INBOX')).toEqual([2, 3]);
    expect(s.flagsOf(3)).toEqual(['\\Deleted']);
  });
});

describe('ImapFlowClient.selectFolder — a folder the server does not have', () => {
  // Breaks: a folder deleted or renamed by another program looks like one the server just will not open, and stays in the app for good.
  it.each([[true, true], [undefined, false]])('says whether it is missing (%s) or only refused', async (mailboxMissing, isMissing) => {
    const s = makeServer(['IMAP4rev1']);
    Object.assign(s.inner, {
      mailboxOpen: async () => { throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'No', mailboxMissing }); },
    });
    const refused = await s.client.selectFolder('Projects').catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'SELECT_FOLDER_ERROR' });
    expect(isMailboxMissing(refused)).toBe(isMissing);
  });
});
