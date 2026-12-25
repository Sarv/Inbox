/**
 * The accounts the ticked conversations belong to. "All Inboxes" stamps each
 * row with its account; the rows of any other view are the active account's.
 * Move and Copy need exactly one: a folder belongs to one account.
 */
export function selectedAccountIdsOf(
  threads: ReadonlyArray<{ threadId: string; emails: ReadonlyArray<{ accountId?: string | null }> }>,
  selectedThreadIds: ReadonlySet<string>,
  activeAccountId: string | null,
): string[] {
  const accounts = new Set<string>();
  for (const thread of threads) {
    if (!selectedThreadIds.has(thread.threadId)) continue;
    for (const email of thread.emails) {
      const owner = email.accountId || activeAccountId;
      if (owner) accounts.add(owner);
    }
  }
  return [...accounts];
}
