/**
 * HTML → readable plain text, in one place.
 *
 * Two callers need the same thing and used to configure `html-to-text` inline:
 * the body parser (an HTML-only mail has no text/plain part, so `cleanBody` —
 * which feeds the list snippet and every AI prompt — would otherwise be stored
 * EMPTY) and contact signature mining (raw HTML scrapes numeric junk out of
 * attributes, so it converts to text first).
 *
 * `html-to-text` rather than a regex or the Markdown converter: tag-stripping by
 * regex mangles real-world marketing HTML, and Markdown keeps `![](…)` image and
 * link URLs — a tracking pixel then becomes the first 2 KB of the snippet.
 * `html-to-text` drops images and renders block structure as newlines.
 *
 * {@link stripHtmlTags} is the other half: the text exactly as written, tags
 * removed, for callers that read lines or only ask "is there any text?".
 */
import { BoundedParser, normalizeHtmlStructure } from '@sarv-in/mailguard/html';
import { compile } from 'html-to-text';

import { MAX_HTML_PARSE_BYTES } from './mail-parse';

export interface HtmlToPlainTextOptions {
  /**
   * Keep each link's `href` in the output (`text [https://…]`). Off for
   * anything a human reads (snippets); on for mining, where a `mailto:`/`tel:`
   * href is itself a signal.
   */
  keepLinkHrefs?: boolean;
}

/**
 * Elements whose `html-to-text` formatting costs more the deeper they nest,
 * and how much per level. A link with an href collects the text of everything
 * inside it, so each nested link holds another copy (measured: about 17 bytes
 * of heap per character per level); a blockquote prefixes every line inside it
 * with `> `, a list indents every line, and a heading upper-cases every word,
 * once per level. Everything else (div, table, p, span…) costs the same at any
 * depth.
 */
const AMPLIFYING_ELEMENTS: ReadonlyMap<string, number> = new Map([
  ['a', 6],
  ['blockquote', 1],
  ['ul', 1],
  ['ol', 1],
  ['h1', 1],
  ['h2', 1],
  ['h3', 1],
  ['h4', 1],
  ['h5', 1],
  ['h6', 1],
]);

/** A tag weighs as much as a line of text: it can end one, and every line carries all the prefixes. */
const TAG_WEIGHT = 20;

/**
 * The most nesting amplification a body may carry into a conversion, in
 * characters times weighted levels: about 3 bytes of heap each, so roughly
 * 400 MB on top of what converting the body costs anyway. Ordinary mail is
 * well under it. The heaviest is a long reply thread, a blockquote per reply:
 * 2.6 MB over 56 replies measures about 68 million, 2 MB over 100 replies
 * about 94 million (test/unit/utils/html-text-linear.test.ts).
 */
export const MAX_CONVERSION_LOAD = 128_000_000;

/**
 * How deep a body over {@link MAX_CONVERSION_LOAD} is flattened before it is
 * converted: its words kept in order, its structure past this depth dropped.
 * A block's edge (a `div`, `p`, `td`, `li`…) becomes a line break, so words
 * on either side never run together, and a `<style>` or `<script>` past it
 * goes whole rather than turning into text (`normalizeHtmlStructure`).
 */
export const OVERLOADED_CONVERSION_DEPTH = 2;

/** The most load one character can carry once nesting is bounded at 512: a tag of three, inside 512 links. */
const MAX_LOAD_PER_CHAR = Math.ceil((TAG_WEIGHT / 3) * 6 * 512);

/**
 * How much nesting amplification `html-to-text` would do converting `html`:
 * every character, and every tag at {@link TAG_WEIGHT}, times the weighted
 * count of {@link AMPLIFYING_ELEMENTS} open around it. One linear read.
 */
export function conversionLoad(html: string): number {
  let amplification = 0;
  let load = 0;
  const parser = new BoundedParser({
    onopentag(name) {
      load += TAG_WEIGHT * amplification;
      amplification += AMPLIFYING_ELEMENTS.get(name) ?? 0;
    },
    onclosetag(name) {
      amplification -= AMPLIFYING_ELEMENTS.get(name) ?? 0;
    },
    ontext(text) {
      load += text.length * amplification;
    },
  });
  parser.end(html);
  return load;
}

/**
 * The HTML to give `html-to-text` for `html`: `normalizeHtmlStructure` of it
 * (`@sarv-in/mailguard/html`), never the HTML as written.
 *
 * Normalised because the parser underneath costs the square of a body that
 * nests without end, or repeats end tags that close nothing: a crafted 1.5 MB
 * body held the main process for seconds and then overflowed the converter's
 * stack. Normalised, it is parsed in linear time, and ordinary mail converts
 * to exactly the same text (test/unit/utils/html-text-linear.test.ts and
 * parse-mail.test.ts pin it).
 *
 * And flattened to {@link OVERLOADED_CONVERSION_DEPTH} when its nesting would
 * still make the converter's OWN formatting multiply the body: 500 nested
 * links around 1.5 MB of words took the 2 GB heap the app runs with (a crash,
 * not an error), and 500 nested blockquotes turned 1.5 MB into 76 MB of text.
 * No ordinary mail carries that load ({@link MAX_CONVERSION_LOAD}); a body
 * that does (a reply chain of some 130 replies and 2.6 MB reaches it) keeps
 * its words, in order, and its lines, without the rest of its structure.
 */
export function htmlForTextConversion(html: string): string {
  const normalized = noLongerThan(normalizeHtmlStructure(html), html.length);
  if (normalized.length * MAX_LOAD_PER_CHAR <= MAX_CONVERSION_LOAD) return normalized;
  if (conversionLoad(normalized) <= MAX_CONVERSION_LOAD) return normalized;
  return noLongerThan(normalizeHtmlStructure(html, { maxDepth: OVERLOADED_CONVERSION_DEPTH }), html.length);
}

/**
 * `html` cut to `max` characters, never between the two halves of a
 * surrogate pair. Flattening can make a hostile body LONGER than it was
 * written (a `<br>` for a three-character `<p>`, a line break where a block
 * ends without its end tag, `&lt;` for each `<` of escaped raw text), and the
 * callers' size caps were checked against the body as written: mailparser
 * refuses an HTML part over `maxHtmlLengthToParse` with an error that fails the
 * whole message. So the result is never longer than the body; what a cut
 * loses is the end of a hostile body's text. Ordinary mail is never cut: it
 * is not flattened, and normalising only drops tags.
 */
function noLongerThan(html: string, max: number): string {
  if (html.length <= max) return html;
  const end = max > 0 && isHighSurrogate(html.charCodeAt(max - 1)) ? max - 1 : max;
  return html.slice(0, end);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Visible text of an HTML fragment. Never throws — returns `''` for empty,
 * non-string, or unconvertible input, because every caller is on a path where a
 * malformed body must not fail the whole message.
 *
 * Size-capped with the same {@link MAX_HTML_PARSE_BYTES} budget the mailparser
 * call sites use: bodies are attacker-controlled and conversion is synchronous
 * CPU work on the main thread. Converted from {@link htmlForTextConversion},
 * so a hostile body costs linear time and bounded memory.
 */
/**
 * One compiled converter per option set, built on first use. `convert()`
 * recompiles its selector tree on EVERY call — profiled at two thirds of the
 * time an unread review spends scanning 2,000 bodies — so compile once and reuse.
 */
const converters = new Map<boolean, (html: string) => string>();

function converterFor(keepLinkHrefs: boolean): (html: string) => string {
  const cached = converters.get(keepLinkHrefs);
  if (cached) return cached;
  const converter = compile({
    wordwrap: false,
    selectors: [
      { selector: 'img', format: 'skip' },
      ...(keepLinkHrefs ? [] : [{ selector: 'a', options: { ignoreHref: true } }]),
    ],
  });
  converters.set(keepLinkHrefs, converter);
  return converter;
}

export function htmlToPlainText(html: string, options: HtmlToPlainTextOptions = {}): string {
  if (typeof html !== 'string' || html.trim() === '') return '';
  const capped = html.length > MAX_HTML_PARSE_BYTES ? html.slice(0, MAX_HTML_PARSE_BYTES) : html;
  try {
    return converterFor(options.keepLinkHrefs === true)(htmlForTextConversion(capped)).trim();
  } catch {
    return '';
  }
}

/** Elements whose content is code, never text a reader sees. */
const NON_TEXT_ELEMENTS: ReadonlySet<string> = new Set(['script', 'style']);

/** With `lines`, the head and its title go too: nothing in them is the message. */
const NON_TEXT_ELEMENTS_FOR_LINES: ReadonlySet<string> = new Set(['script', 'style', 'head', 'title']);

/** With `lines`, where a line starts: the opening tag of a paragraph-like block. */
const LINE_OPENING_ELEMENTS: ReadonlySet<string> = new Set([
  'p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre',
]);

/** With `lines`, where a line ends: the closing tag of a block or a list or table. */
const LINE_CLOSING_ELEMENTS: ReadonlySet<string> = new Set([
  'p', 'div', 'li', 'ul', 'ol', 'tr', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'section', 'header', 'footer',
]);

export interface StripHtmlTagsOptions {
  /**
   * Keep the line structure, for text read line by line such as a prompt
   * transcript: `<br>` and the edges of paragraph-like blocks become a newline,
   * every other tag (and a comment) a space so the words either side don't fuse,
   * and `<head>`/`<title>` content goes with script and style. The caller
   * collapses the whitespace.
   */
  lines?: boolean;
}

/**
 * The text of an HTML fragment with every tag removed and the text itself left
 * exactly as written — newlines, indentation and runs of spaces included.
 *
 * For callers that read the result line by line, or only test it for
 * emptiness, where {@link htmlToPlainText} is the wrong tool: it renders HTML,
 * so source newlines become spaces and a "plain text with a few tags" body
 * fuses into one line.
 *
 * It replaces `text.replace(/<[^>]+>/g, '')`, done with htmlparser2's tokenizer
 * (the one html-to-text and sanitize-html already run on every body) instead:
 *   - entities are decoded ONCE: `&amp;lt;` becomes `&lt;`, never `<`;
 *   - `<script>`/`<style>` content is dropped however the end tag is spelled
 *     (`</script >`, `</SCRIPT>`), and comments (Outlook conditionals too);
 *   - a `<` that opens no tag stays text (`a < b`), where the regex deleted
 *     everything up to the next `>`;
 *   - linear time, where the regex was quadratic on a run of `<`: read with
 *     `BoundedParser` (`@sarv-in/mailguard/html`), htmlparser2's parser with
 *     its stack of open elements kept at most 512 deep, so a body that nests
 *     without end or repeats end tags that close nothing is linear too. Up to
 *     that depth it sends the parser's own events, so the text is the same.
 *
 * NOT a sanitizer: the output is text and can hold a `<` (from `&lt;`). Escape
 * it before it goes anywhere HTML is rendered.
 *
 * Known gap, shared with {@link htmlToPlainText}: htmlparser2 ends a comment
 * only at `-->`, not also at the `--!>` browsers accept, so text after a
 * `--!>`-closed comment is dropped — lost, never leaked as markup.
 *
 * `''` for empty or non-string input. Capped at {@link MAX_HTML_PARSE_BYTES}
 * like {@link htmlToPlainText}.
 */
export function stripHtmlTags(html: string, options: StripHtmlTagsOptions = {}): string {
  if (typeof html !== 'string' || html === '') return '';
  const capped = html.length > MAX_HTML_PARSE_BYTES ? html.slice(0, MAX_HTML_PARSE_BYTES) : html;
  const lines = options.lines === true;
  const skipped = lines ? NON_TEXT_ELEMENTS_FOR_LINES : NON_TEXT_ELEMENTS;
  const text: string[] = [];
  let skipDepth = 0;
  const parser = new BoundedParser({
    onopentagname(name) {
      if (skipped.has(name)) skipDepth += 1;
      if (!lines || skipDepth > 0) return;
      text.push(name === 'br' || LINE_OPENING_ELEMENTS.has(name) ? '\n' : ' ');
    },
    onclosetag(name, isImplied) {
      if (skipped.has(name) && skipDepth > 0) {
        skipDepth -= 1;
        if (lines && skipDepth === 0) text.push(' ');
        return;
      }
      // Only a closing tag written in the source: an implied one (a void
      // element's, or a block the parser closed for the author) breaks nothing.
      if (!lines || isImplied || skipDepth > 0) return;
      text.push(LINE_CLOSING_ELEMENTS.has(name) ? '\n' : ' ');
    },
    oncomment() {
      if (lines && skipDepth === 0) text.push(' ');
    },
    ontext(chunk) {
      if (skipDepth === 0) text.push(chunk);
    },
  });
  parser.end(capped);
  return text.join('');
}

/**
 * Repaired `clean_body` for a row that stored it EMPTY while the raw body was
 * downloaded fine — the HTML-only-mail bug above, for rows written before the
 * parser fix. Returns `null` when there is nothing to repair (clean_body already
 * has text) or nothing to repair FROM (no raw body, or a raw body with no
 * readable text at all, e.g. an image-only mail), so the caller can skip the
 * write instead of churning a fat row for no gain.
 *
 * Pure: the caller owns the read and the write.
 */
export function repairedCleanBody(
  cleanBody: string | null | undefined,
  rawBody: string | null | undefined,
): string | null {
  if (typeof cleanBody === 'string' && cleanBody.trim() !== '') return null;
  if (typeof rawBody !== 'string' || rawBody.trim() === '') return null;
  const text = htmlToPlainText(rawBody);
  return text === '' ? null : text;
}

/**
 * The slice of an oversized body worth converting when mining a signature.
 *
 * Mining used to keep the LAST `budget` characters, on the reasoning that a
 * signature is the last thing in a message. That holds for a first message and
 * is false for a reply: mail clients top-post, so the new text — and the
 * sender's OWN signature under it — sits at the TOP, with the quoted chain
 * below. Slicing from the end of a long reply thread therefore discarded the
 * one signature that belongs to the sender and kept whoever's signature ended
 * the quoted chain, which is how a frequent correspondent can put their mobile
 * in every mail they send and still show no number on their contact card.
 *
 * So take BOTH ends, half the budget each. The cut points move to the nearest
 * tag boundary so neither piece begins or ends inside a tag — a half-tag's
 * leftover attributes convert to visible words, which is exactly the numeric
 * junk converting-before-mining exists to avoid.
 *
 * The two pieces are joined by a separator that SURVIVES conversion (a `<br>`
 * for HTML, a blank line otherwise): butted together, the last digits of the
 * head and the first digits of the tail would read as one number that no one
 * ever wrote.
 *
 * Pure. Returns the input unchanged when it already fits.
 */
export function htmlMiningWindow(html: string, budget: number): string {
  if (typeof html !== 'string' || html === '') return '';
  if (budget <= 0 || html.length <= budget) return html;

  const half = Math.floor(budget / 2);

  // Head: drop a trailing partial tag (a `<` with no `>` after it).
  let head = html.slice(0, half);
  const lastOpen = head.lastIndexOf('<');
  if (lastOpen > head.lastIndexOf('>')) head = head.slice(0, lastOpen);

  // Tail: drop a leading partial tag (a `>` that closes a tag opened before
  // the cut, i.e. one that arrives before any `<` of our own).
  let tail = html.slice(-half);
  const firstOpen = tail.indexOf('<');
  const firstClose = tail.indexOf('>');
  if (firstClose >= 0 && (firstOpen < 0 || firstClose < firstOpen)) tail = tail.slice(firstClose + 1);

  return `${head}${html.includes('<') ? '\n<br>\n' : '\n\n'}${tail}`;
}
