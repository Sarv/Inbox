import { BLOCKLISTS } from '@sarv-in/mailguard/reputation';
import type { SMTPConfig } from '@sarvinbox/core';
import { readBlocklistPrefs, type BlocklistPrefs } from '@sarvinbox/core/blocklist-prefs';
import { transportOptInsOf, type TransportOptIns } from '@sarvinbox/core/connection-security';
import { conversationFoldersOf, isDraftRow } from '@sarvinbox/core/conversation-membership';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { accountLogLabel } from '@sarvinbox/core/log-labels';
import { createLogger } from '@sarvinbox/core/logger';
import { deriveSmtpFromImap, effectiveSmtpConfig } from '@sarvinbox/core/smtp-config';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';

import { clearCategoryBadgeCache, applyEmailCategories } from '../components/email-list/CategoryBadges';
import type { ClassifiableFolder, StandardFolderType } from '../config/folder-mapping';
import { classifyFolder } from '../config/folder-mapping';
import type { InboxType, InboxSection } from '../config/inbox-types';
import { DEFAULT_SECTIONS, SETTINGS_KEY } from '../config/inbox-types';
import { isAIAssistEnabled } from '../services/agent-settings';
import { reportAIHealthy, reportAIUnhealthy, getDefaultProvider, syncAIProviderToMain } from '../services/ai-service';
import { warnIfNotStored } from '../utils/durable-mirror';

import { normalizeIdentities } from './identities';
import type { SecurityRefusalCode, StoredAccount , ViewMode } from './types';

const accountsLogger = createLogger('accounts-store');

// Static import — `require()` is undefined in the Vite/ESM renderer, so the
// previous lazy require threw (and was swallowed) on every categorization
// event. CategoryBadges has no store imports, so no cycle.

// Gmail-style full-page section view (clicking a section's count) always
// paginates at this fixed size, independent of the section's "Show up to"
// (maxItems) — that setting only governs the home-screen preview count.
/**
 * Whether a connect result's code is a refusal made before any credential was
 * sent (CASA M-5 / 4.1.2): an untrusted certificate, a STARTTLS server that
 * would not encrypt, or None for a remote server. Shown, never retried as a
 * blip: the active account's in its security banner, a background account's
 * as a mark on that account (runBackgroundSyncCycle).
 */
export const isSecurityRefusal = (code: unknown): code is SecurityRefusalCode =>
  code === 'STARTTLS_UNAVAILABLE' || code === 'CERTIFICATE_UNTRUSTED' || code === 'PLAINTEXT_NOT_ALLOWED';

/**
 * Whether a failed connect was the server (or the sign-in provider) refusing
 * the credentials — a wrong password, a revoked or expired sign-in: main's
 * stable AUTH_REFUSED code, which the connect error carries (`doConnect`
 * copies the answer's code onto the error it throws). The one failure that
 * flags re-authentication instead of a quiet retry. Told by the code, never
 * the error's words: main answers fixed sentences (CASA 6.2.1), so the old
 * match on "invalid credentials" / "invalid_grant" no longer sees anything.
 */
export const isSignInRefused = (error: unknown): boolean =>
  (error as { code?: unknown } | null | undefined)?.code === FAILURE_CODES.AUTH_REFUSED;

export const SECTION_FULL_PAGE_SIZE = 50;

// Helper to get emailsPerPage from settings
export const getEmailsPerPage = (): number => {
  try {
    const stored = localStorage.getItem('sarvinbox-settings');
    if (stored) {
      const settings = JSON.parse(stored);
      return settings.emailsPerPage || 25;
    }
  } catch {
    // Ignore errors
  }
  return 25; // Default
};

// ── Sectioned-inbox reload economy ─────────────────────────────────────────
// A background reload (IMAP sync completion / IDLE flush / AI-categorization
// complete) re-runs `loadAllSections` every few seconds. Two things there used
// to make it needlessly expensive; these pure helpers bound both.

/**
 * Upper bound on how many rows a BACKGROUND reload re-fetches (and re-builds into
 * threads) per section. A reload preserves the user's current paginated depth so
 * a sync doesn't snap the list back to page 1 — but left unbounded, a
 * deeply-paginated section makes EVERY sync tick re-fetch + re-`buildThreads` +
 * re-render its whole grown set (the "lags every few seconds" beachball). Beyond
 * this cap the user re-paginates; the preview stays smooth. 100 = four pages of
 * the default 25.
 */
export const SECTION_RELOAD_MAX_ITEMS = 100;

/**
 * How many rows to re-fetch for one section on a reload. `existingOffset` is the
 * user's current paginated depth (0/undefined when they haven't paged). Preserve
 * that depth so a background sync doesn't truncate their view — but never below
 * the preview size and never above the reload cap, so the per-tick cost stays
 * bounded. Pure: no I/O, fully unit-testable.
 */
export const computeSectionFetchLimit = (
  existingOffset: number | undefined,
  previewSize: number,
  maxItems: number = SECTION_RELOAD_MAX_ITEMS,
): number => {
  const preview = previewSize > 0 ? previewSize : 25;
  const cap = Math.max(preview, maxItems);
  if (!existingOffset || existingOffset <= 0) return preview;
  return Math.max(preview, Math.min(existingOffset, cap));
};

// A section row, reduced to only the fields whose change is VISIBLE in the list
// row. `sectionDataUnchanged` compares these to detect a no-op reload.
type SectionRowLike = {
  id: string;
  updatedAt?: number;
  date?: number;
  tags?: string | null;
  flags?: string[];
  subject?: string | null;
  cleanBody?: string | null;
};
type SectionSnapshot = {
  emails?: SectionRowLike[];
  total?: number;
  hasMore?: boolean;
  loading?: boolean;
};

/**
 * A row's visual signature. Includes EVERY field a change to which alters how the
 * row renders: read state (`flags`), star/category/importance/folder (`tags`),
 * the downloaded-body preview (`cleanBody` snippet), plus id/date/subject and the
 * `updatedAt` version bump. Deliberately conservative — extra fields only make
 * two snapshots LESS likely to compare equal, so the no-op skip can only ever
 * FAIL to skip, never skip a render the user needed to see.
 */
const sectionRowSignature = (row: SectionRowLike): unknown[] => [
  row.id,
  row.updatedAt ?? 0,
  row.date ?? 0,
  row.tags ?? '',
  (row.flags || []).join(','),
  row.subject ?? '',
  row.cleanBody ?? '',
];

/** A stable signature over all sections' visible rows + header counts.
 *  `JSON.stringify` handles all escaping, so no field value can forge a
 *  section/row boundary — no separator-collision to reason about. */
export const sectionDataSignature = (sectionData: Record<string, SectionSnapshot>): string =>
  JSON.stringify(
    Object.keys(sectionData)
      .sort()
      .map((sectionId) => {
        const snapshot = sectionData[sectionId];
        return [
          sectionId,
          snapshot?.total ?? 0,
          !!snapshot?.hasMore,
          !!snapshot?.loading,
          (snapshot?.emails || []).map(sectionRowSignature),
        ];
      }),
  );

/**
 * True when a freshly-fetched section snapshot would render identically to the
 * one already on screen — so `loadAllSections` can skip the `set()` (and the
 * full thread rebuild + re-render it triggers) on a no-op background sync tick.
 */
export const sectionDataUnchanged = (
  prev: Record<string, SectionSnapshot>,
  next: Record<string, SectionSnapshot>,
): boolean => sectionDataSignature(prev) === sectionDataSignature(next);

// "All Email" (virtual-all) and "All Inboxes" (virtual-unified) are deliberate
// exceptions to the user's emailsPerPage setting: they're the firehose views, so
// they always page 100 at a time (fixed full-page pagination). Every other flat
// view honors the user's setting.
/**
 * Is `folderPath` the folder the user is currently looking at?
 *
 * Resolves the SELECTED folder by id and compares its path, rather than looking
 * the ARRIVING folder up by path and comparing ids. The two are equivalent only
 * while `folders` is complete, and during an initial sync (or a rebuilt cache)
 * it is not: the sync creates folder rows as it discovers them, so the
 * renderer's snapshot predates half of them. A `find()` on the arriving path
 * then returns undefined, the refresh is skipped, and the list sits empty while
 * mail pours into the DB — visible only as a sidebar count that disagrees with
 * an empty list, until the user hits refresh by hand.
 *
 * The selected folder is always present in the snapshot (it is where
 * `selectedFolderId` came from), so this lookup cannot go stale the same way.
 */
export const isFolderInView = (
  folders: ReadonlyArray<{ id: string; path: string }> | undefined | null,
  selectedFolderId: string | null | undefined,
  folderPath: string | null | undefined,
): boolean => {
  if (!folderPath) return false;
  return findFolderPathById(folders, selectedFolderId) === folderPath;
};

/**
 * The path of the folder the user is looking at, or null when none is selected
 * (a virtual view, or before the first folder loads).
 *
 * Shared with `isFolderInView` so the "which folder is on screen" lookup exists
 * once — the two must never disagree about what counts as the selected folder.
 */
export const findFolderPathById = (
  folders: ReadonlyArray<{ id: string; path: string }> | undefined | null,
  folderId: string | null | undefined,
): string | null => {
  if (!folderId) return null;
  return (folders ?? []).find((folder) => folder.id === folderId)?.path ?? null;
};

/**
 * How long the view must settle between two sync-progress refreshes.
 *
 * A batch commit fires progress every ~50 messages, so a first sync of a 25k
 * mailbox reports ~500 times. Refreshing on each one would re-query and
 * re-render the list continuously for the whole sync — the progressive fill has
 * to be visible, not a treadmill. Under a second feels alive; much more and the
 * list looks stuck again.
 */
export const SYNC_PROGRESS_REFRESH_MS = 1_500;

/** What the last sync-progress-driven refresh saw. Caller-owned, so the rule below stays pure. */
export interface SyncProgressRefreshGate {
  /** `messagesProcessed` at the last refresh — the engine's cumulative count for this sync. */
  lastProcessed: number;
  /** `Date.now()` at the last refresh. */
  lastRefreshAt: number;
}

/** What one sync-progress tick decided, and the gate to carry into the next. */
export interface SyncProgressRefreshDecision {
  /** Reload the visible list now? */
  refresh: boolean;
  /** The gate the caller must keep — unchanged when the tick decided nothing. */
  gate: SyncProgressRefreshGate;
}

/**
 * Should this sync-progress tick refresh the visible list?
 *
 * Mail used to appear only when the WHOLE sync resolved — INBOX, Sent and
 * Starred, every one of them to the per-folder cap — because that is where
 * `syncEmails` calls `_reloadCurrentView`. On a first-run account (or a rebuilt
 * cache) that is minutes of an empty list next to a sidebar already counting
 * mail. The engine reports progress after each batch is COMMITTED to the DB, so
 * every one of those ticks is a point where stored mail could already be shown.
 *
 * Refresh only when the count has gone UP — a tick that processed nothing
 * stored nothing (a flags-only pass, or a folder already up to date), and a
 * reload would re-query for the same rows — and no more often than
 * SYNC_PROGRESS_REFRESH_MS. A count that went BACKWARDS is the engine resetting
 * to zero for a NEW sync, not mail arriving: the gate adopts the lower count so
 * the next real batch registers as progress, without spending a reload on a
 * pass that has stored nothing yet.
 */
export const decideSyncProgressRefresh = (
  status: { messagesProcessed?: number | null } | null | undefined,
  gate: SyncProgressRefreshGate,
  now: number,
): SyncProgressRefreshDecision => {
  const processed = status?.messagesProcessed;
  if (typeof processed !== 'number' || !Number.isFinite(processed)) return { refresh: false, gate };
  // Same count, or a new sync's reset to a lower one: no new rows to show.
  if (processed <= gate.lastProcessed) return { refresh: false, gate: { ...gate, lastProcessed: processed } };
  // Real progress, but too soon — leave `lastProcessed` alone so the next tick
  // past the window still counts as progress rather than being swallowed here.
  if (now - gate.lastRefreshAt < SYNC_PROGRESS_REFRESH_MS) return { refresh: false, gate };
  return { refresh: true, gate: { lastProcessed: processed, lastRefreshAt: now } };
};

/**
 * Whether a sync-progress tick should make the renderer re-read the folder list.
 *
 * The renderer lists folders ONCE per connect — before the sync starts — and
 * again only when the whole sync resolves. The main process, though, writes the
 * folder list at the very top of a sync (`syncFolderList`, before a single
 * message is fetched). On a FIRST-RUN account those two facts collide: the
 * pre-sync read finds an empty table, so the sidebar says "No folders yet",
 * nothing is selected, and the list says "Select a folder to view emails" for
 * the entire first sync — while the progress bar counts folders and mail piles
 * up in the DB the user cannot see.
 *
 * So: as soon as a tick says the engine has folders (`foldersTotal > 0`) and we
 * still have none, adopt the list. `loadFolders` auto-selects INBOX, which is
 * what gives the progressive fill (`decideSyncProgressRefresh`) a view to fill.
 *
 * Only ever true while our list is EMPTY — a tick fires every ~10 messages, and
 * re-listing folders on each one would run a `withFiledCounts` pass over the DB
 * hundreds of times per sync, on the main thread. Folder COUNT updates during a
 * sync are not this rule's job; they ride the existing end-of-sync reload.
 */
export const shouldAdoptSyncFolders = (
  status: { foldersTotal?: number | null } | null | undefined,
  state: { folderCount: number; adoptInFlight: boolean },
): boolean => {
  if (state.adoptInFlight || state.folderCount > 0) return false;
  const total = status?.foldersTotal;
  return typeof total === 'number' && Number.isFinite(total) && total > 0;
};

// ── One page size per view class ───────────────────────────────────────────
// Every list in the app pages through getPageSizeForView, so the initial load,
// the header paginator, the footer paginator, prev/next and any background
// refresh all use the SAME number. A mismatch anywhere is what makes the label
// disagree with the rows on screen (the reported "1–100 of 1,718" on a 25-row
// page, where a background merge had fetched 100).

/** Cross-folder / cross-account firehose views ("All Email", "All Inboxes"). */
export const ALL_MAIL_PAGE_SIZE = 100;
const FIXED_PAGE_VIEWS = new Set(['virtual-all', 'virtual-unified']);

/** Account-specific mailboxes you scan in bulk rather than read. */
export const STANDARD_FOLDER_PAGE_SIZE = 50;
const BULK_SCAN_FOLDER_TYPES = new Set<StandardFolderType>([
  'sent', 'drafts', 'trash', 'spam', 'archive',
]);
/**
 * Snoozed has no `selectedVirtualFolder` of its own — the store flags it with
 * `viewingSnoozed` — but it is the same kind of list as Starred, and the count
 * key it shares with the sidebar badge is already spelled this way. Callers pass
 * the flag; everything below resolves it to the view it behaves like, so there
 * is one set of tiers, not two.
 */
const SNOOZED_VIRTUAL_FOLDER = 'virtual-snoozed';

const pagedVirtualFolder = (view: PagedView): string | null | undefined =>
  view.snoozed ? SNOOZED_VIRTUAL_FOLDER : view.virtualFolder;

/**
 * Starred/Important are the same kind of list as Sent or Drafts — one account's
 * own mail gathered across its folders — so they page the same way. Unlike
 * "All Email" they don't span accounts, which is what earns that view its 100.
 */
const STANDARD_PAGE_VIRTUAL_VIEWS = new Set([
  'virtual-starred', 'virtual-important', SNOOZED_VIRTUAL_FOLDER,
]);

/**
 * The virtual views the REPOSITORY pages and counts by CONVERSATION: getAll,
 * getStarred and getImportant each select a page of thread ids, then hand back
 * every message of those threads.
 *
 * Deliberately NOT the same set as either page-size tier, because the two
 * questions are independent: "All Email" pages by conversation but at 100,
 * while "All Inboxes" (virtual-unified) shares that 100 and merges pages of
 * account-scoped conversations.
 */
export const THREAD_PAGED_VIRTUAL_VIEWS = new Set([
  'virtual-starred', 'virtual-important', 'virtual-all', 'virtual-unified', SNOOZED_VIRTUAL_FOLDER,
]);

/**
 * True when the view's page window is measured in CONVERSATIONS rather than
 * messages — the source fetched N threads and handed back all their messages.
 *
 * Everything downstream of the fetch has to agree on the unit: `emailsOffset`
 * advances by threads, `hasMoreEmails` compares thread counts, the paginator
 * labels a fixed thread window, and a background merge caps the page at N
 * threads. Mixing units is what made Starred read "1–50 of 52" over 15 rows.
 */
export const isThreadPagedView = (view: Pick<PagedView, 'section' | 'virtualFolder' | 'snoozed' | 'aiCategory'> = {}): boolean => {
  const virtualFolder = pagedVirtualFolder(view);
  return !!view.section || !!view.aiCategory || (!!virtualFolder && THREAD_PAGED_VIRTUAL_VIEWS.has(virtualFolder));
};

/** The view a page size is being resolved for. Every field optional so a caller
 *  can pass just what it knows; the store passes its whole state. */
export interface PagedView {
  /** `viewingSection` — the full-page view behind a section's counter. */
  section?: string | null;
  /** `selectedVirtualFolder` — 'virtual-all', 'virtual-unified', … */
  virtualFolder?: string | null;
  /** `viewingAICategory` — a category pill's full-page list. */
  aiCategory?: string | null;
  /** The selected folder record (path + specialUse are what classify it). */
  folder?: ClassifiableFolder | null;
  /** `viewingSnoozed` — the Snoozed list, which carries no virtualFolder. */
  snoozed?: boolean | null;
}

/**
 * The page size for a view, in tiers:
 *   100 — "All Email" / "All Inboxes": one page spans every folder or account.
 *    50 — a section's full-page view, and the account's own bulk-scan mailboxes:
 *         Sent, Drafts, Trash, Spam, Archive, Starred, Important and Snoozed.
 *    25 — everything else, from the user's `emailsPerPage` setting: INBOX, the
 *         folders they made, AI categories and search.
 * Single source of truth: a mismatch between any two readers of this is exactly
 * what makes the count jump between the first render and the next page.
 */
export const getPageSizeForView = (view: PagedView = {}): number => {
  if (view.section) return SECTION_FULL_PAGE_SIZE;
  // Checked before the view it sits on: a category list is the user's own
  // reading list whichever folder or firehose it was opened from, so it follows
  // their setting rather than inheriting that view's tier.
  if (view.aiCategory) return getEmailsPerPage();
  const virtualFolder = pagedVirtualFolder(view);
  if (virtualFolder && FIXED_PAGE_VIEWS.has(virtualFolder)) return ALL_MAIL_PAGE_SIZE;
  if (virtualFolder && STANDARD_PAGE_VIRTUAL_VIEWS.has(virtualFolder)) return STANDARD_FOLDER_PAGE_SIZE;
  const folderType = view.folder ? classifyFolder(view.folder) : null;
  if (folderType && BULK_SCAN_FOLDER_TYPES.has(folderType)) return STANDARD_FOLDER_PAGE_SIZE;
  return getEmailsPerPage();
};

/** The page size for the store's CURRENT view — what every slice should call, so
 *  no loader has to re-derive the tiers (and get them wrong) from raw state. */
export const getPageSizeForState = (state: {
  viewingSection?: string | null;
  viewingSectionPageSize?: number;
  selectedVirtualFolder?: string | null;
  viewingAICategory?: string | null;
  selectedFolderId?: string | null;
  viewingSnoozed?: boolean | null;
  folders?: Array<{ id: string } & ClassifiableFolder>;
}): number => {
  // The section view carries its own size in state (set when it was opened), so
  // a size change mid-view can't strand the reader on a half page.
  if (state.viewingSection && state.viewingSectionPageSize) return state.viewingSectionPageSize;
  return getPageSizeForView({
    section: state.viewingSection,
    virtualFolder: state.selectedVirtualFolder,
    aiCategory: state.viewingAICategory,
    snoozed: state.viewingSnoozed,
    folder: state.folders?.find((f) => f.id === state.selectedFolderId) ?? null,
  });
};

/** Resolve a folder view's "of N" total. The read-model paginates folders by
 *  THREAD (getByFolder → thread_folders), so when it's ready the denominator is
 *  the folder's thread count; otherwise getByFolder falls back to message
 *  pagination and we keep the legacy message-count total. `threadMode` tells the
 *  caller which unit `total` is in, so hasMore is computed consistently (thread
 *  offset vs message length). */
export const resolveFolderTotal = async (
  folder: { path?: string; totalCount?: number; serverMessageCount?: number } | undefined,
  viewFilter?: unknown,
): Promise<{ total: number; threadMode: boolean }> => {
  try {
    const res = await window.electronAPI.emails.folderThreadCount(folder?.path, viewFilter as any);
    if (res?.success && res.data != null) return { total: res.data, threadMode: true };
  } catch {
    // fall through to the legacy message-count total
  }
  const localTotal = folder?.totalCount || 0;
  const serverTotal = folder?.serverMessageCount || 0;
  return { total: Math.max(localTotal, serverTotal), threadMode: false };
};

/** The "of N" denominator for an AI-category view — the TOTAL mails (read+unread)
 *  in the category, from the SAME query the chip uses but in `'total'` mode, so it
 *  equals the number of rows getEmailsByDynamicCategory pages over. (The CHIP badge
 *  uses the default `'unread'` mode — a DIFFERENT number, by design: chip = unread,
 *  pager = total.) Shared by loadAICategoryEmails and the goToEmailPage AI branch.
 *  Returns 0 on any failure. */
export const fetchAICategoryTotal = async (params: {
  category: string;
  selectedFolderId: string | null;
  selectedVirtualFolder: string | null;
  unifiedAccountIds: string[];
}): Promise<number> => {
  const { category, selectedFolderId, selectedVirtualFolder, unifiedAccountIds } = params;
  try {
    let counts: Record<string, number> | undefined;
    if (selectedVirtualFolder === 'virtual-unified') {
      const r = await window.electronAPI.accounts.unifiedCategoryCounts(unifiedAccountIds, 'total');
      if (r?.success && r.data) counts = r.data as Record<string, number>;
    } else {
      const r = await window.electronAPI.ai.getCategoryCounts(selectedFolderId ?? undefined, 'total');
      if (r?.success && r.data) counts = r.data as Record<string, number>;
    }
    return counts?.[category] ?? 0;
  } catch {
    return 0;
  }
};

/** Which count from `emails:getVirtualFolderCounts` heads which virtual list. */
const VIRTUAL_FOLDER_COUNT_KEYS: Record<string, 'all' | 'starred' | 'important' | 'snoozed'> = {
  'virtual-all': 'all',
  'virtual-starred': 'starred',
  'virtual-important': 'important',
  'virtual-snoozed': 'snoozed',
};

/**
 * The "of N" denominator for a static virtual folder (All Email / Starred /
 * Important / Snoozed).
 *
 * One COUNT(*) round trip per view, invariant while paging — callers fetch it on
 * page 0 and reuse it, the same way the section and AI-category views do. Every
 * listing shows "X-Y of N"; a view with no countable source would otherwise page
 * with a bare "1-100" and no idea how much mail is behind it.
 *
 * Returns 0 on any failure, which the Paginator reads as "total unknown" and
 * falls back to hasMore-gated paging rather than showing a wrong number.
 */
export const fetchVirtualFolderTotal = async (virtualFolder: string): Promise<number> => {
  const key = VIRTUAL_FOLDER_COUNT_KEYS[virtualFolder];
  if (!key) return 0;
  try {
    // Ask for THIS view's count only — each one is a full tag scan.
    const res = await window.electronAPI.emails.getVirtualFolderCounts([key]);
    return res?.success && res.data ? (res.data[key] ?? 0) : 0;
  } catch {
    return 0;
  }
};

// Helper to get maxEmailsPerFolder from settings.
// Defaults must match `defaultSettings` in components/settings/types.ts —
// otherwise a fresh install (no localStorage entry yet) syncs at 1/10
// the configured limit until the user opens Settings and clicks Save.
export const getMaxEmailsPerFolder = (): number => {
  try {
    const stored = localStorage.getItem('sarvinbox-settings');
    if (stored) {
      const settings = JSON.parse(stored);
      return settings.maxEmailsPerFolder || 1000;
    }
  } catch {
    // Ignore errors
  }
  return 1000; // matches defaultSettings.maxEmailsPerFolder
};

// Helper to get bodyDownloadLimit from settings
export const getBodyDownloadLimit = (): number => {
  try {
    const stored = localStorage.getItem('sarvinbox-settings');
    if (stored) {
      const settings = JSON.parse(stored);
      return settings.bodyDownloadLimit || 1000;
    }
  } catch {
    // Ignore errors
  }
  return 1000; // matches defaultSettings.bodyDownloadLimit
};

// Helper to get maxAIProcessingEmails from settings
export const getMaxAIProcessingEmails = (): number => {
  try {
    const stored = localStorage.getItem('sarvinbox-settings');
    if (stored) {
      const settings = JSON.parse(stored);
      return settings.maxAIProcessingEmails || 500;
    }
  } catch {
    // Ignore errors
  }
  return 500; // matches defaultSettings.maxAIProcessingEmails
};

/**
 * The reputation settings — blocklists, who answers, link lookups,
 * registration dates. The one pair of helpers that read and write them, so the
 * Security tab and the main process never disagree about the shape stored in
 * the settings blob.
 *
 * Read with core's `readBlocklistPrefs` — the same function main reads them
 * with — over the WHOLE blob, because the fields the retired Settings > General
 * control left beside the section are part of what it means: on with every
 * list by default, the old saved "off" migrated once, an explicit "Off" kept,
 * anything else literal. See packages/core/src/utils/blocklist-prefs.ts.
 */
export type ReputationPrefs = BlocklistPrefs;

export const getReputationPrefs = (): ReputationPrefs => {
  let blob: unknown;
  try {
    const stored = localStorage.getItem('sarvinbox-settings');
    blob = stored ? JSON.parse(stored) : undefined;
  } catch {
    // A malformed blob reads as no settings: the defaults.
    blob = undefined;
  }
  return readBlocklistPrefs(blob, BLOCKLISTS.map((list) => list.name));
};

/** Read-modify-write, so saving this one section never drops the signatures,
 *  profile or anything else sharing the blob. The localStorage write is
 *  mirrored into the core DB and on to the main process by the app-settings
 *  bootstrap, which is what makes the change take effect without a restart. */
export const setReputationPrefs = (prefs: ReputationPrefs): void => {
  try {
    const stored = localStorage.getItem('sarvinbox-settings');
    const settings = stored ? JSON.parse(stored) : {};
    // `chosen` marks this as the user's own decision, so the migration of the
    // old saved default can never touch it; the complete shape (with
    // `provider`) is what makes the reader stop consulting the retired fields.
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ ...settings, reputation: { ...prefs, chosen: true } }));
  } catch {
    // Ignore errors
  }
};

// ===== Secret handling (keep passwords/tokens OUT of localStorage) ==========
// IMAP/SMTP passwords and OAuth tokens must never sit in plaintext on disk in
// the renderer. They live in the main-process safeStorage vault
// (window.electronAPI.secureCreds); localStorage keeps only non-secret metadata.
// These helpers strip secrets before any localStorage write and pull them out
// for storing in the vault.
const SECRET_KEYS = ['password', 'accessToken', 'refreshToken'] as const;
type SecretBag = { password?: string; accessToken?: string; refreshToken?: string };

/** A shallow copy of a config with all secret fields removed (safe for disk). */
export const stripSecrets = <T extends Record<string, any> | null | undefined>(config: T): T => {
  if (!config) return config;
  const clean: Record<string, any> = { ...config };
  for (const k of SECRET_KEYS) delete clean[k];
  return clean as T;
};

/** Just the secret fields (or undefined when there are none). */
export const extractSecrets = (config: Record<string, any> | null | undefined): SecretBag | undefined => {
  if (!config) return undefined;
  const out: SecretBag = {};
  for (const k of SECRET_KEYS) if (config[k]) out[k] = config[k];
  return Object.keys(out).length ? out : undefined;
};

/**
 * The vault entry for a config: its secret fields plus the host they're for
 * (main only ever sends a saved secret to that host) and the transport
 * relaxation chosen with them — security 'none' (main never sends a saved
 * secret more loosely than that). Undefined when the config carries no secret:
 * neither a host nor a relaxation is ever written without one. No certificate
 * setting is written: an approved certificate is stored by main's own dialog.
 */
export const vaultEntryFor = (
  config: Record<string, any> | null | undefined,
): (SecretBag & TransportOptIns & { host?: string }) | undefined => {
  const secrets = extractSecrets(config);
  if (!secrets || !config) return undefined;
  const entry = { ...secrets, ...transportOptInsOf(config) };
  return typeof config.host === 'string' && config.host ? { ...entry, host: config.host } : entry;
};

/**
 * Whether the vault holds a `kind` password under any of the candidate ids
 * (a legacy account may be vaulted under its registry id or the host-derived
 * one). A yes/no only: the renderer never receives a stored password — main
 * injects it when it connects.
 */
export const vaultHasPassword = async (
  candidateIds: (string | undefined | null)[],
  kind: 'imap' | 'smtp',
): Promise<boolean> => {
  const api = (window as any)?.electronAPI?.secureCreds;
  if (!api?.hasPassword) return false;
  for (const id of new Set(candidateIds.filter(Boolean) as string[])) {
    try {
      const res = await api.hasPassword(id, kind);
      if (res?.success && res.data) return true;
    } catch { /* try next candidate */ }
  }
  return false;
};

/** The two secrets an account may hold. */
export type SecretKind = 'imap' | 'smtp';

/** The owner the legacy single-account keys (`sarvinbox-credentials` / `-smtp-credentials`) are tracked under. */
const LEGACY_OWNER = '';

/**
 * Plaintext secrets an older build left on disk whose vault write was refused
 * this session (keyed `kind:owner`): after a refused write they are the ONLY
 * copy, so no write of the account list or the legacy keys may strip them.
 * Marked by a refused write (the startup migration, a connect), cleared by a
 * successful one. Memory only: the next launch's migration tries again.
 */
const unvaulted = new Set<string>();
const unvaultedKey = (owner: string, kind: SecretKind): string => `${kind}:${owner}`;

const noteVaultOutcome = (owner: string, kind: SecretKind, saved: boolean): void => {
  if (saved) unvaulted.delete(unvaultedKey(owner, kind));
  else unvaulted.add(unvaultedKey(owner, kind));
};

/** Forget what this session learned about refused vault writes. Tests only. */
export const resetUnvaultedSecretsForTest = (): void => { unvaulted.clear(); };

/**
 * What a vault write answered. `refused` carries main's answer: a fixed
 * sentence (never a library's text) and its code — ACCOUNT_UNAVAILABLE when
 * main read its registry and does not list the account (or an add's sign-in
 * proof expired), none when the registry could not be read or the write
 * failed.
 */
export type VaultSave =
  | { status: 'saved' }
  /** The config carries no secret: nothing was sent. */
  | { status: 'nothing' }
  | { status: 'refused'; error?: string; code?: string };

/**
 * Put `config`'s `kind` secret into main's vault under `accountId`. A
 * `{ success: false }` answer is a refusal exactly like a throw — never
 * "saved" (it used to be ignored, and the caller then stripped the
 * plaintext, so the password was saved nowhere).
 */
export const saveSecretToVault = async (accountId: string, kind: SecretKind, config: Record<string, any> | null | undefined): Promise<VaultSave> => {
  const entry = vaultEntryFor(config);
  if (!entry) return { status: 'nothing' };
  let outcome: VaultSave;
  try {
    const res = await (window as any)?.electronAPI?.secureCreds?.set?.(accountId, { [kind]: entry });
    outcome = res?.success === true ? { status: 'saved' } : { status: 'refused', error: res?.error, code: res?.code };
  } catch {
    outcome = { status: 'refused' };
  }
  noteVaultOutcome(accountId, kind, outcome.status === 'saved');
  return outcome;
};

/**
 * One-time migration: move any IMAP/SMTP secrets into the encrypted main-process
 * vault, then rewrite localStorage WITHOUT them. Reads the IN-MEMORY accounts
 * (passed by the caller) as the source of truth — NOT localStorage — because the
 * module-load account migration (`migrateAccounts`) may already have stripped
 * localStorage via `saveAccounts`, whereas the in-memory registry still carries
 * the secrets. Idempotent — a no-op once everything's migrated.
 *
 * Main vaults a secret only for a CONFIGURED account (CASA 3.1.4). Each secret is
 * offered under the ids its account may be registered as (its own, then the id
 * main derives from its address and server; a legacy single-account entry also
 * under its matching account's id and the pre-host-keying id). When main read
 * its registry and refused every one of them (code ACCOUNT_UNAVAILABLE), the
 * account is gone and its plaintext is discarded with the rest; any other
 * failure (an unreadable registry, a failed write) keeps ALL plaintext for the
 * next launch.
 */
export const migrateCredentialsToVault = async (accounts: StoredAccount[]): Promise<void> => {
  try {
    const api = (window as any)?.electronAPI?.secureCreds;
    if (!api) return;

    let allSettled = true;
    let discarded = 0;
    // `owner`: whose plaintext this is on disk (an account row's id, or the
    // legacy keys), so a write that is not settled keeps it there.
    const store = async (owner: string, candidateIds: (string | undefined)[], imap?: SecretBag, smtp?: SecretBag): Promise<void> => {
      if (!imap && !smtp) return;
      const settle = (saved: boolean) => {
        if (imap) noteVaultOutcome(owner, 'imap', saved);
        if (smtp) noteVaultOutcome(owner, 'smtp', saved);
      };
      for (const id of new Set(candidateIds.filter((value): value is string => typeof value === 'string' && value !== ''))) {
        try {
          const res = await api.set(id, { imap, smtp });
          if (res?.success) { settle(true); return; }
          // Not configured (settled): try the next id this account may be registered as.
          if (res?.code === FAILURE_CODES.ACCOUNT_UNAVAILABLE) continue;
        } catch { /* a failed write, like an uncoded refusal, is not settled */ }
        allSettled = false;
        settle(false);
        return;
      }
      // Main read its registry and lists none of them: nothing left to keep it for.
      discarded += 1;
      settle(true);
    };
    /** The id main derives from this login, when the server is known. */
    const derivedId = (username: unknown, host: unknown): string | undefined =>
      typeof username === 'string' && username && typeof host === 'string' && host ? accountIdFor(username, host) : undefined;

    for (const a of accounts) {
      await store(
        a.id,
        [a.id, derivedId(a.imapConfig?.username || a.email, a.imapConfig?.host)],
        vaultEntryFor(a.imapConfig),
        vaultEntryFor(a.smtpConfig as any),
      );
    }

    // Legacy single-account keys (pre multi-account, or if they still hold a
    // plaintext secret). Stored under the MATCHING account's real registry id
    // when we can find it (its id may predate host-keying), else the derived id,
    // else the pre-host-keying one — so rehydration (which tries both) finds it.
    // The owner is found the way removal finds it (`legacyImapBelongsTo`: either
    // id scheme, or the same login on the same server), first: a login that is
    // not the address (`jdoe` for jdoe@corp.example) matches no address lookup,
    // and every other candidate is an id main does not list — so the only copy
    // of that account's password was discarded as "no longer configured".
    const legacyImap = loadSavedCredentials();
    if (legacyImap?.username) {
      await store(
        LEGACY_OWNER,
        [
          accounts.find((a) => legacyImapBelongsTo(legacyImap, a))?.id,
          findAccountByEmailHost(accounts, legacyImap.username, legacyImap.host)?.id,
          accountIdFor(legacyImap.username, legacyImap.host),
          accountIdFor(legacyImap.username),
        ],
        vaultEntryFor(legacyImap),
        vaultEntryFor(loadSavedSmtpCredentials() as any),
      );
    }

    // Only strip plaintext once every secret is confirmed in the vault (or its
    // account is confirmed gone) — a disk failure must never leave localStorage
    // stripped AND the vault empty. On a failure we keep localStorage as-is and
    // retry next launch. saveAccounts / saveCredentials / saveSmtpCredentials all
    // strip on write.
    if (allSettled) {
      saveAccounts(accounts);
      if (legacyImap) saveCredentials(legacyImap, { vaulted: true });
      const legacySmtp = loadSavedSmtpCredentials();
      if (legacySmtp) saveSmtpCredentials(legacySmtp, { vaulted: true });
      if (discarded) accountsLogger.warn(`[Store] Discarded the saved passwords of ${discarded} account(s) that are no longer configured`);
    } else {
      accountsLogger.warn('[Store] Credential vault migration incomplete — leaving plaintext in place for safety');
    }
  } catch (e) {
    accountsLogger.warn('[Store] Credential vault migration skipped:', errorDiagnostic(e));
  }
};

// Load saved credentials from localStorage
export const loadSavedCredentials = () => {
  try {
    const saved = localStorage.getItem('sarvinbox-credentials');
    if (saved) {
      return JSON.parse(saved);
    }
  } catch (error) {
    accountsLogger.warn('[Store] Failed to load the saved imap credentials:', errorDiagnostic(error));
  }
  return null;
};

/** Options for writing a legacy single-account key. */
interface LegacySaveOptions {
  /** The vault has just accepted THIS login's secret, so a plaintext copy of it on disk may go. */
  vaulted?: boolean;
}

/**
 * The plaintext login an older build left under the legacy key `key`, when it
 * still holds a secret whose vault write was refused this session: then it is
 * the ONLY copy of that secret. Null otherwise.
 */
const refusedLegacyLogin = (key: string, kind: SecretKind): { username?: unknown; host?: unknown } | null => {
  if (!unvaulted.has(unvaultedKey(LEGACY_OWNER, kind))) return null;
  let stored: unknown = null;
  try { stored = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { /* unreadable: nothing to keep */ }
  return extractSecrets(stored as Record<string, any> | null) ? stored as { username?: unknown; host?: unknown } : null;
};

const keptRefusedLegacyLogin = (kind: SecretKind): void => {
  accountsLogger.warn(`[Store] Kept the ${kind} credentials an older version saved: their vault write was refused`);
};

/**
 * Write `config`, stripped of its secrets, to the legacy key `key` — unless
 * the key still holds a plaintext secret whose vault write was refused this
 * session: then it is the only copy, and it stays exactly as it is (a write
 * for another login, or one the vault did not take, would strip it). The vault
 * taking this same login's secret releases it.
 */
const saveLegacyKey = (key: string, kind: SecretKind, config: any, options: LegacySaveOptions): void => {
  try {
    const refused = refusedLegacyLogin(key, kind);
    if (refused) {
      if (!(options.vaulted && sameLogin(refused, config))) {
        keptRefusedLegacyLogin(kind);
        return;
      }
      noteVaultOutcome(LEGACY_OWNER, kind, true);
    }
    // Strip secrets — the password/tokens live in the encrypted vault, never here.
    localStorage.setItem(key, JSON.stringify(stripSecrets(config)));
  } catch (error) {
    accountsLogger.warn(`[Store] Failed to save the ${kind} credentials:`, errorDiagnostic(error));
  }
};

// Save credentials to localStorage
export const saveCredentials = (config: any, options: LegacySaveOptions = {}) => {
  saveLegacyKey('sarvinbox-credentials', 'imap', config, options);
};

/** Options for removing a legacy single-account key. */
interface LegacyClearOptions {
  /**
   * The user is deleting this login's credentials (removing its account, or
   * its sending): a plaintext copy of THAT login goes even while its vault
   * write was refused. `'any'`: whichever login it is — the caller already
   * found it belongs to what is being deleted, or no account remains.
   */
  forget?: { username?: unknown; host?: unknown } | 'any' | null;
}

/**
 * Remove the legacy key `key` — unless it still holds a plaintext secret whose
 * vault write was refused this session (the rule `saveLegacyKey` keeps): then
 * it is the only copy, and an add, a switch, a disconnect or a rolled-back
 * add, which only move which login is "current", must not destroy it. Only
 * deleting that login itself (`options.forget`) removes it then.
 */
const clearLegacyKey = (key: string, kind: SecretKind, options: LegacyClearOptions): void => {
  try {
    const refused = refusedLegacyLogin(key, kind);
    if (refused) {
      const { forget } = options;
      if (!(forget === 'any' || (forget && sameLogin(refused, forget)))) {
        keptRefusedLegacyLogin(kind);
        return;
      }
      // Deleted on purpose: nothing is left to keep for this session.
      noteVaultOutcome(LEGACY_OWNER, kind, true);
    }
    localStorage.removeItem(key);
  } catch (error) {
    accountsLogger.warn(`[Store] Failed to clear the ${kind} credentials:`, errorDiagnostic(error));
  }
};

// Clear saved credentials
export const clearCredentials = (options: LegacyClearOptions = {}) => {
  clearLegacyKey('sarvinbox-credentials', 'imap', options);
};

// Load saved SMTP credentials from localStorage
export const loadSavedSmtpCredentials = (): SMTPConfig | null => {
  try {
    const saved = localStorage.getItem('sarvinbox-smtp-credentials');
    if (saved) {
      return JSON.parse(saved);
    }
  } catch (error) {
    accountsLogger.warn('[Store] Failed to load the saved smtp credentials:', errorDiagnostic(error));
  }
  return null;
};

// Save SMTP credentials to localStorage
export const saveSmtpCredentials = (config: SMTPConfig, options: LegacySaveOptions = {}) => {
  saveLegacyKey('sarvinbox-smtp-credentials', 'smtp', config, options);
};

// Clear saved SMTP credentials from localStorage (e.g. on account removal, so a
// stale sending config can't be picked up by a later account).
export const clearSmtpCredentials = (options: LegacyClearOptions = {}) => {
  clearLegacyKey('sarvinbox-smtp-credentials', 'smtp', options);
};

/** Same login (username) on the same server, case-insensitively. */
const sameLogin = (
  a: { username?: unknown; host?: unknown } | null | undefined,
  b: { username?: unknown; host?: unknown } | null | undefined,
): boolean =>
  typeof a?.username === 'string' && a.username !== '' && typeof b?.username === 'string' &&
  a.username.toLowerCase() === b.username.toLowerCase() &&
  String(a.host ?? '').toLowerCase() === String(b.host ?? '').toLowerCase();

/** Whether the legacy single-account IMAP entry is this account's (by id, either id scheme, or login). */
const legacyImapBelongsTo = (imap: { username?: string; host?: string }, account: StoredAccount): boolean =>
  !!imap.username && (
    account.id === accountIdFor(imap.username, imap.host) ||
    account.id === accountIdFor(imap.username) ||
    sameLogin(imap, account.imapConfig)
  );

/**
 * Forget the plaintext secrets older builds left in localStorage for a REMOVED
 * account (CASA 6.6.1).
 *
 * `migrateCredentialsToVault` deliberately leaves them in place when the vault
 * write fails — they are then the only copy — so removal is the moment they
 * must go, and only theirs:
 * - the legacy single-account keys (`sarvinbox-credentials` /
 *   `-smtp-credentials`) are removed when they are this account's and no
 *   remaining account's. A remaining account's entry is never touched: after a
 *   failed vault migration it is that account's only copy of its password.
 *   (The two keys are a pair — the legacy account's IMAP and SMTP — so SMTP
 *   goes with a matching IMAP entry, or on its own SMTP login.)
 * - when no account remains, both keys go regardless of whose they look like.
 *   Left behind, `migrateAccounts` would resurrect them as "Account 1" at the
 *   next launch — and a later account could inherit a stale sending config.
 * The account's own `sarvinbox-accounts` row is dropped by `removeAccount`,
 * which leaves every remaining row as it is stored.
 */
export const forgetLegacySecretsFor = (removed: StoredAccount | undefined, remaining: StoredAccount[]): void => {
  // Deleting, so a plaintext copy whose vault write was refused goes too: the
  // account it belongs to is the one being removed (or none remains).
  if (remaining.length === 0) {
    clearCredentials({ forget: 'any' });
    clearSmtpCredentials({ forget: 'any' });
    return;
  }
  if (!removed) return;
  const imap = loadSavedCredentials();
  const imapWasRemoved = !!imap?.username && legacyImapBelongsTo(imap, removed) &&
    !remaining.some((a) => legacyImapBelongsTo(imap, a));
  if (imapWasRemoved) clearCredentials({ forget: 'any' });
  const smtp = loadSavedSmtpCredentials();
  if (
    smtp?.username &&
    (imapWasRemoved || sameLogin(smtp, removed.smtpConfig)) &&
    !remaining.some((a) => sameLogin(smtp, a.smtpConfig))
  ) {
    clearSmtpCredentials({ forget: 'any' });
  }
};

// Which sending settings an account uses — derived for OAuth, stored for a
// password account — is ONE rule shared with the main process, which connects
// another account's sending on its own when that account has mail due.
export { deriveSmtpFromImap, effectiveSmtpConfig };

const SMTP_CONFIGURED_KEY = 'sarvinbox-smtp-configured';

/** Whether the user has explicitly verified SMTP (sending) for this account. */
export const loadSmtpConfigured = (): boolean => {
  try { return localStorage.getItem(SMTP_CONFIGURED_KEY) === 'true'; } catch { return false; }
};

export const saveSmtpConfigured = (value: boolean) => {
  try {
    if (value) localStorage.setItem(SMTP_CONFIGURED_KEY, 'true');
    else localStorage.removeItem(SMTP_CONFIGURED_KEY);
  } catch { /* ignore */ }
};

// ===== Multi-account registry (Stage 1) =====================================
// A list of configured accounts, plus which one is active. Migrated from the
// legacy single-account keys (sarvinbox-credentials / -smtp-credentials) so
// existing users become "Account 1" with no data loss.

const ACCOUNTS_KEY = 'sarvinbox-accounts';
const ACTIVE_ACCOUNT_KEY = 'sarvinbox-active-account';

export const loadAccounts = (): StoredAccount[] => {
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
};

/** An account row as it may be persisted: its IMAP/SMTP secrets removed. */
const withoutSecrets = (a: StoredAccount): StoredAccount => ({
  ...a,
  imapConfig: stripSecrets(a.imapConfig),
  smtpConfig: stripSecrets(a.smtpConfig as any),
});

/**
 * Accounts being removed right now. Their registry row is already gone in main
 * while the removal waits (up to the OAuth revocation bound), but the row stays
 * in the list here until it returns — and a snapshot mirrored in that window
 * would write the row straight back. Main tombstones removed ids as well; this
 * keeps them out of the snapshot in the first place.
 */
const notMirrored = new Set<string>();

/** Keep `accountId` out of (or let it back into) the registry mirror. */
export const setAccountMirrored = (accountId: string, mirrored: boolean): void => {
  if (mirrored) notMirrored.delete(accountId);
  else notMirrored.add(accountId);
};

/**
 * `rows` as they may be written to localStorage: each row stripped, except
 * that a secret an older build left on disk whose vault write was refused
 * this session is carried over from the row ON DISK — never a new one (a
 * password typed now is never written in plaintext), and never into the
 * registry mirror.
 */
const keepingUnvaultedSecrets = (rows: StoredAccount[]): StoredAccount[] => {
  const stored = new Map(loadAccounts().map((row) => [row?.id, row]));
  return rows.map((row) => {
    let kept = row;
    for (const [kind, field] of [['imap', 'imapConfig'], ['smtp', 'smtpConfig']] as const) {
      if (!unvaulted.has(unvaultedKey(row.id, kind)) || !kept[field]) continue;
      const secrets = extractSecrets(stored.get(row.id)?.[field] as Record<string, any> | null | undefined);
      if (secrets) kept = { ...kept, [field]: { ...(kept[field] as object), ...secrets } };
    }
    return kept;
  });
};

export const saveAccounts = (accounts: StoredAccount[]) => {
  try {
    // Persist only non-secret metadata — each account's IMAP/SMTP secrets are
    // kept in the encrypted vault (keyed by account id), never in localStorage.
    const safe = accounts.map(withoutSecrets);
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(unvaulted.size ? keepingUnvaultedSecrets(safe) : safe));
    // Mirror the (stripped) snapshot into the durable DB registry — the source
    // of truth that survives a localStorage wipe. Fire-and-forget: the DB does
    // an UPSERT-only merge (never wipes on an empty/partial snapshot), so this
    // can only ever ADD durability. Phase 1 keeps localStorage as the fallback.
    // Never an account being removed (see notMirrored).
    // Main answers `success: false` for a write that failed, or for an account
    // it never saw sign in (see warnIfNotStored): logged, and sent again next time.
    const mirror = notMirrored.size ? safe.filter((a) => !notMirrored.has(a.id)) : safe;
    try { warnIfNotStored('The account list', (window as any)?.electronAPI?.accounts?.save?.(mirror)); } catch { /* ignore */ }
  } catch { /* ignore */ }
};

/**
 * Persist the registry WITHOUT stripping secrets. Used ONLY where stripping
 * could drop a secret from disk before it is safely in the vault: the
 * module-load `migrateAccounts` normalize/backfill, which runs before the vault
 * migration, and `removeAccount`, which writes the REMAINING rows back as they
 * were stored. Every other write goes through `saveAccounts` (which strips).
 */
const saveAccountsRaw = (accounts: StoredAccount[]) => {
  try { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts)); } catch { /* ignore */ }
};

const QUOTA_CACHE_KEY = 'sarvinbox-quota-cache';

/**
 * Mailbox storage usage, per account id. A `null` value is a real answer —
 * "asked, this server advertises no quota" — which is what stops the bar from
 * flashing a placeholder at every refresh on such an account. A MISSING key
 * means "never asked".
 */
export type QuotaCache = Record<string, { used: number; limit: number } | null>;

/**
 * Last-known quota per account. Persisted so a switch (or a cold start) can
 * paint the storage bar from the previous answer instead of an empty gap,
 * while the live QUOTA lookup runs behind it. Informational and self-correcting
 * — a stale entry is replaced by the fresh reply moments later.
 */
export const loadQuotaCache = (): QuotaCache => {
  try {
    const raw = localStorage.getItem(QUOTA_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return {};
    // Keep only a numeric pair or an explicit null — a corrupt entry would
    // render as "NaN of NaN" rather than simply not rendering.
    return Object.fromEntries(
      Object.entries(parsed as QuotaCache).filter(
        ([, v]) => v === null || (Number.isFinite(v?.used) && Number.isFinite(v?.limit)),
      ),
    );
  } catch {
    return {};
  }
};

export const saveQuotaCache = (cache: QuotaCache): void => {
  try { localStorage.setItem(QUOTA_CACHE_KEY, JSON.stringify(cache)); } catch { /* ignore */ }
};

export const loadActiveAccountId = (): string | null => {
  try { return localStorage.getItem(ACTIVE_ACCOUNT_KEY); } catch { return null; }
};

export const saveActiveAccountId = (id: string | null) => {
  try {
    if (id) localStorage.setItem(ACTIVE_ACCOUNT_KEY, id);
    else localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    // Mirror the active pointer into the durable registry (lightweight — no
    // runtime side effects, unlike accounts.setActive). Fire-and-forget; a
    // pointer main could not store is logged (warnIfNotStored).
    try { warnIfNotStored('The active account', (window as any)?.electronAPI?.accounts?.setActivePointer?.(id)); } catch { /* ignore */ }
  } catch { /* ignore */ }
};

// MUST stay byte-identical to accountIdFor + normAccountIdPart in
// @sarvinbox/core (packages/core/src/utils/id.ts) — that is the canonical copy
// used by the Electron main process. The renderer keeps this MIRROR because it
// cannot import core's runtime barrel (it transitively pulls mailparser →
// node 'stream', which the renderer bundle can't load). Any change here must be
// mirrored there, or account ids drift and vault-key lookups break.
const normIdPart = (s: string): string =>
  (s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const accountIdFor = (email: string, host?: string): string => {
  const base = normIdPart(email || 'default');
  const h = normIdPart(host || '');
  return h ? `acct-${base}--${h}` : `acct-${base}`;
};

/**
 * Human label for an account, disambiguated by IMAP host when the same address
 * is connected via more than one provider (so the color-dot tooltip in the list
 * and the opened mail tells the two apart). Plain email otherwise.
 */
// ===== Account display (single source of truth) ============================
// All account-identity rendering (switcher, settings, From bar, list/detail
// dots, signatures) goes through these so behavior is consistent everywhere and
// future account-specific settings can reuse them without divergence.

/** The account's IMAP host (used to disambiguate same-address accounts). */
export const accountHost = (account?: StoredAccount | null): string =>
  (account?.imapConfig?.host as string) || '';

/** True when the given email is connected via more than one provider — i.e. the
 *  host is needed to tell the accounts apart. */
export const isAccountEmailDuplicated = (accounts: StoredAccount[], email?: string): boolean =>
  accounts.filter((a) => (a.email || '').toLowerCase() === (email || '').toLowerCase()).length > 1;

/** Human label for an account, disambiguated by IMAP host when the same address
 *  is connected via more than one provider ("email (host)"), else plain email. */
export const accountDisplayLabel = (accounts: StoredAccount[], accountId?: string): string => {
  const a = accounts.find((x) => x.id === accountId);
  if (!a) return '';
  const email = a.email || '';
  const host = accountHost(a);
  return isAccountEmailDuplicated(accounts, email) && host ? `${email} (${host})` : email;
};

/**
 * Find an existing account by email + IMAP host (case-insensitive), so a
 * reconnect reuses the stored account (its id + DB) — while the same address on
 * another host is treated as a new, separate account. Existing single-host
 * accounts (whose id predates host-keying) are matched here and keep their id.
 */
export const findAccountByEmailHost = (
  accounts: StoredAccount[],
  email: string,
  host?: string,
): StoredAccount | undefined =>
  accounts.find(
    (a) =>
      (a.email || '').toLowerCase() === (email || '').toLowerCase() &&
      ((a.imapConfig?.host as string) || '').toLowerCase() === (host || '').toLowerCase(),
  );

/**
 * The account id a connect for these settings runs as: the existing account
 * with this email + IMAP host, else the id it will be created under. The ONE
 * rule — connect(), addAccount() and the forms that arm main's certificate
 * question for that connect (certificates:review) must agree on it.
 */
export const connectAccountId = (accounts: StoredAccount[], email: string, host: string): string =>
  findAccountByEmailHost(accounts, email, host)?.id ?? accountIdFor(email, host);

/** Shown under an existing account's (read-only) incoming server. */
export const SERVER_FIXED_HINT = 'To use a different server, add the account again with the new server.';

/** Why an existing account's settings cannot name another incoming server. */
export const SERVER_CHANGE_REFUSAL =
  'An account keeps its incoming mail server. To use a different server, add the account again with the new server (Settings → Accounts → Add account); you can then remove this one.';

/** Why an existing account's settings cannot sign in as another user. */
export const USER_CHANGE_REFUSAL = 'An account keeps the user it signs in as. To use another mailbox, add it as a new account.';

const mailboxPart = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : '';

/**
 * Why `settings` cannot be saved for the existing `account`, or null when they
 * can. An account keeps its mailbox: the user it signs in as and its incoming
 * server. The port, the connection security and the password may change.
 * Another server or user is another account (Add account): the account's
 * database holds its server's messages, UIDs and queued changes, which another
 * mailbox would be matched against — and saving it used to mint a second
 * account id while the open mailbox stayed on the first. Main refuses the same
 * connect (connect-owner.ts); this says so in the form before anything is sent.
 */
export const accountMailboxChangeRefusal = (
  account: StoredAccount | null | undefined,
  settings: { username?: unknown; host?: unknown },
): string | null => {
  const recorded = account?.imapConfig as { host?: unknown; username?: unknown } | null | undefined;
  if (!account || !recorded) return null;
  const host = mailboxPart(recorded.host);
  if (host && mailboxPart(settings.host) !== host) return SERVER_CHANGE_REFUSAL;
  const ownUsers = [recorded.username, account.email].map(mailboxPart).filter(Boolean);
  if (ownUsers.length > 0 && !ownUsers.includes(mailboxPart(settings.username))) return USER_CHANGE_REFUSAL;
  return null;
};

/**
 * Return the accounts registry, migrating the legacy single account into it on
 * first run. Persists the migrated list so subsequent loads are stable.
 */
export const migrateAccounts = (): { accounts: StoredAccount[]; activeAccountId: string | null } => {
  const existing = loadAccounts();
  if (existing.length > 0) {
    const active = loadActiveAccountId();
    // Backfill color + preference flags for accounts stored before these fields
    // existed, preserving each account's already-assigned color.
    const normalized = existing.reduce<StoredAccount[]>(
      (acc, a) => [...acc, normalizeAccount(a, acc)],
      [],
    );
    // Raw (non-stripping) write: this runs at module load, BEFORE the vault
    // migration, so secrets must stay on disk until they're safely vaulted.
    saveAccountsRaw(normalized);
    return {
      accounts: normalized,
      activeAccountId: normalized.some((a) => a.id === active) ? active : normalized[0].id,
    };
  }
  const imap = loadSavedCredentials();
  if (!imap?.username) return { accounts: [], activeAccountId: null };
  const account: StoredAccount = normalizeAccount({
    id: accountIdFor(imap.username, imap.host),
    email: imap.username,
    imapConfig: imap,
    smtpConfig: loadSavedSmtpCredentials(),
    smtpConfigured: loadSmtpConfigured(),
  });
  saveAccountsRaw([account]);
  saveActiveAccountId(account.id);
  return { accounts: [account], activeAccountId: account.id };
};

/**
 * One-time account-id canonicalization. Older builds minted host-less ids
 * (`acct-<email>`); the current scheme is `acct-<email>--<host>`. This rewrites
 * every legacy account in the registry to its canonical id and, for each, asks
 * the main process to move its id-keyed state (DB file, credential vault,
 * primary pointer, in-memory runtime) via `accounts:rekey`. Idempotent — once
 * ids are canonical it's a no-op — and safe to run on every startup. The
 * read-time multi-id vault fallback remains as a safety net until this is
 * proven, so a failed rekey never locks anyone out.
 *
 * MUST run before the app activates/connects an account so main re-keys the
 * stores before they're opened under the new id. Returns the canonicalized
 * registry (or null if nothing changed) so the caller can also update the
 * in-memory store — the CURRENT session must use the new ids too, else
 * `ensureAccountRuntime(oldId)` would open a fresh empty DB at the old hash.
 */
export const canonicalizeAccountIds = async (): Promise<{ accounts: StoredAccount[]; activeAccountId: string | null } | null> => {
  const accounts = loadAccounts();
  if (accounts.length === 0) return null;
  let active = loadActiveAccountId();
  let changed = false;
  const next: StoredAccount[] = [];
  for (const a of accounts) {
    const username = (a.imapConfig?.username as string) || a.email || '';
    const host = (a.imapConfig?.host as string) || '';
    // Can only canonicalize when we know the host (email+host is the target).
    const canonical = host ? accountIdFor(username, host) : a.id;
    if (canonical && canonical !== a.id) {
      try {
        const res = await window.electronAPI.accounts.rekey?.(a.id, canonical);
        if (res && res.success === false) throw new Error(res.error || 'rekey failed');
        if (active === a.id) active = canonical;
        next.push({ ...a, id: canonical });
        changed = true;
        accountsLogger.info('[AccountMigration] canonicalized', accountLogLabel(a.id), '->', accountLogLabel(canonical));
      } catch {
        // Keep the legacy id as-is; the read-time fallback still resolves it,
        // and the next startup retries the rekey. (Main also refuses one that
        // is not this account's own canonical id, or is already another's.)
        accountsLogger.warn('[AccountMigration] rekey refused or failed for', accountLogLabel(a.id));
        next.push(a);
      }
    } else {
      next.push(a);
    }
  }
  if (!changed) return null;
  saveAccounts(next);
  saveActiveAccountId(active);
  return { accounts: next, activeAccountId: active };
};

/** Insert or replace an account in the registry (by id) and persist. */
export const upsertAccount = (accounts: StoredAccount[], account: StoredAccount): StoredAccount[] => {
  const idx = accounts.findIndex((a) => a.id === account.id);
  if (idx >= 0) {
    // Preserve the existing color + preference flags across a reconnect/update,
    // only overriding with any explicitly-provided values on the incoming record.
    const merged = normalizeAccount({ ...accounts[idx], ...account }, accounts);
    const next = accounts.map((a) => (a.id === account.id ? merged : a));
    saveAccounts(next);
    return next;
  }
  const next = [...accounts, normalizeAccount(account, accounts)];
  saveAccounts(next);
  return next;
};

/**
 * Remove an account from the registry and persist. Call it only once the
 * account's removal has SUCCEEDED: the row it drops is the account's record,
 * and after a failed vault migration possibly its only copy of its password.
 *
 * Every remaining row already on disk is written back exactly as stored — not
 * through `saveAccounts`, which would strip its secrets: after a failed vault
 * migration (`migrateCredentialsToVault` leaves the plaintext for the next
 * launch's retry) they are that account's only copy. A remaining account with
 * no stored row yet is written as `saveAccounts` would write it. The DB
 * registry is not mirrored: `accounts:remove` drops the row there itself, and
 * the mirror is upsert-only.
 */
export const removeAccount = (accounts: StoredAccount[], id: string): StoredAccount[] => {
  const next = accounts.filter((a) => a.id !== id);
  const stored = new Map(loadAccounts().map((row) => [row?.id, row]));
  saveAccountsRaw(next.map((a) => stored.get(a.id) ?? withoutSecrets(a)));
  return next;
};

/**
 * Curated, theme-safe account colors (readable on light + dark) — 15 hand-picked
 * hues covering the realistic account range. Beyond these, colors are GENERATED
 * (see accountColorForIndex) so any number of accounts still gets a distinct dot.
 */
export const ACCOUNT_COLORS = [
  '#2563eb', // blue
  '#16a34a', // green
  '#db2777', // pink
  '#d97706', // amber
  '#7c3aed', // violet
  '#0891b2', // cyan
  '#dc2626', // red
  '#4f46e5', // indigo
  '#ca8a04', // yellow
  '#0d9488', // teal
  '#ea580c', // orange
  '#0ea5e9', // sky
  '#c026d3', // fuchsia
  '#65a30d', // lime
  '#78716c', // stone
];

/** HSL (h 0-360, s/l 0-100) -> #rrggbb. Pure, no deps. */
const hslToHex = (h: number, s: number, l: number): string => {
  const sn = s / 100;
  const ln = l / 100;
  const a = sn * Math.min(ln, 1 - ln);
  const f = (n: number): string => {
    const k = (n + h / 30) % 12;
    const c = ln - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * c).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
};

// Even hue spacing for generated colors: the golden angle spreads successive
// hues around the wheel so adjacent indices never look alike.
const GOLDEN_ANGLE = 137.508;

/**
 * Deterministic, distinct color for the account at 0-based index `i`. The first
 * ACCOUNT_COLORS.length indices use the curated palette; beyond that, colors are
 * generated by walking the hue wheel — so ANY number of accounts (10, 20, 100…)
 * each get a unique-looking dot with no wrap/repeat.
 */
export const accountColorForIndex = (i: number): string => {
  if (i < ACCOUNT_COLORS.length) return ACCOUNT_COLORS[i];
  const hue = ((i - ACCOUNT_COLORS.length) * GOLDEN_ANGLE) % 360;
  return hslToHex(hue, 68, 45);
};

/** Pick the lowest-index color not already used by an existing account, so a
 *  removed account's color is reused before generating new ones. Scales to any
 *  number of accounts (no wrap/repeat). */
export const pickAccountColor = (accounts: StoredAccount[]): string => {
  const used = new Set(accounts.map((a) => a.color).filter(Boolean));
  for (let i = 0; i < accounts.length + 1; i++) {
    const c = accountColorForIndex(i);
    if (!used.has(c)) return c;
  }
  return accountColorForIndex(accounts.length);
};

/**
 * Ensure an account has a color and the per-account preference flags. Undefined
 * flags default to enabled so legacy (pre-multi-account) accounts behave like
 * they always did. `others` is the rest of the registry, used to avoid color
 * collisions when assigning.
 *
 * Also SELF-HEALS the SMTP config: an OAuth account's sending config is fully
 * determined by its provider, so we overwrite any stale/crossed stored SMTP
 * (e.g. a `smtp.sarv.com` password config that leaked onto a Gmail account that
 * shares an email address) with the correct derived one. Since normalizeAccount
 * runs on load + every upsert, the wrong value is rewritten in localStorage, not
 * just ignored at runtime.
 */
export const normalizeAccount = (account: StoredAccount, others: StoredAccount[] = []): StoredAccount => {
  const normalized: StoredAccount = {
    ...account,
    color: account.color ?? pickAccountColor(others),
    includeInUnified: account.includeInUnified ?? true,
    backgroundSync: account.backgroundSync ?? true,
    notify: account.notify ?? true,
    identities: normalizeIdentities(account.email, account.identities),
  };
  if ((normalized.imapConfig as { authMethod?: string })?.authMethod === 'oauth2') {
    const derived = effectiveSmtpConfig(normalized);
    if (derived) {
      normalized.smtpConfig = derived;
      normalized.smtpConfigured = true;
    }
  } else if ((normalized.smtpConfig as { authMethod?: string } | null)?.authMethod === 'oauth2') {
    // The account is no longer oauth2 (e.g. repaired back to app-password auth)
    // but still carries the SMTP config DERIVED for it above — token-based, with
    // no password and no vault secret behind it. `smtpConfigured: true` then
    // makes SmtpConnector attempt a doomed connect on every IMAP connect. Drop
    // it so sending shows as un-set-up, which is the truth.
    normalized.smtpConfig = null;
    normalized.smtpConfigured = false;
  }
  return normalized;
};

// Load saved view mode from localStorage
export const loadSavedViewMode = (): ViewMode => {
  try {
    const saved = localStorage.getItem('sarvinbox-view-mode');
    if (saved && ['no-split', 'vertical', 'horizontal'].includes(saved)) {
      return saved as ViewMode;
    }
  } catch (error) {
    console.error('[Store] Failed to load saved view mode:', error);
  }
  return 'no-split'; // Default view mode
};

// Save view mode to localStorage
export const saveViewMode = (mode: ViewMode) => {
  try {
    localStorage.setItem('sarvinbox-view-mode', mode);
  } catch (error) {
    console.error('[Store] Failed to save view mode:', error);
  }
};

// Load inbox settings from localStorage
export const loadInboxSettings = (): { inboxType: InboxType; showImportanceMarkers: boolean; inboxSections: InboxSection[] } => {
  const defaults = { inboxType: 'priority_first' as InboxType, showImportanceMarkers: true, inboxSections: DEFAULT_SECTIONS['priority_first'] || [] };
  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    if (stored) {
      const settings = JSON.parse(stored);
      const inboxType: InboxType = settings.inboxType || defaults.inboxType;
      const showImportanceMarkers = typeof settings.showImportanceMarkers === 'boolean' ? settings.showImportanceMarkers : defaults.showImportanceMarkers;
      let inboxSections: InboxSection[];
      if (settings.inboxSections && settings.inboxSections.length > 0) {
        inboxSections = settings.inboxSections;
      } else if (inboxType !== 'default') {
        inboxSections = DEFAULT_SECTIONS[inboxType] || [];
      } else {
        inboxSections = [];
      }
      return { inboxType, showImportanceMarkers, inboxSections };
    }
  } catch (e) {
    console.error('[Store] Failed to load inbox settings:', e);
  }
  return defaults;
};

/**
 * Adopt tag changes the MAIN process made on its own.
 *
 * Every other tag write starts in this window, which flips its own row before
 * persisting. An extension inverts that: `context.mail` writes to storage and
 * pushes the flag to the server with nothing telling the open list, so the row
 * kept its old tags until an unrelated action happened to re-query — the OTP
 * card's copy button marking the mail read everywhere except on screen.
 *
 * Deliberately NOT folded into the AI-categorization listeners: those bail out
 * early when no categorization API is present, and mail state must not depend
 * on whether AI is wired up.
 */
export function setupPersistedTagListener(useEmailStore: { getState: () => any }): void {
  if (typeof window === 'undefined' || !window.electronAPI?.emails?.onTagsUpdated) return;

  window.electronAPI.emails.onTagsUpdated((update) => {
    if (!update?.emailId) return;
    const state = useEmailStore.getState();
    const owner = state._accountIdFor?.(update.emailId);
    if (update.accountId && owner && update.accountId !== owner) return;
    state.applyPersistedTags(update.emailId, update.tags);
  });
}

/**
 * The AI icon's record changed in main (an agent action, or its Undo). The
 * email list reads `aiActions` from the rows it loaded, so without this a row
 * would show the old record until the list happened to reload.
 */
export function setupAiActionsListener(useEmailStore: { getState: () => any }): void {
  if (typeof window === 'undefined' || !window.electronAPI?.emails?.onAiActionsUpdated) return;

  window.electronAPI.emails.onAiActionsUpdated((update) => {
    if (!update?.emailId) return;
    const state = useEmailStore.getState();
    const owner = state._accountIdFor?.(update.emailId);
    if (update.accountId && owner && update.accountId !== owner) return;
    state.applyAiActions(update.emailId, update.aiActions);
  });
}

/**
 * A draft appeared: refresh the sidebar Drafts count and, when the Drafts folder
 * is the view on screen, its list. Shared by user saves and AI-drafted replies.
 */
export function refreshDraftsViews(s: {
  folders?: Array<{ id: string; specialUse?: string | null; path?: string | null }>;
  selectedFolderId?: string | null;
  loadFolders?: () => unknown;
  _reloadCurrentView?: () => unknown;
}): void {
  s.loadFolders?.();
  const cur = (s.folders || []).find((f) => f.id === s.selectedFolderId);
  if (cur && isDraftsFolder(cur)) {
    s._reloadCurrentView?.();
  }
}

/** Is this folder the account's Drafts folder? */
export function isDraftsFolder(folder: { specialUse?: string | null; path?: string | null }): boolean {
  return folder.specialUse === '\\Drafts' || (folder.path || '').toLowerCase().includes('draft');
}

// Set up AI categorization IPC event listeners (called once at module load)

const aiCategorizationLogger = createLogger('ai-categorization-store');

export function setupAICategorizationListeners(useEmailStore: { setState: (state: any) => void; getState: () => any }): void {
  if (typeof window === 'undefined' || !window.electronAPI?.aiCategorization) return;

  window.electronAPI.aiCategorization.onProgress((progress) => {
    // Clear badge cache so newly categorized emails show their tags
    clearCategoryBadgeCache();
    useEmailStore.setState({
      aiProcessingProgress: progress,
      aiCategoryCountsLastUpdate: Date.now(),
    });
  });

  window.electronAPI.aiCategorization.onComplete((data) => {
    // Clear category badge cache so badges refresh with new data
    clearCategoryBadgeCache();
    useEmailStore.setState({
      aiProcessing: false,
      aiProcessingProgress: null,
      // A run that ended leaves no earlier start's sentence on the dashboard.
      aiProcessingError: null,
      aiCategoryCountsLastUpdate: Date.now(),
    });
    // A run that categorized emails without a terminal failure proves the
    // provider works again — clear any stale "AI inactive" banner.
    if (data?.ok) reportAIHealthy();
    // Reload the current view so new category tags appear without manual refresh
    useEmailStore.getState()._reloadCurrentView?.();
  });

  window.electronAPI.aiCategorization.onError((error) => {
    useEmailStore.setState({
      aiProcessing: false,
      aiProcessingProgress: null,
      // The run's failure goes to the AI banner (terminal) or is retried by
      // main (transient); an earlier start's sentence must not stay behind.
      aiProcessingError: null,
    });
    // Terminal failure (bad key / no credits / 4xx): surface the "AI inactive"
    // banner with its Fix button so the user knows to act. Transient failures
    // aren't raised here — the main process auto-restarts those on its own.
    if (error?.terminal) {
      reportAIUnhealthy(error.reason || error.message || 'AI is unavailable.', error.status);
    }
    // What kind of failure, never its wording (it can quote the provider's reply).
    aiCategorizationLogger.warn(`AI categorization error from main: kind=${error?.kind ?? 'unknown'} terminal=${error?.terminal === true} status=${error?.status ?? 'none'}`);
  });

  // Live per-email categorization from the unified (background) pipeline — for
  // ANY account. Without this, the pipeline writes category tags to the DB but
  // the UI never hears about it, so badges/counts only appear after a manual
  // refresh or a tab switch (exactly the "I don't see the tag" symptom).
  let liveCountTimer: ReturnType<typeof setTimeout> | null = null;
  window.electronAPI.agent?.onEmailProcessed?.((data) => {
    if (!data?.emailId) return;
    // 1. Update the specific row's badge in place (no remount/refetch).
    applyEmailCategories(data.emailId, data.categories || []);
    // 2. Debounced: bump category counts, and if a category tab is the active
    //    view, rebuild it so newly-matching mail appears / non-matching drops —
    //    coalesced so a burst of background categorizations refreshes once.
    if (liveCountTimer) clearTimeout(liveCountTimer);
    liveCountTimer = setTimeout(() => {
      liveCountTimer = null;
      const state = useEmailStore.getState();
      useEmailStore.setState({ aiCategoryCountsLastUpdate: Date.now() });
      // Only when a category tab is the active view do we rebuild the list (so
      // newly-matching mail appears / non-matching drops). _reloadCurrentView
      // clears the badge cache itself, so no separate clear is needed.
      if (state.viewingAICategory) state._reloadCurrentView?.();
    }, 600);
  });

  // Background pipeline AI availability. The main pipeline is the source of
  // truth for whether background AI (categorization, chat extraction, contact
  // enrichment) is actually running — the renderer having a provider in Settings
  // does NOT mean the pipeline received it (a main-process restart wipes its
  // in-memory config, and the already-mounted renderer never re-pushes). This
  // closes that silent-failure gap: either self-heal, or tell the user.
  window.electronAPI.agent?.onPipelineAIStatus?.((data) => {
    // A deliberate Skip/off choice is not a lost pipeline configuration.
    if (!isAIAssistEnabled()) return;
    if (data?.available) {
      // Pipeline has AI again — clear any "AI paused" banner.
      reportAIHealthy();
      return;
    }
    // Pipeline reports NO AI. If a provider IS configured here, the config just
    // didn't reach (or was lost by) the pipeline — re-push it (self-heal). The
    // push sets the pipeline's config, which emits `available:true` back to us
    // and clears the banner, so we don't flash it in this common case.
    if (getDefaultProvider()) {
      void syncAIProviderToMain();
      return;
    }
    // Genuinely no provider configured — nothing to re-push. Surface the
    // actionable "AI inactive" banner so the user knows AI is off and can set
    // one up via its Fix button, instead of AI silently doing nothing.
    reportAIUnhealthy(data?.reason || 'No AI provider connected — AI features are paused.');
  });

  // F3: a background AI-drafted reply landed in the Drafts folder. Refresh the
  // sidebar Drafts count, and if the Drafts folder is the active view, its list.
  window.electronAPI.agent?.onDraftReady?.(() => refreshDraftsViews(useEmailStore.getState()));

  // A draft the user wrote was saved (compose closed, autosave). Main sends this
  // the moment the local row is written, so the Drafts list shows it without
  // waiting on the IMAP append or the next sync.
  window.electronAPI.drafts?.onSaved?.(() => refreshDraftsViews(useEmailStore.getState()));

  // Main removed the thread's draft(s) after a reply was sent (the AI auto-draft
  // or a manual one) — drop them from every open view so the stale draft doesn't
  // linger in the Drafts list / thread until a refresh.
  window.electronAPI.drafts?.onRemoved?.(({ threadId, messageIds }) => {
    const s = useEmailStore.getState();
    const ids = new Set(messageIds || []);
    // The ONE draft predicate (core `isDraftRow`) — a sent copy with a stale
    // `|draft|` tag is the reader's reply and stays in the thread.
    const folders = conversationFoldersOf(s.folders);
    const rowIds = new Set<string>();
    for (const e of [...s.emails, ...s.threadEmails, ...s.searchResults] as any[]) {
      if (e?.messageId && ids.has(e.messageId)) rowIds.add(e.id);
      else if (threadId && e?.threadId === threadId && isDraftRow(e?.tags, folders)) rowIds.add(e.id);
    }
    rowIds.forEach((id) => s.removeDraftFromViews?.(id));
    s.loadFolders?.();
  });

  // Mirror main-process categorization logs into the renderer console, in a
  // DEV build only. The categorization service runs in main, so its lines
  // don't surface in devtools — without this, a developer sees an empty
  // console and can't tell if AI calls are succeeding, failing, or returning
  // unparseable JSON. Each line is prefixed [main:cat] so they're easy to spot.
  //
  // Never in a release: main has already written every one of these lines to
  // app.log, and the renderer forwards console.log/warn/error there too, so the
  // relay wrote each line a SECOND time — model output quoted in a failure
  // line included. `import.meta.env.DEV` is a build-time constant, so a
  // release bundle does not even subscribe.
  if (import.meta.env.DEV) {
    window.electronAPI.aiCategorization.onLog?.(({ level, message }) => {
      const prefix = '[main:cat]';
      if (level === 'error') console.error(prefix, message);
      else if (level === 'warn') console.warn(prefix, message);
      else console.log(prefix, message);
    });
  }
}

// ── Page-window merge ──────────────────────────────────────────────────────
// A background refresh (sync completion, IDLE flush) re-reads the list the user
// is looking at and folds it into the rows already on screen, so new mail
// appears without the list flashing empty. It must re-read THE SAME WINDOW the
// view is paged to and leave the window the same size: fetching a fixed 100 at
// offset 0 both grew a 25-row page to 100 (the reported "1-100 of 1,718" label
// on a 25-row page) and refreshed page 1's rows while the user was on page 4.

/** The fields a background refresh can legitimately change on a row on screen. */
const REFRESHABLE_FIELDS = ['tags', 'date', 'subject', 'threadIsStarred', 'threadIsImportant'] as const;

/** Minimal row shape the merge needs; every list row has these. */
export interface PageWindowRow {
  id: string;
  date?: number | string | null;
}

export interface PageWindowMerge<T> {
  /** The page's rows after the merge — always at most one page. */
  emails: T[];
  added: number;
  updated: number;
  removed: number;
  /** False when the refresh found nothing to do, so the caller can skip `set`
   *  (a new array identity re-renders every row and rebuilds every thread). */
  changed: boolean;
}

const rowWasRefreshed = <T extends PageWindowRow>(existing: T, incoming: T): boolean =>
  REFRESHABLE_FIELDS.some(
    (field) => (existing as Record<string, unknown>)[field] !== (incoming as Record<string, unknown>)[field],
  );

const newestFirst = <T extends PageWindowRow>(a: T, b: T): number =>
  (Number(b.date) || 0) - (Number(a.date) || 0);

/**
 * Cap a sorted window to `pageSize` ROWS, where a row is either one message
 * (no `rowKeyOf`) or one conversation. In conversation mode every message of an
 * accepted thread is kept wherever it sorts, so a thread is never half-shown.
 */
const capToPageWindow = <T,>(rows: T[], pageSize: number, rowKeyOf?: (row: T) => string): T[] => {
  const limit = Math.max(pageSize, 0);
  if (!rowKeyOf) return rows.slice(0, limit);
  const accepted = new Set<string>();
  return rows.filter((row) => {
    const key = rowKeyOf(row);
    if (accepted.has(key)) return true;
    if (accepted.size >= limit) return false;
    accepted.add(key);
    return true;
  });
};

/**
 * Fold a freshly-fetched page window into the rows currently on screen.
 *
 * `fresh` must come from the SAME query the view is paged to (same limit, same
 * offset), because it is authoritative for that window: a row on screen that
 * `fresh` no longer carries was deleted server-side (the realtime 'deleted'
 * event can miss deletes that happened while disconnected), and the result is
 * capped back to `pageSize` so new arrivals push the oldest row onto the next
 * page instead of stretching the one being read.
 *
 * `skipIds` holds rows inside the delete-undo window: still in the DB, so they
 * would otherwise come back as "new" and reappear as ghosts until a folder switch.
 *
 * `rowKeyOf` makes the cap count CONVERSATIONS instead of messages — pass it for
 * any view {@link isThreadPagedView} is true of, or the merge silently truncates
 * a thread-grained page mid-conversation.
 */
export function mergePageWindow<T extends PageWindowRow>(
  current: T[],
  fresh: T[],
  pageSize: number,
  skipIds: ReadonlySet<string> = new Set(),
  rowKeyOf?: (row: T) => string,
): PageWindowMerge<T> {
  const freshById = new Map(fresh.map((row) => [row.id, row]));
  const onScreenIds = new Set(current.map((row) => row.id));

  let updated = 0;
  const kept = current.reduce<T[]>((rows, row) => {
    const incoming = freshById.get(row.id);
    if (!incoming) return rows; // gone from the window — dropped, counted below
    if (rowWasRefreshed(row, incoming)) {
      updated++;
      return [...rows, incoming];
    }
    return [...rows, row];
  }, []);
  const removed = current.length - kept.length;

  const added = fresh.filter((row) => !onScreenIds.has(row.id) && !skipIds.has(row.id));
  const pageRows = capToPageWindow([...added, ...kept].sort(newestFirst), pageSize, rowKeyOf);

  return {
    emails: pageRows,
    added: added.length,
    updated,
    removed,
    // An over-long page shrinking back to its window is a change worth applying
    // even when nothing arrived, changed or vanished.
    changed: added.length > 0 || updated > 0 || removed > 0 || pageRows.length !== current.length,
  };
}
