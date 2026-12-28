// How many emails a contact shows, and where that number comes from.
//
// Every number on a contact's page is a count of messages. Two things used to
// add to it more than once for one message: mail this mailbox already had was
// counted again whenever a second sync path brought it back, and Scan added the
// whole mailbox on top of the counts taken on arrival. Three people who wrote
// once each showed "2 emails" on a clean mailbox.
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

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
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

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(700) });
/* eslint-enable import/order */

const T0 = 1_700_000_000;
const WORK = 'acct-me-acme.test--imap.acme.test';
const HOME = 'acct-me-home.test--imap.home.test';

let dir = '';
const open: SQLiteStorage[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'contact-counts-'));
});

afterEach(async () => {
  for (const storage of open.splice(0)) {
    await settle(storage);
    await storage.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

const folder = (id: string, path: string, specialUse: string | null = null): FolderRecord => ({
  id, name: path.split('/').pop()!, path, parentId: null,
  uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
  totalCount: 0, unreadCount: 0, specialUse, subscribed: true, createdAt: T0, updatedAt: T0,
});

async function mailbox(accountId: string, file = `${accountId}.db`): Promise<SQLiteStorage> {
  const storage = new SQLiteStorage({ dbPath: join(dir, file), ...(accountId ? { accountId } : {}) });
  open.push(storage);
  await storage.initialize();
  await storage.syncFolders([
    folder('f-inbox', 'INBOX', '\\Inbox'),
    // A Sent folder known only by its role: no fixed name matches it.
    folder('f-sent', 'Gesendet', '\\Sent'),
    folder('f-bin', 'Papierkorb', '\\Trash'),
    folder('f-pres', 'Presentations'),
    folder('f-archive', 'Archive', '\\Archive'),
  ]);
  return storage;
}

function mail(id: string, over: Partial<EmailRecord> = {}): EmailRecord {
  return {
    id, messageId: `<${id}@mail.test>`, threadId: `t-${id}`, folderId: 'f-inbox', uid: 1,
    tags: '|INBOX|', subject: `Subject ${id}`, fromAddress: 'asha@acme.test', fromName: 'Asha Rao',
    toAddress: 'me@acme.test', toNames: null, ccAddress: null, ccNames: null, bccAddress: null, bccNames: null,
    replyTo: null, date: T0, receivedDate: T0, cleanBody: 'hello', rawBody: '<p>hello</p>', contentType: 'html',
    contentHash: `h-${id}`, inReplyTo: null, references: null, priority: null, hasAttachments: false,
    attachmentCount: 0, attachmentNames: null, attachmentSizes: null, hasEmbedding: false,
    embeddingLastGenerated: null, createdAt: T0, updatedAt: T0, ...over,
  };
}

const sent = (id: string, to: string, over: Partial<EmailRecord> = {}): EmailRecord =>
  mail(id, { folderId: 'f-sent', tags: '|Gesendet|read|', fromAddress: 'me@acme.test', fromName: 'Me', toAddress: to, ...over });

const db = (storage: SQLiteStorage): Database.Database => (storage as unknown as { db: Database.Database }).db;

/** Wait for the counting the insert started in the background. */
async function settle(storage: SQLiteStorage): Promise<void> {
  await (storage as unknown as { contactWork?: Promise<void> }).contactWork;
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const counts = async (storage: SQLiteStorage, email: string) => {
  const contact = await storage.getContactByEmail(email);
  return contact && { emails: contact.emailCount, sent: contact.sentCount, received: contact.receivedCount };
};

const shares = (storage: SQLiteStorage, email: string) => db(storage)
  .prepare('SELECT account_id, email_count FROM shared.contact_accounts WHERE email = ? ORDER BY account_id')
  .all(email) as Array<{ account_id: string; email_count: number }>;

describe('mail counted as it arrives', () => {
  // Breaks: on a new mailbox, three people who wrote once each show "2 emails",
  // because the first sync hands the same three messages over twice.
  it('counts one message once, however often a sync brings it', async () => {
    const storage = await mailbox(WORK);
    const batch = (prefix: string) => ['asha', 'ravi', 'meera'].map((name) =>
      mail(`${prefix}-${name}`, { messageId: `<${name}@mail.test>`, fromAddress: `${name}@acme.test` }));

    await storage.insertEmailBatch(batch('first'));
    await storage.insertEmailBatch(batch('second')); // same Message-IDs, another folder's pass
    await settle(storage);

    for (const name of ['asha', 'ravi', 'meera']) {
      expect(await counts(storage, `${name}@acme.test`)).toEqual({ emails: 1, sent: 0, received: 1 });
      expect((await storage.getSenderStats(`${name}@acme.test`))?.receivedCount).toBe(1);
    }
  });

  // Breaks: somebody in both To and Cc of one message counts as two emails.
  it('counts a person once per message, however often it lists them', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([
      sent('both', 'Ravi <ravi@acme.test>, RAVI@acme.test', { ccAddress: 'ravi@acme.test, meera@acme.test' }),
    ]);
    await settle(storage);
    expect(await counts(storage, 'ravi@acme.test')).toEqual({ emails: 1, sent: 1, received: 0 });
    expect(await counts(storage, 'meera@acme.test')).toEqual({ emails: 1, sent: 1, received: 0 });
    expect((await storage.getSenderStats('ravi@acme.test'))?.sentToCount).toBe(1);
  });

  // Breaks: on a server whose Sent folder has another name, sent mail counts as
  // received from the user, and nobody they write to becomes a contact.
  it('knows sent mail by the folder\'s role, not by a fixed name', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([
      sent('quote', 'client@buyer.test'),
      mail('deck', { folderId: 'f-pres', tags: '|Presentations|', fromAddress: 'deck@vendor.test', toAddress: 'team@acme.test' }),
      mail('gone', { folderId: 'f-bin', tags: '|Papierkorb|', fromAddress: 'promo@vendor.test' }),
    ]);
    await settle(storage);
    expect(await counts(storage, 'client@buyer.test')).toEqual({ emails: 1, sent: 1, received: 0 });
    expect(await storage.getContactByEmail('me@acme.test')).toBeNull();
    // "Presentations" only contains the letters of "sent".
    expect(await counts(storage, 'deck@vendor.test')).toEqual({ emails: 1, sent: 0, received: 1 });
    expect(await storage.getContactByEmail('team@acme.test')).toBeNull();
    expect((await storage.getSenderStats('promo@vendor.test'))?.deletedCount).toBe(1);
  });

  // Breaks: a batch that fails halfway leaves its stored half uncounted for
  // good, since the retry finds that mail already known.
  it('counts the stored part of a batch that failed', async () => {
    const storage = await mailbox(WORK);
    const batch = Array.from({ length: 105 }, (_, i) => mail(`m${i}`, { date: T0 + i }));
    batch[104] = { ...batch[104], threadId: null as unknown as string, folderId: 'no-such-folder' };
    await expect(storage.insertEmailBatch(batch)).rejects.toThrow();
    await settle(storage);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 100, sent: 0, received: 100 });

    await storage.insertEmailBatch(batch.slice(0, 104)); // the retry
    await settle(storage);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 104, sent: 0, received: 104 });
  });
});

describe('mail that leaves this mailbox and comes back', () => {
  const stats = async (storage: SQLiteStorage, email: string) => {
    const found = await storage.getSenderStats(email);
    return found && { received: found.receivedCount, read: found.readCount, sentTo: found.sentToCount, replied: found.repliedCount };
  };

  // Breaks: archiving one mail on the phone turns "1 email" into "2 emails",
  // and a moved sent mail counts as a second reply.
  it('counts a message once although another program moved it', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([mail('in', { tags: '|INBOX|read|' }), sent('out', 'ravi@buyer.test', { subject: 'Re: Quote' })]);
    await settle(storage);
    for (let move = 0; move < 2; move += 1) {
      await storage.unlinkOrDeleteEmailsFromFolder([move ? 'moved-in' : 'in'], move ? 'f-archive' : 'f-inbox');
      await storage.unlinkOrDeleteEmailsFromFolder([move ? 'moved-out' : 'out'], move ? 'f-archive' : 'f-sent');
      expect(storage.hasMailLeftCounts()).toBe(true);
      const at = move ? { folderId: 'f-inbox', tags: '|INBOX|read|' } : { folderId: 'f-archive', tags: '|Archive|read|' };
      await storage.insertEmailBatch([
        mail(move ? 'back-in' : 'moved-in', { ...at, messageId: '<in@mail.test>' }),
        sent(move ? 'back-out' : 'moved-out', 'ravi@buyer.test', { ...at, messageId: '<out@mail.test>', subject: 'Re: Quote' }),
      ]);
      await settle(storage);
      expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
      expect(await counts(storage, 'ravi@buyer.test')).toEqual({ emails: 1, sent: 1, received: 0 });
      expect(await stats(storage, 'asha@acme.test')).toEqual({ received: 1, read: 1, sentTo: 0, replied: 0 });
      expect(await stats(storage, 'ravi@buyer.test')).toEqual({ received: 0, read: 0, sentTo: 1, replied: 1 });
      expect(storage.hasMailLeftCounts()).toBe(false); // nothing to recount
    }
  });

  // Breaks: the server renumbers a folder, all its mail is stored again, and
  // everyone in it has twice the emails.
  it('counts a folder once although the server numbered it anew', async () => {
    const storage = await mailbox(WORK);
    const batch = () => [mail('a'), mail('b', { date: T0 + 1 }), mail('c', { fromAddress: 'ravi@acme.test', date: T0 + 2 })];
    await storage.insertEmailBatch(batch());
    await settle(storage);
    expect((await storage.invalidateFolderMembership('f-inbox')).deleted).toBe(3);
    await storage.insertEmailBatch(batch().map((one) => ({ ...one, id: `again-${one.id}` })));
    await settle(storage);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 2, sent: 0, received: 2 });
    expect(await counts(storage, 'ravi@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
    expect((await stats(storage, 'asha@acme.test'))?.received).toBe(2);
  });

  // Breaks: "Received 3" stands above "opened of 1 received" for good after mail
  // was deleted; or mail that comes back after that recount is missing, or is
  // taken for a second reply.
  it('follows mail that is gone once it is counted again, and mail that comes back later', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([mail('one'), mail('two', { tags: '|INBOX|read|' }), sent('out', 'asha@acme.test', { subject: 'Re: Quote' })]);
    await settle(storage);
    await storage.deleteEmails(['two', 'out']);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 3, sent: 1, received: 2 });
    await storage.recountContacts();
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
    expect(storage.hasMailLeftCounts()).toBe(false);

    await storage.insertEmailBatch([
      mail('two-again', { messageId: '<two@mail.test>', tags: '|INBOX|read|' }),
      sent('out-again', 'asha@acme.test', { messageId: '<out@mail.test>', subject: 'Re: Quote' }),
    ]);
    await settle(storage);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 3, sent: 1, received: 2 });
    expect(await stats(storage, 'asha@acme.test')).toEqual({ received: 2, read: 1, sentTo: 1, replied: 1 });
  });

  // Breaks: mail the user deletes on the phone no longer tells the app that this
  // sender's mail is not wanted; or emptying Trash says it a second time.
  it('notes once that another program put a message in Trash', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([mail('one'), mail('two')]);
    await settle(storage);
    const again = async (id: string, from: string, over: Partial<EmailRecord>, meanwhile = async () => {}) => {
      await storage.unlinkOrDeleteEmailsFromFolder([id], from);
      await meanwhile();
      await storage.insertEmailBatch([mail(`${id}+`, { messageId: '<one@mail.test>', ...over })]);
      await settle(storage);
      return (await storage.getSenderStats('asha@acme.test'))?.deletedCount;
    };
    const bin = { folderId: 'f-bin', tags: '|Papierkorb|' };
    expect(await again('one', 'f-inbox', { folderId: 'f-archive', tags: '|Archive|' })).toBe(0);
    expect(await again('one+', 'f-archive', bin)).toBe(1);
    expect(await again('one++', 'f-bin', bin)).toBe(1); // the server numbered Trash anew
    expect(await again('one+++', 'f-bin', bin, async () => { await storage.recountContacts(); })).toBe(1);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 2, sent: 0, received: 2 });
  });

  // Breaks: a recount that could not write its numbers is taken as done, and
  // deleted mail stays in them until the next day.
  it.each([false, true])('asks for another recount when it could not write one (Scan: %s)', async (create) => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([mail('one'), mail('two')]);
    await settle(storage);
    await storage.deleteEmail('two');
    const { contactRepo } = storage as unknown as { contactRepo: { writeMailCounts(): Promise<number> } };
    vi.spyOn(contactRepo, 'writeMailCounts').mockRejectedValueOnce(new Error('database is locked'));
    await expect(storage.recountContacts({ create })).rejects.toThrow();
    expect(storage.hasMailLeftCounts()).toBe(true);
    await storage.recountContacts();
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
    expect(storage.hasMailLeftCounts()).toBe(false);
  });

  // Breaks: Scan states everything anew, and then mail that comes back is left
  // out of what was replied.
  it('takes mail that comes back after a Scan as new', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([mail('one'), sent('out', 'asha@acme.test', { subject: 'Re: Quote' })]);
    await settle(storage);
    await storage.deleteEmail('out');
    await storage.recountContacts({ create: true });
    expect(await stats(storage, 'asha@acme.test')).toEqual({ received: 1, read: 0, sentTo: 0, replied: 0 });
    await storage.insertEmailBatch([sent('out-again', 'asha@acme.test', { messageId: '<out@mail.test>', subject: 'Re: Quote' })]);
    await settle(storage);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 2, sent: 1, received: 1 });
    expect(await stats(storage, 'asha@acme.test')).toEqual({ received: 1, read: 0, sentTo: 1, replied: 1 });
  });

  // Breaks: mail that is moved while the mailbox is being counted is missing
  // from the numbers, or counts twice.
  it('counts mail that comes back while it runs exactly once', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch(Array.from({ length: 600 }, (_, i) => mail(`m${i}`, { date: T0 + i })));
    await settle(storage);
    await storage.deleteEmails(['m0', 'm1']);
    const recount = storage.recountContacts();
    await new Promise((resolve) => setImmediate(resolve));
    await storage.insertEmailBatch([mail('m0-again', { messageId: '<m0@mail.test>' })]);
    await recount;
    await storage.insertEmailBatch([mail('m1-again', { messageId: '<m1@mail.test>' })]);
    await settle(storage);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 600, sent: 0, received: 600 });
  });

  // Breaks: a mail that is moved while the app is closed stays doubled, or every
  // saved draft makes the app read the whole mailbox again.
  it('is put right by the next recount after a restart, and ignores drafts', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([mail('one'), mail('draft', { tags: '|INBOX|draft|', fromAddress: 'me@acme.test' })]);
    await settle(storage);
    await storage.deleteEmail('draft');
    expect(storage.hasMailLeftCounts()).toBe(false);
    await storage.deleteEmail('one');
    await storage.close();
    open.splice(0);
    const later = await mailbox(WORK);
    expect(later.hasMailLeftCounts()).toBe(false);
    await later.insertEmailBatch([mail('one-again', { messageId: '<one@mail.test>' })]);
    await settle(later);
    expect((await counts(later, 'asha@acme.test'))?.emails).toBe(2);
    await later.recountContacts();
    expect(await counts(later, 'asha@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
  });
});

describe('the copy of a mail the app sent', () => {
  // Breaks: a person first written to from the app never becomes a contact and
  // is not counted as written to; or the Sent folder's copy counts them twice.
  it('counts its recipients once, and leaves the reply to the action that recorded it', async () => {
    const storage = await mailbox(WORK);
    const copy = sent('copy', 'New Client <newclient@buyer.test>', { uid: 0, subject: 'Re: Quote', inReplyTo: '<q@buyer.test>' });
    await storage.insertEmail(copy); // stored by hand, as the sender does
    storage.countSentCopy('copy');
    await settle(storage);
    await storage.insertEmailBatch([{ ...copy, id: 'from-server', uid: 7 }]);
    await settle(storage);
    expect(await counts(storage, 'newclient@buyer.test')).toEqual({ emails: 1, sent: 1, received: 0 });
    expect(await storage.getContactByEmail('newclient@buyer.test')).toMatchObject({ name: 'New Client' });
    expect(await storage.getSenderStats('newclient@buyer.test')).toMatchObject({ sentToCount: 1, repliedCount: 0 });
    expect(await storage.getEmailedAddresses()).toEqual(['newclient@buyer.test']);
    storage.countSentCopy('no-such-row');
    expect(await storage.recountContacts()).toEqual({ scanned: 1, changed: 0 });
  });
});

describe('counting that fails', () => {
  // Breaks: a busy database while a sent mail is counted fails the send, or
  // every later mail is never counted.
  it('costs neither the send nor the next mail', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmail(sent('copy', 'ravi@buyer.test'));
    vi.spyOn(storage, 'getEmail').mockRejectedValueOnce(new Error('database is locked'));
    expect(() => storage.countSentCopy('copy')).not.toThrow();
    await storage.insertEmailBatch([mail('one')]);
    await settle(storage);
    expect((await counts(storage, 'asha@acme.test'))?.emails).toBe(1);
    expect(await storage.getContactByEmail('ravi@buyer.test')).toBeNull();
    await storage.recountContacts({ create: true }); // and nothing keeps it out of a recount
    expect(await counts(storage, 'ravi@buyer.test')).toEqual({ emails: 1, sent: 1, received: 0 });
  });
});

describe('an account that was removed', () => {
  // Breaks: people keep the mail of a removed account in their numbers for ever.
  it('leaves everyone\'s counts, and nothing else does', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    await work.insertEmailBatch([mail('w1')]);
    await home.insertEmailBatch([mail('h1'), mail('h2', { fromAddress: 'ravi@acme.test' })]);
    await settle(work);
    await settle(home);
    db(work).prepare("INSERT INTO shared.contact_accounts (email, account_id, email_count, received_count) VALUES ('asha@acme.test', 'sarvinbox.db', 1, 1)").run();

    expect(await work.keepContactCountsOf([])).toBe(0); // "none" is never the answer to trust
    expect(await work.keepContactCountsOf([WORK, HOME])).toBe(0);
    expect(shares(work, 'asha@acme.test')).toHaveLength(3);

    expect(await work.keepContactCountsOf([WORK])).toBe(1); // Asha's two are both the open mailbox's
    expect(shares(work, 'asha@acme.test')).toEqual([{ account_id: WORK, email_count: 1 }, { account_id: 'sarvinbox.db', email_count: 1 }]);
    // They stay in the address book, with nothing counted.
    expect(await counts(work, 'ravi@acme.test')).toEqual({ emails: 0, sent: 0, received: 0 });
    expect(await work.keepContactCountsOf([WORK])).toBe(0);
  });
});

describe('counting a mailbox again', () => {
  const inflate = (storage: SQLiteStorage, email: string) => {
    db(storage).prepare('UPDATE shared.contacts SET email_count = 99, received_count = 98, sent_count = 1 WHERE email = ?').run(email);
    db(storage).prepare('UPDATE shared.contact_accounts SET email_count = 99, received_count = 98, sent_count = 1 WHERE email = ?').run(email);
    db(storage).prepare('UPDATE sender_stats SET received_count = 98, read_count = 97, replied_count = 3, deleted_count = 4 WHERE email = ?').run(email);
  };

  // Breaks: numbers that were already doubled stay doubled for every existing
  // user, or change again each time the correction runs.
  it('corrects stored counts, and changes nothing the second time', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([
      mail('one', { tags: '|INBOX|read|', date: T0 }), mail('two', { date: T0 + 9 }), sent('three', 'asha@acme.test', { date: T0 + 5 }),
    ]);
    await settle(storage);
    inflate(storage, 'asha@acme.test');

    expect(await storage.recountContacts()).toEqual({ scanned: 3, changed: 1 });
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 3, sent: 1, received: 2 });
    // Replies and deletions also hold what the user did with mail that is gone.
    expect(await storage.getSenderStats('asha@acme.test')).toMatchObject({
      receivedCount: 2, readCount: 1, repliedCount: 3, deletedCount: 4,
    });
    expect(await storage.recountContacts()).toEqual({ scanned: 3, changed: 0 });
  });

  // Breaks: pressing Scan twice triples everyone's numbers.
  it('gives Scan the same numbers every time, and adds people it finds', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([
      mail('one'),
      sent('two', 'New Person <new@buyer.test>', { subject: 'Re: Quote' }),
      mail('three', { fromAddress: 'forged@bank.test', fromName: 'Your Bank', authStatus: JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail' }) }),
    ]);
    await settle(storage);
    db(storage).prepare('DELETE FROM shared.contacts').run();
    db(storage).prepare('DELETE FROM shared.contact_accounts').run();

    for (let i = 0; i < 2; i += 1) {
      await storage.recountContacts({ create: true });
      expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
      expect(await storage.getContactByEmail('new@buyer.test')).toMatchObject({ name: 'New Person', emailCount: 1, sentCount: 1 });
      expect(await storage.getSenderStats('new@buyer.test')).toMatchObject({ sentToCount: 1, repliedCount: 1 });
    }
    // A From that failed authentication counts, but does not name the address.
    expect(await storage.getContactByEmail('forged@bank.test')).toMatchObject({ name: null, emailCount: 1 });
  });

  // Breaks: a contact the user deleted comes back by itself after an update.
  it('does not bring back a deleted contact, or name one, on its own', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch([mail('one'), mail('two', { fromAddress: 'ravi@acme.test', fromName: 'Ravi' })]);
    await settle(storage);
    await storage.deleteContact((await storage.getContactByEmail('asha@acme.test'))!.id);
    db(storage).prepare("UPDATE shared.contacts SET name = NULL WHERE email = 'ravi@acme.test'").run();

    await storage.recountContacts();
    expect(await storage.getContactByEmail('asha@acme.test')).toBeNull();
    expect(shares(storage, 'asha@acme.test')).toEqual([]);
    expect((await storage.getContactByEmail('ravi@acme.test'))?.name).toBeNull();

    await storage.recountContacts({ create: true }); // the user pressed Scan
    expect((await storage.getContactByEmail('ravi@acme.test'))?.name).toBe('Ravi');
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
  });

  // Breaks: correcting one account wipes what another account contributed, so a
  // person who writes to both addresses loses half their mail on screen.
  it('keeps every other account\'s share, and shows the sum', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    await work.insertEmailBatch([mail('w1'), mail('w2')]);
    await home.insertEmailBatch([mail('h1', { toAddress: 'me@home.test' })]);
    await settle(work);
    await settle(home);
    db(work).prepare('UPDATE shared.contact_accounts SET email_count = 40, received_count = 40 WHERE account_id = ?').run(WORK);

    await work.recountContacts();
    expect(shares(work, 'asha@acme.test')).toEqual([
      { account_id: WORK, email_count: 2 }, { account_id: HOME, email_count: 1 },
    ]);
    expect(await counts(home, 'asha@acme.test')).toEqual({ emails: 3, sent: 0, received: 3 });
  });

  // Breaks: the first account's mail counts twice, once under its database's
  // file name (or the id it had before) and once under its account id.
  it('folds an earlier id of the same mailbox into the current one', async () => {
    const storage = await mailbox('', 'sarvinbox.db');
    await storage.insertEmailBatch([mail('one'), mail('two', { fromAddress: 'ravi@acme.test' })]);
    await settle(storage);
    expect(shares(storage, 'asha@acme.test')).toEqual([{ account_id: 'sarvinbox.db', email_count: 1 }]);
    storage.adoptAccountId(WORK);
    db(storage).prepare("INSERT INTO shared.contact_accounts (email, account_id, email_count, received_count) VALUES ('asha@acme.test', 'acct-me-acme.test', 7, 7)").run();
    db(storage).prepare("DELETE FROM emails WHERE id = 'two'").run();

    await storage.recountContacts({ formerKeys: ['acct-me-acme.test'] });
    expect(shares(storage, 'asha@acme.test')).toEqual([{ account_id: WORK, email_count: 1 }]);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 1, sent: 0, received: 1 });
    // Nothing of theirs is stored any more: zero, not the old number, and kept.
    expect(await counts(storage, 'ravi@acme.test')).toEqual({ emails: 0, sent: 0, received: 0 });
  });

  // Breaks: mail arriving during a recount is counted twice (read by the
  // recount AND added on arrival) or not at all (added, then overwritten).
  it('counts mail that arrives while it runs exactly once', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch(Array.from({ length: 600 }, (_, i) => mail(`old${i}`, { date: T0 + i })));
    const recount = storage.recountContacts(); // waits for the 600 to be counted
    const arrivals = [0, 1, 2].map(async (i) => {
      for (let turn = 0; turn < i * 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      await storage.insertEmailBatch([mail(`new${i}`, { date: T0 + 1000 + i })]);
    });
    await Promise.all([recount, ...arrivals]);
    await settle(storage);
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 603, sent: 0, received: 603 });
  });

  // Breaks: a mailbox that could not be read is written as "no mail", and every
  // contact's numbers drop to zero.
  it('writes nothing when the mailbox cannot be read, and recovers', async () => {
    const storage = await mailbox(WORK);
    await storage.insertEmailBatch(Array.from({ length: 300 }, (_, i) => mail(`m${i}`, { date: T0 + i })));
    await settle(storage);
    const real = db(storage).prepare.bind(db(storage));
    let pages = 0;
    const prepare = vi.spyOn(db(storage), 'prepare').mockImplementation(((sql: string) => {
      if (/FROM emails WHERE rowid > \?/.test(sql) && (pages += 1) === 2) throw new Error('disk I/O error');
      return real(sql);
    }) as never);
    await expect(storage.recountContacts()).rejects.toThrow('disk I/O error');
    prepare.mockRestore();
    expect(await counts(storage, 'asha@acme.test')).toEqual({ emails: 300, sent: 0, received: 300 });
    // The failed run holds nothing up: the next one works.
    expect(await storage.recountContacts()).toEqual({ scanned: 300, changed: 0 });
  });
});
