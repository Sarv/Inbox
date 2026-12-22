import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { setFieldNamesForLog } from '@sarvinbox/core/log-text';
import { createLogger } from '@sarvinbox/core/logger';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';

import { shouldAutoEscalateToServer, describeServerSearchResult, hasServerSearchableParsedQuery, needsFullQuerySearch } from '../../components/server-search';
import { INBOX_QUICK_FILTERS } from '../../config/search-suggestions';
import { isAIAssistEnabled } from '../../services/agent-settings';
import { isSignatureDetectionEnabled, detectSignature, getDefaultProvider, getAIHealth, parseSearchQuery, isAISearchEnabled } from '../../services/ai-service';
import { threadRowCount } from '../../utils/thread-utils';
import { categoryViewQuery, countCategoryView, pageCategoryView } from '../category-view-query';
import { getMaxAIProcessingEmails, getEmailsPerPage, getPageSizeForView, SECTION_FULL_PAGE_SIZE, fetchAICategoryTotal } from '../helpers';
import type { EmailStore, SearchAISlice, SliceCreator } from '../types';

// What the user searches for and what the AI made of it are their own words:
// these lines say which fields a search used and whether one is on, never the
// text (the renderer forwards info/warn/error to app.log, release included).
const log = createLogger('SearchStore');

// The parsed query + context of the ACTIVE search, kept so goToSearchPage can
// re-fetch any page without re-parsing (and without threading them through the
// UI). Module-scoped — there is a single store instance.
let activeSearchParsed: any = null;
let activeSearchContext: { folderId?: string; aiCategory?: string } | null = null;
let searchRequestSeq = 0;

function searchViewKey(state: EmailStore): string {
  return JSON.stringify([
    state.activeAccountId, state.selectedFolderId, state.selectedVirtualFolder,
    state.viewingAICategory, state.searchQuery,
  ]);
}

function searchStaleCheck(get: () => EmailStore): () => boolean {
  const viewKey = searchViewKey(get());
  const parsed = activeSearchParsed;
  const context = activeSearchContext;
  const sequence = searchRequestSeq;
  return () => sequence !== searchRequestSeq || searchViewKey(get()) !== viewKey
    || activeSearchParsed !== parsed || activeSearchContext !== context;
}

function searchTotalPatch(state: EmailStore, total: number) {
  return {
    searchTotal: total,
    searchHasMore: state.searchPage * getEmailsPerPage() + threadRowCount(state.searchResults) < total,
  };
}

export const createSearchAISlice: SliceCreator<SearchAISlice> = (set, get) => ({
  searchQuery: '',
  searchResults: [],
  searching: false,
  searchInterpretation: null,
  searchSuggestions: [],
  searchFilter: null,
  // Discrete pagination for search results (same pattern as the folder list):
  // one page of getEmailsPerPage() matching conversations at a time, retaining
  // every matching message of those conversations.
  searchPage: 0,
  searchHasMore: false,
  // True total of matching conversations across the whole mailbox, rather than
  // the loaded page — the paginator's "of N". 0 = unknown, where
  // prev/next falls back to searchHasMore.
  searchTotal: 0,
  searchingServer: false,
  serverSearchRan: false,
  serverSearchStatus: null,

  activeInboxFilter: null,
  activeInboxFilterLabel: null,

  viewingAICategory: null,
  viewingSection: null,
  viewingSectionLabel: null,
  viewingSectionPageSize: 25,
  aiBoxActiveTab: 'dashboard',
  aiProcessing: false,
  aiProcessingProgress: null,
  aiProcessingError: null,
  aiCategoryCountsLastUpdate: 0,

  // Single source for "the category badge counts are stale, refetch now". The
  // badges (CategoryFilterBar) count unread-per-category from the DB and only
  // refetch when this timestamp changes (or on their 30s poll). Any action
  // that changes what that query sees — read state, the |important| category
  // tag, or folder membership (delete/archive/spam) — calls this AFTER its DB
  // write persists so the badge updates immediately instead of lagging.
  refreshCategoryCounts: () => set({ aiCategoryCountsLastUpdate: Date.now() }),

  search: async (query, context) => {
    const sequence = ++searchRequestSeq;
    if (!query.trim()) {
      activeSearchParsed = null;
      activeSearchContext = null;
      set({ searchQuery: '', searchResults: [], searching: false, searchInterpretation: null, searchFilter: null, searchPage: 0, searchHasMore: false, searchTotal: 0, searchingServer: false, serverSearchRan: false, serverSearchStatus: null });
      return;
    }

    // A bare quick-filter (is:unread / is:read / is:starred / has:attachment /
    // is:unlabelled) doesn't run a flat search — it just narrows the EXISTING
    // sectioned inbox and paginates within it. Only route here when the current
    // view actually renders DB sections; otherwise fall through to a text search.
    const quickFilter = INBOX_QUICK_FILTERS[query.trim()];
    if (quickFilter) {
      const s = get();
      const isInbox = s.folders.find((f) => f.id === s.selectedFolderId)?.path === 'INBOX';
      const sectioned = s.inboxType !== 'default' && s.inboxSections.length > 0;
      const eligible = sectioned && s.selectedVirtualFolder !== 'virtual-unified'
        && !s.viewingAICategory && (isInbox || s.selectedVirtualFolder === 'virtual-all');
      if (eligible) {
        await get().setInboxFilter(quickFilter.filter, quickFilter.label);
        return;
      }
    }

    // A new query starts fresh: clear any prior server-search status so the chip
    // and the auto-escalation gate don't carry over from the last search.
    set({ searching: true, searchQuery: query, searchInterpretation: null, searchPage: 0, searchingServer: false, serverSearchRan: false, serverSearchStatus: null });

    // The same text in another category/account is a different search.
    const viewKey = searchViewKey(get());
    const isStale = () => sequence !== searchRequestSeq || searchViewKey(get()) !== viewKey;

    try {
      const useAISearch = !context?.skipAI && isAISearchEnabled() && getDefaultProvider();
      // Whether a folder and a category narrow it, never which: a custom
      // category's slug is made from the name the user gave it.
      log.info(
        `${useAISearch ? 'AI-powered' : 'fast'} search folder=${context?.folderId ? 'set' : 'all'}`
        + ` aiCategory=${context?.aiCategory ? 'set' : 'none'} skipAI=${!!context?.skipAI}`,
      );

      const aiResult = await parseSearchQuery(query);
      // Field NAMES and the confidence only: the values (and the interpretation
      // sentence) restate what the user typed, and a model may put text where
      // the confidence number belongs.
      const confidence = typeof aiResult.confidence === 'number' ? aiResult.confidence : 'other';
      log.info(`parsed query fields=${setFieldNamesForLog(aiResult.query)} confidence=${confidence}`);
      if (isStale()) return;

      // Stash the parsed query + context so goToSearchPage can re-fetch any page
      // without re-parsing. Persist the predicate for the live state-token recheck.
      activeSearchParsed = aiResult.query;
      activeSearchContext = context ?? null;
      set({ searchInterpretation: aiResult.interpretation, searchFilter: aiResult.query, searchTotal: 0 });

      await get()._loadSearchPage(0, query);

      // True total for the paginator "of N" — one COUNT over the whole mailbox
      // (single-account path only; All Inboxes stays hasMore-gated). Fetched once
      // per new search, reused across pages.
      if (get().selectedVirtualFolder !== 'virtual-unified' && !isStale()) {
        try {
          const c = await window.electronAPI.ai.searchCount({ ...aiResult.query, folderId: context?.folderId, aiCategory: context?.aiCategory } as any);
          if (c?.success && typeof c.data === 'number' && !isStale()) set(searchTotalPatch(get(), c.data));
        } catch { /* leave total unknown → hasMore-gated */ }
      }

      // Local-first escalation: when the local index came back thin for a query
      // the server can actually search (text/header/date), quietly run a server
      // search so mail that isn't downloaded yet still surfaces. Conservative —
      // first page only, once per query; the explicit button forces it anytime.
      if (!isStale() && shouldAutoEscalateToServer({
        hasServerSearchableTerms: hasServerSearchableParsedQuery(aiResult.query),
        localResultCount: threadRowCount(get().searchResults),
        pageSize: getEmailsPerPage(),
        page: 0,
        alreadyRanServer: get().serverSearchRan,
        isUnifiedView: get().selectedVirtualFolder === 'virtual-unified',
      })) {
        await get()._runServerSearch(query, false);
      }
    } catch (error) {
      // A search failure can quote the query (an FTS syntax error names its terms).
      log.error('search failed, falling back to a plain text search', errorDiagnostic(error));
      try {
        const result = await window.electronAPI.emails.search(query);
        if (result.success && result.data && !isStale()) {
          set({ searchResults: result.data, searchPage: 0, searchHasMore: false });
        }
      } catch {
        // Ignore fallback error
      }
    } finally {
      // Folder navigation can also clear the query without starting a search.
      if (!isStale() || !get().searchQuery) set({ searching: false });
    }
  },

  // Jump to a discrete page of the CURRENT search (Gmail-style prev/next), so a
  // filter matching thousands of mails pages through them all in getEmailsPerPage
  // chunks rather than being capped. Reuses the stashed parsed query + context.
  goToSearchPage: async (page) => {
    const query = get().searchQuery;
    if (!query || !activeSearchParsed) return;
    const isStale = searchStaleCheck(get);
    const needCount = get().searchTotal === 0 && get().selectedVirtualFolder !== 'virtual-unified';
    const countQuery = { ...activeSearchParsed, folderId: activeSearchContext?.folderId, aiCategory: activeSearchContext?.aiCategory };
    set({ searching: true });
    try {
      await get()._loadSearchPage(page, query);
      // Removal invalidates the cached denominator along with the page rows.
      if (needCount && !isStale()) {
        try {
          const count = await window.electronAPI.ai.searchCount(countQuery);
          if (count?.success && typeof count.data === 'number' && !isStale()) {
            set(searchTotalPatch(get(), count.data));
          }
        } catch { /* leave total unknown -> hasMore-gated */ }
      }
    } finally {
      if (!isStale() || !get().searchQuery) set({ searching: false });
    }
  },

  // Fetch one page (offset = page * pageSize) via the same route the initial
  // search used: single-account (ai.search), or on All Inboxes unifiedSearch
  // (free text) / unifiedInbox (pure filter). hasMore = a full page came back.
  _loadSearchPage: async (page, query) => {
    if (get().searchQuery !== query) return;
    const isStale = searchStaleCheck(get);
    const q = activeSearchParsed;
    const context = activeSearchContext;
    if (!q) return;
    const pageSize = getEmailsPerPage();
    const offset = page * pageSize;
    // Not literally "has free text": the question is whether a ViewFilter could
    // carry this query, because the unifiedInbox route below takes nothing else.
    const hasFreeText = needsFullQuerySearch(q);

    if (get().selectedVirtualFolder === 'virtual-unified') {
      const accountIds = get().accounts.filter((a) => a.includeInUnified !== false).map((a) => a.id);
      if (hasFreeText) {
        const res = await window.electronAPI.accounts.unifiedSearch({
          accountIds,
          searchQuery: { ...q, aiCategory: context?.aiCategory ?? q.aiCategory },
          limit: pageSize,
          offset,
        });
        if (res?.success && res.data && !isStale()) {
          const count = threadRowCount(res.data);
          const total = 'total' in res && typeof res.total === 'number' ? res.total : undefined;
          set({
            searchResults: res.data, searchPage: page,
            searchHasMore: total !== undefined ? offset + count < total : count >= pageSize,
            ...(total !== undefined ? { searchTotal: total } : {}),
          });
        }
      } else {
        const filter = { isUnread: q.isUnread, isFlagged: q.isFlagged, hasAttachments: q.hasAttachments, noCategory: q.noCategory };
        const res = await window.electronAPI.accounts.unifiedInbox({ accountIds, limit: pageSize, offset, filter, aiCategory: context?.aiCategory ?? q.aiCategory });
        if (res?.success && res.data && !isStale()) set({
          searchResults: res.data.emails, searchPage: page, searchHasMore: res.data.hasMore,
          ...(typeof res.data.total === 'number' ? { searchTotal: res.data.total } : {}),
        });
      }
      return;
    }

    const searchQuery = { ...q, folderId: context?.folderId, aiCategory: context?.aiCategory, limit: pageSize, offset };
    const searchResult = await window.electronAPI.ai.search(searchQuery);
    if (searchResult.success && searchResult.data && !isStale()) {
      const count = threadRowCount(searchResult.data);
      const total = get().searchTotal;
      set({ searchResults: searchResult.data, searchPage: page, searchHasMore: total > 0 ? offset + count < total : count >= pageSize });
    }
  },

  // Explicit "Search server" affordance: force a server search for the active
  // query even when local returned plenty. Same worker as the auto path.
  searchServer: async () => {
    const query = get().searchQuery;
    if (!query || !activeSearchParsed) return;
    await get()._runServerSearch(query, true);
  },

  // Shared worker for both the automatic (thin-local) and manual escalations.
  // Sends the server-searchable fields to the main process, which runs the IMAP
  // UID SEARCH and pulls the newest MISSING matches into the local index; when
  // anything new lands we re-load the current local page so the rows appear
  // through the normal (already-paginated, already-deduped) search path.
  _runServerSearch: async (query, manual) => {
    if (get().searchQuery !== query || !activeSearchParsed) return;
    // Unified ("All Inboxes") has no single folder to SEARCH — skip silently.
    if (get().selectedVirtualFolder === 'virtual-unified') return;

    const parsed = activeSearchParsed;
    const context = activeSearchContext;
    const serverQuery = {
      textQuery: parsed.textQuery,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      subject: parsed.subject,
      isUnread: parsed.isUnread,
      isFlagged: parsed.isFlagged,
      dateFrom: parsed.dateFrom,
      dateTo: parsed.dateTo,
      sizeMin: parsed.sizeMin,
      sizeMax: parsed.sizeMax,
    };

    const isStale = searchStaleCheck(get);
    set({ searchingServer: true });
    try {
      const res = await window.electronAPI.emails.searchServer({
        query: serverQuery,
        folderId: context?.folderId,
      });
      if (isStale()) return;
      if (res?.success && res.data) {
        set({ serverSearchRan: true, serverSearchStatus: describeServerSearchResult(res.data) });
        // New rows were persisted — re-run the current page (and refresh the "of
        // N" total) so they show up through the ordinary local search path.
        if (res.data.inserted > 0) {
          await get()._loadSearchPage(get().searchPage, query);
          try {
            const c = await window.electronAPI.ai.searchCount({ ...parsed, folderId: context?.folderId, aiCategory: context?.aiCategory } as any);
            if (c?.success && typeof c.data === 'number' && !isStale()) set(searchTotalPatch(get(), c.data));
          } catch { /* leave total as-is */ }
        }
      } else {
        // Mark it ran so auto-escalation doesn't loop; surface the error only
        // when the user explicitly asked (a silent auto attempt stays quiet).
        set({ serverSearchRan: true, serverSearchStatus: manual ? (res?.error ?? 'Server search failed') : null });
      }
    } catch (error) {
      if (!isStale()) set({ serverSearchRan: true, serverSearchStatus: manual ? 'Server search failed' : null });
    } finally {
      if (!isStale() || !get().searchQuery) set({ searchingServer: false });
    }
  },

  clearSearch: () => {
    ++searchRequestSeq;
    activeSearchParsed = null;
    activeSearchContext = null;
    set({ searchQuery: '', searchResults: [], searching: false, searchInterpretation: null, searchSuggestions: [], searchFilter: null, searchPage: 0, searchHasMore: false, searchTotal: 0, searchingServer: false, serverSearchRan: false, serverSearchStatus: null });
  },

  // Apply (or toggle off) a quick-filter over the sectioned inbox. Same label
  // again — or an explicit null — clears it. Unlike a text search this stays in
  // the sectioned layout; it's just ANDed into every section query + its
  // pagination. sectionData is reset so stale (unfiltered) rows don't linger.
  setInboxFilter: async (filter, label) => {
    const clearing = !filter || (!!label && get().activeInboxFilterLabel === label);
    const s = get();
    const folder = s.folders.find((f) => f.id === s.selectedFolderId);
    const folderPath = s.selectedVirtualFolder === 'virtual-all' ? undefined : folder?.path;
    set({
      activeInboxFilter: clearing ? null : filter,
      activeInboxFilterLabel: clearing ? null : (label ?? null),
      // Guarantee the sectioned view is what's showing (not a text search or a
      // full-page section drill-down), so the filter is visibly applied at once.
      searchQuery: '', searchResults: [], searchInterpretation: null, searchFilter: null,
      searchPage: 0, searchHasMore: false, searchTotal: 0,
      viewingSection: null, viewingSectionLabel: null,
      sectionData: {},
    });
    await get().loadAllSections(folderPath);
  },

  fetchSearchSuggestions: async (partial: string) => {
    if (!partial || partial.length < 2) {
      set({ searchSuggestions: [] });
      return;
    }
    try {
      const result = await window.electronAPI.ai.searchSuggest(partial);
      if (result.success && result.data) {
        set({ searchSuggestions: result.data });
      }
    } catch {
      // Ignore suggestion errors
    }
  },

  loadAICategoryEmails: async (category) => {
    const { selectedFolderId, searchQuery, viewingAICategory: currentCategory, selectedVirtualFolder, activeInboxFilter, activeAccountId } = get();
    // The category's slug is not log material: a custom one is made from the
    // name the user typed for it.
    log.info(
      `[View] selected an AI category (aiCategory=${category ? 'set' : 'none'}, folder=${selectedFolderId ? 'set' : 'all'}`
      + `, search=${searchQuery ? 'set' : 'none'})`,
    );

    // If search is active, re-run search with updated AI category context
    if (searchQuery) {
      set({ viewingAICategory: category });
      const context: { folderId?: string; aiCategory?: string } = { aiCategory: category };
      if (selectedFolderId) context.folderId = selectedFolderId;
      await get().search(searchQuery, context);
      return;
    }

    // A category list follows the user's setting whatever view it was opened
    // from — the same size the Paginator and goToEmailPage resolve.
    const PAGE_SIZE = getPageSizeForView({ aiCategory: category });
    // A refresh of the selected category re-reads its current page. Merging a
    // new first page into old rows retained messages that left the category.
    const isRefresh = currentCategory === category;

    if (isRefresh) {
      if (get().loadingMoreEmails) return;
      const page = get().emailsPage;
      set({ emailsTotal: 0 });
      await get().goToEmailPage(page);
      if (get().viewingAICategory === category && get().emails.length === 0 && get().emailsPage > 0) {
        await get().goToEmailPage(0);
      }
      return;
    }

    // With a quick-filter the category page and its denominator must both
    // apply it in SQL; filtering only the loaded rows can hide a whole page.
    const query = categoryViewQuery(category, selectedFolderId, activeInboxFilter);
    const filterKey = JSON.stringify(activeInboxFilter);
    const fetchCategoryTotal = (): Promise<number> => query
      ? selectedVirtualFolder === 'virtual-unified' ? Promise.resolve(0) : countCategoryView(query)
      : fetchAICategoryTotal({
          category,
          selectedFolderId,
          selectedVirtualFolder,
          unifiedAccountIds: get().accounts.filter((a) => a.includeInUnified !== false).map((a) => a.id),
        });

    // Keep sectionData cached (not rendered in the AI-category view) so
    // returning to the sectioned INBOX shows it instantly instead of
    // hitting the full loading spinner. See selectFolder note.
    set({
      loadingEmails: true,
      emails: [],
      selectedEmailId: null,
      highlightedEmailId: null,
      viewingAICategory: category,
      viewingSnoozed: false,
      hasMoreEmails: false,
      emailsOffset: PAGE_SIZE,
      // Leaving a section full-page view — clear it so the category paginator
      // uses the category page size, not the stale section's.
      viewingSection: null, viewingSectionLabel: null, viewingSectionPageSize: SECTION_FULL_PAGE_SIZE,
      emailsPage: 0, emailsTotal: 0,
    });
    // Bail if the user left this category (or this view) while in flight
    const isStale = () => get().viewingAICategory !== category
      || get().selectedFolderId !== selectedFolderId
      || get().selectedVirtualFolder !== selectedVirtualFolder
      || get().activeAccountId !== activeAccountId
      || JSON.stringify(get().activeInboxFilter) !== filterKey;
    try {
      // On All Inboxes, browse the category across EVERY opted-in account (each
      // row tagged with its accountId for the color) instead of just the active
      // account — so category tabs respect the unified view like the list does.
      let result: { success: boolean; data?: any[]; error?: string };
      let unifiedTotal = 0;
      let unifiedHasMore: boolean | undefined;
      if (selectedVirtualFolder === 'virtual-unified') {
        const accountIds = get().accounts
          .filter((a) => a.includeInUnified !== false)
          .map((a) => a.id);
        const res = await window.electronAPI.accounts.unifiedInbox({
          accountIds, limit: PAGE_SIZE, offset: 0, aiCategory: category,
          ...(activeInboxFilter ? { filter: activeInboxFilter } : {}),
        });
        result = res?.success && res.data ? { success: true, data: res.data.emails } : { success: false, error: res?.error };
        unifiedTotal = res?.success && res.data ? (res.data.total ?? 0) : 0;
        unifiedHasMore = res?.success && res.data ? res.data.hasMore : undefined;
      } else {
        result = query
          ? await pageCategoryView(query, PAGE_SIZE, 0)
          : await window.electronAPI.ai.getByCategory(category, PAGE_SIZE, 0, selectedFolderId ?? undefined);
      }
      const categoryTotal = await fetchCategoryTotal();
      if (isStale()) return;
      const total = selectedVirtualFolder === 'virtual-unified' ? unifiedTotal : categoryTotal;
      if (result.success && result.data) {
        set({
          emails: result.data,
          loadingEmails: false,
          hasMoreEmails: total ? threadRowCount(result.data) < total
            : selectedVirtualFolder === 'virtual-unified' ? (unifiedHasMore ?? threadRowCount(result.data) >= PAGE_SIZE)
              : threadRowCount(result.data) >= PAGE_SIZE,
          emailsTotal: total,
        });
      } else {
        // Main's error text can name the category (a custom slug is the
        // user's words): whether it gave one, not what it says.
        log.error(`main could not load AI category emails (error=${result.error ? 'set' : 'none'})`);
        set({ loadingEmails: false });
      }
    } catch (error) {
      log.error('failed to load AI category emails', errorDiagnostic(error));
      if (!isStale()) set({ loadingEmails: false });
    }
  },

  clearAICategoryView: () => {
    const { searchQuery, selectedFolderId } = get();
    set({ viewingAICategory: null });

    // If search is active, re-run search without AI category
    if (searchQuery) {
      const context: { folderId?: string } = {};
      if (selectedFolderId) context.folderId = selectedFolderId;
      get().search(searchQuery, context);
    }
  },

  setAIBoxActiveTab: (tab) => set({ aiBoxActiveTab: tab }),

  stopAIProcessing: () => {
    window.electronAPI.aiCategorization.stop();
    set({ aiProcessing: false, aiProcessingProgress: null });
    log.info('AI processing stopped by the user');
  },

  processRecentEmailsForSignatures: async () => {
    if (!isSignatureDetectionEnabled()) {
      return;
    }

    try {
      log.info('processing recent emails for signature detection');

      const result = await window.electronAPI.emails.getRecent({ minutes: 10, limit: 20 });

      if (!result.success || !result.data || result.data.length === 0) {
        log.info('no recent emails to process for signatures');
        return;
      }

      let detected = 0;
      for (const email of result.data) {
        const body = email.rawBody || email.cleanBody;
        if (!body || !email.fromAddress) {
          continue;
        }

        try {
          const signatureResult = await detectSignature(body, email.fromAddress, email.id);

          if (signatureResult.hasSignature) detected += 1;
        } catch (error) {
          log.error(`failed to detect a signature for email ${email.id}`, errorDiagnostic(error));
        }
      }

      // One line for the batch: the sender and the selector (taken from the
      // sender's own HTML) are not log material.
      log.info(`signature detection processing complete (emails=${result.data.length}, detected=${detected})`);
    } catch (error) {
      log.error('failed to process recent emails for signatures', errorDiagnostic(error));
    }
  },

  processEmailsForAICategorization: async () => {
    if (get().aiProcessing) {
      log.info('AI categorization already in progress');
      return;
    }

    // AI Assist is the one switch for sending mail to the AI provider for
    // sorting — this manual run included, as its description promises ("when
    // off, no LLM calls are made").
    if (!isAIAssistEnabled()) {
      log.info('AI Assist is off, not sending mail for categorization');
      return;
    }

    const provider = getDefaultProvider();
    if (!provider) {
      log.info('no AI provider configured, skipping categorization');
      return;
    }

    let userEmail = '';
    try {
      const settingsStr = localStorage.getItem('sarvinbox-settings');
      if (settingsStr) {
        const settings = JSON.parse(settingsStr);
        userEmail = settings.profileEmail || '';
      }
      if (!userEmail) {
        const credsStr = localStorage.getItem('sarvinbox-credentials');
        if (credsStr) {
          const creds = JSON.parse(credsStr);
          userEmail = creds.username || '';
        }
      }
    } catch { /* ignore */ }

    const maxAIEmails = getMaxAIProcessingEmails();

    set({ aiProcessing: true, aiProcessingError: null });

    log.info('starting AI categorization in the main process');
    // A start main refused or could not make sends no progress, complete or
    // error event (only a refused provider address raises the Fix banner), so
    // the answer itself has to end "processing" here, or the panel waits for a
    // run that never began. Main's answer is a fixed sentence (CASA 6.2.1).
    let answer: { success: boolean; error?: string; code?: string } | undefined;
    try {
      answer = await window.electronAPI.aiCategorization.start(
        {
          type: provider.type,
          // Empty for a saved key — main fills it in from the vault by providerId.
          apiKey: provider.apiKey,
          providerId: provider.id,
          model: provider.model,
          baseUrl: provider.baseUrl,
          authMethod: provider.authMethod,
          oauthProvider: provider.oauthProvider,
          oauthEmail: provider.oauthEmail,
        },
        'bulk',
        {
          userEmail,
          maxEmails: maxAIEmails,
          skipRead: true,
        }
      );
    } catch (error) {
      log.warn('AI categorization could not be started', errorDiagnostic(error));
    }
    if (answer?.success) return;
    // A run is already going in main (this window was reloaded under it, so it
    // offered Start again): keep showing "processing" — its progress events
    // and its complete or error event end it — never a red "already running".
    if (answer?.code === FAILURE_CODES.ALREADY_IN_PROGRESS) {
      log.info('AI categorization is already running in the main process');
      return;
    }
    if (answer) log.warn('AI categorization did not start');
    set({
      aiProcessing: false,
      aiProcessingProgress: null,
      aiProcessingError: answer?.error || 'Could not start categorizing your emails.',
    });
  },

  startAutoAICategorization: () => {
    // No on/off gate here: this only hands the provider config and userEmail to
    // the main-process pipeline, which sends nothing unless AI Assist is on.
    // Pause while AI is marked inactive (provider failing) — avoids
    // hammering a broken provider. Resumes once a passing Test (or a
    // recovered call) flips health back to healthy.
    if (!getAIHealth().healthy) {
      return;
    }

    const provider = getDefaultProvider();
    if (!provider) {
      return;
    }

    let userEmail = '';
    try {
      const settingsStr = localStorage.getItem('sarvinbox-settings');
      if (settingsStr) {
        const settings = JSON.parse(settingsStr);
        userEmail = settings.profileEmail || '';
      }
      if (!userEmail) {
        const credsStr = localStorage.getItem('sarvinbox-credentials');
        if (credsStr) {
          const creds = JSON.parse(credsStr);
          userEmail = creds.username || '';
        }
      }
    } catch { /* ignore */ }

    // Carry OAuth metadata through so main-process can attach a fresh-
    // bearer resolver. For plain apiKey providers these fields are
    // undefined and the wrapper becomes a no-op.
    const aiPayload = {
      type: provider.type,
      apiKey: provider.apiKey,
      providerId: provider.id,
      model: provider.model,
      baseUrl: provider.baseUrl,
      authMethod: provider.authMethod,
      oauthProvider: provider.oauthProvider,
      oauthEmail: provider.oauthEmail,
    };

    // The renderer-driven auto-categorization loop (aiCategorization.startAuto)
    // was RETIRED here: the unified pipeline is now the SOLE automatic
    // categorizer (it categorizes on the email:synced event plus its own 30s
    // poll). Running both double-categorized the same emails — they gated on
    // different completion columns (this loop wrote only ai_processed_at; the
    // pipeline gates on agent_status), so a mail categorized here got
    // re-categorized by the pipeline = duplicate LLM call / double token spend.
    // Manual categorization (ai-categorization:start) is unaffected. We still
    // push the AI config to the pipeline below so it can run.

    // Pass AI config + userEmail to unified pipeline
    window.electronAPI.agent.setAIConfig(aiPayload).catch(() => {});
    // Pass userEmail so pipeline can classify contacts and build memories
    if (userEmail) {
      window.electronAPI.agent.setConfig({ userEmail } as any).catch(() => {});
    }
  },
});
