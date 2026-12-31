import {
  Loader2,
  ChevronDown,
  ChevronUp,
  Paperclip,
  Star,
  FileSignature,
} from 'lucide-react';

import { isSignatureDetectionEnabled } from '../../services/ai-service';
import { useEmailStore } from '../../store/email-store';
import { filterFindings } from '../../utils/email-security';
import { messageAccountOf, namedAccountOf, paneAccountOf } from '../../utils/pane-account';
import { remoteImageFactsOf } from '../../utils/remote-images';
import { senderName } from '../../utils/thread-utils';
import { useEmailSecurity } from '../../utils/use-email-security';
import { AttachmentChips } from '../attachment-viewer/AttachmentChips';
import { previewText } from '../email-list/snippet-text';
import { SandboxedEmailBody } from '../SandboxedEmailBody';

import { BodyMissing, NoTextNotice } from './BodyNotices';
import { CalendarInviteBanner } from './CalendarInviteBanner';
import { DuplicateCopiesBadge } from './DuplicateCopiesBadge';
import { buildEmailMenuHandlers, buildReplyHandlers } from './email-menu-handlers';
import { EmailHeaderDetails } from './EmailHeaderDetails';
import { EmailMenu } from './EmailMenu';
import { withoutLoneDelimiter } from './lone-delimiter';
import { MessageDate } from './MessageDate';
import { PgpMessageView } from './PgpMessageView';
import { clearAfterTrust, PhishingWarningBanner } from './PhishingWarningBanner';
import { PlainTextBody } from './PlainTextBody';
import { ReplyActionsBar } from './ReplyActionsBar';
import { SecurityIndicator } from './SecurityIndicator';
import { SenderAvatar } from './SenderAvatar';
import type { EmailDetailContext } from './types';
import { UnsubscribeButton } from './UnsubscribeButton';
import { stripSignatureOf, hasLoadedBody, hasNoText, htmlBodyOf, NO_TEXT_NOTICE } from './utils';
import { VerifiedBadge } from './VerifiedBadge';
import './message-head.css';



interface EmailCardProps {
  ctx: EmailDetailContext;
}

export function EmailCard({ ctx }: EmailCardProps) {
  const {
    displayEmail,
    duplicatesByEmailId,
    isStarred,
    attachments,
    mainEmailExpanded,
    setMainEmailExpanded,
    showFullHeaders,
    setShowFullHeaders,
    showSignatures,
    showInlineReply,
    replyingToEmail,
    chatViewActive,
    loadingBodies,
    failedBodies,
    toggleSignature,
    markAsStarred,
    retryBody,
  } = ctx;

  // The account this message belongs to (its own in All Inboxes, else the one
  // the open thread was read from): whose trusted senders, allowlist and
  // "Trust this sender" / "Load images" choices count for it.
  const paneAccountId = useEmailStore(paneAccountOf);
  const accountId = messageAccountOf(displayEmail, paneAccountId);
  // The same account by its id. Only All Inboxes rows carry one themselves, and
  // an invitation asked for without it could not be answered.
  const ownAccountId = namedAccountOf(displayEmail, paneAccountId, useEmailStore((s) => s.activeAccountId));
  // Same level the shield and the warning banner show. On dangerous mail an
  // unsubscribe click only tells a phisher this address is read, so it goes.
  const security = useEmailSecurity({
    accountId,
    emailId: displayEmail.id,
    fromName: displayEmail.fromName,
    fromAddress: displayEmail.fromAddress,
    authStatus: displayEmail.authStatus,
    spamScore: displayEmail.spamScore,
    spamReasons: displayEmail.spamReasons,
    spamUserVerdict: displayEmail.spamUserVerdict,
    html: htmlBodyOf(displayEmail),
    bodyLoaded: hasLoadedBody(displayEmail),
  });
  const unsubscribe = (
    <UnsubscribeButton
      emailId={displayEmail.id}
      accountId={ownAccountId}
      listUnsubscribe={(displayEmail as any).listUnsubscribe}
      listUnsubscribePost={(displayEmail as any).listUnsubscribePost}
      hidden={security.level === 'danger'}
      separated={Boolean(displayEmail.fromName)}
    />
  );

  return (
    <div className={`border border-border rounded-lg bg-card overflow-hidden ${chatViewActive ? 'hidden' : ''}`}>
      {/* Header Section - Clickable to expand/collapse */}
      <div className="w-full p-4 text-left hover:bg-accent/30 transition-colors">
        <div className="flex items-start gap-4">
          {/* Avatar: BIMI logo (DMARC-passing mail only) → confirmed contact photo → domain favicon → initials */}
          <div onClick={() => setMainEmailExpanded(!mainEmailExpanded)} className="flex-shrink-0 cursor-pointer">
            <SenderAvatar
              email={displayEmail.fromAddress}
              name={displayEmail.fromName}
              size={48}
              authStatus={displayEmail.authStatus}
              className="text-lg font-semibold"
            />
          </div>

          {/* Sender Info */}
          <div className="message-head flex-1 min-w-0">
            <div className="message-head-row gap-x-4 mb-1">
              <div
                className="message-head-sender cursor-pointer"
                onClick={() => setMainEmailExpanded(!mainEmailExpanded)}
              >
                <div className="font-semibold text-base text-foreground flex items-center gap-1.5">
                  <span className="truncate">{senderName(displayEmail)}</span>
                  {/* Signs to look at: a click on one does not close the message. */}
                  <span className="inline-flex flex-shrink-0 items-center gap-1.5 cursor-default" onClick={(e) => e.stopPropagation()}>
                    <VerifiedBadge email={displayEmail.fromAddress} authStatus={displayEmail.authStatus} />
                    <SecurityIndicator
                      emailId={displayEmail.id}
                      accountId={accountId}
                      fromName={displayEmail.fromName}
                      fromAddress={displayEmail.fromAddress}
                      authStatus={displayEmail.authStatus}
                      spamScore={displayEmail.spamScore}
                      spamReasons={displayEmail.spamReasons}
                      spamUserVerdict={displayEmail.spamUserVerdict}
                      html={htmlBodyOf(displayEmail)}
                      bodyLoaded={hasLoadedBody(displayEmail)}
                    />
                  </span>
                </div>
                {/* Sender address, then the way off their list when they
                    published one — Gmail's placement: findable, and it costs
                    no height. */}
                <div className="flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground">
                  {displayEmail.fromName && <span>&lt;{displayEmail.fromAddress}&gt;</span>}
                  {unsubscribe}
                </div>
              </div>
              <div className="message-head-facts flex items-center gap-2">
                <button
                  onClick={(e) => { e.stopPropagation(); markAsStarred(displayEmail.id, !isStarred); }}
                  className="p-1 hover:bg-accent rounded transition-colors cursor-pointer"
                  title={isStarred ? 'Remove star' : 'Add star'}
                >
                  {isStarred ? (
                    <Star className="h-4 w-4 fill-yellow-500 text-yellow-500" />
                  ) : (
                    <Star className="h-4 w-4 text-muted-foreground hover:text-yellow-500" />
                  )}
                </button>
                <DuplicateCopiesBadge duplicates={duplicatesByEmailId.get(displayEmail.id) || []} />
                {displayEmail.hasAttachments && (
                  <Paperclip className="h-4 w-4 text-muted-foreground" />
                )}
                <MessageDate date={displayEmail.date} className="text-sm text-muted-foreground" />
                <span
                  className="cursor-pointer"
                  onClick={() => setMainEmailExpanded(!mainEmailExpanded)}
                >
                  {mainEmailExpanded ? (
                    <ChevronUp className="h-5 w-5 text-muted-foreground" />
                  ) : (
                    <ChevronDown className="h-5 w-5 text-muted-foreground" />
                  )}
                </span>
                <EmailMenu
                  email={displayEmail}
                  // The anchor card stands for the conversation: Forward in the
                  // popup, and Delete / Archive take the whole thread.
                  {...buildEmailMenuHandlers(ctx, displayEmail, { forward: 'popup', scope: 'thread' })}
                />
              </div>
            </div>

            {/* Preview when collapsed */}
            {!mainEmailExpanded && (
              <div
                className="text-sm text-muted-foreground truncate mt-1 cursor-pointer"
                onClick={() => setMainEmailExpanded(!mainEmailExpanded)}
              >
                {previewText(displayEmail.cleanBody, 150) || (hasNoText(displayEmail) ? NO_TEXT_NOTICE : '(no content)')}
              </div>
            )}

            {/* Recipient summary + expandable full headers when expanded */}
            {mainEmailExpanded && (
              <EmailHeaderDetails
                email={displayEmail}
                showDetails={showFullHeaders}
                onToggleDetails={() => setShowFullHeaders(!showFullHeaders)}
              />
            )}
          </div>
        </div>
      </div>

      {/* Expanded Content - Body, Attachments, Footer */}
      {mainEmailExpanded && (
        <>
          {/* Email Body */}
          <div className="px-4 pb-4 border-t border-border pt-4">
            {/* Phishing warning (sender impersonation / deceptive links) — shown
                above everything so the user sees it before reading the body. */}
            <PhishingWarningBanner
              emailId={displayEmail.id}
              accountId={accountId ?? undefined}
              onTrusted={() => clearAfterTrust(ctx, displayEmail.id, accountId ?? undefined)}
              fromName={displayEmail.fromName}
              fromAddress={displayEmail.fromAddress}
              authStatus={displayEmail.authStatus}
              {...filterFindings(displayEmail)}
              html={htmlBodyOf(displayEmail)}
            />
            {/* Calendar invite card (Gmail-style) — rendered above the body when
                the message carries a .ics / text/calendar part. */}
            <CalendarInviteBanner
              emailId={displayEmail.id}
              accountId={ownAccountId}
              calendarIcs={displayEmail.calendarIcs}
              calendarAdded={displayEmail.calendarAdded}
            />
            {(() => {
              const isBodyLoading = loadingBodies.has(displayEmail.id);
              const hasBody = hasLoadedBody(displayEmail);

              if (isBodyLoading) {
                return (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground mr-2" />
                    <span className="text-muted-foreground">Loading email content...</span>
                  </div>
                );
              }

              if (!hasBody) {
                return <BodyMissing failed={failedBodies.has(displayEmail.id)} onRetry={() => retryBody(displayEmail.id)} />;
              }

              const isHtml = displayEmail.contentType === 'html';
              const fullBody = displayEmail.rawBody || displayEmail.cleanBody || 'No content';
              const showingSig = showSignatures.has(displayEmail.id);

              const signatureEnabled = isSignatureDetectionEnabled();
              const { newContent, hasSignature } = signatureEnabled
                ? stripSignatureOf(displayEmail.id, fullBody, isHtml)
                : { newContent: fullBody, hasSignature: false };

              const bodyToShow = withoutLoneDelimiter((hasSignature && !showingSig) ? newContent : fullBody, isHtml);

              // OpenPGP mail: encrypted bodies are opened on view (the stored one is a
              // placeholder); signed ones keep this body and gain a badge.
              return (
                <PgpMessageView email={displayEmail} paneAccountId={paneAccountId}>
                  <div className="max-w-none">
                    {hasNoText(displayEmail) ? (
                      <NoTextNotice />
                    ) : isHtml ? (
                      <SandboxedEmailBody key={`${bodyToShow.length}:${bodyToShow.slice(0, 32)}`} html={bodyToShow} remoteImagesFrom={remoteImageFactsOf(displayEmail, paneAccountId)} />
                    ) : (
                      <PlainTextBody text={bodyToShow} />
                    )}
                  </div>
                  {hasSignature && (
                    <button
                      onClick={() => toggleSignature(displayEmail.id)}
                      className="flex items-center gap-1 mt-3 px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-accent rounded transition-colors"
                    >
                      <FileSignature className="h-3 w-3" />
                      {showingSig ? 'Hide signature' : 'Show signature'}
                    </button>
                  )}
                </PgpMessageView>
              );
            })()}
          </div>

          {/* Attachments Section - below body */}
          {displayEmail.hasAttachments && attachments.length > 0 && (
            <div className="px-4 pb-4 border-t border-border pt-4">
              <AttachmentChips
                emailId={displayEmail.id}
                accountId={ownAccountId}
                attachments={attachments}
              />
            </div>
          )}

          {/* Quick Actions Footer - hide when inline reply is active for this email */}
          {!(showInlineReply && replyingToEmail?.id === displayEmail.id) && (
            <ReplyActionsBar
              className="px-4 py-3 border-t border-border bg-accent/10 flex items-center gap-2"
              // Forward in the popup composer, unlike Forward under a reply
              // (inline). As it always was here — the shared row does not
              // decide this.
              {...buildReplyHandlers(ctx, displayEmail, 'popup')}
            />
          )}
        </>
      )}
    </div>
  );
}
