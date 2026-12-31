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

/** The end of a reading (`endOf`) in what is read a second time, which is no words. */
const END_OF_READING = '<!--"\'--><!--]]>-->';
/** That, the start of a comment or of a section, a tag up to the first `>`, and what is between them. */
const PIECES = new RegExp(`${END_OF_READING.replace(/]/g, '\\]')}|<!--|<!\\[CDATA\\[|<[a-z/!?][^>]*>?|<|[^<]+`, 'gi');

const NAME = /^<(\/?)([^ \t\n\f\r/>]*)/;

/** An attribute (https://html.spec.whatwg.org/#before-attribute-name-state), and the blanks behind it. */
const ATTRIBUTE = /([^ \t\n\f\r/>][^ \t\n\f\r/>=]*)(?:[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"]*)"?|'([^']*)'?|([^ \t\n\f\r>]*)))?[ \t\n\f\r/]*/y;
const BLANKS = /[ \t\n\f\r/]*/y;

const asWords = (text: string): string => text.replace(/</g, '&lt;');

/**
 * The address of the link whose tag name ends at `from`. `known` keeps what was found from each attribute on: a tag
 * without an end has all the others after it in it, and would be read again from each of them.
 */
function addressOf(html: string, from: number, known: Map<number, string | undefined>): string | undefined {
  BLANKS.lastIndex = from;
  BLANKS.test(html);
  let at = BLANKS.lastIndex;
  const passed: number[] = [];
  let address: string | undefined;
  while (address === undefined && at < html.length && html[at] !== '>') {
    if (known.has(at)) {
      address = known.get(at);
      break;
    }
    passed.push(at);
    ATTRIBUTE.lastIndex = at;
    const [, name, inDouble, inSingle, plain] = ATTRIBUTE.exec(html)!;
    if (/^(?:xlink:)?href$/i.test(name!)) address = inDouble ?? inSingle ?? plain ?? '';
    at = ATTRIBUTE.lastIndex;
  }
  for (const start of passed) known.set(start, address);
  return address;
}

export function flatReading(html: string): string {
  const read: string[] = [];
  const known = new Map<number, string | undefined>();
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

  for (const found of html.matchAll(PIECES)) {
    const [piece] = found;
    const at = found.index;
    const tag = /^<[a-z/!?]/i.test(piece) ? NAME.exec(piece)! : null;
    if (piece === END_OF_READING) continue;
    if (!tag) read.push(asWords(piece));
    else if (piece.startsWith('<!--') || /^<!\[CDATA\[$/i.test(piece)) read.push(' ');
    else {
      const name = tag[2]!.toLowerCase();
      const isEnd = tag[1] === '/';
      const words = at < isShownUntil ? asWords(piece) : '';
      // Not in the text of the link it ends.
      if (!isEnd) read.push(words);
      if (name === 'a' || name === 'area') {
        const address = isEnd ? undefined : addressOf(html, at + 1 + name.length, known);
        if (address !== undefined) read.push(`<a href="${address.replace(/"/g, '&quot;')}">`);
        if (isEnd || name === 'area') read.push('</a>');
      } else if (BLOCKS.has(name)) read.push('<br>');
      if (isEnd) read.push(words);
      if (!isEnd && SHOWS_TAGS.has(name)) isShownUntil = Math.max(isShownUntil, endAfter(name, at));
    }
  }
  return read.join('');
}
