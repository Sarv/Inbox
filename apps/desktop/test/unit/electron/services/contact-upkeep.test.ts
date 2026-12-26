// Corrections of stored contacts, and Scan, on real databases: the
// real account registry reader, two real mailboxes sharing one directory.
import { getEventBus, getLogLevel, installNodeSignatureSplitter, setLogLevel, setLogSink, type ContactEnrichment } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  open: [] as Array<{ accountId: string | null; storage: any }>,
  handlers: new Map<string, (...args: any[]) => any>(),
  sent: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/nowhere', getName: () => 'Sarv Inbox Test', isPackaged: false },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/oauth-token-store', () => ({ loadAccounts: async () => [] }));
vi.mock('../../../../electron/services/imap-account-store', () => ({ loadImapAccount: async () => null }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ loadPrimaryAccountId: () => null }));
vi.mock('../../../../electron/services/account-target', () => ({
  AccountUnavailableError: class extends Error {},
  openAccountStorages: () => h.open,
}));
vi.mock('../../../../electron/shared', () => ({
  getAccountIdForStorage: (storage: object) => h.open.find((one) => one.storage === storage)?.accountId ?? null,
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: h.sent } }),
  requireStorage: () => h.open[0].storage,
  getStorageFor: (id: string) => h.open.find((one) => one.accountId === id)?.storage ?? null,
  getAllAccountRuntimes: () => h.open.map(({ accountId, storage }) => [accountId, { storage }]),
}));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerContactsHandlers } from '../../../../electron/ipc/contacts-handlers';
import { resetFakeCoreDb, state as coreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { forgetAccountRuns } from '../../../../electron/services/account-run-marks';
import { readOwnAddresses, upsertRegistryAccount } from '../../../../electron/services/accounts-registry';
import { startContactClassificationRefresh, stopContactClassificationRefresh } from '../../../../electron/services/contact-classification-service';
import { formerAccountKeys, runContactUpkeep, startContactUpkeep, stopContactUpkeep } from '../../../../electron/services/contact-upkeep';
import { contactDirectory, mailRecord, settle, T0, type ContactDirectory } from '../../../helpers/contact-directory';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

const WORK = 'acct-sentinel-acme-test--imap-acme-test';
const WORK_BEFORE = 'acct-sentinel-acme-test';
const HOME = 'acct-sentinel-home-test--imap-home-test';
const ASHA = 'asha.sentinel@client.test';

let directory: ContactDirectory;
let logs: CapturedLogs;

const addAccount = (id: string, email: string) => upsertRegistryAccount({
  id, email, imapConfig: { host: 'imap.example.com', username: email }, smtpConfig: null, smtpConfigured: false,
});

const mailbox = (accountId: string) => directory.mailbox(accountId, readOwnAddresses);
const mail: typeof mailRecord = (id, over) => mailRecord(id, { fromAddress: ASHA, ...over });
const emailCount = async (storage: SQLiteStorage) => (await storage.getContactByEmail(ASHA))?.emailCount;
/** What an older version left behind: every count of this account twice. */
const doubleCounts = (storage: SQLiteStorage) => {
  const db = (storage as any).db;
  db.prepare('UPDATE shared.contact_accounts SET email_count = email_count * 2, received_count = received_count * 2').run();
  db.prepare('UPDATE shared.contacts SET email_count = email_count * 2, received_count = received_count * 2').run();
};
const recountDone = (accountId: string) => coreDb.meta.has(`contact-recount:v1:${accountId}`);

beforeEach(() => {
  resetFakeCoreDb();
  directory = contactDirectory(h.open);
  h.sent.mockClear();
  addAccount(WORK, 'sentinel@acme.test');
  addAccount(HOME, 'sentinel@home.test');
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(async () => {
  stopContactUpkeep();
  vi.useRealTimers();
  // No correction may write who it was about, or whose mailbox it was.
  const leaked = logs.containing('sentinel');
  logs.stop();
  await directory.close();
  expect(leaked).toEqual([]);
});

describe('opening Contacts and typing a recipient', () => {
  // Breaks: each time Contacts opens or a letter is typed in To, every message
  // of every account is read first, and the window waits for it.
  it('reads no mail, and puts the user\u2019s own name right only when Contacts opens', async () => {
    const work = await mailbox(WORK);
    await work.insertEmailBatch([mail('w1')]);
    await settle();
    const agent = (work as any).getRepositories().agent;
    const reads = [vi.spyOn(agent, 'contactEvidenceSteps'), vi.spyOn(agent, 'addContactEvidence'), vi.spyOn(agent, 'classifyContactSteps')];
    const names = vi.spyOn(work, 'repairOwnContactNames');
    const list = (search?: string) => h.handlers.get('contacts:list')!({}, { limit: 15, offset: 0, search });
    registerContactsHandlers();
    expect((await list('ash')).data.total).toBe(1);
    expect(names).not.toHaveBeenCalled();
    expect((await list()).data.total).toBe(1);
    expect(names).toHaveBeenCalledTimes(1);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  // Breaks: the real pass and the real mailbox disagree about what a step is,
  // and new mail never reaches its sender's category.
  it('still shows the category new mail gives a contact', async () => {
    const work = await mailbox(WORK);
    await work.insertEmailBatch([mail('w1')]);
    await settle();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    startContactClassificationRefresh();
    try {
      vi.advanceTimersByTime(30_000);
      await settle(40);
      expect((await work.getContactByEmail(ASHA))?.contactType).toBeNull();
      await work.insertEmailBatch([mail('w2', { subject: 'Invoice #12 for March' })]);
      await settle();
      getEventBus().emit({ type: 'email:synced', email: { id: 'w2' }, folder: 'INBOX', isNew: true, timestamp: 0 } as any);
      vi.advanceTimersByTime(30_000);
      await settle(40);
      expect((await work.getContactByEmail(ASHA))?.contactType).toBe('vendor');
    } finally { stopContactClassificationRefresh(); }
  });
});

describe('correcting stored names', () => {
  // Breaks: "Shop News" stays "shop.test"; or damaged names are "corrected"
  // from headers that are still damaged, recorded as done, and stay damaged.
  it('names services at once, and damaged names after that account\u2019s headers were repaired', async () => {
    const work = await mailbox(WORK);
    await work.insertEmailBatch([mail('w1', { fromName: '\u0141ukasz' }), mail('w2', { fromAddress: 'news@shop.test', fromName: 'Shop News' })]);
    await settle();
    const store = (email: string, name: string) => (work as any).db.prepare('UPDATE shared.contacts SET name = ? WHERE email = ?').run(name, email);
    store(ASHA, 'Aukasz');
    store('news@shop.test', 'shop.test');
    const nameOf = async (email: string) => (await work.getContactByEmail(email))?.name;

    const home = await mailbox(HOME);
    home.saveHeaderRepair([], { done: true }); // another account is further
    await runContactUpkeep();
    expect(await nameOf('news@shop.test')).toBe('Shop News');
    expect(await nameOf(ASHA)).toBe('Aukasz');
    expect(coreDb.meta.has(`contact-damaged-names:v1:${WORK}`)).toBe(false);

    expect(coreDb.meta.has(`contact-damaged-names:v1:${HOME}`)).toBe(true);

    // The mark could not be read: that is not "repaired".
    const locked = vi.spyOn(work, 'getHeaderRepairState').mockImplementation(() => { throw new Error('sentinel database is locked'); });
    await runContactUpkeep();
    expect(await nameOf(ASHA)).toBe('Aukasz');
    locked.mockRestore();

    work.saveHeaderRepair([], { done: true });
    await runContactUpkeep();
    expect(await nameOf(ASHA)).toBe('\u0141ukasz');
    expect(coreDb.meta.has(`contact-damaged-names:v1:${WORK}`)).toBe(true);
  });
});

describe('the recount', () => {
  // Breaks: after the update, people who wrote once still show "2 emails".
  it('corrects doubled counts of every open account once, and tells Contacts', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    await work.insertEmailBatch([mail('w1'), mail('w2')]);
    await home.insertEmailBatch([mail('h1')]);
    await settle();
    doubleCounts(work);
    expect(await emailCount(work)).toBe(6);

    await runContactUpkeep();
    expect(await emailCount(work)).toBe(3);
    expect(h.sent).toHaveBeenCalledExactlyOnceWith('contacts:updated');
    expect(recountDone(WORK) && recountDone(HOME)).toBe(true);

    // Nothing left the mailbox: a later start neither reads it nor repaints Contacts.
    const again = vi.spyOn(work, 'recountContacts');
    await runContactUpkeep();
    expect(again).not.toHaveBeenCalled();
    expect(h.sent).toHaveBeenCalledTimes(1);
  });

  // Breaks: "Received 3" stays above "1 opened of 1 received" for good after
  // mail was deleted, or a count that went wrong is never put right again.
  it('runs again when mail left the mailbox, and otherwise once a day', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    await work.insertEmailBatch([mail('w1'), mail('w2')]);
    await settle();
    vi.useFakeTimers({ toFake: ['Date'] });
    await runContactUpkeep();
    h.sent.mockClear();
    const counted = [vi.spyOn(work, 'recountContacts'), vi.spyOn(home, 'recountContacts')];
    const runs = async (laterMs: number) => {
      vi.setSystemTime(Date.now() + laterMs);
      for (const count of counted) count.mockClear();
      await runContactUpkeep();
      return counted.map((count) => count.mock.calls.length);
    };
    await work.deleteEmail('w2');
    expect(await runs(10 * 60_000)).toEqual([1, 0]);
    expect(await emailCount(work)).toBe(1);
    expect(h.sent).toHaveBeenCalledExactlyOnceWith('contacts:updated');

    const quiet = logs.lines.length;
    expect(await runs(23 * 3_600_000)).toEqual([0, 0]);
    doubleCounts(work);
    expect(await runs(3_600_000)).toEqual([1, 1]);
    expect(await emailCount(work)).toBe(1);
    // Only the account that had something to correct says so.
    expect(logs.lines.slice(quiet).filter((line) => line.includes('contact-recount'))).toHaveLength(1);
  });

  // Breaks: one busy database costs the other account its correction, or a
  // correction that never finished is recorded as done.
  it('runs again after a failure, and does not hold up the other account', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    await work.insertEmailBatch([mail('w1')]);
    await settle();
    doubleCounts(work);
    vi.spyOn(work, 'recountContacts').mockRejectedValueOnce(new Error('sentinel database is locked'));

    await runContactUpkeep();
    expect([recountDone(WORK), recountDone(HOME)]).toEqual([false, true]);
    await runContactUpkeep();
    expect(recountDone(WORK)).toBe(true);
    expect(await emailCount(home)).toBe(1);
  });

  // Breaks: when what already ran cannot be read (or written), every check
  // walks the whole mailbox again, or the correction is taken as done.
  it('does nothing while the record cannot be read, and repeats what it could not record', async () => {
    const work = await mailbox(WORK);
    const recount = vi.spyOn(work, 'recountContacts');
    coreDb.fail.add('meta-read');
    await runContactUpkeep();
    expect(recount).not.toHaveBeenCalled();
    coreDb.fail.clear();
    coreDb.fail.add('meta-write');
    await runContactUpkeep();
    coreDb.fail.clear();
    expect(recountDone(WORK)).toBe(false);
    await runContactUpkeep();
    expect(recountDone(WORK)).toBe(true);
    expect(recount).toHaveBeenCalledTimes(2);
  });

  // Breaks: two accounts of the same person under an old and a new id lose one
  // of them, or an unreadable registry reads as "nobody uses the old id".
  it('folds an earlier id only when no account uses it', async () => {
    expect(formerAccountKeys(WORK)).toEqual([WORK_BEFORE]);
    expect(formerAccountKeys(WORK_BEFORE)).toEqual([]);
    addAccount(WORK_BEFORE, 'sentinel@acme.test');
    expect(formerAccountKeys(WORK)).toEqual([]);
    coreDb.fail.add('select');
    expect(() => formerAccountKeys(WORK)).toThrow();
  });

  // Breaks: the slot of an account that is not known yet is recorded under
  // "null", and the real account is never corrected.
  it('waits for an account that has no id yet', async () => {
    const work = await mailbox(WORK);
    h.open[0].accountId = null;
    const recount = vi.spyOn(work, 'recountContacts');
    await runContactUpkeep();
    expect(recount).not.toHaveBeenCalled();
    expect([...coreDb.meta.keys()].filter((key) => key.includes('recount'))).toEqual([]);
  });

  // Breaks: the correction runs during startup, twice at once, or keeps running
  // after the pipeline stopped.
  it('starts well after launch, checks again later, and stops', async () => {
    const work = await mailbox(WORK);
    const recount = vi.spyOn(work, 'recountContacts').mockResolvedValue({ scanned: 0, changed: 0 });
    vi.useFakeTimers();
    startContactUpkeep();
    startContactUpkeep();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recount).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(recount).toHaveBeenCalledTimes(1);
    coreDb.meta.clear();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(recount).toHaveBeenCalledTimes(2);
    coreDb.meta.clear();
    stopContactUpkeep();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(recount).toHaveBeenCalledTimes(2);
  });
});

describe('an account that is removed', () => {
  const remove = async (accountId: string) => {
    const at = h.open.findIndex((one) => one.accountId === accountId);
    await h.open.splice(at, 1)[0].storage.close();
    coreDb.rows.delete(accountId);
  };

  // Breaks: people keep the mail of a removed account in their numbers, and have
  // it twice when the account is added again.
  it('leaves everyone\u2019s counts, and is counted once when it is added again', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    await work.insertEmailBatch([mail('w1')]);
    await home.insertEmailBatch([mail('h1'), mail('h2')]);
    await settle();
    await runContactUpkeep();
    expect(await emailCount(work)).toBe(3);

    await remove(HOME);
    forgetAccountRuns(HOME); // what wiping its data does
    h.sent.mockClear();
    await runContactUpkeep();
    expect(await emailCount(work)).toBe(1);
    expect(h.sent).toHaveBeenCalledExactlyOnceWith('contacts:updated');

    // Added again so soon that its two messages were counted on top of the old share.
    (work as any).db.prepare('INSERT INTO shared.contact_accounts (email, account_id, email_count, received_count) VALUES (?, ?, 4, 4)').run(ASHA, HOME);
    addAccount(HOME, 'sentinel@home.test');
    await mailbox(HOME);
    await runContactUpkeep();
    expect(await emailCount(work)).toBe(3);
  });

  // Breaks: accounts that cannot be read, are still being added, or were not
  // recounted yet are taken for removed ones, and everybody loses their mail.
  it('is not mistaken for one that cannot be read, is new, or was not counted yet', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    await work.insertEmailBatch([mail('w1')]);
    await home.insertEmailBatch([mail('h1')]);
    await settle();
    const kept = vi.spyOn(work, 'keepContactCountsOf');
    vi.spyOn(home, 'recountContacts').mockRejectedValueOnce(new Error('sentinel database is locked'));
    await runContactUpkeep(); // the other account was not counted
    coreDb.fail.add('select');
    await runContactUpkeep(); // the accounts cannot be read
    coreDb.fail.clear();
    const accounts = new Map(coreDb.rows);
    coreDb.rows.clear();
    await runContactUpkeep(); // there are none
    expect(kept).not.toHaveBeenCalled();
    coreDb.rows.set(WORK, accounts.get(WORK)!);
    await runContactUpkeep(); // one is open and not on the list yet
    expect(kept).toHaveBeenCalledTimes(1);
    expect(await emailCount(work)).toBe(2);
  });
});

describe('Scan', () => {
  // Breaks: each press of Scan adds the whole mailbox to everyone's numbers
  // again, twice for mail that carries two folders.
  it('shows the same counts however often it is pressed', async () => {
    const work = await mailbox(WORK);
    await work.insertEmailBatch([mail('w1'), mail('w2')]);
    await settle();
    registerContactsHandlers();
    for (let press = 0; press < 2; press += 1) {
      expect(await h.handlers.get('contacts:scan')!()).toMatchObject({ success: true, data: { emailsScanned: 2 } });
      expect(await emailCount(work)).toBe(2);
      expect((await work.getSenderStats(ASHA))?.receivedCount).toBe(2);
    }
  });
});

describe('the one-time correction of contact facts', () => {
  const VENDOR = 'vik.sentinel@gmail.com';
  const factsDone = () => coreDb.meta.has('contact-facts:v2');
  const stored = async (storage: SQLiteStorage, email: string, enrichment: ContactEnrichment) => {
    const { id } = await storage.upsertContact({ email, receivedCount: 1 } as never);
    (storage as any).db.prepare("UPDATE shared.contacts SET enrichment = ?, title = ?, organization = ?, enrichment_source = 'llm' WHERE id = ?")
      .run(JSON.stringify(enrichment), enrichment.designation ?? null, enrichment.companyName ?? null, id);
  };
  const facts = async (storage: SQLiteStorage, email: string) => (await storage.getContactByEmail(email));
  const signature = (name: string) => `Hello.\n\nRegards,\n${name}\nSales Manager\nVendor Ltd`;

  // Breaks: outside contacts keep the user's own company after the update.
  it('takes the user\'s own company off outside contacts, once', async () => {
    const work = await mailbox(WORK);
    await mailbox(HOME);
    await stored(work, ASHA, { designation: 'Product Specialist', companyName: 'Acme', companyWebsite: 'https://www.acme.test' });

    await runContactUpkeep();
    expect(await facts(work, ASHA)).toMatchObject({ title: null, organization: null, enrichment: { companyName: null, companyWebsite: null } });
    expect(factsDone()).toBe(true);
    const again = vi.spyOn(work, 'repairForeignContactFacts');
    await runContactUpkeep();
    expect(again).not.toHaveBeenCalled();
  });

  // Breaks: an account that is still closed, or accounts that cannot be read,
  // are taken for "no evidence", and correct employers are removed.
  it('waits until every account is open and readable', async () => {
    const work = await mailbox(WORK);
    await stored(work, ASHA, { companyName: 'Acme' });
    await runContactUpkeep();
    expect(factsDone()).toBe(false);
    const home = await mailbox(HOME);
    vi.spyOn(home, 'getRecentInboundEmailsForContact').mockRejectedValueOnce(new Error('sentinel locked'));
    await stored(work, VENDOR, { companyName: 'Vendor Ltd' });
    await runContactUpkeep();
    expect(factsDone()).toBe(false);
    expect((await facts(work, VENDOR))?.organization).toBe('Vendor Ltd');
    await runContactUpkeep();
    expect(factsDone()).toBe(true);
  });

  // Breaks: a free-mail contact keeps the employer from a signature they only
  // forwarded; or one whose own signature shows it, in another account or in
  // mail that is gone, loses it.
  it('keeps a free-mail contact\'s employer only when their own signature shows it', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    const body = (text: string) => ({ rawBody: text, cleanBody: text });
    await work.insertEmailBatch([
      mail('f1', { fromAddress: 'forwarder.sentinel@gmail.com', fromName: 'Ravi', ...body(signature('Anita Rao')) }),
      mail('v1', { fromAddress: VENDOR, fromName: null, ...body('Vendor Ltd sends the quote today.') }),
    ]);
    await home.insertEmailBatch([mail('v2', { fromAddress: VENDOR, fromName: null, ...body(signature('Vik Das')) })]);
    await settle();
    for (const email of ['forwarder.sentinel@gmail.com', VENDOR, 'gone.sentinel@gmail.com']) {
      await stored(work, email, { designation: 'Sales Manager', companyName: 'Vendor Ltd' });
    }
    await runContactUpkeep();
    expect(await facts(work, 'forwarder.sentinel@gmail.com')).toMatchObject({ organization: null, title: null });
    expect(await facts(work, VENDOR)).toMatchObject({ organization: 'Vendor Ltd', title: 'Sales Manager' });
    expect(await facts(work, 'gone.sentinel@gmail.com')).toMatchObject({ organization: 'Vendor Ltd', title: 'Sales Manager' });
  });

  const PETERS = 'As promised.\n\nBest regards,\nPeter Other\nSales Manager\nMobile +49 171 1230001\nhttps://linkedin.com/in/peter-other';
  const PETERS_MOBILE = '+491711230001';
  const text = (plain: string) => ({ rawBody: plain, cleanBody: plain, contentType: 'text' as const });
  const html = (plain: string) => ({ rawBody: `<div>${plain.replace(/\n/g, '<br>')}</div>`, cleanBody: plain, contentType: 'html' as const });

  // Breaks: Greta keeps Peter's title and mobile from the signature she once
  // forwarded, Scan puts his mobile back, or her own details go with his.
  it.each([['plain text', text], ['HTML', html]])('takes somebody else\'s title and phone off a free-mail contact, and Scan leaves them off (%s)', async (_kind, body) => {
    const work = await mailbox(WORK);
    await mailbox(HOME);
    const greta = 'greta.sentinel@gmail.com';
    const peter = 'po.sentinel@gmail.com';
    await work.insertEmailBatch([
      mail('g1', { fromAddress: greta, fromName: 'Greta Free', ...body(PETERS) }),
      mail('p1', { fromAddress: peter, fromName: 'Peter Other', ...body(PETERS) }),
    ]);
    await settle();
    const wrong = { designation: 'Sales Manager', personalPhone: PETERS_MOBILE, linkedinUrl: 'https://linkedin.com/in/peter-other', twitterUrl: 'https://x.com/greta' };
    for (const email of [greta, peter]) {
      await stored(work, email, wrong);
      (work as any).db.prepare('UPDATE shared.contacts SET phone = ?, phones_mined = ?, phones_mined_through = 9999999999 WHERE email = ?')
        .run(PETERS_MOBILE, JSON.stringify({ [PETERS_MOBILE]: 1 }), email);
    }
    await runContactUpkeep();
    // What no mail shows (her twitter link) proves nothing and stays.
    const right = { title: null, phone: null, enrichment: { designation: null, personalPhone: null, linkedinUrl: null, twitterUrl: 'https://x.com/greta' } };
    expect(await facts(work, greta)).toMatchObject(right);
    expect(await facts(work, peter)).toMatchObject({ title: 'Sales Manager', phone: PETERS_MOBILE, enrichment: wrong });

    registerContactsHandlers();
    expect(await h.handlers.get('contacts:scan')!()).toMatchObject({ success: true });
    expect(await facts(work, greta)).toMatchObject({ phone: null, enrichment: { personalPhone: null } });
    expect(await facts(work, peter)).toMatchObject({ phone: PETERS_MOBILE });
  });

  // Breaks: an address that only ever forwarded Peter's signature was given his
  // name, and that name now vouches for his title and phone; or a number that
  // Scan kept from before is filed on her page again.
  it('does not let a name from that signature vouch for it, nor Scan use the numbers it kept', async () => {
    const work = await mailbox(WORK);
    await mailbox(HOME);
    const nameless = 'x77.sentinel@gmail.com';
    const lena = 'lena.sentinel@gmail.com';
    await work.insertEmailBatch([
      mail('n1', { fromAddress: nameless, fromName: null, ...text(PETERS) }),
      mail('l1', { fromAddress: lena, fromName: 'Lena Free', ...text(PETERS) }),
    ]);
    await settle();
    await stored(work, nameless, { fullName: 'Peter Other', designation: 'Sales Manager' });
    await stored(work, lena, {});
    const db = (work as any).db;
    db.prepare("UPDATE shared.contacts SET name = 'Peter Other' WHERE email = ?").run(nameless);
    db.prepare('UPDATE shared.contacts SET phones_mined = ?, phones_mined_through = 9999999999 WHERE email = ?').run(JSON.stringify({ [PETERS_MOBILE]: 1 }), lena);
    await runContactUpkeep();
    expect(await facts(work, nameless)).toMatchObject({ name: null, title: null, enrichment: { fullName: null, designation: null } });
    registerContactsHandlers();
    await h.handlers.get('contacts:scan')!();
    expect(await facts(work, lena)).toMatchObject({ phone: null, enrichment: { personalPhone: null } });
  });

  // It runs once, right after the update, and nothing puts back what it takes.
  describe('what it must leave alone', () => {
    const ravi = 'rk99.sentinel@gmail.com';
    const RAVIS = { fullName: 'Ravi Kumar', designation: 'Sales Manager', companyName: 'Kumar Traders', personalPhone: '+919829012345' };
    const RAVIS_SIGNATURE = 'Regards,\nRavi Kumar\nSales Manager\nKumar Traders\nM: +91 98290 12345';
    const quoted = (body: string) => `On Mon, 12 May 2025 at 10:00, Ravi Kumar <${ravi}> wrote:\n${body.split('\n').map((line) => `> ${line}`).join('\n')}`;
    const isRight = async (work: SQLiteStorage, email: string, enrichment: ContactEnrichment) => {
      const contact = await facts(work, email);
      expect(contact).toMatchObject({ title: enrichment.designation ?? null, organization: enrichment.companyName ?? null, enrichment });
      return contact;
    };
    const runWith = async (from: string, fromName: string | null, enrichment: ContactEnrichment, ...bodies: string[]) => {
      const work = await mailbox(WORK);
      await mailbox(HOME);
      await work.insertEmailBatch(bodies.map((body, index) => mail(`m${index}`, { fromAddress: from, fromName, ...text(body) })));
      await settle();
      await stored(work, from, enrichment);
      if (enrichment.fullName) (work as any).db.prepare('UPDATE shared.contacts SET name = ? WHERE email = ?').run(enrichment.fullName, from);
      await runContactUpkeep();
      expect(factsDone()).toBe(true);
      return work;
    };

    // The window has only the built-in rules. Main installs its own reader at
    // startup, once and for good, so that one comes second here as well.
    describe.each(['the built-in rules', 'the reader main installs'])('signatures found by %s', (reader) => {
      beforeAll(() => { if (reader !== 'the built-in rules') installNodeSignatureSplitter(); });

      // Breaks: somebody who lately answers without a signature loses their own
      // name, title, company and number, because their answers quote it.
      it.each([
        ['a quoted signature', `Yes, on Monday.\n\n${quoted(RAVIS_SIGNATURE)}`],
        ['a quoted signature with no quote marks', `Yes, on Monday.\n\nOn Mon, 12 May 2025 at 10:00, Ravi Kumar <${ravi}> wrote:\n${RAVIS_SIGNATURE}`],
        ['only a first name, and a full one in the quote', `Yes, on Monday.\n\nRegards,\nRavi\n\n${quoted('Shall we meet? Kumar Traders, Sales Manager')}`],
        ['somebody else\u2019s signature in the quote', `Yes, on Monday.\n\nOn Mon, 12 May 2025 at 10:00, Anita Rao <anita@vendor.test> wrote:\n> Regards,\n> Anita Rao\n> Sales Manager\n> Kumar Traders\n> +91 98290 12345`],
        ['nothing but prose with the same words', 'The Sales Manager of Kumar Traders, Ravi Kumar, is on +91 98290 12345.'],
        ['a sign-off that names nobody', 'See below.\n\nRegards,\nSales Manager\n+91 98290 12345'],
      ])('%s', async (_what, body) => {
        const work = await runWith(ravi, 'Ravi Kumar', RAVIS, body, body);
        expect(await isRight(work, ravi, RAVIS)).toMatchObject({ name: 'Ravi Kumar' });
      });

      // Breaks: "CTO" goes because Peter, whose signature was forwarded, is a Director.
      it('a title whose letters stand inside another word', async () => {
        const cto = { designation: 'CTO', companyName: 'Berg' };
        await isRight(await runWith('ab77.sentinel@gmail.com', 'Anna Berg', cto, 'Can we meet in October? The doctor said yes.',
          'See below.\n\nRegards,\nPeter Other\nDirector\nBergmann Ltd'), 'ab77.sentinel@gmail.com', cto);
      });

      // Breaks: the title and number of everybody with a short name go with the update.
      it.each([['Bo Li', 'boli88.sentinel@gmail.com'], ['\u738B\u4F1F', 'w88.sentinel@163.com']])('the details of %s', async (name, address) => {
        const own = { designation: 'Sales Manager', personalPhone: '+46701234567' };
        await isRight(await runWith(address, name, own, `Hello.\n\nRegards,\n${name}\nSales Manager\nMobile +46 70 123 45 67`), address, own);
      });

      // Breaks: the name on the mail itself is taken off, because another mail of theirs came without one.
      it('a name that any of their mail has in From', async () => {
        const work = await mailbox(WORK);
        const home = await mailbox(HOME);
        await work.insertEmailBatch([mail('r1', { fromAddress: ravi, fromName: null, ...text(`Hello.\n\n${RAVIS_SIGNATURE}`) })]);
        await home.insertEmailBatch([mail('r2', { fromAddress: ravi, fromName: 'Ravi Kumar', ...text('Hello.') })]);
        await settle();
        await stored(work, ravi, RAVIS);
        (work as any).db.prepare("UPDATE shared.contacts SET name = 'Ravi Kumar' WHERE email = ?").run(ravi);
        await runContactUpkeep();
        expect(await isRight(work, ravi, RAVIS)).toMatchObject({ name: 'Ravi Kumar' });
      });

      // Breaks: two people of one shop write from Gmail, and the shop's site
      // goes off the page of the one who once forwarded the other's signature.
      it('what their own signature shows as well', async () => {
        const shop = { companyWebsite: 'https://www.kumartraders.test', linkedinUrl: 'https://linkedin.com/in/anita-rao' };
        const work = await runWith(ravi, 'Ravi Kumar', shop, `Hello.\n\n${RAVIS_SIGNATURE}\nwww.kumartraders.test`,
          'See below.\n\nRegards,\nAnita Rao\nwww.kumartraders.test\nhttps://linkedin.com/in/anita-rao');
        expect((await facts(work, ravi))?.enrichment).toMatchObject({ companyWebsite: shop.companyWebsite, linkedinUrl: null });
      });

      // The other side: what does stand in Peter's signature still goes.
      it('but not what a forwarded signature gave them', async () => {
        const work = await runWith(ravi, 'Ravi Kumar', { fullName: 'Peter Other', designation: 'Sales Manager', personalPhone: PETERS_MOBILE }, PETERS);
        expect(await facts(work, ravi)).toMatchObject({ name: 'Ravi Kumar', title: null, enrichment: { fullName: null, designation: null, personalPhone: null } });
      });
    });
  });

  // Breaks: Karl stays "Best regards" at "Karl Kurz Sales Manager Kurzwerk
  // GmbH", which is what his plain text signature gave when read as one line.
  it('reads plain text signatures again, line by line', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    const karl = 'karl.sentinel@kurzwerk.test';
    const lisa = 'lisa.sentinel@kurzwerk.test';
    const signed = 'See you there.\n\nBest regards,\nKarl Kurz\nSales Manager\nKurzwerk GmbH';
    await work.insertEmailBatch([mail('l1', { fromAddress: lisa, fromName: 'Lisa Lang', ...html(signed.replace('Karl Kurz', 'Lisa Lang')) })]);
    await home.insertEmailBatch([mail('k1', { fromAddress: karl, fromName: 'Karl Kurz', ...text(signed) }), mail('k2', { fromAddress: karl, fromName: 'Karl Kurz', ...html('No signature here.') })]);
    await settle();
    await stored(work, karl, { designation: 'Best regards', companyName: 'Karl Kurz Sales Manager Kurzwerk GmbH' });
    await stored(work, lisa, { designation: 'Sales Manager', companyName: 'Kurzwerk GmbH' });
    await runContactUpkeep();
    for (const email of [karl, lisa]) {
      expect(await facts(work, email)).toMatchObject({ title: 'Sales Manager', organization: 'Kurzwerk GmbH', enrichment: { designation: 'Sales Manager', companyName: 'Kurzwerk GmbH' } });
    }
  });

  // Breaks: "Review signatures now" and the AI get a plain text signature as one line.
  it('hands the review a plain text signature with its lines', async () => {
    const work = await mailbox(WORK);
    const signed = 'See you there.\n\nBest regards,\nKarl Kurz\nSales Manager\nKurzwerk GmbH';
    await work.insertEmailBatch([
      mail('k1', text(signed)), mail('k2', html(signed)), mail('k3', { ...text(''), rawBody: `<!DOCTYPE html><html><body>${html(signed).rawBody}</body></html>` }),
    ]);
    await settle();
    registerContactsHandlers();
    const { id } = (await work.getContactByEmail(ASHA))!;
    const { data } = await h.handlers.get('contacts:recentInbound')!({}, id);
    expect(data).toHaveLength(3);
    for (const { miningText } of data) expect(miningText).toMatch(/Best regards,\n+Karl Kurz\n+Sales Manager\n+Kurzwerk GmbH/);
  });
});

describe('a colleague who also writes from a private address', () => {
  // Breaks: their own name and link go, because only the other account ever got
  // mail in which that address says who it is.
  it('is recognised by what any account\u2019s mail calls the address', async () => {
    const work = await mailbox(WORK);
    const home = await mailbox(HOME);
    const own = 'ps.sentinel@gmail.com';
    const priya = { fullName: 'Priya Sharma', linkedinUrl: 'https://linkedin.test/in/priya', companyName: 'Acme' };
    for (const email of ['priya.sentinel@acme.test', own, ASHA]) {
      const { id } = await work.upsertContact({ email, name: 'Priya Sharma', receivedCount: 1 } as never);
      (work as any).db.prepare("UPDATE shared.contacts SET enrichment = ?, enrichment_source = 'llm' WHERE id = ?").run(JSON.stringify(priya), id);
    }
    await home.insertEmailBatch([
      mail('p1', { fromAddress: own, fromName: 'Priya Sharma' }), mail('a1', { fromName: 'Asha Rao' }),
    ]);
    await settle();
    await runContactUpkeep();
    expect(await work.getContactByEmail(own)).toMatchObject({ name: 'Priya Sharma', enrichment: { ...priya, companyName: null } });
    expect(await work.getContactByEmail(ASHA)).toMatchObject({ name: 'Asha Rao', enrichment: { fullName: null, linkedinUrl: null } });
  });
});

describe('an outside person whose mail quotes a colleague\'s signature', () => {
  const QUOTED = `<p>Please send the quote.</p><p>Regards,<br>Priya Sharma<br>Product Specialist<br>Acme<br>
    Office: +91 141 456 7890<br>www.acme.test</p>`;
  const wrong = () => expect.objectContaining({ organization: null, title: null, phone: null });

  // Breaks: Scan writes the user's office number and website on the client.
  it('gets none of it from Scan', async () => {
    const work = await mailbox(WORK);
    await work.insertEmailBatch([mail('q1', { rawBody: QUOTED, cleanBody: 'Please send the quote.' })]);
    await settle();
    registerContactsHandlers();
    await h.handlers.get('contacts:scan')!();
    const contact = await work.getContactByEmail(ASHA);
    expect(contact).toEqual(wrong());
    expect(contact?.enrichment).toMatchObject({ companyPhone: null, personalPhone: null });
    expect(contact?.enrichment?.companyWebsite ?? null).toBeNull();
  });

  // Breaks: the background review is handed a mail that a filter keeps from the AI ("Skip AI checks").
  it('hands a background review no mail that a filter keeps from the AI', async () => {
    const work = await mailbox(WORK);
    await work.insertEmailBatch([mail('kept', { rawBody: QUOTED })]);
    await work.createFilterRule({
      name: 'Quiet', enabled: true, priority: 0, matchType: 'all', stopProcessing: false,
      conditions: [{ field: 'from', operator: 'contains', value: ASHA }], actions: [{ type: 'skipAI' }],
    });
    await settle();
    registerContactsHandlers();
    const { id } = (await work.getContactByEmail(ASHA))!;
    const read = h.handlers.get('contacts:recentInbound')!;
    expect(await read({}, id, 20, WORK, true)).toEqual({ success: true, data: [], none: 'kept_from_ai' });
    expect((await read({}, id, 20, WORK)).data).toHaveLength(1);
  });

  // Breaks: the enrichment window is not told whose signature it may be, so the
  // AI is asked about, and the contact given, a colleague's job.
  it('tells the window whose signature it is not, and answers nothing while the accounts are unreadable', async () => {
    const work = await mailbox(WORK);
    await work.insertEmailBatch([mail('q1', { rawBody: QUOTED, ccAddress: 'Priya Sharma <priya.sentinel@acme.test>' })]);
    await settle();
    registerContactsHandlers();
    const { id } = (await work.getContactByEmail(ASHA))!;
    const recent = () => h.handlers.get('contacts:recentInbound')!({}, id, 20);
    const { data } = await recent();
    expect(data[0].signatureContext).toMatchObject({ senderName: 'Asha', ownDomains: ['acme.test', 'home.test'] });
    expect(data[0].signatureContext.others).toEqual(expect.arrayContaining([
      { address: 'sentinel@acme.test', name: null }, { address: 'priya.sentinel@acme.test', name: 'Priya Sharma' },
    ]));
    coreDb.fail.add('select');
    expect(await recent()).toMatchObject({ success: false });
  });
});

describe('the numbers a Scan keeps for the next one', () => {
  const quoting = `<p>Thanks Karl, looks good.</p><p>Regards,</p><p>Greta Weiss<br>Head of Planning<br>M: +49 171 5550001<br>weiss.test</p>
    <p>On Mon, 2 Mar 2026 at 10:04, Karl Adler &lt;karl@adler.test&gt; wrote:</p>
    <p>Here is the plan.</p><p>Best regards,</p><p>Karl Adler<br>Site Manager<br>M: +49 171 5550002<br>adler.test</p>`;
  // As main does at startup, once and for good: keep this block the last one here.
  beforeAll(() => installNodeSignatureSplitter());

  // Breaks: with real mailboxes, a number known from a quote goes with the next Scan, or one mail that
  // never gets its text makes every Scan read everything of that contact again.
  it('are those of whoever was quoted too, and of mail that is only half there', async () => {
    const work = await mailbox(WORK);
    await mailbox(HOME);
    await work.insertEmailBatch([
      mail('g1', { fromAddress: 'greta@weiss.test', fromName: 'Greta Weiss', rawBody: quoting, contentType: 'html' }),
      mail('g2', { fromAddress: 'greta@weiss.test', fromName: 'Greta Weiss', cleanBody: '', rawBody: '', date: T0 + 5 }),
      mail('k1', { fromAddress: 'karl@adler.test', fromName: 'Karl Adler', cleanBody: 'Fine with me.', rawBody: 'Fine with me.' }),
    ]);
    await settle();
    registerContactsHandlers();
    const phoneOf = async (email: string) => (await work.getContactByEmail(email))?.phone;
    const reads = h.open.map(({ storage }) => vi.spyOn(storage, 'getRecentInboundEmailsForContact'));
    for (let press = 0; press < 3; press += 1) {
      expect(await h.handlers.get('contacts:scan')!()).toMatchObject({ success: true, data: { numbersAdded: press === 0 ? 2 : 0, numbersFailed: false } });
      expect(await phoneOf('greta@weiss.test')).toBe('+491715550001');
      expect(await phoneOf('karl@adler.test')).toBe('+491715550002');
      // His number is not her office line.
      expect((await work.getContactByEmail('greta@weiss.test'))?.enrichment?.companyPhone ?? null).toBeNull();
      for (const read of reads) { expect(read).toHaveBeenCalledTimes(press === 0 ? 2 : 0); read.mockClear(); }
    }
    await work.updateEmail('g2', { rawBody: quoting.replace('5550001', '5550009'), contentType: 'html' });
    await h.handlers.get('contacts:scan')!();
    for (const read of reads) expect(read).toHaveBeenCalledExactlyOnceWith('greta@weiss.test', expect.any(Number));
  });
});
