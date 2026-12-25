// @vitest-environment happy-dom
import { mailTextPart } from '@sarvinbox/core/html-text';
import { describe, expect, it } from 'vitest';

import { setSystemClock } from '../../../../src/utils/clock';
import {
  answeredLine,
  buildForwardQuoteHtml,
  buildReplyQuoteHtml,
  composeForwardDraft,
  forwardSubject,
  splitForwardDraft,
  toForwardSource,
} from '../../../../src/utils/forward-quote';

// What breaks if this suite goes red: a forward goes out (or is drafted)
// without the message it forwards, or a forward draft reopened from Drafts is
// just the note with nothing under it.

const original = {
  subject: 'Quarterly numbers',
  fromAddress: 'ceo@x.com',
  fromName: 'The CEO',
  toAddress: 'team@x.com',
  date: 1_700_000_000,
  cleanBody: 'line one\n\nline three',
  rawBody: null,
};

/** What a reader sees of it, line by line. */
const textOf = (html: string) => mailTextPart(html).replace(/^> ?/gm, '');

describe('buildForwardQuoteHtml', () => {
  // Breaks: the recipient can't tell who wrote the forwarded mail, or when.
  it('carries the original header and body', () => {
    const html = buildForwardQuoteHtml(original);
    expect(html).toContain('---------- Forwarded Message ----------');
    // With the address: the name alone does not say who to write to.
    expect(html).toContain('<strong>From:</strong> The CEO &lt;ceo@x.com&gt;');
    expect(html).toContain('<strong>Subject:</strong> Quarterly numbers');
    expect(html).toContain('<strong>To:</strong> team@x.com');
    expect(html).not.toContain('Cc:');
    expect(buildForwardQuoteHtml({ ...original, ccAddress: 'finance@x.com' })).toContain('<strong>Cc:</strong> finance@x.com');
    expect(textOf(html)).toContain('line one\n\nline three');
  });

  // Breaks: a computer on 24 hours sends its user's answers out with "11/15/2023, 3:43:20 AM" over the quote (LT-019).
  it('writes the date with the clock of the computer, without seconds', () => {
    try {
      setSystemClock({ hourCycle: 'h23', language: 'en-GB' });
      expect(buildForwardQuoteHtml(original)).toMatch(/<strong>Date:<\/strong> 1[45] Nov 2023, \d{2}:\d{2}<br>/);
      expect(answeredLine(original)).toMatch(/^On 1[45] Nov 2023, \d{2}:\d{2}, The CEO wrote:$/);
      setSystemClock({ hourCycle: 'h12', language: 'en-US' });
      expect(answeredLine(original)).toMatch(/^On Nov 1[45], 2023, \d{1,2}:\d{2} [AP]M, The CEO wrote:$/);
    } finally {
      setSystemClock({ hourCycle: 'h12' });
    }
  });

  // Breaks: a formatted (HTML) original would be flattened to its text.
  it('prefers the original HTML body, and falls back to the address with no name', () => {
    const html = buildForwardQuoteHtml({ ...original, fromName: null, rawBody: '<table>t</table>' });
    expect(html).toContain('<div><table>t</table></div>');
    expect(html).toContain('<strong>From:</strong> ceo@x.com');
  });

  // Breaks: an original with no body at all would throw.
  it('tolerates an original with no body', () => {
    expect(textOf(buildForwardQuoteHtml({ ...original, cleanBody: null })).trim().endsWith('team@x.com')).toBe(true);
  });
});

describe('quoting a mail written as text', () => {
  const text = {
    ...original,
    contentType: 'text',
    fromName: 'Mallory <img src=x>',
    subject: '<b>Sale</b>',
    rawBody: 'Hello,\n\n  indented\nSee <https://example.test/a?b=1&c=2>\n<a href="https://evil.example">your bank</a>\n<script>alert(1)</script>',
    cleanBody: 'Hello',
  };

  // Breaks (W4): the text of such a mail is read as HTML. Its lines run together,
  // `<https://…>` is gone, and what its sender typed as a tag becomes a real link
  // in the user's own mail.
  it.each([['forward', buildForwardQuoteHtml(text)], ['reply in the popup', buildReplyQuoteHtml(text)], ['reply under the message', buildReplyQuoteHtml(text, true)]])('keeps its lines and characters in a %s', (_name, html) => {
    const { body } = new DOMParser().parseFromString(html, 'text/html');
    expect(textOf(html)).toContain('Hello,\n\n');
    expect(body.textContent).toContain('See <https://example.test/a?b=1&c=2>');
    expect(body.textContent).toContain('<a href="https://evil.example">your bank</a>');
    expect(body.textContent).toContain('<script>alert(1)</script>');
    expect([...body.querySelectorAll('a')].some((link) => link.textContent === 'your bank')).toBe(false);
    expect(body.querySelector('script, img, b')).toBeNull();
  });

  // Breaks: the quote of an HTML mail becomes its source code.
  it('keeps an HTML mail as HTML in a reply', () => {
    const html = buildReplyQuoteHtml({ ...original, contentType: 'html', rawBody: '<p>Dear <b>team</b></p>' }, true);
    expect(html).toContain('<div><p>Dear <b>team</b></p></div>');
    expect(html).toMatch(/<strong>On .*, The CEO wrote:<\/strong>/);
  });
});

describe('forwardSubject', () => {
  // Breaks: forwarding a forward stacks "Fwd: Fwd: …".
  it('adds "Fwd: " exactly once', () => {
    expect(forwardSubject('Hi')).toBe('Fwd: Hi');
    expect(forwardSubject('Fwd: Hi')).toBe('Fwd: Hi');
  });
});

describe('composeForwardDraft', () => {
  // Breaks: a forward draft reopened from Drafts is only the note.
  it('puts the forwarded message under the note', () => {
    const draft = composeForwardDraft(original, '<p>FYI</p>');
    expect(draft.startsWith('<p>FYI</p>')).toBe(true);
    expect(draft).toContain('Forwarded Message');
  });
});

describe('toForwardSource', () => {
  const row = {
    id: 'e1', subject: 'Invoice', fromAddress: 'a@x.com', fromName: 'A', toAddress: 'me@x.com',
    ccAddress: 'c@x.com', date: 1_700_000_000, cleanBody: 'hi', rawBody: '<p>hi</p>',
    hasAttachments: true, attachmentNames: '["invoice.pdf"]', accountId: 'acc-2',
  };

  // Regression: the message view and thread list dropped these, so forwards from there lost the original's files.
  it('carries the attachment fields through', () => {
    const source = toForwardSource(row);
    expect(source.hasAttachments).toBe(true);
    expect(source.attachmentNames).toBe('["invoice.pdf"]');
  });

  // Regression: without the owning account the forward sends from (and drafts into) the active account.
  it('carries the owning account through', () => {
    expect(toForwardSource(row).accountId).toBe('acc-2');
  });

  // Breaks: forwarding an encrypted message defaults to sending it on in the clear.
  it('carries the OpenPGP status through', () => {
    expect(toForwardSource({ ...row, pgpStatus: 'encrypted' }).pgpStatus).toBe('encrypted');
  });

  // Breaks (W27): the header of a forward names nobody, only addresses.
  it('names the people the message went to', () => {
    expect(toForwardSource({ ...row, toNames: 'Me', ccNames: 'Lee' })).toMatchObject({ toAddress: 'Me <me@x.com>', ccAddress: 'Lee <c@x.com>' });
    expect(toForwardSource({ ...row, ccAddress: null }).ccAddress).toBeNull();
  });

  // Regression: a null subject / To rendered as "Fwd: null" and "To: null" in the quote.
  it('turns a missing subject and To into empty strings', () => {
    const source = toForwardSource({ ...row, subject: null, toAddress: null });
    expect(source.subject).toBe('');
    expect(source.toAddress).toBe('');
  });

  // Regression: a mail without attachments must not start a fetch of files that don't exist.
  it('keeps a no-attachment mail marked as such', () => {
    const source = toForwardSource({ ...row, hasAttachments: false, attachmentNames: null });
    expect(source.hasAttachments).toBe(false);
    expect(source.attachmentNames).toBeNull();
  });
});

// Breaks (LT-065): a forward finished from Drafts has the signature under the whole
// forwarded message, where nobody reads it, or loses a part of itself.
describe('splitForwardDraft', () => {
  const NOTE = '<p>Please see below.</p><blockquote><p>my own quote</p></blockquote>';

  it('cuts a forward draft between the note and the message', () => {
    const draft = composeForwardDraft({ ...original, rawBody: '<p>Sale</p></div></blockquote><p>All chairs</p>' }, NOTE);
    const { note, quote } = splitForwardDraft(draft);
    expect(note.trim()).toBe(NOTE);
    expect(quote).toMatch(/^<blockquote[^>]*>\s*<p[^>]*><strong>-+ Forwarded Message -+<\/strong>/);
    // Its own HTML closed the quote early: what follows is still that message.
    expect(textOf(quote)).toContain('All chairs');
  });

  // The forwarded message was a forward itself.
  it('cuts at the outer one of two', () => {
    const inner = composeForwardDraft(original, '<p>inner note</p>');
    const { note, quote } = splitForwardDraft(composeForwardDraft({ ...original, rawBody: inner }, '<p>outer</p>'));
    expect(note.trim()).toBe('<p>outer</p>');
    expect(quote).toContain('inner note');
  });

  it('leaves everything else in one piece', () => {
    const banner = '---------- Forwarded Message ----------';
    for (const html of ['', NOTE, `<p>${banner}</p>`, `<blockquote><p>He wrote ${banner}</p></blockquote>`]) {
      expect(splitForwardDraft(html)).toEqual({ note: html, quote: '' });
    }
  });
});
