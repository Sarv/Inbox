import type { EmailRecord } from '@sarvinbox/core';
// Deep-import the SUBPATH, never the '@sarvinbox/core' barrel: the barrel pulls
// in imapflow/mailparser/nodemailer, which blow up the renderer at runtime with
// "Dynamic require of 'stream' is not supported". folder-mapping is pure (no
// imports at all), so the renderer shares the one implementation. Alias is
// declared in vite.config.ts, vitest.config.ts and tsconfig.json.
import { conversationFoldersOf, isDeletedOrJunkCopy, isDraftRow, SNOOZED_TAG, WAS_SNOOZED_TAG } from '@sarvinbox/core/conversation-membership';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { classifyFolder, isStarredFolder, STANDARD_FOLDER_MAP } from '@sarvinbox/core/folder-mapping';
import { accountLogLabel } from '@sarvinbox/core/log-labels';
import { createLogger } from '@sarvinbox/core/logger';

import { tryAgainText } from '../../components/connection-status';
import { entryEmailId, leftoversOf, mailViewOf } from '../../components/email-list/bulk-selection';
import { nextConversation } from '../../utils/next-conversation';
import { restoreRows } from '../../utils/restore-rows';
import { addTag, removeTag, hasTag } from '../../utils/tags';
import { buildThreads, threadRowCount, threadRowKey } from '../../utils/thread-utils';
import { reloadTrustedSenders } from '../../utils/trusted-senders';
import { foldersOfAccount } from '../account-folders';
import { showActionNotice } from '../action-notice';
import { requestConfirm } from '../confirm-service';
import { messagesDeleted } from '../deleted-drafts';
import { isInboxView, showsInboxSections } from '../inbox-scope';
import { staysListed } from '../leaves-list';
import { ownerOfLeavingMail } from '../leaving-mail';
import { listRowsPatch, rowOfOpenMail } from '../list-rows';
import { listedFolderOf, NOT_IN_TRASH_ANY_MORE_MESSAGE } from '../listed-folder';
import { pagedListOf } from '../paged-list';
import { beginRemoval, pendingRemovalIds } from '../pending-removals';
import { searchPlaceKey } from '../search-range';
import type { EmailActionsSlice, EmailStore, PendingDelete, SliceCreator } from '../types';
import { nextUndoOrder } from '../undo-order';

/**
 * At or above this many messages, a destructive bulk action prompts for
 * confirmation first — so an accidental select-all can't silently move/delete a
 * whole folder. An intentional user just clicks through.
 */
const log = createLogger('EmailActionsSlice');

const importanceTails = new WeakMap<object, Map<string, Promise<void>>>();

/** Keep confirmations and rollbacks ordered for one store/account/message. */
function serializeImportanceChange(store: object, key: string, run: () => Promise<void>): Promise<void> {
  let tails = importanceTails.get(store);
  if (!tails) { tails = new Map(); importanceTails.set(store, tails); }
  const previous = tails.get(key);
  const job = previous ? previous.catch(() => undefined).then(run) : run();
  tails.set(key, job);
  return job.finally(() => { if (tails.get(key) === job) tails.delete(key); });
}


export const BULK_CONFIRM_THRESHOLD = 20;

const BULK_ACTION_VERB: Record<string, string> = {
  delete: 'delete',
  spam: 'mark as spam',
  archive: 'archive',
  notspam: 'move to Inbox',
};

type SectionData = EmailStore['sectionData'];

type FolderFacts = Array<{ id: string; path: string; specialUse?: string | null }>;

/** What says which folder the list on screen shows. */
type ListState = { folders: FolderFacts } & Parameters<typeof listedFolderOf>[0];

/** Is the list on screen the Trash folder's (or a search in it)? Exact
 *  classification (special use, known path, exact last segment), never
 *  `path.includes('trash')`. */
function isTrashView(state: ListState): boolean {
  const listed = listedFolderOf(state);
  return !!listed && classifyFolder(listed) === 'trash';
}

/**
 * Is this message in Trash, so that deleting it means deleting it forever? The
 * message's own folder answers: its tags name every folder it is in, and
 * `folderId` the one it is filed in. Not the view: a Trash message opened from
 * a search is in Trash while the view is not, and a conversation shown in the
 * Trash view can hold a message that is still in the Inbox. The view speaks
 * only for a message nothing is loaded about.
 *
 * Every delete, single and bulk, asks here, so what is confirmed as "forever"
 * is what is deleted forever. Main has the last word: it deletes forever only
 * from a Trash folder, and only what was confirmed.
 */
function isMessageInTrash(get: () => EmailStore, id: string): boolean {
  const state = get();
  const row = resolveRowById(get, id);
  if (!row) return isTrashView(state);
  // Each real folder's path against the tags, not a substring: a label named
  // "Trash Pandas" must not count as the Trash folder. The folders are those of
  // the message's own account: another one's Trash can have any name.
  return STANDARD_FOLDER_MAP.trash.some((path) => (row.tags || '').includes('|' + path + '|'))
    || foldersOfAccount(state, state._accountIdFor(id)).some((folder) => classifyFolder(folder) === 'trash'
    && (folder.id === row.folderId || (row.tags || '').includes('|' + folder.path + '|')));
}

/**
 * Which of the chosen messages an action that takes mail away applies to. The
 * chosen ids are whole conversations, whose messages can be in several folders:
 * - in Trash, only the messages that are in Trash (the rest of the conversation
 *   was never thrown away);
 * - everywhere else, Delete leaves alone what is already in Trash. Sent copies
 *   are still taken: deleting a conversation deletes your replies with it.
 * When everything chosen is in Trash (a search that found only such mail), that
 * mail is what the user means, and so is a live mail that is open over the Trash
 * list. When nothing chosen is left (mail that has moved out of Trash since the
 * list was read), the user is told.
 */
function idsActionTakes(get: () => any, ids: string[], action: string): string[] {
  const state = get();
  const inTrash = (id: string) => isMessageInTrash(get, id);
  if (isTrashView(state)) {
    const taken = ids.filter(inTrash);
    if (taken.length === 0 && ids.includes(state.selectedEmailId)) return ids;
    if (taken.length === 0 && ids.length > 0) showActionNotice(NOT_IN_TRASH_ANY_MORE_MESSAGE);
    return taken;
  }
  if (action !== 'delete') return ids;
  const elsewhere = ids.filter((id) => !inTrash(id));
  return elsewhere.length > 0 ? elsewhere : ids;
}

/** Resolve an email row (for its tags) by id across every live state slice. */
function resolveRowById(get: any, id: string): { tags?: string; accountId?: string; threadId?: string; folderId?: string; messageId?: string | null } | undefined {
  const s = get();
  const inLists = s.emails.find((x: any) => x.id === id)
    || s.threadEmails.find((x: any) => x.id === id)
    || s.searchResults.find((x: any) => x.id === id);
  if (inLists) return inLists;
  const sd = s.sectionData || {};
  for (const key of Object.keys(sd)) {
    const hit = sd[key]?.emails?.find((x: any) => x.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** The account to open a row with: the one it is stamped with, or null for the active account's own rows. */
function accountOfRow(get: any, id: string | null): string | null {
  return (id && resolveRowById(get, id)?.accountId) || null;
}

/**
 * Build the confirmation prompt for a destructive action. Permanent
 * (irreversible) deletes always warn; large bulk actions warn with the count so
 * the user sees the blast radius before it happens. Shared by the single and
 * bulk delete paths so an "open mail → delete" and a "select-all → delete"
 * behave identically for the same danger.
 */
function destructiveConfirmOptions(action: string, count: number, permanent: boolean, accountCount = 1) {
  if (permanent) {
    return {
      title: 'Permanently delete',
      message: `Permanently delete ${count} message${count === 1 ? '' : 's'}? This can't be undone.`,
      confirmLabel: 'Delete forever',
      destructive: true,
    };
  }
  const verb = BULK_ACTION_VERB[action] ?? action;
  return {
    title: 'Confirm bulk action',
    message: action === 'delete' && accountCount > 1
      ? `You're about to move ${count} messages to Trash across ${accountCount} accounts. Find these messages in each account's Trash. Continue?`
      : `You're about to ${verb} ${count} messages. Continue?`,
    confirmLabel: `Yes, ${verb} ${count}`,
    destructive: action === 'delete' || action === 'spam',
  };
}

/** Remove email(s) from sectionData and rebuild threads for affected sections. A section counts
 *  conversations: one that keeps a message is still in it. */
function removeEmailsFromSectionData(
  sectionData: SectionData,
  emailIds: ReadonlySet<string>,
): SectionData | null {
  let changed = false;
  const updated = { ...sectionData };
  for (const [sectionId, sd] of Object.entries(updated)) {
    const newEmails = sd.emails.filter((e: any) => !emailIds.has(e.id));
    if (newEmails.length !== sd.emails.length) {
      const gone = threadRowCount(sd.emails) - threadRowCount(newEmails);
      updated[sectionId] = { ...sd, emails: newEmails, threads: buildThreads(newEmails), total: Math.max(0, sd.total - gone) };
      changed = true;
    }
  }
  return changed ? updated : null;
}

/**
 * Get the visible email pool (what the user actually sees in the list).
 * When searching, this is searchResults; otherwise it's the emails array.
 */
function getVisiblePool(state: any): any[] {
  if (state.searchQuery) return state.searchResults;
  return state.emails;
}

/**
 * The email to go to once `removed` leave the list the user was on `anchorId` in:
 * that of the conversation below it on screen, sections and accounts included.
 */
function emailAfterRemoval(state: EmailStore, removed: ReadonlySet<string>, anchorId: string): string | null {
  const next = nextConversation(state.getNavigationThreads(), removed, anchorId);
  return next && entryEmailId(next, mailViewOf(state));
}

/** The list and the search results without these messages, their totals included. A list that held none of them stays the same array. */
function listRowsWithout(state: EmailStore, ids: ReadonlySet<string>): ReturnType<typeof listRowsPatch> {
  const without = (rows: EmailRecord[]) => (rows.some((e) => ids.has(e.id)) ? rows.filter((e) => !ids.has(e.id)) : rows);
  return listRowsPatch(state, { emails: without(state.emails), searchResults: without(state.searchResults) });
}

/**
 * Take messages off every list at once, before main has answered, and go on to
 * the next row when the open one was among them. While the open conversation is
 * still in the list (one message of several was archived) the reader stays in
 * it; with `stayInThread` as long as any of its messages are left (one bubble of
 * a chat was deleted).
 */
function takeRowsOffScreen(
  get: () => any,
  set: (patch: any) => void,
  ids: ReadonlySet<string>,
  { stayInThread = false, extra = {} }: { stayInThread?: boolean; extra?: Record<string, unknown> } = {},
): void {
  const state = get();
  const { threadEmails, sectionData, selectedEmailId, highlightedEmailId } = state;
  const wasSelected = !!selectedEmailId && ids.has(selectedEmailId);
  const wasHighlighted = !!highlightedEmailId && ids.has(highlightedEmailId);
  const siblings = threadEmails.filter((e: any) => !ids.has(e.id));
  const staysOpen = siblings.length > 0 && siblings.length < threadEmails.length
    && (stayInThread || leftoversOf(threadEmails, ids, mailViewOf(state)).length === 0);
  const anchor = wasSelected ? selectedEmailId : wasHighlighted ? highlightedEmailId : null;
  const nextId = !anchor ? null
    : staysOpen ? siblings[siblings.length - 1].id : emailAfterRemoval(state, ids, anchor);

  const updates: any = {
    ...extra,
    ...listRowsWithout(state, ids),
    selectedEmailId: wasSelected ? nextId : selectedEmailId,
    // The next row can belong to another account ("All Inboxes"): its actions,
    // its conversation and its body are read from there.
    ...(wasSelected && !staysOpen ? { viewAccountId: accountOfRow(get, nextId) } : {}),
    highlightedEmailId: anchor ? nextId : highlightedEmailId,
    manuallyMarkedUnreadId: null,
  };
  if (siblings.length !== threadEmails.length) updates.threadEmails = siblings;
  const sections = removeEmailsFromSectionData(sectionData || {}, ids);
  if (sections) updates.sectionData = sections;
  set(updates);

  // A conversation we stay in is on screen already: reloading it would flicker.
  if (!wasSelected || !nextId || staysOpen) return;
  const next = resolveRowById(get, nextId) as { threadId?: string } | undefined;
  if (next?.threadId) get().loadThread(next.threadId);
}

/** Is a message of the SAME list in this one's conversation? All Inboxes can list one thread id for two accounts. */
function sameRowAs(row: any): (other: any) => boolean {
  const key = threadRowKey(row);
  return (other) => other.id === row.id || (!!row.threadId && threadRowKey(other) === key);
}

/** Which conversation of which account a loaded row is. The rows of the open conversation carry no
 *  account; they are the account's it was read from. Null for a row without a conversation. */
function conversationOf(state: EmailStore, row: any): string | null {
  if (!row?.threadId) return null;
  const reader = !row.accountId && state.threadEmails.includes(row) ? state.threadAccountId : null;
  return JSON.stringify([row.accountId ?? reader ?? state.activeAccountId ?? null, row.threadId]);
}

/**
 * Patch an email's tags in a flat list and recompute the thread-wide
 * aggregate (threadIsStarred/threadIsImportant) across the thread's loaded
 * emails. buildThreads prefers these SQL aggregates over tags, so an
 * optimistic tag change that leaves the stale aggregate behind is invisible.
 * Returns null when the email isn't in the list.
 */
function patchTagsWithThreadAggregate(
  list: any[],
  emailId: string,
  newTags: string,
  aggField: 'threadIsStarred' | 'threadIsImportant',
  tag: 'starred' | 'important',
): any[] | null {
  const idx = list.findIndex((e: any) => e.id === emailId);
  if (idx === -1) return null;
  const inThread = sameRowAs(list[idx]);
  const agg = list.some((e: any) =>
    inThread(e) && ((e.id === emailId ? newTags : e.tags) || '').includes(`|${tag}|`)
  );
  return list.map((e: any) => {
    if (e.id === emailId) return { ...e, tags: newTags, [aggField]: agg };
    if (inThread(e)) return { ...e, [aggField]: agg };
    return e;
  });
}

/**
 * Toggle the starred state across a WHOLE thread. The star icon reflects
 * the thread aggregate (threadIsStarred), and Gmail keeps the star on the
 * [Gmail]/Starred copy — a different record than the one in INBOX. So:
 *  - starring: add |starred| to the clicked email, set aggregate true.
 *  - unstarring: remove |starred| from EVERY copy in the thread (else a
 *    sibling copy keeps it and the aggregate re-lights), set aggregate false.
 * Returns a new list, or null if nothing changed.
 */
function setStarAcrossThread(
  list: any[],
  emailId: string,
  starred: boolean,
): any[] | null {
  const idx = list.findIndex((e: any) => e.id === emailId);
  if (idx === -1) return null;
  const inThread = sameRowAs(list[idx]);
  return list.map((e: any) => {
    if (starred) {
      // Only the clicked email gets the tag; whole thread reflects aggregate.
      if (e.id === emailId) return { ...e, tags: addTag(e.tags, 'starred'), threadIsStarred: true };
      if (inThread(e)) return { ...e, threadIsStarred: true };
      return e;
    }
    // Unstar: strip the tag from every copy in the thread.
    if (inThread(e)) return { ...e, tags: removeTag(e.tags, 'starred'), threadIsStarred: false };
    return e;
  });
}

/**
 * Move a conversation to the inbox section its star puts it in: starring takes
 * it from "everything else" into "Starred", unstarring back. (Important+unread
 * threads live in their own section and aren't moved by star changes.) `rowKey`
 * names its row in the list (`threadRowKey`). Changes `updated` in place; answers whether anything moved.
 */
function rebucketStarredThread(updated: SectionData, rowKey: string, starred: boolean, sections: Array<{ id: string; filter: string }>): boolean {
  const targetFilter = starred ? 'starred' : 'everything_else';
  const sourceFilter = starred ? 'everything_else' : 'starred';
  const targetId = sections.find((s) => s.filter === targetFilter)?.id;
  const sourceId = sections.find((s) => s.filter === sourceFilter)?.id;
  if (!targetId || !sourceId || !updated[sourceId] || !updated[targetId]) return false;
  const src = updated[sourceId];
  const moving = src.emails.filter((e) => threadRowKey(e) === rowKey);
  if (moving.length === 0) return false;
  const remaining = src.emails.filter((e) => threadRowKey(e) !== rowKey);
  const tgt = updated[targetId];
  const tgtEmails = [...tgt.emails, ...moving];
  updated[sourceId] = { ...src, emails: remaining, threads: buildThreads(remaining), total: Math.max(0, src.total - 1) };
  updated[targetId] = { ...tgt, emails: tgtEmails, threads: buildThreads(tgtEmails), total: tgt.total + 1 };
  return true;
}

/** Thread-aware star toggle across sectionData buckets (rebuilds threads). */
function setStarInSectionData(
  sectionData: SectionData,
  emailId: string,
  starred: boolean,
  sections: Array<{ id: string; filter: string }>,
): typeof sectionData | null {
  let changed = false;
  const updated = { ...sectionData };

  // 1) Flip the star tag wherever the email currently lives.
  let rowKey: string | undefined;
  for (const [sectionId, sd] of Object.entries(updated)) {
    const rec = sd.emails.find((e: any) => e.id === emailId);
    if (!rec) continue;
    if (rec.threadId) rowKey = threadRowKey(rec);
    const newEmails = setStarAcrossThread(sd.emails, emailId, starred);
    if (newEmails) {
      updated[sectionId] = { ...sd, emails: newEmails, threads: buildThreads(newEmails) };
      changed = true;
    }
  }

  // 2) Re-bucket the thread. Without this, a newly-starred mail stays in
  // Everything else until a reload.
  if (rowKey && rebucketStarredThread(updated, rowKey, starred, sections)) changed = true;

  return changed ? updated : null;
}

/** Update an email's tags in sectionData and rebuild threads for affected sections.
 * Pass aggField/aggTag for star/important so thread aggregates are recomputed too. */
function updateEmailInSectionData(
  sectionData: SectionData,
  emailId: string,
  newTags: string,
  aggField?: 'threadIsStarred' | 'threadIsImportant',
  aggTag?: 'starred' | 'important',
): SectionData | null {
  let changed = false;
  const updated = { ...sectionData };
  for (const [sectionId, sd] of Object.entries(updated)) {
    const idx = sd.emails.findIndex((e: any) => e.id === emailId);
    if (idx !== -1) {
      let newEmails: any[];
      if (aggField && aggTag) {
        newEmails = patchTagsWithThreadAggregate(sd.emails, emailId, newTags, aggField, aggTag)!;
      } else {
        newEmails = [...sd.emails];
        newEmails[idx] = { ...newEmails[idx], tags: newTags };
      }
      updated[sectionId] = { ...sd, emails: newEmails, threads: buildThreads(newEmails) };
      changed = true;
    }
  }
  return changed ? updated : null;
}

/** The star of every loaded message in the conversations of `ids`, before an action changes them on screen. */
function starsOfThreads(state: EmailStore, ids: ReadonlySet<string>): Map<string, { conversation: string | null; on: boolean }> {
  const rows: any[] = [...state.emails, ...state.threadEmails, ...state.searchResults, ...Object.values(state.sectionData ?? {}).flatMap((sd) => sd.emails)];
  const conversations = new Set(rows.filter((e) => ids.has(e.id)).map((e) => conversationOf(state, e)));
  return new Map(rows.map((e) => [e, conversationOf(state, e)] as const)
    .filter(([e, conversation]) => ids.has(e.id) || (conversation && conversations.has(conversation)))
    .map(([e, conversation]) => [e.id, { conversation, on: hasTag(e.tags || '||', 'starred') }]));
}

/**
 * Give messages back the star they had before a bulk star or unstar that main
 * refused for them: main has put it back in the database, and the list must say
 * the same. Each conversation's star, and the section it is in, then follow
 * from what its messages say now.
 */
function putStarsBack(get: () => EmailStore, set: (patch: Partial<EmailStore>) => void, stars: ReturnType<typeof starsOfThreads>, starred: boolean): void {
  const { emails, threadEmails, searchResults, sectionData, inboxSections } = get();
  const patched = (list: any[]) => [...stars].reduce((rows, [id, { on }]) => {
    const row = rows.find((e: any) => e.id === id);
    return row ? patchTagsWithThreadAggregate(rows, id, (on ? addTag : removeTag)(row.tags, 'starred'), 'threadIsStarred', 'starred')! : rows;
  }, list);
  const sections: SectionData = Object.fromEntries(Object.entries(sectionData ?? {}).map(([key, sd]) => {
    const rows = patched(sd.emails);
    return [key, rows === sd.emails ? sd : { ...sd, emails: rows, threads: buildThreads(rows) }];
  }));
  const listed = Object.values(sections).flatMap((sd) => sd.emails);
  for (const rowKey of new Set(listed.filter((e) => e.threadId && stars.has(e.id)).map(threadRowKey))) {
    const on = listed.some((e) => threadRowKey(e) === rowKey && hasTag(e.tags || '||', 'starred'));
    if (on !== starred) rebucketStarredThread(sections, rowKey, on, inboxSections);
  }
  set({ emails: patched(emails), threadEmails: patched(threadEmails), searchResults: patched(searchResults), sectionData: sections });
}

/** `update` applied to the listed emails in ONE array, in a single pass. Returns
 *  the SAME reference when nothing changed, so callers can skip that `set()` key. */
function mapEmailsInList(list: any[], idSet: Set<string>, update: (e: any) => any): any[] {
  let changed = false;
  const out = list.map((e: any) => {
    if (!idSet.has(e.id)) return e;
    const next = update(e);
    if (next !== e) changed = true;
    return next;
  });
  return changed ? out : list;
}

/** A tag flip as an email update: the same email object when the tags are unchanged. */
const tagUpdate = (apply: (t: string) => string) => (e: any) => {
  const cur = e.tags || '||';
  const nt = apply(cur);
  return nt === cur ? e : { ...e, tags: nt };
};

/** `update` across every sectionData section (one pass each), rebuilding a
 *  changed section's threads once. Returns null when nothing changed. */
function updateEmailsInSectionData(sectionData: SectionData, idSet: Set<string>, update: (e: any) => any): SectionData | null {
  let changed = false;
  const updated = { ...sectionData };
  for (const [sectionId, sd] of Object.entries(updated)) {
    const mapped = mapEmailsInList(sd.emails, idSet, update);
    if (mapped !== sd.emails) {
      updated[sectionId] = { ...sd, emails: mapped, threads: buildThreads(mapped) };
      changed = true;
    }
  }
  return changed ? updated : null;
}

/** Refresh backend-derived counts ONCE after a mail mutation (folders, category
 *  badges, and — for read-state changes — the per-account unread bells). The
 *  single source every action calls instead of hand-rolling the trio. */
function refreshMailCounts(get: any, opts: { unreadSummary?: boolean } = {}): void {
  get().loadFolders();
  get().refreshCategoryCounts();
  if (opts.unreadSummary) get().refreshUnreadSummary();
}

/**
 * `update` applied to these emails across every state slice + sectionData in
 * ONE `set()`. Returns whether anything changed. Tag flips (below) and the AI
 * record (`applyAiActions`) both go through it.
 */
function applyEmailUpdateAcrossState(
  get: any,
  set: any,
  idSet: Set<string>,
  update: (e: any) => any,
  extraUpdates: Record<string, unknown> = {},
): boolean {
  const { emails, threadEmails, searchResults, sectionData } = get();
  const updates: any = {};
  const ne = mapEmailsInList(emails, idSet, update); if (ne !== emails) updates.emails = ne;
  const nte = mapEmailsInList(threadEmails, idSet, update); if (nte !== threadEmails) updates.threadEmails = nte;
  const nse = mapEmailsInList(searchResults, idSet, update); if (nse !== searchResults) updates.searchResults = nse;
  const nsd = updateEmailsInSectionData(sectionData, idSet, update); if (nsd) updates.sectionData = nsd;
  // `extraUpdates` counts: marking an ALREADY-unread row unread changes no tag
  // but must still record `manuallyMarkedUnreadId`, and the caller reads the
  // return value as "there is something to persist".
  if (Object.keys(updates).length === 0 && Object.keys(extraUpdates).length === 0) return false;
  set({ ...updates, ...extraUpdates });
  return true;
}

/**
 * THE shared optimistic "flip the read tag on a set of emails" primitive. It
 * applies the change across every state slice + sectionData in ONE `set()` and
 * returns whether anything actually changed. Single-email `markAsRead` and
 * `bulkMarkRead` BOTH route through this — the ONLY things that differ per
 * action are the id list and which background IPC persists it (a per-account
 * `markRead` for one row vs. one `bulkAction` for many). This is what makes a
 * "select all → mark read" one batched state update + one render instead of N.
 */
function applyTagsAcrossState(
  get: any,
  set: any,
  idSet: Set<string>,
  apply: (t: string) => string,
  extraUpdates: Record<string, unknown> = {},
): boolean {
  return applyEmailUpdateAcrossState(get, set, idSet, tagUpdate(apply), extraUpdates);
}

function applyOptimisticRead(get: any, set: any, ids: string[], read: boolean): boolean {
  const apply = (t: string) => (read ? addTag(t, 'read') : removeTag(t, 'read'));
  return applyTagsAcrossState(
    get,
    set,
    new Set(ids),
    apply,
    read ? {} : { manuallyMarkedUnreadId: ids.length === 1 ? ids[0] : null },
  );
}

/**
 * Group email ids by their OWNING account (unified "All Inboxes" rows carry an
 * `accountId`), so a bulk action can be dispatched to each account's own DB and
 * IMAP engine. Single-account rows use the current active account id, captured
 * now so a later account switch cannot retarget an awaited action. MUST be resolved
 * BEFORE any optimistic state mutation — removal-style actions (delete/archive)
 * clear the rows from state, after which the account can no longer be resolved.
 *
 * Without this, bulk actions ran only against the active account's DB, so on a
 * multi-account unified view any row owned by another account was silently
 * skipped — e.g. "mark all read" never clearing another account's unread mail.
 */
function groupIdsByAccount(get: any, emailIds: string[]): Map<string | undefined, string[]> {
  const byAccount = new Map<string | undefined, string[]>();
  for (const id of emailIds) {
    const acct = get()._accountIdFor(id);
    const list = byAccount.get(acct) ?? [];
    list.push(id);
    byAccount.set(acct, list);
  }
  return byAccount;
}

type BulkActionResult = {
  processedIds: string[]; failedIds: string[]; queuedIds: string[];
  /** Left where they are because the action is not for them (the user's own replies in a spam report). */
  skippedIds: string[];
  /** Main's sentences for what failed, each once. */
  reasons: string[];
};

/** One IPC per owning account; accept only the ids the backend acknowledged. */
async function dispatchBulkByAccount(grouped: Map<string | undefined, string[]>, action: string, allowPermanent = false, requestId?: string): Promise<BulkActionResult> {
  const results = await Promise.all([...grouped.entries()].map(async ([acct, ids]): Promise<BulkActionResult> => {
    try {
      const result = await (requestId
        ? window.electronAPI.emails.bulkAction(ids, action, acct, allowPermanent, requestId)
        : window.electronAPI.emails.bulkAction(ids, action, acct, allowPermanent)) as {
        success: boolean;
        error?: string;
        data?: { processedIds: string[]; failedIds: string[]; queuedIds?: string[]; skippedIds?: string[] };
      };
      const reasons = result.error ? [result.error] : [];
      if (!result.data) {
        return { processedIds: result.success ? ids : [], failedIds: result.success ? [] : ids, queuedIds: [], skippedIds: [], reasons };
      }
      const failed = new Set(result.data.failedIds);
      const skipped = new Set(result.data.skippedIds ?? []);
      const accepted = new Set([...result.data.processedIds, ...(result.data.queuedIds ?? [])]);
      return {
        processedIds: ids.filter((id) => accepted.has(id) && !failed.has(id)),
        // An omitted id is unprocessed, not a successful optimistic removal.
        failedIds: ids.filter((id) => failed.has(id) || (!accepted.has(id) && !skipped.has(id))),
        queuedIds: ids.filter((id) => result.data!.queuedIds?.includes(id) && !failed.has(id)),
        skippedIds: ids.filter((id) => skipped.has(id) && !failed.has(id)),
        reasons,
      };
    } catch (error) {
      log.warn(`bulk action failed for account ${accountLogLabel(acct, '(active)')}:`, errorDiagnostic(error));
      return { processedIds: [], failedIds: ids, queuedIds: [], skippedIds: [], reasons: [] };
    }
  }));
  return {
    processedIds: results.flatMap((result) => result.processedIds),
    failedIds: results.flatMap((result) => result.failedIds),
    queuedIds: results.flatMap((result) => result.queuedIds),
    skippedIds: results.flatMap((result) => result.skippedIds),
    reasons: [...new Set(results.flatMap((result) => result.reasons))],
  };
}

/**
 * Hear from main which rows of one request stand in their new folder: long
 * before its answer, when the mail server is slow. `requestId` goes along with
 * the request; call `stop` once it is answered.
 */
function followPlacement(action: string, onPlaced: (ids: string[]) => void): { requestId?: string; stop: () => void } {
  const onProgress = window.electronAPI.emails.onBulkActionProgress;
  if (!onProgress) return { stop: () => {} };
  const requestId = crypto.randomUUID();
  const stop = onProgress((progress) => {
    if (progress.requestId === requestId && progress.action === action) onPlaced(progress.emailIds);
  });
  return { requestId, stop };
}

/** Say how many messages an action could not be applied to, and why when main said so. */
function reportBulkFailure(action: string, failedCount: number, reasons: string[], connectionStatus: string): void {
  if (failedCount === 0) return;
  const verb = BULK_ACTION_VERB[action] ?? action;
  const why = reasons.length > 0 ? reasons.join(' ') : tryAgainText(connectionStatus);
  showActionNotice(`Could not ${verb} ${failedCount} message${failedCount === 1 ? '' : 's'}. ${why}`);
}

/** A failed removal must not insert the old page into a different view. */
function bulkRemovalViewKey(state: EmailStore): string {
  return JSON.stringify([
    state.activeAccountId, state.selectedFolderId, state.selectedVirtualFolder,
    state.viewingAICategory, state.viewingSection, state.viewingSnoozed,
    state.searchQuery, searchPlaceKey(state), state.searchInterpretation, state.activeInboxFilter,
    state.emailsPage, state.searchPage, state.inboxType,
  ]);
}

/** Main's answer to one message's delete (emails:delete or emails:moveToTrash). */
type SingleDeleteAnswer = { success: boolean; error?: string; movedToTrash?: boolean; gone?: boolean; undoId?: string };

/**
 * How long Undo of a delete is on offer. Main holds the server change for the
 * same time (UNDO_WINDOW_MS in electron/services/held-mail-change.ts); it is
 * main that decides whether an Undo still comes in time.
 */
export const UNDO_DELETE_MS = 5000;

/** What the user is told when an Undo main could not carry out came with no sentence. */
export const UNDO_DELETE_FAILED_MESSAGE =
  'Could not undo this. If the email is in Trash, you can move it back from there.';

/**
 * What the user is told when a confirmed "Delete forever" found the message
 * filed outside Trash (a conversation's message still in Inbox or Sent, shown
 * in the Trash view) and main moved it to Trash instead.
 */
export const MOVED_TO_TRASH_INSTEAD_MESSAGE =
  'This email was not in Trash yet, so it was moved to Trash instead of being deleted forever. Delete it from Trash to remove it for good.';

/** A refused single delete's sentence when main's answer carried none. */
export const SINGLE_DELETE_FAILED_MESSAGE = 'Could not delete the email. Try again.';

/**
 * Put a row a single delete took off the screen back: into the flat list and
 * the search results it was taken out of, into Inbox and All Inboxes by reading
 * them again, and into the open conversation. A result found by a search of all
 * mail is not a row of the folder behind that search. Undo and a delete main
 * refused share it; both have the message back in the database.
 */
function putDeletedRowBack(
  get: () => EmailStore,
  set: (partial: Partial<EmailStore>) => void,
  entry: Pick<PendingDelete, 'email' | 'listed' | 'heldBy'>,
): void {
  const { email } = entry;
  if (!email) return;
  if (entry.listed) {
    const { emails, searchQuery, searchResults } = get();
    const withRow = (rows: EmailRecord[]) => (rows.some((e) => e.id === email.id) ? rows : [...rows, email].sort((a, b) => b.date - a.date));
    set(listRowsPatch(get(), {
      emails: entry.heldBy.emails ? withRow(emails) : emails,
      searchResults: searchQuery && entry.heldBy.searchResults ? withRow(searchResults) : searchResults,
    }));

    void get().refreshInboxView().catch(() => {});
  }
  // The open conversation lost the bubble too: re-read it from the database, and
  // quietly, for an answer may be being written below it.
  if (email.threadId && get().threadEmails.some((e) => e.threadId === email.threadId)) {
    void get().loadThread(email.threadId, { quiet: true });
  }
}

/**
 * Settle a single delete with main's answer. Never silent: a refusal puts the
 * row back on screen (only into the view it was taken from; a different view
 * was read from the database, which still holds it) and shows main's sentence;
 * a "Delete forever" main turned into a move to Trash says so. An email main
 * no longer holds (`gone`) stays off the screen without a message.
 */
function settleSingleDelete(
  get: () => EmailStore,
  set: (partial: Partial<EmailStore>) => void,
  entry: PendingDelete,
  answer: SingleDeleteAnswer,
): void {
  if (answer.success) {
    if (answer.movedToTrash) showActionNotice(MOVED_TO_TRASH_INSTEAD_MESSAGE);
    return;
  }
  if (answer.gone) return;
  if (entry.viewKey === bulkRemovalViewKey(get())) putDeletedRowBack(get, set, entry);
  showActionNotice(answer.error || SINGLE_DELETE_FAILED_MESSAGE);
}

/** Whether a section of the sectioned inbox lists this message. */
function sectionsHold(sectionData: EmailStore['sectionData'] | null | undefined, emailId: string): boolean {
  return Object.values(sectionData ?? {}).some((section) => section.emails?.some((email) => email.id === emailId));
}

/** Ask main to delete one message: forever when the user confirmed it (`inTrash`), else to Trash. */
async function requestSingleDelete(emailId: string, accountId: string | undefined, inTrash: boolean): Promise<SingleDeleteAnswer> {
  try {
    // `true`: deleteEmail asked "delete forever" before an inTrash delete.
    return inTrash
      ? await window.electronAPI.emails.delete(emailId, accountId, true)
      : await window.electronAPI.emails.moveToTrash(emailId, accountId);
  } catch (error) {
    log.warn('deleteEmail request failed:', errorDiagnostic(error));
    return { success: false };
  }
}

/**
 * Read the open list again once main has taken mail out of it. A paged list
 * always: its page is filled up again from the next one and its total is asked
 * for, or the last mail could not be reached. An inbox in its sections, which
 * keep their own numbers, only when what is on screen cannot be right: no rows
 * at all, or sections read while main was still at it (`beginRemoval`), a row
 * short or without the rows main refused.
 */
async function refreshListAfterRemoval(get: () => EmailStore, readMeanwhile: boolean): Promise<void> {
  const state = get();
  if (state.searchQuery) return;
  if (pagedListOf(state) || (isInboxView(state) && (readMeanwhile || state.emails.length === 0))) await state.refreshInboxView();
}

/** Refill the page a message was taken from, as the bulk path does: without it,
 *  deleting the last row of a category leaves an empty page with no pager. */
async function refillAfterRemoval(get: () => EmailStore, set: (partial: Partial<EmailStore>) => void, readMeanwhile: boolean): Promise<void> {
  const category = get().viewingAICategory;
  if (!category) return refreshListAfterRemoval(get, readMeanwhile);
  set({ emailsTotal: 0 });
  await get().goToEmailPage(get().emailsPage);
  if (get().viewingAICategory === category && get().emails.length === 0 && get().emailsPage > 0) {
    await get().goToEmailPage(0);
  }
  // Another message can still be on its way out: main lists it until it has answered.
  hidePendingRemovals(get, set);
}

/** The next page can be deleted while a previous batch is still syncing. Any batch's
 *  requery must retain the optimistic removal of every one that is still pending. */
function hidePendingRemovals(get: () => EmailStore, set: (patch: Partial<EmailStore>) => void): void {
  const ids = pendingRemovalIds(get);
  if (ids.size === 0) return;
  const current = get();
  const sections = removeEmailsFromSectionData(current.sectionData, ids);
  set({
    ...listRowsWithout(current, ids),
    threadEmails: current.threadEmails.filter((email) => !ids.has(email.id)),
    ...(sections ? { sectionData: sections } : {}),
  });
}

/** Wait for an older read to finish before requesting the post-mutation page. */
async function waitForRemovalViewIdle(
  get: () => EmailStore,
  subscribe: (listener: () => void) => () => void,
  viewKey: string,
  isLoading: (state: EmailStore) => boolean,
): Promise<boolean> {
  while (bulkRemovalViewKey(get()) === viewKey) {
    if (!isLoading(get())) return true;
    await new Promise<void>((resolve) => {
      const unsubscribe = subscribe(() => {
        if (bulkRemovalViewKey(get()) !== viewKey || !isLoading(get())) {
          unsubscribe();
          resolve();
        }
      });
    });
  }
  return false;
}

/** Re-read the same offset: removing a page shifts the following rows into it. */
async function refillAfterBulkRemoval(
  get: () => EmailStore,
  set: (patch: Partial<EmailStore>) => void,
  subscribe: (listener: () => void) => () => void,
  viewKey: string,
  originalSections: EmailStore['sectionData'],
  processedIds: Set<string>,
  hasFailures: boolean,
  hidePendingRows: () => void,
  reloadAllSections = false,
): Promise<void> {
  const isLoading = (state: EmailStore) => state.searchQuery
    ? state.searching || state.searchingServer
    : state.loadingEmails || state.loadingMoreEmails;
  while (isLoading(get())) {
    if (!await waitForRemovalViewIdle(get, subscribe, viewKey, isLoading)) return;
  }
  if (bulkRemovalViewKey(get()) !== viewKey) return;

  const state = get();
  if (state.searchQuery) {
    set({ searchTotal: 0 });
    await get().goToSearchPage(state.searchPage);
    if (bulkRemovalViewKey(get()) === viewKey) hidePendingRows();
    if (bulkRemovalViewKey(get()) === viewKey && !hasFailures && get().searchResults.length === 0 && state.searchPage > 0) {
      await get().goToSearchPage(0);
      hidePendingRows();
    }
    return;
  }

  if (showsInboxSections(state)) {
    for (const section of state.inboxSections) {
      const original = originalSections[section.id];
      if (section.filter === 'none' || (!reloadAllSections && !original?.emails.some((email) => processedIds.has(email.id)))) continue;
      const page = original?.page ?? 0;
      const isSectionLoading = (current: EmailStore) => current.sectionData[section.id]?.loading || current.sectionLoading.has(section.id);
      while (isSectionLoading(get())) {
        if (!await waitForRemovalViewIdle(get, subscribe, viewKey, isSectionLoading)) return;
      }
      if (bulkRemovalViewKey(get()) !== viewKey) return;
      if ((get().sectionData[section.id]?.page ?? 0) !== page) continue;
      if (page === 0) await get().loadSectionEmails(section.id);
      else await get().goToSectionPage(section.id, page);
      if (bulkRemovalViewKey(get()) !== viewKey) return;
      hidePendingRows();
      if (!hasFailures && get().sectionData[section.id]?.emails.length === 0 && page > 0) {
        await get().loadSectionEmails(section.id);
        if (bulkRemovalViewKey(get()) === viewKey) hidePendingRows();
      }
    }
    return;
  }

  set({ emailsTotal: 0 });
  await get().goToEmailPage(state.emailsPage);
  if (bulkRemovalViewKey(get()) === viewKey) hidePendingRows();
  if (bulkRemovalViewKey(get()) === viewKey && !hasFailures && get().emails.length === 0 && state.emailsPage > 0) {
    await get().goToEmailPage(0);
    hidePendingRows();
  }
}

/** Read flags can remove search matches or move mail between inbox sections. */
function readChangeAffectsView(state: EmailStore): boolean {
  if (typeof state.activeInboxFilter?.isUnread === 'boolean') return true;
  if (state.searchQuery) return typeof state.searchFilter?.isUnread === 'boolean';
  const movedByRead = (filter: string) => ['unread', 'read', 'important_unread'].includes(filter);
  if (state.viewingSection) return movedByRead(state.viewingSection) || state.viewingSection === 'everything_else';
  return showsInboxSections(state) && state.inboxSections.some((section) => movedByRead(section.filter));
}

/** What the window showed before an action took rows off it, for the rows main could not do it to. */
interface ViewSnapshot extends Pick<EmailStore,
  'emails' | 'searchResults' | 'threadEmails' | 'sectionData' | 'selectedEmailId' | 'highlightedEmailId' | 'threadAccountId' | 'viewAccountId'> {
  viewKey: string;
}

function snapshotView(state: EmailStore): ViewSnapshot {
  return {
    viewKey: bulkRemovalViewKey(state),
    emails: state.emails, searchResults: state.searchResults, threadEmails: state.threadEmails,
    sectionData: state.sectionData || {}, selectedEmailId: state.selectedEmailId,
    highlightedEmailId: state.highlightedEmailId, threadAccountId: state.threadAccountId, viewAccountId: state.viewAccountId,
  };
}

/**
 * Put the rows an action failed for back where they were: only those rows, and
 * only while the view they came from is still on screen (any other view was read
 * from the database, which still holds them). `wentTo` is the row the action
 * moved on to: a user still on it is taken back to the message that stayed.
 */
function putFailedRowsBack(
  get: () => EmailStore,
  set: (partial: Partial<EmailStore>) => void,
  snapshot: ViewSnapshot,
  failedIds: Set<string>,
  optimisticSections: EmailStore['sectionData'] | null | undefined,
  wentTo: string | null = null,
): void {
  const current = get();
  if (failedIds.size === 0 || bulkRemovalViewKey(current) !== snapshot.viewKey) return;
  const rollback: Partial<EmailStore> = listRowsPatch(current, {
    emails: restoreRows(current.emails, snapshot.emails, failedIds),
    searchResults: restoreRows(current.searchResults, snapshot.searchResults, failedIds),
  });
  const selectionFailed = !!snapshot.selectedEmailId && failedIds.has(snapshot.selectedEmailId);
  if (wentTo && selectionFailed && current.selectedEmailId === wentTo) {
    rollback.threadEmails = snapshot.threadEmails;
    rollback.threadAccountId = snapshot.threadAccountId;
    rollback.selectedEmailId = snapshot.selectedEmailId;
    rollback.highlightedEmailId = snapshot.highlightedEmailId;
    rollback.viewAccountId = snapshot.viewAccountId;
  } else if (current.threadAccountId === snapshot.threadAccountId
    // Do not put the old conversation into a message opened during the IPC.
    && (current.selectedEmailId == null || current.selectedEmailId === snapshot.selectedEmailId)
    && (!current.threadEmails.length || current.threadEmails[0]?.threadId === snapshot.threadEmails[0]?.threadId)) {
    rollback.threadEmails = restoreRows(current.threadEmails, snapshot.threadEmails, failedIds);
    if (current.selectedEmailId == null && selectionFailed) {
      rollback.selectedEmailId = snapshot.selectedEmailId;
      rollback.viewAccountId = snapshot.viewAccountId;
    }
    if (current.highlightedEmailId == null && snapshot.highlightedEmailId && failedIds.has(snapshot.highlightedEmailId)) rollback.highlightedEmailId = snapshot.highlightedEmailId;
  }
  const sectionData = { ...(current.sectionData || {}) };
  for (const [key, original] of Object.entries(snapshot.sectionData)) {
    const section = sectionData[key];
    if (!section || section.page !== original.page) continue;
    const restored = restoreRows(section.emails, original.emails, failedIds);
    if (restored === section.emails) continue;
    sectionData[key] = {
      ...section, emails: restored, threads: buildThreads(restored),
      // A refreshed count already includes failures; only undo our own
      // optimistic decrement when that section was not reloaded meanwhile.
      total: section === optimisticSections?.[key]
        ? section.total + threadRowCount(restored) - threadRowCount(section.emails) : section.total,
    };
  }
  rollback.sectionData = sectionData;
  set(rollback);
}

/** Main's answer to an action that takes one message, or several, out of the view. */
type RemovalAnswer = { success: boolean; error?: string; gone?: boolean; data?: { failedIds?: string[] } };

/**
 * Take messages out of the view at once, ask main, and settle with its answer:
 * the rows it could not do come back with its sentence. `request` must already
 * carry the account: once the rows are off the screen, nothing says whose they
 * were. With `stays` the list goes on listing them (`staysListed`): it is only
 * read again. It may say before its answer that rows are `placed`: then the page
 * is read again without waiting for the mail server. Answers whether anything was
 * done.
 */
async function removeAndAsk(
  get: () => EmailStore,
  set: (partial: Partial<EmailStore>) => void,
  ids: string[],
  request: (placed: (ids: string[]) => void) => Promise<RemovalAnswer>,
  failure: string,
  stays = false,
): Promise<boolean> {
  const snapshot = snapshotView(get());
  const removalAnswered = beginRemoval(get, stays ? [] : ids);
  if (!stays) takeRowsOffScreen(get, set, new Set(ids));
  const wentTo = snapshot.selectedEmailId === get().selectedEmailId ? null : get().selectedEmailId;
  const optimisticSections = get().sectionData;

  let earlyRefill = Promise.resolve();
  const onPlaced = (placed: string[]) => {
    removalAnswered.placed(placed);
    get().loadFolders();
    get().refreshCategoryCounts();
    earlyRefill = earlyRefill.then(() => (stays ? rereadListInPlace(get, snapshot.viewKey) : refillAfterRemoval(get, set, false)))
      .catch((error) => log.error('filling the page while the mail server works failed:', errorDiagnostic(error)));
  };

  let answer: RemovalAnswer;
  try {
    answer = await request(onPlaced);
  } catch (error) {
    log.warn('the request to take messages out of the view failed:', errorDiagnostic(error));
    answer = { success: false };
  }
  await earlyRefill;
  // A message main no longer holds is gone from the list, as it should be.
  const failedIds = answer.gone ? [] : answer.data?.failedIds ?? (answer.success ? [] : ids);
  const readMeanwhile = removalAnswered(failedIds);
  if (failedIds.length > 0) {
    putFailedRowsBack(get, set, snapshot, new Set(failedIds), optimisticSections, wentTo);
    const why = answer.error || failure;
    showActionNotice(ids.length === 1 ? why : `${failedIds.length} of ${ids.length} messages stayed where they were. ${why}`);
  }
  get().loadFolders();
  // Mail that changed folder also changes the unread-per-category badges.
  get().refreshCategoryCounts();
  if (stays) await rereadListInPlace(get, snapshot.viewKey);
  else await refillAfterRemoval(get, set, readMeanwhile);
  return failedIds.length < ids.length;
}

/** Read the page on screen again, a search's too: its rows say which folder they are in. */
async function rereadListInPlace(get: () => EmailStore, viewKey: string): Promise<void> {
  const state = get();
  if (bulkRemovalViewKey(state) !== viewKey) return;
  if (state.searchQuery) await state.goToSearchPage(state.searchPage);
  else await state.refreshInboxView();
}

/** What the user is told when a refused action came without a sentence of main's. */
const ACTION_FAILED_MESSAGE = {
  archive: 'Could not archive the email. Try again.',
  spam: 'Could not report the email as spam. Try again.',
  notspam: 'Could not move the email out of Spam. Try again.',
  move: 'Could not move the email to that folder. Try again.',
  copy: 'Could not copy the email to that folder. Try again.',
  snooze: 'Could not snooze the email. Try again.',
  unsnooze: 'Could not unsnooze the email. Try again.',
};

type SnoozeState = Partial<Pick<EmailRecord, 'tags' | 'snoozeUntil' | 'returnedAt'>>;

/** Give a row the snooze of `from`, and leave everything else of it alone. */
const withSnoozeOf = (from: SnoozeState) => (row: EmailRecord): EmailRecord => {
  const tags = [SNOOZED_TAG, WAS_SNOOZED_TAG].reduce(
    (list, tag) => (hasTag(from.tags, tag) ? addTag(list, tag) : removeTag(list, tag)), row.tags);
  return { ...row, tags, snoozeUntil: from.snoozeUntil ?? null, returnedAt: from.returnedAt ?? null };
};

/**
 * Snooze conversations, or end their snooze: on screen at once, then in the
 * database of each one's own account. `ids` are the messages of them that are
 * loaded. Main does the whole conversation of the one it is asked about, also
 * what a search or a category tab has not loaded. The ones main could not do go
 * back to what they were, with one message why.
 */
async function changeSnooze(
  get: () => EmailStore,
  set: (patch: Partial<EmailStore>) => void,
  ids: string[],
  { leaves, failure }: { leaves: boolean; failure: string },
  { becomes, ask }: {
    becomes: SnoozeState;
    ask: (emailId: string, accountId: string | undefined) => Promise<{ success: boolean; error?: string; gone?: boolean }>;
  },
): Promise<void> {
  if (ids.length === 0) return;
  // Read now: once a row is off the screen, nothing says whose it was.
  const conversations = new Map<string, { accountId: string | undefined; ids: string[] }>();
  for (const id of ids) {
    const key = conversationOf(get(), resolveRowById(get, id)) ?? id;
    const known = conversations.get(key);
    if (known) known.ids.push(id);
    else conversations.set(key, { accountId: get()._accountIdFor(id), ids: [id] });
  }
  const request = async (): Promise<RemovalAnswer> => {
    const failedIds: string[] = [];
    let error: string | undefined;
    for (const { accountId, ids: loaded } of conversations.values()) {
      try {
        let answer: Awaited<ReturnType<typeof ask>> | undefined;
        // One of them may have been deleted since: the next one stands for it.
        for (const id of loaded) {
          answer = await ask(id, accountId);
          if (!answer.gone) break;
        }
        // Mail that is not there any more has left the list as it should.
        if (answer?.success || (leaves && answer?.gone)) continue;
        error ??= answer?.error;
      } catch (thrown) {
        log.warn('a snooze could not be changed:', errorDiagnostic(thrown));
      }
      failedIds.push(...loaded);
    }
    return { success: failedIds.length === 0, error, data: { failedIds } };
  };

  if (leaves) {
    await removeAndAsk(get, set, ids, request, failure);
  } else {
    const before = new Map(ids.map((id) => [id, resolveRowById(get, id) as SnoozeState | undefined]));
    applyEmailUpdateAcrossState(get, set, new Set(ids), withSnoozeOf(becomes));
    const answer = await request();
    const failedIds = answer.data?.failedIds ?? [];
    for (const id of failedIds) applyEmailUpdateAcrossState(get, set, new Set([id]), withSnoozeOf(before.get(id) ?? {}));
    if (failedIds.length > 0) {
      const why = answer.error || failure;
      showActionNotice(ids.length === 1 ? why : `${failedIds.length} of ${ids.length} messages stayed as they were. ${why}`);
    }
    refreshMailCounts(get);
    if (get().searchQuery) {
      const failed = new Set(failedIds);
      const asleep = hasTag(becomes.tags, SNOOZED_TAG);
      await settleListBehindSearch(get, set, asleep ? [...conversations].filter(([, { ids: loaded }]) => !loaded.some((id) => failed.has(id))).map(([key]) => key) : []);
    }
  }
  // The next conversations of the page, and what the numbers on it say now.
  await get()._reloadCurrentView();
}

/**
 * The list a search was started from is on screen again when the search is
 * closed, without being read again: `asleep`, the conversations that were
 * snoozed in the search, must not stand in it any more.
 */
async function settleListBehindSearch(get: () => EmailStore, set: (patch: Partial<EmailStore>) => void, asleep: readonly string[]): Promise<void> {
  const state = get();
  if (state.viewingSnoozed) {
    await state.goToEmailPage(state.emailsPage);
    return;
  }
  if (isInboxView(state) && !state.viewingAICategory) {
    await state.refreshInboxView();
    return;
  }
  const folders = conversationFoldersOf(state.folders);
  const stays = (row: EmailRecord) => !asleep.includes(conversationOf(state, row) ?? row.id)
    // Trash, Spam and Drafts go on listing theirs.
    || isDeletedOrJunkCopy(row.tags, folders) || isDraftRow(row.tags, folders);
  const emails = state.emails.filter(stays);
  if (emails.length < state.emails.length) set({ emails });
}

/** Move and Copy go to ONE folder, and a folder belongs to one account. */
export const ONE_ACCOUNT_AT_A_TIME_MESSAGE =
  'The selected messages belong to different accounts. Move or copy the messages of one account at a time.';

/**
 * Shared optimistic core for user Move/Copy to an arbitrary folder (single &
 * bulk). MOVE removes the rows from every view (they left this folder); the ones
 * main could not move come back with its sentence. COPY leaves them in place.
 * One IPC call — the single-vs-bulk endpoint is chosen by count. Kept
 * module-level so both the toolbar (one id) and bulk-bar (many) go through
 * identical logic. The folder is `ids`' own account's: the picker lists that
 * account's folders, and two accounts can have a folder with the same id.
 */
async function applyFolderPlacement(
  get: () => EmailStore,
  set: (patch: Partial<EmailStore>) => void,
  chosen: string[],
  destFolderId: string,
  mode: 'move' | 'copy',
): Promise<boolean> {
  const ids = idsActionTakes(get, [...new Set(chosen)], mode);
  if (ids.length === 0 || !destFolderId) return false;
  const accounts = [...groupIdsByAccount(get, ids).keys()];
  if (accounts.length > 1) { showActionNotice(ONE_ACCOUNT_AT_A_TIME_MESSAGE); return false; }
  const [accountId] = accounts;
  const { emails } = window.electronAPI;
  /** Of several at once main says first that they stand in the folder, and answers when the mail server has followed. */
  const askForMany = async (ask: typeof emails.bulkMoveToFolder, onPlaced: (ids: string[]) => void): Promise<RemovalAnswer> => {
    const { requestId, stop } = followPlacement(mode, onPlaced);
    try {
      return await (requestId ? ask(ids, destFolderId, accountId, requestId) : ask(ids, destFolderId, accountId));
    } finally {
      stop();
    }
  };

  if (mode === 'move') {
    return removeAndAsk(get, set, ids, (onPlaced) => (ids.length === 1
      ? emails.moveToFolder(ids[0], destFolderId, accountId)
      : askForMany(emails.bulkMoveToFolder, onPlaced)), ACTION_FAILED_MESSAGE.move,
    staysListed(get(), 'move', { folderId: destFolderId, accountId }));
  }

  let answer: RemovalAnswer;
  try {
    answer = ids.length === 1
      ? await emails.copyToFolder(ids[0], destFolderId, accountId)
      : await askForMany(emails.bulkCopyToFolder, () => { get().loadFolders(); });
  } catch (error) {
    log.warn('copy to a folder failed:', errorDiagnostic(error));
    answer = { success: false };
  }
  const refused = ids.length > 1 ? answer.data?.failedIds?.length ?? 0 : 0;
  // It can come long after the click: say what was not done, and to how many.
  if (refused > 0) reportBulkFailure('copy', refused, answer.error ? [answer.error] : [], get().connectionStatus);
  else if (!answer.success) showActionNotice(answer.error || ACTION_FAILED_MESSAGE.copy);
  get().loadFolders();
  return answer.success;
}

export const createEmailActionsSlice: SliceCreator<EmailActionsSlice> = (set, get, api) => ({
  // The account an email belongs to, so every action names the mailbox it means.
  // Asked at the click, before the row leaves the screen. A row says so itself in
  // "All Inboxes"; the open conversation's rows carry no stamp and belong to the
  // account it was read from; anything else is the active account's.
  _accountIdFor: (id: string): string | undefined => {
    const s = get();
    const leaving = ownerOfLeavingMail(id);
    if (leaving) return leaving;
    // An embedded cited thread can belong to a different account whose IDs
    // collide with the still-loaded inbox. The stamped reader owns its actions.
    if (s.selectedEmailId && s.threadAccountId && s.threadEmails.some((row: any) => row.id === s.selectedEmailId)
      && s.threadEmails.some((row: any) => row.id === id)) return s.threadAccountId;
    const stamped = resolveRowById(get, id)?.accountId;
    if (stamped) return stamped;
    const active = s.activeAccountId ?? undefined;
    if (s.threadEmails.some((row: any) => row.id === id)) return s.threadAccountId ?? s.viewAccountId ?? active;
    // viewAccountId is the open email's account. For any other row it says nothing.
    return (id === s.selectedEmailId ? s.viewAccountId : null) ?? active;
  },

  pendingDeletes: [],

  /**
   * Adopt tags MAIN already wrote — the one tag change that does not start here.
   *
   * An extension acting on a card (the OTP card's copy button marking the mail
   * read) writes through `context.mail`, which persists to storage and pushes
   * the flag to the server without the renderer ever being asked. The row then
   * stayed exactly as it was: still bold, still counted unread, until some
   * unrelated action re-queried the list. That reads as a button that did
   * nothing, which is worse than a button that isn't there.
   *
   * The whole tag string is taken as given rather than diffed — main has
   * already run it through the same planner a workflow result goes through, so
   * it is the authority here, and there is nothing to revert.
   */
  applyPersistedTags: (emailId, tags) => {
    if (!emailId || typeof tags !== 'string') return;
    const changed = applyTagsAcrossState(get, set, new Set([emailId]), () => tags);
    // Only when a row actually moved: the badge and the unread bell are backend
    // reads, and refreshing them for a message no open list is showing is three
    // queries for nothing.
    if (changed) refreshMailCounts(get, { unreadSummary: true });
  },

  applyAiActions: (emailId, aiActions) => {
    if (!emailId || !Array.isArray(aiActions)) return;
    applyEmailUpdateAcrossState(get, set, new Set([emailId]), (e: any) => ({ ...e, aiActions }));
  },

  markAsRead: async (emailId, read) => {
    const { emails, threadEmails, searchResults } = get();
    const inState = emails.some((e) => e.id === emailId)
      || threadEmails.some((e) => e.id === emailId)
      || searchResults.some((e) => e.id === emailId);

    // Not in the loaded list (e.g. opened from search/notification) — no state
    // to flip, just persist via the per-account IPC.
    if (!inState) {
      try {
        const result = await window.electronAPI.emails.markRead(emailId, read, get()._accountIdFor(emailId));
        return { stored: Promise.resolve(result?.success !== false) };
      } catch (error) {
        log.error('marking as read failed:', errorDiagnostic(error));
        return { stored: Promise.resolve(false) };
      }
    }

    // The row's owning account (unified "All Inboxes" rows can belong to a
    // non-active account) — kept for the single-row IPC below.
    const rowAccountId = get()._accountIdFor(emailId);

    // Optimistic flip via the SHARED primitive (same code bulkMarkRead uses).
    // Returns false when already in the target state → nothing to do.
    if (!applyOptimisticRead(get, set, [emailId], read)) return;

    const stored = new Promise<boolean>((resolve) => setTimeout(async () => {
      try {
        const result = await window.electronAPI.emails.markRead(emailId, read, rowAccountId);
        resolve(result.success);
        if (result.success) {
          refreshMailCounts(get, { unreadSummary: true });
        } else {
          log.warn('marking as read was refused, putting it back');
          applyOptimisticRead(get, set, [emailId], !read); // revert
        }
      } catch (error) {
        resolve(false);
        log.error('marking as read failed, putting it back:', errorDiagnostic(error));
        applyOptimisticRead(get, set, [emailId], !read); // revert
      }
    }, 0));
    return { stored };
  },

  bulkMarkRead: (emailIds, read) => {
    if (emailIds.length === 0) return;
    emailIds = [...new Set(emailIds)];
    const initial = get();
    const viewKey = bulkRemovalViewKey(initial);
    const originalSections = initial.sectionData;
    const needsRefill = readChangeAffectsView(initial);
    const originalRead = new Map<string, boolean>();
    for (const id of emailIds) {
      const row = resolveRowById(get, id);
      if (row) originalRead.set(id, hasTag(row.tags || '', 'read'));
    }
    // Group by owning account BEFORE the optimistic flip so each account's rows
    // route to their own DB/engine (unified "All Inboxes" mixes accounts).
    const grouped = groupIdsByAccount(get, emailIds);
    // ONE batched state update across every slice (no per-email loop, no N
    // re-renders), then one bulk IPC PER account, counts refreshed ONCE.
    if (!applyOptimisticRead(get, set, emailIds, read)) return;
    (async () => {
      const result = await dispatchBulkByAccount(grouped, read ? 'markRead' : 'markUnread');
      if (bulkRemovalViewKey(get()) === viewKey) {
        // Restore only the original read bit, keeping concurrent star/category
        // changes and leaving successful rows in their acknowledged state.
        const failed = new Set(result.failedIds);
        for (const wasRead of [true, false]) {
          const restoreIds = new Set([...originalRead].filter(([id, original]) => failed.has(id) && original === wasRead).map(([id]) => id));
          if (restoreIds.size) applyTagsAcrossState(get, set, restoreIds, (tags) => wasRead ? addTag(tags, 'read') : removeTag(tags, 'read'));
        }
      }
      refreshMailCounts(get, { unreadSummary: true });
      if (needsRefill && result.processedIds.length > 0) {
        await refillAfterBulkRemoval(
          get, set, api.subscribe, viewKey, originalSections, new Set(result.processedIds),
          result.failedIds.length > 0 || pendingRemovalIds(get).size > 0, () => hidePendingRemovals(get, set), true,
        );
      }
      reportBulkFailure(read ? 'mark as read' : 'mark as unread', result.failedIds.length, result.reasons, get().connectionStatus);
    })().catch((error) => log.error('bulk read-state refresh failed:', errorDiagnostic(error)));
  },

  bulkMarkStarred: (emailIds, starred) => {
    if (emailIds.length === 0) return;
    const viewKey = bulkRemovalViewKey(get());
    const starsBefore = starsOfThreads(get(), new Set(emailIds));
    const grouped = groupIdsByAccount(get, emailIds); // route per owning account
    const { emails, threadEmails, searchResults, sectionData, inboxSections } = get();
    // Reuse the existing star helpers (thread-aggregate aware) folded across the
    // selection, in ONE set() — then one fire-and-forget bulk IPC + counts once.
    const foldStar = (list: any[]) => emailIds.reduce((acc, id) => setStarAcrossThread(acc, id, starred) || acc, list);
    const updates: any = {};
    const ne = foldStar(emails); if (ne !== emails) updates.emails = ne;
    const nte = foldStar(threadEmails); if (nte !== threadEmails) updates.threadEmails = nte;
    const nse = foldStar(searchResults); if (nse !== searchResults) updates.searchResults = nse;
    let sd = sectionData;
    for (const id of emailIds) { const u = setStarInSectionData(sd, id, starred, inboxSections); if (u) sd = u; }
    if (sd !== sectionData) updates.sectionData = sd;
    if (Object.keys(updates).length === 0) return;
    set(updates);
    (async () => {
      const result = await dispatchBulkByAccount(grouped, starred ? 'star' : 'unstar');
      if (result.failedIds.length > 0 && bulkRemovalViewKey(get()) === viewKey) {
        const done = new Set(result.processedIds);
        const failed = new Set(result.failedIds);
        const conversations = new Set(result.failedIds.map((id) => starsBefore.get(id)?.conversation));
        // An unstar takes the star off every message of the conversation on
        // screen, a star touches only the chosen ones.
        putStarsBack(get, set, new Map([...starsBefore].filter(([id, star]) => failed.has(id) || (!starred && !done.has(id) && !!star.conversation && conversations.has(star.conversation)))), starred);
      }
      reportBulkFailure(starred ? 'star' : 'unstar', result.failedIds.length, result.reasons, get().connectionStatus);
      refreshMailCounts(get, {});
    })().catch((error) => log.error('bulk star refresh failed:', errorDiagnostic(error)));
  },

  markAsStarred: async (emailId, starred) => {
    const { emails, threadEmails, searchResults, folders } = get();

    const emailIndex = emails.findIndex((e) => e.id === emailId);
    const threadIndex = threadEmails.findIndex((e) => e.id === emailId);
    const searchIndex = searchResults.findIndex((e) => e.id === emailId);

    let originalTags: string;
    if (emailIndex !== -1) {
      originalTags = emails[emailIndex].tags || '||';
    } else if (threadIndex !== -1) {
      originalTags = threadEmails[threadIndex].tags || '||';
    } else if (searchIndex !== -1) {
      originalTags = searchResults[searchIndex].tags || '||';
    } else {
      try {
        await window.electronAPI.emails.markStarred(emailId, starred, get()._accountIdFor(emailId));
        get().loadFolders();
      } catch (error) {
        log.error('markAsStarred failed:', errorDiagnostic(error));
      }
      return;
    }

    // The star icon reflects the THREAD aggregate (threadIsStarred), not
    // just this email — Gmail keeps the star on the [Gmail]/Starred copy, a
    // DIFFERENT record than the INBOX one the user clicks. Toggle against
    // what the user actually sees; otherwise unstar silently no-ops because
    // the clicked email isn't itself the starred copy (the reported bug).
    const rec = emailIndex !== -1 ? emails[emailIndex]
      : threadIndex !== -1 ? threadEmails[threadIndex]
        : searchResults[searchIndex];
    const conversation = conversationOf(get(), rec);
    const inThread = (e: any) => !!conversation && conversationOf(get(), e) === conversation;
    const copyStarred = (e: any) => (e.id === emailId || inThread(e)) && hasTag(e.tags, 'starred');
    const effectivelyStarred = hasTag(originalTags, 'starred')
      || (rec as any)?.threadIsStarred === true
      || emails.some(copyStarred) || threadEmails.some(copyStarred) || searchResults.some(copyStarred);
    if (effectivelyStarred === starred) {
      return;
    }

    // IMAP targets: starring → the clicked email; unstarring → every loaded
    // copy in the thread carrying the star, plus the clicked email (on Gmail
    // unflagging its UID clears the star globally). Each goes through the
    // main-process operation queue (persisted + retried).
    const targetIds = new Set<string>([emailId]);
    if (!starred) {
      for (const list of [emails, threadEmails, searchResults]) {
        for (const e of list) if (copyStarred(e)) targetIds.add(e.id);
      }
    }
    log.debug(`markAsStarred: ${starred ? 'star' : 'unstar'}, ${targetIds.size} message(s)`);

    // Whose they are is asked now: the user can be in another account when the request goes out.
    const targets = [...targetIds].map((id) => [id, get()._accountIdFor(id)] as const);

    // If main refuses: the stars go back, and nothing else. The lists may have been
    // read again since, or be those of another inbox, whose rows are not these.
    const viewKey = bulkRemovalViewKey(get());
    const starsBefore = starsOfThreads(get(), targetIds);
    const putBack = () => {
      if (bulkRemovalViewKey(get()) === viewKey) putStarsBack(get, set, starsBefore, starred);
      void get().loadFolders();
    };

    const updates: any = {};
    const newEmails = setStarAcrossThread(emails, emailId, starred);
    if (newEmails) updates.emails = newEmails;
    const newThreadEmails = setStarAcrossThread(threadEmails, emailId, starred);
    if (newThreadEmails) updates.threadEmails = newThreadEmails;
    const newSearchResults = setStarAcrossThread(searchResults, emailId, starred);
    if (newSearchResults) updates.searchResults = newSearchResults;

    // The provider's Starred mailbox, by the same rule that decides what opening
    // a folder lists. A substring test bumped the count of a user folder such as
    // "Starred clients" (when listed first) instead of the real Starred.
    const starredFolderIndex = folders.findIndex(isStarredFolder);
    if (starredFolderIndex !== -1) {
      const newFolders = [...folders];
      const currentTotal = newFolders[starredFolderIndex].totalCount || 0;
      newFolders[starredFolderIndex] = {
        ...newFolders[starredFolderIndex],
        totalCount: starred ? currentTotal + 1 : Math.max(0, currentTotal - 1)
      };
      updates.folders = newFolders;
    }

    const updatedSectionData = setStarInSectionData(get().sectionData, emailId, starred, get().inboxSections);
    if (updatedSectionData) updates.sectionData = updatedSectionData;

    set(updates);

    setTimeout(async () => {
      try {
        // Queue the flag change for every target through IMAP.
        const results = await Promise.all(
          targets.map(([id, accountId]) => window.electronAPI.emails.markStarred(id, starred, accountId)),
        );
        if (results.some(r => !r.success)) {
          log.warn('markAsStarred: main refused, reverting');
          putBack();
        }
      } catch (error) {
        log.error('markAsStarred failed, reverting:', errorDiagnostic(error));
        putBack();
      }
    }, 0);
  },

  markImportant: async (emailId, important) => {
    const accountId = get()._accountIdFor(emailId);
    return serializeImportanceChange(get, `${accountId ?? ''}\0${emailId}`, async () => {
      const { emails, threadEmails, searchResults } = get();

      const emailIndex = emails.findIndex((e) => e.id === emailId);
      const threadIndex = threadEmails.findIndex((e) => e.id === emailId);
      const searchIndex = searchResults.findIndex((e) => e.id === emailId);

      let originalTags = '||';
      if (emailIndex !== -1) {
        originalTags = emails[emailIndex].tags || '||';
      } else if (threadIndex !== -1) {
        originalTags = threadEmails[threadIndex].tags || '||';
      } else if (searchIndex !== -1) {
        originalTags = searchResults[searchIndex].tags || '||';
      } else {
        try {
          const result = await window.electronAPI.emails.markImportant(emailId, important, accountId);
          if (!result.success) log.warn('changing the importance was refused');
        } catch (error) {
          log.error('changing the importance failed:', errorDiagnostic(error));
        }
        return;
      }

      const wasImportant = hasTag(originalTags, 'important');
      if (wasImportant === important) return;

      const newTags = important ? addTag(originalTags, 'important') : removeTag(originalTags, 'important');

      const updates: any = {};

      const newEmails = patchTagsWithThreadAggregate(emails, emailId, newTags, 'threadIsImportant', 'important');
      if (newEmails) updates.emails = newEmails;

      const newThreadEmails = patchTagsWithThreadAggregate(threadEmails, emailId, newTags, 'threadIsImportant', 'important');
      if (newThreadEmails) updates.threadEmails = newThreadEmails;

      const newSearchResults = patchTagsWithThreadAggregate(searchResults, emailId, newTags, 'threadIsImportant', 'important');
      if (newSearchResults) updates.searchResults = newSearchResults;

      // Also update sectionData so section UI reflects the change
      const updatedSectionData = updateEmailInSectionData(get().sectionData, emailId, newTags, 'threadIsImportant', 'important');
      if (updatedSectionData) updates.sectionData = updatedSectionData;

      set(updates);

      const rollback = () => {
        const state = get();
        const current = [...state.emails, ...state.threadEmails, ...state.searchResults].find((email) => email.id === emailId);
        // Roll back only this flag so a simultaneous label/category edit survives.
        const tags = current?.tags ?? originalTags;
        const revertedTags = wasImportant ? addTag(tags, 'important') : removeTag(tags, 'important');
        const revertUpdates: any = {};
        const revertEmails = patchTagsWithThreadAggregate(state.emails, emailId, revertedTags, 'threadIsImportant', 'important');
        if (revertEmails) revertUpdates.emails = revertEmails;
        const revertThreads = patchTagsWithThreadAggregate(state.threadEmails, emailId, revertedTags, 'threadIsImportant', 'important');
        if (revertThreads) revertUpdates.threadEmails = revertThreads;
        const revertSearch = patchTagsWithThreadAggregate(state.searchResults, emailId, revertedTags, 'threadIsImportant', 'important');
        if (revertSearch) revertUpdates.searchResults = revertSearch;
        const revertSections = updateEmailInSectionData(state.sectionData, emailId, revertedTags, 'threadIsImportant', 'important');
        if (revertSections) revertUpdates.sectionData = revertSections;
        set(revertUpdates);
      };
      try {
        const result = await window.electronAPI.emails.markImportant(emailId, important, accountId);
        if (!result.success) {
          log.warn('changing the importance was refused, putting it back');
          rollback();
        } else {
          get().refreshCategoryCounts();
        }
      } catch (error) {
        log.error('changing the importance failed, putting it back:', errorDiagnostic(error));
        rollback();
      }
    });
  },

  // Per-MESSAGE star, for the chat/bubble view where each bubble is one email.
  // (markAsStarred is thread-aggregate — right for the list row, but in a
  // per-bubble UI it no-ops when a sibling is already starred and unstars the
  // whole thread. This stars exactly the clicked message and recomputes the
  // thread aggregate from the loaded copies so the list icon stays correct.)
  markMessageStarred: async (emailId, starred) => {
    const { emails, threadEmails, searchResults } = get();
    const emailIndex = emails.findIndex((e) => e.id === emailId);
    const threadIndex = threadEmails.findIndex((e) => e.id === emailId);
    const searchIndex = searchResults.findIndex((e) => e.id === emailId);

    let originalTags = '||';
    if (emailIndex !== -1) originalTags = emails[emailIndex].tags || '||';
    else if (threadIndex !== -1) originalTags = threadEmails[threadIndex].tags || '||';
    else if (searchIndex !== -1) originalTags = searchResults[searchIndex].tags || '||';
    else {
      try { await window.electronAPI.emails.markStarred(emailId, starred, get()._accountIdFor(emailId)); get().loadFolders(); }
      catch (error) { log.error('markMessageStarred failed:', errorDiagnostic(error)); }
      return;
    }

    if (hasTag(originalTags, 'starred') === starred) return;
    const accountId = get()._accountIdFor(emailId);
    const newTags = starred ? addTag(originalTags, 'starred') : removeTag(originalTags, 'starred');

    const updates: any = {};
    const newEmails = patchTagsWithThreadAggregate(emails, emailId, newTags, 'threadIsStarred', 'starred');
    if (newEmails) updates.emails = newEmails;
    const newThreadEmails = patchTagsWithThreadAggregate(threadEmails, emailId, newTags, 'threadIsStarred', 'starred');
    if (newThreadEmails) updates.threadEmails = newThreadEmails;
    const newSearchResults = patchTagsWithThreadAggregate(searchResults, emailId, newTags, 'threadIsStarred', 'starred');
    if (newSearchResults) updates.searchResults = newSearchResults;
    const updatedSectionData = updateEmailInSectionData(get().sectionData, emailId, newTags, 'threadIsStarred', 'starred');
    if (updatedSectionData) updates.sectionData = updatedSectionData;

    set(updates);

    const putBack = () => {
      const state = get();
      const revertUpdates: any = {};
      const re = patchTagsWithThreadAggregate(state.emails, emailId, originalTags, 'threadIsStarred', 'starred');
      if (re) revertUpdates.emails = re;
      const rt = patchTagsWithThreadAggregate(state.threadEmails, emailId, originalTags, 'threadIsStarred', 'starred');
      if (rt) revertUpdates.threadEmails = rt;
      const rs = patchTagsWithThreadAggregate(state.searchResults, emailId, originalTags, 'threadIsStarred', 'starred');
      if (rs) revertUpdates.searchResults = rs;
      const rsd = updateEmailInSectionData(state.sectionData, emailId, originalTags, 'threadIsStarred', 'starred');
      if (rsd) revertUpdates.sectionData = rsd;
      set(revertUpdates);
    };

    setTimeout(async () => {
      try {
        const result = await window.electronAPI.emails.markStarred(emailId, starred, accountId);
        if (!result.success) {
          log.warn('markMessageStarred: main refused, reverting');
          putBack();
        }
      } catch (error) {
        log.error('markMessageStarred failed, reverting:', errorDiagnostic(error));
        putBack();
      }
    }, 0);
  },

  snoozeEmails: async (emailIds, snoozeUntil) => {
    const ids = [...new Set(emailIds)];
    const { searchQuery, viewingSnoozed } = get();
    // A search still finds snoozed mail, and the Snoozed view lists it: there it
    // stays, with its new time. It leaves every other list until then.
    await changeSnooze(get, set, ids, { leaves: !searchQuery && !viewingSnoozed, failure: ACTION_FAILED_MESSAGE.snooze }, {
      becomes: { tags: `|${SNOOZED_TAG}|`, snoozeUntil },
      ask: (id, accountId) => window.electronAPI.snooze.set(id, snoozeUntil, accountId),
    });
  },

  unsnoozeEmails: async (emailIds) => {
    const { searchQuery, viewingSnoozed } = get();
    await changeSnooze(get, set, [...new Set(emailIds)], { leaves: !searchQuery && viewingSnoozed, failure: ACTION_FAILED_MESSAGE.unsnooze }, {
      becomes: {},
      ask: (id, accountId) => window.electronAPI.snooze.remove(id, accountId),
    });
  },

  noteReturnedMailOpened: (emailIds) => {
    if (emailIds.length === 0) return;
    const owners = emailIds.map((id) => [id, get()._accountIdFor(id)] as const);
    applyTagsAcrossState(get, set, new Set(emailIds), (tags) => removeTag(tags, WAS_SNOOZED_TAG));
    // Main logs a refusal itself; the mark is back with the next read then.
    for (const [id, accountId] of owners) {
      window.electronAPI.snooze.opened(id, accountId).catch((error: unknown) => log.warn('snooze:opened failed:', errorDiagnostic(error)));
    }
  },

  /**
   * Delete one message. Main is asked at once and writes the change down before
   * it answers, so closing the app a second later loses nothing; Undo asks main
   * to take it back. The timer here only ends the offer of Undo on screen.
   */
  deleteEmail: async (emailId) => {
    // A second press while the first is still on offer for Undo asks nothing new.
    if (get().pendingDeletes.some((p) => p.emailId === emailId)) return;
    // The account and the row are read now: once it is off the screen, nothing
    // here can tell which mailbox it belongs to.
    const accountId = get()._accountIdFor(emailId);
    const email = resolveRowById(get, emailId);
    const inTrash = isMessageInTrash(get, emailId);
    // Only a delete forever asks first: a move to Trash can be undone.
    if (inTrash && !await requestConfirm(destructiveConfirmOptions('delete', 1, true))) return;

    const listed = getVisiblePool(get()).some((e) => e.id === emailId) || sectionsHold(get().sectionData, emailId);
    const heldBy = {
      emails: get().emails.some((e) => e.id === emailId),
      searchResults: get().searchResults.some((e) => e.id === emailId),
    };
    const viewKey = bulkRemovalViewKey(get());
    const request = requestSingleDelete(emailId, accountId, inTrash);
    const deletionEnded = messagesDeleted([email?.messageId]);
    const entry: PendingDelete = { emailId, email, listed, wasOpen: get().selectedEmailId === emailId, heldBy, inTrash, undoOrder: nextUndoOrder(), viewKey, request, deletionEnded };
    const removalAnswered = beginRemoval(get, [emailId]);
    takeRowsOffScreen(get, set, new Set([emailId]), {
      stayInThread: true,
      extra: { pendingDeletes: [...get().pendingDeletes, entry] },
    });

    const answer = await request;
    const readMeanwhile = removalAnswered(answer.success || answer.gone ? [] : [emailId]);
    // Undo has taken the entry over; it waits for this same answer.
    if (!get().pendingDeletes.includes(entry)) return;
    const endUndoOffer = () => {
      set({ pendingDeletes: get().pendingDeletes.filter((p) => p !== entry) });
      deletionEnded(answer.success || answer.gone === true);
      // Until now no list showed it, Trash neither: it could come back any moment.
      if (answer.success && isTrashView(get())) void rereadListInPlace(get, bulkRemovalViewKey(get()));
    };
    if (answer.success && answer.undoId) entry.timeoutId = window.setTimeout(endUndoOffer, UNDO_DELETE_MS);
    else endUndoOffer();

    // A refusal puts the row back and says why; a "delete forever" main turned
    // into a move to Trash says that.
    settleSingleDelete(get, set, entry, answer);
    get().loadFolders();
    get().refreshCategoryCounts();
    if (answer.success) await refillAfterRemoval(get, set, readMeanwhile);
  },

  archiveEmail: async (emailId) => {
    const accountId = get()._accountIdFor(emailId);
    await removeAndAsk(get, set, [emailId], () => window.electronAPI.emails.archive(emailId, accountId), ACTION_FAILED_MESSAGE.archive, staysListed(get(), 'archive'));
  },

  // ── User Move / Copy to an arbitrary folder ────────────────────────────────
  // MOVE optimistically removes the message(s) from the current view (they've
  // left this folder); COPY leaves them in place (they now live in both). Both
  // persist server-side via the operation queue, so an offline action replays on
  // reconnect. `ids` covers single (toolbar) and bulk (selection) callers.
  moveEmailToFolder: async (emailId, destFolderId) => { await applyFolderPlacement(get, set, [emailId], destFolderId, 'move'); },
  copyEmailToFolder: async (emailId, destFolderId) => { await applyFolderPlacement(get, set, [emailId], destFolderId, 'copy'); },
  bulkMoveToFolder: (emailIds, destFolderId) => applyFolderPlacement(get, set, emailIds, destFolderId, 'move'),
  bulkCopyToFolder: async (emailIds, destFolderId) => { await applyFolderPlacement(get, set, emailIds, destFolderId, 'copy'); },

  moveFromSpam: async (emailId) => {
    const accountId = get()._accountIdFor(emailId);
    await removeAndAsk(get, set, [emailId], () => window.electronAPI.emails.moveFromSpam(emailId, accountId), ACTION_FAILED_MESSAGE.notspam);
  },

  moveToSpam: async (emailId, wholeConversation) => {
    const accountId = get()._accountIdFor(emailId);
    const reported = await removeAndAsk(get, set, [emailId], () => (wholeConversation
      ? window.electronAPI.emails.moveToSpam(emailId, accountId, true)
      : window.electronAPI.emails.moveToSpam(emailId, accountId)), ACTION_FAILED_MESSAGE.spam);
    // Reporting a sender also withdraws their trust in main
    // (spam-verdict-actions). Re-read that account's trusted senders, so
    // their other messages stop counting as trusted — the shield's pass and
    // 'trusted' remote images — now, not after a restart.
    if (reported) void reloadTrustedSenders(accountId);
  },

  bulkRemoveEmails: async (emailIds, action) => {
    emailIds = idsActionTakes(get, [...new Set(emailIds)], action);
    if (emailIds.length === 0) return false;
    // Confirmation can outlive a background page refresh. Keep ownership and
    // the selected rows now, while every unified row still names its account.
    const grouped = groupIdsByAccount(get, emailIds);
    const initial = get();
    const viewKey = bulkRemovalViewKey(initial);
    const snapshot = snapshotView(initial);

    // What is asked about is exactly what is deleted forever: a delete takes
    // either Trash mail or mail outside Trash, never both (idsActionTakes), and
    // each message's own folder says which. A search or "All Inboxes" can show
    // Trash mail while the view itself is not Trash.
    const permanent = action === 'delete' && isMessageInTrash(get, emailIds[0]);

    // Guardrail: irreversible or large destructive bulk actions confirm first, so
    // an accidental select-all can't silently nuke a whole folder. A permanent
    // delete ALWAYS confirms. `notspam` is benign recovery and is never gated.
    const needsConfirm = permanent || (emailIds.length >= BULK_CONFIRM_THRESHOLD && action !== 'notspam');
    if (needsConfirm) {
      const ok = await requestConfirm(destructiveConfirmOptions(action, emailIds.length, permanent, grouped.size));
      if (!ok) return false;
    }

    const idSet = new Set(emailIds);
    const deletions = action === 'delete'
      ? emailIds.map((id) => ({ id, ended: messagesDeleted([resolveRowById(get, id)?.messageId]) })) : [];
    // Use fresh rows for rollback when sync changed their flags while the
    // confirmation was open; keep the original rows if they left that page.
    const updateSnapshotRows = (original: any[], current: any[]) => {
      const fresh = new Map(current.map((row) => [row.id, row]));
      return original.map((row) => fresh.get(row.id) ?? row);
    };
    const { emails, searchResults, threadEmails, selectedEmailId, sectionData: bulkSD } = get();
    if (bulkRemovalViewKey(get()) === viewKey) {
      snapshot.emails = updateSnapshotRows(snapshot.emails, emails);
      snapshot.searchResults = updateSnapshotRows(snapshot.searchResults, searchResults);
      snapshot.threadEmails = updateSnapshotRows(snapshot.threadEmails, threadEmails);
      snapshot.sectionData = Object.fromEntries(Object.entries(snapshot.sectionData).map(([key, sd]: [string, any]) => [
        key, { ...sd, emails: updateSnapshotRows(sd.emails, bulkSD?.[key]?.emails ?? []) },
      ]));
    }

    // Nothing leaves a list of every folder: it is read again once main has filed the mail, and when it has answered.
    if (staysListed(get(), action)) {
      let reread = Promise.resolve();
      const { requestId, stop } = followPlacement(action, () => {
        get().loadFolders();
        reread = reread.then(() => rereadListInPlace(get, viewKey))
          .catch((error) => log.error('reading the list while the mail server works failed:', errorDiagnostic(error)));
      });
      const { failedIds, processedIds, reasons } = await dispatchBulkByAccount(grouped, action, false, requestId).finally(stop);
      await reread;
      reportBulkFailure(action, failedIds.length, reasons, get().connectionStatus);
      get().loadFolders();
      get().refreshCategoryCounts();
      if (processedIds.length > 0) await rereadListInPlace(get, viewKey);
      return processedIds.length > 0;
    }

    // 1. Instantly remove all from UI state in one batch
    const updates: any = {
      ...listRowsWithout(get(), idSet),
      threadEmails: threadEmails.filter(e => !idSet.has(e.id)),
      manuallyMarkedUnreadId: null,
    };

    // Also remove from sectionData for section-based views
    const updatedBulkSD = removeEmailsFromSectionData(bulkSD, idSet);
    if (updatedBulkSD) updates.sectionData = updatedBulkSD;

    // Auto-advance if selected/highlighted email is being removed
    if (selectedEmailId && idSet.has(selectedEmailId)) {
      updates.selectedEmailId = null;
    }
    // The highlight goes to the next conversation, not to nothing: from nothing
    // the next j or Enter started again at the top of the list.
    const highlightedEmailId = get().highlightedEmailId;
    const listed = highlightedEmailId ? get().getNavigationThreads() : [];
    const holdsHighlight = listed.find((t) => t.emails.some((e) => e.id === highlightedEmailId));
    if (highlightedEmailId && (idSet.has(highlightedEmailId) || holdsHighlight?.emails.some((e) => idSet.has(e.id)))) {
      updates.highlightedEmailId = emailAfterRemoval(get(), idSet, highlightedEmailId);
    }

    // The open email's account goes with it: the row gone to next has its own.
    if ('selectedEmailId' in updates) updates.viewAccountId = accountOfRow(get, updates.selectedEmailId);

    // Navigating during confirmation must not remove rows from the new view.
    const optimisticSections = updatedBulkSD || bulkSD;
    if (bulkRemovalViewKey(get()) === viewKey) set(updates);

    // 2. Await all account groups. `allowPermanent` gates the
    // server-side EXPUNGE: the main process permanently deletes ONLY when this
    // renderer confirmed it (permanent === true). Without the flag it moves to
    // Trash, so a Trash row we failed to detect can never be silently expunged.
    // Local Trash placement finishes before IMAP acknowledges the move. Refill
    // at that point so a busy server cannot leave the page empty for a minute.
    const progressedIds = new Set<string>();
    const removalAnswered = beginRemoval(get, idSet);
    const hidePendingRows = () => hidePendingRemovals(get, set);
    let earlyRefill = Promise.resolve();
    const { requestId, stop } = followPlacement(action, (placed) => {
      const affected = placed.filter((id) => idSet.has(id));
      if (affected.length === 0) return;
      for (const id of affected) progressedIds.add(id);
      earlyRefill = earlyRefill.then(async () => {
        await refillAfterBulkRemoval(get, set, api.subscribe, viewKey, snapshot.sectionData, progressedIds, true, hidePendingRows);
      }).catch((error) => log.error('bulk action local refill failed:', errorDiagnostic(error)));
    });
    let result: BulkActionResult | undefined;
    let readMeanwhile = false;
    try {
      try {
        result = await dispatchBulkByAccount(grouped, action, permanent, requestId);
      } finally {
        stop();
      }
      await earlyRefill;
    } finally {
      readMeanwhile = removalAnswered(result?.failedIds ?? emailIds);
    }
    const failedIds = new Set(result.failedIds);
    const processedIds = new Set(result.processedIds);
    // No Undo is offered for a bulk delete: main's answer ends it.
    for (const deletion of deletions) deletion.ended(processedIds.has(deletion.id));
    // What main left alone is read back with the page: it belongs to some of the
    // views these rows were taken off, and not to others.
    const skippedIds = new Set(result.skippedIds);
    const removeAcknowledgedRows = () => {
      const current = get();
      if (processedIds.size === 0 || bulkRemovalViewKey(current) !== viewKey) return;
      // A refresh started before the backend mutation can finish after our
      // optimistic splice. Reapply only acknowledged removals to that fresh
      // page; unrelated arrivals and their updated fields stay intact.
      const acknowledged: any = {
        ...listRowsWithout(current, processedIds),
        threadEmails: current.threadEmails.filter((email: any) => !processedIds.has(email.id)),
      };
      const sections = removeEmailsFromSectionData(current.sectionData || {}, processedIds);
      if (sections) acknowledged.sectionData = sections;
      if (current.selectedEmailId && processedIds.has(current.selectedEmailId)) { acknowledged.selectedEmailId = null; acknowledged.viewAccountId = null; }
      if (current.highlightedEmailId && processedIds.has(current.highlightedEmailId)) acknowledged.highlightedEmailId = null;
      set(acknowledged);
    };
    const rollbackFailures = () => putFailedRowsBack(get, set, snapshot, failedIds, optimisticSections);
    removeAcknowledgedRows();
    rollbackFailures();
    reportBulkFailure(action, failedIds.size, result.reasons, get().connectionStatus);
    // A report also ended the trust in its sender: see moveToSpam.
    if (action === 'spam' && processedIds.size > 0) for (const accountId of grouped.keys()) void reloadTrustedSenders(accountId);

    // A failed badge/count refresh must not prevent the visible page refill.
    const folderRefresh = Promise.resolve().then(() => get().loadFolders());
    void Promise.allSettled([
      folderRefresh,
      Promise.resolve().then(() => get().refreshCategoryCounts()),
      Promise.resolve().then(() => get().refreshUnreadSummary()),
    ]).then((refreshes) => {
      for (const refresh of refreshes) {
        if (refresh.status === 'rejected') log.error('bulk action count refresh failed:', errorDiagnostic(refresh.reason));
      }
    });
    // Folder pagination uses these cached counts. Account-wide unread badges
    // can resolve later and must not hold up this mailbox's page.
    await folderRefresh.catch(() => undefined);
    try {
      if ((processedIds.size > 0 || progressedIds.size > 0 || skippedIds.size > 0) && bulkRemovalViewKey(get()) === viewKey) {
        const affectedIds = new Set([...processedIds, ...progressedIds, ...skippedIds]);
        // From here on the page is what main says it is: mail that is still in
        // this list (archived, in one that shows every folder) belongs in it.
        await refillAfterBulkRemoval(get, set, api.subscribe, viewKey, snapshot.sectionData, affectedIds, failedIds.size > 0 || pendingRemovalIds(get).size > 0, hidePendingRows);
        rollbackFailures();
      }
      // The rows that came back were not counted by a read that ran meanwhile.
      if (failedIds.size > 0) await refreshListAfterRemoval(get, readMeanwhile);
    } catch (error) {
      log.error('bulk action view refresh failed:', errorDiagnostic(error));
    }
    return processedIds.size > 0;
  },

  restoreFromTrash: async (emailIds) => {
    if (emailIds.length === 0) return [];
    // Resolve ownership before any view mutation; a unified thread may contain
    // messages from more than one account.
    const grouped = groupIdsByAccount(get, [...new Set(emailIds)]);
    const results = await Promise.all([...grouped.entries()].map(async ([accountId, ids]) => {
      try {
        const result = await window.electronAPI.emails.restoreFromTrash(ids, accountId);
        if (!result.success && !result.data) {
          log.error('restoring from Trash was refused');
        }
        return result.data?.restoredIds ?? [];
      } catch (error) {
        log.error('restoring from Trash failed:', errorDiagnostic(error));
        return [];
      }
    }));
    const restoredIds = results.flat();
    if (restoredIds.length === 0) return [];

    // The server may accept some members and reject others. Remove only the
    // confirmed rows; failed ones stay visible in Trash for another attempt.
    const restored = new Set(restoredIds);
    const { threadEmails, sectionData } = get();
    const updates: any = {
      ...listRowsWithout(get(), restored),
      threadEmails: threadEmails.filter((e: any) => !restored.has(e.id)),
    };
    const selectedId = get().selectedEmailId;
    const highlightedId = get().highlightedEmailId;
    if (selectedId && restored.has(selectedId)) { updates.selectedEmailId = null; updates.viewAccountId = null; }
    if (highlightedId && restored.has(highlightedId)) updates.highlightedEmailId = null;
    const updatedSD = removeEmailsFromSectionData(sectionData || {}, restored);
    if (updatedSD) updates.sectionData = updatedSD;
    set(updates);
    try {
      await get().loadFolders();
      get().refreshCategoryCounts();
      // Refill the current Trash page from the DB. Removing its last visible
      // row otherwise leaves an empty page and hides the footer pager.
      const { selectedFolderId, folders, emailsPage, searchQuery, viewingAICategory } = get();
      const selectedFolder = folders.find((f: any) => f.id === selectedFolderId);
      if (selectedFolder && classifyFolder(selectedFolder) === 'trash' && !searchQuery && !viewingAICategory) {
        await get().goToEmailPage(emailsPage);
        if (get().emails.length === 0 && get().emailsPage > 0) await get().goToEmailPage(0);
      }
    } catch (error) {
      log.error('view refresh after a restore from Trash failed:', errorDiagnostic(error));
    }
    return restoredIds;
  },

  undoDelete: async (emailId?: string) => {
    const { pendingDeletes } = get();
    // Without an id (the keyboard shortcut): the latest delete.
    const entry = emailId ? pendingDeletes.find((p) => p.emailId === emailId) : pendingDeletes[pendingDeletes.length - 1];
    if (!entry) return;
    clearTimeout(entry.timeoutId);
    set({ pendingDeletes: pendingDeletes.filter((p) => p !== entry) });

    const deleted = await entry.request;
    if (deleted.gone) {
      entry.deletionEnded(false);
      return;
    }
    // A delete main refused changed nothing: there is only the row to bring back.
    if (deleted.success) {
      let answer: { success: boolean; error?: string } = { success: false };
      try {
        if (deleted.undoId) answer = await window.electronAPI.emails.undoDelete(deleted.undoId);
      } catch (error) {
        log.warn('undoDelete request failed:', errorDiagnostic(error));
      }
      if (!answer.success) {
        showActionNotice(answer.error || UNDO_DELETE_FAILED_MESSAGE);
        entry.deletionEnded(false);
        get().loadFolders();
        return;
      }
    }

    if (entry.email && entry.viewKey === bulkRemovalViewKey(get())) {
      putDeletedRowBack(get, set, entry);
      // One message of an open conversation comes back into it. A row deleted
      // from the list only comes back: opening it would mark it as read.
      if (entry.wasOpen && entry.listed) get().selectEmail(entry.emailId);
      else if (entry.listed && !get().selectedEmailId) set({ highlightedEmailId: entry.emailId });
    } else {
      // Another view or page by now: it reads the message from the database if it belongs there.
      void get()._reloadCurrentView();
    }
    entry.deletionEnded(false);
    get().loadFolders();
    get().refreshCategoryCounts();
  },

  clearSelectedEmail: () => {
    set({ highlightedEmailId: rowOfOpenMail(get()), selectedEmailId: null, viewAccountId: null, threadEmails: [], manuallyMarkedUnreadId: null });
  },

  // Remove a discarded draft from EVERY loaded view (flat list, search results,
  // open thread, and the AI-categorized section data) so it disappears
  // immediately from whatever view is showing — a plain list refresh misses
  // section/category views. Reuses the same section-data rebuild as delete.
  removeDraftFromViews: (emailId: string) => {
    const { threadEmails, sectionData } = get();
    const updatedSD = removeEmailsFromSectionData(sectionData, new Set([emailId]));
    set({
      ...listRowsWithout(get(), new Set([emailId])),
      threadEmails: threadEmails.filter((e) => e.id !== emailId),
      ...(updatedSD ? { sectionData: updatedSD } : {}),
    });
  },

  // Optimistic draft discard: remove the draft from every view NOW (instant UX),
  // fire the delete on the server/DB in the background, and put the draft back if
  // the delete fails. Keyed by the draft's unique message-id; `threadId` only says
  // whose it is when no view lists it yet. This is the draft instance of the
  // app-wide "act instantly, reconcile in the background" model.
  discardDraft: async (messageId: string, threadId?: string, accountId?: string) => {
    // Snapshot every view BEFORE removal so a failed server delete can restore
    // them all (not just the flat list).
    const before = {
      emails: get().emails,
      searchResults: get().searchResults,
      threadEmails: get().threadEmails,
      sectionData: get().sectionData,
    };
    const single =
      before.emails.find((e) => (e as any).messageId === messageId) ||
      before.threadEmails.find((e) => (e as any).messageId === messageId) ||
      before.searchResults.find((e) => (e as any).messageId === messageId);
    // The draft's own account, else the open conversation's (a draft not listed yet).
    const inThread = single ?? before.threadEmails.find((e) => !!threadId && e.threadId === threadId);
    const acct = accountId ?? get()._accountIdFor(inThread?.id ?? '');

    // The draft on screen and nothing else. A discard used to take every draft of
    // the conversation, also the long answer the user had saved beside this one.
    const removedIds = new Set<string>(single ? [single.id] : []);

    (window.electronAPI as any).drafts?.debug?.('store.discardDraft', {
      messageId, threadId, passedAccountId: accountId, resolvedAcct: acct,
      snapshotFound: !!single, removedCount: removedIds.size,
    });

    // Optimistic: drop every removed row from all views at once.
    if (removedIds.size > 0) {
      const sd = removeEmailsFromSectionData(before.sectionData, removedIds);
      set({
        ...listRowsWithout(get(), removedIds),
        threadEmails: before.threadEmails.filter((e) => !removedIds.has(e.id)),
        ...(sd ? { sectionData: sd } : {}),
      });
    }

    try {
      const res: any = await window.electronAPI.drafts.delete({ messageId, accountId: acct });
      if (res && res.success === false) throw new Error(res.error || 'draft delete failed');
    } catch (err) {
      log.error('discarding a draft failed, putting it back:', errorDiagnostic(err));
      // Rollback: re-insert the removed rows into each view they came from
      // (preserving any rows that arrived meanwhile), and restore section data.
      if (removedIds.size > 0) {
        const restore = (cur: any[], orig: any[]) => {
          const curIds = new Set(cur.map((e) => e.id));
          const back = orig.filter((e) => removedIds.has(e.id) && !curIds.has(e.id));
          return back.length ? [...back, ...cur] : cur;
        };
        set({
          ...listRowsPatch(get(), {
            emails: restore(get().emails, before.emails),
            searchResults: restore(get().searchResults, before.searchResults),
          }),
          threadEmails: restore(get().threadEmails, before.threadEmails),
          sectionData: before.sectionData,
        });
      }
      return;
    }
    if (removedIds.size === 0) return;
    // Outside the try: the draft is gone, and a list that cannot be read again must not bring it back.
    await refreshListAfterRemoval(get, false)
      .catch((err) => log.warn('the list could not be read again after a discarded draft:', errorDiagnostic(err)));
  },
});
