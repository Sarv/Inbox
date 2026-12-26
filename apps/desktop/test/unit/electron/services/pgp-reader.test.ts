import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import {
  encryptOutgoingMime,
  generateKeyPair,
  PGP_FAILURE_MESSAGE,
  PgpKeyError,
  readAnyKey,
  readUnlockedPrivateKey,
  signOutgoingMime,
  type PgpOpenKeys,
} from '@sarvinbox/core/pgp';
import * as openpgp from 'openpgp';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { PgpKeyringError, type PgpSignerTrust } from '../../../../electron/services/pgp-keyring';
import { OPENED_CACHE_SIZE, PgpReader, type StoredSource } from '../../../../electron/services/pgp-reader';
import { SealError } from '../../../../electron/services/pgp-secret-seal';

/**
 * Decrypt-on-view. What this protects: an encrypted message that will not
 * open in the reader; a locked key shown as a crash instead of a prompt; a
 * failure whose answer differs with its cause (CASA 4.1.4); a green signature
 * badge on mail whose key speaks for someone other than From; and plaintext
 * attachments lingering in memory after the user deleted their key.
 */
const FAILED = { ok: false, code: 'failed', error: PGP_FAILURE_MESSAGE } as const;
const inner = Buffer.from(
  [
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>the secret plan</p>',
    '--b1',
    'Content-Type: application/pdf; name="plan.pdf"',
    'Content-Disposition: attachment; filename="plan.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4 plan').toString('base64'),
    '--b1--',
    '',
  ].join('\r\n'),
);
const withOuterHeaders = (body: Buffer): Buffer =>
  Buffer.concat([Buffer.from('From: Gee <gee@example.org>\r\nTo: rita@example.com\r\nSubject: plan\r\n'), body]);

let rita: openpgp.PrivateKey;
let gee: openpgp.PrivateKey;
let encryptedRaw: string;
let signedRaw: string;
beforeAll(async () => {
  const [ritaKey, geeKey] = await Promise.all([
    generateKeyPair({ name: 'Rita', email: 'rita@example.com' }),
    generateKeyPair({ name: 'Gee', email: 'gee@example.org' }),
  ]);
  rita = await readUnlockedPrivateKey(ritaKey.armoredPrivateKey);
  gee = await readUnlockedPrivateKey(geeKey.armoredPrivateKey);
  const ritaPublic = await readAnyKey(ritaKey.armoredPublicKey);
  encryptedRaw = withOuterHeaders(
    await encryptOutgoingMime(inner, { encryptionKeys: [ritaPublic], signingKeys: [gee] }),
  ).toString('latin1');
  signedRaw = withOuterHeaders(await signOutgoingMime(inner, [gee])).toString('latin1');
});

afterEach(() => vi.restoreAllMocks());

const readerWith = (
  source: StoredSource | null | (() => Promise<StoredSource | null>),
  keys: () => PgpOpenKeys | Promise<PgpOpenKeys> = () => ({ decryptionKeys: [rita], verificationKeys: [gee.toPublic()] }),
  trust: PgpSignerTrust = 'vouched',
) => {
  const openingKeys = vi.fn(async () => keys());
  const signerTrust = vi.fn((): PgpSignerTrust => trust);
  const proveHeldKey = vi.fn(async () => false);
  const reader = new PgpReader({
    keyring: () => ({ openingKeys, signerTrust, proveHeldKey }),
    source: typeof source === 'function' ? source : async () => source,
  });
  return { reader, openingKeys, signerTrust, proveHeldKey };
};

describe('PgpReader.open', () => {
  // Breaks: the core decrypt-on-view path — an encrypted message shows only its placeholder.
  it('decrypts to the body and lists the attachments without their bytes', async () => {
    const { reader, openingKeys } = readerWith({ raw: encryptedRaw, fromAddress: 'Gee@Example.org' });
    const view = await reader.open('e1', 'acct');

    expect(openingKeys).toHaveBeenCalledWith('Gee@Example.org');
    expect(view).toMatchObject({
      ok: true,
      wasEncrypted: true,
      contentType: 'html',
      signature: { status: 'valid', fromMatches: true, signerTrust: 'vouched' },
      attachments: [{ index: 0, name: 'plan.pdf', contentType: 'application/pdf', size: 13 }],
    });
    if (!view.ok) throw new Error('unreachable');
    expect(view.body).toContain('the secret plan');
    // Nothing but metadata crosses to the renderer.
    expect(JSON.stringify(view.attachments)).not.toContain('PDF');
  });

  // Breaks: a valid signature by an unrelated key reads as "signed by the sender".
  it('marks a good signature whose key does not name From as not matching', async () => {
    const { reader } = readerWith({ raw: signedRaw, fromAddress: 'mallory@example.net' });
    expect(await reader.open('e1')).toMatchObject({
      ok: true,
      wasEncrypted: false,
      signature: { status: 'valid', fromMatches: false },
    });
    const { reader: noFrom } = readerWith({ raw: signedRaw, fromAddress: null });
    expect(await noFrom.open('e1')).toMatchObject({ signature: { fromMatches: false } });
  });

  // Breaks (LT-006): the window never learns that nobody vouched for the signing key, and shows a
  // forged mail as signed by the contact; or the badge names another address of the same key.
  it('says what stands behind the key of a signature that names From', async () => {
    const forged = readerWith({ raw: signedRaw, fromAddress: 'Gee@example.org' }, undefined, 'unproven');
    expect(await forged.reader.open('e1')).toMatchObject({ signature: { status: 'valid', signerTrust: 'unproven' } });
    expect(forged.signerTrust).toHaveBeenCalledWith('gee@example.org', gee.getFingerprint().toUpperCase());
    // Asked only for a signature that speaks for From.
    const other = readerWith({ raw: signedRaw, fromAddress: 'mallory@example.net' });
    const view = await other.reader.open('e1');
    expect(view.ok && 'signerTrust' in view.signature).toBe(false);
    expect(other.signerTrust).not.toHaveBeenCalled();

    const two = await openpgp.generateKey({ userIDs: [{ email: 'home@example.org' }, { email: 'work@example.org' }], format: 'object' });
    const raw = withOuterHeaders(await signOutgoingMime(inner, [two.privateKey])).toString('latin1');
    const named = await readerWith({ raw, fromAddress: 'work@example.org' }, () => ({ decryptionKeys: [], verificationKeys: [two.publicKey] })).reader.open('e1');
    expect(named).toMatchObject({ signature: { signerEmails: ['work@example.org', 'home@example.org'] } });
  });

  // Breaks: older signed mail stays "Signed, unverified" after the update, or shows it on the first
  // opening and "Signed" only on the second.
  it('has the key a vouched mail carries weighed before it says what stands behind the signature', async () => {
    const mail = readerWith({ raw: signedRaw, fromAddress: 'Gee@example.org', vouchedAutocrypt: 'HEADER' });
    expect(await mail.reader.open('e1')).toMatchObject({ ok: true });
    expect(mail.proveHeldKey).toHaveBeenCalledExactlyOnceWith({ fromAddress: 'Gee@example.org', header: 'HEADER' });
    expect(mail.proveHeldKey.mock.invocationCallOrder[0]).toBeLessThan(mail.signerTrust.mock.invocationCallOrder[0]!);
    // Nobody vouched for the mail, or it names no sender: nothing to weigh.
    for (const source of [{ raw: signedRaw, fromAddress: 'gee@example.org' }, { raw: signedRaw, fromAddress: null, vouchedAutocrypt: 'HEADER' }]) {
      const other = readerWith(source);
      await other.reader.open('e1');
      expect(other.proveHeldKey).not.toHaveBeenCalled();
    }
  });

  // Breaks: a message does not open because the key it carries could not be written down.
  it('opens a message although its key could not be weighed, and logs no word of either', async () => {
    const mail = readerWith({ raw: signedRaw, fromAddress: 'gee@example.org', vouchedAutocrypt: 'sentinel-header' });
    mail.proveHeldKey.mockRejectedValue(new Error('sentinel-error gee@example.org'));
    const lines: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...line) => { lines.push(line.map(String).join(' ')); });
    expect(await mail.reader.open('e1')).toMatchObject({ ok: true, signature: { status: 'valid' } });
    expect(lines.join('\n')).toContain('Could not weigh the key');
    expect(lines.join('\n')).not.toMatch(/sentinel|gee@/);
  });

  // Changed deliberately (CASA 4.1.4): this used to answer `no-key` with its own sentence.
  // Breaks: a message nobody's key opens shows as a crash, or reads
  // differently from a damaged one ("none of your keys" tells a sender which
  // key IDs the user holds).
  it('answers a message no key opens like any other failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' }, () => ({
      decryptionKeys: [],
      verificationKeys: [],
    }));
    expect(await reader.open('e1')).toEqual(FAILED);
    expect(reader.attachment('e1', undefined, 0)).toBeNull();
  });

  // Breaks: a key that is only locked reads as a failure, so the reader offers no passphrase prompt.
  it('answers a locked key with the locked prompt and the same sentence', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' }, () => ({
      decryptionKeys: [],
      lockedKeys: [rita],
      verificationKeys: [],
    }));
    expect(await reader.open('e1')).toEqual({ ok: false, code: 'locked', error: PGP_FAILURE_MESSAGE });
  });

  // Changed deliberately (CASA 4.1.4): a source failure used to answer `unavailable` and quote the fetch error.
  // Breaks: a message whose source is gone (deleted on the server, offline)
  // hangs the reader or throws into the renderer — or the fetch's own text
  // (which can quote a server's reply) reaches the renderer.
  it('answers a source that is missing or fails to load with the one sentence', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await readerWith(null).reader.open('e1')).toEqual(FAILED);
    const thrown = readerWith(async () => {
      throw new Error('connection reset');
    });
    expect(await thrown.reader.open('e1')).toEqual(FAILED);
  });

  // Changed deliberately (CASA 4.1.4): an unexpected failure used to answer `unavailable`, and our own
  // keychain refusal its own sentence.
  // Breaks: an unexpected failure (keyring unreadable, a keychain that will
  // not open, an envelope we do not know) escapes as a rejected IPC call, or
  // reads differently from a decryption failure.
  it.each([
    ['a keyring that cannot be read', () => new Error('keyring unreadable')],
    ['no keychain', () => new SealError('keychain-unavailable')],
    ['an unknown key envelope', () => new SealError('unknown-format')],
    ['an unreadable own key', () => new PgpKeyError('bad-key')],
    ['a missing own key', () => new PgpKeyringError('not-found')],
    ['a non-Error throw', () => 'boom'],
  ])('answers %s with the one sentence', async (_name, failure) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' }, () => {
      throw failure();
    });
    expect(await reader.open('e1')).toEqual(FAILED);
  });
});

describe('PgpReader decryption failures (CASA 4.1.4)', () => {
  /** The encrypted fixture with one bit of its binary ciphertext flipped at `offset` (negative: from the end). */
  const tampered = async (offset: number): Promise<string> => {
    const armor = encryptedRaw.match(/-----BEGIN PGP MESSAGE-----[\s\S]*-----END PGP MESSAGE-----/)![0];
    const bytes = new Uint8Array((await openpgp.unarmor(armor)).data as Uint8Array);
    bytes[offset < 0 ? bytes.length + offset : offset] ^= 0x01;
    const rearmored = openpgp.armor(openpgp.enums.armor.message, bytes).trim().replace(/\r?\n/g, '\r\n');
    return encryptedRaw.replace(armor, rearmored);
  };

  /** What openpgp.js itself says about a ciphertext for rita — text that must reach neither the renderer nor the log. */
  const libraryReason = async (raw: string): Promise<string> => {
    const armored = raw.match(/-----BEGIN PGP MESSAGE-----[\s\S]*-----END PGP MESSAGE-----/)![0];
    try {
      await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: armored }), decryptionKeys: rita });
      return 'opened';
    } catch (error) {
      return (error as Error).message;
    }
  };

  // Changed deliberately (CASA 4.1.4): the log used to carry the library's reason.
  // Breaks: the reader shows "Key Data Integrity failed" for one tampered
  // message and "Modification detected" for another — a decryption oracle for
  // whoever sent them — or writes those reasons to app.log, which users attach
  // to bug reports. The renderer gets one sentence; the log the class and code.
  it('answers a bad session key, a failed integrity check and garbage alike, and logs only class and code', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const raws = [await tampered(40), await tampered(-5), encryptedRaw.replace(/-----BEGIN PGP MESSAGE-----[\s\S]*-----END PGP MESSAGE-----/, '-----BEGIN PGP MESSAGE-----\r\n\r\nnonsense\r\n-----END PGP MESSAGE-----')];
      const reasons = await Promise.all(raws.map(libraryReason));
      // Proof these are three different failures inside the library.
      expect(new Set(reasons).size).toBe(3);
      for (const raw of raws) expect(await readerWith({ raw, fromAddress: 'gee@example.org' }).reader.open('e1')).toEqual(FAILED);
      expect(logs.containing('Could not open OpenPGP message e1')).toEqual([
        expect.stringContaining("{ name: 'PgpOpenError', code: 'bad-data' }"),
        expect.stringContaining("{ name: 'PgpOpenError', code: 'bad-data' }"),
        expect.stringContaining("{ name: 'PgpOpenError', code: 'bad-data' }"),
      ]);
      for (const reason of reasons) expect(logs.containing(reason)).toEqual([]);
      // The log line names the message, never its content.
      expect(logs.containing('the secret plan')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  // Breaks (CASA 4.1.4): a failure's own text — a fetch error quoting a
  // server, a keychain's refusal, a crafted library message, an address —
  // reaches app.log. The sentinel never may; the class and code always do.
  it('never writes a failure\'s message to the log', async () => {
    const SENTINEL = 'sentinel-pgp-reason@example.org';
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const crafted = Object.assign(new Error(`Session key decryption failed for ${SENTINEL}`), { code: 'ERR_CRAFTED' });
      await readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' }, () => { throw crafted; }).reader.open('e1');
      await readerWith(async () => { throw new TypeError(`fetch of ${SENTINEL} failed`); }).reader.open('e2');
      expect(logs.containing(SENTINEL)).toEqual([]);
      expect(logs.containing("Could not open OpenPGP message e1 { name: 'Error', code: 'ERR_CRAFTED' }")).toHaveLength(1);
      expect(logs.containing("Could not load the source of OpenPGP message e2 { name: 'TypeError' }")).toHaveLength(1);
    } finally {
      logs.stop();
    }
  });

  // Changed deliberately: a refusal decided before decrypting ("no key") used
  // to log nothing. Now that the user reads one sentence for every cause, the
  // log's class and code is the only record of which it was.
  // Breaks: a failure that leaves no trace, so a bug report cannot tell "no key" from "damaged".
  it('logs a refusal decided before decrypting, by its code', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' }, () => ({ decryptionKeys: [], verificationKeys: [] }));
      expect(await reader.open('e1')).toEqual(FAILED);
      expect(logs.containing("{ name: 'PgpOpenError', code: 'no-key' }")).toHaveLength(1);
    } finally {
      logs.stop();
    }
  });

  // Changed deliberately (CASA 4.1.4): this line used to quote the library's reason.
  // Breaks: why a signature failed ("Signed digest did not match") reaches the renderer or the log.
  it('logs that a signature did not verify, and sends the renderer only the verdict', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const forged = signedRaw.replace('the secret plan', 'the forged plan');
      const view = await readerWith({ raw: forged, fromAddress: 'gee@example.org' }).reader.open('e1');
      expect(view).toMatchObject({ ok: true, signature: { status: 'invalid' } });
      expect(JSON.stringify(view)).not.toMatch(/digest|could not be verified/i);
      expect(logs.lines).toEqual([expect.stringMatching(/OpenPGP signature on e1 did not verify$/)]);
    } finally {
      logs.stop();
    }
  });
});

describe('PgpReader attachments', () => {
  // Breaks: saving a decrypted attachment needs a second decryption, or saves the wrong file.
  it('hands back the bytes of an attachment of an opened message', async () => {
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' });
    await reader.open('e1', 'acct');
    expect(reader.attachment('e1', 'acct', 0)?.content.toString()).toBe('%PDF-1.4 plan');
    // Keyed by account too: the same id in another account is another message.
    expect(reader.attachment('e1', 'other', 0)).toBeNull();
    expect(reader.attachment('e1', 'acct', 5)).toBeNull();
  });

  // Breaks: plaintext outlives the key the user just deleted.
  it('forgets every opened message', async () => {
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' });
    await reader.open('e1');
    reader.forget();
    expect(reader.attachment('e1', undefined, 0)).toBeNull();
  });

  // Breaks: every message read this session stays decrypted in memory.
  it(`keeps only the ${OPENED_CACHE_SIZE} most recently opened`, async () => {
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'gee@example.org' });
    for (let i = 0; i <= OPENED_CACHE_SIZE; i += 1) await reader.open(`e${i}`);
    expect(reader.attachment('e0', undefined, 0)).toBeNull();
    expect(reader.attachment(`e${OPENED_CACHE_SIZE}`, undefined, 0)).not.toBeNull();
    // Re-opening refreshes recency instead of evicting.
    await reader.open('e1');
    await reader.open('extra');
    expect(reader.attachment('e1', undefined, 0)).not.toBeNull();
    expect(reader.attachment('e2', undefined, 0)).toBeNull();
  });
});

describe('PgpReader.openDraft', () => {
  // Breaks: an encrypted draft reopens without its files, so the mail sent from it is missing them.
  it('hands the composer the body and the files with their bytes', async () => {
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'rita@example.com' });
    const draft = await reader.openDraft('d1', 'acct');
    expect(draft).toEqual({
      ok: true,
      contentType: 'html',
      body: expect.stringContaining('the secret plan'),
      attachments: [
        {
          filename: 'plan.pdf',
          contentType: 'application/pdf',
          size: 13,
          content: Buffer.from('%PDF-1.4 plan').toString('base64'),
          encoding: 'base64',
        },
      ],
    });
  });

  // Breaks: a draft that cannot be decrypted opens as its placeholder, and the next autosave overwrites the real one.
  it('passes a refusal through instead of an empty draft', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { reader } = readerWith({ raw: encryptedRaw, fromAddress: 'rita@example.com' }, () => ({
      decryptionKeys: [],
      verificationKeys: [],
    }));
    expect(await reader.openDraft('d1')).toEqual(FAILED);
    const { reader: unavailable } = readerWith(null);
    expect(await unavailable.openDraft('d1')).toEqual(FAILED);
  });
});
