import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { asPlatform } from '../../../helpers/as-platform';

/**
 * The database-key store. Losing/regenerating this key makes every encrypted DB
 * unreadable, so the invariants are: mint ONCE, cache for the process lifetime,
 * write atomically (tmp + rename), and never silently "recover" an unreadable
 * key file by minting a new one — it throws instead.
 */

const h = vi.hoisted(() => ({ userData: '', encAvailable: true, backend: 'gnome_libsecret', badRoundTrip: false, version: '', logs: [] as string[] }));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => h.encAvailable,
    // Linux only in Electron; a real keyring unless a test says otherwise.
    getSelectedStorageBackend: () => h.backend,
    encryptString: (s: string) => Buffer.from(`${h.version || (process.platform === 'linux' ? 'v11' : '')}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => {
      const m = /^(?:v10|v11)?enc\((.*)\)$/s.exec(b.toString('utf8'));
      if (!m) throw new Error('cannot decrypt');
      return h.badRoundTrip ? '0'.repeat(64) : m[1];
    },
  },
}));

vi.mock('@sarvinbox/core', () => ({
  createLogger: () => ({
    info: (message: string) => { h.logs.push(`INFO ${message}`); },
    warn: (message: string) => { h.logs.push(`WARN ${message}`); },
    error: () => {}, debug: () => {}, trace: () => {},
  }),
}));

type Store = typeof import('../../../../electron/services/db-key-store');

const FILE = 'db-key.bin';

/** Fresh module — the key is cached at module scope for the process lifetime. */
const load = async (): Promise<Store> => {
  vi.resetModules();
  return import('../../../../electron/services/db-key-store');
};

beforeAll(() => { h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-dbkey-')); });

beforeEach(() => {
  h.encAvailable = true;
  h.backend = 'gnome_libsecret';
  h.badRoundTrip = false;
  h.version = '';
  h.logs.length = 0;
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});

afterAll(() => { rmSync(h.userData, { recursive: true, force: true }); });

describe('getDbEncryptionKey', () => {
  it('mints a 256-bit hex key on first run and persists it encrypted', async () => {
    const store = await load();
    const key = store.getDbEncryptionKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const bytes = readFileSync(join(h.userData, FILE));
    expect(bytes.subarray(0, 5).toString()).toBe('ENC1:');
    expect(bytes.toString()).toBe(`ENC1:${process.platform === 'linux' ? 'v11' : ''}enc(${key})`);
    // The atomic-write temp file is gone (renamed into place).
    expect(existsSync(join(h.userData, `${FILE}.tmp`))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('writes the key file 0600 (owner-only)', async () => {
    const store = await load();
    store.getDbEncryptionKey();
    expect(statSync(join(h.userData, FILE)).mode & 0o777).toBe(0o600);
  });

  it('returns the SAME key on every later call, without re-reading the file', async () => {
    const store = await load();
    const first = store.getDbEncryptionKey();
    rmSync(join(h.userData, FILE));
    expect(store.getDbEncryptionKey()).toBe(first);
  });

  it('reads an existing key back on the next app start', async () => {
    const first = (await load()).getDbEncryptionKey();
    const second = (await load()).getDbEncryptionKey();
    expect(second).toBe(first);
  });

  it('reads a legacy plaintext key without a Linux keyring, preserving recovery access', async () => {
    h.encAvailable = false;
    const key = 'd'.repeat(64);
    writeFileSync(join(h.userData, FILE), `PLAIN1:${key}`);
    const store = await load();
    expect(asPlatform('linux', () => store.getDbEncryptionKey())).toBe(key);
    expect(readFileSync(join(h.userData, FILE)).toString()).toBe(`PLAIN1:${key}`);
    // ...and it round-trips on the next start.
    const next = await load();
    expect(asPlatform('linux', () => next.getDbEncryptionKey())).toBe(key);
  });

  it.each(['darwin', 'win32', 'linux'] as const)('does not create an unprotected new profile on %s', async (platform) => {
    h.encAvailable = false;
    const store = await load();
    expect(() => asPlatform(platform, () => store.getDbEncryptionKey())).toThrow(/secure storage is unavailable|Keychain is unavailable|system keyring is required/);
    expect(readdirSync(h.userData)).toEqual([]);
  });

  it('refuses new database keys under Linux basic_text', async () => {
    h.backend = 'basic_text';
    const store = await load();
    expect(() => asPlatform('linux', () => store.getDbEncryptionKey())).toThrow('A system keyring is required');
    expect(readdirSync(h.userData)).toEqual([]);
  });

  it('rewraps a legacy Linux v10 key into v11 with the same database key', async () => {
    const key = 'f'.repeat(64);
    writeFileSync(join(h.userData, FILE), `ENC1:v10enc(${key})`);
    h.version = 'v11';
    const store = await load();
    expect(asPlatform('linux', () => store.getDbEncryptionKey())).toBe(key);
    expect(readFileSync(join(h.userData, FILE)).toString()).toBe(`ENC1:v11enc(${key})`);
    expect(readdirSync(h.userData)).toEqual([FILE]);
  });

  it('rewraps the existing plaintext key with Keychain without changing it or leaving a plaintext backup', async () => {
    const key = 'a'.repeat(64);
    const path = join(h.userData, FILE);
    writeFileSync(path, `PLAIN1:${key}`, { mode: 0o644 });
    const store = await load();
    expect(asPlatform('darwin', () => store.getDbEncryptionKey())).toBe(key);
    expect(readFileSync(path).toString()).toBe(`ENC1:enc(${key})`);
    expect(readdirSync(h.userData)).toEqual([FILE]);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('keeps an existing plaintext profile readable while Keychain is unavailable, then protects the cached key on recovery', async () => {
    const key = 'b'.repeat(64);
    const path = join(h.userData, FILE);
    writeFileSync(path, `PLAIN1:${key}`);
    h.encAvailable = false;
    const store = await load();
    expect(asPlatform('darwin', () => store.getDbEncryptionKey())).toBe(key);
    expect(readFileSync(path).toString()).toBe(`PLAIN1:${key}`);
    h.encAvailable = true;
    expect(asPlatform('darwin', () => store.getDbEncryptionKey())).toBe(key);
    expect(readFileSync(path).toString()).toBe(`ENC1:enc(${key})`);
  });

  it('preserves the exact original file if the encrypted round-trip check fails', async () => {
    const key = 'a'.repeat(64);
    const path = join(h.userData, FILE);
    writeFileSync(path, `PLAIN1:${key}`);
    h.badRoundTrip = true;
    expect((await load()).getDbEncryptionKey()).toBe(key);
    expect(readFileSync(path).toString()).toBe(`PLAIN1:${key}`);
    expect(readdirSync(h.userData)).toEqual([FILE]);
  });

  it('does not rewrap a plaintext key under Linux basic_text', async () => {
    const key = 'c'.repeat(64);
    writeFileSync(join(h.userData, FILE), `PLAIN1:${key}`);
    h.backend = 'basic_text';
    const store = await load();
    expect(asPlatform('linux', () => store.getDbEncryptionKey())).toBe(key);
    expect(readFileSync(join(h.userData, FILE)).toString()).toBe(`PLAIN1:${key}`);
  });

  it('rejects an invalid existing key without modifying it', async () => {
    writeFileSync(join(h.userData, FILE), 'PLAIN1:broken');
    const store = await load();
    expect(() => store.getDbEncryptionKey()).toThrow('Invalid database encryption key');
    expect(readFileSync(join(h.userData, FILE)).toString()).toBe('PLAIN1:broken');
  });

  it('THROWS on an encrypted key file with no keychain to open it (never re-mints)', async () => {
    (await load()).getDbEncryptionKey();
    h.encAvailable = false;
    const store = await load();
    expect(() => store.getDbEncryptionKey()).toThrow(
      'DB key is encrypted but safeStorage is unavailable',
    );
  });

  it('THROWS on an unknown key-file format', async () => {
    writeFileSync(join(h.userData, FILE), Buffer.from('WAT:abc', 'utf8'));
    const store = await load();
    expect(() => store.getDbEncryptionKey()).toThrow('Unknown db-key file format');
  });

  // Breaks: startup cannot tell a key file that is no use from a keychain that is
  // locked, and sends the user to their keychain for a file they emptied or replaced.
  it('says of a key file that is no use why, and of a locked key store nothing about the file', async () => {
    const whyOf = async (contents: Buffer | string): Promise<unknown> => {
      writeFileSync(join(h.userData, FILE), contents);
      const store = await load();
      try { store.getDbEncryptionKey(); } catch (error) {
        expect(readFileSync(join(h.userData, FILE)).equals(Buffer.from(contents))).toBe(true);
        return error instanceof store.DbKeyFileError ? error.why : String(error);
      }
      return 'opened';
    };
    expect(await whyOf('')).toBe('no-key');
    expect(await whyOf('WAT:abc')).toBe('no-key');
    expect(await whyOf('PLAIN1:not a key')).toBe('no-key');
    expect(await whyOf('ENC1:sealed by another keychain')).toBe('sealed-elsewhere');
    h.encAvailable = false;
    expect(await whyOf('ENC1:sealed by another keychain')).toContain('safeStorage is unavailable');
    h.encAvailable = true;
    rmSync(join(h.userData, FILE));
    mkdirSync(join(h.userData, FILE)); // there, and it cannot be read
    const store = await load();
    expect(() => store.getDbEncryptionKey()).toThrow(expect.objectContaining({ name: 'DbKeyFileError', why: 'unreadable' }));
  });
});

describe('isDbKeyMissing', () => {
  // Breaks: startup makes a new key beside data that only the lost one opens, or
  // stops with "the key is missing" on a profile whose key is there.
  it('is true only while there is no key file, and never makes one', async () => {
    const store = await load();
    expect(store.isDbKeyMissing()).toBe(true);
    expect(existsSync(join(h.userData, FILE))).toBe(false);
    store.getDbEncryptionKey();
    expect(store.isDbKeyMissing()).toBe(false);
    const next = await load();
    expect(next.isDbKeyMissing()).toBe(false);
    writeFileSync(join(h.userData, FILE), 'not readable as a key');
    expect((await load()).isDbKeyMissing()).toBe(false);
  });
});

describe('isDbKeyEncryptionAvailable', () => {
  it('reports whether the OS keychain protects the key', async () => {
    const store = await load();
    expect(store.isDbKeyEncryptionAvailable()).toBe(true);
    h.encAvailable = false;
    expect(store.isDbKeyEncryptionAvailable()).toBe(false);
  });

  // Breaks: on Linux without a keyring the key to every mail database is
  // reported as protected while it's sealed with a published key (CASA M-1).
  it('reports the key as NOT protected under Linux basic_text', async () => {
    const store = await load();
    asPlatform('linux', () => {
      h.backend = 'basic_text';
      expect(store.isDbKeyEncryptionAvailable()).toBe(false);
      h.backend = 'gnome_libsecret';
      expect(store.isDbKeyEncryptionAvailable()).toBe(true);
    });
  });

  // Elsewhere the backend question doesn't arise (Keychain / DPAPI).
  it('ignores the Linux backend on other platforms', async () => {
    const store = await load();
    asPlatform('darwin', () => {
      h.backend = 'basic_text';
      expect(store.isDbKeyEncryptionAvailable()).toBe(true);
    });
  });
});

/**
 * CASA 6.7.1 (independent review, 2026-12): unsealing the database key left no
 * trace in app.log. Breaks if a run that opens the key does not say so once,
 * says so on every call, names the wrong protection, or writes the key.
 */
describe('what opening the key writes to the log', () => {
  const unsealLines = () => h.logs.filter((line) => line.includes('[SecretAccess]'));

  it('records the first unseal of a run once, with its protection, never the key', async () => {
    const key = (await load()).getDbEncryptionKey();
    h.logs.length = 0;
    const store = await load();
    for (let i = 0; i < 5; i++) expect(store.getDbEncryptionKey()).toBe(key);
    expect(unsealLines()).toEqual(['INFO [SecretAccess] Opened the database key (first time this run): protection=os-key-store']);
    expect(h.logs.join('\n')).not.toContain(key);
  });

  // The fallback is named for what it is, not as the OS key store.
  it('names a marked-plaintext key as such', async () => {
    h.encAvailable = false;
    writeFileSync(join(h.userData, FILE), `PLAIN1:${'ab'.repeat(32)}`);
    expect((await load()).getDbEncryptionKey()).toBe('ab'.repeat(32));
    expect(unsealLines()).toEqual(['INFO [SecretAccess] Opened the database key (first time this run): protection=marked-plaintext']);
    expect(h.logs.join('\n')).not.toContain('ab'.repeat(32));
  });

  // A key minted in this run was never unsealed; the line that created it says how it is kept.
  it('says how a newly minted key is kept, and records no unseal', async () => {
    const key = (await load()).getDbEncryptionKey();
    expect(unsealLines()).toEqual([]);
    expect(h.logs).toContain('INFO [DbKeyStore] Generated new database encryption key: protection=os-key-store');
    expect(h.logs.join('\n')).not.toContain(key);
  });

  // A key that cannot be opened (locked keychain) is refused, not recorded as opened.
  it('records nothing when the key cannot be opened', async () => {
    writeFileSync(join(h.userData, FILE), 'ENC1:enc(not-a-key)');
    const store = await load();
    expect(() => store.getDbEncryptionKey()).toThrow();
    expect(unsealLines()).toEqual([]);
  });
});
