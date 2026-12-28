import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: which mailbox database becomes the active
// one, and whether main and the window agree about it.
//
// `accounts:setActive` opens (and, when missing, CREATES) the named account's
// database and points every active-account handler at it. It used to do that
// for ANY id — a removed account's id that the window still remembered
// re-created a blank mailbox and made it the active one. Now:
//   - only a configured account can be activated — except one being ADDED, and
//     only with main's own proof that it just signed in (one use, short-lived);
//   - it is TRANSACTIONAL: `success: false` means main is exactly where it was.
//     The window trusts that and keeps showing the previous account; a failure
//     that left main pointing elsewhere sent the previous account's actions into
//     another account's database (or into an empty slot: "Storage not
//     initialized", and a click on the previous account was then a no-op);
//   - an account being added never adopts a legacy install's sarvinbox.db;
//   - an add that is abandoned does not leave its database open.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  registry: [] as Array<{ id: string }>,
  registryThrows: false,
  /** Reads that succeed before the registry starts throwing (Infinity: never). */
  registryReadsBeforeFailure: Number.POSITIVE_INFINITY,
  registryReads: 0,
  current: null as string | null,
  persisted: null as string | null,
  open: new Set<string>(),
  calls: [] as string[],
  ensure: vi.fn(),
  rebind: vi.fn(),
  persist: vi.fn(),
  quiesce: vi.fn(),
  proof: vi.fn(),
  remind: vi.fn(),
  clearRemoved: vi.fn(),
  primary: null as string | null,
  legacy: false,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn), on: () => {} },
  session: { defaultSession: {} },
}));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
vi.mock('../../../../electron/services/accounts-registry', () => {
  const readRegistryAccounts = () => {
    h.registryReads += 1;
    if (h.registryThrows || h.registryReads > h.registryReadsBeforeFailure) throw new Error('addon failed to load');
    return [...h.registry];
  };
  return {
    oauthIdentityOf: () => null,
    listRegistryAccounts: () => [...h.registry],
    readRegistryAccounts,
    isRegisteredAccountId: (id: string) => readRegistryAccounts().some((a) => a.id === id),
    removeRegistryAccount: () => {},
    markAccountRemoved: () => {},
    clearAccountRemoved: h.clearRemoved,
    upsertRegistryAccounts: () => {},
    getRegistryActiveAccountId: () => h.persisted,
    readRegistryActiveAccountId: () => h.persisted,
    setRegistryActiveAccountId: h.persist,
    getAllAppSettings: () => ({}),
    setAppSetting: () => {},
    deleteAppSetting: () => {},
  };
});
vi.mock('../../../../electron/services/mailbox-recovery', () => ({ remindAboutMailbox: h.remind }));
vi.mock('../../../../electron/services/account-add-proof', () => ({ takeVerifiedAccount: h.proof }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  deleteAccountData: async () => {},
  cleanupOrphanedAccountDbs: () => [],
  ensureAccountRuntime: h.ensure,
  quiesceAccountRuntime: h.quiesce,
  loadPrimaryAccountId: () => h.primary,
  savePrimaryAccountId: (id: string) => { h.primary = id; h.calls.push(`primary:${id}`); },
  clearPrimaryAccountId: () => { h.primary = null; h.calls.push('primary:cleared'); },
  accountInboxUnread: async () => 0,
  rekeyAccount: async () => {},
  legacyDbExists: () => h.legacy,
}));
vi.mock('../../../../electron/services/oauth-refresh-scheduler', () => ({ signOutOAuthAccount: vi.fn() }));
vi.mock('../../../../electron/services/outbox-service', () => ({ rebindOutboxStorage: h.rebind }));
vi.mock('../../../../electron/services/attachment-warning-preferences', () => ({ clearUnscannedWarningPreference: vi.fn() }));
vi.mock('../../../../electron/services/reputation-service', () => ({ noteAppSettingChanged: () => {} }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ disablePipelineAIIfProviderRemoved: async () => {} }));
vi.mock('../../../../electron/shared', () => ({
  setCurrentAccount: (id: string | null) => { h.current = id; h.calls.push(`current:${id}`); },
  hasAccountRuntime: (id: string) => h.open.has(id),
  getCurrentAccountId: () => h.current,
}));

const setActive = (id: unknown, options?: unknown) => h.handlers.get('accounts:setActive')!(null, id, options);

/** Main as the window last saw it: acct-a active and persisted, acct-a open. */
const expectStillOnA = () => {
  expect(h.current).toBe('acct-a');
  expect(h.persisted).toBe('acct-a');
};

beforeEach(async () => {
  // A fresh handler module per test: it remembers an unfinished add between
  // calls, and one test's add must not be "abandoned" by the next test.
  vi.resetModules();
  h.handlers.clear();
  (await import('../../../../electron/ipc/accounts-handlers')).registerAccountsHandlers();
  h.registry = [{ id: 'acct-a' }, { id: 'acct-b' }];
  h.registryThrows = false;
  h.registryReadsBeforeFailure = Number.POSITIVE_INFINITY;
  h.registryReads = 0;
  h.current = 'acct-a';
  h.persisted = 'acct-a';
  h.open = new Set(['acct-a']);
  h.calls.length = 0;
  h.primary = null;
  h.legacy = false;
  h.ensure.mockReset().mockImplementation(async (id: string) => {
    h.open.add(id);
    h.calls.push(`open:${id}`);
    return { storage: {}, syncEngine: null, smtpClient: null };
  });
  h.persist.mockReset().mockImplementation((id: string | null) => { h.persisted = id; h.calls.push(`pointer:${id}`); });
  h.rebind.mockReset().mockImplementation(() => { h.calls.push(`rebind:${h.current}`); });
  h.quiesce.mockReset().mockImplementation(async (id: string) => { h.open.delete(id); h.calls.push(`close:${id}`); });
  h.proof.mockReset().mockReturnValue(false);
  h.clearRemoved.mockReset();
  h.remind.mockReset();
});

describe('accounts:setActive — only configured accounts', () => {
  // Breaks: switching to another configured account (the account switcher).
  // Open FIRST, point second, and read the registry once.
  it('opens a configured account, then points at it, persists the pointer and rebinds the outbox', async () => {
    await expect(setActive('acct-b')).resolves.toEqual({ success: true });
    expect(h.ensure).toHaveBeenCalledExactlyOnceWith('acct-b', { registryChecked: true });
    expect(h.calls).toEqual(['open:acct-b', 'current:acct-b', 'pointer:acct-b', 'rebind:acct-b']);
    expect(h.registryReads).toBe(1);
  });

  // Breaks: THE resurrection bug — a stale id (a removed account the renderer
  // still remembers) re-created a blank mailbox and made it the active one.
  it('refuses an unconfigured id without moving the pointer, opening anything or persisting it', async () => {
    const res = await setActive('acct-gone');
    expect(res).toMatchObject({ success: false, error: expect.stringMatching(/not configured/) });
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    expectStillOnA();
  });

  // Breaks: every click on the already-active account pays a registry read
  // (or fails while the registry is unreadable, though nothing would change).
  it('answers the already-active, open account without reading the registry', async () => {
    h.registryThrows = true;
    await expect(setActive('acct-a')).resolves.toEqual({ success: true });
    expect(h.registryReads).toBe(0);
    expect(h.calls).toEqual([]);
  });

  // Breaks: a switch to an account that is already open (a background one)
  // re-opens it, or skips the pointer and persistence.
  it('switches to an already-open account without reopening it', async () => {
    h.open.add('acct-b');
    await expect(setActive('acct-b')).resolves.toEqual({ success: true });
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['current:acct-b', 'pointer:acct-b', 'rebind:acct-b']);
  });

  // Breaks: a missing or non-string id reaches the registry or the runtime.
  it.each([[''], [undefined], [42]])('refuses a missing id %j', async (id) => {
    await expect(setActive(id)).resolves.toEqual({ success: false, error: 'No accountId provided' });
    expect(h.ensure).not.toHaveBeenCalled();
  });
});

describe('accounts:setActive — transactional: a failure leaves main where it was', () => {
  // Breaks (fail securely): an unreadable registry read as "configured" (open
  // anything) or as "not configured" with the pointer already moved.
  it('refuses when the registry cannot be read', async () => {
    h.registryThrows = true;
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    await expect(setActive('acct-b')).resolves.toEqual({ success: false, error: 'Could not switch to that account. Try again.' });
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    expectStillOnA();
  });

  // Breaks: a runtime that cannot be opened (held for a compaction) answered
  // success and left main on an EMPTY active slot — "Storage not initialized"
  // for every following call while the window believed the switch worked.
  it('treats a runtime that cannot be opened as a failure, before the pointer moves', async () => {
    h.ensure.mockResolvedValueOnce(null);
    const res = await setActive('acct-b');
    // A UserFacingError's words and code (CASA 6.2.1): the window may show it and retry later.
    expect(res).toEqual({ success: false, error: 'That account could not be opened right now. Try again in a moment.', code: 'ACCOUNT_UNAVAILABLE' });
    expect(h.calls).toEqual([]);
    expectStillOnA();
    // Breaks: clicking an account whose mailbox is damaged just does nothing.
    expect(h.remind).toHaveBeenCalledExactlyOnceWith('acct-b');
  });

  // Breaks: an open that THROWS after the pointer had moved returned
  // `success: false` with main already on acct-b — the window stayed on acct-a
  // and its actions went into acct-b's database.
  it('leaves the pointer alone when opening throws', async () => {
    h.ensure.mockRejectedValueOnce(new Error('SQLITE_CANTOPEN'));
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    await expect(setActive('acct-b')).resolves.toEqual({ success: false, error: 'Could not switch to that account. Try again.' });
    expect(h.calls).toEqual([]);
    expectStillOnA();
    // Breaks: clicking an account whose file may not be opened just does nothing.
    expect(h.remind).toHaveBeenCalledExactlyOnceWith('acct-b');
  });

  // Breaks: a failed persist left main pointing at acct-b while the window,
  // told "failed", stayed on acct-a.
  it('puts the pointer and the outbox back when persisting the pointer throws', async () => {
    h.persist.mockImplementationOnce(() => { throw new Error('core DB is read-only'); });
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    await expect(setActive('acct-b')).resolves.toEqual({ success: false, error: 'Could not switch to that account. Try again.' });
    expectStillOnA();
    expect(h.calls).toEqual(['open:acct-b', 'current:acct-b', 'current:acct-a', 'rebind:acct-a', 'pointer:acct-a']);
  });

  // Breaks: a failed outbox rebind left main (and its persisted pointer) on
  // acct-b, and the outbox draining the wrong account's queue.
  it('puts the pointer, the persisted pointer and the outbox back when the rebind throws', async () => {
    h.rebind.mockImplementationOnce(() => { h.calls.push(`rebind:${h.current}`); throw new Error('outbox wiring failed'); });
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    await expect(setActive('acct-b')).resolves.toEqual({ success: false, error: 'Could not switch to that account. Try again.' });
    expectStillOnA();
    expect(h.calls).toEqual(['open:acct-b', 'current:acct-b', 'pointer:acct-b', 'rebind:acct-b', 'current:acct-a', 'rebind:acct-a', 'pointer:acct-a']);
  });

  // Breaks: with no account active before (startup), a failure leaves main on
  // the half-activated account instead of the pre-account slot.
  it('restores the pre-account slot when no account was active before', async () => {
    h.current = null;
    h.persisted = null;
    h.persist.mockImplementationOnce(() => { throw new Error('core DB is read-only'); });
    await expect(setActive('acct-b')).resolves.toMatchObject({ success: false });
    expect(h.current).toBeNull();
    expect(h.persisted).toBeNull();
  });

  // Breaks: the legacy adopt of a switch that then failed to open stays
  // recorded — sarvinbox.db silently assigned to an account that never opened.
  it('undoes a legacy adopt whose runtime never opened', async () => {
    h.legacy = true;
    h.ensure.mockResolvedValueOnce(null);
    await expect(setActive('acct-b')).resolves.toMatchObject({ success: false });
    expect(h.primary).toBeNull();
    expect(h.calls).toEqual(['primary:acct-b', 'primary:cleared']);
  });
});

describe('accounts:setActive — adding an account', () => {
  // Breaks: adding an account. The add flow points main at the new account
  // BEFORE its first connect, and the window writes its registry row only once
  // that connect succeeds — so its first activation names an unlisted id.
  it('opens an unlisted id that main saw sign in, and lets its registry row back', async () => {
    h.proof.mockReturnValueOnce(true);
    await expect(setActive('acct-new', { adding: true })).resolves.toEqual({ success: true });
    expect(h.proof).toHaveBeenCalledExactlyOnceWith('acct-new');
    expect(h.ensure).toHaveBeenCalledExactlyOnceWith('acct-new', { registryChecked: true });
    expect(h.calls).toEqual(['open:acct-new', 'current:acct-new', 'pointer:acct-new', 'rebind:acct-new']);
    // A removed account being added again: its tombstone goes (see accounts:remove).
    expect(h.clearRemoved).toHaveBeenCalledExactlyOnceWith('acct-new');
  });

  // Breaks (item 4): `{ adding: true }` alone let the window activate any id,
  // any number of times — each one a new database and an open engine.
  it('refuses an add main has no sign-in proof for', async () => {
    const res = await setActive('acct-new', { adding: true });
    expect(res).toMatchObject({ success: false, error: expect.stringMatching(/not signed in/) });
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    expect(h.clearRemoved).not.toHaveBeenCalled();
  });

  // Breaks: anything but a literal `adding: true` (a truthy string, a stray
  // object) opens the exception, or spends a proof.
  it.each([[{ adding: 'yes' }], [{ adding: 1 }], [{}], [null], ['adding']])('refuses an unlisted id for options %j', async (options) => {
    h.proof.mockReturnValue(true);
    await expect(setActive('acct-new', options)).resolves.toMatchObject({ success: false });
    expect(h.proof).not.toHaveBeenCalled();
    expect(h.ensure).not.toHaveBeenCalled();
  });

  // Breaks: re-adding an account that IS configured spends (or needs) a proof.
  it('keeps the ordinary path for a configured account even when adding', async () => {
    await expect(setActive('acct-b', { adding: true })).resolves.toEqual({ success: true });
    expect(h.proof).not.toHaveBeenCalled();
    expect(h.clearRemoved).not.toHaveBeenCalled();
  });

  // Breaks: a new account takes over a legacy install's sarvinbox.db (its
  // mail) because it happened to be the first account to activate.
  it('never adopts the legacy database for an account being added', async () => {
    h.legacy = true;
    h.proof.mockReturnValueOnce(true);
    await setActive('acct-new', { adding: true });
    expect(h.primary).toBeNull();
    expect(h.calls).not.toContain('primary:acct-new');
    // A configured account still adopts it, as before.
    await setActive('acct-b');
    expect(h.primary).toBe('acct-b');
  });

  // Breaks: a failed add left its freshly opened database (and engine) open,
  // and main pointing at it.
  it('closes the runtime a failed add opened and puts the previous account back', async () => {
    h.proof.mockReturnValueOnce(true);
    h.persist.mockImplementationOnce(() => { throw new Error('core DB is read-only'); });
    await expect(setActive('acct-new', { adding: true })).resolves.toMatchObject({ success: false });
    expectStillOnA();
    expect(h.quiesce).toHaveBeenCalledExactlyOnceWith('acct-new', 'failed add');
    expect(h.clearRemoved).not.toHaveBeenCalled();
  });

  // Breaks: an add whose connect failed and was rolled back (the window
  // switches back to the previous account) left the new account's database and
  // engine open for the rest of the session.
  it('closes the runtime of an abandoned add when the window switches away', async () => {
    h.proof.mockReturnValueOnce(true);
    await setActive('acct-new', { adding: true });
    await expect(setActive('acct-a')).resolves.toEqual({ success: true });
    expect(h.quiesce).toHaveBeenCalledExactlyOnceWith('acct-new', 'abandoned add');
    expect(h.current).toBe('acct-a');
  });

  // Breaks: a second add (a corrected address) left the first one's runtime open.
  it('closes the previous unfinished add when a different add arrives', async () => {
    h.proof.mockReturnValue(true);
    await setActive('acct-new', { adding: true });
    await setActive('acct-other', { adding: true });
    expect(h.quiesce).toHaveBeenCalledExactlyOnceWith('acct-new', 'abandoned add');
    expect(h.current).toBe('acct-other');
  });

  // Breaks: a SUCCESSFUL add (its registry row landed) was closed as abandoned
  // the first time the user switched to another account.
  it('leaves a completed add open', async () => {
    h.proof.mockReturnValueOnce(true);
    await setActive('acct-new', { adding: true });
    h.registry.push({ id: 'acct-new' });
    await setActive('acct-a');
    expect(h.quiesce).not.toHaveBeenCalled();
  });

  // Breaks: an unreadable registry after an add made main close it on a guess.
  it('never closes an add it cannot check', async () => {
    h.proof.mockReturnValueOnce(true);
    await setActive('acct-new', { adding: true });
    h.open.add('acct-b');
    // The switch's own registry read succeeds; the abandoned-add check's fails.
    h.registryReadsBeforeFailure = h.registryReads + 1;
    await expect(setActive('acct-b')).resolves.toEqual({ success: true });
    expect(h.quiesce).not.toHaveBeenCalled();
  });
});
