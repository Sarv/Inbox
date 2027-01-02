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
import { compile, type DomNode, type FormatCallback, type FormatOptions, type HtmlToTextOptions, type SelectorDefinition } from 'html-to-text';

import { asBrowserReads, browserReadings, canBeCutAsText, sectionsAsWords, withSignsApart } from './browser-markup';
import { MAX_HTML_PARSE_BYTES } from './mail-parse';

export { asBrowserReads, browserReadings, canBeCutAsText };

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

/** The elements that frame a page. A browser shows what stands in, before and after them alike. */
const PAGE_ELEMENTS: ReadonlySet<string> = new Set(['html', 'head', 'body']);

/** A letter somebody reads: not a space, nor the invisible characters newsletters pad with. */
const READABLE = /[^\u034f\s\u00ad\u200b-\u200f\u2060]/;

/**
 * `html` with everything a reader sees in the converter's reach.
 *
 * `html-to-text` converts the `<body>` it finds and nothing else, which is right
 * for a page and wrong for a message with a page IN it: an answer above the
 * quoted original, whose own `<html><head><body>` came along. The answer, the
 * signature and a line under the page were dropped, in the text part we send and
 * in the text of the mail we receive. Browsers ignore the frame of such a page,
 * so where words stand outside a body its tags go, and its title with them,
 * which would otherwise turn into words of the message.
 *
 * A page with all its words in its body is returned as it is, so its text stays
 * what it always was. One linear read, and only for HTML that has a body at all.
 */
function withoutInnerPageFrames(html: string): string {
  if (!/<body[\s/>]/i.test(html)) return html;
  const cuts: Array<[from: number, to: number]> = [];
  const open = { page: 0, unread: 0 };
  let titleAt = -1;
  let wordsOutside = false;
  // The parser reports a closing tag up to its name; it ends at the next `>`.
  const endOfTag = (): number => {
    const at = html.indexOf('>', parser.endIndex);
    return at === -1 ? html.length : at + 1;
  };
  // Behind an end tag with a blank in it (`</p >`), the parser reports the `>` of that one.
  const startOfTag = (): number => Math.max(parser.startIndex, html.indexOf('<', parser.startIndex));
  const parser: BoundedParser = new BoundedParser({
    onopentag(name) {
      if (name === 'body') open.page += 1;
      else if (NON_TEXT_ELEMENTS_FOR_LINES.has(name)) open.unread += 1;
      if (name === 'title') titleAt = startOfTag();
      else if (PAGE_ELEMENTS.has(name)) cuts.push([startOfTag(), parser.endIndex + 1]);
    },
    onclosetag(name, isImplied) {
      if (name === 'body') open.page -= 1;
      else if (NON_TEXT_ELEMENTS_FOR_LINES.has(name)) open.unread -= 1;
      if (isImplied) return;
      if (name === 'title') cuts.push([titleAt, endOfTag()]);
      else if (PAGE_ELEMENTS.has(name)) cuts.push([startOfTag(), endOfTag()]);
    },
    ontext(text) {
      wordsOutside ||= open.page === 0 && open.unread === 0 && READABLE.test(text);
    },
  });
  parser.end(html);
  if (!wordsOutside) return html;
  const kept: string[] = [];
  let from = 0;
  for (const [start, end] of cuts) {
    kept.push(html.slice(from, start));
    from = end;
  }
  kept.push(html.slice(from));
  // A line break for each, so that no word runs into the next.
  return kept.join('\n');
}

/**
 * The HTML to give `html-to-text` for `html`: `normalizeHtmlStructure` of it
 * (`@sarv-in/mailguard/html`), never the HTML as written, with its comments ending
 * where a browser ends them ({@link browserReadings}) and without the frame of a
 * page quoted inside it ({@link withoutInnerPageFrames}).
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
export function htmlForTextConversion(written: string): string {
  // A CDATA section written as text is longer than it was, and so is a mail read in several ways: room for that up to the callers' cap, or the mail's last words would go.
  const room = Math.max(written.length, MAX_HTML_PARSE_BYTES);
  const readings = browserReadings(written);
  // Where they do not all fit, the last one goes first: it has the words that the others can lack.
  if (readings.length > 1 && readings.reduce((length, reading) => length + reading.length, 0) > room) readings.reverse();
  const html = noLongerThan(withSignsApart(withoutInnerPageFrames(readings.join('\n'))), room);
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
 * whole message. So what a step may add is limited, and what a cut loses is the
 * end of a hostile body's text. Ordinary mail is never cut: it is not
 * flattened, and normalising only drops tags.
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
 * One compiled converter per option set, built on first use. `convert()`
 * recompiles its selector tree on EVERY call — profiled at two thirds of the
 * time an unread review spends scanning 2,000 bodies — so compile once and reuse.
 */
const converters = new Map<string, (html: string) => string>();

function converterFor(key: string, options: () => HtmlToTextOptions): (html: string) => string {
  const cached = converters.get(key);
  if (cached) return cached;
  const converter = compile({ formatters: { lineOfCell, lineOfItem, paragraphOfMail, lineOfRow, cellInRow }, ...options() });
  converters.set(key, converter);
  return converter;
}

/** For text that people and prompts read: lines as long as they are, and no pictures. */
const withoutPictures = (selectors: SelectorDefinition[]): HtmlToTextOptions => ({
  wordwrap: false,
  selectors: [{ selector: 'img', format: 'skip' }, ...selectors],
});

function convertToText(html: string, converter: (html: string) => string): string {
  if (typeof html !== 'string' || html.trim() === '') return '';
  const capped = html.length > MAX_HTML_PARSE_BYTES ? html.slice(0, MAX_HTML_PARSE_BYTES) : html;
  try {
    return converter(htmlForTextConversion(capped)).trim();
  } catch {
    return '';
  }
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
export function htmlToPlainText(html: string, options: HtmlToPlainTextOptions = {}): string {
  // Signatures are read from the text with links, line by line: "Arun Kumar" and "Sales Manager",
  // a paragraph each in cells side by side, are a name and a title only on lines of their own.
  return options.keepLinkHrefs === true
    ? convertToText(html, converterFor('links', () => withoutPictures(tableSelectors({ links: true }))))
    : convertToText(html, converterFor('words', () => withoutPictures([{ selector: 'a', options: { ignoreHref: true } }, ...tableSelectors({ paragraphsInRow: true })])));
}

/**
 * The text of an HTML part as mailparser writes it into `text` (html-to-text with
 * no options: lines of 80 characters, the addresses of links and pictures in
 * brackets), but for its tables, which read by rows and cells
 * ({@link tableSelectors}). For `parseMail` only, which checks the part's size.
 */
export function textOfHtmlPart(html: string): string {
  return converterFor('part', () => ({ selectors: tableSelectors({ links: true, pictures: true, paragraphsInRow: true }) }))(htmlForTextConversion(html));
}

/** The converter's own node also knows its neighbours, which its types leave out. */
type SiblingNode = DomNode & { prev?: SiblingNode | null; next?: SiblingNode | null; parent?: SiblingNode };

/** A tag, or text with something in it: not the space between tags, nor a comment. */
const isContent = (node: SiblingNode): boolean => node.type === 'tag' || (node.type === 'text' && READABLE.test(node.data ?? ''));

/** What stands beside `elem`, without the space between tags. */
function neighbour(elem: SiblingNode, side: 'prev' | 'next'): SiblingNode | null {
  let beside = elem[side] ?? null;
  while (beside && !isContent(beside)) beside = beside[side] ?? null;
  return beside;
}

/** Whether `elem` is the first (`prev`) or the last (`next`) thing to read in its table cell. */
function isAtCellEdge(elem: SiblingNode, side: 'prev' | 'next'): boolean {
  return !neighbour(elem, side) && (elem.parent?.name !== 'div' || isAtCellEdge(elem.parent, side));
}

/**
 * A paragraph or a div in a table cell. The editor puts one into every cell, as
 * other mail programs do: with the line breaks of an ordinary paragraph around it,
 * each cell stood on a line of its own, and the tab before it on another. Here
 * only what stands above and below it in its cell is a line apart.
 */
const lineOfCell: FormatCallback = (elem, walk, builder) => {
  builder.openBlock({ leadingLineBreaks: isAtCellEdge(elem, 'prev') ? 0 : 1 });
  if (!blankLines(elem)) walk(elem.children, builder);
  builder.closeBlock({ trailingLineBreaks: isAtCellEdge(elem, 'next') ? 0 : 1 });
};

/**
 * The empty lines a paragraph or a div stands for, 0 when there is anything in it. In
 * HTML an empty one takes no room without a `<br>`, which is no line more.
 */
function blankLines(elem: SiblingNode): number {
  let breaks = 0;
  for (const child of (elem.children ?? []) as SiblingNode[]) {
    if (child.type === 'tag' && child.name === 'br') breaks += 1;
    else if (child.type === 'tag' || (child.type === 'text' && READABLE.test(child.data ?? ''))) return 0;
  }
  return Math.max(1, breaks);
}

const isParagraph = (node: SiblingNode | null): node is SiblingNode => node?.type === 'tag' && node.name === 'p';

/**
 * A paragraph, an empty line apart from the next. The empty ones the writer typed between
 * two are that many empty lines, not three for each.
 */
const paragraphOfMail: FormatCallback = (elem, walk, builder) => {
  if (blankLines(elem)) {
    // The next paragraph counts it, and the one before leaves an empty line anyway.
    const before = neighbour(elem, 'prev');
    if (isParagraph(neighbour(elem, 'next')) || (isParagraph(before) && !blankLines(before))) return;
    builder.openBlock({ leadingLineBreaks: 1 });
    builder.closeBlock({ trailingLineBreaks: 0 });
    return;
  }
  let typed = 0;
  for (let before = neighbour(elem, 'prev'); isParagraph(before); before = neighbour(before, 'prev')) {
    const lines = blankLines(before);
    if (!lines) break;
    typed += lines;
  }
  builder.openBlock({ leadingLineBreaks: Math.max(2, typed + 1) });
  walk(elem.children, builder);
  builder.closeBlock({ trailingLineBreaks: 2 });
};

/** A paragraph of a list item: the item is the line. */
const lineOfItem: FormatCallback = (elem, walk, builder) => {
  builder.openBlock({ leadingLineBreaks: 1 });
  if (!blankLines(elem)) walk(elem.children, builder);
  builder.closeBlock({ trailingLineBreaks: 1 });
};

/** What {@link tableSelectors} has to know of the text a converter writes. */
interface TableText extends FormatOptions {
  /** It has the addresses of pictures, so a cell with only a picture says something. */
  pictures?: boolean;
  /** It has the addresses of links. */
  links?: boolean;
  /** A paragraph that is all there is in its cell stands on the line of the row ({@link lineInCell}). */
  paragraphsInRow?: boolean;
}

const CELLS: ReadonlySet<string> = new Set(['td', 'th']);
const TABLE_PARTS: ReadonlySet<string> = new Set(['table', 'tr', ...CELLS]);

/** The answers of {@link saysSomething} for the parts of tables, so that nested ones are read once and not once per level. */
const said = new WeakMap<DomNode, boolean>();

/**
 * Is there anything to read in `elem`? Most mail is laid out with tables, whose
 * rows and cells are often only distance or a picture.
 */
function saysSomething(elem: DomNode, written: TableText): boolean {
  const known = said.get(elem);
  if (known !== undefined) return known;
  const says = (elem.children ?? []).some((child: SiblingNode) =>
    child.type === 'tag' ? writesItself(child, written) || saysSomething(child, written) : isContent(child));
  if (TABLE_PARTS.has(elem.name ?? '')) said.set(elem, says);
  return says;
}

function writesItself({ name, attribs }: DomNode, written: TableText): boolean {
  if (name === 'img') return written.pictures === true && Boolean(attribs?.src || attribs?.alt);
  if (name === 'a') return written.links === true && Boolean(attribs?.href);
  return name === 'hr';
}

/** The tables that have a row in the text already. */
const begun = new WeakSet<DomNode>();

/** Is `row` the first of its table in the text? Only a table's own rows are asked about, in a `tbody` or not. */
function beginsTable(row: SiblingNode): boolean {
  const table = row.parent?.name === 'table' ? row.parent : row.parent?.parent;
  if (table?.name !== 'table' || begun.has(table)) return false;
  begun.add(table);
  return true;
}

/**
 * A table row: a line of its own, and none for a row with nothing to read. The first
 * one keeps the empty line above its table, which html-to-text would take from it.
 */
const lineOfRow: FormatCallback = (elem, walk, builder, written: TableText) => {
  if (!saysSomething(elem, written)) {
    builder.addInline(' ');
    return;
  }
  builder.openBlock({ leadingLineBreaks: beginsTable(elem) ? 2 : 1 });
  walk(elem.children, builder);
  builder.closeBlock({ trailingLineBreaks: 1 });
};

/** Does another cell of the row say something? */
function sharesRow(cell: SiblingNode, written: TableText): boolean {
  return (['prev', 'next'] as const).some((side) => {
    let beside = cell[side];
    while (beside && !(CELLS.has(beside.name ?? '') && saysSomething(beside, written))) beside = beside[side];
    return Boolean(beside);
  });
}

/** Whether everything in `elem` stands on one line. */
const isOneLine = (elem: DomNode): boolean => (elem.children ?? []).every((child) =>
  child.type !== 'tag' || !(child.name === 'br' || child.name === 'hr' || LINE_CLOSING_ELEMENTS.has(child.name ?? '')) && isOneLine(child));

/**
 * What to write of a cell: the cell, or the paragraph or div that is all there is in
 * it, when that is one line. Outlook, Word and our own editor put one into every cell,
 * and as a paragraph each of them would stand on a line of its own, an empty one between.
 */
function lineInCell(cell: SiblingNode): SiblingNode {
  let inner = cell;
  for (;;) {
    const first = inner.children?.[0] as SiblingNode | undefined;
    const only: SiblingNode | null | undefined = first && !isContent(first) ? neighbour(first, 'next') : first;
    if (!only || (only.name !== 'p' && only.name !== 'div') || neighbour(only, 'next')) break;
    inner = only;
  }
  return inner !== cell && isOneLine(inner) ? inner : cell;
}

/**
 * A table cell, a space apart from what stands beside it. The space is HTML's own
 * kind: any number of them is one, and there is none where a line starts or ends. So a
 * table written without space between its tags reads as the same table written with
 * it, and the empty cells of a layout leave no gap.
 */
const cellInRow: FormatCallback = (elem, walk, builder, written: TableText) => {
  builder.addInline(' ');
  if (!saysSomething(elem, written)) return;
  walk((written.paragraphsInRow && sharesRow(elem, written) ? lineInCell(elem) : elem).children, builder);
  builder.addInline(' ');
};

/**
 * Tables in mail we receive: rows are lines, and cells a space apart. Without it
 * html-to-text writes a cell as if it were no element at all, and a mail without space
 * between its tags reads "ItemPriceLamp12", which no search finds and where an amount
 * runs into the number before it.
 *
 * Not the tab of {@link MAIL_TEXT_SELECTORS}, which keeps the columns of a table the
 * user wrote, empty ones too: in a newsletter every picture and every bit of distance
 * is a cell. Nor the library's own table format, which lays out as many columns as a
 * `colspan` asks for.
 */
const tableSelectors = (written: TableText): SelectorDefinition[] => [
  { selector: 'tr', format: 'lineOfRow', options: written },
  ...[...CELLS].map((selector) => ({ selector, format: 'cellInRow', options: written })),
];

/**
 * As the reader of a plain-text mail wants it: addresses kept once, lists
 * compact, headings as written. A table row is a line and its cells stand apart
 * by a tab; not the library's own table format, which lays out as many columns
 * as a `colspan` in the quoted mail asks for.
 */
const MAIL_TEXT_SELECTORS: SelectorDefinition[] = [
  { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
  { selector: 'p', format: 'paragraphOfMail' },
  { selector: 'li > p', format: 'lineOfItem' },
  { selector: 'tr', format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
  // The title of a quoted page is no line of the message.
  { selector: 'title', format: 'skip' },
  ...['td', 'th'].flatMap((cell): SelectorDefinition[] => [
    { selector: `* + ${cell}`, format: 'inlineSurround', options: { prefix: '\t' } },
    ...['p', 'div', 'div > p', 'div > div'].map((block) => ({ selector: `${cell} > ${block}`, format: 'lineOfCell' })),
  ]),
  ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((selector) => ({ selector, options: { uppercase: false } })),
];

/**
 * The text/plain part of a message being sent or saved, from its finished HTML:
 * the text, the signature and the quoted message, for everybody whose mail
 * program shows that part.
 *
 * {@link htmlToPlainText} is what the app reads itself (a preview, a prompt), so
 * it leaves the links out; here they are the message. The bytes of embedded
 * pictures go first: one photo is longer than the most that is converted, and
 * would push everything after it out of the text.
 */
export function mailTextPart(html: string): string {
  if (typeof html !== 'string') return '';
  return convertToText(html.replace(/\ssrc=(?:"data:[^"]*"|'data:[^']*')/gi, ''), converterFor('mail', () => withoutPictures(MAIL_TEXT_SELECTORS)));
}

/**
 * The words of a message's text part. Some senders put their whole HTML page
 * in it; kept as it came, the list's preview, search and every AI prompt read
 * `<!DOCTYPE html>` and a style sheet. Only a text that STARTS as a page is
 * converted: one that talks about tags is what the sender wrote.
 */
export function textOfTextPart(text: string | null | undefined): string {
  if (!text) return '';
  return startsAsHtmlPage(text) ? htmlToPlainText(text) : text;
}

/** Is this text part a whole HTML page, and not words that mention tags? */
export function startsAsHtmlPage(text: string): boolean {
  return /^\s*<(?:!doctype\s+html|html)[\s>]/i.test(text);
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
  /**
   * The input is the text of a mail, which may have a few tags in it, not a page a
   * browser shows: a `<![CDATA[` in it is something somebody wrote about, and stays in
   * the text as it is.
   */
  isText?: boolean;
  /** Read all of it, however long it is, for words that are shown and would otherwise be missing at the end. */
  isWhole?: boolean;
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
 * Comments end where a browser ends them ({@link asBrowserReads}), so the words
 * after one are here too.
 *
 * `''` for empty or non-string input. Capped at {@link MAX_HTML_PARSE_BYTES}
 * like {@link htmlToPlainText}, unless `isWhole` is set.
 */
export function stripHtmlTags(html: string, options: StripHtmlTagsOptions = {}): string {
  if (typeof html !== 'string' || html === '') return '';
  const capped = html.length > MAX_HTML_PARSE_BYTES && !options.isWhole ? html.slice(0, MAX_HTML_PARSE_BYTES) : html;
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
  parser.end(options.isText ? sectionsAsWords(capped) : asBrowserReads(capped));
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
