// Shared OpenPGP shapes. Plain data only — safe to send over IPC and to import
// from the renderer, which never loads openpgp.js itself.

import { PGP_FAILURE_MESSAGE } from './failure';
import type { PgpKind } from './mime-structure';

export type { PgpKind };

export interface PgpUserId {
  name: string;
  email: string;
}

export interface PgpKeyInfo {
  /** 40 upper-case hex characters. The identity of a key; key ids can collide. */
  fingerprint: string;
  keyId: string;
  userIds: PgpUserId[];
  /** Lower-cased, de-duplicated addresses from the user ids. */
  emails: string[];
  algorithm: string;
  /** UTC ISO-8601. */
  createdAt: string;
  expiresAt: string | null;
  isExpired: boolean;
  isRevoked: boolean;
  isPrivate: boolean;
  /** A private key still locked by its own passphrase. */
  isPassphraseProtected: boolean;
  canEncrypt: boolean;
  canSign: boolean;
}

/**
 * What an encrypted message's body reads as wherever plaintext is NOT allowed
 * to go: the local DB, full-text search, snippets, AI. Decryption happens on
 * view only.
 */
export const PGP_ENCRYPTED_PLACEHOLDER = 'Encrypted message';

/**
 * Where a correspondent's public key came from — shown to the user, and the trust order.
 *
 * - `manual`: imported, or confirmed, by the user.
 * - `wkd` / `keyserver`: the address's own domain, or a directory that verifies it.
 * - `autocrypt-verified`: a mail the sender's domain vouched for (DMARC passed) carried it.
 * - `autocrypt`: a mail NOBODY vouched for carried it, so anyone may have made
 *   it. Every key learned before the two were told apart reads so as well.
 */
export type PgpKeySource = 'manual' | 'autocrypt' | 'autocrypt-verified' | 'wkd' | 'keyserver';

/**
 * - `valid`: a good signature from a key we hold.
 * - `invalid`: a signature that does not verify — the content was altered, or it is forged.
 * - `unknown-key`: signed, but by a key we do not have, so it cannot be checked.
 * - `none`: no signature at all.
 */
export type PgpSignatureStatus = 'valid' | 'invalid' | 'unknown-key' | 'none';

export interface PgpSignatureResult {
  status: PgpSignatureStatus;
  signerKeyId?: string;
  signerFingerprint?: string;
  /** Addresses on the signing key — the caller checks them against From. */
  signerEmails?: string[];
  /** UTC ISO-8601. */
  signedAt?: string;
}

/** What opening a PGP message yields: MIME to parse, or bare text (inline PGP). */
export type PgpOpenedContent = { type: 'mime'; bytes: Buffer } | { type: 'text'; text: string };

export interface PgpOpenResult {
  kind: PgpKind;
  wasEncrypted: boolean;
  content: PgpOpenedContent;
  signature: PgpSignatureResult;
}

/** Why a message did not open — for the caller's branch and the local log, never for the user's eyes. */
export type PgpOpenErrorCode =
  /** None of our private keys can decrypt it. */
  | 'no-key'
  /** The matching key is passphrase-protected and not unlocked this session. */
  | 'locked'
  /** Structurally broken, not PGP at all, or the cipher or its integrity check failed. */
  | 'bad-data';

/**
 * Opening a message failed. Its message is always {@link PGP_FAILURE_MESSAGE},
 * whatever the cause (CASA 4.1.4); the cause is the code. Nothing of the
 * library's own error is kept — not its text, not as a `cause` — so no path
 * that shows or logs this error can carry it.
 */
export class PgpOpenError extends Error {
  constructor(readonly code: PgpOpenErrorCode) {
    super(PGP_FAILURE_MESSAGE);
    this.name = 'PgpOpenError';
  }
}
