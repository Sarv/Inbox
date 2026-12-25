// The category pills' numbers, read in one pass. They must equal what one query
// per category gave, on the same mail, in both modes and every folder.
import type Sqlite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AIRepository } from '../../src/repositories/ai-repository';
import { EmailRepository } from '../../src/repositories/email-repository';
import { newMigratedDb } from '../../src/test-support/test-db';

let db: Sqlite.Database;
let repo: AIRepository;
beforeEach(() => {
  db = newMigratedDb();
  const emails = new EmailRepository(() => db);
  repo = new AIRepository(() => db, (row) => emails.rowToRecord(row));
  for (const path of ['INBOX', 'Trash', 'Spam', 'Sent', 'Archive', "Bob's"]) {
    db.prepare('INSERT INTO folders (id, name, path) VALUES (?, ?, ?)').run(`f-${path}`, path, path);
  }
  repo.upsertCategoryDefinition({ slug: 'invoices', name: 'Overlaps invoice' });
  repo.upsertCategoryDefinition({ slug: "o'_%weird", name: 'Weird' });
  repo.upsertCategoryDefinition({ slug: 'switched_off', name: 'Off' });
  db.prepare("UPDATE ai_category_definitions SET is_enabled = 0 WHERE slug = 'switched_off'").run();
});
afterEach(() => { db.close(); });

/** The numbers as they were counted before: a query for each category. */
function countedOneByOne(folder: string | undefined, mode: 'unread' | 'total'): Record<string, number> {
  const slugs = (enabledOnly: boolean) => (db.prepare(`SELECT slug FROM ai_category_definitions ${enabledOnly ? 'WHERE is_enabled = 1' : ''}`).all() as Array<{ slug: string }>).map(({ slug }) => slug);
  const count = (extra: string, params: string[]) => (db.prepare(`
    SELECT COUNT(DISTINCT COALESCE(NULLIF(thread_id, ''), id)) AS count FROM emails
    WHERE 1 = 1 ${extra} ${mode === 'unread' ? "AND instr(tags, '|read|') = 0" : ''}
      ${(repo as any).excludeSpecialFolders} ${folder ? "AND instr(tags, '|' || ? || '|') > 0" : ''}
  `).get(...params, ...(folder ? [folder] : [])) as { count: number }).count;
  const counts = Object.fromEntries(slugs(true).map((slug) => [slug, count("AND instr(tags, '|' || ? || '|') > 0", [slug])]));
  const all = slugs(false);
  return { ...counts, uncategorized: count(`AND instr(tags, '|spam|') = 0 ${all.map(() => "AND instr(tags, '|' || ? || '|') = 0").join(' ')}`, all) };
}

const seed = (count: number) => {
  const labels = ['invoice', 'invoices', 'switched_off', "o'_%weird", 'finance', 'spam', '', 'unknown_tag'];
  const folders = ['INBOX', 'Archive', 'Trash', 'Spam', 'Sent', "Bob's", 'INBOX'];
  const thread = db.prepare("INSERT OR IGNORE INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES (?, 's', '1', '1', 0)");
  const email = db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, subject, from_address, date, clean_body, raw_body, content_type, content_hash)
    VALUES (?, ?, ?, 'f-INBOX', 1, ?, 's', 'a@b.example', 1, '', '', 'text', ?)`);
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      thread.run(`t${i % 60}`);
      const tags = [folders[(i * 5) % 7], labels[i % 8], labels[(i * 3 + 1) % 8], i % 3 === 0 ? 'read' : ''].filter(Boolean);
      email.run(`e${i}`, `<e${i}>`, `t${i % 60}`, `|${tags.join('|')}|`, `h${i}`);
    }
  })();
};

// Breaks: a pill disagrees with the list it opens, or with the pager.
it.each(['unread', 'total'] as const)('counts %s conversations exactly as one query per category did', (mode) => {
  expect(repo.getDynamicCategoryCounts(undefined, mode)).toEqual(countedOneByOne(undefined, mode));
  seed(500);
  for (const folder of [undefined, 'INBOX', 'Archive', "Bob's", 'Trash']) {
    const counts = repo.getDynamicCategoryCounts(folder && `f-${folder}`, mode);
    expect(counts).toEqual(countedOneByOne(folder, mode));
    expect(counts).not.toHaveProperty('switched_off');
  }
  expect(repo.getDynamicCategoryCounts(undefined, mode)['invoices']).toBeGreaterThan(0);
});

it('answers zeros for a folder that is gone', () => {
  seed(20);
  const counts = repo.getDynamicCategoryCounts('f-gone');
  expect(counts).toMatchObject({ invoice: 0, uncategorized: 0 });
  expect(Object.keys(counts).sort()).toEqual(Object.keys(repo.getDynamicCategoryCounts()).sort());
});

describe('a mailbox without categories', () => {
  it('counts everything as uncategorized', () => {
    db.prepare('DELETE FROM ai_category_definitions').run();
    seed(20);
    expect(repo.getDynamicCategoryCounts(undefined, 'total')).toEqual(countedOneByOne(undefined, 'total'));
  });
});

// Breaks: each pill reads the whole mailbox, every 30 seconds.
it('reads the mail once, however many categories there are', () => {
  seed(20);
  const prepare = vi.spyOn(db, 'prepare');
  repo.getDynamicCategoryCounts();
  expect(prepare.mock.calls.filter(([sql]) => /FROM emails/.test(sql))).toHaveLength(1);
});
