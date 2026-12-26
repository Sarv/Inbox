import { conversationFoldersOf, latestConversationMember } from '@sarvinbox/core/conversation-membership';
import { createLogger } from '@sarvinbox/core/logger';
import { useCallback, useEffect, useRef } from 'react';

import type { AppSection } from '../components/AppSidebar';
import { entryEmailId, mailViewOf } from '../components/email-list/bulk-selection';
import { findFolderByType } from '../config/folder-mapping';
import {
  findShortcut,
  getEffectiveGotoRecord,
  GOTO_PREFIX,
  GOTO_TIMEOUT_MS,
  MODIFIER_KEYS,
  type ShortcutAction,
  type GotoTarget,
} from '../config/keyboard-shortcuts';
import { showActionNotice } from '../store/action-notice';
import {
  currentScope, keyScope, OPEN_SNOOZE_EVENT, removeConversations, scopeIds, starsOn,
  type RemovalAction, type SnoozeKeyDetail,
} from '../store/conversation-actions';
import { useEmailStore } from '../store/email-store';
import { openAnswerPopup } from '../store/popup-answer';
import { needsReaderPage, readerWalk, turnReaderPage, wasOpenedFromList } from '../store/reader-place';
import { pickMail, readOn } from '../store/reader-walk';
import { clearTicks, navigableThreads, setAllTicks, tickedConversations, toggleTick } from '../store/selection-store';
import { undoneNext } from '../store/undo-order';
import { repliesToAllByDefault } from '../utils/app-settings';
import { isTypingTarget } from '../utils/frame-key-forwarding';
import { composerAround, isInsideOverlay, isOpenComposer, isPopupOpen, isPressedByEnter, isWindowCovered } from '../utils/keyboard-scope';
import type { EmailThread } from '../utils/thread-utils';

interface UseKeyboardShortcutsOptions {
  setActiveSection: (section: AppSection) => void;
  focusSearch: () => void;
  enabled?: boolean;
  /**
   * Mail is on screen, or a cited email beside the Inbox Agent. When false only
   * the keys that open something work: ?, c and "g then ...", and u for undo.
   */
  mailActions?: boolean;
  allowListNavigation?: boolean;
}

/** What the undo key says when there is nothing it can take back. */
export const NOTHING_TO_UNDO = 'Nothing to undo. Deleted mail is in Trash.';

const log = createLogger('Shortcuts');

// The only actions a held key runs again and again (OS key-repeat): they scroll
// the open mail, or walk the highlight down the list. Everything else acts once
// per press. The highlight and the reader stand on the next conversation after a
// removal, so a Delete, e or ! held for half a second used to take one
// conversation after another; and a held arrow opened mail after mail, each with
// a thread load and an IMAP body fetch, which floods the connection pool.
const REPEATING_ACTIONS: ReadonlySet<ShortcutAction> = new Set<ShortcutAction>([
  'MOVE_DOWN',
  'MOVE_UP',
]);

/**
 * Work in every section: they open something and never touch a message, or take
 * back the last send or delete, whose notice says "Press u" in every section.
 */
const ACTIONS_IN_EVERY_SECTION: ReadonlySet<ShortcutAction> = new Set<ShortcutAction>([
  'SHORTCUTS_HELP',
  'COMPOSE',
  'UNDO_DELETE',
]);

function isKeyboardShortcutsEnabled(): boolean {
  try {
    const stored = localStorage.getItem('sarvinbox-settings');
    if (stored) {
      const settings = JSON.parse(stored);
      return settings.keyboardShortcuts !== false;
    }
  } catch { /* ignore */ }
  return true;
}

function getActiveEmailId(): string | null {
  const state = useEmailStore.getState();
  return state.selectedEmailId || state.highlightedEmailId;
}

function getSelectedEmail() {
  const state = useEmailStore.getState();
  const { emails, searchResults, searchQuery } = state;
  const activeId = getActiveEmailId();
  if (state.threadAccountId && activeId) {
    const owned = state.threadEmails.find(email => email.id === activeId);
    if (owned) return owned;
  }
  const pool = searchQuery ? searchResults : emails;
  const email = activeId ? pool.find(e => e.id === activeId) : null;
  return email ?? null;
}

// The message a popup Reply / Reply all / Forward answers: the NEWEST in the active
// conversation, as the toolbar and the inline shortcuts do. The active id is
// whichever row opened the thread — often its first unread — so answering it
// quoted an older message than the one on top.
function getActiveConversationLatest(detached: boolean) {
  const rows = currentScope({ detached })?.conversations[0].emails ?? [];
  const folders = conversationFoldersOf(useEmailStore.getState().folders);
  return latestConversationMember(rows, folders) ?? getSelectedEmail();
}

export function useKeyboardShortcuts({ setActiveSection, focusSearch, enabled = true, mailActions = true, allowListNavigation = true }: UseKeyboardShortcutsOptions) {
  const gotoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waitingForGotoRef = useRef(false);
  // The composer used last, until the user clicks or focuses something else. A
  // click on its empty space leaves the focus on the page, not in the composer.
  const composerInUseRef = useRef<Element | null>(null);

  const endGoto = useCallback(() => {
    waitingForGotoRef.current = false;
    if (gotoTimerRef.current) {
      clearTimeout(gotoTimerRef.current);
      gotoTimerRef.current = null;
    }
  }, []);
  // Not in the cleanup below, which also runs when the section or a callback
  // changes: ending the wait there would make the d of "g then d" a Delete, and
  // clearing its timer alone would leave the wait on until some later key.
  useEffect(() => endGoto, [endGoto]);

  useEffect(() => {
    /** Not a key for this app's shortcuts: typed text, a dialog's, a menu's or a composer's. */
    const isSomeoneElsesKey = (e: KeyboardEvent): boolean => {
      if (e.defaultPrevented || isTypingTarget(e.target) || composerAround(e.target)) return true;
      const composer = composerInUseRef.current;
      if (isOpenComposer(composer) && (e.target as Node | null)?.contains?.(composer)) return true;
      // The notice that says "Press u to undo" lies over dialogs and menus too. Not
      // over a question (ConfirmDialog): that keeps every key until it is answered.
      if (findShortcut(e)?.action === 'UNDO_DELETE' && undoneNext(useEmailStore.getState())) return false;
      return isWindowCovered() || isPopupOpen() || isInsideOverlay(e.target);
    };

    // The second key of "g then ..." is read before anyone else sees it: in
    // Calendar a plain d opens the Day view, and "g then d" must not do both.
    const completeGoto = (e: KeyboardEvent) => {
      // A g held a moment too long is still the first key.
      if (!waitingForGotoRef.current || e.repeat || MODIFIER_KEYS.has(e.key)) return;
      endGoto();
      if (!enabled || isSomeoneElsesKey(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const target: GotoTarget | undefined = getEffectiveGotoRecord()[e.key];
      log.debug(`Go-to key resolved: ${target ? 'matched' : 'no match'}`);
      // Handled either way: "g then e" must not archive because e is not a place.
      e.preventDefault();
      if (target) handleGoto(target);
    };

    const noteComposer = (e: Event) => { composerInUseRef.current = composerAround(e.target); };
    // A click between the two keys: the next one is a key of its own.
    const handlePointerDown = (e: Event) => { endGoto(); noteComposer(e); };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!enabled || !isKeyboardShortcutsEnabled()) return;
      if (isSomeoneElsesKey(e)) return;

      // Cmd/Ctrl+A ticks every row of the list on screen. In a mail's body it
      // still selects that mail's text (a frame's keys arrive on the frame).
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
        if (mailActions && allowListNavigation && (e.target as Element).tagName !== 'IFRAME' && setAllTicks()) e.preventDefault();
        return;
      }

      // Skip when meta/ctrl/alt are held (except for Shift which we handle explicitly)
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      // Handle "g" prefix for go-to sequences
      if (e.key === GOTO_PREFIX && !e.shiftKey) {
        waitingForGotoRef.current = true;
        if (gotoTimerRef.current) clearTimeout(gotoTimerRef.current);
        gotoTimerRef.current = setTimeout(() => {
          log.debug('Go-to mode timed out');
          waitingForGotoRef.current = false;
        }, GOTO_TIMEOUT_MS);
        log.debug('Go-to mode activated — press target key within 1s');
        e.preventDefault();
        return;
      }

      // Enter on a focused button or link presses it (it must not also open
      // the highlighted conversation). The letter `o` still opens it. Held, it
      // presses it once: the reader's Archive button keeps the focus while the
      // next conversation opens under it.
      if (e.key === 'Enter' && isPressedByEnter(e.target)) {
        if (mailActions && e.repeat) e.preventDefault();
        return;
      }

      const match = findShortcut(e);

      if (match) {
        if (!mailActions && !ACTIONS_IN_EVERY_SECTION.has(match.action)) return;

        // Prevent default for special keys
        if (
          match.action === 'FOCUS_SEARCH' || match.action === 'ESCAPE' || match.action === 'SHORTCUTS_HELP' ||
          match.action === 'MOVE_DOWN' || match.action === 'MOVE_UP' ||
          match.action === 'NEXT_EMAIL' || match.action === 'PREVIOUS_EMAIL' ||
          match.action === 'DELETE'
        ) {
          e.preventDefault();
        }

        if (e.repeat && !REPEATING_ACTIONS.has(match.action)) return;

        handleAction(match.action);
        return;
      }

      // Direct single-key goto (no "g" prefix needed), in Mail only: elsewhere a
      // bare letter belongs to the screen on show.
      if (!mailActions) return;
      const gotoRecord = getEffectiveGotoRecord();
      const directGoto: GotoTarget | undefined = gotoRecord[e.key];
      if (directGoto) {
        e.preventDefault();
        if (!e.repeat) handleGoto(directGoto);
      }
    };

    const getCurrentThreadIndex = (threads: readonly EmailThread[]) => {
      const state = useEmailStore.getState();
      const activeId = state.selectedEmailId || state.highlightedEmailId;
      if (!activeId) return -1;
      return threads.findIndex(t =>
        t.threadId === activeId || t.emails.some((e: any) => e.id === activeId)
      );
    };

    const selectThreadAt = (
      threads: readonly EmailThread[],
      idx: number,
      isDetail: boolean,
    ) => {
      const thread = threads[idx];
      if (!thread) return;
      const entryId = entryEmailId(thread, mailViewOf(useEmailStore.getState()));
      if (isDetail) {
        // Detail view open — open the next/previous thread
        readOn(() => useEmailStore.getState().selectEmail(entryId));
      } else {
        // List view — just highlight, don't open detail
        useEmailStore.setState({ highlightedEmailId: entryId });
        // Enter opens what is highlighted now, not the folder clicked before.
        if (isPressedByEnter(document.activeElement)) (document.activeElement as HTMLElement).blur();
      }
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-thread-id="${thread.threadId}"]`);
        el?.scrollIntoView({ block: 'nearest' });
      });
    };

    const handleNavigation = async (direction: 1 | -1) => {
      if (!allowListNavigation) return;
      const store = useEmailStore.getState();
      const isDetail = !!store.selectedEmailId;
      const threads = isDetail ? readerWalk(navigableThreads()) : navigableThreads();
      if (threads.length === 0) return;

      const currentIdx = getCurrentThreadIndex(threads);

      if (currentIdx === -1) {
        // Nothing of this list selected — pick first or last depending on
        // direction. A mail that came from no list (a notification) has nothing
        // beside it, and the reader shows no Newer and Older for it either.
        if (!isDetail || wasOpenedFromList(store)) selectThreadAt(threads, direction === 1 ? 0 : threads.length - 1, isDetail);
        return;
      }

      const nextIdx = currentIdx + direction;

      // Within the currently-loaded page — just move. The reader finishes a
      // section, page by page, before it goes on to the next one.
      if (nextIdx >= 0 && nextIdx < threads.length && !(isDetail && needsReaderPage(direction, threads))) {
        selectThreadAt(threads, nextIdx, isDetail);
        return;
      }

      // Past a page boundary. In the LIST view we STOP: the list is paginated
      // (Gmail-style, 50/page) and paging is the Paginator's ‹ › job — arrow
      // keys must never auto-load (that grew the DOM unbounded and made the
      // list unresponsive). In the DETAIL view we page through transparently so
      // Left/Right walks the entire folder 1..N, as the reader's own Newer and
      // Older buttons do.
      if (!isDetail) return;
      const thread = await turnReaderPage(direction, threads);
      if (thread) selectThreadAt([thread], 0, true);
    };

    const handleGoto = (target: GotoTarget) => {
      const store = useEmailStore.getState();
      setActiveSection('mail');

      switch (target) {
        case 'inbox': {
          const inboxFolder = store.folders.find(f => f.path === 'INBOX');
          if (inboxFolder) {
            // selectFolder clears virtual / snoozed / AI category itself.
            // Pre-clearing here would null those flags before selectFolder's
            // skip-reload check sees them, leaving the filtered email list
            // on screen.
            store.selectFolder(inboxFolder.id);
          }
          break;
        }
        case 'starred': {
          store.clearSnoozedView();
          store.clearAICategoryView();
          store.loadStarredEmails();
          break;
        }
        case 'all': {
          store.clearSnoozedView();
          store.clearAICategoryView();
          store.loadAllEmails();
          break;
        }
        case 'sent': {
          const sentFolder = findFolderByType(store.folders, 'sent');
          // See 'inbox' case — selectFolder handles all filter clearing.
          if (sentFolder) store.selectFolder(sentFolder.id);
          else showActionNotice('No Sent folder was found in this account.');
          break;
        }
        case 'drafts': {
          const draftsFolder = findFolderByType(store.folders, 'drafts');
          if (draftsFolder) store.selectFolder(draftsFolder.id);
          else showActionNotice('No Drafts folder was found in this account.');
          break;
        }
        case 'snoozed': {
          store.clearAICategoryView();
          store.loadSnoozedEmails();
          break;
        }
      }
    };

    const removeByKey = (action: RemovalAction) => {
      const scope = keyScope({ detached: !allowListNavigation });
      if (scope) removeConversations(action, scope);
    };

    const markByKey = (read: boolean) => {
      const scope = keyScope({ detached: !allowListNavigation });
      if (!scope) return;
      const store = useEmailStore.getState();
      store.bulkMarkRead(scopeIds(read ? 'read' : 'unread', scope), read);
      if (scope.kind === 'ticked') clearTicks();
      else if (!read && store.selectedEmailId) store.clearSelectedEmail();
    };

    const markTicksImportant = (important: boolean): boolean => {
      const scope = keyScope({ detached: !allowListNavigation });
      if (scope?.kind !== 'ticked') return false;
      for (const id of scopeIds(important ? 'important' : 'unimportant', scope)) void useEmailStore.getState().markImportant(id, important);
      clearTicks();
      return true;
    };

    const handleAction = (action: ShortcutAction) => {
      const store = useEmailStore.getState();
      // The embedded reader can be resolving a citation while the background
      // inbox still has a highlighted row. Shortcuts must wait for its owned
      // thread rather than acting on that unrelated mailbox selection.
      if (!allowListNavigation && !ACTIONS_IN_EVERY_SECTION.has(action) && (!store.selectedEmailId || !store.threadAccountId
        || !store.threadEmails.some(email => email.id === store.selectedEmailId))) return;

      switch (action) {
        case 'MOVE_DOWN':
        case 'MOVE_UP':
          if (store.selectedEmailId) {
            // Detail view open — scroll the email content
            const detailPane = document.querySelector('[data-email-detail-scroll]');
            if (detailPane) {
              detailPane.scrollBy({ top: action === 'MOVE_DOWN' ? 200 : -200, behavior: 'smooth' });
            }
          } else {
            // List view — navigate between threads
            handleNavigation(action === 'MOVE_DOWN' ? 1 : -1);
          }
          break;

        case 'NEXT_EMAIL':
        case 'PREVIOUS_EMAIL':
          if (store.selectedEmailId) {
            // Detail view — navigate to next/previous thread
            handleNavigation(action === 'NEXT_EMAIL' ? 1 : -1);
          }
          break;

        case 'OPEN_THREAD': {
          if (!allowListNavigation) break;
          if (store.selectedEmailId) {
            // Already viewing detail — no-op
          } else {
            // Open the highlighted row, or the first one, as a click on it does.
            const threads = navigableThreads();
            const row = threads[getCurrentThreadIndex(threads)] ?? threads[0];
            const entryId = row ? entryEmailId(row, mailViewOf(store)) : getActiveEmailId();
            if (entryId) pickMail(() => store.selectEmail(entryId));
          }
          break;
        }

        case 'GO_BACK':
          store.selectEmail(null as any);
          break;

        case 'ESCAPE':
          // Untick > close the open mail > clear the search it was found by > go
          // to inbox. A composer closes itself (it asks about unsaved text
          // first), so an open one is never closed here.
          if (allowListNavigation && tickedConversations().length > 0) {
            clearTicks();
          } else if (!allowListNavigation && store.selectedEmailId) {
            store.clearSelectedEmail();
          } else if (store.selectedEmailId) {
            store.selectEmail(null as any);
          } else if (store.searchQuery) {
            store.clearSearch?.();
          } else {
            // Nothing open — go to Inbox
            handleGoto('inbox');
          }
          break;

        case 'ARCHIVE':
          removeByKey('archive');
          break;

        case 'DELETE':
          removeByKey('delete');
          break;

        case 'SPAM':
          removeByKey('spam');
          break;

        case 'STAR_TOGGLE': {
          // Same rule as the list row's star: direction from the whole thread,
          // star the latest message, unstar every copy.
          const scope = keyScope({ detached: !allowListNavigation });
          if (!scope) break;
          const starring = starsOn(scope);
          store.bulkMarkStarred(scopeIds(starring ? 'star' : 'unstar', scope), starring);
          if (scope.kind === 'ticked') clearTicks();
          break;
        }

        case 'MARK_READ':
          markByKey(true);
          break;

        case 'MARK_UNREAD':
          markByKey(false);
          break;

        case 'REPLY':
        case 'REPLY_ALL':
        case 'REPLY_DEFAULT': {
          const activeId = getActiveEmailId();
          if (activeId) {
            if (!store.selectedEmailId) store.selectEmail(activeId);
            // Read at each press: a new choice in Settings counts at once.
            const toAll = action === 'REPLY_ALL' || (action === 'REPLY_DEFAULT' && repliesToAllByDefault());
            // Your default names no recipients, so a saved answer on screen keeps its own.
            const detail = { mode: toAll ? 'replyAll' : 'reply', goesOnWriting: action === 'REPLY_DEFAULT' };
            setTimeout(() => document.dispatchEvent(new CustomEvent('sarvinbox:inline-reply', { detail })), 50);
          }
          break;
        }

        case 'REPLY_ALL_POPUP':
        case 'REPLY_DEFAULT_POPUP': {
          const toAll = action === 'REPLY_ALL_POPUP' || repliesToAllByDefault();
          const email = getActiveConversationLatest(!allowListNavigation);
          if (email) void openAnswerPopup(toAll ? 'replyAll' : 'reply', email);
          break;
        }

        case 'FORWARD_INLINE': {
          const activeId = getActiveEmailId();
          if (activeId) {
            if (!store.selectedEmailId) store.selectEmail(activeId);
            setTimeout(() => {
              document.dispatchEvent(
                new CustomEvent('sarvinbox:inline-forward')
              );
            }, 50);
          }
          break;
        }

        case 'FORWARD_POPUP': {
          const email = getActiveConversationLatest(!allowListNavigation);
          if (email) void openAnswerPopup('forward', email);
          break;
        }

        case 'COMPOSE':
          store.openCompose('new');
          break;

        case 'SNOOZE': {
          const scope = keyScope({ detached: !allowListNavigation });
          if (!scope) break;
          const detail: SnoozeKeyDetail = { kind: scope.kind, threadId: scope.conversations[0].threadId };
          document.dispatchEvent(new CustomEvent(OPEN_SNOOZE_EVENT, { detail }));
          break;
        }

        case 'MARK_IMPORTANT': {
          if (markTicksImportant(true)) break;
          const email = getSelectedEmail();
          if (email) {
            const isImportant = (email.tags || '').includes('|important|');
            if (!isImportant) store.markImportant(email.id, true);
          }
          break;
        }

        case 'MARK_NOT_IMPORTANT': {
          if (markTicksImportant(false)) break;
          const email = getSelectedEmail();
          if (email) {
            const isImportant = (email.tags || '').includes('|important|');
            if (isImportant) store.markImportant(email.id, false);
          }
          break;
        }

        case 'SHORTCUTS_HELP':
          document.dispatchEvent(new CustomEvent('sarvinbox:shortcuts-help'));
          break;

        case 'FOCUS_SEARCH':
          focusSearch();
          break;

        case 'SELECT_TOGGLE': {
          const threads = navigableThreads();
          const current = threads[getCurrentThreadIndex(threads)];
          if (current) toggleTick(current.threadId);
          break;
        }

        case 'UNDO_DELETE': {
          const next = undoneNext(store);
          if (next === 'send') store.undoSend();
          else if (next === 'delete') store.undoDelete(); // the latest one
          // A key that does nothing without a word looks broken, and only the
          // delete of one mail, for a few seconds, can be taken back this way.
          else if (mailActions) showActionNotice(NOTHING_TO_UNDO);
          break;
        }
      }
    };

    document.addEventListener('keydown', completeGoto, true);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('focusin', noteComposer, true);
    return () => {
      document.removeEventListener('keydown', completeGoto, true);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('focusin', noteComposer, true);
    };
  }, [setActiveSection, focusSearch, enabled, mailActions, allowListNavigation, endGoto]);
}
