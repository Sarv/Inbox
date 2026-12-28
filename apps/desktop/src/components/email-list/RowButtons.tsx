import { Archive, CheckSquare, Clock, Mail, RotateCcw, Square, Star, Trash2 } from 'lucide-react';

import { getShortcutHints } from '../../config/keyboard-shortcuts';
import { IconButton } from '../Tooltip';

import { SnoozeDropdown } from './SnoozeDropdown';
import type { ThreadRowProps } from './types';

/**
 * The buttons of a list row, for the wide row and the card: the same names, the
 * same keys and the same offers in both. Each only shows an icon, so each says
 * what it does to the pointer and to a screen reader alike.
 */

const IDLE = 'text-muted-foreground hover:text-foreground';

type RowPart = Pick<ThreadRowProps, 'thread' | 'actions'>;

/** The tick box in front of a row. */
export function RowTick({ thread, actions, ticked, className }: RowPart & { ticked: boolean; className: string }) {
  return (
    <IconButton
      size="sm" variant="bare" className={className}
      tooltip="Select conversation"
      checked={ticked}
      onClick={(e) => actions.onToggleSelection(thread.threadId, e)}
      icon={ticked ? <CheckSquare className="h-4 w-4 text-primary" /> : <Square className={`h-4 w-4 ${IDLE}`} />}
    />
  );
}

export function RowStar({ thread, actions, className }: RowPart & { className: string }) {
  const { latestEmail, isStarred } = thread;
  return (
    <IconButton
      size="sm" variant="bare" className={className}
      tooltip={isStarred ? 'Unstar' : 'Star'}
      shortcut={getShortcutHints('STAR_TOGGLE')}
      onClick={(e) => actions.onToggleStar(latestEmail.id, isStarred, e)}
      icon={<Star className={`h-4 w-4 ${isStarred ? 'text-yellow-500 fill-yellow-500' : 'text-muted-foreground hover:text-yellow-500'}`} />}
    />
  );
}

interface RowActionButtonsProps extends RowPart, Pick<ThreadRowProps, 'hoverActions' | 'showSnoozeDropdown'> {
  isSnoozed: boolean;
  className: string;
}

/**
 * Archive, Delete, read state and Snooze. In Trash the first two are Restore and
 * Delete forever, as in the bar above the list and in the open mail: "Delete"
 * there would say the mail can still be brought back.
 */
export function RowActionButtons({ thread, actions, hoverActions, showSnoozeDropdown, isSnoozed, className }: RowActionButtonsProps) {
  const { id } = thread.latestEmail;
  const { onRestore } = actions;
  // As the row's bold says it: the newest message can be the user's own reply.
  const isRead = !thread.hasUnread;
  const look = { size: 'sm', variant: 'bare', className } as const;
  return (
    <>
      {onRestore ? (
        <IconButton
          {...look}
          tooltip="Restore from Trash"
          onClick={(e) => { e.stopPropagation(); onRestore(id, e); }}
          icon={<RotateCcw className="h-4 w-4 text-green-600" />}
        />
      ) : (
        <IconButton
          {...look}
          tooltip="Archive"
          shortcut={getShortcutHints('ARCHIVE')}
          onClick={(e) => { e.stopPropagation(); actions.onArchive(id, e); }}
          icon={<Archive className={`h-4 w-4 ${IDLE}`} />}
        />
      )}
      <IconButton
        {...look}
        tooltip={onRestore ? 'Delete forever' : 'Delete'}
        shortcut={getShortcutHints('DELETE')}
        onClick={(e) => { e.stopPropagation(); actions.onDelete(id, e); }}
        icon={<Trash2 className={`h-4 w-4 ${onRestore ? 'text-destructive' : 'text-muted-foreground hover:text-red-500'}`} />}
      />
      <IconButton
        {...look}
        tooltip={isRead ? 'Mark as unread' : 'Mark as read'}
        shortcut={getShortcutHints(isRead ? 'MARK_UNREAD' : 'MARK_READ')}
        onClick={(e) => { e.stopPropagation(); actions.onToggleRead(id, isRead, e); }}
        icon={<Mail className={`h-4 w-4 ${isRead ? IDLE : 'text-primary'}`} />}
      />
      <div className="relative inline-flex">
        <IconButton
          {...look}
          tooltip="Snooze"
          shortcut={getShortcutHints('SNOOZE')}
          tooltipHidden={showSnoozeDropdown}
          aria-haspopup="dialog"
          aria-expanded={showSnoozeDropdown}
          onClick={(e) => {
            e.stopPropagation();
            hoverActions.setSnoozeDropdownThreadId(showSnoozeDropdown ? null : thread.threadId);
          }}
          icon={<Clock className={`h-4 w-4 ${isSnoozed ? 'text-blue-500' : IDLE}`} />}
        />
        {showSnoozeDropdown && (
          <SnoozeDropdown
            emailId={id}
            isSnoozed={isSnoozed}
            onSnooze={actions.onSnooze}
            onUnsnooze={actions.onUnsnooze}
            onClose={() => hoverActions.setSnoozeDropdownThreadId(null)}
          />
        )}
      </div>
    </>
  );
}
