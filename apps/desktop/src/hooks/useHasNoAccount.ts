import { useEmailStore } from '../store/email-store';

/**
 * Whether the app has no account at all. A screen that reads a mailbox then says so
 * (NoAccountEmptyState) and asks main for nothing: "no mailbox is open" is not a failure.
 */
export const useHasNoAccount = (): boolean => useEmailStore((s) => s.accounts?.length === 0);
