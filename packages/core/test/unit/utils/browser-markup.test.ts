import { extractHtml } from '@sarv-in/mailguard/content';
import { describe, expect, it } from 'vitest';

import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
import { HTML_MAIL_CORPUS, randomHtmlBodies } from '../../../src/test-support/html-mail-corpus';
import { asBrowserReads, browserReadings, canBeCutAsText } from '../../../src/utils/browser-markup';
import { htmlToPlainText, stripHtmlTags } from '../../../src/utils/html-text';

/**
 * Words a browser shows that the app's own parser took for a comment: a sender could
 * show one thing to the user and another to the preview, the search, the AI and the
 * spam filter.
 *
 * The expected words were compared with what Chromium 152 draws on 31 December 2026. Where
 * the app reads more than is drawn, the test says so. Random pages, against a parser that
 * builds the page as a browser does, are in the desktop app's core-browser-markup.test.ts.
 */
const words = (html: string): string => stripHtmlTags(html).replace(/\s+/g, ' ').trim();

/** What the app reads of a mail in which a mark is not certain: with the marks as comments, as data, and as words if they can be that. */
const readings = (html: string): string[] =>
  browserReadings(html).map((reading) => reading.replace(/^<x-reading>|<!--"'--><!--]]>-->(?:<\/[^<>]*>)*$/g, ''));

describe('asBrowserReads — the words after a mark', () => {
  // Breaks: words, or a link, behind one of these marks are on the screen and nowhere else.
  it.each([
    ['a CDATA mark', '<p>Pay today <![CDATA[ x > but only if the goods arrived. ]]> Thanks</p>', 'Pay today but only if the goods arrived. ]]> Thanks'],
    ['several marks', 'one <![CDATA[ a > two <![CDATA[ b > three ]]> four', 'one two three ]]> four'],
    ['a mark right after a mark', 'one <![CDATA[<![CDATA[>two', 'one two'],
    ['a mail that is one section', '<![CDATA[<p>Hello <b>Asha</b></p>]]>', 'Hello Asha]]>'],
    ['a section never closed', 'one <![CDATA[ x > two <b>three</b>', 'one two three'],
    ['a mark never closed', 'one <![CDATA[ two three', 'one'],
    ['a comment ended by --!>', '<!-- note --!><p>after</p>', 'after'],
    ['a mark in such a comment', '<!-- <![CDATA[ x --!>after', 'after'],
    ['a comment opened by <!--!>', 'one <!--!> two --> three', 'one three'],
    ['such a comment ended by --!>', 'one <!--!> two --!> three', 'one three'],
    ['a comment ended by <!--!>', 'one <!-- two <!--!> three', 'one three'],
    ['<!---!> with a > after it', 'one <!---!>> two --> three', 'one three'],
    ['an empty declaration', 'Pay today <!> but only if <b>the goods</b> arrived', 'Pay today but only if the goods arrived'],
    ['an empty declaration with a dash', 'one <!-> two <b>three</b>', 'one two three'],
    ['a mark after a frame', '<iframe src="/"></iframe><b>one</b\n><![CDATA[ x > two', 'one two'],
    ['line ends, and characters of two units', '\u{1F600}\r\n<![CDATA[ x\r\n > one\r<!-- \u{1F600} --!>two', '\u{1F600} one two'],
  ])('%s', (_what, html, shown) => {
    expect(words(html)).toBe(shown);
  });

  // Breaks: a mark that is only a value, a style or a script changes how the rest is read.
  it.each([
    ['an attribute', '<a title="<![CDATA[ x > y --!> <!>" href="/">link</a> after'],
    ['a style sheet', '<style><![CDATA[ a > b --!> <!> ]]></style>after'],
    ['a script', '<script>//<![CDATA[\nif (a > b) x();\n//]]></script>after'],
    ['a text field', '<textarea><![CDATA[ a > b --!> <!> ]]></textarea>after'],
    ['an ordinary comment', '<!-- <![CDATA[ x > <!> y ]]> -->after'],
    ['words', 'a --!> b and a ]]> c'],
  ])('is as written in %s', (_what, html) => {
    expect(asBrowserReads(html)).toBe(html);
  });

  // Breaks: ordinary mail is read differently than before.
  it('returns mail without a mark as it is', () => {
    const marked = HTML_MAIL_CORPUS.filter((html) => /<!\[CDATA\[|--!>|<!-?>/.test(html));
    expect(marked).toEqual(['<svg><![CDATA[raw]]><desc><b>html</b></desc></svg>']);
    for (const html of [...HTML_MAIL_CORPUS, ...randomHtmlBodies(100)]) if (!marked.includes(html)) expect(asBrowserReads(html)).toBe(html);
    // The one with a mark is a drawing, whose section was no words before either.
    expect(marked.map(words)).toEqual(['html']);
  });
});

describe('asBrowserReads — a section in a drawing or a formula', () => {
  // Breaks: the text of a drawing is lost, or a `<style>` that is only text there hides the whole rest of the mail.
  it.each([
    ['SVG', '<svg><text><![CDATA[ a > b & <style> ]]></text></svg> after', 'a > b & <style> after'],
    ['MathML', '<math><mtable><![CDATA[ a > b ]]></mtable></math> after', 'a > b after'],
    ['a tag in capitals', '<svg><text><![CDATA[ a > b <STYLE> c ]]></text></svg><p>shown</p>', 'a > b <STYLE> c shown'],
    ['text that looks like markup', '<svg><text><![CDATA[&#65; &amp; <?x> </text> <b> < c]]></text></svg>', '&#65; &amp; <?x> </text> <b> < c'],
    ['text next to an entity', '<svg><text>&<![CDATA[amp; &lt; &]]>gt;</text></svg>', '&amp; &lt; &gt;'],
    ['text next to a <', '<svg><text>1 <<![CDATA[b> 2]]></text></svg>', '1 <b> 2'],
    ['an empty declaration in it', '<svg><text><![CDATA[ a > b <!> c ]]></text></svg> after', 'a > b <!> c after'],
    ['an element between', '<svg><g><path/><text><tspan><![CDATA[ a > b ]]></tspan></text></g></svg>', 'a > b'],
    ['several in one text', '<svg><text>one<![CDATA[two]]>three <![CDATA[]]><![CDATA[ > ]]>four</text></svg>', 'onetwothree > four'],
    ['one that a style makes visible', '<math><annotation style="display:block"><![CDATA[ a > b ]]></annotation></math>', 'a > b'],
  ])('is read as text: %s', (_what, html, shown) => {
    expect(words(html)).toBe(shown);
  });

  /**
   * Breaks: the data that a drawing program leaves in a logo becomes the words of the mail. "adobe.com" in it was the
   * text of the link around an honest logo, which then looked like a false link; an Illustrator file filled the preview.
   */
  it.each(['metadata', 'g', 'defs', 'i:pgf', 'tspan'])('is no words in a <%s> outside of a <text>, which is never drawn', (name) => {
    const data = '<x:xmpmeta xmlns:x="adobe:ns:meta/">https://www.adobe.com</x:xmpmeta>';
    expect(asBrowserReads(`<a href="/"><svg><${name}><![CDATA[${data}]]></${name}></svg></a>`)).toBe(`<a href="/"><svg><${name}><?></${name}></svg></a>`);
    expect(words(`<svg><text>Acme</text><${name}><![CDATA[${data}]]></${name}><![CDATA[ <style> ]]></svg> <p>Dear Ravi</p>`)).toBe('Acme Dear Ravi');
  });

  // Breaks: a `<text>` that is never closed counts as open for the rest of the drawing, and data in it becomes words.
  it('is no words behind a <text> that ended with what is around it', () => {
    expect(words('<svg><g><text>one</g><metadata><![CDATA[ > two ]]></metadata></svg> three')).toBe('one three');
  });

  // Breaks: honest drawings count as doubtful, and the data in a logo fills the preview.
  it.each([
    ['elements that close themselves', '<g><path d="M0 0"/><use/></g>'],
    ['a style sheet in a section', '<style type="text/css"><![CDATA[ g > .b { fill: red } ]]></style>'],
    ['a title and a description', '<title>Acme &amp; Co</title><desc>Logo</desc>'],
    ['capitals, and blanks in an end tag', '<G><linearGradient></linearGradient></G\n >'],
    ['comments and an instruction', '<!-- <p> --><!-- --!><!><?xpacket begin=""?>'],
    ['a name with a letter that only looks like a K', '<stri\u212Ae></stri\u212Ae>'],
    ['an element with a name from JavaScript', '<constructor></constructor>'],
    ['the empty element that Illustrator puts into a <foreignObject>', '<foreignObject x="0"><i:pgfRef xlink:href="#pgf"></i:pgfRef></foreignObject>'],
    ['a script with a section', '<script><![CDATA[ if (a < b && b > c) x("<b>"); ]]></script>'],
    ['a font of its own', '<defs><font id="f" horiz-adv-x="500"><font-face font-family="F"/><glyph unicode="A"/></font></defs>'],
  ])('is certain after %s', (_what, before) => {
    expect(words(`<link href="/font.css"><script></script><iframe src="/"></iframe><svg>${before}<metadata><![CDATA[ > <b>data</b> ]]></metadata></svg>after`)).not.toContain('data');
    expect(words(`<svg>${before}<metadata><![CDATA[ > <b>data</b> ]]></metadata></svg>after`)).not.toContain('data');
    expect(words(`<svg>${before}</svg><![CDATA[ x > after <!-- ]]> --!>it`)).toMatch(/after it$/);
  });

  /**
   * Breaks: a newsletter with a logo counts as doubtful for something that many have in their head or above the logo. Its
   * digest is then read as text too, and the addresses of its links make a false link of each.
   */
  it.each([
    ['scripts and style sheets for old browsers', '<!--[if lt IE 9]><script src="/x.js"></script>\n<link href="/x.css"/><![endif]--><!--[if IE]><html class="ie"><![endif]-->'],
    ['a style sheet that is commented out', '<!-- <link rel="stylesheet" href="/x.css"> -->'],
    ['a frame that is commented out', '<!-- <iframe src="/"></iframe> -->'],
    ['a < in a value', '<img alt="Shoes < 50 EUR" src="/x.png"><a href="mailto:Acme <news@acme.example>">Write</a>'],
    ['a > in a value', '<img alt="Home > Sale" src="/x.png"><a href="/?a>b" title="Home > Sale">Sale</a>'],
    ['a font in the style of a link', `<a href="/" style="font-family:'Open Sans',Arial">View online</a>`],
    ['quotes of both kinds in a link', `<a href='/' title="Bob's shop">Shop</a>`],
    ['a drawing with a path that is never closed', '<svg><g><text>Acme<path d="M0 0"></svg>'],
    ['a drawing closed with a slash', '<svg></svg/>'],
    ['end tags with more in them than a name', '<p>Dear Ravi,</br />thanks</p/><b>a</b x=1>'],
    ['a style sheet that names tags in its comments', '<style>/* Links: <a>, <img>. See the <head>. */ a { color: red }</style>'],
    ['tags in a title', '<title>The <a> and the <img></title>'],
    ['a name in double brackets', '<p>Dear <<Name>>,</p>'],
    ['a style sheet for Outlook only', '<!--[if mso]><style type="text/css">td { color: red }</style><![endif]-->'],
  ])('is certain in a drawing after %s', (_what, before) => {
    expect(readings(`${before}<svg><text><![CDATA[one > two]]></text></svg><![CDATA[ x > three`)).toEqual([
      `${before}<svg><text><?>one > two<?></text></svg><?> three`,
    ]);
  });
});

/**
 * What stands in front of a mark can leave it open whether that is a section of a drawing, all of it text, or a comment
 * in the page, over at the first `>`. A browser needs all its rules to tell, and the reader's list view first cuts
 * scripts, links and frames out of the mail, so not even they settle it. Then the mail is read once for each.
 */
describe('asBrowserReads — a mark that is not certain', () => {
  // Breaks: a few tags in front of a mark hide words from the app, or a false bank link from the check that warns of it.
  it.each([
    ['an end tag in it of nothing that is open', '<svg></g></svg>'],
    ['one closed by what is around it', '<div><svg></div>'],
    ['one closed by another heading', '<h1><svg></h2>'],
    ['one that only seems to close itself', '<svg / ></g>'],
    ['</ svg>, which is a comment', '<svg></ svg></g>'],
    ['one closed by a row that was never written', '<table><td><svg></tr><tr><td>'],
    ['one closed by a <thead> that was never written', '<table><tr></thead><svg></tr>'],
    ['one closed by a <b> that was opened again', '<p><b></p><svg></b>'],
    ['one ended by a paragraph', '<svg><p>'],
    ['one ended by a line', '<svg><br>'],
    ['one with a page in it, to which the list view adds a head', '<svg><html>'],
    ['one ended by the content of a style sheet', '<svg><style></svg></style>'],
    ['a style sheet with an open section', '<svg><style><![CDATA[</style>'],
    ['a style sheet that closes itself', '<svg><style/></svg></style>'],
    ['a text field in a drawing', '<svg><textarea></svg></textarea>'],
    ['another text field in a drawing', '<svg><xmp></svg></xmp>'],
    ['a font with a colour', '<svg><font color="red">'],
    ['a frame in a drawing', '<svg><iframe title="><p>"></iframe>'],
    ['a link in a drawing', '<svg><link title="><p>"></link>'],
    ['a paragraph in a <foreignObject>', '<svg><foreignObject><p></foreignObject>'],
    ['a <foreignObject> with an element in it that is none of HTML', '<svg><foreignObject><i:pgf>'],
    ['one closed by a row in a <foreignObject>', '<table><td><svg><foreignObject><tr></tr>'],
    ['a drawing in a formula in HTML', '<math><annotation-xml><svg><foreignObject>'],
    ['an <mi> with an element in it', '<math><mi><mglyph>'],
    ['a <style/> in the page, which is open to a browser', '<style/>'],
    ['a frame with a tag in it', '<iframe><svg></iframe>'],
    ['a frame with something like its end in it', '<iframe><?iframe></iframe>'],
    ['a frame that closes itself', '<iframe src="/"/>'],
    ['an <noembed> never closed', '<noembed>'],
    ['a <noframes> with a tag in it', '<noframes><svg></noframes>'],
    ['a choice, in which there are no drawings', '<select><svg>'],
    ['a set of frames, in which there are none', '<frameset><svg>'],
    ['the end of a mail in plain text', '<plaintext>'],
    ['an end of plain text, which has none', '<plaintext></plaintext>'],
    ['a script in a value', '<p title="<script>">'],
    ['the end of a head in a value, in front of which the list view puts a style sheet', '<p title="</head><svg>">'],
    ['the end of a drawing in its title, behind a mark that is a comment there', '<svg><title><![CDATA[ > </svg> ]]></title>'],
    ['a mark without a > in the title of a drawing', '<svg><title><![CDATA[ </title>'],
    ['a script in a comment that does not end in it', '<!--<script>-->'],
    ['a comment that ends earlier without a link', '<!-- -<link>-> -->'],
    ['a comment that is over at once without a link', '<!--<link>> -->'],
    ['a script in a title', '<title><script></title>'],
    ['a script in the style sheet of a drawing', '<svg><style><![CDATA[<script>]]></style></svg>'],
    ['a tag behind a section in the style sheet of a drawing', '<svg><style><![CDATA[p{}]]><b></style></svg>'],
    ['a page in a title, to which the list view adds a style sheet', '<title><html></title>'],
    ['a title that a browser ends earlier', '<title></title/><svg></title>'],
    ['a text field that a browser ends earlier', '<textarea></textarea/ x><svg></textarea>'],
    ['a style sheet that the list view ends earlier', '<style></style-b><svg></style>'],
    ['a link with a tag in it', '<link title="><svg>">'],
    ['an element that the list view takes for a script', '<script-x>'],
    ['an element that the list view takes for a page', '<svg><html-x>'],
    ['a declaration that the list view adds a style sheet to', '<svg><!<html>'],
    ['a tag that is only there without a link', '<<link>svg>'],
    // The list view cuts the end of these tags out, and what follows becomes a part of them.
    ['an end tag that takes the next tag along without a link', '</b <link>'],
    ['one that has the link in its name', '</b<link>'],
    ['an end tag that is a comment, with a frame in it', '</ b <iframe>'],
    ['an end tag to which the list view adds a style sheet', '<svg><g></g <html>'],
    ['the end of a script that becomes text', '</script <svg>'],
    // It cuts pieces out of a style sheet, also out of what only looks like one.
    ['a style sheet between two comments', '<!--<style>-->@import "<svg>";<!--</style>-->'],
    ['a style sheet behind a declaration', '<!x <style>>@import "</svg>";</style>'],
    ['a frame in the text of an instruction', '<?x <iframe ?>'],
    ['an end tag with a value', '</b x="><svg>">'],
    ['an end tag with a value in single quotes', "</b x='><svg>'>"],
  ])('is read in every way after %s', (_what, before) => {
    const [page, notDrawn, drawn, ...flat] = readings(`${before}<svg></svg><![CDATA[ x > one <a href="/two">two</a>]]> three`);
    expect([page, notDrawn, drawn]).toEqual([
      `${before}<svg></svg><?> x <?> one <a href="/two">two</a>]]> three`,
      `${before}<svg></svg><?> three`,
      `${before}<svg></svg><?> x > one &lt;a href="/two">two&lt;/a>  one <a href="/two">two</a><!--"'--><!--]]>--><?> three`,
    ]);
    // Where a browser may find other tags altogether, the mail is read once more without any rules: see below.
    for (const all of flat) expect(all).toMatch(/ x > one .*<a href="\/two">two<\/a>.*\]\]> three$/);
  });

  // Breaks: a section that never ends takes the rest of the mail with it, though a browser that sees no drawing shows it.
  it.each(['metadata', 'text'])('is read in every way if it is never closed: in a <%s>', (name) => {
    expect(readings(`<svg><${name}><![CDATA[ one & > <b>two</b>`)).toEqual([
      `<svg><${name}><?> one & <?> <b>two</b>`, `<svg><${name}><?>`, `<svg><${name}><?> one & > &lt;b>two&lt;/b>  <b>two</b><!--"'--><!--]]>--><?>`,
    ]);
  });

  // Breaks: a drawing is taken for certain that the list view shows in another way, and words it draws are left out.
  it('is one after a section with a <link> in it, which the list view cuts out', () => {
    expect(readings('<svg><metadata><![CDATA[ > <link> ]]></metadata><![CDATA[one]]></svg>').at(-1)).toBe(`<svg><metadata><?> > &lt;link>   <link> <!--"'--><!--]]>--><?></metadata><?>one<?></svg>`);
  });

  // Breaks: the list view cuts a drawing, or the end of one, out of what it takes for a style sheet, and what it then shows is missed.
  it('is read in every way after one with the start of a style sheet that ends behind it', () => {
    expect(readings('<svg><text><![CDATA[ <style>@import "]]></text></svg>";</style><![CDATA[ x > one ]]>')).toHaveLength(3);
    expect(readings('<![CDATA[ <style>]]>@import "<svg><text>";</style><![CDATA[ x > one ]]>')).toHaveLength(3);
    // A declaration behind a mark is looked at like any other.
    expect(readings('<![CDATA[>]]><svg><!<html>><![CDATA[ x > one ]]>')).toHaveLength(3);
    // One that ends in front of it is none.
    expect(readings('<style></style><svg><text><![CDATA[ a > <style> ]]></text><text><![CDATA[ <style> ]]></text></svg><![CDATA[ x > one ]]>')).toHaveLength(1);
  });

  /**
   * Breaks: the address of a picture becomes words of the link around it, and an honest digest gets a warning of a false
   * link, and a spam score. That can only be in a drawing.
   */
  it.each(['<title><script></title>', '<noembed>', '<select>', '</b x="1">', '<!--<script>-->'])('is never read as words in a mail without a drawing: %s', (before) => {
    const post = '<a href="https://anna.example/1"><![CDATA[<img src="https://anna-img.example/p.png">News]]></a>';
    expect(readings(`${before}${post}`)).toEqual([
      `${before}<a href="https://anna.example/1"><?>News]]></a>`, `${before}<a href="https://anna.example/1"><?></a>`,
    ]);
    // One that is only there when the list view has cut a script out of its name.
    expect(readings(`<s<script></script>vg></p>${post}`)).toHaveLength(3);
  });

  // Breaks: a tag that a browser does not take for one there hides words of the mail, also without a drawing.
  it.each(['<textarea/>', '<xmp/>', '<plaintext>'])('is read as words in %s too', (before) => {
    expect(words(`${before}<![CDATA[ > <style> one ]]>two`)).toMatch(/one .*two$/);
  });

  // Breaks: a tag that is cut off by the end of its section takes the words after it along.
  it('is no tag if it has none', () => {
    expect(readings('<svg><p><![CDATA[ one <b ]]>two')).toEqual(['<svg><p><?>two', '<svg><p><?>two', '<svg><p><?> one &lt;b <?>two']);
  });

  const LINK = '<a href="https://evil.example/x">https://www.bank.example</a>';
  /**
   * Breaks: one of these turns the warning of a false bank link off again, and hides the words behind it. All of them were
   * found by reviewers of earlier versions, which had one reading for all, and Chromium shows words and link of each.
   */
  it.each([
    ['the end of a link that is only text', `<a href="https://evil.example/x"><svg><metadata><p/><![CDATA[</a>]]></metadata></svg>https://www.bank.example</a>`],
    ['another link that is only text', `<a href="https://evil.example/x"><svg><p/><![CDATA[<a href="https://www.bank.example">]]></svg>https://www.bank.example</a>`],
    ['the end of a link in a comment', '<svg><p><![CDATA[><a href="https://evil.example/x"><!--</a>-->https://www.bank.example</a>'],
    ['a quote that opens nothing', `<svg><p><![CDATA[><b =">${LINK}`],
    ['a < in a value', '<svg><p><![CDATA[><a b=< href="https://evil.example/x">https://www.bank.example</a>'],
    ['a < between attributes', '<svg><p><![CDATA[><a < href="https://evil.example/x">https://www.bank.example</a>'],
    ['the end of the section in a value', '<svg><p><![CDATA[><a title="]]><style>" href="https://evil.example/x">https://www.bank.example</a>'],
    ['many blanks', `<svg><p><![CDATA[><a${' '.repeat(100_001)}href="https://evil.example/x">https://www.bank.example</a>`],
    ['a style sheet that closes itself', `<style/><![CDATA[></style>${LINK}`],
    ['a <noscript> that ends in it', `<svg><p></p></svg><noscript><![CDATA[></noscript>${LINK}`],
    ['a <template> that ends in it', `<svg><p></p></svg><template><![CDATA[></template>${LINK}`],
    ['an end tag with a value', `</b x="><p title="><svg><text><g a="x"><![CDATA[ > <!-- ]]></g></text></svg>${LINK}`],
    ['a comment that is still open', `<svg><p><![CDATA[><!--]]><style>-->${LINK}`],
    ['a value that is still open', `<svg><p><![CDATA[><i title="]]><style>">${LINK}`],
    ['a style sheet that is only text', `<svg><p/><text><![CDATA[ > <style> ]]></text></svg>${LINK}`],
  ])('hides no false link behind %s', (_what, html) => {
    const read = asBrowserReads(`<p>Hello</p>${html}<p>Pay to account 123</p>`);
    const link = extractHtml(read).anchors.find(({ href }) => href.includes('evil.example'));
    expect(link?.text).toMatch(/https:\/\/www\.bank\.example$/);
    expect(stripHtmlTags(read)).toContain('Pay to account 123');
  });

  /**
   * Breaks: what one reading leaves open swallows the next, and with it the words that only that one has: here the ones
   * after a section of text that looks like the start of something which never ends.
   */
  it.each([
    '<!-- ', '<style>', '<script>', '<title>', '<textarea>', '<xmp>', '<noscript>', '<head>', '<template>', '<b title="', "<b title='", '<b title=', '<b ', '<', '</', '<!', '<?',
    '<div style="display:none">', '<x-reading>', '<x-reading><style>', '</x-reading><div style="display:none">', '</ X-READING><div style="display:none">',
  ])('is read in every way whatever is left open: %s', (open) => {
    const read = asBrowserReads(`<svg><p/><![CDATA[ > ${open} ]]></svg>shown`);
    expect(stripHtmlTags(read)).toMatch(/\nshown\n.*shown$/s);
    // Known to be hidden is not read either.
    expect(extractHtml(read).text).toMatch(/shown.*shown$/s);
  });

  // Breaks: words that only look like the element around a reading are taken for one, and are gone.
  it('takes no words for the element around a reading', () => {
    expect(words('<svg><p><![CDATA[ > < x-reading of the meter> ]]>')).toContain('< x-reading of the meter>');
  });

  // Breaks: a huge mail is read three times in full, and ends the app for want of memory.
  it('reads a huge mail only once in full', () => {
    const html = `<svg><p><![CDATA[>${'<p>a'.repeat(3_000_000)}`;
    expect(asBrowserReads(html).length).toBeLessThan(html.length + 5 * 5 * 1024 * 1024);
    expect(asBrowserReads(html).split('<x-reading>')[1]!.length).toBeGreaterThan(html.length - 10);
  }, heavyTestTimeout(2_600)); // heavy by design: see heavy-test-timeout.ts

  /**
   * Breaks: two such marks that are not the same, here a section of text and then a comment. What the first one leaves
   * open as a comment hides all of the mail, and the false link behind the second is in no text.
   */
  it.each(['<style>', '<!-- ', '<b title="', '<![CDATA[', '<title>', '<noscript><noscript>', '<TEMPLATE>'])('finds a link that only a mixture of the readings has, after %s', (open) => {
    for (const end of ['</text></svg>', '']) {
      const read = asBrowserReads(`<svg><p/><text><![CDATA[ > ${open} ]]>${end}<![CDATA[ > ${LINK} ]]>shown`);
      expect(extractHtml(read).anchors).toContainEqual(expect.objectContaining({ href: 'https://evil.example/x', text: 'https://www.bank.example' }));
      expect(stripHtmlTags(read)).toMatch(/shown$/);
    }
  });

  // Breaks: the same with one more mark in the second.
  it('finds a link after a mark in a mark', () => {
    const read = asBrowserReads(`<svg><p/><text><![CDATA[ > <style> ]]></text></svg><![CDATA[ > <![CDATA[ > ${LINK} ]]>`);
    expect(extractHtml(read).anchors).toContainEqual(expect.objectContaining({ href: 'https://evil.example/x', text: 'https://www.bank.example' }));
  });

  /**
   * Breaks: words of a drawing stand only behind the whole mail, once or twice. The preview, and what the AI is given, end
   * after some hundred letters.
   */
  it('has the words where they stand in its first reading', () => {
    const first = (html: string): string => words(readings(html)[0]!);
    expect(first('<svg><p/><text><![CDATA[Pay 5,000 & more]]></text></svg><p>after</p>')).toBe('Pay 5,000 & moreafter');
    expect(first('<svg><p/><text><![CDATA[one > two]]></text></svg>')).toBe('one two]]>');
    expect(first('<svg><p/><text><![CDATA[a ] b]]]]></text></svg>')).toBe('a ] b]]');
    // Tags are no words.
    expect(first('<svg><p/><text><![CDATA[<i>one</i>]]></text></svg>')).toBe('one]]>');
  });

  // Breaks: the last way to read a mail takes a mark that is a comment for data, and none of them is what a browser shows.
  it('is a comment outside of a drawing however the drawing after it is read', () => {
    const html = (drawing: string): string => `<b title="<link>"><![CDATA[<link> x > one ]]><${drawing}><mtext><p/></mtext><mi/>`;
    expect(readings(`${html('math')}<![CDATA[two]]></math>`)).toEqual([
      `${html('math').replace('<![CDATA[<link>', '<?>').replace(' ]]>', ' ]]>')}<?>two<?></math>`,
      `${html('math').replace(/<!.*\]>/, '<?>')}<?></math>`,
      `${html('math').replace('<![CDATA[<link>', '<?>')}<?>two<?></math>`,
    ]);
  });

  /**
   * Breaks: what the list view cuts out of a mark takes the end of the comment along, which then has the `<!--` behind it
   * in it. All words after that are in the list view, and nowhere in the app.
   */
  it('is read with and without what a mark with a link in it may take along', () => {
    expect(readings('one <![CDATA[<link><!--]]> two')).toEqual(['one <?><!--]]> two', 'one <?> two']);
  });

  // Breaks: a mail with a big picture is read up to the picture only, and the false link after it is in no text.
  it('leaves the data of pictures out where it does not read all of a mail', () => {
    const picture = (letters: number): string => `<img src="data:image/png;base64,${'Ab1+/='.repeat(letters / 6)}">`;
    const html = `${picture(6_000_000)}<svg><p/><![CDATA[ one ]]></svg>${picture(6_000)}<p>two</p>`;
    expect(readings(html)[0]).toContain(picture(6_000));
    expect(readings(html).at(-1)).toBe('<img src="data:image/png;base64,"><svg><p/><?> one <?></svg><img src="data:image/png;base64,"><p>two</p>');
    // Or where all readings together are too large, though the mail is not: then the last of them is cut off later.
    expect(readings(`${picture(3_000_000)}<svg><p/><![CDATA[ one ]]></svg>`)[1]!.length).toBeLessThan(100);
    // Not in a mail that is read in full.
    expect(readings(`<svg><p/><![CDATA[ one ]]></svg>${picture(6_000)}`)[1]).toContain(picture(6_000));
  }, heavyTestTimeout(300)); // heavy by design: see heavy-test-timeout.ts

  // Known limit: 512 elements one in another make the chat view show the data in a drawing.
  it('does not read data in a drawing that only the chat view shows', () => {
    expect(words(`${'<div>'.repeat(520)}<svg><metadata><![CDATA[shown]]></metadata></svg>`)).toBe('');
  });
});

describe('asBrowserReads — a mark in the page', () => {
  /**
   * Breaks: a drawing that is over, or that holds HTML, still counts as one, and the page after a mark is read as text:
   * a style sheet in it becomes the words of the mail, and what the sender hides is no longer known to be hidden.
   */
  it.each([
    ['a drawing that is closed', '<svg><path/></svg>'],
    ['one that closes itself', '<svg/>'],
    ['one closed with a blank', '<svg><g></g\n></svg >'],
    ['one with a name that only looks like it', '<svg\u017F><svgx>'],
    ['a <foreignObject>', '<svg><foreignObject>'],
    ['a <desc>', '<svg><desc>'],
    ['an <mi>', '<math><mi>'],
    ['an <mtext>', '<math><mtext>'],
    ['an <mo>', '<math><mo>'],
    ['an <mn>', '<math><mn>'],
    ['an <ms>', '<math><ms>'],
    ['a drawing closed over what is open in it', '<svg><g><text></svg>'],
    ['closed frames, scripts and links', '<link href="/font.css"><script>x()</script><iframe src="/"></iframe><select></select>'],
    ['an end tag of nothing', '</svg></g>'],
  ])('is a comment after %s', (_what, before) => {
    expect(asBrowserReads(`${before}<![CDATA[ x > <a href="/x">shown</a> <style></style> after`)).toBe(`${before}<?> <a href="/x">shown</a> <style></style> after`);
    expect(words(`${before}<![CDATA[ x > shown <!-- ]]> --!>after`)).toBe('shown after');
  });

  // Breaks: an element of a formula counts as HTML in a drawing, or the other way round, and a `<style>` in the section hides the rest of the mail.
  it.each([['svg', 'mi'], ['svg', 'mtext'], ['math', 'desc'], ['math', 'title'], ['math', 'foreignObject']])('is a section in a <%s> with a <%s>', (drawing, name) => {
    expect(words(`<${drawing}><${name}><![CDATA[ > <style> ]]></${name}></${drawing}> after`)).toMatch(/after$/);
  });

  // Breaks: in a feed mail with a drawing, the address of a linked picture becomes words of its link, and an honest link looks false.
  it('is read once, as a comment', () => {
    const html = '<svg><title>Planet</title><path d="M0 0"/></svg><p><a href="https://anna.example/1"><![CDATA[<img src="https://anna-img.example/p.png"> News]]></a></p>';
    expect(asBrowserReads(html)).toBe('<svg><title>Planet</title><path d="M0 0"/></svg><p><a href="https://anna.example/1"><?> News]]></a></p>');
  });

  /**
   * Breaks: what stands in a frame is left out here, though the list view cuts the frame's tag out of the mail and shows
   * it. Or a mark takes along the end of the element it stands in, and with it the whole rest of the mail.
   */
  it('takes nothing else along', () => {
    expect(words('<!><iframe src="/"/><p>one</p><![CDATA[<p>two</p>]]><p>three</p></iframe>')).toMatch(/^onetwo\]\]>three/);
    // A section goes on to the end of the page, with the tags in it as words.
    expect(words('<svg><title><![CDATA[x</title></svg><p>one</p>')).toContain('one');
    expect(words('<svg><script><![CDATA[x</script></svg><p>one</p>')).toBe('one');
  });

  // Breaks: the reader runs no scripts and shows what stands in a <noscript>, and the app takes it for text.
  it('reads a <noscript> as a part of the page', () => {
    expect(words('<noscript><p>one</p><![CDATA[ x ><p>two</p></noscript>')).toBe('onetwo');
  });
});

/**
 * Elements in which tags are text to one of the two and tags to the other, tags that do not end at the same `>` for
 * both, and what the reader's list view makes of a mail when it cuts scripts and frames out. None of these needs a mark.
 * Chromium 151 showed the words and the link of all of them but two on 31 December 2026, in at least one of the views.
 * Those two are read to be on the safe side: a <title> in an <svg> that ends later, and a <template> in a drawing.
 */
describe('asBrowserReads — tags that a browser takes for something else', () => {
  const PAY = 'pay to the new account <a href="https://evil.example/x">https://www.bank.example</a>';
  const TEXT_ELEMENTS = ['style', 'title', 'script', 'textarea', 'xmp'];
  const hidden: Array<[string, string]> = [
    ...['svg', 'math'].flatMap((drawing) => TEXT_ELEMENTS.flatMap((name): Array<[string, string]> => [
      [`<${name}> in <${drawing}>`, `<p>Hi</p><${drawing}><${name}></${drawing}>${PAY}`],
      [`<${name}> in <${drawing}> that ends later`, `<p>Hi</p><${drawing}><${name}><p>${PAY}</${name}><p>Bye</p>`],
    ])),
    ...TEXT_ELEMENTS.flatMap((name): Array<[string, string]> => [
      [`<${name}/> and a value`, `<${name}/><b title="</${name}>${PAY}">x</b>`],
      [`<${name}/> and a comment`, `<${name}/><!-- </${name}>${PAY}-->`],
      [`</${name}/>`, `<${name}></${name}/>${PAY}`],
      [`</${name}> with a value`, `<${name}></${name} x="><!--">${PAY}`],
    ]),
    ...['iframe', 'noembed', 'noframes'].flatMap((name): Array<[string, string]> => [
      [`a style sheet in <${name}>`, `<${name}><style></${name}>${PAY}`],
      [`a comment in <${name}>`, `<${name}><!--</${name}>${PAY}`],
      [`a value in <${name}>`, `<${name}><b title="</${name}>${PAY}">x</b>`],
    ]),
    ['a <template> in a drawing', `<svg><template><text>${PAY}</text></template></svg>`],
    ['</template/>', `<template></template/>${PAY}`],
    ['a <template> in a <noembed> that ends with a slash', `<noembed><template></noembed/>${PAY}`],
    ['a script never closed', `<script>${PAY}`],
    ['<script src="…"/>', `<script src="x.js"/>${PAY}`],
    ['a script written in a script', `<script><!--<script></script><style></script>--></script>${PAY}`],
    ['a script written in a script behind a mark', `<p>Hi</p><script><!--<!><script></script><style></script>${PAY}</style>`],
    ['a script written in a script behind the end of a comment', `<p>Hi</p><script><!--!><script></script><style></script>${PAY}</style>`],
    // A name that the app itself writes around each reading, in a mail with three of them.
    ['a tag that ends in a value of the next', `<svg><p></p></svg><svg><text><![CDATA[x]]></text></svg><x-reading a="><b c=">${PAY}`],
    ['a harmless address in front of the real one', '<svg><style><p><a xlink:href="https://good.example/" href="https://evil.example/x">pay to the new account https://www.bank.example</a></p></style></svg>'],
    ['the start of a style sheet in the value of an end tag', `<b>x</b x="><style>">${PAY}`],
    ['the start of a comment in the value of an end tag', `<b>x</b x="><!--">${PAY}`],
    ['a value that starts in one and ends in a tag', `<b>x</b x="><i y='">${PAY}<i z='>q</i>`],
    ['</ b>, which is a comment', `<style>x</ style><b title="</style>${PAY}">x</b>`],
    // The parser compares with one bit of each letter set, and takes these two for a `<` and a `/`.
    ['a sign that the parser takes for a <', `<style>\x1c/style><b title="</style>${PAY}">x</b>`],
    ['a sign that the parser takes for a /', `<title><\x0ftitle><b title="</title>${PAY}">x</b>`],
    ['words in the head', `<html><head>${PAY}</head><body>Hi</body></html>`],
    ['words in a head never closed', `<html><head>${PAY}<p>Hi</p></html>`],
    ['words in a second head', `<head><head></head>${PAY}`],
    ['a <noscript>', `<p>Hi</p><noscript>${PAY}</noscript>`],
    ['a <noscript> in the head', `<html><head><noscript>${PAY}</noscript></head></html>`],
    ['a head with an open element in front of the body', `<html><head><title>News</title><div><body><p>${PAY}</p></body></html>`],
    ['two heads with one in front of the body', `<html><head></head><head><center><body>${PAY}</body></html>`],
    ['a frame in a <noembed>, with the start of a comment', `<p>Hi</p><noembed><iframe><!--</noembed>${PAY}`],
    ['a value in a <noembed> that nothing ends', `<noembed><b title='</noembed>${PAY}`],
    ['a style sheet that the end of the head ends', `<html><head><style type="text/css">p{color:red}</head><body>${PAY}</body></html>`],
    ['a style sheet written as a whole element', `<html><head><style type="text/css"/></head><body>${PAY}</body></html>`],
    ['a drawing, with an address as drawings have it', '<svg><a xlink:href="https://evil.example/x"><text>pay to the new account https://www.bank.example</text></a></svg>'],
  ];

  // Breaks: a sender shows the user words that the preview, search, the AI and the spam filter do not have, and a false bank link that nobody checks.
  it.each(hidden)('reads the words and the link behind %s', (_what, html) => {
    const read = asBrowserReads(html);
    expect(words(html)).toMatch(/pay to the new account .*https:\/\/www\.bank\.example/);
    expect(stripHtmlTags(html, { lines: true })).toContain('pay to the new account');
    expect(htmlToPlainText(html)).toContain('pay to the new account');
    expect(extractHtml(read).text).toContain('pay to the new account');
    expect(extractHtml(read).anchors).toContainEqual(expect.objectContaining({ href: 'https://evil.example/x', text: expect.stringMatching(/https:\/\/www\.bank\.example$/) }));
  });

  // Breaks: words are shown in an element whose text is never shown otherwise, and are read nowhere.
  it.each([
    ['a style sheet that says it is shown', '<p>Hi</p><style style="display:block">free pills now</style>'],
    ['a title that says it is shown', '<p>Hi</p><title style="display:block">free pills now</title>'],
    ...[
      'style="display:none;display:block"', "style='color:red; DISPLAY : inline'", 'style=display:block', 'style="all:unset"', 'style="dis\\70lay:block"',
      'style="&#100;isplay:block"', 'style="/**/display:block"', 'style="display:none;font-family:&quot;;display:block"', 'style="a:{;display:block"',
      `title=' style="display:none;color:' style="display:block" x='"'`, 'title="style=display:none"style="display:block"', 'style="display:block!important"',
      // Neither a no-break space nor a vertical tab is a blank to a browser: the value begins with it, and ends before the `;`.
      'style=\u00a0"color:red";display:block!important', 'style=\x0b"color:red";display:block!important', 'style="color:red&#59display:block"',
    ].map((shown): [string, string] => [`a style sheet with ${shown}`, `<p>Hi</p><style ${shown}>free pills now</style>`]),
    ['a title in a choice of a list', '<option><title>free pills now</title></option>'],
    ['a frame in a choice of a list', '<option><noembed><b title="free pills now></noembed></option>'],
    ['words like a tag in a section in a style sheet', '<svg><style><p><svg><text y=20><![CDATA[<b free pills now ]]></text></svg></style>'],
    ['a style sheet in a choice that its end tag does not end', '<select><option><div></option><style>free pills now</style></select>'],
    ['a style sheet behind the end of another list', '<datalist><option></select><style>free pills now</style></datalist>'],
    ['a style sheet in a choice in a choice', '<select><option><p><option></option><style>free pills now</style></select>'],
    ['a <noframes> that says it is shown, in a tag', '<p>Hi</p><noframes style="display:block!important"><b free pills now></noframes>'],
    ['a <noframes> that says it is shown, in a comment', '<p>Hi</p><noframes style="display:block!important"><!-- free pills now --></noframes>'],
    ['a style sheet that says it is shown, in a tag', '<p>Hi</p><style style="display:block!important"><b free pills now></style>'],
    ['a title that says it is shown, in a tag', '<p>Hi</p><title style="display:block!important"><b free pills now></title>'],
    ['a <template> with a style sheet of its own', '<div><template shadowrootmode="open"><style>style{display:block}</style><style>free pills now</style></template></div>'],
    ['an element that a <template> shows', '<div><template shadowrootmode=open><style>::slotted(style){display:block!important}</style><slot></slot></template><style>free pills now</style></div>'],
  ])('reads the words of %s', (_what, html) => {
    for (const text of [words(html), stripHtmlTags(html, { lines: true }), extractHtml(asBrowserReads(html)).text]) expect(text).toContain('free pills now');
  });

  // Breaks: a sender writes each word in the head as if it were a setting of Office, and it is shown and read nowhere.
  it('reads words in the head that stand in an element each', () => {
    const html = `<html><head>${['pay', 'to', 'the', 'new', 'account', '4711'].map((word) => `<o:p>${word}</o:p> `).join('')}</head><body>Hi</body></html>`;
    for (const text of [htmlToPlainText(html), stripHtmlTags(html, { lines: true })]) expect(text.replace(/\s+/g, ' ').trim()).toBe('pay to the new account 4711 Hi');
    const { anchors } = extractHtml(asBrowserReads('<html><head><a href="https://evil.example/x"><o:p>https://www.bank.example</o:p></a></head><body>Hi</body></html>'));
    expect(anchors).toContainEqual(expect.objectContaining({ href: 'https://evil.example/x', text: 'https://www.bank.example' }));
  });

  // Breaks: words that look like a tag are shown in such an element and are read nowhere.
  it.each(['<plaintext>', '<textarea/>', '<xmp/>', '<xmp title="</xmp>"/>', '<style/><noframes style="" title="</noframes>">'])('reads words that look like a tag behind %s', (before) => {
    expect(words(`Hi ${before}<b free pills now>`)).toContain('<b free pills now>');
  });

  /**
   * Breaks: ordinary mail is read twice, with its style sheets and comments as words, and gets a spam score or a warning for
   * them; or the reader writes it out again for no reason.
   */
  it.each([
    ['a style sheet in a comment', '<style><!-- p { color: red } --></style><p>Hi</p>'],
    ['the comments of Outlook', '<!--[if mso]><style>p{}</style><xml><o:p>1</o:p></xml><![endif]--><!--[if !mso]><!--><p>Hi</p><!--<![endif]-->'],
    ['a script for old browsers', '<head><!--[if lt IE 9]><script src="https://shop.example/a.js"></script><![endif]--></head><p>Hi</p>'],
    ['data for search engines', '<script type="application/ld+json">{"a":"<b>x</b>"}</script><p>Hi</p>'],
    ['a drawing with a title and a style sheet', '<svg><title>Logo</title><style>.a{fill:red}</style><path class="a"/></svg><p>Hi</p>'],
    ['a frame with words for old browsers', '<iframe src="https://shop.example/v">No <b>frames</b></iframe><p>Hi</p>'],
    ['end tags with more in them than a name', '<p>Hi</p ><b>x</b x=1></br /><i>y</i class="z"></p/>'],
    ['signs in a value', '<a title="a < b > c, <b>d</b>" href="/">Hi</a>'],
    ['the name of a logo in a value', '<img alt="<Acme logo>">Hi'],
    ['a list', '<select><option>one</option></select><title>x</title>Hi'],
    ['a <template>', '<template><p>x</p></template>Hi'],
    ['a head without words', '<html><head>\n<meta charset="utf-8"><title>News</title><style>p{}</style>\n</head><body>Hi</body></html>'],
    ['the settings of Office in the head', '<html><head><xml><o:PixelsPerInch>96</o:PixelsPerInch></xml></head><body>Hi</body></html>'],
    ['an address in angle brackets', '<p>Asha <asha@shop.example> wrote:</p>'],
    ['no tags', 'a > b'],
    ['a mail that was cut off', '<p>Hi <b'],
    ['Outlook on the web', '<html>\r\n<head>\r\n<style type="text/css" style="display:none;"> P {margin-top:0;margin-bottom:0;} </style>\r\n</head>\r\n<body dir="ltr">\r\n<div>Hi</div>\r\n</body>\r\n</html>'],
    ['Outlook on the web, with a comment', '<style type="text/css" style="display:none"><!-- P {margin-top:0;margin-bottom:0;} --></style>Hi'],
    ['a style sheet with more about how it looks', "<style style='color:red; display:none !important ;'>p{}</style><script style=display:none>x()</script><title style=\"\">x</title>Hi"],
    ['a text field as wide as the page', '<textarea style="width:100%;display:block" rows="3">ABC-123</textarea>Hi'],
    ['a form', '<form><select name="q"><option>Good</option></select><textarea name="c">Order < 100</textarea></form><p>Thanks</p>'],
    ['a form with a style sheet behind it', '<select><option>A</option></select><style><!-- p{} --></style><p>Hi</p>'],
    ['a form whose choices have no end', '<select><optgroup label="x"><option>A<option>B</select><style><!-- p{} --></style><textarea>Hi</textarea>'],
    ['a form with proposals', '<input list="b"><datalist id="b"><option value="Edge"><option value="Firefox"></datalist><textarea name="c">Hi</textarea>'],
    ['a style sheet of a drawing in a comment', '<svg><style><!-- .a{fill:red} --></style><path class="a"/></svg><p>Hi</p>'],
    ['words for a browser without frames', '<noframes>Your browser shows <b>no frames</b>.</noframes><p>Hi</p>'],
  ])('leaves ordinary mail as it is: %s', (_what, html) => {
    expect(asBrowserReads(html)).toBe(html);
    expect(canBeCutAsText(html)).toBe(true);
  });

  /**
   * Breaks: the list view cuts a script, a frame or an empty line out of the text of one of these, and what is left shows
   * words or a link that were none before.
   */
  it.each([
    ['a frame with a tag in its value', `<iframe title=">${PAY}"></iframe>`],
    ['a link in the name of another', '<a<link> href="https://evil.example/x">https://www.bank.example</a>'],
    ['a link in the name of an attribute', '<a hr<link>ef="https://evil.example/x">https://www.bank.example</a>'],
    ['a link between a < and a name', '<<link>a href="https://evil.example/x">https://www.bank.example</a>'],
    ['a link in the end of a comment', `<!-- -<link>-> ${PAY} -->`],
    ['a frame at the end of a comment', `<!-- <iframe --> ${PAY}`],
    ['the end of a head in a value', `<b title="</head>${PAY.replace(/"/g, "'")}">x</b>`],
    ['the start of a page in a value', `<b title="<html>${PAY.replace(/"/g, "'")}">x</b>`],
    ['a rule that is cut out of the end of a style sheet', '<style>a </sty@import "x";le> x</style>'],
    ['an empty line across two values', `<b x='<p' y="></p>">x</b>`],
    ['a frame in a section', '<svg><text><![CDATA[ <iframe ]]></text></svg>'],
    ['a frame in a mark', '<![CDATA[<iframe>x'],
    ['a frame in a declaration', '<!x <iframe>x'],
    ['a frame in the last tag', '<b <iframe'],
    ['the end of a script that never began', '</script x>y'],
    ['a frame without an end', `<p>Hi</p><iframe title=">${PAY.replace(/"/g, '')}`],
    ['a link without an end', '<p>Hi</p><link pay to the new account'],
    ['the name of a link at the end', '<p>Hi</p><link'],
    ['a tag without an end', '<p>Hi</p><a href="https://evil.example/x" style="display:block"'],
    ['a rule in front of the end of a style sheet', '<style>a <@import "x";/style>y</style>'],
    ['a font in front of the end of a style sheet', '<style>a <@font-face{}/style>y</style>'],
    ['a tag in front of the end of a style sheet', '<style>a <<p></p>/style>y</style>'],
    ['the end of an empty paragraph in its own value', `<p title="> </p>" lang="${PAY.replace(/"/g, '')}">Hi</p>`],
    ['the end of an empty line in its own value', '<div x=\'>\' y="</div>">Hi</div>'],
    ...['link', 'script', 'style', 'iframe'].map((name): [string, string] => [`a <${name}> without an end right behind --!>`, `Hi --!><${name} t='>${PAY}`]),
    ...['<!--x--!>', '<!>', '<![CDATA[>]]>'].flatMap((mark) => ['<!', '<?'].map((open): [string, string] => [`a link in a ${open} behind ${mark}`, `<p>Hi</p>${mark}${open}<link><!-- x>${PAY}-->`])),
    ['a link in a drawing with an address of its own', '<svg><a xlink:href="https://evil.example/x"><text>x</text></a></svg>'],
    ['a <template> that is shown', '<div><template shadowrootmode="open"><p>x</p></template></div>'],
    ['a <noframes> that says it is shown', '<noframes style="display:block!important"><!-- x --></noframes>'],
    ['the start of an empty line at the end of a comment', `<!-- <p --></p><b title="-->${PAY.replace(/"/g, '')}">x</b>`],
    ['a link in a tag in a comment', `<!--<script><form x<link=</script>>/> ${PAY}`],
    ['a link that a / leaves open at the end', `<p>Hi</p><link t=">${PAY.replace(/"/g, '')}" /`],
    ['a link that an end tag leaves open at the end', `<p>Hi</p><link t=">${PAY.replace(/"/g, '')}" </`],
    ['a font in a style sheet in the end of a comment', '<p>Hi</p><!-- <style>-@font-face{}-> pay to the new account </style> -->'],
    ['a rule in a style sheet in the end of a comment', '<p>Hi</p><!--<style>--@import "x";> pay to the new account </style>-->'],
    ['a font in the end of a comment in a drawing', '<p>Hi</p><svg><style><!-- -@font-face{}-><p><a href=https://evil.example/x>pay --></style></svg>'],
    ['a font in the end of a section in a drawing', '<p>Hi</p><svg><style><![CDATA[ ]@font-face{}]><p><a href=https://evil.example/x>pay ]]></style></svg>'],
  ])('is not cut as text: %s', (_what, html) => {
    expect(canBeCutAsText(html)).toBe(false);
  });

  // Breaks: a mail is cut as text although nobody can say which tags are in it.
  it('is not cut as text where it is read in another way', () => {
    expect(hidden.filter(([what, html]) => !/head|<noscript>/.test(what) && canBeCutAsText(html))).toEqual([]);
  });

  // Breaks: a mail of 200 KB cannot be read at all, and its words are nowhere: its one long address is written once for each tag in front of it.
  it('writes an address once that stands behind many tags', () => {
    const html = `</b y="a>b"><p>Hello</p>${'<a x=">" '.repeat(12_000)}href="https://evil.example/${'y'.repeat(100_000)}">pay now</a>`;
    const read = asBrowserReads(html);
    expect(read.length).toBeLessThan(html.length * 4);
    expect(words(html)).toContain('pay now');
    expect(extractHtml(read).anchors).toContainEqual(expect.objectContaining({ href: expect.stringMatching(/^https:\/\/evil\.example\/y+$/), text: 'pay now' }));
  });

  // Breaks: a page with such a tag at its start takes the app's memory, or its time, once more for each reading.
  it('reads a huge one only once in full', () => {
    const html = `<style/>${'<p>a'.repeat(3_000_000)}`;
    const [page, flat] = browserReadings(html);
    expect(page!.length).toBeGreaterThan(html.length);
    expect(flat!.length).toBeLessThan(2 * 5 * 1024 * 1024);
  }, heavyTestTimeout(2_600)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: the long name of one element is searched again for each word behind it: a mail of 1.6 MB holds the app for 7 seconds, and this one for minutes.
  it('with one long name in a head is read once', () => {
    expect(asBrowserReads(`<head><${'x'.repeat(2_000_000)}:>${'<1'.repeat(400_000)}</head>`)).toContain('<1<1');
  }, heavyTestTimeout(800)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: 1 MB of one of these holds the app for minutes.
  it.each([
    '<style/>', '<style></style/>', '<svg><style>', '<svg><title><![CDATA[</title>', '<iframe>', '<iframe></iframe>', '<noembed><!--</noembed>-->',
    '<option><title></title>', '<textarea/>', '<xmp></xmp x>', '<plaintext>', '<head>w</head>', '<noscript>', '</          noscript>', '<a href="', "<a x='", '<a ', '<a "="',
    '<b title="<a <a <a"', '</b x="', '</b x="a" ', '</b ', '</script ', '<style>\x1c/style>', '<head><o:p>1 ', '<',
    '<xmp ', '<xmp x="', '<noframes style="', '<title style=x ', '<style><!-- -->', '<svg><style><!-- --!>', '<option><style><!--', '<select></select>', '<select><option><div></option><style>', '<datalist><option>', '<svg><a xlink:href="',
  ])('is read once however often it has %s', (unit) => {
    const html = `<style/><svg>${unit.repeat(1_000_000 / unit.length)}`;
    expect(asBrowserReads(html).length).toBeGreaterThan(0);
    expect(canBeCutAsText(html)).toBe(false);
  }, heavyTestTimeout(800)); // heavy by design: see heavy-test-timeout.ts
});

describe('asBrowserReads — a hostile page', () => {
  /**
   * Breaks: a page is read again from every mark, or for every open element, and holds the app for as long as its length
   * squared: minutes for 1 MB. Read once, each of these takes well under a second.
   */
  it.each([
    ['marks', '', '<![CDATA[>'],
    ['ends of comments', '', '<!--!>x--!>'],
    ['sections of a drawing', '<svg><text>', '<![CDATA[>]]>'],
    ['sections in open elements', '<svg><text>', '<g><![CDATA[>]]>'],
    ['frames', '', '<iframe><![CDATA[></iframe>'],
    ['sections that are not certain', '<svg><p>', '<![CDATA[ <a href="/x" > ]]>'],
    ['comments in one', '<svg><p><![CDATA[>', '<!--'],
    ['tags in one', '<svg><p><![CDATA[>', '<p>'],
    ['open quotes in one', '<svg><p><![CDATA[>', '<a "="'],
    ['tags in quotes in one', '<svg><p><![CDATA[>', '<b y" x="> '],
    ['signs that are written longer in one', '<svg><p><![CDATA[>', '&a'],
    ['sections never closed', '<svg><p>', '<![CDATA[>'],
    ['small sections', '<svg><p>', '<![CDATA[><b]]>'],
    ['small sections with an element that hides words', '<svg><p>', '<![CDATA[><head]]>'],
    ['the element around a reading', '<svg><p><![CDATA[>', '</x-reading'],
    ['end tags with blanks', '<svg>', '</g     '],
    ['a comment for old browsers', '<!--[if IE]>', '<link>'],
    ['ends of what was never open in a drawing', `<svg>${'<textarea/ >'.repeat(40_000)}`, '</textarea>'],
    ['ends of a title that is still open', '<svg><title>', '</title/>'],
    ['scripts in a comment', '<!--', '<script>'],
    ['scripts in a drawing', '<svg>', '<script><![CDATA[</script>'],
    ['pictures', '<svg><p><![CDATA[>', ';base64,A'],
    ['sections with the start of a style sheet that never ends', `<svg>${'<![CDATA[<style>]]>'.repeat(40_000)}`, '<![CDATA[<style>]]>'],
  ])('is read once: %s', (_what, head, unit) => {
    const html = `${head}${unit.repeat(1_000_000 / unit.length)}<!><svg><![CDATA[>`;
    expect(asBrowserReads(html).length).toBeLessThan(html.length * 6);
  }, heavyTestTimeout(800)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: all of a style sheet is searched again from each mark in it that has no end: 1 MB holds the app for 16 seconds, 5 MB for minutes.
  it.each(['style', 'title', 'script'])('with many marks in one <%s> of a drawing is read once', (name) => {
    const html = `<svg><${name}>${'<![CDATA['.repeat(200_000)}</${name}></svg><![CDATA[ x > one`;
    expect(words(html)).toMatch(/one$/);
    expect(words(`<svg><${name}>${'<![CDATA[]]>'.repeat(200_000)}</${name}></svg><![CDATA[ x > one`)).toMatch(/one$/);
  }, heavyTestTimeout(800)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: a comment of many megabytes ends the call with an error of the regex engine, and the check that asked with it.
  it('with one endless comment is read', () => {
    expect(readings(`<!--[if IE]>${'<link>'.repeat(5_000_000)}--><svg><![CDATA[>one`)[0]).toMatch(/one$/);
  }, heavyTestTimeout(700)); // heavy by design: see heavy-test-timeout.ts
});
