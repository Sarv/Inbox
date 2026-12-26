/**
 * The ONE order of a mail list, and what puts a conversation in an inbox section.
 *
 * A page of mail is cut in three places: SQL picks the page of one account, the
 * main process merges the pages of several accounts, and the window sorts the
 * rows it was given. When two of them disagree the list looks shuffled and new
 * mail hides on a later page: All Inboxes was merged newest first and then shown
 * by AI score, so mail from 16:08 and 12:10 stood above mail from 15:26 and
 * 17:39. All three ask this module.
 *
 * Pure (conversation-membership only), so the window imports it through the
 * `@sarvinbox/core/thread-order` alias, never the core barrel.
 */
import {
  deletedOrJunkPaths, isExcludedFolderCopy, isLiveDraft, isSentCopy, isSnoozedCopy, listDateOf, listingExcludedPaths,
  type ConversationFolders,
} from './conversation-membership';

/** After a day without a score, mail is no longer new: the scorer is not coming to it. */
export const AWAITING_SCORE_SECONDS = 24 * 60 * 60;

/** The oldest date (Unix seconds) at which mail still counts as waiting for its score. */
export function awaitingScoreSince(nowMs: number = Date.now()): number {
  return nowMs / 1000 - AWAITING_SCORE_SECONDS;
}

/** What the order reads of one message. Every list row and every light database row has it. */
export interface ThreadOrderMessage {
  id: string;
  threadId?: string | null;
  accountId?: string | null;
  tags?: string | null;
  flags?: string[] | null;
  /** Unix seconds. */
  date: number;
  /** When it came back from a snooze (Unix seconds): see {@link listDateOf}. */
  returnedAt?: number | null;
  priorityScore?: number | null;
  aiProcessedAt?: number | null;
}

/** A conversation's place in the list. */
export interface ThreadRank {
  threadId: string;
  /** Empty outside All Inboxes. */
  accountId: string;
  /** The newest {@link listDateOf} of the conversation, Unix seconds: the time its row shows. */
  date: number;
  /** The highest AI score among its messages, 0 without one. */
  score: number;
  /** Its newest message is new mail the AI has not scored yet ({@link isAwaitingScore}). */
  awaiting: boolean;
}

const seen = (message: Pick<ThreadOrderMessage, 'tags' | 'flags'>): boolean =>
  message.tags ? message.tags.includes('|read|') : !!message.flags?.includes('\\Seen');

/**
 * Whether a message is new mail whose score is still on the way (its body or
 * the scorer is). Such mail is new, not unimportant. "No score" alone does not
 * say that: the user's own replies, mail read before the AI came to it and mail
 * under a "Skip AI checks" filter never get one, and must not stand above
 * important unread mail for a day.
 */
export function isAwaitingScore(message: ThreadOrderMessage, since: number): boolean {
  const tags = message.tags ?? '';
  return message.priorityScore == null && !message.aiProcessedAt && message.date > since
    && !seen(message) && !isLiveDraft(tags) && !isExcludedFolderCopy(tags)
    && !tags.includes('|deleted|') && !isSentCopy(tags);
}

/** The message a row speaks for: its newest that is not a draft, else its newest. */
export function newestThreadMessage<T extends ThreadOrderMessage>(messages: readonly T[]): T {
  let newest = messages[0];
  let newestMail: T | null = null;
  for (const message of messages) {
    if (message.date >= newest.date) newest = message;
    if (!isLiveDraft(message.tags) && (!newestMail || message.date >= newestMail.date)) newestMail = message;
  }
  return newestMail ?? newest;
}

/** The rank of ONE conversation, from its messages (at least one). */
export function threadRankOf(messages: readonly ThreadOrderMessage[], since: number): ThreadRank {
  const first = messages[0];
  return {
    threadId: first.threadId || first.id,
    accountId: first.accountId ?? '',
    date: messages.reduce((latest, message) => Math.max(latest, listDateOf(message)), listDateOf(first)),
    score: messages.reduce((highest, message) => Math.max(highest, message.priorityScore ?? 0), 0),
    awaiting: isAwaitingScore(newestThreadMessage(messages), since),
  };
}

/** Descending by character code, the way SQLite's `ORDER BY … DESC` compares text. */
const descendingText = (a: string, b: string): number => (a === b ? 0 : a > b ? -1 : 1);

/**
 * The order of a mail list: newest conversation first. With `priorityFirst`
 * ("Sort by: Priority", which the user has to choose) new mail still waiting
 * for its score comes first, then the higher score, then the newer date.
 *
 * Total: equal dates fall back to the conversation id, then the account id,
 * exactly as the database pages do, so no conversation is skipped or repeated
 * where one page ends and the next begins.
 */
export function compareThreadRank(a: ThreadRank, b: ThreadRank, priorityFirst: boolean): number {
  if (priorityFirst) {
    if (a.awaiting !== b.awaiting) return a.awaiting ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
  }
  return b.date - a.date
    || descendingText(a.threadId, b.threadId)
    || descendingText(a.accountId, b.accountId);
}

/** What a conversation can have that puts it in an inbox section. */
export type SectionFlag = 'important_unread' | 'starred' | 'important' | 'unread';

const SECTION_FLAGS: readonly string[] = ['important_unread', 'starred', 'important', 'unread'];

export const isSectionFlag = (filter: string): filter is SectionFlag => SECTION_FLAGS.includes(filter);

/** The conversations of a section: those with `has` (null: whatever they have) and none of `without`. */
export interface SectionMembership {
  has: SectionFlag | null;
  without: SectionFlag[];
}

/** The section names a caller may ask for without naming its other sections. */
const SECTIONS_ALONE: ReadonlyMap<string, SectionMembership> = new Map<string, SectionMembership>([
  ['all', { has: null, without: [] }],
  ['important_unread', { has: 'important_unread', without: [] }],
  ['starred', { has: 'starred', without: ['important_unread'] }],
  ['everything_else', { has: null, without: ['important_unread', 'starred'] }],
  ['important', { has: 'important', without: [] }],
  ['unread', { has: 'unread', without: [] }],
  ['not_important', { has: null, without: ['important'] }],
  ['read', { has: null, without: ['unread'] }],
]);

/**
 * Which conversations belong to `filter`, given the sections the inbox shows in
 * their order. Each conversation is in exactly one of them: the first section
 * it fits, and "Everything else" is what no other section takes. (With fixed
 * definitions a starred, important, unread conversation was in no section at
 * all of an inbox that had only Starred and Everything else, and in two of one
 * that had Unread and Starred.)
 *
 * `null` for a name that is no section: nothing is listed for it.
 */
export function sectionMembership(filter: string, sections?: readonly string[] | null): SectionMembership | null {
  if (filter !== 'all' && sections?.includes(filter)) {
    if (filter === 'everything_else') return { has: null, without: [...new Set(sections.filter(isSectionFlag))] };
    if (isSectionFlag(filter)) {
      return { has: filter, without: [...new Set(sections.slice(0, sections.indexOf(filter)).filter(isSectionFlag))] };
    }
    return null;
  }
  return SECTIONS_ALONE.get(filter) ?? null;
}

/** Asks one message whether it carries a tag. */
type HasTag = (tag: string) => boolean;

/** Unread mail, and unread mail that is important, in one message or in a list. */
export interface UnreadState {
  unread: boolean;
  importantUnread: boolean;
}

/** What one message adds to "unread" and "important and unread": both ask ONE message, never two of them. */
export function unreadStateOf(has: HasTag): UnreadState {
  const read = has('read');
  return { unread: !read && !has('deleted'), importantUnread: has('important') && !read };
}

/**
 * Whether a copy is hidden from `folder`'s list by ANOTHER special folder it is in too. No folder: from every list.
 * `folders`: the account's own Trash, Spam and Drafts beside the standard names.
 */
export const isShadowedIn = (has: HasTag, folder: string | null, folders?: ConversationFolders | null): boolean =>
  listingExcludedPaths(folders).some((special) => special !== folder && has(special));

/**
 * Whether a snooze takes mail out of `folder`'s list. Every folder but Trash and
 * Spam: mail that was thrown away while snoozed must still be found there.
 */
export const snoozeHidesIn = (folder: string | null, folders?: ConversationFolders | null): boolean =>
  folder === null || !deletedOrJunkPaths(folders).includes(folder);

/**
 * The tags of a row as {@link HasTag}. `INBOX` is the one mailbox name IMAP
 * matches in any case, and a server may spell it `Inbox`.
 */
const tagsHave = (tags: string): HasTag => (tag) =>
  (tag.toUpperCase() === 'INBOX' ? tags.toUpperCase().includes('|INBOX|') : tags.includes(`|${tag}|`));

/**
 * Whether the conversation has unread mail, and important unread mail, IN the
 * list of `folder` (null: All Email, mail listed anywhere): the JS twin of the
 * read model's `has_unread` / `has_important_unread`, which the sections and the
 * Unread filter are read by.
 *
 * Not the row's bold, which any unread copy sets. A conversation with a read
 * message in INBOX and an unread one that was archived is bold, and is still
 * read mail to the INBOX: asked by its bold, the window moved it out of the
 * section it was read into and the numbers beside both sections were wrong.
 *
 * `messages` are all rows of the conversation; one without tags counts as listed.
 * A snoozed one is in no list until its time ({@link snoozeHidesIn}).
 */
export function unreadInList(
  messages: ReadonlyArray<Pick<ThreadOrderMessage, 'tags' | 'flags'> & { isImportant?: boolean; snoozeUntil?: number | null }>,
  folder: string | null,
  folders?: ConversationFolders | null,
): UnreadState {
  const found: UnreadState = { unread: false, importantUnread: false };
  const snoozeHides = snoozeHidesIn(folder, folders);
  for (const message of messages) {
    const inTags = message.tags ? tagsHave(message.tags) : null;
    if (inTags && ((folder !== null && !inTags(folder)) || isShadowedIn(inTags, folder, folders))) continue;
    if (snoozeHides && isSnoozedCopy(message)) continue;
    const state = unreadStateOf(inTags
      ?? ((tag) => (tag === 'read' ? seen(message) : tag === 'important' && !!message.isImportant)));
    found.unread ||= state.unread;
    found.importantUnread ||= state.importantUnread;
  }
  return found;
}

/** Whether a conversation with these flags is in the section: the JS twin of the section queries. */
export function belongsToSection(membership: SectionMembership, has: (flag: SectionFlag) => boolean): boolean {
  return (membership.has === null || has(membership.has)) && !membership.without.some(has);
}
