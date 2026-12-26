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


export const ThreadCard = memo(function ThreadCard({ thread, actions, uiState, hoverActions, isHovered, showSnoozeDropdown, snippetLines, accountColor, accountLabel }: ThreadRowProps) {
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
  // An open menu keeps its button in sight: the snooze key opens one on a card the pointer is not on.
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
    // scroll-my: the keys scroll a card into view, and a section's sticky header lies over the top of the
    // list, the bar with the page numbers over its end.
    <div
      key={thread.threadId}
      data-thread-id={thread.threadId}
      onClick={() => actions.onThreadClick(thread)}
      onMouseEnter={() => hoverActions.setHoveredThreadId(thread.threadId)}
      onMouseLeave={() => hoverActions.setHoveredThreadId(null)}
      className={`w-full text-left list-card scroll-my-12 border-b border-border transition-colors cursor-pointer relative ${
        isSelected ? 'bg-accent' : isHighlighted ? 'bg-accent/70 ring-1 ring-inset ring-primary/30' : 'hover:bg-accent/50'
      }`}
    >
      {/* Account accent — a 2px full-height bar at the card's left edge (unified
          "All Inboxes" view). Absolutely positioned so it doesn't shift content;
          tooltip names the account. */}
      {accountColor && (
        <Tooltip content={accountLabel ?? 'Account'} delayMs={40} className="absolute left-0 top-0 bottom-0 w-1">
          <span
            className="block h-full w-full"
            style={{ backgroundColor: accountColor }}
            aria-label={accountLabel ? `Account: ${accountLabel}` : 'Account'}
          />
        </Tooltip>
      )}

      {/* Row 1: Checkbox, Importance, Senders, Count, Attachments, Time/Actions */}
      <div className="flex items-center gap-2">
        <RowTick thread={thread} actions={actions} ticked={isChecked} className="flex-shrink-0 -m-1 hover:bg-accent rounded" />

        {/* Importance marker — the agent priority score stays hidden by
            design; Smart Prioritize only affects ordering (thread-utils
            sortThreadsForDisplay), not what's rendered here */}
        {uiState.showImportanceMarkers && isImportant ? (
          <ChevronRight className="h-4 w-4 text-yellow-500 fill-yellow-500 flex-shrink-0" />
        ) : (
          <div className="w-6 flex-shrink-0" />
        )}


        {/* Senders + Count - count never truncated */}
        <div
          className={`flex-1 min-w-0 flex items-center text-sm ${
            readStateTextClass(hasUnread)
          }`}
        >
          <span className="truncate min-w-0">{thread.senderDisplay}</span>
          {hasDraft && <span className="text-red-600 dark:text-red-400 font-normal flex-shrink-0 ml-1.5">Draft</span>}
          {messageCount > 1 && (
            <span className="text-muted-foreground font-normal flex-shrink-0 ml-1">({messageCount})</span>
          )}
        </div>

        {/* Snoozed countdown badge */}
        {isSnoozed && !isHovered && (
          <span className="text-xs px-1.5 py-0.5 bg-blue-100 dark:bg-blue-900 text-blue-600 dark:text-blue-300 rounded flex items-center gap-1">
            <Clock className="h-3 w-3" />
            {formatCountdown(snoozedUntil)}
          </span>
        )}

        {/* Was-snoozed badge (shown in inbox after unsnooze) */}
        {wasSnoozed && !isHovered && (
          <span className="text-xs px-1.5 py-0.5 bg-purple-100 dark:bg-purple-900 text-purple-600 dark:text-purple-300 rounded flex items-center gap-0.5">
            <CheckCircle className="h-3 w-3" />
          </span>
        )}

        <SuspectedSpamMark thread={thread} />

        {/* Attachments indicator */}
        {hasAttachments && !isHovered && (
          <svg className="h-4 w-4 text-muted-foreground flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        )}

        {/* Time and Hover Actions - fixed width container */}
        <div className="flex items-center gap-1 flex-shrink-0 w-40 justify-end relative">
          {/* Category badges + Time - absolute right, hidden on hover */}
          <div className={`absolute right-0 flex items-center gap-1.5 transition-opacity ${showActions ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
            <CategoryBadges emailId={thread.categoryEmailId} compact />
            {/* Something here was done by the AI; on hover it leads the actions. */}
            <AiActionsIcon emails={thread.emails} />
            <RowDate seconds={threadListDate(thread)} />
          </div>

          {/* Action buttons - always rendered, visible on hover */}
          <div className={`relative z-10 flex items-center gap-1 transition-opacity ${showActions ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
            <AiActionsIcon emails={thread.emails} className="px-1" />
            <CategoryMenu emailId={thread.categoryEmailId} accountId={latestEmail.accountId ?? undefined}
              onOpenChange={setCategoryMenuOpen}
              buttonClassName="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground" />

            <RowActionButtons
              thread={thread} actions={actions} hoverActions={hoverActions}
              showSnoozeDropdown={showSnoozeDropdown} isSnoozed={isSnoozed}
              className="hover:bg-accent rounded-md"
            />
          </div>
        </div>
      </div>

      {/* Row 2: Labels + Subject (labels lead so they catch the eye first) */}
      <div className="flex items-center gap-2 mt-0.5 pl-10">
        <LabelChips tags={threadTagsString(thread)} accountId={latestEmail.accountId} variant="solid" className="shrink-0" />
        <div
          className={`flex-1 min-w-0 truncate text-sm ${
            readStateTextClass(hasUnread)
          }`}
        >
          {latestEmail.subject || oldestEmail.subject || '(no subject)'}
        </div>
      </div>

      {/* Row 3: Body preview and Star. The preview clamps to the reader's
          chosen number of lines (.list-snippet reads --snippet-lines); at
          "None" the row simply doesn't render one, and keeps the star. */}
      <div className="flex items-center gap-2 mt-0.5 pl-10">
        <div className="flex-1 min-w-0 text-sm text-muted-foreground">
          {snippetLines > 0 && (
            <span className="list-snippet">{snippetText(latestEmail.cleanBody, snippetLines)}</span>
          )}
        </div>

        {/* Star on the right */}
        <RowStar thread={thread} actions={actions} className="flex-shrink-0 -m-1 hover:bg-accent rounded" />
      </div>

    </div>
  );
});
