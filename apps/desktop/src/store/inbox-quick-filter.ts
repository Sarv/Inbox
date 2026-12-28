import { INBOX_QUICK_FILTERS } from '../config/search-suggestions';

import { hasInboxSections, isInboxView } from './inbox-scope';
import { chosenSearchRange } from './search-range';
import type { EmailStore } from './types';

/**
 * The quick filter a bare word such as `is:unread` stands for in the list on
 * screen: it narrows the sections of an inbox, which stay as they are. Null where
 * the word is searched for like any other: with "All mail" chosen, in a category,
 * and in a list without sections (All Email, read as the inbox's sections, stopped
 * after the first rows of each).
 */
export function inboxQuickFilter(state: EmailStore, query: string): (typeof INBOX_QUICK_FILTERS)[string] | null {
  const quickFilter = INBOX_QUICK_FILTERS[query.trim()];
  if (!quickFilter || chosenSearchRange(state) === 'all') return null;
  return hasInboxSections(state) && !state.viewingAICategory && isInboxView(state) ? quickFilter : null;
}

/** Whether the list on screen is narrowed by exactly this quick filter now (behind a search it is not). */
export const isQuickFilterOn = (state: EmailStore, query: string): boolean =>
  !state.searchQuery && inboxQuickFilter(state, query)?.label === state.activeInboxFilterLabel;
