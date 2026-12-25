import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('better-sqlite3', async () => ({
  default: (await import('../../../../../../packages/storage-node/src/test-support/test-db')).TestDatabaseCtor,
}));

import { ownMailId } from '../../../../../../packages/core/src/imap/mail-identity';
import type { FakeImapServer } from '../../../../../../packages/core/src/test-support/fake-imap-server';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

// Discard, on a change the mail server did not accept: the mail goes back to how
// the server has it. The list showed the change as made, and nothing corrected
// it afterwards: mail "deleted" here stayed in every other program, forever.
// Real account database and operation queue, fake IMAP server.

let dir: string;
let a: MailActionAccount;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sarv-discarded-actions-'));
  a = await openMailActionAccount(dir, 'a.db', [['Archive', '\\Archive'], ['Projects', null]]);
});
afterEach(async () => {
  await a.close();
  rmSync(dir, { recursive: true, force: true });
});

type Command = 'moveMessages' | 'copyMessages' | 'addFlags' | 'removeFlags';
/** The server says no to a command until the answer is called. */
function refuse(server: FakeImapServer, command: Command, message = 'NO [NOPERM] not permitted'): () => void {
  const spy = vi.spyOn(server, command).mockRejectedValue(new Error(message));
  return () => spy.mockRestore();
}
const queue = (one = a) => one.engine().operationQueue;
const row = async (id: string, one = a) => (await one.storage.getEmail(id))!;
const tagsOf = async (id: string) => (await row(id)).tags.split('|').filter(Boolean).sort();
const failed = async (one = a) => (await one.storage.getFailedOperations()).map((op) => op.type);
const waiting = async (one = a) => (await one.storage.getPendingOperations()).map((op) => op.type);

/** Make a change here and queue it, as every screen does, before there is a connection. */
async function change(id: string, kind: 'archive' | 'trash' | 'move' | 'copy' | 'star' | 'unstar' | 'read' | 'unread', one = a): Promise<void> {
  const { uid, folderId, tags } = await row(id, one);
  const path = (await one.storage.getFolder(folderId))!.path;
  const file = async (to: string) => one.storage.updateEmail(id, { folderId: (await one.storage.getFolderByPath(to))!.id, tags: `|${to}|`, uid: null as never });
  const tag = async (next: string) => one.storage.updateEmail(id, { tags: next });
  const uids = [uid!];
  const engine = one.engine();
  switch (kind) {
    case 'archive': await engine.bulkArchive(path, uids, [id], { file: () => file('Archive') }); break;
    case 'trash': await engine.bulkMoveToTrash(path, uids, [id], { file: () => file('Trash') }); break;
    case 'move': await engine.bulkMove(path, uids, 'Projects', [id], { file: () => file('Projects') }); break;
    case 'copy': await engine.bulkCopy(path, uids, 'Projects', [id], { file: () => tag(`${tags}Projects|`) }); break;
    case 'star': await engine.bulkStar(path, uids, [id], { file: () => tag(`${tags}starred|`) }); break;
    case 'unstar': await engine.bulkUnstar(path, uids, [id], { file: () => tag(tags.replace('|starred', '')) }); break;
    case 'read': await engine.bulkMarkAsRead(path, uids, [id], { file: () => tag(`${tags}read|`) }); break;
    case 'unread': await engine.bulkMarkAsUnread(path, uids, [id], { file: () => tag(tags.replace('|read', '')) }); break;
  }
}
const COMMAND = {
  archive: 'moveMessages', trash: 'moveMessages', move: 'moveMessages', copy: 'copyMessages',
  star: 'addFlags', read: 'addFlags', unstar: 'removeFlags', unread: 'removeFlags',
} as const;

/** Connect until the queue has given up on everything it was told. */
async function sendUntilGivenUp(one = a): Promise<void> {
  await one.connect();
  for (let i = 0; i < 12 && (await waiting(one)).length > 0; i++) await queue(one).processQueue();
  expect(await waiting(one)).toEqual([]);
}
/** A change made offline which the server then refused for good: it stands among the failed actions. */
async function refusedChange(id: string, kind: keyof typeof COMMAND, one = a): Promise<void> {
  await change(id, kind, one);
  const allow = refuse(one.server, COMMAND[kind]);
  await sendUntilGivenUp(one);
  allow();
  expect(await failed(one)).toHaveLength(1);
}
/** Discard, and let the queue read back what it has to. */
async function discard(only?: number, one = a): Promise<number> {
  const count = await queue(one).discardFailed(only);
  await vi.waitFor(async () => expect(await waiting(one)).toEqual([]));
  return count;
}

describe('a refused change that is discarded', () => {
  // Breaks: mail "deleted" or "archived" here is gone from the Inbox although the server still has it there.
  it.each(['archive', 'trash', 'move'] as const)('puts the mail back in the Inbox (%s)', async (kind) => {
    const id = await a.receive('INBOX');
    const { uid } = await row(id);
    await refusedChange(id, kind);
    expect(await a.folderOf(id)).not.toBe('INBOX');

    expect(await discard()).toBe(1);

    expect(await a.folderOf(id)).toBe('INBOX');
    expect(await tagsOf(id)).toEqual(['INBOX']);
    expect((await row(id)).uid).toBe(uid); // or the next action on it could not name it
    expect(await failed()).toEqual([]);
    // The next sync of the folder has nothing to correct.
    await a.reconcile('INBOX');
    expect(await a.folderOf(id)).toBe('INBOX');
  });

  // Breaks: a star or a read mark the server refused stays in the list for good.
  it.each([
    ['star', '|INBOX|', ['INBOX']],
    ['unstar', '|INBOX|starred|', ['INBOX', 'starred']],
    ['read', '|INBOX|', ['INBOX']],
    ['unread', '|INBOX|read|', ['INBOX', 'read']],
    ['copy', '|INBOX|', ['INBOX']],
  ] as const)('shows the mark the server has (%s)', async (kind, tags, after) => {
    const id = await a.receive('INBOX', { tags });
    const { uid } = await row(id);
    if (kind === 'unstar') a.server.setFlagsOnServer('INBOX', uid!, ['\\Flagged']);
    if (kind === 'unread') a.server.setFlagsOnServer('INBOX', uid!, ['\\Seen']);
    await refusedChange(id, kind);
    expect(await tagsOf(id)).not.toEqual(after);

    await discard();

    expect(await tagsOf(id)).toEqual(after);
  });

  // Breaks: a snoozed mail, which is unread because the user wants it so, turns read by a discard.
  it('leaves a snoozed mail unread', async () => {
    const id = await a.receive('INBOX', { tags: '|INBOX|read|snoozed|' });
    a.server.setFlagsOnServer('INBOX', (await row(id)).uid!, ['\\Seen']);
    await refusedChange(id, 'unread');
    await discard();
    expect(await tagsOf(id)).toEqual(['INBOX', 'snoozed']);
  });

  // Breaks: a phone filed the mail meanwhile, and Discard shows it where it no longer is.
  it('shows the mail where another device has put it since', async () => {
    const id = await a.receive('INBOX');
    const { uid, messageId } = await row(id);
    await refusedChange(id, 'trash');
    a.server.expungeOnServer('INBOX', uid!);
    const there = a.server.addMessage('Archive', { messageId });

    await discard();

    expect(await a.folderOf(id)).toBe('Archive');
    expect((await row(id)).uid).toBe(there);
  });

  // Breaks: mail that is nowhere on the server any more comes back as an empty shell.
  it('takes the mail out of the lists when the server has it nowhere', async () => {
    const id = await a.receive('INBOX');
    await a.receive('INBOX'); // other mail there is what shows that the server's search can be believed
    const { uid } = await row(id);
    await refusedChange(id, 'archive');
    a.server.expungeOnServer('INBOX', uid!);

    await discard();

    expect(await a.folderOf(id)).toBeNull();
  });
});

describe('Discard without a connection', () => {
  // Breaks: discarded on a train, the mail stays in the wrong folder for good.
  it('asks the server once it can, also after the app was closed in between', async () => {
    const id = await a.receive('INBOX');
    await refusedChange(id, 'archive');
    a.restart();
    expect(await queue().discardFailed()).toBe(1);
    // Discarded at once for the user, and the question waits on disk.
    expect(await failed()).toEqual([]);
    expect(await waiting()).toEqual(['readBack']);
    expect(await a.folderOf(id)).toBe('Archive');

    a.restart(); // quit before the network came back
    await a.connect();

    expect(await a.folderOf(id)).toBe('INBOX');
    expect(await waiting()).toEqual([]);
  });

  // Breaks: one dropped line while the server is asked, and the mail stays wrong.
  it('asks again after a line that dropped', async () => {
    const id = await a.receive('INBOX');
    await refusedChange(id, 'archive');
    const ask = vi.spyOn(a.server, 'search').mockRejectedValueOnce(new Error('Connection not available'));
    await queue().discardFailed();
    await vi.waitFor(() => expect(ask).toHaveBeenCalled());
    await vi.waitFor(async () => {
      await queue().processQueue();
      expect(await waiting()).toEqual([]);
    });
    expect(await a.folderOf(id)).toBe('INBOX');
  });

  // Breaks: the read-back is taken for a change of the user, and a sync leaves the mail alone until it is answered.
  it('does not keep a sync from correcting the mail itself', async () => {
    const id = await a.receive('INBOX');
    await refusedChange(id, 'star');
    a.restart();
    await queue().discardFailed();
    expect(await a.storage.getPendingOperationMessageIds!('INBOX')).toEqual([]);
  });
});

describe('what Discard leaves alone', () => {
  // Breaks: starred again after the discard, the star is taken off by the answer to the old one.
  it('does not touch what a newer action of the user is about to change', async () => {
    const id = await a.receive('INBOX');
    await refusedChange(id, 'archive');
    a.restart();
    await queue().discardFailed();
    const allow = refuse(a.server, 'moveMessages', 'Connection not available');
    // Deleted now, from where the list shows it.
    await a.engine().bulkMoveToTrash('INBOX', [(await a.storage.getEmail(id))!.uid || 0], [id], {
      file: async () => a.storage.updateEmail(id, { folderId: (await a.storage.getFolderByPath('Trash'))!.id, tags: '|Trash|', uid: null as never }),
    });
    await a.connect();
    expect(await a.folderOf(id)).toBe('Trash'); // still as the user has it
    allow();
    await vi.waitFor(async () => {
      await queue().processQueue();
      expect(await waiting()).toEqual([]);
    });
    expect(await a.folderOf(id)).toBe('Trash');
    expect(a.onServer('Trash')).toEqual([(await row(id)).messageId]);
  });

  // Breaks: Discard throws away an action that is still on its way.
  it('never discards an action that has not failed, and a second Discard finds nothing', async () => {
    const [refusedId, waitingId] = [await a.receive('INBOX'), await a.receive('INBOX')];
    await refusedChange(refusedId, 'star');
    a.restart();
    await change(waitingId, 'star');
    const [{ id }] = await a.storage.getPendingOperations();
    expect(await queue().discardFailed(id)).toBe(0);
    expect(await waiting()).toEqual(['markStarred']);

    expect(await queue().discardFailed()).toBe(1);
    expect(await queue().discardFailed()).toBe(0);
    await a.connect();
    expect(a.server.flagsOf('INBOX', (await row(waitingId)).uid!)).toEqual(['\\Flagged']);
    expect(await tagsOf(refusedId)).toEqual(['INBOX']);
  });

  // Breaks: Discard on one row throws the others away with it.
  it('discards the one it is asked to', async () => {
    const [first, second] = [await a.receive('INBOX'), await a.receive('INBOX')];
    await change(first, 'star');
    await change(second, 'star');
    const allow = refuse(a.server, 'addFlags');
    await sendUntilGivenUp();
    allow();
    const target = (await a.storage.getFailedOperations()).find((op) => op.uid === 1)!;

    expect(await discard(target.id)).toBe(1);

    expect(await failed()).toEqual(['markStarred']);
    expect(await tagsOf(first)).toEqual(['INBOX']);
    expect(await tagsOf(second)).toEqual(['INBOX', 'starred']);
  });

  // Breaks: repeated and discarded in one moment, the change is lost although the server gets it.
  it('gives way to a repeat of the same moment', async () => {
    const id = await a.receive('INBOX');
    await refusedChange(id, 'star');
    a.restart();
    const [op] = await a.storage.getFailedOperations();
    const store = a.storage.savePendingOperation.bind(a.storage);
    vi.spyOn(a.storage, 'savePendingOperation').mockImplementationOnce(async (question) => {
      await a.storage.resetFailedOperation(op.id); // Retry gets there first
      return store(question);
    });
    expect(await queue().discardFailed(op.id)).toBe(0);
    expect(await waiting()).toEqual(['markStarred']);
  });

  // Breaks: a folder the server will not open shows its mail as gone.
  it('changes nothing when the server gives no clear answer', async () => {
    const id = await a.receive('INBOX');
    await refusedChange(id, 'archive');
    vi.spyOn(a.server, 'search').mockRejectedValue(new Error('NO [CANNOT] search is not possible'));
    vi.spyOn(a.server, 'fetchMessageIdToUidsMap').mockRejectedValue(new Error('NO [CANNOT] fetch is not possible'));
    vi.spyOn(a.server, 'fetchMessageIdToUidMap').mockRejectedValue(new Error('NO [CANNOT] fetch is not possible'));
    await queue().discardFailed();
    await vi.waitFor(async () => {
      await queue().processQueue();
      expect(await waiting()).toEqual([]);
    });
    expect(await a.folderOf(id)).toBe('Archive');
    expect(await failed()).toEqual([]); // and no new entry the user did not make
  });
});

describe('more than one of them', () => {
  // Breaks: "Discard all" puts back the first 200 only, the ones the Outbox lists.
  it('puts back every mail of a big refused change', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 230; i++) ids.push(await a.receive('INBOX'));
    const uids = await Promise.all(ids.map(async (id) => (await row(id)).uid!));
    const archive = (await a.storage.getFolderByPath('Archive'))!.id;
    await a.engine().bulkArchive('INBOX', uids, ids, {
      file: async () => { for (const id of ids) await a.storage.updateEmail(id, { folderId: archive, tags: '|Archive|', uid: null as never }); },
    });
    const allow = refuse(a.server, 'moveMessages');
    await sendUntilGivenUp();
    allow();

    expect(await queue().discardFailed()).toBe(230);
    await vi.waitFor(async () => expect(await waiting()).toEqual([]), { timeout: 20_000 });

    const folders = new Set(await Promise.all(ids.map((id) => a.folderOf(id))));
    expect([...folders]).toEqual(['INBOX']);
    expect(await Promise.all(ids.map(async (id) => (await row(id)).uid))).toEqual(uids);
  }, 60_000);

  // Breaks: Discard in one account puts back, or throws away, what failed in another.
  it('keeps the accounts apart', async () => {
    const b = await openMailActionAccount(dir, 'b.db', [['Archive', '\\Archive'], ['Projects', null]]);
    try {
      const mine = await a.receive('INBOX', { messageId: '<same@test.example>' });
      const other = await b.receive('INBOX', { messageId: '<same@test.example>' });
      await refusedChange(mine, 'archive');
      await refusedChange(other, 'archive', b);

      await discard();

      expect(await a.folderOf(mine)).toBe('INBOX');
      expect(await b.folderOf(other)).toBe('Archive');
      expect(await failed(b)).toEqual(['archive']);
    } finally {
      await b.close();
    }
  });
});

describe('mail without a Message-ID', () => {
  // Breaks: mail of an old scanner or fax, which has none, stays gone after Discard.
  it('is found by its old number while the folder counts as it did', async () => {
    const id = await a.receive('INBOX');
    await a.storage.updateEmail(id, { messageId: '' } as never);
    await refusedChange(id, 'star');
    await discard();
    expect(await tagsOf(id)).toEqual(['INBOX']);
  });

  // Breaks: the folder was numbered anew, and the mail gets the marks of a stranger.
  it('is left alone once the folder is numbered anew', async () => {
    const id = await a.receive('INBOX');
    await a.storage.updateEmail(id, { messageId: '' } as never);
    await refusedChange(id, 'star');
    a.server.bumpUidValidity('INBOX');
    await discard();
    expect(await tagsOf(id)).toEqual(['INBOX', 'starred']);
  });
});

describe('mails that share a Message-ID', () => {
  const ID = '<same@test.example>';
  /** A second mail with the Message-ID of the first, stored under an id of its own. */
  async function receiveSecond(): Promise<string> {
    const uid = a.server.addMessage('INBOX', { messageId: ID, subject: 'The second one', from: 'other@test.example' });
    const messageId = ownMailId((await a.server.withFolder('INBOX', () => a.server.fetchMessage(uid)))!);
    await a.account.add('t-second', { id: 'second', messageId, uid, folderId: 'f-inbox', tags: '|INBOX|', subject: 'The second one', fromAddress: 'other@test.example' });
    return 'second';
  }

  // Breaks: Discard gives a mail the place, the number or the star of another one
  // that came with the same Message-ID, and the next action on it hits that one.
  it.each(['archive', 'star'] as const)('puts back the one it is about (%s)', async (kind) => {
    const first = await a.receive('INBOX', { messageId: ID });
    const second = await receiveSecond();
    const before = { first: await row(first), second: await row(second) };
    a.server.setFlagsOnServer('INBOX', before.first.uid!, ['\\Flagged']); // only the first one is starred there
    await refusedChange(second, kind);

    await discard();

    expect(await a.folderOf(second)).toBe('INBOX');
    expect(await row(second)).toMatchObject({ uid: before.second.uid, messageId: before.second.messageId });
    expect(await tagsOf(second)).toEqual(['INBOX']);
    expect(await row(first)).toMatchObject({ uid: before.first.uid, folderId: before.first.folderId, tags: before.first.tags });
  });

  // Breaks: nothing tells which of two mails on the server is meant, and Discard
  // gives this one the place of the other.
  it('changes nothing when it cannot tell which mail is meant', async () => {
    const id = await a.receive('INBOX', { messageId: ID, subject: 'Report' });
    a.server.addMessage('Projects', { messageId: ID, subject: 'Report', from: 'sender@test.example', date: new Date('2026-02-01T10:00:00Z') });
    a.server.addMessage('Projects', { messageId: ID, subject: 'Report', from: 'sender@test.example', date: new Date('2026-02-02T10:00:00Z') });
    await refusedChange(id, 'archive');
    a.server.expungeOnServer('INBOX', a.server.uidsIn('INBOX')[0]);
    const before = await row(id);

    await discard();

    expect(await row(id)).toMatchObject({ folderId: before.folderId, tags: before.tags, uid: before.uid });
    expect(await failed()).toEqual([]);
  });
});
