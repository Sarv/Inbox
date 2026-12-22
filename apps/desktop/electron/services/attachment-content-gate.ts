import {
  ATTACHMENT_CONTENT_MISMATCH_MESSAGE,
  attachmentContentType,
  attachmentViewerKind,
  checkAttachmentContent,
  checkAttachmentFileContent,
  createLogger,
  FAILURE_CODES,
  type AttachmentContentCheck,
  type CheckedFileIdentity,
} from '@sarvinbox/core';

import { AttachmentError } from './attachment-cache';

const logger = createLogger('attachment-content');

/**
 * Where an attachment was about to go when its content was checked:
 * the in-app viewer, a private copy for the system's default app, or a copy
 * the user saved and then asked to open.
 */
export type AttachmentContentSurface = 'view' | 'open' | 'saved-open';

/**
 * The one refusal for an attachment whose bytes are not the type its name says
 * (CASA 5.2.1). The log line carries the two kinds only — never the file name,
 * which comes from the mail, nor anything in the file.
 */
function refuse(surface: AttachmentContentSurface, result: AttachmentContentCheck, why = ''): never {
  logger.warn(
    `[attachment-content] ${surface} refused: content is ${result.detected}, the name says ${result.expected}${why}`
  );
  // Coded, so the window tells a mismatch (save only) from other refusals by
  // the code, never by these words.
  throw new AttachmentError(ATTACHMENT_CONTENT_MISMATCH_MESSAGE, 415, FAILURE_CODES.ATTACHMENT_CONTENT_MISMATCH);
}

/**
 * Let attachment bytes be viewed or opened only when they are the type their
 * name says; otherwise throw an `AttachmentError` (415) with the fixed message
 * the renderer recognises. Every path that hands received bytes to the viewer
 * or to another app calls this (the `sarv-attachment://` handler, the preview
 * lease, the private copy for the system app), so a new entry point built on
 * those cannot skip it.
 *
 * An image may be any raster format under any image name. In the viewer it is
 * also served as the format it IS (`attachmentContentType(name, detected)`),
 * so one the viewer cannot draw (a TIFF named `.jpg`) is refused there; the
 * system's viewer still opens it. Returns the verdict, whose `detected` the
 * viewer's response needs.
 */
export async function requireMatchingAttachmentContent(
  filename: string,
  content: Uint8Array,
  surface: AttachmentContentSurface
): Promise<AttachmentContentCheck> {
  const result = await checkAttachmentContent(filename, content);
  if (!result.matches) refuse(surface, result);
  if (
    surface === 'view' &&
    attachmentViewerKind(filename) === 'image' &&
    attachmentContentType(filename, result.detected) === 'application/octet-stream'
  ) {
    refuse(surface, result, ', which the viewer cannot draw');
  }
  return result;
}

/**
 * The same, for a file on disk (a copy the user saved), judged by the name the
 * OS will open it by. Returns the identity of the file it read so the caller
 * can confirm it was the one it meant to open.
 */
export async function requireMatchingAttachmentFile(
  filename: string,
  filePath: string,
  surface: AttachmentContentSurface
): Promise<CheckedFileIdentity> {
  const result = await checkAttachmentFileContent(filename, filePath);
  if (!result.matches) refuse(surface, result);
  return result.file;
}
