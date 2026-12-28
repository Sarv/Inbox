import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative, sep } from 'path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntivirusDependencies } from '../../../../electron/services/antivirus-scan-service';
import { AUDITED_SECRET_STORES, type AuditedSecretStore } from '../../../../electron/services/safe-storage-envelope';

/**
 * CASA 6.7.1: access to the OS key store is recorded. Every secret store
 * sealed by it writes one `[SecretAccess]` line the first time a run opens it:
 * the credential vault, the database key, the OAuth token store, the AI key
 * store, the saved IMAP sign-in (the last-good connect config, password
 * included), OpenPGP private keys, the antivirus scanner credential and the
 * background AI provider config (which can hold a third-party API key).
 *
 * "Every" is checked, not listed: the guard below finds each main-process file
 * that opens a sealed envelope (it imports the envelope or decrypts with
 * safeStorage) and fails unless that file records itself under one of
 * AUDITED_SECRET_STORES — and the behaviour block opens each of those stores
 * through its own read path.
 *
 * What breaks if this file fails: a store is opened with no record in app.log
 * (1.5.3 shipped three like that), the record says nothing about how it was
 * protected, a line is written on every read (the token store is read on every
 * connect), or the line carries what the store holds.
 */

const h = vi.hoisted(() => ({ userData: '', lines: [] as string[], decryptRefuses: false, antivirusDeps: null as AntivirusDependencies | null }));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => {
      if (h.decryptRefuses) throw new Error('The keychain refused');
      const match = /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'));
      if (!match) throw new Error('cannot decrypt');
      return match[1];
    },
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: (name: string) => {
    const write = (level: string) => (...args: unknown[]) => { h.lines.push(`${level} [${name}] ${args.map(String).join(' ')}`); };
    return { info: write('INFO'), warn: write('WARN'), error: write('ERROR'), debug: write('DEBUG'), trace: write('TRACE') };
  },
}));
// The antivirus backend's neighbours (windows, mailboxes, the scan service):
// only its credential store is under test here.
vi.mock('../../../../electron/shared', () => ({ getMainWindow: () => null, getSyncEngineFor: () => null }));
vi.mock('../../../../electron/services/account-target', () => ({ requireAccountStorage: async () => { throw new Error('no mailbox in this test'); } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => [] }));
vi.mock('../../../../electron/services/attachment-warning-preferences', () => ({ unscannedWarningPreferences: { resetAll: () => {} } }));
vi.mock('../../../../electron/services/antivirus-scan-service', () => ({
  initializeAntivirusScanService: (deps: AntivirusDependencies) => { h.antivirusDeps = deps; return {}; },
}));

/** A database key is hex: its sentinel is the key itself. */
const DB_KEY = 'ab'.repeat(32);
const ARMORED_KEY = '-----BEGIN PGP PRIVATE KEY BLOCK-----\npgp-key-SENTINEL\n-----END PGP PRIVATE KEY BLOCK-----';

/** Fresh store modules: "first time this run" is module state of the envelope. */
async function fresh() {
  vi.resetModules();
  h.antivirusDeps = null;
  const db = await import('../../../../electron/services/__testing__/fake-core-db');
  db.resetFakeCoreDb();
  const { sealJson, sealString } = await import('../../../../electron/services/safe-storage-envelope');
  return { db, sealJson, sealString };
}
type Env = Awaited<ReturnType<typeof fresh>>;

const antivirusDeps = async () => {
  (await import('../../../../electron/services/antivirus-desktop-backend')).createAntivirusDesktopBackend();
  return h.antivirusDeps!;
};

/**
 * Each store: the logger it writes through, and how to seal it with secrets in
 * it and then open it TWICE through its own read path (a store read on every
 * connect must still write one line). Typed by AUDITED_SECRET_STORES, so a new
 * store name does not compile until it has a case here.
 */
const STORES: Record<AuditedSecretStore, { logger: string; openTwice: (env: Env) => Promise<unknown> }> = {
  'credential vault': {
    logger: 'secure-credential-store',
    openTwice: async ({ db, sealJson }) => {
      db.setBlob('secure-credentials', sealJson({ 'acct-vault': { imap: { password: 'vault-pw-SENTINEL', host: 'imap.example.org' } } }));
      const vault = await import('../../../../electron/services/secure-credential-store');
      await vault.getAccountSecrets('acct-vault');
      return vault.getAccountSecrets('acct-vault');
    },
  },
  'database key': {
    logger: 'db-key-store',
    openTwice: async ({ sealString }) => {
      writeFileSync(join(h.userData, 'db-key.bin'), sealString(DB_KEY));
      const keys = await import('../../../../electron/services/db-key-store');
      keys.getDbEncryptionKey();
      return keys.getDbEncryptionKey();
    },
  },
  'OAuth token store': {
    logger: 'oauth-token-store',
    openTwice: async ({ db, sealJson }) => {
      db.setBlob('oauth-accounts', sealJson([{ provider: 'gmail', email: 'me@example.org', accessToken: 'tok-access-SENTINEL', refreshToken: 'tok-refresh-SENTINEL', accessExpiresAt: 1, updatedAt: 1 }]));
      const tokens = await import('../../../../electron/services/oauth-token-store');
      await tokens.loadAccounts();
      return tokens.loadAccounts();
    },
  },
  'AI key store': {
    logger: 'ai-secret-store',
    openTwice: async ({ db, sealJson }) => {
      db.setBlob('ai-secrets', sealJson({ openai: 'sk-ai-SENTINEL' }));
      const keys = await import('../../../../electron/services/ai-secret-store');
      await keys.getAllAiSecrets();
      return keys.listAiSecretIds();
    },
  },
  'saved IMAP sign-in': {
    logger: 'imap-account-store',
    openTwice: async ({ db, sealJson }) => {
      db.setBlob('imap-account', sealJson({ host: 'imap.example.org', username: 'me@example.org', password: 'imap-pw-SENTINEL' }));
      const imap = await import('../../../../electron/services/imap-account-store');
      await imap.loadImapAccount();
      return imap.loadImapAccount();
    },
  },
  'OpenPGP private key store': {
    logger: 'pgp-secret-seal',
    openTwice: async () => {
      const seal = await import('../../../../electron/services/pgp-secret-seal');
      const sealed = seal.sealWithKeychain(seal.electronKeychain, ARMORED_KEY);
      seal.unseal(seal.electronKeychain, sealed);
      return seal.unseal(seal.electronKeychain, sealed);
    },
  },
  'antivirus scanner credential store': {
    logger: 'antivirus-desktop-backend',
    // Two scanners, one store: still one line, and it names neither.
    openTwice: async ({ db, sealJson }) => {
      db.setBlob('antivirus-config:scanner-one', sealJson({ endpoint: 'https://scanner.example.org', credential: 'av-key-SENTINEL' }));
      db.setBlob('antivirus-config:scanner-two', sealJson({ endpoint: 'https://other.example.org', credential: 'av-key-2-SENTINEL' }));
      const deps = await antivirusDeps();
      await deps.readConfiguration('scanner-one');
      return deps.readConfiguration('scanner-two');
    },
  },
  'journal of unsent encrypted messages': {
    logger: 'compose-journal',
    openTwice: async () => {
      const journal = await import('../../../../electron/services/compose-journal');
      journal.keepUnsentMessage({ composeId: 'c-1', rev: 1, mode: 'new', to: 'me@example.org', htmlBody: '<p>letter-SENTINEL</p>', encrypt: true });
      journal.openUnsentMessage('c-1');
      return journal.openUnsentMessage('c-1');
    },
  },
  'background AI provider config': {
    logger: 'pipeline-ai-config-store',
    openTwice: async ({ db, sealJson }) => {
      db.setBlob('pipeline-ai-config', sealJson({ type: 'openai', apiKey: 'sk-pipeline-SENTINEL', model: 'gpt-test', baseUrl: 'https://ai.example.org' }));
      const config = await import('../../../../electron/services/pipeline-ai-config-store');
      config.loadPipelineAIConfigSync();
      return config.loadPipelineAIConfigSync();
    },
  },
};

/** Everything a store held, and where it lives: none of it may reach a log line. */
const secrets = () => ['SENTINEL', DB_KEY, 'me@example.org', 'imap.example.org', 'scanner.example.org', 'other.example.org', 'scanner-one', 'scanner-two', 'ai.example.org', h.userData];

const unsealLines = () => h.lines.filter((line) => line.includes('[SecretAccess]'));
const expectNoSecretInLog = () => {
  for (const secret of secrets()) expect(h.lines.filter((line) => line.includes(secret))).toEqual([]);
};

beforeAll(() => { h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-first-unseal-')); });
beforeEach(() => {
  h.lines.length = 0;
  h.decryptRefuses = false;
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});
afterAll(() => { rmSync(h.userData, { recursive: true, force: true }); });

describe('[SecretAccess] first-unseal line for every sealed secret store', () => {
  // Breaks: a store name is added without a way to open it here, or a case is left for a store that no longer exists.
  it('has a case for exactly the audited stores', () => {
    expect(Object.keys(STORES).sort()).toEqual([...AUDITED_SECRET_STORES].sort());
  });

  it.each([...AUDITED_SECRET_STORES])('%s: one line naming the store and its protection, then none', async (store) => {
    const env = await fresh();
    await expect(STORES[store].openTwice(env)).resolves.toBeTruthy();
    expect(unsealLines()).toEqual([`INFO [${STORES[store].logger}] [SecretAccess] Opened the ${store} (first time this run): protection=os-key-store`]);
    expectNoSecretInLog();
  });

  // Multi-store: each store is recorded once, on its own line, in the order opened.
  it('records each store once in one run, and never what any of them holds', async () => {
    const env = await fresh();
    for (const store of AUDITED_SECRET_STORES) await STORES[store].openTwice(env);
    expect(unsealLines().map((line) => /Opened the (.+) \(first/.exec(line)?.[1])).toEqual([...AUDITED_SECRET_STORES]);
    expectNoSecretInLog();
  });

  // The fallback is recorded as such (Linux with no keyring): what CASA asks is how it was protected.
  it('saved IMAP sign-in: says when it was the marked plaintext fallback', async () => {
    const { db } = await fresh();
    db.setBlob('imap-account', Buffer.from(`PLAIN1:${JSON.stringify({ host: 'imap.example.org', username: 'me@example.org', password: 'imap-pw-SENTINEL' })}`, 'utf8'));
    const imap = await import('../../../../electron/services/imap-account-store');
    await imap.loadImapAccount();
    await imap.loadImapAccount();
    expect(unsealLines()).toEqual(['INFO [imap-account-store] [SecretAccess] Opened the saved IMAP sign-in (first time this run): protection=marked-plaintext']);
  });

  // A passphrase-protected key (Linux without a keyring) never reaches the OS
  // key store, so it is not recorded as an OS key store access.
  it('OpenPGP: records nothing for a passphrase envelope', async () => {
    await fresh();
    const seal = await import('../../../../electron/services/pgp-secret-seal');
    expect(seal.unseal(seal.electronKeychain, seal.sealWithPassphrase(ARMORED_KEY))).toMatchObject({ protection: 'passphrase' });
    expect(unsealLines()).toEqual([]);
  });
});

// Breaks: a store that could NOT be opened is recorded as opened — and then a
// later successful open in the same run is never recorded at all.
describe('a store that could not be opened writes no access line', () => {
  it('saved IMAP sign-in: an unknown format', async () => {
    const { db } = await fresh();
    db.setBlob('imap-account', Buffer.from('GARBAGE', 'utf8'));
    const imap = await import('../../../../electron/services/imap-account-store');
    await expect(imap.loadImapAccount()).resolves.toBeNull();
    expect(unsealLines()).toEqual([]);
  });

  it('OpenPGP: a keychain that refuses the key, then records the first open that works', async () => {
    await fresh();
    const seal = await import('../../../../electron/services/pgp-secret-seal');
    const sealed = seal.sealWithKeychain(seal.electronKeychain, ARMORED_KEY);
    h.decryptRefuses = true;
    expect(() => seal.unseal(seal.electronKeychain, sealed)).toThrow(seal.SealError);
    expect(unsealLines()).toEqual([]);
    h.decryptRefuses = false;
    seal.unseal(seal.electronKeychain, sealed);
    expect(unsealLines()).toEqual(['INFO [pgp-secret-seal] [SecretAccess] Opened the OpenPGP private key store (first time this run): protection=os-key-store']);
    expectNoSecretInLog();
  });

  it.each([
    ['not sealed by the OS key store', Buffer.from(`PLAIN1:${JSON.stringify({ credential: 'av-key-SENTINEL' })}`, 'utf8')],
    ['an envelope that does not decrypt', Buffer.from('ENC1:not-ciphertext', 'utf8')],
  ])('antivirus scanner credential: %s', async (_label, blob) => {
    const { db } = await fresh();
    db.setBlob('antivirus-config:scanner-one', blob);
    const deps = await antivirusDeps();
    await expect(deps.readConfiguration('scanner-one')).rejects.toThrow('Scanner configuration cannot be securely read.');
    expect(unsealLines()).toEqual([]);
    expectNoSecretInLog();
  });

  it('background AI provider config: an envelope that does not decrypt', async () => {
    const { db } = await fresh();
    db.setBlob('pipeline-ai-config', Buffer.from('ENC1:not-ciphertext', 'utf8'));
    const config = await import('../../../../electron/services/pipeline-ai-config-store');
    expect(config.loadPipelineAIConfigSync()).toBeNull();
    expect(unsealLines()).toEqual([]);
  });
});

/**
 * The guard that makes "every" true for stores nobody has written yet: a
 * main-process file that opens a sealed envelope must record itself. What
 * breaks if this block fails: a new secret store (or a new way into an old
 * one) unseals with the OS key store and leaves no trace — 1.5.3's OpenPGP
 * keys, scanner credential and background AI config were exactly that.
 */
describe('every main-process file that opens a sealed envelope records it', () => {
  const ELECTRON = join(__dirname, '../../../../electron');

  /** Files that touch the envelope or safeStorage but are not a secret store, and why. */
  const NOT_A_SECRET_STORE: Record<string, string> = {
    'services/safe-storage-envelope.ts': 'the envelope itself',
    'services/secure-storage-startup.ts': 'decrypts a fixed probe string at startup to check the OS key store works; it holds no secret',
  };

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__testing__' ? [] : sourceFiles(path);
      return /\.(ts|mts|cts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
    });
  }

  /** The file with comments removed, so prose about the envelope cannot match. */
  function code(file: string): string {
    return readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
      .join('\n');
  }

  /** Imports the envelope (to seal or open), or decrypts with safeStorage directly. */
  const REACHES_SEALED = /from\s+['"][^'"]*safe-storage-envelope['"]|\bdecryptString\s*\(/;
  const NOTES = /\bnoteFirstUnseal\s*\(\s*[\w.]+\s*,\s*'([^']+)'/g;

  const name = (file: string) => relative(ELECTRON, file).split(sep).join('/');
  const stores = () => sourceFiles(ELECTRON)
    .map((file) => ({ file: name(file), source: code(file) }))
    .filter(({ file, source }) => REACHES_SEALED.test(source) && !(file in NOT_A_SECRET_STORE))
    .map(({ file, source }) => ({ file, names: [...source.matchAll(NOTES)].map((match) => match[1]) }));

  it('finds no store that opens without recording itself', () => {
    expect(stores().filter((store) => store.names.length === 0).map((store) => store.file)).toEqual([]);
  });

  // Breaks: a file records a store under a name that is not audited (a typo
  // the type checker misses in a .js/.mjs file), or two files record under one
  // name, so the line cannot say which store was opened.
  it('records each store under its own audited name', () => {
    const recorded = stores().flatMap((store) => store.names.map((recordedAs) => ({ recordedAs, file: store.file })));
    expect(recorded.map((r) => r.recordedAs).sort()).toEqual([...AUDITED_SECRET_STORES].sort());
  });

  // Breaks: the guard silently stops seeing the tree (a moved folder) and passes because it read nothing.
  it('actually reads the main-process sources, and the exceptions still exist', () => {
    const files = sourceFiles(ELECTRON).map(name);
    expect(files).toEqual(expect.arrayContaining([...Object.keys(NOT_A_SECRET_STORE), 'services/secure-credential-store.ts', 'services/pgp-secret-seal.ts']));
    expect(stores().length).toBeGreaterThanOrEqual(AUDITED_SECRET_STORES.length);
  });
});
