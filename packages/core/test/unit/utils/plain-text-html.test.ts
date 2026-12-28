import { describe, expect, it } from 'vitest';

import {
  linkPieces,
  MAX_LINK_RUN_CHARS,
  MAX_LINK_WORK,
  plainTextToHtml,
  textToInlineHtml,
} from '../../../src/utils/plain-text-html';

const hrefs = (text: string) => linkPieces(text).flatMap((piece) => piece.href ?? []);

describe('linkPieces', () => {
  // Breaks: a reset link or a colleague's address in a text mail is dead text again.
  it('finds web and mail addresses, with or without their scheme', () => {
    expect(hrefs('See https://example.org/a?b=1&c=2, www.example.org or write to ann@example.org.')).toEqual([
      'https://example.org/a?b=1&c=2',
      'http://www.example.org',
      'mailto:ann@example.org',
    ]);
  });

  // Breaks: `<https://…>`, the way text mail writes an address, links to the bracket too.
  it('leaves the brackets and the full stop around an address out of the link', () => {
    expect(linkPieces('<https://example.org/plan?id=1>.')).toEqual([
      { text: '<' },
      { text: 'https://example.org/plan?id=1', href: 'https://example.org/plan?id=1' },
      { text: '>.' },
    ]);
  });

  // Breaks: letters of the message are lost or doubled where a link is cut out.
  it('joins back to exactly the text it was given', () => {
    const text = ' a  https://example.org/x \n\t<ann@example.org> é.com \r\n end ';
    expect(linkPieces(text).map((piece) => piece.text).join('')).toBe(text);
    expect(linkPieces('')).toEqual([]);
  });

  // Breaks: a sender's text mail gets a clickable script, file or ftp address.
  it.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'ftp://example.org/x', '//example.org/x', 'vbscript:x'])(
    'never links %s',
    (text) => expect(hrefs(text).filter((href) => !/^https?:|^mailto:/i.test(href))).toEqual([]),
  );

  // Breaks: a mail about code turns every file name into a link to a stranger's site.
  it('does not take a file name for a host, but keeps a written address', () => {
    expect(hrefs('Edit README.md and run.sh')).toEqual([]);
    expect(hrefs('https://notes.md/x and http://run.sh')).toEqual(['https://notes.md/x', 'http://run.sh']);
  });

  // Breaks: a crafted text mail freezes the window while its links are looked for.
  it('does not scan a run longer than a real address, nor a long punycode chain', () => {
    const long = `http://example.org/${'?'.repeat(MAX_LINK_RUN_CHARS)}`;
    expect(linkPieces(`${long} https://example.org/ok`).filter((piece) => piece.href).map((piece) => piece.text)).toEqual(['https://example.org/ok']);
    expect(hrefs(`http://${'xn--a.'.repeat(20)}com`)).toEqual([]);
    expect(hrefs('http://xn--mnchen-3ya.de/')).toEqual(['http://xn--mnchen-3ya.de/']);
  });

  // Breaks: a message cut in many pieces gets the whole allowance for each of them.
  it('stops looking when the message has spent its allowance, and still shows the text', () => {
    const budget = { spent: MAX_LINK_WORK };
    expect(linkPieces('see https://example.org', budget)).toEqual([{ text: 'see https://example.org' }]);
  });
});

describe('plainTextToHtml', () => {
  // Breaks: a text mail in the chat view or on paper is one run-on paragraph.
  it('keeps the lines, whichever line ending the mail used', () => {
    expect(textToInlineHtml('one\ntwo\r\nthree\rfour')).toBe('one<br>two<br>three<br>four');
  });

  // Breaks: text a sender typed becomes live markup inside the app.
  it('escapes everything, inside a link too', () => {
    const html = plainTextToHtml('<img src=x onerror=alert(1)> "&" https://example.org/?q="><script>');
    expect(html).not.toMatch(/<(?!\/?(?:div|a|br)\b)/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="https://example.org/?q="']);
  });

  // Breaks: columns aligned with spaces collapse, or a long address runs off the page.
  it('wraps the text in a block that keeps spaces and breaks a long address', () => {
    expect(plainTextToHtml('a  b')).toBe('<div style="white-space: pre-wrap; overflow-wrap: anywhere">a  b</div>');
  });
});
