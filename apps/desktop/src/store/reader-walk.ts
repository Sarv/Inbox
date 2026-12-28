/**
 * The conversations the reader went through since it was opened, and what still
 * belongs in the list they came from.
 *
 * Reading mail takes it out of "Important and unread", "Unread" and an unread
 * filter, and every list is read again in the background. A list that forgot the
 * mail just read lost the reader's place: "26 of 63" after "25 of 88", nothing
 * for Newer to go back to, and a next page that began behind mail nobody saw.
 */
import type { EmailRecord } from '@sarvinbox/core';

import { getCachedCategorySlugs } from '../components/email-list/CategoryBadges';
import { restoreRows } from '../utils/restore-rows';
import { emailMatchesLiveSearchFilter } from '../utils/search-filter';
import { placeInSections, threadMatchesSection, threadMatchesViewFilter, threadRowKey, type EmailThread } from '../utils/thread-utils';

import { inboxListFolder, sectionDataInScope, sectionsOf } from './inbox-scope';
import type { EmailStore } from './types';

/**
 * Every conversation opened since the reader opened (`threadRowKey`), with the
 * section it was listed in at that moment; null in a list without sections. A
 * new map for every change: `placedSections` sees by it that something did.
 */
let opened: ReadonlyMap<string, string | null> = new Map();
let openRow: string | null = null;
/** How deep each section was loaded when the reader opened: what the list goes back to. */
let depths = new Map<string, number>();
/** A list shows mail that is not in it any more, for the reader's sake. */
let kept = false;
/** The next mail is opened by {@link readOn}. */
let goingOn = false;
/** The next mail is opened by {@link pickMail}. */
let picking = false;
/** The open mail, when the user asked for this one. */
let picked: string | null = null;

const rowOf = (state: EmailStore, emailId: string): EmailRecord | undefined => {
  const isIt = (email: EmailRecord) => email.id === emailId;
  return state.emails?.find(isIt) ?? state.searchResults?.find(isIt)
    ?? Object.values(state.sectionData ?? {}).flatMap((section) => section.emails).find(isIt);
};

/** What the reader went through, for the lists that keep it in its place. */
export const openedRows = (): ReadonlyMap<string, string | null> => opened;

/**
 * Open the next mail from the reader: Older, Newer, or an action that goes on
 * to the next conversation. Beside the list that is what tells it from a mail
 * the user picks there, which ends the walk ({@link noteOpened}).
 */
export function readOn(open: () => void): void {
  goingOn = true;
  try { open(); } finally { goingOn = false; }
}

/**
 * The reader shows `state.selectedEmailId` now, and showed what `before` says
 * until now; nothing, and this is a new walk. So is a mail picked in the list
 * beside the reader: what was read until then goes where it belongs, or
 * "Unread" would fill up with read mail as long as the reader is open.
 * `sectionOf` is the section the list shows a conversation in at this moment.
 * Answers whether a walk began, and whether the list was read again with mail
 * in it only for the one before.
 */
export function noteOpened(
  state: EmailStore, before: Pick<EmailStore, 'selectedEmailId'>, sectionOf: (row: string) => string | null,
): { begins: boolean; left: boolean } {
  const row = state.selectedEmailId ? rowOf(state, state.selectedEmailId) : undefined;
  const key = row ? threadRowKey(row) : null;
  const section = key && !opened.has(key) ? sectionOf(key) : null;
  const goesOn = !!before.selectedEmailId
    && (state.viewMode === 'no-split' || goingOn || (!!key && opened.has(key)) || !rowOf(state, before.selectedEmailId));
  const left = !goesOn && kept;
  picked = picking ? state.selectedEmailId : null;
  if (!goesOn) {
    opened = new Map();
    kept = false;
  }
  if (!before.selectedEmailId) depths = new Map(Object.entries(sectionDataInScope(state)).map(([id, { offset }]) => [id, offset ?? 0]));
  openRow = key;
  if (key && !opened.has(key)) opened = new Map([...opened, [key, section]]);
  return { begins: !goesOn, left };
}

/** Open the mail whose row the user clicked, or opened with a key. */
export function pickMail(open: () => void): void {
  picking = true;
  try { open(); } finally { picking = false; }
}

/** Did the user ask for this very mail? Not when Delete, Undo, Older or Newer opened it. */
export const wasPicked = (emailId: string | null): boolean => !!emailId && picked === emailId;

/** Refresh beside the list: only the open mail keeps its place. */
export function forgetReadRows(): void {
  opened = new Map([...opened].filter(([key]) => key === openRow));
}

/** The reader closed: how many conversations it went through, whether the list still shows some only for it, and how deep the sections were before. */
export function endWalk(): { opened: number; kept: boolean; depths: ReadonlyMap<string, number> } {
  const walk = { opened: opened.size, kept, depths };
  opened = new Map();
  openRow = null;
  picked = null;
  kept = false;
  depths = new Map();
  return walk;
}

/**
 * `fresh`, just read again, with the conversations of `shown` (what the list
 * shows now) that the reader went through and that have left it since.
 */
export function withReaderRows(state: EmailStore, fresh: EmailRecord[], shown: readonly EmailRecord[]): EmailRecord[] {
  if (!state.selectedEmailId) return fresh;
  const open = shown.find((email) => email.id === state.selectedEmailId);
  const isKept = (key: string) => opened.has(key) || (!!open && threadRowKey(open) === key);
  const have = new Set(fresh.map(threadRowKey));
  const missing = shown.filter((email) => isKept(threadRowKey(email)) && !have.has(threadRowKey(email)));
  if (missing.length === 0) return fresh;
  kept = true;
  return restoreRows(fresh, shown, new Set(missing.map((email) => email.id)));
}

/** Does it match the quick filter over the list ("Filtered: Unread")? */
function matchesQuickFilter(state: EmailStore): (thread: EmailThread) => boolean {
  const { activeInboxFilter: filter } = state;
  if (!filter) return () => true;
  const folder = inboxListFolder(state);
  const slugs = getCachedCategorySlugs();
  return (thread) => threadMatchesViewFilter(thread, filter, slugs, folder);
}

/**
 * Is a conversation still one of this section's, by what its rows say now? The
 * same rule the list places its rows by, and the section queries read by.
 */
export function staysInSection(state: EmailStore, sectionId: string): (thread: EmailThread) => boolean {
  const sections = sectionsOf(state);
  const folder = inboxListFolder(state);
  const matches = matchesQuickFilter(state);
  return (thread) => matches(thread)
    && !!placeInSections([thread], sections, (row, filter) => threadMatchesSection(row, filter, folder)).get(sectionId)?.length;
}

/** The same for the list on screen when it has no sections: a section opened full size, a filter, a search, Starred. */
export function staysInList(state: EmailStore): (thread: EmailThread) => boolean {
  const { searchQuery, searchFilter, viewingSection, selectedVirtualFolder: view } = state;
  if (searchQuery) return (thread) => !searchFilter || thread.emails.some((email) => emailMatchesLiveSearchFilter(email, searchFilter));
  const section = viewingSection ? sectionsOf(state).find((each) => each.filter === viewingSection) : undefined;
  if (section) return staysInSection(state, section.id);
  const matches = matchesQuickFilter(state);
  return (thread) => matches(thread)
    && (view !== 'virtual-starred' || thread.isStarred) && (view !== 'virtual-important' || thread.isImportant);
}
