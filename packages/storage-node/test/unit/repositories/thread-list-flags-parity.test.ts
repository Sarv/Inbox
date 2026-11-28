import type { EmailRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ReadModelMaintainer } from '../../../src/read-model-maintainer';
import { AIRepository } from '../../../src/repositories/ai-repository';
import { EmailRepository } from '../../../src/repositories/email-repository';
import { SearchRepository } from '../../../src/repositories/search-repository';
import { newMigratedDb } from '../../../src/test-support/test-db';

// What breaks if this file fails: a conversation shows "Draft" (or its star)
// in the inbox list but not in a search result or a category tab such as
// "Needs Response", or the other way round. A category tab loads through
// SearchRepository when a quick filter is on and through AIRepository's
// category pager when none is; search used to carry only the "(N)" and the
// senders, and the pager no conversation metadata at all, so a thread with a
// draft reply (the AI's own included) lost its "Draft" label everywhere but the
// plain folder list. One SQL block now serves all three.

const NOW = 1_800_000_000;
const CATEGORY = 'needs-response';

type Seed = { id: string; thread: string; tags: string; date?: number; folderId?: string };

// The first row of each thread is the inbox message the lists find; the
// second is the copy whose shape decides the flag.
const FIXTURE: Seed[] = [
  // The AI's draft reply on Gmail: our local |draft| mirror in [Gmail]/Drafts.
  { id: 'ai1', thread: 'aidraft', tags: `INBOX|${CATEGORY}`, date: NOW },
  { id: 'ai2', thread: 'aidraft', tags: '[Gmail]/Drafts|draft', date: NOW + 1 },
  // A draft synced back from a provider Drafts folder known only from the
  // folders table, without our |draft| marker. The old rule (|draft| AND a
  // standard Drafts name) missed it.
  { id: 'pd1', thread: 'providerdraft', tags: `INBOX|${CATEGORY}`, date: NOW },
  { id: 'pd2', thread: 'providerdraft', tags: 'INBOX.Drafts', date: NOW + 1, folderId: 'f-pdrafts' },
  // The user's own sent reply that kept a stale |draft| tag: not a draft.
  { id: 'sd1', thread: 'sentdraft', tags: `INBOX|${CATEGORY}`, date: NOW },
  { id: 'sd2', thread: 'sentdraft', tags: 'Sent|draft', date: NOW + 1, folderId: 'f-sent' },
  // A discarded draft in Trash: not a draft any more.
  { id: 'td1', thread: 'trasheddraft', tags: `INBOX|${CATEGORY}`, date: NOW },
  { id: 'td2', thread: 'trasheddraft', tags: 'Trash|draft', date: NOW + 1, folderId: 'f-trash' },
  // A user folder whose name merely contains "draft".
  { id: 'uf1', thread: 'userfolder', tags: `INBOX|${CATEGORY}`, date: NOW },
  { id: 'uf2', thread: 'userfolder', tags: 'Drafting', date: NOW + 1, folderId: 'f-drafting' },
  // Starred only on the [Gmail]/Starred copy, outside the inbox query.
  { id: 'st1', thread: 'starredelsewhere', tags: `INBOX|${CATEGORY}`, date: NOW },
  { id: 'st2', thread: 'starredelsewhere', tags: '[Gmail]/Starred|starred|important', date: NOW + 1 },
];

const EXPECTED: Record<string, { draft: boolean; starred: boolean; important: boolean }> = {
  aidraft: { draft: true, starred: false, important: false },
  providerdraft: { draft: true, starred: false, important: false },
  sentdraft: { draft: false, starred: false, important: false },
  trasheddraft: { draft: false, starred: false, important: false },
  userfolder: { draft: false, starred: false, important: false },
  starredelsewhere: { draft: false, starred: true, important: true },
};

function newDb(withProviderDrafts = true): Database.Database {
  const db = newMigratedDb();
  const folder = db.prepare('INSERT INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)');
  folder.run('f-inbox', 'INBOX', 'INBOX', '\\Inbox');
  if (withProviderDrafts) folder.run('f-pdrafts', 'Drafts', 'INBOX.Drafts', '\\Drafts');
  folder.run('f-drafting', 'Drafting', 'Drafting', null);
  folder.run('f-trash', 'Trash', 'Trash', '\\Trash');
  folder.run('f-sent', 'Sent', 'Sent', '\\Sent');
  return db;
}

async function seed(repo: EmailRepository, db: Database.Database, rows: Seed[]): Promise<void> {
  for (const row of rows) {
    db.prepare(`INSERT OR IGNORE INTO threads (id, subject, first_message_id, last_message_id, last_message_date)
                VALUES (?, 's', '<a>', '<a>', 0)`).run(row.thread);
    await repo.insert({
      id: row.id, messageId: `<${row.id}@test>`, threadId: row.thread, folderId: row.folderId ?? 'f-inbox',
      uid: 1, subject: 'Flags', fromAddress: `${row.id}@x.test`, fromName: null, toAddress: 'me@x.test',
      toNames: null, ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null,
      date: row.date ?? NOW, receivedDate: row.date ?? NOW, cleanBody: `flags body ${row.id}`,
      rawBody: `<p>${row.id}</p>`, contentType: 'html', contentHash: `h-${row.id}`, inReplyTo: null,
      references: null, priority: null, tags: `|${row.tags}|`, hasAttachments: false, attachmentCount: 0,
      attachmentNames: null, embeddingLastGenerated: null,
    } as unknown as EmailRecord);
  }
}

type Flags = { draft: unknown; starred: unknown; important: unknown };
const flagsOf = (row: EmailRecord): Flags => {
  const r = row as EmailRecord & { threadHasDraft?: boolean; threadIsStarred?: boolean; threadIsImportant?: boolean };
  return { draft: r.threadHasDraft, starred: r.threadIsStarred, important: r.threadIsImportant };
};

/** The inbox message of each fixture thread, as one query returned it. */
const inboxRows = (rows: EmailRecord[]): Map<string, Flags> =>
  new Map(rows.filter((row) => row.id.endsWith('1')).map((row) => [row.threadId, flagsOf(row)]));

describe('conversation flags agree between the list, search and category tabs', () => {
  let db: Database.Database;
  let repo: EmailRepository;
  let search: SearchRepository;
  let ai: AIRepository;

  beforeEach(async () => {
    db = newDb();
    repo = new EmailRepository(() => db);
    search = new SearchRepository(() => db, (row) => repo.rowToRecord(row));
    ai = new AIRepository(() => db, (row) => repo.rowToRecord(row));
    await seed(repo, db, FIXTURE);
  });
  afterEach(() => db.close());

  const assertFlags = (rows: EmailRecord[], label: string): void => {
    const got = inboxRows(rows);
    expect([...got.keys()].sort(), `${label} lists every fixture thread`).toEqual(Object.keys(EXPECTED).sort());
    for (const [thread, expected] of Object.entries(EXPECTED)) {
      expect([label, thread, got.get(thread)]).toEqual([label, thread, expected]);
    }
  };

  // Breaks: the "Draft" label (or the star) appears in one view of a
  // conversation and not another. Each query is one way the app lists mail:
  // the folder list, its in-folder search, text search (flat and grouped by
  // conversation), and a category tab, which is a search on the category tag.
  it('carries the same flags through every list and search query', async () => {
    assertFlags(await repo.getByFolder('f-inbox', { limit: 200, offset: 0 }), 'getByFolder');
    assertFlags(await repo.search({ query: '', folderPath: 'INBOX', limit: 200 }), 'EmailRepository.search');
    assertFlags(search.search({ query: 'flags', limit: 200 }), 'text search');
    assertFlags(search.search({ query: 'flags', limit: 200, collapseThreads: true }), 'text search by conversation');
    assertFlags(search.search({ query: '', aiCategory: CATEGORY, limit: 200, collapseThreads: true }), 'category tab');
    assertFlags(search.search({ query: '', aiCategory: CATEGORY, folderId: 'f-inbox', limit: 200, collapseThreads: true }), 'category tab in INBOX');
  });

  // Breaks: the category tab with no quick filter on (how it opens) loses the
  // "Draft" label, the star and the "(N)": it pages through AIRepository, not
  // search. This is the view the user saw without the label.
  it('carries them on the category tab with no quick filter on', async () => {
    assertFlags(await ai.getEmailsByDynamicCategory(CATEGORY, { limit: 200 }), 'category pager');
    assertFlags(await ai.getEmailsByDynamicCategory(CATEGORY, { limit: 200, folderId: 'f-inbox' }), 'category pager in INBOX');
    const rows = await ai.getEmailsByDynamicCategory(CATEGORY, { limit: 200 });
    // The row's "(N)" is the conversation's, as the folder list shows it.
    const listed = new Map((await repo.getByFolder('f-inbox', { limit: 200, offset: 0 })).map((r) => [r.id, r.threadMessageCount]));
    for (const row of rows) expect([row.id, row.threadMessageCount]).toEqual([row.id, listed.get(row.id)]);
  });

  // Breaks: the thread-paginated inbox (read model) hydrates its rows without
  // the flags, so the label vanishes once the read model is built.
  it('carries them on the read-model list path', async () => {
    new ReadModelMaintainer(() => db).backfillNow();
    expect(repo.readModelReadsEnabled()).toBe(true);
    assertFlags(await repo.getByFolder('f-inbox', { limit: 50, offset: 0, collapseThreads: true }), 'listFolderFast');
  });

  // Breaks: the label stays after the draft is sent or discarded (a stale
  // "Draft" on a conversation that has none), or does not appear when one is
  // saved. Idempotent: the same query, re-run, reflects each change.
  it('follows the draft as it is saved, then discarded', async () => {
    const tab = () => inboxRows(search.search({ query: '', aiCategory: CATEGORY, limit: 200, collapseThreads: true }));
    expect(tab().get('sentdraft')?.draft).toBe(false);
    await seed(repo, db, [{ id: 'sd3', thread: 'sentdraft', tags: '[Gmail]/Drafts|draft', date: NOW + 2 }]);
    expect(tab().get('sentdraft')?.draft).toBe(true);
    db.prepare("UPDATE emails SET tags = '|Trash|draft|' WHERE id = 'sd3'").run();
    expect(tab().get('sentdraft')?.draft).toBe(false);
  });
});

describe('conversation flags per account (multi-account)', () => {
  // Breaks: one account's Drafts folder decides another account's "Draft"
  // label. The same |INBOX.Drafts| row is a draft where that folder is the
  // account's \Drafts folder, and ordinary mail where it is not.
  it("decides a draft from each database's own Drafts folders", async () => {
    const result: Record<string, unknown[]> = {};
    for (const [name, withProviderDrafts] of [['A', true], ['B', false]] as const) {
      const db = newDb(withProviderDrafts);
      try {
        const repo = new EmailRepository(() => db);
        const search = new SearchRepository(() => db, (row) => repo.rowToRecord(row));
        // folder_id stays INBOX: B has no such folder row, and the tags decide.
        await seed(repo, db, FIXTURE.filter((s) => s.thread === 'providerdraft').map((s) => ({ ...s, folderId: undefined })));
        const listed = inboxRows(await repo.getByFolder('f-inbox', { limit: 50, offset: 0 })).get('providerdraft');
        const tab = inboxRows(search.search({ query: '', aiCategory: CATEGORY, limit: 50, collapseThreads: true })).get('providerdraft');
        const ai = new AIRepository(() => db, (row) => repo.rowToRecord(row));
        const pager = inboxRows(await ai.getEmailsByDynamicCategory(CATEGORY, { limit: 50 })).get('providerdraft');
        result[name] = [listed?.draft, tab?.draft, pager?.draft];
      } finally {
        db.close();
      }
    }
    expect(result).toEqual({ A: [true, true, true], B: [false, false, false] });
  });
});
