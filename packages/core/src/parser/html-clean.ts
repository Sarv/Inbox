// HTML cleaner for LLM input — main-process-safe (no DOMParser).
//
// The renderer's DOM-based cleaners use DOMParser, which isn't available
// in Node main. This module is the main-process equivalent, built on the `sanitize-html` library (a battle-tested
// HTML tokenizer) instead of a hand-rolled regex chain. Output
// preserves enough HTML structure for the LLM to understand the email
// (paragraphs, lists, tables, links, emphasis) but strips all noise:
//
//   • <style> / <script> / <head> / <meta> / <link> / <title> blocks
//   • MSO conditional comments and other HTML comments
//   • <img> tags (signature logos, tracking pixels, inline base64
//     images that bloat the payload with no semantic value) — kept
//     content images become a short ` [image] ` marker
//   • All inline attributes EXCEPT href on <a> (color, font-family,
//     class, id, data-*, on* event handlers, MSO-specific markup)
//   • Repeated whitespace and empty leftover tags
//
// What's kept: text content, basic structural tags (p, br, div,
// span, h1-h6, ul/ol/li, table/tr/td, blockquote, pre, code, b,
// strong, i, em, a[href]). The LLM gets enough cues to understand
// "this is a list", "this is a quote", "this is a link" without
// drowning in CSS or base64.
//
// This is NOT a security boundary — it shapes email HTML for an LLM
// prompt. sanitize-html is used for its robust tokenizer, not as an
// XSS filter.
//
// It IS on the main process with mail a stranger wrote (the background
// categorizer runs it on arriving mail; reply drafts, summaries and the
// Inbox Agent on what the user opens), so every step is linear in the
// input: sanitize-html's parser keeps its open elements in a linear stack
// (`linear-parser-stack.ts`), and the text passes are scans, not
// backtracking regexes. Neither changes a character of the output.

import { decodeHTML } from 'entities';
import sanitizeHtml from 'sanitize-html';

import { asBrowserReads, commentEnds, sectionsAsWords } from '../utils/browser-markup';
import { errorDiagnostic } from '../utils/error-diagnostic';
import { createLogger } from '../utils/logger';
import { isTrackerImageSrc } from '../utils/tracker-image';

import { LinearStackTokenizer, LinearStackUnsupportedError } from './linear-parser-stack';

const logger = createLogger('html-clean');

// Structural/text tags worth keeping so the LLM sees document shape.
// Everything not listed is discarded by sanitize-html (its text kept,
// except for `nonTextTags` below whose text is dropped too).
const ALLOWED_TAGS = [
  'p', 'br', 'div', 'span',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
  'blockquote', 'pre', 'code',
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'mark',
  'sub', 'sup', 'small', 'hr', 'a',
];

// The text passes below are exported for their tests only (the parser barrel
// re-exports cleanEmailHtmlForLLM alone).

/** What one `<img>` (its attributes as written) becomes: nothing for a tracker, else ` [image] `. */
function imageMarker(attrs: string): string {
  const w = attrs.match(/\bwidth\s*=\s*['"]?(\d+)/i);
  const h = attrs.match(/\bheight\s*=\s*['"]?(\d+)/i);
  if ((w && parseInt(w[1], 10) <= 2) || (h && parseInt(h[1], 10) <= 2)) return '';
  const srcMatch = attrs.match(/\bsrc\s*=\s*"([^"]*)"/i)
    || attrs.match(/\bsrc\s*=\s*'([^']*)'/i)
    || attrs.match(/\bsrc\s*=\s*([^\s>]+)/i);
  const src = srcMatch?.[1] || '';
  if (!src) return '';
  if (isTrackerImageSrc(src)) return '';
  return ' [image] ';
}

/**
 * Turn a single `<img>` tag into either an empty string (tracker pixels
 * ≤2px or a known-tracker src) or a ` [image] ` text marker for content
 * images. Runs as a PRE-PASS before sanitize-html because the keep-vs-drop
 * decision needs the raw width/height/src attributes, which sanitize-html
 * would otherwise strip. The renderer pipeline
 * (compressHtmlToPlainTextForLLM in services/llm-text) does the full
 * cache-ref dance with hashes; this main-process helper is used for
 * reply-draft context and summaries where the LLM doesn't echo an image
 * back, so a simple marker suffices.
 *
 * Exactly what `s.replace(/<img\b([^>]*)\/?>/gi, …)` did — a tag runs from
 * `<img` to the first `>` after it, its attributes being everything between
 * — found by a scan: that regex, with no `>` left, scanned to the end again
 * from every `<img`, and 50 000 of them held the call for seconds. With no
 * `>` after one `<img`, there is none after any later one either.
 *
 * An `<img` in a comment is passed over when the `>` after it is the end of the comment:
 * without that `>` the comment ran on over the words that follow.
 */
export function replaceImages(s: string): string {
  const start = /<img\b/gi;
  let comments: ReadonlySet<number> | undefined;
  let out = '';
  let copied = 0;
  for (let tag = start.exec(s); tag; tag = start.exec(s)) {
    const end = s.indexOf('>', tag.index + tag[0].length);
    if (end === -1) break;
    comments ??= commentEnds(s);
    if (comments.has(end)) {
      start.lastIndex = end + 1;
      continue;
    }
    out += s.slice(copied, tag.index) + imageMarker(s.slice(tag.index + tag[0].length, end));
    copied = end + 1;
    start.lastIndex = copied;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

/**
 * Every run of whitespace holding three or more line breaks, as one blank
 * line: what `/(\s*\n\s*){3,}/g` → `'\n\n'` did (its match is always a
 * whole run), one pass over each run instead of a regex that rescans a run
 * from each of its characters — quadratic on a long run of non-breaking
 * spaces, which held the call for over a minute at 200 000.
 */
export function collapseBlankLines(s: string): string {
  return s.replace(/\s+/g, (run) => {
    let breaks = 0;
    for (const char of run) if (char === '\n' && ++breaks === 3) return '\n\n';
    return run;
  });
}

/**
 * Every `<span>…</span>` and `<small>…</small>` (any case) unwrapped to its
 * content, an opening tag paired with the FIRST matching closing tag after
 * it: what `/<(span|small)>([\s\S]*?)<\/\1>/gi` → `'$2'` did. That regex
 * searched to the end from every opening tag with no closing tag after it —
 * and the text holds such tags once entities are decoded (`&lt;span&gt;`).
 * Here each name stops being searched for once it has no closing tag left.
 */
export function unwrapSpanAndSmall(s: string): string {
  const opening = /<(span|small)>/gi;
  const closing: Record<string, RegExp> = { span: /<\/span>/gi, small: /<\/small>/gi };
  const exhausted = new Set<string>();
  let out = '';
  let copied = 0;
  for (let tag = opening.exec(s); tag && exhausted.size < 2; tag = opening.exec(s)) {
    const name = tag[1]!.toLowerCase();
    if (exhausted.has(name)) continue;
    const close = closing[name]!;
    close.lastIndex = tag.index + tag[0].length;
    const end = close.exec(s);
    if (!end) {
      exhausted.add(name);
      continue;
    }
    out += s.slice(copied, tag.index) + s.slice(tag.index + tag[0].length, end.index);
    copied = end.index + end[0].length;
    opening.lastIndex = copied;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

/** Whether the log has said that sanitize-html's parser refused the linear stack. */
let linearStackRefusalLogged = false;

/**
 * sanitize-html, with its htmlparser2 keeping its open elements in a linear
 * stack (`LinearStackTokenizer`). That parser keeps them in an array every
 * start tag shifts and every end tag searches, so a body that never closes its
 * elements, or repeats end tags that close nothing, cost the square of its
 * length: `<div>` 20 000 times then `</p>` 25 000 times took most of a second
 * per call, `<svg><title>` repeated about 0.2 s. The parser reads exactly as
 * before — same events, same output, for every input
 * (test/unit/parser/linear-parser-stack.test.ts, html-clean-linear.test.ts).
 *
 * Should an htmlparser2 update use its stack in a way the linear stack does
 * not support, the stack throws `LinearStackUnsupportedError` rather than
 * answer wrong; that body is then sanitized as before (correct, not linear),
 * and the log says so once. Only that refusal: any other error is
 * sanitize-html's own, would fail the same way without the linear stack, and
 * is thrown as it is, neither retried nor logged as a refusal.
 */
function sanitizeLinear(html: string, options: sanitizeHtml.IOptions): string {
  try {
    return sanitizeHtml(html, { ...options, parser: { Tokenizer: LinearStackTokenizer } as unknown as sanitizeHtml.IOptions['parser'] });
  } catch (error) {
    if (!(error instanceof LinearStackUnsupportedError)) throw error;
    if (!linearStackRefusalLogged) {
      linearStackRefusalLogged = true;
      logger.warn('[html-clean] the HTML parser refused the linear stack; sanitizing without it', errorDiagnostic(error));
    }
    return sanitizeHtml(html, options);
  }
}

export interface CleanEmailHtmlOptions {
  /** Truncate the output to this many characters. Default: no truncation. */
  maxLength?: number;
  /**
   * If true, drop <a> href values too — keep only the anchor text. Reduces
   * tokens further but loses the "where does this link go" signal.
   * Default: false (keep href, lets the LLM see suspicious URLs).
   */
  dropLinkHrefs?: boolean;
  /** The body is text, not HTML: a `<![CDATA[` in it is words, with all up to its end. */
  isText?: boolean;
}

// Hard cap on the raw HTML we feed the cleaner. sanitize-html tokenizes the
// whole input synchronously, so an enormous marketing HTML body would
// otherwise stall the (main-process) call for many ms. The cleaned output is
// truncated to `maxLength` anyway, and the LLM only ever sees a small slice —
// so trimming the INPUT first bounds the work with no loss of useful signal.
const MAX_CLEAN_INPUT_CHARS = 200_000; // ~200 KB of HTML

/** CDATA marks, and style sheets up to their end tag, so that a mark in one is not found. */
const LEFT_CDATA = /<style\b[^]*?(?=<\/style|$)|<!\[CDATA\[/gi;

/**
 * A mark that `asBrowserReads` left, so that sanitize-html hides nothing behind it: since 2.18.2
 * it ends every mark at the first `>`, a real section in a drawing's style sheet as well, and a
 * `<!--` in that one then took the rest of the mail along. There the section becomes text. End
 * tags stay tags: the `<style` can stand in a comment, and a title left open hides the rest.
 */
const leftMark = (found: string): string => found === '<![CDATA['
  ? '<![cdata['
  : found.replace(/<!\[CDATA\[[^]*?(?:\]\]>|$)/g, (section) => section.replace(/<(?!\/)/g, '&lt;'));

/**
 * Clean an email's HTML body for an LLM prompt. See file header for
 * what's stripped vs kept.
 */
export function cleanEmailHtmlForLLM(html: string, options: CleanEmailHtmlOptions = {}): string {
  let s = html || '';
  if (!s) return '';
  if (s.length > MAX_CLEAN_INPUT_CHARS) s = s.slice(0, MAX_CLEAN_INPUT_CHARS);

  // 1. Pre-pass: end comments where the reader's browser ends them, then
  //    collapse <img> tags into markers / drop trackers before sanitize-html
  //    strips the attributes we need to make that call. A CDATA mark that is
  //    left stands in what the older of the two parsers takes for text: in a
  //    style sheet it is text here too, anywhere else a comment.
  s = options.isText ? sectionsAsWords(s) : asBrowserReads(s).replace(LEFT_CDATA, leftMark);
  s = replaceImages(s);

  // 2. sanitize-html does the heavy lifting: it strips <style>/<script>/
  //    <head>/<title> (tag AND text via nonTextTags), drops
  //    <meta>/<link> and every other non-allowed tag, removes HTML comments
  //    (incl. MSO conditionals), and keeps only href on <a>.
  //    The reader runs no scripts and so shows what is in a <noscript>, or in
  //    a head that is none: asBrowserReads has taken those tags away.
  //    Linear in the body: see sanitizeLinear.
  s = sanitizeLinear(s, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { a: options.dropLinkHrefs ? [] : ['href'] },
    nonTextTags: ['style', 'script', 'head', 'title', 'noscript'],
    disallowedTagsMode: 'discard',
  });

  // 3. Undo sanitize-html's output escaping so the LLM reads plain text. Its
  //    parser has already decoded every entity the sender wrote, then it
  //    re-escapes only & < > (and " in attributes), so ONE decoding pass gives
  //    back exactly the text the reader sees. The hand-rolled chain this
  //    replaces decoded &amp; first and then ran the others over its output:
  //    a sender's `&amp;lt;script&amp;gt;` — shown to the reader as the literal
  //    text "&lt;script&gt;" — reached the prompt as a `<script>` tag.
  s = decodeHTML(s);

  // 4. Collapse whitespace. Keep paragraph-style breaks (blank lines)
  //    but compress runs of spaces and 3+ blank lines.
  s = s.replace(/[ \t]+/g, ' ');
  s = collapseBlankLines(s);

  // 5. Iteratively strip empty tags left behind after sanitize
  //    (e.g. <span> </span> → "", <p></p> → ""). Capped to avoid
  //    pathological loops.
  for (let i = 0; i < 8; i++) {
    const before = s;
    s = s.replace(/<(\w+)>\s*<\/\1>/g, '');
    s = unwrapSpanAndSmall(s);
    if (s === before) break;
  }

  // 6. Collapse runs of <br> (sanitize-html renders them as `<br />`).
  s = s.replace(/(<br\s*\/?>\s*){3,}/gi, '<br /><br />');

  // 7. Trim and optionally truncate.
  s = s.trim();
  if (options.maxLength && s.length > options.maxLength) {
    s = s.substring(0, options.maxLength);
  }
  return s;
}
