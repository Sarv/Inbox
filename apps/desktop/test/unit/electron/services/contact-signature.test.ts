// The text a contact's signature is read from.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/accounts-registry', () => ({ readOwnAddressNames: () => new Map() }));

import { isHtmlBody, MAX_CONVERT_CHARS, signatureText } from '../../../../electron/services/contact-signature';

const SIGNED = 'Best regards,\nKarl Kurz\nSales Manager\nKurzwerk GmbH';

describe('signatureText', () => {
  // Breaks: a plain text signature is put on one line, and the contact becomes
  // "Best regards" at "Karl Kurz Sales Manager Kurzwerk GmbH".
  it('keeps the lines of a plain text body', () => {
    expect(signatureText({ raw_body: SIGNED, content_type: 'text' })).toBe(SIGNED);
    expect(signatureText({ raw_body: SIGNED })).toBe(SIGNED);
    // Mail about HTML is plain text too.
    const about = `Use <br> here.\n\n${SIGNED}`;
    expect(signatureText({ raw_body: about, content_type: 'text' })).toBe(about);
  });

  // Breaks: tags and attribute numbers of an HTML body are read as the signature.
  it('converts an HTML body, with its link targets', () => {
    const html = `<p>Best regards,<br>Karl Kurz<br><a href="https://linkedin.com/in/karl">in</a></p>`;
    for (const content_type of ['html', undefined]) {
      expect(signatureText({ raw_body: html, content_type })).toMatch(/^Best regards,\nKarl Kurz\nin \[https:\/\/linkedin\.com\/in\/karl\]$/);
    }
    expect(signatureText({ raw_body: '' })).toBeNull();
  });

  // Breaks: a signature laid out as a table, as Outlook and signature tools write it, is one
  // word from the name to the phone number.
  it('reads a table by its rows and cells', () => {
    const html = '<table><tr><td>Karl Kurz</td></tr><tr><td>Sales Manager</td></tr><tr><td>M:</td><td>+49 170 1234567</td></tr></table>';
    expect(signatureText({ raw_body: html, content_type: 'html' })).toBe('Karl Kurz\nSales Manager\nM: +49 170 1234567');
  });

  it.each([
    // Breaks: a reply that quotes "Karl <karl@…>" counts as HTML when nothing says what it is.
    ['an address in angle brackets', `On Monday Karl Kurz <karl@kurzwerk.test> wrote:\n> Hi\n${SIGNED}`, false],
    ['a comparison', 'a < b and c > d', false],
    ['a page', '<!DOCTYPE html><html lang="de"><body>Hi</body></html>', true],
    ['a fragment', 'Hi<br/>there', true],
    ['only a closing tag in reach', 'Hi</div>', true],
  ])('tells %s from HTML when the message does not say', (_what, raw_body, isHtml) => {
    expect(isHtmlBody({ raw_body })).toBe(isHtml);
  });

  // Breaks: a sender who puts a whole page in the text part shows tags as their title.
  it('knows a text part that is really a page', () => {
    expect(isHtmlBody({ raw_body: ' <html><body>Hi</body></html>', content_type: 'text' })).toBe(true);
    expect(isHtmlBody({ raw_body: null, content_type: 'text' })).toBe(false);
  });

  // Breaks: a very long plain text body loses the signature at its end or the
  // one above the quoted text.
  it('keeps both ends of a long plain text body', () => {
    const long = `${SIGNED}\n${'x'.repeat(MAX_CONVERT_CHARS * 2)}\nThanks,\nLisa Lang`;
    const text = signatureText({ raw_body: long, content_type: 'text' })!;
    expect(text.startsWith(SIGNED)).toBe(true);
    expect(text.endsWith('Thanks,\nLisa Lang')).toBe(true);
    expect(text.length).toBeLessThan(MAX_CONVERT_CHARS + 10);
  });
});
