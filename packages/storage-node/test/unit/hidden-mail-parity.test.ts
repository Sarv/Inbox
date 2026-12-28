// Mail that is hidden (snoozed, or in the account's own Trash, Spam or Drafts
// folder) is hidden from EVERY list and EVERY count. The lists and the counts
// are separate queries, over the read model or over the mail itself, so each of
// them is compared here with one rule written out in plain code, on the real
// schema, for a mailbox whose server names its folders in German.

/* eslint-disable import/order -- see sqlite-storage-emails.test.ts */
import { mkdtempSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { ReadModelMaintainer } from '../../src/read-model-maintainer';
import * as emailRepoModule from '../../src/repositories/email-repository';
import { fromSource, type SectionSourceName } from '../../src/test-support/list-section';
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

// Every test opens a real mailbox database.
const SLOWEST = heavyTestTimeout(900);
vi.setConfig({ testTimeout: SLOWEST, hookTimeout: SLOWEST });

const T0 = 1_700_000_000;
const LATER = 4_000_000_000;
const SOURCES: SectionSourceName[] = ['read model', 'grouped query'];

const folder = (id: string, path: string, specialUse: string | null = null): FolderRecord => ({
  id, name: path.split('/').pop()!, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
  totalCount: 0, unreadCount: 0, specialUse, subscribed: true, createdAt: T0, updatedAt: T0,
});
const FOLDERS = [
  folder('f-inbox', 'INBOX', '\\Inbox'),
  folder('f-clients', 'Kunden'),
  folder('f-trash', 'Papierkorb', '\\Trash'),
  folder('f-spam', 'Werbung', '\\Junk'),
  folder('f-drafts', 'Entwürfe', '\\Drafts'),
  folder('f-sent', 'Gesendete Elemente', '\\Sent'),
];
const PATH_TO_ID = new Map(FOLDERS.map((f) => [f.path, f.id]));
const DELETED_OR_JUNK = ['Papierkorb', 'Werbung'];
const HIDING = [...DELETED_OR_JUNK, 'Entwürfe'];

interface Copy { id: string; threadId: string; folders: string[]; flags: string[]; snooze: 'none' | 'asleep' | 'back'; date: number; back: number }

const mail = (copy: Copy): EmailRecord => ({
  id: copy.id, messageId: `<${copy.id}@example.test>`, threadId: copy.threadId, folderId: PATH_TO_ID.get(copy.folders[0])!, uid: 1,
  tags: `|${[...copy.folders, ...copy.flags].join('|')}|`,
  subject: `Betreff ${copy.threadId}`, fromAddress: 'sender@example.test', fromName: 'Sender', toAddress: 'me@example.test',
  toNames: null, ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null,
  date: copy.date, receivedDate: copy.date, cleanBody: 'clean body text', rawBody: '<p>raw body</p>', contentType: 'html',
  contentHash: `hash-${copy.id}`, inReplyTo: null, references: null, priority: null,
  hasAttachments: false, attachmentCount: 0, attachmentNames: null, attachmentSizes: null, hasEmbedding: false,
  embeddingLastGenerated: null, createdAt: T0, updatedAt: T0,
} as EmailRecord);

/** The order conversations are listed in, and which they are, without their messages. */
const threadsOf = (rows: Array<{ threadId: string }>): string[] => [...new Set(rows.map((row) => row.threadId))];
const sorted = (ids: Iterable<string>): string[] => [...ids].sort();

/** A mailbox on disk, on the real schema. */
async function openMailbox(folders: FolderRecord[]): Promise<{ storage: SQLiteStorage; db: Database.Database; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'hidden-mail-'));
  const storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await storage.initialize();
  await storage.syncFolders(folders);
  return {
    storage,
    db: (storage as unknown as { db: Database.Database }).db,
    close: async () => {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('hidden mail is hidden from every list and count', () => {
  let storage: SQLiteStorage;
  let db: Database.Database;
  let close: () => Promise<void>;
  const conversations = new Map<string, Copy[]>();

  beforeAll(async () => {
    ({ storage, db, close } = await openMailbox(FOLDERS));
    db.prepare("INSERT OR IGNORE INTO ai_category_definitions (slug, name, description, prompt, is_enabled) VALUES ('kunde', 'Kunde', '', '', 1)").run();

    // A fixed sequence, so a failure can be run again.
    let seed = 20261224;
    const chance = (odds: number) => ((seed = (seed * 48271) % 2147483647) / 2147483647) < odds;
    const places = [['INBOX'], ['INBOX'], ['INBOX', 'Kunden'], ['Kunden'], ['Papierkorb'], ['Werbung'], ['Gesendete Elemente'], ['INBOX', 'Papierkorb'], ['Entwürfe']];
    let n = 0;
    const rows: EmailRecord[] = [];
    for (let t = 0; t < 240; t += 1) {
      const threadId = `t${String(t).padStart(3, '0')}`;
      const copies = Array.from({ length: 1 + Math.floor(t / 80) }, (): Copy => {
        n += 1;
        const place = places.find(() => chance(0.25)) ?? ['INBOX'];
        const draft = place[0] === 'Entwürfe';
        return {
          id: `e${n}`, threadId, folders: place,
          flags: draft ? ['draft', 'read'] : ['read', 'important', 'starred', 'deleted', 'kunde'].filter((flag) => chance(flag === 'deleted' ? 0.08 : 0.45)),
          snooze: draft ? 'none' : (['asleep', 'back', 'none'] as const).find(() => chance(0.4)) ?? 'none',
          date: T0 + n * 60,
          back: T0 + 100_000 + ((n * 7919) % 1000) * 60,
        };
      });
      conversations.set(threadId, copies);
      rows.push(...copies.map(mail));
    }
    await storage.insertEmailBatch(rows);
    for (const copy of [...conversations.values()].flat()) {
      if (copy.snooze === 'asleep') db.prepare("UPDATE emails SET tags = tags || 'snoozed|', snooze_until = ?, snooze_original_tags = tags WHERE id = ?").run(LATER, copy.id);
      if (copy.snooze === 'back') db.prepare("UPDATE emails SET tags = tags || 'was_snoozed|', snooze_until = ? WHERE id = ?").run(copy.back, copy.id);
      // Threading may have joined same-subject mail; this test is about its own conversations.
      db.prepare('UPDATE emails SET thread_id = ? WHERE id = ?').run(copy.threadId, copy.id);
    }
    // The app's own maintainer would catch up on its own time; this one does it now.
    new ReadModelMaintainer(() => db).backfillNow();
    expect(db.prepare("SELECT value FROM read_model_state WHERE key = 'status'").pluck().get()).toBe('complete');
  });

  afterAll(() => close());

  // The rule, once, in plain code. ----------------------------------------
  const has = (copy: Copy, flag: string) => copy.flags.includes(flag);
  /** In a folder that hides mail, other than the one that is open. */
  const shadowed = (copy: Copy, open?: string) => copy.folders.some((path) => HIDING.includes(path) && path !== open);
  const live = (copy: Copy) => !copy.folders.some((path) => DELETED_OR_JUNK.includes(path));
  /** The copies that put a conversation into the list of `open`, or into a list of all mail. */
  const listedCopies = (copies: Copy[], open?: string): Copy[] => copies.filter((copy) => (
    (open ? copy.folders.includes(open) : !(copy.folders.includes('Gesendete Elemente') && !copy.folders.includes('INBOX')))
    && !shadowed(copy, open)
    && (copy.snooze !== 'asleep' || (!!open && DELETED_OR_JUNK.includes(open)))
  ));
  const threadsWhere = (holds: (copies: Copy[]) => boolean) =>
    sorted([...conversations].filter(([, copies]) => holds(copies)).map(([id]) => id));
  const unread = (copy: Copy) => !has(copy, 'read') && !has(copy, 'deleted');
  /**
   * All the mail the user RECEIVED in it is snoozed: then it is in none of the
   * views across folders, whatever they answered since. Where they received
   * nothing, what they sent decides.
   */
  const asleep = (copies: Copy[]) => {
    const messages = copies.filter((copy) => live(copy) && !has(copy, 'draft'));
    const received = messages.filter((copy) => !copy.folders.includes('Gesendete Elemente') || copy.folders.includes('INBOX'));
    const decides = received.length > 0 ? received : messages;
    return decides.length > 0 && decides.every((copy) => copy.snooze === 'asleep');
  };
  const time = (copy: Copy) => (copy.snooze === 'back' ? Math.max(copy.date, copy.back) : copy.date);
  /** Newest first by the time the conversation holds in lists: that of its `counted` mail. */
  const newestFirst = (ids: string[], counted = live) => {
    const at = (id: string) => {
      const copies = conversations.get(id)!;
      return Math.max(...(copies.some(counted) ? copies.filter(counted) : copies).map(time));
    };
    return [...ids].sort((a, b) => at(b) - at(a) || (a < b ? 1 : -1));
  };

  // Breaks: snoozed mail stays in the Inbox, or deleted mail comes back into it
  // on an account whose Trash is called Papierkorb; or the number of a section
  // counts mail its list does not show.
  it.each(SOURCES)('the Inbox, its sections and their counts (%s)', async (source) => {
    const every = threadsWhere((copies) => listedCopies(copies, 'INBOX').length > 0);
    expect(every.length).toBeGreaterThan(60);
    // The mailbox has the cases this is about: hidden by snooze alone, and by Trash alone.
    expect(threadsWhere((copies) => copies.some((copy) => copy.folders.includes('INBOX')) && listedCopies(copies, 'INBOX').length === 0).length).toBeGreaterThan(20);
    await fromSource(source, async () => {
      const page = { limit: 1000, offset: 0, folderPath: 'INBOX' };
      const list = async (filter: string, viewFilter?: object) => threadsOf(await storage.getEmailsBySection(filter, { ...page, ...(viewFilter ? { viewFilter } : {}) }));
      const ranks = await storage.getSectionRanks('all', page);
      expect(ranks.map((rank) => rank.threadId)).toEqual(newestFirst(every));
      expect(sorted(await list('all'))).toEqual(every);
      expect(await storage.getSectionCount('all', 'INBOX')).toBe(every.length);
      for (const filter of ['important_unread', 'starred', 'everything_else', 'unread', 'read']) {
        const rows = await list(filter);
        expect(await storage.getSectionCount(filter, 'INBOX'), filter).toBe(rows.length);
        expect(rows.every((id) => every.includes(id)), filter).toBe(true);
      }
      const expected = threadsWhere((copies) => listedCopies(copies, 'INBOX').some(unread));
      expect(sorted(await list('unread'))).toEqual(expected);
      expect(sorted(await list('all', { isUnread: true }))).toEqual(expected);
    });
  });

  // Breaks: the Inbox says "3 unread" with nothing unread in it, because the
  // number counts mail that is snoozed or in the Papierkorb.
  it('the unread number of every folder is the unread mail its list shows', async () => {
    for (const recount of ['read model', 'grouped query'] as const) {
      await fromSource(recount, async () => {
        // The tags scan is the fallback while the read model is not ready.
        db.prepare("UPDATE read_model_state SET value = ? WHERE key = 'status'").run(recount === 'read model' ? 'complete' : 'pending');
        await storage.recalculateFolderCounts();
      });
      db.prepare("UPDATE read_model_state SET value = 'complete' WHERE key = 'status'").run();
      const stored = new Map((await storage.getFolders()).map((f) => [f.path, f.unreadCount]));
      for (const path of ['INBOX', 'Kunden', 'Papierkorb', 'Werbung']) {
        expect(stored.get(path), `${path}, ${recount}`).toBe(threadsWhere((copies) => listedCopies(copies, path).some(unread)).length);
      }
    }
  });

  // Breaks: opening a folder shows mail its page count leaves out, or the
  // Trash hides the snoozed mail that was deleted.
  it.each(SOURCES)('every folder list and its total (%s)', async (source) => {
    await fromSource(source, async () => {
      for (const path of ['INBOX', 'Kunden', 'Papierkorb', 'Werbung']) {
        const id = PATH_TO_ID.get(path)!;
        const expected = threadsWhere((copies) => listedCopies(copies, path).length > 0);
        const rows = await storage.getEmailsByFolder(id, { limit: 5000, offset: 0 });
        expect(sorted(threadsOf(rows)), path).toEqual(expected);
        const threads = await storage.getFolderThreadCount(path);
        if (threads !== null) expect(threads, path).toBe(expected.length);
        else expect(await storage.countEmailsInFolder(id), path).toBe(rows.length);
      }
    });
  });

  // Breaks: a snoozed conversation stays in All Email, Starred or Important, or
  // "1–50 of 200" promises pages that are not there.
  it.each(SOURCES)('All Email, Starred and Important, with their totals (%s)', async (source) => {
    const flagged = (flag: string) => threadsWhere((copies) => !asleep(copies) && copies.some((copy) => live(copy) && has(copy, flag)));
    // The mailbox has the case: asleep, with the user's own answer awake in it.
    expect(threadsWhere((copies) => asleep(copies) && copies.some((copy) => live(copy) && copy.snooze !== 'asleep' && !has(copy, 'draft'))).length).toBeGreaterThan(3);
    await fromSource(source, async () => {
      const all = threadsOf(await storage.getAllEmails({ limit: 1000 }));
      const expected = threadsWhere((copies) => listedCopies(copies).length > 0);
      expect(all).toEqual(newestFirst(expected));
      expect(await storage.getAllCount()).toBe(expected.length);
      const starred = threadsOf(await storage.getStarredEmails({ limit: 1000 }));
      expect(sorted(starred)).toEqual(flagged('starred'));
      expect(await storage.getStarredCount()).toBe(starred.length);
      const important = threadsOf(await storage.getImportantEmails({ limit: 1000 }));
      expect(sorted(important)).toEqual(flagged('important'));
      expect(await storage.getImportantCount()).toBe(important.length);
    });
  });

  // Breaks: a category tab lists snoozed or deleted mail, or its number counts
  // it; or mail that came back from a snooze is pages down in the tab.
  it('the category tabs, with and without a quick filter', async () => {
    const inTab = (copy: Copy) => copy.folders.includes('INBOX') && !shadowed(copy, 'INBOX') && copy.snooze !== 'asleep' && has(copy, 'kunde');
    const expected = threadsWhere((copies) => copies.some(inTab));
    expect(threadsOf(await storage.getEmailsByDynamicCategory('kunde', { limit: 1000, folderId: 'f-inbox' }))).toEqual(newestFirst(expected, inTab));
    expect(storage.getDynamicCategoryCounts('f-inbox', 'total').kunde).toBe(expected.length);
    const unreadTab = threadsWhere((copies) => copies.some((copy) => inTab(copy) && !has(copy, 'read')));
    expect(storage.getDynamicCategoryCounts('f-inbox').kunde).toBe(unreadTab.length);
    const uncategorized = threadsOf(await storage.getEmailsByDynamicCategory('uncategorized', { limit: 1000, folderId: 'f-inbox' }));
    expect(storage.getDynamicCategoryCounts('f-inbox', 'total').uncategorized).toBe(uncategorized.length);

    // The same tab with "Unread" pressed goes through search.
    const query = { query: '', scope: 'folder' as const, folderPath: 'INBOX', collapseThreads: true, listed: true, aiCategory: 'kunde', isUnread: true, limit: 1000 };
    expect(threadsOf(await storage.searchEmails(query))).toEqual(newestFirst(unreadTab, (copy) => inTab(copy) && !has(copy, 'read')));
    expect(await storage.searchEmailsCount(query)).toBe(unreadTab.length);
  });

  // Breaks: the AI dashboard and a quick filter over all mail, which are lists
  // read through search, count snoozed mail that no other list shows.
  it('the lists of all mail that are read through search', async () => {
    const page = { query: '', collapseThreads: true, listed: true, limit: 1000 };
    const everywhere = threadsWhere((copies) => listedCopies(copies).length > 0);
    expect(sorted(threadsOf(await storage.searchEmails(page)))).toEqual(everywhere);
    expect(await storage.searchEmailsCount(page)).toBe(everywhere.length);
    const mailbox = threadsWhere((copies) => copies.some((copy) => (
      !shadowed(copy) && copy.snooze !== 'asleep' && !has(copy, 'draft') && !has(copy, 'deleted'))));
    expect(sorted(threadsOf(await storage.searchEmails({ ...page, scope: 'mailbox' })))).toEqual(mailbox);
    expect(await storage.searchEmailsCount({ ...page, scope: 'mailbox' })).toBe(mailbox.length);
  });

  // Breaks: snoozed mail cannot be found any more, or a search brings back what
  // was deleted.
  it('a search finds snoozed mail, and nothing from Trash or Spam', async () => {
    const found = threadsWhere((copies) => copies.some((copy) => (
      !shadowed(copy) && !(copy.folders.includes('Gesendete Elemente') && !copy.folders.includes('INBOX')))));
    const everywhere = { query: 'Betreff', collapseThreads: true, limit: 1000 };
    expect(sorted(threadsOf(await storage.searchEmails(everywhere)))).toEqual(found);
    expect(await storage.searchEmailsCount(everywhere)).toBe(found.length);
    const inInbox = threadsWhere((copies) => copies.some((copy) => copy.folders.includes('INBOX') && !shadowed(copy, 'INBOX')));
    const inbox = { query: 'Betreff', scope: 'folder' as const, folderPath: 'INBOX', collapseThreads: true, limit: 1000 };
    expect(sorted(threadsOf(await storage.searchEmails(inbox)))).toEqual(inInbox);
    expect(await storage.searchEmailsCount(inbox)).toBe(inInbox.length);
    expect(inInbox.length).toBeGreaterThan(threadsWhere((copies) => listedCopies(copies, 'INBOX').length > 0).length);
  });

  // Breaks: the Snoozed view and its number disagree, or show mail that is in the Trash.
  it('the Snoozed view and its number', async () => {
    const expected = threadsWhere((copies) => copies.some((copy) => copy.snooze === 'asleep' && live(copy)));
    expect(sorted(threadsOf(await storage.getSnoozedEmailRecords({ limit: 1000 })))).toEqual(expected);
    expect(await storage.getSnoozedCount()).toBe(expected.length);
  });

  // Breaks: the conversation on screen shows the copy that is in the Papierkorb,
  // or counts it in "(3)".
  it('the rows of a conversation leave out what is in Trash or Spam, unless that is all there is', async () => {
    const all = await storage.getAllEmails({ limit: 1000 });
    for (const [threadId, copies] of conversations) {
      const rows = all.filter((row) => row.threadId === threadId);
      if (rows.length === 0) continue;
      expect(sorted(rows.map((row) => row.id)), threadId).toEqual(sorted(copies.filter(live).map((copy) => copy.id)));
      const members = copies.filter((copy) => live(copy) && !has(copy, 'draft')).length;
      expect((rows[0] as unknown as { threadMessageCount: number }).threadMessageCount, threadId).toBe(members);
    }
    const trash = await storage.getEmailsByFolder('f-trash', { limit: 5000, offset: 0 });
    expect(trash.filter((row) => row.tags.includes('|Papierkorb|')).length).toBeGreaterThan(20);
  });
});

describe('mail that becomes hidden, and comes back', () => {
  let storage: SQLiteStorage;
  let db: Database.Database;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ storage, db, close } = await openMailbox(FOLDERS));
    new ReadModelMaintainer(() => db).backfillNow();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await close();
  });

  const add = (id: string, threadId: string, over: Partial<Copy> = {}) => storage.insertEmail({
    ...mail({ id, threadId, folders: ['INBOX'], flags: [], snooze: 'none', date: T0, back: 0, ...over }),
    // Its own subject, so that threading joins only what a test joins.
    subject: `Betreff ${threadId}`,
  });
  /**
   * A list reads what is derived within a few milliseconds and leaves the rest
   * for later, so on a busy machine it may answer with the state before. These
   * tests are about the state after: all of it is derived first.
   */
  const settled = () => new ReadModelMaintainer(() => db).flushNow();
  const inbox = async () => {
    settled();
    return (await storage.getSectionRanks('all', { limit: 100, offset: 0, folderPath: 'INBOX' })).map((rank) => rank.threadId);
  };
  const allMail = async () => {
    settled();
    return threadsOf(await storage.getAllEmails({ limit: 10 }));
  };
  const inboxUnread = async () => {
    settled();
    await storage.recalculateFolderCounts(['INBOX']);
    return (await storage.getFolderByPath('INBOX'))!.unreadCount;
  };

  // Breaks: a snoozed conversation stays in the Inbox after a restart, or is
  // still counted as unread; or the reply that came meanwhile is never seen.
  it('leaves the Inbox while all its mail there is snoozed, and a new reply brings it back', async () => {
    await add('a1', 'ta');
    await add('b1', 'tb', { date: T0 + 5 });
    await storage.snoozeEmail('a1', LATER);
    expect(await inbox()).toEqual(['tb']);
    expect(await inboxUnread()).toBe(1);
    expect(await storage.getSnoozedCount()).toBe(1);

    await storage.insertEmail({ ...mail({ id: 'a2', threadId: 'ta', folders: ['INBOX'], flags: [], snooze: 'none', date: T0 + 9, back: 0 }), inReplyTo: '<a1@example.test>' });
    expect(await inbox()).toEqual(['ta', 'tb']);
    expect(await inboxUnread()).toBe(2);
    // The first message sleeps until the app hears of the reply (wakeAnsweredConversation).
    expect(await storage.getSnoozedCount()).toBe(1);
    expect(await storage.wakeAnsweredConversation('a2')).toEqual(['a1']);
    expect([await storage.getSnoozedCount(), await inbox()]).toEqual([0, ['ta', 'tb']]);
  });

  // Breaks: a mail comes back read and in its old place, weeks down, so nobody
  // sees that it came back; or it goes back down once it is opened.
  it('comes back unread at the top, and stays there when it is opened', async () => {
    await add('a1', 'ta', { flags: ['read'] });
    await add('b1', 'tb', { date: T0 + 500 });
    await storage.snoozeEmail('a1', T0 + 1000);
    expect(await inbox()).toEqual(['tb']);

    expect((await storage.getDueSnoozedEmails()).map((due) => due.emailId)).toEqual(['a1']);
    expect(await storage.unsnoozeEmail('a1')).toEqual({ markedUnread: true, received: true });
    expect(await inbox()).toEqual(['ta', 'tb']);
    expect(await inboxUnread()).toBe(2);
    const back = (await storage.getEmail('a1'))!;
    // The day it was sent is kept; where it stands is told apart from it.
    expect(back).toMatchObject({ date: T0, snoozeUntil: null });
    expect(back.returnedAt).toBeGreaterThan(T0 + 1000);
    expect(back.tags).toContain('|was_snoozed|');
    expect(await storage.getSnoozeRecord('a1')).toBeNull();
    expect(await storage.getDueSnoozedEmails()).toEqual([]);

    await storage.forgetWasSnoozed('a1');
    expect((await storage.getEmail('a1'))!.tags).toBe('|INBOX|');
    expect(await inbox()).toEqual(['ta', 'tb']);
    // The next snooze starts over, and one that the user ends leaves the mail as it was.
    await storage.snoozeEmail('a1', LATER);
    expect(await inbox()).toEqual(['tb']);
    expect(await storage.unsnoozeEmail('a1', false)).toEqual({ markedUnread: false, received: true });
    expect((await storage.getEmail('a1'))!).toMatchObject({ tags: '|INBOX|', snoozeUntil: null });
    expect((await storage.getEmail('a1'))!.returnedAt).toBeUndefined();
    expect(await inbox()).toEqual(['tb', 'ta']);
  });

  /** A conversation of two received mails, the user's answer in between, a draft and a copy in the Trash; and another one. */
  const talk = async () => {
    await add('old', 'talk', { flags: ['read'] });
    await add('own', 'talk', { folders: ['Gesendete Elemente'], flags: ['read'], date: T0 + 10 });
    await add('new', 'talk', { date: T0 + 20 });
    await add('draft', 'talk', { folders: ['Entwürfe'], flags: ['draft', 'read'], date: T0 + 30 });
    await add('trashed', 'talk', { folders: ['Papierkorb'], date: T0 + 40 });
    await add('b1', 'tb', { date: T0 + 5 });
    // Same-thread mail, whatever the resolver made of the subject.
    db.prepare("UPDATE emails SET thread_id = 'talk' WHERE id IN ('old', 'own', 'new', 'draft', 'trashed')").run();
  };
  const tagsOf = async (...ids: string[]) => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, (await storage.getEmail(id))!.tags])));
  const asleepNow = () => db.prepare('SELECT id FROM emails WHERE snooze_until IS NOT NULL ORDER BY id').pluck().all();

  // Breaks (workflow-tools-2): a conversation is snoozed from one of its
  // messages, a search result for example, and the others keep it in the Inbox.
  it('a snooze is of the whole conversation, and so is its end', async () => {
    await talk();
    const before = await tagsOf('old', 'own', 'new', 'draft', 'trashed');
    expect((await storage.snoozeConversation('old', LATER)).sort()).toEqual(['new', 'old', 'own']);
    expect(asleepNow()).toEqual(['new', 'old', 'own']);
    expect(await inbox()).toEqual(['tb']);
    expect(await storage.getSnoozedCount()).toBe(1);
    // Another time for it: all of it again, and still one snooze to end.
    await storage.snoozeConversation('own', LATER + 60);
    expect(db.prepare('SELECT DISTINCT snooze_until FROM emails WHERE snooze_until IS NOT NULL').pluck().all()).toEqual([LATER + 60]);
    expect((await storage.unsnoozeConversation('new'))!.sort()).toEqual(['new', 'old', 'own']);
    expect(await tagsOf('old', 'own', 'new', 'draft', 'trashed')).toEqual(before);
    expect(await storage.unsnoozeConversation('new')).toEqual([]);
    expect(await inbox()).toEqual(['talk', 'tb']);

    // A draft is no message of it: snoozed alone, as the user asked.
    expect(await storage.snoozeConversation('draft', LATER)).toEqual(['draft']);
    expect(asleepNow()).toEqual(['draft']);
    // Gone meanwhile.
    expect(await storage.snoozeConversation('gone', LATER)).toEqual([]);
    expect(await storage.unsnoozeConversation('gone')).toBeNull();
  });

  // Breaks: a full disk half way leaves half of a conversation asleep.
  it('a snooze of a conversation is all or nothing', async () => {
    await talk();
    db.exec("CREATE TRIGGER full BEFORE UPDATE OF snooze_until ON emails WHEN NEW.id = 'own' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expect(storage.snoozeConversation('new', LATER)).rejects.toThrow('disk full');
    expect(asleepNow()).toEqual([]);
    db.exec('DROP TRIGGER full');
    await storage.snoozeConversation('new', LATER);
    expect(asleepNow()).toEqual(['new', 'old', 'own']);
  });

  // Breaks: someone answers a snoozed conversation, and the user deals with it;
  // on Friday it is back once more, unread, with a notification.
  it('an answer wakes the whole conversation, and leaves its older mail read', async () => {
    await talk();
    await storage.snoozeConversation('new', LATER);
    await add('answer', 'talk', { date: T0 + 100 });
    db.prepare("UPDATE emails SET thread_id = 'talk' WHERE id = 'answer'").run();
    expect((await storage.wakeAnsweredConversation('answer')).sort()).toEqual(['new', 'old', 'own']);
    expect(await tagsOf('old', 'own', 'new')).toEqual({ old: '|INBOX|read|', own: '|Gesendete Elemente|read|', new: '|INBOX|' });
    expect([asleepNow(), await storage.getSnoozedCount(), await inbox()]).toEqual([[], 0, ['talk', 'tb']]);
    // Nothing sleeps: nothing is written, also when the same mail is told of twice.
    expect(await storage.wakeAnsweredConversation('answer')).toEqual([]);
    expect(await storage.wakeAnsweredConversation('b1')).toEqual([]);
    expect(await storage.wakeAnsweredConversation('gone')).toEqual([]);
  });

  // Breaks: the user's own reply, a spam reply or an old mail that is fetched
  // late brings a snoozed conversation back days too early.
  it.each<[string, Partial<Copy>]>([
    ['the user\'s own reply', { folders: ['Gesendete Elemente'], date: T0 + 100 }],
    ['a draft', { folders: ['Entwürfe'], flags: ['draft'], date: T0 + 100 }],
    ['a reply a filter put in the Trash', { folders: ['Papierkorb'], date: T0 + 100 }],
    ['a reply that is spam', { folders: ['Werbung'], date: T0 + 100 }],
    ['an older mail that was stored late', { date: T0 + 15 }],
  ])('%s does not wake it', async (_what, over) => {
    await talk();
    await storage.snoozeConversation('new', LATER);
    await add('x', 'talk', over);
    db.prepare("UPDATE emails SET thread_id = 'talk' WHERE id = 'x'").run();
    expect(await storage.wakeAnsweredConversation('x')).toEqual([]);
    expect(asleepNow()).toEqual(['new', 'old', 'own']);
  });

  // Breaks: two passes over the same mail (the timer and a click) put the mark
  // back, or make mail unread that the user has read meanwhile.
  it('ends a snooze once', async () => {
    await add('a1', 'ta', { flags: ['read'] });
    expect(await storage.unsnoozeEmail('a1')).toEqual({ markedUnread: false, received: true });
    expect((await storage.getEmail('a1'))!.tags).toBe('|INBOX|read|');
  });

  // Breaks: a snoozed conversation comes back, and the user's own reply in it is
  // unread mail in Sent, here and on the server.
  it('never makes the own reply unread', async () => {
    await add('a1', 'ta', { flags: ['read'] });
    await add('a2', 'ta', { folders: ['Gesendete Elemente'], flags: ['read'] });
    await add('a3', 'ta', { folders: ['INBOX', 'Gesendete Elemente'], flags: ['read'] });
    for (const id of ['a1', 'a2', 'a3']) await storage.snoozeEmail(id, T0 + 1000);
    expect(await storage.unsnoozeEmail('a2')).toEqual({ markedUnread: false, received: false });
    expect((await storage.getEmail('a2'))!.tags).toBe('|Gesendete Elemente|read|was_snoozed|');
    // Sent to himself: it is received mail too.
    expect(await storage.unsnoozeEmail('a3')).toEqual({ markedUnread: true, received: true });
    // Gone meanwhile: nothing came back.
    expect(await storage.unsnoozeEmail('gone')).toBeUndefined();
  });

  // Breaks: the number beside the Inbox stays until the next sync after a snooze,
  // and again after the mail came back.
  it('the unread number follows a snooze by itself', async () => {
    const badge = async () => (await storage.getFolderByPath('INBOX'))!.unreadCount;
    await add('a1', 'ta');
    await add('b1', 'tb');
    await vi.waitFor(async () => expect(await badge()).toBe(2), SLOWEST / 4);
    await storage.snoozeEmail('a1', T0 + 1000);
    await vi.waitFor(async () => expect(await badge()).toBe(1), SLOWEST / 4);
    await storage.unsnoozeEmail('a1');
    await vi.waitFor(async () => expect(await badge()).toBe(2), SLOWEST / 4);
  });

  // Breaks: a snoozed mail that is read in another mail program takes one off
  // the number beside the Inbox, for a mail that was not counted there.
  it('a snoozed mail that is read elsewhere does not move the number', async () => {
    const stored = () => (db.prepare("SELECT unread_count AS n FROM folders WHERE path = 'INBOX'").get() as { n: number }).n;
    await add('a1', 'ta');
    await add('b1', 'tb');
    await storage.snoozeEmail('a1', LATER);
    await storage.recalculateFolderCounts();
    expect(stored()).toBe(1);
    db.prepare("UPDATE emails SET tags = '|INBOX|read|snoozed|' WHERE id = 'a1'").run();
    await storage.applyReadFlagToFolderCountsBatch([{ emailId: 'a1', nowRead: true }]);
    expect(stored()).toBe(1);
    db.prepare("UPDATE emails SET tags = '|INBOX|read|' WHERE id = 'b1'").run();
    await storage.applyReadFlagToFolderCountsBatch([{ emailId: 'b1', nowRead: true }]);
    expect(stored()).toBe(0);
  });

  // Breaks (gaps-15): a mail that was deleted while snoozed comes back as unread
  // in the Trash, or snoozed again when it is restored.
  it('moving a mail to Trash or Spam ends its snooze', async () => {
    await add('a1', 'ta');
    await storage.snoozeEmail('a1', LATER);
    await storage.updateEmail('a1', { tags: '|Papierkorb|snoozed|', folderId: 'f-trash' });
    expect((await storage.getEmail('a1'))!).toMatchObject({ tags: '|Papierkorb|', snoozeUntil: null, snoozeOriginalTags: null });
    // Archiving is no reason: it comes back at its time.
    await add('b1', 'tb');
    await storage.snoozeEmail('b1', LATER);
    await storage.updateEmail('b1', { tags: '|Kunden|snoozed|' });
    expect((await storage.getEmail('b1'))!.snoozeUntil).toBe(LATER);
  });

  // Breaks: the same, for mail that a filter, a bulk action or another mail
  // program moved: those write the row without asking for the snooze.
  it('finds deleted mail that is still snoozed, and only that', async () => {
    await add('a1', 'ta');
    await add('b1', 'tb');
    await storage.snoozeEmail('a1', T0);
    await storage.snoozeEmail('b1', LATER);
    db.prepare("UPDATE emails SET tags = '|Werbung|snoozed|' WHERE id = 'a1'").run();
    // Never woken, whatever its time says.
    expect(await storage.getDueSnoozedEmails()).toEqual([]);
    expect(await storage.clearSnoozesOfDeletedMail()).toBe(1);
    expect((await storage.getEmail('a1'))!).toMatchObject({ tags: '|Werbung|', snoozeUntil: null });
    expect((await storage.getEmail('b1'))!.snoozeUntil).toBe(LATER);
    expect(await storage.clearSnoozesOfDeletedMail()).toBe(0);
  });

  // Breaks (storage-7): the server says which folder is the Trash only later (or
  // the user picks another one), and the mail in it stays in the Inbox.
  it('follows a folder that becomes the Trash, and one that stops being it', async () => {
    await add('a1', 'ta', { folders: ['INBOX', 'Ablage'] });
    await add('b1', 'tb', { folders: ['INBOX', 'Papierkorb'] });
    const plain = [...FOLDERS, folder('f-ablage', 'Ablage')];
    await storage.syncFolders(plain);
    expect(await inbox()).toEqual(['ta']);

    const moved = plain.map((f) => (f.path === 'Ablage' ? { ...f, specialUse: '\\Trash' } : f.path === 'Papierkorb' ? { ...f, specialUse: null, name: 'Altes', path: 'Altes' } : f));
    await storage.syncFolders(moved);
    expect(await inbox()).not.toContain('ta');
    expect(await allMail()).not.toContain('ta');
    // Nothing changed: nothing is derived again.
    const queued = () => db.prepare('SELECT COUNT(*) FROM read_model_dirty').pluck().get();
    settled();
    await storage.syncFolders(moved);
    expect(queued()).toBe(0);
  });

  // Breaks (storage-8): a conversation whose mail was all deleted stays as an
  // empty line in All Email, and counts there.
  it('a conversation without mail is gone, from the list and from the number', async () => {
    await add('a1', 'ta');
    await add('b1', 'tb');
    settled();
    expect(await storage.getAllCount()).toBe(2);
    await storage.deleteEmail('a1');
    expect(await allMail()).toEqual(['tb']);
    expect(await storage.getAllCount()).toBe(1);
    expect(db.prepare('SELECT id FROM threads').pluck().all()).toEqual(['tb']);
  });

  // Breaks (storage-8): a conversation stands in All Email at the time of a reply
  // that is deleted, above mail that is newer than what it still has.
  it('a conversation moves down when its newest message is deleted or put in the Trash', async () => {
    await add('a1', 'ta');
    await add('a2', 'ta', { date: T0 + 900 });
    await add('b1', 'tb', { date: T0 + 500 });
    // Same-thread mail, whatever the resolver made of the subject.
    db.prepare("UPDATE emails SET thread_id = 'ta' WHERE id = 'a2'").run();
    expect(await allMail()).toEqual(['ta', 'tb']);
    await storage.updateEmail('a2', { tags: '|Papierkorb|' });
    expect(await allMail()).toEqual(['tb', 'ta']);
    await storage.updateEmail('a2', { tags: '|INBOX|' });
    expect(await allMail()).toEqual(['ta', 'tb']);
    await storage.deleteEmail('a2');
    expect(await allMail()).toEqual(['tb', 'ta']);
  });
});
