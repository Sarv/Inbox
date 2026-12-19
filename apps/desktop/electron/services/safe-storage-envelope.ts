/**
 * The at-rest envelope every main-process secret store uses.
 *
 *   ENC1:<safeStorage ciphertext>   sealed by the OS key store (Keychain, DPAPI,
 *                                   Secret Service / KWallet — or Linux
 *                                   `basic_text`, which is NOT protected at
 *                                   rest: see os-encryption.ts).
 *   PLAIN1:<utf-8 payload>          legacy plaintext. Read for recovery only;
 *                                   new persistent writes require OS storage.
 *
 * The single implementation of what the credential vault, AI key store, DB key
 * store, OAuth token store, last-good IMAP config and pipeline AI config each
 * used to hand-roll. The bytes are unchanged, so every existing store reads as
 * before. Callers keep their own failure semantics (some throw on an
 * unreadable blob, some degrade) and their own error wording, passed in here.
 */
import { errorClassName, type Logger } from '@sarvinbox/core';
import { safeStorage } from 'electron';

import { isOsBackedEncryption, storedEncryptionProtection } from './os-encryption';

const MAGIC_ENC = 'ENC1:';
const MAGIC_PLAIN = 'PLAIN1:';

/** A store's own wording for the two ways opening can fail. */
export interface EnvelopeErrors {
  /** An ENC1 envelope while safeStorage can't decrypt (locked / missing keychain). */
  locked: string;
  /** Neither ENC1 nor PLAIN1. */
  unknownFormat: string;
}

const startsWith = (buf: Buffer, magic: string): boolean =>
  buf.subarray(0, magic.length).toString('utf8') === magic;

/** Raw ciphertext for stores with their own envelope; all persisted secrets use this policy. */
export function encryptProtectedString(payload: string): Buffer {
  if (isOsBackedEncryption()) {
    const ciphertext = safeStorage.encryptString(payload);
    if (process.platform === 'linux' && storedEncryptionProtection(ciphertext.subarray(0, 3).toString('ascii')) !== 'encrypted') {
      throw new Error('Linux secure storage did not protect this secret. Unlock a Secret Service keyring or KWallet, then restart Sarv Inbox.');
    }
    return ciphertext;
  }
  // A temporary Keychain/DPAPI failure must never silently downgrade a saved
  // secret. Existing PLAIN1 envelopes remain readable for recovery below.
  if (process.platform === 'darwin') {
    throw new Error('macOS Keychain is unavailable. Choose Allow Keychain access under Security → Overview and approve the macOS prompt. Sarv Inbox may restart to retry secure storage before saving secrets.');
  }
  if (process.platform === 'win32') {
    throw new Error('Windows secure storage is unavailable. Sign in to your Windows account again, then restart Sarv Inbox before saving secrets.');
  }
  throw new Error('A system keyring is required to save secrets securely. Install and unlock a Secret Service keyring (such as GNOME Keyring) or KWallet, then restart Sarv Inbox.');
}

/** New secrets always require real OS storage; legacy fallbacks remain readable. */
export function sealString(payload: string): Buffer {
  return Buffer.concat([Buffer.from(MAGIC_ENC, 'utf8'), encryptProtectedString(payload)]);
}

/**
 * Open an envelope back to its string. THROWS — never returns empty — for an
 * ENC1 envelope safeStorage can't decrypt right now and for an unknown format:
 * an unreadable store and an empty one are different facts, and only the
 * caller knows which way to degrade.
 */
export function openString(buf: Buffer, errors: EnvelopeErrors): string {
  if (startsWith(buf, MAGIC_ENC)) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error(errors.locked);
    return safeStorage.decryptString(buf.subarray(MAGIC_ENC.length));
  }
  if (startsWith(buf, MAGIC_PLAIN)) return buf.subarray(MAGIC_PLAIN.length).toString('utf8');
  throw new Error(errors.unknownFormat);
}

/** {@link sealString} of a JSON-serialisable value. */
export function sealJson(value: unknown): Buffer {
  return sealString(JSON.stringify(value));
}

/**
 * What opening throws when the envelope decrypts but is not JSON. Nothing of
 * the decrypted text: callers log what this throws (CASA 6.5.1).
 */
export const SEALED_NOT_JSON = 'Sealed data is not valid JSON';

/**
 * {@link openString}, parsed as JSON. A payload that is not JSON throws
 * {@link SEALED_NOT_JSON} — never the parser's own error, whose message V8
 * writes by quoting the text it choked on: here, the decrypted secret.
 */
export function openJson<T>(buf: Buffer, errors: EnvelopeErrors): T {
  const text = openString(buf, errors);
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    // Only the error's class name (SyntaxError) travels; not its message, and not the error as a cause.
    throw new Error(`${SEALED_NOT_JSON} (${errorClassName(error)})`);
  }
}

/** Whether a sealed buffer is the marked-plaintext form (for a caller's warning). */
export function isPlaintextEnvelope(buf: Buffer): boolean {
  return startsWith(buf, MAGIC_PLAIN);
}

/** Whether a sealed buffer is the safeStorage-encrypted form. */
export function isEncryptedEnvelope(buf: Buffer): boolean {
  return startsWith(buf, MAGIC_ENC);
}

/**
 * How a sealed buffer is protected, for a log line (never what it holds):
 *  - `os-key-store`            ENC1 sealed by the OS key store: Keychain,
 *                              DPAPI, or a Linux Secret Service / KWallet key (v11)
 *  - `os-key-store-basic-text` ENC1 sealed by Linux `basic_text` (v10), whose
 *                              key is public: NOT protected at rest
 *  - `os-key-store-unverified` ENC1 whose Linux sealing cannot be told
 *  - `marked-plaintext`        the PLAIN1 fallback, kept readable for recovery
 *  - `unknown`                 neither envelope
 */
export type EnvelopeProtection =
  | 'os-key-store'
  | 'os-key-store-basic-text'
  | 'os-key-store-unverified'
  | 'marked-plaintext'
  | 'unknown';

export function envelopeProtection(buf: Buffer): EnvelopeProtection {
  if (isPlaintextEnvelope(buf)) return 'marked-plaintext';
  if (!isEncryptedEnvelope(buf)) return 'unknown';
  const verdict = storedEncryptionProtection(buf.subarray(MAGIC_ENC.length, MAGIC_ENC.length + 3).toString('ascii'));
  if (verdict === 'encrypted') return 'os-key-store';
  return verdict === 'unprotected' ? 'os-key-store-basic-text' : 'os-key-store-unverified';
}

/** The secret stores whose first opening in a run is logged. */
export type AuditedSecretStore =
  | 'credential vault'
  | 'database key'
  | 'OAuth token store'
  | 'AI key store'
  | 'saved IMAP sign-in';

const openedThisRun = new Set<AuditedSecretStore>();

/**
 * Write ONE line the first time in this process that `store` is opened
 * (unsealed), naming the store and how it was protected — the OS key store or
 * the marked plaintext fallback (`envelopeProtection`). CASA 6.7.1: access to
 * the OS key store is recorded. Never the secret, never a path. Later opens in
 * the same run write nothing: the credential vault is opened on every connect,
 * and a line per read would be noise in app.log. Call it only after the
 * envelope opened; a store that cannot be opened logs its own refusal.
 */
export function noteFirstUnseal(log: Pick<Logger, 'info'>, store: AuditedSecretStore, sealed: Buffer): void {
  if (openedThisRun.has(store)) return;
  openedThisRun.add(store);
  log.info(`[SecretAccess] Opened the ${store} (first time this run): protection=${envelopeProtection(sealed)}`);
}
