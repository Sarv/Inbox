/**
 * The words and links of a page that nobody can be sure how to read.
 *
 * A browser shows a word only after the `>` of something, and nothing here takes words
 * for anything else: no comment, style sheet, value or title hides what follows it. So
 * whatever a browser makes of the page, the words it shows are among these. Every
 * `<a …>` is read where it stands, as a browser reads it if it takes it for a tag at
 * all, so its links are among these too.
 *
 * It reads far more than is shown (style sheets, comments, pieces of values), so it is
 * for mail that ordinary programs do not write, and only beside the usual reading: see
 * `browserReadings`.
 */

/** Where a line of text ends for a browser. Every other tag leaves the words around it in one. */
const BLOCKS: ReadonlySet<string> = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'br', 'center', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'option', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul',
]);

/** Elements that show the tags in them as they are written, the last two up to the end of the page: a style sheet in an option, which shows it, can end anywhere. */
const SHOWS_TAGS: ReadonlySet<string> = new Set(['textarea', 'xmp', 'plaintext', 'option']);
/** These too, but only where a `style` of their own shows them. */
const CAN_SHOW_TAGS: ReadonlySet<string> = new Set(['noframes', 'style', 'title']);
const HAS_STYLE = /[\s"'/]style\s*=/i;

/** The end of a reading (`endOf`) in what is read a second time, which is no words. */
const END_OF_READING = '<!--"\'--><!--]]>-->';
/** That, the start of a comment or of a section, a tag up to the first `>`, and what is between them. */
const PIECES = new RegExp(`${END_OF_READING.replace(/]/g, '\\]')}|<!--|<!\\[CDATA\\[|<[a-z/!?][^>]*>?|<|[^<]+`, 'gi');

const NAME = /^<(\/?)([^ \t\n\f\r/>]*)/;

/** An attribute (https://html.spec.whatwg.org/#before-attribute-name-state), and the blanks behind it. */
const ATTRIBUTE = /([^ \t\n\f\r/>][^ \t\n\f\r/>=]*)(?:[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"]*)"?|'([^']*)'?|([^ \t\n\f\r>]*)))?[ \t\n\f\r/]*/y;
const BLANKS = /[ \t\n\f\r/]*/y;

/** The address of a link, and where it was written last. */
interface Link {
  readonly address?: string;
  at?: number;
}

const asWords = (text: string): string => text.replace(/</g, '&lt;');

/**
 * What `find` makes of an attribute of the tag whose name ends at `from`, or of its end. `known` keeps what was found from
 * each attribute on: a tag without an end has all the others after it in it, and would be read again from each of them.
 */
function inTag<Found>(html: string, from: number, known: Map<number, Found>, find: (name: string, value: string) => Found | undefined, atEnd: (at: number) => Found): Found {
  BLANKS.lastIndex = from;
  BLANKS.test(html);
  let at = BLANKS.lastIndex;
  const passed: number[] = [];
  let found: Found | undefined;
  while (found === undefined && at < html.length && html[at] !== '>') {
    if (known.has(at)) {
      found = known.get(at)!;
      break;
    }
    passed.push(at);
    ATTRIBUTE.lastIndex = at;
    const [, name, inDouble, inSingle, plain] = ATTRIBUTE.exec(html)!;
    found = find(name!, inDouble ?? inSingle ?? plain ?? '');
    at = ATTRIBUTE.lastIndex;
  }
  found ??= atEnd(at);
  for (const start of passed) known.set(start, found);
  return found;
}

export function flatReading(html: string): string {
  const read: string[] = [];
  const linkBy = (attribute: string, known: Map<number, Link>) => (from: number): Link =>
    inTag(html, from, known, (name, address) => (name.toLowerCase() === attribute ? { address } : undefined), () => ({}));
  const linkOf = linkBy('href', new Map());
  /** In a drawing, and only if it has no other: a browser opens the first. */
  const drawnLinkOf = linkBy('xlink:href', new Map());
  const tagEnds = new Map<number, number>();
  /** Not always at the first `>`: that one, and what is behind it, can stand in a value. */
  const endOfTag = (from: number): number => inTag(html, from, tagEnds, () => undefined, (at) => at);
  /** Up to where tags may be words, and by element, where the next of its end tags is. */
  let isShownUntil = 0;
  const ends = new Map<string, number>();
  const endAfter = (name: string, from: number): number => {
    let at = ends.get(name) ?? -1;
    if (at < from) {
      const end = new RegExp(`</${name}(?=[ \\t\\n\\f\\r/>])`, 'gi');
      end.lastIndex = from;
      at = name === 'plaintext' || name === 'option' ? html.length : end.exec(html)?.index ?? html.length;
      ends.set(name, at);
    }
    return at;
  };

  let sectionEnd = -1;
  const sectionEndAfter = (from: number): number => {
    if (sectionEnd < from) sectionEnd = html.indexOf(']]>', from);
    if (sectionEnd === -1) sectionEnd = html.length;
    return sectionEnd;
  };

  for (const found of html.matchAll(PIECES)) {
    const [piece] = found;
    const at = found.index;
    const tag = /^<[a-z/!?]/i.test(piece) ? NAME.exec(piece)! : null;
    if (piece === END_OF_READING) continue;
    if (!tag) read.push(asWords(piece));
    else if (piece.startsWith('<!--')) read.push(' ');
    else if (/^<!\[CDATA\[$/i.test(piece)) {
      read.push(' ');
      // Tags are words in it.
      isShownUntil = Math.max(isShownUntil, sectionEndAfter(at));
    } else {
      const name = tag[2]!.toLowerCase();
      const isEnd = tag[1] === '/';
      const words = at < isShownUntil ? asWords(piece) : '';
      // Not in the text of the link it ends.
      if (!isEnd) read.push(words);
      if (name === 'a' || name === 'area') {
        const from = at + 1 + name.length;
        const link: Link = isEnd ? {} : [linkOf(from), drawnLinkOf(from)].find(({ address }) => address !== undefined) ?? {};
        if (link.address !== undefined) {
          // Tags without an end have the same address behind them. The text of the link is behind the last of them, and
          // to write it for each would make 100 MB of 60 KB.
          if (link.at !== undefined) read[link.at] = '';
          link.at = read.length;
          read.push(`<a href="${link.address.replace(/"/g, '&quot;')}">`);
        }
        if (isEnd || name === 'area') read.push('</a>');
      } else if (BLOCKS.has(name)) read.push('<br>');
      if (isEnd) read.push(words);
      if (!isEnd && (SHOWS_TAGS.has(name) || (CAN_SHOW_TAGS.has(name) && HAS_STYLE.test(piece)))) isShownUntil = Math.max(isShownUntil, endAfter(name, endOfTag(at + 1 + name.length)));
    }
  }
  return read.join('');
}
