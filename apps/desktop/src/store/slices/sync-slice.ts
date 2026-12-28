import type { RealtimeEvent } from '@sarvinbox/core';
import { sentFolderPathsOf } from '@sarvinbox/core/conversation-membership';
import { errorDiagnostic, failureCause } from '@sarvinbox/core/error-diagnostic';
import { isSentMailFolder } from '@sarvinbox/core/folder-mapping';
import { folderLogLabel } from '@sarvinbox/core/log-labels';
import { setFieldNamesForLog } from '@sarvinbox/core/log-text';
import { createLogger } from '@sarvinbox/core/logger';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';
import pLimit from 'p-limit';

import { isNotConnected } from '../../components/connection-status';
import { clearCategoryBadgeCache } from '../../components/email-list/CategoryBadges';
import { findFolderByType } from '../../config/folder-mapping';
import { refreshEmailedAddresses } from '../../utils/remote-images';
import { buildThreads, threadRowCount } from '../../utils/thread-utils';
import { NOTHING_FETCHED, showActionNotice } from '../action-notice';
import {
  getMaxEmailsPerFolder,
  getBodyDownloadLimit,
  isFolderInView,
  findFolderPathById,
  decideSyncProgressRefresh,
  shouldAdoptSyncFolders,
} from '../helpers';
import { refreshListView } from '../inbox-loader';
import { ALL_INBOXES, hasInboxSections, isInboxView } from '../inbox-scope';
import { listRowsPatch, openLabelFolders } from '../list-rows';
import { pagedListOf } from '../paged-list';
import type { SyncSlice, SliceCreator } from '../types';

import { buildEmailReplacementPatch, selectLoadedEmailIds } from './emails-slice';

const log = createLogger('SyncSlice');

/** Main says it has no connection. False when it cannot be asked: then what is on screen stands. */
const mainHasNoConnection = async (): Promise<boolean> => {
  try {
    const answer = await window.electronAPI.imap.isConnected?.();
    return answer?.success === true && answer.data === false;
  } catch { return false; }
};

/**
 * Trailing window for coalescing IMAP realtime (IDLE) events.
 *
 * The server emits ONE event per message. A flag reconcile after the app was
 * asleep — or a "mark all read" done on the phone — therefore arrives as a
 * burst of hundreds of events within a second or two. Handling each one
 * individually meant one IPC round trip plus a whole-list `set()` (and so a
 * full buildThreads + list re-render) EACH, which froze the UI for seconds.
 *
 * We buffer instead and do one refresh pass per window. 350ms is long enough
 * to swallow a burst, short enough that a single real change (someone reading
 * a mail on their phone) still lands as "instant" to the eye.
 */
const REALTIME_COALESCE_MS = 350;

/**
 * Ceiling on how long a continuous stream can defer the flush. Without it a
 * steady trickle of events (each resetting the trailing timer) would starve
 * the UI of updates for the whole duration of the burst.
 */
const REALTIME_COALESCE_MAX_MS = 1_000;

/** Parallel `emails:get` round trips while re-reading flag-changed rows. */
const EMAIL_REFRESH_CONCURRENCY = 8;

/**
 * Consecutive sync failures before we tell the user mail isn't flowing. One
 * failure is often a transient blip (a single 60s op timeout on a busy server
 * that the reconnect ladder recovers from), so surfacing on the FIRST would
 * flicker; two-in-a-row means the server genuinely isn't serving this account.
 */
const SYNC_TROUBLE_STREAK = 2;

/** Whether a sync ended while some of the newest mail was still missing: a batch
 *  that could not be fetched, or a sync that was stopped. The bar must not say
 *  "Live" then; the next sync that gets everything clears it. */
export const leftMailOut = (answer: { incomplete?: boolean; timedOut?: boolean }): boolean =>
  answer.incomplete === true || answer.timedOut === true;

/**
 * Whether a sync answer is main's "a sync is already running" no-op rather
 * than a failure: told by its stable code, never by its words. Changed
 * deliberately (CASA 6.2.1): this used to look for "already in progress" in
 * `result.error`, which ties the window to the text of an error main may no
 * longer show.
 */
export function isSyncAlreadyRunning(result: { success: boolean; code?: string } | null | undefined): boolean {
  return !!result && !result.success && result.code === FAILURE_CODES.ALREADY_IN_PROGRESS;
}

/**
 * Above this many new arrivals in one window, fetch bodies through the batch
 * IPC (one round trip, main-side parallelism, batched store writes) instead of
 * one `fetchEmailBody` per id. Single arrivals — the common case — keep the
 * per-id path so their richer handling (deleted-on-server cleanup, failure
 * memoisation) is unchanged.
 */
const BODY_BATCH_THRESHOLD = 4;

/** A Sent folder: one of the account's `own`, or one named like it. */
const isSentPath = (path: string, own: readonly string[]): boolean => own.includes(path) || isSentMailFolder({ path });

/**
 * A Sent copy was stored: the account wrote to someone, possibly someone new,
 * and remote images "From trusted senders" should know before that person's
 * reply is opened. Re-read that account's correspondents — only then: an Inbox arrival
 * adds nobody, and each re-read is a scan of the account's sender stats.
 * (`refreshEmailedAddresses` also skips lists nobody has read, puts off the
 * re-read until trusted senders are switched on, and gathers a burst into one.)
 *
 * The active account's Sent folders come from its folder list (special-use,
 * any name) as well as by name; a background account's, whose list the
 * renderer does not hold, by name alone (core `isSentMailFolder`: the Sent
 * role or "sent" as a word of the path, either delimiter). Arrivals and
 * background-download folders (`staleFolders`, which a backfill of Sent also
 * reports) both count.
 */
function refreshEmailedAfterSent(get: StoreGet, pending: RealtimeBatch): void {
  const activeSent = sentFolderPathsOf(get().folders);
  if ([...pending.newByFolder.keys(), ...pending.staleFolders].some((path) => isSentPath(path, activeSent))) {
    refreshEmailedAddresses();
  }
  for (const [accountId, paths] of pending.backgroundNewFolders) {
    if ([...paths].some((path) => isSentPath(path, []))) refreshEmailedAddresses(accountId);
  }
}

/**
 * Can what this window changed be seen in the inbox that is open? The same
 * question for Inbox and All Inboxes: their own INBOX, the Sent folder (a reply
 * is part of its conversation's row), and a change whose folder is not known.
 * All Inboxes adds what happened in the other accounts.
 */
function changesOpenInbox(state: any, pending: RealtimeBatch, changedFolders: ReadonlySet<string>): boolean {
  if (pending.sawBackground && state.selectedVirtualFolder === ALL_INBOXES) return true;
  if (pending.deletedWithoutFolder || pending.newByFolder.has('')) return true;
  // A flag changed on mail past the loaded rows: it can move to another section.
  if (hasInboxSections(state) && pending.flaggedFolders.has('INBOX')) return true;
  const sent = sentFolderPathsOf(state.folders);
  return [...changedFolders].some((path) => path === 'INBOX' || isSentPath(path, sent));
}

/** The same question for every other list that is paged: one folder's mail, or a list over all folders. */
function changesOpenList(state: any, pending: RealtimeBatch, changedFolders: ReadonlySet<string>): boolean {
  if (pending.deletedWithoutFolder || pending.newByFolder.size > 0) return true;
  if (!state.selectedFolderId) return changedFolders.size > 0;
  return [...changedFolders, ...pending.countedFolders].some((path) => isFolderInView(state.folders, state.selectedFolderId, path));
}

/** Everything one coalescing window accumulated, in the order flush needs it. */
interface RealtimeBatch {
  /** true once anything at all was queued — flush is a no-op otherwise. */
  queued: boolean;
  /** ACTIVE-account arrivals, keyed by arrival folder ('' = folder unknown). */
  newByFolder: Map<string, Set<string>>;
  /** An arrival was seen on ANY account (drives All Inboxes/curated/badges). */
  sawNew: boolean;
  /** ACTIVE-account flag changes — rows to re-read from the DB. */
  flaggedIds: Set<string>;
  /** Flag changes of EVERY account: row -> the account it is of (none = the active one). */
  changedRows: Map<string, string | undefined>;
  /**
   * Folders the SERVER changed flags in (webmail read/unread/star), from the
   * per-email events. Their view query is now stale even though no row came or
   * went: rows may have stopped matching the active quick-filter, the filtered
   * totals moved, and rows beyond the loaded page may have started matching.
   * Re-queried once per window — but only when it could show (see the flush).
   */
  flaggedFolders: Set<string>;
  /**
   * Folders main-process reconciled WITHOUT per-email events — the non-INBOX
   * flag sweep (IDLE watches INBOX only). We don't know which rows moved, so
   * these are always re-queried.
   */
  staleFolders: Set<string>;
  /** A non-active account event was seen (badges + All Inboxes only). */
  sawBackground: boolean;
  /**
   * Folders whose numbers moved in the ACTIVE account, by main's own count: a
   * filter or the spam check put mail there (the event of its arrival names the
   * folder it came in by), or it was read or removed somewhere.
   */
  countedFolders: Set<string>;
  /** The same of a NON-active account's INBOX: its badge only, the list is not read again for a number. */
  countedBackground: boolean;
  /** Folders NON-active accounts received new mail in, by account — only to
   *  notice a Sent copy (see `refreshEmailedAfterSent`). */
  backgroundNewFolders: Map<string, Set<string>>;
  /** Their new mail: row -> account. Only a conversation open from All Inboxes asks for it. */
  backgroundArrivals: Map<string, string>;
  /** Deletions apply to every account: ids to drop, folders to re-check. */
  deletedIds: Set<string>;
  deletedFolders: Set<string>;
  /** A deletion arrived without a folder → fall back to the virtual merges. */
  deletedWithoutFolder: boolean;
  sawDeleted: boolean;
  /** Any event that can move a folder's unread/total count. */
  needFolders: boolean;
}

const createRealtimeBatch = (): RealtimeBatch => ({
  queued: false,
  newByFolder: new Map(),
  sawNew: false,
  flaggedIds: new Set(),
  changedRows: new Map(),
  flaggedFolders: new Set(),
  staleFolders: new Set(),
  countedFolders: new Set(),
  countedBackground: false,
  sawBackground: false,
  backgroundNewFolders: new Map(),
  backgroundArrivals: new Map(),
  deletedIds: new Set(),
  deletedFolders: new Set(),
  deletedWithoutFolder: false,
  sawDeleted: false,
  needFolders: false,
});

/** Is the list on screen one over every folder: All Email, Starred, Important, a label, Snoozed? */
const isListAcrossFolders = (state: any): boolean => !state.selectedFolderId && !isInboxView(state) && pagedListOf(state) !== null;

/**
 * Single source of truth for refreshing the visible view after new
 * emails land in the DB. Used by:
 *   • syncSingleFolder (manual sync, periodic poll)
 *   • handleRealtimeEvent ('new' event via IDLE)
 *   • any future caller that adds rows to the DB out-of-band
 *
 * The view shapes need different refresh strategies. Without this
 * dispatch, a sectioned inbox (Important / Starred / Everything else)
 * stays stale even after mergeNewEmails fires — because that view
 * reads from `sectionData`, not the flat `emails` array.
 *
 * All paths are smooth in-place merges (diff-and-prepend); no clear,
 * no flicker, scroll position + selected email + compose drawer stay
 * put.
 */
export async function refreshVisibleViewForFolder(
  get: () => any,
  folderPath: string,
): Promise<void> {
  try {
    const state = get();
    const isCurrentFolder = isFolderInView(state.folders, state.selectedFolderId, folderPath);

    if (state.viewingAICategory && (isCurrentFolder || state.selectedVirtualFolder)) {
      // AI-categorized view (Needs Response, Reminders, etc.). Never the
      // slug: a custom category's slug is made from the name the user typed,
      // and this branch only runs with one set.
      log.info(`[Store] refreshView: re-fetching AI category (aiCategory=set) after ${folderLogLabel(folderPath)} sync`);
      await state.loadAICategoryEmails?.(state.viewingAICategory);
    } else if (isInboxView(state)
      && (isCurrentFolder || (state.selectedVirtualFolder === ALL_INBOXES && (!folderPath || folderPath === 'INBOX')))) {
      // Inbox or All Inboxes, in its sections or as one list. The sections live
      // in `sectionData`, not `emails` — a plain mergeNewEmails would update the
      // wrong store slot and look like a no-op to the user.
      log.debug(`refreshView: re-reading the inbox for ${folderLogLabel(folderPath)}`);
      await state.refreshInboxView?.();
    } else if (isCurrentFolder) {
      await state.mergeNewEmails(state.selectedFolderId!);
    } else if (isListAcrossFolders(state)) {
      await state.refreshInboxView?.();
    }
    // Other cases (a different folder is open, or nothing that lists mail):
    // leave the list alone, only the sidebar badge updates via loadFolders
    // elsewhere.
  } catch (err) {
    log.warn(`refreshVisibleViewForFolder failed for ${folderLogLabel(folderPath)}:`, errorDiagnostic(err));
  }
}

// ---- Sync-progress refresh gate ----------------------------------------------
// Transient plumbing like the realtime coalescer below: nothing renders off it,
// and it must survive across ticks without a `set()` per progress event.
// `lastProcessed: 0` is the real starting point, not a sentinel: the engine
// resets its cumulative count to 0 at the start of every sync, so a first tick
// reporting 0 has stored nothing and must not spend a reload.
let syncProgressGate = { lastProcessed: 0, lastRefreshAt: 0 };

/**
 * True while the mid-sync folder adoption below is awaiting `loadFolders`.
 * Same class of transient plumbing as the gate above — a progress tick fires
 * every ~10 messages, so without it a slow `folders:list` would have several
 * adoptions in flight at once, each one re-selecting INBOX under the others.
 */
let adoptingSyncFolders = false;

/**
 * Show the folder list the moment the sync has one, instead of waiting for the
 * whole sync to resolve. See `shouldAdoptSyncFolders` for why a first-run
 * account otherwise sits on "No folders yet" for the entire first sync.
 *
 * `loadFolders` auto-selects INBOX when nothing is selected, so this both fills
 * the sidebar and gives the progressive fill a view to render into.
 */
async function adoptSyncFolders(get: () => any, status: any): Promise<void> {
  if (!shouldAdoptSyncFolders(status, {
    folderCount: get().folders.length,
    adoptInFlight: adoptingSyncFolders,
  })) return;

  adoptingSyncFolders = true;
  try {
    log.info(`syncProgress: adopting the ${status.foldersTotal} folder(s) this sync listed — showing the sidebar mid-sync`);
    await get().loadFolders();
  } catch (error) {
    log.warn(`syncProgress: mid-sync folder adoption failed: ${failureCause(error)}`);
  } finally {
    adoptingSyncFolders = false;
  }
}

/**
 * True while the mid-sync count refresh below is awaiting `loadFolders`.
 * Separate from `adoptingSyncFolders`: the two never run at the same time (one
 * fires only with an empty sidebar, the other only with a populated one), but
 * they must not share a flag or either could mask the other.
 */
let refreshingSyncFolderCounts = false;

/**
 * Re-read the folder list mid-sync so the sidebar badges track the download.
 *
 * The badge is a STORED column (`folders.unread_count`), which the sync engine
 * now re-states per folder while it syncs (`decideMidSyncRecount`) -- but the
 * renderer only ever SEES a new number by re-listing folders, and it did that
 * once per connect plus once when the whole sync resolved. So the badge sat
 * still for the entire sync while the section totals beside it, which come from
 * live queries, climbed by thousands. That mismatch is what reads as "the
 * counter is stuck".
 *
 * Rides the SAME throttle as the progressive list fill (one call per
 * SYNC_PROGRESS_REFRESH_MS at most), and skips an empty sidebar because that
 * case belongs to `adoptSyncFolders`.
 */
async function refreshSyncFolderCounts(get: () => any): Promise<void> {
  if (refreshingSyncFolderCounts || get().folders.length === 0) return;

  refreshingSyncFolderCounts = true;
  try {
    await get().loadFolders();
  } catch (error) {
    log.warn(`syncProgress: mid-sync folder count refresh failed: ${failureCause(error)}`);
  } finally {
    refreshingSyncFolderCounts = false;
  }
}

// ---- Realtime (IDLE) event coalescer -----------------------------------------
// Transient plumbing, not UI state — nothing renders off it, and a `set()` per
// event is precisely what we're eliminating. Module scope matches the other
// cross-call guards in this store (`sectionLoadSeq`, `bgSyncRunning`).
let batch = createRealtimeBatch();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let windowStartedAt = 0;
let flushing = false;

type StoreGet = () => any;
type StoreSet = (patch: any) => void;

function scheduleFlush(set: StoreSet, get: StoreGet): void {
  if (flushTimer) clearTimeout(flushTimer);
  // Trailing debounce, clamped so a continuous stream still paints ~1/s.
  const elapsed = Date.now() - windowStartedAt;
  const delay = Math.max(0, Math.min(REALTIME_COALESCE_MS, REALTIME_COALESCE_MAX_MS - elapsed));
  flushTimer = setTimeout(() => { void flushRealtimeBatch(set, get); }, delay);
}

/** Re-read the given rows, each from the account it is of, and swap them in with a SINGLE store write. */
async function refreshChangedEmails(set: StoreSet, get: StoreGet, changed: Map<string, string | undefined>): Promise<number> {
  // Only rows the renderer actually holds can change what's on screen —
  // re-reading the rest is pure IPC waste (the merge would no-op anyway).
  const loaded = selectLoadedEmailIds(get());
  const targets = [...changed].filter(([id]) => loaded.has(id));
  if (targets.length === 0) return 0;

  const limit = pLimit(EMAIL_REFRESH_CONCURRENCY);
  const rows = await Promise.all(
    targets.map(([id, accountId]) => limit(async () => {
      try {
        const result = await window.electronAPI.emails.get(id, accountId);
        return result.success && result.data ? (result.data as any) : null;
      } catch {
        return null; // one unreadable row must not sink the batch
      }
    })),
  );

  const fresh = new Map<string, any>();
  for (const row of rows) if (row?.id) fresh.set(row.id, row);
  // Re-read state AFTER the awaits — the user may have navigated meanwhile.
  const patch = buildEmailReplacementPatch(get(), fresh);
  if (patch) set(patch as any);
  return fresh.size;
}

/** Drop every deleted row from the flat list, the sections and the banner queue. */
function applyDeletions(set: StoreSet, get: StoreGet, deletedIds: Set<string>): void {
  const state = get();

  const nextEmails = state.emails.filter((e: any) => !deletedIds.has(e.id));
  const emailsChanged = nextEmails.length !== state.emails.length;

  const currentSectionData = state.sectionData || {};
  let nextSectionData: typeof currentSectionData | null = null;
  for (const [sectionId, sd] of Object.entries(currentSectionData)) {
    const bucket = sd as any;
    if (!bucket?.emails) continue;
    const filtered = bucket.emails.filter((e: any) => !deletedIds.has(e.id));
    if (filtered.length === bucket.emails.length) continue;
    if (!nextSectionData) nextSectionData = { ...currentSectionData };
    // Sectioned views render from `threads`; the shape's count key is `total`.
    (nextSectionData as any)[sectionId] = {
      ...bucket,
      emails: filtered,
      threads: buildThreads(filtered),
      // A section counts conversations: one that keeps a message is still in it.
      total: Math.max(0, (bucket.total || 0) - (threadRowCount(bucket.emails) - threadRowCount(filtered))),
    };
  }

  // Drop deleted messages from the "new message" banner queue so its count
  // can't outlive the messages it referred to.
  const pending = state.pendingThreadEmailIds;
  const nextPending = pending.filter((id: string) => !deletedIds.has(id));

  // The Unread filter's flat-search variant (and any active search) renders from
  // `searchResults`, NOT `emails`/`sectionData` — so a deleted row lingers in that
  // view until a full reload rebuilds searchResults. Drop it here too, mirroring
  // the user-initiated deleteEmail path (email-actions-slice.ts). Both totals
  // go down by the conversations that lose their last listed member, so a
  // partial deletion within one conversation does not shrink them (listRowsPatch).
  const searchResults = state.searchResults;
  const nextSearchResults = searchResults.filter((e: any) => !deletedIds.has(e.id));
  const searchRemoved = searchResults.length - nextSearchResults.length;

  if (!emailsChanged && !nextSectionData && searchRemoved === 0 && nextPending.length === pending.length) return;
  const patch: any = {};
  if (emailsChanged || searchRemoved > 0) {
    Object.assign(patch, listRowsPatch(state, {
      emails: emailsChanged ? nextEmails : state.emails,
      searchResults: searchRemoved > 0 ? nextSearchResults : searchResults,
    }));
  }
  if (nextSectionData) patch.sectionData = nextSectionData;
  if (nextPending.length !== pending.length) patch.pendingThreadEmailIds = nextPending;
  set(patch);
}

/**
 * Apply one window's worth of events. Every expensive call in here runs AT
 * MOST ONCE per window (or once per affected folder), where the old
 * per-event handler ran them once per message.
 */
async function flushRealtimeBatch(set: StoreSet, get: StoreGet): Promise<void> {
  flushTimer = null;
  if (flushing) {
    // A previous flush is still awaiting IPC — retry after the next window
    // rather than interleaving two passes over the same state.
    flushTimer = setTimeout(() => { void flushRealtimeBatch(set, get); }, REALTIME_COALESCE_MS);
    return;
  }

  const pending = batch;
  batch = createRealtimeBatch();
  windowStartedAt = 0;
  if (!pending.queued) return;

  flushing = true;
  const startedAt = Date.now();
  try {
    // Deletions win over anything else queued for the same message in this
    // window — never re-read or body-fetch a row we're about to remove.
    for (const id of pending.deletedIds) {
      pending.flaggedIds.delete(id);
      pending.changedRows.delete(id);
      pending.backgroundArrivals.delete(id);
    }
    for (const ids of pending.newByFolder.values()) {
      for (const id of pending.deletedIds) ids.delete(id);
    }

    // Important marked in another mail app is a flag change, and one of a mail's category pills,
    // whichever account the mail is of: All Inboxes shows them all.
    if (pending.sawNew || pending.sawDeleted || pending.changedRows.size > 0) clearCategoryBadgeCache();
    refreshEmailedAfterSent(get, pending);

    // 1. Deleted rows disappear immediately — one store write for the lot.
    if (pending.deletedIds.size > 0) applyDeletions(set, get, pending.deletedIds);

    // 2. Cross-account surfaces (the per-account badges here, All Inboxes in
    //    step 4). These are what keep NON-active accounts live, so they are
    //    deliberately outside the active-account branch — but they are
    //    view-gated and run once per window, not once per message.
    const virtualFolder = get().selectedVirtualFolder;
    // A server-driven flag change is a CONTENT change on every count surface a
    // new arrival touches: the account badges, the curated tabs (an unstar in
    // webmail must leave the Starred tab) and the AI-category chips. It used to
    // move none of them — "I mark 21 mails read on webmail and the counters
    // don't budge" — because only `sawNew`/`sawBackground` opened these gates.
    const sawActiveFlags = pending.flaggedIds.size > 0;
    const touchesBadges = pending.sawNew || pending.sawBackground || sawActiveFlags;
    /** Starred or Important is open and read again here, for a flag that changed on any mail. */
    let curatedListRead = false;
    if (touchesBadges || pending.countedBackground) void get().refreshUnreadSummary();
    if (pending.sawNew || sawActiveFlags) {
      // Curated tabs must pick up matching new mail from any account — and drop
      // mail whose flags stopped matching them.
      curatedListRead = virtualFolder === 'virtual-starred' || virtualFolder === 'virtual-important';
      if (virtualFolder === 'virtual-starred') void get().refreshVirtualFolder('starred');
      else if (virtualFolder === 'virtual-important') void get().refreshVirtualFolder('important');
      if (get().viewingAICategory) set({ aiCategoryCountsLastUpdate: Date.now() });
    }

    // 3. Flag changes: N DB reads, ONE re-render (was N of each). Runs BEFORE
    //    the view refresh so its result can decide whether the view's query has
    //    to be re-run at all.
    const refreshedCount = await refreshChangedEmails(set, get, pending.changedRows);

    // 4. One visible-view refresh per affected folder (arrivals ∪ deletions ∪
    //    server flag changes), instead of one per message. Deletions can also
    //    free a slot at the page boundary, which this backfills.
    //
    //    Flag changes are in here because the visible list is a SERVER QUERY,
    //    not a client-side filter: under "Filtered: Unread" the rows that just
    //    became read are hidden at render, but only re-running the query moves
    //    the section totals with them and pulls up the still-unread rows that
    //    were sitting past the loaded page. Re-query only when the change could
    //    actually show: rows we hold changed, or a quick-filter is narrowing the
    //    view (where a change beyond the page still moves its counts).
    const foldersToRefresh = new Set<string>();
    for (const folderPath of pending.newByFolder.keys()) if (folderPath) foldersToRefresh.add(folderPath);
    for (const folderPath of pending.deletedFolders) foldersToRefresh.add(folderPath);
    for (const folderPath of pending.staleFolders) foldersToRefresh.add(folderPath);
    if (refreshedCount > 0 || get().activeInboxFilter) {
      for (const folderPath of pending.flaggedFolders) foldersToRefresh.add(folderPath);
    }
    if (isInboxView(get()) && !get().viewingAICategory) {
      // Inbox or All Inboxes: ONE read for whatever this window changed.
      if (changesOpenInbox(get(), pending, foldersToRefresh)) await refreshVisibleViewForFolder(get, 'INBOX');
    } else if (!get().viewingAICategory && pagedListOf(get())) {
      // A folder, a label, All Email, …: ONE read too, also when a filter moved
      // the new mail into the open folder.
      if (!curatedListRead && changesOpenList(get(), pending, foldersToRefresh)) await get().refreshInboxView();
    } else {
      await Promise.all([...foldersToRefresh].map((folderPath) => refreshVisibleViewForFolder(get, folderPath)));
    }

    // Some cross-account events carry no folder path. Refresh the active
    // category directly so its rows and total still reflect those writes.
    if (get().viewingAICategory && get().selectedVirtualFolder
      && foldersToRefresh.size === 0 && touchesBadges && !pending.deletedWithoutFolder) {
      await get().loadAICategoryEmails(get().viewingAICategory);
    }

    if (pending.deletedWithoutFolder) {
      if (get().viewingAICategory && get().selectedVirtualFolder) {
        await get().loadAICategoryEmails(get().viewingAICategory);
      }
    }

    // 5. Bodies for the new arrivals — after the view refresh, because the
    //    sectioned rebuild reads the still-body-less row and would clobber a
    //    body fetch that resolved first.
    const arrivedIds = [...pending.newByFolder.values()].flatMap((ids) => [...ids]);
    if (arrivedIds.length >= BODY_BATCH_THRESHOLD) {
      void get().fetchBodiesForVisibleEmails(arrivedIds);
    } else {
      for (const emailId of arrivedIds) void get().fetchEmailBody(emailId);
    }

    // 6. "New message" banner for the open thread (cheap early-out when no
    //    thread is open, which is why it stays per-id).
    for (const emailId of arrivedIds) void get().noteNewEmailForOpenThread(emailId);
    // A thread opened from All Inboxes can be of an account that is not active.
    for (const [emailId, accountId] of pending.backgroundArrivals) void get().noteNewEmailForOpenThread(emailId, accountId);

    // 7. Sidebar counts — at most one reload per window.
    if (pending.needFolders) await get().loadFolders();

    // (No conversation extraction here any more: the chat view's AI split is
    // nominated by main's first-split scheduler, per account — one background
    // path, not a second one on every arrival. No signature check either: it
    // sent mail to the AI provider and nothing used the answer.)

    // One aggregate line per window replaces the old per-event logging
    // (which included a JSON.stringify of every event on the hot path).
    log.info(
      `realtime flush: new=${arrivedIds.length} flags=${pending.flaggedIds.size}`
      + ` (${refreshedCount} visible) deleted=${pending.deletedIds.size}`
      + ` folders=[${[...foldersToRefresh].map((path) => folderLogLabel(path)).join(',')}] in ${Date.now() - startedAt}ms`,
    );
  } catch (error) {
    log.error(`realtime flush failed: ${failureCause(error)}`);
  } finally {
    flushing = false;
    // Events that landed while we were flushing get their own window.
    if (batch.queued && !flushTimer) scheduleFlush(set, get);
  }
}

export const createSyncSlice: SliceCreator<SyncSlice> = (set, get) => ({
  syncing: false,
  syncStatus: null,
  syncingFolders: new Map<string, number>(),
  idleActive: false,
  idleFolder: null,
  syncTrouble: false,
  syncFailStreak: 0,
  lastSyncOkAt: null,

  setSyncStatus: (status) => set({ syncStatus: status }),

  // Progressive fill during a sync. `syncEmails` only refreshes the view once
  // the WHOLE sync resolves (INBOX + Sent + Starred, each to its cap), so a
  // first-run account — or one whose cache is being rebuilt — showed an empty
  // list for minutes while the sidebar counted mail that was already stored.
  // The engine reports progress after each batch is committed, so each tick is
  // a chance to show what has landed; the gate keeps that to one refresh per
  // SYNC_PROGRESS_REFRESH_MS and skips ticks that stored nothing.
  handleSyncProgress: (status) => {
    set({ syncStatus: status });

    // Folders first, and OUTSIDE the refresh gate below: the tick that first
    // reports a folder count has stored no messages yet, so the gate rejects
    // it — but that is exactly the tick at which the sidebar can stop saying
    // "No folders yet". Fire-and-forget; the progressive fill does not wait on
    // it, and the next tick past the gate refreshes whatever it selected.
    void adoptSyncFolders(get, status);

    const decision = decideSyncProgressRefresh(status, syncProgressGate, Date.now());
    syncProgressGate = decision.gate;
    if (!decision.refresh) return;

    // Named so this refresh is distinguishable in app.log from the ones
    // syncSingleFolder and IDLE trigger — all three end in the same
    // "refreshView: reloading sections" line, and without this the progressive
    // fill can only be inferred from which OTHER lines are absent.
    log.info(`syncProgress: ${decision.gate.lastProcessed} message(s) stored — filling the list mid-sync`);

    // Refresh the folder ON SCREEN, not the one the engine happens to be
    // reporting: a parallel sync moves `currentFolder` between folders, so
    // keying off it would drop the INBOX batches whenever Sent was the one
    // being named. A virtual view ("All Email" / "Starred") has no selected
    // folder at all — the empty path matches nothing and the refresh falls
    // through to its virtual branches, which is exactly right.
    const state = get();
    void refreshVisibleViewForFolder(get, findFolderPathById(state.folders, state.selectedFolderId) ?? '');

    // ...and the sidebar counts alongside it, so the badge climbs with the list
    // instead of staying on the number it had when the sync started.
    void refreshSyncFolderCounts(get);
  },

  // Sync-health signal. A single failure can be a transient blip (a 60s timeout
  // on a busy server), so we only raise the user-facing "trouble" flag after
  // SYNC_TROUBLE_STREAK consecutive failures — never on the first one — matching
  // the connection dot's existing anti-flicker philosophy. ANY success clears it.
  noteSyncOk: () => set({ syncTrouble: false, syncFailStreak: 0, lastSyncOkAt: Date.now() }),
  noteSyncFailure: (_error) => set((state) => {
    const syncFailStreak = state.syncFailStreak + 1;
    return { syncFailStreak, syncTrouble: syncFailStreak >= SYNC_TROUBLE_STREAK };
  }),
  clearSyncTrouble: () => set({ syncTrouble: false, syncFailStreak: 0 }),

  syncEmails: async (options) => {
    if (get().syncing || get().syncingFolders.size > 0) {
      log.info('syncEmails: already syncing, skipping');
      return;
    }

    // The refresh button while there is no connection: a sync now would only
    // fail against the closed one. Try the server for real first; the
    // status bar shows how that went.
    // A sync of named folders is the app's own too: the Sent folder after a
    // send, the folder a message vanished from. The user's refresh names none.
    // Main is asked too: a drop shows only once it has lasted, and a sync sent
    // into it waited for up to a minute under the last sync's "1/1 folders".
    const askedByUser = options?.automatic !== true && !options?.folders;
    const { activeAccountId } = get();
    const noConnection = () => isNotConnected(get().connectionStatus) || get().connectionStatus === 'reconnecting';
    if (askedByUser && (noConnection() || await mainHasNoConnection())) {
      await get().reconnect();
      // Another account by now, or a sync that started meanwhile.
      if (get().activeAccountId !== activeAccountId || get().syncing) return;
      if (noConnection()) {
        showActionNotice(NOTHING_FETCHED);
        return;
      }
    }

    // Which options are set, never their values: `folders` carries names the user chose.
    log.info(`syncEmails: starting (options: ${setFieldNamesForLog(options)})`);

    // One failure of a sync the app started is often a blip and stays quiet; the
    // user who asked for one is told it failed.
    const noteFailure = () => {
      get().noteSyncFailure();
      if (askedByUser) set({ syncTrouble: true });
    };

    // Stop IDLE during sync
    if (get().idleActive) {
      await get().stopIdle();
    }

    set({ syncing: true, syncStatus: null });
    try {
      // Build default folder list: INBOX first, then Sent, then Starred.
      // Resolution is provider-agnostic — works for Gmail, Outlook/Exchange,
      // iCloud, Fastmail, Yahoo, generic IMAP — via RFC 6154 SPECIAL-USE with
      // path/name fallbacks. See config/folder-mapping.ts.
      const allFolders = get().folders;
      const foldersToSync: string[] = ['INBOX'];

      const sentFolder = findFolderByType(allFolders as any, 'sent');
      if (sentFolder && !foldersToSync.includes(sentFolder.path)) {
        foldersToSync.push(sentFolder.path);
      }

      const starredFolder = findFolderByType(allFolders as any, 'starred');
      if (starredFolder && !foldersToSync.includes(starredFolder.path)) {
        foldersToSync.push(starredFolder.path);
      }

      // Also include current folder if not already listed
      const currentFolder = get().selectedFolderId;
      const folder = allFolders.find(f => f.id === currentFolder);
      if (folder && !foldersToSync.includes(folder.path)) {
        foldersToSync.push(folder.path);
      }
      foldersToSync.push(...openLabelFolders(get()).filter((path) => !foldersToSync.includes(path)));

      const maxMessages = getMaxEmailsPerFolder();
      const result = await window.electronAPI.imap.sync({
        fullSync: false,
        maxMessages,
        folders: options?.folders || foldersToSync,
        skipRecentMinutes: options?.skipRecentMinutes,
        skipUnchanged: false,
      });
      if (result.success) {
        get().noteSyncOk();
        get().loadQuota?.(); // refresh mailbox usage (best-effort, low frequency)
        // Reload folders and current view
        await get().loadFolders();
        await get()._reloadCurrentView();

        // Download bodies for latest emails in background (latest first, respects setting)
        const bodyLimit = getBodyDownloadLimit();
        const shown = get().activeAccountId;
        // The list was read above, before these were stored: a new account showed its whole
        // Inbox without a preview line until the user went to another folder and back.
        void window.electronAPI.emails.downloadBodies(bodyLimit).then((answer) => (
          (answer?.data?.downloaded ?? 0) > 0 && get().activeAccountId === shown ? get()._reloadCurrentView() : undefined
        )).catch(() => {});

        // Start auto AI categorization timer (30s interval, handles body-not-yet-downloaded retries)
        get().startAutoAICategorization();
      } else if (isSyncAlreadyRunning(result)) {
        // Another sync is genuinely running (e.g. the background
        // realtime poller). Not an error — just a no-op. Don't spam
        // the console with a scary "Sync failed" line; the existing
        // sync will deliver its own results when it completes.
        log.info('syncEmails: skipped — another sync is already running');
        // A no-op skip is neither success nor failure — leave the streak untouched.
      } else {
        log.error(`syncEmails: failed: ${failureCause(result)}`);
        noteFailure();
      }
      if (leftMailOut(result)) set({ syncTrouble: true });

      // Always start IDLE for real-time updates (even if sync had issues)
      await get().startIdle('INBOX');
    } catch (error) {
      log.error(`syncEmails: failed: ${failureCause(error)}`);
      noteFailure();
      // Don't rethrow — sync failures should not crash the UI
    } finally {
      // Not over the sync of an account opened meanwhile (its own flags).
      if (get().activeAccountId === activeAccountId) set({ syncing: false, syncStatus: null });
    }
  },

  ensureConnectionAndSync: async () => {
    // Skip if already syncing or no saved config
    if (get().syncing || get().syncingFolders.size > 0) return;
    if (!get().imapConfig) return;

    try {
      const result = await window.electronAPI.imap.ensureConnection();
      if (!result.success) {
        log.warn(`could not check the connection: ${failureCause(result)}`);
        return;
      }

      const { connected, reconnected } = result.data!;

      if (reconnected) {
        log.info('reconnected after idle — syncing for new mail');
        get().setConnectionStatus('connected');
        // Full sync after reconnect to catch up
        await get().syncEmails({ automatic: true });
      } else if (connected) {
        // Already connected — do a quick INBOX-only sync for new emails.
        // syncSingleFolder internally refreshes the current view if it
        // contains INBOX (sectioned, flat, virtual-all, or
        // AI-categorized — all four routings live there now). No
        // need for a separate _reloadCurrentView call.
        log.info('connection alive — quick sync for new mail');
        await get().syncSingleFolder('INBOX');
      } else {
        // Not connected and couldn't reconnect — try full reconnect from UI
        log.warn('no connection — connecting again');
        const { imapConfig, activeAccountId } = get();
        await get().connect(imapConfig, { ...(activeAccountId ? { accountId: activeAccountId } : {}), automatic: true });
      }
    } catch (error) {
      log.warn(`could not reconnect and sync: ${failureCause(error)}`);
    }
  },

  syncSingleFolder: async (folderPath) => {
    // Only allow one sync operation at a time — avoids connection pool exhaustion
    const isBusy = () => {
      const busy = get().syncing || get().syncingFolders.size > 0;
      if (busy) log.info(`syncSingleFolder: Skipping ${folderLogLabel(folderPath)} — another sync in progress`);
      return busy;
    };
    if (isBusy()) return;

    // Without a connection main gives up on a sync only after two minutes, and
    // for as long the bar showed a sync at work instead of "Reconnecting…".
    const { activeAccountId } = get();
    if (await mainHasNoConnection()) {
      log.info(`syncSingleFolder: Skipping ${folderLogLabel(folderPath)} — not connected`);
      return;
    }
    if (get().activeAccountId !== activeAccountId || isBusy()) return;

    log.info(`syncSingleFolder: Starting sync for ${folderLogLabel(folderPath)}`);

    const newSyncingFolders = new Map(get().syncingFolders);
    newSyncingFolders.set(folderPath, Date.now());
    set({ syncingFolders: newSyncingFolders });

    try {
      const maxMessages = getMaxEmailsPerFolder();
      const result = await window.electronAPI.imap.sync({
        fullSync: false,
        maxMessages,
        folders: [folderPath],
        skipRecentMinutes: 0,
        skipUnchanged: false,
      });

      // Not the error text: a server's message can quote the folder's name.
      log.info(`syncSingleFolder: ${folderLogLabel(folderPath)} sync result:`, result.success ? 'success' : 'failed');

      if (result.success) {
        get().noteSyncOk();
        await get().loadFolders();
        await refreshVisibleViewForFolder(get, folderPath);
      } else if (!isSyncAlreadyRunning(result)) {
        // A genuine failure (not the benign "another sync running" no-op).
        get().noteSyncFailure(result.error);
      }
      if (leftMailOut(result)) set({ syncTrouble: true });
    } catch (error) {
      log.error(`syncSingleFolder: Failed to sync ${folderLogLabel(folderPath)}:`, errorDiagnostic(error));
      get().noteSyncFailure(error);
    } finally {
      const currentSyncingFolders = get().syncingFolders;
      const updatedSyncingFolders = new Map(currentSyncingFolders);
      updatedSyncingFolders.delete(folderPath);
      set({ syncingFolders: updatedSyncingFolders });
      log.info(`syncSingleFolder: ${folderLogLabel(folderPath)} sync complete`);
    }
  },

  mergeNewEmails: async (folderId) => {
    if (get().selectedFolderId === folderId) await refreshListView(get, set);
  },

  startIdle: async (folderPath) => {
    try {
      // Remove any existing listener first to prevent accumulation
      window.electronAPI.imap.removeRealtimeEventListener();

      log.info('Setting up IDLE event listener for folder:', folderLogLabel(folderPath));
      // No logging in this callback: it fires once per message, so a flag
      // reconcile would emit hundreds of console writes on the UI thread.
      // The coalescer logs one aggregate line per flush instead.
      window.electronAPI.imap.onRealtimeEvent((event: RealtimeEvent) => {
        get().handleRealtimeEvent(event);
      });

      // Live sidebar counts during a background download (backfill/gap-drain
      // insert mail with no per-email IDLE event). Re-subscribed cleanly.
      window.electronAPI.imap.removeFoldersUpdatedListener();
      window.electronAPI.imap.onFoldersUpdated((info) => {
        get().handleFoldersUpdated(info?.accountId, info?.folderPath, info?.countedFolders);
      });

      const result = await window.electronAPI.imap.startIdle(folderPath);
      if (result.success && result.data) {
        set({ idleActive: true, idleFolder: folderPath });
      }
    } catch (error) {
      log.error(`could not start listening for new mail: ${failureCause(error)}`);
    }
  },

  stopIdle: async () => {
    try {
      window.electronAPI.imap.removeRealtimeEventListener();
      window.electronAPI.imap.removeFoldersUpdatedListener();
      await window.electronAPI.imap.stopIdle();
      set({ idleActive: false, idleFolder: null });
    } catch (error) {
      log.error(`could not stop listening for new mail: ${failureCause(error)}`);
    }
  },

  /**
   * IDLE event intake. This runs once PER MESSAGE, so it must stay O(1) and
   * side-effect free: it only records what changed and (re)arms the flush
   * timer. All the expensive work — IPC reads, view refreshes, `set()` — is
   * done once per coalescing window in flushRealtimeBatch.
   *
   * Nothing is dropped: every id lands in the batch and is applied at most
   * REALTIME_COALESCE_MAX_MS later.
   */
  handleRealtimeEvent: (event) => {
    // IDLE-for-all: events are tagged with their account. An event with no
    // accountId (or matching the active one) is the ACTIVE account.
    const isActiveEvent = !event.accountId || event.accountId === get().activeAccountId;

    switch (event.type) {
      case 'new': {
        // CRITICAL: never trigger folder navigation here. The user stays put.
        batch.sawNew = true;
        if (isActiveEvent) {
          batch.needFolders = true;
          // Key by arrival folder ('' when unknown) so the flush can do ONE
          // view refresh per folder instead of one per message.
          const key = event.folderPath || '';
          const ids = batch.newByFolder.get(key) ?? new Set<string>();
          if (event.emailId) ids.add(event.emailId);
          batch.newByFolder.set(key, ids);
        } else {
          batch.sawBackground = true;
          if (event.accountId && event.emailId) batch.backgroundArrivals.set(event.emailId, event.accountId);
          if (event.accountId && event.folderPath) {
            const folders = batch.backgroundNewFolders.get(event.accountId) ?? new Set<string>();
            folders.add(event.folderPath);
            batch.backgroundNewFolders.set(event.accountId, folders);
          }
        }
        break;
      }

      case 'flagsChanged': {
        // Read again where it is on screen, whoever's mail it is.
        if (event.emailId) batch.changedRows.set(event.emailId, event.accountId);
        if (isActiveEvent) {
          // Backend already turned IMAP flags into tags; the flush re-reads
          // the affected rows in one pass.
          if (event.emailId) batch.flaggedIds.add(event.emailId);
          // …and the view's own query is now stale (filtered rows + totals).
          if (event.folderPath) batch.flaggedFolders.add(event.folderPath);
          // A server-driven read/unread change alters folder unread counts.
          batch.needFolders = true;
        } else {
          // Background account (e.g. read on another device): badges + the
          // unified view only, never the active view.
          batch.sawBackground = true;
        }
        break;
      }

      case 'deleted': {
        batch.sawDeleted = true;
        batch.needFolders = true;
        if (event.emailId) batch.deletedIds.add(event.emailId);
        if (event.folderPath) batch.deletedFolders.add(event.folderPath);
        else batch.deletedWithoutFolder = true;
        break;
      }

      default:
        return; // unknown event type — don't arm a flush for nothing
    }

    if (!batch.queued) {
      batch.queued = true;
      windowStartedAt = Date.now();
    }
    scheduleFlush(set, get);
  },

  /**
   * Coalesced "folder counts changed" signal from the main-process background
   * schedulers (backfill / gap-drain), which insert mail WITHOUT per-email IDLE
   * events — so the sidebar unread badge updates live during a download instead
   * of sitting stale until the next user-driven reload. Reuses the IDLE flush
   * window so a busy download triggers at most one `loadFolders()` per window.
   */
  handleFoldersUpdated: (accountId, folderPath, countedFolders) => {
    // The sidebar folder badges are the ACTIVE account's; background accounts
    // surface their unread via a separate aggregate. Of theirs only the INBOX
    // is on screen anywhere: in All Inboxes, and in that aggregate.
    const isActiveEvent = !accountId || accountId === get().activeAccountId;
    if (isActiveEvent) {
      batch.needFolders = true;
      // A named folder means main just reconciled THAT folder's flags against the
      // server (the non-INBOX sweep — no IDLE, so no per-email events). Its open
      // list holds pre-reconcile rows, so re-run its query too, not just the badge.
      if (folderPath) batch.staleFolders.add(folderPath);
      for (const path of countedFolders ?? []) batch.countedFolders.add(path);
    } else if (folderPath === 'INBOX') {
      batch.sawBackground = true;
    } else if (countedFolders?.includes('INBOX')) {
      batch.countedBackground = true;
    } else {
      return;
    }
    if (!batch.queued) {
      batch.queued = true;
      windowStartedAt = Date.now();
    }
    scheduleFlush(set, get);
  },
});
