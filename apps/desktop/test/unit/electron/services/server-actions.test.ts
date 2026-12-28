import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ACTION_NOT_PLACED_MESSAGE } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('better-sqlite3', async () => ({
  default: (await import('../../../../../../packages/storage-node/src/test-support/test-db')).TestDatabaseCtor,
}));

import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

// What the user has after an action when the server's side of it is not the
// simple case: the folder was numbered anew, or another device moved the mail.
// Real account database and operation queue, fake IMAP server.

let dir: string;
let a: MailActionAccount;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sarv-server-actions-'));
  a = await openMailActionAccount(dir, 'a.db', [['Archive', '\\Archive'], ['Projects', null], ['Spam', '\\Junk']]);
});
afterEach(async () => {
  await a.close();
  rmSync(dir, { recursive: true, force: true });
});

const row = async (id: string) => (await a.storage.getEmail(id))!;
const folder = async (path: string) => (await a.storage.getFolderByPath(path))!;
/** Archive one message the way every screen does: the row first, then the server. */
async function archive(id: string): Promise<void> {
  const { uid } = await row(id);
  await a.storage.updateEmail(id, { folderId: (await folder('Archive')).id, tags: '|Archive|read|' });
  await a.engine().bulkArchive('INBOX', [uid!], [id]);
}

/** Delete one message the way the bulk action does. */
async function toTrash(id: string): Promise<unknown> {
  const { uid } = await row(id);
  await a.storage.updateEmail(id, { folderId: (await folder('Trash')).id, tags: '|Trash|', uid: null as never });
  return a.engine().bulkMoveToTrash((await folder('INBOX')).path, [uid || 0], [id]);
}
/** Another device (or a server rule) moves a message; nothing here has heard of it. */
async function movedElsewhere(id: string, path: string | null): Promise<void> {
  const { uid, messageId } = await row(id);
  a.server.expungeOnServer('INBOX', uid!);
  if (path) a.server.addMessage(path, { messageId });
}
async function movedOnServer(messageId: string, uid: number, path: string): Promise<void> {
  a.server.expungeOnServer('INBOX', uid);
  a.server.addMessage(path, { messageId });
}
const midOf = async (id: string) => (await row(id)).messageId;
const settled = async () => {
  expect(await a.storage.getPendingOperations()).toEqual([]);
  expect(await a.storage.getFailedOperations()).toEqual([]);
};

describe('mail archived while the Inbox was numbered anew', () => {
  // Breaks: archived mail shows in the Inbox again although the server has it in the archive.
  it('leaves the Inbox for good once the server has moved it, and the counts say so', async () => {
    const id = await a.receive('INBOX');
    const other = await a.receive('INBOX');
    await archive(id);
    // A re-sync of the Inbox saw the message before the archive went out.
    await a.storage.linkEmailToFolder(id, (await folder('INBOX')).id);
    expect((await row(id)).tags).toContain('|INBOX|');
    const changed: string[] = [];
    a.engine().operationQueue.setOnFolderChanged((path) => changed.push(path));

    await a.connect();

    expect(a.onServer('INBOX')).toEqual([(await row(other)).messageId]);
    expect((await row(id)).tags).toBe('|Archive|read|');
    expect((await folder('INBOX')).totalCount).toBe(1);
    expect(changed).toEqual(['INBOX']);
  });

  // Breaks: mail the user put back into the Inbox while the archive was running disappears from it.
  it('stays when the user has moved it back meanwhile', async () => {
    const id = await a.receive('INBOX');
    await archive(id);
    await a.storage.updateEmail(id, { folderId: (await folder('INBOX')).id, tags: '|INBOX|' });

    await a.connect();

    expect((await row(id)).tags).toBe('|INBOX|');
  });

  // Breaks: a move the server made is reported as failed, or sent again, because the local clean-up could not run.
  it('counts as done when only the local clean-up fails', async () => {
    const id = await a.receive('INBOX');
    await archive(id);
    vi.spyOn(a.storage, 'getFolderMembersOutsideUidSpace').mockRejectedValue(new Error('database is locked'));

    await a.connect();

    expect(a.onServer('INBOX')).toEqual([]);
    expect(await a.storage.getPendingOperations()).toEqual([]);
    expect(await a.storage.getFailedOperations()).toEqual([]);
    expect((await row(id)).folderId).toBe((await folder('Archive')).id);
  });
});

describe('mail that another device has already moved', () => {
  // Breaks: the app shows the mail in Archive, on the server it stays in the folder the phone put it in.
  it('is archived from the folder it is in now', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    const mid = await midOf(id);
    await movedElsewhere(id, 'Projects');

    await archive(id);

    expect(a.onServer('Projects')).toEqual([]);
    expect(a.onServer('Archive')).toEqual([mid]);
    expect(await row(id)).toMatchObject({ folderId: (await folder('Archive')).id, uid: 1, tags: '|Archive|read|' });
    await settled();
  });

  // Breaks: deleted mail is back in its folder after the next refresh, although the app said it is in Trash.
  it('goes to Trash from the folder it is in now, also when the app had already seen it there', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    const mid = await midOf(id);
    await movedElsewhere(id, 'Projects');
    const { uid } = await row(id);
    await a.storage.updateEmail(id, { folderId: (await folder('Trash')).id, tags: '|Projects|Trash|', uid: null as never });

    await a.engine().bulkMoveToTrash('INBOX', [uid!], [id]);

    expect(a.onServer('Projects')).toEqual([]);
    expect(a.onServer('Trash')).toEqual([mid]);
    expect((await row(id)).tags).toBe('|Trash|');
    await settled();
  });

  // Breaks: a star set on such mail shows here and never on the phone; the row keeps a number that names nothing.
  it('gets its star there, and the row follows it', async () => {
    await a.connect();
    const id = await a.receive('INBOX', { tags: '|INBOX|starred|' });
    await movedElsewhere(id, 'Projects');
    const announced: string[] = [];
    a.engine().operationQueue.setOnFolderChanged((path) => announced.push(path));

    expect(await a.engine().bulkStar('INBOX', [(await row(id)).uid!])).toBe('success');

    expect(a.server.flagsOf('Projects', 1)).toEqual(['\\Flagged']);
    expect(await row(id)).toMatchObject({ folderId: (await folder('Projects')).id, uid: 1, tags: '|starred|Projects|' });
    expect((await folder('INBOX')).totalCount).toBe(0);
    expect(announced.sort()).toEqual(['INBOX', 'Projects']);
    await settled();
  });

  // Breaks: an action taken offline is lost without a word when the phone was quicker (archived here, deleted there; and the reverse).
  it('is settled after an offline stretch: gone, moved and moved to the same place', async () => {
    const [gone, archived, same, untouched] = [await a.receive('INBOX'), await a.receive('INBOX'), await a.receive('INBOX'), await a.receive('INBOX')];
    const [mid, sameMid, untouchedMid] = [await midOf(archived), await midOf(same), await midOf(untouched)];
    const uidOf = new Map(await Promise.all([gone, archived, same].map(async (id) => [id, (await row(id)).uid!] as const)));
    await archive(gone);
    await toTrash(archived);
    await archive(same);
    await archive(untouched);
    a.server.expungeOnServer('INBOX', uidOf.get(gone)!);
    a.server.expungeOnServer('INBOX', uidOf.get(archived)!);
    a.server.addMessage('Archive', { messageId: mid });
    a.server.expungeOnServer('INBOX', uidOf.get(same)!);
    a.server.addMessage('Archive', { messageId: sameMid });

    await a.connect();

    expect(await a.storage.getEmail(gone)).toBeNull();
    expect(await a.folderOf(archived)).toBe('Trash');
    expect(a.onServer('Trash')).toEqual([mid]);
    expect(a.onServer('Archive').sort()).toEqual([sameMid, untouchedMid].sort());
    expect((await row(same)).uid).toBeGreaterThan(0);
    expect((await row(untouched)).uid).toBeGreaterThan(0);
    expect((await folder('Archive')).totalCount).toBe(2);
    await settled();
  });

  // Breaks: a folder the server will not open just now makes mail disappear here that is still in it.
  it('is reported, never removed, when not every folder could be read', async () => {
    const id = await a.receive('INBOX');
    const kept = await a.receive('INBOX');
    await a.storage.updateFolder((await folder('Projects')).id, { uidValidity: 1 });
    const select = a.server.selectFolder.bind(a.server);
    vi.spyOn(a.server, 'selectFolder').mockImplementation(async (path: string, ...rest) => {
      if (path === 'Projects') throw Object.assign(new Error('NO [SERVERBUG] try later'), { code: 'SELECT_FAILED' });
      return select(path, ...rest);
    });
    await movedElsewhere(id, 'Projects');
    await a.connect();

    const { uid } = await row(id);
    const other = await row(kept);
    for (const one of [id, kept]) await a.storage.updateEmail(one, { folderId: (await folder('Archive')).id, tags: '|Archive|', uid: null as never });
    await a.engine().bulkArchive('INBOX', [uid!, other.uid!], [id, kept]);

    // The other message of the same click is done and is not reported.
    expect(a.onServer('Archive')).toEqual([other.messageId]);
    expect(await a.storage.getPendingOperations()).toEqual([]);
    expect((await a.storage.getFailedOperations()).map((op) => [op.type, op.uid, op.lastError])).toEqual([['archive', uid, ACTION_NOT_PLACED_MESSAGE]]);
    expect(await a.folderOf(id)).toBe('Archive');
  });

  // Breaks: a server whose search never finds anything by Message-ID empties the archive here.
  it('is not taken for gone on the word of a search that finds nothing at all', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    await a.receive('INBOX');
    await movedElsewhere(id, null);
    vi.spyOn(a.server, 'search').mockImplementation(async (criteria) => (criteria as { uid?: number[] }).uid ?? []);

    await expect(archive(id)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    expect(await a.folderOf(id)).toBe('Archive');
    expect(await a.storage.getFailedOperations()).toHaveLength(1);
  });

  // Breaks: deleting mail to oneself that the phone deleted first takes the sent copy to Trash as well.
  it('leaves the own copy in Sent alone and is shown there', async () => {
    await a.connect();
    const id = await a.receive('INBOX', { tags: '|INBOX|Sent|' });
    const mid = await midOf(id);
    a.server.addMessage('Sent', { messageId: mid });
    await movedElsewhere(id, null);

    await toTrash(id);

    expect(a.onServer('Sent')).toEqual([mid]);
    expect(a.onServer('Trash')).toEqual([]);
    expect(await a.folderOf(id)).toBe('Sent');
    expect((await row(id)).tags).toBe('|Sent|');
    await settled();
  });

  // Breaks: "delete forever" destroys a message somebody took out of Trash in the meantime.
  it('is not followed by a permanent delete', async () => {
    await a.connect();
    const id = await a.receive('Trash');
    const { uid, messageId } = await row(id);
    a.server.expungeOnServer('Trash', uid!);
    a.server.addMessage('INBOX', { messageId });

    await a.engine().bulkDelete('Trash', [uid!], [id]);

    expect(a.onServer('INBOX')).toEqual([messageId]);
    await settled();
  });

  // Breaks: a later action of the user on the same mail works on a row the earlier one has already sent elsewhere.
  it('keeps the row where a later action of the user put it', async () => {
    const id = await a.receive('INBOX');
    const { uid, messageId } = await row(id);
    await a.engine().bulkStar('INBOX', [uid!], [id]);
    await archive(id);
    await movedOnServer(messageId, uid!, 'Projects');

    await a.connect();

    expect(a.onServer('Archive')).toEqual([messageId]);
    expect(a.server.flagsOf('Archive', 1)).toEqual(['\\Flagged']);
    expect(await row(id)).toMatchObject({ folderId: (await folder('Archive')).id, uid: 1 });
    await settled();
  });
});

describe('an action the server cannot confirm, or not now', () => {
  const dropped = () => Object.assign(new Error('Connection not available'), { code: 'NoConnection' });
  /** A server without UIDPLUS: it moves what is there and never says where to. */
  const namesNoUids = () => {
    const move = a.server.moveMessages.bind(a.server);
    vi.spyOn(a.server, 'moveMessages').mockImplementation(async (uids, dest) => { await move(uids, dest); return null as never; });
  };

  // Breaks: the line drops at the wrong moment, the app shows the mail in Archive for good, and the server never moved it.
  it('is kept over a quit, and made once at the next start', async () => {
    await a.connect();
    namesNoUids();
    const id = await a.receive('INBOX');
    const mid = await midOf(id);
    await movedElsewhere(id, 'Projects');
    vi.spyOn(a.server, 'fetchMessageIdToUidsMap').mockRejectedValueOnce(dropped());

    await archive(id);
    expect(await a.storage.getPendingOperations()).toHaveLength(1);
    expect(await a.storage.getFailedOperations()).toEqual([]);
    a.restart();
    await a.connect();

    expect([a.onServer('Projects'), a.onServer('Archive')]).toEqual([[], [mid]]);
    expect(await row(id)).toMatchObject({ folderId: (await folder('Archive')).id, uid: 1, tags: '|Archive|read|' });
    await settled();
  });

  // Breaks: mail the user filed on the phone, in a folder made there a minute ago, disappears here with its star.
  it('reaches mail in a folder that this app has not listed yet', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    const { uid } = await row(id);
    a.server.addFolder('Reise');
    await movedElsewhere(id, 'Reise');

    expect(await a.engine().markAsStarred('INBOX', uid!, true, id)).toBe('success');

    expect(a.server.flagsOf('Reise', 1)).toEqual(['\\Flagged']);
    expect(await row(id)).toMatchObject({ id });
    await settled();
  });

  // Breaks: the Outbox says "could not be found on the mail server" about mail the server has and would not change.
  it('keeps the refusal of the folder the mail is in, not "could not be found"', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    const { uid } = await row(id);
    await movedElsewhere(id, 'Projects');
    const add = a.server.addFlags.bind(a.server);
    vi.spyOn(a.server, 'addFlags').mockImplementation(async (uids, flags) => {
      if (a.server.getCurrentFolder() === 'Projects') throw new Error('The server refused IMAP STORE');
      return add(uids, flags);
    });

    await expect(a.engine().markAsStarred('INBOX', uid!, true, id)).rejects.toThrow('refused');

    expect((await a.storage.getFailedOperations()).map((op) => op.lastError)).toEqual(['The server refused IMAP STORE']);
    expect(await row(id)).toMatchObject({ id });
  });

  // Breaks: one account's busy server holds back, or loses, what is done in another.
  it('is a matter of that account alone', async () => {
    const b = await openMailActionAccount(dir, 'b.db', [['Archive', '\\Archive']]);
    try {
      await a.connect();
      await b.connect();
      const [mine, other] = [await a.receive('INBOX'), await b.receive('INBOX')];
      vi.spyOn(a.server, 'moveMessages').mockRejectedValueOnce(new Error('Request is throttled'));
      await archive(mine);
      expect(await b.engine().bulkArchive('INBOX', [(await b.storage.getEmail(other))!.uid!], [other])).toBe('success');
      expect(await a.storage.getPendingOperations()).toHaveLength(1);
      expect(await b.storage.getPendingOperations()).toEqual([]);
      await a.connect();
      expect(a.onServer('Archive')).toHaveLength(1);
      await settled();
    } finally {
      await b.close();
    }
  });
});

describe('mail whose number is not known here', () => {
  // Breaks: archive, spam, star and read on such mail change this computer only, and the next sync takes them back.
  it('is found by its Message-ID for every action', async () => {
    await a.connect();
    const ids = [await a.receive('Projects'), await a.receive('Projects'), await a.receive('Projects'), await a.receive('Projects')];
    const mids = await Promise.all(ids.map(midOf));
    for (const id of ids) await a.storage.updateEmail(id, { uid: null as never });
    const file = (id: string, path: string) => folder(path).then((f) => a.storage.updateEmail(id, { folderId: f.id, tags: `|${path}|`, uid: null as never }));
    const engine = a.engine();

    await engine.bulkMarkAsRead('Projects', [0], [ids[3]]);
    await engine.bulkStar('Projects', [0], [ids[3]]);
    await file(ids[0], 'Archive');
    await engine.bulkArchive('Projects', [0], [ids[0]]);
    await file(ids[1], 'Spam');
    await engine.bulkMoveToSpam('Projects', [0], [ids[1]]);
    await file(ids[2], 'Trash');
    await engine.bulkMoveToTrash('Projects', [0], [ids[2]]);

    expect(a.server.flagsOf('Projects', 4)?.sort()).toEqual(['\\Flagged', '\\Seen']);
    expect([a.onServer('Archive'), a.onServer('Spam'), a.onServer('Trash'), a.onServer('Projects')]).toEqual([[mids[0]], [mids[1]], [mids[2]], [mids[3]]]);
    for (const id of ids.slice(0, 3)) expect((await row(id)).uid).toBe(1);
    await settled();
  });

  // Breaks: a sent copy or a draft that is only on this computer is removed because the server does not know it.
  it('stays here when the server never had it, and that is no failure', async () => {
    await a.connect();
    const id = await a.receive('INBOX', { uid: 0 });
    const old = await a.receive('INBOX', { uid: null as never });
    for (const one of [id, old]) {
      const { messageId } = await row(one);
      a.server.expungeOnServer('INBOX', a.server.uidsIn('INBOX')[a.onServer('INBOX').indexOf(messageId)]);
      await a.storage.updateEmail(one, { folderId: (await folder('Archive')).id, tags: '|Archive|' });
    }
    await a.receive('INBOX');

    expect(await a.engine().bulkArchive('INBOX', [0, 0], [id, old])).toBe('success');

    expect([await a.folderOf(id), await a.folderOf(old)]).toEqual(['Archive', 'Archive']);
    await settled();
  });

  // Breaks: one mail without a Message-ID in a selection keeps the whole selection from being sent.
  it('is left out when it has no Message-ID either; the others still go', async () => {
    await a.connect();
    const nameless = await a.receive('INBOX', { messageId: '<missing-0123@sarvinbox.local>', uid: null as never });
    const id = await a.receive('INBOX');

    expect(await a.engine().bulkStar('INBOX', [0, (await row(id)).uid!], [nameless, id])).toBe('success');
    await expect(a.engine().operationQueue.archive('INBOX', 0, nameless)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    expect(a.server.flagsOf('INBOX', (await row(id)).uid!)).toEqual(['\\Flagged']);
    await settled();
  });
});

describe('ghosts of moves the server never made', () => {
  // Breaks: mail that an older version filed in Trash here, and the phone in Archive, shows in both for ever.
  it('leave the folder the server does not have them in at its next full comparison', async () => {
    await a.connect();
    const id = await a.receive('Archive');
    const pending = await a.receive('Archive');
    const trash = (await folder('Trash')).id;
    for (const one of [id, pending]) await a.storage.updateEmail(one, { folderId: trash, tags: '|Trash|Archive|', uid: null as never });
    await a.receive('Trash');
    await a.engine().operationQueue.hold([{ type: 'moveToTrash', folderPath: 'Archive', uid: 0, emailId: pending, messageId: await midOf(pending) }], 60_000);

    await a.reconcile('Trash');

    expect((await row(id)).tags).toBe('|Archive|');
    expect(await a.folderOf(id)).toBe('Archive');
    expect(await a.folderOf(pending)).toBe('Trash');
  });
});
