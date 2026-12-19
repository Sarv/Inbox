/**
 * The window mirrors some of what it keeps in localStorage into main's durable
 * store, fire-and-forget: the account list (`accounts:save`), the active account
 * (`accounts:setActivePointer`) and the managed settings (`appSettings:set` /
 * `appSettings:delete`). Main answers `success: false` when it did not store the
 * value — a failed write, or an account it never saw sign in. Those answers used
 * to be dropped unread.
 *
 * The window's own copy is unchanged when one is, and the account list, the
 * pointer and a setting that differs from main's copy are sent again (the list
 * and every differing setting at each start). But a write main did not store
 * must not look like one it did, so it is logged here.
 */
import { createLogger } from '@sarvinbox/core/logger';

const logger = createLogger('durable-mirror');

/**
 * Log, once the answer arrives, a mirror write main did not store: an answer of
 * `success: false`, or a call that failed. `what` is a fixed description of the
 * kind of value — never an account id, an address or a setting's value. Never
 * throws.
 */
export function warnIfNotStored(what: string, pending: unknown): void {
  void Promise.resolve(pending).then(
    (answer) => {
      if ((answer as { success?: unknown } | null | undefined)?.success === false) {
        logger.warn(`${what} was not stored by the main process`);
      }
    },
    () => logger.warn(`${what} could not be sent to the main process`),
  );
}
