import { accountLogLabel, createLogger, FAILURE_CODES, UserFacingError } from '@sarvinbox/core';

import {
  getAllAccountRuntimes,
  getSyncEngine,
  requireStorage,
  getStorageFor,
  getSyncEngineFor,
  getCurrentAccountId,
} from '../shared';

import { isRegisteredAccountId } from './accounts-registry';
import { ensureAccountRuntime } from './accounts-runtime';

type AccountStorage = ReturnType<typeof requireStorage>;
type AccountSyncEngine = ReturnType<typeof getSyncEngine>;

const logger = createLogger('account-target');

/**
 * What a request naming an account that cannot be opened is told (an unknown
 * or removed account, one held for maintenance, the primary not established).
 * Fixed words: an account id spells its owner's address
 * (`acct-<local part>-<domain>--<host>`), and this text reaches the window and
 * the log lines of every caller that logs the error.
 */
export const ACCOUNT_UNAVAILABLE_MESSAGE = 'This account is not available right now.';

/** The `code` of an {@link AccountUnavailableError}: what callers branch on, never the text. */
export const ACCOUNT_UNAVAILABLE = FAILURE_CODES.ACCOUNT_UNAVAILABLE;

/**
 * A named account that cannot be resolved. Typed and coded so a caller can
 * tell "that account is not here" from any other failure without reading the
 * message; it carries NO account id (not even as a property — a caller that
 * logs the error object whole would print it). A caller with a more specific
 * sentence (the Outbox: "the account this message is sent from") passes it.
 *
 * A {@link UserFacingError}: its words are fixed and written for the user, so
 * an IPC answer (`ipcFailure`) and the handler safety net show them as they
 * are, with the code, instead of a generic fallback.
 */
export class AccountUnavailableError extends UserFacingError {
  declare readonly code: typeof ACCOUNT_UNAVAILABLE;
  constructor(message: string = ACCOUNT_UNAVAILABLE_MESSAGE) {
    super(message, { code: ACCOUNT_UNAVAILABLE });
    this.name = 'AccountUnavailableError';
  }
}

/** Whether `error` says a named account could not be resolved ({@link AccountUnavailableError}). */
export function isAccountUnavailableError(error: unknown): error is AccountUnavailableError {
  return (error as { code?: unknown } | null)?.code === ACCOUNT_UNAVAILABLE;
}

/** The refusal for `accountId`: logged by its label only, thrown with fixed words. */
function accountUnavailable(accountId: string): AccountUnavailableError {
  logger.warn(`[Accounts] ${accountLogLabel(accountId)} is not available (not configured, removed or held)`);
  return new AccountUnavailableError();
}

/** What {@link requireTargetAccountId} refuses with (fixed words, shown as written). */
export const TARGET_ACCOUNT_UNAVAILABLE_MESSAGE = 'The attachment account is unavailable. Select its mailbox and try again.';

/**
 * Resolve a download's owner once, without falling back from a named mailbox.
 * Refuses with an {@link AccountUnavailableError} (code ACCOUNT_UNAVAILABLE),
 * so the window is told the sentence and the code, never a generic failure.
 */
export function requireTargetAccountId(accountId?: string): string {
  const target = accountId === undefined ? getCurrentAccountId() : accountId;
  if (typeof target !== 'string' || !target || !isRegisteredAccountId(target)) {
    throw new AccountUnavailableError(TARGET_ACCOUNT_UNAVAILABLE_MESSAGE);
  }
  return target;
}

/**
 * The storage + sync engine of one SPECIFIC, non-active account: its open
 * runtime, or — only when the registry lists it — one opened now. Null when
 * the account cannot be resolved (unknown or removed, held for maintenance,
 * primary not established yet). A registry that cannot be read throws.
 *
 * The registry is checked HERE as well as inside `ensureAccountRuntime`, so
 * this module's promise ("never a database created for an id that is not
 * configured") does not rest on a check two modules away.
 */
async function lookupAccountRuntime(
  accountId: string,
): Promise<{ storage: AccountStorage; syncEngine: AccountSyncEngine } | null> {
  let storage = getStorageFor(accountId);
  let syncEngine = getSyncEngineFor(accountId);
  if (!storage) {
    if (!isRegisteredAccountId(accountId)) return null;
    const rt = await ensureAccountRuntime(accountId);
    storage = rt?.storage ?? null;
    syncEngine = rt?.syncEngine ?? null;
  }
  return storage ? { storage, syncEngine } : null;
}

/**
 * Resolve an operation's storage and sync engine, honoring a per-row
 * `accountId` (the unified "All Inboxes" view shows rows of non-active
 * accounts). With no id, or the active account's id, it is the active account
 * (the single-account path). A NAMED account must resolve to its own runtime:
 * an unknown, removed or unavailable one is an error the caller sees, NEVER a
 * fall back to the active mailbox.
 *
 * There used to be a lenient twin that fell back to the active account. For an
 * email-id key that only turned into "Email not found" (email ids are random
 * per insert, so another account's id is in no other database) — but thread
 * ids, Message-IDs, sender addresses, label and folder names exist in EVERY
 * account's database, and on that fallback "trust this sender" bypassed the
 * spam filter in the wrong mailbox, a discard deleted the active account's
 * drafts of the same conversation, and a label was created in the wrong
 * mailbox. No flow needed the fallback, so it is gone; every caller resolves
 * strictly.
 *
 * `accountId` in the result says whose storage it is: the named account, or
 * the active account's id (null on the pre-account default slot) — what
 * per-account stores (the attachment cache, draft meeting metadata) key by.
 *
 * Lives here rather than in the IPC module because the `sarv-attachment://`
 * protocol handler needs the same resolution and must not import the IPC layer.
 */
export async function resolveNamedOrActiveAccountTarget(
  accountId?: string | null,
): Promise<{ storage: AccountStorage; syncEngine: AccountSyncEngine; accountId: string | null }> {
  const activeId = getCurrentAccountId();
  if (!accountId || accountId === activeId) {
    return { storage: requireStorage(), syncEngine: getSyncEngine(), accountId: activeId };
  }
  const found = await lookupAccountRuntime(accountId);
  if (!found) throw accountUnavailable(accountId);
  return { ...found, accountId };
}

/**
 * STRICT: the storage of exactly `accountId`, or a throw — NEVER another
 * account's, and never a database created for an id that is not configured.
 *
 *   * the active account → its storage (`requireStorage`);
 *   * another account → its open runtime, or — only when the registry lists
 *     it — one opened now;
 *   * anything else (an unknown or removed account, maintenance, no id) →
 *     throws; an unreadable registry throws too.
 *
 * A cache keyed by thread id is why: the same thread id exists in every
 * account's database, so a fallback would silently read account A's cached
 * split for account B's thread, or write B's result into A's database. A
 * failed lookup has to be an error the caller sees.
 */
export async function requireAccountStorage(accountId: string): Promise<AccountStorage> {
  if (typeof accountId !== 'string' || accountId === '') {
    throw new Error('requireAccountStorage: an account id is required');
  }
  if (accountId === getCurrentAccountId()) return requireStorage();
  const found = await lookupAccountRuntime(accountId);
  if (!found) throw accountUnavailable(accountId);
  return found.storage;
}

/**
 * The storage a renderer request names: exactly `accountId` when it gives one
 * ({@link requireAccountStorage} — strict, never another account's), or the
 * active account's when it gives none (the single-account path, and callers
 * that predate per-account routing).
 *
 * The storage-only spelling of {@link resolveNamedOrActiveAccountTarget}: a
 * sender address is in every mailbox, and a fallback would write account B's
 * choice into account A's database.
 */
export async function requireNamedOrActiveStorage(accountId?: string | null): Promise<AccountStorage> {
  return accountId ? requireAccountStorage(accountId) : requireStorage();
}

/**
 * Every OPEN account's storage — the active one first, each storage once (the
 * pre-account default slot and the primary's runtime can share one).
 * `accountId` is null for the default slot, which has no id yet; each caller
 * labels it for its own purpose.
 *
 * OPEN runtimes only: a configured account whose runtime is not open this
 * session is NOT listed. Anything that must reach every CONFIGURED account
 * (Settings → Clear Cache) iterates `readRegistryAccounts()` and resolves each
 * one through {@link requireAccountStorage} instead.
 */
export function openAccountStorages(): Array<{ accountId: string | null; storage: AccountStorage }> {
  const seen = new Set<AccountStorage>();
  const out: Array<{ accountId: string | null; storage: AccountStorage }> = [];
  try {
    const active = requireStorage();
    out.push({ accountId: getCurrentAccountId() ?? null, storage: active });
    seen.add(active);
  } catch { /* no active storage yet */ }
  for (const [accountId, rt] of getAllAccountRuntimes()) {
    if (rt.storage && !seen.has(rt.storage)) {
      out.push({ accountId, storage: rt.storage });
      seen.add(rt.storage);
    }
  }
  return out;
}
