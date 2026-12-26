import type { EmailRecord } from '@sarvinbox/core';
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { reopenAllInboxes } from '../../../../src/store/inbox-loader';
import {
  inboxListSection, inboxProblemInView, inboxProblemPatch, inboxRequestOf, inboxScopeOf, isInboxView, isRepeatedSection,
  missingAccountsNote, sectionDataInScope, sectionPreviewSize, sectionsForView, sectionStampOf, showsInboxSections,
} from '../../../../src/store/inbox-scope';
import { createEmailsSlice } from '../../../../src/store/slices/emails-slice';

/**
 * How Inbox and All Inboxes are read into the store: pages, totals, answers
 * that come late, reads that fail, rows waiting for Undo. The two views share
 * this code; what they show on screen is in all-inboxes-view.test.tsx.
 *
 * What breaks if this file goes red: a page that repeats or loses mail, a list
 * that turns empty because a read failed, or an old answer written over the
 * inbox the user went to meanwhile.
 */

type Row = EmailRecord;
const row = (id: string, over: Partial<Row> = {}): Row => ({
  id, threadId: `t-${id}`, tags: '|INBOX|read|', date: 1_000_000 - Number(id.replace(/\D/g, '') || 0), fromAddress: 'ann@example.test', ...over,
}) as Row;
const many = (count: number, over: Partial<Row> = {}) => Array.from({ length: count }, (_, i) => row(`e${i}`, over));
const ids = (rows: Row[]) => rows.map((email) => email.id);

interface Main {
  rows: Record<string, Row[]>;
  /** Answers in order of asking when set: one deferred per read. */
  waiting: Array<() => void> | null;
  fail: 'answer' | 'throw' | 'count' | null;
  reads: Array<{ filter: string; limit: number; offset: number; counted: boolean }>;
}
let main: Main;
const backfillChunk = vi.fn(async (_path: string): Promise<{ success: boolean; data?: { inserted: number } }> => ({ success: true, data: { inserted: 0 } }));

function open(view: Record<string, unknown> = {}) {
  const page = async (filter: string, limit: number, offset: number) => {
    main.reads.push({ filter, limit, offset, counted: false });
    const answer = main.rows[filter]?.slice(offset, offset + limit) ?? [];
    const { fail } = main;
    if (main.waiting) await new Promise<void>((done) => { main.waiting!.push(done); });
    if (fail === 'throw') throw new Error('sentinel@example.test');
    return fail === 'answer' ? { success: false } : { success: true, data: answer };
  };
  const counts = async (filters: string[]) => {
    main.reads.at(-1)!.counted = true;
    return main.fail === 'count' ? { success: false } : { success: true, data: Object.fromEntries(filters.map((filter) => [filter, main.rows[filter]?.length ?? 0])) };
  };
  vi.stubGlobal('window', { electronAPI: {
    emails: { listBySection: page, sectionCounts: counts },
    accounts: {
      unifiedSection: ({ filter, limit, offset }: { filter: string; limit: number; offset: number }) => page(filter, limit, offset),
      unifiedSectionCounts: ({ filters }: { filters: string[] }) => counts(filters),
    },
    imap: { backfillChunk },
  } });
  const store = createStore<any>((set, get, api) => ({
    ...createEmailsSlice(set, get, api),
    activeAccountId: 'work', accounts: [{ id: 'work', email: 'work@example.test' }, { id: 'home', email: 'home@example.test' }],
    folders: [{ id: 'inbox', path: 'INBOX', totalCount: 60, serverMessageCount: 60 }, { id: 'sent', path: 'Sent' }],
    selectedFolderId: 'inbox', selectedVirtualFolder: null, viewingSnoozed: false, viewingAICategory: null, viewingSection: null, viewingSectionPageSize: 50,
    searchQuery: '', searchResults: [], activeInboxFilter: null, pendingDeletes: [], inboxType: 'default', inboxSections: [],
    loadFolders: vi.fn(async () => {}), search: vi.fn(async () => {}), loadAICategoryEmails: vi.fn(async () => {}),
    ...view,
  }));
  return { get: store.getState, set: store.setState };
}
const SECTIONS = { inboxType: 'important_first', inboxSections: [{ id: 's1', filter: 'important', maxItems: 10 }, { id: 's2', filter: 'everything_else', maxItems: 0 }] };
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

beforeEach(() => {
  main = { rows: {}, waiting: null, fail: null, reads: [] };
  backfillChunk.mockClear();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the inbox as one list, page by page', () => {
  // Breaks: turning pages repeats or loses mail, or counts the whole mailbox
  // again on every click (a second of nothing on a large one).
  it('replaces the page, and asks for the count only where it can have changed', async () => {
    main.rows.all = many(60);
    const { get } = open();
    await get().goToEmailPage(0);
    await get().goToEmailPage(1);
    await get().goToEmailPage(2);
    expect(main.reads.map(({ offset, counted }) => [offset, counted])).toEqual([[0, true], [25, false], [50, false]]);
    expect(get()).toMatchObject({ emailsPage: 2, emailsTotal: 60, emailsOffset: 60, hasMoreEmails: false, loadingMoreEmails: false });
    expect(ids(get().emails)).toEqual(ids(main.rows.all.slice(50)));
    await get().refreshInboxView();
    expect(main.reads.at(-1)).toMatchObject({ offset: 50, counted: true });
    await get().goToEmailPage(-1);
    expect(get().emailsPage).toBe(2);
  });

  // Breaks: the last conversation of the last page is archived and the reader is
  // left on an empty page 3 of 2.
  it('goes to the page before when the one on screen has emptied', async () => {
    main.rows.all = many(51);
    const { get } = open();
    await get().goToEmailPage(0);
    await get().goToEmailPage(2);
    main.rows.all = many(50);
    await get().refreshInboxView();
    expect(get()).toMatchObject({ emailsPage: 1, emailsTotal: 50, hasMoreEmails: false });
    expect(ids(get().emails)).toEqual(ids(main.rows.all.slice(25)));
    main.rows.all = [];
    await get().refreshInboxView();
    expect(get()).toMatchObject({ emails: [], emailsTotal: 0, hasMoreEmails: false });
  });

  // Breaks: "Older" is dead although there is more, because the count failed.
  it('knows from a full page that there is more when the count failed', async () => {
    main.rows.all = many(30);
    main.fail = 'count';
    const { get } = open();
    await get().goToEmailPage(0);
    expect(get()).toMatchObject({ emailsTotal: 0, hasMoreEmails: true });
    await get().goToEmailPage(1);
    expect(get()).toMatchObject({ emailsPage: 1, hasMoreEmails: false });
  });

  // Breaks: a read that fails empties the list, or leaves it loading for good;
  // or the log carries what the failure said, which can quote mail.
  it.each(['answer', 'throw'] as const)('keeps the page on screen when the next one cannot be read (%s)', async (fail) => {
    const logs = captureLogs({ setLogSink, getLogLevel, setLogLevel });
    try {
      main.rows.all = many(60);
      const { get } = open();
      await get().goToEmailPage(0);
      main.fail = fail;
      await get().goToEmailPage(1);
      expect(get()).toMatchObject({ emailsPage: 0, loadingMoreEmails: false, loadingEmails: false });
      expect(get().emails).toHaveLength(25);
      expect(inboxProblemInView(get())).toBe('Could not load your mail.');
      main.fail = null;
      await get().goToEmailPage(1);
      expect(get().emailsPage).toBe(1);
      expect(inboxProblemInView(get())).toBeNull();
      expect(logs.containing('sentinel')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  // Breaks: an answer that comes late (another page, filter or view asked for
  // meanwhile) replaces what the user went to.
  it('writes only the newest answer, for the view it was asked for', async () => {
    main.rows.all = many(60);
    const { get, set } = open();
    main.waiting = [];
    const turning = get().goToEmailPage(1);
    await get().goToEmailPage(2); // Pressed again while the page is turned: once is enough.
    const opening = get().loadEmails('inbox'); // Inbox clicked in the sidebar meanwhile.
    await settle();
    expect(main.reads.map((read) => read.offset)).toEqual([25, 0]);
    main.waiting[1]();
    await opening;
    main.waiting[0]();
    await turning;
    expect(get()).toMatchObject({ emailsPage: 0, loadingMoreEmails: false });
    expect(get().emails[0].id).toBe('e0');
    const shown = get().emails;
    const third = get().goToEmailPage(0);
    await settle();
    set({ activeInboxFilter: { isUnread: true } });
    main.waiting[2]();
    await third;
    expect(get().emails).toBe(shown);
  });

  // Breaks: mail that arrives while a page is being turned is not shown until
  // the next event.
  it('reads again after a page turn that a change arrived in', async () => {
    main.rows.all = many(30);
    const { get } = open();
    main.waiting = [];
    const turning = get().goToEmailPage(0);
    await settle();
    await get().refreshInboxView();
    expect(main.reads).toHaveLength(1);
    main.rows.all = [row('new', { date: 2_000_000 }), ...many(30)];
    const { waiting } = main;
    main.waiting = null;
    waiting[0]();
    await turning;
    await settle();
    expect(main.reads).toHaveLength(2);
    expect(get().emails[0].id).toBe('new');
    expect(get().emailsTotal).toBe(31);
  });
});

describe('rows whose Undo is still on offer', () => {
  // Breaks: a mail deleted a second ago comes back with the next sync, or is
  // still counted; a conversation that keeps another message disappears.
  it('stay away from every read, and out of the totals', async () => {
    main.rows.all = [row('e1'), row('e2'), row('e3'), row('e3b', { threadId: 't-e3' })];
    main.rows.important = [row('e1')];
    main.rows.everything_else = [row('e2'), row('e3'), row('e3b', { threadId: 't-e3' })];
    const { get, set } = open({ pendingDeletes: [{ emailId: 'e1' }, { emailId: 'e3b' }] });
    await get().goToEmailPage(0);
    expect(ids(get().emails)).toEqual(['e2', 'e3']);
    expect(get().emailsTotal).toBe(3); // Counted: 4 rows of main, less the one conversation that is gone.
    set(SECTIONS);
    await get().loadAllSections();
    expect(ids(get().sectionData.s1.emails)).toEqual([]);
    expect(get().sectionData.s1.total).toBe(0);
    expect(ids(get().sectionData.s2.emails)).toEqual(['e2', 'e3']);
  });
});

describe('older mail that only the server has', () => {
  const atItsEnd = { folders: [{ id: 'inbox', path: 'INBOX', totalCount: 10, serverMessageCount: 90 }] };
  beforeEach(() => { main.rows.all = many(10); });

  // Breaks: the inbox ends after the mail of the last months, although the
  // server has years of it.
  it('is asked for at the end of the list, and shown when it is there', async () => {
    const { get } = open(atItsEnd);
    backfillChunk.mockImplementationOnce(async () => { main.rows.all = many(20); return { success: true, data: { inserted: 10 } }; });
    await get().goToEmailPage(0);
    await vi.waitFor(() => expect(get().emails).toHaveLength(20));
    expect(backfillChunk).toHaveBeenCalledExactlyOnceWith('INBOX');
    expect(get().loadFolders).toHaveBeenCalledOnce();
  });

  // Breaks: every page turn, filter or section asks the server for old mail; or
  // a refusal is thrown at the user.
  it.each([
    ['there is more here', { rows: 40 }], ['a filter is on', { activeInboxFilter: { isUnread: true } }],
    ['the server has no more', { folders: [{ id: 'inbox', path: 'INBOX', totalCount: 10, serverMessageCount: 10 }] }],
    ['a section is open', { viewingSection: 'important' }],
    ['all inboxes are open', { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' }],
  ])('is not asked for when %s', async (_when, { rows, ...view }: Record<string, any>) => {
    main.rows = { all: many(rows ?? 10), important: many(10) };
    const { get } = open({ ...atItsEnd, ...view });
    await get().goToEmailPage(0);
    await settle();
    expect(backfillChunk).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing came', async () => ({ success: true, data: { inserted: 0 } })], ['main refused', async () => ({ success: false })],
    ['the call failed', async () => { throw new Error('offline'); }],
  ])('changes nothing when %s', async (_when, answer) => {
    backfillChunk.mockImplementationOnce(answer);
    const { get } = open(atItsEnd);
    await get().goToEmailPage(0);
    await settle();
    expect(get().loadFolders).not.toHaveBeenCalled();
    expect(get().emails).toHaveLength(10);
  });
});

describe('the sections', () => {
  beforeEach(() => { main.rows = { important: many(30), everything_else: many(70, { tags: '|INBOX|' }) }; });

  // Breaks: "Show up to 10" shows 25, or a page of a section starts where the
  // last one did not end.
  it('hold as many conversations as the user set, page by page', async () => {
    const { get } = open(SECTIONS);
    await get().loadAllSections();
    expect(main.reads.map(({ filter, limit, offset }) => [filter, limit, offset])).toEqual([['important', 10, 0], ['everything_else', 25, 0]]);
    expect(get().sectionData.s1).toMatchObject({ total: 30, page: 0, offset: 10, hasMore: true, loading: false });
    await get().goToSectionPage('s1', 2);
    expect(main.reads.at(-1)).toMatchObject({ filter: 'important', limit: 10, offset: 20 });
    expect(get().sectionData.s1).toMatchObject({ page: 2, hasMore: false });
    // A sync keeps the page the reader is on.
    await get().loadAllSections();
    expect(get().sectionData.s1).toMatchObject({ page: 2 });
    expect(get().sectionLoading.size).toBe(0);
  });

  // Breaks: "Show more" shows the same mail again, never ends, or two clicks add
  // two pages.
  it('grow by "Show more", without repeating a row', async () => {
    const { get } = open(SECTIONS);
    await get().loadAllSections();
    await Promise.all([get().loadMoreSectionEmails('s2'), get().loadMoreSectionEmails('s2')]);
    expect(main.reads.slice(2)).toEqual([{ filter: 'everything_else', limit: 25, offset: 25, counted: false }]);
    expect(get().sectionData.s2.emails).toHaveLength(50);
    expect(get().sectionData.s2.hasMore).toBe(true);
    await get().loadMoreSectionEmails('s2');
    expect(get().sectionData.s2).toMatchObject({ hasMore: false });
    expect(new Set(ids(get().sectionData.s2.emails)).size).toBe(70);
    await get().loadMoreSectionEmails('unknown');
    main.fail = 'throw';
    await get().loadMoreSectionEmails('s2');
    expect(get().sectionData.s2.emails).toHaveLength(70);
    expect(get().sectionLoading.size).toBe(0);
  });

  // Breaks: a section that cannot be read says "No important emails", or takes
  // the rows that were there away.
  it('say when they could not be read, and keep what they had', async () => {
    const { get } = open(SECTIONS);
    main.fail = 'answer';
    await get().loadAllSections();
    expect(get().sectionData.s1).toMatchObject({ emails: [], failed: true, loading: false });
    expect(inboxProblemInView(get())).toBe('Could not load your mail.');
    main.fail = null;
    await get().loadAllSections();
    expect(get().sectionData.s1.failed).toBeUndefined();
    expect(inboxProblemInView(get())).toBeNull();
    main.fail = 'answer';
    await get().goToSectionPage('s1', 1);
    expect(get().sectionData.s1).toMatchObject({ page: 0, total: 30 });
    expect(inboxProblemInView(get())).toBe('Could not load your mail.');
    await get().loadAllSections();
    expect(get().sectionData.s1.emails).toHaveLength(10);
  });

  // Breaks: a section counted as failed says "0", so its pager is dead.
  it('count at least what they show when the count failed', async () => {
    const { get } = open(SECTIONS);
    main.fail = 'count';
    await get().loadAllSections();
    expect(get().sectionData.s1).toMatchObject({ total: 10 });
  });

  // Breaks: a user who set two sections to the same thing sees that mail twice.
  it('show a repeated section empty, and read it once', async () => {
    const twice = { inboxType: 'priority_first', inboxSections: [...SECTIONS.inboxSections, { id: 's3', filter: 'important', maxItems: 10 }] };
    const { get } = open(twice);
    await get().loadAllSections();
    expect(main.reads).toHaveLength(2);
    expect(get().sectionData.s3).toMatchObject({ emails: [], total: 0 });
    await get().goToSectionPage('s3', 0);
    await get().goToSectionPage('unknown', 0);
    await get().goToSectionPage('s1', -1);
    expect(main.reads).toHaveLength(2);
  });

  // Breaks: an answer for the sections of one inbox type, or from before a newer
  // read, is shown in the place of another.
  it('take only the newest answer, for the inbox that is open', async () => {
    const { get, set } = open(SECTIONS);
    main.waiting = [];
    const old = get().loadAllSections();
    await settle();
    set({ inboxSections: [{ id: 's1', filter: 'unread', maxItems: 10 }] });
    main.waiting.forEach((done) => done());
    await old;
    expect(get().sectionData).toEqual({});
    main.waiting = [];
    set(SECTIONS);
    const paging = get().goToSectionPage('s1', 1);
    const again = get().goToSectionPage('s1', 2);
    await settle();
    main.waiting[1]();
    await again;
    main.waiting[0]();
    await paging;
    expect(get().sectionData.s1.page).toBe(2);
    expect(get().sectionLoading.size).toBe(0);
  });

  // Breaks: a folder, or a category open over the inbox, is loaded with the
  // inbox's sections.
  it('are read for an inbox only', async () => {
    const { get, set } = open({ ...SECTIONS, selectedFolderId: 'sent' });
    await get().loadAllSections();
    set({ selectedFolderId: 'inbox', viewingAICategory: 'invoice' });
    await get().refreshInboxView();
    set({ viewingAICategory: null, inboxType: 'default' });
    await get().loadAllSections();
    expect(main.reads).toHaveLength(0);
  });
});

describe('the accounts of All Inboxes change', () => {
  const all = { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', accounts: [{ id: 'work' }, { id: 'home', includeInUnified: false }] };
  const work = row('w', { accountId: 'work' });
  const home = row('h', { accountId: 'home' });

  // Breaks: a removed account's mail stays on screen, in the results of a search
  // or a category, or open in the reader, where the next key would act on it.
  it('drops what is not listed any more, and reads the open list again', async () => {
    main.rows.all = [work];
    const opened = { selectedEmailId: 'h', threadAccountId: 'home', viewAccountId: 'home', threadEmails: [home], emails: [work, home] };
    const { get, set } = open({ ...all, ...opened });
    await reopenAllInboxes(get, set);
    expect(get()).toMatchObject({ selectedEmailId: null, threadEmails: [], threadAccountId: null, viewAccountId: null });
    expect(ids(get().emails)).toEqual(['w']);

    set({ ...opened, viewingAICategory: 'invoice' });
    await reopenAllInboxes(get, set);
    expect(ids(get().emails)).toEqual(['w']);
    expect(get().loadAICategoryEmails).toHaveBeenCalledExactlyOnceWith('invoice');
    expect(get().search).not.toHaveBeenCalled();

    set({ searchQuery: 'offer', searchResults: [home, work], viewingAICategory: null });
    await reopenAllInboxes(get, set);
    expect(ids(get().searchResults)).toEqual(['w']);
    expect(get().search).toHaveBeenLastCalledWith('offer', undefined);
    set({ viewingAICategory: 'invoice' });
    await reopenAllInboxes(get, set);
    expect(get().search).toHaveBeenLastCalledWith('offer', { aiCategory: 'invoice' });
  });

  // Breaks: adding an account closes the email the user is reading.
  it('leaves an open email of an account that is still listed', async () => {
    const { get, set } = open({ ...all, selectedEmailId: 'w', threadAccountId: null, viewAccountId: 'work', threadEmails: [work] });
    await reopenAllInboxes(get, set);
    expect(get()).toMatchObject({ selectedEmailId: 'w', threadEmails: [work] });
  });
});

describe('which inbox is open', () => {
  const inbox = { folders: [{ id: 'inbox', path: 'INBOX' }, { id: 'sent', path: 'Sent' }], selectedFolderId: 'inbox', activeAccountId: 'work' } as never as Record<string, unknown>;
  const all = { selectedVirtualFolder: 'virtual-unified', accounts: [{ id: 'b' }, { id: 'a' }, { id: 'c', includeInUnified: false }] } as never as Record<string, unknown>;
  const typed = (view: Record<string, unknown>) => view as Parameters<typeof inboxScopeOf>[0];

  // Breaks: rows of one scope are taken for another's: the key is what every
  // cache and every late answer is checked against.
  it('has a key of its own for every account, set of accounts and view', () => {
    const keys = [inbox, { ...inbox, activeAccountId: 'home' }, all, { ...all, accounts: [{ id: 'a' }] }, { selectedVirtualFolder: 'virtual-all', activeAccountId: 'work' }, { selectedVirtualFolder: 'virtual-all' }]
      .map((view) => inboxScopeOf(typed(view))!.key);
    expect(new Set(keys).size).toBe(6);
    // The order of the accounts is no other set.
    expect(inboxScopeOf(typed({ ...all, accounts: [{ id: 'a' }, { id: 'b' }] }))!.key).toBe(inboxScopeOf(typed(all))!.key);
    for (const view of [{}, { ...inbox, selectedFolderId: 'sent' }, { ...inbox, viewingSnoozed: true }, { selectedVirtualFolder: 'virtual-starred' }, { selectedFolderId: 'inbox' }]) {
      expect(inboxScopeOf(typed(view))).toBeNull();
      expect(isInboxView(typed(view))).toBe(false);
      expect(sectionStampOf(typed(view))).toBeNull();
      expect(inboxRequestOf(typed(view))).toBeNull();
      expect(inboxListSection(typed({ ...view, viewingSection: 'important' }))).toBeNull();
      // A list that is no inbox says that it could not be read, too, the Snoozed view in its own words.
      expect(inboxProblemPatch(typed(view) as never, [null])).toEqual({
        inboxProblem: { scope: expect.any(String), message: 'viewingSnoozed' in view ? 'Could not load your snoozed emails.' : 'Could not load your mail.' },
      });
    }
  });

  // Breaks: section ids are used again by every inbox type, so the rows of
  // "Important" are shown under "Unread" after the type is changed.
  it('keeps section rows for the inbox and the sections they were read for', () => {
    const sections = { ...SECTIONS, sectionData: { s1: { emails: [] } } };
    const mine = { ...inbox, ...sections };
    const stamp = sectionStampOf(typed(mine));
    expect(sectionDataInScope(typed({ ...mine, sectionScope: stamp }))).toBe(sections.sectionData);
    expect(sectionDataInScope(typed({ ...mine, sectionScope: null }))).toBe(sections.sectionData);
    expect(sectionDataInScope(typed({ ...inbox, sectionScope: null }))).toEqual({});
    expect(sectionDataInScope(typed({ ...mine, sectionScope: stamp, activeAccountId: 'home' }))).toEqual({});
    expect(sectionDataInScope(typed({ ...mine, sectionScope: stamp, inboxSections: [{ id: 's1', filter: 'unread' }] }))).toEqual({});
    // Another folder keeps them for the way back; another inbox drops them.
    expect(sectionsForView(typed({ ...mine, sectionScope: stamp }), typed({ selectedFolderId: 'sent' }))).toEqual({});
    expect(sectionsForView(typed({ ...mine, sectionScope: stamp }), typed({ ...all, selectedFolderId: null }))).toEqual({ sectionData: {}, sectionScope: null });
  });

  // Breaks: a hidden section ("None") takes mail out of the others, or an inbox
  // whose every section is hidden shows nothing at all.
  it('leaves out sections that are set to none', () => {
    const none = { ...inbox, inboxType: 'priority_first', inboxSections: [{ id: 's1', filter: 'none' }] };
    expect(showsInboxSections(typed(none))).toBe(false);
    expect(inboxListSection(typed(none))).toBe('all');
    expect(inboxListSection(typed({ ...none, viewingAICategory: 'invoice' }))).toBeNull();
    expect(showsInboxSections(typed({ ...inbox, ...SECTIONS }))).toBe(true);
    expect(showsInboxSections(typed({ ...inbox, ...SECTIONS, searchQuery: 'x' }))).toBe(false);
    expect(inboxRequestOf(typed({ ...inbox, ...SECTIONS }))!.viewFilter).toEqual({ sections: ['important', 'everything_else'] });
    expect(isRepeatedSection(typed({ ...inbox, ...SECTIONS }), SECTIONS.inboxSections[0] as never)).toBe(false);
    expect([undefined, { maxItems: 0 }, { maxItems: 5 }].map(sectionPreviewSize)).toEqual([25, 25, 5]);
  });

  // Breaks: the user is not told which mailbox is missing, or an old problem
  // stays over an inbox that was read well.
  it('says which accounts are missing, for that inbox alone', () => {
    const accounts = [{ id: 'work', email: 'work@example.test' }] as never;
    expect(missingAccountsNote(accounts, ['work'], 'load')).toBe('Could not load work@example.test. Mail from there is missing here.');
    expect(missingAccountsNote(accounts, ['gone'], 'search')).toBe('Could not search an account. Mail from there is missing here.');
    expect(missingAccountsNote(accounts, [], 'load')).toBeNull();
    expect(missingAccountsNote(accounts, undefined, 'load')).toBeNull();
    const state = { ...inbox, accounts } as never;
    const said = inboxProblemPatch(state, [{ failedAccountIds: ['work'] }, { failedAccountIds: ['work'] }]);
    expect(said.inboxProblem!.message).toBe('Could not load work@example.test. Mail from there is missing here.');
    const told = { ...inbox, accounts, ...said } as never as Parameters<typeof inboxProblemPatch>[0];
    expect(inboxProblemPatch(told, [{ failedAccountIds: ['work'] }])).toEqual({});
    expect(inboxProblemPatch(told, [{ failedAccountIds: [] }])).toEqual({ inboxProblem: null });
    expect(inboxProblemInView(told)).toContain('work@example.test');
    expect(inboxProblemInView({ ...told, activeAccountId: 'home' })).toBeNull();
    expect(inboxProblemInView({ ...told, searchQuery: 'x' })).toBeNull();
  });
});
