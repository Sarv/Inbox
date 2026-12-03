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

/** Resolve a download's owner once, without falling back from a named mailbox. */
export function requireTargetAccountId(accountId?: string): string {
  const target = accountId === undefined ? getCurrentAccountId() : accountId;
  if (typeof target !== 'string' || !target || !isRegisteredAccountId(target)) {
    throw new Error('The attachment account is unavailable. Select its mailbox and try again.');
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
  if (!found) throw new Error(`Account ${accountId} is not available`);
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
  if (!found) throw new Error(`Account ${accountId} is not available`);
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
