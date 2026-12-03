/**
 * What a user reads when an OpenPGP operation fails — one sentence, always.
 *
 * CASA 4.1.4: a cryptographic module fails securely, and its errors do not
 * enable a padding (decryption) oracle. So every OpenPGP failure reads
 * exactly {@link PGP_FAILURE_MESSAGE}, whatever went wrong inside: a message
 * that will not decrypt, verify or parse; a key that will not read, unlock,
 * re-protect, seal or open; an outgoing message or draft that will not
 * encrypt or sign; a request the renderer sent without what it needs. A
 * reply that differed with the cause would tell whoever crafted a ciphertext
 * or a key how far the operation got, and the library's own text describes
 * its internal state.
 *
 * The cause is written only to the local log, as the error's class and code
 * (never its message: see `logPgpFailure` in the desktop main process). The
 * screen around the sentence says what was being done — the reader, the
 * composer, the key list — the sentence itself never varies.
 *
 * Pure (zero imports): the renderer reads it as `@sarvinbox/core/pgp-failure`.
 */
export const PGP_FAILURE_MESSAGE = 'The OpenPGP operation could not be completed.';

/**
 * The two causes a caller may act on, because they are prompts rather than
 * failures of the cipher, decided from the keyring's own state before any
 * OpenPGP operation runs:
 *
 * - `locked`: the key needed is protected by a passphrase not entered this
 *   session — offer to unlock it.
 * - `passphrase-required`: the operation needs a passphrase the user did not
 *   give (a protected key imported without one; no OS keychain to protect a
 *   new key) — ask for one.
 *
 * Every other cause is answered with {@link PGP_FAILURE_MESSAGE} and no code.
 */
export type PgpFlowCode = 'locked' | 'passphrase-required';

/**
 * What a queued send says when it met a key locked this session — the
 * `locked` prompt, where no composer is left to ask for the passphrase (a
 * scheduled send after a restart, a retry). Stored as the Outbox row's error,
 * fixed text whatever the key; Retry works once the key is unlocked.
 */
export const PGP_UNLOCK_THEN_RETRY_MESSAGE = 'Unlock your key in Settings → Encryption, then retry.';
