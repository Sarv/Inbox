import { plainTextToHtml } from '@sarvinbox/core/plain-text-html';
import { describe, expect, it, vi } from 'vitest';

import { buildPrintDocument, printDocumentFor } from '../../../../../src/components/email-detail/print-document';
import { setSystemClock } from '../../../../../src/utils/clock';
import { emailFrameCsp } from '../../../../../src/utils/email-frame-csp';

// The user's auto-load rules, reduced to one fact: this sender's images are
// allowed on account A only. The real rules read stores; the question here is
// only WHICH account print asks them about.
vi.mock('../../../../../src/utils/remote-images', () => ({
  remoteImageFactsOf: (email: { accountId?: string | null }, pane?: string | null) => ({ accountId: email.accountId ?? pane ?? null }),
  shouldAutoLoadRemoteImages: (facts: { accountId: string | null } | null) => facts?.accountId === 'acct-A',
}));

// Printing an email (CASA M-4). What breaks if this fails: printing fires the
// tracking pixel the viewer blocked, or a crafted subject/sender becomes markup
// in the print document.

const email = {
  subject: 'Invoice <img src="https://tracker.example/s.gif">',
  fromName: 'Eve "<b>"',
  fromAddress: 'eve@example.com',
  toAddress: 'me@example.com',
  ccAddress: 'boss@example.com',
  date: 1_700_000_000,
  rawBody: '<p>Body <img src="https://tracker.example/b.gif"></p>',
};

describe('buildPrintDocument', () => {
  it('carries the email policy before the document content, blocking remote images by default', () => {
    const doc = buildPrintDocument(email, false);
    expect(doc.startsWith(`<!DOCTYPE html>${emailFrameCsp(false)}`)).toBe(true);
  });

  // Breaks: a mail that no browser can draw is drawn for paper, which freezes
  // the window on "Print"; or a tag that was swept out is back on paper.
  it('prints a mail within what a browser can draw', () => {
    const hostile = `<p title="<link rel=dns-prefetch href=//t.example>">y</p>${'<div>x'.repeat(2_000)}`;
    const doc = buildPrintDocument({ ...email, rawBody: hostile }, false);
    let [open, deepest] = [0, 0];
    for (const [tag] of doc.matchAll(/<\/?div\b/g)) {
      open += tag.startsWith('</') ? -1 : 1;
      deepest = Math.max(deepest, open);
    }
    expect(open).toBe(0);
    expect(deepest).toBeGreaterThan(100);
    expect(deepest).toBeLessThanOrEqual(200);
    expect(doc.match(/x/g)?.length).toBeGreaterThanOrEqual(2_000);
    expect(doc).not.toContain('<link');
  });

  // Follows the user's image rules for this sender.
  it('allows remote images only when the caller says the rules allow them', () => {
    expect(buildPrintDocument(email, true)).toContain(emailFrameCsp(true));
  });

  // Breaks: header text turns into markup (here, a second tracking pixel).
  it('escapes subject, sender and recipients; only the body is HTML', () => {
    const doc = buildPrintDocument(email, false);
    expect(doc).toContain('Invoice &lt;img src=&quot;https://tracker.example/s.gif&quot;&gt;');
    expect(doc).not.toContain('<img src="https://tracker.example/s.gif">');
    expect(doc).toContain('Eve &quot;&lt;b&gt;&quot; &lt;eve@example.com&gt;');
    expect(doc).toContain('<strong>Cc:</strong> boss@example.com');
    expect(doc).toContain('<p>Body <img src="https://tracker.example/b.gif"></p>');
  });

  // Breaks: the paper says "11/15/2023, 3:43:20 AM" on a computer that writes 15 Nov 2023, 03:43 (LT-019).
  it('writes the date with the clock of the computer', () => {
    try {
      setSystemClock({ hourCycle: 'h23', language: 'en-GB' });
      expect(buildPrintDocument(email, false)).toMatch(/<strong>Date:<\/strong> 1[45] Nov 2023, \d{2}:\d{2}<\/div>/);
    } finally {
      setSystemClock({ hourCycle: 'h12' });
    }
  });

  // Changed deliberately (dns-prefetch leak): the plain-text fallback is now
  // escaped and kept in its line breaks — it was inserted as HTML, unstripped.
  it('falls back sensibly for missing fields', () => {
    const doc = buildPrintDocument({ date: 0, cleanBody: 'plain' }, false);
    expect(doc).toContain('(no subject)');
    expect(doc).toContain(`<div class="body">${plainTextToHtml('plain')}</div>`);
    expect(doc).not.toContain('Cc:');
  });

  // Breaks: a text message prints as one run-on paragraph, and what stands
  // between < and > in it (an address) is missing from the paper.
  it('prints a text message with its lines, as text', () => {
    const doc = buildPrintDocument({ ...email, contentType: 'text', rawBody: 'Ann <ann@example.org>\n<b>2</b> tickets', cleanBody: 'x' }, false);
    expect(doc).toContain('&lt;<a href="mailto:ann@example.org">ann@example.org</a>&gt;<br>&lt;b&gt;2&lt;/b&gt; tickets');
  });

  // Breaks: a scan sent without a word prints an empty page, or its source.
  it('prints that a message has no text', () => {
    expect(buildPrintDocument({ ...email, contentType: 'text', rawBody: '\n', cleanBody: '', bodyEmpty: true }, false)).toContain('This message has no text');
  });
});

describe('printDocumentFor', () => {
  // In All Inboxes a thread row carries no accountId: the pane knows which
  // account it was read from, and the on-screen frame decides with that.
  // Breaks: print decides with the ACTIVE account instead, and prints (fires)
  // the pixel the screen blocked — or drops images the screen shows.
  it('decides remote images with the message account, else the pane account — as the screen does', () => {
    expect(printDocumentFor(email, 'acct-A')).toContain(emailFrameCsp(true));
    expect(printDocumentFor(email, 'acct-B')).toContain(emailFrameCsp(false));
    expect(printDocumentFor({ ...email, accountId: 'acct-A' }, 'acct-B')).toContain(emailFrameCsp(true));
    expect(printDocumentFor({ ...email, accountId: 'acct-B' }, 'acct-A')).toContain(emailFrameCsp(false));
  });
});
