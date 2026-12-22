/**
 * Which account's outbox a request means — named, never guessed.
 *
 * Outbox rows (`pending_sends`) and IMAP operation rows (`pending_operations`)
 * are numbered per account database: send 5 exists in every account that has
 * sent five mails. A row id alone therefore says nothing about WHOSE row it is.
 * Resolved against "the active account", an account switch during the undo
 * window (or an Outbox tab loaded before the switch) released, cancelled,
 * moved, retried or discarded a DIFFERENT account's send. So every action that
 * takes a row id names the owning account, and that account is resolved
 * strictly (`requireAccountStorage`): exactly that account, opened only if the
 * registry lists it, or an error. No account named is an error too.
 *
 * The owner of a new held or scheduled send is decided by main when it is
 * persisted ({@link outboxOwnerForSend}) and handed back to the window, which
 * names it on every later action on that row.
 */

import { accountLogLabel, createLogger, failureCause, UserFacingError, type SendQueue } from '@sarvinbox/core';

import { getCurrentAccountId } from '../shared';

import { AccountUnavailableError, requireAccountStorage } from './account-target';
import { getOutboxQueueForAccount } from './outbox-service';

const logger = createLogger('outbox-target');

/** What a row action without an account is told. */
export const OUTBOX_ACCOUNT_REQUIRED_MESSAGE = 'This Outbox action does not say which account the message belongs to.';

/** What a send is told when no account is active to send it from. */
export const NO_SENDING_ACCOUNT_MESSAGE = 'No account is active to send from. Open your account and try again.';

/**
 * What an action on a send is told when its account's outbox cannot be opened.
 * Fixed words: the account id spells its owner's address, and this text is
 * shown in the Outbox and the composer and logged by their callers. Thrown as
 * an AccountUnavailableError (account-target.ts) — the same type and code as
 * every strict account lookup, with the Outbox's own sentence.
 */
export const OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE = 'The account this message is sent from is not available right now.';

/**
 * The account a row action names, or a throw: a missing one is never guessed.
 * The refusal is a UserFacingError, so the Outbox and the composer show its
 * sentence rather than their handler's generic fallback (CASA 6.2.1).
 */
export function requireOutboxOwner(accountId: unknown): string {
  if (typeof accountId !== 'string' || accountId === '') throw new UserFacingError(OUTBOX_ACCOUNT_REQUIRED_MESSAGE);
  return accountId;
}

/**
 * The account whose outbox a send from the window is persisted in: the
 * send-as account it names, else the active one. Null when neither exists
 * (the pre-account start-up slot) — the caller refuses then, because the
 * window could not name that outbox again for the undo or "Send now".
 */
export function outboxOwnerForSend(options: { accountId?: unknown } | null | undefined): string | null {
  const named = options?.accountId;
  if (typeof named === 'string' && named !== '') return named;
  return getCurrentAccountId();
}

/**
 * The send queue of exactly `accountId` (which must be given): the one queue
 * of that account's database (outbox-service.ts — for the active account the
 * same queue the periodic drain uses), its runtime opened only if the registry
 * lists it. Throws for anything else, and for a queue not wired yet.
 */
export async function requireOutboxQueueFor(accountId: unknown): Promise<{ accountId: string; queue: SendQueue; storage: OutboxStorage }> {
  const owner = requireOutboxOwner(accountId);
  const storage = await requireOutboxAccount(owner, () => requireAccountStorage(owner));
  const queue = getOutboxQueueForAccount(owner);
  if (!queue.isInitialized()) {
    logger.warn(`[Outbox] ${accountLogLabel(owner)} has no send queue yet`);
    throw new AccountUnavailableError(OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE);
  }
  return { accountId: owner, queue, storage };
}

/**
 * `open()` for the outbox of `owner`, or an AccountUnavailableError with
 * {@link OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE}, whatever `open()` failed with (an
 * unknown account, or a registry that could not be read): the Outbox and the
 * composer say which message's account, in words that never name the account
 * by its id. The log line says which account (`accountLogLabel`) and the kind
 * of failure only.
 */
export async function requireOutboxAccount<T>(owner: string, open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (error) {
    logger.warn(`[Outbox] ${accountLogLabel(owner)} could not be opened (${failureCause(error)})`);
    throw new AccountUnavailableError(OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE);
  }
}

/**
 * The database of exactly `accountId` (which must be given), for a row action
 * that reads or deletes a row without sending it: strict, as
 * {@link requireOutboxQueueFor}, but without needing that account's send queue.
 */
export async function requireOutboxStorageFor(accountId: unknown): Promise<OutboxStorage> {
  const owner = requireOutboxOwner(accountId);
  return requireOutboxAccount(owner, () => requireAccountStorage(owner));
}

/** An account's own database, as {@link requireOutboxQueueFor} resolves it. */
export type OutboxStorage = Awaited<ReturnType<typeof requireAccountStorage>>;
