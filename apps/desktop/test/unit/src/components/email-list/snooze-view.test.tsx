// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Snooze from the click to the database and back: the real list and store over
 * real account databases, through main's own handlers.
 *
 * What breaks if this file goes red: a snoozed mail stays in the Inbox, or is
 * back there after a refresh; the Snoozed view of All Inboxes misses accounts;
 * a snooze that failed takes the mail away without a word.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  accounts: new Map<string, any>(),
  /** Accounts whose database cannot be read. */
  broken: new Set<string>(),
}));
const storageOf = (id: string) => {
  if (h.broken.has(id)) throw new Error('SENTINEL database is locked');
  return h.accounts.get(id);
};
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn), on: () => {} },
}));
vi.mock('../../../../../electron/services/accounts-registry', () => ({}));
vi.mock('../../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: async (id: string) => ({ storage: storageOf(id) }) }));
vi.mock('../../../../../electron/services/account-target', () => ({ requireNamedOrActiveStorage: async (id?: string) => storageOf(id ?? 'work') }));
vi.mock('../../../../../electron/services/spam-verdict-actions', () => ({}));
vi.mock('../../../../../electron/services/antivirus-scan-service', () => ({}));
vi.mock('../../../../../electron/services/attachment-warning-preferences', () => ({}));
vi.mock('../../../../../electron/services/oauth-refresh-scheduler', () => ({}));
vi.mock('../../../../../electron/services/outbox-service', () => ({}));
vi.mock('../../../../../electron/services/reputation-service', () => ({}));
vi.mock('../../../../../electron/services/unified-pipeline-service', () => ({}));
vi.mock('../../../../../electron/shared', () => ({ requireStorage: () => storageOf('work') }));
vi.mock('../../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));
vi.mock('../../../../../src/components/SearchBar', () => ({ SearchBar: ({ below }: { below?: ReactNode }) => <div>{below}</div> }));

import { heavyTestTimeout } from '../../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { registerAccountsHandlers } from '../../../../../electron/ipc/accounts-handlers';
import { registerMiscHandlers } from '../../../../../electron/ipc/misc-handlers';
import { EmailList } from '../../../../../src/components/email-list/EmailList';
import { useEmailStore } from '../../../../../src/store/email-store';
import { openTestAccount, type TestAccount } from '../../../../helpers/account-storage';
import { toldInNotices } from '../../../../helpers/action-notices';
import { createInboxWindow, INBOX_WINDOW_FOLDERS } from '../../../../helpers/inbox-window';
import { act, cleanup, render } from '../../../../helpers/render';

const SLOWEST = heavyTestTimeout(800);
vi.setConfig({ testTimeout: SLOWEST, hookTimeout: SLOWEST });

const NOW = Math.floor(Date.now() / 1000);
const TOMORROW = NOW + 86_400;
const fresh = { ...useEmailStore.getState() };
const S = () => useEmailStore.getState();
const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(null, ...args);

let dir: string;
let mail: Record<string, TestAccount>;
let app: ReturnType<typeof createInboxWindow>;
/** Set: what main answers to a snooze instead of doing it. */
let refuse: ((id: string) => unknown) | null;

const settled = async () => {
  for (let quiet = 0, i = 0; quiet < 3 && i < 200; i++) {
    const before = app.world.reads;
    await act(async () => { await new Promise((done) => { setTimeout(done, 3); }); });
    quiet = before === app.world.reads && !S().loadingEmails && !S().loadingMoreEmails ? quiet + 1 : 0;
  }
};
const go = async (action: () => unknown) => { await act(async () => { await action(); }); await settled(); };
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-thread-id]')].map((row) => row.dataset.threadId!);
const text = () => document.body.textContent ?? '';
const add = (account: string, id: string, minutesAgo: number, more: Record<string, unknown> = {}) =>
  mail[account].add((more.threadId as string) ?? id, { id, tags: '|INBOX|read|', subject: `Subject ${id}`, date: NOW - minutesAgo * 60, ...more });

let told: Awaited<ReturnType<typeof toldInNotices>>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'snooze-view-'));
  localStorage.clear();
  localStorage.setItem('sarvinbox-settings', JSON.stringify({ emailsPerPage: 25 }));
  for (const write of ['log', 'warn', 'error'] as const) vi.spyOn(console, write).mockImplementation(() => {});
  told = await toldInNotices();
  h.broken.clear();
  h.handlers.clear();
  refuse = null;
  registerAccountsHandlers();
  registerMiscHandlers();
  mail = { work: await openTestAccount(dir, 'work'), home: await openTestAccount(dir, 'home') };
  h.accounts = new Map(Object.entries(mail).map(([id, account]) => [id, account.storage]));
  for (const [id, minutes] of [['w1', 10], ['w2', 20], ['w3', 30]] as const) await add('work', id, minutes);
  for (const [id, minutes] of [['h1', 15], ['h2', 25]] as const) await add('home', id, minutes);

  app = createInboxWindow(Object.entries(mail).map(([id, account]) => ({ id, mail: account })), async (channel, ...args) => call(channel, ...args));
  const snooze = (window as any).electronAPI.snooze;
  const reading = async (channel: string, ...args: unknown[]) => { app.world.reads += 1; return call(channel, ...args); };
  Object.assign(snooze, {
    set: async (id: string, until: number, accountId?: string) => refuse?.(id) ?? reading('snooze:set', id, until, accountId),
    remove: async (id: string, accountId?: string) => refuse?.(id) ?? reading('snooze:remove', id, accountId),
    opened: vi.fn(async (id: string, accountId?: string) => reading('snooze:opened', id, accountId)),
    listEmails: (options: unknown) => reading('snooze:listEmails', options),
    count: (ids: unknown) => reading('snooze:count', ids),
  });
  act(() => useEmailStore.setState({
    ...fresh, activeAccountId: 'work', accounts: app.listed.map((account) => ({ ...account, color: '#2563eb' })), folders: INBOX_WINDOW_FOLDERS, viewMode: 'no-split', emails: [], inboxType: 'default', inboxSections: [],
  } as never));
  render(<EmailList />);
});
afterEach(async () => {
  cleanup();
  act(() => useEmailStore.setState(fresh as never));
  vi.restoreAllMocks();
  await Promise.all(Object.values(mail).map((account) => account.close()));
  rmSync(dir, { recursive: true, force: true });
});
const openInbox = () => go(() => S().selectFolder('f-inbox'));
const openAll = () => go(() => S().selectUnifiedInbox());
const openSnoozed = () => go(() => S().loadSnoozedEmails());

describe('snoozing from a list', () => {
  // Breaks (workflow-tools-2, the report): the mail leaves the list and is back
  // with the next refresh, or the count goes on counting it.
  it('takes the mail off Inbox and All Inboxes, for good, and lists it in Snoozed', async () => {
    await openInbox();
    expect([rows(), S().emailsTotal]).toEqual([['w1', 'w2', 'w3'], 3]);
    await go(() => S().snoozeEmails(['w2'], TOMORROW));
    expect([rows(), S().emailsTotal]).toEqual([['w1', 'w3'], 2]);
    await go(() => S().refreshInboxView());
    expect(rows()).toEqual(['w1', 'w3']);
    await openAll();
    expect([rows(), S().emailsTotal]).toEqual([['work::w1', 'home::h1', 'home::h2', 'work::w3'], 4]);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a snooze in All Inboxes is written to the account on screen, which
  // does not have the mail.
  it('writes to the account of the row, and lists every account in Snoozed', async () => {
    await openAll();
    await go(() => S().snoozeEmails(['h1'], TOMORROW));
    await go(() => S().snoozeEmails(['w1', 'w3'], TOMORROW + 60));
    expect(rows()).toEqual(['work::w2', 'home::h2']);
    expect((await mail.home.storage.getEmail('h1'))!.tags).toContain('|snoozed|');

    // Soonest back first, not newest first.
    await openSnoozed();
    expect([rows(), S().emailsTotal]).toEqual([['home::h1', 'work::w1', 'work::w3'], 3]);
    // Whose mail it is stays on the row, as in All Inboxes.
    expect([...document.querySelectorAll('[aria-label^="Account: "]')].map((mark) => mark.getAttribute('aria-label'))).toHaveLength(3);
    // From the Inbox of one account it is that account's.
    await openInbox();
    await openSnoozed();
    expect(rows()).toEqual(['w1', 'w3']);
  });

  // Breaks: a snooze that failed takes the mail out of sight without a word; or
  // brings back those that were snoozed, too.
  it('puts back the mail it could not snooze, and says why once', async () => {
    refuse = (id) => (id === 'w2' ? { success: false, error: 'Could not snooze the email.' } : null);
    await openInbox();
    await go(() => S().snoozeEmails(['w1', 'w2', 'w2'], TOMORROW));
    expect(rows()).toEqual(['w2', 'w3']);
    expect(told).toHaveBeenCalledExactlyOnceWith('1 of 2 messages stayed where they were. Could not snooze the email.');
    // Main is not there at all: the row is back, with a sentence of our own.
    refuse = () => { throw new Error('SENTINEL'); };
    await go(() => S().snoozeEmails(['w3'], TOMORROW));
    expect(rows()).toEqual(['w2', 'w3']);
    expect(told).toHaveBeenLastCalledWith('Could not snooze the email. Try again.');
  });

  // Breaks (workflow-tools-6): snoozing a mail that is opened from a search, a
  // notification or a follow-up, and is in no list, ends in a crash.
  it('snoozes a mail that is in no loaded list', async () => {
    await openInbox();
    act(() => useEmailStore.setState({ emails: [], searchResults: [] }));
    await go(() => S().snoozeEmails(['w2'], TOMORROW));
    expect((await mail.work.storage.getEmail('w2'))!.snoozeUntil).toBe(TOMORROW);
    await go(() => S().snoozeEmails([], TOMORROW));
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a search or a category tab loads only the messages that match. The
  // others of the conversation stayed awake, so it was in the Inbox and in
  // Snoozed at once, and later came back a second time.
  it.each([
    ['a search', { searchQuery: 'invoice' }],
    ['a category tab', { searchQuery: '', viewingAICategory: 'invoice' }],
  ])('snoozes the whole conversation from %s that shows one message of it', async (_where, view) => {
    // The same conversation id in both accounts, as ids made of headers are.
    for (const account of ['work', 'home']) {
      await add(account, `${account}-first`, 5, { threadId: 'talk' });
      await add(account, `${account}-invoice`, 4, { threadId: 'talk', tags: '|INBOX|invoice|' });
      await add(account, `${account}-own`, 3, { threadId: 'talk', tags: '|Sent|read|', folderId: 'f-sent' });
      await add(account, `${account}-draft`, 2, { threadId: 'talk', tags: '|INBOX.Drafts|draft|read|', folderId: 'f-drafts' });
    }
    await openInbox();
    expect(rows()[0]).toBe('talk');
    const found = (await mail.work.storage.getEmail('work-invoice'))!;
    act(() => useEmailStore.setState({ searchResults: view.searchQuery ? [found] : [], ...view } as never));
    await go(() => S().snoozeEmails(['work-invoice'], TOMORROW));

    // Closing the search, or the tab, shows the Inbox behind it.
    await go(() => (view.searchQuery ? S().clearSearch() : S().selectFolder('f-inbox')));
    expect(rows()).toEqual(['w1', 'w2', 'w3']);
    const asleep = async (account: string) => (await mail[account].storage.getEmailsByThread('talk')).filter((row) => row.snoozeUntil === TOMORROW).map((row) => row.id).sort();
    // The draft is still being written, and the other account's mail is another conversation.
    expect([await asleep('work'), await asleep('home')]).toEqual([['work-first', 'work-invoice', 'work-own'], []]);
    await openSnoozed();
    expect([rows(), S().emailsTotal]).toEqual([['talk'], 1]);
    // And one message ends it for all of them.
    await go(() => S().unsnoozeEmails(['work-first']));
    expect(await asleep('work')).toEqual([]);
    await openInbox();
    expect(rows()[0]).toBe('talk');
  });

  // Breaks: the search is closed, and the list behind it still shows what was
  // snoozed in the search, or misses what was woken there.
  it('leaves the list behind a search as if it had been read again', async () => {
    await openInbox();
    const closed = async () => { await go(() => S().clearSearch()); return rows(); };
    const searching = async () => {
      const found = (await mail.work.storage.getEmail('w2'))!;
      act(() => useEmailStore.setState({ searchQuery: 'w2', searchResults: [found] }));
    };
    await searching();
    await go(() => S().snoozeEmails(['w2'], TOMORROW));
    expect(await closed()).toEqual(['w1', 'w3']);
    await searching();
    await go(() => S().unsnoozeEmails(['w2']));
    expect(await closed()).toEqual(['w1', 'w2', 'w3']);

    // Behind a search in Snoozed it is the other way round.
    await go(() => S().snoozeEmails(['w2'], TOMORROW));
    await openSnoozed();
    await searching();
    await go(() => S().unsnoozeEmails(['w2']));
    expect(await closed()).toEqual([]);
    expect(S().emailsTotal).toBe(0);
    await openInbox();

    // Any other list: the conversation goes, but not its copy in the Trash, nor
    // one that could not be snoozed.
    const listed = (await mail.work.storage.getEmailsByFolder('f-inbox', { limit: 10, offset: 0 })).filter((row) => row.id !== 'w3');
    const behind = [...listed, { ...listed[1], id: 'w2-trash', tags: '|Trash|read|' }];
    refuse = (id) => (id === 'w1' ? { success: false } : null);
    act(() => useEmailStore.setState({ selectedFolderId: 'f-archive', emails: behind, searchQuery: 'w', searchResults: listed }));
    await go(() => S().snoozeEmails(['w1', 'w2'], TOMORROW));
    expect(S().emails.map((row) => row.id)).toEqual(['w1', 'w2-trash']);
  });

  // Breaks: main snoozes a conversation once for each message on screen; or a
  // refusal brings back one message of it and not the others; or a message that
  // was deleted meanwhile leaves the rest of its conversation awake.
  it('asks once for a conversation, and takes the next message when the first is gone', async () => {
    await add('work', 'w1b', 9, { threadId: 'w1' });
    await add('work', 'w2b', 19, { threadId: 'w2' });
    await openInbox();
    const asked: string[] = [];
    refuse = (id) => { asked.push(id); return id.startsWith('w2') ? { success: false, error: 'No.' } : null; };
    await go(() => S().snoozeEmails(['w1', 'w1b', 'w2', 'w2b'], TOMORROW));
    expect(asked).toEqual(['w1', 'w2']);
    expect(rows()).toEqual(['w2', 'w3']);
    expect(S().emails.filter((row) => row.threadId === 'w2').map((row) => row.id).sort()).toEqual(['w2', 'w2b']);
    expect(told).toHaveBeenCalledExactlyOnceWith('2 of 4 messages stayed where they were. No.');

    await mail.work.storage.deleteEmail('w2');
    refuse = (id) => { asked.push(id); return null; };
    await go(() => S().snoozeEmails(['w2', 'w2b'], TOMORROW));
    expect(asked.slice(2)).toEqual(['w2', 'w2b']);
    expect(rows()).toEqual(['w3']);
    expect((await mail.work.storage.getEmail('w2b'))!.snoozeUntil).toBe(TOMORROW);
    expect(told).toHaveBeenCalledOnce();
  });

  // Breaks: a mail that was deleted for good meanwhile comes back as a row, with
  // a sentence about it.
  it('lets a mail go that is not there any more', async () => {
    await openInbox();
    await mail.work.storage.deleteEmail('w2');
    await go(() => S().snoozeEmails(['w2'], TOMORROW));
    expect(rows()).toEqual(['w1', 'w3']);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a search finds the snoozed mail and loses it as soon as it is snoozed
  // from there; or its row says nothing of the snooze.
  it('keeps the row in a search, with its new state', async () => {
    await openInbox();
    const found = (await mail.work.storage.getEmail('w2'))!;
    act(() => useEmailStore.setState({ searchQuery: 'subject', searchResults: [found] }));
    await go(() => S().snoozeEmails(['w2'], TOMORROW));
    expect(S().searchResults).toMatchObject([{ id: 'w2', tags: '|INBOX|read|snoozed|', snoozeUntil: TOMORROW }]);
    await go(() => S().unsnoozeEmails(['w2']));
    expect(S().searchResults).toMatchObject([{ id: 'w2', tags: '|INBOX|read|', snoozeUntil: null }]);
    expect((await mail.work.storage.getEmail('w2'))!.tags).toBe('|INBOX|read|');
    // Refused: what the row said before, and what happened to it meanwhile, stays.
    refuse = () => { act(() => useEmailStore.setState({ searchResults: S().searchResults.map((row) => ({ ...row, tags: `${row.tags}starred|` })) })); return { success: false, error: 'No.' }; };
    await go(() => S().snoozeEmails(['w2'], TOMORROW));
    expect(S().searchResults).toMatchObject([{ id: 'w2', tags: '|INBOX|read|starred|', snoozeUntil: null }]);
    expect(told).toHaveBeenCalledExactlyOnceWith('No.');
    await go(() => S().unsnoozeEmails(['w2', 'w3']));
    expect(told).toHaveBeenLastCalledWith('2 of 2 messages stayed as they were. No.');
  });
});

describe('the Snoozed view', () => {
  const snoozeAll = async () => {
    for (const [account, id, until] of [['work', 'w1', 300], ['home', 'h1', 200], ['work', 'w2', 100]] as const) {
      await mail[account].storage.snoozeEmail(id, TOMORROW + until);
    }
  };

  // Breaks: ending a snooze leaves the row, or its number, in the list; another
  // time for a mail drops it out of the view, or leaves it in its old place.
  it('follows a new time and an ended snooze', async () => {
    await snoozeAll();
    await openAll();
    await openSnoozed();
    expect(rows()).toEqual(['work::w2', 'home::h1', 'work::w1']);
    await go(() => S().snoozeEmails(['w2'], TOMORROW + 250));
    expect(rows()).toEqual(['home::h1', 'work::w2', 'work::w1']);
    await go(() => S().unsnoozeEmails(['h1']));
    expect([rows(), S().emailsTotal]).toEqual([['work::w2', 'work::w1'], 2]);
    // The user ended it: it is back in its old place, read as it was.
    expect((await mail.home.storage.getEmail('h1'))!).toMatchObject({ tags: '|INBOX|read|', snoozeUntil: null });
    refuse = () => ({ success: false });
    await go(() => S().unsnoozeEmails(['w1']));
    expect(rows()).toEqual(['work::w2', 'work::w1']);
    expect(told).toHaveBeenCalledExactlyOnceWith('Could not unsnooze the email. Try again.');
  });

  // Breaks: a database that cannot be read looks like "nothing snoozed", or the
  // mail of the other accounts is not shown either.
  it('says which mail is missing, and tries again', async () => {
    await snoozeAll();
    h.broken.add('home');
    await openAll();
    await openSnoozed();
    expect(rows()).toEqual(['work::w2', 'work::w1']);
    expect(text()).toContain('Could not load home@example.test. Mail from there is missing here.');
    h.broken.add('work');
    await go(() => S()._reloadCurrentView());
    expect(rows()).toEqual(['work::w2', 'work::w1']);
    expect(text()).toContain('Could not load your snoozed emails.');
    h.broken.clear();
    const again = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!;
    await go(() => again.click());
    expect(rows()).toEqual(['work::w2', 'home::h1', 'work::w1']);
    expect(text()).not.toContain('Could not load');
  });

  it('does not call a view it could not read empty, and says how to snooze in one that is', async () => {
    h.broken.add('work');
    await go(() => { act(() => useEmailStore.setState({ emails: [], searchQuery: '' })); return S().loadSnoozedEmails(); });
    expect(text()).toContain('Could not load your snoozed emails.');
    expect(text()).not.toContain('No snoozed emails');
    h.broken.clear();
    await openSnoozed();
    expect(text()).toContain('No snoozed emails. To put an email off, choose the clock');
    (window as any).electronAPI.snooze.listEmails = async () => { throw new Error('SENTINEL'); };
    await openSnoozed();
    expect(text()).toContain('Could not load your snoozed emails.');
  });

  // Breaks: a slow answer for one view is painted into the one opened after it.
  it('drops an answer for a view that was left', async () => {
    await snoozeAll();
    let release!: () => void;
    const { listEmails } = (window as any).electronAPI.snooze;
    (window as any).electronAPI.snooze.listEmails = async (options: unknown) => { await new Promise<void>((done) => { release = done; }); return listEmails(options); };
    await act(async () => { void S().loadSnoozedEmails(); });
    await openInbox();
    expect(rows()).toEqual(['w3']);
    release();
    await settled();
    expect([rows(), S().emailsTotal, S().loadingEmails]).toEqual([['w3'], 1, false]);
  });

  // Breaks: the last page is empty once its mail came back, with no way to the others.
  it('goes to the page before when this one has nothing left', async () => {
    for (let i = 0; i < 51; i++) {
      await add('work', `m${i}`, 100 + i);
      await mail.work.storage.snoozeEmail(`m${i}`, TOMORROW + i);
    }
    await openInbox();
    await openSnoozed();
    await go(() => S().goToEmailPage(1));
    expect([rows(), S().emailsPage, S().hasMoreEmails]).toEqual([['m50'], 1, false]);
    await mail.work.storage.unsnoozeEmail('m50');
    await go(() => S().goToEmailPage(1));
    expect([rows().length, S().emailsPage, S().emailsTotal]).toEqual([50, 0, 50]);
  });
});

describe('mail that came back', () => {
  // Breaks (workflow-tools-15): it is back in its old place, weeks down, and
  // nobody sees it; or it says "Snoozed" for ever.
  it('is on top, says so, and stops saying so once it is opened', async () => {
    await mail.home.storage.snoozeEmail('h2', NOW - 5);
    await mail.home.storage.unsnoozeEmail('h2');
    await openAll();
    expect(rows()).toEqual(['home::h2', 'work::w1', 'home::h1', 'work::w2', 'work::w3']);
    const row = () => document.querySelector('[data-thread-id="home::h2"]')!;
    expect(row().textContent).toMatch(/snoozed/i);
    await go(() => S().selectEmail('h2'));
    expect((window as any).electronAPI.snooze.opened).toHaveBeenCalledExactlyOnceWith('h2', 'home');
    expect(row().textContent).not.toMatch(/snoozed/i);
    await vi.waitFor(async () => expect((await mail.home.storage.getEmail('h2'))!.tags).toBe('|INBOX|'), SLOWEST / 4);
    // It stays on top: reading it is no reason to move it down.
    await go(() => S().refreshInboxView());
    expect(rows()[0]).toBe('home::h2');
    // Opened again: nothing is left to say.
    await go(() => S().selectEmail('w1'));
    await go(() => S().selectEmail('h2'));
    expect((window as any).electronAPI.snooze.opened).toHaveBeenCalledOnce();
  });

  // Breaks: a mail without a conversation keeps the mark; or one that main
  // cannot write ends in an unhandled error.
  it('without a conversation, or with a main that fails, too', async () => {
    const { opened } = (window as any).electronAPI.snooze;
    opened.mockRejectedValueOnce(new Error('SENTINEL'));
    act(() => useEmailStore.setState({ emails: [{ id: 'lone', threadId: null, tags: '|INBOX|was_snoozed|' }] as never }));
    await go(() => S().selectEmail('lone'));
    expect(opened).toHaveBeenCalledExactlyOnceWith('lone', 'work');
    expect(S().emails[0].tags).toBe('|INBOX|');
  });
});
