import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { accountIdFor } from '@sarvinbox/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The durable accounts registry. Pinned invariants:
 *   - SECRETS never cross into the registry (passwords / OAuth tokens are
 *     stripped from every config before a write),
 *   - a snapshot mirror NEVER deletes rows it omits (the localStorage-wipe bug),
 *   - seeding only fills MISSING accounts and never overwrites an existing one,
 *   - identity resolution prefers the owning account and returns an EMPTY
 *     identity rather than guessing,
 *   - legacy-file cleanup is gated on the data being provably migrated.
 */

// Mutable mock state. `userData` is filled in beforeAll — the electron mock's
// getPath() is only called at runtime, so it does not need a value at hoist time.
const h = vi.hoisted(() => ({
  userData: '',
  oauthAccounts: [] as Array<{ provider: string; email: string; displayName?: string }>,
  oauthThrows: false,
  imapAccount: null as Record<string, unknown> | null,
  imapThrows: false,
  primaryId: null as string | null,
  storageIds: new Map<unknown, string | null>(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
}));

vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

vi.mock('../../../../electron/services/oauth-token-store', () => ({
  loadAccounts: async () => {
    if (h.oauthThrows) throw new Error('token store locked');
    return h.oauthAccounts;
  },
}));

vi.mock('../../../../electron/services/imap-account-store', () => ({
  loadImapAccount: async () => {
    if (h.imapThrows) throw new Error('keychain locked');
    return h.imapAccount;
  },
}));

vi.mock('../../../../electron/services/accounts-runtime', () => ({
  loadPrimaryAccountId: () => h.primaryId,
}));

vi.mock('../../../../electron/shared', () => ({
  getAccountIdForStorage: (storage: unknown) => h.storageIds.get(storage) ?? null,
}));

vi.mock('@sarvinbox/core', async () => {
  const actual = await vi.importActual<typeof import('@sarvinbox/core')>('@sarvinbox/core');
  return {
    ...actual,
    createLogger: () => ({
      info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {},
    }),
  };
});


import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import {
  accountRegistryExists,
  cleanupMigratedLegacyFiles,
  clearAccountRemoved,
  derivedAccountId,
  isAccountRemoved,
  isRegisteredAccountId,
  markAccountRemoved,
  getRegistryActiveAccountId,
  listRegistryAccounts,
  readAccountAliases,
  readOwnAddresses,
  readOwnAddressNames,
  readRegistryAccounts,
  readSenderName,
  forgetRekeyedAliases,
  registerRekeyedAccount,
  registryAccountEmail,
  savedImapServer,
  rekeySourceAccount,
  removeRegistryAccount,
  resolveAccountEmail,
  resolveAccountIdentity,
  seedAccountRegistryFromDurableStores,
  setRegistryActiveAccountId,
  upsertRegistryAccount,
  upsertRegistryAccounts,
  writeRegistryActiveAccountId,
  type RegistryAccount,
} from '../../../../electron/services/accounts-registry';

const account = (over: Partial<RegistryAccount> = {}): RegistryAccount => ({
  id: 'acct-a',
  email: 'a@example.com',
  imapConfig: { host: 'imap.example.com', username: 'a@example.com' },
  smtpConfig: null,
  smtpConfigured: false,
  ...over,
});

/** An account whose id is the one main derives from its own address and server. */
const own = (email: string, host = 'imap.x.com', over: Partial<RegistryAccount> = {}): RegistryAccount =>
  account({ id: accountIdFor(email, host), email, imapConfig: { host, username: email }, ...over });

/** `mayAdd` for a snapshot: main holds a sign-in proof for every id / for none. */
const proven = () => true;
const unproven = () => false;

beforeAll(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-registry-'));
});

beforeEach(() => {
  resetFakeCoreDb();
  h.oauthAccounts = [];
  h.oauthThrows = false;
  h.imapAccount = null;
  h.imapThrows = false;
  h.primaryId = null;
  h.storageIds.clear();
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});

afterAll(() => {
  rmSync(h.userData, { recursive: true, force: true });
});

describe('upsertRegistryAccount', () => {
  it('strips every secret field from BOTH configs before writing', () => {
    upsertRegistryAccount(
      account({
        imapConfig: {
          host: 'imap.example.com', username: 'a@example.com',
          password: 'imap-secret', accessToken: 'at', refreshToken: 'rt',
        },
        smtpConfig: { host: 'smtp.example.com', password: 'smtp-secret', accessToken: 'at2' },
        smtpConfigured: true,
      }),
    );
    const [stored] = listRegistryAccounts();
    expect(stored.imapConfig).toEqual({ host: 'imap.example.com', username: 'a@example.com' });
    expect(stored.smtpConfig).toEqual({ host: 'smtp.example.com' });
    // ...and nothing secret survived anywhere in the serialized row.
    const raw = JSON.stringify([...dbState.rows.values()]);
    expect(raw).not.toContain('imap-secret');
    expect(raw).not.toContain('smtp-secret');
    expect(raw).not.toContain('refreshToken');
  });

  it('denormalizes authMethod / oauthProvider out of the imap config', () => {
    upsertRegistryAccount(
      account({ imapConfig: { host: 'imap.gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' } }),
    );
    const row = dbState.rows.get('acct-a')!;
    expect(row.auth_method).toBe('oauth2');
    expect(row.oauth_provider).toBe('gmail');
  });

  it('ignores an account with no id or no email', () => {
    upsertRegistryAccount(account({ id: '' }));
    upsertRegistryAccount(account({ email: '' }));
    upsertRegistryAccount(undefined as unknown as RegistryAccount);
    expect(listRegistryAccounts()).toHaveLength(0);
  });

  it('defaults the tri-state flags to ON and only stores 0 for an explicit false', () => {
    upsertRegistryAccount(account({ id: 'defaults' }));
    upsertRegistryAccount(
      account({ id: 'explicit', includeInUnified: false, backgroundSync: false, notify: false }),
    );
    expect(dbState.rows.get('defaults')).toMatchObject({
      include_in_unified: 1, background_sync: 1, notify: 1,
    });
    expect(dbState.rows.get('explicit')).toMatchObject({
      include_in_unified: 0, background_sync: 0, notify: 0,
    });
  });

  it('updating an existing id overwrites its fields in place (no duplicate row)', () => {
    upsertRegistryAccount(account({ name: 'First' }));
    upsertRegistryAccount(account({ name: 'Second', color: '#fff' }));
    const rows = listRegistryAccounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Second', color: '#fff' });
  });
});

describe('listRegistryAccounts', () => {
  it('maps rows back to the renderer shape (JSON configs, tri-state flags, ordering)', () => {
    upsertRegistryAccount(account({ id: 'first', email: 'first@x.com', name: 'First' }));
    upsertRegistryAccount(account({ id: 'second', email: 'second@x.com', notify: false }));
    const [first, second] = listRegistryAccounts();
    expect(first).toEqual({
      id: 'first',
      email: 'first@x.com',
      name: 'First',
      imapConfig: { host: 'imap.example.com', username: 'a@example.com' },
      smtpConfig: null,
      smtpConfigured: false,
      color: undefined,
      includeInUnified: true,
      backgroundSync: true,
      notify: true,
    });
    expect(second.notify).toBe(false);
  });

  it('surfaces undefined (not null) for absent optional columns', () => {
    dbState.rows.set('sparse', {
      id: 'sparse', email: 's@x.com', name: null, imap_config: null, smtp_config: null,
      smtp_configured: 0, auth_method: null, oauth_provider: null, color: null,
      include_in_unified: null, background_sync: null, notify: null,
      created_at: 1, updated_at: 1,
    });
    expect(listRegistryAccounts()[0]).toMatchObject({
      name: undefined, color: undefined,
      includeInUnified: undefined, backgroundSync: undefined, notify: undefined,
    });
  });

  it('tolerates a corrupt JSON config (null instead of a throw)', () => {
    dbState.rows.set('bad', {
      id: 'bad', email: 'b@x.com', name: null, imap_config: '{not json', smtp_config: null,
      smtp_configured: 1, auth_method: null, oauth_provider: null, color: null,
      include_in_unified: 1, background_sync: 1, notify: 1, created_at: 1, updated_at: 1,
    });
    const [row] = listRegistryAccounts();
    expect(row.imapConfig).toBeNull();
    expect(row.smtpConfigured).toBe(true);
  });

  it('returns [] when the query itself fails', () => {
    dbState.fail.add('select');
    expect(listRegistryAccounts()).toEqual([]);
  });

  // The distinction that cost two live mailbox DBs: a failed read and an empty
  // registry are the same VALUE but opposite FACTS. Anything that deletes files
  // must call the throwing read, so "I could not find out" can never be acted on
  // as "there are no accounts". If this ever stops throwing, the startup sweep
  // silently regains permission to delete every mailbox on the machine.
  it('readRegistryAccounts THROWS on a failed read instead of answering "empty"', () => {
    upsertRegistryAccount(account({ id: 'live', email: 'live@x.com' }));
    dbState.fail.add('select');
    expect(() => readRegistryAccounts()).toThrow();
    dbState.fail.delete('select');
    expect(readRegistryAccounts().map((a) => a.id)).toEqual(['live']);
  });
});

// The ONE membership check every path that opens a mailbox database or
// resolves a named account relies on (ensureAccountRuntime, the strict
// resolvers, accounts:setActive). Every other suite replaces it with a mock, so
// this is the only place its real behaviour is pinned.
describe('isRegisteredAccountId — the real check', () => {
  // Breaks: a configured account is refused (its mailbox can no longer be
  // opened), or an unknown one is admitted (a blank database is created for it).
  it('is true for exactly the listed ids', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@x.com' }));
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@x.com' }));
    expect(isRegisteredAccountId('acct-a')).toBe(true);
    expect(isRegisteredAccountId('acct-b')).toBe(true);
    expect(isRegisteredAccountId('acct-c')).toBe(false);
    expect(isRegisteredAccountId('acct-')).toBe(false); // a prefix is not a member
  });

  // Breaks: the empty-registry case (fresh install) admits something.
  it('is false for anything when the registry is empty, and for an empty or non-string id', () => {
    expect(isRegisteredAccountId('acct-a')).toBe(false);
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@x.com' }));
    expect(isRegisteredAccountId('')).toBe(false);
    expect(isRegisteredAccountId(undefined as unknown as string)).toBe(false);
    expect(isRegisteredAccountId(7 as unknown as string)).toBe(false);
  });

  // Breaks (fail securely): an unreadable registry answered "not configured"
  // (a quiet refusal the caller cannot tell from a removed account) or, worse,
  // "configured". "Could not find out" must THROW.
  it('THROWS when the registry cannot be read — never false', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@x.com' }));
    dbState.fail.add('select');
    expect(() => isRegisteredAccountId('acct-a')).toThrow();
    expect(() => isRegisteredAccountId('acct-unknown')).toThrow();
    dbState.fail.delete('select');
    expect(isRegisteredAccountId('acct-a')).toBe(true);
  });
});

// accounts:remove drops the registry row, but the window keeps the account in
// its list until the removal returns (it waits for the OAuth sign-out), and any
// snapshot it mirrors meanwhile used to write the row straight back — on the
// next launch the removed account was "configured" again. A token left on disk
// did the same through seeding.
describe('removed-account tombstones', () => {
  // Breaks: THE resurrection — a snapshot mirrored during the removal (or any
  // time after) re-adds the removed account.
  it('keeps a removed account out of every snapshot, without dropping the others', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@x.com' }));
    const gone = own('gone@x.com');
    markAccountRemoved(gone.id);
    // Even with a sign-in proof: only the add flow's activation clears a tombstone.
    // (The other row's write is seen in its name: since 1.5.3 a mirror no
    // longer changes an account's address, which this used to show it by.)
    upsertRegistryAccounts([gone, account({ id: 'acct-a', email: 'a@x.com', name: 'Renamed' })], proven);
    expect(listRegistryAccounts().map((a) => [a.id, a.name])).toEqual([['acct-a', 'Renamed']]);
    expect(isRegisteredAccountId(gone.id)).toBe(false);
  });

  // Breaks: a single-row write (seeding from a token left on disk) re-adds it.
  it('keeps a removed account out of single upserts and of seeding', async () => {
    markAccountRemoved(accountIdFor('gone@example.com', 'imap.example.com'));
    upsertRegistryAccount(account({ id: accountIdFor('gone@example.com', 'imap.example.com'), email: 'gone@example.com' }));
    h.imapAccount = { host: 'imap.example.com', port: 993, username: 'gone@example.com' };
    await seedAccountRegistryFromDurableStores();
    expect(listRegistryAccounts()).toEqual([]);
  });

  // Breaks: adding the account again (the add flow clears its tombstone) still
  // cannot write its row — the re-added account vanishes on the next launch.
  // Changed deliberately (CASA 3.1.4): the re-added account's row is also a NEW
  // id now, so the snapshot carries main's sign-in proof for it (`proven`) and
  // the row's id is the one derived from its own address and server.
  it('lets the account back once its tombstone is cleared, and only that one', () => {
    const gone = own('gone@x.com');
    const other = own('o@x.com');
    markAccountRemoved(gone.id);
    markAccountRemoved(other.id);
    clearAccountRemoved(gone.id);
    expect(isAccountRemoved(gone.id)).toBe(false);
    expect(isAccountRemoved(other.id)).toBe(true);
    upsertRegistryAccounts([gone, other], proven);
    expect(listRegistryAccounts().map((a) => a.id)).toEqual([gone.id]);
  });

  // Breaks: tombstones lost across a restart (memory only) — the next
  // launch's mirror re-adds the account the user removed.
  it('is durable (kept in the core DB), idempotent and bounded', () => {
    markAccountRemoved('acct-gone');
    markAccountRemoved('acct-gone');
    expect(JSON.parse(dbState.meta.get('removed_account_ids')!)).toEqual(['acct-gone']);
    for (let i = 0; i < 205; i++) markAccountRemoved(`acct-${i}`);
    const kept = JSON.parse(dbState.meta.get('removed_account_ids')!) as string[];
    expect(kept).toHaveLength(200);
    expect(kept.at(-1)).toBe('acct-204');
    expect(isAccountRemoved('acct-gone')).toBe(false); // the oldest went first
  });

  // Breaks: a corrupt tombstone record blocks every write, or throws at the IPC boundary.
  it('reads a corrupt tombstone record as none', () => {
    dbState.meta.set('removed_account_ids', '{not json');
    const a = own('a@x.com');
    expect(isAccountRemoved(a.id)).toBe(false);
    upsertRegistryAccounts([a], proven);
    expect(listRegistryAccounts().map((row) => row.id)).toEqual([a.id]);
    clearAccountRemoved('acct-a'); // nothing to clear: no throw
    markAccountRemoved('');
    expect(isAccountRemoved('')).toBe(false);
  });

  // An unreadable store and an empty one are the same value and opposite facts
  // (CLAUDE.md). Breaks: a failed read of the list is taken for "nothing was
  // removed" — a removed id gets back in, and the next removal WRITES a list of
  // one over every other removal.
  it('THROWS, writing nothing, when the list cannot be read', () => {
    markAccountRemoved('acct-gone');
    markAccountRemoved('acct-other');
    dbState.fail.add('meta-read');
    expect(() => isAccountRemoved('acct-gone')).toThrow(/meta-read/);
    expect(() => markAccountRemoved('acct-new')).toThrow(/meta-read/);
    expect(() => clearAccountRemoved('acct-gone')).toThrow(/meta-read/);
    dbState.fail.delete('meta-read');
    expect(JSON.parse(dbState.meta.get('removed_account_ids')!)).toEqual(['acct-gone', 'acct-other']);
  });

  // Breaks: a removal (or a re-add) is reported done though its tombstone was
  // not stored — the removed account is re-added by the next snapshot or seed.
  it('THROWS when the list cannot be written', () => {
    markAccountRemoved('acct-gone');
    dbState.fail.add('meta-write');
    expect(() => markAccountRemoved('acct-new')).toThrow(/meta-write/);
    expect(() => clearAccountRemoved('acct-gone')).toThrow(/meta-write/);
    dbState.fail.delete('meta-write');
    expect(JSON.parse(dbState.meta.get('removed_account_ids')!)).toEqual(['acct-gone']);
  });

  // Breaks: every gate that drops a removed id lets it through while the list
  // cannot be read — the snapshot mirror, a single upsert (seeding) and an
  // id change all refuse instead.
  it('makes the writers that consult it refuse while it cannot be read', async () => {
    upsertRegistryAccount(account({ id: 'acct-me-x-com', email: 'me@x.com', imapConfig: { host: 'imap.x.com', username: 'me@x.com' } }));
    markAccountRemoved(own('gone@x.com').id);
    dbState.fail.add('meta-read');
    expect(() => upsertRegistryAccounts([own('gone@x.com')], proven)).toThrow(/meta-read/);
    expect(() => upsertRegistryAccount(own('gone@x.com'))).toThrow(/meta-read/);
    expect(() => rekeySourceAccount('acct-me-x-com', accountIdFor('me@x.com', 'imap.x.com'))).toThrow(/meta-read/);
    h.imapAccount = { host: 'imap.x.com', port: 993, username: 'gone@x.com' };
    await seedAccountRegistryFromDurableStores(); // logs and skips that source
    dbState.fail.delete('meta-read');
    expect(isRegisteredAccountId(own('gone@x.com').id)).toBe(false);
  });
});

describe('upsertRegistryAccounts (snapshot mirror)', () => {
  it('NEVER deletes rows the snapshot omits', () => {
    upsertRegistryAccount(account({ id: 'kept', email: 'kept@x.com' }));
    const added = own('new@x.com');
    upsertRegistryAccounts([added], proven);
    expect(listRegistryAccounts().map((a) => a.id)).toEqual(['kept', added.id]);
  });

  it('ignores an empty / non-array snapshot (a transiently-empty renderer)', () => {
    upsertRegistryAccount(account({ id: 'kept' }));
    expect(upsertRegistryAccounts([], proven)).toEqual({ added: [], refused: [] });
    upsertRegistryAccounts(null as unknown as RegistryAccount[], proven);
    expect(listRegistryAccounts()).toHaveLength(1);
  });

  // Changed deliberately (CASA 3.1.4, "a failed write answers false"): this used
  // to swallow the failure, so accounts:save answered success for a list that
  // was never stored. It throws now, and the handler answers `success: false`.
  it('THROWS on a failed write instead of answering "saved"', () => {
    upsertRegistryAccount(account({ id: 'kept', email: 'kept@x.com' }));
    dbState.fail.add('transaction');
    expect(() => upsertRegistryAccounts([account({ id: 'kept', email: 'renamed@x.com' })], proven)).toThrow();
    expect(listRegistryAccounts().map((a) => a.email)).toEqual(['kept@x.com']);
  });

  // Breaks (fail securely): an unreadable registry read as "no accounts" makes
  // every row in the snapshot "new" — or, worse, as "every id is known".
  it('THROWS, writing nothing, when the registry cannot be read', () => {
    dbState.fail.add('select');
    const mayAdd = vi.fn(() => true);
    expect(() => upsertRegistryAccounts([own('a@x.com')], mayAdd)).toThrow();
    expect(mayAdd).not.toHaveBeenCalled();
    dbState.fail.delete('select');
    expect(listRegistryAccounts()).toEqual([]);
  });
});

// What breaks if this block fails (CASA 3.1.4): the window registers any id it
// likes. Every gate that opens a mailbox database for a named account —
// accounts:setActive, ensureAccountRuntime, the named-account resolver — trusts
// this table, so a row written for an id main never saw sign in walks that id
// past all of them.
describe('upsertRegistryAccounts — a NEW id needs main\'s sign-in proof', () => {
  // THE gap. Breaks: accounts:save then accounts:setActive creates a database
  // for an id nobody signed in to.
  it('leaves out a new id main has no sign-in proof for', () => {
    const stranger = own('stranger@x.com');
    expect(upsertRegistryAccounts([stranger], unproven)).toEqual({ added: [], refused: [stranger.id] });
    expect(isRegisteredAccountId(stranger.id)).toBe(false);
    expect(listRegistryAccounts()).toEqual([]);
  });

  // Breaks: adding an account — the row the add flow writes after its first
  // connect is refused, and the new account is gone on the next launch.
  it('writes a new id main saw sign in, and reports it as added', () => {
    const added = own('new@x.com', 'imap.x.com', { name: 'New' });
    const mayAdd = vi.fn((id: string) => id === added.id);
    expect(upsertRegistryAccounts([added], mayAdd)).toEqual({ added: [added.id], refused: [] });
    expect(mayAdd).toHaveBeenCalledWith(added.id);
    expect(listRegistryAccounts()).toEqual([expect.objectContaining({ id: added.id, email: 'new@x.com', name: 'New' })]);
  });

  // Breaks: a proof for one account admits a row that claims another — an id
  // with no relation to its own address and server (another account's id, a
  // legacy form, any string).
  it('leaves out a new row whose id is not the one derived from its own address and server', () => {
    const forged = account({ id: accountIdFor('victim@x.com', 'imap.x.com'), email: 'me@x.com', imapConfig: { host: 'imap.x.com', username: 'me@x.com' } });
    const noHost = account({ id: accountIdFor('me@x.com'), email: 'me@x.com', imapConfig: { username: 'me@x.com' } });
    const result = upsertRegistryAccounts([forged, noHost, account({ id: 'anything', email: 'me@x.com' })], proven);
    expect(result).toEqual({ added: [], refused: [forged.id, noHost.id, 'anything'] });
    expect(listRegistryAccounts()).toEqual([]);
  });

  // Breaks: renaming an account, reordering the list, or changing its
  // settings now needs a fresh sign-in.
  it('updates a configured account freely, with no proof', () => {
    upsertRegistryAccount(account({ id: 'acct-legacy', email: 'a@x.com', name: 'Old' }));
    const mayAdd = vi.fn(() => false);
    const result = upsertRegistryAccounts([account({ id: 'acct-legacy', email: 'a@x.com', name: 'New name', color: '#123456', notify: false })], mayAdd);
    expect(result).toEqual({ added: [], refused: [] });
    expect(mayAdd).not.toHaveBeenCalled();
    expect(listRegistryAccounts()).toEqual([expect.objectContaining({ id: 'acct-legacy', name: 'New name', color: '#123456', notify: false })]);
  });

  // Breaks (multi-account): one unproven row in the snapshot blocks the
  // update of every configured account beside it.
  it('writes the admitted rows of a mixed snapshot and leaves out only the unproven one', () => {
    upsertRegistryAccount(own('a@x.com'));
    const stranger = own('stranger@x.com');
    const result = upsertRegistryAccounts([own('a@x.com', 'imap.x.com', { name: 'Renamed' }), stranger], unproven);
    expect(result).toEqual({ added: [], refused: [stranger.id] });
    expect(listRegistryAccounts().map((a) => [a.id, a.name])).toEqual([[accountIdFor('a@x.com', 'imap.x.com'), 'Renamed']]);
  });

  // Breaks: the same new account listed twice is "added" twice (a proof settled
  // twice) or refused the second time.
  it('treats a repeated new row in one snapshot as one add', () => {
    const added = own('new@x.com');
    expect(upsertRegistryAccounts([added, { ...added, name: 'Again' }], proven)).toEqual({ added: [added.id], refused: [] });
    expect(listRegistryAccounts()).toEqual([expect.objectContaining({ id: added.id, name: 'Again' })]);
  });

  // Breaks: a row without an id or address (or a junk id) reaches the write.
  it('skips rows without an id or an address', () => {
    const result = upsertRegistryAccounts([
      account({ id: '', email: 'a@x.com' }),
      account({ email: '' }),
      { ...account(), id: 42 as unknown as string },
      null as unknown as RegistryAccount,
    ], proven);
    expect(result).toEqual({ added: [], refused: [] });
    expect(listRegistryAccounts()).toEqual([]);
  });
});

// What breaks if this block fails (1.5.3): the window's mirror re-points an
// existing account at another mailbox. Its database holds its own server's
// UIDs, folder state and queued changes, and connect-owner.ts decides from
// these three fields whose mailbox may fill it — so a window that could rewrite
// them could then fill the account with another server's or user's mail.
describe('upsertRegistryAccounts — an existing account keeps its mailbox', () => {
  const ME = own('me@x.com', 'imap.x.com', { imapConfig: { host: 'imap.x.com', username: 'me@x.com', port: 993, security: 'ssl' } });

  // THE rule. Breaks: a mirror moves an account to another server or user.
  it('keeps the recorded address, user name and incoming server, and writes everything else', () => {
    upsertRegistryAccount(ME);
    const sent = {
      ...ME,
      email: 'victim@y.com',
      name: 'Renamed',
      imapConfig: { host: 'imap.y.com', username: 'victim@y.com', port: 143, security: 'starttls' },
    };
    expect(upsertRegistryAccounts([sent], unproven)).toEqual({ added: [], refused: [] });
    expect(listRegistryAccounts()).toEqual([expect.objectContaining({
      id: ME.id,
      email: 'me@x.com',
      name: 'Renamed',
      imapConfig: { host: 'imap.x.com', username: 'me@x.com', port: 143, security: 'starttls' },
    })]);
  });

  // Breaks: the same mailbox spelled another way (case, a trailing root dot,
  // spaces) counts as a change, or an account's settings can no longer be saved.
  it('takes the same mailbox in another spelling as no change', () => {
    upsertRegistryAccount(ME);
    const sent = { ...ME, email: 'ME@X.com', imapConfig: { host: 'IMAP.x.com.', username: ' me@x.COM ', port: 993, security: 'ssl' }, notify: false };
    upsertRegistryAccounts([sent], unproven);
    expect(listRegistryAccounts()).toEqual([expect.objectContaining({ email: 'ME@X.com', imapConfig: sent.imapConfig, notify: false })]);
  });

  // Breaks: a snapshot with no incoming config wipes the recorded server.
  it('keeps the recorded incoming config when the window sends none', () => {
    upsertRegistryAccount(ME);
    upsertRegistryAccounts([{ ...ME, imapConfig: null }], unproven);
    expect(listRegistryAccounts()[0].imapConfig).toEqual(ME.imapConfig);
  });

  // Breaks: an account whose record names no server or login can never get
  // one (nothing recorded, so there is nothing to keep).
  it('takes the window\'s server and login where none is recorded', () => {
    upsertRegistryAccount(account({ id: 'acct-bare', email: 'b@x.com', imapConfig: { port: 993 } }));
    upsertRegistryAccounts([account({ id: 'acct-bare', email: 'b@x.com', imapConfig: { host: 'imap.x.com', username: 'b@x.com', port: 993 } })], unproven);
    expect(listRegistryAccounts()[0].imapConfig).toEqual({ host: 'imap.x.com', username: 'b@x.com', port: 993 });
  });

  // Multi-account. Breaks: one account's kept mailbox leaks onto another row.
  it('keeps each account\'s own mailbox in a snapshot of several', () => {
    const other = own('other@x.com');
    upsertRegistryAccount(ME);
    upsertRegistryAccount(other);
    upsertRegistryAccounts([
      { ...ME, imapConfig: { ...ME.imapConfig, host: 'imap.y.com' } },
      { ...other, name: 'Other', imapConfig: { host: 'imap.z.com', username: 'other@x.com' } },
    ], unproven);
    expect(listRegistryAccounts().map((a) => [a.id, a.imapConfig?.host, a.name ?? null])).toEqual([
      [ME.id, 'imap.x.com', null],
      [other.id, 'imap.x.com', 'Other'],
    ]);
  });
});

describe('derivedAccountId (the id main derives from an account\'s own settings)', () => {
  // Breaks: main and the window disagree on an account's canonical id — the
  // window's canonicalization asks for an id change main then refuses.
  it('is accountIdFor(login, server), the login falling back to the address', () => {
    expect(derivedAccountId(own('a@x.com'))).toBe(accountIdFor('a@x.com', 'imap.x.com'));
    expect(derivedAccountId(account({ email: 'a@x.com', imapConfig: { host: 'IMAP.X.com', username: 'Login@X.com' } })))
      .toBe(accountIdFor('login@x.com', 'imap.x.com'));
    expect(derivedAccountId(account({ email: 'a@x.com', imapConfig: { host: 'imap.x.com' } }))).toBe(accountIdFor('a@x.com', 'imap.x.com'));
  });

  // Breaks: an account with no server (or no login) gets a host-less id — the
  // legacy form — as its "canonical" id.
  it('is null with no server, no login and no address, or junk', () => {
    expect(derivedAccountId(account({ imapConfig: { username: 'a@x.com' } }))).toBeNull();
    expect(derivedAccountId(account({ imapConfig: { host: '   ', username: 'a@x.com' } }))).toBeNull();
    expect(derivedAccountId(account({ imapConfig: null }))).toBeNull();
    expect(derivedAccountId(account({ email: '', imapConfig: { host: 'imap.x.com' } }))).toBeNull();
    expect(derivedAccountId(account({ email: '', imapConfig: { host: 7, username: 9 } as never }))).toBeNull();
    expect(derivedAccountId(undefined)).toBeNull();
  });
});

// What breaks if this block fails (CASA 3.1.4): accounts:rekey trusts both ids.
// With `newId` another configured account, main dropped `oldId`'s saved
// password, merged its cached attachments into the other account's, and — when
// `oldId` was the primary — pointed the other account at `oldId`'s mail.
describe('rekeySourceAccount (which id changes are allowed)', () => {
  const LEGACY = 'acct-me-x-com';
  const legacy = () => account({ id: LEGACY, email: 'me@x.com', imapConfig: { host: 'imap.x.com', username: 'me@x.com' } });
  const CANONICAL = accountIdFor('me@x.com', 'imap.x.com');

  // Breaks: the one legitimate caller — canonicalizing a legacy id.
  it('allows exactly the id main derives from the account\'s own settings', () => {
    upsertRegistryAccount(legacy());
    expect(rekeySourceAccount(LEGACY, CANONICAL)).toEqual({
      source: expect.objectContaining({ id: LEGACY, email: 'me@x.com' }),
      target: null,
    });
  });

  // THE gap. Breaks: `newId` is a configured row for ANOTHER mailbox — here one
  // whose id collides with the canonical id (ids are normalised, so `me-x@com`
  // and `me@x.com` share one), or a row recording another user or server.
  it.each([
    ['another address with the same id', { email: 'me-x@com', imapConfig: { host: 'imap.x.com', username: 'me-x@com' } }],
    ['another IMAP user name', { email: 'me@x.com', imapConfig: { host: 'imap.x.com', username: 'someone-else' } }],
    ['another incoming server', { email: 'me@x.com', imapConfig: { host: 'imap.attacker.example', username: 'me@x.com' } }],
    ['no server at all', { email: 'me@x.com', imapConfig: { username: 'me@x.com' } }],
  ])('refuses a new id that is already configured for %s', (_label, over) => {
    upsertRegistryAccount(legacy());
    upsertRegistryAccount(account({ id: CANONICAL, ...over }));
    expect(() => rekeySourceAccount(LEGACY, CANONICAL)).toThrow(/already belongs/);
  });

  // Changed deliberately (1.5.3 review): a canonical row for the SAME mailbox
  // used to be refused like another account's. Startup seeding writes exactly
  // that row (from the saved sign-in) before the window canonicalizes, and the
  // id change now registers the new id FIRST — so a refusal here left the
  // account on its old id forever. Breaks: such an install can never
  // canonicalize, and a change that stopped halfway can never be retried.
  it('allows a new id already configured for the SAME mailbox, and returns that row', () => {
    upsertRegistryAccount(legacy());
    upsertRegistryAccount(own('ME@X.com ', 'IMAP.X.COM.', { id: CANONICAL, name: 'Seeded' }));
    expect(rekeySourceAccount(LEGACY, CANONICAL)).toEqual({
      source: expect.objectContaining({ id: LEGACY }),
      target: expect.objectContaining({ id: CANONICAL, name: 'Seeded' }),
    });
  });

  // Breaks: the IMAP user name is compared even where a row recorded none (it
  // then signs in with its address, as the id was derived).
  it('compares the address where a row records no IMAP user name', () => {
    upsertRegistryAccount(account({ id: LEGACY, email: 'me@x.com', imapConfig: { host: 'imap.x.com' } }));
    upsertRegistryAccount(own('me@x.com'));
    expect(rekeySourceAccount(LEGACY, CANONICAL).target).toEqual(expect.objectContaining({ id: CANONICAL }));
  });

  // Breaks: `newId` is any id the window likes.
  it.each([
    ['another account\'s id', accountIdFor('victim@x.com', 'imap.x.com')],
    ['the same address on another server', accountIdFor('me@x.com', 'imap.other.com')],
    ['a host-less id', accountIdFor('me@x.com')],
    ['junk', 'acct-whatever'],
  ])('refuses a new id that is not the account\'s own canonical id: %s', (_label, newId) => {
    upsertRegistryAccount(legacy());
    expect(() => rekeySourceAccount(LEGACY, newId)).toThrow(/not the id/);
  });

  // Breaks: `oldId` is any id — an unconfigured one names nothing main may move.
  it('refuses an old id that is not a configured account', () => {
    expect(() => rekeySourceAccount('acct-ghost-x-com', accountIdFor('ghost@x.com', 'imap.x.com'))).toThrow(/not configured/);
  });

  // Breaks (CASA 6.2.1): a refusal stops being worded for the user, so
  // accounts:rekey answers its fallback instead of the reason; or an
  // unreadable registry's error is dressed up as a refusal and its text shown.
  it('words its refusals for the user, and never an unreadable registry', () => {
    expect(() => rekeySourceAccount('acct-ghost-x-com', accountIdFor('ghost@x.com', 'imap.x.com')))
      .toThrow(expect.objectContaining({ name: 'UserFacingError' }));
    upsertRegistryAccount(legacy());
    dbState.fail.add('select');
    expect(() => rekeySourceAccount(LEGACY, CANONICAL)).toThrow(expect.not.objectContaining({ name: 'UserFacingError' }));
  });

  // Breaks: a removed account's id comes back through an id change.
  it('refuses a new id the user removed', () => {
    upsertRegistryAccount(legacy());
    markAccountRemoved(CANONICAL);
    expect(() => rekeySourceAccount(LEGACY, CANONICAL)).toThrow(/already belongs/);
  });

  // Breaks: an account with no server has no canonical id to move to.
  it('refuses when the account\'s settings name no server', () => {
    upsertRegistryAccount(account({ id: LEGACY, email: 'me@x.com', imapConfig: { username: 'me@x.com' } }));
    expect(() => rekeySourceAccount(LEGACY, CANONICAL)).toThrow(/not the id/);
  });

  // Breaks (fail securely): an unreadable registry is a guess either way.
  it('THROWS when the registry cannot be read', () => {
    upsertRegistryAccount(legacy());
    dbState.fail.add('select');
    expect(() => rekeySourceAccount(LEGACY, CANONICAL)).toThrow(/select failed/);
  });

  // Breaks: a missing or non-string id reaches the registry.
  it.each([['', CANONICAL], [LEGACY, ''], [undefined, CANONICAL], [LEGACY, 5]])('refuses ids %j → %j', (oldId, newId) => {
    upsertRegistryAccount(legacy());
    expect(() => rekeySourceAccount(oldId as string, newId as string)).toThrow(/required/);
  });
});

describe('registerRekeyedAccount', () => {
  // Breaks: after a real id change the canonical id is not configured, so the
  // window's next mirror (and its activation) of the account is refused.
  it('registers the new id with the old row\'s settings and keeps the old row', () => {
    const source = account({ id: 'acct-me-x-com', email: 'me@x.com', name: 'Me', color: '#abcdef', imapConfig: { host: 'imap.x.com', username: 'me@x.com' } });
    upsertRegistryAccount(source);
    registerRekeyedAccount(source, accountIdFor('me@x.com', 'imap.x.com'));
    expect(listRegistryAccounts().map((a) => [a.id, a.name, a.color])).toEqual([
      ['acct-me-x-com', 'Me', '#abcdef'],
      [accountIdFor('me@x.com', 'imap.x.com'), 'Me', '#abcdef'],
    ]);
  });

  // Breaks: a seeded row for the same mailbox keeps its own settings, so the
  // account loses its name, colour and preferences when its id changes.
  it('gives a row the new id already had the old row\'s settings', () => {
    const source = account({ id: 'acct-me-x-com', email: 'me@x.com', name: 'Me', color: '#abcdef', imapConfig: { host: 'imap.x.com', username: 'me@x.com' } });
    upsertRegistryAccount(source);
    upsertRegistryAccount(own('me@x.com', 'imap.x.com', { name: 'Seeded' }));
    registerRekeyedAccount(source, accountIdFor('me@x.com', 'imap.x.com'));
    expect(listRegistryAccounts().find((a) => a.id === accountIdFor('me@x.com', 'imap.x.com'))).toEqual(
      expect.objectContaining({ name: 'Me', color: '#abcdef' }),
    );
  });

  // Breaks: a failed write is reported as an id change that happened.
  it('THROWS on a failed write', () => {
    dbState.fail.add('insert');
    expect(() => registerRekeyedAccount(account(), accountIdFor('a@example.com', 'imap.example.com'))).toThrow();
  });
});

describe('removeRegistryAccount', () => {
  it('removes the row and clears the active pointer when it pointed at it', () => {
    upsertRegistryAccount(account());
    setRegistryActiveAccountId('acct-a');
    removeRegistryAccount('acct-a');
    expect(listRegistryAccounts()).toHaveLength(0);
    expect(getRegistryActiveAccountId()).toBeNull();
  });

  it('leaves an active pointer to a DIFFERENT account alone', () => {
    upsertRegistryAccount(account({ id: 'a' }));
    upsertRegistryAccount(account({ id: 'b', email: 'b@x.com' }));
    setRegistryActiveAccountId('b');
    removeRegistryAccount('a');
    expect(getRegistryActiveAccountId()).toBe('b');
  });

  it('is idempotent and no-ops on an empty id', () => {
    removeRegistryAccount('');
    expect(() => removeRegistryAccount('never-existed')).not.toThrow();
  });

  it('swallows a delete failure', () => {
    upsertRegistryAccount(account());
    dbState.fail.add('delete');
    expect(() => removeRegistryAccount('acct-a')).not.toThrow();
    expect(listRegistryAccounts()).toHaveLength(1);
  });
});

describe('the active-account pointer', () => {
  it('round-trips and can be cleared with null', () => {
    expect(getRegistryActiveAccountId()).toBeNull();
    setRegistryActiveAccountId('acct-a');
    expect(getRegistryActiveAccountId()).toBe('acct-a');
    setRegistryActiveAccountId(null);
    expect(getRegistryActiveAccountId()).toBeNull();
  });

  // Breaks: accounts:setActivePointer answers success for a pointer it never
  // stored — or the long-standing best-effort writer starts throwing at its
  // callers (removal, seeding, the switch's rollback).
  it('writeRegistryActiveAccountId THROWS on a failed write, where setRegistryActiveAccountId only logs', () => {
    writeRegistryActiveAccountId('acct-a');
    expect(getRegistryActiveAccountId()).toBe('acct-a');
    dbState.fail.add('meta-write');
    expect(() => writeRegistryActiveAccountId('acct-b')).toThrow();
    expect(() => setRegistryActiveAccountId('acct-b')).not.toThrow();
    expect(getRegistryActiveAccountId()).toBe('acct-a');
    dbState.fail.delete('meta-write');
    writeRegistryActiveAccountId(null);
    expect(getRegistryActiveAccountId()).toBeNull();
  });
});

describe('readOwnAddresses / readOwnAddressNames', () => {
  const settings = (value: string) => dbState.settings.set('sarvinbox-settings', value);

  // Missing one means mail may name that address. The sign-in name counts only
  // when it is an address; case and spaces must not hide a match.
  it('lists every account by its address and its sign-in address, lowercased', () => {
    upsertRegistryAccount(account({ email: ' A@Example.com ', imapConfig: { username: 'Login@Example.com' } }));
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@example.com', imapConfig: { username: 'plain-login' } }));
    upsertRegistryAccount(account({ id: 'acct-c', email: 'c@example.com', imapConfig: null }));
    expect([...readOwnAddresses()]).toEqual(['a@example.com', 'login@example.com', 'b@example.com', 'c@example.com']);
  });

  // "Could not read" answered as "none" would let mail name the user again.
  it('throws when the registry or the settings cannot be read', () => {
    upsertRegistryAccount(account());
    dbState.fail.add('select');
    expect(() => readOwnAddresses()).toThrow();
    expect(() => readOwnAddressNames()).toThrow();
    dbState.fail.clear();
    dbState.fail.add('settings');
    expect(() => readOwnAddressNames()).toThrow();
  });

  // The account's own name is the more specific one; a shared mailbox must not
  // wear one person's name.
  it('prefers the account name, then the Full Name from Settings, and gives a shared mailbox neither', () => {
    settings(JSON.stringify({ profileName: ' Asha Rao ' }));
    upsertRegistryAccount(account({ name: 'Asha at Work' }));
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@example.com', imapConfig: null }));
    upsertRegistryAccount(account({ id: 'acct-c', email: 'support@example.com', imapConfig: null }));
    expect([...readOwnAddressNames()]).toEqual([
      ['a@example.com', 'Asha at Work'], ['b@example.com', 'Asha Rao'], ['support@example.com', null],
    ]);
  });

  // The same address on two servers: a later nameless row must not erase the name.
  it('keeps the name when the same address is configured twice', () => {
    upsertRegistryAccount(account({ name: 'Asha' }));
    upsertRegistryAccount(account({ id: 'acct-b', imapConfig: null }));
    expect([...readOwnAddressNames()]).toEqual([['a@example.com', 'Asha']]);
  });

  // No usable Full Name means "no name", never the text "undefined" or a crash.
  it.each([undefined, '{broken', 'null', '{}', '{"profileName":"  "}', '{"profileName":7}'])('has no name when Settings holds %j', (value) => {
    if (value !== undefined) settings(value);
    upsertRegistryAccount(account());
    expect(readOwnAddressNames().get('a@example.com')).toBeNull();
  });
});

// What breaks if this block fails: main does not know the user's send-as
// addresses, so mail may name them, the AI takes the user's own message for a
// stranger's, and an address of a removed account stays "theirs".
describe('send-as aliases', () => {
  const save = (over: Partial<RegistryAccount> = {}) => upsertRegistryAccounts([account(over)], unproven);
  const fields = (id = 'acct-a') => dbState.meta.get(`send_as_aliases:${id}`);

  beforeEach(() => upsertRegistryAccount(account()));

  it('are kept from the window\'s list, without the account\'s own address, bad ones or repeats', () => {
    expect(readAccountAliases('acct-a')).toEqual([]);
    save({ identities: ['a@example.com', ' Sales@Example.com ', 'sales@example.com', 'not an address', 7 as never, 'hr@example.com'] });
    expect(readAccountAliases('acct-a')).toEqual(['Sales@Example.com', 'hr@example.com']);
  });

  it('follow a removed alias, and are left alone by a list that does not carry them', () => {
    save({ identities: ['sales@example.com', 'hr@example.com'] });
    save({ identities: undefined });
    expect(readAccountAliases('acct-a')).toHaveLength(2);
    save({ identities: ['a@example.com', 'hr@example.com'] });
    expect(readAccountAliases('acct-a')).toEqual(['hr@example.com']);
    save({ identities: ['a@example.com'] });
    expect(fields()).toBeUndefined();
  });

  // Breaks: a window that lost its copy, and added the account again, clears the
  // name recipients see. Clearing it on purpose still works.
  it('and the name survive a list that says nothing about them; an empty name clears it', () => {
    save({ name: 'Asha' });
    save({ name: undefined, color: '#123456' });
    expect(listRegistryAccounts()[0]).toMatchObject({ name: 'Asha', color: '#123456' });
    save({ name: '' });
    expect(listRegistryAccounts()[0]!.name).toBeUndefined();
  });

  it('count as the user\'s own addresses, each account\'s of its own', () => {
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@example.com', imapConfig: null }));
    save({ identities: ['Sales@Example.com'] });
    expect([...readOwnAddresses()]).toEqual(['a@example.com', 'sales@example.com', 'b@example.com']);
    expect(readAccountAliases('acct-b')).toEqual([]);
  });

  // Unreadable is not "has none": mail must not name an address on a guess, and
  // nothing may be written over what could not be read.
  it('THROW when they cannot be read or stored, and nothing is overwritten', () => {
    save({ identities: ['sales@example.com'] });
    dbState.fail.add('meta-read');
    expect(() => readAccountAliases('acct-a')).toThrow();
    expect(() => readOwnAddresses()).toThrow();
    expect(() => save({ identities: ['a@example.com'] })).toThrow();
    dbState.fail.clear();
    dbState.fail.add('meta-write');
    expect(() => save({ identities: ['hr@example.com'] })).toThrow();
    dbState.fail.clear();
    expect(readAccountAliases('acct-a')).toEqual(['sales@example.com']);
  });

  it.each(['{broken', '{"a":1}', 'null'])('read as none when the stored value is %s, which the next list replaces', (value) => {
    dbState.meta.set('send_as_aliases:acct-a', value);
    expect(readAccountAliases('acct-a')).toEqual([]);
    save({ identities: ['sales@example.com'] });
    expect(readAccountAliases('acct-a')).toEqual(['sales@example.com']);
  });

  it('are gone once the account is removed, and no late list brings them back', () => {
    save({ identities: ['sales@example.com'] });
    markAccountRemoved('acct-a');
    removeRegistryAccount('acct-a');
    save({ identities: ['sales@example.com'] });
    expect(fields()).toBeUndefined();
    expect([...readOwnAddresses()]).toEqual([]);
  });

  it('go along with an id change, joined with those the new id had', () => {
    const source = account({ identities: ['sales@example.com'] });
    const newId = accountIdFor('a@example.com', 'imap.example.com');
    upsertRegistryAccounts([source], unproven);
    upsertRegistryAccount(account({ id: newId }));
    dbState.meta.set(`send_as_aliases:${newId}`, '["hr@example.com"]');
    registerRekeyedAccount(source, newId);
    expect(readAccountAliases(newId)).toEqual(['hr@example.com', 'sales@example.com']);
    // Kept until the mail has moved: a change that fails leaves the old id the account.
    expect(readAccountAliases(source.id)).toEqual(['sales@example.com']);
    forgetRekeyedAliases(source.id);
    expect(fields()).toBeUndefined();
    expect(readAccountAliases(newId)).toEqual(['hr@example.com', 'sales@example.com']);
  });

  // Breaks: an id change that is already done is reported as failed, and the
  // window goes back to an id with no mail.
  it('forgetting those of a former id never throws', () => {
    save({ identities: ['sales@example.com'] });
    dbState.fail.add('meta-write');
    expect(() => forgetRekeyedAliases('acct-a')).not.toThrow();
    dbState.fail.delete('meta-write');
    expect(readAccountAliases('acct-a')).toEqual(['sales@example.com']);
  });

  // An address no account can send as must never look configured.
  it('have none for an id that is not one', () => {
    expect(readAccountAliases('')).toEqual([]);
    expect(readAccountAliases('acct-unknown')).toEqual([]);
  });
});

// What breaks if this block fails: the wrong name (another mailbox's, or a
// person's on a shared address) goes out beside the address.
describe('readSenderName', () => {
  beforeEach(() => { dbState.settings.set('sarvinbox-settings', JSON.stringify({ profileName: 'Asha Rao' })); });

  it('is the sending account\'s own name, also on its aliases', () => {
    upsertRegistryAccount(account({ name: 'Asha at Work' }));
    upsertRegistryAccount(account({ id: 'acct-b', name: 'Asha at Home' })); // the same address on another server
    expect(readSenderName('acct-b', 'a@example.com')).toBe('Asha at Home');
    expect(readSenderName('acct-a', 'support@example.com')).toBe('Asha at Work');
  });

  it('is the Full Name on a personal address, and none on a shared one', () => {
    upsertRegistryAccount(account());
    expect(readSenderName('acct-a', 'a@example.com')).toBe('Asha Rao');
    expect(readSenderName('acct-a', 'support@example.com')).toBeNull();
  });

  it('asks every own address when the account is not known, and never names a stranger\'s', () => {
    upsertRegistryAccount(account({ name: 'Asha' }));
    expect(readSenderName(null, ' A@Example.com ')).toBe('Asha');
    expect(readSenderName(null, 'boss@bank.example')).toBeNull();
  });

  it('THROWS when the accounts or the settings cannot be read', () => {
    upsertRegistryAccount(account());
    dbState.fail.add('settings');
    expect(() => readSenderName('acct-a', 'a@example.com')).toThrow();
    dbState.fail.clear();
    dbState.fail.add('select');
    expect(() => readSenderName('acct-a', 'a@example.com')).toThrow();
  });
});

describe('resolveAccountIdentity', () => {
  it('prefers the account that OWNS this storage', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@Example.com', name: 'A' }));
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@Example.com', name: 'B' }));
    const storage = { tag: 'b-db' };
    h.storageIds.set(storage, 'acct-b');
    expect(resolveAccountIdentity(storage)).toEqual({
      email: 'b@Example.com',
      name: 'B',
      aliases: ['a@example.com', 'b@example.com'],
      sendAs: [],
    });
  });

  // The AI, the "from yourself" checks and image trust ask who the user is here.
  // Without the send-as addresses an AI reply went to the user's own alias.
  it('knows the send-as aliases of every account, each address once', () => {
    const a = own('a@example.com', 'imap.x.com', { identities: ['a@example.com', 'Sales@Example.com', 'b@example.com'] });
    const b = own('b@example.com', 'imap.x.com', { identities: ['b@example.com', 'help@example.com'] });
    upsertRegistryAccounts([a, b], proven);
    const storage = {};
    h.storageIds.set(storage, b.id);
    expect(resolveAccountIdentity(storage)).toMatchObject({
      email: 'b@example.com',
      aliases: ['a@example.com', 'b@example.com', 'sales@example.com', 'help@example.com'],
      // Its own alone: mail to another account's alias is not written to this one.
      sendAs: ['help@example.com'],
    });
    // Unreadable: the account itself is still known, or no mail would be sorted at all.
    dbState.fail.add('meta-read');
    expect(resolveAccountIdentity(storage)).toMatchObject({ email: 'b@example.com', aliases: ['a@example.com', 'b@example.com'], sendAs: null });
  });

  it('falls back to the ACTIVE account when the storage maps to nothing', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@x.com' }));
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@x.com', name: 'B' }));
    setRegistryActiveAccountId('acct-b');
    expect(resolveAccountIdentity({}).email).toBe('b@x.com');
  });

  it('falls back to the SOLE account on a single-account install', () => {
    upsertRegistryAccount(account({ email: 'only@x.com' }));
    expect(resolveAccountIdentity().email).toBe('only@x.com');
    expect(resolveAccountEmail()).toBe('only@x.com');
  });

  it('falls back to the SOLE account when the active pointer is stale', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'only@x.com' }));
    setRegistryActiveAccountId('acct-gone');
    expect(resolveAccountIdentity().email).toBe('only@x.com');
  });

  it('defaults aliases to the account address when it is the only row', () => {
    dbState.rows.set('noemail', {
      id: 'noemail', email: '', name: null, imap_config: null, smtp_config: null,
      smtp_configured: 0, auth_method: null, oauth_provider: null, color: null,
      include_in_unified: 1, background_sync: 1, notify: 1, created_at: 1, updated_at: 1,
    });
    dbState.rows.set('acct-a', {
      id: 'acct-a', email: 'Solo@X.com', name: null, imap_config: null, smtp_config: null,
      smtp_configured: 0, auth_method: null, oauth_provider: null, color: null,
      include_in_unified: 1, background_sync: 1, notify: 1, created_at: 2, updated_at: 2,
    });
    setRegistryActiveAccountId('acct-a');
    // The blank-email row is filtered out of the alias list, leaving only the
    // resolved account's own (lowercased) address.
    expect(resolveAccountIdentity()).toEqual({
      email: 'Solo@X.com', name: '', aliases: ['solo@x.com'], sendAs: [],
    });
  });

  it('falls back to the legacy per-DB accounts table when the registry is empty', () => {
    const storage = {
      db: {
        prepare: () => ({
          all: () => [
            { email: 'Legacy@X.com', name: 'Legacy' },
            { email: 'Alias@X.com' },
          ],
        }),
      },
    };
    expect(resolveAccountIdentity(storage)).toEqual({
      email: 'Legacy@X.com',
      name: 'Legacy',
      aliases: ['legacy@x.com', 'alias@x.com'],
    });
  });

  it('returns an EMPTY identity rather than guessing (no registry, no legacy rows)', () => {
    expect(resolveAccountIdentity()).toEqual({ email: '', name: '', aliases: [] });
    expect(resolveAccountIdentity({ db: { prepare: () => ({ all: () => [] }) } })).toEqual({
      email: '', name: '', aliases: [],
    });
    expect(resolveAccountIdentity({ db: { prepare: () => { throw new Error('no such table'); } } }))
      .toEqual({ email: '', name: '', aliases: [] });
  });

  it('a legacy row with a blank email still yields an empty-string email', () => {
    const storage = { db: { prepare: () => ({ all: () => [{ name: 'No Address' }] }) } };
    expect(resolveAccountIdentity(storage)).toEqual({
      email: '', name: 'No Address', aliases: [],
    });
  });
});

describe('registryAccountEmail (strict: this account id, nothing else)', () => {
  // Picks whose Gmail grant a label pass acts with: returning another row's
  // address sends one account's label writes to a different mailbox.
  it('returns the address of exactly the row with this id', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@gmail.com' }));
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@gmail.com' }));
    expect(registryAccountEmail('acct-b')).toBe('b@gmail.com');
    expect(registryAccountEmail('acct-a')).toBe('a@gmail.com');
  });

  // The lenient resolver falls back to the ACTIVE and then the SOLE account.
  // Copying either fallback here would hand an unknown account a real
  // mailbox's grant, which is the wrong-mailbox bug this function exists to stop.
  it('never falls back to the active or the sole account for an unknown id', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@gmail.com' }));
    setRegistryActiveAccountId('acct-a');
    expect(registryAccountEmail('acct-gone')).toBe('');
    expect(resolveAccountEmail()).toBe('a@gmail.com'); // the lenient sibling does guess
  });

  // The pre-account default slot maps to a null id; it must get "unknown",
  // never a lookup that happens to match something.
  it('is empty for a missing id', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@gmail.com' }));
    expect(registryAccountEmail(null)).toBe('');
    expect(registryAccountEmail(undefined)).toBe('');
    expect(registryAccountEmail('')).toBe('');
  });

  // An unreadable registry must answer "unknown" (callers then skip the
  // Gmail API), not throw into a label pass.
  it('is empty, not a throw, when the registry cannot be read', () => {
    upsertRegistryAccount(account({ id: 'acct-a', email: 'a@gmail.com' }));
    dbState.fail.add('select');
    expect(registryAccountEmail('acct-a')).toBe('');
  });
});

// Decides, before the first connection, whether a category chosen by hand stays here or
// waits for the server. Breaks: another account's server, or none, is taken for this one's.
describe('savedImapServer (this account id, nothing else)', () => {
  it('is the server the account was saved with, and null when that is not known', () => {
    upsertRegistryAccount(account({ id: 'acct-a', imapConfig: { host: 'imap.example.com', authMethod: 'oauth2', username: 'a@example.com' } }));
    upsertRegistryAccount(account({ id: 'acct-b', email: 'b@example.com', imapConfig: { host: 'mail.example.com' } }));
    upsertRegistryAccount(account({ id: 'acct-c', email: 'c@example.com', imapConfig: null }));
    expect(savedImapServer('acct-a')).toEqual({ host: 'imap.example.com', authMethod: 'oauth2' });
    expect(savedImapServer('acct-b')).toEqual({ host: 'mail.example.com' });
    for (const unknown of ['acct-c', 'acct-gone', '', null, undefined]) expect(savedImapServer(unknown)).toBeNull();
    dbState.fail.add('select');
    expect(savedImapServer('acct-a')).toBeNull();
  });
});

describe('seedAccountRegistryFromDurableStores', () => {
  it('seeds from the last-good IMAP config with a DETERMINISTIC id and no secrets', async () => {
    h.imapAccount = {
      host: 'imap.example.com', port: 993, username: 'User@Example.com',
      password: 'top-secret', refreshToken: 'rt',
    };
    await seedAccountRegistryFromDurableStores();
    const [seeded] = listRegistryAccounts();
    expect(seeded.id).toBe(accountIdFor('User@Example.com', 'imap.example.com'));
    expect(seeded.id).toBe('acct-user-example-com--imap-example-com');
    expect(seeded.email).toBe('User@Example.com');
    expect(seeded.imapConfig).toEqual({
      host: 'imap.example.com', port: 993, username: 'User@Example.com',
    });
  });

  it('the seeded id is case-insensitive in the email and host-scoped', () => {
    expect(accountIdFor('user@example.com', 'imap.example.com'))
      .toBe(accountIdFor('USER@Example.COM', 'IMAP.example.com'));
    expect(accountIdFor('user@example.com', 'imap.gmail.com'))
      .not.toBe(accountIdFor('user@example.com', 'imap.example.com'));
    expect(accountIdFor('user@example.com')).toBe('acct-user-example-com');
  });

  it('skips an incomplete IMAP config (no host or no username)', async () => {
    h.imapAccount = { host: 'imap.example.com' };
    await seedAccountRegistryFromDurableStores();
    h.imapAccount = { username: 'a@example.com' };
    await seedAccountRegistryFromDurableStores();
    h.imapAccount = null;
    await seedAccountRegistryFromDurableStores();
    expect(listRegistryAccounts()).toHaveLength(0);
  });

  it('NEVER overwrites an account the renderer already mirrored', async () => {
    const id = accountIdFor('a@example.com', 'imap.example.com');
    upsertRegistryAccount(account({ id, email: 'a@example.com', name: 'Renderer Name', color: '#abc' }));
    h.imapAccount = { host: 'imap.example.com', username: 'a@example.com', password: 'p' };
    await seedAccountRegistryFromDurableStores();
    const rows = listRegistryAccounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Renderer Name', color: '#abc' });
  });

  it('seeds OAuth accounts from the provider preset, skipping non-mailbox providers', async () => {
    h.oauthAccounts = [
      { provider: 'gmail', email: 'g@gmail.com', displayName: 'G' },
      { provider: 'sarv', email: 's@sarv.com' },
    ];
    await seedAccountRegistryFromDurableStores();
    const rows = listRegistryAccounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      email: 'g@gmail.com',
      name: 'G',
      smtpConfigured: false,
      imapConfig: {
        host: 'imap.gmail.com', username: 'g@gmail.com',
        authMethod: 'oauth2', oauthProvider: 'gmail',
      },
    });
  });

  it('does not re-seed an OAuth account already present (idempotent across runs)', async () => {
    h.oauthAccounts = [{ provider: 'gmail', email: 'g@gmail.com', displayName: 'First' }];
    await seedAccountRegistryFromDurableStores();
    h.oauthAccounts = [{ provider: 'gmail', email: 'g@gmail.com', displayName: 'Changed' }];
    await seedAccountRegistryFromDurableStores();
    const rows = listRegistryAccounts();
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('First');
  });

  it('a failing source is skipped, not fatal — the other source still seeds', async () => {
    h.imapThrows = true;
    h.oauthAccounts = [{ provider: 'gmail', email: 'g@gmail.com' }];
    await seedAccountRegistryFromDurableStores();
    expect(listRegistryAccounts()).toHaveLength(1);

    resetFakeCoreDb();
    h.imapThrows = false;
    h.imapAccount = { host: 'imap.example.com', username: 'a@example.com' };
    h.oauthThrows = true;
    await seedAccountRegistryFromDurableStores();
    expect(listRegistryAccounts()).toHaveLength(1);
  });

  it('adopts the primary pointer as active ONLY when that account was seeded', async () => {
    h.imapAccount = { host: 'imap.example.com', username: 'a@example.com' };
    h.primaryId = accountIdFor('a@example.com', 'imap.example.com');
    await seedAccountRegistryFromDurableStores();
    expect(getRegistryActiveAccountId()).toBe(h.primaryId);

    resetFakeCoreDb();
    h.primaryId = 'acct-not-seeded';
    await seedAccountRegistryFromDurableStores();
    expect(getRegistryActiveAccountId()).toBeNull();
  });

  it('never clobbers an existing active pointer', async () => {
    setRegistryActiveAccountId('acct-chosen');
    h.imapAccount = { host: 'imap.example.com', username: 'a@example.com' };
    h.primaryId = accountIdFor('a@example.com', 'imap.example.com');
    await seedAccountRegistryFromDurableStores();
    expect(getRegistryActiveAccountId()).toBe('acct-chosen');
  });

  it('swallows a total failure (the registry query itself blowing up)', async () => {
    dbState.fail.add('select');
    await expect(seedAccountRegistryFromDurableStores()).resolves.toBeUndefined();
  });
});

describe('accountRegistryExists', () => {
  it('tracks whether the core DB is on disk', () => {
    expect(accountRegistryExists()).toBe(true);
    dbState.exists = false;
    expect(accountRegistryExists()).toBe(false);
  });
});

describe('cleanupMigratedLegacyFiles', () => {
  const touch = (name: string): string => {
    const p = join(h.userData, name);
    writeFileSync(p, 'x');
    return p;
  };

  it('removes a legacy file (and its siblings) only once its data is migrated', () => {
    touch('oauth-accounts.json');
    touch('oauth-accounts.json.premigrated');
    touch('oauth-accounts.json.bak');
    touch('oauth-accounts.json.tmp');
    dbState.exists = false; // isolate from the accounts-registry.db sweep

    // Not migrated yet -> nothing is touched.
    expect(cleanupMigratedLegacyFiles()).toEqual([]);
    expect(existsSync(join(h.userData, 'oauth-accounts.json'))).toBe(true);

    dbState.blobs.set('oauth-accounts', Buffer.from('envelope'));
    expect(cleanupMigratedLegacyFiles().sort()).toEqual([
      'oauth-accounts.json',
      'oauth-accounts.json.bak',
      'oauth-accounts.json.premigrated',
      'oauth-accounts.json.tmp',
    ]);
    expect(existsSync(join(h.userData, 'oauth-accounts.json'))).toBe(false);
  });

  it('gates META-keyed files on the meta value, not a blob', () => {
    touch('primary-account.json');
    dbState.exists = false;
    expect(cleanupMigratedLegacyFiles()).toEqual([]);
    dbState.meta.set('primary_account_id', 'acct-a');
    expect(cleanupMigratedLegacyFiles()).toEqual(['primary-account.json']);
  });

  it('is idempotent and best-effort when a path cannot be unlinked', () => {
    // A DIRECTORY where a file is expected: unlinkSync throws → warned + skipped.
    mkdirSync(join(h.userData, 'ai-secrets.json'));
    dbState.blobs.set('ai-secrets', Buffer.from('x'));
    dbState.exists = false;
    expect(cleanupMigratedLegacyFiles()).toEqual([]);
    expect(existsSync(join(h.userData, 'ai-secrets.json'))).toBe(true);
    // Second run behaves identically (no throw, nothing removed).
    expect(cleanupMigratedLegacyFiles()).toEqual([]);
  });

  it('removes the dead standalone accounts-registry.db + sidecars once the core DB exists', () => {
    for (const suffix of ['', '-shm', '-wal', '-journal']) touch(`accounts-registry.db${suffix}`);
    dbState.exists = false;
    expect(cleanupMigratedLegacyFiles()).toEqual([]);

    dbState.exists = true;
    expect(cleanupMigratedLegacyFiles().sort()).toEqual([
      'accounts-registry.db',
      'accounts-registry.db-journal',
      'accounts-registry.db-shm',
      'accounts-registry.db-wal',
    ]);
  });

  it('tolerates an unremovable accounts-registry.db', () => {
    mkdirSync(join(h.userData, 'accounts-registry.db'));
    dbState.exists = true;
    expect(cleanupMigratedLegacyFiles()).toEqual([]);
    expect(existsSync(join(h.userData, 'accounts-registry.db'))).toBe(true);
  });
});

describe('module surface', () => {
  it('re-exports the core-DB settings/migration helpers so callers have one import site', async () => {
    const mod = await import('../../../../electron/services/accounts-registry');
    for (const name of [
      'getAllAppSettings', 'setAppSetting', 'deleteAppSetting',
      'isMigrationDone', 'markMigrationDone',
    ]) {
      expect(typeof (mod as unknown as Record<string, unknown>)[name]).toBe('function');
    }
  });
});

describe('oauthIdentityOf', () => {
  // Sign-out on removal keys the token store by exactly this pair; a wrong
  // answer revokes the wrong grant or none at all.
  it('returns provider + username for an oauth2 account', async () => {
    const { oauthIdentityOf } = await import('../../../../electron/services/accounts-registry');
    expect(oauthIdentityOf({ imapConfig: { authMethod: 'oauth2', oauthProvider: 'gmail', username: 'a@gmail.com' } }))
      .toEqual({ provider: 'gmail', email: 'a@gmail.com' });
  });

  // Never act on a guess: password accounts, unknown providers and blank
  // usernames all mean "no grant".
  it('returns null for password, unknown-provider, blank and missing configs', async () => {
    const { oauthIdentityOf } = await import('../../../../electron/services/accounts-registry');
    expect(oauthIdentityOf({ imapConfig: { authMethod: 'password', username: 'a@b.c' } })).toBeNull();
    expect(oauthIdentityOf({ imapConfig: { authMethod: 'oauth2', oauthProvider: '__proto__', username: 'a@b.c' } })).toBeNull();
    expect(oauthIdentityOf({ imapConfig: { authMethod: 'oauth2', oauthProvider: 'gmail', username: '' } })).toBeNull();
    expect(oauthIdentityOf({ imapConfig: { authMethod: 'oauth2', oauthProvider: 'gmail', username: 42 } })).toBeNull();
    expect(oauthIdentityOf({ imapConfig: null })).toBeNull();
    expect(oauthIdentityOf(undefined)).toBeNull();
  });
});
