// The user's own name on their own addresses, end to end in main: the real
// account registry reader, the real storages of two accounts sharing one
// contact directory, and the repair that ties them together.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink, type EmailRecord } from '@sarvinbox/core';
import { SQLiteStorage } from '@sarvinbox/storage-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getName: () => 'Sarv Inbox Test', isPackaged: false },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/oauth-token-store', () => ({ loadAccounts: async () => [] }));
vi.mock('../../../../electron/services/imap-account-store', () => ({ loadImapAccount: async () => null }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ loadPrimaryAccountId: () => null }));
vi.mock('../../../../electron/shared', () => ({ getAccountIdForStorage: () => null }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { resetFakeCoreDb, state as coreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { readOwnAddresses, removeRegistryAccount, upsertRegistryAccount } from '../../../../electron/services/accounts-registry';
import { repairOwnContactNames } from '../../../../electron/services/own-contact-names';

const HOME = 'sentinel-home@home.example';
const WORK = 'sentinel-work@work.example';
const WRONG = 'SENTINEL American Express';
const FULL_NAME = 'SENTINEL Asha Rao';

let dir: string;
let home: SQLiteStorage;
let work: SQLiteStorage;
let logs: CapturedLogs;

const addAccount = (id: string, email: string) => upsertRegistryAccount({
  id, email, imapConfig: { host: 'imap.example.com', username: email }, smtpConfig: null, smtpConfigured: false,
});
const setFullName = (profileName: string) => coreDb.settings.set('sarvinbox-settings', JSON.stringify({ profileName }));
const received = (storage: SQLiteStorage, fromAddress: string, fromName: string) =>
  storage.extractContactsFromEmail({ fromAddress, fromName, date: 1_770_000_000 } as EmailRecord, 'received');
/** A name saved by an older version, before mail was refused. */
const savedWrong = async (email: string) => {
  const contact = await home.upsertContact({ email });
  await home.updateContact(contact.id, { name: WRONG });
};
const nameOf = async (email: string) => (await work.getContactByEmail(email))?.name;

beforeEach(async () => {
  resetFakeCoreDb();
  dir = mkdtempSync(join(tmpdir(), 'own-contact-names-'));
  const open = async (id: string) => {
    const storage = new SQLiteStorage({
      dbPath: join(dir, `${id}.db`), sharedContactsPath: join(dir, 'contacts.db'), accountId: id, ownAddresses: readOwnAddresses,
    });
    await storage.initialize();
    return storage;
  };
  home = await open('acct-home');
  work = await open('acct-work');
  addAccount('acct-home', HOME);
  addAccount('acct-work', WORK);
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(async () => {
  logs.stop();
  await home.close();
  await work.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('own contact names', () => {
  // The bug itself, through the real registry: mail in either account must not
  // name either address, while everyone else is still named as before.
  it('refuses a name from mail for every configured account', async () => {
    await received(home, HOME, WRONG);
    await received(home, WORK, WRONG);
    await received(work, HOME, WRONG);
    await received(work, 'bob@else.example', 'Bob');
    expect(await nameOf(HOME)).toBeNull();
    expect(await nameOf(WORK)).toBeNull();
    expect(await nameOf('bob@else.example')).toBe('Bob');
  });

  // If this breaks, a user who already has the wrong name keeps it after the
  // update. The second run must be quiet, or Contacts reloads for ever.
  it('replaces an already saved wrong name in every account, once', async () => {
    await savedWrong(HOME);
    await savedWrong(WORK);
    setFullName(FULL_NAME);
    expect(repairOwnContactNames([home, work])).toBe(2);
    expect(await nameOf(HOME)).toBe(FULL_NAME);
    expect(await nameOf(WORK)).toBe(FULL_NAME);
    expect(repairOwnContactNames([home, work])).toBe(0);
  });

  // An unreadable registry looks like "no accounts": acting on it would leave
  // the contact wrong, or blank a real person's. Same for unreadable settings,
  // which would blank the user's own name.
  it.each(['select', 'settings'] as const)('changes nothing while the store cannot be read (%s)', async (failure) => {
    await savedWrong(HOME);
    setFullName(FULL_NAME);
    coreDb.fail.add(failure);
    expect(repairOwnContactNames([home, work])).toBe(0);
    expect(await nameOf(HOME)).toBe(WRONG);
    coreDb.fail.clear();
    expect(repairOwnContactNames([home, work])).toBe(1);
    expect(await nameOf(HOME)).toBe(FULL_NAME);
  });

  // One account's database being locked must not leave the names wrong.
  it('uses the next open account when one fails, and gives up quietly when all do', async () => {
    await savedWrong(HOME);
    const locked = { repairOwnContactNames: () => { throw new Error(`locked ${HOME}`); } };
    expect(repairOwnContactNames([locked])).toBe(0);
    expect(repairOwnContactNames([locked, work])).toBe(1);
    expect(await nameOf(HOME)).toBeNull();
  });

  // Nothing to do is not an error, and must not touch the contacts.
  it('does nothing with no open account or no configured one', async () => {
    await savedWrong(HOME);
    expect(repairOwnContactNames([])).toBe(0);
    for (const id of ['acct-home', 'acct-work']) removeRegistryAccount(id);
    expect(repairOwnContactNames([home])).toBe(0);
    expect(await nameOf(HOME)).toBe(WRONG);
  });

  // app.log is attached to bug reports: it may say how many, never who.
  it('writes no name or address to the log', async () => {
    await savedWrong(HOME);
    await received(home, WORK, WRONG);
    repairOwnContactNames([{ repairOwnContactNames: () => { throw new Error(`${WRONG} ${HOME}`); } }, home]);
    coreDb.fail.add('select');
    repairOwnContactNames([home]);
    expect(logs.containing('own-contact-names').length).toBe(3);
    for (const secret of ['SENTINEL', 'sentinel']) expect(logs.containing(secret)).toEqual([]);
  });

  // A storage opened without the own addresses lets mail name them again, with
  // no error anywhere. Every place main opens a mailbox must pass them.
  it('is wired into every mailbox main opens', () => {
    const root = join(__dirname, '../../../../electron');
    const opened = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => readFileSync(join(root, file), 'utf8').split('new SQLiteStorage({').slice(1)
        .map((rest) => ({ file, wired: rest.slice(0, rest.indexOf('\n  });')).includes('ownAddresses: readOwnAddresses') })));
    expect(opened.length).toBeGreaterThanOrEqual(2);
    expect(opened.filter(({ wired }) => !wired)).toEqual([]);
  });
});
