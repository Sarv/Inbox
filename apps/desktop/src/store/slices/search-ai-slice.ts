import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { findInboxFolder } from '@sarvinbox/core/folder-mapping';
import { setFieldNamesForLog } from '@sarvinbox/core/log-text';
import { createLogger } from '@sarvinbox/core/logger';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';

import { SERVER_SEARCH_FAILED, SERVER_SEARCH_STEP, serverSearchQuery, shouldAutoEscalateToServer, describeServerFolders, nextServerFolders, hasServerSearchableParsedQuery, type AskedFolder } from '../../components/server-search';
import { isAIAssistEnabled } from '../../services/agent-settings';
import { getDefaultProvider, getAIHealth } from '../../services/ai-service';
import { activeAccountEmail } from '../../utils/active-account-email';
import { parseSearchText, type SearchQuery } from '../../utils/search-query';
import { threadRowCount } from '../../utils/thread-utils';
import { readCategoryPage } from '../category-view-query';
import { getMaxAIProcessingEmails, getEmailsPerPage, getPageSizeForView, SECTION_FULL_PAGE_SIZE } from '../helpers';
import { openListView } from '../inbox-loader';
import { inboxQuickFilter } from '../inbox-quick-filter';
import { allInboxesAccountIds, emailListViewKey, inboxProblemPatch, missingAccountsNote } from '../inbox-scope';
import { chosenSearchRange, searchRangeView, serverFolderName, serverSearchPlace } from '../search-range';
import type { EmailStore, SearchAISlice, SliceCreator } from '../types';

// What the user searches for is their own words: these lines say which fields a
// search used and whether one is on, never the text (the renderer forwards
// info/warn/error to app.log, release included).
const log = createLogger('SearchStore');

// The parsed query + context of the ACTIVE search, kept so goToSearchPage can
// re-fetch any page without re-parsing (and without threading them through the
// UI). Module-scoped — there is a single store instance.
let activeSearchParsed: SearchQuery | null = null;
let activeSearchContext: { folderId?: string; aiCategory?: string } | null = null;
// What the mail server found for the active search: how often it was searched, and
// the emails to list on its word (their text is not on this computer).
const NO_SERVER_ANSWER: { asked: ReadonlyMap<string | undefined, AskedFolder>; emailIds: readonly string[] } = { asked: new Map(), emailIds: [] };
let activeServerAnswer = NO_SERVER_ANSWER;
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

/** Shown when the local search itself failed; "no results" would say the mail is not there. */
const SEARCH_FAILED = 'Could not search your mail. Try again.';

/** The state of the active search that every new search, and none at all, starts from. */
const FRESH_SEARCH = {
  searchInterpretation: null, searchRange: null, searchError: null, searchPage: 0,
  searchingServer: false, serverSearchStep: null, serverSearchRan: false, serverSearchStatus: null,
} as const;
const NO_SEARCH = {
  ...FRESH_SEARCH, searchQuery: '', searchResults: [], searching: false, searchFilter: null, searchHasMore: false, searchTotal: 0,
};

/** The active search as main takes it, for a page and for its total: both must ask the same. */
function activeSearchQuery(): SearchQuery & { serverMatchIds?: string[] } {
  const { emailIds } = activeServerAnswer;
  return {
    ...activeSearchParsed, folderId: activeSearchContext?.folderId, aiCategory: activeSearchContext?.aiCategory,
    ...(emailIds.length > 0 ? { serverMatchIds: [...emailIds] } : {}),
  };
}

function searchTotalPatch(state: EmailStore, total: number) {
  return {
    searchTotal: total,
    searchHasMore: state.searchPage * getEmailsPerPage() + threadRowCount(state.searchResults) < total,
  };
}

export const createSearchAISlice: SliceCreator<SearchAISlice> = (set, get) => ({
  searchQuery: '',
  searchFolderId: null,
  searchResults: [],
  searching: false,
  searchInterpretation: null,
  searchSuggestions: [],
  searchFilter: null,
  searchRange: null,
  searchRangeChoice: null,
  searchError: null,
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
  serverSearchStep: null,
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
    activeServerAnswer = NO_SERVER_ANSWER;
    if (!query.trim()) {
      activeSearchParsed = null;
      activeSearchContext = null;
      set(NO_SEARCH);
      return;
    }

    // The Outbox and the Follow-ups list no mail: the results would be behind
    // them. The Inbox is opened, and is there again when the search is cleared.
    if (['virtual-outbox', 'virtual-follow-ups'].includes(get().selectedVirtualFolder ?? '')) {
      const inbox = findInboxFolder(get().folders);
      if (inbox) get().selectFolder(inbox.id);
      else set({ selectedVirtualFolder: null });
    }

    // A bare quick-filter (is:unread / is:read / is:starred / has:attachment /
    // is:unlabelled) doesn't run a flat search — it just narrows the EXISTING
    // sectioned inbox and paginates within it.
    const range = chosenSearchRange(get());
    const quickFilter = inboxQuickFilter(get(), query);
    if (quickFilter) {
      await get().setInboxFilter(quickFilter.filter, quickFilter.label);
      return;
    }

    // A new query starts fresh: clear any prior server-search status so the chip
    // and the auto-escalation gate don't carry over from the last search.
    set({ ...FRESH_SEARCH, searching: true, searchQuery: query, searchFolderId: context?.folderId ?? null });

    // The same text in another category/account is a different search.
    const viewKey = searchViewKey(get());
    const isStale = () => sequence !== searchRequestSeq || searchViewKey(get()) !== viewKey;

    try {
      // Read on this computer: what is typed here is never sent to an AI.
      const parsed: SearchQuery = { ...parseSearchText(query), ...(range ? { range } : {}) };
      // Whether a folder and a category narrow it, never which: a custom
      // category's slug is made from the name the user gave it.
      log.info(
        `search folder=${context?.folderId ? 'set' : 'all'} aiCategory=${context?.aiCategory ? 'set' : 'none'}`
        + ` fields=${setFieldNamesForLog(parsed)}`,
      );

      // Stash the parsed query + context so goToSearchPage can re-fetch any page
      // without re-parsing. Persist the predicate for the live state-token recheck.
      activeSearchParsed = parsed;
      activeSearchContext = context ?? null;
      set({ searchFilter: parsed, searchTotal: 0 });

      await get()._loadSearchPage(0, query);

      // True total for the paginator "of N" — one COUNT over the whole mailbox
      // (single-account path only; All Inboxes stays hasMore-gated). Fetched once
      // per new search, reused across pages.
      if (get().selectedVirtualFolder !== 'virtual-unified' && !isStale()) {
        try {
          const c = await window.electronAPI.ai.searchCount(activeSearchQuery());
          if (c?.success && typeof c.data === 'number' && !isStale()) set(searchTotalPatch(get(), c.data));
        } catch { /* leave total unknown → hasMore-gated */ }
      }

      // Local-first escalation: when the local index came back thin for a query
      // the server can actually search (text/header/date), quietly run a server
      // search so mail that isn't downloaded yet still surfaces. Conservative —
      // first page only, once per query; the explicit button forces it anytime.
      if (!isStale() && !get().searchRange?.unknown && shouldAutoEscalateToServer({
        hasServerSearchableTerms: hasServerSearchableParsedQuery(parsed),
        localResultCount: threadRowCount(get().searchResults),
        pageSize: getEmailsPerPage(),
        page: 0,
        alreadyRanServer: get().serverSearchRan,
        isUnifiedView: get().selectedVirtualFolder === 'virtual-unified',
      })) {
        await get()._runServerSearch(query);
      }
    } catch (error) {
      // A search failure can quote the query (an FTS syntax error names its terms).
      log.error('search failed', errorDiagnostic(error));
      // The rows on screen answer the search before this one.
      if (!isStale()) set({ searchError: SEARCH_FAILED, searchResults: [], searchHasMore: false, searchTotal: 0 });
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
    const countQuery = activeSearchQuery();
    set({ searching: true, searchError: null });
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
    } catch (error) {
      log.error('could not load a page of search results', errorDiagnostic(error));
      if (!isStale()) set({ searchError: SEARCH_FAILED });
    } finally {
      if (!isStale() || !get().searchQuery) set({ searching: false });
    }
  },

  // Fetch one page (offset = page * pageSize): in this account (ai.search), or on
  // All Inboxes in every account (unifiedSearch). Both take the whole query and
  // say where they looked. Throws when the search failed: that is not "nothing
  // found", and the rows already on screen stay until the caller decides.
  _loadSearchPage: async (page, query) => {
    if (get().searchQuery !== query) return;
    const isStale = searchStaleCheck(get);
    const parsed = activeSearchParsed;
    const context = activeSearchContext;
    if (!parsed) return;
    const pageSize = getEmailsPerPage();
    const offset = page * pageSize;
    const unified = get().selectedVirtualFolder === 'virtual-unified';
    const pageQuery = { ...activeSearchQuery(), limit: pageSize, offset };

    const result: Awaited<ReturnType<typeof window.electronAPI.accounts.unifiedSearch>> = unified
      ? await window.electronAPI.accounts.unifiedSearch({
          accountIds: allInboxesAccountIds(get().accounts),
          searchQuery: { ...parsed, aiCategory: context?.aiCategory ?? parsed.aiCategory },
          limit: pageSize,
          offset,
        })
      : await window.electronAPI.ai.search(pageQuery);
    if (isStale()) return;
    if (!result?.success || !result.data) throw new Error('search refused');

    const count = threadRowCount(result.data);
    // Only All Inboxes counts with every page; one account counts once per search.
    const total = result.total ?? (unified ? 0 : get().searchTotal);
    set({
      searchResults: result.data, searchPage: page, searchRange: result.range ?? null,
      searchHasMore: total > 0 ? offset + count < total : result.total === undefined && count >= pageSize,
      searchError: missingAccountsNote(get().accounts, result.failedAccountIds, 'search'),
      ...(result.total !== undefined ? { searchTotal: result.total } : {}),
    });
  },

  // Explicit "Search server" affordance: force a server search for the active
  // query even when local returned plenty. Same worker as the auto path, which
  // asks about one folder only: this one goes through all of them.
  searchServer: async () => {
    const query = get().searchQuery;
    if (!query || !activeSearchParsed) return;
    await get()._runServerSearch(query, { everyFolder: true });
  },

  // Shared worker for both the automatic (thin-local) and manual escalations.
  // Sends the server-searchable fields to the main process, which runs the IMAP
  // UID SEARCH, pulls the newest MISSING matches into the local index and names
  // the ones to list on the server's word; the current local page is then loaded
  // again, so the rows appear through the normal (already-paginated,
  // already-deduped) search path. Searching again looks further back.
  // A server searches ONE folder at a time: the ones main named for this query,
  // one after the other. How it ended is always said, for the automatic run too
  // — a failure that only brings the button back reads as "there is nothing more".
  _runServerSearch: async (query, { everyFolder = false } = {}) => {
    const parsed = activeSearchParsed;
    if (get().searchQuery !== query || !parsed) return;
    // Unified ("All Inboxes") has no single folder to SEARCH — skip silently.
    if (get().selectedVirtualFolder === 'virtual-unified') return;

    const conversations = () => Math.max(get().searchTotal, threadRowCount(get().searchResults));
    const before = conversations();
    // Without a folder from main, main asks about the Inbox.
    const folders: { id?: string; path: string; name: string }[] = get().searchRange?.servers ?? [];
    const all = folders.length > 0 ? folders : [{ path: 'INBOX', name: 'INBOX' }];
    const targets = everyFolder ? nextServerFolders(all, activeServerAnswer.asked) : all.slice(0, 1);

    const isStale = searchStaleCheck(get);
    set({ searchingServer: true, serverSearchStatus: null });
    const found: string[] = [];
    const searched: string[] = [];
    let inserted = 0;
    let failed = 0;
    let skipped = false;
    let more = false;
    let refusal: string | undefined;
    try {
      for (const [index, folder] of targets.entries()) {
        const name = serverFolderName(get(), folder);
        set({ serverSearchStep: { folder: name, at: index + 1, of: targets.length } });
        const { asked, emailIds } = activeServerAnswer;
        const runs = asked.get(folder.id)?.runs ?? 0;
        const note = (known: AskedFolder, ids = emailIds) => {
          activeServerAnswer = { asked: new Map(asked).set(folder.id, known), emailIds: ids };
        };
        const res = await window.electronAPI.emails.searchServer({
          query: serverSearchQuery(parsed), folderId: folder.id, maxFetch: SERVER_SEARCH_STEP * (runs + 1),
        });
        if (isStale()) return;
        if (!res?.success || !res.data) {
          note({ runs, more: false, failed: true });
          failed++;
          refusal ??= res?.error;
          // One folder can be refused by itself. Nothing at all from the first two: it is the server.
          if (failed === 2 && searched.length === 0) break;
          continue;
        }
        if (res.data.skipped) { skipped = true; break; }
        // An email stays listed for this search once its text has been downloaded.
        note({ runs: runs + 1, more: res.data.more, failed: false }, [...new Set([...emailIds, ...res.data.emailIds])]);
        searched.push(name);
        inserted += res.data.inserted;
        more ||= res.data.more;
        // Re-run the current page (and refresh the "of N" total) so what the server
        // added shows up through the ordinary local search path.
        if (res.data.inserted === 0 && activeServerAnswer.emailIds.length === emailIds.length) continue;
        found.push(name);
        await get()._loadSearchPage(get().searchPage, query);
        try {
          const c = await window.electronAPI.ai.searchCount(activeSearchQuery());
          if (c?.success && typeof c.data === 'number' && !isStale()) set(searchTotalPatch(get(), c.data));
        } catch { /* leave total as-is */ }
        if (isStale()) return;
      }
      if (failed > 0 && searched.length === 0) {
        set({ serverSearchRan: true, serverSearchStatus: refusal ?? SERVER_SEARCH_FAILED });
        return;
      }
      const left = all.filter((folder) => !activeServerAnswer.asked.has(folder.id)).length;
      const result = { skipped, inserted, more, found, searched, failed, left, place: serverSearchPlace(get()) };
      set({ serverSearchRan: true, serverSearchStatus: describeServerFolders(result, Math.max(0, conversations() - before)) });
    } catch (error) {
      log.error('server search failed', errorDiagnostic(error));
      if (!isStale()) set({ serverSearchRan: true, serverSearchStatus: SERVER_SEARCH_FAILED });
    } finally {
      if (!isStale() || !get().searchQuery) set({ searchingServer: false, serverSearchStep: null });
    }
  },

  chooseSearchRange: (range) => set({ searchRangeChoice: { view: searchRangeView(get()), range } }),

  clearSearch: () => {
    ++searchRequestSeq;
    activeSearchParsed = null;
    activeSearchContext = null;
    activeServerAnswer = NO_SERVER_ANSWER;
    set({ ...NO_SEARCH, searchSuggestions: [] });
  },

  // Apply a quick-filter over the sectioned inbox; only an explicit null clears it.
  // The same one again keeps it: it may still be on behind a search, where asking
  // for it once more used to list all mail. Unlike a text search this stays in
  // the sectioned layout; it's just ANDed into every section query + its
  // pagination. sectionData is reset so stale (unfiltered) rows don't linger.
  setInboxFilter: async (filter, label) => {
    set({
      activeInboxFilter: filter,
      activeInboxFilterLabel: filter ? label ?? null : null,
      // Guarantee the sectioned view is what's showing (not a text search or a
      // full-page section drill-down), so the filter is visibly applied at once.
      searchQuery: '', searchResults: [], searchInterpretation: null, searchFilter: null,
      searchPage: 0, searchHasMore: false, searchTotal: 0,
      viewingSection: null, viewingSectionLabel: null,
      sectionData: {}, sectionScope: null,
    });
    await openListView(get, set);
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
    const { selectedFolderId, searchQuery, viewingAICategory: currentCategory } = get();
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

    // Keep sectionData cached (not rendered in the AI-category view) so
    // returning to the sectioned INBOX shows it instantly instead of
    // hitting the full loading spinner. See selectFolder note.
    set({
      loadingEmails: true,
      emails: [],
      selectedEmailId: null, viewAccountId: null,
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
    // Bail if the user left this category (or this view) while in flight, or All
    // Inboxes lists other accounts by now.
    const viewKey = emailListViewKey(get());
    const isStale = () => emailListViewKey(get()) !== viewKey;
    try {
      // On All Inboxes, browse the category across EVERY opted-in account (each
      // row tagged with its accountId for the color) instead of just the active
      // account — so category tabs respect the unified view like the list does.
      const result = await readCategoryPage(get(), category, { limit: PAGE_SIZE, offset: 0, knownTotal: 0 });
      if (isStale()) return;
      const problem = inboxProblemPatch(get(), [result]);
      const page = result && { emails: result.emails, hasMoreEmails: result.hasMoreEmails, emailsTotal: result.total };
      set({ ...problem, ...page, loadingEmails: false });
    } catch (error) {
      log.error('failed to load AI category emails', errorDiagnostic(error));
      if (!isStale()) set({ ...inboxProblemPatch(get(), [null]), loadingEmails: false });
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

    const userEmail = activeAccountEmail(get());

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

    const userEmail = activeAccountEmail(get());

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
