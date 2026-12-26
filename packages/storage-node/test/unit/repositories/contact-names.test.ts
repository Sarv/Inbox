// Who may name a contact.
//
// A display name in a mail header is whatever its sender typed, and the first
// name seen for an address is the one the directory keeps. That once put
// "American Express" on the user's own address, in the To field of their own
// composer. These tests pin the three rules that prevent it: mail never names
// one of the user's own addresses, mail that failed sender authentication never
// names anyone, and what the user typed beats both. Real production schema.

import type { ContactRecord, EmailRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ContactRepository } from '../../../src/repositories/contact-repository';
import { newMigratedDb } from '../../../src/test-support/test-db';

const NOW = 1_770_000_000;
const ME = 'me@home.example';
const WORK = 'me@work.example';
const FAILED = JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail', overall: 'fail' });
const PASSED = JSON.stringify({ spf: 'pass', dkim: 'pass', dmarc: 'pass', overall: 'pass' });

let db: Database.Database;
/** What the account registry says; a test swaps it for one that cannot be read. */
let ownAddresses: () => ReadonlySet<string>;
let repo: ContactRepository;

const unreadable = (): never => { throw new Error('registry locked'); };
const mail = (over: Partial<EmailRecord>): EmailRecord => ({ date: NOW, ...over } as EmailRecord);
const contact = async (email: string): Promise<ContactRecord> => {
  const found = await repo.getByEmail(email);
  if (!found) throw new Error('no such contact');
  return found;
};

beforeEach(() => {
  db = newMigratedDb();
  ownAddresses = () => new Set([ME, WORK]);
  repo = new ContactRepository(() => db, () => 'acct-home', () => ownAddresses());
});
afterEach(() => { db.close(); });

describe('mail never names one of the user\'s own addresses', () => {
  // The reported bug: one forged From, and the user is "American Express".
  it('ignores the name in a From that claims to be the user, on a new contact and an existing one', async () => {
    await repo.extractFromEmail(mail({ fromAddress: 'Me@Home.example', fromName: 'American Express' }), 'received');
    expect((await contact(ME)).name).toBeNull();
    await repo.extractFromEmail(mail({ fromAddress: ME, fromName: 'American Express', authStatus: PASSED }), 'received');
    expect(await contact(ME)).toMatchObject({ name: null, receivedCount: 2 });
  });

  // Picking the wrong suggestion once wrote the wrong name into a To header;
  // reading it back from Sent would restore it after every repair.
  it('ignores the name in the To and Cc of mail the user sent', async () => {
    await repo.extractFromEmail(mail({
      toAddress: `American Express <${ME}>, Bob <bob@else.example>`, ccAddress: `Billing <${WORK}>`,
    }), 'sent');
    expect((await contact(ME)).name).toBeNull();
    expect((await contact(WORK)).name).toBeNull();
    expect((await contact('bob@else.example')).name).toBe('Bob');
  });

  // The directory is shared: mail in one account must not name another
  // account's address either.
  it('covers every configured account, not only the mailbox the mail arrived in', async () => {
    await repo.extractFromEmail(mail({ fromAddress: WORK, fromName: 'Payroll' }), 'received');
    expect((await contact(WORK)).name).toBeNull();
  });

  // A removed account's address is an ordinary contact again.
  it('lets mail name an address once it is no longer the user\'s', async () => {
    ownAddresses = () => new Set([ME]);
    await repo.extractFromEmail(mail({ fromAddress: WORK, fromName: 'Successor' }), 'received');
    expect((await contact(WORK)).name).toBe('Successor');
  });

  // "Could not read the accounts" must not read as "none of these are mine".
  // The contact is still recorded, and named by the next mail once it can be.
  it('names nobody while the accounts cannot be read, then recovers', async () => {
    ownAddresses = unreadable;
    await repo.extractFromEmail(mail({ fromAddress: 'bob@else.example', fromName: 'Bob' }), 'received');
    expect(await contact('bob@else.example')).toMatchObject({ name: null, receivedCount: 1 });
    ownAddresses = () => new Set([ME]);
    await repo.extractFromEmail(mail({ fromAddress: 'bob@else.example', fromName: 'Bob' }), 'received');
    expect(await contact('bob@else.example')).toMatchObject({ name: 'Bob', receivedCount: 2 });
  });
});

describe('mail that failed authentication never names a contact', () => {
  // A forged message would otherwise choose what a real person is called, for
  // good. It still counts as mail from that address.
  it('keeps a forged name off a new contact and off a nameless one, and takes the genuine one', async () => {
    const forged = mail({ fromAddress: 'bob@else.example', fromName: 'Your Bank', authStatus: FAILED });
    await repo.extractFromEmail(forged, 'received');
    await repo.extractFromEmail(forged, 'received');
    expect(await contact('bob@else.example')).toMatchObject({ name: null, receivedCount: 2 });
    await repo.extractFromEmail(mail({ fromAddress: 'bob@else.example', fromName: 'Bob', authStatus: PASSED }), 'received');
    expect((await contact('bob@else.example')).name).toBe('Bob');
  });

  // Older mail has no verdict. Reading that as a failure would leave every
  // sender of a long-time user's mail nameless on a rescan.
  it('still takes the name from mail with no verdict', async () => {
    await repo.extractFromEmail(mail({ fromAddress: 'bob@else.example', fromName: 'Bob' }), 'received');
    expect((await contact('bob@else.example')).name).toBe('Bob');
  });
});

describe('signature review never names one of the user\'s own addresses', () => {
  const review = async (email: string, fullName: string, source?: 'user') => {
    const { id } = await repo.upsert({ email, receivedCount: 1 });
    return repo.applyEnrichment({
      contactId: id, enrichment: { fullName, designation: 'Manager' }, enrichedThroughEmailAt: NOW, source,
    });
  };

  // A signature is mail text: without this, the AI review would put the name
  // back on the row, and in the profile the screen falls back to.
  it('keeps the name out of the contact and its profile, but keeps the rest', async () => {
    const own = await review(ME, 'American Express');
    expect(own.name).toBeNull();
    expect(own.enrichment).toMatchObject({ fullName: null, designation: 'Manager' });
    expect((await review('bob@else.example', 'Bob Stone')).name).toBe('Bob Stone');
  });

  // A profile saved before this rule may still hold the wrong name; the next
  // review must not copy it from there onto the nameless contact.
  it('does not promote a wrong name an older review left in the profile', async () => {
    const { id } = await repo.upsert({ email: ME, receivedCount: 1 });
    db.prepare('UPDATE contacts SET enrichment = ? WHERE id = ?').run(JSON.stringify({ fullName: 'American Express' }), id);
    expect((await review(ME, 'Anyone')).name).toBeNull();
  });

  // A review that finishes while the accounts are unreadable must neither add
  // a name nor drop the one a contact already has.
  it('leaves the stored name as it was while the accounts cannot be read', async () => {
    await review('bob@else.example', 'Bob Stone');
    ownAddresses = unreadable;
    expect(await review('bob@else.example', 'Someone Else'))
      .toMatchObject({ name: 'Bob Stone', enrichment: { fullName: 'Bob Stone' } });
    expect(await review('new@else.example', 'Newcomer')).toMatchObject({ name: null, enrichment: { fullName: null } });
  });

  // What the user enters for themselves is theirs to decide.
  it('accepts a profile the user saved', async () => {
    expect((await review(ME, 'Asha Rao', 'user')).name).toBe('Asha Rao');
  });
});

describe('repairOwnNames', () => {
  const nameRow = (email: string, name: string | null, enrichment: object | null = null, source: string | null = null) => {
    db.prepare('UPDATE contacts SET name = ?, enrichment = ?, enrichment_source = ?, updated_at = 1 WHERE email = ?')
      .run(name, enrichment && JSON.stringify(enrichment), source, email);
  };

  beforeEach(async () => {
    for (const email of [ME, WORK, 'bob@else.example']) await repo.upsert({ email, receivedCount: 1 });
  });

  // If this breaks, everyone already hit by the bug keeps the wrong name: new
  // mail alone never corrects a row that has one.
  it('replaces a wrong name on every own address, in the profile too, and touches nobody else', async () => {
    nameRow(ME, 'American Express', { fullName: 'American Express', designation: 'Manager' }, 'llm');
    nameRow(WORK, 'Payroll');
    nameRow('bob@else.example', 'Bob', { fullName: 'Bob' }, 'llm');
    expect(repo.repairOwnNames(new Map([[ME, 'Asha Rao'], [WORK, null]]))).toBe(2);
    expect(await contact(ME)).toMatchObject({ name: 'Asha Rao', enrichment: { fullName: 'Asha Rao', designation: 'Manager' } });
    expect((await contact(WORK)).name).toBeNull();
    expect(await contact('bob@else.example')).toMatchObject({ name: 'Bob', enrichment: { fullName: 'Bob' } });
  });

  // It runs again and again; a second run that still writes would keep telling
  // the Contacts page to reload.
  it('changes nothing the second time', async () => {
    nameRow(ME, 'American Express', { fullName: 'American Express' }, 'llm');
    const own = new Map<string, string | null>([[ME, 'Asha Rao'], [WORK, null]]);
    expect(repo.repairOwnNames(own)).toBe(1);
    const after = db.prepare('SELECT * FROM contacts ORDER BY email').all();
    expect(repo.repairOwnNames(own)).toBe(0);
    expect(db.prepare('SELECT * FROM contacts ORDER BY email').all()).toEqual(after);
  });

  // A correct name with a wrong profile would come back on screen wherever the
  // name is missing.
  it('corrects a wrong profile name even when the contact has the right one', async () => {
    nameRow(ME, null, { fullName: 'American Express' }, 'llm');
    expect(repo.repairOwnNames(new Map([[ME, null]]))).toBe(1);
    expect((await contact(ME)).enrichment?.fullName).toBeNull();
  });

  // The user's own words are never "repaired" away.
  it('keeps the name the user typed and a profile they saved', async () => {
    nameRow(ME, 'American Express', { fullName: 'Asha R.' }, 'user');
    await repo.update((await contact(ME)).id, { displayName: 'Myself' });
    repo.repairOwnNames(new Map([[ME, null]]));
    expect(await contact(ME)).toMatchObject({ name: null, displayName: 'Myself', enrichment: { fullName: 'Asha R.' } });
  });

  // An address nobody has written to must not appear in the address book.
  it('does not create a contact for an own address that has none', async () => {
    expect(repo.repairOwnNames(new Map([['new@home.example', 'Asha Rao']]))).toBe(0);
    expect(await repo.getByEmail('new@home.example')).toBeNull();
  });
});

describe('the mail a contact is reviewed from', () => {
  const insert = (id: string, date: number, auth: string | null) => {
    db.prepare(`INSERT OR IGNORE INTO folders (id, name, path) VALUES ('f1', 'INBOX', 'INBOX')`).run();
    db.prepare(`INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES (?, 's', ?, ?, ?)`)
      .run(`t-${id}`, id, id, date);
    db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, tags, subject, from_address, date, clean_body, raw_body,
        content_type, content_hash, auth_status) VALUES (?, ?, ?, 'f1', '|INBOX|', 's', 'bob@else.example', ?, 'body', 'body', 'text', ?, ?)`)
      .run(id, `<${id}>`, `t-${id}`, date, `h-${id}`, auth);
  };
  const reviewed = async (limit: number) =>
    (await repo.getRecentInboundEmails('bob@else.example', limit)).map((email) => email.id);

  // A forged message's signature would put a stranger's name and phone number
  // on a real contact; and forged mail must not use up the places of real mail.
  it('leaves out mail that failed authentication and reads on past it', async () => {
    insert('old', NOW, null);
    insert('real', NOW + 1, PASSED);
    for (let i = 0; i < 4; i += 1) insert(`forged-${i}`, NOW + 10 + i, FAILED);
    insert('newest', NOW + 20, PASSED);
    expect(await reviewed(2)).toEqual(['newest', 'real']);
    expect(await reviewed(20)).toEqual(['newest', 'real', 'old']);
  });

  // An address forged thousands of times must not make one review read it all.
  it('stops after a bounded number of forged messages', async () => {
    insert('real', NOW, PASSED);
    for (let i = 0; i < 10; i += 1) insert(`forged-${i}`, NOW + 10 + i, FAILED);
    expect(await reviewed(1)).toEqual([]);
  });
});

// Breaks: words of the user's own mail go to the AI provider as if they were a contact's signature (audit AI-25).
describe('who is due for a review of their signature', () => {
  const written = async (address: string) => {
    db.prepare(`INSERT OR IGNORE INTO folders (id, name, path) VALUES ('f1', 'INBOX', 'INBOX')`).run();
    const { id } = await repo.upsert({ email: address, receivedCount: 1 } as never);
    db.prepare(`INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES (?, 's', ?, ?, ?)`).run(`t-${address}`, address, address, NOW);
    db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, tags, subject, from_address, date, clean_body, raw_body, content_type, content_hash)
        VALUES (?, ?, ?, 'f1', '|INBOX|', 's', ?, ?, 'body', 'body', 'text', ?)`).run(address, `<${address}>`, `t-${address}`, address, NOW, address);
    return id;
  };
  const due = async (options = {}) => (await repo.getEnrichmentCandidates(options)).map((candidate) => candidate.email).sort();

  it('is never one of the user\'s own addresses, in any account', async () => {
    await written(ME.toUpperCase()); await written(WORK); await written('bob@else.example');
    const amy = await written('amy@else.example');
    expect(await due()).toEqual(['amy@else.example', 'bob@else.example']);
    // Together with the ones that wait, and before the limit is counted.
    expect(await due({ excludeContactIds: [amy], limit: 1 })).toEqual(['bob@else.example']);
  });

  it('is nobody while the own addresses cannot be read, and everybody again after', async () => {
    await written(ME); await written('bob@else.example');
    const readable = ownAddresses;
    ownAddresses = unreadable;
    expect(await due()).toEqual([]);
    ownAddresses = readable;
    expect(await due()).toEqual(['bob@else.example']);
  });
});

describe('sorting contacts by name', () => {
  // Sorted by the hidden mail name, a renamed contact looks out of order.
  it('uses the name the user typed, else the one from mail', async () => {
    for (const [email, name] of [['a@x.example', 'Alpha'], ['b@x.example', 'Beta'], ['c@x.example', 'Gamma']]) {
      await repo.upsert({ email, name });
    }
    await repo.update((await contact('a@x.example')).id, { displayName: 'Zed' });
    await repo.update((await contact('b@x.example')).id, { displayName: '' });
    const sorted = await repo.getAll({ limit: 10, offset: 0, sortBy: 'name', sortOrder: 'asc' });
    expect(sorted.map((row) => row.email)).toEqual(['b@x.example', 'c@x.example', 'a@x.example']);
  });

  // Breaks: "Łukasz" and "andrea" stand after every other name, where nobody looks for them.
  it('puts a name where its letters belong, whatever its case and accents', async () => {
    for (const name of ['Zoe', 'Łukasz Müller', 'andrea', 'Maria', 'Émile', 'Lena', 'Tom']) await repo.upsert({ email: `${name.length}${name.charCodeAt(0)}@x.example`, name });
    const names = async (sortOrder: 'asc' | 'desc') => (await repo.getAll({ limit: 20, offset: 0, sortBy: 'name', sortOrder })).map((row) => row.name);
    const alphabet = ['andrea', 'Émile', 'Lena', 'Łukasz Müller', 'Maria', 'Tom', 'Zoe'];
    expect(await names('asc')).toEqual(alphabet);
    expect(await names('desc')).toEqual([...alphabet].reverse());
  });

  // Breaks: everybody without a name is piled up before A, although the list shows them by their address.
  it('puts somebody without a name where their address belongs', async () => {
    for (const [email, name] of [['m@x.example', 'Bea'], ['carl.gauss@x.example', null], ['n@x.example', 'Dora']] as const) await repo.upsert({ email, name: name ?? undefined });
    const sorted = await repo.getAll({ limit: 10, offset: 0, sortBy: 'name', sortOrder: 'asc' });
    expect(sorted.map((row) => row.email)).toEqual(['m@x.example', 'carl.gauss@x.example', 'n@x.example']);
  });

  // Breaks: a contact is on two pages, or on none, when several are alike in what is sorted by.
  it.each(['name', 'emailCount', 'lastSeen', 'relevance'])('keeps every contact on one page when many are alike (%s)', async (sortBy) => {
    for (const id of ['d', 'b', 'e', 'a', 'c']) await repo.upsert({ email: `${id}@x.example`, name: 'Info' });
    db.prepare('UPDATE shared.contacts SET last_seen = 1700000000').run();
    const pages = [];
    for (const offset of [0, 2, 4]) pages.push(...await repo.getAll({ limit: 2, offset, sortBy, sortOrder: 'desc' }));
    expect(pages.map((row) => row.email)).toEqual(['a', 'b', 'c', 'd', 'e'].map((id) => `${id}@x.example`));
  });
});
