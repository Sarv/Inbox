import type { SendFollowUpRequest } from '@sarvinbox/core';
import { mailTextPart } from '@sarvinbox/core/html-text';
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import {
  Reply,
  ReplyAll,
  ChevronDown,
  Bot,
} from 'lucide-react';
import { useState, useCallback, useRef, useEffect, useMemo } from 'react';

import { useAnswersEncrypted } from '../hooks/useAnswersEncrypted';
import { useClickAway } from '../hooks/useClickAway';
import { useCloseComposePrompt } from '../hooks/useCloseComposePrompt';
import { useComposerInstance } from '../hooks/useComposerInstance';
import { useComposerKeys } from '../hooks/useComposerKeys';
import { useDraftAutosave } from '../hooks/useDraftAutosave';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { useInlineSendingAccount } from '../hooks/useInlineSendingAccount';
import { usePgpCompose } from '../hooks/usePgpCompose';
import { useQuotedOriginal } from '../hooks/useQuotedOriginal';
import { getDefaultProvider, PolishContext } from '../services/ai-service';
import { useEmailStore } from '../store/email-store';
import { sendAsFrom } from '../store/identities';
import { recheckDraftCalendarAvailability } from '../utils/calendar-draft';
import { assembleOutgoingHtml, convertToEmailHtml } from '../utils/email-html';
import { buildReplyQuoteHtml } from '../utils/forward-quote';
import { isPendingMessageId } from '../utils/optimistic-sent';
import { addressOfEntry, recipientEntries, recipientName } from '../utils/recipient-text';
import { peopleOnMessage, replyRecipients } from '../utils/reply-recipients';
import { answeredIdOf, inReplyToOf, type ReplySource } from '../utils/reply-source';
import { replySubject } from '../utils/reply-subject';
import { askBeforeSend } from '../utils/send-check';
import { reportSendFailure } from '../utils/send-failure';

import { CalendarDraftBanner } from './assistant/CalendarDraftBanner';
import { ComposerAttachments } from './ComposerAttachments';
import { ComposeToolbar } from './ComposeToolbar';
import { useDiscardPrompt } from './DiscardConfirm';
import { quotesMessage, splitQuotedDraft } from './email-detail/utils';
import { FromAccountBar } from './FromAccountBar';
import { InlineComposerFrame } from './InlineComposerFrame';
import { PgpSendWait, useMinimizedSendWait } from './PgpSendWait';
import { PgpSendUnlockPrompt } from './PgpUnlockPrompt';
import { PolishModal } from './PolishModal';
import { QuotedOriginalNotice } from './QuotedOriginalNotice';
import { QuotedOriginalToggle } from './QuotedOriginalPreview';
import { RecipientRow } from './RecipientRow';
import { ReplyAddressNotice } from './ReplyAddressNotice';
import { RichTextEditor } from './RichTextEditor';
import { SelectionPolishMenu } from './SelectionPolishMenu';
import { SignaturePreview } from './SignaturePreview';
import { SmtpNotConfiguredBanner } from './SmtpNotConfiguredBanner';
import { useCompose, AttachmentFile, ComposeDraft } from './useCompose';

interface InlineReplyDraft extends ComposeDraft {
  to: string;
  cc: string;
  htmlContent: string;
  attachments: AttachmentFile[];
  isAIDraft?: boolean;
  aiReasoning?: string;
  agentDecisionId?: string;
  /** Message-id of the existing draft opened into this editor — so autosave
   *  edits it in place and discard removes exactly it (not sibling drafts). */
  draftMessageId?: string;
  /** The message this goes on with, when it was already being written (Undo). */
  composeId?: string;
  /** Restored by Undo send: content is newer than the saved draft. */
  unsaved?: boolean;
}

interface InlineReplyProps {
  replyToEmail: ReplySource;
  mode: 'reply' | 'replyAll';
  /**
   * Called when the inline reply closes. `dismissed=true` means the user
   * discarded it; `kept=true` that its text stays in Drafts to be finished
   * later; neither that it was sent. Consumers can use this to differentiate
   * session-level "don't show this again" from normal teardown.
   */
  onClose: (opts?: { dismissed?: boolean; kept?: boolean }) => void;
  onModeChange: (mode: 'reply' | 'replyAll') => void;
  embedded?: boolean; // If true, don't show outer border (when inside thread)
  /** The reader showed it with the conversation, for its saved draft: the cursor stays where the user has it. */
  openedItself?: boolean;
  draft?: InlineReplyDraft; // Restored draft from undo send
  /**
   * Plain-text transcript of the whole thread (buildPolishThreadContext).
   * When provided, AI polish grounds the rewrite in the full conversation
   * instead of just the single email being replied to.
   */
  threadContext?: string;
}

/** One instance per message it answers and per draft handed to it (useComposerInstance). */
export function InlineReply(props: InlineReplyProps) {
  return <InlineReplyComposer key={useComposerInstance(props.replyToEmail.id, props.draft)} {...props} />;
}

function InlineReplyComposer({ replyToEmail: answered, mode, onClose, onModeChange, embedded = false, openedItself = false, draft, threadContext }: InlineReplyProps) {
  const { imapConfig } = useEmailStore();
  // A message sent a moment ago gets its real Message-ID only once it is in the
  // Outbox: its row in the open conversation has it then.
  const namedSince = useEmailStore((s) =>
    (isPendingMessageId(answered.messageId) ? s.threadEmails?.find((email) => email.id === answered.id)?.messageId : undefined));
  const replyToEmail = useMemo(() => (namedSince ? { ...answered, messageId: namedSince } : answered), [answered, namedSince]);
  // From-account applies ONLY when replying from the unified "All Inboxes" view.
  // The replied mail loaded via the thread has no accountId (only merged rows
  // do), so the reliable source is the store's viewAccountId — set when a unified
  // mail is opened, and null for normal account-inbox opens (→ no From bar,
  // active-account send).
  // Show the From bar ONLY in All Inboxes AND when the mail is from a DIFFERENT
  // account than the active one (replying to your own active-account mail needs
  // no bar). Send-as still uses replyAccountId regardless, so sends stay correct.
  const {
    accountId: replyAccountId, fromAccount, accounts, activeAccountId, viewAccountId, isUnifiedView, sendingEmail,
  } = useInlineSendingAccount(replyToEmail as { accountId?: string });

  const sendingAccount = accounts.find(account => account.id === (replyAccountId ?? activeAccountId));
  // A named secondary owner must never borrow the active mailbox's identity.
  // Keep the username fallback for legacy single-account state without an
  // explicit mail owner; modern accounts use their primary address + aliases.
  const ownEmail = sendingAccount?.email || sendingEmail || (!replyAccountId ? imapConfig?.username || '' : '');
  const ownIdentities = sendingAccount?.identities;

  const [showRecipientFields, setShowRecipientFields] = useState(false);
  const everybody = useMemo(() => peopleOnMessage(replyToEmail, ownEmail, ownIdentities), [replyToEmail, ownEmail, ownIdentities]);

  const {
    to, setTo, pendingTo, setPendingTo,
    cc, setCc, pendingCc, setPendingCc,
    bcc, setBcc, pendingBcc, setPendingBcc,
    showBcc, setShowBcc,
    subject, setSubject,
    htmlBody,
    plainBody, setBody,
    attachments,
    sending, setSending,
    showPolishModal, setShowPolishModal,
    polishMode, setPolishMode,
    selectedText,
    contextMenuPlacement,
    contextMenuRef,
    handleSelectionContextMenu,
    polishSelection,
    handleEditorChange,
    recipients,
    mentions,
    addressAnew,
    sendProblem,
    showSendProblem,
    readyToSend,
    handleAttach,
    attachPictures,
    attachNotice,
    removeAttachment,
    getSignature,
    sendEmail
  } = useCompose({
    // This box shows no subject field, so a draft handed over without one
    // (Undo, an AI proposal) would go out with an empty subject, unseen.
    initialDraft: draft && { ...draft, subject: draft.subject?.trim() ? draft.subject : replySubject(replyToEmail.subject) },
    peopleOnMessage: everybody,
    // The To row is folded away here: the user has to see who gets the mail now.
    onMentionAdded: () => setShowRecipientFields(true),
  });

  // This box has no alias picker, but a draft written as an alias (in the popup)
  // goes on as that alias.
  const resolvedFrom = sendAsFrom(sendingAccount?.email, draft?.from, sendingAccount?.identities);

  const answersEncrypted = useAnswersEncrypted(replyToEmail);
  // OpenPGP over the same recipient list the send uses, so the lock speaks for who actually gets the mail.
  // A draft saved encrypted reopens encrypted, as a reply to encrypted mail does.
  const pgp = usePgpCompose(
    resolvedFrom ?? sendingEmail,
    [...recipients.to, ...recipients.cc, ...recipients.bcc],
    answersEncrypted || draft?.pgpEncrypted === true,
    draft?.pgpChoice ?? draft?.pgpUnlock,
  );

  // The message this answers, opened first when it is encrypted: its row holds only a placeholder.
  const source = useMemo(() => ({ ...replyToEmail, accountId: replyToEmail.accountId ?? replyAccountId }), [replyToEmail, replyAccountId]);
  const quoted = useQuotedOriginal(source);
  // A draft from a phone or another mail app brings the message along in its
  // text, where the user may have answered between the lines: it stays as it is,
  // and the message is not quoted a second time.
  const draftQuotes = useMemo(() => quotesMessage(draft?.htmlContent ?? ''), [draft?.htmlContent]);
  const quotedHtml = useMemo(() => (quoted.message && !draftQuotes ? buildReplyQuoteHtml(quoted.message, true) : ''), [quoted.message, draftQuotes]);
  // The answer can go without a message that does not open, but not before that is known.
  const blocked = quoted.status === 'opening';
  // The words of an encrypted message, about to go on in the clear without the user having said so.
  const exposesEncrypted = quoted.encrypted && (draftQuotes || quotedHtml !== '') && !pgp.state.encrypt && !pgp.plainChosen;
  // Reopened after main refused the send for a locked signing key: ask for the passphrase.
  const [unlockPrompt, setUnlockPrompt] = useState(() => !!draft?.pgpUnlock);

  // Armed by the toolbar bell; recorded by the main process once the send succeeds.
  const [followUp, setFollowUp] = useState<SendFollowUpRequest | null>(draft?.followUp ?? null);

  // Auto-save draft to IMAP
  const { composeId, markDiscarded, markSent, closeAction, saveChosen } = useDraftAutosave({
    composeId: draft?.composeId,
    to,
    cc,
    bcc,
    subject,
    body: plainBody,
    htmlBody,
    // Use the parent's REAL Message-ID (not the internal row id) so the appended
    // IMAP draft carries a valid In-Reply-To/References and the server threads it
    // under this conversation — otherwise it comes back on sync as a standalone
    // email with a fresh thread_id (an orphaned, ever-respawning draft).
    inReplyTo: answeredIdOf(replyToEmail),
    threadId: (replyToEmail as any).threadId,
    initialDraftMessageId: draft?.draftMessageId,
    initialDraftUnsaved: draft?.unsaved,
    // Owning account — routes save/delete to the correct per-account DB + engine.
    accountId: replyAccountId,
    attachments,
    encrypt: pgp.state.encrypt,
    meantEncrypted: pgp.state.meantEncrypted,
    initialDraftEncrypted: draft?.pgpEncrypted,
    calendarAvailability: draft?.calendarAvailability,
    unsent: { mode, inline: true, from: resolvedFrom, sourceEmailId: replyToEmail.id, pgpChoice: pgp.choice, followUp: followUp ?? undefined, pendingTo, pendingCc, pendingBcc },
  });

  const [showDropdown, setShowDropdown] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const minimizedSendWait = useMinimizedSendWait(pgp.waiting, () => setIsMinimized(false));
  const dropdownRef = useRef<HTMLDivElement>(null);
  const closeDropdown = useCallback(() => setShowDropdown(false), []);
  useClickAway(dropdownRef, showDropdown, closeDropdown);
  useEscapeToClose(showDropdown, closeDropdown);

  const hasAIProvider = !!getDefaultProvider();

  // The user's own words, and what a reopened draft quotes below them.
  const written = useMemo(() => (draftQuotes ? splitQuotedDraft(htmlBody) : { note: htmlBody, quote: '' }), [draftQuotes, htmlBody]);

  const recipientTargetKey = JSON.stringify([replyAccountId ?? activeAccountId, replyToEmail.id, mode]);

  // A target/mode change initializes recipients once. Account or connection
  // refreshes must not overwrite manually edited/restored To/Cc/subject fields.
  const initializedRecipients = useRef<string | null>(null);
  const draftUsedRef = useRef(!!draft);
  useEffect(() => {
    if (initializedRecipients.current === recipientTargetKey) return;
    initializedRecipients.current = recipientTargetKey;
    if (draftUsedRef.current) {
      draftUsedRef.current = false;
      return;
    }
    // Somebody the text mentions still gets the mail, and the user has to see that.
    if (addressAnew(replyRecipients(replyToEmail, mode, ownEmail, ownIdentities), written.note)) setShowRecipientFields(true);
    setSubject(replySubject(replyToEmail.subject));
  }, [recipientTargetKey, replyToEmail, mode, ownEmail, ownIdentities, written, addressAnew, setSubject]);

  // Parse recipients for display
  const toEmails = recipientEntries(to);
  const ccEmails = recipientEntries(cc);
  // By who gets it: a reopened draft to one person is no "Reply All", whatever it is called.
  const ReplyIcon = mode === 'replyAll' && toEmails.length + ccEmails.length > 1 ? ReplyAll : Reply;

  // The signature is kept OUT of the TipTap editor (its schema flattens tables/
  // flex) — captured once here and appended verbatim on send + shown in the
  // preview below, so it renders exactly as designed.
  // Signature resolves from the SENDING account (per-account signatures) — reply
  // from Gmail uses Gmail's signature, etc. Falls back to the global default.
  // Signature resolves from the SEND-AS account (replyAccountId), not the
  // display-gated fromAccount, so it's right even when the bar is hidden.
  const signatureHtml = useMemo(() => getSignature('reply', replyAccountId), [replyAccountId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Restore a saved draft into the editor (signature stays separate).
  useEffect(() => {
    if (draft?.htmlContent) {
      setBody(draft.htmlContent);
    }
  }, []);

  // Override handleSend for inline specifically
  const handleSend = async () => {
    if (sending || blocked || !readyToSend(focusField)) return;
    // Encryption was asked for but nothing can carry it now (an address with
    // no key, defaults not loaded): never let it go out in the clear.
    if (pgp.state.downgrade) {
      reportSendFailure(new Error(PGP_FAILURE_MESSAGE), composeId);
      return;
    }
    const { to: finalTo, cc: finalCc, bcc: finalBcc } = recipients;

    const goAhead = await askBeforeSend({ subject, body: plainBody, attachments, subjectIsOwn: false, exposesEncrypted });
    if (!goAhead) return;

    setSending(true);
    try {
      await recheckDraftCalendarAvailability(draft?.calendarAvailability, plainBody);
      // Convert user's TipTap HTML to email-friendly format with inline styles
      const fullHtml = assembleOutgoingHtml(convertToEmailHtml(written.note), signatureHtml, `${convertToEmailHtml(written.quote)}${quotedHtml}`);

      // Do NOT delete the draft here — keep it until the send is durably
      // persisted (the store removes it via draftCleanup on commit). markSent
      // stops the autosave churn without leaving a window where the mail exists
      // only in memory (the crash-loses-the-email fix).
      const ownedDraftId = markSent();

      // Resolve linked agent proposal as "approved" when user sent the AI draft
      if (draft?.agentDecisionId) {
        try {
          await (window.electronAPI.agent as any).resolveProposal(draft.agentDecisionId, true, 'reply');
        } catch {}
      }

      onClose({ dismissed: false });

      await sendEmail({
        to: finalTo,
        cc: finalCc.length > 0 ? finalCc : undefined,
        bcc: finalBcc.length > 0 ? finalBcc : undefined,
        subject,
        body: mailTextPart(fullHtml),
        htmlBody: fullHtml,
        // In-Reply-To MUST be the parent's real RFC Message-ID (wrapped in
        // angle brackets), NOT the internal row id. The row id produced a
        // malformed In-Reply-To header (breaking threading in the recipient's
        // client) and — critically — defeated markThreadRepliesAnswered on the
        // main side (it looks the parent up BY message-id), so the thread's
        // pending reply-proposal was never resolved and the pipeline could
        // re-draft the very reply the user just sent. Mirrors the draft-save
        // and auto-send paths, which already use the Message-ID.
        inReplyTo: inReplyToOf(replyToEmail),
        kind: 'reply',
        // Send AS the account that owns this mail (unified "All Inboxes" replies).
        accountId: replyAccountId,
        from: resolvedFrom,
        followUp: followUp ?? undefined,
        pgp: pgp.state.request,
        attachments: attachments.map((a: AttachmentFile) => ({ ...a, filename: a.filename || 'attachment' })) as any,
        draftCleanup: {
          threadId: (replyToEmail as any).threadId,
          messageId: ownedDraftId ?? draft?.draftMessageId,
          composeId,
          accountId: replyAccountId,
        },
        draft: {
          to: finalTo.join(', '),
          cc: finalCc.join(', '),
          bcc: finalBcc.join(', '),
          subject,
          htmlContent: htmlBody,
          attachments,
          replyToEmail,
          mode,
          isInline: true,
          draftMessageId: ownedDraftId ?? draft?.draftMessageId,
          composeId,
          threadId: (replyToEmail as any).threadId,
          accountId: replyAccountId,
          unsaved: true,
          calendarAvailability: draft?.calendarAvailability,
          from: resolvedFrom,
          pgpChoice: pgp.choice,
          followUp: followUp ?? undefined,
        },
      });
    } catch (error) {
      reportSendFailure(error, composeId);
    } finally {
      setSending(false);
    }
  };

  // Dismiss the inline reply. When dismissing an AI-drafted reply, resolve
  // the linked agent proposal as rejected so it won't auto-reopen next time
  // the thread is viewed. Also delete any saved draft (IMAP + local mirror row)
  // so "discard" truly removes it — otherwise the unmount effect would
  // auto-save the current content back, or a preset AI draft would reappear
  // on next open.
  const handleDismiss = () => {
    if (draft?.agentDecisionId) {
      try {
        (window.electronAPI.agent as any).resolveProposal(draft.agentDecisionId, false, 'dismissed');
      } catch {}
    }
    // Optimistic discard: markDiscarded() blocks the unmount re-save and returns
    // the draft's current message-id; discardDraft() removes it from every view
    // INSTANTLY, deletes it on the server in the background, and restores it if
    // that fails. onClose then tears down the compose box (and navigates back to
    // the listing for a standalone draft) with no waiting on IMAP.
    const messageId = markDiscarded() || draft?.draftMessageId;
    (window.electronAPI as any).drafts?.debug?.('InlineReply.handleDismiss', {
      messageId,
      draftMessageId: draft?.draftMessageId,
      replyAccountId,
      threadId: (replyToEmail as any).threadId,
      isUnifiedView,
      viewAccountId,
      activeAccountId,
    });
    if (messageId) {
      useEmailStore.getState().discardDraft(messageId, (replyToEmail as any).threadId, replyAccountId);
    }
    onClose({ dismissed: true });
  };

  const { requestDiscard, closeDiscardPrompt, discardPrompt } = useDiscardPrompt({
    hasWork: () => closeAction() !== 'discard',
    onDiscard: handleDismiss,
  });

  // X / Escape: ask whether to keep the reply in Drafts or discard it. Saving is
  // just closing — the autosave's unmount save writes the draft.
  const { requestClose, isAsking, closePromptDialog } = useCloseComposePrompt({
    closeAction,
    saveChosen,
    onSave: () => onClose({ kept: true }),
    onDiscard: handleDismiss,
  });

  // The keyboard of THIS composer, only while the cursor is inside it.
  const { rootRef, send, focusField, focusEditor, focusEditorIfFree } = useComposerKeys({
    minimized: isMinimized,
    sending,
    isAsking,
    closeOverlay: showPolishModal ? () => setShowPolishModal(false) : closeDiscardPrompt,
    beforeSend: () => !blocked && readyToSend(focusField) && pgp.settled(),
    onSend: handleSend,
    onClose: () => void requestClose(),
    onShowTo: () => setShowRecipientFields(true),
    onShowCc: () => setShowRecipientFields(true),
    onShowBcc: () => setShowBcc(true),
  });

  // The cursor starts in the text, unless it is in another composer. Never in a
  // box that opened by itself: the reader goes on to such a conversation after a
  // delete, and the u that was to take it back was typed into the reply.
  useEffect(() => {
    if (openedItself) return;
    const timer = setTimeout(focusEditorIfFree, 100);
    return () => clearTimeout(timer);
  }, [openedItself, focusEditorIfFree]);

  const getPolishContext = (polishType: 'full' | 'selection'): PolishContext => ({
    mode: mode === 'reply' ? 'reply' : 'replyAll',
    polishMode: polishType,
    subject: subject || undefined,
    recipient: toEmails[0] || undefined,
    fullBody: plainBody || undefined,
    draftHtml: htmlBody,
    selectedText: polishType === 'selection' ? selectedText : undefined,
    // Whole-thread transcript (preferred). emailTrail stays as the legacy
    // fallback for render sites that don't pass threadContext.
    threadContext: threadContext || undefined,
    emailTrail: replyToEmail.cleanBody || undefined,
  });

  const handlePolishAccept = (result: { subject?: string; body: string }) => {
    if (polishMode === 'selection' && selectedText) {
      const escapedSelected = selectedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const newHtml = htmlBody.replace(new RegExp(escapedSelected, 'g'), result.body);
      setBody(newHtml);
    } else {
      setBody(result.body);
    }
  };

  return (
    <InlineComposerFrame
      rootRef={rootRef}
      embedded={embedded}
      minimized={isMinimized}
      icon={<ReplyIcon className="h-4 w-4" />}
      barText={minimizedSendWait ?? `${mode === 'reply' ? 'Reply to' : 'Reply all to'} ${replyToEmail.fromName || replyToEmail.fromAddress}`}
      title={(
        <div className="relative min-w-0" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setShowDropdown(!showDropdown)}
            aria-expanded={showDropdown}
            className="flex items-center gap-2 text-sm hover:bg-accent px-2 py-1 rounded transition-colors max-w-full"
          >
            <ReplyIcon className="h-4 w-4 flex-shrink-0" />
            <span className="font-medium truncate">
              {toEmails.length > 0 ? recipientName(toEmails[0]) ?? addressOfEntry(toEmails[0]) : replyToEmail.fromAddress}
              {toEmails.length > 1 && (
                <span className="text-muted-foreground font-normal ml-1">
                  +{toEmails.length - 1}
                </span>
              )}
            </span>
            <ChevronDown className="h-3 w-3 text-muted-foreground flex-shrink-0" />
          </button>

          {showDropdown && (
            <div className="absolute top-full left-0 mt-1 bg-card border border-border rounded-lg shadow-xl py-1 z-50 min-w-[150px]">
              <button
                type="button"
                onClick={() => { onModeChange('reply'); setShowDropdown(false); }}
                className={`flex items-center gap-2 w-full px-3 py-2 text-sm hover:bg-accent transition-colors ${mode === 'reply' ? 'bg-accent/50' : ''}`}
              >
                <Reply className="h-4 w-4" />
                Reply
              </button>
              <button
                type="button"
                onClick={() => { onModeChange('replyAll'); setShowDropdown(false); }}
                className={`flex items-center gap-2 w-full px-3 py-2 text-sm hover:bg-accent transition-colors ${mode === 'replyAll' ? 'bg-accent/50' : ''}`}
              >
                <ReplyAll className="h-4 w-4" />
                Reply All
              </button>
              <div className="border-t border-border my-1" />
              <button
                type="button"
                onClick={() => {
                  setShowDropdown(false);
                  if (showRecipientFields) setShowRecipientFields(false);
                  else focusField('to');
                }}
                className="flex items-center gap-2 w-full px-3 py-2 text-sm hover:bg-accent transition-colors"
              >
                {showRecipientFields ? 'Hide Recipients' : 'Edit Recipients'}
              </button>
            </div>
          )}
        </div>
      )}
      onMinimize={() => setIsMinimized(true)}
      onExpand={() => { setIsMinimized(false); requestAnimationFrame(focusEditor); }}
      onClose={() => void requestClose()}
      questions={<>{closePromptDialog}{discardPrompt}</>}
    >
      {/* From: which account this reply is sent AS when it is not the active one, so the
          user never sends from the wrong mailbox, and always the name recipients see. */}
      {sendingAccount && <FromAccountBar account={sendingAccount} accounts={accounts} alias={resolvedFrom} nameOnly={!fromAccount && !resolvedFrom} />}
      <ReplyAddressNotice message={replyToEmail} to={to} />

      {/* Sending not set up — message will queue in the Outbox */}
      <SmtpNotConfiguredBanner />
      {unlockPrompt && <PgpSendUnlockPrompt fromEmail={resolvedFrom ?? sendingEmail} onUnlocked={() => setUnlockPrompt(false)} />}
      <PgpSendWait pgp={pgp} onKeepWaiting={focusEditor} />
      <QuotedOriginalNotice quoted={quoted} forward={false} />

      {/* AI Drafted notice */}
      {draft?.isAIDraft && (
        <div className="flex items-start gap-2 px-3 py-2 bg-violet-500/5 border-b border-violet-500/20 text-xs">
          <Bot className="h-3.5 w-3.5 text-violet-500 flex-shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1">
            <span className="font-medium text-violet-600 dark:text-violet-400">AI drafted</span>
            <span className="text-muted-foreground ml-1.5">
              Review, edit, and send — or discard to dismiss.
            </span>
            {draft.aiReasoning && (
              <div className="text-muted-foreground mt-0.5 italic truncate">
                {draft.aiReasoning}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Editable recipient fields */}
      {showRecipientFields && (
        <>
          <RecipientRow field="to" value={to} onChange={setTo} onPendingChange={setPendingTo} onTabOut={() => focusField('cc')} />
          <RecipientRow field="cc" value={cc} onChange={setCc} onPendingChange={setPendingCc} onTabOut={focusEditor} />
        </>
      )}

      {/* Cc summary when recipient fields are hidden */}
      {!showRecipientFields && ccEmails.length > 0 && (
        <button
          type="button"
          onClick={() => focusField('to')}
          className="w-full px-3 py-2 text-xs text-muted-foreground border-b border-border bg-muted/10 text-left hover:bg-muted/20 transition-colors"
        >
          <span className="font-medium">Cc:</span> {ccEmails.join(', ')}
        </button>
      )}

      {/* Bcc people are never folded away: the user must see who else gets it. */}
      {showBcc && <RecipientRow field="bcc" value={bcc} onChange={setBcc} onPendingChange={setPendingBcc} onTabOut={focusEditor} />}

      <CalendarDraftBanner proposal={draft?.calendarAvailability} body={plainBody} />
      {/* Editor Area */}
      <div className="min-h-[150px]" onContextMenu={(e) => handleSelectionContextMenu(e, hasAIProvider)}>
        <RichTextEditor
          content={htmlBody}
          onChange={handleEditorChange}
          onPictures={(files) => { void attachPictures(files); }}
          mentions={mentions}
          cursorAtEnd={!!draft}
          placeholder="Write your reply..."
          className="border-0 rounded-none"
        />
      </div>

      {signatureHtml && written.quote && (
        <p className="px-3 pt-2 text-xs text-muted-foreground">Your signature goes above the quoted message.</p>
      )}
      <SignaturePreview html={signatureHtml} />
      {quoted.message && quotedHtml && <QuotedOriginalToggle html={quotedHtml} original={quoted.message} />}

      {/* Footer with Send and actions */}
      <ComposeToolbar
        sending={sending}
        sendBlocked={blocked || !!pgp.waiting}
        hasAIProvider={hasAIProvider}
        plainBody={plainBody}
        sendProblem={sendProblem}
        showSendProblem={showSendProblem}
        onSend={() => { void send(); }}
        onAttach={handleAttach}
        onPolish={() => {
          setPolishMode('full');
          setShowPolishModal(true);
        }}
        onDiscard={requestDiscard}
        isInline={true}
        followUp={followUp}
        onFollowUpChange={(value) => { setFollowUp(value); focusEditor(); }}
        pgp={pgp}
      />

      <ComposerAttachments files={attachments} notice={attachNotice} onRemove={removeAttachment} />

      {/* Polish Modal */}
      {showPolishModal && (
        <PolishModal
          originalText={polishMode === 'selection' ? selectedText : plainBody}
          originalSubject={subject}
          context={getPolishContext(polishMode)}
          onAccept={handlePolishAccept}
          onClose={() => setShowPolishModal(false)}
        />
      )}

      {/* The right-click menu over a selection */}
      {contextMenuPlacement && (
        <SelectionPolishMenu
          menuRef={contextMenuRef}
          placement={contextMenuPlacement}
          onPolish={polishSelection}
        />
      )}
    </InlineComposerFrame>
  );
}
