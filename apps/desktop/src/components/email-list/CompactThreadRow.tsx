import type { EmailRecord } from '@sarvinbox/core';
import { ChevronRight, Clock, CheckCircle } from 'lucide-react';
import { memo, useState } from 'react';

import { formatCountdown } from '../../utils/format-time';
import { threadCameBack, threadListDate, threadSnoozedUntil, threadTagsString } from '../../utils/thread-utils';
import { CategoryMenu } from '../CategoryMenu';
import { LabelChips } from '../LabelChips';
import { Tooltip } from '../Tooltip';


import { AiActionsIcon } from './AiActionsIcon';
import { CategoryBadges } from './CategoryBadges';
import { readStateTextClass } from './read-state-text';
import { RowActionButtons, RowStar, RowTick } from './RowButtons';
import { RowDate } from './RowDate';
import { snippetText } from './snippet-text';
import { SuspectedSpamMark } from './SuspectedSpamMark';
import type { ThreadRowProps } from './types';


export const CompactThreadRow = memo(function CompactThreadRow({ thread, actions, uiState, hoverActions, isHovered, showSnoozeDropdown, snippetLines, accountColor, accountLabel }: ThreadRowProps) {
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
  // An open menu keeps its button in sight: the snooze key opens one on a row the pointer is not on.
  const showActions = isHovered || categoryMenuOpen || showSnoozeDropdown;
  const { latestEmail, oldestEmail, hasUnread, messageCount, hasDraft, isImportant } = thread;
  const isSelected = thread.emails.some((e: EmailRecord) => e.id === uiState.selectedEmailId);
  const isHighlighted = !isSelected && thread.emails.some((e: EmailRecord) => e.id === uiState.highlightedEmailId);
  const isChecked = uiState.selectedThreadIds.has(thread.threadId);
  const hasAttachments = latestEmail.hasAttachments || oldestEmail.hasAttachments;
  const snoozedUntil = threadSnoozedUntil(thread);
  const isSnoozed = snoozedUntil !== null;
  const wasSnoozed = !isSnoozed && threadCameBack(thread);

  return (
    // scroll-my: the keys scroll a row into view, and a section's sticky header lies over the top of the
    // list, the bar with the page numbers over its end.
    <div
      key={thread.threadId}
      data-thread-id={thread.threadId}
      onClick={() => actions.onThreadClick(thread)}
      onMouseEnter={() => hoverActions.setHoveredThreadId(thread.threadId)}
      onMouseLeave={() => hoverActions.setHoveredThreadId(null)}
      className={`relative w-full text-left list-row scroll-my-12 border-b border-border transition-colors cursor-pointer flex items-center gap-2 ${
        isSelected ? 'bg-accent' : isHighlighted ? 'bg-accent/70 ring-1 ring-inset ring-primary/30' : 'hover:bg-accent/50'
      }`}
    >
      {/* Account accent — a 2px full-height bar at the row's left edge (unified
          "All Inboxes" view). Absolutely positioned so it doesn't shift the row
          content; tooltip names the account. */}
      {accountColor && (
        <Tooltip content={accountLabel ?? 'Account'} delayMs={40} className="absolute left-0 top-0 bottom-0 w-1">
          <span
            className="block h-full w-full"
            style={{ backgroundColor: accountColor }}
            aria-label={accountLabel ? `Account: ${accountLabel}` : 'Account'}
          />
        </Tooltip>
      )}

      <RowTick thread={thread} actions={actions} ticked={isChecked} className="flex-shrink-0 -m-1 hover:bg-accent/50 rounded" />

      <RowStar thread={thread} actions={actions} className="flex-shrink-0 -m-1 hover:bg-accent/50 rounded" />

      {/* Importance marker — agent priority score is intentionally not
          shown; Smart Prioritize only affects row ordering */}
      {uiState.showImportanceMarkers && isImportant ? (
        <ChevronRight className="h-4 w-4 text-yellow-500 fill-yellow-500 flex-shrink-0" />
      ) : (
        <div className="w-4 flex-shrink-0" />
      )}

      {/* Sender + Count - one width for every row, less in a narrow list; the count is never truncated */}
      <div
        className={`w-44 max-w-[30%] flex-shrink-0 flex items-center text-sm ${
          readStateTextClass(hasUnread)
        }`}
      >
        <span className="truncate min-w-0">{thread.senderDisplay}</span>
        {hasDraft && <span className="text-red-600 dark:text-red-400 font-normal text-xs ml-1.5 flex-shrink-0">Draft</span>}
        {messageCount > 1 && (
          <span className="text-muted-foreground font-normal text-xs ml-1 flex-shrink-0">({messageCount})</span>
        )}
      </div>

      {/* Subject + Preview. In a narrow list the categories give way to it, and then it gives way to the date. */}
      <div className="grow basis-40 min-w-0 overflow-hidden">
        <div className="flex items-center gap-1.5 w-full">
          {/* In front of the subject: at the other end the row's buttons would cover it. */}
          <SuspectedSpamMark thread={thread} />
          <LabelChips tags={threadTagsString(thread)} accountId={latestEmail.accountId} variant="solid" className="max-w-[calc(100%-5rem)] shrink-0 overflow-hidden" />
          {/* One line, always: this row's height is fixed by the density, so
              it can show a preview or not, but never two lines of one. Cut as
              one text: cut each for itself, they left "C… -" in a narrow list. */}
          <span className="min-w-0 truncate text-sm">
            <span className={readStateTextClass(hasUnread)}>{oldestEmail.subject || '(no subject)'}</span>
            {snippetLines > 0 && (
              <>
                <span className="mx-1.5 text-muted-foreground">-</span>
                <span className="text-muted-foreground">{snippetText(latestEmail.cleanBody, 1)}</span>
              </>
            )}
          </span>
        </div>
      </div>

      {/* AI Category badges — kept mounted and toggled via CSS instead of
          unmounted on hover, so the batched category IPC/effect doesn't
          re-fire every time the row is hovered. `contents` keeps the exact
          same flex layout when visible; `hidden` frees its space on hover.
          Beside the marks and the date, not among them: only these give way. */}
      <span className={showActions ? 'hidden' : 'contents'}>
        <CategoryBadges emailId={thread.categoryEmailId} givesWay />
      </span>

      {/* Right side container */}
      <div className="flex-shrink-0 flex items-center justify-end gap-1 relative">
        {/* Snoozed countdown badge */}
        {isSnoozed && (
          <span className="shrink-0 whitespace-nowrap text-xs px-1 py-0.5 bg-blue-100 dark:bg-blue-900 text-blue-600 dark:text-blue-300 rounded flex items-center gap-0.5">
            <Clock className="h-3 w-3" />
            {snoozedUntil !== null && <span>{formatCountdown(snoozedUntil)}</span>}
          </span>
        )}

        {/* Was-snoozed badge */}
        {wasSnoozed && (
          <span className="shrink-0 whitespace-nowrap text-xs px-1 py-0.5 bg-purple-100 dark:bg-purple-900 text-purple-600 dark:text-purple-300 rounded flex items-center gap-1">
            <CheckCircle className="h-3 w-3" />
            Snoozed
          </span>
        )}

        {/* Attachments indicator - always visible if has attachments */}
        {hasAttachments && (
          <svg className="h-4 w-4 text-muted-foreground flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        )}

        {/* Something here was done by the AI. Hidden with the date on hover,
            when the same mark leads the hover actions instead, so pointing at
            the row never covers the one thing that explains it. */}
        <span className={showActions ? 'hidden' : 'contents'}>
          <AiActionsIcon emails={thread.emails} />
        </span>

        {/* Date - hide on hover */}
        <RowDate seconds={threadListDate(thread)} className={`shrink-0 text-right transition-opacity ${showActions ? 'opacity-0' : 'opacity-100'}`} />

        {/* Hover Actions - overlay on top. Its ground is solid, with a short fade at the
            left edge, or the text under it shows between the buttons. Centred without a
            transform, which would move what is placed inside it. */}
        <div aria-hidden={!showActions}
          className={`absolute right-0 inset-y-0 my-auto h-fit z-10 flex items-center gap-0.5 bg-accent rounded-r px-1 before:absolute before:inset-y-0 before:right-full before:w-8 before:bg-gradient-to-l before:from-accent before:to-transparent ${showActions ? 'visible opacity-100' : 'invisible opacity-0 pointer-events-none'}`}>
            <AiActionsIcon emails={thread.emails} className="px-1" />
            <CategoryMenu emailId={thread.categoryEmailId} accountId={latestEmail.accountId ?? undefined}
              onOpenChange={setCategoryMenuOpen}
              buttonClassName="p-1.5 hover:bg-background/50 rounded text-muted-foreground hover:text-foreground" />
            <RowActionButtons
              thread={thread} actions={actions} hoverActions={hoverActions}
              showSnoozeDropdown={showSnoozeDropdown} isSnoozed={isSnoozed}
              className="hover:bg-background/50 rounded"
            />
        </div>
      </div>
    </div>
  );
});
