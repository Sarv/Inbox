import { createLogger, errorDiagnostic } from '@sarvinbox/core';

import { readOwnAddressNames } from './accounts-registry';

const logger = createLogger('own-contact-names');

/** What the repair needs of an open account's storage. */
interface OwnNameStore {
  repairOwnContactNames(own: ReadonlyMap<string, string | null>): number;
}

/**
 * Put the user's own name (or none) on the contacts of their own addresses,
 * undoing a name some message gave them. New mail can no longer do that (the
 * storage asks `readOwnAddresses` first); this repairs what is already saved,
 * and follows a new account or a changed Full Name.
 *
 * One storage is enough, since every account shares one contact directory; the
 * next is tried only if that one fails. When the registry cannot be read,
 * nothing is changed: which addresses are the user's is then unknown.
 *
 * Returns how many contacts changed. Logs counts only, never a name or address.
 */
export function repairOwnContactNames(storages: readonly object[]): number {
  if (!storages.length) return 0;
  let own: Map<string, string | null>;
  try {
    own = readOwnAddressNames();
  } catch (error) {
    logger.warn('[Contacts] Own names not checked: the accounts could not be read', errorDiagnostic(error));
    return 0;
  }
  if (!own.size) return 0;
  for (const storage of storages) {
    try {
      const repaired = (storage as OwnNameStore).repairOwnContactNames(own);
      if (repaired) logger.info(`[Contacts] Corrected the name on ${repaired} of the user's own addresses`);
      return repaired;
    } catch (error) {
      logger.warn('[Contacts] Own names not corrected:', errorDiagnostic(error));
    }
  }
  return 0;
}
