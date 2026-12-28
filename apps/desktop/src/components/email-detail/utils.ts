import { parseAttachmentNames } from '@sarvinbox/core/attachment-kind';
import { hasNothingToRead } from '@sarvinbox/core/empty-body';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { hasVisibleContent, hideSignatures, signatureElements } from '@sarvinbox/core/signature-hiding';
import { format, differenceInCalendarDays, differenceInMinutes, isToday } from 'date-fns';
import {
  FileText,
  FileImage,
  FileSpreadsheet,
  FileArchive,
  File,
  FileVideo,
  FileAudio,
  FileCode,
} from 'lucide-react';
import * as React from 'react';

import { clockPattern } from '../../utils/clock';
import { createMessageMemo } from '../../utils/message-memo';
import { openMessages } from '../../utils/open-messages';

import { withoutQuotedText, withoutTextSignature } from './plain-text-quotes';

const log = createLogger('EmailDetail');

/**
 * Whether a message is known to carry an invitation: its calendar part was
 * stored with its body, or was never looked for while the message names a
 * calendar file. For the messages behind the first one, where asking the server
 * about every message of a long conversation would be one download each.
 */
export function carriesInvitation(email: { calendarIcs?: string | null; attachmentNames?: string | null }): boolean {
  if (email.calendarIcs != null) return email.calendarIcs !== '';
  return parseAttachmentNames(email.attachmentNames).some((name) => /\.ics$/i.test(name));
}

// Get file icon based on extension
export function getFileIcon(filename: string) {
  const ext = filename.split('.').pop()?.toLowerCase() || '';

  const iconMap: Record<string, React.ReactNode> = {
    // Documents
    pdf: React.createElement(FileText, { className: 'h-8 w-8 text-red-500' }),
    doc: React.createElement(FileText, { className: 'h-8 w-8 text-blue-500' }),
    docx: React.createElement(FileText, { className: 'h-8 w-8 text-blue-500' }),
    txt: React.createElement(FileText, { className: 'h-8 w-8 text-gray-500' }),
    rtf: React.createElement(FileText, { className: 'h-8 w-8 text-gray-500' }),
    // Spreadsheets
    xls: React.createElement(FileSpreadsheet, { className: 'h-8 w-8 text-green-600' }),
    xlsx: React.createElement(FileSpreadsheet, { className: 'h-8 w-8 text-green-600' }),
    csv: React.createElement(FileSpreadsheet, { className: 'h-8 w-8 text-green-600' }),
    // Images
    jpg: React.createElement(FileImage, { className: 'h-8 w-8 text-purple-500' }),
    jpeg: React.createElement(FileImage, { className: 'h-8 w-8 text-purple-500' }),
    png: React.createElement(FileImage, { className: 'h-8 w-8 text-purple-500' }),
    gif: React.createElement(FileImage, { className: 'h-8 w-8 text-purple-500' }),
    svg: React.createElement(FileImage, { className: 'h-8 w-8 text-purple-500' }),
    webp: React.createElement(FileImage, { className: 'h-8 w-8 text-purple-500' }),
    // Archives
    zip: React.createElement(FileArchive, { className: 'h-8 w-8 text-yellow-600' }),
    rar: React.createElement(FileArchive, { className: 'h-8 w-8 text-yellow-600' }),
    '7z': React.createElement(FileArchive, { className: 'h-8 w-8 text-yellow-600' }),
    tar: React.createElement(FileArchive, { className: 'h-8 w-8 text-yellow-600' }),
    gz: React.createElement(FileArchive, { className: 'h-8 w-8 text-yellow-600' }),
    // Video
    mp4: React.createElement(FileVideo, { className: 'h-8 w-8 text-pink-500' }),
    avi: React.createElement(FileVideo, { className: 'h-8 w-8 text-pink-500' }),
    mov: React.createElement(FileVideo, { className: 'h-8 w-8 text-pink-500' }),
    mkv: React.createElement(FileVideo, { className: 'h-8 w-8 text-pink-500' }),
    // Audio
    mp3: React.createElement(FileAudio, { className: 'h-8 w-8 text-orange-500' }),
    wav: React.createElement(FileAudio, { className: 'h-8 w-8 text-orange-500' }),
    ogg: React.createElement(FileAudio, { className: 'h-8 w-8 text-orange-500' }),
    // Code
    js: React.createElement(FileCode, { className: 'h-8 w-8 text-yellow-500' }),
    ts: React.createElement(FileCode, { className: 'h-8 w-8 text-blue-500' }),
    html: React.createElement(FileCode, { className: 'h-8 w-8 text-orange-500' }),
    css: React.createElement(FileCode, { className: 'h-8 w-8 text-blue-400' }),
    json: React.createElement(FileCode, { className: 'h-8 w-8 text-gray-500' }),
  };

  return iconMap[ext] || React.createElement(File, { className: 'h-8 w-8 text-muted-foreground' });
}

// The attachment allow-list lives in core (`utils/attachment-kind.ts`) so the
// `sarv-attachment://` handler in the main process and this renderer classify a
// file identically. Re-exported here because the components in this folder have
// always imported it from `./utils`.
export { isPreviewableAttachment } from '@sarvinbox/core/attachment-kind';

// Get file type label
export function getFileType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  const typeMap: Record<string, string> = {
    pdf: 'PDF',
    doc: 'Word',
    docx: 'Word',
    xls: 'Excel',
    xlsx: 'Excel',
    csv: 'CSV',
    jpg: 'Image',
    jpeg: 'Image',
    png: 'Image',
    gif: 'Image',
    zip: 'Archive',
    rar: 'Archive',
    mp4: 'Video',
    mp3: 'Audio',
  };
  return typeMap[ext] || ext.toUpperCase();
}

// Reply-attribution lines ("On <date>, <name> wrote:", "-----Original Message-----").
// NOTE the required "On " prefix / dashes: a bare "Sohum Jadeja wrote:" (as some
// notification services emit before the ACTUAL message) is deliberately NOT a
// match — otherwise the real content gets hidden as a "quote".
const REPLY_ATTRIBUTION_RE = /^(On\b[\s\S]{0,400}\bwrote:|[-_]{2,}\s*Original Message\s*[-_]{2,}|Begin forwarded message:)\s*$/i;
// Outlook desktop's forwarded/reply header block starts with these field labels.
const OUTLOOK_HEADER_RE = /^From:\s.+[\s\S]{0,300}\b(Sent|Date):\s/i;

/**
 * Remove a boundary node and everything AFTER it in document order, while
 * preserving every ancestor and all content that comes BEFORE it. (Deleting the
 * ancestors outright would also drop the pre-quote content nested alongside the
 * quote — the classic "half the email vanished" bug.)
 */
function removeFromNodeOnward(node: Node, root: Node): void {
  let cur: Node | null = node;
  while (cur && cur !== root && cur.parentNode) {
    let sib = cur.nextSibling;
    while (sib) {
      const next = sib.nextSibling;
      sib.parentNode?.removeChild(sib);
      sib = next;
    }
    cur = cur.parentNode;
  }
  node.parentNode?.removeChild(node);
}

/** Elements that hold one quote and nothing after it. */
const QUOTE_CONTAINERS =
  '.gmail_quote, blockquote[type="cite" i], #mail-editor-reference-message-container, [name="messageReplySection"]';

/** Quotes taken out one by one; past this many, everything from the next one on goes. */
const MAX_QUOTES = 200;
/** Blank text nodes to step over between an introduction and its quote. */
const MAX_BLANKS = 20;

/** The "On … wrote:" standing right before `quote`, as the largest element that holds nothing else. */
function attributionBefore(quote: Element, doc: Document): Element | null {
  const texts = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  texts.currentNode = quote;
  let before = texts.previousNode();
  for (let blanks = 0; before && !before.textContent?.trim(); blanks += 1) {
    if (blanks === MAX_BLANKS) return null;
    before = texts.previousNode();
  }
  let found: Element | null = null;
  for (let el = before?.parentElement ?? null; el && el !== doc.body && !el.contains(quote); el = el.parentElement) {
    const text = (el.textContent || '').trim();
    if (text.length > 420) break;
    if (REPLY_ATTRIBUTION_RE.test(text)) found = el;
  }
  return found;
}

/**
 * Take one quote out, with the line that introduces it. Gmail keeps answers
 * written between the quoted parts INSIDE its `gmail_quote` box, beside the
 * blockquotes: then only the blockquotes go and the answers stay.
 */
function removeQuote(quote: Element, doc: Document): void {
  if (!doc.body.contains(quote)) return; // stood inside one already taken out
  // A forwarded message sits in the same box, but there all of it is the quote.
  if (quote.tagName !== 'BLOCKQUOTE' && !/^\s*-{3,}/.test(quote.textContent || '')) {
    const quoted = Array.from(quote.children).filter((child) => child.tagName === 'BLOCKQUOTE');
    if (quoted.length > 0) {
      quote.querySelector(':scope > .gmail_attr')?.remove();
      const introduction = attributionBefore(quoted[0]!, doc);
      if (introduction && introduction !== quote && quote.contains(introduction)) introduction.remove();
      for (const part of quoted) part.remove();
      const left = (quote.textContent || '').trim();
      if (left !== '' && !REPLY_ATTRIBUTION_RE.test(left)) {
        // What is left is the answer: no longer a quote to whoever looks next.
        for (const mark of ['class', 'id', 'name']) quote.removeAttribute(mark);
        return;
      }
    }
  }
  attributionBefore(quote, doc)?.remove();
  quote.remove();
}

/**
 * Locate the FIRST genuine reply/forward quote boundary in the document.
 * Only structural reply markers (Gmail's `.gmail_quote`, Apple's
 * `blockquote[type="cite"]`, Outlook's reply containers) and real attribution
 * lines count — a plain styled `<blockquote>` used to present content (e.g. a
 * notification quoting a task comment) is intentionally left alone.
 */
function findQuoteBoundary(doc: Document): Element | null {
  const candidates: Element[] = [];

  // Structural, unambiguous reply/forward containers.
  const structural = doc.body.querySelector(
    '.gmail_quote, blockquote[type="cite" i], #appendonsend, #divRplyFwdMsg, #mail-editor-reference-message-container, [name="messageReplySection"]',
  );
  if (structural) candidates.push(structural);

  // Text-attribution boundaries + Outlook desktop's border-top separator.
  const blocks = doc.body.querySelectorAll('div, p, blockquote, span, hr, table');
  for (const el of Array.from(blocks)) {
    const text = (el.textContent || '').trim();
    if (text.length > 0 && text.length <= 420 && REPLY_ATTRIBUTION_RE.test(text)) {
      candidates.push(el);
      break; // earliest in this scan is enough; ranked against structural below
    }
    if (OUTLOOK_HEADER_RE.test(text) && text.length <= 600) {
      candidates.push(el);
      break;
    }
  }

  if (candidates.length === 0) return null;
  // Pick the earliest in document order so we don't strip content that precedes
  // the true quote.
  return candidates.reduce((earliest, el) =>
    earliest.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING ? el : earliest,
  );
}

export function stripQuotedContent(body: string | null, isHtml: boolean): { newContent: string; hasQuoted: boolean } {
  if (!body) return { newContent: '', hasQuoted: false };

  if (isHtml) {
    // Prefer real DOM parsing (renderer) over regex — HTML quote structure is
    // nested and regex "from marker to end of string" both over-matches (hides
    // content blockquotes) and can slice mid-tag. Fall back to a conservative
    // regex only where DOMParser is unavailable (tests / SSR).
    if (typeof DOMParser === 'undefined') {
      const conservative = [
        /<div class="gmail_quote"[\s\S]*$/i,
        /<div id="appendonsend"[\s\S]*$/i,
        /<blockquote[^>]*type=["']?cite["']?[\s\S]*$/i,
      ];
      let result = body;
      let hasQuoted = false;
      for (const p of conservative) {
        if (p.test(result)) { result = result.replace(p, ''); hasQuoted = true; }
      }
      return { newContent: result.trim(), hasQuoted };
    }

    let doc: Document;
    try {
      doc = new DOMParser().parseFromString(body, 'text/html');
    } catch {
      return { newContent: body, hasQuoted: false };
    }
    if (!findQuoteBoundary(doc)) return { newContent: body, hasQuoted: false };
    // First the quotes that end somewhere, so that an answer written below or
    // between them stays; then the marks after which everything is older mail.
    for (const quote of Array.from(doc.body.querySelectorAll(QUOTE_CONTAINERS)).slice(0, MAX_QUOTES)) removeQuote(quote, doc);
    const boundary = findQuoteBoundary(doc);
    if (boundary) removeFromNodeOnward(boundary, doc.body);
    // A mail forwarded without a word (or with only a signature) is its quote.
    if (!hasVisibleContent(doc.body, signatureElements(doc.body))) return { newContent: body, hasQuoted: false };
    return { newContent: doc.body.innerHTML.trim(), hasQuoted: true };
  }
  return withoutQuotedText(body);
}

/** Whether a saved draft has the message it answers in it, as the drafts of other mail apps do. */
export function quotesMessage(html: string): boolean {
  return findQuoteBoundary(new DOMParser().parseFromString(html, 'text/html')) !== null;
}

/**
 * Such a draft, cut where the quoted message begins, for the signature to stand
 * under the user's own words. Written below or between the quoted lines, or in
 * one block with them, all of it is `note`, and the signature comes last.
 */
export function splitQuotedDraft(html: string): { note: string; quote: string } {
  const whole = { note: html, quote: '' };
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const { body } = doc;
  let start = findQuoteBoundary(doc);
  while (start?.parentElement && start.parentElement !== body) start = start.parentElement;
  if (!start) return whole;
  // The line that names the sender and the date, in whatever language it is.
  const named = start.previousElementSibling;
  if (named && /\d[^\n]*:$/.test(named.textContent.trim())) start = named;
  const note = body.cloneNode(false) as HTMLElement;
  while (body.firstChild && body.firstChild !== start) note.append(body.firstChild);
  const quotes = [...body.children].findIndex((element) => element.tagName === 'BLOCKQUOTE');
  const answersBelow = quotes >= 0 && [...body.children].slice(quotes).some((element) => element.tagName !== 'BLOCKQUOTE' && element.textContent.trim() !== '');
  return !note.textContent.trim() || answersBelow ? whole : { note: note.innerHTML, quote: body.innerHTML };
}

/**
 * The body without its signatures, for the reader's "Show signature" button.
 * What counts as one, and when none is hidden, is core's `hideSignatures`: a
 * mail whose whole text sits in a signature element stays as it is.
 */
export function stripSignatureFromHtml(body: string): { newContent: string; hasSignature: boolean } {
  if (!body) return { newContent: '', hasSignature: false };
  try {
    const doc = new DOMParser().parseFromString(body, 'text/html');
    if (hideSignatures(doc.body)) return { newContent: doc.body.innerHTML, hasSignature: true };
  } catch (error) {
    log.error('failed to strip signatures', errorDiagnostic(error));
  }
  return { newContent: body, hasSignature: false };
}

/**
 * How many messages' stripped bodies are kept. Fewer than the other message
 * memos: a stripped body is a new string, not one the store already holds.
 * The open thread's are kept whatever their number (open-messages.ts).
 */
const STRIP_MEMO_CAPACITY = 200;

/**
 * A strip as a memo keeps it: `newContent` only when the strip changed the
 * body, else null, read back as the body the caller asks with. Kept as the
 * body itself, an entry would hold on to the copy it was first computed from
 * after a re-fetch had replaced it with an equal one.
 */
interface StripMemo<R> {
  newContent: string | null;
  result: Omit<R, 'newContent'>;
}

function stripMemo<R extends { newContent: string }>(body: string, stripped: R): StripMemo<R> {
  const { newContent, ...result } = stripped;
  return { newContent: newContent === body ? null : newContent, result };
}

function readStripMemo<R extends { newContent: string }>(body: string, memo: StripMemo<R>): R {
  return { ...memo.result, newContent: memo.newContent ?? body } as R;
}

/** The characters a strip keeps alive: the body asked about, and a stripped copy when it made one. */
function stripWeight(body: string | null, memo: StripMemo<{ newContent: string }>): number {
  return (body?.length ?? 0) + (memo.newContent?.length ?? 0);
}

const quoteStrips = createMessageMemo<
  { body: string | null; isHtml: boolean },
  StripMemo<ReturnType<typeof stripQuotedContent>>
>({
  same: (a, b) => a.body === b.body && a.isHtml === b.isHtml,
  weight: (input, memo) => stripWeight(input.body, memo),
  capacity: STRIP_MEMO_CAPACITY,
  pins: openMessages,
});

/**
 * {@link stripQuotedContent} for one stored message, done once per body.
 *
 * The thread list strips every expanded reply while it renders, and it renders
 * again whenever anything in the thread changes — each body that lands, each
 * spinner that starts or stops. An unread thread opens with every reply
 * expanded, and in a long reply chain each of those bodies carries the whole
 * conversation, so re-parsing them all on every render held the reader for
 * seconds. The strip depends on the body alone; a body that changes is a miss.
 */
export function stripQuotedContentOf(
  emailId: string,
  body: string | null,
  isHtml: boolean,
): ReturnType<typeof stripQuotedContent> {
  const memo = quoteStrips.get(emailId, { body, isHtml }, (input) =>
    stripMemo(input.body ?? '', stripQuotedContent(input.body, input.isHtml)));
  return readStripMemo(body ?? '', memo);
}

const signatureStrips = createMessageMemo<string, StripMemo<ReturnType<typeof stripSignatureFromHtml>>>({
  same: (a, b) => a === b,
  weight: stripWeight,
  capacity: STRIP_MEMO_CAPACITY,
  pins: openMessages,
});

/**
 * {@link stripSignatureFromHtml} for one stored message, done once per body —
 * for the same reason as {@link stripQuotedContentOf}. A message can ask with
 * two bodies (with and without its quoted history); both are kept.
 */
export function stripSignatureFromHtmlOf(
  emailId: string,
  body: string,
): ReturnType<typeof stripSignatureFromHtml> {
  return readStripMemo(body, signatureStrips.get(emailId, body, (input) => stripMemo(input, stripSignatureFromHtml(input))));
}

/** A stored message's body without its signature, HTML or plain text ({@link withoutTextSignature}), once per body. */
export function stripSignatureOf(emailId: string, body: string, isHtml: boolean): ReturnType<typeof stripSignatureFromHtml> {
  if (isHtml) return stripSignatureFromHtmlOf(emailId, body);
  return readStripMemo(body, signatureStrips.get(emailId, body, (input) => stripMemo(input, withoutTextSignature(input))));
}

/**
 * When a message was sent, for the head of its card.
 * - Within a day: "4:05 PM (7 min ago)", "10:59 PM yesterday (3 hr ago)"
 * - Within 30 days: "Jan 5, 4:05 PM (3 days ago)"
 * - Older, or in the future (a wrong clock): "Dec 10, 2024"
 */
export function formatRelativeDate(timestamp: number): string {
  const { when, ago } = relativeDateParts(timestamp);
  return ago ? `${when} (${ago})` : when;
}

/** The two halves of {@link formatRelativeDate}: a narrow head shows only `when`. */
export function relativeDateParts(timestamp: number): { when: string; ago?: string } {
  const date = new Date(timestamp * 1000);
  const now = new Date();
  const minutes = differenceInMinutes(now, date);

  if (minutes < 24 * 60 && (isToday(date) || minutes >= 0)) {
    const hours = Math.floor(minutes / 60);
    const ago = minutes < 1 ? 'just now'
      : [hours > 0 && `${hours} hr`, minutes % 60 > 0 && `${minutes % 60} min`, 'ago'].filter(Boolean).join(' ');
    return { when: `${format(date, clockPattern())}${isToday(date) ? '' : ' yesterday'}`, ago };
  }
  const days = differenceInCalendarDays(now, date);
  if (days > 0 && days <= 30) return { when: format(date, `MMM d, ${clockPattern()}`), ago: `${days} day${days === 1 ? '' : 's'} ago` };
  return { when: format(date, 'MMM d, yyyy') };
}

/** The whole date: "Thursday, December 24, 2026 at 4:05 PM". */
export const formatFullDate = (timestamp: number): string =>
  format(new Date(timestamp * 1000), `EEEE, MMMM d, yyyy 'at' ${clockPattern()}`);

/**
 * A message as a listener hears it named: who sent it, and when.
 *
 * For the accessible name of a control cluster repeated on every message (a
 * chat bubble's reply icons, its star and menu). Each carries identically named
 * buttons, so without this, tabbing through a chat is a run of "Reply", "Reply
 * all", "Forward" with nothing to say which message each one answers. An
 * absolute time, unlike formatRelativeDate: a name must not change while it is
 * being read.
 */
export function messageAccessibleName(message: {
  fromName?: string | null;
  fromAddress?: string | null;
  /** Epoch seconds, as stored. */
  date: number;
}): string {
  const sender = message.fromName?.trim() || message.fromAddress || 'unknown sender';
  return `${sender}, ${format(new Date(message.date * 1000), `MMM d, ${clockPattern()}`)}`;
}

export interface ParsedAttachment {
  name: string;
  /** Byte size, or null when unknown (legacy rows without size metadata). */
  size: number | null;
}

/**
 * Parse an email's stored attachment metadata into {name, size} pairs. The
 * single source of truth for this — `attachmentNames` is a JSON array (current)
 * or a legacy comma-joined string, and `attachmentSizes` is a parallel JSON
 * array of byte counts (absent on legacy rows). Callers previously hand-rolled
 * `attachmentNames.split(',')`, which leaked JSON punctuation (`["report.pdf"`)
 * into the UI for the current format. A first attachment literally named
 * "[x] y.pdf" also starts with '[' but isn't JSON — fall back to comma-split
 * rather than crash.
 */
export function parseAttachments(
  attachmentNames?: string | null,
  attachmentSizes?: string | null,
): ParsedAttachment[] {
  // The name parsing itself is `parseAttachmentNames` in core — the SAME
  // function the main process authorizes a request with. If the two ever read
  // the column differently, a legitimate attachment the UI offered would be
  // refused (or worse, one it never showed would be served).
  const names = parseAttachmentNames(attachmentNames);
  if (names.length === 0) return [];
  let sizes: number[] = [];
  if (attachmentSizes) {
    try {
      const s = JSON.parse(attachmentSizes);
      if (Array.isArray(s)) sizes = s.map((v) => Number(v));
    } catch { /* ignore — sizes stay unknown */ }
  }
  return names.map((name, i) => ({
    name,
    size: Number.isFinite(sizes[i]) && sizes[i] > 0 ? sizes[i] : null,
  }));
}

// Get initials from name or email
export function getInitials(name: string | null, email: string): string {
  if (name) {
    const parts = name.trim().split(' ');
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return parts[0].substring(0, 2).toUpperCase();
  }
  // Mail without a From has neither: a mark, not an empty circle.
  return email.substring(0, 2).toUpperCase() || '?';
}

// Generate color from email address
export function getAvatarColor(email: string): string {
  const colors = [
    'bg-blue-500',
    'bg-green-500',
    'bg-purple-500',
    'bg-pink-500',
    'bg-orange-500',
    'bg-teal-500',
    'bg-indigo-500',
    'bg-red-500',
  ];
  const index = email.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
  return colors[index % colors.length];
}

/** A row identified only by the two fields the draft flow keys off. */
export interface ThreadKeyed {
  id?: string;
  threadId?: string | null;
}

/**
 * Every thread key a set of rows could legitimately be identified by.
 *
 * The auto-open-a-saved-draft flow suppresses itself per thread, but the thread
 * it RECORDS on close and the thread it CHECKS on the next render were not read
 * off the same row: the newest message can be an optimistic sent row that has
 * not been threaded yet, so a single-key check missed the match and the
 * just-sent draft re-opened underneath the sent mail. BOTH sides now go through
 * this helper over the same rows, so the two can no longer disagree.
 */
export function threadKeysOf(
  rows: ReadonlyArray<ThreadKeyed | null | undefined> | null | undefined,
): string[] {
  const keys = new Set<string>();
  for (const row of rows ?? []) {
    if (!row) continue;
    // An unthreaded row (an optimistic send, a standalone draft) is its own thread.
    const key = row.threadId || row.id;
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * The thread(s) an in-flight send belongs to.
 *
 * A send is held in the outbox for the undo window before its draft is deleted,
 * so during those seconds the draft legitimately still exists — and the
 * optimistic sent row re-triggers the auto-open effect at exactly that moment.
 * Suppressing on `pendingSend` alone would silence EVERY thread's draft while
 * any send is in flight (the effect does not re-run when the window closes, so
 * that silence would stick), hence keying it to the send's own thread.
 */
export function pendingSendThreadKeys(pendingSend: {
  draftCleanup?: { threadId?: string } | null;
  draft?: { replyToEmail?: ThreadKeyed | null } | null;
} | null | undefined): string[] {
  if (!pendingSend) return [];
  return threadKeysOf([
    pendingSend.draftCleanup?.threadId ? { threadId: pendingSend.draftCleanup.threadId } : null,
    pendingSend.draft?.replyToEmail,
  ]);
}

/**
 * Whether the reading pane must NOT auto-open a saved draft right now — because
 * the user already sent or dismissed this thread's draft in this session, or
 * because a send for this very thread is still inside its undo window and the
 * draft it is about to delete is the one we would be re-opening.
 */
export function shouldSuppressDraftAutoOpen(
  threadKeys: readonly string[],
  dismissedThreads: ReadonlySet<string>,
  sendingThreadKeys: readonly string[] | null | undefined,
): boolean {
  if (threadKeys.some((key) => dismissedThreads.has(key))) return true;
  const sending = sendingThreadKeys ?? [];
  return threadKeys.some((key) => sending.includes(key));
}

/** Whether the popup composer is open on a message or a draft of the conversation these rows are. */
export function popupWritesIn(
  compose: { isOpen?: boolean; replyToEmail?: ThreadKeyed | null; draft?: { threadId?: string } | null } | null | undefined,
  rows: readonly ThreadKeyed[],
): boolean {
  if (!compose?.isOpen) return false;
  const keys = threadKeysOf([compose.replyToEmail, compose.draft?.threadId ? { threadId: compose.draft.threadId } : null]);
  const open = threadKeysOf(rows);
  return rows.some((row) => !!row.id && row.id === compose.replyToEmail?.id) || keys.some((key) => open.includes(key));
}

/**
 * Is this message's body in hand?
 *
 * Bodies are fetched lazily — a row arrives with its headers and gets its body
 * on demand — so a message with neither part has not been downloaded yet, not
 * downloaded-and-empty. Everything that reads the body owes the reader that
 * distinction: the renderer shows a spinner rather than "(no content)", and
 * the security shield reports its link checks as unrun rather than passed.
 * One definition, because four views asking it differently is how they end up
 * disagreeing about the same message.
 */
export function hasLoadedBody(email: { rawBody?: string | null; cleanBody?: string | null }): boolean {
  return Boolean(email.rawBody || email.cleanBody);
}

/** The HTML a message was sent as, or null when it was sent as text (or its body is not here). */
export function htmlBodyOf(email: { contentType?: string | null; rawBody?: string | null }): string | null {
  return email.rawBody && email.contentType !== 'text' ? email.rawBody : null;
}

/** What the reader says where such a message's text would be. */
export const NO_TEXT_NOTICE = 'This message has no text';

/**
 * Was the message read, and is there nothing to read in it?
 *
 * The other half of {@link hasLoadedBody}: a scan or a photo sent without a word
 * is downloaded and complete. `bodyEmpty` is main's own word for it; a text body
 * of nothing but blank lines, stored before that existed, is the same thing.
 */
export function hasNoText(email: {
  bodyEmpty?: boolean | null;
  contentType?: string | null;
  rawBody?: string | null;
  cleanBody?: string | null;
}): boolean {
  if (email.bodyEmpty) return true;
  return email.contentType !== 'html' && hasLoadedBody(email) && hasNothingToRead(email.rawBody || email.cleanBody || '');
}
