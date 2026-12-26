import { useState, useCallback, useEffect } from 'react';

import { useEmailStore } from '../../../store/email-store';
import type { SearchRangeChoice } from '../../../store/search-range';
import { withoutPlaces } from '../../../utils/search-query';

export function useEmailListSearch() {
  const {
    search,
    clearSearch,
    searchQuery,
    viewingAICategory,
    aiBoxActiveTab,
    selectedFolderId,
    searchSuggestions,
    fetchSearchSuggestions,
    searchRange,
    chooseSearchRange,
  } = useEmailStore();

  // The box names the search on screen: also after a visit to another page, for a
  // search started elsewhere (a contact's mail), and once a folder switch ends it.
  const [localSearchQuery, setLocalSearchQuery] = useState(searchQuery);
  useEffect(() => { setLocalSearchQuery(searchQuery); }, [searchQuery]);

  /** Start a search. A quick filter (is:unread) narrows the inbox instead of
   *  searching: its own chip says so, and its text must not stay in the box. */
  const runSearch: typeof search = (query, context) => {
    const running = search(query, context);
    setLocalSearchQuery(useEmailStore.getState().searchQuery);
    return running;
  };

  // Debounced search suggestions
  useEffect(() => {
    if (!localSearchQuery || localSearchQuery.length < 2) return;
    const timer = setTimeout(() => {
      // Get the last word for prefix suggestions
      const words = localSearchQuery.trim().split(/\s+/);
      const lastWord = words[words.length - 1];
      if (lastWord && !lastWord.includes(':') && lastWord.length >= 2) {
        fetchSearchSuggestions(lastWord);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [localSearchQuery, fetchSearchSuggestions]);
  const [showAdvancedSearch, setShowAdvancedSearch] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);

  // Build search context based on current view
  const getSearchContext = useCallback(() => {
    const ctx: { folderId?: string; aiCategory?: string } = {};

    if (selectedFolderId) {
      ctx.folderId = selectedFolderId;
    }

    // AI Box tab view (legacy)
    if (viewingAICategory === 'ai-box' && aiBoxActiveTab && aiBoxActiveTab !== 'dashboard') {
      ctx.aiCategory = aiBoxActiveTab;
    } else if (viewingAICategory && viewingAICategory !== 'ai-box') {
      // Category filter bar pill (e.g. "needs_response")
      ctx.aiCategory = viewingAICategory;
    }

    return Object.keys(ctx).length > 0 ? ctx : undefined;
  }, [viewingAICategory, aiBoxActiveTab, selectedFolderId]);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (localSearchQuery.trim()) {
      runSearch(localSearchQuery, getSearchContext());
    }
  };

  const handleClearSearch = () => {
    setLocalSearchQuery('');
    clearSearch();
  };

  /** Look somewhere else: from the next search on, and at once for the one on screen. */
  const changeSearchRange = (range: SearchRangeChoice['range']) => {
    chooseSearchRange(range);
    if (!searchQuery) return;
    // A folder named in the query would win over the choice, so it goes.
    const words = withoutPlaces(localSearchQuery.trim() || searchQuery, searchRange?.named ?? []);
    const query = words || (range === 'all' ? 'in:all' : '');
    if (!query) { handleClearSearch(); return; }
    runSearch(query, getSearchContext());
  };

  return {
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
    search: runSearch,
    searchQuery,
    searchSuggestions,
  };
}
