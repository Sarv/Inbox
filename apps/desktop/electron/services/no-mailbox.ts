import { requireStorage } from '../shared';

import { readRegistryAccounts } from './accounts-registry';

/**
 * There is no mailbox at all: none is open, and the registry lists none. The
 * window asks for its folders, labels and snoozed mail before the first account
 * is added, and the answer is "none", not a failure and an error in the log. A
 * registry that cannot be read throws, and a configured account whose mailbox
 * is not open is not this: both stay the failures they are.
 */
export function hasNoMailbox(): boolean {
  try {
    requireStorage();
    return false;
  } catch {
    return readRegistryAccounts().length === 0;
  }
}
