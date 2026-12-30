import type { SendFollowUpRequest } from '@sarvinbox/core';
import { mailTextPart } from '@sarvinbox/core/html-text';
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { Forward } from 'lucide-react';
import { useState, useEffect, useMemo } from 'react';

import { useAnswersEncrypted } from '../hooks/useAnswersEncrypted';
import { useCloseComposePrompt } from '../hooks/useCloseComposePrompt';
import { useComposerInstance } from '../hooks/useComposerInstance';
import { useComposerKeys } from '../hooks/useComposerKeys';
import { useDraftAutosave } from '../hooks/useDraftAutosave';
import { useForwardAttachments } from '../hooks/useForwardAttachments';
import { useInlineSendingAccount } from '../hooks/useInlineSendingAccount';
import { usePgpCompose } from '../hooks/usePgpCompose';
import { useQuotedOriginal } from '../hooks/useQuotedOriginal';
import { getDefaultProvider, PolishContext } from '../services/ai-service';
import { useEmailStore } from '../store/email-store';
import { recheckDraftCalendarAvailability } from '../utils/calendar-draft';
import { assembleOutgoingHtml, convertToEmailHtml } from '../utils/email-html';
import { buildForwardQuoteHtml, composeForwardDraft, forwardSubject, type ForwardSource } from '../utils/forward-quote';
import { askBeforeSend } from '../utils/send-check';
import { reportSendFailure } from '../utils/send-failure';

import { CalendarDraftBanner } from './assistant/CalendarDraftBanner';
import { ComposerAttachments } from './ComposerAttachments';
import { ComposeToolbar } from './ComposeToolbar';
import { useDiscardPrompt } from './DiscardConfirm';
import { ForwardAttachmentStatus } from './ForwardAttachmentStatus';
import { FromAccountBar } from './FromAccountBar';
import { InlineComposerFrame } from './InlineComposerFrame';
import { PgpSendWait, useMinimizedSendWait } from './PgpSendWait';
import { PgpSendUnlockPrompt } from './PgpUnlockPrompt';
import { PolishModal } from './PolishModal';
import { QuotedOriginalNotice } from './QuotedOriginalNotice';
import { QuotedOriginalToggle } from './QuotedOriginalPreview';
import { RecipientRow } from './RecipientRow';
import { RichTextEditor } from './RichTextEditor';
import { SelectionPolishMenu } from './SelectionPolishMenu';
import { SignaturePreview } from './SignaturePreview';
import { useCompose, AttachmentFile } from './useCompose';

interface InlineForwardProps {
  forwardEmail: ForwardSource;
  draft?: any;
  onClose: () => void;
  embedded?: boolean;
}

/** One instance per message it answers and per draft handed to it (useComposerInstance). */
export function InlineForward(props: InlineForwardProps) {
  return <InlineForwardComposer key={useComposerInstance(props.forwardEmail.id, props.draft)} {...props} />;
}

function InlineForwardComposer({ forwardEmail, draft, onClose, embedded = false }: InlineForwardProps) {
  const {
    to, setTo, pendingTo, setPendingTo,
    htmlBody,
    plainBody, setBody,
    attachments, setAttachments,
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
    isForward: true,
  });

  // Send (and draft) from the account the mail was received in, not whichever
  // account happens to be active — the All Inboxes forward went out from the
  // wrong mailbox. The From bar says so when that isn't the active account.
  const { accountId: forwardAccountId, fromAccount, accounts, activeAccountId, sendingEmail } = useInlineSendingAccount(forwardEmail);
  const sendingAccount = accounts.find((account) => account.id === (forwardAccountId ?? activeAccountId));

  const [isMinimized, setIsMinimized] = useState(false);

  const hasAIProvider = !!getDefaultProvider();

  // The message passed on, opened first when it is encrypted: its row holds only a placeholder.
  const source = useMemo(() => ({ ...forwardEmail, accountId: forwardAccountId }), [forwardEmail, forwardAccountId]);
  const quoted = useQuotedOriginal(source);
  const quotedHtml = useMemo(() => (quoted.message ? buildForwardQuoteHtml(quoted.message) : ''), [quoted.message]);
  const forwardAttachments = useForwardAttachments({
    source,
    restoredDraft: !!draft,
    opening: quoted.attempt,
    setAttachments,
  });
  // A forward without the message it passes on says nothing.
  const blocked = forwardAttachments.blocked || quoted.status !== 'ready';

  const subject = forwardSubject(forwardEmail.subject);

  // OpenPGP over the same recipient list the send uses. Forwarding encrypted mail stays encrypted by default.
  const answersEncrypted = useAnswersEncrypted(forwardEmail);
  const pgp = usePgpCompose(sendingEmail, recipients.to, answersEncrypted || draft?.pgpEncrypted === true, draft?.pgpChoice ?? draft?.pgpUnlock);
  // The words of an encrypted message, about to go on in the clear without the user having said so.
  const exposesEncrypted = quoted.encrypted && !pgp.state.encrypt && !pgp.plainChosen;
  const minimizedSendWait = useMinimizedSendWait(pgp.waiting, () => setIsMinimized(false));
  // Reopened after main refused the send for a locked signing key: ask for the passphrase.
  const [unlockPrompt, setUnlockPrompt] = useState(() => !!draft?.pgpUnlock);

  // Armed by the toolbar bell; recorded by the main process once the send succeeds.
  const [followUp, setFollowUp] = useState<SendFollowUpRequest | null>(draft?.followUp ?? null);

  // Auto-save the forward as a draft. It is a STANDALONE draft (no threadId /
  // inReplyTo): kept in the original's thread, the thread view would reopen it
  // as a reply and send it to the original sender. Its body carries the
  // forwarded message under the note, so reopened from Drafts it is complete.
  const { composeId, markDiscarded, markSent, closeAction, saveChosen } = useDraftAutosave({
    composeId: draft?.composeId,
    to,
    subject,
    subjectPrefilled: true,
    body: plainBody,
    htmlBody,
    calendarAvailability: draft?.calendarAvailability,
    composeForSave: async (note) => composeForwardDraft(await quoted.whole(), note),
    attachments,
    // A fresh forward's files are the original's, loaded for the user; a
    // restored forward's are the ones they chose to send.
    attachmentsPrefilled: !draft,
    prepareAttachments: forwardAttachments.prepareAttachments,
    initialDraftMessageId: draft?.draftMessageId,
    initialDraftUnsaved: draft?.unsaved,
    accountId: forwardAccountId,
    encrypt: pgp.state.encrypt,
    // Its draft holds the forwarded text: no readable copy of an encrypted one.
    meantEncrypted: pgp.state.meantEncrypted || exposesEncrypted,
    unsent: { mode: 'forward', inline: true, sourceEmailId: forwardEmail.id, pgpChoice: pgp.choice, followUp: followUp ?? undefined, pendingTo },
  });

  // Throw the forward away: stop the autosave, drop any draft it wrote from
  // every view (and the server, in the background), then close.
  const handleDiscard = () => {
    const messageId = markDiscarded() || draft?.draftMessageId;
    if (messageId) useEmailStore.getState().discardDraft(messageId, undefined, forwardAccountId);
    onClose();
  };

  const { requestDiscard, closeDiscardPrompt, discardPrompt } = useDiscardPrompt({
    hasWork: () => closeAction() !== 'discard',
    onDiscard: handleDiscard,
  });

  // X / Escape: ask whether to keep the forward in Drafts or discard it.
  // Saving is just closing — the autosave's unmount save writes the draft.
  const { requestClose, isAsking, closePromptDialog } = useCloseComposePrompt({
    closeAction,
    saveChosen,
    onSave: () => { if (!forwardAttachments.blocked) onClose(); },
    onDiscard: handleDiscard,
  });

  // Signature is kept OUT of the TipTap editor (its schema flattens tables/flex)
  // — captured once and appended verbatim on send + shown in the preview below.
  const signatureHtml = useMemo(() => getSignature('reply', forwardAccountId), [forwardAccountId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSend = async () => {
    if (sending || blocked || !readyToSend(focusField)) return;
    // Encryption was asked for but nothing can carry it now (an address with
    // no key, defaults not loaded): never let it go out in the clear.
    if (pgp.state.downgrade) {
      reportSendFailure(new Error(PGP_FAILURE_MESSAGE), composeId);
      return;
    }
    const finalTo = recipients.to;

    const goAhead = await askBeforeSend({ subject, body: plainBody, attachments, subjectIsOwn: false, exposesEncrypted });
    if (!goAhead) return;

    setSending(true);
    try {
      await recheckDraftCalendarAvailability(draft?.calendarAvailability, plainBody);
      const emailFriendlyBody = convertToEmailHtml(htmlBody);
      const fullHtml = assembleOutgoingHtml(emailFriendlyBody, signatureHtml, quotedHtml);

      // Stop the autosave (and the unmount save) — the mail is being sent, not
      // drafted. Any draft it already wrote is removed once the send commits
      // (draftCleanup), never before, so the mail is never only in memory.
      const ownedDraftId = markSent() ?? draft?.draftMessageId;

      // Close immediately for responsive UX — sendingStatus in store shows feedback
      onClose();

      await sendEmail({
        to: finalTo,
        subject,
        body: mailTextPart(fullHtml),
        htmlBody: fullHtml,
        inReplyTo: forwardEmail.id,
        kind: 'forward',
        followUp: followUp ?? undefined,
        pgp: pgp.state.request,
        attachments: attachments.map((a: AttachmentFile) => ({ ...a, filename: a.filename || 'attachment' })) as any,
        accountId: forwardAccountId,
        draftCleanup: { messageId: ownedDraftId, composeId, accountId: forwardAccountId },
        draft: {
          to: finalTo.join(', '),
          cc: '',
          htmlContent: htmlBody,
          attachments,
          replyToEmail: forwardEmail,
          mode: 'forward',
          calendarAvailability: draft?.calendarAvailability,
          pgpChoice: pgp.choice,
          followUp: followUp ?? undefined,
          isInline: true,
          draftMessageId: ownedDraftId,
          composeId,
          accountId: forwardAccountId,
          unsaved: true,
        },
      });
    } catch (error) {
      reportSendFailure(error, composeId);
    } finally {
      setSending(false);
    }
  };

  // The keyboard of THIS composer, only while the cursor is inside it.
  const { rootRef, send, focusField, focusEditor, focusEditorIfFree } = useComposerKeys({
    minimized: isMinimized,
    sending,
    isAsking,
    closeOverlay: showPolishModal ? () => setShowPolishModal(false) : closeDiscardPrompt,
    beforeSend: () => !blocked && readyToSend(focusField) && pgp.settled(),
    onSend: handleSend,
    onClose: () => void requestClose(),
  });

  // The cursor stays in To, where the first thing to write is.
  useEffect(() => {
    const timer = setTimeout(focusEditorIfFree, 100);
    return () => clearTimeout(timer);
  }, [focusEditorIfFree]);

  const getPolishContext = (polishType: 'full' | 'selection'): PolishContext => ({
    mode: 'forward',
    polishMode: polishType,
    subject: subject || undefined,
    recipient: to || undefined,
    fullBody: plainBody || undefined,
    draftHtml: htmlBody,
    selectedText: polishType === 'selection' ? selectedText : undefined,
    emailTrail: forwardEmail.cleanBody || undefined,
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
      icon={<Forward className="h-4 w-4" />}
      barText={minimizedSendWait ?? `Forward: ${forwardEmail.subject}`}
      title={(
        <div className="flex items-center gap-2 text-sm">
          <Forward className="h-4 w-4" />
          <span className="font-medium">Forward</span>
        </div>
      )}
      onMinimize={() => setIsMinimized(true)}
      onExpand={() => { setIsMinimized(false); requestAnimationFrame(focusEditor); }}
      onClose={() => void requestClose()}
      questions={<>{closePromptDialog}{discardPrompt}</>}
    >
      {/* From: which account this forward is sent AS (All Inboxes, when it
          isn't the active one). */}
      {sendingAccount && <FromAccountBar account={sendingAccount} accounts={accounts} nameOnly={!fromAccount} />}
      {unlockPrompt && <PgpSendUnlockPrompt fromEmail={sendingEmail} onUnlocked={() => setUnlockPrompt(false)} />}
      <PgpSendWait pgp={pgp} onKeepWaiting={focusEditor} />
      <QuotedOriginalNotice quoted={quoted} forward />

      <RecipientRow field="to" value={to} onChange={setTo} onPendingChange={setPendingTo} autoFocus onTabOut={focusEditor} />

      <CalendarDraftBanner proposal={draft?.calendarAvailability} body={plainBody} />
      {/* Editor Area */}
      <div className="min-h-[150px]" onContextMenu={(e) => handleSelectionContextMenu(e, hasAIProvider)}>
        <RichTextEditor
          content={htmlBody}
          onChange={handleEditorChange}
          onPictures={(files) => { void attachPictures(files); }}
          mentions={mentions}
          placeholder="Add a message..."
          className="border-0 rounded-none"
        />
      </div>

      <SignaturePreview html={signatureHtml} />
      {quoted.message && <QuotedOriginalToggle html={quotedHtml} original={quoted.message} />}

      {/* Footer with Send and actions */}
      {!quoted.encrypted && <ForwardAttachmentStatus {...forwardAttachments} onRetry={forwardAttachments.retry} />}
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
