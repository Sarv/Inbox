import { escapeHtml } from '@sarvinbox/core/html-escape';
import { plainTextToHtml } from '@sarvinbox/core/plain-text-html';

import { htmlBodyOf } from '../components/email-detail/utils';

import { dateAndTime } from './clock';
import type { JustSent } from './optimistic-sent';
import { withStoredNames } from './recipient-text';

/** The parts of a message that a reply or a forward quotes. */
export interface QuotedMessage {
  subject: string;
  fromAddress: string;
  fromName: string | null;
  toAddress: string;
  ccAddress?: string | null;
  /** Epoch SECONDS (UTC); rendered in the reader's zone. */
  date: number;
  cleanBody: string | null;
  rawBody: string | null;
  /** 'text' for a mail written as text: its characters are quoted, never read as HTML. */
  contentType?: string | null;
}

const BANNERS = { forward: 'Forwarded Message', original: 'Original Message' };
const bannerOf = (style: keyof typeof BANNERS) => `---------- ${BANNERS[style]} ----------`;

const senderOf = ({ fromName, fromAddress }: QuotedMessage) =>
  (fromName && fromName.toLowerCase() !== fromAddress.toLowerCase() ? `${fromName} <${fromAddress}>` : fromAddress);

/** The line over a quoted answer, as text: for the preview, and escaped for the mail. */
export const answeredLine = (original: Pick<QuotedMessage, 'date' | 'fromName' | 'fromAddress'>): string =>
  `On ${dateAndTime(original.date * 1000)}, ${original.fromName || original.fromAddress} wrote:`;

/** What stands over a quoted message, as text: label and value, in order. */
export function quoteHeader(original: QuotedMessage, style: keyof typeof BANNERS): { banner: string; lines: Array<[label: string, value: string]> } {
  return {
    banner: bannerOf(style),
    lines: [
      ['From', senderOf(original)],
      ['Date', dateAndTime(original.date * 1000)],
      ['Subject', original.subject],
      ...(style === 'forward' ? [['To', original.toAddress] as [string, string]] : []),
      ...(style === 'forward' && original.ccAddress ? [['Cc', original.ccAddress] as [string, string]] : []),
    ],
  };
}

/**
 * The quoted message under a reply or a forward, for the sent mail and for its
 * draft. The one place that writes it: every composer had its own copy, and all
 * of them read a text mail as HTML. Its line breaks went, `<https://…>` went,
 * and what its sender wrote as `<a href=…>` became a real link in the user's own
 * mail. Only the body of an HTML mail is HTML here; the text of a text mail and
 * every name, address and subject are escaped.
 */
function quoteHtml(original: QuotedMessage, headHtml: string): string {
  const html = htmlBodyOf(original);
  return `
<blockquote style="margin: 0 0 0 0.8ex; border-left: 1px solid #ccc; padding-left: 1ex;">
<p style="margin: 0 0 10px 0;">${headHtml}</p>
${html ? `<div>${html}</div>` : plainTextToHtml(original.rawBody || original.cleanBody || '')}
</blockquote>`;
}

function headedQuoteHtml(original: QuotedMessage, style: keyof typeof BANNERS): string {
  const { banner, lines } = quoteHeader(original, style);
  return quoteHtml(original, [
    `<strong>${banner}</strong>`,
    ...lines.map(([label, value]) => `<strong>${label}:</strong> ${escapeHtml(value)}`),
  ].join('<br>\n'));
}

/** The "Forwarded Message" block appended under the user's note. */
export const buildForwardQuoteHtml = (original: QuotedMessage): string => headedQuoteHtml(original, 'forward');

/** The answered message under a reply: headed like a forward in the popup, by one line in the box under a message. */
export const buildReplyQuoteHtml = (original: QuotedMessage, inline = false): string =>
  (inline ? quoteHtml(original, `<strong>${escapeHtml(answeredLine(original))}</strong>`) : headedQuoteHtml(original, 'original'));

/** The forward's own subject: "Fwd: " once, never stacked. */
export function forwardSubject(subject: string): string {
  return subject.startsWith('Fwd:') ? subject : `Fwd: ${subject}`;
}

/** A forward's draft: the user's note, then the message being forwarded, so it is complete when it is reopened from Drafts. */
export const composeForwardDraft = (original: QuotedMessage, noteHtml: string): string => `${noteHtml}${buildForwardQuoteHtml(original)}`;

/**
 * The text of such a draft, cut in two again: the user's note, and the message being
 * forwarded with everything after it ('' when it holds none). The signature goes
 * between them. A forward inside the forwarded message is part of that message.
 */
export function splitForwardDraft(html: string): { note: string; quote: string } {
  const banner = bannerOf('forward');
  if (!html.includes(banner)) return { note: html, quote: '' };
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const quote = [...body.children].find((element) => element.tagName === 'BLOCKQUOTE' && element.textContent.trimStart().startsWith(banner));
  if (!quote) return { note: html, quote: '' };
  const note = body.cloneNode(false) as HTMLElement;
  while (body.firstChild && body.firstChild !== quote) note.append(body.firstChild);
  return { note: note.innerHTML, quote: body.innerHTML };
}

/** Everything the inline forward box needs from the mail being forwarded. */
export interface ForwardSource extends QuotedMessage, JustSent {
  id: string;
  ccAddress: string | null;
  /** With attachmentNames, lets the forward fetch and re-attach the files. */
  hasAttachments?: boolean;
  attachmentNames?: string | null;
  attachmentSizes?: string | null;
  /** Owning account — the forward goes out from (and drafts into) it. */
  accountId?: string;
  /** 'encrypted' keeps the forward encrypted by default. */
  pgpStatus?: 'encrypted' | 'signed' | null;
}

interface ForwardableEmail extends JustSent {
  id: string;
  subject?: string | null;
  fromAddress: string;
  fromName: string | null;
  toAddress?: string | null;
  ccAddress: string | null;
  toNames?: string | null;
  ccNames?: string | null;
  date: number;
  cleanBody: string | null;
  rawBody: string | null;
  contentType?: string | null;
  hasAttachments?: boolean;
  attachmentNames?: string | null;
  attachmentSizes?: string | null;
  accountId?: string;
  pgpStatus?: 'encrypted' | 'signed' | null;
}

/**
 * The one mapping from a mail row to the forward box's input. Each view used to
 * copy the fields by hand, and two of them dropped the attachment fields — so a
 * forward from there silently went out without the original's files.
 */
export function toForwardSource(email: ForwardableEmail): ForwardSource {
  return {
    id: email.id,
    subject: email.subject || '',
    fromAddress: email.fromAddress,
    fromName: email.fromName,
    toAddress: withStoredNames(email.toAddress, email.toNames),
    ccAddress: withStoredNames(email.ccAddress, email.ccNames) || null,
    date: email.date,
    cleanBody: email.cleanBody,
    rawBody: email.rawBody,
    contentType: email.contentType,
    hasAttachments: email.hasAttachments,
    attachmentNames: email.attachmentNames,
    attachmentSizes: email.attachmentSizes,
    accountId: email.accountId,
    pgpStatus: email.pgpStatus,
    ...(email.sentFiles ? { sentFiles: email.sentFiles } : {}),
  };
}
