import { conversationFoldersOf } from '@sarvinbox/core/conversation-membership';

import { useEmailStore } from '../../store/email-store';
import { isDraftEmail } from '../../utils/thread-utils';
import { detachedMailView, isOpenInTrash } from '../email-list/bulk-selection';

import type { EmailMenuHandlers, EmailMenuLabels } from './EmailMenu';
import type { ReplyActionHandlers } from './ReplyActionsBar';
import type { EmailDetailContext } from './types';

/**
 * How Forward opens from a surface: the popup composer (the standard view's
 * cards and toolbar) or inline, under the message (the chat, which has its own
 * composer at the end of the conversation).
 */
export type ForwardMode = 'popup' | 'inline';

/**
 * What the menu acts on: this one message (a reply in the list, a chat bubble),
 * or the whole conversation (the anchor card and the toolbar, which stand for
 * it). On a conversation menu Delete, Archive, Mark unread and Report spam
 * reach every message, and Reply, Reply all and Forward answer the LATEST one
 * (Outlook / Sarv Mail). These used to reach the anchor — the FIRST message —
 * so a conversation came back read on the next sync, Report spam left every
 * reply in the inbox, and a reply quoted the oldest message.
 */
export type ActionScope = 'message' | 'thread';

export interface EmailMenuWiring {
  forward: ForwardMode;
  scope: ActionScope;
}

/** The part of the detail context the message menu reaches for. */
export type EmailMenuContext = Pick<
  EmailDetailContext,
  | 'handleReply'
  | 'handleReplyAll'
  | 'handleForward'
  | 'handleInlineForward'
  | 'handleDelete'
  | 'handleArchive'
  | 'handleMarkThreadUnread'
  | 'handleReportSpamThread'
  | 'latestThreadEmail'
  | 'deleteEmail'
  | 'archiveEmail'
  | 'markAsRead'
  | 'handleReportSpam'
  | 'handlePrintEmail'
  | 'handleDownloadEmail'
  | 'handleShowOriginal'
  | 'handleFilterLikeThis'
  | 'handleTranslate'
  | 'handleDetectSignature'
> & Partial<Pick<EmailDetailContext, 'isInTrash' | 'threadMessageTotal' | 'selectedEmail'>>;

/**
 * What the items that take mail away are called, where "Delete" alone would not
 * say what goes: the whole conversation, or a message for good. An open draft is
 * the only message its conversation's Delete takes, so nothing is added there.
 */
function menuLabels(ctx: EmailMenuContext, email: { tags?: string | null }, scope: ActionScope): EmailMenuLabels {
  const state = useEmailStore.getState();
  const folders = state.folders ?? [];
  const wholeConversation = scope === 'thread' && (ctx.threadMessageTotal ?? 0) > 1
    && !(ctx.selectedEmail && isDraftEmail(ctx.selectedEmail, conversationFoldersOf(folders)));
  const inTrash = scope === 'thread' ? ctx.isInTrash === true : isOpenInTrash(email, detachedMailView(state));
  return {
    ...(wholeConversation && {
      Delete: 'Delete conversation',
      Archive: 'Archive conversation',
      'Mark as unread': 'Mark conversation as unread',
      'Report spam': 'Report conversation as spam',
    }),
    ...(inTrash && { Delete: 'Delete forever' }),
  };
}

/**
 * Reply, Reply all and Forward for one message. Reply and Reply all open inline
 * everywhere (`false`: not the popup); Forward goes the surface's way.
 */
export function buildReplyHandlers(
  ctx: EmailMenuContext,
  email: { id: string },
  forward: ForwardMode,
): ReplyActionHandlers {
  return {
    onReply: () => ctx.handleReply(email, false),
    onReplyAll: () => ctx.handleReplyAll(email, false),
    onForward: forward === 'inline' ? () => ctx.handleInlineForward(email) : () => ctx.handleForward(email),
  };
}

/**
 * Every handler the message menu takes, for one message.
 *
 * The same thirteen lines were written out at each of the menu's four homes
 * (a reply in the list, the anchor card, the toolbar, a chat bubble) and the
 * chat now adds a fifth, its right-click menu. Copies drift: one of them
 * forwarding the other way, or deleting the conversation where the others
 * delete the message, is a menu that means different things in different
 * places. What legitimately differs between them is exactly `wiring`.
 */
export function buildEmailMenuHandlers(
  ctx: EmailMenuContext,
  email: { id: string; tags?: string | null },
  { forward, scope }: EmailMenuWiring,
): EmailMenuHandlers & { labels: EmailMenuLabels } {
  const answers = scope === 'thread' ? (ctx.latestThreadEmail ?? email) : email;
  return {
    labels: menuLabels(ctx, email, scope),
    ...buildReplyHandlers(ctx, answers, forward),
    onDelete: scope === 'thread' ? () => ctx.handleDelete() : () => ctx.deleteEmail(email.id),
    onArchive: scope === 'thread' ? () => ctx.handleArchive() : () => ctx.archiveEmail(email.id),
    // Then the message closes, as it always has from this menu — and only once
    // the flag is written, so a failed write leaves the reader where they were.
    onMarkUnread: async () => {
      if (scope === 'thread') await ctx.handleMarkThreadUnread();
      else await ctx.markAsRead(email.id, false);
      useEmailStore.getState().clearSelectedEmail();
    },
    onReportSpam: scope === 'thread' ? () => ctx.handleReportSpamThread() : () => ctx.handleReportSpam(email.id),
    onPrint: () => ctx.handlePrintEmail(email),
    onDownload: () => ctx.handleDownloadEmail(email),
    onShowOriginal: () => ctx.handleShowOriginal(email),
    onFilterLikeThis: () => ctx.handleFilterLikeThis(email),
    onTranslate: () => ctx.handleTranslate(email),
    onDetectSignature: () => ctx.handleDetectSignature(email),
  };
}
