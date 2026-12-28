// Facts filed under the wrong person: what may be written, and the one-time
// correction of what older versions stored. Real SQLite, one shared directory.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ContactEnrichment, EmailRecord, FolderRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SQLiteStorage } from '../../src/sqlite-storage';

const OFFICE = '+911414567890';
const RAJS = '+919829012345';
const OWN = ['acme.test'];
const NOW = 1_770_000_000;

let dir: string;
let storage: SQLiteStorage;
let own: () => ReadonlySet<string>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'contact-facts-'));
  own = () => new Set(['me@acme.test']);
  storage = new SQLiteStorage({
    dbPath: join(dir, 'a.db'), sharedContactsPath: join(dir, 'contacts.db'), accountId: 'acct-a', ownAddresses: () => own(),
  });
  await storage.initialize();
});
afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

const db = () => (storage as any).db;
const add = (email: string, name: string | null = null) => storage.upsertContact({ email, name, receivedCount: 1 } as never);
const apply = async (email: string, enrichment: ContactEnrichment, over: Record<string, unknown> = {}) => {
  const { id } = await add(email);
  return storage.applyContactEnrichment({ contactId: id, enrichment, enrichedThroughEmailAt: NOW, ...over } as never);
};
/** A row as an older version left it: the columns mirror the profile. */
const stored = async (email: string, facts: ContactEnrichment, over: Record<string, unknown> = {}) => {
  const { id } = await add(email);
  const row: Record<string, unknown> = {
    title: facts.designation ?? null, organization: facts.companyName ?? null, phone: facts.companyPhone ?? facts.personalPhone ?? null,
    enrichment_source: 'llm', phones_mined_through: NOW, ...over,
  };
  db().prepare(`UPDATE shared.contacts SET enrichment = ?, ${Object.keys(row).map((key) => `${key} = ?`).join(', ')} WHERE id = ?`)
    .run(JSON.stringify(facts), ...Object.values(row), id);
  return id as string;
};
const row = (email: string) => {
  const found = db().prepare('SELECT * FROM shared.contacts WHERE email = ?').get(email);
  return found ? { ...found, facts: JSON.parse(found.enrichment) } : null;
};

let received = 0;
/** One mail from `email`, whose From header calls them `fromName`. */
const receive = async (email: string, fromName: string, over: Partial<EmailRecord> = {}) => {
  const id = `m${received += 1}`;
  await storage.syncFolders([{ id: 'f-inbox', name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0, subscribed: true, createdAt: NOW, updatedAt: NOW }] as FolderRecord[]);
  await storage.insertEmailBatch([{
    id, messageId: `<${id}@mail.test>`, threadId: `t-${id}`, folderId: 'f-inbox', uid: received, tags: '|INBOX|', subject: 'Hi',
    fromAddress: email, fromName, toAddress: 'me@acme.test', date: NOW + received, receivedDate: NOW, cleanBody: 'hi', rawBody: 'hi',
    contentType: 'text', contentHash: id, hasAttachments: false, attachmentCount: 0, createdAt: NOW, updatedAt: NOW, ...over,
  } as EmailRecord]);
};

const PRIYA: ContactEnrichment = { fullName: 'Priya Sharma', companyName: 'Acme', companyDomain: 'acme.test', companyPhone: OFFICE, linkedinUrl: 'https://linkedin.com/in/priya' };
const WRONG_RAJ: ContactEnrichment = {
  fullName: 'Priya Sharma', designation: 'Product Specialist', companyName: 'Acme', companyDomain: 'acme.test',
  companyWebsite: 'https://www.acme.test', companyPhone: OFFICE, linkedinUrl: 'https://linkedin.com/in/priya', pronouns: 'he/him',
};

describe('writing facts read from mail', () => {
  // Breaks: whatever a review proposes is stored, so an outside person is shown
  // at the user's own company.
  it('keeps the user\'s own company off an outside contact, and links them to nobody', async () => {
    const raj = await apply('raj@client.test', WRONG_RAJ);
    expect(raj).toMatchObject({ title: null, organization: null, companyContactId: null });
    expect(raj.enrichment).toMatchObject({ companyName: null, companyDomain: null, companyWebsite: null, designation: null });
    expect((await apply('priya@acme.test', PRIYA)).organization).toBe('Acme');
  });

  // Breaks: support@ shows the title and mobile of whoever answered last.
  it('gives a shared mailbox no title and no direct phone, from a review or from Scan', async () => {
    const support = await apply('support@client.test', { designation: 'Support Lead', personalPhone: RAJS, companyName: 'Client Ltd', companyPhone: OFFICE });
    expect(support).toMatchObject({ title: null, organization: 'Client Ltd', phone: OFFICE });
    expect(support.enrichment).toMatchObject({ designation: null, personalPhone: null, companyPhone: OFFICE });
    await storage.applyPhoneClassification('support@client.test', null, RAJS);
    expect(row('support@client.test')).toMatchObject({ phone: null, facts: { personalPhone: null } });
    await apply('raj@client.test', { designation: 'Buyer' });
    await storage.applyPhoneClassification('raj@client.test', OFFICE, RAJS);
    expect(row('raj@client.test')).toMatchObject({ phone: RAJS, facts: { personalPhone: RAJS, companyPhone: OFFICE } });
  });

  // Breaks: while the accounts cannot be read, the user's own company goes onto
  // outsiders, or a profile the user saves loses its company.
  it('takes no employer from mail while the accounts cannot be read, and always the user\'s word', async () => {
    own = () => { throw new Error('locked'); };
    expect(await apply('raj@client.test', { ...WRONG_RAJ, designation: 'Buyer' })).toMatchObject({ title: 'Buyer', organization: null });
    expect((await apply('raj@client.test', { companyName: 'Acme' }, { source: 'user' })).organization).toBe('Acme');
  });
});

describe('correcting stored facts', () => {
  // Breaks: contacts that are already wrong stay wrong after the update.
  it('takes a colleague\'s signature off an outside contact, and only that', async () => {
    await stored('priya@acme.test', PRIYA, { phones_mined: JSON.stringify({ [OFFICE]: 5 }) });
    const link = await stored('company@acme.test', { companyName: 'Acme', companyDomain: 'acme.test' }, { kind: 'company' });
    await stored('raj@client.test', WRONG_RAJ, { company_contact_id: link, name: 'Raj Seth', phones_mined: JSON.stringify({ [OFFICE]: 2 }) });
    await stored('meera@client.test', { designation: 'Buyer', companyName: 'Client Ltd', companyDomain: 'client.test', personalPhone: RAJS });
    const before = [row('priya@acme.test'), row('meera@client.test'), row('company@acme.test')];

    expect(await storage.repairForeignContactFacts(OWN)).toBe(1);
    expect(row('raj@client.test')).toMatchObject({
      name: 'Raj Seth', title: null, organization: null, phone: null, company_contact_id: null, phones_mined_through: null,
      facts: { fullName: null, designation: null, companyName: null, companyDomain: null, companyWebsite: null, companyPhone: null, linkedinUrl: null, pronouns: 'he/him' },
    });
    // Colleagues, correct outside contacts and company rows are not touched.
    expect([row('priya@acme.test'), row('meera@client.test'), row('company@acme.test')]).toEqual(before);
    expect(await storage.repairForeignContactFacts(OWN)).toBe(0);
  });

  // Breaks: the correction wipes what the user entered by hand.
  it('never touches a field the user typed', async () => {
    await stored('raj@client.test', WRONG_RAJ, { enrichment_source: 'user' });
    await stored('meera@client.test', WRONG_RAJ, { title: 'My buyer', organization: 'Their firm', phone: '12345', name: 'Meera', display_name: 'Meera (work)' });
    const byUser = row('raj@client.test');
    expect(await storage.repairForeignContactFacts(OWN)).toBe(1);
    expect(row('raj@client.test')).toEqual(byUser);
    expect(row('meera@client.test')).toMatchObject({ title: 'My buyer', organization: 'Their firm', phone: '12345', name: 'Meera', display_name: 'Meera (work)' });
  });

  // Breaks: an outside contact keeps the user's office number, is merged with a
  // colleague through it, or loses their own number that a colleague quoted.
  it('takes a colleague\'s number back, and leaves the contact\'s own', async () => {
    await stored('priya@acme.test', { ...PRIYA, personalPhone: RAJS }, { phones_mined: JSON.stringify({ [OFFICE]: 5, [RAJS]: 1 }) });
    await stored('raj@client.test', { companyName: 'Client Ltd', companyPhone: OFFICE, personalPhone: RAJS }, {
      mobile_e164: OFFICE, person_id: 'p-1', phones_mined: JSON.stringify({ [OFFICE]: 2, [RAJS]: 9 }),
    });
    await storage.repairForeignContactFacts(OWN);
    expect(row('raj@client.test')).toMatchObject({
      organization: 'Client Ltd', phone: RAJS, mobile_e164: null, person_id: null, facts: { companyPhone: null, personalPhone: RAJS },
    });
    // A mobile alone is enough to correct the row.
    await stored('meera@client.test', { designation: 'Buyer' }, { mobile_e164: OFFICE, person_id: 'p-1' });
    expect(await storage.repairForeignContactFacts(OWN)).toBe(1);
    expect(row('meera@client.test')).toMatchObject({ title: 'Buyer', mobile_e164: null, person_id: null, phones_mined_through: NOW });
  });

  // Breaks: shared mailboxes and other companies' sites keep the wrong facts;
  // the next review records the wrong job as one the person used to have.
  it('corrects shared mailboxes, other companies\' sites and the open history entry', async () => {
    await stored('support@client.test', { designation: 'Support Lead', personalPhone: RAJS, companyPhone: OFFICE });
    const raj = await apply('raj@client.test', { designation: 'Buyer', companyName: 'Client Ltd' });
    db().prepare("UPDATE shared.contacts SET enrichment = json_set(enrichment, '$.companyWebsite', 'https://vendor.test') WHERE id = ?").run(raj.id);
    db().prepare("UPDATE shared.contact_enrichment_history SET enrichment = json_set(enrichment, '$.companyWebsite', 'https://vendor.test') WHERE contact_id = ?").run(raj.id);
    expect(await storage.repairForeignContactFacts([])).toBe(2);
    expect(row('support@client.test')).toMatchObject({ title: null, phone: OFFICE, facts: { designation: null, personalPhone: null, companyPhone: OFFICE } });
    expect(row('raj@client.test')).toMatchObject({ title: 'Buyer', organization: 'Client Ltd', facts: { companyWebsite: null } });
    expect((await storage.getContactEnrichmentHistory(raj.id))[0]).toMatchObject({ designation: 'Buyer', effectiveTo: null, enrichment: { companyWebsite: null } });
  });

  // Breaks: a company and title the user saves while the correction is pausing
  // are overwritten with the copy it read before.
  it('leaves alone what the user saves while it runs', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 450; i += 1) ids.push(await stored(`p${i}@client.test`, WRONG_RAJ));
    const running = storage.repairForeignContactFacts(OWN); // the first piece is done when this returns
    await storage.applyContactEnrichment({ contactId: ids[449], enrichment: { companyName: 'Typed Ltd', designation: 'Typed Title' }, enrichedThroughEmailAt: NOW, source: 'user' } as never);
    db().prepare('DELETE FROM shared.contacts WHERE id = ?').run(ids[448]);
    db().prepare("UPDATE shared.contacts SET enrichment = ? WHERE id = ?").run(JSON.stringify({ designation: 'New Buyer' }), ids[447]);
    expect(await running).toBe(447);
    expect(row('p449@client.test')).toMatchObject({ title: 'Typed Title', organization: 'Typed Ltd', enrichment_source: 'user', facts: { companyName: 'Typed Ltd', designation: 'Typed Title' } });
    expect(row('p447@client.test').facts).toEqual({ designation: 'New Buyer' });
    expect(row('p448@client.test')).toBeNull();
    expect(row('p446@client.test').facts.companyName).toBeNull();
  });

  // Breaks: a colleague's private address loses that colleague's own name, link
  // and mobile, and shows only the address.
  it('keeps a colleague\'s own details on their private address', async () => {
    const mobile = '+919811122333';
    const priya = { ...PRIYA, personalPhone: mobile };
    await stored('priya@acme.test', priya, { phones_mined: JSON.stringify({ [OFFICE]: 5, [mobile]: 5 }), mobile_e164: mobile, person_id: 'p-priya' });
    const theirs = { name: 'Priya Sharma', mobile_e164: mobile, person_id: 'p-priya', phones_mined: JSON.stringify({ [mobile]: 1 }) };
    await stored('sharma.priya7@gmail.com', priya, theirs); // the address says it
    await stored('ps1987@gmail.com', priya, theirs); //        only her mail says it
    await stored('priya@client.test', priya, theirs); //       somebody else with the same first name
    await receive('ps1987@gmail.com', 'Sharma, Priya');
    await receive('priya@client.test', 'Priya Nair');
    await receive('priya@client.test', 'Priya Sharma', { authStatus: JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail' }) });

    expect(await storage.repairForeignContactFacts(OWN)).toBe(3);
    for (const email of ['sharma.priya7@gmail.com', 'ps1987@gmail.com']) {
      expect(row(email)).toMatchObject({
        name: 'Priya Sharma', organization: null, mobile_e164: mobile, person_id: 'p-priya',
        facts: { fullName: 'Priya Sharma', linkedinUrl: PRIYA.linkedinUrl, personalPhone: mobile, companyName: null, companyPhone: null },
      });
    }
    // Not her: the details go, and the contact gets the name in their own mail.
    expect(row('priya@client.test')).toMatchObject({
      name: 'Priya Nair', mobile_e164: null, person_id: null, facts: { fullName: null, linkedinUrl: null, personalPhone: null },
    });
  });

  // Breaks: somebody at a free provider other than Gmail loses their own shop's
  // site in this correction, which runs only once.
  it.each(['gmail.com', 'yahoo.in', 'hotmail.co.uk', 'gmx.de', 'fastmail.com', 'ymail.com'])('takes no company off an address at %s', async (host) => {
    await stored(`meera@${host}`, { companyName: 'Das Bakery', companyDomain: 'dasbakery.test', companyWebsite: 'https://dasbakery.test' });
    expect(await storage.repairForeignContactFacts(OWN)).toBe(0);
    expect(storage.getSignatureFacts()).toHaveLength(1);
  });

  // Breaks: a few thousand contacts block the app, or a damaged profile stops
  // the correction of everybody after it.
  it('works in pieces and passes over a profile it cannot read', async () => {
    await stored('raj@client.test', WRONG_RAJ);
    db().prepare("UPDATE shared.contacts SET enrichment = 'null' WHERE email = 'raj@client.test'").run();
    for (let i = 0; i < 205; i += 1) await stored(`p${i}@client.test`, WRONG_RAJ);
    let turns = 0;
    let running = true;
    const count = () => { turns += 1; if (running) setImmediate(count); };
    setImmediate(count);
    expect(await storage.repairForeignContactFacts(OWN)).toBe(205);
    running = false;
    expect(turns).toBeGreaterThan(0);
  });
});

describe('facts that mail proves wrong', () => {
  // Breaks: a profile the user saved, or a company's own entry, is judged by mail.
  it('lists what mail supplied, and nothing the user saved', async () => {
    const id = await stored('vik@gmail.com', { designation: 'Manager', companyName: 'Vendor Ltd', department: '', otherSocials: [] });
    await stored('typed@gmail.com', { companyName: 'Vendor Ltd' }, { enrichment_source: 'user' });
    await stored('company@vendor.test', { companyName: 'Vendor Ltd' }, { kind: 'company' });
    await stored('none@gmail.com', { pronouns: 'he/him' });
    await stored('broken@gmail.com', { companyName: 'Vendor Ltd' });
    db().prepare("UPDATE shared.contacts SET enrichment = '{' WHERE email = 'broken@gmail.com'").run();
    expect(storage.getSignatureFacts()).toEqual([{ id, email: 'vik@gmail.com', name: null, facts: { designation: 'Manager', companyName: 'Vendor Ltd' } }]);
  });

  // Breaks: clearing a wrong company leaves its site, or takes the title too.
  it('takes off just the company and what describes it', async () => {
    const link = await stored('company@vendor.test', { companyName: 'Vendor Ltd' }, { kind: 'company' });
    const id = await stored('vik@gmail.com', { designation: 'Manager', companyName: 'Vendor Ltd', companyDomain: 'vendor.test', companyWebsite: 'https://vendor.test' }, { company_contact_id: link });
    // Judged against a company it no longer has: left alone.
    expect(storage.correctSignatureFacts(id, { companyName: 'Other Ltd' }, { companyName: null })).toBe(false);
    expect(storage.correctSignatureFacts(id, { companyName: 'Vendor Ltd' }, { companyName: null })).toBe(true);
    expect(row('vik@gmail.com')).toMatchObject({
      title: 'Manager', organization: null, company_contact_id: null, phones_mined_through: NOW,
      facts: { designation: 'Manager', companyName: null, companyDomain: null, companyWebsite: null },
    });
    // The company itself is a company still.
    expect(row('company@vendor.test').organization).toBe('Vendor Ltd');
    expect(storage.correctSignatureFacts(id, { companyName: 'Vendor Ltd' }, { companyName: null })).toBe(false);
    expect(storage.correctSignatureFacts('no-such-id', { companyName: 'Vendor Ltd' }, { companyName: null })).toBe(false);
  });

  // Breaks: Peter's mobile goes from Greta's page, but the two stay one person,
  // she keeps his name, or Scan files his number again from what it kept.
  it('takes off somebody else\'s phone, name and link to that person', async () => {
    await receive('gf77@gmail.com', 'Greta Free');
    const id = await stored('gf77@gmail.com', { fullName: 'Peter Other', designation: 'Sales Manager', personalPhone: RAJS, companyPhone: OFFICE }, {
      name: 'Peter Other', phone: RAJS, mobile_e164: RAJS, person_id: 'p-peter', phones_mined: JSON.stringify({ [RAJS]: 2 }),
    });
    const was = storage.getSignatureFacts()[0].facts;
    expect(storage.correctSignatureFacts(id, was, { fullName: null, designation: null, personalPhone: null })).toBe(true);
    expect(row('gf77@gmail.com')).toMatchObject({
      name: 'Greta Free', title: null, phone: OFFICE, mobile_e164: null, person_id: null, phones_mined_through: null,
      facts: { fullName: null, designation: null, personalPhone: null, companyPhone: OFFICE },
    });
  });

  // Breaks: a signature read as one line leaves "Karl Kurz Sales Manager
  // Kurzwerk GmbH" as the company, on the contact, the company and the history.
  it('puts the right reading in place of the wrong one', async () => {
    const karl = await apply('karl@kurzwerk.test', { designation: 'Best regards', companyName: 'Karl Kurz Sales Manager Kurzwerk GmbH', companyDomain: 'kurzwerk.test' });
    const was = storage.getSignatureFacts()[0].facts;
    expect(storage.correctSignatureFacts(karl.id, was, { designation: 'Sales Manager', companyName: 'Kurzwerk GmbH' })).toBe(true);
    expect(row('karl@kurzwerk.test')).toMatchObject({
      title: 'Sales Manager', organization: 'Kurzwerk GmbH', company_contact_id: karl.companyContactId,
      facts: { designation: 'Sales Manager', companyName: 'Kurzwerk GmbH', companyDomain: 'kurzwerk.test' },
    });
    expect(row('company@kurzwerk.test')).toMatchObject({ name: 'Kurzwerk GmbH', organization: 'Kurzwerk GmbH' });
    expect(await storage.getContactEnrichmentHistory(karl.id)).toMatchObject([{ designation: 'Sales Manager', organization: 'Kurzwerk GmbH', effectiveTo: null }]);
  });

  // Breaks: a company, title or phone the user typed is overwritten.
  it('keeps what the user typed over it', async () => {
    const id = await stored('vik@gmail.com', { companyName: 'Vendor Ltd', designation: 'Manager', personalPhone: RAJS }, { organization: 'His own shop', title: 'Baker', phone: '12345', name: 'Vik' });
    expect(storage.correctSignatureFacts(id, storage.getSignatureFacts()[0].facts, { companyName: null, designation: null, personalPhone: null })).toBe(true);
    expect(row('vik@gmail.com')).toMatchObject({ organization: 'His own shop', title: 'Baker', phone: '12345', name: 'Vik' });
  });

  // Breaks: Scan files a forwarded number on a free-mail contact again, from
  // the numbers it kept; or it reads everybody else's mail once more too.
  it('has Scan read the mail of free-mail contacts again', async () => {
    await stored('vik@gmail.com', { personalPhone: RAJS });
    await stored('raj@client.test', { personalPhone: RAJS });
    storage.readFreeMailPhonesAgain();
    expect(row('vik@gmail.com').phones_mined_through).toBeNull();
    expect(row('raj@client.test').phones_mined_through).toBe(NOW);
  });
});
