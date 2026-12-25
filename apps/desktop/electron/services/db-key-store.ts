/**
 * Persistent database encryption key (main process).
 *
 * Mints a random 256-bit key once, stores it encrypted via Electron `safeStorage`
 * (OS keychain), and returns the same key for the app's lifetime. That key is
 * handed to SQLiteStorage (better-sqlite3-multiple-ciphers) as the database
 * passphrase, so the mail-cache DBs are encrypted at rest — by SQLite3 Multiple
 * Ciphers' default cipher, ChaCha20-Poly1305, NOT SQLCipher (see the `key`
 * option of SQLiteStorage in storage-node for the parameters).
 *
 * SYNCHRONOUS on purpose: storage is constructed synchronously at startup, and
 * this runs after app-ready (safeStorage + userData both available by then).
 *
 * Cross-platform: macOS Keychain, Windows DPAPI, or a real Linux keyring is
 * required for a new key. Existing plaintext/weakly sealed keys stay readable
 * and are protected, without rotation, when the OS store recovers.
 */
import { randomBytes } from 'crypto';
import { readFileSync, writeFileSync, existsSync, lstatSync, renameSync, rmSync } from 'fs';
import { join } from 'path';

import { createLogger } from '@sarvinbox/core';
import { app } from 'electron';

import { isOsBackedEncryption, storedEncryptionProtection } from './os-encryption';
import {
  envelopeProtection,
  isEncryptedEnvelope,
  isPlaintextEnvelope,
  noteFirstUnseal,
  openString,
  sealString,
  type EnvelopeErrors,
} from './safe-storage-envelope';
const logger = createLogger('db-key-store');

const FILE_NAME = 'db-key.bin';

let cachedKey: string | null = null;
let cachedKeyNeedsProtection = false;

function filePath(): string {
  return join(app.getPath('userData'), FILE_NAME);
}

function serialize(hexKey: string): Buffer {
  return sealString(hexKey);
}

/** This store's wording for an envelope it can't open (tests pin these). */
const ENVELOPE_ERRORS: EnvelopeErrors = {
  locked: 'DB key is encrypted but safeStorage is unavailable',
  unknownFormat: 'Unknown db-key file format',
};

/**
 * There is a key file, and it is no use: it cannot be read, holds no key, or was
 * sealed with a key that this key store does not have. Startup names the file then
 * (core-db-recovery.ts). A key store that is not available is not this: it says
 * nothing about the file.
 */
export class DbKeyFileError extends Error {
  constructor(message: string, readonly why: 'unreadable' | 'no-key' | 'sealed-elsewhere') {
    super(message);
    this.name = 'DbKeyFileError';
  }
}

function deserialize(buf: Buffer): string {
  let key: string;
  try {
    key = openString(buf, ENVELOPE_ERRORS);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === ENVELOPE_ERRORS.locked) throw error;
    if (message === ENVELOPE_ERRORS.unknownFormat) throw new DbKeyFileError(message, 'no-key');
    throw new DbKeyFileError('The database key was sealed with another key', 'sealed-elsewhere');
  }
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new DbKeyFileError('Invalid database encryption key', 'no-key');
  return key;
}

function readKeyFile(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new DbKeyFileError('The db-key file could not be read', 'unreadable');
  }
}

function needsProtection(buf: Buffer): boolean {
  return isPlaintextEnvelope(buf) || (isEncryptedEnvelope(buf)
    && storedEncryptionProtection(buf.subarray(5, 8).toString('ascii')) === 'unprotected');
}

/** No backup: a plaintext recovery copy would defeat protecting the key. */
function writeKeyAtomically(path: string, sealed: Buffer): void {
  const tmp = `${path}.tmp-${randomBytes(8).toString('hex')}`;
  try {
    writeFileSync(tmp, sealed, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Rewrap the SAME key; no database rekey and no unreadable ciphertext replacement. */
function protectExistingKey(path: string, key: string): boolean {
  if (!isOsBackedEncryption()) return false;
  try {
    const current = readFileSync(path);
    if (!needsProtection(current)) return isEncryptedEnvelope(current) && deserialize(current) === key;
    if (deserialize(current) !== key) return false;
    const sealed = serialize(key);
    if (!isEncryptedEnvelope(sealed) || deserialize(sealed) !== key) {
      throw new Error('Secure-storage verification failed');
    }
    writeKeyAtomically(path, sealed);
    logger.info('[DbKeyStore] Protected existing database encryption key with the operating system key store');
    return true;
  } catch {
    // Keep the original key and a usable profile. The status check will still
    // show the actual plaintext header, and a later call can retry recovery.
    logger.warn('[DbKeyStore] Could not protect the existing database encryption key; original file preserved');
    return false;
  }
}

/**
 * The persistent DB encryption key (64-char hex = 256-bit), created on first run.
 * Cached for the process lifetime. Losing this key means the encrypted DBs can't
 * be read — but they're a re-syncable cache, so worst case is a re-download.
 */
export function getDbEncryptionKey(): string {
  if (cachedKey) {
    if (cachedKeyNeedsProtection && protectExistingKey(filePath(), cachedKey)) cachedKeyNeedsProtection = false;
    return cachedKey;
  }
  const path = filePath();
  if (existsSync(path)) {
    const sealed = readKeyFile(path);
    cachedKey = deserialize(sealed);
    noteFirstUnseal(logger, 'database key', sealed);
    cachedKeyNeedsProtection = needsProtection(sealed);
    if (cachedKeyNeedsProtection && protectExistingKey(path, cachedKey)) cachedKeyNeedsProtection = false;
    return cachedKey;
  }
  const hex = randomBytes(32).toString('hex');
  const sealed = serialize(hex);
  writeKeyAtomically(path, sealed);
  cachedKey = hex;
  cachedKeyNeedsProtection = isPlaintextEnvelope(sealed);
  logger.info(`[DbKeyStore] Generated new database encryption key: protection=${envelopeProtection(sealed)}`);
  return hex;
}

/**
 * True only when there certainly is no key file. Startup asks before it opens the
 * core DB: beside encrypted databases that means the file was lost, and a new key
 * would open none of them (core-db-recovery.ts).
 */
export function isDbKeyMissing(): boolean {
  return !cachedKey && lstatSync(filePath(), { throwIfNoEntry: false }) === undefined;
}

/** Whether the OS store can protect a new key now, independent of existing-key protection. */
export function isDbKeyEncryptionAvailable(): boolean {
  return isOsBackedEncryption();
}
