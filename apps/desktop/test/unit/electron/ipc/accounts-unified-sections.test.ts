// All Inboxes, its sections and its order, over REAL account databases.
//
// The user saw All Inboxes start with 4:08 PM, 12:10 PM, 3:26 PM while the mail of
// 5:39 PM was missing from the top, and no sections at all. Main now answers a
// section of All Inboxes the way it answers a section of each account's Inbox.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink, type EmailRecord, type ViewFilter } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  accounts: new Map<string, unknown>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn), on: () => {} },
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: async (id: string) => (h.accounts.has(id) ? { storage: h.accounts.get(id) } : null),
}));
vi.mock('../../../../electron/services/antivirus-scan-service', () => ({}));
vi.mock('../../../../electron/services/attachment-warning-preferences', () => ({}));
vi.mock('../../../../electron/services/oauth-refresh-scheduler', () => ({}));
vi.mock('../../../../electron/services/outbox-service', () => ({}));
vi.mock('../../../../electron/services/reputation-service', () => ({}));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({}));
vi.mock('../../../../electron/shared', () => ({}));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerAccountsHandlers } from '../../../../electron/ipc/accounts-handlers';
import { buildThreads } from '../../../../src/utils/thread-utils';
import { openTestAccount, TEST_ACCOUNT_FOLDERS, type TestAccount } from '../../../helpers/account-storage';

let dir: string;
let work: TestAccount;
let home: TestAccount;
let club: TestAccount;

const DAY = Math.floor(Date.UTC(2026, 10, 2) / 1000);
const at = (hour: number, minute = 0): number => DAY + hour * 3600 + minute * 60;
const PRIORITY_SECTIONS = ['important_unread', 'starred', 'everything_else'];
const ACCOUNTS = ['work', 'home', 'club'];

const page = (request: { filter: string; accountIds?: string[]; limit?: number; offset?: number; viewFilter?: ViewFilter }) =>
  h.handlers.get('accounts:unifiedSection')!(null, { accountIds: ACCOUNTS, ...request }) as
    Promise<{ success: boolean; data?: EmailRecord[]; error?: string; failedAccountIds?: string[] }>;
const counts = (request: { filters: string[]; accountIds?: string[]; viewFilter?: ViewFilter }) =>
  h.handlers.get('accounts:unifiedSectionCounts')!(null, { accountIds: ACCOUNTS, ...request }) as
    Promise<{ success: boolean; data?: Record<string, number>; error?: string; failedAccountIds?: string[] }>;

/** The rows as the window draws them. */
const shown = (rows: EmailRecord[] | undefined): string[] => buildThreads(rows as never).map((thread) => thread.threadId);
/** Every page of a section, one after the other. */
const allPages = async (filter: string, limit: number, viewFilter?: ViewFilter): Promise<string[]> => {
  const total = (await counts({ filters: [filter], viewFilter })).data![filter];
  const listed: string[] = [];
  for (let offset = 0; offset < total; offset += limit) listed.push(...shown((await page({ filter, limit, offset, viewFilter })).data));
  return listed;
};
const priorityOrder = (chosen: boolean): void => {
  const stored: Record<string, string> = {
    'sarvinbox-agent-config': JSON.stringify({ enabled: true, autoPrioritize: chosen }), 'sarvinbox-agent-config-version': '4',
  };
  vi.stubGlobal('localStorage', { getItem: (key: string) => stored[key] ?? null });
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'inbox-unified-sections-'));
  [work, home, club] = await Promise.all(ACCOUNTS.map((name) => openTestAccount(dir, name)));
  h.accounts = new Map([['work', work.storage], ['home', home.storage], ['club', club.storage]]);
  h.handlers.clear();
  registerAccountsHandlers();
  priorityOrder(false);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all([work, home, club].map((account) => account.close()));
  rmSync(dir, { recursive: true, force: true });
});

describe('a section of All Inboxes', () => {
  // Breaks: All Inboxes has no Important or Starred section, or a message of one
  // account sits in the wrong one.
  it('holds the mail of that section of every account, newest first', async () => {
    await work.add('w-important', { id: 'w1', tags: '|INBOX|important|', date: at(9) });
    await home.add('h-important', { id: 'h1', tags: '|INBOX|important|', date: at(11) });
    await club.add('c-important', { id: 'c1', tags: '|INBOX|important|starred|', date: at(10) });
    await home.add('h-star', { id: 'h2', tags: '|INBOX|read|starred|', date: at(8) });
    await work.add('w-plain', { id: 'w2', tags: '|INBOX|read|', date: at(12) });
    await club.add('c-plain', { id: 'c2', tags: '|INBOX|', date: at(13) });
    await club.add('c-sent', { id: 'c3', folderId: 'f-sent', tags: '|Sent|read|', date: at(14) });
    const viewFilter = { sections: PRIORITY_SECTIONS };

    expect(await allPages('important_unread', 25, viewFilter)).toEqual(['home::h-important', 'club::c-important', 'work::w-important']);
    expect(await allPages('starred', 25, viewFilter)).toEqual(['home::h-star']);
    expect(await allPages('everything_else', 25, viewFilter)).toEqual(['club::c-plain', 'work::w-plain']);
    expect((await counts({ filters: PRIORITY_SECTIONS, viewFilter })).data).toEqual({ important_unread: 3, starred: 1, everything_else: 2 });
    // The inbox type without sections.
    expect(await allPages('all', 4)).toEqual([
      'club::c-plain', 'work::w-plain', 'home::h-important', 'club::c-important', 'work::w-important', 'home::h-star']);
  });

  // Breaks: mail of an account that is not shown in All Inboxes is listed or counted there.
  it('reads the accounts it is asked for and no other', async () => {
    for (const [account, name] of [[work, 'w'], [home, 'h'], [club, 'c']] as const) {
      await account.add(name, { id: name, tags: '|INBOX|read|', date: at(9) });
    }
    const accountIds = ['work', 'club', 'work'];
    expect(shown((await page({ filter: 'all', accountIds })).data)).toEqual(['work::w', 'club::c'].sort().reverse());
    expect((await counts({ filters: ['all'], accountIds })).data).toEqual({ all: 2 });
    expect(await page({ filter: 'all', accountIds: [] })).toEqual({ success: true, data: [], failedAccountIds: [] });
    expect(await counts({ filters: ['all'], accountIds: [] })).toEqual({ success: true, data: { all: 0 }, failedAccountIds: [] });
  });

  // Breaks: a newsletter that reached two accounts is listed once, and the unread
  // copy in the other account cannot be found.
  it('lists a conversation that is in two accounts twice, each with its own mail', async () => {
    await work.add('shared', { id: 'w1', tags: '|INBOX|', date: at(9) });
    await work.add('shared', { id: 'w2', tags: '|INBOX|', date: at(12) });
    await home.add('shared', { id: 'h1', tags: '|INBOX|read|', date: at(10) });
    const { data } = await page({ filter: 'everything_else' });
    const threads = buildThreads(data as never);
    expect(threads.map((thread) => [thread.threadId, thread.emails.map((email) => email.id).sort()]))
      .toEqual([['work::shared', ['w1', 'w2']], ['home::shared', ['h1']]]);
    expect((await counts({ filters: ['everything_else'] })).data).toEqual({ everything_else: 2 });
  });

  // Breaks: turning a page of All Inboxes loses a conversation or shows it again,
  // most of all where several arrived in the same second.
  it.each([
    ['newest first', undefined],
    ['priority order', { priorityFirst: true }],
  ] as const)('neither loses nor repeats a conversation between pages, in %s', async (_name, viewFilter) => {
    for (const [name, account] of [['work', work], ['home', home], ['club', club]] as const) {
      for (let i = 0; i < 7; i++) {
        await account.add(`t${i}`, { id: `${name}-${i}`, tags: '|INBOX|read|', date: at(i % 3) });
        account.run('UPDATE emails SET priority_score = ? WHERE id = ?', i % 2, `${name}-${i}`);
      }
    }
    priorityOrder(!!viewFilter);
    const whole = shown((await page({ filter: 'all', limit: 100, viewFilter })).data);
    expect(whole).toHaveLength(21);
    expect(new Set(whole).size).toBe(21);
    for (const size of [1, 2, 4, 5, 20]) expect(await allPages('all', size, viewFilter)).toEqual(whole);
  });

  // Breaks: the reader opens another account's mail after an archive or a snooze:
  // it takes the next row of the answer, which came account by account.
  it('answers in the order of the page, whatever account a row is from', async () => {
    for (const [account, id, hour] of [[work, 'w1', 14], [home, 'h1', 13], [work, 'w2', 12], [club, 'c1', 11], [home, 'h2', 10], [work, 'w3', 9]] as const) {
      await account.add(id, { id, tags: '|INBOX|read|', date: at(hour) });
    }
    await home.add('h1', { id: 'h1-reply', tags: '|Sent|read|', folderId: 'f-sent', date: at(12, 30) });
    const { data } = await page({ filter: 'all', limit: 5 });
    expect(data!.map((row) => row.id)).toEqual(['w1', 'h1', 'h1-reply', 'w2', 'c1', 'h2']);
  });

  // Breaks: All Inboxes lists an archive as an account's inbox: a folder that is
  // only CALLED Inbox, listed before the real one, was taken for it.
  it('is read from the INBOX, not from another folder with that name', async () => {
    const [inbox, ...others] = TEST_ACCOUNT_FOLDERS;
    await work.storage.syncFolders([{ ...inbox, id: 'f-old', path: 'Archive/Inbox', name: 'Inbox', specialUse: null }, inbox, ...others]);
    await work.add('new', { id: 'new', tags: '|INBOX|finance|', date: at(9) });
    await work.add('old', { id: 'old', folderId: 'f-old', tags: '|Archive/Inbox|finance|', date: at(10) });
    const paths = (await work.storage.getFolders()).map((folder) => folder.path);
    expect(paths.indexOf('Archive/Inbox')).toBeLessThan(paths.indexOf('INBOX'));

    expect(shown((await page({ filter: 'all', accountIds: ['work'] })).data)).toEqual(['work::new']);
    expect((await counts({ filters: ['all'], accountIds: ['work'] })).data).toEqual({ all: 1 });
    const category = await h.handlers.get('accounts:unifiedInbox')!(null, { accountIds: ['work'], aiCategory: 'finance' });
    expect(category.data.emails.map((row: EmailRecord) => row.id)).toEqual(['new']);
    expect((await h.handlers.get('accounts:unifiedCategoryCounts')!(null, ['work'])).data.finance).toBe(1);
    const search = await h.handlers.get('accounts:unifiedSearch')!(null, { accountIds: ['work'], searchQuery: { isUnread: true } });
    expect(search.data.map((row: EmailRecord) => row.id)).toEqual(['new']);
  });

  // Breaks: "Sort by: Priority" is followed in Inbox and ignored in All Inboxes, or the other way round.
  it('is cut in the order it is shown in, by score only when that was chosen', async () => {
    for (const [account, id, hour, score] of [[work, 'w1739', 17, 15], [work, 'w1608', 16, 90], [home, 'h1210', 12, 75], [work, 'w1526', 15, 60]] as const) {
      await account.add(id, { id, tags: '|INBOX|read|', date: at(hour) });
      account.run('UPDATE emails SET priority_score = ? WHERE id = ?', score, id);
    }
    expect(await allPages('everything_else', 1)).toEqual(['work::w1739', 'work::w1608', 'work::w1526', 'home::h1210']);
    priorityOrder(true);
    expect(await allPages('everything_else', 1, { priorityFirst: true })).toEqual(['work::w1608', 'home::h1210', 'work::w1526', 'work::w1739']);
  });

  // Breaks: the Unread, Starred or Attachments filter shows other mail, or another number, than the list holds.
  it('honors the quick filters in the rows and in the counts', async () => {
    await work.add('w-unread', { id: 'w1', tags: '|INBOX|', date: at(9) });
    await work.add('w-read', { id: 'w2', tags: '|INBOX|read|', date: at(10) });
    await home.add('h-unread', { id: 'h1', tags: '|INBOX|starred|', date: at(11) });
    await home.add('h-star', { id: 'h2', tags: '|INBOX|starred|read|', date: at(12) });
    expect(await allPages('all', 1, { isUnread: true })).toEqual(['home::h-unread', 'work::w-unread']);
    expect(await allPages('all', 1, { isFlagged: true })).toEqual(['home::h-star', 'home::h-unread']);
    expect((await counts({ filters: ['starred', 'everything_else'], viewFilter: { isUnread: true, sections: PRIORITY_SECTIONS } })).data)
      .toEqual({ starred: 1, everything_else: 1 });
  });
});

describe('a category of All Inboxes', () => {
  // Breaks: the app freezes while a category opens or its tabs are counted: ten
  // mailboxes were read in one go, with no turn for anything else in between.
  it('reads one account at a time and lets the app work in between', async () => {
    const turns: string[] = [];
    const reading = (name: string, answer: unknown) => async () => {
      turns.push(name);
      setImmediate(() => turns.push('the app'));
      return answer;
    };
    for (const [name, account] of [['work', work], ['home', home], ['club', club]] as const) {
      vi.spyOn(account.storage, 'searchEmails').mockImplementation(reading(`${name} rows`, []) as never);
      vi.spyOn(account.storage, 'searchEmailsCount').mockImplementation(reading(`${name} total`, 0) as never);
      vi.spyOn(account.storage, 'getDynamicCategoryCounts').mockImplementation(reading(`${name} counts`, {}) as never);
    }
    const reads = ACCOUNTS.flatMap((name) => [`${name} rows`, 'the app', `${name} total`, 'the app']);
    expect(await h.handlers.get('accounts:unifiedInbox')!(null, { accountIds: ACCOUNTS, aiCategory: 'finance' }))
      .toEqual({ success: true, data: { emails: [], total: 0, hasMore: false } });
    expect(turns).toEqual(reads);
    turns.length = 0;
    expect(await h.handlers.get('accounts:unifiedCategoryCounts')!(null, ACCOUNTS)).toEqual({ success: true, data: {} });
    expect(turns).toEqual(ACCOUNTS.flatMap((name) => [`${name} counts`, 'the app']));
  });
});

describe('an account that cannot be read', () => {
  const broken = { getFolders: async () => { throw Object.assign(new Error('SENTINEL home@x.test'), { code: 'SQLITE_CORRUPT' }); } };

  // Breaks: an account whose database is damaged looks like one without mail.
  it('is named, while the other accounts still show; its error text stays out of the log', async () => {
    await work.add('w', { id: 'w', tags: '|INBOX|', date: at(9) });
    h.accounts.set('home', broken);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    const rows = await page({ filter: 'all', accountIds: ['work', 'home', 'gone'] });
    const totals = await counts({ filters: ['all'], accountIds: ['work', 'home', 'gone'] });
    logs.stop();
    expect(shown(rows.data)).toEqual(['work::w']);
    expect(rows.failedAccountIds).toEqual(['home', 'gone']);
    expect(totals).toEqual({ success: true, data: { all: 1 }, failedAccountIds: ['home', 'gone'] });
    const said = logs.containing('skipping account');
    expect(said).toHaveLength(2);
    for (const line of said) expect(line).toContain('SQLITE_CORRUPT');
    expect(logs.containing('SENTINEL')).toEqual([]);
    expect(logs.containing('home')).toEqual([]);
  });

  // Breaks: a page is short of rows and nobody says why, because the account failed between the two reads.
  it('is named too when only its rows could not be read', async () => {
    await work.add('w', { id: 'w', tags: '|INBOX|', date: at(9) });
    await home.add('h', { id: 'h', tags: '|INBOX|', date: at(10) });
    vi.spyOn(home.storage, 'getConversationRows').mockRejectedValue(new Error('disk'));
    const rows = await page({ filter: 'all', accountIds: ['work', 'home'] });
    expect(shown(rows.data)).toEqual(['work::w']);
    expect(rows.failedAccountIds).toEqual(['home']);
  });

  // Breaks: with nothing readable the user is told their inbox is empty.
  it('fails the view when it is every account', async () => {
    h.accounts.set('home', broken);
    const failure = { success: false, error: 'Could not load All Inboxes.' };
    expect(await page({ filter: 'all', accountIds: ['home', 'gone'] })).toEqual(failure);
    expect(await counts({ filters: ['all'], accountIds: ['home', 'gone'] })).toEqual(failure);
    expect(await h.handlers.get('accounts:unifiedInbox')!(null, { accountIds: ['home', 'gone'], aiCategory: 'finance' })).toEqual(failure);
  });

  // Breaks: an account just added, not synced yet, is reported as damaged.
  it('is not one that has no inbox yet', async () => {
    await work.add('w', { id: 'w', tags: '|INBOX|', date: at(9) });
    h.accounts.set('home', { getFolders: async () => [] });
    expect((await page({ filter: 'all', accountIds: ['work', 'home'] })).failedAccountIds).toEqual([]);
    expect(await counts({ filters: ['all'], accountIds: ['work', 'home'] })).toEqual({ success: true, data: { all: 1 }, failedAccountIds: [] });
  });

  // Breaks: a category on All Inboxes silently misses one account's mail.
  it('is named on a category list as well', async () => {
    await work.add('w', { id: 'w', tags: '|INBOX|finance|', date: at(9) });
    h.accounts.set('home', broken);
    const listed = await h.handlers.get('accounts:unifiedInbox')!(null, { accountIds: ['work', 'home'], aiCategory: 'finance' });
    expect(listed).toMatchObject({ success: true, data: { total: 1 }, failedAccountIds: ['home'] });
  });

  // Breaks: with no mailbox readable every category tab says 0, as if the mail were gone.
  it('is left out of the category numbers, which fail when it is every account', async () => {
    await work.add('w', { id: 'w', tags: '|INBOX|finance|', date: at(9) });
    h.accounts.set('home', broken);
    const count = (accountIds: string[]) => h.handlers.get('accounts:unifiedCategoryCounts')!(null, accountIds);
    expect((await count(['work', 'home'])).data.finance).toBe(1);
    expect(await count(['home', 'gone'])).toEqual({ success: false, error: 'Could not count the emails in each category.' });
    expect(await count([])).toEqual({ success: true, data: {} });
  });

  // Breaks: a bad request from the window ends in an unhandled error instead of a sentence.
  it('answers a malformed request with the fixed sentence', async () => {
    expect(await h.handlers.get('accounts:unifiedSection')!(null, undefined)).toMatchObject({ success: true, data: [] });
    expect(await h.handlers.get('accounts:unifiedSectionCounts')!(null, undefined)).toEqual({ success: false, error: 'Could not load All Inboxes.' });
    expect(await h.handlers.get('accounts:unifiedSection')!(null, { accountIds: 5, filter: 'all' })).toEqual({ success: false, error: 'Could not load All Inboxes.' });
  });
});
