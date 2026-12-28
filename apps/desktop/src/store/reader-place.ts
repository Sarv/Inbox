import { threadRowCount, type EmailThread } from '../utils/thread-utils';

import { useEmailStore } from './email-store';
import { getEmailsPerPage, getPageSizeForState, SECTION_RELOAD_MAX_ITEMS } from './helpers';
import { sectionDataInScope, sectionPreviewSize, showsInboxSections } from './inbox-scope';
import { staysInList, withReaderRows } from './reader-walk';
import { placedSections, placeInSection, sectionShowing, type PlacedSection } from './section-rows';
import { mailViewKey } from './selection-store';
import type { EmailStore } from './types';

/** Where the open conversation is in the list it was opened from, counted as every list counts: in conversations. */
export interface ReaderPlace {
  position: number;
  total: number;
  /** There are more, and nobody has counted them. */
  more: boolean;
  hasNewer: boolean;
  hasOlder: boolean;
}

/** The part of the list that is loaded: one page of it, or what is loaded of a section. */
interface LoadedPage {
  /** The section it is a part of; null for a list without sections. */
  section: PlacedSection | null;
  threads: readonly EmailThread[];
  page: number;
  /** The last page there is, for going back into a section from the one below it. */
  lastPage: number;
  /** How many the pages before it hold. */
  start: number;
  total: number;
  hasMore: boolean;
  loading: boolean;
}

const isReading = (state: EmailStore, { section }: PlacedSection): boolean => state.sectionLoading?.has(section.id) ?? false;

/** Where a loaded conversation stands in its list or section: 0 is the first of all. */
const placeOf = ({ section, threads, start }: LoadedPage, { threadId }: EmailThread): number =>
  section ? placeInSection(section, threadId) : start + threads.findIndex((thread) => thread.threadId === threadId);

const openIndexOf = (state: EmailStore, threads: readonly EmailThread[]): number =>
  threads.findIndex((thread) => thread.threadId === state.selectedEmailId || thread.emails.some((email) => email.id === state.selectedEmailId));

/** The row above (-1) or below (1) the open mail in `walk`. */
export const rowBeside = (step: 1 | -1, walk: readonly EmailThread[]): EmailThread | undefined => {
  const index = openIndexOf(useEmailStore.getState(), walk);
  return index < 0 ? undefined : walk[index + step];
};

/** Where the open mail stood when it was last seen in the list. */
interface Stood {
  openId: string;
  thread: EmailThread;
  /** The list, and the page of it, it stood in. */
  view: string;
  sectionId: string | null;
  /** The rows of its page, or of its section, and every row that was loaded. */
  page: readonly EmailThread[];
  walk: readonly EmailThread[];
}

let stood: Stood | null = null;

/** The open mail's place, when the list it stood in is still on screen. */
const lastPlaceOf = (state: EmailStore): Stood | null =>
  stood && stood.openId === state.selectedEmailId && stood.view === mailViewKey(state) ? stood : null;

/** Was the open mail in a list at all? Not when it was opened from Follow-ups, or a notification. */
export const wasOpenedFromList = (state: EmailStore): boolean => !!state.selectedEmailId && stood?.openId === state.selectedEmailId;

/** Where `thread` belongs in `rows`, by the rows that stood beside it `then`; -1 when none of those is left. */
function placeBeside(rows: readonly EmailThread[], thread: EmailThread, then: readonly EmailThread[]): number {
  const now = new Map(rows.map((row, index) => [row.threadId, index]));
  const at = then.findIndex((row) => row.threadId === thread.threadId);
  const below = then.slice(at + 1).find((row) => now.has(row.threadId));
  if (below) return now.get(below.threadId)!;
  const above = then.slice(0, at).reverse().find((row) => now.has(row.threadId));
  return above ? now.get(above.threadId)! + 1 : -1;
}

const insertAt = (rows: readonly EmailThread[], index: number, thread: EmailThread): readonly EmailThread[] =>
  [...rows.slice(0, index), thread, ...rows.slice(index)];

/**
 * `rows` with the open mail in the place it had. Moved away on another device
 * (or read, in a list of unread mail) it leaves the list while it is being read,
 * and Newer and Older go on from there, not from the top of the list.
 */
function withOpenMail(state: EmailStore, rows: readonly EmailThread[]): readonly EmailThread[] {
  const last = openIndexOf(state, rows) < 0 ? lastPlaceOf(state) : null;
  if (!last) return rows;
  const inPage = placeBeside(rows, last.thread, last.page);
  const index = inPage < 0 ? placeBeside(rows, last.thread, last.walk) : inPage;
  return index < 0 ? rows : insertAt(rows, index, last.thread);
}

/** `section` with the open mail in the place it had in it, when it has left it. */
function withThread(section: PlacedSection, thread: EmailThread, left: Stood | null): PlacedSection {
  if (section.threads.some((row) => row.threadId === thread.threadId)) return section;
  return { ...section, threads: [...insertAt(section.threads, Math.max(0, placeBeside(section.threads, thread, left!.page)), thread)] };
}

function loadedPageWith(state: EmailStore, thread: EmailThread): LoadedPage | null {
  if (state.usesSectionNav()) {
    const left = lastPlaceOf(state);
    const shown = sectionShowing(state, thread.threadId)
      ?? placedSections(state).find((each) => left?.thread === thread && each.section.id === left.sectionId);
    const section = shown && withThread(shown, thread, left);
    if (!section) return null;
    const { threads, page, start, total, hasMore } = section;
    return {
      section, threads, page, lastPage: Math.ceil((total || 0) / sectionPreviewSize(section.section)) - 1,
      start, total, hasMore, loading: isReading(state, section),
    };
  }
  const threads = withOpenMail(state, state.getNavigationThreads());
  if (state.searchQuery) {
    return {
      section: null, threads, page: state.searchPage, lastPage: 0, start: state.searchPage * getEmailsPerPage(),
      total: state.searchTotal, hasMore: state.searchHasMore, loading: state.searching,
    };
  }
  return {
    section: null, threads, page: state.emailsPage, lastPage: 0, start: state.emailsPage * getPageSizeForState(state),
    total: state.emailsTotal, hasMore: state.hasMoreEmails, loading: state.loadingMoreEmails,
  };
}

/**
 * Null when the open mail is not in the list (it was opened from Follow-ups, or a
 * notification). One that was, and has left it since, keeps the place it had.
 */
export function readerPlace(state: EmailStore): ReaderPlace | null {
  const listed = state.getNavigationThreads();
  const walk = withOpenMail(state, listed);
  const index = openIndexOf(state, walk);
  const thread = walk[index];
  const loaded = index < 0 ? null : loadedPageWith(state, thread);
  if (!loaded) return null;
  const isListed = walk === listed;
  if (isListed) stood = { openId: state.selectedEmailId!, thread, view: mailViewKey(state), sectionId: loaded.section?.section.id ?? null, page: loaded.threads, walk };
  const position = placeOf(loaded, thread) + 1;
  const ahead = pageAhead(state, walk, 1);
  return {
    position,
    total: Math.max(loaded.total || 0, loaded.start + loaded.threads.length - (isListed ? 0 : 1), position),
    more: !loaded.total && loaded.hasMore,
    hasNewer: index > 0 || (loaded.page > 0 && !loaded.loading),
    hasOlder: index < walk.length - 1 || (!!ahead && !ahead.loading),
  };
}

/** Something the reader has to load before it can go on. */
interface PageAhead {
  /**
   * `more`: the next mail of a section, below what is loaded of it. `again`: the
   * page on screen once more, because mail has left it and the next moved up.
   * `page`: another page.
   */
  load: 'more' | 'again' | 'page';
  sectionId: string | null;
  page: number;
  /** What was read already: mail that arrived or left meanwhile moves the pages. */
  read: readonly EmailThread[];
  /** The loaded row beside the open one, for a page that turns out to have nothing on it any more. */
  beside?: EmailThread;
  /** It, or another page of the same list, is being read now. */
  loading: boolean;
}

/**
 * The first section from the open mail's own down to that of the row below it
 * that has mail which is not loaded: its rest comes first. One in between shows
 * nothing yet, or is folded up in the list, and then it is passed over as its
 * rows are.
 */
function unfinishedSection(state: EmailStore, own: PlacedSection, below: PlacedSection | null): PlacedSection | undefined {
  const sections = placedSections(state);
  const at = (placed: PlacedSection | null) => sections.findIndex((each) => each.section.id === placed?.section.id);
  return sections.slice(at(own), below ? Math.max(at(below), at(own) + 1) : sections.length)
    .find((each) => each.hasMore && (each.section.id === own.section.id || each.threads.length === 0));
}

/**
 * What has to be loaded before the next conversation of `walk`; null when that
 * one is loaded, or there is none. The sections stand below each other, so the
 * row after the last loaded one of a section is the next section's: the rest of
 * this section comes first, and then the next one from its beginning (going
 * back, the one before from its end), whatever page of it the list shows.
 */
function pageAhead(state: EmailStore, walk: readonly EmailThread[], step: 1 | -1): PageAhead | null {
  const index = openIndexOf(state, walk);
  const loaded = index < 0 ? null : loadedPageWith(state, walk[index]);
  if (!loaded) return null;
  const beside = walk[index + step];
  const there = beside ? loadedPageWith(state, beside) : null;
  const { section } = loaded;
  const ahead = { sectionId: section?.section.id ?? null, page: loaded.page, read: loaded.threads, beside, loading: loaded.loading };
  const more = (of: PlacedSection): PageAhead => ({ ...ahead, load: 'more', sectionId: of.section.id, loading: isReading(state, of) });
  if (there && there.section?.section.id === section?.section.id) {
    // Mail kept for the reader far down a section, and what is between them is not loaded.
    return section?.apart && Math.abs(placeOf(there, beside) - placeOf(loaded, walk[index])) > 1 ? more(section) : null;
  }
  if (step === 1 && section) {
    const unfinished = unfinishedSection(state, section, there?.section ?? null);
    if (unfinished) return more(unfinished);
  }
  if (step === 1 && !section && loaded.hasMore) {
    // The rows of the list itself: the open mail that has left it is not on the page.
    return state.getNavigationThreads().every(staysInList(state)) ? { ...ahead, load: 'page', page: loaded.page + 1 } : { ...ahead, load: 'again' };
  }
  if (step === -1 && loaded.page > 0) return { ...ahead, load: 'page', page: loaded.page - 1 };
  if (!there?.section) return null;
  if (state.viewMode !== 'no-split' && step === -1) {
    // The list is on screen: another page of the section above would take its newest mail off it. The rest of it is
    // added instead; one too long for that (a refresh cuts it again) is entered where the list shows its end.
    return there.hasMore && there.total <= SECTION_RELOAD_MAX_ITEMS ? more(there.section) : null;
  }
  const entry = step === 1 ? 0 : there.hasMore ? there.lastPage : there.page;
  return (step === 1 ? there.page > entry : there.page < entry)
    ? { load: 'page', sectionId: there.section.section.id, page: entry, read: [walk[index]], beside, loading: there.loading } : null;
}

/** The rows the reader goes through: those of the list (`rows`, as they are on screen), and the open mail in its place when it has left it. */
export const readerWalk = (rows: readonly EmailThread[] = useEmailStore.getState().getNavigationThreads()): readonly EmailThread[] =>
  withOpenMail(useEmailStore.getState(), rows);

/**
 * Does the reader have to load something ({@link turnReaderPage}) to go on from
 * the open conversation, instead of opening the row beside it in `walk`? Also
 * while that is being read: the row beside it would skip what is on the page.
 */
export const needsReaderPage = (step: 1 | -1, walk: readonly EmailThread[] = readerWalk()): boolean =>
  pageAhead(useEmailStore.getState(), walk, step) !== null;

/** Read the page on screen once more, with the mail the reader came through still on it. */
async function readPageAgain(state: EmailStore): Promise<void> {
  if (!state.searchQuery && !state.viewingAICategory) {
    await state.refreshInboxView();
    return;
  }
  await (state.searchQuery ? state.goToSearchPage(state.searchPage) : state.goToEmailPage(state.emailsPage));
  const now = useEmailStore.getState();
  if (now.selectedEmailId !== state.selectedEmailId || now.searchQuery !== state.searchQuery) return;
  if (state.searchQuery) {
    if (now.searchResults === state.searchResults) return;
    const searchResults = withReaderRows(now, now.searchResults, state.searchResults);
    const searchTotal = Math.max(now.searchTotal, state.searchTotal);
    const end = now.searchPage * getEmailsPerPage() + threadRowCount(searchResults);
    useEmailStore.setState({ searchResults, searchTotal, searchHasMore: now.searchHasMore && (searchTotal === 0 || end < searchTotal) });
  } else if (now.emails !== state.emails) {
    useEmailStore.setState({ emails: withReaderRows(now, now.emails, state.emails), emailsTotal: Math.max(now.emailsTotal, state.emailsTotal) });
  }
}

/** What is loaded of the list the reader loads from: the same object while nothing was read into it. */
const loadedPart = (state: EmailStore, { sectionId }: PageAhead): unknown =>
  sectionId ? sectionDataInScope(state)[sectionId] : state.searchQuery ? state.searchResults : state.emails;

const hasGrown = (before: EmailStore, now: EmailStore, sectionId: string): boolean =>
  sectionDataInScope(now)[sectionId].threads.length > sectionDataInScope(before)[sectionId].threads.length;

/** A page that has only mail the reader came through (much new mail arrived meanwhile) is not the end of the list. */
const MOST_PAGES_AT_ONCE = 8;

/**
 * At the first or last loaded conversation of a list or a section: load what the
 * next one is on and answer the conversation the reader goes on with. Null when
 * there is none, it could not be loaded, or the user went elsewhere in the
 * meantime.
 */
export async function turnReaderPage(step: 1 | -1, walk: readonly EmailThread[] = readerWalk()): Promise<EmailThread | null> {
  const start = useEmailStore.getState();
  let ahead = pageAhead(start, walk, step);
  if (!ahead || ahead.loading) return null;
  for (let turns = 0; turns < MOST_PAGES_AT_ONCE; turns++) {
    const state = useEmailStore.getState();
    const { load, sectionId, page }: PageAhead = ahead;
    if (load === 'page') {
      const read = new Set(ahead.read.map((thread) => thread.threadId));
      if (sectionId) await state.goToSectionPage(sectionId, page);
      else if (state.searchQuery) await state.goToSearchPage(page);
      else await state.goToEmailPage(page);
      const now = useEmailStore.getState();
      if (now.selectedEmailId !== start.selectedEmailId || now.searchQuery !== start.searchQuery) return null;
      const shownPage = sectionId ? sectionDataInScope(now)[sectionId]?.page ?? 0 : state.searchQuery ? now.searchPage : now.emailsPage;
      // Going back into a section that has become shorter, its last page is an earlier one.
      const isShorter = step === -1 && !!sectionId && shownPage < page && loadedPart(now, ahead) !== loadedPart(state, ahead);
      if (shownPage !== page && !isShorter) return null;
      const rows = now.getNavigationThreads();
      const fresh = rows
        .filter((thread) => !read.has(thread.threadId) && (!sectionId || sectionShowing(now, thread.threadId)?.section.id === sectionId));
      return (step === 1 ? fresh[0] : fresh.at(-1)) ?? rows.find((thread) => thread.threadId === ahead?.beside?.threadId) ?? null;
    }

    const loadedRows = readerWalk().length;
    if (load === 'more') await state.loadMoreSectionEmails(sectionId!);
    else await readPageAgain(state);
    const now = useEmailStore.getState();
    if (now.selectedEmailId !== start.selectedEmailId || now.searchQuery !== start.searchQuery) return null;
    // It could not be read: the mail that comes next must not be passed over.
    if (loadedPart(now, ahead) === loadedPart(state, ahead)) return null;
    const rows = readerWalk();
    // Nothing more of the section: the row below is the one on screen, which beside a list need not be the loaded order.
    const going: readonly EmailThread[] = rows.length > loadedRows ? rows : load === 'more' ? walk : rows;
    const next: PageAhead | null = pageAhead(now, going, step);
    if (!next) return rowBeside(step, going) ?? null;
    if (load === 'again') ahead = { ...next, load: 'page', page: now.searchQuery ? now.searchPage + 1 : now.emailsPage + 1 };
    // It said there is more and had nothing new: the database is behind the screen. Asked again, it goes on.
    else if (next.sectionId === sectionId && next.load === 'more' && !hasGrown(state, now, sectionId!)) return null;
    else ahead = next;
  }
  return null;
}

/**
 * Before the open mail leaves the inbox (archived, deleted, snoozed): load the
 * one after it when that is in the rest of its section, which is not loaded.
 * Going on with the row below then left out all of that rest. Answers at once
 * with nothing when it need not be loaded; else with the conversation to go on
 * with: null when there is one and it could not be read, undefined for none.
 */
export function loadMailAfterOpen(walk: readonly EmailThread[] = readerWalk()): Promise<EmailThread | null | undefined> | undefined {
  const state = useEmailStore.getState();
  if (!showsInboxSections(state) || !state.usesSectionNav() || !needsReaderPage(1, walk)) return undefined;
  return turnReaderPage(1, walk).then((next) => next ?? (needsReaderPage(1) ? null : undefined));
}
