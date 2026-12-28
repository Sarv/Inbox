import { create } from 'zustand';

import type { EmailThread } from '../utils/thread-utils';

import { useEmailStore } from './email-store';
import { searchPlaceKey, type SearchRangeChoice } from './search-range';

/** What makes the list on screen the same list: ticks made in one never count in another. */
interface ViewKeyState {
  activeAccountId?: string | null;
  selectedFolderId?: string | null;
  selectedVirtualFolder?: string | null;
  viewingAICategory?: string | null;
  viewingSection?: string | null;
  viewingSnoozed?: boolean;
  searchQuery?: string;
  /** Where the search on screen looks: the folder it was started in, and the choice beside the search box. */
  searchFolderId?: string | null;
  searchRangeChoice?: SearchRangeChoice | null;
  activeInboxFilter?: unknown;
  emailsPage?: number;
  searchPage?: number;
  inboxType?: string;
  sectionData?: Record<string, { page?: number }>;
}

/** Account, folder, category, search and where it looks, filter and page of the list, as one string. */
export function mailViewKey(state: ViewKeyState): string {
  const sectionPages = Object.entries(state.sectionData ?? {}).filter(([, section]) => section.page).map(([id, section]) => [id, section.page]);
  return JSON.stringify([...listedPage(state), sectionPages]);
}

const listedPage = (state: ViewKeyState): unknown[] => [
  state.activeAccountId, state.selectedFolderId, state.selectedVirtualFolder, state.viewingAICategory, state.viewingSection,
  state.viewingSnoozed, state.searchQuery, searchPlaceKey(state), state.activeInboxFilter, state.emailsPage, state.searchPage, state.inboxType,
];

/** The list on screen and its page, whatever pages its sections are on: a new one starts at its first mail. */
export const mailPageKey = (state: ViewKeyState): string => JSON.stringify(listedPage(state));

interface SelectionState {
  /** Ticked conversations (thread ids), and the view they were ticked in. */
  ticked: ReadonlySet<string>;
  tickedIn: string;
  /** The rows the list shows, in order; null while no list is on screen. */
  onScreen: readonly EmailThread[] | null;
  /** Messages an action left behind of conversations it took out of the list, and the view it did so in. */
  leftovers: ReadonlySet<string>;
  leftoversIn: string;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The ticked rows, kept in ONE place for the list, its toolbar and the keys.
 *
 * They used to live inside the list, where the keys could not see them: with
 * five rows ticked, d deleted the highlighted email and left the five. They
 * also survived a change of folder, so a tick made in the Inbox deleted the
 * same conversation from All Email.
 */
export const useSelectionStore = create<SelectionState>(() => ({
  ticked: NONE, tickedIn: '', onScreen: null, leftovers: NONE, leftoversIn: '',
}));

/** The view key of the list the store describes now. */
const viewKeyNow = (): string => mailViewKey(useEmailStore.getState());

/** The ticks that count in the view `viewKey`; none that were made in another. */
export const ticksIn = (state: SelectionState, viewKey: string): ReadonlySet<string> =>
  state.tickedIn === viewKey ? state.ticked : NONE;

/** The leftovers that count in the view `viewKey` (see {@link hideLeftovers}). */
export const leftoversIn = (state: SelectionState, viewKey: string): ReadonlySet<string> =>
  state.leftoversIn === viewKey ? state.leftovers : NONE;

/** The list reports the rows it shows; null when it leaves the screen. */
export function setOnScreen(threads: readonly EmailThread[] | null): void {
  useSelectionStore.setState({ onScreen: threads });
}

/** The ticked conversations the user can see, in list order. */
export function tickedConversations(): EmailThread[] {
  const state = useSelectionStore.getState();
  const ticks = ticksIn(state, viewKeyNow());
  return ticks.size === 0 ? [] : (state.onScreen ?? []).filter((thread) => ticks.has(thread.threadId));
}

/** Tick exactly these conversations. */
export function tickOnly(threadIds: Iterable<string>): void {
  useSelectionStore.setState({ ticked: new Set(threadIds), tickedIn: viewKeyNow() });
}

export function toggleTick(threadId: string): void {
  const next = new Set(ticksIn(useSelectionStore.getState(), viewKeyNow()));
  if (!next.delete(threadId)) next.add(threadId);
  tickOnly(next);
}

/** Tick every row on screen. False when no list shows a row. */
export function setAllTicks(): boolean {
  const { onScreen } = useSelectionStore.getState();
  if (!onScreen?.length) return false;
  tickOnly(onScreen.map((thread) => thread.threadId));
  return true;
}

/** Tick every row on screen, or untick them when they all are. */
export function toggleAllTicks(): void {
  if (tickedConversations().length === useSelectionStore.getState().onScreen?.length) clearTicks();
  else setAllTicks();
}

export function clearTicks(): void {
  if (useSelectionStore.getState().ticked.size > 0) useSelectionStore.setState({ ticked: NONE });
}

/**
 * Hide what an action leaves of a conversation it takes out of the list (your
 * Sent copy, an unsent reply) until the list is read again, or the archived
 * conversation would stay as a row that is only your own reply. Returns the
 * undo; a change of view ends it too. A conversation is hidden only while ALL
 * its rows are leftovers, so a failed action or a new message shows it at once.
 */
export function hideLeftovers(emailIds: readonly string[]): () => void {
  if (emailIds.length === 0) return () => {};
  const viewKey = viewKeyNow();
  useSelectionStore.setState((state) => ({ leftovers: new Set([...leftoversIn(state, viewKey), ...emailIds]), leftoversIn: viewKey }));
  return () => {
    useSelectionStore.setState((state) => {
      if (state.leftoversIn !== viewKey) return state;
      const leftovers = new Set(state.leftovers);
      for (const id of emailIds) leftovers.delete(id);
      return { leftovers };
    });
  };
}

/** Whether a row is only what an action left behind. */
export const isLeftover = (thread: Pick<EmailThread, 'emails'>, leftovers: ReadonlySet<string>): boolean =>
  leftovers.size > 0 && thread.emails.every((email) => leftovers.has(email.id));

/**
 * The conversations the keys walk through, in the order on screen. With no list
 * up (an email fills the window) it is the order the list would show.
 */
export function navigableThreads(): readonly EmailThread[] {
  const { onScreen } = useSelectionStore.getState();
  if (onScreen) return onScreen;
  const leftovers = leftoversIn(useSelectionStore.getState(), viewKeyNow());
  return useEmailStore.getState().getNavigationThreads().filter((thread) => !isLeftover(thread, leftovers));
}
