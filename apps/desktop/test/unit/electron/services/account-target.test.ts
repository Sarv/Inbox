import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: which account's database an operation lands
// in. The first-email split cache is keyed by thread id, and the same thread id
// exists in every account's database (it is derived from the headers), so the
// strict resolver must never quietly hand back the ACTIVE account's storage for
// another account — that is a silent read of the wrong cache, or a write of
// account B's split into account A's database — nor CREATE a database for an id
// that is not a configured account. There is no lenient resolver any more: a
// named account that cannot be resolved is an error for every caller.

const h = vi.hoisted(() => ({
  current: 'acct-a' as string | null,
  storages: new Map<string, unknown>(),
  engines: new Map<string, unknown>(),
  runtimes: [] as Array<[string, { storage: unknown }]>,
  registry: ['acct-a', 'acct-b', 'acct-c'] as string[],
  registryError: null as Error | null,
  active: { name: 'active-storage' } as unknown,
  activeEngine: { name: 'active-engine' } as unknown,
  created: [] as string[],
}));

vi.mock('../../../../electron/shared', () => ({
  getCurrentAccountId: () => h.current,
  requireStorage: () => {
    if (!h.active) throw new Error('Storage not initialized');
    return h.active;
  },
  getSyncEngine: () => h.activeEngine,
  getStorageFor: (id: string) => h.storages.get(id) ?? null,
  getSyncEngineFor: (id: string) => h.engines.get(id) ?? null,
  getAllAccountRuntimes: () => h.runtimes,
}));
// Deliberately PERMISSIVE: this ensureAccountRuntime opens (creates, migrates,
// registers) a database for ANY id it is handed. Production's checks the
// registry too, but these tests prove account-target's OWN check — its promise
// must not rest on a check two modules away.
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async (id: string) => {
    h.created.push(id);
    const rt = { storage: { name: `storage-${id}` }, syncEngine: { name: `engine-${id}` } };
    h.storages.set(id, rt.storage);
    h.engines.set(id, rt.syncEngine);
    return rt;
  }),
}));
vi.mock('../../../../electron/services/accounts-registry', () => {
  const readRegistryAccounts = vi.fn(() => {
    if (h.registryError) throw h.registryError;
    return h.registry.map((id) => ({ id, email: `${id}@x.test` }));
  });
  // As in production: the membership check reads through the THROWING reader.
  return { readRegistryAccounts, isRegisteredAccountId: (id: string) => readRegistryAccounts().some((a) => a.id === id) };
});

import {
  openAccountStorages,
  requireAccountStorage,
  requireNamedOrActiveStorage,
  requireTargetAccountId,
  TARGET_ACCOUNT_UNAVAILABLE_MESSAGE,
  resolveNamedOrActiveAccountTarget,
  ACCOUNT_UNAVAILABLE,
  ACCOUNT_UNAVAILABLE_MESSAGE,
  AccountUnavailableError,
  isAccountUnavailableError,
} from '../../../../electron/services/account-target';
import { readRegistryAccounts } from '../../../../electron/services/accounts-registry';
import { ensureAccountRuntime } from '../../../../electron/services/accounts-runtime';

const B = { name: 'storage-b' };

// Changed deliberately (1.5.3): a named account that cannot be resolved is
// refused with fixed words now — an AccountUnavailableError whose message is
// ACCOUNT_UNAVAILABLE_MESSAGE. It used to be "Account <id> is not available",
// and an id spells its owner's address, which then reached the window and the
// log lines of every caller that logged the error.
const unavailable = new AccountUnavailableError();

beforeEach(() => {
  h.current = 'acct-a';
  h.storages = new Map<string, unknown>([['acct-b', B]]);
  h.engines = new Map<string, unknown>([['acct-b', { name: 'engine-b' }]]);
  h.runtimes = [];
  h.registry = ['acct-a', 'acct-b', 'acct-c'];
  h.registryError = null;
  h.active = { name: 'active-storage' };
  h.created = [];
  vi.mocked(ensureAccountRuntime).mockClear();
  vi.mocked(readRegistryAccounts).mockClear();
});

describe('attachment download account identity', () => {
  // Breaks: All Inboxes scans a non-active mailbox's attachment under the active account's consent.
  it('preserves the named owner and resolves the active owner only when omitted', () => {
    expect(requireTargetAccountId('acct-b')).toBe('acct-b');
    expect(requireTargetAccountId()).toBe('acct-a');
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
  });
  // Breaks: a removed, blank or unreadable mailbox silently falls back and shares another account's bytes.
  it('rejects unavailable identities and propagates unreadable registry failures', () => {
    expect(() => requireTargetAccountId('')).toThrow(/unavailable/);
    expect(() => requireTargetAccountId('acct-gone')).toThrow(/unavailable/);
    // CASA 6.2.1: an AccountUnavailableError, so the window gets the sentence
    // and the ACCOUNT_UNAVAILABLE code, never a generic failure.
    expect(() => requireTargetAccountId('acct-gone')).toThrow(expect.objectContaining({
      message: TARGET_ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE',
    }));
    h.current = null;
    expect(() => requireTargetAccountId()).toThrow(/unavailable/);
    h.registryError = new Error('Encrypted registry is unavailable');
    expect(() => requireTargetAccountId('acct-b')).toThrow(/Encrypted registry/);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
  });
});

describe('requireAccountStorage — strict, per account', () => {
  // Breaks: the active account's own calls fail, or pay a registry read.
  it("returns the active account's storage for the active account id", async () => {
    await expect(requireAccountStorage('acct-a')).resolves.toBe(h.active);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
    expect(readRegistryAccounts).not.toHaveBeenCalled();
  });

  // Breaks: a background account's thread reads the active account's cache.
  it("returns a non-active account's OWN storage when its runtime is open", async () => {
    await expect(requireAccountStorage('acct-b')).resolves.toBe(B);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
  });

  // Breaks: an account whose runtime is not open yet (never viewed this
  // session) cannot be served at all.
  it('opens the runtime of a CONFIGURED account that is not open yet', async () => {
    await expect(requireAccountStorage('acct-c')).resolves.toEqual({ name: 'storage-acct-c' });
    expect(ensureAccountRuntime).toHaveBeenCalledWith('acct-c');
  });

  // Breaks: THE resurrection bug — a stale or removed account id (a background
  // request queued before the account was deleted) made ensureAccountRuntime
  // create a new, empty `sarvinbox-<hash>.db` plus a sync engine and a
  // registered runtime for the dead account, which then joined every
  // all-accounts loop. The id is checked against the registry FIRST.
  it('throws for an id the registry does not list, and never opens (creates) a database for it', async () => {
    await expect(requireAccountStorage('acct-gone')).rejects.toThrow(unavailable);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
    expect(h.created).toEqual([]);
    expect(h.storages.has('acct-gone')).toBe(false);
  });

  // Breaks: an unreadable registry read as "not registered" (or, worse, as
  // "registered") — it must be an error the caller sees, and open nothing.
  it('rethrows when the registry cannot be read, opening nothing', async () => {
    h.registryError = new Error('core DB unreadable');
    await expect(requireAccountStorage('acct-c')).rejects.toThrow(/core DB unreadable/);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
    // An already-open account needs no registry read, so it still resolves.
    await expect(requireAccountStorage('acct-b')).resolves.toBe(B);
  });

  // Breaks: THE audit finding — an unresolvable account silently reads and
  // writes the ACTIVE account's database.
  it('throws instead of falling back to the active account', async () => {
    vi.mocked(ensureAccountRuntime).mockResolvedValueOnce(null); // configured, but held for maintenance
    await expect(requireAccountStorage('acct-c')).rejects.toThrow(unavailable);
    await expect(requireAccountStorage('')).rejects.toThrow(/account id is required/);
    await expect(requireAccountStorage(undefined as unknown as string)).rejects.toThrow(/account id is required/);
  });

  // Breaks: while still on the pre-account default slot (no active id), an
  // explicit id must still be resolved strictly, not matched to "active".
  it('resolves strictly while no account is active yet', async () => {
    h.current = null;
    await expect(requireAccountStorage('acct-b')).resolves.toBe(B);
    await expect(requireAccountStorage('acct-gone')).rejects.toThrow(unavailable);
    expect(h.created).toEqual([]);
  });
});

describe('requireNamedOrActiveStorage — strict when named, active when not', () => {
  // Breaks: the single-account path (a renderer call that names no account)
  // stops reaching the active account's database.
  it("returns the active account's storage when no id is given", async () => {
    await expect(requireNamedOrActiveStorage()).resolves.toBe(h.active);
    await expect(requireNamedOrActiveStorage(null)).resolves.toBe(h.active);
    await expect(requireNamedOrActiveStorage('')).resolves.toBe(h.active);
  });

  // Breaks: a per-account write keyed by something every mailbox shares (a
  // sender address in the image allowlist) lands in the ACTIVE account when
  // the named one cannot be resolved — the lenient resolver's fallback.
  it('resolves a named account strictly and throws rather than falling back', async () => {
    await expect(requireNamedOrActiveStorage('acct-b')).resolves.toBe(B);
    await expect(requireNamedOrActiveStorage('acct-gone')).rejects.toThrow(unavailable);
    expect(h.created).toEqual([]);
  });
});

describe('resolveNamedOrActiveAccountTarget — the one resolver, strict when named', () => {
  // Breaks: the single-account path (a renderer call that names no account,
  // or names the active one) stops reaching the active account, or pays a
  // registry read on every call.
  it('uses the active storage and engine for no id or the active id, naming the active account', async () => {
    const active = { storage: h.active, syncEngine: h.activeEngine, accountId: 'acct-a' };
    await expect(resolveNamedOrActiveAccountTarget()).resolves.toEqual(active);
    await expect(resolveNamedOrActiveAccountTarget(null)).resolves.toEqual(active);
    await expect(resolveNamedOrActiveAccountTarget('acct-a')).resolves.toEqual(active);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
    expect(readRegistryAccounts).not.toHaveBeenCalled();
  });

  // Breaks: a row action on another account's message (unified view) hits the
  // active account's database — the mark-read "Email not found" loop. The
  // result names the account whose storage it is (the attachment store and
  // draft meeting metadata key by it).
  it("returns a non-active account's own storage and engine together, with its id", async () => {
    await expect(resolveNamedOrActiveAccountTarget('acct-b')).resolves.toEqual({
      storage: B, syncEngine: { name: 'engine-b' }, accountId: 'acct-b',
    });
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
  });

  // Breaks: an account whose runtime is not open yet (never viewed this
  // session) cannot be served at all.
  it('opens only a configured account whose runtime is not open', async () => {
    await expect(resolveNamedOrActiveAccountTarget('acct-c')).resolves.toEqual({
      storage: { name: 'storage-acct-c' }, syncEngine: { name: 'engine-acct-c' }, accountId: 'acct-c',
    });
    expect(ensureAccountRuntime).toHaveBeenCalledWith('acct-c');
  });

  // Breaks: a removed account's late request recreates a blank database, or
  // writes into the ACTIVE account's — the lenient resolver's old fallback.
  it('rejects a removed account without creating it or using the active account', async () => {
    await expect(resolveNamedOrActiveAccountTarget('acct-gone')).rejects.toThrow(unavailable);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
    expect(h.created).toEqual([]);
  });

  // Changed deliberately (CASA 3.1.3 / 3.1.4): this USED to be the lenient
  // resolver's pinned contract — an unresolvable named account fell back to
  // the active one. A thread id, Message-ID, sender address or label name is
  // in every account's database, so that fallback trusted senders, deleted
  // drafts and created labels in the wrong mailbox. It is an error now.
  it('rejects an unavailable configured account (held for maintenance) instead of falling back', async () => {
    vi.mocked(ensureAccountRuntime).mockResolvedValueOnce(null);
    await expect(resolveNamedOrActiveAccountTarget('acct-c')).rejects.toThrow(unavailable);
  });

  // Breaks: on the pre-account default slot (no active id yet) the result
  // invents an owner for storage that belongs to no account, or a named
  // account is matched to "active" and not resolved at all.
  it('names no account for the default slot, and still resolves named accounts strictly there', async () => {
    h.current = null;
    await expect(resolveNamedOrActiveAccountTarget()).resolves.toEqual({
      storage: h.active, syncEngine: h.activeEngine, accountId: null,
    });
    await expect(resolveNamedOrActiveAccountTarget('acct-b')).resolves.toEqual({
      storage: B, syncEngine: { name: 'engine-b' }, accountId: 'acct-b',
    });
    await expect(resolveNamedOrActiveAccountTarget('acct-gone')).rejects.toThrow(/not available/);
  });

  // Breaks: an unreadable registry read as "not configured" (or as
  // "configured") — it must be an error the caller sees, opening nothing. An
  // account already open needs no registry read.
  it('surfaces registry failures, opening nothing', async () => {
    h.registryError = new Error('core DB unreadable');
    await expect(resolveNamedOrActiveAccountTarget('acct-c')).rejects.toThrow(/core DB unreadable/);
    expect(ensureAccountRuntime).not.toHaveBeenCalled();
    await expect(resolveNamedOrActiveAccountTarget('acct-b')).resolves.toMatchObject({ storage: B, accountId: 'acct-b' });
  });
});

describe('openAccountStorages — the one "every open account" enumerator', () => {
  // Breaks: category lookups and the AI-assist backfill re-queue skipping the
  // active account, or visiting one database twice (the default slot and the
  // primary's runtime share a storage).
  it('lists the active storage first, then each other open runtime once', () => {
    const C = { name: 'storage-c' };
    h.runtimes = [['acct-a', { storage: h.active }], ['acct-b', { storage: B }], ['acct-c', { storage: C }]];
    expect(openAccountStorages()).toEqual([
      { accountId: 'acct-a', storage: h.active },
      { accountId: 'acct-b', storage: B },
      { accountId: 'acct-c', storage: C },
    ]);
  });

  // Breaks: the pre-account default slot mislabelled as some account's id (a
  // backfill recorded as done for an account it never ran on).
  it('labels the default slot null, and works with no active storage at all', () => {
    h.current = null;
    h.runtimes = [['acct-b', { storage: B }]];
    expect(openAccountStorages()).toEqual([{ accountId: null, storage: h.active }, { accountId: 'acct-b', storage: B }]);

    h.active = null;
    expect(openAccountStorages()).toEqual([{ accountId: 'acct-b', storage: B }]);
  });
});

// Breaks (log privacy, and callers that branch on the cause): the refusal must
// say WHICH failure it is without its text naming the account. It is typed and
// coded; it carries no account id at all — not in its message, and not as a
// property a caller logging the error object whole would print.
describe('the refusal for an account that cannot be resolved', () => {
  it.each([
    ['requireAccountStorage', () => requireAccountStorage('acct-sentinelowner-x-test--imap-x-test')],
    ['requireNamedOrActiveStorage', () => requireNamedOrActiveStorage('acct-sentinelowner-x-test--imap-x-test')],
    ['resolveNamedOrActiveAccountTarget', () => resolveNamedOrActiveAccountTarget('acct-sentinelowner-x-test--imap-x-test')],
  ])('%s throws a coded AccountUnavailableError that never names the account', async (_name, resolve) => {
    const error = await resolve().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AccountUnavailableError);
    expect(isAccountUnavailableError(error)).toBe(true);
    expect(error).toMatchObject({ name: 'AccountUnavailableError', code: ACCOUNT_UNAVAILABLE, message: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('sentinelowner');
  });

  // Another failure (an unreadable registry) is not mistaken for this one.
  it('is told apart from any other failure', async () => {
    h.registryError = new Error('core DB unreadable');
    const error = await requireAccountStorage('acct-c').then(() => null, (e: unknown) => e);
    expect(isAccountUnavailableError(error)).toBe(false);
    expect(isAccountUnavailableError(null)).toBe(false);
    expect(isAccountUnavailableError(new AccountUnavailableError('The account this message is sent from is not available right now.'))).toBe(true);
  });

  // CASA 6.2.1: an IPC failure answer shows only a sentence written for the
  // user. This one is (fixed words, no account id), so it is a UserFacingError
  // and reaches the window as written, with its code. Breaks: "This account is
  // not available right now." — or the Outbox's own wording — turns into a
  // handler's generic fallback, and the renderer loses ACCOUNT_UNAVAILABLE.
  it('is a UserFacingError, shown as written with its code', async () => {
    const { isUserFacingError } = await import('@sarvinbox/core');
    const { ipcFailureAnswer } = await import('../../../../electron/utils/ipc-failure');
    expect(isUserFacingError(unavailable)).toBe(true);
    expect(ipcFailureAnswer(unavailable, 'Could not load your contacts.')).toEqual({
      success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE, code: ACCOUNT_UNAVAILABLE,
    });
    const outbox = new AccountUnavailableError('The account this message is sent from is not available right now.');
    expect(ipcFailureAnswer(outbox, 'Could not retry the message.')).toMatchObject({
      error: 'The account this message is sent from is not available right now.', code: ACCOUNT_UNAVAILABLE,
    });
  });
});
