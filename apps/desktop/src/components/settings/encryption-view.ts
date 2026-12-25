/**
 * The Encryption tab's wording — pure, so what a key row claims is tested
 * without the bridge. The claims that matter: an expired or revoked key is
 * never shown as usable, and a key's protection says truthfully where its
 * secret lives.
 */
import type { ContactKeySummary, OwnKeySummary } from '../../../electron/services/pgp-keyring';
import { PGP_PASSPHRASE_MIN_LENGTH } from '../../config/pgp-passphrase';
import { normalizeIdentities } from '../../store/identities';
import type { SecureStorageStoreStatus } from '../../types/secure-storage';
import { shortFingerprint } from '../email-detail/pgp-view-model';

export type { ContactKeySummary, OwnKeySummary };

export { shortFingerprint };

type KeyState = Pick<OwnKeySummary, 'isExpired' | 'isRevoked'> & { unlocked?: boolean };

/**
 * The two prompts main may ask for (its `code`), worded once and the same
 * whatever led to them. A failure itself always reads main's one sentence
 * (PGP_FAILURE_MESSAGE); these only say what to do next (CASA 4.1.4).
 */
/** Under the unlock field, also when a backup of a locked key opened it. */
export const UNLOCK_HINT = 'Enter the passphrase of this key. It stays unlocked until you quit.';
/** Under an import's passphrase field once main answered `passphrase-required`. */
export const IMPORT_PASSPHRASE_HINT = `A passphrase is needed for this key. Enter it, then import again. A key that has none of its own is kept under the one you type here: use at least ${PGP_PASSPHRASE_MIN_LENGTH} characters.`;

/** Short warnings for a key row, most serious first. Empty for a key that is fine to use. */
export function keyWarnings(key: KeyState): string[] {
  return [
    key.isRevoked ? 'Revoked' : null,
    key.isExpired ? 'Expired' : null,
    key.unlocked === false ? 'Locked' : null,
  ].filter((warning): warning is string => warning !== null);
}

/**
 * Describe saved protection from storage metadata. Current key-store access
 * controls new-key creation, but cannot establish how an existing key is saved.
 * Storage metadata is aggregated, so an unprotected store does not identify a
 * particular affected key.
 */
export const protectionText = (protection: OwnKeySummary['protection'], savedProtection?: SecureStorageStoreStatus['protection']): string => {
  if (protection === 'passphrase') return 'Protected by its passphrase — asked for once per session.';
  if (savedProtection === 'encrypted') return 'Saved with encryption — no key passphrase to type.';
  if (savedProtection === 'unprotected') return 'Some saved OpenPGP key data is unprotected. Review Security → Overview. To protect affected keys, back up the secret key, then import that backup with its passphrase.';
  return 'Saved without a key passphrase. At-rest protection has not been verified.';
};

const SOURCE_LABELS: Record<ContactKeySummary['source'], string> = {
  manual: 'Imported by you',
  autocrypt: 'From a mail (Autocrypt), not confirmed',
  'autocrypt-verified': 'From their mail (Autocrypt)',
  wkd: 'From their mail domain (WKD)',
  keyserver: 'From keys.openpgp.org',
};

export const keySourceLabel = (source: ContactKeySummary['source']): string => SOURCE_LABELS[source];

/** Only a mail nobody vouched for brought this key: the user can compare it with its owner and confirm it. */
export const canConfirmKey = (source: ContactKeySummary['source']): boolean => source === 'autocrypt';

/** The question before a key is confirmed: the whole fingerprint, in the groups people read aloud. */
export const confirmKeyQuestion = (key: Pick<ContactKeySummary, 'email' | 'fingerprint'>): string =>
  `Ask ${key.email} for the fingerprint of their key, by phone or face to face, and compare all of it with this one: ${key.fingerprint.match(/.{1,4}/g)?.join(' ') ?? ''}`;

/** A UTC timestamp as a date in the reader's own locale and zone. */
export const localDate = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';

/**
 * The addresses a key can be made for: every account and its aliases, each
 * once, in account order — through the same rule the From picker uses.
 */
export const keyAddressChoices = (accounts: { email: string; identities?: string[] }[]): string[] =>
  normalizeIdentities(undefined, accounts.flatMap((account) => [account.email, ...(account.identities ?? [])]));
