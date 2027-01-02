/**
 * Mail HTML that a browser can take apart and draw in a time that grows with its length.
 *
 * It cannot do that with every page. 100 KB of `<span>x` that nothing ends hold the window for seconds, 400 KB for
 * minutes, and 300 tables in each other end the page: the browser goes through all open elements again for each tag, and
 * through all elements around a word to draw it. Nobody has to mean it. A mailing list that never closes its `<font>`
 * is enough, and the mail is stored, so it freezes the window each time it is opened, answered or printed.
 *
 * So every mail is read here first, with a parser that needs no more time for such a page than for any other. If it
 * stays within the limits below, it comes back as it is, byte for byte: so did 47,400 ordinary pages, and answers to
 * answers of all mail programs, 20 of them in each other and with most programs 60 or more. If not, it is written out again with fewer elements in
 * each other. What stands too deep is put beside the elements around it instead of into them, as a browser does itself
 * beyond 512: each word keeps the elements nearest to it, so a link, a quote or a struck-out price stays one.
 */
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { stripHtmlTags } from '@sarvinbox/core/html-text';
import { createLogger } from '@sarvinbox/core/logger';
import { plainTextToHtml } from '@sarvinbox/core/plain-text-html';
import { defaultTreeAdapter as tree, html as standard, InsertionMode, Parser, serialize, type DefaultTreeAdapterTypes, type Token } from 'parse5';

const logger = createLogger('bounded-html');

type Node = DefaultTreeAdapterTypes.ChildNode;
type Parent = DefaultTreeAdapterTypes.ParentNode;
type Element = DefaultTreeAdapterTypes.Element;
type Page = DefaultTreeAdapterTypes.Document;

const { NS } = standard;

/** Elements in each other. A browser puts anything beyond 512 next to each other, and ends the page at 270 to 900 of some kinds. */
const MAX_OPEN = 200;
/** In a page with more than that: how deep a block can stand, one that says something of the words in it, and how deep one is put instead. */
const BLOCKS_OPEN = { most: 160, held: 184, again: 150 };
/** A table takes three more elements to its first cell. */
const TO_A_CELL = 3;
/** Inline elements in each other within one paragraph, each line of which is drawn once for each of them; the same three numbers. */
const INLINE_OPEN = { most: 32, held: 40, again: 24 };
/** In a formula: a browser puts all of it into one line, whatever is in it, and draws that once for each of them. */
const LESS_IN_FORMULA = 10;
/** Of these in each other, one costs what a whole page costs: see {@link COSTLY}. */
const COSTLY_OPEN = { most: 16, again: 8 };
/** Elements that draw a line under or through all words in them, or turn all of them around. */
const LINES_OPEN = { most: 16, again: 12 };
/** What a level costs is paid for each element in it, so a page with more elements than this has fewer levels. */
const LONG_PAGE = 50_000;
const INLINE_OPEN_IN_LONG = { most: 16, held: 24, again: 12 };
const LINES_OPEN_IN_LONG = { most: 4, again: 2 };
/** Elements that are opened once more, since something in them was put beside them. */
const MAX_COPIES = 20_000;
/**
 * How many of a kind a page can have, each of which a browser compares with all others. `checked` is of radio buttons,
 * `ruby` of those in another one, and `style` of sheets that are empty.
 */
const MAX_IN_PAGE = { base: 200, checked: 200, details: 500, form: 1_000, marquee: 300, q: 2_000, ruby: 200, style: 200 };
/** Items of all lists in a page, if one of them says its number itself. */
const MAX_NUMBERED = 3_000;
/** Steps of an SVG filter, each of which can use the one before twice. */
const MAX_IN_FILTER = 16;
/** A `<use>` of what holds a `<use>` doubles the drawing each time. */
const MAX_USES_OF_USES = 8;
/** Elements that all `<use>` together may add to a drawing. */
const MAX_DRAWN = 100_000;
/**
 * For each child of a `<fieldset>`, an `<option>` or a `<picture>`, and for each element anywhere in a `<bdi>` or in
 * `dir="auto"`, a browser goes through all in front of it.
 */
const MAX_CHILDREN = 2_000;
/** Places in a table that no cell of its own fills, but one with a `colspan` or `rowspan`, or none: each has borders. */
const MAX_SPANNED = 200_000;
/** Links, or places to break a word, one after another in one paragraph. */
const MAX_LINKS = 5_000;
/** Blocks that stand in inline elements, in one paragraph, each times the number of these elements around it. */
const MAX_BROKEN = 20_000;
/** Changes between text that runs to the left and to the right in one paragraph, which is put in order at once. */
const MAX_TURNS = 5_000;
/** Letters without a blank between them, all of which a browser goes through again for each line. */
const MAX_WORD = 5_000;
/** Brackets in each other in a style sheet. At some thousand a browser ends the page. */
const MAX_BRACKETS = 50;
const MAX_ATTRIBUTES = 1_000;
/** Comments in front of the page or behind it. */
const MAX_COMMENTS_OUTSIDE = 100;
/** `<body>` and `<html>` tags whose attributes go to the one there is. */
const MAX_SECOND_BODIES = 50;
const MAX_TAGS_IN_SELECT = 100;
/** Characters of text that were copied to add to them behind a tag that means nothing (`x</b>x</b>…`). */
const MAX_COPIED = 100_000_000;
/** Elements that are opened once more in each paragraph since nothing ends them: some for each tag, and some more. */
const REOPENED_PER_TAG = 2;
const MAX_REOPENED = 10_000;
/** To take apart a page of more tags would need more memory than the window has. */
const MAX_TAGS = 2_000_000;
/** How often a page is read again after it was written, as a browser can take it apart in another way than it was meant. */
const MAX_ROUNDS = 4;

const names = (list: string): ReadonlySet<string> => new Set(list.split(' '));

/** Elements that begin and end a line. */
const BLOCKS = names(
  'address article aside blockquote body caption center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html legend li listing main ' +
    'marquee menu nav ol optgroup option p pre search section summary table td th tr ul xmp',
);
const CELLS = names('td th');
const TABLE_PARTS = names('caption col colgroup tbody td tfoot th thead tr');
/** What is part of the element around it, and of not more than one such part, stays in it. */
const PARTS = names('dd dt figcaption legend li optgroup option rp rt summary');
/** What was in these is not put into them again, but into something around them: it would end them, or stand in the wrong place. */
const NOT_FOR_BLOCKS = names('caption colgroup dir dl h1 h2 h3 h4 h5 h6 html menu ol optgroup option p select table tbody tfoot thead tr ul');
/** These say something of the words in them, so more elements can stand in each other in one of them before a word gets out of it. */
const SAYING = names('del ins s strike sub sup u');
const LINED = names('bdo del ins s strike u');
/** Words in these never get out of them. */
const HOLDING = names('a applet audio button canvas datalist iframe marquee noembed noframes object script select style template textarea title video');
/** Each of them costs a browser many times what another element does, and 270 in each other end the page. */
const COSTLY = names('details marquee ruby summary');
const EMPTY = names('area base basefont bgsound br embed hr img input keygen link meta param source track wbr');
/** What is in them is never shown, or not as words: without their tags it would be. */
const NO_WORDS = names('audio datalist iframe noembed noframes script style template title video');
/** Text in them is not made of words with something between them. */
const NO_ELEMENTS_IN: ReadonlySet<string> = new Set([...NO_WORDS, 'object', 'optgroup', 'option', 'plaintext', 'select', 'textarea', 'xmp']);
/** Tags in a `<select>` that a browser reads as this parser does. */
const TAGS_OF_SELECT = names('option optgroup hr select input');

const TO_THE_LEFT = '\\u0590-\\u065f\\u066a-\\u06ef\\u06fa-\\u08ff\\u200f\\u202b\\u202e\\u2067\\ufb1d-\\ufdff\\ufe70-\\ufeff\\u{10800}-\\u{10fff}\\u{1e800}-\\u{1efff}';
/** Words that run to the left, with the blanks and signs between them. */
const RUNS_TO_THE_LEFT = new RegExp(`[${TO_THE_LEFT}]+(?:[\\s\\p{P}]+[${TO_THE_LEFT}]+)*`, 'gu');
/** What can make a paragraph run to the left. */
const CAN_RUN_TO_THE_LEFT = new RegExp(`rtl|[${TO_THE_LEFT}]`, 'iu');
/** In such a paragraph each number turns the other way too. */
const RUNS_AND_NUMBERS = new RegExp(`${RUNS_TO_THE_LEFT.source}|\\d+`, 'gu');
const LETTER_TO_THE_LEFT = new RegExp(`[${TO_THE_LEFT}]`, 'u');
/** In Chinese, Japanese and Korean a browser knows of itself where a line can end. */
const LONG_WORD = new RegExp(`[^\\s\\u3000-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff\\uff00-\\uffef]{${MAX_WORD + 1},}`, 'g');
/** Text that runs to the right only. */
const LATIN_ONLY = /^[\0-\u024f]*$/;

/** Reads a page as a browser does, and notes when that would cost a browser more than its length. */
class Reading extends Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> {
  isTooMuch = false;
  /** Whether a browser may read it in another way: this parser knows other rules for a `<select>`, and for a part of a table in a `<template>`. */
  isInDoubt = false;
  /** Whether it says itself where its head and its body are. */
  isWhole = false;
  /** Whether something in it can run to the left. */
  isToTheLeft = false;
  elements = 0;
  /** Elements of drawings. */
  drawn = 0;
  /** Items of lists. */
  items = 0;
  /** The names of those that hold a `<use>`. */
  readonly namesOfUsing = new Set<string>();
  private readonly using = new Set<Parent>();
  /** Elements that were opened once more. */
  readonly again = new Set<Element>();
  private tags = 0;
  private isReopening = false;
  private commentsOutside = 0;
  private copied = 0;
  private secondBodies = 0;
  private tagsInSelect = 0;
  /** Whether there was a tag since the last piece of text. */
  private isBehindTag = false;

  static of(html: string): Reading {
    const reading = new Reading({ scriptingEnabled: false });
    reading.tokenizer.write(html, true);
    return reading;
  }

  override onItemPush(node: Parent, id: number, isTop: boolean): void {
    super.onItemPush(node, id, isTop);
    if (this.openElements.depth > MAX_OPEN) this.isTooMuch = true;
  }

  /** A browser opens a `<b …>` that nothing ends once more in each paragraph behind it. From some number on, this does not. */
  override _reconstructActiveFormattingElements(): void {
    if (this.again.size > this.tags * REOPENED_PER_TAG + MAX_REOPENED) {
      this.isTooMuch = true;
      return;
    }
    this.isReopening = true;
    super._reconstructActiveFormattingElements();
    this.isReopening = false;
  }

  override _createElement(name: string, ns: standard.NS, attrs: Token.Attribute[], parent: Parent): Element {
    const element = super._createElement(name, ns, attrs, parent);
    this.elements += 1;
    if (this.isReopening) this.again.add(element);
    if (ns === NS.SVG) this.drawn += 1;
    if (name === 'li') this.items += 1;
    if (name === 'use') this.noteUse(parent);
    if (!this.isToTheLeft) this.isToTheLeft = attrs.some((one) => (one.name === 'dir' || one.name === 'style') && CAN_RUN_TO_THE_LEFT.test(one.value));
    return element;
  }

  private noteUse(parent: Parent | null): void {
    for (let around = parent; around && isElement(around) && !isHtml(around) && !this.using.has(around); around = around.parentNode) {
      this.using.add(around);
      this.namesOfUsing.add(attributeOf(around, 'id'));
    }
  }

  override onStartTag(token: Token.TagToken): void {
    this.tags += 1;
    this.isBehindTag = true;
    const { tagName, attrs } = token;
    if (tagName === 'html' || tagName === 'head' || tagName === 'body' || tagName === 'frameset') this.isWhole = true;
    if ((tagName === 'body' || tagName === 'html') && attrs.length > 0 && (this.secondBodies += 1) > MAX_SECOND_BODIES) this.isTooMuch = true;
    this.noteTemplate(tagName);
    if (this.isInSelect() && !TAGS_OF_SELECT.has(tagName)) {
      this.isInDoubt = true;
      if ((this.tagsInSelect += 1) > MAX_TAGS_IN_SELECT) this.isTooMuch = true;
    }
    super.onStartTag(token);
  }

  override onEndTag(token: Token.TagToken): void {
    this.tags += 1;
    this.isBehindTag = true;
    this.noteTemplate(token.tagName);
    super.onEndTag(token);
  }

  private noteTemplate(tagName: string): void {
    if (this.openElements.tmplCount > 0 && (TABLE_PARTS.has(tagName) || tagName === 'table')) this.isInDoubt = true;
  }

  override onComment(token: Token.CommentToken): void {
    // In the head and in the body one of them is as cheap as any tag.
    const isOutside = this.openElements.depth < 2 || this.insertionMode === InsertionMode.AFTER_AFTER_BODY;
    if (isOutside && (this.commentsOutside += 1) > MAX_COMMENTS_OUTSIDE) this.isTooMuch = true;
    super.onComment(token);
  }

  override _insertCharacters(token: Token.CharacterToken): void {
    if (!this.isToTheLeft) this.isToTheLeft = CAN_RUN_TO_THE_LEFT.test(token.chars);
    if (this.isBehindTag) {
      this.isBehindTag = false;
      const last = (this.openElements.currentTmplContentOrNode as Parent | undefined)?.childNodes.at(-1);
      if (last && tree.isTextNode(last) && (this.copied += last.value.length) > MAX_COPIED) this.isTooMuch = true;
    }
    super._insertCharacters(token);
  }

  private isInSelect(): boolean {
    return this.insertionMode === InsertionMode.IN_SELECT || this.insertionMode === InsertionMode.IN_SELECT_IN_TABLE;
  }
}

/** An element of the page that is written, for as long as something can still go into it. */
interface Open {
  /** The element, or its last copy: see {@link Limits.reach}. */
  element: Parent;
  /** Where the next node goes: into the element, or into the last piece of its text. */
  into: Parent;
  /** Something was put beside it. What comes next in it needs a copy. */
  isClosed: boolean;
  readonly around?: Open;
  readonly isBlock: boolean;
  /** No word gets out of it. */
  readonly isHolding: boolean;
  /** It, or one around it, is holding or says something of its words. */
  readonly isHeld: boolean;
  readonly depth: number;
  /** The inline elements up to the next block around it, with itself. */
  readonly inline: number;
  /** What its blocks add up to: see {@link MAX_BROKEN}. */
  broken: number;
  readonly lines: number;
  readonly costly: number;
  /** The nearest element around it, or itself, whose direction hangs on the text in it. */
  undirected?: Open;
  /** There are too many children somewhere in it for a browser to look for that text. */
  isCrowded: boolean;
  /** Nothing in it is to be seen. */
  readonly isHidden: boolean;
}

/** An element that is gone through. */
interface Step {
  readonly children: readonly Node[];
  at: number;
  /** The element, or if its tags are left out the next one around it that has them. */
  readonly open: Open;
  readonly isKept: boolean;
  /** Whether the tags of the table around it are left out. */
  readonly isWithoutTable: boolean;
  /** The same of the `<ruby>` around it. */
  readonly isWithoutRuby?: boolean;
  /** What ends it if its tags are left out. */
  readonly end?: '\n' | ' ' | '”';
}

const attributeOf = (element: Element, wanted: string): string => element.attrs.find(({ name }) => name === wanted)?.value ?? '';
const hasAttribute = (element: Element, wanted: string): boolean => element.attrs.some(({ name }) => name === wanted);
const newElement = (name: string, attrs: Token.Attribute[] = []): Element => tree.createElement(name, NS.HTML, attrs);
const blockOf = (open: Open): Open => (open.isBlock || !open.around ? open : blockOf(open.around));
const isElement = (node: Parent): node is Element => 'tagName' in node;
const isInRuby = ({ element, isBlock, around }: Open): boolean => nameOf(element) === 'ruby' || (!isBlock && !!around && isInRuby(around));
const nameOf = (node: Parent): string => (isElement(node) ? node.tagName : '');
const isHtml = (element: Element): boolean => element.namespaceURI === NS.HTML;

/** The last `display` of a style counts, or the last one that is `!important`. */
function isHidden(element: Element): boolean {
  if (hasAttribute(element, 'hidden')) return true;
  const all = [...attributeOf(element, 'style').matchAll(/(?:^|;)\s*display\s*:\s*([^;!]*)(!?)/gi)];
  return (all.filter((one) => one[2]).at(-1) ?? all.at(-1))?.[1]?.trim().toLowerCase() === 'none';
}

const drawsLine = (style: string): boolean => /text-decoration/i.test(style) && /underline|overline|line-through|blink|inherit|var\(|\\|\/\*/i.test(style);

/** What begins, ends and hides a bracket in a style sheet. */
const BRACKETS = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|url\((?!\s*["'])(?:\\[\s\S]|[^)\\])*\)?|\\[\s\S]|[{}()[\]]/gi;
const CLOSING: Readonly<Record<string, string>> = { '{': '}', '(': ')', '[': ']' };

function hasTooManyBrackets(css: string): boolean {
  const open: string[] = [];
  for (const [sign] of css.matchAll(BRACKETS)) {
    const closing = CLOSING[sign];
    if (closing) open.push(closing);
    else if (sign === open.at(-1)) open.pop();
    if (open.length > MAX_BRACKETS) return true;
  }
  return false;
}

/** CSS as it is meant: `\63olumns` is written that way to be found by nobody. */
const readCss = (css: string): string =>
  css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').replace(/\\(?:([\da-f]{1,6})\s?|([^\da-f]))/gi, (_, code: string | undefined, sign: string) => (code ? signOf(parseInt(code, 16)) : sign));
const signOf = (code: number): string => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '');

/** A function of its own can call the one before twice, and so on. No mail program knows them. */
const isCostlySheet = (css: string): boolean => hasTooManyBrackets(css) || (/@|\\/.test(css) && /@function/i.test(readCss(css)));

const COLUMNS = /(^|;)\s*(?:-webkit-)?column(?:s|-count|-width)\s*:[^;]*/gi;

/** A `style` without text in columns, which can hold the window with 90 characters. */
function withoutColumns(style: string): string {
  const plain = style.replace(COLUMNS, '$1');
  const read = readCss(plain);
  return read !== plain && read.search(COLUMNS) !== -1 ? '' : plain;
}

const OWN_BOX = 'display:inline-block';
const OWN_BORDERS = 'border-collapse:separate!important';
const WITHOUT_PAIRS = 'font-kerning:none!important';

function isUndirected(element: Element): boolean {
  const direction = element.attrs.find(({ name }) => name === 'dir')?.value.trim().toLowerCase();
  return isHtml(element) && (direction === undefined ? element.tagName === 'bdi' : direction === 'auto');
}

/** The direction of the first letter in an element that has one, as `dir="auto"` finds it, and what is passed on the way to it. */
function directionOf(element: Element): { direction: 'ltr' | 'rtl'; passed: number } {
  const left: Node[] = [element];
  let passed = 0;
  for (let node = left.pop(); node; node = left.pop()) {
    if (tree.isTextNode(node)) {
      const letter = /\p{L}/u.exec(node.value)?.[0];
      if (letter) return { direction: LETTER_TO_THE_LEFT.test(letter) ? 'rtl' : 'ltr', passed };
    } else if (tree.isElementNode(node) && (node === element || !(NO_ELEMENTS_IN.has(node.tagName) || node.tagName === 'bdi' || hasAttribute(node, 'dir')))) {
      passed += 1;
      for (let at = node.childNodes.length - 1; at >= 0; at -= 1) left.push(node.childNodes[at]!);
    }
  }
  return { direction: 'ltr', passed };
}

/** Goes through a page once, without a call in a call, and writes down a page that costs less. */
class Limits {
  hasChanged = false;
  private readonly seen = new Map<keyof typeof MAX_IN_PAGE, number>();
  private uses = 0;
  private usesOfUses = 0;
  private links = 0;
  private turns = 0;
  /** Whether a line ended and no word came since. */
  private isAtLine = false;
  private copies = 0;
  /** How many characters the attributes of elements that are opened once more can take. */
  private room: number;
  private readonly inlineOpen: typeof INLINE_OPEN;
  private readonly linesOpen: typeof LINES_OPEN;

  constructor(private readonly reading: Reading, length: number) {
    this.room = length * REOPENED_PER_TAG + 1_000_000;
    const isLong = reading.elements > LONG_PAGE;
    this.inlineOpen = isLong ? INLINE_OPEN_IN_LONG : INLINE_OPEN;
    this.linesOpen = isLong ? LINES_OPEN_IN_LONG : LINES_OPEN;
  }

  apply(page: Page): void {
    const children = page.childNodes;
    page.childNodes = [];
    const open: Open = {
      element: page, into: page, isClosed: false, isBlock: true, isHolding: true, isHeld: false, depth: 0, inline: 0, broken: 0, lines: 0, costly: 0, isCrowded: false, isHidden: false,
    };
    const steps: Step[] = [{ children, at: 0, open, isKept: true, isWithoutTable: false }];
    for (let step = steps.at(-1); step; step = steps.at(-1)) {
      const node = step.children[step.at];
      if (node === undefined) {
        if (step.isKept) this.finish(step.open);
        else if (step.end) this.separate(step.open, step.end);
        steps.pop();
        continue;
      }
      step.at += 1;
      if (tree.isTextNode(node)) this.text(node, step.open);
      else if (tree.isElementNode(node)) {
        const next = this.element(node, step);
        if (next) steps.push(next);
      } else if (!tree.isCommentNode(node) || !this.reading.isTooMuch) this.put(node, step.open);
    }
  }

  private isOneTooMany(what: keyof typeof MAX_IN_PAGE): boolean {
    const count = (this.seen.get(what) ?? 0) + 1;
    this.seen.set(what, count);
    return count > MAX_IN_PAGE[what];
  }

  /**
   * Where something that stands in `open` goes. If something else was put beside it meanwhile, that is into a copy of it
   * behind that.
   */
  private reach(open: Open): Open {
    if (!open.isClosed || !open.around) return open;
    const around = this.reach(open.around);
    if ((this.copies += 1) > MAX_COPIES || !isElement(open.element)) return around;
    const { tagName, namespaceURI, attrs } = open.element;
    const copy = tree.createElement(tagName, namespaceURI, attrs.filter(({ name }) => name !== 'id'));
    if (!this.hasRoomFor(copy)) return around;
    this.finish(open);
    append(copy, around);
    open.element = copy;
    open.into = copy;
    open.isClosed = false;
    return open;
  }

  private put(node: Node, open: Open): void {
    append(node, this.reach(open));
  }

  /** Nothing goes into this element any more. */
  private finish(open: Open): void {
    const { element } = open;
    if (!isElement(element)) return;
    const { tagName: name } = element;
    if (element.childNodes.length > MAX_CHILDREN) {
      if (name === 'fieldset' || name === 'option') this.rename(element, 'div');
      if (name === 'picture') this.rename(element, 'span');
      for (let other = open.undirected; other; other = other.around?.undirected) other.isCrowded = true;
    }
    if (name === 'table') this.spans(element);
    if (open.undirected === open) this.direct(open, element);
  }

  private direct({ isCrowded }: Open, element: Element): void {
    const { direction, passed } = directionOf(element);
    if (!isCrowded && passed <= MAX_CHILDREN) return;
    this.changed();
    element.attrs = [...element.attrs.filter(({ name }) => name !== 'dir'), { name: 'dir', value: direction }];
  }

  /** Borders that two cells share are drawn for each place in a table, a thousand times as many as there are cells if each spans a thousand. */
  private spans(table: Element): void {
    const rows = table.childNodes.flatMap((part) => (tree.isElementNode(part) && part.tagName !== 'tr' ? part.childNodes : [part])).filter((node) => nameOf(node as Parent) === 'tr');
    const ends = new Map<number, number>();
    let [cells, columns, held] = [0, 0, 0];
    for (const [at, row] of rows.entries()) {
      held -= ends.get(at) ?? 0;
      let width = held;
      for (const cell of (row as Element).childNodes) {
        if (!tree.isElementNode(cell)) continue;
        const [across, down] = ['colspan', 'rowspan'].map((name) => Math.min(Math.max(Number.parseInt(attributeOf(cell, name), 10) || 1, 1), 65_534));
        cells += 1;
        width += across!;
        if (down === 1) continue;
        held += across!;
        ends.set(at + down!, (ends.get(at + down!) ?? 0) + across!);
      }
      columns = Math.max(columns, width);
    }
    const style = attributeOf(table, 'style');
    if (columns * rows.length <= MAX_SPANNED + 4 * cells || style.endsWith(OWN_BORDERS)) return;
    this.changed();
    table.attrs = [...table.attrs.filter(({ name }) => name !== 'style'), { name: 'style', value: `${style};${OWN_BORDERS}` }];
  }

  private without(attribute: string | undefined, element: Element): void {
    if (!attribute || !hasAttribute(element, attribute)) return;
    this.changed();
    element.attrs = element.attrs.filter(({ name }) => name !== attribute);
  }

  private rename(element: Element, name: string): void {
    this.hasChanged = true;
    element.tagName = name;
    element.nodeName = name;
  }

  private separate(open: Open, sign: '\n' | ' ' | '“' | '”'): void {
    if (sign === '“' || sign === '”') {
      this.put(tree.createTextNode(sign), open);
      return;
    }
    const { into } = this.reach(open);
    const last = into.childNodes.at(-1);
    if (last === undefined || last.nodeName === 'br' || (sign === ' ' && tree.isTextNode(last) && /\s$/.test(last.value))) return;
    append(sign === '\n' ? newElement('br') : tree.createTextNode(' '), { into });
  }

  private text(node: DefaultTreeAdapterTypes.TextNode, open: Open): void {
    const { value } = node;
    if (open.isClosed && !/\S/.test(value)) {
      let outside = open;
      while (outside.isClosed && outside.around) outside = outside.around;
      append(node, outside);
      return;
    }
    const isPlain = isElement(open.element) && (!isHtml(open.element) || NO_ELEMENTS_IN.has(open.element.tagName));
    if (isPlain) {
      this.put(node, open);
      return;
    }
    if (this.isAtLine && /\S/.test(value)) {
      this.isAtLine = false;
      if (this.turns > MAX_TURNS) this.newPiece(open);
    }
    if (!this.reading.isToTheLeft && LATIN_ONLY.test(value)) {
      this.words(value, open);
      return;
    }
    let from = 0;
    for (const { index } of value.matchAll(this.reading.isToTheLeft ? RUNS_AND_NUMBERS : RUNS_TO_THE_LEFT)) {
      this.turns += 1;
      // At the beginning of a line nobody sees it, so it waits for the next one for a while.
      if (this.turns <= 2 * MAX_TURNS) continue;
      if (index > from) this.words(value.slice(from, index), open);
      this.newPiece(open);
      from = index;
    }
    this.words(value.slice(from), open);
  }

  /** A line break is not enough: a browser puts the text of a whole paragraph in order at once, but not that of a box in it. */
  private newPiece(open: Open, piece = newElement('span', [{ name: 'style', value: OWN_BOX }])): void {
    this.changed();
    this.turns = 0;
    const block = blockOf(open);
    for (let inline = open; inline !== block && inline.around; inline = inline.around) inline.isClosed = true;
    const reached = this.reach(block);
    append(piece, { into: reached.element });
    reached.into = piece;
  }

  /** A block is about to end the line it stands in. */
  private breaks(open: Open): void {
    const block = blockOf(open);
    block.broken += open.inline;
    if (block.broken <= MAX_BROKEN) return;
    block.broken = 0;
    this.newPiece(open, newElement('div'));
  }

  /** To put some pairs of letters closer together, a browser goes through all of a word for each line. A `<wbr>` is seen by nobody, and is not in what is copied. */
  private words(text: string, open: Open): void {
    let from = 0;
    if (text.length > MAX_WORD) {
      for (const { 0: word, index } of text.matchAll(LONG_WORD)) {
        this.changed();
        if (index > from) this.put(tree.createTextNode(text.slice(from, index)), open);
        const whole = newElement('span', [{ name: 'style', value: WITHOUT_PAIRS }]);
        this.put(whole, open);
        for (let at = 0; at < word.length;) {
          let end = at + MAX_WORD;
          // Not between the two halves of one sign.
          if (/[\udc00-\udfff]/.test(word.charAt(end))) end -= 1;
          if (at > 0) append(newElement('wbr'), { into: whole });
          append(tree.createTextNode(word.slice(at, end)), { into: whole });
          at = end;
        }
        from = index + word.length;
      }
    }
    if (from < text.length) this.put(tree.createTextNode(text.slice(from)), open);
  }

  private element(element: Element, step: Step): Step | undefined {
    const { tagName: name } = element;
    const { open } = step;
    if (this.isLeftOut(element)) return this.changed();
    const isBlock = isHtml(element) && BLOCKS.has(name);
    if (isBlock || name === 'br') this.links = 0;
    if (isBlock || attributeOf(element, 'style') === OWN_BOX) this.turns = 0;
    if ((name === 'a' || name === 'wbr') && (this.links += 1) > MAX_LINKS) {
      this.links = 1;
      this.changed();
      this.put(newElement('br'), open);
    }
    if (isHtml(element) && (EMPTY.has(name) || (name === 'col' && !step.isWithoutTable))) {
      this.attributes(element);
      this.put(element, open);
      if (name === 'br') this.isAtLine = true;
      return undefined;
    }
    const place = this.placeOf(element, isBlock, step);
    if (!place) return this.withoutTags(element, step);
    if (isBlock && !place.isBlock) this.breaks(place);
    return this.kept(element, isBlock, place);
  }

  private changed(): undefined {
    this.hasChanged = true;
  }

  /** The element of the new page that `element` goes into, or undefined if it goes without its tags. */
  private placeOf(element: Element, isBlock: boolean, { open, isWithoutTable, isWithoutRuby }: Step): Open | undefined {
    const { tagName: name } = element;
    if (!isHtml(element) && !(isElement(open.element) && isHtml(open.element))) return open.depth < MAX_OPEN ? open : undefined;
    // In a formula these two would be something else.
    if (name === 'mglyph' || name === 'malignmark') return isHtml(element) ? undefined : open;
    if (TABLE_PARTS.has(name)) return isWithoutTable ? undefined : open;
    if ((name === 'form' || name === 'details' || name === 'marquee' || name === 'q') && this.isOneTooMany(name)) return undefined;
    if (name === 'ruby' && isInRuby(open) && this.isOneTooMany(name)) return undefined;
    // Without its `<ruby>` it would be one of the next around it.
    if ((name === 'rt' || name === 'rp') && isWithoutRuby) return undefined;
    if (this.fits(element, isBlock, open)) return open;
    let place: Open | undefined = open;
    do {
      const isLinkInLink: boolean = name === 'a' && nameOf(place.element) === 'a';
      if ((place.isHolding && !isLinkInLink) || (!isBlock && place.isBlock)) return undefined;
      place = place.around;
    } while (place && !this.hasRoomIn(element, isBlock, place));
    for (let beside: Open | undefined = open; beside && beside !== place; beside = beside.around) beside.isClosed = true;
    this.changed();
    return place;
  }

  private fits(element: Element, isBlock: boolean, { depth, inline, lines, costly, isHeld }: Open): boolean {
    const { tagName: name } = element;
    if (COSTLY.has(name) && costly >= COSTLY_OPEN.most + (PARTS.has(name) ? 1 : 0)) return false;
    if (lines >= this.linesOpen.most && linesOf(element) > 0) return false;
    // A page whose elements are not too deep stays as it is.
    const most = this.reading.isTooMuch ? (isHeld ? BLOCKS_OPEN.held : BLOCKS_OPEN.most) + (PARTS.has(name) ? TO_A_CELL : 0) - (name === 'table' ? TO_A_CELL : 0) : Infinity;
    if (isBlock) return depth < most;
    const { most: mostInline, held } = this.inlineOpen;
    const spare = holds(element) ? (held - mostInline) / 2 : 0;
    return inline < (isHeld ? held : mostInline + spare) && (!this.reading.isTooMuch || depth < MAX_OPEN - (isHeld ? 0 : spare));
  }

  private hasRoomIn(element: Element, isBlock: boolean, { element: around, depth, inline, lines, costly }: Open): boolean {
    if (isElement(around) && !isHtml(around)) return false;
    if (COSTLY.has(element.tagName) && costly > COSTLY_OPEN.again) return false;
    if (linesOf(element) > 0 && lines > this.linesOpen.again) return false;
    return isBlock ? !NOT_FOR_BLOCKS.has(nameOf(around)) && (!this.reading.isTooMuch || depth <= BLOCKS_OPEN.again) : inline <= this.inlineOpen.again;
  }

  private kept(element: Element, isBlock: boolean, place: Open): Step | undefined {
    const { tagName: name } = element;
    const around = this.reach(place);
    this.attributes(element);
    const isAgain = this.reading.again.has(element);
    if (isAgain && !this.hasRoomFor(element)) return this.changed();
    append(element, around);
    let children = element.childNodes;
    if (name === 'filter') {
      const steps = children.filter((node) => tree.isElementNode(node));
      if (steps.length > MAX_IN_FILTER) this.changed();
      children = steps.slice(0, MAX_IN_FILTER);
    }
    // What is in a <template> is drawn nowhere.
    if (children.length === 0 || name === 'template') return undefined;
    element.childNodes = [];
    const isHolding = holds(element);
    const open: Open = {
      element, into: element, isClosed: false, around, isBlock, isHolding,
      isHeld: around.isHeld || isHolding || SAYING.has(name),
      depth: around.depth + 1,
      inline: isBlock || TABLE_PARTS.has(name) ? 0 : (isHtml(element) ? around.inline : Math.max(around.inline, this.inlineOpen.held - LESS_IN_FORMULA)) + 1,
      broken: 0,
      lines: around.lines + linesOf(element),
      costly: around.costly + (COSTLY.has(name) ? 1 : 0),
      undirected: around.undirected,
      isCrowded: false,
      isHidden: around.isHidden || isHidden(element),
    };
    if (isUndirected(element)) open.undirected = open;
    return { children, at: 0, open, isKept: true, isWithoutTable: false };
  }

  private withoutTags(element: Element, step: Step): Step | undefined {
    this.changed();
    const { tagName: name } = element;
    // Nothing of it was to be seen. Without this tag, one in it could end what hides it.
    if (step.open.isHidden || isHidden(element) || !isHtml(element) || NO_WORDS.has(name)) return undefined;
    const end = name === 'q' ? '”' : CELLS.has(name) ? ' ' : BLOCKS.has(name) ? '\n' : undefined;
    if (end) this.separate(step.open, end === '”' ? '“' : end);
    return { children: element.childNodes, at: 0, open: step.open, isKept: false, end, isWithoutTable: name === 'table' || step.isWithoutTable, isWithoutRuby: name === 'ruby' || step.isWithoutRuby };
  }

  private isLeftOut(element: Element): boolean {
    const { tagName: name, childNodes } = element;
    if (name === 'use') {
      const used = attributeOf(element, 'href').replace(/^[^#]*#/, '');
      // `%61` is another way to write a letter of a name.
      if ((used.includes('%') || this.reading.namesOfUsing.has(used)) && (this.usesOfUses += 1) > MAX_USES_OF_USES) return true;
      return (this.uses += 1) * this.reading.drawn > MAX_DRAWN;
    }
    if (name === 'base') return this.isOneTooMany(name);
    if (name !== 'style') return false;
    const css = childNodes.map((node) => (tree.isTextNode(node) ? node.value : '')).join('');
    // An empty one says nothing.
    return css.includes('{') ? isCostlySheet(css) : this.isOneTooMany(name);
  }

  private attributes(element: Element): void {
    const { tagName: name } = element;
    if (element.attrs.length > MAX_ATTRIBUTES) {
      this.changed();
      element.attrs = element.attrs.filter((one, at) => at < MAX_ATTRIBUTES || one.name === 'style' || one.name === 'hidden' || one.name === 'href' || one.name === 'encoding');
    }
    for (const attribute of ['media', 'sizes', 'style']) if (hasTooManyBrackets(attributeOf(element, attribute))) this.without(attribute, element);
    const style = attributeOf(element, 'style');
    const plain = /column|\\/i.test(style) ? withoutColumns(style) : style;
    if (plain !== style) {
      this.changed();
      element.attrs = element.attrs.map((one) => (one.name === 'style' ? { name: 'style', value: plain } : one));
    }
    if (this.reading.items > MAX_NUMBERED) this.without(name === 'li' ? 'value' : name === 'ol' ? 'reversed' : undefined, element);
    if (name === 'input' && attributeOf(element, 'type').trim().toLowerCase() === 'radio' && hasAttribute(element, 'checked') && this.isOneTooMany('checked')) this.without('checked', element);
  }

  /** Whether an element that is opened once more can be: it brings its attributes each time. Without them it does only if they hide nothing. */
  private hasRoomFor(element: Element): boolean {
    for (const { name, value } of element.attrs) this.room -= name.length + value.length;
    if (this.room >= 0) return true;
    this.changed();
    if (isHidden(element)) return false;
    element.attrs = [];
    return true;
  }
}

function append(node: Node, { into }: Pick<Open, 'into'>): void {
  into.childNodes.push(node);
  // How a text is written hangs on the element it is in.
  node.parentNode = into;
}

const holds = (element: Element): boolean => HOLDING.has(element.tagName) || !isHtml(element) || isHidden(element);
const linesOf = (element: Element): number => (LINED.has(element.tagName) || drawsLine(attributeOf(element, 'style')) ? 1 : 0);

function written({ document: page, isWhole }: Reading): string {
  const isQuirky = tree.getDocumentMode(page) === standard.DOCUMENT_MODE.QUIRKS;
  const doctype = isQuirky ? '' : '<!DOCTYPE html>';
  page.childNodes = page.childNodes.filter((node) => !tree.isDocumentTypeNode(node));
  if (isWhole) return `${doctype}${serialize(page, { scriptingEnabled: false })}`;
  // A part of a page stays one: the reader puts its own rules in front of the sender's there, and in a whole page as well.
  const parts = page.childNodes.flatMap((node) => (tree.isElementNode(node) ? node.childNodes : [])).filter((node) => tree.isElementNode(node));
  return doctype + parts.map((part) => serialize(part, { scriptingEnabled: false })).join('');
}

const BASE64 = ';base64,';

/**
 * `html` within the limits, or null if it is.
 *
 * The reader puts a page into a `<body>` of its own. There a `<noscript>` holds others like it, and a `<frameset>` is passed
 * over, behind which a browser would pass over anything else. So a page with one of them is read in both ways.
 */
function withinLimits(html: string, isWithoutData = false): string | null {
  return (/<(?:frameset|noscript)/i.test(html) ? limitedAs(`<body>${html}`, isWithoutData) : null) ?? limitedAs(html, isWithoutData);
}

function limitedAs(html: string, isWithoutData: boolean): string | null {
  const reading = Reading.of(html);
  // An element that is opened once more brings its data each time, so its length counts.
  if (isWithoutData && [...reading.again].some(({ attrs }) => attrs.some(({ value }) => value.includes(BASE64)))) return html;
  const limits = new Limits(reading, html.length);
  limits.apply(reading.document);
  if (!reading.isTooMuch && !limits.hasChanged) return null;
  return reading.isInDoubt ? wordsOf(html) : written(reading);
}

const PICTURE_BEGINS = /(["'])data:[\w.+-]+\/[\w.+-]+$/;
const LONG_PICTURE = 1_000;

/**
 * `html` without the data of the pictures written into it, which is most of a mail with photos. What is left has the
 * same tags: only what stands between two quotes goes, and from between them only letters that end nothing. A number
 * stands for it, so that two tags with different pictures are still not the same.
 */
function withoutPictures(html: string): string {
  const kept: string[] = [];
  let from = 0;
  for (let at = html.indexOf(BASE64); at !== -1; at = html.indexOf(BASE64, at + 1)) {
    const start = at + BASE64.length;
    let end = start;
    while (isBase64(html.charCodeAt(end))) end += 1;
    if (end - start < LONG_PICTURE || html[end - 1] === '/') continue;
    let behind = end;
    while (html[behind] === '=') behind += 1;
    if (PICTURE_BEGINS.exec(html.slice(Math.max(from, at - 100), at))?.[1] !== html[behind]) continue;
    kept.push(html.slice(from, start), String(kept.length));
    from = end;
  }
  return kept.length === 0 ? html : kept.join('') + html.slice(from);
}

const isBase64 = (code: number): boolean =>
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 47 && code <= 57) || code === 43 || code === 95;

/** The number of tags in a page, or `most` if it has more. */
function tagsIn(html: string, most: number): number {
  let count = 0;
  for (let at = html.indexOf('<'); at !== -1 && count < most; at = html.indexOf('<', at + 1)) count += 1;
  return count;
}

/** Each tag left a blank or a new line. */
const wordsOf = (html: string): string =>
  plainTextToHtml(stripHtmlTags(withoutPictures(html), { lines: true, isWhole: true }).replace(/[ \t\r\f]+/g, ' ').replace(/(?: ?\n){3,}/g, '\n\n').trim());

function limited(html: string): string {
  // Any of the limits takes some tags, a style, a long word or text in another script.
  if (html.length <= MAX_WORD && tagsIn(html, 10) < 10 && LATIN_ONLY.test(html) && !/style/i.test(html)) return html;
  if (tagsIn(html, MAX_TAGS) === MAX_TAGS) return wordsOf(html);
  const read = withoutPictures(html);
  let page = withinLimits(read, read !== html);
  if (page !== null && read !== html) page = withinLimits(html);
  if (page === null) return html;
  // A browser can take apart what was written in another way than it was meant, so it is read again.
  for (let round = 1; round < MAX_ROUNDS; round += 1) {
    const next = withinLimits(page);
    if (next === null) return page;
    page = next;
  }
  return withinLimits(page) === null ? page : wordsOf(html);
}

/** The pages read last. One mail is taken apart many times on its way to the screen. */
const known = new Map<string, string>();
const MAX_KNOWN = 50;
const MAX_KNOWN_LENGTH = 10_000_000;

function remember(html: string, bounded: string): void {
  known.set(html, bounded);
  let length = 0;
  for (const page of known.keys()) length += page.length;
  for (const page of known.keys()) {
    if (known.size === 1 || (known.size <= MAX_KNOWN && length <= MAX_KNOWN_LENGTH)) break;
    known.delete(page);
    length -= page.length;
  }
}

/**
 * `html` as a browser can show it without holding the window: as it is, or without the tags that cost too much.
 *
 * For showing only. A check for false links or hidden words, a hash and a search read the mail itself.
 */
export function boundedHtml(html: string): string {
  const before = known.get(html);
  if (before !== undefined) return before;
  let bounded: string;
  try {
    bounded = limited(html);
  } catch (error) {
    logger.error('A page could not be taken apart, only its words are shown', { length: html.length, ...errorDiagnostic(error) });
    bounded = wordsOf(html);
  }
  remember(html, bounded);
  if (bounded !== html) {
    logger.info('A page with too many tags in each other is shown without some of them', { length: html.length, shown: bounded.length });
    remember(bounded, bounded);
  }
  return bounded;
}

/** A page this app shows went through here, whoever has it taken apart: the reader, the chat view, the editor. */
export function installBoundedParser(parser: DOMParser = DOMParser.prototype): () => void {
  const { parseFromString } = parser;
  parser.parseFromString = function parse(this: DOMParser, page, type) {
    return parseFromString.call(this, type === 'text/html' ? boundedHtml(String(page)) : page, type);
  };
  return () => {
    parser.parseFromString = parseFromString;
  };
}
