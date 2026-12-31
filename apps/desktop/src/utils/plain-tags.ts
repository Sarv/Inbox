import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { canBeCutAsText, stripHtmlTags } from '@sarvinbox/core/html-text';
import { createLogger } from '@sarvinbox/core/logger';

import { serializeDocument } from './email-dark-mode';

const logger = createLogger('plain-tags');

/** What the reader never shows, or cuts out itself. The last two hold tags that are only text to a browser. */
const NEVER_SHOWN: ReadonlySet<string> = new Set(['script', 'link', 'template', 'iframe', 'frame', 'noembed', 'noframes']);
/** Elements with text that a style of their own can show, and nothing else can (`ALWAYS_HIDDEN`). */
const HIDDEN: ReadonlySet<string> = new Set(['head', 'title', 'style']);
/** Elements that show tags as they are written, and would be written out like that again. */
const SHOWS_TAGS: ReadonlySet<string> = new Set(['xmp', 'plaintext']);
/** Elements with nothing in them, and no end tag. */
const EMPTY: ReadonlySet<string> = new Set([
  'area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'hr', 'img', 'input', 'keygen', 'meta', 'param', 'source', 'track', 'wbr',
]);
/** Elements in which a browser leaves out a line break at the start. */
const LEAVES_OUT_BREAK: ReadonlySet<string> = new Set(['pre', 'listing', 'textarea']);
const HTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
/** Not in the name of any attribute that means something: `<a<link>` is one tag to a browser. */
const NO_NAME = /[<"'=]/;
/** Nor these in the name of an element, and none begins like one that the reader cuts out: it would take `<style-x>` for a style sheet. */
const NO_ELEMENT = /[^a-z\d:._-]|^(?:style|script|link|i?frame|html|head|body)[^a-z\d]/i;
/** Nobody writes a tag with so many attributes, and to go through more of them takes a browser long. */
const MAX_ATTRIBUTES = 1_000;
/**
 * How much of a page is written with its attributes, and twice that with its tags: this often its length, and as much
 * again as a small one can need. A browser opens a `<font …>` that nothing ends once more in each paragraph behind it.
 */
const ROOM_PER_SIGN = 4;
const LEAST_ROOM = 1_000_000;
/** What it costs to look at an attribute, in signs. */
const LOOK = 16;

/**
 * `html` with `mark` behind the `<`, and a `/` behind the name, in the start tags of `name` that nothing ends. To a
 * browser all the rest of the message is the text of such an element. The reader has always shown it, for a sender who
 * took `<script src="…"/>` for a whole element. Without the `/`, a `=` behind the name would give it a value, and the tag
 * would end at another `>`.
 */
function withoutOpen(html: string, name: string, mark: string): string {
  let end = 0;
  for (const found of html.matchAll(new RegExp(`</${name}`, 'gi'))) end = found.index;
  return html.slice(0, end) + html.slice(end)
    // In a tag this is an attribute, and has the value that follows.
    .replace(new RegExp(`<${name}(?=[ \\t\\n\\f\\r]+=)`, 'gi'), '<param')
    .replace(new RegExp(`<(${name})(?=[ \\t\\n\\f\\r/>])`, 'gi'), `<${mark}$1/`);
}

/**
 * `html` with the end of a style sheet that has none, in front of the end of the head it stands in: `<style/>`, as
 * programs write it that make XML. The words of the message are its text to a browser.
 */
function withSheetEnded(html: string): string {
  let end = 0;
  for (const found of html.matchAll(/<\/style[ \t\n\f\r/>]/gi)) end = found.index;
  const open = html.slice(end).search(/<style[ \t\n\f\r/>]/i);
  if (open === -1) return html;
  const headEnd = html.slice(end + open).search(/<\/head(?=[ \t\n\f\r/>])(?![ \t\n\f\r]*=)/i);
  if (headEnd === -1) return html;
  const at = end + open + headEnd;
  return `${html.slice(0, at)}</style>${html.slice(at)}`;
}

/**
 * What stands there: `<param/x-…-script/ src="…">` for `<script src="…">`, which is one word in a value, too. No sender can
 * know it, so that where it is found in the page, it was put there here. A `<param>` has nothing in it: 100,000 elements
 * in each other take a browser a minute.
 */
const newMark = (): string => `param/x-${globalThis.crypto.randomUUID()}-`;

/** A comment, a string and an address of a style sheet, each as a whole, a sign written with a `\`, and each `<` between them. */
const CSS_PIECES = /\/\*[^]*?(?:\*\/|$)|"(?:\\[^]|[^"\\\n\r\f])*"?|'(?:\\[^]|[^'\\\n\r\f])*'?|url\((?=[ \t\n\r\f]*[^"' \t\n\r\f])(?:\\[^]|[^)\\])*\)?|\\[^]|<!--|-->|</gi;

/**
 * A style sheet in which no `<` can begin a tag, whatever is cut out behind it, and which means the same. In a string or
 * an address, which can be a whole picture (`url("data:image/svg+xml,<svg …>")`), it is written as CSS writes a sign by its
 * number. Anywhere else a blank follows it: it is one of a condition (`400px<width`), or begins a comment of the page
 * around the sheet, which is a blank to CSS.
 */
function withPlainSigns(css: string): string {
  return css.replace(CSS_PIECES, (piece, at: number) => {
    if (piece === '<!--' || piece === '-->') return ' ';
    if (piece === '<') return css[at + 1] === '=' ? piece : '< ';
    if (piece.startsWith('/*')) return piece.replace(/</g, '< ');
    return piece.replace(/\\[^]|</g, (sign) => (sign === '<' || sign === '\\<' ? '\\3c ' : sign));
  });
}

const NAMES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\u00a0': '&nbsp;' };
const inText = (text: string): string => text.replace(/[&<>\u00a0]/g, (sign) => NAMES[sign]!);
const inValue = (text: string): string => text.replace(/[&<>"\u00a0]/g, (sign) => NAMES[sign]!);

/**
 * Writes out a page as a browser does, but for what {@link withPlainTags} leaves out. It changes nothing in the page
 * itself: to take one element out of it, or to give one another name, a browser goes through all that stand beside it or
 * in it, which takes it minutes where a sender wrote 100,000 of them.
 */
class Writer {
  private readonly markName: string;
  private readonly marks: RegExp;
  private readonly out: string[] = [];
  /** How much more is written with attributes, and with tags. */
  private room: number;
  private roomForTags: number;

  constructor(private readonly mark: string, length: number) {
    this.markName = mark.slice(mark.indexOf('/') + 1);
    this.marks = new RegExp(`${mark}(script|iframe)/`, 'gi');
    this.room = length * ROOM_PER_SIGN + LEAST_ROOM;
    this.roomForTags = this.room * 2;
  }

  /** The element, or only what is in it. Not one call for each level: a page can have 100,000 of them. */
  write(root: Element, isWhole: boolean): string {
    this.out.length = 0;
    const ends: string[] = [];
    let node: Node | null = isWhole ? root : root.firstChild;
    while (node) {
      const end = this.start(node);
      if (end !== undefined && node.firstChild) {
        ends.push(end);
        node = node.firstChild;
        continue;
      }
      if (end) this.out.push(end);
      while (node !== root && !node.nextSibling) {
        node = node.parentNode!;
        if (node !== root || isWhole) this.out.push(ends.pop()!);
      }
      node = node === root ? null : node.nextSibling;
    }
    return this.out.join('');
  }

  /** Writes all that stands in front of what is in the node. Gives back what stands behind it, or nothing if that is left out. */
  private start(node: Node): string | undefined {
    if (node.nodeType === Node.ELEMENT_NODE) return this.element(node as Element);
    if (node.nodeType === Node.TEXT_NODE) this.out.push(inText(this.withoutMark((node as Text).data)));
    // Without it, a paragraph with nothing else in it would be an empty line.
    else if (node.nodeType === Node.COMMENT_NODE) this.out.push('<!---->');
    return undefined;
  }

  private element(element: Element): string | undefined {
    const { localName, namespaceURI } = element;
    const isHtml = namespaceURI === HTML;
    // In a formula it is no style sheet, and the reader hides it like one.
    if (NEVER_SHOWN.has(localName) || (localName === 'style' && !isHtml && namespaceURI !== SVG)) return undefined;
    const isMark = localName === 'param' && element.attributes[0]?.name.startsWith(this.markName);
    if (isMark && isHtml) return undefined;

    const showsTags = isHtml && SHOWS_TAGS.has(localName);
    // In a drawing a mark has the rest of the message in it.
    const isOdd = isMark || NO_ELEMENT.test(localName);
    const name = showsTags ? 'pre' : isOdd ? (isHtml ? 'span' : 'g') : localName;
    this.roomForTags -= name.length * 2;
    if (this.roomForTags < 0) {
      // Only its words, apart from those in front of it.
      this.out.push(' ');
      return name === 'style' ? undefined : '';
    }
    this.out.push(`<${name}`);
    if (this.room >= 0) {
      // All of them, or nothing but how it looks.
      const isPlain = !showsTags && !isOdd && element.attributes.length <= MAX_ATTRIBUTES;
      for (const attribute of isPlain ? element.getAttributeNames() : ['style', 'class']) {
        const value = element.getAttribute(attribute);
        this.room -= LOOK + attribute.length + (value?.length ?? 0);
        if (this.room < 0) break;
        if (value === null || NO_NAME.test(attribute) || attribute.startsWith(this.markName)) continue;
        // No rule is above the element's own style, not even ours that hides it.
        if (attribute === 'style' && isHtml && HIDDEN.has(name)) continue;
        this.out.push(` ${attribute}="${inValue(this.withoutMark(value))}"`);
      }
    }
    this.out.push('>');
    if (isHtml && EMPTY.has(name)) return undefined;

    if (name === 'style') {
      this.sheet(element, isHtml);
      return undefined;
    }
    if (isHtml && LEAVES_OUT_BREAK.has(name) && element.firstChild?.nodeType === Node.TEXT_NODE && (element.firstChild as Text).data.startsWith('\n')) this.out.push('\n');
    return `</${name}>`;
  }

  /** The text of a style sheet is the only one written out as it is. In a drawing there can be tags in it, which are none of its rules. */
  private sheet(sheet: Element, isHtml: boolean): void {
    const css = this.withoutMark(Array.from(sheet.childNodes, (node) => (node.nodeType === Node.TEXT_NODE ? (node as Text).data : '')).join(''));
    const rules = css.includes('<') || sheet.childElementCount > 0 ? withPlainSigns(css) : css;
    this.out.push(isHtml ? `${rules}</style>` : `${inText(rules)}</style>`);
  }

  /** In a value or a text field it was no tag. */
  private withoutMark(text: string): string {
    return text.includes(this.mark) ? text.replace(this.marks, '$1') : text;
  }
}

/**
 * A message in which every `<` begins a tag that a browser takes for one.
 *
 * The reader cuts scripts, links, frames and empty lines out of the text of a
 * message ({@link stripBlockingResources}). In a value, a comment or a style
 * sheet, or where one tag is written into another, such a cut can turn hidden
 * text into words and links that nobody checked. Such a message, which ordinary
 * programs do not write, is taken apart by the browser first and written out
 * again. Any other is given back as it came.
 *
 * `isPart` says that it is shown in a page of ours even if it is a whole page itself.
 * Without a doctype of its own a browser would take its tables for another thing there.
 */
export function withPlainTags(html: string, isPart = false): string {
  if (typeof DOMParser === 'undefined') return html;
  try {
    if (canBeCutAsText(html)) return html;
    const mark = newMark();
    const page = withoutOpen(withoutOpen(withSheetEnded(html), 'script', mark), 'iframe', mark);
    const doc = new DOMParser().parseFromString(isPart || !/<html\b/i.test(html) ? `<!DOCTYPE html>${page}` : page, 'text/html');
    const writer = new Writer(mark, html.length);
    return serializeDocument(doc, html, (element, isWhole) => writer.write(element, isWhole));
  } catch (error) {
    // Its words alone, never the HTML as it came: an error here would take the whole window down.
    logger.error('A message could not be taken apart, only its words are shown', { length: html.length, ...errorDiagnostic(error) });
    return `<div style="white-space:pre-wrap">${inText(stripHtmlTags(html))}</div>`;
  }
}
