import { Filter, Globe, Loader2, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';

import { useEmailStore } from '../../store/email-store';
import { serverSearchPlace } from '../../store/search-range';
import { canOfferServerSearch, hasServerSearchableParsedQuery } from '../server-search';
import { Tooltip } from '../Tooltip';

import { useSearchRangeState } from './SearchRangeSelect';

/**
 * The line under the box while a search is on screen: what is searched for, a
 * way out of it, and the search of the mail server. The number of results is in
 * the pagers above and below the list, and only there.
 */
export function SearchStatus({ onClear }: { onClear: () => void }) {
  const { searchQuery, searchFilter, searchRange, searchError, hasResults, isUnifiedView, searchingServer, serverSearchStep, serverSearchStatus, searchServer } =
    useEmailStore(useShallow((state) => ({
      searchQuery: state.searchQuery,
      searchFilter: state.searchFilter,
      searchRange: state.searchRange,
      searchError: state.searchError,
      hasResults: state.searchResults.length > 0,
      isUnifiedView: state.selectedVirtualFolder === 'virtual-unified',
      searchingServer: state.searchingServer,
      serverSearchStep: state.serverSearchStep,
      serverSearchStatus: state.serverSearchStatus,
      searchServer: state.searchServer,
    })));
  const place = serverSearchPlace(useSearchRangeState());
  // The local index is searched first. This looks on the mail server for mail
  // that is not downloaded yet; it also runs by itself when little was found.
  const offerServer = !searchRange?.unknown
    && canOfferServerSearch({ hasServerSearchableTerms: hasServerSearchableParsedQuery(searchFilter), isUnifiedView });

  return (
    <div className="mt-2 flex items-center gap-2 flex-wrap">
      <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
        <Filter className="h-3 w-3 shrink-0" />
        <span className="max-w-[240px] truncate">{searchQuery}</span>
        <Tooltip content="Clear search" delayMs={40}>
          <button type="button" onClick={onClear} aria-label="Clear search" className="ml-0.5 rounded-full p-0.5 hover:bg-primary/20 transition-colors">
            <X className="h-3 w-3" />
          </button>
        </Tooltip>
      </span>
      {offerServer && (searchingServer ? (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          Searching {serverSearchStep?.folder ?? place} on the server…{serverSearchStep && serverSearchStep.of > 1 && ` (${serverSearchStep.at} of ${serverSearchStep.of} folders)`}
        </span>
      ) : (
        <Tooltip content={`Look in ${place} on the mail server for matches not downloaded yet`} delayMs={40}>
          <button
            type="button"
            onClick={() => { void searchServer(); }}
            className="inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <Globe className="h-3 w-3 shrink-0" />
            Search server
          </button>
        </Tooltip>
      ))}
      <span role="status" className="text-xs text-muted-foreground">
        {/* With no results at all, the empty list says why. */}
        {searchError && hasResults ? searchError : !searchingServer && serverSearchStatus}
      </span>
    </div>
  );
}
