/**
 * How the app builds an outgoing message, and what it lets into one.
 *
 * nodemailer treats a content OBJECT as an instruction, not as content: in an
 * html or text body, an alternative, an icalEvent, `raw`, or an attachment,
 * `{ path }` is a file it reads from disk and `{ href }` is a URL it fetches —
 * and the bytes it gets back are mailed, or appended to the Drafts folder. The
 * message parts a send or a draft carries come from the window over IPC, so a
 * compromised window could have named any file the user can read, or any URL
 * (CASA 3.1.4). Two layers close that:
 *
 *   1. {@link outgoingPartProblem}: every part is refused unless it is plain
 *      content — text, or an attached file's bytes — checked where a window's
 *      message enters main and again where the SMTP client builds it (a send
 *      queued before this check existed is replayed from the outbox).
 *   2. {@link NO_EXTERNAL_CONTENT} on every MailComposer, MimeNode and transport
 *      the app creates ({@link composeMime} for the first): nodemailer's own
 *      switches, checked on every node of the tree before it opens a file or a
 *      URL, so even a part that slipped past the first layer is refused with
 *      `EFILEACCESS` / `EURLACCESS` instead of being read.
 */

import MailComposer from 'nodemailer/lib/mail-composer';

/**
 * nodemailer's switches that stop a message from reading a file or fetching a
 * URL for its content. Spread LAST into any options object, so nothing a
 * caller passes can turn them back off.
 */
export const NO_EXTERNAL_CONTENT = Object.freeze({ disableFileAccess: true, disableUrlAccess: true } as const);

/** The message options {@link composeMime} takes (MailComposer's). */
export type ComposeMimeOptions = ConstructorParameters<typeof MailComposer>[0];

/**
 * Build a message with MailComposer, never reading a file or a URL for any of
 * its parts: the ONE way the app turns message options into MIME bytes (the
 * send path and the draft path both use it).
 *
 * `purpose: 'draft'` is the only way to a Bcc header: the user's own draft copy
 * keeps the people they put there, so it reopens with them on any device. A
 * message that is sent never carries one, whatever its options say.
 */
export function composeMime(options: ComposeMimeOptions, purpose: 'send' | 'draft' = 'send'): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const root = new MailComposer({ ...options, ...NO_EXTERNAL_CONTENT }).compile();
    root.keepBcc = purpose === 'draft';
    root.build((error: Error | null, message: Buffer) => {
      if (error) reject(error);
      else resolve(message);
    });
  });
}

/** One picture of an HTML body, as the part of the message that carries it. */
export interface InlinePicture {
  cid: string;
  filename: string;
  contentType: string;
  content: Buffer;
  contentDisposition: 'inline';
}

/** How far before a `src` its `<img` is looked for: more attributes than that are not ours. */
const IMG_TAG_REACH = 4096;

/** Whether the text up to here is an `<img` tag that has just come to its `src=`. */
function atImageSource(html: string, quoteAt: number): boolean {
  const before = html.slice(Math.max(0, quoteAt - IMG_TAG_REACH), quoteAt);
  if (!/^[\s"']src=$/i.test(before.slice(-5))) return false;
  const tag = before.slice(before.lastIndexOf('<'));
  return /^<img\s/i.test(tag) && !tag.includes('>');
}

/** The picture of a `data:` URI, or null when it is not one this can read. */
function pictureOf(uri: string): { contentType: string; content: Buffer } | null {
  const comma = uri.indexOf(',');
  if (comma < 0) return null;
  const [contentType = '', ...parameters] = uri.slice('data:'.length, comma).split(';').map((part) => part.trim().toLowerCase());
  const data = uri.slice(comma + 1);
  try {
    const content = parameters.includes('base64') ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data), 'utf8');
    return content.length > 0 ? { contentType, content } : null;
  } catch {
    return null; // not percent-encoded text either
  }
}

/**
 * The HTML of a message with every picture written into it (a signature's logo,
 * a pasted screenshot, a forwarded picture) moved into a part of its own that
 * the HTML names (`cid:`). Gmail and Outlook show nothing for a picture written
 * into the HTML as a `data:` URI, so the recipient saw an empty box.
 *
 * One pass from start to end; a picture used twice is carried once. Whatever it
 * cannot read, and `data:` text that is not an `<img>`'s source, stays as it is.
 */
export function withPicturesAsParts(html: string, idDomain: string): { html: string; pictures: InlinePicture[] } {
  const pictures = new Map<string, InlinePicture>();
  const run = Math.random().toString(36).slice(2, 12);
  let out = '';
  let copied = 0;
  for (const { index: start } of html.matchAll(/data:image\//gi)) {
    const quote = html[start - 1];
    if (start < copied || (quote !== '"' && quote !== "'") || !atImageSource(html, start - 1)) continue;
    const end = html.indexOf(quote, start);
    if (end < 0) break;
    const uri = html.slice(start, end);
    let picture = pictures.get(uri);
    if (!picture) {
      const read = pictureOf(uri);
      if (!read) continue;
      const number = pictures.size + 1;
      const extension = /^image\/([a-z0-9]+)/.exec(read.contentType)?.[1]?.replace('jpeg', 'jpg') ?? 'img';
      picture = { ...read, cid: `picture${number}.${run}@${idDomain}`, filename: `picture${number}.${extension}`, contentDisposition: 'inline' };
      pictures.set(uri, picture);
    }
    out += `${html.slice(copied, start)}cid:${picture.cid}`;
    copied = end;
  }
  return { html: out + html.slice(copied), pictures: [...pictures.values()] };
}

/** What the user is told when a send has a part that is not plain content. */
export const UNSENDABLE_PART_MESSAGE = 'This message has a part that is not text or an attached file, so it was not sent.';

/** What the user is told when a draft has a part that is not plain content. */
export const UNSAVABLE_DRAFT_PART_MESSAGE = 'This draft has a part that is not text or an attached file, so it was not saved.';

/** Keys that make nodemailer load an attachment from somewhere else instead of using it. */
const LOADING_KEYS = ['path', 'href', 'raw'] as const;

/** The parts of a message that become its content. */
export interface OutgoingParts {
  body?: unknown;
  htmlBody?: unknown;
  attachments?: unknown;
}

const isAbsent = (value: unknown): boolean => value === undefined || value === null;
const isText = (value: unknown): boolean => isAbsent(value) || typeof value === 'string';
const isBytes = (value: unknown): boolean => Buffer.isBuffer(value) || value instanceof Uint8Array;

/**
 * The first part of a message that is not plain content, named by its field
 * (`htmlBody`, `attachments[2].path`), or null when every part is.
 *
 * Plain content is: a text body that is a string; an attachment that is an
 * object whose `content` is a string (the base64 or text the app sends) —
 * or bytes, when `bytes` is set, for main-process callers — and which names no
 * `path`, `href` or `raw` for nodemailer to load. A stream is not plain content
 * either: it is neither a string nor bytes. Other attachment fields the window
 * carries (`size`, `type`) are not read by the builder and pass.
 *
 * The answer is a FIELD NAME, never a value, so it is safe in a log line.
 */
export function outgoingPartProblem(parts: OutgoingParts | null | undefined, options: { bytes?: boolean } = {}): string | null {
  if (!parts || typeof parts !== 'object') return 'message';
  if (!isText(parts.body)) return 'body';
  if (!isText(parts.htmlBody)) return 'htmlBody';
  const { attachments } = parts;
  if (isAbsent(attachments)) return null;
  if (!Array.isArray(attachments)) return 'attachments';
  for (let i = 0; i < attachments.length; i++) {
    const entry: unknown = attachments[i];
    const at = `attachments[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return at;
    const attachment = entry as Record<string, unknown>;
    for (const key of LOADING_KEYS) {
      if (Object.prototype.hasOwnProperty.call(attachment, key) && !isAbsent(attachment[key])) return `${at}.${key}`;
    }
    const { content } = attachment;
    if (!isText(content) && !(options.bytes && isBytes(content))) return `${at}.content`;
    for (const key of ['filename', 'contentType', 'encoding'] as const) {
      if (!isText(attachment[key])) return `${at}.${key}`;
    }
  }
  return null;
}
