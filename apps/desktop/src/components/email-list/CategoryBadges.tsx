import { Tag } from 'lucide-react';
import { memo, useEffect, useMemo, useState, useRef, useSyncExternalStore } from 'react';

import { ICON_MAP, COLOR_MAP } from '../aibox/types';
import type { CategoryDefinition } from '../aibox/types';

// Cache category definitions so we don't re-fetch per row. ALL of them: mail keeps the
// mark of a category that was switched off, and its pill still needs the name.
let cachedDefs: CategoryDefinition[] | null = null;
let defsPromise: Promise<CategoryDefinition[]> | null = null;
// Set by clearCategoryBadgeCache: the defs are kept (and still answered from)
// but re-read on the next load. See there for why they are not dropped.
let defsStale = false;

// Observers of the definitions — the remote-image decision re-runs when the
// enabled slugs change (it gates categorized-mail auto-load), instead of an open
// message keeping the banner until the reader navigates away and back; and a
// list's title follows a category that is renamed.
const defsListeners = new Set<() => void>();
let defsVersion = 0;
const enabledSlugs = (defs: CategoryDefinition[] | null) => (defs ?? []).filter((d) => d.isEnabled).map((d) => d.slug);
const defsKey = (defs: CategoryDefinition[] | null) => JSON.stringify((defs ?? []).map((d) => [d.slug, d.name, d.icon, d.color, d.isEnabled]));

/** Keep definitions that were read, here or by the bar above the list, and tell the observers if they changed. */
export function keepCategoryDefs(defs: CategoryDefinition[]): void {
  const changed = cachedDefs === null || defsKey(defs) !== defsKey(cachedDefs);
  cachedDefs = defs;
  defsStale = false;
  if (!changed) return;
  defsVersion += 1;
  defsListeners.forEach((l) => l());
}

/** The definitions read last, all of them; null before the first read. */
export const cachedCategoryDefs = (): CategoryDefinition[] | null => cachedDefs;

function loadDefs(): Promise<CategoryDefinition[]> {
  if (cachedDefs && !defsStale) return Promise.resolve(cachedDefs);
  if (defsPromise) return defsPromise;
  // Asked from a resolved promise, so a missing bridge (a window before
  // preload ran, a test) is a failed load the catch below retries — never a
  // synchronous throw into whoever wanted the slugs warm (an account switch).
  defsPromise = Promise.resolve().then(() => window.electronAPI.ai.getCategoryDefinitions()).then(result => {
    if (result.success && result.data) {
      keepCategoryDefs(result.data as CategoryDefinition[]);
    } else {
      defsPromise = null; // Allow retry on next call
    }
    return cachedDefs || [];
  }).catch(() => {
    defsPromise = null; // Allow retry on next call
    return cachedDefs || [];
  });
  return defsPromise;
}

/** Be told when the category definitions change (first load included). */
export function subscribeCategoryDefs(listener: () => void): () => void {
  defsListeners.add(listener);
  return () => { defsListeners.delete(listener); };
}

/** Changes whenever {@link subscribeCategoryDefs} fires — a `useSyncExternalStore` snapshot. */
export function getCategoryDefsVersion(): number {
  return defsVersion;
}

/**
 * Enabled AI-category slugs, synchronously, from the module cache (populated by
 * the badge components on first render). Returns [] until loaded — callers that
 * gate on "is this mail AI-categorized" (e.g. remote-image auto-load) treat an
 * empty set as "unknown → don't auto-load", which is the safe default and
 * self-corrects once the list has rendered once (defs load early).
 */
export function getCachedCategorySlugs(): string[] {
  if (defsStale && !defsPromise) void loadDefs();
  return enabledSlugs(cachedDefs);
}

// Kick off a load if nothing has yet, so the slug cache is warm for the gate
// even before any badge renders. Fire-and-forget; safe to call repeatedly.
export function warmCategoryDefs(): void {
  void loadDefs();
}

// Batch category loading — collect email IDs and fetch in one call
const pendingIds = new Set<string>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;
let batchCache: Record<string, string[]> = {};
let batchListeners: (() => void)[] = [];

// Cap the badge cache. It's cleared wholesale on sync/categorization events,
// but between those it accumulates one entry per distinct email scrolled past
// — unbounded over a long session on a large mailbox. Evict oldest (Record
// preserves insertion order) beyond the cap; a re-scrolled row simply
// re-requests. Entries are small string arrays, so the window can be generous.
const MAX_BATCH_CACHE = 2000;

function requestCategories(emailId: string, cb: () => void): string[] | null {
  if (batchCache[emailId] !== undefined) return batchCache[emailId];
  pendingIds.add(emailId);
  batchListeners.push(cb);
  if (!batchTimer) {
    batchTimer = setTimeout(flushBatch, 50);
  }
  return null;
}

async function flushBatch(retryAttempt = 0) {
  batchTimer = null;
  const ids = Array.from(pendingIds);
  const listeners = [...batchListeners];
  pendingIds.clear();
  batchListeners = [];
  if (ids.length === 0) return;
  try {
    const result = await window.electronAPI.ai.getEmailCategoriesBatch(ids);
    if (result.success && result.data) {
      for (const id of ids) {
        batchCache[id] = result.data[id] || [];
      }
      const keys = Object.keys(batchCache);
      if (keys.length > MAX_BATCH_CACHE) {
        for (const stale of keys.slice(0, keys.length - MAX_BATCH_CACHE)) {
          delete batchCache[stale];
        }
      }
      listeners.forEach(cb => cb());
    } else {
      retryBatch(ids, listeners, retryAttempt);
    }
  } catch {
    retryBatch(ids, listeners, retryAttempt);
  }
}

function retryBatch(ids: string[], listeners: (() => void)[], attempt: number) {
  if (attempt < 3) {
    const delay = [500, 1000, 2000][attempt];
    for (const id of ids) pendingIds.add(id);
    batchListeners.push(...listeners);
    batchTimer = setTimeout(() => flushBatch(attempt + 1), delay);
  } else {
    // Give up after max retries — notify with empty so component doesn't hang
    listeners.forEach(cb => cb());
  }
}

// Clear cache when AI processing finishes (to pick up new categories).
//
// The per-email categories are dropped; the DEFINITIONS are only marked stale
// and re-read, never blanked. This runs on every sync that brings new mail, and
// a blank slug list reads as "nothing is categorized" to everything that asks
// synchronously — for one round trip the list filters showed the wrong mail,
// and an open message's images (remote images "From categorized mail") blinked
// off and back on.
export function clearCategoryBadgeCache() {
  batchCache = {};
  defsStale = true;
  defsPromise = null;
  // A pill on screen asked once, when it was mounted, so it is asked for again here. An answer
  // that did not come leaves it as it is.
  for (const emailId of badgeSubscribers.keys()) {
    requestCategories(emailId, () => {
      const categories = batchCache[emailId];
      if (categories) badgeSubscribers.get(emailId)?.forEach((show) => show(categories));
    });
  }
}

// Live per-email subscribers. CategoryBadges is otherwise non-reactive (it only
// fetches on mount), so when the background pipeline categorizes an email we
// push the fresh categories straight into the cache AND notify any MOUNTED
// badge for that email — so the tag appears instantly, for any account, with no
// refresh or remount.
const badgeSubscribers = new Map<string, Set<(cats: string[]) => void>>();

/** Update an email's categories in-place and re-render its mounted badge. */
export function applyEmailCategories(emailId: string, categories: string[]): void {
  if (!emailId) return;
  batchCache[emailId] = Array.isArray(categories) ? categories : [];
  const subs = badgeSubscribers.get(emailId);
  if (subs) subs.forEach(cb => { try { cb(batchCache[emailId]); } catch { /* ignore */ } });
}

/**
 * What a pill says when this account has no definition for its slug (mail of another account
 * in All Inboxes): the slug in words, and never one that was generated.
 */
function wordsOf(slug: string): string {
  if (/^category_[0-9a-f]{8}$/.test(slug)) return 'Category';
  const words = slug.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The name of a category as the user gave it, for the title of its page. Its slug
 * in words until the definitions are read, or when this account has none for it.
 */
export function useCategoryName(slug: string | null | undefined): string | null {
  useSyncExternalStore(subscribeCategoryDefs, getCategoryDefsVersion);
  useEffect(() => { if (slug) warmCategoryDefs(); }, [slug]);
  return slug ? cachedDefs?.find((def) => def.slug === slug)?.name || wordsOf(slug) : null;
}

interface CategoryBadgesProps {
  emailId: string;
  /** Icons without names. */
  compact?: boolean;
  /** In a flex row with little room these give way before anything else: the names are cut, down to the icon, and then all but the first icon. */
  givesWay?: boolean;
}

export const CategoryBadges = memo(function CategoryBadges({ emailId, compact = false, givesWay = false }: CategoryBadgesProps) {
  const [categories, setCategories] = useState<string[] | null>(null);
  const [defs, setDefs] = useState<CategoryDefinition[]>(cachedDefs || []);
  const mountedRef = useRef(true);

  // Precompute a slug -> definition lookup once per defs change instead of
  // scanning the whole defs array for every badge on every render.
  const defBySlug = useMemo(() => new Map(defs.map(d => [d.slug, d])), [defs]);

  useEffect(() => {
    mountedRef.current = true;
    loadDefs().then(d => { if (mountedRef.current) setDefs(d); });

    const cached = requestCategories(emailId, () => {
      if (mountedRef.current) {
        setCategories(batchCache[emailId] || []);
      }
    });
    if (cached !== null) setCategories(cached);

    // Subscribe so a live categorization event updates this badge in place.
    let subs = badgeSubscribers.get(emailId);
    if (!subs) { subs = new Set(); badgeSubscribers.set(emailId, subs); }
    const onLiveUpdate = (cats: string[]) => { if (mountedRef.current) setCategories(cats); };
    subs.add(onLiveUpdate);

    return () => {
      mountedRef.current = false;
      const s = badgeSubscribers.get(emailId);
      if (s) { s.delete(onLiveUpdate); if (s.size === 0) badgeSubscribers.delete(emailId); }
    };
  }, [emailId]);

  if (!categories || categories.length === 0) return null;

  return (
    <span className={`flex items-center gap-0.5 ${givesWay ? 'min-w-6 shrink-[999] overflow-hidden' : 'shrink-0'}`}>
      {categories.map(slug => {
        const def = defBySlug.get(slug);
        const name = def?.name || wordsOf(slug);
        const Icon = def ? (ICON_MAP[def.icon] || Tag) : Tag;
        const colorSet = def ? (COLOR_MAP[def.color] || COLOR_MAP.blue) : COLOR_MAP.blue;
        return (
          <span
            key={slug}
            className={`inline-flex items-center gap-0.5 ${compact ? 'p-0.5' : 'px-1.5 py-0.5'} ${givesWay ? 'min-w-6 overflow-hidden' : ''} rounded text-[10px] font-medium border ${colorSet.bg} ${colorSet.border} ${colorSet.text}`}
            title={name}
          >
            <Icon className="h-2.5 w-2.5 shrink-0" />
            {!compact && <span className={`leading-none ${givesWay ? 'min-w-0 truncate' : ''}`}>{name}</span>}
          </span>
        );
      })}
    </span>
  );
});
