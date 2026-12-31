import { describe, expect, it } from 'vitest';

import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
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

/**
 * The tag-stripper for callers that read lines (sender memory) or only ask "is
 * there text?" (draft autosave). It replaced `text.replace(/<[^>]+>/g, '')`, so
 * each case below is either a way that regex was wrong or a property the
 * callers relied on that must survive the swap.
 */
describe('stripHtmlTags', () => {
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
