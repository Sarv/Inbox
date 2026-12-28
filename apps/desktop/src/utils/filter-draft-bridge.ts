// Hands a pre-filled filter draft (from Advanced Search, or "Filter messages
// like this" on an email) to the Filters settings tab. A tiny module-level
// singleton rather than a CustomEvent so there is no mount-timing race: the
// caller stashes the draft and navigates to Settings → Filters, and FiltersTab
// consumes it once, on mount.

import type { FilterAction, FilterCondition } from '@sarvinbox/core';

export interface PendingFilterDraft {
  name: string;
  matchType: 'all' | 'any';
  conditions: FilterCondition[];
  /**
   * The actions to start with, besides "Skip AI checks" (always ticked on a
   * new filter). Omitted: the editor's usual first action row.
   */
  actions?: FilterAction[];
  /** Whose filter it becomes: the account of the mail it was made from. Omitted: the active one. */
  accountId?: string;
}

/**
 * The draft "Filter messages like this" opens: mail from this sender, with
 * only "Skip AI checks" chosen, so saving as is keeps the AI away from it and
 * any other action is the user's own pick. It is a filter of the account the
 * mail is in, which in All Inboxes is not always the active one. Null when
 * there is no address.
 */
export function filterDraftFromSender(address: string | null | undefined, accountId?: string): PendingFilterDraft | null {
  const sender = typeof address === 'string' ? address.trim() : '';
  if (!sender) return null;
  return {
    name: `From ${sender}`,
    matchType: 'all',
    conditions: [{ field: 'from', operator: 'contains', value: sender }],
    actions: [],
    accountId,
  };
}

let pending: PendingFilterDraft | null = null;

/** Stash a draft for the Filters tab to pick up when it next mounts. */
export function setPendingFilterDraft(draft: PendingFilterDraft): void {
  pending = draft;
}

/** Read and clear the stashed draft (returns null when there is none). */
export function consumePendingFilterDraft(): PendingFilterDraft | null {
  const draft = pending;
  pending = null;
  return draft;
}

/**
 * Open Settings → Filters with this draft in the editor. The one way any
 * screen starts a pre-filled filter (Advanced Search's "Create filter", an
 * email's "Filter messages like this").
 */
export function openFilterEditor(draft: PendingFilterDraft): void {
  setPendingFilterDraft(draft);
  document.dispatchEvent(new CustomEvent('sarvinbox:open-settings', { detail: { tab: 'filters' } }));
}
