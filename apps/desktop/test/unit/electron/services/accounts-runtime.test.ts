import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Per-account runtime factory + the userData housekeeping around it.
 *
 * Pinned invariants:
 *   - DB filenames are DETERMINISTIC and hashed (same id -> same file, different
 *     id -> different file, no email in the name),
 *   - `sarvinbox.db` is only ever adopted by the RECORDED primary and never
 *     re-created,
 *   - the primary pointer migrates out of the legacy JSON file exactly once,
 *   - the orphan/stale sweeps only delete files they can prove are dead (known
 *     names, SQLite magic, stale mtime).
 */

const h = vi.hoisted(() => ({
  userData: '',
  registry: [] as Array<{ id: string; imapConfig: { host: string } | null; canonicalId?: string }>,
  dbKey: 'deadbeef',
  storages: [] as Array<{
    opts: Record<string, unknown>; initialized: boolean; closed: boolean; closeThrows: boolean;
    /** Listener the runtime attached for read-model badge repairs, if any. */
    folderCountsListener: ((folderPaths: string[]) => void) | null;
  }>,
  /** Every SyncEngine the runtime built, oldest first. */
  engines: [] as Array<{ reputationLookup: unknown; autocryptSink: unknown }>,
  /** Every sendToWindow(channel, payload) the runtime made. */
  sent: [] as Array<[string, unknown]>,
  runtimes: new Map<string, { storage: unknown; syncEngine: unknown; smtpClient: unknown }>(),
  claimSucceeds: true,
  claimed: [] as string[],
  rekeyedRuntimes: [] as Array<[string, string]>,
  unregistered: [] as string[],
  /** Opening the next mailbox fails with this. */
  openFails: null as Error | null,
  /** Opening a mailbox takes until this resolves (an upgrade waits for its notice). */
  openWaits: null as Promise<void> | null,
  secretsDeleted: [] as string[],
  secretsCopied: [] as Array<[string, string]>,
  secretsDeleteThrows: false,
  /** The vault copy throws (a locked keychain). */
  secretsCopyThrows: false,
  /** What the vault copy answers: whether the new id had no entry before. */
  secretsCopyCreates: true,
  /** The new id's registry row write throws (disk full, locked core DB). */
  registerThrows: false,
  /** The new id's row as the registry already holds it (the same mailbox), or null. */
  rekeyTarget: null as Record<string, unknown> | null,
  /** The registry read fails (the throwing reader's "could not find out"). */
  registryThrows: false,
  /** Every account id `isRegisteredAccountId` was asked about. */
  registryAsked: [] as string[],
  /** The active-account pointer, as `setCurrentAccount` left it. */
  current: null as string | null,
  /** Why the registry refuses the next id change (null: it allows it). */
  rekeyRefusal: null as string | null,
  /** Every step of an id change, in order (the registry's check and write included). */
  rekeySteps: [] as string[],
}));

vi.mock('../../../../electron/services/accounts-registry', () => ({
  listRegistryAccounts: () => h.registry,
  readOwnAddresses: () => new Set(h.registry.map((account) => account.id)),
  // The throwing membership check ensureAccountRuntime gates on.
  isRegisteredAccountId: (id: string) => {
    h.registryAsked.push(id);
    if (h.registryThrows) throw new Error('core DB unreadable');
    return h.registry.some((account) => account.id === id);
  },
  // Which id changes are allowed is the registry's rule (accounts-registry.test.ts,
  // and end to end in accounts-registry-gates.test.ts); here: that rekeyAccount
  // asks first, stops on a refusal, registers the new id FIRST and undoes that
  // row (only if it added it) when the change stops before the mail moved.
  rekeySourceAccount: (oldId: string, newId: string) => {
    h.rekeySteps.push(`check:${oldId}->${newId}`);
    if (h.rekeyRefusal) throw new Error(h.rekeyRefusal);
    return {
      source: { id: oldId, email: 'me@x.com', imapConfig: { host: 'imap.x.com' }, smtpConfig: null, smtpConfigured: false },
      target: h.rekeyTarget,
    };
  },
  registerRekeyedAccount: (source: { id: string }, newId: string) => {
    if (h.registerThrows) throw new Error('core DB locked');
    h.rekeySteps.push(`register:${source.id}->${newId}`);
  },
  removeRegistryAccount: (id: string) => { h.rekeySteps.push(`unregister:${id}`); },
  // The id main derives from a row (its rule: accounts-registry.test.ts); a
  // row here says it outright.
  derivedAccountId: (row: { canonicalId?: string } | undefined) => row?.canonicalId ?? null,
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
}));

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('@sarvinbox/core', async () => ({
  // The real log helpers (see the helper): product log lines go through them.
  ...(await import('../../../helpers/core-log-helpers')),
  // The real reader of the blocklist settings: pure, and what decides whether
  // the stage below is built at all.
  readBlocklistPrefs: (await import('../../../../../../packages/core/src/utils/blocklist-prefs')).readBlocklistPrefs,
  // The real rule for which folder is the INBOX: the badge counts that one.
  findInboxFolder: (await import('../../../../../../packages/core/src/config/folder-mapping')).findInboxFolder,
  createLogger: () => {
    const record = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); };
    return { info: record, warn: record, error: record, debug: record, trace: record };
  },
  SyncEngine: class {
    storage: unknown;
    // Recorded, not ignored: every account's engine must be handed the shared
    // blocklist lookup, or that account's mail is scored on less evidence than
    // the rest without anything reporting it.
    reputationLookup: unknown = null;
    constructor(storage: unknown) { this.storage = storage; h.engines.push(this as never); }
    setReputationLookup(fn: unknown): void { this.reputationLookup = fn; }
    // Same for the Autocrypt sink: an engine without it never learns the keys its mail carries.
    autocryptSink: unknown = null;
    setAutocryptSink(fn: unknown): void { this.autocryptSink = fn; }
  },
  // The blocklist stage itself. Blocklists are on by default (2026-09-23), so
  // every test here builds one over this computer's DNS; it answers "no
  // opinion" and asks nobody.
  ReputationStage: class {
    constructor(public provider: unknown, public cache: unknown) {}
    async assess(): Promise<null> { return null; }
  },
  LocalDnsblProvider: class { constructor(public deps: unknown) {} },
  SarvReputationProvider: class { constructor(public deps: unknown) {} },
  // The blocklist service rebuilds its stage when the Sarv registry is
  // re-pointed; nothing re-points it here.
  onSarvBaseUrlChanged: () => () => {},
}));

// The Sarv provider's token and transport, which the blocklist service imports:
// never reached here, and not worth loading for real.
vi.mock('../../../../electron/services/oauth-service', () => ({
  listSignedInAccounts: async () => [],
  getValidAccessToken: async () => null,
}));
vi.mock('../../../../electron/services/net-fetch', () => ({
  chromiumFetch: async () => { throw new Error('no network in tests'); },
}));

// Async factory on purpose: the sweep needs the REAL shared-directory
// filename. Hard-coding it in the mock would let a rename in storage-node
// silently re-arm the delete that wiped the address book once already.
vi.mock('@sarvinbox/storage-node', async () => ({
  SHARED_CONTACTS_FILE: (await import('../../../../../../packages/storage-node/src/shared-contacts'))
    .SHARED_CONTACTS_FILE,
  SQLiteStorage: class {
    opts: Record<string, unknown>;
    entry: (typeof h.storages)[number];
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
      this.entry = { opts, initialized: false, closed: false, closeThrows: false, folderCountsListener: null };
      h.storages.push(this.entry);
    }
    async initialize(): Promise<void> {
      if (h.openWaits) await h.openWaits;
      if (h.openFails) throw h.openFails;
      this.entry.initialized = true;
    }
    setFolderCountsListener(listener: ((folderPaths: string[]) => void) | null): void {
      this.entry.folderCountsListener = listener;
    }
    async close(): Promise<void> {
      if (this.entry.closeThrows) throw new Error('close failed');
      this.entry.closed = true;
    }
  },
}));

vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: () => h.dbKey }));

vi.mock('../../../../electron/services/compose-journal', () => ({ forgetUnsentMessagesOf: vi.fn() }));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

vi.mock('../../../../electron/services/secure-credential-store', () => ({
  deleteAccountSecrets: async (id: string) => {
    if (h.secretsDeleteThrows) throw new Error('vault locked');
    h.secretsDeleted.push(id);
    h.rekeySteps.push(`secrets-delete:${id}`);
  },
  copyAccountSecrets: async (oldId: string, newId: string) => {
    if (h.secretsCopyThrows) throw new Error('vault locked');
    h.secretsCopied.push([oldId, newId]);
    h.rekeySteps.push(`secrets-copy:${oldId}->${newId}`);
    return h.secretsCopyCreates;
  },
}));

vi.mock('../../../../electron/shared', () => ({
  claimDefaultRuntime: (accountId: string) => {
    h.claimed.push(accountId);
    if (!h.claimSucceeds) return false;
    h.runtimes.set(accountId, { storage: { claimed: true }, syncEngine: {}, smtpClient: null });
    return true;
  },
  getAccountRuntime: (accountId: string) => h.runtimes.get(accountId),
  hasAccountRuntime: (accountId: string) => h.runtimes.has(accountId),
  registerAccountRuntime: (accountId: string, rt: { storage: unknown; syncEngine: unknown; smtpClient: unknown }) => {
    h.runtimes.set(accountId, rt);
  },
  rekeyRuntime: (oldId: string, newId: string) => { h.rekeyedRuntimes.push([oldId, newId]); h.rekeySteps.push(`runtime:${oldId}->${newId}`); },
  getAccountIdForStorage: (storage: unknown) => {
    for (const [accountId, runtime] of h.runtimes) if (runtime.storage === storage) return accountId;
    return null;
  },
  sendToWindow: (channel: string, payload: unknown) => { h.sent.push([channel, payload]); },
  setCurrentAccount: (accountId: string) => { h.current = accountId; },
  unregisterRuntime: (accountId: string) => { h.unregistered.push(accountId); h.runtimes.delete(accountId); },
}));

import { SHARED_CONTACTS_FILE } from '../../../../../../packages/storage-node/src/shared-contacts';
import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import {
  PRIMARY_DB_FILE,
  accountDbExists,
  accountInboxUnread,
  activatePersistedAccount,
  canResolveAccountRuntimes,
  cleanupOrphanedAccountDbs,
  cleanupStaleUserDataArtifacts,
  clearPrimaryAccountId,
  createAccountRuntime,
  dbFileForAccount,
  deleteAccountData,
  ensureAccountRuntime,
  isAccountUnderMaintenance,
  keptAttachmentFolders,
  keptMailboxFiles,
  legacyDbExists,
  loadPrimaryAccountId,
  mailboxHooks,
  openMailbox,
  quiesceAccountRuntime,
  rekeyAccount,
  releaseAccountMaintenance,
  renameAccountDbFiles,
  savePrimaryAccountId,
  watchMailboxes,
} from '../../../../electron/services/accounts-runtime';
import { forgetUnsentMessagesOf } from '../../../../electron/services/compose-journal';

const SQLITE_MAGIC = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(16)]);

const touch = (name: string, content: Buffer | string = 'x'): string => {
  const p = join(h.userData, name);
  writeFileSync(p, content);
  return p;
};

/** Push a file's mtime into the past so the stale-guard treats it as dead. */
const age = (name: string, ms: number): void => {
  const when = (Date.now() - ms) / 1000;
  utimesSync(join(h.userData, name), when, when);
};

beforeAll(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-runtime-'));
});

/** Make `ids` configured accounts (the registry rows ensureAccountRuntime checks). */
const configure = (...ids: string[]): void => {
  h.registry = ids.map((id) => ({ id, imapConfig: null }));
};

beforeEach(() => {
  h.registry = [];
  h.registryThrows = false;
  h.registryAsked.length = 0;
  h.current = null;
  resetFakeCoreDb();
  h.storages.length = 0;
  h.engines.length = 0;
  h.sent.length = 0;
  h.runtimes.clear();
  h.claimSucceeds = true;
  h.claimed.length = 0;
  h.rekeyedRuntimes.length = 0;
  h.unregistered.length = 0;
  h.secretsDeleted.length = 0;
  h.secretsCopied.length = 0;
  h.secretsDeleteThrows = false;
  h.secretsCopyThrows = false;
  h.secretsCopyCreates = true;
  h.registerThrows = false;
  h.openFails = null;
  h.openWaits = null;
  watchMailboxes(null);
  h.rekeyTarget = null;
  h.rekeyRefusal = null;
  h.rekeySteps.length = 0;
  h.dbKey = 'deadbeef';
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});

afterAll(() => {
  rmSync(h.userData, { recursive: true, force: true });
});

describe('accountInboxUnread', () => {
  it('reads the INBOX folder by specialUse, then by a case-insensitive path', () => {
    expect(accountInboxUnread([
      { specialUse: '\\Inbox', unreadCount: 7 },
      { path: 'Archive', unreadCount: 99 },
    ])).toBe(7);
    expect(accountInboxUnread([{ path: 'INBOX', unreadCount: 3 }])).toBe(3);
    expect(accountInboxUnread([{ path: 'inbox', unreadCount: 4 }])).toBe(4);
  });

  it('never adds non-INBOX label/folder unread in', () => {
    expect(accountInboxUnread([
      { path: 'INBOX', unreadCount: 2 },
      { path: 'Work', unreadCount: 40 },
      { specialUse: '\\Junk', unreadCount: 500 },
    ])).toBe(2);
  });

  it('is 0 with no inbox, no count, or no folders at all', () => {
    expect(accountInboxUnread([{ path: 'Archive', unreadCount: 5 }])).toBe(0);
    expect(accountInboxUnread([{ path: 'INBOX' }])).toBe(0);
    expect(accountInboxUnread([])).toBe(0);
    expect(accountInboxUnread([{ specialUse: null, unreadCount: 1 }])).toBe(0);
  });
});

describe('dbFileForAccount', () => {
  it('is deterministic, hashed to 32 hex chars, and leaks no email', () => {
    const id = 'acct-user-example-com--imap-example-com';
    const file = dbFileForAccount(id);
    expect(file).toBe(dbFileForAccount(id));
    expect(file).toMatch(/^sarvinbox-[0-9a-f]{32}\.db$/);
    expect(file).not.toContain('user');
    expect(file).not.toContain('example');
  });

  it('maps distinct ids (same address, different host) to distinct files', () => {
    expect(dbFileForAccount('acct-a--imap.example.com'))
      .not.toBe(dbFileForAccount('acct-a--imap.gmail.com'));
  });

  it('is never the primary or core filename', () => {
    for (const id of ['acct-a', 'acct-b', '']) {
      expect([PRIMARY_DB_FILE, 'sarvinbox-core.db']).not.toContain(dbFileForAccount(id));
    }
  });
});

describe('createAccountRuntime', () => {
  // Regression: cached Gmail cleanup must use this database owner's host, never the active account.
  it('passes the owning account provider to its storage migration', async () => {
    h.registry = [{ id: 'other', imapConfig: { host: 'imap.sarv.com' } }, { id: 'gmail', imapConfig: { host: 'imap.gmail.com' } }];
    await createAccountRuntime('gmail.db', 'gmail');
    await createAccountRuntime('unknown.db', 'unknown');
    expect(h.storages[0].opts.providerHost).toBe('imap.gmail.com');
    expect(h.storages[1].opts.providerHost).toBeUndefined();
  });

  // Regression: a mailbox opened without the user's own addresses lets any
  // message name them again ("American Express" on the user's own address). They
  // are asked for each time, so an account added later counts at once.
  it('tells every mailbox which addresses are the user\'s own, as the registry stands when asked', async () => {
    h.registry = [];
    await createAccountRuntime('own.db', 'own');
    const ownAddresses = h.storages[0].opts.ownAddresses as () => ReadonlySet<string>;
    expect([...ownAddresses()]).toEqual([]);
    h.registry = [{ id: 'added-later', imapConfig: null }];
    expect([...ownAddresses()]).toEqual(['added-later']);
  });

  it('opens the DB under userData with the shared encryption key', async () => {
    const rt = await createAccountRuntime('sarvinbox-abc.db');
    expect(h.storages[0].opts).toMatchObject({
      dbPath: join(h.userData, 'sarvinbox-abc.db'),
      readonly: false,
      verbose: false,
      key: 'deadbeef',
    });
    expect(h.storages[0].initialized).toBe(true);
    expect(rt.smtpClient).toBeNull();
    expect(rt.syncEngine).toBeTruthy();
  });

  // Every account's storage must be wired to push a badge refresh: the read
  // model repairs `folders.unread_count` in the background, and without this the
  // sidebar keeps rendering the stale number until something else happens to
  // reload folders — the "Inbox 7 over an empty list" report, one layer up.
  it('wires the read-model badge repair to a renderer refresh', async () => {
    const rt = await createAccountRuntime('sarvinbox-abc.db');
    h.runtimes.set('acct-owner', { storage: rt.storage, syncEngine: {}, smtpClient: null });

    expect(h.storages[0].folderCountsListener).toBeTypeOf('function');
    h.storages[0].folderCountsListener!(['INBOX']);

    expect(h.sent).toEqual([['folders:updated', { accountId: 'acct-owner', countedFolders: ['INBOX'] }]]);
  });

  // Breaks: ten accounts take ten large caches. Only the ACTIVE account gets the
  // large one, when it becomes active (shared.test.ts); being the legacy primary
  // no longer decides it, because new installs have none.
  it('opens every account, the legacy primary too, with the modest page cache', async () => {
    await createAccountRuntime(PRIMARY_DB_FILE);
    await createAccountRuntime('sarvinbox-other.db');
    for (const { opts } of h.storages) expect(opts.cacheSizeKb).toBeUndefined();
  });
});

describe('the primary-account pointer', () => {
  it('round-trips through the core DB', () => {
    expect(loadPrimaryAccountId()).toBeNull();
    savePrimaryAccountId('acct-a');
    expect(loadPrimaryAccountId()).toBe('acct-a');
    expect(canResolveAccountRuntimes()).toBe(true);
  });

  it('migrates the legacy primary-account.json exactly once, then deletes it', () => {
    touch('primary-account.json', JSON.stringify({ id: 'acct-legacy' }));
    expect(loadPrimaryAccountId()).toBe('acct-legacy');
    expect(existsSync(join(h.userData, 'primary-account.json'))).toBe(false);
    expect(dbState.meta.get('primary_account_id')).toBe('acct-legacy');
    // Second read comes from the DB (the file is gone).
    expect(loadPrimaryAccountId()).toBe('acct-legacy');
  });

  it('ignores a legacy file with no usable id and never invents one', () => {
    touch('primary-account.json', JSON.stringify({ id: 42 }));
    expect(loadPrimaryAccountId()).toBeNull();
    expect(dbState.meta.has('primary_account_id')).toBe(false);
    // The unparseable file is left in place for a human to inspect.
    expect(existsSync(join(h.userData, 'primary-account.json'))).toBe(true);

    touch('primary-account.json', 'not json at all');
    expect(loadPrimaryAccountId()).toBeNull();
  });

  it('is null when nothing has been recorded (fresh install)', () => {
    expect(loadPrimaryAccountId()).toBeNull();
    expect(canResolveAccountRuntimes()).toBe(false);
  });

  it('clear() forgets the pointer and removes any legacy file', () => {
    savePrimaryAccountId('acct-a');
    touch('primary-account.json', JSON.stringify({ id: 'acct-a' }));
    clearPrimaryAccountId();
    expect(dbState.meta.has('primary_account_id')).toBe(false);
    expect(existsSync(join(h.userData, 'primary-account.json'))).toBe(false);
    // Idempotent when the file is already gone.
    expect(() => clearPrimaryAccountId()).not.toThrow();
  });
});

describe('legacyDbExists / accountDbExists', () => {
  it('reports the legacy primary DB only when the file is on disk', () => {
    expect(legacyDbExists()).toBe(false);
    touch(PRIMARY_DB_FILE);
    expect(legacyDbExists()).toBe(true);
  });

  it('reports a per-account DB by its hashed filename, and is false for an empty id', () => {
    expect(accountDbExists('acct-a')).toBe(false);
    touch(dbFileForAccount('acct-a'));
    expect(accountDbExists('acct-a')).toBe(true);
    expect(accountDbExists('')).toBe(false);
  });
});

describe('ensureAccountRuntime', () => {
  // Changed deliberately: ensureAccountRuntime opens only CONFIGURED accounts
  // now, so every account these tests open is configured first.
  beforeEach(() => configure('acct-a', 'acct-first', 'acct-second', 'acct-primary', 'acct-fresh'));

  it('returns an already-open runtime without touching the disk', async () => {
    const existing = { storage: { tag: 'open' }, syncEngine: {}, smtpClient: null };
    h.runtimes.set('acct-a', existing);
    await expect(ensureAccountRuntime('acct-a')).resolves.toBe(existing);
    expect(h.storages).toHaveLength(0);
  });

  it('refuses to guess while a legacy sarvinbox.db exists with no recorded owner', async () => {
    touch(PRIMARY_DB_FILE);
    await expect(ensureAccountRuntime('acct-a')).resolves.toBeNull();
    expect(h.storages).toHaveLength(0);
  });

  it('lets the recorded PRIMARY claim the already-open sarvinbox.db slot', async () => {
    touch(PRIMARY_DB_FILE);
    savePrimaryAccountId('acct-a');
    const rt = await ensureAccountRuntime('acct-a');
    expect(h.claimed).toEqual(['acct-a']);
    expect(h.storages).toHaveLength(0); // reused, not re-opened
    expect(rt).toBe(h.runtimes.get('acct-a'));
  });

  it('re-opens sarvinbox.db for the primary when the startup slot cannot be claimed', async () => {
    touch(PRIMARY_DB_FILE);
    savePrimaryAccountId('acct-a');
    h.claimSucceeds = false;
    const rt = await ensureAccountRuntime('acct-a');
    expect(h.storages[0].opts.dbPath).toBe(join(h.userData, PRIMARY_DB_FILE));
    expect(rt).toBe(h.runtimes.get('acct-a'));
  });

  // Regression: an account activated after the first one must still get the
  // blocklist lookup. It is attached at construction rather than pushed later,
  // so a missing call here means that account's mail is scored on strictly
  // less evidence than the rest, with nothing anywhere to report it.
  it('hands every account engine the shared blocklist lookup', async () => {
    await ensureAccountRuntime('acct-first');
    await ensureAccountRuntime('acct-second');

    expect(h.engines).toHaveLength(2);
    expect(h.engines.every((engine) => typeof engine.reputationLookup === 'function')).toBe(true);
    expect(h.engines[0].reputationLookup).toBe(h.engines[1].reputationLookup);
  });

  // Regression: an account whose engine has no Autocrypt sink never picks up
  // the keys its correspondents send, so replies to them can never auto-encrypt.
  it('hands every account engine the Autocrypt sink', async () => {
    await ensureAccountRuntime('acct-first');
    await ensureAccountRuntime('acct-second');

    expect(h.engines).toHaveLength(2);
    expect(h.engines.every((engine) => typeof engine.autocryptSink === 'function')).toBe(true);
  });

  it('gives a NON-primary account its own hashed DB even when the legacy file exists', async () => {
    touch(PRIMARY_DB_FILE);
    savePrimaryAccountId('acct-primary');
    await ensureAccountRuntime('acct-second');
    expect(h.storages[0].opts.dbPath).toBe(join(h.userData, dbFileForAccount('acct-second')));
    expect(h.claimed).toEqual([]);
  });

  it('never (re)creates sarvinbox.db on a fresh install, even for the recorded primary', async () => {
    savePrimaryAccountId('acct-a'); // recorded, but no legacy file on disk
    await ensureAccountRuntime('acct-a');
    expect(h.storages[0].opts.dbPath).toBe(join(h.userData, dbFileForAccount('acct-a')));
  });

  it('proceeds with a per-id DB when there is no primary AND no legacy file', async () => {
    await ensureAccountRuntime('acct-fresh');
    expect(h.storages[0].opts.dbPath).toBe(join(h.userData, dbFileForAccount('acct-fresh')));
  });

  it('reuses a registered runtime whose storage is null by re-opening it', async () => {
    h.runtimes.set('acct-a', { storage: null, syncEngine: null, smtpClient: null });
    await ensureAccountRuntime('acct-a');
    expect(h.storages).toHaveLength(1);
  });
});

/**
 * The registry gate (CASA 3.1.3 / 3.1.4). Opening a runtime CREATES its
 * database file when it is missing, so an id the registry does not list — a
 * removed account's late background request, a stale unified-inbox id — used
 * to bring a blank, migrated mailbox back from the dead, which then joined
 * every all-accounts loop.
 */
describe('ensureAccountRuntime — only configured accounts', () => {
  // Breaks: THE resurrection bug — an unknown id gets a new empty database,
  // a sync engine and a registered runtime.
  it('refuses an id the registry does not list, creating no database, file or runtime', async () => {
    configure('acct-a');
    await expect(ensureAccountRuntime('acct-gone')).resolves.toBeNull();
    expect(h.storages).toHaveLength(0);
    expect(h.engines).toHaveLength(0);
    expect(h.runtimes.has('acct-gone')).toBe(false);
    expect(existsSync(join(h.userData, dbFileForAccount('acct-gone')))).toBe(false);
    expect(logLines.some((line) => line.includes('not a configured account'))).toBe(true);
  });

  // Breaks: an unreadable registry read as "not configured" (a quiet null the
  // caller cannot tell from a removed account) or as "configured" (open it
  // anyway). "Could not find out" must be an error, and open nothing.
  it('throws when the registry cannot be read, opening nothing', async () => {
    h.registryThrows = true;
    await expect(ensureAccountRuntime('acct-a')).rejects.toThrow(/core DB unreadable/);
    expect(h.storages).toHaveLength(0);
    expect(h.runtimes.has('acct-a')).toBe(false);
  });

  // Breaks: an account already open is cut off (or pays a registry read on
  // every call) the moment the registry cannot be read.
  it('serves an already-open runtime without asking the registry', async () => {
    h.registryThrows = true;
    const existing = { storage: { tag: 'open' }, syncEngine: {}, smtpClient: null };
    h.runtimes.set('acct-a', existing);
    await expect(ensureAccountRuntime('acct-a')).resolves.toBe(existing);
    expect(h.registryAsked).toEqual([]);
  });

  // Breaks: adding an account — the add flow points main at the new account
  // BEFORE its first connect, and its registry row is written only once that
  // connect succeeds, so its first open must be allowed while it is unlisted.
  // (accounts:setActive decides that, from main's own sign-in proof, and says
  // so with `registryChecked`; the registry is then not read a second time.)
  it('opens an unlisted id only when the caller has already decided, without reading the registry again', async () => {
    await expect(ensureAccountRuntime('acct-new', { registryChecked: true })).resolves.not.toBeNull();
    expect(h.storages[0].opts.dbPath).toBe(join(h.userData, dbFileForAccount('acct-new')));
    expect(h.runtimes.has('acct-new')).toBe(true);
    expect(h.registryAsked).toEqual([]);
    // Being added never skips the maintenance hold.
    await quiesceAccountRuntime('acct-new', 'compact', { hold: true });
    try {
      await expect(ensureAccountRuntime('acct-new', { registryChecked: true })).resolves.toBeNull();
    } finally {
      releaseAccountMaintenance('acct-new');
    }
  });

  // Breaks: an account being ADDED on a legacy install whose primary was never
  // recorded opens (and so owns) the existing sarvinbox.db — a new account
  // taking over the old mailbox. It refuses to guess instead, as for anyone.
  it('never opens the legacy sarvinbox.db for an account being added', async () => {
    touch(PRIMARY_DB_FILE);
    await expect(ensureAccountRuntime('acct-new', { registryChecked: true })).resolves.toBeNull();
    expect(h.storages).toHaveLength(0);
    expect(h.claimed).toEqual([]);
    expect(loadPrimaryAccountId()).toBeNull();
  });

  // Breaks (multi-account): one account's registry row admits another id.
  it('checks the exact id, not a prefix or a sibling account', async () => {
    configure('acct-a', 'acct-b');
    await expect(ensureAccountRuntime('acct-a')).resolves.not.toBeNull();
    await expect(ensureAccountRuntime('acct-a-old')).resolves.toBeNull();
    await expect(ensureAccountRuntime('')).resolves.toBeNull();
    expect(h.storages).toHaveLength(1);
  });
});

/**
 * Startup auto-activation of the registry's persisted active account (moved out
 * of main.ts so it can be tested). It used to move the active pointer FIRST and
 * open second, with no registry check at all.
 */
describe('an account that is still being opened', () => {
  /** From here on opening a mailbox waits; the answer lets it go on. */
  const openingTakesTime = (): (() => void) => {
    let goOn = (): void => {};
    h.openWaits = new Promise((resolve) => { goOn = resolve; });
    return goOn;
  };
  const settled = async (promise: Promise<unknown>): Promise<boolean> => {
    let done = false;
    const mark = (): void => { done = true; };
    promise.then(mark, mark);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    return done;
  };
  beforeEach(() => configure('acct-a', 'acct-b', 'old'));

  // The named regression: after an update the window asked twice for an account whose
  // mailbox waited for the notice. Two databases and two engines stayed open on one
  // file until the app quit, and nobody could close the first.
  it('is opened once, whoever asks for it meanwhile', async () => {
    const goOn = openingTakesTime();
    const first = ensureAccountRuntime('acct-a');
    const second = ensureAccountRuntime('acct-a');
    const other = ensureAccountRuntime('acct-b');
    goOn();
    const third = ensureAccountRuntime('acct-a');
    const runtime = await first;
    expect(runtime).not.toBeNull();
    expect(await second).toBe(runtime);
    expect(await third).toBe(runtime);
    expect(await ensureAccountRuntime('acct-a')).toBe(runtime);
    expect(await other).not.toBe(runtime);
    expect(h.storages).toHaveLength(2);
    expect(h.engines).toHaveLength(2);
  });

  // Breaks: one failed opening is the answer for the rest of the run.
  it('tells everyone who waited when it fails, and is tried again after that', async () => {
    h.openFails = Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' });
    const answers = await Promise.allSettled([ensureAccountRuntime('acct-a'), ensureAccountRuntime('acct-a')]);
    expect(answers).toEqual([{ status: 'rejected', reason: h.openFails }, { status: 'rejected', reason: h.openFails }]);
    expect(h.storages).toHaveLength(1);
    h.openFails = null;
    await expect(ensureAccountRuntime('acct-a')).resolves.not.toBeNull();
  });

  // Breaks: an id that is not configured gets the mailbox of an account being added.
  it('is still refused to a caller that may not have it', async () => {
    const goOn = openingTakesTime();
    const adding = ensureAccountRuntime('acct-new', { registryChecked: true });
    await expect(ensureAccountRuntime('acct-new')).resolves.toBeNull();
    goOn();
    await expect(adding).resolves.not.toBeNull();
  });

  // Breaks: the account is removed, or its file rewritten, while a second connection to
  // it comes up: a removed mailbox is back, or the file is damaged by the compaction.
  it('is waited for and closed again when its file is needed by one operation alone', async () => {
    const file = touch(dbFileForAccount('acct-a'));
    const goOn = openingTakesTime();
    const asked = ensureAccountRuntime('acct-a');
    const removal = deleteAccountData('acct-a');
    expect(await settled(removal)).toBe(false);
    expect(existsSync(file)).toBe(true); // not taken away under an open connection
    goOn();
    await expect(asked).resolves.toBeNull();
    await removal;
    expect(h.storages).toMatchObject([{ initialized: true, closed: true }]);
    expect(h.runtimes.has('acct-a')).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('is closed as well when it is only to be closed, and a failed opening is no obstacle', async () => {
    let goOn = openingTakesTime();
    const asked = ensureAccountRuntime('acct-a');
    const closing = quiesceAccountRuntime('acct-a', 'switch');
    goOn();
    await expect(asked).resolves.not.toBeNull();
    await closing;
    expect(h.storages[0].closed).toBe(true);
    expect(h.runtimes.has('acct-a')).toBe(false);

    goOn = openingTakesTime();
    h.openFails = new Error('disk');
    const failing = ensureAccountRuntime('acct-a');
    const next = quiesceAccountRuntime('acct-a', 'switch');
    goOn();
    await expect(failing).rejects.toBe(h.openFails);
    await expect(next).resolves.toBeUndefined();
  });

  // Breaks: the file is renamed while a connection is being made to it (unsafe on Windows).
  it('keeps its id until the next start', async () => {
    touch(dbFileForAccount('old'), 'db');
    const goOn = openingTakesTime();
    const asked = ensureAccountRuntime('old');
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/open/);
    goOn();
    await expect(asked).resolves.not.toBeNull();
    expect(existsSync(join(h.userData, dbFileForAccount('old')))).toBe(true);
    expect(existsSync(join(h.userData, dbFileForAccount('new')))).toBe(false);
  });
});

describe('activatePersistedAccount', () => {
  // Breaks: a normal launch no longer opens the last-used account before the
  // window asks for it (first paint waits on the renderer's own activation).
  it('opens a configured account whose DB is on disk, then points at it', async () => {
    configure('acct-a');
    touch(dbFileForAccount('acct-a'));
    await expect(activatePersistedAccount('acct-a')).resolves.toBe(true);
    expect(h.current).toBe('acct-a');
    expect(h.runtimes.has('acct-a')).toBe(true);
  });

  // Breaks: an add that crashed before its registry row was written leaves
  // its id as the persisted pointer; the next launch made that ghost the
  // active account — and, on a legacy install, the owner of sarvinbox.db.
  it('refuses an unconfigured id before the legacy adopt, leaving the pointer alone', async () => {
    configure('acct-a');
    touch(PRIMARY_DB_FILE);
    touch(dbFileForAccount('acct-ghost'));
    await expect(activatePersistedAccount('acct-ghost')).resolves.toBe(false);
    expect(loadPrimaryAccountId()).toBeNull();
    expect(h.current).toBeNull();
    expect(h.storages).toHaveLength(0);
  });

  // Breaks: a legacy id the window is about to canonicalize is opened at
  // startup, and its id change is refused (its database file is open) at
  // every start.
  it('defers a legacy id that awaits its id change, opening nothing', async () => {
    h.registry = [{ id: 'acct-a', imapConfig: { host: 'imap.x.com' }, canonicalId: 'acct-a--imap-x-com' }];
    touch(dbFileForAccount('acct-a'));
    await expect(activatePersistedAccount('acct-a')).resolves.toBe(false);
    expect(h.current).toBeNull();
    expect(h.storages).toHaveLength(0);
  });

  // Breaks: the defer above catches an account already under its own id.
  it('opens an account whose id is the one main derives', async () => {
    h.registry = [{ id: 'acct-a--imap-x-com', imapConfig: { host: 'imap.x.com' }, canonicalId: 'acct-a--imap-x-com' }];
    touch(dbFileForAccount('acct-a--imap-x-com'));
    await expect(activatePersistedAccount('acct-a--imap-x-com')).resolves.toBe(true);
  });

  // Breaks: a launch spins up a blank mailbox for an id whose data is not on disk.
  it('defers when the account has no DB on disk yet', async () => {
    configure('acct-a');
    await expect(activatePersistedAccount('acct-a')).resolves.toBe(false);
    expect(h.current).toBeNull();
    expect(h.storages).toHaveLength(0);
  });

  // Breaks: a held account (a compaction that outlived the last session's
  // window) left main pointing at an empty slot: every first IPC failed with
  // "Storage not initialized".
  it('does not move the pointer when the runtime cannot be opened', async () => {
    configure('acct-a');
    touch(dbFileForAccount('acct-a'));
    await quiesceAccountRuntime('acct-a', 'compact', { hold: true });
    try {
      await expect(activatePersistedAccount('acct-a')).resolves.toBe(false);
    } finally {
      releaseAccountMaintenance('acct-a');
    }
    expect(h.current).toBeNull();
  });

  // Breaks: the legacy install's first account no longer claims sarvinbox.db.
  it('lets the first configured account adopt the legacy DB, as accounts:setActive does', async () => {
    configure('acct-a');
    touch(PRIMARY_DB_FILE);
    await expect(activatePersistedAccount('acct-a')).resolves.toBe(true);
    expect(loadPrimaryAccountId()).toBe('acct-a');
    expect(h.claimed).toEqual(['acct-a']);
    expect(h.current).toBe('acct-a');
  });

  // Breaks: an already-open account is re-opened (a second handle) at launch.
  it('reuses an already-open runtime', async () => {
    configure('acct-a');
    touch(dbFileForAccount('acct-a'));
    h.runtimes.set('acct-a', { storage: { tag: 'open' }, syncEngine: {}, smtpClient: null });
    await expect(activatePersistedAccount('acct-a')).resolves.toBe(true);
    expect(h.storages).toHaveLength(0);
  });

  // Breaks: an unreadable registry read as "not configured" (a quiet skip that
  // hides the failure) — it surfaces to main.ts's catch, which logs it.
  it('throws when the registry cannot be read', async () => {
    h.registryThrows = true;
    await expect(activatePersistedAccount('acct-a')).rejects.toThrow(/core DB unreadable/);
    expect(h.current).toBeNull();
  });
});

/**
 * The exclusive-maintenance hold.
 *
 * The regression, OBSERVED on a 9.8 GB account: a VACUUM closed the runtime and
 * started rebuilding the file, and 2.7 seconds into a 31-second rebuild a
 * background tick called `ensureAccountRuntime` and opened a SECOND handle on
 * it. That gave `database is locked` on the sync catch-up and the stuck-row
 * heal, and left a 1.7 GB WAL beside the rebuilt file because the rebuilding
 * connection was no longer the only one holding it. Closing a runtime does not
 * keep it closed; only the hold does.
 */
describe('exclusive maintenance holds', () => {
  // Changed deliberately: only configured accounts are opened (see above).
  beforeEach(() => configure('acct-a', 'acct-b'));

  // The hold lives in module state, so a test that leaves one set would wedge
  // every test after it. Clear both ids whatever the test did.
  afterEach(() => {
    releaseAccountMaintenance('acct-a');
    releaseAccountMaintenance('acct-b');
  });

  // Breaks: the whole guard. Anything that reopens accounts races the rebuild.
  it('refuses to reopen a held account', async () => {
    await quiesceAccountRuntime('acct-a', 'compact', { hold: true });

    await expect(ensureAccountRuntime('acct-a')).resolves.toBeNull();
    expect(h.storages).toHaveLength(0);
    expect(isAccountUnderMaintenance('acct-a')).toBe(true);
  });

  // Breaks: one account's maintenance freezes every OTHER account too — on a
  // multi-account setup the rest of the app stops working for ten minutes.
  it('holds only the account being worked on', async () => {
    await quiesceAccountRuntime('acct-a', 'compact', { hold: true });

    await expect(ensureAccountRuntime('acct-b')).resolves.not.toBeNull();
    expect(isAccountUnderMaintenance('acct-b')).toBe(false);
  });

  // Breaks: the hold outlives the work and the account can never be opened
  // again for the life of the process — a mailbox that vanished until restart.
  it('reopens normally once the hold is released', async () => {
    await quiesceAccountRuntime('acct-a', 'compact', { hold: true });
    releaseAccountMaintenance('acct-a');

    await expect(ensureAccountRuntime('acct-a')).resolves.not.toBeNull();
    expect(h.storages).toHaveLength(1);
  });

  // Breaks: an ordinary quiesce (account switch, shutdown) would wedge the
  // account shut. Only callers that ask for the hold get it.
  it('does NOT hold when the caller did not ask for one', async () => {
    await quiesceAccountRuntime('acct-a', 'switch');

    expect(isAccountUnderMaintenance('acct-a')).toBe(false);
    await expect(ensureAccountRuntime('acct-a')).resolves.not.toBeNull();
  });

  // Breaks: a reopen that lands between the close and the unlink recreates the
  // database file for an account the user just deleted — a blank mailbox that
  // comes back from the dead.
  it('holds the account across a delete and releases it afterwards', async () => {
    const rt = { storage: { tag: 'open' }, syncEngine: {}, smtpClient: null };
    h.runtimes.set('acct-a', rt);

    await deleteAccountData('acct-a');

    expect(h.unregistered).toContain('acct-a');
    // Released: re-adding the same address resolves to the same id, and it must
    // not be permanently unopenable.
    expect(isAccountUnderMaintenance('acct-a')).toBe(false);
  });

  // Breaks: a vault failure mid-delete strands the id marked forever.
  it('releases the delete hold even when the secrets wipe throws', async () => {
    h.secretsDeleteThrows = true;

    await deleteAccountData('acct-a');

    expect(isAccountUnderMaintenance('acct-a')).toBe(false);
  });
});

describe('renameAccountDbFiles', () => {
  it('moves the main DB and its WAL sidecars to the new id hash', () => {
    const oldFile = dbFileForAccount('old');
    touch(oldFile, 'db');
    touch(`${oldFile}-wal`, 'wal');
    touch(`${oldFile}-shm`, 'shm');

    expect(renameAccountDbFiles('old', 'new')).toBe(true);
    const newFile = dbFileForAccount('new');
    expect(readFileSync(join(h.userData, newFile), 'utf8')).toBe('db');
    expect(existsSync(join(h.userData, `${newFile}-wal`))).toBe(true);
    expect(existsSync(join(h.userData, `${newFile}-shm`))).toBe(true);
    expect(existsSync(join(h.userData, oldFile))).toBe(false);
  });

  it('no-ops when the ids match, the source is absent, or the target already exists', () => {
    expect(renameAccountDbFiles('same', 'same')).toBe(false);
    expect(renameAccountDbFiles('missing', 'new')).toBe(false);

    touch(dbFileForAccount('old'), 'old-db');
    touch(dbFileForAccount('new'), 'new-db');
    expect(renameAccountDbFiles('old', 'new')).toBe(false);
    expect(readFileSync(join(h.userData, dbFileForAccount('new')), 'utf8')).toBe('new-db');
  });

  it('leaves an existing sidecar at the destination untouched', () => {
    const oldFile = dbFileForAccount('old');
    const newFile = dbFileForAccount('new');
    touch(oldFile, 'db');
    touch(`${oldFile}-wal`, 'old-wal');
    touch(`${newFile}-wal`, 'kept-wal');
    expect(renameAccountDbFiles('old', 'new')).toBe(true);
    expect(readFileSync(join(h.userData, `${newFile}-wal`), 'utf8')).toBe('kept-wal');
  });

  // POSIX-only: a read-only directory makes renameSync fail. Windows uses ACLs,
  // where chmod is a no-op, so the failure can't be provoked the same way.
  it.skipIf(process.platform === 'win32')(
    'THROWS on a failed main-DB move so the caller aborts the id change (old DB intact)',
    () => {
      const oldFile = dbFileForAccount('old');
      touch(oldFile, 'db');
      chmodSync(h.userData, 0o500); // read + execute, no write
      try {
        expect(() => renameAccountDbFiles('old', 'new')).toThrow();
        expect(existsSync(join(h.userData, oldFile))).toBe(true);
      } finally {
        chmodSync(h.userData, 0o700);
      }
    },
  );
});

describe('rekeyAccount', () => {
  const file = (id: string) => join(h.userData, dbFileForAccount(id));

  it('moves the DB, the vault, the primary pointer and the in-memory runtime', async () => {
    touch(dbFileForAccount('old'), 'db');
    savePrimaryAccountId('old');
    await rekeyAccount('old', 'new');
    expect(readFileSync(file('new'), 'utf8')).toBe('db');
    expect(existsSync(file('old'))).toBe(false);
    expect(h.secretsCopied).toEqual([['old', 'new']]);
    expect(h.secretsDeleted).toEqual(['old']);
    expect(loadPrimaryAccountId()).toBe('new');
    expect(h.rekeyedRuntimes).toEqual([['old', 'new']]);
  });

  // Changed deliberately (1.5.3 review): the rename used to be SKIPPED for an
  // open account while everything else moved — its mail stayed under the old
  // id's file name, which the new id never opens, so the next start showed an
  // empty mailbox. Breaks: an open database file is renamed (unsafe on
  // Windows), or the change goes ahead without its mail.
  it('refuses, moving nothing, while the account\'s own database file is open', async () => {
    touch(dbFileForAccount('old'), 'db');
    h.runtimes.set('old', { storage: {}, syncEngine: {}, smtpClient: null });
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/open/);
    expect(readFileSync(file('old'), 'utf8')).toBe('db');
    expect(existsSync(file('new'))).toBe(false);
    expect(h.rekeySteps).toEqual(['check:old->new']);
    expect(h.rekeyedRuntimes).toEqual([]);
  });

  // Breaks: the primary on the legacy sarvinbox.db cannot change its id while
  // open (main opens it at startup) — its "move" is the pointer, not a rename.
  it('moves an open primary on sarvinbox.db by its pointer, renaming nothing', async () => {
    touch(PRIMARY_DB_FILE, 'primary');
    savePrimaryAccountId('old');
    h.runtimes.set('old', { storage: {}, syncEngine: {}, smtpClient: null });
    await rekeyAccount('old', 'new');
    expect(loadPrimaryAccountId()).toBe('new');
    expect(readFileSync(join(h.userData, PRIMARY_DB_FILE), 'utf8')).toBe('primary');
    expect(existsSync(file('new'))).toBe(false);
    expect(h.rekeyedRuntimes).toEqual([['old', 'new']]);
  });

  it('leaves a primary pointer for a DIFFERENT account alone', async () => {
    savePrimaryAccountId('someone-else');
    await rekeyAccount('old', 'new');
    expect(loadPrimaryAccountId()).toBe('someone-else');
  });

  it('no-ops on empty or identical ids', async () => {
    await rekeyAccount('', 'new');
    await rekeyAccount('old', '');
    await rekeyAccount('same', 'same');
    expect(h.secretsCopied).toEqual([]);
    expect(h.rekeyedRuntimes).toEqual([]);
    expect(h.rekeySteps).toEqual([]);
  });

  // CASA 3.1.4. Breaks: a refused id change (newId another configured account,
  // or not this account's canonical id) still moves the DB file, the saved
  // password, the primary pointer or the open runtime.
  it('THROWS on a refused id change before touching any store', async () => {
    touch(dbFileForAccount('old'), 'db');
    savePrimaryAccountId('old');
    h.runtimes.set('old', { storage: {}, syncEngine: {}, smtpClient: null });
    h.rekeyRefusal = 'That id already belongs to another account.';

    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/already belongs/);

    expect(readFileSync(file('old'), 'utf8')).toBe('db');
    expect(existsSync(file('new'))).toBe(false);
    expect(h.secretsCopied).toEqual([]);
    expect(loadPrimaryAccountId()).toBe('old');
    expect(h.rekeyedRuntimes).toEqual([]);
    expect(h.rekeySteps).toEqual(['check:old->new']);
  });

  // Changed deliberately (1.5.3 review, finding 1): this pinned the new id
  // registered LAST. Then a failed registry write came after the mail had
  // moved: main answered false, the window kept the old id and opened a new
  // empty database for it. Breaks: anything is taken from the old id before
  // the new one is registered and the secrets copied.
  it('registers the new id first, copies the secrets, and forgets the old ones only after the mail moved', async () => {
    touch(dbFileForAccount('old'), 'db');
    await rekeyAccount('old', 'new');
    expect(h.rekeySteps).toEqual(['check:old->new', 'register:old->new', 'secrets-copy:old->new', 'secrets-delete:old', 'runtime:old->new']);
  });

  /** Nothing of the old id moved: its mail, its pointer and (in the vault stand-in) its secrets are where they were. */
  const expectOldIdWhole = () => {
    expect(readFileSync(file('old'), 'utf8')).toBe('db');
    expect(existsSync(file('new'))).toBe(false);
    expect(loadPrimaryAccountId()).toBe('old');
    expect(h.secretsDeleted).not.toContain('old');
    expect(h.rekeyedRuntimes).toEqual([]);
  };

  // Breaks (transient failure): a failed registry write leaves the mail moved
  // and the window on the old id (an empty database is opened for it).
  it('moves nothing when the new id\'s registry row cannot be written', async () => {
    touch(dbFileForAccount('old'), 'db');
    savePrimaryAccountId('old');
    h.registerThrows = true;
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/locked/);
    expectOldIdWhole();
    expect(h.secretsCopied).toEqual([]);
  });

  // Breaks (transient failure): a locked vault after the mail moved — the old
  // id, which the window keeps, has no mail; the new one has no password.
  it('moves nothing, and takes its registry row back, when the secrets cannot be copied', async () => {
    touch(dbFileForAccount('old'), 'db');
    savePrimaryAccountId('old');
    h.secretsCopyThrows = true;
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/vault locked/);
    expectOldIdWhole();
    expect(h.rekeySteps).toEqual(['check:old->new', 'register:old->new', 'unregister:new']);
  });

  // Breaks: a row the new id ALREADY had (seeded for the same mailbox) is
  // deleted by the undo of a change that did not add it.
  it('keeps a row the new id already had when it undoes a failed change', async () => {
    touch(dbFileForAccount('old'), 'db');
    h.rekeyTarget = { id: 'new', email: 'me@x.com' };
    h.secretsCopyThrows = true;
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/vault locked/);
    expect(h.rekeySteps).toEqual(['check:old->new', 'register:old->new']);
  });

  // Breaks (transient failure): the database file cannot be renamed (in use,
  // permissions) and the copied password stays under an id nothing uses.
  it.skipIf(process.platform === 'win32')('undoes the row and the copied secrets when the database cannot be moved', async () => {
    touch(dbFileForAccount('old'), 'db');
    savePrimaryAccountId('old');
    chmodSync(h.userData, 0o500);
    try {
      await expect(rekeyAccount('old', 'new')).rejects.toThrow();
    } finally {
      chmodSync(h.userData, 0o700);
    }
    expectOldIdWhole();
    expect(h.rekeySteps).toEqual(['check:old->new', 'register:old->new', 'secrets-copy:old->new', 'unregister:new', 'secrets-delete:new']);
  });

  // Breaks: the undo forgets secrets the new id held BEFORE the change (it
  // only overwrote them with the old id's).
  it.skipIf(process.platform === 'win32')('keeps secrets the new id already had when it undoes a failed move', async () => {
    touch(dbFileForAccount('old'), 'db');
    h.secretsCopyCreates = false;
    chmodSync(h.userData, 0o500);
    try {
      await expect(rekeyAccount('old', 'new')).rejects.toThrow();
    } finally {
      chmodSync(h.userData, 0o700);
    }
    expect(h.secretsDeleted).toEqual([]);
  });

  // Breaks: the legacy primary's move — a pointer write that fails — is
  // logged and swallowed, the change reported done, and the new id opens an
  // empty per-id database while the mail stays on sarvinbox.db under the old id.
  it('moves nothing when the primary pointer of a sarvinbox.db account cannot be written', async () => {
    touch(PRIMARY_DB_FILE, 'primary');
    savePrimaryAccountId('old');
    dbState.fail.add('meta-write');
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/meta-write/);
    dbState.fail.delete('meta-write');
    expect(loadPrimaryAccountId()).toBe('old');
    expect(h.rekeySteps).toEqual(['check:old->new', 'register:old->new', 'secrets-copy:old->new', 'unregister:new', 'secrets-delete:new']);
  });

  // Breaks: an unreadable primary pointer is taken for "no primary", and the
  // change moves nothing while reporting success.
  it('moves nothing when the primary pointer cannot be read', async () => {
    touch(PRIMARY_DB_FILE, 'primary');
    savePrimaryAccountId('old');
    dbState.fail.add('meta-read');
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/meta-read/);
    dbState.fail.delete('meta-read');
    expect(h.rekeySteps).toEqual(['check:old->new']);
  });

  // Breaks: two databases for one mailbox are merged by overwriting one.
  it('refuses, before anything, when both ids already have a mail database', async () => {
    touch(dbFileForAccount('old'), 'old-db');
    touch(dbFileForAccount('new'), 'new-db');
    await expect(rekeyAccount('old', 'new')).rejects.toThrow(/Both ids/);
    expect(readFileSync(file('old'), 'utf8')).toBe('old-db');
    expect(readFileSync(file('new'), 'utf8')).toBe('new-db');
    expect(h.rekeySteps).toEqual(['check:old->new']);
  });

  // Breaks (idempotent re-run): the window closed before it saved the new id,
  // asks again, and is refused — it then opens an empty database for the old id.
  it('completes a change whose mail already moved, renaming nothing', async () => {
    touch(dbFileForAccount('new'), 'db');
    h.rekeyTarget = { id: 'new', email: 'me@x.com' };
    await expect(rekeyAccount('old', 'new')).resolves.toBeUndefined();
    expect(readFileSync(file('new'), 'utf8')).toBe('db');
    expect(existsSync(file('old'))).toBe(false);
    expect(h.rekeyedRuntimes).toEqual([['old', 'new']]);
  });

  // The named regression: the note of a damaged mailbox that was set aside stayed with
  // the old id, and the file with its mail outlived the account.
  it('takes the note of set-aside mailboxes along, and the removal then finds them', async () => {
    const before = `${dbFileForAccount('old')}.damaged-2026-12-23-09-30-00`;
    const legacy = 'sarvinbox.db.damaged-2026-12-22-09-30-00';
    for (const name of [before, legacy]) touch(name);
    dbState.meta.set('mailbox_set_aside:old', JSON.stringify([before]));
    dbState.meta.set('mailbox_set_aside:new', JSON.stringify([legacy, before]));
    await rekeyAccount('old', 'new');
    expect(dbState.meta.has('mailbox_set_aside:old')).toBe(false);
    expect(JSON.parse(dbState.meta.get('mailbox_set_aside:new')!)).toEqual([legacy, before]);
    expect(existsSync(join(h.userData, before))).toBe(true);
    await deleteAccountData('new');
    expect([before, legacy].filter((name) => existsSync(join(h.userData, name)))).toEqual([]);
  });

  // Breaks: a note that is not there, or cannot be moved, stops an id change half way.
  it('writes no note when there is none, and finishes when it cannot be written', async () => {
    touch(dbFileForAccount('old'), 'db');
    await rekeyAccount('old', 'new');
    expect(dbState.meta.has('mailbox_set_aside:new')).toBe(false);
    dbState.meta.set('mailbox_set_aside:new', JSON.stringify(['sarvinbox.db.damaged-2026-12-22-09-30-00']));
    dbState.fail.add('meta-write');
    await expect(rekeyAccount('new', 'newer')).resolves.toBeUndefined();
    dbState.fail.clear();
    expect(dbState.meta.has('mailbox_set_aside:new')).toBe(true);
    expect(h.rekeyedRuntimes.at(-1)).toEqual(['new', 'newer']);
  });

  // Breaks: once the mail moved, a failure to forget the old secrets fails the
  // change — the window keeps the old id and opens an empty database for it.
  it('finishes once the mail moved, even when the old secrets cannot be forgotten', async () => {
    touch(dbFileForAccount('old'), 'db');
    h.secretsDeleteThrows = true;
    await expect(rekeyAccount('old', 'new')).resolves.toBeUndefined();
    expect(readFileSync(file('new'), 'utf8')).toBe('db');
    expect(h.rekeyedRuntimes).toEqual([['old', 'new']]);
  });
});

// Breaks: a mailbox is upgraded with nothing on screen and no mark for a second launch.
// (What the two calls do: upgrade-window.test.ts.)
it('every mailbox says when it is being upgraded', async () => {
  configure('acct-a');
  await ensureAccountRuntime('acct-a');
  expect(h.storages[0].opts).toMatchObject({ beforeUpgrade: expect.any(Function), afterUpgrade: expect.any(Function) });
  expect(mailboxHooks('sarvinbox.db', () => null)).toMatchObject({ beforeUpgrade: expect.any(Function), afterUpgrade: expect.any(Function) });
});

describe('a mailbox that cannot be read', () => {
  const watcher = (unreadable: boolean) => ({
    opened: vi.fn(),
    failed: vi.fn((_file: string, _account: string | null, _error: unknown) => unreadable),
  });

  // Breaks: a damaged mailbox is only a line in the log, and each background tick
  // opens the same broken file once more.
  it('is reported with its account, and not tried again until the account is removed', async () => {
    configure('acct-a', 'acct-b');
    const watching = watcher(true);
    watchMailboxes(watching);
    h.openFails = Object.assign(new Error('malformed'), { code: 'SQLITE_CORRUPT' });
    await expect(ensureAccountRuntime('acct-a')).rejects.toBe(h.openFails);
    expect(watching.failed).toHaveBeenCalledExactlyOnceWith(dbFileForAccount('acct-a'), 'acct-a', h.openFails);
    h.openFails = null;
    await expect(ensureAccountRuntime('acct-a')).resolves.toBeNull();
    expect(h.storages).toHaveLength(1);
    // The other account is not held back by it.
    await expect(ensureAccountRuntime('acct-b')).resolves.not.toBeNull();
    expect(watching.opened).toHaveBeenCalledExactlyOnceWith(dbFileForAccount('acct-b'), 'acct-b', [dbFileForAccount('acct-b'), 'sarvinbox-contacts.db']);
    // Removed and added again, it has a new mailbox.
    await deleteAccountData('acct-a');
    await expect(ensureAccountRuntime('acct-a')).resolves.not.toBeNull();
  });

  // Breaks: one busy moment keeps an account closed until the app is started again.
  it('is tried again when the failure was not about the file', async () => {
    configure('acct-a');
    watchMailboxes(watcher(false));
    h.openFails = Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' });
    await expect(ensureAccountRuntime('acct-a')).rejects.toBe(h.openFails);
    h.openFails = null;
    await expect(ensureAccountRuntime('acct-a')).resolves.not.toBeNull();
  });

  // Breaks: a mailbox file that was deleted or emptied is made anew without a word, and
  // the labels, filters, snoozes and scheduled mail that were only in it are gone.
  it('is told apart from one that is not there, before SQLite makes it', async () => {
    configure('acct-a', 'acct-b', 'acct-c');
    const watching = watcher(false);
    watchMailboxes(watching);
    writeFileSync(join(h.userData, 'sarvinbox-contacts.db'), 'bytes');
    writeFileSync(join(h.userData, dbFileForAccount('acct-a')), 'bytes');
    writeFileSync(join(h.userData, dbFileForAccount('acct-b')), '');
    for (const id of ['acct-a', 'acct-b', 'acct-c']) await ensureAccountRuntime(id);
    expect(watching.opened.mock.calls).toEqual([
      [dbFileForAccount('acct-a'), 'acct-a', []],
      [dbFileForAccount('acct-b'), 'acct-b', [dbFileForAccount('acct-b')]],
      [dbFileForAccount('acct-c'), 'acct-c', [dbFileForAccount('acct-c')]],
    ]);
  });

  // Breaks: a mailbox file that could not be looked at counts as missing, and the user
  // is told that the mail and labels of a whole mailbox are gone.
  it('is not called missing when nothing could be found out about its file', async () => {
    const watching = watcher(false);
    watchMailboxes(watching);
    writeFileSync(join(h.userData, 'sarvinbox-contacts.db'), 'bytes');
    const unaskable = 'no\0such.db'; // every platform refuses to look at a name with a NUL
    await openMailbox({ initialize: async () => {} } as never, unaskable, 'acct-a');
    expect(watching.opened).toHaveBeenCalledExactlyOnceWith(unaskable, 'acct-a', []);
  });

  it('is reported when the damage shows only later, while it is open', async () => {
    configure('acct-a');
    const watching = watcher(true);
    watchMailboxes(watching);
    await ensureAccountRuntime('acct-a');
    const damage = Object.assign(new Error('malformed'), { code: 'SQLITE_CORRUPT' });
    (h.storages[0].opts.onDamage as (error: unknown) => void)(damage);
    expect(watching.failed).toHaveBeenCalledExactlyOnceWith(dbFileForAccount('acct-a'), 'acct-a', damage);
    // It is open and partly readable: the account goes on until the user decides.
    expect(h.runtimes.has('acct-a')).toBe(true);
  });
});

describe('deleteAccountData', () => {
  // Breaks: the damaged copy of a removed account's mail stays on the disk for good.
  it('deletes the damaged mailboxes that were set aside for it, and only those', async () => {
    const mine = `${dbFileForAccount('acct-a')}.damaged-2026-12-24-09-30-00`;
    const legacy = 'sarvinbox.db.damaged-2026-12-23-09-30-00';
    const other = `${dbFileForAccount('acct-b')}.damaged-2026-12-24-09-30-00`;
    for (const file of [mine, `${mine}-wal`, legacy, other, 'letters.txt']) touch(file);
    dbState.meta.set('mailbox_set_aside:acct-a', JSON.stringify([mine, legacy, 'letters.txt', `../${other}`]));
    dbState.meta.set('mailbox_set_aside:acct-b', JSON.stringify([other]));
    await deleteAccountData('acct-a');
    expect([mine, `${mine}-wal`, legacy, other, 'letters.txt'].filter((file) => existsSync(join(h.userData, file)))).toEqual([other, 'letters.txt']);
    expect(dbState.meta.has('mailbox_set_aside:acct-a')).toBe(false);
  });

  // Breaks: an account that was removed and is added again is told that its mailbox "was missing".
  it('forgets that its mailbox was ever opened, and goes on when it cannot', async () => {
    savePrimaryAccountId('acct-a');
    const notes = ['sarvinbox.db', dbFileForAccount('acct-a'), dbFileForAccount('acct-b')].map((file) => `mailbox_opened:${file}`);
    for (const note of notes) dbState.meta.set(note, 'salt');
    await deleteAccountData('acct-a');
    expect(notes.filter((note) => dbState.meta.has(note))).toEqual([notes[2]]);
    dbState.fail.add('meta-write');
    await expect(deleteAccountData('acct-b')).resolves.toBeUndefined();
    dbState.fail.clear();
    expect(h.secretsDeleted).toContain('acct-b');
  });

  it('goes on when it cannot be read which were set aside', async () => {
    const legacy = 'sarvinbox.db.damaged-2026-12-23-09-30-00';
    touch(legacy);
    dbState.meta.set('mailbox_set_aside:acct-a', JSON.stringify([legacy]));
    dbState.fail.add('meta-read');
    await expect(deleteAccountData('acct-a')).resolves.toBeUndefined();
    dbState.fail.clear();
    expect(existsSync(join(h.userData, legacy))).toBe(true); // nothing says whose it is
    expect(h.secretsDeleted).toEqual(['acct-a']);
  });

  // The named regression: the note is in the core DB, and is gone when that one was
  // restored from an older backup or started anew. The files still carry the name.
  it('finds its set-aside mailboxes by their names when no note is left', async () => {
    const own = dbFileForAccount('acct-a');
    const mine = [`${own}.damaged-2026-12-24-09-30-00`, `${own}.damaged-2026-12-24-09-30-00-2`, `${own}.damaged-2026-12-24-09-30-00-2-wal`];
    const others = ['sarvinbox.db.damaged-2026-12-23-09-30-00', `${dbFileForAccount('acct-b')}.damaged-2026-12-24-09-30-00`, `${own}.damaged-by-hand`, 'letters.txt'];
    for (const file of [...mine, ...others]) touch(file);
    await deleteAccountData('acct-a');
    expect([...mine, ...others].filter((file) => existsSync(join(h.userData, file)))).toEqual(others);
  });

  // Breaks: the mail downloaded again after a damaged sarvinbox.db outlives its account,
  // when a restored core DB still says that the account is the one on sarvinbox.db.
  it('deletes both files of a primary account that has one of its own as well', async () => {
    savePrimaryAccountId('acct-a');
    const files = [dbFileForAccount('acct-a'), 'sarvinbox.db.damaged-2026-12-23-09-30-00', dbFileForAccount('acct-b')];
    for (const file of files) touch(file);
    await deleteAccountData('acct-a');
    expect(files.filter((file) => existsSync(join(h.userData, file)))).toEqual([dbFileForAccount('acct-b')]);
    expect(loadPrimaryAccountId()).toBeNull();
  });

  // Breaks: what was being written from a removed account stays on this
  // computer and is offered again; or a journal that cannot be written stops
  // the removal half-way. (Whose messages go: compose-journal.test.ts.)
  it('removes the unsent messages of that account, and goes on when it cannot', async () => {
    const file = touch(dbFileForAccount('acct-a'));
    vi.mocked(forgetUnsentMessagesOf).mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(deleteAccountData('acct-a')).resolves.toBeUndefined();
    expect(forgetUnsentMessagesOf).toHaveBeenCalledExactlyOnceWith('acct-a');
    expect(existsSync(file)).toBe(false);
  });

  const runtimeWith = (over: Record<string, unknown> = {}) => {
    const calls: { shuttingDown: number; disconnected: number; closeCalled?: boolean } = {
      shuttingDown: 0,
      disconnected: 0,
    };
    const rt = {
      storage: { close: async () => { calls.closeCalled = true; } } as unknown as Record<string, unknown>,
      syncEngine: {
        getClient: () => ({ setShuttingDown: () => { calls.shuttingDown += 1; } }),
        disconnect: async () => { calls.disconnected += 1; },
      },
      smtpClient: null,
      ...over,
    };
    return { rt, calls };
  };

  it('disconnects IMAP, closes the DB, unregisters, deletes files + secrets', async () => {
    const { rt, calls } = runtimeWith();
    h.runtimes.set('acct-a', rt);
    const file = dbFileForAccount('acct-a');
    touch(file);
    touch(`${file}-wal`);
    touch(`${file}-shm`);

    await deleteAccountData('acct-a');

    expect(calls.shuttingDown).toBe(1);
    expect(calls.disconnected).toBe(1);
    expect(calls.closeCalled).toBe(true);
    expect(h.unregistered).toEqual(['acct-a']);
    expect(existsSync(join(h.userData, file))).toBe(false);
    expect(existsSync(join(h.userData, `${file}-wal`))).toBe(false);
    expect(existsSync(join(h.userData, `${file}-shm`))).toBe(false);
    expect(h.secretsDeleted).toEqual(['acct-a']);
  });

  it('deletes sarvinbox.db and clears the pointer when the PRIMARY is removed', async () => {
    savePrimaryAccountId('acct-primary');
    touch(PRIMARY_DB_FILE);
    await deleteAccountData('acct-primary');
    expect(existsSync(join(h.userData, PRIMARY_DB_FILE))).toBe(false);
    expect(loadPrimaryAccountId()).toBeNull();
  });

  // Breaks: an account that is removed and added again is taken as counted and
  // learned from, so people have its mail twice in their numbers; or a core DB
  // that cannot be written stops the removal half way.
  it('forgets what ran for the account, and only for it', async () => {
    const marks = ['contact-recount:v1:', 'contact-service-names:v1:', 'contact-damaged-names:v1:', 'agent-learning:v1:'];
    for (const mark of marks) for (const id of ['acct-a', 'acct-b']) dbState.meta.set(mark + id, '2026-12-01T00:00:00.000Z');
    dbState.fail.add('meta-write');
    await deleteAccountData('acct-a');
    expect(h.secretsDeleted).toEqual(['acct-a']);
    dbState.fail.clear();
    await deleteAccountData('acct-a');
    expect([...dbState.meta.keys()].filter((key) => key.includes(':v1:'))).toEqual(marks.map((mark) => `${mark}acct-b`));
  });

  it('no-ops on an empty id', async () => {
    await deleteAccountData('');
    expect(h.secretsDeleted).toEqual([]);
  });

  it('works with no open runtime at all', async () => {
    touch(dbFileForAccount('acct-gone'));
    await deleteAccountData('acct-gone');
    expect(existsSync(join(h.userData, dbFileForAccount('acct-gone')))).toBe(false);
    expect(h.secretsDeleted).toEqual(['acct-gone']);
  });

  it('is best-effort: a failing disconnect / close / vault delete still wipes the data', async () => {
    h.runtimes.set('acct-a', {
      storage: { close: async () => { throw new Error('close failed'); } },
      syncEngine: {
        getClient: () => { throw new Error('no client'); },
        disconnect: async () => { throw new Error('disconnect failed'); },
      },
      smtpClient: null,
    });
    h.secretsDeleteThrows = true;
    touch(dbFileForAccount('acct-a'));
    await expect(deleteAccountData('acct-a')).resolves.toBeUndefined();
    expect(existsSync(join(h.userData, dbFileForAccount('acct-a')))).toBe(false);
  });

  it('tolerates a runtime whose engine exposes neither getClient nor disconnect', async () => {
    h.runtimes.set('acct-a', { storage: null, syncEngine: {}, smtpClient: null });
    await expect(deleteAccountData('acct-a')).resolves.toBeUndefined();
  });

  it('warns but continues when a DB file cannot be unlinked', async () => {
    // A directory in place of the DB file → unlinkSync throws, and the sweep
    // must not propagate it.
    mkdirSync(join(h.userData, dbFileForAccount('acct-a')));
    await expect(deleteAccountData('acct-a')).resolves.toBeUndefined();
    expect(existsSync(join(h.userData, dbFileForAccount('acct-a')))).toBe(true);
  });
});

describe('cleanupOrphanedAccountDbs', () => {
  it('keeps the legacy primary and the core DB', () => {
    touch(PRIMARY_DB_FILE);
    touch('sarvinbox-core.db');
    expect(cleanupOrphanedAccountDbs()).toEqual([]);
    expect(existsSync(join(h.userData, PRIMARY_DB_FILE))).toBe(true);
    expect(existsSync(join(h.userData, 'sarvinbox-core.db'))).toBe(true);
  });

  it('removes raw-named legacy per-account DBs (with sidecars) — always orphans', () => {
    touch('sarvinbox-acct-advik-d-sarv-com.db');
    touch('sarvinbox-acct-advik-d-sarv-com.db-wal');
    expect(cleanupOrphanedAccountDbs()).toEqual(['sarvinbox-acct-advik-d-sarv-com.db']);
    expect(existsSync(join(h.userData, 'sarvinbox-acct-advik-d-sarv-com.db'))).toBe(false);
    expect(existsSync(join(h.userData, 'sarvinbox-acct-advik-d-sarv-com.db-wal'))).toBe(false);
  });

  // Regression, and a real data loss: `sarvinbox-contacts.db` is the SHARED
  // contact directory, not an account DB. The sweep matched it as a raw-named
  // legacy orphan and deleted it — with its sidecars — on the first boot after
  // the unified directory shipped, taking the whole address book (954 contacts
  // here) with it.
  it('keeps the shared contact directory', () => {
    touch(SHARED_CONTACTS_FILE);
    touch(`${SHARED_CONTACTS_FILE}-wal`);
    expect(cleanupOrphanedAccountDbs()).toEqual([]);
    expect(existsSync(join(h.userData, SHARED_CONTACTS_FILE))).toBe(true);
    expect(existsSync(join(h.userData, `${SHARED_CONTACTS_FILE}-wal`))).toBe(true);
  });

  // Regression: the sweep used to delete every `sarvinbox-*.db` it did not
  // recognise. An unrecognised name is far more likely to be a store added
  // since this code was written (the contact directory was exactly that) than
  // a stale one, so it must be LEFT ALONE — deleting is not the safe default.
  it('leaves an unrecognised sarvinbox DB alone instead of assuming it is an orphan', () => {
    touch('sarvinbox-calendar.db');
    touch('sarvinbox-calendar.db-shm');
    expect(cleanupOrphanedAccountDbs()).toEqual([]);
    expect(existsSync(join(h.userData, 'sarvinbox-calendar.db'))).toBe(true);
    expect(existsSync(join(h.userData, 'sarvinbox-calendar.db-shm'))).toBe(true);
  });

  it('KEEPS every hashed DB when no authoritative keep-set is supplied', () => {
    const live = dbFileForAccount('acct-live');
    touch(live);
    age(live, 24 * 60 * 60 * 1000);
    expect(cleanupOrphanedAccountDbs()).toEqual([]);
    expect(existsSync(join(h.userData, live))).toBe(true);
  });

  it('removes a hashed DB that is absent from the keep-set AND stale', () => {
    const kept = dbFileForAccount('acct-kept');
    const orphan = dbFileForAccount('acct-orphan');
    touch(kept);
    touch(orphan);
    age(kept, 24 * 60 * 60 * 1000);
    age(orphan, 24 * 60 * 60 * 1000);

    expect(cleanupOrphanedAccountDbs({ keepAccountIds: ['acct-kept'] })).toEqual([orphan]);
    expect(existsSync(join(h.userData, kept))).toBe(true);
    expect(existsSync(join(h.userData, orphan))).toBe(false);
  });

  it('never removes a RECENTLY-written hashed DB, even if the keep-set omits it', () => {
    const busy = dbFileForAccount('acct-busy');
    touch(busy);
    expect(cleanupOrphanedAccountDbs({ keepAccountIds: ['acct-other'] })).toEqual([]);
    expect(existsSync(join(h.userData, busy))).toBe(true);
  });

  // Breaks (data loss): the account list was restored from a backup that is older
  // than an account, and the sweep takes that account's mailbox for a leftover.
  it('never removes a mailbox that is kept for an account the list may have lost', () => {
    const lost = dbFileForAccount('acct-lost');
    const orphan = dbFileForAccount('acct-orphan');
    const legacy = 'sarvinbox-acct-lost-example-test.db';
    for (const file of [lost, orphan, legacy]) { touch(file); age(file, 24 * 60 * 60 * 1000); }
    dbState.meta.set('kept_mailbox_files', JSON.stringify([lost, legacy, 'sarvinbox-gone.db']));
    expect(keptMailboxFiles()).toEqual([lost, legacy]); // a file that is gone needs no keeping
    expect(keptAttachmentFolders()).toEqual([lost.slice('sarvinbox-'.length, -'.db'.length)]);
    expect(cleanupOrphanedAccountDbs({ keepAccountIds: ['acct-other'], staleAfterMs: 0 })).toEqual([orphan]);
    expect(existsSync(join(h.userData, lost)) && existsSync(join(h.userData, legacy))).toBe(true);
  });

  // The rule of this file: what could not be read never licenses a delete.
  it('removes nothing when it cannot be read which mailboxes are kept', () => {
    const orphan = dbFileForAccount('acct-orphan');
    touch(orphan);
    age(orphan, 24 * 60 * 60 * 1000);
    dbState.fail.add('meta-read');
    expect(() => cleanupOrphanedAccountDbs({ keepAccountIds: ['acct-other'] })).toThrow();
    dbState.fail.clear();
    expect(existsSync(join(h.userData, orphan))).toBe(true);
  });

  it('honors a custom staleAfterMs', () => {
    const orphan = dbFileForAccount('acct-orphan');
    touch(orphan);
    age(orphan, 5_000);
    expect(cleanupOrphanedAccountDbs({ keepAccountIds: ['acct-other'], staleAfterMs: 60_000 })).toEqual([]);
    expect(cleanupOrphanedAccountDbs({ keepAccountIds: ['acct-other'], staleAfterMs: 1_000 })).toEqual([orphan]);
  });

  // THE DATA-LOSS REGRESSION. An empty keep-set used to be treated as gospel —
  // "no accounts exist, so every hashed DB is an orphan" — and a registry read
  // that FAILED returned exactly that empty list. A native-module load failure
  // therefore deleted two live mailboxes on startup. A registry claiming zero
  // accounts while hashed per-account DBs sit on disk is a contradiction, and
  // the safe reading of a contradiction is "delete nothing".
  it('KEEPS every hashed DB when the keep-set is EMPTY, however stale', () => {
    const live = dbFileForAccount('acct-live');
    const other = dbFileForAccount('acct-other');
    touch(live);
    touch(other);
    age(live, 30 * 24 * 60 * 60 * 1000);
    age(other, 30 * 24 * 60 * 60 * 1000);

    // staleAfterMs: 0 removes the last-resort mtime guard too — the removal path
    // passes exactly this, so the keep-set is the ONLY thing standing between an
    // unreadable registry and every mailbox on the machine.
    expect(cleanupOrphanedAccountDbs({ keepAccountIds: [], staleAfterMs: 0 })).toEqual([]);
    expect(existsSync(join(h.userData, live))).toBe(true);
    expect(existsSync(join(h.userData, other))).toBe(true);
  });

  // The guard must not turn into "never clean anything": a REAL keep-set still
  // sweeps a stale orphan, or the leak this function exists to fix comes back.
  it('still removes a stale orphan once the keep-set is genuinely populated', () => {
    const kept = dbFileForAccount('acct-kept');
    const orphan = dbFileForAccount('acct-orphan');
    touch(kept);
    touch(orphan);
    age(orphan, 24 * 60 * 60 * 1000);
    expect(cleanupOrphanedAccountDbs({ keepAccountIds: ['acct-kept'], staleAfterMs: 0 })).toEqual([orphan]);
    expect(existsSync(join(h.userData, kept))).toBe(true);
  });

  // Regression: '[Accounts] removed legacy … DB: <file>' wrote the file name,
  // and a legacy name IS the account id (the owner's address, normalised).
  it('logs a removed legacy DB by its account label, never its name', async () => {
    const { accountLogLabel } = await import('../../../helpers/core-log-helpers');
    logLines.length = 0;
    touch('sarvinbox-acct-owner-sentinel-example-com.db');
    touch('acct-other-sentinel-example-com', SQLITE_MAGIC);

    expect(cleanupOrphanedAccountDbs()).toEqual(
      expect.arrayContaining(['sarvinbox-acct-owner-sentinel-example-com.db', 'acct-other-sentinel-example-com']),
    );

    expect(logLines.filter((l) => l.includes('sentinel'))).toEqual([]);
    expect(logLines).toContain(`[Accounts] removed orphaned legacy DB: sarvinbox-${accountLogLabel('acct-owner-sentinel-example-com')}.db`);
    expect(logLines).toContain(`[Accounts] removed legacy plaintext account DB: ${accountLogLabel('acct-other-sentinel-example-com')}`);
  });

  // Regression: '[Accounts] Created runtime -> <path>' wrote the absolute DB
  // path, which names the user through their home folder.
  it('logs a new runtime\'s database relative to userData', async () => {
    logLines.length = 0;
    await createAccountRuntime('sarvinbox-abc.db');
    expect(logLines).toContain('[Accounts] Created runtime -> <userData>/sarvinbox-abc.db');
    expect(logLines.filter((l) => l.includes(h.userData))).toEqual([]);
  });

  it('removes an oldest-scheme plaintext `acct-*` DB only when it really is SQLite', () => {
    touch('acct-advik-d-sarv-com', SQLITE_MAGIC);
    touch('acct-not-a-database', 'just some text');
    expect(cleanupOrphanedAccountDbs()).toEqual(['acct-advik-d-sarv-com']);
    expect(existsSync(join(h.userData, 'acct-not-a-database'))).toBe(true);
  });

  it('ignores unrelated files and a directory that looks like an account DB', () => {
    touch('some-other-file.txt');
    touch('acct-with_bad_chars', SQLITE_MAGIC);
    mkdirSync(join(h.userData, 'acct-dir'));
    expect(cleanupOrphanedAccountDbs()).toEqual([]);
    expect(existsSync(join(h.userData, 'some-other-file.txt'))).toBe(true);
  });

  it('tolerates an unremovable plaintext orphan', () => {
    // `acct-dirdb` passes the name test; make it a non-empty directory so the
    // SQLite magic read fails → it is skipped rather than deleted.
    mkdirSync(join(h.userData, 'acct-dirdb'));
    expect(cleanupOrphanedAccountDbs()).toEqual([]);
    expect(existsSync(join(h.userData, 'acct-dirdb'))).toBe(true);
  });

  it('returns [] when userData cannot be read', () => {
    rmSync(h.userData, { recursive: true, force: true });
    expect(cleanupOrphanedAccountDbs()).toEqual([]);
    mkdirSync(h.userData, { recursive: true });
  });
});

describe('cleanupStaleUserDataArtifacts', () => {
  it('removes a stale draft-debug.log but keeps a freshly-written one', () => {
    touch('draft-debug.log');
    expect(cleanupStaleUserDataArtifacts()).toEqual([]);
    age('draft-debug.log', 2 * 60 * 60 * 1000);
    expect(cleanupStaleUserDataArtifacts()).toEqual(['draft-debug.log']);
    expect(existsSync(join(h.userData, 'draft-debug.log'))).toBe(false);
  });

  it('removes orphaned bundle-id temp files (dev and release prefixes) when stale', () => {
    touch('.com.sarv.sarvinbox.abc123');
    touch('.com.sarv.sarvinbox.dev.def456');
    touch('.com.sarv.other.xyz');
    age('.com.sarv.sarvinbox.abc123', 2 * 60 * 60 * 1000);
    age('.com.sarv.sarvinbox.dev.def456', 2 * 60 * 60 * 1000);
    age('.com.sarv.other.xyz', 2 * 60 * 60 * 1000);

    expect(cleanupStaleUserDataArtifacts().sort()).toEqual([
      '.com.sarv.sarvinbox.abc123',
      '.com.sarv.sarvinbox.dev.def456',
    ]);
    expect(existsSync(join(h.userData, '.com.sarv.other.xyz'))).toBe(true);
  });

  it('keeps a temp file the OS may still be writing', () => {
    touch('.com.sarv.sarvinbox.fresh');
    expect(cleanupStaleUserDataArtifacts()).toEqual([]);
  });

  it('is a no-op when nothing is there', () => {
    expect(cleanupStaleUserDataArtifacts()).toEqual([]);
  });

  it('warns but continues when a stale artifact cannot be removed', () => {
    mkdirSync(join(h.userData, 'draft-debug.log'));
    writeFileSync(join(h.userData, 'draft-debug.log', 'inner'), 'x');
    age('draft-debug.log', 2 * 60 * 60 * 1000);
    expect(cleanupStaleUserDataArtifacts()).toEqual([]);
    expect(existsSync(join(h.userData, 'draft-debug.log'))).toBe(true);
  });

  it('tolerates an unreadable userData directory', () => {
    rmSync(h.userData, { recursive: true, force: true });
    expect(cleanupStaleUserDataArtifacts()).toEqual([]);
    mkdirSync(h.userData, { recursive: true });
  });
});
