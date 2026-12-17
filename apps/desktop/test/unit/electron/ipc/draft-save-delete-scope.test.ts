import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { UNSAVABLE_DRAFT_PART_MESSAGE } from '@sarvinbox/core';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails (CASA 3.1.4, a compromised window):
//   * drafts:save — a draft whose body or file NAMES a file or a URL is built,
//     nodemailer reads the file (or fetches the URL), and the result is written
//     to the local database and appended to the server's Drafts folder;
//   * drafts:delete by Message-ID — the Message-ID of an ordinary message (an
//     Inbox mail, a Sent reply) deletes that message's local row, and its UID,
//     a number in ITS folder, is expunged in the Drafts folder, where it names
//     some unrelated draft. A discard may only ever remove drafts, and only
//     expunge a UID that is a UID in Drafts.

const h = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>() }));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {},
  shell: {},
  app: { getPath: () => '/tmp' },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: vi.fn(),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(),
  getSyncEngineFor: vi.fn(),
  getMainWindow: vi.fn(),
  getCurrentAccountId: vi.fn(() => 'acct-1'),
  getAllAccountIds: vi.fn(() => ['acct-1']),
  sendToWindow: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({
  resolveNamedOrActiveAccountTarget: vi.fn(),
  requireTargetAccountId: vi.fn((id?: string) => id ?? 'acct-1'),
  requireAccountStorage: vi.fn(),
}));
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: vi.fn(() => 'k'.repeat(64)) }));

// eslint-disable-next-line import/order -- see local-mirror-content-hash.test.ts
import { newMigratedDb } from '../../../../../../packages/storage-node/src/test-support/test-db';
import { deleteDraftsForThread, draftRowsByMessageId, draftRowsForLiveSpace, messageIdOnlyRows, registerDraftHandlers, saveDraftToIMAP } from '../../../../electron/ipc/draft-handlers';
import { resolveNamedOrActiveAccountTarget } from '../../../../electron/services/account-target';
import { appendClient } from '../../../helpers/append-client';

const DIR = mkdtempSync(join(tmpdir(), 'draft-scope-'));
const SECRET = 'SENTINEL-draft-file-29e1';
const SECRET_FILE = join(DIR, 'hosts');
writeFileSync(SECRET_FILE, SECRET);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const DRAFTS = 'Drafts';
type Db = ReturnType<typeof newMigratedDb>;

function mailbox(): Db {
  const db = newMigratedDb();
  const folder = db.prepare('INSERT OR IGNORE INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)');
  folder.run('f-inbox', 'INBOX', 'INBOX', null);
  folder.run('f-drafts', 'Drafts', DRAFTS, '\\Drafts');
  folder.run('f-sent', 'Sent', 'Sent', '\\Sent');
  folder.run('f-trash', 'Trash', 'Trash', '\\Trash');
  db.prepare(`INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date)
              VALUES ('t-1', 'Plan', '<orig@y>', '<orig@y>', 1700000000)`).run();
  return db;
}

/** A row filed in `folder` (its PRIMARY folder: the one its uid numbers it in). */
function addRow(db: Db, row: { id: string; folder: string; tags: string; uid: number; messageId?: string }) {
  db.prepare(`
    INSERT INTO emails (id, message_id, thread_id, folder_id, tags, from_address, to_address, subject, date,
                        clean_body, raw_body, content_type, content_hash, uid, in_reply_to)
    VALUES (?, ?, 't-1', ?, ?, 'me@x.com', 'them@y.com', 'Re: Plan', 1700000000, 'body', 'body', 'text', ?, ?, '<orig@y>')
  `).run(row.id, row.messageId ?? `<${row.id}@x>`, row.folder, row.tags, `hash-${row.id}`, row.uid);
}

const idsLeft = (db: Db): string[] =>
  (db.prepare('SELECT id FROM emails ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);

const storageOver = (db: unknown) => ({
  db,
  getFolders: async () => [
    { id: 'f-inbox', name: 'INBOX', path: 'INBOX', type: 'inbox' },
    { id: 'f-drafts', name: 'Drafts', path: DRAFTS, specialUse: '\\Drafts', type: 'drafts' },
    { id: 'f-sent', name: 'Sent', path: 'Sent', specialUse: '\\Sent', type: 'sent' },
    { id: 'f-trash', name: 'Trash', path: 'Trash', specialUse: '\\Trash', type: 'trash' },
  ],
});

/** A connected engine whose Drafts folder holds `onServer` (Message-ID key → UID). */
function onlineEngine(onServer: Array<[string, number]> = []) {
  const conn = {
    selectFolder: vi.fn(async () => {}),
    fetchMessageIdToUidMap: vi.fn(async () => new Map(onServer)),
    deleteAndExpunge: vi.fn(async (_uids: number[]) => {}),
  };
  return { conn, engine: { isConnected: () => true, deleteEmail: vi.fn(), getClient: () => conn } };
}

const call = (name: string, ...args: unknown[]) => h.handlers.get(name)!({}, ...args) as Promise<any>;

beforeEach(() => {
  h.handlers.clear();
  vi.clearAllMocks();
  registerDraftHandlers();
});

describe('drafts:save refuses a part that names a file or a URL', () => {
  // Breaks: THE regression — the body or file is resolved by nodemailer: the
  // file is read, written to the local draft row and appended to the server.
  it.each<[string, Record<string, unknown>]>([
    ['an html body { path }', { htmlBody: { path: SECRET_FILE } }],
    ['a text body { href }', { body: { href: 'http://127.0.0.1:9/x' } }],
    ['a file with a path', { attachments: [{ filename: 'hosts', content: 'eA==', path: SECRET_FILE }] }],
    ['a file whose content is { path }', { attachments: [{ filename: 'hosts', content: { path: SECRET_FILE } }] }],
  ])('refuses %s before anything is written', async (_label, parts) => {
    const db = mailbox();
    const appendMessage = vi.fn(async () => 11);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => true, getClient: () => ({ appendMessage }) }, accountId: 'acct-1',
    } as any);

    const res = await call('drafts:save', { to: 'a@x.com', subject: 's', accountEmail: 'me@x.com', ...parts });

    expect(res).toEqual({ success: false, error: UNSAVABLE_DRAFT_PART_MESSAGE });
    expect(appendMessage).not.toHaveBeenCalled();
    expect(resolveNamedOrActiveAccountTarget).not.toHaveBeenCalled();
    expect(idsLeft(db)).toEqual([]);
  });

  // Breaks: the guard blocks the composer's drafts — html with inline images
  // (a cid reference, a pasted data: URI) and base64 files.
  it('still saves html with inline images and the composer\'s files', async () => {
    const appendMessage = vi.fn(async () => 11);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(mailbox()), syncEngine: { isConnected: () => true, getClient: () => ({ appendMessage }) }, accountId: 'acct-1',
    } as any);

    const res = await call('drafts:save', {
      to: 'a@x.com', subject: 's', accountEmail: 'me@x.com', body: 'see',
      htmlBody: '<p>see</p><img src="cid:logo@x"><img src="data:image/png;base64,iVBORw0KGgo=">',
      attachments: [{ filename: 'invoice.pdf', content: Buffer.from('%PDF-1.7').toString('base64'), contentType: 'application/pdf' }],
    });

    expect(res).toMatchObject({ success: true });
    const raw = String((appendMessage.mock.calls[0] as unknown[])[1]);
    expect(raw).toContain('filename=invoice.pdf');
    expect(raw).toContain('cid:logo@x');
  });

  // Breaks: the second layer. A main-process caller (the AI auto-drafter)
  // bypasses the IPC check; the draft builder must still never read a file.
  it('never reads a file even for a caller past the IPC check', async () => {
    const appendMessage = vi.fn(async () => 11);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(mailbox()), syncEngine: { isConnected: () => true, getClient: () => ({ appendMessage }) }, accountId: 'acct-1',
    } as any);

    await expect(saveDraftToIMAP({ to: 'a@x.com', accountEmail: 'me@x.com', htmlBody: { path: SECRET_FILE } as any }))
      .rejects.toMatchObject({ code: 'EFILEACCESS' });
    expect(appendMessage).not.toHaveBeenCalled();
  });
});

describe('drafts:delete by Message-ID removes drafts only', () => {
  // Breaks: THE regression — the Message-ID of an Inbox message deleted that
  // message locally, and expunged its INBOX uid (7) in the Drafts folder.
  it('deletes nothing, here or on the server, for the Message-ID of an ordinary message', async () => {
    const db = mailbox();
    addRow(db, { id: 'inbox', folder: 'f-inbox', tags: '|INBOX|', uid: 7 });
    addRow(db, { id: 'sent', folder: 'f-sent', tags: '|Sent|', uid: 9 });
    const { conn, engine } = onlineEngine([['inbox@x', 77]]);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await call('drafts:delete', { messageId: '<inbox@x>', accountId: 'acct-1' });
    await call('drafts:delete', { messageId: '<sent@x>', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual(['inbox', 'sent']);
    expect(conn.deleteAndExpunge).not.toHaveBeenCalled();
    expect(engine.deleteEmail).not.toHaveBeenCalled();
  });

  // Same, offline: nothing is queued for the server either.
  it('queues nothing offline for the Message-ID of an ordinary message', async () => {
    const db = mailbox();
    addRow(db, { id: 'inbox', folder: 'f-inbox', tags: '|INBOX|', uid: 7 });
    const deleteEmail = vi.fn(async () => ({ success: true }));
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => false, deleteEmail },
    } as any);

    const res = await call('drafts:delete', { messageId: '<inbox@x>', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual(['inbox']);
    expect(deleteEmail).not.toHaveBeenCalled();
    expect(res).toMatchObject({ success: true, queued: 0 });
  });

  // Breaks: the same rule on the thread path — a discard naming the thread AND
  // a non-draft Message-ID took that message with the thread's drafts.
  it('spares a non-draft Message-ID named alongside a thread', async () => {
    const db = mailbox();
    addRow(db, { id: 'draft', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    addRow(db, { id: 'inbox', folder: 'f-inbox', tags: '|INBOX|', uid: 7 });
    const deleteEmail = vi.fn(async () => ({ success: true }));
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => false, deleteEmail },
    } as any);

    await call('drafts:delete', { threadId: 't-1', messageId: '<inbox@x>', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual(['inbox']);
    expect(deleteEmail.mock.calls).toEqual([[DRAFTS, 41, '<draft@x>']]); // CHANGED: + the draft's Message-ID, so the queue can find it again after a UIDVALIDITY reset
  });

  // Breaks: the stand-in kept for a Message-ID with no local row deletes an
  // ordinary message a sync filed under that id meanwhile — the local delete
  // must take drafts only, whatever its ids name by then.
  it('never deletes a non-draft row that took the Message-ID after the rows were read', async () => {
    const db = mailbox();
    const realPrepare = db.prepare.bind(db);
    // The sync lands between the read (no row: a server-only draft) and the delete.
    (db as any).prepare = (sql: string) => {
      if (sql.startsWith('DELETE FROM emails WHERE message_id IN')) addRow(db, { id: 'arrived', folder: 'f-inbox', tags: '|INBOX|', uid: 8, messageId: '<late@x>' });
      return realPrepare(sql);
    };
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => false, deleteEmail: vi.fn() },
    } as any);

    await call('drafts:delete', { messageId: '<late@x>', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual(['arrived']);
  });

  // The ordinary case is unchanged: a draft filed in Drafts goes, by its UID.
  it('deletes a draft filed in Drafts by its stored UID', async () => {
    const db = mailbox();
    addRow(db, { id: 'draft', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    const { conn, engine } = onlineEngine();
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    const res = await call('drafts:delete', { messageId: '<draft@x>', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual([]);
    expect(conn.deleteAndExpunge).toHaveBeenCalledWith([41]);
    expect(res).toMatchObject({ success: true, imap: true, deleted: 1 });
  });

  // Unchanged: a draft that reached the server but has no local row is still
  // found in Drafts by its Message-ID (the autosave's replace-in-place).
  it('still finds a server-only draft in Drafts by its Message-ID', async () => {
    const db = mailbox();
    const { conn, engine } = onlineEngine([['ghost@x', 55]]);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await call('drafts:delete', { messageId: '<ghost@x>', accountId: 'acct-1' });

    expect(conn.deleteAndExpunge).toHaveBeenCalledWith([55]);
  });
});

describe('a draft row filed outside Drafts never lends its UID to the Drafts expunge', () => {
  // Breaks: a draft-tagged row filed in Trash (uid 3 in TRASH) had uid 3
  // expunged in Drafts, deleting whichever draft has number 3 there. It is
  // located in Drafts by its Message-ID instead.
  it('drafts:delete resolves it by Message-ID, online', async () => {
    const db = mailbox();
    addRow(db, { id: 'trashed', folder: 'f-trash', tags: '|Trash|draft|', uid: 3 });
    const { conn, engine } = onlineEngine([['trashed@x', 64]]);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await call('drafts:delete', { messageId: '<trashed@x>', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual([]);
    expect(conn.deleteAndExpunge).toHaveBeenCalledWith([64]);
  });

  // Offline there is no Message-ID scan; the foreign UID is not queued.
  // CHANGED: the row with no Drafts UID is now queued by its Message-ID alone
  // (uid 0 + Message-ID; the queue finds its Drafts copy, if any, when it
  // runs), as the online path already looked it up — before, nothing was
  // queued for it and its Drafts copy re-synced.
  it('drafts:delete by thread queues only Drafts UIDs, offline', async () => {
    const db = mailbox();
    addRow(db, { id: 'draft', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    addRow(db, { id: 'trashed', folder: 'f-trash', tags: '|Trash|draft|', uid: 3 });
    const deleteEmail = vi.fn(async () => ({ success: true }));
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => false, deleteEmail },
    } as any);

    await call('drafts:delete', { threadId: 't-1', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual([]);
    expect(deleteEmail.mock.calls).toEqual([
      [DRAFTS, 41, '<draft@x>'], // CHANGED: + the draft's Message-ID, so the queue can find it again after a UIDVALIDITY reset
      [DRAFTS, 0, '<trashed@x>'], // never Trash's UID 3
    ]);
  });

  // Breaks: the post-send cleanup made the same mistake.
  it('the post-send cleanup expunges only Drafts UIDs', async () => {
    const db = mailbox();
    addRow(db, { id: 'draft', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    addRow(db, { id: 'trashed', folder: 'f-trash', tags: '|Trash|draft|', uid: 3 });
    const { conn, engine } = onlineEngine();
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await deleteDraftsForThread('acct-1', 't-1');

    expect(conn.deleteAndExpunge).toHaveBeenCalledWith([41]);
  });

  // Breaks: the junk-draft sweep made the same mistake.
  it('drafts:cleanup expunges only Drafts UIDs and deletes only drafts', async () => {
    const db = mailbox();
    addRow(db, { id: 'draft', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    addRow(db, { id: 'trashed', folder: 'f-trash', tags: '|Trash|draft|', uid: 3 });
    addRow(db, { id: 'sentcopy', folder: 'f-sent', tags: '|Sent|', uid: 900 });
    const conn = { selectFolder: vi.fn(async () => {}), fetchMessageIdToUidMap: vi.fn(async () => new Map()), deleteAndExpunge: vi.fn(async () => {}), search: vi.fn(async () => []) };
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db),
      syncEngine: { isConnected: () => true, connectionPool: { withConnection: async (fn: (c: unknown) => unknown) => fn(conn) } },
    } as any);

    await call('drafts:cleanup', { accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual(['sentcopy']);
    expect(conn.deleteAndExpunge).toHaveBeenCalledWith([41]);
  });
});

describe('draftRowsByMessageId', () => {
  const draftSql = "instr(emails.tags, '|draft|') > 0";

  // Breaks: with no Drafts folder the stored UID is trusted anyway.
  it('gives no row a Drafts UID when there is no Drafts folder', () => {
    const db = mailbox();
    addRow(db, { id: 'draft', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    expect(draftRowsByMessageId(db, draftSql, null, '<draft@x>')).toEqual([{ message_id: '<draft@x>', uid: 0 }]);
    expect(draftRowsByMessageId(db, draftSql, DRAFTS, '<draft@x>')).toEqual([{ message_id: '<draft@x>', uid: 41 }]);
  });
});

// What breaks if this fails: discarding a draft right after the server reset
// the Drafts folder (a rebuilt mailbox, a provider migration — before the sync
// has re-keyed it) expunges the stored UID, which now names ANOTHER draft. The
// stored UIDs are used only while Drafts still reports the UIDVALIDITY they
// were stored under; otherwise each draft is found by its Message-ID.
describe('a draft delete never trusts a Drafts UID from before a reset', () => {
  /** Drafts stored under UIDVALIDITY 1 locally; the server now reports `live`. */
  function resetMailbox(stored: number | null = 1) {
    const db = mailbox();
    db.prepare("UPDATE folders SET uid_validity = ? WHERE id = 'f-drafts'").run(stored);
    addRow(db, { id: 'draft', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    return db;
  }
  /** A connected engine whose Drafts reports `live` and holds the draft at 64 (41 is another draft now). */
  function engineReporting(live: number) {
    const conn = {
      selectFolder: vi.fn(async () => {}),
      getCurrentMailboxState: () => ({ path: DRAFTS, uidValidity: live }),
      fetchMessageIdToUidMap: vi.fn(async () => new Map([['draft@x', 64], ['someone-else@x', 41]])),
      deleteAndExpunge: vi.fn(async (_uids: number[]) => {}),
      search: vi.fn(async () => []),
    };
    return {
      conn,
      engine: { isConnected: () => true, deleteEmail: vi.fn(), getClient: () => conn, connectionPool: { withConnection: async (fn: (c: unknown) => unknown) => fn(conn) } },
    };
  }

  it('drafts:delete finds the draft by Message-ID after a reset, never expunging the stale UID', async () => {
    const db = resetMailbox();
    const { conn, engine } = engineReporting(2);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    const res = await call('drafts:delete', { messageId: '<draft@x>', accountId: 'acct-1' });

    expect(conn.deleteAndExpunge.mock.calls).toEqual([[[64]]]);
    expect(res).toMatchObject({ success: true, imap: true, deleted: 1 });
  });

  it('the post-send cleanup does the same', async () => {
    const db = resetMailbox();
    const { conn, engine } = engineReporting(2);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await deleteDraftsForThread('acct-1', 't-1');

    expect(conn.deleteAndExpunge.mock.calls).toEqual([[[64]]]);
  });

  it('the junk-draft sweep does the same', async () => {
    const db = resetMailbox();
    const { conn, engine } = engineReporting(2);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await call('drafts:cleanup', { accountId: 'acct-1' });

    expect(conn.deleteAndExpunge.mock.calls).toEqual([[[64]]]);
  });

  // The common case must cost nothing extra: same space → the stored UID, no scan.
  it('uses the stored UID, with no scan, while the UID space is unchanged', async () => {
    const db = resetMailbox();
    const { conn, engine } = engineReporting(1);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await call('drafts:delete', { messageId: '<draft@x>', accountId: 'acct-1' });

    expect(conn.deleteAndExpunge.mock.calls).toEqual([[[41]]]);
    expect(conn.fetchMessageIdToUidMap).not.toHaveBeenCalled();
  });

  // Nothing vouches for a stored UID whose space was never recorded.
  it('finds the draft by Message-ID when the stored UID space is unknown', async () => {
    const db = resetMailbox(null);
    const { conn, engine } = engineReporting(1);
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ storage: storageOver(db), syncEngine: engine } as any);

    await call('drafts:delete', { messageId: '<draft@x>', accountId: 'acct-1' });

    expect(conn.deleteAndExpunge.mock.calls).toEqual([[[64]]]);
  });

  // Multi-account: each delete compares against ITS account's Drafts.
  it('each account is checked against its own Drafts folder', async () => {
    const reset = resetMailbox(1);
    const steady = resetMailbox(7);
    const one = engineReporting(2);
    const two = engineReporting(7);
    vi.mocked(resolveNamedOrActiveAccountTarget)
      .mockResolvedValueOnce({ storage: storageOver(reset), syncEngine: one.engine } as any)
      .mockResolvedValueOnce({ storage: storageOver(steady), syncEngine: two.engine } as any);

    await call('drafts:delete', { messageId: '<draft@x>', accountId: 'acct-1' });
    await call('drafts:delete', { messageId: '<draft@x>', accountId: 'acct-2' });

    expect(one.conn.deleteAndExpunge.mock.calls).toEqual([[[64]]]);
    expect(two.conn.deleteAndExpunge.mock.calls).toEqual([[[41]]]);
  });
});

// What breaks if this fails: a Gmail draft is filed under All Mail, so it has
// no Drafts UID locally. Discarding it offline queued nothing and reported
// success; the server copy then re-synced as the draft "coming back".
describe('an offline discard of a draft with no Drafts UID', () => {
  it('queues a server delete by its Message-ID alone', async () => {
    const db = mailbox();
    db.prepare("INSERT INTO folders (id, name, path, special_use) VALUES ('f-all', 'All Mail', '[Gmail]/All Mail', '\\All')").run();
    addRow(db, { id: 'gm', folder: 'f-all', tags: '|[Gmail]/All Mail|Drafts|draft|', uid: 5120 });
    const deleteEmail = vi.fn(async () => 'queued');
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => false, deleteEmail },
    } as any);

    const res = await call('drafts:delete', { threadId: 't-1', accountId: 'acct-1' });

    expect(idsLeft(db)).toEqual([]);
    expect(deleteEmail.mock.calls).toEqual([[DRAFTS, 0, '<gm@x>']]); // never All Mail's UID 5120
    expect(res).toMatchObject({ success: true, imap: false, queued: 1 });
  });

  // The same when the in-line delete fails mid-way (the connection died).
  it('queues it by Message-ID when the in-line delete fails too', async () => {
    const db = mailbox();
    addRow(db, { id: 'gm', folder: 'f-inbox', tags: '|INBOX|Drafts|draft|', uid: 9 });
    const deleteEmail = vi.fn(async () => 'queued');
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db),
      syncEngine: { isConnected: () => true, deleteEmail, getClient: () => ({ selectFolder: async () => { throw new Error('Connection not available'); } }) },
    } as any);

    const res = await call('drafts:delete', { messageId: '<gm@x>', accountId: 'acct-1' });

    expect(deleteEmail.mock.calls).toEqual([[DRAFTS, 0, '<gm@x>']]);
    expect(res).toMatchObject({ success: true, imap: false, queued: 1 });
  });

  // A queue refusal for one draft does not stop the others, and is counted.
  it('counts only the deletes the queue accepted', async () => {
    const db = mailbox();
    addRow(db, { id: 'a', folder: 'f-inbox', tags: '|INBOX|draft|', uid: 1 });
    addRow(db, { id: 'b', folder: 'f-drafts', tags: '|Drafts|draft|', uid: 41 });
    const deleteEmail = vi.fn(async (_p: string, uid: number) => { if (uid === 0) throw new Error('database is locked'); return 'queued'; });
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => false, deleteEmail },
    } as any);

    const res = await call('drafts:delete', { threadId: 't-1', accountId: 'acct-1' });

    expect(deleteEmail).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({ success: true, imap: false, queued: 1 });
  });
});

describe('messageIdOnlyRows', () => {
  // Breaks: a row with a real Drafts UID is queued twice (by UID and by
  // Message-ID), or a row with no Message-ID queues a delete of nothing.
  it('lists the Message-IDs of rows with no Drafts UID, once each', () => {
    expect(messageIdOnlyRows([
      { message_id: '<a@x>', uid: 0 }, { message_id: '<a@x>', uid: null }, { message_id: '<b@x>', uid: 7 },
      { message_id: null, uid: 0 }, { message_id: '<c@x>', uid: -1 },
    ])).toEqual(['<a@x>', '<c@x>']);
    expect(messageIdOnlyRows([])).toEqual([]);
  });
});

describe('draftRowsForLiveSpace', () => {
  const rows = [{ message_id: '<a@x>', uid: 41 }];
  it('keeps the rows when the live space is the stored one, or the server reports none', () => {
    expect(draftRowsForLiveSpace({ getCurrentMailboxState: () => ({ uidValidity: 3 }) }, rows, 3)).toEqual({ rows, uidSpaceChanged: false });
    expect(draftRowsForLiveSpace({ getCurrentMailboxState: () => null }, rows, 3)).toEqual({ rows, uidSpaceChanged: false });
    expect(draftRowsForLiveSpace({}, rows, null)).toEqual({ rows, uidSpaceChanged: false });
  });
  it('clears every stored UID when the space changed or the stored one is unknown', () => {
    const cleared = { rows: [{ message_id: '<a@x>', uid: 0 }], uidSpaceChanged: true };
    expect(draftRowsForLiveSpace({ getCurrentMailboxState: () => ({ uidValidity: 4 }) }, rows, 3)).toEqual(cleared);
    expect(draftRowsForLiveSpace({ getCurrentMailboxState: () => ({ uidValidity: 4 }) }, rows, null)).toEqual(cleared);
    expect(rows[0].uid).toBe(41); // the caller's rows are not changed (the queue fallback still needs them)
  });
});

// What breaks if this fails: a draft whose APPEND did not happen (the session
// ended under it) was reported as saved to the server — so it never reached
// the user's other devices or webmail, and nothing said so. The local draft
// must stay (the composer's next save appends again) and the result must say
// the server copy is missing.
describe('drafts:save when the APPEND did not happen', () => {
  const save = (client: unknown, db: Db) => {
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: storageOver(db), syncEngine: { isConnected: () => true, getClient: () => client }, accountId: 'acct-1',
    } as any);
    return call('drafts:save', { to: 'a@x.com', subject: 'Plan', body: 'see', accountEmail: 'me@x.com' });
  };
  const draftRow = (db: Db, messageId: string) =>
    db.prepare('SELECT uid, folder_id FROM emails WHERE message_id = ?').get(messageId) as { uid: number | null; folder_id: string } | undefined;

  it('keeps the local draft and reports the failed upload when the APPEND was lost', async () => {
    const db = mailbox();
    const { client, inner } = appendClient('lost');

    const res = await save(client, db);

    expect(inner.append).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ success: true, error: expect.stringMatching(/^IMAP append failed/) });
    expect(draftRow(db, res.messageId)).toMatchObject({ folder_id: 'f-drafts', uid: 0 });
  });

  it('keeps the local draft and reports a refused APPEND too', async () => {
    const db = mailbox();
    const res = await save(appendClient('refused').client, db);
    expect(res.error).toMatch(/^IMAP append failed/);
    expect(draftRow(db, res.messageId)).toBeDefined();
  });

  // The ordinary case is unchanged: saved, with the server's UID on the row.
  it('stamps the server UID when the APPEND went through', async () => {
    const db = mailbox();
    const res = await save(appendClient('ok', 88).client, db);
    expect(res.error).toBeUndefined();
    expect(draftRow(db, res.messageId)).toMatchObject({ uid: 88 });
  });
});
