// @vitest-environment happy-dom
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { HTML_MAIL_CORPUS } from '../../../../../../packages/core/src/test-support/html-mail-corpus';
import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { buildPrintDocument } from '../../../../src/components/email-detail/print-document';
import { buildSrcdoc } from '../../../../src/components/SandboxedEmailBody';
import { ALWAYS_HIDDEN } from '../../../../src/utils/email-frame-csp';
import { stripBlockingResources } from '../../../../src/utils/email-strip';
import { withPlainTags } from '../../../../src/utils/plain-tags';
import { StandardDomParser } from '../../../helpers/standard-dom-parser';

const LINK = '<a href="https://evil.example/x">https://www.bank.example</a>';
/** One with no quotes, and no end tag, which would give it away. */
const OPEN_LINK = '<a href=https://evil.example/x>https://www.bank.example';
const plain = withPlainTags;
/** What a page shows, by the rules a browser goes by. */
const page = (html: string): HTMLElement => new StandardDomParser().parseFromString(html).body;

describe('withPlainTags', () => {
  beforeEach(() => {
    vi.stubGlobal('DOMParser', StandardDomParser);
    // happy-dom reports every frame as one it does not load.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Breaks: ordinary mail is written out again, and loses its comments, its doctype or its odd spaces for nothing.
  it('gives ordinary mail back as it came', () => {
    for (const html of HTML_MAIL_CORPUS) expect(withPlainTags(html)).toBe(html);
  });

  /**
   * Breaks: the list view cuts a script, a frame or a link out of one of these, and what is left shows words and a false
   * link that no check of the app has seen.
   */
  it.each([
    ['the value of a frame', `<p>Hi</p><iframe title=">${LINK}"></iframe>`],
    ['the value of a link', `<p>Hi</p><link title=">${LINK.replace(/"/g, "'")}">`],
    ['the end of a comment', `<p>Hi</p><!-- -<link>-> ${LINK} -->`],
    ['values around a script', `<p>Hi</p><b title="<script>" x="</script>>${LINK.replace(/"/g, "'")}"></b>`],
    ['a style sheet with a rule in its end', `<p>Hi</p><style>a </sty@import "x";le>${LINK}</style>`],
    ['a <template>', `<p>Hi</p><template><i<link>frame>${LINK}</template>`],
    ['a link without an end', `<p>Hi</p><link title=">${OPEN_LINK}`],
    ['a frame without an end', `<p>Hi</p><iframe title=">${OPEN_LINK}`],
    ['a script without an end', `<p>Hi</p><script title=">${OPEN_LINK}`],
    ['a rule in front of the end of a style sheet', `<p>Hi</p><style>a <@import "x";/style>${OPEN_LINK}</style>`],
    ['a font in front of the end of a style sheet', `<p>Hi</p><style>a <@font-face{}/style>${OPEN_LINK}</style>`],
    ['one behind another end tag in it', `<p>Hi</p><style></b><@import "x";/style>${LINK}</style>`],
    ['an empty paragraph in a value', `<p title="> </p>" lang="${LINK.replace(/"/g, '')}">Hi</p>`],
    ['a style sheet in a formula', `<p>Hi</p><math><style><mi title="@import 'x';</style>">${LINK.replace(/"/g, '')}</mi></style></math>`],
    ['a style sheet with tags in a drawing', `<p>Hi</p><svg><style><g x="@import 'x"/>';<a title="${LINK.replace(/"/g, "'")}"></a></style></svg>`],
    ['a frame with a = behind its name', `<p>Hi</p><iframe ==">${OPEN_LINK}">`],
    ['a script with a = behind its name', `<p>Hi</p><script ==">${OPEN_LINK}`],
    ['a script with a vertical tab in its name', `<p>Hi</p><script\x0b="><!--">${OPEN_LINK}`],
    ['the name of a script as that of an attribute', `<p>Hi</p><p <script =">${OPEN_LINK}">x</p>`],
    ['the name of a frame as that of an attribute', `<p>Hi</p><p <iframe\n=">${OPEN_LINK}">x</p>`],
    ['the end of a head as the name of an attribute', `<p>Hi</p><p <style </head =">${OPEN_LINK}">x</p>`],
    ['a link that a / leaves open at the end', `<p>Hi</p><link t=">${OPEN_LINK}" /`],
    ['a script that an end tag leaves open at the end', `<p>Hi</p><script t="></script>${OPEN_LINK}" </`],
    ['a font in the end of a comment in a drawing', `<p>Hi</p><svg><style><!-- -@font-face{}-><p>${OPEN_LINK} --></style></svg>`],
    ['a link without an end behind --!>', `<p>Hi</p>--!><link t='>${OPEN_LINK}`],
    ['a declaration with a link in it behind <!>', `<p>Hi</p><!><!<link><!-- x>${OPEN_LINK}-->`],
    ['a style sheet in the doctype', `<!doctype <style x><html><body><p>Hi @font-face{</p><p title="}${LINK.replace(/"/g, "'")}">x</p><style>a{}</style></body></html>`],
    ['elements whose names become that of a style sheet', `<p>Hi</p><style-x><st@font-face{}yle></st@font-face{}yle>@font-face{<p title="}${LINK.replace(/"/g, "'")}">x</p><style>a{}</style>`],
  ])('leaves nothing hidden to be cut free: %s', (_what, html) => {
    for (const shown of [stripBlockingResources(plain(html)), buildSrcdoc(html, '', false, false), buildPrintDocument({ date: 0, rawBody: html, contentType: 'html' }, false)]) {
      const cut = page(shown);
      expect(cut.querySelectorAll('a')).toHaveLength(0);
      for (const sheet of Array.from(cut.querySelectorAll('style'))) sheet.remove();
      expect(cut.textContent).toContain('Hi');
      expect(cut.textContent).not.toContain('bank.example');
    }
  });

  // Breaks: a sender writes the app's own mark into an address, and the app itself turns it into a false link that no check has seen.
  it('takes nothing out of an address', () => {
    expect(plain('<b title="<link>">Hi</b><a href="x-open-https://evil.example/x">x</a>')).toContain('<a href="x-open-https://evil.example/x">');
  });

  // Breaks: a mail of 1 MB with 100,000 odd tags or frames holds the window for minutes, or shows an error page instead of it:
  // one element after the other is taken out of the page, or put into another.
  it('changes nothing in the page it goes through', () => {
    const page = new StandardDomParser().parseFromString(`<p>Hi</p>${'<b<link>x'.repeat(3)}a<xmp>b</xmp><link>c<script>d</script><template><i>e</i></template><math><style>f</style></math><!-- g -->`);
    const before = page.documentElement.outerHTML;
    vi.stubGlobal('DOMParser', class { parseFromString() { return page; } });
    expect(plain('<b<link>>')).toBe('<p>Hi</p><span>x<span>x<span>xa<pre>b</pre>c<math></math><!----></span></span></span>');
    expect(page.documentElement.outerHTML).toBe(before);
  });

  // Breaks: the same, as the browser itself is slow to read 100,000 elements in each other.
  it('puts nothing into a frame or a script that nothing ends', () => {
    let read = '';
    vi.stubGlobal('DOMParser', class extends StandardDomParser { override parseFromString(html: string) { read = html; return super.parseFromString(html); } });
    expect(plain(`<p>Hi</p>${'<iframe><'.repeat(3)}iframe>there<script src=x/>you`)).toBe('<p>Hi</p>&lt;&lt;thereyou');
    const depth = (node: Element): number => 1 + Math.max(0, ...Array.from(node.children, depth));
    expect(depth(new StandardDomParser().parseFromString(read).body)).toBe(2);
  });

  // Breaks: a mail loses its first empty line, or its picture, or the `&` of an address, on the way.
  it.each([
    '<pre>\n\nx</pre>', '<textarea>\n\nx</textarea>', '<p>a&nbsp;b &amp;lt; &lt;b&gt;</p>', '<a href="/x?a=1&amp;lt=2&quot;">x</a>', '<svg viewBox="0 0 1 1"><a xlink:href="/x"><path d="M0"></path></a></svg>',
    '<table><tbody><tr><td><img src="cid:1" alt="A &gt; B"><br></td></tr></tbody></table>', '<o:p>x</o:p>', '<svg><style>a&gt;b{color:red}</style></svg>', '<font color="red" size="2">x</font>',
  ])('writes the rest as a browser does: %s', (html) => {
    expect(plain(`<b title="<link>"></b>${html}`)).toBe(`<b title="&lt;link&gt;"></b>${html}`);
  });

  // Breaks: a page loses its body, and the window shows an error page, because of a tag with a great many attributes.
  it('keeps an element with too many attributes, and only how it looks', () => {
    const many = Array.from({ length: 1_001 }, (_one, at) => `a${at}`).join(' ');
    expect(plain(`<html><body style="color:red" ${many}><b title="<link>">x</b><i<link ${many}>y</i></body></html>`))
      .toBe('<html><head></head><body style="color:red"><b title="&lt;link&gt;">x</b><span>y</span></body></html>');
  });

  // Breaks: a name with a tag in it becomes a link as soon as that tag is cut out.
  it('takes away names with a tag in them, and keeps the words', () => {
    expect(plain('<a<link> href="/x">one</a> <svg><g<link>><text>two</text></svg>')).toBe('<span> href="/x"&gt;one <svg><g>&gt;<text>two</text></g></svg></span>');
    expect(plain('<!--<link--><style-x>a</style-x><st@font-face{}yle>b</st@font-face{}yle><head-x>c</head-x><o:p>d</o:p><my-style>e</my-style>'))
      .toBe('<span>a</span><span>b</span><span>c</span><o:p>d</o:p><my-style>e</my-style>');
    // happy-dom's own parser: the other one of these tests knows no such attribute.
    vi.unstubAllGlobals();
    expect(withPlainTags('<a <link title="x">one</a>')).toBe('<a title="x">one</a>');
  });

  // Breaks: words that only look like tags are written out as tags, and the user no longer sees them.
  it('shows the tags of a plain text as they are written', () => {
    expect(plain('<textarea><script src=x></textarea><p title="<script >">x</p>')).toBe('<textarea>&lt;script src=x&gt;</textarea><p title="&lt;script &gt;">x</p>');
    expect(plain('<xmp class="c" id="i" style="color:red"><b x></xmp><plaintext><i>')).toBe('<pre style="color:red" class="c">&lt;b x&gt;</pre><pre>&lt;i&gt;</pre>');
  });

  // Breaks: a style sheet loses its first rule, one for narrow windows, or a picture that is written into it, on the way.
  it.each([
    ['its first rule', '<!-- p { color: red } -->', '  p { color: red }  '],
    ['a condition', '@media (400px<width<=900px) { p { color: blue } }', '@media (400px< width<=900px) { p { color: blue } }'],
    ['a string', 'i::before { content: "</b \\" <!--"; quotes: \'<\' \'\\<\' }', 'i::before { content: "\\3c /b \\" \\3c !--"; quotes: \'\\3c \' \'\\3c \' }'],
    ['a picture', 'p { background: url("data:image/svg+xml;utf8,<svg xmlns=\'x\'><path/></svg>") } <', 'p { background: url("data:image/svg+xml;utf8,\\3c svg xmlns=\'x\'>\\3c path/>\\3c /svg>") } < '],
    ['a picture without quotes', 'p { background: URL( data:image/svg+xml,<svg/>) } <', 'p { background: URL( data:image/svg+xml,\\3c svg/>) } < '],
    ['a comment', '/* " <b> \\*/ a { b: "<" } /* url( */ <', '/* " < b> \\*/ a { b: "\\3c " } /* url( */ < '],
    ['a string that ends with its line', 'a { b: "< \n } <c', 'a { b: "\\3c  \n } < c'],
    ['a comment that looks like two', '/*/*/ .a{background:url("data:image/svg+xml,<svg>")} <', '/*/*/ .a{background:url("data:image/svg+xml,\\3c svg>")} < '],
    ['a quote in a comment behind a *', '*/* don\'t */{margin:0} @media (400px<width){p{color:red}}', '*/* don\'t */{margin:0} @media (400px< width){p{color:red}}'],
    ['a sign written as one', 'a<\\"b { c: "<" }', 'a< \\"b { c: "\\3c " }'],
  ])('keeps the rules of a style sheet: %s', (_what, css, kept) => {
    expect(plain(`<a<link>></a><p>x</p><style>${css}</style>`)).toContain(`<style>${kept}</style>`);
  });

  // Breaks: an ordinary mail with a drawing in its style sheet loses the picture.
  it('writes a picture in a style sheet so that a browser reads the same', () => {
    const css = 'td { background: url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\'><circle r=\'9\'/></svg>") }';
    const shown = stripBlockingResources(plain(`<style>${css}</style><p>Hi</p>`));
    expect(shown.replace(/\\3c /g, '<')).toContain(css);
  });

  // Breaks: the reader shows nothing of a mail behind a `<script src="…"/>` or a frame that nothing ends. It always did.
  it.each(['<script src="x.js"/>', '<script>', '<iframe src="/v" title="<link>">'])('shows what stands behind %s', (open) => {
    expect(page(stripBlockingResources(plain(`<script>1</script><iframe></iframe><p>one</p>${open}<p>two</p>`))).textContent).toBe('onetwo');
  });

  // Breaks: a link that has such a tag in its address goes somewhere else.
  it('keeps the address of a link with a tag in it', () => {
    expect(plain('<a href="/?q=<script >">x</a>')).toBe('<a href="/?q=&lt;script &gt;">x</a>');
  });

  // Breaks: a mail whose program writes `<style/>`, or leaves out the end of the style sheet, is an empty page.
  it.each(['<style type="text/css"/>', '<style>p{color:red}', '<style>a{}</style><style>p{color:red}'])('shows the page behind %s in the head', (sheet) => {
    expect(page(buildSrcdoc(`<html><head>${sheet}</head><body><p>Your leave is approved.</p></body></html>`, '', false, false)).textContent).toBe('Your leave is approved.');
    // Without the end of a head behind it, nobody knows where it was meant to end.
    expect(plain(`<p>Hi</p>${sheet}<p>x</p>`)).not.toContain('<p>x</p>');
  });

  // Breaks: a sender shows the text of a title or a style sheet, which is in none of the words the app reads: no rule of a page is above an element's own style.
  it.each(['<title style="display:block!important">free pills</title>', '<style style="display:block!important">free pills</style>', '<noframes style="display:block!important"><!-- free pills --></noframes>'])(
    'takes the style from what is never shown: %s',
    (html) => {
      for (const shown of [buildSrcdoc(html, '', false, false), buildPrintDocument({ date: 0, rawBody: html, contentType: 'html' }, false)]) expect(shown).not.toContain('display:block');
    },
  );

  // Breaks: a table has an empty line above it that its sender never saw, as a browser reads a page without a doctype by older rules.
  it('reads a piece of a page as a part of ours', () => {
    const html = '<b title="<link>"></b><p>one<table><tbody><tr><td>x</td></tr></tbody></table>';
    expect(plain(html)).toBe('<b title="&lt;link&gt;"></b><p>one</p><table><tbody><tr><td>x</td></tr></tbody></table>');
    // Shown as a page of its own, it is read by the rules it asks for. The print page puts it into ours.
    expect(plain(`<html><body>${html}</body></html>`)).toContain('<p>one<table>');
    expect(withPlainTags(`<html><body>${html}</body></html>`, true)).toContain('<p>one</p><table>');
  });

  // Breaks: a line with nothing but a comment in it becomes an empty line.
  it('keeps a comment as an empty one', () => {
    expect(plain('<b title="<link>">x</b><p><!-- <b> secret --></p>')).toBe('<b title="&lt;link&gt;">x</b><p><!----></p>');
  });

  // Breaks: the user reads the app's own marks in a style sheet or in a value, or a class of the mail is another one.
  it('leaves no mark of its own in the page', () => {
    const html = '<style>p::before{content:"<script> "}</style><p title=a <script b="c">z</p><i title="<script foo" class="<iframe >">q</i><textarea><script src=x></textarea>';
    expect(plain(html)).not.toMatch(/x-[0-9a-f]{8}-/);
    expect(plain(html)).toContain('<i title="&lt;script foo" class="&lt;iframe &gt;">q</i>');
  });

  // Breaks: a mail of 95 KB with one unclosed `<b title="…">` in front of 12,000 paragraphs is written out as 560 MB, and the window shows an error page.
  it('writes no more than a few times what it was given', () => {
    const html = `<p><b title="<link>${'y'.repeat(20_000)}">${'x<p>'.repeat(400)}the last words`;
    const written = plain(html);
    expect(written.length).toBeLessThan(4 * html.length + 1_100_000);
    expect(page(written).textContent).toBe(`${'x'.repeat(400)}the last words`);
  }, heavyTestTimeout(300)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: the same with short tags: the page has a hundred times more elements than the mail has signs.
  it('writes words alone once even the tags are too much', () => {
    // As a browser builds `<b><i><u>…x<p>` repeated: all of them once more in each paragraph.
    const doc = document.implementation.createHTMLDocument('');
    const names = Array.from({ length: 40 }, (_one, at) => `long-name-of-an-element-${at}`);
    for (let at = 0; at < 1_500; at += 1) {
      const paragraph = doc.createElement('p');
      let into: Element = paragraph;
      for (const name of names) into = into.appendChild(doc.createElement(name));
      into.append(`word${at}`);
      paragraph.append(doc.createElement('style'));
      doc.body.append(paragraph);
    }
    vi.stubGlobal('DOMParser', class { parseFromString() { return doc; } });
    const written = plain('<b title="<link>">');
    expect(written.length).toBeLessThan(2_500_000);
    expect(written).toContain('word0<');
    expect(written.replace(/ +/g, ' ')).toMatch(/> [^<>]* word1497 word1498 word1499 $/);
  }, heavyTestTimeout(700)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: a mail with 100,000 elements in each other ends the window: one call for each of them is more than the stack holds.
  it('writes a page of any depth', () => {
    // Only what the page is asked for: happy-dom itself needs one call for each level.
    const elementIn = (parentNode: object | null) => ({
      nodeType: 1, localName: 'div', namespaceURI: 'http://www.w3.org/1999/xhtml', attributes: [], nextSibling: null, parentNode,
      firstChild: null as object | null, childElementCount: 1, getAttributeNames: () => [],
    });
    const body = elementIn(null);
    let inner = body;
    for (let depth = 0; depth < 100_000; depth += 1) {
      const next = elementIn(inner);
      inner.firstChild = next;
      inner = next;
    }
    inner.firstChild = { nodeType: 3, data: 'deep', nextSibling: null, parentNode: inner, firstChild: null };
    vi.stubGlobal('DOMParser', class { parseFromString() { return { documentElement: body, head: null, body }; } });
    expect(plain('<b title="<link>">')).toBe(`${'<div>'.repeat(100_000)}deep${'</div>'.repeat(100_000)}`);
  }, heavyTestTimeout(300)); // heavy by design: see heavy-test-timeout.ts

  // Breaks: one mail takes the whole window down: the browser makes no body for a page of nothing but `<!d`.
  it.each([null, 'head', 'body'])('writes a page without %s', (left) => {
    vi.stubGlobal('DOMParser', class {
      parseFromString() {
        const element = left === null ? null : document.createElement('b');
        return { documentElement: element, head: left === 'body' ? element : null, body: left === 'head' ? element : null };
      }
    });
    for (const html of ['<title>x</title><!--<link--><!d', '<!--<html><link--><!d', '<!--<body><link--><!d']) expect(plain(html)).toMatch(/^(?:<b><\/b>)?$/);
  });

  // Breaks: an error in here takes the whole window down, or the mail is shown as it came, or its words are in the log.
  it('shows the words alone if a mail cannot be taken apart, and logs none of them', () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    vi.stubGlobal('DOMParser', class { parseFromString() { throw new RangeError('Invalid string length: Zebra'); } });
    try {
      expect(plain(`<b title="<link>">Zebra &lt;b&gt;</b>${LINK}`)).toBe('<div style="white-space:pre-wrap">Zebra &lt;b&gt;https://www.bank.example</div>');
      expect(logs.containing('RangeError')).toHaveLength(1);
      expect(logs.containing('Zebra')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  // Breaks: a full page comes back as a piece of one, and the reader puts its own style sheet in the wrong place.
  it('keeps the shape of a page', () => {
    expect(plain('<!DOCTYPE html><html><head><title>t</title></head><body bgcolor="red"><b title="<link>">x</b></body></html>'))
      .toBe('<!DOCTYPE html><html><head><title>t</title></head><body bgcolor="red"><b title="&lt;link&gt;">x</b></body></html>');
  });

  // Breaks: the reader, or the print page, cuts a mail that was not taken apart before.
  it('is asked by the list view and by the print page', () => {
    const html = `<p>Hi</p><iframe title=">${LINK}"></iframe>`;
    expect(page(buildSrcdoc(html, '', false, false)).querySelectorAll('a')).toHaveLength(0);
    expect(page(buildSrcdoc(html, '', true, false)).querySelectorAll('a')).toHaveLength(0);
    expect(page(buildPrintDocument({ date: 0, rawBody: html, contentType: 'html' }, false)).querySelectorAll('a')).toHaveLength(0);
  });

  // Breaks: a style sheet of the sender shows the text of the next one, or the title, which is in none of the words the app reads.
  it('keeps what a page never shows hidden, in the list view and in print', () => {
    for (const shown of [buildSrcdoc('<p>Hi</p>', 'p{}', false, false), buildPrintDocument({ date: 0, rawBody: '<p>Hi</p>', contentType: 'html' }, false)]) {
      // Important rules of the first layer win: it has to stand in front of every other style sheet.
      expect(shown.indexOf(ALWAYS_HIDDEN)).toBe(shown.indexOf('<style'));
    }
  });
});

// Breaks: a window without a parser shows no mail at all.
it('gives every mail back as it came where there is no parser', () => {
  vi.stubGlobal('DOMParser', undefined);
  expect(withPlainTags('<a<link>>x</a>')).toBe('<a<link>>x</a>');
  vi.unstubAllGlobals();
});
