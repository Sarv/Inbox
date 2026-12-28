// The one-time clean-up of what the old "Report spam" and "Not spam" left, over
// a real account database. Breaks when it fails: the user's own mail to
// themselves keeps landing in Spam, mail they said is not spam stays out of
// every category view, or (the expensive direction) the clean-up unblocks a
// scammer or takes the tag off mail that is spam.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ runtimes: new Map<string, { storage: unknown; syncEngine: unknown }>(), ownAddresses: (): Set<string> => new Set() }));
vi.mock('../../../../electron/shared', () => ({ getAllAccountRuntimes: () => h.runtimes }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readOwnAddresses: () => h.ownAddresses() }));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { resetFakeCoreDb, state } from '../../../../electron/services/__testing__/fake-core-db';
import { REPAIR_FIRST_DELAY_MS, repairSpamReports, startSpamVerdictRepair, stopSpamVerdictRepair, type ReportRepairStorage } from '../../../../electron/services/spam-verdict-repair';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

let dir: string;
let account: MailActionAccount;
let logs: CapturedLogs;
const own = () => new Set(['me@company.test', 'me@gmail.com']);
const ACCOUNT = 'acct-me-company.test--imap.company.test';

beforeEach(async () => {
  resetFakeCoreDb();
  dir = mkdtempSync(join(tmpdir(), 'spam-report-repair-'));
  account = await openMailActionAccount(dir, 'a', [['Spam', '\\Junk'], ['Projects', null]]);
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
});
afterEach(async () => {
  logs.stop();
  vi.restoreAllMocks();
  await account.close();
  rmSync(dir, { recursive: true, force: true });
});

const store = () => account.storage as unknown as ReportRepairStorage;
const tagsOf = async (id: string) => (await account.storage.getEmail(id))!.tags;
/** What the bugs left: two own addresses and a scammer blocked, and five judged messages. */
async function damage() {
  for (const email of ['Me@Company.test', 'me@gmail.com', 'offer@scam.test', 'colleague@company.test']) await account.storage.addSpammer({ email });
  const add = async (folder: string, tags: string, verdict: 'ham' | 'spam' | null) => {
    const id = await account.receive(folder, { tags });
    await account.storage.setSpamUserVerdict(id, verdict);
    return id;
  };
  return {
    inInbox: await add('INBOX', '|INBOX|spam|read|', 'ham'),
    inProjects: await add('Projects', '|Projects|spam|', 'ham'),
    stillInSpam: await add('Spam', '|Spam|spam|', 'ham'),
    reported: await add('INBOX', '|INBOX|spam|', 'spam'),
    judgedByAi: await add('INBOX', '|INBOX|spam|', null),
  };
}

// THE regression.
it('takes the own addresses off the blocked list and the tag off mail that is not spam, and nothing else', async () => {
  const mail = await damage();
  expect(await repairSpamReports(store(), ACCOUNT, own)).toEqual({ unblocked: 2, untagged: 2 });
  expect((await account.storage.getSpammers({ limit: 10 })).map((s) => s.email).sort()).toEqual(['colleague@company.test', 'offer@scam.test']);
  expect(await tagsOf(mail.inInbox)).toBe('|INBOX|read|');
  expect(await tagsOf(mail.inProjects)).toBe('|Projects|');
  for (const kept of [mail.stillInSpam, mail.reported, mail.judgedByAi]) expect(await tagsOf(kept)).toContain('|spam|');
  // The log names neither the account's owner nor an address.
  expect(logs.containing('2 own address(es) unblocked')).toHaveLength(1);
  for (const secret of ['me@', 'company.test', ACCOUNT]) expect(logs.containing(secret)).toEqual([]);
});

// Breaks: it runs at every start, and undoes what the user does afterwards.
it('runs once per account', async () => {
  await damage();
  await repairSpamReports(store(), ACCOUNT, own);
  await account.storage.addSpammer({ email: 'me@company.test' });
  expect(await repairSpamReports(store(), ACCOUNT, own)).toBeNull();
  expect(await account.storage.isSpammer('me@company.test')).toBe(true);
  // A second account has its own turn.
  expect(await repairSpamReports(store(), 'acct-other', own)).toEqual({ unblocked: 1, untagged: 0 });
});

// Breaks: "cannot be read" is taken for "none", the repair does half its work,
// and the marker stops it from ever doing the rest.
it.each<[string, () => { storage?: Partial<ReportRepairStorage>; own?: () => Set<string> }]>([
  ['the own addresses', () => ({ own: () => { throw new Error('locked'); } })],
  ['the folder list', () => ({ storage: { getFolders: async () => { throw new Error('locked'); } } })],
  ['the marker', () => { state.fail.add('meta-read'); return {}; }],
  ['the judged mail', () => ({ storage: { getSpamJudgedEmails: () => { throw new Error('locked'); } } })],
])('changes nothing while %s cannot be read, and does it all at the next start', async (_what, arrange) => {
  const mail = await damage();
  const broken = arrange();
  const real = store();
  const storage = { getFolders: () => real.getFolders(), isSpammer: (a: string) => real.isSpammer(a), removeSpammer: (a: string) => real.removeSpammer(a),
    getSpamJudgedEmails: (n: number, s: number) => real.getSpamJudgedEmails(n, s), updateEmail: (id: string, u: { tags: string }) => real.updateEmail(id, u), ...broken.storage };
  await expect(repairSpamReports(storage, ACCOUNT, broken.own ?? own)).rejects.toThrow();
  expect(await account.storage.isSpammer('me@company.test')).toBe(true);
  expect(await tagsOf(mail.inInbox)).toContain('|spam|');
  state.fail.clear();
  expect(state.meta.size).toBe(0);
  expect(await repairSpamReports(real, ACCOUNT, own)).toEqual({ unblocked: 2, untagged: 2 });
});

it('waits for an account that has no folders yet', async () => {
  expect(await repairSpamReports({ ...store(), getFolders: async () => [] }, ACCOUNT, own)).toBeNull();
  expect(state.meta.size).toBe(0);
});

// Breaks: one locked row marks the account as repaired and stays hidden for good.
it('finishes the rest when one write fails, and comes back for it', async () => {
  const mail = await damage();
  const update = account.storage.updateEmail.bind(account.storage);
  const spy = vi.spyOn(account.storage, 'updateEmail').mockImplementation(async (id, patch) => {
    if (id === mail.inInbox) throw new Error('locked by offer@scam.test');
    return update(id, patch);
  });
  expect(await repairSpamReports(store(), ACCOUNT, own)).toEqual({ unblocked: 2, untagged: 1 });
  expect(state.meta.size).toBe(0);
  expect(logs.containing('scam.test')).toEqual([]);
  spy.mockRestore();
  expect(await repairSpamReports(store(), ACCOUNT, own)).toEqual({ unblocked: 0, untagged: 1 });
  expect(state.meta.size).toBe(1);
});

// Breaks: the repair is never started, or one repair's failure stops the other.
it('is started with the older repair, and runs although that one fails', async () => {
  await damage();
  h.ownAddresses = own;
  vi.spyOn(account.storage, 'getSpamRepairQueue').mockImplementation(() => { throw new Error('no such table'); });
  h.runtimes.set(ACCOUNT, { storage: account.storage, syncEngine: null });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    startSpamVerdictRepair();
    vi.advanceTimersByTime(REPAIR_FIRST_DELAY_MS);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() => expect(state.meta.size).toBe(1));
  stopSpamVerdictRepair();
  expect(await account.storage.isSpammer('me@company.test')).toBe(false);
  h.runtimes.clear();
});
