/**
 * What a NEW passphrase of an OpenPGP key or of its backup has to be. The form
 * and main read this one rule, so main never refuses what the form let through.
 * It is about choosing one: a passphrase a key already has is never judged.
 */

/** Nobody can reset it and an attacker who has the file can guess without a limit, so it is not short. */
export const PGP_PASSPHRASE_MIN_LENGTH = 12;

/** Spaces at the ends do not count: an unlock takes a passphrase of nothing but spaces for none. */
export const isLongEnoughPassphrase = (passphrase: string): boolean => passphrase.trim().length >= PGP_PASSPHRASE_MIN_LENGTH;

/** Why the two fields cannot be used yet, or null when they can. */
export function newPassphraseProblem(passphrase: string, repeated: string): string | null {
  if (!isLongEnoughPassphrase(passphrase)) return `Use at least ${PGP_PASSPHRASE_MIN_LENGTH} characters.`;
  return passphrase === repeated ? null : 'The two passphrases are not the same.';
}
