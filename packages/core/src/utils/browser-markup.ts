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
 *
 * And there are elements in which tags are text to one of the two and tags to the other
 * (`<style>` in a drawing, `<style/>`, `<noembed>`), end tags that do not end at the same `>`,
 * and tags the list view cuts out of the middle of something. After one of those the two can
 * take any piece of the page for something else. {@link Tags} finds them, and such a mail is
 * read once more without any rules ({@link flatReading}).
 */
import { Tokenizer } from 'htmlparser2';

import { flatReading } from './flat-reading';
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

/** Where each start tag of `name` in `html` begins and ends: none in a comment, in a value or in another tag. */
export function startTagsOf(html: string, name: string): Array<[from: number, to: number]> {
  const found: Array<[from: number, to: number]> = [];
  let tag = 0;
  const opened = (end: number): void => {
    if (nameOf(nameAt(html, tag)) === name) found.push([tag - 1, end + 1]);
  };
  tokenizerFor({ onopentagname: (start) => { tag = start; }, onopentagend: opened, onselfclosingtag: opened }).write(html);
  return found;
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
/** The same without the elements of HTML: whether a browser reads tags where they are text to the parser. */
const CAN_BE_DRAWING = /<(?:svg|math|[a-z]*<\/?(?:script|link|i?frame)\b)/gi;

const STYLE_END = /<\/style\b/gi;
const HEAD_END = /<\/head[ \t\n\f\r/>]/i;
/** An end tag, from its name, that is nothing more than that. */
const END_TAG = /[^"'<>]*>/y;

/** An end tag, from its name, that ends with its first `>` to a browser too, which reads attributes in it. */
const ENDS_AT_ONCE = /[^=>]*>|[^"'=>]*(?:=(?:"[^"'=>]{0,1000}"|'[^"'=>]{0,1000}')?[^"'=>]{0,1000}){1,20}>/y;
/** In a tag, the start of another one that does not end in the same value: the list view cuts such a piece out up to the next `>`. */
const LEFT_OPEN_IN_TAG = /<[a-z/!](?![^<>"']*>)/i;
/** The same at the end of a comment. */
const LEFT_OPEN_IN_COMMENT = /<[a-z/][^<>]*$/i;
/** Elements in which tags are text to the parser, and whose content is never shown unless a `style` of their own says so. */
const NEVER_SHOWN: ReadonlySet<string> = new Set(['script', 'style', 'title']);
const HAS_STYLE = /[\s"'/]style\s*=/i;
/** A `style` that can be read as it stands: no string, escape or sign in it. Any other blank than these five begins a value to a browser. */
const PLAIN_STYLE = /[ \t\n\f\r"'/]style[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"'&\\=<>{}]*)"|'([^"'&\\=<>{}]*)'|([^\s"'&\\=<>{}]+)(?=[ \t\n\f\r>]))/gi;
/** The attribute with which a `<template>` is shown, by a style sheet of its own that hides and shows what it likes. */
const SHADOW_ROOT = /shadowroot/i;
/** The address of a link in a drawing, which the parser knows as `href` only. */
const DRAWN_ADDRESS = /[ \t\n\f\r"'/]xlink:href/i;
/** One of its rules that does not show the element: that it is hidden, or something else about it. */
const SHOWS_NOTHING = /^\s*(?:display\s*:\s*none\s*(?:!\s*important\s*)?|(?!(?:display|all)\s*:)[a-z-]+\s*:.*)?$/is;

/**
 * Whether a tag says of its element, which is never shown otherwise, that it is. Outlook on the web writes
 * `<style type="text/css" style="display:none;">` into every mail.
 */
const saysItIsShown = (tag: string): boolean =>
  HAS_STYLE.test(tag.replace(PLAIN_STYLE, (whole: string, inDouble?: string, inSingle?: string, plain?: string) =>
    ((inDouble ?? inSingle ?? plain)!.split(';').every((rule) => SHOWS_NOTHING.test(rule)) ? ' ' : whole)));
/** Elements that the parser knows by their whole name only: to it, `</template/>` is the end of something else. */
const ENDS_WITH_SLASH = /^(?:template|noscript|head|option|select|iframe|noembed|noframes)\//i;
/** Elements in which tags are text to a browser, and tags to the parser. Never shown either, but for a `<noframes>` with such a `style`. */
const TEXT_TO_BROWSER: ReadonlySet<string> = new Set(['iframe', 'noembed', 'noframes']);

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
  /** Once that is so, from where on a mark can be words, and from where on there can be another one. */
  private wordsFrom = 0;
  private drawnFrom = 0;

  constructor(private readonly html: string) {}

  /** Where a mark at `at` stands, or each place it can stand in. */
  placesAt(at: number): readonly Place[] {
    // The list view can take a mark for another piece of the page than this does, but there are no words in it.
    if (this.isLost) return at < this.wordsFrom ? PLACES.slice(0, 2) : PLACES;
    if (this.open.length === 0 || this.isInHtml()) return ['page'];
    // An SVG draws words in a `<text>` only. What a drawing program leaves of its own data in the file is not drawn.
    // In a formula, a style can make every word visible.
    return this.open[0] === 'math' || this.texts > 0 ? ['drawn'] : ['not drawn'];
  }

  /** Whether a tag at `at` stands in a drawing, in which a browser reads tags where the parser reads text. */
  drawsAt(at: number): 'yes' | 'maybe' | 'no' {
    if (this.isLost) return at >= this.drawnFrom ? 'maybe' : 'no';
    return this.open.length > 0 && !this.isInHtml() ? 'yes' : 'no';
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
    this.wordsFrom = this.nextOf(CAN_BE_TEXT, at);
    this.drawnFrom = this.nextOf(CAN_BE_DRAWING, at);
  }

  private nextOf(what: RegExp, from: number): number {
    what.lastIndex = Math.max(from, 0);
    return what.exec(this.html)?.index ?? this.html.length;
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

/** Whether something the list view cuts out begins in the values of a tag. */
const cutsInto = (tag: string): boolean => CHANGED_IN_TEXT.test(tag) || LEFT_OPEN_IN_TAG.test(tag);
/** A paragraph, from its name, that is an empty one to the list view if its end tag stands behind a `>` in its values. */
const ENDS_IN_VALUE = /^(?:p|div)\b[^<>]*>[^]/i;
/**
 * In a style sheet, a `<` that can begin its end tag once the list view has cut out what follows: a rule
 * (`<@import "x";/style>`), or a tag. Or the start of any other end tag, of which it can cut out the middle.
 */
const CAN_END_SHEET = /<[/@<]/;
/** The end of a comment or of a section, once the rule in the middle of it is cut out: `-@import "x";->`. */
const ENDS_ONCE_CUT = /[-!\]]@/;

/**
 * Whether the parser finds the same tags in a mail as a browser. It is asked about every tag, comment and piece of text
 * in turn. As long as it knows of none that the two could take for different things, both are at the same place of the
 * page.
 */
class Tags {
  /** Whether there was one that a browser can take for something else. */
  areMisread = false;
  /** Whether the list view, which cuts pieces out of the text of a mail, would cut into the middle of something. */
  canBeCut = true;
  /** The element that is open and in which tags are text to the parser, where its content starts, and whether it stands in a drawing. */
  private text?: { name: string; start: number; isDrawn: ReturnType<Drawing['drawsAt']> };
  /** Where a browser finds the end of an element in which tags are text to it, or -1. */
  private hiddenUntil = -1;
  /** Whether a choice of a list is open, which shows the text of all that is in it, also of a title or a style sheet. */
  private isInOption = false;
  /** Whether nothing else stands in that choice. Behind a `<div>` in it, a browser goes on in the choice after its `</option>`. */
  private isPlainOption = false;
  /** The name of the list that is open, if nothing but choices stands in it: its end tag ends the choice, too. */
  private plainList = '';
  /** Where the last piece ended. */
  private last = 0;
  /** By what is searched, the next of it. */
  private readonly nexts = new Map<string, number>();

  constructor(private readonly html: string) {}

  words(start: number, end: number): void {
    this.reach(start, end);
    const words = this.html.slice(start, end);
    if (!CHANGED_IN_TEXT.test(words)) return;
    this.canBeCut = false;
    // `</style/>` ends a style sheet to a browser.
    if (this.text && new RegExp(`</${this.text.name}/`, 'i').test(words)) this.areMisread = true;
  }

  comment(start: number, end: number): void {
    this.reach(start, end + 1);
    const content = this.html.slice(start, end);
    const left = content.replace(CHANGED_WHOLE, '');
    if (CHANGED.test(left) || STYLE.test(left) || ENDS_EARLIER.test(left) || LEFT_OPEN_IN_COMMENT.test(left) || (STYLE.test(content) && ENDS_ONCE_CUT.test(content))) this.canBeCut = false;
  }

  /** A declaration, a mark, or a section. */
  other(start: number, end: number): void {
    this.reach(start, end + 1);
    const content = this.html.slice(start, end);
    if (CHANGED.test(content) || STYLE.test(content) || LEFT_OPEN_IN_COMMENT.test(content)) this.canBeCut = false;
  }

  opened(start: number, end: number, isWhole: boolean, isDrawn: ReturnType<Drawing['drawsAt']>): void {
    this.reach(start, end);
    const name = nameOf(nameAt(this.html, start));
    const tag = this.html.slice(start, end);
    // What is left in front of a tag that is cut out begins another one with what follows.
    if (cutsInto(tag) || CHANGED_TAG.test(tag) || ENDS_IN_VALUE.test(tag) || (this.html[start - 2] === '<' && CUT_OUT.test(tag))) this.canBeCut = false;
    const isText = TEXT_TO_PARSER.has(name) || TEXT_TO_BROWSER.has(name);
    if (name === 'plaintext' || (isText && this.isInOption) || (name === 'template' && (isDrawn !== 'no' || SHADOW_ROOT.test(tag))) || (name === 'a' && isDrawn !== 'no' && DRAWN_ADDRESS.test(tag)) || (name === 'noframes' && saysItIsShown(tag))) this.areMisread = true;
    this.choice(name);
    if (TEXT_TO_PARSER.has(name)) {
      if (isWhole || (NEVER_SHOWN.has(name) && saysItIsShown(tag))) this.areMisread = true;
      else this.text = { name, start: end, isDrawn };
    } else if (TEXT_TO_BROWSER.has(name) && this.hiddenUntil === -1) this.hiddenUntil = this.next(`</${name}(?=[ \\t\\n\\f\\r/>])`, end);
  }

  closed(start: number): void {
    // Where a browser found the end it waited for, the parser has to find it too.
    if (start - 2 === this.hiddenUntil) this.hiddenUntil = -1;
    const at = this.html.indexOf('>', start);
    const end = at === -1 ? this.html.length : at + 1;
    this.reach(start, end);
    ENDS_AT_ONCE.lastIndex = start;
    // To the parser `</ a>` is an end tag, and two characters that nobody can see are a `<` and a `/`.
    const tag = this.html.slice(start, end);
    if (!this.html.startsWith('</', start - 2) || !ENDS_AT_ONCE.test(this.html) || ENDS_WITH_SLASH.test(tag)) this.areMisread = true;
    // The list view shows the end of a script that never began.
    if (cutsInto(tag) || (this.text?.name !== 'script' && /^script\b/i.test(tag))) this.canBeCut = false;
    const name = /^(?:option|select|datalist)(?![^ \t\n\f\r/>])/i.exec(tag)?.[0].toLowerCase();
    if (name && (name === 'option' ? this.isPlainOption : name === this.plainList)) this.isInOption = false;
    if (name && name !== 'option') this.plainList = '';
    this.endText(start - 2);
  }

  private choice(name: string): void {
    if (name === 'select' || name === 'datalist') this.plainList = this.plainList || this.isInOption ? '' : name;
    else if (name === 'option') {
      this.isPlainOption ||= !this.isInOption;
      this.isInOption = true;
    } else if (name !== 'optgroup') {
      this.isPlainOption = false;
      this.plainList = '';
    }
  }

  /**
   * What the tokenizer has not told of yet when it was given the whole page. A tag without an end is nothing to a browser,
   * but the list view can cut its start out, and the page around the mail ends it. A mail that was cut off in the middle
   * of a name has nothing to hide.
   */
  leftOpen(): void {
    // The tokenizer was given `--!>` as a mark that is shorter by its `>`.
    const rest = this.html.slice(this.last).replace(/^>/, '');
    if (/^<(?:[a-z/?]|!(?!--|\[CDATA\[))/i.test(rest) && (/[^a-z\d]/i.test(rest.slice(2)) || CHANGED_IN_TEXT.test(rest))) this.canBeCut = false;
  }

  /** The end of the page. */
  finish(): void {
    // Of a script without an end the list view cuts out the tag alone, and shows what follows it.
    if (this.text?.name === 'script' || this.hiddenUntil !== -1) this.areMisread = true;
    // Of a style sheet without an end the reader shows what follows the head.
    if (this.text?.name === 'style' && HEAD_END.test(this.html.slice(this.text.start))) this.areMisread = true;
    this.endText(this.html.length);
  }

  private endText(end: number): void {
    if (!this.text) return;
    const { name, start, isDrawn } = this.text;
    this.text = undefined;
    const content = this.html.slice(start, end);
    if (name === 'style' && (CAN_END_SHEET.test(content) || (isDrawn !== 'no' && ENDS_ONCE_CUT.test(content)))) this.canBeCut = false;
    // To a browser, a script goes on behind the end of one that is written in a comment in it.
    if (name === 'script' && content.includes('<!--') && /<script/i.test(content.slice(content.indexOf('<!--')))) this.areMisread = true;
    if (isDrawn === 'no') return;
    // The title of a drawing holds HTML, in which a section is a comment.
    if (this.hasTags(start, end, ']]>') || ((isDrawn === 'maybe' || name === 'title') && this.hasTags(start, end, '>'))) this.areMisread = true;
  }

  /** Whether a browser that reads tags there finds one from `start` to `end`, if a CDATA section goes up to `sectionEnd`. A whole comment (`<style><!-- … --></style>`) is none. */
  private hasTags(start: number, end: number, sectionEnd: string): boolean {
    for (let at = this.html.indexOf('<', start); at !== -1 && at < end; at = this.html.indexOf('<', at)) {
      if (this.html.startsWith('<!--', at)) {
        // `<!-->` is a whole one.
        at = this.next('--!?>', at + 2, sectionEnd);
        if (at === -1 || at >= end) return true;
        continue;
      }
      if (!this.html.startsWith(CDATA, at)) return true;
      at = this.next(sectionEnd, at);
      // Nothing is shown behind a section without an end.
      if (at === -1) return false;
      if (at >= end) return true;
    }
    return false;
  }

  /** The next piece, which must not lie across the end that a browser waits for. */
  private reach(start: number, end: number): void {
    if (this.hiddenUntil !== -1 && (start > this.hiddenUntil || end > this.hiddenUntil + 1)) this.areMisread = true;
    this.last = Math.max(this.last, end);
  }

  /** Where `what` is next from `from` on, or -1. Each part of the page is searched once by each `whoAsks`, who never goes back. */
  private next(what: string, from: number, whoAsks = ''): number {
    const key = what + whoAsks;
    let at = this.nexts.get(key) ?? 0;
    if (at !== -1 && at < from) {
      const search = new RegExp(what, 'gi');
      search.lastIndex = from;
      at = search.exec(this.html)?.index ?? -1;
      this.nexts.set(key, at);
    }
    return at;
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
const READING_TAG = new RegExp(`<(/\\s*)?${READING}`, 'gi');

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
 * links in it that a browser shows. Every other byte is as written. HTML without such
 * a mark, a head with words in it, a `<noscript>`, and a tag that a browser takes for
 * something else comes back as it is.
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
  if (!html.includes('<')) return [html];
  const page = read(html, 0);
  if (page.ways === 1 && !page.isMisread) return [withoutFalseHead(page.html)];
  // As much again as is read of a mail for its text, so that one of any size needs no more memory than others do, and
  // all readings in that where only pictures make it large.
  const count = page.ways + (page.isMisread ? 1 : 0);
  const start = html.length * count > MAX_HTML_PARSE_BYTES ? withoutPictures(html).slice(0, MAX_HTML_PARSE_BYTES) : html;
  return PLACES.slice(0, page.ways)
    .map((_place, way) => withoutFalseHead(way === 0 ? page.html : read(start, way).html))
    .concat(page.isMisread ? flatReading(start) : [])
    .map((reading) => `<${READING}>${reading.replace(READING_TAG, '<$1x-other')}${endOf(reading)}</${READING}>`);
}

/**
 * `html` with each `<` of its words that stands right in front of a tag escaped. Before a page is converted, an end tag
 * that closes nothing is taken out of it, and the `<` would begin a tag with the words behind it.
 */
export function withSignsApart(html: string): string {
  if (!/<<[a-z/!?]/i.test(html)) return html;
  const kept: string[] = [];
  let from = 0;
  let tag = 0;
  let isText = false;
  const tokenizer = tokenizerFor({
    onopentagname: (start) => { tag = start; },
    onopentagend: () => { isText = TEXT_TO_PARSER.has(nameOf(nameAt(html, tag))); },
    onclosetag: () => { isText = false; },
    ontext: (_start, end) => {
      if (isText || html[end - 1] !== '<' || !/^<[a-z/!?]/i.test(html.slice(end, end + 2))) return;
      kept.push(html.slice(from, end - 1), '&lt;');
      from = end;
    },
  });
  tokenizer.write(html);
  tokenizer.end();
  return kept.join('') + html.slice(from);
}

/**
 * Whether scripts, frames, links and empty lines can be cut out of the text of a mail, and what a browser shows of the
 * rest is what the app reads. If not, a browser has to take the mail apart first: `withPlainTags` in the desktop app.
 */
export function canBeCutAsText(html: string): boolean {
  if (!html.includes('<')) return true;
  const { isMisread, canBeCut } = read(html, 0);
  return canBeCut && !isMisread;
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
function read(html: string, way: number): { html: string; ways: number; isMisread: boolean; canBeCut: boolean } {
  let ways = 1;
  const drawing = new Drawing(html);
  const tags = new Tags(html);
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
    if (start > markAt) return;
    drawing.other(start - ahead, end - ahead);
    tags.other(start - ahead, end - ahead);
  };
  const opened = (end: number, isWhole: boolean): void => {
    tags.opened(tag, end, isWhole, drawing.drawsAt(tag));
    drawing.opened(tag, end, isWhole);
  };
  const tokenizer = tokenizerFor({
    oncomment: (start, end) => {
      finished = start;
      drawing.comment(start - ahead, end - ahead);
      tags.comment(start - ahead, end - ahead);
    },
    ondeclaration: finish,
    onprocessinginstruction: finish,
    ontext: (start, end) => {
      drawing.text(start - ahead, end - ahead);
      tags.words(start - ahead, end - ahead);
    },
    onopentagname: (start) => { tag = start - ahead; },
    onopentagend: (end) => opened(end - ahead + 1, false),
    onselfclosingtag: (end) => opened(end - ahead + 1, true),
    onclosetag: (start) => {
      tags.closed(start - ahead);
      drawing.closed(start - ahead);
    },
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
    markAt = Infinity;
    let places: readonly Place[] = ['page'];
    if (isMarkup && mark.startsWith(CDATA)) {
      drawing.mark(from + CDATA.length, end);
      tags.other(from + CDATA.length, end - 1);
      places = drawing.placesAt(from);
      ways = Math.max(ways, places.length);
    }
    const place = places[way] ?? places[0]!;
    if (finished === -1) keep(end);
    else if (!isMarkup) keep(end, needed);
    else if (place !== 'page') {
      const close = html.indexOf(']]>', from);
      const section = html.slice(from + CDATA.length, close === -1 ? undefined : close);
      tags.other(from + CDATA.length, from + CDATA.length + section.length);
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
  give(html.slice(from));
  tags.leftOpen();
  tokenizer.end();
  tags.finish();
  keep(html.length);
  return { html: written.join(''), ways, isMisread: tags.areMisread, canBeCut: tags.canBeCut };
}

/** Elements of a head. To a browser, any other ends it. */
const IN_HEAD: ReadonlySet<string> = new Set(['head', 'title', 'style', 'script', 'noscript', 'template', 'meta', 'link', 'base', 'basefont', 'bgsound']);
/** What Office leaves there as its settings (`<o:PixelsPerInch>96</o:PixelsPerInch>`). Anything else in such an element is words. */
const SETTINGS: ReadonlySet<string> = new Set(['0', '96', '100', 'true', 'false', 'normal', 'clean', 'print', 'x-none', 'en-us', 'microsoftinternetexplorer4']);

/**
 * `html` without the tags of a head that has words in it, and of a `<noscript>`. A browser ends the head at the first
 * word, and the reader runs no scripts: both are shown, and left out by whoever reads the text of a page.
 */
function withoutFalseHead(html: string): string {
  if (!/<(?:head|noscript)[\s/>]/i.test(html)) return html;
  const heads: Array<[from: number, to: number]> = [];
  const others: Array<[from: number, to: number]> = [];
  let open = 0;
  let isUnread = false;
  let hasWords = false;
  let tag = 0;
  /** Whether the last element is one of Office's, and whether one that ends the head stands in it. */
  let isOffice = false;
  let isEnded = false;
  const cut = (name: string, from: number, end: number): void => {
    if (name === 'head') heads.push([from, end]);
    else if (name === 'noscript') others.push([from, end]);
  };
  const opened = (end: number): void => {
    const name = nameOf(nameAt(html, tag));
    if (name === 'head') {
      isEnded &&= open > 0;
      open += 1;
    } else if (name === 'body') {
      // The body ends the head only where nothing else is open in it: to the parser all of the page stood in the head.
      hasWords ||= open > 0 && isEnded;
      open = 0;
    }
    isEnded ||= !IN_HEAD.has(name);
    isUnread ||= NEVER_SHOWN.has(name);
    isOffice = name.includes(':');
    cut(name, tag - 1, end + 1);
  };
  const tokenizer = tokenizerFor({
    onopentagname: (start) => { tag = start; },
    onopentagend: opened,
    onselfclosingtag: opened,
    onclosetag: (start) => {
      const name = nameOf(nameAt(html, start));
      const end = html.indexOf('>', start);
      if (name === 'head' && open > 0) open -= 1;
      if (NEVER_SHOWN.has(name)) isUnread = false;
      isOffice = false;
      cut(name, html.lastIndexOf('<', start), end === -1 ? html.length : end + 1);
    },
    ontext: (start, end) => {
      if (hasWords || open === 0 || isUnread) return;
      const words = html.slice(start, end).trim();
      hasWords = words !== '' && !(isOffice && SETTINGS.has(words.toLowerCase()));
    },
  });
  tokenizer.write(html);
  tokenizer.end();
  const cuts = hasWords ? [...heads, ...others].sort(([one], [other]) => one - other) : others;
  const kept: string[] = [];
  let from = 0;
  for (const [start, end] of cuts) {
    kept.push(html.slice(from, start));
    from = end;
  }
  return [...kept, html.slice(from)].join(NOTHING);
}
