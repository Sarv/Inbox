import { useShallow } from 'zustand/react/shallow';

import { useEmailStore } from '../../store/email-store';
import { inSentence, searchRangeName, type SearchRangeChoice } from '../../store/search-range';

import { useCategoryName } from './CategoryBadges';
import { useSearchRangeState } from './SearchRangeSelect';

/** An empty search result: where it looked, or why it could not, and what to do next. */
export function EmptySearch({ onChangeRange, onRetry }: { onChangeRange: (range: SearchRangeChoice['range']) => void; onRetry: () => void }) {
  const state = useSearchRangeState();
  const { searchError, viewingAICategory } = useEmailStore(useShallow(({ searchError, viewingAICategory }) => ({ searchError, viewingAICategory })));
  const categoryName = useCategoryName(viewingAICategory);
  const action = (label: string, onClick: () => void) => (
    <button type="button" onClick={onClick} className="mt-3 rounded-md border border-input px-3 py-1.5 text-sm text-foreground hover:bg-accent transition-colors">
      {label}
    </button>
  );

  if (searchError) return <div role="alert"><p>{searchError}</p>{action('Try again', onRetry)}</div>;

  const range = state.searchRange;
  if (range?.unknown) {
    return <p>No folder or label is called {range.unknown.map((name) => `“${name}”`).join(' or ')}.</p>;
  }
  const everywhere = range?.kind === 'mailbox';
  const place = range ? ` in ${inSentence(searchRangeName(state, range))}` : '';
  const category = categoryName ? ` with the category ${categoryName}` : '';
  return (
    <div>
      <p>Nothing found{place}{category}.</p>
      {everywhere
        ? <p className="mt-1 text-xs">Drafts, Spam and Trash were not searched.</p>
        : action('Search all mail', () => onChangeRange('all'))}
    </div>
  );
}
