/**
 * An attachment, or the message carrying it, is larger than the byte limit
 * the caller asked for, so it was not read past that limit.
 *
 * Its own class (and `code`) because a caller has to tell it apart from a
 * failed download: the antivirus scan says "too large to scan", which no retry
 * changes, where a dropped connection says "check your connection". The
 * message names no file or message.
 */
export class AttachmentSizeLimitError extends Error {
  readonly code = 'ATTACHMENT_SIZE_LIMIT';
  constructor(message = 'Attachment exceeds the byte limit') {
    super(message);
    this.name = 'AttachmentSizeLimitError';
  }
}

/** Whether `error` is an `AttachmentSizeLimitError`, also across copies of this module (by its code). */
export function isAttachmentSizeLimitError(error: unknown): boolean {
  return error instanceof AttachmentSizeLimitError ||
    (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ATTACHMENT_SIZE_LIMIT');
}
