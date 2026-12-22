import { isUserFacingError } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The one at-rest envelope behind every main-process secret store (credential
 * vault, AI keys, DB key, OAuth tokens, last-good IMAP config, pipeline AI
 * config). What breaks if this file fails: an existing user's stored secrets
 * stop opening after the update (the bytes changed); a locked keychain reads
 * as an EMPTY store, which the next write then persists over every secret; or
 * plaintext is written while encryption was available.
 */

const h = vi.hoisted(() => ({ available: true, backend: 'gnome_libsecret', encryptsWeakly: false }));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => h.available,
    getSelectedStorageBackend: () => h.backend,
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? h.encryptsWeakly ? 'v10' : 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => {
      const m = /^(?:v10|v11)?enc\((.*)\)$/s.exec(b.toString('utf8'));
      if (!m) throw new Error('cannot decrypt');
      return m[1];
    },
  },
}));

import { FAILURE_CODES } from '../../../../../../packages/core/src/utils/user-facing-error';
import {
  envelopeProtection,
  isEncryptedEnvelope,
  isPlaintextEnvelope,
  openJson,
  openString,
  SEALED_NOT_JSON,
  sealJson,
  sealString,
} from '../../../../electron/services/safe-storage-envelope';
import { asPlatform } from '../../../helpers/as-platform';

const errors = { locked: 'Store is encrypted but locked', unknownFormat: 'Unknown store format' };

/** Short enough that V8's JSON SyntaxError quotes it whole. */
const FAKE_SECRET = 'S3CRET-42';
/** Decrypted payloads that are not JSON, each of which V8 would quote the secret from. */
const NOT_JSON_PAYLOADS = [FAKE_SECRET, `${FAKE_SECRET} and more`, `{"apiKey": ${FAKE_SECRET}}`];

beforeEach(() => { h.available = true; h.backend = 'gnome_libsecret'; h.encryptsWeakly = false; });

describe('the bytes are exactly what the stores always wrote', () => {
  // Breaks: every existing install's secrets fail to open after the update.
  it('seals as ENC1:<ciphertext> when encryption is available', () => {
    expect(sealString('{"a":1}').toString('utf8')).toBe(`ENC1:${process.platform === 'linux' ? 'v11' : ''}enc({"a":1})`);
    expect(sealJson({ a: 1 })).toEqual(sealString('{"a":1}'));
  });

  it('refuses to create a new plaintext envelope on Linux without encryption', () => {
    h.available = false;
    expect(() => asPlatform('linux', () => sealString('hex'))).toThrow('A system keyring is required');
  });

  it('opens envelopes written by the old per-store code', () => {
    expect(openJson(Buffer.from('ENC1:enc({"k":"v"})', 'utf8'), errors)).toEqual({ k: 'v' });
    expect(openJson(Buffer.from('PLAIN1:{"k":"v"}', 'utf8'), errors)).toEqual({ k: 'v' });
    expect(openString(Buffer.from('PLAIN1:abc123', 'utf8'), errors)).toBe('abc123');
  });
});

describe('round trips', () => {
  it.each(['darwin', 'win32', 'linux'] as const)('round-trips protected JSON and strings on %s', (platform) => {
    const value = { nested: { list: [1, 'two'], unicode: 'ünïcødé ✓' } };
    asPlatform(platform, () => {
      expect(openJson(sealJson(value), errors)).toEqual(value);
      expect(openString(sealString('a'.repeat(64)), errors)).toBe('a'.repeat(64));
    });
  });

  it.each(['darwin', 'win32', 'linux'] as const)('refuses new plaintext writes on %s but still opens legacy plaintext for recovery', (platform) => {
    h.available = false;
    asPlatform(platform, () => {
      expect(() => sealString('secret')).toThrow(/Keychain is unavailable|secure storage is unavailable|system keyring is required/);
      expect(openString(Buffer.from('PLAIN1:legacy-secret'), errors)).toBe('legacy-secret');
    });
  });

  it.each(['basic_text', 'unknown'])('refuses Linux %s even if Electron reports encryption available', (backend) => {
    h.backend = backend;
    expect(() => asPlatform('linux', () => sealString('secret'))).toThrow('A system keyring is required');
  });

  it('rejects a Linux encryption operation that unexpectedly returns legacy weak v10 bytes', () => {
    h.encryptsWeakly = true;
    expect(() => asPlatform('linux', () => sealString('secret'))).toThrow('Linux secure storage did not protect this secret');
  });
});

/**
 * R4 review, finding 6. The refusals are fixed, actionable words, so every IPC
 * answer shows them as written (UserFacingError) with a code. Breaks: Gmail or
 * Sarv sign-in on Linux without a keyring (or with macOS Keychain refused)
 * answers the channel's "Sign-in could not be completed. Try again.", which no
 * retry can ever fix, and the reduced-security state is never named.
 */
describe('a refusal to save a secret is shown as written', () => {
  const refusalOf = (run: () => unknown): unknown => {
    try { run(); } catch (error) { return error; }
    throw new Error('expected a refusal');
  };

  it.each([
    ['darwin', /^macOS Keychain is unavailable\./],
    ['win32', /^Windows secure storage is unavailable\./],
    ['linux', /^A system keyring is required to save secrets securely\./],
  ] as const)('on %s it is a UserFacingError with the secure-storage code', (platform, sentence) => {
    h.available = false;
    const error = refusalOf(() => asPlatform(platform, () => sealString('secret')));
    expect(isUserFacingError(error)).toBe(true);
    expect(error).toMatchObject({ code: FAILURE_CODES.SECURE_STORAGE_UNAVAILABLE, message: expect.stringMatching(sentence) });
    // Fixed words only: nothing of the secret.
    expect(String((error as Error).message)).not.toContain('secret"');
  });

  it('the Linux weak-encryption refusal too', () => {
    h.encryptsWeakly = true;
    const error = refusalOf(() => asPlatform('linux', () => sealString(FAKE_SECRET)));
    expect(isUserFacingError(error)).toBe(true);
    expect(error).toMatchObject({ code: FAILURE_CODES.SECURE_STORAGE_UNAVAILABLE });
    expect((error as Error).message).not.toContain(FAKE_SECRET);
  });

  // A store's own "cannot open" wording is internal and stays a plain Error:
  // only the save refusal is written for the person at the screen.
  it('leaves the open-side failures as plain errors', () => {
    const sealed = sealString('secret');
    h.available = false;
    expect(isUserFacingError(refusalOf(() => openString(sealed, errors)))).toBe(false);
  });
});

describe('failures throw — never read as empty', () => {
  // A transient keychain state must not look like "no secrets": callers that
  // read-modify-write would persist the empty read over every secret.
  it('throws the store\'s own message for ENC1 while encryption is unavailable', () => {
    const sealed = sealString('secret');
    h.available = false;
    expect(() => openString(sealed, errors)).toThrow('Store is encrypted but locked');
  });

  it('throws the store\'s own message for an unknown format, including empty input', () => {
    expect(() => openString(Buffer.from('WAT:{}', 'utf8'), errors)).toThrow('Unknown store format');
    expect(() => openString(Buffer.alloc(0), errors)).toThrow('Unknown store format');
    // A prefix that merely resembles a marker is not one.
    expect(() => openString(Buffer.from('ENC1', 'utf8'), errors)).toThrow('Unknown store format');
  });

  it('surfaces a decrypt failure rather than returning garbage', () => {
    expect(() => openString(Buffer.from('ENC1:not-ciphertext', 'utf8'), errors)).toThrow('cannot decrypt');
  });

  // Breaks (CASA 6.5.1): V8's SyntaxError quotes the text it could not parse
  // ('Unexpected token 'S', "S3CRET-42" is not valid JSON'), and every store
  // logs what opening throws — so a decrypted secret lands in app.log and in
  // Sentry breadcrumbs. Nothing of the payload may be in the error at all.
  it.each([
    ['an encrypted', (payload: string) => sealString(payload)],
    ['a legacy plaintext', (payload: string) => Buffer.from(`PLAIN1:${payload}`, 'utf8')],
  ])('throws a fixed message, carrying none of the payload, for %s envelope that is not JSON', (_kind, seal) => {
    for (const payload of NOT_JSON_PAYLOADS) {
      // The leak this guards against is real: the parser's own message quotes the secret.
      expect(() => JSON.parse(payload)).toThrow(FAKE_SECRET);
      let thrown: unknown;
      try {
        openJson(seal(payload), errors);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      const error = thrown as Error & { cause?: unknown };
      expect(error.message).toBe(`${SEALED_NOT_JSON} (SyntaxError)`);
      // Not in the stack (which loggers print), and the parser's error is not kept as a cause.
      expect(error.stack ?? '').not.toContain(FAKE_SECRET);
      expect(error.cause).toBeUndefined();
    }
  });
});

describe('envelope kind', () => {
  // Callers warn when a secret had to be written as plaintext.
  it('tells the two forms apart', () => {
    const enc = sealString('x');
    h.available = false;
    const plain = Buffer.from('PLAIN1:x');
    expect([isEncryptedEnvelope(enc), isPlaintextEnvelope(enc)]).toEqual([true, false]);
    expect([isEncryptedEnvelope(plain), isPlaintextEnvelope(plain)]).toEqual([false, true]);
    expect([isEncryptedEnvelope(Buffer.from('?')), isPlaintextEnvelope(Buffer.from('?'))]).toEqual([false, false]);
  });
});

/**
 * CASA 6.7.1 (independent review, 2026-12): opening a secret store left no
 * trace in app.log. What breaks if this block fails: the line that records
 * the first opening of the credential vault or the database key in a run is
 * missing, repeats on every read, names the wrong protection (says "OS key
 * store" for the marked plaintext fallback or Linux basic_text), or carries
 * what was opened.
 */
describe('envelopeProtection', () => {
  it.each([
    ['darwin', 'ENC1:enc(x)', 'os-key-store'],
    ['win32', 'ENC1:enc(x)', 'os-key-store'],
    ['linux', 'ENC1:v11enc(x)', 'os-key-store'],
    ['linux', 'ENC1:v10enc(x)', 'os-key-store-basic-text'],
    ['linux', 'ENC1:v99enc(x)', 'os-key-store-unverified'],
    ['darwin', 'PLAIN1:x', 'marked-plaintext'],
    ['linux', 'PLAIN1:x', 'marked-plaintext'],
    ['darwin', '{"legacy":true}', 'unknown'],
  ] as const)('on %s reads %s as %s', (platform, bytes, expected) => {
    expect(asPlatform(platform, () => envelopeProtection(Buffer.from(bytes, 'utf8')))).toBe(expected);
  });
});

describe('noteFirstUnseal', () => {
  // A fresh module each time: the once-per-run memory is module state.
  const fresh = async () => {
    vi.resetModules();
    return import('../../../../electron/services/safe-storage-envelope');
  };

  it('writes one line per store per run, naming only the store and its protection', async () => {
    const { noteFirstUnseal: note } = await fresh();
    const lines: string[] = [];
    const log = { info: (message: string) => { lines.push(message); } };
    const vault = Buffer.from(`ENC1:${process.platform === 'linux' ? 'v11' : ''}enc({"acct-SENTINEL":{"imap":{"password":"SENTINEL-PW"}}})`, 'utf8');
    for (let i = 0; i < 5; i++) note(log, 'credential vault', vault);
    note(log, 'database key', Buffer.from(`PLAIN1:${'SENTINEL'.repeat(8)}`, 'utf8'));
    note(log, 'database key', Buffer.from(`PLAIN1:${'SENTINEL'.repeat(8)}`, 'utf8'));
    expect(lines).toEqual([
      '[SecretAccess] Opened the credential vault (first time this run): protection=os-key-store',
      '[SecretAccess] Opened the database key (first time this run): protection=marked-plaintext',
    ]);
  });

  // The next process (a restart) records its own first opening again.
  it('writes again in a new run', async () => {
    const lines: string[] = [];
    const log = { info: (message: string) => { lines.push(message); } };
    (await fresh()).noteFirstUnseal(log, 'credential vault', Buffer.from('PLAIN1:{}'));
    (await fresh()).noteFirstUnseal(log, 'credential vault', Buffer.from('PLAIN1:{}'));
    expect(lines).toHaveLength(2);
  });
});
