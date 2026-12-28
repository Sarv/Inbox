/**
 * Which conversations each section of the open inbox shows: the ONE answer for
 * the list, for the keys and the reader's Older and Newer, and for "3 of 40".
 *
 * `sectionData` holds what was read for each section. An action changes a
 * conversation after that (read, starred), and then it belongs in another
 * section, or under a quick filter in none, before the sections are read again.
 * With one rule for the list and another for the reader, Older beside the list
 * went round in a circle: the mail just read stood in the next section on
 * screen, and in the one before for the reader.
 */
import { getCachedCategorySlugs } from '../components/email-list/CategoryBadges';
import type { InboxSection } from '../config/inbox-types';
import {
  adjustTotalForFilteredOut, placeInSections, sortThreadsForDisplay, threadMatchesSection, threadMatchesViewFilter, type EmailThread,
} from '../utils/thread-utils';

import { inboxListFolder, sectionDataInScope, sectionPreviewSize, sectionsOf } from './inbox-scope';
import { openedRows } from './reader-walk';
import type { EmailStore } from './types';

export interface PlacedSection {
  section: InboxSection;
  threads: EmailThread[];
  /** All its conversations, also those that are not loaded. */
  total: number;
  hasMore: boolean;
  loading: boolean;
  page: number;
  /** How many are on the pages before this one. */
  start: number;
  failed: boolean;
  /** Rows that do not follow the ones above them (`sectionData[…].apart`). */
  apart?: Readonly<Record<string, number>>;
}

/** The last answer, and what it was worked out from: the list, the keys and the reader ask one after another. */
let last: { from: readonly unknown[]; placed: readonly PlacedSection[] } | null = null;

/**
 * Each conversation is in the first section it fits, as the section queries
 * choose it (`placeInSections`), once. One the reader is on, or came through,
 * stays in the section it was opened in until the reader leaves it. The totals
 * follow the rows.
 */
export function placedSections(state: EmailStore): readonly PlacedSection[] {
  const { inboxSections, inboxType, activeInboxFilter, selectedEmailId } = state;
  const data = sectionDataInScope(state);
  const folder = inboxListFolder(state);
  const opened = openedRows();
  const from = [data, inboxSections, inboxType, activeInboxFilter, selectedEmailId, folder, opened];
  if (last && from.every((value, i) => value === last!.from[i])) return last.placed;

  const sections = sectionsOf(state);
  const slugs = activeInboxFilter ? getCachedCategorySlugs() : [];
  const isOpen = (thread: EmailThread) => !!selectedEmailId && thread.emails.some((email) => email.id === selectedEmailId);
  const pool = new Map<string, EmailThread>();
  /** The section each of them was read for, and how many of its own a section does not show. */
  const readFor = new Map<string, string>();
  const gone = new Map<string, number>();
  const came = new Map<string, number>();
  const count = (counts: Map<string, number>, id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const { id } of sections) {
    for (const thread of data[id]?.threads ?? []) {
      const isShown = !pool.has(thread.threadId)
        && (opened.has(thread.threadId) || isOpen(thread) || threadMatchesViewFilter(thread, activeInboxFilter, slugs, folder));
      if (!isShown) { count(gone, id); continue; }
      pool.set(thread.threadId, thread);
      readFor.set(thread.threadId, id);
    }
  }

  const placed = placeInSections(sortThreadsForDisplay([...pool.values()]), sections, (thread, filter) => {
    const openedIn = opened.get(thread.threadId) ?? (isOpen(thread) ? readFor.get(thread.threadId) : null);
    const own = openedIn ? sections.find((section) => section.id === openedIn) : undefined;
    return own ? own.filter === filter : threadMatchesSection(thread, filter, folder);
  });
  for (const [id, threads] of placed) {
    for (const { threadId } of threads) {
      const origin = readFor.get(threadId)!;
      if (origin === id) continue;
      count(gone, origin);
      count(came, id);
    }
  }

  last = {
    from,
    placed: sections.map((section) => {
      const read = data[section.id];
      return {
        section,
        threads: placed.get(section.id) ?? [],
        total: adjustTotalForFilteredOut(read?.total, gone.get(section.id) ?? 0) + (came.get(section.id) ?? 0),
        hasMore: read?.hasMore ?? false,
        loading: read?.loading ?? false,
        page: read?.page ?? 0,
        start: (read?.page ?? 0) * sectionPreviewSize(section),
        failed: read?.failed ?? false,
        apart: read?.apart,
      };
    }),
  };
  return last.placed;
}

/** The section that shows a conversation, or undefined when none does. */
export const sectionShowing = (state: EmailStore, threadId: string): PlacedSection | undefined =>
  placedSections(state).find(({ threads }) => threads.some((thread) => thread.threadId === threadId));

/** Where a conversation stands in its section (0 is the first), counting the ones before it that are not loaded. */
export function placeInSection({ threads, start, apart }: PlacedSection, threadId: string): number {
  const index = threads.findIndex((thread) => thread.threadId === threadId);
  for (let i = index; i >= 0; i--) {
    const place = apart?.[threads[i].threadId];
    if (place !== undefined) return place + index - i;
  }
  return start + index;
}
