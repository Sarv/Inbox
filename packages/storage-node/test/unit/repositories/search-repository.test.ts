import { getLogLevel, htmlToPlainText, setLogLevel, setLogSink, type EmailRecord, type SearchQuery } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../core/src/test-support/log-capture';
import { SearchRepository } from '../../../src/repositories/search-repository';
import { newMigratedDb } from '../../../src/test-support/test-db';

// Search is how users find mail they can't see in a list, so a wrong predicate
// here is indistinguishable from lost mail: the message exists but the app swears
// it doesn't. These tests run against the REAL migrated schema (real FTS5 table +
// sync triggers) so every filter is proven to return exactly the matching rows
// and exclude the near-misses, that combined filters AND (never OR), that the
// search box can't be used to inject SQL, and that a broken/missing FTS index
// still returns results through the LIKE fallback instead of an empty screen.

/** Only the columns the assertions read — search() maps rows through this. */
const rowToRecord = (row: any): EmailRecord =>
  ({
    id: row.id,
    subject: row.subject,
    tags: row.tags,
    date: row.date,
    fromAddress: row.from_address,
    threadId: row.thread_id,
    threadMessageCount: row.thread_message_count,
    relevanceScore: row.relevance_score,
  }) as unknown as EmailRecord;

const ids = (rows: EmailRecord[]): string[] => rows.map((r) => r.id);
const sortedIds = (rows: EmailRecord[]): string[] => ids(rows).sort();

interface EmailSeed {
  id: string;
  subject?: string | null;
  from?: string;
  fromName?: string | null;
  to?: string | null;
  cc?: string | null;
  body?: string;
  tags: string;
  date: number;
  hasAttachments?: boolean;
  attachmentNames?: string | null;
  rawBody?: string;
  threadId?: string;
  folderId?: string;
}

function addEmail(db: Database.Database, seed: EmailSeed): void {
  const threadId = seed.threadId ?? `t-${seed.id}`;
  db.prepare(
    `INSERT OR IGNORE INTO threads (id, subject, first_message_id, last_message_id, last_message_date)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(threadId, seed.subject ?? '', `<${seed.id}>`, `<${seed.id}>`, seed.date);

  db.prepare(
    // The length columns are populated here for the same reason every
    // production writer populates them: on a fresh (fully-migrated) database
    // they are the source the size filter reads, so a seeded row without them
    // is not a valid row and would prove nothing about the filter.
    `INSERT INTO emails (id, message_id, thread_id, folder_id, tags, subject, from_address, from_name,
                         to_address, cc_address, date, clean_body, raw_body,
                         clean_body_len, raw_body_len, content_type, content_hash,
                         has_attachments, attachment_names)
     VALUES (@id, @messageId, @threadId, @folderId, @tags, @subject, @fromAddress, @fromName,
             @toAddress, @ccAddress, @date, @cleanBody, @rawBody,
             LENGTH(TRIM(@cleanBody)), LENGTH(TRIM(@rawBody)), 'text', @contentHash,
             @hasAttachments, @attachmentNames)`,
  ).run({
    id: seed.id,
    messageId: `<${seed.id}@test>`,
    threadId,
    folderId: seed.folderId ?? 'f-inbox',
    tags: seed.tags,
    subject: seed.subject ?? null,
    fromAddress: seed.from ?? 'someone@example.test',
    fromName: seed.fromName ?? null,
    toAddress: seed.to ?? null,
    ccAddress: seed.cc ?? null,
    date: seed.date,
    cleanBody: seed.body ?? '',
    rawBody: seed.rawBody ?? 'x'.repeat(10),
    contentHash: `hash-${seed.id}`,
    hasAttachments: seed.hasAttachments ? 1 : 0,
    attachmentNames: seed.attachmentNames ?? null,
  });
}

/** Removes the FTS index and its sync triggers, as a corrupt/partly-migrated DB would. */
function breakFtsIndex(db: Database.Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS emails_fts_insert;
    DROP TRIGGER IF EXISTS emails_fts_update;
    DROP TRIGGER IF EXISTS emails_fts_delete;
    DROP TABLE IF EXISTS emails_fts;
  `);
}

const tableExists = (db: Database.Database, name: string): boolean =>
  !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name);

describe('SearchRepository', () => {
  let db: Database.Database;
  let repo: SearchRepository;

  it.each([false, true])('can return headers without hydrating bodies while preserving search matches (collapsed=%s)', collapseThreads => {
    const headers = new SearchRepository(() => db, row => row as unknown as EmailRecord);
    for (const query of ['', 'invoice']) {
      const options: SearchQuery = { query, scope: 'mailbox', headersOnly: true, collapseThreads, limit: 10 };
      const rows = headers.search(options) as unknown as Array<{ id: string; raw_body: string; clean_body: string; has_body: number }>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(row => row.raw_body === '' && row.clean_body === '' && row.has_body === 1)).toBe(true);
      expect(rows.map(row => row.id).sort()).toEqual(repo.search({ ...options, headersOnly: false }).map(row => row.id).sort());
    }
    breakFtsIndex(db);
    const fallback = headers.search({ query: 'invoice', scope: 'mailbox', headersOnly: true, collapseThreads }) as unknown as Array<{ raw_body: string; clean_body: string }>;
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback.every(row => row.raw_body === '' && row.clean_body === '')).toBe(true);
  });

  beforeEach(() => {
    db = newMigratedDb();
    repo = new SearchRepository(() => db, rowToRecord);

    db.exec(`
      INSERT INTO folders (id, name, path) VALUES
        ('f-inbox','INBOX','INBOX'),
        ('f-trash','Trash','Trash'),
        ('f-arch','Archive','Archive');
      -- 'finance' and friends are seeded by the real schema; add a DISABLED
      -- category too, because noCategory must still treat it as "labelled".
      INSERT OR IGNORE INTO ai_category_definitions (slug, name, prompt, is_enabled) VALUES
        ('travel','Travel','p',0);
    `);

    // e1 attachment + read + category | e2 unread | e3 starred+read+big
    // e4 lives in Trash (excluded by default) | e5 in Archive | e6 punctuation-only token
    addEmail(db, {
      id: 'e1', subject: 'Quarterly invoice from Acme', from: 'billing@acme.test', fromName: 'Acme Billing',
      to: 'me@my.test', cc: 'boss@my.test', body: 'Please find the invoice attached for Q3',
      tags: '|INBOX|read|finance|', date: 1000, hasAttachments: true, attachmentNames: 'invoice-q3.pdf',
      rawBody: 'x'.repeat(400),
    });
    addEmail(db, {
      id: 'e2', subject: 'Team lunch on Friday', from: 'sam@corp.test', fromName: 'Sam Jones',
      to: 'team@my.test', body: 'Lets grab lunch at noon', tags: '|INBOX|', date: 2000,
      rawBody: 'x'.repeat(80),
    });
    addEmail(db, {
      id: 'e3', subject: 'Receipt for your payment', from: 'noreply@shop.test', fromName: 'Shop Bot',
      to: 'me@my.test', body: 'Thanks for your payment', tags: '|INBOX|read|starred|', date: 3000,
      rawBody: 'x'.repeat(5000),
    });
    addEmail(db, {
      id: 'e4', subject: 'Old invoice', from: 'billing@acme.test', body: 'invoice from last year',
      tags: '|Trash|', date: 4000, folderId: 'f-trash',
    });
    addEmail(db, {
      id: 'e5', subject: 'Invoice reminder', from: 'ap@vendor.test', body: 'gentle reminder about the invoice',
      tags: '|Archive|', date: 5000, folderId: 'f-arch',
    });
    addEmail(db, {
      id: 'e6', subject: 'Build ###42 failed', from: 'ci@corp.test', body: 'pipeline broke',
      tags: '|INBOX|', date: 6000,
    });
  });

  afterEach(() => {
    db.close();
  });

  // ── no-text (pure filter) searches ─────────────────────────────────────────
  describe('empty query', () => {
    it('returns every non-special-folder mail, newest first, and never touches Trash', () => {
      // The default scope hides Trash/Spam/Drafts/Sent — a trashed message
      // showing up in normal search results reads as "deleted mail came back".
      expect(ids(repo.search({ query: '' }))).toEqual(['e6', 'e5', 'e3', 'e2', 'e1']);
      expect(ids(repo.search({ query: '   ' }))).toEqual(['e6', 'e5', 'e3', 'e2', 'e1']);
    });

    it('scope: "all" keeps the same special-folder exclusions', () => {
      expect(ids(repo.search({ query: '', scope: 'all' }))).toEqual(['e6', 'e5', 'e3', 'e2', 'e1']);
    });

    it('hydrates shared thread metadata alongside the row', () => {
      const [newest] = repo.search({ query: '', limit: 1 });
      expect(newest.threadMessageCount).toBe(1);
    });
  });

  // ── one filter at a time ───────────────────────────────────────────────────
  describe('individual filters', () => {
    it('from matches EITHER the address or the display name', () => {
      expect(ids(repo.search({ query: '', from: 'acme' }))).toEqual(['e1']);       // address
      expect(ids(repo.search({ query: '', from: 'Sam Jones' }))).toEqual(['e2']);  // display name
      expect(repo.search({ query: '', from: 'nobody@nowhere.test' })).toEqual([]);
    });

    it('to matches only the To header, not From or Cc', () => {
      expect(ids(repo.search({ query: '', to: 'team@my.test' }))).toEqual(['e2']);
      expect(repo.search({ query: '', to: 'boss@my.test' })).toEqual([]);   // boss is only in Cc
      expect(repo.search({ query: '', to: 'billing@acme.test' })).toEqual([]);
    });

    it('cc matches only the Cc header', () => {
      expect(ids(repo.search({ query: '', cc: 'boss' }))).toEqual(['e1']);
      expect(repo.search({ query: '', cc: 'team@my.test' })).toEqual([]);
    });

    it('subject matches the subject only, not the body', () => {
      expect(ids(repo.search({ query: '', subject: 'invoice' }))).toEqual(['e5', 'e1']);
      // e2's body says "lunch at noon"; the SUBJECT filter must not see bodies.
      expect(ids(repo.search({ query: '', subject: 'noon' }))).toEqual([]);
    });

    it('hasAttachments splits both ways and false is NOT treated as "unset"', () => {
      expect(ids(repo.search({ query: '', hasAttachments: true }))).toEqual(['e1']);
      expect(ids(repo.search({ query: '', hasAttachments: false }))).toEqual(['e6', 'e5', 'e3', 'e2']);
    });

    it('isUnread splits unread from read (the tag is |read|, absence = unread)', () => {
      expect(ids(repo.search({ query: '', isUnread: true }))).toEqual(['e6', 'e5', 'e2']);
      expect(ids(repo.search({ query: '', isUnread: false }))).toEqual(['e3', 'e1']);
    });

    it('isFlagged splits starred from unstarred', () => {
      expect(ids(repo.search({ query: '', isFlagged: true }))).toEqual(['e3']);
      expect(ids(repo.search({ query: '', isFlagged: false }))).toEqual(['e6', 'e5', 'e2', 'e1']);
    });

    it('dateFrom/dateTo are INCLUSIVE bounds, and combine into a window', () => {
      expect(ids(repo.search({ query: '', dateFrom: 3000 }))).toEqual(['e6', 'e5', 'e3']);
      expect(ids(repo.search({ query: '', dateTo: 2000 }))).toEqual(['e2', 'e1']);
      expect(ids(repo.search({ query: '', dateFrom: 2000, dateTo: 3000 }))).toEqual(['e3', 'e2']);
      expect(repo.search({ query: '', dateFrom: 7000 })).toEqual([]);
    });

    it('sizeMin/sizeMax filter on raw_body length', () => {
      expect(ids(repo.search({ query: '', sizeMin: 5000 }))).toEqual(['e3']);
      expect(ids(repo.search({ query: '', sizeMax: 100 }))).toEqual(['e6', 'e5', 'e2']);
      expect(ids(repo.search({ query: '', sizeMin: 80, sizeMax: 400 }))).toEqual(['e2', 'e1']);
    });

    // Breaks: "larger:1m" does not find a mail with a 2.7 MB file and a short text,
    // and "smaller:1m" lists it, because only the text was weighed.
    it.each(['1', '0'])('sizeMin/sizeMax weigh the attachments with the text (lengths stored: %s)', (ready) => {
      const file = (id: string, sizes: string | null, date: number) => {
        addEmail(db, { id, tags: '|INBOX|', date, hasAttachments: true });
        db.prepare('UPDATE emails SET attachment_sizes = ? WHERE id = ?').run(sizes, id);
      };
      file('big', '[2700000]', 9100);
      file('two', '[600000, 600000]', 9200);
      file('small', '[1000]', 9300);
      // Its files are not weighed yet: found by its text, not left out of the search.
      file('unknown', null, 9400);
      // Text no list was ever written in: the search still answers.
      file('damaged', 'no list', 9500);
      file('odd', '["x", null, -5, 2000000]', 9600);
      db.prepare("UPDATE email_body_metrics_state SET value = ? WHERE key = 'lengths_backfilled'").run(ready);
      const mb = 1024 * 1024;
      expect(ids(repo.search({ query: '', sizeMin: mb }))).toEqual(['odd', 'two', 'big']);
      expect(repo.count({ query: '', sizeMin: mb })).toBe(3);
      const smaller = ids(repo.search({ query: '', sizeMax: mb }));
      expect(smaller).toEqual(expect.arrayContaining(['small', 'unknown', 'damaged', 'e1']));
      expect(smaller.filter(id => ['big', 'two', 'odd'].includes(id))).toEqual([]);
    });

    // The size filter reads the stored `raw_body_len` on a migrated DB and falls
    // back to `length(raw_body)` while the backfill is still running. Both forms
    // must select the same rows — otherwise a size-filtered search quietly
    // returns different mail depending on how far a background job has got.
    it('sizeMin/sizeMax agree whether or not the length columns are populated', () => {
      const withColumns = {
        min: ids(repo.search({ query: '', sizeMin: 5000 })),
        max: ids(repo.search({ query: '', sizeMax: 100 })),
        both: ids(repo.search({ query: '', sizeMin: 80, sizeMax: 400 })),
      };
      // Pretend this DB predates migration v72: no lengths, flag off.
      db.exec('UPDATE emails SET clean_body_len = NULL, raw_body_len = NULL');
      db.prepare("UPDATE email_body_metrics_state SET value = '0' WHERE key = 'lengths_backfilled'").run();
      expect(ids(repo.search({ query: '', sizeMin: 5000 }))).toEqual(withColumns.min);
      expect(ids(repo.search({ query: '', sizeMax: 100 }))).toEqual(withColumns.max);
      expect(ids(repo.search({ query: '', sizeMin: 80, sizeMax: 400 }))).toEqual(withColumns.both);
    });

    // A one-character query is prefix-matched no longer: `a*` matches nearly the
    // whole FTS vocabulary, so at 100k emails the first keystroke in the search
    // box hands back the entire mailbox as candidates, sorts it, then reads a
    // page of bodies off it — the one search shape whose cost scales with
    // mailbox size instead of with the number of matches.
    it('does not prefix-match a single character, but still does from two', () => {
      expect(ids(repo.search({ query: 'q' }))).toEqual([]);
      expect(ids(repo.search({ query: 'qu' }))).toEqual(['e1']); // "Quarterly"
      expect(ids(repo.search({ query: 'quarterly' }))).toEqual(['e1']);
    });

    it('aiCategory scopes to a category tag; noCategory returns only UNLABELLED mail', () => {
      expect(ids(repo.search({ query: '', aiCategory: 'finance' }))).toEqual(['e1']);
      // noCategory excludes every DEFINED slug — including the disabled one,
      // because a disabled-but-tagged category still renders a badge.
      expect(ids(repo.search({ query: '', noCategory: true }))).toEqual(['e6', 'e5', 'e3', 'e2']);
      db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run('|INBOX|travel|', 'e2');
      expect(ids(repo.search({ query: '', noCategory: true }))).toEqual(['e6', 'e5', 'e3']);
    });

    it('threadIds scopes results to specific conversations', () => {
      expect(ids(repo.search({ query: '', threadIds: ['t-e3', 't-e2'] }))).toEqual(['e3', 'e2']);
      expect(repo.search({ query: '', threadIds: ['no-such-thread'] })).toEqual([]);
      // An empty array must not be read as "no thread matches" (that would blank
      // the results whenever the caller passes [] for "unscoped").
      expect(ids(repo.search({ query: '', threadIds: [] }))).toEqual(['e6', 'e5', 'e3', 'e2', 'e1']);
    });
  });

  // ── tag: (extension / arbitrary tags) ──────────────────────────────────────
  //
  // Extensions write tags straight into `emails.tags` — `vip` from vip-scoring,
  // `receipt`/`subscription` from the receipts tracker — and those never become
  // a folder, an AI category or an IMAP flag. Before this filter existed they
  // were written on every matching mail and reachable from nowhere: the app
  // stored the answer and had no question that returned it.
  describe('tags filter', () => {
    beforeEach(() => {
      addEmail(db, {
        id: 't1', subject: 'Contract renewal', from: 'ceo@partner.test',
        body: 'please sign', tags: '|INBOX|read|vip|', date: 8000,
      });
      addEmail(db, {
        id: 't2', subject: 'Netflix payment', from: 'billing@netflix.test',
        body: 'your subscription renewed', tags: '|INBOX|receipt|subscription|', date: 9000,
      });
      addEmail(db, {
        id: 't3', subject: 'Coffee order', from: 'orders@tokai.test',
        body: 'thanks for your order', tags: '|INBOX|receipt|', date: 10000,
      });
    });

    it('returns exactly the mail carrying that tag', () => {
      expect(ids(repo.search({ query: '', tags: ['vip'] }))).toEqual(['t1']);
      expect(ids(repo.search({ query: '', tags: ['receipt'] }))).toEqual(['t3', 't2']);
      expect(repo.search({ query: '', tags: ['no-such-tag'] })).toEqual([]);
    });

    // `|vip|` must match a whole segment. A substring match would make
    // `tag:vip` return every `vip-lead`/`advisory` mail, which reads as the
    // filter being ignored.
    it('matches whole tag segments, never a substring of one', () => {
      addEmail(db, { id: 't4', subject: 'Near miss', tags: '|INBOX|vip-lead|', date: 11000 });
      addEmail(db, { id: 't5', subject: 'Other near miss', tags: '|INBOX|advip|', date: 12000 });
      expect(ids(repo.search({ query: '', tags: ['vip'] }))).toEqual(['t1']);
      expect(ids(repo.search({ query: '', tags: ['vip-lead'] }))).toEqual(['t4']);
    });

    // Two tags NARROW. ORing them would show a mail that carries neither the
    // reader asked for as if it matched both.
    it('ANDs multiple tags', () => {
      expect(ids(repo.search({ query: '', tags: ['receipt', 'subscription'] }))).toEqual(['t2']);
      expect(repo.search({ query: '', tags: ['receipt', 'vip'] })).toEqual([]);
    });

    // Breaks: `label:` with a name two labels share finds one of them, or nothing.
    it('takes a group as one filter: any of its tags, and each group narrows', () => {
      expect(ids(repo.search({ query: '', tagGroups: [['receipt', 'vip']] })).sort()).toEqual(['t1', 't2', 't3']);
      expect(ids(repo.search({ query: '', tagGroups: [['RECEIPT', 'vip']], tags: ['subscription'] }))).toEqual(['t2']);
      expect(repo.search({ query: '', tagGroups: [['receipt'], ['vip']] })).toEqual([]);
      expect(repo.count({ query: '', tagGroups: [['receipt', 'vip']] })).toBe(3);
    });

    // Extensions and AI categories write lowercase names, but a reader types
    // `tag:VIP`. `instr` is case-sensitive, so without the lowered probe the
    // capitalised spelling silently returns nothing.
    it('finds a lowercase-stored tag however the reader capitalised it', () => {
      expect(ids(repo.search({ query: '', tags: ['VIP'] }))).toEqual(['t1']);
      expect(ids(repo.search({ query: '', tags: ['Receipt'] }))).toEqual(['t3', 't2']);
    });

    // ...and the other direction: a Gmail label carried into tags keeps its own
    // case, so the as-typed probe has to stay.
    it('finds a mixed-case stored tag when typed with its own case', () => {
      addEmail(db, { id: 't6', subject: 'Client mail', tags: '|INBOX|Work/Clients|', date: 13000 });
      expect(ids(repo.search({ query: '', tags: ['Work/Clients'] }))).toEqual(['t6']);
    });

    // `|` is the storage delimiter and is replaced with `_` on write, so the
    // probe has to be sanitised the same way or it can never match the row.
    it('sanitises the searched name the same way it was stored', () => {
      addEmail(db, { id: 't7', subject: 'Odd label', tags: '|INBOX|a_b|', date: 14000 });
      expect(ids(repo.search({ query: '', tags: ['a|b'] }))).toEqual(['t7']);
    });

    // An empty array (or a blank entry) means "unscoped" — reading it as "no tag
    // matches" would blank the results for every caller that passes [].
    it('ignores an empty list and blank entries instead of matching nothing', () => {
      const unfiltered = ids(repo.search({ query: '' }));
      expect(ids(repo.search({ query: '', tags: [] }))).toEqual(unfiltered);
      expect(ids(repo.search({ query: '', tags: ['  ', ''] }))).toEqual(unfiltered);
    });

    it('ANDs with free text and with the other filters', () => {
      expect(ids(repo.search({ query: 'netflix', tags: ['receipt'] }))).toEqual(['t2']);
      expect(repo.search({ query: 'netflix', tags: ['vip'] })).toEqual([]);
      expect(ids(repo.search({ query: '', tags: ['receipt'], isUnread: true }))).toEqual(['t3', 't2']);
      expect(ids(repo.search({ query: '', tags: ['vip'], isUnread: true }))).toEqual([]);
      expect(ids(repo.search({ query: '', tags: ['receipt'], folderPath: 'INBOX' }))).toEqual(['t3', 't2']);
    });

    // The paginator reads count(); a total that ignored the tag filter would
    // render "1-2 of 8" over a two-row result.
    it('count() agrees with search() for tag filters', () => {
      for (const q of [
        { query: '', tags: ['vip'] },
        { query: '', tags: ['receipt'] },
        { query: '', tags: ['receipt', 'subscription'] },
        { query: 'netflix', tags: ['receipt'] },
        { query: '', tags: ['VIP'] },
        { query: '', tags: [] },
      ] as SearchQuery[]) {
        expect(repo.count(q)).toBe(repo.search(q).length);
      }
    });

    // A tag search never needs FTS, but it must keep working when the index is
    // gone — that is exactly when the reader is most likely to be hunting.
    it('still filters when the FTS index is missing', () => {
      breakFtsIndex(db);
      expect(ids(repo.search({ query: '', tags: ['receipt'] }))).toEqual(['t3', 't2']);
      expect(ids(repo.search({ query: 'netflix', tags: ['receipt'] }))).toEqual(['t2']);
      expect(repo.count({ query: '', tags: ['vip'] })).toBe(1);
    });

    // The value reaches SQL as a bound parameter, never as text.
    it('treats an injection payload in a tag name as a literal value', () => {
      expect(repo.search({ query: '', tags: ["vip') OR 1=1 --"] })).toEqual([]);
      expect(tableExists(db, 'emails')).toBe(true);
    });
  });

  describe('folder scoping', () => {
    it('folderPath scopes to that folder and STOPS excluding it when it is a special folder', () => {
      expect(ids(repo.search({ query: '', folderPath: 'INBOX' }))).toEqual(['e6', 'e3', 'e2', 'e1']);
      // Searching inside Trash must actually show trashed mail.
      expect(ids(repo.search({ query: '', folderPath: 'Trash' }))).toEqual(['e4']);
    });

    it('matches folder tags on whole segments, never a partial path', () => {
      addEmail(db, { id: 'e7', subject: 'Nested', tags: '|INBOX/Archive|', date: 7000, folderId: 'f-inbox' });
      // '|INBOX|' must not match '|INBOX/Archive|' — otherwise every subfolder's
      // mail leaks into the parent's search results.
      expect(ids(repo.search({ query: '', folderPath: 'INBOX' }))).toEqual(['e6', 'e3', 'e2', 'e1']);
      expect(ids(repo.search({ query: '', folderPath: 'INBOX/Archive' }))).toEqual(['e7']);
    });

    it('legacy folderIds resolve to paths, skip unknown ids, and skip the special-folder exclusion', () => {
      expect(ids(repo.search({ query: '', folderIds: ['f-arch'] }))).toEqual(['e5']);
      expect(ids(repo.search({ query: '', folderIds: ['f-arch', 'not-a-folder'] }))).toEqual(['e5']);
      // Without folderPath/scope the exclusion is skipped, so a Trash folderId
      // does return trashed mail.
      expect(ids(repo.search({ query: '', folderIds: ['f-trash'] }))).toEqual(['e4']);
      // ...but an explicit scope: 'all' re-applies the exclusion, so Trash empties.
      expect(repo.search({ query: '', folderIds: ['f-trash'], scope: 'all' })).toEqual([]);
    });
  });

  describe('read-only assistant mailbox scope', () => {
    const allowed = ['mailbox-archive', 'mailbox-inbox', 'mailbox-role-sent', 'mailbox-sent'];

    beforeEach(() => {
      const insertFolder = db.prepare('INSERT INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)');
      insertFolder.run('f-sent', 'Sent', 'Sent', '\\Sent');
      insertFolder.run('f-role-sent', 'Outbound correspondence', 'Correspondence/Outgoing2026', '\\Sent');
      insertFolder.run('f-role-drafts', 'Pending review', 'Projects/ReviewHolding', '\\Drafts');
      insertFolder.run('f-role-trash', 'Retired records', 'Retired/DeletedRecords', '\\Trash');
      insertFolder.run('f-role-junk', 'Quarantined', 'Quarantine/Filtered', '\\Junk');

      const seed = (id: string, folderId: string, tags: string, date: number) => addEmail(db, {
        id, folderId, tags, date, subject: 'Mailboxproof TCS quotation', body: 'Mailboxproof TCS cloud proposal',
        from: 'sales@sarv.example', to: 'procurement@tcs.example', hasAttachments: true, attachmentNames: 'TCS-quotation.pdf',
      });
      seed('mailbox-sent', 'f-sent', '|Sent|read|', 7001);
      seed('mailbox-archive', 'f-arch', '|Archive|read|', 7002);
      seed('mailbox-role-sent', 'f-role-sent', '|Correspondence/Outgoing2026|read|', 7003);
      seed('mailbox-inbox', 'f-inbox', '|INBOX|read|', 7004);
      // Provider roles must still exclude these when the path/tag is unknown or missing.
      seed('mailbox-role-drafts', 'f-role-drafts', '|read|', 7005);
      seed('mailbox-role-trash', 'f-role-trash', '|read|', 7006);
      seed('mailbox-role-junk', 'f-role-junk', '|read|', 7007);
      // Unsent/deleted status can exist independently of the folder role or path.
      seed('mailbox-draft-flag', 'f-inbox', '|INBOX|draft|', 7008);
      seed('mailbox-deleted-flag', 'f-arch', '|Archive|deleted|', 7009);
      seed('mailbox-outbox-flag', 'f-inbox', '|INBOX|outbox|', 7010);
      seed('mailbox-queued-flag', 'f-inbox', '|INBOX|queued|', 7011);
      seed('mailbox-standard-trash', 'f-trash', '|Trash|', 7012);
    });

    it('includes Sent and Archive while preserving ordinary all-search exclusions', () => {
      expect(sortedIds(repo.search({ query: 'Mailboxproof', scope: 'mailbox' }))).toEqual(allowed);
      const ordinary = sortedIds(repo.search({ query: 'Mailboxproof', scope: 'all' }));
      expect(ordinary).not.toContain('mailbox-sent');
      expect(ordinary).not.toContain('mailbox-standard-trash');
      expect(ordinary).toContain('mailbox-archive');
      // Changed deliberately: scope 'all' is "All mail except Sent" beside the
      // search box, which must hold whatever the server calls its Sent folder.
      expect(ordinary).not.toContain('mailbox-role-sent');
      // It stays tag-based: a row without its folder's tag is still found.
      expect(ordinary).toContain('mailbox-role-drafts');
    });

    // Breaks: on a server with INBOX.Sent, INBOX.Trash or INBOX.Junk a search of
    // all mail brings back what was sent and deleted, under a label that says it
    // does not; or the user's own folders are left out with them.
    it.each([
      ['named by the server only', [['\\Sent', 'INBOX.Sent'], ['\\Trash', 'INBOX.Papierkorb'], ['\\Junk', 'INBOX.Junk'], ['\\Drafts', 'INBOX.Entwurf']], []],
      // This account's server names its Drafts folder, so a guess by the name of
      // a second one hides nothing where nobody asked for "all mail".
      ['known by their names only', [[null, 'INBOX.Sent', 'Sent'], [null, 'INBOX.Trash', 'Trash'], [null, 'INBOX.Junk', 'Junk'], [null, 'Mail/Drafts', 'Drafts']], ['role-3']],
    ] as Array<[string, Array<[string | null, string, string?]>, string[]]>)('leaves out Sent, Trash, Spam and Drafts %s', (_how, folders, unclear) => {
      const insertFolder = db.prepare('INSERT INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)');
      const seed = (id: string, path: string) => addEmail(db, { id, folderId: `f-${id}`, tags: `|${path}|`, date: 8000, subject: 'Roleproof' });
      folders.forEach(([specialUse, path, name], index) => {
        insertFolder.run(`f-role-${index}`, name ?? path, path, specialUse);
        seed(`role-${index}`, path);
      });
      for (const [id, path] of [['own-a', 'INBOX.Presentations'], ['own-b', 'sent-to-legal'], ['own-c', 'Trash talk']]) {
        insertFolder.run(`f-${id}`, path, path, null);
        seed(id, path);
      }
      const inView: SearchQuery = { query: 'Roleproof', scope: 'all' };
      expect(sortedIds(repo.search(inView))).toEqual(['own-a', 'own-b', 'own-c']);
      expect(repo.count(inView)).toBe(3);
      // "All mail" has Sent as well, and nothing else more.
      expect(sortedIds(repo.search({ query: 'Roleproof', scope: 'mailbox' }))).toEqual(['own-a', 'own-b', 'own-c', 'role-0']);
      // Changed deliberately: a caller that names no scope (the provider's own
      // Starred folder) goes by the folders' roles too, not by a fixed list of
      // names, or a star on deleted mail showed it again wherever the server's
      // Trash is called something else.
      expect(sortedIds(repo.search({ query: 'Roleproof' }))).toEqual(['own-a', 'own-b', 'own-c', ...unclear]);
    });

    it('uses provider Drafts, Trash and Junk roles even without matching path tags', () => {
      for (const folderId of ['f-role-drafts', 'f-role-trash', 'f-role-junk']) {
        expect(repo.search({ query: 'Mailboxproof', scope: 'mailbox', threadIds: [`t-mailbox-${folderId.slice(2)}`] })).toEqual([]);
      }
      const matched = ids(repo.search({ query: 'Mailboxproof', scope: 'mailbox' }));
      expect(matched).not.toContain('mailbox-role-drafts');
      expect(matched).not.toContain('mailbox-role-trash');
      expect(matched).not.toContain('mailbox-role-junk');
      expect(matched).toContain('mailbox-role-sent');
    });

    it('excludes draft, deleted, outbox and queued flags independently of folder tags', () => {
      const matched = ids(repo.search({ query: '', subject: 'Mailboxproof', scope: 'mailbox' }));
      expect(matched.sort()).toEqual(allowed);
      for (const flag of ['draft', 'deleted', 'outbox', 'queued']) {
        expect(matched).not.toContain(`mailbox-${flag}-flag`);
      }
    });

    it('keeps explicit Sent-folder, participant and attachment filters within mailbox scope', () => {
      const query: SearchQuery = {
        query: 'Mailboxproof', scope: 'mailbox', folderPath: 'Sent', to: 'procurement@tcs.example', hasAttachments: true,
      };
      expect(ids(repo.search(query))).toEqual(['mailbox-sent']);
      expect(repo.count(query)).toBe(1);
      expect(repo.search({ ...query, to: 'someone-else@tcs.example' })).toEqual([]);
      expect(repo.search({ ...query, folderPath: 'Projects/ReviewHolding' })).toEqual([]);
    });

    it('search and count agree for text, filters, pagination and thread collapse', () => {
      for (const query of [
        { query: 'Mailboxproof', scope: 'mailbox' },
        { query: '', scope: 'mailbox', subject: 'Mailboxproof' },
        { query: 'Mailboxproof', scope: 'mailbox', collapseThreads: true },
      ] satisfies SearchQuery[]) {
        expect(sortedIds(repo.search(query))).toEqual(allowed);
        expect(repo.count(query)).toBe(allowed.length);
        expect(repo.search({ ...query, limit: 2, offset: 1 })).toHaveLength(2);
        expect(repo.count({ ...query, limit: 2, offset: 1 })).toBe(allowed.length);
      }
    });

    it('preserves the same mailbox scope and counts when the real FTS table is unavailable', () => {
      const query: SearchQuery = { query: 'Mailboxproof', scope: 'mailbox' };
      const expected = sortedIds(repo.search(query));
      breakFtsIndex(db);
      expect(sortedIds(repo.search(query))).toEqual(expected);
      expect(repo.count(query)).toBe(expected.length);
      expect(sortedIds(repo.search({ ...query, collapseThreads: true }))).toEqual(expected);
      expect(repo.count({ ...query, collapseThreads: true })).toBe(expected.length);
      expect(ids(repo.search({ ...query, folderPath: 'Sent' }))).toEqual(['mailbox-sent']);
      expect(repo.count({ ...query, folderPath: 'Sent' })).toBe(1);
      expect(repo.search({ ...query, folderPath: 'Quarantine/Filtered' })).toEqual([]);
    });
  });

  // ── combined filters ───────────────────────────────────────────────────────
  describe('combined filters', () => {
    it('ANDs every filter — a row matching only one of them is excluded', () => {
      // OR-ing these would show unrelated mail as if it matched the query.
      expect(repo.search({ query: '', from: 'acme', subject: 'lunch' })).toEqual([]);
      expect(repo.search({ query: '', from: 'acme', hasAttachments: false })).toEqual([]);
      expect(repo.search({ query: '', from: 'acme', isFlagged: true })).toEqual([]);
      expect(ids(repo.search({ query: '', from: 'acme', hasAttachments: true, isUnread: false, subject: 'invoice' })))
        .toEqual(['e1']);
    });

    it('ANDs a text query with structured filters', () => {
      expect(ids(repo.search({ query: 'invoice' }))).toEqual(['e5', 'e1']);
      expect(ids(repo.search({ query: 'invoice', folderPath: 'INBOX' }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'invoice', hasAttachments: true }))).toEqual(['e1']);
      expect(repo.search({ query: 'invoice', isFlagged: true })).toEqual([]);
      expect(ids(repo.search({ query: 'invoice', dateFrom: 4500 }))).toEqual(['e5']);
    });
  });

  // ── FTS5 text matching ─────────────────────────────────────────────────────
  describe('FTS5 text query', () => {
    it('matches subject and body, and PREFIX-matches partial words', () => {
      expect(sortedIds(repo.search({ query: 'invoice' }))).toEqual(['e1', 'e5']);
      expect(sortedIds(repo.search({ query: 'invo' }))).toEqual(['e1', 'e5']);   // term* prefix match
      expect(sortedIds(repo.search({ query: 'pipeline' }))).toEqual(['e6']);     // body only
    });

    it('indexes sender, recipients and ATTACHMENT NAMES, not just subject/body', () => {
      expect(ids(repo.search({ query: 'acme' })).includes('e1')).toBe(true);
      expect(sortedIds(repo.search({ query: 'team' }))).toEqual(['e2']);      // to_address
      expect(sortedIds(repo.search({ query: 'boss' }))).toEqual(['e1']);      // cc_address
      expect(sortedIds(repo.search({ query: 'pdf' }))).toEqual(['e1']);       // attachment_names
    });

    it('requires ALL tokens (implicit AND) so multi-word queries narrow, never widen', () => {
      expect(sortedIds(repo.search({ query: 'invoice acme' }))).toEqual(['e1']);
      expect(repo.search({ query: 'invoice lunch' })).toEqual([]);
    });

    it('strips FTS operator keywords — a typed OR/NOT/NEAR is dropped, not honoured', () => {
      // Pinning real behaviour: "lunch OR invoice" becomes `lunch* invoice*`,
      // i.e. AND — so it returns nothing rather than the union. Users get no
      // boolean syntax, but the query can never blow up the FTS parser either.
      expect(repo.search({ query: 'lunch OR invoice' })).toEqual([]);
      expect(sortedIds(repo.search({ query: 'invoice NEAR acme' }))).toEqual(['e1']);
      expect(sortedIds(repo.search({ query: 'NOT invoice' }))).toEqual(['e1', 'e5']);
    });

    it('treats FTS syntax characters as plain separators instead of crashing the query', () => {
      // These all reach FTS as bare tokens; before escaping, an unbalanced quote
      // or a bare `*`/`(` threw and the search box returned nothing.
      expect(sortedIds(repo.search({ query: '"invoice"' }))).toEqual(['e1', 'e5']);
      expect(sortedIds(repo.search({ query: 'invoice(' }))).toEqual(['e1', 'e5']);
      expect(sortedIds(repo.search({ query: 'invoice^~*' }))).toEqual(['e1', 'e5']);
      expect(sortedIds(repo.search({ query: 'billing@acme.test' }))).toEqual(['e1']);
    });

    it('honours limit and offset over the ranked result set', () => {
      expect(ids(repo.search({ query: 'invoice', limit: 1 }))).toEqual(['e5']);          // newest first
      expect(ids(repo.search({ query: 'invoice', limit: 1, offset: 1 }))).toEqual(['e1']);
      expect(repo.search({ query: 'invoice', limit: 1, offset: 5 })).toEqual([]);
      expect(ids(repo.search({ query: '', limit: 2, offset: 1 }))).toEqual(['e5', 'e3']);
    });
  });

  // ── a mail that is a table ─────────────────────────────────────────────────
  describe('a word in a table', () => {
    // Breaks: an order mail without space between its tags is stored as "ItemPriceLamp12",
    // and searching for what was ordered says there is no such mail.
    it('is found in any row, and so is an amount', () => {
      const order = '<table><tr><th>Article</th><th>Amount</th></tr><tr><td>Lantern &amp; shade</td><td>1</td><td>7312.50</td></tr></table>';
      addEmail(db, { id: 'order', subject: 'Your order', body: htmlToPlainText(order), tags: '|INBOX|', date: 9100 });
      for (const query of ['lantern', 'amount', 'article', 'shade', '7312.50']) expect(ids(repo.search({ query }))).toEqual(['order']);
    });
  });

  // ── words of every script ──────────────────────────────────────────────────
  // The search box used to keep A-Z and 0-9 only: "Müller" was looked up as
  // "m* ller*" and found nothing, and a Hindi or Cyrillic name vanished from the
  // query altogether, so the mail was there and the app said it was not.
  describe('words in every script', () => {
    beforeEach(() => {
      addEmail(db, { id: 'de', subject: 'Angebot', from: 'k@example.test', fromName: 'Jürgen Müller', body: 'Prüfung der Straße', tags: '|INBOX|', date: 9001 });
      addEmail(db, { id: 'de2', subject: 'Muller invoice', body: 'plain ascii', tags: '|INBOX|', date: 9002 });
      addEmail(db, { id: 'hi', subject: 'बैठक की तैयारी', fromName: 'राजेश कुमार', body: 'कल सुबह बैठक है', tags: '|INBOX|', date: 9003 });
      addEmail(db, { id: 'ru', subject: 'Отчёт', fromName: 'Иван Петров', body: 'проект', tags: '|INBOX|', date: 9004 });
      addEmail(db, { id: 'ja', subject: '第3四半期会議のお知らせ', body: '予算会議の資料 budget', tags: '|INBOX|', date: 9005 });
      addEmail(db, { id: 'ko', subject: '프로젝트회의 안내', body: 'budget plan', tags: '|INBOX|', date: 9006 });
      addEmail(db, { id: 'plain', subject: 'budget plan', body: 'nothing else', tags: '|INBOX|', date: 9007 });
      addEmail(db, { id: 'nosubject', subject: null, body: 'budget only', tags: '|INBOX|', date: 9008 });
    });

    // Breaks: a name with an umlaut finds no mail, or only the spelling typed.
    it.each([
      ['Müller', ['de', 'de2']],
      ['Muller', ['de', 'de2']],
      ['müll', ['de', 'de2']],
      // The same name typed with a separate accent character (macOS file names).
      ['Mu\u0308ller', ['de', 'de2']],
      ['Straße', ['de']],
      ['иван отч', ['ru']],
    ])('finds the same mail with and without the accent: %s', (query, expected) => {
      for (const collapseThreads of [false, true]) {
        expect(sortedIds(repo.search({ query, collapseThreads }))).toEqual(expected);
        expect(repo.count({ query, collapseThreads })).toBe(expected.length);
      }
    });

    // Breaks: a Hindi word is split at its vowel signs into loose letters, so it
    // finds nothing, everything, or stops the search with a syntax error.
    it.each([
      ['बैठक', ['hi']],
      ['राजेश', ['hi']],
      ['राजेश बैठक', ['hi']],
      ['बैठ', ['hi']],
      ['राजेश invoice', []],
      ['कठबै', []],
    ])('keeps a Hindi word whole: %s', (query, expected) => {
      expect(ids(repo.search({ query }))).toEqual(expected);
      expect(repo.count({ query })).toBe(expected.length);
    });

    // Breaks: Chinese, Japanese and Korean words are found only at the start of
    // a run of text. They have no spaces, so they are matched as text.
    it.each([
      ['会議', ['ja']],
      ['회의', ['ko']],
      ['会議 予算', ['ja']],
      ['「会議」', ['ja']],
    ])('finds a word inside unspaced text: %s', (query, expected) => {
      for (const collapseThreads of [false, true]) {
        expect(ids(repo.search({ query, collapseThreads }))).toEqual(expected);
        expect(repo.count({ query, collapseThreads })).toBe(expected.length);
      }
    });

    // Breaks: the part of a mixed text the index cannot look up is dropped, and
    // the search shows mail that lacks the word the user typed.
    it('requires every word of a text that mixes scripts', () => {
      expect(ids(repo.search({ query: 'budget 会議' }))).toEqual(['ja']);
      expect(ids(repo.search({ query: 'budget 会議', collapseThreads: true }))).toEqual(['ja']);
      expect(repo.count({ query: 'budget 会議' })).toBe(1);
      expect(repo.search({ query: 'invoice 会議' })).toEqual([]);
      expect(ids(repo.search({ query: 'Müller Angebot 2024' }))).toEqual([]);
      expect(ids(repo.search({ query: 'Müller-Angebot' }))).toEqual(['de']);
    });

    // Breaks: "Doesn't have" ignores a word the index cannot look up, or hides
    // mail without a subject along with it.
    it('excludes words of every script', () => {
      expect(ids(repo.search({ query: 'budget', doesntHave: '会議' }))).toEqual(['nosubject', 'plain', 'ko']);
      expect(ids(repo.search({ query: 'budget', doesntHave: 'plan 회의' }))).toEqual(['nosubject', 'plain', 'ja']);
      expect(ids(repo.search({ query: 'muller', doesntHave: 'Prüfung' }))).toEqual(['de2']);
    });

    // Breaks: with the index missing, a word in another script finds nothing.
    it('finds them through the fallback too', () => {
      breakFtsIndex(db);
      expect(ids(repo.search({ query: 'राजेश बैठक' }))).toEqual(['hi']);
      expect(ids(repo.search({ query: 'plan budget', collapseThreads: true }))).toEqual(['plain', 'ko']);
      expect(repo.count({ query: 'plan budget', collapseThreads: true })).toBe(2);
    });

    // Breaks: a letter with an accent typed on its own is prefixed, and matches
    // nearly the whole mailbox.
    it('does not prefix one accented letter, and ignores symbols without letters', () => {
      expect(repo.search({ query: 'é' })).toEqual([]);
      expect(ids(repo.search({ query: 'budget ❤️' }))).toEqual(['nosubject', 'plain', 'ko', 'ja']);
      // Dropping "or" out of the middle of a word would look for another word.
      expect(repo.search({ query: 'öor' })).toEqual([]);
    });
  });

  // Breaks: a failed index search writes the text the user typed into app.log
  // (FTS5 quotes it in its message), and app.log goes into bug reports.
  it('logs a failed search without its words', () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      for (const run of [
        () => repo.search({ query: 'sentinelword' }),
        () => repo.search({ query: 'sentinelword', collapseThreads: true }),
        () => repo.count({ query: 'sentinelword' }),
      ]) {
        const prepare = db.prepare.bind(db);
        const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
          if (sql.includes('emails_fts MATCH')) throw new Error('fts5: syntax error near "sentinelword"');
          return prepare(sql);
        }) as typeof db.prepare);
        run();
        spy.mockRestore();
      }
      expect(logs.lines.filter((line) => line.includes('falling back to LIKE'))).toHaveLength(3);
      expect(logs.containing('sentinelword')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  describe('doesntHave (exclusion terms)', () => {
    it('removes matches that also contain the excluded term', () => {
      expect(ids(repo.search({ query: 'invoice', doesntHave: 'acme' }))).toEqual(['e5']);
      expect(repo.search({ query: 'invoice', doesntHave: 'invoice' })).toEqual([]);
    });

    it('is ignored when it escapes to nothing (so it cannot silently blank results)', () => {
      expect(sortedIds(repo.search({ query: 'invoice', doesntHave: '***' }))).toEqual(['e1', 'e5']);
    });

    it('applies to filter-only searches too', () => {
      expect(ids(repo.search({ query: '', doesntHave: 'invoice' }))).toEqual(['e6', 'e3', 'e2']);
    });
  });

  // ── ordering ───────────────────────────────────────────────────────────────
  describe('ordering', () => {
    it('defaults to newest-first for both text and filter-only searches', () => {
      expect(ids(repo.search({ query: 'invoice' }))).toEqual(['e5', 'e1']);
      expect(ids(repo.search({ query: 'invoice', sortBy: 'date' }))).toEqual(['e5', 'e1']);
      expect(ids(repo.search({ query: 'invoice', sortBy: 'date', sortOrder: 'asc' }))).toEqual(['e5', 'e1']);
    });

    it('sorts by whitelisted columns when asked (non-relevance path)', () => {
      // Binary (case-sensitive) collation: Build < Invoice < Quarterly < Receipt < Team.
      expect(ids(repo.search({ query: '', sortBy: 'subject', sortOrder: 'asc' })))
        .toEqual(['e6', 'e5', 'e1', 'e3', 'e2']);
      expect(ids(repo.search({ query: '', sortBy: 'date', sortOrder: 'asc' })))
        .toEqual(['e1', 'e2', 'e3', 'e5', 'e6']);
    });

    // `sortBy: 'from'` is a documented option on SearchQuery, but it camel-maps to
    // the column `from`, which is NOT a column (`from_address` is) — so it fell
    // off the whitelist and "sort by sender" silently sorted by date. It is now
    // resolved through an alias before the whitelist check.
    it('sorts by SENDER for sortBy: "from"', () => {
      const bySender = repo.search({ query: '', sortBy: 'from', sortOrder: 'asc' });
      const senders = bySender.map((e) => e.from);
      expect(senders).toEqual([...senders].sort());
      // …and not merely the date order it used to produce.
      expect(ids(bySender)).not.toEqual(['e1', 'e2', 'e3', 'e5', 'e6']);
    });

    it('falls back to date for a sort key that is neither a column nor an alias', () => {
      expect(ids(repo.search({ query: '', sortBy: 'nonsense; DROP TABLE emails--' as SearchQuery['sortBy'] })))
        .toEqual(['e6', 'e5', 'e3', 'e2', 'e1']);
      expect(tableExists(db, 'emails')).toBe(true);
    });

    it('relevance sort pulls starred > important > unread matches above older-but-equal matches', () => {
      // Identical text in every indexed column, so bm25 is equal and ONLY the
      // importance boost can reorder them. Dates ascend in the opposite
      // direction, proving recency is just the tie-breaker.
      const shared = {
        subject: 'Sync status', from: 'bot@corp.test', fromName: 'Bot', to: 'me@my.test',
        body: 'the widget sync report',
      };
      addEmail(db, { ...shared, id: 'r-star', tags: '|INBOX|read|starred|', date: 100 });
      addEmail(db, { ...shared, id: 'r-important', tags: '|INBOX|read|important|', date: 200 });
      addEmail(db, { ...shared, id: 'r-unread', tags: '|INBOX|', date: 300 });
      addEmail(db, { ...shared, id: 'r-plain', tags: '|INBOX|read|', date: 400 });

      expect(ids(repo.search({ query: 'widget', sortBy: 'relevance' })))
        .toEqual(['r-star', 'r-important', 'r-unread', 'r-plain']);
      // Same rows under the default sort come back in the reverse (date) order.
      expect(ids(repo.search({ query: 'widget' })))
        .toEqual(['r-plain', 'r-unread', 'r-important', 'r-star']);
    });

    it('PINS that the importance boost is an unconditional constant, so a starred WEAK match can outrank a strong one', () => {
      // The code comment claims subtracting the boost "never overrides a much
      // stronger keyword match" — measured, it can: the boost is a flat -4.0 on
      // the bm25 score, not a proportional nudge. Pinned so the ranking is a
      // deliberate choice rather than an accident nobody measured.
      addEmail(db, {
        id: 'strong', subject: 'widget widget widget', from: 'a@corp.test',
        body: 'widget widget widget widget', tags: '|INBOX|', date: 100,
      });
      addEmail(db, {
        id: 'weak-starred', subject: 'Notes', from: 'b@corp.test',
        body: `widget ${'filler '.repeat(200)}`, tags: '|INBOX|read|starred|', date: 900,
      });
      expect(ids(repo.search({ query: 'widget', sortBy: 'relevance' })))
        .toEqual(['weak-starred', 'strong']);
      // Without the boost, the strong keyword match is the more relevant row.
      db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run('|INBOX|read|', 'weak-starred');
      expect(ids(repo.search({ query: 'widget', sortBy: 'relevance' })))
        .toEqual(['strong', 'weak-starred']);
    });

    it('relevance sort on a filter-only search degrades to date order', () => {
      // No FTS query means no bm25 column to rank by; it must not throw.
      expect(ids(repo.search({ query: '', sortBy: 'relevance' }))).toEqual(['e6', 'e5', 'e3', 'e2', 'e1']);
    });
  });

  // ── injection / literal-text safety ────────────────────────────────────────
  describe('SQL injection and literal-text safety', () => {
    it("treats `');DROP TABLE emails;--` in the search box as ordinary text", () => {
      const hostile = "');DROP TABLE emails;--";
      expect(repo.search({ query: hostile })).toEqual([]);
      expect(repo.count({ query: hostile })).toBe(0);
      expect(tableExists(db, 'emails')).toBe(true);
      expect(tableExists(db, 'emails_fts')).toBe(true);
      expect(repo.search({ query: '' })).toHaveLength(5);   // the mailbox survived
    });

    it('treats injection payloads in every structured filter as literal values', () => {
      const hostile = "' OR 1=1 --";
      expect(repo.search({ query: '', from: hostile })).toEqual([]);
      expect(repo.search({ query: '', to: hostile })).toEqual([]);
      expect(repo.search({ query: '', cc: hostile })).toEqual([]);
      expect(repo.search({ query: '', subject: hostile })).toEqual([]);
      expect(repo.search({ query: '', aiCategory: "finance'; DELETE FROM emails; --" })).toEqual([]);
      expect(repo.search({ query: '', folderPath: "INBOX' OR '1'='1" })).toEqual([]);
      expect(repo.search({ query: '', threadIds: ["t-e1'); DROP TABLE emails; --"] })).toEqual([]);
      expect(repo.search({ query: '', doesntHave: "'; DROP TABLE emails; --" })).toHaveLength(5);
      expect(tableExists(db, 'emails')).toBe(true);
      expect(repo.search({ query: '' })).toHaveLength(5);
    });

    it('matches quotes, backslashes and semicolons in the FTS path as separators only', () => {
      addEmail(db, {
        id: 'lit', subject: `He said "hello" \\ goodbye; ok`, from: 'lit@corp.test',
        body: `path C:\\Users\\me and 'quoted'`, tags: '|INBOX|', date: 8000,
      });
      expect(ids(repo.search({ query: '"hello"' }))).toEqual(['lit']);
      expect(ids(repo.search({ query: `C:\\Users` }))).toEqual(['lit']);
      expect(ids(repo.search({ query: `'quoted'` }))).toEqual(['lit']);
      expect(tableExists(db, 'emails')).toBe(true);
    });

    // `%` and `_` typed into from/to/subject used to act as LIKE wildcards, so
    // `Dis%off` matched "Discount 50% off" even though that substring never
    // appears — the filter silently matched MORE than the user asked for. They
    // are now escaped and matched literally.
    it('treats %/_ typed into from/to/subject as LITERAL characters', () => {
      addEmail(db, {
        id: 'pct', subject: 'Discount 50% off', from: 'sale_s@shop.test',
        body: 'save now', tags: '|INBOX|', date: 9000,
      });
      expect(ids(repo.search({ query: '', subject: '50% off' }))).toEqual(['pct']);  // the literal % is there
      expect(repo.search({ query: '', subject: 'Dis%off' })).toEqual([]);            // no longer a wildcard
      expect(repo.search({ query: '', subject: 'Disc_unt' })).toEqual([]);           // _ is not "any char"
      expect(ids(repo.search({ query: '', from: 'sale_s' }))).toEqual(['pct']);      // literal _ still matches
      expect(repo.search({ query: '', from: 'salexs' })).toEqual([]);
    });

    it('keeps a %-containing FTS query literal (escaping strips the wildcard entirely)', () => {
      addEmail(db, {
        id: 'pct2', subject: 'Discount 50% off', from: 'sale@shop.test', body: 'save now',
        tags: '|INBOX|', date: 9500,
      });
      // In the FTS path `%` is stripped to whitespace, so `50%` searches for the
      // token "50" — never a wildcard match against unrelated mail.
      expect(ids(repo.search({ query: '50%' }))).toEqual(['pct2']);
      // A query of ONLY wildcards has no FTS tokens, so it drops into the LIKE
      // fallback — where it used to become `LIKE '%%%'` and return the WHOLE
      // mailbox, which reads as "results found" for a search that matched
      // nothing. The `%` is now literal, so it matches only text containing one.
      expect(sortedIds(repo.search({ query: '%' }))).toEqual(['pct2']);
    });
  });

  // ── LIKE fallback ──────────────────────────────────────────────────────────
  describe('LIKE fallback when the query escapes to nothing', () => {
    it('falls back so a punctuation-only query still finds a literal substring', () => {
      // '###42' has no FTS tokens at all; without the LIKE fallback the search
      // box would say "no results" for text plainly visible in the subject.
      expect(ids(repo.search({ query: '###42' }))).toEqual(['e6']);
      expect(repo.count({ query: '###42' })).toBe(1);
      // No alphanumerics at all: nothing survives escaping, so count() has to
      // fall back to counting LIKE rows rather than reporting 0.
      expect(ids(repo.search({ query: '###' }))).toEqual(['e6']);
      expect(repo.count({ query: '###' })).toBe(1);
      expect(repo.search({ query: '@@@' })).toEqual([]);
      expect(repo.count({ query: '@@@' })).toBe(0);
    });

    it('still applies structured filters, exclusions, ordering and paging in the fallback', () => {
      expect(ids(repo.search({ query: '###', folderPath: 'INBOX' }))).toEqual(['e6']);
      expect(repo.search({ query: '###', isFlagged: true })).toEqual([]);
      expect(repo.search({ query: '###', doesntHave: 'failed' })).toEqual([]);   // word-wise NOT LIKE
      expect(ids(repo.search({ query: '###', limit: 1 }))).toEqual(['e6']);
    });
  });

  describe('LIKE fallback when the FTS index is missing', () => {
    it('still returns matching mail instead of an empty result screen', () => {
      breakFtsIndex(db);
      // Every FTS-path query now throws inside search(); the catch must recover.
      expect(sortedIds(repo.search({ query: 'invoice' }))).toEqual(['e1', 'e5']);
      expect(ids(repo.search({ query: 'invoice', folderPath: 'INBOX', hasAttachments: true }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'invoice', doesntHave: 'acme' }))).toEqual(['e5']);
      expect(ids(repo.search({ query: 'payment', isFlagged: true }))).toEqual(['e3']);
      expect(ids(repo.search({ query: 'invoice', aiCategory: 'finance' }))).toEqual(['e1']);
    });

    it('the fallback honours from/to/subject/attachment/unread/starred filters too', () => {
      breakFtsIndex(db);
      expect(ids(repo.search({ query: 'invoice', from: 'Acme Billing' }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'invoice', to: 'me@my.test' }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'invoice', subject: 'reminder' }))).toEqual(['e5']);
      expect(ids(repo.search({ query: 'invoice', hasAttachments: true }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'invoice', hasAttachments: false }))).toEqual(['e5']);
      expect(ids(repo.search({ query: 'invoice', isUnread: true }))).toEqual(['e5']);
      expect(ids(repo.search({ query: 'invoice', isUnread: false }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'payment', isFlagged: true }))).toEqual(['e3']);
      expect(ids(repo.search({ query: 'invoice', isFlagged: false }))).toEqual(['e5', 'e1']);
      expect(ids(repo.search({ query: 'invoice', scope: 'all' }))).toEqual(['e5', 'e1']);   // Trash still hidden
    });

    // searchWithLike used to implement a SUBSET of appendFilters, so the moment
    // the FTS index was unavailable these four filters stopped narrowing
    // anything and the user silently got MORE rows than they asked for —
    // including, via the folderIds case, Trash mail the normal path hides. Both
    // paths now build their filters from the same method.
    it('applies cc / threadIds / noCategory / folderIds in the fallback too', () => {
      breakFtsIndex(db);
      const both = ids(repo.search({ query: 'invoice' }));
      expect(both).toEqual(['e5', 'e1']);   // the unfiltered baseline

      // Each filter must NARROW the baseline, exactly as the FTS path does.
      for (const narrowing of [
        { cc: 'boss' },
        { threadIds: ['t-e1'] },
        { noCategory: true },
        { folderIds: ['f-arch'] },
      ] as Array<Partial<SearchQuery>>) {
        const got = ids(repo.search({ query: 'invoice', ...narrowing }));
        expect(got.length).toBeLessThan(both.length);
        expect(got.every((id) => both.includes(id))).toBe(true);
      }
    });

    it('the fallback honours dates, size, sorting and paging', () => {
      breakFtsIndex(db);
      expect(ids(repo.search({ query: 'invoice', dateFrom: 4500 }))).toEqual(['e5']);
      expect(ids(repo.search({ query: 'invoice', dateTo: 2000 }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'invoice', sizeMin: 200 }))).toEqual(['e1']);
      expect(ids(repo.search({ query: 'invoice', sizeMax: 100 }))).toEqual(['e5']);
      expect(ids(repo.search({ query: 'invoice', sortBy: 'subject', sortOrder: 'asc' }))).toEqual(['e5', 'e1']);
      expect(ids(repo.search({ query: 'invoice', limit: 1, offset: 1 }))).toEqual(['e1']);
    });

    it('count() falls back to counting the LIKE results', () => {
      breakFtsIndex(db);
      expect(repo.count({ query: 'invoice' })).toBe(2);
      expect(repo.count({ query: 'invoice', folderPath: 'INBOX' })).toBe(1);
    });
  });

  describe('conversation pagination', () => {
    const threadKeys = (rows: EmailRecord[]) => [...new Set(rows.map((row) => row.threadId || row.id))];
    const seedThreads = (): SearchQuery => {
      for (let index = 0; index < 31; index++) {
        addEmail(db, {
          id: `paged-${index}`, threadId: `paged-thread-${index}`,
          subject: 'Thread paging', body: 'threadneedle ###', tags: '|INBOX|finance|', date: 10_000 + index * 10,
        });
      }
      for (const index of [29, 30]) {
        addEmail(db, {
          id: `paged-extra-${index}`, threadId: `paged-thread-${index}`,
          subject: 'Thread paging', body: 'threadneedle ###', tags: '|INBOX|finance|', date: 20_000 + index * 10,
        });
      }
      // Newer non-matches must neither replace the matched representative nor
      // leak into the hydrated page and its bulk-action selection.
      for (const suffix of ['a', 'b']) {
        addEmail(db, {
          id: `paged-read-${suffix}`, threadId: 'paged-thread-30',
          subject: 'Thread paging', body: 'threadneedle ###', tags: '|INBOX|finance|read|', date: 30_000,
        });
      }
      return { query: '', subject: 'Thread paging', folderPath: 'INBOX', aiCategory: 'finance', isUnread: true, collapseThreads: true };
    };

    it('pages 33 matching messages as 31 conversations, hydrating every matched member of each page', () => {
      const query = seedThreads();
      const first = repo.search({ ...query, limit: 25 });
      const next = repo.search({ ...query, limit: 25, offset: 25 });

      expect(repo.count(query)).toBe(31);
      expect(repo.count({ ...query, limit: 1, offset: 999 })).toBe(31);
      expect(threadKeys(first)).toHaveLength(25);
      expect(threadKeys(next)).toHaveLength(6);
      expect(first).toHaveLength(27);
      expect(next).toHaveLength(6);
      expect(new Set([...threadKeys(first), ...threadKeys(next)]).size).toBe(31);
      expect(threadKeys(first).filter((key) => threadKeys(next).includes(key))).toEqual([]);
      expect(new Set([...ids(first), ...ids(next)]).size).toBe(33);
      expect(ids(first)).toEqual(expect.arrayContaining(['paged-30', 'paged-extra-30', 'paged-29', 'paged-extra-29']));
      expect(ids(first)).not.toContain('paged-read-a');
      expect(repo.search({ ...query, offset: 25 })).toHaveLength(6);
    });

    // Breaks (LT-033): a search in Trash shows a deleted reply under the count and the sender
    // of the conversation that lives on.
    it.each([true, undefined])('gives a Trash row no count of the living conversation (by conversation: %s)', (collapseThreads) => {
      for (const [id, tags] of [['live-1', '|INBOX|'], ['live-2', '|INBOX|'], ['binned', '|Trash|']] as const) {
        addEmail(db, { id, threadId: 'part-deleted', subject: 'Roof plan', tags, date: 100 });
      }
      const countIn = (folderPath: string) => repo.search({ query: 'roof', folderPath, collapseThreads }).map((row) => [row.id, row.threadMessageCount]);
      expect(countIn('Trash')).toEqual([['binned', undefined]]);
      expect(countIn('INBOX').map(([, count]) => count)).toEqual([2, 2]);
    });

    it('keeps message-based search unchanged unless conversation pagination is requested', () => {
      const query = { ...seedThreads(), collapseThreads: undefined };
      expect(repo.count(query)).toBe(33);
      const page = repo.search({ ...query, limit: 25 });
      expect(page).toHaveLength(25);
      expect(threadKeys(page)).toHaveLength(23);
    });

    it('keeps the inverse read predicate on both the page keys and hydrated members', () => {
      const query = { ...seedThreads(), isUnread: false };
      expect(repo.count(query)).toBe(1);
      expect(ids(repo.search({ ...query, limit: 25 })).sort()).toEqual(['paged-read-a', 'paged-read-b']);
    });

    it.each(['date', 'relevance'] as const)('uses FTS scores with %s ordering while paging whole conversations', (sortBy) => {
      const query = { ...seedThreads(), query: 'threadneedle', sortBy };
      const first = repo.search({ ...query, limit: 25 });
      const next = repo.search({ ...query, limit: 25, offset: 25 });
      expect(repo.count(query)).toBe(31);
      expect(threadKeys(first)).toHaveLength(25);
      expect(threadKeys(next)).toHaveLength(6);
      // A hidden FTS/window error must not silently pass through LIKE fallback.
      expect(first.every((row) => (row as any).relevanceScore < 0)).toBe(true);
      expect(new Set([...ids(first), ...ids(next)]).size).toBe(33);
    });

    it('keeps conversation pages and counts when FTS is unavailable', () => {
      const query = { ...seedThreads(), query: 'threadneedle' };
      breakFtsIndex(db);
      expect(repo.count(query)).toBe(31);
      const first = repo.search({ ...query, limit: 25 });
      const next = repo.search({ ...query, limit: 25, offset: 25 });
      expect(threadKeys(first)).toHaveLength(25);
      expect(threadKeys(next)).toHaveLength(6);
      expect(new Set([...ids(first), ...ids(next)]).size).toBe(33);
    });

    it('counts conversations in the punctuation-only LIKE fallback', () => {
      const query = { ...seedThreads(), query: '###' };
      expect(repo.count(query)).toBe(31);
      expect(threadKeys(repo.search({ ...query, limit: 25 }))).toHaveLength(25);
    });

    it('breaks date ties deterministically without splitting a conversation', () => {
      for (const id of ['tie-a', 'tie-b', 'tie-c1', 'tie-c2']) {
        addEmail(db, {
          id, threadId: id.startsWith('tie-c') ? 'tie-thread-c' : `thread-${id}`,
          subject: 'Pager ties', tags: '|INBOX|finance|', date: 100,
        });
      }
      const query: SearchQuery = { query: '', subject: 'Pager ties', collapseThreads: true, limit: 1 };
      expect(ids(repo.search(query))).toEqual(['tie-c2', 'tie-c1']);
      expect(ids(repo.search({ ...query, offset: 1 }))).toEqual(['tie-b']);
      expect(ids(repo.search({ ...query, offset: 2 }))).toEqual(['tie-a']);
    });

    it('uses the row ID for each legacy empty thread key', () => {
      for (const id of ['empty-thread-a', 'empty-thread-b']) {
        addEmail(db, { id, threadId: '', subject: 'Missing thread key', tags: '|INBOX|finance|', date: 100 });
      }
      const query: SearchQuery = { query: '', subject: 'Missing thread key', collapseThreads: true };
      expect(repo.count(query)).toBe(2);
      expect(ids(repo.search({ ...query, limit: 1 }))).toEqual(['empty-thread-b']);
      expect(ids(repo.search({ ...query, limit: 1, offset: 1 }))).toEqual(['empty-thread-a']);
    });

    it('breaks thread-page date ties by thread key rather than representative email ID', () => {
      addEmail(db, { id: 'a-representative', threadId: 'z-thread', subject: 'Merge ties', tags: '|INBOX|', date: 100 });
      addEmail(db, { id: 'z-representative', threadId: 'a-thread', subject: 'Merge ties', tags: '|INBOX|', date: 100 });
      const query: SearchQuery = { query: '', subject: 'Merge ties', collapseThreads: true, limit: 1 };
      expect(ids(repo.search(query))).toEqual(['a-representative']);
      expect(ids(repo.search({ ...query, offset: 1 }))).toEqual(['z-representative']);
    });
  });

  // ── mail the server matched ────────────────────────────────────────────────
  describe('mail the mail server matched', () => {
    const uid = (id: string, value: number) => db.prepare('UPDATE emails SET uid = ? WHERE id = ?').run(value, id);
    beforeEach(() => {
      // Only the headers are here, and the word was in the text.
      addEmail(db, { id: 'headers-only', subject: 'Re: our call', from: 'raj@partner.test', to: 'me@my.test', body: '', rawBody: '', tags: '|INBOX|', date: 7000 });
      addEmail(db, { id: 'headers-trash', subject: 'Old call', body: '', rawBody: '', tags: '|Trash|', date: 7100, folderId: 'f-trash' });
      uid('headers-only', 70);
      uid('e1', 10);
      uid('e2', 20);
      uid('headers-trash', 70);
    });

    // Breaks: the server finds an email by its text, it is downloaded without
    // that text, and the list says there is nothing more.
    it.each([
      ['with the index', () => {}, false], ['without the index', () => breakFtsIndex(db), false],
      ['with the index, as conversations', () => {}, true], ['without the index, as conversations', () => breakFtsIndex(db), true],
    ])('is in the results and the total, in date order, %s', (_how, arrange, collapseThreads) => {
      arrange();
      const query: SearchQuery = { query: 'invoice', scope: 'mailbox', collapseThreads };
      expect(ids(repo.search(query))).toEqual(['e5', 'e1']);
      const found: SearchQuery = { ...query, serverMatchIds: ['headers-only', 'e1'] };
      expect(ids(repo.search(found))).toEqual(['headers-only', 'e5', 'e1']);
      expect(repo.count(found)).toBe(3);
      expect(ids(repo.search({ ...found, limit: 1, offset: 1 }))).toEqual(['e5']);
      // Asking for the best match first has no meaning over both: newest first.
      expect(ids(repo.search({ ...found, sortBy: 'relevance' }))).toEqual(['headers-only', 'e5', 'e1']);
    });

    // Breaks: a search that found nothing here at all stays empty.
    it('is the whole answer when nothing else matches', () => {
      const found: SearchQuery = { query: 'zeppelin', serverMatchIds: ['headers-only'] };
      expect(ids(repo.search(found))).toEqual(['headers-only']);
      expect(ids(repo.search({ ...found, query: '見積書' }))).toEqual(['headers-only']);
      expect(repo.count({ ...found, query: '見積書' })).toBe(1);
    });

    // Breaks: the words the server checked are checked again on the little that
    // is here, so mail it matched by a display name or by its real size is lost.
    it.each([{ from: 'Raj Verma' }, { to: 'Me Myself' }, { cc: 'boss' }, { subject: 'invoice' }, { sizeMin: 5_000_000 }])(
      'takes %o on the word of the server', (words) => {
        expect(repo.search({ query: '', ...words, serverMatchIds: undefined }).map((row) => row.id)).not.toContain('headers-only');
        expect(ids(repo.search({ query: '', ...words, serverMatchIds: ['headers-only'] }))).toContain('headers-only');
      });

    // Breaks: what a server cannot check (place, tags, flags here, exact dates,
    // "-word") is dropped, and mail that does not fit is listed.
    it.each<Partial<SearchQuery>>([
      { folderPath: 'Archive' }, { tags: ['vip'] }, { aiCategory: 'finance' }, { hasAttachments: true }, { isUnread: false }, { isFlagged: true },
      { dateFrom: 7001 }, { dateTo: 6999 }, { doesntHave: 'call' }, { fromAddresses: ['me@my.test'] }, { toAddresses: ['other@my.test'] },
    ])('still has to fit %o', (rest) => {
      expect(ids(repo.search({ query: 'zeppelin', ...rest, serverMatchIds: ['headers-only', 'headers-trash'] }))).toEqual([]);
      expect(repo.count({ query: 'zeppelin', ...rest, serverMatchIds: ['headers-only', 'headers-trash'] })).toBe(0);
    });

    // Breaks: a server that matches the middle of a word ("pan" in "company")
    // buries the real results; or mail of another folder with the same number is taken.
    it.each([
      ['with the index', () => {}], ['without the index', () => breakFtsIndex(db)],
      ['before the text lengths are stored', () => db.exec('DELETE FROM email_body_metrics_state; UPDATE emails SET clean_body_len = NULL, raw_body_len = NULL')],
    ])(
      'is taken on its word only where the text is not here, or has the words, %s', (_how, arrange) => {
        arrange();
        expect(repo.serverMatches('f-inbox', [10, 20, 70, 99], 'invoice')).toEqual(['headers-only', 'e1']);
        // Nothing was asked of the text (larger:5m): the server's answer stands.
        expect(repo.serverMatches('f-inbox', [10, 20, 70], undefined)).toEqual(['headers-only', 'e2', 'e1']);
        expect(repo.serverMatches('f-inbox', [10, 20, 70], '見積書')).toEqual(['headers-only']);
      });
  });

  // ── count() ────────────────────────────────────────────────────────────────
  describe('count', () => {
    it('counts the WHOLE match set, ignoring limit/offset (the paginator "of N")', () => {
      // A count that honoured LIMIT would render "1 of 1" on a 5-result search.
      expect(repo.count({ query: '', limit: 1, offset: 2 })).toBe(5);
      expect(repo.count({ query: 'invoice', limit: 1 })).toBe(2);
    });

    it('agrees exactly with search() for the same filters', () => {
      const queries: SearchQuery[] = [
        { query: '' },
        { query: 'invoice' },
        { query: 'invoice', folderPath: 'INBOX' },
        { query: '', isUnread: true },
        { query: '', hasAttachments: true, from: 'acme' },
        { query: '', noCategory: true },
        { query: '', folderPath: 'Trash' },
        { query: 'invoice', doesntHave: 'acme' },
        { query: '', dateFrom: 2000, dateTo: 5000 },
        { query: 'nothing-matches-this' },
      ];
      for (const q of queries) {
        expect(repo.count(q)).toBe(repo.search(q).length);
      }
    });
  });

  // ── FTS index lifecycle ────────────────────────────────────────────────────
  describe('FTS index lifecycle', () => {
    it('reports the index as populated only while it holds rows', () => {
      expect(repo.isFTSPopulated()).toBe(true);
      db.exec('DELETE FROM emails_fts');
      expect(repo.isFTSPopulated()).toBe(false);
      breakFtsIndex(db);
      expect(repo.isFTSPopulated()).toBe(false);   // missing table, not a throw
    });

    it('initializeFTS + rebuildIndex recover searchability after the index is lost', () => {
      breakFtsIndex(db);
      expect(repo.search({ query: 'lunch' }).length).toBe(1);   // LIKE fallback only

      repo.initializeFTS();
      expect(repo.isFTSPopulated()).toBe(false);   // table exists but is empty
      repo.rebuildIndex();
      expect(repo.isFTSPopulated()).toBe(true);
      expect(sortedIds(repo.search({ query: 'invoice' }))).toEqual(['e1', 'e5']);

      // ...and the recreated triggers keep new mail searchable.
      addEmail(db, { id: 'fresh', subject: 'Fresh invoice', from: 'x@corp.test', tags: '|INBOX|', date: 9900 });
      expect(sortedIds(repo.search({ query: 'invoice' }))).toEqual(['e1', 'e5', 'fresh']);
    });

    it('rebuildIndex needs the table to exist — it tolerates the missing DELETE but not the INSERT', () => {
      // Pinning the order-of-operations contract: callers must initializeFTS()
      // before rebuilding, which is what the migration does.
      breakFtsIndex(db);
      expect(() => repo.rebuildIndex()).toThrow();
      repo.initializeFTS();
      expect(() => repo.rebuildIndex()).not.toThrow();
      expect(repo.isFTSPopulated()).toBe(true);
    });

    it('rebuildIndex is idempotent and does not duplicate entries', () => {
      const countRows = () => (db.prepare('SELECT COUNT(*) AS c FROM emails_fts').get() as { c: number }).c;
      repo.rebuildIndex();
      const first = countRows();
      repo.rebuildIndex();
      expect(countRows()).toBe(first);
      expect(sortedIds(repo.search({ query: 'invoice' }))).toEqual(['e1', 'e5']);
    });

    it('initializeFTS is safe to re-run on an existing index (startup migration path)', () => {
      expect(() => repo.initializeFTS()).not.toThrow();
      expect(sortedIds(repo.search({ query: 'invoice' }))).toEqual(['e1', 'e5']);
    });

    it('keeps the index in step with edits and deletes via the sync triggers', () => {
      db.prepare('UPDATE emails SET subject = ?, clean_body = ? WHERE id = ?')
        .run('Renamed to widget', 'widget body', 'e2');
      expect(ids(repo.search({ query: 'widget' }))).toEqual(['e2']);
      expect(repo.search({ query: 'lunch' })).toEqual([]);

      db.prepare('DELETE FROM emails WHERE id = ?').run('e2');
      expect(repo.search({ query: 'widget' })).toEqual([]);
    });
  });

  // ── suggestTerms ───────────────────────────────────────────────────────────
  describe('suggestTerms', () => {
    it('needs at least 2 characters before suggesting anything', () => {
      expect(repo.suggestTerms('')).toEqual([]);
      expect(repo.suggestTerms('i')).toEqual([]);
    });

    it('prefix-matches indexed vocabulary, case-insensitively, and caps the list', () => {
      const terms = repo.suggestTerms('INV');
      expect(terms).toContain('invoice');
      expect(terms.every((t) => t.startsWith('inv'))).toBe(true);
      expect(terms.length).toBeLessThanOrEqual(10);
    });

    // Breaks: the chips under the search box offer tracking ids and other scraps
    // of mail ("2x5tbemhzumf…") instead of words.
    it('offers words people type, the most used first, and no ids', () => {
      const ID = 'inv3x5tbemhzumficntcd2n1uxsnq';
      for (let index = 0; index < 6; index++) {
        addEmail(db, { id: `s${index}`, subject: 'x', tags: '|INBOX|', date: 9100 + index,
          body: `inventory ${index < 3 ? 'invitation' : ''} ${ID} bcdfghk inv2024 ${index === 0 ? 'invisible' : ''} ब invinvinvinvinvinvinvinvinv` });
      }
      const terms = repo.suggestTerms('inv');
      expect(terms[0]).toBe('inventory');
      expect(terms).toContain('invitation');
      for (const junk of [ID, 'inv2024', 'invisible', 'inv', 'invinvinvinvinvinvinvinvinv']) expect(terms).not.toContain(junk);
      expect(repo.suggestTerms('bcd')).toEqual([]);
    });

    // Breaks: someone typing "Mün" gets no suggestion, because the index holds
    // the word without its accent.
    it('suggests for a prefix typed with an accent', () => {
      for (const id of ['u1', 'u2']) addEmail(db, { id, subject: 'München', body: 'बैठक की बैठक', tags: '|INBOX|', date: 9200 });
      expect(repo.suggestTerms('Mün')).toEqual(['munchen']);
      // A Hindi token is a piece of a word, so none is offered.
      expect(repo.suggestTerms('ठक')).toEqual([]);
    });

    it('returns [] for a prefix nothing matches, and when the index is missing', () => {
      expect(repo.suggestTerms('zzzz')).toEqual([]);
      breakFtsIndex(db);
      expect(repo.suggestTerms('inv')).toEqual([]);
    });
  });

  // ── reading only what a page needs ─────────────────────────────────────────
  // A search used to build the WHOLE record of every match (body, and in the
  // FTS path the index's own stored copy of each match's text) before
  // `ORDER BY … LIMIT` threw all but one page away. On a real encrypted
  // mailbox, a 61-row search for "meeting" froze the main process for 25
  // seconds, and an Inbox Agent question that ran 48 of them hung the app for
  // over three minutes (2026-11-24).
  describe('reading only what a page needs', () => {
    /** Ids whose body was read, through a view that shadows email_bodies. */
    function countBodyReads(): Set<string> {
      const read = new Set<string>();
      db.function('test_body_read', { deterministic: false }, (id: unknown, value: unknown) => { read.add(String(id)); return value; });
      db.exec(`CREATE TEMP VIEW email_bodies AS SELECT email_id,
        test_body_read(email_id, clean_body) AS clean_body, test_body_read(email_id, raw_body) AS raw_body FROM main.email_bodies`);
      return read;
    }

    /** `count` messages that all match "meeting", with bodies in email_bodies. */
    function addMeetings(count: number, date = (index: number) => 10_000 + index): void {
      for (let index = 0; index < count; index++) {
        const id = `m${String(index).padStart(3, '0')}`;
        addEmail(db, { id, subject: `Weekly sync ${index}`, body: '', tags: '|INBOX|', date: date(index) });
        db.prepare('INSERT INTO email_bodies (email_id, clean_body, raw_body) VALUES (?, ?, ?)')
          .run(id, `Agenda for the meeting, item ${index}`, `<p>Agenda for the meeting, item ${index}</p>`);
      }
    }

    // Breaks: every search reads the body of every match before keeping one
    // page, so a common word freezes the app for as long as the mailbox is big.
    // The text searches did exactly that before. On the filter-only and LIKE
    // paths SQLite already put the reads off until after the sort; those cases
    // are here because the three paths now share one page query.
    it.each([
      ['a text search by date', { query: 'meeting' }],
      ['a text search by relevance', { query: 'meeting', sortBy: 'relevance' }],
      ['a text search with an exclusion', { query: 'meeting', doesntHave: 'lunch' }],
      ['a filter-only search by subject', { query: '', sortBy: 'subject', sortOrder: 'asc' }],
      ['the LIKE fallback', { query: 'meeting' }, true],
    ] as Array<[string, SearchQuery, boolean?]>)('reads the bodies of the page only: %s', (_name, query, withoutIndex) => {
      addMeetings(40);
      if (withoutIndex) breakFtsIndex(db);
      const read = countBodyReads();
      const page = repo.search({ ...query, limit: 5 });
      expect(page).toHaveLength(5);
      // The LIKE fallback has to read bodies to match them; it still must not
      // read them a second time to build rows it then throws away.
      if (!withoutIndex) expect([...read].sort()).toEqual(ids(page).filter(id => id.startsWith('m')).sort());
    });

    // Breaks: the fallback hydrates every match, which the test above cannot
    // see because matching itself reads every body. Hydrating reads raw_body,
    // which matching never touches. (Guards the shared page query; the old
    // fallback did not do this.)
    it('builds full rows for the page only, in the LIKE fallback too', () => {
      addMeetings(40);
      breakFtsIndex(db);
      const raw = new Set<string>();
      db.function('test_raw_read', { deterministic: false }, (id: unknown, value: unknown) => { raw.add(String(id)); return value; });
      db.exec(`CREATE TEMP VIEW email_bodies AS SELECT email_id, clean_body, test_raw_read(email_id, raw_body) AS raw_body FROM main.email_bodies`);
      const page = repo.search({ query: 'meeting', limit: 5 });
      expect([...raw].sort()).toEqual(ids(page).sort());
    });

    // Breaks: the search reaches its email through the index's stored copy
    // of the id, which fts5 can only hand out by loading that row's whole
    // stored text (subject, addresses and full body). Joining on the rowid
    // reads none of it. A wrong stored copy proves which one the join uses.
    it('reaches each email through the index rowid, never its stored email_id', () => {
      db.prepare("UPDATE emails_fts SET email_id = 'not-an-email' WHERE rowid = (SELECT rowid FROM emails WHERE id = 'e1')").run();
      expect(sortedIds(repo.search({ query: 'invoice' }))).toEqual(['e1', 'e5']);
      expect(sortedIds(repo.search({ query: 'invoice', collapseThreads: true }))).toEqual(['e1', 'e5']);
      expect(repo.count({ query: 'invoice' })).toBe(2);
      expect(ids(repo.search({ query: '', doesntHave: 'acme' }))).not.toContain('e1');
    });

    // Breaks: a page boundary that falls among messages with the same date
    // repeats one message on two pages and never shows another.
    it('pages through messages with equal dates without repeating or skipping one', () => {
      addMeetings(23, () => 10_000);
      for (const query of [{ query: 'meeting' }, { query: '', sortBy: 'subject' as const }, { query: 'meeting', sortBy: 'relevance' as const }]) {
        const whole = ids(repo.search(query));
        const paged = [0, 1, 2, 3, 4, 5].flatMap(index => ids(repo.search({ ...query, limit: 5, offset: index * 5 })));
        expect(paged).toEqual(whole);
        expect(new Set(paged).size).toBe(paged.length);
      }
    });

    // Breaks: the page query and the query that builds its rows disagree on
    // order, so a search shows the right messages in the wrong order.
    it('returns the page in the order it was chosen in', () => {
      addMeetings(12, index => 10_000 + (index % 4));
      const expected = [...Array(12).keys()].map(index => ({ id: `m${String(index).padStart(3, '0')}`, date: 10_000 + (index % 4) }))
        .sort((a, b) => b.date - a.date || b.id.localeCompare(a.id)).map(item => item.id);
      expect(ids(repo.search({ query: 'meeting' }))).toEqual(expected);
      expect(ids(repo.search({ query: 'meeting', limit: 4, offset: 2 }))).toEqual(expected.slice(2, 6));
    });

    // Breaks: relevance scores stop reaching the caller once rows are built
    // apart from the query that ranked them.
    it('still carries each match its relevance score', () => {
      const rows = repo.search({ query: 'invoice' });
      expect(rows.every(row => typeof row.relevanceScore === 'number')).toBe(true);
      expect(repo.search({ query: '' }).every(row => row.relevanceScore === undefined)).toBe(true);
    });
  });

  describe("the user's own addresses (from:me, to:me)", () => {
    const me = ['me@sarv.example', 'Alias+work@sarv.example'];
    beforeEach(() => {
      const mail = (id: string, from: string, to: string, cc: string | null = null) => {
        addEmail(db, { id, subject: 'Ownproof', from, to, body: 'ownproof', tags: '|Archive|read|', folderId: 'f-arch', date: 9000 });
        db.prepare('UPDATE emails SET cc_address = ? WHERE id = ?').run(cc, id);
      };
      mail('own-sent', 'ME@Sarv.example', 'raj@partner.example');
      mail('own-alias', 'alias+work@sarv.example', 'raj@partner.example');
      mail('not-mine', 'some@sarv.example', 'raj@partner.example');
      mail('james', 'james@merit.example', 'Raj <raj@partner.example>, Me <me@sarv.example>');
      mail('copied', 'raj@partner.example', 'some@sarv.example', 'Work <alias+work@sarv.example>');
      mail('near-miss', 'raj@partner.example', 'some@sarv.example, me@sarv.example.org');
    });

    // Breaks: "From me" lists everybody with the letters "me" in the name
    // (James, some@…) instead of the mail the user sent.
    it('finds mail sent from exactly these addresses, whatever their case', () => {
      const query = { query: 'ownproof', fromAddresses: me };
      expect(sortedIds(repo.search(query))).toEqual(['own-alias', 'own-sent']);
      expect(repo.count(query)).toBe(2);
      expect(sortedIds(repo.search({ ...query, collapseThreads: true }))).toEqual(['own-alias', 'own-sent']);
    });

    // Breaks: "to:me" misses mail the user is only copied on, or takes
    // some@sarv.example and me@sarv.example.org for the user.
    it('finds mail addressed or copied to one of them, in a list of recipients too', () => {
      expect(sortedIds(repo.search({ query: 'ownproof', toAddresses: me }))).toEqual(['copied', 'james']);
      expect(repo.count({ query: 'ownproof', toAddresses: me })).toBe(2);
    });

    // Breaks: an account whose addresses are not known lists every email as
    // the user's own.
    it('matches nothing when there is no address to look for', () => {
      expect(repo.search({ query: '', fromAddresses: [] })).toEqual([]);
      expect(repo.count({ query: '', toAddresses: [] })).toBe(0);
    });

    // Breaks: a character that means something in a pattern matches other people.
    it('takes a pattern character in an address as itself', () => {
      expect(repo.search({ query: 'ownproof', toAddresses: ['*@sarv.example', '[a-z]e@sarv.example'] })).toEqual([]);
    });
  });

  it('throws Storage not initialized when the DB is not ready yet', () => {
    const detached = new SearchRepository(() => undefined as unknown as Database.Database, rowToRecord);
    expect(() => detached.search({ query: '' })).toThrow('Storage not initialized');
  });
});
