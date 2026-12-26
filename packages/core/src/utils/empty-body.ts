import type { EmailRecord } from '../types/models';

import { stripHtmlTags } from './html-text';

/**
 * A message that was read and has no text: a scan sent from a printer, a photo
 * from a phone, a bare invitation.
 *
 * "Downloaded and empty" and "not downloaded yet" are opposite facts, and an
 * empty string could only say one of them: every download queue, the AI pipeline
 * and the reader treat a row without body text as one still to be fetched. So
 * an empty message stores {@link EMPTY_BODY}, exactly what a mail with one blank
 * line has always stored, and `emails.body_empty` says it outright for the
 * reader's "This message has no text".
 */
export const EMPTY_BODY = '\n';

/** Tags and styles that show something although the text beside them is empty. */
const DRAWS_SOMETHING =
  /<(?:img|svg|picture|video|audio|canvas|object|embed|iframe|input|button|hr)\b|\bbackground(?:-image)?\s*[:=]/i;

/** Characters that take part in no visible text: white space, and the marks mail pads itself with. */
const INVISIBLE_ONLY = /^[\u034f\s\u00ad\u200b-\u200f\u2060\ufeff]*$/;

/**
 * Whether a parsed body leaves the reader nothing to see. The `html` is asked
 * when the text says nothing, for its own words as well as its pictures: many
 * senders put a blank text part beside a full HTML page, and text that could
 * not be converted is blank too. Claiming a message has no text over one that
 * has some would hide it.
 */
export function hasNothingToRead(text: string, html?: string): boolean {
  if (!INVISIBLE_ONLY.test(text)) return false;
  return !html || !(DRAWS_SOMETHING.test(html) || !INVISIBLE_ONLY.test(stripHtmlTags(html, { lines: true })));
}

/** What a download of a message's body gives a list, a thread or a search result that already holds the message. */
export interface BodyFields {
  rawBody: string;
  cleanBody: string;
  contentType: string;
  bodyEmpty: boolean;
}

/**
 * The body fields of a download, to spread over a copy of the message. All of
 * them, every time: without `bodyEmpty` a scan shows as a blank page until the
 * next start, and an old `true` would go on hiding text that has come since.
 */
export function bodyFieldsOf(body: Omit<BodyFields, 'bodyEmpty'> & { bodyEmpty?: boolean | null }): BodyFields {
  return { rawBody: body.rawBody, cleanBody: body.cleanBody, contentType: body.contentType, bodyEmpty: body.bodyEmpty === true };
}

const FILE_FIELDS = ['hasAttachments', 'attachmentCount', 'attachmentNames', 'attachmentSizes'] as const;

/** The files of a message, as its row stores them. */
export type FileFields = Partial<Pick<EmailRecord, (typeof FILE_FIELDS)[number]>>;

/**
 * The file fields a message brings, to spread over a copy of it beside
 * {@link bodyFieldsOf}. The sync knows a message's files only from the server's
 * outline, which can name none or too many; the downloaded body settles it, and
 * a row on screen went on showing the guess until the list was read again. A
 * field the message does not bring is left out, so the copy keeps its own.
 */
export function fileFieldsOf(message: FileFields): FileFields {
  return Object.fromEntries(FILE_FIELDS.filter((field) => message[field] !== undefined).map((field) => [field, message[field]]));
}
