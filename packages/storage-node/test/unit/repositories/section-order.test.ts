// The order and the contents of an inbox section's PAGES, on the real schema.
//
// The window shows the rows of a page in core's `compareThreadRank` order. A
// page the database picked by any other key holds the wrong conversations: the
// newest mail waits on page 2 under a list that reads newest first. Every case
// runs on both sources (the read model, and the grouped query used until it is
// ready), because a user meets both.

import { compareThreadRank, threadRankOf, type EmailRecord, type ViewFilter } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ReadModelMaintainer } from '../../../src/read-model-maintainer';
import { EmailRepository } from '../../../src/repositories/email-repository';
import { fromSource, listSection, type SectionSourceName } from '../../../src/test-support/list-section';
import { newMigratedDb } from '../../../src/test-support/test-db';

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const OLD = NOW - 30 * 24 * HOUR;

interface Mail { id: string; thread?: string; tags: string; date: number; score?: number | null; done?: boolean }

function add(db: Database.Database, mail: Mail): void {
  const thread = mail.thread ?? mail.id;
  db.prepare(`INSERT OR IGNORE INTO threads (id, subject, first_message_id, last_message_id, last_message_date)
              VALUES (?, 'T', '<a>', '<a>', 0)`).run(thread);
  db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, subject, from_address, to_address, date,
                received_date, clean_body, raw_body, clean_body_len, raw_body_len, content_type, content_hash, priority_score, ai_processed_at)
              VALUES (@id, @id, @thread, 'f-inbox', 1, @tags, 'S', 'a@x.test', 'me@x.test', @date, @date, 'b', 'b', 1, 1, 'text', @id, @score, @done)`)
    .run({ id: mail.id, thread, tags: mail.tags, date: mail.date, score: mail.score ?? null, done: mail.done === false ? null : mail.date });
}

describe.each<SectionSourceName>(['read model', 'grouped query'])('inbox section pages from the %s', (source) => {
  let db: Database.Database;
  let repo: EmailRepository;

  beforeEach(() => {
    db = newMigratedDb();
    db.exec("INSERT INTO folders (id, name, path) VALUES ('f-inbox', 'INBOX', 'INBOX'), ('f-sent', 'Sent', 'Sent')");
    repo = new EmailRepository(() => db);
  });
  afterEach(() => db.close());

  const fill = (mails: Mail[]): void => {
    for (const mail of mails) add(db, mail);
    new ReadModelMaintainer(() => db).backfillNow();
  };
  const read = (filter: string, limit: number, offset: number, viewFilter?: ViewFilter): Promise<EmailRecord[]> =>
    listSection(repo, source, filter, { limit, offset, folderPath: 'INBOX', viewFilter });
  const count = (filter: string, viewFilter?: ViewFilter): Promise<number> =>
    fromSource(source, () => repo.getSectionCount(filter, 'INBOX', viewFilter));
  /** The conversations of a page, in the order the window shows them. */
  const shown = (rows: EmailRecord[], priorityFirst = false): string[] => {
    const threads = new Map<string, EmailRecord[]>();
    for (const row of rows) threads.set(row.threadId!, [...(threads.get(row.threadId!) ?? []), row]);
    return [...threads.values()].map((members) => threadRankOf(members, NOW - 24 * HOUR))
      .sort((a, b) => compareThreadRank(a, b, priorityFirst)).map((rank) => rank.threadId);
  };
  /** Every page of a section, one after the other. */
  const allPages = async (filter: string, size: number, viewFilter?: ViewFilter): Promise<string[]> => {
    const total = await count(filter, viewFilter);
    const listed: string[] = [];
    for (let offset = 0; offset < total; offset += size) {
      listed.push(...shown(await read(filter, size, offset, viewFilter), viewFilter?.priorityFirst));
    }
    expect(await read(filter, size, total, viewFilter)).toEqual([]);
    return listed;
  };

  // Breaks: a conversation the user just answered shows the time of the answer
  // but stays on the page of the mail it answers, below older-looking rows.
  it('places a conversation by the time its row shows, the user\'s own reply included', async () => {
    fill([
      { id: 'asked', thread: 't-answered', tags: '|INBOX|read|', date: OLD },
      { id: 'reply', thread: 't-answered', tags: '|Sent|read|', date: OLD + 9 * HOUR },
      { id: 'middle', tags: '|INBOX|read|', date: OLD + 5 * HOUR },
      { id: 'newest', tags: '|INBOX|read|', date: OLD + 10 * HOUR },
    ]);
    expect(await allPages('everything_else', 1)).toEqual(['newest', 't-answered', 'middle']);
  });

  // Breaks: with "Sort by: Priority" chosen, only the Important section followed
  // it; Starred and Everything else were cut by date and shown by score.
  it('pages every section by score when priority order is chosen', async () => {
    fill([
      { id: 'low-new', tags: '|INBOX|read|', date: OLD + 4, score: 10 },
      { id: 'high-old', tags: '|INBOX|read|', date: OLD + 1, score: 90 },
      { id: 'mid', tags: '|INBOX|read|', date: OLD + 2, score: 50 },
      { id: 'none', tags: '|INBOX|read|', date: OLD + 3 },
      { id: 'star-low', tags: '|INBOX|read|starred|', date: OLD + 9, score: 1 },
      { id: 'star-high', tags: '|INBOX|read|starred|', date: OLD, score: 2 },
    ]);
    expect(await allPages('everything_else', 1, { priorityFirst: true })).toEqual(['high-old', 'mid', 'low-new', 'none']);
    expect(await allPages('everything_else', 1)).toEqual(['low-new', 'none', 'mid', 'high-old']);
    expect(await allPages('starred', 1, { priorityFirst: true })).toEqual(['star-high', 'star-low']);
    expect(await allPages('all', 2, { priorityFirst: true })).toEqual(['high-old', 'mid', 'low-new', 'star-high', 'star-low', 'none']);
  });

  // Breaks: mail that just arrived, not scored yet, is on the last page in
  // priority order, while the window means to show it first.
  it('puts new mail still waiting for its score on the first page in priority order', async () => {
    fill([
      { id: 'scored', tags: '|INBOX|', date: NOW - 5 * HOUR, score: 99 },
      { id: 'waiting-1', tags: '|INBOX|', date: NOW - 2 * HOUR, done: false },
      { id: 'waiting-2', tags: '|INBOX|', date: NOW - 3 * HOUR, done: false },
      // Its thread was scored before; the new message in it was not.
      { id: 'thread-old', thread: 't-scored-before', tags: '|INBOX|read|', date: OLD, score: 40 },
      { id: 'thread-new', thread: 't-scored-before', tags: '|INBOX|', date: NOW - 4 * HOUR, done: false },
      { id: 'skipped', tags: '|INBOX|', date: NOW - HOUR },
      { id: 'too-old', tags: '|INBOX|', date: OLD, done: false },
    ]);
    const expected = ['t-scored-before', 'waiting-1', 'waiting-2', 'scored', 'skipped', 'too-old'];
    // Whatever the page size, so also where the waiting mail ends inside a page.
    for (const size of [1, 2, 3, 4, 50]) expect(await allPages('unread', size, { priorityFirst: true })).toEqual(expected);
  });

  // Breaks: conversations with the same time are repeated on the next page, or
  // skipped by both.
  it('neither repeats nor skips a conversation where dates and scores are equal', async () => {
    fill(Array.from({ length: 7 }, (_, i) => ({ id: `same-${i}`, tags: '|INBOX|read|', date: OLD, score: 5 })));
    const expected = ['same-6', 'same-5', 'same-4', 'same-3', 'same-2', 'same-1', 'same-0'];
    for (const viewFilter of [undefined, { priorityFirst: true }]) {
      for (const size of [1, 2, 3]) expect(await allPages('everything_else', size, viewFilter)).toEqual(expected);
    }
  });

  // Breaks: with sections the user put together in Settings, a conversation is
  // listed and counted twice (unread AND starred), or in no section at all
  // (starred, important and unread in an inbox without that section).
  it('puts every conversation in exactly one of the sections the inbox shows', async () => {
    fill([
      { id: 'unread-star', tags: '|INBOX|starred|', date: OLD + 4 },
      { id: 'important-unread-star', tags: '|INBOX|starred|important|', date: OLD + 3 },
      { id: 'star', tags: '|INBOX|starred|read|', date: OLD + 2 },
      { id: 'plain', tags: '|INBOX|read|', date: OLD + 1 },
    ]);
    for (const [sections, expected] of [
      [['unread', 'starred', 'everything_else'], { unread: ['unread-star', 'important-unread-star'], starred: ['star'], everything_else: ['plain'] }],
      [['starred', 'everything_else'], { starred: ['unread-star', 'important-unread-star', 'star'], everything_else: ['plain'] }],
      [['starred', 'unread', 'everything_else'], { starred: ['unread-star', 'important-unread-star', 'star'], unread: [], everything_else: ['plain'] }],
    ] as Array<[string[], Record<string, string[]>]>) {
      for (const section of sections) {
        expect(await allPages(section, 1, { sections })).toEqual(expected[section]);
        expect(await count(section, { sections })).toBe(expected[section].length);
      }
    }
  });

  // Breaks: the default inbox shows only part of the folder, or mail of another one.
  it("lists the whole folder as 'all', a quick filter applied", async () => {
    fill([
      { id: 'a', tags: '|INBOX|starred|', date: OLD + 3 },
      { id: 'b', tags: '|INBOX|read|', date: OLD + 2 },
      { id: 'sent-only', tags: '|Sent|read|', date: OLD + 9 },
    ]);
    expect(await allPages('all', 1)).toEqual(['a', 'b']);
    expect(await allPages('all', 1, { isUnread: true })).toEqual(['a']);
    expect(await read('made_up', 10, 0)).toEqual([]);
    expect(await count('made_up')).toBe(0);
  });
});
