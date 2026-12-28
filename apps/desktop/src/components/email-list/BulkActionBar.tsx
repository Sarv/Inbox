import {
  Square, CheckSquare, MinusSquare, ChevronDown,
  RefreshCw, Archive, AlertOctagon, Trash2,
  Mail, MailOpen, Clock, MoreVertical, Star, StarOff,
  Check, RotateCcw, ShieldCheck, FolderInput, Copy,
} from 'lucide-react';
import { useState, useRef, useEffect } from 'react';

import { getShortcutHints, MOD_KEY } from '../../config/keyboard-shortcuts';
import { useClickAway } from '../../hooks/useClickAway';
import { useEscapeToClose } from '../../hooks/useEscapeToClose';
import { OPEN_SNOOZE_EVENT, type SnoozeKeyDetail } from '../../store/conversation-actions';
import { useEmailStore } from '../../store/email-store';
import { FolderPicker } from '../FolderPicker';
import { Tooltip } from '../Tooltip';
import { ViewModeDropdown } from '../ViewModeDropdown';

import { SnoozeDropdown } from './SnoozeDropdown';
import type { BulkActionBarProps, SelectKind } from './types';

// Gmail-style "Select" dropdown: All/None, then by read-state, then by star.
const SELECT_OPTIONS: Array<{ kind: SelectKind; label: string } | { divider: true }> = [
  { kind: 'all', label: 'All' },
  { kind: 'none', label: 'None' },
  { divider: true },
  { kind: 'read', label: 'Read' },
  { kind: 'unread', label: 'Unread' },
  { divider: true },
  { kind: 'starred', label: 'Starred' },
  { kind: 'unstarred', label: 'Unstarred' },
];

export function BulkActionBar({
  selectedCount,
  totalCount,
  syncing,
  hasSelection,
  allSelectedAreRead,
  showViewModeDropdown,
  setShowViewModeDropdown,
  onSelectAll,
  onSelectBy,
  onRefresh,
  onBulkArchive,
  onBulkDelete,
  onBulkMarkRead,
  onBulkMarkStarred,
  onBulkMoveToSpam,
  onBulkSnooze,
  onBulkMoveToInbox,
  onBulkMove,
  onBulkCopy,
  isTrashView,
  isSpamView,
  selectedAccountIds = [],
}: BulkActionBarProps) {
  const sendingStatus = useEmailStore(state => state.sendingStatus);
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showSelectMenu, setShowSelectMenu] = useState(false);
  const [showSnoozeMenu, setShowSnoozeMenu] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const selectMenuRef = useRef<HTMLDivElement>(null);

  useClickAway(moreMenuRef, showMoreMenu, () => setShowMoreMenu(false));
  useClickAway(selectMenuRef, showSelectMenu, () => setShowSelectMenu(false));

  // The snooze key with rows ticked: the menu under this bar's own button.
  useEffect(() => {
    const handleSnoozeKey = (e: Event) => {
      if ((e as CustomEvent<SnoozeKeyDetail>).detail?.kind === 'ticked') setShowSnoozeMenu(true);
    };
    document.addEventListener(OPEN_SNOOZE_EVENT, handleSnoozeKey);
    return () => document.removeEventListener(OPEN_SNOOZE_EVENT, handleSnoozeKey);
  }, []);

  useEscapeToClose(showMoreMenu, () => setShowMoreMenu(false));
  useEscapeToClose(showSelectMenu, () => setShowSelectMenu(false));

  const allSelected = selectedCount === totalCount && totalCount > 0;
  const iconBtn = "p-1.5 hover:bg-accent rounded-md transition-colors";
  const iconSize = "h-4 w-4 text-muted-foreground";

  return (
    <div className="h-10 px-2 border-b border-border flex items-center gap-0.5 flex-shrink-0">
      {/* Select checkbox + dropdown */}
      <div className="relative flex items-center" ref={selectMenuRef}>
        <Tooltip content={allSelected ? 'Deselect all' : 'Select all'} shortcut={[`${MOD_KEY}+A`]} delayMs={40}>
          <button
            onClick={onSelectAll}
            className={iconBtn}
            aria-label={allSelected ? 'Deselect all' : 'Select all'}
          >
            {selectedCount === 0 ? (
              <Square className={iconSize} />
            ) : allSelected ? (
              <CheckSquare className="h-4 w-4 text-primary" />
            ) : (
              <MinusSquare className="h-4 w-4 text-primary" />
            )}
          </button>
        </Tooltip>
        <Tooltip content="Select by state" delayMs={40} hidden={showSelectMenu}>
          <button
            onClick={() => setShowSelectMenu(!showSelectMenu)}
            className="p-0.5 hover:bg-accent rounded-md -ml-0.5"
            aria-label="Select by state"
            aria-haspopup="menu"
            aria-expanded={showSelectMenu}
          >
            <ChevronDown className="h-3 w-3 text-muted-foreground" />
          </button>
        </Tooltip>

        {showSelectMenu && (
          <div role="menu" className="absolute left-0 top-full mt-1 z-50 bg-popover border border-border rounded-lg shadow-lg py-1 w-36">
            {SELECT_OPTIONS.map((opt, i) =>
              'divider' in opt ? (
                <div key={`div-${i}`} className="h-px bg-border my-1" />
              ) : (
                <button
                  key={opt.kind}
                  role="menuitem"
                  onClick={() => { onSelectBy(opt.kind); setShowSelectMenu(false); }}
                  className="w-full px-3 py-1.5 text-left text-sm hover:bg-accent"
                >
                  {opt.label}
                </button>
              ),
            )}
          </div>
        )}
      </div>

      {hasSelection ? (
        <>
          {/* Bulk action buttons — folder-aware. Trash/Spam swap the outbound
              actions (Archive/Report-spam) for a "move back to Inbox" recovery,
              mirroring the single-mail toolbar. */}
          {isTrashView ? (
            <Tooltip content="Restore from Trash" delayMs={40}>
              <button aria-label="Restore from Trash" onClick={onBulkMoveToInbox} className={`${iconBtn} text-green-600`}>
                <RotateCcw className="h-4 w-4" />
              </button>
            </Tooltip>
          ) : isSpamView ? (
            <Tooltip content="Not spam — move to Inbox" delayMs={40}>
              <button aria-label="Not spam — move to Inbox" onClick={onBulkMoveToInbox} className={`${iconBtn} text-green-600`}>
                <ShieldCheck className="h-4 w-4" />
              </button>
            </Tooltip>
          ) : (
            <>
              <Tooltip content="Archive" shortcut={getShortcutHints('ARCHIVE')} delayMs={40}>
                <button aria-label="Archive" onClick={onBulkArchive} className={iconBtn}>
                  <Archive className={iconSize} />
                </button>
              </Tooltip>
              <Tooltip content="Report spam" shortcut={getShortcutHints('SPAM')} delayMs={40}>
                <button aria-label="Report spam" onClick={onBulkMoveToSpam} className={iconBtn}>
                  <AlertOctagon className={iconSize} />
                </button>
              </Tooltip>
            </>
          )}
          <Tooltip content={isTrashView ? 'Delete forever' : 'Delete'} shortcut={getShortcutHints('DELETE')} delayMs={40}>
            <button aria-label={isTrashView ? 'Delete forever' : 'Delete'} onClick={onBulkDelete} className={`${iconBtn}${isTrashView ? ' text-destructive' : ''}`}>
              <Trash2 className={iconSize} />
            </button>
          </Tooltip>

          {/* Move / Copy the selection to a chosen folder */}
          <FolderPicker
            title="Move to folder"
            placeholder="Move to…"
            icon={<FolderInput className={iconSize} />}
            onPick={(folderId) => onBulkMove(folderId)}
            buttonClassName={iconBtn}
            accountId={selectedAccountIds[0]}
            disabledReason={selectedAccountIds.length > 1 ? 'To move, select emails of one account' : undefined}
          />
          <FolderPicker
            title="Copy to folder"
            placeholder="Copy to…"
            icon={<Copy className={iconSize} />}
            onPick={(folderId) => onBulkCopy(folderId)}
            buttonClassName={iconBtn}
            accountId={selectedAccountIds[0]}
            disabledReason={selectedAccountIds.length > 1 ? 'To copy, select emails of one account' : undefined}
          />

          <div className="w-px h-5 bg-border mx-1" />

          {allSelectedAreRead ? (
            <Tooltip content="Mark as unread" shortcut={getShortcutHints('MARK_UNREAD')} delayMs={40}>
              <button aria-label="Mark as unread" onClick={() => onBulkMarkRead(false)} className={iconBtn}>
                <Mail className={iconSize} />
              </button>
            </Tooltip>
          ) : (
            <Tooltip content="Mark as read" shortcut={getShortcutHints('MARK_READ')} delayMs={40}>
              <button aria-label="Mark as read" onClick={() => onBulkMarkRead(true)} className={iconBtn}>
                <MailOpen className={iconSize} />
              </button>
            </Tooltip>
          )}

          {/* Snooze dropdown */}
          <Tooltip content="Snooze" shortcut={getShortcutHints('SNOOZE')} delayMs={40} hidden={showSnoozeMenu}>
            <div className="relative">
              <button
                onClick={() => setShowSnoozeMenu(!showSnoozeMenu)}
                className={iconBtn}
                aria-label="Snooze"
                aria-expanded={showSnoozeMenu}
              >
                <Clock className={iconSize} />
              </button>
              {showSnoozeMenu && (
                <SnoozeDropdown
                  onBulkSnooze={onBulkSnooze}
                  onClose={() => setShowSnoozeMenu(false)}
                  align="left"
                />
              )}
            </div>
          </Tooltip>

          {/* More dropdown */}
          <div className="relative flex" ref={moreMenuRef}>
            <Tooltip content="More" delayMs={40} hidden={showMoreMenu}>
              <button
                onClick={() => setShowMoreMenu(!showMoreMenu)}
                className={iconBtn}
                aria-label="More"
                aria-haspopup="menu"
                aria-expanded={showMoreMenu}
              >
                <MoreVertical className={iconSize} />
              </button>
            </Tooltip>
            {showMoreMenu && (
              <div role="menu" className="absolute left-0 top-full mt-1 z-50 bg-popover border border-border rounded-lg shadow-lg py-1 w-48">
                <button
                  role="menuitem"
                  onClick={() => { onBulkMarkRead(true); setShowMoreMenu(false); }}
                  className="w-full px-3 py-1.5 text-left text-sm hover:bg-accent flex items-center gap-2"
                >
                  <MailOpen className="h-4 w-4" />
                  Mark as read
                </button>
                <button
                  role="menuitem"
                  onClick={() => { onBulkMarkRead(false); setShowMoreMenu(false); }}
                  className="w-full px-3 py-1.5 text-left text-sm hover:bg-accent flex items-center gap-2"
                >
                  <Mail className="h-4 w-4" />
                  Mark as unread
                </button>
                <div className="h-px bg-border my-1" />
                <button
                  role="menuitem"
                  onClick={() => { onBulkMarkStarred(true); setShowMoreMenu(false); }}
                  className="w-full px-3 py-1.5 text-left text-sm hover:bg-accent flex items-center gap-2"
                >
                  <Star className="h-4 w-4" />
                  Add star
                </button>
                <button
                  role="menuitem"
                  onClick={() => { onBulkMarkStarred(false); setShowMoreMenu(false); }}
                  className="w-full px-3 py-1.5 text-left text-sm hover:bg-accent flex items-center gap-2"
                >
                  <StarOff className="h-4 w-4" />
                  Remove star
                </button>
              </div>
            )}
          </div>

          {/* Spacer */}
          <div className="flex-1" />

          {/* Selection count */}
          <span className="text-xs text-muted-foreground mr-2 whitespace-nowrap">
            {selectedCount}<span className="bulk-count-word"> selected</span>{/* split-view.css */}
          </span>
        </>
      ) : (
        <>
          {/* Default state - refresh / sending status */}
          {sendingStatus === 'sending' ? (
            <div className="flex items-center gap-1.5 px-2 py-1 rounded-md">
              <RefreshCw className="h-4 w-4 text-primary animate-spin" />
              <span className="text-xs font-medium text-primary">Sending...</span>
            </div>
          ) : sendingStatus === 'sent' ? (
            <div className="flex items-center gap-1.5 px-2 py-1 bg-green-500/10 rounded-md">
              <Check className="h-4 w-4 text-green-600" />
              <span className="text-xs font-medium text-green-600">Sent</span>
            </div>
          ) : (
            <Tooltip content="Refresh" delayMs={40}>
              <button
                onClick={onRefresh}
                className={iconBtn}
                aria-label="Refresh"
                disabled={syncing}
              >
                <RefreshCw className={`${iconSize} ${syncing ? 'animate-spin' : ''}`} />
              </button>
            </Tooltip>
          )}

          {/* Spacer */}
          <div className="flex-1" />

          {/* View Mode Toggle */}
          <ViewModeDropdown
            showDropdown={showViewModeDropdown}
            setShowDropdown={setShowViewModeDropdown}
          />
        </>
      )}
    </div>
  );
}
