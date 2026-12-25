import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { format } from 'util';

import { isUserFacingError } from '@sarvinbox/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';


/**
 * AI provider API-key vault. Same envelope rules as the mail credential vault
 * (ENC1 with a keychain, clearly-marked PLAIN1 without), read-modify-write
 * serialised through the write queue, and an empty key DELETES the entry rather
 * than persisting a blank string.
 */

const h = vi.hoisted(() => ({
  userData: '',
  encAvailable: true,
  backend: 'gnome_libsecret',
  /** Every logger call's arguments, as the console would receive them. */
  logs: [] as unknown[][],
}));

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

// Like the real one, `setBlob` only logs a write that failed (`writeBlob` throws).
vi.mock('../../../../electron/services/core-db', async () => {
  const fake = await import('../../../../electron/services/__testing__/fake-core-db');
  return { ...fake, setBlob: (key: string, data: Buffer) => { try { fake.setBlob(key, data); } catch { /* logged */ } } };
});

vi.mock('@sarvinbox/core', async (orig) => {
  const record = (...args: unknown[]) => { h.logs.push(args); };
  return {
    ...(await orig<typeof import('@sarvinbox/core')>()),
    createLogger: () => ({ info: record, warn: record, error: record, debug: record, trace: record }),
  };
});

import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import {
  deleteAiSecret,
  getAllAiSecrets,
  listAiSecretIds,
  pinAiSecretOrigin,
  resolveAiKey,
  revertAiSecret,
  isSecureStorageAvailable,
  setAiSecret,
} from '../../../../electron/services/ai-secret-store';
import { asPlatform } from '../../../helpers/as-platform';

const BLOB_KEY = 'ai-secrets';
const LEGACY = 'ai-secrets.json';

const plainEnvelope = (value: unknown): Buffer => Buffer.from(`PLAIN1:${JSON.stringify(value)}`, 'utf8');

// Changed deliberately (CASA revalidation): a key is always saved for an
// address now (`setAiSecret` refuses one without), so the tests that save a key
// to exercise something else give it the address the renderer would send.
const OPENAI_URL = 'https://api.openai.com/v1';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta';

beforeAll(() => { h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-aisecrets-')); });

beforeEach(() => {
  resetFakeCoreDb();
  h.encAvailable = true;
  h.backend = 'gnome_libsecret';
  h.logs = [];
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});

afterAll(() => { rmSync(h.userData, { recursive: true, force: true }); });

describe('isSecureStorageAvailable', () => {
  it('mirrors safeStorage', () => {
    expect(isSecureStorageAvailable()).toBe(true);
    h.encAvailable = false;
    expect(isSecureStorageAvailable()).toBe(false);
  });
});

describe('setAiSecret', () => {
  it('stores a key inside the encrypted envelope', async () => {
    await setAiSecret('openai', 'sk-123', OPENAI_URL);
    expect(dbState.blobs.get(BLOB_KEY)!.subarray(0, 5).toString()).toBe('ENC1:');
    await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-123' });
  });

  it('replaces one provider key without touching the others', async () => {
    await setAiSecret('openai', 'sk-1', OPENAI_URL);
    await setAiSecret('gemini', 'gm-1', OPENAI_URL);
    await setAiSecret('openai', 'sk-2', OPENAI_URL);
    await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-2', gemini: 'gm-1' });
  });

  it('an EMPTY key deletes the entry (never persists a blank)', async () => {
    await setAiSecret('openai', 'sk-1', OPENAI_URL);
    await setAiSecret('openai', '');
    await expect(getAllAiSecrets()).resolves.toEqual({});
  });

  it('no-ops without a provider id', async () => {
    await setAiSecret('', 'sk-1', OPENAI_URL);
    expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
  });

  it('concurrent writes do not clobber each other', async () => {
    await Promise.all([
      setAiSecret('openai', 'a', OPENAI_URL),
      setAiSecret('gemini', 'b', OPENAI_URL),
      setAiSecret('custom', 'c', OPENAI_URL),
    ]);
    await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'a', gemini: 'b', custom: 'c' });
  });

  it('refuses new persistent AI keys without an OS key store', async () => {
    h.encAvailable = false;
    await expect(setAiSecret('openai', 'sk-1', OPENAI_URL)).rejects.toThrow(/Keychain|secure storage|system keyring/);
    expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
  });
});

describe('deleteAiSecret', () => {
  it('forgets one provider and keeps the rest', async () => {
    await setAiSecret('openai', 'sk-1', OPENAI_URL);
    await setAiSecret('gemini', 'gm-1', OPENAI_URL);
    await deleteAiSecret('openai');
    await expect(getAllAiSecrets()).resolves.toEqual({ gemini: 'gm-1' });
  });

  // Changed deliberately: delete now returns the id of its write (for undo),
  // so this asserts the vault is untouched rather than an undefined result.
  it('no-ops on an empty id and on an unknown provider', async () => {
    await setAiSecret('openai', 'sk-1', OPENAI_URL);
    await expect(deleteAiSecret('')).resolves.toBeUndefined();
    await deleteAiSecret('nope');
    await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-1' });
  });
});

describe('getAllAiSecrets', () => {
  it('is empty on a fresh install', async () => {
    await expect(getAllAiSecrets()).resolves.toEqual({});
  });

  it('degrades an undecodable blob to EMPTY (keys are re-enterable, unlike mail creds)', async () => {
    dbState.blobs.set(BLOB_KEY, Buffer.from('WAT:{}', 'utf8'));
    await expect(getAllAiSecrets()).resolves.toEqual({});
  });

  it('degrades to empty when encrypted but the keychain is unavailable', async () => {
    dbState.blobs.set(BLOB_KEY, Buffer.from(`ENC1:enc(${JSON.stringify({ openai: 'sk' })})`, 'utf8'));
    h.encAvailable = false;
    await expect(getAllAiSecrets()).resolves.toEqual({});
  });
});

describe('legacy ai-secrets.json migration', () => {
  it('seeds the blob with the exact bytes, then renames the file aside', async () => {
    const bytes = plainEnvelope({ openai: 'sk-legacy' });
    writeFileSync(join(h.userData, LEGACY), bytes);
    await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-legacy' });
    expect(dbState.blobs.get(BLOB_KEY)).toEqual(bytes);
    expect(existsSync(join(h.userData, LEGACY))).toBe(false);
    expect(existsSync(join(h.userData, `${LEGACY}.premigrated`))).toBe(true);
  });

  // Breaks: a database that could not take the keys loses them: the file they came from is
  // set aside and cleaned up although nothing else holds them.
  it('keeps the file, and uses its keys, until the database took them', async () => {
    writeFileSync(join(h.userData, LEGACY), plainEnvelope({ openai: 'sk-legacy' }));
    dbState.failBlobWrite = true;
    await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-legacy' });
    expect(existsSync(join(h.userData, LEGACY))).toBe(true);
    dbState.failBlobWrite = false;
    await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-legacy' });
    expect(existsSync(join(h.userData, LEGACY))).toBe(false);
  });

  it('degrades to empty for undecodable legacy bytes, leaving the file alone', async () => {
    writeFileSync(join(h.userData, LEGACY), Buffer.from('WAT:{}', 'utf8'));
    await expect(getAllAiSecrets()).resolves.toEqual({});
    expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
    expect(existsSync(join(h.userData, LEGACY))).toBe(true);
  });

  it('degrades to empty on a real read error (not just ENOENT)', async () => {
    mkdirSync(join(h.userData, LEGACY)); // EISDIR
    await expect(getAllAiSecrets()).resolves.toEqual({});
  });

  /**
   * Handing a key OUT (`resolveAiKey`) must tell "this
   * install's legacy file cannot be opened right now" from "no key saved".
   * Breaks: an install still holding the pre-core-DB `ai-secrets.json` reads
   * as 'none' while the keychain is locked, and the provider request — with
   * the mail in it — goes out unauthenticated instead of being refused.
   */
  describe('a legacy file that cannot be opened right now', () => {
    const lockedLegacy = () => writeFileSync(join(h.userData, LEGACY), Buffer.from(`ENC1:enc(${JSON.stringify({ openai: { key: 'sk-legacy', origin: 'https://api.openai.com' } })})`, 'utf8'));

    it('makes resolveAiKey throw (the caller refuses) while the keychain is locked, never answer none', async () => {
      lockedLegacy();
      h.encAvailable = false;
      await expect(resolveAiKey('openai', OPENAI_URL, 'openai')).rejects.toThrow();
      // Nothing migrated, nothing renamed: the keys are still there for later.
      expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
      expect(existsSync(join(h.userData, LEGACY))).toBe(true);
    });

    // Transient: the same file opens once the keychain does (re-run).
    it('finds the key once the keychain unlocks', async () => {
      lockedLegacy();
      h.encAvailable = false;
      await expect(resolveAiKey('openai', OPENAI_URL, 'openai')).rejects.toThrow();
      h.encAvailable = true;
      await expect(resolveAiKey('openai', OPENAI_URL, 'openai')).resolves.toEqual({ status: 'found', key: 'sk-legacy' });
      expect(existsSync(join(h.userData, `${LEGACY}.premigrated`))).toBe(true);
    });

    it('makes resolveAiKey throw on a read error other than "no file"', async () => {
      mkdirSync(join(h.userData, LEGACY)); // EISDIR
      await expect(resolveAiKey('openai', OPENAI_URL, 'openai')).rejects.toThrow();
    });

    // No file at all is still "no key" (a keyless local server keeps working).
    it('still answers none with no blob and no file', async () => {
      await expect(resolveAiKey('openai', OPENAI_URL, 'openai')).resolves.toEqual({ status: 'none' });
    });

    // The write-side sibling. Breaks: saving another provider's key while the
    // legacy file is locked writes a blob holding only the new key, which then
    // shadows (and lets the cleanup delete) every key in the file.
    it('refuses a write rather than shadow the locked file\'s keys', async () => {
      lockedLegacy();
      h.encAvailable = false;
      const refusal = await setAiSecret('gemini', '', GEMINI_URL).catch((error: unknown) => error);
      expect(isUserFacingError(refusal)).toBe(true);
      expect(dbState.blobs.has(BLOB_KEY)).toBe(false);
      h.encAvailable = true;
      await setAiSecret('gemini', 'gm-1', GEMINI_URL);
      await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-legacy', gemini: 'gm-1' });
    });
  });

  it.skipIf(process.platform === 'win32')(
    'still migrates when the rename fails',
    async () => {
      writeFileSync(join(h.userData, LEGACY), plainEnvelope({ openai: 'sk-legacy' }));
      chmodSync(h.userData, 0o500);
      try {
        await expect(getAllAiSecrets()).resolves.toEqual({ openai: 'sk-legacy' });
        expect(existsSync(join(h.userData, LEGACY))).toBe(true);
      } finally {
        chmodSync(h.userData, 0o700);
      }
    },
  );
});

describe('origin binding', () => {
  // A key is bound to the endpoint it was saved for; main only ever attaches
  // it to requests on that origin. The URL and provider id come from the
  // renderer, which also renders untrusted email HTML.
  it('returns the key only for the origin it was saved for', async () => {
    await setAiSecret('p1', 'sk-1', 'https://api.openai.com/v1');
    await expect(resolveAiKey('p1', 'https://api.openai.com/v1/chat/completions')).resolves.toEqual({ status: 'found', key: 'sk-1' });
    // THE leak. Breaks: the user's OpenAI key is sent to a renderer-chosen server.
    await expect(resolveAiKey('p1', 'https://evil.example/v1/chat/completions')).resolves.toEqual({
      status: 'origin-mismatch', boundOrigin: 'https://api.openai.com',
    });
    // Changed deliberately (CASA I-7): plain HTTP to another computer is now
    // refused outright by the shared transport rule, before any binding check,
    // so it reads as 'none' rather than an origin mismatch. Still no key.
    await expect(resolveAiKey('p1', 'http://api.openai.com/v1')).resolves.toEqual({ status: 'none' });
    await expect(resolveAiKey('p1', 'https://api.openai.com:8443/v1')).resolves.toMatchObject({ status: 'origin-mismatch' });
    // Scheme is still part of the origin where plain HTTP is allowed (this computer).
    await setAiSecret('local', 'sk-local', 'https://localhost:8443/v1');
    await expect(resolveAiKey('local', 'http://localhost:8443/v1')).resolves.toMatchObject({ status: 'origin-mismatch' });
  });

  // CASA I-7. Breaks: a key typed for a plain-HTTP address on another computer
  // is saved UNBOUND (the transport rule gives it no origin) and then binds to
  // whichever address first asks for it.
  it('refuses to save a key for an address main may not call', async () => {
    await expect(setAiSecret('p1', 'sk-1', 'http://models.lan.example/v1')).rejects.toThrow(/^AI provider address must use HTTPS/);
    await expect(setAiSecret('p2', 'sk-2', 'https://user:pw@models.example/v1')).rejects.toThrow(/username or password/);
    await expect(getAllAiSecrets()).resolves.toEqual({});
    // Deleting (an empty key) is never refused: it sends nothing anywhere.
    await expect(setAiSecret('p1', '', 'http://models.lan.example/v1')).resolves.toEqual(expect.any(Number));
  });

  // Breaks: a local model server with a saved key stops working.
  it('binds a key for a model server on this computer and returns it there', async () => {
    await setAiSecret('ollama', 'sk-local', 'http://localhost:11434/v1');
    await expect(resolveAiKey('ollama', 'http://localhost:11434/v1/chat/completions')).resolves.toEqual({ status: 'found', key: 'sk-local' });
    await expect(resolveAiKey('ollama', 'http://127.0.0.1:11434/v1')).resolves.toMatchObject({ status: 'origin-mismatch' });
  });

  // An unbound (older) key is never handed out for a refused address.
  it('does not hand out a pre-binding key for a plain-HTTP address on another computer', async () => {
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ legacy: 'sk-old' }));
    await expect(resolveAiKey('legacy', 'http://models.lan.example/v1')).resolves.toEqual({ status: 'none' });
  });

  // CASA I-7 review. A key saved for a LAN server before keys were bound can
  // no longer bind itself by use (its address is refused), so main pins it to
  // that address when it refuses the provider. Breaks: the key stays unbound
  // and goes to the first HTTPS address a compromised renderer names.
  it('pins a pre-binding key to its refused address, so no other address gets it', async () => {
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ legacy: 'sk-old' }));
    await pinAiSecretOrigin('legacy', 'http://models.lan.example:8000/v1');
    await expect(resolveAiKey('legacy', 'https://attacker.example/v1/chat/completions')).resolves.toEqual({
      status: 'origin-mismatch', boundOrigin: 'http://models.lan.example:8000',
    });
    await expect(resolveAiKey('legacy', 'http://models.lan.example:8000/v1')).resolves.toEqual({ status: 'none' });
    // The key itself is kept: the user re-enters it for an HTTPS address.
    await expect(getAllAiSecrets()).resolves.toEqual({ legacy: 'sk-old' });
  });

  // Breaks: pinning re-binds a key the user saved for another address.
  it('leaves a bound key, a missing key and an unparseable address alone', async () => {
    await setAiSecret('p1', 'sk-1', 'https://api.openai.com/v1');
    await pinAiSecretOrigin('p1', 'http://models.lan.example/v1');
    await expect(resolveAiKey('p1', 'https://api.openai.com/v1')).resolves.toEqual({ status: 'found', key: 'sk-1' });
    await pinAiSecretOrigin('nobody', 'http://models.lan.example/v1');
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'sk-1' });
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ legacy: 'sk-old' }));
    await pinAiSecretOrigin('legacy', 'not a url');
    await pinAiSecretOrigin('legacy', 'file:///etc/passwd');
    // Still unbound: binds on its first use at its provider's own address, as
    // any older key does.
    await expect(resolveAiKey('legacy', 'https://api.openai.com/v1', 'openai')).resolves.toEqual({ status: 'found', key: 'sk-old' });
  });

  // CASA revalidation GAP-1. `https://u:p@host` has the origin `https://host`,
  // an address main does call. Breaks: an unbound key is pinned to an address
  // a compromised window chose, and the proxy then sends it there.
  it('does not pin a pre-binding key to an address with a username or password in it', async () => {
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ legacy: 'sk-old' }));
    await pinAiSecretOrigin('legacy', 'https://user:pw@attacker.example/v1');
    await pinAiSecretOrigin('legacy', 'https://user@attacker.example/v1');
    await expect(resolveAiKey('legacy', 'https://attacker.example/v1/chat/completions')).resolves.toEqual({ status: 'reentry-required' });
    // Still unbound, so it still binds only at its provider's own address.
    await expect(resolveAiKey('legacy', 'https://api.openai.com/v1', 'openai')).resolves.toEqual({ status: 'found', key: 'sk-old' });
  });

  // Fail closed (CLAUDE.md: an unreadable store and an empty store are opposite
  // facts). Breaks: a locked keychain reads as "no key", and a caller sends the
  // request — with the mail in it — without the key.
  it('throws, rather than answering none, while the saved keys cannot be read', async () => {
    await setAiSecret('p1', 'sk-1', OPENAI_URL);
    h.encAvailable = false;
    await expect(resolveAiKey('p1', OPENAI_URL, 'openai')).rejects.toThrow();
    h.encAvailable = true;
    await expect(resolveAiKey('p1', OPENAI_URL, 'openai')).resolves.toEqual({ status: 'found', key: 'sk-1' });
    dbState.fail.add('blob-read');
    await expect(resolveAiKey('p1', OPENAI_URL, 'openai')).rejects.toThrow();
    dbState.fail.delete('blob-read');
  });

  it('is none for an unknown provider, a missing id, or a URL that is not one', async () => {
    await setAiSecret('p1', 'sk-1', 'https://api.openai.com/v1');
    await expect(resolveAiKey('p2', 'https://api.openai.com/v1')).resolves.toEqual({ status: 'none' });
    await expect(resolveAiKey('', 'https://api.openai.com/v1')).resolves.toEqual({ status: 'none' });
    await expect(resolveAiKey('p1', 'file:///etc/passwd')).resolves.toEqual({ status: 'none' });
    await expect(resolveAiKey('p1', undefined)).resolves.toEqual({ status: 'none' });
  });

  // Upgrade path. Breaks: every OpenAI or Gemini key saved before binding
  // stops working, though it is asked for at its provider's own address.
  // Changed deliberately (CASA revalidation): it binds there and nowhere else.
  it("binds a pre-binding (bare string) key on first use at its provider's own address", async () => {
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ legacy: 'sk-old', gem: 'gm-old' }));
    await expect(resolveAiKey('legacy', 'https://api.openai.com/v1/models', 'openai')).resolves.toEqual({ status: 'found', key: 'sk-old' });
    await expect(resolveAiKey('legacy', 'https://evil.example/v1', 'openai')).resolves.toMatchObject({ status: 'origin-mismatch' });
    await expect(resolveAiKey('gem', `${GEMINI_URL}/models`, 'gemini')).resolves.toEqual({ status: 'found', key: 'gm-old' });
    await expect(getAllAiSecrets()).resolves.toEqual({ legacy: 'sk-old', gem: 'gm-old' });
  });

  // CASA revalidation, THE leak. Breaks: a key saved before binding goes to
  // the first address a request names, so a compromised renderer that asks
  // first gets the user's key sent to a server of its own.
  it("refuses a pre-binding key at any address but its provider's own, and leaves it unbound", async () => {
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ legacy: 'sk-old', unbound: { key: 'sk-obj' } }));
    await expect(resolveAiKey('legacy', 'https://attacker.example/v1/chat/completions', 'openai')).resolves.toEqual({ status: 'reentry-required' });
    // A request may claim any type: it can only pick a vendor's own endpoint.
    await expect(resolveAiKey('legacy', 'https://attacker.example/v1', 'custom')).resolves.toEqual({ status: 'reentry-required' });
    await expect(resolveAiKey('legacy', 'https://attacker.example/v1')).resolves.toEqual({ status: 'reentry-required' });
    await expect(resolveAiKey('legacy', 'https://attacker.example/v1', 'constructor')).resolves.toEqual({ status: 'reentry-required' });
    // Gemini's address does not take a key asked for as OpenAI's, nor the reverse.
    await expect(resolveAiKey('legacy', OPENAI_URL, 'gemini')).resolves.toEqual({ status: 'reentry-required' });
    // An entry object with no origin is unbound too.
    await expect(resolveAiKey('unbound', 'https://attacker.example/v1', 'openai')).resolves.toEqual({ status: 'reentry-required' });
    // Not bound by any of that: its own address still takes it.
    await expect(resolveAiKey('legacy', OPENAI_URL, 'openai')).resolves.toEqual({ status: 'found', key: 'sk-old' });
    expect(h.logs.map((args) => format(...args)).filter((line) => line.includes('refused the unbound saved key'))).toHaveLength(6);
  });

  // Breaks: a custom or local provider whose key was saved before binding
  // stays usable at an address nothing vouches for, or is silently dropped
  // rather than kept for the user to re-enter.
  it('asks for a pre-binding key of a provider with no published address to be entered again', async () => {
    dbState.blobs.set(BLOB_KEY, plainEnvelope({ ollama: 'sk-local', groq: 'gq-old' }));
    await expect(resolveAiKey('ollama', 'http://localhost:11434/v1/chat/completions', 'custom')).resolves.toEqual({ status: 'reentry-required' });
    await expect(resolveAiKey('groq', 'https://api.groq.com/openai/v1', 'custom')).resolves.toEqual({ status: 'reentry-required' });
    await expect(getAllAiSecrets()).resolves.toEqual({ ollama: 'sk-local', groq: 'gq-old' });
    // Entering it again binds it to the address it is entered for.
    await setAiSecret('ollama', 'sk-local', 'http://localhost:11434/v1');
    await expect(resolveAiKey('ollama', 'http://localhost:11434/v1/chat/completions', 'custom')).resolves.toEqual({ status: 'found', key: 'sk-local' });
  });

  // CASA revalidation. Breaks: `aiSecrets:set` without an address saves the
  // key unbound, and it binds to whichever address first asks for it.
  it('refuses to save a key without an address it can be bound to', async () => {
    await expect(setAiSecret('p1', 'sk-1')).rejects.toThrow(/^AI provider address is missing/);
    await expect(setAiSecret('p1', 'sk-1', '')).rejects.toThrow(/^AI provider address is missing/);
    await expect(setAiSecret('p1', 'sk-1', 'not a url')).rejects.toThrow(/^AI provider address is missing/);
    await expect(getAllAiSecrets()).resolves.toEqual({});
    // A saved key is never unbound, so it cannot be bound by use elsewhere.
    await setAiSecret('p1', 'sk-1', GEMINI_URL);
    await expect(resolveAiKey('p1', OPENAI_URL, 'openai')).resolves.toEqual({ status: 'origin-mismatch', boundOrigin: 'https://generativelanguage.googleapis.com' });
    // Deleting needs no address.
    await expect(setAiSecret('p1', '')).resolves.toEqual(expect.any(Number));
    await expect(getAllAiSecrets()).resolves.toEqual({});
  });

  // The renderer saves a key and immediately pushes a config naming it.
  // Breaks: the push races the write and the pipeline starts with no key.
  it('sees a key whose write was queued just before the lookup', async () => {
    const write = setAiSecret('p1', 'sk-1', 'https://api.openai.com/v1');
    const lookup = resolveAiKey('p1', 'https://api.openai.com/v1');
    await write;
    await expect(lookup).resolves.toEqual({ status: 'found', key: 'sk-1' });
  });

  it('lists only the ids that have a key — never the keys', async () => {
    await setAiSecret('p1', 'sk-1', 'https://api.openai.com/v1');
    await setAiSecret('p2', 'gm-1', 'https://generativelanguage.googleapis.com/v1beta');
    await expect(listAiSecretIds()).resolves.toEqual(['p1', 'p2']);
  });
});

describe('writes while the keychain is unavailable', () => {
  // A transient keychain outage must not become permanent key loss. Breaks:
  // the empty degraded read is written back over every saved key.
  it('refuses to write over an encrypted vault it cannot read right now', async () => {
    await setAiSecret('p1', 'sk-1', 'https://api.openai.com/v1');
    const before = dbState.blobs.get(BLOB_KEY);
    h.encAvailable = false;
    await expect(setAiSecret('p2', 'sk-2', OPENAI_URL)).rejects.toThrow(/cannot be read right now/);
    await expect(deleteAiSecret('p1')).rejects.toThrow(/cannot be read right now/);
    expect(dbState.blobs.get(BLOB_KEY)).toEqual(before);
    h.encAvailable = true;
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'sk-1' });
  });

  // Breaks (CASA 6.5.1): a vault that decrypts to something other than JSON
  // is logged with V8's SyntaxError, which quotes the decrypted text — an API
  // key in app.log — or the refusal to write carries it to the renderer.
  it('never puts decrypted content in a log line or a refusal', async () => {
    const secret = 'S3CRET-42';
    dbState.blobs.set(BLOB_KEY, Buffer.from(`ENC1:enc(${secret} {"openai":"sk"})`, 'utf8'));
    await expect(getAllAiSecrets()).resolves.toEqual({});
    const refusal = await setAiSecret('p2', 'sk-2', OPENAI_URL).catch((error: Error) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(/cannot be read right now/);
    // CASA 6.2.1: fixed words for the window (a UserFacingError), no envelope error text.
    expect(isUserFacingError(refusal)).toBe(true);
    expect(`${(refusal as Error).message}\n${(refusal as Error).stack}`).not.toContain(secret);
    const lines = h.logs.map((args) => format(...args));
    // Changed deliberately (CASA 6.2.1): the refusal no longer carries the
    // envelope error's text, so it writes its own line, class only.
    expect(lines).toEqual([
      expect.stringContaining('blob decode failed'),
      expect.stringContaining('cannot be read right now; not overwriting them'),
    ]);
    lines.forEach((line) => expect(line).not.toContain(secret));
  });

  // An unknown format is corrupt for good; keys are re-enterable.
  it('may overwrite a blob in an unknown format', async () => {
    dbState.blobs.set(BLOB_KEY, Buffer.from('WAT:{}', 'utf8'));
    await setAiSecret('p1', 'sk-1', OPENAI_URL);
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'sk-1' });
  });
});

describe('revertAiSecret (undo one write)', () => {
  // A settings edit that fails or is cancelled after writing its key must put
  // the old key back — main does it, since the renderer never held the old
  // key. Breaks: a cancelled edit leaves the new (or no) key in place.
  it('restores the key a write replaced, and removes a key a write created', async () => {
    await setAiSecret('p1', 'old', 'https://api.openai.com/v1');
    const edit = await setAiSecret('p1', 'new', 'https://api.openai.com/v1');
    await revertAiSecret('p1', edit!);
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'old' });
    await expect(resolveAiKey('p1', 'https://api.openai.com/v1')).resolves.toEqual({ status: 'found', key: 'old' });

    const created = await setAiSecret('p2', 'fresh', OPENAI_URL);
    await revertAiSecret('p2', created!);
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'old' });
  });

  it('undoes a delete', async () => {
    await setAiSecret('p1', 'keep-me', OPENAI_URL);
    const removal = await deleteAiSecret('p1');
    await revertAiSecret('p1', removal!);
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'keep-me' });
  });

  // THE race. Breaks: undoing a stale write overwrites a newer key the user
  // saved meanwhile with an older one.
  it('is a no-op once a newer write has landed, and when repeated', async () => {
    await setAiSecret('p1', 'old', OPENAI_URL);
    const stale = await setAiSecret('p1', 'stale-edit', OPENAI_URL);
    await setAiSecret('p1', 'newer', OPENAI_URL);
    await revertAiSecret('p1', stale!);
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'newer' });

    const latest = await setAiSecret('p1', 'latest', OPENAI_URL);
    await revertAiSecret('p1', latest!);
    await revertAiSecret('p1', latest!);
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'newer' });
  });

  it('ignores unknown providers and write ids', async () => {
    await setAiSecret('p1', 'k', OPENAI_URL);
    await revertAiSecret('nope', 1);
    await revertAiSecret('p1', 999_999);
    await revertAiSecret('', 1);
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'k' });
  });
});

describe('a store that does not take the key', () => {
  // Breaks: the window is told the key was saved, deletes its own copy, and the key is
  // gone at the next launch.
  it('reports a write that failed, and keeps the keys it had', async () => {
    await setAiSecret('p1', 'old', OPENAI_URL);
    dbState.failBlobWrite = true;
    await expect(setAiSecret('p1', 'new', OPENAI_URL)).rejects.toThrow();
    dbState.failBlobWrite = false;
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'old' });
  });

  // Breaks: while the database cannot be read, saving one key replaces all the others.
  it('refuses to write while the saved keys cannot be read', async () => {
    await setAiSecret('p1', 'old', OPENAI_URL);
    dbState.fail.add('blob-read');
    await expect(setAiSecret('p2', 'new', OPENAI_URL)).rejects.toSatisfy(isUserFacingError);
    dbState.fail.clear();
    await expect(getAllAiSecrets()).resolves.toEqual({ p1: 'old' });
  });
});

describe('Linux without a system keyring (basic_text)', () => {
  // Chromium's basic_text backend "encrypts" with a key published in its
  // source, and isEncryptionAvailable() still says true. Breaks if reported as
  // encrypted: the user is never warned that saved AI keys are readable by anyone
  // who copies the profile (CASA M-1).
  it('reports storage as NOT secure on basic_text', () => asPlatform('linux', () => {
    h.backend = 'basic_text';
    expect(isSecureStorageAvailable()).toBe(false);
    h.backend = 'kwallet5';
    expect(isSecureStorageAvailable()).toBe(true);
  }));
});
