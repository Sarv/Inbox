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
 */
export function composeMime(options: ComposeMimeOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    new MailComposer({ ...options, ...NO_EXTERNAL_CONTENT }).compile().build((error: Error | null, message: Buffer) => {
      if (error) reject(error);
      else resolve(message);
    });
  });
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
