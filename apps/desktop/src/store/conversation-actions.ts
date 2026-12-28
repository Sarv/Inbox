import type { EmailRecord } from '@sarvinbox/core';

import {
  detachedMailView,
  entryEmailId,
  leftoversOf,
  mailViewOf,
  messagesFor,
  nothingToActOn,
  type MailView,
  type MessageAction,
} from '../components/email-list/bulk-selection';
import { nextConversation } from '../utils/next-conversation';
import { hasStarredFlag, type EmailThread } from '../utils/thread-utils';

import { showActionNotice } from './action-notice';
import { useEmailStore } from './email-store';
import { staysListed } from './leaves-list';
import { asOwnedNow } from './leaving-mail';
import { loadMailAfterOpen } from './reader-place';
import { readOn } from './reader-walk';
import { clearTicks, hideLeftovers, navigableThreads, tickedConversations, useSelectionStore } from './selection-store';
import { BULK_CONFIRM_THRESHOLD } from './slices/email-actions-slice';

type Conversation = Pick<EmailThread, 'threadId' | 'emails'>;

/** The conversations a button or key was used on. */
export interface ActionScope {
  /**
   * `ticked` rows, one `row` of the list (its hover buttons), the `open` email,
   * or the `highlighted` row.
   */
  kind: 'ticked' | 'row' | 'open' | 'highlighted';
  conversations: readonly Conversation[];
  view: MailView;
  /** The open message, for `open`. */
  openId: string | null;
  /** An email open outside the mail list: a source the Inbox Agent cited. */
  detached: boolean;
}

/** The ticked rows, or null with none. */
export function tickedScope(): ActionScope | null {
  const conversations = tickedConversations();
  if (conversations.length === 0) return null;
  return { kind: 'ticked', conversations, view: mailViewOf(useEmailStore.getState()), openId: null, detached: false };
}

export function rowScope(thread: Conversation): ActionScope {
  return { kind: 'row', conversations: [thread], view: mailViewOf(useEmailStore.getState()), openId: null, detached: false };
}

/**
 * The email open in the reader, with every loaded row of its conversation: the
 * thread as loaded, which leaves out Trash copies while live messages remain,
 * and the list's row, which has them.
 *
 * Null when the open email itself is not loaded. Guessing from its siblings
 * would let Delete on a draft that was just saved again take the mail it
 * answers.
 */
export function openScope({ detached = false, openId }: { detached?: boolean; openId?: string } = {}): ActionScope | null {
  const state = useEmailStore.getState();
  const id = openId ?? state.selectedEmailId;
  if (!id) return null;
  const listed = detached ? undefined : navigableThreads().find((thread) => thread.emails.some((email) => email.id === id));
  const open = state.threadEmails.find((email) => email.id === id)
    ?? listed?.emails.find((email) => email.id === id)
    ?? (detached ? undefined : [...state.emails, ...state.searchResults].find((email) => email.id === id));
  if (!open) return null;

  // The same thread id exists in every account: the loaded thread counts only
  // when it is this email's own.
  const owner = open.accountId ?? state.viewAccountId ?? state.activeAccountId;
  const loadedIsOwn = state.threadEmails.some((email) => email.id === id)
    || (!!open.threadId && state.threadEmails[0]?.threadId === open.threadId
      && (!state.threadAccountId || !owner || state.threadAccountId === owner));
  const rows = new Map<string, EmailRecord>();
  for (const email of [...(loadedIsOwn ? state.threadEmails : []), ...(listed?.emails ?? []), open]) {
    if (!rows.has(email.id)) rows.set(email.id, email);
  }
  return {
    kind: 'open',
    conversations: [{ threadId: open.threadId ?? open.id, emails: [...rows.values()] }],
    view: detached ? detachedMailView(state) : mailViewOf(state),
    openId: id,
    detached,
  };
}

/** The highlighted row, or null when it is not on screen: a key never acts on a row the user cannot see. */
function highlightedScope(): ActionScope | null {
  const state = useEmailStore.getState();
  const id = state.highlightedEmailId;
  if (!id) return null;
  const listed = navigableThreads().find((thread) => thread.threadId === id || thread.emails.some((email) => email.id === id));
  const lone = listed || useSelectionStore.getState().onScreen
    ? undefined
    : (state.searchQuery ? state.searchResults : state.emails).find((email) => email.id === id);
  const conversation = listed ?? (lone && { threadId: lone.threadId ?? lone.id, emails: [lone] });
  if (!conversation) return null;
  return { kind: 'highlighted', conversations: [conversation], view: mailViewOf(state), openId: null, detached: false };
}

/**
 * The one conversation the user is on: the open email, else the highlighted
 * row. `detached` is an email cited by the Inbox Agent, open beside the chat;
 * the mail list behind it is then never meant.
 */
export function currentScope({ detached = false }: { detached?: boolean } = {}): ActionScope | null {
  return detached || useEmailStore.getState().selectedEmailId ? openScope({ detached }) : highlightedScope();
}

/** What a key that changes mail acts on: the ticked rows, else {@link currentScope}. */
export const keyScope = (options: { detached?: boolean } = {}): ActionScope | null =>
  (options.detached ? null : tickedScope()) ?? currentScope(options);

/** The messages of a scope an action touches. */
export const scopeMessages = (action: MessageAction, scope: ActionScope): EmailRecord[] =>
  scope.conversations.flatMap((conversation) => messagesFor(action, conversation.emails, scope.view, scope.openId));

const rowsOf = (conversations: readonly Conversation[]): EmailRecord[] => conversations.flatMap((conversation) => conversation.emails);

/** Say how many of the chosen conversations an action has nothing to do in, and why: they were ticked too. False when there are none. */
function sayWhatIsLeft(action: MessageAction, { conversations, view, openId }: ActionScope): boolean {
  const left = conversations.filter((conversation) => messagesFor(action, conversation.emails, view, openId).length === 0);
  if (left.length === 0) return false;
  showActionNotice(`${left.length} of ${conversations.length} conversations ${left.length === 1 ? 'stays' : 'stay'} where ${left.length === 1 ? 'it is' : 'they are'}. ${nothingToActOn(action, view, rowsOf(left))}`);
  return true;
}

/** Their ids; says why on screen when there are none. */
export function scopeIds(action: MessageAction, scope: ActionScope): string[] {
  const ids = scopeMessages(action, scope).map((email) => email.id);
  if (ids.length === 0) showActionNotice(nothingToActOn(action, scope.view, rowsOf(scope.conversations)));
  return ids;
}

/** The star a toggle sets: on unless every conversation already has one. */
export const starsOn = (scope: ActionScope): boolean => scope.conversations.some((conversation) => !conversation.emails.some(hasStarredFlag));

/** Actions that take a conversation out of the list. */
export type RemovalAction = 'delete' | 'archive' | 'spam' | 'notspam';

const isGone = (ids: ReadonlySet<string>): boolean => {
  const { emails, searchResults, threadEmails, sectionData } = useEmailStore.getState();
  return ![emails, searchResults, threadEmails, ...Object.values(sectionData ?? {}).map((section) => section.emails)]
    .some((rows) => rows.some((email) => ids.has(email.id)));
};

/** The ticks go with their rows: after "Cancel", and where nothing was moved, they stay for another try. */
function untickOnceGone(removed: ReadonlySet<string>, done: Promise<unknown>): void {
  if (isGone(removed)) { clearTicks(); return; }
  const stop = useEmailStore.subscribe(() => {
    if (!isGone(removed)) return;
    stop();
    clearTicks();
  });
  void done.then(stop, stop);
}

/**
 * Run `remove` on the messages `ids`, then stand on the next conversation: open
 * it when the removed one was open, else highlight it.
 *
 * `remove` takes the rows off the screen at once, or first asks the user (many
 * messages, or a delete that cannot be undone). While it asks nothing has gone,
 * so nothing moves: a cancelled delete leaves the user where they were. After
 * a yes, `bulkRemoveEmails` moves the highlight itself, and the reader closes.
 *
 * `loaded` is the conversation to open when it had to be read first; null: there
 * is one and it could not be read, so the reader closes instead of passing it over.
 */
function removeAndMoveOn(scope: ActionScope, ids: readonly string[], remove: () => unknown, loaded?: EmailThread | null): Promise<unknown> {
  const removed = new Set(ids);
  const own = new Set(scope.conversations.flatMap((conversation) => conversation.emails.map((email) => email.id)));
  const before = useEmailStore.getState();
  let anchor = scope.openId ?? before.highlightedEmailId;
  if (scope.kind === 'ticked' && !before.selectedEmailId && !own.has(anchor ?? '')) {
    // The highlight is elsewhere or nowhere: it follows the ticked rows.
    anchor = [...own][own.size - 1];
    useEmailStore.setState({ highlightedEmailId: anchor });
  }
  const threads = scope.detached ? [] : navigableThreads();
  const next = loaded === undefined ? nextConversation(threads, removed, anchor, { forwardOnly: scope.kind === 'open' }) : loaded;
  const nextId = next && entryEmailId(next, scope.view);

  const done = Promise.resolve(remove());
  if (scope.kind === 'ticked') untickOnceGone(removed, done);
  if (!isGone(removed)) {
    return done.then(() => {
      const now = useEmailStore.getState();
      if (scope.kind === 'open' && now.selectedEmailId === before.selectedEmailId && isGone(removed)) now.clearSelectedEmail();
    });
  }
  const after = useEmailStore.getState();
  if (scope.kind !== 'open') {
    // The open email went with its row: close the reader instead of leaving it
    // on the part of the conversation that stayed.
    if (after.selectedEmailId && own.has(after.selectedEmailId)) after.clearSelectedEmail();
    if (own.has(anchor ?? '')) useEmailStore.setState({ highlightedEmailId: nextId });
    return done;
  }
  // At the end of the list the store may have moved back to the one before.
  const stayed = after.selectedEmailId === before.selectedEmailId || own.has(after.selectedEmailId ?? '');
  const target = nextId ?? (scope.detached || stayed || loaded === null ? null : after.selectedEmailId);
  if (target) readOn(() => after.selectEmail(target));
  else after.clearSelectedEmail();
  return done;
}

/** The open mail that goes as soon as the one after it is loaded: a second press of the key meanwhile asks nothing new. */
let leaving: string | null = null;
const isLeaving = ({ kind, openId }: ActionScope): boolean => kind === 'open' && !!openId && leaving === openId;

/** {@link removeAndMoveOn}; the reader's next mail is loaded first when it is not yet ({@link loadMailAfterOpen}). */
async function removeAndReadOn(scope: ActionScope, ids: readonly string[], remove: () => unknown): Promise<unknown> {
  const { openId } = scope;
  const isReading = scope.kind === 'open' && !scope.detached;
  const loading = isReading ? loadMailAfterOpen(navigableThreads()) : undefined;
  if (!loading) return removeAndMoveOn(scope, ids, remove);
  leaving = openId;
  return asOwnedNow(ids, useEmailStore.getState()._accountIdFor, async () => {
    const loaded = await loading.finally(() => { leaving = null; });
    // The user went elsewhere meanwhile: it goes, and what they are on stays open.
    return useEmailStore.getState().selectedEmailId === openId ? removeAndMoveOn(scope, ids, remove, loaded) : remove();
  });
}

/**
 * File the messages of a list that goes on showing them (`staysListed`). The
 * rows stay where they are and the ticks go. The reader goes on to the next
 * conversation, as it does after every archive. Beside the list nothing would
 * have changed, so a sentence says that it was done (`isTold`: one says so already).
 */
async function fileInPlace(scope: ActionScope, ids: readonly string[], done: string, file: () => Promise<boolean>, isTold: boolean): Promise<void> {
  const openWas = useEmailStore.getState().selectedEmailId;
  const next = scope.kind === 'open' ? nextConversation(scope.detached ? [] : navigableThreads(), new Set(ids), openWas, { forwardOnly: true }) : null;
  const goOn = () => {
    const now = useEmailStore.getState();
    if (scope.kind !== 'open' || now.selectedEmailId !== openWas) return;
    if (next) readOn(() => now.selectEmail(entryEmailId(next, scope.view)));
    else now.clearSelectedEmail();
  };
  const filing = file();
  // So many are asked about first, and "Cancel" leaves the user where they were.
  const isAsked = ids.length >= BULK_CONFIRM_THRESHOLD;
  if (!isAsked) goOn();
  if (!await filing) return;
  if (isAsked) goOn();
  if (scope.kind === 'ticked') clearTicks();
  if (scope.kind !== 'open' && !isTold) {
    showActionNotice(`${done} ${scope.conversations.length === 1 ? 'It stays' : 'They stay'} in this list, which shows mail of every folder.`);
  }
}

/** Hide what the action leaves of the conversations it takes out of the list; returns the undo. */
function hideRestOf(scope: ActionScope, ids: readonly string[]): () => void {
  const taken = new Set(ids);
  return hideLeftovers(scope.conversations.flatMap((c) => leftoversOf(c.emails, taken, scope.view)).map((email) => email.id));
}

/** Delete, archive, report spam or take out of Spam. False when there was nothing to do. Ticked rows are unticked once they are gone. */
export function removeConversations(action: RemovalAction, scope: ActionScope): boolean {
  const ids = scopeIds(action, scope);
  if (ids.length === 0) return false;
  if (isLeaving(scope)) return true;
  const store = useEmailStore.getState();
  const isTold = sayWhatIsLeft(action, scope);
  if (!scope.detached && staysListed(store, action)) {
    void fileInPlace(scope, ids, 'Archived.', () => store.bulkRemoveEmails(ids, action), isTold);
    return true;
  }
  const rows = rowsOf(scope.conversations);
  // An email on its own keeps the single-message path: its delete can be undone.
  if (rows.length === 1 && (scope.kind === 'open' || scope.kind === 'highlighted')) {
    const report = (id: string) => store.moveToSpam(id, true);
    const single = { delete: store.deleteEmail, archive: store.archiveEmail, spam: report, notspam: store.moveFromSpam }[action];
    void removeAndReadOn(scope, ids, () => single(ids[0]));
    return true;
  }
  const release = hideRestOf(scope, ids);
  // The list is read again before this settles; from then on it decides.
  void removeAndReadOn(scope, ids, () => store.bulkRemoveEmails(ids, action)).finally(release);
  return true;
}

/** Move or copy to a folder. False when there was nothing to do. Ticked rows that were moved are unticked; after a copy they are still there, and ticked. */
export function fileConversations(mode: 'move' | 'copy', scope: ActionScope, folderId: string): boolean {
  const ids = scopeIds(mode, scope);
  if (ids.length === 0) return false;
  const store = useEmailStore.getState();
  if (mode === 'copy') {
    void store.bulkCopyToFolder(ids, folderId);
    return true;
  }
  if (isLeaving(scope)) return true;
  if (!scope.detached && staysListed(store, 'move', { folderId, accountId: store._accountIdFor(ids[0]) })) {
    void fileInPlace(scope, ids, 'Moved.', () => store.bulkMoveToFolder(ids, folderId), false);
    return true;
  }
  // A move does not read the list again, so what it leaves behind stays hidden
  // until the view changes.
  hideRestOf(scope, ids);
  void removeAndReadOn(scope, ids, () => store.bulkMoveToFolder(ids, folderId));
  return true;
}

/** Asks the menu that fits what the snooze key was used on to open. */
export const OPEN_SNOOZE_EVENT = 'sarvinbox:open-snooze';
export interface SnoozeKeyDetail {
  kind: ActionScope['kind'];
  threadId: string;
}
