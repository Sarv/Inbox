import { inspect } from 'node:util';

import { OutgoingMimeError, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import {
  buildAutocryptHeader,
  encryptOutgoingMime,
  generateKeyPair,
  PGP_FAILURE_MESSAGE,
  PGP_UNLOCK_THEN_RETRY_MESSAGE,
  inspectKey,
  protectPrivateKey,
  readAnyKey,
  type GeneratedKey,
  type PgpPrefs,
} from '@sarvinbox/core/pgp';
import Database from 'better-sqlite3';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ safeStorage: {} }));
vi.mock('../../../../electron/services/core-db', () => ({
  getCoreDb: () => {
    throw new Error('the core DB is not opened in tests');
  },
}));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import type { KeyLookupResult } from '../../../../electron/services/pgp-key-lookup';
import { PgpKeyStore } from '../../../../electron/services/pgp-key-store';
import {
  FAILED_LOOKUP_TTL_MS,
  NO_KEY_TTL_MS,
  PgpKeyring,
  PgpKeyringError,
} from '../../../../electron/services/pgp-keyring';
import { pgpOutgoingTransform } from '../../../../electron/services/pgp-outgoing';
import { PgpReader } from '../../../../electron/services/pgp-reader';
import type { Keychain } from '../../../../electron/services/pgp-secret-seal';

/**
 * The keyring's decisions. What this protects: a private key stored in the
 * clear on a keyring-less Linux box; a locked key silently dropping a send to
 * unsigned or unencrypted; a recipient's mail encrypted to an Autocrypt header
 * over a key the user imported; the Sent copy encrypted without the sender's
 * own key (unreadable to them forever); and lookups leaking addresses when the
 * settings could not be read.
 */
const T0 = Date.parse('2026-09-28T12:00:00.000Z');
const fakeKeychain = (available = true): Keychain => ({
  isAvailable: () => available,
  encrypt: (text) => Buffer.from(text, 'utf8').reverse(),
  decrypt: (buf) => Buffer.from(buf).reverse().toString('utf8'),
});
const DEFAULT_PREFS: PgpPrefs = { wkdLookup: true, keyserverLookup: false, autoEncrypt: true };

let bob: GeneratedKey;
let bobNew: GeneratedKey;
let carol: GeneratedKey;

beforeAll(async () => {
  [bob, bobNew, carol] = await Promise.all([
    generateKeyPair({ name: 'Bob', email: 'bob@example.org' }),
    generateKeyPair({ name: 'Bob', email: 'bob@example.org' }),
    generateKeyPair({ name: 'Carol', email: 'carol@example.org' }),
  ]);
});

function setup(options: { keychain?: boolean; prefs?: () => PgpPrefs; lookup?: (email: string) => Promise<KeyLookupResult> } = {}) {
  const db = new Database(':memory:');
  const store = new PgpKeyStore(db);
  const clock = { now: T0 };
  const lookup = vi.fn(options.lookup ?? (async () => ({ key: null, failed: false })));
  const keychain = fakeKeychain(options.keychain ?? true);
  const deps = { store, keychain, lookup, prefs: options.prefs ?? (() => DEFAULT_PREFS), now: () => clock.now };
  return { store, clock, lookup, keyring: new PgpKeyring(deps), deps, db };
}

describe('own keys', () => {
  // Breaks: a generated key with a keychain was written in the clear, or not usable straight away.
  it('generates a keychain-sealed key that opens without a prompt', async () => {
    const { keyring, store } = setup();
    const summary = await keyring.generateOwnKey({ name: 'Me', email: 'Me@Example.org' });
    expect(summary).toMatchObject({ email: 'me@example.org', protection: 'keychain', unlocked: true, isPrivate: true, signByDefault: false });
    const row = store.getOwnKey(summary.fingerprint)!;
    expect(row.secret.toString('utf8').startsWith('ENC1:')).toBe(true);
    expect(row.secret.toString('utf8')).not.toContain('PRIVATE KEY');
    expect(row.addedAt).toBe(new Date(T0).toISOString());
    expect(await keyring.signingKeyFor('me@example.org')).not.toBeNull();
  });

  // Breaks: on Linux without a keyring a key was generated with no protection at all.
  it('requires a passphrase to generate without a keychain, and stores the key locked', async () => {
    const { keyring, store, deps } = setup({ keychain: false });
    expect(keyring.keychainAvailable()).toBe(false);
    await expect(keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' })).rejects.toMatchObject({ code: 'passphrase-required' });
    const summary = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org', passphrase: 'pw' });
    expect(summary).toMatchObject({ protection: 'passphrase', isPassphraseProtected: true, unlocked: true });
    const stored = store.getOwnKey(summary.fingerprint)!.secret.toString('utf8');
    expect(stored.startsWith('LOCK1:')).toBe(true);
    expect((await inspectKey(stored.slice('LOCK1:'.length))).isPassphraseProtected).toBe(true);

    // A new session (fresh keyring over the same rows) starts locked.
    const next = new PgpKeyring(deps);
    expect((await next.listOwnKeys())[0].unlocked).toBe(false);
    await expect(next.signingKeyFor('me@example.org')).rejects.toMatchObject({ code: 'locked' });
    const opening = await next.openingKeys(null);
    expect(opening).toMatchObject({ decryptionKeys: [], lockedKeys: [expect.anything()] });
    await expect(next.unlockOwnKey(summary.fingerprint, 'wrong')).rejects.toThrow();
    await next.unlockOwnKey(summary.fingerprint, 'pw');
    expect((await next.listOwnKeys())[0].unlocked).toBe(true);
    expect((await next.openingKeys(null)).decryptionKeys).toHaveLength(1);
  });

  // Breaks: a protected import stayed prompting every session, or imported without its passphrase.
  it('imports a protected key once and re-seals it with the keychain', async () => {
    const { keyring, store } = setup();
    const locked = await protectPrivateKey(bob.armoredPrivateKey, 'secret');
    await expect(keyring.importOwnKey(locked)).rejects.toMatchObject({ code: 'passphrase-required' });
    await expect(keyring.importOwnKey(locked, 'nope')).rejects.toThrow();
    const [summary] = await keyring.importOwnKey(locked, 'secret');
    expect(summary).toMatchObject({ fingerprint: bob.info.fingerprint, protection: 'keychain', unlocked: true });
    expect(store.getOwnKey(bob.info.fingerprint)!.secret.toString('utf8').startsWith('ENC1:')).toBe(true);
  });

  // Breaks: a public key was accepted as the user's own key (nothing could be decrypted).
  it('rejects a public key as an own key', async () => {
    const { keyring } = setup();
    await expect(keyring.importOwnKey(bob.armoredPublicKey)).rejects.toMatchObject({ code: 'not-private' });
  });

  // Breaks: without a keychain an unprotected import was stored in the clear, or a protected one re-protected wrongly.
  it('without a keychain keeps imported keys passphrase-protected', async () => {
    const { keyring, store } = setup({ keychain: false });
    await expect(keyring.importOwnKey(bob.armoredPrivateKey)).rejects.toMatchObject({ code: 'passphrase-required' });
    // Breaks: a key imported on a computer without a key store is kept under one character.
    await expect(keyring.importOwnKey(bob.armoredPrivateKey, 'fresh')).rejects.toMatchObject({ code: 'passphrase-required' });
    expect(await keyring.listOwnKeys()).toEqual([]);
    await keyring.importOwnKey(bob.armoredPrivateKey, 'fresh and long');
    const protectedCopy = store.getOwnKey(bob.info.fingerprint)!.secret.toString('utf8').slice('LOCK1:'.length);
    expect((await inspectKey(protectedCopy)).isPassphraseProtected).toBe(true);

    const locked = await protectPrivateKey(carol.armoredPrivateKey, 'orig');
    await keyring.importOwnKey(locked, 'orig');
    expect(store.getOwnKey(carol.info.fingerprint)!.secret.toString('utf8')).toBe(`LOCK1:${locked}`);
  });

  // Breaks: re-importing a key reset the sign-by-default choice.
  it('keeps sign-by-default across a re-import', async () => {
    const { keyring } = setup();
    await keyring.importOwnKey(bob.armoredPrivateKey);
    expect(keyring.setSignByDefault(bob.info.fingerprint, true)).toBe(true);
    expect(await keyring.signsByDefault('bob@example.org')).toBe(true);
    await keyring.importOwnKey(bob.armoredPrivateKey);
    expect(await keyring.signsByDefault('BOB@example.org')).toBe(true);
    expect(await keyring.signsByDefault('nobody@example.org')).toBe(false);
  });

  // Breaks: a backup was written unprotected, or a locked key could be exported without unlocking.
  it('exports a passphrase-protected backup and the public key', async () => {
    const { keyring, deps } = setup({ keychain: false });
    const summary = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org', passphrase: 'pw' });
    await expect(keyring.exportOwnKey(summary.fingerprint, '')).rejects.toMatchObject({ code: 'passphrase-required' });
    const backup = await keyring.exportOwnKey(summary.fingerprint, 'backup-pw');
    expect((await inspectKey(backup)).isPassphraseProtected).toBe(true);
    expect(keyring.exportOwnPublicKey(summary.fingerprint)).toContain('PUBLIC KEY');
    await expect(new PgpKeyring(deps).exportOwnKey(summary.fingerprint, 'x')).rejects.toMatchObject({ code: 'locked' });
    expect(() => keyring.exportOwnPublicKey('NOPE')).toThrow(PgpKeyringError);
  });

  // Linux without a keyring (basic_text): a key sealed there before the app
  // could tell is only obfuscated, but still opens. The Encryption tab tells the
  // user to back it up and import the backup. Breaks: that advice leaves the
  // key keychain-sealed (still exposed), or loses its settings.
  it('re-protects a basic_text-sealed key with its backup passphrase on re-import', async () => {
    const { keyring, store, deps } = setup();
    const summary = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    keyring.setSignByDefault(summary.fingerprint, true);
    const basicText: Keychain = { ...fakeKeychain(false), canOpen: () => true };
    const later = new PgpKeyring({ ...deps, keychain: basicText });
    expect((await later.listOwnKeys())[0]).toMatchObject({ protection: 'keychain', unlocked: true });

    const backup = await later.exportOwnKey(summary.fingerprint, 'backup-pw');
    const [reimported] = await later.importOwnKey(backup, 'backup-pw');
    expect(reimported).toMatchObject({ fingerprint: summary.fingerprint, protection: 'passphrase', signByDefault: true });
    const secret = store.getOwnKey(summary.fingerprint)!.secret.toString('utf8');
    expect(secret.startsWith('LOCK1:')).toBe(true);
    expect((await inspectKey(secret.slice('LOCK1:'.length))).isPassphraseProtected).toBe(true);
  });

  // Breaks: a deleted key kept decrypting from the session cache.
  it('deletes a key from the store and from memory', async () => {
    const { keyring } = setup();
    const summary = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    expect(keyring.deleteOwnKey(summary.fingerprint)).toBe(true);
    expect(await keyring.listOwnKeys()).toEqual([]);
    expect(await keyring.signingKeyFor('me@example.org')).toBeNull();
    expect((await keyring.openingKeys(null)).decryptionKeys).toEqual([]);
    await expect(keyring.unlockOwnKey(summary.fingerprint, 'x')).rejects.toMatchObject({ code: 'not-found' });
  });

  // Breaks: unlocking a keychain key (no passphrase) errored instead of being a no-op.
  it('treats unlocking a keychain key as a no-op', async () => {
    const { keyring } = setup();
    const summary = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    await expect(keyring.unlockOwnKey(summary.fingerprint, 'anything')).resolves.toBeUndefined();
  });

  // Breaks: a keychain-sealed key read in a fresh session could not be opened.
  it('opens keychain keys lazily in a new session', async () => {
    const { keyring, deps } = setup();
    await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    const next = new PgpKeyring(deps);
    expect((await next.openingKeys(null)).decryptionKeys).toHaveLength(1);
  });
});

describe('contact keys', () => {
  // Breaks: importing a correspondent's key did not make mail to them encryptable.
  it('imports public keys by hand, one row per address', async () => {
    const { keyring } = setup();
    const added = await keyring.importContactKeys(`${bob.armoredPublicKey}\n${carol.armoredPrivateKey}`);
    expect(added.map((key) => key.email).sort()).toEqual(['bob@example.org', 'carol@example.org']);
    expect(added.every((key) => key.source === 'manual' && !key.isPrivate)).toBe(true);
    expect(await keyring.listContactKeys()).toHaveLength(2);
    expect(keyring.deleteContactKey('bob@example.org', bob.info.fingerprint)).toBe(true);
  });

  const header = (key: GeneratedKey, addr = 'bob@example.org') =>
    readAnyKey(key.armoredPublicKey).then((parsed) =>
      buildAutocryptHeader({ addr, preferEncrypt: 'mutual', keydata: Buffer.from(parsed.write()) }),
    );

  // Breaks: anyone could plant a key for another address by naming it in their Autocrypt header.
  it('records an Autocrypt key only for the From address', async () => {
    const { keyring, store } = setup();
    const value = await header(bob);
    expect(await keyring.recordAutocrypt({ fromAddress: 'mallory@evil.example', header: value, sentAt: '2026-09-01T00:00:00.000Z', vouched: false })).toBe(false);
    expect(await keyring.recordAutocrypt({ fromAddress: 'not a header', header: 'garbage', sentAt: '', vouched: false })).toBe(false);
    expect(await keyring.recordAutocrypt({ fromAddress: 'Bob@Example.org', header: value, sentAt: '2026-09-01T00:00:00.000Z', vouched: false })).toBe(true);
    expect(store.contactKeysFor('bob@example.org')[0]).toMatchObject({
      source: 'autocrypt',
      preferEncrypt: 'mutual',
      lastSeen: '2026-09-01T00:00:00.000Z',
    });
    // The same header again is remembered, not re-parsed or re-written.
    expect(await keyring.recordAutocrypt({ fromAddress: 'bob@example.org', header: value, sentAt: '2026-09-02T00:00:00.000Z', vouched: false })).toBe(true);
    expect(store.contactKeysFor('bob@example.org')[0].lastSeen).toBe('2026-09-01T00:00:00.000Z');
  });

  // Breaks: a header whose keydata is not a key threw out of the sync pipeline.
  it('ignores Autocrypt keydata that is not a key', async () => {
    const { keyring } = setup();
    const value = buildAutocryptHeader({ addr: 'bob@example.org', preferEncrypt: 'mutual', keydata: Buffer.from('not a key') });
    expect(await keyring.recordAutocrypt({ fromAddress: 'bob@example.org', header: value, sentAt: '', vouched: false })).toBe(false);
  });

  // Breaks: an Autocrypt header overrode the key the user imported by hand.
  it('prefers a manual key over a newer Autocrypt one', async () => {
    const { keyring } = setup();
    await keyring.importContactKeys(bob.armoredPublicKey);
    await keyring.recordAutocrypt({ fromAddress: 'bob@example.org', header: await header(bobNew), sentAt: '2026-09-01T00:00:00.000Z', vouched: false });
    const [status] = await keyring.resolveRecipients(['bob@example.org'], { discover: false });
    expect(status).toMatchObject({ status: 'key', source: 'manual', fingerprint: bob.info.fingerprint });
  });

  // Breaks: of two Autocrypt keys, the stale one (seen earlier) was used after the sender rotated.
  it('uses the most recently seen Autocrypt key', async () => {
    const { keyring } = setup();
    await keyring.recordAutocrypt({ fromAddress: 'bob@example.org', header: await header(bobNew), sentAt: '2026-08-01T00:00:00.000Z', vouched: false });
    await keyring.recordAutocrypt({ fromAddress: 'bob@example.org', header: await header(bob), sentAt: '2026-09-01T00:00:00.000Z', vouched: false });
    const [status] = await keyring.resolveRecipients(['bob@example.org'], { discover: false });
    expect(status).toMatchObject({ source: 'autocrypt', fingerprint: bob.info.fingerprint });
  });
});

// LT-006 and LT-019: a forger writes under a contact's address and brings a key of his own along.
describe('a key that only an unproven mail brought', () => {
  const FORGED = '2026-10-01T00:00:00.000Z';
  const offer = async (keyring: PgpKeyring, key: GeneratedKey, vouched: boolean, sentAt: string) =>
    keyring.recordAutocrypt({
      fromAddress: 'bob@example.org',
      header: buildAutocryptHeader({
        addr: 'bob@example.org', preferEncrypt: 'mutual', keydata: Buffer.from((await readAnyKey(key.armoredPublicKey)).write()),
      }),
      sentAt,
      vouched,
    });
  const usedFor = async (keyring: PgpKeyring) => (await keyring.resolveRecipients(['bob@example.org'], { discover: false }))[0];

  // Breaks: the next mail to Bob is encrypted for the forger, and Bob cannot read it.
  it('never replaces a key from a mail that passed, however new it is, also after a restart', async () => {
    const { keyring, deps } = setup();
    await offer(keyring, bob, true, '2026-09-01T00:00:00.000Z');
    await offer(keyring, bobNew, false, FORGED);
    expect(await usedFor(keyring)).toMatchObject({ source: 'autocrypt-verified', fingerprint: bob.info.fingerprint });
    const { keys } = await new PgpKeyring(deps).encryptionKeysFor('me@example.org', ['bob@example.org']);
    expect(keys.map((key) => key.getFingerprint().toUpperCase())).toEqual([bob.info.fingerprint]);
  });

  // Breaks: on a server that writes no verdict no key is ever learned; or the
  // first mail that passes with the same key does not count ("seen already").
  it('is used while there is no better one, and is proven by a later mail that passed', async () => {
    const { keyring } = setup();
    await offer(keyring, bob, false, '2026-08-01T00:00:00.000Z');
    expect(await usedFor(keyring)).toMatchObject({ status: 'key', source: 'autocrypt' });
    await offer(keyring, bob, true, '2026-08-02T00:00:00.000Z');
    expect(await usedFor(keyring)).toMatchObject({ source: 'autocrypt-verified', fingerprint: bob.info.fingerprint });
  });

  // Breaks: a sender who changed their key keeps getting mail for the old one.
  it('still follows a sender to a new key in a mail that passed', async () => {
    const { keyring } = setup();
    await offer(keyring, bob, true, '2026-08-01T00:00:00.000Z');
    await offer(keyring, bobNew, true, '2026-09-01T00:00:00.000Z');
    expect((await usedFor(keyring))).toMatchObject({ fingerprint: bobNew.info.fingerprint });
  });

  // Breaks: after the update every older signed mail stays "Signed, unverified" for good, because the
  // key was learned before the app asked who vouched for it; or old mail brings back a deleted key.
  it('is proven by an older mail that passed, and by nothing else', async () => {
    const { keyring, store, deps } = setup();
    const headerOf = async (key: GeneratedKey, addr = 'bob@example.org') =>
      buildAutocryptHeader({ addr, preferEncrypt: 'mutual', keydata: Buffer.from((await readAnyKey(key.armoredPublicKey)).write()) });
    const prove = async (key: GeneratedKey, over: { fromAddress?: string; header?: string } = {}) =>
      keyring.proveHeldKey({ fromAddress: 'Bob@example.org', header: await headerOf(key), ...over });
    const sources = () => Object.fromEntries(store.contactKeysFor('bob@example.org').map((row) => [row.fingerprint, row.source]));
    // Not held: not learned.
    expect(await prove(bob)).toBe(false);
    expect(sources()).toEqual({});
    await offer(keyring, bob, false, '2026-08-01T00:00:00.000Z');
    await offer(keyring, bobNew, false, FORGED);
    // Nothing readable, somebody else's address, another key than the ones held.
    expect(await prove(bob, { header: 'garbage' })).toBe(false);
    expect(await prove(bob, { header: await headerOf(bob, 'mallory@evil.example') })).toBe(false);
    expect(await prove(bob, { header: buildAutocryptHeader({ addr: 'bob@example.org', preferEncrypt: 'mutual', keydata: Buffer.from('no key') }) })).toBe(false);
    expect(await prove(carol)).toBe(false);
    expect(sources()).toEqual({ [bob.info.fingerprint]: 'autocrypt', [bobNew.info.fingerprint]: 'autocrypt' });

    const onKeysChanged = vi.fn();
    const later = new PgpKeyring({ ...deps, onKeysChanged });
    const proveLater = async () => later.proveHeldKey({ fromAddress: 'bob@example.org', header: await headerOf(bob) });
    expect(await proveLater()).toBe(true);
    expect(onKeysChanged).toHaveBeenCalledOnce();
    expect(later.signerTrust('bob@example.org', bob.info.fingerprint)).toBe('vouched');
    expect(later.signerTrust('bob@example.org', bobNew.info.fingerprint)).toBe('conflicting');
    expect(store.contactKeysFor('bob@example.org').find((row) => row.fingerprint === bob.info.fingerprint)?.lastSeen).toBe('2026-08-01T00:00:00.000Z');
    // Opened again: nothing to write, and no open screen is made to ask again.
    expect(await proveLater()).toBe(false);
    expect(onKeysChanged).toHaveBeenCalledOnce();
    // Deleted by the user: stays deleted.
    later.deleteContactKey('bob@example.org', bob.info.fingerprint);
    expect(await proveLater()).toBe(false);
    expect(sources()).toEqual({ [bobNew.info.fingerprint]: 'autocrypt' });
  });

  // Breaks: a forged mail that brings its own key gets the green "Signed".
  it('says what stands behind a signature, by address and key together', async () => {
    const { keyring, store } = setup();
    const trust = (key: GeneratedKey, from = 'Bob@example.org') => keyring.signerTrust(from, key.info.fingerprint);
    expect(trust(bob)).toBe('unproven');
    await offer(keyring, bobNew, false, FORGED);
    expect(trust(bobNew)).toBe('unproven');
    await offer(keyring, bob, true, '2026-09-01T00:00:00.000Z');
    expect(trust(bob)).toBe('vouched');
    expect(trust(bobNew)).toBe('conflicting');
    // A key vouched for under the forger's own address proves nothing about Bob's.
    store.upsertContactKey({ email: 'mallory@evil.example', fingerprint: bobNew.info.fingerprint, publicKey: bobNew.armoredPublicKey, source: 'autocrypt-verified', preferEncrypt: null, lastSeen: FORGED });
    expect(trust(bobNew)).toBe('conflicting');
    const own = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    expect(keyring.signerTrust('me@example.org', own.fingerprint)).toBe('vouched');
    expect(keyring.confirmContactKey('bob@example.org', bobNew.info.fingerprint)).toBe(true);
    expect(trust(bobNew)).toBe('vouched');
  });

  // Breaks (LT-024, LT-135): an open composer or the Encryption page never hears of a key,
  // or is told of one when nothing has changed.
  it('tells of every change of a key, and of nothing else', async () => {
    const { deps } = setup();
    const onKeysChanged = vi.fn();
    const keyring = new PgpKeyring({ ...deps, onKeysChanged });
    const told = async (act: () => unknown) => {
      onKeysChanged.mockClear();
      await act();
      return onKeysChanged.mock.calls.length > 0;
    };
    expect(await told(() => offer(keyring, bob, true, '2026-09-01T00:00:00.000Z'))).toBe(true);
    expect(await told(() => offer(keyring, bob, true, '2026-09-02T00:00:00.000Z'))).toBe(false);
    expect(await told(() => offer(keyring, bob, false, FORGED))).toBe(false);
    expect(await told(() => keyring.importContactKeys(carol.armoredPublicKey))).toBe(true);
    expect(await told(() => keyring.confirmContactKey('bob@example.org', bob.info.fingerprint))).toBe(true);
    expect(await told(() => keyring.confirmContactKey('bob@example.org', 'NOT HELD'))).toBe(false);
    expect(await told(() => keyring.deleteContactKey('bob@example.org', bob.info.fingerprint))).toBe(true);
    expect(await told(() => keyring.deleteContactKey('bob@example.org', bob.info.fingerprint))).toBe(false);
    let own = '';
    expect(await told(async () => { own = (await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' })).fingerprint; })).toBe(true);
    expect(await told(() => keyring.setSignByDefault(own, true))).toBe(true);
    expect(await told(() => keyring.setSignByDefault('NOT HELD', true))).toBe(false);
    expect(await told(() => keyring.listContactKeys())).toBe(false);
    expect(await told(() => keyring.deleteOwnKey(own))).toBe(true);
    expect(await told(() => keyring.deleteOwnKey(own))).toBe(false);
  });
});

describe('recipients', () => {
  const discovered = (key: GeneratedKey): KeyLookupResult => ({
    key: { source: 'wkd', armoredPublicKey: key.armoredPublicKey, fingerprint: key.info.fingerprint },
    failed: false,
  });

  // Breaks: typing in the To field hit the network without being asked to discover.
  it('does not look anything up unless asked', async () => {
    const { keyring, lookup } = setup();
    expect(await keyring.resolveRecipients(['bob@example.org', 'BOB@example.org', ''], { discover: false })).toEqual([
      { email: 'bob@example.org', status: 'none' },
    ]);
    expect(lookup).not.toHaveBeenCalled();
  });

  // Breaks: a discovered key was not stored, so every send looked it up again.
  it('discovers a key, stores it, and reports its source', async () => {
    const { keyring, lookup, store } = setup({ lookup: async () => discovered(bob) });
    const [status] = await keyring.resolveRecipients(['bob@example.org'], { discover: true });
    expect(status).toEqual({ email: 'bob@example.org', status: 'key', source: 'wkd', fingerprint: bob.info.fingerprint });
    expect(lookup).toHaveBeenCalledWith('bob@example.org', { wkd: true, keyserver: false });
    expect(store.contactKeysFor('bob@example.org')[0].source).toBe('wkd');
  });

  // Breaks: the user's own address was looked up on the network, or reported as keyless.
  it('resolves the user\'s own address from the own keyring', async () => {
    const { keyring, lookup } = setup();
    const summary = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    const [status] = await keyring.resolveRecipients(['me@example.org'], { discover: true });
    expect(status).toMatchObject({ status: 'key', source: 'own', fingerprint: summary.fingerprint });
    expect(lookup).not.toHaveBeenCalled();
  });

  // Breaks: an unreadable settings store let addresses leak to WKD / the keyserver.
  it('fails closed when the settings cannot be read, and skips lookups turned off', async () => {
    const unreadable = setup({
      prefs: () => {
        throw new Error('db locked');
      },
    });
    // Not "no key": nobody was asked, and the composer must not send in the clear on it.
    expect((await unreadable.keyring.resolveRecipients(['bob@example.org'], { discover: true }))[0].status).toBe('unknown');
    expect(unreadable.lookup).not.toHaveBeenCalled();

    const off = setup({ prefs: () => ({ wkdLookup: false, keyserverLookup: false, autoEncrypt: true }) });
    expect((await off.keyring.resolveRecipients(['bob@example.org'], { discover: true }))[0].status).toBe('none');
    expect(off.lookup).not.toHaveBeenCalled();
  });

  // Breaks (gaps-2): a lookup that failed reads as "no key", now or for the five
  // minutes it is remembered, and the message goes out in the clear; or it
  // cannot be made again for a message that waits for it.
  it('says "unknown" after a failed lookup, and asks again only when told to', async () => {
    const answers: KeyLookupResult[] = [{ key: null, failed: true }, { key: null, failed: true }, discovered(bob)];
    const { keyring, lookup } = setup({ lookup: async () => answers.shift()! });
    const status = async (retryFailed?: boolean) => (await keyring.resolveRecipients(['bob@example.org'], { discover: true, retryFailed }))[0].status;
    expect([await status(), await status()]).toEqual(['unknown', 'unknown']);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await status(true)).toBe('unknown');
    expect(await status(true)).toBe('key');
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  // Breaks: a message that waits makes the app ask again about an address that
  // is known to have no key, at every try.
  it('does not ask again about an address without a key', async () => {
    const { keyring, lookup } = setup();
    for (let i = 0; i < 3; i++) {
      expect((await keyring.resolveRecipients(['bob@example.org'], { discover: true, retryFailed: true }))[0].status).toBe('none');
    }
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  // Breaks: every keystroke re-queried a server that already said "no key", or an outage was cached for an hour.
  it('remembers "no key" for an hour and a failed lookup for five minutes', async () => {
    const answers: KeyLookupResult[] = [{ key: null, failed: false }, { key: null, failed: true }, discovered(bob)];
    const { keyring, lookup, clock } = setup({ lookup: async () => answers.shift()! });
    await keyring.resolveRecipients(['bob@example.org'], { discover: true });
    await keyring.resolveRecipients(['bob@example.org'], { discover: true });
    expect(lookup).toHaveBeenCalledTimes(1);
    clock.now += NO_KEY_TTL_MS + 1;
    await keyring.resolveRecipients(['bob@example.org'], { discover: true });
    expect(lookup).toHaveBeenCalledTimes(2);
    clock.now += FAILED_LOOKUP_TTL_MS - 1;
    await keyring.resolveRecipients(['bob@example.org'], { discover: true });
    expect(lookup).toHaveBeenCalledTimes(2);
    clock.now += 2;
    expect((await keyring.resolveRecipients(['bob@example.org'], { discover: true }))[0].status).toBe('key');
  });

  // Breaks: importing a key after a "no key" answer still showed the recipient as keyless for an hour.
  it('an import clears the negative lookup memo', async () => {
    const { keyring, lookup } = setup();
    await keyring.resolveRecipients(['bob@example.org'], { discover: true });
    await keyring.importContactKeys(bob.armoredPublicKey);
    expect((await keyring.resolveRecipients(['bob@example.org'], { discover: true }))[0].status).toBe('key');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  // Breaks: the Sent copy was not encrypted to the sender (unreadable to them), or a keyless
  // recipient was silently dropped instead of blocking the send.
  it('encrypts to every recipient plus the sender, and lists who is missing', async () => {
    const { keyring } = setup();
    const me = await keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    await keyring.importContactKeys(bob.armoredPublicKey);
    const full = await keyring.encryptionKeysFor('me@example.org', ['Bob@example.org', 'bob@example.org']);
    expect(full.missing).toEqual([]);
    expect(full.keys.map((key) => key.getFingerprint().toUpperCase())).toEqual([bob.info.fingerprint, me.fingerprint]);
    const partial = await keyring.encryptionKeysFor('me@example.org', ['bob@example.org', 'carol@example.org']);
    expect(partial.missing).toEqual(['carol@example.org']);
    const noSelf = await keyring.encryptionKeysFor('other@example.org', ['me@example.org']);
    expect(noSelf.keys).toHaveLength(1);
  });

  // Breaks: a verifying reader lacked the sender's key, reporting every good signature as unknown.
  it('offers the sender\'s held keys for verification', async () => {
    const { keyring } = setup();
    await keyring.importContactKeys(bob.armoredPublicKey);
    expect((await keyring.openingKeys('bob@example.org')).verificationKeys).toHaveLength(1);
    expect((await keyring.openingKeys(null)).verificationKeys).toHaveLength(0);
  });
});

// A keychain that EXISTS (canOpen is true) but will not decrypt this key:
// macOS Keychain access denied, a locked or re-created Linux keyring, a profile
// copied from another machine. Through the real keyring, so the error the user
// reads is the one the seal throws, not a stand-in.
describe('a keychain that is there but refuses to decrypt', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A key generated and sealed normally, then reopened by a keyring whose keychain refuses. */
  const refusingKeyring = async () => {
    const first = setup();
    await first.keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' });
    const keychain: Keychain = {
      ...fakeKeychain(),
      decrypt: () => {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      },
    };
    // A fresh keyring: the first one still holds the key it just generated, opened.
    return { keyring: new PgpKeyring({ ...first.deps, keychain }), own: (await first.keyring.ownPublicKeyFor('me@example.org'))! };
  };
  // As app.log prints them: objects through util.inspect.
  const warnLines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.map((call) => call.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '));

  // Changed deliberately (CASA 4.1.4): the reader used to show a keychain
  // sentence of its own here.
  // Breaks: a keychain refusal reads differently from any other OpenPGP
  // failure, or safeStorage's text reaches the log.
  it('the reader shows the one sentence, and the log names only class and code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { keyring, own } = await refusingKeyring();
    const raw = Buffer.concat([
      Buffer.from('From: Bob <bob@example.org>\r\nTo: me@example.org\r\nSubject: hi\r\n'),
      await encryptOutgoingMime(Buffer.from('Content-Type: text/plain\r\n\r\nsecret\r\n'), { encryptionKeys: [own] }),
    ]).toString('latin1');
    const reader = new PgpReader({ keyring: () => keyring, source: async () => ({ raw, fromAddress: 'bob@example.org' }) });

    expect(await reader.open('e1')).toEqual({ ok: false, code: 'failed', error: PGP_FAILURE_MESSAGE });
    expect(warnLines(warn)).toEqual([
      expect.stringContaining('(Error)'),
      expect.stringMatching(/Could not open OpenPGP message e1 .*SealError.*keychain-unavailable/),
    ]);
    expect(warnLines(warn).join('\n')).not.toContain('safeStorage');
  });

  // Changed deliberately (CASA 4.1.4): the send used to fail with "Could not sign the message: <keychain sentence>".
  // Breaks: a signed send hides nothing less than any other failure — or, worse,
  // is retried as transient and goes out unsigned.
  it('a signed send fails permanently with the one sentence', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { keyring } = await refusingKeyring();
    const transform = pgpOutgoingTransform(keyring, { request: { encrypt: false, sign: true }, preferEncrypt: false });

    const error = await transform(Buffer.from('From: me@example.org\r\nSubject: hi\r\n\r\nhello\r\n'), {
      fromHeader: 'Me <me@example.org>',
      recipients: ['bob@example.org'],
    }).catch((e) => e);

    expect(error).toBeInstanceOf(OutgoingMimeError);
    expect(error).toMatchObject({ transient: false, message: PGP_FAILURE_MESSAGE });
  });
});

// Every refusal of the real keyring, through the real errors it throws.
describe('keyring refusals (CASA 4.1.4)', () => {
  afterEach(() => vi.restoreAllMocks());

  // Breaks: a refusal reads differently from another (a sentence naming the
  // cause), or names a key or an address — the locked-key refusal used to say
  // "The key for <address> is locked".
  it('every refusal carries the one sentence and its code, and no address', async () => {
    const withKeychain = setup();
    const noKeychain = setup({ keychain: false });
    const locked = await protectPrivateKey(bob.armoredPrivateKey, 'secret');
    const generated = await noKeychain.keyring.generateOwnKey({ name: 'Me', email: 'me@example.org', passphrase: 'pw' });
    const nextSession = new PgpKeyring(noKeychain.deps);
    const refusals: Array<[() => Promise<unknown>, string]> = [
      [() => noKeychain.keyring.generateOwnKey({ name: 'Me', email: 'me@example.org' }), 'passphrase-required'],
      [() => withKeychain.keyring.importOwnKey(locked), 'passphrase-required'],
      [() => noKeychain.keyring.importOwnKey(carol.armoredPrivateKey), 'passphrase-required'],
      [() => withKeychain.keyring.exportOwnKey(generated.fingerprint, ''), 'passphrase-required'],
      [() => withKeychain.keyring.unlockOwnKey('NOPE', 'x'), 'not-found'],
      [() => nextSession.exportOwnKey(generated.fingerprint, 'backup'), 'locked'],
      [() => nextSession.signingKeyFor('me@example.org'), 'locked'],
      [() => nextSession.unlockOwnKey(generated.fingerprint, 'wrong'), 'bad-passphrase'],
      [() => withKeychain.keyring.importOwnKey(locked, 'wrong'), 'bad-passphrase'],
      [() => withKeychain.keyring.importOwnKey(bob.armoredPublicKey), 'not-private'],
      [() => withKeychain.keyring.importOwnKey('-----BEGIN PGP PRIVATE KEY BLOCK-----\njunk'), 'bad-key'],
      [() => withKeychain.keyring.importContactKeys('-----BEGIN PGP PUBLIC KEY BLOCK-----\njunk'), 'bad-key'],
    ];
    for (const [refusal, code] of refusals) {
      const error = (await refusal().catch((e) => e)) as Error & { code: string };
      expect(error).toBeInstanceOf(Error);
      expect({ code: error.code, message: error.message }).toEqual({ code, message: PGP_FAILURE_MESSAGE });
      expect(String(error.stack)).not.toMatch(/@example\.org/);
    }
  });

  // Breaks: the address of a locked key (or a library message) reaches app.log through a send that needed it.
  it('a send that needs a locked key logs neither the address nor any sentence', async () => {
    const { deps, keyring } = setup({ keychain: false });
    await keyring.generateOwnKey({ name: 'Me', email: 'sentinel-locked@example.org', passphrase: 'pw' });
    const transform = pgpOutgoingTransform(new PgpKeyring(deps), { request: { encrypt: false, sign: true }, preferEncrypt: false });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const error = await transform(Buffer.from('From: sentinel-locked@example.org\r\nSubject: hi\r\n\r\nhello\r\n'), {
        fromHeader: 'Me <sentinel-locked@example.org>',
        recipients: ['bob@example.org'],
      }).catch((e) => e);
      // The fixed "unlock, then retry" text and the `locked` code; still no address.
      expect(error).toMatchObject({ transient: false, message: PGP_UNLOCK_THEN_RETRY_MESSAGE, code: 'locked' });
      expect(logs.containing('sentinel-locked')).toEqual([]);
      expect(logs.containing("Could not sign an outgoing message { name: 'PgpKeyringError', code: 'locked' }")).toHaveLength(1);
    } finally {
      logs.stop();
    }
  });
});
