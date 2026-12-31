/**
 * Three marks where a browser and `htmlparser2` 10 do not agree on where markup ends
 * and words begin again. A browser is through with it earlier, so words after it
 * were on the screen and missing from the list's preview, from search, and from what
 * the AI and the spam filter read.
 *
 * - `<![CDATA[` is a comment to a browser, over at the first `>`. The parser reads
 *   on to `]]>`. `Pay today <![CDATA[ x > but only if the goods arrived. ]]>` was
 *   "Pay today" to the app, and a link to a false bank page behind the mark was no
 *   link to the check that warns of them.
 * - `--!>` ends a comment in a browser. The parser waits for `-->`.
 * - `<!>` is a whole comment to a browser. The parser waits for one more `>`.
 *
 * In an SVG drawing or a MathML formula a CDATA section is real: all of it up to `]]>`
 * is text. Whether a mark stands in one can take the whole of a browser's rules, and
 * the reader does not even show every mail the same way (the list view cuts frames and
 * scripts out of it first). So {@link Drawing} follows only drawings that are written
 * as programs write them. Where it is not sure, the mail is read once for each thing its
 * marks can be ({@link browserReadings}): to read words twice is harmless, to miss some is
 * what this module is here to end.
 */
import { Tokenizer } from 'htmlparser2';

import { MAX_HTML_PARSE_BYTES } from './mail-parse';

const CDATA = '<![CDATA[';

const MARKS = /<!\[CDATA\[[^>]*>?|<!-?>|--!>/;

/** Nothing to the parser, no longer than the shortest mark, and it keeps a `<` in front of it apart from what follows. */
const NOTHING = '<?>';

/**
 * A mark as `htmlparser2` has to find it to read what a browser reads. In small
 * letters `<![cdata[` is only a declaration to it, which ends at the first `>`.
 */
const asParserNeeds = (mark: string): string =>
  (mark.startsWith(CDATA) ? mark.replace(CDATA, '<![cdata[') : mark.replace('<!', '<?')).replace('--!>', '-->');

type Events = ConstructorParameters<typeof Tokenizer>[1];

/** The tokenizer only, not the parser: it keeps no stack of open elements, so it is linear in any page. */
function tokenizerFor(events: Partial<Events>): Tokenizer {
  const nothing = (): void => {};
  return new Tokenizer({ xmlMode: false, decodeEntities: false }, {
    onattribdata: nothing, onattribentity: nothing, onattribend: nothing, onattribname: nothing,
    oncdata: nothing, onclosetag: nothing, oncomment: nothing, ondeclaration: nothing, onend: nothing,
    onopentagend: nothing, onopentagname: nothing, onprocessinginstruction: nothing, onselfclosingtag: nothing,
    ontext: nothing, ontextentity: nothing,
    ...events,
  });
}

/** Where the comments of `html` end, and all else that is none of its words or tags: the place of the `>` of each. */
export function commentEnds(html: string): ReadonlySet<number> {
  const ends = new Set<number>();
  const add = (_start: number, end: number): void => { ends.add(end); };
  tokenizerFor({ oncomment: add, ondeclaration: add, onprocessinginstruction: add }).write(html);
  return ends;
}

/** The text of a mail that is no page: a CDATA section in it is something somebody wrote about, shown as it stands. To the parser it is a comment, and one without an end takes all that follows with it. */
export const sectionsAsWords = (text: string): string => text.replace(/<!\[CDATA\[[^]*?(?:\]\]>|$)/g, (section) => section.replace(/</g, '&lt;'));

/** Tag names as a browser compares them: of all letters, only A to Z have a small one. */
const nameOf = (written: string): string => written.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const nameAt = (html: string, start: number): string => {
  const name = /[^ \t\n\f\r/>]*/y;
  name.lastIndex = start;
  return name.exec(html)![0];
};

/** Tags that end the drawing or formula they stand in (https://html.spec.whatwg.org/#parsing-main-inforeign), and others not to be sure of there. */
const NOT_IN_DRAWING: ReadonlySet<string> = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'embed',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta', 'nobr',
  'ol', 'p', 'pre', 'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
  // Only with some attributes.
  'annotation-xml',
  // Given a style sheet by the reader's list view.
  'html',
]);

/** A `<font>` that ends a drawing. The one of an SVG font does not. */
const FONT_OF_PAGE = /^font[\s/].*\b(?:color|face|size)\b/is;

/** Elements of a drawing or a formula that hold HTML, in which a mark is a comment. */
const HOLDS_HTML: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['svg', new Set(['foreignobject', 'desc', 'title'])],
  ['math', new Set(['mi', 'mo', 'mn', 'ms', 'mtext'])],
]);

/** Elements in which tags are text to the parser: to a browser too in HTML, but not in a drawing. */
const TEXT_TO_PARSER: ReadonlySet<string> = new Set(['script', 'style', 'title', 'textarea', 'xmp']);

/** Elements in which a browser does not take every tag for one, but the parser does. */
const NOT_TAGS_IN: ReadonlySet<string> = new Set(['iframe', 'noembed', 'noframes', 'plaintext', 'select', 'frameset']);

/**
 * What the reader's list view changes in a mail before it shows it, wherever it stands: it cuts out the first four, up to
 * the next `>`, and puts a style sheet after the first `<html>`.
 */
const CHANGED = /<\/?(?:script|link|i?frame|html)\b/i;
/** It also cuts pieces out of what is between two of these. */
const STYLE = /<\/?style\b/i;
/** The same in text or in a value, where the style sheet it puts in front of a `</head>` matters too, and the ends of text that a browser sees and the parser does not. */
const CHANGED_IN_TEXT = /<(?:\/?(?:script|link|i?frame|html|style|title|textarea|xmp)|\/head)\b/i;
/** The name of a tag it cuts out. A `<` in front of that begins another tag with what follows. */
const CUT_OUT = /^(?:script|link|i?frame)\b/i;
/** Of these, whole elements. Without them a comment is still the same comment, unless it {@link ENDS_EARLIER}. */
const CHANGED_WHOLE = /<(?:(script|style)\b[^<>]*>[^<]*<\/\1|\/i?frame|link|i?frame|html)\b[^<>]*>/gi;
const ENDS_EARLIER = /^-?>|--!?>/;
/** A tag, from its name, that it takes for another one or ends too early. */
const CHANGED_TAG = /^(?:(?:script|style|html)\b[^ \t\n\f\r/>]|(?:script|link|i?frame)\b[^<>]*[<>][^]|(?:style|html)\b[^<>]*>[^])/i;

/**
 * Whether an element of a drawing in which tags are text to the parser has something in it that a browser takes for a
 * tag. If the element holds HTML, a mark in it is a comment, which ends with the first `>`.
 */
function hasTags(content: string, isHtml: boolean): boolean {
  let at = content.indexOf('<');
  while (at !== -1 && content.startsWith(CDATA, at)) {
    const end = content.indexOf(isHtml ? '>' : ']]>', at);
    if (end === -1) return true;
    at = content.indexOf('<', end);
  }
  return at !== -1;
}

/**
 * Whether what follows a mark can be words as it is written: only in a drawing or a formula, also one whose first tag is
 * only there once the list view has cut something out of it, or in an element in which tags are text.
 */
const CAN_BE_TEXT = /<(?:svg|math|plaintext|textarea|xmp|[a-z]*<\/?(?:script|link|i?frame)\b)/gi;

const STYLE_END = /<\/style\b/gi;
/** An end tag, from its name, that is nothing more than that. */
const END_TAG = /[^"'<>]*>/y;

/** Where a mark can stand: in the page, where it is a comment, or in a drawing, and there in words that are drawn or not. */
type Place = 'page' | 'not drawn' | 'drawn';
const PLACES: readonly Place[] = ['page', 'not drawn', 'drawn'];

/** The drawing or formula that is open, as long as it is certain that the reader sees the same one. */
class Drawing {
  /** The names of its open elements, or empty outside of one. */
  private readonly open: string[] = [];
  /** How many of them are a `<text>`. */
  private texts = 0;
  /** Where the content of the innermost element starts. */
  private contentStart = 0;
  private isLost = false;
  private isWithoutStyleEnd = false;
  /** Once that is so, from where on there can be another one. */
  private drawnFrom = 0;

  constructor(private readonly html: string) {}

  /** Where a mark at `at` stands, or each place it can stand in. */
  placesAt(at: number): readonly Place[] {
    // The list view can take a mark for another piece of the page than this does, but there are no words in it.
    if (this.isLost) return at < this.drawnFrom ? PLACES.slice(0, 2) : PLACES;
    if (this.open.length === 0 || this.isInHtml()) return ['page'];
    // An SVG draws words in a `<text>` only. What a drawing program leaves of its own data in the file is not drawn.
    // In a formula, a style can make every word visible.
    return this.open[0] === 'math' || this.texts > 0 ? ['drawn'] : ['not drawn'];
  }

  /** Text, from `start` to `end`. */
  text(start: number, end: number): void {
    if (CHANGED_IN_TEXT.test(this.html.slice(start, end))) this.lose(start);
  }

  comment(start: number, end: number): void {
    const left = this.html.slice(start, end).replace(CHANGED_WHOLE, '');
    if (CHANGED.test(left) || STYLE.test(left) || ENDS_EARLIER.test(left)) this.lose(start);
  }

  /** A declaration. */
  other(start: number, end: number): void {
    const content = this.html.slice(start, end);
    if (CHANGED.test(content) || STYLE.test(content)) this.lose(start);
  }

  /** A CDATA mark, up to its first `>`: a comment, or the start of a section. One that never ends leaves open what it is. */
  mark(start: number, end: number): void {
    if (this.isLost) return;
    if (this.placesAt(start)[0] === 'page') {
      this.other(start, end);
      return;
    }
    const close = this.html.indexOf(']]>', start);
    const section = this.html.slice(start, close);
    if (close === -1 || CHANGED.test(section) || (STYLE.test(section) && this.hasStyleEnd(close))) this.lose(start);
  }

  /** A start tag, from its name up to `end`, and whether the parser takes it for a whole element. */
  opened(start: number, end: number, isWhole: boolean): void {
    if (this.isLost) return;
    const name = nameOf(nameAt(this.html, start));
    const tag = this.html.slice(start, end);
    if (CHANGED_IN_TEXT.test(tag) || CHANGED_TAG.test(tag) || (this.html[start - 2] === '<' && CUT_OUT.test(tag))) this.lose(start - 2);
    if (this.open.length > 0) {
      // Illustrator puts an empty `<i:pgfRef>` into a `<foreignObject>`. No element of HTML has such a name.
      const isInHtml = this.isInHtml() && !(name.includes(':') && this.isEmpty(name, end));
      if (NOT_IN_DRAWING.has(name) || FONT_OF_PAGE.test(tag) || isInHtml || (isWhole && TEXT_TO_PARSER.has(name))) this.lose(start);
    } else if ((NOT_TAGS_IN.has(name) && !this.isEmpty(name, end)) || (TEXT_TO_PARSER.has(name) && isWhole)) this.lose(start - 1);

    // `/ >` closes nothing in a browser.
    const isSelfClosing = isWhole && this.html[end - 2] === '/';
    if (isSelfClosing || (this.open.length === 0 && !HOLDS_HTML.has(name))) return;
    this.open.push(name);
    if (name === 'text') this.texts += 1;
    this.contentStart = end;
  }

  /** An end tag, from its name. */
  closed(start: number): void {
    if (this.isLost) return;
    // A browser reads attributes here too, and a `>` in a quoted value does not end the tag. Of one with a `<` in it, the
    // list view can cut out the end.
    END_TAG.lastIndex = start;
    if (!END_TAG.test(this.html)) this.lose(start);
    // `</ svg>` is a comment to a browser.
    if (this.open.length === 0 || this.html[start - 1] !== '/') return;
    const name = nameOf(nameAt(this.html, start));
    const at = this.open.lastIndexOf(name);
    if (at === -1 || (TEXT_TO_PARSER.has(name) && hasTags(this.html.slice(this.contentStart, start - 2), this.isInHtml()))) this.lose(start);
    // What is still open in it ends with it.
    else for (const ended of this.open.splice(at)) if (ended === 'text') this.texts -= 1;
  }

  /** From here on the reader may see something else than this does. */
  private lose(at: number): void {
    if (this.isLost) return;
    this.isLost = true;
    if (this.open.length > 0) return;
    CAN_BE_TEXT.lastIndex = Math.max(at, 0);
    this.drawnFrom = CAN_BE_TEXT.exec(this.html)?.index ?? this.html.length;
  }

  private isInHtml(): boolean {
    return HOLDS_HTML.get(this.open[0]!)!.has(this.open.at(-1)!);
  }

  /** Whether a style sheet ends behind `from`, which is never less than the last time. */
  private hasStyleEnd(from: number): boolean {
    STYLE_END.lastIndex = this.isWithoutStyleEnd ? this.html.length : from;
    this.isWithoutStyleEnd = !STYLE_END.test(this.html);
    return !this.isWithoutStyleEnd;
  }

  /** Whether the element has no tags in it, and does end. */
  private isEmpty(name: string, end: number): boolean {
    const next = this.html.indexOf('<', end);
    return name !== 'plaintext' && next !== -1 && this.html[next + 1] === '/' && nameOf(nameAt(this.html, next + 2)) === name;
  }
}

/** Text as HTML. Only what would be markup is escaped; at worst the text becomes three times as long. */
const asText = (text: string): string =>
  text.replace(/&(?=[a-z#])|<(?=[a-z/!?])/gi, (found) => (found === '&' ? '&amp;' : '&lt;'));

/** Elements whose content is text to a parser, or never shown. */
const HIDES_WHAT_FOLLOWS = /<(?:script|style|title|textarea|xmp|iframe|noembed|noframes|noscript|head|template)\b/gi;

/**
 * The end of whatever a page leaves open that would hide words after it: a value or a comment, a CDATA section, and
 * each such element in it.
 */
const endOf = (page: string): string =>
  `<!--"'--><!--]]>-->${(page.match(HIDES_WHAT_FOLLOWS) ?? []).map((tag) => `</${tag.slice(1)}>`).join('')}`;

/** The element around each reading where there are several, which closes all that one leaves open, and what in a mail would be one. */
const READING = 'x-reading';
const READING_TAG = new RegExp(`<(?=(?:/\\s*)?${READING})`, 'gi');

/**
 * A section of which it is not certain that it is text: as text, and if there are tags in it once more as the piece of
 * a page it is after the first `>`. Another mark in the mail need not be what this one is.
 */
function asTextAndPage(section: string): string {
  const page = section.slice(section.indexOf('>') + 1 || section.length);
  return asText(section) + (page.includes('<') ? ` ${page.replace(new RegExp(MARKS, 'g'), asParserNeeds)}${endOf(page)}` : '');
}

/** What a mark that may be a comment takes away if it is none, unless there are tags in it. */
const wordsIn = (mark: string): string => (mark.includes('<', CDATA.length) ? '' : asText(mark.slice(CDATA.length).replace(/\]{0,2}>?$/, '')) + NOTHING);

/** A mail without the data of the pictures written into it. */
const withoutPictures = (html: string): string =>
  html.split(';base64,').map((part, at) => (at === 0 ? part : part.slice(Math.max(part.search(/[^\w+/=]/), 0)))).join(';base64,');

/**
 * `html` with the marks above written so that `htmlparser2` 10 finds the words and
 * links in it that a browser shows. Every other byte as written, and HTML without
 * such a mark comes back as it is.
 *
 * For reading only: a check, a prompt, a conversion to text. Never store or show the
 * result as the mail, and never sanitize it instead of the mail.
 *
 * Where it is not certain what a CDATA mark is, these are several: the mail with all such
 * marks as comments, as data, and as words if they can be that. So whatever they are, one of
 * them is what a browser shows, unless there are two such marks in one mail and they are not
 * the same. Known limit: a mark with a `<link>` in it, and a `<style>` or a `<!--` that ends
 * behind it. The list view cuts the first out and then shows what stands in the second, as it
 * does with a declaration.
 */
export function browserReadings(html: string): string[] {
  if (!MARKS.test(html)) return [html];
  const page = read(html, 0);
  if (page.ways === 1) return [page.html];
  // As much again as is read of a mail for its text, so that one of any size needs no more memory than others do, and
  // all readings in that where only pictures make it large.
  const start = html.length * page.ways > MAX_HTML_PARSE_BYTES ? withoutPictures(html).slice(0, MAX_HTML_PARSE_BYTES) : html;
  return PLACES.slice(0, page.ways)
    .map((_place, way) => (way === 0 ? page.html : read(start, way).html))
    .map((reading) => `<${READING}>${reading.replace(READING_TAG, '<?')}${endOf(reading)}</${READING}>`);
}

/** {@link browserReadings} in one, for whoever looks for something: to find a word twice does no harm. */
export const asBrowserReads = (html: string): string => browserReadings(html).join('\n');

/**
 * One reading of `html`: each mark in the first, second or third place it can stand in, or in the first if it has fewer.
 * And how many ways there are to read it.
 *
 * A mark in an attribute, a style sheet or a comment is no markup, which only a
 * tokenizer can tell. So the page is read once, up to each mark, and the mark is put
 * to the tokenizer as it needs it: if that finishes a comment or a declaration, the
 * mark was one, or ended one. Linear.
 */
function read(html: string, way: number): { html: string; ways: number } {
  let ways = 1;
  const drawing = new Drawing(html);
  const written: string[] = [];
  let from = 0;
  /** How much the tokenizer was given, and by how much that is more than the source up to there. */
  let given = 0;
  let ahead = 0;
  /** Where the content began of the comment or declaration that the last piece finished, or -1. */
  let finished = -1;
  /** Where the mark began that is given to the tokenizer now. {@link Drawing.mark} looks into that one. */
  let markAt = Infinity;
  let tag = 0;

  const finish = (start: number, end: number): void => {
    finished = start;
    if (start <= markAt) drawing.other(start - ahead, end - ahead);
  };
  const tokenizer = tokenizerFor({
    oncomment: (start, end) => {
      finished = start;
      drawing.comment(start - ahead, end - ahead);
    },
    ondeclaration: finish,
    onprocessinginstruction: finish,
    ontext: (start, end) => drawing.text(start - ahead, end - ahead),
    onopentagname: (start) => { tag = start - ahead; },
    onopentagend: (end) => drawing.opened(tag, end - ahead + 1, false),
    onselfclosingtag: (end) => drawing.opened(tag, end - ahead + 1, true),
    onclosetag: (start) => drawing.closed(start - ahead),
  });
  const give = (piece: string): void => {
    finished = -1;
    tokenizer.write(piece);
    given += piece.length;
  };
  /** The source up to `to`, as `text` or as written. */
  const keep = (to: number, text = html.slice(from, to)): void => {
    written.push(text);
    from = to;
  };

  const marks = new RegExp(MARKS, 'g');
  for (let found = marks.exec(html); found; found = marks.exec(html)) {
    const [mark] = found;
    const needed = asParserNeeds(mark);
    markAt = Infinity;
    give(html.slice(from, found.index));
    keep(found.index);
    markAt = given;
    const end = from + mark.length;
    // Only a CDATA mark can come without its `>`: a comment to the end of the page.
    give(needed.endsWith('>') ? needed : `${needed}>`);

    // Whether the mark is one by itself, and not a part of a tag or a comment.
    const isMarkup = finished > markAt;
    let places: readonly Place[] = ['page'];
    if (isMarkup && mark.startsWith(CDATA)) {
      drawing.mark(from + CDATA.length, end);
      places = drawing.placesAt(from);
      ways = Math.max(ways, places.length);
    }
    const place = places[way] ?? places[0]!;
    if (finished === -1) keep(end);
    else if (!isMarkup) keep(end, needed);
    else if (place !== 'page') {
      const close = html.indexOf(']]>', from);
      const section = html.slice(from + CDATA.length, close === -1 ? undefined : close);
      const words = places.length === 1 ? asText(section) : asTextAndPage(section);
      keep(close === -1 ? html.length : close + 3, place === 'drawn' ? NOTHING + words + NOTHING : NOTHING);
    } else if (mark === '--!>') {
      // The end of `<!--!>`, which the tokenizer took for a whole comment: open it again.
      give('<!--x');
      keep(end);
    } else keep(end, places.includes('drawn') ? NOTHING + wordsIn(mark) : NOTHING);
    ahead = given - from;
    marks.lastIndex = from;
  }
  keep(html.length);
  return { html: written.join(''), ways };
}
