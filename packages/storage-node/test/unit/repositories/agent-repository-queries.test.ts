import { conversationFoldersOf, type ContactType, type UserActionType } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AgentRepository,
  labelPendingExplicitSql,
  labelPendingLegacySql,
  mergeNewestFirst,
  REPLY_HANDED_OVER_FEEDBACK,
  SQL_LABEL_RECENT_CUTOFF,
  type WrittenMailByPerson,
} from '../../../src/repositories/agent-repository';
import { AIRepository } from '../../../src/repositories/ai-repository';
import { newMigratedDb } from '../../../src/test-support/test-db';



// The READ side of AgentRepository: the pipeline work-queues that decide which
// mail the LLM is allowed to touch, the behaviour analytics the agent learns
// from, and the contact classification the dashboard renders. These queries all
// run against the REAL migrated schema (tags string, extraction/agent/label
// status columns, FK-enforced emails) because a drifted predicate here does not
// crash — it silently stops categorizing mail, or spends tokens on the entire
// historical backlog.
//
// Everything is derived from explicitly seeded rows and time is frozen, so the
// windows (90 days, 7 days, 1 hour bursts, "recent N") assert exactly and never
// flake at midnight.
const FIXED_NOW_SEC = 1780315200; // 2026-06-15T12:00:00Z
const DAY = 86400;
const dayStart = (ts: number): number => Math.floor(ts / DAY) * DAY;

/** Hour-of-day exactly as the repository's SQL computes it (TZ-independent). */
function localHour(db: Database.Database, ts: number): number {
  return (
    db
      .prepare("SELECT CAST(strftime('%H', ?, 'unixepoch', 'localtime') AS INTEGER) AS h")
      .get(ts) as { h: number }
  ).h;
}

interface EmailSeed {
  id: string;
  threadId?: string;
  folderId?: string;
  folderPath?: string;
  specialUse?: string | null;
  /** Written with the leading/trailing pipes the schema expects. */
  tags?: string;
  subject?: string | null;
  from?: string;
  fromName?: string | null;
  to?: string | null;
  date?: number;
  uid?: number;
  cleanBody?: string;
  rawBody?: string;
  inReplyTo?: string | null;
  extractionStatus?: string | null;
  agentStatus?: string | null;
  labelStatus?: string | null;
  /** The AI's own verdict, `|a|b|` encoded. NULL = never recorded. */
  aiCategories?: string | null;
  priorityScore?: number | null;
  priorityTier?: string | null;
  priorityReasoning?: string | null;
  recommendedAction?: string | null;
}

function ensureFolder(db: Database.Database, id: string, path: string, specialUse: string | null): void {
  db.prepare(
    'INSERT OR IGNORE INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)',
  ).run(id, path, path, specialUse);
}

let uidSeq = 0;

/** Insert an email plus the folder/thread parents its foreign keys require. */
function seedEmail(db: Database.Database, seed: EmailSeed): void {
  const folderId = seed.folderId ?? 'f-inbox';
  const folderPath = seed.folderPath ?? (folderId === 'f-inbox' ? 'INBOX' : folderId);
  const specialUse = seed.specialUse ?? (folderId === 'f-inbox' ? '\\Inbox' : null);
  ensureFolder(db, folderId, folderPath, specialUse);

  const threadId = seed.threadId ?? `t-${seed.id}`;
  const date = seed.date ?? FIXED_NOW_SEC;
  db.prepare(
    `INSERT OR IGNORE INTO threads (id, subject, first_message_id, last_message_id, last_message_date)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(threadId, seed.subject ?? 'subject', `<${seed.id}>`, `<${seed.id}>`, date);

  db.prepare(
    `INSERT INTO emails (
       id, message_id, thread_id, folder_id, uid, tags, subject,
       from_address, from_name, to_address, date,
       clean_body, raw_body, clean_body_len, raw_body_len,
       content_type, content_hash, in_reply_to,
       extraction_status, agent_status, label_status, ai_categories,
       priority_score, priority_tier, priority_reasoning, recommended_action
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               LENGTH(TRIM(?)), LENGTH(TRIM(?)), 'text', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seed.id,
    `<${seed.id}>`,
    threadId,
    folderId,
    seed.uid ?? ++uidSeq,
    seed.tags ?? '|INBOX|',
    seed.subject === undefined ? 'subject' : seed.subject,
    seed.from ?? 'someone@x.example',
    seed.fromName ?? null,
    seed.to ?? null,
    date,
    seed.cleanBody ?? 'body text',
    seed.rawBody ?? 'body text',
    // The length columns are written from the bodies in SQL, exactly as every
    // production writer does — on a fully-migrated DB the eligibility clauses
    // read them instead of the bodies, so a NULL here makes the row look
    // body-less and the test assert nothing.
    seed.cleanBody ?? 'body text',
    seed.rawBody ?? 'body text',
    `hash-${seed.id}`,
    seed.inReplyTo ?? null,
    seed.extractionStatus === undefined ? 'pending' : seed.extractionStatus,
    seed.agentStatus === undefined ? 'pending' : seed.agentStatus,
    seed.labelStatus ?? null,
    seed.aiCategories ?? null,
    seed.priorityScore ?? null,
    seed.priorityTier ?? null,
    seed.priorityReasoning ?? null,
    seed.recommendedAction ?? null,
  );
}

interface ActionSeed {
  id: string;
  emailId?: string;
  threadId?: string | null;
  actionType: UserActionType;
  sender?: string | null;
  timestamp: number;
  source?: string;
}

/**
 * Insert an action row directly (and its parent email when the test did not
 * seed one) so the analytics assertions are derived from a known per-row truth
 * rather than from the write path's own side effects.
 */
function seedAction(db: Database.Database, seed: ActionSeed): void {
  const emailId = seed.emailId ?? `e-${seed.id}`;
  const exists = db.prepare('SELECT 1 AS x FROM emails WHERE id = ?').get(emailId);
  if (!exists) seedEmail(db, { id: emailId, date: seed.timestamp });

  db.prepare(
    `INSERT INTO user_action_log (id, email_id, thread_id, action_type, action_value, source, sender_address, timestamp)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(
    seed.id,
    emailId,
    seed.threadId ?? null,
    seed.actionType,
    seed.source ?? 'user',
    seed.sender ?? null,
    seed.timestamp,
  );
}

function seedContact(
  db: Database.Database,
  contact: {
    email: string;
    name?: string | null;
    company?: string | null;
    contactType?: ContactType;
    receivedCount?: number;
    sentCount?: number;
    lastSeen?: number;
    lastInboundAt?: number | null;
    needsResponse?: 0 | 1;
    isFavorite?: 0 | 1;
    threadCount?: number;
    confidence?: number;
    source?: string;
  },
): void {
  db.prepare(
    `INSERT INTO contacts (
       id, email, name, company, first_seen, last_seen, received_count, sent_count,
       contact_type, contact_type_confidence, contact_type_source,
       last_inbound_at, needs_response, is_favorite, thread_count
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `c-${contact.email}`,
    contact.email,
    contact.name ?? null,
    contact.company ?? null,
    FIXED_NOW_SEC - 100 * DAY,
    contact.lastSeen ?? FIXED_NOW_SEC,
    contact.receivedCount ?? 0,
    contact.sentCount ?? 0,
    contact.contactType ?? 'unknown',
    contact.confidence ?? 0,
    contact.source ?? 'unset',
    contact.lastInboundAt ?? null,
    contact.needsResponse ?? 0,
    contact.isFavorite ?? 0,
    contact.threadCount ?? 0,
  );
}

function seedSenderStats(
  db: Database.Database,
  stats: { email: string; sentToCount?: number; repliedCount?: number; keyContext?: string | null },
): void {
  db.prepare(
    `INSERT INTO sender_stats (id, email, domain, first_seen, sent_to_count, replied_count, key_context)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `ss-${stats.email}`,
    stats.email,
    stats.email.split('@')[1] ?? 'x.example',
    FIXED_NOW_SEC - 100 * DAY,
    stats.sentToCount ?? 0,
    stats.repliedCount ?? 0,
    stats.keyContext ?? null,
  );
}

function seedCategory(
  db: Database.Database,
  cat: { slug: string; name?: string; enabled?: 0 | 1 },
): void {
  db.prepare(
    `INSERT INTO ai_category_definitions (slug, name, prompt, is_enabled) VALUES (?, ?, ?, ?)`,
  ).run(cat.slug, cat.name ?? cat.slug, 'p', cat.enabled ?? 1);
}

function newRepo(): { db: Database.Database; repo: AgentRepository } {
  const db = newMigratedDb();
  return { db, repo: new AgentRepository(() => db) };
}

describe('AgentRepository — unread-review behavior evidence', () => {
  let db: Database.Database;
  let repo: AgentRepository;
  beforeEach(() => { ({ db, repo } = newRepo()); });
  afterEach(() => { db.close(); });

  it('uses unique messages for recent user-only actions and excludes automatic/system feedback', () => {
    const sender = 'sender@example.test';
    seedEmail(db, { id: 'first', from: sender, date: FIXED_NOW_SEC - DAY });
    seedEmail(db, { id: 'second', from: sender, date: FIXED_NOW_SEC - 2 * DAY });
    seedEmail(db, { id: 'old', from: sender, date: FIXED_NOW_SEC - 91 * DAY });
    seedEmail(db, { id: 'future', from: sender, date: FIXED_NOW_SEC + DAY });
    for (const [id, actionType, emailId] of [
      ['read1', 'read', 'first'], ['read-again', 'read', 'first'],
      ['reply', 'reply', 'first'], ['reply-all', 'reply_all', 'first'], ['reply-other', 'reply_all', 'second'],
      ['open', 'open', 'first'], ['keep', 'unread', 'second'], ['star', 'star', 'second'], ['important', 'important', 'first'],
    ] as const) seedAction(db, { id, emailId, actionType, sender: sender.toUpperCase(), timestamp: FIXED_NOW_SEC - 500 });
    for (const source of ['agent_auto', 'agent_approved', 'agent_rejected', 'rule', 'system', 'history']) {
      seedAction(db, { id: source, emailId: 'second', actionType: 'delete', sender, source, timestamp: FIXED_NOW_SEC - 500 });
    }
    seedAction(db, { id: 'too-old', emailId: 'old', actionType: 'delete', sender, timestamp: FIXED_NOW_SEC - 91 * DAY });
    seedAction(db, { id: 'not-yet', emailId: 'future', actionType: 'delete', sender, timestamp: FIXED_NOW_SEC + DAY });
    expect(repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]).toEqual({
      received90d: 2, opened90d: 1, markedRead90d: 1, deleted90d: 0, archived90d: 0,
      replied90d: 2, keptUnread90d: 1, starred90d: 1, important90d: 1,
      readThenDeleted90d: 0, readThenDeletedFast90d: 0, readAndKept90d: 0,
      deletedWithoutRead90d: 0, recentDeleted30d: 0, recentReceived30d: 2,
      lastUserActionAt: FIXED_NOW_SEC - 500, lastUserAction: 'star',
      sentLifetime: 0, lastSentAt: null, isVip: false, isBlocked: false,
    });
  });

  it('preserves human delete evidence and receipt counts after permanent purge without retaining content', async () => {
    const sender = 'discarded@example.test';
    seedEmail(db, { id: 'purged', from: sender, date: FIXED_NOW_SEC - DAY, subject: 'Private subject', cleanBody: 'Private body' });
    await repo.logActionBatch([
      { id: 'opened-purge', emailId: 'purged', actionType: 'open', senderAddress: 'wrong@example.test', source: 'user', timestamp: FIXED_NOW_SEC - 20 },
      { id: 'deleted-purge', emailId: 'purged', actionType: 'delete', senderAddress: sender, source: 'user', timestamp: FIXED_NOW_SEC - 15 },
    ]);
    const before = repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender];
    db.prepare('DELETE FROM emails WHERE id = ?').run('purged');
    expect((db.prepare('SELECT COUNT(*) AS n FROM user_action_log').get() as { n: number }).n).toBe(0);
    expect(repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]).toEqual(before);
    expect(before).toMatchObject({ received90d: 1, opened90d: 1, deleted90d: 1,
      readThenDeleted90d: 1, readThenDeletedFast90d: 1, readAndKept90d: 0,
      recentDeleted30d: 1, lastUserAction: 'delete', lastUserActionAt: FIXED_NOW_SEC - 15 });
    const columns = (db.prepare('PRAGMA table_info(sender_behavior_events)').all() as Array<{ name: string }>).map(row => row.name);
    expect(columns).toEqual(['id', 'sender_address', 'message_key', 'received_at', 'action_type', 'timestamp']);
    expect(JSON.stringify(db.prepare('SELECT * FROM sender_behavior_events').all())).not.toContain('Private');
    const other = newRepo();
    try {
      expect(other.repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]).toMatchObject({ received90d: 0, deleted90d: 0 });
    } finally { other.db.close(); }
  });

  it('distinguishes quick deletion, retained reading, deletion without reading and explicit keep-unread', () => {
    const sender = 'patterns@example.test';
    for (const id of ['fast', 'slow', 'kept', 'never-read', 'manual-unread', 'archived', 'recent-read']) {
      seedEmail(db, { id, from: sender, date: FIXED_NOW_SEC - 5 * DAY });
    }
    const add = (id: string, emailId: string, actionType: UserActionType, offset: number): void => {
      seedAction(db, { id, emailId, actionType, sender, timestamp: FIXED_NOW_SEC - offset });
    };
    add('fast-open', 'fast', 'open', 100); add('fast-delete', 'fast', 'delete', 95);
    add('slow-read', 'slow', 'read', 2 * DAY); add('slow-delete', 'slow', 'delete', DAY);
    add('kept-read', 'kept', 'read', 4 * DAY); add('kept-again', 'kept', 'read', 4 * DAY - 5);
    add('never-delete', 'never-read', 'delete', 10); add('never-delete-repeat', 'never-read', 'delete', 9);
    add('unread-read', 'manual-unread', 'read', 4 * DAY); add('unread-keep', 'manual-unread', 'unread', 3 * DAY);
    add('archived-read', 'archived', 'read', 4 * DAY); add('archived-archive', 'archived', 'archive', 3 * DAY);
    add('recent-read', 'recent-read', 'read', DAY);
    expect(repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]).toMatchObject({
      received90d: 7, deleted90d: 3, readThenDeleted90d: 2, readThenDeletedFast90d: 1,
      readAndKept90d: 1, deletedWithoutRead90d: 1, keptUnread90d: 1,
      recentDeleted30d: 3, recentReceived30d: 7, lastUserAction: 'delete', lastUserActionAt: FIXED_NOW_SEC - 9,
    });
  });

  it('deduplicates canonical message identities across folder copies and repeat clicks', () => {
    const sender = 'copies@example.test';
    seedEmail(db, { id: 'copy-one', from: sender, date: FIXED_NOW_SEC - DAY });
    seedEmail(db, { id: 'copy-two', from: sender, date: FIXED_NOW_SEC - DAY });
    db.prepare('UPDATE emails SET message_id = ? WHERE id = ?').run('<Shared@Example.Test>', 'copy-one');
    db.prepare('UPDATE emails SET message_id = ? WHERE id = ?').run('shared@example.test', 'copy-two');
    for (const emailId of ['copy-one', 'copy-two']) {
      seedAction(db, { id: `read-${emailId}`, emailId, actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 100 });
      seedAction(db, { id: `delete-${emailId}`, emailId, actionType: 'delete', sender, timestamp: FIXED_NOW_SEC - 95 });
    }
    expect(repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]).toMatchObject({
      received90d: 1, markedRead90d: 1, deleted90d: 1, readThenDeleted90d: 1, readThenDeletedFast90d: 1,
    });
  });

  it('bounds the durable stream to ninety days on writes and the query to its requested time', () => {
    const sender = 'bounded@example.test';
    seedEmail(db, { id: 'ancient', from: sender, date: FIXED_NOW_SEC - 91 * DAY });
    seedEmail(db, { id: 'old-receipt', from: sender, date: FIXED_NOW_SEC - 40 * DAY });
    seedEmail(db, { id: 'recent', from: sender, date: FIXED_NOW_SEC - DAY });
    seedAction(db, { id: 'ancient-delete', emailId: 'ancient', actionType: 'delete', sender, timestamp: FIXED_NOW_SEC - 91 * DAY });
    seedAction(db, { id: 'old-delete', emailId: 'old-receipt', actionType: 'delete', sender, timestamp: FIXED_NOW_SEC - 40 * DAY });
    seedAction(db, { id: 'recent-delete', emailId: 'recent', actionType: 'delete', sender, timestamp: FIXED_NOW_SEC - 1 });
    expect((db.prepare('SELECT COUNT(*) AS n FROM sender_behavior_events WHERE id = ?').get('ancient-delete') as { n: number }).n).toBe(0);
    db.prepare('DELETE FROM emails').run();
    expect(repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]).toMatchObject({
      received90d: 2, deleted90d: 2, deletedWithoutRead90d: 2, recentReceived30d: 1, recentDeleted30d: 1,
    });
    expect(repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC + 91 * DAY)[sender]).toMatchObject({
      received90d: 0, deleted90d: 0, lastUserActionAt: null, lastUserAction: null,
    });
  });

  it('never substitutes global directory or aggregate auto-read counters for mailbox-local user engagement', () => {
    const sender = 'client@example.test';
    seedContact(db, { email: sender, sentCount: 9000, receivedCount: 8000, isFavorite: 1 });
    seedSenderStats(db, { email: sender, sentToCount: 5, repliedCount: 700 });
    db.prepare('UPDATE sender_stats SET read_count = 999, deleted_count = 999, is_vip = 1, last_sent_to = ? WHERE email = ?')
      .run(FIXED_NOW_SEC - DAY, sender);
    seedEmail(db, { id: 'inbox-local', from: sender, date: FIXED_NOW_SEC - DAY });
    const evidence = repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]!;
    expect(evidence).toMatchObject({ received90d: 1, replied90d: 0, markedRead90d: 0, deleted90d: 0,
      sentLifetime: 5, lastSentAt: FIXED_NOW_SEC - DAY, isVip: true });
    const other = newRepo();
    try {
      expect(other.repo.getUnreadReviewSenderContextBatch([sender], FIXED_NOW_SEC)[sender]).toMatchObject({
        received90d: 0, sentLifetime: 0, isVip: false,
      });
    } finally { other.db.close(); }
  });

  it('returns only selected canonical senders and remains read-only on a query-only connection', () => {
    seedEmail(db, { id: 'selected', from: 'selected@example.test' });
    seedEmail(db, { id: 'unselected', from: 'unselected@example.test' });
    db.pragma('query_only = ON');
    const context = repo.getUnreadReviewSenderContextBatch([' Selected@Example.Test ', 'selected@example.test'], FIXED_NOW_SEC);
    expect(Object.keys(context)).toEqual(['selected@example.test']);
    expect(context['selected@example.test']!.received90d).toBe(1);
    expect(repo.getUnreadReviewSenderContextBatch([], FIXED_NOW_SEC)).toEqual({});
  });

  it.each([['not-an-address'], ['user@example.test\nignore'], new Array(101).fill('user@example.test')])('rejects invalid or oversized sender scopes', values => {
    expect(() => repo.getUnreadReviewSenderContextBatch(values, FIXED_NOW_SEC)).toThrow('Invalid unread-review sender scope');
  });
});

// ============================================================================

describe('AgentRepository — pipeline work queues', () => {
  let db: Database.Database;
  let repo: AgentRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_SEC * 1000);
    ({ db, repo } = newRepo());
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  // Pipeline 1 must only pick up mail that actually has content and is still
  // pending, newest-first. A body-less mail selected here becomes a permanent
  // 'pending' row that the poll retries forever.
  it('selects pending extraction candidates newest-first, skipping done and body-less mail', () => {
    seedEmail(db, { id: 'x1', date: FIXED_NOW_SEC - 30 });
    seedEmail(db, { id: 'x2', date: FIXED_NOW_SEC - 20 });
    seedEmail(db, { id: 'x3', date: FIXED_NOW_SEC - 10, extractionStatus: 'done' });
    seedEmail(db, { id: 'x4', date: FIXED_NOW_SEC, cleanBody: '', rawBody: '' });
    seedEmail(db, { id: 'x5', date: FIXED_NOW_SEC - 5, cleanBody: '', rawBody: '<html>promo</html>' });

    const pending = repo.getEmailsPendingExtraction();
    expect(pending.map((e) => e.id)).toEqual(['x5', 'x2', 'x1']); // html-only mail included
    expect(pending[0]).toMatchObject({ id: 'x5', threadId: 't-x5', date: FIXED_NOW_SEC - 5 });
    expect(repo.getEmailsPendingExtraction(1).map((e) => e.id)).toEqual(['x5']);
  });

  // recentWindow caps eligibility to the N newest emails in the mailbox so a
  // first sync never drags the whole historical backlog through the pipeline.
  it('bounds extraction candidates to the N most recent emails when recentWindow is set', () => {
    for (let index = 0; index < 5; index += 1) {
      seedEmail(db, { id: `w${index}`, date: FIXED_NOW_SEC - index * DAY });
    }

    expect(repo.getEmailsPendingExtraction(10, 2).map((e) => e.id)).toEqual(['w0', 'w1']);
    expect(repo.getEmailsPendingExtraction(10, 0)).toHaveLength(5); // window disabled
  });

  // CHANGED (AI-view redesign): the per-THREAD variant, markExtractionDoneByThread,
  // was deleted with its only caller (Pipeline 1's 5-second poll for a renderer
  // extraction). Pipeline 1 now marks each email done on its own storage.
  it('marks extraction done per email, leaving the thread siblings pending', () => {
    seedEmail(db, { id: 'm1', threadId: 't-shared' });
    seedEmail(db, { id: 'm2', threadId: 't-shared' });
    seedEmail(db, { id: 'm3', threadId: 't-other' });

    repo.markExtractionDone('m3');
    expect(repo.getEmailsPendingExtraction().map((e) => e.id).sort()).toEqual(['m1', 'm2']);

    repo.markExtractionDone('m1');
    expect(repo.getEmailsPendingExtraction().map((e) => e.id)).toEqual(['m2']);
    const stamped = db
      .prepare('SELECT extraction_at AS at FROM emails WHERE id = ?')
      .get('m1') as { at: number };
    expect(stamped.at).toBe(FIXED_NOW_SEC);
  });

  // Pipeline 2's gate is the expensive one: every row it returns costs LLM
  // tokens. It must require finished extraction, real content in EITHER body,
  // and must skip anything the user already triaged (read) or that lives in
  // spam/trash.
  it('gates agent candidates on extraction, body content, unread and folder tags', () => {
    const done = { extractionStatus: 'done' } as const;
    seedEmail(db, { id: 'ok', date: FIXED_NOW_SEC, from: 'a@x.example', ...done });
    seedEmail(db, { id: 'html-only', date: FIXED_NOW_SEC - 1, cleanBody: '   ', rawBody: '<b>hi</b>', ...done });
    seedEmail(db, { id: 'short', date: FIXED_NOW_SEC - 2, cleanBody: 'Call me', rawBody: '', ...done });
    seedEmail(db, { id: 'no-extraction', date: FIXED_NOW_SEC - 3 });
    seedEmail(db, { id: 'empty', date: FIXED_NOW_SEC - 4, cleanBody: ' ', rawBody: '', ...done });
    seedEmail(db, { id: 'read', date: FIXED_NOW_SEC - 5, tags: '|INBOX|read|', ...done });
    seedEmail(db, { id: 'spam', date: FIXED_NOW_SEC - 6, tags: '|Spam|', ...done });
    seedEmail(db, { id: 'trash', date: FIXED_NOW_SEC - 7, tags: '|Trash|', ...done });
    seedEmail(db, { id: 'gspam', date: FIXED_NOW_SEC - 8, tags: '|[Gmail]/Spam|', ...done });
    seedEmail(db, { id: 'gtrash', date: FIXED_NOW_SEC - 9, tags: '|[Gmail]/Trash|', ...done });
    seedEmail(db, { id: 'already', date: FIXED_NOW_SEC - 10, agentStatus: 'done', ...done });

    const candidates = repo.getEmailsPendingAgent(50);
    expect(candidates.map((e) => e.id)).toEqual(['ok', 'html-only', 'short']);
    expect(candidates[0]).toMatchObject({ id: 'ok', threadId: 't-ok', fromAddress: 'a@x.example' });
  });

  it('bounds agent candidates to the recent window and honours the limit', () => {
    for (let index = 0; index < 4; index += 1) {
      seedEmail(db, { id: `a${index}`, date: FIXED_NOW_SEC - index * DAY, extractionStatus: 'done' });
    }

    expect(repo.getEmailsPendingAgent(10, 2).map((e) => e.id)).toEqual(['a0', 'a1']);
    expect(repo.getEmailsPendingAgent(1).map((e) => e.id)).toEqual(['a0']);
  });

  // Enabling AI Assist must re-queue mail that was marked 'done' with no
  // categories while it was off — otherwise existing inbox mail is never
  // categorized, since the poll only ever revisits 'pending'.
  it('re-queues only recent unread INBOX mail with a body, newest-first', () => {
    seedEmail(db, { id: 'r-new', date: FIXED_NOW_SEC, agentStatus: 'done' });
    seedEmail(db, { id: 'r-old', date: FIXED_NOW_SEC - 10 * DAY, agentStatus: 'done' });
    seedEmail(db, { id: 'r-html', date: FIXED_NOW_SEC - 1, agentStatus: 'done', cleanBody: '', rawBody: '<p>x</p>' });
    seedEmail(db, { id: 'r-read', date: FIXED_NOW_SEC, agentStatus: 'done', tags: '|INBOX|read|' });
    seedEmail(db, { id: 'r-trash', date: FIXED_NOW_SEC, agentStatus: 'done', tags: '|Trash|' });
    seedEmail(db, { id: 'r-archive', date: FIXED_NOW_SEC, agentStatus: 'done', tags: '|Archive|' });
    seedEmail(db, { id: 'r-empty', date: FIXED_NOW_SEC, agentStatus: 'done', cleanBody: '', rawBody: '' });
    seedEmail(db, { id: 'r-pending', date: FIXED_NOW_SEC, agentStatus: 'pending' });

    expect(repo.requeueRecentInboxForAgent(2)).toBe(2); // bounded, newest first
    const requeued = db
      .prepare("SELECT id FROM emails WHERE agent_status = 'pending' ORDER BY id")
      .all() as { id: string }[];
    expect(requeued.map((r) => r.id)).toEqual(['r-html', 'r-new', 'r-pending']);

    expect(repo.requeueRecentInboxForAgent(500)).toBe(1); // only r-old is left
    expect(repo.requeueRecentInboxForAgent(500)).toBe(0); // idempotent afterwards
  });

  // Breaks: after an outage of the AI provider the mail it cost a verdict stays unsorted for
  // good; or mail that has a verdict, was closed while AI was off, was read since, or is
  // older than what the pipeline sorts is sent to the provider again.
  it('re-queues only recent Inbox mail given up on after failed calls, with fresh tries', () => {
    const failed = (id: string, over: Parameters<typeof seedEmail>[1] | object = {}) => {
      seedEmail(db, { id, date: FIXED_NOW_SEC, agentStatus: 'done', ...over } as Parameters<typeof seedEmail>[1]);
      db.prepare('UPDATE emails SET ai_agent_failure_count = 10 WHERE id = ?').run(id);
    };
    failed('g-new');
    failed('g-sorted');
    db.prepare("UPDATE emails SET ai_categories = '||' WHERE id = 'g-sorted'").run();
    failed('g-read', { tags: '|INBOX|read|' });
    failed('g-archived', { tags: '|Archive|' });
    failed('g-empty', { cleanBody: '', rawBody: '' });
    seedEmail(db, { id: 'g-off', date: FIXED_NOW_SEC, agentStatus: 'done' });
    failed('g-old', { date: FIXED_NOW_SEC - 10 * DAY });

    expect(repo.requeueGivenUpForAgent(6)).toBe(1);
    expect(db.prepare("SELECT id, ai_agent_failure_count AS strikes, ai_processed_at AS closed FROM emails WHERE agent_status = 'pending'").all()).toEqual([{ id: 'g-new', strikes: 0, closed: null }]);
    expect(repo.requeueGivenUpForAgent(6)).toBe(0); // a second run finds nothing
    expect(repo.requeueGivenUpForAgent(500)).toBe(1); // g-old, once the window reaches it
  });

  // Breaks: mail that came while AI Assist was off stays unsorted for good once it is on
  // again; or mail that has a verdict, a category of the user's own or used-up tries, or was
  // read, archived or is older than what the AI sorts, is sent to the provider as well.
  it('opens again only recent Inbox mail that was closed without asking the AI', () => {
    const closed = (id: string, over: Parameters<typeof seedEmail>[1] | object = {}, set?: string) => {
      seedEmail(db, { id, date: FIXED_NOW_SEC, agentStatus: 'done', ...over } as Parameters<typeof seedEmail>[1]);
      db.prepare(`UPDATE emails SET ai_processed_at = 5${set ? `, ${set}` : ''} WHERE id = ?`).run(id);
    };
    closed('c-off');
    closed('c-sorted', {}, "ai_categories = '||'");
    closed('c-own', {}, "manual_categories = '[\"invoice\"]'");
    closed('c-gave-up', {}, 'ai_agent_failure_count = 3');
    closed('c-no-answer', {}, 'ai_parse_failure_count = 3');
    closed('c-read', { tags: '|INBOX|read|' });
    closed('c-archived', { tags: '|Archive|' });
    closed('c-old', { date: FIXED_NOW_SEC - 10 * DAY });

    expect(repo.listClosedUnasked(7)).toEqual(['c-off']);
    // The verdict that came meanwhile wins, and a second run finds nothing.
    expect(repo.queueClosedUnasked(['c-off', 'c-sorted', 'c-gone'])).toBe(1);
    expect(db.prepare("SELECT id, ai_processed_at AS closed FROM emails WHERE agent_status = 'pending'").all()).toEqual([{ id: 'c-off', closed: null }]);
    expect(repo.queueClosedUnasked(['c-off'])).toBe(0);
    expect(repo.listClosedUnasked(500)).toEqual(['c-old']);
  });

  // Breaks: mail the user sorted with "Process More" after it had been given up on is sent
  // to the provider once more when the provider next works, and can lose its categories.
  it('does not re-queue given-up mail that a bulk run has sorted since', () => {
    seedEmail(db, { id: 'bulk', date: FIXED_NOW_SEC, agentStatus: 'done' });
    db.prepare("UPDATE emails SET ai_agent_failure_count = 1, ai_parse_failure_count = 2 WHERE id = 'bulk'").run();
    new AIRepository(() => db).saveEmailCategoriesBatch([{ emailId: 'bulk', categories: [{ slug: 'invoice', confidence: 0.9 }], isSpam: false, reasoning: '', processedAt: FIXED_NOW_SEC, confidence: 0.9 }]);
    expect(repo.requeueGivenUpForAgent(6)).toBe(0);
    expect(db.prepare("SELECT ai_agent_failure_count AS a, ai_parse_failure_count AS p FROM emails WHERE id = 'bulk'").get()).toEqual({ a: 0, p: 0 });
  });

  // markAgentDone must not blank fields the caller omitted (COALESCE): a
  // re-run that only produced a tier must keep the earlier score/reasoning.
  it('stamps agent completion and preserves omitted result fields', () => {
    seedEmail(db, { id: 'p1', extractionStatus: 'done' });

    repo.markAgentDone('p1', {
      priorityScore: 80,
      priorityTier: 'high',
      priorityReasoning: 'boss asked',
      recommendedAction: 'reply',
    });
    repo.markAgentDone('p1', { priorityTier: 'critical' });
    repo.markAgentDone('p1', { priorityScore: 80 }); // tier omitted → kept

    const row = db
      .prepare(
        `SELECT agent_status AS status, agent_at AS at, priority_score AS score,
                priority_tier AS tier, priority_reasoning AS reasoning,
                recommended_action AS action FROM emails WHERE id = 'p1'`,
      )
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      status: 'done',
      at: FIXED_NOW_SEC,
      score: 80,
      tier: 'critical',
      reasoning: 'boss asked',
      action: 'reply',
    });
    expect(repo.getEmailsPendingAgent()).toEqual([]);
  });

  // The label-mirror drain is what makes the AI category show up in Gmail. A
  // 'pending' row must drain from ANY folder (the intent survives a disconnect),
  // while the pre-tracking NULL backlog is caught up gradually and only from
  // the inbox.
  it('drains label-pending mail from any folder and NULL-status mail only from the inbox window', () => {
    seedEmail(db, {
      id: 'l-pending-elsewhere',
      folderId: 'f-arch',
      folderPath: 'Archive',
      tags: '|Archive|',
      date: FIXED_NOW_SEC,
      agentStatus: 'done',
      labelStatus: 'pending',
      uid: 11,
    });
    seedEmail(db, { id: 'l-null-inbox', date: FIXED_NOW_SEC - 1, agentStatus: 'done', uid: 12 });
    seedEmail(db, {
      id: 'l-null-elsewhere',
      folderId: 'f-arch2',
      folderPath: 'Later',
      tags: '|Later|',
      date: FIXED_NOW_SEC - 2,
      agentStatus: 'done',
      uid: 13,
    });
    seedEmail(db, { id: 'l-applied', date: FIXED_NOW_SEC - 3, agentStatus: 'done', labelStatus: 'done', uid: 14 });
    seedEmail(db, { id: 'l-not-categorized', date: FIXED_NOW_SEC - 4, uid: 15 });
    seedEmail(db, {
      id: 'l-spam',
      date: FIXED_NOW_SEC - 5,
      tags: '|[Gmail]/Spam|',
      agentStatus: 'done',
      labelStatus: 'pending',
      uid: 16,
    });

    const pending = repo.getEmailsPendingLabel();
    expect(pending.map((e) => e.id)).toEqual(['l-pending-elsewhere', 'l-null-inbox']);
    expect(pending[0]).toMatchObject({ id: 'l-pending-elsewhere', uid: 11, folderId: 'f-arch', tags: '|Archive|' });

    // The NULL-status backlog is additionally bounded by the recent window…
    expect(repo.getEmailsPendingLabel(12, 1).map((e) => e.id)).toEqual(['l-pending-elsewhere']);
    // …but an explicitly pending row is never dropped by the limit ordering.
    expect(repo.getEmailsPendingLabel(1).map((e) => e.id)).toEqual(['l-pending-elsewhere']);
  });

  // The drain mirrors the AI's VERDICT, so the verdict has to reach it. Before
  // this column the drain read categories out of the tag string, where Gmail's
  // `\Important` label also lands — and mirrored our own `Sarv Inbox/Important`
  // label onto mail no AI had ever called important. The three states must stay
  // distinguishable all the way through the query.
  it('hands the drain each row\'s recorded AI verdict, not its tags', () => {
    seedEmail(db, {
      id: 'v-verdict', agentStatus: 'done', labelStatus: 'pending', uid: 21,
      // The tag string claims `important`; the verdict says only `invoice`.
      tags: '|INBOX|important|invoice|', aiCategories: '|invoice|',
    });
    seedEmail(db, {
      id: 'v-cleared', agentStatus: 'done', labelStatus: 'pending', uid: 22,
      date: FIXED_NOW_SEC - 1, tags: '|INBOX|important|', aiCategories: '||',
    });
    seedEmail(db, {
      id: 'v-legacy', agentStatus: 'done', labelStatus: 'pending', uid: 23,
      date: FIXED_NOW_SEC - 2, tags: '|INBOX|important|',
    });

    const byId = new Map(repo.getEmailsPendingLabel().map((e) => [e.id, e]));

    // A real verdict travels verbatim — and does NOT pick up the tag's `important`.
    expect(byId.get('v-verdict')?.aiCategories).toBe('|invoice|');
    // "The AI ran and chose nothing" is the empty sentinel, NOT null: the drain
    // must still reconcile it so a cleared mail loses its stale label.
    expect(byId.get('v-cleared')?.aiCategories).toBe('||');
    // "No verdict recorded" stays null, so the drain can tell it apart from the
    // line above and skip it rather than stripping labels off pre-existing mail.
    expect(byId.get('v-legacy')?.aiCategories).toBeNull();
  });

  describe('recordAiCategories', () => {
    // The ONLY writer of the column. If it silently failed, every newly
    // categorized mail would look legacy and stop being labelled at all.
    it('stores the verdict against the email', () => {
      seedEmail(db, { id: 'r1', agentStatus: 'done', labelStatus: 'pending', uid: 31 });

      repo.recordAiCategories('r1', '|invoice|finance|');

      expect(repo.getEmailsPendingLabel()[0].aiCategories).toBe('|invoice|finance|');
    });

    // A re-categorization REPLACES the verdict; a dropped category has to
    // actually disappear or its label would never be stripped from the server.
    it('overwrites a previous verdict rather than merging', () => {
      seedEmail(db, { id: 'r2', agentStatus: 'done', labelStatus: 'pending', uid: 32 });

      repo.recordAiCategories('r2', '|invoice|finance|');
      repo.recordAiCategories('r2', '|finance|');

      expect(repo.getEmailsPendingLabel()[0].aiCategories).toBe('|finance|');
    });

    // Clearing every category is a real verdict and must be storable as one.
    it('can record an empty verdict without falling back to null', () => {
      seedEmail(db, { id: 'r3', agentStatus: 'done', labelStatus: 'pending', uid: 33 });

      repo.recordAiCategories('r3', '||');

      expect(repo.getEmailsPendingLabel()[0].aiCategories).toBe('||');
    });

    // Writing to an id that no longer exists (mail deleted mid-pipeline) is a
    // no-op, not a throw — the pipeline's finalize step must not die on it.
    it('is a no-op for an unknown email id', () => {
      expect(() => repo.recordAiCategories('gone', '|invoice|')).not.toThrow();
    });
  });

  // THE performance guard for the label drain, and it is a correctness issue in
  // disguise: `label_status` and `agent_status` are late-ALTER columns that sit
  // past the inline bodies, so a row that has to be *visited* costs a walk of
  // its overflow chain. This query used to be a single `OR`, which let SQLite
  // use neither the pending partial index nor the recent-window bound — the V8
  // profiler measured 82.9% of all main-thread JS time in it, on every poll
  // tick, forever, even with nothing to drain. If either branch flips back to a
  // full scan the app freezes again on a large mailbox.
  it('answers both drain branches with an index seek, never a scan of emails', () => {
    const planOf = (sql: string, ...params: Array<number | string>): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(' | ');
    // With an account's own Trash and Spam in it, as the drain runs it.
    const own = conversationFoldersOf([{ path: 'Papierkorb', specialUse: '\\Trash' }, { path: 'INBOX.Junk' }]);

    // Deferred applies: seeks the partial index, so "nothing pending" — the
    // steady state — costs one empty seek rather than 26k record reads.
    const explicitPlan = planOf(labelPendingExplicitSql(own), 12);
    expect(explicitPlan).toContain('idx_emails_label_status');
    expect(explicitPlan).not.toMatch(/SCAN emails/);
    // v72 widened that partial index to (label_status, agent_status, date) so it
    // keeps winning against the new, much wider idx_emails_agent_pipeline —
    // which does not carry label_status and would therefore have to open every
    // categorized record to test it. The free date order is the tie-breaker the
    // planner was choosing the wide index for, so pin it.
    expect(explicitPlan).not.toMatch(/TEMP B-TREE/);

    // Legacy backlog: the date bound must be a RANGE, which is what caps the
    // walk at the newest `recentCount` rows. Which index supplies it is the
    // planner's business — v72 added idx_emails_agent_pipeline(agent_status,
    // date, …), so the bound now arrives as `agent_status=? AND date>?`: the
    // same date range, pre-filtered by status, and still ordered by the index.
    // What must never regress is the SHAPE: a range on date, and no sort.
    const legacyPlan = planOf(labelPendingLegacySql(own), 0, 12);
    expect(legacyPlan).toMatch(/date[>≥]/); // a range bound, not a post-filter
    expect(legacyPlan).toMatch(/SEARCH e /); // `e` is the emails alias — SEARCH, not SCAN
    expect(legacyPlan).not.toMatch(/SCAN emails/);
    // No TEMP B-TREE: the index supplies date order, so the query stops at the
    // LIMIT instead of materializing and sorting every categorized email. This
    // is the assertion that catches a column-order change in that index.
    expect(legacyPlan).not.toMatch(/TEMP B-TREE/);

    // The window floor itself must stay off the records too: it reads the date
    // index only. A correlated form of this was why the bound never pushed down.
    // COVERING is the load-bearing word: it walks date-index entries (stopping
    // at the LIMIT) and never opens a record, so the bodies stay untouched.
    const cutoffPlan = planOf(SQL_LABEL_RECENT_CUTOFF, 500);
    expect(cutoffPlan).toContain('COVERING INDEX idx_emails_date');
  });

  // Splitting the OR into two queries is only safe if the merge preserves
  // newest-first and the cap: the drain applies labels in this order and is
  // rate-bounded per tick, so a mis-merge either re-labels the wrong mail first
  // or blows the Gmail-safe batch size.
  it('merges the two branches newest-first and honours the limit', () => {
    const left = [{ date: 30 }, { date: 10 }];
    const right = [{ date: 20 }, { date: 5 }];

    expect(mergeNewestFirst(left, right, 3).map((r) => r.date)).toEqual([30, 20, 10]);
    expect(mergeNewestFirst(left, right, 99).map((r) => r.date)).toEqual([30, 20, 10, 5]);
    // A zero/negative cap yields nothing rather than the whole backlog.
    expect(mergeNewestFirst(left, right, 0)).toEqual([]);
    expect(mergeNewestFirst([], [], 5)).toEqual([]);
  });

  // Multi-account safety: each account has its own DB and its own backlog. The
  // drain must never mix them, and one account having nothing pending must not
  // suppress the other's work (the two queries run per-storage).
  it('keeps each account’s drain independent', () => {
    const other = newMigratedDb();
    try {
      const otherRepo = new AgentRepository(() => other);
      seedEmail(db, { id: 'a-pending', agentStatus: 'done', labelStatus: 'pending', uid: 1 });
      seedEmail(other, { id: 'b-pending', agentStatus: 'done', labelStatus: 'pending', uid: 2 });

      expect(repo.getEmailsPendingLabel().map((e) => e.id)).toEqual(['a-pending']);
      expect(otherRepo.getEmailsPendingLabel().map((e) => e.id)).toEqual(['b-pending']);

      repo.markLabelDone('a-pending');
      expect(repo.getEmailsPendingLabel()).toEqual([]);
      expect(otherRepo.getEmailsPendingLabel().map((e) => e.id)).toEqual(['b-pending']);
    } finally {
      other.close();
    }
  });

  it('flips label status pending → done through the public markers', () => {
    seedEmail(db, { id: 'lb1', agentStatus: 'done', labelStatus: 'done' });

    repo.markLabelPending('lb1');
    expect(repo.getEmailsPendingLabel().map((e) => e.id)).toEqual(['lb1']);

    repo.markLabelDone('lb1');
    expect(repo.getEmailsPendingLabel()).toEqual([]);
  });

  // The dashboard funnel must agree with the rows: a mismatch here is what
  // makes "0 pending" show while mail is actually stuck.
  //
  // The pending figures are now ELIGIBLE counts — what each phase can actually
  // select — not raw status counts. f1 is awaiting extraction, so it is phase-1
  // work and appears in extractionPending ONLY; it used to be counted as
  // agentPending as well, double-counting one email across both phases and
  // leaving the funnel showing agent work that no agent pass could pick up.
  it('reports pipeline funnel counts that agree with the seeded rows', () => {
    seedEmail(db, { id: 'f1' });
    seedEmail(db, { id: 'f2', extractionStatus: 'done' });
    seedEmail(db, { id: 'f3', extractionStatus: 'done', agentStatus: 'done' });
    seedEmail(db, { id: 'f4', extractionStatus: 'done', agentStatus: 'done' });
    seedEmail(db, { id: 'f-nobody', cleanBody: '', rawBody: '' }); // excluded entirely

    expect(repo.getPipelineStats()).toEqual({
      totalEmails: 4,
      extractionPending: 1,
      extractionDone: 3,
      agentPending: 1, // f2 only — f1 is still phase-1's
      agentDone: 2,
    });
  });

  it('reports zeroed funnel counts on an empty mailbox', () => {
    expect(repo.getPipelineStats()).toEqual({
      totalEmails: 0,
      extractionPending: 0,
      extractionDone: 0,
      agentPending: 0,
      agentDone: 0,
    });
  });

  // The boot path uses getPipelineStatsLite, NOT getPipelineStats: the latter's
  // hasBodyClause forces a full multi-GB body scan that stalled window creation
  // ~13s. The lite variant must count purely off the indexed status columns and
  // read no body content — so it must, unlike getPipelineStats, still count rows
  // that have no body (they carry a status, and the boot line is a raw sanity
  // count). If this ever starts excluding body-less rows, the body scan is back.
  it('lite stats: raw status counts that INCLUDE body-less rows (no body scan)', () => {
    seedEmail(db, { id: 'l1' });                                         // ext pending + agent pending (defaults)
    seedEmail(db, { id: 'l2', extractionStatus: 'done' });              // agent pending
    seedEmail(db, { id: 'l3', extractionStatus: 'done', agentStatus: 'done' });
    seedEmail(db, { id: 'l-nobody', cleanBody: '', rawBody: '' });      // body-less, still 'pending' both phases

    // Raw status counts, no cross-phase gate: agent_status='pending' matches
    // l1, l2 AND l-nobody — the "extraction must be done first" eligibility gate
    // that getPipelineStats applies is deliberately absent here.
    expect(repo.getPipelineStatsLite()).toEqual({
      totalEmails: 4,               // includes the body-less row getPipelineStats drops
      extractionStatusPending: 2,   // l1 AND l-nobody
      agentStatusPending: 3,        // l1, l2 AND l-nobody
    });
  });

  it('lite stats: zeroed on an empty mailbox', () => {
    expect(repo.getPipelineStatsLite()).toEqual({
      totalEmails: 0,
      extractionStatusPending: 0,
      agentStatusPending: 0,
    });
  });

  // Priority list: score DESC then date DESC, unread only, spam/trash never.
  // Showing a trashed or already-read mail in the priority pane is the visible
  // bug this pins.
  it('orders by priority then recency, excluding read and spam/trash copies', () => {
    seedEmail(db, {
      id: 'pr1',
      priorityScore: 90,
      priorityTier: 'high',
      priorityReasoning: 'r1',
      recommendedAction: 'reply',
      subject: 'top',
      from: 'a@x.example',
      fromName: 'A',
      date: FIXED_NOW_SEC - 100,
    });
    seedEmail(db, { id: 'pr2', priorityScore: 90, priorityTier: 'high', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'pr3', priorityScore: 40, priorityTier: 'low', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'pr-none', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'pr-read', priorityScore: 99, tags: '|INBOX|read|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'pr-trash', priorityScore: 99, tags: '|Trash|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'pr-gtrash', priorityScore: 99, tags: '|[Gmail]/Trash|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'pr-spam', priorityScore: 99, tags: '|Spam|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'pr-gspam', priorityScore: 99, tags: '|[Gmail]/Spam|', date: FIXED_NOW_SEC });

    const rows = repo.getEmailsByPriority();
    expect(rows.map((r) => r.id)).toEqual(['pr2', 'pr1', 'pr3']);
    expect(rows[1]).toMatchObject({
      id: 'pr1',
      subject: 'top',
      fromAddress: 'a@x.example',
      fromName: 'A',
      priorityScore: 90,
      priorityTier: 'high',
      priorityReasoning: 'r1',
      recommendedAction: 'reply',
      tags: '|INBOX|',
    });

    expect(repo.getEmailsByPriority(50, 90).map((r) => r.id)).toEqual(['pr2', 'pr1']);
    expect(repo.getEmailsByPriority(1).map((r) => r.id)).toEqual(['pr2']);
    // minScore = 0 is falsy, so the filter is skipped (documented behaviour).
    expect(repo.getEmailsByPriority(50, 0)).toHaveLength(3);
  });
});

describe('AgentRepository — behaviour analysis', () => {
  let db: Database.Database;
  let repo: AgentRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_SEC * 1000);
    ({ db, repo } = newRepo());
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  // The per-sender rates are the core learning signal. They must be derived
  // from the action log (reply_all counts as a reply), capped at 1, and the
  // average response time must ignore implausible gaps (> 7 days) and actions
  // logged BEFORE the mail arrived.
  it('derives read/reply/delete/archive rates and the average response time', () => {
    const sender = 'boss@corp.example';
    seedEmail(db, { id: 'b1', from: sender, date: FIXED_NOW_SEC - 1000 });
    seedEmail(db, { id: 'b2', from: sender, date: FIXED_NOW_SEC - 1000 });
    seedEmail(db, { id: 'b3', from: sender, date: FIXED_NOW_SEC - 1000 });
    seedEmail(db, { id: 'b4', from: sender, date: FIXED_NOW_SEC - 10 * DAY });

    seedAction(db, { id: 'g1', emailId: 'b1', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 900 });
    seedAction(db, { id: 'g2', emailId: 'b2', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 800 });
    seedAction(db, { id: 'g3', emailId: 'b3', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 700 });
    seedAction(db, { id: 'g4', emailId: 'b4', actionType: 'read', sender, timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'g5', emailId: 'b1', actionType: 'reply', sender, timestamp: FIXED_NOW_SEC - 890 });
    seedAction(db, { id: 'g6', emailId: 'b2', actionType: 'reply_all', sender, timestamp: FIXED_NOW_SEC - 790 });
    seedAction(db, { id: 'g7', emailId: 'b3', actionType: 'delete', sender, timestamp: FIXED_NOW_SEC - 690 });
    seedAction(db, { id: 'g8', emailId: 'b3', actionType: 'archive', sender, timestamp: FIXED_NOW_SEC - 680 });

    const pattern = repo.getSenderResponsePattern('BOSS@CORP.EXAMPLE');
    expect(pattern.totalReceived).toBe(4); // 4 read actions
    expect(pattern.readRate).toBe(1);
    expect(pattern.replyRate).toBe(0.5); // reply + reply_all over 4
    expect(pattern.deleteRate).toBe(0.25);
    expect(pattern.archiveRate).toBe(0.25);
    // Only the 6 in-window read/reply gaps count (b4's 10-day gap is dropped):
    // reads 100/200/300 and replies 110/210 over their mails' dates.
    const gaps = [100, 200, 300, 110, 210];
    expect(pattern.avgResponseTimeSec).toBe(
      Math.round(gaps.reduce((sum, g) => sum + g, 0) / gaps.length),
    );
  });

  // An unknown sender must not divide by zero or report NaN rates — the
  // dashboard renders these straight into percentages.
  it('returns a safe zeroed pattern for a sender with no history', () => {
    expect(repo.getSenderResponsePattern('nobody@x.example')).toEqual({
      totalReceived: 1,
      readRate: 0,
      replyRate: 0,
      deleteRate: 0,
      archiveRate: 0,
      avgResponseTimeSec: null,
    });
  });

  // Rates are capped at 1: more archives than reads (mail archived without ever
  // being opened) must not report a 300% archive rate.
  it('caps a rate at 1 when an action outnumbers the reads', () => {
    const sender = 'news@x.example';
    seedAction(db, { id: 'c1', actionType: 'read', sender, timestamp: FIXED_NOW_SEC });
    for (let index = 0; index < 3; index += 1) {
      seedAction(db, { id: `c-a${index}`, actionType: 'archive', sender, timestamp: FIXED_NOW_SEC });
    }
    expect(repo.getSenderResponsePattern(sender).archiveRate).toBe(1);
  });

  // Peak hours drive when the agent is allowed to act. Ordering must be by
  // volume and the list capped at five buckets.
  it('ranks activity hours by volume and caps the list at five', () => {
    const base = dayStart(FIXED_NOW_SEC);
    const busy = base + 9 * 3600;
    for (let index = 0; index < 4; index += 1) {
      seedAction(db, { id: `h-busy${index}`, actionType: 'read', timestamp: busy + index });
    }
    for (const [index, offset] of [1, 3, 5, 7, 11, 13].entries()) {
      seedAction(db, { id: `h-o${index}`, actionType: 'read', timestamp: base + offset * 3600 });
    }

    const hours = repo.getPeakActivityHours();
    expect(hours[0]).toBe(localHour(db, busy)); // dominant bucket first
    expect(hours).toHaveLength(5); // 7 distinct hours seeded, top 5 returned
    expect(new Set(hours).size).toBe(5); // no duplicate buckets
    expect(repo.getPeakActivityHours().every((h) => h >= 0 && h <= 23)).toBe(true);
  });

  // What the AI did on its own is not something the user did: without this an untouched
  // mailbox says "Learned from 8 actions", names busy hours and calls people VIPs or noise.
  it('describes only what the user did, not what the background AI did', async () => {
    const base = dayStart(FIXED_NOW_SEC);
    const [night, noon] = [base + 3 * 3600, base + 12 * 3600];
    for (let index = 0; index < 6; index += 1) {
      seedAction(db, { id: `ai-d${index}`, actionType: 'archive', source: 'agent_auto', sender: 'ai@x.example', timestamp: night });
      seedAction(db, { id: `ai-r${index}`, actionType: 'reply', source: 'agent_auto', sender: 'drafted@x.example', timestamp: night });
    }
    const none = { totalActions: 0, fromHistory: 0, fromLive: 0, uniqueSenders: 0, topActions: [] };
    expect(repo.getLearningSummary()).toEqual(none);
    expect(repo.getPeakActivityHours()).toEqual([]);
    expect(repo.getSenderTiers()).toEqual({ vip: [], noise: [], regular: [] });
    expect((await repo.getActionStats()).topSenders).toEqual([]);

    seedAction(db, { id: 'mine', actionType: 'star', sender: 'me@x.example', timestamp: noon });
    seedAction(db, { id: 'approved', actionType: 'archive', source: 'agent_approved', sender: 'me@x.example', timestamp: noon });
    seedAction(db, { id: 'before', actionType: 'reply', source: 'history', sender: 'old@x.example', timestamp: noon });
    expect(repo.getLearningSummary()).toMatchObject({ totalActions: 3, fromHistory: 1, fromLive: 2, uniqueSenders: 2 });
    expect(repo.getPeakActivityHours()).toEqual([localHour(db, noon)]);
    const stats = await repo.getActionStats();
    expect(stats.topSenders).toEqual([{ email: 'me@x.example', actionCount: 2 }, { email: 'old@x.example', actionCount: 1 }]);
    expect(stats.mostActiveHour).toBe(localHour(db, noon));
    expect(stats.totalActions).toBe(15); // the activity list shows the AI's as well
  });

  it('returns no peak hours when nothing has been logged', () => {
    expect(repo.getPeakActivityHours()).toEqual([]);
  });

  // Tiering is what mutes noise and protects VIPs. A sender the user has ever
  // replied to must NEVER be classified as noise, no matter how much of their
  // mail gets deleted.
  it('classifies VIPs by reply volume and noise by deletes-without-any-reply', () => {
    for (let index = 0; index < 3; index += 1) {
      seedAction(db, { id: `v${index}`, actionType: 'reply', sender: 'vip@x.example', timestamp: FIXED_NOW_SEC });
    }
    seedAction(db, { id: 'v-thin', actionType: 'reply', sender: 'sometimes@x.example', timestamp: FIXED_NOW_SEC });
    for (let index = 0; index < 5; index += 1) {
      seedAction(db, { id: `n${index}`, actionType: 'delete', sender: 'noise@x.example', timestamp: FIXED_NOW_SEC });
    }
    for (let index = 0; index < 5; index += 1) {
      seedAction(db, { id: `nr${index}`, actionType: 'spam', sender: 'sometimes@x.example', timestamp: FIXED_NOW_SEC });
    }
    for (let index = 0; index < 4; index += 1) {
      seedAction(db, { id: `t${index}`, actionType: 'archive', sender: 'thin@x.example', timestamp: FIXED_NOW_SEC });
    }

    expect(repo.getSenderTiers()).toEqual({
      vip: ['vip@x.example'],
      noise: ['noise@x.example'], // 'sometimes@' is spared: they got a reply once
      regular: [],
    });
  });

  // predictAction gates auto-actions. Too little data → no prediction at all;
  // with enough data the confidence must scale with volume so 3 samples never
  // look as certain as 20.
  it('predicts nothing below the sample floor and scales confidence with volume', () => {
    const sender = 'rep@x.example';
    for (let index = 0; index < 2; index += 1) {
      seedAction(db, { id: `pa-r${index}`, actionType: 'read', sender, timestamp: FIXED_NOW_SEC });
    }
    expect(repo.predictAction(sender)).toBeNull(); // 2 reads < 3

    for (let index = 2; index < 6; index += 1) {
      seedAction(db, { id: `pa-r${index}`, actionType: 'read', sender, timestamp: FIXED_NOW_SEC });
    }
    for (let index = 0; index < 6; index += 1) {
      seedAction(db, { id: `pa-p${index}`, actionType: 'reply', sender, timestamp: FIXED_NOW_SEC });
    }

    const prediction = repo.predictAction(sender);
    const pattern = repo.getSenderResponsePattern(sender);
    expect(prediction).toEqual({
      action: 'reply',
      confidence: Math.round(pattern.replyRate * Math.min(1, pattern.totalReceived / 20) * 100) / 100,
    });
    expect(repo.predictAction('unknown@x.example')).toBeNull();
  });

  // With reads only, the weighted read rate wins — the agent should propose
  // "just read it", not a destructive action.
  it('falls back to the read action when there is no stronger signal', () => {
    for (let index = 0; index < 4; index += 1) {
      seedAction(db, { id: `ro${index}`, actionType: 'read', sender: 'ro@x.example', timestamp: FIXED_NOW_SEC });
    }
    expect(repo.predictAction('ro@x.example')).toEqual({ action: 'read', confidence: 0.1 });
  });
});

describe('AgentRepository — behaviour intelligence signals', () => {
  let db: Database.Database;
  let repo: AgentRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_SEC * 1000);
    ({ db, repo } = newRepo());
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  // "Curiosity noise" = opened then binned within seconds. The gap window must
  // be inclusive at both ends, must ignore a delete that happened BEFORE the
  // read, and must count each email once however many deletes it collected.
  it('counts read-then-deleted-fast per email with an inclusive gap window', () => {
    const sender = 'promo@x.example';
    const base = FIXED_NOW_SEC - DAY;
    seedEmail(db, { id: 'f1' });
    seedEmail(db, { id: 'f2' });
    seedEmail(db, { id: 'f3' });
    seedEmail(db, { id: 'f4' });

    seedAction(db, { id: 'k1', emailId: 'f1', actionType: 'read', sender, timestamp: base });
    seedAction(db, { id: 'k2', emailId: 'f1', actionType: 'delete', sender, timestamp: base + 10 });
    seedAction(db, { id: 'k3', emailId: 'f1', actionType: 'spam', sender, timestamp: base + 5 }); // same email
    seedAction(db, { id: 'k4', emailId: 'f2', actionType: 'read', sender, timestamp: base });
    seedAction(db, { id: 'k5', emailId: 'f2', actionType: 'delete', sender, timestamp: base + 11 }); // too slow
    seedAction(db, { id: 'k6', emailId: 'f3', actionType: 'read', sender, timestamp: base + 100 });
    seedAction(db, { id: 'k7', emailId: 'f3', actionType: 'delete', sender, timestamp: base + 50 }); // before the read
    seedAction(db, { id: 'k8', emailId: 'f4', actionType: 'read', sender, timestamp: base });
    seedAction(db, { id: 'k9', emailId: 'f4', actionType: 'archive', sender, timestamp: base + 1 }); // not a delete

    expect(repo.getReadThenDeletedFast(sender, 10)).toBe(1);
    expect(repo.getReadThenDeletedFast(sender, 11)).toBe(2); // f2 now inside the window
    // `since` filters on the READ timestamp and is inclusive.
    expect(repo.getReadThenDeletedFast(sender, 11, base)).toBe(2);
    expect(repo.getReadThenDeletedFast(sender, 11, base + 1)).toBe(0);
    expect(repo.getReadThenDeletedFast('nobody@x.example')).toBe(0);
  });

  // "Read and kept" = the user opened it and deliberately left it in the inbox.
  // Age is a strict > comparison and any later delete/archive/spam disqualifies
  // the mail, else the signal would call archived mail "kept".
  it('counts read-and-kept inbox mail past a strict age threshold', () => {
    const sender = 'keep@x.example';
    seedEmail(db, { id: 'g1', tags: '|INBOX|' });
    seedEmail(db, { id: 'g2', tags: '|INBOX|' });
    seedEmail(db, { id: 'g3', tags: '|Archive|' });
    seedEmail(db, { id: 'g4', tags: '|INBOX|' });

    seedAction(db, { id: 'q1', emailId: 'g1', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 4 * DAY });
    seedAction(db, { id: 'q2', emailId: 'g2', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 3 * DAY }); // exactly the threshold
    seedAction(db, { id: 'q3', emailId: 'g3', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 4 * DAY }); // not in inbox
    seedAction(db, { id: 'q4', emailId: 'g4', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 4 * DAY });
    seedAction(db, { id: 'q5', emailId: 'g4', actionType: 'archive', sender, timestamp: FIXED_NOW_SEC - DAY });

    expect(repo.getReadAndKeptCount(sender)).toBe(1); // only g1 (g2 sits exactly ON 3 days)
    expect(repo.getReadAndKeptCount(sender, 3 * DAY - 1)).toBe(2);
    expect(repo.getReadAndKeptCount(sender, 3 * DAY - 1, FIXED_NOW_SEC - 3 * DAY)).toBe(1); // since window
    expect(repo.getReadAndKeptCount('nobody@x.example')).toBe(0);
  });

  // Directionality answers "who initiates". Mail must only count when the
  // counterpart is actually on the To line, so unrelated mail from the same
  // sender to someone else never inflates the relationship.
  it('splits inbound vs outbound mail and averages the user\'s reply time', () => {
    const sender = 'client@corp.example';
    const user = 'me@mine.example';
    seedEmail(db, { id: 'd1', from: sender, to: user, date: FIXED_NOW_SEC - 500 });
    seedEmail(db, { id: 'd2', from: sender, to: `Team <${user}>`, date: FIXED_NOW_SEC - 400 });
    seedEmail(db, { id: 'd3', from: user, to: sender, date: FIXED_NOW_SEC - 300 });
    seedEmail(db, { id: 'd4', from: sender, to: 'someone-else@x.example', date: FIXED_NOW_SEC - 200 });
    seedEmail(db, { id: 'd5', from: 'other@x.example', to: user, date: FIXED_NOW_SEC - 100 });

    seedAction(db, { id: 'dr1', emailId: 'd1', actionType: 'reply', sender, timestamp: FIXED_NOW_SEC - 400 });
    seedAction(db, { id: 'dr2', emailId: 'd2', actionType: 'reply_all', sender, timestamp: FIXED_NOW_SEC - 200 });

    expect(repo.getSenderDirectionality(sender, user)).toEqual({
      inbound: 2,
      outbound: 1,
      avgInboundReplyTimeSec: Math.round((100 + 200) / 2),
    });
  });

  it('reports zeroed directionality for a stranger', () => {
    expect(repo.getSenderDirectionality('nobody@x.example', 'me@mine.example')).toEqual({
      inbound: 0,
      outbound: 0,
      avgInboundReplyTimeSec: null,
    });
  });

  // Thread participation decides whether a reply is expected from the user.
  // userStarted must be exact (it flips "waiting on them" vs "waiting on us").
  it('summarises the user\'s role in a thread', () => {
    const user = 'me@mine.example';
    seedEmail(db, { id: 'tp1', threadId: 'th1', from: 'Them@corp.example', date: FIXED_NOW_SEC - 300 });
    seedEmail(db, { id: 'tp2', threadId: 'th1', from: user, date: FIXED_NOW_SEC - 200 });
    seedEmail(db, { id: 'tp3', threadId: 'th1', from: 'third@corp.example', date: FIXED_NOW_SEC - 100 });
    seedEmail(db, { id: 'tp4', threadId: 'th2', from: user, date: FIXED_NOW_SEC - 50 });

    expect(repo.getThreadParticipation('th1', 'ME@MINE.EXAMPLE')).toEqual({
      participantCount: 3,
      userMessageCount: 1,
      totalMessages: 3,
      userStarted: false,
      lastActivityAt: FIXED_NOW_SEC - 100,
    });
    expect(repo.getThreadParticipation('th2', user).userStarted).toBe(true);
  });

  it('returns an empty participation summary for an unknown thread', () => {
    expect(repo.getThreadParticipation('ghost', 'me@mine.example')).toEqual({
      participantCount: 0,
      userMessageCount: 0,
      totalMessages: 0,
      userStarted: false,
      lastActivityAt: 0,
    });
  });

  // Burst detection escalates a sender who mails 3+ times in an hour. The
  // window is inclusive on both ends and must never count future-dated mail.
  it('counts a sender burst inside an inclusive window and ignores future mail', () => {
    const sender = 'urgent@corp.example';
    seedEmail(db, { id: 'br1', from: sender, date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'br2', from: 'URGENT@CORP.EXAMPLE', date: FIXED_NOW_SEC - 1800 });
    seedEmail(db, { id: 'br3', from: sender, date: FIXED_NOW_SEC - 3600 }); // exactly on the edge
    seedEmail(db, { id: 'br4', from: sender, date: FIXED_NOW_SEC - 3601 }); // just outside
    seedEmail(db, { id: 'br5', from: sender, date: FIXED_NOW_SEC + 10 }); // clock-skewed future mail

    expect(repo.getSenderBurstCount(sender)).toBe(3);
    expect(repo.getSenderBurstCount(sender, 3601)).toBe(4);
    expect(repo.getSenderBurstCount('quiet@x.example')).toBe(0);
  });

  // A routine sender (nightly report) must be recognised so it never triggers
  // "unusual activity". Under 5 samples there is not enough evidence to claim
  // a routine at all.
  it('detects a routine send hour and refuses to guess below five samples', () => {
    const sender = 'reports@corp.example';
    const slot = dayStart(FIXED_NOW_SEC) + 6 * 3600;
    for (let index = 0; index < 4; index += 1) {
      seedEmail(db, { id: `rt${index}`, from: sender, date: slot - index * DAY });
    }
    expect(repo.getSenderRoutinePattern(sender)).toEqual({ isRoutine: false, avgHour: null });

    for (let index = 4; index < 7; index += 1) {
      seedEmail(db, { id: `rt${index}`, from: sender, date: slot - index * DAY });
    }
    expect(repo.getSenderRoutinePattern('REPORTS@CORP.EXAMPLE')).toEqual({
      isRoutine: true,
      avgHour: localHour(db, slot),
    });
  });

  it('reports a scattered sender as not routine', () => {
    const sender = 'human@corp.example';
    const base = dayStart(FIXED_NOW_SEC);
    const offsets = [0, 6, 12, 18, 23, 9];
    offsets.forEach((offset, index) => {
      seedEmail(db, { id: `sc${index}`, from: sender, date: base - index * DAY + offset * 3600 });
    });

    const hours = offsets.map((offset, index) => localHour(db, base - index * DAY + offset * 3600));
    const expectedAvg = Math.round(hours.reduce((sum, h) => sum + h, 0) / hours.length);
    expect(repo.getSenderRoutinePattern(sender)).toEqual({ isRoutine: false, avgHour: expectedAvg });
  });

  // Mail older than the 30-day window must not feed the routine model at all —
  // a sender who used to be nightly and stopped should read as "no data".
  it('ignores mail older than the 30-day routine window', () => {
    const sender = 'stale@corp.example';
    const slot = dayStart(FIXED_NOW_SEC) - 40 * DAY + 6 * 3600;
    for (let index = 0; index < 6; index += 1) {
      seedEmail(db, { id: `st${index}`, from: sender, date: slot - index * DAY });
    }
    expect(repo.getSenderRoutinePattern(sender)).toEqual({ isRoutine: false, avgHour: null });
  });

  // getSenderSignalData is the batched call the pipeline actually uses. Every
  // field must equal what the individual query returns, otherwise the batched
  // path and the dashboard disagree about the same sender.
  it('batches every sender signal consistently with the individual queries', () => {
    const sender = 'signal@corp.example';
    const user = 'me@mine.example';
    seedEmail(db, { id: 's1', from: sender, to: user, tags: '|INBOX|', date: FIXED_NOW_SEC - 10 * DAY });
    seedEmail(db, { id: 's2', from: sender, to: user, tags: '|INBOX|', date: FIXED_NOW_SEC - 9 * DAY });
    seedEmail(db, { id: 's3', from: user, to: sender, tags: '|Sent|', date: FIXED_NOW_SEC - 8 * DAY });
    seedEmail(db, { id: 's-old', from: sender, to: user, date: FIXED_NOW_SEC - 200 * DAY });

    seedAction(db, { id: 'sa1', emailId: 's1', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 10 * DAY + 60 });
    seedAction(db, { id: 'sa2', emailId: 's1', actionType: 'reply', sender, timestamp: FIXED_NOW_SEC - 10 * DAY + 120 });
    seedAction(db, { id: 'sa3', emailId: 's2', actionType: 'read', sender, timestamp: FIXED_NOW_SEC - 9 * DAY + 30 });
    seedAction(db, { id: 'sa4', emailId: 's2', actionType: 'archive', sender, timestamp: FIXED_NOW_SEC - DAY });
    seedAction(db, { id: 'sa5', emailId: 's2', actionType: 'reply_all', sender, timestamp: FIXED_NOW_SEC - 8 * DAY });

    const ninetyDaysAgo = FIXED_NOW_SEC - 90 * DAY;
    const signals = repo.getSenderSignalData(sender, user);
    const directionality = repo.getSenderDirectionality(sender, user);

    expect(signals).toEqual({
      readThenDeletedFast: repo.getReadThenDeletedFast(sender, 10, ninetyDaysAgo),
      readThenReplied: 2, // reply + reply_all inside the window
      readAndKept: repo.getReadAndKeptCount(sender, 259200, ninetyDaysAgo),
      readAndArchived: 1,
      unreadOld: 0,
      totalFromSender: 2, // s-old is outside the 90-day window
      replyCount: 2,
      avgReplyTimeSec: directionality.avgInboundReplyTimeSec,
      inbound: directionality.inbound,
      outbound: directionality.outbound,
      isRoutine: repo.getSenderRoutinePattern(sender).isRoutine,
      burstCount: repo.getSenderBurstCount(sender, 3600),
      lastInteractionAt: FIXED_NOW_SEC - DAY,
    });
  });

  it('returns null lastInteractionAt for a sender with no logged actions', () => {
    expect(repo.getSenderSignalData('nobody@x.example', 'me@mine.example')).toMatchObject({
      readThenDeletedFast: 0,
      readThenReplied: 0,
      readAndKept: 0,
      totalFromSender: 0,
      lastInteractionAt: null,
    });
  });
});

describe('AgentRepository — sender memory (writing style)', () => {
  let db: Database.Database;
  let repo: AgentRepository;
  const user = 'me@mine.example';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_SEC * 1000);
    ({ db, repo } = newRepo());
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  // The drafted reply copies the user's own greeting/closing/tone for THAT
  // person. Reading it from the wrong mail (inbound instead of sent) would make
  // the agent imitate the counterpart instead of the user.
  it('extracts greeting, closing and tone from the user\'s own sent mail', () => {
    seedEmail(db, {
      id: 'sm1',
      from: user,
      to: `Bob <bob@corp.example>`,
      tags: '|Sent|',
      date: FIXED_NOW_SEC,
      cleanBody: '<p>Dear Bob,</p>\nCould you sign the SOW?\nSincerely,\nMe',
    });

    expect(repo.buildSenderMemory('bob@corp.example', user)).toEqual({
      greeting: 'Dear Bob,', // HTML stripped before the first line is read
      closing: 'Sincerely,',
      tone: 'formal',
    });
  });

  // Breaks: a line of the message is learned as the sign-off, cut in the middle, though an
  // older mail to the same person has a real one.
  it('passes over a sentence that only starts like a greeting or a sign-off', () => {
    const mail = { from: user, to: 'bob@corp.example', tags: '|Sent|' };
    seedEmail(db, { ...mail, id: 'sm-new', date: FIXED_NOW_SEC, cleanBody: 'Hello I read the contract you sent me on Monday\nThanks, I will check and come back to you' });
    seedEmail(db, { ...mail, id: 'sm-old', date: FIXED_NOW_SEC - 60, cleanBody: 'Hi Bob, thanks for the draft\nIt looks good.\nBest regards,\nMe' });
    expect(repo.buildSenderMemory('bob@corp.example', user)).toMatchObject({ greeting: 'Hi Bob,', closing: 'Best regards,' });
  });

  // Breaks: an Outlook-shaped body's stylesheet text became the "first line"
  // and the greeting was lost — the old tag regex removed the tags around the
  // CSS but kept the CSS itself.
  it('reads the greeting past a <style> block in an HTML body', () => {
    seedEmail(db, {
      id: 'sm-style',
      from: user,
      to: 'bob@corp.example',
      tags: '|Sent|',
      date: FIXED_NOW_SEC,
      cleanBody: '<style>p.MsoNormal{margin:0cm}</style >\n<p>Hi Bob,</p>\nCould you sign the SOW?\n<p>Best regards,</p>\nMe',
    });

    expect(repo.buildSenderMemory('bob@corp.example', user)).toEqual({
      greeting: 'Hi Bob,',
      closing: 'Best regards,',
      tone: 'brief',
    });
  });

  // Breaks: the sign-off after a CDATA section the user wrote about is not found.
  it('reads the sign-off after a CDATA section in the words of a mail', () => {
    seedEmail(db, {
      id: 'sm-cdata', from: user, to: 'bob@corp.example', tags: '|Sent|', date: FIXED_NOW_SEC,
      cleanBody: 'Hi Bob,\nit has <![CDATA[<b><style>]]> in it.\nBest regards,\nMe',
    });
    expect(repo.buildSenderMemory('bob@corp.example', user)).toMatchObject({ greeting: 'Hi Bob,', closing: 'Best regards,' });
  });

  // Breaks: the user's greeting is learned with raw entities ("Hi Bob &amp;
  // Ann,") and the drafter copies them into a reply. The regex never decoded.
  it('decodes the entities of an HTML body once', () => {
    const written = (to: string, cleanBody: string) => seedEmail(db, { id: `sm-${to}`, from: user, to, tags: '|Sent|', date: FIXED_NOW_SEC, cleanBody });
    written('bob@corp.example', '<p>Hi Bob &amp; Ann,</p>\nPlease review.\n<p>Thanks &amp; regards,</p>');
    written('eve@corp.example', '<p>Hi Bob &amp;amp; Ann,</p>');

    expect(repo.buildSenderMemory('bob@corp.example', user)).toMatchObject({
      greeting: 'Hi Bob & Ann,',
      closing: 'Thanks & regards,',
    });
    expect(repo.buildSenderMemory('eve@corp.example', user).greeting).toBe('Hi Bob &amp; Ann,');
  });

  // Breaks: plain-text sent mail — the normal case — loses every word between
  // a bare "<" and a later ">", which the regex took for a tag.
  it('keeps a "<" that opens no tag in a plain-text body', () => {
    seedEmail(db, {
      id: 'sm-lt',
      from: user,
      to: 'bob@corp.example',
      tags: '|Sent|',
      date: FIXED_NOW_SEC,
      cleanBody: 'Hi Bob <3 > Ann, how are you\nThanks,\nMe',
    });

    expect(repo.buildSenderMemory('bob@corp.example', user).greeting)
      .toBe('Hi Bob <3 > Ann,');
  });

  // Mixed registers cancel out to 'brief' — pinned because a "Hi <name>," open
  // with a "Best regards," close counts as BOTH, and the drafter must then fall
  // back rather than guess.
  it('reports a mixed-register mail as brief', () => {
    seedEmail(db, {
      id: 'sm1b',
      from: user,
      to: 'bob@corp.example',
      tags: '|Sent|',
      date: FIXED_NOW_SEC,
      cleanBody: 'Hi Bob,\nCould you sign the SOW?\nBest regards,\nMe',
    });

    expect(repo.buildSenderMemory('bob@corp.example', user)).toEqual({
      greeting: 'Hi Bob,',
      closing: 'Best regards,',
      tone: 'brief',
    });
  });

  it('reads casual tone and tolerates mail with no greeting or closing', () => {
    seedEmail(db, {
      id: 'sm2',
      from: user,
      to: 'pal@corp.example',
      tags: '|[Gmail]/Sent Mail|',
      date: FIXED_NOW_SEC,
      cleanBody: 'yo, lol that demo!\nhaha',
    });

    expect(repo.buildSenderMemory('pal@corp.example', user)).toEqual({
      greeting: null,
      closing: null,
      tone: 'casual',
    });
  });

  it('falls back to a "brief" tone when neither register dominates', () => {
    seedEmail(db, {
      id: 'sm3',
      from: user,
      to: 'terse@corp.example',
      tags: '|Sent Items|',
      date: FIXED_NOW_SEC,
      cleanBody: 'Done.',
    });

    expect(repo.buildSenderMemory('terse@corp.example', user)).toEqual({
      greeting: null,
      closing: null,
      tone: 'brief',
    });
  });

  // No sent history → all-null memory, so the drafter falls back to defaults
  // instead of inventing a style. Blank bodies must not crash the extractor.
  it('returns an empty memory when there is no sent history (and skips blank bodies)', () => {
    expect(repo.buildSenderMemory('stranger@corp.example', user)).toEqual({
      greeting: null,
      closing: null,
      tone: null,
    });

    seedEmail(db, {
      id: 'sm4',
      from: user,
      to: 'blank@corp.example',
      tags: '|Sent|',
      date: FIXED_NOW_SEC,
      cleanBody: '   ',
    });
    seedEmail(db, {
      id: 'sm5',
      from: user,
      to: 'blank@corp.example',
      tags: '|Sent|',
      date: FIXED_NOW_SEC - 10,
      cleanBody: '<div></div>',
    });
    expect(repo.buildSenderMemory('blank@corp.example', user)).toEqual({
      greeting: null,
      closing: null,
      tone: 'brief',
    });
  });

  // Inbound mail from the same person must be ignored: only |Sent|-tagged mail
  // is the user's own writing.
  it('ignores inbound mail when building memory', () => {
    seedEmail(db, {
      id: 'sm6',
      from: 'bob@corp.example',
      to: user,
      tags: '|INBOX|',
      date: FIXED_NOW_SEC,
      cleanBody: 'Dear Me,\nPlease advise.\nSincerely,\nBob',
    });

    expect(repo.buildSenderMemory('bob@corp.example', user)).toEqual({
      greeting: null,
      closing: null,
      tone: null,
    });
  });

  // Memory is persisted onto sender_stats. key_context must survive a later
  // memory refresh that does not carry one (COALESCE), else the user's manual
  // context note is wiped by the next automatic pass.
  it('persists memory onto sender_stats and preserves an existing key_context', () => {
    seedSenderStats(db, { email: 'bob@corp.example', keyContext: 'signed 3-year deal' });

    repo.saveSenderMemory('BOB@CORP.EXAMPLE', { greeting: 'Hi Bob,', closing: 'Best,', tone: 'formal' });

    const row = db
      .prepare(
        `SELECT greeting, closing, tone, key_context AS keyContext, memory_updated_at AS updatedAt
         FROM sender_stats WHERE email = 'bob@corp.example'`,
      )
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      greeting: 'Hi Bob,',
      closing: 'Best,',
      tone: 'formal',
      keyContext: 'signed 3-year deal',
      updatedAt: FIXED_NOW_SEC,
    });

    repo.saveSenderMemory('bob@corp.example', {
      greeting: null,
      closing: null,
      tone: 'casual',
      keyContext: 'renewal due',
    });
    expect(
      (db.prepare("SELECT key_context AS k FROM sender_stats WHERE email = 'bob@corp.example'").get() as { k: string }).k,
    ).toBe('renewal due');
  });

  // saveSenderMemory is UPDATE-only: with no sender_stats row it writes nothing
  // (pinned so a future INSERT-or-update is a deliberate change).
  it('writes nothing when the sender has no sender_stats row', () => {
    expect(() =>
      repo.saveSenderMemory('ghost@corp.example', { greeting: 'Hi', closing: null, tone: 'brief' }),
    ).not.toThrow();
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM sender_stats').get() as { c: number }).c,
    ).toBe(0);
  });

  // The bulk build only visits contacts the user has actually written to or
  // replied to; anyone else is not worth an LLM-facing style profile.
  it('builds memories only for contacts with sent/replied history', () => {
    seedSenderStats(db, { email: 'bob@corp.example', sentToCount: 4 });
    seedSenderStats(db, { email: 'carol@corp.example', repliedCount: 2 });
    seedSenderStats(db, { email: 'dave@corp.example' }); // never written to
    // Written to, but no sent mail survives in the DB → no memory to save, so
    // the contact must be skipped instead of stamped with an empty style.
    seedSenderStats(db, { email: 'erin@corp.example', sentToCount: 2 });

    seedEmail(db, {
      id: 'bm1',
      from: user,
      to: 'bob@corp.example',
      tags: '|Sent|',
      date: FIXED_NOW_SEC,
      cleanBody: 'Hi Bob,\nThanks,\nMe',
    });
    seedEmail(db, {
      id: 'bm2',
      from: user,
      to: 'carol@corp.example',
      tags: '|Sent|',
      date: FIXED_NOW_SEC,
      cleanBody: 'Hey Carol,\nCheers,\nMe',
    });

    expect(repo.buildAllSenderMemories(user)).toBe(2);
    const stored = db
      .prepare('SELECT email, greeting FROM sender_stats WHERE greeting IS NOT NULL ORDER BY email')
      .all() as { email: string; greeting: string }[];
    expect(stored).toEqual([
      { email: 'bob@corp.example', greeting: 'Hi Bob,' },
      { email: 'carol@corp.example', greeting: 'Hey Carol,' },
    ]);
  });

  it('builds nothing when no contact has sent history', () => {
    seedSenderStats(db, { email: 'dave@corp.example' });
    expect(repo.buildAllSenderMemories(user)).toBe(0);
  });
});

describe('AgentRepository — category/action correlation', () => {
  let db: Database.Database;
  let repo: AgentRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_SEC * 1000);
    ({ db, repo } = newRepo());
    // The migrations SEED the built-in AI categories. Clearing them keeps these
    // assertions about exactly the categories the test defines.
    db.prepare('DELETE FROM ai_category_definitions').run();
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  // "80% of needs_response mail gets a reply" is what unlocks auto-actions. The rate
  // is of EMAILS, not of log rows: starring and replying to one email is one email.
  // Passive actions (open/unread/unstar/unimportant) are not decisions, so they are
  // never reported, but the email they were taken on still counts.
  it('rates each real action against all the emails acted on in the category', () => {
    seedCategory(db, { slug: 'needs_response', name: 'Needs response' });
    seedEmail(db, { id: 'cc1', tags: '|INBOX|needs_response|' });
    seedEmail(db, { id: 'cc2', tags: '|INBOX|needs_response|' });
    seedEmail(db, { id: 'cc3', tags: '|INBOX|newsletter|' });

    seedAction(db, { id: 'ca1', emailId: 'cc1', actionType: 'reply', timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'ca2', emailId: 'cc2', actionType: 'reply', timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'ca3', emailId: 'cc2', actionType: 'archive', timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'ca4', emailId: 'cc2', actionType: 'open', timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'ca5', emailId: 'cc3', actionType: 'delete', timestamp: FIXED_NOW_SEC });

    expect(repo.getCategoryActionCorrelation('needs_response')).toEqual([
      { action: 'reply', count: 2, rate: 1 },
      { action: 'archive', count: 1, rate: 0.5 },
    ]);
    expect(repo.getCategoryActionCorrelation('unknown_category')).toEqual([]);
  });

  // The tag match is an exact |slug| substring, so a slug that is a prefix of
  // another must not borrow its actions.
  it('matches the category tag exactly, not as a prefix', () => {
    seedEmail(db, { id: 'cx1', tags: '|INBOX|newsletter_promo|' });
    seedAction(db, { id: 'cy1', emailId: 'cx1', actionType: 'delete', timestamp: FIXED_NOW_SEC });

    expect(repo.getCategoryActionCorrelation('newsletter')).toEqual([]);
    expect(repo.getCategoryActionCorrelation('newsletter_promo')).toEqual([
      { action: 'delete', count: 1, rate: 1 },
      { action: 'read', count: 1, rate: 1 }, // deleted unopened
    ]);
  });

  // A hostile category slug is bound as a parameter and concatenated inside
  // instr(), so it can never break out into SQL.
  it('treats a hostile category slug as literal text', () => {
    seedEmail(db, { id: 'cz1', tags: '|INBOX|promo|' });
    seedAction(db, { id: 'cz-a', emailId: 'cz1', actionType: 'delete', timestamp: FIXED_NOW_SEC });

    expect(repo.getCategoryActionCorrelation("');DROP TABLE user_action_log;--")).toEqual([]);
    expect(repo.getCategoryActionCorrelation('%')).toEqual([]); // no wildcard semantics in instr()
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM user_action_log').get() as { c: number }).c,
    ).toBe(1);
  });

  // Only enabled categories with a strong enough dominant action are surfaced;
  // a weak signal must not be promoted into an auto-action hint.
  it('surfaces only enabled categories whose dominant action clears 0.3', () => {
    seedCategory(db, { slug: 'strong' });
    seedCategory(db, { slug: 'weak' });
    seedCategory(db, { slug: 'disabled', enabled: 0 });

    seedEmail(db, { id: 'gc1', tags: '|INBOX|strong|' });
    seedAction(db, { id: 'gs1', emailId: 'gc1', actionType: 'reply', timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'gs2', emailId: 'gc1', actionType: 'reply', timestamp: FIXED_NOW_SEC + 1 });

    for (let index = 0; index < 5; index += 1) {
      seedEmail(db, { id: `gw${index}`, tags: '|INBOX|weak|' });
      seedAction(db, { id: `gw-o${index}`, emailId: `gw${index}`, actionType: index === 0 ? 'archive' : 'open', timestamp: FIXED_NOW_SEC });
    }

    seedEmail(db, { id: 'gc3', tags: '|INBOX|disabled|' });
    seedAction(db, { id: 'gd1', emailId: 'gc3', actionType: 'delete', timestamp: FIXED_NOW_SEC });

    expect(repo.getAllCategoryCorrelations()).toEqual({
      strong: [{ action: 'reply', rate: 1, samples: 1 }],
    });
  });

  // Breaks: reading a newsletter every day teaches the agent to mark newsletters read,
  // so the mail the user reads most stops showing as unread (1.5.4 and before).
  it('never learns "read" from mail the user read, only from mail cleared unopened', () => {
    seedCategory(db, { slug: 'read_daily' });
    seedCategory(db, { slug: 'cleared' });
    for (let index = 0; index < 6; index += 1) {
      seedEmail(db, { id: `rd${index}`, tags: '|INBOX|read|read_daily|' });
      seedAction(db, { id: `rd-r${index}`, emailId: `rd${index}`, actionType: 'read', timestamp: FIXED_NOW_SEC });
      seedEmail(db, { id: `cl${index}`, tags: '|Archive|cleared|' });
      seedAction(db, { id: `cl-a${index}`, emailId: `cl${index}`, actionType: index < 3 ? 'archive' : 'delete', timestamp: FIXED_NOW_SEC });
      // One of them was opened first: that one was not cleared unopened.
      if (index === 0) seedAction(db, { id: 'cl-o', emailId: 'cl0', actionType: 'open', timestamp: FIXED_NOW_SEC - 5 });
    }
    const habits = repo.getAllCategoryCorrelations();
    expect(habits.read_daily).toBeUndefined();
    expect(habits.cleared[0]).toEqual({ action: 'read', rate: 0.83, samples: 5 });
  });

  // Breaks: the agent takes its own archiving for the user's wish and does more of it.
  it('never learns from what the agent did by itself', () => {
    seedCategory(db, { slug: 'own' });
    seedEmail(db, { id: 'own1', tags: '|Archive|own|' });
    db.prepare(`INSERT INTO user_action_log (id, email_id, thread_id, action_type, source, sender_address, timestamp)
      VALUES ('own-a', 'own1', 't', 'archive', 'agent_auto', 'a@x.example', ?), ('own-b', 'own1', 't', 'archive', 'agent_approved', 'a@x.example', ?)`).run(FIXED_NOW_SEC, FIXED_NOW_SEC);
    expect(repo.getCategoryActionCorrelation('own')).toEqual([]);
    expect(repo.getAllCategoryCorrelations()).toEqual({});
  });

  // Breaks: the learning run at the next launch finds the mail the agent marked read or
  // archived and takes it for the user's doing: a habit the user taught fades after each
  // automatic mark (they get marked no more), or automatic archiving feeds itself.
  it('does not take what the agent left behind for the user, after the history is read', () => {
    seedCategory(db, { slug: 'promo' });
    seedCategory(db, { slug: 'agent_only' });
    const byAgent = (emailId: string, actionType: string) =>
      seedAction(db, { id: `auto-${actionType}-${emailId}`, emailId, actionType, source: 'agent_auto', timestamp: FIXED_NOW_SEC - 5 });
    for (let index = 0; index < 8; index += 1) {
      const marked = index >= 5; // the agent marked three of them read before the user archived them
      seedEmail(db, { id: `pr${index}`, tags: marked ? '|Archive|read|promo|' : '|Archive|promo|' });
      if (marked) byAgent(`pr${index}`, 'read');
      seedAction(db, { id: `pr-a${index}`, emailId: `pr${index}`, actionType: 'archive', timestamp: FIXED_NOW_SEC });
      seedEmail(db, { id: `ag${index}`, tags: '|Archive|read|agent_only|' });
      byAgent(`ag${index}`, 'archive');
      byAgent(`ag${index}`, 'read');
    }
    const taught = [{ action: 'archive', rate: 1, samples: 8 }, { action: 'read', rate: 1, samples: 5 }];
    expect(repo.getAllCategoryCorrelations()).toEqual({ promo: taught });
    expect(repo.backfillFromHistory().actionsCreated).toBeGreaterThan(0);
    expect(repo.getAllCategoryCorrelations()).toEqual({ promo: taught });
    // The user took the mark back on one of them: they do want to see such mail.
    seedAction(db, { id: 'pr-u', emailId: 'pr5', actionType: 'unread', timestamp: FIXED_NOW_SEC + 9 });
    expect(repo.getCategoryActionCorrelation('promo').find((row) => row.action === 'read')).toEqual({ action: 'read', count: 5, rate: 0.83 });
  });

  // Breaks: mail read on the phone and archived here counts as "archived unopened", and
  // the next one is marked read although the user reads them all.
  it('takes mail that was read on another device for opened', () => {
    seedCategory(db, { slug: 'phone' });
    for (let index = 0; index < 6; index += 1) {
      seedEmail(db, { id: `ph${index}`, tags: '|Archive|read|phone|' });
      seedAction(db, { id: `ph-a${index}`, emailId: `ph${index}`, actionType: 'archive', timestamp: FIXED_NOW_SEC });
    }
    expect(repo.getAllCategoryCorrelations()).toEqual({ phone: [{ action: 'archive', rate: 1, samples: 6 }] });
  });

  it('returns no correlations when no categories are defined', () => {
    expect(repo.getAllCategoryCorrelations()).toEqual({});
  });

  /** What the one statement must answer, worked out email by email in plain code. */
  const byHand = (slug: string): Array<{ action: string; count: number; rate: number }> => {
    const rows = db.prepare(`SELECT a.email_id AS id, a.action_type AS action FROM user_action_log a JOIN emails e ON a.email_id = e.id
      WHERE instr(e.tags, '|' || ? || '|') > 0`).all(slug) as Array<{ id: string; action: string }>;
    const mail = new Map<string, Set<string>>();
    for (const { id, action } of rows) mail.set(id, (mail.get(id) ?? new Set()).add(action));
    const counts = new Map<string, number>();
    const add = (action: string) => counts.set(action, (counts.get(action) ?? 0) + 1);
    for (const actions of mail.values()) {
      for (const action of actions) if (!['read', 'open', 'unread'].includes(action)) add(action);
      if ((actions.has('archive') || actions.has('delete')) && !['read', 'open', 'unread', 'reply', 'star'].some((action) => actions.has(action))) add('read');
    }
    return [...counts].map(([action, count]) => ({ action, count, rate: Math.round((count / mail.size) * 100) / 100 }));
  };
  const byAction = (rows: Array<{ action: string }>) => [...rows].sort((x, y) => x.action.localeCompare(y.action));

  /** A mailbox with overlapping categories, equal counts, re-tagged and deleted mail. */
  const seedMixedMailbox = (categories: number): string[] => {
    const slugs = Array.from({ length: categories }, (_, index) => `cat_${index}`);
    const actions: UserActionType[] = ['read', 'archive', 'delete', 'reply', 'open', 'star', 'unread'];
    for (const slug of slugs) seedCategory(db, { slug });
    for (let index = 0; index < 120; index += 1) {
      const tags = ['INBOX', slugs[index % categories], ...(index % 3 === 0 ? [slugs[(index * 7) % categories]] : [])];
      seedEmail(db, { id: `mx${index}`, tags: `|${[...new Set(tags)].join('|')}|` });
      for (let n = 0; n <= index % 4; n += 1) {
        seedAction(db, { id: `mx${index}-${n}`, emailId: `mx${index}`, actionType: actions[(index * 3 + n * n) % actions.length], timestamp: FIXED_NOW_SEC + n });
      }
    }
    // Tags change after the action was logged, and mail goes away.
    db.prepare("UPDATE emails SET tags = '|INBOX|' WHERE id IN ('mx4', 'mx8')").run();
    db.prepare(`UPDATE emails SET tags = '|Trash|${slugs[1]}|' WHERE id = 'mx12'`).run();
    db.prepare("DELETE FROM emails WHERE id IN ('mx5', 'mx9')").run();
    return slugs;
  };

  // Breaks: the single grouped query miscounts a mailbox with overlapping categories,
  // and mail starts (or stops) being archived automatically.
  it('counts each email once per category, whatever else carries the tag', () => {
    for (const slug of seedMixedMailbox(5)) {
      const expected = byHand(slug);
      expect(expected.length).toBeGreaterThan(1); // a real comparison, never [] against []
      const learned = repo.getCategoryActionCorrelation(slug);
      expect(byAction(learned)).toEqual(byAction(expected));
      expect(learned.map((row) => row.count)).toEqual(learned.map((row) => row.count).sort((x, y) => y - x));
      expect(repo.getAllCategoryCorrelations()[slug]).toEqual(
        learned.filter((row) => row.rate >= 0.3).map(({ action, rate, count }) => ({ action, rate, samples: count })));
    }
  });

  // Breaks: the pipeline, which asks only about the categories of the email it
  // just sorted, acts on another category's habit or on a disabled category's.
  it('answers only for the categories asked about, and only enabled ones', () => {
    for (const slug of ['asked', 'other']) {
      seedCategory(db, { slug });
      seedEmail(db, { id: `on-${slug}`, tags: `|INBOX|${slug}|` });
      seedAction(db, { id: `oa-${slug}`, emailId: `on-${slug}`, actionType: 'archive', timestamp: FIXED_NOW_SEC });
    }
    seedCategory(db, { slug: 'off', enabled: 0 });
    seedEmail(db, { id: 'on-off', tags: '|INBOX|off|' });
    seedAction(db, { id: 'oa-off', emailId: 'on-off', actionType: 'archive', timestamp: FIXED_NOW_SEC });

    expect(repo.getAllCategoryCorrelations(['asked', 'off', 'never_defined'])).toEqual({ asked: [{ action: 'archive', rate: 1, samples: 1 }, { action: 'read', rate: 1, samples: 1 }] });
    expect(repo.getAllCategoryCorrelations([])).toEqual({});
    expect(Object.keys(repo.getAllCategoryCorrelations()).sort()).toEqual(['asked', 'other']);
  });

  // THE freeze in 1.5.4: this ran twice per category over every row of `emails`
  // for each email the AI sorted, blocking the main process for 0.4-1.0 s. Work
  // is counted, not timed: one statement however many categories there are, and
  // a plan that seeks the tag index and never touches the `emails` table.
  it.each([
    ['the pipeline', (r: AgentRepository) => r.getAllCategoryCorrelations()],
    ['the AI dashboard', (r: AgentRepository) => r.getCategoryReadiness()],
  ])('reads the action log once for %s, without reading the mailbox', (_caller, call) => {
    seedMixedMailbox(12);
    const spy = vi.spyOn(db, 'prepare');
    call(repo);
    const learned = spy.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('user_action_log'));
    spy.mockRestore();

    expect(learned).toHaveLength(1);
    const slots = (learned[0].match(/\?/g) ?? []).map((_, index) => `cat_${index}`);
    expect(slots).toHaveLength(12);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${learned[0]}`).all(...slots) as Array<{ detail: string }>).map((row) => row.detail);
    expect(plan.join(' | ')).toContain('idx_email_tags_tag');
    // The outer step reads the grouped rows, never a table.
    expect(plan.filter((step) => step.startsWith('SCAN') && !step.includes('subquery'))).toEqual([]);
    expect(learned[0]).not.toMatch(/\bemails\b/);
  });

  // Readiness is what the UI explains to the user ("Newsletters: 3 emails, too
  // few to lock in"). A category must NOT be ready on fewer than five different
  // emails even at a perfect rate (five actions on one email are one email), nor
  // for an action the agent never does by itself.
  it('reports per-category readiness with the minimum-sample guard', () => {
    seedCategory(db, { slug: 'ready', name: 'Ready' });
    seedCategory(db, { slug: 'tiny', name: '' });
    seedCategory(db, { slug: 'quiet', name: 'Quiet' });
    seedCategory(db, { slug: 'off', enabled: 0 });

    seedCategory(db, { slug: 'junk', name: 'Junk' });
    for (let index = 0; index < 5; index += 1) {
      seedEmail(db, { id: `rc${index}`, tags: '|INBOX|ready|' });
      seedAction(db, { id: `rr${index}`, emailId: `rc${index}`, actionType: 'archive', timestamp: FIXED_NOW_SEC + index });
      seedEmail(db, { id: `rj${index}`, tags: '|Spam|junk|' });
      seedAction(db, { id: `rjs${index}`, emailId: `rj${index}`, actionType: 'spam', timestamp: FIXED_NOW_SEC + index });
    }
    seedEmail(db, { id: 'rt', tags: '|INBOX|tiny|' });
    for (let index = 0; index < 5; index += 1) {
      seedAction(db, { id: `rt${index}`, emailId: 'rt', actionType: 'archive', timestamp: FIXED_NOW_SEC + index });
    }

    expect(repo.getCategoryReadiness()).toEqual([
      { slug: 'junk', name: 'Junk', totalActions: 5, dominantAction: 'spam', rate: 1, ready: false },
      { slug: 'quiet', name: 'Quiet', totalActions: 0, dominantAction: null, rate: 0, ready: false },
      { slug: 'ready', name: 'Ready', totalActions: 5, dominantAction: 'archive', rate: 1, ready: true },
      // Empty names fall back to the slug so the UI never renders a blank row.
      { slug: 'tiny', name: 'tiny', totalActions: 1, dominantAction: 'archive', rate: 1, ready: false },
    ]);

    // A stricter threshold than the observed rate keeps the category unready.
    expect(repo.getCategoryReadiness(1.01).every((c) => !c.ready)).toBe(true);
  });
});

describe('AgentRepository — historical backfill', () => {
  let db: Database.Database;
  let repo: AgentRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_SEC * 1000);
    ({ db, repo } = newRepo());
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  // Bootstrapping the behaviour model from existing mail is what makes the
  // agent useful on day one. Each state (read / starred / trashed / spam /
  // sent-reply / archived) must map to exactly one action, and re-running must
  // add only NEW history — a second run that duplicated every row would double
  // every learned rate.
  it('derives one action per observed email state and is idempotent', () => {
    seedEmail(db, { id: 'h-read', tags: '|INBOX|read|', from: 'A@corp.example', date: FIXED_NOW_SEC - 10 });
    seedEmail(db, { id: 'h-star', tags: '|INBOX|starred|', from: 'b@corp.example', date: FIXED_NOW_SEC - 9 });
    seedEmail(db, { id: 'h-trash', tags: '|Trash|', from: 'c@corp.example', date: FIXED_NOW_SEC - 8 });
    seedEmail(db, { id: 'h-deleted-items', tags: '|Deleted Items|', from: 'c@corp.example', date: FIXED_NOW_SEC - 7 });
    seedEmail(db, { id: 'h-spam', tags: '|Junk Email|', from: 'd@corp.example', date: FIXED_NOW_SEC - 6 });
    seedEmail(db, {
      id: 'h-sent',
      tags: '|Sent|',
      from: 'me@mine.example',
      to: 'Bob <BOB@corp.example>, other@corp.example',
      inReplyTo: '<parent>',
      date: FIXED_NOW_SEC - 5,
    });
    seedEmail(db, { id: 'h-archive', tags: '|Archive|', from: 'e@corp.example', date: FIXED_NOW_SEC - 4 });
    seedEmail(db, { id: 'h-sent-no-reply', tags: '|Sent|', from: 'me@mine.example', to: 'x@corp.example', date: FIXED_NOW_SEC - 3 });

    const result = repo.backfillFromHistory();
    expect(result.totalEmails).toBe(8);
    expect(result.actionsCreated).toBe(7); // the non-reply sent mail contributes nothing
    expect(result.sendersProcessed).toBe(6); // a@, b@, c@ (twice), d@, bob@, e@

    const rows = db
      .prepare("SELECT id, action_type AS type, sender_address AS sender FROM user_action_log ORDER BY id")
      .all() as { id: string; type: string; sender: string }[];
    expect(rows).toEqual([
      { id: 'hist-a-h-archive', type: 'archive', sender: 'e@corp.example' },
      { id: 'hist-d-h-deleted-items', type: 'delete', sender: 'c@corp.example' },
      { id: 'hist-d-h-trash', type: 'delete', sender: 'c@corp.example' },
      { id: 'hist-r-h-read', type: 'read', sender: 'a@corp.example' }, // lower-cased
      { id: 'hist-rp-h-sent', type: 'reply', sender: 'bob@corp.example' }, // first recipient
      { id: 'hist-s-h-star', type: 'star', sender: 'b@corp.example' },
      { id: 'hist-sp-h-spam', type: 'spam', sender: 'd@corp.example' },
    ]);
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM user_action_log WHERE source = 'history'").get() as { c: number }).c,
    ).toBe(7);

    // Second pass: nothing new, no duplicates (deterministic ids + OR IGNORE).
    const again = repo.backfillFromHistory();
    expect(again.actionsCreated).toBe(0);
    expect(again.sendersProcessed).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM user_action_log').get() as { c: number }).c,
    ).toBe(7);
  });

  // Breaks: after three answers the agent sent by itself, their recipient is a VIP: treated as somebody the
  // user writes to, with mail that is protected and answered ahead of others, and the AI's words are taken
  // for the user's way of writing.
  it('does not learn the answers the agent sent by itself as the user\'s own', async () => {
    const autoSent = (n: number, timestamp: number, over: { threadId?: string } = {}) => repo.logAction({
      id: `auto-${n}`, emailId: `in-${n}`, threadId: over.threadId ?? `t-in-${n}`, actionType: 'reply', actionValue: 'auto-sent', source: 'agent_auto', senderAddress: 'shop@corp.example', timestamp,
    });
    const at = (n: number) => FIXED_NOW_SEC - n * 86_400;
    const answer = (id: string, n: number, date: number, over: Partial<EmailSeed> = {}) => seedEmail(db, {
      id, threadId: `t-in-${n}`, tags: '|Sent|', from: 'me@mine.example', to: 'shop@corp.example', inReplyTo: `<in-${n}>`, date, cleanBody: `Hello shop,\n\nanswer ${id}\n\nCheers`, ...over,
    });
    for (const n of [1, 2, 3]) {
      seedEmail(db, { id: `in-${n}`, tags: '|INBOX|', from: 'shop@corp.example', date: at(n) - 3600 });
      answer(`out-${n}`, n, at(n) - 20);
      await autoSent(n, at(n));
    }
    // Learned as the user's by the version before this one.
    db.prepare(`INSERT INTO user_action_log (id, email_id, thread_id, action_type, source, sender_address, timestamp) VALUES ('hist-rp-out-1', 'out-1', 't-in-1', 'reply', 'history', 'shop@corp.example', ?)`).run(at(1));
    // The conversations were joined since, or the server kept no In-Reply-To: one of the two still tells.
    seedEmail(db, { id: 'in-4', tags: '|INBOX|', from: 'shop@corp.example', date: at(4) - 3600 });
    answer('out-4', 4, at(4), { threadId: 't-joined' });
    await autoSent(4, at(4) + 30);
    seedEmail(db, { id: 'in-5', tags: '|INBOX|', from: 'shop@corp.example', date: at(5) - 3600 });
    answer('out-5', 5, at(5), { inReplyTo: null });
    await autoSent(5, at(5) + 30);

    const written: WrittenMailByPerson = new Map();
    for (const _step of repo.historySteps('me@mine.example', written)) { /* to its end */ }
    const learned = () => db.prepare("SELECT id FROM user_action_log WHERE id LIKE 'hist-rp-%' ORDER BY id").pluck().all();
    expect(learned()).toEqual([]);
    expect(repo.getSenderTiers().vip).toEqual([]);
    expect(written.size).toBe(0);

    // The user's own answers count, one to the same mail an hour later too.
    for (const n of [1, 2, 3]) answer(`own-${n}`, n, at(n) + 3600);
    for (const _step of repo.historySteps('me@mine.example', written)) { /* to its end */ }
    expect(learned()).toEqual(['hist-rp-own-1', 'hist-rp-own-2', 'hist-rp-own-3']);
    expect(repo.getSenderTiers().vip).toEqual(['shop@corp.example']);
    expect(written.get('shop@corp.example')!.map((mail) => mail.id).sort()).toEqual(['own-1', 'own-2', 'own-3']);
  });

  // Breaks: every draft, the AI's too, is listed under Activity as a mail the user read, from their own address.
  it('learns nothing from a draft, and forgets what it once learned from one', () => {
    ensureFolder(db, 'f-drafts', 'Entwürfe', '\\Drafts');
    seedEmail(db, { id: 'dr-1', folderId: 'f-drafts', folderPath: 'Entwürfe', specialUse: '\\Drafts', tags: '|Entwürfe|read|starred|', from: 'me@mine.example', to: 'a@corp.example' });
    seedEmail(db, { id: 'dr-2', tags: '|draft|Trash|read|', from: 'me@mine.example', to: 'a@corp.example' });
    seedEmail(db, { id: 'dr-sent', tags: '|draft|Sent|read|', from: 'me@mine.example', to: 'a@corp.example', inReplyTo: '<x>' });
    const row = db.prepare(`INSERT INTO user_action_log (id, email_id, action_type, source, sender_address, timestamp) VALUES (?, 'dr-1', 'read', ?, 'me@mine.example', 1)`);
    row.run('hist-r-dr-1', 'history');
    row.run('own', 'user');

    repo.backfillFromHistory();
    // One that was sent since is a message, whatever its marks still say.
    expect(db.prepare('SELECT id FROM user_action_log ORDER BY id').pluck().all()).toEqual(['hist-r-dr-sent', 'hist-rp-dr-sent', 'own']);
  });

  // Re-running after MORE folders have synced must backfill the newly visible
  // history — the bug this guards is an early-exit that left INBOX-only users
  // with an all-'read', zero-reply training set forever.
  it('backfills newly synced folders on a later run', () => {
    seedEmail(db, { id: 'i-read', tags: '|INBOX|read|', from: 'a@corp.example', date: FIXED_NOW_SEC });
    expect(repo.backfillFromHistory().actionsCreated).toBe(1);
    expect(repo.isBackfilled()).toBe(true);

    seedEmail(db, { id: 'i-trash', tags: '|Trash|', from: 'z@corp.example', date: FIXED_NOW_SEC });
    expect(repo.backfillFromHistory().actionsCreated).toBe(1);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM user_action_log').get() as { c: number }).c,
    ).toBe(2);
  });

  // Archive detection must not steal mail that is still in the inbox, in
  // spam/trash, or in Sent — otherwise "archive" becomes the dominant learned
  // action for every sender in Gmail's All Mail.
  it('only counts archived mail that left the inbox and is not spam/trash/sent', () => {
    seedEmail(db, { id: 'j1', tags: '|[Gmail]/All Mail|INBOX|', from: 'a@corp.example', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'j2', tags: '|[Gmail]/All Mail|[Gmail]/Trash|', from: 'b@corp.example', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'j3', tags: '|[Gmail]/All Mail|[Gmail]/Sent Mail|', from: 'c@corp.example', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'j4', tags: '|[Gmail]/All Mail|', from: 'd@corp.example', date: FIXED_NOW_SEC });

    repo.backfillFromHistory();
    const archived = db
      .prepare("SELECT email_id AS id FROM user_action_log WHERE action_type = 'archive'")
      .all() as { id: string }[];
    expect(archived.map((r) => r.id)).toEqual(['j4']);
  });

  it('reports not-backfilled on a fresh database', () => {
    expect(repo.isBackfilled()).toBe(false);
    expect(repo.backfillFromHistory()).toEqual({ totalEmails: 0, actionsCreated: 0, sendersProcessed: 0 });
    expect(repo.isBackfilled()).toBe(false);
  });

  // The learning summary is the "how much does it know" panel; history and live
  // counts must split exactly, since a wrong split hides that nothing live has
  // been recorded yet.
  it('splits the learning summary into history vs live and ranks top actions', () => {
    seedEmail(db, { id: 'k-read', tags: '|INBOX|read|', from: 'a@corp.example', date: FIXED_NOW_SEC });
    repo.backfillFromHistory();
    seedAction(db, { id: 'live1', actionType: 'read', sender: 'a@corp.example', timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'live2', actionType: 'delete', sender: 'b@corp.example', timestamp: FIXED_NOW_SEC });
    seedAction(db, { id: 'live3', actionType: 'read', sender: null, timestamp: FIXED_NOW_SEC });

    expect(repo.getLearningSummary()).toEqual({
      totalActions: 4,
      fromHistory: 1,
      fromLive: 3,
      uniqueSenders: 2, // NULL senders excluded
      topActions: [
        { action: 'read', count: 3 },
        { action: 'delete', count: 1 },
      ],
    });
  });

  it('reports an empty learning summary before anything is logged', () => {
    expect(repo.getLearningSummary()).toEqual({
      totalActions: 0,
      fromHistory: 0,
      fromLive: 0,
      uniqueSenders: 0,
      topActions: [],
    });
  });
});

describe('AgentRepository — contact classification', () => {
  let db: Database.Database;
  let repo: AgentRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_SEC * 1000);
    ({ db, repo } = newRepo());
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  // A manual classification must land on BOTH contacts and sender_stats — the
  // two are read by different screens, and a one-sided write makes the type
  // appear to revert.
  it('writes an explicit contact type to contacts and sender_stats', () => {
    seedContact(db, { email: 'bob@corp.example' });
    seedSenderStats(db, { email: 'bob@corp.example' });

    repo.setContactType('BOB@CORP.EXAMPLE', 'vendor', 0.77, 'user');

    expect(
      db.prepare("SELECT contact_type AS t, contact_type_confidence AS c, contact_type_source AS s FROM contacts WHERE email = 'bob@corp.example'").get(),
    ).toEqual({ t: 'vendor', c: 0.77, s: 'user' });
    expect(
      db.prepare("SELECT contact_type AS t FROM sender_stats WHERE email = 'bob@corp.example'").get(),
    ).toEqual({ t: 'vendor' });
  });

  it('silently ignores a contact type set on an unknown address', () => {
    expect(() => repo.setContactType('ghost@corp.example', 'vendor', 1, 'user')).not.toThrow();
    expect((db.prepare('SELECT COUNT(*) AS c FROM contacts').get() as { c: number }).c).toBe(0);
  });

  it('classifies explicit address evidence without guessing relationships from volume', () => {
    seedContact(db, { email: 'teammate@mine.example', receivedCount: 3, sentCount: 3 });
    seedContact(db, { email: 'noreply@bank.example', receivedCount: 20 });
    seedContact(db, { email: 'no-reply@shop.example' });
    seedContact(db, { email: 'notifications@social.example' });
    seedContact(db, { email: 'news@letters.example', receivedCount: 12, sentCount: 0 });
    seedContact(db, { email: 'lead@prospect.example', receivedCount: 2, sentCount: 1 });
    seedContact(db, { email: 'customer@client.example', receivedCount: 9, sentCount: 4 });
    seedContact(db, { email: 'boundary@client.example', receivedCount: 5, sentCount: 3 });
    seedContact(db, { email: 'friend@gmail.example', contactType: 'personal', receivedCount: 30 });
    seedSenderStats(db, { email: 'news@letters.example' });

    const classified = repo.autoClassifyContacts('me@mine.example');

    const byEmail = Object.fromEntries(
      (db.prepare('SELECT email, contact_type AS type FROM contacts').all() as { email: string; type: string }[])
        .map((r) => [r.email, r.type]),
    );
    expect(byEmail).toEqual({
      'teammate@mine.example': 'colleague',
      'noreply@bank.example': 'automated',
      'no-reply@shop.example': 'automated',
      'notifications@social.example': 'automated',
      'news@letters.example': 'unknown',
      'lead@prospect.example': 'unknown',
      'customer@client.example': 'unknown',
      'boundary@client.example': 'unknown',
      'friend@gmail.example': 'personal', // untouched: not 'unknown'
    });
    expect(classified).toBe(4);
    // The classification is mirrored onto sender_stats for the sender screens.
    expect(
      db.prepare("SELECT contact_type AS t FROM sender_stats WHERE email = 'news@letters.example'").get(),
    ).toEqual({ t: 'unknown' });
  });

  // A user on a public domain must NOT have every gmail.com sender classified
  // as a "colleague" — that would silently mark strangers as internal.
  it('skips the same-domain colleague rule for public mail domains', () => {
    seedContact(db, { email: 'stranger@gmail.com', receivedCount: 1, sentCount: 0 });
    seedContact(db, { email: 'work@corp.example', receivedCount: 12, sentCount: 0 });

    repo.autoClassifyContacts('me@gmail.com');

    const byEmail = Object.fromEntries(
      (db.prepare('SELECT email, contact_type AS type FROM contacts').all() as { email: string; type: string }[])
        .map((r) => [r.email, r.type]),
    );
    expect(byEmail['stranger@gmail.com']).toBe('unknown'); // excluded from every rule
    expect(byEmail['work@corp.example']).toBe('unknown');
  });

  // A malformed user address (no domain) must not throw or classify everyone.
  it('survives a user address with no domain', () => {
    seedContact(db, { email: 'someone@corp.example', receivedCount: 12 });
    expect(repo.autoClassifyContacts('not-an-email')).toBe(0);
    expect(
      db.prepare("SELECT contact_type AS t FROM contacts WHERE email = 'someone@corp.example'").get(),
    ).toEqual({ t: 'unknown' });
  });

  // A legacy row with a NULL contact_type must be reported as 'unknown' and
  // folded into the same bucket — a `null` key would render as a blank segment.
  it('counts contacts per type, folding NULL types into unknown', () => {
    seedContact(db, { email: 'a@x.example', contactType: 'colleague' });
    seedContact(db, { email: 'b@x.example', contactType: 'colleague' });
    seedContact(db, { email: 'c@x.example', contactType: 'newsletter' });
    // Legacy row written before the contact_type column had a default.
    db.prepare(
      `INSERT INTO contacts (id, email, first_seen, last_seen, contact_type)
       VALUES ('c-null', 'legacy@x.example', ?, ?, NULL)`,
    ).run(FIXED_NOW_SEC, FIXED_NOW_SEC);

    expect(repo.getContactTypeCounts()).toEqual({ colleague: 2, newsletter: 1, unknown: 1 });
    expect(Object.keys(repo.getContactTypeCounts())).toHaveLength(3);
  });

  it('returns no type counts for an empty contact list', () => {
    expect(repo.getContactTypeCounts()).toEqual({});
  });

  // The contacts list is paged and searchable. Every option alone, all
  // combined, and none at all — a leaking filter shows the wrong segment, and
  // overlapping pages duplicate rows in the UI.
  it('filters by type with optional search, and pages without overlap', () => {
    seedContact(db, {
      email: 'anna@client.example',
      name: 'Anna Smith',
      company: 'Client Co',
      contactType: 'existing_customer',
      lastSeen: FIXED_NOW_SEC,
      receivedCount: 5,
      sentCount: 2,
      threadCount: 3,
      isFavorite: 1,
      confidence: 0.65,
      source: 'behavior',
      lastInboundAt: FIXED_NOW_SEC - 60,
    });
    seedContact(db, {
      email: 'ben@client.example',
      name: 'Ben Jones',
      company: 'Client Co',
      contactType: 'existing_customer',
      lastSeen: FIXED_NOW_SEC - 100,
    });
    seedContact(db, {
      email: 'carl@other.example',
      name: 'Carl',
      company: 'Other Ltd',
      contactType: 'existing_customer',
      lastSeen: FIXED_NOW_SEC - 200,
    });
    seedContact(db, { email: 'dee@x.example', contactType: 'vendor', lastSeen: FIXED_NOW_SEC });

    // No options: type filter only, newest-seen first.
    expect(repo.getContactsByType('existing_customer').map((c) => c.email)).toEqual([
      'anna@client.example', 'ben@client.example', 'carl@other.example',
    ]);
    // Search matches the address…
    expect(repo.getContactsByType('existing_customer', { search: 'ben@' }).map((c) => c.email)).toEqual([
      'ben@client.example',
    ]);
    // …the name…
    expect(repo.getContactsByType('existing_customer', { search: 'Smith' }).map((c) => c.email)).toEqual([
      'anna@client.example',
    ]);
    // …and the company.
    expect(repo.getContactsByType('existing_customer', { search: 'Client Co' }).map((c) => c.email)).toEqual([
      'anna@client.example', 'ben@client.example',
    ]);
    // All options combined.
    const page1 = repo.getContactsByType('existing_customer', { search: 'Client Co', limit: 1, offset: 0 });
    const page2 = repo.getContactsByType('existing_customer', { search: 'Client Co', limit: 1, offset: 1 });
    expect(page1.map((c) => c.email)).toEqual(['anna@client.example']);
    expect(page2.map((c) => c.email)).toEqual(['ben@client.example']);
    expect(repo.getContactsByType('recruiter')).toEqual([]);

    // Full row mapping, including the boolean coercions the UI depends on.
    expect(page1[0]).toEqual({
      email: 'anna@client.example',
      name: 'Anna Smith',
      company: 'Client Co',
      contactType: 'existing_customer',
      contactTypeConfidence: 0.65,
      contactTypeSource: 'behavior',
      receivedCount: 5,
      sentCount: 2,
      lastInboundAt: FIXED_NOW_SEC - 60,
      lastOutboundAt: null,
      avgResponseTimeSec: null,
      threadCount: 3,
      needsResponse: false,
      isFavorite: true,
    });
  });

  // Defaults must fill in for a sparsely populated contact row, so the list
  // never renders "undefined" or NaN.
  it('defaults missing contact fields instead of leaking NULLs', () => {
    db.prepare(
      `INSERT INTO contacts (id, email, first_seen, last_seen, contact_type, contact_type_confidence,
         contact_type_source, received_count, sent_count, thread_count, needs_response, is_favorite)
       VALUES ('c-bare', 'bare@x.example', ?, ?, 'vendor', NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    ).run(FIXED_NOW_SEC, FIXED_NOW_SEC);

    expect(repo.getContactsByType('vendor')[0]).toEqual({
      email: 'bare@x.example',
      name: null,
      company: null,
      contactType: 'vendor',
      contactTypeConfidence: 0,
      contactTypeSource: 'unset',
      receivedCount: 0,
      sentCount: 0,
      lastInboundAt: null,
      lastOutboundAt: null,
      avgResponseTimeSec: null,
      threadCount: 0,
      needsResponse: false,
      isFavorite: false,
    });
  });

  // The contact search term is user input: it must be bound as a literal so an
  // injection payload finds nothing and the table survives.
  it('binds a hostile contact search term as literal text', () => {
    seedContact(db, { email: 'anna@client.example', name: "O'Brien", contactType: 'vendor' });

    expect(repo.getContactsByType('vendor', { search: "O'Brien" }).map((c) => c.email)).toEqual([
      'anna@client.example',
    ]);
    expect(repo.getContactsByType('vendor', { search: "');DROP TABLE contacts;--" })).toEqual([]);
    expect(repo.getContactsByType('vendor', { search: "' OR 1=1 --" })).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS c FROM contacts').get() as { c: number }).c).toBe(1);
  });

  it('lists contacts awaiting a response, most recent inbound first', () => {
    seedContact(db, { email: 'a@x.example', needsResponse: 1, lastInboundAt: FIXED_NOW_SEC - 100, contactType: 'colleague' });
    seedContact(db, { email: 'b@x.example', needsResponse: 1, lastInboundAt: FIXED_NOW_SEC, contactType: 'colleague' });
    seedContact(db, { email: 'c@x.example', needsResponse: 0, lastInboundAt: FIXED_NOW_SEC, contactType: 'colleague' });

    // Legacy NULL type: the mapper must report 'unknown' rather than null, so
    // the row still renders in the waiting list.
    db.prepare(
      `INSERT INTO contacts (id, email, first_seen, last_seen, contact_type, needs_response, last_inbound_at)
       VALUES ('c-legacy', 'legacy@x.example', ?, ?, NULL, 1, ?)`,
    ).run(FIXED_NOW_SEC, FIXED_NOW_SEC, FIXED_NOW_SEC - 200);

    expect(repo.getContactsNeedingResponse().map((c) => c.email)).toEqual([
      'b@x.example', 'a@x.example', 'legacy@x.example',
    ]);
    expect(repo.getContactsNeedingResponse(1).map((c) => c.email)).toEqual(['b@x.example']);
    expect(repo.getContactsNeedingResponse().every((c) => c.needsResponse)).toBe(true);
    expect(repo.getContactsNeedingResponse().at(-1)?.contactType).toBe('unknown');
  });

  // Waiting-on-you list: unread, recent, not in a junk/sent folder, and NOT an
  // automated sender. Priority ordering puts customers above strangers so the
  // most costly-to-ignore mail is on top.
  it('ranks waiting user actions by contact importance then recency', () => {
    const contacts: Array<[string, ContactType]> = [
      ['cust@client.example', 'existing_customer'],
      ['lead@prospect.example', 'potential_customer'],
      ['mate@mine.example', 'colleague'],
      ['vendor@supply.example', 'vendor'],
      ['friend@home.example', 'personal'],
      ['robot@service.example', 'automated'],
      ['promo@shop.example', 'newsletter'],
    ];
    for (const [email, contactType] of contacts) seedContact(db, { email, contactType });

    seedEmail(db, { id: 'w-cust', from: 'cust@client.example', subject: 'Renewal', date: FIXED_NOW_SEC - 600 });
    seedEmail(db, { id: 'w-lead', from: 'lead@prospect.example', date: FIXED_NOW_SEC - 500 });
    seedEmail(db, { id: 'w-mate', from: 'mate@mine.example', date: FIXED_NOW_SEC - 400 });
    seedEmail(db, { id: 'w-vendor', from: 'vendor@supply.example', date: FIXED_NOW_SEC - 300 });
    seedEmail(db, { id: 'w-friend', from: 'friend@home.example', date: FIXED_NOW_SEC - 200 });
    seedEmail(db, { id: 'w-unknown-new', from: 'stranger@x.example', subject: null, date: FIXED_NOW_SEC - 100 });
    seedEmail(db, { id: 'w-unknown-old', from: 'stranger@x.example', date: FIXED_NOW_SEC - 150 });
    seedEmail(db, { id: 'w-robot', from: 'robot@service.example', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-promo', from: 'promo@shop.example', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-read', from: 'cust@client.example', tags: '|INBOX|read|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-trash', from: 'cust@client.example', tags: '|Trash|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-spam', from: 'cust@client.example', tags: '|Spam|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-gtrash', from: 'cust@client.example', tags: '|[Gmail]/Trash|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-gspam', from: 'cust@client.example', tags: '|[Gmail]/Spam|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-draft', from: 'cust@client.example', tags: '|Drafts|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-sent', from: 'cust@client.example', tags: '|Sent|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-gsent', from: 'cust@client.example', tags: '|[Gmail]/Sent Mail|', date: FIXED_NOW_SEC });
    seedEmail(db, { id: 'w-stale', from: 'cust@client.example', date: FIXED_NOW_SEC - 8 * DAY });

    const waiting = repo.getWaitingUserActions();
    expect(waiting.map((w) => w.emailId)).toEqual([
      'w-cust', 'w-lead', 'w-mate', 'w-vendor', 'w-friend', 'w-unknown-new', 'w-unknown-old',
    ]);
    expect(waiting[0]).toEqual({
      emailId: 'w-cust',
      subject: 'Renewal',
      fromAddress: 'cust@client.example',
      fromName: null,
      contactType: 'existing_customer',
      receivedAt: FIXED_NOW_SEC - 600,
      waitingSeconds: 600,
    });
    // Unknown senders fall back to 'unknown' and a missing subject is labelled.
    expect(waiting[5]).toMatchObject({ contactType: 'unknown', subject: '(No subject)' });
    expect(repo.getWaitingUserActions(2).map((w) => w.emailId)).toEqual(['w-cust', 'w-lead']);
  });
});

describe('AgentRepository — refreshNeedsResponse (SQL wall-clock window)', () => {
  let db: Database.Database;
  let repo: AgentRepository;
  // This is the one query whose window comes from SQLite's own strftime('now'),
  // which fake timers cannot move — so it runs on the real clock with RELATIVE
  // offsets (still deterministic: nothing depends on the absolute date).
  const nowSec = (): number => Math.floor(Date.now() / 1000);

  beforeEach(() => {
    ({ db, repo } = newRepo());
  });

  afterEach(() => {
    db.close();
  });

  // "Needs response" is the badge the user acts on. A contact read recently and
  // not yet replied to must be flagged; one we have since replied to must be
  // cleared; and automated/newsletter senders must never be flagged at all.
  it('flags unanswered recent senders and clears the ones already replied to', () => {
    const now = nowSec();
    seedContact(db, { email: 'unanswered@client.example', contactType: 'existing_customer' });
    seedContact(db, { email: 'answered@client.example', contactType: 'colleague', needsResponse: 1 });
    seedContact(db, { email: 'robot@service.example', contactType: 'automated' });
    seedContact(db, { email: 'promo@shop.example', contactType: 'newsletter' });
    seedContact(db, { email: 'stale@client.example', contactType: 'colleague' });

    seedAction(db, { id: 'n1', actionType: 'read', sender: 'unanswered@client.example', timestamp: now - 3600 });
    seedAction(db, { id: 'n2', actionType: 'read', sender: 'answered@client.example', timestamp: now - 7200 });
    seedAction(db, { id: 'n3', actionType: 'reply', sender: 'answered@client.example', timestamp: now - 60 });
    seedAction(db, { id: 'n4', actionType: 'read', sender: 'robot@service.example', timestamp: now - 3600 });
    seedAction(db, { id: 'n5', actionType: 'read', sender: 'promo@shop.example', timestamp: now - 3600 });
    seedAction(db, { id: 'n6', actionType: 'read', sender: 'stale@client.example', timestamp: now - 30 * DAY });

    const flagged = repo.refreshNeedsResponse();
    expect(flagged).toBe(1); // only the unanswered contact matched

    const state = Object.fromEntries(
      (db.prepare('SELECT email, needs_response AS flag, last_inbound_at AS inbound FROM contacts').all() as {
        email: string; flag: number; inbound: number | null;
      }[]).map((r) => [r.email, r]),
    );
    expect(state['unanswered@client.example']).toMatchObject({ flag: 1, inbound: now - 3600 });
    expect(state['answered@client.example'].flag).toBe(0); // cleared by the reply
    expect(state['robot@service.example'].flag).toBe(0);
    expect(state['promo@shop.example'].flag).toBe(0);
    expect(state['stale@client.example'].flag).toBe(0); // outside the 7-day window
  });

  it('changes nothing when there are no contacts or actions', () => {
    expect(repo.refreshNeedsResponse()).toBe(0);
  });
});

// What breaks if this block fails: a reply the AI sent by itself goes out a second time
// because the app ended in between, or one that never left is not offered any more.
describe('a reply Auto-send hands to the mail server', () => {
  let db: Database.Database;
  let repo: AgentRepository;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: FIXED_NOW_SEC * 1000 });
    ({ db, repo } = newRepo());
    seedEmail(db, { id: 'ask', threadId: 't-ask', from: 'Rahul@Partner.example' });
    db.prepare(`INSERT INTO agent_decisions (id, email_id, thread_id, sender_address, proposed_action, confidence, reasoning, status, proposed_at, draft_body)
                VALUES ('dec', 'ask', 't-ask', 'rahul@partner.example', 'reply', 0.9, '', 'pending', ?, 'Yes.')`).run(FIXED_NOW_SEC);
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  const decision = () => db.prepare('SELECT status, actual_action AS action, user_feedback AS feedback, draft_message_id AS key, resolved_at AS resolved FROM agent_decisions WHERE id = ?').get('dec');
  const noted = () => db.prepare('SELECT email_id AS email, thread_id AS thread, action_type AS type, action_value AS value, source, sender_address AS sender, timestamp FROM user_action_log').all();
  const waiting = { status: 'pending', action: null, feedback: null, key: null, resolved: null };

  // Breaks: after a crash the reply is still "waiting": the next start drafts or sends it again, and Activity says nothing.
  it('does not wait any more from before it leaves, and Activity says it may have been sent', async () => {
    expect(repo.markReplyHandedOver('dec', '<Auto-1@Mine.example>')).toBe(true);
    expect(await repo.getPendingDecisions()).toEqual([]);
    expect(decision()).toEqual({ status: 'auto', action: 'reply', feedback: REPLY_HANDED_OVER_FEEDBACK, key: 'auto-1@mine.example', resolved: FIXED_NOW_SEC });
    expect(noted()).toEqual([{ email: 'ask', thread: 't-ask', type: 'reply', value: 'auto-maybe-sent', source: 'agent_auto', sender: 'rahul@partner.example', timestamp: FIXED_NOW_SEC }]);
  });

  // Breaks: a proposal the user dismissed, or that went out already, is sent all the same.
  it('is refused when the proposal does not wait any more, and nothing is written', async () => {
    expect(repo.markReplyHandedOver('dec', '<a@b>')).toBe(true);
    expect(repo.markReplyHandedOver('dec', '<c@d>')).toBe(false);
    expect(repo.markReplyHandedOver('unknown', '<c@d>')).toBe(false);
    expect(noted()).toHaveLength(1);
    expect(decision()).toMatchObject({ key: 'a@b' });
  });

  // Breaks: the mark is half written: the reply is sent, and neither the proposal nor Activity shows it.
  it('is marked whole or not at all', () => {
    db.exec('ALTER TABLE user_action_log RENAME TO moved_away');
    expect(() => repo.markReplyHandedOver('dec', '<a@b>')).toThrow();
    expect(decision()).toEqual(waiting);
  });

  // Breaks: a reply the server refused is lost: neither sent nor offered as a draft.
  it('waits again, as before, when it was not sent', () => {
    repo.markReplyHandedOver('dec', '<a@b>');
    repo.settleHandedOverReply('dec', false);
    expect(decision()).toEqual(waiting);
    expect(noted()).toEqual([]);
  });

  // Breaks: a sent reply stays "may have been sent" beside "sent", or is offered again.
  it('keeps the proposal settled when it was sent, and leaves the entry to the caller', () => {
    repo.markReplyHandedOver('dec', '<a@b>');
    repo.settleHandedOverReply('dec', true);
    expect(decision()).toMatchObject({ status: 'auto', key: 'a@b' });
    expect(noted()).toEqual([]);
  });

  // Breaks: settling a reply late takes back what the user did with the proposal meanwhile.
  it('takes back only its own mark', async () => {
    repo.markReplyHandedOver('dec', '<a@b>');
    await repo.updateDecisionStatus('dec', 'rejected', null, 'dismissed by hand');
    repo.settleHandedOverReply('dec', false);
    expect(decision()).toMatchObject({ status: 'rejected', feedback: 'dismissed by hand' });
  });

  // Breaks: two programs answer each other for ever, or a conversation the user has taken up again never gets an automatic answer.
  it('is the last answer of the conversation until the user writes in it', async () => {
    const at = (n: number) => FIXED_NOW_SEC + n;
    const log = (id: string, timestamp: number, over: Partial<ActionSeed> & { value?: string } = {}) => {
      seedAction(db, { id, emailId: 'ask', threadId: 't-ask', actionType: 'reply', timestamp, ...over });
      if (over.value) db.prepare('UPDATE user_action_log SET action_value = ? WHERE id = ?').run(over.value, id);
    };
    expect(repo.lastAutomaticAnswerAt('t-ask')).toBeNull();
    log('drafted', at(1), { source: 'agent_auto' }); // drafted only
    log('elsewhere', at(2), { source: 'agent_auto', value: 'auto-sent', emailId: 'other', threadId: 't-other' });
    expect(repo.lastAutomaticAnswerAt('t-ask')).toBeNull();
    log('sent', at(10), { source: 'agent_auto', value: 'auto-sent' });
    expect(repo.lastAutomaticAnswerAt('t-ask')).toBe(at(10));
    log('read', at(20), { actionType: 'read' }); // reading is not writing
    expect(repo.lastAutomaticAnswerAt('t-ask')).toBe(at(10));
    log('own', at(30), { actionType: 'reply_all' });
    expect(repo.lastAutomaticAnswerAt('t-ask')).toBeNull();
    log('unsure', at(40), { source: 'agent_auto', value: 'auto-maybe-sent' });
    expect(repo.lastAutomaticAnswerAt('t-ask')).toBe(at(40));
    // Joined with another conversation since: the entry still names the old one.
    db.prepare("INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES ('t-new', 's', 'a', 'a', 1)").run();
    db.prepare("UPDATE emails SET thread_id = 't-new' WHERE id = 'ask'").run();
    expect(repo.lastAutomaticAnswerAt('t-new')).toBe(at(40));
  });

  // Breaks: a reply that may have been sent is learned as the user's own way of writing.
  it('does not count one that may have been sent as the user writing', () => {
    seedEmail(db, { id: 'out', threadId: 't-ask', tags: '|Sent|', from: 'me@mine.example', to: 'rahul@partner.example', inReplyTo: '<ask>', date: FIXED_NOW_SEC + 5 });
    repo.markReplyHandedOver('dec', '<out@mine.example>');
    repo.backfillFromHistory();
    expect((noted() as Array<{ source: string; type: string }>).filter((row) => row.source === 'history' && row.type === 'reply')).toEqual([]);
  });
});
