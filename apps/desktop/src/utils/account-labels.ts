import type { Label } from '@sarvinbox/core';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { useEmailStore } from '../store/email-store';

import { createAccountScopedCache } from './account-scoped-cache';

// The labels of the accounts that are NOT the active one. The store holds the
// active account's; "All Inboxes" shows every account's mail, and a label is a
// name and a colour in the account the mail is in.
export const accountLabels = createAccountScopedCache<Label>({
  name: 'labels',
  load: async (accountId) => {
    const res = await window.electronAPI.labels.list(accountId);
    if (!res?.success || !Array.isArray(res.data)) throw new Error('labels:list failed');
    return res.data;
  },
  keyOf: (label) => label.id,
});

/** The labels of this account were changed outside this window: read them again where they are shown. */
export function labelsChangedIn(accountId: string): void {
  const { activeAccountId, loadLabels } = useEmailStore.getState();
  if (accountId === activeAccountId) void loadLabels();
  else if (accountLabels.isLoaded(accountId)) void accountLabels.reload(accountId);
}

const NO_LABELS: Label[] = [];

/** Which account was active when the copies above were made. */
let activeThen: string | null | undefined;

/** The labels of the account a message belongs to; no account, or the active one, is the store's own list. */
export function useLabelsOf(accountId?: string | null): Label[] {
  const own = useEmailStore((s) => s.labels);
  const active = useEmailStore((s) => s.activeAccountId) ?? null;
  const other = accountId && accountId !== active ? accountId : null;

  // An account's labels are edited while it is the active one, so every copy
  // may be out of date once another account is.
  useEffect(() => {
    if (activeThen !== undefined && activeThen !== active) accountLabels.clear();
    activeThen = active;
  }, [active]);

  const others = useSyncExternalStore(
    accountLabels.subscribe,
    useCallback(() => (other ? accountLabels.items(other) as Label[] : NO_LABELS), [other]),
  );
  return other ? others : own;
}
