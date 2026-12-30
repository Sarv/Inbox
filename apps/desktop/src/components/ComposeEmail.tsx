import type { SendFollowUpRequest } from '@sarvinbox/core';
import { mailTextPart } from '@sarvinbox/core/html-text';
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import {
  X,
  Maximize2,
  Minimize2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { useState, useEffect, useEffectEvent, useMemo } from 'react';

import { useAnswersEncrypted } from '../hooks/useAnswersEncrypted';
import { useCloseComposePrompt } from '../hooks/useCloseComposePrompt';
import { composerHasCursor, useComposerKeys } from '../hooks/useComposerKeys';
import { useDraftAutosave } from '../hooks/useDraftAutosave';
import { useForwardAttachments } from '../hooks/useForwardAttachments';
import { usePgpCompose } from '../hooks/usePgpCompose';
import { useQuotedOriginal } from '../hooks/useQuotedOriginal';
import { getDefaultProvider, PolishContext } from '../services/ai-service';
import { useEmailStore } from '../store/email-store';
import { accountDisplayLabel } from '../store/helpers';
import { normalizeIdentities, sendAsFrom } from '../store/identities';
import { readAppSettings } from '../utils/app-settings';
import { recheckDraftCalendarAvailability } from '../utils/calendar-draft';
import { assembleOutgoingHtml, convertToEmailHtml } from '../utils/email-html';
import { buildForwardQuoteHtml, buildReplyQuoteHtml, composeForwardDraft, forwardSubject, splitForwardDraft } from '../utils/forward-quote';
import { answerForPopupDrafts } from '../utils/popup-draft';
import { peopleOnMessage, replyRecipients } from '../utils/reply-recipients';
import { answeredIdOf, inReplyToOf } from '../utils/reply-source';
import { replySubject } from '../utils/reply-subject';
import { textToParagraphsHtml } from '../utils/saved-draft-content';
import { askBeforeSend } from '../utils/send-check';
import { reportSendFailure } from '../utils/send-failure';

import { CalendarDraftBanner } from './assistant/CalendarDraftBanner';
import { ComposerAttachments } from './ComposerAttachments';
import { ComposeToolbar } from './ComposeToolbar';
import { useDiscardPrompt } from './DiscardConfirm';
import { ForwardAttachmentStatus } from './ForwardAttachmentStatus';
import { PgpSendWait, useMinimizedSendWait } from './PgpSendWait';
import { PgpSendUnlockPrompt } from './PgpUnlockPrompt';
import { PolishModal } from './PolishModal';
import { QuotedOriginalNotice } from './QuotedOriginalNotice';
import { QuotedOriginalPreview } from './QuotedOriginalPreview';
import { RecipientRow } from './RecipientRow';
import { ReplyAddressNotice } from './ReplyAddressNotice';
import { EMPTY_EDITOR_HTML, RichTextEditor } from './RichTextEditor';
import { SelectionPolishMenu } from './SelectionPolishMenu';
import { SenderNameLine } from './SenderNameLine';
import { SignaturePreview } from './SignaturePreview';
import { SmtpNotConfiguredBanner } from './SmtpNotConfiguredBanner';
import { IconButton } from './Tooltip';
import { useCompose } from './useCompose';

interface ComposeEmailProps {
  mode: 'new' | 'reply' | 'replyAll' | 'forward';
  replyToEmail?: {
    id: string;
    subject: string;
    fromAddress: string;
    fromName: string | null;
    toAddress: string;
    ccAddress: string | null;
    date: number;
    cleanBody: string | null;
    /** The body as it came: HTML, or text when `contentType` says so. */
    rawBody: string | null;
    contentType?: string | null;
    /** 'encrypted' keeps the reply encrypted by default. */
    pgpStatus?: 'encrypted' | 'signed' | null;
    hasAttachments?: boolean;
    attachmentNames?: string | null;
    attachmentSizes?: string | null;
    accountId?: string;
    /** The answered message's Message-ID and conversation, handed over by whoever opened the popup. */
    messageId?: string;
    threadId?: string;
  };
  draft?: any; // To restore draft on Undo
  /** AI-drafted reply body (plain text) — prefilled when agent suggests reply */
  draftBody?: string;
  /** Nobody asked for it: the reader went on to its draft. The cursor stays where the user has it. */
  openedItself?: boolean;
  onClose: () => void;
}

const MINIMIZED_BUTTON = 'hover:bg-primary-foreground/20 rounded';

/**
 * The popup composer: one instance per compose request (`compose.id`). A new
 * request while one is open unmounts it, and the unmount save keeps its text as
 * a draft; the next message starts from its own state, never from this one's.
 */
export function ComposeEmail(props: ComposeEmailProps) {
  const requestId = useEmailStore((s) => s.compose?.id);
  return <PopupComposer key={requestId} {...props} />;
}

function PopupComposer({ mode, replyToEmail, draft: givenDraft, draftBody, openedItself = false, onClose }: ComposeEmailProps) {
  const isReply = mode === 'reply' || mode === 'replyAll';
  const { imapConfig } = useEmailStore();
  // Read once. The store's draft can change under an open composer (an inline
  // reply's Undo), and Send and Discard would then clean up another message.
  const [draft] = useState(givenDraft);
  const accounts = useEmailStore((s) => s.accounts);
  const activeAccountId = useEmailStore((s) => s.activeAccountId);
  // The stored row of the message being answered, for what whoever opened the popup
  // left out. Without its Message-ID and conversation a reply is a loose message,
  // here and at its recipient, instead of part of the conversation it answers.
  // Looked up as the composer opens: the list may show another folder later.
  const answeredNow = useEmailStore((s) =>
    isReply && replyToEmail ? [...(s.threadEmails ?? []), ...(s.emails ?? [])].find((email) => email.id === replyToEmail.id) : undefined);
  const [answered] = useState(answeredNow);
  const answeredMessage = isReply && replyToEmail ? {
    ...answered, ...replyToEmail,
    messageId: replyToEmail.messageId ?? answered?.messageId ?? undefined,
    threadId: replyToEmail.threadId ?? answered?.threadId ?? undefined,
  } : null;
  // The account this message goes out from, fixed when the composer opens: the
  // draft's own, the answered mail's, otherwise the one active at that moment.
  // Switching account while writing must not re-address the message.
  const [composeAccountId] = useState<string | undefined>(() =>
    (draft?.accountId as string | undefined)
      ?? (mode !== 'new' ? replyToEmail?.accountId : undefined)
      ?? activeAccountId ?? undefined);
  // Its identities feed the "From" picker (send-as an alias WITHIN that account).
  const sendingAccount = accounts.find((a) => a.id === composeAccountId) ?? null;
  const identities = sendingAccount ? normalizeIdentities(sendingAccount.email, sendingAccount.identities) : [];
  const canPickIdentity = identities.length > 1;
  // Chosen From header (undefined = the account's own address / default). Resolved
  // through sendAsFrom on send so a stale/unknown value can never spoof an alias.
  // A composer reopened by Undo send, or after a send refused for a locked
  // key, starts on the alias it had: on the primary instead, it would sign —
  // and encrypt, or not — as another identity.
  const [fromIdentity, setFromIdentity] = useState<string | undefined>(draft?.from);
  const resolvedFrom = sendingAccount ? sendAsFrom(sendingAccount.email, fromIdentity, sendingAccount.identities) : undefined;
  const fromBar = sendingAccount ? (
    <div className="px-4 py-1.5 border-b border-border">
      {/* The account, as soon as there is anything to tell apart: several accounts, or an alias. */}
      {(accounts.length > 1 || canPickIdentity) && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>From:</span>
          {accounts.length > 1 && (
            <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: sendingAccount.color ?? '#2563eb' }} />
          )}
          {canPickIdentity ? (
            <select
              aria-label="Send as"
              className="bg-transparent font-medium text-foreground truncate outline-none cursor-pointer max-w-full"
              value={resolvedFrom ?? sendingAccount.email}
              onChange={(e) => setFromIdentity(e.target.value)}
            >
              {identities.map((identity) => (
                <option key={identity} value={identity}>{identity}</option>
              ))}
            </select>
          ) : (
            <span className="font-medium text-foreground truncate">{accountDisplayLabel(accounts, sendingAccount.id)}</span>
          )}
        </div>
      )}
      <SenderNameLine address={resolvedFrom ?? sendingAccount.email} accountName={sendingAccount.name} fullName={readAppSettings().profileName} />
    </div>
  ) : null;

  // Not ours: the sending account's address and aliases, whichever account is
  // active. The login name stands in only while no account is known.
  const ownEmail = sendingAccount?.email ?? (composeAccountId ? '' : imapConfig?.username ?? '');
  const [everybody] = useState(() => (answeredMessage ? peopleOnMessage(answeredMessage, ownEmail, sendingAccount?.identities) : []));

  const {
    to, setTo, pendingTo, setPendingTo,
    cc, setCc, pendingCc, setPendingCc,
    bcc, setBcc, pendingBcc, setPendingBcc,
    subject, setSubject,
    htmlBody, setHtmlBody,
    plainBody, setBody,
    attachments, setAttachments,
    sending, setSending,
    showCc, setShowCc,
    showBcc, setShowBcc,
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
    initialDraft: draft,
    isForward: mode === 'forward',
    peopleOnMessage: everybody,
  });
  // The message this one answers or passes on, opened first when it is encrypted.
  const source = useMemo(
    () => (mode !== 'new' && replyToEmail ? { ...replyToEmail, accountId: replyToEmail.accountId ?? composeAccountId } : undefined),
    [mode, replyToEmail, composeAccountId],
  );
  const quoted = useQuotedOriginal(source);
  // From the message itself, not filled in as the composer opens: a reply or a
  // forward reopened by Undo went out without what it quotes.
  const quotedHtml = useMemo(() => {
    if (!quoted.message) return '';
    return mode === 'forward' ? buildForwardQuoteHtml(quoted.message) : buildReplyQuoteHtml(quoted.message);
  }, [mode, quoted.message]);
  const forwardAttachments = useForwardAttachments({
    source: mode === 'forward' ? source : undefined,
    restoredDraft: !!draft,
    opening: quoted.attempt,
    setAttachments,
  });
  // An answer can go without a message that does not open; a forward would be empty.
  const blocked = forwardAttachments.blocked || (mode === 'forward' ? quoted.status !== 'ready' : quoted.status === 'opening');

  const answersEncrypted = useAnswersEncrypted(mode === 'new' ? null : replyToEmail);
  // OpenPGP over the same recipient list the send uses, so the lock speaks for who actually gets the mail.
  // A draft saved encrypted reopens encrypted, as a reply to encrypted mail does.
  const pgp = usePgpCompose(
    resolvedFrom ?? sendingAccount?.email,
    [...recipients.to, ...recipients.cc, ...recipients.bcc],
    answersEncrypted || draft?.pgpEncrypted === true,
    draft?.pgpChoice ?? draft?.pgpUnlock,
  );
  // The words of an encrypted message, about to go on in the clear without the user having said so.
  const exposesEncrypted = quoted.encrypted && quotedHtml !== '' && !pgp.state.encrypt && !pgp.plainChosen;
  // Reopened after main refused the send for a locked signing key: ask for the passphrase.
  const [unlockPrompt, setUnlockPrompt] = useState(() => !!draft?.pgpUnlock);

  const [readReceipt, setReadReceipt] = useState<boolean>(draft?.readReceipt === true);
  // Armed by the toolbar bell; recorded by the main process once the send succeeds.
  const [followUp, setFollowUp] = useState<SendFollowUpRequest | null>(draft?.followUp ?? null);

  // Auto-save draft to IMAP. When EDITING an existing standalone draft (opened
  // from the Drafts list), thread the draft's own thread/message-id/account so it
  // replaces + deletes the right row instead of spawning a new one.
  const { composeId, markDiscarded, markSent, closeAction, saveChosen, holdsDraft } = useDraftAutosave({
    composeId: draft?.composeId,
    to,
    cc,
    bcc,
    subject,
    body: plainBody,
    htmlBody,
    // A forward is a message of its own (as in InlineForward): kept in the
    // conversation, it would reopen as a reply. Its draft carries the original.
    inReplyTo: answeredMessage ? answeredIdOf(answeredMessage) : undefined,
    threadId: (draft as any)?.threadId ?? answeredMessage?.threadId,
    subjectPrefilled: mode === 'forward',
    composeForSave: mode === 'forward' && source ? async (note) => composeForwardDraft(await quoted.whole(), note) : undefined,
    initialDraftMessageId: (draft as any)?.draftMessageId,
    initialDraftUnsaved: (draft as any)?.unsaved,
    accountId: composeAccountId,
    attachments,
    attachmentsPrefilled: mode === 'forward' && !draft,
    prepareAttachments: forwardAttachments.prepareAttachments,
    encrypt: pgp.state.encrypt,
    // The draft of a forward holds the forwarded text: no readable copy of an encrypted one.
    meantEncrypted: pgp.state.meantEncrypted || (mode === 'forward' && exposesEncrypted),
    initialDraftEncrypted: draft?.pgpEncrypted,
    calendarAvailability: draft?.calendarAvailability,
    unsent: {
      mode, from: resolvedFrom, sourceEmailId: mode === 'new' ? undefined : replyToEmail?.id,
      pgpChoice: pgp.choice, readReceipt, followUp: followUp ?? undefined, pendingTo, pendingCc, pendingBcc,
    },
  });

  // Signature is kept OUT of the TipTap editor (its schema flattens tables/flex)
  // — appended verbatim on send + shown in the preview, so it renders as designed.
  // Use the draft/replied message's chosen account for its signature too.
  const signatureHtml = useMemo(() => getSignature(mode === 'new' ? 'new' : 'reply', composeAccountId), [mode, composeAccountId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A forward reopened from Drafts has the forwarded message in its text: the signature
  // belongs above that, under the user's own words, as in every other forward.
  const written = useMemo(
    () => (mode === 'new' && draft ? splitForwardDraft(htmlBody) : { note: htmlBody, quote: '' }),
    [mode, draft, htmlBody],
  );
  const [isMinimized, setIsMinimized] = useState(false);
  const minimizedSendWait = useMinimizedSendWait(pgp.waiting, () => setIsMinimized(false));
  const [isFullScreen, setIsFullScreen] = useState(false);

  // Check if AI provider is configured
  const hasAIProvider = !!getDefaultProvider();

  // Get email trail for replies
  const getEmailTrail = (): string | undefined => {
    if (mode === 'reply' || mode === 'replyAll') {
      return replyToEmail?.cleanBody || undefined;
    }
    return undefined;
  };

  // Build polish context
  const getPolishContext = (polishType: 'full' | 'selection'): PolishContext => ({
    mode,
    polishMode: polishType,
    subject: subject || undefined,
    recipient: to || undefined,
    fullBody: plainBody || undefined,
    draftHtml: htmlBody,
    selectedText: polishType === 'selection' ? selectedText : undefined,
    emailTrail: getEmailTrail(),
  });

  // Handle polished result acceptance
  const handlePolishAccept = (result: { subject?: string; body: string }) => {
    if (polishMode === 'selection' && selectedText) {
      // Selection mode - replace only the selected text in HTML
      // The result.body is plain text for selection mode
      const escapedSelected = selectedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const newHtml = htmlBody.replace(new RegExp(escapedSelected, 'g'), result.body);
      setBody(newHtml);
    } else {
      // Full mode - replace entire email
      // Update subject if provided (for new emails)
      if (result.subject && (mode === 'new' || mode === 'forward')) {
        setSubject(result.subject);
      }

      // Body is already HTML from AI, use directly
      setBody(result.body);
    }
  };

  // Right-click in the editor: the polish menu over a selection (useCompose).
  const handleContextMenu = (e: React.MouseEvent) => handleSelectionContextMenu(e, hasAIProvider);

  // Pre-fill fields based on mode. Once, when the composer opens: run again (it
  // used to follow the active account's settings) it writes over what was typed.
  useEffect(() => {
    if (draft) return; // Do not overwrite restored drafts

    if (mode === 'new') {
      // A single empty paragraph so the placeholder shows; the signature is kept
      // separate (signatureHtml) so TipTap can't flatten it — appended on send + previewed.
      setHtmlBody(EMPTY_EDITOR_HTML);
      return;
    }

    if (!replyToEmail) return;

    // The user's own text only; what the message quotes stays outside the editor.
    const editorContent = draftBody ? textToParagraphsHtml(draftBody) : EMPTY_EDITOR_HTML;

    switch (mode) {
      case 'reply':
      case 'replyAll': {
        const recipients = replyRecipients(answeredMessage!, mode, ownEmail, sendingAccount?.identities);
        setTo(recipients.to);
        setCc(recipients.cc);
        if (recipients.cc) setShowCc(true);
        setSubject(replySubject(replyToEmail.subject));
        setBody(editorContent);
        break;
      }

      case 'forward':
        setSubject(forwardSubject(replyToEmail.subject));
        setBody(editorContent);
        break;
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Discard the composer's draft. Routes through the store's discardDraft so the
  // Drafts LIST updates optimistically (deleteDraft alone only hits the DB/IMAP,
  // leaving the just-discarded row visible until the next sync). markDiscarded
  // blocks the unmount re-save and hands us the draft's current message-id.
  const discardAndClose = () => {
    const mid = markDiscarded() || (draft as any)?.draftMessageId;
    if (mid) {
      useEmailStore.getState().discardDraft(mid, (draft as any)?.threadId, composeAccountId);
    }
    onClose();
  };

  const { requestDiscard, closeDiscardPrompt, discardPrompt } = useDiscardPrompt({
    hasWork: () => closeAction() !== 'discard',
    onDiscard: discardAndClose,
  });

  // X / Escape: ask whether to keep the mail in Drafts or throw it away (the
  // trash button is the explicit discard and keeps its own confirm). Saving is
  // just closing — the autosave's unmount save writes the draft.
  const { requestClose, isAsking, closePromptDialog } = useCloseComposePrompt({
    closeAction,
    saveChosen,
    onSave: () => { if (!forwardAttachments.blocked) onClose(); },
    onDiscard: discardAndClose,
  });

  /** @param sendAt UTC epoch SECONDS to deliver at; omitted = send now. */
  const handleSend = async (sendAt?: number) => {
    if (sending || blocked || !readyToSend(focusField)) return;
    // Encryption was asked for but nothing can carry it now (an address with
    // no key, defaults not loaded): never let it go out in the clear.
    if (pgp.state.downgrade) {
      reportSendFailure(new Error(PGP_FAILURE_MESSAGE), composeId);
      return;
    }
    if (composeAccountId && !sendingAccount) {
      reportSendFailure(new Error('The sending account is no longer connected. Reopen this draft after connecting its account.'), composeId);
      return;
    }
    const { to: finalTo, cc: finalCc, bcc: finalBcc } = recipients;

    const goAhead = await askBeforeSend({
      subject,
      body: plainBody,
      attachments,
      subjectIsOwn: mode === 'new',
      exposesEncrypted,
    });
    if (!goAhead) return;

    setSending(true);
    try {
      await recheckDraftCalendarAvailability(draft?.calendarAvailability, plainBody);
      const fullHtmlBody = assembleOutgoingHtml(convertToEmailHtml(written.note), signatureHtml, `${convertToEmailHtml(written.quote)}${quotedHtml}`);
      // Do NOT delete the draft here. markSent stops the autosave churn (and
      // blocks the unmount re-save), but the draft row stays in the DB until the
      // send is durably persisted — the store deletes it via draftCleanup once the
      // send commits. This is the fix for "quit within the undo window loses the
      // whole email": the mail is never memory-only, and the draft is the backstop.
      const ownedDraftId = markSent();
      onClose();

      await sendEmail({
        to: finalTo,
        cc: finalCc.length > 0 ? finalCc : undefined,
        bcc: finalBcc.length > 0 ? finalBcc : undefined,
        subject,
        body: mailTextPart(fullHtmlBody), // The whole message, for whoever reads mail as text
        htmlBody: fullHtmlBody, // Email-friendly HTML with inline styles
        sendAt,
        inReplyTo: answeredMessage ? inReplyToOf(answeredMessage) : mode === 'forward' ? replyToEmail?.id : undefined,
        kind: mode === 'new' ? undefined : mode === 'forward' ? 'forward' : 'reply',
        // The account fixed when the composer opened, for new, restored and reply drafts alike.
        accountId: composeAccountId,
        // Send-as identity/alias header From within that account (undefined = default).
        from: resolvedFrom,
        requestReadReceipt: readReceipt,
        followUp: followUp ?? undefined,
        pgp: pgp.state.request,
        attachments: attachments.map(a => ({ ...a, filename: a.filename || a.name || 'attachment' })) as any,
        draftCleanup: {
          // A forward clears its own draft only, never the conversation's.
          threadId: mode === 'forward' ? undefined : (draft as any)?.threadId,
          messageId: ownedDraftId ?? (draft as any)?.draftMessageId,
          composeId,
          accountId: composeAccountId,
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
          isInline: false,
          draftMessageId: ownedDraftId ?? (draft as any)?.draftMessageId,
          composeId,
          threadId: (draft as any)?.threadId,
          accountId: composeAccountId,
          unsaved: true,
          calendarAvailability: draft?.calendarAvailability,
          from: resolvedFrom,
          pgpChoice: pgp.choice,
          readReceipt,
          followUp: followUp ?? undefined,
        },
      });
    } catch (error) {
      reportSendFailure(error, composeId);
    } finally {
      setSending(false);
    }
  };

  // The keyboard of THIS composer: Cmd/Ctrl+Enter, Cc, Bcc, Escape. Only while
  // the cursor is inside it — see useComposerKeys.
  const { rootRef, send, focusWithin, focusField, focusEditor, revealCc, revealBcc } = useComposerKeys({
    minimized: isMinimized,
    sending,
    isAsking,
    closeOverlay: showPolishModal
      ? () => setShowPolishModal(false)
      : closeDiscardPrompt,
    beforeSend: () => !blocked && readyToSend(focusField) && pgp.settled(),
    onSend: handleSend,
    onClose: () => void requestClose(),
    onShowCc: () => setShowCc(true),
    onShowBcc: () => setShowBcc(true),
  });
  const focusSubject = () => focusWithin('[data-compose-subject]');

  // Auto-focus body editor for reply/replyAll (To is already pre-filled)
  useEffect(() => {
    if (mode !== 'reply' && mode !== 'replyAll') return;
    const timer = setTimeout(() => { if (!composerHasCursor(rootRef.current)) focusEditor(); }, 150);
    return () => clearTimeout(timer);
  }, [mode, rootRef, focusEditor]);

  const getTitle = () => {
    switch (mode) {
      case 'reply':
        return 'Reply';
      case 'replyAll':
        return 'Reply All';
      case 'forward':
        return 'Forward';
      default:
        return 'New Message';
    }
  };

  // The cursor goes in once the window is drawn: the text of a minimized one is
  // hidden, and takes none.
  const [timesExpanded, setTimesExpanded] = useState(0);
  useEffect(() => { if (timesExpanded > 0) focusEditor(); }, [timesExpanded, focusEditor]);
  const expand = () => {
    setIsMinimized(false);
    setTimesExpanded((times) => times + 1);
  };
  // Its own row in Drafts was clicked: this window has the newer text, and comes forward.
  const expandForDraft = useEffectEvent((messageId: string, takesCursor: boolean) => {
    const isThisMessage = holdsDraft(messageId);
    if (isThisMessage && takesCursor) expand();
    else if (isThisMessage) setIsMinimized(false);
    return isThisMessage;
  });
  useEffect(() => answerForPopupDrafts((messageId, takesCursor) => expandForDraft(messageId, takesCursor)), []);

  // One tree for all three sizes, only its classes change: a layout of its own
  // for each built a new editor every time, without the undo history and
  // without the address half typed in To.
  const size = isMinimized ? 'minimized' : isFullScreen ? 'full' : 'floating';
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-composer
      className={`fixed z-50 outline-none ${{
        full: 'inset-0 bg-black/50 flex items-center justify-center p-[5%_10%]',
        // At least room for all fields, the buttons, the line that says why it was not sent and a few
        // lines of text, or the whole window when that is less.
        floating: 'bottom-0 right-4 w-[50%] min-w-[500px] max-w-[900px] h-[60vh] min-h-[min(560px,calc(100vh-24px))]',
        minimized: 'bottom-0 right-4 w-72',
      }[size]}`}
    >
      {isMinimized && (
        <div className="flex items-center justify-between pr-2 bg-primary text-primary-foreground border border-border rounded-t-lg shadow-2xl">
          <button type="button" onClick={expand} className="min-w-0 flex-1 px-4 py-2 text-left font-medium text-sm truncate">
            {minimizedSendWait ?? (subject || getTitle())}
          </button>
          <IconButton tooltip="Expand" icon={<ChevronUp className="h-4 w-4" />} size="xs" variant="bare" className={MINIMIZED_BUTTON} onClick={expand} />
          <IconButton tooltip="Close" icon={<X className="h-4 w-4" />} size="xs" variant="bare" className={MINIMIZED_BUTTON} onClick={() => void requestClose()} />
        </div>
      )}

      <div className={isMinimized ? 'hidden' : `w-full h-full bg-card border border-border flex flex-col ${isFullScreen ? 'rounded-lg shadow-xl' : 'rounded-t-lg shadow-2xl'}`}>
        {/* Header */}
        <div className={`flex-shrink-0 flex items-center justify-between px-4 border-b border-border rounded-t-lg ${isFullScreen ? 'py-3 bg-muted/50' : 'py-1.5 bg-muted/30'}`}>
          <h2 className={isFullScreen ? 'font-semibold' : 'font-medium text-sm'}>{getTitle()}</h2>
          <div className="flex items-center gap-1 text-muted-foreground">
            <IconButton tooltip="Minimize" icon={<ChevronDown className="h-4 w-4" />} size="sm" onClick={() => setIsMinimized(true)} />
            <IconButton
              tooltip={isFullScreen ? 'Exit full screen' : 'Full screen'}
              icon={isFullScreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              size="sm"
              onClick={() => { setIsFullScreen(!isFullScreen); requestAnimationFrame(focusEditor); }}
            />
            <IconButton tooltip="Close" icon={<X className="h-4 w-4" />} size="sm" onClick={() => void requestClose()} />
          </div>
        </div>

        {/* Everything between the title and the buttons. It scrolls as a whole only
            when the window is too low; otherwise just the message does. */}
        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">
          <div className="flex-shrink-0">
            {fromBar}
            {answeredMessage && <ReplyAddressNotice message={answeredMessage} to={to} />}
            {/* Sending not set up — message will queue in the Outbox */}
            <SmtpNotConfiguredBanner />
            {unlockPrompt && <PgpSendUnlockPrompt fromEmail={resolvedFrom ?? sendingAccount?.email} onUnlocked={() => setUnlockPrompt(false)} />}
            <PgpSendWait pgp={pgp} onKeepWaiting={focusEditor} />
            <QuotedOriginalNotice quoted={quoted} forward={mode === 'forward'} />

            {/* A reply has its people already: the cursor belongs in the text. */}
            <RecipientRow field="to" value={to} onChange={setTo} onPendingChange={setPendingTo} autoFocus={!isReply && !openedItself} onTabOut={focusSubject}>
              <div className="flex items-center gap-2 px-2 min-h-[44px] text-xs text-muted-foreground">
                {!showCc && <button type="button" onClick={revealCc} className="hover:text-foreground">Cc</button>}
                {!showBcc && <button type="button" onClick={revealBcc} className="hover:text-foreground">Bcc</button>}
              </div>
            </RecipientRow>
            {showCc && <RecipientRow field="cc" value={cc} onChange={setCc} onPendingChange={setPendingCc} onTabOut={focusSubject} />}
            {showBcc && <RecipientRow field="bcc" value={bcc} onChange={setBcc} onPendingChange={setPendingBcc} onTabOut={focusSubject} />}

            <label className="flex items-center border-b border-border text-xs text-muted-foreground">
              <span className="pl-3 pr-[10px] py-2 min-h-[44px] flex items-center">Subject</span>
              <input
                type="text"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Tab' && !e.shiftKey) {
                    e.preventDefault();
                    focusEditor();
                  }
                }}
                placeholder="Subject"
                className="flex-1 px-0 py-2 bg-transparent outline-none text-sm text-foreground"
                data-compose-subject
              />
            </label>
            <CalendarDraftBanner proposal={draft?.calendarAvailability} body={plainBody} />
          </div>

          {/* The message as it will read: text, signature and quote in ONE scrolling
              area that always keeps room to write. The signature and the quote used
              to take their full height, and the text got what was left: nothing. */}
          <div className="flex-1 min-h-[180px] overflow-y-auto" data-compose-message>
            <div className="min-h-full flex flex-col">
              <div className="flex-1 flex flex-col" onContextMenu={handleContextMenu}>
                <RichTextEditor
                  content={htmlBody}
                  onChange={handleEditorChange}
                  onPictures={(files) => { void attachPictures(files); }}
                  mentions={mentions}
                  cursorAtEnd={!!draft && isReply}
                  placeholder="Compose your message..."
                  className="flex-1 border-0 rounded-none"
                />
              </div>
              {signatureHtml && written.quote && (
                <p className="px-4 pt-2 text-xs text-muted-foreground">Your signature goes above the forwarded message.</p>
              )}
              <SignaturePreview html={signatureHtml} />
              {quotedHtml && quoted.message && <QuotedOriginalPreview html={quotedHtml} original={quoted.message} />}
            </div>
          </div>
        </div>

        {!quoted.encrypted && <ForwardAttachmentStatus {...forwardAttachments} onRetry={forwardAttachments.retry} />}
        <ComposeToolbar
          sending={sending}
          sendBlocked={blocked || !!pgp.waiting}
          hasAIProvider={hasAIProvider}
          plainBody={plainBody}
          sendProblem={sendProblem}
          showSendProblem={showSendProblem}
          readReceipt={readReceipt}
          onToggleReadReceipt={() => setReadReceipt((v) => !v)}
          followUp={followUp}
          onFollowUpChange={(value) => { setFollowUp(value); focusEditor(); }}
          pgp={pgp}
          // One send path, not two: the toolbar calls the same handler the
          // Cmd+Enter shortcut does, so a change to either can't skip one.
          onSend={() => { void send(); }}
          onSendLater={(sendAt) => { void send(sendAt); }}
          onAttach={handleAttach}
          onPolish={() => {
            setPolishMode('full');
            setShowPolishModal(true);
          }}
          onDiscard={requestDiscard}
        />
        <ComposerAttachments files={attachments} notice={attachNotice} onRemove={removeAttachment} />
      </div>

      {/* Inside the root: a key pressed in either question belongs to this composer. */}
      {closePromptDialog}
      {discardPrompt}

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
    </div>
  );
}
