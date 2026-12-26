// Who the contact list shows, counts and finds. Real SQLite.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentRepository } from '../../src/repositories/agent-repository';
import { SQLiteStorage } from '../../src/sqlite-storage';

const NOW = 1_770_000_000;
let dir: string;
let storage: SQLiteStorage;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'contact-list-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'a.db'), sharedContactsPath: join(dir, 'contacts.db'), accountId: 'acct-a' });
  await storage.initialize();
});
afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

const db = () => (storage as any).db;
const person = async (email: string, name: string, facts: Record<string, unknown> = {}, columns: Record<string, unknown> = {}) => {
  const { id } = await storage.upsertContact({ email, name, receivedCount: 1, firstSeen: NOW, lastSeen: NOW } as never);
  const set = { enrichment: JSON.stringify(facts), ...columns };
  db().prepare(`UPDATE shared.contacts SET ${Object.keys(set).map((key) => `${key} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(set), id);
};
const list = async (options: Record<string, unknown> = {}) =>
  (await storage.getContacts({ limit: 50, offset: 0, sortBy: 'relevance', sortOrder: 'desc', ...options } as never)).map((contact) => contact.email);
/** The list and its count must never disagree. */
const search = async (text: string) => {
  const found = await list({ search: text });
  expect(await storage.getContactsCount(text)).toBe(found.length);
  return found.sort();
};

describe('company rows', () => {
  beforeEach(async () => {
    await person('priya@acme.test', 'Priya Rao', { companyName: 'Acme' });
    await storage.applyCompanyUrls('acme.test', { website: 'https://acme.test' });
    expect(db().prepare("SELECT email_count FROM shared.contacts WHERE email = 'company@acme.test'").get()).toEqual({ email_count: 0 });
  });

  // Breaks: typing a company in To offers "Acme <company@acme.test>", an
  // address that does not exist, ahead of the people who work there.
  it('are not listed, suggested, counted or asked for a photo', async () => {
    expect(await list()).toEqual(['priya@acme.test']);
    expect(await search('acme')).toEqual(['priya@acme.test']);
    expect(await storage.getContactsCount()).toBe(1);
    expect(await list({ contactType: 'unknown' })).toEqual(['priya@acme.test']);
    expect(new AgentRepository(db).getContactTypeCounts()).toEqual({ unknown: 1 });
    expect((await storage.getContactsNeedingAvatar(10, NOW)).map((contact) => contact.email)).toEqual(['priya@acme.test']);
  });

  // Breaks: somebody who really writes from company@… disappears.
  it('are shown once mail was exchanged with that very address', async () => {
    await storage.upsertContact({ email: 'company@acme.test', receivedCount: 1, emailCount: 1, firstSeen: NOW, lastSeen: NOW } as never);
    expect((await list()).sort()).toEqual(['company@acme.test', 'priya@acme.test']);
    expect(await storage.getContactsCount()).toBe(2);
    expect(new AgentRepository(db).getContactTypeCounts()).toEqual({ unknown: 2 });
  });

  // Breaks: rows from before the kind column, or with an empty category, vanish
  // from the list or from "Unclassified" while the counts still include them.
  it('do not take older rows with them', async () => {
    db().prepare("UPDATE shared.contacts SET contact_type = '' WHERE email = 'priya@acme.test'").run();
    expect(await list({ contactType: 'unknown' })).toEqual(['priya@acme.test']);
  });
});

describe('looking for a photo', () => {
  // Breaks: the date a contact was last looked up and the cutoff are in
  // different units, and the same people are looked up every five minutes.
  it('leaves a contact alone for as long as asked, in seconds', async () => {
    await person('priya@acme.test', 'Priya Rao');
    const due = async (at: number) => (await storage.getContactsNeedingAvatar(10, at)).length;
    const month = 30 * 86_400;
    const now = Math.floor(Date.now() / 1000);
    expect(await due(now - month)).toBe(1); // never looked up
    await storage.markContactAvatarChecked((await storage.getContactByEmail('priya@acme.test'))!.id);
    expect(await due(now - month)).toBe(0);
    expect(await due(now + 10)).toBe(1); // a month later
  });
});

describe('searching contacts', () => {
  beforeEach(async () => {
    await person('priya@client.test', 'Priya Rao', { companyName: 'Tata Power', designation: 'Buying Manager', personalPhone: '+919829012345', companyPhone: '+911414567890' });
    await person('ravi@client.test', 'Ravi Kumar', {}, { display_name: 'Ravi (plumber)', organization: 'Tata Steel', title: 'Engineer', phone: '+91 98111-22333' });
    await person('tata.sons@else.test', 'Nobody');
  });

  // Breaks: "Search name, email or company" finds nobody by their company, job
  // or phone, though the list shows them.
  it('finds a contact by any field the list shows', async () => {
    expect(await search('Tata Power')).toEqual(['priya@client.test']);
    expect(await search('tata')).toEqual(['priya@client.test', 'ravi@client.test', 'tata.sons@else.test']);
    expect(await search('buying manager')).toEqual(['priya@client.test']);
    expect(await search('engineer')).toEqual(['ravi@client.test']);
    expect(await search('plumber')).toEqual(['ravi@client.test']);
    expect(await search('priya@client')).toEqual(['priya@client.test']);
  });

  // Breaks: "Rao Priya" or "priya tata" finds nobody, or one matching word is enough.
  it('needs every word, in any order and in any field', async () => {
    expect(await search('Rao Priya')).toEqual(['priya@client.test']);
    expect(await search('  tata   rao ')).toEqual(['priya@client.test']);
    expect(await search('priya steel')).toEqual([]);
    // A word never matches across the end of one field and the start of the next.
    expect(await search('testpriya')).toEqual([]);
  });

  // Breaks: "lukasz" or "MÜLLER" finds nobody of that name, in Contacts and in the To field (audit CAL-D15).
  it('finds a name whatever its case and accents', async () => {
    await person('l.mueller@else.test', 'Łukasz Müller', { companyName: 'Großhandel Øst' });
    await person('zz@else.test', 'Zoe\u0308 Žižek', {}, { display_name: 'Tante Zoë' });
    for (const typed of ['łukasz', 'lukasz', 'ŁUKASZ', 'muller', 'MÜLLER', 'müller łukasz', 'grosshandel', 'GROẞ', 'ost']) expect(await search(typed)).toEqual(['l.mueller@else.test']);
    for (const typed of ['zizek', 'žižek', 'ZIZEK', 'zoë', 'tante zoe']) expect(await search(typed)).toEqual(['zz@else.test']);
    // An accent typed finds the name written without it too.
    expect(await search('prïya')).toEqual(['priya@client.test']);
    // By name before by company, as without accents.
    await person('new@else.test', 'Somebody', { companyName: 'Muller KG' }, { received_count: 900 });
    expect(await list({ search: 'muller' })).toEqual(['l.mueller@else.test', 'new@else.test']);
  });

  // Breaks: a sign that means "anything" to the database finds everybody.
  it('takes every sign as typed', async () => {
    await person('odd@else.test', '100%_\\ sure');
    for (const typed of ['%', '_', '\\', '%_\\']) expect(await search(typed)).toEqual(['odd@else.test']);
  });

  // Breaks: the search fails on the next connection: after signing in to another account, or after the database was opened again.
  it('works again after the database was opened again', async () => {
    expect(await search('priya')).toEqual(['priya@client.test']);
    await storage.close(); await storage.initialize();
    expect(await search('PRIYÄ')).toEqual(['priya@client.test']);
  });

  // Breaks: a phone number is found only when typed exactly as it is stored.
  it('finds a phone number however either side is punctuated', async () => {
    for (const typed of ['+91-98290-12345', '9829012345', '98290 12345', '(141)4567890']) {
      expect(await search(typed)).toEqual(['priya@client.test']);
    }
    expect(await search('9811122333')).toEqual(['ravi@client.test']);
    // Too short to be a number: looked for as text only.
    expect(await search('-2')).toEqual(['ravi@client.test']);
  });

  // Breaks: typing a colleague's company name in To pushes the person of that
  // name below everybody who works there.
  it('puts who is called that before who works there', async () => {
    db().prepare("UPDATE shared.contacts SET received_count = 500 WHERE email != 'tata.sons@else.test'").run();
    expect(await list({ search: 'tata' })).toHaveLength(3);
    expect((await list({ search: 'tata' }))[0]).toBe('tata.sons@else.test');
    expect((await list({ search: 'tata', sortOrder: 'asc' }))[0]).toBe('tata.sons@else.test');
  });

  // Breaks: one damaged profile makes every search fail; pasting a long text does.
  it('survives a damaged profile and a pasted text', async () => {
    db().prepare("UPDATE shared.contacts SET enrichment = '{broken' WHERE email = 'ravi@client.test'").run();
    expect(await search('steel')).toEqual(['ravi@client.test']);
    expect(await search(Array.from({ length: 5_000 }, (_, i) => `word${i}`).join(' '))).toEqual([]);
    expect(await search('   ')).toHaveLength(3);
  });
});
