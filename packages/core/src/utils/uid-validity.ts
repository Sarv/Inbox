/**
 * A UIDVALIDITY a server or the store reported, or null when it is unusable.
 *
 * A UID names a message only inside its mailbox's UIDVALIDITY, so code that
 * holds a stored UID compares the value it was stored under with the live
 * one before using it. Some servers omit the value and the library can
 * report it as 0 or NaN; a valid one is a positive integer. Anything else is
 * "not known" — never a match, and never a mismatch to act on either.
 */
export function usableUidValidity(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}
