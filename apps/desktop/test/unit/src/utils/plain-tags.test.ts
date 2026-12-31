// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HTML_MAIL_CORPUS } from '../../../../../../packages/core/src/test-support/html-mail-corpus';
import { buildPrintDocument } from '../../../../src/components/email-detail/print-document';
import { buildSrcdoc } from '../../../../src/components/SandboxedEmailBody';
import { ALWAYS_HIDDEN } from '../../../../src/utils/email-frame-csp';
import { stripBlockingResources } from '../../../../src/utils/email-strip';
import { withPlainTags } from '../../../../src/utils/plain-tags';
import { asBrowserWrites, StandardDomParser } from '../../../helpers/standard-dom-parser';

const LINK = '<a href="https://evil.example/x">https://www.bank.example</a>';
const plain = (html: string): string => asBrowserWrites(withPlainTags(html));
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
    ['the value of a link', `<p>Hi</p><link title=">${LINK}">`],
    ['the end of a comment', `<p>Hi</p><!-- -<link>-> ${LINK} -->`],
    ['values around a script', `<p>Hi</p><b title="<script>" x="</script>>${LINK.replace(/"/g, "'")}"></b>`],
    ['a style sheet with a rule in its end', `<p>Hi</p><style>a </sty@import "x";le>${LINK}</style>`],
    ['a <template>', `<p>Hi</p><template><i<link>frame>${LINK}</template>`],
  ])('leaves nothing hidden to be cut free: %s', (_what, html) => {
    const cut = page(stripBlockingResources(plain(html)));
    expect(cut.querySelectorAll('a')).toHaveLength(0);
    expect(cut.textContent).toContain('Hi');
  });

  // Breaks: a name with a tag in it becomes a link as soon as that tag is cut out.
  it('takes away names with a tag in them, and keeps the words', () => {
    expect(plain('<a<link> href="/x">one</a> <svg><g<link>><text>two</text></svg>')).toBe('<span> href="/x"&gt;one <svg><g>&gt;<text>two</text></g></svg></span>');
    // happy-dom's own parser: the other one of these tests knows no such attribute.
    vi.unstubAllGlobals();
    expect(withPlainTags('<a <link title="x">one</a>')).toBe('<a title="x">one</a>');
  });

  // Breaks: words that only look like tags are written out as tags, and the user no longer sees them.
  it('shows the tags of a plain text as they are written', () => {
    expect(plain('<xmp class="c" id="i" style="color:red"><b x></xmp><plaintext><i>')).toBe('<pre style="color:red" class="c">&lt;b x&gt;</pre><pre>&lt;i&gt;</pre>');
  });

  // Breaks: a style sheet loses its first rule, or one for narrow windows, on the way.
  it('keeps the rules of a style sheet', () => {
    expect(plain('<a<link>></a><p>x</p><style><!-- p { color: red } --> @media (400px<width<900px) { p { color: blue } } i::before { content: "</b" }</style>'))
      .toContain('<style>  p { color: red }   @media (400px< width<900px) { p { color: blue } } i::before { content: "< /b" }</style>');
  });

  // Breaks: the reader shows nothing of a mail behind a `<script src="…"/>` or a frame that nothing ends. It always did.
  it.each(['<script src="x.js"/>', '<script>', '<iframe src="/v" title="<link>">'])('shows what stands behind %s', (open) => {
    expect(page(stripBlockingResources(plain(`<script>1</script><iframe></iframe><p>one</p>${open}<p>two</p>`))).textContent).toBe('onetwo');
  });

  // Breaks: a link that has such a tag in its address goes somewhere else.
  it('keeps the address of a link with a tag in it', () => {
    expect(plain('<a href="/?q=<script >">x</a>')).toBe('<a href="/?q=&lt;script &gt;">x</a>');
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
