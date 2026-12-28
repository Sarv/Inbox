import { ChevronRight, ChevronDown, MoreVertical, Check } from 'lucide-react';

import { AnchoredMenu } from '../AnchoredMenu';
import { Tooltip } from '../Tooltip';

import type { SectionHeaderProps } from './types';

const SHOW_UP_TO_OPTIONS = [5, 10, 25, 50];
const DEFAULT_MAX = 25;

export function SectionHeader({
  sectionId,
  label,
  count,
  totalInSection,
  folderTotal = 0,
  isEverythingElse = false,
  isCollapsed,
  showMenu,
  onToggleCollapse,
  onSetSectionMenuId,
  dbTotal,
  page = 0,
  pageSize = 0,
  maxItems = 0,
  hideWhenEmpty = false,
  onOpenFullPage,
  onSetMaxItems,
  onToggleHideWhenEmpty,
  onManageSettings,
}: SectionHeaderProps) {
  const effectiveTotal = dbTotal !== undefined ? dbTotal : totalInSection;
  const start = count > 0 ? page * pageSize + 1 : 0;
  const end = page * pageSize + count;
  // Never fewer than are on screen: an action can bring a row here before the count is read again.
  const displayTotal = isEverythingElse && folderTotal > effectiveTotal && dbTotal === undefined
    ? folderTotal
    : Math.max(effectiveTotal, end);
  const currentMax = maxItems && maxItems > 0 ? maxItems : DEFAULT_MAX;

  const closeMenu = () => onSetSectionMenuId(null);

  return (
    // Above the hover buttons of a row that scrolls under it (z-10, later in the
    // page): on top of the header they took its clicks, Delete among them.
    <div className="px-3 py-2 bg-muted border-b border-border sticky top-0 z-20">
      <div className="flex items-center gap-2">
        {/* Collapse toggle */}
        <Tooltip content={isCollapsed ? 'Expand' : 'Collapse'} delayMs={40}>
          <button
            onClick={() => onToggleCollapse(sectionId)}
            className="p-0.5 hover:bg-accent rounded"
            aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${label}`}
            aria-expanded={!isCollapsed}
          >
            {isCollapsed
              ? <ChevronRight className="h-4 w-4 text-muted-foreground" />
              : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
          </button>
        </Tooltip>

        {/* Label */}
        <span className="text-sm font-medium text-foreground">{label}</span>

        <div className="ml-auto flex items-center gap-1">
          {/* Clickable count → open this section full-page (Gmail) */}
          <button
            onClick={onOpenFullPage}
            disabled={!onOpenFullPage || count === 0}
            className={`text-xs tabular-nums px-1.5 py-0.5 rounded ${onOpenFullPage && count > 0 ? 'hover:bg-accent text-foreground cursor-pointer' : 'text-muted-foreground cursor-default'}`}
          >
            {count > 0 ? `${start.toLocaleString()}–${end.toLocaleString()} of ${displayTotal.toLocaleString()}` : '0'}
          </button>

          {/* Three-dot menu (Gmail: Show more / Show up to / Hide when empty / Manage) */}
          <div className="relative flex">
            <Tooltip content="More" delayMs={40} hidden={showMenu}>
              <button
                onClick={() => onSetSectionMenuId(showMenu ? null : sectionId)}
                className="p-1 hover:bg-accent rounded"
                aria-label="Section options"
                aria-expanded={showMenu}
              >
                <MoreVertical className="h-4 w-4 text-muted-foreground" />
              </button>
            </Tooltip>
            {showMenu && (
              <AnchoredMenu label="Section options" onClose={closeMenu} width={208} height={320} className="rounded-lg bg-popover py-1 text-sm">
                {onOpenFullPage && (
                  <button
                    onClick={() => { onOpenFullPage(); closeMenu(); }}
                    className="w-full px-3 py-2 text-left hover:bg-accent font-medium"
                  >
                    Show more messages
                  </button>
                )}
                {onSetMaxItems && (
                  <>
                    <div className="border-t border-border my-1" />
                    <div className="px-3 pt-1 pb-0.5 text-xs text-muted-foreground">Show up to</div>
                    {SHOW_UP_TO_OPTIONS.map((n) => (
                      <button
                        key={n}
                        onClick={() => { onSetMaxItems(n); closeMenu(); }}
                        className="w-full px-3 py-1.5 text-left hover:bg-accent flex items-center gap-2"
                      >
                        <Check className={`h-3.5 w-3.5 ${currentMax === n ? 'opacity-100' : 'opacity-0'}`} />
                        {n} items
                      </button>
                    ))}
                  </>
                )}
                {onToggleHideWhenEmpty && (
                  <>
                    <div className="border-t border-border my-1" />
                    <button
                      onClick={() => { onToggleHideWhenEmpty(); closeMenu(); }}
                      className="w-full px-3 py-2 text-left hover:bg-accent flex items-center gap-2"
                    >
                      <Check className={`h-3.5 w-3.5 ${hideWhenEmpty ? 'opacity-100' : 'opacity-0'}`} />
                      Hide section when empty
                    </button>
                  </>
                )}
                {onManageSettings && (
                  <>
                    <div className="border-t border-border my-1" />
                    <button
                      onClick={() => { onManageSettings(); closeMenu(); }}
                      className="w-full px-3 py-2 text-left hover:bg-accent"
                    >
                      Manage Inbox settings
                    </button>
                  </>
                )}
              </AnchoredMenu>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
