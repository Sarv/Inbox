import { escapeHtml } from '@sarvinbox/core/html-escape';
import { plainTextToHtml } from '@sarvinbox/core/plain-text-html';

import { boundedHtml } from '../../utils/bounded-html';
import { dateAndTime } from '../../utils/clock';
import { withLeadingCsp } from '../../utils/email-frame-csp';
import { stripActiveContent } from '../../utils/email-strip';
import { withPlainTags } from '../../utils/plain-tags';
import { remoteImageFactsOf, shouldAutoLoadRemoteImages } from '../../utils/remote-images';

import { hasNoText, htmlBodyOf, NO_TEXT_NOTICE } from './utils';

/** The fields of an email the print view shows. */
export interface PrintableEmail {
  subject?: string | null;
  fromName?: string | null;
  fromAddress?: string | null;
  toAddress?: string | null;
  ccAddress?: string | null;
  /** Unix seconds. */
  date: number;
  rawBody?: string | null;
  cleanBody?: string | null;
  contentType?: string | null;
  bodyEmpty?: boolean | null;
}

/** A message without what it must not have on paper either, and within what a browser can draw. */
function printable(html: string): string {
  const stripped = stripActiveContent(withPlainTags(html, true));
  const bounded = boundedHtml(stripped);
  return bounded === stripped ? stripped : stripActiveContent(bounded);
}

/** What is printed below the header: the message as it was sent, its lines kept. */
function printedBody(email: PrintableEmail): string {
  if (hasNoText(email)) return `<p><em>${NO_TEXT_NOTICE}</em></p>`;
  const html = htmlBodyOf(email);
  return html ? printable(html) : plainTextToHtml(email.rawBody || email.cleanBody || '(no content)');
}

/**
 * The document printed for one email (CASA M-4).
 *
 * Two things it must never do. Fetch anything remote the viewer wouldn't: it
 * carries the same leading CSP as the on-screen frame, so a tracking pixel in
 * the body does not fire just because the user printed — remote images load
 * only when `allowRemoteImages` (the user's auto-load rules for this sender) —
 * and the body loses its scripts, links and nested frames (stripActiveContent),
 * because a DNS-prefetch hint is outside any CSP; its styles print as sent.
 * And let anything but that body become markup: subject, names, addresses and
 * a body that is text are sender-controlled text and are escaped.
 */
export function buildPrintDocument(email: PrintableEmail, allowRemoteImages: boolean): string {
  const text = (value: string | null | undefined) => escapeHtml(value ?? '');
  const subject = text(email.subject || '(no subject)');
  const from = email.fromName ? `${text(email.fromName)} &lt;${text(email.fromAddress)}&gt;` : text(email.fromAddress);
  const date = text(dateAndTime(email.date * 1000));
  const html = `<!DOCTYPE html>
      <html>
      <head>
        <title>Print Email - ${subject}</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 40px; max-width: 800px; margin: 0 auto; }
          .header { border-bottom: 1px solid #e5e7eb; padding-bottom: 20px; margin-bottom: 20px; }
          .subject { font-size: 24px; font-weight: bold; margin-bottom: 16px; }
          .meta { color: #6b7280; font-size: 14px; line-height: 1.6; }
          .meta strong { color: #374151; }
          .body { line-height: 1.6; }
          @media print { body { padding: 20px; } }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="subject">${subject}</div>
          <div class="meta">
            <div><strong>From:</strong> ${from}</div>
            <div><strong>To:</strong> ${text(email.toAddress)}</div>
            ${email.ccAddress ? `<div><strong>Cc:</strong> ${text(email.ccAddress)}</div>` : ''}
            <div><strong>Date:</strong> ${date}</div>
          </div>
        </div>
        <div class="body">${printedBody(email)}</div>
      </body>
      </html>`;
  return withLeadingCsp(html, allowRemoteImages);
}

/**
 * The print document for `email` as the reading pane shows it. Remote images
 * print only if the user's rules auto-load them for this sender on this
 * message's account — its own, else the pane's (a thread row in All Inboxes
 * carries none) — the same decision the on-screen frame makes. Deciding on the
 * active account instead let Print load a pixel the screen blocked.
 */
export function printDocumentFor(
  email: PrintableEmail & { tags?: string | null; authStatus?: string | null; accountId?: string | null },
  paneAccountId: string | null,
): string {
  return buildPrintDocument(email, shouldAutoLoadRemoteImages(remoteImageFactsOf(email, paneAccountId)));
}
