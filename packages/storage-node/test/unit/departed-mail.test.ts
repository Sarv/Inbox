import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { DEPARTED_MAIL_KEPT_S, DEPARTED_MAIL_TABLE } from '../../src/repositories/departed-mail';
import { SQLiteStorage } from '../../src/sqlite-storage';

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));

// A message that another mail program moves is removed here ("gone" from its old
// folder) and stored again ("here" in its new one). What only this app knows of
// it, a label, a snooze, what the AI did and what the user said about it, was on
// the removed row and was lost. It is kept for a week and given back.

// Every test opens a real mailbox database.
vi.setConfig({ testTimeout: heavyTestTimeout(800), hookTimeout: heavyTestTimeout(800) });

const T0 = 1_700_000_000;
const DAY = 86_400;
const folder = (id: string, path: string, specialUse: string | null = null): FolderRecord => ({
  id, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0,
  specialUse, subscribed: true, createdAt: T0, updatedAt: T0,
});
const FOLDERS = [
  folder('f-inbox', 'INBOX', '\\Inbox'), folder('f-archive', 'Archive', '\\Archive'), folder('f-projects', 'Projects'),
  folder('f-bin', 'Papierkorb', '\\Trash'), folder('f-spam', 'Spam', '\\Junk'),
];

let dir: string;
let storage: SQLiteStorage;
const db = () => (storage as unknown as { db: Database.Database }).db;
const open = async (file = 'mail.db') => {
  const opened = new SQLiteStorage({ dbPath: join(dir, file) });
  await opened.initialize();
  await opened.syncFolders(FOLDERS);
  return opened;
};
const close = async (opened: SQLiteStorage) => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await opened.close();
};
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'departed-mail-'));
  storage = await open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close(storage);
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
/** One message as a sync stores it from a folder: a new row id each time. */
const mail = (folderId: string, over: Partial<EmailRecord> = {}): EmailRecord => {
  const id = `e-${seq += 1}`;
  return {
    id, messageId: '<moved@example.test>', threadId: id, folderId, uid: seq, tags: `|${FOLDERS.find((f) => f.id === folderId)!.path}|read|`,
    subject: 'S', fromAddress: 'a@example.test', toAddress: 'me@example.test', date: T0, receivedDate: T0, cleanBody: '', rawBody: '',
    contentType: 'text', contentHash: id, hasAttachments: false, attachmentCount: 0, hasEmbedding: false, spamScore: 0, spamReasons: '[]', ...over,
  } as unknown as EmailRecord;
};
const store = async (folderId: string, over: Partial<EmailRecord> = {}) => {
  const email = mail(folderId, over);
  return { email, moved: (await storage.insertEmailBatch([email])).includes(email.id) };
};
const row = (id: string) => db().prepare('SELECT * FROM emails WHERE id = ?').get(id) as Record<string, unknown>;
const tags = (id: string) => String(row(id).tags).split('|').filter(Boolean).sort();
const kept = () => db().prepare(`SELECT message_id FROM ${DEPARTED_MAIL_TABLE}`).pluck().all();
const leave = (id: string, folderId = 'f-inbox') => storage.unlinkOrDeleteEmailsFromFolder([id], folderId);
/** Everything the app writes on a row that no server knows. */
const APP_ONLY = {
  manual_categories: '["finance"]', manual_important: 1, importance_score: 7, importance_source: 'user',
  ai_processed_at: T0 + 5, ai_confidence: 0.8, ai_reasoning: 'Asks for an answer', ai_categories: '[{"slug":"finance"}]',
  ai_actions: '[{"kind":"labelled","at":1,"auto":true}]', ai_parse_failure_count: 1, ai_agent_failure_count: 2,
  agent_status: 'done', agent_at: T0 + 6, label_status: 'done', extraction_status: 'done', extraction_at: T0 + 7,
  priority_score: 80, priority_tier: 'high', priority_reasoning: 'A client', recommended_action: 'reply', calendar_added: 1,
  spam_score: 1.5, spam_reasons: '[{"id":"x"}]', spam_user_verdict: 'ham', reputation_checked_at: T0 + 8, link_reputation_checked_at: T0 + 9,
};

describe('mail that another mail program moved', () => {
  // Breaks: the label "Azul", the category, the AI's marks or the user's "Not spam" is gone after the move (LT-020).
  it('has everything back that only the app knew, and the folder and flags of now', async () => {
    const { email: { id } } = await store('f-inbox', { tags: '|INBOX|starred|' });
    db().prepare(`UPDATE emails SET tags = '|INBOX|starred|Azul|finance|important|', ${Object.keys(APP_ONLY).map((name) => `${name} = @${name}`).join(', ')} WHERE id = @id`)
      .run({ ...APP_ONLY, id });
    expect(await leave(id)).toEqual({ unlinked: 0, deleted: 1 });
    expect(await storage.getEmail(id)).toBeNull();

    const { email, moved } = await store('f-archive', { spamScore: 9, spamReasons: '[{"id":"reported"}]', tags: '|Archive|read|spam|' });
    expect(moved).toBe(true);
    expect(row(email.id)).toMatchObject(APP_ONLY);
    expect(tags(email.id)).toEqual(['Archive', 'Azul', 'finance', 'important', 'read']);
    expect(email).toMatchObject({ tags: row(email.id).tags, spamScore: 1.5, spamUserVerdict: 'ham', snoozeUntil: null });
    // The label's own view finds it, and nothing waits for it any more.
    expect((await storage.getEmailsByDynamicCategory('Azul', { limit: 10, offset: 0 })).map((found) => found.id)).toEqual([email.id]);
    expect(kept()).toEqual([]);
  });

  // Breaks: mail snoozed until Monday is back in the list at once, or never comes back by itself.
  it('sleeps on until its time', async () => {
    const { email: { id } } = await store('f-inbox');
    const until = Math.floor(Date.now() / 1000) + DAY;
    await storage.snoozeConversation(id, until);
    await leave(id);
    const { email } = await store('f-projects');
    expect(row(email.id)).toMatchObject({ snooze_until: until, snooze_original_tags: '|Projects|read|' });
    expect(tags(email.id)).toEqual(['Projects', 'read', 'snoozed']);
    expect((await storage.getSnoozedEmails()).map((snoozed) => snoozed.emailId)).toEqual([email.id]);
    expect(email).toMatchObject({ snoozeUntil: until, snoozeOriginalTags: '|Projects|read|' });
  });

  // Breaks: mail thrown away on the phone comes back unread, from the Trash, when its snooze ends.
  it.each(['f-bin', 'f-spam'])('does not sleep in %s', async (target) => {
    const { email: { id } } = await store('f-inbox');
    await storage.snoozeConversation(id, Math.floor(Date.now() / 1000) + DAY);
    await leave(id);
    const { email } = await store(target);
    expect(row(email.id)).toMatchObject({ snooze_until: null, snooze_original_tags: null });
    expect(tags(email.id)).not.toContain('snoozed');
  });

  // Breaks: mail that came back from its snooze stands at the day it was sent again, not at the moment it came back.
  it('keeps the moment it came back from its snooze', async () => {
    const { email: { id } } = await store('f-inbox');
    db().prepare("UPDATE emails SET tags = '|INBOX|was_snoozed|', snooze_until = ? WHERE id = ?").run(T0 + DAY, id);
    await leave(id);
    const { email } = await store('f-archive');
    expect(row(email.id)).toMatchObject({ snooze_until: T0 + DAY, snooze_original_tags: null });
    expect(tags(email.id)).toEqual(['Archive', 'read', 'was_snoozed']);
  });

  // Breaks: mail the user takes out of Spam on the phone is called spam in its new folder; or mail that was spam in the Inbox is not any more.
  it.each([['f-spam', 'Spam', false], ['f-inbox', 'INBOX', true]])('from %s: spam only if it was called that outside of Spam', async (from, path, isSpam) => {
    const { email: { id } } = await store(from, { tags: `|${path}|spam|` });
    await leave(id, from);
    const { email } = await store('f-projects', { tags: '|Projects|spam|' });
    expect(tags(email.id).includes('spam')).toBe(isSpam);
  });

  // Breaks: mail moved into the Spam folder elsewhere is not marked as spam here.
  it('is spam in the Spam folder', async () => {
    const { email: { id } } = await store('f-inbox');
    await leave(id);
    const { email } = await store('f-spam', { tags: '|Spam|spam|' });
    expect(tags(email.id)).toContain('spam');
  });

  // Breaks: everything is lost when the app is closed between the two folders.
  it('has it back after a restart', async () => {
    const { email: { id } } = await store('f-inbox', { tags: '|INBOX|Azul|' });
    await leave(id);
    await close(storage);
    storage = await open();
    const { email, moved } = await store('f-archive');
    expect(moved).toBe(true);
    expect(tags(email.id)).toContain('Azul');
  });
});

describe('what is no moved mail', () => {
  // Breaks: a second mail under a used Message-ID passes the spam filter unseen, with the first one's labels.
  it('arrived at another time', async () => {
    const { email: { id } } = await store('f-inbox', { tags: '|INBOX|Azul|' });
    await leave(id);
    const { email, moved } = await store('f-archive', { date: T0 + 61 });
    expect(moved).toBe(false);
    expect(tags(email.id)).toEqual(['Archive', 'read']);
  });

  // Breaks: the copy of a sent mail, stored here a moment before the server had it, loses its label when it is moved.
  it('but a moment’s difference is a copy stored here first', async () => {
    const { email: { id } } = await store('f-inbox');
    await leave(id);
    expect((await store('f-archive', { date: T0 + 3 })).moved).toBe(true);
  });

  // Breaks: mail given back once is given back again when a third copy comes.
  it('was given back already', async () => {
    const { email: { id } } = await store('f-inbox');
    await leave(id);
    const { email } = await store('f-archive');
    await storage.deleteEmails([email.id]);
    expect((await store('f-projects')).moved).toBe(false);
  });

  // Breaks: what the user deletes for good here is remembered, though nothing will ever ask for it.
  it('was deleted for good in the app', async () => {
    const { email: { id } } = await store('f-inbox');
    await storage.deleteEmails([id]);
    expect(kept()).toEqual([]);
  });

  // Breaks: a draft that another program saves again gets the marks of the version before.
  it('is a draft', async () => {
    const { email: { id } } = await store('f-inbox', { tags: '|INBOX|draft|' });
    await leave(id);
    expect(kept()).toEqual([]);
  });

  // Breaks: a mail that is in a further folder is treated as gone from both.
  it('is still in another folder', async () => {
    const { email: { id } } = await store('f-inbox', { tags: '|INBOX|Projects|' });
    expect(await leave(id)).toEqual({ unlinked: 1, deleted: 0 });
    expect(kept()).toEqual([]);
  });

  // Breaks: what is known of deleted mail stays on the disk for good.
  it('left more than a week ago', async () => {
    const now = Date.now();
    const { email: { id } } = await store('f-inbox');
    const other = await store('f-inbox', { messageId: '<other@example.test>' });
    await leave(id);
    vi.spyOn(Date, 'now').mockReturnValue(now + (DEPARTED_MAIL_KEPT_S + 5) * 1000);
    await leave(other.email.id);
    expect(kept()).toEqual(['<other@example.test>']);
    vi.spyOn(Date, 'now').mockReturnValue(now + 2 * (DEPARTED_MAIL_KEPT_S + 5) * 1000);
    await close(storage);
    storage = await open();
    expect(kept()).toEqual([]);
  });

  // Breaks: one mailbox gets the labels of the same mail in another mailbox.
  it('was in another account', async () => {
    const { email: { id } } = await store('f-inbox', { tags: '|INBOX|Azul|' });
    await leave(id);
    const other = await open('other.db');
    try {
      expect(await other.insertEmailBatch([mail('f-archive')])).toEqual([]);
    } finally {
      await close(other);
    }
  });
});

// Breaks: a damaged note about a moved mail keeps the mail itself, and all that came with it, from ever being stored.
it('stores the mail when what was kept of it cannot be read', async () => {
  const { email: { id } } = await store('f-inbox');
  await leave(id);
  db().prepare(`UPDATE ${DEPARTED_MAIL_TABLE} SET state = '{'`).run();
  const { email, moved } = await store('f-archive');
  expect(moved).toBe(false);
  expect(tags(email.id)).toEqual(['Archive', 'read']);
  expect(kept()).toEqual([]);
});
