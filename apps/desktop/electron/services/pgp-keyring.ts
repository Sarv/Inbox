/**
 * The OpenPGP keyring: the user's own key pairs and everybody else's public
 * keys, and the decisions made from them — which key opens a message, which
 * key a recipient's mail is encrypted to, which key signs.
 *
 * PRIVATE KEYS. Sealed by the OS keychain where there is one, so they open
 * without a prompt (pgp-secret-seal.ts). Where there is none (Linux without a
 * Secret Service) the key stays passphrase-protected on disk and is unlocked
 * once per session, in memory only. A key imported WITH a passphrase is
 * unlocked once, then re-sealed by the keychain.
 *
 * WHICH KEY FOR A RECIPIENT. By where it came from, most trusted first:
 * imported or confirmed by the user, the recipient's own domain (WKD),
 * keys.openpgp.org (which verifies the address), then Autocrypt: first keys
 * from mail the sender's domain vouched for, last those from mail nobody
 * vouched for (a header anyone who can type that address could have written).
 * Within a tier the newest usable key wins; for Autocrypt, the most recently
 * SEEN one, as the spec says. The same tiers say what a signature is worth
 * (`signerTrust`).
 *
 * NETWORK. Only `resolveRecipients({ discover: true })` looks anything up, and
 * only as far as the user's settings allow; an unreadable settings store asks
 * nobody. Answers are remembered for the session — "no key" for an hour, a
 * failed lookup for five minutes — so typing in the To field does not hammer
 * anybody's server. A failed lookup is reported as `unknown`, never as "no
 * key": the composer must not send in the clear on it.
 */
import {
  generateKeyPair,
  inspectKey,
  parseAutocryptHeader,
  PGP_FAILURE_MESSAGE,
  PgpKeyError,
  pickEncryptionKey,
  protectPrivateKey,
  publicKeyOf,
  readAllKeys,
  readAnyKey,
  readUnlockedPrivateKey,
  unlockPrivateKey,
  type PgpKeyInfo,
  type PgpKeySource,
  type PgpOpenKeys,
  type PgpPrefs,
} from '@sarvinbox/core/pgp';

import { isLongEnoughPassphrase } from '../../src/config/pgp-passphrase';

import type { KeyLookupPolicy, KeyLookupResult } from './pgp-key-lookup';
import {
  normalizeEmail,
  type AutocryptPreferEncrypt,
  type ContactKeyRow,
  type OwnKeyProtection,
  type OwnKeyRow,
  type PgpKeyStore,
} from './pgp-key-store';
import { sealWithKeychain, sealWithPassphrase, unseal, type Keychain } from './pgp-secret-seal';

type PublicKey = Awaited<ReturnType<typeof readAnyKey>>;
type PrivateKey = Awaited<ReturnType<typeof readUnlockedPrivateKey>>;

export const NO_KEY_TTL_MS = 60 * 60 * 1000;
export const FAILED_LOOKUP_TTL_MS = 5 * 60 * 1000;

/** Source tiers, most trusted first. */
const SOURCE_ORDER: readonly PgpKeySource[] = ['manual', 'wkd', 'keyserver', 'autocrypt-verified', 'autocrypt'];

/** Only a mail nobody vouched for brought it: anyone may have made this key. */
const isUnproven = (source: PgpKeySource): boolean => source === 'autocrypt';

/**
 * What stands behind the key that signed a message, for the address in From:
 * - `vouched`: the user's own, imported or confirmed by them, from a key
 *   directory, or from a mail the sender's domain vouched for.
 * - `unproven`: only a mail nobody vouched for brought it — perhaps this very
 *   one. Its signature says nothing about who wrote the message.
 * - `conflicting`: unproven, and another key of this sender IS vouched for.
 */
export type PgpSignerTrust = 'vouched' | 'unproven' | 'conflicting';

/**
 * Why the keyring refused — for the caller's branch and the local log only:
 * - `passphrase-required`: a passphrase is needed and none was given.
 * - `not-found`: no such own key, or none for the address.
 * - `locked`: the key needed is passphrase-protected and not unlocked this session.
 */
export type PgpKeyringErrorCode = 'passphrase-required' | 'not-found' | 'locked';

/**
 * A keyring refusal. Its message is always PGP_FAILURE_MESSAGE, whatever the
 * cause (CASA 4.1.4) — it names no key and no address; the cause is the code.
 */
export class PgpKeyringError extends Error {
  constructor(public readonly code: PgpKeyringErrorCode) {
    super(PGP_FAILURE_MESSAGE);
    this.name = 'PgpKeyringError';
  }
}

export interface OwnKeySummary extends PgpKeyInfo {
  email: string;
  protection: OwnKeyProtection;
  signByDefault: boolean;
  /** False only for a passphrase-protected key not yet unlocked this session. */
  unlocked: boolean;
  addedAt: string;
}

export interface ContactKeySummary extends PgpKeyInfo {
  email: string;
  source: PgpKeySource;
  preferEncrypt: AutocryptPreferEncrypt | null;
  firstSeen: string;
  lastSeen: string;
}

export type RecipientKeyStatus =
  | { email: string; status: 'key'; source: PgpKeySource | 'own'; fingerprint: string }
  /**
   * `none`: everyone the settings allow was asked, and there is no key.
   * `unknown`: a lookup failed, so nobody can say. Both read the same on screen
   * (CASA 4.1.4), but only `none` lets a message go out in the clear by itself.
   */
  | { email: string; status: 'none' | 'unknown' };

export interface PgpKeyringDeps {
  store: PgpKeyStore;
  keychain: Keychain;
  /** Network lookup for one address. */
  lookup: (email: string, policy: KeyLookupPolicy) => Promise<KeyLookupResult>;
  /** The user's preferences. THROWS when they cannot be read. */
  prefs: () => PgpPrefs;
  /** Wall clock, ms since the epoch. */
  now: () => number;
  /** Told whenever a key was added, changed or removed, so open screens ask again. */
  onKeysChanged?: () => void;
}

interface LookupMemo {
  until: number;
  /** What the lookup ended with. */
  status: 'none' | 'unknown';
}

export class PgpKeyring {
  /** Opened private keys, by fingerprint. Session memory only. */
  private readonly opened = new Map<string, PrivateKey>();
  private readonly infoCache = new Map<string, PgpKeyInfo>();
  private readonly lookupMemo = new Map<string, LookupMemo>();
  /** address → the Autocrypt keydata (and how it was vouched for) last recorded this session, to skip re-parsing it on every message. */
  private readonly autocryptSeen = new Map<string, string>();

  constructor(private readonly deps: PgpKeyringDeps) {}

  keychainAvailable(): boolean {
    return this.deps.keychain.isAvailable();
  }

  private changed(): void {
    this.deps.onKeysChanged?.();
  }

  private iso(): string {
    return new Date(this.deps.now()).toISOString();
  }

  private async infoOf(fingerprint: string, armored: string): Promise<PgpKeyInfo> {
    const cached = this.infoCache.get(fingerprint);
    if (cached) return cached;
    const info = await inspectKey(armored);
    this.infoCache.set(fingerprint, info);
    return info;
  }

  // =============================================================== own keys

  async listOwnKeys(): Promise<OwnKeySummary[]> {
    return Promise.all(this.deps.store.listOwnKeys().map((row) => this.summarizeOwn(row)));
  }

  private async summarizeOwn(row: OwnKeyRow): Promise<OwnKeySummary> {
    const info = await this.infoOf(row.fingerprint, row.publicKey);
    return {
      ...info,
      // The row's own flags describe how it is STORED; the public half says nothing about that.
      isPrivate: true,
      isPassphraseProtected: row.protection === 'passphrase',
      email: row.email,
      protection: row.protection,
      signByDefault: row.signByDefault,
      unlocked: row.protection === 'keychain' || this.opened.has(row.fingerprint),
      addedAt: row.addedAt,
    };
  }

  async generateOwnKey(input: { name: string; email: string; passphrase?: string }): Promise<OwnKeySummary> {
    const useKeychain = this.keychainAvailable();
    if (!useKeychain && !input.passphrase) {
      throw new PgpKeyringError('passphrase-required');
    }
    const generated = await generateKeyPair({
      name: input.name,
      email: input.email,
      passphrase: useKeychain ? undefined : input.passphrase,
    });
    if (useKeychain) return this.storeOwn(generated.armoredPrivateKey, null);
    const unlocked = await unlockPrivateKey(generated.armoredPrivateKey, input.passphrase as string);
    return this.storeOwn(unlocked, generated.armoredPrivateKey);
  }

  /**
   * Import one or more private keys. A protected key needs its passphrase once;
   * where a keychain exists it is then stored keychain-sealed. Where none
   * exists the key must end up passphrase-protected: a protected key is kept
   * as it came, an unprotected one is protected with the passphrase given.
   */
  async importOwnKey(armored: string, passphrase?: string): Promise<OwnKeySummary[]> {
    const keys = (await readAllKeys(armored)).filter((key) => key.isPrivate());
    if (keys.length === 0) {
      throw new PgpKeyError('not-private');
    }
    const useKeychain = this.keychainAvailable();
    const imported: OwnKeySummary[] = [];
    for (const key of keys) {
      const original = key.armor();
      const protectedOnDisk = (await inspectKey(original)).isPassphraseProtected;
      if (protectedOnDisk && !passphrase) {
        throw new PgpKeyringError('passphrase-required');
      }
      const unlocked = protectedOnDisk ? await unlockPrivateKey(original, passphrase as string) : original;
      if (useKeychain) {
        imported.push(await this.storeOwn(unlocked, null));
        continue;
      }
      // A key with none of its own gets this one, so it is held to what a new key's is.
      if (!passphrase || (!protectedOnDisk && !isLongEnoughPassphrase(passphrase))) throw new PgpKeyringError('passphrase-required');
      const lockedCopy = protectedOnDisk ? original : await protectPrivateKey(unlocked, passphrase);
      imported.push(await this.storeOwn(unlocked, lockedCopy));
    }
    return imported;
  }

  /**
   * Persist an own key. `lockedCopy` null = keychain-seal `unlockedArmored`;
   * otherwise store the protected copy and keep the unlocked key in memory.
   */
  private async storeOwn(unlockedArmored: string, lockedCopy: string | null): Promise<OwnKeySummary> {
    const privateKey = await readUnlockedPrivateKey(unlockedArmored);
    const info = await inspectKey(privateKey);
    const publicArmored = await publicKeyOf(unlockedArmored);
    const existing = this.deps.store.getOwnKey(info.fingerprint);
    const row: OwnKeyRow = {
      fingerprint: info.fingerprint,
      email: info.emails[0] ?? '',
      publicKey: publicArmored,
      secret: lockedCopy === null ? sealWithKeychain(this.deps.keychain, unlockedArmored) : sealWithPassphrase(lockedCopy),
      protection: lockedCopy === null ? 'keychain' : 'passphrase',
      signByDefault: existing?.signByDefault ?? false,
      createdAt: info.createdAt,
      addedAt: existing?.addedAt ?? this.iso(),
    };
    this.deps.store.putOwnKey(row);
    this.infoCache.delete(info.fingerprint);
    this.opened.set(info.fingerprint, privateKey);
    this.changed();
    return this.summarizeOwn(row);
  }

  private requireOwn(fingerprint: string): OwnKeyRow {
    const row = this.deps.store.getOwnKey(fingerprint);
    if (!row) throw new PgpKeyringError('not-found');
    return row;
  }

  /** Unlock a passphrase-protected own key for the rest of this session. */
  async unlockOwnKey(fingerprint: string, passphrase: string): Promise<void> {
    const row = this.requireOwn(fingerprint);
    const sealed = unseal(this.deps.keychain, row.secret);
    if (sealed.protection === 'keychain') return;
    const unlocked = await unlockPrivateKey(sealed.armoredProtectedKey, passphrase);
    this.opened.set(fingerprint, await readUnlockedPrivateKey(unlocked));
  }

  /** The private key, opened, or null when it is passphrase-locked and not yet unlocked. */
  private async openOwn(row: OwnKeyRow): Promise<PrivateKey | null> {
    const cached = this.opened.get(row.fingerprint);
    if (cached) return cached;
    const sealed = unseal(this.deps.keychain, row.secret);
    if (sealed.protection === 'passphrase') return null;
    const privateKey = await readUnlockedPrivateKey(sealed.armoredPrivateKey);
    this.opened.set(row.fingerprint, privateKey);
    return privateKey;
  }

  /** A backup of an own key, protected with `passphrase` whatever it is protected with here. */
  async exportOwnKey(fingerprint: string, passphrase: string): Promise<string> {
    if (!passphrase) throw new PgpKeyringError('passphrase-required');
    const row = this.requireOwn(fingerprint);
    const privateKey = await this.openOwn(row);
    if (!privateKey) throw new PgpKeyringError('locked');
    return protectPrivateKey(privateKey.armor(), passphrase);
  }

  exportOwnPublicKey(fingerprint: string): string {
    return this.requireOwn(fingerprint).publicKey;
  }

  deleteOwnKey(fingerprint: string): boolean {
    this.opened.delete(fingerprint);
    this.infoCache.delete(fingerprint);
    const deleted = this.deps.store.deleteOwnKey(fingerprint);
    if (deleted) this.changed();
    return deleted;
  }

  setSignByDefault(fingerprint: string, on: boolean): boolean {
    const found = this.deps.store.setSignByDefault(fingerprint, on);
    if (found) this.changed();
    return found;
  }

  /** Own keys whose user IDs carry `email`, newest first. */
  private async ownRowsFor(email: string): Promise<OwnKeyRow[]> {
    const wanted = normalizeEmail(email);
    const rows = this.deps.store.listOwnKeys();
    const infos = await Promise.all(rows.map((row) => this.infoOf(row.fingerprint, row.publicKey)));
    return rows
      .filter((_, index) => infos[index].emails.includes(wanted) && !infos[index].isRevoked && !infos[index].isExpired)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** The newest own public key for `email`, for Autocrypt and for encrypting the Sent copy. */
  async ownPublicKeyFor(email: string): Promise<PublicKey | null> {
    const [row] = await this.ownRowsFor(email);
    return row ? readAnyKey(row.publicKey) : null;
  }

  /** Whether signing is on by default for mail sent as `email`. */
  async signsByDefault(email: string): Promise<boolean> {
    const [row] = await this.ownRowsFor(email);
    return row?.signByDefault ?? false;
  }

  /**
   * The key to sign mail from `email` with. Null when the user has no key for
   * that address; THROWS `locked` when the only one is locked, so the send
   * fails rather than going out unsigned.
   */
  async signingKeyFor(email: string): Promise<PrivateKey | null> {
    const rows = await this.ownRowsFor(email);
    if (rows.length === 0) return null;
    for (const row of rows) {
      const key = await this.openOwn(row);
      if (key) return key;
    }
    throw new PgpKeyringError('locked');
  }

  /**
   * Keys to open a message with. Every own key: a message may be encrypted to
   * any of them, whichever account it arrived in. Verification keys are the
   * user's own plus every key held for the sender's address.
   */
  async openingKeys(senderEmail: string | null): Promise<PgpOpenKeys> {
    const decryptionKeys: PrivateKey[] = [];
    const lockedKeys: PrivateKey[] = [];
    const verificationKeys: PublicKey[] = [];
    for (const row of this.deps.store.listOwnKeys()) {
      verificationKeys.push(await readAnyKey(row.publicKey));
      const opened = await this.openOwn(row);
      if (opened) decryptionKeys.push(opened);
      else lockedKeys.push(await this.readLocked(row));
    }
    if (senderEmail) {
      for (const contact of this.deps.store.contactKeysFor(senderEmail)) {
        verificationKeys.push(await readAnyKey(contact.publicKey));
      }
    }
    return { decryptionKeys, lockedKeys, verificationKeys };
  }

  /**
   * What stands behind the key a message from `senderEmail` was signed with —
   * by the (address, key) pair, never by the key alone: a key vouched for under
   * one address says nothing about another address it also claims.
   */
  signerTrust(senderEmail: string, signerFingerprint: string): PgpSignerTrust {
    if (this.deps.store.getOwnKey(signerFingerprint)) return 'vouched';
    const rows = this.deps.store.contactKeysFor(senderEmail);
    const signer = rows.find((row) => row.fingerprint === signerFingerprint);
    if (signer && !isUnproven(signer.source)) return 'vouched';
    return rows.some((row) => !isUnproven(row.source)) ? 'conflicting' : 'unproven';
  }

  private async readLocked(row: OwnKeyRow): Promise<PrivateKey> {
    const sealed = unseal(this.deps.keychain, row.secret);
    const armored = sealed.protection === 'passphrase' ? sealed.armoredProtectedKey : sealed.armoredPrivateKey;
    return (await readAnyKey(armored)) as PrivateKey;
  }

  // =========================================================== contact keys

  async listContactKeys(): Promise<ContactKeySummary[]> {
    return Promise.all(this.deps.store.listContactKeys().map((row) => this.summarizeContact(row)));
  }

  private async summarizeContact(row: ContactKeyRow): Promise<ContactKeySummary> {
    const info = await this.infoOf(row.fingerprint, row.publicKey);
    return {
      ...info,
      email: row.email,
      source: row.source,
      preferEncrypt: row.preferEncrypt,
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
    };
  }

  /** Import other people's public keys by hand — one row per key and address. */
  async importContactKeys(armored: string): Promise<ContactKeySummary[]> {
    const keys = await readAllKeys(armored);
    const added: ContactKeySummary[] = [];
    for (const key of keys) {
      const publicArmored = key.isPrivate() ? key.toPublic().armor() : key.armor();
      const info = await inspectKey(publicArmored);
      for (const email of info.emails) {
        this.storeContact(email, info.fingerprint, publicArmored, 'manual', null);
        added.push(...(await this.contactSummariesFor(email, info.fingerprint)));
      }
    }
    return added;
  }

  private async contactSummariesFor(email: string, fingerprint: string): Promise<ContactKeySummary[]> {
    const rows = this.deps.store.contactKeysFor(email).filter((row) => row.fingerprint === fingerprint);
    return Promise.all(rows.map((row) => this.summarizeContact(row)));
  }

  private storeContact(
    email: string,
    fingerprint: string,
    publicKey: string,
    source: PgpKeySource,
    preferEncrypt: AutocryptPreferEncrypt | null,
    seenAt: string = this.iso(),
  ): void {
    const written = this.deps.store.upsertContactKey({ email, fingerprint, publicKey, source, preferEncrypt, lastSeen: seenAt });
    this.infoCache.delete(fingerprint);
    this.lookupMemo.delete(normalizeEmail(email));
    if (written) this.changed();
  }

  /** The user compared the key's fingerprint with its owner. False when that key is not held. */
  confirmContactKey(email: string, fingerprint: string): boolean {
    const confirmed = this.deps.store.confirmContactKey(email, fingerprint);
    if (confirmed) this.changed();
    return confirmed;
  }

  deleteContactKey(email: string, fingerprint: string): boolean {
    this.autocryptSeen.delete(normalizeEmail(email));
    const deleted = this.deps.store.deleteContactKey(email, fingerprint);
    if (deleted) this.changed();
    return deleted;
  }

  /**
   * Record the key an incoming message's Autocrypt header offers. Only the
   * header for the message's own From address counts (the spec's rule — a
   * header naming anyone else is ignored), and only a key that can encrypt.
   * `vouched`: the sender's domain vouched for the message; without it the key
   * is held as unproven. Returns whether a key was recorded.
   */
  async recordAutocrypt(input: { fromAddress: string; header: string; sentAt: string; vouched: boolean }): Promise<boolean> {
    const parsed = parseAutocryptHeader(input.header);
    const from = normalizeEmail(input.fromAddress);
    if (!parsed || parsed.addr !== from) return false;
    const source: PgpKeySource = input.vouched ? 'autocrypt-verified' : 'autocrypt';
    // The source is part of it: the same key in a mail that passed is news.
    const digest = `${source} ${parsed.keydata.toString('base64')}`;
    if (this.autocryptSeen.get(from) === digest) return true;
    const offered = await this.usableKeyIn(parsed.keydata);
    if (!offered) return false;
    this.storeContact(from, offered.fingerprint, offered.publicKey, source, parsed.preferEncrypt, input.sentAt);
    this.autocryptSeen.set(from, digest);
    return true;
  }

  /**
   * A stored mail the sender's domain vouched for carries this Autocrypt
   * header: a key held for the address as unproven, because it was learned
   * before the app told the two apart, is proven by it. Only that: a key the
   * user deleted, or never had, is not learned from old mail.
   */
  async proveHeldKey(input: { fromAddress: string; header: string }): Promise<boolean> {
    const from = normalizeEmail(input.fromAddress);
    const unproven = this.deps.store.contactKeysFor(from).filter((row) => isUnproven(row.source));
    if (unproven.length === 0) return false;
    const parsed = parseAutocryptHeader(input.header);
    const offered = parsed?.addr === from ? await this.usableKeyIn(parsed.keydata) : null;
    const held = unproven.find((row) => row.fingerprint === offered?.fingerprint);
    if (!parsed || !offered || !held) return false;
    this.storeContact(from, held.fingerprint, offered.publicKey, 'autocrypt-verified', parsed.preferEncrypt, held.lastSeen);
    return true;
  }

  /** The public key in an Autocrypt header, or null when it is none, or none mail can be encrypted to. */
  private async usableKeyIn(keydata: Buffer): Promise<{ fingerprint: string; publicKey: string } | null> {
    let key: PublicKey;
    try {
      key = await readAnyKey(keydata);
    } catch {
      return null;
    }
    const info = await inspectKey(key);
    if (!info.canEncrypt || info.isRevoked || info.isExpired) return null;
    return { fingerprint: info.fingerprint, publicKey: key.isPrivate() ? key.toPublic().armor() : key.armor() };
  }

  // ============================================================ recipients

  /** The key mail to `email` is encrypted to, by source tier. */
  private async contactKeyFor(email: string): Promise<{ key: PublicKey; source: PgpKeySource } | null> {
    const rows = this.deps.store.contactKeysFor(email);
    for (const source of SOURCE_ORDER) {
      const tier = rows.filter((row) => row.source === source);
      if (tier.length === 0) continue;
      const keys = await Promise.all(tier.map((row) => readAnyKey(row.publicKey)));
      const picked =
        source === 'autocrypt' || source === 'autocrypt-verified'
          ? await this.firstUsable(keys, email)
          : await pickEncryptionKey(keys, email);
      if (picked) return { key: picked, source };
    }
    return null;
  }

  /** The first usable key in the order given (Autocrypt rows come most-recently-seen first). */
  private async firstUsable(keys: PublicKey[], email: string): Promise<PublicKey | null> {
    for (const key of keys) {
      const picked = await pickEncryptionKey([key], email);
      if (picked) return picked;
    }
    return null;
  }

  /**
   * Where each recipient stands, looking keys up on the network only when asked
   * and allowed. `retryFailed`: a lookup that failed is made again now, for a
   * message that waits for it.
   */
  async resolveRecipients(emails: string[], options: { discover: boolean; retryFailed?: boolean }): Promise<RecipientKeyStatus[]> {
    const unique = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
    return Promise.all(unique.map((email) => this.resolveOne(email, options)));
  }

  private async resolveOne(email: string, options: { discover: boolean; retryFailed?: boolean }): Promise<RecipientKeyStatus> {
    const own = await this.ownPublicKeyFor(email);
    if (own) return { email, status: 'key', source: 'own', fingerprint: own.getFingerprint().toUpperCase() };
    const held = await this.contactKeyFor(email);
    if (held) return { email, status: 'key', source: held.source, fingerprint: held.key.getFingerprint().toUpperCase() };
    if (!options.discover) return { email, status: 'none' };
    const found = await this.discover(email, options.retryFailed === true);
    return typeof found === 'string' ? { email, status: found } : { email, status: 'key', ...found };
  }

  private async discover(email: string, retryFailed: boolean): Promise<{ source: PgpKeySource; fingerprint: string } | LookupMemo['status']> {
    const memo = this.lookupMemo.get(email);
    if (memo && memo.until > this.deps.now() && !(retryFailed && memo.status === 'unknown')) return memo.status;
    let prefs: PgpPrefs;
    try {
      prefs = this.deps.prefs();
    } catch {
      // Fail closed: nothing leaves the machine on settings nobody can read,
      // and nobody was asked, so nothing says there is no key.
      return 'unknown';
    }
    const policy = { wkd: prefs.wkdLookup, keyserver: prefs.keyserverLookup };
    if (!policy.wkd && !policy.keyserver) return 'none';
    const result = await this.deps.lookup(email, policy);
    if (!result.key) {
      const status = result.failed ? 'unknown' : 'none';
      this.lookupMemo.set(email, { status, until: this.deps.now() + (result.failed ? FAILED_LOOKUP_TTL_MS : NO_KEY_TTL_MS) });
      return status;
    }
    this.storeContact(email, result.key.fingerprint, result.key.armoredPublicKey, result.key.source, null);
    return { source: result.key.source, fingerprint: result.key.fingerprint };
  }

  /**
   * The keys an outgoing message is encrypted to: every recipient's, plus the
   * sender's own (so the Sent copy stays readable). `missing` lists the
   * recipients with no usable key — the caller must refuse to send, never
   * drop to plaintext.
   */
  async encryptionKeysFor(
    senderEmail: string,
    recipients: string[],
  ): Promise<{ keys: PublicKey[]; missing: string[] }> {
    const unique = [...new Set(recipients.map(normalizeEmail).filter(Boolean))];
    const keys: PublicKey[] = [];
    const missing: string[] = [];
    for (const email of unique) {
      const own = await this.ownPublicKeyFor(email);
      const key = own ?? (await this.contactKeyFor(email))?.key ?? null;
      if (key) keys.push(key);
      else missing.push(email);
    }
    const self = await this.ownPublicKeyFor(senderEmail);
    if (self) keys.push(self);
    return { keys, missing };
  }
}
