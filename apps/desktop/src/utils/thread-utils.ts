import type { EmailRecord, ViewFilter } from '@sarvinbox/core';
// Deep import, not the barrel: the core barrel pulls in Node-only transports
// and crashes the renderer. See `vite/renderer-aliases.ts`.
import {
  compareConversationOrder,
  conversationFoldersOf,
  conversationStarTargetIds,
  isDeletedOrJunkCopy,
  isDraftRow as isDraftRowTags,
  isLiveDraft,
  isReceivedCopy,
  isSnoozedCopy,
  listDateOf,
  WAS_SNOOZED_TAG,
  type ConversationFolders,
} from '@sarvinbox/core/conversation-membership';
import {
  awaitingScoreSince, compareThreadRank, isAwaitingScore, unreadInList, type ThreadRank, type UnreadState,
} from '@sarvinbox/core/thread-order';

import type { InboxSection, SectionFilter } from '../config/inbox-types';
import { SECTION_FILTER_LABELS } from '../config/inbox-types';
import { AGENT_CONFIG_KEY, isStoredOrderChosen } from '../services/agent-settings';

import { parseAddressList } from './email-address';

export interface EmailThread {
  threadId: string;
  emails: EmailRecord[];
  latestEmail: EmailRecord;
  oldestEmail: EmailRecord;
  /** The newest message that is not a draft: what the row stands for in the keys and the open mail. */
  badgeEmailId: string;
  /** The message whose categories the row shows, and the one its menu changes: {@link categoryMessageOf}. */
  categoryEmailId: string;
  hasUnread: boolean;
  unreadCount: number;
  messageCount: number;
  draftCount: number;
  firstUnreadEmail: EmailRecord | null;
  isImportant: boolean;
  isStarred: boolean;
  /** Thread has an unsent draft (own loaded copy OR the threadHasDraft
   *  aggregate — the draft lives in [Gmail]/Drafts, outside the inbox query). */
  hasDraft: boolean;
  isPriority: boolean;
  importanceScore: number;
  /**
   * Max agent priorityScore (0-100) across the thread's emails — computed
   * locally by BehaviorIntelligence from the user's own behavior signals,
   * no LLM involved. Drives Smart Prioritize ranking and the score badge.
   */
  agentPriorityScore: number;
  /** The newest message is new mail the AI has not looked at yet ({@link isAwaitingScore}). */
  awaitingScore?: boolean;
  /**
   * Where the row stands in the list, and the time it shows (Unix seconds): its
   * newest message, or the moment mail of it came back from a snooze. In a
   * search it is the newest message's own date. Absent: that date.
   */
  listDate?: number;
  /** The folder roles it was built with ({@link ThreadOrder.folders}). */
  folders?: ConversationFolders | null;
  senderDisplay: string; // Pre-computed sender display: "First .. Last" or just "First"
}

/**
 * Combined tags across every loaded email in a thread. Concatenating the
 * pipe-delimited strings keeps `includes('|name|')` checks working, so a label
 * (or flag) present on ANY message surfaces at the thread row — not only when
 * it happens to sit on the latest email.
 */
export function threadTagsString(thread: EmailThread): string {
  return thread.emails.map((e) => e.tags || '').join('');
}

/**
 * Robust "is this an unsent draft?" — "may I edit (or discard) this?".
 *
 * A thin wrapper over the ONE membership predicate in core
 * (`isLiveDraft`, `@sarvinbox/core/conversation-membership`), which main's
 * counts, drafter and auto-draft gates use too — so this view and those can
 * never disagree about what is a draft. A draft is a row in a Drafts folder:
 *   1. the local mirror marker `|draft|` (rows we wrote ourselves),
 *   2. one of the account's own Drafts paths (pass `folders` —
 *      `conversationFoldersOf(store.folders)` — so provider-specific paths like
 *      `INBOX.Drafts` are covered; this is what catches IMAP-synced drafts
 *      that come back tagged only with their folder, NOT `|draft|`), and
 *   3. the provider-standard `|Drafts|` / `|[Gmail]/Drafts|` fallbacks.
 *
 * A message that has been sent, trashed, junked or flagged `\Deleted` is never
 * a live draft, even if it kept a stale `|draft|` tag. EVERY Sent folder counts
 * as sent — `|Sent|`, `|[Gmail]/Sent Mail|`, `|Sent Items|` and the account's
 * own Sent paths. (This wrapper used to know only `|Sent|`, so a Gmail or
 * Outlook sent copy with a stale `|draft|` tag read as an editable draft.)
 */
export function isDraftEmail(email: EmailRecord, folders?: ConversationFolders | null): boolean {
  return isLiveDraft(email.tags, folders);
}

export function isDraft(email: EmailRecord): boolean {
  return isDraftEmail(email);
}

/**
 * Is this row a draft — LIVE or DISCARDED? "Should this render as a message in
 * the conversation?" is answered NO for every draft row.
 *
 * `isDraftEmail` answers "may I edit this?", so it says no once a draft is in
 * Trash. Filtering the message list on it alone meant deleting a draft MADE IT
 * APPEAR: the delete added `|Trash|`, the row stopped being a live draft, and
 * it fell straight through the filter into the thread as an ordinary message.
 * Reported from the field as "draft is deleted but when I open the main thread
 * it's showing".
 *
 * A SENT copy is the deliberate exception: it keeps a stale `|draft|` tag from
 * the compose that produced it, but it is a message the user sent.
 *
 * A thin wrapper over core's `isDraftRow` — the one predicate (see
 * `conversationMembers`).
 */
export function isDraftRow(email: EmailRecord, folders?: ConversationFolders | null): boolean {
  return isDraftRowTags(email.tags, folders);
}

export function hasImportanceFlag(email: EmailRecord): boolean {
  // Check tags for |important| or fall back to derived isImportant
  if (email.tags) return email.tags.includes('|important|');
  return email.isImportant === true;
}

/**
 * Smart Prioritize = RANKING, not section membership. When on, list views
 * order threads by agent priority score (higher first, date as tiebreak).
 * It deliberately does NOT add threads to the Important section — that
 * section is fed by the |important| tag (server flag, manual mark, or AI
 * categorization), and double-feeding it made the two features look
 * redundant.
 *
 * On only when the user chose it (Settings → Inbox → Sort by): a stored `true`
 * from before that choice existed was a default ({@link isStoredOrderChosen}).
 */
export function isSmartPrioritizeEnabled(): boolean {
  try {
    const raw = localStorage.getItem(AGENT_CONFIG_KEY);
    if (!raw) return false;
    const cfg = JSON.parse(raw);
    return cfg?.enabled === true && cfg?.autoPrioritize === true && isStoredOrderChosen();
  } catch {
    return false;
  }
}

/**
 * How the rows of a list are ordered: 'date' is newest first whatever Smart
 * Prioritize says, 'snoozed' what comes back first on top.
 */
export interface ThreadOrder {
  order?: 'preference' | 'date' | 'snoozed';
  /** The account's folder roles (`conversationFoldersOf`), so its own Trash, Spam and Drafts names count too. */
  folders?: ConversationFolders | null;
}

/**
 * How a list without sections orders its rows. The list draws them so, and the
 * keys, the reader's "3 of 40", its page turning and the next mail after a
 * removal walk them so: with an order of their own they would skip rows. Search
 * results are read by date, whatever order the inbox is in, and snoozed mail by
 * when it comes back; main cuts the pages the same way.
 */
export function flatListOrder(view: {
  searchQuery?: string | null;
  viewingSnoozed?: boolean | null;
  folders?: Parameters<typeof conversationFoldersOf>[0];
  /** All Inboxes holds mail of other accounts, whose folders are not these. */
  listsSeveralAccounts: boolean;
}): ThreadOrder {
  return {
    order: view.searchQuery ? 'date' : view.viewingSnoozed ? 'snoozed' : 'preference',
    folders: view.listsSeveralAccounts ? null : conversationFoldersOf(view.folders),
  };
}

/** The time of a row: see {@link EmailThread.listDate}. */
export const threadListDate = (thread: Pick<EmailThread, 'listDate' | 'latestEmail'>): number => thread.listDate ?? thread.latestEmail.date;

/** When the first snoozed message of a conversation comes back (Unix seconds), or null with none. */
export function threadSnoozedUntil(thread: Pick<EmailThread, 'emails'>): number | null {
  const times = thread.emails.filter(isSnoozedCopy).map((email) => email.snoozeUntil!);
  return times.length > 0 ? Math.min(...times) : null;
}

/** The date of the newest snoozed message, as main breaks ties between conversations that come back together. */
const newestSnoozedDate = (thread: Pick<EmailThread, 'emails'>): number =>
  Math.max(0, ...thread.emails.filter(isSnoozedCopy).map((email) => email.date));

/** Mail of it came back from a snooze, and nobody has opened it since. */
export const threadCameBack = (thread: Pick<EmailThread, 'emails'>): boolean =>
  thread.emails.some((email) => (email.tags || '').includes(`|${WAS_SNOOZED_TAG}|`));

/** Where a row stands in the list, as the database and main rank it (`@sarvinbox/core/thread-order`). */
const rankOfRow = (thread: EmailThread): ThreadRank => ({
  // The conversation's own id, never the row key of All Inboxes: ties are broken as the database breaks them.
  threadId: thread.latestEmail.threadId || thread.latestEmail.id,
  accountId: thread.latestEmail.accountId ?? '',
  date: threadListDate(thread),
  score: thread.agentPriorityScore || 0,
  awaiting: !!thread.awaitingScore,
});

/**
 * Display order for thread lists, by the ONE order the pages are cut in
 * (`compareThreadRank`): newest first by default; in priority order, new mail
 * still waiting for its score, then agent score, date as tiebreak.
 * `order: 'date'` keeps newest first even then: search results are read by
 * date. Returns a new sorted array — callers pass the buildThreads output.
 */
export function sortThreadsForDisplay(threads: EmailThread[], { order = 'preference' }: ThreadOrder = {}): EmailThread[] {
  // The Snoozed page arrives in this order (one just unsnoozed goes last, until it
  // leaves), and the sort is stable. Mail that comes back together is newest first.
  if (order === 'snoozed') {
    return [...threads].sort((a, b) =>
      (threadSnoozedUntil(a) ?? Infinity) - (threadSnoozedUntil(b) ?? Infinity) || newestSnoozedDate(b) - newestSnoozedDate(a));
  }
  const priorityFirst = order === 'preference' && isSmartPrioritizeEnabled();
  return threads.map((thread) => ({ thread, rank: rankOfRow(thread) }))
    .sort((a, b) => compareThreadRank(a.rank, b.rank, priorityFirst))
    .map(({ thread }) => thread);
}

export function hasStarredFlag(email: EmailRecord): boolean {
  // Check tags for |starred| or fall back to derived isStarred
  if (email.tags) return email.tags.includes('|starred|');
  return email.isStarred === true;
}

/**
 * A conversation-level star toggle (the `s` shortcut) over the rows of ONE
 * conversation. The direction comes from the THREAD — any row starred means
 * unstar, as the row's star icon shows — never from one representative row:
 * once only the latest message carries the star, reading the first message's
 * tags would re-star an already-starred thread forever. The ids it writes to
 * come from {@link conversationStarTargetIds}.
 */
export function conversationStarToggle(
  emails: readonly EmailRecord[],
  folders?: ConversationFolders | null,
): { starring: boolean; ids: string[] } {
  const starring = !emails.some(hasStarredFlag);
  return { starring, ids: conversationStarTargetIds(emails, starring, folders) };
}

export function isRead(email: EmailRecord): boolean {
  if (email.tags) return email.tags.includes('|read|');
  return (email.flags || []).includes('\\Seen');
}

/** True when this message counts as LIVE unread for the row's bold state —
 *  unread, not a draft, and not a deleted or junked copy, as the server counts it. */
export function isUnreadCountable(email: EmailRecord, folders?: ConversationFolders | null): boolean {
  if (isRead(email) || isDraftEmail(email, folders)) return false;
  return !isDeletedOrJunkCopy(email.tags, folders) && !(email.tags || '').includes('|deleted|');
}

/**
 * The unread messages behind a row's bold. A row made of nothing but Trash or
 * Spam mail is a row of that folder's own list (or a search hit in it): its
 * unread mail is what the sidebar counts beside the folder, so it is bold.
 */
function unreadBehindRow(emails: EmailRecord[], folders?: ConversationFolders | null): EmailRecord[] {
  const listedThere = emails.every((email) => isDeletedOrJunkCopy(email.tags, folders));
  if (!listedThere) return emails.filter((email) => isUnreadCountable(email, folders));
  return emails.filter((email) => !isRead(email) && !['|draft|', '|deleted|'].some((tag) => (email.tags || '').includes(tag)));
}

/**
 * The folder a list shows, for what "unread" means in it: its path, or null for
 * All Email. Undefined for a list that is no folder (a search, a category).
 */
export type ListFolder = string | null | undefined;

/**
 * Unread mail of the conversation as the list of `folder` counts it, which is
 * how its sections and its Unread filter are read (`unreadInList`). Not the
 * row's bold (`hasUnread`), which any unread copy sets.
 */
export function threadUnreadIn(thread: EmailThread, folder: ListFolder): UnreadState {
  return folder === undefined
    ? { unread: thread.hasUnread, importantUnread: thread.isImportant && thread.hasUnread }
    : unreadInList(thread.emails, folder, thread.folders);
}

/** Does a conversation belong in a section of this filter, in the list of `folder`? Which of several takes it: {@link placeInSections}. */
export function threadMatchesSection(thread: EmailThread, filter: SectionFilter, folder: ListFolder): boolean {
  switch (filter) {
    case 'important_unread': return threadUnreadIn(thread, folder).importantUnread;
    case 'important': return thread.isImportant;
    case 'unread': return threadUnreadIn(thread, folder).unread;
    case 'starred': return thread.isStarred;
    case 'everything_else': return true;
    default: return false;
  }
}

/**
 * Does a thread still satisfy the active quick-filter (the "Filtered: Unread"
 * chip and friends)? The client-side mirror of `viewFilterFlagSql` in
 * packages/storage-node/src/repositories/email-repository.ts, evaluated at the
 * same THREAD grain the DB query uses.
 *
 * Section buckets are snapshots of a server query, so after an OPTIMISTIC
 * read/star change a row can stop matching the filter it was fetched under.
 * Nothing re-queries the DB until the view reloads, so the list has to
 * re-evaluate the filter itself — otherwise a mail you just marked read keeps
 * sitting in an "Unread"-filtered list (it merely re-buckets into "Everything
 * else", which matches everything).
 *
 * `categorySlugs` (the enabled AI categories, from `getCachedCategorySlugs()`)
 * is only consulted for `noCategory`; an EMPTY list means "defs not loaded yet"
 * → keep the thread, since guessing would hide mail that does match.
 * `folder`: whose list it is, which decides what is unread in it ({@link threadUnreadIn}).
 */
export function threadMatchesViewFilter(
  thread: EmailThread,
  filter?: ViewFilter | null,
  categorySlugs: string[] = [],
  folder?: ListFolder,
): boolean {
  if (!filter) return true;
  if (typeof filter.isUnread === 'boolean' && threadUnreadIn(thread, folder).unread !== filter.isUnread) return false;
  if (filter.isFlagged && !thread.isStarred) return false;
  if (filter.hasAttachments && !thread.emails.some((e) => e.hasAttachments)) return false;
  if (filter.noCategory && categorySlugs.length > 0) {
    const tags = threadTagsString(thread);
    if (categorySlugs.some((slug) => tags.includes(`|${slug}|`))) return false;
  }
  return true;
}

/**
 * Should a thread STAY on screen under the active quick-filter?
 *
 * `threadMatchesViewFilter` plus the one exemption every list needs: the thread
 * you have OPEN. Opening a mail auto-marks it read, so under "Filtered: Unread"
 * a bare filter check would yank the row out from under the cursor (taking the
 * selection with it) the instant you clicked it. It goes on the next load, like
 * every other row that stopped matching.
 *
 * Shared by all three list paths — DB sections, client-side sections, and the
 * flat list — so they can't drift apart on when a row disappears.
 */
export function threadStaysVisible(
  thread: EmailThread,
  filter: ViewFilter | null | undefined,
  categorySlugs: string[],
  selectedEmailId?: string | null,
  folder?: ListFolder,
): boolean {
  return (
    threadMatchesViewFilter(thread, filter, categorySlugs, folder) ||
    (!!selectedEmailId && thread.emails.some((e) => e.id === selectedEmailId))
  );
}

/**
 * The FLAT list's render-time pass of {@link threadStaysVisible}.
 *
 * `kept` are the rows the reader came through (`openedRows`), which stay as the
 * open one does. With no filter active it returns the input array UNCHANGED — same reference,
 * so it can sit in a `useMemo` on the hot render path without manufacturing a
 * new array (and a re-render of every row) on every keystroke elsewhere.
 */
export function visibleThreadsUnderFilter(
  threads: EmailThread[],
  filter: ViewFilter | null | undefined,
  categorySlugs: string[],
  selectedEmailId?: string | null,
  folder?: ListFolder,
  kept?: ReadonlyMap<string, unknown>,
): EmailThread[] {
  if (!filter) return threads;
  return threads.filter((t) => !!kept?.has(t.threadId) || threadStaysVisible(t, filter, categorySlugs, selectedEmailId, folder));
}

/**
 * Keep a paginator total honest while rows are dropped at render.
 *
 * Every list total in the app comes from a COUNT the server ran when the page
 * was fetched, so it still includes rows the render-time filter re-check has
 * just taken off screen — "30 of 30" above 9 visible rows, which is what the
 * user sees the instant 21 mails are read in webmail (or here). Subtracting the
 * drop keeps the two agreeing until the next reload's real count takes over.
 *
 * Used by the flat paginator and by each DB-backed section's total, so the two
 * can never drift apart.
 */
export function adjustTotalForFilteredOut(total: number | null | undefined, droppedCount: number): number {
  return Math.max(0, (total || 0) - Math.max(0, droppedCount));
}

/**
 * Mail of the conversation is marked as spam but is not in Spam: the filter found
 * it out after the user had opened, starred or snoozed it, so it stays where it
 * is. Not once the user has said "Not spam".
 */
export function holdsSuspectedSpam(thread: Pick<EmailThread, 'emails' | 'folders'>): boolean {
  return thread.emails.some((email) => (email.tags || '').includes('|spam|') && email.spamUserVerdict !== 'ham'
    && !isDeletedOrJunkCopy(email.tags, thread.folders));
}

function getThreadImportanceScore(emails: EmailRecord[]): number {
  return Math.max(...emails.map(e => e.importanceScore ?? 0));
}

/**
 * The key a message collapses under in the list — one list ROW.
 *
 * Unified "All Inboxes" rows carry accountId — group by account + thread so the
 * SAME message dual-delivered to two accounts stays as TWO rows (each with its
 * own account color), instead of collapsing into one (both copies share a
 * Message-ID -> same threadId). Normal views (no accountId) group purely by
 * thread.
 *
 * Shared so anything that has to reason about ROWS without building them
 * (paging math, page-window capping) counts exactly what buildThreads renders.
 */
export function threadRowKey(email: EmailRecord): string {
  const realThreadId = email.threadId || email.id;
  return email.accountId ? `${email.accountId}::${realThreadId}` : realThreadId;
}

/** How many list ROWS a set of messages collapses into. */
export function threadRowCount(emails: EmailRecord[]): number {
  return new Set(emails.map(threadRowKey)).size;
}

/** Shown for a draft with nothing in To/Cc/Bcc yet (Gmail shows the same). */
export const NO_RECIPIENTS_LABEL = '(no recipients)';

/**
 * Row label for a draft: WHO it is going to, not who wrote it. The sender of a
 * draft is always the user, so the sender label made every draft read as your
 * own address. Display names are preferred, falling back to the bare address.
 */
export function draftRecipientDisplay(email: Pick<EmailRecord, 'toAddress' | 'ccAddress' | 'bccAddress'>): string {
  const recipients = [email.toAddress, email.ccAddress, email.bccAddress]
    .flatMap(field => parseAddressList(field))
    .map(({ name, address }) => name || address);
  return recipients.length > 0 ? [...new Set(recipients)].join(', ') : NO_RECIPIENTS_LABEL;
}

/**
 * The message of a conversation that carries its categories: the newest one the
 * user RECEIVED. The AI sorts incoming mail and a category's list shows it, so a
 * category put on the user's own reply, or on a draft, was in no list. With
 * nothing received, the newest message.
 *
 * Without the account's folders (All Inboxes, whose rows are of several accounts)
 * a Sent folder may have any name, so mail in an INBOX goes first there.
 */
export function categoryMessageOf(emails: readonly EmailRecord[], folders?: ConversationFolders | null): EmailRecord | undefined {
  const newestFirst = [...emails].sort((a, b) => b.date - a.date || compareConversationOrder(b, a));
  const messages = newestFirst.filter((email) => !isDraftEmail(email, folders));
  const inInbox = folders ? undefined : messages.find((email) => (email.tags || '').includes('|INBOX|'));
  return inInbox ?? messages.find((email) => isReceivedCopy(email.tags, folders)) ?? messages[0] ?? newestFirst[0];
}

/** What stands in the sender's place on mail that has no From, as "(no subject)" does in the subject's. */
export const NO_SENDER = '(no sender)';

/** Who a message is from, as the lists and the reader name them. */
export const senderName = (email: Pick<EmailRecord, 'fromName' | 'fromAddress'>): string => email.fromName || email.fromAddress || NO_SENDER;

export function buildThreads(emails: EmailRecord[], options: ThreadOrder = {}): EmailThread[] {
  const awaitingSince = awaitingScoreSince();
  const threadMap = new Map<string, EmailRecord[]>();

  for (const email of emails) {
    const groupKey = threadRowKey(email);
    if (!threadMap.has(groupKey)) {
      threadMap.set(groupKey, []);
    }
    threadMap.get(groupKey)!.push(email);
  }

  const threadList: EmailThread[] = [];
  for (const [groupKey, threadEmails] of threadMap) {
    const sortedAsc = [...threadEmails].sort((a, b) => a.date - b.date || compareConversationOrder(a, b));
    // Row identity = the group key: the real threadId for normal views, and
    // account+thread for the unified view. This keeps dual-delivered copies as
    // DISTINCT rows for selection / hover / React keys / DOM anchors. It's UI-only
    // — loading a conversation always uses each email's OWN threadId, never this —
    // so a composite id here is safe.
    const threadId = groupKey;
    const oldestEmail = sortedAsc[0];
    const latestEmail = sortedAsc[sortedAsc.length - 1];
    // The latest NON-DRAFT message: a draft reply is frequently the newest email.
    // Falls back to latestEmail when the thread is only a draft.
    const nonDraftAsc = sortedAsc.filter((e: EmailRecord) => !isDraftEmail(e, options.folders));
    const newestMessage = nonDraftAsc.length > 0 ? nonDraftAsc[nonDraftAsc.length - 1] : latestEmail;
    const badgeEmailId = newestMessage.id;
    const awaitingScore = isAwaitingScore(newestMessage, awaitingSince);
    // A draft is the user's OWN message — it must never count as "unread mail",
    // or a thread with an AI-drafted reply shows bold/unread forever (clicking
    // can't clear it because the real message is already read).
    const unreadEmails = unreadBehindRow(sortedAsc, options.folders);
    const firstUnreadEmail = unreadEmails.length > 0 ? unreadEmails[0] : null;
    const draftCount = sortedAsc.length - nonDraftAsc.length;
    // Show the real conversation size (Gmail-style): the whole-thread count
    // from the DB aggregate (Trash/Spam excluded, matching getByThread), so a
    // multi-message thread still shows "(N)" even when only one of its messages
    // is loaded in the current filtered view. Falls back to the loaded count
    // when the aggregate is absent. This counts messages within one conversation;
    // a conversation-paged footer counts each row once regardless of N.
    const messageCount = oldestEmail.threadMessageCount ?? threadEmails.length;
    // Prefer thread-wide DB aggregates (threadIsStarred/threadIsImportant)
    // when present — they reflect the thread's state across ALL folders,
    // not just the loaded subset. Without this, a thread whose starred
    // email lives in [Gmail]/Starred would report isStarred=false in
    // INBOX view (the starred email isn't loaded), and the row's star
    // icon and the Starred section filter would disagree.
    const threadStarredFromDb = (oldestEmail as any).threadIsStarred;
    const threadImportantFromDb = (oldestEmail as any).threadIsImportant;
    const isImportant = typeof threadImportantFromDb === 'boolean'
      ? threadImportantFromDb
      : sortedAsc.some(e => hasImportanceFlag(e));
    const isStarred = typeof threadStarredFromDb === 'boolean'
      ? threadStarredFromDb
      : sortedAsc.some(e => hasStarredFlag(e));
    // Computed from the LOADED rows (via unreadBehindRow) — NOT a DB aggregate.
    // This is deliberate: optimistic mark-read/unread flips the |read| tag on the
    // in-memory rows and rebuilds threads, so bold must re-derive from those rows
    // to update instantly. A cached thread aggregate would ignore the optimistic
    // flip and leave the row bold. isUnreadCountable applies the SAME predicate
    // the DB badge/filter use (no |read|, not draft/deleted, not Trash/Spam/Junk
    // outside those folders' own lists),
    // so bold and the counts share one definition while staying optimistic-safe.
    const hasUnread = unreadEmails.length > 0;
    const isPriority = isImportant || isStarred || hasUnread;
    // Draft badge: a loaded copy is tagged |draft|, OR the DB thread
    // aggregate says the thread has a draft (the draft sits in
    // [Gmail]/Drafts, outside the inbox query, so draftCount alone is 0).
    const hasDraft = draftCount > 0 || sortedAsc.some(e => (e as any).threadHasDraft === true);
    const importanceScore = getThreadImportanceScore(sortedAsc);
    const agentPriorityScore = Math.max(
      0,
      ...sortedAsc.map(e => (e as EmailRecord & { priorityScore?: number }).priorityScore ?? 0)
    );

    // Compute sender display using full-thread sender info from DB subqueries
    // (Trash/Spam excluded), matching the whole-thread messageCount above.
    // Use first names only when showing "A .. B" to save space in the list.
    const firstSenderFull = oldestEmail.threadFirstSender || senderName(oldestEmail);
    const lastSenderFull = oldestEmail.threadLastSender || senderName(latestEmail);
    const toFirstName = (name: string) => (name === NO_SENDER ? name : name.split(/\s+/)[0] || name);
    let senderDisplay: string;
    if (nonDraftAsc.length === 0) {
      // Only drafts loaded (the Drafts folder, or a lone new draft): name the
      // recipients — the sender is always the user.
      senderDisplay = draftRecipientDisplay(latestEmail);
    } else if (messageCount <= 1 || firstSenderFull === lastSenderFull) {
      senderDisplay = firstSenderFull;
    } else {
      senderDisplay = `${toFirstName(firstSenderFull)} .. ${toFirstName(lastSenderFull)}`;
    }

    threadList.push({
      threadId,
      emails: sortedAsc,
      latestEmail,
      oldestEmail,
      badgeEmailId,
      categoryEmailId: (categoryMessageOf(sortedAsc, options.folders) ?? newestMessage).id,
      hasUnread,
      unreadCount: unreadEmails.length,
      messageCount,
      draftCount,
      firstUnreadEmail,
      isImportant,
      isStarred,
      hasDraft,
      isPriority,
      importanceScore,
      agentPriorityScore,
      awaitingScore,
      listDate: options.order === 'date' ? latestEmail.date : Math.max(...sortedAsc.map(listDateOf)),
      ...(options.folders ? { folders: options.folders } : {}),
      senderDisplay,
    });
  }

  // Single ordering point for every consumer (flat lists, section buckets,
  // AI box): date order, or score-first when Smart Prioritize is on.
  return sortThreadsForDisplay(threadList, options);
}

// Section assignment (stateless, for AI Box and similar views)
export interface SectionData {
  section: InboxSection;
  threads: EmailThread[];
  label: string;
  // Per-section pagination (DB-backed sections only)
  total?: number;
  hasMore?: boolean;
  loading?: boolean;
  /** 0-based current page for Gmail-style per-section pagination. */
  page?: number;
  /** It could not be read, and there are no older rows to show: not the same as empty. */
  failed?: boolean;
}

/**
 * Whether a section renders at all.
 *
 * ONE rule for both section pipelines (the in-memory `assignThreadsToSections`
 * and EmailList's DB-backed one), because a section that appears in one pass and
 * not the other is exactly the flicker this fixes: a "hide when empty" section
 * used to be kept on screen while its rows were still loading, so it rendered
 * with a count of 0 and then VANISHED the moment the load resolved empty. The
 * reader sees a section appear and disappear between two renders of the same
 * mailbox and reads the whole list as unreliable.
 *
 * Hiding it while it is still loading is safe in the other direction: every
 * loading transition PRESERVES the rows the section already had
 * (loadMoreSectionEmails / goToSectionPage both spread the current data), so a
 * populated section never momentarily counts as empty. Only a section that has
 * nothing to show is hidden, and when it gains content it simply appears.
 */
export function sectionIsVisible(view: { hideWhenEmpty: boolean; threadCount: number }): boolean {
  return !view.hideWhenEmpty || view.threadCount > 0;
}

/**
 * Which rows each section shows: the first section a conversation fits takes it,
 * and "Everything else" takes what no other section does, wherever it stands in
 * the user's order. The same rule as the section queries (`sectionMembership`),
 * and `matches` asks what a section holds as they do ({@link threadUnreadIn}), so
 * a row an action just changed goes where the next read will put it, and never to
 * two sections. The rows keep the order they came in.
 */
export function placeInSections<S extends Pick<InboxSection, 'id' | 'filter'>>(
  threads: readonly EmailThread[],
  sections: readonly S[],
  matches: (thread: EmailThread, filter: SectionFilter) => boolean,
): Map<string, EmailThread[]> {
  const placed = new Map<string, EmailThread[]>(sections.map((section) => [section.id, []]));
  const named = sections.filter((section) => section.filter !== 'none' && section.filter !== 'everything_else');
  const rest = sections.find((section) => section.filter === 'everything_else');
  for (const thread of threads) {
    const section = named.find((candidate) => matches(thread, candidate.filter)) ?? rest;
    if (section) placed.get(section.id)!.push(thread);
  }
  return placed;
}

export function assignThreadsToSections(
  threads: EmailThread[],
  sections: InboxSection[],
  matchesFn: (thread: EmailThread, filter: SectionFilter) => boolean,
): SectionData[] {
  const result: SectionData[] = [];
  const usedThreadIds = new Set<string>();
  // The one order of a mail list, within each section too.
  const ordered = sortThreadsForDisplay(threads);

  for (const section of sections) {
    if (section.filter === 'none') continue;

    let sectionThreads: EmailThread[];
    if (section.filter === 'everything_else') {
      sectionThreads = ordered.filter(t => !usedThreadIds.has(t.threadId));
    } else {
      sectionThreads = ordered.filter(t =>
        !usedThreadIds.has(t.threadId) && matchesFn(t, section.filter)
      );
    }

    if (section.maxItems > 0) {
      sectionThreads = sectionThreads.slice(0, section.maxItems);
    }

    if (!sectionIsVisible({ hideWhenEmpty: section.hideWhenEmpty, threadCount: sectionThreads.length })) continue;

    sectionThreads.forEach(t => usedThreadIds.add(t.threadId));
    result.push({
      section,
      threads: sectionThreads,
      label: SECTION_FILTER_LABELS[section.filter],
    });
  }

  return result;
}
