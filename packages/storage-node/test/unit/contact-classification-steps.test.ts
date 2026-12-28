// Reading a mailbox's evidence in pieces must say exactly what reading it whole
// said, and new mail must add to it exactly what it would have added.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAddresses } from '@sarvinbox/core';
import type Sqlite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRepository } from '../../src/repositories/agent-repository';
import {
  addRelationshipEvidence, classificationAddress, emptyRelationshipEvidence, type RelationshipEvidence,
} from '../../src/repositories/contact-classification';
import { newMigratedDb } from '../../src/test-support/test-db';

const OWN = ['me@our-company.example', 'me@second.example'];
const NOW = 1_790_000_000;

let db: Sqlite.Database;
let repo: AgentRepository;
beforeEach(() => {
  db = newMigratedDb();
  repo = new AgentRepository(() => db);
  const folder = db.prepare('INSERT INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)');
  for (const [id, use] of [['inbox', '\\Inbox'], ['sent', '\\Sent'], ['junk', '\\Junk'], ['bin', '\\Trash']]) folder.run(id, id, id, use);
  db.prepare("INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES ('t', 's', '1', '1', 1)").run();
});
afterEach(() => { db.close(); });

interface Mail { id: string; from: string; to?: string; subject?: string; folder?: string; tags?: string; unsubscribe?: string }
const store = (mails: Mail[]) => {
  const insert = db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, subject, from_address, to_address,
    date, clean_body, raw_body, content_type, content_hash, list_unsubscribe) VALUES (?, ?, 't', ?, 1, ?, ?, ?, ?, ?, ?, 'x', 'text', ?, ?)`);
  db.transaction(() => mails.forEach((mail) => insert.run(mail.id, `<${mail.id}>`, mail.folder ?? 'inbox', mail.tags ?? '|INBOX|',
    mail.subject ?? 'Hi', mail.from, mail.to ?? OWN[0], NOW, 'x'.repeat(6_000), mail.id, mail.unsubscribe ?? null)))();
};
const contacts = (emails: string[]) => {
  const insert = db.prepare("INSERT INTO shared.contacts (id, email, first_seen, last_seen, contact_type) VALUES (?, ?, 1, 1, 'unknown')");
  db.transaction(() => emails.forEach((email) => insert.run(email, email)))();
};
const typeOf = (email: string) => (db.prepare('SELECT contact_type AS type FROM shared.contacts WHERE email = ?').get(email) as { type: string }).type;
const drain = <T>(steps: Generator<void, T>): { steps: number; value: T } => {
  for (let count = 1; ; count += 1) { const step = steps.next(); if (step.done) return { steps: count, value: step.value }; }
};

/** The rule as it was written before the pass was cut into pieces: one query, every row. */
function wholeEvidence(): Map<string, RelationshipEvidence> {
  const evidence = new Map<string, RelationshipEvidence>();
  const about = (email: string) => evidence.get(email) ?? evidence.set(email, emptyRelationshipEvidence()).get(email)!;
  const skipped = ['spam', 'Spam', 'Trash', '[Gmail]/Spam', '[Gmail]/Trash', 'draft', 'Junk', 'Junk Email', 'Deleted Items', '\\Deleted', 'Drafts', '[Gmail]/Drafts'];
  for (const row of db.prepare('SELECT * FROM emails').all() as any[]) {
    if (skipped.some((tag) => row.tags.includes(`|${tag}|`)) || ['junk', 'bin'].includes(row.folder_id)) continue;
    const sender = classificationAddress(row.from_address);
    if (!sender) continue;
    if (OWN.includes(sender)) for (const to of parseAddresses(row.to_address)) addRelationshipEvidence(about(to.toLowerCase()), row, true);
    else addRelationshipEvidence(about(sender), row, false);
  }
  return evidence;
}

const SUBJECTS = ['Hi', 'Invoice #12', 'Re: Invoice #12', 'Purchase order 4', 'Request for quote', 'Interview invitation', 'Payment reminder', ''];
const TAGS = ['|INBOX|', '|INBOX|read|', '|Spam|', '|Trash|', '|Drafts|', '|INBOX|\\Deleted|', '|Work|'];
const pick = <T>(list: T[], n: number): T => list[n % list.length];
const mixed = (count: number, prefix = 'm'): Mail[] => Array.from({ length: count }, (_, i) => {
  const outgoing = i % 5 === 0;
  return {
    id: `${prefix}${i}`, subject: pick(SUBJECTS, i * 7 + 3), tags: pick(TAGS, i * 3), folder: pick(['inbox', 'inbox', 'sent', 'junk', 'inbox', 'bin'], i),
    from: outgoing ? pick(OWN, i) : i % 11 === 0 ? `Person ${i % 40} <P${i % 40}@Client.example>` : i % 97 === 0 ? 'not an address' : `p${i % 40}@client.example`,
    to: outgoing ? `"Q, R" <q${i % 23}@Client.example>, p${i % 40}@client.example` : OWN[0],
    unsubscribe: i % 13 === 0 ? '<mailto:off@list.example>' : i % 17 === 0 ? '  ' : undefined,
  };
});

describe('evidence read in pieces', () => {
  // Breaks: contacts change category, or lose it, because a page boundary, a
  // repeated sender or the unsubscribe shortcut dropped a message.
  it.each([0, 249, 250, 251, 1_100])('equals one pass over all %s messages', (count) => {
    store(mixed(count));
    const evidence = new Map<string, RelationshipEvidence>();
    const { steps } = drain(repo.contactEvidenceSteps(OWN, evidence));
    expect(evidence).toEqual(wholeEvidence());
    expect(steps).toBe(Math.floor(count / 250) + 1);
    expect(repo.getContactClassificationEvidence(OWN)).toEqual(evidence);
  });

  // Breaks: new mail counts differently from the same mail read at the next full pass.
  it('plus the mail that arrived since equals reading everything again', () => {
    store(mixed(300));
    const evidence = repo.getContactClassificationEvidence(OWN);
    const later = mixed(120, 'late');
    store(later);
    const people = repo.addContactEvidence([...later.map(({ id }) => id), 'gone'], OWN, evidence);
    expect(evidence).toEqual(wholeEvidence());
    expect(people.has('p7@client.example')).toBe(true);
    expect([...people].some((person) => OWN.includes(person))).toBe(false);
    // Reading the same message again, once its body is there, changes nothing.
    repo.addContactEvidence(['late0', 'late1'], OWN, evidence);
    expect(evidence).toEqual(wholeEvidence());
  });

  // Breaks: a step reads the whole mailbox, and the pauses between them are for nothing.
  it('parses a sender once and stops looking for an unsubscribe header it has found', () => {
    store(Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, from: 'news@shop.example', unsubscribe: i >= 3 ? '<mailto:off@shop.example>' : undefined })));
    const prepare = vi.spyOn(db, 'prepare');
    const evidence = new Map<string, RelationshipEvidence>();
    drain(repo.contactEvidenceSteps(OWN, evidence));
    expect(evidence.get('news@shop.example')).toEqual({ ...emptyRelationshipEvidence(), newsletter: true });
    expect(prepare.mock.calls.length).toBe(3); // the account's folders, one page, one reader for the header
  });
});

describe('classifying in pieces', () => {
  const people = Array.from({ length: 600 }, (_, i) => `v${String(i).padStart(3, '0')}@vendor.example`);
  const vendors = () => new Map(people.map((email) => [email, { ...emptyRelationshipEvidence(), vendor: true }]));

  // Breaks: contacts after the first piece are never classified, or a sender's
  // own row in the statistics keeps the old category.
  it('reaches every contact and the statistics of its sender', () => {
    contacts(people);
    db.prepare("INSERT INTO sender_stats (id, email, domain, first_seen, contact_type) VALUES ('s', ?, 'vendor.example', 1, 'newsletter')").run(people[599]);
    const { steps, value } = drain(repo.classifyContactSteps(OWN, vendors()));
    expect({ steps, value }).toEqual({ steps: 3, value: 600 });
    expect(new Set(people.map(typeOf))).toEqual(new Set(['vendor']));
    expect(db.prepare('SELECT contact_type AS type FROM sender_stats').get()).toEqual({ type: 'vendor' });
    expect(drain(repo.classifyContactSteps(OWN, vendors())).value).toBe(0);
  });

  // Breaks: one new message has all contacts classified again.
  it('touches only the people it was given', () => {
    contacts(people);
    const some = [...people.slice(0, 300), 'stranger@nowhere.example'];
    const { steps, value } = drain(repo.classifyContactSteps(OWN, vendors(), some));
    expect({ steps, value }).toEqual({ steps: 2, value: 300 });
    expect(typeOf(people[299])).toBe('vendor');
    expect(typeOf(people[300])).toBe('unknown');
    expect(drain(repo.classifyContactSteps(OWN, vendors(), [])).value).toBe(0);
  });

  // Breaks: a category the user chose between two pieces is overwritten.
  it('leaves a category the user sets meanwhile alone', () => {
    contacts(people);
    const steps = repo.classifyContactSteps(OWN, vendors());
    steps.next();
    repo.setContactType(people[599], 'personal', 1, 'user');
    drain(steps);
    expect(typeOf(people[599])).toBe('personal');
  });
});

// Two mailboxes, one directory: the second must not undo the first.
describe('a second mailbox', () => {
  let dir: string;
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('adds its evidence to the same map before anything is written', () => {
    dir = mkdtempSync(join(tmpdir(), 'classification-steps-'));
    db.close();
    db = newMigratedDb(':memory:', join(dir, 'contacts.db'));
    const other = newMigratedDb(':memory:', join(dir, 'contacts.db'));
    const evidence = new Map<string, RelationshipEvidence>();
    for (const [at, subject] of [[db, 'Invoice #1'], [other, 'Request for quote']] as const) {
      at.prepare("INSERT INTO folders (id, name, path) VALUES ('inbox', 'INBOX', 'INBOX')").run();
      at.prepare("INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES ('t', 's', '1', '1', 1)").run();
      at.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, subject, from_address, date, clean_body, raw_body, content_type, content_hash)
        VALUES ('e', '<e>', 't', 'inbox', 1, '|INBOX|', ?, 'ana@client.example', 1, '', '', 'text', 'h')`).run(subject);
      drain(new AgentRepository(() => at).contactEvidenceSteps(OWN, evidence));
    }
    other.close();
    expect(evidence.get('ana@client.example')).toMatchObject({ vendor: true, prospect: true });
  });
});
