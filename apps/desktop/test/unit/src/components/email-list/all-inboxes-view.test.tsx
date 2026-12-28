// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Inbox and All Inboxes are one view over two scopes: the real list and the
 * real store over real account databases, All Inboxes through main's handlers.
 *
 * What breaks if this file goes red: All Inboxes shows other sections or
 * another order than Inbox (the user saw 4:08 PM, 12:10 PM, 3:26 PM, and the
 * mail of 5:39 PM was missing from the top); or mail of one account is shown,
 * counted or changed in the view of another.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  accounts: new Map<string, unknown>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn), on: () => {} },
}));
vi.mock('../../../../../electron/services/accounts-registry', () => ({}));
vi.mock('../../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: async (id: string) => (h.accounts.has(id) ? { storage: h.accounts.get(id) } : null),
}));
vi.mock('../../../../../electron/services/antivirus-scan-service', () => ({}));
vi.mock('../../../../../electron/services/attachment-warning-preferences', () => ({}));
vi.mock('../../../../../electron/services/oauth-refresh-scheduler', () => ({}));
vi.mock('../../../../../electron/services/outbox-service', () => ({}));
vi.mock('../../../../../electron/services/reputation-service', () => ({}));
vi.mock('../../../../../electron/services/unified-pipeline-service', () => ({}));
vi.mock('../../../../../electron/shared', () => ({}));
vi.mock('../../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));
vi.mock('../../../../../src/components/SearchBar', () => ({ SearchBar: ({ below }: { below?: ReactNode }) => <div>{below}</div> }));

import { heavyTestTimeout } from '../../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { registerAccountsHandlers } from '../../../../../electron/ipc/accounts-handlers';
import { DEFAULT_SECTIONS, type InboxType } from '../../../../../src/config/inbox-types';
import { openTestAccount, type TestAccount } from '../../../../helpers/account-storage';
import { toldInNotices } from '../../../../helpers/action-notices';
import { createInboxWindow, INBOX_WINDOW_FOLDERS } from '../../../../helpers/inbox-window';
import { act, cleanup, fire, render } from '../../../../helpers/render';

// Real databases, the real store and the real list: the slowest of these takes about a second here.
const SLOWEST = heavyTestTimeout(1_200);
vi.setConfig({ testTimeout: SLOWEST, hookTimeout: SLOWEST });

type Window = ReturnType<typeof createInboxWindow>;
type Mail = Partial<Parameters<TestAccount['add']>[1]> & { score?: number };

let dir: string;
let mail: Record<string, TestAccount>;
let app: Window;
let useEmailStore: Awaited<typeof import('../../../../../src/store/email-store')>['useEmailStore'];
let EmailList: Awaited<typeof import('../../../../../src/components/email-list/EmailList')>['EmailList'];
let useKeyboardShortcuts: Awaited<typeof import('../../../../../src/hooks/useKeyboardShortcuts')>['useKeyboardShortcuts'];
let fresh: Record<string, unknown>;
let told: Awaited<ReturnType<typeof toldInNotices>>;

const DAY = Math.floor(Date.UTC(2026, 11, 23) / 1000);
const at = (hour: number, minute = 0): number => DAY + hour * 3600 + minute * 60;
let clock = 0;

/** One message, in its own conversation unless `threadId` says otherwise. */
const add = async (account: string, id: string, { score, threadId, ...more }: Mail & { threadId?: string } = {}) => {
  await mail[account].add(threadId ?? id, { id, tags: '|INBOX|read|', subject: `Subject ${id}`, date: at(1) + ++clock, ...more });
  if (score !== undefined) mail[account].run('UPDATE emails SET priority_score = ? WHERE id = ?', score, id);
};
const openAccounts = async (...names: string[]) => {
  mail = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await openTestAccount(dir, name)] as const)));
  h.accounts = new Map(names.map((name) => [name, mail[name].storage]));
};

const priorityOrder = (stored: { chosen: boolean } | { version: string | null }) => {
  localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: true, autoPrioritize: 'chosen' in stored ? stored.chosen : true }));
  const version = 'chosen' in stored ? '4' : stored.version;
  if (version) localStorage.setItem('sarvinbox-agent-config-version', version);
};
const inboxType = (type: InboxType, maxItems = 25) => ({
  inboxType: type, inboxSections: type === 'default' ? [] : DEFAULT_SECTIONS[type].map((section) => ({ ...section, maxItems })),
});

/** Everything asked of main has been answered and drawn. */
const settled = async () => {
  for (let quiet = 0, i = 0; quiet < 3 && i < 200; i++) {
    const before = app.world.reads;
    await act(async () => { await new Promise((done) => { setTimeout(done, 3); }); });
    const { loadingEmails, loadingMoreEmails, sectionLoading } = useEmailStore.getState();
    quiet = before === app.world.reads && !loadingEmails && !loadingMoreEmails && sectionLoading.size === 0 ? quiet + 1 : 0;
  }
};
const go = async (action: () => unknown) => { await act(async () => { await action(); }); await settled(); };
const openInbox = () => useEmailStore.getState().selectFolder('f-inbox');
const openAll = () => useEmailStore.getState().selectUnifiedInbox();

function MailScreen() {
  useKeyboardShortcuts({ setActiveSection: vi.fn(), focusSearch: vi.fn(), mailActions: true, allowListNavigation: true });
  return <EmailList />;
}
const mount = async (view: Record<string, unknown> = {}, accounts: Array<{ id: string; includeInUnified?: boolean }> = Object.keys(mail).map((id) => ({ id }))) => {
  app = createInboxWindow(accounts.map((account) => ({ ...account, mail: mail[account.id] })), (channel, ...args) => h.handlers.get(channel)!(null, ...args));
  act(() => useEmailStore.setState({
    ...fresh, activeAccountId: accounts[0].id, accounts: app.listed, folders: INBOX_WINDOW_FOLDERS, viewMode: 'no-split', emails: [], ...inboxType('priority_first'), ...view,
  } as never));
  return render(<MailScreen />);
};

const rowsIn = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-thread-id]')].map((row) => row.dataset.threadId!);
const rows = () => rowsIn(document.body);
/** Each section as it is drawn: its name, its counter, its rows. */
const sections = () => [...document.querySelectorAll('[aria-label="Section options"]')].map((menu) => {
  const header = menu.closest('.sticky')!;
  return [header.querySelector('span')!.textContent, header.querySelector('.tabular-nums')!.textContent, rowsIn(header.parentElement!)];
});
/** Do it with every answer held back: what is on screen before the first one arrives. */
const shownMeanwhile = async (action: () => unknown) => {
  let release!: () => void;
  app.world.held = new Promise((done) => { release = done; });
  await act(async () => { await action(); await new Promise((done) => { setTimeout(done, 5); }); });
  const seen = { rows: rows(), counters: sections().map(([, counter]) => counter) };
  app.world.held = null;
  release();
  await settled();
  return seen;
};
const NOTHING = { rows: [], counters: [] };
/** Start `action` and have its reads answered later, with the mail as it is now. The result lets the answers through. */
const answeredLate = async (action: () => unknown) => {
  let release!: () => void;
  app.world.late = new Promise((done) => { release = done; });
  await act(async () => { void action(); await new Promise((done) => { setTimeout(done, 20); }); });
  app.world.late = null;
  return async () => { release(); await settled(); };
};
const happens = async (event: Record<string, unknown>, until: () => void) => {
  act(() => useEmailStore.getState().handleRealtimeEvent({ folderPath: 'INBOX', ...event } as never));
  await vi.waitFor(async () => { await settled(); until(); }, { timeout: SLOWEST / 2 });
};
const TYPES = ['priority_first', 'default'] as const;
/** The two views, and their rows without the account All Inboxes puts before each. */
const BOTH = [['Inbox', () => openInbox()], ['All Inboxes', () => openAll()]] as const;
const bare = (shown: readonly string[] = rows()) => shown.map((id) => id.replace(/^.*::/, ''));
/** The store, for what no button in this small window does. */
const S = () => useEmailStore.getState();
/** What the list counts: the numbers of its sections, or of the one list. */
const counted = () => (S().inboxType === 'default' ? [S().emailsTotal] : sections().map(([, counter]) => Number(/\d+$/.exec(counter as string)![0])));
const text = () => document.body.textContent ?? '';
const press = async (key: string) => { act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); }); await settled(); };
const button = (label: string) => [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label) ?? null;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'inbox-view-'));
  clock = 0;
  localStorage.clear();
  localStorage.setItem('sarvinbox-settings', JSON.stringify({ emailsPerPage: 25 }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  told = await toldInNotices();
  h.handlers.clear();
  registerAccountsHandlers();
  ({ useEmailStore } = await import('../../../../../src/store/email-store'));
  ({ EmailList } = await import('../../../../../src/components/email-list/EmailList'));
  ({ useKeyboardShortcuts } = await import('../../../../../src/hooks/useKeyboardShortcuts'));
  fresh ??= { ...useEmailStore.getState() };
});
afterEach(async () => {
  cleanup();
  act(() => useEmailStore.setState(fresh as never));
  vi.restoreAllMocks();
  await Promise.all(Object.values(mail).map((account) => account.close()));
  rmSync(dir, { recursive: true, force: true });
});

describe('the report: All Inboxes starts with 4:08 PM, 12:10 PM, 3:26 PM and misses 5:39 PM', () => {
  beforeEach(async () => {
    await openAccounts('work', 'home');
    await add('work', '17:39', { date: at(17, 39), score: 15 });
    await add('work', '16:08', { date: at(16, 8), score: 90 });
    await add('home', '12:10', { date: at(12, 10), score: 75 });
    await add('work', '15:26', { date: at(15, 26), score: 60 });
  });
  const NEWEST_FIRST = ['work::17:39', 'work::16:08', 'work::15:26', 'home::12:10'];
  const BY_SCORE = ['work::16:08', 'home::12:10', 'work::15:26', 'work::17:39'];

  // THE regression: main answered newest first and the window sorted the page
  // again by AI score, an order the user had never chosen ("Smart Prioritize"
  // was on by default before "Sort by" existed).
  it.each([
    ['its three sections', 'priority_first', { version: null }], ['its three sections', 'priority_first', { version: '3' }],
    ['one list', 'default', { version: null }], ['one list', 'default', { version: '3' }],
  ] as const)('reads newest first, as Inbox does, in %s (%s, %o)', async (_name, type, stored) => {
    priorityOrder(stored);
    await mount(inboxType(type));
    await go(openAll);
    expect(rows()).toEqual(NEWEST_FIRST);
    await go(openInbox);
    expect(rows()).toEqual(['17:39', '16:08', '15:26']);
  });

  // THE other half of the report: Inbox had Important and unread, Starred and
  // Everything else; All Inboxes was one flat list.
  it('has the sections of Inbox, over the mail of both accounts', async () => {
    await add('home', 'h-urgent', { tags: '|INBOX|important|', date: at(18) });
    await add('work', 'w-urgent', { tags: '|INBOX|important|', date: at(9) });
    await add('home', 'h-star', { tags: '|INBOX|read|starred|', date: at(8) });
    await mount();
    await go(openAll);
    expect(sections()).toEqual([
      ['Important and unread', '1–2 of 2', ['home::h-urgent', 'work::w-urgent']],
      ['Starred', '1–1 of 1', ['home::h-star']],
      ['Everything else', '1–4 of 4', NEWEST_FIRST],
    ]);
    await go(openInbox);
    expect(sections()).toEqual([
      ['Important and unread', '1–1 of 1', ['w-urgent']],
      ['Everything else', '1–3 of 3', ['17:39', '16:08', '15:26']],
    ]);
  });

  // Breaks: "Sort by: Priority" orders one of the two views and not the other,
  // or not their sections.
  it.each(['priority_first', 'default'] as const)('follows the priority order the user chose, in both views (%s)', async (type) => {
    priorityOrder({ chosen: true });
    await mount(inboxType(type));
    await go(openAll);
    expect(rows()).toEqual(BY_SCORE);
    await go(openInbox);
    expect(rows()).toEqual(['16:08', '15:26', '17:39']);
  });

  // Breaks: choosing another order in Settings changes the view that is open
  // only after it is left and opened again.
  it('changes order at once when the user chooses another one', async () => {
    priorityOrder({ chosen: false });
    await mount();
    await go(openAll);
    expect(rows()).toEqual(NEWEST_FIRST);
    priorityOrder({ chosen: true });
    await go(() => useEmailStore.getState().reloadInboxSettings());
    expect(rows()).toEqual(BY_SCORE);
  });
});

describe('Inbox and All Inboxes over the same mail', () => {
  /** What a user sees of the list, without the two things that may differ: the title and the account's marker. */
  const drawn = () => {
    const list = document.querySelector('.overflow-y-auto')!.cloneNode(true) as HTMLElement;
    list.querySelectorAll('[style*="background-color"]').forEach((marker) => marker.parentElement!.replaceWith(marker.parentElement!.lastChild ?? ''));
    // Set again, or its place among the attributes says when it was set.
    list.querySelectorAll('[disabled]').forEach((control) => { control.removeAttribute('disabled'); control.setAttribute('disabled', ''); });
    return list.innerHTML.replace(/work::/g, '').replace(/All Inboxes/g, 'Inbox');
  };
  const FLAGS = ['|INBOX|', '|INBOX|read|', '|INBOX|important|', '|INBOX|read|important|', '|INBOX|read|starred|', '|INBOX|important|starred|', '|INBOX|starred|'];

  beforeEach(async () => {
    await openAccounts('work');
    // 70 conversations: every mix of flags, several with the same date, one in
    // five with a second message that is newer than the first.
    for (let i = 0; i < 70; i++) {
      const id = `m${String(i).padStart(2, '0')}`;
      const at_ = at(2) + Math.floor(i / 3) * 60;
      await add('work', id, { tags: FLAGS[i % FLAGS.length], date: at_, score: (i * 37) % 100 });
      if (i % 5 === 0) await add('work', `${id}-later`, { threadId: id, tags: '|INBOX|read|', date: at_ + 3600 });
      if (i % 7 === 0) await add('work', `${id}-sent`, { threadId: id, folderId: 'f-sent', tags: '|Sent|read|', date: at_ + 7200 });
    }
  });

  const VIEWS: Array<[InboxType, number, Record<string, unknown> | null, boolean]> = [
    ['priority_first', 10, null, false], ['priority_first', 25, null, true], ['important_first', 10, null, false], ['unread_first', 5, null, true],
    ['default', 25, null, false], ['default', 25, null, true],
    ['priority_first', 5, { isUnread: true }, false], ['important_first', 10, { isFlagged: true }, false], ['unread_first', 10, { isUnread: false }, true],
  ];
  // Breaks: the two views disagree about a section, its order, its counter, what
  // a page holds, or what a row says.
  it.each(VIEWS)('draw the same: %s, up to %s, filter %o, priority order %s', async (type, maxItems, filter, chosen) => {
    priorityOrder({ chosen });
    await mount(inboxType(type, maxItems));
    const seen = async (open: () => void) => {
      const pages: Array<{ drawn: string; rows: string[]; total: number; sections: unknown[] }> = [];
      const look = () => pages.push({ drawn: drawn(), rows: rows().map((id) => id.replace('work::', '')), total: useEmailStore.getState().emailsTotal, sections: sections() });
      await go(open);
      if (filter) await go(() => useEmailStore.getState().setInboxFilter(filter, 'Filter'));
      look();
      if (type === 'default') {
        for (const page of [1, 2]) { await go(() => useEmailStore.getState().goToEmailPage(page)); look(); }
        return pages;
      }
      // Page 2 of the last section, then that section opened full size, page by page.
      const last = useEmailStore.getState().inboxSections.at(-1)!;
      await go(() => useEmailStore.getState().goToSectionPage(last.id, 1));
      look();
      await go(() => useEmailStore.getState().openSectionFullPage(last.filter, 'Everything else'));
      look();
      await go(() => useEmailStore.getState().goToEmailPage(1));
      look();
      await go(() => useEmailStore.getState().closeSectionFullPage());
      look();
      return pages;
    };
    const inbox = await seen(openInbox);
    const all = await seen(openAll);
    expect(all.map(({ rows: shown, total }) => ({ shown, total }))).toEqual(inbox.map(({ rows: shown, total }) => ({ shown, total })));
    expect(all.map((page) => page.drawn)).toEqual(inbox.map((page) => page.drawn));
    // The comparison is of something: rows everywhere, and no page the same as the one before it.
    expect(inbox.every((page) => page.rows.length > 0)).toBe(true);
    expect(new Set(inbox.slice(0, 3).map((page) => page.rows.join())).size).toBe(3);
  });

  // Breaks: "Show up to", "Hide section when empty" or a folded section holds in
  // one view and is forgotten in the other.
  it('share what the user set for a section', async () => {
    await mount(inboxType('priority_first', 25));
    await go(openInbox);
    const lengths = () => sections().map(([, , shown]) => shown!.length);
    const full = lengths();
    fire(document.querySelectorAll('[aria-label="Section options"]')[2], 'click');
    await go(() => fire([...document.querySelectorAll('button')].find((option) => option.textContent === '5 items')!, 'click'));
    expect(lengths()).toEqual([full[0], full[1], 5]);
    fire(document.querySelectorAll('[aria-label="Section options"]')[0].closest('.sticky')!.querySelector('button'), 'click');
    expect(lengths()).toEqual([0, full[1], 5]);
    await go(openAll);
    expect(lengths()).toEqual([0, full[1], 5]);
  });
});

describe('mail of one scope in the other', () => {
  beforeEach(async () => {
    await openAccounts('work', 'home', 'club');
    for (const account of ['work', 'home', 'club']) {
      await add(account, `${account}-2`);
      await add(account, `${account}-1`, { tags: '|INBOX|important|' });
    }
  });
  /** The rows of All Inboxes over these accounts, the newest account's mail first: in sections the important ones, then the rest. */
  const all = (type: string, ...accounts: string[]) => {
    const row = (nth: number) => (account: string) => `${account}::${account}-${nth}`;
    const newest = [...accounts].reverse();
    return type === 'default' ? newest.flatMap((account) => [row(1)(account), row(2)(account)]) : [...newest.map(row(1)), ...newest.map(row(2))];
  };
  const setAccounts = (change: (accounts: typeof app.listed) => typeof app.listed) => useEmailStore.setState({ accounts: change(app.listed) } as never);
  // Breaks: for a moment, or until the next sync, the inbox shows and counts the
  // mail of another account.
  it.each(['priority_first', 'default'] as const)('is never shown, not even while the next inbox loads (%s)', async (type) => {
    await mount(inboxType(type));
    const { getState } = useEmailStore;
    const { setActive } = window.electronAPI.accounts;
    const switchTo = async (account: string) => { await setActive(account); await getState().selectAccount(account); openInbox(); };

    expect(await shownMeanwhile(openInbox)).toEqual(NOTHING);
    expect(rows()).toEqual(['work-1', 'work-2']);
    expect(await shownMeanwhile(openAll)).toEqual(NOTHING);
    expect(rows()).toEqual(all(type, 'work', 'home', 'club'));
    expect(await shownMeanwhile(openInbox)).toEqual(NOTHING);
    expect(rows()).toEqual(['work-1', 'work-2']);
    expect(await shownMeanwhile(() => switchTo('home'))).toEqual(NOTHING);
    expect(rows()).toEqual(['home-1', 'home-2']);
    expect(await shownMeanwhile(openAll)).toEqual(NOTHING);
    expect(rows()).toEqual(all(type, 'work', 'home', 'club'));
  });

  // Breaks: an account that was removed, or taken out of All Inboxes, keeps its
  // rows there until the view is opened again; one added stays missing.
  it.each(['priority_first', 'default'] as const)('leaves with its account, and comes with it, while All Inboxes is open (%s)', async (type) => {
    await mount(inboxType(type));
    await go(openAll);
    const without = (id: string) => (accounts: typeof app.listed) => accounts.filter((account) => account.id !== id);
    expect(await shownMeanwhile(() => setAccounts(without('home')))).toEqual(NOTHING);
    expect(rows()).toEqual(all(type, 'work', 'club'));
    expect(await shownMeanwhile(() => setAccounts((accounts) => accounts))).toEqual(NOTHING);
    expect(rows()).toEqual(all(type, 'work', 'home', 'club'));
    expect(await shownMeanwhile(() => setAccounts((accounts) => accounts.map((account) => (account.id === 'club' ? { ...account, includeInUnified: false } : account))))).toEqual(NOTHING);
    expect(rows()).toEqual(all(type, 'work', 'home'));
    // A name or colour is no other set of accounts: nothing is read again.
    const before = app.world.reads;
    await go(() => useEmailStore.setState({ accounts: useEmailStore.getState().accounts.map((account) => ({ ...account, displayName: 'New name' })) } as never));
    expect(app.world.reads).toBe(before);
  });

  // Breaks: a slow answer for All Inboxes is written over the Inbox the user
  // went to meanwhile, or the other way round.
  it('is not written by an answer that comes after the user left', async () => {
    await mount();
    let release!: () => void;
    app.world.held = new Promise((done) => { release = done; });
    await act(async () => { openAll(); await Promise.resolve(); });
    app.world.held = null;
    await go(openInbox);
    release();
    await settled();
    expect(rows()).toEqual(['work-1', 'work-2']);
    expect(sections().map(([, counter]) => counter)).toEqual(['1–1 of 1', '1–1 of 1']);
  });

  // Breaks: coming back to an inbox shows a spinner instead of its sections.
  it('does not cost an inbox its own rows while it is read again', async () => {
    await mount();
    await go(openAll);
    await go(() => useEmailStore.getState().selectFolder('f-sent'));
    expect(rows()).toEqual([]);
    expect((await shownMeanwhile(openAll)).rows).toEqual(all('priority_first', 'work', 'home', 'club'));
  });
});

describe('mail that changes while All Inboxes is open', () => {
  beforeEach(async () => {
    await openAccounts('work', 'home');
    for (let i = 0; i < 6; i++) await add('work', `w${i}`, { date: at(8, i) });
    for (let i = 0; i < 6; i++) await add('home', `h${i}`, { date: at(7, i) });
  });
  const counters = () => Object.fromEntries(sections().map(([label, counter, shown]) => [label, [counter, shown!.length]]));

  // Breaks: a new mail, a read or starred one, or a deleted one shows in All
  // Inboxes only after it is opened again: always, or for every account but the
  // one that is active. Or the reader is thrown back to page 1.
  it.each(['work', 'home'])('follows %s, on the page the reader is on', async (account) => {
    await mount({ ...inboxType('priority_first', 5) });
    await go(openAll);
    await go(() => useEmailStore.getState().goToSectionPage('section-3', 1));
    expect(sections().at(-1)).toEqual(['Everything else', '6–10 of 12', ['work::w0', 'home::h5', 'home::h4', 'home::h3', 'home::h2']]);

    await add(account, 'arrived', { tags: '|INBOX|important|', date: at(20) });
    await happens({ type: 'new', accountId: account, emailId: 'arrived' }, () => expect(rows()[0]).toBe(`${account}::arrived`));
    expect(counters()).toEqual({ 'Important and unread': ['1–1 of 1', 1], 'Everything else': ['6–10 of 12', 5] });

    const changed = account === 'work' ? 'w0' : 'h5';
    await mail[account].storage.updateEmail(changed, { tags: '|INBOX|read|starred|' });
    await happens({ type: 'flagsChanged', accountId: account, emailId: changed }, () => expect(counters().Starred).toEqual(['1–1 of 1', 1]));
    expect(counters()['Everything else']).toEqual(['6–10 of 11', 5]);

    await mail[account].storage.deleteEmail('arrived');
    await happens({ type: 'deleted', accountId: account, emailId: 'arrived' }, () => expect(counters()['Important and unread']).toEqual(['0', 0]));
  });

  // Breaks: mail the background check finds in an account that is not active
  // stays out of All Inboxes until the next event.
  it.each(['priority_first', 'default'] as const)('follows the background check of the other accounts (%s)', async (type) => {
    await mount(inboxType(type));
    await go(openAll);
    await add('home', 'found', { date: at(21) });
    await go(() => useEmailStore.getState().runBackgroundSyncCycle());
    expect(rows()[0]).toBe('home::found');
  });

  // Breaks: a section opened full size stands still while mail arrives, or the
  // sections behind it are old when it is closed.
  it('is followed by a section opened full size, and by the sections behind it', async () => {
    await mount(inboxType('priority_first', 5));
    await go(openAll);
    await go(() => fire(document.querySelectorAll('[aria-label="Section options"]')[1].closest('.sticky')!.querySelector('.tabular-nums'), 'click'));
    expect(rows()).toHaveLength(12);
    await add('home', 'arrived', { date: at(20) });
    await happens({ type: 'new', accountId: 'home', emailId: 'arrived' }, () => expect(rows()).toHaveLength(13));
    expect(rows()[0]).toBe('home::arrived');
    await add('home', 'urgent', { tags: '|INBOX|important|', date: at(21) });
    await go(() => useEmailStore.getState().closeSectionFullPage());
    expect(counters()).toEqual({ 'Important and unread': ['1–1 of 1', 1], 'Everything else': ['1–5 of 13', 5] });
  });

  // Breaks: every quiet sync of any account draws the whole list again, which is
  // what the "lags every few seconds" was.
  it.each(['priority_first', 'default'] as const)('draws nothing again when nothing visible changed (%s)', async (type) => {
    await mount(inboxType(type));
    await go(openAll);
    const { emails, sectionData } = useEmailStore.getState();
    const before = app.world.reads;
    await go(() => useEmailStore.getState().refreshInboxView());
    expect(app.world.reads).toBeGreaterThan(before);
    expect(useEmailStore.getState().emails).toBe(emails);
    expect(useEmailStore.getState().sectionData).toBe(sectionData);
  });
});

describe('an account that cannot be read', () => {
  beforeEach(async () => {
    await openAccounts('work', 'home');
    await add('home', 'h');
    await add('work', 'w', { tags: '|INBOX|important|' });
  });
  const alert = () => document.querySelector('[role="alert"]')?.textContent ?? null;

  // Breaks: a mailbox that is locked or damaged looks empty, and the user
  // believes the mail is gone.
  it.each(['priority_first', 'default'] as const)('is named, the others stay, and "Try again" brings it back (%s)', async (type) => {
    await mount(inboxType(type));
    h.accounts.delete('home');
    await go(openAll);
    expect(alert()).toBe('Could not load home@example.test. Mail from there is missing here.Try again');
    expect(rows()).toEqual(['work::w']);
    h.accounts.set('home', mail.home.storage);
    await go(() => fire(button('Try again'), 'click'));
    expect(alert()).toBeNull();
    expect(rows()).toEqual(['work::w', 'home::h']);
  });

  // Breaks: with nothing readable the view says "No emails in this folder".
  it.each(['priority_first', 'default'] as const)('is not "no emails" when none can be read (%s)', async (type) => {
    await mount(inboxType(type));
    h.accounts.clear();
    await go(openAll);
    expect(alert()).toBe('Could not load All Inboxes.Try again');
    expect(text()).not.toMatch(/No (important|emails|everything)/i);
    h.accounts = new Map(Object.entries(mail).map(([name, account]) => [name, account.storage]));
    await go(() => fire(button('Try again'), 'click'));
    expect(alert()).toBeNull();
    expect(rows()).toEqual(['work::w', 'home::h']);
  });

  // Breaks: a read that fails while the list is open empties it.
  it.each(['priority_first', 'default'] as const)('leaves the rows on screen when a refresh fails (%s)', async (type) => {
    await mount(inboxType(type));
    await go(openAll);
    h.accounts.clear();
    await go(() => useEmailStore.getState().refreshInboxView());
    expect(alert()).toContain('Could not load All Inboxes.');
    expect(rows()).toEqual(['work::w', 'home::h']);
  });

  // Breaks: a category over All Inboxes loses the mail of an account without a
  // word, or says there is none when nothing could be read.
  it('is named over an AI category too', async () => {
    for (const [account, id] of [['work', 'w'], ['home', 'h']] as const) {
      await mail[account].storage.updateEmail(id, { tags: '|INBOX|invoice|' });
    }
    await mount();
    await go(openAll);
    await go(() => useEmailStore.getState().loadAICategoryEmails('invoice'));
    expect(rows()).toEqual(['work::w', 'home::h']);
    // "All" in the category pills: the sections are back.
    await go(() => { openAll(); useEmailStore.getState().clearAICategoryView(); });
    expect(sections().at(-1)).toEqual(['Everything else', '1–2 of 2', ['work::w', 'home::h']]);
    h.accounts.delete('home');
    await go(() => useEmailStore.getState().loadAICategoryEmails('invoice'));
    expect(alert()).toContain('Could not load home@example.test.');
    expect(rows()).toEqual(['work::w']);
    h.accounts.clear();
    await go(() => useEmailStore.getState().loadAICategoryEmails('invoice'));
    expect(alert()).toContain('Could not load All Inboxes.');
    expect(rows()).toEqual(['work::w']);
  });

  // Breaks: the same in Inbox, which is held to the same rule.
  it.each(['priority_first', 'default'] as const)('is said in Inbox too, and only there (%s)', async (type) => {
    await mount(inboxType(type));
    app.world.unreadable.add('work');
    await go(openInbox);
    expect(alert()).toBe('Could not load your mail.Try again');
    expect(text()).not.toMatch(/No (important|emails|everything)/i);
    await go(openAll);
    expect(alert()).toBeNull();
    expect(rows()).toEqual(['work::w', 'home::h']);
  });
});

describe('what is done to a row of All Inboxes', () => {
  beforeEach(async () => {
    await openAccounts('work', 'home');
    await add('home', 'h-old', { date: at(5) });
    await add('work', 'w-old', { date: at(6) });
    // The same newsletter in both accounts: header-derived thread ids are equal.
    await add('work', 'w-news', { threadId: 'news', tags: '|INBOX|', date: at(9) });
    await add('home', 'h-news', { threadId: 'news', tags: '|INBOX|', date: at(10) });
    await add('home', 'h-urgent', { tags: '|INBOX|important|', date: at(8) });
  });
  const highlighted = () => useEmailStore.getState().highlightedEmailId;

  // Breaks: a key pressed on a row of a background account archives, reads or
  // stars nothing, or the copy in the active account.
  it('reaches the account the row is from: keys', async () => {
    await mount();
    await go(openAll);
    expect(rows()).toEqual(['home::h-urgent', 'home::news', 'work::news', 'work::w-old', 'home::h-old']);
    act(() => useEmailStore.setState({ highlightedEmailId: 'h-news' }));
    await press('s');
    expect(app.emails.bulkAction.mock.lastCall!.slice(0, 3)).toEqual([['h-news'], 'star', 'home']);
    await go(() => useEmailStore.getState().refreshInboxView());
    // Only the copy in that account is starred; the other one stays where it was.
    expect(sections()).toEqual([
      ['Important and unread', '1–1 of 1', ['home::h-urgent']], ['Starred', '1–1 of 1', ['home::news']],
      ['Everything else', '1–3 of 3', ['work::news', 'work::w-old', 'home::h-old']],
    ]);
    act(() => useEmailStore.setState({ highlightedEmailId: 'h-news' }));
    await press('e');
    await vi.waitFor(async () => expect(await app.folderOf('home', 'h-news')).toBe('Archive'));
    await settled();
    expect(await app.folderOf('work', 'w-news')).toBe('INBOX');
    expect(rows()).toEqual(['home::h-urgent', 'work::news', 'work::w-old', 'home::h-old']);
    // The next row is highlighted, so the next key has something to act on.
    expect(highlighted()).toBe('w-news');
  });

  // Breaks: a read mail stays under "Important and unread" until the next sync,
  // or its counter still counts it.
  it('moves the row to its section at once', async () => {
    await mount();
    await go(openAll);
    await go(() => useEmailStore.getState().markAsRead('h-urgent', true));
    expect(app.emails.markRead).toHaveBeenLastCalledWith('h-urgent', true, 'home');
    const moved = [
      ['Important and unread', '0', []],
      ['Everything else', '1–5 of 5', ['home::news', 'work::news', 'home::h-urgent', 'work::w-old', 'home::h-old']],
    ];
    expect(sections()).toEqual(moved);
    // And stays there once main has been asked again.
    await go(() => useEmailStore.getState().refreshInboxView());
    expect(sections()).toEqual(moved);
  });

  // Breaks: ticking rows of two accounts and pressing Delete deletes those of one.
  it('reaches every account of the ticked rows', async () => {
    await mount();
    await go(openAll);
    await go(() => useEmailStore.getState().bulkRemoveEmails(['w-news', 'h-news', 'h-old'], 'archive'));
    expect(await Promise.all([app.folderOf('work', 'w-news'), app.folderOf('home', 'h-news'), app.folderOf('home', 'h-old'), app.folderOf('work', 'w-old')]))
      .toEqual(['Archive', 'Archive', 'Archive', 'INBOX']);
    expect(rows()).toEqual(['home::h-urgent', 'work::w-old']);
    expect(sections().at(-1)![1]).toBe('1–1 of 1');
  });

  // Breaks: a deleted row comes back with the next refresh while Undo is still
  // offered; or Undo brings it back into the wrong section, or not at all.
  it('can be undone, in the section it came from', async () => {
    await mount();
    await go(openAll);
    await go(() => useEmailStore.getState().deleteEmail('h-news'));
    expect(app.emails.moveToTrash).toHaveBeenLastCalledWith('h-news', 'home');
    await go(() => useEmailStore.getState().refreshInboxView());
    expect(rows()).not.toContain('home::news');
    expect(rows()).toContain('work::news');
    await go(() => useEmailStore.getState().undoDelete('h-news'));
    expect(sections().at(-1)).toEqual(['Everything else', '1–4 of 4', ['home::news', 'work::news', 'work::w-old', 'home::h-old']]);
  });

  // Breaks: a conversation of another account opens empty, or with the mail of
  // the active one that has the same thread id.
  it('opens in the reader with the mail of its own account', async () => {
    await mount();
    await go(openAll);
    await go(() => useEmailStore.getState().selectEmail('h-news'));
    expect(useEmailStore.getState().threadEmails.map((email) => email.id)).toEqual(['h-news']);
    expect(useEmailStore.getState().threadAccountId).toBe('home');
  });
});

describe.each(BOTH)('%s chosen in the sidebar', (_name, open) => {
  beforeEach(async () => {
    await openAccounts('work');
    await add('work', 'old');
    await add('work', 'new', { tags: '|INBOX|' });
    await add('work', 'answer', { threadId: 'old', tags: '|Sent|read|', folderId: 'f-sent' });
  });

  // Breaks: after "Filtered: Unread" the inbox opens on the unread mail and its
  // numbers, as if there were no other.
  it.each(TYPES)('never shows what a filter had left of it (%s)', async (type) => {
    await mount(inboxType(type));
    await go(open);
    await go(() => S().setInboxFilter({ isUnread: true }, 'Unread'));
    expect(bare()).toEqual(['new']);
    expect(await shownMeanwhile(open)).toEqual(NOTHING);
    expect(bare().sort()).toEqual(['new', 'old']);
    expect(S().activeInboxFilter).toBeNull();
    await go(() => S().setInboxFilter({ isUnread: true }, 'Unread'));
    await go(() => S().selectFolder('f-sent'));
    expect(await shownMeanwhile(open)).toEqual(NOTHING);
  });

  // Breaks: a second click empties the list and reads it all again, back at the top.
  it.each(TYPES)('a second time stays as it is, and leaves a search (%s)', async (type) => {
    await mount(inboxType(type));
    await go(open);
    const { emails } = S();
    const { reads } = app.world;
    await go(open);
    expect(app.world.reads).toBe(reads);
    expect(S().emails).toBe(emails);
    act(() => useEmailStore.setState({ searchQuery: 'offer', searchResults: [] } as never));
    await go(open);
    expect(S().searchQuery).toBe('');
    expect(bare().sort()).toEqual(['new', 'old']);
  });

  // Breaks: an email clicked while the inbox is read again opens as a single
  // message, without the rest of its conversation.
  it('opens a whole conversation from the rows it kept', async () => {
    await mount();
    await go(open);
    await go(() => S().selectFolder('f-sent'));
    let release!: () => void;
    app.world.held = new Promise((done) => { release = done; });
    await act(async () => { open(); S().selectEmail('old'); await new Promise((done) => { setTimeout(done, 10); }); });
    expect(S().threadEmails.map((email) => email.id).sort()).toEqual(['answer', 'old']);
    app.world.held = null;
    release();
    await settled();
  });
});

describe('a category over All Inboxes when its accounts change', () => {
  // Breaks: the mail of an account that was just removed comes back with an
  // answer asked for before, and stays.
  it.each([
    ['its first page', async () => {}, () => S().loadAICategoryEmails('invoice')],
    ['a refresh', () => S().loadAICategoryEmails('invoice'), () => S().loadAICategoryEmails('invoice')],
    ['another page', () => S().loadAICategoryEmails('invoice'), () => S().goToEmailPage(1)],
  ])('does not show it from an answer that comes late: %s', async (_name, before, read) => {
    await openAccounts('work', 'home');
    for (let i = 0; i < 30; i++) await add(i % 2 ? 'work' : 'home', `m${i}`, { tags: '|INBOX|read|invoice|' });
    await mount();
    await go(openAll);
    await go(before);
    const answer = await answeredLate(read);
    await go(() => useEmailStore.setState({ accounts: app.listed.filter((account) => account.id !== 'home') } as never));
    await answer();
    expect(rows()).toHaveLength(15);
    expect(rows().filter((id) => id.startsWith('home::'))).toEqual([]);
    expect(S()).toMatchObject({ emailsTotal: 15, emailsPage: 0, loadingEmails: false, loadingMoreEmails: false });
  });
});

describe('two reads of a category page, one after the other', () => {
  // Breaks: the older one ends the "loading" of the newer, and a refresh runs into it.
  it('are both waited for', async () => {
    await openAccounts('work', 'home');
    for (let i = 0; i < 30; i++) await add(i % 2 ? 'work' : 'home', `m${i}`, { tags: '|INBOX|read|invoice|' });
    await mount();
    await go(openAll);
    await go(() => S().loadAICategoryEmails('invoice'));
    const wait = () => new Promise((done) => { setTimeout(done, 20); });
    /** Start a read whose answer comes when the result is called. */
    const start = async (read: () => unknown) => {
      let release!: () => void;
      app.world.late = new Promise((done) => { release = done; });
      await act(async () => { void read(); await wait(); });
      app.world.late = null;
      return release;
    };
    const endOlder = await start(() => S().goToEmailPage(1));
    const endNewer = await start(() => useEmailStore.setState({ accounts: app.listed.filter((account) => account.id !== 'home') } as never));
    await act(async () => { endOlder(); await wait(); });
    expect(S().loadingMoreEmails).toBe(true);
    await go(endNewer);
    expect(S().loadingMoreEmails).toBe(false);
    expect(rows()).toHaveLength(15);
  });
});

describe.each(BOTH)('a conversation in %s that is unread somewhere else', (_name, open) => {
  // One message in the Inbox, read; an older one in the Archive, never opened.
  const mixed = async () => {
    await openAccounts('work');
    await add('work', 'plain');
    await add('work', 'filed', { threadId: 'mixed', tags: '|Archive|important|' });
    await add('work', 'here', { threadId: 'mixed', tags: '|INBOX|read|important|' });
  };

  // Breaks: the window calls it unread and important, main does not: it is drawn
  // in one section and counted in another, or in none.
  it('is in the section its mail in the Inbox puts it in', async () => {
    await mixed();
    await mount();
    await go(open);
    const withRows = () => sections().filter(([, , shown]) => shown!.length > 0).map(([label, counter, shown]) => [label, counter, bare(shown as string[])]);
    expect(withRows()).toEqual([['Everything else', '1–2 of 2', ['mixed', 'plain']]]);
    // Placed again by the window alone, after a change to it.
    await go(() => S().markAsRead('here', false));
    expect(withRows()).toEqual([['Important and unread', '1–1 of 1', ['mixed']], ['Everything else', '1–1 of 1', ['plain']]]);
    await go(() => S().markAsRead('here', true));
    expect(withRows()).toEqual([['Everything else', '1–2 of 2', ['mixed', 'plain']]]);
  });

  // Breaks: "Unread" lists it, or "Read" hides it, while the numbers say the opposite.
  it.each(TYPES)('is filtered by its mail in the Inbox (%s)', async (type) => {
    await mixed();
    await mount(inboxType(type));
    await go(open);
    await go(() => S().setInboxFilter({ isUnread: true }, 'Unread'));
    expect(rows()).toEqual([]);
    await go(() => S().setInboxFilter({ isUnread: false }, 'Read'));
    expect(bare()).toEqual(['mixed', 'plain']);
    expect(counted().at(-1)).toBe(2);
  });
});

describe.each(BOTH)('mail taken out of %s while it is read', (_name, open) => {
  beforeEach(async () => {
    await openAccounts('work', 'home');
    for (let i = 0; i < 6; i++) await add('work', `w${i}`);
  });
  const TAKE: Array<[string, string[], () => unknown]> = [
    ['archived', ['w3'], () => S().archiveEmail('w3')],
    ['deleted', ['w3'], () => S().deleteEmail('w3')],
    ['reported', ['w3'], () => S().moveToSpam('w3')],
    ['archived with others', ['w3', 'w2'], () => S().bulkRemoveEmails(['w3', 'w2'], 'archive')],
  ];
  const EACH = TYPES.flatMap((type) => TAKE.map(([what, ids, take]) => [what, type, ids, take] as const));

  // Breaks: a conversation the user just archived comes back with a refresh that
  // had begun before, and stays until the next one.
  it.each(EACH)('does not come back with an older answer: %s (%s)', async (_what, type, ids, take) => {
    await mount(inboxType(type));
    await go(open);
    const left = bare().filter((id) => !ids.includes(id));
    const answer = await answeredLate(() => S().refreshInboxView());
    await go(take);
    expect(bare()).toEqual(left);
    await answer();
    expect(bare()).toEqual(left);
    expect(counted().at(-1)).toBe(left.length);
  });

  // Breaks: a refresh while the server is slow brings the row back; or a row that
  // was refused stays away, or is not counted, until the next refresh.
  it.each(EACH)('stays away until main answers, and comes back when it is refused: %s (%s)', async (_what, type, ids, take) => {
    await mount(inboxType(type));
    await go(open);
    const before = bare();
    let refuse!: () => void;
    const refused = (failed: string[]) => new Promise((done) => {
      refuse = () => done({ success: false, error: 'Could not do this.', data: { processedIds: [], failedIds: failed } });
    });
    for (const call of ['archive', 'moveToTrash', 'moveToSpam'] as const) app.emails[call].mockImplementation((id: string) => refused([id]) as never);
    app.emails.bulkAction.mockImplementation((failed: string[]) => refused(failed) as never);
    act(() => { void take(); });
    await go(() => S().refreshInboxView());
    const left = before.filter((id) => !ids.includes(id));
    expect(bare()).toEqual(left);
    expect(counted().at(-1)).toBe(left.length);
    await go(() => refuse());
    expect(bare()).toEqual(before);
    expect(counted().at(-1)).toBe(before.length);
    expect(told).toHaveBeenCalledOnce();
  });

  // Breaks: the last row of the last page is archived or deleted, and the list
  // stands empty although there is a page before it.
  it.each([['archived', () => S().archiveEmail('last')], ['deleted', () => S().deleteEmail('last')]])('leaves no empty page behind (%s)', async (_what, take) => {
    await add('work', 'last', { date: at(0) });
    for (let i = 6; i < 25; i++) await add('work', `w${i}`);
    await mount(inboxType('default'));
    await go(open);
    await go(() => S().goToEmailPage(1));
    expect(bare()).toEqual(['last']);
    await go(take);
    expect(rows()).toHaveLength(25);
    expect(S()).toMatchObject({ emailsPage: 0, emailsTotal: 25 });
  });

  // Breaks: a section's number drops although the conversation, which has more
  // mail in the Inbox, is still in it.
  it('is counted by conversation, before main is asked again', async () => {
    await add('work', 'w5-later', { threadId: 'w5' });
    await mount(inboxType('priority_first', 3));
    await go(open);
    expect(counted().at(-1)).toBe(6);
    await go(() => S().archiveEmail('w5-later'));
    expect(counted().at(-1)).toBe(6);
    await go(() => S().archiveEmail('w5'));
    expect(counted().at(-1)).toBe(5);
    // The same for mail deleted on another device.
    await add('work', 'w4-later', { threadId: 'w4' });
    await go(() => S().refreshInboxView());
    let release!: () => void;
    app.world.held = new Promise((done) => { release = done; });
    const { reads } = app.world;
    act(() => S().handleRealtimeEvent({ type: 'deleted', accountId: 'work', emailId: 'w4-later', folderPath: 'INBOX' } as never));
    await vi.waitFor(() => expect(app.world.reads).toBeGreaterThan(reads), { timeout: SLOWEST / 2 });
    expect(S().emails.some((email) => email.id === 'w4-later')).toBe(false);
    expect(counted().at(-1)).toBe(5);
    app.world.held = null;
    release();
    await settled();
  });
});

describe.each(BOTH)('the reader in %s', (_name, open) => {
  // Breaks: after an action the reader jumps to mail of the same account further
  // down, over the rows of the other accounts in between.
  it.each(TYPES.flatMap((type) => [
    ['snoozed', type, true, (id: string) => S().snoozeEmails([id], 4e12)],
    ['archived', type, true, (id: string) => S().archiveEmail(id)], ['reported', type, true, (id: string) => S().moveToSpam(id)],
    // (Of an answered mail, a single delete leaves the answers open in the reader.)
    ['deleted', type, false, (id: string) => S().deleteEmail(id)],
  ] as const))('goes on to the row below on screen: %s (%s)', async (_what, type, answered, take) => {
    await openAccounts('work', 'home');
    // The answers of the user are no row of their own.
    for (let i = 0; i < 4; i++) for (const [account, id, minute] of [['home', `h${i}`, 50 - i * 2], ['work', `w${i}`, 49 - i * 2]] as const) {
      await add(account, id, { date: at(10, minute) });
      if (answered) for (const [answer, hour] of [['before', 9], ['after', 11]] as const) await add(account, `${id}-${answer}`, { threadId: id, tags: '|Sent|read|', folderId: 'f-sent', date: at(hour, minute) });
    }
    await mount(inboxType(type));
    await go(open);
    const before = bare();
    const below = before[before.indexOf('w1') + 1];
    await go(() => S().selectEmail('w1'));
    await go(() => take('w1'));
    expect(S().threadEmails.map((email) => email.threadId)).toContain(below);
    expect(S().selectedEmailId).toMatch(new RegExp(`^${below}`));
    // At the end of the list, the one above.
    await go(() => S().selectEmail('w3'));
    await go(() => take('w3'));
    expect(S().selectedEmailId).toMatch(new RegExp(`^${before.at(-2)}`));
  });

  // Breaks: archiving one message of a conversation throws the reader out of it,
  // although the rest is still in the list.
  it.each(TYPES)('stays in a conversation that is still in the list (%s)', async (type) => {
    await openAccounts('work');
    await add('work', 'other', { date: at(8) });
    for (const [id, hour] of [['c1', 9], ['c2', 10], ['c3', 11]] as const) await add('work', id, { threadId: 'c', date: at(hour) });
    await mount(inboxType(type));
    await go(open);
    await go(() => S().selectEmail('c2'));
    await go(() => S().archiveEmail('c2'));
    expect(S().selectedEmailId).toBe('c3');
    expect(S().threadEmails.map((email) => email.id).sort()).toEqual(['c1', 'c3']);
    expect(bare()).toEqual(['c', 'other']);
  });

  // Breaks: a mail read in "Important and unread" leaves the list under the
  // reader with the next refresh, and "Next" starts again at the top.
  it.each([
    ['a section opened full size', 'priority_first', () => S().openSectionFullPage('important_unread', 'Important and unread')],
    ['the unread mail', 'default', () => S().setInboxFilter({ isUnread: true }, 'Unread')],
  ] as const)('keeps its place in %s', async (_what, type, narrow) => {
    await openAccounts('work');
    for (let i = 0; i < 5; i++) await add('work', `u${i}`, { tags: '|INBOX|important|', date: at(10, 50 - i) });
    await mount(inboxType(type));
    await go(open);
    await go(narrow);
    await go(() => S().selectEmail('u2'));
    await go(() => S().markAsRead('u2', true));
    await add('work', 'later', { tags: '|INBOX|important|', date: at(9) });
    await happens({ type: 'new', accountId: 'work', emailId: 'later' }, () => expect(S().emails.map((email) => email.id)).toContain('later'));
    expect(S().emails.map((email) => email.id)).toEqual(['u0', 'u1', 'u2', 'u3', 'u4', 'later']);
    expect(S().emailsTotal).toBe(6);
    await press('ArrowRight');
    expect(S().selectedEmailId).toBe('u3');
    // Left behind, it is still what Newer goes back to, and what "4 of 6" counts.
    await go(() => S().refreshInboxView());
    expect(S().emails.map((email) => email.id)).toEqual(['u0', 'u1', 'u2', 'u3', 'u4', 'later']);
    expect(S().emailsTotal).toBe(6);
    // Beside a list on screen as well, until another mail is picked there.
    act(() => S().setViewMode('vertical'));
    await go(() => S().refreshInboxView());
    expect(S().emails.map((email) => email.id)).toEqual(['u0', 'u1', 'u2', 'u3', 'u4', 'later']);
    await go(() => S().selectEmail('u0'));
    // The list is read once the clicks have stopped for a moment.
    await vi.waitFor(() => expect(S().emails.map((email) => email.id)).toEqual(['u0', 'u1', 'u3', 'u4', 'later']), { timeout: SLOWEST / 2 });
    expect(S().emailsTotal).toBe(5);
  });

  // Breaks: the list the reader comes back to still shows, as unread, the mail
  // that was read, and not the mail that moved up behind it.
  it.each(['no-split', 'vertical'] as const)('gives the list back without what was read, and with the mail behind it (%s)', async (viewMode) => {
    await openAccounts('work');
    for (let i = 0; i < 40; i++) await add('work', `u${i}`, { tags: '|INBOX|important|', date: at(10, 50) - i });
    await mount({ ...inboxType('priority_first'), viewMode });
    await go(open);
    await go(() => S().selectEmail('u0'));
    for (let i = 0; i < 3; i++) {
      await go(() => S().markAsRead(S().selectedEmailId!, true));
      await go(() => S().refreshInboxView());
      await press('ArrowRight');
    }
    expect(S().selectedEmailId).toBe('u3');
    expect(S().sectionData['section-1'].emails.slice(0, 5).map((email) => email.id)).toEqual(['u0', 'u1', 'u2', 'u3', 'u4']);
    await go(() => S().selectEmail(null as never));
    expect(S().sectionData['section-1'].emails.map((email) => email.id)).toEqual(Array.from({ length: 25 }, (_, i) => `u${i + 3}`));
    expect(sections()[0].slice(0, 2)).toEqual(['Important and unread', '1–25 of 37']);
  });
});

describe.each(BOTH)('reading beside the list in %s, with the keys and the pointer', (_name, open) => {
  /** Unread first: `unread` new mails u0, u1, … and below them `read` read ones, old0, old1, … */
  const beside = async (unread: number, read: number) => {
    await openAccounts('work');
    for (let i = 0; i < unread; i++) await add('work', `u${i}`, { tags: '|INBOX|', date: at(12) - i });
    for (let i = 0; i < read; i++) await add('work', `old${i}`, { date: at(6) - i });
    await mount({ ...inboxType('unread_first', 5), viewMode: 'vertical' });
    await go(open);
  };
  const shown = () => sections().map(([name, , ids]) => [name, bare(ids as string[])]);
  /** What the open reader does to its mail. */
  const read = async () => { await go(() => S().markAsRead(S().selectedEmailId!, true)); };
  const click = async (id: string) => {
    await go(() => fire(document.querySelector(`[data-thread-id$="${id}"]`), 'click'));
    await read();
  };
  const step = async (key: 'ArrowLeft' | 'ArrowRight') => { await press(key); if (S().selectedEmailId) await read(); return S().selectedEmailId; };

  // THE regression (review of LT-001): at the end of a section Older went back to a mail already read, round
  // and round, and the sections below were never reached.
  it('goes through each mail once, into the next section, and back the same way', async () => {
    await beside(8, 3);
    await click('u0');
    const seen = [S().selectedEmailId];
    for (let i = 0; i < 9; i++) {
      seen.push(await step('ArrowRight'));
      if (i % 3 === 0) await go(() => S().refreshInboxView()); // The list is read again now and then.
    }
    expect(seen).toEqual(['u0', 'u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'old0', 'old1']);
    // Each still stands where it was read, and no one twice.
    expect(shown()).toEqual([['Unread', ['u0', 'u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7']], ['Everything else', ['old0', 'old1', 'old2']]]);
    const back = [];
    for (let i = 0; i < 9; i++) back.push(await step('ArrowLeft'));
    expect(back).toEqual(seen.slice(0, 9).reverse());
  });

  // THE regression: the row of a read mail jumped away from under the pointer into the section it had been unread in.
  it('leaves a mail that is clicked where it stands', async () => {
    await beside(6, 3);
    await click('u0');
    await step('ArrowRight');
    await click('old1');
    const before = shown();
    expect(before[1][1]).toContain('old1');
    expect((before[1][1] as string[]).slice(0, 2)).toEqual(['u0', 'u1']);
    await click('u0');
    expect(shown()).toEqual(before);
    expect(S().selectedEmailId).toBe('u0');
  });

  // THE regression: Newer into the section above put that section's last page in place of its first: the newest
  // mail was gone from the list, new mail was not shown, and Refresh did not bring either back.
  it('keeps the newest mail in the list when Newer goes into the section above', async () => {
    await beside(12, 3);
    await click('old0');
    expect(await step('ArrowLeft')).toBe('u11');
    expect(shown()[0][1]).toEqual(Array.from({ length: 12 }, (_, i) => `u${i}`));
    await add('work', 'news', { tags: '|INBOX|', date: at(13) });
    await go(() => S().refreshInboxView());
    expect((shown()[0][1] as string[])[0]).toBe('news');
    expect(S().selectedEmailId).toBe('u11');
  });
});

describe.each(BOTH)('new mail in %s', (_name, open) => {
  // Breaks: an archive reads its own section again and drops the refresh that was
  // bringing new mail into another one: it is missing until the next event.
  it('is shown although an action reads a section meanwhile', async () => {
    await openAccounts('work');
    for (let i = 0; i < 6; i++) await add('work', `w${i}`);
    await mount();
    await go(open);
    await add('work', 'urgent', { tags: '|INBOX|important|' });
    const answer = await answeredLate(() => S().refreshInboxView());
    await go(() => S().goToSectionPage('section-3', 0));
    await answer();
    expect(bare()).toContain('urgent');
    expect(counted()).toEqual([1, 6]);
  });
});

describe('All Inboxes while an account is added', () => {
  const adding = { host: 'imap.example.test', port: 993, secure: true, username: 'club@example.test', password: 'x' };
  // Breaks: "No messages" over a full inbox until the new account has finished
  // its first sync, or for good when it could not be added.
  it.each([['priority_first', true], ['default', true], ['priority_first', false], ['default', false]] as const)('keeps its rows (%s, connects: %s)', async (type, connects) => {
    await openAccounts('work', 'home');
    await add('home', 'h');
    await add('work', 'w');
    await mount(inboxType(type));
    await go(openAll);
    const before = [rows(), counted()];
    let done!: () => void;
    const connecting = new Promise<void>((resolve) => { done = resolve; });
    useEmailStore.setState({ connect: async () => { await connecting; if (!connects) throw new Error('refused'); } } as never);
    let added!: Promise<unknown>;
    await go(() => { added = S().addAccount(adding as never, { alreadyVerified: true }).catch((error: Error) => error.message); });
    expect(S().activeAccountId).not.toBe('work');
    expect([rows(), counted()]).toEqual(before);
    done();
    await go(() => added);
    expect(await added).toBe(connects ? undefined : 'refused');
    expect([rows(), counted()]).toEqual(before);
  });
});

describe('a row of All Inboxes keeps its account', () => {
  beforeEach(async () => {
    await openAccounts('work', 'home');
    await add('home', 'h');
    await add('work', 'w', { tags: '|INBOX|' });
  });

  // Breaks: a star set just before leaving All Inboxes is sent to the account
  // that is open by the time the request goes out.
  it('in a request that goes out after the user left', async () => {
    await mount();
    await go(openAll);
    await go(() => { void S().markAsStarred('h', true); openInbox(); });
    expect(app.emails.markStarred.mock.calls.map((call) => call.slice(0, 3))).toEqual([['h', true, 'home']]);
  });

  // Breaks: a row read on the phone loses its account: it is drawn a second time,
  // without its colour, and the next action goes to the active account.
  it('when it is read again after a change on another device', async () => {
    await mount();
    await go(openAll);
    await mail.work.storage.updateEmail('w', { tags: '|INBOX|read|' });
    let release!: () => void;
    app.world.held = new Promise((done) => { release = done; });
    const { reads } = app.world;
    act(() => S().handleRealtimeEvent({ type: 'flagsChanged', accountId: 'work', emailId: 'w', folderPath: 'INBOX' } as never));
    await vi.waitFor(() => expect(app.world.reads).toBeGreaterThan(reads), { timeout: SLOWEST / 2 });
    expect(S().emails.find((email) => email.id === 'w')).toMatchObject({ accountId: 'work', tags: '|INBOX|read|' });
    expect(rows().sort()).toEqual(['home::h', 'work::w']);
    app.world.held = null;
    release();
    await settled();
  });
});

describe('the folder that opens by itself', () => {
  // Breaks: the app starts in a folder of the user's that is called "Inbox", and
  // the mail that arrives seems to be missing.
  it('is the account\'s Inbox, not another folder with that name', async () => {
    await openAccounts('work');
    await add('work', 'w');
    await mount({ ...inboxType('priority_first'), folders: [] });
    window.electronAPI.folders.list = (async () => ({ success: true, data: [{ id: 'f-old', path: 'Clients/Inbox', name: 'Inbox' }, ...INBOX_WINDOW_FOLDERS] })) as never;
    await go(() => S().loadFolders());
    expect(S().selectedFolderId).toBe('f-inbox');
    expect(rows()).toEqual(['w']);
  });
});
