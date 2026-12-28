// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useEmailStore } from '../../../../src/store/email-store';
import { needsReaderPage, readerPlace, readerWalk, rowBeside, turnReaderPage, wasOpenedFromList } from '../../../../src/store/reader-place';
import type { EmailStore } from '../../../../src/store/types';
import { buildThreads } from '../../../../src/utils/thread-utils';
import { setQuietElectronAPI } from '../../../helpers/mail-window';

/**
 * "3 of 120" in the reader, and what its Newer and Older buttons (and the arrow
 * keys) open at the end of the loaded page.
 *
 * What breaks if this file goes red: the reader names another place than the
 * list does, or walking through a folder ends at a page of it.
 */
let clock = 2_000_000_000;
/** A message; later calls are older, so rows stand in the order they are written. */
const row = (id: string, threadId = `t-${id}`, tags = '|INBOX|read|') => ({
  id, threadId, tags, messageId: `<${id}@example.test>`, date: --clock, subject: threadId, fromAddress: 'ann@example.test', fromName: 'Ann',
}) as unknown as EmailRecord;
const rows = (from: number, count: number, tags?: string) => Array.from({ length: count }, (_, i) => row(`m${from + i}`, undefined, tags));
/** Mail of the first section below, "Important and unread". */
const important = (from: number, count: number) => rows(from, count, '|INBOX|important|');
const FOLDERS = [{ id: 'f-inbox', path: 'INBOX', name: 'Inbox' }, { id: 'f-sent', path: 'Sent', name: 'Sent', specialUse: '\\Sent' }, { id: 'f-own', path: 'Clients', name: 'Clients' }];

const initial = useEmailStore.getState();
const open = (id: string | null, view: Partial<EmailStore> | Record<string, unknown>) => {
  useEmailStore.setState({ ...initial, folders: FOLDERS as never, inboxType: 'default', selectedEmailId: id, loadingMoreEmails: false, ...view } as never, true);
};
const place = () => readerPlace(useEmailStore.getState());
/** The page beside it: written to the store when the reader asks for it. */
const answers = (patch: Record<string, unknown>) => vi.fn(async () => { useEmailStore.setState(patch as never); });

beforeEach(() => {
  localStorage.clear();
  setQuietElectronAPI({});
});

describe('where the open mail is', () => {
  // THE regression (R-11): "1 of 266" for the first mail of page 2, with Newer switched off.
  it('counts the pages before it', () => {
    open('m25', { selectedFolderId: 'f-inbox', emails: rows(25, 25), emailsPage: 1, emailsTotal: 266, hasMoreEmails: true });
    expect(place()).toEqual({ position: 26, total: 266, more: false, hasNewer: true, hasOlder: true });
    open('m0', { selectedFolderId: 'f-inbox', emails: rows(0, 25), emailsPage: 0, emailsTotal: 266, hasMoreEmails: true });
    expect(place()).toEqual({ position: 1, total: 266, more: false, hasNewer: false, hasOlder: true });
    open('m264', { selectedFolderId: 'f-inbox', emails: rows(250, 15), emailsPage: 10, emailsTotal: 265, hasMoreEmails: false });
    expect(place()).toEqual({ position: 265, total: 265, more: false, hasNewer: true, hasOlder: false });
  });

  // THE regression (S10-9, S7-26): "9 of 190" above a list of 50 conversations.
  it.each([
    ['All Email', { selectedVirtualFolder: 'virtual-all' }, 101], ['All Inboxes', { selectedVirtualFolder: 'virtual-unified' }, 26],
    ['Snoozed', { viewingSnoozed: true }, 51], ['a category', { selectedFolderId: 'f-inbox', viewingAICategory: 'invoice' }, 26],
  ])('counts conversations in %s', (_name, view, first) => {
    const emails = [row('a'), row('b1', 't-b'), row('b2', 't-b'), row('b3', 't-b'), row('c')];
    open('c', { emails, emailsPage: 1, emailsTotal: 146, hasMoreEmails: false, ...view });
    expect(place()).toMatchObject({ position: first + 2, total: 146 });
  });

  // Breaks: the reader counts messages in Sent, where the list counts
  // conversations: "20 of 19" for the last of 19.
  it('counts conversations in every folder, as the list does', () => {
    const emails = [row('a', 't-a', '|Sent|'), row('b1', 't-b', '|Sent|'), row('b2', 't-b', '|Sent|'), row('c', 't-c', '|Sent|')];
    open('c', { selectedFolderId: 'f-sent', emails, emailsPage: 1, emailsTotal: 53, hasMoreEmails: false });
    expect(place()).toMatchObject({ position: 53, total: 53, hasOlder: false });
  });

  // Breaks: a total from before new mail came in: "27 of 25".
  it('never puts a mail behind the end, and says when nobody counted', () => {
    open('m26', { selectedVirtualFolder: 'virtual-unified', emails: rows(25, 3), emailsPage: 1, emailsTotal: 25, hasMoreEmails: false });
    expect(place()).toMatchObject({ position: 27, total: 28, more: false });
    open('m1', { selectedVirtualFolder: 'virtual-unified', emails: rows(0, 25), emailsPage: 0, emailsTotal: 0, hasMoreEmails: true });
    expect(place()).toMatchObject({ position: 2, total: 25, more: true });
  });

  // THE regression (5-39): "0 of 25" for a mail opened from Follow-ups, with arrows that lead nowhere.
  it('is nowhere for a mail that is not in the list', () => {
    open('elsewhere', { selectedFolderId: 'f-inbox', emails: rows(0, 25), emailsTotal: 25 });
    expect(place()).toBeNull();
  });

  // Breaks: a search result says the position of the folder behind the search.
  it('is in the results of a search', () => {
    open('s1', { searchQuery: 'elm', searchResults: [row('s0'), row('s1')], searchPage: 2, searchTotal: 60, searchHasMore: true, emails: rows(0, 3), emailsPage: 0, emailsTotal: 900 });
    expect(place()).toEqual({ position: 52, total: 60, more: false, hasNewer: true, hasOlder: true });
  });
});

const section = (emails: EmailRecord[], over: Record<string, unknown> = {}) => ({ emails, threads: buildThreads(emails), offset: 0, hasMore: false, total: emails.length, loading: false, ...over });
const sections = (sectionData: Record<string, unknown>) => ({
  selectedFolderId: 'f-inbox', inboxType: 'priority_first', sectionScope: null, sectionData, emails: [],
  inboxSections: [{ id: 's0', filter: 'none' }, { id: 's1', filter: 'important_unread', maxItems: 10 }, { id: 's2', filter: 'everything_else', maxItems: 10 }],
});

describe('where it is in the sections', () => {
  // THE regression (AI-29): "24 of 84" for the 4th of Everything else; "20 of 19".
  it('counts within its own section, and the pages of it', () => {
    const loaded = { s1: section(important(0, 10), { total: 19, hasMore: true }), s2: section(rows(100, 10), { page: 2, total: 84, hasMore: true }) };
    open('m103', sections(loaded));
    expect(place()).toEqual({ position: 24, total: 84, more: false, hasNewer: true, hasOlder: true });
    open('m9', sections(loaded));
    expect(place()).toEqual({ position: 10, total: 19, more: false, hasNewer: true, hasOlder: true });
  });
});

describe('at the end of the loaded page', () => {
  // THE regression (R-11): Older is switched off at the last mail of page 1 of 11.
  it('goes on with the first of the next page, and back with the last of the one before', async () => {
    const goToEmailPage = answers({ emails: rows(25, 25), emailsPage: 1 });
    open('m24', { selectedFolderId: 'f-inbox', emails: rows(0, 25), emailsPage: 0, emailsTotal: 266, hasMoreEmails: true, goToEmailPage });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m25');
    expect(goToEmailPage.mock.calls).toEqual([[1]]);

    const back = answers({ emails: rows(0, 25), emailsPage: 0 });
    useEmailStore.setState({ selectedEmailId: 'm25', goToEmailPage: back } as never);
    expect((await turnReaderPage(-1))?.threadId).toBe('t-m24');
    expect(back.mock.calls).toEqual([[0]]);
  });

  // Breaks: new mail moved the last read one to the next page, and it opens a second time.
  it('does not open what was just read', async () => {
    open('m24', { selectedFolderId: 'f-inbox', emails: rows(0, 25), hasMoreEmails: true, emailsPage: 0, goToEmailPage: answers({ emails: rows(23, 25), emailsPage: 1 }) });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m25');
  });

  // Breaks: the page did not load (offline), and the reader jumps to the top of the page it was at the end of.
  it('stays when the page could not be loaded', async () => {
    open('m24', { selectedFolderId: 'f-inbox', emails: rows(0, 25), emailsPage: 0, hasMoreEmails: true, goToEmailPage: vi.fn(async () => {}) });
    expect(await turnReaderPage(1)).toBeNull();
    // Mail that came in meanwhile is not the next page.
    useEmailStore.setState({ goToEmailPage: answers({ emails: [row('new'), ...rows(0, 24)] }) } as never);
    expect(await turnReaderPage(1)).toBeNull();
  });

  // Breaks: closed, or on another mail, while the page loads: the reader opens a mail nobody asked for.
  it.each([null, 'm3'])('opens nothing when the user went to %s meanwhile', async (selectedEmailId) => {
    open('m24', { selectedFolderId: 'f-inbox', emails: rows(0, 25), emailsPage: 0, hasMoreEmails: true, goToEmailPage: answers({ emails: rows(25, 25), emailsPage: 1, selectedEmailId }) });
    expect(await turnReaderPage(1)).toBeNull();
  });

  // Breaks: an arrow key held down asks for a page after the last one, or several at once.
  it.each<[string, 1 | -1, Record<string, unknown>]>([
    ['there is no older mail', 1, { hasMoreEmails: false }], ['this is the first page', -1, { hasMoreEmails: true }], ['a page is loading', 1, { hasMoreEmails: true, loadingMoreEmails: true }],
  ])('asks for nothing when %s', async (_why, step, view) => {
    const goToEmailPage = vi.fn(async () => {});
    open('m24', { selectedFolderId: 'f-inbox', emails: rows(0, 25), emailsPage: 0, goToEmailPage, ...view });
    expect(await turnReaderPage(step)).toBeNull();
    expect(goToEmailPage).not.toHaveBeenCalled();
    open('elsewhere', { selectedFolderId: 'f-inbox', emails: rows(0, 25), hasMoreEmails: true, goToEmailPage });
    expect(await turnReaderPage(step)).toBeNull();
  });

  // Breaks: Older turns the page of the folder behind the search.
  it('turns the page of a search', async () => {
    const goToSearchPage = answers({ searchResults: rows(25, 25), searchPage: 1 });
    open('m24', { searchQuery: 'elm', searchResults: rows(0, 25), searchPage: 0, searchHasMore: true, goToSearchPage });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m25');
    expect(goToSearchPage.mock.calls).toEqual([[1]]);
  });

  /** The next rows of a section, below what is loaded of it. */
  const adds = (data: Record<string, any>, id: string, more: EmailRecord[], over: Record<string, unknown> = {}) =>
    answers({ sectionData: { ...data, [id]: section([...data[id].emails, ...more], { total: data[id].total, hasMore: data[id].emails.length + more.length < data[id].total, ...over }) } });

  // THE regression (LT-001): the section was turned to its next page, and stayed there when the reader
  // closed: "26-50 of 98", with everything before it, and all new mail, gone from the Inbox.
  it.each([10, 35])('loads on below the last section when %i of it are loaded', async (loaded) => {
    const data = { s1: section([row('x', 't-x', '|INBOX|important|')]), s2: section(rows(0, loaded), { total: 84, hasMore: true }) };
    const loadMoreSectionEmails = adds(data, 's2', rows(loaded, 25));
    const goToSectionPage = vi.fn(async () => {});
    open(`m${loaded - 1}`, { ...sections(data), loadMoreSectionEmails, goToSectionPage });
    expect((await turnReaderPage(1))?.threadId).toBe(`t-m${loaded}`);
    expect(loadMoreSectionEmails.mock.calls).toEqual([['s2']]);
    expect(goToSectionPage).not.toHaveBeenCalled();
    expect(useEmailStore.getState().sectionData.s2).toMatchObject({ emails: { length: loaded + 25 } });
  });

  /** Two sections: `first` rows of 19, and "Everything else", whose third page is on screen. */
  const twoSections = (first: Record<string, unknown> = {}) => ({
    s1: section(important(0, 10), { total: 19, hasMore: true, ...first }), s2: section(rows(120, 10), { page: 2, total: 84, hasMore: true }),
  });

  // THE regression (R-11, sections): Older at "10 of 19" opened the first loaded mail of the next
  // section, and mails 11 to 19 were never reached; the same back from a later page with Newer.
  it('finishes its own section before it goes on to the next one', async () => {
    const data = twoSections();
    const loadMoreSectionEmails = adds(data, 's1', important(10, 9));
    open('m9', { ...sections(data), loadMoreSectionEmails });
    expect(needsReaderPage(1)).toBe(true);
    expect((await turnReaderPage(1))?.threadId).toBe('t-m10');
    expect(loadMoreSectionEmails.mock.calls).toEqual([['s1']]);

    const back = answers({ sectionData: { ...data, s2: section(rows(110, 10), { page: 1, total: 84, hasMore: true }) } });
    open('m120', { ...sections(data), goToSectionPage: back });
    expect((await turnReaderPage(-1))?.threadId).toBe('t-m119');
    expect(back.mock.calls).toEqual([['s2', 1]]);
  });

  // Breaks: from the end of one section the reader lands in the middle of the next ("21 of 84"),
  // and going back it lands on the tenth of nineteen.
  it('goes into the next section at its beginning, and into the one before at its end', async () => {
    const data = twoSections({ ...section(important(10, 9)), page: 1, total: 19, hasMore: false });
    const goToSectionPage = answers({ sectionData: { ...data, s2: section(rows(100, 10), { total: 84, hasMore: true }) } });
    open('m18', { ...sections(data), goToSectionPage });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m100');
    expect(goToSectionPage.mock.calls).toEqual([['s2', 0]]);

    const start = { ...twoSections(), s2: section(rows(100, 10), { total: 84, hasMore: true }) };
    const back = answers({ sectionData: { ...start, s1: section(important(10, 9), { page: 1, total: 19 }) } });
    open('m100', { ...sections(start), goToSectionPage: back });
    expect((await turnReaderPage(-1))?.threadId).toBe('t-m18');
    expect(back.mock.calls).toEqual([['s1', 1]]);
  });

  // Breaks: a page is read again for every step inside a section, or between two sections that are both loaded.
  it('needs no page where the next conversation is loaded', () => {
    const whole = { s1: section(important(0, 10)), s2: section(rows(100, 10), { total: 84, hasMore: true }) };
    for (const [id, step] of [['m3', 1], ['m3', -1], ['m9', 1], ['m100', -1], ['m0', -1]] as const) {
      open(id, sections(whole));
      expect([id, step, needsReaderPage(step)]).toEqual([id, step, false]);
    }
    // Nobody counted the section before: its last loaded conversation is as far as is known.
    open('m100', sections({ ...whole, s1: section(important(0, 10), { total: 0, hasMore: true }) }));
    expect(needsReaderPage(-1)).toBe(false);
  });

  // Breaks: the rest of a section was archived on another device, its next page is empty, and the
  // reader cannot leave the section; or a page that could not be read skips the mail on it.
  it('goes on to the next section when the page has nothing on it any more, and stays when it could not be read', async () => {
    const data = { ...twoSections(), s2: section(rows(100, 10), { total: 84, hasMore: true }) };
    open('m9', { ...sections(data), loadMoreSectionEmails: adds(data, 's1', [], { total: 10, hasMore: false }) });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m100');
    open('m9', { ...sections(data), loadMoreSectionEmails: vi.fn(async () => {}) });
    expect(await turnReaderPage(1)).toBeNull();
    // The next section is on a later page: it is entered at its beginning even so.
    const later = twoSections();
    const goToSectionPage = vi.fn(async () => {
      const { sectionData } = useEmailStore.getState();
      useEmailStore.setState({ sectionData: { ...sectionData, s2: section(rows(100, 10), { total: 84, hasMore: true }) } } as never);
    });
    open('m9', { ...sections(later), goToSectionPage, loadMoreSectionEmails: adds(later, 's1', [], { total: 10, hasMore: false }) });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m100');
    expect(goToSectionPage.mock.calls).toEqual([['s2', 0]]);
  });

  // Breaks: an arrow key held down jumps to the next section while the page of this one is being read.
  it('waits for the page of a section that is being read', async () => {
    const goToSectionPage = vi.fn(async () => {});
    open('m9', { ...sections(twoSections()), sectionLoading: new Set(['s1']), goToSectionPage, loadMoreSectionEmails: goToSectionPage });
    expect(needsReaderPage(1)).toBe(true);
    expect(await turnReaderPage(1)).toBeNull();
    expect(goToSectionPage).not.toHaveBeenCalled();
  });

  // Breaks: a conversation listed in two sections (it was read a moment ago) opens again in the
  // second one, and the reader goes round in a circle.
  it('does not open a conversation of the section before a second time', async () => {
    const first = important(0, 10);
    const twice = first[9];
    const data = { s1: section(first), s2: section(rows(120, 10), { page: 2, total: 84, hasMore: true }) };
    open('m9', { ...sections(data), goToSectionPage: answers({ sectionData: { ...data, s2: section([twice, ...rows(100, 9)], { total: 84, hasMore: true }) } }) });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m100');
  });

  // THE regression (LT-001 C): 25 unread mails were read, the next page of "Unread" was asked for at
  // number 26 of the 63 that were left, and 25 unread mails were passed over: again on every page.
  it('reads the page of a flat list again when mail has left it, and goes on with the first mail not read yet', async () => {
    const all = rows(0, 60).map((email) => ({ ...email, tags: '|INBOX|' }));
    const read = all.slice(0, 25).map((email) => ({ ...email, tags: '|INBOX|read|' }));
    const refreshInboxView = answers({ emails: [...read, ...all.slice(25, 50)], emailsTotal: 60, hasMoreEmails: true });
    const goToEmailPage = vi.fn(async () => {});
    open('m24', { selectedFolderId: 'f-inbox', activeInboxFilter: { isUnread: true }, emails: read, emailsPage: 0, emailsTotal: 60, hasMoreEmails: true, refreshInboxView, goToEmailPage });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m25');
    expect(refreshInboxView).toHaveBeenCalledTimes(1);
    expect(goToEmailPage).not.toHaveBeenCalled();
    expect(place()).toMatchObject({ position: 25, total: 60 });
  });

  // Breaks: the same in a search for unread mail (`is:unread`).
  it('reads the page of a search again when mail has left it', async () => {
    const all = rows(0, 60).map((email) => ({ ...email, tags: '|INBOX|' }));
    const read = all.slice(0, 25).map((email) => ({ ...email, tags: '|INBOX|read|' }));
    const goToSearchPage = answers({ searchResults: all.slice(25, 50), searchPage: 0, searchTotal: 35, searchHasMore: true });
    open(null, { searchQuery: 'is:unread', searchFilter: { isUnread: true }, searchResults: all.slice(0, 25), searchPage: 0, searchTotal: 60, searchHasMore: true, goToSearchPage });
    for (const { id } of read) useEmailStore.setState({ selectedEmailId: id });
    useEmailStore.setState({ searchResults: read });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m25');
    expect(goToSearchPage.mock.calls).toEqual([[0]]);
    // The mail that was read keeps its place for Newer, and the count.
    expect(place()).toMatchObject({ position: 25, total: 60 });
  });

  // Breaks: the same in a category of the AI with "Unread" chosen, which reads its pages by itself.
  it('reads the page of a category again when mail has left it', async () => {
    const all = rows(0, 60).map((email) => ({ ...email, tags: '|INBOX|' }));
    const read = all.slice(0, 25).map((email) => ({ ...email, tags: '|INBOX|read|' }));
    const goToEmailPage = answers({ emails: all.slice(25, 50), emailsPage: 0, emailsTotal: 35, hasMoreEmails: true });
    const refreshInboxView = vi.fn(async () => {});
    open(null, { selectedFolderId: 'f-inbox', viewingAICategory: 'invoice', activeInboxFilter: { isUnread: true }, emails: all.slice(0, 25), emailsPage: 0, emailsTotal: 60, hasMoreEmails: true, goToEmailPage, refreshInboxView });
    for (const { id } of read) useEmailStore.setState({ selectedEmailId: id });
    useEmailStore.setState({ emails: read });
    expect((await turnReaderPage(1))?.threadId).toBe('t-m25');
    expect(goToEmailPage.mock.calls).toEqual([[0]]);
    expect(refreshInboxView).not.toHaveBeenCalled();
    expect(place()).toMatchObject({ position: 25, total: 60 });
  });

  // Breaks: a page could not be read again (the store is locked) and the mail on it is passed over.
  it('stays when the page could not be read again', async () => {
    const read = rows(0, 25);
    const goToEmailPage = vi.fn(async () => {});
    open('m24', { selectedFolderId: 'f-inbox', activeInboxFilter: { isUnread: true }, emails: read, emailsPage: 0, emailsTotal: 60, hasMoreEmails: true, refreshInboxView: vi.fn(async () => {}), goToEmailPage });
    expect(await turnReaderPage(1)).toBeNull();
    expect(goToEmailPage).not.toHaveBeenCalled();
  });
});

/**
 * The open mail is moved to another folder on the phone, or read in a list of
 * unread mail, and leaves the list while it is on screen.
 */
describe('a mail that left the list while it was open', () => {
  /** What Newer and Older go to; "page" when they turn the page first. */
  const beside = () => ([-1, 1] as const).map((step) => (needsReaderPage(step) ? 'page' : rowBeside(step, readerWalk())?.threadId ?? null));
  const nowListed = (patch: Record<string, unknown>) => useEmailStore.setState(patch as never);
  const without = (emails: EmailRecord[], ...ids: string[]) => emails.filter((email) => !ids.includes(email.id));

  // THE regression (LT-037): the counter, Newer and Older go, and the right key opens the
  // first mail of the whole list and marks it read.
  it('keeps its place, and goes on with the mail beside it', () => {
    const emails = rows(0, 11);
    open('m3', { selectedFolderId: 'f-inbox', emails: emails.slice(0, 10), emailsPage: 1, emailsTotal: 120, hasMoreEmails: true });
    expect(place()).toMatchObject({ position: 29, total: 120 });
    // Read again without it: the next page's first row comes up.
    nowListed({ emails: without(emails, 'm3'), emailsTotal: 119 });
    expect(place()).toEqual({ position: 29, total: 119, more: false, hasNewer: true, hasOlder: true });
    expect(beside()).toEqual(['t-m2', 't-m4']);
    // The mail that was next left as well.
    nowListed({ emails: without(emails, 'm3', 'm4') });
    expect(beside()).toEqual(['t-m2', 't-m5']);
    // And so did everything above it.
    nowListed({ emails: emails.slice(5), emailsPage: 1 });
    expect(beside()).toEqual(['page', 't-m5']);
  });

  // Breaks: "Older" skips the mail that came up from the next page, or stops at the end of this one.
  it('goes on past the end of the page it was the last of', async () => {
    const emails = rows(0, 26);
    const view = { selectedFolderId: 'f-inbox', emails: emails.slice(0, 25), emailsPage: 0, emailsTotal: 60, hasMoreEmails: true };
    open('m24', view);
    place();
    nowListed({ emails: without(emails, 'm24') });
    expect(beside()).toEqual(['t-m23', 't-m25']);

    open('m24', { ...view, goToEmailPage: answers({ emails: rows(25, 25), emailsPage: 1 }) });
    place();
    nowListed({ emails: emails.slice(0, 24) });
    expect(beside()).toEqual(['t-m23', 'page']);
    expect((await turnReaderPage(1))?.threadId).toBe('t-m25');
  });

  // Breaks: new mail came in above it at the same time, and Older opens the mail that was just read about.
  it('stands between the mail that came in and the mail that was below it', () => {
    const newer = row('new');
    const emails = rows(0, 5);
    open('m0', { selectedFolderId: 'f-inbox', emails, emailsTotal: 5, hasMoreEmails: false });
    place();
    nowListed({ emails: [newer, ...emails.slice(1)] });
    expect(place()).toMatchObject({ position: 2, total: 5 });
    expect(beside()).toEqual(['t-new', 't-m1']);
    // The last one left: nothing is below it.
    nowListed({ emails: [] });
    expect(place()).toBeNull();
    expect(beside()).toEqual([null, null]);
  });

  // THE regression (LT-037, as it was found): the newest of "Everything else" leaves, and the
  // right key opens the first conversation of the first section.
  it('stays in its own section', () => {
    const [first, last] = [important(0, 10), rows(100, 11)];
    const more = { total: 19, hasMore: true };
    open('m100', sections({ s1: section(first, more), s2: section(last.slice(0, 10), { total: 136, hasMore: true }) }));
    expect(place()).toMatchObject({ position: 1, total: 136 });
    nowListed({ sectionData: { s1: section(first, more), s2: section(last.slice(1), { total: 135, hasMore: true }) } });
    expect(place()).toEqual({ position: 1, total: 135, more: false, hasNewer: true, hasOlder: true });
    // The section above it has a page more than what is loaded, and Newer goes there as it always did.
    expect(beside()).toEqual(['page', 't-m101']);

    // The last loaded one of the first section: its next page comes first, not the next section.
    open('m9', sections({ s1: section(first, more), s2: section(last) }));
    place();
    nowListed({ sectionData: { s1: section(first.slice(0, 9), more), s2: section(last) } });
    expect(beside()).toEqual(['t-m8', 'page']);
    // With all of the section loaded it is the next section's turn.
    nowListed({ sectionData: { s1: section(first.slice(0, 9)), s2: section(last) } });
    expect(beside()).toEqual(['t-m8', 't-m100']);
  });

  // Breaks: Older skips the mail that came up in the section to fill the gap, and opens the next
  // section's first one: the row that stood below in the whole list, not in the page.
  it('goes on in its section with the mail that came up in its place', () => {
    const [first, last] = [important(0, 4), rows(100, 3)];
    open('m2', sections({ s1: section(first.slice(0, 3), { total: 4, hasMore: false }), s2: section(last) }));
    place();
    nowListed({ sectionData: { s1: section(without(first, 'm2')), s2: section(last) } });
    expect(beside()).toEqual(['t-m1', 't-m3']);
  });

  // Breaks: the only mail of a section leaves it (it lost its star elsewhere), and the reader is lost.
  it('stands where its section was when nothing is left in that', () => {
    const [only, other] = [[row('only', undefined, '|INBOX|important|')], rows(100, 5)];
    open('only', sections({ s1: section(only), s2: section(other) }));
    place();
    nowListed({ sectionData: { s1: section([]), s2: section(other) } });
    expect(place()).toEqual({ position: 1, total: 1, more: false, hasNewer: false, hasOlder: true });
    expect(beside()).toEqual([null, 't-m100']);
  });

  // Breaks: a mail left open while another folder, a search or another page is chosen counts as a mail
  // of that list; or one opened from a notification sends the arrows to the top of a list it was never in.
  it('has no place in another list, or another page of this one', () => {
    const emails = rows(0, 10);
    const inbox = { selectedFolderId: 'f-inbox', emails, emailsPage: 0, emailsTotal: 60, hasMoreEmails: true };
    open('m3', inbox);
    place();
    for (const other of [{ selectedFolderId: 'f-own' }, { emailsPage: 1 }, { searchQuery: 'elm', searchResults: without(emails, 'm3') }]) {
      nowListed({ ...inbox, searchQuery: '', emails: without(emails, 'm3'), ...other });
      expect([other, place(), wasOpenedFromList(useEmailStore.getState())]).toEqual([other, null, true]);
    }
    open('elsewhere', inbox);
    expect(place()).toBeNull();
    expect(wasOpenedFromList(useEmailStore.getState())).toBe(false);
    // Closed: nothing is open, so nothing has a place.
    open(null, inbox);
    expect(wasOpenedFromList(useEmailStore.getState())).toBe(false);
  });
});
