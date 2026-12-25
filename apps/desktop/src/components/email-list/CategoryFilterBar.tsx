import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { ChevronLeft, ChevronRight, Tag } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useEmailStore } from '../../store/email-store';
import { ALL_INBOXES, allInboxesAccountIds, inboxScopeOf } from '../../store/inbox-scope';
import type { AICategoryCounts, AIBoxTab, CategoryDefinition } from '../aibox/types';
import { ICON_MAP, COLOR_MAP } from '../aibox/types';
import { IconButton } from '../Tooltip';

import { cachedCategoryDefs, getCategoryDefsVersion, keepCategoryDefs, subscribeCategoryDefs } from './CategoryBadges';

const logger = createLogger('CategoryFilterBar');

/** Counting reads the whole mailbox, so not more often than this. */
const REFRESH_MS = 30_000;

interface CategoryPill extends AIBoxTab {
  color: string;
}

const pillsOf = (defs: readonly CategoryDefinition[] | null): CategoryPill[] =>
  (defs ?? []).filter((def) => def.isEnabled).map((def) => ({
    id: def.slug,
    label: def.name,
    icon: ICON_MAP[def.icon] || Tag,
    category: def.slug,
    color: def.color,
  }));

/**
 * One line of pills, always: its height must not change with the numbers in it,
 * or the list below moves. What does not fit is reached by scrolling or with the
 * arrow that shows at the side where there is more.
 */
function PillStrip({ children }: { children: ReactNode }) {
  const strip = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ before: false, after: false });
  const measure = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const before = el.scrollLeft > 1;
    const after = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore((was) => (was.before === before && was.after === after ? was : { before, after }));
  }, []);
  // After every render: a number that arrives makes its pill wider.
  useLayoutEffect(measure);
  useEffect(() => {
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (strip.current) observer?.observe(strip.current);
    return () => { window.removeEventListener('resize', measure); observer?.disconnect(); };
  }, [measure]);
  const step = (direction: 1 | -1) => {
    const el = strip.current;
    if (el) el.scrollLeft += direction * Math.max(80, el.clientWidth * 0.7);
  };
  const arrow = 'pointer-events-auto rounded-full border border-border bg-background text-muted-foreground hover:text-foreground';
  return (
    <div className="relative border-b border-border bg-muted/20 flex-shrink-0">
      <div ref={strip} onScroll={measure} className="flex items-center gap-1.5 px-3 py-2 overflow-x-auto [scrollbar-width:none]">
        {children}
      </div>
      {more.before && (
        <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center bg-gradient-to-r from-background from-50% to-transparent pl-1.5 pr-6">
          <IconButton size="xs" variant="bare" className={arrow} tooltip="Earlier categories" onClick={() => step(-1)} icon={<ChevronLeft className="h-3.5 w-3.5" />} />
        </div>
      )}
      {more.after && (
        <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center bg-gradient-to-l from-background from-50% to-transparent pl-6 pr-1.5">
          <IconButton size="xs" variant="bare" className={arrow} tooltip="More categories" onClick={() => step(1)} icon={<ChevronRight className="h-3.5 w-3.5" />} />
        </div>
      )}
    </div>
  );
}

export function CategoryFilterBar() {
  // Shallow slice-select so the filter bar only re-renders on these fields,
  // not on every unrelated store mutation.
  const {
    viewingAICategory,
    loadAICategoryEmails,
    clearAICategoryView,
    selectFolder,
    selectedFolderId,
    selectedVirtualFolder,
    loadAllEmails,
    loadImportantEmails,
    loadStarredEmails,
    loadSnoozedEmails,
    selectUnifiedInbox,
    viewingSnoozed,
    aiCategoryCountsLastUpdate,
  } = useEmailStore(
    useShallow((s) => ({
      viewingAICategory: s.viewingAICategory,
      loadAICategoryEmails: s.loadAICategoryEmails,
      clearAICategoryView: s.clearAICategoryView,
      selectFolder: s.selectFolder,
      selectedFolderId: s.selectedFolderId,
      selectedVirtualFolder: s.selectedVirtualFolder,
      loadAllEmails: s.loadAllEmails,
      loadImportantEmails: s.loadImportantEmails,
      loadStarredEmails: s.loadStarredEmails,
      loadSnoozedEmails: s.loadSnoozedEmails,
      selectUnifiedInbox: s.selectUnifiedInbox,
      viewingSnoozed: s.viewingSnoozed,
      aiCategoryCountsLastUpdate: s.aiCategoryCountsLastUpdate,
    })),
  );

  // Whose mail the tabs count: the accounts of All Inboxes, or a folder of the account on screen.
  const scope = useEmailStore((s) => inboxScopeOf(s)?.key ?? JSON.stringify([s.activeAccountId, s.selectedFolderId, s.selectedVirtualFolder]));
  // The bar is drawn behind the first-run setup too, where there is no mail to count yet.
  const hasAccount = useEmailStore((s) => !!s.activeAccountId);
  // The numbers with whose they are: those of one inbox are never shown on another.
  const [counted, setCounted] = useState<{ scope: string; counts: AICategoryCounts }>({ scope: '', counts: {} });
  const aiCategoryCounts = counted.scope === scope ? counted.counts : {};
  // From the first paint: this bar goes and comes back with the list each time a mail is closed, and
  // one that filled in a moment later moved the list below it and its restored place.
  useSyncExternalStore(subscribeCategoryDefs, getCategoryDefsVersion);
  const defs = hasAccount ? cachedCategoryDefs() : null;
  const categoryTabs = useMemo(() => pillsOf(defs), [defs]);

  // Load category definitions, which the tabs are built from
  useEffect(() => {
    if (!hasAccount) return;
    const loadDefs = async () => {
      try {
        const result = await window.electronAPI.ai.getCategoryDefinitions();
        if (result.success && result.data) {
          keepCategoryDefs(result.data as CategoryDefinition[]);
        }
      } catch (error) {
        logger.error('Failed to load category definitions:', errorDiagnostic(error));
      }
    };
    loadDefs();
  }, [aiCategoryCountsLastUpdate, hasAccount]);

  // Load AI category counts scoped to the current view. On All Inboxes, sum the
  // counts across every opted-in account so the tab numbers match the unified
  // list; otherwise scope to the active account's selected folder. Nothing is
  // counted while nobody can see it; the numbers are read again on return.
  useEffect(() => {
    if (!hasAccount) return;
    let missed = false;
    let left = false;
    const loadCounts = async () => {
      missed = document.hidden;
      if (missed) return;
      try {
        let counts: AICategoryCounts | undefined;
        if (selectedVirtualFolder === ALL_INBOXES) {
          const result = await window.electronAPI.accounts.unifiedCategoryCounts(allInboxesAccountIds(useEmailStore.getState().accounts));
          if (result.success && result.data) counts = result.data as AICategoryCounts;
        } else {
          const result = await window.electronAPI.ai.getCategoryCounts(selectedFolderId ?? undefined);
          if (result.success && result.data) counts = result.data as AICategoryCounts;
        }
        // An answer that comes after the user went to another inbox is that one's no more.
        if (counts && !left) setCounted({ scope, counts });
      } catch (error) {
        logger.error('Failed to load AI category counts:', errorDiagnostic(error));
      }
    };
    const onVisibility = () => { if (missed) void loadCounts(); };
    void loadCounts();
    const interval = setInterval(() => void loadCounts(), REFRESH_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      left = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [aiCategoryCountsLastUpdate, hasAccount, scope, selectedFolderId, selectedVirtualFolder]);

  // Don't render if no categories defined
  if (categoryTabs.length === 0) {
    return null;
  }

  const handleAllClick = () => {
    // Reload the underlying view BEFORE clearing AI category — view setters
    // guard on viewingAICategory to decide whether a reload is needed. If we
    // clear first, the guard sees null and skips the reload, leaving stale
    // category emails on screen. Handle folder, virtual folder, and snoozed.
    const { searchQuery } = useEmailStore.getState();
    if (!searchQuery) {
      if (selectedFolderId) {
        selectFolder(selectedFolderId);
      } else if (selectedVirtualFolder === ALL_INBOXES) {
        selectUnifiedInbox();
      } else if (selectedVirtualFolder === 'virtual-all') {
        loadAllEmails();
      } else if (selectedVirtualFolder === 'virtual-important') {
        loadImportantEmails();
      } else if (selectedVirtualFolder === 'virtual-starred') {
        loadStarredEmails();
      } else if (viewingSnoozed) {
        loadSnoozedEmails();
      }
    }
    clearAICategoryView();
  };

  const handleCategoryClick = (slug: string) => {
    if (viewingAICategory === slug) {
      // Clicking the active pill deselects it
      handleAllClick();
    } else {
      loadAICategoryEmails(slug);
    }
  };

  const isAllActive = !viewingAICategory;

  return (
    <PillStrip>
      {/* "All" pill */}
      <button
        onClick={handleAllClick}
        className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium transition-colors whitespace-nowrap ${
          isAllActive
            ? 'bg-primary text-primary-foreground'
            : 'text-muted-foreground hover:text-foreground hover:bg-accent'
        }`}
      >
        All
      </button>

      {/* Category pills */}
      {categoryTabs.map((tab) => {
        const Icon = tab.icon;
        const count = tab.category ? (aiCategoryCounts[tab.category] || 0) : 0;
        const isActive = viewingAICategory === tab.id;
        const colorSet = COLOR_MAP[tab.color] || COLOR_MAP.blue;

        return (
          <button
            key={tab.id}
            onClick={() => handleCategoryClick(tab.id)}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium transition-colors whitespace-nowrap border ${
              isActive
                ? `${colorSet.bg} ${colorSet.text} ${colorSet.border}`
                : 'text-muted-foreground hover:text-foreground hover:bg-accent border-transparent'
            }`}
          >
            <Icon className="h-3 w-3" />
            <span>{tab.label}</span>
            {count > 0 && (
              <span className={`px-1.5 py-0.5 text-[10px] rounded-full ${
                isActive ? 'bg-black/10' : 'bg-muted'
              }`}>
                {count}
              </span>
            )}
          </button>
        );
      })}
    </PillStrip>
  );
}
