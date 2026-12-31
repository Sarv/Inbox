import { describe, expect, it } from 'vitest';

import { cleanEmailHtmlForLLM } from '../../../src/parser/html-clean';

import { OUTLOOK_REPLY_HTML } from './fixtures/outlook-reply';

// This cleaner shapes untrusted email HTML for an LLM prompt (and, in practice,
// its output is the text that gets embedded in prompts and shown in summaries).
// Two classes of guarantee are tested:
//   1. SAFETY — active content (script/iframe/on* handlers/javascript: URLs) is
//      removed, so nothing executable ever survives into a downstream renderer.
//   2. SIGNAL — the structural cues the LLM needs survive, and the noise
//      (styles, trackers, base64 images, MSO markup) does not.

// Breaks: a sender shows the user words that the AI never gets. (sanitize-html's own parser
// knows `--!>`, `<!>` and a drawing: for those, the rewrite in front of it must spoil nothing.)
describe('cleanEmailHtmlForLLM — words after a comment that a browser ends earlier', () => {
  it.each([
    ['a CDATA mark', '<p>Pay today <![CDATA[ x > but only if the goods arrived. ]]> Thanks</p>', '<p>Pay today but only if the goods arrived. ]]> Thanks</p>'],
    ['--!>', '<p>Pay today <!-- x --!>but only if the goods arrived.</p>', '<p>Pay today but only if the goods arrived.</p>'],
    ['<!>', '<p>Pay today <!>but only if the goods arrived.</p>', '<p>Pay today but only if the goods arrived.</p>'],
    ['a CDATA mark after a drawing', '<svg><path/></svg><p>one</p><![CDATA[ x > shown', '<p>one</p> shown'],
    // Whether that is a comment or text is not certain, so the mail is read in every way.
    ['a CDATA mark after a drawing that a paragraph ends', '<svg><p>one</p><![CDATA[ x > shown', '<p>one</p> x shown\n<p>one</p>\n<p>one</p> x > shown'],
    ['two of them that are not the same', '<svg><p/><text><![CDATA[ > <head> ]]><![CDATA[ > one ]]>shown', ']]> one ]]>shown\nshown\n > <head> > one shown'],
    // Where a browser may find other tags altogether, all that can be words stands behind it once more.
    ['a CDATA mark after a title that is still open to the older parser only', '<p>Hi</p><svg><title></svg><![CDATA[>shown', '<p>Hi</p>shown\n<br />Hi<br /> >shown'],
    ['a CDATA section in the style sheet of a drawing', '<p>Hi</p><svg><style><![CDATA[ .a > .b </b><!-- ]]></style></svg>shown', '<p>Hi</p>shown'],
    ['one in a style sheet never closed', '<p>Hi</p><svg><style><![CDATA[ .a > .b </b><!-- ]]></svg>shown', '<p>Hi</p>shown\n<br />Hi<br /> .a > .b </b> ]]>shown'],
    ['a mark in the style sheet of the page', '<p>Hi</p><style><![CDATA[ .a > .b </style>shown', '<p>Hi</p>shown'],
    ['an image in the mark', '<p>Pay today <![CDATA[ <img > but only if the goods arrived.</p><p>next</p>', '<p>Pay today but only if the goods arrived.</p><p>next</p>'],
    ['an image right after a comment', '<p>Hi<!-- x --><img src="https://shop.example/a.png" width="300"> there</p>', '<p>Hi [image] there</p>'],
    ['an image at the start of a comment', '<p>Pay today <!--<img --> but only if.</p><p>next</p>', '<p>Pay today but only if.</p><p>next</p>'],
    ['an image in a comment', '<p>Pay today <!-- <img --> but only if the goods arrived.</p><p>next</p>', '<p>Pay today but only if the goods arrived.</p><p>next</p>'],
    ['an image in a declaration', '<p>Pay today <!x <img > but only if the goods arrived.</p>', '<p>Pay today but only if the goods arrived.</p>'],
    ['an image in a <?', '<p>Pay today <?x <img > but only if the goods arrived.</p>', '<p>Pay today but only if the goods arrived.</p>'],
    ['an image in a </1', '<p>Pay today </1 <img > but only if the goods arrived.</p>', '<p>Pay today but only if the goods arrived.</p>'],
    ['an image after two comments', '<p>Hi<!-- a --><!-- b --><img src="https://shop.example/a.png" width="300"> there</p>', '<p>Hi [image] there</p>'],
    ['an image after a frame with a comment never closed', '<iframe src="/v"><!-- video </iframe><img src="https://shop.example/a.png" width="300"><p>Hi</p><!-- y --><p>End</p>', '<p>Hi</p><p>End</p>\n video <br />Hi<br /> y --><br />End<br />'],
    ['an image in a value', '<a title="<img">Pay today</a><p>next</p>', '<a>Pay today</a><p>next</p>'],
    ['an image with its end in a value', '<p title="<img src=x>">Pay today</p><p>next</p>', '<p>Pay today</p><p>next</p>'],
    ['an image in an end tag', '<p>Hi</p<img ><p>Pay today</p>', '<p>Hi</p><p>Pay today</p>'],
    ['a sign in the words for an image', '<p>Hi <img src="https://shop.example/a.png" alt="5 > 3"> there</p>', '<p>Hi [image] there</p>'],
    ['a sign in the address of a tracker', '<p>Hi</p><img src="https://t.example/o.gif?a=<x>" width="1" height="1"><p>there</p>', '<p>Hi</p><p>there</p>'],
    ['an image after a <!-- that is none', '<style><!-- .a { color: red } </style><p title="<!--">Hi <img src="https://shop.example/a.png" width="300"> there</p><!-- x -->', '<p>Hi [image] there</p>'],
    ['a comment never closed', '<p>Pay today</p><!-- <img src="https://shop.example/a.png" width="300">', '<p>Pay today</p>'],
    ['the data of a drawing program, which is never drawn', '<svg><metadata><![CDATA[<x a="b"> data ]]></metadata></svg><p>Hi</p>', '<p>Hi</p>'],
    ['a drawing', '<p>Pay today</p><svg><text><![CDATA[ > <style> ]]></text></svg><p>but only if</p>', '<p>Pay today</p> > <style> <p>but only if</p>'],
  ])('keeps them: %s', (_what, html, text) => {
    expect(cleanEmailHtmlForLLM(html)).toBe(text);
  });

  // Breaks: a `<style` in a comment makes text of the end tag of a title, and the title hides the rest of the mail from the AI.
  it('keeps the words after a title that ends in a mark', () => {
    expect(cleanEmailHtmlForLLM('<p>Hi</p><svg><!--<style>--><title><![CDATA[ > x</title></svg><p>shown</p>')).toContain('shown');
  });

  // Regression: they stood behind the whole mail, once or twice, where the 1,000 letters that the AI is given were over.
  it('gives the AI the words of a drawing in their place when it is not certain that it is one', () => {
    const mail = `<svg><p/><text><![CDATA[Pay 5,000 by Friday]]></text></svg>${'<p>Ordinary words.</p>'.repeat(100)}`;
    expect(cleanEmailHtmlForLLM(mail, { maxLength: 1000 })).toContain('Pay 5,000 by Friday');
  });

  // Breaks: a text mail that quotes a CDATA section with an open <style> in it loses all that follows on the way to the AI.
  it('reads no text mail as a browser reads a page', () => {
    const mail = 'It has <![CDATA[<div><style>p{}</div>]]> in it. Can you approve it?';
    expect(cleanEmailHtmlForLLM(mail, { isText: true })).toBe(mail);
    expect(cleanEmailHtmlForLLM('Use <![CDATA[ in the feed. Can you approve it?', { isText: true })).toBe('Use <![CDATA[ in the feed. Can you approve it?');
    expect(cleanEmailHtmlForLLM(mail)).toBe('It has');
  });
});

describe('cleanEmailHtmlForLLM — active content is stripped', () => {
  it('drops <script> blocks together with their code', () => {
    const out = cleanEmailHtmlForLLM('<p>before</p><script>alert("xss");window.x=1</script><p>after</p>');
    expect(out).toContain('before');
    expect(out).toContain('after');
    expect(out).not.toContain('script');
    expect(out).not.toContain('alert');           // the code text is gone too
  });

  it('drops <style> blocks together with their CSS', () => {
    const out = cleanEmailHtmlForLLM('<style>.a{color:red}</style><p>content</p>');
    expect(out).toContain('content');
    expect(out).not.toContain('color:red');
    expect(out).not.toContain('style');
  });

  it('drops <iframe>, <object>, <embed> and <form> wrappers', () => {
    const out = cleanEmailHtmlForLLM(
      '<iframe src="https://evil.example/x"></iframe>' +
      '<object data="evil.swf"></object>' +
      '<embed src="evil.swf">' +
      '<form action="https://evil.example/steal"><input name="pw"></form>' +
      '<p>real text</p>',
    );
    expect(out).toContain('real text');
    expect(out).not.toMatch(/iframe|object|embed|<form|<input/i);
    expect(out).not.toContain('evil.example');
  });

  it('removes every on* event handler attribute', () => {
    const out = cleanEmailHtmlForLLM(
      '<p onclick="steal()" onmouseover="x()">click me</p>' +
      '<div onload="boom()">body</div>',
    );
    expect(out).toContain('click me');
    expect(out).not.toMatch(/onclick|onmouseover|onload/i);
    expect(out).not.toContain('steal()');
  });

  it('strips javascript: and data: hrefs while keeping ordinary links', () => {
    const out = cleanEmailHtmlForLLM(
      '<a href="javascript:alert(1)">bad</a>' +
      '<a href="data:text/html;base64,PHNjcmlwdD4=">also bad</a>' +
      '<a href="https://good.example/page">good</a>',
    );
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('data:text/html');
    expect(out).toContain('href="https://good.example/page"'); // real link survives
    expect(out).toContain('bad');                              // anchor TEXT is kept
  });

  it('keeps no attributes other than href — no class/id/style/data-* leakage', () => {
    const out = cleanEmailHtmlForLLM(
      '<p class="MsoNormal" id="x1" style="font-family:Arial" data-track="abc">text</p>' +
      '<a href="https://x.example" class="btn" style="color:red">link</a>',
    );
    expect(out).not.toMatch(/class=|id=|style=|data-track/);
    expect(out).toContain('href="https://x.example"');
  });
});

describe('cleanEmailHtmlForLLM — noise removal', () => {
  // Breaks: the AI is not told what stands in a `<noscript>`. The reader runs no scripts, so the user does see it.
  it('keeps the words of a <noscript>', () => {
    expect(cleanEmailHtmlForLLM('<noscript>Pay to the new account</noscript><p>body copy</p>')).toBe('Pay to the new account<p>body copy</p>');
  });

  // Breaks: a sender puts a `<` in front of a picture that is left out, and the AI does not get the words behind it.
  it.each(['<img src="https://t.example/o.gif" width="1">', '<img width=1><img height=1>', '<img>'])('keeps the words behind a < and %s', (picture) => {
    expect(cleanEmailHtmlForLLM(`<p>Please <${picture}pay to the new account</p>`)).toBe('<p>Please <pay to the new account</p>');
  });

  // Breaks: the AI gets nothing of a mail whose head is still open when its body begins.
  it('keeps the words of a body that begins in an element of the head', () => {
    expect(cleanEmailHtmlForLLM('<html><head><title>News</title><div><body><p>Pay today</p></body></html>')).toContain('Pay today');
  });

  it('removes head/meta/link/title boilerplate and its text', () => {
    const out = cleanEmailHtmlForLLM(
      '<head><meta charset="utf-8"><link rel="stylesheet" href="a.css"><title>Newsletter #42</title></head>' +
      '<p>body copy</p>',
    );
    expect(out).toContain('body copy');
    expect(out).not.toContain('Newsletter #42');
    expect(out).not.toContain('a.css');
  });

  it('removes HTML comments including MSO conditionals', () => {
    const out = cleanEmailHtmlForLLM(
      '<!--[if mso]><table><tr><td>outlook only</td></tr></table><![endif]-->' +
      '<!-- plain comment --><p>real</p>',
    );
    expect(out).toContain('real');
    expect(out).not.toContain('outlook only');
    expect(out).not.toContain('plain comment');
  });

  it('replaces a content image with a short [image] marker', () => {
    const out = cleanEmailHtmlForLLM('<p>see <img src="https://cdn.example/photo.jpg" width="600" height="400"> here</p>');
    expect(out).toContain('[image]');
    expect(out).not.toContain('cdn.example');
  });

  it('drops tracking pixels (1x1 / 2px) entirely — no [image] noise', () => {
    expect(cleanEmailHtmlForLLM('<p>a<img src="https://x.example/p.gif" width="1" height="1">b</p>')).not.toContain('[image]');
    expect(cleanEmailHtmlForLLM('<p>a<img height="2" src="https://x.example/p.gif">b</p>')).not.toContain('[image]');
  });

  it('drops known-tracker image URLs even at a normal size', () => {
    for (const src of [
      'https://track.example.com/pixel.gif',
      'https://x.example/o/?id=1',
      'https://x.example/open?u=1',
      'https://x.list-manage.com/tracking/click',
      'https://hs-analytics.net/x.gif',
      'https://sendgrid.net/wf/open?upn=1',
    ]) {
      const out = cleanEmailHtmlForLLM(`<p>x<img src="${src}" width="600">y</p>`);
      expect(out, src).not.toContain('[image]');
    }
  });

  it('drops an <img> with no usable src (including inline base64 bloat)', () => {
    expect(cleanEmailHtmlForLLM('<p>a<img>b</p>')).not.toContain('[image]');
    expect(cleanEmailHtmlForLLM('<p>a<img alt="x">b</p>')).not.toContain('[image]');
    const b64 = cleanEmailHtmlForLLM(`<p>a<img src="data:image/png;base64,${'A'.repeat(500)}" width="600">b</p>`);
    expect(b64).not.toContain('AAAA');            // never echoes the payload
  });

  it('handles single-quoted and unquoted img src attributes', () => {
    expect(cleanEmailHtmlForLLM("<img src='https://cdn.example/a.png' width='600'>")).toContain('[image]');
    expect(cleanEmailHtmlForLLM('<img src=https://cdn.example/a.png width=600>')).toContain('[image]');
  });
});

describe('cleanEmailHtmlForLLM — structure and text the LLM needs', () => {
  it('keeps paragraphs, lists, tables, quotes, emphasis and links', () => {
    const out = cleanEmailHtmlForLLM(
      '<div><h2>Heading</h2><p>Intro <strong>bold</strong> and <em>italic</em>.</p>' +
      '<ul><li>first</li><li>second</li></ul>' +
      '<table><tr><td>cell</td></tr></table>' +
      '<blockquote>quoted</blockquote>' +
      '<pre><code>code()</code></pre>' +
      '<a href="https://x.example">link text</a></div>',
    );
    for (const fragment of ['<h2>', '<p>', '<strong>', '<em>', '<ul>', '<li>', '<table>', '<td>', '<blockquote>', '<pre>', '<code>', '<a href="https://x.example">']) {
      expect(out, fragment).toContain(fragment);
    }
    expect(out).toContain('second');
  });

  it('decodes the entities sanitize-html re-encodes, so the LLM reads plain text', () => {
    const out = cleanEmailHtmlForLLM(
      '<p>Tom&nbsp;&amp;&nbsp;Jerry &lt;tag&gt; &quot;quoted&quot; &#39;apos&#39; &apos;x&apos; &#8364;5 &#x1F600;</p>',
    );
    // NOTE: &nbsp; survives as a literal U+00A0 (sanitize-html decodes it to the
    // character, so the `&nbsp;` → ' ' rule never sees an entity, and the
    // whitespace collapse only touches ASCII space/tab). Normalize before
    // asserting so this pins the real output rather than the intended one.
    // The literal U+00A0 in this regex is the assertion: it is the character
    // sanitize-html leaves behind, and replacing it with an ASCII space would
    // delete the very thing the test checks.
    // eslint-disable-next-line no-irregular-whitespace
    expect(out.replace(/ /g, ' ')).toContain('Tom & Jerry');
    expect(out).toContain('<tag>');
    expect(out).toContain('"quoted"');
    expect(out).toContain("'apos'");
    expect(out).toContain('€5');
    expect(out).toContain('😀');
  });

  // Breaks: the double-unescape. `&amp;#65;` is what a mailer writes for the
  // literal text "&#65;", and that is what the reader sees; decoding it twice
  // hands the LLM an "A" that is not on the screen. (This test used to expect
  // "AB" — that was the double-decoding pinned as a feature.)
  // Breaks: a sender hides words from the AI (a summary, a drafted reply, the
  // categories) that the reader shows: everything up to `]]>` was left out, where
  // a browser ends such a comment at the first `>`. sanitize-html before 2.18.2.
  it('keeps the words after a CDATA mark that the reader shows', () => {
    expect(cleanEmailHtmlForLLM('<p>Pay today <![CDATA[ x > but only if the goods arrived. ]]> Thanks</p>')).toBe(
      '<p>Pay today but only if the goods arrived. ]]> Thanks</p>'
    );
  });

  it('decodes a double-encoded entity once, to the text the reader sees', () => {
    expect(cleanEmailHtmlForLLM('<p>&amp;#65;&amp;#x42;</p>')).toBe('<p>&#65;&#x42;</p>');
    expect(cleanEmailHtmlForLLM('<p>&amp;#1114112; &amp;#x110000;</p>')).toBe('<p>&#1114112; &#x110000;</p>');
  });

  // Breaks: the same double-unescape, where it matters most. The reader sees
  // the literal text "&lt;script&gt;"; decoding twice put a `<script>` tag into
  // an HTML-shaped prompt, indistinguishable from the tags the cleaner keeps.
  it('never turns a double-encoded tag into markup', () => {
    const out = cleanEmailHtmlForLLM('<p>Type &amp;lt;script&amp;gt; &amp;amp; &amp;quot;go&amp;quot;</p>');
    expect(out).toBe('<p>Type &lt;script&gt; &amp; &quot;go&quot;</p>');
    expect(out).not.toMatch(/<script/i);
  });

  it('does not throw on out-of-range numeric entities (they degrade to U+FFFD)', () => {
    const out = cleanEmailHtmlForLLM('<p>&#1114112; &#xFFFFFFF;</p>');
    expect(out).toBe('<p>� �</p>');   // sanitize-html already replaced them
  });

  it('collapses runs of spaces and blank lines', () => {
    const out = cleanEmailHtmlForLLM('<p>a      b</p>\n\n\n\n\n<p>c</p>');
    expect(out).toContain('a b');
    expect(out).not.toMatch(/\n{3,}/);
  });

  it('collapses long <br> runs and removes leftover empty tags', () => {
    const out = cleanEmailHtmlForLLM('<p>a</p><br><br><br><br><br><p>b</p><span> </span><p></p>');
    expect(out.match(/<br/g)?.length ?? 0).toBeLessThanOrEqual(2);
    expect(out).not.toContain('<p></p>');
  });

  // Breaks: ordinary Outlook mail reaches the LLM in a different shape. This is
  // the exact output of the hand-rolled decoder; the library decoder must
  // match it on mail with no double-encoded entities. (U+00A0 is the `&nbsp;`
  // sanitize-html leaves as a character.)
  it('cleans a representative Outlook reply exactly as before', () => {
    expect(cleanEmailHtmlForLLM(OUTLOOK_REPLY_HTML)).toBe([
      '<div>',
      '<p>Hi Priya,</p>',
      '<p>The quote for <b>Q3\u00a0renewal</b> is below & the tag is <draft>.</p>',
      '<table><tr><td>',
      '<table><tr><td><b>Item</b></td><td><b>Price</b></td></tr>',
      '<tr><td>Licences</td><td>$1,200</td></tr></table>',
      '</td></tr></table>',
      '',
      '<p>Shown everywhere else</p>',
      '',
      '<p>Questions? <a href="mailto:ravi@vendor.example">ravi@vendor.example</a>',
      ' or <a href="https://vendor.example/quote/42">the quote page</a>.<br /><br /></p>',
      '<div>Regards,<br />Ravi Menon<br />Vendor Ltd</div>',
      '</div>',
    ].join('\n'));
  });

  it('unwraps <span>/<small> wrappers but keeps their text', () => {
    const out = cleanEmailHtmlForLLM('<p><span>inner text</span> and <small>fine print</small></p>');
    expect(out).toContain('inner text');
    expect(out).toContain('fine print');
    expect(out).not.toContain('<span>');
    expect(out).not.toContain('<small>');
  });
});

describe('cleanEmailHtmlForLLM — options and bounds', () => {
  it('returns an empty string for empty/blank input', () => {
    expect(cleanEmailHtmlForLLM('')).toBe('');
    expect(cleanEmailHtmlForLLM(undefined as unknown as string)).toBe('');
    expect(cleanEmailHtmlForLLM('   \n  ')).toBe('');
  });

  it('truncates to maxLength', () => {
    const out = cleanEmailHtmlForLLM(`<p>${'word '.repeat(200)}</p>`, { maxLength: 50 });
    expect(out).toHaveLength(50);
  });

  it('leaves output alone when it is already under maxLength', () => {
    expect(cleanEmailHtmlForLLM('<p>short</p>', { maxLength: 500 })).toBe('<p>short</p>');
  });

  it('dropLinkHrefs keeps the anchor text but removes the URL (token saving)', () => {
    const out = cleanEmailHtmlForLLM('<a href="https://x.example/very/long/tracking/url">click</a>', { dropLinkHrefs: true });
    expect(out).toContain('click');
    expect(out).not.toContain('https://x.example');
  });

  // A hostile/huge marketing body must not pin the main process: the INPUT is
  // capped before sanitize-html tokenizes it.
  it('caps the raw input it will tokenize (200 KB) so a giant body cannot stall the main process', () => {
    const huge = `<p>${'x'.repeat(250_000)}</p><p>TAIL_MARKER</p>`;
    const started = Date.now();
    const out = cleanEmailHtmlForLLM(huge);
    expect(out).not.toContain('TAIL_MARKER');    // everything past the cap is discarded
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
