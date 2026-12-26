// What the AI may read, spend a call on, label or count, for an account whose
// Trash, Spam, Drafts and Sent folders have names of their own. The queries knew
// the English names only: mail deleted into "Papierkorb" was downloaded, sent to
// the AI, sorted and shown as waiting for an answer.

/* eslint-disable import/order -- see sqlite-storage-emails.test.ts */
import { mkdtempSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { processingBreakdown } from '../../src/repositories/agent-eligibility';
import { AgentRepository } from '../../src/repositories/agent-repository';
import { AIRepository } from '../../src/repositories/ai-repository';
import * as emailRepoModule from '../../src/repositories/email-repository';

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));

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
vi.setConfig({ testTimeout: heavyTestTimeout(300), hookTimeout: heavyTestTimeout(300) });

const NOW = Math.floor(Date.now() / 1000);

// A name can hold what SQL text is made of.
const SPAM = "Müll AND 'Spam'";
const FOLDERS = ([
  ['f-inbox', 'INBOX', '\\Inbox'], ['f-clients', 'Kunden', null], ['f-trash', 'Papierkorb', '\\Trash'], ['f-spam', SPAM, '\\Junk'],
  ['f-drafts', 'Entwürfe', '\\Drafts'], ['f-sent', 'Gesendete Elemente', '\\Sent'],
] as const).map(([id, path, specialUse]) => ({
  id, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
  totalCount: 0, unreadCount: 0, specialUse, subscribed: true, createdAt: 1, updatedAt: 1,
} as FolderRecord));

let dir: string;
let storage: SQLiteStorage;
let db: Database.Database;
let agent: AgentRepository;
let ai: AIRepository;
let n: number;

/** One unread mail that waits for the AI, by the folders it is in. */
const add = (id: string, folders: string[], columns: Record<string, unknown> = {}) => {
  n += 1;
  const row: Record<string, unknown> = {
    id, message_id: `<${id}@x.test>`, thread_id: 'talk', folder_id: FOLDERS.find(({ path }) => path === folders[0])!.id, uid: n,
    tags: `|${folders.join('|')}|`, subject: id, from_address: `${id}@example.test`, to_address: 'me@example.test', date: NOW - 1000 + n,
    raw_body: '', clean_body: 'text', raw_body_len: 0, clean_body_len: 4, content_type: 'text', content_hash: id,
    extraction_status: 'done', agent_status: 'pending', ...columns,
  };
  db.prepare(`INSERT INTO emails (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((key) => `@${key}`).join(', ')})`).run(row);
};
/** The user's mail, a note to themselves, and what is thrown away, junk or their own writing. */
const PLACES: Array<[string, string[]]> = [
  ['new', ['INBOX']], ['client', ['Kunden']], ['to-self', ['INBOX', 'Gesendete Elemente']],
  ['trashed', ['Papierkorb']], ['label-trashed', ['INBOX', 'Papierkorb']], ['junk', [SPAM]], ['draft', ['Entwürfe']], ['sent', ['Gesendete Elemente']],
];
const fill = (columns?: Record<string, unknown>) => PLACES.forEach(([id, folders]) => add(id, folders, columns));
const ids = (rows: ReadonlyArray<{ id: string }>): string[] => rows.map(({ id }) => id).sort();
const LIVE = ['client', 'new', 'to-self'];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ai-own-folders-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await storage.initialize();
  await storage.syncFolders(FOLDERS);
  db = (storage as unknown as { db: Database.Database }).db;
  db.prepare("INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES ('talk', 's', '<a>', '<a>', 1)").run();
  agent = new AgentRepository(() => db);
  ai = new AIRepository(() => db, (row) => row);
  n = 0;
});
afterEach(async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('mail in Trash, Spam, Drafts and Sent, whatever the account calls them', () => {
  // Breaks: deleted mail, junk and the user's own drafts are sent to the AI, and
  // paid for; or a mail the user sent to themselves is never sorted.
  it('is never sent to the AI, by either pipeline', async () => {
    fill();
    expect(ids(agent.getEmailsPendingAgent(50))).toEqual(LIVE);
    expect(ids(agent.getEmailsPendingAgent(50, 100))).toEqual(LIVE);
    expect(ids(ai.getEligibleEmailsForAI(50) as never)).toEqual(LIVE);
    // The numbers the user watches count the same mail.
    expect([agent.countAgentEligible(), agent.countAgentEligible(100), agent.getPipelineStats().agentPending, await ai.getUnprocessedEmailCount()]).toEqual([3, 3, 3, 3]);
    for (const recentWindow of [0, 100]) {
      expect(processingBreakdown(db, { recentWindow })).toMatchObject({ eligibleNow: 3, unreadWithBody: 3, unreadNoBody: 0, agentPending: 3, pending: 3 });
    }
  });

  // Breaks: the AI progress bar stays below 100% for ever, on deleted mail
  // nothing will ever pick up; or turning AI on queues that mail again.
  it('is closed instead of waited for, and not queued again', () => {
    fill();
    expect(agent.getStuckPipelineRows().map(({ id, reason }) => `${id} ${reason}`).sort())
      .toEqual(['draft', 'junk', 'label-trashed', 'sent', 'trashed'].map((id) => `${id} disqualified`));
    expect(agent.healStuckPipelineRows(3600, NOW).disqualified).toBe(5);
    expect(agent.healStuckPipelineRows(3600, NOW).disqualified).toBe(0);
    expect(ids(agent.getEmailsPendingAgent(50))).toEqual(LIVE);

    db.prepare("UPDATE emails SET agent_status = 'done', ai_agent_failure_count = 1").run();
    expect(agent.requeueGivenUpForAgent(100)).toBe(2); // the Inbox only
    db.prepare("UPDATE emails SET agent_status = 'done'").run();
    expect(agent.requeueRecentInboxForAgent()).toBe(2);
    expect(ids(agent.getEmailsPendingAgent(50))).toEqual(['new', 'to-self']);
  });

  // Breaks: a category put on the deleted copy brings mail back from the Trash
  // on the server; or it is offered as important, or as waiting for an answer.
  it('gets no category on the server, and is on no list of what matters', () => {
    fill({ agent_status: 'done', label_status: 'pending', priority_score: 90 });
    const writing = ['draft', 'sent']; // labelled like all other mail, as before
    expect(ids(agent.getEmailsPendingLabel(50))).toEqual([...LIVE, ...writing].sort());
    expect(ids(agent.getEmailsByPriority(50))).toEqual([...LIVE, ...writing].sort());
    expect(agent.getWaitingUserActions(50).map(({ emailId }) => emailId).sort()).toEqual(LIVE);

    // The backlog from before there was a status, in the Inbox.
    db.prepare("UPDATE emails SET label_status = NULL, folder_id = 'f-inbox'").run();
    expect(ids(agent.getEmailsPendingLabel(50))).toEqual([...LIVE, ...writing].sort());
  });

  // Breaks: a sender of nothing but junk is learned as a person the user deals with.
  it('says nothing about the people in it', () => {
    fill();
    db.prepare("UPDATE folders SET special_use = NULL").run(); // a server that does not say what they are for
    db.prepare("UPDATE folders SET path = 'INBOX.Trash', name = 'Trash' WHERE id = 'f-trash'").run();
    db.prepare("UPDATE emails SET tags = '|INBOX.Trash|' WHERE id = 'trashed'").run();
    const evidence = new Map();
    expect([...agent.addContactEvidence(['new', 'trashed'], 'me@example.test', evidence)]).toEqual(['new@example.test']);
    for (const _step of agent.contactEvidenceSteps('me@example.test', evidence)) { /* to the end */ }
    expect(evidence.has('client@example.test')).toBe(true);
    expect(evidence.has('trashed@example.test')).toBe(false);
  });

  // Breaks: the app downloads the whole Trash and Spam of an account that names
  // them in its own language, before the mail the user reads.
  it('is not downloaded ahead of time', () => {
    fill({ clean_body: '', clean_body_len: 0 });
    add('dead', ['INBOX'], { clean_body: '', clean_body_len: 0, tags: '|INBOX|nobody|' });
    add('old', ['INBOX'], { clean_body: '', clean_body_len: 0, tags: '|INBOX|read|' });
    const wanted = [...LIVE, 'draft', 'sent'].sort();
    expect(storage.getUnreadEmailIdsWithoutBody().sort()).toEqual(wanted);
    expect(storage.countUnreadEmailsWithoutBody()).toBe(wanted.length);
    expect(storage.getSeedEmailIdsWithoutBody().sort()).toEqual([...wanted, 'old'].sort());
    expect(storage.countEmailsWithoutBody()).toBe(wanted.length + 1);
    expect(storage.getThreadSiblingsWithoutBody(['new']).sort()).toEqual([...wanted, 'old'].filter((id) => id !== 'new').sort());
  });

  // Breaks: an unreadable folder list reads as "no Trash of its own", and the
  // deleted mail goes to the AI after all.
  it('stops when the folders cannot be read', () => {
    fill();
    db.pragma('foreign_keys = OFF');
    db.exec('ALTER TABLE folders RENAME COLUMN path TO broken');
    expect(() => agent.getEmailsPendingAgent(50)).toThrow();
    expect(() => ai.getEligibleEmailsForAI(50)).toThrow();
    expect(() => processingBreakdown(db)).toThrow();
  });
});
