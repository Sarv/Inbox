import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { accountIdFor } from '@sarvinbox/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The account registry's write gates, end to end through IPC (CASA 3.1.4).
 *
 * The REAL handlers, registry, sign-in proofs and account runtime, over the
 * in-memory core DB and a temporary userData folder; only the stores around
 * them (vault, attachment cache, SQLite itself) are stand-ins that record what
 * they are asked to do. What breaks if this file fails:
 *
 *   1. `accounts:save` writes any id the window lists into the registry. Every
 *      gate that opens a mailbox database for a named account trusts the
 *      registry, so `accounts:save` then `accounts:setActive` created a
 *      database for an id main never saw sign in.
 *   2. `accounts:rekey` trusts both ids. With `newId` another configured
 *      account it dropped `oldId`'s saved password, merged its cached
 *      attachments into the other account's and moved the primary pointer to
 *      it; with any other `newId` it moved all of `oldId`'s data there.
 *   3. `accounts:save`, `accounts:setActivePointer`, `appSettings:set` and
 *      `appSettings:delete` answer success for a write that failed.
 */

const h = vi.hoisted(() => ({
  userData: '',
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  /** The credential vault, by account id (stand-in for secure-credential-store). */
  vault: new Map<string, string>(),
  /** The next vault copy throws (a locked keychain), once. */
  vaultCopyThrows: false,
  /** What the attachment cache was asked to do. */
  attachments: [] as string[],
  runtimes: new Map<string, { storage: { close: () => Promise<void> } | null; syncEngine: unknown; smtpClient: unknown }>(),
  current: null as string | null,
  /** Settings keys main re-read after a write (noteAppSettingChanged). */
  settingNotes: [] as string[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn), on: () => {} },
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
}));
vi.mock('@sarvinbox/core', async () => ({
  ...(await vi.importActual<typeof import('@sarvinbox/core')>('@sarvinbox/core')),
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {} }),
  SyncEngine: class { constructor(public storage: unknown) {} },
}));
// Opening a mailbox creates its file, as SQLite does: that file is the
// "database created for an id" this suite looks for.
vi.mock('@sarvinbox/storage-node', async () => {
  const fs = await import('fs');
  return {
    SHARED_CONTACTS_FILE: 'sarvinbox-shared-contacts.db',
    SQLiteStorage: class {
      constructor(public opts: { dbPath: string }) {}
      // 'wx': create it only if absent, in one call (an existing database is left as it is).
      async initialize(): Promise<void> {
        try { fs.writeFileSync(this.opts.dbPath, 'new-empty-db', { flag: 'wx' }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      }
      setFolderCountsListener(): void {}
      async close(): Promise<void> {}
    },
  };
});
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: () => null }));
vi.mock('../../../../electron/services/secure-credential-store', () => ({
  deleteAccountSecrets: async (id: string) => { h.vault.delete(id); },
  // As the real store documents it: the old entry is copied (it wins) and kept;
  // answers whether the new id had none.
  copyAccountSecrets: async (oldId: string, newId: string) => {
    if (h.vaultCopyThrows) { h.vaultCopyThrows = false; throw new Error('keychain locked'); }
    const old = h.vault.get(oldId);
    if (old === undefined) return false;
    const created = !h.vault.has(newId);
    h.vault.set(newId, old);
    return created;
  },
}));
vi.mock('../../../../electron/services/attachment-cache', () => ({
  deleteAccountAttachments: async (id: string) => { h.attachments.push(`delete:${id}`); },
  rekeyAccountAttachments: async (oldId: string, newId: string) => { h.attachments.push(`move:${oldId}->${newId}`); },
  cleanupOrphanedAttachmentStores: async () => {},
  removeAllCachedAttachments: async () => {},
}));
vi.mock('../../../../electron/services/folder-count-broadcast', () => ({ wireFolderCountBroadcast: () => {} }));
vi.mock('../../../../electron/services/pgp-service', () => ({ attachAutocrypt: () => {} }));
vi.mock('../../../../electron/services/reputation-service', () => ({
  attachReputation: () => {},
  noteAppSettingChanged: (key: string) => { h.settingNotes.push(key); },
}));
vi.mock('../../../../electron/services/oauth-token-store', () => ({ loadAccounts: async () => [] }));
vi.mock('../../../../electron/services/imap-account-store', () => ({ loadImapAccount: async () => null }));
vi.mock('../../../../electron/services/antivirus-scan-service', () => ({ peekAntivirusScanService: () => null }));
vi.mock('../../../../electron/services/attachment-warning-preferences', () => ({ clearUnscannedWarningPreference: () => {} }));
vi.mock('../../../../electron/services/email-content-cookies', () => ({ clearEmailContentData: async () => {} }));
vi.mock('../../../../electron/services/oauth-refresh-scheduler', () => ({ signOutOAuthAccount: vi.fn() }));
vi.mock('../../../../electron/services/outbox-service', () => ({ rebindOutboxStorage: () => {} }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ disablePipelineAIIfProviderRemoved: async () => {} }));
vi.mock('../../../../electron/services/account-revocation', () => ({ settleRevocation: async () => 'skipped' }));
vi.mock('../../../../electron/shared', () => ({
  claimDefaultRuntime: () => false,
  getAccountRuntime: (id: string) => h.runtimes.get(id),
  hasAccountRuntime: (id: string) => h.runtimes.has(id),
  registerAccountRuntime: (id: string, rt: never) => { h.runtimes.set(id, rt); },
  rekeyRuntime: (oldId: string, newId: string) => {
    const rt = h.runtimes.get(oldId);
    if (rt) { h.runtimes.delete(oldId); h.runtimes.set(newId, rt); }
    if (h.current === oldId) h.current = newId;
  },
  getAccountIdForStorage: () => null,
  sendToWindow: () => {},
  setCurrentAccount: (id: string | null) => { h.current = id; },
  getCurrentAccountId: () => h.current,
  unregisterRuntime: (id: string) => { h.runtimes.delete(id); },
}));

import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';

type Registry = typeof import('../../../../electron/services/accounts-registry');
type Proof = typeof import('../../../../electron/services/account-add-proof');
type Runtime = typeof import('../../../../electron/services/accounts-runtime');
let registry: Registry;
let proof: Proof;
let runtime: Runtime;

const call = (channel: string, ...args: unknown[]): Promise<{ success: boolean; error?: string }> =>
  Promise.resolve(h.handlers.get(channel)!({}, ...args) as { success: boolean; error?: string });

/** An account as the window saves it: its id derived from its address and server. */
const row = (email: string, host = 'imap.x.com', over: Record<string, unknown> = {}) => ({
  id: accountIdFor(email, host),
  email,
  imapConfig: { host, port: 993, username: email },
  smtpConfig: null,
  smtpConfigured: false,
  ...over,
});

const A = row('a@x.com');
const B = row('b@x.com');
const file = (id: string): string => join(h.userData, runtime.dbFileForAccount(id));

/** Everything an id change or a registry write could touch, for "nothing changed". */
const world = () => ({
  registry: registry.listRegistryAccounts().map((a) => [a.id, a.email, a.name ?? null]),
  tombstones: dbState.meta.get('removed_account_ids') ?? null,
  primary: runtime.loadPrimaryAccountId(),
  activePointer: registry.getRegistryActiveAccountId(),
  vault: [...h.vault.entries()].sort(),
  files: readdirSync(h.userData).sort().map((name) => [name, readFileSync(join(h.userData, name), 'utf8')]),
  attachments: [...h.attachments],
  runtimes: [...h.runtimes.keys()].sort(),
  current: h.current,
});

beforeAll(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-registry-gates-'));
});

afterAll(() => {
  rmSync(h.userData, { recursive: true, force: true });
});

beforeEach(async () => {
  // Fresh modules per test: the handlers remember an unfinished add, and the
  // proofs live in module memory.
  vi.resetModules();
  h.handlers.clear();
  resetFakeCoreDb();
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
  h.vault.clear();
  h.vaultCopyThrows = false;
  h.attachments.length = 0;
  h.runtimes.clear();
  h.settingNotes.length = 0;
  (await import('../../../../electron/ipc/accounts-handlers')).registerAccountsHandlers();
  registry = await import('../../../../electron/services/accounts-registry');
  proof = await import('../../../../electron/services/account-add-proof');
  runtime = await import('../../../../electron/services/accounts-runtime');

  // Two configured accounts, A active and open, each with its mail and saved password.
  registry.upsertRegistryAccount(A);
  registry.upsertRegistryAccount(B);
  writeFileSync(file(A.id), 'A-mail');
  writeFileSync(file(B.id), 'B-mail');
  h.vault.set(A.id, 'A-password');
  h.vault.set(B.id, 'B-password');
  h.runtimes.set(A.id, { storage: { close: async () => {} }, syncEngine: null, smtpClient: null });
  h.current = A.id;
  registry.setRegistryActiveAccountId(A.id);
});

describe('gap 1 — accounts:save registers a NEW id only for an account main saw sign in', () => {
  // THE gap. Breaks: the window lists any id, and the next accounts:setActive
  // creates (and switches to) a database for an account nobody signed in to.
  it('leaves out an account main never saw sign in: it stays unconfigured and gets no database', async () => {
    const stranger = row('stranger@x.com');
    const before = world();

    const saved = await call('accounts:save', [{ ...A, name: 'Renamed A' }, B, stranger]);

    // Which one, so that the window can offer to add it again.
    expect(saved).toEqual({ success: false, error: expect.stringMatching(/not signed in/), refused: [stranger.id] });
    expect(registry.isRegisteredAccountId(stranger.id)).toBe(false);
    // Multi-account: the configured rows beside it are still written.
    expect(registry.listRegistryAccounts().find((a) => a.id === A.id)?.name).toBe('Renamed A');
    await expect(call('accounts:setActive', stranger.id)).resolves.toMatchObject({ success: false, error: expect.stringMatching(/not configured/) });
    await expect(call('accounts:setActive', stranger.id, { adding: true })).resolves.toMatchObject({ success: false, error: expect.stringMatching(/not signed in/) });
    expect(existsSync(file(stranger.id))).toBe(false);
    expect(world()).toEqual({ ...before, registry: [[A.id, A.email, 'Renamed A'], [B.id, B.email, null]] });
  });

  // Breaks: ADDING an account (password or OAuth — both probe first). The
  // probe's proof lets the activation open the new database; the row the add
  // writes after its first connect must then be admitted on that same proof.
  it('registers an add the way the add flow makes it: probe, activation, then the first save', async () => {
    const added = row('new@x.com', 'imap.new.com');
    proof.noteVerifiedAccount('new@x.com', 'imap.new.com'); // what a successful imap:probeCredentials records

    await expect(call('accounts:setActive', added.id, { adding: true })).resolves.toEqual({ success: true });
    expect(existsSync(file(added.id))).toBe(true);
    await expect(call('accounts:save', [A, B, added])).resolves.toEqual({ success: true });

    expect(registry.isRegisteredAccountId(added.id)).toBe(true);
    // Spent: the row is written, so the proof cannot re-admit the account later.
    expect(proof.hasVerifiedAccount(added.id)).toBe(false);
    // Configured now: switching away and back needs no proof.
    await expect(call('accounts:setActive', A.id)).resolves.toEqual({ success: true });
    await expect(call('accounts:setActive', added.id)).resolves.toEqual({ success: true });
    // Idempotent re-run: the next mirror of the same list is an ordinary update.
    await expect(call('accounts:save', [A, B, added])).resolves.toEqual({ success: true });
  });

  // Changed deliberately (1.5.3): this used to pin that a server change in
  // Settings / the reconnect dialog — saved by the window under the id of the
  // new address and server — was registered on a proof imap:connect recorded.
  // That made a second account with an empty database while the open mailbox
  // stayed on the first. An account now keeps its server (another one is added
  // as a new account) and imap:connect records no proof. Breaks: the window's
  // mirror re-points an account at another server, or registers the new
  // server's id with no sign-in proof.
  it('keeps an account on its recorded server, and leaves the new server\'s id out', async () => {
    const moved = row('a@x.com', 'imap.new-server.com');

    await expect(call('accounts:save', [{ ...A, imapConfig: { ...A.imapConfig, host: 'imap.new-server.com' } }, B, moved]))
      .resolves.toEqual({ success: false, error: expect.stringMatching(/not signed in/), refused: [moved.id] });
    expect(registry.isRegisteredAccountId(moved.id)).toBe(false);
    expect(registry.listRegistryAccounts().find((a) => a.id === A.id)?.imapConfig?.host).toBe('imap.x.com');
  });

  // Breaks: a proof for one account admits a row that claims another — its id
  // not the one derived from its own address and server.
  it('admits only the account the proof names', async () => {
    proof.noteVerifiedAccount('me@x.com', 'imap.x.com');
    const claimsAnotherServer = { ...row('me@x.com'), imapConfig: { host: 'imap.evil.example', username: 'me@x.com' } };
    const anotherAddress = row('victim@x.com');

    const saved = await call('accounts:save', [A, B, claimsAnotherServer, anotherAddress]);

    expect(saved.success).toBe(false);
    expect(registry.isRegisteredAccountId(claimsAnotherServer.id)).toBe(false);
    expect(registry.isRegisteredAccountId(anotherAddress.id)).toBe(false);
  });

  // Breaks: renaming an account, reordering the list or changing an account's
  // settings now needs a fresh sign-in.
  it('saves configured accounts freely: names, order and settings', async () => {
    const saved = await call('accounts:save', [
      { ...B, name: 'Work', color: '#123456', notify: false },
      { ...A, name: 'Home', includeInUnified: false },
    ]);
    expect(saved).toEqual({ success: true });
    expect(registry.listRegistryAccounts().map((a) => [a.id, a.name, a.color ?? null, a.notify, a.includeInUnified])).toEqual([
      [A.id, 'Home', null, true, false],
      [B.id, 'Work', '#123456', false, true],
    ]);
  });

  // Breaks: a removed account comes back through the mirror on a proof alone —
  // only the add flow's activation lets it back.
  it('keeps a removed account out, even with a fresh proof, until it is added again', async () => {
    await expect(call('accounts:remove', B.id)).resolves.toMatchObject({ success: true });
    proof.noteVerifiedAccount(B.email, 'imap.x.com');

    await expect(call('accounts:save', [A, B])).resolves.toEqual({ success: true });
    expect(registry.isRegisteredAccountId(B.id)).toBe(false);

    await expect(call('accounts:setActive', B.id, { adding: true })).resolves.toEqual({ success: true });
    await expect(call('accounts:save', [A, B])).resolves.toEqual({ success: true });
    expect(registry.isRegisteredAccountId(B.id)).toBe(true);
  });

  // Breaks: a transiently-empty window (no list at all) wipes or errors.
  it('treats a missing or empty list as nothing to save', async () => {
    const before = world();
    await expect(call('accounts:save', undefined)).resolves.toEqual({ success: true });
    await expect(call('accounts:save', [])).resolves.toEqual({ success: true });
    expect(world()).toEqual(before);
  });

  // Breaks (fail securely): an unreadable registry decides which ids are new.
  it('writes nothing and answers false when the registry cannot be read', async () => {
    proof.noteVerifiedAccount('new@x.com', 'imap.x.com');
    dbState.fail.add('select');
    await expect(call('accounts:save', [A, row('new@x.com')])).resolves.toEqual({ success: false, error: expect.any(String) });
    dbState.fail.delete('select');
    expect(registry.isRegisteredAccountId(row('new@x.com').id)).toBe(false);
    // Transient: the proof was not spent, so the same save goes through once it can be read.
    await expect(call('accounts:save', [A, row('new@x.com')])).resolves.toEqual({ success: true });
  });
});

// THE faults of LT-007 and LT-045.
describe('the list the window goes by, and the copy that brings it back', () => {
  // Breaks: a list that could not be read is answered as "no accounts", and the
  // window takes every account off the screen as one the app has lost.
  it('is a failure when it cannot be read, never an empty list', async () => {
    dbState.fail.add('select');
    const unread = await call('accounts:list');
    expect(unread).toEqual({ success: false, error: 'Could not load your accounts.' });
    dbState.fail.delete('select');
    await expect(call('accounts:list')).resolves.toMatchObject({ success: true, data: [{ id: A.id }, { id: B.id }] });
  });

  // Breaks: the core database is damaged in the session an account was added in, and
  // comes back from a copy that does not have it, or not how it sends.
  // (What a restore then brings back: core-db-backup-new-account.test.ts.)
  it('is copied when an account was added, and when one can send for the first time', async () => {
    const backup = vi.spyOn(await import('../../../../electron/services/core-db'), 'backupCoreDbSoon').mockClear();
    const added = row('new@x.com');
    await call('accounts:save', [{ ...A, name: 'Renamed' }, B, row('stranger@x.com')]);
    await call('accounts:save', undefined);
    expect(backup).not.toHaveBeenCalled();
    proof.noteVerifiedAccount('new@x.com', 'imap.x.com');
    await call('accounts:save', [A, B, added]);
    expect(backup).toHaveBeenCalledTimes(1);
    const sends = { ...added, smtpConfig: { host: 'smtp.x.com', username: 'new@x.com' }, smtpConfigured: true };
    await call('accounts:save', [A, B, sends]);
    expect(backup).toHaveBeenCalledTimes(2);
    await call('accounts:save', [{ ...A, color: '#22aa22' }, B, sends]);
    expect(backup).toHaveBeenCalledTimes(2);
  });
});

describe('gap 2 — accounts:rekey changes an id only to the account\'s own canonical id', () => {
  const LEGACY = accountIdFor('me@x.com'); // host-less: how older builds minted ids
  const CANONICAL = accountIdFor('me@x.com', 'imap.x.com');

  /** A legacy-id account, the primary, with its mail, password and cached attachments. */
  const seedLegacy = () => {
    registry.upsertRegistryAccount({ ...row('me@x.com'), id: LEGACY, name: 'Me' });
    writeFileSync(file(LEGACY), 'legacy-mail');
    h.vault.set(LEGACY, 'legacy-password');
    runtime.savePrimaryAccountId(LEGACY);
    dbState.meta.set(`send_as_aliases:${LEGACY}`, '["sales@x.com"]');
  };

  // Breaks: asked to change an id to itself, which changes nothing, main forgets
  // the send-as addresses of the live account.
  it('keeps the send-as addresses when the id does not change', async () => {
    seedLegacy();
    await expect(call('accounts:rekey', LEGACY, LEGACY)).resolves.toEqual({ success: true });
    expect(registry.readAccountAliases(LEGACY)).toEqual(['sales@x.com']);
  });

  // THE gap. Breaks: newId = another configured account. Main dropped the
  // legacy account's password, merged its attachments into B's and pointed B
  // at the legacy account's mail (the primary pointer).
  it('refuses another configured account as the new id, and changes nothing', async () => {
    seedLegacy();
    const before = world();
    const res = await call('accounts:rekey', LEGACY, B.id);
    expect(res).toEqual({ success: false, error: expect.stringMatching(/not the id/) });
    expect(world()).toEqual(before);
  });

  // Breaks: newId is any id the window likes — all of the account's data moves there.
  it.each([
    ['an unconfigured id', 'acct-somewhere-else'],
    ['the same address on another server', accountIdFor('me@x.com', 'imap.other.com')],
  ])('refuses %s as the new id, and changes nothing', async (_label, newId) => {
    seedLegacy();
    const before = world();
    await expect(call('accounts:rekey', LEGACY, newId)).resolves.toMatchObject({ success: false });
    expect(world()).toEqual(before);
  });

  // Changed deliberately (1.5.3 review): this used a canonical row for the
  // SAME mailbox, which is now allowed (next test). Breaks: the canonical id is
  // taken by a configured row for ANOTHER mailbox (here one whose address
  // normalises to the same id, or a forged one): merging into it is the same
  // crossing.
  it('refuses a canonical id that is already another mailbox\'s account', async () => {
    seedLegacy();
    registry.upsertRegistryAccount({ ...row('me-x@com'), id: CANONICAL });
    const before = world();
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: false, error: expect.stringMatching(/already belongs/) });
    expect(world()).toEqual(before);
  });

  // Finding 3 (1.5.3 review). Startup seeding registers the canonical id from
  // the saved sign-in BEFORE the window canonicalizes. Breaks: that row —
  // the same address, user name and server — refuses the change at every
  // launch, and the account never leaves its legacy id.
  it('canonicalizes onto a row seeded for the same mailbox', async () => {
    seedLegacy();
    registry.upsertRegistryAccount({ ...row('me@x.com'), name: 'Seeded' });
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: true });
    expect(readFileSync(file(CANONICAL), 'utf8')).toBe('legacy-mail');
    expect(h.vault.get(CANONICAL)).toBe('legacy-password');
    expect(registry.listRegistryAccounts().find((a) => a.id === CANONICAL)).toMatchObject({ name: 'Me' });
  });

  // Breaks: a same-mailbox row that has its OWN database is merged onto, and
  // one of the two databases is overwritten or dropped.
  it('refuses, moving nothing, when both ids already have a mail database', async () => {
    seedLegacy();
    registry.upsertRegistryAccount(row('me@x.com'));
    writeFileSync(file(CANONICAL), 'other-copy');
    const before = world();
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: false, error: expect.stringMatching(/Both ids/) });
    expect(world()).toEqual(before);
  });

  // Breaks: an unconfigured old id — its stores are moved onto a new, now
  // configured id main never saw sign in.
  it('refuses an old id that is not a configured account', async () => {
    h.vault.set('acct-ghost-x-com', 'ghost-password');
    const before = world();
    await expect(call('accounts:rekey', 'acct-ghost-x-com', accountIdFor('ghost@x.com', 'imap.x.com')))
      .resolves.toEqual({ success: false, error: expect.stringMatching(/not configured/) });
    expect(world()).toEqual(before);
  });

  // Breaks: a removed account's id is brought back by an id change.
  it('refuses a new id the user removed', async () => {
    seedLegacy();
    registry.markAccountRemoved(CANONICAL);
    const before = world();
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toMatchObject({ success: false });
    expect(world()).toEqual(before);
  });

  // Breaks (fail securely): an unreadable registry allows the change.
  it('refuses, changing nothing, when the registry cannot be read', async () => {
    seedLegacy();
    const before = world();
    dbState.fail.add('select');
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toMatchObject({ success: false });
    dbState.fail.delete('select');
    expect(world()).toEqual(before);
  });

  // Breaks: the one legitimate caller — canonicalizing a legacy id at startup.
  it('canonicalizes a legacy id: everything moves, and the canonical id is configured', async () => {
    seedLegacy();
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: true });

    expect(readFileSync(file(CANONICAL), 'utf8')).toBe('legacy-mail');
    expect(existsSync(file(LEGACY))).toBe(false);
    expect(h.vault.get(CANONICAL)).toBe('legacy-password');
    expect(h.vault.has(LEGACY)).toBe(false);
    expect(runtime.loadPrimaryAccountId()).toBe(CANONICAL);
    expect(h.attachments).toEqual([`move:${LEGACY}->${CANONICAL}`]);
    expect(registry.listRegistryAccounts().find((a) => a.id === CANONICAL)).toMatchObject({ email: 'me@x.com', name: 'Me' });
    // B is untouched (multi-account).
    expect(readFileSync(file(B.id), 'utf8')).toBe('B-mail');
    expect(h.vault.get(B.id)).toBe('B-password');

    // The window then mirrors its list under the new id and opens it: both pass,
    // without a sign-in proof, and the moved mail is what opens.
    await expect(call('accounts:save', [A, B, { ...row('me@x.com'), name: 'Me' }])).resolves.toEqual({ success: true });
    await expect(call('accounts:setActive', CANONICAL)).resolves.toEqual({ success: true });
    expect(readFileSync(file(CANONICAL), 'utf8')).toBe('legacy-mail');
  });

  // Changed deliberately (1.5.3 review): a repeat used to be refused. The
  // window saves its new ids only after every account's change answered, so a
  // window closed in between asks again at the next start — and, refused, kept
  // the old id, whose database had moved: a new empty one was opened for it.
  // Breaks (idempotent re-run): a repeat is applied twice, or refused.
  it('applies an id change once: a repeat completes, moving nothing again', async () => {
    seedLegacy();
    await call('accounts:rekey', LEGACY, CANONICAL);
    const after = world();
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: true });
    expect({ ...world(), attachments: after.attachments }).toEqual(after);
    // The window then opens the account under the new id: its moved mail.
    await expect(call('accounts:setActive', CANONICAL)).resolves.toEqual({ success: true });
    expect(readFileSync(file(CANONICAL), 'utf8')).toBe('legacy-mail');
    expect(existsSync(file(LEGACY))).toBe(false);
  });

  /** After a failed change, the window keeps the old id and opens it: its own mail, not a new empty database. */
  const expectOldIdWhole = async () => {
    expect(registry.isRegisteredAccountId(CANONICAL)).toBe(false);
    expect(h.vault.has(CANONICAL)).toBe(false);
    expect(h.vault.get(LEGACY)).toBe('legacy-password');
    expect(runtime.loadPrimaryAccountId()).toBe(LEGACY);
    // Its send-as addresses too, or main no longer knows them as the user's own.
    expect(registry.readAccountAliases(LEGACY)).toEqual(['sales@x.com']);
    expect(registry.readAccountAliases(CANONICAL)).toEqual([]);
    await expect(call('accounts:setActive', LEGACY)).resolves.toEqual({ success: true });
    expect(readFileSync(file(LEGACY), 'utf8')).toBe('legacy-mail');
    expect(existsSync(file(CANONICAL))).toBe(false);
  };

  /** The retry at the next start (the window closes the account first) completes the change. */
  const expectRetryCompletes = async () => {
    h.runtimes.delete(LEGACY);
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: true });
    expect(registry.isRegisteredAccountId(CANONICAL)).toBe(true);
    expect(h.vault.get(CANONICAL)).toBe('legacy-password');
    expect(h.vault.has(LEGACY)).toBe(false);
    expect(readFileSync(file(CANONICAL), 'utf8')).toBe('legacy-mail');
    expect(runtime.loadPrimaryAccountId()).toBe(CANONICAL);
    expect(registry.readAccountAliases(CANONICAL)).toEqual(['sales@x.com']);
    // Left with the old row, they would outlive the account's removal.
    expect(registry.readAccountAliases(LEGACY)).toEqual([]);
  };

  // Finding 1 (1.5.3 review), partial run. Breaks: the mail database moves
  // first and a later step (here the vault) fails — main answers false, the
  // window keeps the old id and opening it creates a NEW EMPTY database; what
  // the user does that session lands in a file nothing opens again.
  it('leaves the old id whole when the saved secrets cannot be copied, and the retry completes it', async () => {
    seedLegacy();
    h.vaultCopyThrows = true;
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toMatchObject({ success: false });
    await expectOldIdWhole();
    await expectRetryCompletes();
  });

  // Finding 1 (1.5.3 review): the new id's registry row is written FIRST.
  // Breaks: a failed registry write (disk full, database locked) comes after
  // the mail, password and primary pointer moved, so the old id is left with
  // none of them.
  it('moves nothing when the new id\'s registry row cannot be written, and the retry completes it', async () => {
    seedLegacy();
    const before = world();
    dbState.fail.add('insert');
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toMatchObject({ success: false });
    dbState.fail.delete('insert');
    expect(world()).toEqual(before);
    await expectOldIdWhole();
    await expectRetryCompletes();
  });

  // Breaks (transient failure): the database file cannot be renamed (in use,
  // permissions) — the registered row and the copied password are left
  // behind for a mailbox that stayed under the old id.
  it.skipIf(process.platform === 'win32')('undoes the new row and the copied password when the database cannot be moved', async () => {
    seedLegacy();
    chmodSync(h.userData, 0o500); // read + execute: the rename is refused
    try {
      await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toMatchObject({ success: false });
    } finally {
      chmodSync(h.userData, 0o700);
    }
    await expectOldIdWhole();
    await expectRetryCompletes();
  });

  // Breaks: the legacy `sarvinbox.db` primary — its "move" is the primary
  // pointer — reports the change done while the pointer still names the old
  // id, so the new id opens an empty per-id database.
  it('moves a primary on sarvinbox.db by its pointer, and moves nothing when that write fails', async () => {
    registry.upsertRegistryAccount({ ...row('me@x.com'), id: LEGACY, name: 'Me' });
    h.vault.set(LEGACY, 'legacy-password');
    writeFileSync(join(h.userData, runtime.PRIMARY_DB_FILE), 'primary-mail');
    runtime.savePrimaryAccountId(LEGACY);

    dbState.fail.add('meta-write');
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toMatchObject({ success: false });
    dbState.fail.delete('meta-write');
    expect(runtime.loadPrimaryAccountId()).toBe(LEGACY);
    expect(registry.isRegisteredAccountId(CANONICAL)).toBe(false);
    expect(h.vault.has(CANONICAL)).toBe(false);

    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: true });
    expect(runtime.loadPrimaryAccountId()).toBe(CANONICAL);
    await expect(call('accounts:setActive', CANONICAL)).resolves.toEqual({ success: true });
    expect(existsSync(file(CANONICAL))).toBe(false); // it stays on sarvinbox.db
  });

  // Breaks: the primary pointer cannot be READ and is taken for "none" — the
  // change "succeeds" without moving it, and the new id opens an empty database.
  it('moves nothing when the primary pointer cannot be read', async () => {
    seedLegacy();
    const before = world();
    dbState.fail.add('meta-read');
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toMatchObject({ success: false });
    dbState.fail.delete('meta-read');
    expect(world()).toEqual(before);
  });

  // Breaks: an account whose database file is OPEN keeps it under the old
  // file name while everything else moves; the next start opens a new empty
  // database for the new id. Main leaves such a legacy id closed at startup
  // (activatePersistedAccount) so the window can change it.
  it('refuses while the account\'s own database is open, and startup leaves a legacy id closed', async () => {
    registry.upsertRegistryAccount({ ...row('me@x.com'), id: LEGACY, name: 'Me' });
    writeFileSync(file(LEGACY), 'legacy-mail');
    h.vault.set(LEGACY, 'legacy-password');
    h.runtimes.set(LEGACY, { storage: { close: async () => {} }, syncEngine: null, smtpClient: null });
    const before = world();
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: false, error: expect.stringMatching(/open/) });
    expect(world()).toEqual(before);

    // The next start: the registry's active pointer names the legacy id.
    h.runtimes.delete(LEGACY);
    registry.setRegistryActiveAccountId(LEGACY);
    await expect(runtime.activatePersistedAccount(LEGACY)).resolves.toBe(false);
    expect(h.runtimes.has(LEGACY)).toBe(false);
    await expect(call('accounts:rekey', LEGACY, CANONICAL)).resolves.toEqual({ success: true });
    expect(readFileSync(file(CANONICAL), 'utf8')).toBe('legacy-mail');
  });

  // Breaks: a missing or junk id reaches the stores.
  it.each([[undefined, CANONICAL], ['', CANONICAL], [LEGACY, ''], [LEGACY, 42]])('refuses ids %j → %j', async (oldId, newId) => {
    seedLegacy();
    const before = world();
    await expect(call('accounts:rekey', oldId, newId)).resolves.toMatchObject({ success: false });
    expect(world()).toEqual(before);
  });
});

// The removed-account list (tombstones) is read and written loudly (1.5.3
// review): an unreadable store and an empty one are the same value and
// opposite facts (CLAUDE.md).
// What breaks if this block fails: an alias set in Settings is not known to main
// after a restart, or is still "the user's own" once its account is gone.
describe('send-as addresses travel with the account list', () => {
  const answered = async () => {
    const res = await call('accounts:list') as unknown as { success: boolean; data: Array<{ id: string; identities?: string[] }> };
    return Object.fromEntries(res.data.map((account) => [account.id, account.identities]));
  };

  it('saved with the list, answered with it, and gone with the account', async () => {
    await call('accounts:save', [{ ...A, identities: ['a@x.com', 'sales@x.com'] }, B]);
    expect(await answered()).toEqual({ [A.id]: ['sales@x.com'], [B.id]: [] });
    expect(registry.readOwnAddresses().has('sales@x.com')).toBe(true);

    await call('accounts:remove', A.id);
    expect(await answered()).toEqual({ [B.id]: [] });
    expect(registry.readOwnAddresses().has('sales@x.com')).toBe(false);
    expect([...dbState.meta.keys()].filter((key) => key.startsWith('send_as_aliases:'))).toEqual([]);
  });

  // The window must be able to tell the two apart, or it saves "none" over them.
  it('are left out, not answered as none, when they cannot be read', async () => {
    await call('accounts:save', [{ ...A, identities: ['sales@x.com'] }, B]);
    dbState.fail.add('meta-read');
    expect(await answered()).toEqual({ [A.id]: undefined, [B.id]: undefined });
  });
});

describe('the removed-account list cannot be read or written', () => {
  // Breaks: a removal whose tombstone could not be stored wipes the account's
  // data first (and reports a failure for an account it already emptied), or
  // writes a list of one over every other removal.
  it.each([['read', 'meta-read'], ['written', 'meta-write']] as const)('accounts:remove stops before any data goes when the list cannot be %s', async (_label, failPoint) => {
    registry.markAccountRemoved('acct-removed-earlier');
    const before = world();
    dbState.fail.add(failPoint);
    await expect(call('accounts:remove', B.id)).resolves.toMatchObject({ success: false });
    dbState.fail.delete(failPoint);
    expect(world()).toEqual(before);

    // Transient: once it can be read, the removal goes through and keeps the earlier removal.
    await expect(call('accounts:remove', B.id)).resolves.toMatchObject({ success: true });
    expect(registry.isAccountRemoved(B.id)).toBe(true);
    expect(registry.isAccountRemoved('acct-removed-earlier')).toBe(true);
    expect(existsSync(file(B.id))).toBe(false);
  });

  // Breaks: re-adding a removed account "succeeds" though its tombstone could
  // not be cleared — the add's first save then drops its row, and the account
  // is gone at the next launch.
  it('accounts:setActive refuses a re-add whose tombstone cannot be cleared, and stays on the previous account', async () => {
    const back = row('back@x.com');
    registry.markAccountRemoved(back.id);
    proof.noteVerifiedAccount('back@x.com', 'imap.x.com');
    dbState.fail.add('meta-read');
    await expect(call('accounts:setActive', back.id, { adding: true })).resolves.toMatchObject({ success: false });
    dbState.fail.delete('meta-read');
    expect(h.current).toBe(A.id);
    expect(registry.getRegistryActiveAccountId()).toBe(A.id);
    expect(registry.isAccountRemoved(back.id)).toBe(true);
  });

  // Breaks: a switch that fails puts back a persisted active-account pointer it
  // could not read — as "none", so the next launch opens no account.
  it('accounts:setActive never restores a persisted pointer it could not read', async () => {
    dbState.fail.add('meta-read');
    await expect(call('accounts:setActive', B.id)).resolves.toMatchObject({ success: false });
    dbState.fail.delete('meta-read');
    expect(h.current).toBe(A.id);
    expect(registry.getRegistryActiveAccountId()).toBe(A.id);
  });
});

describe('gap 3 — a write that failed answers success: false', () => {
  // Breaks: the account list is reported saved when the core DB refused it.
  it('accounts:save', async () => {
    dbState.fail.add('transaction');
    await expect(call('accounts:save', [{ ...A, name: 'Renamed' }])).resolves.toEqual({ success: false, error: expect.any(String) });
    expect(registry.listRegistryAccounts().find((a) => a.id === A.id)?.name).toBeUndefined();
    // Transient: the next mirror stores it.
    dbState.fail.delete('transaction');
    await expect(call('accounts:save', [{ ...A, name: 'Renamed' }])).resolves.toEqual({ success: true });
    expect(registry.listRegistryAccounts().find((a) => a.id === A.id)?.name).toBe('Renamed');
  });

  // Breaks: the active-account pointer is reported saved when it was not.
  it('accounts:setActivePointer', async () => {
    await expect(call('accounts:setActivePointer', B.id)).resolves.toEqual({ success: true });
    expect(registry.getRegistryActiveAccountId()).toBe(B.id);
    dbState.fail.add('meta-write');
    await expect(call('accounts:setActivePointer', A.id)).resolves.toEqual({ success: false, error: expect.any(String) });
    expect(registry.getRegistryActiveAccountId()).toBe(B.id);
    dbState.fail.delete('meta-write');
    await expect(call('accounts:setActivePointer', null)).resolves.toEqual({ success: true });
    expect(registry.getRegistryActiveAccountId()).toBeNull();
  });

  // Breaks: a setting is reported saved (and main re-reads it) when the core
  // DB refused it — the window then drops nothing, but believes the DB has it.
  it('appSettings:set', async () => {
    await expect(call('appSettings:set', 'sarvinbox-view-mode', 'vertical')).resolves.toEqual({ success: true });
    expect(dbState.settings.get('sarvinbox-view-mode')).toBe('vertical');
    expect(h.settingNotes).toEqual(['sarvinbox-view-mode']);
    dbState.fail.add('settings-write');
    await expect(call('appSettings:set', 'sarvinbox-view-mode', 'horizontal')).resolves.toEqual({ success: false, error: expect.any(String) });
    expect(dbState.settings.get('sarvinbox-view-mode')).toBe('vertical');
    expect(h.settingNotes).toEqual(['sarvinbox-view-mode']);
    // An empty key is not a write either.
    dbState.fail.delete('settings-write');
    await expect(call('appSettings:set', '', 'x')).resolves.toMatchObject({ success: false });
  });

  // Breaks: a delete is reported done while the DB still holds the value.
  it('appSettings:delete', async () => {
    dbState.settings.set('sarvinbox-view-mode', 'vertical');
    dbState.fail.add('settings-write');
    await expect(call('appSettings:delete', 'sarvinbox-view-mode')).resolves.toEqual({ success: false, error: expect.any(String) });
    expect(dbState.settings.get('sarvinbox-view-mode')).toBe('vertical');
    expect(h.settingNotes).toEqual([]);
    dbState.fail.delete('settings-write');
    await expect(call('appSettings:delete', 'sarvinbox-view-mode')).resolves.toEqual({ success: true });
    expect(dbState.settings.has('sarvinbox-view-mode')).toBe(false);
    expect(h.settingNotes).toEqual(['sarvinbox-view-mode']);
  });

  // Breaks: a switch turned off just before a crash is on again at the next start. The window's own copy
  // wins there, and without this it reaches the disk only seconds later.
  it("appSettings: a stored change has the window's own copy written to disk too, a refused one has not", async () => {
    const flushStorageData = vi.fn();
    const from = { sender: { session: { flushStorageData } } };
    const send = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(from, ...args);
    flushStorageData.mockImplementation(() => { expect(dbState.settings.get('sarvinbox-view-mode')).toBe('vertical'); });
    await expect(send('appSettings:set', 'sarvinbox-view-mode', 'vertical')).resolves.toEqual({ success: true });
    expect(flushStorageData).toHaveBeenCalledTimes(1);
    dbState.fail.add('settings-write');
    await send('appSettings:set', 'sarvinbox-view-mode', 'horizontal'); await send('appSettings:delete', 'sarvinbox-view-mode'); await send('appSettings:set', 'evil-key', 'x');
    expect(flushStorageData).toHaveBeenCalledTimes(1);
    dbState.fail.delete('settings-write');
    // Breaks: a setting that WAS stored is reported lost because the disk was not written at once.
    flushStorageData.mockImplementation(() => { throw new Error('sentinel flush'); });
    await expect(send('appSettings:delete', 'sarvinbox-view-mode')).resolves.toEqual({ success: true });
    expect(flushStorageData).toHaveBeenCalledTimes(2);
    expect(dbState.settings.has('sarvinbox-view-mode')).toBe(false);
  });

  // Breaks (CASA 3.1.4): the window writes (or deletes) a setting main keeps
  // for itself — the default-app prompt choice, a future security switch — or
  // stores a non-text value. Only the keys its bootstrap mirrors are taken.
  it.each([
    ['a key main writes itself', 'sarvinbox-default-app-prompt-suppressed'],
    ['an unknown key', 'evil-key'],
    ['a prototype key', '__proto__'],
    ['a non-string key', 42],
  ])('appSettings:set and delete refuse %s without touching the store', async (_what, key) => {
    dbState.settings.set(String(key), 'kept');
    await expect(call('appSettings:set', key, 'x')).resolves.toEqual({ success: false, error: 'The setting could not be saved.' });
    await expect(call('appSettings:delete', key)).resolves.toEqual({ success: false, error: 'The setting could not be deleted.' });
    expect(dbState.settings.get(String(key))).toBe('kept');
    expect(h.settingNotes).toEqual([]);
  });

  // Breaks: a managed key is stored with a non-text value (the store and the
  // boot read expect localStorage strings).
  it.each([null, 7, { a: 1 }, ['x']])('appSettings:set refuses a non-text value %j', async (value) => {
    await expect(call('appSettings:set', 'sarvinbox-view-mode', value)).resolves.toEqual({ success: false, error: 'The setting could not be saved.' });
    expect(dbState.settings.has('sarvinbox-view-mode')).toBe(false);
    expect(h.settingNotes).toEqual([]);
  });
});
