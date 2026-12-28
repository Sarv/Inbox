import { BoundedParser } from '@sarv-in/mailguard/html';
import { describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
import { HTML_MAIL_CORPUS, randomHtmlBodies, replyChainHtml } from '../../../src/test-support/html-mail-corpus';
import { measureParserStackWork } from '../../../src/test-support/parser-stack-work';

// htmlToPlainText and stripHtmlTags read untrusted mail on the main process
// (ingest's fallback for clean_body, signature mining, the Inbox Agent's
// signals, reply-style analysis) and in the renderer. Both used to hand the
// HTML as written to htmlparser2, whose stack of open elements made a body
// that never closes its elements, or repeats end tags that close nothing,
// cost the square of its length. They now read it in linear work (the
// converter from `normalizeHtmlStructure`, the tag stripper with
// `BoundedParser`), and must still give ordinary mail exactly the text they
// gave before.

/** The helpers as they are now. */
const linear = await import('../../../src/utils/html-text');

/**
 * The helpers as they were: the same module with the plain parser and no
 * normalisation, which is all the fix changed. The reference every output
 * below is compared with.
 */
vi.resetModules();
vi.doMock('@sarv-in/mailguard/html', async () => {
  const htmlparser2 = await import('htmlparser2');
  return { BoundedParser: htmlparser2.Parser, normalizeHtmlStructure: (html: string) => html };
});
const asWritten = await import('../../../src/utils/html-text');
vi.doUnmock('@sarv-in/mailguard/html');

const CORPUS = [...HTML_MAIL_CORPUS, ...randomHtmlBodies(300)];

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('html-text helpers — ordinary mail reads exactly as before', { timeout: heavyTestTimeout(400) }, () => {
  // Breaks if normalising before conversion changes one character of the
  // text that becomes clean_body, a snippet, a mined signature or a prompt.
  it('converts every corpus body to the same text, with and without link hrefs', () => {
    const differ = CORPUS.filter((html) =>
      linear.htmlToPlainText(html) !== asWritten.htmlToPlainText(html)
      || linear.htmlToPlainText(html, { keepLinkHrefs: true }) !== asWritten.htmlToPlainText(html, { keepLinkHrefs: true }));
    expect(differ).toEqual([]);
  });

  // Breaks if the bounded parser sends stripHtmlTags different events from
  // the plain parser on mail nested less than 512 deep.
  it('strips every corpus body to the same text, in both modes', () => {
    const differ = CORPUS.filter((html) =>
      linear.stripHtmlTags(html) !== asWritten.stripHtmlTags(html)
      || linear.stripHtmlTags(html, { lines: true }) !== asWritten.stripHtmlTags(html, { lines: true }));
    expect(differ).toEqual([]);
  });

  // Breaks if the corpus stops exercising what normalising changes (end tags
  // that close nothing), which would let the two identities above pass
  // without testing anything.
  it('includes bodies the normalisation rewrites', async () => {
    const { normalizeHtmlStructure } = await import('@sarv-in/mailguard/html');
    expect(CORPUS.filter((html) => normalizeHtmlStructure(html) !== html).length).toBeGreaterThan(100);
  });
});

/**
 * The most a parser's stack may hold: the 512 levels normalising keeps, plus
 * the empty paragraph a `</p>` with nothing to close opens for a moment.
 */
const MAX_STACK = 512 + 1;

/** Each hostile shape, as the unit it repeats. */
const HOSTILE_BODIES: Array<[string, (n: number) => string]> = [
  ['elements never closed', (n) => '<span>word '.repeat(n)],
  ['elements followed by end tags that close nothing', (n) => '<span>word </b>'.repeat(n)],
  ['links never closed', (n) => '<a href="https://example.com/">word '.repeat(n)],
  // Each `</p>` with no paragraph open searches the whole stack, then opens
  // and closes one: 1.5 MB of this held the parse for 48 s before the fix.
  ['paragraph ends that close nothing, deep inside elements', (n) => `${'<div>word '.repeat(n)}${'</p>'.repeat(n)}`],
  // Each of these pages in a page is a tag to take out (`withoutInnerPageFrames`).
  ['page after page, none of them closed', (n) => '<html><body>word '.repeat(n / 2) + 'word <body>'.repeat(n / 2)],
];

const READERS: Array<[string, (html: string) => string]> = [
  ['htmlToPlainText', (html) => linear.htmlToPlainText(html)],
  ['htmlToPlainText keeping hrefs', (html) => linear.htmlToPlainText(html, { keepLinkHrefs: true })],
  ['stripHtmlTags', (html) => linear.stripHtmlTags(html)],
  ['stripHtmlTags by lines', (html) => linear.stripHtmlTags(html, { lines: true })],
];

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('html-text helpers — a hostile body is read in linear work', { timeout: heavyTestTimeout(250) }, () => {
  // THE regression (CASA re-validation, HTML DoS), per reader and shape:
  // doubling the body may at most double the parser's stack work (it used to
  // quadruple it, and html-to-text then overflowed its stack and the text was
  // lost), the stack never holds more than 512 elements, and every word of
  // the body is in the text.
  for (const [reader, read] of READERS) {
    it.each(HOSTILE_BODIES)(`${reader}: %s`, async (_shape, body) => {
      const n = 4000;
      let text = '';
      const once = await measureParserStackWork(() => read(body(n)));
      const twice = await measureParserStackWork(() => {
        text = read(body(2 * n));
      });
      expect(once.parsers).toBeGreaterThan(0);
      expect(twice.entries).toBeLessThanOrEqual(2.2 * once.entries);
      expect(twice.deepest).toBeLessThanOrEqual(MAX_STACK);
      expect(text.match(/word/g)).toHaveLength(2 * n);
    });
  }

  // Breaks if the counter stops seeing the parser these helpers use, which
  // would let every assertion above pass on nothing: the helpers as they were
  // must register their quadratic work on the same body.
  it('sees the quadratic work the helpers did before', async () => {
    const body = (n: number): string => '<span>word </b>'.repeat(n);
    for (const read of [(html: string) => asWritten.htmlToPlainText(html), (html: string) => asWritten.stripHtmlTags(html)]) {
      const once = await measureParserStackWork(() => read(body(600)));
      const twice = await measureParserStackWork(() => read(body(1200)));
      expect(twice.entries).toBeGreaterThan(3.5 * once.entries);
    }
  });
});

describe('html-text helpers — words outside the body of a page', () => {
  const QUOTED = '<blockquote><html><head><title>Old title</title><style>p{color:red}</style></head><body><p>Your old question</p></body></html></blockquote>';

  // Breaks (LT-040): the list shows, search finds and the AI reads only the quoted
  // question of such a mail, never the answer above it or a line under it.
  it.each([
    ['above a quoted page', `<div>Yes, I accept.</div>${QUOTED}`, 'Yes, I accept.\n\n> Your old question'],
    ['under a quoted page', `${QUOTED}<div>Yes, I accept.</div>`, '> Your old question\n\nYes, I accept.'],
    ['under a page whose body is never closed', '<blockquote><html><body><p>Old</blockquote>Mine', '> Old\n\nMine'],
    ['after the end of the page', '<html><head><title>T</title></head><body><p>Hello</p></body></html><p>Sent through the list</p>', 'Hello\n\nSent through the list'],
    ['right beside the page', 'Mine<html><body>theirs</body ></html>', 'Mine theirs'],
    ['around pages written in capitals, with a body tag cut off', 'Mine<HTML><BODY CLASS="a>b">theirs</BODY', 'Mine theirs'],
  ])('reads what stands %s', (_where, html, text) => {
    expect(linear.htmlToPlainText(html)).toBe(text);
  });

  // Breaks: the text of ordinary mail changes, and old mail reads differently from
  // new: what is outside the body here is nothing a reader sees.
  it.each([
    ['a page', '<!DOCTYPE html><html><head><title>T</title><style>p{}</style></head>\n<body><p>Hello</p></body>\n</html>\n'],
    ['a page with settings of Office in its head', '<html><head><xml><o:PixelsPerInch>96</o:PixelsPerInch></xml></head><body>Hello</body></html>'],
    ['padding before the page', '<div>&nbsp;&#8203;&zwnj;</div><html><body>Hello</body></html>'],
    ['a fragment', '<p>Hello</p>'],
    ['a fragment that writes about the tag', '<p>Use &lt;body&gt;</p><!-- <body> -->'],
  ])('leaves %s as it was written', (_name, html) => {
    expect(linear.htmlForTextConversion(html)).toBe(html);
  });

  // Breaks: a very long thread, flattened before it is converted, still loses the answer above it.
  it('reads the answer above a quoted page that is flattened', () => {
    const html = `<div>Mine</div><blockquote><html><body>${'<blockquote>'.repeat(500)}${'word '.repeat(60_000)}</body></html></blockquote>`;
    expect(linear.conversionLoad(html)).toBeGreaterThan(linear.MAX_CONVERSION_LOAD);
    const text = linear.htmlToPlainText(html);
    expect(text.startsWith('Mine')).toBe(true);
    expect(text.match(/word/g)).toHaveLength(60_000);
  });
});

/** The deepest the named elements nest in `html`. */
function deepest(html: string, names: readonly string[]): number {
  let open = 0;
  let most = 0;
  const parser = new BoundedParser({
    onopentag(name) {
      if (names.includes(name)) most = Math.max(most, (open += 1));
    },
    onclosetag(name) {
      if (names.includes(name)) open -= 1;
    },
  });
  parser.end(html);
  return most;
}

/**
 * Bodies nested less than 512 deep that html-to-text's own formatting
 * multiplies: each nested link keeps another copy of all the text inside it,
 * each blockquote or list prefixes every line inside it, each heading
 * upper-cases every word again.
 */
const AMPLIFIED_BODIES: Array<[string, string]> = [
  ['500 nested links around the text', `${'<a href="https://example.com/">'.repeat(500)}${'word '.repeat(60_000)}`],
  ['500 nested blockquotes around the text', `${'<blockquote>'.repeat(500)}${'word '.repeat(60_000)}`],
  ['500 nested lists around the text', `${'<ul><li>'.repeat(500)}${'word '.repeat(120_000)}`],
  ['500 nested headings around the text', `${'<h1>'.repeat(500)}${'word '.repeat(120_000)}`],
  ['56 nested blockquotes around a line break per word', `${'<blockquote>'.repeat(56)}${'word<br>'.repeat(120_000)}`],
];

const AMPLIFIERS = ['a', 'blockquote', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('htmlForTextConversion — nesting that makes the converter multiply a body', { timeout: heavyTestTimeout(2_200) }, () => {
  // THE regression (CASA re-validation, HTML DoS), per shape: nesting under
  // 512 needs no normalising, yet html-to-text's formatting multiplies the
  // body by its depth. Measured with 1.5 MB of words: 500 nested links took
  // the 2 GB heap the app runs with (the process ends, no error to catch),
  // 500 nested blockquotes made 76 MB of text in 7 s; and normalising a
  // deeper body leaves it 512 deep, so without this the hostile bodies above
  // went from "rejected" to that. Over MAX_CONVERSION_LOAD the body is
  // flattened before conversion: every word kept, in order, its multiplying
  // nesting at most OVERLOADED_CONVERSION_DEPTH deep, and its text no longer
  // multiplied.
  it.each(AMPLIFIED_BODIES)('%s', (_shape, html) => {
    expect(linear.conversionLoad(html)).toBeGreaterThan(linear.MAX_CONVERSION_LOAD);
    const converted = linear.htmlForTextConversion(html);
    expect(deepest(converted, AMPLIFIERS)).toBeLessThanOrEqual(linear.OVERLOADED_CONVERSION_DEPTH);
    const words = (html.match(/word/g) ?? []).length;
    for (const text of [linear.htmlToPlainText(html), linear.htmlToPlainText(html, { keepLinkHrefs: true })]) {
      // Headings upper-case their words.
      expect(text.match(/word/gi)).toHaveLength(words);
      expect(text.length).toBeLessThanOrEqual(5 * words * 'word '.length);
    }
  });

  // Breaks if the shapes stop showing what the guard is for: the helpers as
  // they were multiplied such a body by its depth (here, every line carried
  // 200 levels of "> ").
  it('multiplied such a body before', () => {
    const html = `${'<blockquote>'.repeat(200)}${'word<br>'.repeat(30_000)}`;
    expect(linear.conversionLoad(html)).toBeGreaterThan(linear.MAX_CONVERSION_LOAD);
    expect(asWritten.htmlToPlainText(html).length).toBeGreaterThan(50 * 30_000 * 'word\n'.length);
    expect(linear.htmlToPlainText(html).length).toBeLessThan(3 * 30_000 * 'word\n'.length);
  });

  // Breaks if the guard starts flattening ordinary mail, whose text would then
  // change: long, large reply threads (a blockquote per reply) stay under the
  // load and convert exactly as before. The largest here is 2.6 MB.
  it.each([
    ['56 replies, 2.6 MB', 56, 24_000],
    ['100 replies, 2 MB', 100, 10_000],
    ['150 replies, 1.6 MB', 150, 5_000],
  ] as const)('leaves a long thread alone: %s', (_name, levels, prose) => {
    const html = replyChainHtml(levels, prose);
    expect(linear.conversionLoad(html)).toBeLessThanOrEqual(linear.MAX_CONVERSION_LOAD);
    expect(linear.htmlForTextConversion(html)).toBe(html);
    expect(linear.htmlToPlainText(html)).toBe(asWritten.htmlToPlainText(html));
  });

  // THE regression (CASA re-validation review): a body over the load was
  // flattened with every block tag removed and nothing in its place, so a
  // long reply chain's table read "Row 17.50" for "Row 1 | 7.50", every
  // paragraph ran into the next, and a <style> inside <body> became text — in
  // clean_body, the snippet, search and the AI's input. A chain of about 130
  // replies (2.6 MB) is over the load. Breaks if its words run together or
  // a style sheet or script reaches the text again.
  it('keeps the words of an overloaded reply chain apart, and its styles and scripts out', () => {
    const chain = replyChainHtml(130, 10_000);
    const html = `<html><head><style>p{margin:0}</style></head><body><style>.leak{color:red}</style><script>var leaked = 1;</script>${chain}</body></html>`;
    expect(linear.conversionLoad(html)).toBeGreaterThan(linear.MAX_CONVERSION_LOAD);
    for (const text of [linear.htmlToPlainText(html), linear.htmlToPlainText(html, { keepLinkHrefs: true })]) {
      for (let r = 0; r < 3; r += 1) {
        expect(text).not.toContain(`Row ${r}${r * 7}.50`);
        expect(text).toContain(`${r * 7}.50`);
      }
      // One paragraph ends "before Friday.", the next starts "Thanks".
      expect(text).not.toContain('Friday.Thanks');
      expect(text).toContain('Reply 130: thanks');
      expect(text).toContain('Reply 1: thanks');
      expect(text).not.toContain('.leak');
      expect(text).not.toContain('leaked');
      expect(text).not.toContain('margin:0');
    }
  });

  // Breaks if flattening makes a hostile body LONGER than it was written (a
  // `<br>` for each three-character `<p>`), past the size its callers checked
  // it against: mailparser refuses an HTML part over its cap and the whole
  // message fails to parse. Cut instead, never inside a surrogate pair.
  it('never returns more than was written', () => {
    const html = `${'<blockquote>'.repeat(500)}${'<p>x'.repeat(100_000)}`;
    expect(linear.conversionLoad(html)).toBeGreaterThan(linear.MAX_CONVERSION_LOAD);
    const converted = linear.htmlForTextConversion(html);
    expect(converted.length).toBeLessThanOrEqual(html.length);
    expect(converted).toContain('<br>x<br>x');
    const emoji = `${'<blockquote>'.repeat(500)}${'<p>😀'.repeat(100_000)}`;
    const cut = linear.htmlForTextConversion(emoji);
    expect(cut.length).toBeLessThanOrEqual(emoji.length);
    expect(cut).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(linear.htmlToPlainText(html).match(/x/g)!.length).toBeGreaterThan(70_000);
  });

  // Breaks if the load stops counting what it claims: characters times the
  // weighted elements open around them, a tag as TAG_WEIGHT characters, and
  // nothing for elements that cost the same at any depth.
  it('counts characters and tags by the multiplying elements around them', () => {
    expect(linear.conversionLoad('<div><table><tr><td><span>plain words</span></td></tr></table></div>')).toBe(0);
    expect(linear.conversionLoad('<blockquote>abc</blockquote>')).toBe(3);
    expect(linear.conversionLoad('<blockquote><blockquote>abc</blockquote></blockquote>')).toBe(20 + 2 * 3);
    expect(linear.conversionLoad('<a href="x">abcd</a>')).toBe(6 * 4);
    expect(linear.conversionLoad('<ul><li>ab</li></ul>')).toBe(20 + 2);
    expect(linear.conversionLoad('')).toBe(0);
  });

  // Breaks if a small body pays for the load pass: below this size no body
  // can reach the limit, so it is only normalised.
  it('returns a small body normalised without measuring it', () => {
    expect(linear.htmlForTextConversion('<p>a</b>b</p>')).toBe('<p>ab</p>');
    expect(linear.htmlForTextConversion('')).toBe('');
  });
});
