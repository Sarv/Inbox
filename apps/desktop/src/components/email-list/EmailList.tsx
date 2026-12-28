import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { Loader2, Filter, X } from 'lucide-react';
import { useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useAppearance } from '../../appearance';
import { classifyFolder, isStarredFolder } from '../../config/folder-mapping';
import { SECTION_FILTER_LABELS, SETTINGS_KEY, DEFAULT_SECTIONS } from '../../config/inbox-types';
import { showActionNotice } from '../../store/action-notice';
import {
  fileConversations, OPEN_SNOOZE_EVENT, removeConversations, rowScope, scopeIds, tickedScope,
  type ActionScope, type RemovalAction, type SnoozeKeyDetail,
} from '../../store/conversation-actions';
import { useEmailStore } from '../../store/email-store';
import { accountDisplayLabel, getEmailsPerPage, getPageSizeForView, isThreadPagedView } from '../../store/helpers';
import {
  ALL_INBOXES, inboxListFolder, inboxProblemInView, isInboxView, listsAllInboxes, sectionDataInScope, showsInboxSections,
} from '../../store/inbox-scope';
import { listedFolderOf } from '../../store/listed-folder';
import { forgetReadRows, openedRows, pickMail } from '../../store/reader-walk';
import { placedSections, type PlacedSection } from '../../store/section-rows';
import {
  clearTicks, isLeftover, leftoversIn, mailPageKey, mailViewKey, setOnScreen, ticksIn, tickOnly, toggleAllTicks, toggleTick, useSelectionStore,
} from '../../store/selection-store';
import { giveReaderTheKeys } from '../../utils/reader-focus';
import { emailMatchesLiveSearchFilter, hasLiveSearchFilterTokens } from '../../utils/search-filter';
import type { SectionData , EmailThread } from '../../utils/thread-utils';
import {
  adjustTotalForFilteredOut, buildThreads, flatListOrder, sectionIsVisible, threadRowCount, threadRowKey, visibleThreadsUnderFilter,
} from '../../utils/thread-utils';
import { tryAgainText } from '../connection-status';
import { SearchBar } from '../SearchBar';
import { Tooltip } from '../Tooltip';

import { entryEmailId, mailViewOf } from './bulk-selection';
import { BulkActionBar } from './BulkActionBar';
import { getCachedCategorySlugs, useCategoryName } from './CategoryBadges';
import { CategoryFilterBar } from './CategoryFilterBar';
import { CompactThreadRow } from './CompactThreadRow';
import { EMPTY_LIST_MESSAGES, emptyListReason } from './empty-list-view';
import { EmptySearch } from './EmptySearch';
import { useEmailListSearch } from './hooks/useEmailListSearch';
import { useSectionAssignment } from './hooks/useSectionAssignment';
import { InboxProblemBar } from './InboxProblemBar';
import { listHeaderTitle } from './list-header-view';
import { ListHeader } from './ListHeader';
import { Paginator } from './Paginator';
import { isRowHovered } from './row-hover';
import { SearchRangeSelect } from './SearchRangeSelect';
import { SearchStatus } from './SearchStatus';
import { SectionList } from './SectionList';
import { selectedAccountIdsOf } from './selection-accounts';
import { ThreadCard } from './ThreadCard';
import type { ThreadActions, ThreadHoverActions, RowUIState } from './types';

const log = createLogger('EmailList');

/** One object for "no ticks", so the memoized rows see no change. */
const NO_TICKS = new Set<string>();
const NO_SECTIONS: readonly PlacedSection[] = [];

/** Where the list was when it last left the screen: its view, how far down, and the row the user was on. */
let leftAt = { view: '', top: 0, row: null as string | null };
const activeRowId = (): string | null => {
  const { selectedEmailId, highlightedEmailId } = useEmailStore.getState();
  return selectedEmailId ?? highlightedEmailId;
};

export function EmailList() {
  // Slice-select with shallow equality so the list only re-renders when one of
  // these specific fields changes — NOT on every unrelated store mutation.
  const {
    emails,
    selectedEmailId,
    highlightedEmailId,
    selectedFolderId,
    selectEmail,
    loadingEmails,
    loadingMoreEmails,
    hasMoreEmails,
    emailsPage,
    emailsTotal,
    goToEmailPage,
    searchResults,
    searchFilter,
    searching,
    searchPage,
    searchHasMore,
    searchTotal,
    goToSearchPage,
    viewingSnoozed,
    viewingAICategory,
    selectedVirtualFolder,
    viewMode,
    syncing,
    syncingFolders,
    syncEmails,
    runBackgroundSyncCycle,
    folders,
    fetchBodiesForVisibleEmails,
    inboxType,
    showImportanceMarkers,
    inboxSections,
    sectionLoading,
    loadMoreSectionEmails,
    viewingSection,
    viewingSectionLabel,
    viewingSectionPageSize,
    openSectionFullPage,
    closeSectionFullPage,
    activeInboxFilter,
    activeInboxFilterLabel,
    setInboxFilter,
    snoozeEmails,
    unsnoozeEmails,
    restoreFromTrash,
    bulkMarkRead,
    bulkMarkStarred,
  } = useEmailStore(
    useShallow((s) => ({
      emails: s.emails,
      selectedEmailId: s.selectedEmailId,
      highlightedEmailId: s.highlightedEmailId,
      selectedFolderId: s.selectedFolderId,
      selectEmail: s.selectEmail,
      loadingEmails: s.loadingEmails,
      loadingMoreEmails: s.loadingMoreEmails,
      hasMoreEmails: s.hasMoreEmails,
      emailsPage: s.emailsPage,
      emailsTotal: s.emailsTotal,
      goToEmailPage: s.goToEmailPage,
      searchResults: s.searchResults,
      searchFilter: s.searchFilter,
      searching: s.searching,
      searchPage: s.searchPage,
      searchHasMore: s.searchHasMore,
      searchTotal: s.searchTotal,
      goToSearchPage: s.goToSearchPage,
      viewingSnoozed: s.viewingSnoozed,
      viewingAICategory: s.viewingAICategory,
      selectedVirtualFolder: s.selectedVirtualFolder,
      viewMode: s.viewMode,
      syncing: s.syncing,
      syncingFolders: s.syncingFolders,
      syncEmails: s.syncEmails,
      runBackgroundSyncCycle: s.runBackgroundSyncCycle,
      folders: s.folders,
      fetchBodiesForVisibleEmails: s.fetchBodiesForVisibleEmails,
      inboxType: s.inboxType,
      showImportanceMarkers: s.showImportanceMarkers,
      inboxSections: s.inboxSections,
      sectionLoading: s.sectionLoading,
      loadMoreSectionEmails: s.loadMoreSectionEmails,
      viewingSection: s.viewingSection,
      viewingSectionLabel: s.viewingSectionLabel,
      viewingSectionPageSize: s.viewingSectionPageSize,
      openSectionFullPage: s.openSectionFullPage,
      closeSectionFullPage: s.closeSectionFullPage,
      activeInboxFilter: s.activeInboxFilter,
      activeInboxFilterLabel: s.activeInboxFilterLabel,
      setInboxFilter: s.setInboxFilter,
      snoozeEmails: s.snoozeEmails,
      unsnoozeEmails: s.unsnoozeEmails,
      restoreFromTrash: s.restoreFromTrash,
      bulkMarkRead: s.bulkMarkRead,
      bulkMarkStarred: s.bulkMarkStarred,
    })),
  );
  const activeAccountId = useEmailStore((s) => s.activeAccountId);
  // Inbox and All Inboxes are one view: the same sections, order, paging and
  // texts. Only whose mail it is differs (store/inbox-scope.ts).
  const isInbox = useEmailStore(isInboxView);
  const inSections = useEmailStore(showsInboxSections);
  // The rows kept from another inbox (or another account's) are not this one's.
  const sectionData = useEmailStore(sectionDataInScope);
  const unreadable = useEmailStore(inboxProblemInView) !== null;
  const listFolder = useEmailStore(inboxListFolder);

  const listRef = useRef<HTMLDivElement>(null);

  // Ticks live in selection-store, where the keys see them too, and count only
  // in the view they were made in.
  const viewKey = useEmailStore(mailViewKey);
  // Another folder, search or page starts at its first mail, not as far down as
  // the one before was. A section that turns its page stays where it is.
  const pageKey = useEmailStore(mailPageKey);
  const shownPage = useRef(pageKey);
  useLayoutEffect(() => {
    if (listRef.current && shownPage.current !== pageKey) listRef.current.scrollTop = 0;
    shownPage.current = pageKey;
  }, [pageKey]);
  // Without a split view an open mail takes the list's place, and the list is
  // built again when it closes: it comes back as far down as it was.
  const cameBackTo = useRef<string | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    const isBack = leftAt.view === viewKey;
    if (isBack) list.scrollTop = leftAt.top;
    cameBackTo.current = isBack ? leftAt.row : null;
    return () => { leftAt = { view: viewKey, top: list.scrollTop, row: activeRowId() }; };
  }, [viewKey]);
  const ticks = useSelectionStore((s) => ticksIn(s, viewKey));
  const leftovers = useSelectionStore((s) => leftoversIn(s, viewKey));
  // Another account, folder, search, filter or page starts with no ticks, also
  // when the user comes back to this one. So does the list when it reopens.
  useEffect(() => clearTicks, [viewKey]);

  // Local UI state
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => {
    try {
      const stored = localStorage.getItem('sarvinbox-collapsed-sections');
      return stored ? new Set(JSON.parse(stored)) : new Set();
    } catch { return new Set(); }
  });
  // Read once for the whole list rather than subscribed to per row: a row is
  // memoized, and a hook inside it would re-render every one of them.
  const { hoverActions: showHoverActions, snippetLines } = useAppearance();
  const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null);
  const [snoozeDropdownThreadId, setSnoozeDropdownThreadId] = useState<string | null>(null);
  const [showViewModeDropdown, setShowViewModeDropdown] = useState(false);
  const [expandedSectionIds, setExpandedSectionIds] = useState<Set<string>>(new Set());
  const [sectionMenuId, setSectionMenuId] = useState<string | null>(null);
  const [hoveredPaginationId, setHoveredPaginationId] = useState<string | null>(null);
  const [countdownTick, setCountdownTick] = useState(0);

  // Search hook
  const {
    localSearchQuery,
    setLocalSearchQuery,
    showAdvancedSearch,
    setShowAdvancedSearch,
    searchFocused,
    setSearchFocused,
    getSearchContext,
    handleSearch,
    handleClearSearch,
    changeSearchRange,
    search,
    searchQuery,
    searchSuggestions,
  } = useEmailListSearch();

  // Check if viewing starred/important folder
  const selectedFolder = folders.find(f => f.id === selectedFolderId);

  // A search over all folders (from Contacts) lists other mail than the folder
  // that is still selected behind it, so the rules of that folder do not apply.
  const listedFolder = useEmailStore(listedFolderOf);
  // All Inboxes has no folder of its own: it is waited for like the INBOX of the account on screen.
  const viewFolder = isInbox ? folders.find(f => f.path === 'INBOX') : selectedFolder;
  // True while this folder's mail is still resolving (global sync or this
  // folder's own sync) — lets empty sections show "checking…" not "none".
  const isViewSyncing = syncing || (viewFolder ? syncingFolders.has(viewFolder.path) : false);
  // Must agree with the main process's emails:list, which lists only starred
  // mail for this same classification — a looser test here hid the real mail of
  // any folder whose name merely contained "starred".
  const viewIsStarred = !!listedFolder && isStarredFolder(listedFolder);
  const isImportantFolder = selectedFolder?.path?.toLowerCase().includes('important') ||
                            selectedFolder?.path?.includes('[Gmail]/Important');
  const isTrashFolder = !!listedFolder && classifyFolder(listedFolder) === 'trash';
  const isSpamFolder = !!listedFolder && classifyFolder(listedFolder) === 'spam';
  const isVirtualImportant = selectedVirtualFolder === 'virtual-important';
  const isImportantView = isImportantFolder || isVirtualImportant;

  // The current view's page size — shared by the header and footer paginators
  // and by the store loaders, so they can never disagree. The tiers live in
  // getPageSizeForView: section 50, "All Email" 100, the account's
  // own standard mailboxes (Sent, Drafts, …) 50, everything else emailsPerPage.
  const listPageSize = viewingSection
    ? viewingSectionPageSize
    : getPageSizeForView({
        virtualFolder: selectedVirtualFolder,
        aiCategory: viewingAICategory,
        snoozed: viewingSnoozed,
        folder: selectedFolder,
      });

  // Mail the reader came through stays in the list beside it, or Newer would have nothing to go back to.
  const readerRows = openedRows();
  // Filter emails
  const displayEmails = useMemo(() => {
    let baseEmails = searchQuery ? searchResults : emails;
    // `viewIsStarred` is about the folder listed: a search that looked beyond the
    // starred folder lists what it found there.
    if (viewIsStarred) {
      baseEmails = baseEmails.filter(email => (email.tags || '').includes('|starred|'));
    }
    // Active search filter with a live state token (is:unread / is:starred):
    // re-check each row against its CURRENT tags so an optimistic action
    // (mark read, unstar) drops the now-non-matching row from the list instantly.
    if (searchQuery && hasLiveSearchFilterTokens(searchFilter)) {
      baseEmails = baseEmails.filter(email => readerRows.has(threadRowKey(email)) || emailMatchesLiveSearchFilter(email, searchFilter!));
    }
    return baseEmails;
  }, [searchQuery, searchResults, emails, viewIsStarred, searchFilter, readerRows]);

  const isSearching = searchQuery && searching;

  const listsSeveralAccounts = useEmailStore(listsAllInboxes);
  const listOrder = useMemo(
    () => flatListOrder({ searchQuery, viewingSnoozed, folders, listsSeveralAccounts }),
    [searchQuery, viewingSnoozed, folders, listsSeveralAccounts],
  );

  // Group emails by thread
  const threads = useMemo(() => buildThreads(displayEmails, listOrder), [displayEmails, listOrder]);

  // The FLAT list re-checks the active quick-filter at render, exactly as both
  // section paths do. Without this, "Filtered: Unread" + mark-as-read left every
  // row sitting there — the rows are fetched by a server query and nothing
  // re-queries until the view reloads, so an optimistic tag change was invisible
  // and the action looked like it had failed. Hits every flat view: any non-INBOX
  // folder, the default inbox type, virtual folders, AI categories and the
  // full-page section view. A search is not narrowed by it: the filter belongs to
  // the list behind the search, and its chip is not on screen meanwhile.
  const shownFilter = searchQuery ? null : activeInboxFilter;
  const flatThreads = useMemo(
    () => visibleThreadsUnderFilter(threads, shownFilter, getCachedCategorySlugs(), selectedEmailId, listFolder, readerRows),
    [threads, shownFilter, selectedEmailId, listFolder, readerRows],
  );

  // Threads the render-time filter re-check just took off screen: take them off
  // the server-side total too, or the paginator reads "30 of 30" above 9 visible
  // rows the moment 21 mails are read in webmail. Same helper as the per-section
  // `droppedPerSection` adjustment below.
  const flatTotal = adjustTotalForFilteredOut(emailsTotal, threads.length - flatThreads.length);
  const visibleSearchTotal = searchQuery
    ? adjustTotalForFilteredOut(searchTotal, threadRowCount(searchResults) - flatThreads.length) : 0;

  // True when the SOURCE paged by conversation — the inbox, the section full-page
  // view and the Starred/Important virtual folders all fetch pageSize THREADS and
  // hand back every message of those threads. The paginator must then label the
  // fixed thread window and count collapsed rows; using the message count is
  // what made Starred read "1-50 of 52" above 15 visible rows.
  const threadPaged = isThreadPagedView({
    section: viewingSection,
    virtualFolder: selectedVirtualFolder,
    aiCategory: viewingAICategory,
    // Snoozed is the same kind of source (a page of conversations, every snoozed
    // message of each) but carries no virtualFolder to recognise it by.
    snoozed: viewingSnoozed,
    folder: selectedFolder,
  });
  const fixedWindow = threadPaged && !viewingAICategory;

  // Section assignment hook
  const { sectionedThreads } = useSectionAssignment({
    threads,
    inboxType,
    inboxSections,
    selectedFolderId: selectedFolderId ?? selectedVirtualFolder,
    isImportantView,
    selectedVirtualFolder: isInbox ? null : selectedVirtualFolder,
    viewFilter: activeInboxFilter,
    selectedEmailId,
    listFolder,
  });

  // Inbox type sections apply to Inbox and All Inboxes — every other view is one flat list
  const useDbSections = inSections && Object.keys(sectionData).length > 0;

  // Which conversation stands in which section, and the totals, are the answer of
  // `placedSections`: the reader's Older and Newer and its "3 of 40" ask the same.
  const placed = useEmailStore((state) => (useDbSections ? placedSections(state) : NO_SECTIONS));
  const dbSectionedThreads = useMemo((): SectionData[] => placed
    // Loading is NOT an exemption: a hide-when-empty section that stays on
    // screen while it loads renders "0" and then disappears when the load
    // resolves empty. See sectionIsVisible.
    .filter(({ section, threads: rows }) => sectionIsVisible({ hideWhenEmpty: !!section.hideWhenEmpty, threadCount: rows.length }))
    .map(({ section, threads: rows, total, hasMore, loading, page, failed }) =>
      ({ section, threads: rows, label: SECTION_FILTER_LABELS[section.filter], total, hasMore, loading, page, failed })), [placed]);

  // Handler for "Show more" per section
  const handleLoadMoreSection = useCallback((sectionId: string) => {
    void loadMoreSectionEmails(sectionId);
  }, [loadMoreSectionEmails]);

  // Gmail: click a section's count → open it as a full paginated page.
  const handleOpenSectionFullPage = useCallback((sectionId: string) => {
    const section = inboxSections.find(s => s.id === sectionId);
    if (!section) return;
    // Full-page view always paginates at SECTION_FULL_PAGE_SIZE (50), regardless
    // of the section's "Show up to" — that only controls the home preview count.
    openSectionFullPage(section.filter, SECTION_FILTER_LABELS[section.filter]);
  }, [inboxSections, openSectionFullPage]);

  // Persist a per-section option (maxItems / hideWhenEmpty) to the SAME store the
  // Settings → Inbox tab uses, then reload it into the live inbox — so the home
  // 3-dot menu and the settings page stay consistent, and it survives relaunch.
  const setSectionOption = useCallback((sectionId: string, option: 'maxItems' | 'hideWhenEmpty', value: number | boolean) => {
    try {
      const stored = localStorage.getItem(SETTINGS_KEY);
      const parsed = stored ? JSON.parse(stored) : {};
      const current: any[] = (parsed.inboxSections && parsed.inboxSections.length > 0)
        ? parsed.inboxSections
        : (DEFAULT_SECTIONS[parsed.inboxType || inboxType] || inboxSections);
      const updated = current.map((s) => (s.id === sectionId ? { ...s, [option]: value } : s));
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...parsed, inboxSections: updated }));
      useEmailStore.getState().reloadInboxSettings();
    } catch (e) { log.error('Could not save a section option', errorDiagnostic(e)); }
  }, [inboxSections, inboxType]);

  const handleSetSectionMaxItems = useCallback((sectionId: string, n: number) => setSectionOption(sectionId, 'maxItems', n), [setSectionOption]);
  const handleToggleSectionHideWhenEmpty = useCallback((sectionId: string) => {
    const cur = inboxSections.find(s => s.id === sectionId)?.hideWhenEmpty ?? false;
    setSectionOption(sectionId, 'hideWhenEmpty', !cur);
  }, [inboxSections, setSectionOption]);
  const handleManageInboxSettings = useCallback(() => {
    document.dispatchEvent(new CustomEvent('sarvinbox:open-settings', { detail: { tab: 'inbox' } }));
  }, []);

  // The exact set of threads currently on screen. Selection + bulk actions MUST
  // operate on this, not on `threads` (built from `displayEmails`): when
  // DB-backed sections are active the rows come from `dbSectionedThreads` (the
  // per-section `sectionData` pool), whose thread objects are built from a
  // different email subset. Filtering `threads` there desyncs the checkbox from
  // the row — e.g. "Select unread" would tick a row shown as read because its
  // `displayEmails` copy had a loaded unread message the pool copy didn't.
  // Mirrors the render branch selection in the list body exactly, and leaves out
  // what is not drawn: collapsed sections, what an action left behind, and every
  // row while the spinner stands in for the list.
  const showsSpinner = loadingEmails || !!isSearching || (loadingMoreEmails && flatThreads.length === 0);
  const visibleThreads = useMemo(() => {
    if (showsSpinner) return [];
    const drawn = (list: EmailThread[]) => list.filter((t) => !isLeftover(t, leftovers));
    const ofSections = (sections: SectionData[]) =>
      drawn(sections.filter((s) => !collapsedSections.has(s.section.id)).flatMap((s) => s.threads));
    if (useDbSections && dbSectionedThreads.length > 0) return ofSections(dbSectionedThreads);
    return inSections && sectionedThreads.length > 0 ? ofSections(sectionedThreads) : drawn(flatThreads);
  }, [useDbSections, dbSectionedThreads, inSections, sectionedThreads, flatThreads, collapsedSections, leftovers, showsSpinner]);

  // The keys walk through, tick and act on exactly these rows.
  useLayoutEffect(() => { setOnScreen(visibleThreads); }, [visibleThreads]);
  useLayoutEffect(() => () => setOnScreen(null), []);

  // Ticked rows the user can see: what the bar counts and every action takes.
  const selectedThreadIds = useMemo(
    () => (ticks.size === 0 ? NO_TICKS : new Set(visibleThreads.filter((t) => ticks.has(t.threadId)).map((t) => t.threadId))),
    [visibleThreads, ticks],
  );

  // Read state of the on-screen selection (drives the smart read/unread toggle).
  const allSelectedAreRead = useMemo(() => {
    if (selectedThreadIds.size === 0) return false;
    return visibleThreads
      .filter(t => selectedThreadIds.has(t.threadId))
      .every(t => !t.hasUnread);
  }, [visibleThreads, selectedThreadIds]);

  // --- Event Handlers ---

  // Thread-row action handlers are wrapped in useCallback so the shared
  // `threadActions` object below stays referentially stable — otherwise the
  // memoized rows would re-render on every parent render.
  const toggleThreadSelection = useCallback((threadId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    toggleTick(threadId);
  }, []);

  // The conversation a row's hover button was used on. The button hands over one
  // representative message id; the action is about the whole row, and which of
  // its messages it touches is `messagesFor`'s answer, as for the toolbar and
  // the keys. Read when clicked, so the memoized rows keep the same handlers.
  const scopeOfRow = useCallback((emailId: string): ActionScope | null => {
    const thread = useSelectionStore.getState().onScreen?.find(
      (t) => t.badgeEmailId === emailId || t.emails.some((e) => e.id === emailId),
    );
    return thread ? rowScope(thread) : null;
  }, []);

  const removeRow = useCallback((action: RemovalAction, emailId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const scope = scopeOfRow(emailId);
    if (scope) removeConversations(action, scope);
  }, [scopeOfRow]);

  const toggleStar = useCallback((emailId: string, currentlyStarred: boolean, e: React.MouseEvent) => {
    e.stopPropagation();
    // Star the conversation's LATEST message, unstar every copy — the same rule
    // as the bulk toolbar (one state update + one IMAP call either way).
    const scope = scopeOfRow(emailId);
    if (scope) bulkMarkStarred(scopeIds(currentlyStarred ? 'unstar' : 'star', scope), !currentlyStarred);
  }, [bulkMarkStarred, scopeOfRow]);

  const handleArchive = useCallback((emailId: string, e: React.MouseEvent) => removeRow('archive', emailId, e), [removeRow]);

  const handleDelete = useCallback((emailId: string, e: React.MouseEvent) => removeRow('delete', emailId, e), [removeRow]);

  // Back to the Inbox from Trash (drops the Trash tag, adds INBOX, and moves the
  // messages on the server): only what is in Trash. False: there was nothing to do.
  const restoreFrom = useCallback((scope: ActionScope | null): boolean => {
    const ids = scope ? scopeIds('restore', scope) : [];
    if (ids.length === 0) return false;
    void restoreFromTrash(ids).then((restored) => {
      const failed = ids.length - restored.length;
      if (failed > 0) {
        showActionNotice(`Could not restore ${failed} message${failed === 1 ? '' : 's'}. ${failed === 1 ? 'It remains' : 'They remain'} in Trash. ${tryAgainText(useEmailStore.getState().connectionStatus)}`);
      }
    }).catch(() => {
      showActionNotice(`Could not restore the messages. They remain in Trash. ${tryAgainText(useEmailStore.getState().connectionStatus)}`);
    });
    return true;
  }, [restoreFromTrash]);

  const handleRestore = useCallback((emailId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    restoreFrom(scopeOfRow(emailId));
  }, [restoreFrom, scopeOfRow]);

  const handleToggleRead = useCallback(async (emailId: string, isRead: boolean, e: React.MouseEvent) => {
    e.stopPropagation();
    // One state update + one coalesced IMAP bulkAction.
    const scope = scopeOfRow(emailId);
    if (scope) bulkMarkRead(scopeIds(isRead ? 'unread' : 'read', scope), !isRead);
  }, [bulkMarkRead, scopeOfRow]);

  const handleSnooze = useCallback(async (emailId: string, snoozeUntil: number) => {
    setSnoozeDropdownThreadId(null);
    const scope = scopeOfRow(emailId);
    if (scope) await snoozeEmails(scopeIds('snooze', scope), snoozeUntil);
  }, [snoozeEmails, scopeOfRow]);

  const handleUnsnooze = useCallback(async (emailId: string) => {
    const scope = scopeOfRow(emailId);
    if (scope) await unsnoozeEmails(scopeIds('unsnooze', scope));
  }, [unsnoozeEmails, scopeOfRow]);

  const handleThreadClick = useCallback((thread: EmailThread) => {
    pickMail(() => selectEmail(entryEmailId(thread, mailViewOf(useEmailStore.getState()))));
    // Beside the list, and open already: a second click on its row took the keys from it.
    giveReaderTheKeys();
  }, [selectEmail]);

  // Gmail-style select-by-state. Read = thread fully read (no unread message);
  // Starred/Unstarred use the thread-level star aggregate.
  const selectThreadsBy = (kind: 'all' | 'none' | 'read' | 'unread' | 'starred' | 'unstarred') => {
    const match: Record<typeof kind, (t: EmailThread) => boolean> = {
      all: () => true,
      none: () => false,
      read: (t) => !t.hasUnread,
      unread: (t) => t.hasUnread,
      starred: (t) => t.isStarred,
      unstarred: (t) => !t.isStarred,
    };
    tickOnly(visibleThreads.filter(match[kind]).map(t => t.threadId));
  };

  const handleRefresh = () => {
    if (syncing) return;
    // Asked for the list as it is now: only the open mail keeps its place in it.
    forgetReadRows();
    // In All Inboxes, refresh must sync EVERY account (active + background) and
    // re-merge — not just the active one. runBackgroundSyncCycle syncs the
    // non-active accounts (and refreshes the unified list); syncEmails covers
    // the active account.
    if (selectedVirtualFolder === ALL_INBOXES) {
      syncEmails();
      void runBackgroundSyncCycle();
    } else {
      syncEmails();
    }
  };

  // --- Bulk Action Handlers ---

  // Each acts on the ticked rows. They are unticked once they are gone: with
  // nothing to do, or after "Cancel", the ticks stay for another choice.
  const removeTicked = (action: RemovalAction) => {
    const scope = tickedScope();
    if (scope) removeConversations(action, scope);
  };

  const handleBulkArchive = () => removeTicked('archive');
  const handleBulkDelete = () => removeTicked('delete');
  const handleBulkMoveToSpam = () => removeTicked('spam');

  const handleBulkMarkRead = (read: boolean) => {
    const scope = tickedScope();
    if (scope) bulkMarkRead(scopeIds(read ? 'read' : 'unread', scope), read);
    clearTicks();
  };

  const handleBulkMarkStarred = (starred: boolean) => {
    const scope = tickedScope();
    if (scope) bulkMarkStarred(scopeIds(starred ? 'star' : 'unstar', scope), starred);
    clearTicks();
  };

  // Restore the selection to Inbox from Trash/Spam (from Spam it is the benign
  // `notspam` op: drops the source-folder tag, adds INBOX, and IMAP-moves the messages).
  const handleBulkMoveToInbox = () => {
    if (!isTrashFolder) { removeTicked('notspam'); return; }
    if (restoreFrom(tickedScope())) clearTicks();
  };

  const handleBulkMove = (folderId: string) => {
    const scope = tickedScope();
    if (scope) fileConversations('move', scope, folderId);
  };

  const handleBulkCopy = (folderId: string) => {
    // Copy leaves the originals in view — keep the selection so the user can act again.
    const scope = tickedScope();
    if (scope) fileConversations('copy', scope, folderId);
  };

  const handleBulkSnooze = async (snoozeUntil: number) => {
    const scope = tickedScope();
    clearTicks();
    if (scope) await snoozeEmails(scopeIds('snooze', scope), snoozeUntil);
  };

  const toggleSectionCollapse = (sectionId: string) => {
    setCollapsedSections(prev => {
      const newSet = new Set(prev);
      if (newSet.has(sectionId)) {
        newSet.delete(sectionId);
      } else {
        newSet.add(sectionId);
      }
      try { localStorage.setItem('sarvinbox-collapsed-sections', JSON.stringify([...newSet])); } catch {}
      return newSet;
    });
  };

  const toggleSectionExpansion = (sectionId: string) => {
    setExpandedSectionIds(prev => {
      const newSet = new Set(prev);
      if (newSet.has(sectionId)) {
        newSet.delete(sectionId);
      } else {
        newSet.add(sectionId);
      }
      return newSet;
    });
    setSectionMenuId(null);
  };

  // --- Effects ---

  // The snooze key on the highlighted row opens that row's menu. Ticked rows
  // open the bar's, and an open email the reader's (see SnoozeKeyDetail).
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<SnoozeKeyDetail>).detail;
      if (detail?.kind === 'highlighted') setSnoozeDropdownThreadId(detail.threadId);
    };
    document.addEventListener(OPEN_SNOOZE_EVENT, handler);
    return () => document.removeEventListener(OPEN_SNOOZE_EVENT, handler);
  }, []);

  // Auto-scroll list to the active email when selection changes (important for split view after delete/archive).
  // Not to the row it was left on: the list is back where it was, and that is where the user looks.
  useEffect(() => {
    const activeId = selectedEmailId || highlightedEmailId;
    const leftRow = cameBackTo.current;
    cameBackTo.current = null;
    if (!activeId || activeId === leftRow) return;
    const thread = threadsRef.current.find(t => t.emails.some(e => e.id === activeId));
    if (thread) {
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-thread-id="${thread.threadId}"]`);
        el?.scrollIntoView({ block: 'nearest' });
      });
    }
  }, [selectedEmailId, highlightedEmailId, viewMode]);

  // Background body loading for visible emails
  useEffect(() => {
    const emailsToLoad = searchQuery ? searchResults : emails;
    if (emailsToLoad.length === 0 || loadingEmails) return;

    const emailIds = emailsToLoad
      .slice(0, 20)
      // Prefetch bodies only for rows with NO body anywhere — not loaded in the
      // store (rawBody) AND not present in the DB (hasBody). List rows now omit
      // the heavy rawBody, so gate on hasBody too, else we'd re-fetch every
      // visible row whose body is already stored.
      .filter(email => !email.rawBody && !email.hasBody)
      .map(email => email.id);

    if (emailIds.length === 0) return;

    const timer = setTimeout(() => {
      log.info(`Background loading bodies for ${emailIds.length} emails`);
      fetchBodiesForVisibleEmails(emailIds);
    }, 500);

    return () => clearTimeout(timer);
  }, [emails, searchResults, searchQuery, loadingEmails, fetchBodiesForVisibleEmails]);

  // Countdown timer for snoozed view — tick every 60s to update countdowns
  useEffect(() => {
    if (!viewingSnoozed) return;
    const id = setInterval(() => setCountdownTick(t => t + 1), 60_000);
    return () => clearInterval(id);
  }, [viewingSnoozed]);

  // Infinite scroll is replaced by Gmail-style discrete pagination (the Paginator
  // footer for the flat view, per-section prev/next for the sectioned inbox), so
  // scrolling no longer auto-loads and the DOM stays bounded to one page. Kept as
  // a no-op so the existing onScroll wiring doesn't need to change.
  const handleScroll = useCallback(() => {}, []);

  // --- Assemble props objects ---

  // Stable references for the props passed to every row. `threadUIState`
  // intentionally omits the per-row hover/snooze ids — those are passed to each
  // row as booleans (see renderEmailThread) so hovering one row does not change
  // this shared object and re-render every memoized sibling.
  const threadActions = useMemo<ThreadActions>(() => ({
    onThreadClick: handleThreadClick,
    onToggleSelection: toggleThreadSelection,
    onToggleStar: toggleStar,
    onArchive: handleArchive,
    onDelete: handleDelete,
    onRestore: isTrashFolder ? handleRestore : undefined,
    onToggleRead: handleToggleRead,
    onSnooze: handleSnooze,
    onUnsnooze: handleUnsnooze,
  }), [handleThreadClick, toggleThreadSelection, toggleStar, handleArchive, handleDelete, isTrashFolder, handleRestore, handleToggleRead, handleSnooze, handleUnsnooze]);

  const threadUIState = useMemo<RowUIState>(() => ({
    selectedEmailId,
    highlightedEmailId,
    selectedThreadIds,
    showImportanceMarkers,
    viewingSnoozed,
    countdownTick,
  }), [selectedEmailId, highlightedEmailId, selectedThreadIds, showImportanceMarkers, viewingSnoozed, countdownTick]);

  const threadHoverActions = useMemo<ThreadHoverActions>(() => ({
    setHoveredThreadId,
    setSnoozeDropdownThreadId,
  }), [setHoveredThreadId, setSnoozeDropdownThreadId]);

  // Unified "All Inboxes": map accountId -> { color, label } so each row can show
  // a per-account dot. Empty/unused in every other view.
  // ── The one top bar ─────────────────────────────────────────────────────
  // Every listing gets a title + pager at the top; the footer pager stays as the
  // second copy. Previously only the section / AI-category views
  // hand-rolled a bar, so a plain folder (Sent, a user folder) had none — you
  // could only page from the bottom of the list. The sectioned inbox is the one
  // view without one: each section there carries its own pager.
  const categoryName = useCategoryName(viewingAICategory);
  const listHeader = useMemo(() => {
    if (useDbSections) return null;
    const title = listHeaderTitle({
      sectionLabel: viewingSection ? viewingSectionLabel : null,
      searching: !!searchQuery,
      aiCategory: viewingAICategory,
      aiCategoryName: categoryName,
      snoozed: viewingSnoozed,
      virtualFolder: selectedVirtualFolder,
      folder: selectedFolder,
      folders,
    });
    if (title === null) return null;
    if (searchQuery) {
      // Search pages and counts matching conversations, including every
      // matching message of each conversation in the loaded page.
      return {
        title, page: searchPage, pageSize: getEmailsPerPage(), count: flatThreads.length,
        total: visibleSearchTotal, hasMore: searchHasMore, loading: searching,
        onGoToPage: goToSearchPage, fixedWindow: false,
        onBack: undefined as (() => void) | undefined, backLabel: undefined as string | undefined,
      };
    }
    return {
      title,
      onBack: viewingSection ? () => closeSectionFullPage() : undefined,
      backLabel: viewingSection ? 'Back to inbox' : undefined,
      page: emailsPage,
      pageSize: listPageSize,
      // A thread-paged view fetches pageSize THREADS per page, so its label must
      // follow the window, not the collapsed on-screen row count.
      count: threadPaged ? flatThreads.length : displayEmails.length,
      total: flatTotal,
      hasMore: hasMoreEmails,
      loading: loadingMoreEmails,
      onGoToPage: goToEmailPage,
      fixedWindow,
    };
  }, [useDbSections, viewingSection, viewingSectionLabel, searchQuery, viewingAICategory, categoryName, viewingSnoozed,
      selectedVirtualFolder, selectedFolder, folders, searchPage, searchHasMore,
      searching, goToSearchPage, closeSectionFullPage, emailsPage, listPageSize, flatThreads.length,
      displayEmails.length, flatTotal, hasMoreEmails, loadingMoreEmails, goToEmailPage, threadPaged, fixedWindow, visibleSearchTotal]);

  const accounts = useEmailStore((s) => s.accounts);
  const accountMetaById = useMemo(
    () => Object.fromEntries(accounts.map((a) => [a.id, { color: a.color, label: accountDisplayLabel(accounts, a.id) }])),
    [accounts],
  );

  // Choose render function based on view mode. The per-row hover/snooze flags
  // are computed here (not read from the shared uiState inside the row) so a
  // hover change only invalidates the one affected row, not all of them.
  const renderEmailThread = (thread: EmailThread) => {
    if (isLeftover(thread, leftovers)) return null;
    // Hover actions are a preference (Appearance -> Layout) — see row-hover.ts.
    const isHovered = isRowHovered(showHoverActions, hoveredThreadId, thread.threadId);
    const showSnoozeDropdown = snoozeDropdownThreadId === thread.threadId;
    const meta = listsSeveralAccounts ? accountMetaById[thread.latestEmail.accountId ?? ''] : undefined;
    const rowProps = {
      thread,
      actions: threadActions,
      uiState: threadUIState,
      hoverActions: threadHoverActions,
      isHovered,
      showSnoozeDropdown,
      snippetLines,
      accountColor: meta?.color,
      accountLabel: meta?.label,
    };
    // thread.threadId is already unique per row (buildThreads keys unified rows by
    // account + thread), so it's a safe React key even for dual-delivered copies.
    if (viewMode === 'no-split') {
      return <CompactThreadRow key={thread.threadId} {...rowProps} />;
    }
    return <ThreadCard key={thread.threadId} {...rowProps} />;
  };

  // Get list width based on view mode
  const getListWidth = () => {
    switch (viewMode) {
      case 'no-split':
        return 'flex-1';
      case 'horizontal':
        return 'w-full h-full';
      case 'vertical':
      default:
        return 'split-list'; // split-view.css
    }
  };

  // Escape in the search box clears the search, or leaves the box when it is
  // empty. It stops here: the global Escape would also close the open email.
  const handleSearchBoxEscape = (e: React.KeyboardEvent) => {
    if (e.key !== 'Escape' || !(e.target as Element).matches('form input')) return;
    e.preventDefault();
    if (localSearchQuery || searchQuery) handleClearSearch();
    else (e.target as HTMLElement).blur();
  };

  // --- Main inbox ---

  return (
    <div onKeyDown={handleSearchBoxEscape} className={`${getListWidth()} flex flex-col bg-background h-full min-w-0 overflow-hidden`}>
      {/* Search Bar — always on top */}
      <SearchBar
        placeholder="Search emails..."
        localSearchQuery={localSearchQuery}
        setLocalSearchQuery={setLocalSearchQuery}
        onSearch={handleSearch}
        onClear={handleClearSearch}
        showClearButton={!!searchQuery}
        searchFocused={searchFocused}
        setSearchFocused={setSearchFocused}
        showAdvancedSearch={showAdvancedSearch}
        setShowAdvancedSearch={setShowAdvancedSearch}
        getSearchContext={getSearchContext}
        search={search}
        viewMode={viewMode}
        initialQuery={localSearchQuery}
        searchSuggestions={searchSuggestions}
        trailing={<SearchRangeSelect onChange={changeSearchRange} />}
        below={searchQuery ? (
          <SearchStatus onClear={handleClearSearch} />
        ) : activeInboxFilter ? (
          <div className="mt-2 flex items-center gap-2 flex-wrap">
            {/* Quick-filter narrows the sectioned inbox (not a text search) — the
                same highlighted chip so it's clear a filter is on while paging. */}
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-600 dark:text-amber-400">
              <Filter className="h-3 w-3 shrink-0" />
              <span className="max-w-[240px] truncate">Filtered: {activeInboxFilterLabel}</span>
              <Tooltip content="Clear filter" delayMs={40}>
                <button
                  type="button"
                  onClick={() => setInboxFilter(null)}
                  aria-label="Clear filter"
                  className="ml-0.5 rounded-full p-0.5 hover:bg-amber-500/20 transition-colors"
                >
                  <X className="h-3 w-3" />
                </button>
              </Tooltip>
            </span>
          </div>
        ) : undefined}
      />

      {/* Bulk Action Bar — all view modes */}
      <BulkActionBar
        selectedCount={selectedThreadIds.size}
        totalCount={visibleThreads.length}
        syncing={syncing}
        hasSelection={selectedThreadIds.size > 0}
        allSelectedAreRead={allSelectedAreRead}
        showViewModeDropdown={showViewModeDropdown}
        setShowViewModeDropdown={setShowViewModeDropdown}
        onSelectAll={toggleAllTicks}
        onSelectBy={selectThreadsBy}
        onRefresh={handleRefresh}
        onBulkArchive={handleBulkArchive}
        onBulkDelete={handleBulkDelete}
        onBulkMarkRead={handleBulkMarkRead}
        onBulkMarkStarred={handleBulkMarkStarred}
        onBulkMoveToSpam={handleBulkMoveToSpam}
        onBulkSnooze={handleBulkSnooze}
        onBulkMoveToInbox={handleBulkMoveToInbox}
        onBulkMove={handleBulkMove}
        onBulkCopy={handleBulkCopy}
        isTrashView={isTrashFolder}
        isSpamView={isSpamFolder}
        selectedAccountIds={selectedAccountIdsOf(visibleThreads, selectedThreadIds, activeAccountId)}
      />

      {/* Category Filter Pills */}
      <CategoryFilterBar />

      {/* Email List */}
      <div
        ref={listRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto overflow-x-hidden"
      >
        {/* The one top bar every listing wears (title + pager). Rendered above
            the loading/empty/populated switch so the pager stays reachable even
            when the current page is momentarily empty (recover via prev/next). */}
        {listHeader && (
          <ListHeader
            title={listHeader.title}
            onBack={listHeader.onBack}
            backLabel={listHeader.backLabel}
            page={listHeader.page}
            pageSize={listHeader.pageSize}
            count={listHeader.count}
            total={listHeader.total}
            hasMore={listHeader.hasMore}
            loading={listHeader.loading}
            onGoToPage={listHeader.onGoToPage}
            fixedWindow={listHeader.fixedWindow}
          />
        )}
        {/* Mail that could not be read is said here, never shown as "nothing there". */}
        <InboxProblemBar />
        {showsSpinner ? (
          <div className="flex items-center justify-center p-8">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : !selectedFolderId && !searchQuery && !viewingSnoozed && !selectedVirtualFolder && !viewingAICategory ? (
          <div className="p-8 text-center text-muted-foreground text-sm">
            Select a folder to view emails
          </div>
        ) : flatThreads.length === 0 && !(useDbSections && dbSectionedThreads.length > 0) ? unreadable ? null : (
          // `threads` derives from the FLAT `emails` array. On return to the
          // sectioned INBOX, selectFolder clears `emails: []` but keeps the
          // cached `sectionData` (for instant stale sections) — so this guard
          // must NOT fire while the sectioned view still has data, or the list
          // flashes "No emails in this folder" until loadAllSections refills
          // `emails` (the reported empty-then-populated flicker).
          <div className="p-8 text-center text-muted-foreground text-sm">
            {(() => {
              // `isViewSyncing` (global sync OR this folder's own sync), not a
              // second `syncingFolders.has(...)` lookup: the FIRST sync of an
              // account runs through `syncEmails`, which never touches
              // `syncingFolders` — so a never-synced INBOX read "No emails in
              // this folder" for the whole of it, exactly when the mail was on
              // its way. Same folder record the rest of the view resolves from.
              const reason = emptyListReason({
                syncing: isViewSyncing,
                neverSynced: !!viewFolder && !viewFolder.lastSyncTime,
                searching: !!searchQuery,
                snoozed: viewingSnoozed,
                aiCategory: viewingAICategory,
              });
              if (reason === 'syncing') {
                return (
                  <div className="flex items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Syncing emails...</span>
                  </div>
                );
              }
              if (reason === 'no-results') {
                return <EmptySearch onChangeRange={changeSearchRange} onRetry={() => { void search(searchQuery, getSearchContext()); }} />;
              }
              return EMPTY_LIST_MESSAGES[reason];
            })()}
          </div>
        ) : (
          <div>
            {/* DB-backed section view */}
            {useDbSections && dbSectionedThreads.length > 0 ? (
              <SectionList
                sections={dbSectionedThreads}
                collapsedSections={collapsedSections}
                expandedSectionIds={expandedSectionIds}
                sectionMenuId={sectionMenuId}
                hoveredPaginationId={hoveredPaginationId}
                displayEmailsCount={searchQuery ? displayEmails.length : (viewFolder?.totalCount || displayEmails.length)}
                renderThread={renderEmailThread}
                onToggleCollapse={toggleSectionCollapse}
                onToggleExpansion={toggleSectionExpansion}
                onSetSectionMenuId={setSectionMenuId}
                onSetHoveredPaginationId={setHoveredPaginationId}
                onLoadMoreSection={handleLoadMoreSection}
                onOpenSectionFullPage={handleOpenSectionFullPage}
                onSetSectionMaxItems={handleSetSectionMaxItems}
                onToggleSectionHideWhenEmpty={handleToggleSectionHideWhenEmpty}
                onManageInboxSettings={handleManageInboxSettings}
                sectionLoadingSet={sectionLoading}
                isSyncing={isViewSyncing}
              />
            ) : !inSections || sectionedThreads.length === 0 ? (
              /* Default flat list view (also used for search, AI category pills + full-page section) */
              flatThreads.map((thread) => renderEmailThread(thread))
            ) : (
              /* Client-side section fallback */
              <SectionList
                sections={sectionedThreads}
                collapsedSections={collapsedSections}
                expandedSectionIds={expandedSectionIds}
                sectionMenuId={sectionMenuId}
                hoveredPaginationId={hoveredPaginationId}
                displayEmailsCount={searchQuery ? displayEmails.length : (viewFolder?.totalCount || displayEmails.length)}
                renderThread={renderEmailThread}
                onToggleCollapse={toggleSectionCollapse}
                onToggleExpansion={toggleSectionExpansion}
                onSetSectionMenuId={setSectionMenuId}
                onSetHoveredPaginationId={setHoveredPaginationId}
                isSyncing={isViewSyncing}
              />
            )}

            {/* Gmail-style paginator for the flat / AI-category views.
                Discrete pages REPLACE the rows, so the DOM stays bounded to one
                page. (The sectioned inbox paginates per section — see SectionList.) */}
            {!useDbSections && searchQuery && (
              /* Search uses the same conversation count in both paginators. */
              <Paginator
                page={searchPage}
                pageSize={getEmailsPerPage()}
                count={flatThreads.length}
                total={visibleSearchTotal}
                hasMore={searchHasMore}
                loading={searching}
                onGoToPage={goToSearchPage}
              />
            )}
            {!useDbSections && !searchQuery && (
              <Paginator
                page={emailsPage}
                pageSize={listPageSize}
                count={threadPaged ? flatThreads.length : displayEmails.length}
                total={flatTotal}
                hasMore={hasMoreEmails}
                loading={loadingMoreEmails}
                onGoToPage={goToEmailPage}
                fixedWindow={fixedWindow}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
