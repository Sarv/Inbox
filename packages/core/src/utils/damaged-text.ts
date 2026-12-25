// Header text that an earlier version stored damaged. One mail server cut every
// character of a decoded header down to a single byte, so a dash became a
// control character, a party popper "<" and half a character, and "Łukasz"
// "Aukasz". The message's raw header still holds the right text.

/** Does this text hold what no display name or subject has: a control character or a broken one? */
export function holdsDamage(text: string | null | undefined): boolean {
  return /[\p{Cc}\uFFFD]/u.test(text ?? '');
}

/** The ASCII that survives cutting each character to one byte, which is what two damaged copies share. */
const cutToBytes = (text: string): string =>
  Array.from({ length: text.length }, (_, i) => String.fromCharCode(text.charCodeAt(i) & 0xff)).join('').replace(/[^\x21-\x7e]/g, '');

/** Is `stored` what that server made of `original`? A copy with only letters left counts too. */
export function isDamagedCopy(stored: string, original: string): boolean {
  if (stored === original || !/[^\x00-\xff]/.test(original)) return false; // eslint-disable-line no-control-regex -- the Latin-1 range is the point
  const kept = stored.replace(/[^\x21-\x7e]/g, '');
  return kept !== '' && kept === cutToBytes(original);
}
