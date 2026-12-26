/**
 * Reading a list into the store: the sections of Inbox and All Inboxes, and
 * every list that is paged (one section opened full size, the inbox without
 * sections, a folder, a label, All Email, Starred, Important, Snoozed). One code
 * path for all of them; `inbox-scope.ts` says whose mail an inbox shows and
 * `paged-list.ts` what a page of the open list is. The store's actions of the
 * same names call these.
 */
import type { EmailRecord } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import { buildThreads, threadRowCount, threadRowKey, type EmailThread } from '../utils/thread-utils';

import { computeSectionFetchLimit, getPageSizeForState, sectionDataUnchanged } from './helpers';
import {
  allInboxesAccountIds, emailListViewKey, hasInboxSections, inboxProblemPatch, inboxRequestOf, isInboxView, isRepeatedSection, readInboxPage,
  sectionDataInScope, sectionPreviewSize, sectionsForView, sectionsOf, sectionStampOf, showsInboxSections,
  type InboxPage, type InboxRequest,
} from './inbox-scope';
import { pagedListOf, type PagedList } from './paged-list';
import { readAroundRemovals } from './pending-removals';
import { endWalk, noteOpened, staysInList, staysInSection, withReaderRows } from './reader-walk';
import { placedSections, placeInSection, sectionShowing, type PlacedSection } from './section-rows';
import type { EmailStore } from './types';

type GetState = () => EmailStore;
type SetState = (partial: Partial<EmailStore>) => void;
type SectionState = EmailStore['sectionData'][string];

const log = createLogger('InboxLoader');

/** How many conversations a section grows by. */
const LOAD_MORE_SIZE = 25;

/** Merge all section emails into a flat deduplicated array for the `emails` state */
export function flattenSectionEmails(sectionData: Record<string, { emails: EmailRecord[] }>): EmailRecord[] {
  const seen = new Map<string, EmailRecord>();
  for (const section of Object.values(sectionData)) {
    for (const email of section.emails) if (!seen.has(email.id)) seen.set(email.id, email);
  }
  return [...seen.values()];
}

/**
 * The `set()` patch that swaps freshly-loaded section rows into the store.
 *
 * `emails` is the flat pool `selectEmail` resolves a clicked row against, and it
 * is DERIVED from `sectionData` — EXCEPT while drilled into one section's full
 * page ("X-Y of Z"), where `emails` holds THAT section's paginated page and is
 * owned by {@link openListPage}. Writing the pool over it there replaces the
 * page the user is reading with the whole sectioned inbox, on any background
 * reload.
 *
 * Shared by every section loader so they cannot disagree about who owns
 * `emails`. Pure.
 */
export function sectionRowsPatch(
  viewingSection: string | null | undefined,
  sectionData: Record<string, any>,
): { sectionData: Record<string, any>; emails?: any[] } {
  return viewingSection
    ? { sectionData }
    : { sectionData, emails: flattenSectionEmails(sectionData) };
}

/**
 * For the `set()` that opens `next`: the sections kept from the last visit when
 * they are its own, and their rows in the pool a click is looked up in
 * (`selectEmail`). With the sections on screen and the pool empty, an email
 * clicked before the read was done opened as one message, without its
 * conversation. An inbox opens at its newest mail, whatever page the reader had
 * turned a section to.
 */
export function keptSectionsPatch(state: EmailStore, next: Partial<EmailStore>): Partial<EmailStore> {
  const dropped = { sectionData: fromFirstPage(state.sectionData ?? {}), ...sectionsForView(state, next) };
  const opened = { ...state, ...next, ...dropped };
  return { ...dropped, emails: showsInboxSections(opened) ? flattenSectionEmails(sectionDataInScope(opened)) : [] };
}

/**
 * The sections, each read from its newest mail the next time. The sections have
 * no pager: one that stayed on the page the reader had turned it to hid the mail
 * before it, and all new mail, for good. The same object when all of them are.
 */
function fromFirstPage(sectionData: EmailStore['sectionData']): EmailStore['sectionData'] {
  if (!Object.values(sectionData).some((section) => section.page)) return sectionData;
  return Object.fromEntries(Object.entries(sectionData).map(([id, section]) => [id, section.page ? {
    ...section, page: 0, offset: 0,
    // What is on screen until then keeps its number: "51 of 98".
    apart: Object.fromEntries(section.threads.map((thread, i) => [thread.threadId, section.offset + i])),
  } : section]));
}

/** The sections of the open inbox as they are read from their newest mail; `state`'s own when they are already. */
export const sectionsFromStart = (state: EmailStore): Pick<EmailStore, 'sectionData'> => ({ sectionData: fromFirstPage(state.sectionData ?? {}) });

/** The inbox that is open was chosen again: show its newest mail. */
export async function showSectionsFromStart(get: GetState, set: SetState): Promise<void> {
  const state = get();
  const { sectionData } = sectionsFromStart(state);
  if (sectionData === state.sectionData || !showsInboxSections(state)) return;
  set({ sectionData });
  await state.loadAllSections();
}

/**
 * The inbox a read was started for, its quick filter included. A read may finish
 * after the user went elsewhere: it is written only while this is still the same.
 */
const sectionsKey = (state: EmailStore): string =>
  JSON.stringify([sectionStampOf(state), state.viewingAICategory, state.viewingSection]);

// Monotonic sequence for loadAllSections. Concurrent reloads of the SAME
// folder are routine (a new-mail event, a background single-folder sync, a
// reconnect/focus refresh can all fire loadAllSections at once). Without this,
// an OLDER in-flight reload — whose query ran before a new email was committed
// — can resolve AFTER the fresh one and overwrite sectionData with the
// pre-arrival set, so a just-arrived email vanishes until the folder is
// re-selected (the counter, a separate persisted value, stays correct). Each
// call captures the seq at entry and bails before writing if a newer one began.
let sectionLoadSeq = 0;
/** The whole-inbox read that is running, by its number; 0 when none is. */
let sectionsReadRunning = 0;
/** A targeted read took over from a whole-inbox one, which knew of changes in the other sections: read them all once more afterwards. */
let sectionsReadOwed = false;

const sectionReadTokens = new WeakMap<object, Map<string, symbol>>();

/**
 * One read for one section, marked as loading while it runs. Its rows stay on
 * screen meanwhile. `isCurrent` turns false when the user went elsewhere, or a
 * newer read of the same section began.
 */
async function readingSection(
  get: GetState,
  set: SetState,
  sectionId: string,
  read: (isCurrent: () => boolean, taken: ReadonlySet<string>) => Promise<void>,
): Promise<void> {
  const tokens = sectionReadTokens.get(get) ?? new Map<string, symbol>();
  sectionReadTokens.set(get, tokens);
  const token = Symbol(sectionId);
  tokens.set(sectionId, token);
  // A targeted post-mutation read supersedes an older whole-inbox snapshot.
  if (sectionsReadRunning && sectionsReadRunning === sectionLoadSeq) sectionsReadOwed = true;
  ++sectionLoadSeq;
  const viewKey = sectionsKey(get());
  set({ sectionLoading: new Set([...(get().sectionLoading ?? []), sectionId]) });
  try {
    await readAroundRemovals(get, (taken) => read(() => tokens.get(sectionId) === token && sectionsKey(get()) === viewKey, taken));
  } finally {
    if (tokens.get(sectionId) === token) {
      tokens.delete(sectionId);
      const loading = new Set(get().sectionLoading);
      loading.delete(sectionId);
      set({ sectionLoading: loading });
    }
    // Not at once: an action reads its sections one after the other, and the next
    // of them would only take over again.
    if (sectionsReadOwed) setTimeout(() => { if (sectionsReadOwed && tokens.size === 0) void loadAllSections(get, set); }, 0);
  }
}

/**
 * A page without the rows the user took off the lists: those main was still
 * moving while it was read (`taken`), and those whose Undo is on offer.
 */
function withoutTakenRows(get: GetState, page: InboxPage, taken: ReadonlySet<string>): { emails: EmailRecord[]; total: number | null } {
  const hidden = new Set([...taken, ...(get().pendingDeletes ?? []).map((pending) => pending.emailId)]);
  if (hidden.size === 0) return page;
  const emails = page.emails.filter((email) => !hidden.has(email.id));
  const gone = threadRowCount(page.emails) - threadRowCount(emails);
  return { emails, total: page.total === null ? null : Math.max(0, page.total - gone) };
}

/** A read that throws (the call itself failed) is one that could not be read. */
async function tryRead(read: () => Promise<InboxPage | null>): Promise<InboxPage | null> {
  try {
    return await read();
  } catch (error) {
    log.warn('a page of the list could not be read', errorDiagnostic(error));
    return null;
  }
}

const tryReadInboxPage = (...args: Parameters<typeof readInboxPage>): Promise<InboxPage | null> => tryRead(() => readInboxPage(...args));

/** What a section shows after reading `page` of it. A failed read keeps the rows on screen, or says it failed. */
function sectionAfter(
  get: GetState,
  sectionId: string,
  before: SectionState | undefined,
  read: InboxPage | null,
  at: { page: number; start: number; offset: number },
  taken: ReadonlySet<string>,
): SectionState {
  if (!read) return before ? { ...before, loading: false } : { emails: [], threads: [], offset: 0, hasMore: false, total: 0, loading: false, failed: true };
  const { emails: listed, total: counted } = withoutTakenRows(get, read, taken);
  // What the list shows in it, which is not always what was read for it: see `placedSections`.
  const shown = placedSections(get()).find((placed) => placed.section.id === sectionId);
  const emails = before && shown && (before.page ?? 0) === at.page
    ? withReaderRows(get(), listed, shown.threads.flatMap((thread) => thread.emails)) : listed;
  const threads = buildThreads(emails);
  // The mail the reader is on, or came through, is not in the count once it was read.
  const stays = staysInSection(get(), sectionId);
  const keptFor = emails === listed ? [] : threadsNotIn(threads, listed);
  const left = keptFor.filter((thread) => !stays(thread)).length;
  const total = counted === null ? Math.max(before?.total ?? 0, at.start + threads.length) : counted + left;
  return {
    emails, threads, offset: at.offset, page: at.page, hasMore: at.start + threads.length < total, total, loading: false,
    ...apartOf(keptFor.filter(stays), { shown, total, end: at.start + threadRowCount(listed) }),
  };
}

const threadsNotIn = (threads: readonly EmailThread[], rows: EmailRecord[]): EmailThread[] => {
  const keys = new Set(rows.map(threadRowKey));
  return threads.filter((thread) => !keys.has(thread.threadId));
};

/**
 * Conversations kept for the reader that are still in the section, but below the
 * part of it that is read again (a section opened far down is read to a limit):
 * each with its place, moved by as much as the section has grown or shrunk.
 */
function apartOf(kept: readonly EmailThread[], { shown, total, end }: { shown: PlacedSection | undefined; total: number; end: number }): Pick<SectionState, 'apart'> {
  if (!shown || kept.length === 0) return {};
  const moved = total - shown.total;
  return { apart: Object.fromEntries(kept.map(({ threadId }, i) =>
    [threadId, Math.max(end + i, Math.min(total - kept.length + i, placeInSection(shown, threadId) + moved))])) };
}

/**
 * Read one page of a section; the last one there is when the section has become
 * shorter than that (its mail was read, or filed): an empty page under a section
 * that is not empty says there is no mail.
 */
async function readSectionPage(
  request: InboxRequest,
  filter: string,
  page: number,
  size: number,
  limit = size,
): Promise<{ read: InboxPage | null; at: { page: number; start: number; offset: number } }> {
  const read = await tryReadInboxPage(request, filter, { limit, offset: page * size });
  if (read && page > 0 && read.emails.length === 0 && read.failedAccountIds.length === 0) {
    return readSectionPage(request, filter, read.total ? Math.min(page, Math.ceil(read.total / size)) - 1 : 0, size);
  }
  return { read, at: { page, start: page * size, offset: page > 0 ? page * size : limit } };
}

/** Read every section of the inbox that is open. Quiet when there are rows to keep on screen meanwhile. */
export async function loadAllSections(get: GetState, set: SetState): Promise<void> {
  sectionsReadOwed = false;
  const request = inboxRequestOf(get());
  if (!request || !hasInboxSections(get())) return;
  await readAroundRemovals(get, (taken) => readAllSections(get, set, request, taken));
}

async function readAllSections(get: GetState, set: SetState, request: InboxRequest, taken: ReadonlySet<string>): Promise<void> {
  const start = get();

  // Latest-request-wins: a newer reload of the same view must not be clobbered
  // by an older one that resolves later (see sectionLoadSeq note above).
  const mySeq = ++sectionLoadSeq;
  sectionsReadRunning = mySeq;
  // A stale load must not overwrite a view, or a scope, the user switched to
  // while the section queries were in flight.
  const stamp = sectionStampOf(start);
  const isCurrent = () => mySeq === sectionLoadSeq && sectionStampOf(get()) === stamp && !get().viewingAICategory;

  const kept = sectionDataInScope(start);
  // Only show the loading spinner when there are no rows of this inbox to show.
  if (Object.keys(kept).length === 0) set({ sectionData: {}, sectionScope: stamp, loadingEmails: true });

  // Read all sections in parallel, then write them in a single set() to avoid flicker.
  const sections = sectionsOf(start).filter((section) => !isRepeatedSection(start, section));
  const pages = await Promise.all(sections.map((section) => {
    const size = sectionPreviewSize(section);
    const { page = 0, offset } = kept[section.id] ?? {};
    // Keep the page or the depth the user went to, so a background sync does not
    // snap the list back — but CAP the depth, so a section opened far down does
    // not make every sync tick re-read its whole grown set (the "lags every few
    // seconds" beachball). See computeSectionFetchLimit.
    const limit = page > 0 ? size : computeSectionFetchLimit(offset, size);
    return readSectionPage(request, section.filter, page, size, limit).then((answer) => ({ section, ...answer }));
  }));
  if (sectionsReadRunning === mySeq) sectionsReadRunning = 0;
  if (!isCurrent()) return;

  const next = Object.fromEntries(sectionsOf(start).map((section) => {
    const loaded = pages.find((candidate) => candidate.section.id === section.id);
    return [section.id, loaded
      ? sectionAfter(get, section.id, sectionDataInScope(get())[section.id], loaded.read, loaded.at, taken)
      // Its twin higher up shows these conversations.
      : { emails: [], threads: [], offset: 0, page: 0, hasMore: false, total: 0, loading: false }];
  }));

  // No-op guard: a background reload (IMAP sync / IDLE flush / AI-complete)
  // fires every few seconds, but most ticks bring NO change to the visible
  // section rows. Running set() anyway rebuilds every thread object (fresh
  // identities) and re-renders every row — the "lags every few seconds"
  // beachball. Skip it when the fetched rows + header counts render identically
  // to what's already shown. sectionDataUnchanged is conservative, so it can
  // only ever FAIL to skip — never skip a render the user needed to see.
  const shown = get();
  const nextRows = sectionRowsPatch(shown.viewingSection, next);
  // ...and only while the flat pool still matches those rows. `emails` is
  // DERIVED from sectionData but kept in its own slot, and selectFolder clears
  // it to [] while deliberately KEEPING sectionData cached (see its note). So
  // "the sections render identically" does NOT imply "the pool survived":
  // re-selecting INBOX with a message open left every row on screen
  // unclickable, because selectEmail resolves the clicked id out of `emails`,
  // found nothing, never loaded the thread — and the reading pane sat on
  // "Select an email to read" until the sections happened to change. Only asked
  // when the pool is ours to write: while drilled into a section `emails`
  // belongs to that section's page, so sectionRowsPatch leaves it out and there
  // is nothing here to compare.
  const poolMatches = nextRows.emails === undefined || shown.emails.length === nextRows.emails.length;
  const unchanged = shown.sectionScope === stamp && Object.keys(shown.sectionData).length > 0
    && sectionDataUnchanged(shown.sectionData, next) && poolMatches;
  const patch: Partial<EmailStore> = {
    ...(unchanged ? {} : { ...nextRows, sectionScope: stamp }),
    ...(shown.loadingEmails ? { loadingEmails: false } : {}),
    ...inboxProblemPatch(shown, pages.map((page) => page.read)),
  };
  if (Object.keys(patch).length > 0) set(patch);
}

/** Write one section, keeping the others. */
const setSection = (get: GetState, set: SetState, sectionId: string, section: SectionState): void =>
  set({ ...sectionRowsPatch(get().viewingSection, { ...sectionDataInScope(get()), [sectionId]: section }), sectionScope: sectionStampOf(get()) });

/** Read one page of ONE section of the open inbox and REPLACE its rows: never more than a page on screen. */
export async function goToSectionPage(get: GetState, set: SetState, sectionId: string, page: number): Promise<void> {
  const start = get();
  const section = sectionsOf(start).find((candidate) => candidate.id === sectionId);
  const request = inboxRequestOf(start);
  const before = sectionDataInScope(start)[sectionId];
  if (!section || !request || page < 0 || isRepeatedSection(start, section)) return;

  await readingSection(get, set, sectionId, async (isCurrent, taken) => {
    const { read, at } = await readSectionPage(request, section.filter, page, sectionPreviewSize(section));
    if (!isCurrent()) return;
    if (read) setSection(get, set, sectionId, sectionAfter(get, sectionId, sectionDataInScope(get())[sectionId] ?? before, read, at, taken));
    // One section read well says nothing about the others: a problem is added here, never cleared.
    const problem = inboxProblemPatch(get(), [read]);
    if (problem.inboxProblem) set(problem);
  });
}

/**
 * Load the next conversations of a section below the ones it shows. How far the
 * loaded rows reach is counted by those that are still in the section: mail that
 * was read, starred or filed since has left it, and every later one moved up. At
 * the loaded number itself, 25 unread mails were jumped over after 25 were read.
 * Rows that stand apart from the others (`apart`) are reached with them.
 */
export async function loadMoreSectionEmails(get: GetState, set: SetState, sectionId: string): Promise<void> {
  const start = get();
  const section = sectionsOf(start).find((candidate) => candidate.id === sectionId);
  const request = inboxRequestOf(start);
  const before = sectionDataInScope(start)[sectionId];
  if (!section || !request || !before || start.sectionLoading?.has(sectionId)) return;

  await readingSection(get, set, sectionId, async (isCurrent, taken) => {
    const first = (before.page ?? 0) * sectionPreviewSize(section);
    const { apart = {} } = before;
    const stays = staysInSection(start, sectionId);
    const stay = before.threads.filter((thread) => apart[thread.threadId] === undefined && stays(thread)).length;
    // The database can be a mail behind the screen, or ahead of it, while mail is being read: then some are read twice.
    const from = stay < before.threads.length ? Math.max(0, stay - LOAD_MORE_SIZE) : stay;
    const limit = Math.max(stay, ...Object.values(apart).map((place) => place + 1 - first)) - from + LOAD_MORE_SIZE;
    const read = await tryReadInboxPage(request, section.filter, { limit, offset: first + from, count: false });
    if (!read || !isCurrent()) return;
    const latest = sectionDataInScope(get())[sectionId] ?? before;
    const have = new Set(latest.emails.map((email) => email.id));
    const more = withoutTakenRows(get, read, taken).emails.filter((email) => !have.has(email.id));
    const emails = [...latest.emails, ...more];
    const threads = buildThreads(emails);
    setSection(get, set, sectionId, {
      ...latest, emails, threads, loading: false, apart: undefined,
      offset: first + from + limit,
      hasMore: more.length > 0 ? first + threads.length < latest.total : threadRowCount(read.emails) >= limit,
    });
  });
}

let listPageSeq = 0;
/** A change arrived while the user was turning the page: read it once more when that is done. */
let refreshAfterPage = false;

/**
 * Show one page of the list on screen (`pagedListOf`). Every row and total is a
 * conversation.
 *
 * `quiet` re-reads the page that is on screen after a change behind it: no
 * spinner, and nothing is written when nothing visible changed.
 */
export async function openListPage(get: GetState, set: SetState, page: number, options: { quiet?: boolean } = {}): Promise<void> {
  await readAroundRemovals(get, (taken) => readListPageInto(get, set, page, options, taken));
}

async function readListPageInto(get: GetState, set: SetState, page: number, { quiet = false }: { quiet?: boolean }, taken: ReadonlySet<string>): Promise<void> {
  const start = get();
  const list = pagedListOf(start);
  if (!list || page < 0) return;
  if (quiet && start.loadingMoreEmails) {
    refreshAfterPage = true;
    return;
  }

  const seq = ++listPageSeq;
  const isCurrent = () => seq === listPageSeq && pagedListOf(get())?.key === list.key;
  const limit = getPageSizeForState(start);
  const offset = page * limit;
  // The COUNT is the heavy half of a page load and the same on every page, so
  // turning pages uses the one it has: that second full scan per click was the
  // beachball. A refresh asks again, because what it counts may have changed.
  const count = quiet || page === 0 || start.emailsTotal === 0;
  if (!quiet) set({ loadingMoreEmails: true });
  let shownPage = false;
  try {
    const read = await tryRead(() => list.read({ limit, offset, count }));
    if (!isCurrent()) return;
    const problem = inboxProblemPatch(get(), [read]);
    // It could not be read: the page the user is on stays.
    if (!read) {
      set({ ...problem, loadingEmails: false });
      return;
    }
    const listed = withoutTakenRows(get, read, taken);
    // The conversation that is open keeps its place until the user leaves it. (Mail that was deleted or moved left `emails` before.)
    const emails = quiet && get().emailsPage === page ? withReaderRows(get(), listed.emails, get().emails) : listed.emails;
    const rows = threadRowCount(emails);
    const stays = staysInList(get());
    const left = emails === listed.emails ? 0 : buildThreads(emails).filter((thread) => !stays(thread)).length;
    // A page that is not full is the last one: without a count, it says how many there are.
    const isLast = threadRowCount(read.emails) < limit && read.failedAccountIds.length === 0;
    const answered = threadRowCount(listed.emails);
    const counted = listed.total ?? (isLast ? offset + answered : get().emailsTotal);
    const total = counted > 0 ? Math.max(counted + left, offset + rows) : 0;
    if (rows === 0 && page > 0 && (total > 0 ? total <= offset : listed.total === 0)) {
      // The last conversations of this page are gone: show the page before it.
      await openListPage(get, set, Math.max(0, Math.ceil(total / limit) - 1), { quiet });
      return;
    }
    const hasMoreEmails = counted > 0 ? offset + answered < counted : answered >= limit;
    const now = get();
    const unchanged = quiet && now.emailsPage === page && sectionDataUnchanged(
      { page: { emails: now.emails, total: now.emailsTotal, hasMore: now.hasMoreEmails } },
      { page: { emails, total, hasMore: hasMoreEmails } },
    );
    shownPage = true;
    const patch: Partial<EmailStore> = {
      ...(unchanged ? {} : { emails, emailsPage: page, emailsOffset: offset + rows, emailsTotal: total, hasMoreEmails }),
      ...(now.loadingEmails ? { loadingEmails: false } : {}),
      ...problem,
    };
    if (Object.keys(patch).length > 0) set(patch);
  } finally {
    if (!quiet && seq === listPageSeq) {
      set({ loadingMoreEmails: false });
      if (refreshAfterPage) {
        refreshAfterPage = false;
        void openListPage(get, set, get().emailsPage, { quiet: true });
      } else if (shownPage) {
        void bringOlderMail(get, set, list);
      }
    }
  }
}

/**
 * The end of a folder as this computer has it, while the server holds older
 * mail: ask for the next piece of it, and show it when it is there. For the
 * inbox only as one list: its last page is where the user meets that end.
 */
async function bringOlderMail(get: GetState, set: SetState, { key }: PagedList): Promise<void> {
  // Asked again: the folder's own numbers may have changed while the page was read.
  const list = pagedListOf(get());
  const folder = list?.key === key ? list.olderMailIn : undefined;
  if (!folder || get().hasMoreEmails || (folder.serverMessageCount ?? 0) <= (folder.totalCount ?? 0)) return;
  try {
    const answer = await window.electronAPI.imap.backfillChunk(folder.path);
    if (!answer?.success || !answer.data?.inserted) return;
    await get().loadFolders();
    if (pagedListOf(get())?.key === key) await openListPage(get, set, get().emailsPage, { quiet: true });
  } catch (error) {
    log.warn('older mail could not be asked for', errorDiagnostic(error));
  }
}

/** Load the list that was just opened from its first page; an inbox as its type shows it. */
export async function openListView(get: GetState, set: SetState): Promise<void> {
  const state = get();
  if (pagedListOf(state)) {
    if (state.emails.length === 0) set({ loadingEmails: true });
    await openListPage(get, set, 0);
  } else if (isInboxView(state)) {
    await state.loadAllSections();
  }
}

/** Something changed behind the open list: read again exactly what is on screen, keeping page, selection and scroll. */
export async function refreshListView(get: GetState, set: SetState): Promise<void> {
  const state = get();
  if (state.viewingAICategory) return;
  if (pagedListOf(state)) await openListPage(get, set, state.emailsPage, { quiet: true });
  else if (isInboxView(state)) await state.loadAllSections();
}

/**
 * All Inboxes while the accounts it lists change (one added, removed or left out):
 * it is another inbox now. Nothing of the one before stays on screen, the open
 * email of an account that left included.
 */
export async function reopenAllInboxes(get: GetState, set: SetState): Promise<void> {
  const { accounts, searchQuery, viewingAICategory, selectedEmailId, viewAccountId, threadAccountId } = get();
  const listed = new Set(allInboxesAccountIds(accounts));
  const isListed = (row: EmailRecord) => !row.accountId || listed.has(row.accountId);
  const openAccount = threadAccountId ?? viewAccountId;
  set({
    ...sectionsForView(get(), {}),
    emails: viewingAICategory ? get().emails.filter(isListed) : [],
    searchResults: get().searchResults.filter(isListed),
    ...(viewingAICategory ? {} : { emailsPage: 0, emailsTotal: 0, hasMoreEmails: false }),
    // A read of the accounts before is not waited for: its answer is dropped.
    loadingEmails: false, loadingMoreEmails: false,
    ...(selectedEmailId && openAccount && !listed.has(openAccount)
      ? { selectedEmailId: null, viewAccountId: null, threadEmails: [], threadAccountId: null, highlightedEmailId: null } : {}),
  });
  if (searchQuery) await get().search(searchQuery, viewingAICategory ? { aiCategory: viewingAICategory } : undefined);
  else if (viewingAICategory) await get().loadAICategoryEmails(viewingAICategory);
  else await openListView(get, set);
}

/**
 * The reader closed: the list is on screen again, from where it was. A section
 * goes back to the page and the depth it had, and what the reader went through
 * is read again, so the mail after it moves up: with every mail of the page read
 * the section said "No unread emails" above 63 of them.
 */
export async function settleListAfterReader(get: GetState, set: SetState): Promise<void> {
  const { opened, kept, depths } = endWalk();
  const state = get();
  if (showsInboxSections(state)) {
    const loaded = sectionDataInScope(state);
    let sectionData = fromFirstPage(loaded);
    let changed = kept || sectionData !== loaded;
    for (const section of sectionsOf(state)) {
      const shown = loaded[section.id];
      if (!shown || shown.page) continue;
      const stay = shown.threads.filter(staysInSection(state, section.id));
      const depth = Math.max(depths.get(section.id) ?? 0, sectionPreviewSize(section));
      if (opened > 1 && stay.length < shown.threads.length) changed = true;
      if (stay.length <= depth) continue;
      const below = new Set(stay.slice(depth).map((thread) => thread.threadId));
      const emails = shown.emails.filter((email) => !below.has(threadRowKey(email)));
      sectionData = { ...sectionData, [section.id]: { ...shown, emails, threads: buildThreads(emails), offset: depth, hasMore: true } };
      changed = true;
    }
    if (!changed && !runsLow(state)) return;
    set(sectionRowsPatch(null, sectionData));
    await state.loadAllSections();
    return;
  }
  const rows = state.searchQuery ? state.searchResults : state.emails;
  if (!kept && (opened < 2 || buildThreads(rows).every(staysInList(state)))) return;
  if (state.searchQuery) await state.goToSearchPage(state.searchPage);
  else if (state.viewingAICategory) await state.goToEmailPage(state.emailsPage);
  else await state.refreshInboxView();
}

/**
 * Has reading left a section with less than half of what it should show, and
 * more to come? One click after the other in "Unread", and it said "No unread
 * emails" above those that were not loaded yet.
 */
function runsLow(state: EmailStore): boolean {
  return showsInboxSections(state) && placedSections(state).some(({ section, threads, total, hasMore, page }) =>
    hasMore && page === 0 && threads.length * 2 < Math.min(total, sectionPreviewSize(section)));
}

/** Long enough for the mail just opened to be stored as read, and for a run of quick clicks to end in one read of the list. */
const FILL_UP_PAUSE_MS = 400;

/** Follow which mail is open, however it was opened or closed (`reader-walk.ts`). */
export function followReader(store: { getState: GetState; setState: SetState; subscribe: (listener: (state: EmailStore, before: EmailStore) => void) => () => void }): () => void {
  let fillUp: ReturnType<typeof setTimeout> | undefined;
  return store.subscribe((state, before) => {
    // Beside the reader the list is on screen: a section never stands on a later page there.
    if (state.viewMode !== before.viewMode && state.viewMode !== 'no-split') void showSectionsFromStart(store.getState, store.setState);
    if (state.selectedEmailId === before.selectedEmailId) return;
    if (state.selectedEmailId) {
      const { begins, left } = noteOpened(state, before, (row) => (showsInboxSections(before) ? sectionShowing(before, row)?.section.id ?? null : null));
      // Beside the list a mail was picked in it: the mail read before that has left, and the next moves up.
      // (A search and a category are not read again without a pause; their rows leave all the same.)
      const isShort = begins && state.viewMode !== 'no-split' && !state.searchQuery && (left || runsLow(state));
      if (isShort || fillUp !== undefined) {
        clearTimeout(fillUp);
        fillUp = setTimeout(() => {
          fillUp = undefined;
          void store.getState().refreshInboxView();
        }, FILL_UP_PAUSE_MS);
      }
    }
    // Closed by going elsewhere: that view is read by whoever opened it.
    else if (emailListViewKey(state) !== emailListViewKey(before)) endWalk();
    else void settleListAfterReader(store.getState, store.setState);
  });
}
