// "Sort by: Newest / Priority" — the order of the mail lists.
//
// Stored as Smart Prioritize in the AI Assist record (agent-settings.ts), the
// value the Email Agent tab's own switch writes, so the two never disagree.
import { useEffect, useSyncExternalStore } from 'react';

import { AI_ASSIST_CHANGED_EVENT, isAIAssistEnabled, loadAgentSettings, saveAgentSettings } from '../services/agent-settings';
import { useEmailStore } from '../store/email-store';

import { isSmartPrioritizeEnabled } from './thread-utils';

export type InboxOrder = 'newest' | 'priority';

export const currentInboxOrder = (): InboxOrder => (isSmartPrioritizeEnabled() ? 'priority' : 'newest');

/**
 * Whether priority order can be chosen. AI Assist gives the scores, so without
 * it there is nothing to order by. An unreadable AI Assist record reads as off,
 * so choosing an order can never write over it.
 */
export const canSortByPriority = (): boolean => isAIAssistEnabled();

/** The order the mail lists were loaded in; null until one has been shown. */
let loadedOrder: InboxOrder | null = null;

/** A category, Snoozed and a search lie over the mail lists; `reloadInboxSettings` loads nothing under them. */
const listsAreCovered = (state: ReturnType<typeof useEmailStore.getState>): boolean =>
  !!(state.viewingAICategory || state.viewingSnoozed || state.searchQuery);

/**
 * Show the mail lists in this order. The database cuts the sections and the
 * Important view into pages by it, so when it is not the order they were loaded
 * in they are loaded again: sorting the rows on screen would leave the wrong
 * conversations on the page.
 */
function showInboxOrder(order: InboxOrder): void {
  loadedOrder ??= order;
  if (loadedOrder === order) return;
  const store = useEmailStore.getState();
  if (!listsAreCovered(store)) {
    loadedOrder = order;
    store.reloadInboxSettings();
    // Pages of their own, which that does not load: a section opened full size, and Important.
    if (store.viewingSection || store.selectedVirtualFolder === 'virtual-important') void store.goToEmailPage(0);
  }
  // Flat views (Starred, a category) keep the rows they hold; a
  // new array is what makes the list sort them again.
  useEmailStore.setState((state) => ({ emails: [...state.emails] }));
}

/** Save the order and show it at once. Does nothing when it is already so, or cannot be chosen. */
export function saveInboxOrder(order: InboxOrder): void {
  const before = currentInboxOrder();
  if (order === before || !canSortByPriority()) return;
  loadedOrder ??= before;
  saveAgentSettings({ ...loadAgentSettings(), autoPrioritize: order === 'priority' });
  showInboxOrder(order);
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(AI_ASSIST_CHANGED_EVENT, onChange);
  return () => window.removeEventListener(AI_ASSIST_CHANGED_EVENT, onChange);
}

/** The current order, following every change made on another screen. */
export const useInboxOrder = (): InboxOrder => useSyncExternalStore(subscribe, currentInboxOrder);

/**
 * The current order, for a mail list on screen: also loads the lists again when
 * the order was changed elsewhere. Other switches decide it too, Smart
 * Prioritize and AI Assist on the Email Agent tab, and they know nothing of lists.
 */
export function useListOrder(): InboxOrder {
  const order = useInboxOrder();
  const covered = useEmailStore(listsAreCovered);
  useEffect(() => { showInboxOrder(order); }, [order, covered]);
  return order;
}
