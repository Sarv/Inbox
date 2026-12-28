/**
 * Which messages does an action touch?
 *
 * The ONE answer, for a ticked selection, a row's hover buttons, the keyboard,
 * the reader's toolbar and its menus. Getting it wrong destroys mail the user
 * never selected, so no caller decides it for itself. Which rows of a thread
 * ARE the conversation is a different question, with its own single answer in
 * core's `conversation-membership`.
 *
 * The rule per view (the same sentence stands in the actions-spam-filters
 * package): in Trash, an action takes only the messages that are in Trash.
 * Everywhere else, Delete skips messages already in Trash and still takes your
 * Sent copies, which is deliberate; an answer you have not sent stays in Drafts,
 * unless the row is nothing but drafts. In a folder, Archive and Report spam take
 * only the received messages in that folder. In All Email, search, Starred and
 * labels, they take the received messages that are in the Inbox. "Mark as unread"
 * takes one message, the newest received one: all of them would also mark the
 * user's own replies in Sent as unread, on the server too.
 *
 * A conversation shown in one of those wide views need not have mail in the
 * Inbox. Then Archive and Report spam take its received messages where they are
 * filed: the user looks at that mail, and "only received mail in the Inbox is
 * taken" left no way to archive it but to go and find its folder. Archive
 * leaves alone what is archived already, Report spam what is in Spam.
 *
 * What a folder is (Trash, Spam, Sent, …) is asked of the account a message
 * belongs to ({@link foldersOfAccount}): All Inboxes shows several, and each
 * server names its folders as it likes.
 *
 * Two views narrow further, because their rows stand for one message:
 *
 *   - Drafts: a row IS the draft. Its thread siblings are the received mail the
 *     draft answers, which the user did not select and cannot see there. Taking
 *     the thread once sent received mail to Trash with an unsent reply. The same
 *     holds for a draft open in the reader, in any view.
 *   - Spam: a spam mail can place itself in a real conversation by naming one of
 *     its messages, so an action there never reaches the mail outside Spam.
 *
 * Where no folder is listed (a search in all mail, an email the Inbox Agent
 * cited), the message open in the reader brings the rule of its own folder with
 * it: found in Trash, it is restored or deleted forever, and the live mail of
 * its conversation is left alone ({@link isOpenInTrash}).
 */

import type { EmailRecord } from '@sarvinbox/core';
import {
  conversationFoldersOf,
  conversationMembers,
  conversationStarTargetIds,
  isDraftRow,
  isSentCopy,
  type ConversationFolders,
} from '@sarvinbox/core/conversation-membership';

import { classifyFolder, STANDARD_FOLDER_MAP, type ClassifiableFolder, type StandardFolderType } from '../../config/folder-mapping';
import { foldersOfAccount } from '../../store/account-folders';
import { ALL_INBOXES } from '../../store/inbox-scope';
import { listedFolderId, listedFolderOf, NOT_IN_TRASH_ANY_MORE_MESSAGE, type ListedFolderState } from '../../store/listed-folder';
import type { EmailThread } from '../../utils/thread-utils';
import { isDraftEmail, isRead } from '../../utils/thread-utils';

/** Everything a button or key can do to a conversation. */
export type MessageAction =
  | 'delete' | 'archive' | 'spam' | 'notspam' | 'restore'
  | 'move' | 'copy'
  | 'read' | 'unread' | 'star' | 'unstar' | 'important' | 'unimportant'
  | 'snooze' | 'unsnooze' | 'label' | 'unlabel';

/** Which paths are what in one account, other names for the same role included. */
export interface AccountRoles {
  trashPaths: readonly string[];
  spamPaths: readonly string[];
  /** Mail in one of these is archived: Gmail's All Mail too. */
  archivePaths?: readonly string[];
  /** Where the account's drafts and sent copies live, provider paths included. */
  conversationFolders: ConversationFolders | null;
}

/** The view an action was taken in, as far as the rule cares. Its roles are those of the account on screen. */
export interface MailView extends AccountRoles {
  /** `wide`: All Email, search, Starred, Important, labels, Snoozed. All Inboxes is a `folder`, as Inbox is. */
  kind: 'trash' | 'spam' | 'drafts' | 'sent' | 'archive' | 'folder' | 'wide';
  /** The open folder's path, with the account's other names for the same role. */
  paths: readonly string[];
  /** The roles of the account a message says it belongs to, when that is another one. */
  rolesOf?: (accountId: string | null | undefined) => AccountRoles | null;
  /** A search is showing: its results need not come from the open folder. */
  searching: boolean;
  /** No folder is listed at all: the message open in the reader says by its own folder whether Trash's or Spam's rule holds. */
  openDecides: boolean;
}

/** The part of the mail store that says which view is open. */
export interface MailViewState extends ListedFolderState {
  folders?: readonly (ClassifiableFolder & { id: string })[];
  selectedVirtualFolder?: string | null;
  viewingSnoozed?: boolean;
  activeAccountId?: string | null;
  /** The account the open conversation was read from: its rows do not say. */
  threadAccountId?: string | null;
  viewAccountId?: string | null;
  selectedEmailId?: string | null;
}

const tagged = (email: { tags?: string | null }, paths: readonly string[]): boolean =>
  paths.some((path) => (email.tags || '').includes(`|${path}|`));

/** Every path of one role: the names servers use for it, and this account's own. */
function pathsOfRole(folders: readonly ClassifiableFolder[], role: StandardFolderType): string[] {
  return [...new Set([...STANDARD_FOLDER_MAP[role], ...folders.filter((f) => classifyFolder(f) === role).map((f) => f.path)])];
}

/** Gmail's All Mail holds everything, the Inbox included: a view of it all, not a place mail was put. */
const holdsAllMail = (folder: ClassifiableFolder): boolean =>
  folder.specialUse === '\\All' || /(^|\/)All Mail$/.test(folder.path);

const KIND_OF_ROLE: Partial<Record<StandardFolderType, MailView['kind']>> = {
  trash: 'trash', spam: 'spam', drafts: 'drafts', sent: 'sent', archive: 'archive', starred: 'wide', important: 'wide',
};

const accountRoles = (folders: readonly ClassifiableFolder[]): AccountRoles => ({
  trashPaths: pathsOfRole(folders, 'trash'),
  spamPaths: pathsOfRole(folders, 'spam'),
  archivePaths: [...pathsOfRole(folders, 'archive'), ...folders.filter(holdsAllMail).map((folder) => folder.path)],
  conversationFolders: conversationFoldersOf(folders),
});

/** The roles of the other accounts, looked up once per account. */
function rolesByAccount(state: MailViewState): NonNullable<MailView['rolesOf']> {
  const open = state.selectedEmailId ? state.threadAccountId ?? state.viewAccountId : null;
  const roles = new Map<string, AccountRoles>();
  return (accountId) => {
    const id = accountId ?? open;
    if (!id || id === state.activeAccountId) return null;
    const found = roles.get(id) ?? accountRoles(foldersOfAccount(state, id));
    roles.set(id, found);
    return found;
  };
}

const rolesOf = (row: { accountId?: string | null }, view: MailView): AccountRoles => view.rolesOf?.(row.accountId) ?? view;

/** The view on screen. */
export function mailViewOf(state: MailViewState): MailView {
  const folders = state.folders ?? [];
  const view: MailView = {
    kind: 'wide',
    paths: [],
    ...accountRoles(folders),
    rolesOf: rolesByAccount(state),
    searching: !!state.searchQuery,
    openDecides: false,
  };
  if (!view.searching && state.viewingSnoozed) return view;
  // All Inboxes is the INBOX of several accounts, not a view across folders.
  if (!view.searching && state.selectedVirtualFolder === ALL_INBOXES) return { ...view, kind: 'folder', paths: ['INBOX'] };
  if (!view.searching && state.selectedVirtualFolder) return view;
  // The folder whose mail is listed: a search need not look in the open one, and
  // one started in a view of every folder can name a folder (`in:trash`).
  const folder = listedFolderOf(state);
  if (!folder || holdsAllMail(folder)) return { ...view, openDecides: view.searching && !folder };
  const role = classifyFolder(folder);
  const kind = (role && KIND_OF_ROLE[role]) || 'folder';
  // The results of a search are acted on alike wherever it looked; only the
  // folders whose own rule keeps mail safe keep it for a search in them. A mail
  // open from one that looked in several accounts' folders still says itself.
  if (view.searching && !['trash', 'spam', 'drafts'].includes(kind)) return { ...view, openDecides: !listedFolderId(state) };
  return { ...view, kind, paths: role && role !== 'inbox' ? pathsOfRole(folders, role) : [folder.path] };
}

/** The view of an email opened outside the mail list (a source cited by the Inbox Agent). */
export const detachedMailView = ({ folders, activeAccountId, threadAccountId, viewAccountId, selectedEmailId }: MailViewState): MailView =>
  ({ ...mailViewOf({ folders, activeAccountId, threadAccountId, viewAccountId, selectedEmailId, selectedVirtualFolder: 'detached' }), openDecides: true });

/**
 * Is the message open in the reader mail to restore, or to delete forever? In
 * Trash, and where no folder is listed, when the message itself is there. The
 * reader's buttons and {@link messagesFor} both ask here: "Delete forever"
 * shown by one rule and carried out by another sent live mail to Trash.
 */
export const isOpenInTrash = (open: { tags?: string | null; accountId?: string | null }, view: MailView): boolean =>
  (view.kind === 'trash' || view.openDecides) && tagged(open, rolesOf(open, view).trashPaths);

/** Is a message in the folder on screen: of its own account, where the view is a role (`in:trash` in All Inboxes)? */
function isListed(row: EmailRecord, view: MailView): boolean {
  const own = rolesOf(row, view);
  if (view.kind === 'trash') return tagged(row, own.trashPaths);
  return tagged(row, view.kind === 'spam' ? own.spamPaths : view.paths);
}

/** The newest of some messages, as a list of one; a tie goes to the later row. */
const newestOf = (rows: readonly EmailRecord[]): EmailRecord[] =>
  rows.length === 0 ? [] : [rows.reduce((newest, row) => ((row.date || 0) >= (newest.date || 0) ? row : newest))];

/**
 * The messages of ONE conversation an action touches, in the rows' order.
 *
 * `rows` are the conversation's rows as loaded, drafts and Trash copies
 * included. `openId` is the message open in the reader, when the action comes
 * from there. Empty means the action has nothing to do here: say so
 * ({@link nothingToActOn}) and never fall back to other messages.
 */
export function messagesFor(
  action: MessageAction,
  rows: readonly EmailRecord[],
  view: MailView,
  openId?: string | null,
): EmailRecord[] {
  if (rows.length === 0) return [];
  const open = openId ? rows.find((row) => row.id === openId) : undefined;
  // A conversation is one account's.
  const own = rolesOf(open ?? rows[0], view);
  const folders = own.conversationFolders;
  const isDraft = (row: EmailRecord) => isDraftRow(row.tags, folders);
  const inTrash = (row: EmailRecord) => tagged(row, own.trashPaths);
  const inSpam = (row: EmailRecord) => tagged(row, own.spamPaths);
  const inInbox = (row: EmailRecord) => tagged(row, STANDARD_FOLDER_MAP.inbox);
  // Mail the user sent to themselves is one row in both Sent and the Inbox.
  const isReceived = (row: EmailRecord) => !isDraft(row) && (!isSentCopy(row.tags, folders) || inInbox(row));
  /** Take `some`, narrowed for the actions that do not mean every one of them. */
  const take = (some: readonly EmailRecord[]): EmailRecord[] => {
    if (action === 'unread') {
      // One the open folder lists, when it lists a received one: its badge counts that.
      const received = some.filter(isReceived);
      const listed = view.kind === 'wide' ? [] : received.filter((row) => isListed(row, view));
      return newestOf([listed, received, some].find((rows) => rows.length > 0) ?? []);
    }
    if (action === 'star' || action === 'important') {
      const latest = new Set(conversationStarTargetIds(some, true, folders));
      return some.filter((row) => latest.has(row.id));
    }
    return action === 'archive' || action === 'spam' || action === 'notspam' ? some.filter((row) => !isDraft(row)) : [...some];
  };

  if (action === 'restore') return rows.filter(inTrash);
  if (open ? isOpenInTrash(open, view) : view.kind === 'trash') return take(rows.filter(inTrash));

  const notInTrash = rows.filter((row) => !inTrash(row));

  if (open && isDraftEmail(open, folders)) {
    // The draft is the open message; the mail it answers stays where it is.
    if (action === 'delete' || action === 'move' || action === 'copy') return [open];
    if (action === 'archive' || action === 'spam' || action === 'notspam') return [];
  } else if (view.kind === 'drafts' && !open) {
    return take(notInTrash.filter((row) => isDraftEmail(row, folders)));
  } else if (view.kind === 'spam' || (view.openDecides && open && inSpam(open))) {
    const spam = notInTrash.filter(inSpam);
    if (spam.length > 0) return action === 'spam' ? [] : take(spam);
  }

  // Without the junk copies: moving or starring a conversation is not about them.
  const outsideSpam = notInTrash.filter((row) => !inSpam(row));
  const genuine = outsideSpam.length > 0 ? outsideSpam : notInTrash;

  // Opened from a link or a notification, a conversation can have nothing in
  // the open folder. That folder then says nothing about it.
  const here = view.kind === 'wide' ? [] : notInTrash.filter((row) => isListed(row, view) && !isDraft(row));
  /** Outside one folder: the received mail in the Inbox, and when none is there, the received mail where it is filed. */
  const receivedAnywhere = (isDone: (row: EmailRecord) => boolean): EmailRecord[] => {
    const received = notInTrash.filter(isReceived);
    const inbox = received.filter(inInbox);
    return inbox.length > 0 || view.kind !== 'wide' ? inbox : received.filter((row) => !isDone(row));
  };

  switch (action) {
    case 'delete': {
      const messages = notInTrash.filter((row) => !isDraft(row));
      return messages.length > 0 ? messages : notInTrash;
    }
    case 'archive':
      if (here.length > 0) return view.kind === 'archive' ? [] : here.filter(isReceived);
      return receivedAnywhere((row) => inSpam(row) || tagged(row, own.archivePaths ?? STANDARD_FOLDER_MAP.archive));
    case 'spam':
      if (here.length > 0) return here.filter(isReceived);
      return receivedAnywhere(inSpam);
    case 'notspam': {
      const spam = notInTrash.filter((row) => inSpam(row) && !isDraft(row));
      return spam.length > 0 ? spam : notInTrash.filter(isReceived);
    }
    case 'move':
    case 'copy': {
      if (here.length > 0) return here;
      const received = genuine.filter(isReceived);
      return received.length > 0 ? received : genuine;
    }
    case 'unstar':
    case 'unimportant':
      // One copy left starred keeps the whole conversation starred.
      return [...rows];
    case 'read':
    case 'unlabel':
    case 'unsnooze':
      // Every copy, so nothing keeps the row bold, labelled or asleep.
      return notInTrash.length > 0 ? notInTrash : [...rows];
    default: {
      // Star, mark unread, snooze and label are about the messages themselves.
      const members = conversationMembers(genuine.length > 0 ? genuine : rows, folders);
      const wanted = new Set((members.length > 0 ? members : rows).map((row) => row.id));
      return take(rows.filter((row) => wanted.has(row.id)));
    }
  }
}

/** The messages an action touches across the ticked conversations, in list order. */
export function selectedMessagesFor(
  action: MessageAction,
  threads: readonly Pick<EmailThread, 'threadId' | 'emails'>[],
  ticked: ReadonlySet<string>,
  view: MailView,
): EmailRecord[] {
  return threads.filter((t) => ticked.has(t.threadId)).flatMap((t) => messagesFor(action, t.emails, view));
}

/** The rows the open folder lists a conversation for; none in a view of every folder. */
function listedRows(rows: readonly EmailRecord[], view: MailView): EmailRecord[] {
  if (view.kind === 'drafts') return rows.filter((row) => isDraftEmail(row, rolesOf(row, view).conversationFolders));
  return rows.filter((row) => isListed(row, view));
}

/**
 * The rows to hide once an action has taken `taken` out of a conversation: what
 * is left of it, when the view has no reason to list it any more (your own
 * reply after an archive). Empty while it stays in the list: the received mail
 * of a draft that was deleted from the Inbox, or the second of two drafts.
 */
export function leftoversOf(rows: readonly EmailRecord[], taken: ReadonlySet<string>, view: MailView): EmailRecord[] {
  const rest = rows.filter((row) => !taken.has(row.id));
  if (view.kind !== 'wide' && !view.searching) return listedRows(rest, view).length > 0 ? [] : rest;
  // A view of every folder lists a conversation for its messages. An action that
  // took only an unsent reply left them all.
  const tookDraftsOnly = rows.every((row) => !taken.has(row.id) || isDraftEmail(row, rolesOf(row, view).conversationFolders));
  const live = rest.some((row) => !tagged(row, rolesOf(row, view).trashPaths) && !tagged(row, rolesOf(row, view).spamPaths));
  return tookDraftsOnly && live ? [] : rest;
}

/**
 * The message a conversation opens on, and the one its highlight stands on: the
 * first unread, else the latest.
 *
 * In Trash, Spam and Drafts it is one the VIEW lists. The row also carries the
 * conversation's other mail, and opening on that would make Delete mean it.
 * Everywhere else it is a message, never the user's unfinished reply
 * (`badgeEmailId` skips drafts), or Delete would mean the draft alone.
 */
export function entryEmailId(
  thread: Pick<EmailThread, 'emails' | 'firstUnreadEmail' | 'latestEmail' | 'badgeEmailId'>,
  view: MailView,
): string {
  const listed = ['trash', 'spam', 'drafts'].includes(view.kind) ? listedRows(thread.emails, view) : [];
  if (view.kind === 'drafts' && listed.length > 0) return listed[listed.length - 1].id;
  if (listed.length > 0) return (listed.find((row) => !isRead(row)) ?? listed[listed.length - 1]).id;
  return thread.firstUnreadEmail?.id ?? thread.badgeEmailId ?? thread.latestEmail.id;
}

/** What to tell the user when {@link messagesFor} found nothing among `rows` for an action. */
export function nothingToActOn(action: MessageAction, view: MailView, rows?: readonly EmailRecord[]): string {
  // Moved out of Trash since the list was read, on another device or in webmail.
  if (view.kind === 'trash' && rows?.length && !rows.some((row) => tagged(row, rolesOf(row, view).trashPaths))) return NOT_IN_TRASH_ANY_MORE_MESSAGE;
  const inOneFolder = view.kind === 'folder' || view.kind === 'archive';
  const isDraft = (row: EmailRecord) => isDraftEmail(row, rolesOf(row, view).conversationFolders);
  const isOwn = (row: EmailRecord) => isSentCopy(row.tags, rolesOf(row, view).conversationFolders);
  const messages = (rows ?? []).filter((row) => !isDraft(row));
  const received = messages.filter((row) => !isOwn(row));
  // The rest of a conversation outside one folder: only the user's own mail, or what is there already.
  const onlyOwn = !inOneFolder && messages.length > 0 && received.length === 0;
  const allIn = (paths: (roles: AccountRoles) => readonly string[]) =>
    !inOneFolder && received.length > 0 && received.every((row) => tagged(row, paths(rolesOf(row, view))));
  const isDrafts = !inOneFolder && !!rows?.length && messages.length === 0;
  const taken = 'only received mail' + (inOneFolder ? ' in this folder' : '') + ' is taken';
  // In Trash and Spam only drafts are left out, as in Drafts itself.
  const onlyDrafts = isDrafts || view.kind === 'drafts' || view.kind === 'trash' || view.kind === 'spam';
  switch (action) {
    case 'delete': return 'This mail is already in Trash. Open Trash to delete it forever.';
    case 'archive':
      if (view.kind === 'sent') return 'Nothing was archived: this is mail you sent. Archive received mail from the Inbox.';
      if (view.kind === 'archive' || allIn((roles) => roles.archivePaths ?? STANDARD_FOLDER_MAP.archive)) return 'This mail is already archived.';
      if (onlyOwn) return 'Nothing was archived: this is mail you sent.';
      return onlyDrafts ? 'A draft cannot be archived.' : `Nothing was archived: ${taken}.`;
    case 'spam':
      if (view.kind === 'spam' || allIn((roles) => roles.spamPaths)) return 'This mail is already in Spam.';
      if (view.kind === 'sent' || onlyOwn) return 'Nothing was reported as spam: this is mail you sent.';
      return onlyDrafts ? 'A draft cannot be reported as spam.' : `Nothing was reported as spam: ${taken}.`;
    default: return 'There is no message here for this action.';
  }
}
