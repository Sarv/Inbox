import { conversationFoldersOf } from '@sarvinbox/core/conversation-membership';
import {
  Mail,
  Reply,
  ReplyAll,
  Forward,
  Archive,
  Trash2,
  Printer,
  ArrowLeft,
  ChevronUp,
  ChevronDown,
  XCircle,
  Clock,
  RotateCcw,
  AlertOctagon,
  ShieldCheck,
  Loader2,
  FolderInput,
  Copy,
} from 'lucide-react';
import { useState, useEffect } from 'react';

import { useAppearance } from '../../appearance';
import { getShortcutHints, type ShortcutAction } from '../../config/keyboard-shortcuts';
import { foldersOfAccount } from '../../store/account-folders';
import { OPEN_SNOOZE_EVENT, type SnoozeKeyDetail } from '../../store/conversation-actions';
import { useEmailStore } from '../../store/email-store';
import { listedFolderId } from '../../store/listed-folder';
import { repliesToAllByDefault } from '../../utils/app-settings';
import { categoryMessageOf } from '../../utils/thread-utils';
import { CategoryMenu } from '../CategoryMenu';
import { SnoozeDropdown } from '../email-list/SnoozeDropdown';
import { FolderPicker } from '../FolderPicker';
import { LabelMenu } from '../LabelMenu';

import { buildEmailMenuHandlers } from './email-menu-handlers';
import { EmailMenu } from './EmailMenu';
import { showsToolbarIcon, showsToolbarLabel, toolbarButtonClass } from './toolbar-button-view';
import { ToolbarButton } from './ToolbarButton';
import type { EmailDetailContext } from './types';

interface EmailToolbarProps {
  ctx: EmailDetailContext;
}

/** The keys that open the reply in its own window, marked as such. */
const popupHints = (action: ShortcutAction): string[] => getShortcutHints(action).map((key) => `${key} popup`);

/** The keys of the Reply and Reply all buttons. r and Shift+R stand on the button that answers whom they answer. */
function replyHints(): { reply: string[]; replyAll: string[] } {
  const toAll = repliesToAllByDefault();
  const own = getShortcutHints('REPLY_DEFAULT');
  const ownPopup = popupHints('REPLY_DEFAULT_POPUP');
  return {
    reply: [...(toAll ? [] : own), ...getShortcutHints('REPLY'), ...(toAll ? [] : ownPopup)],
    replyAll: [...(toAll ? own : []), ...getShortcutHints('REPLY_ALL'), ...(toAll ? ownPopup : []), ...popupHints('REPLY_ALL_POPUP')],
  };
}

export function EmailToolbar({ ctx }: EmailToolbarProps) {
  const {
    displayEmail,
    latestThreadEmail,
    threadEmails,
    selectedEmail,
    isRead,
    isInTrash,
    isInSpam,
    viewingAICategory,
    aiBoxActiveTab,
    handleBack,
    handleArchive,
    handleDelete,
    handleMarkRead,
    handleRemoveAICategory,
    handleReply,
    handleReplyAll,
    handleInlineForward,
    handlePrintEmail,
    handleNextEmail,
    handlePreviousEmail,
    hasNextEmail,
    hasPreviousEmail,
    listPosition,
    handleSnoozeThread,
    handleUnsnoozeThread,
    handleSetLabelThread,
    handleReportSpamThread,
    handleMoveThread,
    handleCopyThread,
    handleNotSpam,
    handleRestore,
    isRestoring,
  } = ctx;

  // The toolbar stands for the whole conversation, so its one-message actions
  // (Forward, Print, the ⋮ menu's Show original…) take the NEWEST message, as
  // its Reply buttons already do — displayEmail is the first one.
  const conversationEmail = latestThreadEmail ?? displayEmail;

  const replyKeys = replyHints();

  // Appearance > Layout: whether these actions are drawn as icons, text, or both.
  const { buttonLabels } = useAppearance();
  const [showSnoozeDropdown, setShowSnoozeDropdown] = useState(false);
  const isSnoozed = displayEmail && (displayEmail.tags || '').includes('|snoozed|');

  // The folder the list shows, which a search need not take from the sidebar.
  const listedId = useEmailStore(listedFolderId);
  // Owning account of the open message (unified "All Inboxes" view) so the label
  // picker + toggle target that account, not the active one.
  const viewAccountId = useEmailStore((s) => s.viewAccountId);
  // The message its categories are on: the one the list's row shows and changes.
  const ownFolders = useEmailStore((s) => foldersOfAccount(s, displayEmail?.accountId ?? s.viewAccountId));
  const categoryEmail = categoryMessageOf(threadEmails, conversationFoldersOf(ownFolders)) ?? displayEmail;
  // Every tag of the mail, labels or not: the menu looks its own account's labels
  // up in it. Matched against the active account's labels, a mail of another
  // account showed every label unticked.
  const appliedLabels = new Set<string>((displayEmail?.tags || '').split('|').filter(Boolean));

  // Listen for keyboard shortcut "b" to open snooze dropdown
  useEffect(() => {
    // Beside the list, the same key can be for a highlighted or ticked row.
    const handleOpenSnooze = (e: Event) => {
      if (displayEmail && (e as CustomEvent<SnoozeKeyDetail>).detail?.kind === 'open') {
        setShowSnoozeDropdown(true);
      }
    };
    document.addEventListener(OPEN_SNOOZE_EVENT, handleOpenSnooze);
    return () => document.removeEventListener(OPEN_SNOOZE_EVENT, handleOpenSnooze);
  }, [displayEmail]);

  return (
    // Wraps rather than scrolls: with labels on, fifteen actions are wider than
    // the window, and an overflow container would hide some of them. In icon
    // mode the row still fits on one line and looks exactly as it always did.
    <div className="min-h-14 flex flex-wrap items-center gap-1 px-4 py-1 border-b border-border bg-card/50">
      <ToolbarButton
        name="Back"
        tooltip="Back to list"
        icon={<ArrowLeft className="h-4 w-4" />}
        onClick={handleBack}
        shortcut={getShortcutHints('GO_BACK')}
      />

      <div className="h-6 w-px bg-border mx-1 shrink-0" />

      {/* Trash: Restore instead of Archive, and Delete is for good (it asks first) */}
      {isInTrash ? (
        <>
          <ToolbarButton
            name="Restore"
            tooltip="Restore from Trash"
            icon={isRestoring ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
            onClick={() => selectedEmail && !isRestoring && handleRestore(selectedEmail.id)}
            disabled={isRestoring}
            className="text-green-600 disabled:opacity-50 disabled:cursor-not-allowed"
          />
          <ToolbarButton
            name="Delete forever"
            icon={<Trash2 className="h-4 w-4" />}
            onClick={handleDelete}
            shortcut={getShortcutHints('DELETE')}
            className="text-destructive"
          />
        </>
      ) : (
        <>
          <ToolbarButton
            name="Archive"
            icon={<Archive className="h-4 w-4" />}
            onClick={handleArchive}
            shortcut={getShortcutHints('ARCHIVE')}
          />

          <ToolbarButton
            name="Delete"
            icon={<Trash2 className="h-4 w-4" />}
            onClick={handleDelete}
            shortcut={getShortcutHints('DELETE')}
            className="text-destructive"
          />
        </>
      )}

      {/* Spam: show Not Spam in spam folder, Report Spam elsewhere */}
      {isInSpam ? (
        <ToolbarButton
          name="Not spam"
          tooltip="Not spam — move to Inbox"
          icon={<ShieldCheck className="h-4 w-4" />}
          onClick={() => handleNotSpam()}
          className="text-green-600"
        />
      ) : !isInTrash ? (
        <ToolbarButton
          name="Report spam"
          icon={<AlertOctagon className="h-4 w-4" />}
          onClick={() => displayEmail && handleReportSpamThread()}
          shortcut={getShortcutHints('SPAM')}
          className="text-orange-500 hover:text-orange-600"
        />
      ) : null}

      <ToolbarButton
        name={isRead ? 'Mark as unread' : 'Mark as read'}
        icon={<Mail className="h-4 w-4" />}
        onClick={handleMarkRead}
        shortcut={isRead ? getShortcutHints('MARK_UNREAD') : getShortcutHints('MARK_READ')}
      />

      {/* Snooze */}
      <ToolbarButton
        name="Snooze"
        icon={<Clock className={`h-4 w-4 ${isSnoozed ? 'text-blue-500' : ''}`} />}
        onClick={() => setShowSnoozeDropdown(!showSnoozeDropdown)}
        shortcut={getShortcutHints('SNOOZE')}
        tooltipHidden={showSnoozeDropdown}
        dropdown={
          showSnoozeDropdown && displayEmail ? (
            <SnoozeDropdown
              emailId={displayEmail.id}
              isSnoozed={isSnoozed}
              onSnooze={(_id, snoozeUntil) => {
                handleSnoozeThread(snoozeUntil);
                setShowSnoozeDropdown(false);
              }}
              onUnsnooze={() => handleUnsnoozeThread()}
              onClose={() => setShowSnoozeDropdown(false)}
              align="left"
            />
          ) : null
        }
      />

      {/* Label. LabelMenu and FolderPicker draw their own trigger (each owns a
          popover), so they take the same classes and label the same way rather
          than being wrapped in a ToolbarButton. */}
      {displayEmail && (
        <LabelMenu
          applied={appliedLabels}
          onToggle={(name, on) => handleSetLabelThread(name, on)}
          buttonClassName={toolbarButtonClass(buttonLabels)}
          label={showsToolbarLabel(buttonLabels) ? 'Label' : undefined}
          showIcon={showsToolbarIcon(buttonLabels)}
          accountId={displayEmail.accountId ?? viewAccountId ?? undefined}
        />
      )}

      {displayEmail && <CategoryMenu
        emailId={categoryEmail!.id}
        accountId={displayEmail.accountId ?? viewAccountId ?? undefined}
        buttonClassName={toolbarButtonClass(buttonLabels)}
        label={showsToolbarLabel(buttonLabels) ? 'Categories' : undefined}
        showIcon={showsToolbarIcon(buttonLabels)}
      />}

      {/* Move / Copy to an arbitrary folder */}
      {displayEmail && (
        <>
          <FolderPicker
            title="Move to folder"
            placeholder="Move to…"
            icon={<FolderInput className="h-4 w-4" />}
            label={showsToolbarLabel(buttonLabels) ? 'Move' : undefined}
            showIcon={showsToolbarIcon(buttonLabels)}
            excludeFolderId={listedId}
            onPick={(folderId) => void handleMoveThread(folderId)}
            buttonClassName={toolbarButtonClass(buttonLabels)}
          />
          <FolderPicker
            title="Copy to folder"
            placeholder="Copy to…"
            icon={<Copy className="h-4 w-4" />}
            label={showsToolbarLabel(buttonLabels) ? 'Copy' : undefined}
            showIcon={showsToolbarIcon(buttonLabels)}
            onPick={(folderId) => void handleCopyThread(folderId)}
            buttonClassName={toolbarButtonClass(buttonLabels)}
          />
        </>
      )}

      {/* Remove AI Category - only show when viewing AI Box category tabs (not dashboard) */}
      {viewingAICategory === 'ai-box' && aiBoxActiveTab && aiBoxActiveTab !== 'dashboard' && (
        <ToolbarButton
          name="Remove from AI category"
          icon={<XCircle className="h-4 w-4" />}
          onClick={handleRemoveAICategory}
          className="text-orange-500 hover:text-orange-600"
        />
      )}

      <div className="h-6 w-px bg-border mx-1 shrink-0" />

      <ToolbarButton
        name="Reply"
        icon={<Reply className="h-4 w-4" />}
        onClick={() => handleReply()}
        // Only keys that answer the sender. It once listed reply ALL's popup keys.
        shortcut={replyKeys.reply}
        alwaysLabel
      />

      <ToolbarButton
        name="Reply all"
        icon={<ReplyAll className="h-4 w-4" />}
        onClick={() => handleReplyAll()}
        shortcut={replyKeys.replyAll}
      />

      <ToolbarButton
        name="Forward"
        icon={<Forward className="h-4 w-4" />}
        onClick={() => handleInlineForward(conversationEmail)}
        shortcut={getShortcutHints('FORWARD_INLINE')}
      />

      <div className="flex-1" />

      {/* Navigation arrows + position indicator */}
      {listPosition && (
        <div className="flex items-center gap-1">
          <span className="text-xs text-muted-foreground mr-1">
            {listPosition}
          </span>
          <ToolbarButton
            name="Newer"
            icon={<ChevronUp className="h-4 w-4" />}
            onClick={handlePreviousEmail}
            disabled={!hasPreviousEmail}
            shortcut={getShortcutHints('PREVIOUS_EMAIL')}
            className="disabled:opacity-30 disabled:cursor-not-allowed"
          />
          <ToolbarButton
            name="Older"
            icon={<ChevronDown className="h-4 w-4" />}
            onClick={handleNextEmail}
            disabled={!hasNextEmail}
            shortcut={getShortcutHints('NEXT_EMAIL')}
            className="disabled:opacity-30 disabled:cursor-not-allowed"
          />
        </div>
      )}

      <div className="h-6 w-px bg-border mx-1 shrink-0" />

      {/* Right side actions */}
      <ToolbarButton
        name="Print"
        icon={<Printer className="h-4 w-4" />}
        onClick={() => conversationEmail && handlePrintEmail(conversationEmail)}
      />

      {/* The ⋮ overflow menu stays icon-only in every mode: it has no single
          action to name, and "More" beside fifteen named actions reads as one
          more of them. */}
      <EmailMenu
        email={displayEmail}
        // The toolbar acts on the conversation, like its own Delete and
        // Archive buttons: Forward in the popup, removal thread-wide, and the
        // single-message items (Print, Show original…) on the newest message.
        {...buildEmailMenuHandlers(ctx, conversationEmail, { forward: 'popup', scope: 'thread' })}
      />
    </div>
  );
}
