import { hasGlobalDomParser } from '@sarv-in/email-chat-view/transform';
import type { EmailRecord, SendFollowUpRequest, SendPgpRequest } from '@sarvinbox/core';
import {
  compareConversationOrder,
  conversationFoldersOf,
  conversationMembers,
  conversationSenders,
  latestConversationMember,
} from '@sarvinbox/core/conversation-membership';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { messageIdForLog } from '@sarvinbox/core/log-text';
import { createLogger } from '@sarvinbox/core/logger';
import prettyBytes from 'pretty-bytes';
import { useState, useCallback, useEffect, useLayoutEffect, useRef, useMemo } from 'react';

import { focusTextIn } from '../../../hooks/useComposerKeys';
import { savedDraftIdOf } from '../../../hooks/useDraftAutosave';
import { useMarkReadOnOpen } from '../../../hooks/useMarkReadOnOpen';
import { useMountedTimeout, type MountedTimeout } from '../../../hooks/useMountedTimeout';
import { isAutoChatViewEnabled, isConversationModeEnabled } from '../../../services/ai-features';
import {
  buildPolishThreadContext,
  detectSignature,
  getCurrentUserEmail,
  getDefaultProvider,
  type SignatureDetectionResult,
} from '../../../services/ai-service';
import { populateCacheFromBody } from '../../../services/image-cache';
import { showActionNotice } from '../../../store/action-notice';
import {
  fileConversations, openScope, removeConversations, scopeIds,
  type ActionScope, type RemovalAction,
} from '../../../store/conversation-actions';
import { useEmailStore } from '../../../store/email-store';
import { asOwnedNow } from '../../../store/leaving-mail';
import { listedFolderOf } from '../../../store/listed-folder';
import { openAnswerPopup } from '../../../store/popup-answer';
import { loadMailAfterOpen, needsReaderPage, readerPlace, readerWalk, rowBeside, turnReaderPage } from '../../../store/reader-place';
import { readOn, wasPicked } from '../../../store/reader-walk';
import type { LocalCalendarAvailability } from '../../../types/local-calendar';
import { needsAttachmentMetadata } from '../../../utils/attachment-metadata';
import { collapseDuplicateMessages } from '../../../utils/duplicate-messages';
import { withoutEncryptedSource } from '../../../utils/encrypted-message';
import { filterDraftFromSender, openFilterEditor } from '../../../utils/filter-draft-bridge';
import { isOptimisticSentId } from '../../../utils/optimistic-sent';
import { messageAccountOf, namedAccountOf, paneAccountOf } from '../../../utils/pane-account';
import type { PgpChoice } from '../../../utils/pgp-compose';
import { popupHoldsDraft } from '../../../utils/popup-draft';
import { replyRecipients } from '../../../utils/reply-recipients';
import { showsConversationOf } from '../../../utils/restored-conversation';
import { saveMessage } from '../../../utils/save-message';
import { savedDraftContent, savedDraftRecipients } from '../../../utils/saved-draft-content';
import { isDraftEmail, type EmailThread } from '../../../utils/thread-utils';
import { openTranslation } from '../../../utils/translate';
import { tryAgainText } from '../../connection-status';
import { detachedMailView, entryEmailId, isOpenInTrash, mailViewOf, type MessageAction } from '../../email-list/bulk-selection';
import { composeAiTurns, hasLargeBody } from '../ai-view-compose';
import { polishEntriesFromText, polishEntriesOf, threadTurns } from '../chat-message-adapter';
import { chatViewRulesFor } from '../chat-view-rules';
import { composerDraftFor, type ComposerSeed } from '../composer-target';
import { printDocumentFor } from '../print-document';
import { readerCurrentUserEmail, readerIsInSpam, type EmailReaderOptions } from '../reader-options';
import type { EmailDetailContext } from '../types';
import {
  getInitials,
  getAvatarColor,
  parseAttachments,
  pendingSendThreadKeys,
  popupWritesIn,
  shouldSuppressDraftAutoOpen,
  threadKeysOf,
} from '../utils';

import { useFirstEmailFacts } from './useFirstEmailFacts';
import { useFirstEmailSplit } from './useFirstEmailSplit';

const log = createLogger('EmailDetail');

/** The AI view can work at all: conversation mode on and a provider configured. */
function aiAvailableNow(): boolean {
  return isConversationModeEnabled() && !!getDefaultProvider();
}

/**
 * Chat view opens by itself when the reader chose it AND the AI view can work
 * (conversation mode on, a provider configured) — the coupling to a provider
 * stays as it was. Read per email (a fresh email starts from the setting).
 */
function autoChatViewOn(): boolean {
  return isAutoChatViewEnabled() && aiAvailableNow();
}

/**
 * Subject to use when opening a draft into the reply composer. Keeps the draft's
 * own subject when it has one; otherwise derives the conversation's `Re:` subject
 * from the parent message (so blank-subject drafts stop showing "(no subject)"
 * in the list and don't send with an empty subject).
 */
function replySubjectFor(draftSubject?: string | null, parentSubject?: string | null): string {
  const own = (draftSubject || '').trim();
  if (own) return own;
  const parent = (parentSubject || '').trim();
  if (!parent) return '';
  return parent.toLowerCase().startsWith('re:') ? parent : `Re: ${parent}`;
}

/**
 * Bring a thread member's card into view (ThreadList renders it as `thread-<id>`).
 * One higher than the reading pane from its top: centred, its text filled the
 * pane, and who wrote it and when stood above.
 */
function scrollThreadCardIntoView(emailId: string): void {
  const card = document.getElementById(`thread-${emailId}`);
  const pane = card?.closest('[data-email-detail-scroll]');
  card?.scrollIntoView({ behavior: 'smooth', block: pane && card.offsetHeight > pane.clientHeight ? 'start' : 'center' });
}

const focusFirstField = (composer: Element): boolean => {
  const field = composer.querySelector<HTMLElement>('input[type="text"]');
  field?.focus();
  return !!field;
};
const INLINE_REPLY = { composerId: 'inline-reply-compose', focus: focusTextIn };
const INLINE_FORWARD = { composerId: 'inline-forward-compose', focus: focusFirstField };

/**
 * Scroll an inline composer into view and put the cursor where its writing
 * starts. The composer mounts a beat after whatever opened it, so look after
 * 100 ms, then up to five more times 150 ms apart.
 */
function focusComposerWhenMounted(
  later: MountedTimeout,
  { composerId, focus }: { composerId: string; focus: (composer: Element) => boolean },
): void {
  const tryFocus = (attempt: number) => {
    const composer = document.getElementById(composerId);
    if (composer) {
      composer.scrollIntoView({ behavior: 'smooth', block: 'end' });
      if (focus(composer)) return;
    }
    if (attempt < 5) later(() => tryFocus(attempt + 1), 150);
  };
  later(() => tryFocus(0), 100);
}

export function useEmailDetail(options: EmailReaderOptions = {}): EmailDetailContext | null {
  // The user's own setting, and a pane that must never mark (the assistant's).
  const markReadOnOpen = useMarkReadOnOpen();
  const autoMarkRead = markReadOnOpen && options.autoMarkRead !== false;
  const autoMarkReadRef = useRef(autoMarkRead);
  useLayoutEffect(() => { autoMarkReadRef.current = autoMarkRead; }, [autoMarkRead]);
  const {
    emails,
    folders,
    selectedEmailId,
    selectEmail,
    threadEmails: storedThreadEmails,
    loadingThread,
    markAsRead,
    deleteEmail,
    archiveEmail,
    restoreFromTrash,
    moveToSpam,
    clearSelectedEmail,
    manuallyMarkedUnreadId,
    editDraftInComposer,
    searchResults,
    searchQuery,
    viewingAICategory,
    aiBoxActiveTab,
    setEmails,
    fetchEmailBody,
    loadingBodies,
    failedBodies,
    snoozeEmails,
    unsnoozeEmails,
    markAsStarred,
    setEmailLabel,
    restoreDraft,
    clearRestoreDraft,
    threadAccountId,
    accounts,
    activeAccountId,
    viewAccountId,
  } = useEmailStore();
  const listedFolder = useEmailStore(listedFolderOf);
  // As they may be shown: see `withoutEncryptedSource`. Every body below is read from these rows.
  const rawThreadEmails = useMemo(() => storedThreadEmails.map(withoutEncryptedSource), [storedThreadEmails]);

  // Where this account's drafts and sent copies live (provider paths such as
  // `INBOX.Drafts` / `INBOX.Sent` included), by the folder classifier — the
  // one value every draft question below is asked with. Recomputed only when
  // the folder list changes. Known gap: in the unified view this is the ACTIVE
  // account's folder list; the standard names are recognised for every account.
  const conversationFolders = useMemo(() => conversationFoldersOf(folders), [folders]);

  // The conversation: the thread's MEMBERS, by the one predicate main counts,
  // drafts and schedules by (`conversationMembers`). Gmail-style, a draft is
  // never a static message — it is the editable compose box at the bottom —
  // and a draft in ANY state is excluded: our local mirror rows (`|draft|`),
  // drafts that came back from an IMAP re-sync tagged only with their Drafts
  // folder path, and a DELETED draft (in Trash it is no longer editable, and a
  // live-draft filter let it fall through as an ordinary message — reported
  // from the field). Trash/Spam copies are excluded unless the whole thread is
  // junk. Sorted oldest first, in the one total order main uses.
  const allThreadEmails = useMemo(
    () => conversationMembers(rawThreadEmails, conversationFolders),
    [rawThreadEmails, conversationFolders]
  );

  // Fold copies of the SAME message (same Message-ID, e.g. one mail delivered to
  // two of the reader's accounts in a unified thread) behind one row. Messages
  // with different Message-IDs are never folded, however identical they look —
  // four identical OTP mails are four mails and all four must render. Render-
  // only: `allThreadEmails` below still carries every copy so marking the thread
  // read reaches the hidden ones too.
  const duplicateGroups = useMemo(
    () => collapseDuplicateMessages(allThreadEmails, selectedEmailId),
    [allThreadEmails, selectedEmailId]
  );
  const threadEmails = useMemo(() => duplicateGroups.map(g => g.email), [duplicateGroups]);
  const duplicatesByEmailId = useMemo(
    () => new Map(duplicateGroups.filter(g => g.duplicates.length > 0).map(g => [g.email.id, g.duplicates])),
    [duplicateGroups]
  );
  // The conversation's REAL size — every copy, not just the visible rows. The
  // list row counts rows in the DB (THREAD_MESSAGE_COUNT_SQL) and cannot fold
  // duplicates (list rows carry a snippet, never `rawBody`), so a header built
  // from the collapsed `threadEmails` read as mail gone missing: the list
  // promised (3), the opened thread said (2). The fold is render-only, so the
  // count stays whole and the `N copies` badge explains the shorter card list.
  const threadMessageTotal = allThreadEmails.length;

  const [showFullHeaders, setShowFullHeaders] = useState(false);
  const [expandedThreads, setExpandedThreads] = useState<Set<string>>(new Set());
  const [showFullContent, setShowFullContent] = useState<Set<string>>(new Set());
  const [mainEmailExpanded, setMainEmailExpanded] = useState(false);
  const [showInlineReply, setShowInlineReply] = useState(false);
  const [inlineReplyMode, setInlineReplyMode] = useState<'reply' | 'replyAll'>('reply');
  // The box is on screen for its saved draft, not because the user asked for it.
  const [inlineReplyOpenedItself, setInlineReplyOpenedItself] = useState(false);
  const [replyingToEmail, setReplyingToEmail] = useState<any | null>(null);
  // The reply composer's seed — a draft reopened by Undo send, or the saved/AI
  // draft auto-opened for the thread — recorded with the message it was
  // written for. Composers get it only on that message (see inlineReplyDraft
  // below); moving the composer elsewhere does NOT drop it, so coming back to
  // that message brings the draft (and its stored Message-ID) back with it.
  const [inlineReplySeed, setInlineReplySeed] = useState<ComposerSeed<{ to: string; cc: string; bcc?: string; from?: string; subject?: string; htmlContent: string; attachments: any[]; draftMessageId?: string; composeId?: string; unsaved?: boolean; isAIDraft?: boolean; aiReasoning?: string; agentDecisionId?: string; pgpEncrypted?: boolean; calendarAvailability?: LocalCalendarAvailability; pgpUnlock?: SendPgpRequest; pgpChoice?: PgpChoice; followUp?: SendFollowUpRequest }> | undefined>(undefined);
  const inlineReplyHandlerRef = useRef<(mode: 'reply' | 'replyAll', goesOnWriting?: boolean) => void>(() => { });
  const consumedReplyRequestRef = useRef<number | null>(null);
  const [showInlineForward, setShowInlineForward] = useState(false);
  const [forwardingEmail, setForwardingEmail] = useState<any | null>(null);
  // The forward's seed (what Undo send restored), on the same terms as the reply's.
  const [inlineForwardSeed, setInlineForwardSeed] = useState<ComposerSeed<{ to: string; cc: string; htmlContent: string; attachments: any[]; draftMessageId?: string; composeId?: string; unsaved?: boolean; pgpEncrypted?: boolean; calendarAvailability?: LocalCalendarAvailability; pgpUnlock?: SendPgpRequest; pgpChoice?: PgpChoice; followUp?: SendFollowUpRequest }> | undefined>(undefined);
  const inlineForwardHandlerRef = useRef<() => void>(() => { });
  // What each open composer is handed: its seed, only when the seed was written
  // for the message that composer is open on — never another message's.
  const inlineReplyDraft = composerDraftFor(inlineReplySeed, replyingToEmail);
  const inlineForwardDraft = composerDraftFor(inlineForwardSeed, forwardingEmail);
  type ReplySeedDraft = NonNullable<typeof inlineReplySeed>['draft'];
  type ForwardSeedDraft = NonNullable<typeof inlineForwardSeed>['draft'];
  const seedInlineReply = (email: { id: string }, draft: ReplySeedDraft) =>
    setInlineReplySeed({ forEmailId: email.id, draft });
  const seedInlineForward = (email: { id: string }, draft: ForwardSeedDraft) =>
    setInlineForwardSeed({ forEmailId: email.id, draft });
  const [chatViewEnabled, setChatViewEnabled] = useState(autoChatViewOn);
  // True once the reader EXPLICITLY toggled chat on for the current email. A
  // single email quoting ONE earlier message is offered the chat view but
  // stays a card until this is set (see chatViewRulesFor). Reset per email.
  const [chatManuallyEnabled, setChatManuallyEnabled] = useState(false);
  // Default to Standard (deterministic, no LLM) when a thread opens in chat
  // view; the user can switch to AI View on demand.
  const [showAIView, setShowAIView] = useState(false);
  const scheduledAutoReadRef = useRef<Set<string>>(new Set());
  // The read marks of THIS opening: each message's one, and whether it was stored.
  // A new map for each opened email, so an answer that comes late can tell that
  // its opening is over.
  const readMarksRef = useRef(new Map<string, Promise<boolean>>());
  const bodyRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bodyRetryCountRef = useRef(0);

  const [showSignatures, setShowSignatures] = useState<Set<string>>(new Set());
  const [showOriginalEmail, setShowOriginalEmail] = useState<any | null>(null);
  const [signatureDetectionEmail, setSignatureDetectionEmail] = useState<any | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [signatureDetectionResult, setSignatureDetectionResult] = useState<SignatureDetectionResult | null>(null);
  const [signatureDetecting, setSignatureDetecting] = useState(false);

  // Resolve the selection BEFORE filtering drafts out of conversation members.
  // A Drafts-list refresh can omit the selected row while its raw thread still
  // holds it; drafts belong in the editor, but remain a valid selection anchor.
  const selectedListRow = options.threadOnly ? undefined : emails.find((e) => e.id === selectedEmailId)
    || (searchQuery ? searchResults.find((e) => e.id === selectedEmailId) : undefined);
  const selectedRow = selectedListRow
    ? withoutEncryptedSource(selectedListRow)
    : rawThreadEmails.find((e) => e.id === selectedEmailId);

  // Autosave durably writes a replacement draft, then removes the old row.
  // Keep the open editor's selection anchor for its lifetime: changing the
  // selection to the new row would run the navigation reset below, unmounting
  // the editor and dropping edits typed while that save was in flight. This
  // snapshot never goes back into a list or DB; autosave owns the new Message-ID.
  const editorOpen = (showInlineReply && !!replyingToEmail) || (showInlineForward && !!forwardingEmail);
  const selectionAccountId = viewAccountId ?? activeAccountId ?? null;
  const editingDraftRef = useRef<{ email: EmailRecord; accountId: string | null } | null>(null);
  const retainedDraft = editingDraftRef.current;
  const selectedEmail = selectedRow || (editorOpen
    && retainedDraft?.email.id === selectedEmailId
    && retainedDraft.accountId === selectionAccountId ? retainedDraft.email : undefined);
  useLayoutEffect(() => {
    editingDraftRef.current = editorOpen && selectedEmail && isDraftEmail(selectedEmail, conversationFolders)
      ? { email: selectedEmail, accountId: selectionAccountId }
      : null;
  }, [editorOpen, selectedEmail, selectionAccountId, conversationFolders]);

  // When the selected email is itself a draft (opened from the Drafts folder or
  // the All view), it must NOT be rendered as a message — it becomes the compose
  // box. Anchor the view on the real conversation instead so the full thread is
  // visible above the draft box (Gmail behavior). Only when there is no real
  // conversation (a standalone draft) do we fall back to the draft itself.
  const selectedIsDraft = selectedEmail ? isDraftEmail(selectedEmail, conversationFolders) : false;

  // For thread display, show the FIRST member as main card — first in the one
  // conversation order (an undated row never poses as the thread's first email,
  // and equal timestamps tie-break by id), so the card, the chat view and
  // main's "first email" are the same email.
  const displayEmail = (() => {
    if (!selectedEmail) return selectedEmail;
    if (selectedIsDraft) {
      if (threadEmails.length === 0) return selectedEmail; // standalone draft
      return [...threadEmails].sort(compareConversationOrder)[0];
    }
    if (threadEmails.length <= 1) return selectedEmail;
    return [...threadEmails].sort(compareConversationOrder)[0];
  })();

  // Latest email in the thread — the default reply target. The NEWEST member
  // in the same one order as the card (`latestConversationMember`): the last
  // one with a readable date, so a same-second pair never makes the reply
  // target the card itself, and an undated row (sorted last) never poses as
  // the newest message.
  const latestThreadEmail = (() => {
    if (!selectedEmail) return selectedEmail;
    if (selectedIsDraft) {
      if (threadEmails.length === 0) return selectedEmail; // standalone draft
      return latestConversationMember(threadEmails, conversationFolders) ?? selectedEmail;
    }
    if (threadEmails.length <= 1) return selectedEmail;
    return latestConversationMember(threadEmails, conversationFolders) ?? selectedEmail;
  })();

  // A draft with no surrounding conversation (opened from the Drafts folder or
  // the All view, or a reply-draft that became its own thread): it IS the
  // compose box, so the read-only message card must not be rendered for it.
  const isStandaloneDraft = selectedIsDraft && threadEmails.length === 0;

  const isRead = (selectedEmail?.tags || '').includes('|read|') || !selectedEmail;

  // Stable primitives for the auto-read effect deps. Depending on the whole
  // `selectedEmail`/`threadEmails` objects re-ran the effect (and reset its 3s
  // timer) on EVERY store update — body streaming in, background sync, section
  // rebuild — so a heavy email (e.g. a calendar invite whose body loads async)
  // never stayed still for 3s and never got marked read. These keys change only
  // when the actual read/expanded state changes.
  // The card is `displayEmail`, which is not the selected row when the selected
  // message is a later member: marking the selected one left the open card unread.
  const cardId = displayEmail?.id;
  const cardUnread = !!displayEmail && !(displayEmail.tags || '').includes('|read|');
  const expandedUnreadKey = threadEmails
    .filter(e => e.id !== cardId && expandedThreads.has(e.id) && !(e.tags || '').includes('|read|'))
    .map(e => e.id)
    .sort()
    .join(',');

  useEffect(() => { readMarksRef.current = new Map(); }, [selectedEmailId]);

  // A message that is open and read has been dealt with: when it turns unread now,
  // that was done on purpose, here or on another device, and it stays unread.
  useEffect(() => {
    if (!autoMarkRead || loadingThread || !threadEmails.some((e) => e.id === selectedEmailId)) return;
    for (const { id, tags } of threadEmails) {
      const shown = id === cardId ? mainEmailExpanded : expandedThreads.has(id);
      if (shown && (tags || '').includes('|read|') && !readMarksRef.current.has(id)) {
        readMarksRef.current.set(id, Promise.resolve(true));
      }
    }
  }, [autoMarkRead, selectedEmailId, loadingThread, threadEmails, cardId, mainEmailExpanded, expandedThreads]);

  // Mark a mail of the open conversation read, once for each opening. Two effects
  // ask, and a list that was read just before the mark was stored brings the mail
  // back as unread and makes them ask again: the one mark, running or stored,
  // answers for all of them. One that failed has turned the row back to unread,
  // where the user sees it; the next opening asks again.
  const markReadOnce = useCallback(async (emailId: string) => {
    const marks = readMarksRef.current;
    const earlier = marks.get(emailId);
    if (!earlier) {
      const asked = markAsRead(emailId, true);
      marks.set(emailId, asked.then((answer) => answer?.stored ?? true, () => false));
      await asked;
      return;
    }
    const mayAct = () => readMarksRef.current === marks && autoMarkReadRef.current
      && useEmailStore.getState().manuallyMarkedUnreadId !== emailId;
    // Not waited for: the other messages must not wait for this one's answer.
    void earlier.then(async (stored) => {
      if (!stored || !mayAct()) return;
      const { _accountIdFor, applyPersistedTags } = useEmailStore.getState();
      const row = await window.electronAPI.emails.get(emailId, _accountIdFor(emailId));
      const tags = row.success ? row.data?.tags : undefined;
      // Unread in the database as well: another device took the mark away again.
      if (mayAct() && typeof tags === 'string' && tags.includes('|read|')) applyPersistedTags(emailId, tags);
    }).catch((error) => log.warn('looking up a read mark failed', errorDiagnostic(error)));
  }, [markAsRead]);

  // Auto-mark the open card + any expanded unread emails as read immediately on
  // open (previously a 3s dwell timer). Fast arrow-scrolling marks each opened
  // mail read "on the go"; the already-read re-check below avoids a redundant
  // second markAsRead after the whole-thread-on-open pass.
  useEffect(() => {
    if (!autoMarkRead) return;
    // Guard against stale data mid-navigation. selectEmail() now clears
    // threadEmails synchronously for cross-thread selections it can
    // resolve (emails-slice), which also kills the stale-thread content
    // flash in displayEmail — but a selection it CAN'T resolve (email
    // not in emails/searchResults) still leaves the previous thread's
    // rows here until loadThread lands, and expandedThreads is hook
    // state that resets asynchronously either way. Scheduling against
    // those rows would auto-read emails the user just navigated away
    // from.
    if (
      selectedEmailId &&
      threadEmails.length > 0 &&
      !threadEmails.some(e => e.id === selectedEmailId)
    ) {
      return;
    }

    const unreadExpandedEmails: string[] = [];

    if (cardId && cardUnread && mainEmailExpanded && manuallyMarkedUnreadId !== cardId) unreadExpandedEmails.push(cardId);

    threadEmails.forEach((email) => {
      if (email.id !== cardId && expandedThreads.has(email.id) && !(email.tags || '').includes('|read|')) {
        if (manuallyMarkedUnreadId !== email.id) {
          unreadExpandedEmails.push(email.id);
        }
      }
    });

    const newUnreadEmails = unreadExpandedEmails.filter(id => !scheduledAutoReadRef.current.has(id));

    if (newUnreadEmails.length === 0) return;

    log.trace(`auto-read scheduled: ${newUnreadEmails.join(',')}`);
    newUnreadEmails.forEach(id => scheduledAutoReadRef.current.add(id));

    const timerEmailIds = [...newUnreadEmails];
    const timer = setTimeout(async () => {
      try {
        const currentState = useEmailStore.getState();
        for (const emailId of timerEmailIds) {
          if (!autoMarkReadRef.current) break;
          // Skip if it's already read — the 1.5s "mark whole thread read on
          // open" timer marks the opened email first (optimistic local update),
          // so without this the 3s timer fires a second, redundant markAsRead
          // (and IMAP round-trip) for the same email.
          const email = (currentState.emails || []).find(e => e.id === emailId)
            || (currentState.searchResults || []).find(e => e.id === emailId);
          const alreadyRead = !!email && (email.tags || '').includes('|read|');
          if (!alreadyRead && currentState.manuallyMarkedUnreadId !== emailId) {
            log.trace(`auto-marking read: ${emailId}`);
            await markReadOnce(emailId);
          }
          scheduledAutoReadRef.current.delete(emailId);
        }
        log.trace(`auto-read done: ${timerEmailIds.join(',')}`);
      } catch (error) {
        log.error(`auto-mark read failed: ${(error as Error)?.message ?? error}`);
        timerEmailIds.forEach(id => scheduledAutoReadRef.current.delete(id));
      }
    }, 0);

    return () => {
      // Cancel the pending timer on dep change/navigation — otherwise it
      // fires ~3s later against the NEW selection state (selectEmail
      // resets manuallyMarkedUnreadId, so an email the user just marked
      // unread in the previous thread would get auto-marked read).
      // Un-schedule the ids so a re-run can re-arm for emails that are
      // still visible.
      clearTimeout(timer);
      timerEmailIds.forEach(id => scheduledAutoReadRef.current.delete(id));
    };
    // Deliberately depends on STABLE primitives (not the selectedEmail/
    // threadEmails objects) so async body streaming / background syncs don't
    // perpetually reset the 3s timer. eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoMarkRead, selectedEmailId, cardId, cardUnread, mainEmailExpanded, expandedUnreadKey, markReadOnce, manuallyMarkedUnreadId]);

  // Clear scheduled set and retry counter when changing emails
  useEffect(() => {
    bodyRetryCountRef.current = 0;
    return () => {
      scheduledAutoReadRef.current.clear();
    };
  }, [selectedEmailId]);

  // Auto-fetch body when viewing an email without body.
  // PRIORITY: fetch the opened email FIRST; only fetch its thread siblings
  // once the opened email's body has arrived (or permanently failed). The
  // effect re-runs when displayEmail.rawBody lands, so gating the sibling
  // loop on that ordering means the message the user is looking at downloads
  // before the rest of the thread — no wasted round-trips racing it.
  useEffect(() => {
    // A legacy local Sent mirror can have its body but still owe the attachment
    // metadata from its own source, including forwards incorrectly marked empty.
    const needsFetch = (e: typeof displayEmail) =>
      !!e && (!e.rawBody || needsAttachmentMetadata(e));

    if (displayEmail && needsFetch(displayEmail) && !loadingBodies.has(displayEmail.id) && !failedBodies.has(displayEmail.id)) {
      log.trace(`fetching body for the opened email (priority): ${displayEmail.id}`);
      fetchEmailBody(displayEmail.id);
    }

    // Opened email is "resolved" once it has a body or gave up — only then
    // do we start the (lower-priority) thread-sibling downloads.
    const openedResolved = !displayEmail || !!displayEmail.rawBody || failedBodies.has(displayEmail.id);
    if (!openedResolved) return;

    for (const email of threadEmails) {
      if (email.id === displayEmail?.id) continue; // already handled above
      // In chat view, all emails are visible — fetch all bodies.
      // In accordion view, only fetch expanded emails.
      const wantBody = chatViewEnabled ? true : expandedThreads.has(email.id);
      if (wantBody && needsFetch(email) && !loadingBodies.has(email.id) && !failedBodies.has(email.id)) {
        log.trace(`fetching body for a thread sibling: ${email.id}`);
        fetchEmailBody(email.id);
      }
    }
  }, [displayEmail, threadEmails, expandedThreads, loadingBodies, failedBodies, fetchEmailBody, chatViewEnabled]);

  // Populate the inline-image cache from thread email rawBodies as they
  // land. The cache is in-memory (lost on app restart), but each email's
  // rawBody in DB is durable, so re-populating from rawBody here makes
  // `sarv-image:HASH` refs in a cached first-email split resolve correctly
  // even after restart. Hashes are deterministic (FNV-1a of the data URL).
  // Per message: a body already walked is skipped, so a body landing costs a
  // walk of that one body, not of the whole thread again.
  useEffect(() => {
    if (!chatViewEnabled) return;
    for (const email of threadEmails) {
      populateCacheFromBody(email.id, email.rawBody);
    }
  }, [threadEmails, chatViewEnabled]);

  // The reader's own "Try again", the same in every view. `fetchEmailBody` skips
  // an id already known to have failed, so that is forgotten first.
  const retryBody = useCallback((emailId: string) => {
    useEmailStore.setState((state) => {
      const failed = new Set(state.failedBodies);
      failed.delete(emailId);
      return { failedBodies: failed };
    });
    useEmailStore.getState().fetchEmailBody(emailId);
  }, []);

  // Retry failed body fetches after a delay (transient errors like timeout/disconnection)
  // Max 3 retries to avoid infinite loops
  useEffect(() => {
    if (failedBodies.size === 0 || bodyRetryCountRef.current >= 3) return;

    // Check if any failed emails still have no body in the thread
    const failedInThread = threadEmails.filter(
      e => !e.rawBody && failedBodies.has(e.id)
    );
    if (failedInThread.length === 0) return;

    // Retry after 5 seconds
    if (bodyRetryTimerRef.current) clearTimeout(bodyRetryTimerRef.current);
    bodyRetryTimerRef.current = setTimeout(() => {
      bodyRetryCountRef.current++;
      log.info(`retrying ${failedInThread.length} failed body fetch(es) (attempt ${bodyRetryCountRef.current}/3)`);
      // Clear failed IDs to allow retry
      const store = useEmailStore.getState();
      const newFailed = new Set(store.failedBodies);
      for (const email of failedInThread) {
        newFailed.delete(email.id);
      }
      useEmailStore.setState({ failedBodies: newFailed });
    }, 5000);

    return () => {
      if (bodyRetryTimerRef.current) clearTimeout(bodyRetryTimerRef.current);
    };
  }, [failedBodies, threadEmails]);

  // Opening a message by hand is an opening of its own: unread by then, it is read now.
  const openedByHand = (email: EmailRecord | null | undefined) => {
    if (email && !(email.tags || '').includes('|read|')) readMarksRef.current.delete(email.id);
  };

  const toggleThread = (threadId: string) => {
    const newExpanded = new Set(expandedThreads);
    if (newExpanded.has(threadId)) {
      newExpanded.delete(threadId);
    } else {
      newExpanded.add(threadId);
      openedByHand(threadEmails.find((e) => e.id === threadId));
    }
    setExpandedThreads(newExpanded);
  };

  const showMainEmail = (open: boolean) => {
    if (open) openedByHand(displayEmail);
    setMainEmailExpanded(open);
  };

  const toggleFullContent = (emailId: string) => {
    const newSet = new Set(showFullContent);
    if (newSet.has(emailId)) {
      newSet.delete(emailId);
    } else {
      newSet.add(emailId);
    }
    setShowFullContent(newSet);
  };

  const toggleSignature = (emailId: string) => {
    const newSet = new Set(showSignatures);
    if (newSet.has(emailId)) {
      newSet.delete(emailId);
    } else {
      newSet.add(emailId);
    }
    setShowSignatures(newSet);
  };

  // Track if we've set initial expanded state for this email
  const initialExpandSetRef = useRef<string | null>(null);
  // Baseline of thread email ids per selection, so messages that fold into an
  // ALREADY-OPEN thread (via the "new message" banner's Show) get auto-expanded
  // — the initial auto-expand effect below only runs once per selectedEmailId.
  const threadExpandTrackRef = useRef<{ selectedId: string | null; ids: Set<string> }>({ selectedId: null, ids: new Set() });
  // Delayed scrolls and composer focus: run only while the pane is still mounted.
  const later = useMountedTimeout();
  // Pending "mark whole thread read on open" timer (0ms — immediate), kept in a
  // ref so we can cancel it if the user navigates to a different thread before
  // it fires (otherwise it could mark the PREVIOUS thread's emails read).
  // Cancelled on selection change, not on every re-render, so body streaming
  // doesn't starve it.
  const markThreadReadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Auto-expand logic + mark all thread emails as read on open
  useEffect(() => {
    if (!autoMarkRead) {
      if (markThreadReadTimerRef.current) clearTimeout(markThreadReadTimerRef.current);
      markThreadReadTimerRef.current = undefined;
      scheduledAutoReadRef.current.clear();
    }
    if (!loadingThread && threadEmails.length > 0 && selectedEmailId && displayEmail) {
      if (initialExpandSetRef.current !== selectedEmailId) {
        initialExpandSetRef.current = selectedEmailId;
        // New thread selected — cancel any still-pending mark-read timer from
        // the thread we just navigated away from.
        if (markThreadReadTimerRef.current) clearTimeout(markThreadReadTimerRef.current);

        // The anchor is the CARD (`displayEmail`, first in the one order) —
        // not a separate date sort, which put an undated row first: it then
        // decided `mainEmailExpanded` for a card it isn't, and an unread
        // undated row (rendered LAST in ThreadList) was never expanded or
        // scrolled to. The expand target when all is read is the newest
        // member other than the card (the reply target), else the last card
        // ThreadList renders.
        const anchor = displayEmail;
        const others = threadEmails.filter((e) => e.id !== anchor.id).sort(compareConversationOrder);
        const latestEmail = latestThreadEmail && latestThreadEmail.id !== anchor.id
          ? latestThreadEmail
          : others[others.length - 1];

        // Mark ALL unread emails in the thread as read (Gmail behaviour).
        // Over `allThreadEmails`, NOT the collapsed list: a duplicate folded out
        // of view is still an unread row in the DB, and skipping it would leave
        // the folder's unread badge stuck on mail the user cannot open.
        const allUnread = allThreadEmails.filter(
          (e) => !(e.tags || '').includes('|read|') && manuallyMarkedUnreadId !== e.id
        );
        if (autoMarkRead && allUnread.length > 0) {
          allUnread.forEach((e) => {
            scheduledAutoReadRef.current.add(e.id);
          });
          const idsToMark = allUnread.map((e) => e.id);
          // Mark read IMMEDIATELY on open (no delay) so fast arrow-scrolling
          // still marks each opened thread read "on the go". markAsRead is the
          // single common path (optimistic local + counters + rollback); the
          // main-process IMAP queue batches/retries the server flag. Kept in a
          // 0ms timer (not synchronous) so the store set() happens off the
          // render pass, and it's still cancel-on-nav-safe via the ref.
          markThreadReadTimerRef.current = setTimeout(async () => {
            const currentState = useEmailStore.getState();
            for (const emailId of idsToMark) {
              if (!autoMarkReadRef.current) break;
              if (currentState.manuallyMarkedUnreadId !== emailId) {
                await markReadOnce(emailId);
              }
              scheduledAutoReadRef.current.delete(emailId);
            }
          }, 0);
        }

        if (threadEmails.length === 1) {
          setMainEmailExpanded(true);
          setExpandedThreads(new Set());
          return;
        }

        const unreadInThread = others.filter((e) => !(e.tags || '').includes('|read|'));

        if (unreadInThread.length > 0) {
          const oldestUnread = !(anchor.tags || '').includes('|read|');
          setMainEmailExpanded(oldestUnread);
          setExpandedThreads(new Set(unreadInThread.map((e) => e.id)));
          // The first mail is where the conversation opens: unread too, it is read first.
          const scrollTarget = unreadInThread[0].id;
          if (!oldestUnread) later(() => scrollThreadCardIntoView(scrollTarget), 100);
        } else if (latestEmail) {
          setMainEmailExpanded(false);
          setExpandedThreads(new Set([latestEmail.id]));
          later(() => scrollThreadCardIntoView(latestEmail.id), 100);
        }
      }
    }
  }, [autoMarkRead, loadingThread, threadEmails, allThreadEmails, selectedEmailId, displayEmail, latestThreadEmail, markReadOnce, manuallyMarkedUnreadId, later]);

  // Clear the pending mark-thread-read timer on unmount so it can't fire
  // markAsRead(...) against a torn-down detail pane (e.g. the user closes the
  // pane or switches account within the 1.5s window). Own effect with empty
  // deps so it runs ONLY on unmount — the main effect above intentionally
  // keeps the timer alive across its own re-runs.
  useEffect(() => {
    return () => {
      if (markThreadReadTimerRef.current) clearTimeout(markThreadReadTimerRef.current);
    };
  }, []);

  // Expand messages that fold into an already-open thread (the "new message"
  // banner's Show re-fetches the thread without changing selectedEmailId, so
  // the initial auto-expand effect above never fires for them — they'd land
  // collapsed at the bottom). Gated on the initial pass having claimed this
  // selection so we neither fight it nor treat the first thread population as
  // "new". Body streaming (same ids) is a no-op.
  useEffect(() => {
    if (loadingThread) return;
    if (initialExpandSetRef.current !== selectedEmailId) return;

    const track = threadExpandTrackRef.current;
    const currentIds = threadEmails.map((e) => e.id);

    if (track.selectedId !== selectedEmailId) {
      // First settled view of this thread — record baseline, expand nothing.
      threadExpandTrackRef.current = { selectedId: selectedEmailId, ids: new Set(currentIds) };
      return;
    }

    const newlyAdded = currentIds.filter((id) => !track.ids.has(id));
    if (newlyAdded.length > 0) {
      setExpandedThreads((prev) => {
        const next = new Set(prev);
        newlyAdded.forEach((id) => next.add(id));
        return next;
      });
      // Scroll to the latest folded-in message so the new content is in view, but
      // never away from an answer that is being written.
      const target = newlyAdded[newlyAdded.length - 1];
      if (!document.activeElement?.closest('[data-composer]')) later(() => scrollThreadCardIntoView(target), 100);
    }
    threadExpandTrackRef.current = { selectedId: selectedEmailId, ids: new Set(currentIds) };
  }, [threadEmails, loadingThread, selectedEmailId, later]);

  // Auto-open inline reply when a saved draft (manual OR AI-generated) exists
  // for any email in the currently-viewed thread. Gmail-style: open thread →
  // see saved draft inline → edit & send, or dismiss.
  const draftOpenedForRef = useRef<string | null>(null);
  const draftLookupKey = JSON.stringify([selectionAccountId, selectedEmailId, latestThreadEmail?.id]);
  const currentDraftLookupKey = useRef(draftLookupKey);
  currentDraftLookupKey.current = draftLookupKey;
  const [finishedDraftLookupKey, setFinishedDraftLookupKey] = useState<string | null>(null);

  // Session-level dismissal set: once the user discards a draft for a thread,
  // don't auto-open any draft for that thread again during this app session —
  // even if the DB still has one (pipeline re-creation, IMAP re-sync lag,
  // stale agent proposal, etc.). Cleared on process restart.
  const dismissedThreadsRef = useRef<Set<string>>(new Set());

  // Where the user has closed the box: the draft kept there does not open again
  // under their hands. It does on the next visit, and when they click it.
  const boxClosedOnRef = useRef<{ on: readonly (string | null)[]; stay: string | null }>({ on: [], stay: null });
  useEffect(() => {
    if (selectedEmailId !== boxClosedOnRef.current.stay) boxClosedOnRef.current = { on: [], stay: null };
  }, [selectedEmailId]);

  // Writing here again: what was closed or sent before says nothing about this text.
  useEffect(() => {
    if (showInlineReply) threadKeysOf([replyingToEmail, latestThreadEmail, selectedEmail, ...threadEmails]).forEach((key) => dismissedThreadsRef.current.delete(key));
  }, [showInlineReply]); // eslint-disable-line react-hooks/exhaustive-deps

  // Never beside another composer of this conversation, a forward here or the
  // popup: the box took the cursor, and the address typed next went into it.
  const forwardOpenRef = useRef(showInlineForward);
  forwardOpenRef.current = showInlineForward;
  const anotherComposerIsOpen = () =>
    forwardOpenRef.current || popupWritesIn(useEmailStore.getState().compose, [latestThreadEmail, ...threadEmails].filter((row) => !!row));

  const draftSelectionIsCurrent = () => {
    const current = useEmailStore.getState();
    return currentDraftLookupKey.current === draftLookupKey && current.selectedEmailId === selectedEmailId
      && (current.viewAccountId ?? current.activeAccountId ?? null) === selectionAccountId && !anotherComposerIsOpen();
  };

  /** The conversations a message went into this session, whichever composer sent it, and those of one still in its undo window. */
  const threadsOfSends = () => {
    const { pendingSend, sentThreadKeys } = useEmailStore.getState();
    return [...pendingSendThreadKeys(pendingSend), ...(sentThreadKeys ?? [])];
  };

  /** Whether a draft is the message being sent: it is only removed once that is out. */
  const isBeingSent = (row: { messageId?: string | null } | null | undefined): boolean =>
    !!row?.messageId && (useEmailStore.getState().sentComposeIds ?? []).some((composeId) => savedDraftIdOf(composeId) === row.messageId);

  // The user clicked the draft itself, so its text gets the cursor. Any other box
  // for a saved draft opens beside what they are doing, and must leave it there.
  const pickedTheDraft = () => selectedIsDraft && wasPicked(selectedEmailId);
  const popupShownRef = useRef(false);
  useEffect(() => { popupShownRef.current = false; }, [selectedEmailId]);

  const openSavedDraftForThread = async () => {
    if (!latestThreadEmail) return false;
    if (draftOpenedForRef.current === draftLookupKey || boxClosedOnRef.current.on.includes(selectedEmailId)) return false;
    // A draft that is being written in the popup: the window is ahead of the
    // stored copy, and comes forward as it is. A conversation stays open behind it.
    const picked = pickedTheDraft();
    if (threadEmails.length === 0 && rawThreadEmails.some((row) => popupHoldsDraft(row.messageId, picked))) {
      clearSelectedEmail();
      return true;
    }
    if (picked && !popupShownRef.current && popupHoldsDraft(selectedEmail?.messageId, true)) {
      popupShownRef.current = true;
      return true;
    }
    // The newest message is the one just sent: its arrival is no reason to look.
    if (isOptimisticSentId(latestThreadEmail.id) || anotherComposerIsOpen()) return false;
    // Check EVERY thread this view could be showing, not just the newest
    // message's: the newest row can be an optimistic sent row carrying a
    // different (or not-yet-assigned) thread id, and a single-key check silently
    // missed the dismissal handleCloseInlineReply had just recorded.
    //
    // A send inside its undo window is likewise never a reason to open a draft —
    // it is the reason that draft is about to be deleted. The optimistic sent row
    // lands in the thread BEFORE the window elapses and re-runs this effect at
    // exactly the moment the draft still exists, which is what put the composer
    // back under the mail the user had just sent.
    //
    // A draft the user clicked is another matter: it opens, whatever became of
    // its conversation, unless it is the very message being sent.
    const threadKeys = threadKeysOf([latestThreadEmail, selectedEmail, ...threadEmails]);
    const sendingKeys = threadsOfSends();
    if (picked ? isBeingSent(selectedEmail) : shouldSuppressDraftAutoOpen(threadKeys, dismissedThreadsRef.current, sendingKeys)) {
      log.trace('draft auto-open suppressed — thread already handled or a send is in flight');
      return false;
    }
    try {
      // Prefer an actual draft row already loaded in this thread. This is the
      // robust path: it covers IMAP-synced drafts (tagged only with their
      // Drafts folder, so findForThread's in_reply_to match would miss them)
      // AND standalone drafts, and it hands us the draft's message-id so
      // editing replaces it in place and discard removes exactly it (Gmail 6→5).
      const threadDrafts = rawThreadEmails
        .filter((e: any) => isDraftEmail(e, conversationFolders) && !isBeingSent(e))
        .sort((a: any, b: any) => (b.date || 0) - (a.date || 0));

      if (threadDrafts.length > 0) {
        // A conversation can have several: the clicked one, else the newest.
        const d: any = (picked && threadDrafts.find((e: any) => e.id === selectedEmailId)) || threadDrafts[0];
        const draftAccountId = d.accountId ?? useEmailStore.getState().viewAccountId ?? undefined;
        // The draft's body and own files, so the mail sent from it still carries
        // them — decrypted by main when the draft was saved encrypted.
        const content = await savedDraftContent({ ...d, accountId: draftAccountId });
        if (!content || !draftSelectionIsCurrent()) return false;
        const { htmlContent: draftHtml, attachments: draftAttachments, pgpEncrypted, calendarAvailability } = content;
        draftOpenedForRef.current = draftLookupKey;

        // Standalone draft (no surrounding conversation) → open the FULL compose
        // window so the user can edit To/Subject/body (a reply box has no subject
        // field). Reply-drafts within a real thread stay in the inline box below.
        if (threadEmails.length === 0) {
          editDraftInComposer({
            ...savedDraftRecipients(d),
            subject: d.subject || '',
            htmlContent: draftHtml,
            attachments: draftAttachments,
            draftMessageId: d.messageId,
            threadId: d.threadId,
            accountId: draftAccountId,
            from: d.fromAddress,
            pgpEncrypted,
            ...(calendarAvailability ? { calendarAvailability } : {}),
          }, { openedItself: !picked });
          // The draft now lives in the full composer, not the reading pane —
          // drop the selection so closing the composer lands back on the list.
          clearSelectedEmail();
          log.info(`draft: opened a standalone draft in the full composer (${messageIdForLog(d.messageId)})`);
          return true;
        }

        setReplyingToEmail(latestThreadEmail);
        setInlineReplyMode('replyAll');
        seedInlineReply(latestThreadEmail, {
          ...savedDraftRecipients(d, latestThreadEmail.fromAddress),
          // Preserve the draft's own subject; when it's blank (older drafts saved
          // with no subject → "(no subject)" in the list AND an empty subject on
          // send), fall back to the conversation's Re: subject.
          subject: replySubjectFor(d.subject, latestThreadEmail.subject),
          htmlContent: draftHtml,
          attachments: draftAttachments,
          draftMessageId: d.messageId,
          from: d.fromAddress,
          pgpEncrypted,
          ...(calendarAvailability ? { calendarAvailability } : {}),
        });
        setInlineReplyOpenedItself(!picked);
        setShowInlineReply(true);
        log.info(`draft: opened the thread's draft inline (${messageIdForLog(d.messageId)})`);
        return true;
      }

      // Collect message-ids of all emails in this thread (drafts are linked
      // via their in_reply_to header pointing at one of these).
      const messageIds = threadEmails
        .map((e: any) => e.messageId)
        .filter(Boolean);
      if (messageIds.length === 0 && latestThreadEmail.messageId) {
        messageIds.push(latestThreadEmail.messageId);
      }
      if (messageIds.length === 0) return false;

      const threadAccountId = (latestThreadEmail as any).accountId ?? useEmailStore.getState().viewAccountId ?? undefined;
      const res = await (window.electronAPI as any).drafts?.findForThread(messageIds, threadAccountId);
      if (!draftSelectionIsCurrent()) return false;
      if (!res?.success || !res.data) {
        // No manual draft yet — fall back to an AI proposal's draftBody that
        // hasn't been written to IMAP yet (pipeline still processing).
        return await openAIProposalDraft();
      }

      const draft = res.data;
      if (isBeingSent(draft)) return false;
      const content = await savedDraftContent({ ...draft, accountId: threadAccountId });
      if (!content || !draftSelectionIsCurrent()) return false;

      // Detect AI origin by checking agent_decisions (best-effort)
      let isAIDraft = false;
      let aiReasoning = '';
      let agentDecisionId: string | undefined;
      try {
        const proposals = await (window.electronAPI.agent as any).getProposals(threadAccountId);
        if (proposals?.success && Array.isArray(proposals.data)) {
          const match = proposals.data.find((d: any) =>
            (d.proposedAction === 'reply' || d.proposedAction === 'reply_all') &&
            threadEmails.some((e: any) => e.id === d.emailId)
          );
          if (match) {
            isAIDraft = true;
            aiReasoning = match.draftReasoning || match.reasoning || '';
            agentDecisionId = match.id;
          }
        }
      } catch {}

      if (!draftSelectionIsCurrent()) return false;
      draftOpenedForRef.current = draftLookupKey;
      setReplyingToEmail(latestThreadEmail);
      setInlineReplyMode('replyAll');
      seedInlineReply(latestThreadEmail, {
        // The people the user chose; the last sender only when they chose none.
        ...savedDraftRecipients(draft, latestThreadEmail.fromAddress),
        subject: replySubjectFor(draft.subject, latestThreadEmail.subject),
        htmlContent: content.htmlContent,
        attachments: content.attachments,
        draftMessageId: draft.messageId,
        from: draft.fromAddress,
        pgpEncrypted: content.pgpEncrypted,
        ...(content.calendarAvailability ? { calendarAvailability: content.calendarAvailability } : {}),
        isAIDraft,
        aiReasoning,
        agentDecisionId,
      } as any);
      setInlineReplyOpenedItself(!picked);
      setShowInlineReply(true);
      log.info(`draft: opened a saved draft inline for ${latestThreadEmail.id} (ai=${isAIDraft})`);
      return true;
    } catch (e) {
      log.error('draft: failed to open the saved draft', errorDiagnostic(e));
      return false;
    }
  };

  // Fallback: when an AI proposal exists with a draftBody but it hasn't
  // made it to the IMAP Drafts folder yet (or sync hasn't pulled it back).
  const openAIProposalDraft = async (): Promise<boolean> => {
    if (!latestThreadEmail) return false;
    // Same suppression as openSavedDraftForThread — an AI proposal is still a
    // draft, and re-opening one for a thread the user just sent or dismissed is
    // the same bug wearing a different hat.
    const threadKeys = threadKeysOf([latestThreadEmail, selectedEmail, ...threadEmails]);
    const sendingKeys = threadsOfSends();
    if (shouldSuppressDraftAutoOpen(threadKeys, dismissedThreadsRef.current, sendingKeys)) return false;
    try {
      const res = await (window.electronAPI.agent as any).getProposals((latestThreadEmail as EmailRecord).accountId ?? selectionAccountId ?? undefined);
      if (!res?.success || !Array.isArray(res.data) || !draftSelectionIsCurrent()) return false;
      const match = res.data.find((d: any) =>
        d.emailId === latestThreadEmail.id &&
        (d.proposedAction === 'reply' || d.proposedAction === 'reply_all') &&
        !!d.draftBody
      );
      if (!match) {
        log.trace(`draft: none saved and no AI proposal for ${latestThreadEmail.id}`);
        return false;
      }

      const draftHtml = String(match.draftBody || '')
        .split('\n')
        .map((line: string) => `<p>${line || '&nbsp;'}</p>`)
        .join('');

      draftOpenedForRef.current = draftLookupKey;
      setReplyingToEmail(latestThreadEmail);
      setInlineReplyMode('replyAll');
      const owner = accounts.find((account) =>
        account.id === ((latestThreadEmail as EmailRecord).accountId ?? selectionAccountId ?? activeAccountId));
      seedInlineReply(latestThreadEmail, {
        // Where the saved draft goes too: the message's Reply-To, else its sender.
        to: replyRecipients(latestThreadEmail, 'reply', owner?.email ?? '', owner?.identities).to,
        cc: '',
        htmlContent: draftHtml,
        attachments: [],
        isAIDraft: true,
        aiReasoning: match.draftReasoning || match.reasoning || '',
        agentDecisionId: match.id,
      } as any);
      setInlineReplyOpenedItself(true);
      setShowInlineReply(true);
      log.info(`draft: opened the AI proposal inline for ${latestThreadEmail.id}`);
      return true;
    } catch (e) {
      log.error('draft: the AI proposal fallback failed', errorDiagnostic(e));
      return false;
    }
  };

  const openDraftRef = useRef(openSavedDraftForThread);
  openDraftRef.current = openSavedDraftForThread;

  useEffect(() => {
    if (loadingThread) return;
    if (!latestThreadEmail) return;
    if (showInlineReply) { setFinishedDraftLookupKey(draftLookupKey); return; }
    let current = true;
    void openDraftRef.current().finally(() => {
      if (current) setFinishedDraftLookupKey(draftLookupKey);
    });
    return () => { current = false; };
    // A closed forward too: a reply it closed is written on.
  }, [loadingThread, latestThreadEmail?.id, threadEmails.length, showInlineReply, showInlineForward, draftLookupKey]);

  // Listen for drafts that land AFTER the user has already opened the email.
  useEffect(() => {
    const api = (window.electronAPI.agent as any);
    if (!api?.onDraftReady) return;
    const cleanup = api.onDraftReady((data: { emailId: string; sent?: boolean }) => {
      if (!latestThreadEmail) return;
      const isInThread = threadEmails.some((e: any) => e.id === data.emailId) || data.emailId === latestThreadEmail.id;
      if (!isInThread) return;
      // Not a draft but the answer itself, already sent: the open conversation
      // shows it, or the user answers a second time. Read quietly, because the
      // spinner takes an open reply box off the page with what is typed in it.
      if (data.sent) {
        if (latestThreadEmail.threadId) void useEmailStore.getState().loadThread(latestThreadEmail.threadId, { quiet: true });
        // It can come in below the box being written in, out of sight.
        if (showInlineReply) showActionNotice('Auto-send has just answered this conversation. Your own reply was not sent.');
        return;
      }
      if (showInlineReply) return;
      openDraftRef.current();
    });
    return typeof cleanup === 'function' ? cleanup : undefined;
  }, [latestThreadEmail?.id, threadEmails.length, showInlineReply]);

  // Reset states when switching emails
  useEffect(() => {
    if (selectedEmailId && initialExpandSetRef.current !== selectedEmailId) {
      setShowFullHeaders(false);
      setShowFullContent(new Set());
      setShowInlineReply(false);
      setReplyingToEmail(null);
      // The composers close, so their seeds go with them: a draft restored for
      // the previous conversation is not this one's.
      setInlineReplySeed(undefined);
      setShowInlineForward(false);
      setForwardingEmail(null);
      setInlineForwardSeed(undefined);
      draftOpenedForRef.current = null;
      // Keep chat view on if auto setting is enabled, otherwise reset. Always
      // start on Standard (deterministic); the user opts into AI View.
      setChatViewEnabled(autoChatViewOn());
      setChatManuallyEnabled(false); // fresh email — no explicit chat choice yet
      setShowAIView(false);
    }
  }, [selectedEmailId]);

  // ─── The chat view: one set of rules, the first email's AI split ─────────
  //
  // Every site that decides "is this a conversation?" — the card, the thread
  // section, the List/Chat toggle, the composers, the prewarm and the AI
  // trigger — reads `chatRules` (chatViewRulesFor), so none can disagree.

  // The thread's first member as the pane shows it (the card's email): the
  // email whose quoted history the AI view splits.
  const firstEmail = useMemo(
    () => (threadEmails.length > 0 ? [...threadEmails].sort(compareConversationOrder)[0] : null),
    [threadEmails],
  );
  // "One sender" for the as-sent rule — the same count main hands the
  // background job (core `conversationSenders` over the members).
  const distinctSenders = useMemo(() => conversationSenders(threadEmails).length, [threadEmails]);
  const firstFacts = useFirstEmailFacts(firstEmail, distinctSenders);
  // While the thread is still loading there are no members yet: chat
  // pre-shows only when the list row says the thread holds several messages.
  const selectedThreadCount = selectedEmail?.threadMessageCount ?? threadEmails.length;
  // Read once per opened email, like autoChatViewOn — not on every render: this
  // hook re-renders on every store change during a sync, and each read parses
  // the AI settings out of localStorage. The AI settings are edited on their
  // own screen, which unmounts this pane, so it cannot go stale under a thread.
  const aiAvailable = useMemo(aiAvailableNow, [selectedEmailId]); // eslint-disable-line react-hooks/exhaustive-deps
  const rulesInput = {
    memberCount: threadEmails.length,
    facts: firstFacts,
    loadingThread,
    selectedThreadCount,
    chatViewEnabled,
    chatManuallyEnabled,
    aiAvailable,
  };
  const baseRules = chatViewRulesFor(rulesInput);
  // The reply box has another place in the chat than in the list: changing over
  // closed the box being written in, and an empty one stood there. So a message
  // that joins the conversation meanwhile, or anything but the reader's own
  // switch (handleChatViewToggle), leaves the view as it is.
  const composerOpen = (showInlineReply && !!replyingToEmail) || (showInlineForward && !!forwardingEmail);
  const viewShownRef = useRef<{ chat: boolean } | null>(null);
  const viewWhileWriting = composerOpen && !loadingThread ? viewShownRef.current : null;
  // The pane is actually showing this thread. Clearing the selection (a
  // folder click, Follow-ups, an account switch) keeps `threadEmails` and
  // `threadAccountId`, and in the split layouts this hook stays mounted — so
  // without this the split below would keep reading, and re-running on a
  // retry that fell due, for a thread nobody has on screen.
  const paneShowsThread = !!selectedEmailId && !!selectedEmail && !!displayEmail;
  // The first email's split. It runs by itself only while the chat view is
  // SHOWING and the first email quotes two or more messages; the List view
  // spends no AI. A thread not offered the chat (a single newsletter or OTP)
  // does not even read the cache.
  const firstSplit = useFirstEmailSplit({
    enabled: baseRules.offerChat && paneShowsThread,
    accountId: threadAccountId,
    first: paneShowsThread ? firstEmail : null,
    autoRunAI: baseRules.autoRunAI,
    chatActive: (viewWhileWriting?.chat ?? baseRules.chatActive) && paneShowsThread,
  });
  // A usable split keeps the AI half of the pill even if the facts changed.
  const chatRules = firstSplit.usable ? chatViewRulesFor({ ...rulesInput, usableSplit: true }) : baseRules;
  // The chat IS the reading surface: ThreadChatView renders, the card hides.
  const chatViewActive = viewWhileWriting?.chat ?? chatRules.chatActive;
  useLayoutEffect(() => { viewShownRef.current = loadingThread ? null : { chat: chatViewActive }; }, [loadingThread, chatViewActive]);

  // Standard's turns — what the chat view shows, what the AI view composes
  // from and what reply polish reads. Split only where one of those needs it:
  // a single email (its facts split it anyway — the same cached segments; a
  // very large one is not split until something shows it), the chat on
  // screen, or a reply/forward open. A composer over a very large mail is no
  // reason either: the split held the window for 5 s when Reply was pressed,
  // and polish gets the messages' stored text instead.
  const currentUserEmail = useMemo(
    () => readerCurrentUserEmail({ threadOnly: options.threadOnly, threadAccountId, accounts, fallback: getCurrentUserEmail(displayEmail?.toAddress || '') }),
    [options.threadOnly, threadAccountId, accounts, displayEmail?.toAddress],
  );
  const polishesStoredText = composerOpen && !chatViewActive && threadEmails.some(hasLargeBody);
  const wantStandard = threadEmails.length > 0
    && ((threadEmails.length === 1 && !hasLargeBody(firstEmail)) || chatViewActive || (composerOpen && !polishesStoredText))
    && hasGlobalDomParser();
  const standardTurns = useMemo(
    () => (wantStandard
      ? threadTurns(threadEmails, { currentUserEmail, failedBodies, folders: conversationFolders })
      : null),
    [wantStandard, threadEmails, currentUserEmail, failedBodies, conversationFolders],
  );
  // The AI view's turns: Standard's, the first email's slot replaced by its
  // split. Null without a usable split.
  const aiTurns = useMemo(
    () => (standardTurns && firstEmail && firstSplit.parts
      ? composeAiTurns({ standard: standardTurns, first: firstEmail, parts: firstSplit.parts, currentUserEmail })
      : null),
    [standardTurns, firstEmail, firstSplit.parts, currentUserEmail],
  );

  // The whole-thread transcript reply polish grounds itself in — built ONCE
  // here (the card, the list and the chat all hand it to their composer), and
  // only while a reply or forward is open. From the conversation's MESSAGES:
  // the AI composition when a usable split exists (a looped-in history is the
  // messages it quotes, not one wall of quoted text), Standard's turns
  // otherwise. Never a draft.
  const polishThreadContext = useMemo(() => {
    if (!composerOpen) return '';
    const entries = polishesStoredText ? polishEntriesFromText(threadEmails) : polishEntriesOf(aiTurns ?? standardTurns?.turns ?? []);
    return buildPolishThreadContext({ entries, currentUserEmail });
  }, [composerOpen, polishesStoredText, threadEmails, aiTurns, standardTurns, currentUserEmail]);

  const handleChatViewToggle = (enabled: boolean) => {
    viewShownRef.current = null;
    setChatViewEnabled(enabled);
    // An explicit choice: a single email quoting one message opens as chat
    // only on this.
    setChatManuallyEnabled(enabled);
    // Chat opens on Standard; the reader opts into the AI view. No AI is
    // started here — the split runs by itself only where the rules allow it.
    if (enabled) setShowAIView(false);
  };

  // --- Navigation: the place in the list the mail was opened from ---
  const place = options.threadOnly ? null : readerPlace(useEmailStore.getState());
  const hasNextEmail = place?.hasOlder ?? false;
  const hasPreviousEmail = place?.hasNewer ?? false;

  const openNeighbour = (step: 1 | -1) => {
    if (!(step === 1 ? hasNextEmail : hasPreviousEmail)) return;
    const open = (thread: EmailThread | null | undefined) => {
      if (thread) readOn(() => selectEmail(entryEmailId(thread, mailViewOf(useEmailStore.getState()))));
    };
    const walk = readerWalk();
    if (needsReaderPage(step, walk)) void turnReaderPage(step, walk).then(open);
    else open(rowBeside(step, walk));
  };
  const handleNextEmail = () => { openNeighbour(1); };
  const handlePreviousEmail = () => { openNeighbour(-1); };

  // Listen for keyboard shortcut inline reply events (must be before early return)
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.mode) {
        inlineReplyHandlerRef.current(detail.mode, !!detail.goesOnWriting);
      }
    };
    document.addEventListener('sarvinbox:inline-reply', handler);
    return () => document.removeEventListener('sarvinbox:inline-reply', handler);
  }, []);

  // Listen for keyboard shortcut inline forward events
  useEffect(() => {
    const handler = () => {
      inlineForwardHandlerRef.current();
    };
    document.addEventListener('sarvinbox:inline-forward', handler);
    return () => document.removeEventListener('sarvinbox:inline-forward', handler);
  }, []);

  // Restore draft when undo send triggers. Only here when this conversation is its
  // own: it waits in the store for that one, which App opens (openConversationOf).
  useEffect(() => {
    if (!restoreDraft || restoreDraft.isInline === false || !showsConversationOf(useEmailStore.getState(), restoreDraft)) return;

    if (restoreDraft.mode === 'reply' || restoreDraft.mode === 'replyAll') {
      // Re-open inline reply with the saved draft
      setReplyingToEmail(restoreDraft.replyToEmail);
      setInlineReplyMode(restoreDraft.mode);
      seedInlineReply(restoreDraft.replyToEmail, {
        to: restoreDraft.to,
        cc: restoreDraft.cc,
        ...(restoreDraft.bcc ? { bcc: restoreDraft.bcc } : {}),
        ...(restoreDraft.from ? { from: restoreDraft.from } : {}),
        ...(restoreDraft.subject ? { subject: restoreDraft.subject } : {}),
        htmlContent: restoreDraft.htmlContent,
        attachments: restoreDraft.attachments,
        draftMessageId: restoreDraft.draftMessageId,
        composeId: restoreDraft.composeId,
        unsaved: restoreDraft.unsaved,
        ...(restoreDraft.calendarAvailability ? { calendarAvailability: restoreDraft.calendarAvailability } : {}),
        // A send refused for a locked signing key reopens with the unlock prompt.
        ...(restoreDraft.pgpUnlock ? { pgpUnlock: restoreDraft.pgpUnlock } : {}),
        // Encrypted and signed as it was: brought back, it never leaves with less.
        ...(restoreDraft.pgpChoice ? { pgpChoice: restoreDraft.pgpChoice } : {}),
        ...(restoreDraft.pgpEncrypted ? { pgpEncrypted: true } : {}),
        ...(restoreDraft.followUp ? { followUp: restoreDraft.followUp } : {}),
      });
      setInlineReplyOpenedItself(false);
      setShowInlineReply(true);
      setShowInlineForward(false);
      setForwardingEmail(null);
    } else if (restoreDraft.mode === 'forward') {
      // Re-open inline forward with the saved draft
      setForwardingEmail(restoreDraft.replyToEmail);
      seedInlineForward(restoreDraft.replyToEmail, {
        to: restoreDraft.to,
        cc: restoreDraft.cc,
        htmlContent: restoreDraft.htmlContent,
        attachments: restoreDraft.attachments,
        draftMessageId: restoreDraft.draftMessageId,
        composeId: restoreDraft.composeId,
        unsaved: restoreDraft.unsaved,
        ...(restoreDraft.calendarAvailability ? { calendarAvailability: restoreDraft.calendarAvailability } : {}),
        ...(restoreDraft.pgpUnlock ? { pgpUnlock: restoreDraft.pgpUnlock } : {}),
        // Encrypted and signed as it was: brought back, it never leaves with less.
        ...(restoreDraft.pgpChoice ? { pgpChoice: restoreDraft.pgpChoice } : {}),
        ...(restoreDraft.pgpEncrypted ? { pgpEncrypted: true } : {}),
        ...(restoreDraft.followUp ? { followUp: restoreDraft.followUp } : {}),
      });
      setShowInlineForward(true);
      setShowInlineReply(false);
      setReplyingToEmail(null);
    }

    clearRestoreDraft();

    // Scroll to the composer just reopened. A forward went looking for the
    // reply composer, which is not on screen, and was never focused.
    focusComposerWhenMounted(later, restoreDraft.mode === 'forward' ? INLINE_FORWARD : INLINE_REPLY);
  }, [restoreDraft, later, selectedEmailId, rawThreadEmails]);

  const replyAllRequest = options.replyAllRequest;
  useEffect(() => {
    if (!replyAllRequest || consumedReplyRequestRef.current === replyAllRequest.id || loadingThread || isRestoring) return;
    // An assistant source can have the same message ID in two mailboxes. The
    // intent belongs only to the resolved source's currently loaded thread.
    if (selectedEmailId !== replyAllRequest.emailId || threadAccountId !== replyAllRequest.accountId
      || selectionAccountId !== replyAllRequest.accountId || !latestThreadEmail) return;
    // Standard view may keep the latest read message collapsed while an older
    // unread message is expanded. Request the reply target explicitly rather
    // than waiting forever for the reader's expanded-message downloads.
    if (loadingBodies.has(latestThreadEmail.id)) return;
    if (!latestThreadEmail.rawBody && !latestThreadEmail.hasBody && !failedBodies.has(latestThreadEmail.id)) {
      void fetchEmailBody(latestThreadEmail.id);
      return;
    }
    // A late saved draft must arrive before the editor first mounts; otherwise
    // its one-time initial state could overwrite that draft with an empty body.
    if (finishedDraftLookupKey !== draftLookupKey) return;
    consumedReplyRequestRef.current = replyAllRequest.id;
    inlineReplyHandlerRef.current('replyAll');
  }, [replyAllRequest, loadingThread, isRestoring, finishedDraftLookupKey, draftLookupKey, selectedEmailId, threadAccountId, selectionAccountId, latestThreadEmail, loadingBodies, failedBodies, fetchEmailBody]);

  // Return null if nothing selected
  if (!selectedEmailId || !selectedEmail || !displayEmail) {
    return null;
  }

  const date = new Date(displayEmail.date * 1000);
  const isStarred = (displayEmail.tags || '').includes('|starred|');
  const senderInitials = getInitials(displayEmail.fromName, displayEmail.fromAddress);
  const avatarColor = getAvatarColor(displayEmail.fromAddress);

  // Trash and Spam have actions of their own (Restore, Not spam). The folder the
  // LIST shows counts: a search in all mail leaves the open folder behind it.
  const isInTrash = isOpenInTrash(selectedEmail, (options.threadOnly ? detachedMailView : mailViewOf)(useEmailStore.getState()));
  const isInSpam = readerIsInSpam({
    threadOnly: options.threadOnly,
    searching: !!searchQuery,
    tags: (options.threadOnly ? displayEmail : selectedEmail).tags,
    selectedFolder: listedFolder,
    folders,
  });

  const attachments = parseAttachments(displayEmail.attachmentNames, displayEmail.attachmentSizes)
    .map((a) => ({
      name: a.name,
      size: a.size != null ? prettyBytes(a.size) : 'Unknown',
    }));

  const handleBack = () => {
    if (options.onBack) { options.onBack(); return; }
    clearSelectedEmail();
  };

  // The conversation on screen, for its toolbar and menus. Which of its messages
  // an action touches is one answer for the reader, the list and the keys
  // (`messagesFor`), and it is asked with every loaded row: the collapsed list
  // leaves out duplicate copies, and a delete that missed them would leave six
  // identical rows behind for the next sync to bring back.
  const readerScope = (): ActionScope | null => {
    // Autosave has just replaced the open draft's row: the draft is the one now
    // in the thread, never the received mail around it.
    const openId = selectedRow ? undefined
      : rawThreadEmails.filter((e) => isDraftEmail(e, conversationFolders)).at(-1)?.id;
    const scope = selectedRow || openId ? openScope({ detached: options.threadOnly, openId }) : null;
    if (!scope) showActionNotice('This draft is being saved. Try again in a moment, or discard it in the message box.');
    return scope;
  };
  const readerIds = (action: MessageAction): string[] => {
    const scope = readerScope();
    return scope ? scopeIds(action, scope) : [];
  };

  // markAsRead is optimistic locally; the IMAP flag writes are coalesced by the
  // OperationQueue.
  const markConversationRead = async (read: boolean) => {
    for (const id of readerIds(read ? 'read' : 'unread')) await markAsRead(id, read);
  };

  const handleMarkRead = async () => {
    const markingUnread = isRead;
    // Gmail-style: the toolbar toggle acts on the WHOLE open conversation, not
    // just the shown message. Direction is still driven by the currently-shown
    // `isRead`; `messagesFor` says which of its messages that takes.
    await markConversationRead(!isRead);
    // When marking as unread, go back to list view
    if (markingUnread) {
      clearSelectedEmail();
    }
  };

  // The conversation menus' Mark unread (toolbar ⋮, anchor card ⋮): every
  // message, not the anchor alone — the anchor is the FIRST message.
  const handleMarkThreadUnread = () => markConversationRead(false);

  // Gmail-style: the detail toolbar acts on the WHOLE open conversation, not
  // just the message currently shown, and moves on to the next one (or closes
  // the reader at the end of the list). An open DRAFT is the exception: it is
  // the only message a delete takes.
  const removeWholeThread = async (action: RemovalAction) => {
    const scope = readerScope();
    if (scope) removeConversations(action, scope);
  };

  const fileThread = async (mode: 'move' | 'copy', folderId: string) => {
    const scope = readerScope();
    if (scope) fileConversations(mode, scope, folderId);
  };
  const handleMoveThread = (folderId: string) => fileThread('move', folderId);
  const handleCopyThread = (folderId: string) => fileThread('copy', folderId);

  const handleDelete = () => removeWholeThread('delete');

  const handleArchive = () => removeWholeThread('archive');

  const handleRemoveAICategory = async () => {
    if (selectedEmail) {
      try {
        const result = await (window as any).electronAPI.ai.removeCategory(selectedEmail.id);
        if (result.success) {
          if (viewingAICategory) {
            setEmails(emails.filter(e => e.id !== selectedEmail.id));
            clearSelectedEmail();
          }
          log.info(`removed the AI category of ${selectedEmail.id}`);
        }
      } catch (error) {
        log.error(`failed to remove the AI category: ${(error as Error)?.message ?? error}`);
      }
    }
  };

  const scrollToInlineReply = () => focusComposerWhenMounted(later, INLINE_REPLY);
  // Lands on the forward's To field.
  const scrollToInlineForward = () => focusComposerWhenMounted(later, INLINE_FORWARD);

  // Open (or re-point) the inline reply at `email`. The seed stays as it is:
  // the composer is handed it only while it is open on the seed's own message
  // (inlineReplyDraft), so pointing the reply elsewhere cannot carry one
  // message's recipients and stored-draft id to another, and coming back to
  // the seed's message picks its draft up again.
  const openInlineReply = (email: NonNullable<typeof latestThreadEmail>, mode: 'reply' | 'replyAll') => {
    setReplyingToEmail(email);
    setInlineReplyMode(mode);
    setInlineReplyOpenedItself(false);
    setShowInlineReply(true);
    setShowInlineForward(false);
    setForwardingEmail(null);
    scrollToInlineReply();
  };

  const handleReply = (email = latestThreadEmail, usePopup = false) => {
    if (!email) return;
    if (usePopup) {
      void openAnswerPopup('reply', email);
    } else {
      openInlineReply(email, 'reply');
    }
  };

  const handleReplyAll = (email = latestThreadEmail, usePopup = false) => {
    if (!email) return;
    if (usePopup) {
      void openAnswerPopup('replyAll', email);
    } else {
      openInlineReply(email, 'replyAll');
    }
  };

  // Keep refs in sync so the event listeners always call latest handlers
  inlineReplyHandlerRef.current = (mode, goesOnWriting = false) => {
    // The saved answer is on screen already: r goes on writing it, to the people
    // it is addressed to. Opened anew, it would lose those the default leaves out.
    if (goesOnWriting && showInlineReply && inlineReplyOpenedItself) {
      setInlineReplyOpenedItself(false);
      scrollToInlineReply();
    } else if (mode === 'reply') handleReply(undefined, false);
    else handleReplyAll(undefined, false);
  };
  inlineForwardHandlerRef.current = () => {
    handleInlineForward();
  };

  // On a close that ends the message — the user DISCARDED the draft or SENT the
  // reply — remember this thread for the session so the composer does NOT
  // auto-reopen a draft here again. Critical: draft delete (local + server) is async, and on
  // SEND the autosave/unmount-save of a re-opened composer can re-create the
  // draft AFTER deleteDraft() ran (the sent reply becomes the new latest email,
  // which slips past the per-email auto-open guard and re-triggers the open —
  // that racing re-save is exactly why a draft lingered in the Drafts folder
  // after a successful send). A click on a draft and Reply still work: neither
  // consults this set.
  //
  // `kept`: the text stays in Drafts to be finished later. The box only stays
  // shut while the user is here; the draft is offered again on the next visit.
  const handleCloseInlineReply = (opts?: { dismissed?: boolean; kept?: boolean }) => {
    // Record EVERY key this view could later be recognised by, through the same
    // helper the auto-open check reads. Recording a single key and checking a
    // different one is what let a sent draft come back: the two sides picked
    // their key off different rows (the parent vs. the optimistic sent row), so
    // the set never matched.
    const threadKeys = threadKeysOf([
      replyingToEmail,
      latestThreadEmail,
      selectedEmail,
      ...threadEmails,
    ]);
    if (!opts?.kept) threadKeys.forEach((key) => dismissedThreadsRef.current.add(key));
    if (threadKeys.length > 0) {
      log.info(`draft: thread handled for this session (${opts?.kept ? 'kept' : opts?.dismissed ? 'dismissed' : 'sent'}): ${threadKeys.map(messageIdForLog).join(',')}`);
    }
    boxClosedOnRef.current = { on: [selectedEmailId], stay: selectedEmailId };
    setShowInlineReply(false);
    setReplyingToEmail(null);
    setInlineReplySeed(undefined);

    // When the DRAFT itself was the open item (opened from the Drafts list, or the
    // AI draft that auto-opened), CLOSING it — whether by SENDING or discarding —
    // deletes that draft row, so the selection points at a row that no longer
    // exists and the pane falls to the empty "Select an email to read" state.
    // Re-anchor the selection instead:
    //  - reply-draft in a real conversation → open that conversation's latest real
    //    message (after a send, that's the just-sent reply) so the thread the user
    //    was working in stays visible;
    //  - standalone draft (no surrounding thread) → return to the folder listing.
    // (When selectedEmail was NOT the draft — e.g. the composer auto-opened over
    //  an inbox thread — we leave the selection untouched: only the box closes.)
    if (selectedIsDraft) {
      const latestReal = threadEmails.length > 0
        ? [...threadEmails].sort((a, b) => b.date - a.date)[0]
        : null;
      if (latestReal) {
        boxClosedOnRef.current = { on: [selectedEmailId, latestReal.id], stay: latestReal.id };
        selectEmail(latestReal.id);
      } else clearSelectedEmail();
    }
  };

  const handleForward = (email = selectedEmail) => {
    if (!email) return;
    void openAnswerPopup('forward', email);
  };

  const handleInlineForward = (email = latestThreadEmail) => {
    if (!email) return;
    // As with the reply, the seed is left alone: inlineForwardDraft hands a
    // restored forward's draft only to a forward of the message it forwarded.
    setForwardingEmail(email);
    setShowInlineForward(true);
    // A reply this closes is saved as a draft, and opens again once the forward is done.
    if (showInlineReply) draftOpenedForRef.current = null;
    setShowInlineReply(false);
    setReplyingToEmail(null);
    scrollToInlineForward();
  };

  // Drops the draft with the box, as handleCloseInlineReply does. It was never
  // cleared: after one Undo send, every later forward from the anchor card
  // opened on those stale recipients, and discarding it deleted THAT draft.
  const handleCloseInlineForward = () => {
    setShowInlineForward(false);
    setForwardingEmail(null);
    setInlineForwardSeed(undefined);
  };

  const handlePrintEmail = (email: any) => {
    if (!email) return;
    // Remote images print only when the user's rules auto-load them for this
    // sender and account — the same decision the on-screen frame starts from.
    const html = printDocumentFor(email, paneAccountOf(useEmailStore.getState()));

    // Print via a hidden, sandboxed iframe rather than window.open — the main
    // process denies all window.open (setWindowOpenHandler → 'deny'), so the old
    // popup returned null and printing silently did nothing. The `sandbox`
    // (no allow-scripts) blocks any JS in the email HTML from running; `allow-
    // modals` permits the print dialog; `allow-same-origin` lets us reach
    // contentWindow to trigger + clean up the print.
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-same-origin allow-modals');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;';
    iframe.srcdoc = html;
    iframe.onload = () => {
      const win = iframe.contentWindow;
      if (!win) { iframe.remove(); return; }
      const cleanup = () => { if (document.body.contains(iframe)) iframe.remove(); };
      win.addEventListener('afterprint', cleanup);
      try {
        win.focus();
        win.print();
      } catch (err) {
        log.error(`print failed: ${(err as Error)?.message ?? err}`);
        cleanup();
      }
      // Fallback cleanup in case afterprint never fires (dialog dismissed oddly).
      setTimeout(cleanup, 60_000);
    };
    document.body.appendChild(iframe);
  };

  const handleDownloadEmail = async (email: any) => {
    if (!email) return;
    await saveMessage(email.id, messageAccountOf(email, paneAccountOf(useEmailStore.getState())));
  };

  const handleShowOriginal = (email: any) => {
    if (!email) return;
    setShowOriginalEmail(email);
  };

  const handleReportSpam = async (emailId: string) => {
    await moveToSpam(emailId);
  };

  // Toolbar Report-spam acts on the WHOLE open conversation (mirrors
  // Delete/Archive). The per-message menus keep calling single handleReportSpam.
  const handleReportSpamThread = () => removeWholeThread('spam');

  // Snooze/unsnooze the WHOLE open conversation.
  const handleSnoozeThread = async (snoozeUntil: number) => {
    const ids = readerIds('snooze');
    const next = options.threadOnly ? undefined : loadMailAfterOpen();
    if (!next) return snoozeEmails(ids, snoozeUntil);
    return asOwnedNow(ids, useEmailStore.getState()._accountIdFor, async () => {
      await next;
      await snoozeEmails(ids, snoozeUntil);
    });
  };
  const handleUnsnoozeThread = () => unsnoozeEmails(readerIds('unsnooze'));

  // Put a label on the open conversation, or take it off every message of it.
  // IMAP flag writes are coalesced by the OperationQueue.
  const handleSetLabelThread = async (name: string, on: boolean) => {
    for (const id of readerIds(on ? 'label' : 'unlabel')) await setEmailLabel(id, name, on);
  };

  // Move the WHOLE thread out of spam (not one message at a time). Mirrors the
  // whole-thread Delete/Archive behavior.
  const handleNotSpam = () => removeWholeThread('notspam');

  const handleRestore = async (_emailId: string) => {
    // Only the conversation's Trash members: a mixed Inbox+Trash thread must not
    // move the Inbox mail and leave Trash untouched.
    const idsToRestore = readerIds('restore');
    if (idsToRestore.length === 0) return;
    setIsRestoring(true);
    try {
      const restored = await restoreFromTrash(idsToRestore);
      const failed = idsToRestore.length - restored.length;
      if (failed > 0) {
        showActionNotice(`Could not restore ${failed} message${failed === 1 ? '' : 's'}. ${failed === 1 ? 'It remains' : 'They remain'} in Trash. ${tryAgainText(useEmailStore.getState().connectionStatus)}`);
      }
    } catch (error) {
      log.error('Restore from Trash failed:', errorDiagnostic(error));
      showActionNotice(`Could not restore the message. It remains in Trash. ${tryAgainText(useEmailStore.getState().connectionStatus)}`);
    } finally {
      setIsRestoring(false);
    }
  };

  // Open Settings → Filters with a new filter for this sender, "Skip AI
  // checks" ticked; the user picks any other action and saves.
  const handleFilterLikeThis = (email: any) => {
    const state = useEmailStore.getState();
    const draft = filterDraftFromSender(email?.fromAddress, namedAccountOf(email, paneAccountOf(state), state.activeAccountId));
    if (draft) openFilterEditor(draft);
  };

  // Main builds and opens the Translate address (no link warning: the user
  // chose the app's own command); only the text and language cross over.
  const handleTranslate = (email: any) => openTranslation(email);

  const handleDetectSignature = async (email: any) => {
    if (!email) return;

    const isHtml = email.contentType === 'html';
    if (!isHtml) {
      showActionNotice('Signature detection only works with HTML emails.');
      return;
    }

    setSignatureDetectionEmail(email);
    setSignatureDetecting(true);
    setSignatureDetectionResult(null);

    try {
      const emailBody = email.rawBody || email.cleanBody || '';
      const senderEmail = email.fromAddress;
      const result = await detectSignature(emailBody, senderEmail, email.id);
      setSignatureDetectionResult(result);
    } catch (error) {
      log.error(`signature detection failed: ${(error as Error)?.message ?? error}`);
      setSignatureDetectionResult({
        hasSignature: false,
        htmlSelector: null,
        sampleHtml: null,
        signatureText: null,
        confidence: 'low',
        fromCache: false,
      });
    } finally {
      setSignatureDetecting(false);
    }
  };

  const handleSaveSignatureSelector = async () => {
    if (!signatureDetectionEmail || !signatureDetectionResult?.htmlSelector) return;

    try {
      await (window as any).electronAPI.signatures.save({
        email: signatureDetectionEmail.fromAddress,
        htmlSelector: signatureDetectionResult.htmlSelector,
        sampleHtml: signatureDetectionResult.sampleHtml || undefined,
        emailId: signatureDetectionEmail.id,
        confidence: signatureDetectionResult.confidence,
      });
      showActionNotice('Signature selector saved.');
      setSignatureDetectionEmail(null);
      setSignatureDetectionResult(null);
    } catch (error) {
      log.error(`saving the signature selector failed: ${(error as Error)?.message ?? error}`);
      showActionNotice('Could not save the signature selector. Try again.');
    }
  };

  return {
    emails,
    selectedEmailId,
    threadEmails,
    duplicatesByEmailId,
    threadMessageTotal,
    loadingThread,
    loadingBodies,
    failedBodies,
    viewingAICategory: options.threadOnly ? null : viewingAICategory,
    aiBoxActiveTab: options.threadOnly ? null : aiBoxActiveTab,
    selectedEmail,
    displayEmail,
    latestThreadEmail,
    isStandaloneDraft,
    isRead,
    isStarred,
    isInTrash,
    isInSpam,
    date,
    senderInitials,
    avatarColor,
    attachments,
    showFullHeaders,
    setShowFullHeaders,
    expandedThreads,
    showFullContent,
    mainEmailExpanded,
    setMainEmailExpanded: showMainEmail,
    showInlineReply,
    inlineReplyMode,
    inlineReplyOpenedItself,
    setInlineReplyMode,
    replyingToEmail,
    inlineReplyDraft,
    showInlineForward,
    forwardingEmail,
    inlineForwardDraft,
    chatViewEnabled,
    chatViewActive,
    chatRules,
    firstEmail,
    firstSplit,
    standardTurns,
    aiTurns,
    polishThreadContext,
    currentUserEmail,
    showAIView,
    setShowAIView,
    showSignatures,
    showOriginalEmail,
    setShowOriginalEmail,
    signatureDetectionEmail,
    setSignatureDetectionEmail,
    signatureDetectionResult,
    setSignatureDetectionResult,
    signatureDetecting,
    isRestoring,
    handleBack,
    handleMarkRead,
    handleMarkThreadUnread,
    handleDelete,
    handleArchive,
    handleRemoveAICategory,
    handleReply,
    handleReplyAll,
    handleForward,
    handleInlineForward,
    handleCloseInlineReply,
    handleCloseInlineForward,
    handlePrintEmail,
    handleDownloadEmail,
    handleShowOriginal,
    handleReportSpam,
    handleReportSpamThread,
    handleMoveThread,
    handleCopyThread,
    handleSnoozeThread,
    handleUnsnoozeThread,
    handleSetLabelThread,
    handleNotSpam,
    handleRestore,
    handleFilterLikeThis,
    handleTranslate,
    handleDetectSignature,
    handleSaveSignatureSelector,
    handleChatViewToggle,
    toggleThread,
    toggleFullContent,
    toggleSignature,
    handleNextEmail,
    handlePreviousEmail,
    hasNextEmail,
    hasPreviousEmail,
    listPosition: place && `${place.position.toLocaleString()} of ${place.total.toLocaleString()}${place.more ? '+' : ''}`,
    markAsRead,
    deleteEmail,
    archiveEmail,
    fetchEmailBody,
    retryBody,
    markAsStarred,
  };
}
