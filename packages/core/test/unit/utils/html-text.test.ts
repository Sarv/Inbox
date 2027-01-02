import { convert } from 'html-to-text';
import { describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
import { HTML_MAIL_CORPUS, randomHtmlBodies } from '../../../src/test-support/html-mail-corpus';
import { hasTable, spacedCells, tableTextProblem } from '../../../src/test-support/table-words';
import { htmlForTextConversion, htmlMiningWindow, htmlToPlainText, repairedCleanBody, startsAsHtmlPage, stripHtmlTags, textOfTextPart } from '../../../src/utils/html-text';
import { MAX_HTML_PARSE_BYTES } from '../../../src/utils/mail-parse';


// This helper is what stands between a marketing mail and a blank row in the
// list. `clean_body` feeds the list snippet, the filter engine and every AI
// prompt; an HTML-only mail (no text/plain alternative) has nothing else to
// derive it from. Measured on a production-sized mailbox: 205 of 26,185 rows had HTML
// downloaded and clean_body empty.

// A representative HTML-only marketing mail, reduced: tracking pixel, block structure,
// links whose href is noise, and an unsubscribe footer.
const MARKETING_HTML = [
  '<!doctype html PUBLIC><html><head><meta charset="utf-8"></head><body>',
  '<img height="0px" src="https://logs.example.com/uba?data=%7B%22deviceType%22%3A%22WEB%22%7D">',
  '<div>Naukri Minis</div>',
  '<p>Hey Advik, Emergent just raised $130M.</p>',
  '<a href="https://example.com/really/long/tracked/link?x=1">Read the full story</a>',
  '<p>Regards,<br>Team Naukri</p>',
  '</body></html>',
].join('');

describe('htmlToPlainText', () => {
  // Breaks: a `<` in front of an end tag that ends nothing joins up with the words after it, and they are gone.
  it.each([['<</b>free pills now', '<free pills now'], ['a <</b>b> c', 'a <b> c'], ['<<b>one</b>', '<one']])('keeps the words after a < and a tag: %s', (html, text) => {
    expect(htmlToPlainText(html)).toBe(text);
  });

  // Breaks: a sign in a text field, where it is text, comes out as code.
  it.each([['<textarea>a <<b> c</textarea>', 'a <<b> c'], ['<p title="<<b>">one</p><!-- <<b> --> two', 'one\n\ntwo']])('leaves such a < alone where it begins no tag: %s', (html, text) => {
    expect(htmlToPlainText(html)).toBe(text);
  });

  // Breaks: 1.4 MB of these signs, where nobody sees them, push the words behind them over the limit for one mail, and they are gone.
  it.each([['a comment', '<!--', '-->'], ['a value', '<b title="', '"></b>'], ['the text', '', '']])('keeps the words behind many < in %s', (_what, before, after) => {
    expect(htmlToPlainText(`<p>Hello</p>${before}${'<'.repeat(1_400_000)}${after}<p>The account was changed</p>`)).toContain('The account was changed');
  }, heavyTestTimeout(900)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: a mail that is read in two ways and is too long for both loses the second, which has the words the other lacks.
  it.each([['a long comment', `<!--${'x '.repeat(1_500_000)}-->`], ['a large picture', `<img src="data:image/png;base64,${'A'.repeat(5_242_700)}">`]])('keeps the words of a mail read twice with %s', (_what, filler) => {
    const text = htmlToPlainText(`<p>Hello</p>${filler}<style/><p>The account was changed</p><style></style>`);
    expect(text).toContain('Hello');
    expect(text).toContain('The account was changed');
  }, heavyTestTimeout(900)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: every mail written in Outlook on the web has its text twice, in the list, in search and in what the AI gets.
  it('reads a mail from Outlook on the web once', () => {
    const html = '<html>\r\n<head>\r\n<style type="text/css" style="display:none;"> P {margin-top:0;margin-bottom:0;} </style>\r\n</head>\r\n<body dir="ltr">\r\n<div>Hi Asha,</div>\r\n<div>The invoice is attached.</div>\r\n</body>\r\n</html>';
    expect(htmlToPlainText(html)).toBe('Hi Asha,\nThe invoice is attached.');
  });

  // Regression: if the tracking pixel or the href leaks into the output, the
  // snippet becomes a wall of URL instead of the sentence a human wrote — which
  // is why this is html-to-text and not the Markdown converter (which emits
  // `![](…)` and `[text](href)`).
  it('returns the readable sentences and drops images and hrefs', () => {
    const text = htmlToPlainText(MARKETING_HTML);

    expect(text).toContain('Naukri Minis');
    expect(text).toContain('Emergent just raised $130M');
    expect(text).toContain('Read the full story');
    expect(text).toContain('Team Naukri');
    expect(text).not.toContain('logs.example.com');
    expect(text).not.toContain('really/long/tracked/link');
    expect(text).not.toMatch(/<[a-z]/i);
  });

  // Regression: signature/phone mining reads the href on purpose — a mailto: or
  // tel: link IS the contact detail. Dropping hrefs for that caller would lose
  // the signal it exists to find.
  it('keeps hrefs when the caller asks for them', () => {
    const text = htmlToPlainText('<a href="mailto:advik.d@sarv.com">write to me</a>', { keepLinkHrefs: true });

    expect(text).toContain('advik.d@sarv.com');
  });

  // Regression: the converters are compiled once and cached per option set. A
  // cache keyed wrongly would hand the snippet path the href-keeping converter
  // (URL walls in the list) or the mining path the href-dropping one.
  it('keeps the two option sets apart when calls interleave', () => {
    const link = '<a href="mailto:advik.d@sarv.com">write to me</a>';

    expect(htmlToPlainText(link, { keepLinkHrefs: true })).toContain('advik.d@sarv.com');
    expect(htmlToPlainText(link)).not.toContain('advik.d@sarv.com');
    expect(htmlToPlainText(link, { keepLinkHrefs: true })).toContain('advik.d@sarv.com');
    expect(htmlToPlainText(link, { keepLinkHrefs: false })).not.toContain('advik.d@sarv.com');
  });

  // Regression: every caller is mid-message-ingest. A malformed or absurd body
  // must degrade to an empty snippet, never throw and abort the whole mail.
  it('returns empty for nothing to convert instead of throwing', () => {
    expect(htmlToPlainText('')).toBe('');
    expect(htmlToPlainText('   ')).toBe('');
    expect(htmlToPlainText(undefined as unknown as string)).toBe('');
    expect(htmlToPlainText(null as unknown as string)).toBe('');
    expect(htmlToPlainText('<p>unclosed <b>tags')).toContain('unclosed');
  });

  // Regression: bodies are attacker-controlled and conversion is synchronous
  // main-thread CPU. Without the cap a single huge part pins the UI (the same
  // reason SIMPLE_PARSER_OPTIONS caps mailparser).
  it('caps the HTML it will convert', () => {
    const oversized = `<p>head</p>${'x'.repeat(MAX_HTML_PARSE_BYTES)}<p>tail</p>`;

    const text = htmlToPlainText(oversized);

    expect(text).toContain('head');
    expect(text).not.toContain('tail'); // everything past the cap was cut
  }, heavyTestTimeout(650)); // heavy by design: see heavy-test-timeout.ts

  // Plain text arriving on a path that expects HTML must survive intact —
  // the local repair below feeds it raw_body, which is sometimes not HTML.
  it('passes plain text through', () => {
    expect(htmlToPlainText('just a sentence.')).toBe('just a sentence.');
  });
});

describe('htmlToPlainText — words after a comment that a browser ends earlier', () => {
  // Breaks: the preview and search miss words that the mail shows.
  it('are read (browser-markup.test.ts has every case)', () => {
    expect(htmlToPlainText('<p>Pay today <![CDATA[ x > but only if the goods arrived. ]]> Thanks</p>')).toBe('Pay today but only if the goods arrived. ]]> Thanks');
    expect(htmlToPlainText('<p>Pay today <!-- x --!>but only</p><p><!>if they arrived</p>')).toBe('Pay today but only\n\nif they arrived');
  });

  // Breaks: a mark in front of a quoted page hides the answer above it.
  it('are read when a page is quoted behind the mark', () => {
    expect(htmlToPlainText('<p>my answer</p><![CDATA[ x ><html><body><p>the page</p></body></html>')).toBe('my answer\n\nthe page');
  });

  // Breaks: of a page that is read in every way, because its mark is not certain, only the first one is converted.
  it('are read in every way when it is not certain what the mark is', () => {
    const page = '<!DOCTYPE html><html><head><title>Bill</title></head><body><p>Hi</p><svg><font color="red"/><text><![CDATA[ a > b ]]></text></svg><p>Pay today</p></body></html>';
    expect(htmlToPlainText(page)).toBe('Hi\n\na b ]]>\n\nPay today\n\nHi\n\nPay today\n\nHi\n\na > b\n\nPay today');
  });

  /**
   * Regression: a link with a quoted font name made the mail count as doubtful, and the preview and the text for search were the
   * data that Illustrator leaves in a logo.
   */
  it.each([`style="font-family:'Open Sans',Arial"`, `title="Bob's shop"`, 'title="Home > Sale"'])('are not the data of a logo after a link with %s', (attribute) => {
    const logo = `<svg><switch><foreignObject><i:pgfRef xlink:href="#pgf"></i:pgfRef></foreignObject><g><path d="M0 0"/></g></switch><i:pgf id="pgf"><![CDATA[${'eJzNvWmP'.repeat(500)}]]></i:pgf></svg>`;
    expect(htmlToPlainText(`<p><a href="https://shop.example/" ${attribute}>View online</a> ${logo}</p><p>Autumn sale</p>`)).toBe('View online\n\nAutumn sale');
  });

  // Regression: a big picture took the room of the later readings, and the words that only they have were gone.
  it('are read in a mail with a big picture', () => {
    const mail = `<img src="data:image/png;base64,${'A'.repeat(2_700_000)}"><svg><foreignObject><p></p></foreignObject><text><![CDATA[Acme > <style> ]]></text></svg><p>Pay today</p>`;
    expect(htmlToPlainText(mail)).toContain('Pay today');
  }, heavyTestTimeout(200)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: the text of a drawing grows when it is escaped, and the end of the mail is cut off by as much.
  it('keeps the end of a mail with a CDATA section in a drawing', () => {
    expect(htmlToPlainText(`<svg><text><![CDATA[${'&a'.repeat(500)}]]></text></svg><p>the last words</p>`)).toMatch(/&a\s+the last words$/);
  });

  // Breaks: such a section makes a body larger than the most the converter may be given.
  // Breaks: an answer above a page that it quotes takes the first words of that page along: a line break in its last end tag is enough.
  it.each([
    ['<div>Answer</div\n><html><body>first words<p>last words</p></body></html>', 'Answer'],
    ['<p>Answer</p ><body>first words<p>last words</p></body>', 'Answer'],
    ['<p>Answer</p ><title>x</title><body>first words<p>last words</p></body>', 'Answer'],
    ['<body><p>first words</p ></body><p>last words</p>', ''],
  ])('are read behind an end tag with a blank in it: %s', (html, first) => {
    expect(htmlToPlainText(html).split(/\s*\n\s*/).filter(Boolean)).toEqual([first, 'first words', 'last words'].filter(Boolean));
  });

  it('stays within the cap when that text is all there is', () => {
    const converted = htmlForTextConversion(`<svg><text><![CDATA[${'&a'.repeat(MAX_HTML_PARSE_BYTES / 4)}`);
    expect(converted.length).toBeLessThanOrEqual(MAX_HTML_PARSE_BYTES);
  }, heavyTestTimeout(1600)); // heavy by design: see heavy-test-timeout.ts
});

// Mail is built of tables, and newsletters, receipts and order mails have no space
// between their tags. The converter wrote cells as if they were no elements at all.
describe('htmlToPlainText — tables', () => {
  const EXAMPLE = '<table><tr><th>Item</th><th>Price</th></tr><tr><td>Lamp &amp; shade</td><td>12</td></tr></table>';
  /** The HTML with a line break between its tags, as mail that is not minified has it. */
  const pretty = (html: string): string => html.replace(/></g, '>\n<');

  // Breaks: "ItemPriceLamp & shade12" is the preview, a search for "Lamp" does not find
  // the mail, and the AI and the signature reader get joined words.
  it('writes a row as a line and its cells apart, th and td alike', () => {
    expect(htmlToPlainText(EXAMPLE)).toBe('Item Price\nLamp & shade 12');
    expect(htmlToPlainText(EXAMPLE, { keepLinkHrefs: true })).toBe('Item Price\nLamp & shade 12');
  });

  // Breaks: an amount is glued to the number before it, which is another amount.
  it('keeps an amount apart from the number beside it', () => {
    expect(htmlToPlainText('<table><tr><td>Total</td><td>1</td><td>250.00</td></tr></table>')).toBe('Total 1 250.00');
  });

  // Breaks: an empty cell leaves a gap or a blank column, or joins the cells beside it.
  it.each([
    ['nothing', ''], ['a hard space', '&nbsp;'], ['a line break', '<br>'], ['invisible characters', '&zwnj;&#8203;'],
    ['a paragraph with nothing in it', '<p class="MsoNormal"><o:p>&nbsp;</o:p></p>'], ['a picture', '<img src="https://x.example/dot.gif" alt="">'],
    ['a table of distance', '<table><tr><td height="8">&nbsp;</td></tr></table>'],
  ])('leaves no gap for a cell with %s', (_name, cell) => {
    expect(htmlToPlainText(`<table><tr><td>${cell}</td><td>Lamp</td><td>${cell}</td><td>12</td><td>${cell}</td></tr><tr><td>Chair</td></tr></table>`)).toBe('Lamp 12\nChair');
  });

  // Breaks: the paragraphs of a letter in a layout cell run into one, or into the next cell.
  it('keeps the paragraphs of a cell', () => {
    expect(htmlToPlainText('<table><tr><td>Lamp</td><td><p>Nice</p><p>Bright</p></td><td>12</td></tr></table>')).toBe('Lamp\n\nNice\n\nBright\n\n12');
    // One paragraph in each row of a one-column layout is a paragraph too, not a line of a list.
    expect(htmlToPlainText('<table><tr><td><p>Dear Neha,</p></td></tr><tr><td></td><td><p>it is on its way.</p></td></tr></table>')).toBe('Dear Neha,\n\nit is on its way.');
    expect(htmlToPlainText('<table><tr><td><p>Dear Neha,</p><p>it is on its way.</p></td></tr><tr><td><p>Thank you</p></td></tr></table>')).toBe('Dear Neha,\n\nit is on its way.\n\nThank you');
  });

  // Breaks: a price list from Outlook, Word or our own editor, which put a paragraph into
  // every cell, reads as one long column.
  it.each([
    ['a paragraph', (words: string) => `<p class="MsoNormal">${words}<o:p></o:p></p>`],
    ['a div', (words: string) => `<div>${words}</div>`],
    ['a paragraph in a div, with a comment and a picture', (words: string) => `<!-- x --><div>\n<p><b>${words}</b><img src="x.png"></p></div>`],
  ])('writes a row on one line when every cell is %s', (_name, cell) => {
    const row = (...cells: string[]): string => `<tr>${cells.map((words) => `<td>${cell(words)}</td>`).join('')}</tr>`;
    expect(htmlToPlainText(`<table>${row('Q1', '12,400', '')}${row('Q2', '', '13,000')}</table>`)).toBe('Q1 12,400\nQ2 13,000');
  });

  // Breaks: a cell of several lines loses them, because its one paragraph is taken for a line.
  it.each([
    ['<p>12 High Street<br>Pune</p>', '12 High Street\nPune'],
    ['<div><p>12 High Street</p><p>Pune</p></div>', '12 High Street\n\nPune'],
    ['<div><b>12 High Street<h3>Pune</h3></b></div>', '12 High Street\n\n\nPUNE'],
    ['<p>12 High Street</p>Pune', '12 High Street\n\nPune'],
  ])('keeps the lines of the cell %s', (cell, lines) => {
    expect(htmlToPlainText(`<table><tr><td>Shop</td><td>${cell}</td></tr></table>`)).toMatch(new RegExp(`^Shop\\n+${lines}$`));
  });

  // Breaks: a signature with name and title side by side, a paragraph each, reads as one
  // line, and the contact is called by neither.
  it('keeps such paragraphs on lines of their own in the text signatures are read from', () => {
    const html = '<table><tr><td><p>Arun Kumar</p></td><td><p>Sales Manager</p></td></tr></table>';
    expect(htmlToPlainText(html, { keepLinkHrefs: true })).toBe('Arun Kumar\n\nSales Manager');
    expect(htmlToPlainText(html)).toBe('Arun Kumar Sales Manager');
  });

  // Breaks: a newsletter or receipt, tables in tables with rows of distance, pictures and
  // lines, gets a pile of empty lines or blank columns, and the preview shows less of it.
  it('reads a receipt of nested layout tables without empty lines for its layout', () => {
    const gap = '<tr><td height="20" style="font-size:0">&nbsp;</td></tr>';
    const item = (name: string, price: string): string => `<tr><td>${name}</td><td width="20">&nbsp;</td><td align="right">${price}</td></tr><tr><td colspan="3" height="1" bgcolor="#ccc"></td></tr>`;
    const receipt = `<html><body><table width="100%"><tr><td align="center"><table width="600">${gap}`
      + `<tr><td><a href="https://shop.example/"><img src="https://shop.example/logo.png" alt=""></a></td></tr>${gap}<tr><td>Thank you, Neha</td></tr>${gap}`
      + `<tr><td><table width="100%">${item('Lamp', '12.00')}${item('Chair', '120.00')}${item('<b>Total</b>', '<b>132.00</b>')}</table></td></tr>${gap}`
      + `<tr><td><table><tr><td bgcolor="#000"><a href="https://shop.example/o/7731">View order</a></td></tr></table></td></tr>${gap}<tr><td>Shop Ltd</td></tr><tr><td>1 High Street</td></tr></table></td></tr></table></body></html>`;
    const text = 'Thank you, Neha\n\nLamp 12.00\nChair 120.00\nTotal 132.00\n\nView order\n\nShop Ltd\n1 High Street';
    expect(htmlToPlainText(receipt)).toBe(text);
    expect(htmlToPlainText(pretty(receipt))).toBe(text);
  });

  // Breaks: a cell with only a link or a line loses it, where that text has one: a
  // profile in a signature often shows only through an icon's address.
  it('takes an address or a drawn line for something to read, where they are written', () => {
    const html = '<table><tr><td>Web</td><td><a href="https://acme.example"><img src="i.png"></a></td></tr><tr><td><a name="top"></a></td></tr><tr><td><hr></td></tr><tr><td>end</td></tr></table>';
    expect(htmlToPlainText(html, { keepLinkHrefs: true })).toMatch(/^Web https:\/\/acme\.example\n+-{40}\n+end$/);
    expect(htmlToPlainText(html)).toMatch(/^Web\n+-{40}\n+end$/);
  });

  // Breaks: the empty line above or under a table goes, or one comes between its head and
  // its body, and the text of nearly every mail changes.
  it('keeps the empty lines around a table and none in it', () => {
    const table = '<table><thead><tr><th>Item</th><th>Price</th></tr></thead><tbody><tr><td>Lamp</td><td>12</td></tr></tbody></table>';
    for (const [before, after] of [['<p>Hi</p>', '<p>Asha</p>'], ['<div>Hi</div>', '<div>Asha</div>'], ['Hi', 'Asha']]) {
      expect(htmlToPlainText(`${before}${table}${after}`)).toBe('Hi\n\nItem Price\nLamp 12\n\nAsha');
    }
    expect(htmlToPlainText('Hi<table><tr><td>one cell</td></tr></table>Asha')).toBe('Hi\n\none cell\n\nAsha');
  });

  // Breaks: rows and cells whose end tags the sender left out, or that stand outside a
  // row or a table, are joined again.
  it.each([
    ['<table><tr><td>a<td>b<tr><td>c<td>d</table>', 'a b\nc d'],
    ['<table><td>a<td>b</table>', 'a b'],
    ['<div><tr><td>a</td></tr><tr><td>b</td></tr></div>', 'a\nb'],
    ['<table>a<tr><td></td></tr>b</table>', 'a b'],
    ['<table><tr>a<td>b</td>c</tr></table>', 'a b c'],
  ])('reads %s', (html, text) => {
    expect(htmlToPlainText(html)).toBe(text);
  });

  // Breaks: the same mail reads differently minified and not, or a word is lost, moved or
  // joined in some shape of table nobody thought of.
  it('adds gaps and nothing else, in every body of the corpus', () => {
    const settings = { wordwrap: false as const, selectors: [{ selector: 'img', format: 'skip' }, { selector: 'a', options: { ignoreHref: true } }] };
    // Whole pages with words outside their body, which the converter alone would drop, are not in it.
    const bodies = [...HTML_MAIL_CORPUS, ...randomHtmlBodies(300)].filter(hasTable);
    expect(bodies.length).toBeGreaterThan(200);
    for (const html of bodies) expect(tableTextProblem(htmlToPlainText(html), convert(html, settings), convert(spacedCells(html), settings))).toBeNull();
    for (const html of [EXAMPLE, ...bodies.slice(0, 4)]) expect(htmlToPlainText(spacedCells(html))).toBe(htmlToPlainText(html));
  }, heavyTestTimeout(700));

  // Breaks: one mail stops the app while it is read: a row of endless cells where each looks
  // for its neighbour, or tables in tables whose contents are read again on every level.
  it.each([
    ['one row of cells', (n: number) => `<table><tr>${'<td><p>x</p>'.repeat(n)}`],
    ['cells with nothing between two that say something', (n: number) => `<table><tr><td><p>x</p>${'<td>'.repeat(n)}<td><p>y</p>`],
    ['rows of distance', (n: number) => `<table>${'<tr><td>&nbsp;'.repeat(n)}<tr><td>x`],
    ['a table body for each row', (n: number) => `<table>${'<tbody><tr><td>x</td></tr></tbody>'.repeat(n)}`],
    ['tables a hundred deep, with nothing to read on each level', (n: number) => `${`<table><tr><td>${'<b></b>'.repeat(n / 100)}`.repeat(100)}x`],
  ])('is read in linear work: %s', (_shape, body) => {
    /** How often a node of the mail is looked at to decide what a row or cell says. The converter's own lists do not count. */
    const looks = (html: string): number => {
      let count = 0;
      const look = (node: unknown): void => { if (typeof node === 'object' && node !== null && 'parent' in node) count += 1; };
      const { some, every } = Array.prototype;
      const { get } = WeakMap.prototype;
      const spies = [
        vi.spyOn(Array.prototype, 'some').mockImplementation(function (this: unknown[], test) {
          return some.call(this, (...args) => { look(args[0]); return test(...args); });
        }),
        vi.spyOn(Array.prototype, 'every').mockImplementation(function (this: unknown[], test: (...args: [unknown, number, unknown[]]) => unknown) {
          return every.call(this, (...args) => { look(args[0]); return test(...args); });
        } as typeof every),
        vi.spyOn(WeakMap.prototype, 'get').mockImplementation(function (this: WeakMap<object, unknown>, key) {
          look(key);
          return get.call(this, key);
        }),
      ];
      try {
        htmlToPlainText(html);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      return count;
    };
    const [once, twice] = [looks(body(2000)), looks(body(4000))];
    expect(once).toBeGreaterThan(2000);
    expect(twice).toBeLessThanOrEqual(2.2 * once);
    // A few looks for each node, however deep it stands.
    expect(twice).toBeLessThan(15 * 4000);
  }, heavyTestTimeout(320));
});

/**
 * The tag-stripper for callers that read lines (sender memory) or only ask "is
 * there text?" (draft autosave). It replaced `text.replace(/<[^>]+>/g, '')`, so
 * each case below is either a way that regex was wrong or a property the
 * callers relied on that must survive the swap.
 */
describe('stripHtmlTags', () => {
  // Breaks: a mail of more than 5 MB that is shown as its words loses the end, and nobody is told.
  it('reads the first 5 MB, or all of it where all words are shown', () => {
    const long = `<p>${'word '.repeat(1_050_000)}last`;
    expect(stripHtmlTags(long).endsWith('last')).toBe(false);
    expect(stripHtmlTags(long, { isWhole: true }).endsWith('word last')).toBe(true);
  }, heavyTestTimeout(400));

  // Breaks: sender memory reads the greeting from the first LINE and the
  // closing from the last three; a converter that reflows text fuses them.
  it('keeps the text exactly as written — newlines, indentation and spaces', () => {
    expect(stripHtmlTags('<p>Dear Bob,</p>\n  Could you <b>sign</b>?\n\nSincerely,\nMe'))
      .toBe('Dear Bob,\n  Could you sign?\n\nSincerely,\nMe');
  });

  // Breaks: in a text mail about a feed, the preview and the AI miss the section it quotes, or all that follows on one without an end.
  it('keeps a CDATA section of a text as it is written', () => {
    for (const text of ['Use <![CDATA[ in the feed. Pay today', 'It has <![CDATA[<style>p > b{}]]> in it. Pay today']) expect(stripHtmlTags(text, { isText: true })).toBe(text);
    expect(stripHtmlTags('<![CDATA['.repeat(200_000), { isText: true })).toHaveLength(1_800_000);
  });

  // Breaks: code inside <script>/<style> comes back as words. The regex removed
  // only the tags, leaving the code; a pattern for the element missed end tags
  // spelled `</script >` or `</SCRIPT>`, which browsers accept.
  it('drops script and style content however the end tag is spelled', () => {
    expect(stripHtmlTags('a<script>steal()</script >b<SCRIPT>x()</SCRIPT>c<script>y()</script\n>d')).toBe('abcd');
    expect(stripHtmlTags('<style >p{color:red}</style >Hi<style>.x{}</STYLE>')).toBe('Hi');
  });

  // Breaks: the double-unescape. `&amp;lt;` is the literal text "&lt;" on the
  // reader's screen; decoding twice would turn it into a `<` the sender never
  // wrote. Entities must also be decoded at all (the regex left `&amp;` raw).
  it('decodes entities exactly once', () => {
    expect(stripHtmlTags('<p>&amp;lt;b&amp;gt; &lt;i&gt; Tom &amp; Jerry &quot;q&quot;</p>'))
      .toBe('&lt;b&gt; <i> Tom & Jerry "q"');
  });

  // Breaks: Outlook's conditional blocks leak their hidden content into the
  // text. The regex stripped the `<!--[if mso]>` marker but kept what it hid.
  it('drops comments, Outlook conditionals included, keeping downlevel-revealed content', () => {
    expect(stripHtmlTags(
      '<!--[if mso]><p>outlook only</p><![endif]--><p>shown</p>' +
      '<!--[if !mso]><!--><p> and revealed</p><!--<![endif]--><!-- note -->',
    )).toBe('shown and revealed');
  });

  // Breaks: prose with a bare `<` loses words — the regex deleted everything
  // from the `<` to the next `>`.
  it('keeps a "<" that opens no tag', () => {
    expect(stripHtmlTags('budget < 5k and timeline > 2 weeks')).toBe('budget < 5k and timeline > 2 weeks');
  });

  // Breaks: removing a filtered substring can assemble a new one from the
  // leftovers (`<scr<script>ipt>`). A tokenizer has no leftovers to assemble.
  it('does not assemble markup out of nested fragments', () => {
    expect(stripHtmlTags('<scr<script>ipt>alert(1)</scr</script>ipt>')).not.toMatch(/<script/i);
  });

  // Breaks: a body that is a long run of `<` stalls the main thread. The regex
  // backtracked quadratically: about 4 s for 100,000 characters.
  it('is linear on a run of "<"', () => {
    const started = performance.now();
    stripHtmlTags('<'.repeat(100_000));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  // Breaks: a header-only row or a missing body throws in the middle of a
  // sender-memory rebuild.
  it('returns empty for nothing to strip', () => {
    expect(stripHtmlTags('')).toBe('');
    expect(stripHtmlTags(undefined as unknown as string)).toBe('');
    expect(stripHtmlTags(null as unknown as string)).toBe('');
    expect(stripHtmlTags('<div><br></div>')).toBe('');
  });

  // Breaks: an attacker-sized body pins the main thread; the cap is the same
  // one htmlToPlainText and mailparser use.
  it('caps the HTML it will read', () => {
    const text = stripHtmlTags(`<p>head</p>${'x'.repeat(MAX_HTML_PARSE_BYTES)}<p>tail</p>`);
    expect(text.startsWith('head')).toBe(true);
    expect(text).not.toContain('tail');
  }, heavyTestTimeout(320)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: words a browser shows after such a mark are missing from the preview, search and prompts
  // (browser-markup.test.ts has every case).
  it('reads on where a browser ends a comment', () => {
    expect(stripHtmlTags('<!-- note --!><p>after</p>')).toBe('after');
    expect(stripHtmlTags('a <![CDATA[ x > b ]]>', { lines: true })).toBe('a  b ]]>');
  });
});

describe('stripHtmlTags — lines', () => {
  // Breaks: a prompt transcript loses its paragraphs (blocks fuse into one line)
  // or its words (an inline tag between two words joins them).
  it('turns <br> and block edges into newlines and other tags into a space', () => {
    expect(stripHtmlTags('<p>Hi <b>Ann</b>,</p><p>See<br>you</p>', { lines: true })).toBe('\nHi  Ann ,\n\nSee\nyou\n');
    expect(stripHtmlTags('<ul><li>a</li><li>b</li></ul>', { lines: true })).toBe(' \na\n\nb\n\n');
  });

  // Breaks: the page title, head or style of a mail is read to the model as
  // part of the message.
  it('drops head, title, script and style, leaving a space where they stood', () => {
    const out = stripHtmlTags('<head><title>Invoice</title><style>p{}</style></head>a<script>x()</script>b', { lines: true });
    expect(out).toBe(' a b');
  });

  // Breaks: a comment between two words joins them.
  it('reads a comment as a space', () => {
    expect(stripHtmlTags('a<!-- note -->b', { lines: true })).toBe('a b');
  });

  // Breaks: a block the author never closed, or a void element, adds blank lines
  // the source never had.
  it('breaks only at closing tags written in the source', () => {
    expect(stripHtmlTags('<p>a<p>b', { lines: true })).toBe('\na\nb');
    expect(stripHtmlTags('a<img src="x">b<br/>c', { lines: true })).toBe('a b\nc');
  });

  // Breaks: plain text with no tags changes shape.
  it('leaves text with no tags as it is', () => {
    expect(stripHtmlTags('line one\n\nline two', { lines: true })).toBe('line one\n\nline two');
  });
});

describe('repairedCleanBody', () => {
  // Regression: the repair must be a no-op for healthy rows. Returning a string
  // here would rewrite a ~250 KB inline-body record for every email in the
  // mailbox — the exact write amplification the perf work removed.
  it('returns null when clean_body already has text', () => {
    expect(repairedCleanBody('Hello there', MARKETING_HTML)).toBeNull();
  });

  // The bug being repaired: HTML present, clean_body empty.
  it('rebuilds clean_body from the raw HTML when it was stored empty', () => {
    for (const empty of ['', '   ', null, undefined]) {
      const repaired = repairedCleanBody(empty, MARKETING_HTML);
      expect(repaired).toContain('Emergent just raised $130M');
    }
  });

  // Regression: an image-only mail has HTML but no readable text. Writing '' back
  // gains nothing and re-queues the row every session; the caller must be able to
  // tell "nothing to do" from "here is the text".
  it('returns null when there is nothing to repair from', () => {
    expect(repairedCleanBody('', null)).toBeNull();
    expect(repairedCleanBody('', undefined)).toBeNull();
    expect(repairedCleanBody('', '')).toBeNull();
    expect(repairedCleanBody('', '   ')).toBeNull();
    expect(repairedCleanBody('', '<img src="https://x.test/a.png">')).toBeNull();
  });

  // Idempotent re-run: feeding the repaired value back in must be a no-op, so a
  // second pass over the same rows writes nothing.
  it('is idempotent — a repaired row is not repaired again', () => {
    const first = repairedCleanBody('', MARKETING_HTML);
    expect(first).not.toBeNull();
    expect(repairedCleanBody(first, MARKETING_HTML)).toBeNull();
  });
});

/**
 * The window signature mining converts. The bug it exists to prevent is silent
 * and permanent: a tail-only slice of a long reply thread throws away the
 * sender's OWN signature (top-posted, above the quote) and keeps whoever's
 * signature happened to end the chain, so a contact who writes their mobile in
 * every mail they send shows no number at all.
 */
describe('htmlMiningWindow', () => {
  const HEAD_SIG = '<p>Thanks,</p><p>Amit Shukla<br>M: +91 98765 43210</p>';
  const QUOTE = `<blockquote>${'<p>Older thread text that pads this out.</p>'.repeat(400)}<p>Ravi Menon<br>M: +91 90000 11111</p></blockquote>`;

  // Regression: the whole point. A top-posted reply longer than the budget must
  // still carry the sender's own signature into the converted text.
  it('keeps a top-posted signature that a tail-only slice would have dropped', () => {
    const reply = HEAD_SIG + QUOTE;
    expect(reply.length).toBeGreaterThan(4096);
    const windowed = htmlMiningWindow(reply, 4096);
    expect(windowed).toContain('+91 98765 43210');
    expect(reply.slice(-4096)).not.toContain('+91 98765 43210');
  });

  // Regression: a bottom-posted signature (a first message, not a reply) is the
  // case the old tail-only slice got right — it must not become the casualty of
  // fixing the other one.
  it('keeps a bottom-posted signature too', () => {
    const long = `<div>${'<p>Body paragraph.</p>'.repeat(400)}</div><p>Amit Shukla<br>M: +91 98765 43210</p>`;
    expect(htmlMiningWindow(long, 4096)).toContain('+91 98765 43210');
  });

  // Regression: a body that already fits must be handed on untouched — no
  // separator spliced into it, nothing trimmed.
  it('returns a body that already fits unchanged', () => {
    const small = '<p>Hi<br>+91 98765 43210</p>';
    expect(htmlMiningWindow(small, 4096)).toBe(small);
    expect(htmlMiningWindow(small, small.length)).toBe(small);
  });

  // Regression: butting the two halves together would let the last digits of the
  // head and the first digits of the tail read as one number nobody ever wrote.
  it('separates the two halves so they cannot fuse into a phantom number', () => {
    const fused = htmlMiningWindow(`${'x'.repeat(80)}98765${'y'.repeat(80)}43210${'z'.repeat(80)}`, 100);
    expect(htmlToPlainText(fused)).not.toContain('9876543210');
  });

  // Regression: cutting mid-tag leaves attribute text behind, and html-to-text
  // renders that leftover as visible words — the numeric junk that converting
  // before mining exists to keep out.
  it('cuts on tag boundaries so no attribute text leaks into the conversion', () => {
    const html = `<p>start</p><img src="tracking-9988776655.png" width="600" height="400">${'<p>pad</p>'.repeat(60)}<a href="https://x.test/9911223344">end</a>`;
    const text = htmlToPlainText(htmlMiningWindow(html, 200));
    expect(text).not.toContain('tracking-9988776655');
    expect(text).not.toContain('9911223344');
  });

  // Regression: raw_body is not always HTML (a text/plain mail is stored as-is),
  // and a `<br>` spliced into plain text is a word, not a line break.
  it('separates plain text with a blank line rather than a tag', () => {
    const plain = `${'a'.repeat(120)}\n${'b'.repeat(120)}`;
    const windowed = htmlMiningWindow(plain, 100);
    expect(windowed).not.toContain('<br>');
    expect(windowed).toContain('\n\n');
  });

  // Regression: mining calls this on every body of every contact. A non-string
  // or an absent budget must not throw in the middle of a scan.
  it('never throws on degenerate input', () => {
    expect(htmlMiningWindow('', 100)).toBe('');
    expect(htmlMiningWindow(undefined as unknown as string, 100)).toBe('');
    expect(htmlMiningWindow('<p>abc</p>', 0)).toBe('<p>abc</p>');
    expect(htmlMiningWindow('<p>abc</p>', -5)).toBe('<p>abc</p>');
  });
});

// Breaks: a plain email that quotes "<html>" loses its lines, or a page sent as text is read as words with tags in them,
// and the signature under it (name, title, phone) is lost.
describe('a text part that is a whole page', () => {
  it('is one only when it starts as a page', () => {
    for (const page of ['<!DOCTYPE html><p>Hi</p>', '\n  <!doctype  HTML>', '<html>', ' <HTML lang="en">']) expect(startsAsHtmlPage(page)).toBe(true);
    for (const words of ['', 'Hi <html>', '<htmlx>', '<p>Hi</p>', '<!DOCTYPE htmlish>']) expect(startsAsHtmlPage(words)).toBe(false);
  });

  it('is read as its words, and other text as it was written', () => {
    expect(textOfTextPart('<html><body><p>Regards,</p><p>Asha</p></body></html>')).toMatch(/Regards,\s+Asha/);
    expect(textOfTextPart('Use the <html> tag.\nAsha')).toBe('Use the <html> tag.\nAsha');
    expect(textOfTextPart(null)).toBe('');
  });
});
