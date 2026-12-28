// The one run that learns from stored mail, on real mailboxes: when it happens,
// for which accounts, and that it never holds the app.
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ open: [] as Array<{ accountId: string | null; storage: any }> }));
vi.mock('electron', () => ({ app: { getPath: () => '/nowhere', getName: () => 'Sarv Inbox Test', isPackaged: false }, ipcMain: { handle: () => {} } }));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/oauth-token-store', () => ({ loadAccounts: async () => [] }));
vi.mock('../../../../electron/services/imap-account-store', () => ({ loadImapAccount: async () => null }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ loadPrimaryAccountId: () => null }));
vi.mock('../../../../electron/services/account-target', () => ({ AccountUnavailableError: class extends Error {}, openAccountStorages: () => [...h.open] }));
vi.mock('../../../../electron/shared', () => ({
  getAccountIdForStorage: (storage: object) => h.open.find((one) => one.storage === storage)?.accountId ?? null,
  getMainWindow: () => null,
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { resetFakeCoreDb, state as coreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { upsertRegistryAccount, upsertRegistryAccounts } from '../../../../electron/services/accounts-registry';
import { runAgentLearning, startAgentLearning, stopAgentLearning } from '../../../../electron/services/agent-learning-run';
import { contactClassificationIdentities } from '../../../../electron/services/contact-classification-service';
import { contactDirectory, mailRecord, settle, type ContactDirectory } from '../../../helpers/contact-directory';

const WORK = 'acct-sentinel-acme-test--imap-acme-test';
const HOME = 'acct-sentinel-home-test--imap-home-test';
const MARK = (id: string) => `agent-learning:v1:${id}`;
const HOUR = 60 * 60_000;

let directory: ContactDirectory;
let logs: CapturedLogs;
let now: number;

const addAccount = (id: string, email: string) => upsertRegistryAccount({
  id, email, imapConfig: { host: 'imap.example.com', username: email }, smtpConfig: null, smtpConfigured: false,
});
const agentOf = (storage: SQLiteStorage) => (storage as any).getRepositories().agent;
const sql = (storage: SQLiteStorage) => (storage as any).db;
const greeting = (storage: SQLiteStorage) => sql(storage)
  .prepare("SELECT greeting FROM sender_stats WHERE email = 'asha.sentinel@client.test'").pluck().get();
const runs = (storage: SQLiteStorage) => vi.spyOn(agentOf(storage), 'historySteps');
const wrote = (id: string, from: string, body: string) => mailRecord(id, {
  fromAddress: from, toAddress: 'asha.sentinel@client.test', folderId: 'f-sent', tags: '|Sent|', cleanBody: body, rawBody: body,
});
/** An account whose first sync is over. */
const mailbox = async (accountId: string, address: string) => {
  const storage = await directory.mailbox(accountId);
  sql(storage).prepare('UPDATE folders SET last_sync_time = 1').run();
  await storage.insertEmailBatch([wrote(`${accountId}-1`, address, 'Dear Asha,\nWould you sign it?\nSincerely,')]);
  await settle();
  return storage;
};

beforeEach(() => {
  resetFakeCoreDb();
  directory = contactDirectory(h.open);
  addAccount(WORK, 'sentinel@acme.test');
  addAccount(HOME, 'sentinel@home.test');
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(async () => {
  stopAgentLearning();
  vi.useRealTimers();
  vi.restoreAllMocks();
  // It may write neither whose mailbox it was, nor to whom, nor a word of the mail.
  const leaked = [...logs.containing('sentinel'), ...logs.containing('Asha')];
  logs.stop();
  await directory.close();
  expect(leaked).toEqual([]);
});

describe('mail written as a send-as address', () => {
  // Breaks: whoever writes to customers as an alias never has their greeting learned,
  // and that alias stands among the contacts as a stranger. Each account's aliases
  // count for the mail of every account.
  it.each([
    ['its own alias', 'sales@brand-sentinel.test'],
    ['an alias of the other account', 'hello@studio-sentinel.test'],
    ['the account address itself', 'sentinel@acme.test'],
  ])('is the user\'s own: %s', async (_name, from) => {
    const rows = [[WORK, 'sentinel@acme.test', 'Sales@Brand-Sentinel.test'], [HOME, 'sentinel@home.test', 'hello@studio-sentinel.test']].map(([id, email, alias]) => ({
      id, email, imapConfig: { host: 'imap.example.com', username: email }, smtpConfig: null, smtpConfigured: false, identities: [alias],
    }));
    upsertRegistryAccounts(rows, () => true);
    const work = await mailbox(WORK, from);
    await runAgentLearning();
    expect(greeting(work)).toBe('Dear Asha,');
    expect(contactClassificationIdentities()).toEqual(['hello@studio-sentinel.test', 'sales@brand-sentinel.test', 'sentinel@acme.test', 'sentinel@home.test']);
  });
});

describe('the daily learning run', () => {
  // Breaks: drafts for a second account never learn how the user writes there,
  // and the same work is done again at every launch and after every sync.
  it('learns from every account, once a day at most', async () => {
    const work = await mailbox(WORK, 'sentinel@acme.test');
    const home = await mailbox(HOME, 'sentinel@home.test');
    const read = [runs(work), runs(home)];
    await runAgentLearning();
    expect([greeting(work), greeting(home)]).toEqual(['Dear Asha,', 'Dear Asha,']);
    expect(logs.lines.filter((line) => line.includes('Learned from stored mail'))).toHaveLength(2);

    now += 23 * HOUR;
    await runAgentLearning();
    expect(read.map((spy) => spy.mock.calls.length)).toEqual([1, 1]);
    now += 2 * HOUR;
    await runAgentLearning();
    expect(read.map((spy) => spy.mock.calls.length)).toEqual([2, 2]);
  });

  // Breaks: the window sends the AI settings again after every sync, and so
  // after every sent mail; each time the whole mailbox was read four seconds on.
  it('is not started by a sync or a sent mail', async () => {
    const work = await mailbox(WORK, 'sentinel@acme.test');
    const read = runs(work);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    startAgentLearning();
    for (let i = 0; i < 5; i += 1) {
      startAgentLearning('sentinel@acme.test');
      await vi.advanceTimersByTimeAsync(11_000);
    }
    expect(read).not.toHaveBeenCalled(); // startup comes first
    // One tick at a time: the rests between two pieces are timers as well.
    const tick = async () => { for (let i = 0; i < 40; i += 1) { await vi.advanceTimersByTimeAsync(500); await settle(3); } };
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
    await work.insertEmailBatch([wrote('new', 'sentinel@acme.test', 'Hey Asha,\nCheers,')]);
    startAgentLearning('sentinel@acme.test');
    await vi.advanceTimersByTimeAsync(HOUR);
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
  });

  // Breaks: a new account is learned from when only part of its mail is here,
  // and has to wait a day for the rest.
  it('waits for a new account\'s first sync, but not for ever', async () => {
    const work = await directory.mailbox(WORK);
    const read = runs(work);
    await runAgentLearning();
    expect(coreDb.meta.has(MARK(WORK))).toBe(false);
    await work.insertEmailBatch([mailRecord('in')]);
    now += 10 * 60_000;
    await runAgentLearning();
    expect(read).not.toHaveBeenCalled(); // Sent was never synced
    now += HOUR;
    await runAgentLearning();
    expect(read).toHaveBeenCalledTimes(1);
    expect(coreDb.meta.has(MARK(WORK))).toBe(true);
  });

  // Breaks: a busy database once, or an account closed meanwhile, costs that
  // account a day of learning, or the accounts after it theirs.
  it('tries again after a failure, and goes on with the next account', async () => {
    const work = await mailbox(WORK, 'sentinel@acme.test');
    const home = await mailbox(HOME, 'sentinel@home.test');
    vi.spyOn(agentOf(work), 'senderMemorySteps').mockImplementationOnce(() => { throw new Error('sentinel database is locked'); });
    await runAgentLearning();
    expect(coreDb.meta.has(MARK(WORK))).toBe(false);
    expect(greeting(home)).toBe('Dear Asha,');
    expect(logs.lines.filter((line) => line.includes('it will run again'))).toHaveLength(1);
    await runAgentLearning();
    expect(greeting(work)).toBe('Dear Asha,');
    expect(coreDb.meta.has(MARK(WORK))).toBe(true);
  });

  // Breaks: "the date could not be read" is taken for "never ran", and the
  // mailbox is read again every ten minutes.
  it('does nothing while the stored date cannot be read', async () => {
    const work = await mailbox(WORK, 'sentinel@acme.test');
    const read = runs(work);
    coreDb.fail.add('meta-read');
    await runAgentLearning();
    expect(read).not.toHaveBeenCalled();
    coreDb.fail.clear();
    // A date from the future, written while the clock was wrong, holds nothing back.
    coreDb.meta.set(MARK(WORK), new Date(now + 400 * 24 * HOUR).toISOString());
    await runAgentLearning();
    expect(read).toHaveBeenCalledTimes(1);
  });

  // Breaks: quitting while it runs reads a closed database, or marks half a run as done.
  it('ends at its next pause when the app stops it', async () => {
    const work = await mailbox(WORK, 'sentinel@acme.test');
    await work.insertEmailBatch(Array.from({ length: 600 }, (_, i) => mailRecord(`m${i}`)));
    const run = runAgentLearning();
    expect(runAgentLearning()).toBe(run); // one at a time
    stopAgentLearning();
    await run;
    expect(greeting(work)).toBeNull();
    expect(coreDb.meta.has(MARK(WORK))).toBe(false);
    expect(logs.lines.filter((line) => line.includes('WARN'))).toEqual([]);
  });

  it('leaves a mailbox without an account alone', async () => {
    const work = await mailbox(WORK, 'sentinel@acme.test');
    h.open[0].accountId = null;
    const read = runs(work);
    await runAgentLearning();
    expect(read).not.toHaveBeenCalled();
  });
});
