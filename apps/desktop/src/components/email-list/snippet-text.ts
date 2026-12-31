// The body preview a list row shows, cut to the length its clamp can display —
// pure, so the budget is tested without rendering a row. Shared by ThreadCard
// (up to two lines) and CompactThreadRow (one, inline after the subject) so the
// two layouts cannot drift apart.
//
// Why cut it at all, when CSS clamps the line count anyway: `cleanBody` is the
// WHOLE message. Handing a multi-kilobyte string to a clamped element makes the
// engine lay out text that can never be seen — once per row, on every render of
// a list that can hold hundreds.
import { stripHtmlTags } from '@sarvinbox/core/html-text';

/** The characters that fill one clamped line of a wide list. A row carries a little more than two of them. */
export const SNIPPET_CHARS_PER_LINE = 300;

/** How much of a body made of markup is read to find its first words. */
const MARKUP_CHARS_READ = 16_000;
/** The tags mail is made of. Named, so `Ann <ann@example.org>` is not one. */
const MARKUP =
  /<(?:!doctype|!--|\/?(?:html|head|body|meta|title|style|script|link|div|p|br|hr|table|tbody|thead|tr|td|th|span|a|img|font|center|h[1-6]|ul|ol|li|b|i|u|strong|em|blockquote|pre)(?=[\s/>]))/i;

/** A cut looks this far back for the end of a word. Text without spaces (Chinese, a long URL) is cut where it stands. */
const WORD_LOOKBACK = 40;

/** At most `maxChars` characters of a text: whole words, and "…" where there was more. */
function cutAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  for (let at = end; at > 0 && at > end - WORD_LOOKBACK; at--) {
    if (/\s/.test(text[at])) { end = at; break; }
  }
  // Never half of an emoji.
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  const kept = text.slice(0, end).trimEnd();
  return kept && `${kept}…`;
}

/**
 * The first `maxChars` characters of a message's text, for one line of preview.
 * Never markup: some senders put their HTML in the text part too, and a list
 * full of `<!DOCTYPE html>` says nothing about the mail.
 */
export function previewText(cleanBody: string | null | undefined, maxChars: number): string {
  const text = cleanBody ?? '';
  const shown = MARKUP.test(text.slice(0, MARKUP_CHARS_READ))
    ? stripHtmlTags(text.slice(0, MARKUP_CHARS_READ), { lines: true, isText: true }).replace(/\s+/g, ' ').trim()
    : text;
  return cutAtWord(shown, maxChars);
}

/** The preview text for `lines` lines of body. Empty when nothing is shown. */
export const snippetText = (cleanBody: string | null | undefined, lines: number): string =>
  lines <= 0 ? '' : previewText(cleanBody, SNIPPET_CHARS_PER_LINE * lines);
