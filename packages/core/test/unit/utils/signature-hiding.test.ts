// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { hasVisibleContent, hideSignatures, SIGNATURE_MAX_TEXT_CHARS, signatureElements } from '../../../src/utils/signature-hiding';

const body = (html: string) => new DOMParser().parseFromString(html, 'text/html').body;
const LONG = 'word '.repeat(SIGNATURE_MAX_TEXT_CHARS);

describe('hideSignatures', () => {
  // Breaks: the signature a mail program marked stays under every message.
  it.each([
    '<div class="gmail_signature">Ann</div>',
    '<span data-smartmail="gmail_signature">Ann</span>',
    '<div id="Signature">Ann</div>',
    '<div id="x_ms-outlook-signature">Ann</div>',
    '<div class="AppleMailSignature">Ann</div>',
    '<table class="signature"><tr><td>Ann</td></tr></table>',
    '<blockquote>old<div class="sig">Bob</div></blockquote>',
  ])('takes out %s', (signature) => {
    const root = body(`<p>Hello</p>${signature}`);
    expect(hideSignatures(root)).toBe(true);
    expect(root.textContent).not.toMatch(/Ann|Bob/);
    expect(root.textContent).toContain('Hello');
  });

  // Breaks: an Outlook reply whose WHOLE body sits in the signature element opens blank.
  it('keeps a mail whose whole body sits inside a signature element, long or short', () => {
    for (const text of [LONG, 'OK, thanks']) {
      for (const open of ['<div id="Signature">', '<div class="gmail_signature">', '<div class="signature">']) {
        const root = body(`${open}<p>${text}</p></div>`);
        const before = root.innerHTML;
        expect(hideSignatures(root)).toBe(false);
        expect(root.innerHTML).toBe(before);
      }
    }
  });

  // Breaks: a long reply Outlook wrapped disappears because a greeting stands above it.
  it('keeps a long generic match, and still takes the real signature inside it', () => {
    const root = body(`<p>Hi</p><div id="Signature"><p>${LONG}</p><div class="gmail_signature">Ann</div></div>`);
    expect(hideSignatures(root)).toBe(true);
    expect(root.textContent).toContain('word word');
    expect(root.textContent).not.toContain('Ann');
  });

  // Breaks: a message is "blank with a Show signature button" because only invisible
  // padding, a hidden preheader or a tracking pixel stood outside the signature.
  it('does not count what nobody sees as the message', () => {
    const root = body(
      '<style>p{color:red}</style><div style="display: none">preheader</div>&nbsp;&zwnj;'
      + '<img src="https://example.org/p.gif" width="1" height="1"><div class="signature">Ann</div>',
    );
    expect(hideSignatures(root)).toBe(false);
  });

  // Breaks: a mail that is one picture and a signature keeps the signature forever.
  it('counts a picture as the message', () => {
    const root = body('<img src="cid:photo" width="600"><div class="signature">Ann</div>');
    expect(hideSignatures(root)).toBe(true);
    expect(root.querySelector('img')).not.toBeNull();
  });

  it('answers false for a message with no signature', () => {
    expect(hideSignatures(body('<p>Hello</p>'))).toBe(false);
  });
});

describe('signatureElements', () => {
  // Breaks: a signature inside a signature is handled twice.
  it('lists the outermost ones once, in order', () => {
    const root = body('<div class="signature" id="a"><div class="sig">x</div></div><div class="sig" id="b">y</div>');
    expect(signatureElements(root).map((element) => element.getAttribute('id'))).toEqual(['a', 'b']);
  });
});

describe('hasVisibleContent', () => {
  // Breaks: a body holding only markup, comments and scripts counts as text.
  it('sees text and pictures only', () => {
    expect(hasVisibleContent(body('<!-- note --><div><br></div><script>x()</script>'))).toBe(false);
    expect(hasVisibleContent(body('<div><div><b>x</b></div></div>'))).toBe(true);
    expect(hasVisibleContent(body('<svg></svg>'))).toBe(true);
    expect(hasVisibleContent(body(''))).toBe(false);
  });

  // Breaks: a message nested thousands deep overflows the stack and blanks the reader.
  it('reads a very deep message without recursion', () => {
    const doc = new DOMParser().parseFromString('', 'text/html');
    let at: Element = doc.body;
    for (let depth = 0; depth < 20_000; depth += 1) at = at.appendChild(doc.createElement('div'));
    expect(hasVisibleContent(doc.body)).toBe(false);
    at.append('deep');
    expect(hasVisibleContent(doc.body)).toBe(true);
  });
});
