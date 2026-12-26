import { inspect } from 'node:util';

import { OutgoingMimeError, failureCause, getLogLevel, isTransientSendError, setLogLevel, setLogSink } from '@sarvinbox/core';
import {
  detectPgpMime,
  generateKeyPair,
  openPgpMime,
  PGP_FAILURE_MESSAGE,
  PGP_UNLOCK_THEN_RETRY_MESSAGE,
  parseAutocryptHeader,
  readAnyKey,
  readUnlockedPrivateKey,
  splitHeaderBody,
  type GeneratedKey,
} from '@sarvinbox/core/pgp';
import MailComposer from 'nodemailer/lib/mail-composer';
import * as openpgp from 'openpgp';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { PgpKeyringError } from '../../../../electron/services/pgp-keyring';
import { encryptDraftMime, pgpOutgoingTransform, type OutgoingKeyring } from '../../../../electron/services/pgp-outgoing';

vi.mock('electron', () => ({ safeStorage: {} }));

/**
 * The send-side OpenPGP step. What this protects, in order of how bad it is:
 * a message the user asked to encrypt leaving in plaintext (a recipient
 * without a key, a locked signing key, an openpgp failure); the Sent copy
 * encrypted without the sender's key; the Autocrypt header for someone else's
 * key; and a keyring hiccup blocking an ordinary, unencrypted send.
 */
let me: GeneratedKey;
let bob: GeneratedKey;
let raw: Buffer;

const compose = (options: Record<string, unknown>) =>
  new Promise<Buffer>((resolve, reject) =>
    new MailComposer(options).compile().build((error, message) => (error ? reject(error) : resolve(message))),
  );

beforeAll(async () => {
  [me, bob] = await Promise.all([
    generateKeyPair({ name: 'Me', email: 'me@example.org' }),
    generateKeyPair({ name: 'Bob', email: 'bob@example.org' }),
  ]);
  raw = await compose({ from: 'Me <me@example.org>', to: 'bob@example.org', subject: 'Hi', text: 'Secret plans' });
});

function fakeKeyring(over: Partial<OutgoingKeyring> = {}): OutgoingKeyring {
  return {
    ownPublicKeyFor: async (email) => (email === 'me@example.org' ? readAnyKey(me.armoredPublicKey) : null),
    signingKeyFor: async (email) => (email === 'me@example.org' ? readUnlockedPrivateKey(me.armoredPrivateKey) : null),
    encryptionKeysFor: async (_from, recipients) => {
      const known: Record<string, string> = { 'bob@example.org': bob.armoredPublicKey };
      const keys = await Promise.all(recipients.filter((r) => known[r]).map((r) => readAnyKey(known[r])));
      return { keys: [...keys, await readAnyKey(me.armoredPublicKey)], missing: recipients.filter((r) => !known[r]) };
    },
    ...over,
  } as OutgoingKeyring;
}

const context = (recipients = ['Bob <bob@example.org>']) => ({ fromHeader: 'Me <me@example.org>', recipients });
const headersOf = (bytes: Buffer) => splitHeaderBody(bytes).headerBytes.toString('utf8').replace(/\r\n[ \t]/g, ' ');
const keysFor = async (key: GeneratedKey) => ({
  decryptionKeys: [await readUnlockedPrivateKey(key.armoredPrivateKey)],
  verificationKeys: [await readAnyKey(me.armoredPublicKey)],
});

describe('pgpOutgoingTransform', () => {
  // Breaks: correspondents never learnt the user's key, so nobody could encrypt to them.
  it('adds an Autocrypt header for the sender\'s own key to a plain send, body untouched', async () => {
    const out = await pgpOutgoingTransform(fakeKeyring(), { preferEncrypt: true })(raw, context());
    expect(splitHeaderBody(out).body.equals(splitHeaderBody(raw).body)).toBe(true);
    const value = headersOf(out).match(/^Autocrypt: (.*)$/m)?.[1] ?? '';
    const parsed = parseAutocryptHeader(value)!;
    expect(parsed).toMatchObject({ addr: 'me@example.org', preferEncrypt: 'mutual' });
    expect((await readAnyKey(parsed.keydata)).getFingerprint().toUpperCase()).toBe(me.info.fingerprint);
  });

  // Breaks: an address without a key got an empty/garbage header, or a keyring error blocked a plain send.
  it('sends a plain message unchanged when there is no key or the keyring fails', async () => {
    const noKey = pgpOutgoingTransform(fakeKeyring({ ownPublicKeyFor: async () => null }), { preferEncrypt: false });
    expect((await noKey(raw, context())).equals(raw)).toBe(true);
    const broken = pgpOutgoingTransform(
      fakeKeyring({ ownPublicKeyFor: async () => { throw new Error('db gone'); } }),
      { preferEncrypt: false },
    );
    expect((await broken(raw, context())).equals(raw)).toBe(true);
    const noFrom = pgpOutgoingTransform(fakeKeyring(), { preferEncrypt: false });
    expect((await noFrom(raw, { fromHeader: '', recipients: [] })).equals(raw)).toBe(true);
  });

  // Breaks: prefer-encrypt=mutual was advertised by a user who turned auto-encrypt off.
  it('advertises no preference when auto-encrypt is off', async () => {
    const out = await pgpOutgoingTransform(fakeKeyring(), { preferEncrypt: false })(raw, context());
    expect(headersOf(out)).not.toContain('prefer-encrypt');
  });

  // Breaks: the recipient could not read it, or the sender could not read their own Sent copy.
  it('encrypts and signs so both the recipient and the sender can open it', async () => {
    const out = await pgpOutgoingTransform(fakeKeyring(), { request: { encrypt: true, sign: true }, preferEncrypt: true })(
      raw,
      context(),
    );
    expect(out.toString('utf8')).not.toContain('Secret plans');
    expect(detectPgpMime(out)).toBe('encrypted');
    expect(headersOf(out)).toMatch(/^Autocrypt: /m);
    expect(headersOf(out)).toMatch(/^Subject: Hi$/m);
    for (const reader of [bob, me]) {
      const opened = await openPgpMime(out, await keysFor(reader));
      expect(opened.wasEncrypted).toBe(true);
      expect(opened.signature.status).toBe('valid');
      expect(opened.content.type === 'mime' && opened.content.bytes.toString('utf8')).toContain('Secret plans');
    }
  });

  // Breaks: sign-only produced an encrypted (unreadable to keyless recipients) message.
  it('signs without encrypting', async () => {
    const out = await pgpOutgoingTransform(fakeKeyring(), { request: { encrypt: false, sign: true }, preferEncrypt: true })(
      raw,
      context(),
    );
    expect(detectPgpMime(out)).toBe('signed');
    expect((await openPgpMime(out, await keysFor(bob))).signature.status).toBe('valid');
  });

  // Changed deliberately (CASA 4.1.4): this refusal used to name the recipients without a key
  // (the composer names them before the send instead).
  // Breaks: an encrypted send to a keyless recipient went out in plaintext, or the outbox retried it forever.
  it('refuses to encrypt when a recipient has no key, permanently', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const transform = pgpOutgoingTransform(fakeKeyring(), { request: { encrypt: true, sign: false }, preferEncrypt: true });
    const error = await transform(raw, context(['bob@example.org', 'Carol <carol@example.org>'])).catch((e) => e);
    expect(error).toBeInstanceOf(OutgoingMimeError);
    expect(error.message).toBe(PGP_FAILURE_MESSAGE);
    expect(isTransientSendError(error)).toBe(false);
  });

  // Changed deliberately (CASA 4.1.4): these refusals used to say "No OpenPGP key for <address>" and
  // "Could not encrypt the message: … locked"; a locked key now says what to do, with its code.
  // Breaks: a send that asked to be signed went out unsigned, or was retried
  // automatically — or a queued send that met a locked key dead-ends in the
  // Outbox with nothing saying the fix is to unlock it and retry.
  it('refuses to sign without a key or with a locked one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const noKey = pgpOutgoingTransform(fakeKeyring({ signingKeyFor: async () => null }), {
      request: { encrypt: false, sign: true },
      preferEncrypt: false,
    });
    // Changed deliberately (1.5.4, CASA 6.2.1): OutgoingMimeError is a
    // UserFacingError now, which leaves `code` unset instead of setting it to
    // undefined, so "no code" is asserted on the value, not by toMatchObject.
    const noKeyError = await noKey(raw, context()).catch((e) => e);
    expect(noKeyError).toBeInstanceOf(OutgoingMimeError);
    expect(noKeyError).toMatchObject({ transient: false, message: PGP_FAILURE_MESSAGE });
    expect(noKeyError.code).toBeUndefined();
    const locked = pgpOutgoingTransform(
      fakeKeyring({ signingKeyFor: async () => { throw new PgpKeyringError('locked'); } }),
      { request: { encrypt: true, sign: true }, preferEncrypt: false },
    );
    const error = await locked(raw, context()).catch((e) => e);
    expect(error).toBeInstanceOf(OutgoingMimeError);
    expect(error).toMatchObject({ transient: false, message: PGP_UNLOCK_THEN_RETRY_MESSAGE, code: 'locked' });
    // The send result's failure kind, and so the Outbox log line, says `locked`.
    expect(failureCause(error)).toBe('locked');
    const noFrom = pgpOutgoingTransform(fakeKeyring({ signingKeyFor: async () => null }), {
      request: { encrypt: false, sign: true },
      preferEncrypt: false,
    });
    await expect(noFrom(raw, { fromHeader: '', recipients: [] })).rejects.toMatchObject({ message: PGP_FAILURE_MESSAGE });
  });

  // Breaks: Retry from the Outbox after the key was unlocked still fails — the
  // queued send must go out signed once the keyring opens the key.
  it('sends a send refused for a locked key once the key is unlocked and it is retried', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let unlocked = false;
    const transform = pgpOutgoingTransform(
      fakeKeyring({
        signingKeyFor: async (email) => {
          if (!unlocked) throw new PgpKeyringError('locked');
          return email === 'me@example.org' ? readUnlockedPrivateKey(me.armoredPrivateKey) : null;
        },
      }),
      { request: { encrypt: false, sign: true }, preferEncrypt: false },
    );
    await expect(transform(raw, context())).rejects.toMatchObject({ message: PGP_UNLOCK_THEN_RETRY_MESSAGE });
    unlocked = true;
    expect(detectPgpMime(await transform(raw, context()))).toBe('signed');
  });

  // Changed deliberately (CASA 4.1.4): the log line used to carry the thrown text.
  // Breaks: an openpgp failure mid-wrap (bad key material) escaped as a transient error and was retried.
  // Breaks (EXT-P5): the message Bob gets lists the key of somebody in Bcc.
  it('does not tell the others about somebody in Bcc', async () => {
    const hidden = await generateKeyPair({ name: 'Hidden', email: 'hidden@example.org' });
    const known: Record<string, string> = { 'bob@example.org': bob.armoredPublicKey, 'hidden@example.org': hidden.armoredPublicKey };
    const transform = pgpOutgoingTransform(fakeKeyring({
      encryptionKeysFor: async (_from, recipients) => ({
        keys: [...await Promise.all(recipients.map((r) => readAnyKey(known[r]!))), await readAnyKey(me.armoredPublicKey)], missing: [],
      }),
    }), { request: { encrypt: true, sign: false }, preferEncrypt: false });
    const sealed = await transform(raw, { ...context(['bob@example.org', 'Hidden <hidden@example.org>']), hiddenRecipients: ['Hidden <hidden@example.org>'] });
    const text = sealed.toString('latin1');
    const message = await openpgp.readMessage({ armoredMessage: text.slice(text.indexOf('-----BEGIN PGP MESSAGE'), text.indexOf('-----END PGP MESSAGE-----') + 25) });
    const ids = message.getEncryptionKeyIDs().map((id) => id.toHex());
    const hiddenIds = (await readAnyKey(hidden.armoredPublicKey)).getKeys().map((key) => key.getKeyID().toHex());
    // Bob, the sender (once), and one that is not named.
    expect(ids).toHaveLength(3);
    expect(ids.filter((id) => hiddenIds.includes(id))).toEqual([]);
    await expect(openPgpMime(sealed, await keysFor(hidden))).resolves.toMatchObject({ wasEncrypted: true });
  });

  // Breaks: somebody in Bcc without a key is left out without a word.
  it('refuses when somebody in Bcc has no key', async () => {
    const transform = pgpOutgoingTransform(fakeKeyring(), { request: { encrypt: true, sign: false }, preferEncrypt: false });
    await expect(transform(raw, { ...context(['bob@example.org', 'x@example.org']), hiddenRecipients: ['x@example.org'] })).rejects.toMatchObject({ transient: false });
  });

  it('wraps unexpected failures as permanent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const transform = pgpOutgoingTransform(
      fakeKeyring({ encryptionKeysFor: async () => { throw 'boom'; } }),
      { request: { encrypt: true, sign: false }, preferEncrypt: false },
    );
    await expect(transform(raw, context())).rejects.toMatchObject({ transient: false, message: PGP_FAILURE_MESSAGE });
    // The thrown value's type, never the value: `{ name: 'string' }`.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(inspect(warn.mock.calls[0])).toContain("name: 'string'");
    expect(inspect(warn.mock.calls[0])).not.toContain('boom');
  });

  // Breaks (CASA 4.1.4): a refusal's cause — the recipients without a key, the
  // sender's address, a library message — reaches app.log. The log keeps the
  // class and the code, and nothing else.
  it('logs every refusal by class and code only', async () => {
    const SENTINEL = 'sentinel-recipient@example.org';
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const encrypting = { request: { encrypt: true, sign: false }, preferEncrypt: false };
      await pgpOutgoingTransform(fakeKeyring(), encrypting)(raw, context([SENTINEL])).catch(() => undefined);
      await pgpOutgoingTransform(fakeKeyring({ signingKeyFor: async () => null }), { request: { encrypt: false, sign: true }, preferEncrypt: false })(
        raw,
        context(),
      ).catch(() => undefined);
      const crafted = Object.assign(new Error(`Could not find valid encryption key packet in key for ${SENTINEL}`), { code: 'ERR_CRAFTED' });
      await pgpOutgoingTransform(fakeKeyring({ encryptionKeysFor: async () => { throw crafted; } }), encrypting)(raw, context()).catch(() => undefined);
      await pgpOutgoingTransform(fakeKeyring({ ownPublicKeyFor: async () => { throw new TypeError(`db gone for ${SENTINEL}`); } }), { preferEncrypt: false })(
        raw,
        context(),
      );

      expect(logs.containing(SENTINEL)).toEqual([]);
      expect(logs.lines).toEqual([
        expect.stringContaining("Could not encrypt an outgoing message { name: 'PgpSendRefusal', code: 'no-recipient-key' }"),
        expect.stringContaining("Could not sign an outgoing message { name: 'PgpSendRefusal', code: 'no-signing-key' }"),
        expect.stringContaining("Could not encrypt an outgoing message { name: 'Error', code: 'ERR_CRAFTED' }"),
        expect.stringContaining("Autocrypt header skipped { name: 'TypeError' }"),
      ]);
    } finally {
      logs.stop();
    }
  });
});

describe('OpenPGP library failures (CASA 4.1.4)', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A key openpgp.js refuses to encrypt to: it has no encryption subkey. */
  const signOnlyKey = async () =>
    (await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'bob@example.org' }], subkeys: [], format: 'object' })).publicKey;

  // Changed deliberately (CASA 4.1.4): the send used to read "Could not encrypt the message: <reason>" and log openpgp.js's text.
  // Breaks: a send fails with openpgp.js's own text ("Could not find valid
  // encryption key packet in key …"), which varies with the failure, or that
  // text reaches app.log. The user reads one sentence, the log class and code.
  it('answers an OpenPGP failure on send with the one sentence, and logs no library text', async () => {
    const bobSignOnly = await signOnlyKey();
    const libraryText = await openpgp
      .encrypt({ message: await openpgp.createMessage({ text: 'x' }), encryptionKeys: bobSignOnly })
      .then(() => 'encrypted', (error: Error) => error.message);
    expect(libraryText).toMatch(/encryption key/i);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const transform = pgpOutgoingTransform(
        fakeKeyring({ encryptionKeysFor: async () => ({ keys: [bobSignOnly], missing: [] }) }),
        { request: { encrypt: true, sign: false }, preferEncrypt: false },
      );
      const error = await transform(raw, context()).catch((e) => e);
      expect(error).toBeInstanceOf(OutgoingMimeError);
      expect(error).toMatchObject({ transient: false, message: PGP_FAILURE_MESSAGE });
      expect(logs.lines).toEqual([expect.stringContaining("Could not encrypt an outgoing message { name: 'Error' }")]);
      expect(logs.containing('encryption key')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  // Changed deliberately (CASA 4.1.4): encryptDraftMime used to map and log the failure itself, as
  // "the OpenPGP operation failed" and "No OpenPGP key for <address> …". Its caller now answers the
  // one sentence and logs class and code (see draft-encryption.test.ts).
  // Breaks: a draft with no key of its own, or one openpgp.js will not encrypt
  // to, is saved anyway — the only other thing to save is the plaintext.
  it('refuses a draft it cannot encrypt, naming no address', async () => {
    const ownSignOnly = await signOnlyKey();
    await expect(encryptDraftMime(raw, 'me@example.org', { ownPublicKeyFor: async () => ownSignOnly } as never)).rejects.toBeInstanceOf(Error);
    const noKey = await encryptDraftMime(raw, 'me@example.org', { ownPublicKeyFor: async () => null }).catch((e) => e);
    expect(noKey).toBeInstanceOf(PgpKeyringError);
    expect(noKey).toMatchObject({ code: 'not-found', message: PGP_FAILURE_MESSAGE });
    const noFrom = await encryptDraftMime(raw, '', { ownPublicKeyFor: async () => null }).catch((e) => e);
    expect(noFrom).toMatchObject({ code: 'not-found', message: PGP_FAILURE_MESSAGE });
  });
});
