import type { SMTPConfig } from '@sarvinbox/core';
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { applyEmailCategories, clearCategoryBadgeCache } from '../../../../src/components/email-list/CategoryBadges';
import { DEFAULT_SECTIONS } from '../../../../src/config/inbox-types';
import { DEFAULT_AGENT_SETTINGS, saveAgentSettings } from '../../../../src/services/agent-settings';
import { getDefaultProvider, reportAIHealthy, reportAIUnhealthy, syncAIProviderToMain } from '../../../../src/services/ai-service';
import {
  isDraftsFolder,
  refreshDraftsViews,
  ACCOUNT_COLORS,
  ALL_MAIL_PAGE_SIZE,
  SECTION_FULL_PAGE_SIZE,
  STANDARD_FOLDER_PAGE_SIZE,
  accountColorForIndex,
  accountDisplayLabel,
  accountHost,
  accountIdFor,
  accountMailboxChangeRefusal,
  SERVER_CHANGE_REFUSAL,
  USER_CHANGE_REFUSAL,
  canonicalizeAccountIds,
  clearCredentials,
  clearSmtpCredentials,
  computeSectionFetchLimit,
  deriveSmtpFromImap,
  effectiveSmtpConfig,
  extractSecrets,
  fetchAICategoryTotal,
  vaultEntryFor,
  vaultHasPassword,
  findAccountByEmailHost,
  forgetLegacySecretsFor,
  getBodyDownloadLimit,
  getEmailsPerPage,
  getMaxAIProcessingEmails,
  getMaxEmailsPerFolder,
  getPageSizeForView,
  isThreadPagedView,
  getPageSizeForState,
  isAccountEmailDuplicated,
  isFolderInView,
  findFolderPathById,
  decideSyncProgressRefresh,
  shouldAdoptSyncFolders,
  SYNC_PROGRESS_REFRESH_MS,
  loadAccounts,
  loadActiveAccountId,
  loadInboxSettings,
  loadQuotaCache,
  loadSavedCredentials,
  loadSavedSmtpCredentials,
  loadSavedViewMode,
  loadSmtpConfigured,
  migrateAccounts,
  migrateCredentialsToVault,
  normalizeAccount,
  pickAccountColor,
  removeAccount,
  resetUnvaultedSecretsForTest,
  resolveFolderTotal,
  SECTION_RELOAD_MAX_ITEMS,
  sectionDataSignature,
  sectionDataUnchanged,
  listenForRefusedAccounts,
  saveAccounts,
  saveActiveAccountId,
  saveCredentials,
  saveQuotaCache,
  saveSecretToVault,
  saveSmtpConfigured,
  saveSmtpCredentials,
  saveViewMode,
  isSignInRefused,
  setupAICategorizationListeners,
  stripSecrets,
  upsertAccount,
} from '../../../../src/store/helpers';
import { fetchVirtualFolderTotal, listRowsPatch } from '../../../../src/store/list-rows';
import type { StoredAccount } from '../../../../src/store/types';

// CategoryBadges owns the per-email category cache the categorization
// listeners clear and patch; stubbing it keeps those calls observable instead of
// depending on an IPC round trip. (vi.mock is hoisted above the imports above.)
vi.mock('../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
}));

// ai-service reaches for providers/HTTP on import; the listener tests only care
// that the right health call fires.
vi.mock('../../../../src/services/ai-service', () => ({
  reportAIHealthy: vi.fn(),
  reportAIUnhealthy: vi.fn(),
  getDefaultProvider: vi.fn(() => null as unknown),
  syncAIProviderToMain: vi.fn(),
}));

const SETTINGS_KEY = 'sarvinbox-settings';

/** Minimal in-memory localStorage — the vitest env is 'node', which has none. */
const installLocalStorage = () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  };
};

const writeSettings = (settings: Record<string, unknown> | string) =>
  localStorage.setItem(SETTINGS_KEY, typeof settings === 'string' ? settings : JSON.stringify(settings));

/** window.electronAPI does not exist under test — stub only what a unit needs. */
const installElectronAPI = (api: Record<string, unknown> = {}) => {
  (globalThis as any).window = { electronAPI: api };
};

const account = (over: Partial<StoredAccount> = {}): StoredAccount => ({
  id: 'acct-a-x-com--imap-x-com',
  email: 'a@x.com',
  imapConfig: { host: 'imap.x.com', username: 'a@x.com' },
  smtpConfig: null,
  smtpConfigured: false,
  color: '#2563eb',
  includeInUnified: true,
  backgroundSync: true,
  notify: true,
  ...over,
});

type ConsoleLevel = 'log' | 'warn' | 'error';
const spyOnConsole = (level: ConsoleLevel) => vi.spyOn(console, level).mockImplementation(() => {});
const consoleSpies = {} as Record<ConsoleLevel, ReturnType<typeof spyOnConsole>>;

beforeEach(() => {
  installLocalStorage();
  installElectronAPI();
  resetUnvaultedSecretsForTest();
  vi.clearAllMocks();
  vi.mocked(getDefaultProvider).mockReturnValue(null as unknown as never);
  // helpers.ts logs through raw console.* — silence it so the reporter stays
  // readable, and keep the handles so the log-mirroring test can assert on them.
  consoleSpies.log = spyOnConsole('log');
  consoleSpies.warn = spyOnConsole('warn');
  consoleSpies.error = spyOnConsole('error');
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as any).localStorage;
  delete (globalThis as any).window;
});

// ───────────────────────────── page sizing ─────────────────────────────────

// What breaks if this fails: a refused password or a revoked sign-in at
// startup no longer raises the re-authentication prompt (the user just sees
// mail stop arriving), or a network blip raises it and the user is asked to
// sign in again for nothing. Main answers fixed sentences since CASA 6.2.1, so
// the old match on the error's words ("invalid credentials", "invalid_grant")
// would never fire again; App.tsx asks this instead, by main's code.
describe('isSignInRefused', () => {
  it('is true for the AUTH_REFUSED code a failed connect carries', () => {
    const error = Object.assign(new Error('The server did not accept the sign-in. Check the password, or sign in to the account again.'), { code: 'AUTH_REFUSED' });
    expect(isSignInRefused(error)).toBe(true);
  });

  it('is false for a network failure, a security refusal or no code at all', () => {
    expect(isSignInRefused(Object.assign(new Error('x'), { code: 'NETWORK_UNREACHABLE' }))).toBe(false);
    expect(isSignInRefused(Object.assign(new Error('x'), { code: 'CERTIFICATE_UNTRUSTED' }))).toBe(false);
    expect(isSignInRefused(new Error('x'))).toBe(false);
  });

  // A sign-in kept from a server that is not its provider's: terminal, but a
  // host problem. Breaks: App.tsx flags re-authentication for it, and its
  // recovery connect deletes main's saved last-good config on a server-name
  // problem that signing in again cannot fix.
  it('is false for a sign-in refused for the server it was going to (TOKEN_DESTINATION_REFUSED)', () => {
    expect(isSignInRefused(Object.assign(new Error('x'), { code: 'TOKEN_DESTINATION_REFUSED' }))).toBe(false);
  });

  // The words alone are not the signal any more: an uncoded error that SAYS
  // "invalid credentials" (a stale main, a test double) is not a refusal.
  it('does not take the words for the code', () => {
    expect(isSignInRefused(new Error('AUTHENTICATIONFAILED Invalid credentials (Failure)'))).toBe(false);
    expect(isSignInRefused(new Error('invalid_grant'))).toBe(false);
  });

  it('is false for things that are not errors', () => {
    expect(isSignInRefused(undefined)).toBe(false);
    expect(isSignInRefused(null)).toBe(false);
    expect(isSignInRefused('AUTH_REFUSED')).toBe(false);
  });
});

describe('page size selection', () => {
  // A mismatch between the initial load, the Paginator label and prev/next is
  // exactly what makes the "of N" count jump (20 → 50) between renders, so all
  // three must read the size from this ONE helper.
  it('defaults emailsPerPage to 25 with no stored settings', () => {
    expect(getEmailsPerPage()).toBe(25);
  });

  it('honours the user\'s emailsPerPage setting', () => {
    writeSettings({ emailsPerPage: 50 });
    expect(getEmailsPerPage()).toBe(50);
  });

  it('falls back to 25 for a 0/absent/corrupt stored value', () => {
    writeSettings({ emailsPerPage: 0 });
    expect(getEmailsPerPage()).toBe(25);
    writeSettings({});
    expect(getEmailsPerPage()).toBe(25);
    writeSettings('{not json');
    expect(getEmailsPerPage()).toBe(25);
  });

  it('pages the firehose view at a FIXED 100, ignoring emailsPerPage', () => {
    // "All Email" is a deliberate exception — it spans every folder, and a
    // 25-row page over that makes the view unusable.
    writeSettings({ emailsPerPage: 25 });
    expect(getPageSizeForView({ virtualFolder: 'virtual-all' })).toBe(ALL_MAIL_PAGE_SIZE);
  });

  // Breaks: the same inbox type shows 25 rows a page in Inbox and 100 in All
  // Inboxes, so the two views disagree about what is on page 1.
  it('pages All Inboxes like Inbox, by the user\'s setting', () => {
    for (const emailsPerPage of [25, 50]) {
      writeSettings({ emailsPerPage });
      expect(getPageSizeForView({ virtualFolder: 'virtual-unified' })).toBe(emailsPerPage);
      expect(getPageSizeForView({ folder: { path: 'INBOX' } })).toBe(emailsPerPage);
    }
  });

  it('pages the account\'s own standard mailboxes at 50', () => {
    // Sent/Drafts/Trash/Spam/Archive are scanned in bulk, not read one by one.
    // If this regresses they drop back to a 25-row page (and, before the tiers
    // existed, disagreed with the background merge's hardcoded 100 — which is
    // what put "1–100 of 1,718" under a 25-row Sent page).
    writeSettings({ emailsPerPage: 25 });
    expect(getPageSizeForView({ folder: { path: 'Sent', specialUse: '\\Sent' } })).toBe(STANDARD_FOLDER_PAGE_SIZE);
    expect(getPageSizeForView({ folder: { path: 'Drafts' } })).toBe(50);
    expect(getPageSizeForView({ folder: { path: '[Gmail]/Trash' } })).toBe(50);
    expect(getPageSizeForView({ folder: { path: 'Junk Email' } })).toBe(50);
    expect(getPageSizeForView({ folder: { path: 'Archive' } })).toBe(50);
  });

  it('pages Starred and Important at 50, like the account\'s other bulk-scan lists', () => {
    // They gather ONE account's mail across its folders — the same kind of list
    // as Sent or Drafts, so they page the same way. They are NOT the firehose:
    // they don't span accounts, which is what earns All Email its 100. If this
    // regresses they drop back to a 25-row page while Sent shows 50, which is
    // exactly the inconsistency the tiers exist to remove.
    writeSettings({ emailsPerPage: 25 });
    expect(getPageSizeForView({ virtualFolder: 'virtual-starred' })).toBe(STANDARD_FOLDER_PAGE_SIZE);
    expect(getPageSizeForView({ virtualFolder: 'virtual-important' })).toBe(50);
    // ...and "All Email" keeps its 100 even though it now pages by conversation
    // too: the grain and the tier are separate decisions, and folding them into
    // one set would silently cut the firehose page in half.
    expect(getPageSizeForView({ virtualFolder: 'virtual-all' })).toBe(ALL_MAIL_PAGE_SIZE);
  });

  it('pages the section full-page view at 50 whatever folder it sits on', () => {
    // Clicking a section's counter opens its full page; the size is the
    // section's, not the folder's, so INBOX and Sent both page it at 50.
    writeSettings({ emailsPerPage: 25 });
    expect(getPageSizeForView({ section: 'unread' })).toBe(SECTION_FULL_PAGE_SIZE);
    expect(getPageSizeForView({ section: 'unread', folder: { path: 'Sent' } })).toBe(50);
    expect(getPageSizeForView({ section: 'unread', virtualFolder: 'virtual-all' })).toBe(50);
  });

  it('honours the user setting for every other view', () => {
    writeSettings({ emailsPerPage: 50 });
    expect(getPageSizeForView({ folder: { path: 'INBOX' } })).toBe(50);
    expect(getPageSizeForView({ folder: { path: 'Projects/2026' } })).toBe(50);
    expect(getPageSizeForView({})).toBe(50);
    expect(getPageSizeForView()).toBe(50);
    // A category list is the user's reading list wherever it came from — it
    // must NOT inherit the 100 of the firehose view it was opened on top of.
    expect(getPageSizeForView({ virtualFolder: 'virtual-all', aiCategory: 'needs-response' })).toBe(50);
  });

  it('pins the Gmail-style full-page section size at 50 (independent of maxItems)', () => {
    expect(SECTION_FULL_PAGE_SIZE).toBe(50);
  });
});

describe('getPageSizeForState', () => {
  // The store's loaders, the header pager and the footer pager all read the size
  // from here. If any of them re-derives it from raw state instead, the label
  // and the rows disagree — the reported "1–100 of 1,718" on a 25-row page.
  beforeEach(() => writeSettings({ emailsPerPage: 25 }));

  const folders = [
    { id: 'f-inbox', path: 'INBOX' },
    { id: 'f-sent', path: 'Sent', specialUse: '\\Sent' },
  ];

  it('reads the tier of the folder the store is on', () => {
    expect(getPageSizeForState({ selectedFolderId: 'f-sent', folders })).toBe(50);
    expect(getPageSizeForState({ selectedFolderId: 'f-inbox', folders })).toBe(25);
  });

  it('prefers the size the section view was opened with', () => {
    // Captured when the section was opened, so changing emailsPerPage mid-view
    // cannot strand the reader on a half page.
    expect(getPageSizeForState({
      viewingSection: 'unread', viewingSectionPageSize: 50, selectedFolderId: 'f-inbox', folders,
    })).toBe(50);
  });

  it('falls back to the section tier when the stored size is missing', () => {
    expect(getPageSizeForState({ viewingSection: 'unread', viewingSectionPageSize: 0, folders })).toBe(50);
  });

  it('pages the firehose views at 100 and an empty state at the user setting', () => {
    expect(getPageSizeForState({ selectedVirtualFolder: 'virtual-all' })).toBe(100);
    expect(getPageSizeForState({})).toBe(25);
  });

  // Snoozed pages like Starred (50 conversations), and the store reaches it
  // through viewingSnoozed, not a virtual folder — resolved in ONE place so the
  // loader, the pager and a background refresh can't pick different sizes.
  it('pages Snoozed at the standard tier whichever way the view is named', () => {
    expect(getPageSizeForState({ viewingSnoozed: true })).toBe(50);
    expect(getPageSizeForView({ snoozed: true })).toBe(50);
    expect(getPageSizeForView({ virtualFolder: 'virtual-snoozed' })).toBe(50);
  });
});

describe('isThreadPagedView', () => {
  // The unit the page window is measured in. Starred read "1-50 of 52" over 15
  // rows because the fetch counted conversations and everything downstream
  // counted messages; these are the views where that mistake is possible.
  it('is true for the section full-page view and the thread-paged virtual folders', () => {
    expect(isThreadPagedView({ section: 'starred' })).toBe(true);
    expect(isThreadPagedView({ virtualFolder: 'virtual-starred' })).toBe(true);
    expect(isThreadPagedView({ virtualFolder: 'virtual-important' })).toBe(true);
    expect(isThreadPagedView({ virtualFolder: 'virtual-all' })).toBe(true);
    expect(isThreadPagedView({ virtualFolder: 'virtual-unified' })).toBe(true);
    expect(isThreadPagedView({ aiCategory: 'promotions' })).toBe(true);
  });

  // Snoozed is the same kind of source but has no selectedVirtualFolder to
  // recognise it by — the store flags it separately. Without the flag its label
  // counts messages over collapsed rows, the bug this whole set guards.
  it('is true for the Snoozed view, which carries a flag instead of a virtual folder', () => {
    expect(isThreadPagedView({ snoozed: true })).toBe(true);
    expect(isThreadPagedView({ virtualFolder: 'virtual-snoozed' })).toBe(true);
    expect(isThreadPagedView({ snoozed: false })).toBe(false);
  });

  // Breaks: a folder or a label is read a page of conversations at a time while
  // its label counts messages: "1-60 of 90" over 25 rows.
  it('is true for every folder and label', () => {
    expect(isThreadPagedView({ folder: { path: 'INBOX' } })).toBe(true);
    expect(isThreadPagedView({ folder: { path: 'Projects' } })).toBe(true);
    expect(isThreadPagedView({ virtualFolder: 'label:Bills' })).toBe(true);
  });

  it('is false where no list of mail is open', () => {
    expect(isThreadPagedView({})).toBe(false);
    expect(isThreadPagedView()).toBe(false);
  });
});

describe('resolveFolderTotal', () => {
  // The "of N" denominator. It must report WHICH UNIT it is in, because
  // hasMore is computed off a thread offset in one mode and a message length in
  // the other — mixing them shows a next-page arrow that leads nowhere.
  it('uses the read-model thread count and reports threadMode when available', async () => {
    const folderThreadCount = vi.fn().mockResolvedValue({ success: true, data: 42 });
    installElectronAPI({ emails: { folderThreadCount } });
    await expect(resolveFolderTotal({ path: 'INBOX', totalCount: 900 }, { isUnread: true })).resolves.toEqual({
      total: 42,
      threadMode: true,
    });
    expect(folderThreadCount).toHaveBeenCalledWith('INBOX', { isUnread: true });
  });

  it('accepts a thread count of 0 (an empty folder is a real answer, not a miss)', async () => {
    installElectronAPI({ emails: { folderThreadCount: vi.fn().mockResolvedValue({ success: true, data: 0 }) } });
    await expect(resolveFolderTotal({ path: 'INBOX', totalCount: 5 })).resolves.toEqual({ total: 0, threadMode: true });
  });

  it('falls back to the legacy MESSAGE total when the read model is not ready', async () => {
    installElectronAPI({ emails: { folderThreadCount: vi.fn().mockResolvedValue({ success: false }) } });
    await expect(resolveFolderTotal({ totalCount: 120, serverMessageCount: 300 })).resolves.toEqual({
      total: 300, // max(local, server) — the server knows about unsynced mail
      threadMode: false,
    });
  });

  it('falls back when the count returns null data or the IPC throws', async () => {
    installElectronAPI({ emails: { folderThreadCount: vi.fn().mockResolvedValue({ success: true, data: null }) } });
    await expect(resolveFolderTotal({ totalCount: 7 })).resolves.toEqual({ total: 7, threadMode: false });

    installElectronAPI({ emails: { folderThreadCount: vi.fn().mockRejectedValue(new Error('no channel')) } });
    await expect(resolveFolderTotal({ serverMessageCount: 9 })).resolves.toEqual({ total: 9, threadMode: false });
  });

  it('resolves to 0 for an unknown folder rather than NaN/undefined', async () => {
    installElectronAPI({});
    await expect(resolveFolderTotal(undefined)).resolves.toEqual({ total: 0, threadMode: false });
  });
});

// What breaks if this goes red: the number above a list disagrees with the list
// from the user's own delete until the next read, so a full page says "1-25 of
// 24", or Older stays off with more mail behind it.
describe('listRowsPatch', () => {
  const row = (id: string, threadId = id) => ({ id, threadId }) as never;
  const list = [row('a1', 'a'), row('a2', 'a'), row('b1', 'b')];
  const found = [row('a1', 'a'), row('c1', 'c')];
  const state = { emails: list, searchResults: found, emailsTotal: 60, searchTotal: 2 };
  const totals = ({ emailsTotal, searchTotal }: ReturnType<typeof listRowsPatch>) => [emailsTotal, searchTotal];

  it('counts a conversation, not the messages of it that left', () => {
    expect(totals(listRowsPatch(state, { emails: [list[1], list[2]], searchResults: found }))).toEqual([60, 2]);
    expect(totals(listRowsPatch(state, { emails: [list[2]], searchResults: [found[1]] }))).toEqual([59, 1]);
  });

  it('counts the conversations that come back', () => {
    const without = { ...state, emails: [list[2]], searchResults: [], emailsTotal: 59, searchTotal: 0 };
    // 0 results is "not known": the next read says how many there are.
    expect(totals(listRowsPatch(without, { emails: list, searchResults: found }))).toEqual([60, 0]);
  });

  it('leaves a number nobody knows alone, and never goes below nothing', () => {
    expect(totals(listRowsPatch({ emails: list, searchResults: found }, { emails: [], searchResults: [] }))).toEqual([0, 0]);
    expect(totals(listRowsPatch({ ...state, emailsTotal: 1 }, { emails: [], searchResults: found }))).toEqual([0, 2]);
  });
});

describe('fetchAICategoryTotal', () => {
  // The category paginator's "of N" denominator = the category TOTAL, so it must
  // call the count query in 'total' mode — a DIFFERENT number from the chip, which
  // uses the default 'unread' mode. It must also degrade to 0 (never throw) so a
  // flaky count IPC can't break the view. (All Inboxes takes its total from the
  // same read as its rows: category-view-query.test.ts.)
  const base = {
    category: 'promotions',
    selectedFolderId: 'f-inbox' as string | null,
  };

  it('non-unified: reads getCategoryCounts(folderId) and returns THIS category count', async () => {
    const getCategoryCounts = vi.fn().mockResolvedValue({ success: true, data: { promotions: 12, finance: 3 } });
    installElectronAPI({ ai: { getCategoryCounts } });
    await expect(fetchAICategoryTotal(base)).resolves.toBe(12);
    expect(getCategoryCounts).toHaveBeenCalledWith('f-inbox', 'total');
  });

  it('passes undefined (not null) to the folder-scoped count when no folder is selected', async () => {
    const getCategoryCounts = vi.fn().mockResolvedValue({ success: true, data: { promotions: 5 } });
    installElectronAPI({ ai: { getCategoryCounts } });
    await fetchAICategoryTotal({ ...base, selectedFolderId: null });
    expect(getCategoryCounts).toHaveBeenCalledWith(undefined, 'total');
  });

  it('returns 0 when the category is absent from the map (chip would show nothing)', async () => {
    installElectronAPI({ ai: { getCategoryCounts: vi.fn().mockResolvedValue({ success: true, data: { finance: 3 } }) } });
    await expect(fetchAICategoryTotal(base)).resolves.toBe(0);
  });

  it('returns 0 on an unsuccessful response', async () => {
    installElectronAPI({ ai: { getCategoryCounts: vi.fn().mockResolvedValue({ success: false }) } });
    await expect(fetchAICategoryTotal(base)).resolves.toBe(0);
  });

  it('returns 0 when the IPC throws — never rejects into the caller', async () => {
    installElectronAPI({ ai: { getCategoryCounts: vi.fn().mockRejectedValue(new Error('no channel')) } });
    await expect(fetchAICategoryTotal(base)).resolves.toBe(0);
  });
});

describe('fetchVirtualFolderTotal', () => {
  // The "of N" for All Email / Starred / Important / Snoozed. Without it these
  // views paged with a bare "1–100" and the user had no idea how much mail sat
  // behind the list. One COUNT(*) round trip, reused across pages by the caller.
  const counts = { all: 1718, starred: 42, important: 7, snoozed: 3 };

  it.each([
    ['virtual-all', 1718],
    ['virtual-starred', 42],
    ['virtual-important', 7],
    ['virtual-snoozed', 3],
  ])('reads the %s total from the shared count IPC', async (virtualFolder, expected) => {
    const getVirtualFolderCounts = vi.fn().mockResolvedValue({ success: true, data: counts });
    installElectronAPI({ emails: { getVirtualFolderCounts } });
    await expect(fetchVirtualFolderTotal(virtualFolder)).resolves.toBe(expected);
  });

  // A view with no countable source (Outbox, a folder) must not fire the IPC at
  // all — it pages by hasMore, and a bogus total would promise pages it hasn't.
  // Each count is an unindexable tag scan. Showing ONE view's total must not
  // pay for all four.
  it('asks for this view\'s count only', async () => {
    const getVirtualFolderCounts = vi.fn().mockResolvedValue({ success: true, data: counts });
    installElectronAPI({ emails: { getVirtualFolderCounts } });
    await fetchVirtualFolderTotal('virtual-starred');
    expect(getVirtualFolderCounts).toHaveBeenCalledWith(['starred']);
  });

  it('returns 0 without calling the IPC for a view that has no count', async () => {
    const getVirtualFolderCounts = vi.fn();
    installElectronAPI({ emails: { getVirtualFolderCounts } });
    await expect(fetchVirtualFolderTotal('virtual-outbox')).resolves.toBe(0);
    expect(getVirtualFolderCounts).not.toHaveBeenCalled();
  });

  // Degrade to "unknown total", never to a wrong one: the Paginator reads 0 as
  // unknown and falls back to hasMore-gated paging.
  it('returns 0 on a missing count, an unsuccessful response, or a throwing IPC', async () => {
    installElectronAPI({ emails: { getVirtualFolderCounts: vi.fn().mockResolvedValue({ success: true, data: {} }) } });
    await expect(fetchVirtualFolderTotal('virtual-all')).resolves.toBe(0);

    installElectronAPI({ emails: { getVirtualFolderCounts: vi.fn().mockResolvedValue({ success: false }) } });
    await expect(fetchVirtualFolderTotal('virtual-all')).resolves.toBe(0);

    installElectronAPI({ emails: { getVirtualFolderCounts: vi.fn().mockRejectedValue(new Error('no channel')) } });
    await expect(fetchVirtualFolderTotal('virtual-all')).resolves.toBe(0);
  });
});

// ────────────────────────── sync limit settings ────────────────────────────

describe('sync limit settings', () => {
  // The defaults MUST match components/settings/types.ts defaultSettings —
  // otherwise a fresh install syncs at a fraction of the configured limit until
  // the user opens Settings and clicks Save.
  it('defaults to 1000 / 1000 / 500 on a fresh install', () => {
    expect(getMaxEmailsPerFolder()).toBe(1000);
    expect(getBodyDownloadLimit()).toBe(1000);
    expect(getMaxAIProcessingEmails()).toBe(500);
  });

  it('reads the stored values', () => {
    writeSettings({ maxEmailsPerFolder: 5000, bodyDownloadLimit: 200, maxAIProcessingEmails: 50 });
    expect(getMaxEmailsPerFolder()).toBe(5000);
    expect(getBodyDownloadLimit()).toBe(200);
    expect(getMaxAIProcessingEmails()).toBe(50);
  });

  it('falls back to the defaults on 0/absent values and corrupt settings', () => {
    writeSettings({ maxEmailsPerFolder: 0, bodyDownloadLimit: 0, maxAIProcessingEmails: 0 });
    expect(getMaxEmailsPerFolder()).toBe(1000);
    expect(getBodyDownloadLimit()).toBe(1000);
    expect(getMaxAIProcessingEmails()).toBe(500);

    writeSettings('{not json');
    expect(getMaxEmailsPerFolder()).toBe(1000);
    expect(getBodyDownloadLimit()).toBe(1000);
    expect(getMaxAIProcessingEmails()).toBe(500);
  });
});

// ───────────────────────────── secrets ─────────────────────────────────────

describe('stripSecrets / extractSecrets', () => {
  // Passwords and OAuth tokens must never be written to localStorage in
  // plaintext; these two are the seam that keeps them in the vault instead.
  it('removes password, accessToken and refreshToken, keeping everything else', () => {
    const cfg = { host: 'imap.x.com', username: 'a@x.com', password: 'p', accessToken: 'at', refreshToken: 'rt', port: 993 };
    expect(stripSecrets(cfg)).toEqual({ host: 'imap.x.com', username: 'a@x.com', port: 993 });
  });

  it('does not mutate the caller\'s config (the in-memory copy keeps its secrets)', () => {
    const cfg = { host: 'h', password: 'p' };
    stripSecrets(cfg);
    expect(cfg.password).toBe('p');
  });

  it('passes null/undefined straight through', () => {
    expect(stripSecrets(null)).toBeNull();
    expect(stripSecrets(undefined)).toBeUndefined();
  });

  it('extracts only the secret fields, and undefined when there are none', () => {
    expect(extractSecrets({ host: 'h', password: 'p', refreshToken: 'rt' })).toEqual({ password: 'p', refreshToken: 'rt' });
    expect(extractSecrets({ host: 'h' })).toBeUndefined();
    expect(extractSecrets(null)).toBeUndefined();
  });

  it('treats an empty-string secret as absent (no pointless vault write)', () => {
    expect(extractSecrets({ password: '', accessToken: '' })).toBeUndefined();
  });
});

describe('what the account write paths leave in localStorage', () => {
  // The secret-bearing fields an IMAP/SMTP config can carry (IMAPConfig,
  // SMTPConfig, and the refresh token an OAuth sign-in hands the renderer).
  const SECRETS = { password: 'pw-must-not-persist', accessToken: 'at-must-not-persist', refreshToken: 'rt-must-not-persist' };
  const leaked = (text: string) => Object.values(SECRETS).filter((secret) => text.includes(secret));

  // Breaks: a password or OAuth token is written to localStorage (a plaintext
  // file in the profile) or mirrored into the account registry, by any of the
  // writes that run on connect, account add/update/remove, the id migration and
  // the active-account switch. These are the writes CodeQL flags as "clear
  // text storage of stripSecrets(...)": what they store is the config WITHOUT
  // its secrets, which this proves field by field. (The one deliberate
  // exception — rows an older build stored with a password, kept until the
  // vault holds it — is covered by the migrateCredentialsToVault tests.)
  it('stores the non-secret config of every account and none of its secrets', async () => {
    const written: string[] = [];
    const setItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (key: string, value: string) => { written.push(`${key}=${value}`); setItem(key, value); };
    const mirrored: unknown[] = [];
    const rekey = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ accounts: {
      rekey,
      save: (rows: unknown) => void mirrored.push(rows),
      setActivePointer: (id: unknown) => void mirrored.push(id),
    } });
    const imap = { host: 'imap.x.com', port: 993, secure: true, username: 'a@x.com', authMethod: 'oauth2', oauthProvider: 'gmail', ...SECRETS };
    const smtp = { host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', from: 'a@x.com', ...SECRETS } as SMTPConfig;
    const legacy = account({ id: 'acct-a-x-com', imapConfig: imap, smtpConfig: smtp, smtpConfigured: true });
    const other = account({ id: 'acct-b-x-com--imap-x-com', email: 'b@x.com', imapConfig: { ...imap, username: 'b@x.com' }, smtpConfig: smtp });

    saveCredentials(imap);
    saveSmtpCredentials(smtp);
    const accounts = upsertAccount(upsertAccount([], legacy), other);
    saveActiveAccountId(legacy.id);
    await canonicalizeAccountIds();
    // A remaining account with no stored row yet is written as saveAccounts would.
    localStorage.removeItem('sarvinbox-accounts');
    removeAccount(accounts, other.id);

    expect(written.length).toBeGreaterThan(5);
    expect(written.flatMap(leaked)).toEqual([]);
    expect(leaked(JSON.stringify(mirrored))).toEqual([]);
    // Stripping removes only the secrets: the rest of the config survives.
    expect(loadSavedCredentials()).toMatchObject({ host: 'imap.x.com', port: 993, username: 'a@x.com', oauthProvider: 'gmail' });
    expect(loadSavedSmtpCredentials()).toMatchObject({ host: 'smtp.x.com', port: 465, username: 'a@x.com' });
    expect(loadAccounts()).toEqual([expect.objectContaining({ id: legacy.id, imapConfig: expect.objectContaining({ host: 'imap.x.com', username: 'a@x.com' }) })]);
    // The active pointer is the account id, which names an address and a host only.
    expect(loadActiveAccountId()).toBe(accountIdFor('a@x.com', 'imap.x.com'));
  });
});

// Every vault entry now also records the transport relaxation chosen with the
// secret. Changed deliberately (transport binding): the expected entries that
// spread this used to be the bare secret and host. Changed deliberately again
// (certificate pinning, CASA 4.1.2): `allowInsecureTLS: false` is gone — the
// "allow self-signed" switch is retired and never written.
const STRICT = { allowPlaintext: false };

describe('vaultEntryFor', () => {
  // Main only injects a saved secret for the host it was saved for. Breaks if
  // the host is dropped: every secret saved from now on is unbound and gets
  // bound to whatever host is asked for first.
  it('carries the config\'s host alongside its secrets', () => {
    expect(vaultEntryFor({ host: 'imap.x.com', username: 'u', password: 'p' })).toEqual({ password: 'p', host: 'imap.x.com', ...STRICT });
  });

  // Main sends a saved password no more loosely than it was saved for. Breaks
  // if dropped: an unencrypted account's password is saved strict and the
  // account stops connecting the next time it reconnects. Changed deliberately
  // (certificate pinning): the retired self-signed switch is no longer carried
  // — certificates are approved in main, never chosen by the window.
  it('carries the no-encryption choice made with the secret, and never the retired self-signed switch', () => {
    expect(vaultEntryFor({ host: 'imap.x.com', password: 'p', allowInsecureTLS: true, security: 'none' }))
      .toEqual({ password: 'p', host: 'imap.x.com', allowPlaintext: true });
    // A legacy secure:false account is a required STARTTLS, not plaintext.
    expect(vaultEntryFor({ host: 'imap.x.com', password: 'p', secure: false })).toEqual({ password: 'p', host: 'imap.x.com', ...STRICT });
  });

  // Breaks: a host-only write could re-point an existing password elsewhere.
  it('writes nothing — not even a host — when the config carries no secret', () => {
    expect(vaultEntryFor({ host: 'imap.x.com', username: 'u' })).toBeUndefined();
    expect(vaultEntryFor(null)).toBeUndefined();
  });

  it('omits an empty host rather than binding to ""', () => {
    expect(vaultEntryFor({ host: '', password: 'p' })).toEqual({ password: 'p', ...STRICT });
  });
});

describe('vaultHasPassword', () => {
  // The renderer may only ASK whether a password is saved — it never receives
  // one. Legacy accounts may have it under the host-less or the host-suffixed
  // id, so every candidate is asked; otherwise "Set up sending" appears for an
  // account whose password IS stored.
  it('is false when the vault bridge is unavailable', async () => {
    installElectronAPI({});
    await expect(vaultHasPassword(['acct-a'], 'smtp')).resolves.toBe(false);
  });

  it('is true when any candidate id holds a password of that kind', async () => {
    const hasPassword = vi.fn()
      .mockResolvedValueOnce({ success: true, data: false })
      .mockResolvedValueOnce({ success: true, data: true });
    installElectronAPI({ secureCreds: { hasPassword } });
    await expect(vaultHasPassword(['acct-a', 'acct-a--imap-x-com'], 'smtp')).resolves.toBe(true);
    expect(hasPassword).toHaveBeenNthCalledWith(2, 'acct-a--imap-x-com', 'smtp');
  });

  it('skips nullish ids and never asks about the same id twice', async () => {
    const hasPassword = vi.fn().mockResolvedValue({ success: false });
    installElectronAPI({ secureCreds: { hasPassword } });
    await vaultHasPassword([null, undefined, 'acct-a', 'acct-a', ''], 'imap');
    expect(hasPassword).toHaveBeenCalledTimes(1);
    expect(hasPassword).toHaveBeenCalledWith('acct-a', 'imap');
  });

  it('moves on to the next candidate when one lookup throws', async () => {
    const hasPassword = vi.fn().mockRejectedValueOnce(new Error('locked')).mockResolvedValueOnce({ success: true, data: true });
    installElectronAPI({ secureCreds: { hasPassword } });
    await expect(vaultHasPassword(['bad', 'good'], 'smtp')).resolves.toBe(true);
  });
});

describe('migrateCredentialsToVault', () => {
  it('does nothing when the vault bridge is unavailable', async () => {
    installElectronAPI({});
    await expect(migrateCredentialsToVault([account()])).resolves.toBeUndefined();
  });

  it('vaults each account\'s secrets, then strips plaintext from localStorage', async () => {
    const set = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ secureCreds: { set } });
    const withSecret = account({
      imapConfig: { host: 'imap.x.com', username: 'a@x.com', password: 'imap-pw' },
      smtpConfig: { host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', password: 'smtp-pw' },
    });

    await migrateCredentialsToVault([withSecret]);

    // Each secret is vaulted WITH the host it belongs to (main injects it only there).
    expect(set).toHaveBeenCalledWith(withSecret.id, {
      imap: { password: 'imap-pw', host: 'imap.x.com', ...STRICT },
      smtp: { password: 'smtp-pw', host: 'smtp.x.com', ...STRICT },
    });
    // localStorage now holds the STRIPPED snapshot.
    const stored = JSON.parse(localStorage.getItem('sarvinbox-accounts')!);
    expect(stored[0].imapConfig.password).toBeUndefined();
    expect(stored[0].smtpConfig.password).toBeUndefined();
  });

  it('skips accounts with nothing to vault', async () => {
    const set = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ secureCreds: { set } });
    await migrateCredentialsToVault([account()]);
    expect(set).not.toHaveBeenCalled();
  });

  it('files a legacy single-account secret under the MATCHING registry id', async () => {
    // The matching account's id may predate host-keying; storing under the
    // derived id instead would hide the secret from rehydration.
    const set = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ secureCreds: { set } });
    localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.x.com', username: 'a@x.com', password: 'legacy-pw' }));
    const legacyIdAccount = account({ id: 'acct-a-x-com' }); // host-less legacy id

    await migrateCredentialsToVault([legacyIdAccount]);

    expect(set).toHaveBeenCalledWith('acct-a-x-com', { imap: { password: 'legacy-pw', host: 'imap.x.com', ...STRICT }, smtp: undefined });
  });

  it('derives the id when no registry account matches the legacy credentials', async () => {
    const set = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ secureCreds: { set } });
    localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.other.com', username: 'z@y.com', password: 'pw' }));

    await migrateCredentialsToVault([]);

    expect(set).toHaveBeenCalledWith(accountIdFor('z@y.com', 'imap.other.com'), { imap: { password: 'pw', host: 'imap.other.com', ...STRICT }, smtp: undefined });
  });

  it('LEAVES plaintext in place when any vault write failed (never strip on a half-migration)', async () => {
    // A disk failure must never leave localStorage stripped AND the vault empty —
    // that is unrecoverable credential loss.
    installElectronAPI({ secureCreds: { set: vi.fn().mockResolvedValue({ success: false }) } });
    localStorage.setItem('sarvinbox-accounts', JSON.stringify([{ id: 'x', imapConfig: { password: 'still-here' } }]));
    await migrateCredentialsToVault([account({ imapConfig: { host: 'h', username: 'u', password: 'pw' } })]);
    expect(localStorage.getItem('sarvinbox-accounts')).toContain('still-here');
  });

  it('never rejects, even when the whole migration blows up', async () => {
    // It runs unattended at startup; an unhandled rejection here would surface
    // as a broken launch rather than a retried migration next time.
    installElectronAPI({ secureCreds: { set: vi.fn() } });
    await expect(migrateCredentialsToVault(null as unknown as StoredAccount[])).resolves.toBeUndefined();
  });

  // CASA 3.1.4: main vaults a secret only for a configured account. Breaks: a
  // gone account's plaintext stays in localStorage and the migration retries
  // (and is refused) at every launch; or a refusal that is not settled (an
  // unreadable registry) discards the only copy of a live account's password.
  describe('an account main does not have configured', () => {
    const notConfigured = { success: false, error: 'The password could not be saved for this account.', code: 'ACCOUNT_UNAVAILABLE' };

    it('discards a legacy secret once main refused every id it may be registered as', async () => {
      const set = vi.fn().mockResolvedValue(notConfigured);
      installElectronAPI({ secureCreds: { set } });
      localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.gone.com', username: 'g@gone.com', password: 'gone-pw' }));
      localStorage.setItem('sarvinbox-smtp-credentials', JSON.stringify({ host: 'smtp.gone.com', username: 'g@gone.com', password: 'gone-smtp' }));

      await migrateCredentialsToVault([]);

      expect(set.mock.calls.map(([id]) => id)).toEqual([accountIdFor('g@gone.com', 'imap.gone.com'), accountIdFor('g@gone.com')]);
      expect(localStorage.getItem('sarvinbox-credentials')).not.toContain('gone-pw');
      expect(localStorage.getItem('sarvinbox-smtp-credentials')).not.toContain('gone-smtp');
    });

    it('files a secret under the next id main has configured (a legacy id mapped to its current one)', async () => {
      const set = vi.fn().mockResolvedValueOnce(notConfigured).mockResolvedValueOnce({ success: true });
      installElectronAPI({ secureCreds: { set } });
      const legacyRow = account({ id: 'acct-a-x-com', imapConfig: { host: 'imap.x.com', username: 'a@x.com', password: 'row-pw' } });

      await migrateCredentialsToVault([legacyRow]);

      expect(set.mock.calls.map(([id]) => id)).toEqual(['acct-a-x-com', accountIdFor('a@x.com', 'imap.x.com')]);
      expect(localStorage.getItem('sarvinbox-accounts')).not.toContain('row-pw');
    });

    // R4 review, finding 1. Breaks: a legacy password whose login is not the
    // address (`jdoe` for jdoe@corp.example) is offered only under ids main
    // does not list, every one is refused as "not configured", and the only
    // copy of a live account's password is discarded at startup.
    it.each([
      ['an address-and-server id', accountIdFor('jdoe@corp.example', 'imap.corp.example')],
      ['a host-less legacy id', accountIdFor('jdoe@corp.example')],
    ])('files a legacy secret whose login is not the address under its owner\'s %s', async (_kind, ownerId) => {
      const set = vi.fn(async (id: string) => (id === ownerId ? { success: true } : notConfigured));
      installElectronAPI({ secureCreds: { set } });
      localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.corp.example', username: 'jdoe', password: 'only-copy' }));
      const owner = account({ id: ownerId, email: 'jdoe@corp.example', imapConfig: { host: 'imap.corp.example', username: 'jdoe' } });

      await migrateCredentialsToVault([owner]);

      // The owner's own id is offered first, and accepted.
      expect(set).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledWith(ownerId, { imap: { password: 'only-copy', host: 'imap.corp.example', ...STRICT }, smtp: undefined });
      // Stripped only because the vault now holds it.
      expect(localStorage.getItem('sarvinbox-credentials')).not.toContain('only-copy');
    });

    // The same lookup must not hand the legacy entry to an account on another
    // server. Breaks: one account's password is filed under another's id.
    it('does not file a legacy secret under an account with the same login on another server', async () => {
      const set = vi.fn().mockResolvedValue(notConfigured);
      installElectronAPI({ secureCreds: { set } });
      localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.corp.example', username: 'jdoe', password: 'pw' }));
      const elsewhere = account({ id: 'acct-other', email: 'jdoe@other.example', imapConfig: { host: 'imap.other.example', username: 'jdoe' } });

      await migrateCredentialsToVault([elsewhere]);

      expect(set.mock.calls.map(([id]) => id)).not.toContain('acct-other');
    });

    it('keeps ALL plaintext when a refusal is not settled (the registry could not be read)', async () => {
      // An unreadable registry answers with no code: the account may well exist.
      const set = vi.fn().mockResolvedValueOnce(notConfigured).mockResolvedValueOnce({ success: false, error: 'The password could not be saved.' });
      installElectronAPI({ secureCreds: { set } });
      localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.x.com', username: 'a@x.com', password: 'keep-pw' }));

      await migrateCredentialsToVault([]);

      expect(localStorage.getItem('sarvinbox-credentials')).toContain('keep-pw');
    });

    it('keeps a gone account\'s plaintext too while another account\'s write failed', async () => {
      const set = vi.fn(async (id: string) => (id.startsWith('acct-gone') ? notConfigured : { success: false }));
      installElectronAPI({ secureCreds: { set } });
      const rows = [
        account({ id: 'acct-gone', imapConfig: { host: 'imap.gone.com', username: 'gone@x.com', password: 'gone-pw' } }),
        account({ id: 'acct-live', imapConfig: { host: 'imap.live.com', username: 'live@x.com', password: 'live-pw' } }),
      ];
      localStorage.setItem('sarvinbox-accounts', JSON.stringify(rows));

      await migrateCredentialsToVault(rows);

      expect(localStorage.getItem('sarvinbox-accounts')).toContain('live-pw');
      expect(localStorage.getItem('sarvinbox-accounts')).toContain('gone-pw');
    });
  });

  it('treats a THROWING vault write the same as a failure', async () => {
    installElectronAPI({ secureCreds: { set: vi.fn().mockRejectedValue(new Error('keychain locked')) } });
    localStorage.setItem('sarvinbox-accounts', JSON.stringify([{ id: 'x', imapConfig: { password: 'still-here' } }]));
    await migrateCredentialsToVault([account({ imapConfig: { host: 'h', username: 'u', password: 'pw' } })]);
    expect(localStorage.getItem('sarvinbox-accounts')).toContain('still-here');
  });
});

// R4 review, finding 2. A vault write main answers `{ success: false }` must
// read as refused, never as saved, and a plaintext copy an older build left on
// disk must survive until a write of it is accepted. Breaks: the caller strips
// the only copy after a refusal, so the password is saved nowhere and the next
// launch asks for it with nothing said.
describe('saveSecretToVault', () => {
  const imapConfig = { host: 'imap.x.com', username: 'a@x.com', password: 'typed-pw' };

  it('sends the secret with its host and answers saved', async () => {
    const set = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ secureCreds: { set } });
    await expect(saveSecretToVault('acct-1', 'imap', imapConfig)).resolves.toEqual({ status: 'saved' });
    expect(set).toHaveBeenCalledExactlyOnceWith('acct-1', { imap: { password: 'typed-pw', host: 'imap.x.com', ...STRICT } });
  });

  it.each([
    ['not configured (settled)', { success: false, error: 'The password could not be saved for this account.', code: 'ACCOUNT_UNAVAILABLE' }],
    ['an unreadable registry (no code)', { success: false, error: 'The password could not be saved.' }],
    ['no answer at all', undefined],
  ])('reads %s as refused, carrying main\'s answer', async (_case, answer) => {
    installElectronAPI({ secureCreds: { set: vi.fn().mockResolvedValue(answer) } });
    await expect(saveSecretToVault('acct-1', 'smtp', imapConfig)).resolves.toEqual({
      status: 'refused', error: (answer as { error?: string } | undefined)?.error, code: (answer as { code?: string } | undefined)?.code,
    });
  });

  it('reads a throwing call as refused', async () => {
    installElectronAPI({ secureCreds: { set: vi.fn().mockRejectedValue(new Error('IPC down')) } });
    await expect(saveSecretToVault('acct-1', 'imap', imapConfig)).resolves.toEqual({ status: 'refused' });
  });

  it('sends nothing for a config without a secret (a saved, stripped account)', async () => {
    const set = vi.fn();
    installElectronAPI({ secureCreds: { set } });
    await expect(saveSecretToVault('acct-1', 'imap', { host: 'imap.x.com', username: 'a@x.com' })).resolves.toEqual({ status: 'nothing' });
    expect(set).not.toHaveBeenCalled();
  });

  describe('a plaintext copy whose vault write was refused', () => {
    const row = account({ imapConfig: { host: 'imap.x.com', username: 'a@x.com', password: 'old-build-pw' } });

    it('stays on disk through later account-list writes, and goes once the vault takes it', async () => {
      const set = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });
      installElectronAPI({ secureCreds: { set } });
      localStorage.setItem('sarvinbox-accounts', JSON.stringify([row]));
      await migrateCredentialsToVault([row]);
      // A connect, a colour change … rewrites the list (stripped in memory).
      saveAccounts([{ ...row, color: '#000000', imapConfig: { host: 'imap.x.com', username: 'a@x.com' } }]);
      const kept = JSON.parse(localStorage.getItem('sarvinbox-accounts')!);
      expect(kept[0].imapConfig.password).toBe('old-build-pw');
      expect(kept[0].color).toBe('#000000');

      // Re-run: the next save of this account is accepted, so the copy may go.
      await expect(saveSecretToVault(row.id, 'imap', { host: 'imap.x.com', username: 'a@x.com', password: 'typed-pw' })).resolves.toEqual({ status: 'saved' });
      saveAccounts([row]);
      expect(localStorage.getItem('sarvinbox-accounts')).not.toContain('old-build-pw');
    });

    // The plaintext copy is kept only from DISK: a password typed now is never written.
    it('never writes a password typed this session, even while its save is refused', async () => {
      installElectronAPI({ secureCreds: { set: vi.fn().mockResolvedValue({ success: false }) } });
      const fresh = account({ id: 'acct-new', imapConfig: { host: 'imap.x.com', username: 'a@x.com' } });
      localStorage.setItem('sarvinbox-accounts', JSON.stringify([fresh]));
      await saveSecretToVault('acct-new', 'imap', { host: 'imap.x.com', username: 'a@x.com', password: 'typed-pw' });
      saveAccounts([{ ...fresh, imapConfig: { host: 'imap.x.com', username: 'a@x.com', password: 'typed-pw' } }]);
      expect(localStorage.getItem('sarvinbox-accounts')).not.toContain('typed-pw');
    });

    // Multi-account: only the refused account's copy is kept.
    it('keeps only the refused account\'s copy, and never sends it to main\'s registry', async () => {
      const other = account({ id: 'acct-other', imapConfig: { host: 'imap.y.com', username: 'b@y.com', password: 'other-pw' } });
      const set = vi.fn(async (id: string) => (id === row.id ? { success: false } : { success: true }));
      const save = vi.fn().mockResolvedValue({ success: true });
      installElectronAPI({ secureCreds: { set }, accounts: { save } });
      localStorage.setItem('sarvinbox-accounts', JSON.stringify([row, other]));
      await migrateCredentialsToVault([row, other]);
      saveAccounts([row, other]);
      const stored = localStorage.getItem('sarvinbox-accounts')!;
      expect(stored).toContain('old-build-pw');
      expect(stored).not.toContain('other-pw');
      expect(JSON.stringify(save.mock.calls)).not.toMatch(/old-build-pw|other-pw/);
    });

    it('keeps the legacy single-account key until the vault takes that same login', async () => {
      installElectronAPI({ secureCreds: { set: vi.fn().mockResolvedValue({ success: false }) } });
      localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.x.com', username: 'a@x.com', password: 'legacy-pw' }));
      await migrateCredentialsToVault([]);

      // Another login, or this one unsaved: the legacy entry stays as it was.
      saveCredentials({ host: 'imap.y.com', username: 'b@y.com' });
      saveCredentials({ host: 'imap.x.com', username: 'a@x.com', password: 'typed-pw' });
      expect(localStorage.getItem('sarvinbox-credentials')).toContain('legacy-pw');
      expect(localStorage.getItem('sarvinbox-credentials')).not.toContain('typed-pw');

      // Saved under the account: the legacy copy is released and stripped.
      saveCredentials({ host: 'IMAP.x.com', username: 'A@x.com', password: 'typed-pw' }, { vaulted: true });
      expect(localStorage.getItem('sarvinbox-credentials')).not.toMatch(/legacy-pw|typed-pw/);
      saveCredentials({ host: 'imap.y.com', username: 'b@y.com' });
      expect(loadSavedCredentials()).toEqual({ host: 'imap.y.com', username: 'b@y.com' });
    });

    it('keeps the legacy sending key the same way', async () => {
      // A throw (a locked keychain) is refused like an answer; the legacy SMTP
      // secret is vaulted together with the legacy IMAP one.
      installElectronAPI({ secureCreds: { set: vi.fn().mockRejectedValue(new Error('keychain locked')) } });
      localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.x.com', username: 'a@x.com', password: 'legacy-pw' }));
      localStorage.setItem('sarvinbox-smtp-credentials', JSON.stringify({ host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', password: 'legacy-smtp' }));
      await migrateCredentialsToVault([]);
      saveSmtpCredentials({ host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', password: 'typed' });
      expect(localStorage.getItem('sarvinbox-smtp-credentials')).toContain('legacy-smtp');
      saveSmtpCredentials({ host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', password: 'typed' }, { vaulted: true });
      expect(localStorage.getItem('sarvinbox-smtp-credentials')).not.toMatch(/legacy-smtp|typed/);
    });

    // R4 follow-up (4d): the clear an add, a switch, a disconnect or a rolled-
    // back add runs follows the same rule. Breaks: switching to an account with
    // no sending set up (or adding one) deletes the only copy of an older
    // build's password whose vault write was refused this session.
    describe('the legacy keys are not cleared from under it', () => {
      const legacyImap = { host: 'imap.x.com', username: 'a@x.com', password: 'legacy-pw' };
      const legacySmtp = { host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', password: 'legacy-smtp' };
      const refuse = async (answer: Promise<unknown> = Promise.resolve({ success: false })) => {
        installElectronAPI({ secureCreds: { set: vi.fn(() => answer) } });
        localStorage.setItem('sarvinbox-credentials', JSON.stringify(legacyImap));
        localStorage.setItem('sarvinbox-smtp-credentials', JSON.stringify(legacySmtp));
        await migrateCredentialsToVault([]);
      };

      // Permanent refusal (no code) and transient (a throw: keychain locked).
      it.each([
        ['an uncoded refusal', () => Promise.resolve({ success: false })],
        ['a throwing write', () => Promise.reject(new Error('keychain locked'))],
      ])('keeps both keys after %s', async (_case, answer) => {
        await refuse(answer());
        clearCredentials();
        clearSmtpCredentials();
        expect(localStorage.getItem('sarvinbox-credentials')).toContain('legacy-pw');
        expect(localStorage.getItem('sarvinbox-smtp-credentials')).toContain('legacy-smtp');
      });

      // Deleting THAT login (its account, its sending) still removes it, and
      // only it: another login named is not this one.
      it('removes a key only when its own login is the one being deleted', async () => {
        await refuse();
        clearSmtpCredentials({ forget: { host: 'smtp.y.com', username: 'b@y.com' } });
        expect(localStorage.getItem('sarvinbox-smtp-credentials')).toContain('legacy-smtp');
        clearSmtpCredentials({ forget: { host: 'SMTP.x.com', username: 'A@x.com' } });
        expect(localStorage.getItem('sarvinbox-smtp-credentials')).toBeNull();
        clearCredentials({ forget: 'any' });
        expect(localStorage.getItem('sarvinbox-credentials')).toBeNull();
      });

      // Idempotent re-run: once deleted on purpose, nothing is held for it, so
      // a later login written there and cleared is cleared normally.
      it('holds nothing more once the copy was deleted on purpose', async () => {
        await refuse();
        clearCredentials({ forget: 'any' });
        saveCredentials({ host: 'imap.y.com', username: 'b@y.com', password: 'typed-pw' });
        clearCredentials();
        expect(localStorage.getItem('sarvinbox-credentials')).toBeNull();
      });

      // Account removal is a deletion: with no account left, both go.
      it('goes with the last account removed', async () => {
        await refuse();
        forgetLegacySecretsFor(account({ imapConfig: { host: 'imap.x.com', username: 'a@x.com' } }), []);
        expect(localStorage.getItem('sarvinbox-credentials')).toBeNull();
        expect(localStorage.getItem('sarvinbox-smtp-credentials')).toBeNull();
      });

      // Nothing refused: the clear is the plain clear it always was.
      it('clears as before when no vault write was refused', async () => {
        await refuse(Promise.resolve({ success: true }));
        localStorage.setItem('sarvinbox-credentials', JSON.stringify(legacyImap));
        clearCredentials();
        expect(localStorage.getItem('sarvinbox-credentials')).toBeNull();
      });
    });
  });
});

// ─────────────────────── legacy credential storage ─────────────────────────

describe('legacy credential localStorage helpers', () => {
  it('round-trips IMAP credentials with the secrets stripped on write', () => {
    saveCredentials({ host: 'imap.x.com', username: 'a@x.com', password: 'secret' });
    expect(localStorage.getItem('sarvinbox-credentials')).not.toContain('secret');
    expect(loadSavedCredentials()).toEqual({ host: 'imap.x.com', username: 'a@x.com' });
  });

  it('returns null when there are no stored / parseable credentials', () => {
    expect(loadSavedCredentials()).toBeNull();
    localStorage.setItem('sarvinbox-credentials', '{not json');
    expect(loadSavedCredentials()).toBeNull();
  });

  it('clears IMAP credentials', () => {
    saveCredentials({ host: 'h', username: 'u' });
    clearCredentials();
    expect(loadSavedCredentials()).toBeNull();
  });

  it('round-trips + clears SMTP credentials, also stripping secrets', () => {
    saveSmtpCredentials({ host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', password: 'secret' });
    expect(localStorage.getItem('sarvinbox-smtp-credentials')).not.toContain('secret');
    expect(loadSavedSmtpCredentials()).toMatchObject({ host: 'smtp.x.com', port: 465 });
    clearSmtpCredentials();
    expect(loadSavedSmtpCredentials()).toBeNull();
  });

  it('returns null for corrupt SMTP credentials', () => {
    localStorage.setItem('sarvinbox-smtp-credentials', '{not json');
    expect(loadSavedSmtpCredentials()).toBeNull();
  });

  it('survives a localStorage that throws on every operation', () => {
    // A stripped/locked renderer (or a quota error) must never take the app down
    // on a credential read/write — every one of these is try/catch-wrapped.
    (globalThis as any).localStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    expect(loadSavedCredentials()).toBeNull();
    expect(loadSavedSmtpCredentials()).toBeNull();
    expect(loadSmtpConfigured()).toBe(false);
    expect(loadAccounts()).toEqual([]);
    expect(loadActiveAccountId()).toBeNull();
    expect(() => saveCredentials({ host: 'h' })).not.toThrow();
    expect(() => saveSmtpCredentials({ host: 'h', port: 1, secure: true, username: 'u', password: '' })).not.toThrow();
    expect(() => saveSmtpConfigured(true)).not.toThrow();
    expect(() => saveSmtpConfigured(false)).not.toThrow();
    expect(() => clearCredentials()).not.toThrow();
    expect(() => clearSmtpCredentials()).not.toThrow();
    expect(() => saveAccounts([account()])).not.toThrow();
    expect(() => saveActiveAccountId('a')).not.toThrow();
    expect(() => saveActiveAccountId(null)).not.toThrow();
    expect(loadQuotaCache()).toEqual({});
    expect(() => saveQuotaCache({ a: { used: 1, limit: 2 } })).not.toThrow();
  });

  // The quota cache is what keeps the sidebar's storage row populated across an
  // account switch and a cold start. Garbage in it renders as "NaN of NaN", so
  // the read filters rather than trusts.
  it('round-trips the quota cache and drops corrupt entries', () => {
    saveQuotaCache({ gmail: { used: 5, limit: 10 }, sarv: null });
    expect(loadQuotaCache()).toEqual({ gmail: { used: 5, limit: 10 }, sarv: null });

    // null survives on purpose: it means "asked, no quota advertised", which is
    // what stops the placeholder row from reappearing on every refresh.
    localStorage.setItem('sarvinbox-quota-cache', JSON.stringify({
      good: { used: 1, limit: 2 },
      answeredEmpty: null,
      nanUsed: { used: 'x', limit: 2 },
      missingLimit: { used: 1 },
      notAnObject: 7,
    }));
    expect(loadQuotaCache()).toEqual({ good: { used: 1, limit: 2 }, answeredEmpty: null });
  });

  it('returns an empty cache for unparseable or non-object stored values', () => {
    localStorage.setItem('sarvinbox-quota-cache', '{not json');
    expect(loadQuotaCache()).toEqual({});
    localStorage.setItem('sarvinbox-quota-cache', '"a string"');
    expect(loadQuotaCache()).toEqual({});
    localStorage.removeItem('sarvinbox-quota-cache');
    expect(loadQuotaCache()).toEqual({});
  });

  it('round-trips the smtpConfigured flag, removing the key on false', () => {
    expect(loadSmtpConfigured()).toBe(false);
    saveSmtpConfigured(true);
    expect(loadSmtpConfigured()).toBe(true);
    saveSmtpConfigured(false);
    expect(localStorage.getItem('sarvinbox-smtp-configured')).toBeNull();
    expect(loadSmtpConfigured()).toBe(false);
  });
});

// CASA 6.6.1. migrateCredentialsToVault LEAVES plaintext in localStorage when a
// vault write fails, so removal must take the removed account's copy — and
// only its: a remaining account's entry may be its only copy of its password.
describe('forgetLegacySecretsFor', () => {
  const LEGACY_IMAP = 'sarvinbox-credentials';
  const LEGACY_SMTP = 'sarvinbox-smtp-credentials';
  const a = account();
  const b = account({ id: 'acct-b-y-com--imap-y-com', email: 'b@y.com', imapConfig: { host: 'imap.y.com', username: 'b@y.com' } });
  const seedLegacy = (imap: Record<string, unknown> | null, smtp: Record<string, unknown> | null) => {
    if (imap) localStorage.setItem(LEGACY_IMAP, JSON.stringify(imap));
    if (smtp) localStorage.setItem(LEGACY_SMTP, JSON.stringify(smtp));
  };

  // Breaks: a removed account's plaintext IMAP/SMTP passwords stay on disk.
  it('removes the legacy pair when it is the removed account\'s', () => {
    seedLegacy({ host: 'imap.x.com', username: 'a@x.com', password: 'a-imap-pw' },
      { host: 'smtp.x.com', username: 'a@x.com', password: 'a-smtp-pw' });
    forgetLegacySecretsFor(a, [b]);
    expect(localStorage.getItem(LEGACY_IMAP)).toBeNull();
    expect(localStorage.getItem(LEGACY_SMTP)).toBeNull();
  });

  // Breaks (credential loss): removing B wipes A's legacy entry, which after a
  // failed vault migration is A's ONLY copy of its password.
  it('never touches a remaining account\'s legacy entries', () => {
    seedLegacy({ host: 'imap.x.com', username: 'a@x.com', password: 'a-imap-pw' },
      { host: 'smtp.x.com', username: 'a@x.com', password: 'a-smtp-pw' });
    forgetLegacySecretsFor(b, [a]);
    expect(localStorage.getItem(LEGACY_IMAP)).toContain('a-imap-pw');
    expect(localStorage.getItem(LEGACY_SMTP)).toContain('a-smtp-pw');
  });

  // Same rule when the entry fits BOTH: a stale duplicate under the old
  // host-less id is removed while the canonical row for the same login stays.
  it('keeps an entry that also belongs to a remaining account', () => {
    seedLegacy({ host: 'imap.x.com', username: 'a@x.com', password: 'a-imap-pw' }, null);
    forgetLegacySecretsFor(account({ id: 'acct-a-x-com' }), [a]);
    expect(localStorage.getItem(LEGACY_IMAP)).toContain('a-imap-pw');
  });

  // Older builds minted host-less ids; logins compare case-insensitively.
  it('matches the host-less legacy id and a differently-cased login', () => {
    seedLegacy({ host: 'imap.x.com', username: 'a@x.com', password: 'pw' }, null);
    forgetLegacySecretsFor(account({ id: 'acct-a-x-com', imapConfig: null as never }), [b]);
    expect(localStorage.getItem(LEGACY_IMAP)).toBeNull();

    seedLegacy({ host: 'IMAP.X.COM', username: 'A@X.com', password: 'pw' }, null);
    forgetLegacySecretsFor(account({ id: 'renamed-id' }), [b]);
    expect(localStorage.getItem(LEGACY_IMAP)).toBeNull();
  });

  // The SMTP entry also goes on its own login when the IMAP entry is someone
  // else's (or gone), but not when a remaining account sends with that login.
  it('matches the SMTP entry by its own login, and keeps one a remaining account shares', () => {
    const withSmtp = account({ smtpConfig: { host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', password: '' } });
    seedLegacy(null, { host: 'smtp.x.com', username: 'a@x.com', password: 'pw' });
    forgetLegacySecretsFor(withSmtp, [b]);
    expect(localStorage.getItem(LEGACY_SMTP)).toBeNull();

    seedLegacy({ host: 'imap.x.com', username: 'a@x.com', password: 'pw' }, { host: 'smtp.x.com', username: 'a@x.com', password: 'pw' });
    forgetLegacySecretsFor(withSmtp, [account({ ...b, smtpConfig: withSmtp.smtpConfig })]);
    expect(localStorage.getItem(LEGACY_IMAP)).toBeNull();
    expect(localStorage.getItem(LEGACY_SMTP)).toContain('pw');
  });

  // Breaks: removing the last account leaves the legacy keys, and the next
  // launch's migrateAccounts resurrects them as "Account 1" — whoever's they are.
  it('clears both keys when no account remains, whatever they look like', () => {
    seedLegacy({ host: 'imap.other.com', username: 'z@other.com', password: 'pw' },
      { host: 'smtp.other.com', username: 'z@other.com', password: 'pw' });
    forgetLegacySecretsFor(a, []);
    expect(localStorage.getItem(LEGACY_IMAP)).toBeNull();
    expect(localStorage.getItem(LEGACY_SMTP)).toBeNull();
    // Also with no record of what was removed (an idempotent re-run).
    seedLegacy({ host: 'h', username: 'u', password: 'pw' }, null);
    forgetLegacySecretsFor(undefined, []);
    expect(localStorage.getItem(LEGACY_IMAP)).toBeNull();
  });

  it('is a no-op with nothing stored, an unknown removed account, or a broken localStorage', () => {
    expect(() => forgetLegacySecretsFor(a, [b])).not.toThrow();
    seedLegacy({ host: 'imap.x.com', username: 'a@x.com', password: 'pw' }, null);
    forgetLegacySecretsFor(undefined, [b]);
    expect(localStorage.getItem(LEGACY_IMAP)).toContain('pw');
    (globalThis as any).localStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    expect(() => forgetLegacySecretsFor(a, [b])).not.toThrow();
    expect(() => forgetLegacySecretsFor(a, [])).not.toThrow();
  });
});

// ────────────────────────────── SMTP derivation ────────────────────────────

describe('deriveSmtpFromImap', () => {
  // Prefills the SMTP setup form. The password is deliberately NOT carried over
  // (an SMTP password can differ from the IMAP one).
  it('maps the known providers to their SMTP host', () => {
    expect(deriveSmtpFromImap({ host: 'imap.gmail.com', username: 'a@gmail.com' }).host).toBe('smtp.gmail.com');
    expect(deriveSmtpFromImap({ host: 'imap.googlemail.com', username: 'a@x' }).host).toBe('smtp.gmail.com');
    expect(deriveSmtpFromImap({ host: 'outlook.office365.com', username: 'a@x' }).host).toBe('smtp.office365.com');
    expect(deriveSmtpFromImap({ host: 'imap-mail.outlook.com', username: 'a@x' }).host).toBe('smtp.office365.com');
    expect(deriveSmtpFromImap({ host: 'imap.mail.yahoo.com', username: 'a@x' }).host).toBe('smtp.mail.yahoo.com');
    expect(deriveSmtpFromImap({ host: 'imap.mail.me.com', username: 'a@x' }).host).toBe('smtp.mail.me.com');
    expect(deriveSmtpFromImap({ host: 'imap.icloud.com', username: 'a@x' }).host).toBe('smtp.mail.me.com');
  });

  // Breaks (the substring match this replaced): a self-hosted server whose name
  // merely CONTAINS a provider's domain is prefilled with that provider's SMTP
  // host, and the password the user types into the form is sent there.
  it.each([
    ['imap.acme.com', 'smtp.acme.com'], // contains "me.com"
    ['imap.home.com', 'smtp.home.com'], // contains "me.com"
    ['imap.notgmail.com', 'smtp.notgmail.com'],
    ['imap.gmail.com.example.net', 'smtp.gmail.com.example.net'],
    ['imap.myoutlook.company.example', 'smtp.myoutlook.company.example'],
    ['mail.yahoo.com.evil.example', 'mail.yahoo.com.evil.example'],
  ])('does not take %s for a known provider', (imapHost, smtpHost) => {
    expect(deriveSmtpFromImap({ host: imapHost, username: 'a@x' }).host).toBe(smtpHost);
  });

  // Breaks: a provider host written in capitals or with the DNS root dot falls
  // through to the generic rewrite and gets a server that does not exist.
  it('recognises a provider host regardless of case or a trailing root dot', () => {
    expect(deriveSmtpFromImap({ host: 'IMAP.GMAIL.COM', username: 'a@x' }).host).toBe('smtp.gmail.com');
    expect(deriveSmtpFromImap({ host: 'imap.mail.me.com.', username: 'a@x' }).host).toBe('smtp.mail.me.com');
  });

  it('rewrites a generic imap.<domain> to smtp.<domain>', () => {
    expect(deriveSmtpFromImap({ host: 'imap.sarv.com', username: 'a@sarv.com' }).host).toBe('smtp.sarv.com');
    expect(deriveSmtpFromImap({ host: 'IMAP.Sarv.com', username: 'a@sarv.com' }).host).toBe('smtp.Sarv.com');
  });

  it('leaves a host with no imap. prefix as-is', () => {
    expect(deriveSmtpFromImap({ host: 'mail.sarv.com', username: 'a@x' }).host).toBe('mail.sarv.com');
    expect(deriveSmtpFromImap({ host: '', username: 'a@x' }).host).toBe('');
  });

  it('defaults to implicit TLS on 465 and never carries the password over', () => {
    const smtp = deriveSmtpFromImap({ host: 'imap.sarv.com', username: 'a@sarv.com' });
    expect(smtp).toMatchObject({ port: 465, secure: true, username: 'a@sarv.com', password: '', from: 'a@sarv.com' });
  });

  it('carries the auth method + OAuth provider through', () => {
    const smtp = deriveSmtpFromImap({ host: 'imap.gmail.com', username: 'a@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' });
    expect(smtp.authMethod).toBe('oauth2');
    expect(smtp.oauthProvider).toBe('gmail');
  });
});

describe('effectiveSmtpConfig', () => {
  // The single source of the "Gmail account shows smtp.sarv.com" fix: an OAuth
  // account's sending config is DERIVED, never read from a stored password
  // config that another same-address account may have written onto it.
  it('always derives for an OAuth account, ignoring any stored SMTP', () => {
    const acct = account({
      imapConfig: { host: 'imap.gmail.com', username: 'a@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' },
      smtpConfig: { host: 'smtp.sarv.com', port: 465, secure: true, username: 'a@gmail.com', password: 'x' },
      smtpConfigured: true,
    });
    expect(effectiveSmtpConfig(acct)).toMatchObject({ host: 'smtp.gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' });
  });

  it('uses the stored config for a verified password account', () => {
    const smtp: SMTPConfig = { host: 'smtp.sarv.com', port: 587, secure: false, username: 'a@x.com', password: '' };
    expect(effectiveSmtpConfig(account({ smtpConfig: smtp, smtpConfigured: true }))).toBe(smtp);
  });

  it('returns null when sending has not been verified, or there is no stored config', () => {
    expect(effectiveSmtpConfig(account({ smtpConfig: { host: 'h', port: 1, secure: true, username: 'u', password: '' }, smtpConfigured: false }))).toBeNull();
    expect(effectiveSmtpConfig(account({ smtpConfig: null, smtpConfigured: true }))).toBeNull();
  });

  it('returns null for an account with no usable IMAP identity', () => {
    expect(effectiveSmtpConfig(null)).toBeNull();
    expect(effectiveSmtpConfig(undefined)).toBeNull();
    expect(effectiveSmtpConfig(account({ imapConfig: {} }))).toBeNull();
    expect(effectiveSmtpConfig(account({ imapConfig: { host: 'imap.x.com' } }))).toBeNull();
  });
});

// ───────────────────────── account registry / ids ──────────────────────────

describe('accountIdFor', () => {
  // MUST stay byte-identical to core's accountIdFor — the id keys the account's
  // DB file AND its vault entry, so any drift opens an empty database.
  it('normalises the email and suffixes the host', () => {
    expect(accountIdFor('Advik.D@Sarv.com', 'imap.sarv.com')).toBe('acct-advik-d-sarv-com--imap-sarv-com');
  });

  it('omits the host suffix when no host is known', () => {
    expect(accountIdFor('a@x.com')).toBe('acct-a-x-com');
    expect(accountIdFor('a@x.com', '')).toBe('acct-a-x-com');
  });

  it('collapses runs of non-alphanumerics and trims leading/trailing dashes', () => {
    expect(accountIdFor('  a..b@x_y.com  ', '--imap--')).toBe('acct-a-b-x-y-com--imap');
  });

  it('falls back to "default" for an empty email', () => {
    expect(accountIdFor('')).toBe('acct-default');
  });

  it('is stable across casing/whitespace variants of the same identity', () => {
    expect(accountIdFor(' A@X.com ', 'IMAP.X.com')).toBe(accountIdFor('a@x.com', 'imap.x.com'));
  });
});

describe('account display helpers', () => {
  const gmail = account({ id: 'g', email: 'a@x.com', imapConfig: { host: 'imap.gmail.com' } });
  const sarv = account({ id: 's', email: 'A@X.com', imapConfig: { host: 'imap.sarv.com' } });
  const solo = account({ id: 'o', email: 'b@x.com', imapConfig: { host: 'imap.sarv.com' } });

  it('reads the IMAP host, defaulting to an empty string', () => {
    expect(accountHost(gmail)).toBe('imap.gmail.com');
    expect(accountHost(account({ imapConfig: {} }))).toBe('');
    expect(accountHost(null)).toBe('');
    expect(accountHost(undefined)).toBe('');
  });

  it('detects a duplicated address case-insensitively', () => {
    // "a@x.com" via Gmail AND via Sarv — the host is what tells them apart.
    expect(isAccountEmailDuplicated([gmail, sarv, solo], 'a@x.com')).toBe(true);
    expect(isAccountEmailDuplicated([gmail, sarv, solo], 'A@X.COM')).toBe(true);
    expect(isAccountEmailDuplicated([gmail, sarv, solo], 'b@x.com')).toBe(false);
    expect(isAccountEmailDuplicated([gmail, sarv, solo], undefined)).toBe(false);
  });

  it('appends the host to the label ONLY when the address is ambiguous', () => {
    expect(accountDisplayLabel([gmail, sarv, solo], 'g')).toBe('a@x.com (imap.gmail.com)');
    expect(accountDisplayLabel([gmail, sarv, solo], 'o')).toBe('b@x.com');
  });

  it('returns an empty label for an unknown account id', () => {
    expect(accountDisplayLabel([gmail], 'missing')).toBe('');
    expect(accountDisplayLabel([], undefined)).toBe('');
  });

  it('omits the host suffix when the duplicated account has no host to show', () => {
    const a = account({ id: '1', email: 'a@x.com', imapConfig: {} });
    const b = account({ id: '2', email: 'a@x.com', imapConfig: { host: 'imap.x.com' } });
    expect(accountDisplayLabel([a, b], '1')).toBe('a@x.com');
  });
});

describe('findAccountByEmailHost', () => {
  // A reconnect must REUSE the stored account (its id → its DB), while the same
  // address on a different host stays a separate account.
  const gmail = account({ id: 'g', email: 'A@X.com', imapConfig: { host: 'IMAP.Gmail.com' } });
  const sarv = account({ id: 's', email: 'a@x.com', imapConfig: { host: 'imap.sarv.com' } });

  it('matches on email + host, ignoring case on both', () => {
    expect(findAccountByEmailHost([gmail, sarv], 'a@x.com', 'imap.gmail.com')?.id).toBe('g');
    expect(findAccountByEmailHost([gmail, sarv], 'A@X.COM', 'IMAP.SARV.COM')?.id).toBe('s');
  });

  it('does NOT match the same address on a different host', () => {
    expect(findAccountByEmailHost([gmail, sarv], 'a@x.com', 'imap.other.com')).toBeUndefined();
  });

  it('matches a host-less legacy account when no host is supplied', () => {
    const legacy = account({ id: 'l', email: 'a@x.com', imapConfig: {} });
    expect(findAccountByEmailHost([legacy], 'a@x.com')?.id).toBe('l');
    expect(findAccountByEmailHost([legacy], 'a@x.com', 'imap.x.com')).toBeUndefined();
  });

  it('returns undefined for an unknown address or an empty registry', () => {
    expect(findAccountByEmailHost([gmail], 'nobody@x.com', 'imap.gmail.com')).toBeUndefined();
    expect(findAccountByEmailHost([], 'a@x.com', 'h')).toBeUndefined();
  });
});

// What breaks if this block fails (1.5.3): editing an account (Settings →
// Accounts, the reconnect dialog) with another server or user sends it — and
// the window saved the result under a NEW account id while the open mailbox
// stayed on the old one (a second account with an empty database after a
// restart). Or the account's own settings — another port, security, a
// re-entered password, its server spelled another way — are refused.
describe('accountMailboxChangeRefusal', () => {
  const me = account({ id: 'acct-me', email: 'Me@X.com', imapConfig: { host: 'imap.x.com', username: 'me-login', port: 993 } });

  it('allows the account\'s own user and server, in any case or spelling, with any port or security', () => {
    expect(accountMailboxChangeRefusal(me, { username: 'me-login', host: 'imap.x.com', port: 143, security: 'starttls' } as never)).toBeNull();
    expect(accountMailboxChangeRefusal(me, { username: ' ME@x.com ', host: 'IMAP.X.COM.' })).toBeNull();
  });

  it('refuses another incoming server, saying to add the account again', () => {
    expect(accountMailboxChangeRefusal(me, { username: 'me-login', host: 'imap.new.example' })).toBe(SERVER_CHANGE_REFUSAL);
    expect(accountMailboxChangeRefusal(me, { username: 'me-login', host: '' })).toBe(SERVER_CHANGE_REFUSAL);
    expect(SERVER_CHANGE_REFUSAL).toContain('add the account again with the new server');
  });

  it('refuses another user', () => {
    expect(accountMailboxChangeRefusal(me, { username: 'someone@x.com', host: 'imap.x.com' })).toBe(USER_CHANGE_REFUSAL);
    expect(accountMailboxChangeRefusal(me, { host: 'imap.x.com' })).toBe(USER_CHANGE_REFUSAL);
  });

  // Nothing recorded to keep: an account with no config, or none at all (the
  // caller decides what no account means).
  it('has nothing to compare without an account or a recorded config', () => {
    expect(accountMailboxChangeRefusal(undefined, { username: 'x', host: 'y' })).toBeNull();
    expect(accountMailboxChangeRefusal(account({ imapConfig: null }), { username: 'x', host: 'y' })).toBeNull();
    expect(accountMailboxChangeRefusal(account({ email: '', imapConfig: { port: 993 } }), { username: 'x', host: 'y' })).toBeNull();
  });
});

describe('loadAccounts / saveAccounts', () => {
  it('round-trips the registry', () => {
    saveAccounts([account({ id: 'a1' })]);
    expect(loadAccounts().map((a) => a.id)).toEqual(['a1']);
  });

  it('returns [] for missing, corrupt, or non-array stored data', () => {
    expect(loadAccounts()).toEqual([]);
    localStorage.setItem('sarvinbox-accounts', '{not json');
    expect(loadAccounts()).toEqual([]);
    localStorage.setItem('sarvinbox-accounts', '{"not":"an array"}');
    expect(loadAccounts()).toEqual([]);
  });

  it('strips IMAP + SMTP secrets before writing to disk', () => {
    saveAccounts([
      account({
        imapConfig: { host: 'h', username: 'u', password: 'imap-pw' },
        smtpConfig: { host: 'h', port: 465, secure: true, username: 'u', password: 'smtp-pw' },
        // Sending settings that have not worked yet are kept as well, never their password.
        smtpDraft: { host: 'typed', port: 465, secure: true, username: 'u', password: 'draft-pw' } as never,
      }),
    ]);
    const raw = localStorage.getItem('sarvinbox-accounts')!;
    expect(raw).toContain('"typed"');
    expect(raw).not.toContain('imap-pw');
    expect(raw).not.toContain('smtp-pw');
    expect(raw).not.toContain('draft-pw');
  });

  // Breaks (LT-007): an account main does not take over stays in the window, over another account's mail.
  it('passes on which accounts main left out, and only then', async () => {
    const told = vi.fn();
    listenForRefusedAccounts(told);
    try {
      const save = vi.fn(async (): Promise<unknown> => ({ success: true }));
      installElectronAPI({ accounts: { save } });
      const answers = [{ success: true }, { success: true, refused: [] }, undefined, { success: false, refused: ['a1'] }];
      for (const answer of answers) { save.mockResolvedValueOnce(answer); saveAccounts([account({ id: 'a1' })]); }
      save.mockRejectedValueOnce(new Error('gone'));
      saveAccounts([account({ id: 'a1' })]);
      await vi.waitFor(() => expect(told).toHaveBeenCalled());
      expect(told.mock.calls).toEqual([[['a1']]]);
    } finally { listenForRefusedAccounts(null); }
    // Nobody listens any more: nothing to go wrong.
    installElectronAPI({ accounts: { save: vi.fn(async () => ({ success: false, refused: ['a1'] })) } });
    expect(() => saveAccounts([account({ id: 'a1' })])).not.toThrow();
  });

  it('mirrors the stripped snapshot into the durable DB registry', () => {
    // localStorage is the fallback; the DB registry is what survives a wipe.
    const save = vi.fn();
    installElectronAPI({ accounts: { save } });
    saveAccounts([account({ imapConfig: { host: 'h', username: 'u', password: 'pw' } })]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0][0].imapConfig.password).toBeUndefined();
  });

  it('survives a missing accounts bridge and a throwing mirror', () => {
    installElectronAPI({ accounts: { save: vi.fn(() => { throw new Error('no channel'); }) } });
    expect(() => saveAccounts([account()])).not.toThrow();
    expect(loadAccounts()).toHaveLength(1); // the localStorage write still happened
  });

  // CASA 3.1.4. Breaks: main answers `success: false` (a failed write, or an
  // account it never saw sign in) and the window drops the answer unread — or a
  // rejected call becomes an unhandled rejection. The local copy stays either way.
  it.each([
    ['an answer of success: false', () => Promise.resolve({ success: false, error: 'An account that has not signed in was not saved.' }), 'was not stored'],
    ['a rejected call', () => Promise.reject(new Error('no handler')), 'could not be sent'],
  ])('logs %s, naming no account, and keeps the local copy', async (_label, answer, wording) => {
    installElectronAPI({ accounts: { save: vi.fn(answer) } });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      saveAccounts([account()]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(loadAccounts()).toHaveLength(1);
      expect(logs.containing(`The account list ${wording}`)).toHaveLength(1);
      expect(logs.containing('a@x.com')).toEqual([]);
    } finally {
      logs.stop();
    }
  });
});

describe('active account pointer', () => {
  it('round-trips the id and mirrors it to the durable registry', () => {
    const setActivePointer = vi.fn();
    installElectronAPI({ accounts: { setActivePointer } });
    saveActiveAccountId('acct-a');
    expect(loadActiveAccountId()).toBe('acct-a');
    expect(setActivePointer).toHaveBeenCalledWith('acct-a');
  });

  it('removes the key when set to null', () => {
    saveActiveAccountId('acct-a');
    saveActiveAccountId(null);
    expect(loadActiveAccountId()).toBeNull();
  });

  it('returns null when nothing is stored', () => {
    expect(loadActiveAccountId()).toBeNull();
  });

  // CASA 3.1.4 (a failed write answers false). Breaks: main's refusal to store
  // the pointer is dropped unread, or a failed call becomes an unhandled rejection.
  it('logs a pointer main did not store, keeping the local one', async () => {
    installElectronAPI({ accounts: { setActivePointer: vi.fn(async () => ({ success: false, error: 'The active account could not be saved.' })) } });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      saveActiveAccountId('acct-a-x-com--imap-x-com');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(loadActiveAccountId()).toBe('acct-a-x-com--imap-x-com');
      expect(logs.containing('The active account was not stored')).toHaveLength(1);
      expect(logs.containing('acct-a-x-com')).toEqual([]);
    } finally {
      logs.stop();
    }
  });
});

describe('upsertAccount / removeAccount', () => {
  it('appends a new account and persists', () => {
    const next = upsertAccount([], account({ id: 'a1', color: undefined }));
    expect(next).toHaveLength(1);
    expect(next[0].color).toBeTruthy(); // normalised on the way in
    expect(loadAccounts()).toHaveLength(1);
  });

  it('replaces in place by id, PRESERVING the existing color and preference flags', () => {
    // A reconnect must not reshuffle the account's dot color or silently
    // re-enable a sync/notify toggle the user turned off.
    const existing = account({ id: 'a1', color: '#16a34a', notify: false, backgroundSync: false });
    const next = upsertAccount([existing, account({ id: 'a2', color: '#dc2626' })], {
      id: 'a1',
      email: 'new@x.com',
      imapConfig: { host: 'imap.x.com', username: 'new@x.com' },
      smtpConfig: null,
      smtpConfigured: false,
    });
    expect(next).toHaveLength(2);
    expect(next[0]).toMatchObject({ id: 'a1', email: 'new@x.com', color: '#16a34a', notify: false, backgroundSync: false });
    expect(next[1].id).toBe('a2');
  });

  it('removes by id and persists, ignoring an unknown id', () => {
    const list = [account({ id: 'a1' }), account({ id: 'a2' })];
    expect(removeAccount(list, 'a1').map((a) => a.id)).toEqual(['a2']);
    expect(removeAccount(list, 'nope')).toHaveLength(2);
    expect(loadAccounts().map((a) => a.id)).toEqual(['a1', 'a2']);
  });

  // Breaks (credential loss, multi-account): removing one account strips the
  // secrets from every OTHER stored row — after a failed vault migration, that
  // account's only copy of its password — or writes a not-yet-stored row's
  // password to disk in the clear.
  it('writes the remaining stored rows back exactly as stored, and an unstored one stripped', () => {
    const storedA1 = account({ id: 'a1', imapConfig: { host: 'imap.x.com', username: 'a@x.com', password: 'a1-pw' } as never });
    localStorage.setItem('sarvinbox-accounts', JSON.stringify([storedA1, account({ id: 'a2' })]));
    const inMemory = [
      account({ id: 'a1' }),
      account({ id: 'a2' }),
      account({ id: 'a3', imapConfig: { host: 'imap.y.com', username: 'c@y.com', password: 'a3-pw' } as never }),
    ];

    expect(removeAccount(inMemory, 'a2').map((a) => a.id)).toEqual(['a1', 'a3']);

    const stored = loadAccounts();
    expect(stored.map((a) => a.id)).toEqual(['a1', 'a3']);
    expect(stored[0]).toEqual(storedA1);
    expect(stored[1].imapConfig).toEqual({ host: 'imap.y.com', username: 'c@y.com' });
  });
});

describe('account colors', () => {
  it('uses the curated palette for the first accounts', () => {
    expect(accountColorForIndex(0)).toBe(ACCOUNT_COLORS[0]);
    expect(accountColorForIndex(ACCOUNT_COLORS.length - 1)).toBe(ACCOUNT_COLORS.at(-1));
  });

  it('GENERATES a color beyond the palette so any number of accounts stays distinct', () => {
    // No wrap/repeat: the 16th account must not reuse the 1st account's dot.
    const generated = accountColorForIndex(ACCOUNT_COLORS.length);
    expect(generated).toMatch(/^#[0-9a-f]{6}$/);
    expect(ACCOUNT_COLORS).not.toContain(generated);
  });

  it('keeps generated colors distinct from each other (golden-angle hue walk)', () => {
    const generated = Array.from({ length: 25 }, (_, i) => accountColorForIndex(ACCOUNT_COLORS.length + i));
    expect(new Set(generated).size).toBe(generated.length);
  });

  it('is deterministic for a given index', () => {
    expect(accountColorForIndex(30)).toBe(accountColorForIndex(30));
  });

  it('picks the LOWEST unused color, so a removed account\'s color is reused first', () => {
    expect(pickAccountColor([])).toBe(ACCOUNT_COLORS[0]);
    expect(pickAccountColor([account({ color: ACCOUNT_COLORS[0] })])).toBe(ACCOUNT_COLORS[1]);
    // Account 0's color was freed by a removal ⇒ reuse it rather than minting new.
    expect(pickAccountColor([account({ color: ACCOUNT_COLORS[1] })])).toBe(ACCOUNT_COLORS[0]);
  });

  it('ignores accounts with no color yet when picking', () => {
    expect(pickAccountColor([account({ color: undefined })])).toBe(ACCOUNT_COLORS[0]);
  });

  it('generates a fresh color once every palette entry is taken', () => {
    const all = ACCOUNT_COLORS.map((c) => account({ color: c }));
    const picked = pickAccountColor(all);
    expect(ACCOUNT_COLORS).not.toContain(picked);
    expect(picked).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('normalizeAccount', () => {
  it('backfills a color and defaults the preference flags to enabled', () => {
    // Legacy (pre-multi-account) rows have none of these; they must behave the
    // way they always did rather than silently switching sync/notify off.
    const n = normalizeAccount({
      id: 'a1',
      email: 'a@x.com',
      imapConfig: { host: 'h', username: 'u' },
      smtpConfig: null,
      smtpConfigured: false,
    });
    expect(n.color).toBe(ACCOUNT_COLORS[0]);
    expect(n).toMatchObject({ includeInUnified: true, backgroundSync: true, notify: true });
  });

  it('preserves explicitly-disabled flags and an assigned color', () => {
    const n = normalizeAccount(account({ color: '#123456', includeInUnified: false, backgroundSync: false, notify: false }));
    expect(n).toMatchObject({ color: '#123456', includeInUnified: false, backgroundSync: false, notify: false });
  });

  it('backfills identities to the account address and normalises aliases', () => {
    // Regression: a legacy account (no identities) must still be able to send as
    // itself; configured aliases must be canonicalised (own address first, deduped)
    // so the compose From picker and the alias editor see the same list.
    expect(normalizeAccount(account({ email: 'me@x.com', identities: undefined })).identities).toEqual(['me@x.com']);
    expect(normalizeAccount(account({ email: 'Me@x.com', identities: ['me@x.com', 'ALIAS@x.com', 'alias@x.com'] })).identities)
      .toEqual(['Me@x.com', 'ALIAS@x.com']);
  });

  it('avoids colliding with the colors already used by other accounts', () => {
    const n = normalizeAccount(account({ color: undefined }), [account({ color: ACCOUNT_COLORS[0] })]);
    expect(n.color).toBe(ACCOUNT_COLORS[1]);
  });

  it('SELF-HEALS a crossed SMTP config on an OAuth account', () => {
    // The reported bug: a smtp.sarv.com password config leaking onto a Gmail
    // account that shares the address. normalizeAccount runs on load and on
    // every upsert, so the wrong value is rewritten, not merely ignored.
    const n = normalizeAccount(
      account({
        imapConfig: { host: 'imap.gmail.com', username: 'a@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' },
        smtpConfig: { host: 'smtp.sarv.com', port: 465, secure: true, username: 'a@gmail.com', password: 'leaked' },
        smtpConfigured: false,
      }),
    );
    expect(n.smtpConfig).toMatchObject({ host: 'smtp.gmail.com', authMethod: 'oauth2' });
    expect(n.smtpConfigured).toBe(true);
  });

  it('DROPS a leftover oauth2 SMTP config when the account is no longer oauth2', () => {
    // Otherwise SmtpConnector attempts a doomed token-less connect on every
    // IMAP connect; showing sending as un-set-up is the truth.
    const n = normalizeAccount(
      account({
        imapConfig: { host: 'imap.sarv.com', username: 'a@sarv.com', authMethod: 'password' },
        smtpConfig: { host: 'smtp.sarv.com', port: 465, secure: true, username: 'a@sarv.com', password: '', authMethod: 'oauth2' },
        smtpConfigured: true,
      }),
    );
    expect(n.smtpConfig).toBeNull();
    expect(n.smtpConfigured).toBe(false);
  });

  it('leaves a normal password account\'s SMTP config alone', () => {
    const smtp: SMTPConfig = { host: 'smtp.x.com', port: 587, secure: false, username: 'u', password: '' };
    const n = normalizeAccount(account({ smtpConfig: smtp, smtpConfigured: true }));
    expect(n.smtpConfig).toBe(smtp);
    expect(n.smtpConfigured).toBe(true);
  });

  it('does not crash on an OAuth account whose IMAP identity is incomplete', () => {
    const n = normalizeAccount(account({ imapConfig: { authMethod: 'oauth2' }, smtpConfig: null }));
    expect(n.smtpConfig).toBeNull();
  });
});

describe('migrateAccounts', () => {
  it('returns an empty registry when there is nothing to migrate', () => {
    expect(migrateAccounts()).toEqual({ accounts: [], activeAccountId: null });
  });

  it('normalises + persists an existing registry, keeping a valid active id', () => {
    localStorage.setItem('sarvinbox-accounts', JSON.stringify([{ id: 'a1', email: 'a@x.com', imapConfig: { host: 'h' } }]));
    saveActiveAccountId('a1');
    const { accounts, activeAccountId } = migrateAccounts();
    expect(activeAccountId).toBe('a1');
    expect(accounts[0].color).toBeTruthy();
    expect(accounts[0].notify).toBe(true);
  });

  it('falls back to the first account when the stored active id is stale', () => {
    localStorage.setItem('sarvinbox-accounts', JSON.stringify([{ id: 'a1' }, { id: 'a2' }]));
    saveActiveAccountId('deleted');
    expect(migrateAccounts().activeAccountId).toBe('a1');
  });

  it('assigns DISTINCT colors when backfilling several colorless accounts', () => {
    // The reduce threads the accumulated list into normalizeAccount precisely so
    // two backfilled accounts can't get the same dot.
    localStorage.setItem('sarvinbox-accounts', JSON.stringify([{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }]));
    const { accounts } = migrateAccounts();
    expect(new Set(accounts.map((a) => a.color)).size).toBe(3);
  });

  it('writes the migrated registry back WITHOUT stripping secrets (the vault has not run yet)', () => {
    // Stripping at module load would drop the secrets from disk before they are
    // safely vaulted — unrecoverable credential loss.
    localStorage.setItem(
      'sarvinbox-accounts',
      JSON.stringify([{ id: 'a1', email: 'a@x.com', imapConfig: { host: 'h', username: 'u', password: 'keep-me' } }]),
    );
    migrateAccounts();
    expect(localStorage.getItem('sarvinbox-accounts')).toContain('keep-me');
  });

  it('promotes the legacy single account into the registry and activates it', () => {
    localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.sarv.com', username: 'a@sarv.com' }));
    localStorage.setItem('sarvinbox-smtp-configured', 'true');
    const { accounts, activeAccountId } = migrateAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0].id).toBe(accountIdFor('a@sarv.com', 'imap.sarv.com'));
    expect(accounts[0].email).toBe('a@sarv.com');
    expect(accounts[0].smtpConfigured).toBe(true);
    expect(activeAccountId).toBe(accounts[0].id);
    expect(loadActiveAccountId()).toBe(accounts[0].id); // persisted
  });

  it('ignores legacy credentials that have no username', () => {
    localStorage.setItem('sarvinbox-credentials', JSON.stringify({ host: 'imap.sarv.com' }));
    expect(migrateAccounts()).toEqual({ accounts: [], activeAccountId: null });
  });
});

describe('canonicalizeAccountIds', () => {
  // Rewrites legacy `acct-<email>` ids to `acct-<email>--<host>` and asks main to
  // move the id-keyed DB/vault first. Must be idempotent and must NEVER lose an
  // account when the rekey fails.
  it('returns null when there is nothing to canonicalize', async () => {
    await expect(canonicalizeAccountIds()).resolves.toBeNull();

    saveAccounts([account({ id: accountIdFor('a@x.com', 'imap.x.com') })]);
    await expect(canonicalizeAccountIds()).resolves.toBeNull(); // already canonical ⇒ no-op
  });

  it('rekeys a legacy id and moves the active pointer with it', async () => {
    const rekey = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ accounts: { rekey } });
    saveAccounts([account({ id: 'acct-a-x-com', email: 'a@x.com', imapConfig: { host: 'imap.x.com', username: 'a@x.com' } })]);
    saveActiveAccountId('acct-a-x-com');

    const result = await canonicalizeAccountIds();

    const canonical = accountIdFor('a@x.com', 'imap.x.com');
    expect(rekey).toHaveBeenCalledWith('acct-a-x-com', canonical);
    expect(result?.accounts[0].id).toBe(canonical);
    expect(result?.activeAccountId).toBe(canonical);
    expect(loadAccounts()[0].id).toBe(canonical); // persisted for the next launch
  });

  it('KEEPS the legacy id when the rekey fails, so nobody is locked out', async () => {
    // First account's rekey fails, second succeeds.
    const rekey = vi.fn().mockResolvedValueOnce({ success: false, error: 'db busy' }).mockResolvedValue({ success: true });
    installElectronAPI({ accounts: { rekey } });
    saveAccounts([
      account({ id: 'acct-a-x-com', email: 'a@x.com', imapConfig: { host: 'imap.x.com', username: 'a@x.com' } }),
      account({ id: 'acct-b-x-com', email: 'b@x.com', imapConfig: { host: 'imap.x.com', username: 'b@x.com' } }),
    ]);

    const result = await canonicalizeAccountIds();

    // The second account still canonicalized, so the batch reports a change.
    expect(result?.accounts.map((a) => a.id)).toEqual(['acct-a-x-com', accountIdFor('b@x.com', 'imap.x.com')]);
  });

  // CASA 3.1.4: main now refuses an id change that is not this account's own
  // canonical id (or whose id is already another account's). Breaks: the
  // refusal locks the account out, or its log line spells out the address.
  it('keeps the legacy id when main refuses the id change, and logs no address', async () => {
    const rekey = vi.fn().mockResolvedValue({ success: false, error: 'That id already belongs to another account.' });
    installElectronAPI({ accounts: { rekey } });
    saveAccounts([account({ id: 'acct-a-x-com', email: 'a@x.com', imapConfig: { host: 'imap.x.com', username: 'a@x.com' } })]);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await expect(canonicalizeAccountIds()).resolves.toBeNull();
      expect(loadAccounts()[0].id).toBe('acct-a-x-com');
      expect(logs.containing('[AccountMigration] rekey refused or failed')).toHaveLength(1);
      expect(logs.containing('a-x-com')).toEqual([]);
      expect(logs.containing('a@x.com')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  it('treats a THROWING rekey the same as a failure', async () => {
    installElectronAPI({ accounts: { rekey: vi.fn().mockRejectedValue(new Error('boom')) } });
    saveAccounts([account({ id: 'acct-a-x-com', email: 'a@x.com', imapConfig: { host: 'imap.x.com', username: 'a@x.com' } })]);
    await expect(canonicalizeAccountIds()).resolves.toBeNull(); // nothing changed
    expect(loadAccounts()[0].id).toBe('acct-a-x-com');
  });

  it('leaves an account with an UNKNOWN host untouched (email+host is the target)', async () => {
    const rekey = vi.fn();
    installElectronAPI({ accounts: { rekey } });
    saveAccounts([account({ id: 'acct-a-x-com', email: 'a@x.com', imapConfig: {} })]);
    await expect(canonicalizeAccountIds()).resolves.toBeNull();
    expect(rekey).not.toHaveBeenCalled();
  });

  it('falls back to the account email when imapConfig has no username', async () => {
    const rekey = vi.fn().mockResolvedValue({ success: true });
    installElectronAPI({ accounts: { rekey } });
    saveAccounts([account({ id: 'legacy', email: 'a@x.com', imapConfig: { host: 'imap.x.com' } })]);
    await canonicalizeAccountIds();
    expect(rekey).toHaveBeenCalledWith('legacy', accountIdFor('a@x.com', 'imap.x.com'));
  });
});

// ─────────────────────────── view + inbox settings ─────────────────────────

describe('view mode', () => {
  it('defaults to no-split and round-trips a valid mode', () => {
    expect(loadSavedViewMode()).toBe('no-split');
    saveViewMode('vertical');
    expect(loadSavedViewMode()).toBe('vertical');
    saveViewMode('horizontal');
    expect(loadSavedViewMode()).toBe('horizontal');
  });

  it('ignores an unrecognised stored mode rather than rendering an unknown layout', () => {
    localStorage.setItem('sarvinbox-view-mode', 'diagonal');
    expect(loadSavedViewMode()).toBe('no-split');
  });

  it('survives a throwing localStorage on read and write', () => {
    (globalThis as any).localStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    };
    expect(loadSavedViewMode()).toBe('no-split');
    expect(() => saveViewMode('vertical')).not.toThrow();
  });
});

describe('loadInboxSettings', () => {
  it('defaults to priority_first with its default sections', () => {
    expect(loadInboxSettings()).toEqual({
      inboxType: 'priority_first',
      showImportanceMarkers: true,
      inboxSections: DEFAULT_SECTIONS.priority_first,
    });
  });

  it('derives the default sections for a stored inbox type that has none saved', () => {
    writeSettings({ inboxType: 'unread_first' });
    expect(loadInboxSettings().inboxSections).toEqual(DEFAULT_SECTIONS.unread_first);
  });

  it('prefers the user\'s CUSTOMISED sections over the type defaults', () => {
    const custom = [{ id: 'c1', filter: 'starred', maxItems: 5, hideWhenEmpty: true }];
    writeSettings({ inboxType: 'priority_first', inboxSections: custom });
    expect(loadInboxSettings().inboxSections).toEqual(custom);
  });

  it('uses NO sections for the flat "default" inbox type', () => {
    writeSettings({ inboxType: 'default' });
    expect(loadInboxSettings().inboxSections).toEqual([]);
  });

  it('respects an explicit showImportanceMarkers:false', () => {
    writeSettings({ showImportanceMarkers: false });
    expect(loadInboxSettings().showImportanceMarkers).toBe(false);
    writeSettings({ showImportanceMarkers: 'yes' }); // non-boolean ⇒ default
    expect(loadInboxSettings().showImportanceMarkers).toBe(true);
  });

  it('returns [] for an inbox type with no default layout', () => {
    writeSettings({ inboxType: 'made_up' });
    expect(loadInboxSettings().inboxSections).toEqual([]);
  });

  it('falls back to the defaults on corrupt settings', () => {
    writeSettings('{not json');
    expect(loadInboxSettings().inboxType).toBe('priority_first');
  });
});

// ────────────────────── AI categorization listeners ────────────────────────

describe('setupAICategorizationListeners', () => {
  type Handlers = Record<string, (payload?: any) => void>;

  const setup = () => {
    const handlers: Handlers = {};
    const capture = (name: string) => vi.fn((cb: (p?: any) => void) => { handlers[name] = cb; });
    const store = {
      setState: vi.fn(),
      getState: vi.fn(() => state),
    };
    const state: Record<string, any> = {
      emails: [],
      threadEmails: [],
      searchResults: [],
      folders: [],
      selectedFolderId: null,
      viewingAICategory: null,
      _reloadCurrentView: vi.fn(),
      loadFolders: vi.fn(),
      removeDraftFromViews: vi.fn(),
    };
    installElectronAPI({
      aiCategorization: {
        onProgress: capture('progress'),
        onComplete: capture('complete'),
        onError: capture('error'),
        onLog: capture('log'),
      },
      agent: {
        onEmailProcessed: capture('emailProcessed'),
        onPipelineAIStatus: capture('pipelineStatus'),
        onDraftReady: capture('draftReady'),
      },
      drafts: { onRemoved: capture('draftsRemoved') },
    });
    setupAICategorizationListeners(store);
    return { handlers, store, state };
  };

  it('does nothing without the aiCategorization bridge (no crash on a bare window)', () => {
    installElectronAPI({});
    expect(() => setupAICategorizationListeners({ setState: vi.fn(), getState: vi.fn() })).not.toThrow();
    delete (globalThis as any).window;
    expect(() => setupAICategorizationListeners({ setState: vi.fn(), getState: vi.fn() })).not.toThrow();
  });

  it('clears the badge cache on progress so new tags become visible', () => {
    const { handlers, store } = setup();
    handlers.progress({ processed: 3, total: 10 });
    expect(clearCategoryBadgeCache).toHaveBeenCalled();
    expect(store.setState).toHaveBeenCalledWith(expect.objectContaining({ aiProcessingProgress: { processed: 3, total: 10 } }));
  });

  it('on completion clears the flags, reloads the view, and marks AI healthy when the run was ok', () => {
    // A run that finished without a terminal failure proves the provider works —
    // leaving the stale "AI inactive" banner up is the bug this prevents.
    const { handlers, store, state } = setup();
    handlers.complete({ ok: true });
    expect(store.setState).toHaveBeenCalledWith(expect.objectContaining({ aiProcessing: false, aiProcessingProgress: null }));
    expect(reportAIHealthy).toHaveBeenCalled();
    expect(state._reloadCurrentView).toHaveBeenCalled();
  });

  it('does not mark AI healthy for a completion that was not ok', () => {
    const { handlers } = setup();
    handlers.complete({ ok: false });
    expect(reportAIHealthy).not.toHaveBeenCalled();
  });

  it('surfaces the AI-inactive banner ONLY for a terminal error', () => {
    // Transient failures are auto-restarted by main; banner-ing them would train
    // the user to ignore the banner.
    const { handlers } = setup();
    handlers.error({ terminal: false, message: 'timeout' });
    expect(reportAIUnhealthy).not.toHaveBeenCalled();

    handlers.error({ terminal: true, reason: 'invalid key', status: 401 });
    expect(reportAIUnhealthy).toHaveBeenCalledWith('invalid key', 401);
  });

  it('falls back through reason → message → a generic string for a terminal error', () => {
    const { handlers } = setup();
    handlers.error({ terminal: true, message: 'no credits' });
    expect(reportAIUnhealthy).toHaveBeenCalledWith('no credits', undefined);
    handlers.error({ terminal: true });
    expect(reportAIUnhealthy).toHaveBeenCalledWith('AI is unavailable.', undefined);
  });

  it('applies a live per-email categorization to the row in place, then debounces the count refresh', async () => {
    vi.useFakeTimers();
    try {
      const { handlers, store, state } = setup();
      handlers.emailProcessed({ emailId: 'e1', categories: ['work'] });
      handlers.emailProcessed({ emailId: 'e2' }); // no categories ⇒ empty list

      expect(applyEmailCategories).toHaveBeenCalledWith('e1', ['work']);
      expect(applyEmailCategories).toHaveBeenCalledWith('e2', []);
      store.setState.mockClear();

      vi.advanceTimersByTime(600);
      // Coalesced: a burst of categorizations refreshes the counts ONCE.
      expect(store.setState).toHaveBeenCalledTimes(1);
      expect(state._reloadCurrentView).not.toHaveBeenCalled(); // not viewing a category tab
    } finally {
      vi.useRealTimers();
    }
  });

  it('rebuilds the list on a live categorization only while a category tab is active', () => {
    vi.useFakeTimers();
    try {
      const { handlers, state } = setup();
      state.viewingAICategory = 'work';
      handlers.emailProcessed({ emailId: 'e1', categories: ['work'] });
      vi.advanceTimersByTime(600);
      expect(state._reloadCurrentView).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Breaks: one failed Polish leaves "AI is inactive" up (and the background split paused)
  // for as long as the user does not dismiss it, while mail is being sorted all the time; or
  // mail closed without the AI takes a true warning down.
  it('takes the AI banner down when the provider answered in main, and only then', () => {
    const { handlers } = setup();
    handlers.emailProcessed({ emailId: 'local-only', categories: [], aiAnswered: false });
    expect(reportAIHealthy).not.toHaveBeenCalled();
    handlers.emailProcessed({ emailId: 'sorted', categories: ['work'], aiAnswered: true });
    expect(reportAIHealthy).toHaveBeenCalledOnce();
  });

  it('ignores a live categorization event with no email id', () => {
    const { handlers } = setup();
    handlers.emailProcessed({});
    expect(applyEmailCategories).not.toHaveBeenCalled();
  });

  it('clears the AI banner when the background pipeline reports AI is available', () => {
    const { handlers } = setup();
    handlers.pipelineStatus({ available: true });
    expect(reportAIHealthy).toHaveBeenCalled();
    expect(syncAIProviderToMain).not.toHaveBeenCalled();
  });

  it('SELF-HEALS by re-pushing the provider when the pipeline lost a configured one', () => {
    // A main-process restart wipes the pipeline's in-memory config and the
    // already-mounted renderer never re-pushes — this is that silent-failure gap.
    vi.mocked(getDefaultProvider).mockReturnValue({ id: 'anthropic' } as unknown as never);
    const { handlers } = setup();
    handlers.pipelineStatus({ available: false });
    expect(syncAIProviderToMain).toHaveBeenCalled();
    expect(reportAIUnhealthy).not.toHaveBeenCalled();
  });

  // Regression: a deliberate onboarding Skip/off choice must not be undone by
  // the unavailable pipeline status emitted while clearing its configuration.
  it('does not self-heal a retained provider while AI Assist is disabled', () => {
    saveAgentSettings({ ...DEFAULT_AGENT_SETTINGS, enabled: false });
    vi.mocked(getDefaultProvider).mockReturnValue({ id: 'retained-provider' } as unknown as never);
    const { handlers } = setup();
    handlers.pipelineStatus({ available: false });
    expect(syncAIProviderToMain).not.toHaveBeenCalled();
    expect(reportAIUnhealthy).not.toHaveBeenCalled();
  });

  it('surfaces the actionable banner when there is genuinely no provider to re-push', () => {
    const { handlers } = setup();
    handlers.pipelineStatus({ available: false, reason: 'no key' });
    expect(reportAIUnhealthy).toHaveBeenCalledWith('no key');
    handlers.pipelineStatus({ available: false });
    expect(reportAIUnhealthy).toHaveBeenCalledWith('No AI provider connected — AI features are paused.');
  });

  it('refreshes the list on a background draft only when the Drafts folder is open', () => {
    const { handlers, state } = setup();
    state.folders = [{ id: 'f1', path: 'INBOX' }];
    state.selectedFolderId = 'f1';
    handlers.draftReady();
    expect(state.loadFolders).toHaveBeenCalled(); // sidebar count always refreshes
    expect(state._reloadCurrentView).not.toHaveBeenCalled();

    state.folders = [{ id: 'f2', path: 'INBOX.Drafts' }];
    state.selectedFolderId = 'f2';
    handlers.draftReady();
    expect(state._reloadCurrentView).toHaveBeenCalled();
  });

  it('recognises the Drafts folder by SPECIAL-USE as well as by path', () => {
    const { handlers, state } = setup();
    state.folders = [{ id: 'f3', path: 'Brouillons', specialUse: '\\Drafts' }];
    state.selectedFolderId = 'f3';
    handlers.draftReady();
    expect(state._reloadCurrentView).toHaveBeenCalled();
  });

  // Breaks: a draft that main deleted stays in Drafts, in the conversation or in a
  // search until the next sync; or, worse, the long answer the user has saved
  // beside it leaves the screen with it, as if it had been deleted too.
  it('drops removed drafts from every open view by Message-ID, and no other draft of the conversation', () => {
    const { handlers, state } = setup();
    state.emails = [{ id: 'r1', messageId: '<m1>', threadId: 't1', tags: '|Drafts|draft|' }];
    state.threadEmails = [{ id: 'r2', messageId: '<m2>', threadId: 't1', tags: '|Drafts|draft|' }, { id: 'saved', messageId: '<other>', threadId: 't1', tags: '|Drafts|draft|' }];
    state.searchResults = [{ id: 'r3', messageId: '<m3>', threadId: 't1', tags: '|INBOX.Drafts|' }, { id: 'sent', messageId: '<other2>', threadId: 't1', tags: '|Sent|draft|' }];

    handlers.draftsRemoved({ threadId: 't1', messageIds: ['<m1>', '<m2>', '<m3>'] });

    expect(state.removeDraftFromViews.mock.calls.map((call: unknown[]) => call[0])).toEqual(['r1', 'r2', 'r3']);
    expect(state.loadFolders).toHaveBeenCalled();
  });

  // Breaks: the event without ids is read as "all of this conversation".
  it('drops nothing when no message is named', () => {
    const { handlers, state } = setup();
    state.emails = [{ id: 'r1', messageId: '<m1>', threadId: 't1', tags: '|[Gmail]/Drafts|' }, { id: 'r2', threadId: 't1', tags: '|draft|' }];
    handlers.draftsRemoved({ threadId: 't1' });
    expect(state.removeDraftFromViews).not.toHaveBeenCalled();
  });

  // Breaks: a draft edited offline stands in Drafts as "Draft (2)" for a minute: the
  // list was read while the older version still counted, and never again.
  it('reads the Drafts list again, so a row does not count a version that is gone', () => {
    const { handlers, state } = setup();
    state.folders = [{ id: 'f3', path: 'Entwürfe', specialUse: '\\Drafts' }];
    state.selectedFolderId = 'f3';
    handlers.draftsRemoved({ threadId: '', messageIds: ['<older>'] });
    expect(state._reloadCurrentView).toHaveBeenCalledTimes(1);
  });

  it('mirrors main-process categorization logs at the matching console level in a dev build', () => {
    // The categorization service runs in main, so without this the devtools
    // console is empty and AI failures are invisible. (vitest runs in DEV.)
    const { handlers } = setup();
    handlers.log({ level: 'error', message: 'bad json' });
    expect(consoleSpies.error).toHaveBeenCalledWith('[main:cat]', 'bad json');
    handlers.log({ level: 'warn', message: 'retrying' });
    expect(consoleSpies.warn).toHaveBeenCalledWith('[main:cat]', 'retrying');
    handlers.log({ level: 'info', message: 'done' });
    expect(consoleSpies.log).toHaveBeenCalledWith('[main:cat]', 'done');
  });

  // Breaks: a release writes every main categorization line to app.log TWICE —
  // main writes it, then this relay's console call is forwarded back into the
  // same file — failure lines that quote a model's answer included.
  it('does not relay main categorization logs in a release build', () => {
    vi.stubEnv('DEV', false);
    try {
      const { handlers } = setup();
      expect(handlers.log).toBeUndefined();
      // The other channels are still wired.
      expect(handlers.progress).toBeTypeOf('function');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('tolerates a bridge that only exposes the required aiCategorization channels', () => {
    // `agent`, `drafts` and `onLog` are all optional-chained; an older preload
    // must not break listener setup.
    installElectronAPI({
      aiCategorization: { onProgress: vi.fn(), onComplete: vi.fn(), onError: vi.fn() },
    });
    expect(() => setupAICategorizationListeners({ setState: vi.fn(), getState: vi.fn() })).not.toThrow();
  });
});

describe('computeSectionFetchLimit', () => {
  it('returns the preview size when the section has never been paginated', () => {
    // Regression: a fresh section (offset 0/undefined) must load exactly its
    // preview window — not 0 (empty section) and not some larger default.
    expect(computeSectionFetchLimit(undefined, 25)).toBe(25);
    expect(computeSectionFetchLimit(0, 25)).toBe(25);
  });

  it('preserves the paginated depth when it is below the reload cap', () => {
    // Regression: a background sync must NOT snap a user who paged to 60 back
    // to page 1 — we re-fetch up to their current depth.
    expect(computeSectionFetchLimit(60, 25)).toBe(60);
  });

  it('caps the re-fetch at SECTION_RELOAD_MAX_ITEMS for a deeply-paginated section', () => {
    // Regression: without the cap, a section paged to 500+ makes EVERY sync tick
    // re-fetch + re-buildThreads its whole grown set — the beachball. Cap it.
    expect(computeSectionFetchLimit(500, 25)).toBe(SECTION_RELOAD_MAX_ITEMS);
    expect(computeSectionFetchLimit(5000, 25)).toBe(SECTION_RELOAD_MAX_ITEMS);
  });

  it('never returns below the preview size, even if maxItems is set smaller', () => {
    // Regression: a misconfigured tiny cap must not shrink the visible preview —
    // the preview size is the floor.
    expect(computeSectionFetchLimit(500, 50, 25)).toBe(50);
    expect(computeSectionFetchLimit(10, 50, 25)).toBe(50);
  });

  it('falls back to 25 when the preview size is non-positive', () => {
    // Regression: a 0/negative maxItems from bad settings must not fetch 0 rows
    // (an empty section) — default to 25.
    expect(computeSectionFetchLimit(undefined, 0)).toBe(25);
    expect(computeSectionFetchLimit(undefined, -5)).toBe(25);
  });
});

describe('sectionDataUnchanged / sectionDataSignature', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'e1', updatedAt: 100, date: 1000, tags: '|inbox|', flags: [], subject: 'Hi', cleanBody: 'preview', ...over,
  });
  const snap = (emails: any[], over: Record<string, unknown> = {}) => ({
    A: { emails, total: emails.length, hasMore: false, loading: false, ...over },
  });

  it('reports UNCHANGED for two identical snapshots', () => {
    // Regression: a no-op background sync tick (nothing new arrived) must NOT
    // trigger a re-render — this is the whole point of the guard.
    expect(sectionDataUnchanged(snap([row()]), snap([row()]))).toBe(true);
  });

  it('reports CHANGED when a row is marked read (flags gain \\Seen)', () => {
    // Regression: marking a mail read must still re-render (drop the bold) —
    // the guard must not swallow a read-state flip.
    expect(sectionDataUnchanged(snap([row()]), snap([row({ flags: ['\\Seen'], updatedAt: 101 })]))).toBe(false);
  });

  // Breaks: a reply arrived or was sent, a draft was started, the snooze time was
  // changed: the row goes on saying "(3)" with the old sender, and Refresh does
  // not help. None of it changes the message the row is made of.
  it.each([
    ['the number of messages', { threadMessageCount: 4 }],
    ['who wrote last', { threadLastSender: 'Bo' }],
    ['who began it', { threadFirstSender: 'Cy' }],
    ['a star elsewhere in it', { threadIsStarred: true }],
    ['importance elsewhere in it', { threadIsImportant: true }],
    ['a draft in it', { threadHasDraft: true }],
    ['when it comes back', { snoozeUntil: 5_000 }],
    ['an attachment', { hasAttachments: true }],
    ['what the AI did to it', { aiActions: [{}] }],
  ])('reports CHANGED when the conversation behind a row changes: %s', (_name, over) => {
    const before = row({ threadMessageCount: 3, threadFirstSender: 'Al', threadLastSender: 'Al', threadIsStarred: false, threadIsImportant: false, threadHasDraft: false });
    expect(sectionDataUnchanged(snap([before]), snap([{ ...before, ...over }]))).toBe(false);
    expect(sectionDataUnchanged(snap([before]), snap([{ ...before }]))).toBe(true);
  });

  it('reports CHANGED when a row is starred/categorized (tags change)', () => {
    // Regression: a star or new AI category tag must re-render its badge.
    expect(sectionDataUnchanged(snap([row()]), snap([row({ tags: '|inbox||starred|' })]))).toBe(false);
  });

  it('reports CHANGED when a body downloads (cleanBody snippet changes)', () => {
    // Regression: the exact silent bug the project fears — a downloaded body's
    // preview text must appear, so a snippet change can never be skipped.
    expect(sectionDataUnchanged(snap([row({ cleanBody: '' })]), snap([row({ cleanBody: 'now has text' })]))).toBe(false);
  });

  it('reports CHANGED when a new row arrives or a row is removed', () => {
    // Regression: new mail must appear and deleted mail must disappear.
    expect(sectionDataUnchanged(snap([row()]), snap([row(), row({ id: 'e2' })]))).toBe(false);
    expect(sectionDataUnchanged(snap([row(), row({ id: 'e2' })]), snap([row()]))).toBe(false);
  });

  it('reports CHANGED when rows are reordered', () => {
    // Regression: a re-sort (e.g. a thread bumped by a new reply) must re-render.
    const a = row({ id: 'e1' });
    const b = row({ id: 'e2' });
    expect(sectionDataUnchanged(snap([a, b]), snap([b, a]))).toBe(false);
  });

  it('reports CHANGED when the header total or hasMore changes', () => {
    // Regression: the "1-25 of N" header count and the "show more" affordance
    // must refresh even if the visible rows are unchanged.
    expect(sectionDataUnchanged(snap([row()], { total: 10 }), snap([row()], { total: 11 }))).toBe(false);
    expect(sectionDataUnchanged(snap([row()], { hasMore: false }), snap([row()], { hasMore: true }))).toBe(false);
  });

  it('reports CHANGED when a section is loading', () => {
    // Regression: a section entering its loading state must render its spinner.
    expect(sectionDataUnchanged(snap([row()], { loading: false }), snap([row()], { loading: true }))).toBe(false);
  });

  it('is order-independent across section keys but sensitive to per-section content', () => {
    // Regression: section object key order must not matter (stable signature),
    // but a change confined to ONE section must still be detected.
    const two = (bTags: string) => ({
      A: { emails: [row()], total: 1, hasMore: false, loading: false },
      B: { emails: [row({ id: 'e9', tags: bTags })], total: 1, hasMore: false, loading: false },
    });
    const reordered = { B: two('|inbox|').B, A: two('|inbox|').A };
    expect(sectionDataUnchanged(two('|inbox|'), reordered)).toBe(true);
    expect(sectionDataUnchanged(two('|inbox|'), two('|inbox||starred|'))).toBe(false);
  });

  it('treats an empty snapshot as different from a populated one', () => {
    // Regression: the very first real load (empty -> rows) must always render.
    expect(sectionDataUnchanged({}, snap([row()]))).toBe(false);
    expect(sectionDataUnchanged({}, {})).toBe(true);
  });

  it('produces a deterministic, JSON-escaped signature (no separator collision)', () => {
    // Regression: a field value containing our old separator chars must not be
    // able to forge a boundary and make two different snapshots collide.
    const sneaky = sectionDataSignature(snap([row({ subject: 'a","b' })]));
    const plain = sectionDataSignature(snap([row({ subject: 'ab' })]));
    expect(sneaky).not.toBe(plain);
    // Deterministic: same input twice -> identical string.
    expect(sectionDataSignature(snap([row()]))).toBe(sectionDataSignature(snap([row()])));
  });
});

describe('isFolderInView', () => {
  const folders = [
    { id: 'f-inbox', path: 'INBOX' },
    { id: 'f-sent', path: 'Sent' },
  ];

  // Breaks: arrivals in the open folder stop refreshing the list.
  it('matches the folder the user is looking at', () => {
    expect(isFolderInView(folders, 'f-inbox', 'INBOX')).toBe(true);
  });

  // Breaks: mail landing in Trash/Spam during a sync yanks the open list about.
  it('does not match a different folder', () => {
    expect(isFolderInView(folders, 'f-inbox', 'Sent')).toBe(false);
  });

  // THE REGRESSION this helper exists for. During an initial sync (or after a
  // rebuilt cache) the sync creates folder rows as it discovers them, so the
  // renderer's snapshot has NOT caught up. The old check looked the ARRIVING
  // folder up by path and compared ids — undefined for an unknown folder, so
  // every arrival was dropped and the list sat empty behind a non-zero sidebar
  // count until the user hit refresh. Resolving the SELECTED folder instead
  // cannot go stale that way: it is where selectedFolderId came from.
  it('still matches when the snapshot has not caught up with new folders', () => {
    // 'Sarv Inbox/Promotions' was created by the sync moments ago and is absent
    // from `folders` — the open INBOX must still refresh on its own arrivals.
    expect(isFolderInView(folders, 'f-inbox', 'INBOX')).toBe(true);
    expect(isFolderInView(folders, 'f-inbox', 'Sarv Inbox/Promotions')).toBe(false);
  });

  // Breaks: a virtual folder / no selection is read as "everything is visible"
  // and every arrival re-renders the list.
  it.each([
    ['no selection', null],
    ['an empty selection', ''],
  ])('returns false for %s', (_case, selectedId) => {
    expect(isFolderInView(folders, selectedId as string | null, 'INBOX')).toBe(false);
  });

  // Breaks: a selection pointing at a folder that no longer exists (the row was
  // recreated with a new id) must not match by accident.
  it('returns false when the selected id is not in the snapshot', () => {
    expect(isFolderInView(folders, 'f-gone', 'INBOX')).toBe(false);
  });

  // Breaks: the very first flush, before folders have loaded at all, throws and
  // takes the whole realtime flush down with it.
  it.each([
    ['undefined folders', undefined],
    ['null folders', null],
    ['an empty list', []],
  ])('tolerates %s', (_case, list) => {
    expect(isFolderInView(list as never, 'f-inbox', 'INBOX')).toBe(false);
  });

  // Breaks: an arrival with no folder path matching the selected folder.
  it('returns false without a folder path', () => {
    expect(isFolderInView(folders, 'f-inbox', undefined)).toBe(false);
  });
});

describe('findFolderPathById', () => {
  const folders = [
    { id: 'f-inbox', path: 'INBOX' },
    { id: 'f-sent', path: '[Gmail]/Sent Mail' },
  ];

  // Breaks: the progressive-fill refresh aims at the wrong folder, so the list
  // on screen never reloads while the sync fills the DB.
  it('resolves the selected folder to its path', () => {
    expect(findFolderPathById(folders, 'f-sent')).toBe('[Gmail]/Sent Mail');
  });

  // Breaks: a virtual view ("All Email", "Starred") has no selected folder id —
  // returning something truthy here would send the refresh at a folder branch
  // instead of the virtual one.
  it.each([
    ['no id', null],
    ['an empty id', ''],
    ['an id that is not in the snapshot', 'f-gone'],
  ])('returns null for %s', (_case, id) => {
    expect(findFolderPathById(folders, id as string | null)).toBeNull();
  });

  // Breaks: the first progress tick, before folders have loaded, throws and
  // takes the sync-progress listener down with it.
  it.each([
    ['undefined folders', undefined],
    ['null folders', null],
    ['an empty list', []],
  ])('tolerates %s', (_case, list) => {
    expect(findFolderPathById(list as never, 'f-inbox')).toBeNull();
  });
});

describe('decideSyncProgressRefresh', () => {
  const gate = (lastProcessed: number, lastRefreshAt: number) => ({ lastProcessed, lastRefreshAt });

  // THE REGRESSION this rule exists for: mail used to appear only when the whole
  // sync resolved. The first tick that stored anything must show it immediately,
  // not wait out a throttle window.
  it('refreshes on the first tick that has stored mail', () => {
    expect(decideSyncProgressRefresh({ messagesProcessed: 50 }, gate(0, 0), 10_000)).toEqual({
      refresh: true,
      gate: gate(50, 10_000),
    });
  });

  // Breaks: a batch commit every ~50 messages means ~500 ticks on a 25k first
  // sync — refreshing on each one re-queries and re-renders continuously, and
  // the "progressive fill" becomes a treadmill.
  it('throttles a second refresh inside the window', () => {
    const now = 10_000;
    const held = gate(50, now - (SYNC_PROGRESS_REFRESH_MS - 1));

    // The gate is returned UNCHANGED: swallowing the count here would make the
    // next tick past the window look like standing still and drop it too.
    expect(decideSyncProgressRefresh({ messagesProcessed: 100 }, held, now)).toEqual({
      refresh: false,
      gate: held,
    });
  });

  // Breaks: the throttle never opens again and only the first batch is ever shown.
  it('refreshes again once the window has elapsed', () => {
    const now = 10_000;
    expect(
      decideSyncProgressRefresh({ messagesProcessed: 100 }, gate(50, now - SYNC_PROGRESS_REFRESH_MS), now),
    ).toEqual({ refresh: true, gate: gate(100, now) });
  });

  // Breaks: a flags-only pass, or a folder already up to date, ticks progress
  // without storing a row — reloading the list there is pure cost for the same
  // rows, on the main thread, during the busiest moment of the app's life.
  it('skips a tick that processed nothing new', () => {
    expect(decideSyncProgressRefresh({ messagesProcessed: 50 }, gate(50, 0), 10_000)).toEqual({
      refresh: false,
      gate: gate(50, 0),
    });
  });

  // Breaks: the engine resets its cumulative count to 0 at the start of every
  // sync. The reset itself has stored nothing, so it must not spend a reload —
  // but the gate MUST adopt the lower count, or the next sync's batches would
  // be measured against the previous sync's total and every one of them read as
  // "no progress" until it exceeded it.
  it('adopts a count reset without refreshing for it', () => {
    expect(decideSyncProgressRefresh({ messagesProcessed: 0 }, gate(24_900, 0), 10_000)).toEqual({
      refresh: false,
      gate: gate(0, 0),
    });
  });

  // Breaks: the wasted reload on every renderer load. The engine's first tick of
  // a fresh sync reports 0, and a sentinel below zero would read that as
  // progress and re-query the list before a single row had been stored.
  it('does not refresh for a first tick that has stored nothing', () => {
    expect(decideSyncProgressRefresh({ messagesProcessed: 0 }, gate(0, 0), 10_000).refresh).toBe(false);
  });

  // Breaks: a malformed status (no progress field, a null from an older main
  // process) throws inside the IPC listener and kills every later tick.
  it.each([
    ['a null status', null],
    ['an undefined status', undefined],
    ['a status with no count', {}],
    ['a non-numeric count', { messagesProcessed: 'lots' }],
    ['NaN', { messagesProcessed: Number.NaN }],
  ])('refuses to refresh on %s, and leaves the gate alone', (_case, status) => {
    const held = gate(50, 1_000);
    expect(decideSyncProgressRefresh(status as never, held, 10_000)).toEqual({ refresh: false, gate: held });
  });
});

describe('shouldAdoptSyncFolders', () => {
  const idle = { folderCount: 0, adoptInFlight: false };

  // THE REGRESSION this rule exists for: on a first-run account the renderer
  // listed folders BEFORE the sync wrote them, so the sidebar said "No folders
  // yet", nothing was selected, and the mail list said "Select a folder to view
  // emails" for the WHOLE first sync — under a progress bar counting folders.
  it('adopts the folder list on the first tick that reports one', () => {
    expect(shouldAdoptSyncFolders({ foldersTotal: 6 }, idle)).toBe(true);
  });

  // Breaks: a tick fires every ~10 messages, so re-listing on each one runs a
  // withFiledCounts pass over the DB hundreds of times per sync, on the main
  // thread, during the busiest moment of the app's life.
  it('does not re-adopt once the sidebar already has folders', () => {
    expect(shouldAdoptSyncFolders({ foldersTotal: 6 }, { ...idle, folderCount: 6 })).toBe(false);
  });

  // Breaks: several adoptions in flight at once, each auto-selecting INBOX
  // under the others — a folder switch the user did mid-sync gets yanked back.
  it('does not stack a second adoption while one is still loading', () => {
    expect(shouldAdoptSyncFolders({ foldersTotal: 6 }, { ...idle, adoptInFlight: true })).toBe(false);
  });

  // Breaks: the engine's earliest ticks (connecting, a sync that resolved to no
  // selectable folder) carry no folder count, and adopting there spends a
  // folders:list on a table we already know is empty.
  it('waits for a tick that actually has folders', () => {
    expect(shouldAdoptSyncFolders({ foldersTotal: 0 }, idle)).toBe(false);
  });

  // Breaks: a malformed status (an older main process, a null between syncs)
  // throws inside the IPC listener and kills every later tick — including the
  // progressive fill that shares it.
  it.each([
    ['a null status', null],
    ['an undefined status', undefined],
    ['a status with no total', {}],
    ['a non-numeric total', { foldersTotal: 'six' }],
    ['NaN', { foldersTotal: Number.NaN }],
  ])('refuses to adopt on %s', (_case, status) => {
    expect(shouldAdoptSyncFolders(status as never, idle)).toBe(false);
  });
});

// Breaks: a saved/removed draft never shows in (or leaves) the open Drafts
// list until the next sync — "I closed compose but don't see the draft".
describe('refreshDraftsViews', () => {
  const folders = [
    { id: 'inbox', specialUse: '\\Inbox', path: 'INBOX' },
    { id: 'drafts', specialUse: '\\Drafts', path: 'Drafts' },
  ];

  it('refreshes folder counts and reloads the view when Drafts is open', () => {
    const loadFolders = vi.fn();
    const _reloadCurrentView = vi.fn();
    refreshDraftsViews({ folders, selectedFolderId: 'drafts', loadFolders, _reloadCurrentView });
    expect(loadFolders).toHaveBeenCalledTimes(1);
    expect(_reloadCurrentView).toHaveBeenCalledTimes(1);
  });

  // Breaks: every draft save would reload whatever the user is reading.
  it('only refreshes counts when another folder is open', () => {
    const loadFolders = vi.fn();
    const _reloadCurrentView = vi.fn();
    refreshDraftsViews({ folders, selectedFolderId: 'inbox', loadFolders, _reloadCurrentView });
    expect(loadFolders).toHaveBeenCalledTimes(1);
    expect(_reloadCurrentView).not.toHaveBeenCalled();
  });

  // Breaks: an event arriving before the store is initialised would throw.
  it('tolerates a store with nothing loaded yet', () => {
    expect(() => refreshDraftsViews({})).not.toThrow();
  });
});

// Breaks: providers without SPECIAL-USE (e.g. "[Gmail]/Drafts", "INBOX.Drafts")
// would never get their open Drafts list refreshed.
describe('isDraftsFolder', () => {
  it('recognises the \\Drafts special-use flag and draft-named paths', () => {
    expect(isDraftsFolder({ specialUse: '\\Drafts', path: 'Entwürfe' })).toBe(true);
    expect(isDraftsFolder({ path: 'INBOX.Drafts' })).toBe(true);
    expect(isDraftsFolder({ path: 'INBOX', specialUse: null })).toBe(false);
    expect(isDraftsFolder({})).toBe(false);
  });
});
