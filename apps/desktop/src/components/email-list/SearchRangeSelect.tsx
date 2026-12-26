import { useShallow } from 'zustand/react/shallow';

import { useEmailStore } from '../../store/email-store';
import { searchRangeOptions, type RangeState, type SearchRangeChoice } from '../../store/search-range';

/** What the store must hold to say where a search looks. */
export const useSearchRangeState = (): RangeState => useEmailStore(useShallow((state) => ({
  activeAccountId: state.activeAccountId,
  selectedFolderId: state.selectedFolderId,
  selectedVirtualFolder: state.selectedVirtualFolder,
  folders: state.folders,
  searchQuery: state.searchQuery,
  searchRange: state.searchRange,
  searchRangeChoice: state.searchRangeChoice,
})));

/** Says beside the search box where a search looks, and changes it. */
export function SearchRangeSelect({ onChange }: { onChange: (range: SearchRangeChoice['range']) => void }) {
  const { value, options } = searchRangeOptions(useSearchRangeState());
  return (
    <select
      aria-label="Where to search"
      value={value}
      onChange={(event) => {
        if (event.target.value === 'folder' || event.target.value === 'all') onChange(event.target.value);
      }}
      className="max-w-[12rem] truncate rounded-full border border-input bg-background px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground cursor-pointer focus:outline-none focus:ring-2 focus:ring-ring"
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  );
}
