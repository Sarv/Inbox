// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';

import type { PendingFilterDraft } from '../../../../src/utils/filter-draft-bridge';
import { consumePendingFilterDraft, filterDraftFromSender, openFilterEditor, setPendingFilterDraft } from '../../../../src/utils/filter-draft-bridge';

const draft = (name: string): PendingFilterDraft => ({
  name,
  matchType: 'all',
  conditions: [{ field: 'from', operator: 'contains', value: 'billing@' } as PendingFilterDraft['conditions'][number]],
});

// A module-level singleton (deliberately not a CustomEvent) so the Advanced
// Search panel can stash a draft and navigate to Settings → Filters without a
// mount-timing race. The consume-once contract is what keeps a stale draft from
// re-populating the form the next time the tab mounts.
describe('filter-draft-bridge', () => {
  beforeEach(() => {
    consumePendingFilterDraft(); // reset the module singleton between tests
  });

  it('returns null when nothing has been stashed', () => {
    expect(consumePendingFilterDraft()).toBeNull();
  });

  it('hands back the stashed draft on the first consume', () => {
    const d = draft('Billing');
    setPendingFilterDraft(d);
    expect(consumePendingFilterDraft()).toBe(d); // same object — conditions are passed by reference
  });

  it('CLEARS the draft after one consume (a second mount must not re-prefill)', () => {
    setPendingFilterDraft(draft('Billing'));
    consumePendingFilterDraft();
    expect(consumePendingFilterDraft()).toBeNull();
  });

  it('lets the newest stash win when set twice before a consume', () => {
    setPendingFilterDraft(draft('first'));
    setPendingFilterDraft(draft('second'));
    expect(consumePendingFilterDraft()?.name).toBe('second');
    expect(consumePendingFilterDraft()).toBeNull();
  });

  it('preserves matchType and conditions verbatim', () => {
    const d: PendingFilterDraft = { ...draft('Any-match'), matchType: 'any' };
    setPendingFilterDraft(d);
    const got = consumePendingFilterDraft();
    expect(got?.matchType).toBe('any');
    expect(got?.conditions).toHaveLength(1);
  });
});

describe('filterDraftFromSender', () => {
  // Breaks: "Filter messages like this" opens a filter that matches the wrong
  // mail, or starts with an action the user never chose.
  it('matches mail from the sender, with no action chosen yet', () => {
    expect(filterDraftFromSender('  noreply@email.alibaba.com ')).toEqual({
      name: 'From noreply@email.alibaba.com',
      matchType: 'all',
      conditions: [{ field: 'from', operator: 'contains', value: 'noreply@email.alibaba.com' }],
      actions: [],
    });
  });

  // Breaks: made from mail of another account in All Inboxes, the filter is saved
  // in the active one, where that mail never comes.
  it('belongs to the account the mail is in', () => {
    expect(filterDraftFromSender('a@x.test', 'acct-2')).toMatchObject({ accountId: 'acct-2' });
  });

  // Breaks: an email with no sender opens a filter that matches every email
  // (an empty "contains" condition), or the menu item throws.
  it.each([[''], ['   '], [null], [undefined], [42]])('gives no draft for %p', (value) => {
    expect(filterDraftFromSender(value as string)).toBeNull();
  });
});

describe('openFilterEditor', () => {
  // Breaks: the menu item and Advanced Search's "Create filter" stash a draft
  // but never open Settings → Filters, or open it without the draft.
  it('stashes the draft and asks the app to open Settings → Filters', () => {
    const opened = vi.fn();
    const listener = (event: Event) => opened((event as CustomEvent).detail);
    document.addEventListener('sarvinbox:open-settings', listener);
    try {
      const d = draft('Billing');
      openFilterEditor(d);
      expect(opened).toHaveBeenCalledWith({ tab: 'filters' });
      expect(consumePendingFilterDraft()).toBe(d);
    } finally {
      document.removeEventListener('sarvinbox:open-settings', listener);
    }
  });
});
