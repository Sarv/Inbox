import type { EmailStore } from '../store/types';

/**
 * The address of the account on screen, or '' when none is known. This, never the
 * profile address from Settings, is what main learns and sorts that account's mail by:
 * the profile holds one address, whichever account is open.
 */
export function activeAccountEmail(state: Pick<EmailStore, 'accounts' | 'activeAccountId'>): string {
  return state.accounts?.find((account) => account.id === state.activeAccountId)?.email?.trim() ?? '';
}
