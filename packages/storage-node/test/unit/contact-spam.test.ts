// Mail in Spam and the address book (LT-051).
//
// A lottery mail that the server filed as Spam put its sender near the top of
// Contacts and into the To suggestions. Mail in Spam makes nobody a contact,
// whichever way it got there, and "Not spam" makes them one again.
//
// Real SQLite, full production schema, two mailboxes on one shared directory.

/* eslint-disable import/order -- the facade import is deliberately placed after
   the `Module._load` patch; see the note in sqlite-storage.test.ts. */
import { mkdtempSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as emailRepoModule from '../../src/repositories/email-repository';
import { TestDatabaseCtor } from '../../src/test-support/test-db';

vi.mock('better-sqlite3', () => ({ default: TestDatabaseCtor }));

const nodeModule = Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown };
const originalModuleLoad = nodeModule._load;
nodeModule._load = function (request, parent, isMain) {
  if (request === './repositories/email-repository') return emailRepoModule;
  return originalModuleLoad.call(this, request, parent, isMain);
};

// eslint-disable-next-line import/first
import { SQLiteStorage } from '../../src/sqlite-storage';
/* eslint-enable import/order */

const T0 = 1_700_000_000;
const WORK = 'acct-me-acme.test--imap.acme.test';
const HOME = 'acct-me-home.test--imap.home.test';
const SPAMMER = 'win@lottery.test';

let dir = '';
const open: SQLiteStorage[] = [];

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'contact-spam-')); });
afterEach(async () => {
  for (const storage of open.splice(0)) {
    await settle(storage);
    await storage.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

const folder = (id: string, path: string, specialUse: string | null = null): FolderRecord => ({
  id, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
  totalCount: 0, unreadCount: 0, specialUse, subscribed: true, createdAt: T0, updatedAt: T0,
});

async function mailbox(accountId = WORK): Promise<SQLiteStorage> {
  const storage = new SQLiteStorage({ dbPath: join(dir, `${accountId}.db`), accountId });
  open.push(storage);
  await storage.initialize();
  await storage.syncFolders([
    folder('f-inbox', 'INBOX', '\\Inbox'),
    folder('f-sent', 'Gesendet', '\\Sent'),
    // Known by its role only: no English word in its name.
    folder('f-junk', 'Unerwünscht', '\\Junk'),
    folder('f-archive', 'Archiv', '\\Archive'),
    folder('f-bin', 'Papierkorb', '\\Trash'),
  ]);
  return storage;
}

const mail = (id: string, over: Partial<EmailRecord> = {}): EmailRecord => ({
  id, messageId: `<${id}@mail.test>`, threadId: `t-${id}`, folderId: 'f-inbox', uid: 1,
  tags: '|INBOX|', subject: `Subject ${id}`, fromAddress: SPAMMER, fromName: 'Lucky Winner',
  toAddress: 'me@acme.test', toNames: null, ccAddress: null, ccNames: null, bccAddress: null, bccNames: null,
  replyTo: null, date: T0, receivedDate: T0, cleanBody: 'hello', rawBody: '<p>hello</p>', contentType: 'html',
  contentHash: `h-${id}`, inReplyTo: null, references: null, priority: null, hasAttachments: false,
  attachmentCount: 0, attachmentNames: null, attachmentSizes: null, hasEmbedding: false,
  embeddingLastGenerated: null, createdAt: T0, updatedAt: T0, ...over,
});
const JUNK = { folderId: 'f-junk', tags: '|Unerwünscht|' };
const INBOX = { folderId: 'f-inbox', tags: '|INBOX|' };
const BIN = { folderId: 'f-bin', tags: '|Papierkorb|' };
const inJunk = (id: string, over: Partial<EmailRecord> = {}) => mail(id, { ...JUNK, ...over });

const db = (storage: SQLiteStorage): Database.Database => (storage as unknown as { db: Database.Database }).db;

/** Wait for the counting that inserts and moves started in the background. */
async function settle(storage: SQLiteStorage): Promise<void> {
  await (storage as unknown as { contactWork?: Promise<void> }).contactWork;
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}
const move = async (storage: SQLiteStorage, id: string, to: { folderId: string; tags: string }) => {
  await storage.updateEmail(id, to);
  await settle(storage);
};
/** Everybody Contacts shows and To suggests, and the number the page gives for them. */
const listed = async (storage: SQLiteStorage) => {
  const people = await storage.getContacts({ limit: 50, offset: 0 });
  expect(await storage.getContactsCount()).toBe(people.length);
  expect(await storage.getContacts({ limit: 50, offset: 0, search: 'lottery' }))
    .toEqual(people.filter((person) => person.email === SPAMMER));
  return people.map((person) => person.email).sort();
};

describe('mail in Spam', () => {
  // Breaks: whoever sends spam stands in Contacts under "Recently active" and is suggested in To,
  // on arrival or as soon as the user presses Scan.
  it('makes nobody a contact, on arrival, by Scan or by the filter\'s mark', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([
      inJunk('win'),
      mail('marked', { tags: '|INBOX|spam|', fromAddress: 'cheap@pills.test' }),
      mail('friend', { fromAddress: 'asha@acme.test', fromName: 'Asha Rao' }),
    ]);
    await settle(storage);
    expect(await listed(storage)).toEqual(['asha@acme.test']);
    await storage.recountContacts({ create: true });
    expect(await listed(storage)).toEqual(['asha@acme.test']);
    // The filter still learns from it: how much this sender sends is not forgotten.
    expect((await storage.getSenderStats(SPAMMER))?.receivedCount).toBe(1);
  });

  // Breaks: a reported spammer stays in Contacts for good; or "Not spam" leaves the person out.
  it('takes the contact away when it is reported, and Not spam brings it back', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win')]);
    await settle(storage);
    expect(await listed(storage)).toEqual([SPAMMER]);

    await move(storage, 'win', JUNK);
    expect(await listed(storage)).toEqual([]);
    // Emptying Spam, or a recount after it, must not put the spammer in the address book.
    await storage.recountContacts();
    expect(await listed(storage)).toEqual([]);

    await move(storage, 'win', INBOX);
    expect(await listed(storage)).toEqual([SPAMMER]);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ emailCount: 1, receivedCount: 1, name: 'Lucky Winner' });
  });

  // Breaks: a contact made from a wrongly filed first mail never appears after "Not spam".
  it('makes the contact when mail that arrived in Spam is taken out', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([inJunk('one'), inJunk('two', { date: T0 + 60 })]);
    await settle(storage);
    expect(await storage.getContactByEmail(SPAMMER)).toBeNull();
    await move(storage, 'two', INBOX);
    expect(await listed(storage)).toEqual([SPAMMER]);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ emailCount: 1, receivedCount: 1, firstSeen: T0 + 60 });
  });

  // Breaks: emptying Spam puts everybody the user reported back into Contacts.
  it('keeps them out when Spam is emptied', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win')]);
    await settle(storage);
    await move(storage, 'win', JUNK);
    await storage.deleteEmail('win');
    await storage.recountContacts();
    await storage.recountContacts({ create: true });
    expect(await listed(storage)).toEqual([]);
  });

  // Breaks: one message in Spam hides somebody the user writes with, or wipes what was sent to them.
  it('hides nobody who has other mail, in this mailbox or in another', async () => {
    const storage = await mailbox();
    const home = await mailbox(HOME);
    await storage.insertEmailBatch([
      mail('kept'), inJunk('spam'),
      mail('sent', { folderId: 'f-sent', tags: '|Gesendet|', fromAddress: 'me@acme.test', toAddress: 'ravi@acme.test' }),
      mail('ravi', { fromAddress: 'ravi@acme.test' }),
    ]);
    await settle(storage);
    await move(storage, 'ravi', JUNK);
    expect(await listed(storage)).toEqual(['ravi@acme.test', SPAMMER]);
    expect(await storage.getContactByEmail('ravi@acme.test')).toMatchObject({ emailCount: 1, sentCount: 1, receivedCount: 0 });

    await home.insertEmailBatch([mail('at-home')]);
    await settle(home);
    await move(storage, 'kept', JUNK);
    expect(await listed(storage)).toEqual(['ravi@acme.test', SPAMMER]);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ emailCount: 1 });
  });

  // Breaks: a contact the user named, starred, wrote notes on or typed a profile for disappears
  // because its last mail was filed as spam.
  it.each([
    ['named', (storage: SQLiteStorage, id: string) => storage.updateContact(id, { displayName: 'My uncle' })],
    ['starred', (storage: SQLiteStorage, id: string) => storage.updateContact(id, { isFavorite: true })],
    ['noted', (storage: SQLiteStorage, id: string) => storage.updateContact(id, { notes: 'Met in Pune' })],
    ['sorted', (storage: SQLiteStorage, id: string) => storage.updateContact(id, { contactTypeSource: 'user' })],
  ])('keeps a contact the user has %s', async (_what, change) => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win')]);
    await settle(storage);
    await change(storage, (await storage.getContactByEmail(SPAMMER))!.id);
    await move(storage, 'win', JUNK);
    expect(await listed(storage)).toEqual([SPAMMER]);
  });

  // Breaks: AI reads the signature of a spam mail, or a photo is looked up for its sender.
  it('has no details looked up for its sender', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win')]);
    await settle(storage);
    expect(await storage.getContactEnrichmentCandidates()).toHaveLength(1);
    expect(await storage.getContactsNeedingAvatar(10, T0)).toHaveLength(1);
    await move(storage, 'win', JUNK);
    expect(await storage.getContactEnrichmentCandidates()).toEqual([]);
    expect(await storage.getContactsNeedingAvatar(10, T0)).toEqual([]);
  });
});

describe('mail moved into or out of Spam', () => {
  // Breaks: another mail program or the phone moves a message to Spam or back, and this app goes on
  // showing the contact, or never does again.
  it('follows a move made in another program', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win')]);
    await settle(storage);
    await storage.deleteEmail('win');
    await storage.insertEmailBatch([inJunk('win-again', { messageId: '<win@mail.test>' })]);
    await settle(storage);
    expect(await listed(storage)).toEqual([]);

    await storage.deleteEmail('win-again');
    await storage.insertEmailBatch([mail('win-back', { messageId: '<win@mail.test>' })]);
    await settle(storage);
    expect(await listed(storage)).toEqual([SPAMMER]);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ emailCount: 1, receivedCount: 1 });
    expect((await storage.getSenderStats(SPAMMER))?.receivedCount).toBe(1);
  });

  /** A move made here, and the same move made in another program: gone from one folder, new in another. */
  const ways: Array<[string, (storage: SQLiteStorage, to: { folderId: string; tags: string }) => Promise<void>]> = [
    ['here', (storage, to) => move(storage, 'win', to)],
    ['in another program', async (storage, to) => {
      const { id } = (await storage.getEmailByMessageId('<win@mail.test>'))!;
      await storage.deleteEmail(id);
      await storage.insertEmailBatch([mail(`${id}+`, { messageId: '<win@mail.test>', ...to })]);
      await settle(storage);
    }],
  ];

  // Breaks: whoever sends spam becomes a contact the moment that spam is deleted (the phone, webmail or
  // this app moves it from Spam to Trash), or with the next Scan.
  it.each(ways)('makes nobody a contact when spam is deleted %s', async (_where, moveTo) => {
    const storage = await mailbox();
    await storage.insertEmailBatch([inJunk('win')]);
    await settle(storage);
    await moveTo(storage, BIN);
    expect(await listed(storage)).toEqual([]);
    for (const create of [false, true]) {
      await storage.recountContacts({ create });
      expect(await listed(storage)).toEqual([]);
    }
    // Trash numbered anew by the server, then a move within it: still spam.
    await moveTo(storage, { ...BIN, tags: '|Papierkorb|read|' });
    await storage.recountContacts({ create: true });
    expect(await listed(storage)).toEqual([]);
    // How much this sender sends is still known.
    expect((await storage.getSenderStats(SPAMMER))?.receivedCount).toBe(1);

    // Taken out of Trash, it is wanted, and deleting it later is like deleting any mail.
    await moveTo(storage, INBOX);
    expect(await listed(storage)).toEqual([SPAMMER]);
    await moveTo(storage, BIN);
    await storage.recountContacts({ create: true });
    expect(await listed(storage)).toEqual([SPAMMER]);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ emailCount: 1, receivedCount: 1 });
  });

  // Breaks: a reported spammer is a contact again as soon as the reported mail is deleted, because the
  // mail in Trash counts.
  it.each(ways)('keeps the contact away when the reported mail is deleted %s', async (_where, moveTo) => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win'), inJunk('older')]);
    await settle(storage);
    await move(storage, 'older', BIN);
    expect(await listed(storage)).toEqual([SPAMMER]);
    await moveTo(storage, JUNK);
    expect(await listed(storage)).toEqual([]);
    await moveTo(storage, BIN);
    await storage.recountContacts({ create: true });
    expect(await listed(storage)).toEqual([]);
  });

  // Breaks: somebody the user knows vanishes from Contacts because their mail lies in Trash, or one
  // of their mails was filed as spam and deleted.
  it('hides nobody whose ordinary mail was deleted', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win'), inJunk('spam')]);
    await settle(storage);
    await move(storage, 'win', BIN);
    await move(storage, 'spam', BIN);
    await storage.recountContacts({ create: true });
    expect(await listed(storage)).toEqual([SPAMMER]);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ emailCount: 1, receivedCount: 1 });
  });

  // Breaks: the counting after a move failed (a busy database), and the next Scan or the same move,
  // done again, takes deleted spam for ordinary mail, or never brings back who was taken out of Trash.
  it.each(['Scan', 'the next move'])('knows deleted spam although counting it failed: %s', async (next) => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win'), mail('other', { fromAddress: 'asha@acme.test' })]);
    await settle(storage);
    const repo = (storage as unknown as { contactRepo: { restateReceived(...args: unknown[]): Promise<number> } }).contactRepo;
    const failing = vi.spyOn(repo, 'restateReceived').mockRejectedValue(new Error('database is locked'));
    const again = async (id: string) => {
      failing.mockRestore();
      if (next === 'Scan') await storage.recountContacts({ create: true });
      else await move(storage, 'other', { folderId: id, tags: '|INBOX|' });
    };
    await move(storage, 'win', JUNK);
    await move(storage, 'win', BIN);
    await again('f-archive');
    expect(await listed(storage)).toEqual(['asha@acme.test']);

    vi.spyOn(repo, 'restateReceived').mockRejectedValueOnce(new Error('database is locked'));
    await move(storage, 'win', INBOX);
    expect(await listed(storage)).toEqual(['asha@acme.test']);
    await again('f-inbox');
    expect(await listed(storage)).toEqual(['asha@acme.test', SPAMMER]);
  });

  // Breaks: spam that was deleted while this mailbox was counted again counts as ordinary new mail.
  it('knows deleted spam that comes back after a recount', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([inJunk('win')]);
    await settle(storage);
    await storage.deleteEmail('win');
    await storage.recountContacts();
    await storage.insertEmailBatch([mail('win-bin', { messageId: '<win@mail.test>', ...BIN })]);
    await settle(storage);
    await storage.recountContacts({ create: true });
    expect(await listed(storage)).toEqual([]);
  });

  // Breaks: the ids of deleted spam pile up in the database for good.
  it('forgets deleted spam that is gone', async () => {
    const storage = await mailbox();
    const kept = () => db(storage).prepare('SELECT message_id FROM trashed_spam').pluck().all();
    await storage.insertEmailBatch([inJunk('win'), inJunk('two')]);
    await settle(storage);
    await move(storage, 'win', BIN);
    await move(storage, 'two', BIN);
    await storage.deleteEmail('win');
    // Perhaps another program is only moving it.
    await storage.recountContacts({ create: true });
    expect(kept()).toEqual(['<two@mail.test>', '<win@mail.test>']);
    await storage.recountContacts();
    expect(kept()).toEqual(['<two@mail.test>']);
  });

  // Breaks: archiving a mail brings back a contact the user deleted.
  it('makes no contact when mail moves between other folders', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win')]);
    await settle(storage);
    await storage.deleteContact((await storage.getContactByEmail(SPAMMER))!.id);
    await move(storage, 'win', { folderId: 'f-archive', tags: '|Archiv|' });
    await move(storage, 'win', { folderId: 'f-archive', tags: '|Archiv|read|' });
    expect(await storage.getContactByEmail(SPAMMER)).toBeNull();
    expect(db(storage).prepare('SELECT COUNT(*) FROM temp.refiled_mail').pluck().get()).toBe(0);
  });

  // Breaks: a database that is busy for a moment costs the contact for good, or the move itself.
  it('is made up for with the next move when it failed', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('win'), mail('friend', { fromAddress: 'asha@acme.test' })]);
    await settle(storage);
    const repo = (storage as unknown as { contactRepo: { restateReceived(...args: unknown[]): Promise<number> } }).contactRepo;
    vi.spyOn(repo, 'restateReceived').mockRejectedValueOnce(new Error('database is locked'));
    await move(storage, 'win', JUNK);
    expect((await storage.getEmail('win'))?.folderId).toBe('f-junk');
    expect(await listed(storage)).toEqual(['asha@acme.test', SPAMMER]);
    await move(storage, 'friend', { folderId: 'f-archive', tags: '|Archiv|' });
    expect(await listed(storage)).toEqual(['asha@acme.test']);
  });

  // Breaks: a mail that arrives while a sender is counted again counts twice or not at all.
  it('counts mail still waiting to be counted exactly once', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('first'), mail('second')]);
    await settle(storage);
    await storage.updateEmail('first', JUNK);
    await storage.insertEmailBatch([mail('third')]);
    await settle(storage);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ emailCount: 2, receivedCount: 2 });
  });

  // Breaks: a mail that comes back (an undone delete, a folder read again) after its sender was
  // counted without it is never counted, and the contact shows one email too few.
  it('counts a mail that was gone meanwhile when it comes back', async () => {
    const storage = await mailbox();
    await storage.insertEmailBatch([mail('first'), mail('second'), mail('third')]);
    await settle(storage);
    await storage.deleteEmail('first');
    await move(storage, 'second', JUNK);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ receivedCount: 1 });
    await storage.insertEmailBatch([mail('first-again', { messageId: '<first@mail.test>' })]);
    await settle(storage);
    expect(await storage.getContactByEmail(SPAMMER)).toMatchObject({ receivedCount: 2 });
  });

  // Breaks: deleting a contact leaves a note about them behind that hides them when they write again.
  it('forgets the note with the contact, and with the first ordinary mail', async () => {
    const storage = await mailbox();
    const noted = () => db(storage).prepare('SELECT COUNT(*) FROM shared.contact_spam_only').pluck().get();
    await storage.insertEmailBatch([mail('win')]);
    await settle(storage);
    await move(storage, 'win', JUNK);
    expect(noted()).toBe(1);
    await storage.insertEmailBatch([mail('ordinary')]);
    await settle(storage);
    expect(noted()).toBe(0);
    await move(storage, 'ordinary', JUNK);
    expect(noted()).toBe(1);
    await storage.deleteContact((await storage.getContactByEmail(SPAMMER))!.id);
    expect(noted()).toBe(0);
  });
});
