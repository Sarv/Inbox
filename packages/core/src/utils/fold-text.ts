/** Letters that are letters of their own to Unicode, so removing accents leaves them: what people type for them. */
const PLAIN: Readonly<Record<string, string>> = {
  ł: 'l', ß: 'ss', ø: 'o', đ: 'd', ð: 'd', þ: 'th', æ: 'ae', œ: 'oe', ı: 'i', ħ: 'h', ŧ: 't', ŋ: 'n', ĸ: 'k',
};
const PLAIN_LETTERS = new RegExp(`[${Object.keys(PLAIN).join('')}]`, 'g');
// eslint-disable-next-line no-control-regex -- plain ASCII, the common case, needs no work
const ONLY_ASCII = /^[\0-\x7f]*$/;
/** The accents of Latin, Greek and Cyrillic letters. Not every mark: the vowels of a Hindi name are marks too. */
const ACCENTS = /[\u0300-\u036f]+/g;

/**
 * A text as it is compared for finding or sorting a name: lower case and
 * without accents, so "lukasz muller" finds "Łukasz Müller" and the other way
 * round. Fold BOTH sides. For comparing only, never for showing.
 *
 * `String.prototype.normalize` does the work; the short list above is what
 * Unicode does not take apart. Pure and without imports, so the renderer can
 * use it by its own path (`@sarvinbox/core/fold-text`).
 */
export function foldText(text: string): string {
  if (ONLY_ASCII.test(text)) return text.toLowerCase();
  // Capitals first: "İ" becomes "i" and a mark, and "ẞ" becomes "ß".
  return text.toLowerCase().normalize('NFKD').replace(ACCENTS, '').replace(PLAIN_LETTERS, (letter) => PLAIN[letter]!);
}
