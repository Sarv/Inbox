import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';


/**
 * The per-account credential vault. The dangerous failure mode here is a
 * read-modify-write that reads an unreadable vault as EMPTY and then persists
 * that — wiping every other account's password. So:
 *   - a present-but-undecodable vault THROWS (never reads as `{}`),
 *   - writes are serialised so two concurrent set() calls can't clobber,
 *   - writing one kind (imap/smtp) never wipes the other,
 *   - blank fields are dropped rather than persisted as empty strings.
 */

const h = vi.hoisted(() => ({ userData: '', encAvailable: true, backend: 'gnome_libsecret', logs: [] as string[] }));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => h.encAvailable,
    // Linux only in Electron; a real keyring unless a test says otherwise.
    getSelectedStorageBackend: () => h.backend,
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => {
      const m = /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'));
      if (!m) throw new Error('cannot decrypt');
      return m[1];
    },
  },
}));

vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

vi.mock('@sarvinbox/core', () => ({
  createLogger: () => ({
    info: (message: string) => { h.logs.push(`INFO ${message}`); },
    warn: (message: string) => { h.logs.push(`WARN ${message}`); },
    error: () => {}, debug: () => {}, trace: () => {},
  }),
}));

import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import {
  bindAccountSecretHost,
  bindAccountSecretTransport,
  copyAccountSecrets,
  deleteAccountSecrets,
  getAccountSecrets,
  hasAccountSecrets,
  isSecureStorageAvailable,
  legacySecureCredFilesExist,
  migrateSecureCredsFromFile,
  narrowAccountSecretTransport,
  removeAccountCertificatePin,
  setAccountCertificatePin,
  setAccountSecrets,
  settleCertificatePin,
} from '../../../../electron/services/secure-credential-store';
import { asPlatform } from '../../../helpers/as-platform';

const BLOB_KEY = 'secure-credentials';
const LEGACY = 'secure-credentials.json';

const plainEnvelope = (value: unknown): Buffer => Buffer.from(`PLAIN1:${JSON.stringify(value)}`, 'utf8');

// Every secret written through setAccountSecrets now records the transport
// relaxation chosen with it, as a boolean (see 'transport binding' below).
// Changed deliberately (transport binding): the expected entries in the tests
// that spread this used to be the bare secret (and host). Changed deliberately
// again (certificate pinning, CASA 4.1.2): it no longer carries
// `allowInsecureTLS: false` — the "allow self-signed" switch is retired and
// never written.
const STRICT = { allowPlaintext: false };

beforeAll(() => { h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-vault-')); });

beforeEach(() => {
  resetFakeCoreDb();
  h.encAvailable = true;
  h.backend = 'gnome_libsecret';
  h.logs.length = 0;
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});

afterAll(() => { rmSync(h.userData, { recursive: true, force: true }); });

describe('isSecureStorageAvailable', () => {
  it('mirrors safeStorage so callers can refuse to store plaintext', () => {
    expect(isSecureStorageAvailable()).toBe(true);
    h.encAvailable = false;
    expect(isSecureStorageAvailable()).toBe(false);
  });
});

describe('setAccountSecrets / getAccountSecrets', () => {
  it('round-trips both kinds through the encrypted envelope', async () => {
    await setAccountSecrets('acct-a', {
      imap: { password: 'imap-pw' },
      smtp: { password: 'smtp-pw', refreshToken: 'rt' },
    });
    expect(dbState.blobs.get(BLOB_KEY)!.subarray(0, 5).toString()).toBe('ENC1:');
    await expect(getAccountSecrets('acct-a')).resolves.toEqual({
      imap: { password: 'imap-pw', ...STRICT },
      smtp: { password: 'smtp-pw', refreshToken: 'rt', ...STRICT },
    });
  });

  it('writing SMTP never wipes the stored IMAP password (and vice versa)', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'imap-pw' } });
    await setAccountSecrets('acct-a', { smtp: { password: 'smtp-pw' } });
    await expect(getAccountSecrets('acct-a')).resolves.toEqual({
      imap: { password: 'imap-pw', ...STRICT },
      smtp: { password: 'smtp-pw', ...STRICT },
    });
    // Re-writing one kind replaces only that kind.
    await setAccountSecrets('acct-a', { imap: { accessToken: 'at' } });
    await expect(getAccountSecrets('acct-a')).resolves.toEqual({
      imap: { accessToken: 'at', ...STRICT },
      smtp: { password: 'smtp-pw', ...STRICT },
    });
  });

  it('drops blank/undefined fields instead of persisting empty strings', async () => {
    await setAccountSecrets('acct-a', {
      imap: { password: 'kept', accessToken: '', refreshToken: undefined },
    });
    await expect(getAccountSecrets('acct-a')).resolves.toEqual({ imap: { password: 'kept', ...STRICT } });
  });

  it('no-ops when there is nothing to store, or no account id', async () => {
    await setAccountSecrets('', { imap: { password: 'x' } });
    await setAccountSecrets('acct-a', {});
    await setAccountSecrets('acct-a', { imap: {}, smtp: { password: '' } });
    expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
    await expect(getAccountSecrets('')).resolves.toBeNull();
    await expect(getAccountSecrets('acct-a')).resolves.toBeNull();
  });

  it('keeps accounts isolated and concurrent writes non-destructive', async () => {
    await Promise.all([
      setAccountSecrets('acct-a', { imap: { password: 'a' } }),
      setAccountSecrets('acct-b', { imap: { password: 'b' } }),
      setAccountSecrets('acct-c', { imap: { password: 'c' } }),
    ]);
    await expect(getAccountSecrets('acct-a')).resolves.toEqual({ imap: { password: 'a', ...STRICT } });
    await expect(getAccountSecrets('acct-b')).resolves.toEqual({ imap: { password: 'b', ...STRICT } });
    await expect(getAccountSecrets('acct-c')).resolves.toEqual({ imap: { password: 'c', ...STRICT } });
  });

  it('refuses new persistent credentials when there is no OS key store', async () => {
    h.encAvailable = false;
    await expect(setAccountSecrets('acct-a', { imap: { password: 'pw' } })).rejects.toThrow(/Keychain|secure storage|system keyring/);
    expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
  });
});

describe('an undecodable vault', () => {
  it('THROWS on read rather than reading as empty', async () => {
    dbState.blobs.set(BLOB_KEY, Buffer.from('WAT:{}', 'utf8'));
    await expect(getAccountSecrets('acct-a')).rejects.toThrow('Unknown secure-credentials blob format');
  });

  it('THROWS when encrypted but the keychain is unavailable', async () => {
    dbState.blobs.set(BLOB_KEY, Buffer.from(`ENC1:enc(${JSON.stringify({ a: {} })})`, 'utf8'));
    h.encAvailable = false;
    await expect(getAccountSecrets('acct-a')).rejects.toThrow(
      'Credentials are encrypted but safeStorage is unavailable',
    );
  });

  // Breaks: a core DB that cannot be read (a broken addon, a locked file) reads
  // as an empty vault, and the next write — a password, or an approved
  // certificate — replaces every other account's secrets with just itself.
  it('THROWS when the core DB itself cannot be read, and refuses the write', async () => {
    await setAccountSecrets('acct-other', { imap: { password: 'precious' } });
    dbState.fail.add('blob-read');
    await expect(getAccountSecrets('acct-other')).rejects.toThrow();
    await expect(setAccountSecrets('acct-a', { imap: { password: 'new' } })).rejects.toThrow();
    dbState.fail.delete('blob-read');
    await expect(getAccountSecrets('acct-other')).resolves.toEqual({ imap: { password: 'precious', ...STRICT } });
    await expect(getAccountSecrets('acct-a')).resolves.toBeNull();
  });

  it('fails the WRITE too, so a locked keychain cannot clobber other accounts', async () => {
    const original = plainEnvelope({ 'acct-other': { imap: { password: 'precious' } } });
    dbState.blobs.set(BLOB_KEY, Buffer.concat([Buffer.from('ENC1:'), original]));
    await expect(setAccountSecrets('acct-a', { imap: { password: 'new' } })).rejects.toThrow();
    // The stored bytes are untouched.
    expect(dbState.blobs.get(BLOB_KEY)!.toString()).toContain('precious');
  });
});

// The vault's part of an account-id change (rekeyAccount). Changed deliberately
// (1.5.3 review): the change used to MOVE the entry (`rekeyAccountSecrets`, the
// canonical id's entry winning) before the mail moved, so a change that stopped
// halfway left the old id, which the window keeps, without its password. Now
// the entry is COPIED, the old id's winning, and forgotten only once the mail
// has moved.
describe('copyAccountSecrets', () => {
  // Breaks: a change that fails after this step leaves the old id — still the
  // one in use — unable to sign in.
  it('copies the entry to the new id and keeps the old one', async () => {
    await setAccountSecrets('acct-old', { imap: { password: 'pw' } });
    await expect(copyAccountSecrets('acct-old', 'acct-new')).resolves.toBe(true);
    await expect(getAccountSecrets('acct-new')).resolves.toEqual({ imap: { password: 'pw', ...STRICT } });
    await expect(getAccountSecrets('acct-old')).resolves.toEqual({ imap: { password: 'pw', ...STRICT } });
  });

  // Breaks (idempotent re-run): a retry keeps the copy an earlier attempt left,
  // though the user saved a new password under the old id since.
  it('lets the old id\'s entry win, kind by kind, and keeps a kind only the new id has', async () => {
    await setAccountSecrets('acct-new', { imap: { password: 'stale' }, smtp: { password: 'smtp-only-new' } });
    await setAccountSecrets('acct-old', { imap: { password: 'current' } });
    await expect(copyAccountSecrets('acct-old', 'acct-new')).resolves.toBe(false);
    await expect(getAccountSecrets('acct-new')).resolves.toEqual({
      imap: { password: 'current', ...STRICT },
      smtp: { password: 'smtp-only-new', ...STRICT },
    });
  });

  // Breaks: an approved certificate is lost by the id change, so the user is
  // asked again — or a pin only the new id held is dropped.
  it('merges approved certificates, the old id\'s winning', async () => {
    const pin = { host: 'imap.office.lan', port: 993, sha256: 'AB:CD', pem: 'PEM', approvedAt: 1, subject: 's', issuer: 'i', validFrom: 'a', validTo: 'b' };
    await setAccountCertificatePin('acct-old', 'imap', pin);
    await setAccountCertificatePin('acct-new', 'imap', { ...pin, sha256: 'OLD:ER' });
    await setAccountCertificatePin('acct-new', 'smtp', { ...pin, host: 'smtp.office.lan' });
    await copyAccountSecrets('acct-old', 'acct-new');
    expect((await getAccountSecrets('acct-new'))?.certificates).toEqual({ imap: pin, smtp: { ...pin, host: 'smtp.office.lan' } });
  });

  // Breaks: an old id with nothing saved wipes what the new id holds (the
  // re-run of a change whose mail already moved).
  it('leaves the new id alone when the old id has nothing, and no-ops on missing or equal ids', async () => {
    await setAccountSecrets('acct-new', { imap: { password: 'kept' } });
    await expect(copyAccountSecrets('never-existed', 'acct-new')).resolves.toBe(false);
    await expect(copyAccountSecrets('', 'acct-new')).resolves.toBe(false);
    await expect(copyAccountSecrets('acct-old', '')).resolves.toBe(false);
    await expect(copyAccountSecrets('same', 'same')).resolves.toBe(false);
    await expect(getAccountSecrets('acct-new')).resolves.toEqual({ imap: { password: 'kept', ...STRICT } });
  });

  // Breaks (transient failure): a copy that was not stored is reported done, the
  // mail moves, and the account comes up under the new id with no password.
  it('THROWS when the vault cannot be read or written', async () => {
    await setAccountSecrets('acct-old', { imap: { password: 'pw' } });
    dbState.fail.add('blob-read');
    await expect(copyAccountSecrets('acct-old', 'acct-new')).rejects.toThrow();
    dbState.fail.delete('blob-read');
    dbState.failBlobWrite = true;
    await expect(copyAccountSecrets('acct-old', 'acct-new')).rejects.toThrow();
    dbState.failBlobWrite = false;
    await expect(getAccountSecrets('acct-new')).resolves.toBeNull();
  });
});

describe('deleteAccountSecrets / hasAccountSecrets', () => {
  it('forgets one account and leaves the others intact', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'a' } });
    await setAccountSecrets('acct-b', { imap: { password: 'b' } });
    await expect(hasAccountSecrets('acct-a')).resolves.toBe(true);

    await deleteAccountSecrets('acct-a');
    await expect(hasAccountSecrets('acct-a')).resolves.toBe(false);
    await expect(hasAccountSecrets('acct-b')).resolves.toBe(true);
  });

  it('no-ops on an empty id and on an unknown account', async () => {
    await deleteAccountSecrets('');
    await expect(deleteAccountSecrets('nobody')).resolves.toBeUndefined();
    await expect(hasAccountSecrets('')).resolves.toBe(false);
  });
});

describe('legacy secure-credentials.json migration', () => {
  it('migrates on first read and renames the file .premigrated', async () => {
    const vault = { 'acct-a': { imap: { password: 'legacy-pw' } } };
    writeFileSync(join(h.userData, LEGACY), plainEnvelope(vault));

    await expect(getAccountSecrets('acct-a')).resolves.toEqual({ imap: { password: 'legacy-pw' } });
    expect(dbState.blobs.has(BLOB_KEY)).toBe(true);
    expect(existsSync(join(h.userData, LEGACY))).toBe(false);
    expect(existsSync(join(h.userData, `${LEGACY}.premigrated`))).toBe(true);
  });

  it('migrateSecureCredsFromFile forces the migration ahead of the file cleanup', async () => {
    writeFileSync(join(h.userData, LEGACY), plainEnvelope({ 'acct-a': { imap: { password: 'x' } } }));
    await migrateSecureCredsFromFile();
    expect(dbState.blobs.has(BLOB_KEY)).toBe(true);
  });

  it('is a no-op with no legacy file (an empty vault, not an error)', async () => {
    await expect(migrateSecureCredsFromFile()).resolves.toBeUndefined();
    expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
  });

  it('propagates a real read error instead of caching an empty vault', async () => {
    mkdirSync(join(h.userData, LEGACY)); // EISDIR
    await expect(getAccountSecrets('acct-a')).rejects.toThrow();
  });

  it('propagates undecodable legacy bytes (never clobbers them)', async () => {
    writeFileSync(join(h.userData, LEGACY), Buffer.from('WAT:{}', 'utf8'));
    await expect(getAccountSecrets('acct-a')).rejects.toThrow('Unknown secure-credentials blob format');
    expect(existsSync(join(h.userData, LEGACY))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the original file when the .premigrated rename fails',
    async () => {
      writeFileSync(join(h.userData, LEGACY), plainEnvelope({ 'acct-a': { imap: { password: 'pw' } } }));
      chmodSync(h.userData, 0o500);
      try {
        await expect(getAccountSecrets('acct-a')).resolves.toEqual({ imap: { password: 'pw' } });
        expect(existsSync(join(h.userData, LEGACY))).toBe(true);
      } finally {
        chmodSync(h.userData, 0o700);
      }
    },
  );
});

describe('legacySecureCredFilesExist', () => {
  it('is true for the file, its .premigrated rename, or a .bak sibling', () => {
    expect(legacySecureCredFilesExist()).toBe(false);
    for (const suffix of ['', '.premigrated', '.bak']) {
      writeFileSync(join(h.userData, LEGACY + suffix), 'x');
      expect(legacySecureCredFilesExist()).toBe(true);
      rmSync(join(h.userData, LEGACY + suffix));
    }
  });
});

describe('host binding on the vault entry', () => {
  // A secret is stored with the host it was saved for; main only injects it
  // there. Breaks if the host is dropped: new secrets are written unbound.
  it('stores the host alongside the secret', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw', host: 'imap.x.com' } });
    expect(await getAccountSecrets('acct-a')).toEqual({ imap: { password: 'pw', host: 'imap.x.com', ...STRICT } });
  });

  // Breaks: a call carrying only a host re-points a saved password at another server.
  it('ignores a host that arrives without a secret', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw', host: 'imap.x.com' } });
    await setAccountSecrets('acct-a', { imap: { host: 'imap.evil.example' } });
    expect((await getAccountSecrets('acct-a'))?.imap?.host).toBe('imap.x.com');
  });

  // Breaks: a legitimate password change on a new server keeps the OLD binding.
  it('re-binds when a new secret is saved with a new host', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'old', host: 'imap.x.com' } });
    await setAccountSecrets('acct-a', { imap: { password: 'new', host: 'imap.y.com' } });
    expect((await getAccountSecrets('acct-a'))?.imap).toEqual({ password: 'new', host: 'imap.y.com', ...STRICT });
  });
});

describe('bindAccountSecretHost', () => {
  // Legacy (pre-binding) entries are bound on first use.
  it('binds an unbound entry, leaving the other kind alone', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw' }, smtp: { password: 's' } });
    await bindAccountSecretHost('acct-a', 'imap', 'imap.x.com');
    expect(await getAccountSecrets('acct-a')).toEqual({ imap: { password: 'pw', host: 'imap.x.com', ...STRICT }, smtp: { password: 's', ...STRICT } });
  });

  // Breaks: a later "first use" for a different host steals an existing binding.
  it('never overwrites an existing binding, and is a no-op for missing entries', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw', host: 'imap.x.com' } });
    await bindAccountSecretHost('acct-a', 'imap', 'imap.evil.example');
    await bindAccountSecretHost('acct-missing', 'imap', 'imap.x.com');
    await bindAccountSecretHost('acct-a', 'smtp', 'smtp.x.com');
    expect(await getAccountSecrets('acct-a')).toEqual({ imap: { password: 'pw', host: 'imap.x.com', ...STRICT } });
    expect(await getAccountSecrets('acct-missing')).toBeNull();
  });
});

describe('transport binding on the vault entry', () => {
  // A saved password is only sent as loosely as the user chose when typing it
  // (vault-credentials.ts). Breaks if dropped: a new secret is written unbound
  // and its first connect — possibly from a compromised window — picks how it
  // is sent.
  //
  // Changed deliberately (certificate pinning, CASA 4.1.2): this used to store
  // `allowInsecureTLS: true` too. That switch is retired, so it is no longer
  // written — a window sending it changes nothing.
  it('stores the relaxation chosen with a secret, always as a boolean, and never the retired switch', async () => {
    await setAccountSecrets('acct-a', {
      imap: { password: 'pw', host: 'imap.x.com', allowInsecureTLS: true, allowPlaintext: true },
      smtp: { password: 's', host: 'smtp.x.com' },
    });
    expect(await getAccountSecrets('acct-a')).toEqual({
      imap: { password: 'pw', host: 'imap.x.com', allowPlaintext: true },
      smtp: { password: 's', host: 'smtp.x.com', ...STRICT },
    });
  });

  // Only a real `true` relaxes; settings round-trip through IPC as JSON.
  it('reads a truthy non-boolean as not chosen', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw', allowPlaintext: 1 } as never });
    expect((await getAccountSecrets('acct-a'))?.imap).toEqual({ password: 'pw', ...STRICT });
  });

  // THE loosening. Breaks: a window that does not know the password picks
  // "None" for it, and main sends it in cleartext.
  it('ignores relaxations that arrive without a secret', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw', host: 'imap.x.com' } });
    await setAccountSecrets('acct-a', { imap: { host: 'imap.x.com', allowPlaintext: true } });
    expect((await getAccountSecrets('acct-a'))?.imap).toEqual({ password: 'pw', host: 'imap.x.com', ...STRICT });
  });
});

// Changed deliberately (certificate pinning, CASA 4.1.2): these used to bind
// and narrow `allowInsecureTLS` alongside `allowPlaintext`. The switch is
// retired, so the plaintext relaxation is the only one left; a legacy entry's
// stored `allowInsecureTLS` is left as it is (read only to word the approval
// dialog) and never bound or narrowed.
describe('bindAccountSecretTransport', () => {
  const legacy = (vault: unknown) => dbState.blobs.set(BLOB_KEY, plainEnvelope(vault));

  // Upgrade path: entries saved before transport binding are bound on first use.
  it('fills in the relaxation a legacy entry lacks, leaving the other kind alone', async () => {
    legacy({ 'acct-a': { imap: { password: 'pw', host: 'imap.x.com' }, smtp: { password: 's' } } });
    await bindAccountSecretTransport('acct-a', 'imap', { allowPlaintext: true });
    expect(await getAccountSecrets('acct-a')).toEqual({
      imap: { password: 'pw', host: 'imap.x.com', allowPlaintext: true },
      smtp: { password: 's' },
    });
  });

  // Breaks: a later "first use" asking for more rewrites an existing choice.
  it('never changes a recorded relaxation, and is a no-op for missing entries', async () => {
    legacy({ 'acct-a': { imap: { password: 'pw', allowInsecureTLS: true, allowPlaintext: false } } });
    await bindAccountSecretTransport('acct-a', 'imap', { allowPlaintext: true });
    await bindAccountSecretTransport('acct-a', 'smtp', { allowPlaintext: true });
    await bindAccountSecretTransport('acct-missing', 'imap', { allowPlaintext: true });
    await bindAccountSecretTransport('', 'imap', { allowPlaintext: true });
    expect(await getAccountSecrets('acct-a')).toEqual({ imap: { password: 'pw', allowInsecureTLS: true, allowPlaintext: false } });
    expect(await getAccountSecrets('acct-missing')).toBeNull();
  });
});

describe('narrowAccountSecretTransport', () => {
  const none = { password: 'pw', host: 'imap.x.com', allowPlaintext: true };

  // A stricter connection worked, so the user's stricter choice becomes the
  // saved one. Breaks: switching "None" off never sticks, and a later config
  // can switch it back on for the saved password.
  it('switches off the named relaxation', async () => {
    await setAccountSecrets('acct-a', { imap: none });
    await narrowAccountSecretTransport('acct-a', 'imap', 'pw', ['allowPlaintext']);
    expect((await getAccountSecrets('acct-a'))?.imap).toEqual({ ...none, allowPlaintext: false });
  });

  // Breaks: narrowing becomes a way to loosen.
  it('never switches a relaxation on', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw' } });
    await narrowAccountSecretTransport('acct-a', 'imap', 'pw', ['allowPlaintext']);
    expect((await getAccountSecrets('acct-a'))?.imap).toEqual({ password: 'pw', ...STRICT });
  });

  // A password saved since the connect started carries its own choice.
  // Breaks: a slow connect with the old password undoes the user's new choice.
  it('leaves the entry alone once it holds a different password, and no-ops without one', async () => {
    await setAccountSecrets('acct-a', { imap: none });
    await narrowAccountSecretTransport('acct-a', 'imap', 'old-pw', ['allowPlaintext']);
    await narrowAccountSecretTransport('acct-a', 'smtp', 'pw', ['allowPlaintext']);
    await narrowAccountSecretTransport('acct-a', 'imap', '', ['allowPlaintext']);
    await narrowAccountSecretTransport('', 'imap', 'pw', ['allowPlaintext']);
    expect(await getAccountSecrets('acct-a')).toEqual({ imap: none });
  });
});

describe('approved certificates (CASA 4.1.2)', () => {
  const PIN = {
    host: 'imap.office.lan', port: 993, sha256: 'AB:CD', pem: 'PEM', approvedAt: 1,
    subject: 'CN=imap.office.lan', issuer: 'CN=imap.office.lan', validFrom: 'a', validTo: 'b',
  };

  // Breaks: an approved certificate is lost when the window re-saves the
  // password (it does after every successful typed connect), so the user is
  // asked again on every launch — or the two transports overwrite each other.
  it('stores a pin per transport, kept across password saves and next to the secrets', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw', host: 'imap.office.lan' } });
    await setAccountCertificatePin('acct-a', 'imap', PIN);
    await setAccountCertificatePin('acct-a', 'smtp', { ...PIN, host: 'smtp.office.lan', port: 465 });
    await setAccountSecrets('acct-a', { imap: { password: 'pw2', host: 'imap.office.lan' } });
    expect((await getAccountSecrets('acct-a'))?.certificates).toEqual({ imap: PIN, smtp: { ...PIN, host: 'smtp.office.lan', port: 465 } });
  });

  // THE boundary. Breaks: the window (which renders untrusted mail) writes a
  // pin through secureCreds:set and points the saved password at an attacker's
  // certificate. Only main's approval flow calls setAccountCertificatePin.
  it('never takes a pin from setAccountSecrets', async () => {
    await setAccountSecrets('acct-a', { imap: { password: 'pw', certificatePin: PIN }, certificates: { imap: PIN } } as never);
    expect(await getAccountSecrets('acct-a')).toEqual({ imap: { password: 'pw', ...STRICT } });
  });

  // Breaks: approving a certificate for a migrated account leaves the retired
  // switch in place for something to read again.
  it('drops the retired switch from the entry once a pin is approved', async () => {
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ 'acct-a': { imap: { password: 'pw', host: 'imap.office.lan', allowInsecureTLS: true, allowPlaintext: false } } }));
    await setAccountCertificatePin('acct-a', 'imap', PIN);
    expect((await getAccountSecrets('acct-a'))?.imap).toEqual({ password: 'pw', host: 'imap.office.lan', allowPlaintext: false });
  });

  // Breaks: a pin approved during a new account's first probe (no password
  // saved yet) has nowhere to live, or counts as "secrets on file".
  it('can hold a pin for an account with no saved password, which is not "secrets"', async () => {
    await setAccountCertificatePin('acct-new', 'imap', PIN);
    expect(await getAccountSecrets('acct-new')).toEqual({ certificates: { imap: PIN } });
    await expect(hasAccountSecrets('acct-new')).resolves.toBe(false);
  });

  // Breaks: Remove leaves the certificate trusted under one of the account's
  // ids, or removing one transport's pin drops the other.
  it('removes a pin under every id given, leaving the other transport and no empty shell', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN);
    await setAccountCertificatePin('acct-a', 'smtp', PIN);
    await setAccountCertificatePin('acct-legacy', 'imap', PIN);
    await expect(removeAccountCertificatePin(['acct-a', 'acct-legacy'], 'imap')).resolves.toBe(true);
    expect((await getAccountSecrets('acct-a'))?.certificates).toEqual({ smtp: PIN });
    await expect(getAccountSecrets('acct-legacy')).resolves.toBeNull();
    await expect(removeAccountCertificatePin(['acct-a'], 'imap')).resolves.toBe(false);
  });

  // Breaks: a pin outlives its account, or the account-id canonicalisation
  // leaves it behind under the old id.
  it('goes with the account on delete and on re-key', async () => {
    await setAccountCertificatePin('acct-old', 'imap', PIN);
    await copyAccountSecrets('acct-old', 'acct-new');
    await deleteAccountSecrets('acct-old');
    expect((await getAccountSecrets('acct-new'))?.certificates).toEqual({ imap: PIN });
    await deleteAccountSecrets('acct-new');
    await expect(getAccountSecrets('acct-new')).resolves.toBeNull();
  });

  // Breaks: an approval or removal against an unreadable vault "succeeds"
  // into an empty one and wipes every other account.
  it('refuses to write or remove a pin when the vault cannot be read', async () => {
    await setAccountSecrets('acct-other', { imap: { password: 'precious' } });
    dbState.fail.add('blob-read');
    await expect(setAccountCertificatePin('acct-a', 'imap', PIN)).rejects.toThrow();
    await expect(removeAccountCertificatePin(['acct-other'], 'imap')).rejects.toThrow();
    dbState.fail.delete('blob-read');
    await expect(getAccountSecrets('acct-other')).resolves.toEqual({ imap: { password: 'precious', ...STRICT } });
  });

  const at = (port: number) => ({ ...PIN, port });
  const imapPin = async () => (await getAccountSecrets('acct-a'))?.certificates?.imap;

  // Breaks: approving a certificate for a server that then does not work loses
  // the one the account connects with, or a server the user gave up on between
  // two tries stays trusted.
  it('keeps the certificate that has worked beside a new one for another server', async () => {
    // Only what was approved before counts, never what the caller says was.
    await setAccountCertificatePin('acct-a', 'imap', { ...at(993), previous: at(1) });
    expect(await imapPin()).toEqual(at(993));
    await setAccountCertificatePin('acct-a', 'imap', at(1993));
    expect(await imapPin()).toEqual({ ...at(1993), previous: at(993) });
    await setAccountCertificatePin('acct-a', 'imap', at(2993));
    expect(await imapPin()).toEqual({ ...at(2993), previous: at(993) });
    // The same server again (it renewed its certificate): nothing to keep.
    await setAccountCertificatePin('acct-a', 'imap', { ...at(993), sha256: 'NEW' });
    expect(await imapPin()).toEqual({ ...at(993), sha256: 'NEW' });
    // Another server on the same port is another server.
    await setAccountCertificatePin('acct-a', 'imap', { ...at(993), host: 'mail.office.lan' });
    expect((await imapPin())?.previous).toMatchObject({ host: 'imap.office.lan', sha256: 'NEW' });
  });

  // Breaks: the wrong one of the two is dropped: the account's own server is
  // refused at the next connect, or one it has left stays trusted.
  it.each([
    ['the new settings worked', 1993, true, at(1993)],
    ['the new settings failed', 1993, false, at(993)],
    ['the account connected with its own again', 993, true, at(993)],
    ['its own failed, which says nothing about the new ones', 993, false, { ...at(1993), previous: at(993) }],
    ['a third server is of no concern', 143, true, { ...at(1993), previous: at(993) }],
  ])('settles which one stays: %s', async (_name, port, worked, kept) => {
    await setAccountCertificatePin('acct-a', 'smtp', at(465));
    await setAccountCertificatePin('acct-a', 'imap', at(993));
    await setAccountCertificatePin('acct-a', 'imap', at(1993));
    await settleCertificatePin('acct-a', 'imap', { host: PIN.host, port }, worked);
    expect((await getAccountSecrets('acct-a'))?.certificates).toEqual({ imap: kept, smtp: at(465) });
  });

  // Breaks: every connect rewrites the whole vault, or an unreadable vault is
  // taken for one without certificates and overwritten.
  it('writes nothing when there is only one, and refuses while the vault cannot be read', async () => {
    await setAccountCertificatePin('acct-a', 'imap', at(993));
    dbState.failBlobWrite = true;
    await expect(settleCertificatePin('acct-a', 'imap', at(993), true)).resolves.toBeUndefined();
    await expect(settleCertificatePin('acct-none', 'imap', at(993), true)).resolves.toBeUndefined();
    dbState.failBlobWrite = false;
    await setAccountCertificatePin('acct-a', 'imap', at(1993));
    dbState.fail.add('blob-read');
    await expect(settleCertificatePin('acct-a', 'imap', at(1993), true)).rejects.toThrow();
    dbState.fail.delete('blob-read');
    expect(await imapPin()).toEqual({ ...at(1993), previous: at(993) });
  });

  // Breaks: a pin is written under no account at all.
  it('refuses a pin with no account id', async () => {
    await expect(setAccountCertificatePin('', 'imap', PIN)).rejects.toThrow();
  });
});

describe('Linux without a system keyring (basic_text)', () => {
  // Chromium's basic_text backend "encrypts" with a key published in its
  // source, and isEncryptionAvailable() still says true. Breaks if reported as
  // encrypted: the user is never warned that saved mailbox passwords are readable by anyone
  // who copies the profile (CASA M-1).
  it('reports storage as NOT secure on basic_text', () => asPlatform('linux', () => {
    h.backend = 'basic_text';
    expect(isSecureStorageAvailable()).toBe(false);
    h.backend = 'kwallet5';
    expect(isSecureStorageAvailable()).toBe(true);
  }));
});

/**
 * CASA 6.7.1 (independent review, 2026-12): opening the credential vault left
 * no trace in app.log. Breaks if a run that opens the vault does not say so
 * once, says so on every connect, names the wrong protection, records an open
 * that was refused, or writes anything it holds. A fresh module per test: the
 * once-per-run memory is module state.
 */
describe('what opening the vault writes to the log', () => {
  const fresh = async () => {
    vi.resetModules();
    const db = await import('../../../../electron/services/__testing__/fake-core-db');
    const store = await import('../../../../electron/services/secure-credential-store');
    db.resetFakeCoreDb();
    return { db, store };
  };
  const unsealLines = () => h.logs.filter((line) => line.includes('[SecretAccess]'));

  it('records the first open of a run once, with its protection, never a secret or an account', async () => {
    const { store } = await fresh();
    await store.setAccountSecrets('acct-SENTINEL-user-example-com', { imap: { password: 'SENTINEL-PW', host: 'imap.example.com' } });
    for (let i = 0; i < 5; i++) await store.getAccountSecrets('acct-SENTINEL-user-example-com');
    await store.hasAccountSecrets('acct-other');
    expect(unsealLines()).toEqual(['INFO [SecretAccess] Opened the credential vault (first time this run): protection=os-key-store']);
    expect(h.logs.join('\n')).not.toContain('SENTINEL');
  });

  // The recovery fallback is named for what it is.
  it('names a marked-plaintext vault as such', async () => {
    const { db, store } = await fresh();
    db.state.blobs.set(BLOB_KEY, plainEnvelope({ 'acct-a': { imap: { password: 'SENTINEL-PW' } } }));
    await expect(store.getAccountSecrets('acct-a')).resolves.toMatchObject({ imap: { password: 'SENTINEL-PW' } });
    expect(unsealLines()).toEqual(['INFO [SecretAccess] Opened the credential vault (first time this run): protection=marked-plaintext']);
    expect(h.logs.join('\n')).not.toContain('SENTINEL');
  });

  // A locked keychain is a refusal, not an open: the first SUCCESSFUL open is the one recorded.
  it('records nothing while the vault cannot be opened, then the first open that works', async () => {
    const { db, store } = await fresh();
    db.state.blobs.set(BLOB_KEY, Buffer.from(`ENC1:${process.platform === 'linux' ? 'v11' : ''}enc({"acct-a":{}})`, 'utf8'));
    h.encAvailable = false;
    await expect(store.getAccountSecrets('acct-a')).rejects.toThrow('Credentials are encrypted but safeStorage is unavailable');
    expect(unsealLines()).toEqual([]);
    h.encAvailable = true;
    await expect(store.getAccountSecrets('acct-a')).resolves.toEqual({});
    expect(unsealLines()).toEqual(['INFO [SecretAccess] Opened the credential vault (first time this run): protection=os-key-store']);
  });

  // No vault yet (a fresh install): nothing was unsealed, nothing is recorded.
  it('records nothing when there is no vault to open', async () => {
    const { store } = await fresh();
    await expect(store.getAccountSecrets('acct-a')).resolves.toBeNull();
    expect(unsealLines()).toEqual([]);
  });
});
