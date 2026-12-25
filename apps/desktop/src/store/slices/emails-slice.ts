import type { EmailRecord } from '@sarvinbox/core';
// Deep import, not the barrel (Node-only transports) — see vite/renderer-aliases.ts.
import {
  conversationFoldersOf,
  isDeletedOrJunkCopy,
  isDraftRow,
  WAS_SNOOZED_TAG,
} from '@sarvinbox/core/conversation-membership';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { findInboxFolder } from '@sarvinbox/core/folder-mapping';
import { isUnderLabel } from '@sarvinbox/core/label-folders';
import { accountLogLabel, folderLogLabel, labelLogLabel } from '@sarvinbox/core/log-labels';
import { createLogger } from '@sarvinbox/core/logger';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';

import { isNotConnected } from '../../components/connection-status';
import { clearCategoryBadgeCache } from '../../components/email-list/CategoryBadges';
import { needsAttachmentMetadata } from '../../utils/attachment-metadata';
import { noteAccountFolders } from '../../utils/remote-images';
import { addTag, hasTag, removeTag } from '../../utils/tags';
import { buildThreads, flatListOrder, threadRowCount } from '../../utils/thread-utils';
import { showActionNotice } from '../action-notice';
import { isRetryableBodyFetchAnswer, mayBeGoneFromServer, withFailedBody } from '../body-fetch-failures';
import { bodyUpdateActions, mergeBodyIntoSectionData } from '../body-updates';
import { readCategoryPage } from '../category-view-query';
import { getPageSizeForState, isSecurityRefusal, SECTION_FULL_PAGE_SIZE } from '../helpers';
import {
  flattenSectionEmails, goToSectionPage, keptSectionsPatch, loadAllSections, loadMoreSectionEmails, openListPage, openListView, refreshListView,
  sectionsFromStart, showSectionsFromStart,
} from '../inbox-loader';
import {
  ALL_INBOXES, emailListViewKey, inboxProblemPatch, isViewOpen, listsAllInboxes, sectionDataInScope, showsInboxSections, snoozedAccountIds,
} from '../inbox-scope';
import { LABEL_VIEW_PREFIX, openLabelFolders, rowOfOpenMail } from '../list-rows';
import { openDeletedFolder } from '../listed-folder';
import { placedSections } from '../section-rows';
import type { BackgroundRefusalCode, EmailsSlice, EmailStore, SliceCreator } from '../types';

// Monotonic sequence for loadThread — same "last-to-resolve wins" hazard as
// sectionLoadSeq above, but on the navigation hot path. Arrowing quickly
// through mail (Left/Right) fires many concurrent loadThread calls; they
// await getThread and resolve out of order, so without this the LAST one to
// RESOLVE set threadEmails, not the last one SELECTED — leaving the detail
// pane showing a thread the user already navigated past, and flipping
// loadingThread on/off from stale loads. That mismatched (selectedEmailId,
// threadEmails) pair re-drives the whole useEmailDetail effect cascade
// (auto-read timers, body fetches, AI extraction), which is the freeze.
// Each call captures the seq at entry and bails before writing if a newer one began.
let threadLoadSeq = 0;

// The shared logger (renderer alias), for the lines this module has moved off
// raw console output — they reach app.log in main's `[ts] [LEVEL] [name]` shape.
const log = createLogger('EmailsSlice');

// Tier B overlap guard — module-level so a slow cycle can't be re-entered by the
// interval (transient, not UI state).
let bgSyncRunning = false;

/** Whether a code says why the account gets no mail until the user acts (marked, not retried quietly). */
const isBackgroundRefusal = (code: unknown): code is BackgroundRefusalCode =>
  isSecurityRefusal(code) || code === FAILURE_CODES.AUTH_REFUSED;

/**
 * Mark an account that is not on screen with why its server refused it, or
 * unmark it (null). The account on screen is spoken for by its own banner
 * (followActiveAccount dropped its mark), whatever a sync started before the
 * switch still says.
 */
function markBackgroundAccount(
  set: (partial: Partial<EmailStore>) => void,
  get: () => EmailStore,
  accountId: string,
  code: string | null,
): void {
  if (accountId === get().activeAccountId || !get().accounts.some((a) => a.id === accountId)) return;
  const marks = get().backgroundSecurityRefusals ?? {};
  if (isBackgroundRefusal(code)) {
    if (marks[accountId] !== code) set({ backgroundSecurityRefusals: { ...marks, [accountId]: code } });
    return;
  }
  if (!(accountId in marks)) return;
  const { [accountId]: _cleared, ...rest } = marks;
  set({ backgroundSecurityRefusals: rest });
}

// Hard cap on rawSourceCache entries. Each entry is the FULL RFC822 source of
// an email — headers + body + inline base64 attachments — so a single entry can
// be several MB. It's only a "Show Original opens instantly" optimization, and
// users rarely view the raw source of many mails in one session, so a small
// most-recent window is plenty. Without a cap the map retained every viewed
// source for the life of the session (unbounded memory growth); evicted entries
// are cheap to re-fetch on demand. Eviction is FIFO on insertion order (a
// Record preserves it for string keys); safe because prefetchRawSource no-ops
// on an already-cached id, so entries are never re-inserted / reordered.
const MAX_RAW_SOURCE_CACHE = 15;

/** What opening a folder or All Inboxes clears: whatever lay over the view before, and its rows. */
const NOTHING_OVER_THE_LIST = {
  selectedEmailId: null, viewAccountId: null, highlightedEmailId: null,
  viewingSnoozed: false, viewingAICategory: null,
  searchQuery: '', searchResults: [], searchInterpretation: null,
  activeInboxFilter: null, activeInboxFilterLabel: null,
  viewingSection: null, viewingSectionLabel: null, viewingSectionPageSize: SECTION_FULL_PAGE_SIZE,
  emailsOffset: 0, emailsPage: 0, emailsTotal: 0, hasMoreEmails: false, loadingEmails: false,
} satisfies Partial<EmailStore>;

/** Open a list over all folders of the account: All Email, Important, Starred, or a label's mail. */
async function openVirtualList(get: () => EmailStore, set: (partial: Partial<EmailStore>) => void, view: string): Promise<void> {
  // A label is a name the user typed.
  log.info(`[View] Selected: ${view.startsWith(LABEL_VIEW_PREFIX) ? 'a label' : view}`);
  set({ ...NOTHING_OVER_THE_LIST, selectedVirtualFolder: view, selectedFolderId: null, emails: [] });
  await openListView(get, set);
}

/**
 * Check the folders behind the list just opened on the server, one at a time.
 * The list is there from the local database already. `syncSingleFolder` reads it
 * again when something came.
 *
 * Not beside a sync that is running, which reads the view again when it is done,
 * and not when KNOWN offline: an attempt then just spins the sync indicator;
 * IDLE and the reconnect handler refresh the view once connectivity returns.
 * ('reconnecting' still proceeds — it is transient.)
 */
async function syncOpenedFolders(get: () => EmailStore, paths: string[]): Promise<void> {
  for (const path of paths) {
    if (get().syncing || isNotConnected(get().connectionStatus)) return;
    try {
      await get().syncSingleFolder(path);
    } catch (error) {
      log.error(`Sync failed for ${folderLogLabel(path)}:`, errorDiagnostic(error));
    }
  }
}

const folderPathsKey = (folders: Array<{ path: string }>): string => folders.map((folder) => folder.path).sort().join('\n');

// The page read that owns `loadingMoreEmails`: an older one ends without
// saying that the newer one is done.
let pageReadSeq = 0;

/**
 * Every email id currently held in renderer memory — the flat `emails` array,
 * every `sectionData` bucket, and `searchResults`. Used to answer "would
 * refreshing this row change anything the user can see?" without a DB round
 * trip: a re-read of a row we don't hold is pure waste
 * (buildEmailReplacementPatch would return null for it anyway). Pure; safe to
 * call per batch, not per row.
 *
 * `searchResults` counts because a search — and the flat-search variant of the
 * Unread quick-filter — renders from it and NOTHING else. Leaving it out meant
 * a mail read in webmail kept its unread styling (and its place in an
 * `is:unread` search) until the whole view was reloaded by hand.
 */
export function selectLoadedEmailIds(state: {
  emails: any[];
  sectionData?: Record<string, any>;
  searchResults?: any[];
}): Set<string> {
  const ids = new Set<string>();
  for (const email of state.emails || []) ids.add(email.id);
  for (const bucket of Object.values(state.sectionData || {})) {
    for (const email of (bucket as any)?.emails || []) ids.add(email.id);
  }
  for (const email of state.searchResults || []) ids.add(email.id);
  return ids;
}

/** A row read again from its own database, which does not name the account: the row it replaces does. */
const keepingAccount = (row: any, before: any): any =>
  (before.accountId && !row.accountId ? { ...row, accountId: before.accountId } : row);

/**
 * Build the state patch that swaps in freshly-read rows wherever the renderer
 * already holds them: the flat `emails` array, `searchResults`, and every
 * `sectionData` bucket (the sectioned inbox renders from `threads`, so those
 * are rebuilt for the touched buckets only). Never ADDS a row — a row we don't hold is left alone,
 * which is also what keeps optimistically-deleted rows from being resurrected.
 *
 * Pure, so it can fold N rows into ONE `set()`. Shared by `loadEmail` (one row)
 * and the realtime flag-change batch flush in sync-slice (up to hundreds).
 * Returns null when nothing on screen referenced any of the rows.
 */
export function buildEmailReplacementPatch(
  state: { emails: any[]; sectionData?: Record<string, any>; searchResults?: any[] },
  fresh: Map<string, any>,
): { emails?: any[]; sectionData?: Record<string, any>; searchResults?: any[] } | null {
  if (fresh.size === 0) return null;
  const freshOr = (e: any) => {
    const row = fresh.get(e.id);
    return row ? keepingAccount(row, e) : e;
  };

  const patch: { emails?: any[]; sectionData?: Record<string, any>; searchResults?: any[] } = {};

  if ((state.emails || []).some((e: any) => fresh.has(e.id))) {
    patch.emails = state.emails.map(freshOr);
  }

  // A search view (and the flat-search Unread filter) renders from
  // `searchResults` only, so a row swapped in `emails` alone is invisible
  // there — the row kept its stale read/starred state on screen.
  if ((state.searchResults || []).some((e: any) => fresh.has(e.id))) {
    patch.searchResults = state.searchResults!.map(freshOr);
  }

  const sectionData = state.sectionData;
  if (sectionData) {
    let nextSectionData: Record<string, any> | null = null;
    for (const [sectionId, sd] of Object.entries(sectionData)) {
      const bucket = sd as any;
      if (!bucket?.emails) continue;
      if (!bucket.emails.some((e: any) => fresh.has(e.id))) continue;
      const nextEmails = bucket.emails.map(freshOr);
      if (!nextSectionData) nextSectionData = { ...sectionData };
      nextSectionData[sectionId] = { ...bucket, emails: nextEmails, threads: buildThreads(nextEmails) };
    }
    if (nextSectionData) patch.sectionData = nextSectionData;
  }

  return patch.emails || patch.sectionData || patch.searchResults ? patch : null;
}

export const createEmailsSlice: SliceCreator<EmailsSlice> = (set, get) => ({
  ...bodyUpdateActions(set, get),
  folders: [],
  labels: [],
  selectedFolderId: null,
  loadingFolders: false,
  foldersUnreadable: false,

  emails: [],
  selectedEmailId: null,
  highlightedEmailId: null,
  loadingEmails: false,
  loadingMoreEmails: false,
  hasMoreEmails: true,
  emailsOffset: 0,
  // Gmail-style discrete pagination (0-based current page). Each page REPLACES
  // the visible rows (never appends), so the DOM never holds more than one page —
  // no unbounded infinite-scroll list. `emailsTotal` is the "of N" denominator.
  emailsPage: 0,
  emailsTotal: 0,

  threadEmails: [],
  threadAccountId: null,
  loadingThread: false,
  pendingThreadEmailIds: [],

  selectedVirtualFolder: null,
  viewingSnoozed: false,
  snoozedInAllInboxes: false,
  manuallyMarkedUnreadId: null,
  accountUnread: {},
  backgroundSecurityRefusals: {},
  viewAccountId: null,

  sectionData: {},
  sectionScope: null,
  sectionLoading: new Set<string>(),
  inboxProblem: null,

  loadingBodies: new Set<string>(),
  failedBodies: new Set<string>(),

  rawSourceCache: {},
  rawSourceLoading: new Set<string>(),

  // Fetch the full raw RFC822 source once and cache it for "Show original",
  // from the account the mail belongs to. No-ops if already cached or in
  // flight. Answers main's sentence for a failure, which the modal shows.
  prefetchRawSource: async (emailId, accountId) => {
    const { rawSourceCache, rawSourceLoading } = get();
    if (!emailId || rawSourceCache[emailId] || rawSourceLoading.has(emailId)) return undefined;

    const nextLoading = new Set(rawSourceLoading);
    nextLoading.add(emailId);
    set({ rawSourceLoading: nextLoading });

    try {
      const result = await window.electronAPI.emails.getRawSource(emailId, accountId);
      if (!result.success) return result.error;
      if (result.data) {
        set(state => {
          const next: Record<string, string> = { ...state.rawSourceCache, [emailId]: result.data as string };
          const keys = Object.keys(next);
          for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_RAW_SOURCE_CACHE))) {
            delete next[stale];
          }
          return { rawSourceCache: next };
        });
      }
    } catch {
      // Ignore — the modal offers to try again.
    } finally {
      set(state => {
        const done = new Set(state.rawSourceLoading);
        done.delete(emailId);
        return { rawSourceLoading: done };
      });
    }
    return undefined;
  },

  // Single source of truth for "is the current view an inbox in its sections?"
  // (Important & Unread etc.), Inbox or All Inboxes. Navigation, total-count and
  // load-more all keyed off this same predicate. viewingSection (a section opened
  // full-page as a flat paginated list) is deliberately NOT section-nav — it
  // walks `emails`.
  usesSectionNav: () => {
    const state = get();
    return showsInboxSections(state) && Object.keys(sectionDataInScope(state)).length > 0;
  },

  getNavigationThreads: () => {
    const state = get() as any; // Slice state covers the subset, but we cast to get full state access through get()

    // Some keys like searchQuery exist on the search-ai-slice, but since `get()` hits the combined store in Zustand:
    const storeState = state;

    const pool = storeState.searchQuery ? storeState.searchResults : storeState.emails;

    // All sections in order, as the list shows them, so arrow keys flow across section boundaries
    if (get().usesSectionNav()) return placedSections(storeState).flatMap((section) => section.threads);

    return buildThreads(pool, flatListOrder({ ...storeState, listsSeveralAccounts: listsAllInboxes(storeState) }));
  },

  setFolders: (folders) => set({ folders }),

  selectFolder: (folderId) => {
    // Skip reload if already viewing this folder (user clicked same folder again).
    // BUT never skip when drilled into a section (`viewingSection`, e.g. the
    // "Everything else" flat list): the user is on a DIFFERENT layout of the same
    // folder, and clicking the folder again must reset back to the normal (sectioned)
    // view. Without this, clicking INBOX while inside a section drill-in was a no-op.
    // The same for a search or a quick filter over it: the folder is chosen to leave them.
    const view = { selectedFolderId: folderId, selectedVirtualFolder: null };
    if (isViewOpen(get(), view)) {
      log.info(`[View] Already viewing folder ${folderId}, skipping reload`);
      void showSectionsFromStart(get, set);
      return;
    }

    clearCategoryBadgeCache();
    const selectedFolder = get().folders.find(f => f.id === folderId);
    log.info(`[View] Selected folder: ${folderLogLabel(selectedFolder?.path || selectedFolder?.name || folderId)} (inboxType=${get().inboxType})`);
    // NOTE: sectionData is intentionally NOT cleared when it is this inbox's own.
    // It is only rendered in the sectioned view, so keeping it cached lets a
    // return to INBOX show the previous sections INSTANTLY while loadAllSections
    // swaps fresh data in atomically — instead of wiping to empty, which forced
    // the full "loading" spinner on every folder switch (the 2-3s loader). Stale
    // sections self-correct on the atomic swap; loadAllSections still shows the
    // spinner on a genuine first load (empty sectionData). Sections read for
    // another scope (All Inboxes, another account) or under a quick filter are
    // dropped (keptSectionsPatch).
    const next = { ...NOTHING_OVER_THE_LIST, ...view };
    set({ ...next, ...keptSectionsPatch(get(), next) });

    // Step 1: Load emails. INBOX in its sections, or as one list (its type).
    void get().loadEmails(folderId);

    // Step 2: check the server for updates, without waiting for it.
    if (selectedFolder) void syncOpenedFolders(get, [selectedFolder.path]);
  },

  loadFolders: async () => {
    set({ loadingFolders: true });
    try {
      const result = await window.electronAPI.folders.list();
      set({ foldersUnreadable: !result.success });
      if (result.success && result.data) {
        const before = get().folders ?? [];
        set({ folders: result.data });
        // A label knows its folders on the server, which may have come or gone.
        if ((get().labels ?? []).some((label) => label.syncedToServer) && folderPathsKey(before) !== folderPathsKey(result.data)) void get().loadLabels();
        // The account's Spam/Junk folders by their special-use, whatever they
        // are called — so mail in them never counts as a trusted sender's.
        noteAccountFolders(get().activeAccountId, result.data);

        const currentSelectedId = get().selectedFolderId;
        const currentVirtual = get().selectedVirtualFolder;
        const currentSnoozed = get().viewingSnoozed;
        const currentAICategory = get().viewingAICategory;
        // The open folder was here before and is gone from the server now: another program deleted it.
        const isOpenFolderGone = before.some((f) => f.id === currentSelectedId) && !result.data.some((f: { id: string }) => f.id === currentSelectedId);
        if ((isOpenFolderGone || !currentSelectedId) && !currentVirtual && !currentSnoozed && !currentAICategory && result.data.length > 0) {
          const inbox = findInboxFolder(result.data);
          if (inbox) {
            get().selectFolder(inbox.id);
          }
        }
      }
    } catch (error) {
      log.error('Failed to load folders:', errorDiagnostic(error));
    } finally {
      set({ loadingFolders: false });
    }
  },

  setEmails: (emails) => set({ emails }),

  selectEmail: (emailId) => {
    const currentId = get().selectedEmailId;
    if (!emailId) set({ highlightedEmailId: rowOfOpenMail(get()) });
    const { selectedFolderId, selectedVirtualFolder, viewingSnoozed, viewingAICategory, searchQuery, folders } = get();
    const folderName = selectedFolderId ? folders.find(f => f.id === selectedFolderId)?.path : null;
    // `AI:category`, never the slug: a custom category's slug is made from the
    // name the user typed. Built-in views (virtual folders, snoozed) are ours.
    // A folder or label the user named is written as its label (log-labels).
    const virtual = selectedVirtualFolder?.startsWith('label:') ? labelLogLabel(selectedVirtualFolder.slice('label:'.length)) : selectedVirtualFolder;
    const view = viewingAICategory ? 'AI:category' : virtual || (viewingSnoozed ? 'snoozed' : folderName ? folderLogLabel(folderName) : 'unknown');
    // `search=set`, never the query: it is what the user typed, and this line
    // repeats on every email opened while a search is active.
    log.info(`[View] selectEmail id=${emailId ? emailId.substring(0, 12) + '...' : 'null'}, view=${view}${searchQuery ? ', search=set' : ''}, pool=${get().emails.length} emails`);
    const email = get().emails.find((e) => e.id === emailId)
      || get().searchResults.find((e) => e.id === emailId);
    // Stale-thread flash fix: threadEmails still holds the PREVIOUS
    // thread until loadThread resolves, so the detail pane briefly
    // rendered the old thread's subject/content for the new selection.
    // When the selection resolves to a DIFFERENT thread, clear
    // threadEmails synchronously in the same set() as the selection.
    // Same-thread selections (clicking another email in the open
    // thread) keep threadEmails so the pane doesn't blank out; if the
    // email can't be resolved here (not in emails/searchResults — no
    // loadThread either), leave threadEmails alone because the hook's
    // selectedEmail lookup may be falling back to it.
    const loadedThreadId = get().threadEmails[0]?.threadId;
    const clearStaleThread =
      email && get().threadEmails.length > 0 && email.threadId !== loadedThreadId
        ? { threadEmails: [] as EmailRecord[], pendingThreadEmailIds: [] as string[] }
        : {};
    // Route thread-load / body-fetch / actions to the open email's own account
    // (unified view rows can belong to a non-active account). Null for
    // single-account/normal views → the active account.
    const viewAccountId = email?.accountId ?? null;
    if (currentId !== emailId) {
      set({ selectedEmailId: emailId, manuallyMarkedUnreadId: null, failedBodies: new Set(), viewAccountId, ...clearStaleThread });
    } else {
      set({ selectedEmailId: emailId, failedBodies: new Set(), viewAccountId, ...clearStaleThread });
    }
    if (email && email.threadId) {
      get().loadThread(email.threadId);
    } else if (email && hasTag(email.tags, WAS_SNOOZED_TAG)) {
      get().noteReturnedMailOpened([email.id]);
    }
  },

  loadEmails: async (folderId) => {
    // Asked for a folder that was left meanwhile: the list on screen has its own read.
    if (folderId === get().selectedFolderId) await openListView(get, set);
  },

  loadMoreEmails: async () => {
    const { emailsOffset, emailsPage, loadingMoreEmails, viewingAICategory } = get();
    if (loadingMoreEmails) return;
    // Every list is turned page by page, never grown. Only a category still grows.
    if (!viewingAICategory) {
      await get().goToEmailPage(emailsPage + 1);
      return;
    }

    const viewKey = emailListViewKey(get());
    const PAGE_SIZE = getPageSizeForState(get());
    set({ loadingMoreEmails: true });
    try {
      const result = await readCategoryPage(get(), viewingAICategory, { limit: PAGE_SIZE, offset: emailsOffset, knownTotal: get().emailsTotal });
      if (emailListViewKey(get()) !== viewKey) return;
      if (result && result.emails.length > 0) {
        const currentEmails = get().emails;
        const existingIds = new Set(currentEmails.map((e) => e.id));
        set({
          emails: [...currentEmails, ...result.emails.filter((e) => !existingIds.has(e.id))],
          emailsOffset: emailsOffset + PAGE_SIZE,
          hasMoreEmails: result.hasMoreEmails,
        });
      } else if (result) {
        set({ hasMoreEmails: false });
      }
    } catch (error) {
      log.error('more AI category emails could not be loaded', errorDiagnostic(error));
    } finally {
      set({ loadingMoreEmails: false });
    }
  },

  /**
   * Gmail-style discrete pagination: jump to `page` (0-based) and REPLACE the
   * visible rows with just that page — never append, so the DOM never holds more
   * than one page. Every list is read by `openListPage`; an AI category here, by
   * the query of its tab. The sections of an inbox page on their own
   * (`goToSectionPage`).
   */
  goToEmailPage: async (page) => {
    if (page < 0 || get().loadingMoreEmails) return;
    const { viewingAICategory } = get();
    if (!viewingAICategory) {
      await openListPage(get, set, page);
      return;
    }
    const viewKey = emailListViewKey(get());
    const PAGE_SIZE = getPageSizeForState(get());
    const offset = page * PAGE_SIZE;
    const seq = ++pageReadSeq;
    set({ loadingMoreEmails: true });
    try {
      // The category total is invariant across pages, so fetch it only on page 0
      // (first open) or when it's been invalidated to 0 (e.g. after a delete) and
      // reuse it while paging — mirrors the section view's needCount pattern, and
      // uses the category predicate, including a retained inbox quick-filter.
      const result = await readCategoryPage(get(), viewingAICategory, {
        limit: PAGE_SIZE, offset, knownTotal: page === 0 ? 0 : get().emailsTotal,
      });
      if (emailListViewKey(get()) !== viewKey) return;
      const problem = inboxProblemPatch(get(), [result]);
      // Mail that could not be read is not an empty category: the rows stay.
      if (!result) {
        set(problem);
        return;
      }
      const { emails, total, hasMoreEmails } = result;
      set({ ...problem, emails, emailsPage: page, emailsOffset: offset + threadRowCount(emails), hasMoreEmails, emailsTotal: total });
    } catch (error) {
      log.error('goToEmailPage failed', errorDiagnostic(error));
    } finally {
      if (seq === pageReadSeq) set({ loadingMoreEmails: false });
    }
  },

  // Gmail: click a section's "X–Y of Z" count → open that section's filter as a
  // full paginated page (the flat Paginator). Section data stays loaded so
  // closing restores the sectioned inbox instantly.
  openSectionFullPage: async (filter, label) => {
    set({
      viewingSection: filter, viewingSectionLabel: label,
      viewingSectionPageSize: SECTION_FULL_PAGE_SIZE,
      emails: [], emailsPage: 0, emailsTotal: 0, hasMoreEmails: false,
      selectedEmailId: null, viewAccountId: null, highlightedEmailId: null,
    });
    await openListPage(get, set, 0);
  },

  closeSectionFullPage: async () => {
    // Restore the sectioned inbox rows from the still-loaded section data, and
    // read them again: they were not refreshed behind the full page.
    set({
      viewingSection: null, viewingSectionLabel: null, emailsPage: 0, emailsTotal: 0,
      emails: flattenSectionEmails(sectionDataInScope(get())),
    });
    await get().loadAllSections();
  },

  // Re-read one row from the DB and swap it into every place the renderer
  // holds it (flat list + sectioned inbox). The merge itself lives in the
  // shared pure helper so the realtime batch flush can fold hundreds of rows
  // into a single set() using exactly the same semantics.
  loadEmail: async (emailId) => {
    try {
      const result = await window.electronAPI.emails.get(emailId, get()._accountIdFor(emailId));
      if (!result.success || !result.data) return;
      const patch = buildEmailReplacementPatch(get(), new Map([[emailId, result.data as any]]));
      if (patch) set(patch as any);
    } catch (error) {
      log.warn('could not read an email again', errorDiagnostic(error));
    }
  },

  loadThread: async (threadId, { quiet = false } = {}) => {
    const seq = ++threadLoadSeq;
    const selectedAtStart = get().selectedEmailId;
    const ownerAtStart = get().viewAccountId ?? get().activeAccountId ?? null;
    if (!quiet) set({ loadingThread: true });
    try {
      // Unified view: read the thread from the open email's own account DB.
      const accountId = get().viewAccountId ?? undefined;
      const deletedIn = openDeletedFolder(get());
      const result = await window.electronAPI.emails.getThread(threadId, accountId, ...(deletedIn ? [deletedIn] : []));
      // A newer loadThread (or a newer selection) began while we awaited —
      // discard this stale result so it can't overwrite the current thread.
      if (seq !== threadLoadSeq || get().selectedEmailId !== selectedAtStart
        || (get().viewAccountId ?? get().activeAccountId ?? null) !== ownerAtStart) return;
      if (result.success && result.data) {
        // Belt-and-suspenders (backend getByThread already excludes these, but
        // for a thread opened from Trash or Spam, of which it sends only what is there):
        // drop trashed/junked copies — by the SAME folder list the membership
        // predicate uses (`isDeletedOrJunkCopy`: the account's own, Gmail's `[Gmail]/Trash`,
        // Outlook's `Deleted Items` and `Junk Email` included, which a
        // hand-written `|Trash|`/`|Spam|`/`|Junk|` check missed) — and empty
        // unsent drafts (one that holds only a file is not empty), so a message the user deleted can't reappear in the
        // conversation. Drafts themselves are KEPT: they are not messages
        // (useEmailDetail's `conversationMembers` leaves them out of every
        // view), but the reply box is seeded from them.
        const raw = result.data as EmailRecord[];
        // The ONE draft predicate: a Sent copy that kept a stale `|draft|` tag
        // is the reader's reply, kept even before its body has downloaded.
        const folders = conversationFoldersOf(get().folders);
        const withoutBlankDrafts = raw.filter((e) =>
          !(isDraftRow(e.tags, folders) && !e.hasAttachments && !(e.cleanBody || '').trim() && !(e.rawBody || '').trim()));
        // Another account's Trash (All Inboxes) is not known here; main has left it out.
        const own = !accountId || accountId === get().activeAccountId ? folders : null;
        const cleaned = withoutBlankDrafts.filter((e) => !isDeletedOrJunkCopy(e.tags, own));
        // If no MESSAGE survived, the whole conversation is Trash/Spam/Junk
        // (e.g. viewing the Junk folder) — keep those copies rather than
        // collapsing the conversation to nothing. "No message", not "no row":
        // a draft reply alone is not a conversation, and counting it here hid
        // the junked thread it answers. The same all-junk rule as
        // `conversationMembers`.
        const holdsMessage = cleaned.some((e) => !isDraftRow(e.tags, folders));
        const threadEmails = holdsMessage
          ? cleaned
          : withoutBlankDrafts.length > 0 ? withoutBlankDrafts : raw;
        // A fresh thread load includes every message, so any queued "new
        // message" banner for this thread is now consumed — clear it.
        set({
          threadEmails,
          // The account whose database these rows came from, stamped WITH
          // them: the AI split cache is keyed by thread id, and the same id
          // exists in every account, so its IPC must name this account.
          threadAccountId: accountId ?? get().activeAccountId ?? null,
          ...(get().pendingThreadEmailIds.length > 0 ? { pendingThreadEmailIds: [] } : {}),
        });
        get().noteReturnedMailOpened(threadEmails.filter((e) => hasTag(e.tags, WAS_SNOOZED_TAG)).map((e) => e.id));
      }
    } catch (error) {
      if (seq !== threadLoadSeq) return;
      log.error('Failed to load thread:', errorDiagnostic(error));
    } finally {
      // Only the latest load owns the spinner — a stale load resolving late
      // must not clear it while the current thread is still loading.
      if (seq === threadLoadSeq) set({ loadingThread: false });
    }
  },

  // The open reading pane is snapshotted by loadThread and never live-appends,
  // so a message that arrives via IMAP IDLE into the thread the user is
  // currently reading would silently go unshown until they reopen it. On each
  // 'new' event we resolve the arriving email's thread and, if it matches the
  // open one, queue it for the "new message" banner rather than injecting it
  // into what the user is mid-read on.
  noteNewEmailForOpenThread: async (emailId, accountId) => {
    if (!emailId) return;
    const { selectedEmailId, threadEmails, pendingThreadEmailIds } = get();
    const openThreadId = threadEmails[0]?.threadId;
    // No thread open, or already visible / already queued — nothing to do.
    if (!selectedEmailId || !openThreadId) return;
    // A thread opened from All Inboxes can be another account's, and the same
    // thread id is in both: only that account's own mail belongs in it.
    const { threadAccountId, activeAccountId } = get();
    const owner = accountId ?? activeAccountId;
    if (threadAccountId && owner && threadAccountId !== owner) return;
    if (threadEmails.some((e) => e.id === emailId)) return;
    if (pendingThreadEmailIds.includes(emailId)) return;

    try {
      const result = await window.electronAPI.emails.get(emailId, accountId);
      if (!result.success || !result.data) return;
      const arrived = result.data as EmailRecord;
      if (arrived.threadId !== openThreadId) return;
      // A draft is not a new message: saving a reply into the open thread (or
      // the AI drafter doing it) must not raise "New message in this
      // conversation" over the draft the reader is typing. Same predicate the
      // thread view excludes drafts by, with this account's folders so an
      // IMAP-synced `|INBOX.Drafts|` draft is recognised too.
      if (isDraftRow(arrived.tags, conversationFoldersOf(get().folders))) return;

      // Re-check after the async gap: the user may have navigated to another
      // thread, or the message may have been folded in by a concurrent load.
      const s = get();
      if (s.threadEmails[0]?.threadId !== openThreadId || s.threadAccountId !== threadAccountId) return;
      if (s.threadEmails.some((e) => e.id === emailId)) return;
      if (s.pendingThreadEmailIds.includes(emailId)) return;
      set({ pendingThreadEmailIds: [...s.pendingThreadEmailIds, emailId] });
    } catch (error) {
      log.warn(`noteNewEmailForOpenThread failed for ${emailId}`, errorDiagnostic(error));
    }
  },

  // "Show" on the banner: re-fetch the open thread so the queued messages fold
  // in (loadThread clears pendingThreadEmailIds on success).
  showPendingThreadMessages: async () => {
    const openThreadId = get().threadEmails[0]?.threadId;
    if (!openThreadId) {
      set({ pendingThreadEmailIds: [] });
      return;
    }
    // Quiet: the reader may be writing an answer below the conversation.
    await get().loadThread(openThreadId, { quiet: true });
  },

  // "Ignore" on the banner: drop the queue without loading. The messages are
  // untouched in the DB and re-appear the next time the thread is opened.
  dismissPendingThreadMessages: () => {
    if (get().pendingThreadEmailIds.length > 0) set({ pendingThreadEmailIds: [] });
  },

  // All Email is always one list, whatever the inbox type: the sections, and what
  // is unread in them, are asked of an INBOX.
  loadAllEmails: () => openVirtualList(get, set, 'virtual-all'),
  loadImportantEmails: () => openVirtualList(get, set, 'virtual-important'),
  loadStarredEmails: () => openVirtualList(get, set, 'virtual-starred'),

  refreshVirtualFolder: async (type) => {
    if (get().selectedVirtualFolder === `virtual-${type}`) await refreshListView(get, set);
  },

  clearVirtualFolder: () => set({ selectedVirtualFolder: null }),

  selectUnifiedInbox: () => {
    // Inbox over every account shown in All Inboxes: the same sections, order and
    // paging as one account's Inbox, read for another scope (inbox-scope.ts).
    // Chosen again while it is on screen, it stays as it is, as a folder does.
    const view = { selectedVirtualFolder: ALL_INBOXES, selectedFolderId: null };
    if (isViewOpen(get(), view)) {
      void showSectionsFromStart(get, set);
      return;
    }
    clearCategoryBadgeCache();
    const next = { ...NOTHING_OVER_THE_LIST, ...view };
    // The sections of one account's Inbox are never shown as those of all.
    set({ ...next, ...keptSectionsPatch(get(), next) });
    void openListView(get, set);
  },

  refreshUnreadSummary: async () => {
    try {
      const accountIds = get().accounts.map((a) => a.id);
      if (accountIds.length === 0) return;
      const res = await window.electronAPI.accounts.unreadSummary(accountIds);
      if (res?.success && res.data) {
        const map: Record<string, number> = {};
        for (const { accountId, unread } of res.data) map[accountId] = unread;
        set({ accountUnread: map });
      }
    } catch (error) {
      log.error('Failed to refresh unread summary:', errorDiagnostic(error));
    }
  },

  noteBackgroundRefusal: (accountId, code) => markBackgroundAccount(set, get, accountId, code),

  runBackgroundSyncCycle: async () => {
    /**
     * Mark or unmark an account from its background sync's result: a refusal —
     * made before any credential was sent (CASA M-5 / 4.1.2), or the server not
     * accepting the sign-in — marks it with why, any other attempt that ran
     * unmarks it (it connected, or now fails for another reason), and a skipped
     * one (asleep, backing off, on screen) changes nothing. Without the mark, an
     * account set to None for a remote server, or one whose password was changed
     * elsewhere, just stopped receiving mail, its badge frozen, with nothing on
     * screen saying why until the user switched to it. A failure that is no
     * verdict on the password (the network is down) leaves a rejected one marked.
     */
    const markFromResult = (accountId: string, res: Awaited<ReturnType<typeof window.electronAPI.accounts.backgroundSync>> | undefined) => {
      if (!res || res.data?.skipped) return;
      if (res.success) markBackgroundAccount(set, get, accountId, null);
      else if (isBackgroundRefusal(res.code)) markBackgroundAccount(set, get, accountId, res.code);
      else if (get().backgroundSecurityRefusals?.[accountId] !== FAILURE_CODES.AUTH_REFUSED) markBackgroundAccount(set, get, accountId, null);
    };
    if (bgSyncRunning) return; // don't overlap with a still-running cycle
    const { accounts, activeAccountId } = get();
    // Opted-in, non-active accounts only — the active one drives its own IDLE.
    const targets = accounts.filter((a) => a.id !== activeAccountId && a.backgroundSync !== false);
    if (targets.length === 0) return;

    bgSyncRunning = true;
    log.info('[TierB] cycle start — targets:', targets.map((a) => accountLogLabel(a.id)));
    try {
      // Serial: one account at a time to avoid a connection storm (up to 10
      // accounts). Each is isolated so one failure never stops the rest.
      for (const acct of targets) {
        try {
          const res = await window.electronAPI.accounts.backgroundSync({ accountId: acct.id, config: acct.imapConfig });
          // The outcome's shape only: an error's text can name the server.
          log.info('[TierB] backgroundSync for', accountLogLabel(acct.id), '→', { success: !!res?.success, skipped: !!res?.data?.skipped, code: res?.code ?? null });
          if (res?.success && res.data) {
            set({ accountUnread: { ...get().accountUnread, [acct.id]: res.data.unread } });
          }
          markFromResult(acct.id, res);
        } catch (e) {
          log.warn('[TierB] backgroundSync failed for', accountLogLabel(acct.id), errorDiagnostic(e));
        }
      }
      // If the merged view is open, refresh it so newly-synced mail appears.
      if (get().selectedVirtualFolder === ALL_INBOXES) {
        const category = get().viewingAICategory;
        if (category) await get().loadAICategoryEmails(category);
        else await get().refreshInboxView();
      }
      // Recompute every account's unread badge from LOCAL folder counts (no IMAP
      // needed, so it's accurate even when an account's background IMAP sync
      // failed or ran only while now-moved mail was still in the inbox). This
      // clears stale "All Inboxes: N" badges — e.g. mail that arrived unread and
      // was later read or spam-filtered but left the count stuck.
      await get().refreshUnreadSummary();
    } finally {
      bgSyncRunning = false;
    }
  },

  loadSnoozedEmails: async () => {
    log.info('[View] Selected: Snoozed');
    // Before the view changes: it lists the accounts of the one it is opened from.
    const snoozedInAllInboxes = snoozedAccountIds(get()) !== null;
    set({ ...NOTHING_OVER_THE_LIST, viewingSnoozed: true, snoozedInAllInboxes, selectedFolderId: null, selectedVirtualFolder: null, emails: [] });
    await openListView(get, set);
  },

  clearSnoozedView: () => set({ viewingSnoozed: false }),

  // Outbox is a virtual view (the send-queue, not a real folder). Modeled as a
  // selectedVirtualFolder value so every folder/snooze/AI switch auto-clears it
  // via their existing `selectedVirtualFolder: null` resets.
  showOutbox: () => set({
    selectedVirtualFolder: 'virtual-outbox',
    selectedFolderId: null,
    selectedEmailId: null, viewAccountId: null,
    highlightedEmailId: null,
    viewingSnoozed: false,
    viewingAICategory: null,
    searchQuery: '',
    searchResults: [],
    searchInterpretation: null,
    viewingSection: null, viewingSectionLabel: null, viewingSectionPageSize: SECTION_FULL_PAGE_SIZE,
  }),

  // Same virtual-view shape as Outbox, so the same resets clear it.
  showFollowUps: () => set({
    selectedVirtualFolder: 'virtual-follow-ups',
    selectedFolderId: null,
    selectedEmailId: null, viewAccountId: null,
    highlightedEmailId: null,
    viewingSnoozed: false,
    viewingAICategory: null,
    searchQuery: '',
    searchResults: [],
    searchInterpretation: null,
    viewingSection: null, viewingSectionLabel: null, viewingSectionPageSize: SECTION_FULL_PAGE_SIZE,
  }),

  // selectEmail only loads a thread whose email is in the visible list; a
  // follow-up's sent message usually isn't, so this goes by thread id.
  openThread: (emailId, threadId, accountId) => {
    const current = get();
    const loadedOwner = current.threadAccountId ?? current.threadEmails[0]?.accountId
      ?? current.viewAccountId ?? current.activeAccountId ?? null;
    const sameThread = current.threadEmails[0]?.threadId === threadId
      && loadedOwner === (accountId ?? current.activeAccountId ?? null);
    set({
      selectedEmailId: emailId,
      manuallyMarkedUnreadId: null,
      failedBodies: new Set(),
      viewAccountId: accountId && accountId !== get().activeAccountId ? accountId : null,
      ...(sameThread ? {} : { threadEmails: [] as EmailRecord[], pendingThreadEmailIds: [] as string[] }),
    });
    get().loadThread(threadId);
  },

  loadLabels: async () => {
    try {
      const res = await window.electronAPI.labels.list();
      if (res.success && res.data) set({ labels: res.data });
    } catch (err) {
      log.error('loadLabels failed:', errorDiagnostic(err));
    }
  },

  // Toggle a label on an email: optimistically patch the tag across every view
  // (flat list, thread, search, and sectionData) then persist via IPC. What
  // main did not do is taken back on screen, and it says why.
  setEmailLabel: async (emailId, label, on) => {
    const name = label.trim();
    if (!name) return;
    let changed = false;
    const patchTags = (put: boolean) => {
      const patchRows = (rows: EmailRecord[]) => rows.map((row) => {
        if (row.id !== emailId || hasTag(row.tags, name) === put) return row;
        changed = true;
        return { ...row, tags: put ? addTag(row.tags || '||', name) : removeTag(row.tags, name) };
      });
      const { emails, threadEmails, searchResults, sectionData } = get();
      set({
        emails: patchRows(emails),
        threadEmails: patchRows(threadEmails),
        searchResults: patchRows(searchResults),
        sectionData: Object.fromEntries(Object.entries(sectionData ?? {}).map(([id, section]) => {
          if (!section?.emails?.some((row) => row.id === emailId)) return [id, section];
          const rows = patchRows(section.emails);
          return [id, { ...section, emails: rows, threads: buildThreads(rows) }];
        })),
      });
    };
    const accountId = get()._accountIdFor(emailId);
    patchTags(on);
    const answer = await window.electronAPI.labels.setOnEmail(emailId, name, on, accountId).catch((error: unknown) => {
      log.error('setEmailLabel failed:', errorDiagnostic(error));
      return { success: false, error: undefined };
    });
    if (answer.success) return;
    if (changed) patchTags(!on);
    showActionNotice(answer.error || 'Could not change the label on this email.');
  },

  saveLabel: async (id, updates) => {
    const before = get().labels;
    const answer = await window.electronAPI.labels.update(id, updates).catch((error: unknown) => {
      log.warn('a label could not be saved:', errorDiagnostic(error));
      return { success: false, error: undefined, notice: undefined };
    });
    await get().loadLabels();
    if (!answer.success) return { success: false, error: answer.error || 'Could not save the label. Try again.' };

    // Main renamed it on the mail, and the labels under it with it. The rows on
    // screen, and the label that is open, follow. The old name stays on them
    // here: it can be a folder's, too, and as a label it is not shown any more.
    const after = new Map(get().labels.map((label) => [label.id, label.name]));
    const renamed = before.flatMap((label) => {
      const now = after.get(label.id);
      return now && now !== label.name ? [{ label, name: label.name, now }] : [];
    });
    if (renamed.length === 0) return answer;
    const { activeAccountId, emails, threadEmails, searchResults, sectionData, selectedVirtualFolder } = get();
    const rename = (rows: EmailRecord[]) => rows.map((row) => {
      if (row.accountId && row.accountId !== activeAccountId) return row;
      const tags = renamed.reduce((list, { label, now }) => (isUnderLabel(list, label) ? addTag(list, now) : list), row.tags || '||');
      return tags === row.tags ? row : { ...row, tags };
    });
    set({
      emails: rename(emails), threadEmails: rename(threadEmails), searchResults: rename(searchResults),
      sectionData: Object.fromEntries(Object.entries(sectionData).map(([key, section]) => {
        const rows = rename(section.emails);
        return [key, { ...section, emails: rows, threads: buildThreads(rows) }];
      })),
    });
    const open = renamed.find(({ name }) => selectedVirtualFolder === `${LABEL_VIEW_PREFIX}${name}`);
    if (open) get().showLabel(open.now);
    return answer;
  },

  // Show all emails under a label, and as with a folder that is opened, look for
  // mail that came into its folder on the server.
  showLabel: (label) => {
    void openVirtualList(get, set, `${LABEL_VIEW_PREFIX}${label}`);
    void syncOpenedFolders(get, openLabelFolders(get()));
  },

  clearSectionData: () => set({ sectionData: {}, sectionScope: null, sectionLoading: new Set() }),

  loadSectionEmails: (sectionId) => goToSectionPage(get, set, sectionId, 0),
  loadMoreSectionEmails: (sectionId) => loadMoreSectionEmails(get, set, sectionId),
  goToSectionPage: (sectionId, page) => goToSectionPage(get, set, sectionId, page),
  loadAllSections: () => loadAllSections(get, set),
  refreshInboxView: () => refreshListView(get, set),

  _reloadCurrentView: async () => {
    // Clear category badge cache so badges refresh with latest data
    clearCategoryBadgeCache();
    // A search owns its own results and pagination, even when scoped to a
    // category. A category-only view, however, must re-read its CURRENT page:
    // background categorization already changed its badges, and leaving the
    // old rows in place showed Promotions mail under Needs Response.
    const { viewingAICategory, searchQuery } = get();
    if (searchQuery) return;
    if (viewingAICategory) await get().loadAICategoryEmails(viewingAICategory);
    // Every other list by its own query, so no other mail comes into it. The
    // sections begin at their newest mail, unless a mail that was opened from a
    // later page covers them.
    else {
      if (!get().selectedEmailId) set(sectionsFromStart(get()));
      await get().refreshInboxView();
    }
  },

  fetchEmailBody: async (emailId) => {
    const { loadingBodies, failedBodies, emails, threadEmails, searchResults } = get();

    if (loadingBodies.has(emailId)) {
      log.debug('fetchEmailBody: already loading', emailId);
      return;
    }
    if (failedBodies.has(emailId)) {
      log.debug('fetchEmailBody: previously failed, skipping', emailId);
      return;
    }

    const email = emails.find(e => e.id === emailId)
      || threadEmails.find(e => e.id === emailId)
      || searchResults.find(e => e.id === emailId);

    // Cached bodies can still owe file metadata, including older Sent mirrors
    // whose attachment flag was incorrectly hardcoded to false.
    const needsAttachmentMeta = needsAttachmentMetadata(email);
    if (email?.rawBody && !needsAttachmentMeta) {
      log.debug('fetchEmailBody: body already exists', emailId);
      return;
    }

    log.debug('fetchEmailBody: fetching body for', emailId);

    const newLoadingBodies = new Set(loadingBodies);
    newLoadingBodies.add(emailId);
    set({ loadingBodies: newLoadingBodies });

    try {
      // Route to the email's own account (unified view) so the body is fetched
      // from the right DB/engine, not the active one.
      const accountId = email?.accountId ?? get().viewAccountId ?? undefined;
      const result = await window.electronAPI.emails.fetchBody(emailId, accountId);

      if (result.success && result.data && result.data.rawBody !== undefined) {
        const state = get();
        const updates: any = {};

        const emailIndex = state.emails.findIndex(e => e.id === emailId);
        if (emailIndex !== -1) {
          const newEmails = [...state.emails];
          newEmails[emailIndex] = { ...newEmails[emailIndex], ...result.data };
          updates.emails = newEmails;
        }

        const threadIndex = state.threadEmails.findIndex(e => e.id === emailId);
        if (threadIndex !== -1) {
          const newThreadEmails = [...state.threadEmails];
          newThreadEmails[threadIndex] = { ...newThreadEmails[threadIndex], ...result.data };
          updates.threadEmails = newThreadEmails;
        }

        const searchIndex = state.searchResults.findIndex(e => e.id === emailId);
        if (searchIndex !== -1) {
          const newSearchResults = [...state.searchResults];
          newSearchResults[searchIndex] = { ...newSearchResults[searchIndex], ...result.data };
          updates.searchResults = newSearchResults;
        }

        // Sectioned inbox renders from sectionData — patch it so the fetched
        // body shows in the visible section rows (not just the flat `emails`).
        const nextSectionData = mergeBodyIntoSectionData(state.sectionData, new Map([[emailId, result.data]]));
        if (nextSectionData) updates.sectionData = nextSectionData;

        if (Object.keys(updates).length > 0) {
          set(updates);
          log.debug('fetchEmailBody: updated email with body', emailId);
        }
      } else {
        // A body fetch can fail because the message was deleted OR MOVED on the
        // server, OR for a transient reason (timeout, queue full, connection blip).
        // We must NOT act destructively here. The old code called emails.delete() —
        // a permanent local hard-delete AND a server EXPUNGE — whenever the error
        // text merely contained 'not found' / 'deleted' / 'moved'. A transient
        // error, or a genuine MOVE (the message still exists in another folder),
        // then permanently destroyed live mail. Instead: mark the body as failed
        // (stops the retry loop) and, only if it looks gone, let the GUARDED
        // deletion reconcile confirm and remove it — that path has the empty-list /
        // mass-deletion ratio / unlink-or-delete safety nets this one lacks.
        // Main decides both from the error and sends them as flags; the
        // sentence beside them is never read for a decision.
        const retryable = isRetryableBodyFetchAnswer(result);
        const looksGone = mayBeGoneFromServer(result);
        if (retryable) {
          log.warn(`fetchEmailBody: no answer yet, will allow retry ${emailId}`);
        } else {
          log.warn(`fetchEmailBody: body unavailable (${looksGone ? 'maybe removed on server' : 'transient'}) — marking failed, NOT deleting ${emailId}${result.code ? ` (${result.code})` : ''}`);
        }
        if (!retryable) {
          set({ failedBodies: withFailedBody(get().failedBodies, emailId) });
        }
        // If it genuinely vanished from this folder, the guarded folder sync will
        // reconcile it safely (and emit a per-email deleted event) — never a blind
        // expunge triggered by a single failed body fetch.
        if (looksGone && !retryable) {
          const folderId = get().selectedFolderId;
          const folderPath = folderId ? get().folders.find((f: any) => f.id === folderId)?.path : undefined;
          get().syncEmails({ ...(folderPath ? { folders: [folderPath] } : {}), automatic: true }).catch(() => {});
        }
      }
    } catch (error) {
      // The handler answers every failure; a throw here is the IPC call itself
      // failing, so there are no flags to read. Park it like any unexplained
      // failure, which stops a retry loop for this session.
      log.warn(`fetchEmailBody: the request failed, marking as failed to prevent retry loop ${emailId}`, errorDiagnostic(error));
      set({ failedBodies: withFailedBody(get().failedBodies, emailId) });
    } finally {
      const currentLoadingBodies = get().loadingBodies;
      const updatedLoadingBodies = new Set(currentLoadingBodies);
      updatedLoadingBodies.delete(emailId);
      set({ loadingBodies: updatedLoadingBodies });
    }
  },

  fetchBodiesForVisibleEmails: async (emailIds) => {
    const { loadingBodies, failedBodies, emails, threadEmails, searchResults } = get();

    const rowById = (emailId: string) => emails.find(e => e.id === emailId)
      || threadEmails.find(e => e.id === emailId)
      || searchResults.find(e => e.id === emailId);
    const emailsNeedingBodies = emailIds.filter(emailId => {
      if (loadingBodies.has(emailId)) return false;
      if (failedBodies.has(emailId)) return false;
      return !rowById(emailId)?.rawBody;
    });

    if (emailsNeedingBodies.length === 0) {
      return;
    }

    log.debug(`fetchBodiesForVisibleEmails: ${emailsNeedingBodies.length} emails need bodies`);

    const newLoadingBodies = new Set(loadingBodies);
    emailsNeedingBodies.forEach(id => newLoadingBodies.add(id));
    set({ loadingBodies: newLoadingBodies });

    try {
      // The rows of All Inboxes name their account; their ids are in no other database.
      const byAccount = new Map<string | undefined, string[]>();
      for (const id of emailsNeedingBodies) {
        const accountId = rowById(id)?.accountId;
        byAccount.set(accountId, [...(byAccount.get(accountId) ?? []), id]);
      }
      const results = await Promise.all([...byAccount].map(([accountId, ids]) => window.electronAPI.emails.fetchBodiesBatch(ids, accountId)));
      log.debug('fetchBodiesBatch done, count:', results.reduce((sum, result) => sum + (result.data?.length ?? 0), 0));

      const failed = results.filter((result) => !result.success).length;
      if (failed > 0) log.warn(`fetchBodiesForVisibleEmails: ${failed} of ${results.length} batches failed`);
    } catch (error) {
      log.error('fetchBodiesForVisibleEmails failed:', errorDiagnostic(error));
    } finally {
      // What came of it is with the listener by now (App, `body:fetched`): shown before
      // these rows stop counting as loading.
      get().showStoredBodies();

      const currentLoadingBodies = get().loadingBodies;
      const updatedLoadingBodies = new Set(currentLoadingBodies);
      emailsNeedingBodies.forEach(id => updatedLoadingBodies.delete(id));
      set({ loadingBodies: updatedLoadingBodies });
    }
  },
});
